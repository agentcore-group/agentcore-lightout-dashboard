import type { WorkflowGraph } from './workflow-definition-service';
import type { DecisionAssigneeRole } from './workflow-decision-assignee';
import type { QueueRow } from './queue-store';

/** 操作者（路由层传入会话用户；role 为系统角色 admin|member，决策人鉴权据此识别系统管理员兜底） */
export interface WorkflowOperator { id: number; username: string; displayName?: string; role?: string }

/** 当前等待中人工决策节点的决策人信息（实例详情 additive；不在等待决策或节点未指定决策人 → null） */
export interface DecisionAssigneeDto {
  roles: DecisionAssigneeRole[];
  users: Array<{ userId: number; name: string }>;
  /** 指定的人员当前都不在本产线的可决策人员中（离开产线/降为浏览者/被停用），由产线管理员或系统管理员处理 */
  unavailable: boolean;
}

/** 队列行 additive 扩展（集成节点在 queue-store.QueueRow 落地同名列后结构可赋值） */
export type WorkflowQueueRow = QueueRow & {
  workflow_definition_id?: number | string | null;
  workflow_instance_id?: number | string | null;
};

export interface WorkflowConclusion { conclusion: string; recommendation: string; details: Record<string, unknown> }

export interface WorkflowDecisionRecord {
  option: string; label: string; comment: string | null;
  by: number | 'system'; byName: string; at: string;
  /** REQ-2026-1741（§6，additive）：决策类别——人工 human / 超期 timeout（legacy 决策无 kind，可选）；
   *  condition 自动路由为 WorkflowAutoDecisionRecord（kind:'auto'），指标按 decision->>'kind' 统一分组 */
  kind?: 'human' | 'timeout';
}

/** REQ-2026-1741 B 组（设计 §3.1）：condition 自动路由审计（与人工决策共用 decision 列，按 kind 分组指标）。
 *  rule=命中规则下标（null=兜底/缺失）；field/actual=命中规则字段与实际值；next=路由目标；
 *  reason rule=命中规则 / default=无命中兜底 / missing=结论缺失按 onMissing。condition 自动路由不计人工介入。 */
export interface WorkflowAutoDecisionRecord {
  kind: 'auto'; by: 'system'; byName: string; at: string;
  rule: number | null; field: string | null; actual: unknown; next: string;
  reason: 'rule' | 'default' | 'missing';
}

/** decision 列联合形态（人工/超期 vs condition 自动）；读取 option/label 处用 'option' in d 收窄。 */
export type WorkflowDecision = WorkflowDecisionRecord | WorkflowAutoDecisionRecord;

/** 节点产出累积（实例 context JSONB；§4.2 {nodes:{<id>:{...}}}） */
export interface WorkflowNodeContext {
  nodeType?: string;
  taskId?: string;
  agentTaskId?: number;
  teamName?: string;
  conclusion?: WorkflowConclusion | null;
  resultText?: string | null;
  decision?: WorkflowDecision;
  startedAt?: string;
  finishedAt?: string;
  waitingSince?: string;
  deadlineAt?: string;
  /** 超期 notify 事件去重标记（边沿触发，仅一次） */
  timeoutNotified?: boolean;
  /** 暂停等待事件去重标记（首次进入等待记一次，§6.2） */
  pauseNotified?: boolean;
  /** 决策人失效标记（设计 §3.4）：进入决策节点时指定的人员均不在本产线可决策人员中 → true（一次性留痕） */
  assigneeUnavailable?: boolean;
}
export interface WorkflowContext { nodes: Record<string, WorkflowNodeContext> }

export type WorkflowInstanceStatus = 'queued' | 'running' | 'waiting_human' | 'completed' | 'failed' | 'aborted';
export type WorkflowNodeRunStatus = 'pending' | 'running' | 'waiting_human' | 'success' | 'failed' | 'skipped';

export interface WorkflowInstanceDto {
  id: number;
  projectId: number;
  requirementId: number;
  queueEntryId: number | null;
  definitionId: number;
  definitionName: string | null;
  definitionVersion: number;
  status: WorkflowInstanceStatus;
  currentNodeId: string | null;
  currentNodeName: string | null;
  /** REQ-2026-1733 修订（§6.6 notify 缺省超期策略，additive）：当前决策节点超期 notify 已触发
   *  （派生自 context.nodes[currentNodeId].timeoutNotified 边沿旗标——DB 时钟权威 + 仅一次去重，
   *  不新增事件类型/定时器）；waiting_human 且超期 → true，fe 队列/详情「决策超期」徽标消费键。 */
  decisionOverdue: boolean;
  context: WorkflowContext;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
  /** 启动时快照（定义后续编辑/删除不影响在途实例；前端进度面板渲染用；不含凭证） */
  graph: WorkflowGraph;
}

export interface WorkflowNodeRunDto {
  id: number;
  nodeId: string;
  nodeType: string;
  seq: number;
  status: WorkflowNodeRunStatus;
  teamTaskId: string | null;
  agentTaskId: number | null;
  resultText: string | null;
  conclusion: WorkflowConclusion | null;
  decision: WorkflowDecision | null;
  error: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  /** REQ-2026-1733 修订（§6.6，additive）：本决策节点超期 notify 已触发（waiting_human 且
   *  context.nodes[nodeId].timeoutNotified === true）；fe 决策卡片 currentRun.decisionOverdue 消费键。 */
  decisionOverdue: boolean;
}

export interface WorkflowInstanceDetail {
  instance: WorkflowInstanceDto;
  nodes: WorkflowNodeRunDto[];
  /** 当前等待中人工决策节点的决策人（additive；不适用 → null） */
  decisionAssignee: DecisionAssigneeDto | null;
}

export interface WorkflowInstanceSummaryDto {
  id: number;
  projectId: number;
  requirementId: number;
  requirementCode: string;
  requirementTitle: string;
  queueEntryId: number | null;
  definitionId: number;
  definitionName: string | null;
  definitionVersion: number;
  status: WorkflowInstanceStatus;
  currentNodeId: string | null;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
  updatedAt: string;
}
