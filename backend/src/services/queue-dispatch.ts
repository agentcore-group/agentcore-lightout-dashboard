// M4 抢占与派发（claimHead 唯一 sent 写入点、dispatchEntry、立即派发、重构独占派发、依赖就绪批量派发）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { exec, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { addRequirementEvent } from './requirement-service';
import { sendRequirementToTeam } from './requirement-team-service';
import { loadDependencyStates, releaseUnsatisfiedDependencies } from './requirement-dependency-service';
// REQ-2026-1596（设计 §1.1）：调度判定共享纯函数——isReadyForDispatch 逐字搬移 + computeSlots 等价算术，
// 自动派发与队列并发诊断共用同一判定（单一事实源），调度行为零变化
// REQ-2026-1653（D8）：additive countOccupied——占用计数单一事实源（零等待行时 ≡ sent 计数，行为逐字等价）
import { blockingDeps, computeSlots, countOccupied, isReadyForDispatch } from './queue-dispatch-rules';
// REQ-2026-1653（D7）：项目级容量咨询锁 + 活跃等待行只读——与租约等待预留共用，跨实例串行化名额决策
import { loadActiveWaits, withQueueCapacityLock } from './lease-wait-service';
// REQ-2026-1555：产线暂停态闸门与收敛（设计 §3.2/§3.3）——单向依赖 project-pause-service，无循环
import { getPauseInfo, getProjectPauseState } from './project-pause-service';
import { convergeRoundDispatchFailed } from './requirement-round-service';
import { SELECT_QUEUE, loadActiveQueueRows, type QueueRow, type AdvanceResult } from './queue-store';
import { getQueueMaxParallel } from './queue-settings';
// REQ-2026-1733（设计 §3/§6.8）：流程条目派发/对账走真实引擎（函数级运行期引用，CJS 循环安全同拆分先例）；
// loadWorkflowWaitingEntryIds 为活跃 waiting_human 查询单一出口（countOccupied 第三参同源传参）
import { dispatchWorkflowEntry, loadWorkflowWaitingEntryIds } from './workflow-engine';
import type { WorkflowGraph } from './workflow-definition-service';
// REQ-2026-1764（设计 D4）：派发链操作者透传——dispatched_now/agent_team_task_created 事件 payload 补 operator
import { operatorPayload, type AuditActor } from './audit-service';

/** 把队首 pending 条目原子标记为 sent（并发安全）。
 *  REQ-2026-1555（设计 §3.2 G2）：UPDATE 内嵌产线暂停原子守卫——pause:p<id> 行 state ∈ pausing|paused
 *  时抢占 0 行，闭环「读暂停态」与「暂停写入」的并发竞态。本函数是全仓 requirement_queue.status='sent'
 *  的唯一写入点：自动派发 / 人工立即派发 / 多团队派发（REQ-2026-1545，与 team_id 无关）统一受闸门约束。
 *  热点拆分豁免（设计 §5.6 坑②）：可选 exempt 精确匹配 owner planId/entryId 才放行——
 *  不另开写入点，唯一写入点不变式保持；常规派发不传 exempt，行为逐字不变。 */
async function claimHead(head: QueueRow, exempt?: { planId: number; entryId: number }): Promise<QueueRow | undefined> {
  return await queryOne<QueueRow>(
    "UPDATE requirement_queue SET status = 'sent', sent_at = NOW(), updated_at = NOW() " +
    "WHERE id = $1 AND status = 'pending' " +
    'AND (NOT EXISTS (SELECT 1 FROM app_setting s WHERE s."key" = \'pause:p\' || $2 ' +
    "AND s.value->>'state' IN ('pausing','paused')) " +
    'OR ($3::bigint IS NOT NULL AND EXISTS (SELECT 1 FROM app_setting s WHERE s."key" = \'pause:p\' || $2 ' +
    "AND s.value->>'owner' = 'refactor' AND (s.value->>'planId')::bigint = $3 AND (s.value->>'entryId')::bigint = $4))) " +
    'RETURNING id', [head.id, Number(head.project_id), exempt?.planId ?? null, exempt?.entryId ?? null])
    .then(async claimed => claimed
      ? await queryOne<QueueRow>(SELECT_QUEUE + ' WHERE q.id = $1', [claimed.id])
      : undefined);
}

/** 实际创建 AgentTeams 任务；失败置 failed（队首阻塞，等待人工处理） */
async function dispatchEntry(entry: QueueRow, origin?: AuditActor): Promise<AdvanceResult> {
  // REQ-2026-1733（设计 §3）：流程条目分支——claimHead 之后同路径抢占，派发交真实编排引擎；
  // 普通条目（workflow_definition_id NULL）下方既有链路逐字不变
  if (entry.workflow_definition_id != null) return await dispatchWorkflowBranch(entry);
  const reqRow = await queryOne<{ code: string }>('SELECT code FROM requirement WHERE id = $1', [entry.requirement_id]);
  try {
    const res = await sendRequirementToTeam(String(reqRow!.code), {
      attempt: Number(entry.attempt),
      // REQ-2026-1512：传入入队时绑定的清单（重试沿用原绑定；无资料 null 零注入）
      assetManifestId: entry.asset_manifest_id != null ? Number(entry.asset_manifest_id) : null,
      // REQ-2026-1513：传入入队时绑定的规范版本（重试沿用原绑定；无规范 null 零注入）
      designSystemVersionId: entry.design_system_version_id != null ? Number(entry.design_system_version_id) : null,
      // REQ-2026-1514：传入绑定的解析版本（先绑定后派发；重试沿用；bypassed/skipped 恒 null 零注入）
      digestVersionId: entry.parse_status === 'bypassed' ? null
        : entry.digest_version_id != null ? Number(entry.digest_version_id) : null,
      // REQ-2026-1545（设计 §2.3/§2.4）：按队列行归属创建任务；NULL（旧数据）回落首团队
      teamId: entry.team_id,
      // REQ-2026-1558（设计 §3.2 C2）：绑定实例精确解析（跨实例同 team_id 不串单）；NULL（旧数据）现状逐字
      acInstance: entry.ac_instance,
      // 项目上下文包 P1（设计 §2.3）：队列条目 id——注入本需求依赖边/足迹/兄弟重合预警
      entryId: Number(entry.id),
      // REQ-2026-1764（设计 D4.6）：派发操作者沿推进链透传（缺省不传键，team-service 内归一 system auto-advance）
      ...(origin ? { operator: origin } : {}),
    });
    await exec(
      'UPDATE requirement_queue SET team_task_id = $1, team_name = $2, updated_at = NOW() WHERE id = $3',
      [res.taskId, res.teamName, entry.id]);
    return { action: 'dispatched', entryId: entry.id, requirementId: entry.requirement_id, taskId: res.taskId };
  } catch (e) {
    const msg = (e as Error).message || '未知错误';
    await exec(
      "UPDATE requirement_queue SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2",
      [msg.slice(0, 500), entry.id]);
    await addRequirementEvent(entry.requirement_id, 'agent_team_task_failed', null,
      `发送给 Agent 团队失败：${msg}`, { queueEntryId: entry.id });
    // REQ-2026-1569：派发失败（任务未创建）→ multi 轮次 G4 收敛 failed + round_failed 事件（single 零写点）；
    // 重试复用当前轮（G1 attempt+1，不增轮号）
    await convergeRoundDispatchFailed(Number(entry.requirement_id)).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
  }
}

/** REQ-2026-1733（设计 §4.4）：流程条目入队展示快照绑定——取首个 agent 节点的团队落
 *  team_id/team_name/ac_instance/workspace_id/region（现有队列/详情 UI 免费显示）；
 *  节点执行时按节点自身 teamId/agentId 重新解析环境（Q6 已决 A，快照仅展示语义）。
 *  best-effort：定义/团队缺失不阻塞派发（引擎对首节点目标另有硬校验 422）。 */
async function bindWorkflowDisplayTeam(entry: QueueRow): Promise<void> {
  try {
    const def = await queryOne<{ graph: WorkflowGraph }>(
      'SELECT graph FROM workflow_definition WHERE id = $1', [Number(entry.workflow_definition_id)]);
    const graph = def?.graph;
    if (!graph?.nodes || !graph.start) return;
    // BFS 自 start 找首个 agent 节点（决策节点按选项序展开；end 无出边）
    const seen = new Set<string>();
    const pending = [graph.start];
    let firstAgent: { type: string; teamId?: string; agentId?: string } | null = null;
    while (pending.length) {
      const id = pending.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const n = graph.nodes[id];
      if (!n) continue;
      if (n.type === 'agent_team' || n.type === 'agent_solo') { firstAgent = n; break; }
      if (n.type === 'human_decision') pending.push(...n.options.map(o => o.next));
      // end 无出边（自然终止）；图校验保证其余节点必有出边
    }
    if (!firstAgent) return;
    const teamRow = firstAgent.type === 'agent_team'
      ? await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
        'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
        [Number(entry.project_id), firstAgent.teamId])
      : await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
        'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id LIMIT 1',
        [Number(entry.project_id), JSON.stringify({ agents: [{ agentId: firstAgent.agentId }] })]);
    if (!teamRow) return;
    await exec(
      'UPDATE requirement_queue SET team_id = $1, team_name = $2, ac_instance = $3, workspace_id = $4, region = $5, updated_at = NOW() WHERE id = $6',
      [teamRow.team_id, teamRow.team_name, teamRow.instance, teamRow.workspace_id, teamRow.region, Number(entry.id)]);
  } catch {
    // 展示绑定失败不阻塞派发（引擎硬校验仍是权威）
  }
}

/** REQ-2026-1733（设计 §3/§6.5）：流程条目派发——展示快照绑定 + 真实引擎 dispatchWorkflowEntry
 *  （创建实例/graph_snapshot/首节点执行/failed 续跑/活跃幂等全在引擎）；
 *  引擎抛错（定义停用/首节点目标未导入等）走既有 failed 收敛语义（置 failed + error + 时间线事件）。 */
async function dispatchWorkflowBranch(entry: QueueRow): Promise<AdvanceResult> {
  try {
    await bindWorkflowDisplayTeam(entry);
    return await dispatchWorkflowEntry(entry);
  } catch (e) {
    const msg = (e as Error).message || '未知错误';
    await exec(
      "UPDATE requirement_queue SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2",
      [msg.slice(0, 500), entry.id]);
    await addRequirementEvent(entry.requirement_id, 'workflow_failed', null,
      `流程派发失败：${msg}`, { queueEntryId: Number(entry.id), reason: msg });
    // 轮次收敛挂点与普通派发失败同口径（流程需求 single 无轮次行，零写点）
    await convergeRoundDispatchFailed(Number(entry.requirement_id)).catch(() => undefined);
    return { action: 'failed', entryId: entry.id, requirementId: entry.requirement_id, error: msg };
  }
}

/** 热点拆分独占派发（设计 §5.6）：唯一豁免路径——claimHead 精确匹配 owner planId/entryId，
 *  不检查依赖态（拆分条目跳过分析）；仅由独占对账调用，drain 检查由调用方负责 */
export async function dispatchRefactorEntry(projectId: number, entryId: number, planId: number): Promise<AdvanceResult> {
  const row = await queryOne<QueueRow>(SELECT_QUEUE + ' WHERE q.id = $1 AND q.project_id = $2', [entryId, projectId]);
  if (!row) throw new AdapterError('队列条目不存在');
  if (row.status !== 'pending') return { action: 'idle', entryId };
  const claimed = await claimHead(row, { planId, entryId });
  if (!claimed) return { action: 'idle', entryId };
  // REQ-2026-1764：重构独占派发 = 系统来源（独占对账驱动，无会话用户）
  return await dispatchEntry(claimed, { kind: 'system', reason: 'refactor-plan' });
}

/** 立即派发（REQ-2026-1015）：并行执行的人工出口——pending 条目按 id 直接发送团队 TL，
 *  越过排队顺序与尚未满足的依赖（这些依赖标记为已解除），原位标 sent 与在途任务真并行；
 *  position 与其它条目完全不动，不触发队列推进链。
 *  非 pending / 并发已被抢占 → AdapterError（422）；抢占成功后复用 dispatchEntry 同一派发路径。 */
export async function dispatchQueueEntryNow(projectId: number, entryId: number, operator?: AuditActor): Promise<AdvanceResult> {
  const row = await queryOne<QueueRow>(
    SELECT_QUEUE + ' WHERE q.id = $1 AND q.project_id = $2', [entryId, projectId]);
  if (!row) throw new AdapterError('队列条目不存在');
  if (row.status !== 'pending') {
    throw new AdapterError(row.status === 'sent' ? '该条目已发送，不能重复派发'
      : row.status === 'completed' ? '该条目已完成，无需派发'
      : row.status === 'cancelled' ? '该条目已取消，请重新「发送需求队列」入队'
      : '失败条目请使用重试');
  }
  // REQ-2026-1514：解析中/全部失败不得立即派发（等待解析完成或人工出口，D6 绝不静默跳过资料）
  if (row.parse_status === 'parsing') throw new AdapterError('设计摘要解析中，请等待解析完成后再派发');
  if (row.parse_status === 'failed') throw new AdapterError('设计摘要解析失败：请先「重新解析」或明确「按原始资料继续」');
  // REQ-2026-1555（设计 §3.2 G3）：产线暂停态前置显式校验——pausing/paused 不能立即派发（422 中文，
  // TL 口径前缀逐字冻结）；claimHead 原子守卫仍是最终防线（校验与抢占之间并发暂停时守卫兜底 0 行）
  if ((await getProjectPauseState(projectId)) !== 'running') {
    throw new AdapterError('产线暂停中不能立即派发：请先在产线列表或详情页点「启动」恢复产线');
  }
  // 原子抢占（复用 claimHead：UPDATE ... WHERE id AND status='pending'，与队首身份无关）；
  // 抢占失败 = 并发窗口内已被自动派发或另一次立即派发处理 → 422 重入提示
  const claimed = await claimHead(row);
  if (!claimed) throw new AdapterError('该条目已被处理（可能刚被自动派发），请刷新队列');
  const bypassed = await releaseUnsatisfiedDependencies(entryId, '人工立即派发，越过该依赖');
  // 与自动派发同路径：sendRequirementToTeam（attempt 取条目当前值）+ 回写 team_task_id/team_name；
  // 失败走既有 failed 路径（置 failed + error + agent_team_task_failed 事件）
  const result = await dispatchEntry(claimed, operator);
  if (result.action === 'dispatched') {
    await addRequirementEvent(result.requirementId!, 'dispatched_now', null,
      `已立即派发：跳过排队顺序直发团队 TL，与在途任务并行执行（taskId=${result.taskId}）`
        + (bypassed ? `；已越过 ${bypassed} 个未满足的依赖` : ''),
      // REQ-2026-1764（设计 D4.4）：payload additive 补 operator（人工立即派发 = 用户；缺省 system）
      { taskId: result.taskId, queueEntryId: entryId, projectId, bypassedDependencies: bypassed,
        operator: operatorPayload(operator ?? { kind: 'system', reason: 'dispatch-now' }) }).catch(() => undefined);
  }
  return result;
}

/** 依赖就绪派发：在并行额度内，按排队顺序发送所有「可自动派发」的 pending 条目
 *  （rows 仅含未完成条目，completed/cancelled 视同历史排除，REQ-2026-1468；下标即排在它前面的未完成条目数。
 *  REQ-2026-1569 D4 精化：round_done 同视历史排除——待确认条目不占串行兜底前序计数；
 *  slots 口径（只数 sent）逐字不变，round_done 非 sent 天然不占额度；single 永不产生 round_done，结果集恒等） */
export async function dispatchReadyEntries(projectId: number, origin?: AuditActor): Promise<AdvanceResult> {
  // REQ-2026-1653（D7，设计 §4.5/§7）：整个派发决策经项目级容量咨询锁 queue-capacity:p<id> 包裹——
  // 与租约等待 sweep 预留段共用同一把锁，跨实例串行化一切名额决策（锁内新鲜读+决策，不超发）；
  // 锁为编排层，判定规则仍在 queue-dispatch-rules；claimHead 函数体与暂停守卫逐字不动；
  // 人工「立即派发」保留既有越过名额语义（不受本锁约束，与现状一致）
  return await withQueueCapacityLock(projectId, async () => {
    // REQ-2026-1555（设计 §3.2 G1）：产线暂停态头部早退——pausing/paused 整轮不派发新条目；
    // advanceOnce 的队首 monitorHead 监控在其之前独立执行，在途 sent 收敛/自动复盘不受影响
    if ((await getProjectPauseState(projectId)) !== 'running') return { action: 'idle' };
    // 热点拆分（设计 §5.6）：owner 条目只走独占对账豁免派发，常规派发链显式跳过（双保险）
    const pauseInfo = await getPauseInfo(projectId);
    const rows = await loadActiveQueueRows(projectId);
    // REQ-2026-1653（D8）：占用口径改 countOccupied 单一事实源（纯租约等待 waiting/manual 不占研发并发，
    // notified 预留中与无等待行的 sent 照常占用）；零等待行时 ≡ sent 计数，调度行为与现状逐字等价
    // REQ-2026-1733（Q2 已决 B，§6.8）：additive 第三参——流程 waiting_human sent 条目不占额度，
    // 与队列并发诊断同源传参 loadWorkflowWaitingEntryIds（单一出口，严禁两处各算一套）；
    // 零流程等待行时 ≡ 现状（回归基线）；串行兜底口径不变（waiting_human 仍计入 precedingUnfinished）
    let slots = computeSlots(await getQueueMaxParallel(projectId),
      countOccupied(rows.filter(r => r.status === 'sent'), await loadActiveWaits(projectId), await loadWorkflowWaitingEntryIds(projectId)));
    if (slots <= 0) return { action: 'idle' };
    const depStates = await loadDependencyStates(projectId);
    let last: AdvanceResult = { action: 'idle' };
    for (const [index, row] of rows.entries()) {
      if (row.status !== 'pending' || slots <= 0) continue;
      if (pauseInfo.owner === 'refactor' && pauseInfo.entryId === Number(row.id)) continue;
      // REQ-2026-1614（D9）：只按「强边集」判定派发——blockingDeps 过滤弱关联（缺字段/legacy 视为阻塞，
      // 存量数据输入集与现状完全相同）；isReadyForDispatch 本体逐字不动，仍为调度判定单一事实源
      if (!isReadyForDispatch(row, index, blockingDeps(depStates.get(Number(row.id)) ?? []))) continue;
      const claimed = await claimHead(row);
      if (!claimed) continue;
      const result = await dispatchEntry(claimed, origin);
      if (result.action !== 'dispatched') continue;
      slots--;
      last = result;
    }
    return last;
  });
}
