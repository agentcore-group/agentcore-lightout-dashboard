import { config } from '../config';
import { cleanupStaleCodegraphLocks } from '../adapters/codegraph';
import { getProcessIdentity } from './process-identity';
import { recoverStaleTasks } from './agent-task-service';
import { recoverStaleReviews, recoverInterruptedReviews } from './agent-review-service';
import { recoverStaleForwards } from './requirement-forward-service';
import { recoverStaleProvisions } from './agent-team-provision-service';
import { recoverStaleRefactorPlans } from './hotspot-refactor-service';
import { convergeOwnLeftoverKbJobs, convergeStaleKbJobs } from './kb-sync-service';
// REQ-2026-1736（R3）：三类异步状态外置新表的收敛 + TTL 周期清扫（设计 §8.2/§9.2）。
// 注册模式解模块环：recovery-sweep 不 import 三服务（避免 recovery-sweep ↔ requirement-draft-service
// ↔ requirement-service ↔ queue-enqueue ↔ queue-advance ↔ recovery-sweep 顶层环）；由 index.ts 启动时
// 注册 R3 收敛/清扫钩子（registerLeaseWaitRowsLoader 先例同形）。未注册时（R2 单测隔离）仅六表口径。
import { exec } from '../db/pool';

/** R3 异步状态收敛/清扫钩子（index.ts 注册；各函数内部按 HD_ASYNC_STATE_DB 开关 no-op） */
export interface AsyncStateRecoveryHook {
  /** 周期/启动收敛（stale）：三新表在途行收敛，返回收敛总数 */
  recoverStale: () => Promise<number>;
  /** 排水自收敛（own）：本进程三新表遗留行收敛，返回收敛总数 */
  recoverOwn: () => Promise<number>;
  /** TTL 周期清扫：三新表过期终态行删除 */
  purge: () => Promise<void>;
}
let asyncStateRecovery: AsyncStateRecoveryHook | null = null;
export function registerAsyncStateRecovery(hook: AsyncStateRecoveryHook): void {
  asyncStateRecovery = hook;
}

/**
 * REQ-2026-1735（多副本安全 R2）：周期收敛编排 + 排水自收敛
 *（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §7.2/§8.2）。
 *
 * 周期收敛挂点：既有 30s 队列轮询 pollQueueOnce（guardStaleRunningTasks 先例，queue-advance.ts），
 * leader-only（队列 poller 已 gated），**无新定时器**。内容 = 六个 recover*（Pod 化谓词）
 * + codegraph 残留锁周期自愈（崩溃 Pod 的残留锁不必等下次重启）。
 *
 * **off 模式严禁周期全局收敛**：旧谓词是「在途即收敛」，30s 周期化会杀死所有活任务——
 * off 模式 recover* 只在启动补偿执行一次（逐字现状），本模块整体 no-op（设计 §8.2）。
 *
 * 收敛事件每条恰 1 次：六个 recover* 均为条件 UPDATE + RETURNING 唯一事件源，
 * 启动补偿/周期收敛/排水收敛并发调用在 PG 行锁下串行，败者零 RETURNING 零事件（设计 §5.3）。
 */

export interface SweepResult {
  converged: number;
  locksRemoved: number;
  locksSkippedLive: number;
}

let lastSweepAt: string | null = null;
let lastSweepConverged = 0;

/** 周期收敛（仅 on 模式；off no-op）。best-effort：单项失败不阻断其余项与队列推进 */
export async function convergeStaleWork(): Promise<SweepResult> {
  if (!config.recoveryPodAware) return { converged: 0, locksRemoved: 0, locksSkippedLive: 0 };
  const counts: number[] = [];
  counts.push(await recoverStaleTasks().catch(() => 0));
  counts.push(await recoverStaleReviews().catch(() => 0));
  // REQ-2026-1767：复盘重启恢复领取（stale 收敛之后；off/HD_REVIEW_RECOVERY=off 驱动器内部 no-op 双保险；
  // 快 DB 段 + void trackInflight 周期，不阻塞队列推进；设计 §2.6，零新增定时器）
  await recoverInterruptedReviews().catch(() => 0);
  counts.push(await recoverStaleForwards().catch(() => 0));
  counts.push(await recoverStaleProvisions().catch(() => 0));
  counts.push(await recoverStaleRefactorPlans().catch(() => 0));
  // KB：周期收敛只 fail 作业（不启校准入队——校准是启动补偿语义；到期重试由 kb tick 自然覆盖）
  counts.push(await convergeStaleKbJobs().catch(() => 0));
  // REQ-2026-1736（R3）：三类异步状态在途收敛（注册钩子；HD_ASYNC_STATE_DB=off 时内部 no-op；未注册则跳过）
  const asyncConverged = asyncStateRecovery ? await asyncStateRecovery.recoverStale().catch(() => 0) : 0;
  const converged = counts.reduce((a, b) => a + b, 0) + asyncConverged;
  const lock = cleanupStaleCodegraphLocks(config.codegraphWorkspaceDir, {
    ownerPod: getProcessIdentity().ownerPod,
    staleMs: config.codegraphLockStaleMs,
  });
  lastSweepAt = new Date().toISOString();
  lastSweepConverged = converged;
  // 日志节流：零收敛且零删锁不打（防 30s 刷屏）
  if (converged > 0 || lock.removed.length > 0) {
    console.info(`[recovery] 周期收敛：任务 ${counts[0]}、复盘 ${counts[1]}、转发 ${counts[2]}、编排 ${counts[3]}、KB 作业 ${counts[5]}、瓶颈分析 ${counts[4]}、R3 异步状态 ${asyncConverged}；残留锁清理 ${lock.removed.length}（活锁跳过 ${lock.skippedLive.length}）`);
  }
  return { converged, locksRemoved: lock.removed.length, locksSkippedLive: lock.skippedLive.length };
}

/** REQ-2026-1736（R3）：三类异步状态 TTL 周期清扫（设计 §9.2）。挂 queue-advance 小时级节流块（leader-only，
 *  无新定时器，purgeExpiredDraftSets 先例）。HD_ASYNC_STATE_DB=off 时各 sweep 内部 no-op。
 *  顺带清理 drafter_provision_failed 孤儿标记（24h 兜底，防 ws 长期不再重试留下孤儿）。 */
export async function purgeExpiredAsyncState(): Promise<void> {
  if (!config.asyncStateDb || !asyncStateRecovery) return;
  await asyncStateRecovery.purge().catch(() => undefined);
  await exec(`DELETE FROM drafter_provision_failed WHERE updated_at < NOW() - interval '24 hours'`).catch(() => undefined);
}

/**
 * 排水自收敛（仅 on 模式）：gracefulShutdown 在 waitInflight 超预算后调用，
 * 主动收敛本进程名下仍在途的行（owner_pod = 本进程），保持单实例 Recreate 等价（设计 §7.2）。
 * 事件恰 1 次：与 recover* 同形条件 UPDATE + RETURNING；已被其他入口收敛的行零 RETURNING 零事件。
 */
export async function convergeOwnLeftovers(): Promise<number> {
  if (!config.recoveryPodAware) return 0;
  const counts: number[] = [];
  counts.push(await recoverStaleTasks('own').catch(() => 0));
  counts.push(await recoverStaleReviews('own').catch(() => 0));
  counts.push(await recoverStaleForwards('own').catch(() => 0));
  counts.push(await recoverStaleProvisions('own').catch(() => 0));
  counts.push(await recoverStaleRefactorPlans('own').catch(() => 0));
  counts.push(await convergeOwnLeftoverKbJobs().catch(() => 0));
  // REQ-2026-1736（R3）：排水末尾本进程三类异步状态遗留行自收敛（注册钩子；off 时内部 no-op；未注册则跳过）
  const asyncOwn = asyncStateRecovery ? await asyncStateRecovery.recoverOwn().catch(() => 0) : 0;
  const total = counts.reduce((a, b) => a + b, 0) + asyncOwn;
  if (total > 0) console.info(`[shutdown] 排水预算耗尽，主动收敛本进程遗留行 ${total} 条（单实例 Recreate 等价）`);
  return total;
}

/** 只读最近一次周期收敛状态（诊断端点用） */
export function getSweepStatus(): { lastSweepAt: string | null; lastSweepConverged: number } {
  return { lastSweepAt, lastSweepConverged };
}