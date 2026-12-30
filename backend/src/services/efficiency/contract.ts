// REQ-2026-1785（产线效能 be-data）：效能聚合数据层 DTO 契约（冻结信封，字段可 additive 扩展）。
// 父任务 01MAXTTVY5ZMVDFWZN7NDDM109；数据口径 = design.zip SPEC.md「数据和验收」段。
// 路径/信封为冻结契约核心；如需调整路径须先在任务室公告并同步 FE。
//
// 计时口径（AC6/AC7）：时间全部程序核算、UTC 存储传输——
// - 并行分轨不重复计时：并行区间总耗时 parallelTotalMs = 区间并集（墙钟跨度内），
//   且 ≤ 各分轨串行求和 serialSumMs；overall 同时给出 wallClockMs/parallelTotalMs/serialSumMs 三值；
// - 未知/取消不伪造零耗时：缺失一律 null + notes（DETAIL_NOT_COLLECTED 语义），绝不记 0；
// - 1774 首次验收+返修+复验合并同一 QA 任务口径：同一子任务多次指派分段在角色轨内取并集，
//   跨角色重叠亦取并集（复审约 51 分钟内的前端处理约 26 分 38 秒不能相加）。
//
// 复用纪律（AC13）：本层为只读聚合编排，统计/归因/证据全部调用既有服务族
// （requirement-round-service / requirement-round-stats-service / execution-attempt-stats-service /
//  requirement-observation-service / requirement-subtask-replay-service / collab-attribution-service /
//  requirement-evidence-service / team-config-snapshot-service / review-fix-evidence-service /
//  optimization-suggestion-service），不新建同职责平行服务；区间并集直接复用 E02 unionMs/unionIntervals。
// 阶段动态归纳复用 stage-pipeline normalizeSubTask（不可假定 ARCH 存在、返修可多次）；
// Trace/Span 去重复用 dedupeSortEvents（eventId 去重）与 collab 既有 span 归并。
//
// 降级：观测/统计数据缺失 → coverage 降级 + notes；角色或结束时间缺失正确降级；
// 兼容历史六角色（领队/架构师/后端/前端/测试/部署）与当前五角色（无架构师）团队。
// AL 段本节点仅 status:'none' 占位与降级语义（真实评估在 be-al 节点接入，additive 替换占位实现）。

import type { RoundChannel, RoundStatus } from '../requirement-round-service';

/* ---------------- 列表汇总（GET /api/projects/:id/efficiency/summaries?ids=） ---------------- */

/** 行级分析状态（数据层就绪度；AL 真实状态由 be-al 经 analysis.al 段接入）：
 * - running：存在在途执行（执行行/轮次 running）；
 * - ready：≥1 条已归集执行统计事实且无归集失败、无在途；
 * - failed：存在归集失败留痕，或执行失败且无已归集事实；
 * - none：无执行记录（无轨迹），或终态执行尚未归集（DETAIL_NOT_COLLECTED，可经既有补算端点归集）。 */
export type EfficiencyAnalysisStatus = 'ready' | 'running' | 'failed' | 'none';

export interface EfficiencySummaryDto {
  requirementId: number;
  code: string;
  /** 交付墙钟（completed_at − sent_at，与 E04 P90 同口径）；在途/取消/缺 sent_at → null + notes，不造数 */
  totalDurationMs: number | null;
  analysisStatus: EfficiencyAnalysisStatus;
  /** 最重要发现（E09 建议优先，其次 E08 未验证缺陷首报标题）；无 → null，不造数 */
  topFinding: string | null;
  /** 轮次行数；无轮次行（single/存量）→ null + notes（不造数） */
  roundsCount: number | null;
  notes: string[];
}

export interface EfficiencySummariesResult {
  projectId: number;
  items: EfficiencySummaryDto[];
  /** 本页未在本项目命中的需求 id 数（跨项目/不存在不泄露存在性，仅计数披露） */
  missingCount: number;
  notes: string[];
}

/* ---------------- 统一分析信封（GET /api/projects/:id/efficiency/requirements/:reqIdOrCode/analysis） ---------------- */

export interface EfficiencyRequirementRef {
  id: number;
  code: string;
  title: string;
  status: string;
  priority: string;
  sentAt: string | null;
  completedAt: string | null;
}

/** 粒度选择（双粒度同构：g=round&round=&attempt= 与 g=task&taskId=） */
export interface EfficiencyScope {
  g: 'round' | 'task';
  /** 解析后的轮次号；legacy 无轮次行 → null + notes */
  roundNo: number | null;
  /** 解析后的执行尝试号（requirement_execution.attempt）；未派发 → null */
  attempt: number | null;
  /** 团队任务 ULID 或单兵数字 id；未派发 → null */
  taskId: string | null;
  channel: RoundChannel | null;
  teamName: string | null;
  /** 轮次状态（team/solo 轮）或执行 outcome；未知 null */
  status: RoundStatus | string | null;
  startedAt: string | null;
  /** 在途 → null（墙钟按当前时刻核算并披露） */
  finishedAt: string | null;
  running: boolean;
}

/** 覆盖度：ok=事实齐全且覆盖完整；partial=部分缺失/截断/覆盖缺口；none=无统计事实（DETAIL_NOT_COLLECTED） */
export type EfficiencyCoverage = 'ok' | 'partial' | 'none';

export interface EfficiencyOverall {
  /** 墙钟跨度（scope 起止差；在途按当前时刻；起止缺失 → null，不造数） */
  wallClockMs: number | null;
  /** 并行区间总耗时 = 全部角色活动区间并集（重叠不重复累加）；无区间证据 → null */
  parallelTotalMs: number | null;
  /** 各分轨串行求和 = Σ(每角色×实例轨内并集)；无区间证据 → null */
  serialSumMs: number | null;
  coverage: EfficiencyCoverage;
  notes: string[];
}

/** 证据引用（脱敏白名单：仅 kind/id/时刻/注记，绝不携带凭证与原文） */
export interface EfficiencyEvidenceRef {
  kind:
    | 'attempt-stats' | 'subtask-stats' | 'round' | 'execution'
    | 'config-snapshot' | 'review-opinion' | 'review-defect' | 'suggestion'
    | 'agent-review' | 'task-event' | 'span' | 'tool-event';
  id: string | null;
  at: string | null;
  note: string | null;
}

/** 整单粗时间轴分段（子任务粒度；name 缺失 → null + notes，不造数） */
export interface EfficiencyCoarseSegment {
  key: string;
  name: string | null;
  role: string | null;
  startAt: string | null;
  endAt: string | null;
  /** 段墙钟跨度（endAt − startAt）；任一端缺失 → null */
  durationMs: number | null;
  /** 与其他分段存在时间重叠（并行分轨标记） */
  parallel: boolean;
  evidenceRefs: EfficiencyEvidenceRef[];
  /** additive：定位键（前端点击定位手风琴/细时间轴） */
  subtaskId: string | null;
  stage: string | null;
  status: string | null;
}

/** 角色活动分段（细时间轴分轨证据；来源 = E02 事实行 segments ∪ 子任务回放指派分段） */
export interface EfficiencyTrackSegment {
  startAt: string;
  endAt: string;
  activeMs: number;
  role: string | null;
  agentId: string | null;
  boundaryKind: 'create' | 'reassign' | 'takeover' | null;
  subtaskId: string | null;
}

/** 阶段内步骤（子任务；含多次指派分段——返修可多次，不合并丢弃） */
export interface EfficiencyStep {
  key: string;
  subtaskId: string | null;
  name: string | null;
  role: string | null;
  agentId: string | null;
  status: string | null;
  startAt: string | null;
  endAt: string | null;
  durationMs: number | null;
  /** 指派→首次接手等待（回放口径）；无证据 → null */
  waitingMs: number | null;
  /** 首次接手→段末执行（回放口径）；无接手 → null（不推断等待） */
  executionMs: number | null;
  segments: EfficiencyTrackSegment[];
  evidenceRefs: EfficiencyEvidenceRef[];
  notes: string[];
}

/** 阶段（动态归纳：仅输出实际出现的阶段，不假定 ARCH/固定流水线存在；按首次出现时间排序） */
export interface EfficiencyStage {
  key: string;
  label: string;
  /** 归纳依据（role=岗位角色映射 / title=标题正则 / none=未分类 / mixed=混合） */
  stageSource: 'role' | 'title' | 'none' | 'mixed';
  startAt: string | null;
  endAt: string | null;
  /** 阶段内步骤活动区间并集（并行不重复计时）；无区间 → null */
  durationMs: number | null;
  /** 阶段内各步骤串行求和（对照值） */
  serialSumMs: number | null;
  parallel: boolean;
  steps: EfficiencyStep[];
  notes: string[];
}

/** 横向关键路径节点（相对时刻 + 时长；程序确定性推导的骨干链，属推断标注，非因果结论） */
export interface CriticalPathNode {
  seq: number;
  key: string;
  name: string | null;
  role: string | null;
  startAt: string;
  endAt: string;
  /** 相对 scope 起点的毫秒偏移（时间轴比例渲染依据） */
  relativeStartMs: number;
  durationMs: number;
  evidenceRefs: EfficiencyEvidenceRef[];
}

export interface EfficiencyCriticalPath {
  nodes: CriticalPathNode[];
  /** 骨干链时长合计（链内不重叠）；无节点 → null */
  totalMs: number | null;
  /** 确定性推导规则文案（事实与推断分标：本段为程序推导，非 AL 因果结论） */
  rule: string;
  notes: string[];
}

/** 操作耗时（瞬时调用 vs 等待区间显式区分；等待关联其他角色） */
export interface EfficiencyOperation {
  key: string;
  kind: 'call' | 'wait';
  subtaskId: string | null;
  stepName: string | null;
  /** 工具名（call）或等待类型标签（wait） */
  name: string;
  role: string | null;
  startAt: string | null;
  endAt: string | null;
  durationMs: number | null;
  /** 同一步骤内最长单次调用时长（比例细条基准）；无调用证据 → null */
  maxCallMs: number | null;
  /** 区间内并行活动的其他角色（去重、排除自身角色；无证据 → []，不猜测） */
  relatedRoles: string[];
  /** call 结果（success/failed/unknown）；wait → null */
  outcome: 'success' | 'failed' | 'unknown' | null;
  evidenceRefs: EfficiencyEvidenceRef[];
}

/** 蛇形技术摘录行（默认隐藏；≥1 分钟筛选由 FE 按 durationMs 与 minFilterMs 执行；保留异常线索） */
export interface TechExcerptLine {
  key: string;
  at: string | null;
  role: string | null;
  subtaskId: string | null;
  /** 脱敏投影（工具/命令预览/错误分类）；原文绝不出口 */
  text: string;
  durationMs: number | null;
  isError: boolean;
  errorKind: string | null;
  ref: EfficiencyEvidenceRef | null;
}

export interface EfficiencyTechExcerpt {
  lines: TechExcerptLine[];
  /** ≥1 分钟筛选阈值（毫秒） */
  minFilterMs: number;
  /** 默认隐藏（冻结语义） */
  defaultHidden: boolean;
  notes: string[];
}

/** AL 段（be-data 占位：status:'none' + 降级语义；be-al 节点接入真实 ready/running/failed/none） */
export interface EfficiencyAlSection {
  status: 'ready' | 'running' | 'failed' | 'none';
  runId: string | null;
  evaluatedAt: string | null;
  explanation: string | null;
  /** AL 优化建议（对象/动作/验证指标，事实与推断分标）；占位恒 [] */
  suggestions: Array<{
    target: string;
    action: string;
    metric: string;
    basis: 'evidence' | 'inference';
    refs: EfficiencyEvidenceRef[];
  }>;
  degraded: boolean;
  notes: string[];
}

export interface EfficiencyEvidenceSection {
  refs: EfficiencyEvidenceRef[];
  notes: string[];
}

/** 统一分析信封（双粒度同构；冻结键序，字段可 additive 扩展） */
export interface EfficiencyAnalysisDto {
  requirement: EfficiencyRequirementRef;
  scope: EfficiencyScope;
  overall: EfficiencyOverall;
  coarse: EfficiencyCoarseSegment[];
  stages: EfficiencyStage[];
  criticalPath: EfficiencyCriticalPath;
  operations: EfficiencyOperation[];
  techExcerpt: EfficiencyTechExcerpt;
  al: EfficiencyAlSection;
  evidence: EfficiencyEvidenceSection;
  generatedAt: string;
  notes: string[];
}

/* ---------------- 冻结口径注记（前端 tooltip/披露同源） ---------------- */

export const EFFICIENCY_TIMING_NOTES: string[] = [
  '并行区间总耗时 = 全部角色活动区间并集（墙钟跨度内），重叠不重复累加，且 ≤ 各分轨串行求和；overall 三值同时给出',
  '同一子任务首次验收、返修与复验合并同一任务口径：多次指派分段在角色轨内取并集，不重复计时',
  '未知/取消不伪造零耗时：缺失一律 null 并附注记（DETAIL_NOT_COLLECTED 语义），不造数',
  '时间全部程序核算、UTC 存储传输；关键路径为程序确定性推导的骨干链（推断标注），非因果结论',
];

export const EFFICIENCY_SUMMARY_NOTES: string[] = [
  '总耗时 = 首次下发至完成墙钟（completed_at − sent_at，与团队效能 P90 同口径）；在途/取消/缺 sent_at 显未知，不造数',
  '分析状态为数据层就绪度：ready=统计事实已归集；running=在途；failed=归集失败或执行失败无事实；none=无轨迹或未归集',
  '最重要发现复用 E09 优化建议与 E08 评审缺陷事实；无证据显未知（null），不猜测',
];

/** AL 占位注记（be-al 接入后由真实状态替换；占位期间绝不伪造 AL 成功） */
export const AL_PLACEHOLDER_NOTE = 'AgentLoop 评估尚未接入（be-al 节点实现）：本段为占位，无评估结论，不伪造成功';

/** 关键路径推导规则（冻结文案，事实与推断分标） */
export const CRITICAL_PATH_RULE =
  '程序推导骨干链：按开始时间排序，自最早分段起依次选取「开始不早于上一段结束」的最早分段（同刻取更长者），并行重叠分段不入链；为时间轴骨干推断，非因果结论';

/** 技术摘录筛选阈值（≥1 分钟，冻结） */
export const TECH_EXCERPT_MIN_FILTER_MS = 60_000;

/**  summaries 单页 id 上限（与既有样本页大小上限同口径） */
export const SUMMARY_IDS_MAX = 100;