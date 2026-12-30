// M5 sent 监控与终态收敛（monitorHead、阶段同步、finishCompleted、自动复盘、cancelled 仲裁收敛、round_done 确认/取消联动）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { createLimiter, concurrencyFromEnv } from './concurrency';
import { exec, queryOne } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';
// REQ-2026-1737（R4 契约 1/2）：观测共享事实终态清理/执行人写穿透（off 模式内部 no-op）
import { deleteObservation, upsertExecutor, clearExecutor } from './team-task-observation-store';
import { AdapterError } from '../domain/ports';
import { addRequirementEvent, finishExecution, markRequirementDone, stageForRole, syncRequirementStage } from './requirement-service';
import { resolveTaskBinding, buildBoundTaskContext, type TeamSendContext } from './agent-team-service';
import {
  acceptTeamTaskResult, getTeamTask, listSubmittedTaskResults, listTaskEvents, listTaskResults,
  currentProcessingAgent, type TeamTaskEvent, type TeamTaskProcessingAgent, type TeamTaskResult,
} from '../adapters/agentteams-task';
import { releaseDependenciesOnCancelledTarget } from './requirement-dependency-service';
import { collectDigestReads, fillDigestReadsFromResults } from './design-digest-service';
// 项目上下文包 P3（设计 §4.2）：完成收敛 → 交付知识台账（幂等、失败不影响收敛）
import { appendDeliveryKnowledgeFromEntry } from './project-knowledge-service';
import { scheduleCompletionRefresh } from './code-index-service';
// REQ-2026-1764（设计 D4.12）：完成收敛审计（queue.auto_complete；append-only best-effort）
import { writeActorAuditBestEffort, type AuditActor } from './audit-service';
// REQ-2026-1498：自动复盘复用既有 startReview+runReviewTask（设计 §2.1/§2.7：与既有 queue↔poller
// 循环同构，全部函数级运行期引用，模块顶层零跨模块调用）
import { runReviewTask, startReview } from './agent-review-service';
import { convergeRoundCancelled, convergeRoundDispatchFailed, convergeRoundFailed, convergeRoundSuccessTeam } from './requirement-round-service';
import type { QueueRow, AdvanceResult } from './queue-store';
import {
  recordMonitorDegraded, clearMonitorDegraded, monitorDegradedSig, observeTeamTask, fetchCancelReason,
  teamTaskObserved, teamTaskExecutor, cleanupStallDiagnosis,
} from './queue-observation';
// REQ-2026-1770（E01）：运行时观测快照（复用本轮已取 task 快照，零新增上游调用；服务内部吞异常）
import { captureRuntimeObserved } from './team-config-snapshot-service';
import {
  bindResourcesFromResults, collectAssetReadEvents, collectDsReadEvents,
  fillAssetReadsFromResults, fillDsReadsFromResults, logAssetReadError,
} from './queue-receipts';
import { getAutoReviewEnabled } from './queue-settings';
// REQ-2026-1733（设计 §6.3）：流程条目对账走真实引擎（函数级运行期引用，CJS 循环安全同拆分先例）；
// decide 成功立即推进由引擎 decideWorkflowInstance 内部承载（advanceNext，不等 30s 轮询）
import { dispatchWorkflowEntry, reconcileWorkflowEntry } from './workflow-engine';

/** 已发送但尚未回写任务号的宽限期：超过后仍没有任务号才判定为派发失败 */
const DISPATCH_GRACE_MS = 2 * 60_000;

/* REQ-2026-1723 阶段二：条目级在途守卫——同一 sent 条目的并发触发（advanceOnce 链 / pollQueueOnce
 * sent 扫描 / 路由 advanceProject）合并：在途则跳过本轮（在途轮负责收敛，下一轮自愈——不漏推进、
 * 不重复派发/重复验收）；finally 必释放（抛异常同样释放，不锁死条目）。 */
const monitorInflight = new Map<number, Promise<AdvanceResult>>();

/* REQ-2026-1743 P1-B：全局监控并发上限（条目级在途守卫防重叠≠限并发——多触发源可并发监控不同条目，
 * 外呼与 DB 池 max 8 竞争无隔离）。HD_QUEUE_MONITOR_CONCURRENCY 缺省 4（读时取值；0 → 直通逐字回退）。
 * 排队条目仍持条目守卫位（等待期间重复触发照样跳过，不漏推进——在途轮负责收敛）。 */
const monitorLimiter = createLimiter(() => concurrencyFromEnv('HD_QUEUE_MONITOR_CONCURRENCY', 4));

/** 只读守卫统计（诊断/隔离测试用） */
export function monitorGuardStats(): { inflightEntryIds: number[] } {
  return { inflightEntryIds: [...monitorInflight.keys()] };
}

/* ---------------- REQ-2026-1737（R4 契约 2）：条目级 DB 抢占（设计 §5） ----------------
 * 进程内 monitorInflight 保留为第一层（单实例逐字现状 + 同 Pod 去重）；DB 领取为第二层（跨 Pod）。
 * 领取 = 条件 UPDATE（status='sent' + owner 空/本进程/心跳超龄）+ RETURNING；心跳由执行期心跳表追加项
 * 推进（15s 全副本）；TTL 超龄 = 崩溃残留可重领（无死锁）；finally 释放带 owner 守卫（不误释他 Pod 重领位）。
 * DB 异常 → fail-open 回落进程内守卫（可用性优先，与现状一致；DB 故障窗口事件写同样失败，无重复落库面）。
 * 派发宽限跨 Pod 口径（设计 §5.5）：sent_at 由 claimHead 以 DB NOW() 写入（UTC 共享事实），每轮新鲜读取，
 * 各 Pod 判定输入天然一致（DISPATCH_GRACE_MS 常量同值）；超宽限 failed 判定经领取守卫恰一胜者。 */

/** 条目级监控领取（导出供单测 SQL 谓词断言）；true=本 Pod 独占本轮监控 */
export async function claimMonitorEntry(entryId: number): Promise<boolean> {
  const me = getProcessIdentity().ownerPod;
  const ttlSec = config.monitorClaimTtlMs / 1000;
  const won = await queryOne<{ id: number }>(
    'UPDATE requirement_queue SET monitor_owner_pod = $2, monitor_heartbeat_at = NOW(), updated_at = NOW() ' +
    "WHERE id = $1 AND status = 'sent' " +
    'AND (monitor_owner_pod IS NULL OR monitor_owner_pod = $2 ' +
    "OR monitor_heartbeat_at < NOW() - make_interval(secs => $3)) RETURNING id",
    [entryId, me, ttlSec]);
  return !!won;
}

/** 释放监控领取（finally 必调；owner 守卫防误释他 Pod stale 重领位；best-effort） */
export async function releaseMonitorEntry(entryId: number): Promise<void> {
  const me = getProcessIdentity().ownerPod;
  await exec(
    'UPDATE requirement_queue SET monitor_owner_pod = NULL, monitor_heartbeat_at = NULL, updated_at = NOW() ' +
    'WHERE id = $1 AND monitor_owner_pod = $2',
    [entryId, me]).catch(() => undefined);
}

/** failed 收敛领取（convergeCancelled 先例扩展，设计 §5.2）：WHERE status='sent' 守卫恰一胜者；
 *  off 模式 = 原无守卫 UPDATE 逐字（返回 true）；DB 异常 fail-open 回落原 UPDATE（可用性优先）。 */
export async function claimFailedEntry(entryId: number, error: string): Promise<boolean> {
  if (config.crossPodGuards) {
    try {
      const won = await queryOne<{ id: number }>(
        "UPDATE requirement_queue SET status = 'failed', error = $2, updated_at = NOW() " +
        "WHERE id = $1 AND status = 'sent' RETURNING id",
        [entryId, error]);
      return !!won;
    } catch (e) {
      console.warn('[queue-monitor] R4 failed 领取 DB 异常，回落无守卫口径：', e instanceof Error ? e.message : String(e));
    }
  }
  await exec(
    "UPDATE requirement_queue SET status = 'failed', error = $2, updated_at = NOW() WHERE id = $1",
    [entryId, error]);
  return true;
}

/** completed 收敛领取（finishCompleted 副作用序列之首，设计 §5.2）：胜者独占轮次收敛/审计/需求 done/
 *  知识台账/索引刷新/自动复盘；败者零副作用。off 模式返回 false（调用方保留原位置 UPDATE 逐字）。 */
export async function claimCompletedConvergence(entryId: number): Promise<boolean> {
  const won = await queryOne<{ id: number }>(
    "UPDATE requirement_queue SET status = 'completed', completed_at = NOW(), error = NULL, updated_at = NOW() " +
    "WHERE id = $1 AND status = 'sent' RETURNING id",
    [entryId]);
  return !!won;
}

/** 监控队首 sent 条目；返回是否已推进（completed → 继续下一个）。条目级 single-flight 包装。
 *  REQ-2026-1737（R4 契约 2）：on 模式追加 DB 领取第二层（跨 Pod 互斥；含自动复盘/轮次收敛/回执收集——
 *  全部在 monitorHeadInner 内，领取 holder 独占执行）；未命中/DB 异常口径见上方注释。 */
export function monitorHead(entry: QueueRow): Promise<AdvanceResult> {
  const id = Number(entry.id);
  if (monitorInflight.has(id)) {
    console.warn('[queue-monitor] 防重叠：条目 %s 监控在途，跳过本轮', id);
    return Promise.resolve({ action: 'idle' });
  }
  const p = monitorLimiter.run(async (): Promise<AdvanceResult> => {
    if (config.crossPodGuards) {
      let claimed = true;
      try {
        claimed = await claimMonitorEntry(id);
      } catch (e) {
        console.warn('[queue-monitor] R4 监控领取 DB 异常，回落进程内守卫：', e instanceof Error ? e.message : String(e));
      }
      if (!claimed) return { action: 'idle' }; // 他 Pod 在途且心跳新鲜：在途轮负责收敛，下轮自愈
      try {
        return await monitorHeadInner(entry);
      } finally {
        await releaseMonitorEntry(id); // 异常必释放（镜像进程内 finally 纪律）
      }
    }
    return await monitorHeadInner(entry);
  }).finally(() => { monitorInflight.delete(id); }); // 异常必释放
  monitorInflight.set(id, p);
  return p;
}

async function monitorHeadInner(entry: QueueRow): Promise<AdvanceResult> {
  // REQ-2026-1733（设计 §6.3）：流程条目对账分支——实例已创建 → 引擎 reconcileWorkflowEntry
  //（节点状态机/决策超期/终态自愈全在引擎；syncStageFromTask/maybeAutoReview/pending_review 约定
  //  由引擎节点级同口径承载，下方普通条目链路逐字不动）。无新定时器（挂既有 30s 轮询）。
  if (entry.workflow_instance_id != null) return await reconcileWorkflowEntry(entry);
  // 流程条目派发窗口（已抢占、实例尚未回写——崩溃/并发窗口）：宽限期内跳过；
  // 超宽限 → 引擎幂等自愈补派发（活跃实例早退/failed 续跑/无实例新建），绝不走普通「缺少 taskId」误判
  if (entry.workflow_definition_id != null) {
    const claimedAt = entry.sent_at ? new Date(entry.sent_at).getTime() : 0;
    if (claimedAt && Date.now() - claimedAt < DISPATCH_GRACE_MS) return { action: 'idle' };
    try {
      return await dispatchWorkflowEntry(entry);
    } catch (e) {
      const msg = (e as Error).message || '未知错误';
      // REQ-2026-1737（R4 契约 2）：failed 收敛领取（恰一胜者；败者 idle 零副作用，设计 §5.2）
      if (!(await claimFailedEntry(Number(entry.id), msg.slice(0, 500)))) return { action: 'idle' };
      await addRequirementEvent(entry.requirement_id, 'workflow_failed', null,
        `流程派发失败：${msg}`, { queueEntryId: Number(entry.id), reason: msg });
      await convergeRoundDispatchFailed(Number(entry.requirement_id)).catch(() => undefined);
      return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
    }
  }
  const taskId = String(entry.team_task_id ?? '');
  if (!taskId) {
    // 派发窗口：条目刚被抢占、创建团队任务的请求尚未返回（taskId 还没回写），本轮跳过，过完宽限期仍没有才判失败
    const claimedAt = entry.sent_at ? new Date(entry.sent_at).getTime() : 0;
    if (claimedAt && Date.now() - claimedAt < DISPATCH_GRACE_MS) return { action: 'idle' };
    // REQ-2026-1737（R4 契约 2）：超宽限 failed 判定领取（跨 Pod 恰一胜者；宽限输入 sent_at 为 DB 共享事实）
    if (!(await claimFailedEntry(Number(entry.id), '缺少 taskId，无法监控'))) return { action: 'idle' };
    // REQ-2026-1569：任务未创建（无 taskId）→ multi 轮次 G4 收敛 failed（single 零写点）
    await convergeRoundDispatchFailed(Number(entry.requirement_id)).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, error: '缺少 taskId，无法监控' };
  }
  // REQ-2026-1558（设计 §3.1/§3.3 D4）：先解析绑定判定错误分流——已绑定条目同步失败≠任务失败
  //（保持 sent + error 列 + 节流事件，下轮 30s 自愈）；legacy 未绑定条目保留现网 failed 收敛逐字（零回归）
  const binding = await resolveTaskBinding(entry.project_id, Number(entry.requirement_id), { taskId }).catch(() => null);
  const isBound = !!binding && binding.source !== 'legacy-team-id' && binding.source !== 'legacy-first-team';
  let baseUrl = '';
  let token = '';
  let members: TeamSendContext['members'] = { agents: [], users: [] };
  // REQ-2026-1545（设计 §2.5）→ REQ-2026-1558（C4）：监控上下文按任务绑定解析原实例/原 workspace
  //（legacy 分支内部逐字保留 forQueue 回落口径）
  let teamCtx: TeamSendContext | null = null;
  try {
    if (!binding) throw new AdapterError('请先配置 Agent 团队');
    const ctx = await buildBoundTaskContext(entry.project_id, binding);
    teamCtx = ctx.team;
    baseUrl = ctx.taskApiBase;
    token = ctx.team.accessToken;
    members = ctx.team.members;
  } catch (e) {
    const msg = (e as Error).message || '凭证缺失';
    if (isBound) {
      await recordMonitorDegraded(entry, taskId, msg);
      return { action: 'idle' };
    }
    // REQ-2026-1737（R4 契约 2）：failed 收敛领取（恰一胜者；败者 idle 零副作用）
    if (!(await claimFailedEntry(Number(entry.id), msg.slice(0, 500)))) return { action: 'idle' };
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_failed', null, `任务监控失败：${msg}`, { taskId });
    // REQ-2026-1508 H4：执行历史收敛 failed（taskId 已知；守卫 UPDATE 幂等）
    await finishExecution(Number(entry.requirement_id), 'team', taskId, 'failed');
    // REQ-2026-1569：multi 轮次失败收敛（G3 + round_failed 事件；single 只读 SELECT 后返回，零写点）
    await convergeRoundFailed(Number(entry.requirement_id), taskId).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
  }

  let taskStatus = '';
  let task: Record<string, unknown> = {};
  try {
    const resp = await getTeamTask({ baseUrl, accessToken: token, taskId });
    taskStatus = resp.status;
    task = resp.task;
  } catch (e) {
    const msg = (e as Error).message || '查询任务失败';
    if (isBound) {
      await recordMonitorDegraded(entry, taskId, msg);
      return { action: 'idle' };
    }
    // REQ-2026-1737（R4 契约 2）：failed 收敛领取（恰一胜者；败者 idle 零副作用）
    if (!(await claimFailedEntry(Number(entry.id), msg.slice(0, 500)))) return { action: 'idle' };
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_failed', null, `任务监控失败：${msg}`, { taskId });
    // REQ-2026-1508 H4：执行历史收敛 failed（taskId 已知；守卫 UPDATE 幂等）
    await finishExecution(Number(entry.requirement_id), 'team', taskId, 'failed');
    // REQ-2026-1569：multi 轮次失败收敛（G3 + round_failed 事件；single 只读 SELECT 后返回，零写点）
    await convergeRoundFailed(Number(entry.requirement_id), taskId).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
  }
  // REQ-2026-1558（D4）：同步恢复 → 清降级签名（再次降级时重新留痕事件）
  monitorDegradedSig.delete(Number(entry.id));
  // REQ-2026-1704：同步恢复 → 清瞬态同步错误（与签名清同点位；DB 守卫排除终态；best-effort 不阻塞收敛）
  await clearMonitorDegraded(Number(entry.id));
  // REQ-2026-1558（设计 §2.3 W-room）：观测到 roomId 即补执行行空位（守卫只补空、绝不覆盖；best-effort 不阻塞收敛）
  const liveRoomId = typeof task.roomId === 'string' && task.roomId ? task.roomId : null;
  if (liveRoomId) {
    await exec(
      "UPDATE requirement_execution SET room_id = $1, updated_at = NOW() " +
      "WHERE requirement_id = $2 AND channel = 'team' AND task_id = $3 AND room_id IS NULL",
      [liveRoomId, Number(entry.requirement_id), taskId]).catch(() => undefined);
  }

  // blocked 可见化（REQ-2026-1025）：边沿触发观测——条目保持 sent，实时状态并入 DTO 透传；
  // 进入/解除 blocked 才写时间线事件。观测失败不影响既有收敛语义（best-effort，下轮自愈）
  await observeTeamTask(entry, taskId, taskStatus, { baseUrl, accessToken: token }, task).catch(() => undefined);

  // REQ-2026-1770（E01）：运行时观测配置快照——复用上方同一次 getTeamTask 快照（零新增上游调用、零节奏变更）。
  // fire-and-forget + 进程级去重 + DB 五元组唯一约束幂等；服务内部 try/catch + 结构化日志，失败不阻塞监控收敛。
  void captureRuntimeObserved({
    projectId: Number(entry.project_id), requirementId: Number(entry.requirement_id), taskId, task,
  });

  // REQ-2026-1512/1513：读取回执主通道——同一次事件拉取本地过滤两类回执（资料/规范），
  // 零新增 API 调用、零节奏变更（设计 §7.6）；任务中途可见；best-effort 不阻塞收敛
  // REQ-2026-1514：设计摘要成员级回执并入同一次事件拉取（本地三过滤）+ 每 digest 绑定条目
  // 一次文件列表采集（prefix 归一；指纹变化才回读，设计 D9/§8.6 新增成本成文）
  if (entry.asset_manifest_id != null || entry.design_system_version_id != null || entry.digest_version_id != null) {
    try {
      const events = await listTaskEvents({ baseUrl, accessToken: token, taskId, limit: 100 });
      await collectAssetReadEvents(entry, taskId, events)
        .catch(e => logAssetReadError('设计资料回执事件读取', taskId, Number(entry.id), e));
      await collectDsReadEvents(entry, taskId, events)
        .catch(e => logAssetReadError('设计规范回执事件读取', taskId, Number(entry.id), e));
      if (entry.digest_version_id != null) {
        await collectDigestReads(entry, taskId, events, task, { baseUrl, accessToken: token }, teamCtx ?? undefined)
          .catch(e => logAssetReadError('设计摘要回执采集', taskId, Number(entry.id), e));
      }
    } catch (e) {
      logAssetReadError('读取回执事件拉取', taskId, Number(entry.id), e);
    }
  }

  if (taskStatus === 'completed') {
    // 任务可能已在别处验收：取顶层结果（不过滤状态）解析资源清单并绑定，失败不阻塞
    const results = await listTaskResults({ baseUrl, accessToken: token, taskId }).catch(() => []);
    await bindResourcesFromResults(entry, results, baseUrl, token, taskId);
    // REQ-2026-1512：回执兜底通道（结果围栏块补缺不覆盖，设计 §8.2/§8.4）
    await fillAssetReadsFromResults(entry, results, baseUrl, token, taskId)
      .catch(e => logAssetReadError('设计资料回执结果补缺', taskId, Number(entry.id), e));
    // REQ-2026-1513：规范回执兜底通道（独立围栏块，补缺不覆盖，设计 §7.5）
    await fillDsReadsFromResults(entry, results, baseUrl, token, taskId)
      .catch(e => logAssetReadError('设计规范回执结果补缺', taskId, Number(entry.id), e));
    // REQ-2026-1514：摘要回执兜底（含子任务结果，独立 includeSubTasks 拉取；DTC-01/02 兜底调用零改动）
    if (entry.digest_version_id != null) {
      const allResults = await listTaskResults({ baseUrl, accessToken: token, taskId, includeSubTasks: true }).catch(() => []);
      await fillDigestReadsFromResults(entry, allResults, task, baseUrl, token, taskId, teamCtx ?? undefined)
        .catch(e => logAssetReadError('设计摘要回执结果补缺', taskId, Number(entry.id), e));
    }
    // REQ-2026-1569：传入已拉取的顶层结果（multi 轮次交付物聚合数据源；single 忽略）
    await finishCompleted(entry, taskId, results, {
      subTasks: Array.isArray(task.subTasks) ? task.subTasks as unknown[] : undefined,
      assignedTo: task.assignedTo,
    });
    return { action: 'finished', entryId: entry.id, requirementId: entry.requirement_id, taskId };
  }
  if (taskStatus === 'pending_review') {
    // 约定：pending_review 即视为成功；自动接受顶层结果让任务收敛到 completed
    const results = await listSubmittedTaskResults({ baseUrl, accessToken: token, taskId });
    if (!results.length) return { action: 'idle' }; // 等待结果生成
    await bindResourcesFromResults(entry, results, baseUrl, token, taskId); // 方案 A：验收前按结果清单确定性绑定资源
    // REQ-2026-1512：回执兜底通道（验收前解析结果围栏块补缺；失败不阻塞验收）
    await fillAssetReadsFromResults(entry, results, baseUrl, token, taskId)
      .catch(e => logAssetReadError('设计资料回执结果补缺', taskId, Number(entry.id), e));
    // REQ-2026-1513：规范回执兜底通道（验收前补缺；失败不阻塞验收）
    await fillDsReadsFromResults(entry, results, baseUrl, token, taskId)
      .catch(e => logAssetReadError('设计规范回执结果补缺', taskId, Number(entry.id), e));
    // REQ-2026-1514：摘要回执兜底（验收前补缺，含子任务结果；失败不阻塞验收）
    if (entry.digest_version_id != null) {
      const allResults = await listTaskResults({ baseUrl, accessToken: token, taskId, includeSubTasks: true }).catch(() => []);
      await fillDigestReadsFromResults(entry, allResults, task, baseUrl, token, taskId, teamCtx ?? undefined)
        .catch(e => logAssetReadError('设计摘要回执结果补缺', taskId, Number(entry.id), e));
    }
    try {
      await acceptTeamTaskResult({ baseUrl, accessToken: token, taskId, resultId: results[0].resultId });
    } catch (e) {
      // REQ-2026-1015：验收失败先复核任务终态——若已在别处 completed（如人工验收/并行链路交错），
      // 按完成收敛，避免竞态误置 failed；复核自身失败则按原失败路径（阻塞待人工）
      const recheck = await getTeamTask({ baseUrl, accessToken: token, taskId }).catch(() => null);
      if (recheck && recheck.status === 'completed') {
        // REQ-2026-1569：复核 completed 路径同样传入已拉取结果（multi 聚合；single 忽略）
        await finishCompleted(entry, taskId, results, {
          subTasks: Array.isArray(task.subTasks) ? task.subTasks as unknown[] : undefined,
          assignedTo: task.assignedTo,
        });
        return { action: 'finished', entryId: entry.id, requirementId: entry.requirement_id, taskId };
      }
      const msg = (e as Error).message || '自动验收失败';
      // REQ-2026-1737（R4 契约 2）：failed 收敛领取（恰一胜者；败者 idle 零副作用）
      if (!(await claimFailedEntry(Number(entry.id), msg.slice(0, 500)))) return { action: 'idle' };
      await addRequirementEvent(entry.requirement_id, 'agent_team_task_failed', null, `自动验收失败：${msg}`, { taskId });
      // REQ-2026-1508 H4：执行历史收敛 failed（taskId 已知；守卫 UPDATE 幂等）
      await finishExecution(Number(entry.requirement_id), 'team', taskId, 'failed');
      // REQ-2026-1569：multi 轮次失败收敛（G3；single 零写点）
      await convergeRoundFailed(Number(entry.requirement_id), taskId).catch(() => undefined);
      return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
    }
    // REQ-2026-1569：自动验收成功路径传入已拉取结果（multi 聚合；single 忽略）
    await finishCompleted(entry, taskId, results, {
      subTasks: Array.isArray(task.subTasks) ? task.subTasks as unknown[] : undefined,
      assignedTo: task.assignedTo,
    });
    return { action: 'finished', entryId: entry.id, requirementId: entry.requirement_id, taskId };
  }
  if (taskStatus === 'cancelled') {
    // REQ-2026-1468 决策③：外部取消（控制台/平台侧）统一收敛为 cancelled 终态，不再归并 failed；
    // 原因摘要 best-effort（事件类型名未实证，取不到回落 null，不阻塞收敛）；
    // 与 dashboard 取消的竞态由 convergeCancelled 守卫 UPDATE 仲裁（至多一条事件/一次需求回退）
    const reason = await fetchCancelReason({ baseUrl, accessToken: token }, taskId).catch(() => null);
    await convergeCancelled(entry, taskId, { source: 'console', operator: null, reason });
    return { action: 'cancelled', entryId: entry.id, requirementId: entry.requirement_id, taskId };
  }
  if (taskStatus === 'failed') {
    const msg = `Agent 团队任务失败（taskId=${taskId}）`;
    // REQ-2026-1737（R4 契约 2）：failed 收敛领取（恰一胜者；败者 idle 零副作用）
    if (!(await claimFailedEntry(Number(entry.id), msg))) return { action: 'idle' };
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_failed', null, msg, { taskId });
    // REQ-2026-1508 H4：执行历史收敛 failed（旧 attempt 行保留，重试后新 attempt 由 H1 追加）
    await finishExecution(Number(entry.requirement_id), 'team', taskId, 'failed');
    // REQ-2026-1569：multi 轮次失败收敛（G3；重试经 G1 复用当前轮 attempt+1，不增轮号）
    await convergeRoundFailed(Number(entry.requirement_id), taskId).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
  }
  // 非终态：同步「当前处理 Agent」角色 → 需求阶段（设计中/开发中/测试中/部署中）
  // REQ-2026-1527：执行人缓存写入与阶段同步共享同一次 currentProcessingAgent 计算（零新增上游调用）；
  // cur=null（子任务全终态而顶层未收敛，如待验收聚合窗口）→ 清键不留过期执行人，G3 转「待确认」
  const cur = currentProcessingAgent(task);
  if (cur) {
    teamTaskExecutor.set(taskId, {
      agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status, observedAt: Date.now(),
    });
    // REQ-2026-1737（R4 契约 1）：执行人共享事实写穿透（冷 Pod G1/G3 读 DB 水合；best-effort 不阻塞收敛）
    if (config.crossPodGuards) {
      await upsertExecutor({
        taskId, requirementId: Number(entry.requirement_id), entryId: Number(entry.id),
        agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status,
      }).catch(() => undefined);
    }
  } else {
    teamTaskExecutor.delete(taskId);
    // REQ-2026-1737（R4 契约 1）：cur=null 聚合窗口清位同步落 DB（水合守卫据此清他 Pod 过期执行人）
    if (config.crossPodGuards) await clearExecutor(taskId).catch(() => undefined);
  }
  await syncStageFromTask(entry, members, cur).catch(() => undefined);
  // pending/running/paused/blocked → 继续监控；blocked 条目保持 sent（严禁置 failed/completed，
  // blocked 可解除原位恢复，与 failed 的重试语义不同），阻塞标识经 DTO teamTaskStatus 透传
  return { action: 'idle' };
}

/** 根据任务当前处理子任务的指派 Agent，把需求阶段同步为对应角色所处阶段。
 *  REQ-2026-1527：cur 由 monitorHead 统一计算传入（与执行人缓存写入共享同一次 currentProcessingAgent，
 *  零新增上游调用）；阶段同步语义零改动。 */
async function syncStageFromTask(
  entry: QueueRow, members: TeamSendContext['members'], cur: TeamTaskProcessingAgent | null,
): Promise<void> {
  if (!cur) return;
  // 用 agentId（userId @agent-<id> 提取）优先，退化为 displayName，在团队快照里定位岗位角色
  const agents = members.agents || [];
  let agent = cur.agentId ? agents.find(a => a.agentId === cur.agentId) : undefined;
  if (!agent) agent = agents.find(a => a.name === cur.displayName);
  const role = agent?.role || '';
  const stage = stageForRole(role);
  if (!stage) return; // 角色无法映射到阶段（产品/文档/安全等），保持现状
  await syncRequirementStage(entry.requirement_id, {
    stage,
    agentName: cur.displayName || agent?.name || '',
    agentRole: role,
    taskId: String(entry.team_task_id ?? ''),
  });
}

/** REQ-2026-1604（§1.3 additive）：第四参 taskSnapshot = monitorHead 已取的 getTeamTask 快照透传
 *  （subTasks/assignedTo），供团队 G2 收敛持久化子任务数/参与人；零新增上游调用，缺省行为逐字不变。 */
async function finishCompleted(
  entry: QueueRow, taskId: string, results?: TeamTaskResult[],
  taskSnapshot?: { subTasks?: unknown[]; assignedTo?: unknown },
): Promise<void> {
  teamTaskObserved.delete(taskId); // 条目收敛完成：清理观测缓存（REQ-2026-1025）
  teamTaskExecutor.delete(taskId); // REQ-2026-1527：执行人缓存同点位清理（双保险，与观测缓存同生命周期）
  cleanupStallDiagnosis(taskId); // REQ-2026-1779：终态清理诊断事实/在途/房间缓存（双保险，同生命周期）
  // REQ-2026-1737（R4 契约 2）：on 模式收敛领取前移为副作用序列之首（convergeCancelled 先例扩展）——
  // 条目 UPDATE WHERE status='sent' 恰一胜者；败者零副作用（本地缓存已清，DB 行幂等清）。
  // DB 异常 fail-open：回落原位置 UPDATE（可用性优先）；off 模式原位置逐字。
  let claimedConvergence = false;
  if (config.crossPodGuards) {
    try {
      await deleteObservation(taskId); // DB 终态清行（幂等，胜者/败者同点位安全）
      claimedConvergence = await claimCompletedConvergence(Number(entry.id));
      if (!claimedConvergence) return; // 败者：不写轮次/审计/需求 done/知识/索引/自动复盘（胜者独占）
    } catch (e) {
      console.warn('[queue-monitor] R4 完成领取 DB 异常，回落原收敛口径：', e instanceof Error ? e.message : String(e));
      claimedConvergence = false;
    }
  }
  // REQ-2026-1603（D3/§2.3.1）：统一 single 收敛——multi 早退分支移除，round_done/awaiting_confirm 不再有新写入点。
  // 轮次收敛挂点（hasRoundRows 守卫；single 无轮次行只读 SELECT 后早退，零写点）：
  // G2 成功收敛该轮（result_summary/deliverable_refs 落库 + round_completed 事件）；
  // 守卫竞态保持：G2 WHERE status='running' 与 convergeCancelled 条目 WHERE status='sent' 仲裁同一竞态。
  await convergeRoundSuccessTeam({
    requirementId: Number(entry.requirement_id), taskId, teamName: entry.team_name, results: results ?? [],
    taskSnapshot,
  }).catch(() => undefined);
  // 既有 single 收敛语句逐字保留（off/fail-open 原位；on 领取成功时已在序列之首完成，跳过防重复写）
  if (!claimedConvergence) {
    await exec(
      "UPDATE requirement_queue SET status = 'completed', completed_at = NOW(), error = NULL, updated_at = NOW() WHERE id = $1",
      [entry.id]);
  }
  // REQ-2026-1764（设计 D4.12）：monitor 驱动完成收敛审计（actor=system；best-effort 不阻塞收敛）
  await writeActorAuditBestEffort({ kind: 'system', reason: 'monitor-converge' }, {
    action: 'queue.auto_complete', resourceType: 'requirement', resourceId: String(entry.requirement_id),
    projectId: Number(entry.project_id), detail: { taskId, queueEntryId: Number(entry.id) },
  });
  await markRequirementDone(entry.requirement_id, { taskId, teamName: entry.team_name || '' }).catch(() => undefined);
  // 项目上下文包 P3（设计 §4.2）：交付知识台账（确定性提取、幂等；失败仅 log 不影响收敛，D8）
  void appendDeliveryKnowledgeFromEntry(entry, results).catch(() => undefined);
  // 需求开发完成：稍后拉取合入的新代码并增量更新代码索引，保证后续依赖分析基于最新源码
  scheduleCompletionRefresh(Number(entry.project_id));
  // REQ-2026-1498：成功收敛后自动复盘一次（fire-and-forget，失败不阻塞队列收敛，设计 §2.1）
  void maybeAutoReview(entry).catch(() => undefined);
}

/** REQ-2026-1498 自动复盘（设计 §2.2）：仅 finishCompleted 成功收敛路径调用。
 *  开关关闭 / 已有 success 或 running 复盘 → 静默跳过（不写任何事件，「有一次成功即可」）；
 *  复用 startReview 全部预检与孤儿收敛（drain 422 在 INSERT 前拦截、prepare 失败自收敛 error、
 *  uniq_review_running_req 并发兜底），任何失败仅记 auto_review_failed 时间线事件，绝不重抛。
 *  REQ-2026-1569：导出供确认完成复用（仅 team 通道；参数类型放宽为结构子集，finishCompleted 传全行兼容不变）。 */
export async function maybeAutoReview(entry: Pick<QueueRow, 'id' | 'project_id' | 'requirement_id' | 'team_task_id'>): Promise<void> {
  const projectId = Number(entry.project_id);
  const requirementId = Number(entry.requirement_id);
  const taskId = String(entry.team_task_id ?? '');
  if (!(await getAutoReviewEnabled(projectId))) return; // 开关关闭：静默返回
  // 热点拆分（设计 §8/P17）：系统生成的重构任务跳过自动复盘（复盘价值低）
  const linked = await queryOne<{ id: number }>('SELECT id FROM refactor_plan WHERE queue_entry_id = $1 LIMIT 1', [Number(entry.id)]);
  if (linked) return;
  // 幂等前置检查：已有 success/running 复盘即静默跳过（error-only 历史不跳过，下次完成仍自动复盘直至成功）
  const existing = await queryOne<{ id: number }>(
    "SELECT id FROM agent_review WHERE requirement_id = $1 AND status IN ('success','running') LIMIT 1",
    [requirementId]);
  if (existing) return;
  try {
    const r = await startReview(String(entry.requirement_id), { trigger: 'auto' });
    // 与路由 POST /review 同款后台模式；runReviewTask 内部已 trackInflight + 兜底终态
    void runReviewTask(r.prepared, r.reviewId, r.requirementId, r.teamTaskId).catch(() => undefined);
  } catch (e) {
    // 触发失败（reviewer 未同步 / 停机 drain 422 / 并发 running 等）：仅记时间线，不阻塞收敛、无 running 孤儿
    const msg = e instanceof Error ? e.message : String(e);
    await addRequirementEvent(requirementId, 'auto_review_failed', null,
      `自动复盘触发失败：${msg}`,
      { trigger: 'auto', taskId, queueEntryId: Number(entry.id) }).catch(() => undefined);
  }
}

/** REQ-2026-1569（§2.5.3 ③）：确认完成时队列条目收敛 round_done→completed（team；solo/无条目 0 行跳过）。
 *  终态副作用清单的一个环节：依赖放行双口径命中（req done + 条目 completed）。best-effort 由调用方承载。 */
export async function confirmQueueCompletion(requirementId: number, operator?: AuditActor): Promise<number> {
  const n = await exec(
    "UPDATE requirement_queue SET status='completed', completed_at=NOW(), error=NULL, updated_at=NOW() WHERE requirement_id=$1 AND status='round_done'",
    [requirementId]);
  // REQ-2026-1764（设计 D4.12）：round_done→completed 命中时写完成收敛审计——
  // 人工确认路径由调用方传确认用户（归属确认人）；缺省 system。best-effort 不阻塞确认主流程。
  if (n > 0) {
    const row = await queryOne<{ id: number; project_id: number; team_task_id: string | null }>(
      'SELECT id, project_id, team_task_id FROM requirement_queue WHERE requirement_id = $1', [requirementId]).catch(() => undefined);
    await writeActorAuditBestEffort(operator ?? { kind: 'system', reason: 'round-confirm' }, {
      action: 'queue.auto_complete', resourceType: 'requirement', resourceId: String(requirementId),
      projectId: row ? Number(row.project_id) : null,
      detail: { taskId: row?.team_task_id ?? '', queueEntryId: row ? Number(row.id) : null },
    });
  }
  return n;
}

/** REQ-2026-1569（§2.7）：待确认期间需求取消联动——round_done 条目收敛 cancelled（error 承载取消原因）。
 *  公开 transition 路由 cancelled 分支调用；single 需求无 round_done 行，0 行零副作用。
 *  下游经 targetCancelled 口径放行（既有 REQ-2026-1492 语义）；轮次表最新轮已 completed 终态，历史保留。 */
export async function convergeRoundDoneOnCancel(requirementId: number): Promise<number> {
  return await exec(
    "UPDATE requirement_queue SET status='cancelled', error='需求已取消', completed_at=NOW(), updated_at=NOW() WHERE requirement_id=$1 AND status='round_done'",
    [requirementId]);
}

/** cancelled 收敛唯一入口（REQ-2026-1468）：dashboard 取消与 monitor 外部取消共用，
 *  保证两路径状态/事件语义一致。守卫 UPDATE WHERE status='sent' 仲裁三方竞态
 *  （dashboard 取消 / monitor / 重复点击）：恰一方胜出写事件与回退需求；
 *  0 行命中 = 已被并发收敛，返回 false，调用方按现状返回、不重复写事件（决策⑧）。
 *  需求回退（决策④）：仅进行中五态 sent/designing/dev/test/deploy → review 并清
 *  team_task_id/sent_at（同一条守卫 UPDATE 原子完成）；done/cancelled 尊重人工终态（REQ-2026-1740 online 并入 done）
 *  不回退不清空（同 syncRequirementStage 原则），时间线事件照常写。
 *  error 列复用为 cancelled 终态说明（零 DDL 取舍）；completed_at 记取消收敛时刻；
 *  enqueued_at/sent_at/attempt/team_task_id/team_name 保留历史（「打开控制台」仍可用）。
 *  REQ-2026-1492：仲裁胜出后追加释放同项目指向该需求的存量 pending 依赖边（best-effort，
 *  取消即解除等待；漏释放边由满足口径兜底），依赖方时间线写 dep_released。 */
export async function convergeCancelled(
  entry: QueueRow, taskId: string,
  ctx: { source: 'dashboard' | 'console'; operator: { id: number; username: string } | null; reason: string | null },
): Promise<boolean> {
  const summary = ctx.reason
    ?? (ctx.source === 'dashboard' ? '用户在黑灯产线 dashboard 取消任务' : 'Agent 团队任务已在外部取消');
  const claimed = await queryOne<{ id: number }>(
    "UPDATE requirement_queue SET status='cancelled', error=$2, completed_at=NOW(), updated_at=NOW() " +
    "WHERE id=$1 AND status='sent' RETURNING id",
    [entry.id, summary.slice(0, 500)]);
  if (!claimed) {
    // REQ-2026-1737（R4 契约 2）：跨 Pod 败者本地缓存可能陈旧（胜在他 Pod）——on 模式同步清本地 + DB 行（幂等）；
    // off 模式逐字现状（同进程胜者已清）。不写事件、不回退需求（胜者独占副作用）。
    if (config.crossPodGuards) {
      teamTaskObserved.delete(taskId);
      teamTaskExecutor.delete(taskId);
      cleanupStallDiagnosis(taskId);
      await deleteObservation(taskId).catch(() => undefined);
    }
    return false; // 并发已收敛：不写事件、不回退需求（胜者已做）
  }
  teamTaskObserved.delete(taskId); // 终态清观测缓存（同 finishCompleted 先例）
  teamTaskExecutor.delete(taskId); // REQ-2026-1527：执行人缓存同点位清理（双保险，与观测缓存同生命周期）
  cleanupStallDiagnosis(taskId); // REQ-2026-1779：终态清理诊断事实/在途/房间缓存（同 finishCompleted 先例）
  // REQ-2026-1737（R4 契约 1）：DB 终态清行（best-effort 幂等；败者路径亦清，双保险）
  if (config.crossPodGuards) await deleteObservation(taskId).catch(() => undefined);
  const reverted = await queryOne<{ id: number }>(
    "UPDATE requirement SET status='review', team_task_id=NULL, sent_at=NULL, updated_at=NOW() " +
    "WHERE id=$1 AND status IN ('sent','designing','dev','test','deploy') RETURNING id",
    [entry.requirement_id]);
  // REQ-2026-1508 H3：执行历史收敛 cancelled（仅仲裁胜者路径；需求已终态不回退时任务确实被取消，照常收敛）。
  // 活跃字段清空语句逐字不变——:95 幂等早退与重新下发语义不受影响；历史只增不删
  await finishExecution(Number(entry.requirement_id), 'team', taskId, 'cancelled');
  // REQ-2026-1569：multi 轮次取消收敛（G5 + round_cancelled 事件；single 零写点）；
  // 需求回退 review（既有），重新下发创建新轮（cancelled 终态）
  await convergeRoundCancelled(Number(entry.requirement_id), taskId).catch(() => undefined);
  const message = ctx.source === 'dashboard'
    ? `用户 ${ctx.operator?.username ?? '未知'} 取消了 Agent 团队任务（taskId=${taskId}）：${summary}`
    : `Agent 团队任务已在外部取消（控制台/平台侧操作，taskId=${taskId}）${ctx.reason ? `：${ctx.reason}` : ''}`;
  // 事件 best-effort：状态已收敛，事件写失败不影响取消结果（同 dispatched_now 先例）
  await addRequirementEvent(entry.requirement_id, 'agent_team_task_cancelled', reverted ? 'review' : null,
    message, {
      taskId, queueEntryId: Number(entry.id), projectId: Number(entry.project_id),
      source: ctx.source, operator: ctx.operator, reason: ctx.reason,
    }).catch(() => undefined);
  // REQ-2026-1492：取消即解除等待——释放同项目所有指向该需求的 pending 依赖边。
  // best-effort：失败不阻塞取消收敛（漏释放边由满足口径兜底）；仅仲裁胜者执行，并发不重复释放。
  // 派发时效：monitor 路径由 advanceOnce 同轮继续 dispatchReadyEntries；dashboard 路径调用方已有 advanceProject
  await releaseDependenciesOnCancelledTarget(Number(entry.project_id), Number(entry.requirement_id))
    .catch(() => undefined);
  return true;
}
