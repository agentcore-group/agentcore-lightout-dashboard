import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { query, queryOne, exec } from '../db/pool';
import { codegraph, type GraphSymbolDto } from '../adapters/codegraph';
import { chatCompletion } from '../adapters/model-chat';
import { projectCodeRoot } from './code-index-service';
import { openGenerationModel, type GenerationModelConfig } from './generation-model-service';
import { extractJson } from '../domain/team-assist';
import { pickContextFiles, type TreeEntry } from '../domain/repo-context';
import { parseWikiPages, type WikiChunk } from './wiki-parser';
import {
  PROFILE_BUDGET as B, SERVICE_SUFFIXES, MATURITY_THRESHOLD, PROFILE_PROMPT_VERSION,
  renderSummaryMd, renderMapMd, validateEnrichment, mergeModelGlossary,
  llmFingerprintOf, buildEnrichInput, ENRICH_SYSTEM_PROMPT, renderGeneratedWiki,
  profileReuseDecision, pickRelationCandidates,
  type ProfileSkeleton, type ProfileSymbol, type ProfileRepo, type ProfileEnrich,
  type GlossaryEntry, type WikiAnchor,
} from '../domain/project-profile';

/**
 * 项目上下文包 P2（docs/design/2026-12-19-project-context-pack.md §3.2/§3.4/§3.6/§3.7）：项目档案服务。
 * 规则骨架构建（磁盘浅克隆 + codegraph 公开 API，确定性）→ 可选 wiki 自动生成（P2b，默认关）
 * → summary/map 渲染 → project_profile 持久化 → 可选 LLM 富化（P2b，白名单校验 + 指纹缓存）。
 * 触发 = refreshProjectIndex 成功后 fire-and-forget（搭便车，零新定时器，D6）+ 手动端点；同项目单飞。
 * 红线：绝不现场建索引（1520 同款）；任何失败保留旧档案/规则版；注入内容不含凭证；敏感文件跳过沿用 1520 §1.4。
 * 与 code-index-service 双向 import（其刷新成功回调本服务）沿用本仓函数级运行期引用先例。
 */

const IGNORE_DIRS = new Set(['node_modules', 'dist', 'build', '.git', '.next', 'coverage', 'vendor', '__pycache__', '.venv', 'target', '.codegraph', '.idea']);
/** 敏感文件跳过（1520 §1.4 红线同款） */
const SENSITIVE_RE = /(^|\/)\.env($|\.)|\.(pem|key|p12)$/;
const WIKI_PAGE_MAX_CHARS = 200_000;

const inflight = new Map<number, Promise<ProjectProfileDto>>();

export interface ProjectProfileDto {
  projectId: number;
  exists: boolean;
  summary: string;
  fingerprint: string;
  wikiMaturity: number | null;
  wikiGenerated: boolean;
  llmStatus: string;
  llmError: string | null;
  generatedAt: string | null;
  indexedAt: string | null;
  stats: {
    repos: number; keySymbols: number; interfaces: number; models: number;
    capabilities: number; crossRepoEdges: number; hubFiles: number; glossary: number;
  } | null;
}

interface ProfileRow {
  project_id: number; skeleton: ProfileSkeleton | null; enrich: (ProfileEnrich & { _fp?: string }) | null;
  glossary: GlossaryEntry[] | null;
  summary_md: string; map_md: string; fingerprint: string; wiki_maturity: number | null;
  wiki_generated: boolean; llm_status: string; llm_error: string | null;
  generated_at: Date | string | null; updated_at: Date | string;
}

function toDto(projectId: number, row: ProfileRow | null | undefined): ProjectProfileDto {
  if (!row) {
    return {
      projectId, exists: false, summary: '', fingerprint: '', wikiMaturity: null, wikiGenerated: false,
      llmStatus: 'none', llmError: null, generatedAt: null, indexedAt: null, stats: null,
    };
  }
  const sk = row.skeleton;
  return {
    projectId,
    exists: !!row.summary_md,
    summary: row.summary_md,
    fingerprint: row.fingerprint,
    wikiMaturity: row.wiki_maturity,
    wikiGenerated: row.wiki_generated,
    llmStatus: row.llm_status,
    llmError: row.llm_error,
    generatedAt: row.generated_at ? new Date(row.generated_at).toISOString() : null,
    indexedAt: sk?.indexedAt ?? null,
    stats: sk ? {
      repos: sk.repos.length, keySymbols: sk.keySymbols.length, interfaces: sk.interfaces.length,
      models: sk.models.length, capabilities: sk.capabilities.length, crossRepoEdges: sk.crossRepoEdges.length,
      hubFiles: sk.hubFiles.length, glossary: (row.glossary ?? []).length,
    } : null,
  };
}

async function readRow(projectId: number): Promise<ProfileRow | null> {
  return (await queryOne<ProfileRow>('SELECT * FROM project_profile WHERE project_id = $1', [projectId])) ?? null;
}

export async function getProfileDto(projectId: number): Promise<ProjectProfileDto> {
  return toDto(projectId, await readRow(projectId));
}

/** 派发取数（团队/单兵/drafter 共用）：无档案/空综述 → null（零注入）；失败 → null */
export async function loadProfileForDispatch(projectId: number): Promise<{ summary: string; mapMd: string; glossary: GlossaryEntry[] } | null> {
  try {
    const row = await readRow(projectId);
    if (!row || !row.summary_md) return null;
    return { summary: row.summary_md, mapMd: row.map_md, glossary: row.glossary ?? [] };
  } catch {
    return null;
  }
}

/* ---------- 项目级设置（设计 §3.7：wiki 自动生成开关，默认关） ---------- */

export async function getProfileSettings(projectId: number): Promise<{ wikiGen: boolean }> {
  try {
    const row = await queryOne<{ value: { wikiGen?: boolean } }>(
      'SELECT value FROM app_setting WHERE "key" = $1', ['profile_settings:p' + projectId]);
    return { wikiGen: !!row?.value?.wikiGen };
  } catch {
    return { wikiGen: false };
  }
}

export async function setProfileSettings(projectId: number, s: { wikiGen: boolean }): Promise<void> {
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['profile_settings:p' + projectId, JSON.stringify({ wikiGen: !!s.wikiGen })]);
}

/* ---------- 磁盘读取工具 ---------- */

function readHead(absPath: string, max: number): string {
  try {
    if (SENSITIVE_RE.test(absPath)) return '';
    const s = readFileSync(absPath, 'utf8');
    return s.length > max ? s.slice(0, max) : s;
  } catch {
    return '';
  }
}

/** 磁盘 walk（深度 ≤walkDepth、条目 ≤walkMax、忽略产物目录）→ pickContextFiles 候选树 + 渲染目录树（深度 ≤treeDepth 含文件数） */
function walkRepo(absDir: string): { tree: TreeEntry[]; dirs: Array<{ path: string; fileCount: number }> } {
  const tree: TreeEntry[] = [];
  const counts = new Map<string, number>();
  const walk = (rel: string, depth: number): void => {
    if (depth > B.walkDepth || tree.length >= B.walkMax) return;
    let entries: Dirent[];
    try { entries = readdirSync(join(absDir, rel), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b2) => (a.name < b2.name ? -1 : a.name > b2.name ? 1 : 0));
    for (const e of entries) {
      if (tree.length >= B.walkMax) return;
      const relPath = rel ? rel + '/' + e.name : e.name;
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue;
        tree.push({ path: relPath, type: 'tree' });
        walk(relPath, depth + 1);
      } else if (e.isFile()) {
        tree.push({ path: relPath, type: 'blob' });
        const parts = relPath.split('/');
        for (let i = 0; i < parts.length && i <= B.treeDepth; i++) {
          const d = parts.slice(0, i).join('/');
          counts.set(d, (counts.get(d) ?? 0) + 1);
        }
      }
    }
  };
  walk('', 1);
  const dirs = [...counts.entries()]
    .map(([path, fileCount]) => ({ path, fileCount }))
    .sort((a, b2) => b2.fileCount - a.fileCount || (a.path < b2.path ? -1 : 1))
    .slice(0, B.treeMax);
  return { tree, dirs };
}

interface WikiPageRef { repoName: string; dir: string; page: string; text: string }

/** 各仓 docs/ 下 markdown 页（每仓 ≤wikiPagesMax，每页 ≤200k 字符）；无 docs → 空 */
function collectAllWikiPages(root: string, repos: ProfileRepo[]): WikiPageRef[] {
  const out: WikiPageRef[] = [];
  for (const r of repos) {
    const docsDir = join(root, r.dir, 'docs');
    if (!existsSync(docsDir)) continue;
    let count = 0;
    const walk = (rel: string): void => {
      if (count >= B.wikiPagesMax) return;
      let entries: Dirent[];
      try { entries = readdirSync(join(docsDir, rel), { withFileTypes: true }); } catch { return; }
      entries.sort((a, b2) => (a.name < b2.name ? -1 : 1));
      for (const e of entries) {
        if (count >= B.wikiPagesMax) return;
        const relPath = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) {
          if (!IGNORE_DIRS.has(e.name)) walk(relPath);
        } else if (e.isFile() && /\.md$/i.test(e.name)) {
          const text = readHead(join(docsDir, relPath), WIKI_PAGE_MAX_CHARS);
          if (text.trim()) { out.push({ repoName: r.name, dir: r.dir, page: relPath.replace(/\.md$/i, ''), text }); count++; }
        }
      }
    };
    walk('');
  }
  return out;
}

function sha256(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

function wikiHashOf(pages: WikiPageRef[]): string {
  return sha256(pages.map(p => p.repoName + '/' + p.page + '\u0000' + p.text).join('\u0001'));
}

function toSymbol(s: GraphSymbolDto): ProfileSymbol {
  return {
    id: s.id, name: s.name, kind: s.kind, filePath: s.filePath,
    startLine: s.startLine, endLine: s.endLine, doc: (s.doc || '').split('\n')[0] || '',
  };
}

/** fileSymbols 按文件缓存（锚点求交/接口提取共用，避免重复 worker 调用） */
async function fileSymbolsCached(root: string, path: string, cache: Map<string, GraphSymbolDto[]>): Promise<GraphSymbolDto[]> {
  const hit = cache.get(path);
  if (hit) return hit;
  const syms = await codegraph.fileSymbols(root, path).catch(() => [] as GraphSymbolDto[]);
  cache.set(path, syms);
  return syms;
}

/** wiki 源引用 ∩ 符号求交 → 类级锚点（code2llm profile.py:116-122 同款）。
 *  仓库 docs 引用为仓内相对路径（按页前缀定位仓库补 dir）；生成式 wiki 引用为索引相对路径（原样优先）。 */
async function resolveWikiAnchors(
  root: string, chunks: WikiChunk[], repos: ProfileRepo[],
  cache: Map<string, GraphSymbolDto[]>, max: number,
): Promise<WikiAnchor[]> {
  const anchors: WikiAnchor[] = [];
  const seen = new Set<string>();
  for (const c of chunks) {
    for (const ref of c.sourceRefs) {
      if (anchors.length >= max) return anchors;
      if (ref.lineStart == null) continue;
      const repo = repos.find(r => c.page.startsWith(r.name + '/'));
      const candidates = repo
        ? [repo.dir + '/' + ref.file, ref.file]
        : [ref.file, ...repos.map(r => r.dir + '/' + ref.file)];
      for (const p of candidates) {
        const syms = await fileSymbolsCached(root, p, cache);
        const hit = syms.find(s => s.startLine <= ref.lineStart! && ref.lineStart! <= s.endLine);
        if (hit) {
          const key = p + ':' + hit.name + ':' + ref.lineStart;
          if (!seen.has(key)) {
            seen.add(key);
            anchors.push({ file: p, symbol: hit.name, line: ref.lineStart, page: c.page, heading: c.headingPath });
          }
          break;
        }
      }
    }
  }
  return anchors;
}

/* ---------- 骨架构建 ---------- */

async function buildSkeleton(
  projectId: number, root: string, indexedAtIso: string,
  repos: ProfileRepo[], wikiPages: WikiPageRef[],
): Promise<ProfileSkeleton | null> {
  if (!repos.length) return null;
  const repoOf = (p: string): string | null => {
    const hit = repos.find(r => p === r.dir || p.startsWith(r.dir + '/'));
    return hit ? hit.name : null;
  };

  const sk: ProfileSkeleton = {
    repos, readmes: [], manifests: [], tree: [], moduleEdges: [], crossRepoEdges: [],
    keySymbols: [], interfaces: [], models: [], capabilities: [], hubFiles: [], hubSymbols: [],
    wiki: null, indexedAt: indexedAtIso, fingerprint: '',
  };

  const symbolCache = new Map<string, GraphSymbolDto[]>();
  const entryFilesByRepo = new Map<string, string[]>();
  const blobsByRepo = new Map<string, string[]>();

  for (const r of repos) {
    const absRepo = join(root, r.dir);
    const { tree, dirs } = walkRepo(absRepo);
    sk.tree.push({ repo: r.name, dirs });
    blobsByRepo.set(r.name, tree.filter(e => e.type === 'blob').map(e => e.path));
    const picked = pickContextFiles(tree);
    if (picked.readme) {
      const head = readHead(join(absRepo, picked.readme), B.readmeHead);
      if (head) sk.readmes.push({ repo: r.name, path: picked.readme, head });
    }
    for (const m of picked.manifests.slice(0, B.manifestMax)) {
      const head = readHead(join(absRepo, m), B.manifestEach);
      if (head) sk.manifests.push({ repo: r.name, path: m, head });
    }
    entryFilesByRepo.set(r.name, picked.entry);
    // 仓内模块依赖（顶层目录一层）
    const fg = await codegraph.fileGraph(root, r.dir, '').catch(() => null);
    if (fg) {
      for (const e of [...fg.edges].sort((a, b2) => b2.count - a.count).slice(0, B.moduleEdgesMax)) {
        sk.moduleEdges.push({ repo: r.name, source: e.source, target: e.target, count: e.count });
      }
    }
    // 关键符号：名称后缀专用接口（P2 QA 缺陷 1：searchSymbols 是 FTS 全文检索，
    // OrderService 搜 'Service' 可能零命中；symbolsByName 按 name.endsWith 精确过滤）
    const hits = await codegraph.symbolsByName(root, r.dir, SERVICE_SUFFIXES, null, B.keySymbolsMax).catch(() => [] as GraphSymbolDto[]);
    for (const h of hits) {
      if (sk.keySymbols.length >= B.keySymbolsMax) break;
      if (sk.keySymbols.some(s => s.id === h.id)) continue;
      sk.keySymbols.push(toSymbol(h));
    }
    // 接口：直接枚举 route 符号（不依赖关键符号所在文件——函数式仓库后缀命中稀疏时接口仍可提取）
    const routes = await codegraph.symbolsByName(root, r.dir, [], ['route'], B.interfacesMax).catch(() => [] as GraphSymbolDto[]);
    for (const s of routes) {
      if (sk.interfaces.length >= B.interfacesMax) break;
      sk.interfaces.push({ name: s.name, filePath: s.filePath, line: s.startLine });
    }
  }

  // wiki 成熟度 + 类级锚点（源引用行号落在符号区间内）
  if (wikiPages.length) {
    const doc = parseWikiPages(wikiPages.map(p => ({ page: p.repoName + '/' + p.page, text: p.text })));
    const anchors = await resolveWikiAnchors(root, doc.chunks, repos, symbolCache, B.wikiAnchorsMax);
    sk.wiki = { maturity: doc.maturity, pages: wikiPages.length, anchors };
  }

  // 数据模型（类级）/ 能力（Service 后缀类）——接口已在仓库循环内直接枚举 route 符号
  sk.models = sk.keySymbols.filter(s => ['class', 'struct', 'interface'].includes(s.kind)).slice(0, B.modelsMax);
  const capSeen = new Set<string>();
  for (const s of sk.keySymbols) {
    if (sk.capabilities.length >= B.capsMax) break;
    if (s.kind !== 'class' || !SERVICE_SUFFIXES.some(suf => s.name.endsWith(suf))) continue;
    const id = 'cap.' + s.name.toLowerCase();
    if (capSeen.has(id)) continue;
    capSeen.add(id);
    sk.capabilities.push({ id, name: s.name, desc: s.doc || s.name, filePath: s.filePath });
  }

  // 跨仓库依赖汇总（设计 §3.2：首次消费 fileRelations）。
  // P2 QA 缺陷 4：候选来自磁盘 walk 全量 blob（入口优先 + 顶层目录 round-robin，嵌套 src/ 布局覆盖），
  // 旧实现只取 fileGraph 根级 file 子节点 → 嵌套布局候选恒空、fileRelations 从不被调用。
  const relationCandidates: string[] = [];
  for (const r of repos) {
    const entries = entryFilesByRepo.get(r.name) ?? [];
    const blobs = blobsByRepo.get(r.name) ?? [];
    const picked = pickRelationCandidates(blobs, entries, B.relationsFilesPerRepo);
    relationCandidates.push(...picked.map(p => r.dir + '/' + p));
  }
  if (relationCandidates.length) {
    const rels = await codegraph.fileRelations(root, relationCandidates).catch(() => []);
    const cross = new Map<string, number>();
    for (const rel of rels) {
      const srcRepo = repoOf(rel.path);
      if (!srcRepo) continue;
      // dependents = 依赖 rel.path 的文件 → 边 dependent所在仓 → rel.path所在仓
      for (const d of rel.dependents) {
        const from = repoOf(d);
        if (from && from !== srcRepo) cross.set(from + '|' + srcRepo, (cross.get(from + '|' + srcRepo) ?? 0) + 1);
      }
      // dependencies = rel.path 依赖的文件 → 边 rel.path所在仓 → 目标所在仓
      for (const d of rel.dependencies) {
        const to = repoOf(d);
        if (to && to !== srcRepo) cross.set(srcRepo + '|' + to, (cross.get(srcRepo + '|' + to) ?? 0) + 1);
      }
    }
    sk.crossRepoEdges = [...cross.entries()]
      .map(([k, count]) => ({ source: k.split('|')[0], target: k.split('|')[1], count }))
      .sort((a, b2) => b2.count - a.count || (a.source < b2.source ? -1 : 1))
      .slice(0, B.crossEdgesMax);
  }

  // 枢纽文件：≥3 个需求足迹共同列出（hubFilesOf 同精神；库内 footprint 仅存 top5 files，按 files 计）
  const fpRows = await query<{ footprint: { files?: Array<{ path: string }> } | null }>(
    'SELECT footprint FROM requirement_queue WHERE project_id = $1 AND footprint IS NOT NULL LIMIT 60', [projectId]);
  const fileUse = new Map<string, number>();
  for (const row of fpRows) {
    for (const f of row.footprint?.files ?? []) fileUse.set(f.path, (fileUse.get(f.path) ?? 0) + 1);
  }
  sk.hubFiles = [...fileUse.entries()].filter(([, n]) => n >= B.hubFileMinReqs)
    .map(([path, reqCount]) => ({ path, reqCount }))
    .sort((a, b2) => b2.reqCount - a.reqCount || (a.path < b2.path ? -1 : 1))
    .slice(0, B.hubMax);

  // 枢纽符号：一跳邻居 ≥12（依赖分析枢纽口径同款；一次批量 neighbors 调用）
  if (sk.keySymbols.length) {
    const nb = await codegraph.neighbors(root, sk.keySymbols.map(s => s.id), 1).catch(() => []);
    const byId = new Map(sk.keySymbols.map(s => [s.id, s]));
    sk.hubSymbols = nb.filter(n => n.neighbors.length >= B.hubSymbolNeighbors)
      .map(n => {
        const s = byId.get(n.id);
        return s ? { name: s.name, filePath: s.filePath, neighbors: n.neighbors.length } : null;
      })
      .filter((x): x is { name: string; filePath: string; neighbors: number } => !!x)
      .sort((a, b2) => b2.neighbors - a.neighbors).slice(0, B.hubMax);
  }

  return sk;
}

/* ---------- P2b：wiki 自动生成（设计 §3.7，结构真实/描述推断/离线退化） ---------- */

async function generateWikiForProject(
  root: string, sk: ProfileSkeleton, cfg: GenerationModelConfig,
): Promise<{ maturity: number; pages: number; anchors: WikiAnchor[] } | null> {
  // 描述富化（LLM 可选）：能力/模型各一句话职责；失败/离线 → docstring 兜底（code2llm wiki_gen 同款降级）
  let descs: Record<string, string> = {};
  const items = [
    ...sk.capabilities.map(c => ({ key: c.id, name: c.name, doc: c.desc })),
    ...sk.models.map(m => ({ key: m.name, name: m.name, doc: m.doc })),
  ].slice(0, 40);
  if (items.length) {
    try {
      const out = await chatCompletion(cfg, [
        { role: 'system', content: '为给定代码符号各写一句中文职责描述（≤40字），严格返回 JSON 对象 {key: 描述}。只描述给定符号，不臆造。' },
        { role: 'user', content: JSON.stringify(items) },
      ], { maxTokens: 2048, timeoutMs: 90_000 });
      const parsed = extractJson(out);
      if (parsed && typeof parsed === 'object') descs = parsed as Record<string, string>;
    } catch { descs = {}; }
  }
  const pages = renderGeneratedWiki(sk, descs);
  const dir = join(root, '_generated_wiki');
  mkdirSync(dir, { recursive: true });
  for (const p of pages) writeFileSync(join(dir, p.name), p.text, 'utf8');
  // 回灌解析：生成页复用同一解析管线（锚点来自骨架事实源引用）
  const doc = parseWikiPages(pages.map(p => ({ page: p.name, text: p.text })));
  const anchors = await resolveWikiAnchors(root, doc.chunks, sk.repos, new Map(), B.wikiAnchorsMax);
  return { maturity: doc.maturity, pages: pages.length, anchors };
}

/* ---------- P2b：LLM 富化（设计 §3.4，白名单 + 指纹缓存 + 失败降级） ---------- */

async function enrichAndPersist(
  projectId: number, sk: ProfileSkeleton, row: ProfileRow,
  cfg: GenerationModelConfig, wikiPages: WikiPageRef[],
): Promise<ProjectProfileDto> {
  const llmFp = llmFingerprintOf(PROFILE_PROMPT_VERSION, cfg.modelName, sk.fingerprint);
  if (row.enrich?._fp === llmFp && row.llm_status === 'ok') return toDto(projectId, row);
  try {
    const doc = wikiPages.length
      ? parseWikiPages(wikiPages.map(p => ({ page: p.repoName + '/' + p.page, text: p.text })))
      : null;
    const out = await chatCompletion(cfg, [
      { role: 'system', content: ENRICH_SYSTEM_PROMPT },
      { role: 'user', content: buildEnrichInput(sk, doc?.chunks ?? []) },
    ], { maxTokens: 4096, timeoutMs: 120_000 });
    const p = extractJson(out) as Record<string, unknown>;
    const raw: ProfileEnrich = {
      domain: typeof p.domain === 'string' ? p.domain : undefined,
      responsibilities: Array.isArray(p.responsibilities) ? p.responsibilities.map(String) : undefined,
      capabilityDesc: (p.capability_desc ?? p.capabilityDesc) as Record<string, string> | undefined,
      modelAliases: (p.model_aliases ?? p.modelAliases) as Record<string, string[]> | undefined,
      glossary: Array.isArray(p.glossary) ? p.glossary as GlossaryEntry[] : undefined,
    };
    // 白名单校验（D3）：符号集 = 关键符号 ∪ 模型；能力 id / 模型名同骨架事实
    const enrich = validateEnrichment(raw, {
      symbols: new Set([...sk.keySymbols.map(s => s.name), ...sk.models.map(m => m.name)]),
      capIds: new Set(sk.capabilities.map(c => c.id)),
      modelNames: new Set(sk.models.map(m => m.name)),
    });
    const glossary = mergeModelGlossary(enrich, sk.models);
    const summary = renderSummaryMd(sk, enrich, glossary);
    const map = renderMapMd(sk, enrich, glossary);
    await exec(
      `UPDATE project_profile SET enrich = $2::jsonb, glossary = $3::jsonb, summary_md = $4, map_md = $5,
         llm_status = 'ok', llm_error = NULL, updated_at = NOW() WHERE project_id = $1`,
      [projectId, JSON.stringify({ ...enrich, _fp: llmFp }), JSON.stringify(glossary), summary, map]);
  } catch (e) {
    // 失败降级：规则版 summary/map 不受影响（设计 §3.4）；下次刷新自动重试
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    await exec(
      "UPDATE project_profile SET llm_status = 'failed', llm_error = $2, updated_at = NOW() WHERE project_id = $1",
      [projectId, msg]).catch(() => undefined);
  }
  return await getProfileDto(projectId);
}

/* ---------- 重建（单飞 + 指纹跳过 + 失败保留旧档案） ---------- */

export function rebuildProjectProfile(projectId: number): Promise<ProjectProfileDto> {
  const running = inflight.get(projectId);
  if (running) return running;
  const task = (async (): Promise<ProjectProfileDto> => {
    try {
      // 门控（1520 §1.2 同款）：索引未建/引擎不可用/磁盘丢失 → 保留旧档案，绝不现场建索引
      const idx = await queryOne<{ indexed_at: Date | string | null }>(
        'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
      if (!idx?.indexed_at) return await getProfileDto(projectId);
      const ping = await codegraph.ping();
      if (!ping.available) return await getProfileDto(projectId);
      const root = projectCodeRoot(projectId);
      if (!existsSync(root)) return await getProfileDto(projectId);
      const status = await codegraph.status(root);
      if (!status.initialized || status.fileCount <= 0) return await getProfileDto(projectId);

      const repoRows = await query<{ name: string; dir: string; branch: string; head_sha: string }>(
        'SELECT name, dir, branch, head_sha FROM project_code_repo WHERE project_id = $1 AND enabled = true ORDER BY id',
        [projectId]);
      if (!repoRows.length) return await getProfileDto(projectId);
      const repos: ProfileRepo[] = repoRows.map(r => ({ name: r.name, dir: r.dir, branch: r.branch, headSha: r.head_sha }));

      // 指纹前置（仅磁盘读 + DB，不调 codegraph）：各仓 head_sha + wiki 内容哈希
      const wikiPages = collectAllWikiPages(root, repos);
      const fingerprint = sha256(repos.map(r => r.dir + '@' + r.headSha).sort().join('\u0001') + '\u0002' + wikiHashOf(wikiPages));
      const old = await readRow(projectId);
      // 生成模型凭证（解密失败按未配置降级，不阻塞规则档案）
      const cfg = await openGenerationModel().catch(() => null);
      const settings = await getProfileSettings(projectId);
      const llmFp = cfg ? llmFingerprintOf(PROFILE_PROMPT_VERSION, cfg.modelName, fingerprint) : null;
      // P2 QA 缺陷 2/3 修复：早退决策纳入 LLM 指纹（模型名/PROMPT_VERSION 变化 → enrich）
      // 与 wikiGen 状态（开关开启且未生成且成熟度不足 / 生成目录丢失 → rebuild），真值表见 domain 纯函数
      const decision = profileReuseDecision({
        fingerprintMatch: !!old && old.fingerprint === fingerprint,
        hasSummary: !!old?.summary_md,
        llmStatus: old?.llm_status ?? 'none',
        enrichFp: old?.enrich?._fp ?? null,
        llmFp,
        wikiGen: settings.wikiGen,
        wikiGenerated: !!old?.wiki_generated,
        wikiMaturity: old?.wiki_maturity ?? null,
        genDirExists: existsSync(join(root, '_generated_wiki')),
        hasSkeleton: !!old?.skeleton,
      });
      if (decision === 'reuse') return toDto(projectId, old);
      if (decision === 'enrich' && old && old.skeleton && cfg) {
        // 骨架可复用：仅重算富化（零 codegraph 调用）
        return await enrichAndPersist(projectId, old.skeleton, old, cfg, wikiPages);
      }

      const sk = await buildSkeleton(projectId, root, new Date(idx.indexed_at).toISOString(), repos, wikiPages);
      if (!sk) return await getProfileDto(projectId);
      sk.fingerprint = fingerprint;

      // wiki 自动生成（设计 §3.7：默认关；无 docs 或成熟度 < 阈值且模型可用才生成；失败不阻塞规则档案）
      let wikiGenerated = false;
      if (settings.wikiGen && cfg && (!sk.wiki || sk.wiki.maturity < MATURITY_THRESHOLD)) {
        try {
          const gen = await generateWikiForProject(root, sk, cfg);
          if (gen) { sk.wiki = gen; wikiGenerated = true; }
        } catch { /* 生成失败保留规则骨架 */ }
      }

      // 规则版落库（P2a 口径；富化随后覆写 summary/map/enrich/glossary）
      const summary = renderSummaryMd(sk, null, []);
      const map = renderMapMd(sk, null, []);
      await exec(
        `INSERT INTO project_profile (project_id, skeleton, enrich, glossary, summary_md, map_md, fingerprint,
           wiki_maturity, wiki_generated, llm_status, llm_error, generated_at, updated_at)
         VALUES ($1,$2::jsonb,NULL,'[]'::jsonb,$3,$4,$5,$6,$7,'none',NULL,NOW(),NOW())
         ON CONFLICT (project_id) DO UPDATE SET skeleton = EXCLUDED.skeleton, enrich = NULL, glossary = '[]'::jsonb,
           summary_md = EXCLUDED.summary_md, map_md = EXCLUDED.map_md, fingerprint = EXCLUDED.fingerprint,
           wiki_maturity = EXCLUDED.wiki_maturity, wiki_generated = EXCLUDED.wiki_generated, llm_status = 'none', llm_error = NULL,
           generated_at = NOW(), updated_at = NOW()`,
        [projectId, JSON.stringify(sk), summary, map, fingerprint, sk.wiki?.maturity ?? null, wikiGenerated]);

      if (cfg) {
        const row = await readRow(projectId);
        if (row) return await enrichAndPersist(projectId, sk, row, cfg, wikiPages);
      } else {
        // 未配生成模型 → skipped（规则档案完整可用，设计 D2）
        await exec("UPDATE project_profile SET llm_status = 'skipped', updated_at = NOW() WHERE project_id = $1", [projectId]);
      }
      return await getProfileDto(projectId);
    } catch {
      // 失败保留旧档案（设计 §3.2）；调用方 fire-and-forget，不阻塞索引/派发链路
      return await getProfileDto(projectId).catch(() => toDto(projectId, null));
    }
  })();
  const tracked = task.finally(() => { inflight.delete(projectId); });
  inflight.set(projectId, tracked);
  return tracked;
}
