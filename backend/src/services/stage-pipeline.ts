/**
 * 阶段流水线（REQ-2026-1502，唯一契约 = docs/design/2026-12-13-req-2026-1502-stage-pipeline-view.md）。
 * 呈现层分组：阶段字典 + 岗位角色/标题确定性归一 + 子任务时间戳时长推导。
 * 硬边界（设计 §1.6）：纯数据常量 + 纯函数，无 DB、无凭证、无上游调用；
 * requirement.status 仍是唯一状态真值源，本模块不驱动任何状态流转；
 * ROLE_STAGE/STATUS_FLOW 零改动（角色映射经 stageForRole 组合复用，不复制 8 键）。
 * 确定性（验收1）：同一输入恒得同一输出——无随机、无 LLM、无当前时间参与。
 */
import type { AgentcoreTeamAgent } from '../adapters/agentcore';
import { stageForRole } from './requirement-service';
import { parseNode, type NodeInfo } from './review-timeline';

/* ---------------- 阶段字典（设计 §1.1，决策①：有序可扩展纯数据常量） ---------------- */

/** 阶段执行四态（设计 §2.3 聚合规则的产出值域） */
export type StageState = 'not_started' | 'in_progress' | 'completed' | 'blocked';

/** 阶段字典项：key（稳定标识）/ label（中文标签）/ tones（四态色标语义，纯数据）。
    有序数组 = 流水线顺序；扩展 = 追加新项（前端按 DTO 顺序渲染，不硬编码阶段数）。 */
export interface StageDef {
  key: string;
  label: string;
  tones: Record<StageState, string>;
}

/** REQ-2026-1502：阶段字典（澄清→开发→测试→评审→合入，有序可扩展纯数据常量）。
    色标复用既有 badge t-* 色调（style.css:231-238，无新色板），与 TEAM_TASK_TONE 纪律一致：
    未开始 gray / 进行中 cyan / 已完成 green / 阻塞 red。
    仅为呈现层分组，与需求状态机 designing/dev/test/deploy 兼容，不驱动状态流转。 */
export const STAGE_PIPELINE: readonly StageDef[] = [
  { key: 'clarify', label: '澄清', tones: { not_started: 'gray', in_progress: 'cyan', completed: 'green', blocked: 'red' } },
  { key: 'develop', label: '开发', tones: { not_started: 'gray', in_progress: 'cyan', completed: 'green', blocked: 'red' } },
  { key: 'test',    label: '测试', tones: { not_started: 'gray', in_progress: 'cyan', completed: 'green', blocked: 'red' } },
  { key: 'review',  label: '评审', tones: { not_started: 'gray', in_progress: 'cyan', completed: 'green', blocked: 'red' } },
  { key: 'merge',   label: '合入', tones: { not_started: 'gray', in_progress: 'cyan', completed: 'green', blocked: 'red' } },
];

/** 「未分类」兜底组（设计 §1.1）：独立常量，不进字典（不是交付阶段）；
    stages 统计数组恒列最后，count=0 也输出；恒 gray（兜底组不表达执行态语义）。 */
export const UNCLASSIFIED_STAGE: StageDef = {
  key: 'unclassified', label: '未分类',
  tones: { not_started: 'gray', in_progress: 'gray', completed: 'gray', blocked: 'gray' },
};

/** 需求状态（ROLE_STAGE 值域）→ 阶段字典 key（设计 §1.2.2）：纯数据 4 键。
    复用 ROLE_STAGE 为岗位角色事实源（组合映射，ROLE_STAGE 零改动）；
    sent/review/done/cancelled 不在 stageForRole 值域，无需键（REQ-2026-1740 online 并入 done）。 */
export const STATUS_TO_STAGE: Record<string, string> = {
  designing: 'clarify', dev: 'develop', test: 'test', deploy: 'merge',
};

/** AC 子任务状态 → 中文标签（设计 §1.1；未知状态原样透传，TEAM_TASK_STATUS_LABEL 同范式） */
export const SUBTASK_STATUS_LABEL: Record<string, string> = {
  assigned: '已指派', in_progress: '执行中', blocked: '已阻塞',
  pending_review: '待验收', completed: '已完成', cancelled: '已取消',
};

/* ---------------- 标题正则表（设计 §2.2.2：纯数据、有序、首命中即停） ---------------- */

/** REQ-2026-1502：标题 → 阶段确定性正则表（纯数据，顺序 = 字典序 = 优先级）。
    仅匹配 title（不读描述）；首命中即停，不做语义消歧（确定性优先于聪明）。
    顺序冲突样例（设计 §2.2.2）：「测试环境部署验证」→ test（「测试」先命中第 3 条）。 */
export const TITLE_STAGE_RULES: readonly { stage: string; pattern: string; flags: string }[] = [
  { stage: 'clarify', pattern: '澄清|需求分析|需求拆解|设计文档|详细设计|架构设计|方案设计', flags: '' },
  { stage: 'develop', pattern: '开发|实现|编码|修复|重构|前端|后端', flags: 'i' },
  { stage: 'test',    pattern: '测试|用例|验收|质量保障|QA', flags: 'i' },
  { stage: 'review',  pattern: '评审|复盘|代码审查|review', flags: 'i' },
  { stage: 'merge',   pattern: '合入|合并|发布|部署|上线|交付|merge|release|deploy', flags: 'i' },
];

/** 模块加载时一次性编译（确定性：pattern/flags 为纯数据，编译结果恒定） */
const TITLE_STAGE_COMPILED = TITLE_STAGE_RULES.map(r => ({ stage: r.stage, re: new RegExp(r.pattern, r.flags) }));

/* ---------------- DTO 类型（设计 §2.1 定稿；requirement-team-service 导入并入 TeamTaskProgressDto） ---------------- */

/** 子任务明细（AC subTasks 原序逐条；时间戳经 cstToUtc 归一 UTC ISO 毫秒） */
export interface TeamSubTaskDto {
  subTaskId: string;
  title: string;
  /** AC 原始状态原样透传（未知原样） */
  status: string;
  statusLabel: string;
  /** 归一阶段 key（clarify/develop/test/review/merge/unclassified） */
  stage: string;
  stageLabel: string;
  /** 归一命中来源（确定性复算证据）；REQ-2026-1733 additive：workflow=显式编排阶段（优先于角色/标题） */
  stageSource: 'role' | 'title' | 'none' | 'workflow';
  /** assignedTo.displayName（缺失空串） */
  assigneeName: string;
  /** 团队快照岗位角色（未匹配空串；领队匹配时='领队'） */
  assigneeRole: string;
  createdAt: string | null;
  assignedAt: string | null;
  completedAt: string | null;
  updatedAt: string | null;
  /** 闭合 = max(0, completedAt − (assignedAt ?? createdAt)) 整数毫秒；未闭合 null（设计 §1.3） */
  durationMs: number | null;
}

/** 阶段有序统计（固定 = 字典长度 + 1 项：STAGE_PIPELINE 字典序 + unclassified 恒最后） */
export interface TeamStageStatDto {
  key: string;
  label: string;
  state: StageState;
  /** 色标 = 字典 tones[state]（t-* 既有类名） */
  tone: string;
  /** 该阶段子任务总数（含 cancelled，不丢条目） */
  count: number;
  completedCount: number;
  blockedCount: number;
  /** Σ 该组非 null subTask.durationMs（整数毫秒，未闭合计 0 不入和；空组=0） */
  durationMs: number;
  closedCount: number;
  unclosedCount: number;
}

/* ---------------- 归一（设计 §2.2.1：优先级 角色 → 标题正则 → 未分类，不猜） ---------------- */

/** 归一结果（stageSource 供 QA 复算与用户理解「为什么在这组」） */
export interface NormalizedStage {
  stage: string;
  stageSource: 'role' | 'title' | 'none' | 'workflow';
  assigneeRole: string;
}

/** 子任务 → 阶段归一（确定性，首命中即停）。
    优先级 0（REQ-2026-1733，AC3）：显式编排阶段——workflow 节点运行声明的 stage / 编排状态
    （调用方传入，须为阶段字典合法 key）存在时优先取编排状态（stageSource='workflow'），
    角色映射与 TITLE_STAGE_RULES 均降为无显式声明时的兜底；缺省 null 行为与现状逐字一致。
    优先级 1：指派 Agent 岗位角色——agentId 匹配口径逐字同 syncStageFromTask
    （requirement-queue-service.ts:643-647）：/^@([^:]+):/ 取 localpart（同 currentProcessingAgent），
    agent- 前缀者为 agentId；agents.find(agentId) 优先，退化为 find(name === displayName)；
    role 经 stageForRole（ROLE_STAGE 零改动；领队/未映射角色 → null）→ STATUS_TO_STAGE。
    优先级 2：标题确定性正则（有序首命中；仅 title）。
    优先级 3：未分类（不猜）。领队不映射（REQ-2026-1041 D2 保持），其子任务走标题兜底。 */
export function normalizeSubTask(info: NodeInfo, agents: AgentcoreTeamAgent[], explicitStage?: string | null): NormalizedStage {
  const m = /^@([^:]+):/.exec(info.userId);
  const localpart = m ? m[1] : '';
  const agentId = localpart.startsWith('agent-') ? localpart : '';
  let agent = agentId ? agents.find(a => a.agentId === agentId) : undefined;
  if (!agent) agent = agents.find(a => a.name === info.role); // info.role = displayName（parseNode 口径）
  const role = agent?.role || '';
  // REQ-2026-1733（AC3）：显式编排阶段优先——合法字典 key 才取（未知 key 防御回落角色/标题链，不猜）
  if (explicitStage && STAGE_PIPELINE.some(d => d.key === explicitStage)) {
    return { stage: explicitStage, stageSource: 'workflow', assigneeRole: role };
  }
  const status = stageForRole(role);
  if (status && STATUS_TO_STAGE[status]) {
    return { stage: STATUS_TO_STAGE[status], stageSource: 'role', assigneeRole: role };
  }
  for (const rule of TITLE_STAGE_COMPILED) {
    if (rule.re.test(info.title)) {
      return { stage: rule.stage, stageSource: 'title', assigneeRole: role };
    }
  }
  return { stage: UNCLASSIFIED_STAGE.key, stageSource: 'none', assigneeRole: role };
}

/* ---------------- 时长（设计 §1.3：子任务时间戳确定性推导，事件流不参与本期） ---------------- */

/** 闭合时长 = max(0, completedAt − (assignedAt ?? createdAt))，整数毫秒（时钟回拨防御，
    1471 finalizeSeg 同纪律）；未闭合（end 缺失或 start 双缺失）= null 不计入。
    统一规则无状态特判：cancelled 同式推导（completedAt 通常 null → 未闭合）。 */
export function subTaskDurationMs(info: NodeInfo): number | null {
  const start = info.assignedAt ?? info.createdAt;
  const end = info.completedAt;
  if (start === null || end === null) return null;
  return Math.max(0, end - start);
}

/* ---------------- 明细组装与阶段聚合（设计 §2.1/§2.3） ---------------- */

const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

/** 阶段 key → 字典项（未分类回落兜底组常量） */
function stageDefOf(key: string): StageDef {
  return STAGE_PIPELINE.find(d => d.key === key) ?? UNCLASSIFIED_STAGE;
}

/** AC subTasks 原始数组 → 明细 DTO（原序；字段解析复用 review-timeline parseNode，
    事件参数传空数组——本口径不消费事件流，零新增上游调用）。
    REQ-2026-1733（additive）：第三参 explicitStage 透传 normalizeSubTask（显式编排阶段优先，AC3）；
    缺省 null 既有调用方输出逐字节不变。 */
export function buildSubTaskDtos(
  rawSubTasks: Array<Record<string, unknown>>,
  agents: AgentcoreTeamAgent[],
  explicitStage?: string | null,
): TeamSubTaskDto[] {
  return rawSubTasks.map(raw => {
    const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const info = parseNode(s, []);
    const norm = normalizeSubTask(info, agents, explicitStage);
    const def = stageDefOf(norm.stage);
    return {
      subTaskId: info.subTaskId,
      title: info.title,
      status: info.status,
      statusLabel: SUBTASK_STATUS_LABEL[info.status] || info.status,
      stage: norm.stage,
      stageLabel: def.label,
      stageSource: norm.stageSource,
      assigneeName: info.role,
      assigneeRole: norm.assigneeRole,
      createdAt: iso(info.createdAt),
      assignedAt: iso(info.assignedAt),
      completedAt: iso(info.completedAt),
      updatedAt: iso(info.updatedAt),
      durationMs: subTaskDurationMs(info),
    };
  });
}

/** 已知子任务状态集（Task Service 生命周期）；未知状态（含防御性 'failed'）保守视为进行中，
    阶段不误判 completed（TEAM_TASK_TERMINAL 同范式，设计 §2.3 第 3 条）。 */
const KNOWN_SUBTASK_STATUSES = new Set(['assigned', 'in_progress', 'blocked', 'pending_review', 'completed', 'cancelled']);

/** 阶段聚合执行态（设计 §2.3：按序判定，首命中即停）：
    1. 任一 blocked → blocked（阻塞最高优先）；
    2. 去除 cancelled 后非空且全 completed → completed；
    3. 任一 in_progress/pending_review/completed 或未知状态 → in_progress（已启动未完成）；
    4. 其余（空组/全 assigned/全 cancelled）→ not_started。 */
function stageStateOf(items: TeamSubTaskDto[]): StageState {
  if (items.some(s => s.status === 'blocked')) return 'blocked';
  const active = items.filter(s => s.status !== 'cancelled');
  if (active.length > 0 && active.every(s => s.status === 'completed')) return 'completed';
  if (items.some(s => s.status === 'in_progress' || s.status === 'pending_review'
    || s.status === 'completed' || !KNOWN_SUBTASK_STATUSES.has(s.status))) return 'in_progress';
  return 'not_started';
}

/** 有序阶段统计（固定 = 字典序 + unclassified 恒最后；count=0 也输出）。
    时长 = Σ 该组非 null durationMs（先求和，UI 显示时一次性向下取整到秒，设计 §1.3）。 */
export function buildStageStats(subTasks: TeamSubTaskDto[]): TeamStageStatDto[] {
  const defs: StageDef[] = [...STAGE_PIPELINE, UNCLASSIFIED_STAGE];
  return defs.map(def => {
    const items = subTasks.filter(s => s.stage === def.key);
    const state = stageStateOf(items);
    const closed = items.filter(s => s.durationMs !== null);
    return {
      key: def.key,
      label: def.label,
      state,
      tone: def.tones[state],
      count: items.length,
      completedCount: items.filter(s => s.status === 'completed').length,
      blockedCount: items.filter(s => s.status === 'blocked').length,
      durationMs: closed.reduce((sum, s) => sum + (s.durationMs ?? 0), 0),
      closedCount: closed.length,
      unclosedCount: items.length - closed.length,
    };
  });
}