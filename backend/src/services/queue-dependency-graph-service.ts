// REQ-2026-1688（设计 docs/design/2026-12-21-req-2026-1688-dependency-impact-graph.md，契约 §3）：
// 需求依赖影响图——additive 只读图端点服务。两段结构同诊断先例（queue-diagnostics-service）：
//   IO 包装 getDependencyGraphOverview / getDependencyGraphNeighborhood 仅 4 个既有只读读取器（全部 SELECT）；
//   纯函数 computeDependencyGraphOverview / computeDependencyGraphNeighborhood / longestBlockingPath /
//   enumerateCycleComponents / edgeReleaseCondition（+ 辅助 stronglyConnectedComponents）可脱库 node:test。
// 口径单一事实源：闭包建图/行归一/readyAfter 判定复用 queue-diagnostics-service 抽取的纯函数（§2.1）；
//   impact 逐字内嵌 computeQueueDiagnostics（不传 leaseWaits → legacy 输出，AC2）；
//   满足/取消/released 口径直接消费 loadDependencyStates 输出（§2，零自行判定）。
// 拓扑仅含未满足强边（blockingDeps 同源）；弱边/已满足边/已取消边进入「展示层」计数与邻域，但不入阻塞拓扑（AC3）。
// 零写副作用：不写 requirement_dependency_edge / requirement_queue；无定时器；无新依赖；无新权限点。
// 确定性：SCC/DP/排序全部显式 tie-break（requirementId 升序）；迭代算法防爆栈（§7.2）。
import { getProjectPauseState, type ProjectPauseState } from './project-pause-service';
import { loadDependencyStates, type DependencyStateDto, type DepReasonKind } from './requirement-dependency-service';
import { getQueueMaxParallel } from './queue-settings';
import { loadActiveQueueRows } from './queue-store';
import { AdapterError } from '../domain/ports';
import type { ResolvedStrength, WeakReason } from './dependency-grading';
import {
  computeQueueDiagnostics, prepareScanRows, buildClosureGraph, isReadyAfterCompletion,
  DIAG_MAX_PATH_LEN, DIAG_CYCLE_NOTE,
  type ClosureGraph, type DiagScanRow, type PrereqImpact, type QueueDiagnosticsDto,
} from './queue-diagnostics-service';

/* ---------- 分层加载上限常量（契约 §3.4/§3.5，全部导出供单测构造边界） ---------- */

/** 邻域前置分组返回上限（真实总数计入 counts.prerequisites） */
export const DEP_GRAPH_MAX_NEIGHBOR_PREREQS = 50;
/** 邻域依赖方分组返回上限（真实总数计入 counts.dependents） */
export const DEP_GRAPH_MAX_NEIGHBOR_DEPENDENTS = 50;
/** 邻域返回边总预算（按组序填充，装不下的组整组不返回；counts.edgesReturned 为已返回边数） */
export const DEP_GRAPH_MAX_NEIGHBOR_EDGES = 200;
/** 环路分量返回个数上限（真实总数计入 cycles.totalComponents） */
export const DEP_GRAPH_MAX_CYCLE_COMPONENTS = 50;
/** 环路成员总预算（按分量序整组纳入，装不下则停止；真实总数计入 cycles.totalMembers） */
export const DEP_GRAPH_MAX_CYCLE_MEMBERS = 200;

/* ---------- 响应 DTO（契约 §3.3/§3.4，TypeScript 描述即契约） ---------- */

/** 图节点引用（需求级去重；元信息解析序：活跃行 rowByReq → 边目标元信息 → 空串兜底） */
export interface GraphNodeRef {
  requirementId: number;
  /** 需求编号；删除目标 = '（已删除）'（loadDependencyStates 口径） */
  code: string;
  title: string;
  /** 需求状态，如实透传，未知字面量不改写（D11 防御口径） */
  reqStatus: string;
  /** 队列条目状态（含历史，与 PrereqImpact.entryStatus 同口径）；不在队列 = null */
  entryStatus: string | null;
  /** 活跃队列条目 id（rowByReq 命中才有）；无活跃条目 = null */
  entryId: number | null;
  /** entryStatus !== null（与 PrereqImpact.inQueue 同口径） */
  inQueue: boolean;
  /** code === '（已删除）' */
  deleted: boolean;
  /** 活跃条目 dep_status；无活跃条目 = null */
  depStatus: string | null;
  /** 串行回退标注：活跃 pending 条目且 dep_status ∈ {none, failed, waiting}（D7：不混入边分析，单独标注；
   *  waiting = 等待代码索引更新，同样按串行规则派发） */
  serialFallback: boolean;
  /** 属于闭包图某循环分量（SCC size≥2 或自环） */
  inCycle: boolean;
}

/** 最长阻塞路径（契约 §3.6.1） */
export interface LongestBlockingPathDto {
  /** 阻塞传播方向（前置 → 依赖方，与 diagImpactedList path 同向）节点序列；≤ DIAG_MAX_PATH_LEN=16，超限保留链头（最上游阻塞源） */
  nodes: GraphNodeRef[];
  /** 真实总节点数（去重口径）；截断时不虚构完整值 */
  totalLength: number;
  truncated: boolean;
  /** 路径经过循环分量 */
  cycle: boolean;
  /** cycle ? DIAG_CYCLE_NOTE（逐字） : null */
  cycleNote: string | null;
}

/** 环路分量枚举（契约 §3.6.2） */
export interface CycleComponentsDto {
  /** 分量按最小成员 requirementId 升序；成员按 requirementId 升序 */
  components: Array<{ members: GraphNodeRef[]; size: number }>;
  /** 真实分量总数 */
  totalComponents: number;
  /** 真实成员需求总数（去重） */
  totalMembers: number;
  truncated: boolean;
  /** totalComponents>0 ? DIAG_CYCLE_NOTE（逐字） : null */
  note: string | null;
}

/** 端点 1：概览层（契约 §3.3） */
export interface DependencyGraphOverviewDto {
  projectId: number;
  /** new Date().toISOString()（UTC） */
  generatedAt: string;
  pauseState: ProjectPauseState;
  counts: {
    /** = diag.overview.activeCount（已扫描口径 ≤2000） */
    activeEntries: number;
    pendingCount: number;
    /** = diag.overview.serialFallbackCount（逐字复用） */
    serialFallbackCount: number;
    /** = diag.overview.weakAssociationCount（逐字复用） */
    weakAssociationCount: number;
    /** 展示图节点数（需求去重）：pending+done 活跃条目需求 ∪ 其全部边目标 */
    graphNodeCount: number;
    /** 未满足强边数（边口径，= ClosureGraph.edgeCount，上限 5000，与闭包建图同源） */
    unsatisfiedBlockingEdges: number;
    /** 展示弱边数：pending+done 条目边中 strength='weak' 且 !satisfied */
    weakDisplayEdges: number;
    /** 展示已满足强边数：pending+done 条目边中 blocking!==false 且 satisfied（含 released/cancelled） */
    satisfiedDisplayEdges: number;
    /** = impact.totalPrerequisites */
    totalPrerequisites: number;
    /** 真实总数（enumerateCycleComponents） */
    cycleComponents: number;
    /** 真实成员总数（去重） */
    cycleMembers: number;
  };
  /** 逐字内嵌 computeQueueDiagnostics(input).impact（AC2 单一事实源） */
  impact: QueueDiagnosticsDto['impact'];
  longestPath: LongestBlockingPathDto;
  cycles: CycleComponentsDto;
  /** rowsTruncated || impact.truncated || longestPath.truncated || cycles.truncated */
  truncated: boolean;
}

/** 逐边解除条件类别（契约 §3.6.3，优先级冻结） */
export type EdgeReleaseKind = 'target-cancelled' | 'manual-released' | 'target-done' | 'weak-nonblocking' | 'waiting';

/** 图边 DTO（契约 §3.4；字段透传 loadDependencyStates 输出 + 服务端计算 release） */
export interface GraphEdgeDto {
  /** requirement_dependency_edge.id */
  id: number;
  /** 依赖方需求 id（= DependencyStateDto.requirementId） */
  fromRequirementId: number;
  /** 前置目标需求 id（= DependencyStateDto.dependsOnRequirementId） */
  toRequirementId: number;
  strength: ResolvedStrength;
  blocking: boolean;
  satisfied: boolean;
  state: 'pending' | 'released';
  targetCancelled: boolean;
  reasonKind: DepReasonKind;
  origin: 'auto' | 'manual';
  weakReasons: WeakReason[];
  /** 服务端按真值表计算（§3.6.3），FE 直接渲染 label */
  release: { kind: EdgeReleaseKind; label: string };
}

/** 邻域前置分组（focus 等待的目标；全状态边） */
export interface NeighborhoodPrereqGroup {
  node: GraphNodeRef;
  edges: GraphEdgeDto[];
}

/** 邻域依赖方分组（等待 focus 的条目；readyAfter 复用诊断五条件） */
export interface NeighborhoodDependentGroup {
  node: GraphNodeRef;
  /** focus 完成后该依赖方是否即可派发（五条件，§2.1）；不在闭包图 = null */
  readyAfter: boolean | null;
  edges: GraphEdgeDto[];
}

/** 端点 2：邻域层（契约 §3.4） */
export interface DependencyGraphNeighborhoodDto {
  projectId: number;
  generatedAt: string;
  focus: GraphNodeRef;
  prerequisites: NeighborhoodPrereqGroup[];
  dependents: NeighborhoodDependentGroup[];
  /** 诊断同源：focus 作为前置候选的影响摘要；focus 非候选 = null */
  impact: PrereqImpact | null;
  /** focus 属于循环分量 ? DIAG_CYCLE_NOTE（逐字） : null */
  cycleNote: string | null;
  counts: {
    /** 真实前置分组总数（去重目标数） */
    prerequisites: number;
    /** 真实依赖方分组总数（去重需求数） */
    dependents: number;
    /** 已返回边数（≤ DEP_GRAPH_MAX_NEIGHBOR_EDGES） */
    edgesReturned: number;
  };
  truncated: boolean;
}

/** 纯函数输入（契约 §3.2：复用 QueueDiagInput 同构载荷；depStates 用全量 DependencyStateDto 以携带 strength/state/targetCancelled/id） */
export interface DependencyGraphInput {
  projectId: number;
  rows: DiagScanRow[];
  depStates: Map<number, DependencyStateDto[]>;
  maxParallel: number;
  pauseState: ProjectPauseState;
  now: string;
}

/* ---------- 逐边解除条件真值表（契约 §3.6.3，优先级冻结，中文 label 逐字） ---------- */

/** edgeReleaseCondition 输入结构子集（接受 DependencyStateDto；state/targetCancelled/blocking 可选以兼容脱库夹具） */
export interface EdgeReleaseInput {
  satisfied: boolean;
  state?: 'pending' | 'released';
  targetCancelled?: boolean;
  blocking?: boolean;
}

/**
 * 逐边解除条件标注（纯函数）。优先级：targetCancelled → released → satisfied → 弱边 → 等待。
 * satisfied 口径由 loadDependencyStates 计算（released/取消/已完成自动满足），本函数只按真值表映射 label。
 */
export function edgeReleaseCondition(edge: EdgeReleaseInput): { kind: EdgeReleaseKind; label: string } {
  if (edge.targetCancelled === true) return { kind: 'target-cancelled', label: '已取消·已解除' };
  if (edge.state === 'released') return { kind: 'manual-released', label: '已忽略' };
  if (edge.satisfied === true) return { kind: 'target-done', label: '已完成' };
  if (edge.blocking === false) return { kind: 'weak-nonblocking', label: '弱关联 · 不阻塞派发' };
  return { kind: 'waiting', label: '等待目标完成' };
}

/* ---------- SCC 辅助（契约 §3.6.1 步骤 2 / §3.6.2 步骤 1，单一实现，迭代 Tarjan 防爆栈） ---------- */

/** 强连通分量（成员按 requirementId 升序；isCycle = size≥2 或自环） */
export interface GraphScc {
  members: number[];
  isCycle: boolean;
}

/**
 * 闭包图全部强连通分量（迭代 Tarjan）。
 * 节点全集 U = graph.nodes.keys ∪ graph.rev.keys；邻接按 requirementId 升序遍历保证确定性；
 * 返回分量按最小成员 requirementId 升序，成员内部升序。空图返回 []。
 */
export function stronglyConnectedComponents(graph: ClosureGraph): GraphScc[] {
  const vertexSet = new Set<number>([...graph.nodes.keys(), ...graph.rev.keys()]);
  const vertices = [...vertexSet].sort((a, b) => a - b);
  if (vertices.length === 0) return [];
  // 排序邻接表（仅保留 U 内顶点；rev 值 ⊆ nodes.keys ⊆ U，filter 为防御）
  const adj = new Map<number, number[]>();
  for (const u of vertices) {
    const outs = graph.rev.get(u);
    adj.set(u, outs ? [...outs].filter(v => vertexSet.has(v)).sort((a, b) => a - b) : []);
  }
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const comps: number[][] = [];
  let counter = 0;
  for (const root of vertices) {
    if (index.has(root)) continue;
    // 迭代 DFS 帧（v + 下一个邻接索引），避免递归爆栈
    const frames: Array<{ v: number; pi: number }> = [{ v: root, pi: 0 }];
    index.set(root, counter); low.set(root, counter); counter++;
    stack.push(root); onStack.add(root);
    while (frames.length > 0) {
      const frame = frames[frames.length - 1];
      const neighbors = adj.get(frame.v)!;
      if (frame.pi < neighbors.length) {
        const w = neighbors[frame.pi++];
        if (!index.has(w)) {
          index.set(w, counter); low.set(w, counter); counter++;
          stack.push(w); onStack.add(w);
          frames.push({ v: w, pi: 0 });
        } else if (onStack.has(w)) {
          low.set(frame.v, Math.min(low.get(frame.v)!, index.get(w)!));
        }
      } else {
        const v = frame.v;
        frames.pop();
        if (low.get(v) === index.get(v)) {
          const comp: number[] = [];
          let w: number;
          do { w = stack.pop()!; onStack.delete(w); comp.push(w); } while (w !== v);
          comp.sort((a, b) => a - b);
          comps.push(comp);
        }
        if (frames.length > 0) {
          const parent = frames[frames.length - 1].v;
          low.set(parent, Math.min(low.get(parent)!, low.get(v)!));
        }
      }
    }
  }
  const sccs: GraphScc[] = comps.map(members => ({
    members,
    isCycle: members.length >= 2 || (graph.rev.get(members[0])?.has(members[0]) ?? false),
  }));
  sccs.sort((a, b) => a.members[0] - b.members[0]);
  return sccs;
}

/* ---------- 节点元信息解析（契约 §3.3 GraphNodeRef 解析序） ---------- */

/** 边目标元信息（与 ClosureGraph.prereqMeta 值同型；展示层扩展为全部边目标，值同源一致） */
interface NodeMeta { code: string; title: string; reqStatus: string; entryStatus: string | null }

/** 需求 id → GraphNodeRef：活跃行优先（含 entryId/depStatus/serialFallback），否则边目标元信息，否则空串兜底 */
function toNodeRef(requirementId: number, row: DiagScanRow | undefined, meta: NodeMeta | undefined, inCycle: boolean): GraphNodeRef {
  if (row) {
    const code = row.requirement_code;
    return {
      requirementId, code, title: row.title, reqStatus: row.req_status,
      entryStatus: row.status, entryId: row.id, inQueue: true,
      deleted: code === '（已删除）', depStatus: row.dep_status,
      serialFallback: row.status === 'pending' && (row.dep_status === 'none' || row.dep_status === 'failed' || row.dep_status === 'waiting'),
      inCycle,
    };
  }
  if (meta) {
    return {
      requirementId, code: meta.code, title: meta.title, reqStatus: meta.reqStatus,
      entryStatus: meta.entryStatus, entryId: null, inQueue: meta.entryStatus !== null,
      deleted: meta.code === '（已删除）', depStatus: null, serialFallback: false, inCycle,
    };
  }
  return {
    requirementId, code: '', title: '', reqStatus: '', entryStatus: null, entryId: null,
    inQueue: false, deleted: false, depStatus: null, serialFallback: false, inCycle,
  };
}

/** 循环分量成员集合（inCycle 标注用） */
function cycleMemberSet(sccs: GraphScc[]): Set<number> {
  const set = new Set<number>();
  for (const s of sccs) if (s.isCycle) for (const m of s.members) set.add(m);
  return set;
}

/* ---------- 最长阻塞路径（契约 §3.6.1：SCC 缩点 + Kahn 拓扑 DP，迭代防爆栈） ---------- */

/**
 * 最长阻塞路径（纯函数）。阻塞传播方向 = 前置 → 依赖方（rev 邻接）。
 * 缩点 DAG 上 dist[c] = weight(c) + max(dist[pred])，取最大 dist 汇分量回溯前驱重建分量路径，
 * 反转为源→汇（前置→依赖方）展开：循环分量成员按 requirementId 升序整体插入一次（菱形/环去重，AC4）。
 * 等长 tie-break：前驱分量取最小成员 requirementId 更小者；汇分量等长取最小成员 id 更小者（确定性）。
 * totalLength = 展开真实长度；超限保留链头前 DIAG_MAX_PATH_LEN 个（最上游阻塞源是行动入口），truncated 如实。
 * 无未满足强边（edgeCount=0）或空图 → 零值 DTO（§3.3 空态 totalLength 0）。
 */
export function longestBlockingPath(graph: ClosureGraph): LongestBlockingPathDto {
  const empty: LongestBlockingPathDto = { nodes: [], totalLength: 0, truncated: false, cycle: false, cycleNote: null };
  if (graph.edgeCount === 0) return empty;
  const sccs = stronglyConnectedComponents(graph);
  const C = sccs.length;
  if (C === 0) return empty;
  const compOf = new Map<number, number>();
  sccs.forEach((s, i) => s.members.forEach(m => compOf.set(m, i)));
  const weight = sccs.map(s => s.members.length);
  const minMember = sccs.map(s => s.members[0]);
  // 缩点 DAG：跨分量边去重
  const succ: Array<Set<number>> = sccs.map(() => new Set<number>());
  const indeg = new Array<number>(C).fill(0);
  for (const [u, outs] of graph.rev) {
    const cu = compOf.get(u);
    if (cu === undefined) continue;
    for (const v of outs) {
      const cv = compOf.get(v);
      if (cv === undefined || cv === cu) continue;
      if (!succ[cu].has(cv)) { succ[cu].add(cv); indeg[cv]++; }
    }
  }
  const outdeg = succ.map(s => s.size);
  // Kahn 拓扑 + DP；就绪队列按 minMember 最小堆（确定性 tie-break）
  const heap: number[] = [];
  const less = (a: number, b: number): boolean => minMember[a] < minMember[b];
  const heapPush = (c: number): void => {
    heap.push(c);
    let i = heap.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (less(heap[i], heap[p])) { const t = heap[i]; heap[i] = heap[p]; heap[p] = t; i = p; } else break;
    }
  };
  const heapPop = (): number => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = 2 * i + 2;
        let m = i;
        if (l < heap.length && less(heap[l], heap[m])) m = l;
        if (r < heap.length && less(heap[r], heap[m])) m = r;
        if (m === i) break;
        const t = heap[i]; heap[i] = heap[m]; heap[m] = t; i = m;
      }
    }
    return top;
  };
  const dist = new Array<number>(C).fill(0);
  const bestPred = new Array<number>(C).fill(-1);
  const bestPredDist = new Array<number>(C).fill(-1);
  for (let c = 0; c < C; c++) if (indeg[c] === 0) heapPush(c);
  while (heap.length > 0) {
    const c = heapPop();
    dist[c] = weight[c] + (bestPred[c] >= 0 ? dist[bestPred[c]] : 0);
    for (const d of [...succ[c]].sort((a, b) => minMember[a] - minMember[b])) {
      // 等长 tie-break：取最小成员 requirementId 更小的前驱分量
      if (dist[c] > bestPredDist[d] || (dist[c] === bestPredDist[d] && (bestPred[d] < 0 || minMember[c] < minMember[bestPred[d]]))) {
        bestPredDist[d] = dist[c]; bestPred[d] = c;
      }
      indeg[d]--;
      if (indeg[d] === 0) heapPush(d);
    }
  }
  // 取 dist 最大的汇分量（等长取最小成员 id 更小者）
  let sink = -1;
  for (let c = 0; c < C; c++) {
    if (outdeg[c] !== 0) continue;
    if (sink < 0 || dist[c] > dist[sink] || (dist[c] === dist[sink] && minMember[c] < minMember[sink])) sink = c;
  }
  if (sink < 0) return empty;
  // 回溯前驱（汇→源），反转为源→汇 = 前置→依赖方
  const compPath: number[] = [];
  for (let c = sink; c >= 0; c = bestPred[c]) compPath.push(c);
  compPath.reverse();
  const expanded: number[] = [];
  let cycle = false;
  for (const c of compPath) {
    if (sccs[c].isCycle) cycle = true;
    for (const m of sccs[c].members) expanded.push(m); // 成员升序；循环分量整体插入一次（去重）
  }
  const totalLength = expanded.length;
  const truncated = totalLength > DIAG_MAX_PATH_LEN;
  const kept = truncated ? expanded.slice(0, DIAG_MAX_PATH_LEN) : expanded;
  const inCycle = cycleMemberSet(sccs);
  const nodes = kept.map(id => toNodeRef(id, graph.nodes.get(id)?.row, graph.prereqMeta.get(id), inCycle.has(id)));
  return { nodes, totalLength, truncated, cycle, cycleNote: cycle ? DIAG_CYCLE_NOTE : null };
}

/* ---------- 环路分量枚举（契约 §3.6.2，复用同一 SCC 辅助） ---------- */

/**
 * 环路成员枚举（纯函数）。循环分量 = SCC size≥2 或自环；成员升序、分量按最小成员升序。
 * 预算：按分量序整组纳入（size ≤ 剩余成员预算 且 已纳入分量数 < 50），否则停止；
 * totalComponents/totalMembers 为真实总数（不虚构）；任一分量被省略 → truncated。
 */
export function enumerateCycleComponents(graph: ClosureGraph): CycleComponentsDto {
  const sccs = stronglyConnectedComponents(graph);
  const cycleComps = sccs.filter(s => s.isCycle); // sccs 已按 members[0] 升序，filter 保序
  const totalComponents = cycleComps.length;
  const totalMembers = cycleComps.reduce((n, s) => n + s.members.length, 0);
  const components: Array<{ members: GraphNodeRef[]; size: number }> = [];
  let memberBudget = DEP_GRAPH_MAX_CYCLE_MEMBERS;
  let truncated = false;
  for (const s of cycleComps) {
    if (components.length >= DEP_GRAPH_MAX_CYCLE_COMPONENTS || s.members.length > memberBudget) { truncated = true; break; }
    memberBudget -= s.members.length;
    components.push({
      members: s.members.map(id => toNodeRef(id, graph.nodes.get(id)?.row, graph.prereqMeta.get(id), true)),
      size: s.members.length,
    });
  }
  return { components, totalComponents, totalMembers, truncated, note: totalComponents > 0 ? DIAG_CYCLE_NOTE : null };
}

/* ---------- 展示层辅助（pending+done 条目，全状态边；与阻塞拓扑口径分离，AC3） ---------- */

/** 展示边 → GraphEdgeDto（字段透传 + release 真值表） */
function toGraphEdge(e: DependencyStateDto): GraphEdgeDto {
  return {
    id: e.id, fromRequirementId: e.requirementId, toRequirementId: e.dependsOnRequirementId,
    strength: e.strength, blocking: e.blocking, satisfied: e.satisfied,
    state: e.state, targetCancelled: e.targetCancelled, reasonKind: e.reasonKind,
    origin: e.origin, weakReasons: e.weakReasons, release: edgeReleaseCondition(e),
  };
}

/** 按前置目标分组（保持插入序；调用方按需排序） */
function groupEdgesByTarget(edges: DependencyStateDto[]): Map<number, DependencyStateDto[]> {
  const m = new Map<number, DependencyStateDto[]>();
  for (const e of edges) {
    const t = e.dependsOnRequirementId;
    const arr = m.get(t);
    if (arr) arr.push(e); else m.set(t, [e]);
  }
  return m;
}

/* ---------- 端点 1 纯函数：概览层（契约 §3.3） ---------- */

/**
 * 概览层组装（纯函数，可脱库单测）。诊断同源：computeQueueDiagnostics 不传 leaseWaits（legacy 输出），
 * 逐字内嵌其 impact；前四计数逐字复用 diag.overview；展示图节点/边计数独立于阻塞拓扑（全状态边）。
 */
export function computeDependencyGraphOverview(input: DependencyGraphInput): DependencyGraphOverviewDto {
  const { projectId, pauseState, now } = input;
  const diag = computeQueueDiagnostics({
    projectId, rows: input.rows, depStates: input.depStates,
    maxParallel: input.maxParallel, pauseState, now,
  });
  const { rows, rowsTruncated } = prepareScanRows(input.rows);
  const graph = buildClosureGraph(rows, input.depStates);
  // 展示图节点集 + 展示边计数（pending+done 条目，全状态边；弱/已满足/已取消边入展示不入拓扑）
  const displayNodeIds = new Set<number>();
  let weakDisplayEdges = 0;
  let satisfiedDisplayEdges = 0;
  for (const row of rows) {
    if (row.status !== 'pending' || row.dep_status !== 'done') continue;
    displayNodeIds.add(row.requirement_id);
    for (const d of input.depStates.get(row.id) ?? []) {
      displayNodeIds.add(d.dependsOnRequirementId);
      if (d.strength === 'weak' && !d.satisfied) weakDisplayEdges++;
      if (d.blocking !== false && d.satisfied) satisfiedDisplayEdges++;
    }
  }
  const longestPath = longestBlockingPath(graph);
  const cycles = enumerateCycleComponents(graph);
  const counts = {
    activeEntries: diag.overview.activeCount,
    pendingCount: diag.overview.pendingCount,
    serialFallbackCount: diag.overview.serialFallbackCount,
    weakAssociationCount: diag.overview.weakAssociationCount,
    graphNodeCount: displayNodeIds.size,
    unsatisfiedBlockingEdges: graph.edgeCount,
    weakDisplayEdges,
    satisfiedDisplayEdges,
    totalPrerequisites: diag.impact.totalPrerequisites,
    cycleComponents: cycles.totalComponents,
    cycleMembers: cycles.totalMembers,
  };
  const truncated = rowsTruncated || diag.impact.truncated || longestPath.truncated || cycles.truncated;
  return { projectId, generatedAt: now, pauseState, counts, impact: diag.impact, longestPath, cycles, truncated };
}

/* ---------- 端点 2 纯函数：邻域层（契约 §3.4） ---------- */

/**
 * 邻域层组装（纯函数，可脱库单测）。focus 一跳子图：前置组（focus 等待的目标，全状态边）+
 * 依赖方组（等待 focus 的条目，readyAfter 复用诊断五条件）。focus 不在展示图 → AdapterError（422）。
 * 分层预算：前置组 ≤50、依赖方组 ≤50、边总预算 ≤200（按组序填充，装不下整组省略）；counts 计真实总数。
 */
export function computeDependencyGraphNeighborhood(input: DependencyGraphInput, focusRequirementId: number): DependencyGraphNeighborhoodDto {
  const { projectId, pauseState, now } = input;
  const { rows, rowsTruncated } = prepareScanRows(input.rows);
  const rowByReq = new Map<number, DiagScanRow>();
  for (const r of rows) rowByReq.set(r.requirement_id, r);
  const graph = buildClosureGraph(rows, input.depStates);
  // 展示节点集 + 全部展示边目标元信息（prereqMeta 超集，值同源一致；覆盖弱/已满足/已取消目标）
  const displayNodeIds = new Set<number>();
  const nodeMeta = new Map<number, NodeMeta>();
  const displayRows: DiagScanRow[] = [];
  for (const row of rows) {
    if (row.status !== 'pending' || row.dep_status !== 'done') continue;
    displayRows.push(row);
    displayNodeIds.add(row.requirement_id);
    for (const d of input.depStates.get(row.id) ?? []) {
      const t = d.dependsOnRequirementId;
      displayNodeIds.add(t);
      if (!nodeMeta.has(t)) nodeMeta.set(t, { code: d.code, title: d.title, reqStatus: d.reqStatus, entryStatus: d.entryStatus });
    }
  }
  if (!displayNodeIds.has(focusRequirementId)) {
    throw new AdapterError('该需求不在当前项目依赖影响图中');
  }
  const sccs = stronglyConnectedComponents(graph);
  const inCycle = cycleMemberSet(sccs);
  const resolve = (id: number): GraphNodeRef =>
    toNodeRef(id, rowByReq.get(id), nodeMeta.get(id) ?? graph.prereqMeta.get(id), inCycle.has(id));
  const focus = resolve(focusRequirementId);
  // 诊断同源 impact（不传 leaseWaits）；focus 非前置候选 → null
  const diag = computeQueueDiagnostics({
    projectId, rows: input.rows, depStates: input.depStates,
    maxParallel: input.maxParallel, pauseState, now,
  });
  const focusImpact = diag.impact.prerequisites.find(p => p.requirementId === focusRequirementId) ?? null;
  // 前置组：focus 的 pending+done 条目全部边（防御合并多条目），按目标分组、目标升序
  const focusEdges: DependencyStateDto[] = [];
  for (const row of displayRows) {
    if (row.requirement_id === focusRequirementId) focusEdges.push(...(input.depStates.get(row.id) ?? []));
  }
  const prereqGroups = groupEdgesByTarget(focusEdges);
  const prereqSorted = [...prereqGroups.keys()].sort((a, b) => a - b);
  // 依赖方组：扫描 displayRows，边 to focus，按依赖方需求分组；readyAfter 五条件；tier0（含未满足强边）优先
  const depGroups = new Map<number, DependencyStateDto[]>();
  for (const row of displayRows) {
    const edges = (input.depStates.get(row.id) ?? []).filter(d => d.dependsOnRequirementId === focusRequirementId);
    if (edges.length === 0) continue;
    const rid = row.requirement_id;
    const arr = depGroups.get(rid);
    if (arr) arr.push(...edges); else depGroups.set(rid, edges);
  }
  const depEntries = [...depGroups.entries()].map(([rid, edges]) => {
    const node = graph.nodes.get(rid);
    const readyAfter = node ? isReadyAfterCompletion(node, focusRequirementId, pauseState) : null;
    const hasUnsatisfiedStrong = edges.some(d => d.blocking !== false && !d.satisfied);
    return { rid, edges, readyAfter, tier: hasUnsatisfiedStrong ? 0 : 1 };
  });
  depEntries.sort((a, b) => a.tier - b.tier || a.rid - b.rid);
  const totalPrereqGroups = prereqSorted.length;
  const totalDepGroups = depEntries.length;
  // 边预算填充：先前置组（升序）后依赖方组（排序序）；组内边 id 升序；装不下整组省略并停止（counts 计真实总数）
  const outPrereqs: NeighborhoodPrereqGroup[] = [];
  const outDeps: NeighborhoodDependentGroup[] = [];
  let edgeBudget = DEP_GRAPH_MAX_NEIGHBOR_EDGES;
  let groupsTruncated = false;
  let stop = false;
  for (let i = 0; i < prereqSorted.length; i++) {
    if (i >= DEP_GRAPH_MAX_NEIGHBOR_PREREQS) { groupsTruncated = true; break; }
    const t = prereqSorted[i];
    const edges = [...prereqGroups.get(t)!].sort((a, b) => a.id - b.id).map(toGraphEdge);
    if (edges.length > edgeBudget) { groupsTruncated = true; stop = true; break; }
    edgeBudget -= edges.length;
    outPrereqs.push({ node: resolve(t), edges });
  }
  if (!stop) {
    for (let i = 0; i < depEntries.length; i++) {
      if (i >= DEP_GRAPH_MAX_NEIGHBOR_DEPENDENTS) { groupsTruncated = true; break; }
      const de = depEntries[i];
      const edges = [...de.edges].sort((a, b) => a.id - b.id).map(toGraphEdge);
      if (edges.length > edgeBudget) { groupsTruncated = true; break; }
      edgeBudget -= edges.length;
      outDeps.push({ node: resolve(de.rid), readyAfter: de.readyAfter, edges });
    }
  }
  const edgesReturned = outPrereqs.reduce((n, g) => n + g.edges.length, 0) + outDeps.reduce((n, g) => n + g.edges.length, 0);
  const truncated = rowsTruncated || groupsTruncated || (focusImpact?.impactedTruncated ?? false);
  return {
    projectId, generatedAt: now, focus,
    prerequisites: outPrereqs, dependents: outDeps,
    impact: focusImpact, cycleNote: inCycle.has(focusRequirementId) ? DIAG_CYCLE_NOTE : null,
    counts: { prerequisites: totalPrereqGroups, dependents: totalDepGroups, edgesReturned },
    truncated,
  };
}

/* ---------- IO 包装（契约 §3.2：仅 4 个既有只读读取器，零写副作用） ---------- */

/** 端点 1 IO：概览层（4 读取器 + 纯函数；now 取请求时刻 UTC） */
export async function getDependencyGraphOverview(projectId: number): Promise<DependencyGraphOverviewDto> {
  const [rows, depStates, maxParallel, pauseState] = await Promise.all([
    loadActiveQueueRows(projectId),
    loadDependencyStates(projectId),
    getQueueMaxParallel(projectId),
    getProjectPauseState(projectId),
  ]);
  return computeDependencyGraphOverview({
    projectId, rows, depStates, maxParallel, pauseState, now: new Date().toISOString(),
  });
}

/** 端点 2 IO：邻域层（4 读取器 + 纯函数；focus 不在展示图由纯函数抛 AdapterError → 422） */
export async function getDependencyGraphNeighborhood(projectId: number, requirementId: number): Promise<DependencyGraphNeighborhoodDto> {
  const [rows, depStates, maxParallel, pauseState] = await Promise.all([
    loadActiveQueueRows(projectId),
    loadDependencyStates(projectId),
    getQueueMaxParallel(projectId),
    getProjectPauseState(projectId),
  ]);
  return computeDependencyGraphNeighborhood({
    projectId, rows, depStates, maxParallel, pauseState, now: new Date().toISOString(),
  }, requirementId);
}
