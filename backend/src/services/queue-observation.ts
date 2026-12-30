// M2 团队任务观测（状态/执行人/降级签名三缓存、blocked/卡死边沿事件、原因摘要、启动重建、读取器注册）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { exec, query } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
// REQ-2026-1737（R4 契约 1）：观测共享事实存储（DB 权威；off 模式整体旁路，逐字现状）
import {
  observeStatus, applyStalled, recordDegradedSig, clearDegradedSig,
  upsertExecutor, clearExecutor, deleteObservation, reconcileRebuild,
  loadObservations, loadDegradedSigs, type ObservationSnapshot,
} from './team-task-observation-store';
import {
  addRequirementEvent, registerTeamTaskObservationReader, registerTeamTaskExecutorReader,
  registerStallDiagnosisReader,
} from './requirement-service';
import {
  detectStalledSubtasks, detectStalledSubtasksWithRoomCheck,
  roomActivityCacheEntry, resetRoomActivityCache,
  type TeamSubTaskStallDto,
} from './requirement-team-service';
import { resolveTaskBinding, buildBoundTaskContext } from './agent-team-service';
// REQ-2026-1779：后台诊断分段 Trace + 并发限额原语（隔离调度主循环）
import { TeamTaskTrace, traceErrorCode } from './team-task-trace';
import { createLimiter, concurrencyFromEnv } from './concurrency';
// REQ-2026-1558（设计 §3.2 C4/C5/C6）：监控/重建/取消统一经绑定解析原语取 homeserver/Task API 基址，
// 不再直接使用 forQueue/requireProjectAgentCtx/resolveHomeserverBase（当前环境推导根因消除）
import { getTeamTask, listTaskEvents, currentProcessingAgent, type TeamTaskEvent } from '../adapters/agentteams-task';
import { SELECT_QUEUE, type QueueRow } from './queue-store';
// REQ-2026-1653（D2/§2.3）：blocked 边沿租约等待登记（additive 挂点；双证据分类在 lease-wait-service，
// 本模块既有边沿事件/缓存逻辑逐字不动；函数级运行期引用，防模块环）
import { registerLeaseWaitFromBlocked } from './lease-wait-service';

/** 团队任务状态观测缓存（REQ-2026-1025，TL 决策：内存态 Map，零 DDL）。
 *  key=teamTaskId；monitorHead 每 30s 观测写入，listQueue/queryEntry 读取并入 DTO。
 *  取舍（写明于 MR）：
 *  - 重启丢失可接受——重启后首轮观测重建；若任务仍 blocked 会再写一条 blocked 事件（事件多写一条比不写强）；
 *  - 边沿触发去重依赖本缓存：仅状态变化写时间线，持续 blocked 期间每轮只刷新观测时间不刷事件；
 *  - 任务收敛终态（completed/failed/cancelled）即清理对应键，防止无界增长；
 *    监控异常路径（凭证/查询失败）保留缓存——任务真实状态未知，保留以便恢复后边沿判定延续。 */
interface TeamTaskObservation {
  status: string;
  blockedReason: string | null;
  /** 进入 blocked 的边沿观测时间（ms）；持续 blocked 期间保留，解除后清空 */
  blockedAt: number | null;
  /** HD-BUG-xxx：卡死/启动异常子任务计数（内存态观测；终态/blocked 为 0，卡死解除清 0） */
  stalledCount: number;
  /** 进入卡死态的边沿观测时间（ms）；持续卡死期间保留，解除后清空 */
  stalledAt: number | null;
  observedAt: number;
}

export const teamTaskObserved = new Map<string, TeamTaskObservation>();

/** REQ-2026-1558（设计 §3.3 D4）：已绑定条目监控降级留痕——error 列记录最近瞬态错误（status 保持 sent），
 *  时间线事件按错误签名节流（同签名零重复；恢复后清签名，再次降级重新留痕）。内存态，重启首轮视为新签名。 */
export const monitorDegradedSig = new Map<number, string>();

export async function recordMonitorDegraded(entry: QueueRow, taskId: string, msg: string): Promise<void> {
  await exec('UPDATE requirement_queue SET error=$1, updated_at=NOW() WHERE id=$2', [msg.slice(0, 500), entry.id])
    .catch(() => undefined);
  const sig = msg.slice(0, 200);
  // REQ-2026-1737（R4 契约 1）：降级签名翻转落 DB（同签名零重复全局恰 1 次）+ 同事务事件；
  // Map 保留为同步读取器缓存（写穿透）。DB 异常 → 回落进程内签名口径（可用性优先，下轮自愈）。
  if (config.crossPodGuards) {
    try {
      await recordDegradedSig({ entryId: Number(entry.id), sig, requirementId: Number(entry.requirement_id), taskId, msg });
      monitorDegradedSig.set(Number(entry.id), sig);
      return;
    } catch (e) {
      console.warn('[queue-observation] R4 降级签名 DB 路径异常，本轮回落进程内口径：', e instanceof Error ? e.message : String(e));
    }
  }
  if (monitorDegradedSig.get(Number(entry.id)) === sig) return;
  monitorDegradedSig.set(Number(entry.id), sig);
  await addRequirementEvent(entry.requirement_id, 'agent_team_sync_degraded', null,
    `任务同步暂不可用（taskId=${taskId}）：${msg.slice(0, 300)}；条目保持执行中，下一轮轮询自动重试`, { taskId })
    .catch(() => undefined);
}

/** REQ-2026-1704（设计契约 docs/design/2026-12-23-req-2026-1704-queue-sync-error-clear.md §3）：
 *  同步恢复 → 清瞬态同步错误（与 recordMonitorDegraded 同模块；挂点 = monitorHead getTeamTask 成功
 *  恢复点，与 monitorDegradedSig.delete 同点位）。三重守卫：id 精确 + status='sent'（终态/取消/重试
 *  路径 status 变更天然排除，设计 §4）+ error IS NOT NULL（幂等，稳态零行命中）。
 *  不以内存签名为门控——签名重启即丢，DB 守卫仍可清存量滞留错误（现网 #308，设计 §4.6）。
 *  updated_at=NOW() 显式更新（无 ON UPDATE 触发器）；best-effort 不阻塞收敛，失败下轮 30s 自愈。 */
export async function clearMonitorDegraded(entryId: number): Promise<void> {
  await exec(
    "UPDATE requirement_queue SET error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'sent' AND error IS NOT NULL",
    [entryId]).catch(() => undefined);
  // REQ-2026-1737（R4 契约 1）：恢复清 DB 签名（与 error 清同点位；清后再次降级 = 新边沿）；best-effort
  if (config.crossPodGuards) await clearDegradedSig(entryId).catch(() => undefined);
}

// REQ-2026-1447：向 requirement-service 注册观测读取器（列表徽标聚合只读内存缓存，规避循环依赖；缓存本体零改动）
// REQ-2026-1473 决策⑧：返回完整观测视图（status + blockedReason + blockedAt），供 GET /team-task DTO 只读并入；徽标消费点取 .status
// REQ-2026-1737（R4 契约 1）：读取器契约不改（同步、视图形状不变）——缓存本体升级为 DB 共享事实的写穿透缓存：
// 监控 Pod 写穿透即时一致；冷 Pod 启动水合 + 心跳周期水合（≤15s）+ 缺失触发单任务水合（fire-and-forget，
// 节流 2s，FE 下一轮轮询即见事实）。DB 是去重权威，缓存陈旧不影响边沿恰 1 次（设计 §4.4）。
registerTeamTaskObservationReader(taskId => {
  const o = teamTaskObserved.get(taskId);
  if (!o) maybeRefreshFromDb(taskId);
  return o ? { status: o.status, blockedReason: o.blockedReason, blockedAt: o.blockedAt } : null;
});

/* ---------------- REQ-2026-1737（R4 契约 1）：共享事实水合（DB → 进程内缓存） ---------------- */

/** 单任务缺失触发水合节流（防 FE 高频轮询打 DB；2s 内同任务至多一次） */
const refreshThrottle = new Map<string, number>();

/** 读取器缺失命中 → fire-and-forget 单任务水合（off no-op；失败静默，心跳周期水合兜底） */
function maybeRefreshFromDb(taskId: string): void {
  if (!config.crossPodGuards) return;
  const now = Date.now();
  if (now - (refreshThrottle.get(taskId) ?? 0) < 2000) return;
  refreshThrottle.set(taskId, now);
  void hydrateObservationCaches([taskId]).catch(() => undefined);
}

/** DB 行快照 → 本地缓存（写穿透用：本 Pod 刚提交的事务，值最新） */
function applySnapshotToCache(taskId: string, row: ObservationSnapshot | null): void {
  if (!row || !row.status) return;
  teamTaskObserved.set(taskId, {
    status: row.status,
    blockedReason: row.blocked_reason,
    blockedAt: row.blocked_at ? new Date(row.blocked_at).getTime() : null,
    stalledCount: Number(row.stalled_count ?? 0),
    stalledAt: row.stalled_at ? new Date(row.stalled_at).getTime() : null,
    observedAt: Date.now(),
  });
  if (row.executor_display_name !== null) {
    teamTaskExecutor.set(taskId, {
      agentId: row.executor_agent_id ?? '', displayName: row.executor_display_name,
      subTaskStatus: row.executor_subtask_status ?? '', observedAt: Date.now(),
    });
  }
  if (row.diagnosis) setDiagnosisFact(taskId, row.diagnosis as unknown as StallDiagnosisFact);
}

/**
 * 共享事实水合（设计 §4.4）：把 DB 权威观测行/降级签名回填进程内缓存，供同步读取器消费。
 * 调用点：启动（index.ts，非 gated 只读）/ 心跳 watcher（全副本 ≤15s）/ DTO 批量预取 / 读取器缺失触发。
 * observed_at 守卫：DB 快照旧于本地（本 Pod 刚写穿透）→ 跳过，防水合覆盖新值；只增改不删
 * （删除只发生在终态/恢复权威点位）。off no-op；taskIds 缺省 = 全量（含降级签名表）。
 */
export async function hydrateObservationCaches(taskIds?: string[]): Promise<void> {
  if (!config.crossPodGuards) return;
  const rows = await loadObservations(taskIds);
  for (const row of rows) {
    const observedAt = row.observed_at ? new Date(row.observed_at).getTime() : 0;
    const local = teamTaskObserved.get(row.task_id);
    if (row.status && (!local || observedAt >= local.observedAt)) {
      teamTaskObserved.set(row.task_id, {
        status: row.status,
        blockedReason: row.blocked_reason,
        blockedAt: row.blocked_at ? new Date(row.blocked_at).getTime() : null,
        stalledCount: Number(row.stalled_count ?? 0),
        stalledAt: row.stalled_at ? new Date(row.stalled_at).getTime() : null,
        observedAt,
      });
    }
    const le = teamTaskExecutor.get(row.task_id);
    if (row.executor_display_name !== null) {
      if (!le || observedAt >= le.observedAt) {
        teamTaskExecutor.set(row.task_id, {
          agentId: row.executor_agent_id ?? '', displayName: row.executor_display_name,
          subTaskStatus: row.executor_subtask_status ?? '', observedAt,
        });
      }
    } else if (le && observedAt >= le.observedAt) {
      teamTaskExecutor.delete(row.task_id); // DB 已清执行人（cur=null 聚合窗口/终态），本地过期值同步清
    }
    if (row.diagnosis) {
      const f = row.diagnosis as unknown as StallDiagnosisFact;
      const lf = stallDiagnosisFacts.get(row.task_id);
      if (!lf || (f.observedAt ?? 0) >= lf.observedAt) setDiagnosisFact(row.task_id, f);
    }
  }
  if (!taskIds) {
    const sigs = await loadDegradedSigs();
    for (const s of sigs) monitorDegradedSig.set(Number(s.entry_id), s.sig);
  }
}

/** REQ-2026-1527：团队任务当前执行人观测缓存（内存态 Map，零 DDL；生命周期与 teamTaskObserved 严格一致）。
 *  key=teamTaskId；monitorHead 每 30s 写入（复用同一次 currentProcessingAgent 计算，零新增上游调用），
 *  G1（agent-team-service）/G3（requirement-service）经读取器只读消费。
 *  取舍（与观测缓存逐字一致）：重启丢失可接受——rebuild 回填 best-effort，缺失显示「待确认」，
 *  首轮轮询自愈；终态（completed/failed/cancelled）即清理对应键，防止无界增长；
 *  监控异常路径（凭证/查询失败）保留缓存——真实状态未知，保留以便恢复后延续。 */
interface TeamTaskExecutorObservation {
  /** currentProcessingAgent 提取（@agent-<id>:… localpart；非 agent- 前缀为空串） */
  agentId: string;
  /** assignedTo.displayName 原样 */
  displayName: string;
  /** 该子任务 AC 原始状态（in_progress/blocked/pending_review/assigned…） */
  subTaskStatus: string;
  observedAt: number;
}

export const teamTaskExecutor = new Map<string, TeamTaskExecutorObservation>();

// REQ-2026-1527：向 requirement-service 注册执行人读取器（与观测读取器并列；observedAt 不外泄）
// REQ-2026-1737（R4 契约 1）：缺失触发单任务水合（冷 Pod 执行人不再永久「待确认」；契约不改）
registerTeamTaskExecutorReader(taskId => {
  const o = teamTaskExecutor.get(taskId);
  if (!o) maybeRefreshFromDb(taskId);
  return o ? { agentId: o.agentId, displayName: o.displayName, subTaskStatus: o.subTaskStatus } : null;
});

/* ---------------- REQ-2026-1779：疑似停滞复核唯一后台通道（设计 §3） ----------------
 * 状态接口（getRequirementTeamTask）零 Matrix 依赖：heartbeat 类复核事实只读消费本通道产出的
 * 诊断缓存（带时效 TTL，缺失/过期/失败不误报）。本通道治理：
 * - 去重：同「绑定(taskApiBase)+任务」诊断在途时不重复入队（dedup_skip Trace 标记）；
 * - 限额：分页/单页/总耗时预算在 fetchRoomLastActivity（env 可配）；全局并发上限
 *   HD_STALL_DIAGNOSIS_CONCURRENCY（缺省 2，0=直通回退）；诊断事实缓存容量上限防无界增长；
 * - 隔离：诊断 detached 执行（void），observeTeamTask/monitorHead 主循环绝不 await Matrix 翻页；
 * - 失败/过期/恢复/终态清理：失败落 failed 事实（状态侧保守抑制）；消费侧 TTL 过期即弃；
 *   成功诊断自然覆盖失败事实（恢复）；终态清事实/在途/房间缓存（cleanupStallDiagnosis）。
 * 边沿事件（agent_team_task_stalled / stall_resumed）自本通道诊断完成时点产出（原 observeTeamTask
 * 内联判定搬移至此）：仅当观测缓存状态仍与诊断时一致才写，持续卡死只刷缓存不刷事件（纪律逐字保持）。 */

const DIAG_TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/** 诊断事实（内存态，零 DDL；生命周期与观测缓存一致：终态清理 + 容量上限 + 消费侧 TTL） */
export interface StallDiagnosisFact {
  /** 观测完成时刻（ms；房间缓存命中时 = 缓存采集时刻，时效如实） */
  observedAt: number;
  baseUrl: string;
  roomId: string;
  /** 房间读取成功且取得活跃度（空 map 亦成功）；false = 未读取（无候选）或读取失败 */
  ok: boolean;
  readAttempted: boolean;
  activity: Record<string, number> | null;
  /** 诊断时点的复核后卡死清单（边沿判定用；状态侧以实时快照重算，不直接透传本清单） */
  stalled: TeamSubTaskStallDto[];
}
export const stallDiagnosisFacts = new Map<string, StallDiagnosisFact>();
/** 在途诊断去重键 = taskApiBase|taskId（绑定+任务） */
const diagnosisInflight = new Map<string, Promise<void>>();
/** 全局诊断并发上限（读时取值；与监控并发闸门相互独立） */
const diagnosisLimiter = createLimiter(() => concurrencyFromEnv('HD_STALL_DIAGNOSIS_CONCURRENCY', 2));
const DIAG_FACTS_MAX = 500;

// 向 requirement-service 注册诊断事实读取器（与观测/执行人读取器同模块同机制：var 承载防导入顺序
// TDZ，任意 CJS 循环导入顺序安全；状态路径 requirement-team-service 经既有 import 边只读消费）
registerStallDiagnosisReader(taskId => {
  const f = stallDiagnosisFacts.get(taskId);
  if (!f) maybeRefreshFromDb(taskId); // REQ-2026-1737（R4 契约 1）：冷 Pod 诊断事实水合（契约不改）
  return f ? { observedAt: f.observedAt, roomId: f.roomId, ok: f.ok, readAttempted: f.readAttempted, activity: f.activity } : null;
});

function setDiagnosisFact(taskId: string, fact: StallDiagnosisFact): void {
  stallDiagnosisFacts.set(taskId, fact);
  while (stallDiagnosisFacts.size > DIAG_FACTS_MAX) {
    const oldestKey = stallDiagnosisFacts.keys().next().value;
    if (oldestKey === undefined) break;
    stallDiagnosisFacts.delete(oldestKey);
  }
}

/** 终态清理（observeTeamTask 终态分支 / finishCompleted / convergeCancelled / rebuild 终态同点位调用）：
 *  清诊断事实 + 在途键 + 房间活跃度缓存，防无界增长与过期事实残留 */
export function cleanupStallDiagnosis(taskId: string, roomId?: string | null): void {
  const fact = stallDiagnosisFacts.get(taskId);
  stallDiagnosisFacts.delete(taskId);
  const rid = roomId ?? fact?.roomId;
  if (rid) resetRoomActivityCache(rid);
  for (const k of [...diagnosisInflight.keys()]) {
    if (k.endsWith('|' + taskId)) diagnosisInflight.delete(k);
  }
}

/** 隔离测试钩子：清全部诊断状态（事实/在途/房间缓存/观测与执行人缓存——防跨用例 detached 诊断串扰） */
export function resetStallDiagnosis(): void {
  stallDiagnosisFacts.clear();
  diagnosisInflight.clear();
  resetRoomActivityCache();
  teamTaskObserved.clear();
  teamTaskExecutor.clear();
}

/** 只读统计（隔离测试/诊断用；不含凭证） */
export function stallDiagnosisStats(): { facts: number; inflight: string[]; limiter: { inflight: number; queued: number; limit: number } } {
  return { facts: stallDiagnosisFacts.size, inflight: [...diagnosisInflight.keys()], limiter: diagnosisLimiter.stats() };
}

export interface StallDiagnosisRequest {
  requirementId: number;
  entryId: number | null;
  /** 执行轮次（Trace 关联；队列 attempt / 执行行 attempt） */
  attempt: number | null;
  taskId: string;
  taskStatus: string;
  ctx: { baseUrl: string; accessToken: string };
  task: Record<string, unknown>;
  /** 启动重建路径：只回填缓存，不写时间线事件（避免重启重复播报，既有纪律） */
  suppressEvents?: boolean;
}

/** 诊断完成 → 边沿事件 + 观测缓存 stalled 字段更新（状态守卫：观测仍在且状态一致才应用）。
 *  事件写失败不阻塞缓存更新（下轮诊断自愈）；持续卡死只刷缓存不刷事件（与 blocked 边沿纪律一致）。 */
async function applyDiagnosisResult(req: StallDiagnosisRequest, stalled: TeamSubTaskStallDto[], trace: TeamTaskTrace): Promise<void> {
  // REQ-2026-1737（R4 契约 1）：on 模式卡死边沿权威落 DB（状态守卫 + 0↔>0 翻转领取 + 同事务事件，
  // 全局恰 1 次；diagnosis 事实投影同事务共享）；DB 异常回落进程内口径（下轮自愈）。off 逐字现状。
  if (config.crossPodGuards) {
    try {
      const localObs = teamTaskObserved.get(req.taskId);
      const wasStalled = (localObs?.stalledCount ?? 0) > 0;
      const isStalled = stalled.length > 0;
      const summary = stalled.map(s => `「${s.title || s.subTaskId}」${s.reason}`).join('；');
      const fact = stallDiagnosisFacts.get(req.taskId);
      const r = await applyStalled({
        taskId: req.taskId, requirementId: req.requirementId, taskStatus: req.taskStatus,
        stalledCount: stalled.length,
        factJson: JSON.stringify(fact ?? {
          observedAt: Date.now(), baseUrl: req.ctx.baseUrl, roomId: '', ok: false, readAttempted: false, activity: null, stalled: [],
        }),
        stalledEvent: {
          eventType: 'agent_team_task_stalled',
          message: `检测到子任务执行异常（taskId=${req.taskId}）：${summary.slice(0, 500)}`,
          payload: {
            taskId: req.taskId, queueEntryId: req.entryId,
            stalled: stalled.map(s => ({ subTaskId: s.subTaskId, title: s.title, kind: s.kind })),
          },
        },
        resumedEvent: {
          eventType: 'agent_team_task_stall_resumed',
          message: `子任务执行异常已解除，恢复推进（taskId=${req.taskId}，当前状态：${req.taskStatus}）`,
          payload: { taskId: req.taskId, queueEntryId: req.entryId, teamTaskStatus: req.taskStatus },
        },
        suppressEvents: req.suppressEvents,
      });
      if (!r.applied) {
        trace.mark('edge_skip', { reason: 'status_changed' }); // 观测已清理/状态已变 → 诊断过期丢弃（现状守卫语义）
        return;
      }
      const cur = teamTaskObserved.get(req.taskId);
      if (cur && cur.status === req.taskStatus && !DIAG_TERMINAL.has(cur.status) && cur.status !== 'blocked') {
        teamTaskObserved.set(req.taskId, {
          ...cur,
          stalledCount: stalled.length,
          stalledAt: isStalled ? (cur.stalledAt ?? Date.now()) : null,
        });
      }
      trace.mark('edges', { stalled: stalled.length, wasStalled, events: req.suppressEvents ? 0 : (r.edge ? 1 : 0) });
      return;
    } catch (e) {
      console.warn('[queue-observation] R4 卡死边沿 DB 路径异常，本轮回落进程内口径：', e instanceof Error ? e.message : String(e));
    }
  }
  const obs = teamTaskObserved.get(req.taskId);
  if (!obs || obs.status !== req.taskStatus || DIAG_TERMINAL.has(obs.status) || obs.status === 'blocked') {
    trace.mark('edge_skip', { reason: !obs ? 'no_obs' : 'status_changed' });
    return; // 观测已清理（终态）或状态已变 → 本次诊断过期，丢弃（下一轮自愈）
  }
  const wasStalled = (obs.stalledCount ?? 0) > 0;
  const isStalled = stalled.length > 0;
  if (!req.suppressEvents) {
    if (isStalled && !wasStalled) {
      const summary = stalled.map(s => `「${s.title || s.subTaskId}」${s.reason}`).join('；');
      await addRequirementEvent(req.requirementId, 'agent_team_task_stalled', null,
        `检测到子任务执行异常（taskId=${req.taskId}）：${summary.slice(0, 500)}`,
        {
          taskId: req.taskId, queueEntryId: req.entryId,
          stalled: stalled.map(s => ({ subTaskId: s.subTaskId, title: s.title, kind: s.kind })),
        }).catch(() => undefined);
    } else if (!isStalled && wasStalled) {
      await addRequirementEvent(req.requirementId, 'agent_team_task_stall_resumed', null,
        `子任务执行异常已解除，恢复推进（taskId=${req.taskId}，当前状态：${req.taskStatus}）`,
        { taskId: req.taskId, queueEntryId: req.entryId, teamTaskStatus: req.taskStatus }).catch(() => undefined);
    }
  }
  // 事件 await 期间状态可能再变 → 重读守卫后仅更新 stalled 字段（其余字段保留观测时点值）
  const cur = teamTaskObserved.get(req.taskId);
  if (!cur || cur.status !== req.taskStatus || DIAG_TERMINAL.has(cur.status) || cur.status === 'blocked') return;
  teamTaskObserved.set(req.taskId, {
    ...cur,
    stalledCount: stalled.length,
    stalledAt: isStalled ? (cur.stalledAt ?? Date.now()) : null,
  });
  trace.mark('edges', { stalled: stalled.length, wasStalled, events: req.suppressEvents ? 0 : (isStalled !== wasStalled ? 1 : 0) });
}

/** 调度一次疑似停滞复核（detached，绝不阻塞调用方主循环）。
 *  返回 {scheduled, deduped}：deduped=true = 同绑定+任务在途，本次不重复入队（AC4 去重）。
 *  终态/blocked 不调度（与既有观测口径一致）。诊断失败落 failed 事实（状态侧保守抑制，不误报）。 */
export function scheduleStallDiagnosis(req: StallDiagnosisRequest): { scheduled: boolean; deduped: boolean } {
  if (DIAG_TERMINAL.has(req.taskStatus) || req.taskStatus === 'blocked') return { scheduled: false, deduped: false };
  const key = req.ctx.baseUrl + '|' + req.taskId;
  if (diagnosisInflight.has(key)) {
    const t = new TeamTaskTrace({ channel: 'diagnosis', taskId: req.taskId, requirementId: req.requirementId, round: req.attempt });
    t.mark('dedup_skip', { inflight: true });
    t.finish(true);
    return { scheduled: false, deduped: true };
  }
  const rawSubTasks = Array.isArray(req.task.subTasks) ? (req.task.subTasks as Array<Record<string, unknown>>) : [];
  const roomId = typeof req.task.roomId === 'string' ? req.task.roomId : '';
  const homeserver = req.ctx.baseUrl.replace(/\/agentteams-app\/?$/, '');
  const trace = new TeamTaskTrace({ channel: 'diagnosis', taskId: req.taskId, requirementId: req.requirementId, round: req.attempt });
  const p = diagnosisLimiter.run(async () => {
    const t0 = Date.now();
    const now = Date.now();
    const first = detectStalledSubtasks(rawSubTasks, now);
    const heartbeatCandidates = first.filter(s => s.kind === 'heartbeat').length;
    trace.markTimed('detect', Date.now() - t0, true, { candidates: first.length, heartbeat: heartbeatCandidates });
    const needRoom = !!roomId && heartbeatCandidates > 0;
    // 复核唯一入口（纯检测 + 条件房间活跃度交叉验证；分页/总耗时/单页预算与逐页 Trace 在其内治理）
    const stalled = await detectStalledSubtasksWithRoomCheck(
      rawSubTasks, now, needRoom ? { homeserver, accessToken: req.ctx.accessToken, roomId } : null, { trace });
    const cacheEntry = needRoom ? roomActivityCacheEntry(roomId) : null;
    const activity = cacheEntry?.activity ?? null;
    const ok = needRoom && activity !== null;
    const fact: StallDiagnosisFact = {
      observedAt: needRoom && cacheEntry ? cacheEntry.at : Date.now(),
      baseUrl: req.ctx.baseUrl, roomId, ok, readAttempted: needRoom, activity, stalled,
    };
    // 诊断期间任务可能已终态收敛 → 丢弃结果并清理（不污染终态、不残留事实）
    const cur = teamTaskObserved.get(req.taskId);
    if (!cur || DIAG_TERMINAL.has(cur.status)) {
      cleanupStallDiagnosis(req.taskId, roomId);
      trace.mark('discard', { reason: !cur ? 'no_obs' : 'terminal' });
      return;
    }
    setDiagnosisFact(req.taskId, fact);
    if (needRoom && !ok) {
      // 失败不误报（AC5）：房间读取失败时不写新卡死边沿、不改 stalledCount（保留上次核实值），
      // 仅落 failed 事实供状态侧保守抑制；下一轮 30s 诊断自愈
      trace.mark('edge_skip', { reason: 'room_failed' });
      return;
    }
    await applyDiagnosisResult(req, stalled, trace);
  }).catch(e => {
    // 非预期失败：落 failed 事实（状态侧保守抑制防误报）+ 时间线不写（下轮 30s 自愈）
    const code = traceErrorCode(e);
    trace.mark('diagnosis_error', { code });
    const roomId2 = typeof req.task.roomId === 'string' ? req.task.roomId : '';
    const cur = teamTaskObserved.get(req.taskId);
    if (cur && !DIAG_TERMINAL.has(cur.status)) {
      setDiagnosisFact(req.taskId, {
        observedAt: Date.now(), baseUrl: req.ctx.baseUrl, roomId: roomId2,
        ok: false, readAttempted: true, activity: null, stalled: [],
      });
    }
  }).finally(() => {
    diagnosisInflight.delete(key);
    trace.finish(true);
  });
  diagnosisInflight.set(key, p);
  return { scheduled: true, deduped: false };
}

/** 提取阻塞原因摘要（best-effort）：取最新一条顶层 blocked_reported 事件的 content.reason。
 *  事件接口可能滞后/缺原因 → 返回 null，由前端回落默认文案「团队任务等待人工介入」。
 *  摘要截断 200 字，供时间线 message 与 DTO 透传展示。 */
async function fetchBlockReason(
  ctx: { baseUrl: string; accessToken: string }, taskId: string,
): Promise<string | null> {
  const events = await listTaskEvents({ ...ctx, taskId, type: 'blocked_reported', limit: 100 });
  // 优先顶层任务的阻塞事件；仅有子任务阻塞事件时退而取之（级联阻塞场景）
  const topLevel = events.filter(e => !e.subTaskId);
  const pool = topLevel.length ? topLevel : events;
  let latest: TeamTaskEvent | undefined;
  for (const e of pool) {
    if (!latest) { latest = e; continue; }
    const a = Date.parse(e.createdAt) || 0;
    const b = Date.parse(latest.createdAt) || 0;
    if (a >= b) latest = e;
  }
  const reason = latest ? String(latest.content.reason ?? '').trim() : '';
  return reason ? reason.slice(0, 200) : null;
}

/** 取消原因摘要（REQ-2026-1468，best-effort，与 fetchBlockReason 同构）：
 *  读顶层任务的取消事件取 content.reason。事件类型名 task_cancelled 未经在线实证
 *  （平台契约表仅覆盖端点）：类型不符/无事件/请求失败一律回落 null，不阻塞收敛；
 *  QA E2E 实证真实类型名后如有出入仅修正本函数常量。取消是顶层动作，不回退子任务事件。 */
export async function fetchCancelReason(
  ctx: { baseUrl: string; accessToken: string }, taskId: string,
): Promise<string | null> {
  const events = await listTaskEvents({ ...ctx, taskId, type: 'task_cancelled', limit: 100 });
  const topLevel = events.filter(e => !e.subTaskId);
  let latest: TeamTaskEvent | undefined;
  for (const e of topLevel) {
    if (!latest) { latest = e; continue; }
    const a = Date.parse(e.createdAt) || 0;
    const b = Date.parse(latest.createdAt) || 0;
    if (a >= b) latest = e;
  }
  const reason = latest ? String(latest.content.reason ?? '').trim() : '';
  return reason ? reason.slice(0, 200) : null;
}

/** blocked 观测（REQ-2026-1025）：边沿触发写需求时间线 + 更新内存态观测缓存。
 *  - 进入 blocked（上次观测非 blocked）：写 agent_team_task_blocked（message 含 taskId + 阻塞摘要）；
 *  - 解除 blocked（上次观测 blocked、本次非 blocked）：写 agent_team_task_resumed（message 含 taskId），
 *    覆盖回到非终态（running/pending_review 等）与直接收敛终态两种解除路径；
 *  - 持续 blocked / 持续非 blocked：只更新缓存，不写事件（禁止每 30s 重复刷）；
 *  - 事件写成功才更新缓存 → 写失败下轮重试（至多一次语义，事件多写一条比不写强）。
 *  导出供探针复用（与 pollFlowRuns 同待遇）。 */
export async function observeTeamTask(
  entry: QueueRow, taskId: string, taskStatus: string,
  ctx: { baseUrl: string; accessToken: string },
  task?: Record<string, unknown>,
): Promise<void> {
  // REQ-2026-1737（R4 契约 1）：on 模式边沿去重权威落 DB（条件翻转领取 + 同事务事件，全局恰 1 次）；
  // DB 异常 → 回落下方进程内缓存口径（可用性优先，与现状一致；下轮自愈）。off 模式逐字现状。
  if (config.crossPodGuards) {
    try {
      await observeTeamTaskDb(entry, taskId, taskStatus, ctx, task);
      return;
    } catch (e) {
      console.warn('[queue-observation] R4 DB 观测路径异常，本轮回落进程内口径：', e instanceof Error ? e.message : String(e));
    }
  }
  const prev = teamTaskObserved.get(taskId);
  const wasBlocked = prev?.status === 'blocked';
  const isBlocked = taskStatus === 'blocked';
  const terminal = taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled';
  // REQ-2026-1779：卡死复核不再内联 await Matrix 翻页（隔离调度主循环）——改为 detached 后台诊断
  //（scheduleStallDiagnosis：绑定+任务去重、分页/总耗时/并发限额、失败/终态清理）；
  // 卡死边沿事件与 stalledCount 更新移至诊断完成时点（applyDiagnosisResult），主循环只保留 blocked 边沿。
  if (isBlocked && !wasBlocked) {
    // 进入 blocked：原因摘要 best-effort，取不到也写事件（前端回落默认文案）
    const reason = await fetchBlockReason(ctx, taskId).catch(() => null);
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_blocked', null,
      `团队任务被阻塞，等待人工介入（taskId=${taskId}）${reason ? '：' + reason : ''}`,
      { taskId, queueEntryId: entry.id, blockedReason: reason });
    teamTaskObserved.set(taskId, {
      status: taskStatus, blockedReason: reason, blockedAt: Date.now(),
      stalledCount: 0, stalledAt: null, observedAt: Date.now(),
    });
    // REQ-2026-1653（D2/§2.3）：blocked 边沿租约等待登记挂点（additive，置于既有事件/缓存写之后；
    // best-effort 发射后不管——任何失败不影响上方既有边沿事件与缓存；双证据不满足不登记，
    // 漏登记由 sweep 节流补偿扫描兜底；同批次重放经唯一索引幂等零新行零新事件）
    void registerLeaseWaitFromBlocked(entry, taskId, ctx, task).catch(() => undefined);
    return;
  }
  if (!isBlocked && wasBlocked) {
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_resumed', null,
      `团队任务阻塞已解除，恢复推进（taskId=${taskId}，当前状态：${taskStatus}）`,
      { taskId, queueEntryId: entry.id, teamTaskStatus: taskStatus });
  }

  // REQ-2026-1779：卡死边沿事件移至后台诊断完成时点（applyDiagnosisResult）——
  // 进入/解除卡死各写一条、持续卡死只刷缓存的纪律逐字保持，只是判定时点从主循环内联改为诊断异步完成。

  if (isBlocked) {
    // 持续 blocked：仅刷新观测时间，保留已缓存的原因摘要与进入时间，不重复写事件
    teamTaskObserved.set(taskId, {
      status: taskStatus, blockedReason: prev?.blockedReason ?? null,
      blockedAt: prev?.blockedAt ?? Date.now(),
      stalledCount: 0, stalledAt: null, observedAt: Date.now(),
    });
    return;
  }
  if (terminal) {
    teamTaskObserved.delete(taskId); // 终态收敛：清理缓存防止无界增长
    teamTaskExecutor.delete(taskId); // REQ-2026-1527：执行人缓存同点位清理（生命周期与观测缓存严格一致）
    // REQ-2026-1779：终态清理诊断事实/在途键/房间活跃度缓存（AC4 终态清理）
    cleanupStallDiagnosis(taskId, typeof task?.roomId === 'string' ? task.roomId : null);
  } else {
    teamTaskObserved.set(taskId, {
      status: taskStatus, blockedReason: null, blockedAt: null,
      // REQ-2026-1779：stalled 字段保留上次诊断值，由 detached 诊断完成时点更新（主循环零 Matrix 等待）
      stalledCount: prev?.stalledCount ?? 0, stalledAt: prev?.stalledAt ?? null,
      observedAt: Date.now(),
    });
    // REQ-2026-1779：调度疑似停滞复核（detached、去重、限额；绝不 await——隔离调度主循环）
    scheduleStallDiagnosis({
      requirementId: Number(entry.requirement_id), entryId: Number(entry.id),
      attempt: Number(entry.attempt ?? 1), taskId, taskStatus, ctx,
      task: task ?? {},
    });
  }
}

/** REQ-2026-1737（R4 契约 1）：on 模式观测——DB 翻转领取决定边沿（全局恰 1 次），本地缓存写穿透。
 *  语义与 legacy 逐字对齐：进入 blocked 取摘要（事务外 best-effort）+ lease-wait 登记挂点（仅边沿胜者）；
 *  持续 blocked 保留原因/进入时间；终态清行清键；非终态调度 detached 诊断（零 Matrix 等待纪律不变）。 */
async function observeTeamTaskDb(
  entry: QueueRow, taskId: string, taskStatus: string,
  ctx: { baseUrl: string; accessToken: string },
  task?: Record<string, unknown>,
): Promise<void> {
  const prev = teamTaskObserved.get(taskId); // 本地提示：仅决定是否拉摘要（去重权威在 DB 翻转）
  const wasBlocked = prev?.status === 'blocked';
  const isBlocked = taskStatus === 'blocked';
  const terminal = taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled';
  if (terminal) {
    await deleteObservation(taskId); // DB 终态清行（幂等；收敛点位另有双保险）
    teamTaskObserved.delete(taskId);
    teamTaskExecutor.delete(taskId);
    cleanupStallDiagnosis(taskId, typeof task?.roomId === 'string' ? task.roomId : null);
    return;
  }
  let reason: string | null = null;
  if (isBlocked && !wasBlocked) reason = await fetchBlockReason(ctx, taskId).catch(() => null);
  const requirementId = Number(entry.requirement_id);
  const { edge, row } = await observeStatus({
    taskId, requirementId, entryId: Number(entry.id), newStatus: taskStatus, reason,
    blockedEvent: isBlocked ? {
      eventType: 'agent_team_task_blocked',
      message: `团队任务被阻塞，等待人工介入（taskId=${taskId}）${reason ? '：' + reason : ''}`,
      payload: { taskId, queueEntryId: entry.id, blockedReason: reason },
    } : null,
    resumedEvent: !isBlocked ? {
      eventType: 'agent_team_task_resumed',
      message: `团队任务阻塞已解除，恢复推进（taskId=${taskId}，当前状态：${taskStatus}）`,
      payload: { taskId, queueEntryId: entry.id, teamTaskStatus: taskStatus },
    } : null,
  });
  applySnapshotToCache(taskId, row); // 写穿透（DB 值最新；row 缺失时保留本地提示值，水合兜底）
  if (isBlocked) {
    // REQ-2026-1653（D2/§2.3）：blocked 边沿租约等待登记挂点——仅边沿胜者发射（败者由胜者登记 + sweep 兜底）
    if (edge === 'blocked') void registerLeaseWaitFromBlocked(entry, taskId, ctx, task).catch(() => undefined);
    return;
  }
  scheduleStallDiagnosis({
    requirementId, entryId: Number(entry.id),
    attempt: Number(entry.attempt ?? 1), taskId, taskStatus, ctx,
    task: task ?? {},
  });
}

/** 启动时重建团队任务观测缓存（部署协调 P1）：重启后 blocked 可见化不再清零。
 *  只回填缓存、不写时间线事件（避免重启后重复播报 blocked）；blockedAt 以重建时间近似。
 *  REQ-2026-1527：同一次 getTeamTask 响应顺带 best-effort 回填执行人缓存（缺失如实「待确认」）。
 *  best-effort：单条失败不影响其它条目，30s 轮询会自愈。 */
export async function rebuildTeamTaskObservations(): Promise<void> {
  const rows = await query<QueueRow>(SELECT_QUEUE + " WHERE q.status = 'sent' AND q.team_task_id IS NOT NULL");
  // REQ-2026-1545（设计 §2.5）→ REQ-2026-1558（设计 §3.2 C5）：ctx 缓存键 = 项目+绑定实例+团队归属
  //（同项目不同团队/实例各解析一次，A/B 双环境在途各自恢复）；绑定不完整旧数据键追加 taskId 防串 ctx
  const ctxByProjectTeam = new Map<string, { baseUrl: string; accessToken: string } | null>();
  for (const entry of rows) {
    const taskId = String(entry.team_task_id);
    try {
      const ctxKey = entry.ac_instance
        ? `${entry.project_id}:${entry.ac_instance}:${entry.team_id ?? ''}`
        : `${entry.project_id}:legacy:${entry.team_id ?? ''}:${taskId}`;
      let ctx = ctxByProjectTeam.get(ctxKey);
      if (ctx === undefined) {
        ctx = await (async () => {
          const binding = await resolveTaskBinding(entry.project_id, Number(entry.requirement_id), { taskId });
          if (!binding) throw new AdapterError('请先配置 Agent 团队');
          const bound = await buildBoundTaskContext(entry.project_id, binding);
          return { baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken };
        })().catch(() => null);
        ctxByProjectTeam.set(ctxKey, ctx);
      }
      if (!ctx) continue;
      const resp = await getTeamTask({ baseUrl: ctx.baseUrl, accessToken: ctx.accessToken, taskId });
      // REQ-2026-1737（R4 契约 1）：on 模式 rebuild = DB 对账回填（零事件、保留 DB 边沿时间戳，设计 §4.5）；
      // 单条失败由外层 catch 兜底（轮询自愈）。off 模式逐字现状（下方 legacy 回填）。
      if (config.crossPodGuards) {
        await rebuildEntryDb(entry, taskId, resp, ctx);
        continue;
      }
      // REQ-2026-1527：同一次既有 getTeamTask 响应顺带回填执行人缓存（best-effort，零新增上游调用、
      // 不写时间线）；终态清键；非终态 cur=null（子任务全终态聚合窗口）亦清键，仍缺失如实「待确认」
      if (resp.status === 'completed' || resp.status === 'failed' || resp.status === 'cancelled') {
        teamTaskExecutor.delete(taskId);
      } else {
        const cur = currentProcessingAgent(resp.task);
        if (cur) {
          teamTaskExecutor.set(taskId, {
            agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status, observedAt: Date.now(),
          });
        } else {
          teamTaskExecutor.delete(taskId);
        }
      }
      if (resp.status === 'blocked') {
        const reason = await fetchBlockReason(ctx, taskId).catch(() => null);
        teamTaskObserved.set(taskId, {
          status: resp.status, blockedReason: reason, blockedAt: Date.now(),
          stalledCount: 0, stalledAt: null, observedAt: Date.now(),
        });
      } else if (resp.status === 'completed' || resp.status === 'failed' || resp.status === 'cancelled') {
        teamTaskObserved.delete(taskId);
        // REQ-2026-1779：重建期终态同样清理诊断缓存（AC4 终态清理）
        cleanupStallDiagnosis(taskId, typeof resp.task.roomId === 'string' ? resp.task.roomId : null);
      } else {
        // REQ-2026-1779：重建期零 Matrix 等待——先回填观测缓存（stalled 计数置 0），heartbeat 复核交
        // detached 后台诊断（suppressEvents：只回填缓存、不写时间线事件，避免重启后重复播报卡死）；
        // 诊断完成即更新计数，首轮 30s 轮询亦自愈（与 observeTeamTask 同通道同口径）。
        teamTaskObserved.set(taskId, {
          status: resp.status, blockedReason: null, blockedAt: null,
          stalledCount: 0, stalledAt: null,
          observedAt: Date.now(),
        });
        scheduleStallDiagnosis({
          requirementId: Number(entry.requirement_id), entryId: Number(entry.id),
          attempt: Number(entry.attempt ?? 1), taskId, taskStatus: resp.status,
          ctx: { baseUrl: ctx.baseUrl, accessToken: ctx.accessToken },
          task: resp.task, suppressEvents: true,
        });
      }
    } catch { /* 单条失败不影响其它条目；轮询自愈 */ }
  }
}

/** REQ-2026-1737（R4 契约 1）：on 模式 rebuild 单条对账（cache-only 纪律保持——零时间线事件）：
 *  终态清行清键；执行人同响应回填（共享事实）；blocked 重取摘要但保留 DB 进入时间（COALESCE）；
 *  非终态回填 + detached 诊断（suppressEvents，零 Matrix 等待纪律不变）。 */
async function rebuildEntryDb(
  entry: QueueRow, taskId: string,
  resp: { status: string; task: Record<string, unknown> },
  ctx: { baseUrl: string; accessToken: string },
): Promise<void> {
  const requirementId = Number(entry.requirement_id);
  const entryId = Number(entry.id);
  const terminal = resp.status === 'completed' || resp.status === 'failed' || resp.status === 'cancelled';
  if (terminal) {
    await deleteObservation(taskId);
    teamTaskObserved.delete(taskId);
    teamTaskExecutor.delete(taskId);
    cleanupStallDiagnosis(taskId, typeof resp.task.roomId === 'string' ? resp.task.roomId : null);
    return;
  }
  const cur = currentProcessingAgent(resp.task);
  if (cur) {
    await upsertExecutor({ taskId, requirementId, entryId, agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status });
    teamTaskExecutor.set(taskId, { agentId: cur.agentId, displayName: cur.displayName, subTaskStatus: cur.status, observedAt: Date.now() });
  } else {
    await clearExecutor(taskId);
    teamTaskExecutor.delete(taskId);
  }
  if (resp.status === 'blocked') {
    const reason = await fetchBlockReason(ctx, taskId).catch(() => null);
    const row = await reconcileRebuild({ taskId, requirementId, entryId, status: resp.status, reason });
    applySnapshotToCache(taskId, row);
  } else {
    const row = await reconcileRebuild({ taskId, requirementId, entryId, status: resp.status, reason: null });
    applySnapshotToCache(taskId, row);
    scheduleStallDiagnosis({
      requirementId, entryId, attempt: Number(entry.attempt ?? 1), taskId, taskStatus: resp.status,
      ctx, task: resp.task, suppressEvents: true,
    });
  }
}
