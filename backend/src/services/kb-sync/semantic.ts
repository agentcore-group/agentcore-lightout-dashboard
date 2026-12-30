import { camelSplit, sha256Hex } from './paw14';
import type { KbAssetKind, KbManifestRow, KbStaleItem, KbStaleSummary } from './store';

/**
 * REQ-2026-1684：四类语义资料（业务流程/模块职责/状态转换/上下游关系）推导与生成（设计
 * docs/design/2026-12-21-req-2026-1684-kb-semantic-sync.md §3/§4/§6）。
 * 全部确定性规则推导（无 LLM、不解析源码正文）：fileSymbols + fileRelations 之上的纯计算；
 * 与 paw14 并存、独立 assetId scheme（:sem: 中缀）与文件名前缀（pawsem-），互不认领。
 * 红线沿用一期 §8.1：资料不含完整源码、signature/doc、密钥、日志、内部地址。
 * 推导/生成规则任何变更必须 bump SEM_RULES_VERSION（触发全量重算，设计 §4.4）。
 */

export const SEM_RULES_VERSION = 'sem-v1';

/** 单仓库语义主题总数保险丝（设计 §3.6）：超出按 (kind, topicKey) 字典序确定性截断 */
export const SEM_TOPIC_LIMIT = 400;

/** 单主题正文上限（设计 §3.6）：≤400 行且 ≤16KB */
export const SEM_MAX_LINES = 400;
export const SEM_MAX_BYTES = 16 * 1024;

export type SemKind = 'flow' | 'module' | 'state' | 'rel';

export const SEM_KINDS: SemKind[] = ['flow', 'module', 'state', 'rel'];

export const SEM_KIND_LABELS: Record<SemKind, string> = {
  flow: '业务流程', module: '模块职责', state: '状态转换', rel: '上下游关系',
};

/** 状态转换动词冻结表（设计 §3.4；camelSplit 首词命中才计入，变更须 bump SEM_RULES_VERSION） */
export const SEM_TRANSITION_VERBS = new Set(
  ('transition advance mark set fail succeed complete cancel resume retry recover requeue enqueue claim finish ' +
    'start stop enable disable retire publish supersede reset release acquire approve reject dispatch pause submit review')
    .split(' '),
);

/** 模块目录门槛：直接 symbolFiles ≥3（设计 §3.1，只看直接文件不递归） */
export const SEM_MODULE_MIN_FILES = 3;

/** fileRelations 批量分片上限（设计 §3.0） */
export const SEM_RELATIONS_BATCH = 50;

export interface SemSymbol {
  name: string;
  /** codegraph GRAPH_SYMBOL_KINDS 口径；一期投影缺 kind 时引擎补空串（名称规则仍生效） */
  kind: string;
  startLine: number;
}

export interface SemScanEntry {
  fileSha: string;
  symbols: SemSymbol[];
}

/** 作业内扫描缓存（设计 §0 架构要点）：path → 字节 SHA + 符号；语义推导全部在其上纯计算 */
export type SemScanCache = Record<string, SemScanEntry>;

export interface SemTopic {
  kind: SemKind;
  topicKey: string;
  /** sourceUri 锚点文件（设计 §6.3）：flow/state=主题文件；module/rel=成员字典序首文件 */
  anchorPath: string;
  /** module/rel 的目录；flow/state 为锚点父目录 */
  dir: string;
}

export interface SemRelations {
  dependents: string[];
  dependencies: string[];
}

export type SemRelationsMap = Record<string, SemRelations>;
export type SemRelationsOf = (paths: string[]) => Promise<SemRelationsMap>;

const EMPTY_RELATIONS: SemRelations = { dependents: [], dependencies: [] };

/** 路径字典序（冻结排序口径） */
export function sortPaths(paths: Iterable<string>): string[] {
  return [...paths].sort();
}

/** 直接父目录（仓库根文件 → ''） */
export function parentDirOf(path: string): string {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** 文件符号按 startLine 升序（适配器已排序，此处兜底保证确定性） */
export function symbolsOf(cache: SemScanCache, path: string): SemSymbol[] {
  return [...(cache[path]?.symbols ?? [])].sort((a, b) => a.startLine - b.startLine);
}

/** 首符号 = startLine 最小符号（总体已过滤零符号文件，必存在） */
export function firstSymbolOf(cache: SemScanCache, path: string): SemSymbol | null {
  return symbolsOf(cache, path)[0] ?? null;
}

/** 模块目录划分（设计 §3.1）：直接 symbolFiles ≥3 的目录，升序 */
export function deriveModuleDirs(cache: SemScanCache): string[] {
  const counts = new Map<string, number>();
  for (const path of Object.keys(cache)) {
    const d = parentDirOf(path);
    counts.set(d, (counts.get(d) ?? 0) + 1);
  }
  return sortPaths([...counts.entries()].filter(([, n]) => n >= SEM_MODULE_MIN_FILES).map(([d]) => d));
}

/** 目录的直接成员文件（路径升序） */
export function directFilesOf(cache: SemScanCache, dir: string): string[] {
  return sortPaths(Object.keys(cache).filter(p => parentDirOf(p) === dir));
}

/** flow 入口规则（设计 §3.3）：路径含目录段 routes（任意深度）或 assets/js/views-*.js */
export function isFlowEntry(path: string): boolean {
  const segs = path.split('/').filter(Boolean);
  if (segs.includes('routes')) return true;
  return segs.length === 3 && segs[0] === 'assets' && segs[1] === 'js'
    && /^views-[^/]+\.js$/.test(segs[2]);
}

const STATE_NAME_KINDS = new Set(['type_alias', 'interface', 'class', 'enum', 'union', 'struct']);

/** 状态定义符号规则（设计 §3.4） */
export function isStateDefSymbol(s: SemSymbol): boolean {
  if (s.kind === 'enum') return true;
  if (/(State|Status)$/.test(s.name) && STATE_NAME_KINDS.has(s.kind)) return true;
  return /(StateMachine|Transition|Transitions)$/.test(s.name);
}

/** 状态定义文件：含 ≥1 个状态定义符号 */
export function isStateDefFile(cache: SemScanCache, path: string): boolean {
  return symbolsOf(cache, path).some(isStateDefSymbol);
}

/** 转换函数（设计 §3.4）：kind ∈ {function, method} 且 camelSplit 首词 ∈ 冻结动词表 */
export function isTransitionSymbol(s: SemSymbol): boolean {
  if (s.kind !== 'function' && s.kind !== 'method') return false;
  return SEM_TRANSITION_VERBS.has(camelSplit(s.name).split(' ')[0]);
}

export function hasTransitionFunction(cache: SemScanCache, path: string): boolean {
  return symbolsOf(cache, path).some(isTransitionSymbol);
}

/**
 * 主题骨架推导（设计 §3，纯计算不查关系）：module/rel 每模块目录一主题；
 * flow 每入口文件一主题；state 每状态定义文件一主题。按 (kind, topicKey) 字典序排序。
 */
export function deriveSemTopics(cache: SemScanCache): SemTopic[] {
  const topics: SemTopic[] = [];
  const moduleDirs = deriveModuleDirs(cache);
  for (const dir of moduleDirs) {
    const anchor = directFilesOf(cache, dir)[0];
    topics.push({ kind: 'module', topicKey: `module:${dir}`, anchorPath: anchor, dir });
    topics.push({ kind: 'rel', topicKey: `rel:${dir}`, anchorPath: anchor, dir });
  }
  for (const path of sortPaths(Object.keys(cache))) {
    if (isFlowEntry(path)) topics.push({ kind: 'flow', topicKey: `flow:${path}`, anchorPath: path, dir: parentDirOf(path) });
    if (isStateDefFile(cache, path)) topics.push({ kind: 'state', topicKey: `state:${path}`, anchorPath: path, dir: parentDirOf(path) });
  }
  return topics.sort((a, b) => (a.kind === b.kind ? (a.topicKey < b.topicKey ? -1 : a.topicKey > b.topicKey ? 1 : 0) : a.kind < b.kind ? -1 : 1));
}

/** 总数保险丝（设计 §3.6）：超出按 (kind, topicKey) 字典序截断，topicsTruncated=true */
export function fuseSemTopics(topics: SemTopic[]): { topics: SemTopic[]; truncated: boolean } {
  if (topics.length <= SEM_TOPIC_LIMIT) return { topics, truncated: false };
  return { topics: topics.slice(0, SEM_TOPIC_LIMIT), truncated: true };
}

/**
 * 成员推导（设计 §3；affected 才调用，relations 按需批量）：
 * - module：目录全部直接 symbolFiles；
 * - flow：入口 ∪ 传递 dependencies ≤2 跳（总体内）；
 * - state：定义文件 ∪ 1 跳 dependents 中含转换函数的文件；
 * - rel：本模块直接文件 ∪ 对端模块（存在 dependents/dependencies 边的其他 moduleDir）全部直接文件。
 */
export async function deriveMembers(
  topic: SemTopic, cache: SemScanCache, relationsOf: SemRelationsOf, symbolFiles: Set<string>,
): Promise<string[]> {
  if (topic.kind === 'module') return directFilesOf(cache, topic.dir);

  if (topic.kind === 'flow') {
    const entry = topic.anchorPath;
    const rels = await relationsOf([entry]);
    const direct = sortPaths((rels[entry]?.dependencies ?? []).filter(p => symbolFiles.has(p)));
    const second = new Set<string>();
    if (direct.length) {
      const rels2 = await relationsOf(direct);
      for (const d of direct) {
        for (const p of rels2[d]?.dependencies ?? []) {
          if (symbolFiles.has(p) && p !== entry && !direct.includes(p)) second.add(p);
        }
      }
    }
    return sortPaths(new Set([entry, ...direct, ...second]));
  }

  if (topic.kind === 'state') {
    const def = topic.anchorPath;
    const rels = await relationsOf([def]);
    const users = (rels[def]?.dependents ?? []).filter(p => symbolFiles.has(p) && hasTransitionFunction(cache, p));
    return sortPaths(new Set([def, ...users]));
  }

  // rel：本模块直接文件 ∪ 对端模块文件
  const moduleDirs = new Set(deriveModuleDirs(cache));
  const direct = directFilesOf(cache, topic.dir);
  const rels = await relationsOf(direct);
  const peers = new Set<string>();
  for (const m of direct) {
    const r = rels[m] ?? EMPTY_RELATIONS;
    for (const f of [...r.dependents, ...r.dependencies]) {
      const d = parentDirOf(f);
      if (d !== topic.dir && moduleDirs.has(d)) peers.add(d);
    }
  }
  const members = new Set(direct);
  for (const d of sortPaths(peers)) for (const f of directFilesOf(cache, d)) members.add(f);
  return sortPaths(members);
}

/** 聚合输入摘要（设计 §4.4）：语义清单 content_sha 的差分依据（区别于资料全文 SHA） */
export function semInputDigest(
  kind: SemKind, topicKey: string, members: string[], fileShaOf: (path: string) => string,
): string {
  return sha256Hex(
    `${kind}|${topicKey}|${SEM_RULES_VERSION}|` + members.map(p => `${p}:${fileShaOf(p)}`).sort().join('\n'),
  );
}

/** 确定性 assetId（设计 §2.2）：含 :sem: 中缀，与 paw14 值域互斥、互不认领 */
export function deriveSemAssetId(repoNumericId: string, kind: SemKind, topicKey: string): string {
  return 'asset-' + sha256Hex(`${repoNumericId}:sem:${kind}:${topicKey}`).slice(0, 32);
}

/** 语义文件名（设计 §2.2）：pawsem-<kind>-<topicKey摘要16>-<内容摘要20>.txt */
export function semFileName(kind: SemKind, topicKey: string, content: string): string {
  return `pawsem-${kind}-${sha256Hex(topicKey).slice(0, 16)}-${sha256Hex(content).slice(0, 20)}.txt`;
}

/**
 * 反向闭包（设计 §4.2）：文件 X 变更 → dependents 向上传播至不动点。
 * 种子含全部 changed（包括已删除/改名旧路径——其目录级影响与索引残留 dependents 边需要传播；
 * 索引查不到的路径返回空关系，无副作用）；传播只取总体内文件，visited 去重，总体有界。
 */
export async function reverseClosure(
  changed: string[], relationsOf: SemRelationsOf, symbolFiles: Set<string>,
): Promise<Set<string>> {
  const visited = new Set(changed);
  let frontier = sortPaths(changed);
  while (frontier.length) {
    const next: string[] = [];
    // 批量分片 ≤50 路径/调用（设计 §3.6，控制 worker IPC 次数）
    for (let i = 0; i < frontier.length; i += SEM_RELATIONS_BATCH) {
      const batch = frontier.slice(i, i + SEM_RELATIONS_BATCH);
      const rels = await relationsOf(batch);
      for (const p of batch) {
        for (const d of rels[p]?.dependents ?? []) {
          if (symbolFiles.has(d) && !visited.has(d)) {
            visited.add(d);
            next.push(d);
          }
        }
      }
    }
    frontier = sortPaths(next);
  }
  return visited;
}

export interface SemAffectedDecision {
  topic: SemTopic;
  affected: boolean;
}

/**
 * 受影响主题判定（设计 §4.3，纯函数）：任一条件命中即 affected——
 * ① 清单无行或非 published（补生成/重试）；② 存储成员 ∩ closure ≠ ∅；
 * ③ flow/state 锚点 ∈ closure；④ module/rel 目录有 closure 内直接文件；
 * ⑤ state 定义文件 1 跳 dependents ∩ closure ≠ ∅（成员候选扩张）。
 */
export function affectedTopics(
  skeletons: SemTopic[], semByKey: Map<string, KbManifestRow>, closure: Set<string>,
  stateDependents: Map<string, string[]>,
): SemAffectedDecision[] {
  const closureDirs = new Set([...closure].map(parentDirOf));
  return skeletons.map(topic => {
    const row = semByKey.get(topic.kind + '|' + topic.topicKey);
    let affected = !row || row.state !== 'published';
    if (!affected && row) {
      const members = row.members ?? [];
      if (members.some(p => closure.has(p))) affected = true;
      else if ((topic.kind === 'flow' || topic.kind === 'state') && closure.has(topic.anchorPath)) affected = true;
      else if ((topic.kind === 'module' || topic.kind === 'rel') && closureDirs.has(topic.dir)) affected = true;
      else if (topic.kind === 'state' && (stateDependents.get(topic.anchorPath) ?? []).some(p => closure.has(p))) affected = true;
    }
    return { topic, affected };
  });
}

/* ==================== 正文生成（设计 §3.2-3.5 / §6.1-6.2 逐行契约） ==================== */

/** 截断输出：超出阈值补固定省略行（同输入同输出，黄金测试可断言） */
function pushLimited<T>(lines: string[], items: T[], limit: number, fmt: (item: T) => string): void {
  for (const item of items.slice(0, limit)) lines.push(fmt(item));
  if (items.length > limit) lines.push(`（其余 ${items.length - limit} 项省略）`);
}

/** 符号按（路径升序, startLine 升序）展开 */
function symbolsSorted(paths: string[], cache: SemScanCache): Array<{ path: string; s: SemSymbol }> {
  const out: Array<{ path: string; s: SemSymbol }> = [];
  for (const p of sortPaths(paths)) for (const s of symbolsOf(cache, p)) out.push({ path: p, s });
  return out;
}

function moduleBody(topic: SemTopic, cache: SemScanCache, members: string[], lines: string[]): void {
  const all = symbolsSorted(members, cache);
  let c = 0, f = 0, i = 0, e = 0;
  for (const { s } of all) {
    if (s.kind === 'class' || s.kind === 'struct') c++;
    else if (s.kind === 'function' || s.kind === 'method') f++;
    else if (s.kind === 'interface' || s.kind === 'type_alias' || s.kind === 'union' || s.kind === 'trait' || s.kind === 'protocol') i++;
    else if (s.kind === 'enum') e++;
  }
  // top5：前 5 个 class/struct/interface/enum 符号名，不足用 function/method 补齐，仍不足照实输出
  const picked: string[] = [];
  for (const { s } of all) {
    if (picked.length >= 5) break;
    if (s.kind === 'class' || s.kind === 'struct' || s.kind === 'interface' || s.kind === 'enum') picked.push(s.name);
  }
  if (picked.length < 5) {
    for (const { s } of all) {
      if (picked.length >= 5) break;
      if ((s.kind === 'function' || s.kind === 'method') && !picked.includes(s.name)) picked.push(s.name);
    }
  }
  lines.push(`职责画像 文件${members.length} 符号${all.length} 类${c} 函数${f} 接口${i} 枚举${e} 代表符号 ${picked.join(' ')}`);
  for (const p of members) lines.push(`成员 ${p}（${symbolsOf(cache, p).length} 符号）`);
  pushLimited(lines, all, 60, ({ path, s }) => `L${s.startLine} ${s.name} ${camelSplit(s.name)} @${path}`);
}

function flowBody(topic: SemTopic, cache: SemScanCache, relations: SemRelationsMap, symbolFiles: Set<string>, lines: string[]): void {
  const entry = topic.anchorPath;
  pushLimited(lines, symbolsOf(cache, entry), 60, s => `L${s.startLine} ${s.name} ${camelSplit(s.name)}`);
  const direct = sortPaths((relations[entry]?.dependencies ?? []).filter(p => symbolFiles.has(p)));
  pushLimited(lines, direct, 30, p => {
    const first = firstSymbolOf(cache, p);
    return `→ ${p} L${first?.startLine ?? 0} ${first?.name ?? ''}`;
  });
  const second = new Set<string>();
  for (const d of direct) {
    for (const p of relations[d]?.dependencies ?? []) {
      if (symbolFiles.has(p) && p !== entry && !direct.includes(p)) second.add(p);
    }
  }
  pushLimited(lines, sortPaths(second), 30, p => `→→ ${p}`);
}

function stateBody(topic: SemTopic, cache: SemScanCache, members: string[], relations: SemRelationsMap, symbolFiles: Set<string>, lines: string[]): void {
  const def = topic.anchorPath;
  pushLimited(lines, symbolsOf(cache, def).filter(isStateDefSymbol), 30,
    s => `L${s.startLine} ${s.name} ${s.kind} ${camelSplit(s.name)}`);
  const transitions = symbolsSorted(members, cache).filter(({ s }) => isTransitionSymbol(s));
  pushLimited(lines, transitions, 40, ({ path, s }) => `转换 ${path} L${s.startLine} ${s.name} ${camelSplit(s.name)}`);
  const dependentsCount = (relations[def]?.dependents ?? []).filter(p => symbolFiles.has(p)).length;
  lines.push(`状态引用 ${dependentsCount} 个文件`);
}

function relBody(topic: SemTopic, cache: SemScanCache, relations: SemRelationsMap, lines: string[]): void {
  const moduleDirs = new Set(deriveModuleDirs(cache));
  const direct = directFilesOf(cache, topic.dir);
  // 模块级聚合边（计数 = 文件依赖条数）；证据 = 本模块中与该对端有边的首个文件（路径升序）的首符号
  const upstream = new Map<string, { n: number; evidence: string }>();
  const downstream = new Map<string, { n: number; evidence: string }>();
  const external = new Map<string, number>();
  for (const m of direct) {
    const r = relations[m] ?? EMPTY_RELATIONS;
    const first = firstSymbolOf(cache, m);
    const ev = `${m} L${first?.startLine ?? 0} ${first?.name ?? ''}`;
    for (const f of r.dependents) {
      const d = parentDirOf(f);
      if (d !== topic.dir && moduleDirs.has(d)) {
        const cur = upstream.get(d) ?? { n: 0, evidence: ev };
        upstream.set(d, { n: cur.n + 1, evidence: cur.evidence });
      }
    }
    for (const f of r.dependencies) {
      const d = parentDirOf(f);
      if (d !== topic.dir && moduleDirs.has(d)) {
        const cur = downstream.get(d) ?? { n: 0, evidence: ev };
        downstream.set(d, { n: cur.n + 1, evidence: cur.evidence });
      } else if (!moduleDirs.has(d)) {
        external.set(f, (external.get(f) ?? 0) + 1);
      }
    }
  }
  pushLimited(lines, sortPaths(upstream.keys()), 20, d => {
    const v = upstream.get(d)!;
    return `上游 ${d} ${v.n} 条（证据 ${v.evidence}）`;
  });
  pushLimited(lines, sortPaths(downstream.keys()), 20, d => {
    const v = downstream.get(d)!;
    return `下游 ${d} ${v.n} 条（证据 ${v.evidence}）`;
  });
  pushLimited(lines, sortPaths(external.keys()), 20, p => `外部 ${p} ${external.get(p)} 条`);
}

/** 正文总量保险丝（设计 §3.6）：≤400 行且 ≤16KB，超出确定性截断 + 固定省略行 */
function capBody(lines: string[]): string[] {
  let body = lines;
  if (body.length + 2 > SEM_MAX_LINES) {
    const keep = SEM_MAX_LINES - 3; // 通用 2 行 + 省略行
    body = [...body.slice(0, keep), `（其余 ${body.length - keep} 项省略）`];
  }
  let content = body.join('\n') + '\n';
  while (Buffer.byteLength(content, 'utf8') > SEM_MAX_BYTES && body.length > 1) {
    body = body.slice(0, -1);
    content = body.join('\n') + '\n';
  }
  return body;
}

export interface SemDocument {
  fileName: string;
  content: string;
  contentSha: string;
}

/**
 * 生成一份语义资料（纯函数，设计 §6.4）：行1/行2 通用行逐字冻结；
 * 各段行格式/排序/截断见 §3.2-3.5；证据全部落到 文件:行号/符号，可在 @SHA 检出复核。
 */
export function generateSemantic(
  repoNumericId: string, topic: SemTopic, sha: string, cache: SemScanCache,
  members: string[], relations: SemRelationsMap,
): SemDocument {
  const symbolFiles = new Set(Object.keys(cache));
  const lines: string[] = [
    `黑灯 ${repoNumericId} ${SEM_KIND_LABELS[topic.kind]} 摘取自 ${sha} 使用前以任务 Git 版本核对`,
    `${topic.topicKey} 锚点 ${topic.anchorPath}`,
  ];
  const body: string[] = [];
  if (topic.kind === 'module') moduleBody(topic, cache, members, body);
  else if (topic.kind === 'flow') flowBody(topic, cache, relations, symbolFiles, body);
  else if (topic.kind === 'state') stateBody(topic, cache, members, relations, symbolFiles, body);
  else relBody(topic, cache, relations, body);
  lines.push(...capBody(body));
  const content = lines.join('\n') + '\n';
  return { fileName: semFileName(topic.kind, topic.topicKey, content), content, contentSha: sha256Hex(content) };
}

/* ==================== 陈旧快照（设计 §8.3，作业末纯计算） ==================== */

const STALE_DETAIL_LIMIT = 300;
export const STALE_ITEMS_LIMIT = 50;
const STALE_SOURCE_CHANGED_DETAIL = '源文件已变更，等待局部重算';

/**
 * stale 判定（设计 §8.3 冻结口径）：
 * - source-changed：published 且输入已变（paw14=当前 fileSha≠content_sha 且文件仍在候选；
 *   语义=inputDigest(存储 members, 当前 fileSha)≠content_sha）；源文件已删除的行不入 stale（走退役路径）；
 * - generate-failed / publish-failed：failed 行按 fail_phase（paw14 failed 恒 publish）。
 * items ≤50，(kind, topic) 字典序稳定排序；total 为全量数。
 */
export function buildKbStaleSnapshot(rows: KbManifestRow[], cache: SemScanCache): KbStaleSummary {
  const items: KbStaleItem[] = [];
  for (const row of rows) {
    const kind: KbAssetKind = row.kind ?? 'paw14';
    if (row.state === 'failed') {
      const reason = row.failPhase === 'generate' ? 'generate-failed' as const : 'publish-failed' as const;
      items.push({
        kind, topic: row.path, assetId: row.assetId, reason,
        sourceSha: row.publishedAt ? row.sourceSha : '',
        detail: row.lastError ? row.lastError.slice(0, STALE_DETAIL_LIMIT) : null,
        updatedAt: row.updatedAt ?? '',
      });
      continue;
    }
    if (row.state !== 'published') continue;
    let changed = false;
    if (kind === 'paw14') {
      const cur = cache[row.path];
      changed = !!cur && cur.fileSha !== row.contentSha;
    } else {
      const members = row.members ?? [];
      // 任一成员已删除 → 不入 stale（退役/重算路径处理）
      if (members.length && members.every(p => !!cache[p])) {
        const digest = semInputDigest(kind as SemKind, row.path, members, p => cache[p]?.fileSha ?? '');
        changed = digest !== row.contentSha;
      }
    }
    if (changed) {
      items.push({
        kind, topic: row.path, assetId: row.assetId, reason: 'source-changed',
        sourceSha: row.sourceSha, detail: STALE_SOURCE_CHANGED_DETAIL, updatedAt: row.updatedAt ?? '',
      });
    }
  }
  items.sort((a, b) => (a.kind === b.kind ? (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0) : a.kind < b.kind ? -1 : 1));
  return { total: items.length, items: items.slice(0, STALE_ITEMS_LIMIT) };
}