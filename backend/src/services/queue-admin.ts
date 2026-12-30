// M9 队列条目管理操作（调序、退出、失败重试、取消任务）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { queryOne, withTx } from '../db/pool';
import { AdapterError, IdempotencyConflictError } from '../domain/ports';
import { addRequirementEvent, finishExecution } from './requirement-service';
import { resolveBoundTaskContext } from './agent-team-service';
import { cancelTeamTask, getTeamTask } from '../adapters/agentteams-task';
import { analyzeQueueEntry, releaseDependenciesOnCancelledTarget } from './requirement-dependency-service';
import { convergeRoundFailed, convergeRoundUnboundCancelled } from './requirement-round-service';
import { queryEntry, SELECT_QUEUE, type QueueRow, type QueueEntryDto, type AdvanceResult } from './queue-store';
import { convergeCancelled } from './queue-monitor';
import { advanceProject } from './queue-advance';
// REQ-2026-1764（设计 D4.5）：重试操作者透传 + queue_retried 时间线事件（additive）
import { operatorPayload, type AuditActor } from './audit-service';

/** 调整 pending 条目顺序（toPosition = 在 pending 子序列中的新索引，0 起）；
 *  已提交（sent/completed/failed/cancelled）条目是锚点，位置固定，不允许被越过或调整。 */
export async function reorderQueueEntry(projectId: number, entryId: number, toPosition: number): Promise<void> {
  await withTx(async tx => {
    const rows = await tx.query<{ id: number; status: string }>(
      'SELECT id, status FROM requirement_queue WHERE project_id = $1 ORDER BY position FOR UPDATE', [projectId]);
    const target = rows.find(r => Number(r.id) === entryId);
    if (!target) throw new AdapterError('队列条目不存在');
    if (target.status !== 'pending') throw new AdapterError('已发送或已完成的队列条目不允许调整顺序');
    const anchors = rows.filter(r => r.status !== 'pending');
    const pendings = rows.filter(r => r.status === 'pending');
    const from = pendings.findIndex(r => Number(r.id) === entryId);
    const clamped = Math.max(0, Math.min(Number(toPosition), pendings.length - 1));
    const moved = pendings.splice(from, 1)[0];
    pendings.splice(clamped, 0, moved);
    const seq = [...anchors, ...pendings];
    for (let i = 0; i < seq.length; i++) {
      await tx.exec('UPDATE requirement_queue SET position = $1, updated_at = NOW() WHERE id = $2', [i, seq[i].id]);
    }
  });
}

/** 退出队列（REQ-2026-1500 文案口径，DELETE 语义不变）：pending/failed/completed/cancelled 可退出
 *  （cancelled 为历史行，REQ-2026-1468）；sent 执行中禁止退出（限制本身不变，文案补充取消出口提示）。
 *  REQ-2026-1569：round_done 显式拒绝（E-RND-24，保护确认路径的条目收敛前提）；
 *  pending 条目退出（既有允许）multi 联动 G6 收敛未派发轮次（防孤儿活跃轮次）。 */
export async function removeQueueEntry(projectId: number, entryId: number, opts?: { allowRefactor?: boolean }): Promise<void> {
  // 热点拆分（设计 §5.6 坑⑤）：重构条目退出只走「中止拆分」出口（abort 内部 allowRefactor）
  if (!opts?.allowRefactor) {
    const linked = await queryOne<{ id: number }>('SELECT id FROM refactor_plan WHERE queue_entry_id = $1 LIMIT 1', [entryId]);
    if (linked) throw new AdapterError('重构任务条目不能直接退出队列：请使用「并行度瓶颈分析」面板的「中止拆分」（自动恢复产线）');
  }
  // REQ-2026-1741 A2b（设计 §2.2）：pending 条目退出 → queued 实例联动 aborted（tx 内守卫收敛，tx 外留痕/释放）
  const sideEffect: { abortedQueued?: { id: number; requirementId: number } } = {};
  const removed = await withTx(async tx => {
    const row = await tx.queryOne<{ id: number; status: string; requirement_id: number }>(
      'SELECT id, status, requirement_id FROM requirement_queue WHERE id = $1 AND project_id = $2 FOR UPDATE',
      [entryId, projectId]);
    if (!row) throw new AdapterError('队列条目不存在');
    if (row.status === 'sent') throw new AdapterError('执行中的条目不能退出队列（请等待完成或失败，或先取消任务）');
    // REQ-2026-1569（E-RND-24）：多轮待确认条目不能退出队列（确认完成/续轮均依赖该条目存在）
    if (row.status === 'round_done') throw new AdapterError('多轮待确认条目不能退出队列，请确认完成或继续下一轮');
    // REQ-2026-1733 DEF-1733-01（additive）：流程条目退出队列——workflow_instance.queue_entry_id 外键默认 NO ACTION，
    // 终态流程条目直接 DELETE 撞外键落 500。服务层数据级落地等价 ON DELETE SET NULL（避免动 be-core init.sql 冻结结构）：
    // 活跃实例（running/waiting_human）→ 422 引导先中止流程；终态实例（completed/failed/aborted）→ 审计行保留、
    // queue_entry_id 置空后再按既有路径删除条目。普通条目无实例行 → 跳过，既有路径逐字不变。
    // REQ-2026-1741 A2b：queued 实例（入队未派发）→ 联动 aborted（取消联动含 queued），再置空外键删除条目。
    const wfInst = await tx.queryOne<{ id: number; status: string }>(
      'SELECT id, status FROM workflow_instance WHERE queue_entry_id = $1 LIMIT 1', [entryId]);
    if (wfInst) {
      if (wfInst.status === 'running' || wfInst.status === 'waiting_human') {
        throw new AdapterError('流程执行中，请先中止流程再退出队列');
      }
      if (wfInst.status === 'queued') {
        const won = await tx.exec(
          "UPDATE workflow_instance SET status = 'aborted', error = $1, finished_at = NOW(), updated_at = NOW() WHERE id = $2 AND status = 'queued'",
          ['退出队列，流程实例联动中止', Number(wfInst.id)]);
        if (won) sideEffect.abortedQueued = { id: Number(wfInst.id), requirementId: Number(row.requirement_id) };
      }
      await tx.exec('UPDATE workflow_instance SET queue_entry_id = NULL, updated_at = NOW() WHERE queue_entry_id = $1', [entryId]);
    }
    await tx.exec('DELETE FROM requirement_queue WHERE id = $1', [entryId]);
    const left = await tx.query<{ id: number }>(
      'SELECT id FROM requirement_queue WHERE project_id = $1 ORDER BY position', [projectId]);
    for (let i = 0; i < left.length; i++) {
      await tx.exec('UPDATE requirement_queue SET position = $1, updated_at = NOW() WHERE id = $2', [i, left[i].id]);
    }
    return row;
  });
  // REQ-2026-1741 A2b：queued 实例中止留痕 + 取消即解除等待（best-effort，tx 外；条目已删除、实例外键已置空）
  if (sideEffect.abortedQueued) {
    const aq = sideEffect.abortedQueued;
    await addRequirementEvent(aq.requirementId, 'workflow_aborted', null,
      `流程实例 #${aq.id} 已中止：退出队列，流程实例联动中止`,
      { instanceId: aq.id, reason: '退出队列，流程实例联动中止', by: 'system', byName: '系统', queueEntryId: entryId, source: 'queue-removed' }).catch(() => undefined);
    await releaseDependenciesOnCancelledTarget(projectId, aq.requirementId).catch(() => undefined);
  }
  // REQ-2026-1569：pending 条目退出 → multi 联动 G6 收敛最新未绑定 pending 轮 cancelled + round_cancelled 事件
  //（G6 守卫自身限定最新 pending 且 task_id IS NULL；single 只读 SELECT 后返回，零联动）
  if (removed.status === 'pending') {
    await convergeRoundUnboundCancelled(Number(removed.requirement_id)).catch(() => undefined);
  }
  // 阻塞条目退出队列后，自动推进新的队首
  await advanceProject(projectId).catch(() => undefined);
}

/** 失败重试：重置为 pending（attempt+1、清空上次任务），随后自动推进。
 *  REQ-2026-1545（设计 §2.3）：团队归属（team_id/team_name）沿用原值不清空——重试仍发原团队；
 *  无 team_id 旧数据重试派发时回落首团队（§2.8），与升级前行为一致 */
export async function retryQueueEntry(projectId: number, entryId: number, operator?: AuditActor): Promise<AdvanceResult> {
  // 热点拆分（设计 §5.6 坑⑤）：重构条目不得经普通重试复活为非独占并行任务
  const linked = await queryOne<{ id: number }>('SELECT id FROM refactor_plan WHERE queue_entry_id = $1 LIMIT 1', [entryId]);
  if (linked) throw new AdapterError('重构任务条目不能直接重试：请从「并行度瓶颈分析」面板重新发起拆分（冷却期满后）');
  await withTx(async tx => {
    const row = await tx.queryOne<{ id: number; status: string; requirement_id: number; team_task_id: string | null }>(
      'SELECT id, status, requirement_id, team_task_id FROM requirement_queue WHERE id = $1 AND project_id = $2 FOR UPDATE',
      [entryId, projectId]);
    if (!row) throw new AdapterError('队列条目不存在');
    if (row.status !== 'failed') throw new AdapterError('只有失败的条目可以重试');
    // REQ-2026-1508 H5：重试前防御性收敛旧 attempt 执行历史为 failed（正常已被 H4 收敛，守卫 0 行幂等跳过）；
    // 旧 attempt 历史行原样保留（只增不删），新 attempt 的历史行在重新派发时由 H1 追加
    if (row.team_task_id) {
      await finishExecution(Number(row.requirement_id), 'team', row.team_task_id, 'failed');
      // REQ-2026-1569：防御性 multi 轮次失败收敛（正常已被监控路径 G3 收敛，守卫 0 行幂等跳过；single 零写点）
      await convergeRoundFailed(Number(row.requirement_id), row.team_task_id).catch(() => undefined);
    }
    await tx.exec(
      "UPDATE requirement_queue SET status='pending', error=NULL, team_task_id=NULL, attempt=attempt+1, " +
      "sent_at=NULL, completed_at=NULL, updated_at=NOW() WHERE id=$1", [entryId]);
    await tx.exec(
      "UPDATE requirement SET team_task_id=NULL, sent_at=NULL, status=CASE WHEN status='sent' THEN 'review' ELSE status END, " +
      'updated_at=NOW() WHERE id=$1', [row.requirement_id]);
  });
  // 依赖分析未成功过的条目在重试时补做分析；已分析过的沿用原有依赖关系
  const dep = await queryOne<{ dep_status: string }>('SELECT dep_status FROM requirement_queue WHERE id = $1', [entryId]);
  if (dep && dep.dep_status !== 'done') void analyzeQueueEntry(entryId).catch(() => undefined);
  // REQ-2026-1764（设计 D4.5）：queue_retried 时间线事件（additive 新事件类型，FE 通用 message 渲染兼容）；
  // best-effort 不阻塞重试主流程
  const retried = await queryOne<{ requirement_id: number; attempt: number }>(
    'SELECT requirement_id, attempt FROM requirement_queue WHERE id = $1', [entryId]);
  if (retried) {
    const actor: AuditActor = operator ?? { kind: 'system', reason: 'retry' };
    await addRequirementEvent(Number(retried.requirement_id), 'queue_retried', null,
      actor.kind === 'user'
        ? `用户 ${actor.username} 重试了失败条目（第 ${Number(retried.attempt)} 次尝试）`
        : `系统重试了失败条目（第 ${Number(retried.attempt)} 次尝试）`,
      { queueEntryId: entryId, projectId, attempt: Number(retried.attempt), operator: operatorPayload(actor) }).catch(() => undefined);
  }
  // REQ-2026-1764（设计 D4.6）：重试触发的推进携带操作者（后续自动派发事件归属重试人）
  return await advanceProject(projectId, operator);
}

/** 取消任务（REQ-2026-1468 决策⑥）：仅 status=sent 且 team_task_id 非空的条目可取消
 *  （服务端不限 blocked——前端按钮仅 blocked 展示是展示层口径）。
 *  流程：前置校验 → 调 AgentTeams cancel（幂等键 cancel:{taskId} 在适配器内固定）→
 *  convergeCancelled 守卫收敛（0 行=并发已收敛按现状返回）→ void advanceProject 自动推进。
 *  取消前不做 getTeamTask 预检（设计精化）：上游已终态时取消调用报错 → 422 条目原状，
 *  30s monitor 按真实状态自愈收敛。所有失败路径条目保持原状，无状态污染。
 *  取消不可逆：成功后无撤销端点；重新下发 = 需求回退 review 后重新「发送需求队列」（复用行入队）。 */
export async function cancelQueueEntry(projectId: number, entryId: number, opts: {
  reason?: string;
  operator: { id: number; username: string };
}): Promise<{ entry: QueueEntryDto; taskId: string; idempotentReplay: boolean }> {
  const row = await queryOne<QueueRow>(
    SELECT_QUEUE + ' WHERE q.id = $1 AND q.project_id = $2', [entryId, projectId]);
  if (!row) throw new AdapterError('队列条目不存在');
  if (row.status !== 'sent') {
    throw new AdapterError(row.status === 'pending' ? '排队中的条目尚未发送，无需取消（可直接退出队列）'
      : row.status === 'completed' ? '该条目已完成，不能取消'
      : row.status === 'failed' ? '该条目已失败，请使用重试或退出队列'
      // REQ-2026-1569（E-RND-23）：round_done 显式文案（避免落入 else「已取消」误导；既有四态文案逐字保留）
      : row.status === 'round_done' ? '该条目本轮已完成（待确认），请在需求详情确认完成或继续下一轮'
      : '该条目已取消，无需重复操作');
  }
  const taskId = String(row.team_task_id ?? '');
  if (!taskId) throw new AdapterError('团队任务尚未创建完成，暂不能取消（请稍后重试）');

  // 上游上下文：与 monitorHead 完全同路径（homeserver + /agentteams-app + team.accessToken）；
  // REQ-2026-1545（设计 §2.5）→ REQ-2026-1558（设计 §3.2 C6）：按任务绑定解析，取消打到任务实际所在原环境；
  // 团队不可用 → W1 明确中文 422（条目原状）；legacy 未绑定旧数据回落口径逐字保留
  const bound = await resolveBoundTaskContext(projectId, Number(row.requirement_id), { taskId });
  const team = bound.team;
  const baseUrl = bound.taskApiBase;

  const reason = opts.reason?.trim() || undefined;
  let idempotentReplay = false;
  try {
    await cancelTeamTask({ baseUrl, accessToken: team.accessToken, taskId, reason });
  } catch (e) {
    if (e instanceof IdempotencyConflictError) {
      // 同键已记录不同 body = 此前一次取消已被服务端受理（如超时后改 reason 重试）：
      // 复核任务终态兜底——确已 cancelled 则视同受理继续收敛，否则原样抛错（422 条目原状）
      const recheck = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId });
      if (recheck.status !== 'cancelled') throw e;
      idempotentReplay = true;
    } else {
      throw e;
    }
  }
  const converged = await convergeCancelled(row, taskId, {
    source: 'dashboard',
    operator: opts.operator,
    reason: reason ?? '用户在黑灯产线 dashboard 取消任务',
  });
  if (!converged) idempotentReplay = true; // 守卫 0 行 = 已被并发（monitor）收敛：按现状返回不重复写事件（决策⑧）
  // 取消后队列自动推进：其它排队/并行条目不受影响，依赖就绪条目自动补位（复用既有项目串行锁）
  void advanceProject(projectId).catch(() => undefined);
  const entry = await queryEntry(entryId);
  return { entry, taskId, idempotentReplay };
}
