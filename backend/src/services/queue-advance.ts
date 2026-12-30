// M7 推进与轮询编排（项目串行推进锁、advanceOnce、启动补跑分析、pollQueueOnce 30s 周期全部挂点）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

/**
 * 需求管理队列：一个项目一个队列，按依赖关系派发给 Agent 团队 TL（依赖感知调度）。
 * 状态机：pending（排队中）→ sent（已发送，监控中）→ completed（已完成）/ failed（失败）/ cancelled（已取消，历史）。
 * 取消（REQ-2026-1468）：用户经 cancel 端点显式取消（source=dashboard）或 monitor 观测到团队任务
 * cancelled（含外部控制台取消，source=console）统一收敛为 cancelled 终态（不再归并 failed）；
 * cancelled 视同 completed 历史——不阻塞调度、不占并行额度，需求回退 review 可重新「发送需求队列」
 * （uniq_rq_req 唯一约束下复用该行重置 pending：attempt+1、追加队尾、依赖重新分析）。
 * 「发送需求队列」只入队，随后由代码图谱做依赖分析（requirement-dependency-service）：
 *  - 依赖分析完成且所依赖的前序需求都已完成的 pending 条目，按排队顺序自动发送，互不依赖的需求并行执行；
 *  - 依赖未完成的条目等待，全部依赖完成后自动发送；
 *  - 分析未完成 / 分析失败的条目按原串行规则发送（前面的条目都完成后），队列不会因分析问题卡死。
 *  每个项目同时执行（sent）的任务数受「并行上限」约束；failed 条目只阻塞依赖它的条目，不阻塞整队。
 * Task 完成（含 pending_review 自动验收）后需求置「已完成」、触发代码索引更新并自动推进。
 * 显式例外——「立即派发」（dispatchQueueEntryNow，REQ-2026-1015）：pending 条目可按 id 直接发送
 *  （越过排队顺序与未满足的依赖），原位标 sent 与在途任务真并行；30s 轮询监控全部 sent 条目，保证收敛。
 * blocked 可见化（REQ-2026-1025）：团队任务 blocked（等待人工介入）≠ failed ≠ completed——
 * 队列条目保持 sent 原位监控，团队任务实时状态经内存态观测缓存透传给 DTO（零 DDL），
 * 进入/解除 blocked 边沿触发需求时间线事件（agent_team_task_blocked / agent_team_task_resumed）。
 */

import { query } from '../db/pool';
import { analyzeQueueEntry } from './requirement-dependency-service';
import { purgeExpiredDraftSets } from './design-asset-service';
import { purgeOrphanBodyImages } from './requirement-body-image-service'; // REQ-2026-1721（B）：孤儿暂存正文图片清理
import { guardStaleRunningTasks } from './agent-task-service';
// REQ-2026-1735（R2）：周期收敛挂点（设计 §8.2；函数级运行期引用，模块环与既有 hotspot-refactor ↔ queue-advance 先例同形）
import { config } from '../config';
import { convergeStaleWork, purgeExpiredAsyncState } from './recovery-sweep';
// REQ-2026-1737（R4 契约 1）：观测事实孤儿行 TTL 清扫（纯 DB 模块，无模块环；off 内部 no-op）
import { purgeOrphanObservations } from './team-task-observation-store';
import { convergePausingProjects } from './project-pause-service';
// 周期优化（2026-12-17 两设计文档）：依赖保鲜 + 热点拆分对账/扫描，挂既有 30s 周期。
// 与本模块的模块级循环沿用 queue↔dependency 既有纪律：函数级运行期引用、模块顶层零跨模块调用
import { maybeRefreshStaleDependencies } from './dependency-freshness-service';
import { maybeScanHotspots, reconcileRefactorPauses } from './hotspot-refactor-service';
// REQ-2026-1515：视觉验收采集证据 sweep（既有 30s 队列轮询周期内追加的有界步骤，设计 §6.6）
import { sweepVisualCaptures } from './visual-acceptance-service';
// REQ-2026-1653（D4/§4.1）：租约等待 sweep（既有 30s 周期追加的有界 best-effort 步骤，不新增定时器；
// 漏事件定期补偿=30s 周期本身；release 触发/启动补偿为独立挂点，进程内 coalesce 防叠加）
import { sweepLeaseWaits } from './lease-wait-service';
import { queueHead, SELECT_QUEUE, type QueueRow, type AdvanceResult } from './queue-store';
import { monitorHead } from './queue-monitor';
import { dispatchReadyEntries } from './queue-dispatch';
// REQ-2026-1764（设计 D4.6）：推进链操作者透传（type-only，运行期零循环）
import type { AuditActor } from './audit-service';

/** REQ-2026-1512：暂存资料集清理节流时间戳（pollQueueOnce 内每小时至多一次；重启清零 → 启动后首轮即清理） */
let lastDraftPurgeAt = 0;

/** 单轮推进：监控队首 sent 条目；队首完成后继续推进；随后派发所有依赖就绪的 pending 条目（最多 20 轮防失控） */
async function advanceOnce(projectId: number, origin?: AuditActor): Promise<AdvanceResult> {
  let last: AdvanceResult = { action: 'idle' };
  for (let i = 0; i < 20; i++) {
    const head = await queueHead(projectId);
    let headFinished = false;
    if (head?.status === 'sent') {
      last = await monitorHead(head);
      headFinished = last.action === 'finished';
    } else if (head?.status === 'failed') {
      last = { action: 'blocked', entryId: head.id };
    }
    const dispatched = await dispatchReadyEntries(projectId, origin);
    if (dispatched.action !== 'idle') last = dispatched;
    if (!headFinished) break;
  }
  return last;
}

interface AdvanceLock { rerun: boolean; waiters: Array<(result: AdvanceResult) => void>; done: Promise<AdvanceResult> }

const advanceLocks = new Map<number, AdvanceLock>();

/** 推进项目队列。同一项目串行执行：入队、分析完成、30s 轮询可能同时触发推进，并发推进会相互干扰
 *  （例如把「刚抢占、派发请求尚未返回」的条目误判为缺少任务号）。推进进行中又有新的触发时，
 *  待当前推进结束后再补跑一轮，保证触发不丢失。 */
export function advanceProject(projectId: number, origin?: AuditActor): Promise<AdvanceResult> {
  const existing = advanceLocks.get(projectId);
  if (existing) {
    existing.rerun = true;
    return new Promise<AdvanceResult>(resolve => { existing.waiters.push(resolve); });
  }
  const lock: AdvanceLock = { rerun: false, waiters: [], done: Promise.resolve({ action: 'idle' }) };
  advanceLocks.set(projectId, lock);
  lock.done = (async (): Promise<AdvanceResult> => {
    let last: AdvanceResult = { action: 'idle' };
    try {
      do {
        lock.rerun = false;
        // REQ-2026-1764（设计 D4.6）：origin 取首个调用方（锁合并窗口内归属锁持有者，best-effort 成文接受）；
        // poller 不传 = 派发事件 operator 缺省 system（auto-advance）
        last = await advanceOnce(projectId, origin);
      } while (lock.rerun);
      return last;
    } finally {
      advanceLocks.delete(projectId);
      for (const waiter of lock.waiters) waiter(last);
    }
  })();
  return lock.done;
}

/** 服务启动时补跑：上次停机时处于「分析中」的条目、等待代码索引更新的条目，以及升级前入队、尚未做过依赖分析的条目 */
export async function resumePendingAnalyses(): Promise<void> {
  const rows = await query<{ id: number }>(
    "SELECT id FROM requirement_queue WHERE status = 'pending' AND dep_status IN ('none', 'analyzing', 'waiting')");
  for (const r of rows) void analyzeQueueEntry(Number(r.id)).catch(() => undefined);
}

/** 轮询所有队列项目（30s 一次，由 poller 调用）：队首推进链 + 全量 sent 条目收敛监控。
 *  REQ-2026-1015：立即派发的插队条目即使始终不是队首，也在本轮扫描内收敛（completed/自动验收/failed）；
 *  同一轮询周期同一 sent 条目至多监控一次（advanceProject 已监控过的 sent 队首跳过）；扫描不触发队首链推进。 */
/* REQ-2026-1723 阶段二：整轮在途守卫——30s tick / 路由手动触发并发时上一轮在途则跳过本轮
 *（poller 侧 tick 守卫之外的二层兜底）；finally 必释放（异常不锁死，下轮自愈不漏推进）。 */
let pollQueueInflight = false;
let pollQueueSkipped = 0;

/** 只读守卫统计（诊断/隔离测试用；advanceLocks 为既有项目串行推进锁计数） */
export function queueAdvanceGuardStats(): { pollQueueInflight: boolean; pollQueueSkipped: number; advanceLocks: number } {
  return { pollQueueInflight, pollQueueSkipped, advanceLocks: advanceLocks.size };
}

export async function pollQueueOnce(): Promise<void> {
  if (pollQueueInflight) {
    pollQueueSkipped++;
    console.warn('[queue-advance] 防重叠：上一轮仍在途，跳过本轮');
    return;
  }
  pollQueueInflight = true;
  try { await pollQueueOnceInner(); } finally { pollQueueInflight = false; } // 异常必释放
}

async function pollQueueOnceInner(): Promise<void> {
  // REQ-2026-1512：过期未绑定暂存资料集顺带清理（每小时至多一次，复用队列轮询节奏，不新增定时器；
  // 启动时另有一次，见 index.ts；bound 集永不清理，设计 D8/§7.4）
  if (Date.now() - lastDraftPurgeAt >= 3_600_000) {
    lastDraftPurgeAt = Date.now();
    await purgeExpiredDraftSets().catch(() => undefined);
    // REQ-2026-1721（B）：孤儿暂存正文图片顺带清理（复用同一小时级节流，不新增定时器；已绑定行永不清理）
    await purgeOrphanBodyImages().catch(() => undefined);
    // REQ-2026-1736（R3）：三类异步状态 TTL 周期清扫（复用同一小时级节流，无新定时器；HD_ASYNC_STATE_DB=off 内部 no-op）
    await purgeExpiredAsyncState().catch(() => undefined);
    // REQ-2026-1737（R4 契约 1）：观测事实孤儿行 TTL 清扫（复用同一小时级节流，无新定时器；HD_CROSS_POD_GUARDS=off 内部 no-op）
    await purgeOrphanObservations().catch(() => undefined);
  }
  // HD-BUG-005：最大运行时长守卫挂队列轮询节奏，收敛超龄 running agent_task（best-effort，不阻塞队列推进）
  await guardStaleRunningTasks().catch(() => undefined);
  // REQ-2026-1735（R2）：周期收敛挂既有 30s 队列轮询（leader-only，无新定时器；设计 §8.2）。
  // off 模式零调用——旧谓词「在途即收敛」周期化会杀死所有活任务，严禁挂接（convergeStaleWork 内部亦 no-op 双保险）
  if (config.recoveryPodAware) await convergeStaleWork().catch(() => undefined);
  const rows = await query<{ project_id: number }>(
    'SELECT DISTINCT project_id FROM requirement_queue');
  for (const r of rows) {
    const projectId = Number(r.project_id);
    const headBefore = await queueHead(projectId);
    await advanceProject(projectId).catch(() => undefined);
    // 全量 sent 收敛扫描：team_task_id IS NOT NULL 过滤「刚被抢占、尚未回写 taskId」的派发窗口条目，
    // 避免误入 monitorHead 缺 taskId 失败路径（该窗口条目下一轮自然纳入）
    // REQ-2026-1733 DEF-1733-02（additive）：流程条目 solo 节点 team_task_id 恒 NULL（用 agent_task_id），
    // 原过滤将其排除出周期扫描 → 非队首 solo 流程条目永不推进。扩为 OR workflow_instance_id IS NOT NULL：
    // 实例已创建的流程条目（含 solo）进入扫描 → monitorHead 流程分支 → reconcileWorkflowEntry 对账推进；
    // 严格 additive——非流程条目（workflow_instance_id NULL）覆盖面逐字不变；派发窗口（实例未回写）仍排除。
    const sentRows = await query<QueueRow>(
      SELECT_QUEUE + " WHERE q.project_id = $1 AND q.status = 'sent' AND (q.team_task_id IS NOT NULL OR q.workflow_instance_id IS NOT NULL) ORDER BY q.position",
      [projectId]).catch(() => [] as QueueRow[]);
    // REQ-2026-1723 阶段二：sent 扫描条目去重——同一轮同一条目至多监控一次
    //（既有队首跳过保留；另防扫描结果重复行/并发触发导致的同条目重复监控）
    const seenEntryIds = new Set<number>();
    for (const row of sentRows) {
      const entryId = Number(row.id);
      if (seenEntryIds.has(entryId)) continue;
      seenEntryIds.add(entryId);
      // 同轮去重：本轮进入时即 sent 的队首已被 advanceProject 监控（或已收敛不再 sent），跳过
      if (headBefore && headBefore.status === 'sent' && Number(headBefore.id) === entryId) continue;
      await monitorHead(row).catch(() => undefined);
    }
  }
  // REQ-2026-1555（设计 §3.3，决策 4）：pausing→paused 自动收敛 + 极端竞态兜底核对——挂既有 30s 周期
  //（不新增定时器、不改队列节奏）；置于本轮 sent 收敛扫描之后，刚收敛的条目立即计入判定（最快当轮转 paused）；
  // best-effort 失败不阻塞队列轮询，下轮自愈
  await convergePausingProjects().catch(() => undefined);
  // 周期优化（2026-12-17 两设计文档）：独占重构对账 → 依赖保鲜 → 热点扫描，
  // 均为有界 best-effort 步骤（不新增定时器；失败不阻塞队列轮询，下轮自愈）
  await reconcileRefactorPauses().catch(() => undefined);
  await maybeRefreshStaleDependencies().catch(() => undefined);
  await maybeScanHotspots().catch(() => undefined);
  // REQ-2026-1515：视觉验收采集证据 sweep（设计 §6.6）——既有 30s 周期内追加的有界步骤，无新定时器；
  // 仅 awaiting_capture 批次触发 listTaskFiles（指纹未变零回读），任务已 completed 同样覆盖（重采不依赖任务在途）；
  // 失败不抛错阻塞队列轮询（best-effort，下一轮自然重试）
  await sweepVisualCaptures().catch(() => undefined);
  // REQ-2026-1653（D4/§4.1）：租约等待 sweep——失效/恢复检测、notified 回读、公平唤醒与原子名额预留、
  // 通知发送与退避重试（设计 §4.2）；有界 best-effort，失败不阻塞队列轮询，下轮自愈
  await sweepLeaseWaits().catch(() => undefined);
}
