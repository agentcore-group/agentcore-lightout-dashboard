// REQ-2026-1661：交付概览聚合服务（GET /api/stats/delivery-overview）。
// 设计契约 §2.2/§3.1-3.7/§5：六指标 + 目标/达标 + 健康评价 + 异常建议 + 六页签团队×指标矩阵。
// 纯 DB 只读聚合（零远程零写入零 DDL、不产生 AdapterError/422）；aggregateDeliveryOverview 为纯函数，
// node:test 以合成数据集直接覆盖；getDeliveryOverview 仅负责加载与编排。

import type {
  AttentionItem, DeliveryOverviewResp, Health, Meta, OverviewMetric, TabDef, TabMetric, TeamRef,
} from './contract';
import { BACKFILL_NOTE, OBSERVATION_NOTE } from './contract';
import type { BlockedItem, RequirementFacts, WindowDataset } from './rows';
import {
  buildAttention, healthLevelOf, median, mergeTeams, overviewTargetStatus, percentile,
  prevWindow, HEALTH_THRESHOLDS,
} from './metrics';
import { loadBlocked, loadProjectTeams, loadWindowDataset, loadWindowTeams } from './store';

/** 不可得指标口径说明（§3 ❌ 行同文；恒 null → 前端显「—」，不伪造） */
const UNAVAILABLE_REASON: Record<string, string> = {
  firstPass: '需逐 AC 结构化验收结论；现有 agent_review 是复盘非验收，visual_acceptance_judgment 仅覆盖 UI 视觉场景，不能代表全量原验收；完成不证明达标，不以完成率/无返工替代。未来补结构化验收结论后启用',
  exception: '无「经授权接受例外」结构化记录；未测不算通过，不以 needs_change→pass 等替代',
  dups: '无「相同需求/轮次/工作内容重复派发确认」结构化记录；幂等重试非重复派发确认，不替代',
  review: '无结构化评审活动区间（agent_review 是事后复盘，非合入前评审时段）',
  deploy: 'event_log 流水线运行无需求级阶段归属，无法可靠归因到需求合入/部署时段',
  wasteShare: '需调用级「审核确认重复/无效空转」标签，现无',
  locate: '无「开始调查→首次确认目标文件」结构化时间戳',
  adopt: '无证据引用检索结果的结构化记录；非空不等于采用',
  stale: '无候选版本 vs 基线核对的结构化查询记录',
  fallback: '无工具不可用改查 Git 的结构化记录',
  miss: '无观察期漏测回归确认记录',
};

interface MetricValue { value: number | null; sample: number }

/** 页签/概览共用指标计算（§3 矩阵口径；facts 为团队过滤后的完成需求派生事实） */
export function computeTabValues(facts: RequirementFacts[]): Record<string, MetricValue> {
  const n = facts.length;
  const rate = (k: number): MetricValue => ({ value: n ? k / n : null, sample: n });
  const durations = facts.map(f => f.durationMin).filter((v): v is number => v != null);
  const waitSamples = facts.filter(f => f.durationMin != null && f.waitMs != null);
  const waitSum = waitSamples.reduce((s, f) => s + (f.waitMs ?? 0) / 60000, 0);
  const durSum = waitSamples.reduce((s, f) => s + (f.durationMin ?? 0), 0);
  const complete = facts.filter(f => f.completeUsage && f.totalTokens != null);
  const completeTotals = complete.map(f => f.totalTokens as number);
  const completeMedian = median(completeTotals);
  const meanOf = (vals: number[]): MetricValue => ({
    value: vals.length ? vals.reduce((s, v) => s + v, 0) / vals.length : null,
    sample: vals.length,
  });
  const queueVals = facts.map(f => f.queueMs).filter((v): v is number => v != null).map(v => v / 60000);
  const envVals = facts.map(f => f.envMs).filter((v): v is number => v != null).map(v => v / 60000);
  const confirmVals = facts.map(f => f.confirmMs).filter((v): v is number => v != null).map(v => v / 60000);
  const leaseTerminal = facts.reduce((s, f) => s + f.leaseTerminal, 0);
  const leaseAuto = facts.reduce((s, f) => s + f.leaseAutoRecovered, 0);
  const latencies = facts.flatMap(f => f.recoveryLatencies).map(v => v / 60000);
  const stageOf = (key: 'clarify' | 'dev' | 'qa'): MetricValue => {
    const vals = facts.map(f => f.stageMs[key]).filter((v): v is number => v != null).map(v => v / 60000);
    return { value: median(vals), sample: vals.length };
  };
  const nullMetric: MetricValue = { value: null, sample: 0 };
  return {
    completed: { value: n, sample: n },
    firstPass: nullMetric,
    unattended: rate(facts.filter(f => !f.manualIntervention && f.reworkRounds === 0).length),
    p90: { value: percentile(durations, 0.9), sample: durations.length },
    p50: { value: median(durations), sample: durations.length },
    waitShare: { value: durSum > 0 ? waitSum / durSum : null, sample: waitSamples.length },
    median: { value: completeMedian != null ? completeMedian / 10000 : null, sample: complete.length },
    once: rate(facts.filter(f => f.onceSuccess).length),
    rework: rate(facts.filter(f => f.reworkRounds > 0).length),
    recount: { value: n ? facts.reduce((s, f) => s + f.reworkRounds, 0) / n : null, sample: n },
    retry: rate(facts.filter(f => f.hasRetry).length),
    exception: nullMetric,
    queue: meanOf(queueVals),
    env: meanOf(envVals),
    human: meanOf(confirmVals),
    manual: rate(facts.filter(f => f.manualIntervention).length),
    episodes: { value: facts.reduce((s, f) => s + f.leaseEpisodes, 0), sample: n },
    restore: { value: leaseTerminal ? leaseAuto / leaseTerminal : null, sample: leaseTerminal },
    latency: { value: percentile(latencies, 0.9), sample: latencies.length },
    dups: nullMetric,
    clarify: stageOf('clarify'),
    dev: stageOf('dev'),
    qa: stageOf('qa'),
    review: nullMetric,
    deploy: nullMetric,
    accept: { value: median(confirmVals), sample: confirmVals.length },
    count: { value: facts.filter(f => f.hasRoundSnapshot).length, sample: n },
    locate: nullMetric,
    adopt: nullMetric,
    stale: nullMetric,
    fallback: nullMetric,
    miss: nullMetric,
  };
}

/** 页签指标定义（key/label/unit/better/definition 冻结；better 沿用原型 groups 值） */
interface MetricDef { key: string; label: string; unit: '项' | '%' | '次' | '时长' | '万'; better: 1 | -1 | 0; definition: string }
const TAB_METRICS: Record<string, MetricDef[]> = {
  efficiency: [
    { key: 'completed', label: '完成需求', unit: '项', better: 1, definition: '按最终完成时间去重（completed_at 窗口 + done），含全部轮次和重试，不重复计算子任务' },
    { key: 'firstPass', label: '首轮达标率', unit: '%', better: 1, definition: '首次执行即满足原验收且未返工、重派或豁免的需求占比；需逐 AC 结构化验收结论，本期不可得' },
    { key: 'unattended', label: '无人干预交付率', unit: '%', better: 1, definition: '完成需求中无人工救场事件（assist_submitted/tl_message_sent/租约 manual）且无继续修改返工轮的占比；排除计划内审批；操作化口径披露' },
    { key: 'p90', label: '交付耗时 P90', unit: '时长', better: -1, definition: '首次下发至完成墙钟分钟，含等待/返工/全轮次；排序后 ceil(n×0.9) 位；缺 sent_at 排除并披露' },
    { key: 'waitShare', label: '等待占比', unit: '%', better: -1, definition: '排队/租约等待/阻塞/待确认四类区间并集去重裁剪后总和 ÷ 总交付时长（仅 sent_at/completed_at 齐全样本）' },
    { key: 'median', label: '单需求 Token', unit: '万', better: -1, definition: '全部执行用量齐全的完成需求，全周期 Σtotal 中位数（万 Token）；缺失不当零' },
  ],
  quality: [
    { key: 'once', label: '首次执行完成率', unit: '%', better: 1, definition: '首轮首次执行 outcome=success 的完成需求 ÷ 完成数；执行成功≠验收达标' },
    { key: 'firstPass', label: '首轮达标率', unit: '%', better: 1, definition: '首次执行满足全部原始验收条件，无返工、重派或豁免；需结构化验收结论，本期不可得' },
    { key: 'rework', label: '返工率', unit: '%', better: -1, definition: '有 ≥1 继续修改返工轮（input_snapshot.origin=continue-modify）的完成需求占比；主动变更的 legacy continue 不算返工' },
    { key: 'recount', label: '平均返工', unit: '次', better: -1, definition: '返工轮总次数 ÷ 完成数（含零返工需求）' },
    { key: 'retry', label: '重派率', unit: '%', better: -1, definition: '有失败后新执行记录（同轮非首条执行或 attempt>1）的完成需求占比' },
    { key: 'exception', label: '例外验收率', unit: '%', better: -1, definition: '经授权接受例外的完成需求占比；无结构化记录，未测不算通过，本期不可得' },
  ],
  duration: [
    { key: 'p50', label: '交付 P50', unit: '时长', better: -1, definition: '需求端到端交付耗时中位数（偶数样本取中间两值均值）' },
    { key: 'p90', label: '交付 P90', unit: '时长', better: -1, definition: '90% 的已完成需求在该时长内完成（ceil(n×0.9) 位）' },
    { key: 'queue', label: '平均排队', unit: '时长', better: -1, definition: '每需求队列 [enqueued_at,sent_at] 均值；队列行一需求一行，重试重派间隔不单独拆分' },
    { key: 'env', label: '平均环境等待', unit: '时长', better: -1, definition: '租约等待批次时长（registered→终态/now）按需求求和后均值；按批次去重；仅租约类等待' },
    { key: 'human', label: '平均待确认', unit: '时长', better: -1, definition: '有确认事件需求的待确认区间（round_completed→requirement_confirmed）均值；无确认事件需求排除并披露' },
    { key: 'waitShare', label: '等待占比', unit: '%', better: -1, definition: '等待总时长 ÷ 交付总时长；重叠区间只计一次' },
  ],
  intervention: [
    { key: 'unattended', label: '无人干预交付率', unit: '%', better: 1, definition: '全程无人工救场且无继续修改返工轮的完成需求占比；排除计划内审批' },
    { key: 'manual', label: '人工干预率', unit: '%', better: -1, definition: '≥1 次人工救场事件（assist_submitted/tl_message_sent/租约 manual）的完成需求占比；分母同无人干预' },
    { key: 'episodes', label: '可恢复事件', unit: '次', better: 0, definition: '租约等待批次 status ∈ waiting/notified/recovered/manual（uniq 批次键去重）；superseded 不计；仅租约等待机制覆盖的阻塞' },
    { key: 'restore', label: '自动恢复率', unit: '%', better: 1, definition: '终态批次（recovered+manual）中 recovered 且 recovery_kind=auto 占比；在途不入分母；回读确认恢复才算成功' },
    { key: 'latency', label: '恢复耗时 P90', unit: '时长', better: -1, definition: '已恢复批次 recovered_at−registered_at 的 P90；以登记→回读确认恢复近似条件就绪→实际推进，含通知等待' },
    { key: 'dups', label: '重复派发', unit: '次', better: -1, definition: '相同需求/轮次/工作内容重复派发的确认次数；无结构化记录，本期不可得' },
  ],
  stage: [
    { key: 'clarify', label: '澄清', unit: '时长', better: -1, definition: 'scope ∈ analysis/design 轮次活动区间并集后跨需求中位数；排除等待' },
    { key: 'dev', label: '开发', unit: '时长', better: -1, definition: 'scope=implement 轮次活动区间并集（前后端并行取并集）后跨需求中位数' },
    { key: 'qa', label: '测试', unit: '时长', better: -1, definition: 'scope=verify 轮次活动区间并集（含复验）后跨需求中位数；剔除等待' },
    { key: 'review', label: '评审', unit: '时长', better: -1, definition: '合入前代码评审活动时间；无结构化评审活动区间，本期不可得' },
    { key: 'deploy', label: '合入与部署', unit: '时长', better: -1, definition: 'MR 合入及受管流水线执行时间；无需求级阶段归属，本期不可得' },
    { key: 'accept', label: '待验收', unit: '时长', better: -1, definition: '待确认区间（round_completed→requirement_confirmed）中位数；等待时长，非 Agent 执行时间' },
  ],
  skill: [
    { key: 'count', label: '执行样本', unit: '项', better: 0, definition: '有 ≥1 轮次行（input_snapshot 创建即固化）的完成需求数；轮次级快照，非完整工具链/版本快照' },
    { key: 'locate', label: '定位耗时 P50', unit: '时长', better: -1, definition: '开始调查到首次确认目标文件的中位时长；无结构化时间戳，本期不可得' },
    { key: 'adopt', label: '检索采纳率', unit: '%', better: 1, definition: '有证据引用检索结果的调查占比；无结构化记录，本期不可得' },
    { key: 'stale', label: '版本不符率', unit: '%', better: -1, definition: '候选版本与任务基线不一致占比；无结构化核对记录，本期不可得' },
    { key: 'fallback', label: '工具降级率', unit: '%', better: -1, definition: '工具不可用改查 Git 的占比；无结构化记录，本期不可得' },
    { key: 'miss', label: '回归遗漏率', unit: '%', better: -1, definition: '观察期漏测回归确认占比；无结构化记录，本期不可得' },
  ],
};

const TAB_DEFS: { key: TabDef['key']; label: string; source: string; hint: string }[] = [
  { key: 'efficiency', label: '核心效率', source: 'requirement / requirement_execution / requirement_event / requirement_queue / requirement_lease_wait · 按完成日汇总，目标每 5 分钟更新', hint: '按完成需求去重，含全部轮次和重试。低于 10 项建议查看明细。' },
  { key: 'quality', label: '质量与返工', source: 'requirement_execution / requirement_execution_round · 终态后汇总', hint: '新增轮次的主动需求变更不算返工。执行失败与业务未达标分开统计。' },
  { key: 'duration', label: '交付时长', source: 'requirement.sent_at/completed_at / requirement_queue / requirement_lease_wait / requirement_event · 目标每 5 分钟汇总', hint: '按需求墙钟时间计算，多个 Agent 并行时间不累加。' },
  { key: 'intervention', label: '干预与恢复', source: 'requirement_event / requirement_lease_wait · 目标每 30 秒更新', hint: '按阻塞事件统计恢复。只收到通知、心跳恢复均不计成功。' },
  { key: 'stage', label: '阶段耗时', source: 'requirement_execution_round.started_at/finished_at · 目标每 5 分钟更新', hint: '按每项需求同阶段活动区间去重后取中位数。不同阶段可并行，不能直接求和。' },
  { key: 'skill', label: 'Skill 与工具', source: 'requirement_execution_round.input_snapshot · 创建即固化', hint: '轮次级快照，非完整工具链/版本快照；调用次数不作绩效目标。' },
];

const OVERVIEW_DEFS: { key: OverviewMetric['key']; label: string; unit: '项' | '%' | '时长'; better: 1 | -1 | 0; target: { label: string; threshold: number | null } | null; definition: string }[] = [
  { key: 'completed', label: '完成需求', unit: '项', better: 0, target: null, definition: '按最终完成时间去重（completed_at ∈ 窗口且 status = done），cancelled 不计，跨轮次/重试不重复计数' },
  { key: 'firstPass', label: '首轮达标率', unit: '%', better: 1, target: { label: '目标 ≥ 80%', threshold: 0.8 }, definition: UNAVAILABLE_REASON.firstPass },
  { key: 'unattended', label: '无人干预交付率', unit: '%', better: 1, target: { label: '参考目标 ≥ 80%', threshold: 0.8 }, definition: '完成需求中无人工救场事件且无继续修改返工轮占比；排除计划内审批；操作化口径（非逐 AC 验收结论）' },
  { key: 'p90', label: '交付耗时 P90', unit: '时长', better: -1, target: { label: '目标 ≤ 3h', threshold: 180 }, definition: '首次下发至完成墙钟分钟，含等待/返工/全轮次；缺 sent_at 排除并计数披露' },
  { key: 'waitShare', label: '等待占比', unit: '%', better: -1, target: { label: '目标 ≤ 20%', threshold: 0.2 }, definition: '排队/租约等待/阻塞/待确认四类区间并集去重，裁剪到 [sent_at,completed_at] 后总和 ÷ 总交付时长' },
  { key: 'blocked', label: '当前阻塞', unit: '项', better: -1, target: { label: '目标 0 项', threshold: 0 }, definition: '需求级去重：活跃团队任务观测 blocked / 队列 failed / 活跃租约等待任一；30s 观测快照，独立于时间窗口；在途分母为 G3 同口径' },
];

export interface DeliveryAggregateInput {
  projectId: number;
  since: Date; until: Date; prevSince: Date; prevUntil: Date;
  now: Date;
  team?: string;
  teams: TeamRef[];
  current: WindowDataset;
  prev: WindowDataset;
  /** 已按 team 过滤的当前阻塞明细 */
  blocked: BlockedItem[];
  inflight: number;
}

/** 纯聚合（合成数据集可测） */
export function aggregateDeliveryOverview(input: DeliveryAggregateInput): DeliveryOverviewResp {
  const { current, prev, teams, blocked, inflight, now } = input;
  const curValues = computeTabValues(current.facts);
  const prevValues = computeTabValues(prev.facts);
  const sample = current.facts.length;
  const blockedRisk = blocked.some(b => (now.getTime() - b.sinceMs) / 60000 >= HEALTH_THRESHOLDS.blockedRiskMinutes);
  const completeSamples = current.facts.filter(f => f.completeUsage).length;
  const coverageMissing = sample - completeSamples;

  const overview: OverviewMetric[] = OVERVIEW_DEFS.map(def => {
    const cur = def.key === 'blocked'
      ? { value: blocked.length, sample: inflight }
      : curValues[def.key];
    // 当前阻塞为时点观测快照，无历史快照可回溯 → prev=null（不造环比）
    const prevVal = def.key === 'blocked' ? null : prevValues[def.key].value;
    const metric: OverviewMetric = {
      key: def.key, label: def.label, unit: def.unit, better: def.better,
      value: cur.value, prev: prevVal, target: def.target,
      targetStatus: overviewTargetStatus(def.key, cur.value, sample, blockedRisk),
      sample: cur.sample, definition: def.definition,
    };
    if (def.key === 'blocked') metric.extra = { inflight };
    return metric;
  });

  const ruleStatuses = [
    sample >= HEALTH_THRESHOLDS.minSample ? 'met' as const : 'lowSample' as const,
    'noData' as const, // firstPass 恒不可得，不参与 severity 合成
    overviewTargetStatus('unattended', curValues.unattended.value, sample, blockedRisk) ?? 'noData',
    overviewTargetStatus('p90', curValues.p90.value, sample, blockedRisk) ?? 'noData',
    overviewTargetStatus('waitShare', curValues.waitShare.value, sample, blockedRisk) ?? 'noData',
    overviewTargetStatus('blocked', blocked.length, inflight, blockedRisk) ?? 'noData',
  ];
  const health: Health = {
    level: healthLevelOf(ruleStatuses, sample),
    rules: [
      { key: 'sample', label: '完成需求样本', status: ruleStatuses[0] },
      { key: 'firstPass', label: '首轮达标率', status: ruleStatuses[1] },
      { key: 'unattended', label: '无人干预交付率', status: ruleStatuses[2] },
      { key: 'p90', label: '交付耗时 P90', status: ruleStatuses[3] },
      { key: 'waitShare', label: '等待占比', status: ruleStatuses[4] },
      { key: 'blocked', label: '当前阻塞', status: ruleStatuses[5] },
    ],
    sample,
  };

  const attention: AttentionItem[] = buildAttention(
    blocked, now,
    { unattended: curValues.unattended.value, waitShare: curValues.waitShare.value, p90: curValues.p90.value },
    sample, coverageMissing,
  );

  const tabs: TabDef[] = TAB_DEFS.map(tab => {
    // 按团队预计算一次（避免逐指标重复聚合）
    const curByTeam = new Map(teams.map(t => [t.teamKey, computeTabValues(current.facts.filter(f => f.winningTeam === t.teamKey))]));
    const prevByTeam = new Map(teams.map(t => [t.teamKey, computeTabValues(prev.facts.filter(f => f.winningTeam === t.teamKey))]));
    return {
      key: tab.key, label: tab.label, source: tab.source, hint: tab.hint,
      metrics: TAB_METRICS[tab.key].map((def): TabMetric => {
        const available = !(def.key in UNAVAILABLE_REASON);
        const cells: TabMetric['cells'] = {};
        for (const t of teams) {
          const cv = curByTeam.get(t.teamKey)![def.key];
          const pv = prevByTeam.get(t.teamKey)![def.key];
          cells[t.teamKey] = available
            ? { value: cv.value, prev: pv.value, sample: cv.sample }
            : { value: null, prev: null, sample: 0 };
        }
        const metric: TabMetric = {
          key: def.key, label: def.label, unit: def.unit, better: def.better,
          definition: def.definition, available, cells,
        };
        if (!available) metric.unavailableReason = UNAVAILABLE_REASON[def.key];
        return metric;
      }),
    };
  });

  const durationSample = current.facts.filter(f => f.durationMin != null).length;
  const meta: Meta = {
    sources: ['requirement', 'requirement_execution', 'requirement_execution_round', 'requirement_event', 'requirement_queue', 'requirement_lease_wait', 'project_agent_team'],
    sampleCompleted: sample,
    usageCoverage: sample ? completeSamples / sample : null,
    backfillNote: BACKFILL_NOTE,
    observationNote: OBSERVATION_NOTE,
    durationSample,
    excludedNoSent: current.excludedNoSent,
    unattributedCompleted: current.facts.filter(f => f.winningTeam == null).length,
  };

  return {
    ok: true,
    projectId: input.projectId,
    since: input.since.toISOString(),
    until: input.until.toISOString(),
    prevSince: input.prevSince.toISOString(),
    prevUntil: input.prevUntil.toISOString(),
    generatedAt: now.toISOString(),
    teams, overview, health, attention, tabs, meta,
  };
}

/** 端点入口：加载 current/prev 数据集 + 团队全集 + 当前阻塞，编排纯聚合 */
export async function getDeliveryOverview(
  projectId: number, since: Date, until: Date, team?: string,
): Promise<DeliveryOverviewResp> {
  const now = new Date();
  const { prevSince, prevUntil } = prevWindow(since, until);
  const [current, prev, imported, windowRows, blockedAll] = await Promise.all([
    loadWindowDataset(projectId, since, until, team, { needFinishedExecs: false }, now),
    loadWindowDataset(projectId, prevSince, prevUntil, team, { needFinishedExecs: false }, now),
    loadProjectTeams(projectId),
    loadWindowTeams(projectId, since, until),
    loadBlocked(projectId, now),
  ]);
  const extraNames = [...new Set(current.facts.map(f => f.winningTeam).filter((v): v is string => v != null))];
  let soloPresent = false;
  for (const execs of current.execsByReq.values()) if (execs.some(e => e.channel === 'solo')) soloPresent = true;
  const teams = mergeTeams(imported, windowRows, extraNames, soloPresent, team);
  const blocked = team ? blockedAll.items.filter(b => b.teamKey === team) : blockedAll.items;
  return aggregateDeliveryOverview({
    projectId, since, until, prevSince, prevUntil, now, team, teams, current, prev,
    blocked, inflight: blockedAll.inflight,
  });
}