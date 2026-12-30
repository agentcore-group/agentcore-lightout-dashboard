/**
 * REQ-2026-1569：需求多轮次执行——轮次唯一服务（设计 docs/design/2026-12-18-req-2026-1569-multi-round-execution.md）。
 * REQ-2026-1603 演进（设计 docs/design/2026-12-20-req-2026-1603-round-simplify-continue-modify.md）：
 *  - 收敛挂点守卫由 isMulti 改 hasRoundRows（D2 轮次行存在性驱动；single+轮次行同样收敛）；
 *  - 不再产生 awaiting_confirm_since / round_done 新写入（D3 统一 single 收敛）；
 *  - 新增 continueModifyRequirement（终态「继续修改」，D1/§2.4；REQ-2026-1746：允许集合 ['done'] 恢复 done 续轮，机制保留）与
 *    convergeRequirementDoneFromRound（solo 轮次成功 → 需求 done，§2.3.2）；
 *  - legacy continueRound/confirmRequirementDone 逐字保留做存量兼容（D4，deprecated）。
 * 职责：轮次解析/任务绑定（G1）/成功收敛（G2）/失败收敛（G3/G4）/取消收敛（G5/G6）/
 *       续轮（continueRound，legacy）/确认完成（confirmRequirementDone，legacy）/继续修改（continueModifyRequirement）/
 *       轮次查询/输入快照与 prompt 段构建。
 * 纪律：
 *  - 一轮一行（uniq_rer_req_round），历史只增不覆盖；input_snapshot/scope/authorization 创建即固化，
 *    任何 UPDATE 守卫均不触碰这三列（G1–G6 的 SET 列集不含它们）；
 *  - 全部守卫 UPDATE 显式 updated_at、UTC NOW()；终态（completed/cancelled）行恒 0 行（AC-05）；
 *  - single 需求无轮次行：所有收敛函数先查轮次行存在性（只读 SELECT），无行直接返回，
 *    single 路径零新增写点（B1–B16 分流纪律，1603 D2 泛化）；
 *  - 双向 import 沿用本仓先例（requirement-service ↔ queue-service）：跨模块调用全部在函数体内，
 *    模块顶层零跨模块调用，任意导入顺序安全。
 */
import { exec, query, queryOne, withTx } from '../db/pool';
import { AdapterError } from '../domain/ports';
// REQ-2026-1746：继续修改状态允许集合（['done']，恢复 done 续轮）——E-RND-31 与 draft continue 预检共用，禁止另写字面量
import { CONTINUE_MODIFY_ALLOWED_STATUSES } from '../domain/requirement-status';
import {
  ACTIVE_QUEUE_STATUSES, addRequirementEvent, buildPrompt, dispatchSoloPrepared, findRequirement, requirementEditLock,
  STATUS_LABEL, statusLabelOf, toDto, transitionRequirement, type ExecUsageItem, type RequirementDto,
} from './requirement-service';
import { htmlToText } from './html-text';
import { prepareAgentTask, type AgentTaskDto, type PreparedAgentTask } from './agent-task-service';
import { advanceProject } from './queue-advance';
import { ANALYSIS_WAIT_MS, deriveEnqueueOutcome } from './queue-enqueue';
import { confirmQueueCompletion, maybeAutoReview } from './queue-monitor';
import { findQueueEntry, type QueueEntryDto } from './queue-store';
import { bindQueueManifest, bindSetAndPinRoundManifest } from './design-asset-service';
// REQ-2026-1724（D3/D8）：正文图按轮绑定 + 内联上限/引用提取（复用 1721 通道）+ 轮级资料清单 DTO 类型
import { bindRoundBodyImages, assertInlineBodyLimit, extractBodyImageIds } from './requirement-body-image-service';
import type { AssetManifestItem } from './asset-read-receipt';
import { bindQueueDesignSystem } from './design-system-service';
import { triggerParseOnEnqueue } from './design-digest-service';
import { PARSE_WAIT_MS } from './design-digest-parse';
import { analyzeQueueEntry } from './requirement-dependency-service';
// 项目上下文包 P3（设计 §4.2）：multi 人工确认完成 → 交付知识台账（幂等、失败不影响确认）
import { appendDeliveryKnowledgeFromEntry } from './project-knowledge-service';
import { resolveRepoBaselines, scheduleCompletionRefresh, type BaselineRef } from './code-index-service';
import { assertNotDraining } from './runtime-state';
import type { TeamTaskResult } from '../adapters/agentteams-task';

/* ---------------- 类型与常量（契约 §3.3 冻结） ---------------- */

import type {
  RoundChannel, RoundStatus, RoundScope,
  RoundAuthorization, RoundRow, DeliverableRefs,
  RoundSnapshotHistoryItem, RoundConfirmedDecision, RoundInputSnapshot,
  RoundConfirmedContent, RoundBaseline, RoundOriginExtra,
  RoundSummaryBaseDto, RoundParticipant, RoundInvestmentDto,
  RoundSummaryDto, RoundAssetsDto, RoundDto,
  RoundListEntryDto,
} from './requirement-round-types';
export type * from './requirement-round-types';

/** 执行范围中文标签（D7；前端 ROUND_SCOPE_META 镜像） */
export const ROUND_SCOPE_LABEL: Record<RoundScope, string> = {
  analysis: '只读分析', design: '方案设计', implement: '代码实施', verify: '测试验证',
};
/** 轮次状态中文标签（时间线/prompt 段用） */
const ROUND_STATUS_LABEL: Record<RoundStatus, string> = {
  pending: '待派发', running: '执行中', completed: '已完成', failed: '已失败', cancelled: '已取消',
};

const iso = (v: string | null | undefined): string | null => (v ? new Date(v).toISOString() : null);

function toSummaryDto(r: RoundRow): RoundSummaryBaseDto {
  return {
    roundNo: Number(r.round_no),
    channel: r.channel,
    status: r.status,
    scope: r.scope,
    authorization: r.authorization ?? { write: false, deploy: false },
    taskId: r.task_id,
    teamName: r.team_name,
    attempt: Number(r.attempt),
    startedAt: iso(r.started_at),
    finishedAt: iso(r.finished_at),
    resultSummary: r.result_summary,
    supplement: typeof r.input_snapshot?.supplement === 'string' ? r.input_snapshot.supplement : '',
    // REQ-2026-1603（§3.3）：来源派生（快照 origin 键；legacy 轮无键恒 dispatch）
    origin: r.input_snapshot?.origin === 'continue-modify' ? 'continue-modify' : 'dispatch',
  };
}
function toRoundDto(r: RoundRow, inv: RoundInvestment): RoundDto {
  return {
    ...applyInvestment(toSummaryDto(r), inv),
    inputSnapshot: r.input_snapshot,
    deliverableRefs: r.deliverable_refs ?? null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/* ---------------- 查询 ---------------- */

/** 最新轮（round_no 最大；无轮次行返回 undefined） */
export async function getLatestRound(requirementId: number): Promise<RoundRow | undefined> {
  return await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 ORDER BY round_no DESC LIMIT 1',
    [requirementId]);
}

/** 轮次行全量（round_no 升序；富化/聚合共享查询助手，纯 SELECT） */
export async function listRoundRows(requirementId: number): Promise<RoundRow[]> {
  return await query<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 ORDER BY round_no ASC', [requirementId]);
}

/** REQ-2026-1743 P1-A（detail 去重·重复 2）：轮次行 + 投入共享读模型——一次取数多处复用。
 *  detail rounds（listRoundSummaries）与并行段 getRoundStats 同请求消费同一 Promise，
 *  轮次行/投入查询各恰 1 次（改前各 2 次）；纯 SELECT，零事务现状保持。 */
export interface RoundDataContext {
  rows: RoundRow[];
  byRound: Map<number, RoundInvestment>;
  unattributedExecCount: number;
}
export async function loadRoundDataContext(requirementId: number): Promise<RoundDataContext> {
  const rows = await listRoundRows(requirementId);
  const { byRound, unattributedExecCount } = await loadRoundInvestments(requirementId, rows);
  return { rows, byRound, unattributedExecCount };
}
/** 共享读模型 → 轮次摘要（纯计算，与改前 listRoundSummaries 映射逐字一致） */
export function roundSummariesFromContext(ctx: RoundDataContext): RoundSummaryDto[] {
  return ctx.rows.map(r => applyInvestment(toSummaryDto(r), ctx.byRound.get(Number(r.round_no))!));
}

/** 轮次摘要全量（round_no 升序；详情顶层 rounds，single 需求无行 → []；REQ-2026-1604 §1.1 批量富化）。
 *  REQ-2026-1743 P1-A（additive）：可传共享读模型（或其 Promise）复用已取数；缺省行为逐字不变。 */
export async function listRoundSummaries(
  requirementId: number, preloaded?: RoundDataContext | Promise<RoundDataContext>,
): Promise<RoundSummaryDto[]> {
  const ctx = preloaded ? await preloaded : await loadRoundDataContext(requirementId);
  return roundSummariesFromContext(ctx);
}

/** 轮次全量 DTO（GET /api/requirements/:idOrCode/rounds；纯 SELECT 零写入；REQ-2026-1604 §1.1 批量富化） */
export async function listRoundDtos(requirementId: number): Promise<RoundDto[]> {
  const rows = await listRoundRows(requirementId);
  const { byRound } = await loadRoundInvestments(requirementId, rows);
  return rows.map(r => toRoundDto(r, byRound.get(Number(r.round_no))!));
}

/** REQ-2026-1604（§1.4①）：轮次列表瘦身（view=summary；富化摘要 + deliverableRefs + 时间戳，不含 inputSnapshot） */
export async function listRoundListEntries(requirementId: number): Promise<RoundListEntryDto[]> {
  const rows = await listRoundRows(requirementId);
  const { byRound } = await loadRoundInvestments(requirementId, rows);
  return rows.map(r => ({
    ...applyInvestment(toSummaryDto(r), byRound.get(Number(r.round_no))!),
    deliverableRefs: r.deliverable_refs ?? null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  }));
}

/** REQ-2026-1604（§1.4②）：单轮全量按需（纯 SELECT 零写入；无行 → undefined，路由层映射 404「第 N 轮不存在」）。
 *  REQ-2026-1724（D8 additive）：roundAssets 由 snapshot.assetManifestId 派生（清单不存在/无资料 → null）。 */
export async function getRoundDto(requirementId: number, roundNo: number): Promise<RoundDto | undefined> {
  const row = await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND round_no = $2',
    [requirementId, roundNo]);
  if (!row) return undefined;
  const { byRound } = await loadRoundInvestments(requirementId, [row]);
  const dto = toRoundDto(row, byRound.get(roundNo)!);
  dto.roundAssets = await loadRoundAssets(row.input_snapshot);
  return dto;
}

/** REQ-2026-1724（D8）：轮级资料清单只读派生（快照 assetManifestId → 清单行；缺失/非法 → null，不造数） */
async function loadRoundAssets(s: RoundInputSnapshot | null | undefined): Promise<RoundAssetsDto | null> {
  const mid = s?.assetManifestId;
  if (typeof mid !== 'number' || !Number.isInteger(mid) || mid <= 0) return null;
  const m = await queryOne<{ id: number; version: number; items: AssetManifestItem[]; total_bytes: number }>(
    'SELECT id, version, items, total_bytes FROM design_asset_manifest WHERE id = $1', [mid]);
  if (!m) return null;
  return {
    manifestId: Number(m.id), version: Number(m.version),
    items: Array.isArray(m.items) ? m.items : [], totalBytes: Number(m.total_bytes),
  };
}

/* ---------------- REQ-2026-1604（§1.1/§1.2）：轮次投入批量富化（纯 DB 只读，3 条批量查询，无 N+1） ---------------- */

/** 归属执行历史行（usage 防御归一：非数组 → null；attempt 升序、id 升序） */
export interface RoundExecRow {
  task_id: string;
  channel: RoundChannel;
  attempt: number;
  outcome: string;
  usage: ExecUsageItem[] | null;
}

/** 单轮投入富化结果（DTO 键 + 归属执行行；执行行供聚合端点 attempts 明细复用，同源必然一致） */
export interface RoundInvestment extends RoundInvestmentDto {
  execRows: RoundExecRow[];
}

/** 用量求和（与前端 sumExecUsage 逐字同口径：单项 totalTokens ?? inputTokens+outputTokens；
 *  无任何有效数值 → null，绝不记 0；cached 为 input 子集不另计总量） */
export function sumUsageTokens(usage: ExecUsageItem[] | null): number | null {
  if (!Array.isArray(usage) || !usage.length) return null;
  let total = 0;
  let any = false;
  for (const u of usage) {
    if (!u || typeof u !== 'object') continue;
    const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const it = num(u.inputTokens);
    const ot = num(u.outputTokens);
    const tt = typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) ? u.totalTokens : it + ot;
    if (typeof u.totalTokens === 'number' || typeof u.inputTokens === 'number' || typeof u.outputTokens === 'number') any = true;
    total += tt;
  }
  return any ? total : null;
}

/** 参与人去重（§1.1 冻结：agentId 非空按 agentId，否则按 name；同名不同 id 不合并；空名跳过，不造数） */
export function dedupParticipants(list: RoundParticipant[]): RoundParticipant[] {
  const seen = new Set<string>();
  const out: RoundParticipant[] = [];
  for (const p of list) {
    const name = (p.name ?? '').trim();
    const agentId = p.agentId?.trim() || null;
    if (!name && !agentId) continue;
    const key = agentId ? `id:${agentId}` : `name:${name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, agentId });
  }
  return out;
}

/** 基础摘要 + 投入富化键合并（既有键逐字不变，additive 追加） */
function applyInvestment(base: RoundSummaryBaseDto, inv: RoundInvestment): RoundSummaryDto {
  return {
    ...base,
    durationMs: inv.durationMs,
    tokenTotal: inv.tokenTotal,
    tokenUsage: inv.tokenUsage,
    tokenComplete: inv.tokenComplete,
    subTaskCount: inv.subTaskCount,
    completedSubTaskCount: inv.completedSubTaskCount,
    participants: inv.participants,
    attemptTaskIds: inv.attemptTaskIds,
  };
}

/** 批量富化（§1.1 归属冻结：执行行 roundNo = round_dispatched 事件映射[task_id] ?? 轮次行 task_id 直接匹配 ?? null；
 *  null = 轮次机制之前的历史执行，不计入轮次统计，以 unattributedExecCount 单独计数）。
 *  数据源全部只读（requirement_id 索引命中）：①执行历史 ②round_dispatched 事件 ③solo agent_task 批量点查。
 *  零写入、零上游调用；缺失数据一律 null，不造数、不记 0。 */
export async function loadRoundInvestments(requirementId: number, rows: RoundRow[]): Promise<{
  byRound: Map<number, RoundInvestment>; unattributedExecCount: number;
}> {
  const byRound = new Map<number, RoundInvestment>();
  for (const r of rows) {
    byRound.set(Number(r.round_no), {
      durationMs: null, tokenTotal: null, tokenUsage: null, tokenComplete: true,
      subTaskCount: null, completedSubTaskCount: null, participants: null, attemptTaskIds: [], execRows: [],
    });
  }
  // single/存量无轮次行：全部执行行均未归属（轻量 COUNT 早退，详情路径零多余全量拉取）
  if (!rows.length) {
    const cnt = await queryOne<{ n: number }>(
      'SELECT COUNT(*)::int AS n FROM requirement_execution WHERE requirement_id = $1', [requirementId]);
    return { byRound, unattributedExecCount: Number(cnt?.n ?? 0) };
  }
  const [execRows, dispatchEvents] = await Promise.all([
    query<{ task_id: string; channel: RoundChannel; attempt: number; outcome: string; usage: unknown }>(
      'SELECT task_id, channel, attempt, outcome, usage FROM requirement_execution WHERE requirement_id = $1 ORDER BY attempt ASC, id ASC',
      [requirementId]),
    query<{ payload: { roundNo?: unknown; taskId?: unknown } | null }>(
      "SELECT payload FROM requirement_event WHERE requirement_id = $1 AND event_type = 'round_dispatched' ORDER BY id ASC",
      [requirementId]),
  ]);
  // taskId → roundNo 事件映射（早期 attempt 仅事件留痕；轮次行 task_id 仅指向最新 attempt，F5）
  const eventRound = new Map<string, number>();
  for (const ev of dispatchEvents) {
    const tid = typeof ev.payload?.taskId === 'string' ? ev.payload.taskId : '';
    const no = Number(ev.payload?.roundNo);
    if (tid && Number.isInteger(no) && byRound.has(no)) eventRound.set(tid, no);
  }
  const roundByTaskId = new Map<string, number>();
  for (const r of rows) if (r.task_id) roundByTaskId.set(r.task_id, Number(r.round_no));
  let unattributedExecCount = 0;
  for (const er of execRows) {
    const no = eventRound.get(er.task_id) ?? roundByTaskId.get(er.task_id);
    const inv = no == null ? undefined : byRound.get(no);
    if (!inv) { unattributedExecCount++; continue; }
    inv.execRows.push({
      task_id: er.task_id, channel: er.channel, attempt: Number(er.attempt), outcome: er.outcome,
      usage: Array.isArray(er.usage) ? er.usage as ExecUsageItem[] : null,
    });
    if (!inv.attemptTaskIds.includes(er.task_id)) inv.attemptTaskIds.push(er.task_id);
  }
  // round.task_id 直接兜底（事件写失败窗口防御：最新 attempt 可能尚无执行行）
  for (const r of rows) {
    if (!r.task_id) continue;
    const inv = byRound.get(Number(r.round_no))!;
    if (!inv.attemptTaskIds.includes(r.task_id)) inv.attemptTaskIds.push(r.task_id);
  }
  // solo 参与人：归属数字形态 taskId → agent_task 批量点查（数字守卫，非数字跳过；DB 可靠来源）
  const soloIds = new Set<string>();
  for (const r of rows) {
    if (r.channel !== 'solo') continue;
    for (const tid of byRound.get(Number(r.round_no))!.attemptTaskIds) {
      if (/^[0-9]+$/.test(tid)) soloIds.add(tid);
    }
  }
  const agentById = new Map<string, { agent_id: string; agent_name: string }>();
  if (soloIds.size) {
    const agentRows = await query<{ id: string; agent_id: string; agent_name: string }>(
      'SELECT id, agent_id, agent_name FROM agent_task WHERE id = ANY($1::bigint[])', [[...soloIds]]);
    for (const a of agentRows) agentById.set(String(a.id), { agent_id: a.agent_id, agent_name: a.agent_name });
  }
  // 逐轮定稿：耗时派生 / Token 求和与完整性 / 子任务数 / 参与人
  for (const r of rows) {
    const inv = byRound.get(Number(r.round_no))!;
    inv.attemptTaskIds.sort();
    const s = r.started_at ? Date.parse(r.started_at) : NaN;
    const f = r.finished_at ? Date.parse(r.finished_at) : NaN;
    inv.durationMs = Number.isFinite(s) && Number.isFinite(f) && f - s >= 0 ? f - s : null;
    if (inv.execRows.length) {
      const items: ExecUsageItem[] = [];
      let anyUsage = false;
      let allKnown = true;
      for (const er of inv.execRows) {
        if (er.usage == null) { allKnown = false; continue; }
        anyUsage = true;
        items.push(...er.usage);
      }
      inv.tokenUsage = anyUsage ? items : null;
      inv.tokenTotal = sumUsageTokens(inv.tokenUsage);
      inv.tokenComplete = allKnown;
    } else {
      // 未派发：空集完整（tokenTotal=null 显「—」）；solo legacy 防御回落 refs.usage（与执行行收敛抄写同源）
      const refsUsage = r.channel === 'solo' && Array.isArray(r.deliverable_refs?.usage)
        ? r.deliverable_refs!.usage as ExecUsageItem[] : null;
      inv.tokenUsage = refsUsage;
      inv.tokenTotal = sumUsageTokens(refsUsage);
      inv.tokenComplete = true;
    }
    const refs = r.deliverable_refs;
    if (r.channel === 'solo') {
      // 单兵通道无子任务分解：结构恒 0（领域事实非缺失，成文口径「单兵轮无子任务」）
      inv.subTaskCount = 0;
      inv.completedSubTaskCount = 0;
      const ps: RoundParticipant[] = [];
      for (const tid of inv.attemptTaskIds) {
        const a = agentById.get(tid);
        if (a) ps.push({ name: a.agent_name ?? '', agentId: a.agent_id || null });
      }
      inv.participants = ps.length ? dedupParticipants(ps) : null;
    } else {
      inv.subTaskCount = typeof refs?.subTaskCount === 'number' && Number.isFinite(refs.subTaskCount) ? refs.subTaskCount : null;
      inv.completedSubTaskCount = typeof refs?.completedSubTaskCount === 'number' && Number.isFinite(refs.completedSubTaskCount)
        ? refs.completedSubTaskCount : null;
      inv.participants = Array.isArray(refs?.participants)
        ? dedupParticipants((refs!.participants as unknown[]).filter((p): p is RoundParticipant =>
          !!p && typeof p === 'object' && typeof (p as RoundParticipant).name === 'string'))
        : null;
    }
  }
  return { byRound, unattributedExecCount };
}

/** REQ-2026-1603（D2）：是否存在轮次行（收敛挂点统一前置，替代 1569 的 isMulti 判定）。
 *  single 无轮次行：只读 SELECT 后直接返回 false，零写点；single+轮次行（继续修改）与 legacy multi 同样收敛。 */
export async function hasRoundRows(requirementId: number): Promise<boolean> {
  const row = await queryOne<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM requirement_execution_round WHERE requirement_id = $1', [requirementId]);
  return Number(row?.n ?? 0) > 0;
}

/* ---------------- 守卫 SQL（§2.2.2 G1–G6；全部显式 updated_at、UTC） ---------------- */

/** G1 任务绑定（首发/失败重试共用；仅 pending/failed 可写；终态 0 行）。
 *  round_dispatched 事件仅绑定命中 rowCount=1 时写（幂等重放/已 running 0 行不重复写，契约 §3.6）。 */
export async function bindRoundTask(requirementId: number, taskId: string, teamName: string | null): Promise<void> {
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET task_id = $1, team_name = $2, status = 'running', attempt = attempt + 1, " +
    '    started_at = COALESCE(started_at, NOW()), finished_at = NULL, updated_at = NOW() ' +
    'WHERE requirement_id = $3 ' +
    '  AND round_no = (SELECT MAX(round_no) FROM requirement_execution_round WHERE requirement_id = $3) ' +
    "  AND status IN ('pending','failed')",
    [taskId, teamName, requirementId]);
  if (n !== 1) return;
  const round = await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
    [requirementId, taskId]);
  if (!round) return;
  await addRequirementEvent(requirementId, 'round_dispatched', null,
    `第 ${round.round_no} 轮已派发（taskId=${taskId}，attempt=${round.attempt}）`,
    { roundNo: Number(round.round_no), taskId, channel: round.channel, attempt: Number(round.attempt),
      scope: round.scope, authorization: round.authorization });
}

/** G2 成功收敛（仅 running 可写；按 task_id 精确命中该轮当前 attempt）+ round_completed 事件。
 *  聚合 best-effort（调用方传入 refs/summary）；守卫 0 行 = 已收敛/取消竞态，幂等跳过不重复写事件。
 *  REQ-2026-1603（D3）：删除待确认标记写入（awaiting_confirm_since 不再有任何新写入点）；
 *  返回 G2 是否命中（rowCount=1），供 solo 通道追加需求 done 收敛（§2.3.2）。 */
async function convergeRoundCompleted(
  requirementId: number, taskId: string, summary: string | null, refs: DeliverableRefs,
): Promise<boolean> {
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET status = 'completed', result_summary = $2, deliverable_refs = $3::jsonb, " +
    '    finished_at = NOW(), updated_at = NOW() ' +
    "WHERE requirement_id = $1 AND task_id = $4 AND status = 'running'",
    [requirementId, summary, JSON.stringify(refs), taskId]);
  if (n !== 1) return false;
  const round = await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
    [requirementId, taskId]);
  if (round) {
    await addRequirementEvent(requirementId, 'round_completed', null,
      `第 ${round.round_no} 轮执行完成（taskId=${taskId}）`,
      { roundNo: Number(round.round_no), taskId, channel: round.channel, summary: (summary ?? '').slice(0, 500) });
  }
  return true;
}

/** 团队通道成功收敛（finishCompleted multi 分支调用）：聚合既有 results + 执行行快照（§2.6.1 team 形态）。
 *  聚合失败不阻塞收敛：deliverable_refs 落最小形态 {channel,taskId}、result_summary=NULL。
 *  REQ-2026-1604（§1.3 additive）：taskSnapshot 为 monitorHead 已取的 getTeamTask 快照透传（零新增上游调用），
 *  收敛时持久化 subTaskCount/completedSubTaskCount/participants；历史轮无这些键 → 读侧 null（实时兜底/统计不完整）。 */
export async function convergeRoundSuccessTeam(input: {
  requirementId: number; taskId: string; teamName: string | null; results: TeamTaskResult[];
  taskSnapshot?: { subTasks?: unknown[]; assignedTo?: unknown };
}): Promise<void> {
  if (!(await hasRoundRows(input.requirementId))) return;
  let refs: DeliverableRefs = { channel: 'team', taskId: input.taskId };
  let summary: string | null = null;
  try {
    const execRow = await queryOne<{
      attempt: number; asset_manifest_id: number | null; design_system_version_id: number | null;
      digest_version_id: number | null; ac_instance: string | null; workspace_id: string | null;
      region: string | null; room_id: string | null;
    }>(
      "SELECT attempt, asset_manifest_id, design_system_version_id, digest_version_id, ac_instance, workspace_id, region, room_id " +
      "FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [input.requirementId, input.taskId]);
    const fileRefs = [...new Set(input.results.flatMap(r => r.fileRefs ?? []))].slice(0, 20);
    const firstSummary = (input.results[0]?.summary ?? '').trim();
    summary = firstSummary ? firstSummary.slice(0, 2000) : null;
    refs = {
      channel: 'team', taskId: input.taskId, teamName: input.teamName,
      attempt: execRow ? Number(execRow.attempt) : 1,
      assetManifestId: execRow?.asset_manifest_id != null ? Number(execRow.asset_manifest_id) : null,
      designSystemVersionId: execRow?.design_system_version_id != null ? Number(execRow.design_system_version_id) : null,
      digestVersionId: execRow?.digest_version_id != null ? Number(execRow.digest_version_id) : null,
      resultFileRefs: fileRefs, resultSummary: summary,
      roomId: execRow?.room_id ?? null,
      acInstance: execRow?.ac_instance ?? null, workspaceId: execRow?.workspace_id ?? null, region: execRow?.region ?? null,
    };
    // REQ-2026-1604（§1.3）：子任务数/参与人 additive 持久化（数据 = monitorHead 已取的 getTeamTask 快照，
    // 经 finishCompleted 透传；G2 守卫 SQL 逐字不变，refs 富化经既有 $3::jsonb 落库）
    if (input.taskSnapshot) {
      const subs = Array.isArray(input.taskSnapshot.subTasks) ? input.taskSnapshot.subTasks : [];
      const subObjs = subs.filter((s): s is Record<string, unknown> => !!s && typeof s === 'object');
      refs.subTaskCount = subs.length;
      refs.completedSubTaskCount = subObjs.filter(s => s.status === 'completed').length;
      const participants: RoundParticipant[] = [];
      const collect = (at: unknown): void => {
        if (!at || typeof at !== 'object') return;
        const o = at as Record<string, unknown>;
        const name = String(o.displayName ?? '').trim();
        if (!name) return; // 空名跳过，不造数
        const userId = String(o.userId ?? '');
        const localpart = userId.match(/^@([^:]+):/)?.[1] ?? '';
        // 与 currentProcessingAgent 同口径：localpart 带 agent- 前缀视为 agentId；人类成员（TL）仅名
        participants.push({ name, agentId: localpart.startsWith('agent-') ? localpart : null });
      };
      for (const s of subObjs) collect(s.assignedTo);
      collect(input.taskSnapshot.assignedTo); // 顶层指派对象 = TL
      refs.participants = dedupParticipants(participants);
    }
  } catch { /* 聚合失败不阻塞收敛（最小形态兜底，设计 §2.6.1） */ }
  await convergeRoundCompleted(input.requirementId, input.taskId, summary, refs);
}

/** 单兵通道成功收敛（runRequirementTask success 分支调用）：聚合 agent_task 终态 DTO（§2.6.1 solo 形态）。
 *  solo 无任务文件空间：resultFileRefs 恒缺省；结果正文即 result_text。
 *  REQ-2026-1603（§2.3.2）：返回 G2 命中标记——命中后调用方追加 convergeRequirementDoneFromRound（需求 done）；
 *  single 无轮次行早退返回 false，零追加（单兵 single 现状逐字不变）。 */
export async function convergeRoundSuccessSolo(requirementId: number, task: AgentTaskDto): Promise<boolean> {
  if (!(await hasRoundRows(requirementId))) return false;
  const taskId = String(task.id);
  let refs: DeliverableRefs = { channel: 'solo', taskId };
  let summary: string | null = null;
  try {
    const text = (task.resultText ?? '').trim();
    summary = text ? text.slice(0, 2000) : null;
    refs = {
      channel: 'solo', taskId, agentId: task.agentId, agentName: task.agentName,
      resultSummary: summary,
      comparison: task.comparison ?? null,
      usage: Array.isArray(task.usage) ? task.usage : null,
    };
  } catch { /* 聚合失败不阻塞收敛（最小形态兜底） */ }
  return await convergeRoundCompleted(requirementId, taskId, summary, refs);
}

/** REQ-2026-1603（D3/§2.3.2）：solo 轮次成功 → 需求 done（仅进行中五态可写；done/cancelled（REQ-2026-1740 online 并入 done）
 *  尊重既有终态，0 行幂等跳过；COALESCE 保留首次完成时刻）。命中写 status_changed 事件。 */
export async function convergeRequirementDoneFromRound(requirementId: number, taskId: string): Promise<boolean> {
  const updated = await queryOne<{ id: number }>(
    "UPDATE requirement SET status='done', completed_at=COALESCE(completed_at,NOW()), updated_at=NOW() " +
    "WHERE id=$1 AND status IN ('sent','designing','dev','test','deploy') RETURNING id",
    [requirementId]);
  if (!updated) return false;
  const round = await getLatestRound(requirementId);
  const roundNo = round ? Number(round.round_no) : null;
  await addRequirementEvent(requirementId, 'status_changed', 'done',
    `第 ${roundNo ?? '?'} 轮执行完成，需求已完成`,
    { roundNo, taskId, channel: 'solo' });
  return true;
}

/** G3 失败收敛（已知 taskId；pending/running 可写）+ round_failed 事件（守卫 0 行幂等跳过）。
 *  single 需求无轮次行：hasRoundRows 只读前置，零写点。 */
export async function convergeRoundFailed(requirementId: number, taskId: string): Promise<void> {
  if (!(await hasRoundRows(requirementId))) return;
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET status = 'failed', finished_at = NOW(), updated_at = NOW() " +
    "WHERE requirement_id = $1 AND task_id = $2 AND status IN ('pending','running')",
    [requirementId, taskId]);
  if (n !== 1) return;
  const round = await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
    [requirementId, taskId]);
  if (!round) return;
  await addRequirementEvent(requirementId, 'round_failed', null,
    `第 ${round.round_no} 轮执行失败（taskId=${taskId}）`,
    { roundNo: Number(round.round_no), taskId, channel: round.channel, attempt: Number(round.attempt) });
}

/** G4 派发失败收敛（任务未创建、无 taskId；仅最新 pending 且未绑定行）+ round_failed 事件。 */
export async function convergeRoundDispatchFailed(requirementId: number): Promise<void> {
  if (!(await hasRoundRows(requirementId))) return;
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET status = 'failed', finished_at = NOW(), updated_at = NOW() " +
    'WHERE requirement_id = $1 ' +
    '  AND round_no = (SELECT MAX(round_no) FROM requirement_execution_round WHERE requirement_id = $1) ' +
    "  AND status = 'pending' AND task_id IS NULL",
    [requirementId]);
  if (n !== 1) return;
  const round = await getLatestRound(requirementId);
  if (!round) return;
  await addRequirementEvent(requirementId, 'round_failed', null,
    `第 ${round.round_no} 轮执行失败（任务未创建）`,
    { roundNo: Number(round.round_no), taskId: null, channel: round.channel, attempt: Number(round.attempt) });
}

/** G5 取消收敛（仅 pending/running 可写）+ round_cancelled 事件（任务取消 dashboard/console 共用）。 */
export async function convergeRoundCancelled(requirementId: number, taskId: string): Promise<void> {
  if (!(await hasRoundRows(requirementId))) return;
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET status = 'cancelled', finished_at = NOW(), updated_at = NOW() " +
    "WHERE requirement_id = $1 AND task_id = $2 AND status IN ('pending','running')",
    [requirementId, taskId]);
  if (n !== 1) return;
  const round = await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
    [requirementId, taskId]);
  if (!round) return;
  await addRequirementEvent(requirementId, 'round_cancelled', null,
    `第 ${round.round_no} 轮已取消（taskId=${taskId}）`,
    { roundNo: Number(round.round_no), taskId, channel: round.channel });
}

/** G6 未派发轮次取消收敛（退出队列删除 pending 条目时；仅最新 pending 且未绑定行）+ round_cancelled 事件。 */
export async function convergeRoundUnboundCancelled(requirementId: number): Promise<void> {
  if (!(await hasRoundRows(requirementId))) return;
  const n = await exec(
    'UPDATE requirement_execution_round ' +
    "SET status = 'cancelled', finished_at = NOW(), updated_at = NOW() " +
    'WHERE requirement_id = $1 ' +
    '  AND round_no = (SELECT MAX(round_no) FROM requirement_execution_round WHERE requirement_id = $1) ' +
    "  AND status = 'pending' AND task_id IS NULL",
    [requirementId]);
  if (n !== 1) return;
  const round = await getLatestRound(requirementId);
  if (!round) return;
  await addRequirementEvent(requirementId, 'round_cancelled', null,
    `第 ${round.round_no} 轮已取消（退出队列，未派发）`,
    { roundNo: Number(round.round_no), taskId: null, channel: round.channel });
}

/* ---------------- 轮次解析与创建（§2.3 唯一规则） ---------------- */

/** 轮次声明（创建即固化；重试不改声明） */
export interface RoundDeclaration { scope?: RoundScope; authorization?: RoundAuthorization; supplement?: string }

/** 轮次解析唯一规则（dispatch 首发/重试共用；continue 不走此函数，自行创建新轮）：
 *  最新轮 pending/failed → 复用当前轮（G1 绑定时 attempt+1，声明忽略）；
 *  最新轮 completed/cancelled 或无轮次行 → 创建下一轮（round_no=MAX+1，固化快照与声明）；
 *  running → 活跃，调用方预检已 422（防御性抛错）。 */
export async function resolveRoundForDispatch(
  requirementId: number, projectId: number, channel: RoundChannel, decl?: RoundDeclaration,
): Promise<RoundRow> {
  const latest = await getLatestRound(requirementId);
  if (latest) {
    if (latest.status === 'pending' || latest.status === 'failed') return latest;
    if (latest.status === 'running') {
      throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮执行中），请等待完成后再发起下一轮`);
    }
  }
  return await createNextRound(requirementId, projectId, channel, decl);
}

/** enqueueRequirement multi 条件内挂点（B4）：覆盖 dispatch(team)/send-team/队列 POST/Webhook
 *  全部入队路径的首轮/取消后重入队轮次解析；缺省声明 implement/双 false/无补充要求。 */
export async function ensureNextRound(requirementId: number, projectId: number, channel: RoundChannel): Promise<void> {
  await resolveRoundForDispatch(requirementId, projectId, channel);
}

async function createNextRound(
  requirementId: number, projectId: number, channel: RoundChannel, decl?: RoundDeclaration,
): Promise<RoundRow> {
  const scope = decl?.scope ?? 'implement';
  const authorization = decl?.authorization ?? { write: false, deploy: false };
  const supplement = decl?.supplement ?? '';
  const snapshot = await buildRoundSnapshot(requirementId, { supplement, scope, authorization });
  try {
    const row = await queryOne<RoundRow>(
      'INSERT INTO requirement_execution_round (requirement_id, project_id, round_no, channel, scope, "authorization", input_snapshot) ' +
      'VALUES ($1,$2,COALESCE((SELECT MAX(round_no) FROM requirement_execution_round WHERE requirement_id = $1),0)+1,$3,$4,$5::jsonb,$6::jsonb) RETURNING *',
      [requirementId, projectId, channel, scope, JSON.stringify(authorization), JSON.stringify(snapshot)]);
    return row!;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
    }
    throw e;
  }
}

/* ---------------- 输入快照与 prompt 段（§2.6.3 / §2.6.4 / §3.7） ---------------- */

/** 构建输入快照（创建即固化）：原始需求纯文本摘录 + 历史轮次摘要 + 已确认决策 + 交付物引用 + 本轮声明。
 *  体量守卫：序列化 >64KB 时 history 仅保留最近 20 轮并置 truncated 标记（防御性条款）。
 *  REQ-2026-1603（§2.6.2）：extra 仅继续修改轮传入（additive 键）；体量度量排除
 *  opinionHtml/acceptanceSupplementHtml 两键（富文本截图体量不应触发历史截断），其余规则逐字保留。 */
export async function buildRoundSnapshot(
  requirementId: number, decl: { supplement: string; scope: RoundScope; authorization: RoundAuthorization },
  extra?: RoundOriginExtra,
): Promise<RoundInputSnapshot> {
  const req = await queryOne<{ code: string; title: string; priority: string; description: string; acceptance: string }>(
    'SELECT code, title, priority, description, acceptance FROM requirement WHERE id = $1', [requirementId]);
  const rounds = await query<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 ORDER BY round_no ASC', [requirementId]);
  const history: RoundSnapshotHistoryItem[] = rounds.map(r => ({
    roundNo: Number(r.round_no), channel: r.channel, taskId: r.task_id, status: r.status,
    scope: r.scope, authorization: r.authorization,
    summary: r.result_summary ? r.result_summary.slice(0, 500) : null,
    startedAt: iso(r.started_at), finishedAt: iso(r.finished_at),
  }));
  // 已确认决策派生（§2.6.2）：各轮 completed 结果摘要 + 各轮补充要求（round_no 升序展开）
  const confirmedDecisions: RoundConfirmedDecision[] = [];
  for (const r of rounds) {
    if (r.status === 'completed' && r.result_summary) {
      confirmedDecisions.push({ roundNo: Number(r.round_no), kind: 'round_result', text: r.result_summary.slice(0, 500) });
    }
    const sup = r.input_snapshot?.supplement;
    if (typeof sup === 'string' && sup.trim()) {
      confirmedDecisions.push({ roundNo: Number(r.round_no), kind: 'supplement', text: sup.slice(0, 500) });
    }
  }
  const deliverableRefs = rounds
    .filter(r => r.status === 'completed' && r.deliverable_refs)
    .map(r => r.deliverable_refs!);
  const snapshot: RoundInputSnapshot = {
    version: 1,
    original: {
      code: req?.code ?? '', title: req?.title ?? '', priority: req?.priority ?? '',
      description: htmlToText(req?.description ?? '').slice(0, 4000),
      acceptance: htmlToText(req?.acceptance ?? '').slice(0, 4000),
    },
    history, confirmedDecisions, deliverableRefs,
    supplement: decl.supplement, scope: decl.scope, authorization: decl.authorization,
  };
  // REQ-2026-1603（§2.6.2）：继续修改轮 additive 键（legacy 轮/首轮不传 extra，快照结构逐字不变）
  if (extra) Object.assign(snapshot, extra);
  // REQ-2026-1604（§1.7②）：legacy 轮（有历史轮次）additive 捕获索引兜底基线——resolveRepoBaselines live:false
  // 纯 DB 点查（跳过 ls-remote），不拖慢派发；cm 轮基线已经 extra 固化（1603 live-first 链路逐字不变）。
  // best-effort：异常落 repos=[] + note，不阻塞创建；首轮（无历史）不捕获不造数；version 保持 1（additive）。
  if (rounds.length > 0 && !extra?.baseline) {
    const indexedBaseline = await resolveRepoBaselines(Number(rounds[0].project_id), { live: false }).catch(() => ({
      repos: [] as BaselineRef[], note: '基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准',
    }));
    snapshot.baseline = {
      capturedAt: new Date().toISOString(), repos: indexedBaseline.repos, note: indexedBaseline.note,
    };
  }
  // 体量守卫度量排除富文本键（JSON.stringify 对 undefined 值键自动省略）；
  // REQ-2026-1724（D3）：v2 confirmed 两富文本键同口径排除（参考图走上传通道，内联体量不应触发历史截断）
  const measured = JSON.stringify({
    ...snapshot, opinionHtml: undefined, acceptanceSupplementHtml: undefined,
    confirmed: snapshot.confirmed
      ? { ...snapshot.confirmed, descriptionHtml: undefined, acceptanceHtml: undefined }
      : undefined,
  });
  if (measured.length > 64 * 1024) {
    snapshot.history = history.slice(-20);
    snapshot.truncated = true;
  }
  return snapshot;
}

export const TRUNCATION_MARKER = '…（上下文已截断，完整快照见 dashboard 轮次时间线）';

/** 轮次上下文段通用拼装（中文六要素；超预算自段尾截断并追加截断标记）。
 *  team：预算 3500，最近 3 轮详写 ≤300 字、更早 ≤80 字；solo：预算 2500，最近 2 轮 ×200 字。
 *  REQ-2026-1603（§2.7）：继续修改轮（origin='continue-modify'）改用修改意见/补充验收/基线段，
 *  段预算升级 team 5000 / solo 3000；legacy 轮格式与预算逐字不变。 */
function buildRoundSection(
  roundNo: number, s: RoundInputSnapshot,
  budget: number, recentDetailed: number, recentLen: number, olderLen: number,
  opinionClip: number,
): string {
  const authText = `写入=${s.authorization?.write ? '授予' : '未授予'}；部署=${s.authorization?.deploy ? '授予' : '未授予'}`;
  const cm = s.origin === 'continue-modify';
  // REQ-2026-1724（D7）：统一编辑器续轮（editorVersion=2）additive 确认内容段；legacy cm 轮格式逐字不变
  const ev2 = cm && s.editorVersion === 2;
  const lines: string[] = [
    '【多轮执行上下文】',
    `本轮为第 ${roundNo} 轮执行${cm ? '（继续修改）' : ''}。执行范围：${ROUND_SCOPE_LABEL[s.scope] ?? s.scope}。本轮授权：${authText}。不得进行超出本轮授权与范围的操作。`,
  ];
  // REQ-2026-1604（§1.7①）：冲突处理原则（冻结文案，cm/legacy 两分支同位共用；有历史才输出，首轮省预算）
  if (s.history.length > 0 || s.confirmedDecisions.length > 0) {
    lines.push('【冲突处理原则】本轮要求与历史设计或已交付实现冲突时，以本轮最新明确要求为准；未涉及的功能保持兼容，不得回退或覆盖其他需求已合入的变更。');
  }
  if (cm) {
    // 本轮修改意见（纯文本 clip：team 2000 / solo 1500，超限引导 dashboard 全文）
    const opinion = (s.supplement ?? '').trim();
    lines.push('【本轮修改意见】');
    lines.push(opinion.length > opinionClip
      ? opinion.slice(0, opinionClip) + '…（全文见 dashboard 轮次时间线）'
      : opinion || '（无）');
    // 截图计数（REQ-2026-1724 D7：ev2 由 ideaImageIds.length 派生——opinionHtml 不再内联图；
    // legacy cm 仍按 opinionHtml 的 <img 计数；有截图才输出位置指引）
    const imgCount = ev2
      ? (Array.isArray(s.ideaImageIds) ? s.ideaImageIds.length : 0)
      : (s.opinionHtml ?? '').split(/<img/i).length - 1;
    if (imgCount > 0) {
      lines.push(`（本轮修改意见含 ${imgCount} 张截图，完整富文本见 dashboard 需求详情轮次时间线）`);
    }
    // REQ-2026-1724（D7）：ev2 additive【本轮确认内容】段（标题/增量描述 clip 1500/实施建议 clip 800）；
    // 本轮验收沿用既有【本轮补充验收标准】段（acceptanceSupplement 已承载 acceptanceText，不重复）
    if (ev2 && s.confirmed) {
      lines.push('【本轮确认内容】');
      lines.push(`本轮标题：${s.confirmed.title ?? ''}`);
      const desc = (s.confirmed.descriptionText ?? '').trim();
      if (desc) {
        lines.push(`增量描述：${desc.length > 1500 ? desc.slice(0, 1500) + '…（全文见 dashboard 轮次时间线）' : desc}`);
      }
      const sug = (s.confirmed.suggestions ?? '').trim();
      if (sug) {
        lines.push(`实施建议：${sug.length > 800 ? sug.slice(0, 800) + '…（全文见 dashboard 轮次时间线）' : sug}`);
      }
    }
    const accSup = (s.acceptanceSupplement ?? '').trim();
    if (accSup) {
      lines.push('【本轮补充验收标准】');
      lines.push(accSup.length > 1000 ? accSup.slice(0, 1000) + '…（全文见 dashboard 轮次时间线）' : accSup);
    }
  } else {
    lines.push('【本轮补充要求】');
    lines.push((s.supplement ?? '').trim() || '（无）');
  }
  // REQ-2026-1604（§1.7②）：基线段移出 cm-only——凡 s.baseline 存在即输出（cm 轮恒有；legacy 有历史轮经
  // buildRoundSnapshot 索引兜底捕获；首轮无 baseline 键不输出不造数）。格式与尾随指令逐字复用 1603 现文案。
  if (s.baseline) {
    lines.push('【当前 main 基线】');
    if (s.baseline.repos.length) {
      for (const r of s.baseline.repos) {
        lines.push(`- ${r.name}：${r.branch} @ ${r.commitSha}（${r.source === 'live' ? '实时获取' : '索引兜底，可能滞后'}）`);
      }
    } else {
      lines.push(s.baseline.note ?? '基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准');
    }
    lines.push('（执行时请以克隆时远端默认分支最新 HEAD 为开发基线；上述 commit 为发起时基线参考，若已前进以最新为准，不得回退或覆盖其他需求已合入的变更。）');
  }
  if (s.confirmedDecisions.length) {
    lines.push('【已确认决策】');
    for (const d of s.confirmedDecisions.slice(0, 10)) {
      lines.push(`- 第${d.roundNo}轮${d.kind === 'round_result' ? '结果摘要' : '补充要求'}：${d.text.slice(0, 200)}`);
    }
  }
  if (s.history.length) {
    lines.push('【历史轮次摘要】');
    const older = s.history.slice(0, Math.max(0, s.history.length - recentDetailed));
    const recent = s.history.slice(-recentDetailed);
    for (const h of older) {
      lines.push(`- 第${h.roundNo}轮（${h.channel === 'team' ? '团队' : '单兵'}，${ROUND_STATUS_LABEL[h.status] ?? h.status}）：${(h.summary ?? '（无摘要）').slice(0, olderLen)}`);
    }
    for (const h of recent) {
      lines.push(`- 第${h.roundNo}轮（${h.channel === 'team' ? '团队' : '单兵'}，${ROUND_STATUS_LABEL[h.status] ?? h.status}，${h.finishedAt ?? h.startedAt ?? '—'}）：${(h.summary ?? '（无摘要）').slice(0, recentLen)}`);
    }
  }
  if (s.deliverableRefs.length) {
    lines.push('【交付物引用】');
    // completed 轮序与 deliverableRefs 数组同序（均 round_no 升序过滤 completed）
    const completedNos = s.history.filter(h => h.status === 'completed').map(h => h.roundNo);
    s.deliverableRefs.forEach((ref, i) => {
      const label = completedNos[i] != null ? `第${completedNos[i]}轮` : '历史轮次';
      const parts = [`- ${label}：taskId=${ref.taskId}`];
      if (ref.channel === 'team') {
        parts.push(`assetManifestId=${ref.assetManifestId ?? '—'}；designSystemVersionId=${ref.designSystemVersionId ?? '—'}`);
        const fileRefs = Array.isArray(ref.resultFileRefs) ? (ref.resultFileRefs as string[]).slice(0, 10) : [];
        if (fileRefs.length) parts.push(`结果附件：${fileRefs.join('、')}`);
      }
      lines.push(parts.join('；'));
    });
  }
  lines.push('（完整输入快照见 dashboard 需求详情轮次时间线）');
  let text = lines.join('\n');
  if (text.length > budget) text = text.slice(0, Math.max(0, budget - TRUNCATION_MARKER.length)) + TRUNCATION_MARKER;
  return text;
}

/** team taskContent 轮次段（§2.6.4：置于 cloudCtx 之后、assetsSection 之前；预算 3500；
 *  REQ-2026-1603 §2.7：继续修改轮预算 5000、修改意见 clip 2000） */
export function buildRoundTaskSection(roundNo: number, s: RoundInputSnapshot): string {
  // REQ-2026-1724（D7）：cm+editorVersion2 预算 6500；legacy cm 5000 / dispatch 3500 逐字不变
  const budget = s.origin === 'continue-modify' ? (s.editorVersion === 2 ? 6500 : 5000) : 3500;
  return buildRoundSection(roundNo, s, budget, 3, 300, 80, 2000);
}
/** solo buildPrompt 轮次段（§2.6.4：置于 cloudCtx 之后、【描述】之前；预算 2500，最近 2 轮 ×200 字；
 *  REQ-2026-1603 §2.7：继续修改轮预算 3000、修改意见 clip 1500） */
export function buildRoundPromptSection(roundNo: number, s: RoundInputSnapshot): string {
  // REQ-2026-1724（D7）：cm+editorVersion2 预算 4000；legacy cm 3000 / dispatch 2500 逐字不变
  const budget = s.origin === 'continue-modify' ? (s.editorVersion === 2 ? 4000 : 3000) : 2500;
  return buildRoundSection(roundNo, s, budget, 2, 200, 80, 1500);
}

/* ---------------- 执行模式切换门禁（§2.11） ---------------- */

/** 模式切换允许窗口：requirementEditLock===null（本地 + review + 无活跃队列条目）且无任何轮次行。
 *  不满足 → E-RND-20（执行模式在下发后不可修改）。PATCH 与 dispatch 双入口共用。
 *  @deprecated REQ-2026-1603（契约①/§3.5）：执行模式预选/切换已退役，调用方全部移除，
 *  E-RND-20 不再有任何触发路径；保留导出仅供存量兼容审计。 */
export async function assertModeSwitchable(
  row: { id: number; source: string; status: string }, queueStatus: string | null,
): Promise<void> {
  if (requirementEditLock(row, queueStatus) !== null) {
    throw new AdapterError('执行模式在下发后不可修改');
  }
  const n = await queryOne<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM requirement_execution_round WHERE requirement_id = $1', [row.id]);
  if (Number(n?.n ?? 0) > 0) throw new AdapterError('执行模式在下发后不可修改');
}

/* ---------------- 续轮（D6；§2.5.1） ---------------- */

export type ContinueRoundResult =
  | { mode: 'team'; round: RoundSummaryBaseDto; taskId: string | null; entry: QueueEntryDto; forwarded: boolean; requirement: RequirementDto }
  | { mode: 'agent'; round: RoundSummaryBaseDto; prepared: PreparedAgentTask; requirement: RequirementDto };

/** 续轮：前置校验（先授权后业务——developer 门禁在路由层）→ 事务仲裁（requirement 行守卫 UPDATE）→
 *  team 走既有入队尾链（复用 round_done 队列行重置 pending）/ solo 走 prepareAgentTask + dispatchSoloPrepared。
 *  通道继承冻结：续轮 channel = 上轮 channel，不支持跨通道续轮。
 *  @deprecated REQ-2026-1603（D4）：存量兼容通道，逐字保留（仅 legacy awaiting 行可触发，无前端入口）；
 *  新语义「继续修改」见 continueModifyRequirement。 */
export async function continueRound(idOrCode: string, body: {
  supplement?: string; scope: RoundScope; authorization: RoundAuthorization; teamId?: string;
}): Promise<ContinueRoundResult> {
  assertNotDraining(); // 优雅停机拒绝新续轮（与 enqueueRequirement 同款前置）
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const requirementId = Number(row.id);
  const projectId = Number(row.project_id);
  if (row.execution_mode !== 'multi') throw new AdapterError('该需求为单轮执行模式，不支持续轮');
  if (['done', 'cancelled'].includes(row.status)) { // REQ-2026-1740：online 并入 done
    throw new AdapterError('需求已终态（已完成/已取消），不能续轮');
  }
  if (!row.awaiting_confirm_since) throw new AdapterError('该需求当前不处于待确认状态，无法续轮');
  const latest = await getLatestRound(requirementId);
  if (latest && (latest.status === 'pending' || latest.status === 'running')) {
    throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮执行中），请等待完成后再发起下一轮`);
  }
  if (!latest || latest.status !== 'completed') {
    // 防御：待确认标记必由某轮成功收敛写入（最新轮应为 completed）
    throw new AdapterError('该需求当前不处于待确认状态，无法续轮');
  }
  const channel = latest.channel;
  const prevRoundNo = Number(latest.round_no);
  const supplement = body.supplement ?? '';
  const decl = { scope: body.scope, authorization: body.authorization, supplement };

  // 通道目标解析：team 缺省沿用上轮团队（队列行 team_id ?? 首团队）；solo 沿用上轮执行 agent（§2.5.2）
  let queueRow: { id: number; team_id: string | null } | undefined;
  let teamRow: { team_id: string; team_name: string; instance: string; region: string; workspace_id: string } | null = null;
  let soloAgent: { agentId: string; instance: string; ws: { region: string; workspace_id: string; team_id: string; instance: string } | null } | null = null;
  if (channel === 'team') {
    queueRow = await queryOne<{ id: number; team_id: string | null }>(
      'SELECT id, team_id FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
    if (!queueRow) throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
    const wantTeamId = body.teamId?.trim() || queueRow.team_id || null;
    teamRow = (wantTeamId
      ? await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
        'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
        [projectId, wantTeamId])
      : await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
        'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId])) ?? null;
    if (wantTeamId && !teamRow) throw new AdapterError('指定团队未导入：请先在「Agent 管理」导入该团队');
    if (!teamRow) throw new AdapterError('请先配置 Agent 团队：本项目尚未导入 Agent 团队，请到「Agent 管理」导入团队后再下发');
  } else {
    const agentId = row.agent_id;
    if (!agentId) throw new AdapterError('无法沿用上轮执行 Agent（缺失或已不在项目已导入团队），请重新下发选择执行成员');
    // 成员资格复验（与 dispatchRequirement 单兵归属查询同式：members @> 存在性）
    const ws = await queryOne<{ region: string; workspace_id: string; team_id: string; instance: string }>(
      'SELECT region, workspace_id, team_id, instance FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id LIMIT 1',
      [projectId, JSON.stringify({ agents: [{ agentId }] })]);
    if (!ws) throw new AdapterError('无法沿用上轮执行 Agent（缺失或已不在项目已导入团队），请重新下发选择执行成员');
    soloAgent = { agentId, instance: row.agent_instance || ws.instance, ws };
  }

  const snapshot = await buildRoundSnapshot(requirementId, decl);
  // 事务仲裁：requirement 行守卫 UPDATE 为仲裁点（与确认完成互斥，行锁天然串行）；
  // uniq_rer_req_round 为第二道兜底；队列复用守卫 0 行 → 整体回滚（轮次行不残留）
  const txResult = await withTx(async tx => {
    const claimSql = channel === 'team'
      ? "UPDATE requirement SET awaiting_confirm_since=NULL, team_task_id=NULL, sent_at=NULL, updated_at=NOW() " +
        "WHERE id=$1 AND execution_mode='multi' AND awaiting_confirm_since IS NOT NULL AND status NOT IN ('done','cancelled') RETURNING id"
      : "UPDATE requirement SET awaiting_confirm_since=NULL, updated_at=NOW() " +
        "WHERE id=$1 AND execution_mode='multi' AND awaiting_confirm_since IS NOT NULL AND status NOT IN ('done','cancelled') RETURNING id";
    const claimed = await tx.queryOne<{ id: number }>(claimSql, [requirementId]);
    if (!claimed) throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
    let round: RoundRow;
    try {
      round = (await tx.queryOne<RoundRow>(
        'INSERT INTO requirement_execution_round (requirement_id, project_id, round_no, channel, scope, "authorization", input_snapshot) ' +
        'VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb) RETURNING *',
        [requirementId, projectId, prevRoundNo + 1, channel, decl.scope,
          JSON.stringify(decl.authorization), JSON.stringify(snapshot)]))!;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
      }
      throw e;
    }
    let entryId: number | null = null;
    if (channel === 'team') {
      // 复用 round_done 队列行（对齐 cancelled 复用先例：追加队尾、attempt+1 保证幂等键前缀必为新键、依赖重新分析）
      const posRow = await tx.queryOne<{ m: number }>(
        'SELECT COALESCE(MAX(position), -1) AS m FROM requirement_queue WHERE project_id = $1', [projectId]);
      const reused = await tx.queryOne<{ id: number }>(
        "UPDATE requirement_queue SET status='pending', position=$2, attempt=attempt+1, " +
        'error=NULL, team_task_id=NULL, team_id=$3, team_name=$4, sent_at=NULL, completed_at=NULL, ' +
        'ac_instance=$5, workspace_id=$6, region=$7, ' +
        "dep_status='analyzing', dep_analyzed_at=NULL, dep_error=NULL, footprint=NULL, " +
        "parse_status='none', parse_error=NULL, digest_version_id=NULL, updated_at=NOW() " +
        "WHERE id=$1 AND status='round_done' RETURNING id",
        [queueRow!.id, Number(posRow!.m) + 1, teamRow!.team_id, teamRow!.team_name,
          teamRow!.instance, teamRow!.workspace_id, teamRow!.region]);
      if (!reused) throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
      entryId = Number(reused.id);
    }
    return { round, entryId };
  });

  const newRoundNo = Number(txResult.round.round_no);
  await addRequirementEvent(requirementId, 'round_continued', null,
    `已发起第 ${newRoundNo} 轮执行（范围：${ROUND_SCOPE_LABEL[decl.scope]}；补充要求：${supplement.trim() ? supplement.trim().slice(0, 200) : '（无）'}）`,
    { roundNo: newRoundNo, prevRoundNo, supplement, scope: decl.scope, authorization: decl.authorization,
      ...(channel === 'team' ? { teamId: teamRow!.team_id } : { agentId: soloAgent!.agentId }) });

  if (channel === 'team') {
    // 既有入队尾链（与 enqueueRequirement/cancelled 复用先例同序；single 代码零搬移）：
    // 绑定清单 → 绑定规范 → 触发解析 → queued 事件 → 依赖分析 → 短等待 → advanceProject
    const entryId = txResult.entryId!;
    await bindQueueManifest(requirementId, entryId);
    await bindQueueDesignSystem(requirementId, entryId);
    const boundRow = await queryOne<{ asset_manifest_id: number | null; design_system_version_id: number | null }>(
      'SELECT asset_manifest_id, design_system_version_id FROM requirement_queue WHERE id = $1', [entryId]);
    const parseHandle = await triggerParseOnEnqueue(
      entryId,
      boundRow?.asset_manifest_id != null ? Number(boundRow.asset_manifest_id) : null,
      boundRow?.design_system_version_id != null ? Number(boundRow.design_system_version_id) : null);
    await addRequirementEvent(requirementId, 'queued', null,
      `需求已加入发送队列（第 ${newRoundNo} 轮续轮），正在分析对前序需求的依赖`, { projectId });
    const analysis = analyzeQueueEntry(entryId);
    const waiters: Array<Promise<void>> = [analysis];
    if (parseHandle) waiters.push(parseHandle.parsing.catch(() => undefined));
    await Promise.race([...waiters, new Promise<void>(r => setTimeout(r, Math.max(ANALYSIS_WAIT_MS, parseHandle ? PARSE_WAIT_MS : 0)))]);
    const adv = await advanceProject(projectId);
    const entry = await findQueueEntry(projectId, entryId);
    if (!entry) throw new AdapterError('队列条目不存在');
    // REQ-2026-1589（设计 §2.4）：与 enqueueRequirement 同构——共享 deriveEnqueueOutcome（条目终态为权威）
    const out = deriveEnqueueOutcome(entry, adv);
    return {
      mode: 'team', round: toSummaryDto(txResult.round), taskId: out.taskId ?? null, entry,
      forwarded: out.forwarded,
      requirement: toDto((await findRequirement(String(requirementId)))!),
    };
  }

  // solo：prepare → dispatchSoloPrepared（语句逐字搬移助手）→ G1 绑定；路由层 void runRequirementTask
  try {
    const prep = await prepareAgentTask({
      agentId: soloAgent!.agentId, instance: soloAgent!.instance, requirementId, projectId,
      prompt: await buildPrompt(toDto((await findRequirement(String(requirementId)))!)),
      workspaceId: soloAgent!.ws?.workspace_id, region: soloAgent!.ws?.region,
    });
    await dispatchSoloPrepared({
      requirementId, projectId, agentId: soloAgent!.agentId, instance: soloAgent!.instance, prep, soloWs: soloAgent!.ws,
    });
    await bindRoundTask(requirementId, String(prep.taskId), null);
    return {
      mode: 'agent', round: toSummaryDto(txResult.round), prepared: prep,
      requirement: toDto((await findRequirement(String(requirementId)))!),
    };
  } catch (e) {
    // prepare/派发失败：G4 收敛轮次 failed + round_failed 事件，422 上抛
    //（需求保持 dev、标记已清——重新下发经 resolveRoundForDispatch 复用该 failed 轮，attempt+1，不增轮号）
    await convergeRoundDispatchFailed(requirementId).catch(() => undefined);
    throw e;
  }
}

/* ---------------- 继续修改（REQ-2026-1603 D1；§2.4/§3.1） ---------------- */

export type ContinueModifyResult =
  | { mode: 'team'; round: RoundSummaryBaseDto; taskId: string | null; entry: QueueEntryDto; forwarded: boolean; requirement: RequirementDto; replayed?: false }
  | { mode: 'agent'; round: RoundSummaryBaseDto; prepared: PreparedAgentTask; requirement: RequirementDto; replayed?: false }
  /** REQ-2026-1724（D3）：clientToken 幂等重放——命中既有轮次直接返回，不新建轮次、不重新派发 */
  | { mode: 'team' | 'agent'; replayed: true; round: RoundSummaryBaseDto; taskId: string | null; entry: QueueEntryDto | null; forwarded: false; requirement: RequirementDto };

/** REQ-2026-1724（D3）：幂等键点查（部分唯一索引 uniq_rer_client_token 保证至多一行） */
async function findRoundByClientToken(requirementId: number, clientToken: string): Promise<RoundRow | undefined> {
  return await queryOne<RoundRow>(
    'SELECT * FROM requirement_execution_round WHERE requirement_id = $1 AND client_token = $2',
    [requirementId, clientToken]);
}

/** REQ-2026-1724（D3）：重放响应组装——既有轮次摘要 + 当前需求 DTO；不产生任何写调用。
 *  team：taskId = 轮次绑定 taskId，entry = 当前队列条目（可能已退出队列 → null）；forwarded 恒 false（本次未转发）。
 *  solo：taskId = 轮次绑定 taskId；不携带 prepared（路由层据 replayed 跳过 runRequirementTask，绝不重新派发）。 */
async function buildReplayResult(round: RoundRow, requirementId: number, projectId: number): Promise<ContinueModifyResult> {
  const requirement = toDto((await findRequirement(String(requirementId)))!);
  if (round.channel === 'team') {
    const qrow = await queryOne<{ id: number; status: string; team_id: string | null }>(
      'SELECT id, status, team_id FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
    const entry = qrow ? await findQueueEntry(projectId, Number(qrow.id)) : null;
    return { replayed: true, mode: 'team', round: toSummaryDto(round), taskId: round.task_id, entry: entry ?? null, forwarded: false, requirement };
  }
  return { replayed: true, mode: 'agent', round: toSummaryDto(round), taskId: round.task_id, entry: null, forwarded: false, requirement };
}

/** REQ-2026-1724（D3）：想法纯文本 → 转义 HTML（opinionHtml 不再内联 MB 级 base64；想法图经 ideaImageIds 单独渲染） */
function escapeIdeaHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>');
}

/** REQ-2026-1732（§3.2）→ REQ-2026-1740 → REQ-2026-1746：继续修改状态拒绝 422 文案——单一模板来源（statusLabelOf 动态标签含 legacy 兜底，禁止硬编码中文）。
 *  E-RND-31 门禁与 draft continue 预检共用；与前端 data.js continueModifyBlockedHint 模板逐字一致。
 *  REQ-2026-1746 后 done 放行不再走本拒绝文案；模板对其余被拒状态逐字不变。
 *  模板实例（cancelled）：「需求当前为「已取消」，已取消的需求不能修改」；done 同模板输出与 reqEditLock done 分支 reason 同源同文（编辑锁保留）。 */
export function continueModifyBlockedDetail(status: string): string {
  const label = statusLabelOf(status); // REQ-2026-1740：legacy online 仍「已上线」动态标签
  return `需求当前为「${label}」，${label}的需求不能修改`;
}

/** 继续修改（REQ-2026-1746：允许集合 ['done']，恢复 done 续轮（1603 原意；1732/1740 判定结构/文案不变）；developer 门禁在路由层，先授权后业务）：
 *  前置校验（§2.4.1 固定顺序）→ 继承链解析（§2.5）→ 基线捕获（D6）→ 快照组装（§2.6）→
 *  事务仲裁（requirement 行锁 + uniq_rer_req_round + 队列复用守卫，恰一方成功，§2.4.2）→
 *  team 走既有入队尾链 / solo 走 prepareAgentTask + dispatchSoloPrepared（零新派发通道，§2.4.3）。
 *  主 status 创建时保持终态不变（D8）：实际派发时由 markRequirementSent/dispatchSoloPrepared 置 sent/dev。
 *  REQ-2026-1724（D3，continue-modify v2 additive）：
 *  - 任一 additive 键（ideaImages/confirmed/assetSetId/bodyImageIds/clientToken）存在 → 快照写 editorVersion:2 + 新键；
 *    全缺省 → 1603 快照格式逐字（旧 FE 兼容）；
 *  - clientToken 幂等：命中既有 (requirement_id, client_token) → 直接返回该轮（replayed:true），不新建轮次；
 *    真并发同 token 由 uniq_rer_client_token 23505 → 回滚后点查重放；顺序重复点击由活跃轮次 422（E-RND-01）拦截；
 *  - 事务内绑定顺序：INSERT 轮次行 → bindRoundBodyImages → bindSetAndPinRoundManifest（有 assetSetId 时）→
 *    team 队列行 asset_manifest_id 置本轮清单；任一绑定预校验失败整体回滚（轮次行不残留）；
 *  - 快照 assetManifestId 在创建事务内固定（清单 INSERT 依赖轮次行 id，绑定后同事务回填 input_snapshot——
 *    属创建原子组成，提交后 input_snapshot 仍永不修改，G1–G6 SET 列集不含它）；
 *  - solo 续轮资料维持团队-only 派发边界（TL 裁定②）：快照记录 assetManifestId 供展示，不派发字节。 */
export async function continueModifyRequirement(idOrCode: string, body: {
  opinion: string; acceptanceSupplement?: string; teamId?: string; agentId?: string;
  /** v2 additive：想法框图片 imageId（正文通道上传，≤4） */
  ideaImages?: number[];
  /** v2 additive：本轮确认版内容（AI 回填后可编辑 / 手工 / 跳过 AI 缺省） */
  confirmed?: { title?: string; descriptionHtml?: string; suggestions?: string; acceptanceHtml?: string; priority?: 'P0' | 'P1' | 'P2' };
  /** v2 additive：本轮设计资料暂存集 id（事务内绑轮 + 固定清单 v1） */
  assetSetId?: number;
  /** v2 additive：confirmed 富文本参考图清单（服务端提取引用为权威并入） */
  bodyImageIds?: number[];
  /** v2 additive：幂等 token（FE 每次打开弹窗生成，网络重试复用） */
  clientToken?: string;
}, operator?: { id: number; username: string; role?: string }): Promise<ContinueModifyResult> {
  assertNotDraining(); // 0. 优雅停机拒绝新继续修改（与 enqueueRequirement/continueRound 同款前置）
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const requirementId = Number(row.id);
  const projectId = Number(row.project_id);
  // 1. 本地性（E-RND-30）
  if (row.source !== 'local') throw new AdapterError('外部需求不支持继续修改');
  // 1.5 REQ-2026-1724（D3）：clientToken 幂等重放——先于状态/活跃轮次门禁（重试到达时本轮可能已派发，
  // 仍应返回既有轮次而非 422）；仅点查既有轮次，零写入
  if (body.clientToken) {
    const existing = await findRoundByClientToken(requirementId, body.clientToken);
    if (existing) return await buildReplayResult(existing, requirementId, projectId);
  }
  // 2. 主 status 终态门禁（E-RND-31；REQ-2026-1746 允许集合 ['done']：done 放行，cancelled/进行中五态/review/legacy online 仍拒绝；
  //    文案单一助手 continueModifyBlockedDetail，与 draft continue 预检同口径；1.5 clientToken 重放先于本门禁，位置不动）
  if (!CONTINUE_MODIFY_ALLOWED_STATUSES.includes(row.status)) {
    throw new AdapterError(continueModifyBlockedDetail(row.status));
  }
  // 2.5 REQ-2026-1733（Q9 已决 C，设计 §11）：流程需求完成后不可继续修改——存在 workflow_instance 行
  //    （活跃/历史均算流程需求）→ 422 引导新建需求；与状态门禁串联（状态门禁在前，各自文案独立：
  //    REQ-2026-1746 后 done 流程需求过状态门禁命中本引导，online 流程需求命中前一门禁 legacy 文案）；普通需求无实例行零变化。
  const wfInstance = await queryOne<{ id: number }>(
    'SELECT id FROM workflow_instance WHERE requirement_id = $1 LIMIT 1', [requirementId]);
  if (wfInstance) {
    throw new AdapterError('流程需求已完成，如需变更请新建需求并重新选择流程下发');
  }
  // 3. 无活跃队列条目（E-RND-32：排队/执行/失败待重试均阻断，与 editLock 在队口径一致）
  const queueRow = await queryOne<{ id: number; status: string; team_id: string | null }>(
    'SELECT id, status, team_id FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  if (queueRow && ACTIVE_QUEUE_STATUSES.includes(queueRow.status)) {
    throw new AdapterError('需求正在队列中（排队/执行/失败待重试），请先完成队列处理后再继续修改');
  }
  // 4. 无活跃轮次（E-RND-01 复用既有文案）
  const latest = await getLatestRound(requirementId);
  if (latest && (latest.status === 'pending' || latest.status === 'running')) {
    throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮执行中），请等待完成后再发起下一轮`);
  }
  // 5. 无 running 单兵任务（防御性，与 dispatch 同款查询；理论被 4 覆盖）
  const running = await queryOne<{ id: number }>(
    'SELECT id FROM agent_task WHERE requirement_id = $1 AND status = $2', [requirementId, 'running']);
  if (running) throw new AdapterError(`该需求已有执行中的任务（#${running.id}），请等待完成后再下发`);
  // 修改意见纯文本非空校验（E-RND-33；htmlToText 剥离 <img>，纯截图意见视为空）
  const opinionText = htmlToText(body.opinion).trim();
  if (!opinionText) throw new AdapterError('修改意见不能为空（请输入文字意见，可附截图）');
  const acceptanceText = htmlToText(body.acceptanceSupplement ?? '').trim();

  // REQ-2026-1724（D3）：v2 判定与确认版组装（任一 additive 键存在 → editorVersion:2；全缺省 → legacy 逐字）
  const v2 = body.ideaImages !== undefined || body.confirmed !== undefined || body.assetSetId !== undefined
    || body.bodyImageIds !== undefined || body.clientToken !== undefined;
  let confirmed: RoundConfirmedContent | null = null;
  let ideaImageIds: number[] = [];
  let bodyImageIds: number[] = [];
  let v2AcceptanceHtml = body.acceptanceSupplement ?? '';
  let v2AcceptanceText = acceptanceText.slice(0, 4000);
  if (v2) {
    if (body.assetSetId !== undefined && !operator) throw new AdapterError('绑定设计资料需要登录用户上下文');
    const idea = opinionText.slice(0, 2000);
    const c = body.confirmed ?? {};
    // 跳过 AI 直接提交缺省：title=原标题、description=想法文本、suggestions=''、acceptance=''（D6 一句话轻量提交）
    const descriptionHtml = c.descriptionHtml ?? escapeIdeaHtml(idea);
    const acceptanceHtml = c.acceptanceHtml ?? body.acceptanceSupplement ?? '';
    // 逻辑参考图走上传通道：拒绝新增超大内联（1721 同口径，创建面无存量豁免）
    assertInlineBodyLimit(descriptionHtml);
    assertInlineBodyLimit(acceptanceHtml);
    confirmed = {
      title: (c.title ?? '').trim() || row.title,
      descriptionHtml,
      descriptionText: htmlToText(descriptionHtml).slice(0, 4000),
      suggestions: (c.suggestions ?? '').slice(0, 4000),
      acceptanceHtml,
      acceptanceText: htmlToText(acceptanceHtml).trim().slice(0, 4000),
      priority: c.priority ?? row.priority,
    };
    ideaImageIds = [...new Set((body.ideaImages ?? []).filter(n => Number.isInteger(n) && n > 0))];
    // 参考图权威 = 服务端从 confirmed 富文本提取，并入客户端清单与想法图（取并集去重）
    bodyImageIds = [...new Set([
      ...(body.bodyImageIds ?? []),
      ...ideaImageIds,
      ...extractBodyImageIds(descriptionHtml, projectId),
      ...extractBodyImageIds(acceptanceHtml, projectId),
    ])].filter(n => Number.isInteger(n) && n > 0);
    v2AcceptanceHtml = acceptanceHtml;
    v2AcceptanceText = confirmed.acceptanceText;
  }

  // 6. 通道与目标解析（§2.5 继承契约）：channel = 最新轮.channel ?? 最近执行通道 ?? 'team'
  let channel: RoundChannel;
  if (latest) {
    channel = latest.channel;
  } else {
    const execRow = await queryOne<{ channel: RoundChannel }>(
      'SELECT channel FROM requirement_execution WHERE requirement_id = $1 ORDER BY id DESC LIMIT 1', [requirementId]);
    channel = execRow?.channel ?? 'team';
  }
  const TEAM_ROW_SQL = 'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team';
  type TeamRow = { team_id: string; team_name: string; instance: string; region: string; workspace_id: string };
  let teamRow: TeamRow | null = null;
  let soloAgent: { agentId: string; instance: string; ws: { region: string; workspace_id: string; team_id: string; instance: string } | null } | null = null;
  if (channel === 'team') {
    const explicit = body.teamId?.trim();
    if (explicit) {
      // 显式更改权威：须已导入，否则 E-RND-06，不回落
      teamRow = await queryOne<TeamRow>(TEAM_ROW_SQL + ' WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
        [projectId, explicit]) ?? null;
      if (!teamRow) throw new AdapterError('指定团队未导入：请先在「Agent 管理」导入该团队');
    } else {
      // 继承链：队列行 team_id → 最近 team 执行行 team_id → 首团队（候选已移除则顺延）
      const candidates: string[] = [];
      if (queueRow?.team_id) candidates.push(queueRow.team_id);
      const execTeam = await queryOne<{ team_id: string | null }>(
        "SELECT team_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND team_id IS NOT NULL ORDER BY id DESC LIMIT 1",
        [requirementId]);
      if (execTeam?.team_id) candidates.push(execTeam.team_id);
      for (const tid of candidates) {
        teamRow = await queryOne<TeamRow>(TEAM_ROW_SQL + ' WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
          [projectId, tid]) ?? null;
        if (teamRow) break;
      }
      if (!teamRow) {
        teamRow = await queryOne<TeamRow>(TEAM_ROW_SQL + ' WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]) ?? null;
      }
    }
    if (!teamRow) throw new AdapterError('请先配置 Agent 团队：本项目尚未导入 Agent 团队，请到「Agent 管理」导入团队后再下发');
  } else {
    // solo：显式 agentId 须为项目已导入团队成员；缺省 = requirement.agent_id + agent_instance（1569 §2.5.2 同口径）
    const explicitAgent = body.agentId?.trim();
    const agentId = explicitAgent || row.agent_id;
    if (!agentId) throw new AdapterError('无法沿用上轮执行 Agent（缺失或已不在项目已导入团队），请重新下发选择执行成员');
    const ws = await queryOne<{ region: string; workspace_id: string; team_id: string; instance: string }>(
      'SELECT region, workspace_id, team_id, instance FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id LIMIT 1',
      [projectId, JSON.stringify({ agents: [{ agentId }] })]);
    if (!ws) throw new AdapterError('无法沿用上轮执行 Agent（缺失或已不在项目已导入团队），请重新下发选择执行成员');
    soloAgent = { agentId, instance: explicitAgent ? ws.instance : (row.agent_instance || ws.instance), ws };
  }

  // 基线捕获（D6：前置校验通过后、事务 INSERT 前一次；best-effort 失败不阻塞下发）
  const baseline = await resolveRepoBaselines(projectId).catch(() => ({
    repos: [] as BaselineRef[], note: '基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准',
  }));
  // 快照组装（§2.6：supplement 复用既有语义 = 修改意见纯文本摘录；additive 键仅继续修改轮写入）。
  // REQ-2026-1724（D3）兼容映射：v2 时 opinionHtml = 想法转义纯文本 HTML（不再内联 base64），
  // acceptanceSupplement/Html = confirmed.acceptanceText/Html；legacy 路径逐字不变。
  const snapshotExtra: RoundOriginExtra = {
    origin: 'continue-modify',
    resumeFrom: row.status as 'done', // REQ-2026-1740：online 并入 done
    opinionHtml: v2 ? escapeIdeaHtml(opinionText.slice(0, 2000)) : body.opinion,
    acceptanceSupplement: v2 ? v2AcceptanceText : acceptanceText.slice(0, 4000),
    acceptanceSupplementHtml: v2 ? v2AcceptanceHtml : (body.acceptanceSupplement ?? ''),
    baseline: { capturedAt: new Date().toISOString(), repos: baseline.repos, note: baseline.note },
  };
  if (v2 && confirmed) {
    snapshotExtra.editorVersion = 2;
    snapshotExtra.idea = opinionText.slice(0, 2000);
    snapshotExtra.ideaImageIds = ideaImageIds;
    snapshotExtra.confirmed = confirmed;
    snapshotExtra.bodyImageIds = bodyImageIds;
    snapshotExtra.assetManifestId = null;   // 事务内绑定后回填（创建原子组成）
  }
  const snapshot = await buildRoundSnapshot(requirementId, {
    supplement: opinionText.slice(0, 4000), scope: 'implement', authorization: { write: false, deploy: false },
  }, snapshotExtra);

  // 事务仲裁（§2.4.2）：①requirement 行锁串行化 → ②INSERT round_no=MAX+1（唯一键兜底）→
  // ③team 队列行复用守卫/新建（0 行/23505 → 整体回滚，轮次行不残留）；④solo 无队列写入。
  // REQ-2026-1724（D3）：⑤bindRoundBodyImages → ⑥bindSetAndPinRoundManifest → ⑦队列绑本轮清单（同事务原子）。
  const prevRoundNo = latest ? Number(latest.round_no) : null;
  let txResult: { round: RoundRow; entryId: number | null; roundManifestId: number | null };
  try {
    txResult = await withTx(async tx => {
      // BUG-1603-01 修复（对齐 legacy continueRound 先例）：team 通道仲裁 UPDATE 追加清需求级
      // team_task_id/sent_at——否则 sendRequirementToTeam 的防重早退（requirement-team-service
      // `if (req.teamTaskId) return …`）会被旧已完成任务指针短路，新轮次永不真正派发（轮次滞留
      // pending、队列基于旧任务假收敛、需求卡死）。solo 通道不走 sendRequirementToTeam，无需清；
      // 仲裁 WHERE 守卫（source/status）与初始下发防重入语义逐字不变。
      const claimSql = channel === 'team'
        ? "UPDATE requirement SET team_task_id=NULL, sent_at=NULL, updated_at=NOW() WHERE id=$1 AND source='local' AND status = 'done' RETURNING id"
        : "UPDATE requirement SET updated_at=NOW() WHERE id=$1 AND source='local' AND status = 'done' RETURNING id";
      const claimed = await tx.queryOne<{ id: number }>(claimSql, [requirementId]);
      if (!claimed) throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
      let round: RoundRow;
      try {
        round = (await tx.queryOne<RoundRow>(
          'INSERT INTO requirement_execution_round (requirement_id, project_id, round_no, channel, scope, "authorization", input_snapshot, client_token) ' +
          'VALUES ($1,$2,COALESCE((SELECT MAX(round_no) FROM requirement_execution_round WHERE requirement_id = $1),0)+1,$3,$4,$5::jsonb,$6::jsonb,$7) RETURNING *',
          [requirementId, projectId, channel, 'implement', JSON.stringify({ write: false, deploy: false }), JSON.stringify(snapshot), body.clientToken ?? null]))!;
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          // REQ-2026-1724（D3）：携带 clientToken 时原样上抛——外层按 uniq_rer_client_token 命中做幂等重放；
          // 无 token（legacy）维持既有冲突文案
          if (body.clientToken) throw e;
          throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
        }
        throw e;
      }
      const roundId = Number(round.id);
      // REQ-2026-1724（D3）：正文图按轮绑定（想法图 + confirmed 参考图；只绑本项目未绑定暂存行，幂等）
      if (v2 && bodyImageIds.length) {
        await bindRoundBodyImages(tx, requirementId, roundId, projectId, bodyImageIds);
      }
      // REQ-2026-1724（D3）：设计资料绑轮 + 固定清单 v1（预校验失败整体回滚，轮次行不残留）
      let roundManifestId: number | null = null;
      if (body.assetSetId !== undefined) {
        const pin = await bindSetAndPinRoundManifest(tx, body.assetSetId, roundId, requirementId, projectId, operator!);
        roundManifestId = pin.manifestId;
        // 快照 assetManifestId 创建事务内回填（清单 INSERT 依赖轮次行 id；提交后快照永不修改）
        snapshot.assetManifestId = pin.manifestId;
        round = (await tx.queryOne<RoundRow>(
          'UPDATE requirement_execution_round SET input_snapshot = $2::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *',
          [roundId, JSON.stringify(snapshot)]))!;
      }
      let entryId: number | null = null;
      if (channel === 'team') {
        const posRow = await tx.queryOne<{ m: number }>(
          'SELECT COALESCE(MAX(position), -1) AS m FROM requirement_queue WHERE project_id = $1', [projectId]);
        if (queueRow) {
          // 复用终态队列行（对齐 cancelled 复用先例：追加队尾、attempt+1 保证幂等键前缀必为新键、依赖重新分析）
          const reused = await tx.queryOne<{ id: number }>(
            "UPDATE requirement_queue SET status='pending', position=$2, attempt=attempt+1, " +
            'error=NULL, team_task_id=NULL, team_id=$3, team_name=$4, sent_at=NULL, completed_at=NULL, ' +
            'ac_instance=$5, workspace_id=$6, region=$7, ' +
            "dep_status='analyzing', dep_analyzed_at=NULL, dep_error=NULL, footprint=NULL, " +
            "parse_status='none', parse_error=NULL, digest_version_id=NULL, updated_at=NOW() " +
            "WHERE id=$1 AND status IN ('completed','cancelled','round_done') RETURNING id",
            [queueRow.id, Number(posRow!.m) + 1, teamRow!.team_id, teamRow!.team_name,
              teamRow!.instance, teamRow!.workspace_id, teamRow!.region]);
          if (!reused) throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
          entryId = Number(reused.id);
        } else {
          // 无队列行 → INSERT（对齐 enqueueRequirement 语句形态；uniq_rq_req 23505 → E-RND-07）
          try {
            const ins = await tx.queryOne<{ id: number }>(
              'INSERT INTO requirement_queue (project_id, requirement_id, position, dep_status, team_id, team_name, ac_instance, workspace_id, region) ' +
              'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id',
              [projectId, requirementId, Number(posRow!.m) + 1, 'analyzing',
                teamRow!.team_id, teamRow!.team_name, teamRow!.instance, teamRow!.workspace_id, teamRow!.region]);
            entryId = Number(ins!.id);
          } catch (e) {
            if ((e as { code?: string }).code === '23505') {
              if (body.clientToken) throw e;
              throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
            }
            throw e;
          }
        }
        // REQ-2026-1724（D3）：本轮自带资料 → 队列绑本轮清单（覆盖）；无自带资料沿用既有 bindQueueManifest 继承
        if (roundManifestId != null) {
          await tx.exec(
            'UPDATE requirement_queue SET asset_manifest_id = $2, updated_at = NOW() WHERE id = $1',
            [entryId, roundManifestId]);
        }
      }
      return { round, entryId, roundManifestId };
    });
  } catch (e) {
    // REQ-2026-1724（D3）：真并发同 clientToken——uniq_rer_client_token 23505 回滚后点查既有轮次 → 幂等重放；
    // 未命中 token（uniq_rer_req_round / uniq_rq_req 竞争）→ 既有冲突文案
    if ((e as { code?: string }).code === '23505' && body.clientToken) {
      const existing = await findRoundByClientToken(requirementId, body.clientToken);
      if (existing) return await buildReplayResult(existing, requirementId, projectId);
      throw new AdapterError('并发操作冲突（另一续轮/确认已生效），请刷新后重试');
    }
    throw e;
  }

  const newRoundNo = Number(txResult.round.round_no);
  // round_continued 事件（§3.6 冻结 payload 键；operator 仅会话上下文，不入 payload）
  void operator;
  await addRequirementEvent(requirementId, 'round_continued', null,
    `已发起第 ${newRoundNo} 轮「继续修改」（修改意见：${opinionText.slice(0, 200)}）`,
    { roundNo: newRoundNo, prevRoundNo, origin: 'continue-modify',
      opinion: opinionText.slice(0, 200), acceptanceSupplement: (v2 ? v2AcceptanceText : acceptanceText).slice(0, 200),
      resumeFrom: row.status,
      baseline: { repos: baseline.repos.map(r => ({ name: r.name, branch: r.branch, commitSha: r.commitSha, source: r.source })) },
      ...(channel === 'team' ? { teamId: teamRow!.team_id } : { agentId: soloAgent!.agentId }),
      scope: 'implement', authorization: { write: false, deploy: false } });

  if (channel === 'team') {
    // 既有入队尾链（与 continueRound/enqueueRequirement 同序；派发仍走 dispatchEntry → sendRequirementToTeam
    // → markRequirementSent：依赖检查/额度/暂停闸门/claimHead/优雅停机天然生效，主 status 派发时置 sent）
    const entryId = txResult.entryId!;
    // REQ-2026-1724（D3）：本轮自带资料已在事务内绑本轮清单——跳过需求级继承绑定（防覆盖）；
    // 无自带资料沿用既有 bindQueueManifest（继承需求级最新清单，1603 现状不变）
    if (txResult.roundManifestId == null) {
      await bindQueueManifest(requirementId, entryId);
    }
    await bindQueueDesignSystem(requirementId, entryId);
    const boundRow = await queryOne<{ asset_manifest_id: number | null; design_system_version_id: number | null }>(
      'SELECT asset_manifest_id, design_system_version_id FROM requirement_queue WHERE id = $1', [entryId]);
    const parseHandle = await triggerParseOnEnqueue(
      entryId,
      boundRow?.asset_manifest_id != null ? Number(boundRow.asset_manifest_id) : null,
      boundRow?.design_system_version_id != null ? Number(boundRow.design_system_version_id) : null);
    await addRequirementEvent(requirementId, 'queued', null,
      `需求已加入发送队列（第 ${newRoundNo} 轮继续修改），正在分析对前序需求的依赖`, { projectId });
    const analysis = analyzeQueueEntry(entryId);
    const waiters: Array<Promise<void>> = [analysis];
    if (parseHandle) waiters.push(parseHandle.parsing.catch(() => undefined));
    await Promise.race([...waiters, new Promise<void>(r => setTimeout(r, Math.max(ANALYSIS_WAIT_MS, parseHandle ? PARSE_WAIT_MS : 0)))]);
    const adv = await advanceProject(projectId);
    const entry = await findQueueEntry(projectId, entryId);
    if (!entry) throw new AdapterError('队列条目不存在');
    // REQ-2026-1589：条目终态为权威（与 enqueueRequirement/continueRound 共享 deriveEnqueueOutcome）
    const out = deriveEnqueueOutcome(entry, adv);
    return {
      mode: 'team', round: toSummaryDto(txResult.round), taskId: out.taskId ?? null, entry,
      forwarded: out.forwarded,
      requirement: toDto((await findRequirement(String(requirementId)))!),
    };
  }

  // solo：prepare → dispatchSoloPrepared（置 dev）→ G1 绑定；路由层 void runRequirementTask。
  // REQ-2026-1724（TL 裁定②）：solo 不派发资料字节（1512 团队-only 边界不变），快照 assetManifestId 仅记录供展示。
  try {
    const prep = await prepareAgentTask({
      agentId: soloAgent!.agentId, instance: soloAgent!.instance, requirementId, projectId,
      prompt: await buildPrompt(toDto((await findRequirement(String(requirementId)))!)),
      workspaceId: soloAgent!.ws?.workspace_id, region: soloAgent!.ws?.region,
    });
    await dispatchSoloPrepared({
      requirementId, projectId, agentId: soloAgent!.agentId, instance: soloAgent!.instance, prep, soloWs: soloAgent!.ws,
    });
    await bindRoundTask(requirementId, String(prep.taskId), null);
    return {
      mode: 'agent', round: toSummaryDto(txResult.round), prepared: prep,
      requirement: toDto((await findRequirement(String(requirementId)))!),
    };
  } catch (e) {
    // prepare/派发失败：G4 收敛轮次 failed + round_failed 事件，422 原样上抛（§2.4.3 失败轮复用边界定案：
    // 需求未置 dev 则保持终态，再次继续修改创建新轮；已置 dev 经既有下发复用 failed 轮 attempt+1）
    await convergeRoundDispatchFailed(requirementId).catch(() => undefined);
    throw e;
  }
}

/* ---------------- 确认完成（D5；§2.5.3） ---------------- */

/** 确认需求完成：唯一终态副作用触发点（AC-07）。
 *  经 transitionRequirement multi 分支守卫 UPDATE 置 done（与续轮行级互斥）；
 *  队列条目 round_done→completed（team）+ 代码索引刷新 + 自动复盘（仅 team）+ 下游补位派发。
 *  solo 确认跳过自动复盘（startReview 前置校验 team_task_id 必失败，与单兵现状无自动复盘对齐）。
 *  @deprecated REQ-2026-1603（D4）：存量兼容通道，逐字保留（仅 legacy awaiting 行可触发，无前端入口）。 */
export async function confirmRequirementDone(
  idOrCode: string, note: string | undefined, operator: { id: number; username: string },
): Promise<RequirementDto> {
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const requirementId = Number(row.id);
  const projectId = Number(row.project_id);
  if (row.execution_mode !== 'multi') throw new AdapterError('该需求为单轮执行模式，无需确认完成');
  if (!row.awaiting_confirm_since) throw new AdapterError('该需求当前不处于待确认状态，无法确认完成');
  const latest = await getLatestRound(requirementId);
  if (latest && (latest.status === 'pending' || latest.status === 'running')) {
    throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮执行中），请等待完成后再确认`);
  }
  if (!['sent', 'designing', 'dev', 'test', 'deploy'].includes(row.status)) {
    throw new AdapterError(`需求当前为「${STATUS_LABEL[row.status] || row.status}」，不允许确认完成`);
  }
  // ① 闸口复用 transitionRequirement multi 分支（守卫 UPDATE 仲裁；0 行 → E-RND-14）
  const requirement = await transitionRequirement(idOrCode, 'done', note, { multiConfirm: true });
  // ② requirement_confirmed 事件（D3：确认决策内容写 payload；status_changed 由 transition 同款模板写入）
  const completedRoundNo = latest && latest.status === 'completed' ? Number(latest.round_no) : null;
  await addRequirementEvent(requirementId, 'requirement_confirmed', 'done',
    `用户 ${operator.username} 确认需求完成${completedRoundNo != null ? `（第 ${completedRoundNo} 轮后）` : ''}`,
    { roundNo: completedRoundNo, decision: note?.trim() || '确认需求完成', operator });
  // ③ 队列条目收敛（team；solo/无条目 0 行跳过；best-effort 留痕日志——残留修复 SQL 见设计 §2.5.3）
  if (latest?.channel === 'team') {
    // REQ-2026-1764（设计 D4.12）：完成收敛审计归属确认用户（operator 必选参既有链路逐字不动）
    await confirmQueueCompletion(requirementId, { kind: 'user', id: operator.id, username: operator.username }).catch(e => {
      console.error(`[round-confirm] 队列条目收敛失败（requirementId=${requirementId}）：${(e as Error).message.slice(0, 200)}`);
    });
  }
  // ④ 代码索引刷新（终态副作用，仅最终确认触发）
  scheduleCompletionRefresh(projectId);
  // ⑤ 自动复盘（仅 team：读收敛后队列行；solo 无团队任务跳过，不写 auto_review_failed 事件）
  if (latest?.channel === 'team') {
    const qrow = await queryOne<{ id: number; project_id: number; requirement_id: number; team_task_id: string | null }>(
      'SELECT id, project_id, requirement_id, team_task_id FROM requirement_queue WHERE requirement_id = $1',
      [requirementId]);
    if (qrow) void maybeAutoReview(qrow).catch(() => undefined);
  }
  // ⑥ 依赖就绪下游补位派发（confirm 为收敛操作不受 drain/暂停约束，其新派发受既有闸门拒绝）
  void advanceProject(projectId).catch(() => undefined);
  // ⑦ 项目上下文包 P3（设计 §4.2）：multi 人工确认完成 → 交付知识台账（幂等；失败不影响确认）。
  // outcome 优先轮次 result_summary，缺省确认备注；files = 队列条目 footprint top5
  void (async () => {
    const qrow = await queryOne<{ footprint: { files?: Array<{ path: string; score: number }> } | null }>(
      'SELECT footprint FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
    await appendDeliveryKnowledgeFromEntry(
      { project_id: projectId, requirement_id: requirementId, footprint: qrow?.footprint ?? null },
      undefined, String(latest?.result_summary ?? note ?? ''));
  })().catch(() => undefined);
  return requirement;
}