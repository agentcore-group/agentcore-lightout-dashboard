// REQ-2026-1741 C 组 · 决策升级链（唯一契约：docs/design/2026-12-25-workflow-mvp-improvements.md §4.1/§4.2/§5.1）。
//
// 三级升级链（§4.1）：waiting_human ─T1 remindAfterHours→ reminded ─T2 escalateAfterHours→ escalated ─T3 timeoutHours→ onTimeout 策略。
//   T1/T2 由本服务承载：对账循环内检查（30s 周期，引擎 human_decision 对账分支最小钩子挂入，复用 A6 对账触达，无新定时器）；
//   守卫 UPDATE + reminded_at/escalated_at 一次性语义（并发/重复对账/重启不重复发事件）；
//   T3 沿用引擎既有 checkDecisionTimeout（notify/default_option/abort 策略与 decisionOverdue 旗标不变）。
//   产线 pausing/paused 期间不触发 T1–T3（时钟不冻结，恢复后按实际等待时长判定）；
//   决策成功即结束升级态（守卫含 status='waiting_human'），与超期策略/人工决策的竞态由节点守卫裁决先到先得。
//
// stage 派生单一出口（§4.2/§5.1）：stage（waiting/reminded/escalated/overdue）是派生值，
//   收件箱列表、徽标计数与指标统一从 decisionStageSql / deriveDecisionStage 推导，不各写一套。
//   overdue 与既有 decisionOverdue 旗标同口径（context.nodes[nodeId].timeoutNotified 边沿标记，§6.6 notify 超期展示口径）。
// 事件（§6 additive）：workflow_decision_reminded / workflow_decision_escalated 写入既有 requirement_event 时间线；
//   全部站内（Q10 决议不变），payload 不含任何凭证。

import { exec, queryOne } from '../db/pool';
import { addRequirementEvent } from './requirement-service';
import { getProjectPauseState } from './project-pause-service';
import {
  DEFAULT_ESCALATE_AFTER_HOURS, DEFAULT_REMIND_AFTER_HOURS, type WorkflowGraph,
} from './workflow-definition-service';

/* ---------------- stage 派生单一出口 ---------------- */

export type DecisionStage = 'waiting' | 'reminded' | 'escalated' | 'overdue';

/** 阶段严重度（收件箱排序：严重度降序 + 等待时长降序） */
export const DECISION_STAGE_SEVERITY: Record<DecisionStage, number> = {
  waiting: 0, reminded: 1, escalated: 2, overdue: 3,
};

/** stage 派生纯函数（服务函数出口；与 decisionStageSql 逐条同口径，单测断言两者一致）。
 *  优先级：overdue（超期 notify 已触发）> escalated（T2 已升级）> reminded（T1 已提醒）> waiting。 */
export function deriveDecisionStage(input: {
  remindedAt?: string | Date | null;
  escalatedAt?: string | Date | null;
  timeoutNotified?: boolean;
}): DecisionStage {
  if (input.timeoutNotified === true) return 'overdue';
  if (input.escalatedAt != null) return 'escalated';
  if (input.remindedAt != null) return 'reminded';
  return 'waiting';
}

/** stage 派生 SQL 片段（收件箱列表/徽标计数/指标统一引用；nr=workflow_node_run 别名、i=workflow_instance 别名）。
 *  timeoutNotified 取实例 context 边沿标记（与引擎 decisionOverdue DTO 旗标同源）；JSON 缺失 → NULL IS TRUE 为 false。 */
export function decisionStageSql(nr = 'nr', i = 'i'): string {
  return `CASE WHEN (${i}.context->'nodes'->${nr}.node_id->>'timeoutNotified')::boolean IS TRUE THEN 'overdue'`
    + ` WHEN ${nr}.escalated_at IS NOT NULL THEN 'escalated'`
    + ` WHEN ${nr}.reminded_at IS NOT NULL THEN 'reminded'`
    + ` ELSE 'waiting' END`;
}

/** 严重度 SQL 表达式（由 DECISION_STAGE_SEVERITY 生成，与 stage 片段同一出口，不另写一套） */
export function decisionStageSeveritySql(nr = 'nr', i = 'i'): string {
  const branches = (Object.keys(DECISION_STAGE_SEVERITY) as DecisionStage[])
    .sort((a, b) => DECISION_STAGE_SEVERITY[b] - DECISION_STAGE_SEVERITY[a])
    .map(s => `WHEN '${s}' THEN ${DECISION_STAGE_SEVERITY[s]}`).join(' ');
  return `CASE (${decisionStageSql(nr, i)}) ${branches} ELSE 0 END`;
}

/* ---------------- T3 超期触达口径（指标「决策超期数」复用） ---------------- */

/** 超期 abort 策略的节点失败文案（引擎 checkDecisionTimeout abort 分支与本服务指标口径共用同一常量） */
export const DECISION_TIMEOUT_ABORT_ERROR = '决策超期，按策略中止';

/** 「触发过超期策略」判定 SQL（§5.1 决策超期数）：三类策略全覆盖——
 *  default_option：decision.kind='timeout'；notify：stage='overdue'（timeoutNotified 边沿标记，stage 单一出口）；
 *  abort：节点 failed 且 error 为超期中止常量。 */
export function decisionTimeoutTriggeredSql(nr = 'nr', i = 'i'): string {
  return `(${nr}.decision->>'kind' = 'timeout'`
    + ` OR (${decisionStageSql(nr, i)}) = 'overdue'`
    + ` OR (${nr}.status = 'failed' AND ${nr}.error = '${DECISION_TIMEOUT_ABORT_ERROR}'))`;
}

/* ---------------- T1/T2 对账检查（引擎最小钩子挂入） ---------------- */

/** 引擎实例行的结构子集（避免私有行模型耦合；引擎 reconcile 分支直接传 InstanceRow 结构可赋值） */
export interface EscalationInstanceRef {
  id: number | string;
  project_id: number | string;
  requirement_id: number | string;
  queue_entry_id?: number | string | null;
  graph_snapshot: WorkflowGraph | null;
}
export interface EscalationNodeRunRef { id: number | string; node_id: string }

/** 到期判定：与引擎超期检查同一 SQL 形状（DB 时钟权威；started_at 为节点进入等待时刻） */
async function decisionHoursDue(runId: number, hours: number): Promise<boolean> {
  const row = await queryOne<{ expired: boolean }>(
    'SELECT (started_at IS NOT NULL AND started_at <= NOW() - make_interval(hours => $2)) AS expired FROM workflow_node_run WHERE id = $1',
    [runId, hours]);
  return row?.expired === true;
}

/** T1 提醒 / T2 升级检查（human_decision 对账分支调用，先于 T3 超期检查）。
 *  一次性语义：守卫 UPDATE（status='waiting_human' AND reminded_at/escalated_at IS NULL）恰一方胜出，
 *  胜出者写时间线事件；并发对账/重复对账/重启后重读均不重复。决策已成功（节点离开 waiting_human）→ 守卫 0 行，升级态即结束。
 *  pausing/paused 期间整体跳过（T3 暂停闸门在引擎 checkDecisionTimeout 内同口径承载）。 */
export async function checkDecisionRemindEscalate(inst: EscalationInstanceRef, run: EscalationNodeRunRef): Promise<void> {
  const node = inst.graph_snapshot?.nodes?.[run.node_id];
  if (!node || node.type !== 'human_decision') return;
  if ((await getProjectPauseState(Number(inst.project_id))) !== 'running') return;
  const remindHours = node.remindAfterHours ?? DEFAULT_REMIND_AFTER_HOURS;
  const escalateHours = node.escalateAfterHours ?? DEFAULT_ESCALATE_AFTER_HOURS;
  const instanceId = Number(inst.id);
  const queueEntryId = inst.queue_entry_id != null ? Number(inst.queue_entry_id) : null;
  // T1 提醒（缺省 24h）：时间线事件 workflow_decision_reminded（一次）+ 收件箱 stage='reminded'（徽标「已提醒」）
  if (await decisionHoursDue(Number(run.id), remindHours)) {
    const won = await exec(
      "UPDATE workflow_node_run SET reminded_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'waiting_human' AND reminded_at IS NULL",
      [Number(run.id)]);
    if (won) {
      await addRequirementEvent(Number(inst.requirement_id), 'workflow_decision_reminded', null,
        `人工决策等待已达 ${remindHours} 小时：「${node.title}」已提醒，请尽快处理`, {
          instanceId, nodeId: run.node_id, nodeName: node.name, title: node.title,
          stage: 'reminded', remindAfterHours: remindHours, queueEntryId,
        });
    }
  }
  // T2 升级（缺省 48h）：时间线事件 workflow_decision_escalated（一次）+ 收件箱 stage='escalated'（徽标「已升级」）
  if (await decisionHoursDue(Number(run.id), escalateHours)) {
    const won = await exec(
      "UPDATE workflow_node_run SET escalated_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'waiting_human' AND escalated_at IS NULL",
      [Number(run.id)]);
    if (won) {
      await addRequirementEvent(Number(inst.requirement_id), 'workflow_decision_escalated', null,
        `人工决策等待已达 ${escalateHours} 小时：「${node.title}」已升级，请负责人优先处理`, {
          instanceId, nodeId: run.node_id, nodeName: node.name, title: node.title,
          stage: 'escalated', escalateAfterHours: escalateHours, queueEntryId,
        });
    }
  }
}