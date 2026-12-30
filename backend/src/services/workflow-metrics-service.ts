// REQ-2026-1741 D 组 · 流程基础指标（唯一契约：docs/design/2026-12-25-workflow-mvp-improvements.md §5.1/§5.2）。
//
// GET /api/projects/:pid/workflow-metrics?days=30（viewer 档，门禁在路由）：
//   数据源 workflow_instance / workflow_node_run（SQL 聚合，无新表）；窗口缺省 30 天滚动按实例 started_at 过滤，上限 90（路由 zod）。
//   8 指标公式严格按 §5.1；各比率同时返回样本数 n（samples）；分母为 0 → 指标返回 null（前端显示「—」）。
//   重试率数据源 = workflow_node_run.retry_count（失败续跑重置节点时 +1，引擎 resumeFailedInstance 承载）——
//   不用队列条目 attempt（取消后重新入队也会 +1，会污染口径，R1-6）。
//   「决策超期数」的 notify 口径复用 stage 派生单一出口（workflow-escalation-service decisionTimeoutTriggeredSql）。
//   decision.kind（human/auto/timeout）为 §6 additive 契约：旧数据无 kind 不计入按 kind 分组的口径（无需回填，§1.3）。
// 指标只读；DTO 不含任何凭证。

import { query, queryOne } from '../db/pool';
import { decisionTimeoutTriggeredSql } from './workflow-escalation-service';

export interface WorkflowMetricsResult {
  window: { days: number; since: string };
  metrics: {
    /** 人工介入率 = 含 ≥1 个 decision.kind='human' 节点的已完成实例数 / 已完成实例数（黑灯核心 KPI；只统计已完成实例） */
    humanInterventionRate: number | null;
    /** 自动路由占比 = kind='auto' 决策数 / (auto + human) 决策数 */
    autoRoutingShare: number | null;
    /** 无人决策率 = kind='timeout' 决策数 / 决策总数（升级链失效信号，不计入「无人工介入」） */
    unattendedDecisionRate: number | null;
    /** 平均决策等待时长（秒）= Σ(决策时间 − 节点开始等待时间) / kind='human' 决策数（超期自动决策不计入） */
    avgDecisionWaitSeconds: number | null;
    /** 决策超期数 = 触发过超期策略的 human_decision 节点数（notify/default_option/abort 三类全覆盖） */
    decisionOverdueCount: number;
    /** 流程成功率 = completed / (completed + failed + aborted)（终态口径） */
    successRate: number | null;
    /** 重试率 = 存在 retry_count>0 节点的实例数 / 实例总数（窗口内全部实例） */
    retryRate: number | null;
    /** 节点停留 P50/P95（秒）：finished_at − started_at 分位，按节点类型分组（percentile_cont 线性插值） */
    nodeDwell: Array<{ nodeType: string; p50Seconds: number | null; p95Seconds: number | null; n: number }>;
  };
  /** 各比率样本数（n<5 时前端标注「样本不足」） */
  samples: {
    humanIntervention: { completed: number; withHuman: number };
    autoRouting: { auto: number; human: number };
    unattendedDecision: { timeout: number; total: number };
    avgDecisionWait: { human: number };
    success: { completed: number; failed: number; aborted: number };
    retry: { instances: number; retried: number };
  };
}

/** 比率：分母 0 → null；保留 4 位小数 */
function ratio(numerator: number, denominator: number): number | null {
  if (!denominator) return null;
  return Math.round((numerator / denominator) * 10000) / 10000;
}
function round1(x: number | null | undefined): number | null {
  return x == null ? null : Math.round(Number(x) * 10) / 10;
}

const WINDOW_FILTER = 'i.project_id = $1 AND i.started_at >= NOW() - make_interval(days => $2)';

/** 实例级聚合：终态计数 / 含人工决策的已完成实例 / 存在重试节点的实例（窗口按 started_at） */
const INSTANCE_AGG_SQL = 'SELECT COUNT(*)::int AS total,'
  + " COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,"
  + " COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,"
  + " COUNT(*) FILTER (WHERE status = 'aborted')::int AS aborted,"
  + " COUNT(*) FILTER (WHERE status = 'completed' AND EXISTS (SELECT 1 FROM workflow_node_run nr WHERE nr.instance_id = i.id AND nr.decision->>'kind' = 'human'))::int AS completed_with_human,"
  + ' COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM workflow_node_run nr WHERE nr.instance_id = i.id AND nr.retry_count > 0))::int AS retried,'
  + ' (NOW() - make_interval(days => $2)) AS window_since'
  + ' FROM workflow_instance i WHERE ' + WINDOW_FILTER;

/** 决策级聚合：kind 分组计数 + 人工决策平均等待时长（decision.at − started_at；只计 kind='human'） */
const DECISION_AGG_SQL = 'SELECT'
  + " COUNT(*) FILTER (WHERE nr.decision->>'kind' = 'auto')::int AS auto_n,"
  + " COUNT(*) FILTER (WHERE nr.decision->>'kind' = 'human')::int AS human_n,"
  + " COUNT(*) FILTER (WHERE nr.decision->>'kind' = 'timeout')::int AS timeout_n,"
  + " COUNT(*) FILTER (WHERE nr.decision->>'kind' = 'human' AND nr.started_at IS NOT NULL AND nr.decision->>'at' IS NOT NULL)::int AS wait_n,"
  + " AVG(EXTRACT(EPOCH FROM ((nr.decision->>'at')::timestamptz - nr.started_at))) FILTER (WHERE nr.decision->>'kind' = 'human' AND nr.started_at IS NOT NULL AND nr.decision->>'at' IS NOT NULL) AS avg_wait_seconds"
  + ' FROM workflow_node_run nr JOIN workflow_instance i ON i.id = nr.instance_id'
  + ' WHERE ' + WINDOW_FILTER + ' AND nr.decision IS NOT NULL';

/** 决策超期数：触发过超期策略的 human_decision 节点数（单一出口 decisionTimeoutTriggeredSql） */
const OVERDUE_COUNT_SQL = 'SELECT COUNT(*)::int AS n'
  + ' FROM workflow_node_run nr JOIN workflow_instance i ON i.id = nr.instance_id'
  + ' WHERE ' + WINDOW_FILTER + " AND nr.node_type = 'human_decision' AND " + decisionTimeoutTriggeredSql();

/** 节点停留分位：finished_at − started_at（秒），percentile_cont 线性插值，按节点类型分组 */
const NODE_DWELL_SQL = 'SELECT nr.node_type, COUNT(*)::int AS n,'
  + ' percentile_cont(0.5) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (nr.finished_at - nr.started_at))) AS p50,'
  + ' percentile_cont(0.95) WITHIN GROUP (ORDER BY EXTRACT(EPOCH FROM (nr.finished_at - nr.started_at))) AS p95'
  + ' FROM workflow_node_run nr JOIN workflow_instance i ON i.id = nr.instance_id'
  + ' WHERE ' + WINDOW_FILTER + ' AND nr.started_at IS NOT NULL AND nr.finished_at IS NOT NULL'
  + ' GROUP BY nr.node_type ORDER BY nr.node_type';

interface InstanceAggRow {
  total: number; completed: number; failed: number; aborted: number;
  completed_with_human: number; retried: number; window_since: string;
}
interface DecisionAggRow { auto_n: number; human_n: number; timeout_n: number; wait_n: number; avg_wait_seconds: number | null }
interface NodeDwellRow { node_type: string; n: number; p50: number | null; p95: number | null }

/** 项目流程指标（viewer 门禁在路由；days 合法性由路由 zod 保证：1–90，缺省 30） */
export async function getWorkflowMetrics(projectId: number, days: number): Promise<WorkflowMetricsResult> {
  const params = [projectId, days];
  const inst = (await queryOne<InstanceAggRow>(INSTANCE_AGG_SQL, params))!;
  const dec = (await queryOne<DecisionAggRow>(DECISION_AGG_SQL, params))!;
  const overdue = await queryOne<{ n: number }>(OVERDUE_COUNT_SQL, params);
  const dwell = await query<NodeDwellRow>(NODE_DWELL_SQL, params);
  const completed = Number(inst.completed);
  const failed = Number(inst.failed);
  const aborted = Number(inst.aborted);
  const autoN = Number(dec.auto_n);
  const humanN = Number(dec.human_n);
  const timeoutN = Number(dec.timeout_n);
  const decisionTotal = autoN + humanN + timeoutN;
  return {
    window: { days, since: new Date(inst.window_since).toISOString() },
    metrics: {
      humanInterventionRate: ratio(Number(inst.completed_with_human), completed),
      autoRoutingShare: ratio(autoN, autoN + humanN),
      unattendedDecisionRate: ratio(timeoutN, decisionTotal),
      avgDecisionWaitSeconds: Number(dec.wait_n) > 0 ? round1(dec.avg_wait_seconds) : null,
      decisionOverdueCount: Number(overdue?.n ?? 0),
      successRate: ratio(completed, completed + failed + aborted),
      retryRate: ratio(Number(inst.retried), Number(inst.total)),
      nodeDwell: dwell.map(d => ({
        nodeType: d.node_type, p50Seconds: round1(d.p50), p95Seconds: round1(d.p95), n: Number(d.n),
      })),
    },
    samples: {
      humanIntervention: { completed, withHuman: Number(inst.completed_with_human) },
      autoRouting: { auto: autoN, human: humanN },
      unattendedDecision: { timeout: timeoutN, total: decisionTotal },
      avgDecisionWait: { human: Number(dec.wait_n) },
      success: { completed, failed, aborted },
      retry: { instances: Number(inst.total), retried: Number(inst.retried) },
    },
  };
}