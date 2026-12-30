import { fork, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, type Dirent } from 'node:fs';
import { resolve } from 'node:path';
import { AdapterError } from '../domain/ports';
// REQ-2026-1735（R2）：进程身份（fork 注入持有者标识，设计 §2.3；纯模块无 config/DB 依赖）
import { getProcessIdentity } from '../services/process-identity';

/**
 * codegraph 适配器：代码图谱引擎（codegraph）的唯一入口，供需求依赖分析与代码图谱页使用。
 * codegraph 以独立工作进程运行（codegraph-worker.ts），本模块只负责进程管理与请求转发——
 * 不在 BFF 进程内加载 codegraph，升级 codegraph 只需改 package.json 版本。
 * codegraph 是可选依赖：未安装或运行环境不满足时 ping 返回 available=false，调用方据此降级。
 */

export interface CodeGraphStatus {
  initialized: boolean;
  fileCount: number;
  nodeCount: number;
  edgeCount: number;
  lastIndexedAt: number | null;
  state: string | null;
  version: string | null;
}

export interface CodeGraphEnsureResult extends CodeGraphStatus {
  action: 'init' | 'sync';
  seconds: number;
}

export interface SearchHit {
  id: string;
  kind: string;
  name: string;
  filePath: string;
  startLine: number;
  endLine: number;
  score: number;
}

export interface TermHits { term: string; hits: SearchHit[] }

export interface IndexProgressInfo {
  phase: string;
  current: number;
  total: number;
  /** 当前处理的文件（仅解析阶段由库提供；供服务端日志定位慢文件，不进入接口响应） */
  currentFile?: string;
}

/** 图谱中的符号节点 */
export interface GraphSymbolDto {
  id: string;
  kind: string;
  name: string;
  filePath: string;
  startLine: number;
  endLine: number;
  signature: string | null;
  /** 文档注释的首行 */
  doc: string;
}

export interface FileGraphDto {
  dir: string;
  /** 当前目录的直接子项；name 是子项名，path 是相对代码库根目录的路径 */
  children: Array<{
    name: string; path: string; kind: 'dir' | 'file'; fileCount: number; nodeCount: number;
    /** REQ-2026-1706 D2：仅 file 子项携带；该文件可展示符号数（GRAPH_SYMBOL_KINDS 过滤，不受 150 上限影响） */
    symbolCount?: number;
  }>;
  /** source 依赖 target，count 为涉及的文件依赖条数 */
  edges: Array<{ source: string; target: string; count: number }>;
  /** 指向当前目录之外的依赖汇总 */
  external: Array<{ target: string; count: number }>;
  /** 因节点过多而未展示的子项数量 */
  hidden: number;
  totals: { files: number; nodeCount: number };
}

export interface SymbolGraphDto {
  center: GraphSymbolDto;
  nodes: GraphSymbolDto[];
  edges: Array<{ source: string; target: string; kind: string }>;
  /** 相邻符号过多而被省略 */
  truncated: boolean;
}

export interface NodeSourceDto {
  node: GraphSymbolDto;
  code: string | null;
  /** REQ-2026-1706 D1：源码是否被截断（行上限或字符上限任一触发） */
  truncated: boolean;
  /** REQ-2026-1706 D1：源码真实总行数（截断前）；code=null 时为 0 */
  totalLines: number;
  /** REQ-2026-1706 D1：返回 code 中实际包含的完整源码行数（不含省略号标记行）；code=null 时为 0 */
  shownLines: number;
}

/** REQ-2026-1706 D2：文件符号列表 + 上限元信息（items 语义同既有数组：过滤+排序+150 上限） */
export interface FileSymbolsDto {
  items: GraphSymbolDto[];
  /** 过滤后真实符号总数（未受 150 上限截断） */
  total: number;
  /** total > MAX_FILE_SYMBOLS(150) 时为 true */
  truncated: boolean;
}

export interface PingResult { available: boolean; version: string | null; error: string | null; node: string }

/** codegraph 库未安装或运行环境不满足：依赖分析不可用，需求队列按原串行规则派发 */
export class CodeGraphUnavailableError extends AdapterError {
  constructor(message: string) { super(message); this.name = 'CodeGraphUnavailableError'; }
}

/** 索引建立超时（连续无进展 / 超过总时长上限）：携带错误码，供索引失败分类精确归入「超时」类（而非引擎类） */
export class CodeGraphTimeoutError extends AdapterError {
  constructor(message: string) { super(message, 'CODEGRAPH_TIMEOUT'); this.name = 'CodeGraphTimeoutError'; }
}

interface Pending {
  /** 请求序号（pending 的键） */
  id: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  onProgress?: (progress: IndexProgressInfo) => void;
  /** 索引建立专用：无进展超时。started 事件（真正开始执行）之后才开始计时，请求可能在 worker 中排队 */
  idle?: { ms: number; timer: NodeJS.Timeout | null; phase: string; current: number; startedAt: number };
}

const QUERY_TIMEOUT_MS = 60_000;
/** 索引建立超时（docs/design/2026-12-23-codegraph-index-init-performance.md §4.3）：取代原固定 30 分钟上限。
 *  无进展超时：worker 开始执行后连续无进展达到该时长即判超时，每次进度推进即重置；
 *  总时长上限：自请求发出起计时，兜底「进度持续但异常缓慢」。
 *  两者均可经 env 配置（CODEGRAPH_INDEX_IDLE_TIMEOUT_MS / CODEGRAPH_INDEX_MAX_TIMEOUT_MS）；
 *  与 worker 的 CODEGRAPH_IDLE_EXIT_MS 同样在本模块读取，不依赖 config 模块（保持适配器可独立加载） */
const INDEX_IDLE_TIMEOUT_MS = msEnv('CODEGRAPH_INDEX_IDLE_TIMEOUT_MS', 10 * 60_000);
const INDEX_MAX_TIMEOUT_MS = Math.max(msEnv('CODEGRAPH_INDEX_MAX_TIMEOUT_MS', 2 * 60 * 60_000), INDEX_IDLE_TIMEOUT_MS);
const PING_CACHE_MS = 10 * 60_000;
const STDERR_TAIL_LINES = 8;
/** REQ-2026-1588：分级关闭时序（设计 §3.3.3 冻结）：IPC 指令 → SIGTERM → SIGKILL，最坏 5+5+1=11s */
const SHUTDOWN_IPC_WAIT_MS = 5_000;
const SHUTDOWN_SIGTERM_WAIT_MS = 5_000;
const SHUTDOWN_KILL_CONFIRM_MS = 1_000;
/** REQ-2026-1588：锁错误识别（库文案关键短语，大小写不敏感；设计 §3.4.2 冻结） */
const LOCK_ERROR_RE = /locked by another process|could not acquire the file lock/i;
/** REQ-2026-1588：锁错误追加的可操作指引（REQ-2026-1735 微调首句：残留锁由启动与周期自愈清理；其余指引逐字保留） */
const LOCK_GUIDANCE = '指引：服务会自动清理残留锁（启动与周期自愈）；若仍报错，请确认没有进行中的索引同步，然后在 Pod 内删除上述锁文件，再重试「更新代码索引」。';

/** REQ-2026-1588：启动清理残留索引锁的结果（契约见设计 §3.1.2；REQ-2026-1735 additive skippedLive） */
export interface StaleLockCleanupResult {
  /** 扫描的项目根目录数（工作区下匹配 /^p\d+$/ 的一级子目录） */
  scanned: number;
  /** 成功删除的锁文件绝对路径列表 */
  removed: string[];
  /** 删除失败项（权限等）；不阻塞启动，仅告警 */
  failed: Array<{ path: string; message: string }>;
  /** REQ-2026-1735（R2）additive：判定为活锁（或防御性）而跳过的路径（观测/夹具断言面） */
  skippedLive: string[];
}

/** REQ-2026-1735（R2）：Pod 化清理选项（on 模式由 index.ts/周期收敛传入；缺省 = 逐字现状无条件删除，off 回退档） */
export interface LockCleanupOpts {
  /** 本进程归属标识（podName#bootId） */
  ownerPod: string;
  /** 残留判定阈值（毫秒）：sidecar touchedAt / 锁 mtime 老化超过该值才判残留 */
  staleMs: number;
}

/** REQ-2026-1735（R2）：锁持有者 sidecar（codegraph.lock.owner.json，worker 写入，设计 §6.1；不含任何凭证） */
interface LockSidecar {
  ownerPod?: string;
  bootId?: string;
  podName?: string;
  pid?: number;
  startedAt?: string;
  touchedAt?: string;
}

function readLockSidecar(path: string): LockSidecar | null {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8')) as LockSidecar;
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null; // 不存在/不可解析：按「无 sidecar」走 mtime 回落（pre-R2 遗留锁）
  }
}

/**
 * REQ-2026-1588 自愈核心 / REQ-2026-1735（R2）Pod 化持有者校验
 *（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §6）。
 *
 * on 模式（opts 提供）：清理只删「可判定为残留」的锁——sidecar 持有者 boot-id 非本进程且 touch 超时，
 * 或无 sidecar 且锁 mtime 超时（pre-R2 遗留）；**活锁（touch 新鲜）永不删除**。
 * 安全性不再依赖单副本 + Recreate；多副本/滚动重叠下由持有者校验保证。
 * off 回退档（opts 缺省）：逐字现状无条件删除（安全性依赖单副本 + Recreate 不变量，1588 设计 §3.1.3）。
 *
 * 不读库锁内容、不依赖 PID 判活（锁内 PID 属旧容器 PID namespace，跨容器判活必然失真，1588 §1.3 结论沿用）；
 * 归属与判活完全来自我方 sidecar。损害上界不变：只删锁文件与 sidecar，永不删库（1588 §3.1.3 第 4 条）。
 * 扫描范围：仅 <workspace>/p<id>/.codegraph/；不递归、不触碰其它任何文件（库本体/git/askpass 等）。
 * 同步纯 fs、整体不抛错：工作区不存在返回零结果；单项删除失败记入 failed 并继续。
 */
export function cleanupStaleCodegraphLocks(workspaceDir: string, opts?: LockCleanupOpts): StaleLockCleanupResult {
  const result: StaleLockCleanupResult = { scanned: 0, removed: [], failed: [], skippedLive: [] };
  let entries: Dirent[];
  try {
    entries = readdirSync(workspaceDir, { withFileTypes: true });
  } catch {
    return result; // 工作区不存在/不可读：视为无残留
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^p\d+$/.test(entry.name)) continue;
    result.scanned++;
    const cgDir = resolve(workspaceDir, entry.name, '.codegraph');
    const lockPath = resolve(cgDir, 'codegraph.lock');
    const sidecarPath = resolve(cgDir, 'codegraph.lock.owner.json');
    try {
      const lockExists = existsSync(lockPath);
      if (!opts) {
        // off 回退档/旧调用：逐字现状——存在锁即上一代残留，直接删除（不读内容）
        if (!lockExists) continue;
        unlinkSync(lockPath);
        result.removed.push(lockPath);
        continue;
      }
      if (lockExists) {
        const sidecar = readLockSidecar(sidecarPath);
        let live = false;
        if (sidecar && typeof sidecar.ownerPod === 'string') {
          const touchedMs = sidecar.touchedAt ? Date.parse(sidecar.touchedAt) : NaN;
          if (sidecar.ownerPod === opts.ownerPod) {
            live = true; // 防御性跳过：清理先于本进程 worker 拉起，正常不可能命中
          } else if (Number.isFinite(touchedMs) && Date.now() - touchedMs < opts.staleMs) {
            live = true; // 活锁：其他 Pod 的 worker 正在索引（touch 新鲜）
          }
          // touchedAt 非法/缺失或已老化 → 残留（持有者无法证明存活）
        } else {
          // 无 sidecar/不可解析（pre-R2 遗留锁）：回落锁文件 mtime 判据（保守：新鲜则不删）
          const mtimeMs = statSync(lockPath).mtimeMs;
          if (Date.now() - mtimeMs < opts.staleMs) live = true;
        }
        if (live) {
          result.skippedLive.push(lockPath);
          continue;
        }
        unlinkSync(lockPath);
        result.removed.push(lockPath);
        // 残留锁的 sidecar 一并清理（best-effort，失败不影响删锁结果）
        try { if (existsSync(sidecarPath)) unlinkSync(sidecarPath); } catch { /* 忽略 */ }
      } else {
        // 孤儿 sidecar（无对应锁文件）：老化则 best-effort 删除（不影响 scanned/removed 口径）
        const sidecar = readLockSidecar(sidecarPath);
        if (sidecar) {
          const touchedMs = sidecar.touchedAt ? Date.parse(sidecar.touchedAt) : NaN;
          if (!Number.isFinite(touchedMs) || Date.now() - touchedMs >= opts.staleMs) {
            try { unlinkSync(sidecarPath); } catch { /* 忽略 */ }
          }
        }
      }
    } catch (e) {
      result.failed.push({ path: lockPath, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}

let worker: ChildProcess | null = null;
let starting: Promise<ChildProcess> | null = null;
let seq = 0;
const pending = new Map<number, Pending>();
let stderrTail: string[] = [];
let cachedPing: { at: number; value: PingResult } | null = null;

function stderrSummary(): string {
  return stderrTail.length ? '（' + stderrTail.join(' | ').slice(-600) + '）' : '';
}

/** 读取正整数毫秒配置：缺省、非数值或非正数回落默认值（与 config.ts 的 intEnv 同口径） */
function msEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function failPending(message: string): void {
  for (const p of pending.values()) {
    clearTimeout(p.timer);
    if (p.idle?.timer) clearTimeout(p.idle.timer);
    p.reject(new AdapterError(message + stderrSummary()));
  }
  pending.clear();
}

/** 结束一个挂起请求（超时 / 通信失败）：移除挂起项并清理全部计时器后拒绝 */
function failPendingOne(p: Pending, err: Error): void {
  pending.delete(p.id);
  clearTimeout(p.timer);
  if (p.idle?.timer) clearTimeout(p.idle.timer);
  p.reject(err);
}

/** 索引建立专用：重置无进展超时计时 */
function armIdle(p: Pending): void {
  if (!p.idle) return;
  if (p.idle.timer) clearTimeout(p.idle.timer);
  p.idle.timer = setTimeout(() => {
    const idle = p.idle!;
    failPendingOne(p, new CodeGraphTimeoutError(
      `codegraph ensureIndex 连续 ${Math.round(idle.ms / 1000)}s 无进展（已运行 ${Math.round((Date.now() - idle.startedAt) / 1000)}s）`));
  }, p.idle.ms);
}

/** REQ-2026-1588：等待子进程退出——已退出立即 true；否则 exit 事件与超时竞速，收敛后移除监听器 */
function waitExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise<boolean>(resolvePromise => {
    const onExit = () => { clearTimeout(timer); resolvePromise(true); };
    const timer = setTimeout(() => { child.removeListener('exit', onExit); resolvePromise(false); }, timeoutMs);
    child.once('exit', onExit);
  });
}

function startWorker(): Promise<ChildProcess> {
  if (worker) return Promise.resolve(worker);
  if (starting) return starting;
  const p = new Promise<ChildProcess>((resolveStart, rejectStart) => {
    let child: ChildProcess;
    try {
      child = fork(resolve(__dirname, 'codegraph-worker.js'), [], {
        // tree-sitter 的 WebAssembly 在新版 V8 的高阶优化下可能内存溢出，沿用 codegraph 官方启动参数规避
        execArgv: ['--liftoff-only', '--disable-warning=ExperimentalWarning', '--max-semi-space-size=16'],
        // REQ-2026-1735（R2）：注入持有者身份（同一 boot 的父子进程，设计 §2.3）——
        // worker 锁 sidecar 的 ownerPod/bootId 与 BFF 完全一致；不改 IPC 协议
        env: {
          ...process.env, CODEGRAPH_TELEMETRY: '0', DO_NOT_TRACK: '1', CODEGRAPH_NO_UPDATE_CHECK: '1',
          HD_OWNER_POD: getProcessIdentity().podName, HD_PROCESS_BOOT_ID: getProcessIdentity().bootId,
        },
        stdio: ['ignore', 'inherit', 'pipe', 'ipc'],
      });
    } catch (e) {
      rejectStart(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    stderrTail = [];
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrTail = [...stderrTail, ...String(chunk).split('\n').filter(Boolean)].slice(-STDERR_TAIL_LINES);
    });
    child.on('message', (msg: { id?: number; event?: string; ok?: boolean; result?: unknown; error?: { message: string }; data?: IndexProgressInfo }) => {
      if (!msg || typeof msg.id !== 'number') return;
      const p = pending.get(msg.id);
      if (!p) return;
      if (msg.event === 'progress') {
        const progress = msg.data as IndexProgressInfo;
        p.onProgress?.(progress);
        // 无进展超时：阶段变化或 current 递增才算推进并重置计时（重复上报同一进度不算推进）
        if (p.idle && (progress.phase !== p.idle.phase || progress.current > p.idle.current)) {
          p.idle.phase = progress.phase;
          p.idle.current = progress.current;
          armIdle(p);
        }
        return;
      }
      // worker 真正开始执行索引请求（之前可能在 worker 内排队）：此刻起才开始无进展计时
      if (msg.event === 'started') {
        if (p.idle && p.idle.timer === null) {
          p.idle.startedAt = Date.now();
          armIdle(p);
        }
        return;
      }
      pending.delete(p.id);
      clearTimeout(p.timer);
      if (p.idle?.timer) clearTimeout(p.idle.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new AdapterError(msg.error?.message || 'codegraph 调用失败'));
    });
    child.on('exit', () => {
      if (worker === child) worker = null;
      failPending('codegraph 工作进程已退出');
    });
    child.on('error', err => {
      if (worker === child) worker = null;
      failPending('codegraph 工作进程异常：' + err.message);
    });
    worker = child;
    resolveStart(child);
  });
  starting = p;
  void p.finally(() => { starting = null; }).catch(() => undefined);
  return p;
}

interface CallOptions {
  /** 自请求发出起计时的固定超时；索引建立时为总时长上限（配合 idleMs） */
  timeoutMs?: number;
  onProgress?: (progress: IndexProgressInfo) => void;
  /** 索引建立专用：无进展超时（毫秒）。设置后启用「started 起计时、进度推进即重置」语义 */
  idleMs?: number;
}

async function call<T>(
  method: string, params: Record<string, unknown>,
  opts: CallOptions = {},
): Promise<T> {
  const child = await startWorker();
  const id = ++seq;
  const timeoutMs = opts.timeoutMs ?? QUERY_TIMEOUT_MS;
  return await new Promise<T>((resolveCall, rejectCall) => {
    const entry: Pending = {
      id,
      resolve: resolveCall as (value: unknown) => void,
      reject: rejectCall,
      timer: setTimeout(() => {
        // 查询类：固定超时；索引建立：总时长上限（无进展超时由 armIdle 单独计时）
        const message = `codegraph ${method} ${entry.idle ? '超过总时长上限' : '超时'}（${Math.round(timeoutMs / 1000)}s）`;
        failPendingOne(entry, entry.idle ? new CodeGraphTimeoutError(message) : new AdapterError(message));
      }, timeoutMs),
      onProgress: opts.onProgress,
      idle: opts.idleMs ? { ms: opts.idleMs, timer: null, phase: '', current: -1, startedAt: Date.now() } : undefined,
    };
    pending.set(id, entry);
    child.send({ id, method, params }, err => {
      if (err) failPendingOne(entry, new AdapterError('codegraph 工作进程通信失败：' + err.message));
    });
  });
}

export const codegraph = {
  /** 探测 codegraph 是否可用（结果缓存 10 分钟）；工作进程未启动时顺带拉起 */
  async ping(): Promise<PingResult> {
    if (cachedPing && Date.now() - cachedPing.at < PING_CACHE_MS) return cachedPing.value;
    let value: PingResult;
    try {
      value = await call<PingResult>('ping', {}, { timeoutMs: 30_000 });
    } catch (e) {
      value = { available: false, version: null, error: e instanceof Error ? e.message : String(e), node: process.versions.node };
    }
    cachedPing = { at: Date.now(), value };
    return value;
  },

  /** 不可用时抛 CodeGraphUnavailableError（message 面向用户） */
  async requireAvailable(): Promise<void> {
    const r = await this.ping();
    if (!r.available) {
      throw new CodeGraphUnavailableError('代码图谱引擎（codegraph）不可用，无法进行依赖分析：' + (r.error || '未知原因'));
    }
  },

  status(root: string): Promise<CodeGraphStatus> {
    return call<CodeGraphStatus>('status', { root });
  },

  /** 建立或增量更新索引（工作进程内全局串行：同一时间只建一个项目的索引），进度经 onProgress 回调 */
  async ensureIndex(root: string, onProgress?: (progress: IndexProgressInfo) => void): Promise<CodeGraphEnsureResult> {
    try {
      return await call<CodeGraphEnsureResult>('ensureIndex', { root }, {
        timeoutMs: INDEX_MAX_TIMEOUT_MS, idleMs: INDEX_IDLE_TIMEOUT_MS, onProgress,
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      // REQ-2026-1588：锁错误追加可操作指引（经既有 catch 链自然流入 last_error/dep_error；其它错误文案零变化）
      if (LOCK_ERROR_RE.test(msg)) throw new AdapterError(msg + LOCK_GUIDANCE);
      throw e;
    }
  },

  search(root: string, terms: string[], limit = 40): Promise<TermHits[]> {
    return call<TermHits[]>('search', { root, terms, limit });
  },

  /** 一批节点的调用图邻居（调用者 + 被调用者，深度 depth） */
  neighbors(root: string, nodeIds: string[], depth = 1): Promise<Array<{ id: string; neighbors: string[] }>> {
    return call<Array<{ id: string; neighbors: string[] }>>('neighbors', { root, nodeIds, depth });
  },

  /** 一批文件的依赖关系（被哪些文件依赖 / 依赖哪些文件） */
  fileRelations(root: string, paths: string[]): Promise<Array<{ path: string; dependents: string[]; dependencies: string[] }>> {
    return call<Array<{ path: string; dependents: string[]; dependencies: string[] }>>('fileRelations', { root, paths });
  },

  /* ---------- 代码图谱页 ---------- */

  /** 文件依赖图的某一层：dir 为代码库内的目录（空 = 根目录），节点是其直接子项，边为子项之间汇总后的文件依赖 */
  fileGraph(root: string, prefix: string, dir: string): Promise<FileGraphDto> {
    return call<FileGraphDto>('fileGraph', { root, prefix, dir });
  },

  /** 文件符号数组（既有契约，语义不变）。worker 现返回 {items,total,truncated}，此处提取 items 保持数组返回，
   *  hotspot-refactor / kb-sync / project-profile 等既有消费方零回归。 */
  fileSymbols(root: string, path: string): Promise<GraphSymbolDto[]> {
    return call<FileSymbolsDto>('fileSymbols', { root, path }).then(r => r.items);
  },

  /** REQ-2026-1706 D2：文件符号 + 上限元信息（代码图谱页专用；items 同 fileSymbols） */
  fileSymbolsInfo(root: string, path: string): Promise<FileSymbolsDto> {
    return call<FileSymbolsDto>('fileSymbols', { root, path });
  },

  /** 调用关系图：以指定符号为中心，按层数展开调用者 / 被调用者；prefix 为代码库在索引中的目录，中心符号须位于其中 */
  callGraph(root: string, prefix: string, nodeId: string, depth: number, direction: 'callers' | 'callees' | 'both'): Promise<SymbolGraphDto> {
    return call<SymbolGraphDto>('callGraph', { root, prefix, nodeId, depth, direction });
  },

  /** 类关系图：继承与实现关系 */
  typeGraph(root: string, prefix: string, nodeId: string): Promise<SymbolGraphDto> {
    return call<SymbolGraphDto>('typeGraph', { root, prefix, nodeId });
  },

  /** 在指定代码库目录下按名称搜索符号 */
  searchSymbols(root: string, prefix: string, query: string, limit = 20): Promise<GraphSymbolDto[]> {
    return call<GraphSymbolDto[]>('searchSymbols', { root, prefix, q: query, limit });
  },

  /** 按名称后缀/种类枚举符号（P2 QA 缺陷 1 专用接口：searchSymbols 是 FTS 全文检索，
   *  不保证名称后缀语义；suffixes 空 = 不限名称仅按 kinds 过滤，kinds null = 图谱展示种类全集） */
  symbolsByName(root: string, prefix: string, suffixes: string[], kinds: string[] | null, limit = 60): Promise<GraphSymbolDto[]> {
    return call<GraphSymbolDto[]>('symbolsByName', { root, prefix, suffixes, kinds, limit });
  },

  /** 符号的源码（过长时截断） */
  nodeSource(root: string, prefix: string, nodeId: string): Promise<NodeSourceDto> {
    return call<NodeSourceDto>('nodeSource', { root, prefix, nodeId });
  },

  /** 服务关闭时分级结束工作进程（REQ-2026-1588）：IPC 关闭指令(≤5s) → SIGTERM(≤5s) → SIGKILL(+1s 确认)。
   *  每级以 exit 事件为权威判据提前返回；worker 收到指令/信号后先关 writer 释放索引锁再退出。 */
  async shutdown(): Promise<void> {
    const child = worker;
    if (!child) return;
    worker = null;
    failPending('codegraph 工作进程已关闭');
    if (child.exitCode !== null || child.signalCode !== null) return; // 已退出
    try { child.send({ id: ++seq, method: 'shutdown', params: {} }); } catch { /* IPC 已断 */ }
    if (await waitExit(child, SHUTDOWN_IPC_WAIT_MS)) return;
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
    if (await waitExit(child, SHUTDOWN_SIGTERM_WAIT_MS)) return;
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    await waitExit(child, SHUTDOWN_KILL_CONFIRM_MS);
  },

  /** REQ-2026-1588：process.on('exit') 钩子的同步兜底（exit 钩子内不能 await）：worker 仍存活则直接 SIGKILL。
   *  正常路径已被 gracefulShutdown 优雅关闭，此处为空操作；异常路径的锁残留由启动清理自愈。 */
  killSync(): void {
    const child = worker;
    if (!child) return;
    worker = null;
    if (child.exitCode !== null || child.signalCode !== null) return;
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  },
};
