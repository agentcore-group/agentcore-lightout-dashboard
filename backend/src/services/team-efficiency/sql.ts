// REQ-2026-1773（产线观测 E04）：团队效能聚合——恒定 SQL（纯 SELECT、$N 占位、零写入零 DDL、零远程调用）。
// 完成需求集/执行/轮次/事件/队列/租约加载逐字复用 delivery-insight/store.loadWindowDataset（SQL_COMPLETED
// 项目过滤 + completed_at 半开窗 + status done；批量 ANY 键集来自项目过滤后的样本 id，结构性项目隔离）。
// 本文件仅新增角色证据三查询：阶段事件 / 轮次参与人引用 / 导入团队成员快照。
// 参数约定：$1=ids::bigint[]（样本需求 id 集）；$2=projectId::int。

/** 角色阶段事件批量（agent_task_stage：payload.agentRole/agentName/taskId；id 升序保证配对时序）。
 *  仅样本需求 id 集（项目隔离由 SQL_COMPLETED 入口过滤保证，delivery-insight 批量查询同范式）。 */
export const SQL_ROLE_STAGE_EVENTS =
  'SELECT requirement_id, payload, created_at FROM requirement_event' +
  " WHERE requirement_id = ANY($1::bigint[]) AND event_type = 'agent_task_stage'" +
  ' ORDER BY requirement_id ASC, id ASC';

/** 轮次参与人引用批量（deliverable_refs.participants/subTaskCount，REQ-2026-1604 收敛持久化；
 *  round_no 升序；历史轮无键 → 读侧 null 不造数） */
export const SQL_ROUND_REFS =
  'SELECT requirement_id, round_no, task_id, team_name, deliverable_refs' +
  ' FROM requirement_execution_round WHERE requirement_id = ANY($1::bigint[])' +
  ' ORDER BY requirement_id ASC, round_no ASC';

/** 项目导入团队成员快照（id 升序；members 仅 agents/users 岗位快照，不含凭证列——
 *  access_token_cipher 等敏感列绝不 SELECT；DTO 仅派生角色名，绝不回显 members 原文） */
export const SQL_TEAM_MEMBERS =
  'SELECT id, team_name, members FROM project_agent_team WHERE project_id = $1 ORDER BY id ASC';