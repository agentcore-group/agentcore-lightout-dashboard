/**
 * 需求文本 → 涉及的代码库（设计 docs/design/2026-12-23-create-req-repo-footprint.md §6）：
 * 把检索命中按仓库目录汇总为「仓库证据」，判断哪些仓库是本需求预计要改的，并渲染下发提示词的【项目绑定代码库】段。
 * 纯函数、零依赖：不访问数据库与代码图谱，探针可注入合成命中数据。
 *
 * 判定依据是「最强单词证据」而不是文件得分合计：需求文本里的通用词（需求、service、创建…）会在每个仓库的注释里
 * 大量命中，合计会把所有仓库都抬高；而真正能定位仓库的是个别有区分度的词（函数名、文件名、业务名词）集中命中在哪个仓库。
 */

export type RepoTier = 'core' | 'related';

export interface TermHitInput { term: string; hits: Array<{ filePath: string; score: number }> }
export interface RepoDirInput { key: string; name: string; dir: string }

export interface RepoEvidence {
  key: string;
  name: string;
  dir: string;
  /** 最强单词证据（归一化到 0–5 左右） */
  best: number;
  /** 标识符类词（函数名、文件名等 ASCII 词）给出的最强单词证据 */
  identifierBest: number;
  /** 命中的文件数 */
  fileCount: number;
  /** 依据文件（仓库内相对路径，按累计证据降序） */
  topFiles: Array<{ path: string; score: number }>;
}

/** 每个词在每个仓库内最多计入的命中数：仓库越大泛词命中越多，封顶后体量不再抬高证据 */
const HITS_PER_REPO_TERM = 5;
/** 分段词降权系数：由路径 / 文件名 / 中划线标识符拆出的片段（如 views-requirements.js 的 requirements）区分度低 */
const SEGMENT_FACTOR = 0.25;
/** 泛化词过滤：命中文件超过全部文件约一半的词不参与（与依赖分析 idf < 0.6 同口径） */
const MIN_IDF = 0.6;
/** 标识符类词：ASCII、长度 ≥ 6、不是分段词 */
const IDENTIFIER_MIN_LENGTH = 6;
/** 收窄门槛：最强单词证据的绝对下限 */
export const MIN_TOP_EVIDENCE = 2.5;
/** 没有任何标识符类证据时，最强单词证据需要达到的更高门槛 */
export const MIN_TEXT_ONLY_EVIDENCE = 3.5;
/** 标识符类证据达到该值即视为有明确的代码定位 */
export const MIN_IDENTIFIER_EVIDENCE = 1.5;
/** 证据达到最强仓库的该比例才列入涉及范围 */
export const INVOLVED_RATIO = 0.5;
/** 达到最强仓库的该比例标为「预计需要修改」，否则标为「可能涉及」 */
export const CORE_RATIO = 0.8;
/** 每个仓库保留的依据文件数 */
export const TOP_FILES_PER_REPO = 5;

const round2 = (n: number): number => Number(n.toFixed(2));

/** term 是否为由路径 / 文件名 / 中划线标识符拆出的片段（如 views-requirements.js 拆出的 requirements） */
function isSegment(term: string, fullTokens: ReadonlySet<string>): boolean {
  for (const f of fullTokens) {
    if (f !== term && f.split(/[-_/:.]+/).includes(term)) return true;
  }
  return false;
}

/** 汇总检索命中为各仓库的证据；只返回有命中的仓库，按最强单词证据降序（同分按名称升序） */
export function rankReposByEvidence(
  search: ReadonlyArray<TermHitInput>, repos: ReadonlyArray<RepoDirInput>, fileCount: number,
): RepoEvidence[] {
  const dirs = repos.filter(r => r.dir).map(r => ({ ...r, prefix: r.dir + '/' }))
    .sort((a, b) => b.prefix.length - a.prefix.length);
  if (!dirs.length) return [];
  const fullTokens = new Set(search.map(s => s.term).filter(t => /[-_/:.]/.test(t)));
  const repoOf = (path: string): RepoDirInput | undefined => dirs.find(d => path.startsWith(d.prefix));
  const logN = Math.log(Math.max(fileCount, 2));
  const acc = new Map<string, { best: number; identifierBest: number; files: Map<string, number> }>();
  const slot = (key: string) => {
    let s = acc.get(key);
    if (!s) { s = { best: 0, identifierBest: 0, files: new Map() }; acc.set(key, s); }
    return s;
  };
  for (const { term, hits } of search) {
    if (!hits.length) continue;
    const files = new Set(hits.map(h => h.filePath));
    const idf = Math.log(fileCount / (1 + files.size));
    if (idf < MIN_IDF) continue;
    const segment = isSegment(term, fullTokens);
    const weight = idf / logN * (segment ? SEGMENT_FACTOR : 1);
    const identifier = !segment && /^[a-z][a-z0-9._/-]*$/.test(term) && term.length >= IDENTIFIER_MIN_LENGTH;
    const byRepo = new Map<string, number[]>();
    for (const h of hits) {
      const repo = repoOf(h.filePath);
      if (!repo) continue;
      const w = weight * (1 + Math.min(h.score, 5) / 5) / Math.sqrt(files.size);
      const ws = byRepo.get(repo.key) ?? [];
      ws.push(w);
      byRepo.set(repo.key, ws);
      const s = slot(repo.key);
      s.files.set(h.filePath, (s.files.get(h.filePath) ?? 0) + w);
    }
    for (const [key, ws] of byRepo) {
      const mass = [...ws].sort((a, b) => b - a).slice(0, HITS_PER_REPO_TERM).reduce((sum, w) => sum + w, 0);
      const s = slot(key);
      s.best = Math.max(s.best, mass);
      if (identifier) s.identifierBest = Math.max(s.identifierBest, mass);
    }
  }
  const out: RepoEvidence[] = [];
  for (const d of dirs) {
    const s = acc.get(d.key);
    if (!s || s.best <= 0) continue;
    out.push({
      key: d.key, name: d.name, dir: d.dir, best: round2(s.best), identifierBest: round2(s.identifierBest),
      fileCount: s.files.size,
      topFiles: [...s.files.entries()].map(([path, score]) => ({ path: path.slice(d.dir.length + 1), score: round2(score) }))
        .sort((x, y) => y.score - x.score || (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))
        .slice(0, TOP_FILES_PER_REPO),
    });
  }
  return out.sort((a, b) => b.best - a.best || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export interface RepoScopeDecision {
  narrowed: boolean;
  /** 已纳入分析的仓库全部涉及 */
  allInvolved: boolean;
  /** 涉及的仓库（含档位），按证据降序 */
  involved: Array<RepoEvidence & { tier: RepoTier }>;
  /** 未收窄的中文原因 */
  reason: string;
}

/**
 * 根据仓库证据判断能否只列涉及的代码库：
 * 1. 最强单词证据不足，或证据只来自非标识符词且不够强 → 不收窄（词面证据太弱，列全部更稳妥）；
 * 2. 否则涉及范围 = 证据不低于最强仓库一半的仓库；范围等于全部仓库时标记 allInvolved。
 * repoCount 为参与分析的仓库数。
 */
export function decideRepoScope(ranked: ReadonlyArray<RepoEvidence>, repoCount: number): RepoScopeDecision {
  const top = ranked[0]?.best ?? 0;
  const reason = '未能从需求标题与描述中定位到明确的代码';
  if (top < MIN_TOP_EVIDENCE) return { narrowed: false, allInvolved: false, involved: [], reason };
  const identifierTop = Math.max(0, ...ranked.map(r => r.identifierBest));
  if (top < MIN_TEXT_ONLY_EVIDENCE && identifierTop < MIN_IDENTIFIER_EVIDENCE) {
    return { narrowed: false, allInvolved: false, involved: [], reason };
  }
  const involved = ranked.filter(r => r.best >= INVOLVED_RATIO * top)
    .map(r => ({ ...r, tier: (r.best >= CORE_RATIO * top ? 'core' : 'related') as RepoTier }));
  return { narrowed: true, allInvolved: involved.length >= repoCount, involved, reason: '' };
}

/* ---------- 下发提示词【项目绑定代码库】段 ---------- */

/** 项目绑定仓库（实例快照条目，字段与 buildRepoContext 现状读取一致） */
export interface RepoContextItem { id?: string | number; name?: string; defaultBranch?: string; webUrl?: string; webPageUrl?: string }

export interface RepoScopeRepo { repoId: string; tier: RepoTier }

/** 定位结果：narrowed=true 时 repos 为涉及的仓库；否则 reason 为未收窄原因（写入提示词） */
export interface RepoScope {
  narrowed: boolean;
  allInvolved: boolean;
  reason: string | null;
  repos: RepoScopeRepo[];
  excluded: Array<{ name: string }>;
}

/** 详细列出的字符预算：逐行累加，超出后其余仓库只写名称（约 18 个仓库） */
export const REPO_DETAIL_CHARS = 2_400;
/** 只写名称的仓库数上限 */
export const REPO_NAMES_MAX = 100;

export const REPO_SECTION_HEAD = '【项目绑定代码库】需求涉及代码改动时优先在这些仓库中定位；克隆/读写请使用你已配置的代码平台工具（MCP/CLI），本任务不携带凭证。';
const REPO_TOOL_CLAUSE = '克隆/读写请使用你已配置的代码平台工具（MCP/CLI），本任务不携带凭证。如与【验收标准】中的代码库范围不一致，以【验收标准】为准。';

/**
 * 渲染【项目绑定代码库】段。
 * scope=null：现状格式（详细行 + 超出预算的仓库只写名称）。
 * scope.narrowed：只列涉及的仓库（预计需要修改在前、可能涉及在后），其余只写数量；未纳入代码分析的仓库点名说明。
 * 未收窄：现状格式 + 一行原因，并注明以下为项目全部代码库。
 */
export function renderRepoContext(args: {
  items: RepoContextItem[]; prefix: string; label: string; scope: RepoScope | null;
}): string {
  const { items, prefix, label, scope } = args;
  const line = (r: RepoContextItem): string => {
    const head = `- ${r.name || 'id=' + r.id}（${label} id=${r.id}，默认分支 ${r.defaultBranch || '未知'}）`;
    const url = r.webPageUrl || r.webUrl;
    return url ? `${head}\n  主页：${url}` : head;
  };
  if (scope?.narrowed) {
    const byId = new Map(items.map(r => [prefix + String(r.id), r]));
    const picked = scope.repos.map(s => ({ tier: s.tier, item: byId.get(s.repoId) })).filter(x => x.item);
    if (picked.length) {
      const core = picked.filter(x => x.tier === 'core');
      const related = picked.filter(x => x.tier === 'related');
      const lines: string[] = [];
      if (core.length) { lines.push('预计需要修改：'); for (const x of core) lines.push(line(x.item!)); }
      if (related.length) { lines.push('可能涉及（按需修改）：'); for (const x of related) lines.push(line(x.item!)); }
      const head = (scope.allInvolved
        ? `本需求预计涉及${scope.excluded.length ? '已纳入代码分析的' : '项目'}全部 ${picked.length} 个代码库，请优先在其中定位改动。`
        : `本需求预计需要修改以下代码库，请优先在其中定位改动；项目其余 ${items.length - picked.length} 个代码库预计无需修改，如无必要请勿改动，确需改动时请在执行结果中说明原因。`);
      if (scope.excluded.length) {
        lines.push(`另有 ${scope.excluded.length} 个代码库未纳入代码分析，未参与定位，请自行判断是否需要改动：${scope.excluded.map(x => x.name).join('、')}。`);
      }
      return ['【项目绑定代码库】根据代码图谱对需求标题与描述的分析，' + head + REPO_TOOL_CLAUSE, ...lines].join('\n');
    }
  }
  const lines: string[] = [];
  if (scope && !scope.narrowed && scope.reason) {
    lines.push(`（未能按代码图谱定位本需求涉及的代码库：${scope.reason}，以下为项目全部代码库）`);
  }
  let used = 0;
  let i = 0;
  for (; i < items.length; i++) {
    const l = line(items[i]);
    if (i > 0 && used + l.length > REPO_DETAIL_CHARS) break;
    lines.push(l);
    used += l.length;
  }
  const rest = items.slice(i);
  if (rest.length) {
    const names = rest.slice(0, REPO_NAMES_MAX).map(r => r.name || 'id=' + r.id).join('、');
    lines.push(`- 其余 ${rest.length} 个代码库（仅名称）：${names}${rest.length > REPO_NAMES_MAX ? `…（另有 ${rest.length - REPO_NAMES_MAX} 个略）` : ''}`);
  }
  return [REPO_SECTION_HEAD, ...lines].join('\n');
}
