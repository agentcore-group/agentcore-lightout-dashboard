// REQ-2026-1679（设计 docs/design/2026-12-21-req-2026-1679-queue-wait-stats.md，唯一契约口径）：
// 需求队列等待时长分布与饥饿预警（team × wait-reason 双口径）——纯观测组装服务。
// 两段结构（D13，diagnostics 先例）：computeWaitStats 纯函数（零 IO、now 传入、不读时钟）可脱库单测；
// getQueueWaitStats IO 包装消费既有只读读取器 + 本模块观测表 SELECT。
// 观测对账（D5/§1.2）：唯一写者 = 本服务 reconcileWaitSegments（GET 驱动，幂等 INSERT ON CONFLICT DO NOTHING
// + 守卫闭合 UPDATE + IS DISTINCT FROM 快照刷新，全部 best-effort）；仅写 requirement_queue_wait_segment，
// 零 requirement_queue/requirement/requirement_execution/requirement_lease_wait/app_setting（阈值 PUT 除外）写，
// 零调度/外部副作用（§2.5 红线：queue-dispatch/queue-enqueue/queue-advance/poller 等调度文件零改动）。
// 段去重（D4）：UNIQUE(queue_entry_id, attempt)，每需求每 attempt 恰一段；禁止跨 attempt 用 now - enqueued_at
//（enqueued_at 复用时保留，是 attempt 1 的起点锚）。
// 历史口径（D6/§1.3）：细口径 = 观测表闭段 + 租约终态行精确重建；粗口径回落 = 仅零观测段条目
// enqueued_at→sent_at（上界语义，reason='unknown'），有观测段条目的未观测 attempt 不回落（R13 防重复计数）。
import { exec, query, queryOne } from '../db/pool';
import { z } from 'zod';
import { AdapterError } from '../domain/ports';
import { loadActiveQueueRows, type QueueRow } from './queue-store';
import { loadDependencyStates } from './requirement-dependency-service';
import { getProjectPauseState, type ProjectPauseState } from './project-pause-service';
import { blockingDeps, classifyDispatchBlocker, type DispatchBlocker } from './queue-dispatch-rules';
import { TEAM_UNASSIGNED } from '../domain/requirement-team-filter';
// 仅类型 import（编译期擦除，运行期不依赖 lease-wait-service 模块图）
import type { LeaseWaitJoinedRow } from './lease-wait-service';

/* ---------- 常量（契约组成部分，设计 §1.8；全部导出供单测构造边界） ---------- */

/** items 上限（当前等待明细按饥饿优先排序取前 N；超出 itemsTruncated:true，计数为真实值） */
export const WAIT_STATS_MAX_ITEMS = 50;
/** cells 上限（team×reason 非空格子；超出 cellsTruncated:true，排序后截断） */
export const WAIT_STATS_MAX_CELLS = 200;
/** 饥饿阈值默认（app_setting 缺行/非法读时回落，auto_review 先例） */
export const STARVATION_DEFAULT_HOURS = 24;
/** 饥饿阈值下界（PUT zod 校验） */
export const STARVATION_MIN_HOURS = 1;
/** 饥饿阈值上界（PUT zod 校验） */
export const STARVATION_MAX_HOURS = 168;
/** 历史区间跨度上限（天；违反 400） */
export const WAIT_STATS_MAX_RANGE_DAYS = 90;
/** 历史区间缺省跨度（天；缺省 [now-7d, now]） */
export const WAIT_STATS_DEFAULT_RANGE_DAYS = 7;

/** 等待原因码（D2：7 个队列主因复用 1596 + 3 个租约码；no-pending 非等待原因、paused 闸门叠加永不入矩阵） */
export type WaitReasonCode =
  | 'deps' | 'parallel-limit' | 'analyzing' | 'parse-parsing' | 'parse-failed'
  | 'serial-fallback' | 'unknown'
  | 'lease-deploy-busy' | 'lease-verify-freeze' | 'lease-deploy-freeze';

/** 矩阵列固定序（设计 §2.3 表序；cells 排序第二关键字） */
export const WAIT_REASON_ORDER: readonly WaitReasonCode[] = [
  'deps', 'parallel-limit', 'analyzing', 'parse-parsing', 'parse-failed',
  'serial-fallback', 'unknown', 'lease-deploy-busy', 'lease-verify-freeze', 'lease-deploy-freeze',
];

/** 服务端中文标签（设计 §2.3：1596 标签逐字 + 租约 CONFLICT_LABEL 加「租约·」前缀；前端直接渲染） */
export const WAIT_REASON_LABEL: Record<WaitReasonCode, string> = {
  deps: '依赖等待',
  'parallel-limit': '并行上限',
  analyzing: '依赖分析中',
  'parse-parsing': '需求解析中',
  'parse-failed': '需求解析失败',
  'serial-fallback': '串行回退',
  unknown: '无法确定',
  'lease-deploy-busy': '租约·部署占用',
  'lease-verify-freeze': '租约·验证冻结',
  'lease-deploy-freeze': '租约·部署冻结',
};

/** 历史口径固定说明（设计 §2.2 caliberNote 逐字；服务端常量，前端直接渲染） */
export const WAIT_STATS_CALIBER_NOTE =
  '历史百分位为细+粗合并口径（TL 冻结）：粗口径样本为条目级 enqueued_at→sent_at 上界（含 cancelled/failed 后重入队前的停留，仅零观测段条目回落）；细口径 attempt>1 段起点为观测下界（≥）、gone/observed 闭段终点为上界（≤）、dispatched-exec 终点秒级高估；有观测段条目的未观测 attempt 不回落粗口径（防重复计数），历史覆盖存在缺口；当前等待为 now 实时口径，与历史区间互不混算';

/** 暂停闸门叠加说明（与 queue-diagnostics-service PAUSED_NOTE 文案逐字同口径；该文件零改动红线，此处复制常量） */
export const WAIT_STATS_PAUSED_NOTE: Record<'pausing' | 'paused', string> = {
  pausing: '产线待暂停：已发送需求继续执行并收敛，排队需求暂停自动派发；全部已发送需求完成后自动转入「已暂停」',
  paused: '产线已暂停：排队需求不自动发送，「立即派发」被阻断；「配置产线」可正常修改，点产线「启动」恢复自动派发',
};

/* ---------- 响应 DTO（设计 §2.2 契约，TypeScript 描述即契约） ---------- */

/** 租约冲突三值（requirement_lease_wait.conflict_type CHECK 约束同集） */
export type LeaseConflictCode = 'deploy-busy' | 'verify-freeze' | 'deploy-freeze';

export interface WaitStatsCell {
  /** 归一化团队名（null/空/纯空白 → 'unassigned'；非空原样不 trim 重写，D8） */
  team: string;
  reasonCode: WaitReasonCode;
  /** 服务端中文标签（前端直接渲染） */
  reasonLabel: string;
  /** 该格样本数（时长非 null 才计入） */
  count: number;
  /** 其中粗口径样本数（当前等待口径恒 0；历史口径如实标注） */
  coarseCount: number;
  /** nearest-rank 百分位（分钟，1 位小数；空样本 null） */
  p50Minutes: number | null;
  p95Minutes: number | null;
  maxMinutes: number | null;
  /** 时长 > thresholdHours×60 分钟的样本数（严格大于：TL 仲裁 AC5「≤阈值不出现」优先于设计 §2.4.7 表述，ARCH 于 impl-review 同步校正设计） */
  starvedCount: number;
}

export interface WaitStatsItem {
  kind: 'queue' | 'lease';
  entryId: number;
  requirementId: number;
  code: string;
  title: string;
  team: string;
  reasonCode: WaitReasonCode;
  reasonLabel: string;
  attempt: number;
  /** 当前队列状态（pending/sent） */
  queueStatus: string;
  /** 当前等待分钟（1 位小数）；锚缺失 null（前端「—」+ anchorMissingCount 提示） */
  waitMinutes: number | null;
  /** attempt>1 观测下界锚（前端「≥」前缀） */
  lowerBound: boolean;
  starved: boolean;
  /** kind='lease' 附加 */
  waitId?: number;
  conflictType?: LeaseConflictCode;
  env?: string;
  purpose?: string;
}

export interface QueueWaitStatsDto {
  projectId: number;
  /** 组装时刻 ISO UTC */
  generatedAt: string;
  pauseState: ProjectPauseState;
  /** 生效阈值（读时回落后的真实值） */
  thresholdHours: number;
  /** 生效历史区间（ISO UTC；缺省解析后的真实值） */
  range: { from: string; to: string };
  current: {
    /** 活跃 pending 条目数（真实计数，含锚缺失样本） */
    pendingCount: number;
    /** 活跃租约等待行数（waiting/notified/manual） */
    leaseActiveCount: number;
    /** pendingCount + leaseActiveCount */
    totalWaiting: number;
    starvedCount: number;
    /** start_kind='observed' 样本数（下界锚） */
    lowerBoundCount: number;
    clampedCount: number;
    /** 锚缺失样本数（waitMinutes=null，不入百分位） */
    anchorMissingCount: number;
    /** pauseState≠running 时叠加；count=全部活跃 pending，永不与主因相加（D11） */
    pausedOverlay: { count: number; note: string } | null;
    cells: WaitStatsCell[];
    cellsTruncated: boolean;
    /** 明细（starved 优先 → waitMinutes 降序（null 最后）→ kind → entryId/waitId 升序） */
    items: WaitStatsItem[];
    itemsTruncated: boolean;
  };
  history: {
    /** 细口径样本数（观测闭段 + 租约终态段） */
    fineCount: number;
    /** 粗口径样本数（条目级回落） */
    coarseCount: number;
    totalSamples: number;
    starvedCount: number;
    clampedCount: number;
    lowerBoundCount: number;
    /** end_kind∈{gone,observed} 闭段数（终点上界） */
    upperBoundEndCount: number;
    /** end_kind='dispatched-exec' 闭段数（秒级高估） */
    execEndCount: number;
    cells: WaitStatsCell[];
    cellsTruncated: boolean;
    /** 固定口径说明（服务端常量，非空） */
    caliberNote: string;
  };
}

/* ---------- 纯函数输入（最小结构子集；IO 包装组装，单测可直接构造） ---------- */

/** 统一等待样本（当前/历史、队列/租约、细/粗口径共用；纯函数只做归一/钳制/聚合，不做 IO） */
export interface WaitStatsSample {
  kind: 'queue' | 'lease';
  entryId: number;
  requirementId: number;
  code: string;
  title: string;
  /** 原始 team_name（归一化在纯函数内做，D8） */
  teamName: string | null;
  /** 原始原因码（未知字面量归一 unknown 在纯函数内做，D8） */
  reasonCode: string;
  attempt: number;
  queueStatus: string;
  /** 原始时长 ms（负值=时钟回拨，纯函数钳 0 并计 clampedCount，D10）；null=锚缺失（不入百分位/cells） */
  durationMs: number | null;
  /** 段终点 ms（历史区间归属判定：两端含；null=开段/当前样本，永不入历史） */
  endMs: number | null;
  /** 起点为观测下界锚（start_kind='observed'） */
  lowerBound: boolean;
  /** 粗口径回落样本 */
  coarse: boolean;
  /** 终点上界（end_kind∈{gone,observed}） */
  upperBoundEnd: boolean;
  /** 终点秒级高估（end_kind='dispatched-exec'） */
  execEnd: boolean;
  /** kind='lease' 附加 */
  waitId?: number;
  conflictType?: LeaseConflictCode;
  env?: string;
  purpose?: string;
}

export interface WaitStatsInput {
  projectId: number;
  /** 组装时刻 ISO（IO 包装传入，纯函数不读时钟） */
  now: string;
  pauseState: ProjectPauseState;
  thresholdHours: number;
  /** 生效历史区间（resolveWaitStatsRange 解析后的真实值） */
  range: { from: string; to: string };
  /** 当前等待样本：活跃 pending 队列行 + 活跃租约等待行 */
  current: WaitStatsSample[];
  /** 历史样本：观测闭段（细）+ 租约终态段（细）+ 条目级粗口径回落 */
  history: WaitStatsSample[];
}

/* ---------- 纯函数助手（全部导出供单测直接验证） ---------- */

/** pg 时间戳归一 ms（TIMESTAMPTZ 运行期 Date；null/非法 → NaN，调用方 Number.isFinite 防御） */
export function tsMs(v: Date | string | null | undefined): number {
  if (v == null) return NaN;
  return v instanceof Date ? v.getTime() : Date.parse(v);
}

/** ISO 归一（Date → ISO UTC；字符串原样） */
export function tsIso(v: Date | string): string {
  return v instanceof Date ? v.toISOString() : v;
}

/** 分钟输出四舍五入 1 位小数（D9） */
export function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/** 团队归一（D8，normName 同口径）：null/空串/纯空白 → TEAM_UNASSIGNED；非空原样使用不 trim 重写 */
export function normalizeWaitTeam(name: string | null | undefined): string {
  return name && name.trim() ? name : TEAM_UNASSIGNED;
}

/** 原因码归一（D8）：未知字面量 → unknown；已知码原样 */
export function normalizeWaitReason(code: string): WaitReasonCode {
  return (WAIT_REASON_ORDER as readonly string[]).includes(code) ? code as WaitReasonCode : 'unknown';
}

/** 调度主因 → 等待原因码（§1.4：ready→parallel-limit 含 slots>0 瞬态、serial→serial-fallback；
 *  classifyDispatchBlocker 单一事实源，paused/no-pending 非其输出，防御兜底 unknown） */
export function blockerToWaitReason(branch: DispatchBlocker): WaitReasonCode {
  switch (branch) {
    case 'ready': return 'parallel-limit';
    case 'serial': return 'serial-fallback';
    case 'deps': return 'deps';
    case 'analyzing': return 'analyzing';
    case 'parse-parsing': return 'parse-parsing';
    case 'parse-failed': return 'parse-failed';
    case 'unknown': return 'unknown';
    default: return 'unknown';
  }
}

/** 租约冲突类型 → 等待原因码（§1.4：三值加 lease- 前缀；未知字面量 → unknown） */
export function leaseConflictToWaitReason(conflictType: string): WaitReasonCode {
  if (conflictType === 'deploy-busy' || conflictType === 'verify-freeze' || conflictType === 'deploy-freeze') {
    return ('lease-' + conflictType) as WaitReasonCode;
  }
  return 'unknown';
}

/** nearest-rank 百分位（D9）：升序数组第 ceil(p/100×n) 个（1-based）；n=0 → null；输出分钟 1 位小数。
 *  拒绝线性插值（小样本制造不存在值）。入参须已升序排序（纯函数不改动入参）。 */
export function nearestRankPercentile(sortedAscMinutes: number[], p: number): number | null {
  const n = sortedAscMinutes.length;
  if (n === 0) return null;
  const rank = Math.max(1, Math.min(n, Math.ceil((p / 100) * n)));
  return round1(sortedAscMinutes[rank - 1]);
}

/** 历史区间解析（§2.1）：from/to 可选（ISO 8601），缺省 [now-7d, now]；
 *  生效区间须 from<to 且跨度 ≤90 天，违反抛 ZodError（全局 handler → 400）。
 *  仅 to 给定 → from=to-7d；仅 from 给定 → to=now。 */
export function resolveWaitStatsRange(query: { from?: string; to?: string }, now: string): { from: string; to: string } {
  const nowMs = Date.parse(now);
  const toMs = query.to != null ? Date.parse(query.to) : nowMs;
  const fromMs = query.from != null ? Date.parse(query.from) : toMs - WAIT_STATS_DEFAULT_RANGE_DAYS * 86_400_000;
  const issues: z.ZodIssue[] = [];
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) {
    issues.push({ code: z.ZodIssueCode.custom, path: [], message: 'from/to 须为合法 ISO 8601 时间戳' });
  } else if (fromMs >= toMs) {
    issues.push({ code: z.ZodIssueCode.custom, path: [], message: '历史区间须满足 from < to' });
  } else if (toMs - fromMs > WAIT_STATS_MAX_RANGE_DAYS * 86_400_000) {
    issues.push({ code: z.ZodIssueCode.custom, path: [], message: `历史区间跨度不得超过 ${WAIT_STATS_MAX_RANGE_DAYS} 天` });
  }
  if (issues.length > 0) throw new z.ZodError(issues);
  return { from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString() };
}

/* ---------- 纯函数组装（D13：零 IO、不读时钟；双口径互不混算） ---------- */

/** 样本生效态（钳制后的分钟 + 派生标志；null=锚缺失） */
interface EffectiveSample {
  sample: WaitStatsSample;
  minutes: number | null;
  clamped: boolean;
  starved: boolean;
}

function effective(s: WaitStatsSample, thresholdMs: number): EffectiveSample {
  if (s.durationMs == null || !Number.isFinite(s.durationMs)) {
    return { sample: s, minutes: null, clamped: false, starved: false };
  }
  const clamped = s.durationMs < 0;
  const msVal = Math.max(0, s.durationMs);
  // 饥饿判定严格大于（waitMs > thresholdMs）：==阈值不算饥饿（TL 仲裁，原始 AC5「>阈值出现、≤阈值不出现」）
  return { sample: s, minutes: msVal / 60_000, clamped, starved: msVal > thresholdMs };
}

/** team×reason 聚合（仅时长非 null 样本入格；非空格子；team 升序→reason 固定序；超上限截断） */
function buildCells(effs: EffectiveSample[]): { cells: WaitStatsCell[]; truncated: boolean } {
  const groups = new Map<string, EffectiveSample[]>();
  for (const e of effs) {
    if (e.minutes == null) continue; // 锚缺失不入 cells（§2.4.2）
    const team = normalizeWaitTeam(e.sample.teamName);
    const reason = normalizeWaitReason(e.sample.reasonCode);
    const key = team + '\u0000' + reason;
    const list = groups.get(key);
    if (list) list.push(e); else groups.set(key, [e]);
  }
  const cells: WaitStatsCell[] = [];
  for (const [key, list] of groups) {
    const sep = key.indexOf('\u0000');
    const team = key.slice(0, sep);
    const reason = key.slice(sep + 1) as WaitReasonCode;
    const minutes = list.map(e => e.minutes as number).sort((a, b) => a - b);
    cells.push({
      team,
      reasonCode: reason,
      reasonLabel: WAIT_REASON_LABEL[reason],
      count: list.length,
      coarseCount: list.filter(e => e.sample.coarse).length,
      p50Minutes: nearestRankPercentile(minutes, 50),
      p95Minutes: nearestRankPercentile(minutes, 95),
      maxMinutes: round1(minutes[minutes.length - 1]),
      starvedCount: list.filter(e => e.starved).length,
    });
  }
  // team 升序（UTF-16 码元序，mergeTeamOptions 同口径）→ reason 固定序（§2.3 表序）
  cells.sort((a, b) => {
    if (a.team !== b.team) return a.team < b.team ? -1 : 1;
    return WAIT_REASON_ORDER.indexOf(a.reasonCode) - WAIT_REASON_ORDER.indexOf(b.reasonCode);
  });
  const truncated = cells.length > WAIT_STATS_MAX_CELLS;
  return { cells: truncated ? cells.slice(0, WAIT_STATS_MAX_CELLS) : cells, truncated };
}

export function computeWaitStats(input: WaitStatsInput): QueueWaitStatsDto {
  const { projectId, now, pauseState, thresholdHours, range } = input;
  const fromMs = Date.parse(range.from);
  const toMs = Date.parse(range.to);
  const thresholdMs = thresholdHours * 3_600_000;

  /* ---- 当前等待（now 实时口径；活跃 pending + 活跃租约行，与历史区间互不混算） ---- */
  const currentEff = input.current.map(s => effective(s, thresholdMs));
  const pendingCount = input.current.filter(s => s.kind === 'queue').length;
  const leaseActiveCount = input.current.filter(s => s.kind === 'lease').length;

  // 明细项（含锚缺失样本 waitMinutes=null；starved 优先 → waitMinutes 降序（null 最后）→ kind → entryId/waitId 升序）
  const items: WaitStatsItem[] = currentEff.map(e => {
    const s = e.sample;
    const reason = normalizeWaitReason(s.reasonCode);
    const item: WaitStatsItem = {
      kind: s.kind,
      entryId: s.entryId,
      requirementId: s.requirementId,
      code: s.code,
      title: s.title,
      team: normalizeWaitTeam(s.teamName),
      reasonCode: reason,
      reasonLabel: WAIT_REASON_LABEL[reason],
      attempt: s.attempt,
      queueStatus: s.queueStatus,
      waitMinutes: e.minutes == null ? null : round1(e.minutes),
      lowerBound: s.lowerBound,
      starved: e.starved,
    };
    if (s.kind === 'lease') {
      if (s.waitId != null) item.waitId = s.waitId;
      if (s.conflictType != null) item.conflictType = s.conflictType;
      if (s.env != null) item.env = s.env;
      if (s.purpose != null) item.purpose = s.purpose;
    }
    return item;
  });
  items.sort((a, b) => {
    if (a.starved !== b.starved) return a.starved ? -1 : 1;
    if (a.waitMinutes == null && b.waitMinutes != null) return 1;
    if (a.waitMinutes != null && b.waitMinutes == null) return -1;
    if (a.waitMinutes != null && b.waitMinutes != null && a.waitMinutes !== b.waitMinutes) {
      return b.waitMinutes - a.waitMinutes;
    }
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    if (a.entryId !== b.entryId) return a.entryId - b.entryId;
    return (a.waitId ?? 0) - (b.waitId ?? 0);
  });
  const itemsTruncated = items.length > WAIT_STATS_MAX_ITEMS;
  const currentCells = buildCells(currentEff);

  /* ---- 历史区间（闭合段按终点归属，两端含；开段 endMs=null 天然排除；跨边界段全时长计入 §2.4.3） ---- */
  const historyEff = input.history
    .filter(s => s.endMs != null && Number.isFinite(s.endMs) && s.endMs >= fromMs && s.endMs <= toMs)
    .map(s => effective(s, thresholdMs));
  const historyCells = buildCells(historyEff);

  return {
    projectId,
    generatedAt: now,
    pauseState,
    thresholdHours,
    range,
    current: {
      pendingCount,
      leaseActiveCount,
      totalWaiting: pendingCount + leaseActiveCount,
      starvedCount: currentEff.filter(e => e.starved).length,
      lowerBoundCount: currentEff.filter(e => e.sample.lowerBound).length,
      clampedCount: currentEff.filter(e => e.clamped).length,
      anchorMissingCount: currentEff.filter(e => e.minutes == null).length,
      // D11：paused 闸门叠加永不与主因相加；running → null
      pausedOverlay: pauseState === 'running' ? null : { count: pendingCount, note: WAIT_STATS_PAUSED_NOTE[pauseState] },
      cells: currentCells.cells,
      cellsTruncated: currentCells.truncated,
      items: itemsTruncated ? items.slice(0, WAIT_STATS_MAX_ITEMS) : items,
      itemsTruncated,
    },
    history: {
      fineCount: historyEff.filter(e => !e.sample.coarse).length,
      coarseCount: historyEff.filter(e => e.sample.coarse).length,
      totalSamples: historyEff.length,
      starvedCount: historyEff.filter(e => e.starved).length,
      clampedCount: historyEff.filter(e => e.clamped).length,
      lowerBoundCount: historyEff.filter(e => e.sample.lowerBound).length,
      upperBoundEndCount: historyEff.filter(e => e.sample.upperBoundEnd).length,
      execEndCount: historyEff.filter(e => e.sample.execEnd).length,
      cells: historyCells.cells,
      cellsTruncated: historyCells.truncated,
      caliberNote: WAIT_STATS_CALIBER_NOTE,
    },
  };
}

/* ---------- 观测表行模型与对账 SQL（D5/§1.2；导出供单测构造性断言） ---------- */

export interface WaitSegmentRow {
  id: number | string;
  project_id: number;
  requirement_id: number | string;
  queue_entry_id: number | string;
  attempt: number;
  team_name: string | null;
  requirement_code: string;
  title: string;
  reason_code: string;
  start_kind: string;
  started_at: Date | string;
  end_kind: string | null;
  ended_at: Date | string | null;
}

/** 开段（幂等：UNIQUE(queue_entry_id,attempt) 撞键 DO NOTHING，不造重复段） */
export const WAIT_SEGMENT_INSERT_SQL =
  'INSERT INTO requirement_queue_wait_segment ' +
  '(project_id, requirement_id, queue_entry_id, attempt, team_name, requirement_code, title, reason_code, start_kind, started_at) ' +
  'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ' +
  'ON CONFLICT (queue_entry_id, attempt) DO NOTHING';

/** 快照刷新（守卫：仅开段 + 值确有变化 IS DISTINCT FROM；显式 updated_at，无 ON UPDATE 触发器约定） */
export const WAIT_SEGMENT_REFRESH_SQL =
  'UPDATE requirement_queue_wait_segment ' +
  'SET reason_code=$1, team_name=$2, requirement_code=$3, title=$4, updated_at=NOW() ' +
  'WHERE id=$5 AND ended_at IS NULL ' +
  'AND (reason_code IS DISTINCT FROM $1 OR team_name IS DISTINCT FROM $2 OR requirement_code IS DISTINCT FROM $3 OR title IS DISTINCT FROM $4)';

/** 闭合（守卫：仅开段可闭，幂等——重复对账 0 行不重写历史；显式 updated_at；参数序同设计 §1.2） */
export const WAIT_SEGMENT_CLOSE_SQL =
  'UPDATE requirement_queue_wait_segment SET ended_at=$2, end_kind=$3, updated_at=NOW() WHERE id=$1 AND ended_at IS NULL';

/** 段键（entryId:attempt 归一数值，pg BIGINT 运行期字符串防御） */
function segKey(entryId: number | string, attempt: number | string): string {
  return Number(entryId) + ':' + Number(attempt);
}

/**
 * GET 驱动观测对账（§1.2，唯一写者；全部写 best-effort——单条写失败跳过继续，端点不失败）。
 * 输入：活跃行（loadActiveQueueRows，position 序）+ pending 主因归类 + 已加载段（活跃条目全部段 + 项目全部开段）。
 * 1. 开段：活跃 pending 行无 (entry,attempt) 段 → INSERT；attempt=1 锚=enqueued_at（精确，start_kind='enqueue'），
 *    attempt>1 锚=now（首次观测下界，start_kind='observed'，D12）。
 * 2. 快照刷新：开段 reason/team/code/title 与当前行有差异 → 守卫 UPDATE（IS DISTINCT FROM）。
 * 3. 闭合：开段不再满足「行存在 AND status='pending' AND attempt 相等」→ 终点锚优先级
 *    a. 行存在且同 attempt 且 sent_at 非空 → sent_at（精确，'dispatched'）
 *    b. requirement_execution（channel='team'，同需求同 attempt）sent_at 非空 → exec.sent_at（秒级高估，'dispatched-exec'）
 *    c. 行已不存在 → NOW()（上界，'gone'）
 *    d. 其余（failed 无 sent_at / attempt 已递增且无执行行锚）→ NOW()（上界，'observed'）
 * 返回对账后的生效段集（内存镜像仅反映成功写；调用方失败时回落加载态）。
 */
export async function reconcileWaitSegments(
  projectId: number,
  rows: QueueRow[],
  reasonByEntry: Map<number, WaitReasonCode>,
  loaded: WaitSegmentRow[],
  now: string,
): Promise<WaitSegmentRow[]> {
  const effectiveSegs = loaded.map(s => ({ ...s }));
  const byKey = new Map<string, WaitSegmentRow>();
  for (const s of effectiveSegs) byKey.set(segKey(s.queue_entry_id, s.attempt), s);
  const rowByEntry = new Map<number, QueueRow>();
  for (const r of rows) rowByEntry.set(Number(r.id), r);

  /* ---- 1/2. 开段与快照刷新（仅活跃 pending 行） ---- */
  for (const row of rows) {
    if (row.status !== 'pending') continue;
    const entryId = Number(row.id);
    const attempt = Number(row.attempt);
    const reason = reasonByEntry.get(entryId) ?? 'unknown';
    const key = segKey(entryId, attempt);
    const existing = byKey.get(key);
    if (!existing) {
      // D12 锚点质量：attempt=1 精确 enqueue 锚；attempt>1 首次观测下界锚（enqueued_at 是 attempt 1 起点，禁止跨 attempt 借用）
      const startKind = attempt === 1 ? 'enqueue' : 'observed';
      const startedAt = attempt === 1 ? row.enqueued_at : now;
      try {
        await exec(WAIT_SEGMENT_INSERT_SQL, [
          projectId, Number(row.requirement_id), entryId, attempt, row.team_name,
          row.requirement_code, row.title, reason, startKind, startedAt,
        ]);
        // 新开段内存镜像（id 占位 0：本轮该行仍 pending，不会被闭合/刷新消费；下轮 GET 自 DB 加载真实 id）
        const seg: WaitSegmentRow = {
          id: 0, project_id: projectId, requirement_id: Number(row.requirement_id),
          queue_entry_id: entryId, attempt, team_name: row.team_name,
          requirement_code: row.requirement_code, title: row.title,
          reason_code: reason, start_kind: startKind, started_at: startedAt,
          end_kind: null, ended_at: null,
        };
        effectiveSegs.push(seg);
        byKey.set(key, seg);
      } catch { /* best-effort：写失败跳过，下轮 GET 重试（幂等） */ }
    } else if (existing.ended_at == null) {
      const changed = existing.reason_code !== reason || existing.team_name !== row.team_name
        || existing.requirement_code !== row.requirement_code || existing.title !== row.title;
      if (changed) {
        try {
          await exec(WAIT_SEGMENT_REFRESH_SQL, [reason, row.team_name, row.requirement_code, row.title, existing.id]);
          existing.reason_code = reason;
          existing.team_name = row.team_name;
          existing.requirement_code = row.requirement_code;
          existing.title = row.title;
        } catch { /* best-effort */ }
      }
    }
    // 已闭段（当前 attempt）防御：不重开不重写（append-only 历史）
  }

  /* ---- 3. 闭合（开段不再满足「行存在 AND pending AND attempt 相等」） ---- */
  const execSentCache = new Map<string, string | null>();
  for (const seg of effectiveSegs) {
    if (seg.ended_at != null) continue;
    const row = rowByEntry.get(Number(seg.queue_entry_id));
    if (row && row.status === 'pending' && Number(row.attempt) === Number(seg.attempt)) continue;
    let endedAt: string;
    let endKind: string;
    if (row && Number(row.attempt) === Number(seg.attempt) && row.sent_at) {
      // a. 精确派发锚
      endedAt = tsIso(row.sent_at);
      endKind = 'dispatched';
    } else {
      // b. 执行行锚（同需求同 attempt，channel='team'；秒级高估，D12）
      const cacheKey = Number(seg.requirement_id) + ':' + Number(seg.attempt);
      let execSent = execSentCache.get(cacheKey);
      if (execSent === undefined) {
        try {
          const r = await queryOne<{ sent_at: Date | string | null }>(
            "SELECT sent_at FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND attempt = $2 ORDER BY id DESC LIMIT 1",
            [Number(seg.requirement_id), Number(seg.attempt)]);
          execSent = r?.sent_at ? tsIso(r.sent_at) : null;
        } catch { execSent = null; /* 读失败按无锚处理，落 c/d 上界口径 */ }
        execSentCache.set(cacheKey, execSent);
      }
      if (execSent) {
        endedAt = execSent;
        endKind = 'dispatched-exec';
      } else if (!row) {
        // c. 行已删除（removeQueueEntry 物理删）→ 观测时刻上界
        endedAt = now;
        endKind = 'gone';
      } else {
        // d. failed 无 sent_at / attempt 已递增且无执行行锚 → 观测时刻上界
        endedAt = now;
        endKind = 'observed';
      }
    }
    try {
      const n = await exec(WAIT_SEGMENT_CLOSE_SQL, [seg.id, endedAt, endKind]);
      if (n > 0) {
        seg.ended_at = endedAt;
        seg.end_kind = endKind;
      }
    } catch { /* best-effort：守卫闭合失败（并发已闭等）跳过，下轮重试 */ }
  }
  return effectiveSegs;
}

/* ---------- 阈值读写（D7/§1.6：app_setting 独立键，auto_review 先例；读时回落 24） ---------- */

const WAIT_STATS_SETTINGS_KEY = 'queue_wait_stats:p';

export async function getWaitStatsThresholdHours(projectId: number): Promise<number> {
  const row = await queryOne<{ value: { starvationHours?: number } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [WAIT_STATS_SETTINGS_KEY + projectId]);
  const n = Number(row?.value?.starvationHours);
  return Number.isInteger(n) && n >= STARVATION_MIN_HOURS && n <= STARVATION_MAX_HOURS ? n : STARVATION_DEFAULT_HOURS;
}

export async function setWaitStatsThresholdHours(projectId: number, starvationHours: number): Promise<void> {
  // 路由 zod 已 400 校验；此处防御兜底（setQueueMaxParallel 先例）
  if (!Number.isInteger(starvationHours) || starvationHours < STARVATION_MIN_HOURS || starvationHours > STARVATION_MAX_HOURS) {
    throw new AdapterError(`饥饿阈值须为 ${STARVATION_MIN_HOURS}–${STARVATION_MAX_HOURS} 的整数`);
  }
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [WAIT_STATS_SETTINGS_KEY + projectId, JSON.stringify({ starvationHours })]);
}

/* ---------- 本模块只读 SELECT（租约行/观测段/粗口径条目；零既有文件改动） ---------- */

/** 租约等待行 + 需求 join + 队列行 team/status join（team 归属 = queue_entry 行的 team_name，§1.3；
 *  LEFT JOIN：终态历史条目可能已不在活跃集，team 仍精确可取） */
const SELECT_LEASE_WAIT_STATS =
  'SELECT w.*, r.code AS requirement_code, r.title AS requirement_title, r.team_task_id AS req_team_task_id, ' +
  'q.team_name AS queue_team_name, q.status AS queue_status ' +
  'FROM requirement_lease_wait w JOIN requirement r ON r.id = w.requirement_id ' +
  'LEFT JOIN requirement_queue q ON q.id = w.queue_entry_id';

type LeaseWaitStatsRow = LeaseWaitJoinedRow & { queue_team_name: string | null; queue_status: string | null };

/** 活跃租约等待行（waiting/notified/manual，当前口径） */
async function loadActiveLeaseWaits(projectId: number): Promise<LeaseWaitStatsRow[]> {
  return await query<LeaseWaitStatsRow>(
    SELECT_LEASE_WAIT_STATS + " WHERE w.project_id = $1 AND w.status IN ('waiting','notified','manual') ORDER BY w.id",
    [projectId]);
}

/** 区间内终态租约行（历史细口径精确重建：registered_at→COALESCE(recovered_at,superseded_at)，按终态时刻归属；
 *  全量区间读取，不受诊断 50 条终态上限约束；双终态时刻均 null 的行 COALESCE=null 天然不入区间，不造数） */
async function loadTerminalLeaseWaitsInRange(projectId: number, from: string, to: string): Promise<LeaseWaitStatsRow[]> {
  return await query<LeaseWaitStatsRow>(
    SELECT_LEASE_WAIT_STATS +
    " WHERE w.project_id = $1 AND w.status IN ('recovered','superseded')" +
    ' AND COALESCE(w.recovered_at, w.superseded_at) >= $2::timestamptz AND COALESCE(w.recovered_at, w.superseded_at) <= $3::timestamptz' +
    ' ORDER BY COALESCE(w.recovered_at, w.superseded_at) DESC, w.id DESC',
    [projectId, from, to]);
}

/** 区间内闭合观测段（历史细口径；SQL 侧两端含过滤，开段 ended_at IS NULL 天然排除） */
async function loadClosedSegmentsInRange(projectId: number, from: string, to: string): Promise<WaitSegmentRow[]> {
  return await query<WaitSegmentRow>(
    'SELECT * FROM requirement_queue_wait_segment WHERE project_id = $1 AND ended_at IS NOT NULL' +
    ' AND ended_at >= $2::timestamptz AND ended_at <= $3::timestamptz ORDER BY ended_at DESC, id DESC',
    [projectId, from, to]);
}

/** 对账输入段集：项目全部开段（含孤儿段——行已删仍需闭合）+ 活跃条目全部段（开段判定需知 closed 段存在，防重开） */
async function loadSegmentsForReconcile(projectId: number, entryIds: number[]): Promise<WaitSegmentRow[]> {
  return await query<WaitSegmentRow>(
    'SELECT * FROM requirement_queue_wait_segment WHERE project_id = $1 AND (ended_at IS NULL OR queue_entry_id = ANY($2::bigint[]))',
    [projectId, entryIds]);
}

/** 粗口径回落条目（§1.3：sent_at 落区间且零观测段——NOT EXISTS 含开段与闭段，有观测段条目不回落防重复计数 R13） */
interface CoarseQueueRow {
  id: number | string;
  requirement_id: number | string;
  attempt: number;
  team_name: string | null;
  status: string;
  enqueued_at: Date | string;
  sent_at: Date | string;
  requirement_code: string;
  title: string;
}

async function loadCoarseHistoryRows(projectId: number, from: string, to: string): Promise<CoarseQueueRow[]> {
  return await query<CoarseQueueRow>(
    'SELECT q.id, q.requirement_id, q.attempt, q.team_name, q.status, q.enqueued_at, q.sent_at,' +
    ' r.code AS requirement_code, r.title' +
    ' FROM requirement_queue q JOIN requirement r ON r.id = q.requirement_id' +
    ' WHERE q.project_id = $1 AND q.sent_at IS NOT NULL' +
    ' AND q.sent_at >= $2::timestamptz AND q.sent_at <= $3::timestamptz' +
    ' AND NOT EXISTS (SELECT 1 FROM requirement_queue_wait_segment s WHERE s.queue_entry_id = q.id)' +
    ' ORDER BY q.sent_at DESC, q.id DESC',
    [projectId, from, to]);
}

/* ---------- IO 包装（既有只读读取器复用 + 观测对账 best-effort；组装样本交纯函数） ---------- */

export async function getQueueWaitStats(
  projectId: number,
  rangeQuery?: { from?: string; to?: string },
): Promise<QueueWaitStatsDto> {
  const now = new Date().toISOString();
  const range = resolveWaitStatsRange(rangeQuery ?? {}, now);
  // 读失败按全局错误口径（500）；仅观测写 best-effort（R11）
  // 设计 §1.1 时序：读（活跃集/依赖/闸门/阈值/租约活跃）→ 写对账 → 读历史（闭段/租约终态/粗口径回落）
  const [rows, depStates, pauseState, thresholdHours, leaseActive] = await Promise.all([
    loadActiveQueueRows(projectId),   // SELECT（调度同源活跃条目集，position 升序）
    loadDependencyStates(projectId),  // SELECT（满足口径单一事实源）
    getProjectPauseState(projectId),  // SELECT（暂停闸门，与 dispatch 头部早退同源）
    getWaitStatsThresholdHours(projectId), // SELECT（app_setting 独立键，读时回落 24）
    loadActiveLeaseWaits(projectId),
  ]);
  // pg BIGINT 归一数值（diagnostics 同口径：Map 键命中与 DTO 数值类型一致）
  const normRows = rows.map(r => ({ ...r, id: Number(r.id), requirement_id: Number(r.requirement_id) }));
  const rowByEntry = new Map<number, QueueRow>();
  for (const r of normRows) rowByEntry.set(r.id, r);

  // 主因归类（classifyDispatchBlocker 单一事实源；下标 index 即 precedingUnfinished，与 dispatch/diagnostics 同语义；
  // 强边集 blockingDeps 同 1614 D9 口径；ready→parallel-limit 含 slots>0 瞬态，无需 maxParallel）
  const reasonByEntry = new Map<number, WaitReasonCode>();
  normRows.forEach((row, index) => {
    if (row.status !== 'pending') return;
    const deps = blockingDeps(depStates.get(row.id) ?? []);
    const { branch } = classifyDispatchBlocker(row, index, deps);
    reasonByEntry.set(row.id, blockerToWaitReason(branch));
  });

  // 观测对账（GET 驱动，唯一写者；失败回落加载态段集——attempt=1 有 enqueued_at 精确锚照常，
  // attempt>1 无锚 → waitMinutes=null + anchorMissingCount，端点不失败，§1.2.4）
  const loadedSegments = await loadSegmentsForReconcile(projectId, normRows.map(r => r.id));
  let segments = loadedSegments;
  try {
    segments = await reconcileWaitSegments(projectId, normRows, reasonByEntry, loadedSegments, now);
  } catch { /* best-effort 兜底（对账内部已逐写 catch，此处防御整体异常） */ }
  // 历史读在对账之后（设计 §1.1）：本轮新闭段即时计入本轮历史细口径
  const [closedSegments, leaseTerminal, coarseRows] = await Promise.all([
    loadClosedSegmentsInRange(projectId, range.from, range.to),
    loadTerminalLeaseWaitsInRange(projectId, range.from, range.to),
    loadCoarseHistoryRows(projectId, range.from, range.to),
  ]);
  const segByKey = new Map<string, WaitSegmentRow>();
  for (const s of segments) segByKey.set(segKey(s.queue_entry_id, s.attempt), s);

  const nowMs = Date.parse(now);
  const current: WaitStatsSample[] = [];
  const history: WaitStatsSample[] = [];

  /* ---- 当前等待：活跃 pending 队列行（每行恰一样本，含锚缺失） ---- */
  for (const row of normRows) {
    if (row.status !== 'pending') continue;
    const attempt = Number(row.attempt);
    const seg = segByKey.get(segKey(row.id, attempt));
    let startMs: number;
    let lowerBound = false;
    if (attempt === 1) {
      // attempt=1 精确锚 = enqueued_at（不依赖观测表；写失败降级照常，§1.2.4）
      startMs = tsMs(row.enqueued_at);
    } else if (seg && seg.ended_at == null) {
      // attempt>1 锚 = 本 attempt 开段 started_at（首次观测下界）；禁止跨 attempt 用 enqueued_at（D4）
      startMs = tsMs(seg.started_at);
      lowerBound = seg.start_kind === 'observed';
    } else {
      startMs = NaN; // 锚缺失（对账写失败且无既有段）→ waitMinutes=null
    }
    current.push({
      kind: 'queue', entryId: row.id, requirementId: row.requirement_id,
      code: row.requirement_code, title: row.title, teamName: row.team_name,
      reasonCode: reasonByEntry.get(row.id) ?? 'unknown',
      attempt, queueStatus: row.status,
      durationMs: Number.isFinite(startMs) ? nowMs - startMs : null,
      endMs: null, lowerBound, coarse: false, upperBoundEnd: false, execEnd: false,
    });
  }

  /* ---- 当前等待：活跃租约等待行（registered_at 精确锚，buildLeaseWaitItem 同口径） ---- */
  for (const w of leaseActive) {
    const regMs = tsMs(w.registered_at);
    const conflict = w.conflict_type;
    const known = conflict === 'deploy-busy' || conflict === 'verify-freeze' || conflict === 'deploy-freeze';
    current.push({
      kind: 'lease', entryId: Number(w.queue_entry_id), requirementId: Number(w.requirement_id),
      code: w.requirement_code, title: w.requirement_title,
      teamName: w.queue_team_name,
      reasonCode: leaseConflictToWaitReason(conflict),
      attempt: Number(w.attempt), queueStatus: w.queue_status ?? 'sent',
      durationMs: Number.isFinite(regMs) ? nowMs - regMs : null,
      endMs: null, lowerBound: false, coarse: false, upperBoundEnd: false, execEnd: false,
      waitId: Number(w.id),
      ...(known ? { conflictType: conflict as LeaseConflictCode } : {}),
      env: w.env, purpose: w.purpose,
    });
  }

  /* ---- 历史细口径：观测闭段（区间归属 SQL 已过滤，纯函数再守卫一次） ---- */
  for (const s of closedSegments) {
    const startMs = tsMs(s.started_at);
    const endMs = tsMs(s.ended_at);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue; // 锚缺失防御：不造数
    history.push({
      kind: 'queue', entryId: Number(s.queue_entry_id), requirementId: Number(s.requirement_id),
      code: s.requirement_code, title: s.title, teamName: s.team_name,
      reasonCode: s.reason_code, attempt: Number(s.attempt), queueStatus: 'sent',
      durationMs: endMs - startMs, endMs,
      lowerBound: s.start_kind === 'observed', coarse: false,
      upperBoundEnd: s.end_kind === 'gone' || s.end_kind === 'observed',
      execEnd: s.end_kind === 'dispatched-exec',
    });
  }

  /* ---- 历史细口径：租约终态段（registered_at→终态时刻精确重建，含 attempt，无需观测表 D6） ---- */
  for (const w of leaseTerminal) {
    const regMs = tsMs(w.registered_at);
    const endMs = tsMs(w.recovered_at ?? w.superseded_at);
    if (!Number.isFinite(regMs) || !Number.isFinite(endMs)) continue;
    const conflict = w.conflict_type;
    const known = conflict === 'deploy-busy' || conflict === 'verify-freeze' || conflict === 'deploy-freeze';
    history.push({
      kind: 'lease', entryId: Number(w.queue_entry_id), requirementId: Number(w.requirement_id),
      code: w.requirement_code, title: w.requirement_title,
      teamName: w.queue_team_name,
      reasonCode: leaseConflictToWaitReason(conflict),
      attempt: Number(w.attempt), queueStatus: w.queue_status ?? 'sent',
      durationMs: endMs - regMs, endMs,
      lowerBound: false, coarse: false, upperBoundEnd: false, execEnd: false,
      waitId: Number(w.id),
      ...(known ? { conflictType: conflict as LeaseConflictCode } : {}),
      env: w.env, purpose: w.purpose,
    });
  }

  /* ---- 历史粗口径回落（仅零观测段条目；上界语义；reason='unknown' 不臆造主因，§1.3） ---- */
  for (const c of coarseRows) {
    const startMs = tsMs(c.enqueued_at);
    const endMs = tsMs(c.sent_at);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) continue;
    history.push({
      kind: 'queue', entryId: Number(c.id), requirementId: Number(c.requirement_id),
      code: c.requirement_code, title: c.title, teamName: c.team_name,
      reasonCode: 'unknown', attempt: Number(c.attempt), queueStatus: c.status,
      durationMs: endMs - startMs, endMs,
      lowerBound: false, coarse: true, upperBoundEnd: false, execEnd: false,
    });
  }

  return computeWaitStats({ projectId, now, pauseState, thresholdHours, range, current, history });
}
