/**
 * REQ-2026-1604（§1.5）：需求轮次累计研发投入统计——纯 DB 只读聚合服务。
 * 契约唯一来源：设计契约 2026-12-20-req-2026-1604-implementation-contract.md §1.2/§1.5（字段与口径冻结）。
 * 纪律：
 *  - 零上游实时调用、零写入、零队列推进（D4）；数据全部来自既有列派生读（轮次行 + 执行历史 + 事件 + refs）；
 *  - 累计值与 rounds[] 明细同一计算产物（同源必然一致，AC5）；重试 attempt 不重复计轮次；
 *  - 失败/返工轮次的实际消耗计入累计并在明细 attempts 中标注 outcome（AC6）；
 *  - 缺失数据一律 null + 完整性旗标（前端「—/暂无/统计不完整」），不造数、未知不记 0（AC7）；
 *  - 无轮次行（single/存量）→ 零值结构（roundCount:0、各 total null、complete 旗标 true），前端不渲染统计区块（AC11）；
 *  - import round-service 类型与查询助手（单向，round-service 不反向 import，无循环）。
 */
import {
  loadRoundDataContext, sumUsageTokens, dedupParticipants,
  type RoundChannel, type RoundStatus, type RoundScope, type RoundParticipant, type RoundRow,
  type RoundDataContext,
} from './requirement-round-service';

/** 每 attempt 消耗明细（失败 attempt 计入并标注 outcome；usage NULL → tokenTotal:null，前端「—」） */
export interface RoundStatsAttemptDto {
  taskId: string;
  attempt: number;
  /** 执行历史口径：running/success/failed/cancelled */
  outcome: string;
  tokenTotal: number | null;
}

/** 各轮投入明细（round_no 升序；与累计同源计算） */
export interface RoundStatsEntryDto {
  roundNo: number;
  channel: RoundChannel;
  status: RoundStatus;
  scope: RoundScope;
  teamName: string | null;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  tokenTotal: number | null;
  tokenComplete: boolean;
  subTaskCount: number | null;
  completedSubTaskCount: number | null;
  participants: RoundParticipant[] | null;
  attempts: RoundStatsAttemptDto[];
}

/** 累计统计响应（路由层叠加 ok:true；§1.5 结构冻结） */
export interface RoundStatsDto {
  requirementId: number;
  /** 轮次行数（uniq_rer_req_round；重试 attempt 不重复计） */
  roundCount: number;
  statusCounts: Record<RoundStatus, number>;
  /** Σ attempt（累计派发尝试，含失败重试） */
  attemptTotal: number;
  /** Σ 各轮 durationMs（已知部分）；无任何已知 → null */
  totalDurationMs: number | null;
  /** 全部轮 durationMs 非 null 才 true（running 轮 → false） */
  durationComplete: boolean;
  /** Σ 各轮 tokenTotal（已知部分）；无任何已知 → null */
  totalTokens: number | null;
  /** 全部轮 tokenComplete 才 true */
  tokensComplete: boolean;
  /** Σ 各轮 subTaskCount（已知部分，solo=0 计入）；无任何已知 → null */
  totalSubTasks: number | null;
  /** 全部 team 轮 subTaskCount 非 null 才 true */
  subTasksComplete: boolean;
  /** 去重团队名（各轮 team_name 非空值按字符串去重；不猜 team_id） */
  teams: string[];
  /** 去重 Agent（solo agent_task 行 ∪ team refs.participants，按 agentId ?? name 合并） */
  agents: RoundParticipant[];
  /** 全部 team 轮 participants 非 null 才 true（历史轮缺参与人记录 → false） */
  participantsComplete: boolean;
  /** 轮次机制之前的历史执行行数（未计入轮次统计，>0 时前端追加注记） */
  unattributedExecCount: number;
  rounds: RoundStatsEntryDto[];
  /** 冻结口径文案（前端原样展示，可 tooltip） */
  notes: string[];
}

/** 冻结口径注记（§1.5，逐字） */
const ROUND_STATS_NOTES: string[] = [
  '累计执行耗时 = Σ各轮起止差，仅计执行时间，不含用户两次修改之间的自然等待间隔；轮内重试等待计入该轮起止跨度',
  '重试 attempt 不重复计轮次；失败/返工轮次的实际消耗计入累计并在明细中标注状态',
  '缺失数据显示「—/暂无/统计不完整」，不造数、未知不记 0',
];

const iso = (v: string | null): string | null => (v ? new Date(v).toISOString() : null);

/** 累计统计聚合（纯 DB 只读；requirementId 索引命中；无轮次行 → 零值结构）。
 *  REQ-2026-1743 P1-A（additive）：可传共享读模型（或其 Promise）——detail ?include=roundStats
 *  与详情 rounds 同请求复用同一次轮次行/投入取数（重复 2 消除）；缺省行为逐字不变。 */
export async function getRoundStats(
  requirementId: number, preloaded?: RoundDataContext | Promise<RoundDataContext>,
): Promise<RoundStatsDto> {
  const ctx = preloaded ? await preloaded : await loadRoundDataContext(requirementId);
  const rows: RoundRow[] = ctx.rows;
  const { byRound, unattributedExecCount } = ctx;

  const statusCounts: Record<RoundStatus, number> = { pending: 0, running: 0, completed: 0, failed: 0, cancelled: 0 };
  let attemptTotal = 0;
  let durationSum = 0; let durationKnown = 0; let durationComplete = true;
  let tokenSum = 0; let tokenKnown = 0; let tokensComplete = true;
  let subTaskSum = 0; let subTaskKnown = 0; let subTasksComplete = true;
  let participantsComplete = true;
  const teams: string[] = [];
  const agentPool: RoundParticipant[] = [];
  const rounds: RoundStatsEntryDto[] = [];

  for (const r of rows) {
    const inv = byRound.get(Number(r.round_no))!;
    statusCounts[r.status] += 1;
    attemptTotal += Number(r.attempt);
    if (r.team_name && !teams.includes(r.team_name)) teams.push(r.team_name);
    // 耗时：仅执行时间（Σ各轮起止差）；未结束轮 null → 累计标注不完整
    if (inv.durationMs != null) { durationSum += inv.durationMs; durationKnown++; } else { durationComplete = false; }
    // Token：已知部分之和；任一轮 usage 缺失 → 不完整
    if (inv.tokenTotal != null) { tokenSum += inv.tokenTotal; tokenKnown++; }
    if (!inv.tokenComplete) tokensComplete = false;
    // 子任务：solo 结构恒 0 计入；team 历史轮无 refs 键 → null → 不完整
    if (inv.subTaskCount != null) { subTaskSum += inv.subTaskCount; subTaskKnown++; }
    if (r.channel === 'team') {
      if (inv.subTaskCount == null) subTasksComplete = false;
      if (inv.participants == null) participantsComplete = false;
    }
    if (inv.participants) agentPool.push(...inv.participants);
    rounds.push({
      roundNo: Number(r.round_no),
      channel: r.channel,
      status: r.status,
      scope: r.scope,
      teamName: r.team_name,
      attempt: Number(r.attempt),
      startedAt: iso(r.started_at),
      finishedAt: iso(r.finished_at),
      durationMs: inv.durationMs,
      tokenTotal: inv.tokenTotal,
      tokenComplete: inv.tokenComplete,
      subTaskCount: inv.subTaskCount,
      completedSubTaskCount: inv.completedSubTaskCount,
      participants: inv.participants,
      // 每 attempt 消耗（行存在即消费事实；失败/取消 attempt 计入并标注 outcome）
      attempts: inv.execRows.map(er => ({
        taskId: er.task_id, attempt: er.attempt, outcome: er.outcome, tokenTotal: sumUsageTokens(er.usage),
      })),
    });
  }

  return {
    requirementId,
    roundCount: rows.length,
    statusCounts,
    attemptTotal,
    totalDurationMs: durationKnown > 0 ? durationSum : null,
    durationComplete,
    totalTokens: tokenKnown > 0 ? tokenSum : null,
    tokensComplete,
    totalSubTasks: subTaskKnown > 0 ? subTaskSum : null,
    subTasksComplete,
    teams,
    agents: dedupParticipants(agentPool),
    participantsComplete,
    unattributedExecCount,
    rounds,
    notes: ROUND_STATS_NOTES,
  };
}