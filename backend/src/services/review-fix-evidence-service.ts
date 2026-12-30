import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { loadWindowDataset } from './delivery-insight/store';
import { computeTabValues } from './delivery-insight/delivery-service';
import type { CompletedReqRow, RequirementFacts } from './delivery-insight/rows';
import { TEAM_EFFICIENCY_DEFAULT_DAYS } from './team-efficiency/contract';
import { DAY_MS } from './delivery-insight/metrics';

/**
 * REQ-2026-1777（产线观测 E08）：评审-修复证据链——意见↔缺陷↔提交↔复验关联存储与聚合查询（additive 独立服务）。
 * 设计契约 = docs/design/2026-12-28-req-2026-1777-e08-review-fix-evidence.md。
 *
 * 记录面（幂等）：
 * - 意见按 (project_id, source, source_key) 幂等：同键重放逐字返回已存行（零写入）；
 * - 缺陷按 (project_id, defect_key) 去重：同一缺陷多人报告只计一次，首报人/首报时刻/首报需求归属恒不覆盖；
 *   报告按 (defect_id, source_key) 幂等追加（seq 递增），首报 seq=1 与后续验证记录均可查看（AC1）；
 * - 修复关联按 (defect_id, fix_seq) UPSERT（COALESCE 合并：省略字段保留已存值），返修新一轮 fix_seq 递增。
 *
 * 读面（只读聚合，请求路径零上游实时调用）：
 * - 已验证修复 = 修复提交 commit_sha 非空 + 复验证据 reverify_ref 非空且 reverify_verdict='pass'（AC2）；
 *   缺提交或缺复验（含 fail/blocked/unknown）一律不计已验证；
 * - requirement_id NULL = 无法关联 → 显式「未知」（association=unknown）单列，不计入任何通过率分母（AC3）；
 * - 零发现 → zeroFindings + 冻结注记，任何路径不输出「角色无价值」类结论（AC3）；
 * - 按需求类型（requirement.source，E06 同口径）产出评审投入/独立发现/采纳修复/返修次数/首次通过；
 *   首次通过逐字复用 E04 口径（loadWindowDataset + computeRequirementFacts + computeTabValues.once）（AC4）；
 * - 缺失 null 不造数、未知不记 0；比率 0..1；分母 0 → null。
 *
 * 项目隔离（AC5）：全部查询 project_id 边界；批量 ANY 键集来自项目过滤后的样本 id（delivery-insight 同范式）；
 * 跨项目缺陷直链查无 → undefined → 路由 404（不泄露存在性）。本服务不消费任何凭证列。
 * 共享枢纽零改动：既有观测/证据/轮次服务内部不触碰。
 */

/* ---------------- 常量（口径注记冻结文案，前端 tooltip/披露同源） ---------------- */

/** 未知桶键（无法关联需求；单列对账，不与已知类型合并） */
export const UNKNOWN_REQ_TYPE = 'unknown';
const UNKNOWN_LABEL = '未知';

/** 复验结论值域（与 round-evidence TestVerdict 同词表） */
export type ReverifyVerdict = 'pass' | 'fail' | 'blocked' | 'unknown';
/** 修复轮状态（读侧派生，不落状态列） */
export type FixState = 'pending' | 'fixing' | 'rework' | 'verified';
/** 缺陷状态 = 最新一轮修复状态；无修复 → open */
export type DefectState = 'open' | FixState;

export const REVIEW_FIX_NOTES: string[] = [
  '需求类型口径 = requirement.source 列（local/yunxiao/jira 等来源类型；基线无独立类型列，与 E06 批次对比同口径）',
  '评审投入 = 窗口内评审意见条数与覆盖需求数（意见按 source+sourceKey 幂等去重）',
  '独立发现 = 去重后缺陷数：同一缺陷多人报告只计一次并保留首报；报告总数与多人报告缺陷数单列披露',
  '采纳修复 = 已关联修复提交的缺陷数；返修次数 = 同一缺陷首次修复之后的追加修复轮数（fix_seq>1），报告条数不影响返修计数',
  '已验证修复 = 同时具备修复提交与复验证据且复验结论 pass；缺提交或缺复验不计为已验证',
  '首次通过口径与 E04 首次通过率一致（delivery-insight computeTabValues.once，REQ-2026-1773）：首轮首次执行 outcome=success 的完成需求占比；完成需求集 = completed_at 半开窗 + status done（SQL_COMPLETED）',
  '无法关联需求的数据显式标「未知」单列，不计入任何通过率分母；缺失数据显示 null（前端「—」），不造数、未知不记 0',
  '缺陷样本按首报时刻入窗，其全部修复/复验记录（含跨窗口修复）归属该缺陷（E04「含全部尝试/轮次」同范式）',
];

/** 零发现冻结注记（AC3：零发现不得解释为角色无价值） */
export const ZERO_FINDINGS_NOTE =
  '零发现仅表示窗口内未记录缺陷，不构成对角色价值的否定；评审投入、确认通过与风险排除同样是评审产出';

/** 缺提交/缺复验提示（用户可见） */
export const DETAIL_MISSING_COMMIT = '缺少修复提交证据：不计为已验证';
export const DETAIL_MISSING_REVERIFY = '缺少复验证据：不计为已验证';
export const DETAIL_REVERIFY_NOT_PASS = '复验结论非 pass：不计为已验证';

const SHA_PATTERN = /^[0-9a-fA-F]{7,64}$/;
const MAX_CONCURRENT_RETRY = 3;

/* ---------------- 行类型（与 init.sql E08 段一一对应） ---------------- */

export interface OpinionRow {
  id: string | number;
  project_id: number;
  requirement_id: string | number | null;
  source: string;
  source_key: string;
  repo_id: number | null;
  mr_local_id: number | null;
  opinion: string;
  comment: string;
  reviewer_role: string | null;
  reviewer_id: string | null;
  reviewer_name: string | null;
  opinion_at: string | Date;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface DefectRow {
  id: string | number;
  project_id: number;
  requirement_id: string | number | null;
  defect_key: string;
  title: string;
  detail: string;
  severity: string | null;
  first_reporter_role: string | null;
  first_reporter_id: string | null;
  first_reporter_name: string | null;
  first_reported_at: string | Date;
  report_count: number;
  created_at: string | Date;
  updated_at: string | Date;
}

export interface ReportRow {
  id: string | number;
  defect_id: string | number;
  project_id: number;
  seq: number;
  kind: string;
  opinion_id: string | number | null;
  reporter_role: string | null;
  reporter_id: string | null;
  reporter_name: string | null;
  note: string;
  source_key: string;
  reported_at: string | Date;
  created_at: string | Date;
}

export interface FixRow {
  id: string | number;
  project_id: number;
  defect_id: string | number;
  fix_seq: number;
  opinion_id: string | number | null;
  commit_sha: string | null;
  repo_id: number | null;
  mr_local_id: number | null;
  commit_ref: string | null;
  commit_at: string | Date | null;
  reverify_kind: string | null;
  reverify_ref: string | null;
  reverify_verdict: string | null;
  reverify_at: string | Date | null;
  reverify_commit_sha: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** 需求信息投影（类型口径 = source 列） */
export interface ReqInfo { id: number; code: string; source: string }

/* ---------------- DTO ---------------- */

export interface CommitEvidence {
  commitSha: string;
  repoId: number | null;
  mrLocalId: number | null;
  ref: string | null;
  at: string | null;
}

export interface ReverifyEvidence {
  kind: string | null;
  ref: string;
  verdict: ReverifyVerdict;
  at: string | null;
  commitSha: string | null;
}

export interface OpinionEvidence {
  opinionId: number;
  opinion: string;
  comment: string;
  source: string;
  repoId: number | null;
  mrLocalId: number | null;
  reviewerRole: string | null;
  reviewerId: string | null;
  reviewerName: string | null;
  at: string;
}

export interface FixDto {
  fixSeq: number;
  opinionId: number | null;
  commit: CommitEvidence | null;
  reverify: ReverifyEvidence | null;
  state: FixState;
  verified: boolean;
  missing: string[];
}

export interface ReportDto {
  seq: number;
  kind: string;
  reporterRole: string | null;
  reporterId: string | null;
  reporterName: string | null;
  reportedAt: string;
  opinionId: number | null;
  note: string;
}

export interface DefectDto {
  defectId: number;
  defectKey: string;
  title: string;
  detail: string;
  severity: string | null;
  requirementId: number | null;
  requirementCode: string | null;
  /** 需求类型（requirement.source，E06 同口径）；无法关联 → null（candidate 集成 additive） */
  reqType: string | null;
  association: 'linked' | 'unknown';
  state: DefectState;
  verified: boolean;
  firstReport: ReportDto | null;
  reportCount: number;
  reports: ReportDto[];
  fixes: FixDto[];
  /** 该缺陷返修次数（fix_seq>1 轮数；candidate 集成 additive） */
  reworkCount: number;
  /** 三项证据内联（最新一轮修复；opinion 回落首报；candidate 集成 additive，列表抽屉免 N+1） */
  evidence: {
    opinion: OpinionEvidence | null;
    commit: CommitEvidence | null;
    reverify: ReverifyEvidence | null;
  };
  missing: string[];
}

export interface DefectDetailDto {
  defect: DefectDto;
  /** AC2 三项证据槽位：任一 null → 前端显式「未知」 */
  evidence: {
    opinion: OpinionEvidence | null;
    commit: CommitEvidence | null;
    reverify: ReverifyEvidence | null;
  };
  verified: boolean;
  missing: string[];
}

export interface TypeStats {
  reqType: string;
  review: { opinionCount: number; reviewedRequirementCount: number };
  findings: { independentCount: number; reportCount: number; multiReportCount: number };
  fixes: {
    adoptedCount: number; verifiedCount: number; reworkCount: number;
    adoptedRate: number | null; verifiedRate: number | null;
  };
  firstPass: { value: number | null; sample: number; numerator: number };
}

export interface UnknownStats {
  opinionCount: number; defectCount: number; reportCount: number;
  adoptedCount: number; verifiedCount: number; reworkCount: number;
}

export interface ReviewFixStatsDto {
  ok: true;
  projectId: number;
  since: string;
  until: string;
  generatedAt: string;
  types: TypeStats[];
  unknown: UnknownStats;
  totals: {
    opinionCount: number; independentCount: number; reportCount: number;
    adoptedCount: number; verifiedCount: number; reworkCount: number;
    completedSample: number;
    firstPass: { value: number | null; sample: number; numerator: number };
  };
  zeroFindings: boolean;
  notes: string[];
}

/* ---------------- 通用助手 ---------------- */

const iso = (v: string | Date | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());
const numOrNull = (v: string | number | null | undefined): number | null => {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const isUniqueViolation = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: string }).code === '23505';

/** 缺省窗口归一（E04 同档近 30 天；先归一再校验，路由层 zod 复用） */
export function normalizeReviewFixWindow(q: { since?: string; until?: string }, now: Date): { since: Date; until: Date } {
  const until = q.until ? new Date(q.until) : now;
  const since = q.since ? new Date(q.since) : new Date(until.getTime() - TEAM_EFFICIENCY_DEFAULT_DAYS * DAY_MS);
  return { since, until };
}

/* ---------------- 纯函数：判定口径（§3 冻结） ---------------- */

/** 单轮修复证据投影：commit 槽位 = commit_sha 非空；reverify 槽位 = reverify_ref 非空（verdict 缺失视 unknown） */
export function fixEvidenceOf(fix: FixRow): { commit: CommitEvidence | null; reverify: ReverifyEvidence | null } {
  const commit: CommitEvidence | null = fix.commit_sha
    ? {
      commitSha: fix.commit_sha,
      repoId: fix.repo_id == null ? null : Number(fix.repo_id),
      mrLocalId: fix.mr_local_id == null ? null : Number(fix.mr_local_id),
      ref: fix.commit_ref,
      at: iso(fix.commit_at),
    }
    : null;
  const reverify: ReverifyEvidence | null = fix.reverify_ref
    ? {
      kind: fix.reverify_kind,
      ref: fix.reverify_ref,
      verdict: (fix.reverify_verdict as ReverifyVerdict | null) ?? 'unknown',
      at: iso(fix.reverify_at),
      commitSha: fix.reverify_commit_sha,
    }
    : null;
  return { commit, reverify };
}

/** 已验证判定（AC2）：修复提交 + 复验证据（pass）同时具备；缺一不计已验证。
 *  missing = 缺失证据清单（commit/reverify）；复验存在但非 pass 不计 missing（证据在、结论未过）。 */
export function fixVerdictOf(fix: FixRow): { state: FixState; verified: boolean; missing: string[] } {
  const { commit, reverify } = fixEvidenceOf(fix);
  const missing: string[] = [];
  if (!commit) missing.push('commit');
  if (!reverify) missing.push('reverify');
  const verified = commit != null && reverify != null && reverify.verdict === 'pass';
  let state: FixState;
  if (verified) state = 'verified';
  else if (reverify && reverify.verdict === 'fail') state = 'rework';
  else if (commit) state = 'fixing';
  else state = 'pending';
  return { state, verified, missing };
}

/** 缺陷状态 = 最新一轮修复（max fix_seq）状态；无修复 → open（不造数） */
export function defectVerdictOf(fixes: FixRow[]): { state: DefectState; verified: boolean; missing: string[]; latest: FixRow | null } {
  if (!fixes.length) return { state: 'open', verified: false, missing: [], latest: null };
  const latest = fixes.reduce((a, b) => (Number(b.fix_seq) > Number(a.fix_seq) ? b : a));
  const v = fixVerdictOf(latest);
  return { state: v.state, verified: v.verified, missing: v.missing, latest };
}

/** 返修次数（AC1 去重）：同一缺陷首次修复之后的追加修复轮数 = fix_seq>1 的关联行数；报告条数不参与 */
export function reworkCountOf(fixes: FixRow[]): number {
  return fixes.filter(f => Number(f.fix_seq) > 1).length;
}

/** 采纳修复：任一轮具备修复提交 */
export function isAdopted(fixes: FixRow[]): boolean {
  return fixes.some(f => !!f.commit_sha);
}

/* ---------------- 纯函数：按需求类型聚合（AC4；合成数据集可测） ---------------- */

export interface ReviewFixStatsInput {
  projectId: number;
  since: Date;
  until: Date;
  now: Date;
  /** 窗口内意见（project_id 已过滤，opinion_at ∈ [since,until)） */
  opinions: OpinionRow[];
  /** 窗口内缺陷（首报时刻入窗；一缺陷一行天然去重） */
  defects: DefectRow[];
  /** 样本缺陷的全部报告行（含首报与后续验证记录） */
  reports: ReportRow[];
  /** 样本缺陷的全部修复关联行（含跨窗口修复） */
  fixes: FixRow[];
  /** 样本引用的需求信息（项目过滤后批量查询；缺失 → 未知，不造数） */
  reqInfo: Map<number, ReqInfo>;
  /** E04 完成需求样本（SQL_COMPLETED 半开窗 + status done） */
  completed: CompletedReqRow[];
  /** computeRequirementFacts 派生事实（与 completed 对齐） */
  facts: RequirementFacts[];
  /** 完成需求类型投影（requirement.source） */
  completedSource: Map<number, string>;
}

const rate = (numerator: number, denominator: number): number | null =>
  denominator > 0 ? numerator / denominator : null;

/** 按需求类型聚合：类型行相加 = totals；未知单列不入合计、不入任何比率分母。
 *  firstPass 逐字消费 computeTabValues.once（E04 单一事实源，口径零漂移）。 */
export function buildReviewFixStats(input: ReviewFixStatsInput): ReviewFixStatsDto {
  const { opinions, defects, reports, fixes, reqInfo, completed, facts, completedSource } = input;

  const reportsByDefect = new Map<number, ReportRow[]>();
  for (const r of reports) {
    const k = Number(r.defect_id);
    const list = reportsByDefect.get(k) ?? [];
    list.push(r);
    reportsByDefect.set(k, list);
  }
  const fixesByDefect = new Map<number, FixRow[]>();
  for (const f of fixes) {
    const k = Number(f.defect_id);
    const list = fixesByDefect.get(k) ?? [];
    list.push(f);
    fixesByDefect.set(k, list);
  }

  /** 需求归属：requirement_id 非空且项目内可解析 → source；否则未知桶（不造数） */
  const typeOf = (requirementId: string | number | null): string => {
    if (requirementId == null) return UNKNOWN_REQ_TYPE;
    const info = reqInfo.get(Number(requirementId));
    return info ? info.source : UNKNOWN_REQ_TYPE;
  };

  // 意见按类型分组
  const opinionsByType = new Map<string, OpinionRow[]>();
  for (const o of opinions) {
    const t = typeOf(o.requirement_id);
    const list = opinionsByType.get(t) ?? [];
    list.push(o);
    opinionsByType.set(t, list);
  }
  // 缺陷按类型分组
  const defectsByType = new Map<string, DefectRow[]>();
  for (const d of defects) {
    const t = typeOf(d.requirement_id);
    const list = defectsByType.get(t) ?? [];
    list.push(d);
    defectsByType.set(t, list);
  }
  // 完成需求按类型分组（firstPass 样本）
  const factsByType = new Map<string, RequirementFacts[]>();
  completed.forEach((req, i) => {
    const t = completedSource.get(Number(req.id)) ?? UNKNOWN_REQ_TYPE;
    const list = factsByType.get(t) ?? [];
    if (facts[i]) list.push(facts[i]);
    factsByType.set(t, list);
  });

  const typeKeys = [...new Set([
    ...opinionsByType.keys(), ...defectsByType.keys(), ...factsByType.keys(),
  ])].filter(t => t !== UNKNOWN_REQ_TYPE).sort((a, b) => a.localeCompare(b, 'zh-CN'));

  const firstPassOf = (groupFacts: RequirementFacts[]): { value: number | null; sample: number; numerator: number } => {
    const once = computeTabValues(groupFacts).once;
    return { value: once.value, sample: once.sample, numerator: groupFacts.filter(f => f.onceSuccess).length };
  };

  const types: TypeStats[] = typeKeys.map(t => {
    const tops = opinionsByType.get(t) ?? [];
    const tdefs = defectsByType.get(t) ?? [];
    const reviewedReqs = new Set(tops.map(o => Number(o.requirement_id)).filter(id => Number.isFinite(id)));
    let reportCount = 0;
    let multiReportCount = 0;
    let adoptedCount = 0;
    let verifiedCount = 0;
    let reworkCount = 0;
    for (const d of tdefs) {
      const dReports = reportsByDefect.get(Number(d.id)) ?? [];
      const dFixes = fixesByDefect.get(Number(d.id)) ?? [];
      reportCount += dReports.length || Number(d.report_count);
      if (Number(d.report_count) > 1) multiReportCount++;
      if (isAdopted(dFixes)) adoptedCount++;
      if (defectVerdictOf(dFixes).verified) verifiedCount++;
      reworkCount += reworkCountOf(dFixes);
    }
    return {
      reqType: t,
      review: { opinionCount: tops.length, reviewedRequirementCount: reviewedReqs.size },
      findings: { independentCount: tdefs.length, reportCount, multiReportCount },
      fixes: {
        adoptedCount, verifiedCount, reworkCount,
        adoptedRate: rate(adoptedCount, tdefs.length),
        verifiedRate: rate(verifiedCount, adoptedCount),
      },
      firstPass: firstPassOf(factsByType.get(t) ?? []),
    };
  });

  // 未知桶（AC3）：单列计数，不入类型行、不入任何比率分母
  const unkOps = opinionsByType.get(UNKNOWN_REQ_TYPE) ?? [];
  const unkDefs = defectsByType.get(UNKNOWN_REQ_TYPE) ?? [];
  let unkReports = 0; let unkAdopted = 0; let unkVerified = 0; let unkRework = 0;
  for (const d of unkDefs) {
    const dReports = reportsByDefect.get(Number(d.id)) ?? [];
    const dFixes = fixesByDefect.get(Number(d.id)) ?? [];
    unkReports += dReports.length || Number(d.report_count);
    if (isAdopted(dFixes)) unkAdopted++;
    if (defectVerdictOf(dFixes).verified) unkVerified++;
    unkRework += reworkCountOf(dFixes);
  }
  const unknown: UnknownStats = {
    opinionCount: unkOps.length, defectCount: unkDefs.length, reportCount: unkReports,
    adoptedCount: unkAdopted, verifiedCount: unkVerified, reworkCount: unkRework,
  };

  const totals = {
    opinionCount: types.reduce((s, t) => s + t.review.opinionCount, 0),
    independentCount: types.reduce((s, t) => s + t.findings.independentCount, 0),
    reportCount: types.reduce((s, t) => s + t.findings.reportCount, 0),
    adoptedCount: types.reduce((s, t) => s + t.fixes.adoptedCount, 0),
    verifiedCount: types.reduce((s, t) => s + t.fixes.verifiedCount, 0),
    reworkCount: types.reduce((s, t) => s + t.fixes.reworkCount, 0),
    completedSample: completed.length,
    firstPass: firstPassOf(facts),
  };
  // 零发现（含未知桶）：不输出「角色无价值」类结论，仅冻结注记
  const zeroFindings = totals.independentCount + unknown.defectCount === 0;
  const notes = zeroFindings ? [...REVIEW_FIX_NOTES, ZERO_FINDINGS_NOTE] : [...REVIEW_FIX_NOTES];

  return {
    ok: true,
    projectId: input.projectId,
    since: input.since.toISOString(),
    until: input.until.toISOString(),
    generatedAt: input.now.toISOString(),
    types,
    unknown,
    totals,
    zeroFindings,
    notes,
  };
}

/* ---------------- 恒定 SQL（$N 占位；项目边界；批量 ANY 无 N+1） ---------------- */

export const SQL_OPINION_BY_KEY =
  'SELECT * FROM review_opinion WHERE project_id = $1 AND source = $2 AND source_key = $3';
export const SQL_OPINION_INSERT =
  'INSERT INTO review_opinion (project_id, requirement_id, source, source_key, repo_id, mr_local_id, opinion, comment, reviewer_role, reviewer_id, reviewer_name, opinion_at) ' +
  'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *';
export const SQL_OPINION_BY_ID =
  'SELECT * FROM review_opinion WHERE id = $1 AND project_id = $2';
export const SQL_OPINIONS_BY_IDS =
  'SELECT * FROM review_opinion WHERE id = ANY($1::bigint[]) AND project_id = $2';
export const SQL_OPINIONS_WINDOW =
  'SELECT * FROM review_opinion WHERE project_id = $1 AND opinion_at >= $2 AND opinion_at < $3 ORDER BY opinion_at ASC, id ASC';

export const SQL_DEFECT_BY_KEY =
  'SELECT * FROM review_defect WHERE project_id = $1 AND defect_key = $2';
export const SQL_DEFECT_BY_ID =
  'SELECT * FROM review_defect WHERE id = $1 AND project_id = $2';
export const SQL_DEFECT_INSERT =
  'INSERT INTO review_defect (project_id, requirement_id, defect_key, title, detail, severity, first_reporter_role, first_reporter_id, first_reporter_name, first_reported_at) ' +
  'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT ON CONSTRAINT uniq_rfd_project_key DO NOTHING RETURNING *';
export const SQL_DEFECT_COUNT_BUMP =
  'UPDATE review_defect SET report_count = report_count + 1, updated_at = NOW() WHERE id = $1 RETURNING report_count';
export const SQL_DEFECTS_WINDOW =
  'SELECT * FROM review_defect WHERE project_id = $1 AND first_reported_at >= $2 AND first_reported_at < $3 ORDER BY first_reported_at ASC, id ASC';
export const SQL_DEFECTS_LIST =
  'SELECT * FROM review_defect WHERE project_id = $1 ORDER BY first_reported_at DESC, id DESC';
export const SQL_DEFECTS_LIST_REQ =
  'SELECT * FROM review_defect WHERE project_id = $1 AND requirement_id = $2 ORDER BY first_reported_at DESC, id DESC';
/** candidate 集成 additive：按需求类型（requirement.source）过滤（子查询项目边界，跨项目不可见） */
export const SQL_DEFECTS_LIST_TYPE =
  'SELECT * FROM review_defect WHERE project_id = $1 AND requirement_id IN (SELECT id FROM requirement WHERE project_id = $1 AND source = $2) ORDER BY first_reported_at DESC, id DESC';
/** candidate 集成 additive：无法关联需求的意见（未知单列区供数；最近 50 条上限披露于设计契约） */
export const SQL_OPINIONS_UNKNOWN =
  'SELECT * FROM review_opinion WHERE project_id = $1 AND requirement_id IS NULL ORDER BY opinion_at DESC, id DESC LIMIT 50';

export const SQL_REPORT_BY_SOURCE =
  'SELECT * FROM review_defect_report WHERE defect_id = $1 AND source_key = $2';
export const SQL_REPORT_INSERT =
  'INSERT INTO review_defect_report (defect_id, project_id, seq, kind, opinion_id, reporter_role, reporter_id, reporter_name, note, source_key, reported_at) ' +
  'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *';
export const SQL_REPORTS_BY_DEFECTS =
  'SELECT * FROM review_defect_report WHERE defect_id = ANY($1::bigint[]) ORDER BY defect_id ASC, seq ASC';

export const SQL_FIX_UPSERT =
  'INSERT INTO review_fix_link (project_id, defect_id, fix_seq, opinion_id, commit_sha, repo_id, mr_local_id, commit_ref, commit_at, reverify_kind, reverify_ref, reverify_verdict, reverify_at, reverify_commit_sha) ' +
  'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) ' +
  'ON CONFLICT ON CONSTRAINT uniq_rfl_defect_seq DO UPDATE SET ' +
  'opinion_id = COALESCE(EXCLUDED.opinion_id, review_fix_link.opinion_id), ' +
  'commit_sha = COALESCE(EXCLUDED.commit_sha, review_fix_link.commit_sha), ' +
  'repo_id = COALESCE(EXCLUDED.repo_id, review_fix_link.repo_id), ' +
  'mr_local_id = COALESCE(EXCLUDED.mr_local_id, review_fix_link.mr_local_id), ' +
  'commit_ref = COALESCE(EXCLUDED.commit_ref, review_fix_link.commit_ref), ' +
  'commit_at = COALESCE(EXCLUDED.commit_at, review_fix_link.commit_at), ' +
  'reverify_kind = COALESCE(EXCLUDED.reverify_kind, review_fix_link.reverify_kind), ' +
  'reverify_ref = COALESCE(EXCLUDED.reverify_ref, review_fix_link.reverify_ref), ' +
  'reverify_verdict = COALESCE(EXCLUDED.reverify_verdict, review_fix_link.reverify_verdict), ' +
  'reverify_at = COALESCE(EXCLUDED.reverify_at, review_fix_link.reverify_at), ' +
  'reverify_commit_sha = COALESCE(EXCLUDED.reverify_commit_sha, review_fix_link.reverify_commit_sha), ' +
  'updated_at = NOW() RETURNING *';
export const SQL_FIXES_BY_DEFECTS =
  'SELECT * FROM review_fix_link WHERE defect_id = ANY($1::bigint[]) AND project_id = $2 ORDER BY defect_id ASC, fix_seq ASC';

export const SQL_REQ_BY_CODE =
  'SELECT id, code, source FROM requirement WHERE code = $1 AND project_id = $2';
export const SQL_REQS_BY_IDS =
  'SELECT id, code, source FROM requirement WHERE id = ANY($1::bigint[]) AND project_id = $2';

/* ---------------- 记录面：意见登记（幂等） ---------------- */

export interface RecordOpinionInput {
  source: string;
  sourceKey: string;
  requirementId: number | null;
  repoId?: number | null;
  mrLocalId?: number | null;
  opinion: string;
  comment?: string;
  reviewerRole?: string | null;
  reviewerId?: string | null;
  reviewerName?: string | null;
  opinionAt?: string | null;
}

/** 意见登记：同 (project_id, source, source_key) 重放逐字返回已存行（零写入）；新键 INSERT。 */
export async function recordOpinion(
  projectId: number, input: RecordOpinionInput,
): Promise<{ opinionId: number; created: boolean }> {
  const existing = await queryOne<OpinionRow>(SQL_OPINION_BY_KEY, [projectId, input.source, input.sourceKey]);
  if (existing) return { opinionId: Number(existing.id), created: false };
  try {
    const row = await queryOne<OpinionRow>(SQL_OPINION_INSERT, [
      projectId, input.requirementId, input.source, input.sourceKey,
      input.repoId ?? null, input.mrLocalId ?? null, input.opinion, input.comment ?? '',
      input.reviewerRole ?? null, input.reviewerId ?? null, input.reviewerName ?? null,
      input.opinionAt ?? new Date().toISOString(),
    ]);
    if (!row) throw new AdapterError('评审意见落库失败（无返回行）');
    return { opinionId: Number(row.id), created: true };
  } catch (e) {
    if (isUniqueViolation(e)) {
      const raced = await queryOne<OpinionRow>(SQL_OPINION_BY_KEY, [projectId, input.source, input.sourceKey]);
      if (raced) return { opinionId: Number(raced.id), created: false };
    }
    throw e;
  }
}

/* ---------------- 记录面：缺陷报告（去重 + 首报保留 + 幂等追加） ---------------- */

export interface ReportDefectInput {
  defectKey: string;
  title: string;
  detail?: string;
  severity?: string | null;
  requirementId: number | null;
  reporterRole?: string | null;
  reporterId?: string | null;
  reporterName?: string | null;
  opinionId?: number | null;
  note?: string;
  kind?: 'report' | 'reverify';
  reportedAt?: string | null;
  sourceKey: string;
}

export interface ReportDefectResult {
  defectId: number;
  /** 缺陷首建（首报） */
  created: boolean;
  firstReport: boolean;
  reportSeq: number;
  reportCount: number;
  /** 报告幂等重放（同 sourceKey 已存在，未重复计数） */
  replayed: boolean;
}

/** 缺陷报告登记（AC1）：同 (project_id, defect_key) 去重只计一次；首报字段恒不覆盖；
 *  后续报告/验证记录追加 seq 递增；同 (defect_id, source_key) 重放幂等返回。
 *  并发兜底：uniq_rdr_defect_seq / uniq_rdr_defect_source 冲突 → 重读重试（≤3 次）。 */
export async function reportDefect(projectId: number, input: ReportDefectInput): Promise<ReportDefectResult> {
  if (input.opinionId != null) {
    const op = await queryOne<OpinionRow>(SQL_OPINION_BY_ID, [input.opinionId, projectId]);
    if (!op) throw new AdapterError(`评审意见 ${input.opinionId} 不属于本项目，无法关联`);
  }
  const reportedAt = input.reportedAt ?? new Date().toISOString();
  const kind = input.kind ?? 'report';

  for (let attempt = 0; attempt < MAX_CONCURRENT_RETRY; attempt++) {
    const defect = await queryOne<DefectRow>(SQL_DEFECT_BY_KEY, [projectId, input.defectKey]);
    if (defect) {
      const defectId = Number(defect.id);
      const existingReport = await queryOne<ReportRow>(SQL_REPORT_BY_SOURCE, [defectId, input.sourceKey]);
      if (existingReport) {
        return {
          defectId, created: false, firstReport: Number(existingReport.seq) === 1,
          reportSeq: Number(existingReport.seq), reportCount: Number(defect.report_count), replayed: true,
        };
      }
      const seq = Number(defect.report_count) + 1;
      try {
        await queryOne<ReportRow>(SQL_REPORT_INSERT, [
          defectId, projectId, seq, kind, input.opinionId ?? null,
          input.reporterRole ?? null, input.reporterId ?? null, input.reporterName ?? null,
          input.note ?? '', input.sourceKey, reportedAt,
        ]);
      } catch (e) {
        if (isUniqueViolation(e)) continue;   // 并发竞争：重读缺陷/报告再试
        throw e;
      }
      const bumped = await queryOne<{ report_count: number }>(SQL_DEFECT_COUNT_BUMP, [defectId]);
      return {
        defectId, created: false, firstReport: false, reportSeq: seq,
        reportCount: Number(bumped?.report_count ?? seq), replayed: false,
      };
    }
    // 首报：缺陷 + seq=1 报告（ON CONFLICT DO NOTHING 兜底并发首建）
    const inserted = await queryOne<DefectRow>(SQL_DEFECT_INSERT, [
      projectId, input.requirementId, input.defectKey, input.title, input.detail ?? '',
      input.severity ?? null, input.reporterRole ?? null, input.reporterId ?? null,
      input.reporterName ?? null, reportedAt,
    ]);
    if (!inserted) continue;   // 并发首建竞争 → 重读走追加路径
    const defectId = Number(inserted.id);
    try {
      await queryOne<ReportRow>(SQL_REPORT_INSERT, [
        defectId, projectId, 1, kind, input.opinionId ?? null,
        input.reporterRole ?? null, input.reporterId ?? null, input.reporterName ?? null,
        input.note ?? '', input.sourceKey, reportedAt,
      ]);
    } catch (e) {
      if (isUniqueViolation(e)) {
        const raced = await queryOne<ReportRow>(SQL_REPORT_BY_SOURCE, [defectId, input.sourceKey]);
        if (raced) {
          return {
            defectId, created: true, firstReport: Number(raced.seq) === 1,
            reportSeq: Number(raced.seq), reportCount: Number(inserted.report_count), replayed: true,
          };
        }
      }
      throw e;
    }
    return { defectId, created: true, firstReport: true, reportSeq: 1, reportCount: 1, replayed: false };
  }
  throw new AdapterError('缺陷报告登记并发冲突，请重试');
}

/* ---------------- 记录面：修复关联（意见↔缺陷↔提交↔复验；COALESCE 合并） ---------------- */

export interface LinkFixInput {
  fixSeq?: number;
  opinionId?: number | null;
  commitSha?: string | null;
  repoId?: number | null;
  mrLocalId?: number | null;
  commitRef?: string | null;
  commitAt?: string | null;
  reverifyKind?: string | null;
  reverifyRef?: string | null;
  reverifyVerdict?: ReverifyVerdict | null;
  reverifyAt?: string | null;
  reverifyCommitSha?: string | null;
}

/** 修复关联登记：按 (defect_id, fix_seq) UPSERT；省略字段保留已存值（分次登记提交/复验）。
 *  复验结论必须附证据引用（缺证据的结论不收）；缺陷不存在/跨项目 → undefined → 路由 404。 */
export async function linkFix(
  projectId: number, defectId: number, input: LinkFixInput,
): Promise<{ fix: FixDto; verified: boolean; missing: string[] } | undefined> {
  const defect = await queryOne<DefectRow>(SQL_DEFECT_BY_ID, [defectId, projectId]);
  if (!defect) return undefined;
  if (input.opinionId != null) {
    const op = await queryOne<OpinionRow>(SQL_OPINION_BY_ID, [input.opinionId, projectId]);
    if (!op) throw new AdapterError(`评审意见 ${input.opinionId} 不属于本项目，无法关联`);
  }
  if (input.commitSha != null && !SHA_PATTERN.test(input.commitSha)) {
    throw new AdapterError('修复提交 SHA 非法（须 7..64 位十六进制）');
  }
  if (input.reverifyCommitSha != null && !SHA_PATTERN.test(input.reverifyCommitSha)) {
    throw new AdapterError('复验提交 SHA 非法（须 7..64 位十六进制）');
  }
  if (input.reverifyVerdict != null && !input.reverifyRef) {
    throw new AdapterError('复验结论必须附复验证据引用（reverifyRef）');
  }
  const fixSeq = input.fixSeq ?? 1;
  if (!Number.isInteger(fixSeq) || fixSeq < 1) throw new AdapterError('修复轮次 fixSeq 须为正整数');

  const row = await queryOne<FixRow>(SQL_FIX_UPSERT, [
    projectId, defectId, fixSeq, input.opinionId ?? null,
    input.commitSha ?? null, input.repoId ?? null, input.mrLocalId ?? null,
    input.commitRef ?? null, input.commitAt ?? null,
    input.reverifyKind ?? null, input.reverifyRef ?? null, input.reverifyVerdict ?? null,
    input.reverifyAt ?? null, input.reverifyCommitSha ?? null,
  ]);
  if (!row) throw new AdapterError('修复关联落库失败（无返回行）');
  const v = fixVerdictOf(row);
  return { fix: fixToDto(row), verified: v.verified, missing: v.missing };
}

/* ---------------- 行 → DTO ---------------- */

function fixToDto(f: FixRow): FixDto {
  const { commit, reverify } = fixEvidenceOf(f);
  const v = fixVerdictOf(f);
  return {
    fixSeq: Number(f.fix_seq),
    opinionId: f.opinion_id == null ? null : Number(f.opinion_id),
    commit, reverify,
    state: v.state, verified: v.verified, missing: v.missing,
  };
}

function reportToDto(r: ReportRow): ReportDto {
  return {
    seq: Number(r.seq),
    kind: r.kind,
    reporterRole: r.reporter_role,
    reporterId: r.reporter_id,
    reporterName: r.reporter_name,
    reportedAt: new Date(r.reported_at).toISOString(),
    opinionId: r.opinion_id == null ? null : Number(r.opinion_id),
    note: r.note,
  };
}

function opinionToEvidence(o: OpinionRow): OpinionEvidence {
  return {
    opinionId: Number(o.id),
    opinion: o.opinion,
    comment: o.comment,
    source: o.source,
    repoId: o.repo_id == null ? null : Number(o.repo_id),
    mrLocalId: o.mr_local_id == null ? null : Number(o.mr_local_id),
    reviewerRole: o.reviewer_role,
    reviewerId: o.reviewer_id,
    reviewerName: o.reviewer_name,
    at: new Date(o.opinion_at).toISOString(),
  };
}

/** 三项证据槽位（AC2；candidate 集成共享助手）：取自最新一轮修复，opinion 回落首报 opinionId；
 *  任一 null → 前端显式「未知」。opinionsById 为项目内批量投影（跨项目意见结构性不可见）。 */
export function evidenceSlotsOf(
  latest: FixRow | null, firstReportOpinionId: number | null, opinionsById: Map<number, OpinionRow>,
): { opinion: OpinionEvidence | null; commit: CommitEvidence | null; reverify: ReverifyEvidence | null } {
  const opinionId = latest?.opinion_id != null ? Number(latest.opinion_id) : firstReportOpinionId;
  const op = opinionId == null ? undefined : opinionsById.get(opinionId);
  const { commit, reverify } = latest ? fixEvidenceOf(latest) : { commit: null, reverify: null };
  return { opinion: op ? opinionToEvidence(op) : null, commit, reverify };
}

/** 缺陷 DTO 组装（报告/修复按缺陷分组；首报 = seq=1；状态取最新一轮修复） */
export function assembleDefectDto(
  d: DefectRow, reports: ReportRow[], fixes: FixRow[], reqInfo: Map<number, ReqInfo>,
  opinionsById: Map<number, OpinionRow>,
): DefectDto {
  const sortedReports = [...reports].sort((a, b) => Number(a.seq) - Number(b.seq));
  const sortedFixes = [...fixes].sort((a, b) => Number(a.fix_seq) - Number(b.fix_seq));
  const v = defectVerdictOf(sortedFixes);
  const reqId = d.requirement_id == null ? null : Number(d.requirement_id);
  const info = reqId == null ? undefined : reqInfo.get(reqId);
  const first = sortedReports.find(r => Number(r.seq) === 1) ?? sortedReports[0] ?? null;
  return {
    defectId: Number(d.id),
    defectKey: d.defect_key,
    title: d.title,
    detail: d.detail,
    severity: d.severity,
    requirementId: info ? reqId : null,
    requirementCode: info ? info.code : null,
    reqType: info ? info.source : null,
    association: info ? 'linked' : 'unknown',
    state: v.state,
    verified: v.verified,
    firstReport: first ? reportToDto(first) : null,
    reportCount: Number(d.report_count),
    reports: sortedReports.map(reportToDto),
    fixes: sortedFixes.map(fixToDto),
    reworkCount: reworkCountOf(sortedFixes),
    evidence: evidenceSlotsOf(v.latest, first && first.opinion_id != null ? Number(first.opinion_id) : null, opinionsById),
    missing: v.missing,
  };
}

/* ---------------- 读面：缺陷列表 / 详情（项目隔离） ---------------- */

async function loadReqInfoMap(projectId: number, ids: number[]): Promise<Map<number, ReqInfo>> {
  const out = new Map<number, ReqInfo>();
  const uniq = [...new Set(ids.filter(id => Number.isFinite(id)))];
  if (!uniq.length) return out;
  const rows = await query<ReqInfo>(SQL_REQS_BY_IDS, [uniq, projectId]);
  for (const r of rows) out.set(Number(r.id), { id: Number(r.id), code: r.code, source: r.source });
  return out;
}

/** 需求编号 → 项目内需求投影（跨项目不可见 → undefined → 路由 404，不泄露存在性） */
export async function resolveRequirementRef(projectId: number, requirementCode: string): Promise<ReqInfo | undefined> {
  const row = await queryOne<ReqInfo>(SQL_REQ_BY_CODE, [requirementCode, projectId]);
  return row ? { id: Number(row.id), code: row.code, source: row.source } : undefined;
}

export interface ListDefectsResult {
  projectId: number;
  page: number;
  pageSize: number;
  total: number;
  items: DefectDto[];
  /** 无法关联单列（AC3；candidate 集成 additive）：total=项目内未关联需求的缺陷+意见记录数；
   *  items=最近记录（缺陷全量来自项目行集，意见 ≤50 条上限），不入任何通过率分母 */
  unknown: {
    total: number;
    items: Array<{ kind: string; refId: string; at: string | null; actor: string | null; summary: string | null; reason: string }>;
  };
}

/** 缺陷去重列表（AC1：一缺陷一行；首报与后续验证记录均可查看）；state 为派生状态过滤；
 *  reqType 按需求类型（requirement.source）过滤（candidate 集成 additive）。 */
export async function listDefects(
  projectId: number, opts: { requirementId?: number | null; reqType?: string | null; state?: DefectState | null; page: number; pageSize: number },
): Promise<ListDefectsResult> {
  const rows = opts.requirementId != null
    ? await query<DefectRow>(SQL_DEFECTS_LIST_REQ, [projectId, opts.requirementId])
    : opts.reqType
      ? await query<DefectRow>(SQL_DEFECTS_LIST_TYPE, [projectId, opts.reqType])
      : await query<DefectRow>(SQL_DEFECTS_LIST, [projectId]);
  const ids = rows.map(r => Number(r.id));
  const reports = ids.length ? await query<ReportRow>(SQL_REPORTS_BY_DEFECTS, [ids]) : [];
  const fixes = ids.length ? await query<FixRow>(SQL_FIXES_BY_DEFECTS, [ids, projectId]) : [];
  const reqInfo = await loadReqInfoMap(projectId, rows.map(r => (r.requirement_id == null ? NaN : Number(r.requirement_id))));
  const reportsByDefect = new Map<number, ReportRow[]>();
  for (const r of reports) {
    const k = Number(r.defect_id);
    const list = reportsByDefect.get(k) ?? [];
    list.push(r);
    reportsByDefect.set(k, list);
  }
  const fixesByDefect = new Map<number, FixRow[]>();
  for (const f of fixes) {
    const k = Number(f.defect_id);
    const list = fixesByDefect.get(k) ?? [];
    list.push(f);
    fixesByDefect.set(k, list);
  }
  // 内联证据所需意见批量投影（最新一轮 opinionId ∪ 首报 opinionId；项目边界，无 N+1）
  const opinionIds: number[] = [];
  for (const d of rows) {
    const dReports = reportsByDefect.get(Number(d.id)) ?? [];
    const dFixes = fixesByDefect.get(Number(d.id)) ?? [];
    const v = defectVerdictOf(dFixes);
    const first = dReports.find(r => Number(r.seq) === 1) ?? dReports[0];
    if (v.latest?.opinion_id != null) opinionIds.push(Number(v.latest.opinion_id));
    else if (first?.opinion_id != null) opinionIds.push(Number(first.opinion_id));
  }
  const opinionsById = new Map<number, OpinionRow>();
  const uniqOpinionIds = [...new Set(opinionIds.filter(id => Number.isFinite(id)))];
  if (uniqOpinionIds.length) {
    const ops = await query<OpinionRow>(SQL_OPINIONS_BY_IDS, [uniqOpinionIds, projectId]);
    for (const o of ops) opinionsById.set(Number(o.id), o);
  }
  let items = rows.map(d => assembleDefectDto(
    d, reportsByDefect.get(Number(d.id)) ?? [], fixesByDefect.get(Number(d.id)) ?? [], reqInfo, opinionsById,
  ));
  if (opts.state) items = items.filter(x => x.state === opts.state);
  const total = items.length;
  const pageItems = items.slice((opts.page - 1) * opts.pageSize, opts.page * opts.pageSize);

  // 无法关联单列（AC3）：未关联需求的缺陷（项目行集派生）+ 意见（≤50）；不入任何分母
  const unknownDefects = rows.filter(r => r.requirement_id == null);
  const unknownOpinions = await query<OpinionRow>(SQL_OPINIONS_UNKNOWN, [projectId]);
  const unknownItems: ListDefectsResult['unknown']['items'] = [
    ...unknownDefects.map(d => ({
      kind: 'defect',
      refId: d.defect_key,
      at: iso(d.first_reported_at),
      actor: d.first_reporter_name ?? d.first_reporter_id,
      summary: d.title,
      reason: '未关联需求',
    })),
    ...unknownOpinions.map(o => ({
      kind: 'opinion',
      refId: o.source_key,
      at: iso(o.opinion_at),
      actor: o.reviewer_name ?? o.reviewer_id,
      summary: o.comment || o.opinion,
      reason: '未关联需求',
    })),
  ].sort((a, b) => Date.parse(b.at ?? '0') - Date.parse(a.at ?? '0'));
  const unknown = { total: unknownDefects.length + unknownOpinions.length, items: unknownItems };
  return { projectId, page: opts.page, pageSize: opts.pageSize, total, items: pageItems, unknown };
}

/** 缺陷详情（AC2 三项证据抽屉）：opinion/commit/reverify 取自最新一轮修复（opinion 回落首报）；
 *  任一 null → 前端显式「未知」。跨项目/不存在 → undefined → 路由 404。 */
export async function getDefectDetail(projectId: number, defectId: number): Promise<DefectDetailDto | undefined> {
  const d = await queryOne<DefectRow>(SQL_DEFECT_BY_ID, [defectId, projectId]);
  if (!d) return undefined;
  const reports = await query<ReportRow>(SQL_REPORTS_BY_DEFECTS, [[defectId]]);
  const fixes = await query<FixRow>(SQL_FIXES_BY_DEFECTS, [[defectId], projectId]);
  const reqInfo = await loadReqInfoMap(projectId, d.requirement_id == null ? [] : [Number(d.requirement_id)]);
  const v = defectVerdictOf(fixes);
  const first = reports.find(r => Number(r.seq) === 1) ?? reports[0];
  const opinionId = v.latest?.opinion_id != null ? Number(v.latest.opinion_id)
    : first?.opinion_id != null ? Number(first.opinion_id) : null;
  const opinionsById = new Map<number, OpinionRow>();
  if (opinionId != null) {
    const o = await queryOne<OpinionRow>(SQL_OPINION_BY_ID, [opinionId, projectId]);
    if (o) opinionsById.set(Number(o.id), o);
  }
  const dto = assembleDefectDto(d, reports, fixes, reqInfo, opinionsById);
  return {
    defect: dto,
    evidence: dto.evidence,
    verified: dto.verified,
    missing: dto.missing,
  };
}

/* ---------------- 读面：聚合查询（只读事实表 + E04 完成需求样本；零上游实时调用） ---------------- */

/** E08 聚合入口：窗口内意见/缺陷事实 + 样本缺陷全部报告/修复 + E04 完成需求样本（once 口径单一事实源）。 */
export async function getReviewFixStats(projectId: number, since: Date, until: Date): Promise<ReviewFixStatsDto> {
  const now = new Date();
  const opinions = await query<OpinionRow>(SQL_OPINIONS_WINDOW, [projectId, since.toISOString(), until.toISOString()]);
  const defects = await query<DefectRow>(SQL_DEFECTS_WINDOW, [projectId, since.toISOString(), until.toISOString()]);
  const defectIds = defects.map(d => Number(d.id));
  const reports = defectIds.length ? await query<ReportRow>(SQL_REPORTS_BY_DEFECTS, [defectIds]) : [];
  const fixes = defectIds.length ? await query<FixRow>(SQL_FIXES_BY_DEFECTS, [defectIds, projectId]) : [];
  const reqIds = [
    ...opinions.map(o => (o.requirement_id == null ? NaN : Number(o.requirement_id))),
    ...defects.map(d => (d.requirement_id == null ? NaN : Number(d.requirement_id))),
  ];
  const reqInfo = await loadReqInfoMap(projectId, reqIds);

  // E04 完成需求样本（SQL_COMPLETED 项目过滤 + completed_at 半开窗 + status done；纯 DB 只读）
  const dataset = await loadWindowDataset(projectId, since, until, undefined, { needFinishedExecs: false }, now);
  const completedIds = dataset.completed.map(r => Number(r.id));
  const completedInfo = await loadReqInfoMap(projectId, completedIds);
  const completedSource = new Map<number, string>();
  for (const [id, info] of completedInfo) completedSource.set(id, info.source);

  return buildReviewFixStats({
    projectId, since, until, now,
    opinions, defects, reports, fixes, reqInfo,
    completed: dataset.completed, facts: dataset.facts, completedSource,
  });
}