import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';

/* REQ-2026-1555：产线暂停/启动（设计 docs/design/2026-12-17-req-2026-1555-project-pause-resume.md）。
 * 暂停态存 app_setting 键 pause:p<id> = {"state":"pausing"|"paused"}（零 DDL，仿 auto_review:p<id>
 * 先例 requirement-queue-service.ts getAutoReviewEnabled）；无行/非法值读时回落 running；启动 = DELETE 该行。
 * 状态机：running →(pause)→ pausing →(sent 全部收敛)→ paused →(resume)→ running；
 *         pausing →(resume，取消待暂停出口)→ running。
 * 本服务只依赖 db/pool + domain/ports（直查 project/requirement_queue/app_setting 表），
 * 不 import project-service / requirement-queue-service，单向依赖无循环（设计 §2.3）。 */

export type ProjectPauseState = 'running' | 'pausing' | 'paused';

/** 暂停所有权（热点拆分独占，设计 §4.2）：owner=refactor 时 pause 行 additive 携带 planId/entryId；
 *  人工暂停行无 owner 字段，行为逐字不变（normalizeState 只读 state，旧数据完全兼容） */
export interface PauseInfo {
  state: ProjectPauseState;
  owner: 'refactor' | null;
  planId: number | null;
  entryId: number | null;
}

/** pause/resume 操作者（路由层传会话用户；事件 actor_name 取 displayName 兜底 username） */
export interface PauseOperator { id: number; username: string; displayName: string }

const KEY_PREFIX = 'pause:p';
const pauseKey = (projectId: number): string => KEY_PREFIX + projectId;

/** 键后缀解析项目 id（防御非法键：非正整数跳过，设计 §3.3） */
function projectIdFromKey(key: string): number | null {
  const n = Number(key.slice(KEY_PREFIX.length));
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** 状态值归一：仅认 pausing|paused，无行/非法值一律读时回落 running（设计 §2.1，仿 auto_review 先例） */
function normalizeState(value: { state?: unknown } | null | undefined): ProjectPauseState {
  return value?.state === 'pausing' || value?.state === 'paused' ? value.state : 'running';
}

/** 单项目读暂停态（派发闸门/队列响应/收敛判定共用） */
export async function getProjectPauseState(projectId: number): Promise<ProjectPauseState> {
  const row = await queryOne<{ value: { state?: unknown } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [pauseKey(projectId)]);
  return normalizeState(row?.value);
}

/** 读暂停态 + 所有权（热点拆分对账/队列响应 pauseOwner 透传用）；无行回落 running/无主 */
export async function getPauseInfo(projectId: number): Promise<PauseInfo> {
  const row = await queryOne<{ value: { state?: unknown; owner?: unknown; planId?: unknown; entryId?: unknown } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [pauseKey(projectId)]);
  const v = row?.value;
  const num = (x: unknown): number | null => {
    const n = Number(x);
    return Number.isInteger(n) && n > 0 ? n : null;
  };
  return {
    state: normalizeState(v),
    owner: v?.owner === 'refactor' ? 'refactor' : null,
    planId: v?.owner === 'refactor' ? num(v.planId) : null,
    entryId: v?.owner === 'refactor' ? num(v.entryId) : null,
  };
}

/** 批量读（设计 §3.4）：pause:p% 键一次查询，供 listProjects 填充 ProjectDto.pauseState；
 *  非法键/非法值跳过（读时回落 running 由消费方 ?? 'running' 承载） */
export async function listPauseStates(): Promise<Map<number, ProjectPauseState>> {
  const rows = await query<{ key: string; value: { state?: unknown } }>(
    'SELECT "key", value FROM app_setting WHERE "key" LIKE \'pause:p%\'');
  const map = new Map<number, ProjectPauseState>();
  for (const r of rows) {
    const id = projectIdFromKey(r.key);
    if (id == null) continue;
    const state = normalizeState(r.value);
    if (state !== 'running') map.set(id, state);
  }
  return map;
}

/** 删除项目时清理 pause 键（app_setting 无 FK，防孤儿键；设计 §3.4，与 sync_snapshot 清理同点位） */
export async function deletePauseSetting(projectId: number): Promise<void> {
  await exec('DELETE FROM app_setting WHERE "key" = $1', [pauseKey(projectId)]);
}

/* ---------- project_event 操作记录（AC6，设计 §3.5；append-only，仿 design_system_event 写入先例） ---------- */

type ProjectEventKind = 'pause' | 'resume' | 'auto_paused' | 'reconcile_pausing'
  | 'refactor_pause' | 'refactor_dispatch' | 'refactor_resume' | 'refactor_abort'
  // REQ-2026-1601：应用访问信息审计（additive；不入动态 feed——PROJECT_EVENT_KIND 白名单零改动）
  | 'app_access_saved' | 'app_access_revealed' | 'app_access_cleared';

export async function addProjectEvent(
  projectId: number, kind: ProjectEventKind, actorName: string, detail: Record<string, unknown>,
): Promise<void> {
  await exec(
    'INSERT INTO project_event (project_id, kind, actor_name, detail) VALUES ($1,$2,$3,$4::jsonb)',
    [projectId, kind, actorName, JSON.stringify(detail)]);
}

/** 在途已发送条目计数（sent = 已提交团队尚未收敛；收敛判定与即时复查共用） */
async function countSent(projectId: number): Promise<number> {
  const row = await queryOne<{ n: string }>(
    "SELECT COUNT(*) AS n FROM requirement_queue WHERE project_id = $1 AND status = 'sent'", [projectId]);
  return Number(row?.n ?? 0);
}

/** pausing→paused 守卫转移（设计 §3.1 步骤 5 / §3.3）：仅当仍为 pausing 且无 sent 才落 paused。
 *  RETURNING 命中 = 本调用方是唯一仲裁胜者（并发收敛/重复调用恰一方写事件）。
 *  实现细化留痕（设计 §3.3）：等价「仅当仍为 pausing 才 UPSERT 为 paused」的条件 UPSERT；
 *  不用裸 INSERT … ON CONFLICT——resume 已 DELETE 行时裸 INSERT 会复活暂停态，守卫 UPDATE 结构性闭环。 */
async function landPausedIfNoSent(projectId: number): Promise<boolean> {
  const hit = await queryOne<{ key: string }>(
    'UPDATE app_setting SET value = (value - \'state\') || \'{"state":"paused"}\'::jsonb, updated_at = NOW() ' +
    'WHERE "key" = $1 AND value->>\'state\' = \'pausing\' ' +
    "AND NOT EXISTS (SELECT 1 FROM requirement_queue WHERE project_id = $2 AND status = 'sent') " +
    'RETURNING "key"', [pauseKey(projectId), projectId]);
  return hit != null;
}

/** paused→pausing 守卫回退（设计 §8.2 第二/三层防御）：仅当仍为 paused 且存在 sent 才回退。
 *  正常运行恒 0 行（paused 下 claimHead 原子守卫阻断新增 sent）；极端竞态漏网最迟 30s 自愈。
 *  热点拆分豁免（设计 §5.6 坑①）：owner=refactor 行传入 exemptEntryId——拆分任务自身就是 paused 下的
 *  合法 sent，不得被兜底守卫打回；人工暂停行 exemptEntryId=0，行为逐字不变。 */
async function demoteToPausingIfSent(projectId: number, exemptEntryId = 0): Promise<boolean> {
  const hit = await queryOne<{ key: string }>(
    'UPDATE app_setting SET value = (value - \'state\') || \'{"state":"pausing"}\'::jsonb, updated_at = NOW() ' +
    'WHERE "key" = $1 AND value->>\'state\' = \'paused\' ' +
    "AND EXISTS (SELECT 1 FROM requirement_queue WHERE project_id = $2 AND status = 'sent' AND id <> $3) " +
    'RETURNING "key"', [pauseKey(projectId), projectId, exemptEntryId]);
  return hit != null;
}

/** 暂停产线（设计 §3.1，决策 5）：archived/重入 422 中文；UPSERT pausing 后即时复查 sent=0 直落 paused
 *  （否则 pausing，由既有 30s 轮询收敛）；一次 pause 恰写一行 project_event（detail.to 记录最终态）。
 *  极端并发 pause+resume 交错时按最终读回值如实返回（正常路径恒 pausing|paused）。 */
export async function pauseProject(
  projectId: number, operator: PauseOperator,
): Promise<{ pauseState: ProjectPauseState }> {
  const p = await queryOne<{ id: number; status: string }>(
    'SELECT id, status FROM project WHERE id = $1', [projectId]);
  if (!p) throw new AdapterError(`项目不存在：${projectId}`);
  if (p.status === 'archived') throw new AdapterError('已归档的产线不能暂停');
  const cur = await getProjectPauseState(projectId);
  if (cur === 'pausing') throw new AdapterError('产线正在待暂停中（等待已发送需求收敛），无需重复暂停');
  if (cur === 'paused') throw new AdapterError('产线已暂停，无需重复暂停；如需恢复请点「启动」');
  // 写入 pausing（UPSERT 显式 updated_at，与 setAutoReviewEnabled 逐字同构；独立新键不触碰既有键值）
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [pauseKey(projectId), JSON.stringify({ state: 'pausing' })]);
  // 即时复查（决策 4）：sent=0 直落 paused；落后再数一次 sent，>0 则守卫回退 pausing
  //（写后复查 = 设计 §8.2 第二层防御，闭环「claim 先开始、暂停写入后才提交」的极端窗口）
  if (await landPausedIfNoSent(projectId)) {
    if (await countSent(projectId) > 0) await demoteToPausingIfSent(projectId);
  }
  const final = await getProjectPauseState(projectId);
  const sentCount = await countSent(projectId);
  const message = final === 'paused'
    ? '暂停产线：无在途已发送需求，立即进入已暂停'
    : `暂停产线：进入待暂停，等待 ${sentCount} 个已发送需求收敛后自动转入已暂停`;
  // 操作记录（AC6）：事件写失败不回滚状态（状态正确性优先，best-effort，设计 §8.5）
  await addProjectEvent(projectId, 'pause', operator.displayName || operator.username,
    { from: 'running', to: final, sentCount, message })
    .catch(e => console.error('[REQ-2026-1555] 暂停操作记录写入失败：', (e as Error).message));
  return { pauseState: final };
}

/** 启动产线（设计 §3.1，决策 5）：对 pausing（取消待暂停出口）/paused 均可用，running 重入 422；
 *  DELETE pause 行（rowCount=0 = 并发另一次 resume 已删行，幂等返回不重复写事件）；
 *  续发由路由层 void advanceProject 触发（既有顺序/并行上限，不新增调度逻辑）。
 *  不校验 archived（决策 5 只按暂停态裁决；archived 残留 pause 行属极端边界，设计 §8.6）。 */
export async function resumeProject(
  projectId: number, operator: PauseOperator,
): Promise<{ pauseState: 'running'; previous: ProjectPauseState }> {
  const p = await queryOne<{ id: number }>('SELECT id FROM project WHERE id = $1', [projectId]);
  if (!p) throw new AdapterError(`项目不存在：${projectId}`);
  const cur = await getProjectPauseState(projectId);
  if (cur === 'running') throw new AdapterError('产线正在运行中，无需启动');
  // 热点拆分独占（设计 §4.2 / D4）：owner=refactor 期间锁定手动启动——想拿回控制权的正确语义是
  // 「中止拆分」（abort 端点），不是与重构并行；人工暂停行不受影响
  const info = await getPauseInfo(projectId);
  if (info.owner === 'refactor') {
    throw new AdapterError('重构任务独占执行中，产线已自动暂停保护；如需恢复手动控制，请先在「并行度瓶颈分析」面板中止重构任务');
  }
  const affected = await exec('DELETE FROM app_setting WHERE "key" = $1', [pauseKey(projectId)]);
  if (affected === 0) return { pauseState: 'running', previous: cur };
  const message = cur === 'pausing'
    ? '启动产线：取消待暂停，恢复自动派发'
    : '启动产线：恢复自动派发，等待队列按既有顺序与并行上限续发';
  await addProjectEvent(projectId, 'resume', operator.displayName || operator.username,
    { from: cur, to: 'running', message })
    .catch(e => console.error('[REQ-2026-1555] 启动操作记录写入失败：', (e as Error).message));
  return { pauseState: 'running', previous: cur };
}

/** pausing→paused 自动收敛 + 极端竞态兜底核对（设计 §3.3，决策 4）：挂 pollQueueOnce 既有 30s 循环，
 *  不新增定时器、不改队列节奏。成本上界：每轮 1 次 app_setting 小表扫描 + 每个 pausing/paused 项目
 *  至多 1 条守卫 UPDATE（绝大多数 0 行空转）。best-effort：失败不阻塞队列轮询，下轮自愈。
 *  长期 blocked 的 sent 条目不自动强杀（TL 口径，设计 §8.1）：pausing 保持到既有人工取消出口收敛。 */
export async function convergePausingProjects(): Promise<void> {
  const rows = await query<{ key: string; value: { state?: unknown } }>(
    'SELECT "key", value FROM app_setting WHERE "key" LIKE \'pause:p%\'');
  for (const r of rows) {
    const projectId = projectIdFromKey(r.key);
    if (projectId == null) continue;
    const state = normalizeState(r.value);
    if (state === 'pausing') {
      // sent 全部收敛 → 守卫落 paused；RETURNING 命中恰一方胜出不重复写事件（与 resume DELETE 并发时 0 行不复活）
      if (await landPausedIfNoSent(projectId)) {
        await addProjectEvent(projectId, 'auto_paused', 'system',
          { from: 'pausing', to: 'paused', message: '全部已发送需求已收敛，产线自动转入已暂停' })
          .catch(e => console.error('[REQ-2026-1555] 自动收敛记录写入失败：', (e as Error).message));
      }
    } else if (state === 'paused') {
      // 兜底核对（设计 §8.2 第三层防御）：paused 但存在 sent（极端竞态漏网）→ 守卫回退 pausing 留痕；
      // owner=refactor 行豁免拆分条目自身（设计 §5.6 坑①），其余 sent 仍照常回退
      const owner = r.value as { owner?: unknown; entryId?: unknown };
      const exempt = owner?.owner === 'refactor' ? Number(owner.entryId) || 0 : 0;
      if (await demoteToPausingIfSent(projectId, exempt)) {
        console.warn(`[REQ-2026-1555] 已暂停产线 p${projectId} 检测到在途已发送需求（并发竞态兜底），回退为待暂停`);
        await addProjectEvent(projectId, 'reconcile_pausing', 'system',
          { from: 'paused', to: 'pausing', message: '检测到已暂停产线仍存在在途已发送需求（并发竞态兜底），回退为待暂停' })
          .catch(() => undefined);
      }
    }
  }
}

/* ---------- 热点拆分独占暂停助手（设计 §4.2/§5.5/§5.6；仅 owner=refactor 行使用） ---------- */

/** 批准拆分时写入独占暂停（先写暂停再入队，防入队触发的推进抢先派发，设计 §5.5 步骤4）。
 *  仅 running 可写（调用方前置校验）；entryId 入队后补写（updateRefactorPauseEntry） */
export async function setRefactorPause(projectId: number, planId: number): Promise<void> {
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [pauseKey(projectId), JSON.stringify({ state: 'pausing', owner: 'refactor', planId, entryId: null })]);
}

/** 入队完成后补写 owner 条目 id（守卫：仅当仍为本计划的独占暂停才写，防并发中止后复活） */
export async function updateRefactorPauseEntry(projectId: number, planId: number, entryId: number): Promise<void> {
  await exec(
    'UPDATE app_setting SET value = value || jsonb_build_object(\'entryId\', $3::bigint), updated_at = NOW() ' +
    'WHERE "key" = $1 AND value->>\'owner\' = \'refactor\' AND (value->>\'planId\')::bigint = $2',
    [pauseKey(projectId), planId, entryId]);
}

/** 守卫清除独占暂停（自动恢复/中止/孤儿守卫共用）：仅删本计划的 owner 行，绝不触碰人工暂停；
 *  rowCount=0 = 已被并发清除，幂等 */
export async function clearRefactorPause(projectId: number, planId: number): Promise<boolean> {
  const n = await exec(
    'DELETE FROM app_setting WHERE "key" = $1 AND value->>\'owner\' = \'refactor\' AND (value->>\'planId\')::bigint = $2',
    [pauseKey(projectId), planId]);
  return n > 0;
}