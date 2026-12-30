import { existsSync } from 'node:fs';
import { queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  codegraph, type FileGraphDto, type FileSymbolsDto, type GraphSymbolDto, type NodeSourceDto, type SymbolGraphDto,
} from '../adapters/codegraph';
import { projectCodeRoot, repoDirName, resolveBoundRepos, type BoundRepo } from './code-index-service';
import { extractTerms, plainText } from './text-terms';

/**
 * 代码图谱页：把「一个代码库」在项目代码索引中的那部分读出来，供界面绘制图谱。
 * 索引按项目建立（见 code-index-service），每个代码库在索引里是一个目录；这里只读取该目录下的数据，
 * 相邻符号可以落在别的代码库（界面上以不同样式标出）。
 */

interface RepoGraphScope {
  projectId: number;
  repo: BoundRepo;
  /** 项目索引根目录 */
  root: string;
  /** 该代码库在索引中的目录 */
  prefix: string;
}

const SYMBOL_KINDS_QUERY_LIMIT = 20;

function cleanDir(dir: string): string {
  return String(dir ?? '').replace(/^\/+|\/+$/g, '');
}

/** 解析图谱范围：项目已有索引、代码库属于项目且已纳入分析；不满足时给出可操作的提示 */
async function scope(projectId: number, repoId: string): Promise<RepoGraphScope> {
  await codegraph.requireAvailable();
  const idx = await queryOne<{ indexed_at: string | Date | null }>(
    'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx?.indexed_at) throw new AdapterError('该项目尚未建立代码索引：请先在「代码库」页的「代码分析」中点「更新索引」');
  const repo = (await resolveBoundRepos(projectId, { syncIfMissing: false })).find(r => r.repoId === repoId);
  if (!repo) throw new AdapterError('该代码库不属于当前项目，或已被移出项目');
  const row = await queryOne<{ dir: string; enabled: boolean }>(
    'SELECT dir, enabled FROM project_code_repo WHERE project_id = $1 AND provider = $2 AND repo_id = $3',
    [projectId, repo.provider, repo.repoId]);
  if (row && !row.enabled) throw new AdapterError('该代码库未纳入代码分析：请在「代码分析范围」中勾选它并更新索引');
  return { projectId, repo, root: projectCodeRoot(projectId), prefix: row?.dir || repoDirName(repo) };
}

/** 文件依赖图的某一层：dir 为代码库内的目录（空 = 根目录），节点是其直接子项 */
export async function fileGraph(projectId: number, repoId: string, dir: string): Promise<FileGraphDto & { repo: string }> {
  const s = await scope(projectId, repoId);
  const graph = await codegraph.fileGraph(s.root, s.prefix, cleanDir(dir));
  return { ...graph, repo: s.repo.name };
}

/** 某文件内的符号（函数、类、接口等）；REQ-2026-1706 D2 additive 透传 total/truncated（items 语义不变） */
export async function fileSymbols(projectId: number, repoId: string, path: string): Promise<FileSymbolsDto> {
  const s = await scope(projectId, repoId);
  const full = s.prefix + '/' + cleanDir(path);
  const r = await codegraph.fileSymbolsInfo(s.root, full);
  return { items: r.items.map(x => trimPath(x, s.prefix)), total: r.total, truncated: r.truncated };
}

function requireRepoNode(nodeId: string): string {
  if (!nodeId || nodeId.length > 128) throw new AdapterError('缺少符号标识');
  return nodeId;
}

/** 调用关系图：以指定符号为中心展开调用者 / 被调用者。坐标路径统一为相对代码库根目录 */
export async function callGraph(
  projectId: number, repoId: string, nodeId: string, depth: number, direction: 'callers' | 'callees' | 'both',
): Promise<SymbolGraphDto> {
  const s = await scope(projectId, repoId);
  const graph = await codegraph.callGraph(s.root, s.prefix, requireRepoNode(nodeId), depth, direction);
  return {
    center: trimPath(graph.center, s.prefix),
    nodes: graph.nodes.map(n => trimPath(n, s.prefix)),
    edges: graph.edges,
    truncated: graph.truncated,
  };
}

/** 类关系图：指定类 / 接口的继承与实现关系 */
export async function typeGraph(projectId: number, repoId: string, nodeId: string): Promise<SymbolGraphDto> {
  const s = await scope(projectId, repoId);
  const graph = await codegraph.typeGraph(s.root, s.prefix, requireRepoNode(nodeId));
  return {
    center: trimPath(graph.center, s.prefix),
    nodes: graph.nodes.map(n => trimPath(n, s.prefix)),
    edges: graph.edges,
    truncated: graph.truncated,
  };
}

/** 在当前代码库内按名称搜索文件中的符号 */
export async function searchSymbols(projectId: number, repoId: string, query: string): Promise<GraphSymbolDto[]> {
  const s = await scope(projectId, repoId);
  const symbols = await codegraph.searchSymbols(s.root, s.prefix, query, SYMBOL_KINDS_QUERY_LIMIT);
  return symbols.map(n => trimPath(n, s.prefix));
}

/** 符号源码（过长时截断）；REQ-2026-1706 D1 additive 透传 truncated/totalLines/shownLines */
export async function nodeSource(projectId: number, repoId: string, nodeId: string): Promise<NodeSourceDto> {
  const s = await scope(projectId, repoId);
  const result = await codegraph.nodeSource(s.root, s.prefix, requireRepoNode(nodeId));
  return {
    node: trimPath(result.node, s.prefix),
    code: result.code,
    truncated: result.truncated,
    totalLines: result.totalLines,
    shownLines: result.shownLines,
  };
}

/** 索引中的文件路径带代码库目录前缀，返回界面前去掉；不在该代码库内的节点保留原路径并标记 outside */
function trimPath<T extends { filePath: string }>(node: T, prefix: string): T & { outside: boolean } {
  const inside = node.filePath.startsWith(prefix + '/');
  return { ...node, filePath: inside ? node.filePath.slice(prefix.length + 1) : node.filePath, outside: !inside };
}

/** 项目上下文包 P3（设计 §4.4）：需求文本 → 代码检索（MCP search_project_code 的 BFF 代理端点）。
 *  门控与 1520 同款（索引 ready/引擎可用/磁盘就绪）；3s 预算 race；**绝不现场建索引**；
 *  任何失败/未就绪 → available=false + 中文原因（如实降级，不抛错）。跨仓库全索引检索（项目级）。 */
export async function searchProjectCode(projectId: number, q: string, limit = 20): Promise<{
  available: boolean;
  reason?: string;
  indexedAt?: string;
  hits?: Array<{ name: string; kind: string; filePath: string; startLine: number; endLine: number; score: number }>;
}> {
  const idx = await queryOne<{ indexed_at: Date | string | null }>(
    'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx?.indexed_at) return { available: false, reason: '代码索引未建立（请先在代码库页更新索引）' };
  const ping = await codegraph.ping();
  if (!ping.available) return { available: false, reason: '代码图谱引擎不可用：' + (ping.error || '未知原因') };
  const root = projectCodeRoot(projectId);
  if (!existsSync(root)) return { available: false, reason: '索引工作区丢失（请更新索引）' };
  const terms = extractTerms(plainText(q));
  if (!terms.length) return { available: false, reason: '查询无有效词项' };
  let timer: NodeJS.Timeout | undefined;
  try {
    const work = (async () => {
      const termHits = await codegraph.search(root, terms.slice(0, 120), 40);
      const byId = new Map<string, { name: string; kind: string; filePath: string; startLine: number; endLine: number; score: number }>();
      for (const t of termHits) {
        for (const h of t.hits) {
          const prev = byId.get(h.id);
          if (prev) prev.score += h.score;
          else byId.set(h.id, { name: h.name, kind: h.kind, filePath: h.filePath, startLine: h.startLine, endLine: h.endLine, score: h.score });
        }
      }
      const hits = [...byId.values()]
        .sort((a, b) => b.score - a.score || (a.filePath < b.filePath ? -1 : 1))
        .slice(0, limit);
      return { available: true as const, indexedAt: new Date(idx.indexed_at!).toISOString(), hits };
    })();
    work.catch(() => undefined); // race 落败后 inner 仍可能 reject：防 unhandled rejection（1520 同款）
    const budget = new Promise<{ available: false; reason: string }>(res => {
      timer = setTimeout(() => res({ available: false, reason: '检索超预算（3s），请稍后重试' }), 3_000);
      timer.unref?.();
    });
    return await Promise.race([work, budget]);
  } catch (e) {
    return { available: false, reason: '检索失败：' + (e instanceof Error ? e.message : String(e)).slice(0, 200) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
