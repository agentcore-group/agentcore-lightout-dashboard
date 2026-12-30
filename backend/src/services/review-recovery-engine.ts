import type { PreparedAgentTask } from './agent-task-service';
import {
  classifyRecoveryReply, rerunAllowed,
  recoverySuccessMessage, recoveryRerunMessage, recoveryExhaustedMessage, recoveryFailedMessage,
  exhaustedErrorText, supersededErrorText,
  type RecoverableRow, type RecoverLogEntry, type RecoveryCfg,
} from './review-recovery-rules';

/**
 * REQ-2026-1767：复盘重启中断恢复——单行恢复周期引擎（设计 §3.1，kb-sync engine 注入先例）。
 * 与持久化/AG-UI 通道解耦：生产由 agent-review-service 注入 PG + 真实调用端口；
 * 单测注入内存假端口（node:test + dist require，无 DB 不触网）。
 * 不变量（单测断言面）：
 * - 校验不过/失败分支绝不 convergeSuccess（绝不落库虚构报告）；
 * - rerunReview 之前必先 convergeSuperseded 成功（先收敛旧行再重跑，杜绝双 running）；
 * - convergeSuperseded 返回 false（并发败者）→ 放弃本周期，不重跑（恰 1 次语义）；
 * - rerunReview 抛错 → restorePickup（原中断文案）+ 失败事件，不抛出到驱动器；
 * - auto_reruns ≥ 上限的失败 → convergeExhausted，绝不 rerunReview；
 * - querying 残留行可再领取（领取谓词在驱动器/rules 层覆盖 recover_state ∈ {NULL,'querying'}，
 *   引擎对再次领取的行正常推进，attempts 已由 claim +1 有界）；
 * - 每分支恰好一条时间线事件 + recover_log 追加（留痕口径）。
 * 超时判定按 error.name 结构化识别（AgentTaskTimeoutError），避免引擎运行时依赖适配器模块。
 */

/** 恢复目标解析失败（绑定丢失/reviewer 未同步/快照缺失/端点未同步）：重跑无法修复 → 终态收敛，不重跑 */
export class RecoveryResolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecoveryResolveError';
  }
}

/** 恢复查询结果（生产 = runPreparedAgentTask DTO 归一；prep 供时间线组装/事件流同口径复用） */
export interface RecoveryQueryOutcome {
  ok: boolean;
  text: string;
  error: string | null;
  prep: PreparedAgentTask;
}

/** 注入端口（生产装配 / 单测内存假实现） */
export interface ReviewRecoveryPorts {
  /** 恢复查询：同 threadId AG-UI（解析失败抛 RecoveryResolveError；超时抛 AgentTaskTimeoutError） */
  queryReviewer(row: RecoverableRow): Promise<RecoveryQueryOutcome>;
  /** 结构化时间线组装（生产 = assembleReviewTimeline，两次只读 GET，失败归 null 不阻断） */
  assembleTimeline(row: RecoverableRow, prep: PreparedAgentTask): Promise<unknown | null>;
  /** 成功收敛（report_md + timeline + recover_log 追加 + event_log，条件 UPDATE running/querying） */
  convergeSuccess(row: RecoverableRow, body: string, timeline: unknown | null, log: RecoverLogEntry[], prep: PreparedAgentTask): Promise<boolean>;
  /** 让位收敛（superseded，条件 UPDATE running/querying）——重跑前必先成功 */
  convergeSuperseded(reviewId: number, errorText: string, log: RecoverLogEntry[]): Promise<boolean>;
  /** 终态收敛（exhausted，条件 UPDATE running/querying）：超限/解析失败共用，文案区分 */
  convergeExhausted(reviewId: number, errorText: string, log: RecoverLogEntry[]): Promise<boolean>;
  /** 触发失败还原（recover_state=NULL + 原中断文案，条件 UPDATE superseded）→ 下轮可再领取 */
  restorePickup(reviewId: number, interruptText: string, log: RecoverLogEntry[]): Promise<boolean>;
  /** 兜底重跑（生产 = startReview(trigger:'auto', recover 继承) + void runReviewTask） */
  rerunReview(row: RecoverableRow, autoReruns: number): Promise<{ reviewId: number }>;
  /** 需求时间线事件（best-effort，调用方 catch） */
  timelineEvent(requirementId: number, type: string, message: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
}

export type RecoveryCycleOutcome =
  | 'success' | 'rerun' | 'exhausted' | 'resolve-failed' | 'trigger-failed' | 'skipped';

/** 单行恢复周期：查询 → 校验 → 成功收敛 / 兜底重跑 / 超限终态。不抛出（端口异常内部消化为留痕）。 */
export async function runRecoveryCycle(
  row: RecoverableRow, ports: ReviewRecoveryPorts, cfg: RecoveryCfg,
): Promise<RecoveryCycleOutcome> {
  const stamp = () => ports.now().toISOString();
  let failure: { outcome: string; detail: string } | null = null;
  let reply: RecoveryQueryOutcome | null = null;
  try {
    reply = await ports.queryReviewer(row);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof Error && e.name === 'RecoveryResolveError') {
      // 解析失败：重跑无法修复 → 终态收敛（error 文案非中断文案，天然不再领取），可人工再发起
      const ok = await ports.convergeExhausted(row.id, recoveryFailedMessage(row.id, msg), [
        { at: stamp(), phase: 'query', outcome: 'resolve-failed', detail: msg },
      ]);
      if (ok) {
        await ports.timelineEvent(row.requirementId, 'review_recovery_failed', recoveryFailedMessage(row.id, msg),
          { reviewId: row.id, reason: msg, attempts: row.recoverAttempts, autoReruns: row.autoReruns }).catch(() => undefined);
      }
      return ok ? 'resolve-failed' : 'skipped';
    }
    if (e instanceof Error && e.name === 'AgentTaskTimeoutError') {
      failure = { outcome: 'timeout', detail: msg };
    } else {
      failure = { outcome: 'endpoint-error', detail: msg };
    }
  }
  if (reply) {
    if (!reply.ok) {
      failure = { outcome: 'run-error', detail: reply.error || '复盘智能体运行失败' };
    } else {
      const c = classifyRecoveryReply(reply.text);
      if (c.kind === 'report') {
        // 成功：既有 success 分支同口径（report_md 逐字 + 时间线 + 事件流）；并发败者零事件
        const timeline = await ports.assembleTimeline(row, reply.prep).catch(() => null);
        const ok = await ports.convergeSuccess(row, c.body, timeline, [
          { at: stamp(), phase: 'query', outcome: 'success', detail: `找回报告 ${c.body.length} 字符（第 ${row.recoverAttempts} 次恢复尝试）` },
        ], reply.prep);
        if (!ok) return 'skipped';
        await ports.timelineEvent(row.requirementId, 'review_recovered', recoverySuccessMessage(row.id, row.recoverAttempts),
          { reviewId: row.id, threadId: row.threadId, attempts: row.recoverAttempts, recovered: true }).catch(() => undefined);
        return 'success';
      }
      failure = c.kind === 'no-history'
        ? { outcome: 'no-history', detail: '会话历史丢失或沙箱已回收（NO-HISTORY）' }
        : { outcome: 'invalid', detail: c.reason };
    }
  }
  const f = failure!; // 查询未抛错且 reply 存在时必已赋值（ok=false / no-history / invalid）
  const failEntry: RecoverLogEntry = { at: stamp(), phase: 'query', outcome: f.outcome, detail: f.detail };
  if (!rerunAllowed(row, cfg)) {
    // 超限：保留 error（exhausted 终态），可人工再发起
    const ok = await ports.convergeExhausted(row.id, exhaustedErrorText(cfg), [
      failEntry,
      { at: stamp(), phase: 'exhausted', outcome: 'exhausted', detail: `自动重跑已达上限（${row.autoReruns}/${cfg.rerunMax}）` },
    ]);
    if (ok) {
      await ports.timelineEvent(row.requirementId, 'review_recovery_failed', recoveryExhaustedMessage(row.id),
        { reviewId: row.id, reason: f.detail, exhausted: true, attempts: row.recoverAttempts, autoReruns: row.autoReruns }).catch(() => undefined);
    }
    return ok ? 'exhausted' : 'skipped';
  }
  // 兜底重跑：先收敛旧行（让位 uniq_review_running_req），再 startReview(trigger:'auto')
  const k = row.autoReruns + 1;
  const superseded = await ports.convergeSuperseded(row.id, supersededErrorText(f.detail, k, cfg.rerunMax), [failEntry]);
  if (!superseded) return 'skipped';
  try {
    const { reviewId } = await ports.rerunReview(row, k);
    await ports.timelineEvent(row.requirementId, 'review_recovery_rerun',
      recoveryRerunMessage(row.id, reviewId, f.detail, k, cfg.rerunMax),
      { reviewId: row.id, newReviewId: reviewId, reason: f.detail, autoReruns: k, trigger: 'auto' }).catch(() => undefined);
    return 'rerun';
  } catch (e) {
    // 触发失败（drain 422 / 瞬态不可用 / 并发 running）：旧行恢复可领取态，下轮重试（计数已耗，上限兜底）
    const msg = e instanceof Error ? e.message : String(e);
    await ports.restorePickup(row.id, row.error, [
      { at: stamp(), phase: 'rerun', outcome: 'trigger-failed', detail: msg },
    ]).catch(() => undefined);
    await ports.timelineEvent(row.requirementId, 'review_recovery_failed',
      recoveryFailedMessage(row.id, `自动重跑触发失败（${msg}）`),
      { reviewId: row.id, reason: msg, attempts: row.recoverAttempts, autoReruns: row.autoReruns }).catch(() => undefined);
    return 'trigger-failed';
  }
}
