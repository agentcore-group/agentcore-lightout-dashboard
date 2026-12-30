/**
 * 项目上下文包 P2（docs/design/2026-12-19-project-context-pack.md §3.2/§3.4/§3.5/§3.6/§3.7）：
 * 项目档案纯函数层——骨架/富化类型、预算常量、summary/map 渲染、白名单校验（防幻觉硬闸 D3）、
 * LLM 富化输入组装与指纹、模型术语并入、生成式 wiki 渲染（P2b）。
 * 零 IO、零副作用（domain/project-context.ts 同先例），单测直接 require dist。
 * 骨架构建（fs + codegraph）与持久化在 services/project-profile-service.ts。
 * 机制参照 wiki-scope/code2llm extract/profile.py：规则为主干、LLM 仅富化、所有符号引用过白名单。
 */

import { createHash } from 'node:crypto';

/* ---------- 预算与阈值（设计 §3.2 契约值） ---------- */

export const PROFILE_BUDGET = {
  summaryMax: 2000,          // 注入段正文上限
  mapMax: 6000,              // 全量地图（任务文件实体）上限
  readmeHead: 8000,          // 每仓 README 读取头部
  manifestEach: 8000,        // 每份构建清单读取上限
  manifestMax: 6,            // 每仓清单份数上限
  treeDepth: 2,              // 渲染目录树深度
  treeMax: 200,              // 每仓目录树条目上限
  walkDepth: 4,              // 磁盘 walk 深度（pickContextFiles 候选挑选用）
  walkMax: 500,              // walk 条目上限
  keySymbolsMax: 60,         // 关键符号总数上限
  interfacesMax: 40,         // 接口（route 符号）上限
  modelsMax: 40,             // 数据模型（类级）上限
  capsMax: 30,               // 能力上限
  moduleEdgesMax: 60,        // 每仓顶层模块边上限
  crossEdgesMax: 40,         // 跨仓依赖汇总边上限
  relationsFilesPerRepo: 20, // fileRelations 每仓候选文件数
  hubMax: 10,                // 枢纽文件/符号各自行数上限
  hubSymbolNeighbors: 12,    // 枢纽符号邻居阈值（依赖分析同口径）
  hubFileMinReqs: 3,         // 枢纽文件：≥3 个需求足迹共同列出
  wikiAnchorsMax: 30,        // wiki 类级锚点上限
  wikiPagesMax: 50,          // wiki 解析页数上限
  glossaryMax: 200,          // 术语表条数上限
  suffixSearchLimit: 40,     // 每后缀 searchSymbols limit（worker 上限 50）
  drafterSummaryClip: 1500,  // drafter 通道综述 clip
  summarySymbolsTop: 10,     // 综述内关键符号行数
  summaryGlossaryTop: 10,    // 综述内术语行数
  summaryModulesTop: 6,      // 综述内核心模块行数
} as const;

/** 能力/关键符号后缀表（code2llm _SERVICE_SUFFIXES 同款） */
export const SERVICE_SUFFIXES = ['Service', 'Controller', 'Manager', 'Handler', 'UseCase', 'Processor'];

/** wiki 成熟度低于此值触发自动生成（P2b，code2llm maturity_threshold 同款） */
export const MATURITY_THRESHOLD = 0.45;

/** LLM 富化 prompt 版本（语义变更须递增使指纹缓存失效，code2llm PROMPT_VERSION 教训） */
export const PROFILE_PROMPT_VERSION = 'v1';

/* ---------- 类型 ---------- */

export interface ProfileRepo { name: string; dir: string; branch: string; headSha: string }

export interface ProfileSymbol {
  id: string; name: string; kind: string; filePath: string;
  startLine: number; endLine: number; doc: string;
}

export interface WikiAnchor { file: string; symbol: string; line: number; page: string; heading: string }

export interface ProfileSkeleton {
  repos: ProfileRepo[];
  readmes: Array<{ repo: string; path: string; head: string }>;
  manifests: Array<{ repo: string; path: string; head: string }>;
  /** 每仓目录树（深度 ≤treeDepth，含文件数） */
  tree: Array<{ repo: string; dirs: Array<{ path: string; fileCount: number }> }>;
  moduleEdges: Array<{ repo: string; source: string; target: string; count: number }>;
  crossRepoEdges: Array<{ source: string; target: string; count: number }>;
  keySymbols: ProfileSymbol[];
  interfaces: Array<{ name: string; filePath: string; line: number }>;
  models: ProfileSymbol[];
  capabilities: Array<{ id: string; name: string; desc: string; filePath: string }>;
  hubFiles: Array<{ path: string; reqCount: number }>;
  hubSymbols: Array<{ name: string; filePath: string; neighbors: number }>;
  wiki: { maturity: number; pages: number; anchors: WikiAnchor[] } | null;
  indexedAt: string;
  fingerprint: string;
}

/** 术语表条目（D7 两级：带锚点可代码定位 / 纯业务词仅业务理解） */
export interface GlossaryEntry {
  term: string;
  canonical: string;
  aliases: string[];
  anchor?: { file: string; symbol: string; line: number };
  source: 'llm' | 'model' | 'manual';
}

/** LLM 富化结果（P2b；全部符号引用须过白名单） */
export interface ProfileEnrich {
  domain?: string;
  responsibilities?: string[];
  capabilityDesc?: Record<string, string>;
  modelAliases?: Record<string, string[]>;
  glossary?: GlossaryEntry[];
}

/* ---------- 白名单校验（D3 防幻觉硬闸，code2llm _validate_fqns 同款语义） ---------- */

/** 富化产物符号引用校验：未命中白名单的引用丢弃；术语丢锚点降级为纯业务词（保留 term）。
 *  自由文本（domain/responsibilities）保留——渲染侧标注「LLM 推断」。纯函数，探针可注入虚构 fqn。 */
export function validateEnrichment(
  enrich: ProfileEnrich,
  valid: { symbols: Set<string>; capIds: Set<string>; modelNames: Set<string> },
): ProfileEnrich {
  const out: ProfileEnrich = {};
  if (enrich.domain) out.domain = String(enrich.domain).slice(0, 200);
  if (Array.isArray(enrich.responsibilities)) {
    out.responsibilities = enrich.responsibilities.map(r => String(r).slice(0, 200)).filter(Boolean).slice(0, 10);
  }
  if (enrich.capabilityDesc) {
    out.capabilityDesc = {};
    for (const [id, desc] of Object.entries(enrich.capabilityDesc)) {
      if (valid.capIds.has(id) && typeof desc === 'string' && desc.trim()) out.capabilityDesc[id] = desc.slice(0, 200);
    }
  }
  if (enrich.modelAliases) {
    out.modelAliases = {};
    for (const [name, aliases] of Object.entries(enrich.modelAliases)) {
      if (!valid.modelNames.has(name) || !Array.isArray(aliases)) continue;
      const clean = aliases.map(a => String(a).slice(0, 60)).filter(Boolean).slice(0, 8);
      if (clean.length) out.modelAliases[name] = clean;
    }
  }
  if (Array.isArray(enrich.glossary)) {
    out.glossary = [];
    for (const g of enrich.glossary) {
      if (!g || typeof g.term !== 'string' || !g.term.trim()) continue;
      const entry: GlossaryEntry = {
        term: g.term.trim().slice(0, 60),
        canonical: String(g.canonical ?? g.term).trim().slice(0, 80),
        aliases: Array.isArray(g.aliases) ? g.aliases.map(a => String(a).slice(0, 60)).filter(Boolean).slice(0, 8) : [],
        source: 'llm',
      };
      // 锚点白名单校验：符号名未命中 → 丢锚点降级纯业务词（不用于代码定位）
      if (g.anchor && typeof g.anchor.symbol === 'string' && valid.symbols.has(g.anchor.symbol)) {
        entry.anchor = { file: String(g.anchor.file ?? '').slice(0, 200), symbol: g.anchor.symbol, line: Number(g.anchor.line) || 0 };
      }
      out.glossary.push(entry);
      if (out.glossary.length >= PROFILE_BUDGET.glossaryMax) break;
    }
  }
  return out;
}

/** 术语表排序：有锚点优先、别名数降序、term 字典序（确定性） */
export function rankGlossary(glossary: GlossaryEntry[]): GlossaryEntry[] {
  return [...glossary].sort((a, b) =>
    (b.anchor ? 1 : 0) - (a.anchor ? 1 : 0)
    || b.aliases.length - a.aliases.length
    || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0));
}

/* ---------- 渲染（预算累加 + 截断注记，1520 §1.5 同款） ---------- */

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

function accumulate(units: string[], limit: number, truncNote: string): string {
  let out = '';
  let truncated = false;
  const reserve = truncNote.length + 1;
  for (const u of units) {
    if (!u) continue;
    if (out.length + (out ? 1 : 0) + u.length <= limit - reserve) out += (out ? '\n' : '') + u;
    else { truncated = true; break; }
  }
  if (truncated && out) out += '\n' + truncNote;
  return out;
}

function symLine(s: ProfileSymbol): string {
  return `- ${clip(s.name, 80)}（${s.kind}）${clip(s.filePath, 160)}:${s.startLine}`;
}

/** 注入段正文（≤summaryMax）：确定性模板；LLM 富化存在时标注「LLM 推断」。
 *  末行固定指引：全量地图见任务文件（缺失时以本段为准——上传失败降级语义，D13）。 */
export function renderSummaryMd(sk: ProfileSkeleton, enrich: ProfileEnrich | null, glossary: GlossaryEntry[]): string {
  const b = PROFILE_BUDGET;
  const units: string[] = [];
  units.push(`【项目档案】来源：代码索引 + 仓库文档（确定性骨架${enrich ? ' + LLM 富化（推断内容已标注）' : ''}）；索引时间 ${sk.indexedAt || '未知'}`);
  if (enrich?.domain) units.push(`业务域（LLM 推断）：${clip(enrich.domain, 120)}`);
  if (enrich?.responsibilities?.length) units.push(`职责（LLM 推断）：${enrich.responsibilities.slice(0, 5).map(r => clip(r, 60)).join('；')}`);
  units.push('仓库：' + sk.repos.map(r => `${r.name}@${(r.headSha || '').slice(0, 7)}/${r.branch || '默认分支'}`).join('、'));
  // 核心模块：目录树文件数 top + 枢纽文件
  const topDirs = sk.tree.flatMap(t => t.dirs.map(d => ({ repo: t.repo, ...d })))
    .sort((a, b2) => b2.fileCount - a.fileCount || (a.path < b2.path ? -1 : 1)).slice(0, b.summaryModulesTop);
  if (topDirs.length) units.push('核心模块：' + topDirs.map(d => `${d.repo}/${d.path || '.'}（${d.fileCount} 文件）`).join('、'));
  if (sk.hubFiles.length) units.push('枢纽文件（多需求共同触碰，改动注意冲突）：' + sk.hubFiles.slice(0, 4).map(h => h.path).join('、'));
  if (sk.keySymbols.length) {
    units.push(`关键符号（top ${Math.min(sk.keySymbols.length, b.summarySymbolsTop)}）：`);
    for (const s of sk.keySymbols.slice(0, b.summarySymbolsTop)) units.push(symLine(s));
  }
  units.push(`规模：接口 ${sk.interfaces.length} ｜ 数据模型（类级）${sk.models.length} ｜ 能力 ${sk.capabilities.length} ｜ 跨仓依赖边 ${sk.crossRepoEdges.length}`);
  const ranked = rankGlossary(glossary).slice(0, b.summaryGlossaryTop);
  if (ranked.length) {
    units.push('业务术语（业务词 → 代码锚点；无锚点者仅供业务理解）：');
    for (const g of ranked) {
      units.push(`- ${g.term} → ${g.canonical}` + (g.anchor ? `（${g.anchor.file}:${g.anchor.line}）` : '（无代码锚点）'));
    }
  }
  if (sk.wiki) units.push(`仓库 wiki：成熟度 ${sk.wiki.maturity.toFixed(2)}（${sk.wiki.pages} 页，类级锚点 ${sk.wiki.anchors.length} 个）`);
  else units.push('仓库 wiki：无 docs/ 文档（结构认知以本档案骨架为准）');
  units.push('（全量地图与术语表见任务文件 attachments/project-context/profile-map.md、glossary.json；文件缺失时以本段综述为准。）');
  return accumulate(units, b.summaryMax, '（本段受 2000 字符预算限制，其余条目已截断，全量见任务文件。）');
}

/** 全量地图（≤mapMax，任务文件实体）：骨架全单元渲染 */
export function renderMapMd(sk: ProfileSkeleton, enrich: ProfileEnrich | null, glossary: GlossaryEntry[]): string {
  const b = PROFILE_BUDGET;
  const units: string[] = [];
  units.push(`# 项目档案地图（确定性骨架${enrich ? ' + LLM 富化' : ''}；索引时间 ${sk.indexedAt || '未知'}；指纹 ${sk.fingerprint.slice(0, 12)}）`);
  if (enrich?.domain) units.push(`业务域（LLM 推断）：${enrich.domain}`);
  if (enrich?.responsibilities?.length) units.push('职责（LLM 推断）：\n' + enrich.responsibilities.map(r => '- ' + r).join('\n'));
  for (const r of sk.repos) units.push(`仓库：${r.name}@${r.headSha}/${r.branch || '默认分支'}（目录 ${r.dir}）`);
  for (const rm of sk.readmes) units.push(`## README ${rm.repo}/${rm.path}\n` + clip(rm.head, 1500));
  if (sk.manifests.length) units.push('构建清单：' + sk.manifests.map(m => `${m.repo}/${m.path}`).join('、'));
  for (const t of sk.tree) {
    if (!t.dirs.length) continue;
    units.push(`目录树 ${t.repo}（深度 ≤${b.treeDepth}）：`);
    for (const d of t.dirs.slice(0, 40)) units.push(`- ${d.path || '.'}/（${d.fileCount} 文件）`);
  }
  if (sk.moduleEdges.length) {
    units.push('仓内模块依赖（顶层目录一层，source → target ×条数）：');
    for (const e of sk.moduleEdges.slice(0, 30)) units.push(`- [${e.repo}] ${e.source} → ${e.target} ×${e.count}`);
  }
  if (sk.crossRepoEdges.length) {
    units.push('跨仓库依赖汇总（fileRelations 聚合）：');
    for (const e of sk.crossRepoEdges) units.push(`- ${e.source} → ${e.target} ×${e.count}`);
  }
  if (sk.keySymbols.length) {
    units.push(`关键符号（${sk.keySymbols.length}）：`);
    for (const s of sk.keySymbols) units.push(symLine(s) + (s.doc ? ` — ${clip(s.doc, 80)}` : ''));
  }
  if (sk.interfaces.length) {
    units.push(`接口（route 符号，${sk.interfaces.length}）：`);
    for (const i of sk.interfaces) units.push(`- ${clip(i.name, 120)} ${clip(i.filePath, 160)}:${i.line}`);
  }
  if (sk.models.length) {
    units.push(`数据模型（类级，${sk.models.length}；字段级抽取不在本期）：`);
    for (const m of sk.models) units.push(symLine(m));
  }
  if (sk.capabilities.length) {
    units.push(`能力（${sk.capabilities.length}）：`);
    for (const c of sk.capabilities) {
      const desc = enrich?.capabilityDesc?.[c.id] || c.desc;
      units.push(`- ${c.name}：${clip(desc, 100)}（${clip(c.filePath, 120)}）`);
    }
  }
  if (sk.hubFiles.length) units.push('枢纽文件：' + sk.hubFiles.map(h => `${h.path}（${h.reqCount} 需求）`).join('、'));
  if (sk.hubSymbols.length) units.push('枢纽符号（邻居 ≥12）：' + sk.hubSymbols.map(h => `${h.name}（${h.neighbors}）`).join('、'));
  if (sk.wiki?.anchors.length) {
    units.push('wiki 类级锚点（源引用 ∩ 符号求交）：');
    for (const a of sk.wiki.anchors) units.push(`- ${a.file}:${a.line} → ${a.symbol}（${a.page}#${a.heading}）`);
  }
  const ranked = rankGlossary(glossary);
  if (ranked.length) {
    units.push(`业务术语表（${ranked.length}）：`);
    for (const g of ranked) {
      units.push(`- ${g.term} → ${g.canonical}` + (g.aliases.length ? `（别名：${g.aliases.join('、')}）` : '')
        + (g.anchor ? ` 锚点 ${g.anchor.file}:${g.anchor.line}` : ' 无代码锚点（仅业务理解）'));
    }
  }
  return accumulate(units, b.mapMax, '（本地图受 6000 字符预算限制，其余单元已截断。）');
}

/** 档案注入段（团队/单兵）：summary 原样（已含题头与指引）；空 → 空串零注入 */
export function buildProfileTaskSection(summaryMd: string): string {
  return summaryMd || '';
}

/** drafter 通道：综述 clip（设计 §3.6 ≤1500） */
export function clipProfileForDrafter(summaryMd: string): string {
  if (!summaryMd) return '';
  const max = PROFILE_BUDGET.drafterSummaryClip;
  return summaryMd.length <= max ? summaryMd
    : summaryMd.slice(0, max) + '…（项目档案已截断，全量见派发任务文件）';
}

/* ---------- 档案复用决策（P2 QA 缺陷 2/3 修复：早退分支必须纳入 LLM 指纹与 wikiGen 状态） ---------- */

export interface ProfileReuseInput {
  fingerprintMatch: boolean;
  hasSummary: boolean;
  llmStatus: string;
  /** 库内富化指纹（enrich._fp）；无富化 = null */
  enrichFp: string | null;
  /** 当前配置下的 LLM 指纹；未配生成模型 = null */
  llmFp: string | null;
  wikiGen: boolean;
  wikiGenerated: boolean;
  wikiMaturity: number | null;
  genDirExists: boolean;
  hasSkeleton: boolean;
}

/** 三态决策（纯函数，探针可断言真值表）：
 *  rebuild = 骨架指纹变化/无综述，或需补生成 wiki（开关开启且未生成且成熟度不足），或生成目录丢失；
 *  enrich  = 骨架可复用但富化缓存失效（模型名/PROMPT_VERSION 变化 → llmFp ≠ enrich._fp）或未成功（failed/none/skipped）；
 *  reuse   = 完全复用（零 codegraph / 零 LLM 调用）。 */
export function profileReuseDecision(i: ProfileReuseInput): 'reuse' | 'enrich' | 'rebuild' {
  if (!i.fingerprintMatch || !i.hasSummary) return 'rebuild';
  const needWikiGen = i.wikiGen && i.llmFp != null && !i.wikiGenerated
    && (i.wikiMaturity == null || i.wikiMaturity < MATURITY_THRESHOLD);
  const genDirMissing = i.wikiGenerated && !i.genDirExists;
  if (needWikiGen || genDirMissing) return 'rebuild';
  if (i.llmFp != null && i.hasSkeleton && (i.llmStatus !== 'ok' || i.enrichFp !== i.llmFp)) return 'enrich';
  return 'reuse';
}

/* ---------- 跨仓依赖候选文件挑选（P2 QA 缺陷 4 修复：嵌套布局覆盖） ---------- */

/** 从磁盘 walk 的 blob 清单挑 fileRelations 候选（repo 相对路径）：
 *  入口文件优先；其余按顶层目录分组 round-robin（保证 src/ 等嵌套目录覆盖），
 *  组内深度升序 + 字典序（确定性）。旧实现只取 fileGraph 根级 file 子节点，
 *  典型 src/ 嵌套布局下候选恒空 → fileRelations 从不被调用。 */
export function pickRelationCandidates(blobs: string[], entryFiles: string[], cap: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (p: string): void => {
    if (!seen.has(p) && out.length < cap) { seen.add(p); out.push(p); }
  };
  for (const e of entryFiles) push(e);
  const groups = new Map<string, string[]>();
  for (const b of blobs) {
    const top = b.includes('/') ? b.slice(0, b.indexOf('/')) : '';
    const arr = groups.get(top) ?? [];
    arr.push(b);
    groups.set(top, arr);
  }
  for (const arr of groups.values()) {
    arr.sort((a, b2) => a.split('/').length - b2.split('/').length || (a < b2 ? -1 : a > b2 ? 1 : 0));
  }
  const keys = [...groups.keys()].sort();
  let added = true;
  while (out.length < cap && added) {
    added = false;
    for (const k of keys) {
      const arr = groups.get(k)!;
      if (arr.length) {
        push(arr.shift()!);
        added = true;
        if (out.length >= cap) break;
      }
    }
  }
  return out;
}

/* ---------- P2b：LLM 富化（设计 §3.4，可选可降级） ---------- */

/** LLM 缓存指纹（code2llm llm.py:25-30 教训：含 prompt 版本 + 模型名 + offline/live 模式隔离，
 *  否则「配了 key 却永远命中假缓存」；骨架指纹变化 → 富化自动失效重算） */
export function llmFingerprintOf(promptVersion: string, modelName: string, skeletonFingerprint: string): string {
  return createHash('sha256')
    .update([promptVersion, modelName, skeletonFingerprint, 'live'].join('\u0000'))
    .digest('hex');
}

/** 富化 system prompt（code2llm profile_enrich 同款措辞 + 锚点字段） */
export const ENRICH_SYSTEM_PROMPT = '你是资深架构分析师。根据给定项目的代码骨架与 Repo Wiki 片段，输出该项目的结构化摘要，'
  + '严格返回 JSON（不要 markdown 围栏外的任何文字）。不要臆造代码符号名：glossary 的 anchor.symbol 必须是骨架中真实出现的符号名，'
  + '无法确定锚点时省略 anchor 字段。';

/** 富化 user 输入组装（确定性）：骨架摘要 + README 头部（每仓 clip 2000）+ JSON schema 指令优先保全，
 *  wiki chunks ≤20（每块 clip 1500）按剩余预算累加（总预算 30000，放不下即停 + 注记——指令绝不因截断丢失）。
 *  chunks 由服务层解析 wiki 后传入（domain 不 import services）。 */
export function buildEnrichInput(sk: ProfileSkeleton, chunks: Array<{ headingPath: string; content: string }>): string {
  const b = PROFILE_BUDGET;
  const parts: string[] = [];
  parts.push('【代码骨架（确定性事实）】');
  parts.push('仓库：' + sk.repos.map(r => `${r.name}@${(r.headSha || '').slice(0, 7)}/${r.branch || '默认分支'}`).join('、'));
  if (sk.capabilities.length) {
    parts.push('能力（id → 名称/职责）：');
    for (const c of sk.capabilities.slice(0, b.capsMax)) parts.push(`- ${c.id} → ${c.name}：${clip(c.desc, 80)}`);
  }
  if (sk.models.length) parts.push('数据模型（类级）：' + sk.models.map(m => m.name).join('、'));
  if (sk.keySymbols.length) {
    parts.push('关键符号（top 20）：');
    for (const s of sk.keySymbols.slice(0, 20)) parts.push(`- ${s.name}（${s.kind}）${s.filePath}:${s.startLine}`);
  }
  if (sk.interfaces.length) parts.push('接口（top 20）：' + sk.interfaces.slice(0, 20).map(i => i.name).join('、'));
  if (sk.crossRepoEdges.length) parts.push('跨仓依赖：' + sk.crossRepoEdges.map(e => `${e.source}→${e.target}×${e.count}`).join('、'));
  for (const rm of sk.readmes) parts.push(`【README ${rm.repo}】\n` + clip(rm.head, 2000));
  parts.push('请输出 JSON：{"domain":"业务域","responsibilities":["职责"],'
    + '"capability_desc":{"能力id":"一句话描述"},"model_aliases":{"模型名":["中文别名"]},'
    + '"glossary":[{"term":"业务词","canonical":"归一名","aliases":["别名"],"anchor":{"file":"路径","symbol":"符号名","line":行号}}]}');
  let text = parts.join('\n');
  // wiki 块按剩余预算累加（指令已在文本内，截断只牺牲 wiki 块）
  const LIMIT = 30000;
  let added = 0;
  let truncated = false;
  if (chunks.length) {
    const head = '\n【Repo Wiki 片段（≤20 块）】';
    if (text.length + head.length < LIMIT) text += head;
    for (const c of chunks.slice(0, 20)) {
      const unit = `\n## ${c.headingPath}\n` + clip(c.content, 1500);
      if (text.length + unit.length <= LIMIT - 30) { text += unit; added++; }
      else { truncated = true; break; }
    }
    if (truncated) text += '\n（wiki 片段受输入预算限制已截断）';
  }
  return text;
}

/** 模型术语并入（设计 §3.5 来源②）：模型名作 canonical，中文别名并入，锚点 = 模型符号自身（白名单内事实）。
 *  模型条目独立入账（source='model'），与 LLM 术语按 source 区分溯源、可同 canonical 共存
 *  （P2 QA 验收口径：别名必须可见于 source=model 条目）；仅模型条目内部按名去重。 */
export function mergeModelGlossary(enrich: ProfileEnrich, models: ProfileSymbol[]): GlossaryEntry[] {
  const out: GlossaryEntry[] = [...(enrich.glossary ?? [])];
  const seen = new Set(out.filter(g => g.source === 'model').map(g => g.canonical.toLowerCase()));
  for (const m of models) {
    const aliases = enrich.modelAliases?.[m.name];
    if (!aliases?.length) continue;
    if (seen.has(m.name.toLowerCase())) continue;
    seen.add(m.name.toLowerCase());
    out.push({
      term: m.name, canonical: m.name, aliases,
      anchor: { file: m.filePath, symbol: m.name, line: m.startLine },
      source: 'model',
    });
    if (out.length >= PROFILE_BUDGET.glossaryMax) break;
  }
  return out.slice(0, PROFILE_BUDGET.glossaryMax);
}

/* ---------- P2b：wiki 自动生成（设计 §3.7，结构真实/描述推断/离线退化） ---------- */

export interface GeneratedWikiPage { name: string; text: string }

/** 生成式 wiki 三页（code2llm wiki_gen.py 设计原则：章节/表格/源引用全部来自骨架事实，
 *  描述文字来自 LLM descs（缺省退化 docstring）；源引用用方言可解析格式，回灌锚点）。
 *  descs: 符号名/能力 id → 一句话职责。纯函数，探针可断言往返解析。 */
export function renderGeneratedWiki(sk: ProfileSkeleton, descs: Record<string, string>): GeneratedWikiPage[] {
  const descOf = (key: string, fallback: string): string => (descs[key] || fallback || key).slice(0, 120);
  const ref = (s: ProfileSymbol): string => `\`${s.filePath}\` (L${s.startLine}-L${s.endLine})`;

  const overview: string[] = ['# 项目概览（自动生成）', '',
    '> 本页由项目档案服务从代码索引骨架自动生成：结构与源引用为代码事实，描述文字为 LLM 推断（未经人工审阅）。', ''];
  overview.push('## 仓库');
  for (const r of sk.repos) overview.push(`- ${r.name}（分支 ${r.branch || '默认'}，HEAD ${(r.headSha || '').slice(0, 7)}）`);
  overview.push('', '## 核心模块');
  const topDirs = sk.tree.flatMap(t => t.dirs.map(d => ({ repo: t.repo, ...d })))
    .sort((a, b2) => b2.fileCount - a.fileCount).slice(0, 10);
  for (const d of topDirs) overview.push(`- ${d.repo}/${d.path || '.'}（${d.fileCount} 文件）`);
  if (sk.capabilities.length) {
    overview.push('', '## 能力');
    for (const c of sk.capabilities) {
      const sym = sk.keySymbols.find(s => s.name === c.name);
      overview.push(`- **${c.name}**：${descOf(c.id, c.desc)}` + (sym ? ` 来源：${ref(sym)}` : ''));
    }
  }

  const arch: string[] = ['# 架构（自动生成）', '', '## 模块依赖'];
  if (sk.moduleEdges.length) {
    arch.push('| 仓库 | 源 | 目标 | 条数 |', '|---|---|---|---|');
    for (const e of sk.moduleEdges.slice(0, 30)) arch.push(`| ${e.repo} | ${e.source} | ${e.target} | ${e.count} |`);
  } else arch.push('（无仓内模块边）');
  if (sk.crossRepoEdges.length) {
    arch.push('', '## 跨仓库依赖');
    for (const e of sk.crossRepoEdges) arch.push(`- ${e.source} → ${e.target}（${e.count} 条文件依赖）`);
  }
  arch.push('', '## 关键符号');
  for (const s of sk.keySymbols.slice(0, 30)) arch.push(`- ${s.name}（${s.kind}）：${descOf(s.name, s.doc)} 来源：${ref(s)}`);

  const dm: string[] = ['# 数据模型（自动生成）', '', '## 类级模型'];
  if (sk.models.length) {
    for (const m of sk.models) dm.push(`- **${m.name}**：${descOf(m.name, m.doc)} 来源：${ref(m)}`);
  } else dm.push('（骨架未识别到类级模型）');
  dm.push('', '## 接口');
  if (sk.interfaces.length) {
    for (const i of sk.interfaces.slice(0, 40)) dm.push(`- ${i.name}（${i.filePath}:${i.line}）`);
  } else dm.push('（无 route 符号）');

  return [
    { name: 'overview.md', text: overview.join('\n') },
    { name: 'architecture.md', text: arch.join('\n') },
    { name: 'data-model.md', text: dm.join('\n') },
  ];
}
