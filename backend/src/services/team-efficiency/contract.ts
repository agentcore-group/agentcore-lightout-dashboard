// REQ-2026-1773（产线观测 E04）：项目级团队效能聚合——DTO 契约与口径定义（冻结）。
// 设计契约：docs/design/2026-12-28-req-2026-1773-team-efficiency.md。
// 样本口径与 delivery-insight 单一事实源：完成需求集 = SQL_COMPLETED（completed_at 半开窗 + status done，
// 一需求一行天然去重，含全部尝试/轮次）；P90/首次通过率/Token 中位数直接复用 computeTabValues，杜绝口径漂移。
// 纪律：缺数一律 null（前端显「—」），不造数、未采集不当零；比率 0..1；时长分钟；百分位 ceil(n×r) 1-based。

import type { TeamRef } from '../delivery-insight/contract';

/** 四卡 key（首版冻结；「待核查占比」E05 上线前不定义、不渲染） */
export type TeamEfficiencyCardKey = 'p90' | 'once' | 'median' | 'trace';

/** 样本列表 metric 筛选（与卡片分母一一对应；completed=全样本） */
export type SampleMetric = 'completed' | 'p90' | 'once' | 'median' | 'trace';

export interface TeamEfficiencyCard {
  key: TeamEfficiencyCardKey;
  label: string;
  unit: '时长' | '%' | '万';
  better: 1 | -1;
  /** 指标值（P90=分钟；once/trace=0..1 比率；median=万 Token）；空样本 → null */
  value: number | null;
  /** 分母（参与该指标计算的样本数；与样本列表 metric 筛选后 total 一致） */
  sample: number;
  /** 比率卡分子（once/trace 携带，供人工核对；p90/median 无分子概念 → 缺省） */
  numerator?: number;
  definition: string;
}

/** 角色表行（四列冻结：参与执行数/活跃中位数/模型调用/Token） */
export interface TeamEfficiencyRoleRow {
  role: string;
  /** 参与执行数：该角色有参与证据（阶段事件或轮次参与人）的执行（需求×taskId）去重计数 */
  participatedExecutions: number;
  /** 参与需求数（去重） */
  participatedRequirements: number;
  /** 活跃中位数（分钟）：每需求该角色处理区间并集后跨需求中位数；无区间 → null */
  activeMedianMin: number | null;
  /** 活跃样本数（可计算区间的需求数） */
  activeSample: number;
  /** 模型调用：角色级调用次数无持久化归属记录 → 恒 null（不造数） */
  modelCalls: number | null;
  /** Token：角色级用量无持久化归属记录 → 恒 null（不造数） */
  tokens: number | null;
  /** modelCalls/tokens 不可得原因（中文用户可见；与 delivery-insight UNAVAILABLE_REASON 同范式） */
  unavailableReason: string | null;
  /** 参与证据引用（最近 ≤10 条，供前端从角色行打开指定轮次定位） */
  evidenceRefs: TeamEfficiencyEvidenceRef[];
}

export interface TeamEfficiencyEvidenceRef {
  requirementId: number;
  code: string;
  roundNo: number | null;
  taskId: string;
}

/** 样本行（一需求一行，id 主键天然去重；含人工核对所需全部事实） */
export interface TeamEfficiencySampleRow {
  requirementId: number;
  code: string;
  title: string;
  /** winning 团队归属（与 delivery-insight §2.4-9 同口径）；null=未归属（计入全局、不计团队行） */
  teamKey: string | null;
  teamName: string | null;
  sentAt: string | null;
  completedAt: string;
  /** 交付墙钟分钟（缺 sent_at → null，P90 排除并披露） */
  durationMin: number | null;
  attemptCount: number;
  roundCount: number;
  /** 首轮首次执行 outcome=success（首次通过率分子事实） */
  onceSuccess: boolean;
  /** 全部执行行用量有效（Token 中位数样本事实） */
  completeUsage: boolean;
  /** 全周期 Σtotal Token（完整样本才有值；缺失不当零） */
  totalTokens: number | null;
  /** Trace 可归属（=completeUsage：全部执行已按任务归属采集到有效用量） */
  traceAttributable: boolean;
  /** 该需求有参与证据的角色集合（样本列表 role 筛选用） */
  roleKeys: string[];
  /** 轮次引用（供前端打开指定轮次；round_no 升序） */
  rounds: { roundNo: number; taskId: string | null; scope: string; status: string }[];
  /** winning 执行投影（最后一次 outcome=success 的执行，winningTeamOf 同序；供样本行打开指定轮次定位）。
   *  roundNo 经轮次归类（事件映射优先/legacy → null）；无成功执行 → null（不造数） */
  winning: { channel: 'team' | 'solo'; taskId: string; roundNo: number | null; attempt: number } | null;
}

export interface TeamEfficiencyMeta {
  sources: string[];
  /** 完成需求样本总数（once/trace 卡分母） */
  sampleCompleted: number;
  /** 用量完整覆盖率（=trace 卡 value，交付概览 meta.usageCoverage 同口径） */
  usageCoverage: number | null;
  /** P90 样本数（durationMin 非缺） */
  durationSample: number;
  /** 缺 sent_at 被排除的完成需求数（披露，不当 0） */
  excludedNoSent: number;
  /** winning 未归属完成需求数（披露） */
  unattributedCompleted: number;
  /** Trace 可归属口径披露 */
  traceNote: string;
  /** 角色统计口径与覆盖披露 */
  roleNote: string;
}

export interface TeamEfficiencyResp {
  ok: true;
  projectId: number;
  since: string;
  until: string;
  generatedAt: string;
  /** 当前团队过滤（null=全部） */
  team: string | null;
  /** 团队全集（筛选下拉；mergeTeams 与交付概览同口径） */
  teams: TeamRef[];
  cards: TeamEfficiencyCard[];
  roles: TeamEfficiencyRoleRow[];
  meta: TeamEfficiencyMeta;
}

export interface TeamEfficiencySamplesResp {
  ok: true;
  projectId: number;
  since: string;
  until: string;
  team: string | null;
  metric: SampleMetric;
  /** 角色过滤（null=全部；过滤后 total 可小于卡片分母，前端标注作用范围） */
  role: string | null;
  page: number;
  pageSize: number;
  /** 去重后行数（metric 筛选后、分页前；无 role 过滤时 = 对应卡片分母） */
  total: number;
  items: TeamEfficiencySampleRow[];
}

/* ---------------- 口径定义（冻结文案，前端 tooltip/披露同源） ---------------- */

export const CARD_DEFINITIONS: Record<TeamEfficiencyCardKey, { label: string; unit: '时长' | '%' | '万'; better: 1 | -1; definition: string }> = {
  p90: {
    label: '交付耗时 P90', unit: '时长', better: -1,
    definition: '首次下发至完成墙钟分钟，含等待/返工/全轮次；排序后 ceil(n×0.9) 位；缺 sent_at 排除并披露。与交付概览「交付耗时 P90」同口径（delivery-insight computeTabValues.p90）',
  },
  once: {
    label: '首次通过率', unit: '%', better: 1,
    definition: '首轮首次执行 outcome=success 的完成需求占比（legacy 无轮次行取全部执行首条）；执行成功≠验收达标。与交付概览「首次执行完成率」同口径（delivery-insight computeTabValues.once）',
  },
  median: {
    label: '单需求 Token 中位数', unit: '万', better: -1,
    definition: '全部执行用量齐全的完成需求，全周期 Σtotal 中位数（万 Token）；缺失不当零。与交付概览「单需求 Token」同口径（delivery-insight computeTabValues.median）',
  },
  trace: {
    label: 'Trace 可归属覆盖率', unit: '%', better: 1,
    definition: '完成需求中全部执行行均已按任务归属采集到有效用量的占比（团队通道=REQ-2026-1546 SLS agentcore.task_id 精确归属采集成功；单兵=任务绑定用量抄写）；与交付概览 meta.usageCoverage 同口径',
  },
};

/** 角色级模型调用/Token 不可得原因（基线无角色级持久化归属；E02 角色统计未含于冻结基线，不造数、不以执行级用量冒充角色级） */
export const ROLE_USAGE_UNAVAILABLE_REASON =
  '角色级模型调用与 Token 无持久化归属记录：执行用量按模型聚合（无角色维度），阶段事件仅记录处理角色与时刻；E02 角色统计未含于本基线。不造数，待角色级采集落地后启用';

export const TRACE_NOTE =
  'Trace 可归属 = 执行行 usage 非空且有效：团队通道用量仅由 SLS agentcore.task_id 精确归属采集写入（REQ-2026-1546），非空即存在可归属 trace span 的持久化证据；单兵为任务绑定用量抄写。未采集/窗口外保持 null，不当零';

export const ROLE_NOTE =
  '角色参与证据 = agent_task_stage 阶段事件（payload.agentRole/taskId）∪ 轮次收敛参与人（deliverable_refs.participants，按导入团队快照映射岗位角色）；活跃区间为阶段事件相邻配对并集（观测近似，monitor 周期采样，非精确活跃时长）；领队不推进需求阶段，其参与仅由轮次参与人证据覆盖';

/** 样本列表默认页大小与上限（路由 zod 同源） */
export const SAMPLE_PAGE_SIZE_DEFAULT = 20;
export const SAMPLE_PAGE_SIZE_MAX = 100;

/** 默认时间窗口：近 30 天（E04 冻结；delivery-insight 缺省 8 天不适用本页签） */
export const TEAM_EFFICIENCY_DEFAULT_DAYS = 30;