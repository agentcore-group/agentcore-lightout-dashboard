// M1 队列行模型与读查询（DTO/行类型、SELECT_QUEUE、toDto、位次计数与单条/列表/队首/活跃集查询）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { query, queryOne } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import { loadDependencyStates, type DependencyStateDto } from './requirement-dependency-service';
import { teamTaskObserved, hydrateObservationCaches } from './queue-observation';

export interface QueueEntryDto {
  id: number;
  projectId: number;
  requirementId: number;
  requirementCode: string;
  title: string;
  reqStatus: string;
  /** REQ-2026-1501：需求来源（'local' | 外部实例名）——队列侧退出确认框判定本地性消费（additive，零 DDL，设计 §2.5） */
  reqSource: string;
  position: number;
  /** 真实排队位次（REQ-2026-1444，纯派生，零 DDL）：pending 条目 = 排在它前面的 pending 条目数 + 1
   *  （即 pending 子序列按 position 升序的索引+1）；sent/completed/failed/cancelled 恒为 null。
   *  与绝对序号 position 无关——已完成历史不计入。 */
  pendingRank: number | null;
  /** cancelled（REQ-2026-1468）= 已取消终态历史：视同 completed 不阻塞调度，可经「发送需求队列」复用本行重新入队。
   *  round_done（REQ-2026-1569）= 多轮本轮完成·待确认：非占用非 completed，不占并发额度、不放行下游依赖；
   *  经续轮复用本行重置 pending / 确认完成收敛 completed */
  status: 'pending' | 'sent' | 'completed' | 'failed' | 'cancelled' | 'round_done';
  teamTaskId: string | null;
  /** REQ-2026-1545（设计 §2.3/§4.3）：目标团队注册 id（入队即落；旧数据 null=回落首团队口径） */
  teamId: string | null;
  teamName: string | null;
  /** REQ-2026-1558（设计 §3.2 C17）+ REQ-2026-1563（D2，additive 语义扩展）：绑定工作空间——
   *  入队绑定快照 ?? team_id 精确命中现存团队行 ws（与 consoleUrl 同一 LATERAL 数据）；
   *  未绑定且未精确命中（team_id NULL/团队已删）→ null，绝不借首团队回落误标 */
  workspaceId: string | null;
  attempt: number;
  /** 终态说明：failed=失败原因；cancelled=取消原因摘要（REQ-2026-1468，前端灰色渲染区别于 failed 红） */
  error: string | null;
  enqueuedAt: string;
  sentAt: string | null;
  /** completed=完成时刻；cancelled=取消收敛时刻（REQ-2026-1468，终态时间戳） */
  completedAt: string | null;
  consoleUrl: string;
  /** 团队任务实时状态透传（REQ-2026-1025，内存态观测并入，零 DDL）：
   *  来自 monitorHead 最近一次观测（≤30s 轮询新鲜度）；尚未观测到为 null。
   *  blocked=团队等待人工介入，此时条目 status 仍为 sent，严禁借用 failed/completed 语义。 */
  teamTaskStatus: string | null;
  /** 阻塞原因摘要（仅 teamTaskStatus=blocked 时透传；内存态缓存，取不到为 null，前端回落默认文案） */
  teamTaskBlockedReason: string | null;
  /** 进入 blocked 的观测时间（ISO；仅 teamTaskStatus=blocked 时透传，内存态缓存，重启丢失可接受） */
  teamTaskBlockedAt: string | null;
  /** HD-BUG-xxx：卡死/启动异常子任务计数（内存态观测并入，零 DDL；顶层仍 running 但子任务异常即 >0；终态 0） */
  teamTaskStalledCount: number;
  /** 依赖分析状态：none 未分析 | analyzing 分析中 | done 分析完成 | failed 分析失败（回退串行） */
  depStatus: 'none' | 'analyzing' | 'done' | 'failed';
  depAnalyzedAt: string | null;
  depError: string | null;
  /** REQ-2026-1514：解析状态机（none|skipped|parsing|done|partial|failed|bypassed，设计 §6.3） */
  parseStatus: string;
  parseError: string | null;
  digestVersionId: number | null;
  /** 该条目（依赖方）的依赖关系及当前是否已满足 */
  deps: DependencyStateDto[];
  /** 依赖分析得到的代码足迹（预计涉及的文件，前 5 个） */
  footprint: Array<{ path: string; score: number }>;
  /** REQ-2026-1733（设计 §8.3，additive）：流程编排运行态——普通条目恒 null/false，旧前端忽略新键零回退。
   *  workflowDefinitionId/workflowInstanceId 入队/派发落列；workflowName/workflowStatus/currentNodeName
   *  经 LEFT JOIN 定义/实例派生；waitingDecision = 实例 waiting_human（Q2：不占并发额度，§6.8）。 */
  workflowDefinitionId: number | null;
  workflowName: string | null;
  workflowInstanceId: number | null;
  workflowStatus: string | null;
  currentNodeName: string | null;
  waitingDecision: boolean;
  /** REQ-2026-1733 修订（§6.6 notify 缺省超期策略，additive）：决策超期旗标——fe 队列「决策超期」徽标消费键
   *  （views-queue.js 消费 decisionOverdue，兼容 workflowDecisionOverdue 别名，两者同值）；普通条目恒 false。 */
  decisionOverdue: boolean;
  workflowDecisionOverdue: boolean;
}

export interface AdvanceResult {
  /** cancelled（REQ-2026-1468）：monitor 观测到团队任务 cancelled 并收敛（非队首 finished，不触发验收链） */
  action: 'idle' | 'dispatched' | 'dispatched-other' | 'finished' | 'blocked' | 'failed' | 'cancelled';
  entryId?: number;
  requirementId?: number;
  taskId?: string;
  error?: string;
}

export interface QueueRow {
  id: number;
  project_id: number;
  requirement_id: number;
  requirement_code: string;
  title: string;
  req_status: string;
  req_source: string;
  position: number;
  status: string;
  team_task_id: string | null;
  /** REQ-2026-1545：入队即落团队归属（设计 §2.3）；旧数据 NULL → 全链路回落首团队（§2.8） */
  team_id: string | null;
  team_name: string | null;
  /** REQ-2026-1558（设计 §2.3 W-queue/C17）：入队即落环境绑定快照；旧数据 NULL → legacy 回落 */
  ac_instance: string | null;
  workspace_id: string | null;
  region: string | null;
  attempt: number;
  error: string | null;
  enqueued_at: string;
  sent_at: string | null;
  completed_at: string | null;
  ws: string | null;
  /** REQ-2026-1563（D2）：LATERAL 实际命中行的 team_id——用于区分「精确命中」与「首团队回落」
   *  （= q.team_id 即精确命中；q.team_id NULL/团队已删时为首团队 id，workspaceId 不误标） */
  matched_team_id: string | null;
  dep_status: string;
  dep_analyzed_at: string | null;
  dep_error: string | null;
  footprint: { files?: Array<{ path: string; score: number }> } | null;
  /** REQ-2026-1512：入队时绑定的设计资料清单（重试沿用；无资料 null） */
  asset_manifest_id: number | null;
  /** REQ-2026-1513：入队时绑定的设计规范版本（从需求锁抄录；重试沿用原绑定；无规范 null） */
  design_system_version_id: number | null;
  /** REQ-2026-1514：解析状态机 + 绑定解析版本（先绑定后派发；重试沿用；cancelled 重入队重新解析） */
  parse_status: string;
  parse_error: string | null;
  digest_version_id: number | null;
  /** REQ-2026-1733（设计 §4.4/§8.3，additive）：流程定义 id（入队即落）/ 实例 id（派发时回写）；
   *  普通条目两列 NULL，行为逐字不变。workflow-engine.WorkflowQueueRow 结构可赋值同名列。 */
  workflow_definition_id: number | null;
  workflow_instance_id: number | null;
  /** LEFT JOIN workflow_definition/workflow_instance 派生（普通条目 NULL） */
  workflow_name: string | null;
  workflow_status: string | null;
  workflow_current_node_name: string | null;
  workflow_waiting_decision: boolean | null;
  /** REQ-2026-1733 修订（§6.6，additive）：决策超期 notify 旗标（普通条目 NULL） */
  workflow_decision_overdue: boolean | null;
}

export const SELECT_QUEUE = `SELECT q.id, q.project_id, q.requirement_id, q.position, q.status, q.team_task_id,
  q.team_id, q.team_name, q.ac_instance, q.workspace_id, q.region, q.attempt, q.error, q.enqueued_at, q.sent_at, q.completed_at,
  q.dep_status, q.dep_analyzed_at, q.dep_error, q.footprint, q.asset_manifest_id, q.design_system_version_id,
  q.parse_status, q.parse_error, q.digest_version_id,
  q.workflow_definition_id, q.workflow_instance_id,
  r.code AS requirement_code, r.title, r.status AS req_status, r.source AS req_source,
  COALESCE(q.workspace_id, t.workspace_id) AS ws,
  t.team_id AS matched_team_id,
  wd.name AS workflow_name,
  wi.status AS workflow_status,
  CASE WHEN wi.graph_snapshot->'nodes'->wi.current_node_id->>'type' = 'end' THEN '结束'
       ELSE wi.graph_snapshot->'nodes'->wi.current_node_id->>'name' END AS workflow_current_node_name,
  (wi.status = 'waiting_human') AS workflow_waiting_decision,
  (wi.status = 'waiting_human' AND COALESCE((wi.context->'nodes'->wi.current_node_id->>'timeoutNotified')::boolean, false)) AS workflow_decision_overdue
  FROM requirement_queue q
  JOIN requirement r ON r.id = q.requirement_id
  LEFT JOIN LATERAL (
    SELECT workspace_id, team_id FROM project_agent_team WHERE project_id = q.project_id
    ORDER BY (team_id = q.team_id) DESC NULLS LAST, id LIMIT 1
  ) t ON true
  LEFT JOIN workflow_definition wd ON wd.id = q.workflow_definition_id
  LEFT JOIN workflow_instance wi ON wi.id = q.workflow_instance_id`;
// REQ-2026-1733（设计 §4.4/§8.3，additive）：上方既有列/LATERAL 首团队回落口径逐字不动；
// 新增两列（入队/派发落列）+ 定义/实例 LEFT JOIN 派生运行态（普通条目两列 NULL → JOIN 零命中 → 派生列 NULL，
// 行为与现状逐字等价）；currentNodeName 与引擎同口径（end 节点 → '结束'，其余取节点 name）。
// REQ-2026-1733 修订（§6.6，additive）：workflow_decision_overdue 派生自实例 context.timeoutNotified
// 边沿旗标（waiting_human 且超期 notify 已触发 → true；普通条目 NULL → false），六字段既有行为零变化。
// REQ-2026-1545（设计 §2.3）：consoleUrl 工作空间按条目归属优先——q.team_id 命中精确匹配行；
// NULL（旧数据）比较结果 NULL → NULLS LAST → id 序首团队；团队行已移除无命中 → 同口径回落首团队
// REQ-2026-1558（设计 §3.2 C17）：ws 绑定优先——q.workspace_id（入队绑定快照）非空直接用（团队行移除不丢原环境）；
// NULL（未绑定旧数据）回落 LATERAL 现网推导（逐字保留）
// REQ-2026-1563（D2）：matched_team_id = LATERAL 实际命中行 team_id——toDto 据此区分「精确命中」与「首团队回落」，
// workspaceId 未精确命中不借回落误标；consoleUrl 的首团队回落语义逐字不动

/** pendingRank 为必填参（REQ-2026-1444）：三个 DTO 出口（queryEntry/listQueue/findQueueEntry）
 *  必须显式传入同一口径的排队位次，漏传直接编译报错，杜绝口径漂移 */
function toDto(row: QueueRow, deps: DependencyStateDto[], pendingRank: number | null): QueueEntryDto {
  const ws = row.ws || '';
  // 团队任务实时状态：内存态观测缓存并入（REQ-2026-1025，零 DDL）；未观测到为 null
  const obs = row.team_task_id ? teamTaskObserved.get(row.team_task_id) : undefined;
  return {
    id: Number(row.id),
    projectId: Number(row.project_id),
    requirementId: Number(row.requirement_id),
    requirementCode: row.requirement_code,
    title: row.title,
    reqStatus: row.req_status,
    reqSource: row.req_source,
    position: Number(row.position),
    pendingRank,
    status: row.status as QueueEntryDto['status'],
    teamTaskId: row.team_task_id,
    teamId: row.team_id,
    teamName: row.team_name,
    // REQ-2026-1563（D2）：绑定快照 ?? team_id 精确命中团队行 ws（同一 LATERAL 数据）；
    // 未绑定且未精确命中（team_id NULL/团队已删）→ null，绝不借首团队回落误标
    workspaceId: row.workspace_id
      ?? (row.team_id !== null && row.matched_team_id === row.team_id ? row.ws : null),
    attempt: Number(row.attempt),
    error: row.error,
    enqueuedAt: new Date(row.enqueued_at).toISOString(),
    sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
    completedAt: row.completed_at ? new Date(row.completed_at).toISOString() : null,
    consoleUrl: ws ? `https://agentcore.console.aliyun.com/workspaces/${ws}/collaboration` : '',
    teamTaskStatus: obs ? obs.status : null,
    teamTaskBlockedReason: obs && obs.status === 'blocked' ? obs.blockedReason : null,
    teamTaskBlockedAt: obs && obs.status === 'blocked' && obs.blockedAt
      ? new Date(obs.blockedAt).toISOString() : null,
    teamTaskStalledCount: obs ? (obs.stalledCount ?? 0) : 0,
    depStatus: (row.dep_status || 'none') as QueueEntryDto['depStatus'],
    depAnalyzedAt: row.dep_analyzed_at ? new Date(row.dep_analyzed_at).toISOString() : null,
    depError: row.dep_error,
    // REQ-2026-1514：解析状态透传（存量行缺省 none → 无资料分支，行为与现状一致）
    parseStatus: row.parse_status || 'none',
    parseError: row.parse_error,
    digestVersionId: row.digest_version_id != null ? Number(row.digest_version_id) : null,
    deps,
    footprint: row.footprint?.files ?? [],
    // REQ-2026-1733（设计 §8.3，additive）：流程运行态六键——普通条目 null/false，旧前端忽略零回退；
    // fe 节点按 §8.3 + 兼容回落消费（views-queue.js 徽标 / views-req-workflow.js 面板）
    workflowDefinitionId: row.workflow_definition_id != null ? Number(row.workflow_definition_id) : null,
    workflowName: row.workflow_name ?? null,
    workflowInstanceId: row.workflow_instance_id != null ? Number(row.workflow_instance_id) : null,
    workflowStatus: row.workflow_status ?? null,
    currentNodeName: row.workflow_current_node_name ?? null,
    waitingDecision: row.workflow_waiting_decision === true,
    // REQ-2026-1733 修订（§6.6，additive）：决策超期旗标（普通条目 false；fe 兼容别名同值）
    decisionOverdue: row.workflow_decision_overdue === true,
    workflowDecisionOverdue: row.workflow_decision_overdue === true,
  };
}

/** 排在指定 position 之前的 pending 条目数（REQ-2026-1444）：真实排队位次 = 该数 + 1。
 *  position 项目内唯一（入队 MAX+1、reorder/remove 重写 0..n-1），故与「pending 子序列索引+1」严格等价；
 *  命中既有 idx_req_queue_project (project_id, position)，零 DDL */
export async function countPendingAhead(projectId: number, position: number): Promise<number> {
  const r = await queryOne<{ n: number }>(
    "SELECT COUNT(*)::int AS n FROM requirement_queue WHERE project_id = $1 AND status = 'pending' AND position < $2",
    [projectId, position]);
  return Number(r?.n ?? 0);
}

export async function queryEntry(entryId: number): Promise<QueueEntryDto> {
  const row = await queryOne<QueueRow>(SELECT_QUEUE + ' WHERE q.id = $1', [entryId]);
  if (!row) throw new AdapterError('队列条目不存在');
  const depStates = await loadDependencyStates(Number(row.project_id));
  const rank = row.status === 'pending'
    ? await countPendingAhead(Number(row.project_id), Number(row.position)) + 1
    : null;
  await prefetchObservations([row]); // REQ-2026-1737（R4 契约 1）：DTO 装配前共享事实预取
  return toDto(row, depStates.get(Number(row.id)) ?? [], rank);
}

/** 队首 = 位置上第一个未完成的条目（前面的 completed/cancelled 视为历史，REQ-2026-1468；
 *  REQ-2026-1569 D4 精化：round_done 同视历史——待确认条目不占队首/串行兜底前序计数；single 永不产生 round_done，结果集恒等） */
export async function queueHead(projectId: number): Promise<QueueRow | undefined> {
  return await queryOne<QueueRow>(
    SELECT_QUEUE + " WHERE q.project_id = $1 AND q.status NOT IN ('completed','cancelled','round_done') ORDER BY q.position LIMIT 1",
    [projectId]);
}

export async function listQueue(projectId: number): Promise<QueueEntryDto[]> {
  const [rows, depStates] = await Promise.all([
    query<QueueRow>(SELECT_QUEUE + ' WHERE q.project_id = $1 ORDER BY q.position', [projectId]),
    loadDependencyStates(projectId),
  ]);
  await prefetchObservations(rows); // REQ-2026-1737（R4 契约 1）：DTO 装配前共享事实批量预取（零 N+1）
  // 真实排队位次（REQ-2026-1444）：rows 已按 position 升序，内存计数器即 pending 子序列索引+1，
  // 与单条目路径 countPendingAhead+1 同口径；非 pending 恒 null，零额外 SQL
  let rank = 0;
  return rows.map(r => toDto(r, depStates.get(Number(r.id)) ?? [],
    r.status === 'pending' ? ++rank : null));
}

/* ==================== REQ-2026-1743 P1-A：列表态 DTO 精简（契约 00-precheck §6.1） ====================
 * 字节采样依据（be-baseline queue-bytes.json @ec2cf8ed，219 条/656705B identity）：
 * deps 占条目字节 51.3%（其中 deps[].evidence 占总字节 21.0%）+ footprint 12.0%（[].path 为主）
 * 为重字段大头。evidence 仅下钻弹框消费（views-queue.js openDepEvidence，d.evidence||{} 防御回落），
 * 列表态 depCell 仅消费 deps 元数据键 + footprint[].path 前 3 basename。
 * slim：pending 条目 deps[] 省略 evidence 键（元数据键全保留）；footprint 仅前 3 path（score 列表不消费，去除）。
 * P1-A 追加返修（QA p1a-review 裁定 + TL 采纳，第 5 提交）：非 pending 条目（口径与 FE depCell 计数分支
 * 逐字一致 it.status !== 'pending'，含 sent/completed/failed/cancelled/round_done）deps 收敛为计数
 * （depStrongCount 强边数 + depTotalCount 总数；强边判定与 depIsWeak 逐字同口径），footprint 置空——
 * FE 消费面逐键核对：写操作菜单（添加依赖/立即派发）/依赖明细弹框/footprint 渲染/证据下钻入口均 pending-only，
 * 非 pending 列表态仅消费强边计数「依赖 N 项」（views-queue.js:149-153）。
 * 全量兼容：?full=1 / HD_QUEUE_DTO_SLIM=0 → 与现状逐字节一致的全量 DTO（旧客户端/外部消费零回归）；
 * 单条目路径（queryEntry/findQueueEntry）与操作响应（analyze/依赖增删/升降级）不受影响（操作语义冻结）；
 * 分页/依赖诊断（独立端点）/wait-stats/>200 截断语义均不变。下钻经 additive 端点按需取 evidence/全量 footprint。 */

/** 列表态 slim 依赖边：元数据键逐字保留，仅省略 evidence（下钻端点按需） */
export type SlimDependencyStateDto = Omit<DependencyStateDto, 'evidence'>;
/** 列表态 slim 条目：pending deps 省略 evidence/footprint top-N path；非 pending deps/footprint 收敛为计数/空；
 *  其余键逐字保留。depStrongCount/depTotalCount 仅非 pending slim 条目在场（additive 计数键）。 */
export type SlimQueueEntryDto = Omit<QueueEntryDto, 'deps' | 'footprint'> & {
  deps: SlimDependencyStateDto[];
  footprint: Array<{ path: string }>;
  depStrongCount?: number;
  depTotalCount?: number;
};

/** 列表态 footprint 保留 path 数（N=3：depCell 消费前 3 basename；采样定——path 占 footprint 字节 77%，
 *  score 列表不消费；全量经下钻端点按需） */
export const QUEUE_FOOTPRINT_LIST_TOP_N = 3;

/** 全量 DTO → 列表态 slim（纯变换，不改全量 DTO 本身）。
 *  非 pending：deps→[] + depStrongCount/depTotalCount（强边判定与 FE depIsWeak 逐字：
 *  strength==='weak' || blocking===false → 弱；legacy 计强），footprint→[]（非 pending 列表不渲染文件名）。
 *  pending：deps 元数据骨架（省略 evidence）+ footprint top-3 path（诊断弹框消费面保持）。 */
export function slimQueueEntry(dto: QueueEntryDto): SlimQueueEntryDto {
  const { deps, footprint, ...rest } = dto;
  if (dto.status !== 'pending') {
    return {
      ...rest,
      deps: [],
      footprint: [],
      depStrongCount: deps.filter(d => !(d.strength === 'weak' || d.blocking === false)).length,
      depTotalCount: deps.length,
    };
  }
  return {
    ...rest,
    deps: deps.map(d => {
      const { evidence, ...meta } = d;
      return meta;
    }),
    footprint: footprint.slice(0, QUEUE_FOOTPRINT_LIST_TOP_N).map(f => ({ path: f.path })),
  };
}

/** 列表态 slim 读取（与 listQueue 同源：同 SELECT_QUEUE/依赖态/位次口径，仅 DTO 投影不同） */
export async function listQueueSlim(projectId: number): Promise<SlimQueueEntryDto[]> {
  return (await listQueue(projectId)).map(slimQueueEntry);
}

/** 列表态投影开关（读时取值，改 env 无需重启）：HD_QUEUE_DTO_SLIM=0 → 全量逐字回退；缺省 slim */
export function queueDtoSlimEnabled(): boolean {
  return process.env.HD_QUEUE_DTO_SLIM !== '0';
}

/** 按 id 读取队列条目（校验项目归属），不存在返回 null */
export async function findQueueEntry(projectId: number, entryId: number): Promise<QueueEntryDto | null> {
  const row = await queryOne<QueueRow>(SELECT_QUEUE + ' WHERE q.id = $1 AND q.project_id = $2', [entryId, projectId]);
  if (!row) return null;
  const depStates = await loadDependencyStates(projectId);
  const rank = row.status === 'pending'
    ? await countPendingAhead(projectId, Number(row.position)) + 1
    : null;
  await prefetchObservations([row]); // REQ-2026-1737（R4 契约 1）：DTO 装配前共享事实预取
  return toDto(row, depStates.get(Number(row.id)) ?? [], rank);
}

/** REQ-2026-1737（R4 契约 1）：DTO 装配前共享观测事实预取（设计 §4.4）——on 模式把 DB 权威行水合进
 *  teamTaskObserved/teamTaskExecutor 缓存，toDto 同步读取契约不改（冷 Pod 列表/详情即时一致）；
 *  off/异常 no-op（best-effort，心跳周期水合兜底）。仅 sent+taskId 行参与（终态已清键，零无谓查询）。 */
async function prefetchObservations(rows: QueueRow[]): Promise<void> {
  if (!config.crossPodGuards) return;
  const ids = rows.filter(r => r.status === 'sent' && r.team_task_id).map(r => String(r.team_task_id));
  if (!ids.length) return;
  await hydrateObservationCaches(ids).catch(() => undefined);
}

// REQ-2026-1596（设计 §1.1.2）：派发活跃条目集 SQL（调度与诊断共用；与原 dispatchReadyEntries 内联 SQL 逐字一致）
export const ACTIVE_ROWS_WHERE =
  " WHERE q.project_id = $1 AND q.status NOT IN ('completed','cancelled','round_done') ORDER BY q.position";

/** 只读：派发活跃条目集（position 升序，历史排除口径与 dispatchReadyEntries/queueHead 一致） */
export async function loadActiveQueueRows(projectId: number): Promise<QueueRow[]> {
  return await query<QueueRow>(SELECT_QUEUE + ACTIVE_ROWS_WHERE, [projectId]);
}
