/**
 * REQ-2026-1759：执行批次 A/B 对比 —— 只读批量聚合服务。
 * 契约唯一来源：docs/design/2026-12-27-req-2026-1759-batch-compare.md（§4 后端契约，冻结稿）。
 *
 * 纪律（设计 §2/§4.1/§4.10）：
 *  - 全链路只读：零 DB 写、零 DDL、零上游写、零队列推进；withTx 内首句 SET TRANSACTION READ ONLY；
 *  - 恒定 4 条批量 SQL（code 解析 / 可见性 / 执行历史 / 轮次 refs），全部 = ANY($1::…) 集合参数，
 *    空集短路，事务内单客户端顺序执行；百分位/仲裁在 JS 纯函数内完成，无逐需求 N+1；
 *  - 聚合 SQL 失败直接上抛走全局错误（attachListBadges 纪律：不静默降级成误导性数值）；
 *  - 上游 getTeamTask 仅对 team winner（事务外执行，不占用 DB 连接）：分批并发 + 单次超时 +
 *    终态快照缓存 + 失败按需求级降级 null（DB 是权威数据，AC 快照是 best-effort 补充）；
 *  - 缺失指标 = null 绝不记 0；样本数 < SMALL_SAMPLE_N 回传小样本旗标；未完成需求单列成桶；
 *  - 执行通道仅取 requirement_execution.channel 真实列，禁止从任何日期/时间字段推断通道（验收 6）；
 *  - 越权/不存在的需求静默过滤，仅回传 filteredCount，不泄露存在性（验收 3）。
 *
 * 不改任何枢纽文件：阈值常量为 import 复用；startTimeoutAttempts / normName / winner 仲裁口径
 * 为逐字复刻私有小函数或既有口径（注释引用出处），见各处行内注记。
 *
 * REQ-2026-1775（E06，additive-only）：既有八项指标 key/口径/行序与 CSV 冻结列序逐字不变；新增：
 *  - 五项角色/质量指标（tlCallsPerReq / tlTechExecRate / tokensPerReq / firstPassRate / reworkCountAvg），
 *    各自 sampleCount 与可追溯分母口径（notes 回传）；事件类指标数据源 = AC 任务事件流
 *    （listTaskEventsPaged，≤10 页/≤1000 条，超限截断剔出样本），TL 识别 = 绑定团队 teamRole=LEADER
 *    （回落 team_config_snapshot members role=leader）；solo/workflow 无事件流不进事件类样本；
 *  - 第 5 条批量 SQL：team_config_snapshot（winner 任务最新绑定行）→ versionMix/models/skillVersions
 *    标注与混合组归组数据（mixedCodes）；需求类型口径 = requirement.source 列（基线无独立类型列）；
 *  - comparison 四类情形判定元数据（重叠/样本过少/模型不同/需求类型不同）+ teamDiff，仅提示不做因果判定；
 *  - 选样上限明确中文报错（每组 50/合计 100，不静默截断）；limits/supportedShareParams 回传 +
 *    GET limits 端点供分享链接打开前预校验（仅原页面参数 a/b/team/since/until）。
 */
import { z } from 'zod';
import type { UserDto } from './user-service';
import { withTx } from '../db/pool';
import { cstToUtc, getTeamTask, listTaskEventsPaged, type TeamTaskEvent } from '../adapters/agentteams-task';
// 配置快照类型（type-only import，零运行时依赖引入；REQ-2026-1770 E01 既有契约）
import type { SnapshotMember, SnapshotModelItem, SnapshotSkillRef } from './team-config-snapshot-service';
// 阈值单一事实源（设计 §1：exported const，import 复用，不改 requirement-team-service.ts）
import { SUBTASK_START_STALL_MS } from './requirement-team-service';
// usage JSONB → token 合计（空/无数字 → null，绝不记 0；REQ-2026-1604 既有导出）
import { sumUsageTokens } from './requirement-round-service';
import { statusLabelOf, type ExecUsageItem } from './requirement-service';
// 按任务绑定解析原实例/原 workspace 上游上下文（既有导出；凭证失败抛 AdapterError → 需求级降级）
import { resolveBoundTaskContext } from './agent-team-service';
// REQ-2026-1743 P1-B 限流原语（零依赖；limit 读时取值，<=0 直通回退档）
import { allSettledWithConcurrency, concurrencyFromEnv, createLimiter } from './concurrency';

/* ---------------- 冻结常量与 DTO（设计 §4.6/§4.7） ---------------- */

/** 小样本阈值（冻结常量，服务端计算并回传旗标，前端只渲染不自行判定） */
export const SMALL_SAMPLE_N = 5;

/** REQ-2026-1775 选样上限（单一事实源：路由 zod 与响应 limits/GET limits 端点共用；超限明确报错不静默截断） */
export const BATCH_COMPARE_LIMITS = { perGroup: 50, total: 100 } as const;

/** REQ-2026-1775 分享链接兼容参数（原页面冻结参数集，views-batch-compare.js canonicalPath 同口径；
 *  顺序即 canonical 顺序 a,b,team,since,until；超出集合的参数不属于原页面契约） */
export const SUPPORTED_SHARE_PARAMS: readonly string[] = ['a', 'b', 'team', 'since', 'until'];

/** REQ-2026-1775 事件流读取上限（与 requirement-subtask-replay-service 冻结上限同口径：
 *  ≤10 页 × ≤100 条/页，合计 ≤1000；超限如实截断 → 该需求剔出事件类指标样本，不静默计入） */
export const EVENT_PAGE_LIMIT = 100;
export const MAX_EVENT_PAGES = 10;
export const MAX_EVENTS = 1000;

/** REQ-2026-1775 TL 执行类（技术执行）事件类型集：执行者角色行为（接手执行/提交结果/执行中阻塞上报）；
 *  其余 TL 事件（派发/改派/返修/验收/提醒/恢复等）为协调类。口径注记随 notes 回传可追溯。 */
export const TL_TECH_EXEC_EVENT_TYPES: ReadonlySet<string> = new Set([
  'subtask_acknowledged', 'subtask_submitted', 'blocked_reported',
]);

/** 未完成桶状态集（设计 §3：review/sent/designing/dev/test/deploy；cancelled 单列） */
const UNFINISHED_STATUSES = ['review', 'sent', 'designing', 'dev', 'test', 'deploy'] as const;
/** statusCounts 八键（与 requirement-service STATUS_LABEL 活键同序；REQ-2026-1740 online 已并入 done） */
const STATUS_KEYS = ['review', 'sent', 'designing', 'done', 'dev', 'test', 'deploy', 'cancelled'] as const;

/** 指标 DTO（设计 §4.6 通用规则）：value=null 前端显「—」；numerator/denominator 仅比率类指标回传 */
export interface MetricDto {
  value: number | null;
  sampleCount: number;
  smallSample: boolean;
  betterDirection: 'higher' | 'lower' | 'neutral';
  numerator?: number;
  denominator?: number;
}

/** 请求体（路由 zod 校验后的形状；两端点共用，设计 §4.2） */
export interface BatchCompareInput {
  a: string[];
  b: string[];
  team?: string;
  since?: string;
  until?: string;
}

/** 需求行（SQL ① 投影；BIGINT id 经 pg 返回字符串，消费点 Number 归一）
 *  REQ-2026-1775 additive：source 列（需求类型口径；DB NOT NULL DEFAULT 'local'，旧测试夹具缺省 → null 不造数） */
interface ReqRow {
  id: string | number;
  code: string;
  project_id: number;
  title: string;
  status: string;
  sent_at: string | null;
  created_at: string;
  completed_at: string | null;
  team_task_id: string | null;
  source?: string | null;
}

/** REQ-2026-1775 配置快照行（SQL ⑤ 投影；winner 任务最新绑定行，pickLatestConfigs 取首条） */
interface ConfigRow {
  id: string | number;
  team_task_id: string;
  round_no: number;
  attempt_no: number;
  captured_at: string;
  members: SnapshotMember[] | null;
  model: SnapshotModelItem[] | null;
  skill_refs: SnapshotSkillRef[] | null;
  version_mix: boolean;
}

/** REQ-2026-1775 单需求事件流统计（纯函数 analyzeRoleEvents 产物；eventId 去重后计数） */
export interface RoleEventStats {
  /** actor=TL 的事件数（TL 调用数口径） */
  tlCalls: number;
  /** TL 执行类（技术执行）事件数 */
  tlTechExecEvents: number;
  /** subtask_revision_requested 事件数（任意 actor；需求级返修信号） */
  reworkCount: number;
  /** subtask_accepted 事件数（任意 actor；进入验收证据） */
  acceptedCount: number;
}

/** REQ-2026-1775 winner 任务配置标注（无快照行 → 全 null，不造数） */
export interface ConfigAnnotation {
  versionMix: boolean | null;
  models: string[] | null;
  skillVersions: string[] | null;
}

/** REQ-2026-1775 每任务事件取数状态（编排内部；终态随快照缓存） */
interface TaskRoleData {
  stats: RoleEventStats | null;
  fetchFailed: boolean;
  truncated: boolean;
  leaderIds: string[];
}

/** REQ-2026-1775 buildItem 角色/质量标注入参（缺省 = 无事件/配置证据，事件类字段 null） */
export interface RoleAnnotationInput {
  stats: RoleEventStats | null;
  eventsDegraded: boolean;
  tlKnown: boolean;
  config: ConfigAnnotation | null;
}

/** REQ-2026-1775 四类对比情形判定元数据（仅样本可比性提示，不做因果/优劣判定；AC4） */
export interface ComparisonMeta {
  overlap: { codes: string[]; count: number };
  smallSample: { a: boolean; b: boolean; threshold: number };
  modelDiff: { a: string[]; b: string[]; differs: boolean; known: boolean };
  reqTypeDiff: { a: string[]; b: string[]; differs: boolean };
  teamDiff: { a: string[]; b: string[]; differs: boolean };
}

/** REQ-2026-1775 前端提示契约（FE IMPLEMENTATION §1.3）：服务端判定优先，FE 原样展示 message、按 kind 去重。
 *  文案纪律：仅陈述事实 +「请谨慎解读」，不含因果/优劣结论。 */
export interface ComparisonWarning {
  kind: 'overlap' | 'smallSample' | 'modelDiff' | 'reqTypeDiff';
  message: string;
}

/** 执行历史行（SQL ③ 投影；已按 requirement_id, sent_at DESC NULLS LAST, id DESC 排序） */
interface ExecRow {
  requirement_id: string | number;
  channel: string;
  task_id: string;
  team_name: string | null;
  attempt: number;
  sent_at: string | null;
  finished_at: string | null;
  outcome: string;
  usage: unknown;
}

/** 轮次行（SQL ④ 投影；已按 requirement_id, round_no DESC 排序；subTaskCount 回落数据源） */
interface RoundRow {
  requirement_id: string | number;
  round_no: number;
  task_id: string | null;
  channel: string;
  deliverable_refs: Record<string, unknown> | null;
}

/** items 元素（下钻与 CSV 同源，设计 §4.7 冻结形状） */
export interface BatchCompareItem {
  code: string;
  id: number;
  title: string;
  status: string;
  statusLabel: string;
  channel: string | null;
  teamName: string | null;
  sentAt: string | null;
  firstSentAt: string | null;
  completedAt: string | null;
  deliveryDurationMs: number | null;
  execCount: number;
  reassigned: boolean;
  subTaskCount: number | null;
  subtaskTotal: number | null;
  startTimeoutSubtaskCount: number | null;
  firstStartWaitP50Ms: number | null;
  tokenTotal: number | null;
  acDegraded: boolean;
  /* ---- REQ-2026-1775 additive 标注字段（下钻/归组/提示用；null=缺证据不造数） ---- */
  /** 需求类型口径 = requirement.source 列（local/yunxiao/jira…；基线无独立类型列，notes 披露） */
  reqType: string | null;
  /** 跨版本旗标（team_config_snapshot.version_mix；null=无配置快照证据） */
  versionMix: boolean | null;
  /** 配置快照模型名（去重排序；null=无快照或无模型列） */
  models: string[] | null;
  /** 执行模型展示串（models join('、')；FE modelDiff 兜底集合比较消费；null=无模型证据） */
  modelName: string | null;
  /** 配置快照 Skill 版本引用 skill@ref（去重排序；null=无快照或无 skill_refs） */
  skillVersions: string[] | null;
  /** 版本展示串（bcReqMeta 同口径：混合组 → null；否则 skillVersions join('、')；无快照 → null） */
  versionLabel: string | null;
  /** TL 调用数（事件流 actor=TL 去重计数；null=不可评估/降级/无 TL 证据） */
  tlCalls: number | null;
  /** TL 行为总数（=tlCalls，下钻分母展示用；键名对齐 FE 消费契约 §1.2） */
  tlActionTotal: number | null;
  /** TL 技术执行行为数（执行类事件；键名对齐 FE 消费契约 §1.2） */
  tlTechExecCount: number | null;
  /** 返修次数（subtask_revision_requested 计数；0 为真实值；null=事件流不可用） */
  reworkCount: number | null;
  /** 首次通过（无返修且≥1次验收；null=未进入验收或事件流不可用） */
  firstPass: boolean | null;
  /** 事件类证据降级旗标（快照失败/事件流失败/截断/停用/无法识别 TL；solo/workflow 恒 false） */
  eventsDegraded: boolean;
}

export interface GroupResult {
  requested: number;
  filteredCount: number;
  visible: number;
  total: number;
  statusCounts: Record<string, number>;
  unfinished: { count: number; byStatus: Record<string, number> };
  cancelledCount: number;
  metrics: {
    completionRate: MetricDto;
    firstStartWaitP50Ms: MetricDto;
    firstStartWaitP95Ms: MetricDto;
    startTimeoutRate: MetricDto;
    reassignRate: MetricDto;
    deliveryDurationP50Ms: MetricDto;
    tokensPerCompleted: MetricDto;
    subTaskCountAvg: MetricDto;
    /* ---- REQ-2026-1775 additive 五项（betterDirection 均 neutral，不着优劣色） ---- */
    tlCallsPerReq: MetricDto;
    tlTechExecRate: MetricDto;
    tokensPerReq: MetricDto;
    firstPassRate: MetricDto;
    reworkCountAvg: MetricDto;
  };
  degraded: {
    acFetchFailed: number; usageMissing: number;
    /* REQ-2026-1775 additive：事件流取数失败/截断/无法识别 TL/无配置快照（需求级计数） */
    eventsFetchFailed: number; eventsTruncated: number; tlUnknown: number; configMissing: number;
  };
  items: BatchCompareItem[];
  /* ---- REQ-2026-1775 additive 组级标注（归组/选择/提示数据） ---- */
  /** versionMix=true 的需求编号（跨版本需求默认混合组归组数据；items 已按 code 排序） */
  mixedCodes: string[];
  /** 组内执行团队（去重排序；null teamName 剔除） */
  teamNames: string[];
  /** 组内配置模型名并集（去重排序） */
  models: string[];
  /** 组内需求类型并集（去重排序） */
  reqTypes: string[];
}

export interface BatchCompareResponse {
  ok: true;
  generatedAt: string;
  filters: { team: string | null; since: string | null; until: string | null };
  smallSampleThreshold: number;
  groups: { a: GroupResult; b: GroupResult };
  notes: string[];
  /* ---- REQ-2026-1775 additive ---- */
  /** 四类对比情形判定元数据（结构化，可追溯；仅提示，不做因果/优劣判定） */
  comparison: ComparisonMeta;
  /** 四类情形前端提示（FE 消费契约 §1.3：服务端优先原样展示；与 comparison 同一判定产物） */
  warnings: ComparisonWarning[];
  /** 选样上限（与路由 zod 同源；前端选样/分享链接预校验用） */
  limits: { perGroup: number; total: number };
  /** 分享链接兼容参数集（原页面冻结参数；超出集合不属原页面契约） */
  supportedShareParams: string[];
}

/** 冻结口径注记（设计 §8 逐字；服务端回传、前端原样展示） */
export const BATCH_COMPARE_NOTES: string[] = [
  '样本单元 = 需求最近一次执行（最近下发 wins、相等取团队）；重试不重复计样本。',
  '完成率 = 完成需求 / (样本 − 已取消)；未完成需求单列成桶，不计入完成侧均值；缺失指标显「—」，不记 0。',
  '首次启动等待 = 子任务指派(assignedAt??createdAt) → 最近心跳(lastHeartbeatAt)；长回合 worker 心跳冻结在接手时刻（REQ-2026-1569），该值即接手等待；多次心跳时为指派→最近心跳上界。阈值口径对齐 SUBTASK_START_STALL_MS(10min)/start 判定。',
  '启动超时占比 = 平台 start-timeout 提醒≥1 次，或无心跳且超 10min 未接手的子任务 / 快照子任务总数（含已取消；历史口径覆盖终态子任务，与实时预警仅评估非终态不同）。',
  '改派 = 需求被再次派发（执行历史≥2 行，含重试与换团队/通道）；子任务级改派回放见执行记录抽屉（REQ-2026-1758）。',
  '交付时长 = 首次派发 → 完成全程（含重试等待），仅完成需求，取 P50。',
  'Token = 完成需求最近一次执行用量均值；团队用量为延迟补采（best-effort），缺失剔除不计零。',
  '子任务数为复杂度代理，不着优劣色；solo 结构恒 0，team 快照失败回落轮次收敛持久化值。',
  '样本数 < 5 标记小样本；快照不可用/用量缺失按需求级降级并在明细标注。',
  '时段按 UTC 瞬间半开窗口 [since, until) 过滤最近派发时刻；执行通道仅取 requirement_execution.channel 真实列，不从日期推断。',
  '分享链接按打开者权限还原：不可见/不存在的需求静默过滤，仅回传被过滤条数。',
  /* ---- REQ-2026-1775 additive 口径注记（新五项指标分母可追溯；AC1/AC3/AC4/AC5） ---- */
  '每需求 TL 调用数 = 任务事件流中 actor 为 TL 的事件数均值（eventId 去重）；TL = 绑定团队 teamRole=LEADER 的 agent（回落配置快照 members role=leader），事件 actorId 精确匹配；样本 = 事件流可读且能识别 TL 的 team 需求。',
  'TL 技术执行行为占比 = TL 执行类事件（subtask_acknowledged 接手执行 / subtask_submitted 提交结果 / blocked_reported 执行中阻塞上报）/ TL 事件总数；其余 TL 事件为协调类；事件级分母（sampleCount = TL 事件总数，与启动超时占比的子任务级分母约定一致）。',
  '单需求 Token = 最近一次执行用量可求和的全部需求均值（不限完成态）；与「单完成需求 Token」（仅 done）分母口径分列；缺失剔除不计零。',
  '首次通过率 = 无 subtask_revision_requested 且 ≥1 次 subtask_accepted 的需求 / 事件流可读且 ≥1 次验收的 team 需求；未进入验收的需求不计入分母。',
  '返修次数 = 需求事件流 subtask_revision_requested 事件数均值；样本 = 事件流可读的 team 需求（0 返修为有效样本）；事件流读取上限 10 页/1000 条，超限截断的需求剔出事件类指标样本。',
  'solo/workflow 通道无子任务事件流，不进事件类指标样本；事件流取数失败/截断/停用/无法识别 TL 按需求级降级 null，并在明细 eventsDegraded 标注。',
  '需求类型口径 = requirement.source 列（local/yunxiao/jira 等来源类型；基线无独立类型列）；版本/模型标注来自 winner 任务 team_config_snapshot 最新绑定行（round_no/attempt_no/captured_at 最新），无快照 = null 不造数。',
  '跨版本需求（version_mix=true）默认归入混合组（组级 mixedCodes），手选纳入时按明细 versionMix 显式标注「混合组」；同团队不同版本对比可按 skillVersions/models 分组。',
  '重叠样本/样本过少/模型不同/需求类型不同四类提示（comparison 判定元数据）仅为样本可比性提醒，不构成任何因果或优劣结论；重叠样本 = 两组有效样本（过滤后）编号交集，不回显被过滤编号。',
  '选样上限：每组 50、A/B 合计 100；超限明确报错（400 中文 detail），不静默截断。分享链接仅支持原页面参数 a/b/team/since/until（supportedShareParams）。',
];

/* ---------------- 纯函数核心（export 供 node:test 直接复算，设计 §7） ---------------- */

/** 组内去重（设计 §4.2）：trim 后按字符串精确去重，保留首次出现顺序；空串防御剔除（路由 zod 已拒空串）。
 *  重复编号不报错（验收 2）；A/B 之间允许重叠，各自独立计样本。 */
export function dedupCodes(codes: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const c of codes) {
    const t = String(c ?? '').trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

/** 缺省归一后的统一校验（tokenOverviewRange 同纪律：先归一再校验；起==止合法=空窗口；跨度上限 366 天） */
const windowRangeCheck = z.object({
  since: z.string().datetime({ offset: true }),
  until: z.string().datetime({ offset: true }),
}).refine(r => Date.parse(r.since) <= Date.parse(r.until), 'since 不能晚于 until')
  .refine(r => Date.parse(r.until) - Date.parse(r.since) <= 366 * 86400000, '时间范围不能超过 366 天');

/** 窗口归一（设计 §4.2）：半开 [since, until)；仅 since → until=服务器当前时刻；仅 until → since 无下界；
 *  均缺省 → 全历史（双 null）。归一后 since>until / 跨度>366 天 → ZodError（全局 400）。
 *  时间一律按 UTC 瞬间比较（毫秒时间戳），禁止任何「按日期字符串截断」逻辑（验收 9）。 */
export function normalizeWindow(
  since: string | undefined, until: string | undefined, nowMs: number,
): { sinceMs: number | null; untilMs: number | null } {
  const s = since ? Date.parse(since) : null;
  let u = until ? Date.parse(until) : null;
  if (s !== null && u === null) u = nowMs;
  if (s !== null && u !== null) {
    windowRangeCheck.parse({ since: new Date(s).toISOString(), until: new Date(u).toISOString() });
  }
  return { sinceMs: s, untilMs: u };
}

/** 名称归一 —— 逐字复刻 requirement-service.ts 私有 normName（REQ-2026-1548 §3.4）：
 *  null/空串/纯空白 → null；非空原样返回（不 trim 改写、不截断、不造数）。 */
export const normName = (v: string | null | undefined): string | null => (v && v.trim() ? v : null);

/** winner 执行仲裁（设计 §4.4，口径逐字同 attachLastExecution「最近下发 wins、相等取团队」）：
 *  - team 候选：活跃 requirement.team_task_id 对应行优先（须 task_id 匹配），否则历史 team 末条；
 *  - solo 候选：非 team 行（含 workflow）末条；
 *  - 均有 → sent_at 新者胜（NULL 视 0），相等取 team；仅一方 → 该方；无行 → null。
 *  入参 execRows 须已按 SQL ③ 排序（sent_at DESC NULLS LAST, id DESC）；channel 透传真实列值。 */
export function pickWinner(
  req: { team_task_id: string | null },
  execRows: readonly ExecRow[],
): { winner: ExecRow | null; channel: string | null } {
  let histTeam: ExecRow | null = null;
  let histSolo: ExecRow | null = null;
  for (const r of execRows) {
    if (r.channel === 'team') { if (!histTeam) histTeam = r; }
    else if (!histSolo) histSolo = r;
  }
  const team = req.team_task_id
    ? (execRows.find(r => r.channel === 'team' && r.task_id === req.team_task_id) ?? histTeam)
    : histTeam;
  const solo = histSolo;
  const ts = (v: string | null | undefined): number => new Date(v ?? 0).getTime();
  if (team && solo) {
    return ts(team.sent_at) >= ts(solo.sent_at)
      ? { winner: team, channel: team.channel }
      : { winner: solo, channel: solo.channel };
  }
  if (team) return { winner: team, channel: team.channel };
  if (solo) return { winner: solo, channel: solo.channel };
  return { winner: null, channel: null };
}

/** 百分位（冻结 R-7 线性插值，设计 §4.6）：升序排序后 idx=(n−1)×p；lo=floor；hi=ceil；
 *  v=arr[lo]+(arr[hi]−arr[lo])×(idx−lo)；结果四舍五入为整数毫秒。空样本 → null；n=1 → 该值。 */
export function percentileR7(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const arr = [...values].sort((x, y) => x - y);
  const idx = (arr.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  const v = arr[lo] + (arr[hi] - arr[lo]) * (idx - lo);
  return Math.round(v);
}

/** 从子任务 metadata 提取平台 start-timeout fallback 已尝试次数（>0 才有意义，否则 null）——
 *  逐字复刻 requirement-team-service.ts:554-562 私有 startTimeoutAttempts（设计 §1/§4.6.3）；
 *  结构防御逐层 is-object，平台内部字段形状变化只降级 null（回退启发式），不抛错。 */
export function extractStartTimeoutAttempts(raw: Record<string, unknown>): number | null {
  const meta = (raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, unknown>;
  const fb = (meta._fallback && typeof meta._fallback === 'object' ? meta._fallback : {}) as Record<string, unknown>;
  const strategies = (fb.strategies && typeof fb.strategies === 'object' ? fb.strategies : {}) as Record<string, unknown>;
  const startTimeout = (strategies['start-timeout'] && typeof strategies['start-timeout'] === 'object'
    ? strategies['start-timeout'] : {}) as Record<string, unknown>;
  const n = Number(startTimeout.attempts ?? 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** AC 快照分析结果（子任务级样本，跨需求合并前的单需求形态） */
export interface SnapshotAnalysis {
  /** 等待样本（整数毫秒）：hb≠null ∧ startRef≠null → max(0, hb−startRef) */
  waits: number[];
  /** startTimeout 旗标子任务数（权威信号或兜底启发式） */
  timeoutCount: number;
  /** 快照子任务总数（含已取消；启动超时分母，设计 §4.6.3） */
  total: number;
}

/** 历史口径子任务分析（设计 §4.6.2/§4.6.3，纯函数 nowMs 入参确定性可复算）：
 *  - 全量 raw subTasks（含终态子任务——历史质量口径需要覆盖已完成/已取消，与 live 检测仅非终态不同）；
 *  - startRef = cstToUtc(assignedAt) ?? cstToUtc(createdAt)；hb = cstToUtc(lastHeartbeatAt)；
 *  - 等待样本：hb≠null ∧ startRef≠null → max(0, hb−startRef)；hb=null 不进等待样本（进超时判定）；
 *  - startTimeout 旗标：① 权威信号 attempts≥1；或 ② 兜底启发式 hb=null ∧ startRef≠null ∧
 *    endRef−startRef ≥ SUBTASK_START_STALL_MS（import 复用阈值常量）；
 *  - endRef：任务终态取 cstToUtc(task.updatedAt) ?? nowMs（历史确定性），非终态取 nowMs（live 语义）；
 *  - 心跳停滞（kind='heartbeat'）不计入本指标；不做房间活跃度交叉验证（零额外上游调用）。 */
export function analyzeSnapshot(
  rawSubTasks: readonly unknown[], taskStatus: string, taskUpdatedAt: unknown, nowMs: number,
): SnapshotAnalysis {
  const terminal = taskStatus === 'completed' || taskStatus === 'failed' || taskStatus === 'cancelled';
  const endRef = terminal ? (cstToUtc(taskUpdatedAt)?.getTime() ?? nowMs) : nowMs;
  const waits: number[] = [];
  let timeoutCount = 0;
  for (const raw of rawSubTasks) {
    if (!raw || typeof raw !== 'object') continue;
    const o = raw as Record<string, unknown>;
    const startRef = cstToUtc(o.assignedAt)?.getTime() ?? cstToUtc(o.createdAt)?.getTime() ?? null;
    const hb = cstToUtc(o.lastHeartbeatAt)?.getTime() ?? null;
    if (hb !== null && startRef !== null) waits.push(Math.max(0, hb - startRef));
    const authoritative = extractStartTimeoutAttempts(o) !== null;
    const heuristic = hb === null && startRef !== null && endRef - startRef >= SUBTASK_START_STALL_MS;
    if (authoritative || heuristic) timeoutCount++;
  }
  return { waits, timeoutCount, total: rawSubTasks.length };
}

/* ---------------- REQ-2026-1775 纯函数：上限/事件口径/配置标注/对比元数据 ---------------- */

/** 选样上限与分享参数（GET limits 端点与聚合响应同源；单一事实源 BATCH_COMPARE_LIMITS） */
export function batchCompareLimits(): {
  limits: { perGroup: number; total: number };
  supportedShareParams: string[];
  smallSampleThreshold: number;
} {
  return {
    limits: { perGroup: BATCH_COMPARE_LIMITS.perGroup, total: BATCH_COMPARE_LIMITS.total },
    supportedShareParams: [...SUPPORTED_SHARE_PARAMS],
    smallSampleThreshold: SMALL_SAMPLE_N,
  };
}

/** 事件流取数回退开关（subtaskReplayDisabled 同范式：读时取值，空/0/false/off/no 视同未停用） */
export function batchCompareEventsDisabled(): boolean {
  const v = String(process.env.HD_BATCH_COMPARE_EVENTS_DISABLED ?? '').trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false' && v !== 'off' && v !== 'no';
}

/** actorId → agent localpart（含 agent- 前缀；逐字同口径 requirement-subtask-replay-service agentIdOf，
 *  私有复刻避免引入回放服务运行时依赖）；非 agent- 前缀（人类账号等）→ null */
function actorLocalpart(userId: string): string | null {
  const m = /^@([^:]+):/.exec(userId);
  const lp = m ? m[1] : '';
  return lp.startsWith('agent-') ? lp : null;
}

/** TL 身份集合：绑定团队 teamRole=LEADER（大小写不敏感）的 agentId 优先；
 *  无 LEADER 证据时回落配置快照 members role=leader（agent id=agentId / human id=userId）。
 *  返回排序去重数组；空 = 无法识别 TL（TL 类指标 null，degraded.tlUnknown）。 */
export function leaderIdsOf(
  agents: readonly { agentId: string; teamRole?: string | null }[],
  members: readonly SnapshotMember[] | null | undefined,
): string[] {
  const ids = new Set<string>();
  for (const a of agents) {
    if (a && a.agentId && String(a.teamRole ?? '').toUpperCase() === 'LEADER') ids.add(a.agentId);
  }
  if (ids.size === 0 && Array.isArray(members)) {
    for (const m of members) {
      if (m && m.id && m.role === 'leader') ids.add(m.id);
    }
  }
  return [...ids].sort();
}

/** 单任务事件流角色/质量统计（纯函数可复算）：
 *  - eventId 去重（空 id 不参与，dedupeSortEvents 同纪律）；
 *  - 返修/验收计数与 actor 无关（需求级质量信号）；
 *  - TL 匹配：actorId 全等（human leader userId）或 localpart ∈ leaderIds（agent leader agentId）；
 *  - tlCalls = TL 事件数；tlTechExecEvents = TL 执行类事件数（TL_TECH_EXEC_EVENT_TYPES）。 */
export function analyzeRoleEvents(
  events: readonly TeamTaskEvent[], leaderIds: ReadonlySet<string>,
): RoleEventStats {
  const seen = new Set<string>();
  let tlCalls = 0;
  let tlTechExecEvents = 0;
  let reworkCount = 0;
  let acceptedCount = 0;
  for (const e of events) {
    const id = String(e.eventId ?? '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (e.type === 'subtask_revision_requested') reworkCount++;
    if (e.type === 'subtask_accepted') acceptedCount++;
    const actor = e.actorId ?? '';
    if (!actor) continue;
    const lp = actorLocalpart(actor);
    const isTl = leaderIds.has(actor) || (lp !== null && leaderIds.has(lp));
    if (!isTl) continue;
    tlCalls++;
    if (TL_TECH_EXEC_EVENT_TYPES.has(e.type)) tlTechExecEvents++;
  }
  return { tlCalls, tlTechExecEvents, reworkCount, acceptedCount };
}

/** SQL ⑤ 行 → winner 任务最新配置行（入参须已按 SQL ⑤ 排序：
 *  team_task_id, round_no DESC, attempt_no DESC, captured_at DESC, id DESC；每任务取首条） */
export function pickLatestConfigs(rows: readonly ConfigRow[]): Map<string, ConfigRow> {
  const out = new Map<string, ConfigRow>();
  for (const r of rows) {
    if (!out.has(r.team_task_id)) out.set(r.team_task_id, r);
  }
  return out;
}

/** 配置行 → 标注（无行 → 全 null 不造数；models/skillVersions 去重排序，空值防御剔除） */
export function configAnnotationOf(row: ConfigRow | undefined): ConfigAnnotation {
  if (!row) return { versionMix: null, models: null, skillVersions: null };
  const models = Array.isArray(row.model)
    ? [...new Set(row.model.map(m => String(m?.modelName ?? '')).filter(Boolean))].sort()
    : null;
  const skillVersions = Array.isArray(row.skill_refs)
    ? [...new Set(row.skill_refs.map(s => String(s?.ref ?? '')).filter(Boolean))].sort()
    : null;
  return { versionMix: row.version_mix === true, models, skillVersions };
}

/** 两集合是否不同（排序后逐项比较；任一方为空 → false，无证据不妄断） */
function setsDiffer(a: readonly string[], b: readonly string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  if (a.length !== b.length) return true;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.some((v, i) => v !== sb[i]);
}

/** 四类对比情形判定元数据（AC4：仅提示，不做因果/优劣判定）：
 *  - overlap = 两组有效样本（可见性/团队/时段过滤后 items）需求编号交集——不回显被过滤编号，
 *    沿用 1759 存在性防泄露纪律（越权/不存在需求绝不进响应）；
 *  - smallSample = 组样本数 < SMALL_SAMPLE_N；
 *  - modelDiff.known = 两组均有模型证据；differs 仅 known 时可为 true；
 *  - reqTypeDiff/teamDiff.differs = 两组均有证据且集合不同。 */
export function buildComparisonMeta(a: GroupResult, b: GroupResult): ComparisonMeta {
  const setB = new Set(b.items.map(i => i.code));
  const overlapCodes = a.items.filter(i => setB.has(i.code)).map(i => i.code);
  const modelKnown = a.models.length > 0 && b.models.length > 0;
  return {
    overlap: { codes: overlapCodes, count: overlapCodes.length },
    smallSample: { a: a.total < SMALL_SAMPLE_N, b: b.total < SMALL_SAMPLE_N, threshold: SMALL_SAMPLE_N },
    modelDiff: { a: a.models, b: b.models, known: modelKnown, differs: modelKnown && setsDiffer(a.models, b.models) },
    reqTypeDiff: { a: a.reqTypes, b: b.reqTypes, differs: setsDiffer(a.reqTypes, b.reqTypes) },
    teamDiff: { a: a.teamNames, b: b.teamNames, differs: setsDiffer(a.teamNames, b.teamNames) },
  };
}

/** comparison → 前端提示（FE 消费契约 §1.3；与 FE 本地兜底文案同风格：事实 +「请谨慎解读」，无因果/优劣结论）。
 *  固定顺序 overlap → smallSample → modelDiff → reqTypeDiff；不命中不出条目（FE 按 kind 去重服务端优先）。 */
export function buildComparisonWarnings(meta: ComparisonMeta, a: GroupResult, b: GroupResult): ComparisonWarning[] {
  const out: ComparisonWarning[] = [];
  if (meta.overlap.count > 0) {
    out.push({
      kind: 'overlap',
      message: `A/B 组存在 ${meta.overlap.count} 个重叠需求样本（${meta.overlap.codes.join('、')}）：同一需求同时计入两组，样本不独立，请谨慎解读`,
    });
  }
  if (meta.smallSample.a || meta.smallSample.b) {
    out.push({
      kind: 'smallSample',
      message: `样本过少：A 组样本 ${a.total} 条 / B 组样本 ${b.total} 条，存在低于阈值 ${meta.smallSample.threshold} 的有效样本，请谨慎解读`,
    });
  }
  if (meta.modelDiff.known && meta.modelDiff.differs) {
    out.push({
      kind: 'modelDiff',
      message: `模型不同：A/B 组执行模型不一致（${meta.modelDiff.a.join('、')} ↔ ${meta.modelDiff.b.join('、')}），对比口径不齐，请谨慎解读`,
    });
  }
  if (meta.reqTypeDiff.differs) {
    out.push({
      kind: 'reqTypeDiff',
      message: `需求类型不同：A/B 组需求类型不一致（${meta.reqTypeDiff.a.join('、')} ↔ ${meta.reqTypeDiff.b.join('、')}），对比口径不齐，请谨慎解读`,
    });
  }
  return out;
}

/** team winner 的 AC 快照（getTeamTask 成功产物；失败为 null → 需求级降级） */
export interface AcSnapshot {
  status: string;
  subTasks: unknown[];
  updatedAt: unknown;
}

/** 单需求明细 + 组级聚合中间量（items 与 CSV 同源；设计 §4.7） */
export interface ComputedItem {
  item: BatchCompareItem;
  /** 该需求子任务等待样本（无快照 → 空数组） */
  waitSamples: number[];
  isDone: boolean;
}

/** 单需求明细计算（纯函数；设计 §4.6.5/§4.6.6/§4.6.7/§4.7）：
 *  - firstSentAt = MIN(执行历史 sent_at 非空)，无执行行回落 requirement.sent_at，再回落 created_at；
 *  - 交付时长仅 done ∧ completed_at 可算：max(0, completed_at − firstSentAt)（时钟回拨防御）；
 *  - tokenTotal = sumUsageTokens(winner.usage)，缺失 null 不计零；
 *  - subTaskCount：team 快照成功 → raw subTasks.length；solo → 0（结构事实，计入样本）；
 *    workflow/team 取数失败 → 回落 winner 轮次行 deliverable_refs.subTaskCount（task_id 匹配，数值有限才取），无则 null。 */
export function buildItem(
  req: ReqRow, execRows: readonly ExecRow[], roundRows: readonly RoundRow[],
  snapshot: AcSnapshot | null, nowMs: number,
  /** REQ-2026-1775 additive 可选参：角色/质量/配置标注（缺省 = 无事件与配置证据，新增字段 null） */
  role?: RoleAnnotationInput,
): ComputedItem {
  const { winner, channel } = pickWinner(req, execRows);
  const execCount = execRows.length;
  const sentTimes = execRows
    .map(r => (r.sent_at ? Date.parse(r.sent_at) : NaN))
    .filter(t => Number.isFinite(t));
  const firstSentMs = sentTimes.length
    ? Math.min(...sentTimes)
    : Date.parse(req.sent_at ?? req.created_at);
  const isDone = req.status === 'done';
  const completedMs = isDone && req.completed_at ? Date.parse(req.completed_at) : null;
  const deliveryDurationMs = completedMs !== null && Number.isFinite(firstSentMs)
    ? Math.max(0, completedMs - firstSentMs)
    : null;
  const usage: ExecUsageItem[] | null = winner && Array.isArray(winner.usage) ? winner.usage as ExecUsageItem[] : null;
  const tokenTotal = sumUsageTokens(usage);

  const snap = channel === 'team' && snapshot
    ? analyzeSnapshot(snapshot.subTasks, snapshot.status, snapshot.updatedAt, nowMs)
    : null;

  let subTaskCount: number | null;
  if (channel === 'team' && snap) subTaskCount = snap.total;
  else if (channel === 'solo') subTaskCount = 0;
  else {
    const rr = winner ? roundRows.find(r => r.task_id === winner.task_id) : undefined;
    const refs = rr?.deliverable_refs && typeof rr.deliverable_refs === 'object' ? rr.deliverable_refs : null;
    const v = refs ? refs.subTaskCount : undefined;
    subTaskCount = typeof v === 'number' && Number.isFinite(v) ? v : null;
  }

  // REQ-2026-1775 角色/质量标注（事件类字段仅 team 通道且事件流可读时有值；0/false 为真实值，null=缺证据）
  const stats = role?.stats ?? null;
  const tlKnown = role?.tlKnown === true && stats !== null;
  const cfg = role?.config ?? null;

  const item: BatchCompareItem = {
    code: req.code,
    id: Number(req.id),
    title: req.title,
    status: req.status,
    statusLabel: statusLabelOf(req.status),
    channel,
    teamName: channel === 'team' ? normName(winner?.team_name) : null,
    sentAt: winner?.sent_at ? new Date(winner.sent_at).toISOString() : null,
    firstSentAt: Number.isFinite(firstSentMs) ? new Date(firstSentMs).toISOString() : null,
    completedAt: completedMs !== null && Number.isFinite(completedMs) ? new Date(completedMs).toISOString() : null,
    deliveryDurationMs,
    execCount,
    reassigned: execCount >= 2,
    subTaskCount,
    subtaskTotal: snap ? snap.total : null,
    startTimeoutSubtaskCount: snap ? snap.timeoutCount : null,
    firstStartWaitP50Ms: snap ? percentileR7(snap.waits, 0.5) : null,
    tokenTotal,
    acDegraded: channel === 'team' && !snap,
    reqType: req.source ?? null,
    versionMix: cfg ? cfg.versionMix : null,
    models: cfg ? cfg.models : null,
    modelName: cfg && cfg.models && cfg.models.length > 0 ? cfg.models.join('、') : null,
    skillVersions: cfg ? cfg.skillVersions : null,
    // bcReqMeta 同口径：混合组不标单一版本（null）；单版本集合 join('、')；无证据 null
    versionLabel: cfg && cfg.versionMix !== true && cfg.skillVersions && cfg.skillVersions.length > 0
      ? cfg.skillVersions.join('、') : null,
    tlCalls: tlKnown && stats ? stats.tlCalls : null,
    tlActionTotal: tlKnown && stats ? stats.tlCalls : null,
    tlTechExecCount: tlKnown && stats ? stats.tlTechExecEvents : null,
    reworkCount: stats ? stats.reworkCount : null,
    firstPass: stats && stats.acceptedCount > 0 ? stats.reworkCount === 0 : null,
    eventsDegraded: channel === 'team' ? (role ? role.eventsDegraded : true) : false,
  };
  return { item, waitSamples: snap ? snap.waits : [], isDone };
}

/** 指标 DTO 构造（smallSample 服务端判定：sampleCount < SMALL_SAMPLE_N） */
function metric(
  value: number | null, sampleCount: number, betterDirection: MetricDto['betterDirection'],
  ratio?: { numerator: number; denominator: number },
): MetricDto {
  const m: MetricDto = { value, sampleCount, smallSample: sampleCount < SMALL_SAMPLE_N, betterDirection };
  if (ratio) { m.numerator = ratio.numerator; m.denominator = ratio.denominator; }
  return m;
}

/** 组级指标聚合（纯函数，设计 §4.6 冻结口径）：
 *  未完成桶不计入完成侧均值；完成率分母剔除 cancelled；缺失 null 不计零；小样本旗标。 */
export function computeGroupMetrics(computed: readonly ComputedItem[]): {
  statusCounts: Record<string, number>;
  unfinished: { count: number; byStatus: Record<string, number> };
  cancelledCount: number;
  metrics: GroupResult['metrics'];
  degraded: GroupResult['degraded'];
} {
  const statusCounts: Record<string, number> = {};
  for (const k of STATUS_KEYS) statusCounts[k] = 0;
  for (const c of computed) {
    if (statusCounts[c.item.status] !== undefined) statusCounts[c.item.status]++;
  }
  const byStatus: Record<string, number> = {};
  for (const k of UNFINISHED_STATUSES) byStatus[k] = statusCounts[k];
  const unfinishedCount = UNFINISHED_STATUSES.reduce((s, k) => s + statusCounts[k], 0);
  const cancelledCount = statusCounts.cancelled;
  const total = computed.length;

  // 完成率：done / (|S| − cancelled)；分母 0 → null
  const doneCount = statusCounts.done;
  const completionDen = total - cancelledCount;
  const completionRate = metric(
    completionDen > 0 ? doneCount / completionDen : null, completionDen, 'higher',
    { numerator: doneCount, denominator: completionDen },
  );

  // 首次启动等待 P50/P95：全部等待样本池（子任务级样本，跨需求合并）
  const waitPool = computed.flatMap(c => c.waitSamples);
  const firstStartWaitP50Ms = metric(percentileR7(waitPool, 0.5), waitPool.length, 'lower');
  const firstStartWaitP95Ms = metric(percentileR7(waitPool, 0.95), waitPool.length, 'lower');

  // 启动超时占比：旗标子任务数 / 快照子任务总数（含 cancelled；仅快照成功需求）
  let timeoutNum = 0;
  let timeoutDen = 0;
  for (const c of computed) {
    if (c.item.subtaskTotal !== null && c.item.startTimeoutSubtaskCount !== null) {
      timeoutNum += c.item.startTimeoutSubtaskCount;
      timeoutDen += c.item.subtaskTotal;
    }
  }
  const startTimeoutRate = metric(
    timeoutDen > 0 ? timeoutNum / timeoutDen : null, timeoutDen, 'lower',
    { numerator: timeoutNum, denominator: timeoutDen },
  );

  // 改派率（冻结口径：需求执行级重派，执行历史 ≥2 行；设计 §4.6.4）
  const reassignNum = computed.filter(c => c.item.execCount >= 2).length;
  const reassignDen = computed.filter(c => c.item.execCount >= 1).length;
  const reassignRate = metric(
    reassignDen > 0 ? reassignNum / reassignDen : null, reassignDen, 'lower',
    { numerator: reassignNum, denominator: reassignDen },
  );

  // 交付时长 P50：仅 done ∧ completed_at ∧ firstSentAt 可算样本（未完成桶不参与）
  const durations = computed.map(c => c.item.deliveryDurationMs).filter((v): v is number => v !== null);
  const deliveryDurationP50Ms = metric(percentileR7(durations, 0.5), durations.length, 'lower');

  // 单完成需求 Token：done ∧ usage 可求和；缺失剔除出分子分母不计零，degraded.usageMissing 计数
  const tokenSamples = computed.filter(c => c.isDone && c.item.tokenTotal !== null);
  const tokenSum = tokenSamples.reduce((s, c) => s + (c.item.tokenTotal ?? 0), 0);
  const tokensPerCompleted = metric(
    tokenSamples.length > 0 ? Math.round(tokenSum / tokenSamples.length) : null, tokenSamples.length, 'lower',
  );
  const usageMissing = computed.filter(c => c.isDone && c.item.tokenTotal === null).length;

  // 子任务数（复杂度代理，neutral）：solo=0 计入样本；未知 null 剔除；保留 1 位小数
  const subCounts = computed.map(c => c.item.subTaskCount).filter((v): v is number => v !== null);
  const subTaskCountAvg = metric(
    subCounts.length > 0 ? Math.round((subCounts.reduce((s, v) => s + v, 0) / subCounts.length) * 10) / 10 : null,
    subCounts.length, 'neutral',
  );

  const acFetchFailed = computed.filter(c => c.item.acDegraded).length;

  /* ---- REQ-2026-1775 additive 五项角色/质量指标（betterDirection 均 neutral；缺失 null 不计零） ---- */
  const round1 = (v: number): number => Math.round(v * 10) / 10;

  // 每需求 TL 调用数：样本 = tlCalls 非 null（事件流可读且能识别 TL 的 team 需求）；分母 = 样本需求数
  const tlSamples = computed.filter(c => c.item.tlCalls !== null);
  const tlCallsSum = tlSamples.reduce((s, c) => s + (c.item.tlCalls ?? 0), 0);
  const tlCallsPerReq = metric(
    tlSamples.length > 0 ? round1(tlCallsSum / tlSamples.length) : null, tlSamples.length, 'neutral',
    { numerator: tlCallsSum, denominator: tlSamples.length },
  );

  // TL 技术执行行为占比：事件级分母 = Σ TL 行为总数（仅 tlActionTotal>0 需求贡献）；
  // sampleCount = 分母单元（TL 行为总数）——与既有 startTimeoutRate 子任务级分母冻结约定一致（FE 消费契约 §1.1）
  const tlEventSamples = computed.filter(c => c.item.tlActionTotal !== null && c.item.tlActionTotal > 0);
  const tlTechNum = tlEventSamples.reduce((s, c) => s + (c.item.tlTechExecCount ?? 0), 0);
  const tlEventDen = tlEventSamples.reduce((s, c) => s + (c.item.tlActionTotal ?? 0), 0);
  const tlTechExecRate = metric(
    tlEventDen > 0 ? tlTechNum / tlEventDen : null, tlEventDen, 'neutral',
    { numerator: tlTechNum, denominator: tlEventDen },
  );

  // 单需求 Token：样本 = tokenTotal 非 null 的全部需求（不限完成态；与 tokensPerCompleted 仅 done 分列）
  const tokenReqSamples = computed.filter(c => c.item.tokenTotal !== null);
  const tokenReqSum = tokenReqSamples.reduce((s, c) => s + (c.item.tokenTotal ?? 0), 0);
  const tokensPerReq = metric(
    tokenReqSamples.length > 0 ? Math.round(tokenReqSum / tokenReqSamples.length) : null,
    tokenReqSamples.length, 'neutral',
  );

  // 首次通过率：样本 = firstPass 非 null（事件流可读且 ≥1 次验收）；分子 = 无返修需求数
  const fpSamples = computed.filter(c => c.item.firstPass !== null);
  const fpNum = fpSamples.filter(c => c.item.firstPass === true).length;
  const firstPassRate = metric(
    fpSamples.length > 0 ? fpNum / fpSamples.length : null, fpSamples.length, 'neutral',
    { numerator: fpNum, denominator: fpSamples.length },
  );

  // 返修次数：样本 = reworkCount 非 null（事件流可读的 team 需求；0 返修为有效样本）；分母 = 样本需求数
  const rwSamples = computed.filter(c => c.item.reworkCount !== null);
  const rwSum = rwSamples.reduce((s, c) => s + (c.item.reworkCount ?? 0), 0);
  const reworkCountAvg = metric(
    rwSamples.length > 0 ? round1(rwSum / rwSamples.length) : null, rwSamples.length, 'neutral',
    { numerator: rwSum, denominator: rwSamples.length },
  );

  return {
    statusCounts,
    unfinished: { count: unfinishedCount, byStatus },
    cancelledCount,
    metrics: {
      completionRate, firstStartWaitP50Ms, firstStartWaitP95Ms, startTimeoutRate,
      reassignRate, deliveryDurationP50Ms, tokensPerCompleted, subTaskCountAvg,
      tlCallsPerReq, tlTechExecRate, tokensPerReq, firstPassRate, reworkCountAvg,
    },
    // 事件/配置类降级计数由编排层按上游取数状态覆盖（纯函数不感知上游；此处缺省 0）
    degraded: { acFetchFailed, usageMissing, eventsFetchFailed: 0, eventsTruncated: 0, tlUnknown: 0, configMissing: 0 },
  };
}

/* ---------------- CSV（设计 §4.9 冻结列序 + 公式注入转义 + RFC4180 + BOM/CRLF） ---------------- */

/** 冻结列序（表头中文；脱敏：仅下列列，不含 owner/用户名/agent 名/taskId/roomId/usage 明细/凭证） */
export const CSV_HEADER = [
  '组别', '需求编号', '标题', '状态', '状态中文', '执行通道', '执行团队',
  '最近派发时间', '首次派发时间', '完成时间', '交付时长(ms)', '执行次数', '是否改派',
  '子任务数', '启动超时子任务数', '首次启动等待中位数(ms)', 'Token合计',
] as const;

/** 公式注入转义（冻结算法，逐单元格）：
 *  1. 值字符串化（null/undefined → 空串）；
 *  2. 首字符 ∈ {=,+,-,@} 或码点 ≤0x1F 或 ==0x7F → 前置单引号 '（不改其余内容，保数据 fidelity）；
 *  3. RFC4180 quoting：含 , " CR LF 之一 → 整体双引号包裹，内部 " doubling 为 ""。 */
export function csvEscapeCell(v: unknown): string {
  let s = v === null || v === undefined ? '' : String(v);
  if (s.length > 0) {
    const first = s.codePointAt(0) ?? 0;
    if (s[0] === '=' || s[0] === '+' || s[0] === '-' || s[0] === '@' || first <= 0x1F || first === 0x7F) {
      s = "'" + s;
    }
  }
  if (/[",\r\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
  return s;
}

/** items → CSV 行（时间列 ISO UTC；数值 null → 空串不写 0；是否改派 ∈ {是,否}） */
function csvRow(group: 'A' | 'B', i: BatchCompareItem): unknown[] {
  return [
    group, i.code, i.title, i.status, i.statusLabel, i.channel ?? '', i.teamName ?? '',
    i.sentAt ?? '', i.firstSentAt ?? '', i.completedAt ?? '', i.deliveryDurationMs ?? '',
    i.execCount, i.reassigned ? '是' : '否', i.subTaskCount ?? '', i.startTimeoutSubtaskCount ?? '',
    i.firstStartWaitP50Ms ?? '', i.tokenTotal ?? '',
  ];
}

/** CSV 字节（UTF-8 带 BOM；行内逗号连接，行间 CRLF；无样本 → 仅表头）。导出与聚合共用同一计算产物。 */
export function renderCsvBytes(groups: { a: GroupResult; b: GroupResult }): Buffer {
  const rows: unknown[][] = [
    [...CSV_HEADER],
    ...groups.a.items.map(i => csvRow('A', i)),
    ...groups.b.items.map(i => csvRow('B', i)),
  ];
  const text = rows.map(r => r.map(csvEscapeCell).join(',')).join('\r\n');
  return Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(text, 'utf8')]);
}

/* ---------------- 限流 / 并发 / 终态缓存（设计 §4.8；进程内内存态，best-effort 多副本说明见 notes 外设计 §4.8） ---------------- */

/** 用户级滑动窗口时间戳（聚合+导出合计；60s 窗口） */
const rateWindows = new Map<number, number[]>();
/** 全局并发 FIFO 排队（异常必释放，原语自带）；读时取值支持运行时开关 */
const globalLimiter = createLimiter(() => concurrencyFromEnv('HD_BATCH_COMPARE_CONCURRENCY', 2));
/** 终态快照缓存（仅 completed/failed/cancelled，快照不可变）；FIFO 逐出，容量上限 500。
 *  REQ-2026-1775 additive：终态任务事件流同样不可变，随快照缓存派生统计（role，小对象不存原始事件） */
const acCache = new Map<string, {
  status: string; subTasks: unknown[]; updatedAt: unknown; fetchedAt: number;
  role: TaskRoleData | null;
}>();
const AC_CACHE_CAP = 500;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

/** 用户级限流：超限 429（statusCode 透传通道，requireAdminForbidden 先例）；<=0 回退档不限流 */
function checkRateLimit(userId: number, nowMs: number): void {
  const limit = concurrencyFromEnv('HD_BATCH_COMPARE_RATE_PER_MIN', 10);
  if (limit <= 0) return;
  const win = (rateWindows.get(userId) ?? []).filter(t => nowMs - t < 60_000);
  if (win.length >= limit) {
    throw Object.assign(new Error('对比请求过于频繁，请稍后重试'), { statusCode: 429 });
  }
  win.push(nowMs);
  rateWindows.set(userId, win);
}

function cacheGet(taskId: string, nowMs: number): { snap: AcSnapshot; role: TaskRoleData | null } | null {
  const ttl = concurrencyFromEnv('HD_BATCH_COMPARE_CACHE_TTL_MS', 60_000);
  const e = acCache.get(taskId);
  if (!e) return null;
  if (ttl <= 0 || nowMs - e.fetchedAt >= ttl) { acCache.delete(taskId); return null; }
  return { snap: { status: e.status, subTasks: e.subTasks, updatedAt: e.updatedAt }, role: e.role };
}

function cachePut(taskId: string, snap: AcSnapshot, role: TaskRoleData | null, nowMs: number): void {
  if (!TERMINAL_STATUSES.has(snap.status)) return; // 非终态不缓存
  if (acCache.size >= AC_CACHE_CAP) {
    const oldest = acCache.keys().next().value;
    if (oldest !== undefined) acCache.delete(oldest);
  }
  acCache.set(taskId, { ...snap, role, fetchedAt: nowMs });
}

/** REQ-2026-1775 事件流游标翻页（与 getSubtaskReplay 冻结上限/游标循环防御同口径）：
 *  ≤MAX_EVENT_PAGES 页 × ≤EVENT_PAGE_LIMIT 条，合计 ≤MAX_EVENTS；超限 truncated=true（调用方剔出样本）。
 *  每页超时沿用 AC 预算（acTimeoutMs>0 才覆盖 adapter 缺省）；失败上抛由调用方需求级降级。 */
async function fetchTaskEvents(
  bound: { taskApiBase: string; team: { accessToken: string } }, taskId: string, timeoutMs: number,
): Promise<{ events: TeamTaskEvent[]; truncated: boolean }> {
  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({
      baseUrl: bound.taskApiBase,
      accessToken: bound.team.accessToken,
      taskId,
      cursor,
      limit: EVENT_PAGE_LIMIT,
      ...(timeoutMs > 0 ? { timeoutMs } : {}),
    });
    for (const e of page.events) {
      if (events.length < MAX_EVENTS) events.push(e);
    }
    if (!page.nextCursor) return { events, truncated: false };
    if (events.length >= MAX_EVENTS || p === MAX_EVENT_PAGES - 1 || seenCursors.has(page.nextCursor)) {
      return { events, truncated: true };
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { events, truncated: false };
}

/* ---------------- 编排（withTx 只读 + 事务外上游取数） ---------------- */

/** 样本（可见性 + 团队/时段过滤后的需求及其 winner） */
interface Sample {
  req: ReqRow;
  execRows: ExecRow[];
  winner: ExecRow | null;
  channel: string | null;
}

async function computeBatchCompare(user: UserDto, input: BatchCompareInput, nowMs: number): Promise<BatchCompareResponse> {
  const a = dedupCodes(input.a);
  const b = dedupCodes(input.b);
  const { sinceMs, untilMs } = normalizeWindow(input.since, input.until, nowMs);
  const team = input.team && input.team.trim() ? input.team.trim() : null;
  const codes = [...new Set([...a, ...b])];

  // withTx 只读事务：恒定 ≤5 条批量 SQL（admin 跳过可见性；空集短路），单客户端顺序执行（设计 §4.10；
  // REQ-2026-1775 additive 第 5 条 team_config_snapshot，仅 team 执行行存在时执行）
  const data = await withTx(async tx => {
    await tx.exec('SET TRANSACTION READ ONLY'); // DB 级零写入保证（fn 内首句）
    // ① code → requirement（去重后 A+B 合集，一次取回；命中 uniq_req code；REQ-2026-1775 additive source 列）
    const reqs = await tx.query<ReqRow>(
      'SELECT id, code, project_id, title, status, sent_at, created_at, completed_at, team_task_id, source ' +
      'FROM requirement WHERE code = ANY($1::text[])',
      [codes],
    );
    // ② 批量可见性（口径逐字对齐 resolveProjectRole/ownedProjectIds，批量化为恒定 1 条 SQL；admin 直通跳过）
    let visibleProjectIds: Set<number> | null = null; // null = admin 全部可见
    if (user.role !== 'admin') {
      visibleProjectIds = new Set<number>();
      const pids = [...new Set(reqs.map(r => Number(r.project_id)))];
      if (pids.length > 0) {
        const keys = [...new Set([user.displayName, user.username].map(s => String(s ?? '').trim().toLowerCase()).filter(Boolean))];
        const rows = await tx.query<{ id: number }>(
          'SELECT p.id FROM project p WHERE p.id = ANY($1::int[]) ' +
          'AND ( LOWER(TRIM(p.owner)) = ANY($2::text[]) ' +
          'OR EXISTS (SELECT 1 FROM project_member pm WHERE pm.project_id = p.id AND pm.user_id = $3) )',
          [pids, keys, user.id],
        );
        visibleProjectIds = new Set(rows.map(r => Number(r.id)));
      }
    }
    const visible = reqs.filter(r => visibleProjectIds === null || visibleProjectIds.has(Number(r.project_id)));
    const ids = visible.map(r => Number(r.id));
    let execs: ExecRow[] = [];
    let rounds: RoundRow[] = [];
    if (ids.length > 0) {
      // ③ 执行历史（winner/改派/Token/时长；命中 idx_req_exec_req）
      execs = await tx.query<ExecRow>(
        'SELECT requirement_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome, usage ' +
        'FROM requirement_execution WHERE requirement_id = ANY($1::bigint[]) ' +
        'ORDER BY requirement_id, sent_at DESC NULLS LAST, id DESC',
        [ids],
      );
      // ④ 轮次 refs（subTaskCount 回落；命中 idx_rer_req）
      rounds = await tx.query<RoundRow>(
        'SELECT requirement_id, round_no, task_id, channel, deliverable_refs ' +
        'FROM requirement_execution_round WHERE requirement_id = ANY($1::bigint[]) ' +
        'ORDER BY requirement_id, round_no DESC',
        [ids],
      );
    }
    // ⑤ REQ-2026-1775 additive：team 执行任务的配置快照（版本/模型标注；命中 idx_tcs_project_req 前缀外的
    //    team_task_id 集合扫描——批量 ANY 一次取回，空集短路；排序保证 pickLatestConfigs 每任务取最新绑定行）
    let configs: ConfigRow[] = [];
    const teamTaskIds = [...new Set(execs.filter(e => e.channel === 'team').map(e => e.task_id))];
    if (teamTaskIds.length > 0) {
      configs = await tx.query<ConfigRow>(
        'SELECT id, team_task_id, round_no, attempt_no, captured_at, members, model, skill_refs, version_mix ' +
        'FROM team_config_snapshot WHERE team_task_id = ANY($1::text[]) ' +
        'ORDER BY team_task_id, round_no DESC, attempt_no DESC, captured_at DESC, id DESC',
        [teamTaskIds],
      );
    }
    return { visible, execs, rounds, configs };
  });

  const configsByTask = pickLatestConfigs(data.configs);

  const visibleByCode = new Map(data.visible.map(r => [r.code, r]));
  const execByReq = new Map<number, ExecRow[]>();
  for (const r of data.execs) {
    const k = Number(r.requirement_id);
    const list = execByReq.get(k) ?? [];
    list.push(r);
    execByReq.set(k, list);
  }
  const roundsByReq = new Map<number, RoundRow[]>();
  for (const r of data.rounds) {
    const k = Number(r.requirement_id);
    const list = roundsByReq.get(k) ?? [];
    list.push(r);
    roundsByReq.set(k, list);
  }

  // 过滤顺序：可见性 → 团队 → 时段（设计 §4.5）；filteredCount 只计可见性剔除
  const selectSamples = (groupCodes: string[]): Sample[] => {
    const out: Sample[] = [];
    for (const code of groupCodes) {
      const req = visibleByCode.get(code);
      if (!req) continue;
      const execRows = execByReq.get(Number(req.id)) ?? [];
      const { winner, channel } = pickWinner(req, execRows);
      // 团队过滤：winner channel='team' 且 normName(team_name) 精确匹配；solo/workflow/无历史剔除
      if (team !== null && !(channel === 'team' && normName(winner?.team_name) === team)) continue;
      // 时段过滤：锚点 = COALESCE(requirement.sent_at, created_at)（最近派发时刻），UTC 瞬间半开窗
      const anchor = Date.parse(req.sent_at ?? req.created_at);
      if (sinceMs !== null && anchor < sinceMs) continue;
      if (untilMs !== null && anchor >= untilMs) continue;
      out.push({ req, execRows, winner, channel });
    }
    return out;
  };
  const samplesA = selectSamples(a);
  const samplesB = selectSamples(b);

  // 上游 AC 快照（事务外执行，不占用 DB 连接）：仅 team winner，每任务至多 1 次/请求（终态缓存命中除外）
  const targets = new Map<string, { projectId: number; requirementId: number }>();
  for (const s of [...samplesA, ...samplesB]) {
    if (s.channel === 'team' && s.winner) {
      targets.set(s.winner.task_id, { projectId: Number(s.req.project_id), requirementId: Number(s.req.id) });
    }
  }
  const snapshots = new Map<string, AcSnapshot | null>(); // null = 取数失败（需求级降级）
  // REQ-2026-1775：每任务事件流角色统计（仅 team winner 且快照成功才取事件流；终态随快照缓存）
  const roleByTask = new Map<string, TaskRoleData>();
  const thunks: Array<() => Promise<void>> = [];
  const acTimeoutMs = concurrencyFromEnv('HD_BATCH_COMPARE_AC_TIMEOUT_MS', 5000);
  const eventsDisabled = batchCompareEventsDisabled();
  for (const [taskId, ctx] of targets) {
    const cached = cacheGet(taskId, nowMs);
    if (cached) {
      snapshots.set(taskId, cached.snap);
      if (cached.role) roleByTask.set(taskId, cached.role);
      continue;
    }
    thunks.push(async () => {
      try {
        const bound = await resolveBoundTaskContext(ctx.projectId, ctx.requirementId, { taskId });
        const resp = await getTeamTask({
          baseUrl: bound.taskApiBase,
          accessToken: bound.team.accessToken,
          taskId,
          // <=0 回退档：不覆盖 adapter 缺省（timeoutMs=0 会立即超时，非回退语义）
          ...(acTimeoutMs > 0 ? { timeoutMs: acTimeoutMs } : {}),
        });
        const raw = (resp.task ?? {}) as Record<string, unknown>;
        const nested = raw.task && typeof raw.task === 'object' ? raw.task as Record<string, unknown> : {};
        const snap: AcSnapshot = {
          status: resp.status || String(raw.status ?? nested.status ?? ''),
          subTasks: Array.isArray(raw.subTasks) ? raw.subTasks : [],
          updatedAt: raw.updatedAt ?? nested.updatedAt,
        };
        snapshots.set(taskId, snap);
        // REQ-2026-1775：TL 身份（绑定团队 LEADER 优先，回落配置快照 members）+ 事件流统计
        const leaderIds = leaderIdsOf(
          bound.team.members?.agents ?? [],
          configsByTask.get(taskId)?.members,
        );
        let role: TaskRoleData = { stats: null, fetchFailed: false, truncated: false, leaderIds };
        if (!eventsDisabled) {
          try {
            const { events, truncated } = await fetchTaskEvents(bound, taskId, acTimeoutMs);
            role = truncated
              ? { stats: null, fetchFailed: false, truncated: true, leaderIds }
              : { stats: analyzeRoleEvents(events, new Set(leaderIds)), fetchFailed: false, truncated: false, leaderIds };
          } catch {
            // 事件流失败独立降级（快照仍有效）：事件类指标 null，不伪造计数
            role = { stats: null, fetchFailed: true, truncated: false, leaderIds };
          }
        }
        roleByTask.set(taskId, role);
        cachePut(taskId, snap, role, Date.now());
      } catch {
        // 404/401/403/超时/网络/凭证缺失 → 该需求子任务级指标 null、acDegraded=true；不静默记零、不伪造快照
        snapshots.set(taskId, null);
      }
    });
  }
  await allSettledWithConcurrency(thunks, concurrencyFromEnv('HD_BATCH_COMPARE_AC_CONCURRENCY', 4));

  const buildGroup = (groupCodes: string[], samples: Sample[]): GroupResult => {
    const visibleCount = groupCodes.filter(c => visibleByCode.has(c)).length;
    // REQ-2026-1775 事件/配置降级计数（按上游取数状态；纯函数聚合不感知上游）
    let eventsFetchFailed = 0;
    let eventsTruncated = 0;
    let tlUnknown = 0;
    let configMissing = 0;
    const computed = samples.map(s => {
      const isTeam = s.channel === 'team' && !!s.winner;
      const taskId = isTeam && s.winner ? s.winner.task_id : null;
      const snapOk = isTeam && taskId !== null && (snapshots.get(taskId) ?? null) !== null;
      const role = taskId !== null ? roleByTask.get(taskId) : undefined;
      const cfg = taskId !== null ? configAnnotationOf(configsByTask.get(taskId)) : null;
      if (isTeam && taskId !== null) {
        if (!configsByTask.has(taskId)) configMissing++;
        if (snapOk && role?.fetchFailed) eventsFetchFailed++;
        if (snapOk && role?.truncated) eventsTruncated++;
        if (role && role.stats && role.leaderIds.length === 0) tlUnknown++;
      }
      // 事件类证据降级：快照失败 / 无事件状态 / 统计 null（失败/截断/停用）/ 无法识别 TL
      const eventsDegraded = isTeam
        && (!snapOk || !role || role.stats === null || role.leaderIds.length === 0);
      const roleInput: RoleAnnotationInput = isTeam
        ? {
          stats: role?.stats ?? null,
          eventsDegraded,
          tlKnown: !!role && role.stats !== null && role.leaderIds.length > 0,
          config: cfg,
        }
        : { stats: null, eventsDegraded: false, tlKnown: false, config: null };
      return buildItem(
        s.req, s.execRows, roundsByReq.get(Number(s.req.id)) ?? [],
        snapOk && taskId !== null ? (snapshots.get(taskId) ?? null) : null,
        nowMs,
        roleInput,
      );
    });
    const agg = computeGroupMetrics(computed);
    const items = computed.map(c => c.item).sort((x, y) => (x.code < y.code ? -1 : x.code > y.code ? 1 : 0));
    // REQ-2026-1775 组级标注（归组/选择/提示数据；去重排序）
    const mixedCodes = items.filter(i => i.versionMix === true).map(i => i.code);
    const teamNames = [...new Set(items.map(i => i.teamName).filter((v): v is string => v !== null))].sort();
    const models = [...new Set(items.flatMap(i => i.models ?? []))].sort();
    const reqTypes = [...new Set(items.map(i => i.reqType).filter((v): v is string => v !== null))].sort();
    return {
      requested: groupCodes.length,
      filteredCount: groupCodes.length - visibleCount,
      visible: visibleCount,
      total: samples.length,
      ...agg,
      degraded: { ...agg.degraded, eventsFetchFailed, eventsTruncated, tlUnknown, configMissing },
      items,
      mixedCodes,
      teamNames,
      models,
      reqTypes,
    };
  };

  const groupA = buildGroup(a, samplesA);
  const groupB = buildGroup(b, samplesB);
  const comparisonMeta = buildComparisonMeta(groupA, groupB);
  return {
    ok: true,
    generatedAt: new Date(nowMs).toISOString(),
    filters: {
      team,
      since: sinceMs !== null ? new Date(sinceMs).toISOString() : null,
      until: untilMs !== null ? new Date(untilMs).toISOString() : null,
    },
    smallSampleThreshold: SMALL_SAMPLE_N,
    groups: { a: groupA, b: groupB },
    notes: BATCH_COMPARE_NOTES,
    // REQ-2026-1775 additive：四类情形判定元数据 + 前端提示 + 选样上限/分享参数（与 GET limits 同源）
    comparison: comparisonMeta,
    warnings: buildComparisonWarnings(comparisonMeta, groupA, groupB),
    limits: { perGroup: BATCH_COMPARE_LIMITS.perGroup, total: BATCH_COMPARE_LIMITS.total },
    supportedShareParams: [...SUPPORTED_SHARE_PARAMS],
  };
}

/** 批量聚合端点入口（POST 仅为承载大 code 数组，零写入）：用户级限流 + 全局并发 FIFO。
 *  聚合 SQL 失败直接上抛（attachListBadges 纪律）；上游失败已按需求级降级。 */
export async function batchCompare(user: UserDto, input: BatchCompareInput): Promise<BatchCompareResponse> {
  const nowMs = Date.now();
  checkRateLimit(user.id, nowMs);
  return await globalLimiter.run(() => computeBatchCompare(user, input, nowMs));
}

/** CSV 导出入口：与聚合共用同一计算产物（同源必然一致）+ 同一限流窗口。
 *  文件名 batch-compare-<yyyyMMdd-HHmmss>.csv（UTC 时刻）。 */
export async function batchCompareCsv(user: UserDto, input: BatchCompareInput): Promise<{ fileName: string; bytes: Buffer }> {
  const out = await batchCompare(user, input);
  const d = new Date(out.generatedAt);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${p2(d.getUTCMonth() + 1)}${p2(d.getUTCDate())}-${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  return { fileName: `batch-compare-${stamp}.csv`, bytes: renderCsvBytes(out.groups) };
}