import { RECOVERY_REASONS } from './recovery-policy';

/**
 * REQ-2026-1767：复盘重启中断恢复——纯函数规则层（设计 docs/design/2026-12-27-req-2026-1767-review-restart-recovery.md §3.2）。
 * 无 DB / 无网络 / 无 config 副作用（cfg 入参注入），node:test 可直接断言（kb-sync rules 先例）。
 * 文案集合直接引用 RECOVERY_REASONS.review（recovery-policy 单一事实源，禁止复制字符串）。
 */

/** 恢复查询协议：无历史标记（严格等值判定，防夹带正文误判） */
export const RECOVERY_NO_HISTORY = 'NO-HISTORY';
/** 恢复查询协议：报告尾标记（独占一行，之后不再输出任何内容） */
export const RECOVERY_REPORT_END = '===REVIEW-REPORT-END===';
/** 找回报告正文最小长度（字符）：真实报告含 6 章节，单行 marker/摘要式回放必然低于阈值 */
export const RECOVER_REPORT_MIN_CHARS = 200;

/** 可恢复中断文案集合（legacy/timeout/drain 三文案；真实失败/超时部分报告文案不在集合内，绝不进入恢复） */
export const REVIEW_INTERRUPT_REASONS: readonly string[] = [
  RECOVERY_REASONS.review.legacy,
  RECOVERY_REASONS.review.timeout,
  RECOVERY_REASONS.review.drain,
];

/** 恢复配置（生产从 config 注入；单测任意构造） */
export interface RecoveryCfg {
  /** 本行恢复查询尝试上限（claim 原子 +1，防查询段崩溃循环） */
  queryMax: number;
  /** lineage 自动重跑上限（继承 +1，防重跑链延伸；0 = 只找回不重跑） */
  rerunMax: number;
}

/** 领取判定入参（agent_review 行投影） */
export interface PickupRow {
  status: string;
  error: string | null;
  threadId: string | null;
  recoverState: string | null;
  recoverAttempts: number;
}

/** 已领取行（claim RETURNING 投影；error = 原中断文案，触发失败还原用） */
export interface RecoverableRow {
  id: number;
  requirementId: number;
  projectId: number | null;
  instance: string;
  teamId: string | null;
  teamTaskId: string;
  threadId: string;
  recoverAttempts: number;
  autoReruns: number;
  error: string;
}

/** 恢复留痕条目（recover_log 数组元素；只增不删） */
export interface RecoverLogEntry {
  at: string;
  phase: string;
  outcome: string;
  detail?: string;
  fromReviewId?: number;
  newReviewId?: number;
  autoReruns?: number;
}

export type RecoveryClassification =
  | { kind: 'report'; body: string }        // 校验通过，body 已剥离尾标记行、逐字保留
  | { kind: 'no-history' }                  // 严格等值 NO-HISTORY
  | { kind: 'invalid'; reason: string };    // 尾标记缺失 / 长度不足（reason 中文，进 recover_log）

/**
 * 恢复查询回复校验（纯函数，设计 §2.4）：入参为 ok=true 的聚合文本
 * （ok=false 由引擎按 run-error 失败分支处理，不进本函数）。
 * 判定顺序：NO-HISTORY 严格等值 → 最后非空行 === 尾标记 → 剥标记后正文长度 ≥ 阈值 → report。
 * 任何一步不过即 invalid/no-history——校验失败绝不落库虚构报告。
 */
export function classifyRecoveryReply(text: string): RecoveryClassification {
  const trimmed = text.trim();
  if (trimmed === RECOVERY_NO_HISTORY) return { kind: 'no-history' };
  const lines = trimmed.split(/\r?\n/);
  let lastIdx = lines.length - 1;
  while (lastIdx >= 0 && lines[lastIdx].trim() === '') lastIdx--;
  if (lastIdx < 0 || lines[lastIdx].trim() !== RECOVERY_REPORT_END) {
    return { kind: 'invalid', reason: '尾标记缺失（末行非 ===REVIEW-REPORT-END===，疑似截断或改写）' };
  }
  const body = lines.slice(0, lastIdx).join('\n').trim();
  if (body.length < RECOVER_REPORT_MIN_CHARS) {
    return { kind: 'invalid', reason: `报告长度不足（${body.length} < ${RECOVER_REPORT_MIN_CHARS} 字符，疑似摘要式回放）` };
  }
  return { kind: 'report', body };
}

/**
 * 领取判定（纯函数，设计 §2.3/§3.2）：
 * error + 三中断文案 + thread_id 非空 + recover_state ∈ {NULL, 'querying'}（querying = 上次恢复周期
 * 被中断的残留——排水/崩溃收敛只写 status/error/updated_at，本列残留，必须可再领取，否则永久卡死）；
 * superseded/exhausted 终态排除。attempts ≥ queryMax → 'exhaust'（超限扫描收敛），否则 'query'。
 */
export function pickupAction(row: PickupRow, cfg: RecoveryCfg): 'query' | 'exhaust' | 'skip' {
  if (row.status !== 'error') return 'skip';
  if (!row.error || !REVIEW_INTERRUPT_REASONS.includes(row.error)) return 'skip';
  if (!row.threadId) return 'skip';
  if (row.recoverState !== null && row.recoverState !== 'querying') return 'skip';
  return row.recoverAttempts >= cfg.queryMax ? 'exhaust' : 'query';
}

/** 兜底重跑闸门（纯函数）：lineage 自动重跑次数未达上限才允许重跑 */
export function rerunAllowed(row: { autoReruns: number }, cfg: RecoveryCfg): boolean {
  return row.autoReruns < cfg.rerunMax;
}

/**
 * startReview INSERT 恢复簿记初值（纯函数，设计 §2.5）：
 * 人工/自动新行无 recover 入参 → 计数归零、无留痕；兜底重跑新行继承 lineage autoReruns（+1 由调用方传入）、
 * recover_attempts 重置 0、recover_log 初始化为继承摘要。
 */
export function initialRecoveryBookkeeping(
  now: Date, recover?: { fromReviewId: number; autoReruns: number },
): { recoverAttempts: number; autoReruns: number; recoverLog: RecoverLogEntry[] | null } {
  if (!recover) return { recoverAttempts: 0, autoReruns: 0, recoverLog: null };
  return {
    recoverAttempts: 0,
    autoReruns: recover.autoReruns,
    recoverLog: [{
      at: now.toISOString(), phase: 'rerun', outcome: 'inherited',
      detail: `继承自 #${recover.fromReviewId} 的自动重跑 lineage（第 ${recover.autoReruns} 次）`,
      fromReviewId: recover.fromReviewId, autoReruns: recover.autoReruns,
    }],
  };
}

/** 恢复查询 prompt（契约模板逐字，设计 §2.4；绝不携带凭证） */
export function buildRecoveryPrompt(): string {
  return [
    '你是独立只读的复盘分析智能体 agent-reviewer。本会话此前执行过一次需求复盘任务，',
    '你的会话历史中应保留该任务的完整最终报告。现在 BFF 因服务重启丢失了该报告的落库副本，请你找回并原样回放：',
    '1. 不要重新采集证据、不要重新分析、不要调用任何工具，仅从本会话历史中定位上一次复盘任务的最终报告全文；',
    '2. 将上一任务完整最终报告【逐字原样】输出：不得摘要、不得改写、不得增删章节，不要附加寒暄；',
    `3. 报告输出完毕后，另起一行输出尾标记（独占一行，之后不再输出任何内容）：${RECOVERY_REPORT_END}`,
    `4. 若本会话历史中不存在上一任务的报告（历史丢失/会话被回收/从未执行），只输出单行：${RECOVERY_NO_HISTORY}（不输出其他任何内容）。`,
    '【纪律】独立只读：禁止任何写操作、禁止发 Matrix 消息。',
  ].join('\n');
}

/* ---------------- 文案构造（中文，进 message/error 才可观测；设计 §2.5/§3.4） ---------------- */

export function recoverySuccessMessage(reviewId: number, attempts: number): string {
  return `复盘恢复成功（#${reviewId}）：服务重启后经原会话找回报告（第 ${attempts} 次恢复尝试）`;
}

export function recoveryRerunMessage(oldId: number, newId: number, reason: string, k: number, max: number): string {
  return `复盘恢复查询失败（#${oldId}：${reason}），自动重跑（#${newId}，第 ${k}/${max} 次）`;
}

export function recoveryExhaustedMessage(reviewId: number): string {
  return `复盘恢复重试已达上限（#${reviewId}），保留中断状态，可人工重新发起复盘`;
}

export function recoveryFailedMessage(reviewId: number, reason: string): string {
  return `复盘恢复失败（#${reviewId}）：${reason}`;
}

export function exhaustedErrorText(cfg: RecoveryCfg): string {
  return `复盘恢复重试已达上限（自动重跑 ${cfg.rerunMax} 次/查询 ${cfg.queryMax} 次），保留中断状态，可人工重新发起复盘`;
}

export function supersededErrorText(reason: string, k: number, max: number): string {
  return `复盘恢复查询失败（${reason}），已自动重跑（第 ${k}/${max} 次）`;
}
