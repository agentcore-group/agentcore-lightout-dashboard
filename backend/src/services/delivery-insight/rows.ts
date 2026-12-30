// REQ-2026-1661：交付概览 + Token 概览聚合端点——原始 DB 行类型（纯类型，零运行时依赖）。
// 设计契约：docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md §2/§3。
// 全部字段与 backend/postgres/init.sql 既有列一一对应；bigint 列经 pg 返回字符串，消费点 Number() 归一。
// timestamptz 列：pg 驱动返回 JS Date 对象；store 加载层经 normalizeRowDates 统一归一为 ISO 字符串
// （REQ-2026-1661 返修 D1），故本契约类型为 string；纯函数侧 metrics.utcDayKey/Date.parse 对
// string|Date 双形状亦安全（防御未归一路径）。

/** 完成需求行（requirement；completed_at 窗口 + status done，一需求一行天然去重；REQ-2026-1740 online 并入 done） */
export interface CompletedReqRow {
  id: string;
  code: string;
  title: string;
  status: string;
  sent_at: string | null;
  completed_at: string;
}

/** 需求基本信息行（Top10 行点击跳详情消费 code/title/project_id） */
export interface ReqInfoRow {
  id: string;
  code: string;
  title: string;
  project_id: number;
}

/** 执行行（requirement_execution；usage 为 JSONB 数组，非数组防御归 null） */
export interface ExecRow {
  id: string;
  requirement_id: string;
  channel: 'team' | 'solo';
  task_id: string;
  team_name: string | null;
  attempt: number;
  sent_at: string | null;
  finished_at: string | null;
  outcome: string;
  usage: unknown;
}

/** 轮次行（requirement_execution_round；input_snapshot.origin 派生轮次来源） */
export interface RoundRow {
  requirement_id: string;
  round_no: number;
  channel: 'team' | 'solo';
  task_id: string | null;
  team_name: string | null;
  status: string;
  scope: 'analysis' | 'design' | 'implement' | 'verify';
  input_snapshot: { origin?: unknown } | null;
  attempt: number;
  started_at: string | null;
  finished_at: string | null;
}

/** 时间线事件行（requirement_event；仅消费契约 §0-12 词表子集） */
export interface EventRow {
  requirement_id: string;
  event_type: string;
  payload: Record<string, unknown> | null;
  created_at: string;
}

/** 队列行（requirement_queue；uniq_rq_req 一需求一行；updated_at 仅阻塞查询携带） */
export interface QueueRow {
  requirement_id: string;
  status: string;
  team_name: string | null;
  enqueued_at: string;
  sent_at: string | null;
  completed_at: string | null;
  error: string | null;
  team_task_id: string | null;
  updated_at?: string;
}

/** 租约等待批次行（requirement_lease_wait；uniq_lease_wait_batch 一批次一行） */
export interface LeaseRow {
  requirement_id: string;
  status: 'waiting' | 'notified' | 'recovered' | 'manual' | 'superseded';
  recovery_kind: 'auto' | 'manual' | null;
  conflict_type: string;
  reason_snapshot: string;
  registered_at: string;
  recovered_at: string | null;
  manual_at: string | null;
  superseded_at: string | null;
}

/** 项目导入团队行（project_agent_team；id 升序决定 teams 排序优先级） */
export interface ProjectTeamRow {
  id: string;
  team_name: string;
}

/** 窗口内执行团队 DISTINCT 行（team_name 非空 DISTINCT ∪ solo 通道判定） */
export interface WindowTeamRow {
  team_name: string | null;
  channel: 'team' | 'solo';
}

/** 当前阻塞明细（§2.4-14 三源合并、按需求去重；内存观测经只读读取器，不直接 import Map） */
export interface BlockedItem {
  requirementId: number;
  teamKey: string;
  teamName: string;
  /** blockedReason / reason_snapshot / error 原文（可空 → 前端回落默认文案） */
  reason: string | null;
  /** 阻塞起始 ms（blockedAt / registered_at；取最早来源） */
  sinceMs: number;
  /** 来源类别（异常建议指引用）：lease=租约等待 / observation=团队任务观测 / queue=队列失败 */
  kind: 'lease' | 'observation' | 'queue';
  /** 租约用途（verify → 等待验收类指引；deploy → 租约类指引） */
  purpose: 'deploy' | 'verify' | null;
}

/** 单需求派生事实（纯函数计算结果；两服务共用，口径单一事实源） */
export interface RequirementFacts {
  requirementId: number;
  /** winning 团队归属（§2.4-9）；null = 无 success 执行且无队列团队名（计入全局、不计团队行，不造数） */
  winningTeam: string | null;
  /** 交付墙钟分钟（sent_at/completed_at 齐全）；缺 sent_at → null（排除并计数披露） */
  durationMin: number | null;
  /** 等待区间并集 ms（四类来源裁剪到 [sent_at, completed_at]）；缺 sent_at → null */
  waitMs: number | null;
  /** 待确认区间总 ms（round_completed→requirement_confirmed 配对）；无配对 → null */
  confirmMs: number | null;
  /** 人工救场（assist_submitted / tl_message_sent / lease manual） */
  manualIntervention: boolean;
  /** 返工轮数（input_snapshot.origin='continue-modify'） */
  reworkRounds: number;
  /** 有重试执行（同轮非首条或 attempt>1 归类 retry） */
  hasRetry: boolean;
  /** 首轮首次执行 outcome=success（legacy 无轮次行取全部执行首条） */
  onceSuccess: boolean;
  /** 完整用量样本（≥1 执行行且全部执行行 usage 有效） */
  completeUsage: boolean;
  /** 全周期 Σtotal（完整样本才有值；缺失不当零） */
  totalTokens: number | null;
  /** 全部有效用量执行 Σtotal（redoShare/cacheHit 分母；无用量 → 0） */
  usageTotalSum: number;
  /** 全周期输入/输出/缓存合计（全部有效用量执行求和；无用量 → 0） */
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  /** 返工轮归属执行用量小计（redoShare 分子） */
  redoTokens: number;
  /** 阶段活动区间并集 ms（clarify=analysis+design / dev=implement / qa=verify）；无区间 → null */
  stageMs: { clarify: number | null; dev: number | null; qa: number | null };
  /** 队列排队 ms（enqueued_at→sent_at）；无队列行/缺时间戳 → null */
  queueMs: number | null;
  /** 租约等待批次时长求和 ms；无批次 → null */
  envMs: number | null;
  /** 可恢复事件批次数（waiting/notified/recovered/manual，superseded 不计） */
  leaseEpisodes: number;
  /** 终态批次数（recovered+manual，restore 分母） */
  leaseTerminal: number;
  /** 终态批次中 recovered 且 recovery_kind='auto' 数（restore 分子） */
  leaseAutoRecovered: number;
  /** 已恢复批次恢复耗时 ms 列表（latency P90 样本） */
  recoveryLatencies: number[];
  /** 有 ≥1 轮次行（skill.count 样本） */
  hasRoundSnapshot: boolean;
}

/** 窗口数据集（store 加载、纯函数聚合；current/prev 同构） */
export interface WindowDataset {
  since: Date;
  until: Date;
  /** 窗口完成需求（completed_at ∈ [since,until) 且 done；team 过滤后；REQ-2026-1740 online 并入 done） */
  completed: CompletedReqRow[];
  /** 完成需求的全生命周期执行行（按需求分组，attempt/id 升序） */
  execsByReq: Map<number, ExecRow[]>;
  roundsByReq: Map<number, RoundRow[]>;
  eventsByReq: Map<number, EventRow[]>;
  queueByReq: Map<number, QueueRow>;
  leasesByReq: Map<number, LeaseRow[]>;
  /** 窗口内已结束执行（finished_at ∈ [since,until)，team SQL 过滤；token 趋势/合计/Top10 消费） */
  finishedExecs: ExecRow[];
  /** 派生事实（与 completed 一一对应） */
  facts: RequirementFacts[];
  /** 缺 sent_at 被排除的完成需求数（披露，不当 0） */
  excludedNoSent: number;
}