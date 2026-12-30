import { query, queryOne } from '../db/pool';
import { AdapterError, IdempotencyConflictError } from '../domain/ports';
import { resolveBoundTaskContext, type TeamSendContext } from './agent-team-service';
import { getTeamTask, resumeTeamTask } from '../adapters/agentteams-task';
import { sendRoomMessage, readRoomMessages, type RoomMessage } from '../adapters/matrix-room';
import { addRequirementEvent, readTeamTaskObservation } from './requirement-service';

/**
 * REQ-2026-1646：黑灯控制台与 TL 直接沟通及任务干预（一期）服务层。
 * 唯一设计契约：docs/design/2026-12-20-req-2026-1646-tl-communication.md（§1.2/§1.3/§1.4/§2/§3/§4）。
 * 三端点业务：候选任务列表（tl-candidates）/ TL 消息发送（tl-message）/ TL 任务恢复（tl-resume）。
 *
 * 硬边界（设计 D5/D11/D12，AC8）：
 * - 仅活跃主任务（requirement.team_task_id）可发送/恢复；历史轮次/旧尝试一律只读（服务端强制 422）；
 * - roomId 一律来自 AC 任务数据/执行行绑定，不接受用户输入，不跨室转发，不按标题猜测关联；
 * - 零需求/队列状态写：不调 transition/dispatch/advanceProject/acceptTeamTaskResult，不绕租约，
 *   不写观测缓存；实际状态仅由既有 30s poller / 2.5s 轮询同步；
 * - 每次成功发送/恢复写恰一条需求时间线事件（best-effort），payload 零凭证零密钥；失败/幂等重放不写；
 * - 恢复成功判定 = resume 受理后 getTeamTask 回读离开 blocked（受理 ≠ 已恢复，设计 D8）；
 * - requirement-team-service.ts 零改动（保 1473/1595/1567 回归）；本服务复用既有导出，不复制阻塞协助逻辑。
 * 凭证仅内存流转（resolveBoundTaskContext 实时解析），绝不落日志/响应/事件。
 */

/* ---------------- 常量与 DTO ---------------- */

/** ULID Crockford base32 守卫（1558 AC6 逐字同口径）：先于一切查询，杜绝非 ULID 探测 */
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/** Task API 状态 → 中文标签（与 requirement-team-service TEAM_TASK_STATUS_LABEL 同口径；
 *  该映射未导出且 1473 服务零改动，此处按设计 §1.2 同值复制） */
const STATUS_LABEL: Record<string, string> = {
  pending: '待启动', running: '执行中', paused: '已暂停', blocked: '已阻塞',
  pending_review: '待验收', completed: '已完成', failed: '失败', cancelled: '已取消',
};

/** 终态集合（与 requirement-team-service TEAM_TASK_TERMINAL 同口径） */
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/** 实时增强上限（设计 §1.2）：primary + 最近至多 7 个 related，合计 ≤8 并行 best-effort；
 *  超出上限的更老历史仅返回 DB 元数据（status=null、messages.events=[]、liveError=null） */
const LIVE_ENRICH_LIMIT = 8;

/** 最近对话条数（设计 §1.2：readRoomMessages limit=20） */
const MESSAGES_LIMIT = 20;

/** 任务室消息条目（附发送者显示名，best-effort 解析；与 1473 BlockedDetailRoomMessage 同口径） */
export interface TlCandidateMessage extends RoomMessage {
  senderName: string;
}

/** 候选任务 DTO（设计 §1.2 字段口径；status=null 表示未实时加载/实时增强失败降级） */
export interface TlCandidateDto {
  taskId: string;
  group: 'primary' | 'related';
  /** D5：taskId !== 活跃 team_task_id → true；related 恒 true */
  readOnly: boolean;
  roundNo: number | null;
  attempt: number | null;
  teamName: string | null;
  teamId: string | null;
  title: string | null;
  goalSummary: string | null;
  roomId: string | null;
  status: string | null;
  statusLabel: string | null;
  processing: boolean | null;
  blockedReason: string | null;
  blockedAt: string | null;
  sentAt: string | null;
  outcome: string | null;
  messages: { events: TlCandidateMessage[]; error: string | null };
  liveError: string | null;
}

/** 候选列表响应（设计 §1.2）：扁平数组 + group 字段，primary 恒首 */
export interface TlCandidatesDto {
  requirementId: number;
  requirementCode: string;
  projectId: number;
  activeTaskId: string | null;
  note: string | null;
  candidates: TlCandidateDto[];
}

/** 消息类型中文标签（设计 §1.3：question=询问进度，instruction=补充执行指令） */
const TYPE_LABEL: Record<'question' | 'instruction', string> = {
  question: '询问进度',
  instruction: '补充执行指令',
};

/* ---------------- 候选解析（设计 §2，零 DDL 只读） ---------------- */

/** 执行行 join 轮次行（设计 §2 SQL；additive 选取 e.id/e.team_id 供排序与 teamId 展示） */
interface ExecJoinRow {
  id: number;
  task_id: string;
  team_name: string | null;
  team_id: string | null;
  attempt: number;
  outcome: string;
  sent_at: string | null;
  room_id: string | null;
  round_no: number | null;
  round_attempt: number | null;
  round_status: string | null;
}

const CANDIDATE_SQL =
  'SELECT e.id, e.task_id, e.team_name, e.team_id, e.attempt, e.outcome, e.sent_at, e.room_id, ' +
  'r.round_no, r.attempt AS round_attempt, r.status AS round_status ' +
  'FROM requirement_execution e ' +
  'LEFT JOIN requirement_execution_round r ' +
  "ON r.requirement_id = e.requirement_id AND r.task_id = e.task_id AND r.channel = 'team' " +
  "WHERE e.requirement_id = $1 AND e.channel = 'team' " +
  'ORDER BY e.id DESC';

/** 发送者 MXID → 显示名（best-effort：human=verifiedBy、agent=团队快照名、user=name；回落 localpart。
 *  与 requirement-team-service resolveSenderName（1473 DEF-1 修复后）逐字同口径；该函数未导出，同值复制） */
function resolveSenderName(sender: string, team: TeamSendContext): string {
  const localpart = sender.replace(/^@/, '').split(':')[0];
  if (team.matrixUserId && sender === team.matrixUserId) return team.verifiedBy || localpart;
  const agent = (team.members.agents || []).find(a => a.agentId && (localpart === a.agentId || localpart === 'agent-' + a.agentId));
  if (agent) return agent.name;
  const user = (team.members.users || []).find(u => u.name === localpart || u.userId === sender);
  if (user) return user.name;
  return localpart || sender;
}

/** 任务目标摘要（设计 §1.2）：taskContent【需求描述】节 ≤200 字，回落 title；无内容 null */
function goalSummaryOf(task: Record<string, unknown>, title: string | null): string | null {
  const content = typeof task.taskContent === 'string' ? task.taskContent : '';
  const m = /【需求描述】([\s\S]*?)(?=【[^】]+】|$)/.exec(content);
  const section = (m?.[1] ?? '').trim();
  if (section) return section.slice(0, 200);
  return title;
}

/** DB 元数据 → 候选基座（未实时加载形态：status/statusLabel/processing/title/goalSummary 均 null） */
function baseCandidate(
  taskId: string, group: 'primary' | 'related', activeTaskId: string | null, exec: ExecJoinRow | null,
): TlCandidateDto {
  return {
    taskId,
    group,
    readOnly: taskId !== activeTaskId,
    roundNo: exec?.round_no ?? null,
    attempt: exec ? (exec.round_attempt ?? exec.attempt) : null,
    teamName: exec?.team_name ?? null,
    teamId: exec?.team_id ?? null,
    title: null,
    goalSummary: null,
    roomId: exec?.room_id ?? null,
    status: null,
    statusLabel: null,
    processing: null,
    blockedReason: null,
    blockedAt: null,
    sentAt: exec?.sent_at ? new Date(exec.sent_at).toISOString() : null,
    outcome: exec?.outcome ?? null,
    messages: { events: [], error: null },
    liveError: null,
  };
}

/** 单候选实时增强（getTeamTask + readRoomMessages limit=20，best-effort 消息读取）。
 *  绑定权威：按 taskId 解析原实例/原 workspace（1558 口径），历史任务打到其实际所在原环境。 */
async function enrichCandidate(
  projectId: number, requirementId: number, base: TlCandidateDto, exec: ExecJoinRow | null,
): Promise<TlCandidateDto> {
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId: base.taskId });
  const team = bound.team;
  const { status, task } = await getTeamTask({ baseUrl: bound.taskApiBase, accessToken: team.accessToken, taskId: base.taskId });
  const title = typeof task.title === 'string' && task.title ? task.title : null;
  // roomId：live 优先，缺失回落执行行绑定（1558 C8 范式）
  const liveRoomId = typeof task.roomId === 'string' && task.roomId ? task.roomId : null;
  const roomId = liveRoomId ?? exec?.room_id ?? null;
  const isBlocked = status === 'blocked';
  const obs = readTeamTaskObservation(base.taskId);
  // 最近对话（best-effort：读取失败不阻塞列表，messages.error 中文）
  const messages: TlCandidateDto['messages'] = { events: [], error: null };
  if (!roomId) {
    messages.error = '任务室 ID 缺失，无法读取消息';
  } else {
    try {
      const page = await readRoomMessages({ homeserver: bound.homeserver, accessToken: team.accessToken, roomId, limit: MESSAGES_LIMIT });
      messages.events = page.events.map(m => ({ ...m, senderName: resolveSenderName(m.sender, team) }));
    } catch (e) {
      messages.error = (e as Error).message || '无法读取任务室消息';
    }
  }
  return {
    ...base,
    teamName: base.teamName ?? team.teamName,
    teamId: base.teamId ?? team.teamId,
    title,
    goalSummary: goalSummaryOf(task, title),
    roomId,
    status,
    statusLabel: STATUS_LABEL[status] || status,
    processing: !TERMINAL.has(status),
    blockedReason: isBlocked ? (obs?.blockedReason ?? null) : null,
    blockedAt: isBlocked && obs?.blockedAt ? new Date(obs.blockedAt).toISOString() : null,
    messages,
    liveError: null,
  };
}

/** 候选任务列表（设计 §1.2/§2）：主任务/关联任务分组，历史只读（D5）；
 *  实时增强仅 ≤8 候选并行 best-effort；历史失败降级不阻塞列表，primary 失败 → AdapterError（422）。
 *  只读：零 DB 写、零队列推进、不写观测缓存。 */
export async function getTlCandidates(
  projectId: number, requirementId: number, requirementCode: string, activeTaskId: string | null,
): Promise<TlCandidatesDto> {
  const rows = await query<ExecJoinRow>(CANDIDATE_SQL, [requirementId]);
  // 同 task_id 防御性去重（uniq_req_exec 已保证执行行唯一；join 轮次理论上至多一行，取首行兜底）
  const byTask = new Map<string, ExecJoinRow>();
  for (const r of rows) if (!byTask.has(r.task_id)) byTask.set(r.task_id, r);
  const effAttempt = (r: ExecJoinRow) => r.round_attempt ?? r.attempt;
  // related 排序（设计 §2）：round_no DESC（无轮次最后）, attempt DESC, execution.id DESC
  const relatedRows = [...byTask.values()]
    .filter(r => r.task_id !== activeTaskId)
    .sort((a, b) => (b.round_no ?? -1) - (a.round_no ?? -1)
      || effAttempt(b) - effAttempt(a)
      || Number(b.id) - Number(a.id));

  const bases: Array<{ base: TlCandidateDto; exec: ExecJoinRow | null }> = [];
  // primary 恒首；活跃 taskId 不在执行行（启动回填窗口）仍构造 primary 候选
  if (activeTaskId) {
    bases.push({ base: baseCandidate(activeTaskId, 'primary', activeTaskId, byTask.get(activeTaskId) ?? null), exec: byTask.get(activeTaskId) ?? null });
  }
  for (const r of relatedRows) {
    bases.push({ base: baseCandidate(r.task_id, 'related', activeTaskId, r), exec: r });
  }

  // 实时增强上限（设计 §1.2）：合计 ≤8（primary + 最近至多 7 个 related）；超出仅 DB 元数据
  const livePart = bases.slice(0, LIVE_ENRICH_LIMIT);
  const stalePart = bases.slice(LIVE_ENRICH_LIMIT);
  const liveResults = await Promise.all(livePart.map(async ({ base, exec }) => {
    try {
      return await enrichCandidate(projectId, requirementId, base, exec);
    } catch (e) {
      // primary 增强失败 → 整体抛（活跃任务不可降级，与 team-task 同口径）
      if (base.group === 'primary') throw e;
      // 历史失败降级（spec §8）：status=null、liveError/messages.error 中文，不阻塞列表
      const detail = (e as Error).message || '实时状态查询失败';
      return { ...base, status: null, statusLabel: null, processing: null, liveError: detail, messages: { events: [], error: detail } };
    }
  }));

  const candidates = [...liveResults, ...stalePart.map(({ base }) => base)];
  let note: string | null = null;
  if (!candidates.length) {
    note = '该需求尚未发送到 Agent 团队，暂无可沟通的任务';
  } else if (stalePart.length) {
    note = '更老历史任务未实时加载（仅最近 8 个候选实时查询状态与对话）';
  }
  return { requirementId, requirementCode, projectId, activeTaskId, note, candidates };
}

/* ---------------- 归属与可操作校验（1558 AC6 范式 × 设计 D5） ---------------- */

/** 归属校验（设计 §1.3 步骤 3）：ULID 守卫先于查询；taskId 须属活跃字段/执行行/轮次行/队列行任一，
 *  否则 422（即使前端绕过也拒绝）。action 用于中文文案区分发送/恢复。 */
async function assertTaskOwned(
  projectId: number, requirementId: number, activeTaskId: string | null, taskId: string, action: '发送消息' | '恢复',
): Promise<void> {
  const detail = action === '发送消息' ? '任务不属于该需求，不能向其发送消息' : '任务不属于该需求，不能恢复该任务';
  if (!ULID_PATTERN.test(taskId)) throw new AdapterError(detail);
  const owned = (activeTaskId !== null && taskId === activeTaskId)
    || !!(await queryOne<{ n: number }>(
      "SELECT 1 AS n FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]))
    || !!(await queryOne<{ n: number }>(
      "SELECT 1 AS n FROM requirement_execution_round WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]))
    || !!(await queryOne<{ n: number }>(
      'SELECT 1 AS n FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2 AND team_task_id = $3',
      [projectId, requirementId, taskId]));
  if (!owned) throw new AdapterError(detail);
}

/** 可操作校验（设计 D5）：仅活跃主任务可发送/恢复；历史轮次/旧尝试一律只读（服务端强制） */
function assertActive(activeTaskId: string | null, taskId: string, action: '发送消息' | '恢复'): void {
  if (activeTaskId === null || taskId !== activeTaskId) {
    throw new AdapterError(action === '发送消息'
      ? '历史轮次/旧尝试任务只读，不能发送消息'
      : '历史轮次/旧尝试任务只读，不能恢复');
  }
}

/** roomId 解析（1558 C8 范式）：live task.roomId 优先，缺失回落执行行绑定 room_id */
async function resolveRoomId(task: Record<string, unknown>, requirementId: number, taskId: string): Promise<string> {
  const live = typeof task.roomId === 'string' && task.roomId ? task.roomId : '';
  if (live) return live;
  const execRoom = await queryOne<{ room_id: string | null }>(
    "SELECT room_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
    [requirementId, taskId]);
  return execRoom?.room_id ?? '';
}

/* ---------------- TL 消息发送（设计 §1.3） ---------------- */

/** 向选定活跃主任务的任务室发送询问/补充指令（@TL 唤醒，mentionUserIds 仅该 TL）+ 写恰一条时间线事件。
 *  守卫顺序：归属 → 可操作（D5）→ 实时状态门禁（终态/非 running/blocked）→ roomId。
 *  每次发送生成新 txnId（sendRoomMessage 缺省 randomUUID，每条消息独立语义）；消息仅进选定任务室，不跨室转发。
 *  硬边界：不改需求/队列状态、不推进队列、不代 resume、不写观测缓存；发送失败不写事件。 */
export async function sendTlMessage(
  projectId: number, requirementId: number, requirementCode: string, activeTaskId: string | null,
  taskId: string, type: 'question' | 'instruction', message: string,
  operator: { id: number; username: string },
): Promise<{ taskId: string; eventId: string; roomId: string }> {
  await assertTaskOwned(projectId, requirementId, activeTaskId, taskId, '发送消息');
  assertActive(activeTaskId, taskId, '发送消息');
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
  const team = bound.team;
  const { status, task } = await getTeamTask({ baseUrl: bound.taskApiBase, accessToken: team.accessToken, taskId });
  const statusLabel = STATUS_LABEL[status] || status;
  if (TERMINAL.has(status)) {
    throw new AdapterError(`该团队任务已到终态（${statusLabel}），无法发送消息`);
  }
  if (status !== 'running' && status !== 'blocked') {
    throw new AdapterError(`该团队任务当前状态为「${statusLabel}」，仅执行中/已阻塞可发送消息`);
  }
  const roomId = await resolveRoomId(task, requirementId, taskId);
  if (!roomId) throw new AdapterError('任务室 ID 缺失，无法发送消息（请稍后重试或联系管理员）');
  const assignedTo = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  const tlUserId = typeof assignedTo.userId === 'string' ? assignedTo.userId : '';
  const tlDisplayName = typeof assignedTo.displayName === 'string' && assignedTo.displayName ? assignedTo.displayName : 'TL';
  const body = `@${tlDisplayName} 【TL 沟通·${TYPE_LABEL[type]}·需求 ${requirementCode}】${message}`;
  const { eventId } = await sendRoomMessage({
    homeserver: bound.homeserver, accessToken: team.accessToken, roomId, body,
    mentionUserIds: tlUserId ? [tlUserId] : [],
  });
  const summary = message.trim().slice(0, 200);
  // 发送成功后写恰一条时间线事件（best-effort：事件写失败不影响 200；payload 零凭证，设计 §4.1）
  await addRequirementEvent(requirementId, 'agent_team_tl_message_sent', null,
    `用户 ${operator.username} 向团队 TL 发送${TYPE_LABEL[type]}（需求 ${requirementCode}，taskId=${taskId}）：${summary}`,
    { operator, taskId, roomId, requirementCode, projectId, type, summary, eventId }).catch(() => undefined);
  return { taskId, eventId, roomId };
}

/* ---------------- TL 任务恢复（设计 §1.4，幂等与并发 §3） ---------------- */

/** 进程内按 taskId 串行化恢复操作（设计 §3 并发口径的实现保障）：
 *  预检→resume→回读→事件 全链互斥，并发第二个请求预检即命中「已恢复/已终态」→ 422 提示当前状态，
 *  保证不产生重复恢复调用、新鲜受理事件恰一条。跨进程重复由 AC 幂等键 resume:{taskId} 去重兜底。 */
const resumeLocks = new Map<string, Promise<unknown>>();
function withResumeLock<T>(taskId: string, fn: () => Promise<T>): Promise<T> {
  const prev = resumeLocks.get(taskId) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  resumeLocks.set(taskId, tail);
  void tail.then(() => { if (resumeLocks.get(taskId) === tail) resumeLocks.delete(taskId); });
  return run;
}

/** 对选定活跃主任务（仅 blocked）显式恢复：AC resume（幂等键 resume:{taskId}）→ getTeamTask 回读，
 *  离开 blocked 才 resumed:true（设计 D8：受理 ≠ 已恢复）；仍 blocked → resumed:false（ok:true，FE 不提示成功）。
 *  409 IDEMPOTENCY_CONFLICT → getTeamTask 复核兜底（参照 cancelQueueEntry）：已离开 blocked 视同受理
 *  idempotentReplay:true 不写新事件；仍 blocked 原样抛 422。其他失败（含 AC 不可用/超时）上抛 422 不写事件。
 *  硬边界：零需求/队列状态写、不推进队列、不绕租约、不写观测缓存。 */
export async function resumeTlTask(
  projectId: number, requirementId: number, requirementCode: string, activeTaskId: string | null,
  taskId: string, reason: string, operator: { id: number; username: string },
): Promise<{ taskId: string; resumed: boolean; status: string; statusLabel: string; roomId: string; idempotentReplay: boolean }> {
  await assertTaskOwned(projectId, requirementId, activeTaskId, taskId, '恢复');
  assertActive(activeTaskId, taskId, '恢复');
  return await withResumeLock(taskId, async () => {
    const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
    const team = bound.team;
    const baseUrl = bound.taskApiBase;
    // 预检（设计 §1.4 步骤 5）：终态 / 非 blocked（并发已恢复命中此分支）/ roomId 缺失 → 422
    const pre = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId });
    const preLabel = STATUS_LABEL[pre.status] || pre.status;
    if (TERMINAL.has(pre.status)) {
      throw new AdapterError(`该团队任务已到终态（${preLabel}），无法恢复`);
    }
    if (pre.status !== 'blocked') {
      throw new AdapterError(`该团队任务当前为「${preLabel}」，仅已阻塞任务可恢复`);
    }
    const roomId = await resolveRoomId(pre.task, requirementId, taskId);
    if (!roomId) throw new AdapterError('任务室 ID 缺失，无法恢复（请稍后重试或联系管理员）');

    let idempotentReplay = false;
    let status: string;
    try {
      await resumeTeamTask({ baseUrl, accessToken: team.accessToken, taskId, reason });
      // 回读确认（设计 D8）：仅当状态离开 blocked 才 resumed:true；回读失败上抛（不声称成功、不写事件）
      const readback = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId });
      status = readback.status;
    } catch (e) {
      if (e instanceof IdempotencyConflictError) {
        // 同键已记录不同 body = 此前一次恢复已被服务端受理（如超时后改 reason 重试）：
        // 复核任务状态兜底——已离开 blocked 视同受理（不写新事件），仍 blocked 原样抛错（422）
        const recheck = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId });
        if (recheck.status === 'blocked') throw e;
        idempotentReplay = true;
        status = recheck.status;
      } else {
        throw e;
      }
    }
    const resumed = status !== 'blocked';
    // 新鲜受理（非 replay）写恰一条时间线事件（best-effort；payload 零凭证，设计 §4.2）；replay 不写
    if (!idempotentReplay) {
      const reasonSummary = reason.trim().slice(0, 200);
      await addRequirementEvent(requirementId, 'agent_team_task_resumed', null,
        `用户 ${operator.username} 请求恢复团队任务（需求 ${requirementCode}，taskId=${taskId}）：${reasonSummary}`,
        { operator, taskId, roomId, requirementCode, projectId, reasonSummary, resumed, status }).catch(() => undefined);
    }
    return { taskId, resumed, status, statusLabel: STATUS_LABEL[status] || status, roomId, idempotentReplay };
  });
}