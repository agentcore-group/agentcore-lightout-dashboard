import { INFLIGHT_STATUSES } from '../domain/requirement-status';
import { exec, query, queryOne, withTx } from '../db/pool';
import { config } from '../config'; // REQ-2026-1737（R4 契约 1）：徽标聚合共享事实预取开关
import { writeExclusion } from './external-requirement-service';
import { AdapterError } from '../domain/ports';
// REQ-2026-1568：执行团队筛选纯函数（设计 §2.5 U1；零 DB 依赖，列表谓词与选项合并共用）
import { buildTeamPredicate, mergeTeamOptions } from '../domain/requirement-team-filter';
// REQ-2026-1682：个人视图筛选/排序纯函数（实施规格 §3.1.2/§3.1.3；缺省零 push/默认排序，SQL 与改前逐字节一致；
// 双向 import 为函数级运行期引用，沿用本模块 ↔ 各服务先例，顶层零跨模块调用）
import { buildOwnerPredicate, buildStalledPredicate, buildSortClause } from '../domain/requirement-view-filter';
import { getSnapshot, listProjectWorkspaceAgents, syncAgentcoreAgentsForProject } from './sync-service';
import { listIntegrations } from './integration-service';
import { listProjectResources } from './cloud-resource-service';
import {
  listAgentTasks, prepareAgentTask, runPreparedAgentTask,
  type AgentTaskDto, type PreparedAgentTask,
} from './agent-task-service';
import { enqueueRequirement } from './queue-enqueue';
// REQ-2026-1764（设计 D4）：操作者透传与审计写入（audit-service 仅依赖 db/pool，无循环）
import { operatorPayload, writeActorAuditBestEffort, type AuditActor } from './audit-service';
import type { QueueEntryDto } from './queue-store';
// REQ-2026-1733（设计 §6.5）：需求取消联动挂点（transition → cancelled 活跃流程实例 → aborted）；
// 函数级运行期引用（引擎 ↔ 本模块双向 import 与既有 queue-enqueue 循环同构，CJS 安全）
import { abortActiveWorkflowForRequirement } from './workflow-engine';
// REQ-2026-1545：全团队 LEADER 归属裁决原语（函数级运行期引用，双向 import 沿用本模块先例）
import { resolveLeaderTeamRow } from './agent-team-service';
import { htmlToText } from './html-text';
// REQ-2026-1721（B）：正文图片等价通道（函数级引用，仿本模块 ↔ design-asset-service 先例；顶层零跨模块调用）
import { assertInlineBodyLimit, extractBodyImageIds, bindBodyImages } from './requirement-body-image-service';
import { COMPARISON_CLAUSE } from './task-comparison';
import { listRequirementForwards, type ForwardDto } from './requirement-forward-service';
// REQ-2026-1512：设计资料（函数级双向引用，仿本模块 ↔ requirement-queue-service 先例；顶层零跨模块调用）
import {
  bindSetAndPinFirstManifest, pinManifestIfChanged, getRequirementAssets,
  type RequirementAssetsDto,
} from './design-asset-service';
// REQ-2026-1513：项目级设计规范（保存时锁定版本 ID + 摘要快照；详情 DTO additive）
import {
  resolveLockMeta, buildLockSnapshot, getRequirementDesignSystem,
  type RequirementDesignSystemDto,
} from './design-system-service';
// REQ-2026-1514：设计摘要详情 DTO（additive；函数级运行期引用，双向 import 沿用 dependency-service 先例）
import { getRequirementDigest, type RequirementDigestDto } from './design-digest-service';
// REQ-2026-1515：视觉验收（场景保存即快照 + 详情 DTO additive 轻量字段；函数级运行期引用，双向 import 沿用先例）
import { freezeVisualPlan, getVisualSummaryLite } from './visual-acceptance-service';
import type { VisualSceneInput } from './visual-capture-receipt';
import type { UserDto } from './user-service';
// REQ-2026-1569：多轮次执行（函数级运行期引用，双向 import 沿用本模块 ↔ queue-service 先例；顶层零跨模块调用）
// REQ-2026-1603：assertModeSwitchable 调用方移除（E-RND-20 退役）；hasRoundRows/convergeRequirementDoneFromRound 新增消费
import {
  bindRoundTask, buildRoundPromptSection, convergeRequirementDoneFromRound, convergeRoundDispatchFailed,
  convergeRoundFailed, convergeRoundSuccessSolo, getLatestRound, hasRoundRows, listRoundSummaries,
  resolveRoundForDispatch, type RoundDataContext, type RoundRow, type RoundSummaryDto,
} from './requirement-round-service';
// 项目上下文包 P1（设计 docs/design/2026-12-19-project-context-pack.md §2.3/§2.4）：
// 单兵小预算项目上下文段 + 预算分配器（函数级运行期引用，双向 import 沿用本模块先例；顶层零跨模块调用）
import { buildProjectContextSection } from './project-context-service';
import { assembleWithBudget, SECTION_PRIORITY, SOLO_SECTION_BUDGETS, type BudgetSection } from '../domain/project-context';
// 项目上下文包 P2（设计 §3.6）：项目档案综述段（单兵同款 ≤2000；无档案零注入）
import { loadProfileForDispatch } from './project-profile-service';
// 需求 → 涉及的代码库定位（设计 docs/design/2026-12-23-create-req-repo-footprint.md §7；函数级运行期引用，顶层零跨模块调用）
import { analyzeRepoFootprint } from './repo-footprint-service';
import { renderRepoContext, type RepoScope } from '../domain/repo-footprint';

/**
 * 需求实体服务（Phase 1）：本地需求落库 → 选中 Agent 下发 → 任务结果回写时间线。
 * 外部需求（云效/Jira）同步入库后与本表共用状态机与下发链路（见 external-requirement-service）。
 */

/** REQ-2026-1447：列表任务徽标归一状态（服务端仲裁/映射后唯一口径，设计 §1.2/§2.1） */
export type ReqTaskBadgeStatus =
  | 'none'      // 未下发（无任务行且无队列行）
  | 'queued'    // 排队中（队列 pending，尚未派发）
  | 'running'   // 执行中（单兵 running；团队 sent 非阻塞/非暂停，含未观测回落）
  | 'blocked'   // 已阻塞（团队观测 blocked，等待人工介入）
  | 'paused'    // 已暂停（团队观测 paused）
  | 'success'   // 成功（单兵 success；队列 completed）
  | 'error'     // 失败（单兵 error；队列 failed。REQ-2026-1468 起团队 cancelled 独立收敛为队列 cancelled，不再归并 failed）
  | 'round_done'; // REQ-2026-1569：多轮本轮完成·待确认（队列 round_done；additive，仅 multi 产生）

/** REQ-2026-1447：列表复盘徽标状态（最新 agent_review，设计 §1.2.4） */
export type ReqReviewBadgeStatus = 'none' | 'running' | 'success' | 'error';

/** REQ-2026-1509：执行用量条目（对齐单兵 agent_task.usage 数组形态；上游形态未约束，字段全部防御性可选） */
export interface ExecUsageItem {
  model?: string;
  provider?: string;
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
}

export interface RequirementDto {
  id: number;
  code: string;
  projectId: number;
  projectName: string;
  title: string;
  description: string;
  acceptance: string;
  /** REQ-2026-1507：创建时用户想法原文（纯文本；历史/外部需求为空串，创建后不可变） */
  idea: string;
  priority: string;
  status: string;
  owner: string;
  /** REQ-2026-1556：负责人展示名（additive，设计 §3.1）——app_user.display_name trim 非空优先，
   *  无匹配用户/display_name 为空/纯空白一律回退原 owner；纯展示派生，不回写、不参与门禁判定 */
  ownerDisplayName: string;
  source: string;
  externalId: string | null;
  agentId: string | null;
  agentInstance: string | null;
  teamTaskId: string | null;
  sentAt: string | null;
  createdAt: string;
  updatedAt: string;
  /** REQ-2026-1442：首次进入 done 的时刻（UTC ISO）；未完成/未回填为 null（REQ-2026-1740：online 并入 done） */
  completedAt: string | null;
  /** REQ-2026-1569（D1/D2，additive）：执行模式 single|multi；恒有，存量 'single'（列 DEFAULT 回填） */
  executionMode: 'single' | 'multi';
  /** REQ-2026-1569（D1，additive）：待确认起始时刻（UTC ISO）；非空=待确认（最近一次轮次成功收敛时刻） */
  awaitingConfirmSince: string | null;
  /** REQ-2026-1569（D1，additive）：待确认派生标记 = awaitingConfirmSince != null */
  awaitingConfirm: boolean;
  /** REQ-2026-1447：最新任务执行状态；仅列表端点填充，其余端点不返回该键 */
  taskStatus?: ReqTaskBadgeStatus;
  /** REQ-2026-1447：团队任务观测原始状态（pending/running/paused/blocked/pending_review）；
   *  单兵通道、团队终态/未观测为 null。仅列表端点填充，用于前端 tooltip 细粒度文案 */
  taskStatusRaw?: string | null;
  /** REQ-2026-1447/1498：优先口径复盘状态（running>success>error）；仅列表端点填充，其余端点不返回该键 */
  reviewStatus?: ReqReviewBadgeStatus;
  /** REQ-2026-1498：优先口径选中的复盘 id（同优先级内最新一条）；仅列表端点填充，无复盘记录为 null。
   *  前端列表徽标点击据此直接打开该报告抽屉（设计 §3.2/§3.4） */
  reviewId?: number | null;
  /** REQ-2026-1500/1501：需求当前队列条目状态；详情与列表端点填充（REQ-2026-1501 起列表透传），
   *  其余端点不返回该键；无队列条目为 null */
  queueStatus?: 'pending' | 'sent' | 'failed' | 'completed' | 'cancelled' | 'round_done' | null;
  /** REQ-2026-1508：最近一次执行的任务标识（展示就绪字符串）：团队=完整 AgentTeams taskId（ULID 原样）；
   *  单兵='#'+agent_task.id（与详情页「最近任务」/下发 toast 口径一致）。无执行历史=null（前端显「–」）。
   *  仅列表与详情端点填充，其余端点不返回该键；teamTaskId 活跃语义不变（设计 §2.2） */
  lastExecTaskId?: string | null;
  /** REQ-2026-1508：最近一次执行的通道（与 lastExecTaskId 同源仲裁产出；供前端标签/tooltip） */
  lastExecChannel?: 'team' | 'solo' | null;
  /** REQ-2026-1509：最近一次执行的用量（与 lastExecTaskId 同源仲裁：取 winning 执行历史行的 usage）。
   *  无执行历史/该行无用量 → null（前端显「—」）。REQ-2026-1546：团队用量由收敛后延迟补采填充
   *  （xtrace SLS，best-effort 只补空）；未采集/失败/窗口外保持 null；单兵终态收敛抄写 agent_task.usage。
   *  口径为最近一次执行，非多次执行累计（各次用量按 attempt 保留于 requirement_execution，设计 §1.4/§2.3）。 */
  lastExecUsage?: ExecUsageItem[] | null;
  /** REQ-2026-1548：最近一次执行的团队名（与 lastExecTaskId 同源仲裁：team winning 执行历史行的 team_name）。
   *  兜底链：winning 行 team_name → 空则当前队列行 team_name（queueTeamName）→ 再缺 null
   *  （前端显「团队（名称未知）」，不造数）。活跃 teamTaskId 候选取 task_id 匹配的历史行，
   *  不一致（挂钩 best-effort 失败窗口）回落队列行（与 usage 同构）。solo winner/无执行历史恒 null；
   *  仅列表与详情端点填充，其余端点不返回该键（设计 §3.1） */
  lastExecTeamName?: string | null;
  /** REQ-2026-1548：最近一次执行的执行人名（solo winner：经 task_id=agent_task.id 字符串批量二查
   *  agent_task.agent_name）。空串归一 null（前端仅显「单兵」）；team winner/无执行历史恒 null；
   *  仅列表与详情端点填充，其余端点不返回该键（设计 §3.1） */
  lastExecAgentName?: string | null;
  /** REQ-2026-1548：当前队列行 team_name 原样（含 cancelled 历史行，与 queueStatus 同口径；
   *  独立于 winner 仲裁，不参与同源产出）。无队列行/空串 → null；仅列表与详情端点填充，
   *  其余端点不返回该键；前端 pending 单元格消费（设计 §3.1/§4.2） */
  queueTeamName?: string | null;
  /** REQ-2026-1563（D3）：当前队列行工作空间（含 cancelled 历史行，与 queueTeamName 同口径）——
   *  队列行 workspace_id（1558 绑定快照）?? 队列行 team_id 精确命中现存团队行 ws ?? null
   *  （LEFT JOIN LATERAL 精确匹配，无首团队回落；normName 归一，不造数）。
   *  仅列表与详情端点填充，其余端点不返回该键（设计 §1.3.1/§2.1） */
  queueWorkspaceId?: string | null;
  /** REQ-2026-1563（D3）：最近一次执行的工作空间（镜像 lastExecTeamName 既有兜底链、同 winner）——
   *  winning 执行行 workspace_id（活跃 teamTaskId 候选须 task_id 匹配历史行，不一致 → null）
   *  ?? 队列行 queueWorkspaceId ?? null；存量无 ws 不猜同名不回落首团队（同名不猜纪律，对齐 1558 D6）。
   *  solo winner/无执行历史恒 null；仅列表与详情端点填充，其余端点不返回该键（设计 §1.3.3/§2.1） */
  lastExecWorkspaceId?: string | null;
  /** REQ-2026-1570（①②）：当前队列行 AC 实例（含 cancelled 历史行，与 queueWorkspaceId 同口径）——
   *  队列行 ac_instance（1558 绑定快照）?? 队列行 team_id 唯一命中团队行 instance ?? null
   *  （独立聚合 LATERAL：COUNT(*)=1 才取值，歧义多命中/零命中 → null 不猜不造数；
   *  normName 归一，DTO 永不出现空串实例名）。
   *  仅列表与详情端点填充，其余端点不返回该键（设计 §1.1/§1.2/§2.1） */
  queueAcInstance?: string | null;
  /** REQ-2026-1570（③）：最近一次执行的 AC 实例（镜像 lastExecWorkspaceId 既有兜底链、同 winner）——
   *  winning 执行行 ac_instance（活跃 teamTaskId 候选须 task_id 匹配历史行，不一致 → null）
   *  ?? 队列行 queueAcInstance ?? null；执行侧不做独立 team_id 回落（S9 全量支撑：有 team_id 必有快照）；
   *  存量无快照不猜同名不回落首团队（同名不猜纪律，对齐 1558 D6/1563）。
   *  solo winner/无执行历史恒 null；仅列表与详情端点填充，其余端点不返回该键（设计 §1.3/§2.1） */
  lastExecAcInstance?: string | null;
  /** REQ-2026-1721（A，additive，设计 §2.A.3/§3.1）：description 已投影瘦身（剥离内嵌 data: 资源或超长截断），
   *  非全文。仅列表/看板端点填充（projectListBody），详情及其余端点不返回该键；未瘦身行恒 false。
   *  前端编辑回填守卫据此精确识别瘦身行（needsFullFetch），防截断回写覆盖全文（设计 §2.A.5）。 */
  descriptionSlimmed?: boolean;
  /** REQ-2026-1721（A，additive）：acceptance 已投影瘦身，非全文。口径同 descriptionSlimmed。 */
  acceptanceSlimmed?: boolean;
  /** REQ-2026-1733（设计 §8.3，additive）：流程编排运行态——详情端点填充（队列行 LEFT JOIN 定义/实例派生），
   *  普通需求恒 null/false，旧前端忽略零回退。
   *  fe 消费点：views-req-detail.js 继续修改入口隐藏判定 / views-req-workflow.js 流程面板。
   *  REQ-2026-1782（设计 §2.4，additive）：其中 workflowStatus/currentNodeName/waitingDecision 三键
   *  另经 attachListBadges 由列表/看板端点同口径填充（节点名 CASE 与详情逐字同式）；
   *  workflowDefinitionId/workflowName/workflowInstanceId 仍仅详情端点填充。 */
  workflowDefinitionId?: number | null;
  workflowName?: string | null;
  workflowInstanceId?: number | null;
  workflowStatus?: string | null;
  currentNodeName?: string | null;
  waitingDecision?: boolean;
  /** REQ-2026-1733 修订（§6.6，additive）：决策超期旗标（仅详情端点填充；普通需求 false） */
  decisionOverdue?: boolean;
}

export interface RequirementEventDto {
  id: number;
  eventType: string;
  status: string | null;
  message: string;
  payload: unknown;
  createdAt: string;
}

interface ReqRow {
  id: number;
  code: string;
  project_id: number;
  project_name?: string;
  title: string;
  description: string;
  acceptance: string;
  idea: string;
  priority: string;
  status: string;
  owner: string;
  /** REQ-2026-1556：SELECT_REQ LEFT JOIN app_user 带出的展示名（可选：INSERT/UPDATE RETURNING * 行无此列；
   *  无匹配为 null，toDto 回退原 owner，设计 §2.2/§3.1） */
  owner_display_name?: string | null;
  source: string;
  external_id: string | null;
  agent_id: string | null;
  agent_instance: string | null;
  team_task_id: string | null;
  sent_at: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  /** REQ-2026-1513：保存时锁定的设计规范版本（未锁定 null；SELECT r.* 自动带出） */
  design_system_version_id: number | null;
  /** REQ-2026-1569：执行模式（SELECT r.* / RETURNING * 自动带出；存量 DEFAULT 'single'） */
  execution_mode: string;
  /** REQ-2026-1569：待确认起始时刻（非空=待确认；续轮/确认/取消清 NULL） */
  awaiting_confirm_since: string | null;
}

interface EventRow {
  id: number;
  event_type: string;
  status: string | null;
  message: string;
  payload: unknown;
  created_at: string;
}

/** 状态机：只允许人工/下发推进一步，不允许跳级或回退。
 *  REQ-2026-1740：online 并入 done（九态降八态）——online 节点删除；done:['cancelled']（D1 保留人工取消）；
 *  deploy:['done','cancelled']（deploy 完成路径改指向 done）；online 不再作为任何流转目标。 */
const STATUS_FLOW: Record<string, string[]> = {
  review: ['sent', 'dev', 'designing', 'cancelled'],
  sent: ['done', 'dev', 'designing', 'cancelled'],
  designing: ['dev', 'test', 'deploy', 'done', 'cancelled'],
  done: ['cancelled'],
  dev: ['test', 'cancelled'],
  test: ['deploy', 'cancelled'],
  deploy: ['done', 'cancelled'],
  cancelled: [],
};

/** REQ-2026-1740：活状态标签八键（online 退役）；statusCounts 计数键随本键集自动八键。
 *  与前端 data.js REQ_STATUS 活键逐字镜像。 */
export const STATUS_LABEL: Record<string, string> = {
  review: '待评审', sent: '已发送', designing: '设计中', done: '已完成',
  dev: '开发中', test: '测试中', deploy: '部署中', cancelled: '已取消',
};

/** REQ-2026-1740：legacy 状态兜底标签（非活状态；与前端 data.js LEGACY_REQ_STATUS 逐字镜像）。
 *  stray 'online' 经此优雅渲染为「已上线」；活状态集合/枚举/计数键不含 online。 */
export const LEGACY_STATUS_LABEL: Record<string, string> = { online: '已上线' };

/** REQ-2026-1740：标签查询单一入口——活键 → legacy → raw key 回落（与前端 reqStatusMeta 同口径）。 */
export function statusLabelOf(status: string): string {
  return STATUS_LABEL[status] || LEGACY_STATUS_LABEL[status] || status;
}

/** REQ-2026-1527：在途需求状态集（产品定义：待评审+已发送+设计中+开发中+测试中+部署中）。
 *  与前端 data.js INFLIGHT_STATUSES 逐字镜像；统计/筛选唯一口径，消费点禁止另写字面量。
 *  REQ-2026-1723 阶段二（B2）：常量本体下沉 domain/requirement-status（断 domain→services 反向边），
 *  本处 re-export 保持既有导出面与全部消费点零改动。 */
export { INFLIGHT_STATUSES } from '../domain/requirement-status';
/** REQ-2026-1527：进行中状态集（仅开发中+测试中+部署中）；与前端 data.js ACTIVE_STATUSES 镜像。 */
export const ACTIVE_STATUSES = ['dev', 'test', 'deploy'];

/* ---------------- REQ-2026-1501：可编辑性唯一口径（前后端镜像，设计 §1.1/§2.2） ---------------- */

/** REQ-2026-1501：活跃队列条目状态集（在队 = pending/sent/failed，与前端 data.js ACTIVE_QUEUE_STATUSES 同口径） */
export const ACTIVE_QUEUE_STATUSES = ['pending', 'sent', 'failed'];
/** 状态锁分类（与前端 reqEditLock 逐字镜像；运行中五态同 syncRequirementStage 进行中集合） */
const EDIT_LOCK_RUNNING = ['sent', 'designing', 'dev', 'test', 'deploy'];
const EDIT_LOCK_FINISHED = ['done']; // REQ-2026-1740：online 并入 done（迁移后无 online 行）
/** REQ-2026-1501：编辑事件中文字段名（与创建/编辑弹窗 field label 逐字一致，设计 §2.3 定稿） */
const EDIT_FIELD_LABEL: Record<string, string> = {
  title: '标题', description: '需求描述', acceptance: '开发环境描述与验收标准',
  priority: '优先级', owner: '负责人', designSystemVersionId: '设计规范',
  visualScenes: '验收场景', // REQ-2026-1515：视觉验收场景（保存即快照）
  executionMode: '执行模式', // REQ-2026-1569：执行模式切换（§2.11 窗口内 PATCH）
};

/** REQ-2026-1501：需求可编辑性唯一口径（前后端镜像，设计 §1.1/§2.2）。
 *  返回中文锁定原因（= PATCH 422 detail，用户可见），null = 可编辑。
 *  判定顺序：本地需求 → 状态白名单（仅 review）→ 无活跃队列条目；
 *  多锁叠加报状态锁（状态是更根本的锁，在队文案引导的「退出队列」只对 review 需求有意义）。
 *  1500 在队门禁文案逐字保留；状态锁/本地性锁为本需求新增。 */
export function requirementEditLock(
  row: Pick<ReqRow, 'source' | 'status'>, queueStatus: string | null,
): string | null {
  if (row.source !== 'local') return '外部需求不支持修改';
  const label = statusLabelOf(row.status); // REQ-2026-1740：legacy 兜底（stray online 仍「已上线」）
  if (EDIT_LOCK_RUNNING.includes(row.status)) return `需求当前为「${label}」，运行中的需求不能修改`;
  if (EDIT_LOCK_FINISHED.includes(row.status)) return `需求当前为「${label}」，已完成的需求不能修改`;
  if (row.status === 'cancelled') return `需求当前为「${label}」，已取消的需求不能修改`;
  if (queueStatus && ACTIVE_QUEUE_STATUSES.includes(queueStatus)) return '需求在队列中，退出队列后才能修改';
  return null;
}

function toDto(r: ReqRow): RequirementDto {
  return {
    id: Number(r.id),
    code: r.code,
    projectId: Number(r.project_id),
    projectName: r.project_name || '',
    title: r.title,
    description: r.description,
    acceptance: r.acceptance,
    idea: r.idea ?? '',
    priority: r.priority,
    status: r.status,
    owner: r.owner,
    // REQ-2026-1556（设计 §3.1）：展示名 trim 非空优先，否则回退原 owner（无匹配/空 display_name/纯空白）；
    // owner 原值键逐字不动，编辑预填/存储/门禁继续消费原值
    ownerDisplayName: (r.owner_display_name || '').trim() || r.owner,
    source: r.source,
    externalId: r.external_id,
    agentId: r.agent_id,
    agentInstance: r.agent_instance,
    teamTaskId: r.team_task_id,
    sentAt: r.sent_at ? new Date(r.sent_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    // REQ-2026-1569（B12，additive）：既有键名/值/顺序不变；旧客户端忽略新键
    executionMode: r.execution_mode === 'multi' ? 'multi' : 'single',
    awaitingConfirmSince: r.awaiting_confirm_since ? new Date(r.awaiting_confirm_since).toISOString() : null,
    awaitingConfirm: r.awaiting_confirm_since != null,
  };
}
// REQ-2026-1569：导出供 round-service 续轮/确认响应复用（仅加 export，函数体逐字不变）
export { toDto };

/* ---------------- REQ-2026-1721（A）：列表/看板正文投影瘦身（设计 §2.A.1/§2.A.2/§2.A.3） ---------------- */

/** 单字段剥离内嵌资源后保留上限（字符）；超出截断并追加省略号。正常行正文绝大多数 <2KB，几乎无截断；
 *  1712/1707 的 MB 级 base64 经剥离后仅剩占位+少量文本，稳定 KB 级。 */
export const LIST_BODY_MAX_CHARS = 2048;
const STRIP_IMG_PLACEHOLDER = '[内嵌图片]';
const STRIP_RES_PLACEHOLDER = '[内嵌资源]';
const TRUNCATE_SUFFIX = '…';

/** img 标签 src 为 data: URI（单/双引号，大小写不敏感）→ 整标签替换占位（richText 实际来源） */
const DATA_URI_IMG_RE = /<img\b[^>]*\bsrc\s*=\s*(?:"data:[^"]*"|'data:[^']*')[^>]*>/gi;
/** 兜底：残留裸 data:base64 资源子串（非 img 上下文）→ 占位（保证无 MB 级 base64 幸存） */
const DATA_URI_RES_RE = /data:[a-z]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

/** 单字段瘦身：先剥离内嵌 data: 资源（记 stripped），再超长截断（记 lengthCut）；
 *  slimmed = stripped || lengthCut。未剥离且未截断 → 值逐字不变（slimmed=false，正常行零回归）。 */
function slimBodyField(value: string): { text: string; slimmed: boolean } {
  let text = String(value ?? '');
  let stripped = false;
  text = text.replace(DATA_URI_IMG_RE, () => { stripped = true; return STRIP_IMG_PLACEHOLDER; });
  text = text.replace(DATA_URI_RES_RE, () => { stripped = true; return STRIP_RES_PLACEHOLDER; });
  let lengthCut = false;
  if (text.length > LIST_BODY_MAX_CHARS) {
    text = text.slice(0, LIST_BODY_MAX_CHARS) + TRUNCATE_SUFFIX;
    lengthCut = true;
  }
  return { text, slimmed: stripped || lengthCut };
}

/** 列表/看板 DTO 投影（设计 §2.A.1）：仅 description/acceptance 瘦身 + additive 标记，其余键逐字不动。
 *  落点 = listRequirements 两模式与 listRequirementsKanban 的 rows.map(toDto) 之后；
 *  toDto 函数体不变，getRequirementDetail/创建/编辑/下发等端点不调用本函数 → 详情全文零回退。 */
export function projectListBody(dto: RequirementDto): RequirementDto {
  const d = slimBodyField(dto.description);
  const a = slimBodyField(dto.acceptance);
  return { ...dto, description: d.text, acceptance: a.text, descriptionSlimmed: d.slimmed, acceptanceSlimmed: a.slimmed };
}

function toEventDto(r: EventRow): RequirementEventDto {
  return {
    id: Number(r.id),
    eventType: r.event_type,
    status: r.status,
    message: r.message,
    payload: r.payload,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** 需求编号：REQ-<年>-<序号>，序号来自数据库序列（不复用前端「151+条数」算法） */
async function nextCode(): Promise<string> {
  const row = await queryOne<{ n: string }>("SELECT nextval('requirement_code_seq') AS n");
  return `REQ-${new Date().getUTCFullYear()}-${row!.n}`;
}

async function addEvent(
  requirementId: number, eventType: string, status: string | null,
  message: string, payload: Record<string, unknown> = {},
): Promise<void> {
  await exec(
    'INSERT INTO requirement_event (requirement_id, event_type, status, message, payload) VALUES ($1,$2,$3,$4,$5::jsonb)',
    [requirementId, eventType, status, message, JSON.stringify(payload)]);
}

/** REQ-2026-1556（设计 §3.2）：负责人展示名 LEFT JOIN 共享子句——LOWER(TRIM(r.owner)) = LOWER(au.username)。
 *  零行倍增论证：uniq_user_username 唯一索引在 LOWER(username)（init.sql），且 USERNAME_SCHEMA regex
 *  禁空白 → LOWER(TRIM(username)) ≡ LOWER(username)，每行 requirement 至多拼接 1 行 app_user；
 *  LEFT JOIN 无匹配保留原行（au 列 NULL → toDto 回退原 owner）。过滤 COUNT 复用同一子句（方案 A，设计 §3.3），
 *  保住主查询/COUNT whereSql 逐字同式；GROUP BY 状态计数不含 status/q（REQ-2026-1587 起 team 存在时随团队口径），无需 JOIN。 */
const JOIN_REQ_OWNER = ' LEFT JOIN app_user au ON LOWER(TRIM(r.owner)) = LOWER(au.username)';
const SELECT_REQ = 'SELECT r.*, p.name AS project_name, au.display_name AS owner_display_name' +
  ' FROM requirement r JOIN project p ON p.id = r.project_id' + JOIN_REQ_OWNER;

/** 按数字 id 或需求编号查需求（导出供 team-task 路由做 404 判定） */
export async function findRequirement(idOrCode: string): Promise<ReqRow | undefined> {
  if (/^\d+$/.test(idOrCode)) {
    return await queryOne<ReqRow>(SELECT_REQ + ' WHERE r.id = $1', [Number(idOrCode)]);
  }
  return await queryOne<ReqRow>(SELECT_REQ + ' WHERE r.code = $1', [idOrCode]);
}

async function requireRequirement(idOrCode: string): Promise<ReqRow> {
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  return row;
}

/* ---------------- 创建 / 查询 / 更新 ---------------- */

export async function createRequirement(projectId: number, input: {
  title: string; description?: string; acceptance?: string; priority?: string;
  owner?: string; agentId?: string; idea?: string;
  /** REQ-2026-1512：可选设计资料暂存集 id（创建弹窗上传后绑定；缺省 = 无资料，路径与现状逐字节一致） */
  assetSetId?: number;
  /** REQ-2026-1513：可选设计规范版本 id（显式选择；缺省/null = 不使用，路径与现状一致）。
   *  保存即锁定版本 ID + 摘要快照；后端永不自行代入默认版本（默认漂移提示由前端负责，设计 D8） */
  designSystemVersionId?: number | null;
  /** REQ-2026-1515：可选验收场景（缺省/空数组 = 无视觉验收；非空 = 保存即冻结 plan v1，设计 §4/§8.2） */
  visualScenes?: VisualSceneInput[];
  /** REQ-2026-1721（B，additive，设计 §3.4）：可选正文图片 id 清单（创建弹窗粘贴上传后收集）；
   *  缺省 = 无正文图，路径与现状一致。绑定以正文实际提取的引用为权威（extractBodyImageIds），本清单并入取并集。 */
  bodyImageIds?: number[];
  // REQ-2026-1603（契约①）：executionMode 入参退役——新需求恒写 'single'（旧客户端传键被 zod 剥离静默忽略）
}, user?: UserDto, actor?: AuditActor): Promise<RequirementDto> {
  const project = await queryOne<{ id: number }>('SELECT id FROM project WHERE id = $1', [projectId]);
  if (!project) throw new AdapterError(`项目 ${projectId} 不存在`);
  // REQ-2026-1721（B，设计 §2.B.6）：残留内联 data: URI 尺寸上限（创建无存量 → 全部计入；中文 422）。
  // Webhook 入库经 upsertExternalRequirement 不经本函数 → 全文保真豁免。
  assertInlineBodyLimit(input.description ?? '');
  assertInlineBodyLimit(input.acceptance ?? '');
  if (input.assetSetId !== undefined && !user) throw new AdapterError('绑定设计资料需要登录用户上下文');
  if (input.designSystemVersionId != null && !user) throw new AdapterError('锁定设计规范需要登录用户上下文');
  // REQ-2026-1513：锁定预校验（INSERT 前）：版本归属项目（跨项目 404）+ 规范 active（新选择须启用，设计 S2）
  const dsMeta = input.designSystemVersionId != null
    ? await resolveLockMeta(projectId, input.designSystemVersionId)
    : null;
  if (dsMeta && dsMeta.systemState !== 'active') {
    throw new AdapterError('设计规范已停用，不能用于新需求（可选择其他启用中的规范或不使用）');
  }
  const dsSnapshot = dsMeta ? buildLockSnapshot(dsMeta, user!.username) : null;

  const code = await nextCode();
  // REQ-2026-1512：创建 + 资料集绑定 + 清单 v1 固定同事务原子（设计 §5.4）；
  // 绑定预校验失败整体回滚——需求不创建、set 保持 draft（取消创建不留有效关联）
  // REQ-2026-1513：规范锁定两列随 INSERT 原子写入（无规范 NULL，与现状同路径）
  const bound = await withTx(async tx => {
    const row = await tx.queryOne<ReqRow>(
      'INSERT INTO requirement (code, project_id, title, description, acceptance, priority, owner, agent_id, idea, ' +
      'design_system_version_id, design_system_snapshot, execution_mode) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12) RETURNING *',
      [code, projectId, input.title, input.description ?? '', input.acceptance ?? '',
        input.priority ?? 'P2', input.owner ?? '', input.agentId ?? null, input.idea ?? '',
        dsMeta ? dsMeta.versionId : null, dsSnapshot ? JSON.stringify(dsSnapshot) : null,
        // REQ-2026-1603（契约①）：执行模式统一默认值——恒写 'single'（与列 DEFAULT 同值，双保险；
        // 字段保留做历史兼容，存量 multi 行不迁移）
        'single']);
    // REQ-2026-1721（B，设计 §2.B.4）：正文图片绑定与创建同事务原子——以正文实际提取引用为权威，
    // 并入前端收集清单（取并集去重）；只绑本项目未绑定行（幂等），绑定预校验失败整体回滚（需求不创建）。
    const bodyImgIds = [...new Set([
      ...(input.bodyImageIds ?? []),
      ...extractBodyImageIds(input.description ?? '', projectId),
      ...extractBodyImageIds(input.acceptance ?? '', projectId),
    ])];
    await bindBodyImages(tx, Number(row!.id), projectId, bodyImgIds);
    if (input.assetSetId === undefined) {
      // REQ-2026-1515：无资料集也可配置无基准场景（缺基准只留证不可判过）；带基准缺集由 freeze 400 拒绝
      const plan = input.visualScenes && input.visualScenes.length > 0
        ? await freezeVisualPlan(tx, {
          requirementId: Number(row!.id), projectId, scenes: input.visualScenes, username: user?.username ?? '',
        })
        : null;
      return { row: row!, pin: null, plan };
    }
    const pin = await bindSetAndPinFirstManifest(tx, input.assetSetId, Number(row!.id), projectId, user!);
    // REQ-2026-1515：场景快照与资料绑定/清单固定同事务原子（保存即快照，设计 §4.1/§8.2）
    const plan = input.visualScenes && input.visualScenes.length > 0
      ? await freezeVisualPlan(tx, {
        requirementId: Number(row!.id), projectId, scenes: input.visualScenes, username: user?.username ?? '',
      })
      : null;
    return { row: row!, pin, plan };
  });
  // REQ-2026-1764（设计 D4.10）：created 事件 payload additive 补 operator——
  // 会话用户优先；系统调用方（热点拆分）经第 4 参 actor 传 {kind:'system'}；缺省 system
  await addEvent(bound.row.id, 'created', 'review', `创建需求 ${code}`,
    { source: 'local', operator: operatorPayload(user ? { kind: 'user', id: user.id, username: user.username } : (actor ?? { kind: 'system', reason: 'create' })) });
  if (dsMeta) {
    await addEvent(bound.row.id, 'design_system_locked', 'review',
      `设计规范已锁定为 ${dsMeta.systemName} ${dsMeta.versionLabel}（版本 ID：${dsMeta.versionId}）`,
      { versionId: dsMeta.versionId, versionLabel: dsMeta.versionLabel, zipSha256: dsMeta.zipSha256, fileCount: dsMeta.fileCount });
  }
  if (bound.pin) {
    await addEvent(bound.row.id, 'assets_bound', 'review',
      `设计资料已绑定并固定清单 v1（${bound.pin.count} 份，合计 ${bound.pin.totalBytes} 字节）`,
      { setId: input.assetSetId, manifestId: bound.pin.manifestId, count: bound.pin.count, totalBytes: bound.pin.totalBytes });
  }
  // REQ-2026-1515：场景快照保存事件（设计 §8.2；payload 零凭证零字节）
  if (bound.plan) {
    await addEvent(bound.row.id, 'visual_plan_saved', 'review',
      `验收场景已保存为快照 v${bound.plan.version}（${bound.plan.scene_count} 个场景）`,
      { planId: Number(bound.plan.id), version: Number(bound.plan.version), sceneCount: Number(bound.plan.scene_count) });
  }
  const full = await findRequirement(String(bound.row.id));
  return toDto(full!);
}

/** REQ-2026-1036（设计 §2.2/§2.3）列表结果：兼容模式 {items,total}；
 *  分页模式追加 page/pageSize/statusCounts（全状态真实计数含 cancelled；REQ-2026-1587：team 存在=团队口径，缺省=项目维度） */
export type RequirementListResult =
  | { items: RequirementDto[]; total: number }
  | { items: RequirementDto[]; total: number; page: number; pageSize: number; statusCounts: Record<string, number> };

/* ---------------- REQ-2026-1447：列表任务/复盘徽标服务端批量聚合（设计 §1.1/§1.2，零 DDL） ---------------- */

/** 观测视图（REQ-2026-1473 决策⑧）：status + 阻塞摘要 + 阻塞边沿时间(ms)，只读并入 GET /team-task DTO */
export interface TeamTaskObservationView {
  status: string;
  blockedReason: string | null;
  blockedAt: number | null;
}

/** REQ-2026-1447：团队任务观测读取器——由 queue-observation 模块加载时注册，
 *  避免反向 import 观测缓存本体形成循环依赖；未注册（极端导入顺序）返回 null → sent 条目回落 running。
 *  实现注意：本服务与 queue-service 存在既有双向 import（enqueueRequirement ↔ 本模块函数），
 *  requirement-service 先初始化时注册调用发生在其模块体执行之前——let/const 会触发 TDZ ReferenceError，
 *  故用 var（提升为 undefined、无初始化器不覆盖已注册值）承载读取器，任意导入顺序均安全。
 *  REQ-2026-1473：返回类型由 status 字符串扩展为完整观测视图（徽标消费点取 .status，行为不变）。 */
var teamTaskObservationReader: ((taskId: string) => TeamTaskObservationView | null) | undefined;
export function registerTeamTaskObservationReader(fn: (taskId: string) => TeamTaskObservationView | null): void {
  teamTaskObservationReader = fn;
}
export function readTeamTaskObservation(taskId: string): TeamTaskObservationView | null {
  return teamTaskObservationReader ? teamTaskObservationReader(taskId) : null;
}

/** REQ-2026-1779：停滞诊断事实视图（queue-observation 后台唯一通道产出；requirement-team-service
 *  状态路径只读消费，零 Matrix 依赖）。注册表置于本模块——与观测/执行人读取器同款先例：
 *  var 承载防导入顺序 TDZ，queue-observation 顶层注册仅依赖本模块（避免对 requirement-team-service
 *  的顶层函数调用在 CJS 循环导入顺序下命中未初始化导出）。 */
export interface StallDiagnosisFactView {
  /** 诊断观测完成时刻（ms；房间缓存命中时为缓存采集时刻） */
  observedAt: number;
  roomId: string;
  /** 房间读取成功且取得活跃度（空 map 亦成功）；false = 未读取（无候选）或读取失败 */
  ok: boolean;
  readAttempted: boolean;
  activity: Record<string, number> | null;
}
var stallDiagnosisReader: ((taskId: string) => StallDiagnosisFactView | null) | undefined;
export function registerStallDiagnosisReader(fn: (taskId: string) => StallDiagnosisFactView | null): void {
  stallDiagnosisReader = fn;
}
export function readStallDiagnosisFact(taskId: string): StallDiagnosisFactView | null {
  return stallDiagnosisReader ? stallDiagnosisReader(taskId) : null;
}

/** REQ-2026-1527：团队任务当前执行人观测视图（G1/G3 只读消费；observedAt 不外泄，消费点无需）。
 *  agentId=子任务指派 userId 的 @agent-<id> localpart（非 agent- 前缀为空串）；
 *  displayName=assignedTo.displayName 原样；subTaskStatus=该子任务 AC 原始状态。 */
export interface TeamTaskExecutorView {
  agentId: string;
  displayName: string;
  subTaskStatus: string;
}

/** REQ-2026-1527：团队任务当前执行人读取器——由 queue-observation 模块加载时注册
 *  （逐字仿 REQ-2026-1447 观测读取器先例：var 承载、任意导入顺序安全，规避循环依赖）。
 *  缓存本体寄生既有 30s 队列轮询（monitorHead）与启动 rebuild 回填，零新增上游调用、零 DDL；
 *  本服务（G3）与 agent-team-service（G1）只读消费。未注册/缓存缺失（重启窗口/上游无执行信息）
 *  返回 null → 消费点如实显示「待确认」，禁止从需求阶段/历史事件/TL 身份反推执行人。 */
var teamTaskExecutorReader: ((taskId: string) => TeamTaskExecutorView | null) | undefined;
export function registerTeamTaskExecutorReader(fn: (taskId: string) => TeamTaskExecutorView | null): void {
  teamTaskExecutorReader = fn;
}
export function readTeamTaskExecutor(taskId: string): TeamTaskExecutorView | null {
  return teamTaskExecutorReader ? teamTaskExecutorReader(taskId) : null;
}

/** 单兵通道映射（设计 §1.2.2）：agent_task 三态与归一枚举一一对应；
 *  意外值保守回落 running（与团队未观测回落同口径；服务写入路径仅产生三态，理论不可达） */
const SOLO_TASK_BADGE: Record<string, ReqTaskBadgeStatus> = {
  running: 'running', success: 'success', error: 'error',
};

/** 复盘映射（设计 §1.2.4 / REQ-2026-1498 §3.1）：优先口径 agent_review 三态（running>success>error）；
 *  意外值保守回落 running（理论不可达） */
const REVIEW_BADGE: Record<string, ReqReviewBadgeStatus> = {
  running: 'running', success: 'success', error: 'error',
};

/** REQ-2026-1548：名称归一（设计 §3.4）：null/空串/纯空白 → null；非空原样返回
 *  （不 trim 改写、不截断、不造数；DTO 与前端永不出现空串名称） */
const normName = (v: string | null | undefined): string | null => (v && v.trim() ? v : null);

/**
 * REQ-2026-1447：对当前页 items 批量聚合 taskStatus/taskStatusRaw/reviewStatus（设计 §1.1）；
 * REQ-2026-1498：reviewStatus 改优先口径（running>success>error）并增 reviewId（选中复盘 id）。
 * 恒定三条批量 SQL（=ANY，当前页 id 集合）并行 + 内存观测读取，零逐行查询、零远程 getTeamTask、零写入；
 * 空页短路（0 条聚合 SQL）。通道仲裁「最近下发 wins」（设计 §1.2.1）：
 * 比较最新 agent_task.created_at 与队列 sent_at ?? enqueued_at，新者胜，相等取团队通道。
 * 聚合查询失败直接上抛走全局 500（不静默降级，避免误导性徽标）。
 */
async function attachListBadges(projectId: number, items: RequirementDto[]): Promise<void> {
  if (!items.length) return; // 空页短路：聚合 SQL 0 条
  const ids = items.map(i => i.id);
  const [tasks, reviews, queues] = await Promise.all([
    // A：每需求最新单兵任务（命中 idx_agent_task_req (requirement_id, id DESC)）
    query<{ requirement_id: string; status: string; created_at: string }>(
      'SELECT DISTINCT ON (requirement_id) requirement_id, status, created_at ' +
      'FROM agent_task WHERE requirement_id = ANY($1::bigint[]) ORDER BY requirement_id, id DESC',
      [ids]),
    // B：每需求「优先口径」复盘（REQ-2026-1498 设计 §3.1：running>success>error，同级取最新 id DESC；
    //    agent_review 小表，零 DDL 不加索引，设计 §4 取舍 3 延续）
    query<{ requirement_id: string; id: string; status: string }>(
      'SELECT DISTINCT ON (requirement_id) requirement_id, id, status ' +
      'FROM agent_review WHERE requirement_id = ANY($1::bigint[]) ' +
      "ORDER BY requirement_id, CASE status WHEN 'running' THEN 0 WHEN 'success' THEN 1 ELSE 2 END, id DESC",
      [ids]),
    // C：当前页需求的队列行（uniq_rq_req (project_id, requirement_id) 保证每需求至多一行）
    // REQ-2026-1548：增选 team_name（入队即落，REQ-2026-1545），供 queueTeamName 原样透传（设计 §2.2 B3）
    // REQ-2026-1563（D3，设计 §1.3.1/§2.2）：增选 workspace_id（1558 绑定快照）+ LEFT JOIN LATERAL
    // 精确匹配团队行 ws（WHERE team_id 等值，无首团队回落；team_id NULL/团队已删 → 零行 matched_ws NULL；
    // 跨实例同 team_id 多行 ORDER BY id LIMIT 1 取导入序首行，与 1545 byTeamId 口径一致）；
    // LATERAL LIMIT 1 不倍增行，仍为恒定一条批量 SQL
    // REQ-2026-1570（②，设计 §1.2/§2.2）：增选 q.ac_instance（1558 绑定快照）+ 独立聚合 LATERAL ti
    // （CASE WHEN COUNT(*)=1 THEN MIN(instance) END：唯一命中才取值，歧义多命中/零命中 → NULL 不猜不造数）；
    // 既有 matched_ws LATERAL 文本与行为逐字节不动，两链独立；无 GROUP BY 聚合恒返回一行不倍增行，
    // 仍为恒定一条批量 SQL（看板「恒定 7 条 SQL」口径不变）
    // REQ-2026-1782（设计 §2.4，additive）：增选流程运行态三列 + LEFT JOIN 定义/实例（与详情
    // getRequirementDetail 队列查询逐字同式：节点名 CASE 结束节点显「结束」否则节点名）；
    // wd/wi 均主键等值连接至多拼接一行不倍增行，既有 t/ti LATERAL 逐字节不动，仍为恒定一条批量 SQL
    query<{ requirement_id: string; status: string; team_task_id: string | null; team_name: string | null; sent_at: string | null; enqueued_at: string; workspace_id: string | null; matched_ws: string | null; ac_instance: string | null; matched_instance: string | null; workflow_status: string | null; workflow_current_node_name: string | null; workflow_waiting_decision: boolean | null }>(
      'SELECT q.requirement_id, q.status, q.team_task_id, q.team_name, q.sent_at, q.enqueued_at, ' +
      'q.workspace_id, t.workspace_id AS matched_ws, q.ac_instance, ti.matched_instance, ' +
      'wi.status AS workflow_status, ' +
      "CASE WHEN wi.graph_snapshot->'nodes'->wi.current_node_id->>'type' = 'end' THEN '结束' " +
      "ELSE wi.graph_snapshot->'nodes'->wi.current_node_id->>'name' END AS workflow_current_node_name, " +
      "(wi.status = 'waiting_human') AS workflow_waiting_decision " +
      'FROM requirement_queue q ' +
      'LEFT JOIN LATERAL ( ' +
      'SELECT workspace_id FROM project_agent_team ' +
      'WHERE project_id = q.project_id AND team_id = q.team_id ' +
      'ORDER BY id LIMIT 1 ' +
      ') t ON true ' +
      'LEFT JOIN LATERAL ( ' +
      'SELECT CASE WHEN COUNT(*) = 1 THEN MIN(instance) END AS matched_instance ' +
      'FROM project_agent_team ' +
      'WHERE project_id = q.project_id AND team_id = q.team_id ' +
      ') ti ON true ' +
      'LEFT JOIN workflow_definition wd ON wd.id = q.workflow_definition_id ' +
      'LEFT JOIN workflow_instance wi ON wi.id = q.workflow_instance_id ' +
      'WHERE q.project_id = $1 AND q.requirement_id = ANY($2::bigint[])',
      [projectId, ids]),
  ]);
  const taskByReq = new Map(tasks.map(t => [Number(t.requirement_id), t]));
  const reviewByReq = new Map(reviews.map(v => [Number(v.requirement_id), v]));
  const queueByReq = new Map(queues.map(q => [Number(q.requirement_id), q]));

  // REQ-2026-1737（R4 契约 1）：徽标聚合前预取共享观测事实（on 模式冷 Pod 不再缺失；off no-op）。
  // 函数级运行期引用防模块环（queue-observation ↔ 本模块既有双向 import 先例）；批量 ANY 命中零 N+1。
  if (config.crossPodGuards) {
    const obsTaskIds = queues.filter(q => q.status === 'sent' && q.team_task_id).map(q => String(q.team_task_id));
    if (obsTaskIds.length) {
      const { hydrateObservationCaches } = require('./queue-observation') as typeof import('./queue-observation');
      await hydrateObservationCaches(obsTaskIds).catch(() => undefined);
    }
  }

  for (const item of items) {
    const t = taskByReq.get(item.id);
    // REQ-2026-1468：cancelled 队列行视同无队列行（历史态，需求已回退 review 可重新下发）→ 回落单兵通道/none
    const qRaw = queueByReq.get(item.id);
    const q = qRaw?.status === 'cancelled' ? undefined : qRaw;
    let taskStatus: ReqTaskBadgeStatus = 'none';
    let taskStatusRaw: string | null = null;
    if (t || q) {
      // 通道仲裁：T、Q 均有 → 最近下发 wins（相等取团队）；仅一方 → 该通道
      const teamWins = t && q
        ? new Date(q.sent_at ?? q.enqueued_at).getTime() >= new Date(t.created_at).getTime()
        : !!q;
      if (!teamWins && t) {
        // 单兵通道（设计 §1.2.2）：raw 恒为 null
        taskStatus = SOLO_TASK_BADGE[t.status] ?? 'running';
      } else if (q) {
        // 团队通道（设计 §1.2.3）：队列状态承载终态，sent 细粒度读内存观测缓存
        if (q.status === 'pending') {
          taskStatus = 'queued';
        } else if (q.status === 'completed') {
          taskStatus = 'success'; // 终态已清观测键
        } else if (q.status === 'failed') {
          taskStatus = 'error'; // 团队 failed、监控失败、自动验收失败均收敛为队列 failed（cancelled 已在取值处归一为无队列行）
        } else if (q.status === 'round_done') {
          // REQ-2026-1569（B13，additive）：多轮本轮完成·待确认（仅 multi 产生；既有五态映射逐字不变）
          taskStatus = 'round_done';
        } else if (q.status === 'sent') {
          const obs = q.team_task_id ? (readTeamTaskObservation(q.team_task_id)?.status ?? null) : null;
          if (obs === 'blocked') {
            taskStatus = 'blocked'; taskStatusRaw = 'blocked';
          } else if (obs === 'paused') {
            taskStatus = 'paused'; taskStatusRaw = 'paused';
          } else if (obs === 'pending' || obs === 'running' || obs === 'pending_review') {
            taskStatus = 'running'; taskStatusRaw = obs;
          } else {
            // 无观测（未观测/重启窗口/监控异常保留）或意外终态值（理论不可能）→ 保守回落执行中
            taskStatus = 'running';
          }
        } else {
          taskStatus = 'running'; // 防御：未知队列状态（状态机五态，cancelled 已归一为无队列行，理论不可达）
        }
      }
    }
    const v = reviewByReq.get(item.id);
    item.taskStatus = taskStatus;
    item.taskStatusRaw = taskStatusRaw;
    item.reviewStatus = v ? (REVIEW_BADGE[v.status] ?? 'running') : 'none';
    // REQ-2026-1498：徽标点击直开该报告（BIGINT string → Number，与 toDto 先例一致）
    item.reviewId = v ? Number(v.id) : null;
    // REQ-2026-1501：列表透传队列 raw status（含 cancelled 原样；不能用徽标归一后的 q——
    // cancelled 在徽标口径视同无队列行，但可编辑性口径需要区分「cancelled 历史行」与「无行」，
    // 两者虽均可编辑，DTO 语义须与详情端点一致：raw status | null，设计 §1.7/§2.4）
    item.queueStatus = (qRaw?.status as RequirementDto['queueStatus']) ?? null;
    // REQ-2026-1548：队列行 team_name 原样透传（用 qRaw 含 cancelled，与 queueStatus 同处同口径；
    // 空串归一 null；独立于 winner 仲裁；设计 §2.2 B3/§3.1）
    item.queueTeamName = normName(qRaw?.team_name);
    // REQ-2026-1563（D3）：队列行工作空间（与 queueTeamName 同处、同用 qRaw 含 cancelled）——
    // 绑定快照 ?? team_id 精确命中团队行 ws ?? null（normName 归一，DTO 永不出现空串 ws；设计 §1.3.1）
    item.queueWorkspaceId = normName(qRaw?.workspace_id) ?? normName(qRaw?.matched_ws) ?? null;
    // REQ-2026-1570（①②）：队列行 AC 实例（与 queueWorkspaceId 同处、同用 qRaw 含 cancelled）——
    // 绑定快照 ?? team_id 唯一命中团队行 instance ?? null（歧义多命中 → null 不猜，对齐 1558 D6/1563 纪律；
    // normName 归一，DTO 永不出现空串实例名；设计 §1.2）
    item.queueAcInstance = normName(qRaw?.ac_instance) ?? normName(qRaw?.matched_instance) ?? null;
    // REQ-2026-1782（设计 §2.4，additive）：流程运行态三键——与详情端点同口径（同用 qRaw 含 cancelled，
    // 与 queueStatus/queueTeamName 同处；节点名 CASE 与详情逐字同式）；普通需求/无队列行恒 null/null/false，
    // 旧前端忽略零回退；列表与看板（复用本函数）自动同口径，不另改 listRequirementsKanban
    item.workflowStatus = qRaw?.workflow_status ?? null;
    item.currentNodeName = qRaw?.workflow_current_node_name ?? null;
    item.waitingDecision = qRaw?.workflow_waiting_decision === true;
  }
  // REQ-2026-1508：最近一次执行 taskId 聚合（列表两模式经本函数天然覆盖；设计 §1.6）
  await attachLastExecution(items);
}

/** REQ-2026-1508：最近一次执行 taskId 批量聚合（设计 §1.6，恒定一条批量 SQL，空页短路）。
 *  每需求每通道取历史末条（sent_at DESC NULLS LAST, id DESC）；仲裁复用 attachListBadges
 *  「最近下发 wins、相等取团队」口径（:332-334 同式）：
 *  团队候选 = 活跃 teamTaskId 优先（主路径与现状逐字节一致，兼作挂钩 best-effort 失败的展示兜底），
 *  否则历史 team 末条；单兵候选 = 历史 solo 末条。均有 → sentAt 新者胜（NULL 视 0），相等取团队。
 *  产出展示就绪字符串：团队 = 完整 taskId 原样；单兵 = '#'+agent_task.id；无执行历史 → 双 null。
 *  与徽标仲裁的差异仅在数据源：徽标读活跃队列行/agent_task（cancelled 视同无行），展示读历史
 *  （cancelled 执行也是历史，必须可见）；两者互不影响（设计 §1.6）。
 *  REQ-2026-1509（设计 §2.4）：增选 usage 列，winning 行同源产出 lastExecUsage（与 lastExecTaskId
 *  同一 winner，杜绝「编号与用量各取一行」口径漂移）；仲裁逻辑逐字不变。
 *  REQ-2026-1548（设计 §2.2 B1/B2）：增选 team_name，同源 winner 产出 lastExecTeamName
 *  （team winner：winning 历史行 team_name → 队列行 team_name 兜底 → null）；solo winner 经
 *  task_id（agent_task.id 字符串）恒定一条批量 SQL 二查 agent_task.agent_name 产出 lastExecAgentName
 *  （空串归一 null）；DISTINCT ON 与仲裁逻辑逐字不变，仅追加新键赋值。 */
async function attachLastExecution(items: RequirementDto[]): Promise<void> {
  if (!items.length) return;
  const ids = items.map(i => i.id);
  // REQ-2026-1563（D3，设计 §1.3.3/§2.2）：增选 workspace_id（1558 绑定列），同源 winner 产出
  // lastExecWorkspaceId（镜像 lastExecTeamName 兜底链）；DISTINCT ON / ORDER BY / 仲裁逻辑逐字不变
  // REQ-2026-1570（③，设计 §1.3/§2.2）：增选 ac_instance（置于 workspace_id 之后），同源 winner 产出
  // lastExecAcInstance（镜像 lastExecWorkspaceId 兜底链）；DISTINCT ON / ORDER BY / 仲裁逻辑逐字不变
  const rows = await query<{ requirement_id: string; channel: string; task_id: string; team_name: string | null; workspace_id: string | null; ac_instance: string | null; sent_at: string | null; usage: unknown }>(
    'SELECT DISTINCT ON (requirement_id, channel) requirement_id, channel, task_id, team_name, workspace_id, ac_instance, sent_at, usage ' +
    'FROM requirement_execution WHERE requirement_id = ANY($1::bigint[]) ' +
    'ORDER BY requirement_id, channel, sent_at DESC NULLS LAST, id DESC',
    [ids]);
  // REQ-2026-1509：usage 防御归一（DB JSONB 为自有写入可信，非数组脏数据兜底 null）
  const normUsage = (v: unknown): ExecUsageItem[] | null => (Array.isArray(v) ? v as ExecUsageItem[] : null);
  // REQ-2026-1570（③）：latestTeam map 值增 ac_instance: normName(r.ac_instance)（同源 winner 快照）；
  // latestSolo 不增（solo winner 恒 null，与 lastExecWorkspaceId 同纪律）
  const latestTeam = new Map<number, { task_id: string; team_name: string | null; workspace_id: string | null; ac_instance: string | null; sent_at: string | null; usage: ExecUsageItem[] | null }>();
  const latestSolo = new Map<number, { task_id: string; team_name: string | null; workspace_id: string | null; sent_at: string | null; usage: ExecUsageItem[] | null }>();
  for (const r of rows) {
    if (r.channel === 'team') {
      latestTeam.set(Number(r.requirement_id),
        { task_id: r.task_id, team_name: normName(r.team_name), workspace_id: normName(r.workspace_id), ac_instance: normName(r.ac_instance), sent_at: r.sent_at, usage: normUsage(r.usage) });
    } else {
      latestSolo.set(Number(r.requirement_id),
        { task_id: r.task_id, team_name: normName(r.team_name), workspace_id: normName(r.workspace_id), sent_at: r.sent_at, usage: normUsage(r.usage) });
    }
  }
  const ts = (v: string | null | undefined): number => new Date(v ?? 0).getTime();
  // REQ-2026-1548：solo winning 行收集（循环后批量二查执行人名，零逐行查询；设计 §2.2 B2）
  const soloWinners: Array<{ item: RequirementDto; taskId: string }> = [];
  for (const item of items) {
    const histTeam = latestTeam.get(item.id) ?? null;
    const team = item.teamTaskId
      ? { task_id: item.teamTaskId, sent_at: item.sentAt,
          // REQ-2026-1509：活跃 taskId 候选的 usage 取与之匹配的历史行；不一致（挂钩 best-effort
          // 失败窗口）回落 null（设计 §1.10 取舍 2；一期团队 usage 恒 NULL，无可观察差异）
          usage: histTeam && histTeam.task_id === item.teamTaskId ? histTeam.usage : null }
      : histTeam;
    const solo = latestSolo.get(item.id) ?? null;
    let winner: { task_id: string; sent_at: string | null; usage: ExecUsageItem[] | null } | null = null;
    let channel: 'team' | 'solo' | null = null;
    if (team && solo) {
      if (ts(team.sent_at) >= ts(solo.sent_at)) { winner = team; channel = 'team'; }
      else { winner = solo; channel = 'solo'; }
    } else if (team) { winner = team; channel = 'team'; }
    else if (solo) { winner = solo; channel = 'solo'; }
    item.lastExecTaskId = winner ? (channel === 'solo' ? '#' + winner.task_id : winner.task_id) : null;
    item.lastExecChannel = channel;
    // REQ-2026-1509：最近一次执行用量（与 lastExecTaskId 同源 winning 行；无执行历史 → null）
    item.lastExecUsage = winner ? winner.usage : null;
    // REQ-2026-1548：执行团队名（与 lastExecTaskId 同源 winner；设计 §2.2 B1/§3.1）：
    // 活跃 teamTaskId 候选取 task_id 匹配的历史行 team_name（与 usage 同构），不一致/无历史行 → null；
    // winning 行 team_name 空 → 兜底当前队列行 team_name（queueTeamName 先于本函数填充，顺序不变式）
    // → 再缺 null（前端显「团队（名称未知）」）；solo winner/无执行历史恒 null
    item.lastExecTeamName = channel === 'team'
      ? ((item.teamTaskId
          ? (histTeam && histTeam.task_id === item.teamTaskId ? histTeam.team_name : null)
          : (histTeam?.team_name ?? null)) ?? item.queueTeamName ?? null)
      : null;
    // REQ-2026-1563（D3）：执行工作空间（与 lastExecTeamName 同兜底链、同 winner，结构逐字镜像）：
    // winning 执行行 workspace_id（active teamTaskId 候选须 task_id 匹配历史行，不一致 → null）
    // ?? 队列行 queueWorkspaceId（先于本函数填充，顺序不变式）?? null；solo winner/无执行历史恒 null；
    // 存量无 ws 不猜同名、不回落首团队（同名不猜纪律，对齐 1558 D6；设计 §1.3.3/§1.3.4）
    item.lastExecWorkspaceId = channel === 'team'
      ? ((item.teamTaskId
          ? (histTeam && histTeam.task_id === item.teamTaskId ? histTeam.workspace_id : null)
          : (histTeam?.workspace_id ?? null)) ?? item.queueWorkspaceId ?? null)
      : null;
    // REQ-2026-1570（③）：执行 AC 实例（与 lastExecWorkspaceId 同兜底链、同 winner，结构逐字镜像）：
    // winning 执行行 ac_instance（active teamTaskId 候选须 task_id 匹配历史行，不一致 → null）
    // ?? 队列行 queueAcInstance（先于本函数填充，顺序不变式）?? null；solo winner/无执行历史恒 null；
    // 存量执行行无快照不猜同名、不回落首团队（同名不猜纪律，对齐 1558 D6/1563；设计 §1.3）
    item.lastExecAcInstance = channel === 'team'
      ? ((item.teamTaskId
          ? (histTeam && histTeam.task_id === item.teamTaskId ? histTeam.ac_instance : null)
          : (histTeam?.ac_instance ?? null)) ?? item.queueAcInstance ?? null)
      : null;
    // REQ-2026-1548：执行人名缺省 null（team winner/无执行历史恒 null）；solo winner 由下方批量二查覆写
    item.lastExecAgentName = null;
    if (channel === 'solo' && winner) soloWinners.push({ item, taskId: winner.task_id });
  }
  // REQ-2026-1548：solo winning 行批量二查 agent_task.agent_name（设计 §2.2 B2：恒定一条 SQL、空短路、
  // 命中主键；task_id 为 agent_task.id 字符串形式，/^\d+$/ 防御过滤避免脏数据参与 ::bigint 转换）
  const soloNumIds = soloWinners.map(w => w.taskId).filter(t => /^\d+$/.test(t)).map(Number);
  const agentNameById = new Map<number, string | null>();
  if (soloNumIds.length) {
    const agentRows = await query<{ id: string; agent_name: string }>(
      'SELECT id, agent_name FROM agent_task WHERE id = ANY($1::bigint[])', [soloNumIds]);
    for (const a of agentRows) agentNameById.set(Number(a.id), normName(a.agent_name));
  }
  for (const w of soloWinners) {
    // 非数字脏 task_id / agent_task 行缺失 → null（防御归一，不抛错、不造数；设计 §3.4）
    w.item.lastExecAgentName = /^\d+$/.test(w.taskId) ? (agentNameById.get(Number(w.taskId)) ?? null) : null;
  }
}

/** REQ-2026-1682（实施规格 §3.1.2/§3.1.4）：owner/stalled 谓词追加（行查询 whereSql 与 GROUP BY 计数共用；
 *  paramIndex = 当前 params 尾后一号，$N 动态编号延续；缺省零 push → SQL 与改前逐字节一致）。
 *  owner=me 必须有会话用户名（路由注入，服务层不读请求上下文）；缺失属编程错误，显式 422 拒绝，绝不静默放行。 */
function pushViewPredicates(where: string[], params: unknown[], opts: { owner?: 'me'; stalledDays?: number; username?: string }): void {
  if (opts.owner === 'me') {
    if (!opts.username) throw new AdapterError('owner=me 需要登录会话用户名');
    const p = buildOwnerPredicate(opts.username, params.length + 1);
    where.push(p.sql); params.push(...p.params);
    // 「待我处理」口径（规格 §1.2/§3.1.5，AC1）：owner 匹配 AND 未终态——六态常量复用（与 inflight 段同口径，
    // 正向 ANY 表达，禁止字面量）；终态二态（done/cancelled）一律排除（REQ-2026-1740：online 并入 done）
    params.push(INFLIGHT_STATUSES);
    where.push(`r.status = ANY($${params.length}::varchar[])`);
  }
  if (opts.stalledDays != null) {
    const p = buildStalledPredicate(opts.stalledDays, params.length + 1);
    where.push(p.sql); params.push(...p.params);
  }
}

export async function listRequirements(projectId: number, opts: {
  status?: string; q?: string; limit?: number; page?: number; pageSize?: number; team?: string;
  // REQ-2026-1682（实施规格 §3.1.2）：个人视图参数（additive；owner 唯一合法值 me，username 由路由从会话注入；
  // 三参数与 team 一样不参与兼容/分页模式判定，两模式均生效）
  owner?: 'me'; stalledDays?: number; sort?: string; username?: string;
}): Promise<RequirementListResult> {
  const where: string[] = ['r.project_id = $1'];
  const params: unknown[] = [projectId];
  // REQ-2026-1527（设计 §4.1）：status 保留聚合值 inflight/active → ANY 集合过滤（共享常量，
  // 大小写敏感精确匹配）；八态单值精确匹配与缺省/未知值宽松语义逐字保留（REQ-2026-1740）；兼容/分页两模式均生效
  if (opts.status === 'inflight') {
    params.push(INFLIGHT_STATUSES);
    where.push(`r.status = ANY($${params.length}::varchar[])`);
  } else if (opts.status === 'active') {
    params.push(ACTIVE_STATUSES);
    where.push(`r.status = ANY($${params.length}::varchar[])`);
  } else if (opts.status && STATUS_LABEL[opts.status]) {
    params.push(opts.status);
    where.push(`r.status = $${params.length}`);
  }
  const kw = (opts.q || '').trim();
  if (kw) {
    params.push('%' + kw + '%');
    // REQ-2026-1559（设计 §3.2）：任务标识归一词参数——只剥首个「#」（单兵展示 '#'+id，'#123'/'123' 双形皆命中）；
    // 剥空（kw='#'）回落原词 '%#%'：任务标识（团队 ULID/单兵数字文本）不含 '#'，任务两项恒不命中，防 '%%' 全匹配退化
    params.push('%' + (kw.replace(/^#/, '') || kw) + '%');
    // REQ-2026-1556（设计 §3.4）四元 + REQ-2026-1559（设计 §3.1）任务标识两项 = 六元谓词（列表与看板逐字同式）：
    // 原四元用原词参数（$n-1 组内复用）；任务两项用归一词参数（$n）——r.team_task_id 覆盖活跃团队任务，
    // EXISTS 覆盖 requirement_execution 全部执行历史（team/solo 两通道，含取消/重试各 attempt）；
    // au.display_name 空串对非空 kw 恒不命中，无误命中；姓名型自由文本 owner 仍走 r.owner ILIKE
    where.push(`(r.code ILIKE $${params.length - 1} OR r.title ILIKE $${params.length - 1} OR r.owner ILIKE $${params.length - 1} OR au.display_name ILIKE $${params.length - 1} OR r.team_task_id ILIKE $${params.length} OR EXISTS (SELECT 1 FROM requirement_execution e WHERE e.requirement_id = r.id AND e.task_id ILIKE $${params.length}))`);
  }
  // REQ-2026-1568：执行团队筛选（纯函数构造，U1/U5；paramIndex = params 尾后一号）
  const teamPred = buildTeamPredicate(opts.team ?? '', params.length + 1);
  if (teamPred) { where.push(teamPred.sql); params.push(...teamPred.params); }
  // REQ-2026-1682（实施规格 §3.1.2）：owner=me / stalledDays 谓词 additive 追加于 team 之后
  //（既有谓词文本零改写；owner 谓词只引用 r.owner，COUNT/GROUP BY 天然兼容；缺省零 push）
  pushViewPredicates(where, params, opts);
  const whereSql = where.join(' AND ');
  // REQ-2026-1036 分页模式（设计 §2.1/§3）：page/pageSize 任一出现即进入；limit 被忽略；
  // OFFSET 分页 + 过滤后 COUNT（现状口径）+ GROUP BY 状态计数（team 口径与行查询同一谓词；不受 status/q/翻页影响；REQ-2026-1587）
  if (opts.page != null || opts.pageSize != null) {
    const page = opts.page ?? 1;
    const pageSize = opts.pageSize ?? 10;
    // REQ-2026-1587（设计 §2.2）：statusCounts 与行查询同一团队口径——独立参数数组，$N 从 2 重编号；
    // 复用 buildTeamPredicate 纯函数（冻结形零改写），与 :765 同一 opts.team 输入，null/非null 判定构造性一致
    const groupTeamPred = buildTeamPredicate(opts.team ?? '', 2);
    // REQ-2026-1682（实施规格 §3.1.4）：owner/stalled 计数谓词 additive 追加于 team 之后——独立参数数组从 $2 重编号，
    // 与行查询同一 opts 输入（pushViewPredicates 共用），构造性一致，完全镜像 1587 team 做法；
    // 谓词只引用 r 列，GROUP BY 无需 JOIN；缺省零追加 → SQL 与改前逐字节一致
    const groupViewWhere: string[] = [];
    const groupViewParams: unknown[] = groupTeamPred ? [projectId, ...groupTeamPred.params] : [projectId];
    pushViewPredicates(groupViewWhere, groupViewParams, opts);
    const [rows, count, grouped] = await Promise.all([
      query<ReqRow>(
        // REQ-2026-1682：ORDER BY 经 buildSortClause 白名单映射（缺省 ' ORDER BY r.id DESC' 与改前逐字一致；
        // 命中追加稳定次序键 r.id DESC；sentAt NULLS LAST）
        SELECT_REQ + ' WHERE ' + whereSql + buildSortClause(opts.sort) + ` LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, (page - 1) * pageSize]),
      // REQ-2026-1556（设计 §3.3 方案 A）：谓词引用 au.display_name，COUNT 同步共享 JOIN（零行倍增，计数口径不变）
      queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM requirement r' + JOIN_REQ_OWNER + ' WHERE ' + whereSql, params),
      query<{ status: string; n: string }>(
        'SELECT r.status, COUNT(*) AS n FROM requirement r WHERE r.project_id = $1'
          + (groupTeamPred ? ' AND ' + groupTeamPred.sql : '')
          + (groupViewWhere.length ? ' AND ' + groupViewWhere.join(' AND ') : '') + ' GROUP BY r.status',
        groupViewParams),
    ]);
    // 八键全集（STATUS_LABEL 活键，含 cancelled）初始化 0，再按分组行覆盖；CHECK 约束保证无第八状态之外的键（REQ-2026-1740）
    const statusCounts: Record<string, number> = {};
    for (const s of Object.keys(STATUS_LABEL)) statusCounts[s] = 0;
    for (const g of grouped) if (g.status in statusCounts) statusCounts[g.status] = Number(g.n);
    // 服务端不钳制越界页（设计 §2.2）：page 原样回显，items 可为空，回退由前端负责
    // REQ-2026-1447：当前页批量聚合任务/复盘徽标（恒定 3 条 SQL，空页短路；设计 §1.1）
    const items = rows.map(toDto).map(projectListBody); // REQ-2026-1721（A）：列表/看板正文投影瘦身（详情不投影，设计 §2.A.1）
    await attachListBadges(projectId, items);
    return { items, total: Number(count?.n ?? rows.length), page, pageSize, statusCounts };
  }
  // 兼容模式（设计 §2.2）：未传分页参数时行为与现状逐条一致——limit 默认 100 上限 200，无分页键
  // （REQ-2026-1447 起两模式 items 均含徽标聚合三字段，其余结构零新字段）
  const limit = Math.min(opts.limit ?? 100, 200);
  params.push(limit);
  const rows = await query<ReqRow>(
    // REQ-2026-1682：兼容模式 sort 同样生效（旧客户端不传新参数，buildSortClause 缺省输出与改前逐字一致）
    SELECT_REQ + ' WHERE ' + whereSql + buildSortClause(opts.sort) + ` LIMIT $${params.length}`, params);
  const count = await queryOne<{ n: string }>(
    // REQ-2026-1556（设计 §3.3 方案 A）：兼容模式 COUNT 同步共享 JOIN（与分页/看板同口径）
    'SELECT COUNT(*) AS n FROM requirement r' + JOIN_REQ_OWNER + ' WHERE ' + whereSql,
    params.slice(0, params.length - 1));
  // REQ-2026-1447：兼容模式同样聚合（与分页模式响应一致，设计 §1.1/§2.1）
  const items = rows.map(toDto).map(projectListBody); // REQ-2026-1721（A）：列表/看板正文投影瘦身（详情不投影，设计 §2.A.1）
  await attachListBadges(projectId, items);
  return { items, total: Number(count?.n ?? rows.length) };
}

/** REQ-2026-1568（设计 §2.3/§3.3）：执行团队选项只读——执行/队列历史 DISTINCT team_name（项目维度），
 *  纯 SELECT 零写入；不 join project_agent_team（从未执行的导入团队不出现在选项，AC-02）；
 *  mergeTeamOptions 合并去重升序（normName 同口径剔 null/空串/纯空白）。空项目 → []。 */
export async function listRequirementTeamOptions(projectId: number): Promise<string[]> {
  const [execRows, queueRows] = await Promise.all([
    query<{ team_name: string | null }>(
      "SELECT DISTINCT team_name FROM requirement_execution WHERE project_id = $1 AND channel = 'team' AND team_name IS NOT NULL",
      [projectId]),
    query<{ team_name: string | null }>(
      'SELECT DISTINCT team_name FROM requirement_queue WHERE project_id = $1 AND team_name IS NOT NULL',
      [projectId]),
  ]);
  return mergeTeamOptions(execRows.map(r => r.team_name), queueRows.map(r => r.team_name));
}

/** REQ-2026-1540：看板聚合结果（设计 §3.2）——items ≤ limit（r.id DESC）；
 *  total = q 过滤后总数（与列表分页条「共 N 条」同口径）；statusCounts = 项目维度八键真实计数（REQ-2026-1740）
 *  （不受 q 影响，与列表分页通道 GROUP BY 同口径）；truncated = total > items.length（截断标志） */
export type RequirementKanbanResult = {
  items: RequirementDto[]; total: number;
  statusCounts: Record<string, number>; truncated: boolean;
};

/** 看板与列表共用分页查询，团队筛选在截断前生效，状态计数不受关键词影响。 */
export async function listRequirementsKanban(projectId: number, opts: {
  q?: string; limit?: number; team?: string;
}): Promise<RequirementKanbanResult> {
  const pageSize = Math.min(Math.max(1, opts.limit ?? 1000), 1000);
  const result = await listRequirements(projectId, { page: 1, pageSize, q: opts.q, team: opts.team });
  if (!('statusCounts' in result)) throw new Error('需求分页缺少状态计数');
  const { items, total, statusCounts } = result;
  return { items, total, statusCounts, truncated: total > items.length };
}

export async function getRequirementDetail(idOrCode: string, prefetched?: {
  /** REQ-2026-1743 P1-A（重复 1 消除）：路由轻量定位已取行直接传入，免同请求二次 findRequirement；
   *  缺省（其他调用方）行为逐字不变。行快照口径与路由门禁判定同源（毫秒窗，契约 §6.4 认可）。 */
  row?: ReqRow;
  /** REQ-2026-1743 P1-A（重复 2 消除）：轮次行/投入共享读模型（或其 Promise）——与并行段 getRoundStats
   *  消费同一取数；缺省内部自取（单次），行为逐字不变。 */
  roundData?: RoundDataContext | Promise<RoundDataContext>;
}): Promise<{
  requirement: RequirementDto; tasks: AgentTaskDto[]; events: RequirementEventDto[];
  forwards: ForwardDto[];
  /** REQ-2026-1512：设计资料（additive；无 bound 集为 null，存量/外部需求恒 null，设计 §5.6） */
  assets: RequirementAssetsDto | null;
  /** REQ-2026-1513：设计规范锁定（additive；未锁定为 null，存量/外部需求恒 null，设计 §5.5） */
  designSystem: RequirementDesignSystemDto | null;
  /** REQ-2026-1514：设计摘要（additive；无资料且无解析历史为 null，存量/外部需求恒 null，设计 §6.2） */
  digest: RequirementDigestDto | null;
  /** REQ-2026-1515：视觉验收轻量摘要（additive；无场景/墓碑为 null → 详情面板不渲染，设计 §8.5/§9.1） */
  visualAcceptance: { planVersion: number; sceneCount: number; latestBatchNo: number | null; summaryStatus: 'pending' | 'passed' | 'changes_requested' } | null;
  /** REQ-2026-1569（additive）：轮次摘要（round_no 升序；single/存量需求无轮次行 → []） */
  rounds: RoundSummaryDto[];
} | null> {
  // REQ-2026-1743 P1-A（重复 1）：路由已取行优先（同请求免二次点查）；缺省自取逐字不变
  const row = prefetched?.row ?? await findRequirement(idOrCode);
  if (!row) return null;
  const [tasks, events, forwards, qrow] = await Promise.all([
    listAgentTasks({ requirementId: row.id, limit: 20 }),
    query<EventRow>('SELECT * FROM requirement_event WHERE requirement_id = $1 ORDER BY id DESC LIMIT 100', [row.id]),
    listRequirementForwards(row.id),
    // REQ-2026-1500：直查队列条目状态（uniq_rq_req 唯一约束保证至多一行，queryOne 安全）；
    // 详情 DTO 填充 queueStatus，口径与队列条目一致，无条目为 null
    // （REQ-2026-1501 起列表端点经 attachListBadges 同口径透传，设计 §2.4）
    // REQ-2026-1548：增选 team_name，详情同步填充 queueTeamName（与列表同口径；设计 §2.2 B4）
    // REQ-2026-1563（D3，设计 §1.3.2/§2.2）：增选 workspace_id + LEFT JOIN LATERAL 精确匹配团队行 ws
    // （与列表 C 查询同式：team_id 等值、无首团队回落、ORDER BY id LIMIT 1；单需求点查 queryOne 安全）
    // REQ-2026-1570（⑤，设计 §1.4/§2.2）：增选 q.ac_instance + 同式独立聚合 LATERAL ti
    // （唯一命中 → instance，歧义/零命中 → NULL；既有 t LATERAL 逐字节不动；详情与列表同口径）
    queryOne<{ status: string; team_name: string | null; workspace_id: string | null; matched_ws: string | null; ac_instance: string | null; matched_instance: string | null; workflow_definition_id: number | null; workflow_instance_id: number | null; workflow_name: string | null; workflow_status: string | null; workflow_current_node_name: string | null; workflow_waiting_decision: boolean | null; workflow_decision_overdue: boolean | null }>(
      'SELECT q.status, q.team_name, q.workspace_id, t.workspace_id AS matched_ws, q.ac_instance, ti.matched_instance, ' +
      // REQ-2026-1733（设计 §8.3，additive）：流程运行态派生（与队列 SELECT_QUEUE 同口径；普通需求零命中恒 NULL）
      'q.workflow_definition_id, q.workflow_instance_id, wd.name AS workflow_name, wi.status AS workflow_status, ' +
      "CASE WHEN wi.graph_snapshot->'nodes'->wi.current_node_id->>'type' = 'end' THEN '结束' " +
      "ELSE wi.graph_snapshot->'nodes'->wi.current_node_id->>'name' END AS workflow_current_node_name, " +
      "(wi.status = 'waiting_human') AS workflow_waiting_decision, " +
      "(wi.status = 'waiting_human' AND COALESCE((wi.context->'nodes'->wi.current_node_id->>'timeoutNotified')::boolean, false)) AS workflow_decision_overdue " +
      'FROM requirement_queue q ' +
      'LEFT JOIN LATERAL ( ' +
      'SELECT workspace_id FROM project_agent_team ' +
      'WHERE project_id = q.project_id AND team_id = q.team_id ' +
      'ORDER BY id LIMIT 1 ' +
      ') t ON true ' +
      'LEFT JOIN LATERAL ( ' +
      'SELECT CASE WHEN COUNT(*) = 1 THEN MIN(instance) END AS matched_instance ' +
      'FROM project_agent_team ' +
      'WHERE project_id = q.project_id AND team_id = q.team_id ' +
      ') ti ON true ' +
      'LEFT JOIN workflow_definition wd ON wd.id = q.workflow_definition_id ' +
      'LEFT JOIN workflow_instance wi ON wi.id = q.workflow_instance_id ' +
      'WHERE q.requirement_id = $1', [row.id]),
  ]);
  const requirement: RequirementDto = {
    ...toDto(row), queueStatus: (qrow?.status as RequirementDto['queueStatus']) ?? null,
    // REQ-2026-1548：队列行 team_name 原样（含 cancelled；空串归一 null；先于 attachLastExecution 填充）
    queueTeamName: normName(qrow?.team_name),
    // REQ-2026-1563（D3）：队列行工作空间（与列表同口径；先于 attachLastExecution 填充，顺序不变式）
    queueWorkspaceId: normName(qrow?.workspace_id) ?? normName(qrow?.matched_ws) ?? null,
    // REQ-2026-1570（①②⑤）：队列行 AC 实例（与列表同口径：快照 ?? 唯一命中 ?? null；
    // 先于 attachLastExecution 填充，顺序不变式；lastExecAcInstance 经共享聚合自动产出）
    queueAcInstance: normName(qrow?.ac_instance) ?? normName(qrow?.matched_instance) ?? null,
    // REQ-2026-1733（设计 §8.3，additive）：流程运行态六键（普通需求 null/false；旧前端忽略零回退）
    workflowDefinitionId: qrow?.workflow_definition_id != null ? Number(qrow.workflow_definition_id) : null,
    workflowName: qrow?.workflow_name ?? null,
    workflowInstanceId: qrow?.workflow_instance_id != null ? Number(qrow.workflow_instance_id) : null,
    workflowStatus: qrow?.workflow_status ?? null,
    currentNodeName: qrow?.workflow_current_node_name ?? null,
    waitingDecision: qrow?.workflow_waiting_decision === true,
    // REQ-2026-1733 修订（§6.6，additive）：决策超期旗标（普通需求 false）
    decisionOverdue: qrow?.workflow_decision_overdue === true,
  };
  // REQ-2026-1743 P1-A（串行段并行化，契约 §2.1/§6.4）：六填充段各自仅按 row.id 读、互不依赖
  // （attachLastExecution 消费的需求 DTO 字段已于上方同步填充完毕，顺序不变式保持），
  // 改独立并行段——读路径零事务现状保持；各段查询与 DTO 键逐字不变。
  const [, assets, designSystem, digest, visualAcceptance, rounds] = await Promise.all([
    // REQ-2026-1508：详情与列表同口径填充最近一次执行 taskId（设计 §1.6/§2.2；单元素批量，一条索引 SQL）
    attachLastExecution([requirement]),
    // REQ-2026-1512：设计资料 additive 填充（无 bound 集为 null；详情页单需求点查，索引命中）
    getRequirementAssets(Number(row.id)),
    // REQ-2026-1513：设计规范锁定 additive 填充（未锁定 null；快照稳定 + 实时规范状态/默认指针）
    getRequirementDesignSystem(Number(row.id)),
    // REQ-2026-1514：设计摘要 additive 填充（无资料且无解析历史 null；详情单需求点查，索引命中）
    getRequirementDigest(Number(row.id)),
    // REQ-2026-1515：视觉验收轻量摘要 additive 填充（无场景 null；完整数据经 GET visual-acceptance 端点）
    getVisualSummaryLite(Number(row.id)),
    // REQ-2026-1569：轮次摘要 additive 填充（纯 SELECT；single/存量无轮次行 → []，旧客户端忽略新键）
    // REQ-2026-1743 P1-A（重复 2）：共享读模型优先（与路由并行段 getRoundStats 同源一次取数）
    listRoundSummaries(Number(row.id), prefetched?.roundData),
  ]);
  return { requirement, tasks, events: events.map(toEventDto), forwards, assets, designSystem, digest, visualAcceptance, rounds };
}

export async function updateRequirement(idOrCode: string, patch: {
  title?: string; description?: string; acceptance?: string; priority?: string; owner?: string;
  /** REQ-2026-1513：「使用设计规范」三态——缺省 = 保持当前锁定；null = 显式不使用；数值 = （重）锁定。
   *  在队/非 review/外部需求由 requirementEditLock 拦截（在队期间锁不可改，设计 D4） */
  designSystemVersionId?: number | null;
  /** REQ-2026-1515：验收场景三态（设计 §8.2）——缺省 = 保持当前 plan；非空数组 = 全量替换并冻结新版本；
   *  空数组 = 清除视觉验收（scene_count=0 墓碑版本，旧 plan/批次/判定作为历史保留）。editLock 同样拦截。 */
  visualScenes?: VisualSceneInput[];
  // REQ-2026-1603（契约①）：executionMode 切换退役（E-RND-20 无触发路径；旧客户端传键被 zod 剥离）
}, operator?: { id: number; username: string }): Promise<RequirementDto> {
  const row = await requireRequirement(idOrCode);
  // REQ-2026-1501：可编辑性唯一口径（requirementEditLock，设计 §1.1）——1500 在队直查 SQL 保留，
  // 不新增对 requirement-queue-service 的函数依赖（两模块已有双向函数级引用，直查 SQL 零新增 import）；
  // 判定收敛为共享函数：本地性 → 状态白名单（仅 review）→ 活跃队列条目（pending/sent/failed）；
  // 锁定原因即 422 中文 detail（AdapterError 全局映射，用户可见，设计 §2.2 逐字定稿）。
  const qrow = await queryOne<{ status: string }>(
    'SELECT status FROM requirement_queue WHERE requirement_id = $1', [row.id]);
  const lock = requirementEditLock(row, qrow?.status ?? null);
  if (lock) throw new AdapterError(lock);
  // REQ-2026-1721（B，设计 §2.B.6）：残留内联上限（编辑 grandfather——与存量逐字相同的 data: URI 豁免，
  // 历史 1712/1707 全文回写不误拦）；仅校验本次提交的字段，未提交字段不动。
  if (patch.description !== undefined) assertInlineBodyLimit(patch.description, row.description);
  if (patch.acceptance !== undefined) assertInlineBodyLimit(patch.acceptance, row.acceptance);
  // REQ-2026-1513：规范选择裁决（先于字段 UPDATE）：保持原选择即使规范已停用也允许（S2）；
  // 新选择须版本归属本项目（跨项目 404）且规范 active（422）；后端永不自行代入默认（D8）
  const curDsVersionId = row.design_system_version_id != null ? Number(row.design_system_version_id) : null;
  let dsChange: {
    versionId: number | null; snapshot: string | null;
    event: 'design_system_locked' | 'design_system_relocked' | 'design_system_unlocked';
    meta?: Awaited<ReturnType<typeof resolveLockMeta>>;
  } | null = null;
  if (patch.designSystemVersionId !== undefined) {
    const target = patch.designSystemVersionId;
    if (target === null) {
      if (curDsVersionId !== null) dsChange = { versionId: null, snapshot: null, event: 'design_system_unlocked' };
    } else if (target !== curDsVersionId) {
      if (!operator) throw new AdapterError('锁定设计规范需要登录用户上下文');
      const meta = await resolveLockMeta(Number(row.project_id), target);
      if (meta.systemState !== 'active') {
        throw new AdapterError('设计规范已停用，不能用于新选择（保持原锁定不受影响）');
      }
      dsChange = {
        versionId: target, snapshot: JSON.stringify(buildLockSnapshot(meta, operator.username)),
        event: curDsVersionId === null ? 'design_system_locked' : 'design_system_relocked', meta,
      };
    }
    // target === curDsVersionId：保持原选择（含 null=本就未锁定），零锁定事件；
    // 与既有字段同口径写回同值（下方 dsKeep），停用规范下亦允许（S2）
  }
  const dsKeep = patch.designSystemVersionId !== undefined && patch.designSystemVersionId === curDsVersionId;
  // REQ-2026-1603（契约①）：模式切换门禁块移除（executionMode 键退役，E-RND-20 无触发路径）
  const sets: string[] = [];
  const params: unknown[] = [];
  const map: Array<[keyof typeof patch, string]> = [
    ['title', 'title'], ['description', 'description'], ['acceptance', 'acceptance'],
    ['priority', 'priority'], ['owner', 'owner'],
  ];
  for (const [key, col] of map) {
    const v = patch[key];
    if (v !== undefined) { params.push(v); sets.push(`${col} = $${params.length}`); }
  }
  if (dsKeep) {
    params.push(curDsVersionId); sets.push(`design_system_version_id = $${params.length}`);
  }
  if (dsChange) {
    params.push(dsChange.versionId); sets.push(`design_system_version_id = $${params.length}`);
    params.push(dsChange.snapshot); sets.push(`design_system_snapshot = $${params.length}::jsonb`);
  }
  // REQ-2026-1603（契约①）：execution_mode 列写入移除（存量数据不迁移，列与 CHECK/DEFAULT 保留）
  // REQ-2026-1515：仅提交 visualScenes 时允许「纯场景保存」（无其他字段也构成有效保存，设计 §8.2）
  if (!sets.length && patch.visualScenes === undefined) throw new AdapterError('没有需要更新的字段');
  params.push(row.id);
  // REQ-2026-1512：字段更新与清单固定同事务（设计 §5.4）——保存时当前资料快照与最新清单
  // 有差异才固定新版本；上传/删除/改用途本身不固定清单。PATCH 请求体契约零新增字段。
  // REQ-2026-1513：规范锁定两列与字段更新同事务原子（保存即锁定，设计 §5.4）
  const { updated, pin, plan } = await withTx(async tx => {
    // REQ-2026-1515：纯场景保存（sets 为空）只刷新 updated_at，避免重复列赋值
    const u = sets.length
      ? await tx.queryOne<ReqRow>(
        `UPDATE requirement SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`, params)
      : await tx.queryOne<ReqRow>('UPDATE requirement SET updated_at = NOW() WHERE id = $1 RETURNING *', [row.id]);
    // REQ-2026-1721（B，设计 §2.B.4）：正文新引用的未绑定图片绑定（与字段更新同事务，幂等；
    // 以本次提交正文提取为权威，已绑定行跳过——内容端点项目维度仍可服务）。
    const bodyImgIds = [...new Set([
      ...extractBodyImageIds(patch.description ?? '', Number(row.project_id)),
      ...extractBodyImageIds(patch.acceptance ?? '', Number(row.project_id)),
    ])];
    await bindBodyImages(tx, Number(row.id), Number(row.project_id), bodyImgIds);
    const p = await pinManifestIfChanged(Number(row.id), operator?.username ?? '', tx);
    // REQ-2026-1515：场景快照与字段更新/清单固定同事务原子（保存即快照；空数组 = 墓碑，设计 D4/§8.2）
    const pl = patch.visualScenes !== undefined
      ? await freezeVisualPlan(tx, {
        requirementId: Number(row.id), projectId: Number(row.project_id),
        scenes: patch.visualScenes, username: operator?.username ?? '',
      })
      : null;
    return { updated: u, pin: p, plan: pl };
  });
  if (dsChange) {
    await addEvent(row.id, dsChange.event, row.status,
      dsChange.event === 'design_system_unlocked'
        ? `已取消使用设计规范（原锁定版本 ID：${curDsVersionId}）`
        : `设计规范已锁定为 ${dsChange.meta!.systemName} ${dsChange.meta!.versionLabel}（版本 ID：${dsChange.versionId}）`,
      { versionId: dsChange.versionId,
        ...(dsChange.meta ? { versionLabel: dsChange.meta.versionLabel, zipSha256: dsChange.meta.zipSha256, fileCount: dsChange.meta.fileCount } : {}) });
  }
  if (pin.pinned) {
    await addEvent(row.id, 'assets_manifest_pinned', row.status,
      `设计资料清单已固定为 v${pin.version}（新增 ${(pin.added ?? []).length} / 替换 ${(pin.replaced ?? []).length} / 删除 ${(pin.removed ?? []).length}）`,
      { manifestId: pin.manifestId, version: pin.version, added: pin.added, replaced: pin.replaced, removed: pin.removed });
  }
  // REQ-2026-1515：场景快照保存事件（含清除墓碑；设计 §8.2，payload 零凭证零字节）
  if (plan) {
    await addEvent(row.id, 'visual_plan_saved', row.status,
      Number(plan.scene_count) === 0
        ? `验收场景已清除（快照 v${plan.version} 为空清单，历史批次与判定保留）`
        : `验收场景已保存为快照 v${plan.version}（${plan.scene_count} 个场景）`,
      { planId: Number(plan.id), version: Number(plan.version), sceneCount: Number(plan.scene_count) });
  }
  // REQ-2026-1501：编辑事件（设计 §2.3 定稿）——UPDATE 成功后恰写一条（created/status_changed 先例同款 await）；
  // fields = 本次实际提交的字段键（zod 剥离后 patch 中 !== undefined 者，map 顺序）；
  // 不做内容级 diff：富文本 innerHTML 往返序列化会归一化（rtVal），diff 必误报；payload 不携带文本内容。
  const fields: string[] = map.filter(([key]) => patch[key] !== undefined).map(([key]) => key);
  if (patch.designSystemVersionId !== undefined) fields.push('designSystemVersionId');
  if (patch.visualScenes !== undefined) fields.push('visualScenes'); // REQ-2026-1515
  // REQ-2026-1603：executionMode 编辑事件追加移除（EDIT_FIELD_LABEL.executionMode 保留供 legacy 事件历史展示）
  await addEvent(row.id, 'requirement_edited', row.status,
    `编辑需求 ${row.code}（更新字段：${fields.map(k => EDIT_FIELD_LABEL[k]).join('、')}）`,
    { fields, operator: operator ?? null });
  const full = await findRequirement(String(updated!.id));
  return toDto(full!);
}

/**
 * 删除需求：requirement_event 随外键级联删除，agent_task.requirement_id 置空保留任务记录。
 * 外部需求（Webhook 接收入库）被删除时联动写入本项目排除清单（HD-BUG-010），
 * 之后同一外部需求的重复推送不再入库；不影响源系统。
 */
export async function deleteRequirement(idOrCode: string): Promise<void> {
  const row = await requireRequirement(idOrCode);
  if (row.source !== 'local' && row.external_id) {
    // HD-BUG-010：外部需求删除联动写排除清单（withTx 原子），之后的重复推送不再入库/复活；不影响源系统
    await withTx(async tx => {
      await writeExclusion(
        { projectId: row.project_id, source: row.source, code: row.code, externalId: row.external_id }, tx);
      await tx.exec('DELETE FROM requirement WHERE id = $1', [row.id]);
    });
    return;
  }
  await exec('DELETE FROM requirement WHERE id = $1', [row.id]);
}

/** 状态流转（人工推进；下发执行会由 dispatch 自动把 review → dev）。
 *  REQ-2026-1569（D5，B3）：opts.multiConfirm 仅 confirmRequirementDone 传入——multi 确认完成专用闸口
 *  （进行中五态 → done，守卫 UPDATE 仲裁）；缺省 opts（公开 transition 路由唯一调用形态）函数体逐字走原路径，
 *  STATUS_FLOW 常量与公开端点枚举逐字不动。to=cancelled 且 multi 时清待确认标记（multi 专用语句）。 */
export async function transitionRequirement(idOrCode: string, to: string, note?: string, opts?: { multiConfirm?: boolean }): Promise<RequirementDto> {
  const row = await requireRequirement(idOrCode);
  // REQ-2026-1569 multi 确认完成分支（§2.4.2）：允许边 = 进行中五态 → done（D5 精化，应对 syncRequirementStage 阶段漂移）
  if (opts?.multiConfirm && to === 'done') {
    if (row.execution_mode !== 'multi') throw new AdapterError('该需求为单轮执行模式，无需确认完成');
    if (!['sent', 'designing', 'dev', 'test', 'deploy'].includes(row.status)) {
      throw new AdapterError(`需求当前为「${STATUS_LABEL[row.status] || row.status}」，不允许确认完成`);
    }
    const updated = await queryOne<{ id: number }>(
      "UPDATE requirement SET status='done', completed_at=COALESCE(completed_at,NOW()), awaiting_confirm_since=NULL, updated_at=NOW() " +
      "WHERE id=$1 AND execution_mode='multi' AND awaiting_confirm_since IS NOT NULL " +
      "AND status IN ('sent','designing','dev','test','deploy') RETURNING id",
      [row.id]);
    // 0 行 = 并发已续轮/已确认/已取消/状态漂移（E-RND-14）；COALESCE 保留首次完成时刻语义不变
    if (!updated) throw new AdapterError('并发操作冲突（需求状态已变化），请刷新后重试');
    await addEvent(row.id, 'status_changed', to, note?.trim() || `状态由「${STATUS_LABEL[row.status]}」流转为「${STATUS_LABEL[to]}」`);
    const full = await findRequirement(String(row.id));
    return toDto(full!);
  }
  const allowed = STATUS_FLOW[row.status] || [];
  if (!allowed.includes(to)) {
    throw new AdapterError(
      `需求当前为「${STATUS_LABEL[row.status] || row.status}」，不允许流转到「${STATUS_LABEL[to] || to}」`);
  }
  // REQ-2026-1442：进入成功终态 done 时记录完成时刻；COALESCE 保留首次值不覆盖
  // （REQ-2026-1740：online 并入 done，首次进入终态时刻语义不变；done→cancelled 走 else 分支，历史完成时刻原样保留）
  if (to === 'done') {
    await exec(
      'UPDATE requirement SET status = $1, completed_at = COALESCE(completed_at, NOW()), updated_at = NOW() WHERE id = $2',
      [to, row.id]);
  } else if (to === 'cancelled' && row.execution_mode === 'multi') {
    // REQ-2026-1569：multi 需求取消清待确认标记（completed_at 不动；single 走原语句逐字不变）
    await exec('UPDATE requirement SET status = $1, awaiting_confirm_since = NULL, updated_at = NOW() WHERE id = $2', [to, row.id]);
  } else {
    await exec('UPDATE requirement SET status = $1, updated_at = NOW() WHERE id = $2', [to, row.id]);
  }
  await addEvent(row.id, 'status_changed', to, note?.trim() || `状态由「${STATUS_LABEL[row.status]}」流转为「${STATUS_LABEL[to]}」`);
  // REQ-2026-1733（设计 §6.5）：需求取消联动——活跃流程实例（running/waiting_human）→ aborted，
  // 条目 cancelled + 在途任务取消 + 依赖释放（引擎 convergeAborted 承载）；无活跃实例返回 false 零副作用。
  // best-effort：不影响 transition 结果（与路由层既有取消联动脉络同款）；普通需求无实例行零变化。
  if (to === 'cancelled') {
    await abortActiveWorkflowForRequirement(Number(row.id), note?.trim() || undefined).catch(() => undefined);
  }
  const full = await findRequirement(String(row.id));
  return toDto(full!);
}

/** 团队任务成功完成：状态置为「已完成」并写时间线（队列调度使用） */
export async function markRequirementDone(id: number, opts: {
  taskId: string;
  teamName: string;
}): Promise<RequirementDto> {
  // REQ-2026-1442：置 done 同时落完成时刻；COALESCE 保留首次值不覆盖
  await exec(
    "UPDATE requirement SET status = 'done', completed_at = COALESCE(completed_at, NOW()), updated_at = NOW() WHERE id = $1",
    [id]);
  await addEvent(id, 'agent_team_task_completed', 'done',
    `Agent 团队「${opts.teamName}」任务已完成（taskId=${opts.taskId}）`, { taskId: opts.taskId });
  // REQ-2026-1508 H2：执行历史收敛 success（守卫 UPDATE：已终态/无记录 0 行幂等跳过）
  await finishExecution(id, 'team', opts.taskId, 'success');
  const full = await findRequirement(String(id));
  return toDto(full!);
}

/** Agent 岗位角色 → 需求所处阶段（状态机同步使用）。
 *  角色来自导入团队时按提示词分析并落快照的 members.agents[].role。
 *  「领队」不映射阶段（REQ-2026-1041 D2）：不加键，stageForRole('领队') 经 ?? null 返回 null，
 *  领队处理任务不推进需求阶段；既有映射零改动。 */
const ROLE_STAGE: Record<string, string> = {
  '需求分析': 'designing',
  '架构师': 'designing',
  '开发': 'dev',
  '前端开发': 'dev',
  '后端开发': 'dev',
  '测试': 'test',
  '部署': 'deploy',
  '运维': 'deploy',
};

/** 把岗位角色映射为需求阶段；无法映射（产品/文档/安全等）返回 null，保持现状 */
export function stageForRole(role: string): string | null {
  return ROLE_STAGE[role] ?? null;
}

/** 自动同步需求阶段（由 AgentCore 团队任务「当前处理 Agent」驱动）：
 *  仅当需求仍处于「进行中」状态（sent/designing/dev/test/deploy）时写入；
 *  人工已推到终态（done/cancelled）则尊重人工决策、不覆盖；阶段未变化不写事件。（REQ-2026-1740：online 并入 done） */
export async function syncRequirementStage(id: number, opts: {
  stage: string;
  agentName: string;
  agentRole: string;
  taskId: string;
}): Promise<boolean> {
  const row = await queryOne<{ status: string }>('SELECT status FROM requirement WHERE id = $1', [id]);
  if (!row) return false;
  const inProgress = new Set(['sent', 'designing', 'dev', 'test', 'deploy']);
  if (!inProgress.has(row.status)) return false;   // 已到终态：尊重人工
  if (row.status === opts.stage) return false;     // 阶段未变
  await exec('UPDATE requirement SET status = $1, updated_at = NOW() WHERE id = $2', [opts.stage, id]);
  await addEvent(id, 'agent_task_stage', opts.stage,
    `Agent 团队任务进入「${STATUS_LABEL[opts.stage] || opts.stage}」阶段（当前处理：${opts.agentName}${opts.agentRole ? ' · ' + opts.agentRole : ''}）`,
    { taskId: opts.taskId, agentName: opts.agentName, agentRole: opts.agentRole });
  return true;
}

/** 团队成员任务失败/阻塞：仅写时间线，需求状态不变（由队列人工处理） */
export async function addRequirementEvent(
  requirementId: number, eventType: string, status: string | null,
  message: string, payload: Record<string, unknown> = {},
): Promise<void> {
  await addEvent(requirementId, eventType, status, message, payload);
}

/* ---------------- REQ-2026-1508：执行历史追加/收敛助手（设计 §1.3，只增不删） ---------------- */

/** REQ-2026-1508：追加一条执行历史（running）。唯一键 uniq_req_exec 去重，重复调用幂等；
 *  best-effort：历史写失败不阻塞派发/收敛主流程（展示有活跃字段兜底，启动回填自愈，设计 §4 取舍 2）。
 *  attempt：team 由调用方传队列 attempt（HD-BUG-008 同源）；solo 内部取同通道 MAX(attempt)+1。 */
export async function appendExecution(input: {
  requirementId: number; projectId: number; channel: 'team' | 'solo'; taskId: string;
  teamName?: string | null; attempt?: number;
  /** REQ-2026-1512：团队派发绑定的清单快照（solo 恒 null；历史行写入后永不改写，设计 §7.1） */
  assetManifestId?: number | null;
  /** REQ-2026-1513：团队派发绑定的设计规范版本快照（solo 恒 null；历史行写入后永不改写，设计 §7.1） */
  designSystemVersionId?: number | null;
  /** REQ-2026-1514：团队派发绑定的解析版本快照（solo 恒 null；历史行写入后永不改写，设计 §8.1） */
  digestVersionId?: number | null;
  /** REQ-2026-1558（设计 §2.3 W-exec/W-solo/C3/C20）：环境绑定快照（非密身份，不存凭证；
   *  team=派发团队行身份；solo ac_instance=派发实例、ws/region/team_id 成员归属唯一命中 best-effort，可空） */
  acInstance?: string | null;
  region?: string | null;
  workspaceId?: string | null;
  teamId?: string | null;
  roomId?: string | null;
}): Promise<void> {
  const base = [input.requirementId, input.projectId, input.channel, input.taskId, input.teamName ?? null];
  // solo：attempt 取同通道 MAX+1（子查询内联，无需先读）；team：调用方传入（缺省 1）。
  // 参数个数与占位符严格一致（PG 不允许多余绑定参数）
  const attemptSql = input.channel === 'solo'
    ? 'COALESCE((SELECT MAX(attempt) FROM requirement_execution WHERE requirement_id = $1 AND channel = \'solo\'), 0) + 1'
    : '$6';
  // REQ-2026-1512：清单快照列（solo 占位 $6 / team 占位 $7，与 attempt 占位规则同构）
  const manifestPh = input.channel === 'solo' ? '$6' : '$7';
  // REQ-2026-1513：规范版本快照列（solo 占位 $7 / team 占位 $8，同构追加）
  const dsPh = input.channel === 'solo' ? '$7' : '$8';
  // REQ-2026-1514：解析版本快照列（solo 占位 $8 / team 占位 $9，同构追加）
  const digestPh = input.channel === 'solo' ? '$8' : '$9';
  // REQ-2026-1558：绑定列（solo 占位 $9-$13 / team 占位 $10-$14，同构追加；部分绑定允许 NULL）
  const bindPh = input.channel === 'solo'
    ? ['$9', '$10', '$11', '$12', '$13']
    : ['$10', '$11', '$12', '$13', '$14'];
  const binding = [input.acInstance ?? null, input.workspaceId ?? null, input.region ?? null, input.teamId ?? null, input.roomId ?? null];
  const params = input.channel === 'solo'
    ? [...base, input.assetManifestId ?? null, input.designSystemVersionId ?? null, input.digestVersionId ?? null, ...binding]
    : [...base, input.attempt ?? 1, input.assetManifestId ?? null, input.designSystemVersionId ?? null, input.digestVersionId ?? null, ...binding];
  await exec(
    'INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, outcome, asset_manifest_id, design_system_version_id, digest_version_id, ac_instance, workspace_id, region, team_id, room_id) ' +
    `VALUES ($1,$2,$3,$4,$5,${attemptSql},NOW(),'running',${manifestPh},${dsPh},${digestPh},${bindPh[0]},${bindPh[1]},${bindPh[2]},${bindPh[3]},${bindPh[4]}) ` +
    'ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING',
    params).catch(() => undefined);
}

/** REQ-2026-1508：执行历史终态收敛（running→终态，守卫 UPDATE，显式 updated_at，UTC）。
 *  0 行 = 已收敛或无记录（如派发失败未创建任务），幂等跳过；绝不覆盖终态、绝不删行。
 *  best-effort：失败不改变既有收敛语义（启动自愈 B4-B6 兜底）。
 *  REQ-2026-1509（设计 §2.2）：solo 分支终态收敛同条 UPDATE 抄写 agent_task.usage（COALESCE 只补空；
 *  CASE 数字守卫保证 ::bigint 永不抛错）；team 分支 SQL 逐字不变（REQ-2026-1546：usage 由收敛后独立补采守卫 UPDATE 填充，不内联挂钩）。
 *  签名不变，5 个 solo 调用点（runRequirementTask success/failed/catch + 重启中断/超时守护）零改动覆盖。 */
export async function finishExecution(
  requirementId: number, channel: 'team' | 'solo', taskId: string,
  outcome: 'success' | 'failed' | 'cancelled',
): Promise<void> {
  if (channel === 'solo') {
    // REQ-2026-1509：单兵终态收敛抄写 usage——agent_task.usage 先于本函数提交（agent-task-service 终态
    // UPDATE 在返回 DTO 前），读到的必是已落库值；错误/中断执行 usage 为 NULL，COALESCE 保持 NULL 语义正确
    await exec(
      'UPDATE requirement_execution ' +
      'SET outcome = $1, finished_at = NOW(), updated_at = NOW(), ' +
      "usage = COALESCE(usage, CASE WHEN task_id ~ '^[0-9]+$' " +
      'THEN (SELECT t.usage FROM agent_task t WHERE t.id = task_id::bigint) ' +
      'ELSE NULL END) ' +
      "WHERE requirement_id = $2 AND channel = 'solo' AND task_id = $3 AND outcome = 'running'",
      [outcome, requirementId, taskId]).catch(() => undefined);
    return;
  }
  await exec(
    'UPDATE requirement_execution SET outcome = $1, finished_at = NOW(), updated_at = NOW() ' +
    "WHERE requirement_id = $2 AND channel = $3 AND task_id = $4 AND outcome = 'running'",
    [outcome, requirementId, channel, taskId]).catch(() => undefined);
}

/** 团队任务创建成功：记录 taskId、状态置为「已发送」并写时间线。
 *  REQ-2026-1508：input 扩展 projectId/attempt（唯一调用方 sendRequirementToTeam 传入），
 *  成功后向执行历史追加 running 行（H1）；活跃字段写入语句逐字不变 */
export async function markRequirementSent(input: {
  id: number;
  taskId: string;
  teamName: string;
  teamId: string;
  leaderAgentId: string;
  projectId: number;
  attempt?: number;
  /** REQ-2026-1512：本次派发绑定的设计资料清单（无资料缺省 null，事件 payload 与历史行零变化） */
  assetManifestId?: number | null;
  /** REQ-2026-1513：本次派发绑定的设计规范版本（无规范缺省 null，事件 payload 与历史行零变化） */
  designSystemVersionId?: number | null;
  /** REQ-2026-1514：本次派发绑定的解析版本（无摘要缺省 null，事件 payload 与历史行零变化） */
  digestVersionId?: number | null;
  /** REQ-2026-1558（设计 §2.3 W-exec/C3）：本次派发环境绑定（团队行身份快照；roomId 创建响应 best-effort） */
  acInstance?: string | null;
  region?: string | null;
  workspaceId?: string | null;
  roomId?: string | null;
  /** REQ-2026-1764（设计 D4.6，additive）：派发操作者（推进链透传；缺省 system auto-advance） */
  operator?: AuditActor;
  /** REQ-2026-1764（设计 D4.6，additive）：队列条目 id（queue.auto_dispatch 审计 detail；非队列调用方 null） */
  queueEntryId?: number | null;
}): Promise<RequirementDto> {
  await exec(
    "UPDATE requirement SET status = 'sent', team_task_id = $1, sent_at = NOW(), updated_at = NOW() WHERE id = $2",
    [input.taskId, input.id]);
  // REQ-2026-1764（设计 D4.6）：agent_team_task_created 事件 payload additive 补 operator
  const dispatchActor: AuditActor = input.operator ?? { kind: 'system', reason: 'auto-advance' };
  await addEvent(input.id, 'agent_team_task_created', 'sent',
    `已发送至 Agent 团队「${input.teamName}」TL（taskId=${input.taskId}）`,
    { taskId: input.taskId, teamId: input.teamId, leaderAgentId: input.leaderAgentId,
      operator: operatorPayload(dispatchActor),
      ...(input.assetManifestId != null ? { assetManifestId: input.assetManifestId } : {}),
      ...(input.designSystemVersionId != null ? { designSystemVersionId: input.designSystemVersionId } : {}),
      ...(input.digestVersionId != null ? { digestVersionId: input.digestVersionId } : {}) });
  // REQ-2026-1764（设计 D4.6/§4.4）：自动派发审计行（与事件同源同 actor；best-effort 不阻塞派发）
  await writeActorAuditBestEffort(dispatchActor, {
    action: 'queue.auto_dispatch', resourceType: 'requirement', resourceId: String(input.id),
    projectId: input.projectId,
    detail: { taskId: input.taskId, ...(input.queueEntryId != null ? { queueEntryId: input.queueEntryId } : {}),
      reason: dispatchActor.kind === 'system' ? (dispatchActor.reason ?? 'auto-advance') : 'user-dispatch' },
  });
  // REQ-2026-1508 H1：追加执行历史（唯一键去重：早退路径不调用本函数，同键网络重试返回同 taskId 亦不重复）
  await appendExecution({
    requirementId: input.id, projectId: input.projectId, channel: 'team', taskId: input.taskId,
    teamName: input.teamName, attempt: input.attempt ?? 1,
    assetManifestId: input.assetManifestId ?? null,
    designSystemVersionId: input.designSystemVersionId ?? null,
    digestVersionId: input.digestVersionId ?? null,
    // REQ-2026-1558（C3）：环境绑定落执行行（teamId 复用既有入参；退出队列后历史绑定仍在）
    acInstance: input.acInstance ?? null,
    region: input.region ?? null,
    workspaceId: input.workspaceId ?? null,
    teamId: input.teamId,
    roomId: input.roomId ?? null,
  });
  const full = await findRequirement(String(input.id));
  return toDto(full!);
}

/* ---------------- 下发执行 ---------------- */

function isAgentRef(v: unknown): string | null {
  if (typeof v === 'string' && v.trim()) return v.trim();
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const id = o.agentId ?? o.id ?? o.name;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return null;
}

/** 解析下发目标（REQ-2026-1495 收窄到项目已导入团队成员，设计 docs/design/2026-12-13-req-2026-1495-dispatch-team-member-gate.md §3）：
 *  显式指定（须为团队成员）> 项目 agent 绑定 selected[0]（须为团队成员，否则视同无绑定回落团队 TL）
 *  > 首团队 TL（LEADER，ORDER BY id LIMIT 1 路由规则不变）> 团队成员中唯一可调用智能体。
 *  未导入团队的项目显式/自动一律拒绝（E1，与批量「无团队零入队」/HD-WS-004 同口径）；
 *  显式非团队成员抛用户可读 AdapterError（E2 → 422，先于一切下发写操作，零副作用）。
 *  快照为空/无智能体时会自动按项目上下文同步一次，导入团队后无需手动「立即同步」。
 *  导出供下发前 MCP 能力校验（agent-mcp-service）复用同一目标解析与同一门禁。
 *  REQ-2026-1545（设计 §2.2）：返回值 additive 增 teamId——目标为任一已导入团队 LEADER 时的归属团队
 *  （leaderTeamOf 全团队裁决，§4.2）；单兵目标恒 null。解析优先级与 E1/E2 门禁逐字不变。
 *  流程编排单兵节点（opts.allowWorkspaceAgent，additive）：显式目标不是团队成员时，允许选择项目团队所在
 *  工作空间内「未加入团队」的智能体（同步快照命中，source='workspace'，携带 ws/region 供端点定位）；
 *  未命中仍按 E2 拒绝。仅流程引擎的 agent_solo 路径开启——普通需求下发的成员门禁（REQ-2026-1495）不变。 */
export interface ResolvedAgentTarget {
  agentId: string;
  instance: string;
  /** LEADER 归属团队 id；单兵目标（含工作空间内未加入团队的智能体）恒 null */
  teamId: string | null;
  /** 仅 source='workspace'：智能体所属工作空间/地域（快照标签），端点定位用 */
  workspaceId?: string;
  region?: string;
  /** 仅工作空间智能体命中时为 'workspace'；团队成员/TL 回落路径不设置该键 */
  source?: 'workspace';
}

/** 工作空间内智能体查找（allowWorkspaceAgent 用）：项目团队所在工作空间 × 实例快照；
 *  任何读取失败按未命中处理（回落 E2 拒绝，不放大为 500） */
async function findProjectWorkspaceAgent(projectId: number, instance: string, agentId: string): Promise<{ workspaceId: string; region: string } | null> {
  try {
    const hit = (await listProjectWorkspaceAgents(projectId, instance)).find(a => a.agentId === agentId);
    return hit && hit.workspaceId && hit.region ? { workspaceId: hit.workspaceId, region: hit.region } : null;
  } catch { return null; }
}

export async function resolveAgent(
  projectId: number, explicit?: string, instance?: string, opts?: { allowWorkspaceAgent?: boolean },
): Promise<ResolvedAgentTarget> {
  const src = await queryOne<{ provider: string; selected: unknown[] }>(
    'SELECT provider, selected FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'agent']);
  const inst = instance?.trim() || src?.provider || 'agentcore';

  // REQ-2026-1495：加载全部已导入团队并聚合成员集合（显式校验与自动回落共用）。
  // 置于快照之前：无团队项目先给导入引导（E1 优先于「AgentCore 尚未同步」），
  // 且避免为其触发 syncAgentcoreAgentsForProject（HD-WS-004 不导入团队不能同步/下发）。
  const teams = await query<{ team_id: string; members: { agents?: Array<{ agentId?: string; name?: string; teamRole?: string }> } | null }>(
    'SELECT team_id, members FROM project_agent_team WHERE project_id = $1 ORDER BY id', [projectId]);
  if (teams.length === 0) {
    throw new AdapterError('请先配置 Agent 团队：本项目尚未导入 Agent 团队，请到「Agent 管理」导入团队后再下发');
  }
  const memberSet = new Set<string>();
  for (const t of teams) {
    for (const a of (t.members?.agents ?? [])) if (a.agentId) memberSet.add(a.agentId);
  }

  // 确保快照就绪：为空时自动按项目上下文同步（下方定位端点也依赖快照）
  let snap = await getSnapshot(inst);
  let data = (snap?.data || {}) as { agents?: Array<{ agentId?: string; name?: string }>; endpoints?: Array<{ agentId?: string; status?: string; internetUrl?: string }> };
  if (!snap || !Array.isArray(data.agents) || data.agents.length === 0) {
    await syncAgentcoreAgentsForProject(projectId);
    snap = await getSnapshot(inst);
    data = (snap?.data || {}) as typeof data;
  }
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」');
  }

  // 显式指定必须是项目已导入团队的成员（E2）；名称取自快照尽力而为，查不到回落 agentId
  if (explicit?.trim()) {
    const id = explicit.trim();
    if (memberSet.has(id)) return { agentId: id, instance: inst, teamId: (await leaderTeamOf(projectId, id))?.teamId ?? null };
    // 流程编排单兵节点：团队成员之外，允许项目团队所在工作空间内「未加入团队」的智能体（快照命中才算）
    if (opts?.allowWorkspaceAgent) {
      const wsAgent = await findProjectWorkspaceAgent(projectId, inst, id);
      if (wsAgent) return { agentId: id, instance: inst, teamId: null, workspaceId: wsAgent.workspaceId, region: wsAgent.region, source: 'workspace' };
    }
    const name = (data.agents ?? []).find(a => a.agentId === id)?.name;
    if (opts?.allowWorkspaceAgent) {
      throw new AdapterError(`目标智能体「${name || id}」既不是本项目已导入团队的成员，也不在项目团队所在工作空间的同步快照内，无法下发；请先在「Agent 管理」点「立即同步」后重试`);
    }
    throw new AdapterError(`目标智能体「${name || id}」不是本项目已导入团队的成员，无法下发；请在下拉中选择已导入团队的成员`);
  }

  // 项目绑定：首个非空 id 须为团队成员才生效；指向非成员视同无绑定，整体回落团队 TL（静默，不抛错不写事件）
  const selected = Array.isArray(src?.selected) ? src!.selected : [];
  for (const item of selected) {
    const id = isAgentRef(item);
    if (id) {
      if (memberSet.has(id)) return { agentId: id, instance: inst, teamId: (await leaderTeamOf(projectId, id))?.teamId ?? null };
      break;
    }
  }

  // 默认下发给首团队 TL（LEADER 智能体，路由规则不变：ORDER BY id 首团队；REQ-2026-1545 后归属变体同源）。
  // HD-BUG-005：团队链路经 AgentTeams Task API 创建任务，不依赖 AG-UI 公网端点，故不要求 READY 端点；
  // dispatchRequirement 会把 LEADER 目标收敛到团队队列（mode=team）。
  const firstAgents = teams[0]?.members?.agents ?? [];
  const leader = firstAgents.find(a => a.teamRole === 'LEADER' && a.agentId);
  if (leader?.agentId) {
    // 首团队 TL 的归属恒首团队（导入序首个 LEADER 命中即 teams[0]，与 leaderTeamOf 裁决一致）
    return { agentId: leader.agentId, instance: inst, teamId: teams[0].team_id };
  }

  // 「快照唯一可用」回落收窄到团队成员（仅「已导入团队但首团队无 LEADER」异常态可达）；
  // ready 集合仅用于此 worker 回落，E4a/E4b 文案沿用现状。
  const ready = new Set((data.endpoints || [])
    .filter(e => e.status === 'READY' && e.internetUrl && e.agentId)
    .map(e => e.agentId as string));
  const callable = data.agents.filter(a => a.agentId && ready.has(a.agentId) && memberSet.has(a.agentId));
  if (callable.length === 1) return { agentId: callable[0].agentId!, instance: inst, teamId: null };
  if (callable.length === 0) {
    throw new AdapterError('没有可调用的智能体：请先在 AgentCore 部署端点并同步');
  }
  throw new AdapterError('存在多个可调用智能体，请在弹窗中明确选择要下发的 Agent');
}

/** 项目绑定代码库的定位上下文（单 Agent 下发与团队派发共用）：
 *  只带公开定位字段（仓库路径/id/默认分支/主页），绝不携带任何凭证。
 *  读项目 repo 源绑定（provider=实例名）+ 对应实例快照；
 *  未绑定/挑选为空 → 明确提示 Agent 自建代码库；读取失败返回空串（少给信息不给错指令），不阻塞下发。
 *  传入 req 时按需求标题与描述做一次代码图谱定位：能确定时只列涉及的仓库，不能确定时列全部并写明原因；
 *  下发不等待索引建立，定位的任何失败都回落为列出全部仓库。 */
export async function buildRepoContext(projectId: number, req?: { title: string; description: string }): Promise<string> {
  const NO_REPO = '【项目绑定代码库】当前项目没有绑定代码库，如需产出代码请自行创建代码库。';
  try {
    const src = await queryOne<{ provider: string; locator: Record<string, unknown> | null; selected: unknown[] }>(
      'SELECT provider, locator, selected FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'repo']);
    const provider = String(src?.provider ?? '').trim();
    if (!provider) return NO_REPO;
    // 实例名 → 系统类型：优先集成登记的 key，回落命名约定（与前端 srcKindOf 一致）
    const registered = (await listIntegrations()).find(x => x.name === provider)?.key;
    const kind = registered === 'gitlab' || registered === 'codearts' || registered === 'codeup'
      || registered === 'gitea' || registered === 'forgejo'
      ? registered
      : (provider.startsWith('gitlab') ? 'gitlab' : provider.startsWith('codearts') ? 'codearts'
        : provider.startsWith('gitea') ? 'gitea' : provider.startsWith('forgejo') ? 'forgejo' : 'codeup');
    const prefix = kind === 'gitlab' ? 'gl-' : kind === 'codearts' ? 'ca-' : kind === 'gitea' ? 'gt-' : kind === 'forgejo' ? 'fj-' : 'cd-';
    const snap = await getSnapshot(provider);
    const items = (Array.isArray(snap?.data) ? snap!.data : []) as Array<{ id?: string | number; name?: string; webUrl?: string; webPageUrl?: string; defaultBranch?: string }>;
    if (!items.length) return NO_REPO;
    const selected = Array.isArray(src?.selected) ? src!.selected.map(String) : [];
    // 挑选清单为空：pick 模式 = 未挑选任何仓库；其余为「全部」语义（与 mergeIntoSelected 一致）
    const picked = selected.length
      ? items.filter(r => r.id != null && selected.includes(prefix + String(r.id)))
      : (src?.locator?.mode === 'pick' ? [] : items);
    if (!picked.length) return NO_REPO;
    const label = kind === 'gitlab' ? 'GitLab' : kind === 'codearts' ? 'CodeArts' : kind === 'gitea' ? 'Gitea' : kind === 'forgejo' ? 'Forgejo' : 'Codeup';
    let scope: RepoScope | null = null;
    if (req) {
      try {
        const fp = await analyzeRepoFootprint(projectId, req.title, req.description);
        scope = fp.narrowed
          ? {
            narrowed: true, allInvolved: fp.allInvolved, reason: null,
            repos: fp.repos.map(r => ({ repoId: r.repoId, tier: r.tier })), excluded: fp.excluded,
          }
          : { narrowed: false, allInvolved: false, reason: fp.reason || '未能完成代码图谱定位', repos: [], excluded: [] };
      } catch {
        scope = { narrowed: false, allInvolved: false, reason: '未能完成代码图谱定位', repos: [], excluded: [] };
      }
    }
    return renderRepoContext({ items: picked, prefix, label, scope });
  } catch {
    return ''; // 仓库上下文是加分项：读取失败不阻塞下发
  }
}

/** 项目绑定流水线的定位上下文（单 Agent 下发与团队派发共用）：
 *  只带公开定位字段（流水线名/id/最近运行状态/Jenkins Job 地址），绝不携带任何凭证。
 *  未绑定/挑选为空 → 明确提示 Agent 自建流水线；读取失败返回空串，不阻塞下发。 */
export async function buildPipelineContext(projectId: number): Promise<string> {
  const NO_PIPELINE = '【项目绑定流水线】当前项目没有绑定流水线，如需构建/部署请自行创建流水线。';
  try {
    const src = await queryOne<{ provider: string; locator: Record<string, unknown> | null; selected: unknown[] }>(
      'SELECT provider, locator, selected FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'cicd']);
    const provider = String(src?.provider ?? '').trim();
    if (!provider) return NO_PIPELINE;
    // 实例名 → 系统类型：优先集成登记的 key，其次命名约定，再按快照形状兜底（{jobs:[…]}=Jenkins，数组=Flow/CodeArts）
    const registered = (await listIntegrations()).find(x => x.name === provider)?.key;
    const kind = registered === 'jenkins' || registered === 'codearts' || registered === 'flow'
      ? registered
      : (provider.startsWith('jenkins') ? 'jenkins' : provider.startsWith('codearts') ? 'codearts' : 'flow');
    // CodeArts 流水线快照与代码库快照分 key 存放（<实例名>:pipelines），避免同实例互相覆盖
    const snap = await getSnapshot(kind === 'codearts' ? provider + ':pipelines' : provider);
    const isJenkins = kind === 'jenkins'
      || (!Array.isArray(snap?.data) && Array.isArray((snap?.data as { jobs?: unknown[] } | undefined)?.jobs));
    const isCodeArts = kind === 'codearts'
      || (Array.isArray(snap?.data) && (snap!.data as Array<Record<string, unknown>>).some(x => x && (x.kind === 'pipeline' || x.kind === 'build')));
    const selected = Array.isArray(src?.selected) ? src!.selected.map(String) : [];
    const pickEmpty = src?.locator?.mode === 'pick';
    const MAX = 8;
    // Jenkins 快照形如 { jobs: [...] }，前端 id = Job 名（无前缀）；Flow = 'flow-<id>'；CodeArts = 'ca-p-*' / 'ca-b-*'
    const items: Array<{ id: string; name: string; note: string; url?: string }> = isJenkins
      ? (((snap?.data as { jobs?: Array<{ name?: string; url?: string }> } | undefined)?.jobs) ?? [])
        .filter(j => j.name)
        .map(j => ({ id: String(j.name), name: String(j.name), note: 'Jenkins Job', url: j.url || '' }))
      : isCodeArts
        ? ((Array.isArray(snap?.data) ? snap!.data : []) as Array<{ kind?: string; id?: string; name?: string; status?: string; webUrl?: string }>)
          .filter(p => p && p.id != null)
          .map(p => {
            const kindLabel = p.kind === 'build' ? '构建任务' : '流水线';
            return {
              id: (p.kind === 'build' ? 'ca-b-' : 'ca-p-') + String(p.id),
              name: p.name || 'id=' + p.id,
              note: 'CodeArts ' + kindLabel + ' id=' + p.id + (p.status ? '，最近运行 ' + p.status : ''),
              url: p.webUrl || '',
            };
          })
        : ((Array.isArray(snap?.data) ? snap!.data : []) as Array<{ pipelineId?: number; name?: string; status?: string }>)
          .filter(p => p.pipelineId != null)
          .map(p => ({
            id: 'flow-' + String(p.pipelineId),
            name: p.name || 'id=' + p.pipelineId,
            note: `Flow id=${p.pipelineId}` + (p.status ? `，最近运行 ${p.status}` : ''),
          }));
    // 挑选清单为空：pick 模式 = 未挑选任何流水线；其余为「全部」语义（与 buildRepoContext 一致）
    const picked = selected.length
      ? items.filter(p => selected.includes(p.id))
      : (pickEmpty ? [] : items);
    if (!picked.length) return NO_PIPELINE;
    const lines = picked.slice(0, MAX).map(p =>
      `- ${p.name}（${p.note}）` + (p.url ? `\n  地址：${p.url}` : ''));
    if (picked.length > MAX) lines.push(`- …（其余 ${picked.length - MAX} 条流水线略）`);
    return [
      '【项目绑定流水线】构建/部署优先使用这些流水线；触发请使用你已配置的 CI/CD 工具（MCP/CLI），本任务不携带凭证。',
      ...lines,
    ].join('\n');
  } catch {
    return ''; // 流水线上下文是加分项：读取失败不阻塞下发
  }
}

/** 项目云资源（阿里云基础设施）的定位上下文（单 Agent 下发与团队派发共用）：
 *  只带公开定位字段（类型/实例 id/地域/规格/连接方式/连接地址/IP），登录凭证一律不随任务下发。
 *  连接方式语义（REQ-2026-1011）：ecs/rds/acr/ack 标注私网/公网，连接地址即所选方式对应地址；
 *  云手机/VPC 的 connection_type 为占位默认，不输出连接方式行。
 *  未导入云资源返回空串（基础设施涉及费用，不指示 Agent 自行开通）；读取失败同样返回空串。 */
export async function buildCloudResourceContext(projectId: number): Promise<string> {
  try {
    const rows = await listProjectResources(projectId);
    if (!rows.length) return '';
    const LABEL: Record<string, string> = {
      ecs: 'ECS 云服务器', rds: 'RDS 云数据库', acr: 'ACR 容器镜像',
      ack: 'K8S(ACK) 托管集群', vpc: 'VPC 专有网络', cloudphone: '无影云手机',
    };
    const MAX = 8;
    const lines = rows.slice(0, MAX).map(r => {
      const head = [LABEL[r.resourceType] || r.resourceType, r.instanceId,
        r.region && `地域 ${r.region}`, r.spec && `规格 ${r.spec}`].filter(Boolean).join('，');
      // 连接方式仅对四类直连资源有语义（云手机/VPC 占位默认不展示）
      const connAware = r.resourceType === 'ecs' || r.resourceType === 'rds' || r.resourceType === 'acr' || r.resourceType === 'ack';
      const isPrivate = r.connectionType === 'private';
      const detail = [
        connAware && `连接方式 ${isPrivate ? '私网（VPC 内网）' : '公网'}`,
        // ECS 的 endpoint 即所选方式对应 IP，避免与 publicIp/privateIp 重复展示
        r.endpoint && !(r.resourceType === 'ecs' && r.endpoint === (isPrivate ? r.privateIp : r.publicIp))
          && `${r.resourceType === 'vpc' ? '交换机' : connAware ? (isPrivate ? '连接地址（私网）' : '连接地址（公网）') : '连接地址'} ${r.endpoint}`,
        r.publicIp && `公网 IP ${r.publicIp}`,
        r.privateIp && `私网 IP ${r.privateIp}`,
        r.vpcId && r.resourceType !== 'vpc' && `所属 VPC ${r.vpcId}`,
        r.credential && '登录凭证已由平台托管（不随任务下发）',
      ].filter(Boolean).join('；');
      return `- ${r.name || r.instanceId}（${head}）` + (detail ? `\n  ${detail}` : '');
    });
    if (rows.length > MAX) lines.push(`- …（其余 ${rows.length - MAX} 项资源略）`);
    return [
      '【项目云资源】部署/运行环境优先使用这些项目已导入的阿里云资源；登录/连接凭证不随任务下发，需要访问时使用你已配置的工具或走人工授权。'
        + '请按标注的连接方式访问对应地址：私网资源使用私网/内网地址（平台与 Agent 团队同 VPC），公网资源使用公网地址；不要对私网资源尝试公网访问。',
      ...lines,
    ].join('\n');
  } catch {
    return ''; // 云资源上下文是加分项：读取失败不阻塞下发
  }
}

/** 组装下发 prompt：只带需求文本与仓库/流水线/云资源公开定位信息，绝不携带任何凭证。
 *  REQ-2026-1569（B11）：multi 在 cloudCtx 之后、【描述】之前注入【多轮执行上下文】段（预算 2500）；
 *  single 零注入。导出供续轮 solo 通道复用（仅加 export）。
 *  项目上下文包 P1（设计 §2.3/§2.4）：cloudCtx 之后注入项目上下文段（单兵预算：概况/在途各 ≤800，
 *  合并 ≤1600；entryId=null → 依赖/足迹/兄弟单元跳过）；slice(0,8000) 盲截改为预算分配器
 *  （未超限逐字节一致；超限保描述/验收，配额 2500/1500 clip，可选段按优先级从低到高整段丢弃）。 */
export async function buildPrompt(req: RequirementDto, extra?: string): Promise<string> {
  const [repoCtx, pipeCtx, cloudCtx] = await Promise.all([
    buildRepoContext(req.projectId, req), buildPipelineContext(req.projectId), buildCloudResourceContext(req.projectId),
  ]);
  // REQ-2026-1603（D2）：轮次段注入改轮次行驱动——最新轮存在且 pending/failed（即本轮）才注入；
  // single 无轮次行不注入（输出逐字节不变）；legacy multi 同条件覆盖
  let roundSection = '';
  const latestRound = await getLatestRound(req.id);
  if (latestRound && (latestRound.status === 'pending' || latestRound.status === 'failed')) {
    roundSection = buildRoundPromptSection(Number(latestRound.round_no), latestRound.input_snapshot);
  }
  // REQ-2026-1724（D7 additive）：头部【优先级】读最新轮确认版优先级（缺省继承 req.priority，legacy 逐字不变）
  const effectivePriority = latestRound?.input_snapshot?.confirmed?.priority ?? req.priority;
  // 项目上下文包 P1：单兵无队列条目（entryId=null）；失败 → 空串零注入，绝不阻塞下发
  const projectSection = await buildProjectContextSection(req.projectId, req.id, null, SOLO_SECTION_BUDGETS).catch(() => '');
  // 项目上下文包 P2：项目档案综述（无档案零注入；单兵无任务文件空间，仅 inline 段）
  const profile = await loadProfileForDispatch(req.projectId).catch(() => null);
  const profileSection = profile?.summary ?? '';
  const sections: BudgetSection[] = [
    { key: 'header', required: true, text: [
      '你是「黑灯产线」的执行 Agent。请执行下面这条研发需求。',
      `【需求】${req.code} ${req.title}`,
      `【项目】${req.projectName || '默认项目'}`,
      `【优先级】${effectivePriority}`,
    ].join('\n') },
    { key: 'repoCtx', text: repoCtx, priority: SECTION_PRIORITY.repoCtx, label: '项目绑定代码库' },
    { key: 'pipeCtx', text: pipeCtx, priority: SECTION_PRIORITY.pipeCtx, label: '项目绑定流水线' },
    { key: 'cloudCtx', text: cloudCtx, priority: SECTION_PRIORITY.cloudCtx, label: '项目云资源' },
    // 项目上下文包 P1：项目概况 + 在途需求（空串零注入，输出与基线逐字节一致）
    { key: 'projectSection', text: projectSection, priority: SECTION_PRIORITY.projectSection, label: '项目上下文' },
    // 项目上下文包 P2：项目档案综述（空串零注入）
    { key: 'profileSection', text: profileSection, priority: SECTION_PRIORITY.profileSection, label: '项目档案' },
    { key: 'round', text: roundSection, priority: SECTION_PRIORITY.round, label: '多轮执行上下文' },
    { key: 'description', required: true, text: '【描述】\n' + (htmlToText(req.description) || '（无）') },
    { key: 'acceptance', required: true, text: '【验收标准】\n' + (htmlToText(req.acceptance) || '（无）') },
    { key: 'constraints', required: true, text: [
      '【约束】',
      '1) 不输出、不写入、不提交任何凭证（AK/SK、Token、密码、API Key）。',
      '2) 不修改平台目录（$DSH_HOME/tasks、$DSH_HOME/sessions* 等）。',
      '3) 不访问与本需求无关的外部服务。',
      '4) 无法完成时如实说明阻塞点，不要伪造成功。',
      '5) 如需 git 提交/推送，先停在「待授权」，不要自行 push。',
    ].join('\n') },
    { key: 'extra', required: true, text: extra?.trim() ? '【补充要求】\n' + extra.trim() : '' },
    { key: 'output', required: true, text: [
      '【输出格式】',
      '1. 结论（完成/部分完成/阻塞）',
      '2. 改动文件清单',
      '3. 执行的测试命令与结果',
      '4. 风险与待人工确认项',
      // REQ-2026-1047：改前/改后对比交付契约（单兵链路；回复末尾 heideng-comparison 围栏块 → 终态解析写 comparison 列）
      '5. 改前/改后对比交付（无对比数据则不附块）：\n' + COMPARISON_CLAUSE,
    ].join('\n') },
  ];
  return assembleWithBudget(sections, 8000, { description: 2500, acceptance: 1500 });
}

/** 下发目标是否为项目已导入团队的 LEADER（HD-BUG-005 team 链路判定）。
 *  REQ-2026-1545（设计 §2.2/§4.2）：由首团队布尔判定升级为全团队归属解析——
 *  resolveLeaderTeamRow 按导入序（ORDER BY id）扫描全部已导入团队，首个 LEADER 命中 wins
 *  （LEADER 身份优先于 WORKER）；命中返回归属团队，未命中 null = 单兵目标 */
async function leaderTeamOf(projectId: number, agentId: string): Promise<{ teamId: string; teamName: string } | null> {
  const row = await resolveLeaderTeamRow(projectId, agentId);
  return row ? { teamId: row.team_id, teamName: row.team_name } : null;
}

/** 下发结果判别联合（HD-BUG-005）：
 *  team = 目标为团队 LEADER，已走 AgentTeams Task 队列同源链路（enqueueRequirement）；
 *  agent = 非 LEADER 单兵，AG-UI 后台执行（现状保留）。 */
export type DispatchResult =
  | { mode: 'team'; taskId: string | null; entry: QueueEntryDto; forwarded: boolean; requirement: RequirementDto }
  | { mode: 'agent'; prepared: PreparedAgentTask; requirement: RequirementDto };

/** 准备下发：目标为团队 LEADER → 入队（与 /send-team 同源，队首立即创建 workspace Task）；
 *  否则落 running 任务、写 dispatched 事件、需求 review→dev，返回 AG-UI 运行上下文。
 *  team 模式忽略 timeoutMs/extraPrompt（团队任务由 30s 队列轮询长期监控）。
 *  REQ-2026-1545（设计 §2.2/§4.1）：opts 增 teamId（前端整组选择/组内 TL 条目）——
 *  显式 teamId 权威指定目标团队（agentId 缺省取该团队 TL；该团队普通成员 → 单兵；
 *  非该团队成员/团队未导入 → 422）；无显式 teamId 走 resolveAgent + 全团队 LEADER 裁决。 */
export async function dispatchRequirement(idOrCode: string, opts: {
  agentId?: string; teamId?: string; instance?: string; timeoutMs?: number; extraPrompt?: string;
  /** REQ-2026-1733（设计 §8.3，additive）：流程定义 id——与 teamId/agentId 互斥（同传 422）；
   *  流程模式入队走编排引擎（长流程无单一任务号，taskId 省略），响应形状不变（202 + 队列条目） */
  workflowDefinitionId?: number;
  /** REQ-2026-1764（设计 D4.2，additive）：下发操作者（路由传会话用户；缺省 system） */
  operator?: AuditActor;
  // REQ-2026-1603（契约①/§3.2）：executionMode/scope/authorization 三键退役（旧客户端传键被 zod 剥离静默忽略）；
  // 轮次声明缺省 implement/双 false 由 resolveRoundForDispatch 缺省承载（语义不变）
}): Promise<DispatchResult> {
  // REQ-2026-1733（§8.3）：流程与团队/单兵目标互斥——纯入参校验先于一切 DB 读取（同传 422）
  if (opts.workflowDefinitionId != null && (opts.teamId?.trim() || opts.agentId?.trim())) {
    throw new AdapterError('流程下发与团队/单兵目标互斥，请只选择一种下发方式');
  }
  const row = await requireRequirement(idOrCode);
  const req = toDto(row);
  if (req.status !== 'review' && req.status !== 'dev') {
    throw new AdapterError(`需求当前为「${STATUS_LABEL[req.status] || req.status}」，只有待评审/研发中的需求可以下发执行`);
  }
  const running = await queryOne<{ id: number }>(
    'SELECT id FROM agent_task WHERE requirement_id = $1 AND status = $2', [req.id, 'running']);
  if (running) throw new AdapterError(`该需求已有执行中的任务（#${running.id}），请等待完成后再下发`);

  // REQ-2026-1603（D2）：轮次预检泛化为轮次行驱动（legacy multi || 存在轮次行；single 无轮次行行为逐字不变）。
  // 模式切换应用块移除（E-RND-20 退役）；顺序：状态门禁 → running 检查 → 轮次预检 → 目标解析
  const roundDriven = req.executionMode === 'multi' || (await hasRoundRows(req.id));
  if (roundDriven) {
    const latest = await getLatestRound(req.id);
    if (latest && (latest.status === 'pending' || latest.status === 'running')) {
      throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮），不能重复下发`);
    }
    if (row.awaiting_confirm_since) {
      throw new AdapterError('多轮需求待确认中，请使用「继续执行下一轮」或「确认需求完成」');
    }
  }

  // REQ-2026-1733（设计 §3/§8.3）：流程模式——入队走编排引擎（定义校验/互斥在 enqueueRequirement），
  // 不做 resolveAgent 目标裁决（节点目标由流程定义承载，派发时引擎硬校验）；
  // 响应 mode=team 形状不变：taskId 仅首节点立即派发成功时非空（长流程无单一任务号，排队/决策等待时省略）
  if (opts.workflowDefinitionId != null) {
    let r: Awaited<ReturnType<typeof enqueueRequirement>>;
    try {
      r = await enqueueRequirement(String(req.id), { workflowDefinitionId: opts.workflowDefinitionId, ...(opts.operator ? { operator: opts.operator } : {}) });
    } catch (e) {
      // 入队失败轮次收敛挂点与 team 模式同口径（流程需求 single 无轮次行，零写点）
      if (roundDriven) await convergeRoundDispatchFailed(req.id).catch(() => undefined);
      throw e;
    }
    return {
      mode: 'team', taskId: r.taskId ?? null, entry: r.entry, forwarded: r.forwarded,
      requirement: toDto((await findRequirement(String(req.id)))!),
    };
  }

  let agentId: string;
  let instance: string;
  let teamTarget: { teamId: string } | null;
  // REQ-2026-1545（设计 §2.2 自测补充）：单兵目标归属团队的 ws/region（跨工作空间端点定位用；
  // 缺省 null → prepareAgentTask 回落项目上下文首团队 ws，既有行为不变）
  // REQ-2026-1558（设计 §3.2 C20）：soloWs 扩展 team_id/instance（执行行绑定 best-effort 消费）
  let soloWs: { region: string; workspace_id: string; team_id: string; instance: string } | null = null;
  const explicitTeamId = opts.teamId?.trim() || undefined;
  if (explicitTeamId) {
    // 显式目标团队（设计 §4.1 组合语义表）：轻量行校验（不要求 Matrix 凭证——凭证在派发时解析）
    const teamRow = await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string; members: { agents?: Array<{ agentId?: string; teamRole?: string }> } | null }>(
      'SELECT team_id, team_name, instance, region, workspace_id, members FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [req.projectId, explicitTeamId]);
    if (!teamRow) throw new AdapterError('指定团队未导入：请先在「Agent 管理」导入该团队');
    const members = teamRow.members?.agents ?? [];
    const explicitAgent = opts.agentId?.trim();
    if (explicitAgent) {
      const m = members.find(a => a.agentId === explicitAgent);
      if (!m) {
        throw new AdapterError(`目标智能体「${explicitAgent}」不是团队「${teamRow.team_name}」的成员，无法下发；请在下发弹窗中选择该团队的成员`);
      }
      // 该团队 TL → 团队执行；普通成员 → 单兵（teamId 不参与单兵执行，设计 §4.1）
      teamTarget = m.teamRole === 'LEADER' ? { teamId: teamRow.team_id } : null;
      if (!teamTarget) soloWs = { region: teamRow.region, workspace_id: teamRow.workspace_id, team_id: teamRow.team_id, instance: teamRow.instance };
      agentId = explicitAgent;
      instance = teamRow.instance;
    } else {
      const leader = members.find(a => a.teamRole === 'LEADER' && a.agentId);
      if (!leader?.agentId) throw new AdapterError('Agent 团队未配置 TL（LEADER 智能体）');
      teamTarget = { teamId: teamRow.team_id };
      agentId = leader.agentId;
      instance = teamRow.instance;
    }
  } else {
    // 无显式 teamId：resolveAgent（E1/E2 门禁 + 绑定优先 + 首团队 TL 自动回落不变）
    // 返回 additive teamId = 全团队 LEADER 裁决归属（§4.2）；单兵目标 null
    const resolved = await resolveAgent(req.projectId, opts.agentId, opts.instance);
    agentId = resolved.agentId;
    instance = resolved.instance;
    teamTarget = resolved.teamId ? { teamId: resolved.teamId } : null;
    if (!teamTarget) {
      // 单兵目标：项目内按导入序取成员归属团队（与 workspaceByAgent 同 containment 口径，项目隔离）
      // REQ-2026-1558（C20）：扩展 team_id/instance（执行行绑定 best-effort；唯一命中才填，否则 NULL）
      soloWs = await queryOne<{ region: string; workspace_id: string; team_id: string; instance: string }>(
        'SELECT region, workspace_id, team_id, instance FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id LIMIT 1',
        [req.projectId, JSON.stringify({ agents: [{ agentId }] })]) ?? null;
    }
  }

  // 团队 LEADER 目标：收敛到 AgentTeams Task 队列链路（不再 AG-UI 直调 TL 导致 run 挂起）；
  // REQ-2026-1545：入队即落目标团队归属（team_id/team_name），任务创建在该团队而非恒首团队
  if (teamTarget) {
    // REQ-2026-1603（D2/§3.2）：轮次解析挂点改轮次行驱动——入队前固化缺省声明（implement/双 false 由
    // resolveRoundForDispatch 缺省承载；enqueueRequirement 内 ensureNextRound 幂等复用该 pending 轮）
    if (roundDriven) {
      await resolveRoundForDispatch(req.id, req.projectId, 'team');
    }
    let r: Awaited<ReturnType<typeof enqueueRequirement>>;
    try {
      r = await enqueueRequirement(String(req.id), { teamId: teamTarget.teamId, ...(opts.operator ? { operator: opts.operator } : {}) });
    } catch (e) {
      // REQ-2026-1569：入队失败（drain/重复入队竞态等）→ G4 收敛未绑定 pending 轮（守卫限定最新 pending 且 task_id IS NULL，
      // 并发胜者已绑定/已 running 时 0 行幂等跳过），防孤儿活跃轮次阻塞后续下发
      if (roundDriven) await convergeRoundDispatchFailed(req.id).catch(() => undefined);
      throw e;
    }
    return {
      mode: 'team', taskId: r.taskId ?? null, entry: r.entry, forwarded: r.forwarded,
      requirement: toDto((await findRequirement(String(req.id)))!),
    };
  }

  // REQ-2026-1603（D2/§3.2）：单兵轮次解析改轮次行驱动（首发创建/失败重试复用当前轮；single 无轮次行零调用）
  let round: RoundRow | undefined;
  if (roundDriven) {
    round = await resolveRoundForDispatch(req.id, req.projectId, 'solo');
  }
  let prep: PreparedAgentTask;
  try {
    prep = await prepareAgentTask({
      agentId, instance, requirementId: req.id, projectId: req.projectId,
      timeoutMs: opts.timeoutMs, prompt: await buildPrompt(req, opts.extraPrompt),
      // REQ-2026-1545：单兵目标归属团队 ws（跨工作空间端点定位；缺省回落项目上下文，现状不变）
      workspaceId: soloWs?.workspace_id, region: soloWs?.region,
    });
  } catch (e) {
    // REQ-2026-1569：prepare 失败 → G4 收敛轮次 failed + round_failed 事件，原样上抛 422
    //（重新下发经 resolveRoundForDispatch 复用该 failed 轮，attempt+1，不增轮号）
    if (round) await convergeRoundDispatchFailed(req.id).catch(() => undefined);
    throw e;
  }
  // REQ-2026-1569（B7）：单兵尾部三语句提取助手（语句逐字搬移，原序调用；single/multi 共用）
  await dispatchSoloPrepared({ requirementId: req.id, projectId: req.projectId, agentId, instance, prep, soloWs, ...(opts.operator ? { operator: opts.operator } : {}) });
  // REQ-2026-1569：G1 绑定轮次（multi；round_dispatched 事件仅命中 rowCount=1 时写）
  if (round) await bindRoundTask(req.id, String(prep.taskId), null);
  return { mode: 'agent', prepared: prep, requirement: toDto((await findRequirement(String(req.id)))!) };
}

/** REQ-2026-1569（B7）：单兵下发尾部三语句（UPDATE dev / dispatched 事件 / appendExecution）——
 *  自 dispatchRequirement 逐字搬移为导出助手（语句文本/顺序/参数零变化），供续轮 solo 通道复用。
 *  REQ-2026-1474：补写开始时刻 sent_at=NOW()（与状态置 dev 同一条 UPDATE 原子写入；
 *  多次下发覆盖为最近一次派发时刻，与团队链路 markRequirementSent 口径统一） */
export async function dispatchSoloPrepared(input: {
  requirementId: number; projectId: number; agentId: string; instance: string;
  prep: PreparedAgentTask;
  soloWs: { region: string; workspace_id: string; team_id: string | null; instance: string } | null;
  /** REQ-2026-1764（设计 D4.7，additive）：单兵派发操作者（缺省 system） */
  operator?: AuditActor;
}): Promise<void> {
  const { requirementId, projectId, agentId, instance, prep, soloWs } = input;
  await exec(
    "UPDATE requirement SET status = 'dev', agent_id = $1, agent_instance = $2, sent_at = NOW(), updated_at = NOW() WHERE id = $3",
    [agentId, instance, requirementId]);
  // REQ-2026-1764（设计 D4.7）：dispatched 事件 payload additive 补 operator
  await addEvent(requirementId, 'dispatched', 'dev',
    `已下发至 ${prep.agentName}（任务 #${prep.taskId}）`,
    { taskId: prep.taskId, agentId, instance, operator: operatorPayload(input.operator ?? { kind: 'system', reason: 'solo-dispatch' }) });
  // REQ-2026-1508 H6：单兵执行历史追加（task_id=agent_task.id 文本，attempt 内部 MAX+1）；
  // team 模式分支（入队）不在此挂钩——团队历史由 markRequirementSent（H1）统一写入
  await appendExecution({
    requirementId, projectId, channel: 'solo', taskId: String(prep.taskId),
    // REQ-2026-1558（设计 §2.3 W-solo/C20/D8）：ac_instance=派发实例（=agent_task.instance，权威）；
    // ws/region/team_id=成员归属团队唯一命中 best-effort（缺失 NULL，部分绑定不参与团队路由）
    acInstance: instance,
    workspaceId: soloWs?.workspace_id ?? null,
    region: soloWs?.region ?? null,
    teamId: soloWs?.team_id ?? null,
  });
}

/** 后台执行已准备的下发，把结果写回需求时间线（不抛出到 HTTP 层） */
export async function runRequirementTask(prep: PreparedAgentTask): Promise<void> {
  const reqId = prep.requirementId;
  try {
    const task = await runPreparedAgentTask(prep);
    if (reqId != null) {
      if (task.status === 'success') {
        await addEvent(reqId, 'agent_success', null,
          `智能体「${task.agentName}」执行完成（${((task.durationMs ?? 0) / 1000).toFixed(1)}s）`,
          { taskId: task.id, runId: task.runId });
        // REQ-2026-1508 H7：单兵执行历史收敛 success（复盘任务 requirementId=NULL 不涉及）
        await finishExecution(reqId, 'solo', String(task.id), 'success');
        // REQ-2026-1603（D3/§2.3.2）：轮次成功收敛（G2 + round_completed 事件）返回命中标记；
        // 命中 → 需求 done（仅进行中五态可写，终态尊重）；single 无轮次行早退 false 零追加（现状逐字不变）
        const roundHit = await convergeRoundSuccessSolo(reqId, task).catch(() => false);
        if (roundHit) {
          await convergeRequirementDoneFromRound(reqId, String(task.id)).catch(() => undefined);
        }
      } else {
        await addEvent(reqId, 'agent_error', null,
          `智能体「${task.agentName}」执行失败：${task.error || '未知错误'}`, { taskId: task.id });
        // REQ-2026-1508 H7：单兵执行历史收敛 failed
        await finishExecution(reqId, 'solo', String(task.id), 'failed');
        // REQ-2026-1569（D9/B9）/1603（D2）：轮次失败收敛（G3 + round_failed 事件）；single 无轮次行零追加
        await convergeRoundFailed(reqId, String(task.id)).catch(() => undefined);
      }
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // HD-BUG-005 对账兜底：runPreparedAgentTask 的 catch 正常已回写 error；
    // 若该回写自身失败（如 DB 抖动）会遗留 running，此处幂等收敛（只改仍 running 的记录，不覆盖终态）
    await exec(
      "UPDATE agent_task SET status = 'error', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'running'",
      [msg, prep.taskId]).catch(() => undefined);
    if (reqId != null) {
      await addEvent(reqId, 'agent_error', null, `下发执行失败：${msg}`, { taskId: prep.taskId }).catch(() => undefined);
      // REQ-2026-1508 H7：兜底路径同样收敛单兵执行历史（守卫 UPDATE，已终态 0 行幂等跳过）
      await finishExecution(reqId, 'solo', String(prep.taskId), 'failed');
      // REQ-2026-1569（D9/B9）/1603（D2）：兜底路径轮次失败收敛（G3）；single 无轮次行零追加
      await convergeRoundFailed(reqId, String(prep.taskId)).catch(() => undefined);
    }
  }
}

/* ==================== REQ-2026-1521（UI-01 G3）：需求跟踪三分类统计 ====================
 * 设计 docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md §4.5。
 * 纯 DB 聚合、零远程零写入；分类口径与 §3.9 统计表逐字一致：
 *   dispatched=在途集合(sent/designing/dev/test/deploy)；review=status='review'；
 *   reviewed=EXISTS agent_review（任意状态，含复盘中）；active=dev+test+deploy。
 * counts 不受 tab/翻页影响（项目维度全量）；total=当前 tab 计数；列表按 id DESC。 */

export type RequirementTrackingTab = 'dispatched' | 'review' | 'reviewed';

export interface RequirementTrackingItem {
  id: number;
  code: string;
  title: string;
  status: string;
  /** 执行 Agent：单兵=需求 agent_id；团队=该团队 TL（LEADER）快照；无则 null。
   *  REQ-2026-1527：语义逐字保留（旧消费点兼容）；当前执行人改经 executor 字段分标 */
  agent: { agentId: string; name: string; role: string | null } | null;
  /** REQ-2026-1527：负责人（团队统筹）：团队通道=该团队 TL（LEADER）快照（team_name 匹配、缺省回落首团队）；
   *  单兵通道/无法定位团队=null */
  leader: { agentId: string; name: string; role: string | null } | null;
  /** REQ-2026-1527：当前执行人：单兵=需求 agent_id（与 agent 同源解析）；团队在途=执行人缓存经团队快照解析
   *  （agentId 优先、displayName 退化匹配）；缓存缺失/历史收敛/无任务=null */
  executor: { agentId: string; name: string; role: string | null; subTaskStatus: string | null } | null;
  /** REQ-2026-1527：待确认口径：团队任务在途（队列 sent 且有 team_task_id）但执行人缓存缺失 → true，
   *  前端据此显示「待确认」；其余情形恒 false（executor=null 显示「—」） */
  executorPending: boolean;
  /** 优先口径最新复盘（1498：running>success>error，同级最新）；无则 null */
  review: { reviewId: number; status: string } | null;
  updatedAt: string;
}

export interface RequirementTrackingResult {
  /** REQ-2026-1527：additive 增 inflight 键（六态 FILTER）；既有四键口径与数值零改动 */
  counts: { dispatched: number; review: number; reviewed: number; active: number; inflight: number };
  tab: RequirementTrackingTab;
  total: number;
  page: number;
  pageSize: number;
  items: RequirementTrackingItem[];
}

const TRACKING_DISPATCHED_STATUSES = ['sent', 'designing', 'dev', 'test', 'deploy'];

export async function listRequirementTracking(
  projectId: number, opts: { tab: RequirementTrackingTab; page: number; pageSize: number },
): Promise<RequirementTrackingResult> {
  const { tab, page, pageSize } = opts;
  // 分类条件（与 §3.9 口径逐字一致）
  const tabCond = tab === 'dispatched'
    ? "r.status IN ('sent','designing','dev','test','deploy')"
    : tab === 'review'
      ? "r.status = 'review'"
      : 'EXISTS (SELECT 1 FROM agent_review ar WHERE ar.requirement_id = r.id)';

  // counts：项目维度全量计数（不受 tab/翻页影响），单条 FILTER 聚合 SQL。
  // REQ-2026-1527（设计 §4.2）：追加 inflight 键（INFLIGHT_STATUSES 六态）；active FILTER 改由
  // ACTIVE_STATUSES 常量经占位符生成（值域不变）；dispatched/review/reviewed 三键逐字保留。
  // 单源 requirement 表（id 主键一行一需求，按 ID 去重天然保证）；队列行不参与计数
  const countsRow = await queryOne<{ dispatched: number; review: number; reviewed: number; active: number; inflight: number }>(
    "SELECT COUNT(*) FILTER (WHERE r.status IN ('sent','designing','dev','test','deploy'))::int AS dispatched, " +
    "COUNT(*) FILTER (WHERE r.status = 'review')::int AS review, " +
    'COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM agent_review ar WHERE ar.requirement_id = r.id))::int AS reviewed, ' +
    'COUNT(*) FILTER (WHERE r.status = ANY($2::varchar[]))::int AS active, ' +
    'COUNT(*) FILTER (WHERE r.status = ANY($3::varchar[]))::int AS inflight ' +
    'FROM requirement r WHERE r.project_id = $1',
    [projectId, ACTIVE_STATUSES, INFLIGHT_STATUSES]);
  const counts = {
    dispatched: Number(countsRow?.dispatched ?? 0),
    review: Number(countsRow?.review ?? 0),
    reviewed: Number(countsRow?.reviewed ?? 0),
    active: Number(countsRow?.active ?? 0),
    inflight: Number(countsRow?.inflight ?? 0),
  };
  const total = counts[tab];

  // 当前 tab 分页列表（id DESC）
  const rows = await query<{ id: string; code: string; title: string; status: string; agent_id: string | null; updated_at: string }>(
    'SELECT r.id, r.code, r.title, r.status, r.agent_id, r.updated_at FROM requirement r ' +
    'WHERE r.project_id = $1 AND ' + tabCond + ' ORDER BY r.id DESC LIMIT $2 OFFSET $3',
    [projectId, pageSize, (page - 1) * pageSize]);
  if (!rows.length) return { counts, tab, total, page, pageSize, items: [] };

  const ids = rows.map(r => Number(r.id));
  // 恒定三条批量 SQL（队列行 / 优先口径复盘 / 团队快照），空页已在上方短路
  const [queues, reviews, teams] = await Promise.all([
    query<{ requirement_id: string; status: string; team_task_id: string | null; team_id: string | null; team_name: string | null }>(
      'SELECT requirement_id, status, team_task_id, team_id, team_name FROM requirement_queue ' +
      'WHERE project_id = $1 AND requirement_id = ANY($2::bigint[])',
      [projectId, ids]),
    // 优先口径复盘（与 attachListBadges B 逐字同式：running>success>error，同级 id DESC）
    query<{ requirement_id: string; id: string; status: string }>(
      'SELECT DISTINCT ON (requirement_id) requirement_id, id, status ' +
      'FROM agent_review WHERE requirement_id = ANY($1::bigint[]) ' +
      "ORDER BY requirement_id, CASE status WHEN 'running' THEN 0 WHEN 'success' THEN 1 ELSE 2 END, id DESC",
      [ids]),
    query<{ team_id: string; team_name: string; members: { agents?: Array<{ agentId: string; name: string; teamRole: string; role?: string }> } }>(
      'SELECT team_id, team_name, members FROM project_agent_team WHERE project_id = $1 ORDER BY id',
      [projectId]),
  ]);
  const queueByReq = new Map(queues.map(q => [Number(q.requirement_id), q]));
  const reviewByReq = new Map(reviews.map(v => [Number(v.requirement_id), v]));
  // agentId→{name,role} 与团队行索引（REQ-2026-1545 设计 §2.7：team_id 精确优先 → team_name 次之 → 首团队兜底）
  const agentMap = new Map<string, { name: string; role: string | null }>();
  const teamById = new Map<string, typeof teams[number]>();
  const teamByName = new Map<string, typeof teams[number]>();
  for (const t of teams) {
    teamById.set(t.team_id, t);
    teamByName.set(t.team_name, t);
    for (const a of t.members?.agents ?? []) agentMap.set(a.agentId, { name: a.name, role: a.role ?? null });
  }
  const leaderOf = (t: typeof teams[number] | undefined) => t?.members?.agents?.find(a => a.teamRole === 'LEADER');

  const items: RequirementTrackingItem[] = rows.map(r => {
    const id = Number(r.id);
    let agent: RequirementTrackingItem['agent'] = null;
    // REQ-2026-1527（设计 §4.2）：负责人/当前执行人分标（additive；agent 字段口径逐字保留供旧消费点兼容）
    let leader: RequirementTrackingItem['leader'] = null;
    let executor: RequirementTrackingItem['executor'] = null;
    let executorPending = false;
    const q = queueByReq.get(id);
    if (r.agent_id) {
      // 单兵通道：需求 agent_id（团队成员快照解析名称/岗位；未命中回落 agentId）
      const m = agentMap.get(r.agent_id);
      agent = { agentId: r.agent_id, name: m?.name ?? r.agent_id, role: m?.role ?? null };
      // 单兵 executor 与 agent 同源解析；无团队统筹 → leader=null、subTaskStatus=null
      executor = { agentId: r.agent_id, name: m?.name ?? r.agent_id, role: m?.role ?? null, subTaskStatus: null };
    } else {
      // 团队通道（REQ-2026-1545 设计 §2.7）：team_id 精确匹配优先 → team_name 匹配次之 → 首团队兜底
      //（旧数据 team_id NULL 口径与现网逐字一致）。队列行带 team_task_id 为可定位团队的依据
      const team = q && q.team_task_id
        ? ((q.team_id && teamById.get(q.team_id)) || (q.team_name && teamByName.get(q.team_name)) || teams[0])
        : undefined;
      const leaderAgent = leaderOf(team);
      // agent 既有口径逐字保留：仅 sent/completed/failed 取 TL（cancelled 视同无队列行，REQ-2026-1468）
      if (q && q.team_task_id && ['sent', 'completed', 'failed'].includes(q.status) && leaderAgent) {
        agent = { agentId: leaderAgent.agentId, name: leaderAgent.name, role: leaderAgent.role ?? null };
      }
      // leader：团队在途/历史（队列 completed/failed/cancelled 历史行均保留 team_task_id/team_name）→ TL 快照；
      // 无队列行/无 team_task_id → 无法定位团队 → null
      if (leaderAgent) {
        leader = { agentId: leaderAgent.agentId, name: leaderAgent.name, role: leaderAgent.role ?? null };
      }
      // executor：仅团队在途（sent 且有 team_task_id）经执行人缓存只读解析（纯内存，零远程零写入）；
      // 缓存缺失 → executor=null 且 executorPending=true（前端「待确认」）；历史收敛条目不追溯（恒 null/false）
      if (q && q.status === 'sent' && q.team_task_id) {
        const obs = readTeamTaskExecutor(q.team_task_id);
        if (obs) {
          const members = team?.members?.agents ?? [];
          // agentId 优先、displayName 退化匹配团队快照（与 syncStageFromTask 同式）；未命中如实回落观测值
          const m = (obs.agentId ? members.find(a => a.agentId === obs.agentId) : undefined)
            ?? (obs.displayName ? members.find(a => a.name === obs.displayName) : undefined);
          executor = {
            agentId: m?.agentId ?? obs.agentId,
            name: m?.name ?? (obs.displayName || obs.agentId),
            role: m?.role ?? null,
            subTaskStatus: obs.subTaskStatus,
          };
        }
        executorPending = executor === null;
      }
    }
    const v = reviewByReq.get(id);
    return {
      id, code: r.code, title: r.title, status: r.status,
      agent, leader, executor, executorPending,
      review: v ? { reviewId: Number(v.id), status: v.status } : null,
      updatedAt: new Date(r.updated_at).toISOString(),
    };
  });
  return { counts, tab, total, page, pageSize, items };
}
