// REQ-2026-1661：交付概览 + Token 概览——恒定 SQL（纯 SELECT、$N 占位、零写入零 DDL、零远程调用）。
// 设计契约 §2.5：索引命中 requirement(project_id,status)/idx_req_exec_req/idx_rer_req/idx_req_event/
// idx_lease_wait_req/uniq_rq_req；无新索引。usage 展开在应用层经 usageTotals 纯函数完成
// （与 sumUsageTokens/TOKEN_USAGE_CTE 逐字同口径：total=Σ(totalTokens ?? input+output)、cached⊆input、
// 非数组/全非数值 → null 未采集），单测以同一夹具交叉验证两种实现等价。
// 参数约定：$1=projectId::int；$2=since::timestamptz；$3=until::timestamptz（半开窗 [since,until)）；
// 批量查询 $1=ids::bigint[]；团队过滤 $4::varchar（NULL=全部；'solo'=channel solo 且 team_name IS NULL）。

/** 完成需求集（§2.4-1：completed_at 窗口 + status done；id 主键一需求一行，cancelled 不计。REQ-2026-1740：online 并入 done） */
export const SQL_COMPLETED =
  'SELECT id, code, title, status, sent_at, completed_at FROM requirement' +
  ' WHERE project_id = $1 AND completed_at >= $2 AND completed_at < $3' +
  " AND status = 'done' ORDER BY id ASC";

/** 需求基本信息批量（Top10 行 code/title/project_id；空集短路不调用） */
export const SQL_REQS_BY_IDS =
  'SELECT id, code, title, project_id FROM requirement WHERE id = ANY($1::bigint[])';

/** 执行行批量（全生命周期，attempt/id 升序；winning 归属/轮次归类/完整用量判定消费） */
export const SQL_EXECS_BY_REQS =
  'SELECT id, requirement_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome, usage' +
  ' FROM requirement_execution WHERE requirement_id = ANY($1::bigint[])' +
  ' ORDER BY requirement_id ASC, attempt ASC, id ASC';

/** 轮次行批量（round_no 升序；scope 阶段映射与 input_snapshot.origin 返工判定消费） */
export const SQL_ROUNDS_BY_REQS =
  'SELECT requirement_id, round_no, channel, task_id, team_name, status, scope, input_snapshot, attempt, started_at, finished_at' +
  ' FROM requirement_execution_round WHERE requirement_id = ANY($1::bigint[])' +
  ' ORDER BY requirement_id ASC, round_no ASC';

/** 时间线事件批量（$2=事件词表；仅契约 §0-12 消费子集，id 升序保证配对时序） */
export const SQL_EVENTS_BY_REQS =
  'SELECT requirement_id, event_type, payload, created_at FROM requirement_event' +
  ' WHERE requirement_id = ANY($1::bigint[]) AND event_type = ANY($2::varchar[])' +
  ' ORDER BY requirement_id ASC, id ASC';

/** 消费的事件词表（round_dispatched 轮次归属 + 救场/阻塞/待确认区间配对） */
export const CONSUMED_EVENT_TYPES = [
  'round_dispatched',
  'agent_team_task_assist_submitted',
  'agent_team_tl_message_sent',
  'agent_team_task_blocked',
  'agent_team_task_resumed',
  'round_completed',
  'requirement_confirmed',
] as const;

/** 队列行批量（uniq_rq_req 一需求一行；排队区间与 winning 回落消费） */
export const SQL_QUEUE_BY_REQS =
  'SELECT requirement_id, status, team_name, enqueued_at, sent_at, completed_at, error, team_task_id' +
  ' FROM requirement_queue WHERE requirement_id = ANY($1::bigint[])';

/** 租约等待批次批量（uniq_lease_wait_batch 一批次一行；等待区间/可恢复事件/恢复耗时消费） */
export const SQL_LEASES_BY_REQS =
  'SELECT requirement_id, status, recovery_kind, conflict_type, reason_snapshot, registered_at, recovered_at, manual_at, superseded_at' +
  ' FROM requirement_lease_wait WHERE requirement_id = ANY($1::bigint[])' +
  ' ORDER BY requirement_id ASC, id ASC';

/** 窗口内已结束执行（finished_at 半开窗 + 项目过滤 + 团队过滤；在途 finished_at IS NULL 不计）。
 *  团队过滤语义（§2.1）：NULL=全部；'solo'=channel='solo' 且 team_name IS NULL（保留值）；
 *  其余=team_name 精确匹配（不存在团队名 → 空集，200 + 空数据不报错）。 */
export const SQL_FINISHED_EXECS =
  'SELECT id, requirement_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome, usage' +
  ' FROM requirement_execution' +
  ' WHERE project_id = $1 AND finished_at IS NOT NULL AND finished_at >= $2 AND finished_at < $3' +
  " AND ($4::varchar IS NULL OR ($4 = 'solo' AND channel = 'solo' AND team_name IS NULL)" +
  " OR ($4 <> 'solo' AND team_name = $4))" +
  ' ORDER BY finished_at ASC, id ASC';

/** 窗口内执行团队 DISTINCT（teams 全集来源之一；channel 用于 solo 判定） */
export const SQL_WINDOW_TEAMS =
  'SELECT DISTINCT team_name, channel FROM requirement_execution' +
  ' WHERE project_id = $1 AND finished_at IS NOT NULL AND finished_at >= $2 AND finished_at < $3';

/** 项目导入团队（id 升序在前；导入但无执行的团队出现且全 null） */
export const SQL_PROJECT_TEAMS =
  'SELECT id, team_name FROM project_agent_team WHERE project_id = $1 ORDER BY id ASC';

/** 在途分母（G3 counts.inflight 同口径：INFLIGHT_STATUSES 六态经 $2 占位传入，单源 requirement 表） */
export const SQL_INFLIGHT =
  'SELECT COUNT(*)::int AS inflight FROM requirement WHERE project_id = $1 AND status = ANY($2::varchar[])';

/** 当前阻塞源①②：sent 且绑定团队任务的队列行（观测读取器消费）+ failed 队列行
 *  （updated_at 为 failed 边沿近似时刻，阻塞持续分钟披露用） */
export const SQL_BLOCKED_QUEUE =
  'SELECT requirement_id, status, team_name, team_task_id, error, updated_at FROM requirement_queue' +
  " WHERE project_id = $1 AND (status = 'failed' OR (status = 'sent' AND team_task_id IS NOT NULL))";

/** 当前阻塞源③：活跃租约等待（waiting/notified/manual）+ 队列团队名（LEFT JOIN 防丢行） */
export const SQL_ACTIVE_LEASES =
  'SELECT lw.requirement_id, lw.reason_snapshot, lw.conflict_type, lw.purpose, lw.registered_at, lw.status, q.team_name' +
  ' FROM requirement_lease_wait lw' +
  ' LEFT JOIN requirement_queue q ON q.requirement_id = lw.requirement_id AND q.project_id = lw.project_id' +
  " WHERE lw.project_id = $1 AND lw.status IN ('waiting','notified','manual')";