import { existsSync, readFileSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { query, queryOne } from '../db/pool';
import { config } from '../config';
import { codegraph, type SearchHit } from '../adapters/codegraph';
import { projectCodeRoot, refreshProjectIndex } from './code-index-service';
import { extractTerms, plainText } from './text-terms';
// REQ-2026-1724（D4）：续轮上下文组装消费（全部函数级运行期引用，模块顶层零跨模块调用）
import { htmlToText } from './html-text';
import { listRoundRows } from './requirement-round-service';
import { getRequirementDeliverables } from './requirement-deliverables-service';
import { getVisualSummaryLite } from './visual-acceptance-service';

/**
 * 起草上下文服务（REQ-2026-1520，契约 = docs/design/2026-12-15-req-2026-1520-draft-code-context-and-overlap-prefilter.md §1/§2）：
 * A. buildDraftCodeContext —— 索引 ready 才注入【代码现状】块（免 clone）：绝不现场建索引（不调用 ensureIndexForAnalysis），
 *    索引未建/引擎不可用/磁盘丢失/零命中/异常/超 3s 预算 → null（prompt 不含该块，行为与现状完全一致）；
 *    stale 复用依赖分析同口径 fire-and-forget 后台刷新（refreshProjectIndex 既有单飞），块内标注索引时间。
 * B. rankOverlapCandidates —— 词面粗筛（idf 加权余弦、标题 term ×2、mention 置顶），供两段式重合注入；
 *    粗筛为词面相似度而非语义判定，最终重合度仍由起草 Agent 语义复核（REQ-2026-1440 契约口径不变）。
 * 硬约束：零 DDL（新增查询全部只读）、不写业务表、不新增定时器（预算 setTimeout 一次性/unref/settle 即 clear）、
 * 注入块不携带任何凭证/base64 图片内容（敏感文件跳过 + 长 base64 行占位）。
 */

/* ---------- 常量（契约 §1.1/§2.1 定值，不开放请求参数） ---------- */

/** 代码现状取数总预算（任务书 C：新增耗时预算 1-3s，取上限 3s；超时返回 null 降级，绝不阻塞起草） */
export const CODE_CONTEXT_BUDGET_MS = 3_000;
/** 【代码现状】块总字符预算（任务书 A：≤6000 超限截断） */
export const CODE_BLOCK_MAX_CHARS = 6_000;
/** 逐词检索每词命中上限（与依赖分析 SEARCH_LIMIT 同值，requirement-dependency-service.ts） */
const DRAFT_SEARCH_LIMIT = 40;
/** 检索词上限（超长 idea 防御：按词长降序保留区分度高的片段，同长按提取序；典型 idea 经噪声过滤后 <50 词） */
const DRAFT_SEARCH_MAX_TERMS = 120;
/** 注入文件数上限 / 符号数上限（任务书 A：top6 文件 + top8 符号） */
const TOP_FILES = 6;
const TOP_SYMBOLS = 8;
/** 每文件片段数上限 / 每段行数上限（任务书 A：每文件 ≤2 段、每段 ≤15 行） */
const MAX_SEGMENTS_PER_FILE = 2;
const MAX_SEGMENT_LINES = 15;
/** 片段上下文：hit.startLine-3 ~ hit.endLine+2（任务书 A） */
const SNIPPET_BEFORE = 3;
const SNIPPET_AFTER = 2;
/** 单行内容截断宽度（控预算；超长行截断加 …） */
const LINE_CLIP = 160;
/** 路径/名称/仓库/分支截断宽度（控预算） */
const PATH_CLIP = 160;
const SYMBOL_NAME_CLIP = 80;
const REPO_NAME_CLIP = 60;
const BRANCH_CLIP = 32;
/** 仓库行最多列出个数（超出附「另有 N 个仓库未列出」行） */
const MAX_REPO_LINES = 4;
/** 片段读取单文件字节上限（跳过超大文件，防读入打包产物） */
const MAX_SNIPPET_FILE_BYTES = 1024 * 1024;
/** 长 base64 行防御阈值（≥120 字符的裸 base64 行整行替换为占位说明，红线：注入块不携带 base64 图片内容） */
const BASE64_LINE_RE = /^[A-Za-z0-9+/]{120,}={0,2}$/;

/** 粗筛阈值（设计值，TL 评审可调）：词面余弦过阈值才入候选；召回优先——误报仅多 ≤8 条语义复核，
 *  漏报由「总表明显重合可补充列入」指令兜底；mention 不受阈值约束 */
export const OVERLAP_COSINE_THRESHOLD = 0.10;
/** 候选条数上限（任务书 B：top8） */
export const OVERLAP_TOP_CANDIDATES = 8;
/** 标题 term 权重倍数 / 共享词个数与截断宽度（SHARED_WORDS_CLIP 导出供渲染侧同值使用，防口径漂移） */
const TITLE_TERM_WEIGHT = 2;
const SHARED_WORDS_MAX = 4;
export const SHARED_WORDS_CLIP = 20;

/** 注入清单行形状（与 requirement-draft-service 的 ExistingReqRow 结构兼容，结构化类型避免跨模块私有类型依赖） */
export type ExistingReqRowLike = { code: string; title: string; status: string; description: string };

export interface OverlapCandidate {
  /** 命中行（与注入清单行同形状：code/title/status/description） */
  row: ExistingReqRowLike;
  /** idf 加权余弦 0–1（mention 条也有真实值；渲染列用「引用置顶」） */
  score: number;
  /** idea 文本含该需求编号（大小写不敏感，口径同 requirement-dependency-service.ts mention 信号） */
  mention: boolean;
  /** 共享词 top4（idf 降序）；空数组渲染「无」 */
  shared: string[];
}

/** 仓库元数据行（只读 SELECT project_code_repo；块内仅名称/sha/分支，不含克隆 URL/凭证） */
interface RepoMetaRow { name: string; head_sha: string; branch: string }

/** 截断 helper：超长截断加省略号（与 requirement-draft-service clip 同口径） */
function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/* ---------- A. 代码现状块（契约 §1.2-§1.6） ---------- */

/** 代码现状块：任何失败/未就绪/零命中/超预算 → null（prompt 不含该块，行为与现状完全一致）；绝不抛出 */
export async function buildDraftCodeContext(projectId: number, idea: string): Promise<string | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const work = buildDraftCodeContextInner(projectId, idea);
    work.catch(() => undefined); // race 落败后 inner 仍可能 reject：挂 no-op catch 防 unhandled rejection
    const budget = new Promise<null>(res => {
      timer = setTimeout(() => res(null), CODE_CONTEXT_BUDGET_MS);
      timer.unref?.();
    });
    return await Promise.race([work, budget]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 取数序列（契约 §1.2）：任一「→ null」分支立即返回，不做后续步骤；绝不现场建索引、绝不等待后台刷新 */
async function buildDraftCodeContextInner(projectId: number, idea: string): Promise<string | null> {
  // 1. 索引就绪检查：行不存在或 indexed_at 为 NULL → null（索引未建绝不现场建索引，起草不被索引阻塞）
  const idx = await queryOne<{ indexed_at: Date | string | null }>(
    'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx || !idx.indexed_at) return null;
  // 2. 引擎可用性（ping 结果适配器内缓存 10 分钟）
  const ping = await codegraph.ping();
  if (!ping.available) return null;
  // 3. 磁盘就绪：覆盖「DB 记录 ready 但 Pod 重建后磁盘丢失」场景
  const root = projectCodeRoot(projectId);
  if (!existsSync(root)) return null;
  const status = await codegraph.status(root);
  if (!status.initialized || status.fileCount <= 0) return null;
  // 4. stale 后台刷新（fire-and-forget，不等待）：与 ensureIndexForAnalysis 同口径（2×刷新间隔）；
  //    复用 refreshProjectIndex 同项目单飞；本次注入仍用现有索引，块内标注索引时间与滞后注记
  const indexedAtMs = new Date(idx.indexed_at).getTime();
  const stale = Date.now() - indexedAtMs > config.codeIndexRefreshIntervalMs * 2;
  if (stale) void refreshProjectIndex(projectId, 'analyze').catch(() => undefined);
  // 5. 检索词（共享模块，与依赖分析同口径）；超长 idea 按词长降序截断
  let terms = extractTerms(plainText(idea));
  if (!terms.length) return null;
  if (terms.length > DRAFT_SEARCH_MAX_TERMS) {
    terms = terms.map((t, i) => ({ t, i }))
      .sort((a, b) => b.t.length - a.t.length || a.i - b.i)
      .slice(0, DRAFT_SEARCH_MAX_TERMS).map(x => x.t);
  }
  // 6. 检索（worker 共享、按 root 排队）；路径安全（契约 §1.4）：解析后越出索引根的 hit 整体剔除
  //    （防索引异常数据穿越，符号/片段同口径；真实索引只含根下文件，此为零行为影响的防御加固）
  const rootAbs = resolve(root);
  const termHits = (await codegraph.search(root, terms, DRAFT_SEARCH_LIMIT))
    .map(t => ({ term: t.term, hits: t.hits.filter(h => resolve(join(root, h.filePath)).startsWith(rootAbs + sep)) }));
  const hitsByTerm = new Map(termHits.map(t => [t.term, t.hits]));
  if (!termHits.some(t => t.hits.length > 0)) return null;
  // 7. idf 加权聚合（buildFootprint 同款公式）→ top6 文件 + top8 符号
  const { files, symbols } = aggregateHits(hitsByTerm, Math.max(status.fileCount, 1));
  if (!files.length && !symbols.length) return null;
  // 8/9. 片段读取 + 预算渲染（仓库元数据只读查询）
  const repos = await query<RepoMetaRow>(
    'SELECT name, head_sha, branch FROM project_code_repo WHERE project_id = $1 AND enabled = true ORDER BY id',
    [projectId]);
  return renderCodeContextBlock({
    root, indexedAtIso: new Date(idx.indexed_at).toISOString(), stale, repos, files, symbols, hitsByTerm,
  });
}

/** 聚合结果：文件/符号均按加权分降序（确定性 tie-break） */
interface AggFile { path: string; score: number }
interface AggSymbol extends SearchHit { score: number }

/** idf 加权聚合（契约 §1.3）：与 buildFootprint（requirement-dependency-service.ts）逐行同款公式；
 *  注入口径取绝对 top-N（不做 CORE_FILE_RATIO/STRONG_NODE_RATIO 比例过滤），保证上限语义可由探针断言 */
function aggregateHits(hitsByTerm: Map<string, SearchHit[]>, fileCount: number): { files: AggFile[]; symbols: AggSymbol[] } {
  const fileScore = new Map<string, number>();
  const nodeScore = new Map<string, AggSymbol>();
  for (const hits of hitsByTerm.values()) {
    if (!hits.length) continue;
    const files = new Set(hits.map(h => h.filePath));
    // 词的区分度：命中文件越多越泛化；过于泛化的词（几乎处处出现）不参与定位
    const idf = Math.log(fileCount / (1 + files.size));
    if (idf < 0.6) continue;
    for (const h of hits) {
      const weight = idf * (1 + Math.min(h.score, 5) / 5) / Math.sqrt(files.size);
      fileScore.set(h.filePath, (fileScore.get(h.filePath) ?? 0) + weight);
      const prev = nodeScore.get(h.id);
      nodeScore.set(h.id, { ...h, score: (prev?.score ?? 0) + weight });
    }
  }
  const files = [...fileScore.entries()].map(([path, score]) => ({ path, score }))
    .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .slice(0, TOP_FILES);
  const symbols = [...nodeScore.values()]
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, TOP_SYMBOLS);
  return { files, symbols };
}

/** 片段（行号为文件真实行号，drafter 可直接引用为 文件:行号） */
interface Snippet { start: number; end: number; lines: Array<{ n: number; text: string }> }

/** 片段读取（契约 §1.4）：路径安全/敏感文件跳过/大小上限/段选取 ≤2 段互不重叠/每段 ≤15 行/行宽 clip/base64 行占位；
 *  任何读取失败跳过该文件片段（符号行仍可注入） */
function readFileSnippets(root: string, filePath: string, hits: SearchHit[]): Snippet[] {
  // 路径安全：必须位于索引根目录之下（防索引异常数据穿越）
  const abs = resolve(join(root, filePath));
  if (!abs.startsWith(resolve(root) + sep)) return [];
  // 敏感文件跳过（红线防御；索引只含 git 跟踪文件，.env 本不入库，此为双保险）
  const base = filePath.split('/').pop() ?? '';
  if (base === '.env' || base.startsWith('.env.') || /\.(pem|key|p12)$/.test(base)) return [];
  let content: string;
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > MAX_SNIPPET_FILE_BYTES) return [];
    content = readFileSync(abs, 'utf8');
  } catch {
    return [];
  }
  const fileLines = content.split('\n');
  // 候选 hit：按 id 去重，score 降序（同分 startLine 升序）
  const byId = new Map<string, SearchHit>();
  for (const h of hits) if (!byId.has(h.id)) byId.set(h.id, h);
  const sorted = [...byId.values()].sort((a, b) => b.score - a.score || a.startLine - b.startLine);
  const picked: Array<{ start: number; end: number }> = [];
  const out: Snippet[] = [];
  for (const h of sorted) {
    if (out.length >= MAX_SEGMENTS_PER_FILE) break;
    const start = Math.max(1, h.startLine - SNIPPET_BEFORE);
    let end = h.endLine + SNIPPET_AFTER;
    if (end - start + 1 > MAX_SEGMENT_LINES) end = start + MAX_SEGMENT_LINES - 1;
    if (end < start || start > fileLines.length) continue;
    end = Math.min(end, fileLines.length);
    // 与已选段相交的 hit 跳过（贪心取前 2 个扩展后互不重叠的段）
    if (picked.some(p => start <= p.end && end >= p.start)) continue;
    picked.push({ start, end });
    const lines: Array<{ n: number; text: string }> = [];
    for (let n = start; n <= end; n++) {
      const raw = fileLines[n - 1] ?? '';
      const text = BASE64_LINE_RE.test(raw) ? '（长 base64 行已省略）' : clip(raw, LINE_CLIP);
      lines.push({ n, text });
    }
    out.push({ start, end, lines });
  }
  return out;
}

/** 【代码现状】块渲染（契约 §1.5 逐字模板 + §1.6 预算截断）：
 *  单元顺序 = 头行 → 仓库行（≤4）→ 符号题头 + top8 符号行 → 文件题头 → 逐文件（文件行 + ≤2 段）；
 *  预留截断注记后按序累加，放不下即停止并追加注记；未截断不输出注记；最终块长 ≤6000 硬上限 */
function renderCodeContextBlock(args: {
  root: string; indexedAtIso: string; stale: boolean; repos: RepoMetaRow[];
  files: AggFile[]; symbols: AggSymbol[]; hitsByTerm: Map<string, SearchHit[]>;
}): string {
  const truncNote = '（本块受 6000 字符预算限制，其余文件/片段已截断；证据不足时按工作流补充调查，未核实判断标注「未核实」。）';
  // 头行自带免 clone 显式指令（QA 验证期云端旧指令下尽力驱动，契约的一部分不得删改）
  const head = `【代码现状】BFF 注入的项目代码证据（来源：本地代码索引，免 clone；请优先以本块为代码现状依据，不 clone 全仓，仅当证据不足时少量补充调查）。索引时间：${args.indexedAtIso}${args.stale ? '（索引可能滞后，已触发后台刷新）' : ''}`;
  const repoLines = args.repos.slice(0, MAX_REPO_LINES).map(r =>
    `- 仓库：${clip(r.name, REPO_NAME_CLIP)}@${r.head_sha || '-'}/${clip(r.branch || '-', BRANCH_CLIP)}`);
  if (args.repos.length > MAX_REPO_LINES) repoLines.push(`- （另有 ${args.repos.length - MAX_REPO_LINES} 个仓库未列出）`);
  // 渲染单元（每单元一行或多行片段块）
  const units: string[] = [];
  if (args.symbols.length > 0) {
    units.push(`相关符号（top ${args.symbols.length}，按相关度降序）：`);
    for (const s of args.symbols) {
      units.push(`- ${clip(s.name, SYMBOL_NAME_CLIP)}（${s.kind}）${clip(s.filePath, PATH_CLIP)}:${s.startLine}-${s.endLine}`);
    }
  }
  if (args.files.length > 0) {
    units.push(`相关文件与片段（top ${args.files.length} 文件，每文件 ≤2 段、每段 ≤15 行；行号为文件真实行号，可直接引用）：`);
    const allHits = [...args.hitsByTerm.values()].flat();
    for (const f of args.files) {
      units.push(`◆ ${clip(f.path, PATH_CLIP)}（相关度 ${f.score.toFixed(2)}）`);
      const snippets = readFileSnippets(args.root, f.path, allHits.filter(h => h.filePath === f.path));
      for (const seg of snippets) {
        units.push(`  [片段 ${seg.start}-${seg.end}]\n` + seg.lines.map(l => `  ${l.n}: ${l.text}`).join('\n'));
      }
    }
  }
  // 预算累加（头行/仓库行优先保障；预留截断注记 + 换行）
  let out = [head, ...repoLines].join('\n');
  let truncated = false;
  const limit = CODE_BLOCK_MAX_CHARS - truncNote.length - 1;
  for (const u of units) {
    if (out.length + 1 + u.length <= limit) out += '\n' + u;
    else { truncated = true; break; }
  }
  if (truncated) out += '\n' + truncNote;
  return out;
}

/* ---------- B. 词面粗筛（契约 §2.1）：同步纯函数，探针可注入合成 rows ---------- */

/** 向量模长 */
function norm(v: Map<string, number>): number {
  let s = 0;
  for (const w of v.values()) s += w * w;
  return Math.sqrt(s);
}

/** 词面粗筛（非语义判定）：idf 加权余弦（标题 term ×2）、mention 置顶、阈值过滤取 top8、附共享词。
 *  空 idea（仅图起草）/空 rows → []；最终重合度仍由起草 Agent 语义复核（REQ-2026-1440 口径不变） */
export function rankOverlapCandidates(idea: string, rows: ReadonlyArray<ExistingReqRowLike>): OverlapCandidate[] {
  const ideaText = plainText(idea);
  if (!rows.length || !ideaText) return [];
  // 文本归一与依赖分析同口径（plainText）；每条需求 title+description 抽 term
  const docs = rows.map(r => ({
    row: r,
    terms: new Set(extractTerms(plainText(r.title + ' ' + r.description))),
    titleTerms: new Set(extractTerms(plainText(r.title))),
  }));
  const ideaTerms = new Set(extractTerms(ideaText));
  // 语料 = idea + 全部 rows；idf = ln(N/(1+df))（与 buildFootprint 同形；余弦尺度不变，不做 idf 阈值过滤）
  const N = rows.length + 1;
  const df = new Map<string, number>();
  for (const ts of [ideaTerms, ...docs.map(d => d.terms)]) {
    for (const t of ts) df.set(t, (df.get(t) ?? 0) + 1);
  }
  const idf = (t: string): number => Math.log(N / (1 + (df.get(t) ?? 0)));
  // 向量：v[t] = idf(t) ×（t 出现在该需求 title 中 ? 2 : 1）；idea 向量恒 ×1
  const vector = (terms: Set<string>, titleTerms: Set<string> | null): Map<string, number> => {
    const v = new Map<string, number>();
    for (const t of terms) v.set(t, idf(t) * (titleTerms && titleTerms.has(t) ? TITLE_TERM_WEIGHT : 1));
    return v;
  };
  const vi = vector(ideaTerms, null);
  const ni = norm(vi);
  const ideaUpper = ideaText.toUpperCase();
  const scored = docs.map((d, i) => {
    const vr = vector(d.terms, d.titleTerms);
    const nr = norm(vr);
    let dot = 0;
    for (const [t, w] of vi) {
      const w2 = vr.get(t);
      if (w2) dot += w * w2;
    }
    const score = ni > 0 && nr > 0 ? dot / (ni * nr) : 0;
    // mention 信号：大小写不敏感的编号包含（口径逐字同依赖分析 mention 判定）
    const mention = !!d.row.code && ideaUpper.includes(d.row.code.toUpperCase());
    // 共享词：交集按 idf 降序（同 idf 按词升序）取前 4
    const shared = [...d.terms].filter(t => ideaTerms.has(t))
      .sort((a, b) => idf(b) - idf(a) || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, SHARED_WORDS_MAX);
    return { row: d.row, score, mention, shared, order: i };
  });
  // 入选 = mention + 过阈值；排序 = mention 在前（rows 原序 = id DESC），其余 cos 降序（同分 rows 原序）；top8
  const candidates = scored.filter(s => s.mention || s.score >= OVERLAP_COSINE_THRESHOLD);
  candidates.sort((a, b) => {
    if (a.mention !== b.mention) return a.mention ? -1 : 1;
    if (!a.mention && b.score !== a.score) return b.score - a.score;
    return a.order - b.order;
  });
  return candidates.slice(0, OVERLAP_TOP_CANDIDATES)
    .map(s => ({ row: s.row, score: s.score, mention: s.mention, shared: s.shared }));
}
/* ---------- C. 续轮起草上下文组装（REQ-2026-1724 D4，设计 §2.D4） ----------
 * 纯 SELECT + 既有只读服务，零写入、零全量日志/产物/事件流。各段独立 try/catch，
 * 失败省略该段并注记「取数失败」，不阻塞起草。段 1–4 合计 ≤8000 字符（超预算自段尾截断 + 截断标记）；
 * 【代码现状】逐字复用 buildDraftCodeContext（≤6000 / 3s 预算 / 索引 ready 才注入 / lite 不注入）。
 * 不注入既有需求清单/重合粗筛（续轮即本需求，重合语义不适用）。 */

/** 段预算（设计 D4 表定值） */
const CONTINUE_ORIGINAL_DESC_CLIP = 2000;
const CONTINUE_ORIGINAL_ACCEPT_CLIP = 1500;
const CONTINUE_ORIGINAL_IDEA_CLIP = 500;
const CONTINUE_HISTORY_BUDGET = 2500;
const CONTINUE_HISTORY_MAX_ROUNDS = 10;
const CONTINUE_HISTORY_RECENT = 3;
const CONTINUE_HISTORY_RECENT_CLIP = 400;
const CONTINUE_HISTORY_OLDER_CLIP = 200;
const CONTINUE_DELIVERY_BUDGET = 1500;
const CONTINUE_DELIVERY_SUMMARY_CLIP = 1200;
const CONTINUE_DELIVERY_REFS_MAX = 10;
const CONTINUE_REVIEW_BUDGET = 2000;
const CONTINUE_REVIEW_REPORT_CLIP = 1500;
const CONTINUE_FINDINGS_MAX = 5;
const CONTINUE_FINDING_CLIP = 100;
const CONTINUE_SECTIONS_BUDGET = 8000;
/** 上一轮交付 finalResult 元信息取数预算（上游 Team API 只读聚合；超预算按取数失败省略该行，不阻塞起草） */
const CONTINUE_DELIVERABLES_BUDGET_MS = 5_000;
const CONTINUE_TRUNCATION_MARKER = '…（上下文已截断，完整历史见 dashboard 轮次时间线）';

export interface ContinueDraftContext {
  /** 段 1–4 合并文本（【原始需求】/【历史轮次修改】/【上一轮交付】/【测试结论与遗留问题】；≤8000） */
  sections: string;
  /** 【代码现状】块（buildDraftCodeContext 逐字复用；未就绪/lite/失败 → null） */
  codeBlock: string | null;
}

/** 续轮上下文组装入口（requirementId + 本轮想法纯文本；includeCode=false 时 lite 不取代码块）。
 *  绝不抛出：各段失败降级注记，代码块失败 → null。 */
export async function buildContinueDraftContext(
  requirementId: number, ideaText: string, opts?: { includeCode?: boolean },
): Promise<ContinueDraftContext> {
  const req = await queryOne<{ id: number; project_id: number; code: string; title: string; priority: string; description: string; acceptance: string; idea: string }>(
    'SELECT id, project_id, code, title, priority, description, acceptance, idea FROM requirement WHERE id = $1',
    [requirementId]).catch(() => undefined);
  const projectId = req ? Number(req.project_id) : null;
  const [original, history, delivery, review, codeBlock] = await Promise.all([
    Promise.resolve(renderContinueOriginalSection(req)).catch(() => '【原始需求】（取数失败，请以本轮想法与代码现状为依据）'),
    buildContinueHistorySection(requirementId).catch(() => '【历史轮次修改】（取数失败）'),
    buildContinueDeliverySection(requirementId, projectId).catch(() => '【上一轮交付】（取数失败）'),
    buildContinueReviewSection(requirementId).catch(() => '【测试结论与遗留问题】（取数失败）'),
    opts?.includeCode === false || projectId == null
      ? Promise.resolve(null)
      : buildDraftCodeContext(projectId, ideaText),
  ]);
  let sections = [original, history, delivery, review].filter(s => !!s).join('\n');
  if (sections.length > CONTINUE_SECTIONS_BUDGET) {
    sections = sections.slice(0, Math.max(0, CONTINUE_SECTIONS_BUDGET - CONTINUE_TRUNCATION_MARKER.length)) + CONTINUE_TRUNCATION_MARKER;
  }
  return { sections, codeBlock };
}

/** 段 1：原始目标（requirement.code/title/priority + 描述/验收纯文本摘录 + 创建想法） */
function renderContinueOriginalSection(req: { code: string; title: string; priority: string; description: string; acceptance: string; idea: string } | undefined): string {
  if (!req) return '【原始需求】（取数失败，请以本轮想法与代码现状为依据）';
  const lines = [`【原始需求】${req.code}《${req.title}》（优先级 ${req.priority}）`];
  const desc = clip(htmlToText(req.description ?? ''), CONTINUE_ORIGINAL_DESC_CLIP);
  lines.push(`目标描述：${desc || '（无）'}`);
  const accept = clip(htmlToText(req.acceptance ?? ''), CONTINUE_ORIGINAL_ACCEPT_CLIP);
  if (accept) lines.push(`原始验收：${accept}`);
  const idea = clip((req.idea ?? '').trim(), CONTINUE_ORIGINAL_IDEA_CLIP);
  if (idea) lines.push(`创建想法：${idea}`);
  return lines.join('\n');
}

/** 段 2：历史轮次修改（各轮 supplement + acceptanceSupplement；最近 3 轮 ≤400/轮、更早 ≤200/轮，
 *  最多 10 轮（新→旧），段 ≤2500；不读日志/事件） */
async function buildContinueHistorySection(requirementId: number): Promise<string> {
  const rounds = await listRoundRows(requirementId);
  const items: string[] = [];
  const recent = rounds.slice(-CONTINUE_HISTORY_MAX_ROUNDS).reverse();
  for (let i = 0; i < recent.length; i++) {
    const r = recent[i];
    const sup = typeof r.input_snapshot?.supplement === 'string' ? r.input_snapshot.supplement.trim() : '';
    const acc = typeof r.input_snapshot?.acceptanceSupplement === 'string' ? r.input_snapshot.acceptanceSupplement.trim() : '';
    if (!sup && !acc) continue;
    const perRound = i < CONTINUE_HISTORY_RECENT ? CONTINUE_HISTORY_RECENT_CLIP : CONTINUE_HISTORY_OLDER_CLIP;
    const parts: string[] = [];
    if (sup) parts.push(`修改意见：${sup}`);
    if (acc) parts.push(`补充验收：${acc}`);
    items.push(`- 第${Number(r.round_no)}轮（${r.status}）：${clip(parts.join('；'), perRound)}`);
  }
  if (!items.length) return '';
  return clip([`【历史轮次修改】（最近 ${CONTINUE_HISTORY_MAX_ROUNDS} 轮内，新→旧）`, ...items].join('\n'), CONTINUE_HISTORY_BUDGET);
}

/** 段 3：上一轮交付报告（最新 completed 轮 result_summary + refs.resultSummary；team resultFileRefs 仅文件名 ≤10；
 *  deliverables finalResult 元信息 version/status——不读产物内容；段 ≤1500） */
async function buildContinueDeliverySection(requirementId: number, projectId: number | null): Promise<string> {
  const rounds = await listRoundRows(requirementId);
  const completed = rounds.filter(r => r.status === 'completed');
  const last = completed[completed.length - 1];
  if (!last) return '';
  const refs = last.deliverable_refs ?? null;
  const summary = (last.result_summary ?? (typeof refs?.resultSummary === 'string' ? refs.resultSummary : '') ?? '').trim();
  const lines = [`【上一轮交付】第${Number(last.round_no)}轮（${last.channel === 'team' ? '团队' : '单兵'}）`];
  if (summary) lines.push(`结果摘要：${clip(summary, CONTINUE_DELIVERY_SUMMARY_CLIP)}`);
  if (last.channel === 'team' && Array.isArray(refs?.resultFileRefs)) {
    const names = (refs!.resultFileRefs as unknown[]).filter((x): x is string => typeof x === 'string')
      .slice(0, CONTINUE_DELIVERY_REFS_MAX).map(f => f.split('/').pop() ?? f);
    if (names.length) lines.push(`结果附件（仅文件名）：${names.join('、')}`);
  }
  // finalResult 元信息（只读聚合端点同源；预算内取数，失败/超时省略该行不造数）
  if (projectId != null && last.channel === 'team' && last.task_id) {
    const meta = await withBudget(
      getRequirementDeliverables(projectId, requirementId, last.task_id, Number(last.round_no)),
      CONTINUE_DELIVERABLES_BUDGET_MS,
    ).catch(() => null);
    if (meta?.finalResult) {
      lines.push(`最终结果：version=${meta.finalResult.version}，status=${meta.finalResult.status}`);
    }
  }
  return clip(lines.join('\n'), CONTINUE_DELIVERY_BUDGET);
}

/** 段 4：测试结论与遗留问题（最新 agent_review success/error reportMd 摘录 ≤1500 + findings 防御式提取
 *  ≤5×100 + 视觉验收 summaryStatus 一行；段 ≤2000；结构不认识则不注入不造数） */
async function buildContinueReviewSection(requirementId: number): Promise<string> {
  const review = await queryOne<{ status: string; report_md: string | null; findings: unknown }>(
    "SELECT status, report_md, findings FROM agent_review WHERE requirement_id = $1 AND status IN ('success','error') ORDER BY id DESC LIMIT 1",
    [requirementId]);
  const visual = await getVisualSummaryLite(requirementId).catch(() => null);
  if (!review && !visual) return '';
  const lines: string[] = ['【测试结论与遗留问题】'];
  if (review) {
    const report = (review.report_md ?? '').trim();
    if (report) lines.push(`复盘（${review.status}）：${clip(report, CONTINUE_REVIEW_REPORT_CLIP)}`);
    // findings 防御式提取：仅数组项的 summary/title 字符串字段；结构不认识 → 不注入不造数
    if (Array.isArray(review.findings)) {
      const picked: string[] = [];
      for (const f of review.findings) {
        if (picked.length >= CONTINUE_FINDINGS_MAX) break;
        if (!f || typeof f !== 'object') continue;
        const o = f as Record<string, unknown>;
        const text = typeof o.summary === 'string' ? o.summary : typeof o.title === 'string' ? o.title : '';
        if (text.trim()) picked.push(clip(text.trim(), CONTINUE_FINDING_CLIP));
      }
      if (picked.length) lines.push('遗留问题：\n' + picked.map(t => `- ${t}`).join('\n'));
    }
  }
  if (visual) {
    lines.push(`视觉验收：summaryStatus=${visual.summaryStatus}（场景 ${visual.sceneCount} 个${visual.latestBatchNo != null ? `，最新批次 ${visual.latestBatchNo}` : ''}）`);
  }
  if (lines.length === 1) return '';
  return clip(lines.join('\n'), CONTINUE_REVIEW_BUDGET);
}

/** 一次性预算包装（与 buildDraftCodeContext 同范式：setTimeout/unref/settle 即 clear；超预算 → null） */
async function withBudget<T>(work: Promise<T>, budgetMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    work.catch(() => undefined);
    const budget = new Promise<null>(res => {
      timer = setTimeout(() => res(null), budgetMs);
      timer.unref?.();
    });
    return await Promise.race([work, budget]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
