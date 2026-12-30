// REQ-2026-1596（设计 docs/design/2026-12-19-req-2026-1596-queue-concurrency-diagnostics.md §1.2-1.5/§2）：
// 队列并发诊断组装服务——并发概览计数 + 多因瓶颈归类 + 前置需求影响闭包（只读，零写副作用，D14）。
// 两段结构：getQueueDiagnostics 仅 4 个既有只读读取器（全部 SELECT）；computeQueueDiagnostics 纯函数
// 可脱库单测（node:test + dist require 先例）。调度判定复用 queue-dispatch-rules 单一事实源（D2/D3），
// 依赖满足口径直接消费 loadDependencyStates 输出（released/取消/已完成自动排除，failed 仅阻塞依赖它的条目）。
import { getProjectPauseState, type ProjectPauseState } from './project-pause-service';
import { loadDependencyStates, type DependencyStateDto } from './requirement-dependency-service';
import { getQueueMaxParallel, getLeaseWaitResponseWindowMs, DEFAULT_RESPONSE_WINDOW_MS } from './queue-settings';
import { loadActiveQueueRows, type QueueRow } from './queue-store';
import { blockingDeps, classifyDispatchBlocker, computeSlots, countOccupied, type DispatchBlocker } from './queue-dispatch-rules';
// REQ-2026-1653（D8/D13，设计 docs/design/2026-12-20-req-2026-1653-lease-wait-auto-recovery.md §7/§8.1）：
// 占用计数单一事实源 countOccupied + 租约等待只读加载/展示项纯函数（与阻塞详情 leaseWait 块同构）
import {
  buildLeaseWaitItem, fairOrderWaits, loadLeaseWaitDiagRows, LEASE_WAIT_DIAG_MAX_ITEMS,
  type LeaseWaitItemDto, type LeaseWaitJoinedRow,
} from './lease-wait-service';
// REQ-2026-1733（Q2 已决 B，设计 2026-12-25-workflow-orchestration.md §6.8）：流程 waiting_human
// 不占额度——占用口径与 dispatchReadyEntries 同源传参 loadWorkflowWaitingEntryIds（单一出口查询）
import { loadWorkflowWaitingEntryIds } from './workflow-engine';

/* ---------- 截断上限常量（设计 D10/§1.5，契约组成部分；全部导出供单测构造边界） ---------- */

/** 活跃行扫描上限（position 序取前 N；超出 overview 按已扫描口径计数并置 truncated） */
export const DIAG_MAX_ACTIVE_ROWS = 2000;
/** 未满足边建图上限（超出停止加边并置 truncated） */
export const DIAG_MAX_EDGES = 5000;
/** 前置候选 BFS 扫描个数上限（超出候选不做 BFS，totalPrerequisites 如实返回） */
export const DIAG_MAX_PREREQ_SCAN = 200;
/** 单前置 BFS visited 上限（停止扩展，impactedCount=已计数值，不虚构完整值） */
export const DIAG_MAX_BFS_VISITED = 500;
/** 单前置 impacted 返回条数上限（直接依赖方优先、readyAfter 再优先，其余 BFS 发现序） */
export const DIAG_MAX_IMPACT_ITEMS = 50;
/** 返回前置个数上限（排序后取前 N；前端「查看全部」仅覆盖返回集） */
export const DIAG_MAX_PREREQ_RETURN = 50;
/** 单条依赖链路节点数上限（超出保留靠近本需求的 N 节点，首段省略） */
export const DIAG_MAX_PATH_LEN = 16;
/** 单原因条目清单上限（count 为真实计数，清单可截断） */
export const DIAG_MAX_REASON_ENTRIES = 50;
/** REQ-2026-1614（设计 §11 风险 5）：单条目弱关联清单上限（超出截断；弱关联非权威调度数据，不新增截断标志位） */
export const DIAG_MAX_WEAK_DEPS = 8;

/** 循环依赖固定文案（设计 §1.4.2/§2.5，AC-08；前端同文案渲染） */
export const DIAG_CYCLE_NOTE = '存在循环依赖，影响计算按去重口径截断';
/** 串行回退影响固定标注（TL 冻结 D7：不混入边分析，单独标注） */
export const DIAG_SERIAL_NOTE = '受队内全部前序未完成条目影响';

/* ---------- 响应 DTO（设计 §2.2 契约，TypeScript 描述即契约） ---------- */

/** 队列条目引用（原因清单用；原因清单仅含活跃 pending 条目） */
export interface DiagEntryRef {
  entryId: number;
  requirementId: number;
  /** 需求编号（前端 reqDetailPath 跳转用） */
  code: string;
  title: string;
  queueStatus: 'pending' | 'sent' | 'failed' | 'round_done';
  reqStatus: string;
  /** 依赖分析状态；未知字面量如实透传（unknown 防御口径 D11） */
  depStatus: string;
  parseStatus: string;
  /** 前序未完成条目数（含 sent/failed 前序，与 dispatch 下标 index 同语义） */
  precedingUnfinishedCount: number;
  /** REQ-2026-1614（设计 §5.3，additive）：该条目的弱关联（目标未完成的 weak 边；原因 label 数组；不阻塞） */
  weakDeps: Array<{ requirementId: number; code: string; title: string; reasons: string[] }>;
}

/** 瓶颈原因（多因并存，固定输出顺序见 computeQueueDiagnostics） */
export interface DiagReason {
  code: 'deps' | 'parallel-limit' | 'analyzing' | 'parse-parsing' | 'parse-failed'
    | 'serial-fallback' | 'paused' | 'no-pending' | 'unknown';
  /** 中文标签（服务端给出，前端直接渲染） */
  label: string;
  /** 该原因条目数（截断时为真实计数，清单可截断） */
  count: number;
  entries: DiagEntryRef[];
  entriesTruncated: boolean;
  /** serial-fallback 固定「受队内全部前序未完成条目影响」；paused 按态给中文说明；其余 null */
  note: string | null;
}

/** 受影响需求引用（建图口径：仅 pending 且 dep_status=done 条目，entryId 恒非 null） */
export interface ImpactedRef {
  requirementId: number;
  entryId: number | null;
  code: string;
  title: string;
  reqStatus: string;
  queueStatus: 'pending';
  /** 口径一：直接依赖该前置 */
  direct: boolean;
  /** 口径二：「该前置完成后即可派发」（五条件合取，设计 §1.4.4）；与「受影响」分开呈现 */
  readyAfter: boolean;
  /** 最短依赖链路 [前置, …, 本需求]；pathTruncated=true 时保留靠近本需求的 16 节点、首段省略 */
  path: Array<{ requirementId: number; code: string }>;
  pathTruncated: boolean;
}

/** 前置需求影响（按去重总影响数倒序返回） */
export interface PrereqImpact {
  requirementId: number;
  /** 已删除目标 = '（已删除）'（loadDependencyStates 口径如实透传） */
  code: string;
  title: string;
  reqStatus: string;
  /** 目标队列条目状态（含历史）；不在队列 = null */
  entryStatus: string | null;
  entryId: number | null;
  inQueue: boolean;
  /** 去重总影响数（传递可达，不含自身；截断时=已计数值） */
  impactedCount: number;
  /** 直接依赖方数 */
  directCount: number;
  /** 「该前置完成后即可派发」条目数（真实计数，清单截断不影响） */
  readyAfterCount: number;
  impacted: ImpactedRef[];
  impactedTruncated: boolean;
  /** 该前置自可达（循环依赖） */
  cycle: boolean;
}

/** 诊断响应完整字段集（成功包络 {ok:true,...} 由路由层包装） */
export interface QueueDiagnosticsDto {
  projectId: number;
  /** ISO，组装时刻（只读瞬时快照语义，设计 §2.7） */
  generatedAt: string;
  pauseState: ProjectPauseState;
  overview: {
    activeCount: number;
    sentCount: number;
    maxParallel: number;
    /** 剩余名额 = max(0, maxParallel − sentCount)（展示侧非负钳制） */
    slots: number;
    pendingCount: number;
    waitingDepsCount: number;
    readyCount: number;
    readyWaitingSlotCount: number;
    analyzingCount: number;
    /** 尚未开始依赖分析（pending 且 dep_status='none' 全量，标注口径 D5，不并入 analyzing） */
    notAnalyzedCount: number;
    parsingCount: number;
    parseFailedCount: number;
    /** 依赖分析失败（pending 且 dep_status='failed' 全量，异常标注 D5；主因归串行回退） */
    depFailedCount: number;
    serialFallbackCount: number;
    /** REQ-2026-1614（设计 §5.3，additive）：有 ≥1 条未满足弱边的 pending 条目数（弱关联不阻塞派发） */
    weakAssociationCount: number;
    /** REQ-2026-1653（D8/§8.1，additive；提供 leaseWaits 输入时存在）：占用计数 = countOccupied(sent, 活跃等待行)；
     *  零等待行时 ≡ sentCount（现状行为逐字等价，回归基线） */
    occupiedCount?: number;
    /** REQ-2026-1653（additive）：活跃等待行按状态计数（项目全量，不受 items 截断影响） */
    leaseWaitingCount?: number;
    leaseNotifiedCount?: number;
    leaseManualCount?: number;
    /** REQ-2026-1653（additive）：被排除的 sent 条目数（活跃 waiting/manual 行对应且无 notified 的条目去重计数） */
    leaseWaitExcludedCount?: number;
    /** REQ-2026-1763（D9/D13，additive）：当前响应窗口（毫秒；lease_wait_settings:p<id>，缺省 120000） */
    responseWindowMs?: number;
    /** REQ-2026-1763（D10/D13，additive）：活跃 acquire 来源等待行计数（申请时登记；随条目正常占用） */
    leaseWaitAcquireCount?: number;
  };
  reasons: DiagReason[];
  impact: {
    prerequisites: PrereqImpact[];
    totalPrerequisites: number;
    scannedPrerequisites: number;
    truncated: boolean;
    hasCycle: boolean;
    cycleNote: string | null;
  };
  /** 全局：overview/reasons/impact 任一截断 */
  truncated: boolean;
  /** REQ-2026-1653（§8.1，additive）：租约等待区（分类+时间线）；legacy 输入（无 leaseWaits）时缺省，
   *  旧 FE 防御归一回落 legacy 渲染；items 活跃行优先（D5 公平序）、终态行随后（updated_at DESC），上限 50 */
  leaseWaits?: { total: number; truncated: boolean; items: LeaseWaitItemDto[] };
}

/* ---------- 纯函数输入（最小结构子集：QueueRow/DependencyStateDto 结构可赋值，脱库单测可构造） ---------- */

/** 诊断扫描行最小结构子集（只消费以下字段；loadActiveQueueRows 结果结构可赋值） */
export interface DiagScanRow {
  id: number;
  requirement_id: number;
  requirement_code: string;
  title: string;
  req_status: string;
  position: number;
  status: string;
  dep_status: string;
  parse_status: string;
}

/** 依赖边最小结构子集（满足口径由 loadDependencyStates 计算，诊断只消费其输出） */
export interface DiagDepEdge {
  dependsOnRequirementId: number;
  code: string;
  title: string;
  reqStatus: string;
  entryStatus: string | null;
  satisfied: boolean;
  /** REQ-2026-1614（additive）：是否参与阻塞判定；缺省视为阻塞（兼容旧 DTO/既有单测构造，D11） */
  blocking?: boolean;
  /** REQ-2026-1614（additive）：弱关联原因（label 服务端中文）；缺省 [] */
  weakReasons?: Array<{ code: string; label: string; detail?: string }>;
}

export interface QueueDiagInput {
  projectId: number;
  rows: DiagScanRow[];
  depStates: Map<number, DiagDepEdge[]>;
  maxParallel: number;
  pauseState: ProjectPauseState;
  /** 组装时刻 ISO（IO 包装传入，纯函数不读时钟） */
  now: string;
  /** REQ-2026-1653（D8/§8.1，additive）：租约等待行（全部活跃行 + 最近终态行，IO 包装经 loadLeaseWaitDiagRows 传入）。
   *  缺省 = legacy 行为逐字（既有单测构造零改动）；提供时（含空数组）输出 additive 新字段，零等待行既有字段值与现状一致 */
  leaseWaits?: LeaseWaitJoinedRow[];
  /** REQ-2026-1653（additive）：项目全量等待行真实计数（含终态历史；缺省按 leaseWaits.length） */
  leaseWaitsTotal?: number;
  /** REQ-2026-1733（Q2 已决 B，§6.8，additive）：活跃 waiting_human 流程条目 id 集
   *  （IO 包装经引擎 loadWorkflowWaitingEntryIds 单一出口传入，与 dispatchReadyEntries 同源）；
   *  缺省 [] = 零流程等待行，占用计数与现状逐字等价（回归基线） */
  workflowWaitingEntryIds?: Array<number | string>;
  /** REQ-2026-1763（D9/§6.2，additive）：响应窗口毫秒（IO 包装经 getLeaseWaitResponseWindowMs 读配置）；
   *  缺省回落 DEFAULT_RESPONSE_WINDOW_MS（120000）；仅 leaseWaits 输入提供时输出 overview.responseWindowMs */
  responseWindowMs?: number;
}

/* ---------- REQ-2026-1688（D-C）行为保持抽取：三处 additive 纯函数导出，图服务复用同一事实源；
   computeQueueDiagnostics 改为调用它们，任何输入下输出 DTO 逐字节不变
   （回归门：既有 queue-diagnostics.test.cjs 一行不改全绿 + 金标 JSON 全等对照） ---------- */

/** 行归一 + 2000 上限（原 computeQueueDiagnostics 内联逻辑原样搬出） */
export function prepareScanRows(inputRows: DiagScanRow[]): { rows: DiagScanRow[]; rowsTruncated: boolean } {
  // 活跃行扫描上限（position 序取前 N；超出按已扫描口径计数并如实置 truncated）
  const rowsTruncated = inputRows.length > DIAG_MAX_ACTIVE_ROWS;
  // pg BIGINT 列运行期为字符串（dispatch 侧同以 Number(row.id) 消费）：入口统一归一为数值，
  // 保证 depStates Map 键命中、图节点键与 DTO 数值类型一致（真实接口冒烟锁定本归一）
  const rows = (rowsTruncated ? inputRows.slice(0, DIAG_MAX_ACTIVE_ROWS) : inputRows)
    .map(r => ({ ...r, id: Number(r.id), requirement_id: Number(r.requirement_id) }));
  return { rows, rowsTruncated };
}

/** 闭包建图结果（REQ-2026-1688 契约 §2.1：输入为已归一已截断行；仅 pending+done 条目未满足强边入图） */
export interface ClosureGraph {
  /** 图节点：仅 pending 且 dep_status='done' 条目，按 requirement_id 去重；unsatisfied=其全部未满足强边目标 */
  nodes: Map<number, { row: DiagScanRow; unsatisfied: Set<number> }>;
  /** 反向邻接：前置目标 requirementId → 直接依赖它的需求集合（未满足强边，Set 去重） */
  rev: Map<number, Set<number>>;
  /** 前置目标元数据（取自边 DTO；已删除目标 code='（已删除）' 如实保留） */
  prereqMeta: Map<number, { code: string; title: string; reqStatus: string; entryStatus: string | null }>;
  /** 前置候选确定性顺序：按依赖方 position 升序首次出现序 */
  candidateOrder: number[];
  /** 已建未满足强边数（边口径，DIAG_MAX_EDGES=5000 上限） */
  edgeCount: number;
  /** 边数达上限停止加边时如实置 true */
  edgesTruncated: boolean;
}

/** 闭包建图（原 computeQueueDiagnostics 内联逻辑原样搬出；串行回退/analyzing/sent 不入图） */
export function buildClosureGraph(rows: DiagScanRow[], depStates: Map<number, DiagDepEdge[]>): ClosureGraph {
  // 依赖方节点元数据 + 各自未满足目标集（readyAfter 判定用，独立于建图边上限）
  const nodes = new Map<number, { row: DiagScanRow; unsatisfied: Set<number> }>();
  // 反向邻接：rev[前置目标] = 直接依赖它的需求集合（Set 去重）
  const rev = new Map<number, Set<number>>();
  // 前置目标元数据（取自边 DTO；已删除目标 code='（已删除）' 如实保留）
  const prereqMeta = new Map<number, { code: string; title: string; reqStatus: string; entryStatus: string | null }>();
  // 前置候选确定性顺序：按依赖方 position 升序首次出现序
  const candidateOrder: number[] = [];
  let edgeCount = 0;
  let edgesTruncated = false;
  for (const row of rows) {
    // 串行回退（none/failed）与 analyzing 条目不入图（TL 冻结 D7/D8：无权威显式边/旧边不权威）；
    // sent 已派发不再等待、历史条目已被 SQL 排除
    if (row.status !== 'pending' || row.dep_status !== 'done') continue;
    // REQ-2026-1614（D10/§4.2）：影响闭包建图只收强边——弱边不入图、不构成瓶颈原因（缺字段/legacy 视为阻塞）
    const deps = blockingDeps(depStates.get(row.id) ?? []);
    const unsatisfied = new Set<number>();
    for (const d of deps) if (!d.satisfied) unsatisfied.add(d.dependsOnRequirementId);
    nodes.set(row.requirement_id, { row, unsatisfied });
    for (const d of deps) {
      // 未满足边 = loadDependencyStates 的 !satisfied（released/取消/已完成自动排除，AC-05）
      if (d.satisfied) continue;
      if (edgeCount >= DIAG_MAX_EDGES) { edgesTruncated = true; break; } // 停止加边，如实置 truncated
      edgeCount++;
      const target = d.dependsOnRequirementId;
      if (!rev.has(target)) {
        rev.set(target, new Set());
        candidateOrder.push(target);
        prereqMeta.set(target, { code: d.code, title: d.title, reqStatus: d.reqStatus, entryStatus: d.entryStatus });
      }
      rev.get(target)!.add(row.requirement_id);
    }
  }
  return { nodes, rev, prereqMeta, candidateOrder, edgeCount, edgesTruncated };
}

/** readyAfter 五条件合取（原 computeQueueDiagnostics 内联表达式原样搬出；调用方保证 direct 前提，
 *  传递依赖方恒 false 的语义由调用方维持——Y 完成不解除中间节点） */
export function isReadyAfterCompletion(
  node: { row: DiagScanRow; unsatisfied: Set<number> },
  prereqRequirementId: number,
  pauseState: ProjectPauseState,
): boolean {
  return pauseState === 'running'
    && node.row.dep_status === 'done'
    && node.row.parse_status !== 'parsing' && node.row.parse_status !== 'failed'
    && node.unsatisfied.size === 1 && node.unsatisfied.has(prereqRequirementId);
}

/** 产线暂停原因说明（与既有队列弹框 pause banner 文案口径一致，REQ-2026-1555 设计 §6.3） */
const PAUSED_NOTE: Record<'pausing' | 'paused', string> = {
  pausing: '产线待暂停：已发送需求继续执行并收敛，排队需求暂停自动派发；全部已发送需求完成后自动转入「已暂停」',
  paused: '产线已暂停：排队需求不自动发送，「立即派发」被阻断；「配置产线」可正常修改，点产线「启动」恢复自动派发',
};

/* ---------- IO 包装：仅 4 个既有只读读取器（全部 SELECT），零写副作用（D14/§2.6） ---------- */

/** 项目队列并发诊断（只读快照）：不触发任何推进/派发/释放/事件/缓存写。
 *  REQ-2026-1653（D13/§8.1）：additive 第 5 个只读读取器（本表 SELECT）——租约等待行 best-effort 加载，
 *  失败降级空集（leaseWaits:{total:0,truncated:false,items:[]} + 既有字段照常），不阻塞诊断主体 */
export async function getQueueDiagnostics(projectId: number): Promise<QueueDiagnosticsDto> {
  const [rows, depStates, maxParallel, pauseState] = await Promise.all([
    loadActiveQueueRows(projectId),   // SELECT（调度同源活跃条目集，历史排除 + position 升序）
    loadDependencyStates(projectId),  // SELECT（满足口径单一事实源，列表/调度/诊断共用）
    getQueueMaxParallel(projectId),   // SELECT（并行上限，缺省 3，1–10）
    getProjectPauseState(projectId),  // SELECT（暂停闸门，与 dispatch 头部早退同源）
  ]);
  const leaseWaitData = await loadLeaseWaitDiagRows(projectId)
    .catch(() => ({ rows: [] as LeaseWaitJoinedRow[], total: 0 }));
  // REQ-2026-1733（§6.8）：流程等待条目同源加载（引擎单一出口；失败降级空集 ≡ 零流程等待行，不阻塞诊断主体）
  const workflowWaitingEntryIds = await loadWorkflowWaitingEntryIds(projectId).catch(() => [] as number[]);
  // REQ-2026-1763（D9/§6.2）：响应窗口配置只读加载（失败回落缺省，不阻塞诊断主体）
  const responseWindowMs = await getLeaseWaitResponseWindowMs(projectId).catch(() => DEFAULT_RESPONSE_WINDOW_MS);
  return computeQueueDiagnostics({
    projectId, rows, depStates, maxParallel, pauseState, now: new Date().toISOString(),
    leaseWaits: leaseWaitData.rows, leaseWaitsTotal: leaseWaitData.total,
    workflowWaitingEntryIds, responseWindowMs,
  });
}

/* ---------- 纯函数组装：概览计数（§1.3）+ 原因数组（§2.3）+ 影响闭包（§1.4）+ 截断标志（§1.5） ---------- */

export function computeQueueDiagnostics(input: QueueDiagInput): QueueDiagnosticsDto {
  const { projectId, depStates, maxParallel, pauseState, now } = input;

  // 活跃行扫描上限 + 数值归一（REQ-2026-1688 D-C 行为保持抽取 prepareScanRows，逻辑原样搬出）
  const { rows, rowsTruncated } = prepareScanRows(input.rows);
  const rowByReq = new Map<number, DiagScanRow>();
  for (const r of rows) rowByReq.set(r.requirement_id, r);

  /* ---- 概览计数与主因归类（设计 §1.3/D4/D5：下标 index 即 precedingUnfinished，与 dispatch 同语义） ---- */
  // REQ-2026-1653：显式 DTO 类型标注（additive 可选新字段条件赋值；既有字段名/类型/顺序逐字不变）
  const overview: QueueDiagnosticsDto['overview'] = {
    activeCount: rows.length, sentCount: 0, maxParallel, slots: 0, pendingCount: 0,
    waitingDepsCount: 0, readyCount: 0, readyWaitingSlotCount: 0, analyzingCount: 0,
    notAnalyzedCount: 0, parsingCount: 0, parseFailedCount: 0, depFailedCount: 0, serialFallbackCount: 0,
    weakAssociationCount: 0,
  };
  const branchEntries = new Map<DispatchBlocker, DiagEntryRef[]>();
  const pendingEntries: DiagEntryRef[] = [];
  rows.forEach((row, index) => {
    if (row.status === 'sent') { overview.sentCount++; return; } // 执行中（与汇总条/dispatch slots 同源）
    if (row.status !== 'pending') return; // failed 等非 pending 不归类（failed 仅阻塞依赖它的条目，F4 口径）
    overview.pendingCount++;
    // 标注口径与归类优先级解耦（TL 冻结 D5）：按 dep_status 全量计数
    if (row.dep_status === 'none') overview.notAnalyzedCount++;
    if (row.dep_status === 'failed') overview.depFailedCount++;
    const deps = depStates.get(row.id) ?? [];
    // REQ-2026-1614（D9）：归类与派发同口径——只按强边集判定（blockingDeps 缺字段视为阻塞，兼容旧 DTO）
    let branch: DispatchBlocker;
    try {
      ({ branch } = classifyDispatchBlocker(row, index, blockingDeps(deps)));
    } catch {
      branch = 'unknown'; // 防御：单条目归类意外异常如实归「无法确定」（D11），不虚构结论
    }
    // REQ-2026-1614（D10/§5.3）：弱关联 additive 输出——目标未完成的 weak 边（不阻塞，仅供团队参考）
    const weakUnsatisfied = deps.filter(d => d.blocking === false && !d.satisfied);
    if (weakUnsatisfied.length) overview.weakAssociationCount++;
    const ref: DiagEntryRef = {
      entryId: row.id, requirementId: row.requirement_id, code: row.requirement_code, title: row.title,
      queueStatus: 'pending', reqStatus: row.req_status, depStatus: row.dep_status,
      parseStatus: row.parse_status, precedingUnfinishedCount: index,
      weakDeps: weakUnsatisfied.slice(0, DIAG_MAX_WEAK_DEPS).map(d => ({
        requirementId: d.dependsOnRequirementId, code: d.code, title: d.title,
        reasons: (d.weakReasons ?? []).map(w => w.label),
      })),
    };
    pendingEntries.push(ref);
    const list = branchEntries.get(branch) ?? [];
    list.push(ref);
    branchEntries.set(branch, list);
    switch (branch) {
      case 'analyzing': overview.analyzingCount++; break;
      case 'parse-parsing': overview.parsingCount++; break;
      case 'parse-failed': overview.parseFailedCount++; break;
      case 'deps': overview.waitingDepsCount++; break;
      case 'ready': overview.readyCount++; break;
      // 串行回退（none/failed）：index=0 队首就绪也不计 readyCount，保持「依赖已满足」口径纯净（§1.3）
      case 'serial': overview.serialFallbackCount++; break;
      default: break; // unknown 计入 unknown 原因清单，不入概览分支计数
    }
  });
  // slots 展示侧非负钳制（computeSlots 与 dispatch 算术同源；dispatch 的 slots<=0 早退语义不变）
  overview.slots = Math.max(0, computeSlots(maxParallel, overview.sentCount));
  /* ---- REQ-2026-1653（D8/§8.1，additive）：占用计数单一事实源 + 租约等待区（分类+时间线）。
     leaseWaits 输入缺省 = legacy 输出逐字（上方 slots 口径不动）；提供时 slots 改按 occupiedCount
     （零等待行 countOccupied ≡ sentCount，既有字段值与现状逐字一致）；sentCount 原义（raw sent）保留 ---- */
  let leaseWaitsSection: QueueDiagnosticsDto['leaseWaits'] | undefined;
  if (input.leaseWaits) {
    const waits = input.leaseWaits;
    const sentRows = rows.filter(r => r.status === 'sent');
    // REQ-2026-1733（§6.8）：第三参同源传参——流程 waiting_human sent 条目排除占用（与租约等待并集口径）；
    // 零流程等待行（缺省 []）时 countOccupied ≡ 改前输出（回归基线）
    overview.occupiedCount = countOccupied(sentRows, waits, input.workflowWaitingEntryIds ?? []);
    overview.leaseWaitingCount = waits.filter(w => w.status === 'waiting').length;
    overview.leaseNotifiedCount = waits.filter(w => w.status === 'notified').length;
    overview.leaseManualCount = waits.filter(w => w.status === 'manual').length;
    // REQ-2026-1763（D10/§7）：排除口径来源感知——仅阻塞来源（缺省视为 blocked）waiting/manual 行产生排除；
    // acquire 来源行对应条目按普通 sent 正常占用（不误释放研发并发）；notified（任意来源）优先占用口径不变
    const waitingEntries = new Set(waits.filter(w => (w.status === 'waiting' || w.status === 'manual') && w.source !== 'acquire').map(w => String(w.queue_entry_id)));
    const notifiedEntries = new Set(waits.filter(w => w.status === 'notified').map(w => String(w.queue_entry_id)));
    overview.leaseWaitExcludedCount = sentRows.filter(r => waitingEntries.has(String(r.id)) && !notifiedEntries.has(String(r.id))).length;
    // REQ-2026-1763（D9/D13，additive）：响应窗口当前值 + 活跃 acquire 来源行计数（全量口径，不受 items 截断影响）
    overview.responseWindowMs = input.responseWindowMs ?? DEFAULT_RESPONSE_WINDOW_MS;
    overview.leaseWaitAcquireCount = waits.filter(w =>
      (w.status === 'waiting' || w.status === 'notified' || w.status === 'manual') && w.source === 'acquire').length;
    overview.slots = Math.max(0, computeSlots(maxParallel, overview.occupiedCount));
    // items：活跃行优先（D5 公平序：effectiveRank → registered_at FIFO → id），终态行随后（updated_at DESC）；
    // 上限 LEASE_WAIT_DIAG_MAX_ITEMS，超出 truncated:true、total 真实计数（三个 lease*Count 不受截断影响）
    const nowMs = Date.parse(now);
    const activeWaits = waits.filter(w => w.status === 'waiting' || w.status === 'notified' || w.status === 'manual');
    const terminalWaits = waits
      .filter(w => w.status === 'recovered' || w.status === 'superseded')
      .sort((a, b) => new Date(b.updated_at).getTime() - new Date(a.updated_at).getTime() || Number(b.id) - Number(a.id));
    const ordered = [...fairOrderWaits(activeWaits, nowMs), ...terminalWaits];
    const total = input.leaseWaitsTotal ?? waits.length;
    const items = ordered.slice(0, LEASE_WAIT_DIAG_MAX_ITEMS).map(w => buildLeaseWaitItem(w, nowMs));
    leaseWaitsSection = { total, truncated: total > items.length, items };
  }
  overview.readyWaitingSlotCount = overview.slots === 0 ? overview.readyCount : 0;

  /* ---- 瓶颈原因数组（多因并存，固定输出顺序 §2.3；无对应条目/条件的原因不输出，no-pending 除外） ---- */
  const reasons: DiagReason[] = [];
  const pushReason = (code: DiagReason['code'], label: string, entries: DiagEntryRef[], note: string | null): void => {
    reasons.push({
      code, label, count: entries.length,
      entries: entries.slice(0, DIAG_MAX_REASON_ENTRIES),
      entriesTruncated: entries.length > DIAG_MAX_REASON_ENTRIES,
      note,
    });
  };
  if (pauseState !== 'running') {
    // 闸门级叠加原因（与 dispatch 头部早退同源）：count=全部 pending，不构成主因重复计数
    pushReason('paused', pauseState === 'pausing' ? '产线待暂停' : '产线已暂停',
      pendingEntries, PAUSED_NOTE[pauseState]);
  }
  if (overview.slots === 0 && overview.readyCount > 0) {
    pushReason('parallel-limit', '并行上限', branchEntries.get('ready') ?? [], null);
  }
  if (overview.waitingDepsCount > 0) pushReason('deps', '依赖等待', branchEntries.get('deps') ?? [], null);
  if (overview.serialFallbackCount > 0) {
    pushReason('serial-fallback', '串行回退', branchEntries.get('serial') ?? [], DIAG_SERIAL_NOTE);
  }
  if (overview.analyzingCount > 0) pushReason('analyzing', '依赖分析中', branchEntries.get('analyzing') ?? [], null);
  if (overview.parsingCount > 0) pushReason('parse-parsing', '需求解析中', branchEntries.get('parse-parsing') ?? [], null);
  if (overview.parseFailedCount > 0) pushReason('parse-failed', '需求解析失败', branchEntries.get('parse-failed') ?? [], null);
  const unknownEntries = branchEntries.get('unknown') ?? [];
  if (unknownEntries.length > 0) pushReason('unknown', '无法确定', unknownEntries, null);
  if (overview.pendingCount === 0) pushReason('no-pending', '暂无待执行需求', [], null);

  /* ---- 影响图建图（§1.4.1/D8：仅 pending 且 dep_status=done 条目的未满足边入图，按需求去重；
     REQ-2026-1688 D-C 行为保持抽取 buildClosureGraph，逻辑原样搬出） ---- */
  const { nodes, rev, prereqMeta, candidateOrder, edgesTruncated } = buildClosureGraph(rows, depStates);

  /* ---- 每前置候选反向 BFS（§1.4.2/D9：visited 去重 + 自可达环保护，不死循环不重复计数） ---- */
  const scanned = candidateOrder.slice(0, DIAG_MAX_PREREQ_SCAN);
  const scanTruncated = candidateOrder.length > DIAG_MAX_PREREQ_SCAN;
  const prereqs: PrereqImpact[] = [];
  let hasCycle = false;
  let anyPathTruncated = false;
  for (const y of scanned) {
    const meta = prereqMeta.get(y)!;
    const visited = new Map<number, number | null>(); // parent 指针重建最短链路
    visited.set(y, null);
    const queue: number[] = [y];
    let cycle = false;
    let visitedTruncated = false;
    while (queue.length > 0) {
      if (visited.size >= DIAG_MAX_BFS_VISITED) { visitedTruncated = true; break; } // 停止扩展，不虚构完整值
      const u = queue.shift()!;
      for (const v of rev.get(u) ?? []) {
        if (v === y) cycle = true; // 自可达 ⇒ 存在循环依赖（Y 经非平凡路径回到自身）
        if (visited.has(v)) continue; // 去重：菱形/多路径同一需求只计 1 次（AC-03）
        visited.set(v, u);
        queue.push(v);
      }
    }
    if (cycle) hasCycle = true;
    const directSet = rev.get(y) ?? new Set<number>();
    const items: ImpactedRef[] = [];
    for (const [v] of visited) {
      if (v === y) continue; // impacted 不含自身
      // 建图口径保证：v 是某条未满足边的依赖方 ⇒ 必为 pending 且 dep_status=done 条目
      const node = nodes.get(v)!;
      const direct = directSet.has(v);
      // 两口径之二（§1.4.4 五条件合取）：done + 非解析阻塞 + Y 是唯一未满足依赖 + 非暂停闸门；
      // 传递依赖者恒 false（Y 完成不解除中间节点）
      const readyAfter = direct && isReadyAfterCompletion(node, y, pauseState);
      // parent 指针回溯重建最短依赖链路（BFS 性质），反转为 [Y, …, v]
      const full: number[] = [];
      let cur: number | null = v;
      while (cur != null) { full.push(cur); cur = visited.get(cur) ?? null; }
      full.reverse();
      const pathTruncated = full.length > DIAG_MAX_PATH_LEN;
      if (pathTruncated) anyPathTruncated = true;
      // 超上限保留靠近本需求的 N 节点，首段省略（前端前置 '…' 渲染）
      const kept = pathTruncated ? full.slice(full.length - DIAG_MAX_PATH_LEN) : full;
      const path = kept.map(reqId => ({
        requirementId: reqId,
        code: reqId === y ? meta.code : (nodes.get(reqId)?.row.requirement_code ?? ''),
      }));
      items.push({
        requirementId: v, entryId: node.row.id, code: node.row.requirement_code, title: node.row.title,
        reqStatus: node.row.req_status, queueStatus: 'pending', direct, readyAfter, path, pathTruncated,
      });
    }
    // impacted 排序：直接依赖方优先（其中 readyAfter 再优先），其余按 BFS 发现序（稳定排序保持组内序）；
    // 截断 50 条时保证 readyAfter 条目优先可见
    items.sort((a, b) => Number(b.direct) - Number(a.direct) || Number(b.readyAfter) - Number(a.readyAfter));
    const impactedCount = visited.size - 1; // 去重总影响数（不含自身；截断时=已计数值）
    const targetRow = rowByReq.get(y);
    prereqs.push({
      requirementId: y, code: meta.code, title: meta.title, reqStatus: meta.reqStatus,
      entryStatus: meta.entryStatus, entryId: targetRow ? targetRow.id : null,
      inQueue: meta.entryStatus !== null,
      impactedCount, directCount: directSet.size,
      readyAfterCount: items.filter(i => i.readyAfter).length,
      impacted: items.slice(0, DIAG_MAX_IMPACT_ITEMS),
      impactedTruncated: visitedTruncated || items.length > DIAG_MAX_IMPACT_ITEMS,
      cycle,
    });
  }

  /* ---- 排序与返回（§1.4.3：impactedCount 倒序 → code 升序 → requirementId 升序，确定性） ---- */
  prereqs.sort((a, b) => b.impactedCount - a.impactedCount
    || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)
    || a.requirementId - b.requirementId);
  const returnTruncated = prereqs.length > DIAG_MAX_PREREQ_RETURN;
  // 影响分析任一环节截断：建边/扫描/返回上限，或任一已扫描前置的 visited/清单截断，或任一链路截断
  const impactTruncated = edgesTruncated || scanTruncated || returnTruncated
    || prereqs.some(p => p.impactedTruncated) || anyPathTruncated;

  return {
    projectId, generatedAt: now, pauseState, overview, reasons,
    impact: {
      prerequisites: prereqs.slice(0, DIAG_MAX_PREREQ_RETURN),
      totalPrerequisites: candidateOrder.length,
      scannedPrerequisites: scanned.length,
      truncated: impactTruncated,
      hasCycle,
      cycleNote: hasCycle ? DIAG_CYCLE_NOTE : null,
    },
    truncated: rowsTruncated || reasons.some(r => r.entriesTruncated) || impactTruncated,
    // REQ-2026-1653（§8.1，additive）：租约等待区（legacy 输入缺省时不输出该键，旧 DTO 逐字不变）
    ...(leaseWaitsSection ? { leaseWaits: leaseWaitsSection } : {}),
  };
}
