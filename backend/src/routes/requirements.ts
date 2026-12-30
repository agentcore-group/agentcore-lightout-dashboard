import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { randomUUID } from 'node:crypto';
import { AdapterError } from '../domain/ports';
import {
  createRequirement, deleteRequirement, dispatchRequirement, findRequirement, getRequirementDetail, listRequirements,
  listRequirementTracking, runRequirementTask, transitionRequirement, updateRequirement, STATUS_LABEL,
  listRequirementsKanban, // REQ-2026-1540：看板只读聚合（additive）
  listRequirementTeamOptions, // REQ-2026-1568：执行团队选项只读端点（additive）
} from '../services/requirement-service';
import { getProject } from '../services/project-service';
import { listAgentTasks } from '../services/agent-task-service';
import {
  getDraftDtoAsync, startDraft, cancelDraftAsync, DrafterMissingError,
  validateDraftImages, DraftImageInvalidError, type DraftImageInput,
} from '../services/requirement-draft-service';
import { advanceProject } from '../services/queue-advance';
import { enqueueRequirement } from '../services/queue-enqueue';
// REQ-2026-1764（设计 D2/D4）：写请求语义标注 + 队列/下发操作者透传
import { annotateAudit, userActor } from '../services/audit-service';
import { convergeRoundDoneOnCancel } from '../services/queue-monitor';
// REQ-2026-1569：多轮次执行端点（续轮/确认完成 legacy 保留；轮次全量）
// REQ-2026-1603：继续修改端点（continue-modify，契约见设计 §3.1）
// REQ-2026-1604（§1.4/§1.5）：轮次列表瘦身（?view=summary）/单轮详情按需/累计统计聚合（只读）
import {
  continueModifyRequirement, continueRound, confirmRequirementDone, listRoundDtos,
  listRoundListEntries, getRoundDto, loadRoundDataContext,
} from '../services/requirement-round-service';
import { getRoundStats } from '../services/requirement-round-stats-service';
// REQ-2026-1683：轮级交付证据聚合（只读，契约 §1.1；独立服务，枢纽零改动）
import { getRoundEvidence } from '../services/round-evidence-service';
// REQ-2026-1760：任意两轮范围变更对照（只读，设计 §2/§3；独立服务，枢纽零改动）
import { getRoundCompare } from '../services/requirement-round-compare-service';
// REQ-2026-1708：交付产物聚合/预览/下载/打包（只读，契约 §3；独立服务，枢纽零改动）
import {
  getRequirementDeliverables, getDeliverableContent, buildDeliverablesZip,
} from '../services/requirement-deliverables-service';
// REQ-2026-1725：交付成果聚合/单项重试/仓库文档内容/跨来源打包（只读，契约 §4；既有三端点零改动）
import {
  getDeliverablesAggregate, getAggregateItemStatus, getRepoDeliverableContent, buildAggregateZip,
} from '../services/requirement-deliverables-aggregate-service';
import { releaseDependenciesOnCancelledTarget } from '../services/requirement-dependency-service';
import {
  getRequirementTeamTask, getRequirementTaskComparison, getRequirementTaskComparisonImage,
  getRequirementBlockedDetail, submitRequirementBlockedAssist,
  assertRequirementTeamTaskOwned, // REQ-2026-1604（§1.6）：历史轮 taskId 归属校验（1558 W5 先例）
} from '../services/requirement-team-service';
// REQ-2026-1779：team-task 状态请求分段 Trace（HTTP 总耗时在路由层采集，服务层填充分段）
import { TeamTaskTrace, traceErrorCode } from '../services/team-task-trace';
// REQ-2026-1558（设计 §4）：执行观测查询（usage/logs/trace 三段五状态，绑定权威，只读）
// REQ-2026-1680（设计 §3/§5）：观测拆段——section=fast|slow|logs|trace 分段 + 详情 ?include=obsFast,roundStats 并行嵌入
import {
  buildExecObservation, buildExecObservationFast, buildExecObservationSlow, buildExecObservationSection,
} from '../services/requirement-observation-service';
// REQ-2026-1646（设计 §1）：TL 直接沟通与任务干预（候选列表/消息发送/任务恢复，独立服务，1473 服务零改动）
import { getTlCandidates, sendTlMessage, resumeTlTask } from '../services/requirement-tl-comm-service';
// REQ-2026-1758：子任务指派回放（只读；事件分段/时长复算/乱序去重/分页/停用开关，独立服务，枢纽零改动）
import { getSubtaskReplay, subtaskReplayDisabled } from '../services/requirement-subtask-replay-service';
// REQ-2026-1653（D13/§8.2）：阻塞详情 additive leaseWait 块——路由层合并（requirement-team-service 零改动）
import { getLeaseWaitBlock } from '../services/lease-wait-service';
import { requestUser, requireProjectRole } from '../auth-context';
// REQ-2026-1682（实施规格 §3.1/§3.2）：个人视图筛选/排序参数解析 + 账号×项目视图偏好读写（additive）
import { parseSortParam } from '../domain/requirement-view-filter';
import {
  getRequirementViewPrefs, putRequirementViewPrefs, requirementViewPrefsBody,
} from '../services/requirement-view-prefs-service';
// REQ-2026-1601：上线非阻断提示信号（additive 可选字段；状态机/completed_at/时间线零改动）
import { isAppAccessMissing } from '../services/app-access-service';
import { forwardRequirement, validateForwardTarget } from '../services/requirement-forward-service';
import { forwardTargetBody } from './requirement-forward';
// REQ-2026-1515：视觉验收场景契约（additive）与语义校验错误 400 结构化（仿 AssetInvalidError 先例）
import { visualScenesBody } from '../services/visual-capture-receipt';
import { VisualSceneInvalidError } from '../services/visual-acceptance-service';
// REQ-2026-1761（设计 §2/§9）：批量就绪预检（只读，additive）——契约 zod 与组装服务单一来源；
// 提交路径（batch-send/dispatch/send-team）不消费本服务，预检结果不是放行凭证
import { getBatchPrecheck, precheckBody } from '../services/requirement-batch-precheck-service';

/** REQ-2026-1515：场景语义校验错误 → 400 结构化（detail 只含元数据，绝不携带文件内容/凭证） */
function visualSceneInvalidReply(e: VisualSceneInvalidError) {
  return {
    ok: false as const,
    detail: e.message,
    error: { code: e.code, sceneKey: e.sceneKey, reason: e.message },
  };
}

/* REQ-2026-1489：需求域项目级授权落点统一在路由层——
 * - 带 :projectId 的端点直接对路径项目门禁；带 :id/:idOrCode 的先定位需求取 project_id 再门禁；
 * - 「需求不存在」语义逐端点保持现状（GET 详情类 404；写类 AdapterError 422）；
 * - 先授权后业务校验（review-only/状态机等 422 语义不变）：浏览者对非 review 需求也得 403，不泄露需求状态；
 * - 服务层保持用户无关：Webhook 入库/队列 poller 自动派发等系统路径不经门禁，节奏零改动。 */

/**
 * 需求实体路由（Phase 1）：
 * - 本地需求 CRUD（创建即落库，编号由数据库序列生成）
 * - 下发执行：落 running 任务后 202 立即返回，AgentCore 在后台跑完再回写时间线
 * - 状态流转走服务端状态机，不允许跳级
 * - 外部需求仅经 Webhook（云效/Jira/TAPD）接收入库，无 pull 同步端点
 */

/** 富文本字段上限：描述/验收标准支持内联 base64 图片，单字段最多 12M 字符（约 9MB 图片） */
const MAX_RICH_TEXT = 12_000_000;
/** 创建/编辑请求体上限：满足两个富文本字段同时携带多张内联图片 */
const RICH_BODY_LIMIT = 30 * 1024 * 1024;

const createBody = z.object({
  title: z.string().trim().min(1, '需求标题不能为空').max(200),
  description: z.string().max(MAX_RICH_TEXT).default(''),
  acceptance: z.string().max(MAX_RICH_TEXT).default(''),
  priority: z.enum(['P0', 'P1', 'P2']).default('P2'),
  owner: z.string().max(64).default(''),
  /** REQ-2026-1507：创建时用户想法原文（纯文本 ≤2000 字；仅创建持久化，PATCH 不接受） */
  idea: z.string().max(2000).default(''),
  agentId: z.string().max(64).optional(),
  /** REQ-2026-1512：可选设计资料暂存集 id（创建弹窗上传后绑定并固定清单 v1；缺省 = 无资料，路径与现状一致） */
  assetSetId: z.number().int().positive().optional(),
  /** REQ-2026-1513：可选设计规范版本 id（显式选择，保存即锁定版本 ID+摘要；缺省/null = 不使用）。
   *  后端永不自行代入默认版本——默认漂移提示由前端负责（设计 D8/§8.3） */
  designSystemVersionId: z.number().int().positive().nullable().optional(),
  /** REQ-2026-1515：可选验收场景（缺省/空数组 = 无视觉验收；非空 = 保存即冻结 plan v1，设计 §8.2） */
  visualScenes: visualScenesBody.optional(),
  /** REQ-2026-1721（B，additive，设计 §3.4）：可选正文图片 id 清单（创建弹窗粘贴上传后收集；
   *  缺省 = 无正文图，路径与现状一致）。绑定以正文实际提取引用为权威，本清单并入取并集。 */
  bodyImageIds: z.array(z.number().int().positive()).max(100, '正文图片数量过多').optional(),
  /** 可选：创建成功后转发到外部需求平台的目标项目 */
  forward: forwardTargetBody.optional(),
  // REQ-2026-1603（契约①/§3.2）：executionMode 键退役——新需求恒写 'single'（服务层字面量）；
  // 旧客户端/外部调用方传 executionMode 被 zod 剥离静默忽略（成文兼容口径）；响应 DTO executionMode 键保留恒有
});

const patchBody = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(MAX_RICH_TEXT).optional(),
  acceptance: z.string().max(MAX_RICH_TEXT).optional(),
  priority: z.enum(['P0', 'P1', 'P2']).optional(),
  owner: z.string().max(64).optional(),
  /** REQ-2026-1513：「使用设计规范」三态——缺省 = 保持当前锁定；null = 显式不使用；数值 = （重）锁定。
   *  可编辑性仍由 requirementEditLock 硬校验（在队期间锁不可改，设计 D4/§5.4） */
  designSystemVersionId: z.number().int().positive().nullable().optional(),
  /** REQ-2026-1515：验收场景三态——缺省 = 保持；非空 = 全量替换冻结新版本；空数组 = 清除（墓碑，设计 §8.2） */
  visualScenes: visualScenesBody.optional(),
  // REQ-2026-1603（契约①/§3.2）：executionMode 键退役（E-RND-20 无触发路径；旧客户端传键被剥离）
}).refine(v => Object.keys(v).length > 0, { message: '至少提供一个要更新的字段' });

const dispatchBody = z.object({
  agentId: z.string().max(64).optional(),
  // REQ-2026-1545（设计 §4.1）：目标团队注册 id（前端整组选择/组内 TL 条目）；
  // 缺省走 resolveAgent + 全团队 LEADER 裁决；组合语义与权威分流以设计文档为准
  teamId: z.string().max(64).optional(),
  instance: z.string().max(32).optional(),
  timeoutMs: z.number().int().min(5000).max(600000).optional(),
  extraPrompt: z.string().max(2000).optional(),
  // REQ-2026-1733（设计 §8.3，additive）：流程定义 id——与 teamId/agentId 互斥（服务层同传 422）；
  // 流程模式 202 + 队列条目（长流程无单一任务号，taskId 省略）
  workflowDefinitionId: z.coerce.number().int().positive().optional(),
  // REQ-2026-1603（契约①/§3.2）：executionMode/scope/authorization 三键退役（旧客户端传键被剥离静默忽略）；
  // 轮次声明缺省 implement/双 false 由 resolveRoundForDispatch 缺省承载（语义不变）
});

/** REQ-2026-1733（设计 §8.3/§9.2，AC4）：批量下发请求体——单次编排提交（替代前端逐条循环）；
 *  requirementIds ≤50（前端同口径预检）；teamId | workflowDefinitionId 可选互斥（服务层同传 422）；
 *  缺省两者 = 首团队回落（send-team 现状语义） */
const batchSendBody = z.object({
  requirementIds: z.array(z.coerce.number().int().positive()).min(1, '请至少选择一条需求').max(50, '单次最多批量下发 50 条'),
  teamId: z.string().max(64).optional(),
  workflowDefinitionId: z.coerce.number().int().positive().optional(),
});

/** REQ-2026-1569（§3.1.1）：续轮请求体（冻结）——scope 必填；authorization 缺省双不授予，
 *  显式对象须两键齐全（缺键 400）；supplement 可空/缺省；teamId 仅 team 通道消费（solo 忽略） */
const roundContinueBody = z.object({
  supplement: z.string().trim().max(2000).optional(),
  scope: z.enum(['analysis', 'design', 'implement', 'verify']),
  authorization: z.object({
    write: z.boolean(),
    deploy: z.boolean(),
  }).default({ write: false, deploy: false }),
  teamId: z.string().max(64).optional(),
});

/** REQ-2026-1569（§3.1.2）：确认完成请求体——note 确认决策内容（可空；写 requirement_confirmed 事件 payload） */
const roundConfirmBody = z.object({
  note: z.string().trim().max(500).optional(),
});

/** REQ-2026-1603（§3.1 冻结）：继续修改请求体——opinion 必填富文本（可含内联 base64 截图），
 *  纯文本非空校验在服务层（E-RND-33）；acceptanceSupplement 可选（仅对本轮生效）；
 *  teamId/agentId 仅对应通道消费（显式更改执行目标，缺省 = 后端继承链权威解析） */
const roundContinueModifyBody = z.object({
  opinion: z.string().min(1, '修改意见不能为空').max(MAX_RICH_TEXT),
  acceptanceSupplement: z.string().max(MAX_RICH_TEXT).optional(),
  teamId: z.string().max(64).optional(),
  agentId: z.string().max(64).optional(),
});

/** REQ-2026-1724（§3 冻结）：continue-modify v2 additive 键（既有 opinion/acceptanceSupplement/teamId/agentId 保留；
 *  旧客户端不传 = legacy 路径）。任一 additive 键存在 → 服务端快照写 editorVersion:2 + 新键。 */
const roundContinueModifyBodyV2 = roundContinueModifyBody.extend({
  ideaImages: z.array(z.number().int().positive()).max(4).optional(),
  confirmed: z.object({
    title: z.string().trim().max(200).optional(),
    descriptionHtml: z.string().max(MAX_RICH_TEXT).optional(),
    suggestions: z.string().max(4000).optional(),
    acceptanceHtml: z.string().max(MAX_RICH_TEXT).optional(),
    priority: z.enum(['P0', 'P1', 'P2']).optional(),
  }).optional(),
  assetSetId: z.number().int().positive().optional(),
  bodyImageIds: z.array(z.number().int().positive()).max(100).optional(),
  clientToken: z.string().min(1).max(64).optional(),
});

const transitionBody = z.object({
  // REQ-2026-1740：online 并入 done——枚举补 'done'（原缺，sent/designing→done 既有边首次经公开端点可达）、
  // 移除 'online'（legacy 目标值由路由层授权后前置守卫 422 拒绝，见 transition 路由）
  to: z.enum(['dev', 'test', 'deploy', 'done', 'cancelled']),
  note: z.string().max(500).optional(),
});

/** AI 帮写草稿请求体上限（REQ-2026-1030 契约 §3.3）：4 张 × 4MiB base64 = 16MiB + JSON 结构开销 + idea，
 *  20MiB 留余量；对齐 RICH_BODY_LIMIT=30MB 先例收紧。超限 → Fastify 413 走全局 handler 既有中文透传 */
const DRAFT_BODY_LIMIT = 20 * 1024 * 1024;

/** AI 帮写草稿（HD-DRAFT-009 + REQ-2026-1030）：projectId 必填正整数；idea ≤2000 可空串（仅图起草）；
 *  images 结构层仅宽松数组校验——全部图片语义校验（项形态/张数/大小/mime/base64/组合）收敛
 *  validateDraftImages，保证任何图片类违反都走同一 DRAFT_IMAGE_INVALID 结构化错误体（契约 §3.1/§4.2）。
 *  REQ-2026-1717 §3.1：images 项 additive 允许可选 meta{bytes,width,height}（原图观测元数据，严格校验
 *  收敛服务层，违反复用 INVALID_ITEM）；zod 结构层与路由逻辑零改动 */
const draftBody = z.object({
  projectId: z.coerce.number().int().positive(),
  idea: z.string().trim().max(2000).default(''),
  images: z.array(z.unknown()).optional(),
  /** REQ-2026-1724（D2 additive）：起草模式（缺省 create；continue 须携带 requirementId） */
  mode: z.enum(['create', 'continue']).default('create'),
  requirementId: z.coerce.number().int().positive().optional(),
}).superRefine((v, ctx) => {
  if (v.mode === 'continue' && v.requirementId === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['requirementId'], message: 'mode=continue 必须携带 requirementId' });
  }
  if (v.mode !== 'continue' && v.requirementId !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['requirementId'], message: 'requirementId 仅 mode=continue 可传' });
  }
});
const draftIdParam = z.object({ draftId: z.string().min(1).max(64) });

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const idParam = z.object({ id: z.coerce.number().int().positive() });

/** REQ-2026-1521（UI-01 G3）：需求跟踪三分类查询——tab 缺省 dispatched；page≥1 缺省 1；
 *  pageSize 1..20 缺省 5（首页每类前 5 条）。校验失败抛 ZodError → 全局映射 400。 */
const trackingQuery = z.object({
  tab: z.enum(['dispatched', 'review', 'reviewed']).default('dispatched'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(20).default(5),
});

/** REQ-2026-1036（设计 §2.1）：分页参数 zod 校验——pageSize 白名单 10/20/50、page 正整数；
 *  校验失败抛 ZodError → 全局映射 400 {ok:false,detail}（中文消息固定）；
 *  status/q/limit 维持现状宽松解析语义，不纳入本 schema（兼容模式逐条不变） */
const REQ_PAGE_SIZES = [10, 20, 50];
const listPageQuery = z.object({
  page: z.coerce.number({ invalid_type_error: '页码必须为正整数' })
    .int('页码必须为正整数').min(1, '页码必须为正整数').optional(),
  pageSize: z.coerce.number({ invalid_type_error: '每页条数仅支持 10/20/50' })
    .int('每页条数仅支持 10/20/50')
    .refine(v => REQ_PAGE_SIZES.includes(v), '每页条数仅支持 10/20/50').optional(),
});

/** REQ-2026-1540（设计 §3.1/§3.4）：看板聚合查询 zod——q trim 后 ≤200 字（可缺省）；
 *  limit 正整数 1..1000、缺省 1000。校验失败抛 ZodError → 全局映射 400 {ok:false,detail}（中文消息） */
const kanbanQuery = z.object({
  q: z.string().trim().max(200, '搜索关键词过长（最多 200 字）').optional(),
  limit: z.coerce.number({ invalid_type_error: '看板卡片上限必须为正整数' })
    .int('看板卡片上限必须为正整数')
    .min(1, '看板卡片上限必须为正整数')
    .max(1000, '看板卡片上限最多 1000')
    .default(1000),
});

/** REQ-2026-1568（设计 §2.5 U3）：执行团队筛选查询 zod——kanbanQuery 同款先例；team trim 后 ≤128 字（可缺省）；
 *  ''=全部团队（缺省，零谓词 push）；'unassigned'=未分配团队保留字面量（§3.2）。
 *  校验失败抛 ZodError → 全局映射 400 {ok:false,detail}（中文消息） */
const teamQuery = z.object({
  team: z.string().trim().max(128, '执行团队名过长（最多 128 字）').optional(),
});

/** REQ-2026-1682（实施规格 §3.1.1）：个人视图筛选/排序查询 zod——owner 唯一合法值 me（会话登录名匹配，
 *  不接受客户端传入任意用户名）；stalledDays 整数 1..365；sort 白名单 <col>:<dir>（6 列 × asc/desc）。
 *  三参数与 team 一样不参与兼容/分页模式判定，两模式均生效；显式空串 = 非法值 400（与「缺省」区分；
 *  前端 qs() 跳过空值，正常路径不产生空串）。校验失败抛 ZodError → 全局映射 400 {ok:false,detail}（中文消息） */
const listViewQuery = z.object({
  owner: z.literal('me', { errorMap: () => ({ message: 'owner 参数仅支持 me' }) }).optional(),
  stalledDays: z.coerce.number({ invalid_type_error: '停滞天数须为 1..365 的整数' })
    .int('停滞天数须为 1..365 的整数').min(1, '停滞天数须为 1..365 的整数').max(365, '停滞天数须为 1..365 的整数').optional(),
  sort: z.string({ invalid_type_error: '排序参数非法（支持 id/title/status/owner/source/sentAt 的 asc/desc）' })
    .refine(v => parseSortParam(v) !== null, '排序参数非法（支持 id/title/status/owner/source/sentAt 的 asc/desc）').optional(),
});

export default async function requirementRoutes(app: FastifyInstance): Promise<void> {
  /* ---------- AI 帮写草稿（HD-DRAFT-009）：异步 202+draftId+轮询；内存态零 DDL、执行记录零污染 ---------- */

  /** 发起起草：zod 结构校验 → 图片语义校验（REQ-2026-1030）→ 同步预检（项目/byProject 工作空间/
   *  drafter 解析/快照端点/「用户×项目」单飞，REQ-2026-1605 §3）失败直接 4xx；通过后内存落 running 草稿并后台执行 AG-UI
   *  （固定 5 分钟超时），202 立即返回 draftId + traceId（REQ-2026-1605 §4.2 additive）。图片仅内存流转，不落记录/日志/事件 */
  app.post('/api/requirements/draft', { bodyLimit: DRAFT_BODY_LIMIT }, async (req, reply) => {
    const body = draftBody.parse(req.body ?? {});
    let images: DraftImageInput[];
    try {
      images = validateDraftImages(body.images, body.idea);
    } catch (e) {
      // REQ-2026-1030（契约 §4.2）：图片类校验违反 → 400 结构化 error 体（code+index+reason），
      // detail 中文用户可见且只含元数据（绝不携带 base64 内容）
      if (e instanceof DraftImageInvalidError) {
        return reply.code(400).send({
          ok: false,
          detail: e.message,
          error: { code: e.code, index: e.index, reason: e.reason },
        });
      }
      throw e;
    }
    // REQ-2026-1489：AI 帮写属需求写操作 → developer 级（图片 400 结构校验在前，授权先于起草预检）
    const user = requestUser(req);
    await requireProjectRole(user, body.projectId, 'developer');
    try {
      // REQ-2026-1605：传发起人 id（用户×项目单飞与取消所有权判定用，仅内存）
      // REQ-2026-1724（D2）：additive mode/requirementId（缺省 create 路径行为逐字不变）
      const r = await startDraft(body.projectId, body.idea, images, user.id, { mode: body.mode, requirementId: body.requirementId });
      reply.code(202);
      return { ok: true, draftId: r.draftId, status: 'running', traceId: r.traceId };
    } catch (e) {
      // REQ-2026-1016（契约 §4.1）：drafter 缺失 → 422 结构化 error 体（code+workspaceId+instance），
      // 供前端渲染一键创建入口；其余错误路径包络/语义零改动（HD-DRAFT-009 兼容）
      if (e instanceof DrafterMissingError) {
        return reply.code(422).send({
          ok: false,
          detail: e.message,
          error: { code: e.code, workspaceId: e.workspaceId, instance: e.instance },
        });
      }
      throw e;
    }
  });

  /** 轮询草稿：running/success/error 均 200；不存在/TTL 已清/服务已重启 → 404 引导重试。
   *  两段静态路径，与 GET /api/requirements/:idOrCode（单段）无路由冲突 */
  app.get('/api/requirements/draft/:draftId', async (req, reply) => {
    const { draftId } = draftIdParam.parse(req.params);
    const draft = await getDraftDtoAsync(draftId);
    if (!draft) {
      return reply.code(404).send({ ok: false, detail: '草稿不存在或已过期（服务可能已重启），请重新发起 AI 帮写' });
    }
    // REQ-2026-1489：草稿轮询按草稿所属项目门禁（404 优先于 403）
    await requireProjectRole(requestUser(req), draft.projectId, 'viewer');
    return { ok: true, draft };
  });

  /** REQ-2026-1605 §2：取消起草（幂等 200；命名先例 = requirement-queue cancel）。
   *  鉴权序与 GET 同口径：404（不存在/TTL/重启，文案逐字一致）优先于 403（developer 门禁）；
   *  所有权（仅发起人或管理员）在服务层 cancelDraft 判定（403 statusCode 透传通道）。
   *  running → 翻转 cancelled + AbortController 中断 AG-UI + 单飞占用立即释放（可立即重发 202）；
   *  已终态 → 无操作 {cancelled:false}。停机排水中允许取消（有助于在途收敛）；零 DB/事件写入。 */
  app.post('/api/requirements/draft/:draftId/cancel', async (req, reply) => {
    const { draftId } = draftIdParam.parse(req.params);
    const user = requestUser(req);
    const draft = await getDraftDtoAsync(draftId);
    if (!draft) {
      return reply.code(404).send({ ok: false, detail: '草稿不存在或已过期（服务可能已重启），请重新发起 AI 帮写' });
    }
    // 取消属写操作 → developer 级（admin 直通；404 优先于 403）
    await requireProjectRole(user, draft.projectId, 'developer');
    const result = await cancelDraftAsync(draftId, user);
    if (!result) {
      // 门禁期间记录被 TTL 清扫的竞态：与 GET 同口径 404
      return reply.code(404).send({ ok: false, detail: '草稿不存在或已过期（服务可能已重启），请重新发起 AI 帮写' });
    }
    return { ok: true, draftId, status: result.status, cancelled: result.cancelled };
  });
  /** 创建需求（落库，编号服务端生成）；单独放宽 body 上限以容纳内联图片。
   *  可选 forward：创建成功后把需求转发到外部需求平台的目标项目。目标地址先校验（不合法直接 4xx，不创建需求）；
   *  转发调用失败不回滚已创建的需求 —— 结果随响应返回（forward.status=failed 时可在详情页重试） */
  app.post('/api/projects/:projectId/requirements', { bodyLimit: RICH_BODY_LIMIT }, async (req, reply) => {
    const { projectId } = projectIdParam.parse(req.params);
    const body = createBody.parse(req.body ?? {});
    // REQ-2026-1489：创建需求 → developer 级（先授权，后 forward 校验与落库）
    const user = requestUser(req);
    await requireProjectRole(user, projectId, 'developer');
    const target = body.forward ? validateForwardTarget(body.forward) : null;
    // REQ-2026-1512：传用户上下文（assetSetId 绑定需 owner 校验；无资料时行为与现状一致）
    // REQ-2026-1515：visualScenes 语义校验失败 → 400 结构化（整体回滚，需求不创建）
    let requirement;
    try {
      requirement = await createRequirement(projectId, body, user);
    } catch (e) {
      if (e instanceof VisualSceneInvalidError) return reply.code(400).send(visualSceneInvalidReply(e));
      throw e;
    }
    // REQ-2026-1764（设计 D4.10）：创建审计——resourceId=新需求 id，可按需求筛出「创建」步骤操作人
    annotateAudit(req, {
      action: 'requirement.create', resourceType: 'requirement', resourceId: String(requirement.id),
      projectId, detail: { code: requirement.code, source: 'local' },
    });
    const forward = target ? await forwardRequirement(requirement.id, target) : undefined;
    reply.code(201);
    return { ok: true, requirement, ...(forward ? { forward } : {}) };
  });

  /** 项目下的本地需求列表（?status=&q=&limit=；REQ-2026-1036 增加 ?page=&pageSize=，设计 §2；
   *  REQ-2026-1568 增加 ?team= 执行团队筛选，设计 §3.1；
   *  REQ-2026-1682 增加 ?owner=me&stalledDays=N&sort=<col>:<dir> 个人视图筛选/排序，实施规格 §3.1）：
   *  模式判定唯一规则——原始 query 中 page/pageSize 两键均未出现 → 兼容模式（现状行为逐条不变）；
   *  任一出现（含空串/非法值）→ 分页参数 zod 校验，失败 400；分页模式下 limit 被忽略；
   *  team/owner/stalledDays/sort 不参与模式判定（单独传仍兼容模式且过滤/排序生效）；trim 空 → 零谓词 push（SQL 与改前逐字节一致） */
  app.get('/api/projects/:projectId/requirements', async req => {
    const { projectId } = projectIdParam.parse(req.params);
    // REQ-2026-1489：需求列表按项目门禁（任意被授权成员可读；未授权 403）
    // REQ-2026-1682：会话用户提取为变量（owner=me 匹配用 username，门禁落点与档位不变）
    const user = requestUser(req);
    await requireProjectRole(user, projectId, 'viewer');
    const q = req.query as { status?: string; q?: string; limit?: string };
    const raw = req.query as Record<string, unknown>;
    const paging = ('page' in raw || 'pageSize' in raw)
      ? listPageQuery.parse({ page: raw.page, pageSize: raw.pageSize })
      : {};
    // REQ-2026-1568（设计 §2.5 U3）：teamQuery zod parse 后 team||undefined 传入服务（trim 空 '' → 全部团队）
    const { team } = teamQuery.parse(req.query);
    // REQ-2026-1682（实施规格 §3.1.1）：个人视图参数独立 zod parse（raw 与 paging 同式；缺省键 → undefined → 零 push）
    const view = listViewQuery.parse({ owner: raw.owner, stalledDays: raw.stalledDays, sort: raw.sort });
    return { ok: true, ...(await listRequirements(projectId, {
      status: q.status?.trim() || undefined,
      q: q.q?.trim() || undefined,
      limit: Number(q.limit) || undefined,
      page: paging.page,
      pageSize: paging.pageSize,
      team: team || undefined,
      // REQ-2026-1682：owner=me 按会话登录名 LOWER(TRIM) 匹配（username 路由注入，服务层不读请求上下文）
      owner: view.owner,
      stalledDays: view.stalledDays,
      sort: view.sort,
      username: user.username,
    })) };
  });

  /** REQ-2026-1540：需求看板只读聚合（设计 §3）。viewer 门禁与需求列表同档（:222 同式）；
   *  纯 SELECT 零写入；项目不存在语义与列表端点同口径（不做存在性预检，见设计 §3.4） */
  app.get('/api/projects/:projectId/requirements/kanban', async req => {
    const { projectId } = projectIdParam.parse(req.params);
    // 先授权后业务（REQ-2026-1489 落点统一先例）：任意被授权成员可读；未授权 403
    await requireProjectRole(requestUser(req), projectId, 'viewer');
    const { q, limit } = kanbanQuery.parse(req.query);
    const { team } = teamQuery.parse(req.query);
    return { ok: true, ...(await listRequirementsKanban(projectId, { q: q || undefined, limit, team: team || undefined })) };
  });

  /** REQ-2026-1568（设计 §2.3/§3.3）：需求执行团队选项只读端点——viewer 门禁与列表/看板同口径；
   *  纯 SELECT 零写入；不做项目存在性预检（kanban :254-255 同先例）；{ok:true,teams:string[]}（去重升序，可为空） */
  app.get('/api/projects/:projectId/requirement-teams', async req => {
    const { projectId } = projectIdParam.parse(req.params);
    // 先授权后业务（REQ-2026-1489 落点统一先例）：任意被授权成员可读；未授权 403
    await requireProjectRole(requestUser(req), projectId, 'viewer');
    const teams = await listRequirementTeamOptions(projectId);
    return { ok: true, teams };
  });

  /** REQ-2026-1682（实施规格 §3.2.1）：账号×项目个人视图偏好读——viewer 门禁（个人 UI 配置非项目数据写，
   *  1489「浏览者全只读」约束的是项目数据，规格 O1 定稿）；身份恒取会话 requestUser(req).id，
   *  路径/查询/body 不接受任何 userId 参数（他人偏好不可寻址——构造性账号×项目隔离，AC3）。
   *  降级（AC7）：无行/DB 读失败/JSON 损坏/非法值 → 200 + 默认文档或白名单回落，绝不因存储问题阻断列表；
   *  项目不存在语义与列表端点同口径（不做存在性预检，kanban 先例）；未登录 401、非成员 403 先于业务。 */
  app.get('/api/projects/:projectId/requirement-view-prefs', async req => {
    const { projectId } = projectIdParam.parse(req.params);
    const user = requestUser(req);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, prefs: await getRequirementViewPrefs(user.id, projectId) };
  });

  /** REQ-2026-1682（实施规格 §3.2.2）：全量替换当前账号在本项目的偏好文档（保存/重命名/删除/阈值调整
   *  统一走 PUT，幂等 last-write-wins；无 per-view CRUD——单账号单写者）。viewer 门禁与 GET 同档；
   *  仅本人可写本人偏好——键由会话推导，B 的 PUT 只写 B 的键，构造上不可能改 A 的文档（AC3）。
   *  zod 严格校验（写严格），非法载荷 400 中文 detail；DB 写失败 → 全局 500（前端 toast 降级，不阻断列表）。 */
  app.put('/api/projects/:projectId/requirement-view-prefs', async req => {
    const { projectId } = projectIdParam.parse(req.params);
    const user = requestUser(req);
    await requireProjectRole(user, projectId, 'viewer');
    const body = requirementViewPrefsBody.parse(req.body ?? {});
    return { ok: true, prefs: await putRequirementViewPrefs(user.id, projectId, body) };
  });

  // REQ-2026-1521（UI-01 G3）：需求跟踪三分类统计（首页区域四）。纯 DB 聚合、零远程零写入；
  // viewer 门禁与需求列表同档；项目不存在 404（先于 403，仿草稿端点先例）。
  app.get('/api/projects/:id/requirement-tracking', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const q = trackingQuery.parse(req.query);
    const exists = await getProject(id).then(() => true).catch(() => false);
    if (!exists) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), id, 'viewer');
    return { ok: true, ...(await listRequirementTracking(id, q)) };
  });

  /** 需求详情：本地需求 + 任务历史 + 时间线。
   *  REQ-2026-1680（设计 §3.1，additive）：?include=obsFast,roundStats 路由层 Promise.all 并行嵌入
   *  （obsFast = 观测快段纯 DB + 受限分类；roundStats 复用既有 getRoundStats）；嵌入失败各自 catch → null，
   *  不失败详情主体；未知 token → ZodError 400（不静默忽略）；缺省无 include = 现状逐字（零嵌入计算）。
   *  门禁前置到重计算之前（404 优先于 403 的可观察语义与现状逐字一致；未授权同样 403 且不泄露数据）；
   *  getRequirementDetail 服务层零改动（枢纽保护），嵌入组合只在路由层。 */
  const detailIncludeQuery = z.object({
    include: z.string().max(64).optional()
      .refine(v => v === undefined || v.split(',').every(t => t === 'roundStats' || t === 'obsFast'),
        { message: 'include 仅支持 roundStats,obsFast' }),
  });
  app.get('/api/requirements/:idOrCode', async (req, reply) => {
    const { idOrCode } = req.params as { idOrCode: string };
    const { include } = detailIncludeQuery.parse(req.query ?? {});
    // 轻量定位（不存在 → 404 逐字；与 getRequirementDetail 内部 findRequirement 同一判定）
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    // REQ-2026-1489：详情按需求所属项目门禁（404 优先于 403）
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const tokens = include ? include.split(',') : [];
    const wantObsFast = tokens.includes('obsFast');
    const wantRoundStats = tokens.includes('roundStats');
    // REQ-2026-1743 P1-A（重复 2 消除）：轮次行/投入一次取数两处复用——detail rounds 与 roundStats
    // 共享同一 Promise（并行块内各自 await，单飞）；无 roundStats token 时 detail 内部自取（单次）。
    const roundData = wantRoundStats ? loadRoundDataContext(Number(row.id)) : undefined;
    const [detail, obsFast, roundStats] = await Promise.all([
      // REQ-2026-1743 P1-A（重复 1 消除）：轻量定位已取行传入服务，免同请求二次 findRequirement
      getRequirementDetail(idOrCode, { row, roundData }),
      // W4（无团队任务标识）在嵌入语境收敛 null，不抛 422；独立 fast 端点 W4 422 逐字保留
      // REQ-2026-1743 P1-A（重复 3 消除）：观测前置复用已取需求行（归属校验语义不变，AC6）
      wantObsFast ? buildExecObservationFast(Number(row.project_id), Number(row.id), null, { requirementRow: row }).catch(() => null) : Promise.resolve(null),
      wantRoundStats ? getRoundStats(Number(row.id), roundData).catch(() => null) : Promise.resolve(null),
    ]);
    if (!detail) {
      reply.code(404);
      return { ok: false, detail: `需求 ${idOrCode} 不存在` };
    }
    // additive 键仅当对应 token 请求时出现；既有键逐字不变（n%12 轮询刷新不传 include，零额外成本）
    return { ok: true, ...detail, ...(wantObsFast ? { obsFast } : {}), ...(wantRoundStats ? { roundStats } : {}) };
  });

  /** 只允许改非状态字段（状态必须走 transition / dispatch）；同样放宽 body 上限。
   *  REQ-2026-1501：可编辑性硬校验（本地性/状态白名单/在队）收敛在服务层 requirementEditLock，
   *  422 中文 detail 用户可见；operator 透传会话用户仅作编辑事件数据（门禁仍在本路由 developer 级） */
  app.patch('/api/requirements/:id', { bodyLimit: RICH_BODY_LIMIT }, async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = patchBody.parse(req.body ?? {});
    // REQ-2026-1489：编辑需求 → developer 级（不存在语义保持服务层 422）
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    // REQ-2026-1515：visualScenes 语义校验失败 → 400 结构化（事务整体回滚，字段不更新）
    try {
      return { ok: true, requirement: await updateRequirement(String(id), body, { id: user.id, username: user.username }) };
    } catch (e) {
      if (e instanceof VisualSceneInvalidError) return reply.code(400).send(visualSceneInvalidReply(e));
      throw e;
    }
  });

  /** 删除需求（级联删除时间线，任务记录保留并置空关联） */
  app.delete('/api/requirements/:id', async req => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    // REQ-2026-1489：删除需求 → developer 级
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    await deleteRequirement(String(id));
    annotateAudit(req, { action: 'requirement.delete', resourceType: 'requirement', resourceId: String(id), projectId: Number(row.project_id), detail: { code: row.code } });
    return { ok: true };
  });

  /** 下发执行（HD-BUG-005 分流）：目标=团队 LEADER → AgentTeams Task 队列（mode=team）；
   *  非 LEADER worker → 落 running 任务后 AG-UI 后台执行（mode=agent）。两种模式均 202。 */
  app.post('/api/requirements/:id/dispatch', async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = dispatchBody.parse(req.body ?? {});
    // REQ-2026-1489：下发执行 → developer 级（先授权，后 dispatch 业务预检）
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const r = await dispatchRequirement(String(id), { ...body, operator: userActor(user) });
    // REQ-2026-1764（设计 D4.2）：下发动作审计（mode/taskId/目标元数据，不落请求体）
    annotateAudit(req, {
      action: 'requirement.dispatch', resourceType: 'requirement', resourceId: String(id),
      projectId: Number(row.project_id),
      detail: { mode: r.mode, ...(r.mode === 'team' && r.taskId ? { taskId: r.taskId } : {}),
        ...(body.teamId ? { teamId: body.teamId } : {}),
        ...(body.workflowDefinitionId != null ? { workflowDefinitionId: body.workflowDefinitionId } : {}) },
    });
    reply.code(202);
    if (r.mode === 'agent') {
      // 后台执行，不阻塞 HTTP；runRequirementTask 内部已兜住异常并对账回写 agent_task 终态
      void runRequirementTask(r.prepared);
      return { ok: true, mode: 'agent', taskId: r.prepared.taskId, entry: null, forwarded: false, requirement: r.requirement };
    }
    // team：taskId 仅立即转发成功时非空；转发失败不抛错，entry.status='failed' + entry.error 承载原因
    return { ok: true, mode: 'team', taskId: r.taskId, entry: r.entry, forwarded: r.forwarded, requirement: r.requirement };
  });

  /** REQ-2026-1569（§3.1.1）：继续执行下一轮——developer 级（先定位需求取 project_id 门禁，后业务校验）；
   *  202 与 dispatch 先例同构（team 三形态 / solo 后台 AG-UI）。活跃轮次 422（E-RND-01）；
   *  并发续轮/确认由守卫 UPDATE + 唯一键仲裁（E-RND-07）。
   *  @deprecated REQ-2026-1603（D4）：存量兼容通道逐字保留（仅 legacy awaiting 行可触发，无前端入口）。 */
  app.post('/api/requirements/:id/rounds/continue', async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = roundContinueBody.parse(req.body ?? {});
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const r = await continueRound(String(id), body);
    reply.code(202);
    if (r.mode === 'agent') {
      // 后台执行，不阻塞 HTTP（与 dispatch solo 同款；runRequirementTask 内部兜住异常并对账回写终态）
      void runRequirementTask(r.prepared);
      return { ok: true, mode: 'agent', round: r.round, taskId: r.prepared.taskId, requirement: r.requirement };
    }
    return { ok: true, mode: 'team', round: r.round, taskId: r.taskId, entry: r.entry, forwarded: r.forwarded, requirement: r.requirement };
  });

  /** REQ-2026-1603（§3.1）：继续修改——developer 级（先定位需求取 project_id 门禁，后业务校验）；
   *  done 终态拒绝（REQ-2026-1740 甲案：允许集合空集，1732 判定结构/文案不变），意见必填富文本（内联截图，bodyLimit=RICH_BODY_LIMIT 先例）；
   *  202 与 dispatch/continue 同构（team 三形态 / solo 后台 AG-UI）。
   *  活跃轮次 422（E-RND-01）/活跃队列 422（E-RND-32）/状态不允许 422（E-RND-31）；
   *  真并发由行锁 + uniq_rer_req_round + 队列复用守卫仲裁（E-RND-07），恰一方成功。 */
  app.post('/api/requirements/:id/rounds/continue-modify', { bodyLimit: RICH_BODY_LIMIT }, async (req, reply) => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    // REQ-2026-1724（§3）：v2 additive 键（全缺省 = legacy 路径逐字兼容）
    const body = roundContinueModifyBodyV2.parse(req.body ?? {});
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    // REQ-2026-1724（D3）：传完整会话用户（资料绑轮 owner/admin 校验用）
    const r = await continueModifyRequirement(String(id), body, user);
    reply.code(202);
    // REQ-2026-1724（D3）：clientToken 幂等重放——返回既有轮次，绝不重新派发（solo 不 runRequirementTask）
    if (r.replayed) {
      return {
        ok: true, mode: r.mode, round: r.round, taskId: r.taskId,
        ...(r.mode === 'team' ? { entry: r.entry, forwarded: false } : {}),
        requirement: r.requirement, replayed: true,
      };
    }
    if (r.mode === 'agent') {
      // 后台执行，不阻塞 HTTP（与 dispatch/continue solo 同款；runRequirementTask 内部兜住异常并对账回写终态）
      void runRequirementTask(r.prepared);
      return { ok: true, mode: 'agent', round: r.round, taskId: r.prepared.taskId, requirement: r.requirement };
    }
    // team：taskId 仅立即转发成功时非空；转发失败不抛错，entry.status='failed' + entry.error 承载原因
    return { ok: true, mode: 'team', round: r.round, taskId: r.taskId, entry: r.entry, forwarded: r.forwarded, requirement: r.requirement };
  });

  /** REQ-2026-1569（§3.1.2）：确认需求完成——developer 级；200 + RequirementDto（status=done）。
   *  唯一终态副作用触发点（依赖放行/代码索引刷新/自动复盘/下游补位）；重复确认 422（E-RND-11）。
   *  @deprecated REQ-2026-1603（D4）：存量兼容通道逐字保留（仅 legacy awaiting 行可触发，无前端入口）。 */
  app.post('/api/requirements/:id/rounds/confirm', async req => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const body = roundConfirmBody.parse(req.body ?? {});
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const requirement = await confirmRequirementDone(String(id), body.note, { id: user.id, username: user.username });
    // REQ-2026-1764（设计 D4.13）：多轮人工确认完成用户出口审计（requirement_confirmed 事件既有 operator 不动）
    annotateAudit(req, { action: 'requirement.confirm_done', resourceType: 'requirement', resourceId: String(id), projectId: Number(row.project_id), detail: {} });
    return { ok: true, requirement };
  });

  /** REQ-2026-1569（§3.1.3）：轮次全量（round_no 升序）——viewer 级；需求不存在 404（读类先例）；
   *  纯 SELECT 零写入；single 需求 items=[]。
   *  REQ-2026-1604（§1.4① additive）：?view=summary 列表瘦身（富化摘要 + deliverableRefs + 时间戳，
   *  不含 inputSnapshot）；缺省 full 逐字兼容旧客户端（富化键 additive）。 */
  const roundsViewQuery = z.object({ view: z.enum(['summary', 'full']).optional() });
  app.get('/api/requirements/:idOrCode/rounds', async (req, reply) => {
    const { idOrCode } = req.params as { idOrCode: string };
    const { view } = roundsViewQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    if (view === 'summary') return { ok: true, items: await listRoundListEntries(Number(row.id)) };
    return { ok: true, items: await listRoundDtos(Number(row.id)) };
  });

  /** REQ-2026-1604（§1.4②）：单轮全量按需——viewer 级；404 需求不存在优先 → 403 门禁 → 404 轮次不存在；
   *  roundNo zod 正整数（小数/非数字/≤0 → 400，不静默截断）；纯 SELECT 零写入。
   *  该端点即「按需/分页」单元：轮次列表天然 round_no 稳定升序、每轮一行，前端按选中轮逐轮拉取。 */
  const roundNoParam = z.object({
    idOrCode: z.string().min(1).max(64),
    roundNo: z.coerce.number().int().positive(),
  });
  app.get('/api/requirements/:idOrCode/rounds/:roundNo', async (req, reply) => {
    const { idOrCode, roundNo } = roundNoParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const round = await getRoundDto(Number(row.id), roundNo);
    if (!round) return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    return { ok: true, round };
  });

  /** REQ-2026-1683（契约 §1.1）：轮级交付证据聚合——viewer 级；门禁与单轮详情逐字同序
   *  （404 需求不存在优先 → 403 门禁 → 404 轮次不存在）；roundNo zod 正整数（0/小数/非数字 → 400）。
   *  纯只读：零 DB 写、零云效写、零新增定时器/轮询、不推进队列、不自动验收、不写 requirement.status；
   *  上游可预期失败段内降级恒 200（degradedNote/degraded），仅非预期内部异常 → 全局 handler 500。 */
  app.get('/api/requirements/:idOrCode/rounds/:roundNo/evidence', async (req, reply) => {
    const { idOrCode, roundNo } = roundNoParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const evidence = await getRoundEvidence(Number(row.id), roundNo);
    if (!evidence) return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    return { ok: true, evidence };
  });

  /** REQ-2026-1760（设计 §2）：任意两轮范围变更对照——viewer 级；门禁与单轮详情逐字同序
   *  （404 需求不存在优先 → 403 门禁 → 400 入参/同轮 → 404 轮次不存在 → 200）。
   *  静态段 compare 优先于既有参数路由 /rounds/:roundNo（find-my-way 静态优先，既有三端点逐字不变）。
   *  差异方向恒 base→target；baseRoundNo 可大于 targetRoundNo（跨轮间隔>1 合法）；两者不得相等。
   *  纯只读：两轮流式单条 SELECT，零 DB 写/零上游调用/零队列推进/零状态机变更/零新增定时器。 */
  const roundCompareQuery = z.object({
    baseRoundNo: z.coerce.number().int().positive(),
    targetRoundNo: z.coerce.number().int().positive(),
  });
  app.get('/api/requirements/:idOrCode/rounds/compare', async (req, reply) => {
    const { idOrCode } = z.object({ idOrCode: z.string().min(1).max(64) }).parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const { baseRoundNo, targetRoundNo } = roundCompareQuery.parse(req.query ?? {});
    if (baseRoundNo === targetRoundNo) return reply.code(400).send({ ok: false, detail: '基准轮与目标轮不能相同' });
    const outcome = await getRoundCompare(Number(row.id), row.code, baseRoundNo, targetRoundNo);
    if (!outcome.ok) return reply.code(404).send({ ok: false, detail: `第 ${outcome.missingRoundNo} 轮不存在` });
    return { ok: true, compare: outcome.compare };
  });

  /** REQ-2026-1604（§1.5）：累计研发投入统计——viewer 级；404 需求不存在优先 → 403；
   *  纯 DB 只读聚合：零上游调用、零写入、零队列推进；无轮次行（single/存量）→ 零值结构（前端不渲染统计区块）。 */
  app.get('/api/requirements/:idOrCode/round-stats', async (req, reply) => {
    const { idOrCode } = req.params as { idOrCode: string };
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return { ok: true, ...(await getRoundStats(Number(row.id))) };
  });

  /** 团队任务真实进度（HD-BUG-005，详情页轮询用）：只读透传 AgentTeams Task API，不推进队列。
   *  REQ-2026-1604（§1.6 additive）：?taskId= 查询历史轮团队任务（归属校验，1558 W5 先例）；
   *  缺省无参 = row.team_task_id 现状逐字不变（旧客户端零感知）。 */
  const teamTaskIdQuery = z.object({ taskId: z.string().min(1).max(64).optional() });
  app.get('/api/requirements/:idOrCode/team-task', async (req, reply) => {
    // REQ-2026-1779：分段 Trace——requestId 复用 Fastify req.id（网关/前端可按 x-trace-id 响应头关联），
    // HTTP 总耗时 = 路由入口至收尾（含 404/鉴权/归属门禁）；服务层填充绑定/Task API/DB/聚合分段。
    // 门禁顺序与响应结构逐字不变；Trace 仅旁路采集，失败绝不影响业务。
    const trace = new TeamTaskTrace({ channel: 'status', requestId: String(req.id) });
    reply.header('x-trace-id', trace.requestId);
    let traceOk = false;
    let traceCode: string | undefined;
    try {
      const { idOrCode } = req.params as { idOrCode: string };
      const { taskId } = teamTaskIdQuery.parse(req.query ?? {});
      const row = await findRequirement(idOrCode);
      if (!row) { traceCode = 'HTTP_404'; return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` }); }
      trace.requirementId = Number(row.id);
      // REQ-2026-1489：团队进度浏览 → viewer 级（404 优先，授权先于业务校验）
      await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
      if (taskId) {
        // 历史轮实时兜底：归属校验（执行历史覆盖全部已派发 attempt）→ 服务层按任务绑定解析原环境
        trace.taskId = taskId;
        await assertRequirementTeamTaskOwned(Number(row.id), row.team_task_id, taskId, '任务不属于该需求，不能查询其团队进度');
        const teamTask = await getRequirementTeamTask(Number(row.project_id), taskId, Number(row.id), { trace });
        traceOk = true;
        return { ok: true, teamTask };
      }
      if (!row.team_task_id) throw new AdapterError('该需求尚未发送到 Agent 团队，无团队任务可查询');
      trace.taskId = String(row.team_task_id);
      // REQ-2026-1509：第三参传需求 id（执行历史 usage 只读点查经 uniq_req_exec 前缀命中，设计 §2.3）
      const teamTask = await getRequirementTeamTask(Number(row.project_id), row.team_task_id, Number(row.id), { trace });
      traceOk = true;
      return { ok: true, teamTask };
    } catch (e) {
      traceCode = traceErrorCode(e);
      throw e;
    } finally {
      trace.finish(traceOk, traceCode);
    }
  });

  /** REQ-2026-1558（设计 §4.1）：执行观测查询（usage/logs/trace 三段独立裁决，五状态 + ok）。
   *  只读：零 DB 写、零队列推进；绑定权威（不接受 ?instance= 参数，杜绝替换实例 ID 越权面）；
   *  taskId 缺省 = 活跃 team_task_id ?? 最近 team 执行行；归属校验失败 → 422（AC6）；viewer 级（1489 口径）。
   *  REQ-2026-1680（设计 §3.2，additive）：section=fast|slow|logs|trace 分段——fast 快段先行（纯 DB + 受限分类）、
   *  slow 两慢段并行、logs|trace 单段重试；缺省 full 旧客户端 DTO 逐字不变。每个分段请求独立执行同一套
   *  ULID 守卫 + 归属校验（W4/W5 422 逐字）；门禁/404 顺序不变；?instance= 仍被 zod 剥离。 */
  const execObservationQuery = z.object({
    taskId: z.string().min(1).max(64).optional(),
    section: z.enum(['fast', 'slow', 'logs', 'trace']).optional(),
  });
  app.get('/api/requirements/:idOrCode/exec-observation', async (req, reply) => {
    const { idOrCode } = req.params as { idOrCode: string };
    const { taskId, section } = execObservationQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const projectId = Number(row.project_id);
    const requirementId = Number(row.id);
    if (section === 'fast') {
      return { ok: true, section, ...(await buildExecObservationFast(projectId, requirementId, taskId ?? null)) };
    }
    if (section === 'slow') {
      return { ok: true, section, ...(await buildExecObservationSlow(projectId, requirementId, taskId ?? null)) };
    }
    if (section === 'logs' || section === 'trace') {
      return { ok: true, section, ...(await buildExecObservationSection(projectId, requirementId, taskId ?? null, section)) };
    }
    const observation = await buildExecObservation(projectId, requirementId, taskId ?? null);
    // 设计 §4.2 契约：DTO 字段与 ok 同层（扁平），前端据此定义类型
    return { ok: true, ...observation };
  });

  /** REQ-2026-1758：子任务指派回放（只读抽屉数据源；AC1-4/6/7/8/11 后端部分）。
   *  门禁顺序与 team-task 端点同款：404 需求不存在 → requireProjectRole viewer 403 → 业务 422（AdapterError 中文）。
   *  taskId 缺省解析=?taskId ?? row.team_task_id ?? 最近 team 执行行（prepareObservation 步骤 1 同口径）；
   *  归属校验复用 assertRequirementTeamTaskOwned + ULID 守卫；绑定权威（不接受 ?instance=，zod 剥离）。
   *  分页=按子任务分页（每项含其全部指派分段）；?subTaskId= 指定时恒返回该 1 项。
   *  零 DB 写、零队列推进、零观测缓存写、不触碰调度/事件写入路径；凭证仅内存不落日志。
   *  HD_SUBTASK_REPLAY_DISABLED truthy → 422『子任务指派回放已停用』（AC11 回退开关，缺省启用；
   *  停用后既有观测面板与轮次视图零影响）。 */
  const subtaskReplayQuery = z.object({
    taskId: z.string().min(1).max(64).optional(),
    subTaskId: z.string().min(1).max(64).optional(),
    page: z.coerce.number().int().min(1).default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(10),
  });
  app.get('/api/requirements/:idOrCode/subtask-replay', async (req, reply) => {
    const { idOrCode } = req.params as { idOrCode: string };
    const { taskId, subTaskId, page, pageSize } = subtaskReplayQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    if (subtaskReplayDisabled()) throw new AdapterError('子任务指派回放已停用');
    const r = await getSubtaskReplay({
      projectId: Number(row.project_id), requirementId: Number(row.id),
      activeTeamTaskId: row.team_task_id,
      taskId: taskId ?? null, subTaskId: subTaskId ?? null,
      page, pageSize,
    });
    return { ok: true, ...r };
  });

  /** REQ-2026-1473：阻塞详情（只读；设计 §1.2/§2.1）。零 DB 写、不推进队列、不自动验收、不写观测缓存、
   *  与 30s poller 无双写；房间消息读取失败 best-effort 不阻塞原因展示。全局 Bearer 鉴权（与 team-task 同口径）。 */
  const blockedIdParam = z.object({ idOrCode: z.string().min(1).max(64) });
  app.get('/api/requirements/:idOrCode/blocked-detail', async (req, reply) => {
    const { idOrCode } = blockedIdParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    // REQ-2026-1489：阻塞详情浏览 → viewer 级
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    if (!row.team_task_id) throw new AdapterError('该需求尚未发送到 Agent 团队，无团队任务可查询');
    const detail = await getRequirementBlockedDetail(Number(row.project_id), row.team_task_id, row.code, Number(row.id));
    // REQ-2026-1653（D13/§8.2）：路由层 additive 合并租约等待块（分类+时间线+人工协助指引）；
    // best-effort：组装失败降级 null，不阻塞阻塞详情主体（1595/1567 回归零影响）；既有字段逐字不变
    const leaseWait = await getLeaseWaitBlock(Number(row.project_id), Number(row.id), row.team_task_id).catch(() => null);
    return { ok: true, ...detail, leaseWait };
  });

  /** REQ-2026-1473：提交补充信息（设计 §1.3/§2.2）。zod 非空 trim ≤2000 字；无 teamTaskId / 非 blocked / 终态 → 422；
   *  成功后向任务室发 Matrix 消息（可见 @TL 唤醒）+ 写恰一条时间线事件。不改状态、不推进队列、不代 resume。
   *  鉴权=全局 Bearer（TL 合并仲裁定稿，与 send-team/dispatch 同口径）；operator 取会话用户。 */
  const blockedAssistBody = z.object({
    message: z.string().trim().min(1, '补充信息不能为空').max(2000, '补充信息不能超过 2000 字'),
  });
  app.post('/api/requirements/:idOrCode/blocked-assist', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = blockedIdParam.parse(req.params);
    const body = blockedAssistBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    // REQ-2026-1489：补充信息提交属需求写操作 → developer 级（先授权，后 blocked/终态业务校验）
    await requireProjectRole(user, Number(row.project_id), 'developer');
    if (!row.team_task_id) throw new AdapterError('该需求尚未发送到 Agent 团队，无团队任务可查询');
    const r = await submitRequirementBlockedAssist(
      Number(row.project_id), row.team_task_id, Number(row.id), row.code, body.message,
      { id: user.id, username: user.username },
    );
    return { ok: true, ...r };
  });

  /* ---------------- REQ-2026-1646：TL 直接沟通与任务干预（一期，设计 §1） ----------------
   * 三端点纯新增：404（需求不存在）优先 → requireProjectRole（403）→ 业务校验（422），
   * 与 blocked-detail/blocked-assist 逐字同口径（1489 权限分级：列表 viewer / 发送 developer / 恢复 manager）。
   * 不接受 ?instance=（绑定权威，杜绝替换实例越权面，沿用 1558）；roomId 不接受用户输入。 */

  /** REQ-2026-1646（设计 §1.2）：TL 沟通候选任务列表——viewer 级（浏览者可只读查看上下文）。
   *  只读：零 DB 写、零队列推进；主/关联分组，历史只读（D5）；实时增强 ≤8 候选 best-effort，
   *  历史失败降级不阻塞列表，活跃主任务实时查询失败 → 422。 */
  const tlCommIdParam = z.object({ idOrCode: z.string().min(1).max(64) });
  app.get('/api/requirements/:idOrCode/tl-candidates', async (req, reply) => {
    const { idOrCode } = tlCommIdParam.parse(req.params);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await getTlCandidates(Number(row.project_id), Number(row.id), row.code, row.team_task_id);
    return { ok: true, ...r };
  });

  /** REQ-2026-1646（设计 §1.3）：向选定活跃主任务发送 TL 询问/补充指令——developer 级（先授权后业务校验）。
   *  归属校验（1558 AC6）+ 历史只读（D5）+ 状态门禁（仅 running/blocked，终态 422）；
   *  消息仅进选定任务室且 mentionUserIds 仅含该 TL；成功写恰一条时间线事件（零凭证）；不改状态不推进队列。 */
  const tlMessageBody = z.object({
    taskId: z.string().min(1).max(64),
    type: z.enum(['question', 'instruction']),
    message: z.string().trim().min(1, '消息不能为空').max(2000, '消息不能超过 2000 字'),
  });
  app.post('/api/requirements/:idOrCode/tl-message', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = tlCommIdParam.parse(req.params);
    const body = tlMessageBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(user, Number(row.project_id), 'developer');
    const r = await sendTlMessage(
      Number(row.project_id), Number(row.id), row.code, row.team_task_id,
      body.taskId, body.type, body.message, { id: user.id, username: user.username },
    );
    return { ok: true, ...r };
  });

  /** REQ-2026-1646（设计 §1.4）：显式恢复选定活跃主任务——manager 级（developer/viewer 越权 403）。
   *  仅 blocked 可恢复（非 blocked/终态/roomId 缺失 422）；原因必填；AC resume（幂等键 resume:{taskId}）后
   *  getTeamTask 回读离开 blocked 才 resumed:true（受理 ≠ 已恢复）；新鲜受理写恰一条事件，重放不写。 */
  const tlResumeBody = z.object({
    taskId: z.string().min(1).max(64),
    reason: z.string().trim().min(1, '恢复原因不能为空').max(2000, '恢复原因不能超过 2000 字'),
  });
  app.post('/api/requirements/:idOrCode/tl-resume', async (req, reply) => {
    const user = requestUser(req);
    const { idOrCode } = tlCommIdParam.parse(req.params);
    const body = tlResumeBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(user, Number(row.project_id), 'manager');
    const r = await resumeTlTask(
      Number(row.project_id), Number(row.id), row.code, row.team_task_id,
      body.taskId, body.reason, { id: user.id, username: user.username },
    );
    return { ok: true, ...r };
  });

  /** REQ-2026-1047：团队任务改前/改后对比（终态后一次性只读查询；设计 §3/§6）。
   *  只读透传：零落库、不推进队列、不自动验收；仅 completed 解析结果附件。 */
  const comparisonIdParam = z.object({ idOrCode: z.string().min(1).max(64) });
  app.get('/api/requirements/:idOrCode/task-comparison', async (req, reply) => {
    const { idOrCode } = comparisonIdParam.parse(req.params);
    // REQ-2026-1604（§1.6 additive）：?taskId= 历史轮对比（归属校验）；缺省无参 = 现状逐字不变
    const { taskId } = teamTaskIdQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    // REQ-2026-1489：对比结果浏览 → viewer 级
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    if (taskId) {
      await assertRequirementTeamTaskOwned(Number(row.id), row.team_task_id, taskId, '任务不属于该需求，不能查询其对比数据');
      // 显式 taskId 透传截图代理路径（&taskId=），前端 fetchComparisonImage 走既有 /api/ 咽喉零改动
      const r = await getRequirementTaskComparison(Number(row.project_id), taskId, idOrCode, Number(row.id), taskId);
      return { ok: true, ...r };
    }
    if (!row.team_task_id) throw new AdapterError('该需求尚未发送到 Agent 团队，无团队任务可查询');
    const r = await getRequirementTaskComparison(Number(row.project_id), row.team_task_id, idOrCode, Number(row.id));
    return { ok: true, ...r };
  });

  /** REQ-2026-1047：团队结果附件截图代理（设计 §4.3/§6）。
   *  三重防线：Bearer 会话鉴权（全局钩子）→ 需求/团队任务定位 → fileRef 精确白名单（仅本任务顶层结果附件）。
   *  越权/跨任务/非结果附件 ref → 404（不泄露存在性）；非 png/jpeg/webp、超 8MiB、上游失败 → 422。
   *  成功响应为二进制图片字节（显式包络例外）；错误仍走全局 {ok:false,detail}。不落盘、不泄露凭证。 */
  // REQ-2026-1604（§1.6 additive）：?taskId= 历史轮截图代理（归属校验）；fileRef 白名单逻辑不变；缺省无参 = 现状逐字
  const comparisonImageQuery = z.object({
    ref: z.string().min(1).max(512),
    taskId: z.string().min(1).max(64).optional(),
  });
  app.get('/api/requirements/:idOrCode/task-comparison/image', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：位图字节 opt-out 压缩
    const { idOrCode } = comparisonIdParam.parse(req.params);
    const { ref, taskId } = comparisonImageQuery.parse(req.query);
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    // REQ-2026-1489：截图代理浏览 → viewer 级（fileRef 白名单防线不变）
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    if (taskId) {
      await assertRequirementTeamTaskOwned(Number(row.id), row.team_task_id, taskId, '任务不属于该需求，不能查询其对比截图');
    } else if (!row.team_task_id) {
      throw new AdapterError('该需求尚未发送到 Agent 团队，无团队任务可查询');
    }
    const img = await getRequirementTaskComparisonImage(
      Number(row.project_id), taskId ?? row.team_task_id!, ref, Number(row.id));
    if (!img) return reply.code(404).send({ ok: false, detail: '附件不存在或不属于本任务结果' });
    return reply.type(img.mime)
      .header('Content-Disposition', 'inline')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(img.bytes);
  });

  /* ---------------- REQ-2026-1708：交付产物聚合/预览/下载/打包（只读，契约 §3） ----------------
   * 三端点纯新增，挂载于截图代理之后、send-team 之前。门禁顺序镜像 1683 证据端点：
   * 404 需求不存在 → 403 项目门禁（viewer）→ 404 轮次不存在 → 业务。
   * 零 DB 写、零云效/AC 写、零新增定时器、不推进队列、不改 requirement.status。
   * taskId/subTaskId 一律取自轮次行/需求行/getTeamTask 响应，绝不取客户端入参（归属构造性保证）。 */

  const deliverablesIdParam = z.object({ idOrCode: z.string().min(1).max(64) });
  const deliverablesRoundQuery = z.object({ roundNo: z.coerce.number().int().positive().optional() });

  /** A) 聚合端点（1708 设计 §3.0 + 1711 设计 §3.1）：viewer 级只读；按轮聚合主任务最新版本顶层 Result
   *  的最终结果产物（引用集 ∩ 全前缀空间列表），fileRef 去重。可预期上游失败段内降级恒 200（state:'unavailable'）；
   *  无 task_id/solo 轮友好降级；主任务无顶层 Result → state:'no-final-result'（1711 新降级态）。 */
  app.get('/api/requirements/:idOrCode/deliverables', async (req, reply) => {
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const { roundNo } = deliverablesRoundQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const dto = await getRequirementDeliverables(Number(row.project_id), Number(row.id), row.team_task_id, roundNo);
    if (!dto) return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    return { ok: true, ...dto };
  });

  /** B) 内容代理（预览 + 单文件下载合一，设计 §3.2）：viewer 级；白名单实时重算 + 归属校验。
   *  越权/跨需求/跨任务/跨轮 ref 统一 404（不泄露存在性）；svg 拒绝内联；nosniff + private,no-store。
   *  成功响应为字节流（显式包络例外）；错误仍走全局 {ok:false,detail}。不落盘、不泄露凭证。 */
  const deliverableContentQuery = z.object({
    ref: z.string().min(1).max(512),
    roundNo: z.coerce.number().int().positive().optional(),
    disposition: z.enum(['inline', 'attachment']).default('attachment'),
  });
  app.get('/api/requirements/:idOrCode/deliverables/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：字节流 opt-out 压缩
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const { ref, roundNo, disposition } = deliverableContentQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await getDeliverableContent({
      projectId: Number(row.project_id), requirementId: Number(row.id), teamTaskId: row.team_task_id,
      ref, roundNo, disposition,
    });
    if (r.kind === 'round-not-found') return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    if (r.kind === 'not-found') return reply.code(404).send({ ok: false, detail: '附件不存在或不属于本需求本轮产物' });
    return reply.type(r.contentType)
      .header('Content-Disposition', `${r.disposition}; filename*=UTF-8''${encodeURIComponent(r.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(r.bytes);
  });

  /** C) 打包端点（勾选批量 + 全部打包，设计 §3.3）：viewer 级；POST 语义仍为只读查询（零副作用）。
   *  refs 缺省/空 = 全部最终结果产物（1711：主任务最新版本 Result 引用集）；显式 refs ⊆ 白名单全集（任一未命中 → 404，零改动）。
   *  预检超限/空 → 422 中文提示；流式 zip（轮次/任务目录、同名不覆盖、_manifest.json 溯源）。 */
  const deliverablesZipBody = z.object({
    roundNo: z.coerce.number().int().positive().optional(),
    refs: z.array(z.string().min(1).max(512)).optional(),
  });
  app.post('/api/requirements/:idOrCode/deliverables/zip', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：zip 已压缩 opt-out
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const body = deliverablesZipBody.parse(req.body ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await buildDeliverablesZip({
      projectId: Number(row.project_id), requirementId: Number(row.id), teamTaskId: row.team_task_id,
      requirementCode: row.code, roundNo: body.roundNo, refs: body.refs,
    });
    if (r.kind === 'round-not-found') return reply.code(404).send({ ok: false, detail: `第 ${body.roundNo} 轮不存在` });
    if (r.kind === 'not-found') return reply.code(404).send({ ok: false, detail: '附件不存在或不属于本需求本轮产物' });
    return reply.type('application/zip')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(r.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('X-Deliverables-Skipped', String(r.skippedPre))
      .send(r.stream);
  });

  /* ---------------- REQ-2026-1725：交付成果聚合/单项重试/仓库文档内容/跨来源打包（只读，契约 §4） ----------------
   * 四端点纯新增，挂载于既有 deliverables 三端点之后、send-team 之前。门禁顺序镜像 1708：
   * 404 需求不存在 → 403 项目门禁（viewer）→ 404 轮次不存在 → 业务。
   * 零 DB 写、零云效/AC 写、零新增定时器、不推进队列、不改 requirement.status。
   * taskId/subTaskId 一律取自轮次行/需求行/getTeamTask 响应，绝不取客户端入参（SEC-3）。 */

  const aggRoundsQuery = z.object({
    roundNo: z.coerce.number().int().positive().optional(),
    rounds: z.enum(['current', 'all']).default('current'),
  });

  /** A) 聚合列表（契约 §4.1）：三类来源、全部 Result 版本、元数据 only（零正文读取）。 */
  app.get('/api/requirements/:idOrCode/deliverables/aggregate', async (req, reply) => {
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const { roundNo, rounds } = aggRoundsQuery.parse(req.query ?? {});
    if (rounds === 'all' && roundNo !== undefined) {
      return reply.code(400).send({ ok: false, detail: 'rounds=all 时不得指定 roundNo' });
    }
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const dto = await getDeliverablesAggregate(Number(row.project_id), Number(row.id), row.team_task_id, row.code, { roundNo, rounds });
    if (!dto) return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    return { ok: true, ...dto };
  });

  /** B) 单项重试（契约 §4.2）：解码 itemKey → 重算该轮上下文 → 单条目新鲜状态；不影响其他条目。 */
  const aggItemStatusQuery = z.object({ itemKey: z.string().min(1).max(1024) });
  app.get('/api/requirements/:idOrCode/deliverables/item-status', async (req, reply) => {
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const { itemKey } = aggItemStatusQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await getAggregateItemStatus(Number(row.project_id), Number(row.id), row.team_task_id, row.code, itemKey);
    if (r.kind === 'bad-key') return reply.code(400).send({ ok: false, detail: '产物标识无效' });
    if (r.kind === 'round-not-found') return reply.code(404).send({ ok: false, detail: `第 ${r.roundNo} 轮不存在` });
    if (r.found) return { ok: true, found: true, item: r.item };
    return { ok: true, found: false, item: null, availability: r.availability, availabilityReason: r.availabilityReason, retryable: r.retryable };
  });

  /** C) 仓库文档内容代理（契约 §4.3）：双重重算白名单（归属提交集 ∩ 候选路径集），不是任意仓库读取器。 */
  const repoContentQuery = z.object({
    repoId: z.string().regex(/^\d{1,20}$/),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    path: z.string().min(1).max(512)
      .refine(p => !p.startsWith('/') && !p.includes('\\') && !p.includes('\u0000') && !p.split('/').includes('..'),
        { message: 'path 含非法字符或路径段' }),
    roundNo: z.coerce.number().int().positive().optional(),
    disposition: z.enum(['inline', 'attachment']).default('attachment'),
  });
  app.get('/api/requirements/:idOrCode/deliverables/repo-content', { compress: false }, async (req, reply) => {
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const { repoId, commit, path, roundNo, disposition } = repoContentQuery.parse(req.query ?? {});
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await getRepoDeliverableContent({
      projectId: Number(row.project_id), requirementId: Number(row.id), teamTaskId: row.team_task_id,
      requirementCode: row.code, repoId, commit, path, roundNo, disposition,
    });
    if (r.kind === 'round-not-found') return reply.code(404).send({ ok: false, detail: `第 ${roundNo} 轮不存在` });
    if (r.kind === 'not-found') return reply.code(404).send({ ok: false, detail: '附件不存在或不属于本需求本轮产物' });
    return reply.type(r.contentType)
      .header('Content-Disposition', `${r.disposition}; filename*=UTF-8''${encodeURIComponent(r.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(r.bytes);
  });

  /** D) 聚合打包（契约 §4.4）：跨来源批量/全部；语义只读零副作用；ZIP-1 物理去重 + 流式写出。 */
  const aggZipBody = z.object({
    roundNo: z.coerce.number().int().positive().optional(),
    rounds: z.enum(['current', 'all']).default('current'),
    items: z.array(z.object({
      sourceType: z.enum(['agent-result', 'task-attachment', 'repo-commit']),
      fileRef: z.string().min(1).max(512).optional(),
      repoId: z.string().regex(/^\d{1,20}$/).optional(),
      commit: z.string().regex(/^[0-9a-f]{40}$/).optional(),
      path: z.string().min(1).max(512).optional(),
    })).optional(),
  });
  app.post('/api/requirements/:idOrCode/deliverables/aggregate-zip', { compress: false }, async (req, reply) => {
    const { idOrCode } = deliverablesIdParam.parse(req.params);
    const body = aggZipBody.parse(req.body ?? {});
    if (body.rounds === 'all' && body.roundNo !== undefined) {
      return reply.code(400).send({ ok: false, detail: 'rounds=all 时不得指定 roundNo' });
    }
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    const r = await buildAggregateZip({
      projectId: Number(row.project_id), requirementId: Number(row.id), teamTaskId: row.team_task_id,
      requirementCode: row.code, roundNo: body.roundNo, rounds: body.rounds, items: body.items,
    });
    if (r.kind === 'round-not-found') return reply.code(404).send({ ok: false, detail: `第 ${body.roundNo} 轮不存在` });
    if (r.kind === 'not-found') return reply.code(404).send({ ok: false, detail: '附件不存在或不属于本需求本轮产物' });
    return reply.type('application/zip')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(r.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .header('X-Deliverables-Skipped', String(r.skippedPre))
      .send(r.stream);
  });

  /** 发送给项目 Agent 团队（需求管理队列）：入队，队首无未完成条目时立即创建任务。
   *  REQ-2026-1031：仅「待评审(review)」状态可入队（批量/单条发送共同入口的服务端防线）；
   *  校验收敛在本路由层——enqueueRequirement 另有 dispatch(team)/Webhook 自动入队/队列管理
   *  三个调用方，状态语义各不相同，严禁下沉一刀切（设计文档 §3.1） */
  app.post('/api/requirements/:id/send-team', async req => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    // REQ-2026-1489：发送入队 → developer 级；先授权后 review-only 校验（浏览者得 403 而非 422，不泄露状态）
    await requireProjectRole(user, Number(row.project_id), 'developer');
    if (row.status !== 'review') {
      throw new AdapterError(`需求当前为「${STATUS_LABEL[row.status] || row.status}」，仅「待评审」状态可发送入队`);
    }
    const r = await enqueueRequirement(String(id), { operator: userActor(user) });
    // REQ-2026-1764（设计 D4.2）：send-team 审计 + queued 事件 operator 透传
    annotateAudit(req, { action: 'requirement.send_team', resourceType: 'requirement', resourceId: String(id), projectId: Number(row.project_id), detail: { code: row.code, entryId: r.entry.id } });
    return { ok: true, ...r };
  });

  /** REQ-2026-1733（设计 §8.3/§9.2，AC4）：批量下发——单次编排提交（替代前端浏览器逐条循环）。
   *  门禁沿用 send-team 口径（developer 级，先授权后逐条业务校验）；逐条复用 enqueueRequirement
   *  既有幂等（已在队列 → duplicate 分类，不重复建条目；uniq_rq_req 唯一约束并发兜底）；
   *  选中顺序经 requirementIds 数组传递，入队 position 顺序语义由服务端保持；
   *  逐条错误隔离（单条失败不中断批次），响应键名与 fe batchSendMapResults 已钉契约对齐：
   *  {batchId, results:[{requirementId, status:'sent'|'queued'|'queueFailed'|'duplicate'|'failure', detail?, entry?}]}。
   *  同批次重复提交幂等：第二次全部命中 duplicate，不产生重复队列条目。 */
  app.post('/api/projects/:projectId/requirements/batch-send', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    const body = batchSendBody.parse(req.body ?? {});
    await requireProjectRole(user, projectId, 'developer');
    // 团队与流程互斥（与 dispatchRequirement 同口径 422）
    if (body.teamId?.trim() && body.workflowDefinitionId != null) {
      throw new AdapterError('流程下发与团队目标互斥，请只选择一种下发方式');
    }
    const batchId = randomUUID();
    const results: Array<{ requirementId: number; status: string; detail?: string; entry?: unknown }> = [];
    for (const rid of body.requirementIds) {
      try {
        const row = await findRequirement(String(rid));
        if (!row) throw new AdapterError(`需求 ${rid} 不存在`);
        if (Number(row.project_id) !== projectId) throw new AdapterError(`需求 ${rid} 不属于本项目`);
        // review-only 服务端防线与 send-team 逐字同口径（批量/单条共同入口语义）
        if (row.status !== 'review') {
          throw new AdapterError(`需求当前为「${STATUS_LABEL[row.status] || row.status}」，仅「待评审」状态可发送入队`);
        }
        const r = await enqueueRequirement(String(rid), {
          teamId: body.teamId?.trim() || null,
          workflowDefinitionId: body.workflowDefinitionId ?? null,
          operator: userActor(user), // REQ-2026-1764（设计 D4.2）：批量入队操作者透传
        });
        const e = r.entry;
        // 条目终态分类（deriveEnqueueOutcome 同口径）：sent=已入队并派发；failed=入队成功队首派发失败；其余=排队中
        const status = e.status === 'sent' ? 'sent' : e.status === 'failed' ? 'queueFailed' : 'queued';
        results.push({
          requirementId: rid, status,
          ...(e.status === 'failed' && e.error ? { detail: e.error } : {}),
          entry: e,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 重复入队 422 前缀契约（「该需求已在需求队列中」，views-overview.js 分流正则同源）→ duplicate 幂等分类
        const duplicate = msg.startsWith('该需求已在需求队列中');
        results.push({ requirementId: rid, status: duplicate ? 'duplicate' : 'failure', detail: msg });
      }
    }
    // REQ-2026-1764（设计 D2/§4.4）：批量下发审计——计数摘要，不落逐条请求体
    annotateAudit(req, {
      action: 'requirement.batch_send', resourceType: 'project', resourceId: String(projectId), projectId,
      detail: {
        batchId, total: results.length,
        sent: results.filter(x => x.status === 'sent').length,
        queued: results.filter(x => x.status === 'queued').length,
        duplicate: results.filter(x => x.status === 'duplicate').length,
        failed: results.filter(x => x.status === 'failure' || x.status === 'queueFailed').length,
      },
    });
    return { ok: true, batchId, results };
  });

  /** REQ-2026-1761（设计 docs/design/2026-12-27-req-2026-1761/design.md §2，additive）：批量下发「确认前」只读就绪预检。
   *  门禁与 batch-send 完全同档同序（developer 级，先授权后业务；浏览者 403 同文案，不泄露需求状态）；
   *  服务层仅只读 SELECT 组装（零写副作用，不 enqueue/不派发/不改权限调度/不增删队列条目）；
   *  预检结果不是放行凭证——提交仍由 batch-send 服务端逐条复核（AC8，提交路径零改动）。
   *  流程模式边界（v1）：仅支持团队目标；raw body 含 workflowDefinitionId 在 zod 之前显式 422
   *  （仿 transition online 守卫先例，冻结文案而非 ZodError 400；不静默剥离，避免语义漂移）。 */
  app.post('/api/projects/:projectId/requirements/batch-precheck', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    const rawBody = req.body;
    if (rawBody != null && typeof rawBody === 'object' && 'workflowDefinitionId' in (rawBody as Record<string, unknown>)) {
      throw new AdapterError('就绪预检当前仅支持团队目标，流程下发请在提交时校验');
    }
    const body = precheckBody.parse(rawBody ?? {});
    await requireProjectRole(user, projectId, 'developer');
    return { ok: true, ...(await getBatchPrecheck(projectId, body)) };
  });

  /** 该需求的 Agent 任务历史（REQ-2026-1489：按需求所属项目门禁 viewer 级；不存在改 404 与详情类一致） */
  app.get('/api/requirements/:id/tasks', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    const row = await findRequirement(String(id));
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${id} 不存在` });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return { ok: true, items: await listAgentTasks({ requirementId: id, limit: 50 }) };
  });

  /** 状态流转（服务端状态机校验） */
  app.post('/api/requirements/:id/transition', async req => {
    const user = requestUser(req);
    const { id } = idParam.parse(req.params);
    // REQ-2026-1489：状态流转 → developer 级（先授权，后业务校验）
    const row = await findRequirement(String(id));
    if (!row) throw new AdapterError(`需求 ${id} 不存在`);
    await requireProjectRole(user, Number(row.project_id), 'developer');
    // REQ-2026-1740：online 已并入 done——legacy 目标值显式 422（先于 zod 枚举解析，
    // 保证冻结文案而非 ZodError 400；设计契约 §3.1.2，错误优先级：401→404→403→422(online)→400(zod)→422(状态机)）
    if ((req.body as { to?: unknown } | null)?.to === 'online') {
      throw new AdapterError('已上线状态已并入已完成');
    }
    const body = transitionBody.parse(req.body ?? {});
    const requirement = await transitionRequirement(String(id), body.to, body.note);
    // REQ-2026-1764（设计 D2）：状态流转审计（from/to；单轮置 done 的用户完成出口由此覆盖）
    annotateAudit(req, { action: 'requirement.transition', resourceType: 'requirement', resourceId: String(id), projectId: Number(row.project_id), detail: { from: row.status, to: body.to } });
    if (body.to === 'cancelled') {
      // REQ-2026-1492：需求人工取消同样解除等待——释放指向它的 pending 依赖边（best-effort，
      // 不影响 transition 结果；漏释放边由满足口径兜底），并推进项目队列让依赖就绪的条目尽快补位。
      // 落点路由层：transitionRequirement 的唯一调用方即本路由，规避
      // requirement-service → dependency-service → queue-service → requirement-service 循环依赖
      await releaseDependenciesOnCancelledTarget(requirement.projectId, requirement.id).catch(() => undefined);
      void advanceProject(requirement.projectId).catch(() => undefined);
      // REQ-2026-1569（§2.7）：multi 待确认期间需求取消联动——round_done 条目收敛 cancelled
      //（transitionRequirement multi 分支已清待确认标记；single 无 round_done 行，0 行零副作用）
      if (requirement.executionMode === 'multi') {
        await convergeRoundDoneOnCancel(requirement.id).catch(() => undefined);
      }
    }
    // REQ-2026-1601（实现期偏差，TL 评审追认，契约见设计 §5.1 delta）→ REQ-2026-1740（D2）：改挂「进入 done」——
    // 流转至 done 时附加非阻断提示信号 appAccessMissing（additive 可选字段：true = 项目尚未登记访问 URL，前端可提示补充登记）。
    // best-effort：查询失败省略字段，不影响流转结果；STATUS_FLOW / completed_at / requirement_event 逐字节不变（设计 §5 硬边界）。
    // 前端仍可按设计 §5 自行 GET /app-access 兜底，本字段仅为省一次往返的便利信号。
    let appAccessMissing: boolean | undefined;
    if (body.to === 'done') {
      appAccessMissing = await isAppAccessMissing(requirement.projectId).catch(() => undefined);
    }
    return { ok: true, requirement, ...(appAccessMissing === undefined ? {} : { appAccessMissing }) };
  });
}
