/**
 * codegraph 工作进程：全服务唯一加载 codegraph 的位置。
 * 只调用其公开库 API，BFF 经 IPC 调用（见 codegraph.ts），升级 codegraph 只需改 package.json 版本并回归本文件。
 * 用途有二：需求依赖分析（检索、调用图邻居）、代码图谱页（文件依赖、调用关系、类关系）。
 * 进程隔离：索引的内存占用、解析工作线程与原生内核异常都不波及 BFF；空闲超时自行退出，由适配器按需拉起。
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
// REQ-2026-1735（R2）：进程身份（BFF fork 注入 HD_OWNER_POD/HD_PROCESS_BOOT_ID，同一 boot 父子进程一致；纯模块）
import { getProcessIdentity } from '../services/process-identity';

interface GraphNode {
  id: string;
  kind: string;
  name: string;
  filePath: string;
  startLine: number;
  endLine: number;
  qualifiedName?: string;
  signature?: string | null;
  docstring?: string | null;
}

interface GraphEdge { source: string; target: string; kind: string }

interface GraphInstance {
  close(): void;
  getFiles(): Array<{ path: string; nodeCount: number; language?: string }>;
  getStats(): { nodeCount: number; edgeCount: number; fileCount: number };
  getLastIndexedAt(): number | null;
  getIndexState(): string | null;
  searchNodes(query: string, options?: Record<string, unknown>): Array<{ node: GraphNode; score: number }>;
  getCallers(nodeId: string, maxDepth?: number): Array<{ node: GraphNode; edge: GraphEdge }>;
  getCallees(nodeId: string, maxDepth?: number): Array<{ node: GraphNode; edge: GraphEdge }>;
  getFileDependents(filePath: string): string[];
  getFileDependencies(filePath: string): string[];
  getFileDependencyPairs(): Array<{ source: string; target: string }>;
  getNodesInFile(filePath: string): GraphNode[];
  getNode(nodeId: string): GraphNode | null;
  getTypeHierarchy(nodeId: string): { nodes: Map<string, GraphNode>; edges: GraphEdge[] };
  getCode(nodeId: string): Promise<string | null>;
  sync(options?: Record<string, unknown>): Promise<unknown>;
}

interface GraphModule {
  CodeGraph: {
    init(root: string, options?: Record<string, unknown>): Promise<GraphInstance>;
    open(root: string, options?: { readOnly?: boolean; sync?: boolean }): Promise<GraphInstance>;
    openSync(root: string, options?: { readOnly?: boolean }): GraphInstance;
    isInitialized(root: string): boolean;
  };
}

interface WorkerRequest { id: number; method: string; params: Record<string, unknown> }
type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: { message: string } };

/** 空闲自退时长：REQ-2026-1588 支持 CODEGRAPH_IDLE_EXIT_MS 覆盖以便探针模拟（≥1000ms 的有限数值生效，
 *  否则回落缺省 10 分钟）；K8s manifests 不注入该 env，生产缺省行为不变 */
const IDLE_EXIT_MS = (() => {
  const v = Number(process.env.CODEGRAPH_IDLE_EXIT_MS);
  return Number.isFinite(v) && v >= 1_000 ? Math.floor(v) : 10 * 60_000;
})();
/** 文件依赖图单层最多展示的节点数（超出时按关系数量保留重要的，其余折叠计数） */
const MAX_FILE_CHILDREN = 180;
/** 调用关系图最多展示的符号数与每个符号最多展开的相邻符号数 */
const MAX_CALL_NODES = 60;
const MAX_CALL_NEIGHBORS = 12;
const MAX_FILE_SYMBOLS = 150;
/** symbolsByName 名称后缀枚举最多扫描的文件数（防超大仓库全量遍历；P2 QA 缺陷 1 修复） */
const MAX_NAME_SCAN_FILES = 4000;
const MAX_SOURCE_LINES = 200;
const MAX_SOURCE_CHARS = 30_000;
/** 图谱中展示的符号类型（不含导入、导出、属性等噪声） */
const GRAPH_SYMBOL_KINDS = new Set([
  'class', 'struct', 'interface', 'trait', 'protocol', 'union', 'enum', 'type_alias',
  'function', 'method', 'route', 'component',
]);
/** 调用关系图中不作为节点展示的类型（文件级调用方没有可读含义） */
const CALL_SKIP_KINDS = new Set(['file', 'module', 'import', 'export', 'namespace']);

let mod: GraphModule | null = null;
let loadError: string | null = null;
let version: string | null = null;
const readers = new Map<string, GraphInstance>();
let idleTimer: NodeJS.Timeout | null = null;
/** 正在建立索引的根目录：全局同时只有一个 ensureIndex 在执行（不同项目也串行，避免争抢同一 CPU/内存配额） */
let indexingRoot: string | null = null;
/** 等待执行的 ensureIndex（跨项目先进先出）；执行前向 BFF 上报 started，BFF 据此起算无进展超时 */
const indexQueue: WorkerRequest[] = [];
/** 所属根目录正在建立索引、暂缓执行的只读请求 */
const queued: WorkerRequest[] = [];
/** REQ-2026-1588：ensureIndex 打开的 writer 句柄（init/sync 两阶段），退出前逐一 close 释放索引锁 */
const activeWriters = new Set<GraphInstance>();
/** REQ-2026-1588：进行中索引任务计数，忙守卫以本计数免疫多根并发（设计 §3.2.1） */
let activeIndexJobs = 0;
/** REQ-2026-1588：关闭流程中标记，拒新活防止关闭期间打开新 writer */
let shuttingDown = false;

/* ---------- REQ-2026-1735（R2）：锁持有者 sidecar（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §6.1） ----------
 * 库锁 codegraph.lock 由库写入（不改库）；我方在锁旁写 codegraph.lock.owner.json 声明持有者身份与存活：
 * - ensureIndex 取锁前写 sidecar（ownerPod/bootId 与 BFF 一致，fork env 注入）；
 * - 索引期间双 touch：onProgress 进度驱动（覆盖库内长同步段阻塞定时器的场景）+ setInterval 兜底；
 * - close 句柄后删除 sidecar；崩溃则 touchedAt 老化 → BFF 清理判残留（活锁不删、残留可删）。
 * sidecar 写失败不阻塞索引（降级为无 sidecar 锁，清理走 mtime 回落判据）。 */

/** touch 周期（毫秒）：CODEGRAPH_LOCK_TOUCH_MS clamp [1000,60000]，缺省 15000（与 config.ts 同口径；worker 独立加载不 import config） */
const LOCK_TOUCH_MS = (() => {
  const v = Number(process.env.CODEGRAPH_LOCK_TOUCH_MS);
  return Number.isFinite(v) && v >= 1_000 ? Math.min(Math.floor(v), 60_000) : 15_000;
})();
/** 持有活 sidecar 的索引根目录（ensureIndex 全局串行，正常至多 1 个） */
const liveSidecarRoots = new Set<string>();
let sidecarTimer: NodeJS.Timeout | null = null;

function sidecarPath(root: string): string {
  return resolve(root, '.codegraph', 'codegraph.lock.owner.json');
}

function beginLockSidecar(root: string): void {
  try {
    const id = getProcessIdentity();
    mkdirSync(resolve(root, '.codegraph'), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(sidecarPath(root), JSON.stringify({
      ownerPod: id.ownerPod, bootId: id.bootId, podName: id.podName,
      pid: process.pid, startedAt: now, touchedAt: now,
    }));
    liveSidecarRoots.add(root);
    if (!sidecarTimer) {
      sidecarTimer = setInterval(() => {
        for (const r of [...liveSidecarRoots]) touchLockSidecar(r);
      }, LOCK_TOUCH_MS);
      sidecarTimer.unref?.();
    }
  } catch { /* best-effort：sidecar 写失败不阻塞索引 */ }
}

function touchLockSidecar(root: string): void {
  try {
    const p = sidecarPath(root);
    const prev = JSON.parse(readFileSync(p, 'utf8')) as Record<string, unknown>;
    prev.touchedAt = new Date().toISOString();
    writeFileSync(p, JSON.stringify(prev));
  } catch { /* best-effort：touch 失败由下一周期/进度重试 */ }
}

function endLockSidecar(root: string): void {
  liveSidecarRoots.delete(root);
  try { unlinkSync(sidecarPath(root)); } catch { /* 可能已不存在 */ }
  if (liveSidecarRoots.size === 0 && sidecarTimer) {
    clearInterval(sidecarTimer);
    sidecarTimer = null;
  }
}

function load(): GraphModule {
  if (mod) return mod;
  if (loadError) throw new Error(loadError);
  try {
    const loaded = require('@colbymchenry/codegraph') as GraphModule;
    if (!loaded || typeof loaded.CodeGraph?.openSync !== 'function') {
      throw new Error('CodeGraph 导出不符合预期');
    }
    mod = loaded;
    version = String((require('@colbymchenry/codegraph/package.json') as { version?: string }).version ?? '');
    return mod;
  } catch (e) {
    loadError = 'codegraph 库不可用：' + (e instanceof Error ? e.message : String(e));
    throw new Error(loadError);
  }
}

function closeReader(root: string): void {
  const cg = readers.get(root);
  if (!cg) return;
  readers.delete(root);
  try { cg.close(); } catch { /* 关闭失败不影响后续重新打开 */ }
}

function reader(root: string): GraphInstance {
  let cg = readers.get(root);
  if (cg) return cg;
  cg = load().CodeGraph.openSync(root, { readOnly: true });
  readers.set(root, cg);
  return cg;
}

function lite(n: GraphNode): GraphNode {
  return { id: n.id, kind: n.kind, name: n.name, filePath: n.filePath, startLine: n.startLine, endLine: n.endLine };
}

/** 图谱节点：基本信息 + 签名 + 文档注释首行 */
function symbol(n: GraphNode): Record<string, unknown> {
  const doc = String(n.docstring ?? '').split('\n').map(s => s.trim()).find(Boolean) ?? '';
  return { ...lite(n), signature: n.signature ?? null, doc: doc.slice(0, 160) };
}

function readStatus(root: string): Record<string, unknown> {
  const m = load();
  if (!m.CodeGraph.isInitialized(root)) {
    return { initialized: false, fileCount: 0, nodeCount: 0, edgeCount: 0, lastIndexedAt: null, state: null, version };
  }
  const cg = reader(root);
  const stats = cg.getStats();
  return {
    initialized: true,
    fileCount: Number(stats.fileCount ?? cg.getFiles().length),
    nodeCount: Number(stats.nodeCount ?? 0),
    edgeCount: Number(stats.edgeCount ?? 0),
    lastIndexedAt: cg.getLastIndexedAt(),
    state: cg.getIndexState(),
    version,
  };
}

function cleanDir(dir: string): string {
  return String(dir ?? '').replace(/^\/+|\/+$/g, '');
}

/** 文件依赖图的一层：prefix = 代码库在索引中的目录，dir = 代码库内的当前目录（空 = 根目录）。
 *  目录下的直接子项（子目录 / 文件）是节点，文件之间的依赖按子项汇总成边；
 *  指向当前目录之外的依赖不画线，按「本代码库其它目录」或「其它代码库」汇总计数。 */
function fileGraph(p: Record<string, unknown>): Record<string, unknown> {
  const root = String(p.root ?? '');
  const base = cleanDir(String(p.prefix ?? ''));
  const dir = cleanDir(String(p.dir ?? ''));
  const full = dir ? base + '/' + dir : base;
  const cg = reader(root);
  const childKey = (path: string): string | null => {
    if (!path.startsWith(full + '/')) return null;
    const rest = path.slice(full.length + 1);
    const slash = rest.indexOf('/');
    return slash === -1 ? rest : rest.slice(0, slash) + '/';
  };
  interface Child { name: string; path: string; kind: 'dir' | 'file'; fileCount: number; nodeCount: number; degree: number }
  const children = new Map<string, Child>();
  const files = cg.getFiles().filter(f => f.path.startsWith(full + '/'));
  let nodeCount = 0;
  for (const f of files) {
    const key = childKey(f.path)!;
    const isDir = key.endsWith('/');
    const name = isDir ? key.slice(0, -1) : key;
    let child = children.get(key);
    if (!child) {
      child = { name, path: dir ? dir + '/' + name : name, kind: isDir ? 'dir' : 'file', fileCount: 0, nodeCount: 0, degree: 0 };
      children.set(key, child);
    }
    child.fileCount++;
    child.nodeCount += f.nodeCount;
    nodeCount += f.nodeCount;
  }
  const edgeCount = new Map<string, number>();
  const external = new Map<string, number>();
  for (const pair of cg.getFileDependencyPairs()) {
    const source = childKey(pair.source);
    if (!source) continue;
    const target = childKey(pair.target);
    if (target && target !== source) {
      const key = source + '\u0000' + target;
      const count = (edgeCount.get(key) ?? 0) + 1;
      edgeCount.set(key, count);
      children.get(source)!.degree += 1;
      children.get(target)!.degree += 1;
      continue;
    }
    if (!target) {
      // 目标在当前目录之外：本代码库内的其它目录，或别的代码库
      const label = pair.target.startsWith(base + '/') ? '__inside__' : pair.target.split('/')[0];
      external.set(label, (external.get(label) ?? 0) + 1);
    }
  }
  // 节点过多时保留关系最多的，其余只报告数量
  let list = [...children.values()];
  let hidden = 0;
  if (list.length > MAX_FILE_CHILDREN) {
    list.sort((a, b) => b.degree - a.degree || b.nodeCount - a.nodeCount);
    const kept = new Set(list.slice(0, MAX_FILE_CHILDREN));
    hidden = list.length - MAX_FILE_CHILDREN;
    list = list.filter(c => kept.has(c)).sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
  }
  const visible = new Set(list.map(c => (c.kind === 'dir' ? c.name + '/' : c.name)));
  const edges = [...edgeCount.entries()]
    .filter(([key]) => { const [s, t] = key.split('\u0000'); return visible.has(s) && visible.has(t); })
    .map(([key, count]) => { const [source, target] = key.split('\u0000'); return { source, target, count }; });
  // REQ-2026-1706 D2：仅对最终展示的文件子项计算可展示符号数（GRAPH_SYMBOL_KINDS 过滤，与 fileSymbols 同口径，
  // 不受 150 上限影响）；目录子项与被折叠子项不枚举，控制单层只读查询次数（≤MAX_FILE_CHILDREN）。
  const symbolCounts = new Map<string, number>();
  for (const c of list) {
    if (c.kind !== 'file') continue;
    let n = 0;
    try { n = cg.getNodesInFile(base + '/' + c.path).filter(x => GRAPH_SYMBOL_KINDS.has(x.kind)).length; } catch { n = 0; }
    symbolCounts.set(c.path, n);
  }
  return {
    dir,
    children: list.map(c => c.kind === 'file'
      ? { name: c.name, path: c.path, kind: c.kind, fileCount: c.fileCount, nodeCount: c.nodeCount, symbolCount: symbolCounts.get(c.path) ?? 0 }
      : { name: c.name, path: c.path, kind: c.kind, fileCount: c.fileCount, nodeCount: c.nodeCount }),
    edges,
    external: [...external.entries()].map(([target, count]) => ({
      target: target === '__inside__' ? '本代码库的其它目录' : target, count,
    })),
    hidden,
    totals: { files: files.length, nodeCount },
  };
}

/** 取图谱页指定的符号，并确认它属于当前代码库（prefix = 代码库在索引中的目录） */
function scopedNode(cg: GraphInstance, nodeId: string, prefix: string): GraphNode {
  const node = cg.getNode(nodeId);
  if (!node || !node.filePath.startsWith(cleanDir(prefix) + '/')) throw new Error('符号不在当前代码库的索引中，可能索引已更新，请刷新后重试');
  return node;
}

/** 调用关系图：以指定符号为中心，按层数展开调用者 / 被调用者，返回节点与带类型的调用边 */
function callGraph(p: Record<string, unknown>): Record<string, unknown> {
  const cg = reader(String(p.root ?? ''));
  const depth = Math.min(3, Math.max(1, Number(p.depth) || 1));
  const direction = p.direction === 'callers' || p.direction === 'callees' ? p.direction : 'both';
  const center = scopedNode(cg, String(p.nodeId ?? ''), String(p.prefix ?? ''));
  const nodes = new Map<string, Record<string, unknown>>([[center.id, symbol(center)]]);
  const edges = new Map<string, GraphEdge>();
  let truncated = false;
  const visit = (node: GraphNode, edge: GraphEdge, next: string[]) => {
    const key = edge.source + '|' + edge.target + '|' + edge.kind;
    if (!edges.has(key)) edges.set(key, { source: edge.source, target: edge.target, kind: edge.kind });
    if (nodes.has(node.id)) return;
    if (nodes.size >= MAX_CALL_NODES) { truncated = true; return; }
    nodes.set(node.id, symbol(node));
    next.push(node.id);
  };
  let frontier = [center.id];
  for (let level = 0; level < depth && frontier.length; level++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const pick of [
        direction === 'callees' ? null : cg.getCallers(id, 1),
        direction === 'callers' ? null : cg.getCallees(id, 1),
      ]) {
        if (!pick) continue;
        const usable = pick.filter(x => x?.node && !CALL_SKIP_KINDS.has(x.node.kind));
        // 同文件内的优先，其余按索引顺序；超出上限的相邻符号只计数
        usable.sort((a, b) => Number(a.node.filePath !== center.filePath) - Number(b.node.filePath !== center.filePath));
        if (usable.length > MAX_CALL_NEIGHBORS) truncated = true;
        for (const x of usable.slice(0, MAX_CALL_NEIGHBORS)) visit(x.node, x.edge, next);
      }
    }
    frontier = next;
  }
  return { center: symbol(center), nodes: [...nodes.values()], edges: [...edges.values()], truncated };
}

/** 类关系图：指定类 / 接口的继承与实现关系（上溯祖先、下查后代） */
function typeGraph(p: Record<string, unknown>): Record<string, unknown> {
  const cg = reader(String(p.root ?? ''));
  const center = scopedNode(cg, String(p.nodeId ?? ''), String(p.prefix ?? ''));
  const sub = cg.getTypeHierarchy(center.id);
  return {
    center: symbol(center),
    nodes: [...sub.nodes.values()].map(symbol),
    edges: sub.edges.map(e => ({ source: e.source, target: e.target, kind: e.kind })),
    truncated: false,
  };
}

async function run(req: WorkerRequest): Promise<unknown> {
  const p = req.params;
  const root = String(p.root ?? '');
  switch (req.method) {
    case 'ping': {
      // node:sqlite 是 codegraph 的存储后端：Node 22.5 之前（及 23.4 之前的 23.x）不存在该内置模块
      const [major, minor] = process.versions.node.split('.').map(Number);
      const nodeOk = major > 23 || (major === 23 && minor >= 4) || (major === 22 && minor >= 5);
      if (!nodeOk) {
        return { available: false, version: null, error: `codegraph 需要 Node ≥ 22.5（当前 ${process.versions.node}）`, node: process.versions.node };
      }
      try {
        load();
        return { available: true, version, error: null, node: process.versions.node };
      } catch (e) {
        return { available: false, version: null, error: e instanceof Error ? e.message : String(e), node: process.versions.node };
      }
    }
    case 'status':
      return readStatus(root);
    case 'files':
      return reader(root).getFiles().map(f => ({ path: f.path, nodeCount: f.nodeCount }));
    case 'search': {
      const terms = Array.isArray(p.terms) ? (p.terms as string[]) : [];
      const limit = Number(p.limit) > 0 ? Number(p.limit) : 40;
      const cg = reader(root);
      return terms.map(term => {
        let hits: Array<{ node: GraphNode; score: number }> = [];
        try { hits = cg.searchNodes(term, { limit, indexedTextOnly: true }); } catch { hits = []; }
        return { term, hits: hits.map(r => ({ ...lite(r.node), score: Number(r.score) || 0 })) };
      });
    }
    case 'neighbors': {
      const ids = Array.isArray(p.nodeIds) ? (p.nodeIds as string[]) : [];
      const depth = Number(p.depth) > 0 ? Number(p.depth) : 1;
      const cg = reader(root);
      return ids.map(id => {
        const out = new Set<string>();
        try {
          for (const x of cg.getCallers(id, depth)) if (x?.node) out.add(x.node.id);
          for (const x of cg.getCallees(id, depth)) if (x?.node) out.add(x.node.id);
        } catch { /* 节点已不在索引中：按无邻居处理 */ }
        out.delete(id);
        return { id, neighbors: [...out] };
      });
    }
    case 'fileRelations': {
      const paths = Array.isArray(p.paths) ? (p.paths as string[]) : [];
      const cg = reader(root);
      return paths.map(path => {
        let dependents: string[] = [];
        let dependencies: string[] = [];
        try { dependents = cg.getFileDependents(path); } catch { dependents = []; }
        try { dependencies = cg.getFileDependencies(path); } catch { dependencies = []; }
        return { path, dependents, dependencies };
      });
    }
    case 'fileGraph':
      return fileGraph(p);
    case 'fileSymbols': {
      const cg = reader(root);
      const path = String(p.path ?? '');
      // REQ-2026-1706 D2：items 语义不变（过滤+排序+150 上限）；additive 新增 total/truncated 诚实化上限
      const all = cg.getNodesInFile(path)
        .filter(n => GRAPH_SYMBOL_KINDS.has(n.kind))
        .sort((a, b) => a.startLine - b.startLine || b.endLine - a.endLine);
      const items = all.slice(0, MAX_FILE_SYMBOLS).map(symbol);
      return { items, total: all.length, truncated: all.length > MAX_FILE_SYMBOLS };
    }
    case 'callGraph':
      return callGraph(p);
    case 'typeGraph':
      return typeGraph(p);
    case 'searchSymbols': {
      const cg = reader(root);
      const q = String(p.q ?? '').trim();
      const prefix = cleanDir(String(p.prefix ?? '')) + '/';
      const limit = Math.min(50, Math.max(1, Number(p.limit) || 20));
      if (!q) return [];
      return cg.searchNodes(q, { limit: 120, indexedTextOnly: true })
        .map(r => r.node)
        .filter(n => n.filePath.startsWith(prefix) && GRAPH_SYMBOL_KINDS.has(n.kind))
        .slice(0, limit)
        .map(symbol);
    }
    case 'symbolsByName': {
      // 名称后缀/种类枚举专用接口（P2 QA 缺陷 1）：searchSymbols 是 FTS 全文检索（词元前缀），
      // 不保证名称后缀命中（OrderService 搜 'Service' 可能零命中）；本接口枚举 prefix 下文件，
      // 按 name.endsWith(suffix) 精确过滤。suffixes 空 = 不限名称（仅按 kinds 过滤，如 route 枚举）。
      // searchSymbols 的通用全文检索语义保持不变。
      const cg = reader(root);
      const prefix = cleanDir(String(p.prefix ?? '')) + '/';
      const suffixes = Array.isArray(p.suffixes)
        ? (p.suffixes as unknown[]).filter((s): s is string => typeof s === 'string' && !!s)
        : [];
      const kinds = Array.isArray(p.kinds) && (p.kinds as unknown[]).length
        ? new Set((p.kinds as unknown[]).filter((k): k is string => typeof k === 'string'))
        : GRAPH_SYMBOL_KINDS;
      const limit = Math.min(200, Math.max(1, Number(p.limit) || 60));
      const files = cg.getFiles().map(f => f.path).filter(fp => fp.startsWith(prefix)).sort();
      const out: Array<Record<string, unknown>> = [];
      for (const fp of files.slice(0, MAX_NAME_SCAN_FILES)) {
        let nodes: GraphNode[];
        try { nodes = cg.getNodesInFile(fp); } catch { continue; }
        for (const n of nodes) {
          if (!kinds.has(n.kind)) continue;
          if (suffixes.length && !suffixes.some(s => n.name.endsWith(s))) continue;
          out.push(symbol(n));
          if (out.length >= limit) return out;
        }
      }
      return out;
    }
    case 'nodeSource': {
      const cg = reader(root);
      const node = scopedNode(cg, String(p.nodeId ?? ''), String(p.prefix ?? ''));
      const raw = await cg.getCode(node.id);
      // REQ-2026-1706 D1：code 仍为截断后源码（语义不变）；additive 新增 truncated/totalLines/shownLines。
      // 省略号标记统一为独立一行 '\n…'（cosmetic 归一，无消费方解析该标记）。
      if (raw == null) return { node: symbol(node), code: null, truncated: false, totalLines: 0, shownLines: 0 };
      const allLines = raw.split('\n');
      const totalLines = allLines.length;
      const lineLimited = allLines.slice(0, MAX_SOURCE_LINES);
      let body = lineLimited.join('\n');
      const lineTruncated = totalLines > MAX_SOURCE_LINES;
      let charTruncated = false;
      if (body.length > MAX_SOURCE_CHARS) { body = body.slice(0, MAX_SOURCE_CHARS); charTruncated = true; }
      const truncated = lineTruncated || charTruncated;
      // 完整源码行数：字符截断时按 body 内换行数计（末行可能被切断，不计为完整行）；否则为行上限内的行数
      const shownLines = charTruncated ? body.split('\n').length - 1 : lineLimited.length;
      const code = body + (truncated ? '\n…' : '');
      return { node: symbol(node), code, truncated, totalLines, shownLines };
    }
    case 'closeRoot':
      closeReader(root);
      return { ok: true };
    default:
      throw new Error('未知的 codegraph 工作进程方法：' + req.method);
  }
}

async function ensureIndex(req: WorkerRequest): Promise<unknown> {
  const root = String(req.params.root ?? '');
  const m = load();
  closeReader(root);
  const started = Date.now();
  // REQ-2026-1735（R2）：取锁前写持有者 sidecar；索引期间进度 + 定时器双 touch；结束后删除（设计 §6.1）
  beginLockSidecar(root);
  try {
    const onProgress = (progress: { phase: string; current: number; total: number; currentFile?: string }) => {
      touchLockSidecar(root); // 进度驱动 touch：库内长同步段阻塞定时器时仍持续证明存活
      if (process.connected) {
        process.send!({
          event: 'progress', id: req.id,
          data: { phase: progress.phase, current: progress.current, total: progress.total, currentFile: progress.currentFile },
        });
      }
    };
    if (!m.CodeGraph.isInitialized(root)) {
      const cg = await m.CodeGraph.init(root, { index: true, onProgress });
      activeWriters.add(cg); // REQ-2026-1588：登记句柄供关闭信号 close（init 进行中句柄不可达，由限时等待兜底，设计 §5 R1）
      try {
        cg.close();
      } finally {
        activeWriters.delete(cg);
      }
      return { ...readStatus(root), action: 'init', seconds: (Date.now() - started) / 1000 };
    }
    const cg = await m.CodeGraph.open(root, { sync: false });
    activeWriters.add(cg); // REQ-2026-1588：登记 sync 写入句柄，SIGTERM/关闭指令/disconnect 时先 close 释锁
    try {
      await cg.sync({ onProgress });
    } finally {
      activeWriters.delete(cg);
      cg.close();
    }
    return { ...readStatus(root), action: 'sync', seconds: (Date.now() - started) / 1000 };
  } finally {
    endLockSidecar(root);
  }
}

function respond(res: WorkerResponse): void {
  if (process.connected) process.send!(res);
}

async function handle(req: WorkerRequest): Promise<void> {
  try {
    const result = req.method === 'ensureIndex' ? await ensureIndex(req) : await run(req);
    respond({ id: req.id, ok: true, result });
  } catch (e) {
    respond({ id: req.id, ok: false, error: { message: e instanceof Error ? e.message : String(e) } });
  }
}

/** 取出下一个等待中的索引任务开始执行（全局同时只有一个；正在建索引或无等待任务时为空操作）。
 *  开始前向 BFF 上报 started：BFF 从此刻起才计算无进展超时，在 worker 中排队的时间不计入 */
function runNextIndex(): void {
  if (indexingRoot !== null || !indexQueue.length) return;
  const next = indexQueue.shift()!;
  indexingRoot = String(next.params?.root ?? '');
  activeIndexJobs++; // REQ-2026-1588：忙守卫计数
  if (process.connected) process.send!({ event: 'started', id: next.id });
  void handle(next).finally(() => {
    activeIndexJobs--;
    indexingRoot = null;
    // 先放行等待该根的只读请求（等待最久，且此刻读到的正是刚建好的索引），再开始下一个索引任务
    for (const r of queued.splice(0)) dispatch(r);
    runNextIndex();
  });
}

/** 索引任务（ensureIndex）跨项目先进先出串行；只读请求仅在其所属根目录正在建索引时排队，其它根目录的查询不受阻塞 */
function dispatch(req: WorkerRequest): void {
  const root = String(req.params?.root ?? '');
  if (req.method === 'ensureIndex') {
    indexQueue.push(req);
    runNextIndex();
    return;
  }
  if (indexingRoot !== null && indexingRoot === root) {
    queued.push(req);
    return;
  }
  void handle(req);
}

function armIdle(): void {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    // REQ-2026-1588：忙时（索引进行中 / 有排队请求）禁止空闲自退，重新 arm 整段时长；
    // 忙结束后若无新消息，下一次到期正常自退（既有空闲回收语义保留）
    if (indexingRoot !== null || indexQueue.length > 0 || queued.length > 0) { armIdle(); return; }
    for (const root of [...readers.keys()]) closeReader(root);
    process.exit(0);
  }, IDLE_EXIT_MS);
}

/** REQ-2026-1588：关闭全部 writer/reader 句柄（尽力而为；close 失败不阻断退出，残留由 BFF 启动清理兜底） */
function closeAllHandles(): void {
  for (const cg of [...activeWriters]) {
    try { cg.close(); } catch { /* 关闭失败不影响退出 */ }
    activeWriters.delete(cg);
  }
  for (const root of [...readers.keys()]) closeReader(root);
}

/** REQ-2026-1588：统一优雅退出——先关句柄释放索引锁再 exit(0)；id 为数字时退出前回应答（IPC shutdown 路径）。
 *  幂等：重复 shutdown 指令/信号忽略。 */
function gracefulExit(id?: number): void {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  closeAllHandles();
  // REQ-2026-1735（R2）：正常退出删除持有者 sidecar（库锁已随 close 释放）；崩溃路径 sidecar 老化由 BFF 清理判残留
  for (const r of [...liveSidecarRoots]) endLockSidecar(r);
  if (typeof id === 'number') respond({ id, ok: true, result: { closed: true } });
  process.exit(0);
}

process.on('message', (msg: WorkerRequest) => {
  if (!msg || typeof msg.id !== 'number' || typeof msg.method !== 'string') return;
  // REQ-2026-1588：IPC 关闭指令在排队/计时之前拦截（协议见设计 §3.3.2）
  if (msg.method === 'shutdown') { gracefulExit(msg.id); return; }
  if (shuttingDown) { respond({ id: msg.id, ok: false, error: { message: 'codegraph 工作进程正在关闭' } }); return; }
  armIdle();
  dispatch(msg);
});

// REQ-2026-1588：SIGTERM/SIGINT 优雅退出（改前无处理器，被信号击杀致 writer 未关、锁残留）
process.on('SIGTERM', () => gracefulExit());
process.on('SIGINT', () => gracefulExit());

process.on('disconnect', () => {
  // REQ-2026-1588：兜底同时关 writer（覆盖 BFF 单独崩溃、worker 尚存时的释锁）
  gracefulExit();
});
