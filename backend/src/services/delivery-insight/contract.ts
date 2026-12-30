// REQ-2026-1661：交付概览 + Token 概览——响应契约（zod 同构定义，FE/BE/QA 三方契约）。
// 设计契约 §2.2/§2.3：字段名/可空性逐字冻结；比率 0..1 浮点（前端 ×100 显示）、时长单位分钟、
// bigint 经 Number() 归一；null = 不可得/无分母/未采集 → 前端显「—」，不造数。
// additive 披露：OverviewMetric.extra 仅 blocked 携带 {inflight}（契约 §2.2 注释「附 extra:{inflight:number}」，
// 接口体未列 → 以可选键实现，既有字段零改动）。

import { z } from 'zod';

export const teamRefSchema = z.object({
  teamKey: z.string(),
  teamName: z.string(),
});
export type TeamRef = z.infer<typeof teamRefSchema>;

export const cellSchema = z.object({
  value: z.number().nullable(),
  prev: z.number().nullable(),
  sample: z.number(),
});
export type MetricCell = z.infer<typeof cellSchema>;

const betterSchema = z.union([z.literal(1), z.literal(-1), z.literal(0)]);
const targetStatusSchema = z.enum(['met', 'miss', 'risk', 'lowSample', 'noData']);

export const overviewMetricSchema = z.object({
  key: z.enum(['completed', 'firstPass', 'unattended', 'p90', 'waitShare', 'blocked']),
  label: z.string(),
  unit: z.enum(['项', '%', '时长']),
  better: betterSchema,
  value: z.number().nullable(),
  prev: z.number().nullable(),
  target: z.object({ label: z.string(), threshold: z.number().nullable() }).nullable(),
  targetStatus: targetStatusSchema.nullable(),
  sample: z.number(),
  definition: z.string(),
  /** 仅 blocked 携带：在途分母（G3 counts.inflight 同口径，项目级） */
  extra: z.object({ inflight: z.number() }).optional(),
});
export type OverviewMetric = z.infer<typeof overviewMetricSchema>;

export const healthSchema = z.object({
  level: z.enum(['healthy', 'watch', 'risk', 'lowSample']),
  rules: z.array(z.object({
    key: z.string(),
    label: z.string(),
    status: targetStatusSchema,
  })),
  sample: z.number(),
});
export type Health = z.infer<typeof healthSchema>;

export const attentionItemSchema = z.object({
  severity: z.enum(['risk', 'watch']),
  text: z.string(),
  detail: z.string(),
});
export type AttentionItem = z.infer<typeof attentionItemSchema>;

export const tabMetricSchema = z.object({
  key: z.string(),
  label: z.string(),
  unit: z.enum(['项', '%', '次', '时长', '万']),
  better: betterSchema,
  definition: z.string(),
  available: z.boolean(),
  unavailableReason: z.string().optional(),
  cells: z.record(cellSchema),
});
export type TabMetric = z.infer<typeof tabMetricSchema>;

export const tabDefSchema = z.object({
  key: z.enum(['efficiency', 'quality', 'duration', 'intervention', 'stage', 'skill']),
  label: z.string(),
  source: z.string(),
  hint: z.string(),
  metrics: z.array(tabMetricSchema),
});
export type TabDef = z.infer<typeof tabDefSchema>;

export const metaSchema = z.object({
  sources: z.array(z.string()),
  sampleCompleted: z.number(),
  usageCoverage: z.number().nullable(),
  backfillNote: z.string(),
  observationNote: z.string(),
  durationSample: z.number(),
  excludedNoSent: z.number(),
  /** REQ-2026-1661 返修 D2（additive，2026-12-21 契约 §2.4-9 修订）：winning 归属为 null 的完成需求数
   *  （success 行与队列行 team_name 皆空的 legacy 边缘）。不伪造归属；团队行 value 相加 + 本键 = sampleCompleted
   *  （计数类指标可加性恒等式，FE 据此披露「未归属 N 项」）。
   *  default(0)：旧夹具/旧客户端缺键时解析补 0（向后兼容，FE 契约同构校验不回归）；BE 响应恒显式携带真实计数。 */
  unattributedCompleted: z.number().default(0),
});
export type Meta = z.infer<typeof metaSchema>;

export const deliveryOverviewRespSchema = z.object({
  ok: z.literal(true),
  projectId: z.number(),
  since: z.string(),
  until: z.string(),
  prevSince: z.string(),
  prevUntil: z.string(),
  generatedAt: z.string(),
  teams: z.array(teamRefSchema),
  overview: z.array(overviewMetricSchema),
  health: healthSchema,
  attention: z.array(attentionItemSchema),
  tabs: z.array(tabDefSchema),
  meta: metaSchema,
});
export type DeliveryOverviewResp = z.infer<typeof deliveryOverviewRespSchema>;

/* ---------------- Token 概览 ---------------- */

export const tokenSummarySchema = z.object({
  totalTokens: z.number(),
  inputTokens: z.number(),
  outputTokens: z.number(),
  cachedInputTokens: z.number(),
  finishedExecutions: z.number(),
  usedExecutions: z.number(),
  uncollectedExecutions: z.number(),
  statisticalDays: z.number(),
  fullDays: z.number(),
  fullDayAvgTokens: z.number().nullable(),
  coverage: z.number().nullable(),
  coverageMissing: z.number(),
  medianPerRequirement: z.number().nullable(),
  completeSamples: z.number(),
  prev: z.object({
    totalTokens: z.number().nullable(),
    fullDayAvgTokens: z.number().nullable(),
    coverage: z.number().nullable(),
    medianPerRequirement: z.number().nullable(),
  }),
});
export type TokenSummary = z.infer<typeof tokenSummarySchema>;

export const dailyBucketSchema = z.object({
  day: z.string(),
  partial: z.boolean(),
  total: z.number(),
  input: z.number(),
  output: z.number(),
  cached: z.number(),
  /** byTeam 各桶相加 = total（input/output/cached 同）。2026-12-21 修订（QA D3，契约 §3.4/§3.9）：
   *  含保留桶键 'unattributed'（null-team 有用量执行；不进 teams 列表；无该类执行日不出现该键）。 */
  byTeam: z.record(z.object({
    total: z.number(),
    input: z.number(),
    output: z.number(),
    cached: z.number(),
  })),
});
export type DailyBucket = z.infer<typeof dailyBucketSchema>;

export const lineRowSchema = z.object({
  teamKey: z.string(),
  metrics: z.object({
    median: cellSchema,
    u90: cellSchema,
    cacheHit: cellSchema,
    redoShare: cellSchema,
    wasteShare: cellSchema,
    coverage: cellSchema,
  }),
});
export type LineRow = z.infer<typeof lineRowSchema>;

export const attemptSchema = z.object({
  roundNo: z.number().nullable(),
  attempt: z.number(),
  kind: z.enum(['first', 'continue', 'rework', 'retry']),
  label: z.string(),
  tokens: z.number().nullable(),
  share: z.number().nullable(),
  outcome: z.string(),
  finishedAt: z.string().nullable(),
});
export type Attempt = z.infer<typeof attemptSchema>;

export const topTaskSchema = z.object({
  taskId: z.string(),
  channel: z.enum(['team', 'solo']),
  requirementId: z.number(),
  code: z.string(),
  title: z.string(),
  projectId: z.number(),
  teamKey: z.string(),
  teamName: z.string(),
  totalTokens: z.number(),
  freshTokens: z.number(),
  cachedTokens: z.number(),
  outputTokens: z.number(),
  retryTokens: z.number(),
  share: z.number().nullable(),
  cacheHitRate: z.number().nullable(),
  rounds: z.number(),
  retries: z.number(),
  attempts: z.array(attemptSchema),
  truncated: z.boolean().optional(),
  firstFinishedAt: z.string().nullable(),
});
export type TopTask = z.infer<typeof topTaskSchema>;

export const concentrationSchema = z.object({
  collectedTasks: z.number(),
  topTotalTokens: z.number(),
  topShare: z.number().nullable(),
  retryShare: z.number().nullable(),
});
export type Concentration = z.infer<typeof concentrationSchema>;

export const tokenInsightRespSchema = z.object({
  ok: z.literal(true),
  projectId: z.number(),
  since: z.string(),
  until: z.string(),
  prevSince: z.string(),
  prevUntil: z.string(),
  generatedAt: z.string(),
  teams: z.array(teamRefSchema),
  summary: tokenSummarySchema,
  daily: z.array(dailyBucketSchema),
  lineComparison: z.array(lineRowSchema),
  topTasks: z.array(topTaskSchema),
  concentration: concentrationSchema,
  meta: metaSchema.extend({
    rankBy: z.enum(['total', 'fresh', 'out', 'retry']),
    day: z.string().nullable(),
    scopeLabel: z.string(),
  }),
});
export type TokenInsightResp = z.infer<typeof tokenInsightRespSchema>;

/** 固定披露文案（§2.2 Meta / §2.4-7 补采延迟） */
export const BACKFILL_NOTE = '团队通道用量经 SLS 延迟补采（终态后约 60 分钟），近期数据可能未齐';
export const OBSERVATION_NOTE = '当前阻塞基于 30s 观测快照，重启后首轮重建';