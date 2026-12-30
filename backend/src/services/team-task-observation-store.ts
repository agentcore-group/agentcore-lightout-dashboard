// REQ-2026-1737（多副本安全 R4 契约 1/2）：团队任务观测共享事实存储（DB 权威）。
// 设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §4/§10。
//
// 机制（仅三先例，无新中间件）：
// - 边沿去重 = 条件 UPDATE 状态翻转领取 + 同事务事件 INSERT（visual-acceptance 签名模式的原子化加强）：
//   同一边沿全局只有一个 Pod 的翻转 UPDATE 命中 1 行，事件与翻转同事务原子（崩溃不丢边沿、不重复）。
// - 本模块只做毫秒级 DB 读写，绝不持锁跨上游网络调用（withQueueCapacityLock 纪律）；
//   上游摘要拉取在调用方（queue-observation）事务外完成。
// - 进程内 Map 保留为同步读取器缓存（queue-observation 写穿透 + 周期水合），读取器消费点契约不改。
// - HD_CROSS_POD_GUARDS=off 时调用方整体旁路本模块（逐字现状）；本模块函数亦自带 off 守卫（双保险）。
//
// 幂等 DDL 见 postgres/init.sql R4 段；全部 UPDATE 显式 updated_at=NOW()；全链路 UTC；无 ON UPDATE 触发器。

import { exec, query, queryOne, withTx } from '../db/pool';
import { config } from '../config';

/** 时间线事件描述（与 requirement-service.addEvent 同形状；事务内 INSERT 用） */
export interface ObservationEventDesc {
  eventType: string;
  message: string;
  payload: Record<string, unknown>;
  status?: string | null;
}

/** 观测行快照（事务内写后回读，供调用方写穿透本地缓存） */
export interface ObservationSnapshot {
  status: string | null;
  blocked_reason: string | null;
  blocked_at: Date | string | null;
  stalled_count: number;
  stalled_at: Date | string | null;
  observed_at: Date | string | null;
  executor_agent_id: string | null;
  executor_display_name: string | null;
  executor_subtask_status: string | null;
  diagnosis: Record<string, unknown> | null;
}

/** 完整观测行（水合/批量预取用） */
export interface ObservationRow extends ObservationSnapshot {
  task_id: string;
  requirement_id: number;
  queue_entry_id: number | null;
  updated_at: Date | string;
}

const SNAPSHOT_COLS =
  'status, blocked_reason, blocked_at, stalled_count, stalled_at, observed_at, ' +
  'executor_agent_id, executor_display_name, executor_subtask_status, diagnosis';

/** 事务内事件 INSERT（requirement-service.addEvent 同款 SQL；与状态翻转同事务原子） */
async function insertEventTx(
  tx: { exec: (sql: string, params?: unknown[]) => Promise<number> },
  requirementId: number, ev: ObservationEventDesc,
): Promise<void> {
  await tx.exec(
    'INSERT INTO requirement_event (requirement_id, event_type, status, message, payload) VALUES ($1,$2,$3,$4,$5::jsonb)',
    [requirementId, ev.eventType, ev.status ?? null, ev.message, JSON.stringify(ev.payload)]);
}

/** bootstrap：确保观测行存在（首见 status=NULL=无先验观测；幂等零覆盖） */
async function ensureRowTx(
  tx: { exec: (sql: string, params?: unknown[]) => Promise<number> },
  taskId: string, requirementId: number, entryId: number | null,
): Promise<void> {
  await tx.exec(
    'INSERT INTO team_task_observation (task_id, requirement_id, queue_entry_id, updated_at) ' +
    'VALUES ($1,$2,$3,NOW()) ON CONFLICT (task_id) DO NOTHING',
    [taskId, requirementId, entryId]);
}

/**
 * 状态观测翻转领取（契约 1 核心）：blocked/resumed 边沿全局恰 1 次。
 * - newStatus='blocked'：翻转谓词 `status IS DISTINCT FROM 'blocked'` 命中 → blocked 边沿（含首见 NULL）；
 * - newStatus≠'blocked'：翻转谓词 `status='blocked'` 命中 → resumed 边沿；随后一般态迁移（无事件）；
 * - 未命中（持续态）：仅刷 observed_at，保留 blocked_reason/blocked_at（持续 blocked 纪律逐字现状）；
 * - stalled 字段：进入 blocked 清 0（现状语义），其余迁移保留（诊断通道所有）。
 * 事件与翻转同事务：崩溃于提交前两者皆无（下轮重试不丢），提交后他 Pod 翻转 0 行（不重复）。
 */
export async function observeStatus(p: {
  taskId: string; requirementId: number; entryId: number | null;
  newStatus: string; reason: string | null;
  blockedEvent?: ObservationEventDesc | null;
  resumedEvent?: ObservationEventDesc | null;
  suppressEvents?: boolean;
}): Promise<{ edge: 'blocked' | 'resumed' | null; row: ObservationSnapshot | null }> {
  if (!config.crossPodGuards) return { edge: null, row: null };
  return await withTx(async tx => {
    await ensureRowTx(tx, p.taskId, p.requirementId, p.entryId);
    let edge: 'blocked' | 'resumed' | null = null;
    if (p.newStatus === 'blocked') {
      const won = await tx.queryOne<{ task_id: string }>(
        "UPDATE team_task_observation SET status = 'blocked', blocked_reason = $2, " +
        'blocked_at = COALESCE(blocked_at, NOW()), stalled_count = 0, stalled_at = NULL, updated_at = NOW() ' +
        "WHERE task_id = $1 AND status IS DISTINCT FROM 'blocked' RETURNING task_id",
        [p.taskId, p.reason]);
      if (won) {
        edge = 'blocked';
        if (p.blockedEvent && !p.suppressEvents) await insertEventTx(tx, p.requirementId, p.blockedEvent);
      }
    } else {
      const won = await tx.queryOne<{ task_id: string }>(
        'UPDATE team_task_observation SET status = $2, blocked_reason = NULL, blocked_at = NULL, updated_at = NOW() ' +
        "WHERE task_id = $1 AND status = 'blocked' RETURNING task_id",
        [p.taskId, p.newStatus]);
      if (won) {
        edge = 'resumed';
        if (p.resumedEvent && !p.suppressEvents) await insertEventTx(tx, p.requirementId, p.resumedEvent);
      } else {
        // 一般态迁移（非 blocked → 非 blocked 且状态变化）：无事件；stalled 字段保留（诊断通道所有）
        await tx.exec(
          'UPDATE team_task_observation SET status = $2, blocked_reason = NULL, blocked_at = NULL, updated_at = NOW() ' +
          'WHERE task_id = $1 AND status IS DISTINCT FROM $2',
          [p.taskId, p.newStatus]);
      }
    }
    // 持续态/迁移态统一刷观测时间（持续 blocked 不覆盖原因摘要与进入时间——上方未命中分支零触碰）
    await tx.exec(
      'UPDATE team_task_observation SET observed_at = NOW(), updated_at = NOW() WHERE task_id = $1',
      [p.taskId]);
    const row = await tx.queryOne<ObservationSnapshot>(
      `SELECT ${SNAPSHOT_COLS} FROM team_task_observation WHERE task_id = $1`, [p.taskId]);
    return { edge, row: row ?? null };
  });
}

/**
 * 卡死边沿翻转领取（契约 1，诊断通道 applyDiagnosisResult 用）：
 * 状态守卫（观测仍在且状态一致、非终态非 blocked）+ stalled 0↔>0 翻转谓词原子判定；
 * diagnosis JSONB 事实投影同事务落库（共享事实，冷 Pod G3 可消费）；持续卡死只刷事实不刷事件。
 */
export async function applyStalled(p: {
  taskId: string; requirementId: number; taskStatus: string; stalledCount: number;
  factJson: string;
  stalledEvent?: ObservationEventDesc | null;
  resumedEvent?: ObservationEventDesc | null;
  suppressEvents?: boolean;
}): Promise<{ applied: boolean; edge: 'stalled' | 'stall_resumed' | null }> {
  if (!config.crossPodGuards) return { applied: false, edge: null };
  return await withTx(async tx => {
    const guard = await tx.queryOne<{ task_id: string }>(
      'UPDATE team_task_observation SET diagnosis = $2::jsonb, observed_at = NOW(), updated_at = NOW() ' +
      "WHERE task_id = $1 AND status = $3 AND status NOT IN ('completed','failed','cancelled','blocked') RETURNING task_id",
      [p.taskId, p.factJson, p.taskStatus]);
    if (!guard) return { applied: false, edge: null }; // 观测已清理/状态已变 → 诊断过期丢弃（现状守卫语义）
    let edge: 'stalled' | 'stall_resumed' | null = null;
    if (p.stalledCount > 0) {
      const won = await tx.queryOne<{ task_id: string }>(
        'UPDATE team_task_observation SET stalled_count = $2, stalled_at = COALESCE(stalled_at, NOW()), updated_at = NOW() ' +
        'WHERE task_id = $1 AND stalled_count = 0 RETURNING task_id',
        [p.taskId, p.stalledCount]);
      if (won) {
        edge = 'stalled';
        if (p.stalledEvent && !p.suppressEvents) await insertEventTx(tx, p.requirementId, p.stalledEvent);
      }
    } else {
      const won = await tx.queryOne<{ task_id: string }>(
        'UPDATE team_task_observation SET stalled_count = 0, stalled_at = NULL, updated_at = NOW() ' +
        'WHERE task_id = $1 AND stalled_count > 0 RETURNING task_id',
        [p.taskId]);
      if (won) {
        edge = 'stall_resumed';
        if (p.resumedEvent && !p.suppressEvents) await insertEventTx(tx, p.requirementId, p.resumedEvent);
      }
    }
    return { applied: true, edge };
  });
}

/**
 * 监控降级签名翻转（契约 1，照 visual-acceptance prevErrorSignature 模式）：
 * 同签名零重复事件；签名变化恰一个 Pod 命中（ON CONFLICT DO UPDATE WHERE sig IS DISTINCT FROM）；
 * 恢复清签名后再次降级 = 新边沿（clearDegradedSig）。
 */
export async function recordDegradedSig(p: {
  entryId: number; sig: string; requirementId: number; taskId: string; msg: string;
}): Promise<boolean> {
  if (!config.crossPodGuards) return false;
  return await withTx(async tx => {
    const won = await tx.queryOne<{ entry_id: number }>(
      'INSERT INTO queue_monitor_degraded (entry_id, sig, updated_at) VALUES ($1,$2,NOW()) ' +
      'ON CONFLICT (entry_id) DO UPDATE SET sig = EXCLUDED.sig, updated_at = NOW() ' +
      'WHERE queue_monitor_degraded.sig IS DISTINCT FROM EXCLUDED.sig RETURNING entry_id',
      [p.entryId, p.sig]);
    if (won) {
      await insertEventTx(tx, p.requirementId, {
        eventType: 'agent_team_sync_degraded',
        message: `任务同步暂不可用（taskId=${p.taskId}）：${p.msg.slice(0, 300)}；条目保持执行中，下一轮轮询自动重试`,
        payload: { taskId: p.taskId },
      });
    }
    return !!won;
  });
}

/** 同步恢复清签名（与 clearMonitorDegraded 同点位；清后再次降级重新留痕） */
export async function clearDegradedSig(entryId: number): Promise<void> {
  if (!config.crossPodGuards) return;
  await exec('DELETE FROM queue_monitor_degraded WHERE entry_id = $1', [entryId]);
}

/** 执行人共享事实 UPSERT（无事件；monitor claim 保证同一时刻单写者，last-wins 安全） */
export async function upsertExecutor(p: {
  taskId: string; requirementId: number; entryId: number | null;
  agentId: string; displayName: string; subTaskStatus: string;
}): Promise<void> {
  if (!config.crossPodGuards) return;
  await withTx(async tx => {
    await ensureRowTx(tx, p.taskId, p.requirementId, p.entryId);
    await tx.exec(
      'UPDATE team_task_observation SET executor_agent_id = $2, executor_display_name = $3, ' +
      'executor_subtask_status = $4, observed_at = NOW(), updated_at = NOW() WHERE task_id = $1',
      [p.taskId, p.agentId, p.displayName, p.subTaskStatus]);
  });
}

/** 执行人清位（cur=null 聚合窗口 / 终态；observed_at 推进供水合守卫判定） */
export async function clearExecutor(taskId: string): Promise<void> {
  if (!config.crossPodGuards) return;
  await exec(
    'UPDATE team_task_observation SET executor_agent_id = NULL, executor_display_name = NULL, ' +
    'executor_subtask_status = NULL, observed_at = NOW(), updated_at = NOW() WHERE task_id = $1',
    [taskId]);
}

/** 终态清观测行（观测+执行人+诊断同行清理；幂等，胜者/败者同点位调用安全） */
export async function deleteObservation(taskId: string): Promise<void> {
  if (!config.crossPodGuards) return;
  await exec('DELETE FROM team_task_observation WHERE task_id = $1', [taskId]);
}

/**
 * rebuild 对账回填（契约 1：cache-only 纪律保持——零事件 INSERT）：
 * 保留既有 DB 边沿时间戳（blocked_at COALESCE；较现状「重启以重建时间近似」更精确，设计 §4.5 披露）；
 * stalled 字段保留（诊断通道所有）；reason 刷新（与现状 rebuild 重取摘要一致）。
 */
export async function reconcileRebuild(p: {
  taskId: string; requirementId: number; entryId: number | null;
  status: string; reason: string | null;
}): Promise<ObservationSnapshot | null> {
  if (!config.crossPodGuards) return null;
  const row = await queryOne<ObservationSnapshot>(
    'INSERT INTO team_task_observation (task_id, requirement_id, queue_entry_id, status, blocked_reason, blocked_at, observed_at, updated_at) ' +
    "VALUES ($1,$2,$3,$4,$5, CASE WHEN $4 = 'blocked' THEN NOW() ELSE NULL END, NOW(), NOW()) " +
    'ON CONFLICT (task_id) DO UPDATE SET status = EXCLUDED.status, requirement_id = EXCLUDED.requirement_id, ' +
    'queue_entry_id = EXCLUDED.queue_entry_id, blocked_reason = EXCLUDED.blocked_reason, ' +
    "blocked_at = CASE WHEN EXCLUDED.status = 'blocked' THEN COALESCE(team_task_observation.blocked_at, EXCLUDED.blocked_at) ELSE NULL END, " +
    `observed_at = NOW(), updated_at = NOW() RETURNING ${SNAPSHOT_COLS}`,
    [p.taskId, p.requirementId, p.entryId, p.status, p.reason]);
  return row ?? null;
}

/** 批量/全量读观测行（水合与 DTO 预取用；PK/ANY 命中，零 N+1） */
export async function loadObservations(taskIds?: string[]): Promise<ObservationRow[]> {
  if (!config.crossPodGuards) return [];
  if (taskIds && taskIds.length) {
    return await query<ObservationRow>(
      'SELECT task_id, requirement_id, queue_entry_id, ' + SNAPSHOT_COLS + ', updated_at ' +
      'FROM team_task_observation WHERE task_id = ANY($1::varchar[])', [taskIds]);
  }
  return await query<ObservationRow>(
    'SELECT task_id, requirement_id, queue_entry_id, ' + SNAPSHOT_COLS + ', updated_at FROM team_task_observation');
}

/** 全量读降级签名（水合用；键=条目 id 与现状 Map 一致） */
export async function loadDegradedSigs(): Promise<Array<{ entry_id: number; sig: string }>> {
  if (!config.crossPodGuards) return [];
  return await query<{ entry_id: number; sig: string }>('SELECT entry_id, sig FROM queue_monitor_degraded');
}

/**
 * 孤儿行 TTL 清扫（契约 1，挂 queue-advance 小时级节流，无新定时器；设计 §4.6）：
 * 终态清行是主路径，本清扫兜底「条目已终态/删除但观测行残留」——24h 宽限防误清在途。
 */
export async function purgeOrphanObservations(): Promise<void> {
  if (!config.crossPodGuards) return;
  await exec(
    "DELETE FROM team_task_observation o WHERE o.updated_at < NOW() - INTERVAL '24 hours' " +
    "AND NOT EXISTS (SELECT 1 FROM requirement_queue q WHERE q.team_task_id = o.task_id AND q.status = 'sent')");
  await exec(
    "DELETE FROM queue_monitor_degraded d WHERE d.updated_at < NOW() - INTERVAL '24 hours' " +
    "AND NOT EXISTS (SELECT 1 FROM requirement_queue q WHERE q.id = d.entry_id AND q.status = 'sent')");
}