// REQ-2026-1596（设计 docs/design/2026-12-19-req-2026-1596-queue-concurrency-diagnostics.md §1.1，D2/D3）：
// 调度判定共享纯函数模块——调度判定的单一事实源。
// 无 IO、无副作用、无运行期跨模块依赖（类型均为本地结构子集，编译期擦除）；
// dispatchReadyEntries（自动派发）与队列并发诊断（queue-diagnostics-service）共用同一判定，
// 严禁前后端各维护一套调度规则。函数体自 requirement-queue-service.ts 原私有函数逐字搬移，行为零变化。

/** 调度判定行的最小结构子集（QueueRow 结构可赋值；判定只消费 dep_status/parse_status 两字段） */
export interface DispatchRuleRow { dep_status: string; parse_status: string }

/** 条目是否可自动派发：分析完成看依赖是否全部满足；分析中不派发；未分析 / 分析失败 / 等待代码索引更新按原串行规则
 *  （函数体自 requirement-queue-service.ts 原私有 isReadyForDispatch 逐字搬移，含注释；
 *  参数类型放宽为结构子集，QueueRow/DependencyStateDto[] 均可赋值，运行期擦除） */
export function isReadyForDispatch(row: DispatchRuleRow, precedingUnfinished: number,
  deps: { satisfied: boolean }[]): boolean {
  if (row.dep_status === 'analyzing') return false;
  // REQ-2026-1514：解析中先等待；全部失败保留原因等待人工出口（重新解析/按原始资料继续，D6）
  if (row.parse_status === 'parsing' || row.parse_status === 'failed') return false;
  if (row.dep_status === 'done') return deps.every(d => d.satisfied);
  return precedingUnfinished === 0;
}

/** REQ-2026-1614（设计 §4.1，D9）：阻塞性边过滤——调度/诊断共用的唯一边集口径（仅加法，判定函数体逐字不动）。
 *  blocking === false（弱关联）剔除；缺字段（旧 DTO/legacy）视为阻塞，行为与现状一致。 */
export function blockingDeps<T extends { blocking?: boolean }>(deps: T[]): T[] {
  return deps.filter(d => d.blocking !== false);
}

/** slots 口径纯减法（与 dispatchReadyEntries 原内联算术逐字一致；展示侧非负钳制在诊断组装做） */
export function computeSlots(maxParallel: number, sentCount: number): number {
  return maxParallel - sentCount;
}

/** pending 条目主因归类（设计 D4）：探针顺序与 isReadyForDispatch 分支顺序严格一致 */
export type DispatchBlocker =
  'analyzing' | 'parse-parsing' | 'parse-failed' | 'deps' | 'ready' | 'serial' | 'unknown';

/** 分支归类：ready 标志恒取自 isReadyForDispatch 本体（单一事实源，杜绝漂移）；
 *  每个 pending 条目归入唯一主因，未知 dep_status 字面量防御归「无法确定」（D11） */
export function classifyDispatchBlocker(row: DispatchRuleRow, precedingUnfinished: number,
  deps: { satisfied: boolean }[]): { branch: DispatchBlocker; ready: boolean } {
  const ready = isReadyForDispatch(row, precedingUnfinished, deps);
  let branch: DispatchBlocker;
  if (row.dep_status === 'analyzing') branch = 'analyzing';
  else if (row.parse_status === 'parsing') branch = 'parse-parsing';
  else if (row.parse_status === 'failed') branch = 'parse-failed';
  else if (row.dep_status === 'done') branch = deps.every(d => d.satisfied) ? 'ready' : 'deps';
  else if (row.dep_status === 'none' || row.dep_status === 'failed' || row.dep_status === 'waiting') branch = 'serial';
  else branch = 'unknown'; // 防御：未知字面量如实归「无法确定」（实际派发仍按串行兜底，ready 以本体为准）
  return { branch, ready };
}
/** REQ-2026-1653（D8，设计 docs/design/2026-12-20-req-2026-1653-lease-wait-auto-recovery.md §7）：
 *  占用计数单一事实源——dispatch 与 diagnostics 共用。
 *  纯租约等待不占研发并发：sent 条目中存在活跃 waiting/manual 等待行且无活跃 notified 行 → 排除；
 *  notified（名额已预留）与无等待行的 sent 照常占用；终态等待行不产生排除。
 *  零等待行时 ≡ sentRows.length（现状行为逐字等价，回归基线）。
 *  REQ-2026-1733（Q2 已决 B，设计 2026-12-25-workflow-orchestration.md §6.8）：additive 第三参
 *  workflowWaitingEntryIds——流程 waiting_human 的 sent 条目视同暂停等待不占额度（与租约等待排除同构）；
 *  数据源为引擎 loadWorkflowWaitingEntryIds 单一出口（调度/诊断同源传参，严禁两处各算一套）；
 *  排除口径按并集（租约排除 ∪ 流程等待排除）；零流程等待行（缺省 []）时行为与现状逐字等价。
 *  串行兜底口径不变：waiting_human 条目仍是 sent/未完成，计入 precedingUnfinished（isReadyForDispatch 不动）。
 *  REQ-2026-1763（D10，设计 2026-12-27-req-2026-1763-lease-wait-acquire-registration.md §7）：additive 可选 source——
 *  仅阻塞来源（缺省视为 'blocked'，一期输入/单测逐字兼容）waiting/manual 行产生排除；
 *  申请来源（acquire）waiting/manual 行对应条目按普通 sent 正常占用（父任务可能仍在执行其它子任务，
 *  不得误释放研发并发）；notified 行（任意来源）与无等待行 sent 照常占用；终态行不产生排除。 */
export interface OccupiedWaitRow { queue_entry_id: number | string; status: string; source?: string }
export function countOccupied(
  sentRows: { id: number | string }[], activeWaits: OccupiedWaitRow[],
  workflowWaitingEntryIds: Array<number | string> = [],
): number {
  const waiting = new Set<string>(); const notified = new Set<string>();
  for (const w of activeWaits) {
    const k = String(w.queue_entry_id);
    if (w.status === 'waiting' || w.status === 'manual') { if (w.source !== 'acquire') waiting.add(k); }
    else if (w.status === 'notified') notified.add(k);
  }
  const wfWaiting = new Set(workflowWaitingEntryIds.map(String));
  return sentRows.filter(r =>
    !(waiting.has(String(r.id)) && !notified.has(String(r.id))) && !wfWaiting.has(String(r.id))).length;
}
