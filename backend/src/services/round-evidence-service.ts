import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { findRequirement } from './requirement-service';
import { listRoundRows, type RoundRow, type RoundStatus, type RoundScope, type RoundChannel } from './requirement-round-service';
import { resolveCicdRefKeys, resolveRepoRefKeys } from './stats-service';
import { requireYunxiao, yunxiaoProviderOf } from './yunxiao-credential-service';
import {
  listRegionChangeRequests, getRegionChangeRequest, yunxiaoUpstreamStatus, type YunxiaoConn,
} from '../adapters/yunxiao';
import { getEnvVersions } from './env-version-service';
import { getCurrentVisualPlan, getVisualSummaryLite } from './visual-acceptance-service';
import { htmlToText } from './html-text';

/** REQ-2026-1683：轮级交付证据聚合（只读）。契约 = Subtask 文件空间
 *  contracts/req-2026-1683-evidence.md + design/2026-12-21-req-2026-1683-round-evidence.md。
 *  硬边界：零 DB 写、零云效写、零新增定时器/轮询、不推进队列、不自动验收、不写 requirement.status。
 *  仅 SELECT + best-effort 只读上游 GET；上游可预期失败一律段内降级（恒 200），仅非预期内部错误 → 500。
 *  归属口径：提交/构建按轮时间窗启发式（event_log 无需求级链接、build payload 无 commitSha），
 *  MR 合并提交为权威锚点；旧轮/无结构化数据如实降级标注，绝不造数。
 *  复用既有导出（不改枢纽内部）：requirement-round-service / requirement-service / stats-service /
 *  env-version-service / visual-acceptance-service / html-text / yunxiao-credential-service / db/pool。 */

/* ---------------- DTO（契约 §2，逐字段对齐） ---------------- */

export interface EvidenceWindow { from: string; to: string; toIsNow: boolean }

export interface EvidenceBaseline {
  capturedAt: string | null;
  repos: Array<{ name: string; branch: string; commitSha: string; source: 'live' | 'indexed' }>;
  note: string | null;
}

export interface MergedCommitItem {
  commitSha: string; repoId: number; repoName: string | null; mrLocalId: number;
  title: string; webUrl: string | null; committedDate: string | null;
  source: 'mr'; attribution: 'authoritative';
}

export interface PushEventItem {
  commitSha: string; shortId: string | null; title: string | null; author: string | null;
  committedDate: string | null; webUrl: string | null; repoId: number | null; refName: string | null;
  source: 'push-event'; attribution: 'window-heuristic';
}

export interface CommitsSegment {
  baseline: EvidenceBaseline | null;
  merged: MergedCommitItem[];
  pushEvents: PushEventItem[];
  degradedNote: string | null;
}

export interface MrItem {
  localId: number; title: string; state: string;
  sourceBranch: string; targetBranch: string;
  mergedRevision: string | null; detailUrl: string | null;
  authorName: string | null; createdAt: string | null; updatedAt: string | null;
  mergeTimeApprox: string | null; inWindow: boolean;
  attribution: 'window-heuristic'; descriptionExcerpt: string | null;
}

export interface MergeRequestsSegment {
  status: 'ok' | 'empty' | 'unavailable' | 'error';
  matchBasis: 'source-branch' | 'title-keyword' | 'none';
  items: MrItem[];
  outOfWindowMergedCount: number;
  degradedNote: string | null;
}

export interface BuildItem {
  pipelineId: number | null; pipelineName: string | null; pipelineRunId: number | null;
  status: string; startTime: string | null; endTime: string | null;
  triggerMode: string | null; instance: string | null; refKey: string;
  attribution: 'window-heuristic'; postMerge: boolean;
}

export interface BuildsSegment {
  status: 'ok' | 'empty' | 'unavailable';
  items: BuildItem[];
  degradedNote: string | null;
}

export type TestVerdict = 'pass' | 'fail' | 'blocked' | 'needs-change' | 'unknown';

export interface TestConclusionSegment {
  kind: 'structured' | 'text-inferred' | 'absent';
  verdict: TestVerdict | null;
  text: string | null;
  source: string | null;
  testedCommitSha: string | null;
  markers: string[];
  degradedNote: string | null;
}

export interface AcceptanceEntry {
  index: number; text: string;
  coveredBy: Array<{ kind: 'visual' | 'test'; ref: string; label: string }>;
  status: 'covered' | 'gap' | 'unknown';
}

export interface RequiredScene {
  sceneKey: string; name: string; required: boolean;
  judgment: string | null; batchNo: number | null;
}

export interface AcceptanceGapsSegment {
  parsing: 'heuristic-lines' | 'single-block' | 'empty';
  entries: AcceptanceEntry[];
  coverage: 'heuristic-keyword';
  requiredScenes: RequiredScene[];
  visualSummary: { planVersion: number; sceneCount: number; latestBatchNo: number | null; summaryStatus: string } | null;
  degradedNote: string | null;
}

export interface VersionConsistencySegment {
  state: 'consistent' | 'inconsistent' | 'unknown';
  delivered: { commitSha: string | null; source: 'mr-merged' | 'push-event' | null; label: string | null };
  verificationEnv: { commitSha: string | null; env: string | null; reachable: boolean; detail: string | null };
  visualBatch: { batchNo: number; expectedCommitSha: string | null; observedCommitSha: string | null; mismatch: boolean | null } | null;
  note: string | null;
}

export interface EvidenceConclusion {
  verdict: 'insufficient-evidence' | 'evidence-present';
  missing: string[];
  text: string;
}

export interface EvidenceDto {
  roundNo: number;
  channel: RoundChannel;
  status: RoundStatus;
  scope: RoundScope;
  origin: 'dispatch' | 'continue-modify';
  taskId: string | null;
  teamName: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  window: EvidenceWindow | null;
  degraded: string[];
  commits: CommitsSegment;
  mergeRequests: MergeRequestsSegment;
  builds: BuildsSegment;
  testConclusion: TestConclusionSegment;
  acceptanceGaps: AcceptanceGapsSegment;
  versionConsistency: VersionConsistencySegment;
  conclusion: EvidenceConclusion;
  generatedAt: string;
}

/* ---------------- 通用助手 ---------------- */

const iso = (d: Date | string | null | undefined): string | null => {
  if (d == null || d === '') return null;
  const t = new Date(d);
  return Number.isNaN(t.getTime()) ? null : t.toISOString();
};

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v : null);

const numOrNull = (v: unknown): number | null => {
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

const ts = (s: string | null): number | null => (s == null ? null : Date.parse(s));

/** 窗口归属：[from, to)；toIsNow 时含端点（聚合时刻）。window=null → 一律不归属。 */
function inWindow(w: EvidenceWindow | null, t: string | null): boolean {
  if (!w || t == null) return false;
  const x = ts(t); const a = ts(w.from); const b = ts(w.to);
  if (x == null || a == null || b == null) return false;
  return x >= a && (w.toIsNow ? x <= b : x < b);
}

export const WINDOW_MISSING_NOTE = '本轮开始时间缺失，无法按窗口归属';

/** 归一化（覆盖匹配用）：小写、去空白与标点（Unicode），最小匹配长度 2 防平凡匹配 */
function normalizeForKeyword(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}]+/gu, '');
}

function keywordHit(a: string, b: string): boolean {
  const x = normalizeForKeyword(a); const y = normalizeForKeyword(b);
  if (x.length < 2 || y.length < 2) return false;
  return x.includes(y) || y.includes(x);
}

/** REQ-2026-1725（additive）：轮次时间窗派生助手——与 getRoundEvidence 内联窗口逻辑同口径
 *  （from=round.started_at；to=下一轮 started_at，无下一轮→now 且 toIsNow=true；started_at 缺失→null）。
 *  rounds 须按 round_no 升序（listRoundRows 同序）。既有 getRoundEvidence 逻辑零改动。 */
export function deriveRoundWindow(rounds: RoundRow[], roundNo: number, nowIso?: string): EvidenceWindow | null {
  const round = rounds.find(r => Number(r.round_no) === roundNo);
  if (!round) return null;
  const startedAt = iso(round.started_at);
  if (startedAt == null) return null;
  const next = rounds.find(r => Number(r.round_no) > roundNo && r.started_at != null);
  const now = nowIso ?? new Date().toISOString();
  return { from: startedAt, to: next ? iso(next.started_at)! : now, toIsNow: !next };
}

/* ---------------- MR 段（契约 §2.2 / §5 / §7） ---------------- */

export interface MrCollectResult {
  segment: MergeRequestsSegment;
  mergedCommits: MergedCommitItem[];
  mergeTimes: string[];
}

/** 上游失败分类：403/401/凭证 → unavailable；超时/网络/5xx → error（契约 §5） */
function classifyMrError(e: unknown): { kind: 'unavailable' | 'error'; note: string } {
  const st = yunxiaoUpstreamStatus(e);
  if (st === 401 || st === 403) return { kind: 'unavailable', note: 'MR 证据不可得（权限点缺失）' };
  if (e instanceof AdapterError && /凭证未配置|凭证无法解密/.test(e.message)) {
    return { kind: 'unavailable', note: '云效实例凭证未配置' };
  }
  if (e instanceof AdapterError && /超时/.test(e.message)) {
    return { kind: 'error', note: 'MR 查询超时，证据暂不可得' };
  }
  return { kind: 'error', note: st != null ? `MR 查询失败，证据暂不可得（上游 ${st}）` : 'MR 查询失败，证据暂不可得' };
}

/** 解析项目绑定 Codeup refKey → {org, repoId, refKey}（yunxiao:[org:]repo:cd-<id>，stats-service 同口径） */
export function parseCodeupRefKeys(refKeys: string[]): Array<{ org: string; repoId: number; refKey: string }> {
  const out: Array<{ org: string; repoId: number; refKey: string }> = [];
  const seen = new Set<string>();
  for (const key of refKeys) {
    const m = /^yunxiao:(?:([^:]+):)?repo:cd-(\d+)$/.exec(key);
    if (!m) continue;
    const org = m[1] ?? 'default';
    const repoId = Number(m[2]);
    const dedup = `${org}:${repoId}`;
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    out.push({ org, repoId, refKey: key });
  }
  return out;
}

const MR_REPO_CAP = 8;      // 防御上限（绑定库通常 1-3 个；超限标注）
const MR_DETAIL_CAP = 5;    // in-window MR 补 description/mergedRevision 的详情 GET 上限
const MR_PAGE_SIZE = 20;

export async function collectMergeRequests(
  projectId: number, code: string, w: EvidenceWindow | null,
): Promise<MrCollectResult> {
  const notes: string[] = [];
  const failKinds: Array<'unavailable' | 'error'> = [];
  let anySuccess = false;
  let outOfWindowMergedCount = 0;
  let branchMatched = false;
  let titleMatched = false;
  const items: MrItem[] = [];
  const mergedCommits: MergedCommitItem[] = [];
  const mergeTimes: string[] = [];
  const detailBudget = { left: MR_DETAIL_CAP };

  let repoInfo: Awaited<ReturnType<typeof resolveRepoRefKeys>>;
  try {
    repoInfo = await resolveRepoRefKeys(projectId);
  } catch {
    return {
      segment: { status: 'error', matchBasis: 'none', items: [], outOfWindowMergedCount: 0, degradedNote: 'MR 证据查询失败（项目代码库绑定解析异常）' },
      mergedCommits: [], mergeTimes: [],
    };
  }
  if (repoInfo.sourceKind !== 'codeup' || repoInfo.refKeys.length === 0) {
    return {
      segment: { status: 'unavailable', matchBasis: 'none', items: [], outOfWindowMergedCount: 0, degradedNote: '项目未绑定 Codeup 代码库（MR 证据仅支持云效实例）' },
      mergedCommits: [], mergeTimes: [],
    };
  }
  let repos = parseCodeupRefKeys(repoInfo.refKeys);
  if (repos.length === 0) {
    return {
      segment: { status: 'unavailable', matchBasis: 'none', items: [], outOfWindowMergedCount: 0, degradedNote: '项目未绑定 Codeup 代码库（MR 证据仅支持云效实例）' },
      mergedCommits: [], mergeTimes: [],
    };
  }
  if (repos.length > MR_REPO_CAP) {
    notes.push(`绑定代码库超过 ${MR_REPO_CAP} 个，仅聚合前 ${MR_REPO_CAP} 个`);
    repos = repos.slice(0, MR_REPO_CAP);
  }
  const featBranch = `feat/${code}`;

  // 逐库并行（库内 3 个只读 GET 串行）：merged+search / merged 最近页（兜底分支匹配）/ opened+search
  await Promise.all(repos.map(async (repo) => {
    const provider = yunxiaoProviderOf('codeup', repo.org);
    let conn: YunxiaoConn;
    try {
      (conn = await requireYunxiao(provider));
    } catch (e) {
      const c = classifyMrError(e);
      failKinds.push(c.kind); notes.push(c.note);
      return;
    }
    let mergedSearch: Awaited<ReturnType<typeof listRegionChangeRequests>> = [];
    let mergedRecent: Awaited<ReturnType<typeof listRegionChangeRequests>> = [];
    let openedSearch: Awaited<ReturnType<typeof listRegionChangeRequests>> = [];
    try {
      mergedSearch = await listRegionChangeRequests(conn, repo.repoId, { state: 'merged', search: code, perPage: MR_PAGE_SIZE });
      mergedRecent = await listRegionChangeRequests(conn, repo.repoId, { state: 'merged', perPage: MR_PAGE_SIZE });
      openedSearch = await listRegionChangeRequests(conn, repo.repoId, { state: 'opened', search: code, perPage: MR_PAGE_SIZE });
      anySuccess = true;
      if (mergedRecent.length >= MR_PAGE_SIZE) {
        notes.push(`代码库 ${repo.repoId} 的已合并 MR 仅取最近 ${MR_PAGE_SIZE} 条（按更新时间），更早的分支匹配可能未覆盖`);
      }
    } catch (e) {
      const c = classifyMrError(e);
      failKinds.push(c.kind); notes.push(c.note);
      return;
    }
    // 合并去重（localId），匹配 sourceBranch（优先）/ title 含需求编号
    const byId = new Map<number, { mr: (typeof mergedSearch)[number]; viaBranch: boolean; viaTitle: boolean }>();
    for (const mr of [...mergedSearch, ...mergedRecent, ...openedSearch]) {
      if (!mr.localId) continue;
      const viaBranch = mr.sourceBranch === featBranch;
      const viaTitle = mr.title.includes(code);
      if (!viaBranch && !viaTitle) continue;
      const prev = byId.get(mr.localId);
      if (prev) { prev.viaBranch = prev.viaBranch || viaBranch; prev.viaTitle = prev.viaTitle || viaTitle; continue; }
      byId.set(mr.localId, { mr, viaBranch, viaTitle });
    }
    for (const { mr, viaBranch, viaTitle } of byId.values()) {
      if (viaBranch) branchMatched = true;
      if (viaTitle) titleMatched = true;
      const win = inWindow(w, mr.updatedAt);
      if (mr.state === 'merged') {
        if (!win) { outOfWindowMergedCount++; continue; }
      } else if (mr.state === 'opened') {
        if (!win) continue;   // opened 仅 in-window 展示（in-flight）
      } else {
        continue;             // closed 不展示
      }
      let description = mr.description;
      let mergedRevision = mr.mergedRevision;
      // 列表可能不带 description/mergedRevision：in-window 且缺键时补详情 GET（有界，失败静默降级）
      if (w && (description == null || (mr.state === 'merged' && mergedRevision == null)) && detailBudget.left > 0) {
        detailBudget.left--;
        try {
          const detail = await getRegionChangeRequest(conn, repo.repoId, mr.localId);
          if (detail) {
            description = description ?? detail.description;
            mergedRevision = mergedRevision ?? detail.mergedRevision;
          }
        } catch { /* 详情失败不阻断：excerpt/mergedRevision 保持 null（如实缺失） */ }
      }
      const mergeTimeApprox = mr.state === 'merged' ? mr.updatedAt : null;
      items.push({
        localId: mr.localId, title: mr.title, state: mr.state,
        sourceBranch: mr.sourceBranch, targetBranch: mr.targetBranch,
        mergedRevision, detailUrl: mr.detailUrl, authorName: mr.authorName,
        createdAt: mr.createdAt, updatedAt: mr.updatedAt,
        mergeTimeApprox, inWindow: true, attribution: 'window-heuristic',
        descriptionExcerpt: description ? description.slice(0, 500) : null,
      });
      if (mr.state === 'merged' && mergedRevision) {
        mergedCommits.push({
          commitSha: mergedRevision, repoId: repo.repoId,
          repoName: repoInfo.repoNames[repo.refKey] ?? null,
          mrLocalId: mr.localId, title: mr.title, webUrl: mr.detailUrl,
          committedDate: mergeTimeApprox, source: 'mr', attribution: 'authoritative',
        });
        if (mergeTimeApprox) mergeTimes.push(mergeTimeApprox);
      }
    }
  }));

  if (w == null && (branchMatched || titleMatched)) notes.push(WINDOW_MISSING_NOTE);
  if (outOfWindowMergedCount > 0) notes.push(`另有 ${outOfWindowMergedCount} 个匹配本需求的已合并 MR 不在本轮时间窗`);

  // items updatedAt 升序，上限 20（超限保留最近 20 并标注）
  items.sort((a, b) => (ts(a.updatedAt) ?? 0) - (ts(b.updatedAt) ?? 0));
  if (items.length > 20) { items.splice(0, items.length - 20); notes.push('匹配 MR 超过 20 条，仅展示最近 20'); }
  // mergedCommits 与 items 同序（权威交付提交 ≤20）
  const keptIds = new Set(items.map(i => i.localId));
  const keptMerged = mergedCommits.filter(c => keptIds.has(c.mrLocalId));
  keptMerged.sort((a, b) => (ts(a.committedDate) ?? 0) - (ts(b.committedDate) ?? 0));

  let status: MergeRequestsSegment['status'];
  if (anySuccess) status = items.length > 0 ? 'ok' : 'empty';
  else if (failKinds.length > 0 && failKinds.every(k => k === 'unavailable')) status = 'unavailable';
  else status = 'error';
  if (status === 'empty' && notes.length === 0) notes.push('本轮时间窗内无匹配本需求的 MR');
  return {
    segment: {
      status,
      matchBasis: branchMatched ? 'source-branch' : titleMatched ? 'title-keyword' : 'none',
      items, outOfWindowMergedCount,
      degradedNote: notes.length ? [...new Set(notes)].join('；') : null,
    },
    mergedCommits: keptMerged,
    mergeTimes,
  };
}

/* ---------------- 提交段（契约 §2.1） ---------------- */

interface PushQueryRow { ref_key: string; title: string | null; payload: Record<string, unknown> | null; occurred_at: Date }

async function collectCommits(
  round: RoundRow, projectId: number, w: EvidenceWindow | null,
  mergedCommits: MergedCommitItem[], degraded: string[],
): Promise<CommitsSegment> {
  const notes: string[] = [];
  // 基线：input_snapshot.baseline（无键 → null + 历史轮标注，不造数）
  const baselineRaw = round.input_snapshot?.baseline ?? null;
  let baseline: EvidenceBaseline | null = null;
  if (!baselineRaw) {
    degraded.push('历史轮（REQ-2026-1603 之前创建，无基线快照）');
  } else {
    baseline = {
      capturedAt: iso(baselineRaw.capturedAt),
      repos: (baselineRaw.repos ?? []).map(r => ({ name: r.name, branch: r.branch, commitSha: r.commitSha, source: r.source })),
      note: baselineRaw.note ?? null,
    };
    if (baseline.repos.length === 0) {
      notes.push(baseline.note ?? '基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准');
    } else if (baseline.repos.some(r => r.source === 'indexed')) {
      degraded.push('基线引用最近索引提交（索引兜底，可能滞后）');
    }
  }

  // pushEvents：event_log source='yunxiao' event_type='push'，项目绑定 repo refKey 集 + 窗口
  let pushEvents: PushEventItem[] = [];
  let refKeys: string[] = [];
  let repoKind: string | null = null;
  try {
    const info = await resolveRepoRefKeys(projectId);
    refKeys = info.refKeys; repoKind = info.sourceKind;
  } catch {
    notes.push('提交证据查询失败（项目代码库绑定解析异常）');
  }
  if (refKeys.length === 0 && repoKind !== null) {
    notes.push('项目未绑定代码库');
  } else if (refKeys.length === 0 && repoKind === null) {
    notes.push('项目未绑定代码库');
  }
  if (w == null) {
    notes.push(WINDOW_MISSING_NOTE);
  } else if (refKeys.length > 0) {
    try {
      const rows = await query<PushQueryRow>(
        `SELECT ref_key, title, payload, occurred_at FROM event_log
         WHERE source = 'yunxiao' AND event_type = 'push' AND ref_key = ANY($1::varchar[])
           AND occurred_at >= $2 AND occurred_at < $3
         ORDER BY occurred_at ASC LIMIT 200`,
        [refKeys, w.from, w.to]);
      pushEvents = rows.map(r => {
        const p = r.payload ?? {};
        const repoIdMatch = /cd-(\d+)$/.exec(r.ref_key);
        return {
          commitSha: String(p.id ?? ''),
          shortId: strOrNull(p.shortId),
          title: strOrNull(p.title) ?? r.title,
          author: strOrNull(p.author),
          committedDate: iso(p.committedDate as string | undefined) ?? iso(r.occurred_at),
          webUrl: strOrNull(p.webUrl),
          repoId: numOrNull(p.repoId) ?? (repoIdMatch ? Number(repoIdMatch[1]) : null),
          refName: strOrNull(p.refName),
          source: 'push-event' as const,
          attribution: 'window-heuristic' as const,
        };
      }).filter(e => e.commitSha);
      if (pushEvents.length > 50) {
        pushEvents = pushEvents.slice(pushEvents.length - 50);
        notes.push('提交事件超过 50 条，仅展示最近 50');
      }
      if (pushEvents.length === 0) {
        notes.push('提交事件未采集（历史轮早于采集启用，无回填）');
      }
    } catch {
      notes.push('提交证据查询失败（数据库异常），证据暂不可得');
    }
  }
  return { baseline, merged: mergedCommits.slice(0, 20), pushEvents, degradedNote: notes.length ? [...new Set(notes)].join('；') : null };
}

/* ---------------- 构建段（契约 §2.3） ---------------- */

interface BuildQueryRow { ref_key: string; status: string | null; build_no: number | null; payload: Record<string, unknown> | null; occurred_at: Date }

async function collectBuilds(
  projectId: number, w: EvidenceWindow | null, mergeTimes: string[],
): Promise<BuildsSegment> {
  let refKeys: string[] = [];
  try {
    refKeys = (await resolveCicdRefKeys(projectId)).refKeys;
  } catch {
    return { status: 'unavailable', items: [], degradedNote: '构建证据查询失败（项目流水线绑定解析异常）' };
  }
  if (refKeys.length === 0) return { status: 'unavailable', items: [], degradedNote: '项目未绑定流水线' };
  if (w == null) return { status: 'empty', items: [], degradedNote: WINDOW_MISSING_NOTE };
  let rows: BuildQueryRow[];
  try {
    rows = await query<BuildQueryRow>(
      `SELECT ref_key, status, build_no, payload, occurred_at FROM event_log
       WHERE event_type = 'build' AND ref_key = ANY($1::varchar[])
         AND occurred_at >= $2 AND occurred_at < $3
       ORDER BY occurred_at ASC LIMIT 200`,
      [refKeys, w.from, w.to]);
  } catch {
    return { status: 'unavailable', items: [], degradedNote: '构建证据查询失败（数据库异常），证据暂不可得' };
  }
  const notes: string[] = [];
  const mergeTs = mergeTimes.map(ts).filter((t): t is number => t != null);
  let items: BuildItem[] = rows.map(r => {
    const p = r.payload ?? {};
    const startTime = iso(p.startTime as string | undefined) ?? iso(r.occurred_at);
    const startTs = ts(startTime);
    return {
      pipelineId: numOrNull(p.pipelineId),
      pipelineName: strOrNull(p.pipelineName),
      pipelineRunId: numOrNull(p.pipelineRunId) ?? numOrNull(r.build_no),
      status: r.status ?? 'idle',
      startTime,
      endTime: iso(p.endTime as string | undefined),
      triggerMode: strOrNull(p.triggerMode),
      instance: strOrNull(p.instance) ?? r.ref_key.split(':')[0],
      refKey: r.ref_key,
      attribution: 'window-heuristic' as const,
      postMerge: startTs != null && mergeTs.some(t => startTs >= t),
    };
  });
  if (items.length > 50) {
    items = items.slice(items.length - 50);
    notes.push('构建事件超过 50 条，仅展示最近 50');
  }
  if (items.length === 0) notes.push('本轮时间窗内无构建事件（旧轮可能早于采集启用）');
  return { status: items.length > 0 ? 'ok' : 'empty', items, degradedNote: notes.length ? notes.join('；') : null };
}

/* ---------------- 测试结论段（契约 §2.4） ---------------- */

const VERDICT_MAP: Record<string, TestVerdict> = {
  PASS: 'pass', 通过: 'pass',
  FAIL: 'fail', 不通过: 'fail', 失败: 'fail',
  BLOCKED: 'blocked', 证据不足: 'blocked', 受阻: 'blocked',
  需修改: 'needs-change',
};
const VERDICT_WORDS = 'PASS|FAIL|BLOCKED|通过|不通过|失败|证据不足|受阻|需修改';
/** 结构化保留键的规范 verdict 值（契约 §2.4：deliverableRefs.testConclusion.verdict） */
const CANONICAL_VERDICTS: readonly TestVerdict[] = ['pass', 'fail', 'blocked', 'needs-change', 'unknown'];
// 优先级：【最终结论】>【结论】> 结论：（首个命中生效）
const CONCLUSION_PATTERNS: RegExp[] = [
  new RegExp(`【最终结论】\\s*(${VERDICT_WORDS})`),
  new RegExp(`【结论】\\s*(${VERDICT_WORDS})`),
  new RegExp(`结论[：:]\\s*(${VERDICT_WORDS})`),
];
const TESTED_SHA_RE = /【被测】\s*([0-9a-f]{7,40})/;

interface TextInference { verdict: TestVerdict; marker: string; line: string; testedSha: string | null }

function inferConclusionFromText(text: string): TextInference | null {
  for (const re of CONCLUSION_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const verdict = VERDICT_MAP[m[1]] ?? 'unknown';
    const marker = m[0].replace(/\s+/g, ' ').trim();
    const line = text.split('\n').find(l => l.includes(m[0])) ?? m[0];
    const tested = TESTED_SHA_RE.exec(text);
    return { verdict, marker, line: line.trim().slice(0, 500), testedSha: tested ? tested[1] : null };
  }
  return null;
}

function collectTestConclusion(
  round: RoundRow, mrItems: MrItem[], degraded: string[],
): TestConclusionSegment {
  const refs = round.deliverable_refs;
  // ① 结构化保留键（未来写侧 REQ；当前收敛不产出 → 自然 absent，不新增写侧）
  const structured = refs && typeof refs.testConclusion === 'object' && refs.testConclusion !== null
    ? refs.testConclusion as Record<string, unknown> : null;
  const structuredVerdict: TestVerdict | null = structured && typeof structured.verdict === 'string'
    ? (CANONICAL_VERDICTS.includes(structured.verdict as TestVerdict)
      ? structured.verdict as TestVerdict
      : (structured.verdict in VERDICT_MAP ? VERDICT_MAP[structured.verdict] : null))
    : null;
  if (structured && structuredVerdict != null) {
    return {
      kind: 'structured',
      verdict: structuredVerdict,
      text: strOrNull(structured.text)?.slice(0, 500) ?? null,
      source: strOrNull(structured.source) ?? 'deliverableRefs.testConclusion',
      testedCommitSha: strOrNull(structured.testedCommitSha),
      markers: [],
      degradedNote: null,
    };
  }
  // ② 文本启发式：resultSummary（优先）→ in-window merged MR descriptionExcerpt
  const resultSummary = round.result_summary ?? strOrNull(refs?.resultSummary);
  const summaryHit = resultSummary ? inferConclusionFromText(resultSummary) : null;
  let mrHit: TextInference | null = null;
  let mrHitSource: string | null = null;
  for (const it of mrItems) {
    if (it.state !== 'merged' || !it.descriptionExcerpt) continue;
    const hit = inferConclusionFromText(it.descriptionExcerpt);
    if (hit) { mrHit = hit; mrHitSource = `mr-description:#${it.localId}`; break; }
  }
  const notes: string[] = [];
  let chosen: TextInference | null = null;
  let source: string | null = null;
  if (summaryHit) {
    chosen = summaryHit; source = 'resultSummary';
    if (mrHit && mrHit.verdict !== summaryHit.verdict) notes.push('多源结论不一致，以结果摘要为准');
  } else if (mrHit) {
    chosen = mrHit; source = mrHitSource;
  }
  // 【被测】sha：跨源取首个命中（事实性标记，与结论来源解耦）
  const testedSha = summaryHit?.testedSha ?? mrHit?.testedSha
    ?? (resultSummary ? TESTED_SHA_RE.exec(resultSummary)?.[1] ?? null : null);
  if (chosen) {
    degraded.push('测试结论未结构化（文本推断，仅供参考）');
    return {
      kind: 'text-inferred', verdict: chosen.verdict, text: chosen.line, source,
      testedCommitSha: testedSha ?? null, markers: [chosen.marker],
      degradedNote: notes.length ? notes.join('；') : null,
    };
  }
  const note = resultSummary == null
    ? '结果摘要缺失（交付物引用尚未收敛或最小兜底）'
    : '测试结论未结构化：结果摘要为自由文本，未检出结论标记';
  degraded.push(note);
  return { kind: 'absent', verdict: null, text: null, source: null, testedCommitSha: testedSha ?? null, markers: [], degradedNote: note };
}

/* ---------------- 验收缺口段（契约 §2.5） ---------------- */

interface VisualBatchRow { id: number; batch_no: number; expected_commit_sha: string | null; observed_commit_sha: string | null; anomaly: string | null }
interface VisualJudgmentRow { batch_id: number; scene_key: string; verdict: string }

interface VisualEvidence {
  plan: Awaited<ReturnType<typeof getCurrentVisualPlan>>;
  latestBatch: VisualBatchRow | null;
  judgments: VisualJudgmentRow[];
  summary: Awaited<ReturnType<typeof getVisualSummaryLite>>;
  note: string | null;
}

async function collectVisualEvidence(requirementId: number): Promise<VisualEvidence> {
  try {
    const plan = await getCurrentVisualPlan(requirementId);
    // 批次/判定/摘要独立于当前计划读取（计划可能被墓碑化，但历史入库批次仍是版本一致性证据，契约 §2.6）
    const latestBatch = await queryOne<VisualBatchRow>(
      'SELECT id, batch_no, expected_commit_sha, observed_commit_sha, anomaly FROM visual_acceptance_batch WHERE requirement_id = $1 ORDER BY batch_no DESC LIMIT 1',
      [requirementId]) ?? null;
    const judgments = latestBatch
      ? await query<VisualJudgmentRow>('SELECT batch_id, scene_key, verdict FROM visual_acceptance_judgment WHERE batch_id = $1', [latestBatch.id])
      : [];
    const summary = await getVisualSummaryLite(requirementId);
    return { plan, latestBatch, judgments, summary, note: null };
  } catch {
    return { plan: null, latestBatch: null, judgments: [], summary: null, note: '视觉验收数据查询失败，证据暂不可得' };
  }
}

function collectAcceptanceGaps(
  acceptanceHtml: string | null, visual: VisualEvidence, test: TestConclusionSegment, degraded: string[],
): AcceptanceGapsSegment {
  const notes: string[] = [];
  if (visual.note) notes.push(visual.note);
  if (!visual.plan) degraded.push('无视觉验收场景');

  // 条目切分：htmlToText → 按行（保留编号/列表前缀）
  const lines = htmlToText(acceptanceHtml ?? '').split(/\n+/).map(l => l.trim()).filter(Boolean);
  const parsing: AcceptanceGapsSegment['parsing'] = lines.length === 0 ? 'empty' : lines.length === 1 ? 'single-block' : 'heuristic-lines';
  if (parsing === 'empty') {
    notes.push('验收标准为空或仅含图片，无法切分条目');
    degraded.push('验收标准为空或仅含图片，无法切分条目');
  }
  let capped = lines.slice(0, 50);
  if (lines.length > 50) notes.push(`验收条目超过 50 条，仅展示前 50（共 ${lines.length} 条）`);
  capped = capped.map(l => {
    if (l.length <= 300) return l;
    notes.push('部分验收条目超过 300 字，已截断');
    return l.slice(0, 300);
  });

  // 证据源：视觉 targets（computeSummary 口径：required 非空取 required，否则全部）+ 测试结论 text/markers
  const planItems = visual.plan?.items ?? [];
  const requiredItems = planItems.filter(i => i.required);
  const targets = requiredItems.length > 0 ? requiredItems : planItems;
  const testEvidence: string[] = test.kind !== 'absent'
    ? [test.text ?? '', ...test.markers].filter(Boolean)
    : [];
  const hasEvidenceSource = targets.length > 0 || test.kind !== 'absent';

  const entries: AcceptanceEntry[] = capped.map((text, i) => {
    const coveredBy: AcceptanceEntry['coveredBy'] = [];
    for (const it of targets) {
      if (keywordHit(text, it.name)) coveredBy.push({ kind: 'visual', ref: it.sceneKey, label: it.name });
    }
    for (const kw of testEvidence) {
      if (keywordHit(text, kw)) { coveredBy.push({ kind: 'test', ref: 'testConclusion', label: test.markers[0] ?? '测试结论' }); break; }
    }
    const status: AcceptanceEntry['status'] = coveredBy.length > 0 ? 'covered' : hasEvidenceSource ? 'gap' : 'unknown';
    return { index: i + 1, text, coveredBy, status };
  });

  const requiredScenes: RequiredScene[] = planItems.map(it => {
    const j = visual.judgments.find(x => x.scene_key === it.sceneKey);
    return {
      sceneKey: it.sceneKey, name: it.name, required: !!it.required,
      judgment: j ? j.verdict : null,
      batchNo: visual.latestBatch ? Number(visual.latestBatch.batch_no) : null,
    };
  });

  if (entries.length > 0) notes.push('验收条目为启发式切分；覆盖为关键词启发式匹配，仅供参考');
  return {
    parsing, entries, coverage: 'heuristic-keyword', requiredScenes,
    visualSummary: visual.summary,
    degradedNote: notes.length ? [...new Set(notes)].join('；') : null,
  };
}

/* ---------------- 版本一致性段（契约 §2.6，三态，绝不默认一致） ---------------- */

async function collectVersionConsistency(
  mergedCommits: MergedCommitItem[], pushEvents: PushEventItem[], visual: VisualEvidence,
): Promise<VersionConsistencySegment> {
  // delivered 优先级：in-window merged MR mergedRevision（首个非空）→ 窗口内最新 push → null（baseline 不作 delivered）
  const mrSha = mergedCommits.find(c => c.commitSha)?.commitSha ?? null;
  const pushSha = pushEvents.length > 0 ? pushEvents[pushEvents.length - 1].commitSha : null;
  const delivered = mrSha
    ? { commitSha: mrSha, source: 'mr-merged' as const, label: 'MR 合并提交' }
    : pushSha
      ? { commitSha: pushSha, source: 'push-event' as const, label: '时间窗内默认分支提交（启发式）' }
      : { commitSha: null, source: null, label: null };

  // verificationEnv：self.env==='verification' ? self : peer（reachable && version）；commitSha='unknown' → null
  const ev = await getEnvVersions();
  const info = ev.self.env === 'verification' ? ev.self : (ev.peer.reachable && ev.peer.version ? ev.peer.version : null);
  const envSha = info && info.commitSha !== 'unknown' ? info.commitSha : null;
  const verificationEnv = {
    commitSha: envSha,
    env: info ? info.env : (ev.peer.env ?? null),
    reachable: info != null,
    detail: info ? null : (ev.peer.detail ?? '验证环境版本不可得'),
  };

  // visualBatch：最新批次 expected/observed（ingest 口径）；mismatch 三态（expected=null → null，不妄断）
  const b = visual.latestBatch;
  const visualBatch = b ? {
    batchNo: Number(b.batch_no),
    expectedCommitSha: b.expected_commit_sha ?? null,
    observedCommitSha: b.observed_commit_sha ?? null,
    mismatch: b.expected_commit_sha == null ? null : (b.observed_commit_sha != null && b.expected_commit_sha !== b.observed_commit_sha),
  } : null;

  const notes: string[] = [];
  let state: VersionConsistencySegment['state'];
  const envMismatch = delivered.commitSha != null && envSha != null && delivered.commitSha !== envSha;
  if (visualBatch?.mismatch === true || envMismatch) {
    state = 'inconsistent';
    if (envMismatch) notes.push(`交付版本 ${delivered.commitSha}（${delivered.label}）与验证环境版本 ${envSha}（${verificationEnv.env}）不一致`);
    if (visualBatch?.mismatch === true) notes.push(`视觉入库批次期望 ${visualBatch.expectedCommitSha}，实测 ${visualBatch.observedCommitSha}`);
  } else if (delivered.commitSha != null && envSha != null && delivered.commitSha === envSha) {
    // 上一分支已排除 visualBatch.mismatch===true 与交付/环境不一致，此处即「两侧相等且视觉无 mismatch」
    state = 'consistent';
    notes.push(`交付版本与验证环境版本一致（${delivered.commitSha.slice(0, 7)}）`);
  } else {
    state = 'unknown';
    if (!verificationEnv.reachable) notes.push(`验证环境版本不可达（${verificationEnv.detail}）`);
    else if (envSha == null) notes.push('验证环境版本未知（commitSha 缺失）');
    if (delivered.commitSha == null) notes.push('交付版本缺失（无 MR 合并提交且窗口内无提交事件）');
    if (visualBatch && visualBatch.expectedCommitSha == null) notes.push('视觉入库批次期望版本未设定，不作一致性断言');
  }
  return { state, delivered, verificationEnv, visualBatch, note: notes.length ? notes.join('；') : null };
}

/* ---------------- 结论段（契约 §2.7，永不自动判通过） ---------------- */

const VERDICT_ZH: Record<TestVerdict, string> = { pass: '通过', fail: '不通过', blocked: '受阻', 'needs-change': '需修改', unknown: '未知' };

function buildConclusion(
  commits: CommitsSegment, mr: MergeRequestsSegment, builds: BuildsSegment, test: TestConclusionSegment,
): EvidenceConclusion {
  const missing: string[] = [];
  if (!(commits.merged.length > 0 || commits.pushEvents.length > 0)) missing.push('提交');
  if (!mr.items.some(i => i.inWindow && i.state === 'merged' && i.mergedRevision != null)) missing.push('MR');
  if (!(builds.items.length > 0)) missing.push('构建');
  if (!(test.kind !== 'absent' && test.verdict != null && test.verdict !== 'unknown')) missing.push('测试结论');
  if (missing.length > 0) return { verdict: 'insufficient-evidence', missing, text: '证据不足，不可判通过' };
  return {
    verdict: 'evidence-present', missing: [],
    text: `关键证据齐备；测试结论：${VERDICT_ZH[test.verdict ?? 'unknown']}。验收以人工判定为准`,
  };
}

/* ---------------- 聚合入口 ---------------- */

/** 轮级证据聚合（纯只读）。轮次不存在 → undefined（路由层映射 404「第 N 轮不存在」，getRoundDto 先例）。
 *  上游可预期失败段内降级恒 200；仅非预期内部错误向上抛（全局 handler 500）。 */
export async function getRoundEvidence(requirementId: number, roundNo: number): Promise<EvidenceDto | undefined> {
  const rounds = await listRoundRows(requirementId);
  const round = rounds.find(r => Number(r.round_no) === roundNo);
  if (!round) return undefined;
  const reqRow = await findRequirement(String(requirementId));
  if (!reqRow) throw new Error(`需求 ${requirementId} 不存在（聚合期间被删除）`);
  const projectId = Number(reqRow.project_id);
  const code = String(reqRow.code);

  const degraded: string[] = [];
  const now = new Date().toISOString();
  const startedAt = iso(round.started_at);
  const next = rounds.find(r => Number(r.round_no) > roundNo && r.started_at != null);
  const window: EvidenceWindow | null = startedAt == null ? null : {
    from: startedAt,
    to: next ? iso(next.started_at)! : now,
    toIsNow: !next,
  };
  if (window == null) degraded.push(WINDOW_MISSING_NOTE);
  if (round.status === 'running' || round.status === 'pending') degraded.push('本轮进行中，证据随收敛更新');

  // deliverableRefs 收敛状态（null=未收敛；最小兜底=收敛失败）
  const refs = round.deliverable_refs;
  if (refs == null) {
    degraded.push('交付物引用尚未收敛');
  } else if (Object.keys(refs).every(k => k === 'channel' || k === 'taskId')) {
    degraded.push('交付物引用最小兜底（收敛失败），结果摘要缺失');
  }
  if (round.channel === 'solo') {
    degraded.push('单兵轮：无团队结果附件（resultFileRefs），测试结论取自单兵结果文本');
  }

  // MR（权威锚点）→ 提交 → 构建 → 测试结论 → 视觉/验收 → 版本一致性 → 结论
  const mr = await collectMergeRequests(projectId, code, window);
  if (mr.segment.degradedNote) degraded.push(mr.segment.degradedNote);
  const commits = await collectCommits(round, projectId, window, mr.mergedCommits, degraded);
  if (commits.degradedNote) degraded.push(commits.degradedNote);
  const builds = await collectBuilds(projectId, window, mr.mergeTimes);
  if (builds.degradedNote) degraded.push(builds.degradedNote);
  const testConclusion = collectTestConclusion(round, mr.segment.items, degraded);
  const visual = await collectVisualEvidence(requirementId);
  const acceptanceGaps = collectAcceptanceGaps(reqRow.acceptance ?? null, visual, testConclusion, degraded);
  const versionConsistency = await collectVersionConsistency(mr.mergedCommits, commits.pushEvents, visual);
  if (!versionConsistency.verificationEnv.reachable && versionConsistency.verificationEnv.detail) {
    degraded.push(`验证环境版本不可达（${versionConsistency.verificationEnv.detail}）`);
  }
  const conclusion = buildConclusion(commits, mr.segment, builds, testConclusion);

  return {
    roundNo: Number(round.round_no),
    channel: round.channel,
    status: round.status,
    scope: round.scope,
    origin: round.input_snapshot?.origin === 'continue-modify' ? 'continue-modify' : 'dispatch',
    taskId: round.task_id ?? null,
    teamName: round.team_name ?? null,
    startedAt,
    finishedAt: iso(round.finished_at),
    window,
    degraded: [...new Set(degraded)],
    commits,
    mergeRequests: mr.segment,
    builds,
    testConclusion,
    acceptanceGaps,
    versionConsistency,
    conclusion,
    generatedAt: now,
  };
}
