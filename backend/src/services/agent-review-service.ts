import { exec, query, queryOne } from '../db/pool';
import { randomUUID } from 'node:crypto';
import { config, REVIEW_TIMEOUT_MAX_MS } from '../config';
import { AdapterError } from '../domain/ports';
import { AgentTaskTimeoutError } from '../adapters/agentcore';
import { cstToUtc, getTeamTask } from '../adapters/agentteams-task';
import { resolveHomeserverBase } from '../adapters/agentcore-sso';
import { prepareAgentTask, runPreparedAgentTask, type PreparedAgentTask } from './agent-task-service';
import { assembleReviewTimeline } from './review-timeline';
import { getSnapshot, resolveProjectAgentcoreRuntime } from './sync-service';
import { getProjectTeamSendContext, resolveTaskBinding, buildBoundTaskContext } from './agent-team-service';
import { addRequirementEvent, findRequirement } from './requirement-service';
import { recordEvent } from './event-service';
import { assertNotDraining, isDraining, trackInflight } from './runtime-state';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';
// REQ-2026-1767：复盘重启中断恢复（设计 docs/design/2026-12-27-req-2026-1767-review-restart-recovery.md）
import {
  REVIEW_INTERRUPT_REASONS, buildRecoveryPrompt, initialRecoveryBookkeeping,
  exhaustedErrorText, recoveryExhaustedMessage,
  type RecoverableRow, type RecoveryCfg,
} from './review-recovery-rules';
import { runRecoveryCycle, RecoveryResolveError, type ReviewRecoveryPorts } from './review-recovery-engine';

/**
 * 需求完成后 Agent 执行复盘（REQ-2026-1046 P0，契约 = docs/design/2026-12-08-agent-review-tuning.md §12）。
 * 分析引擎 = 平台既有的独立只读复盘智能体 agent-reviewer（仅挂 agent-review MCP，不属于任何团队）；
 * BFF 只做触发 / prompt 组装 / AG-UI 下发 / 报告落库 / 展示，不自建 Matrix/SLS 采集。
 * 链路：定位 reviewer（实例快照按名字，禁止硬编码 agentId）→ 组装 prompt（需求 + team_task_id +
 * team_id + workspace + 任务时间窗）→ prepareAgentTask（必须带 projectId 走 byProject）→ 202 后台
 * runPreparedAgentTask（AG-UI）→ 回写 agent_review + requirement_event 时间线 + event_log。
 * 纪律：reviewer 只读，本服务不做任何 instruction 回写、不改 sync-service byAgent；
 * 自动触发钩子仅队列 finishCompleted 一处（REQ-2026-1498，项目级开关 + 幂等跳过，
 * 契约 = docs/design/2026-12-13-req-2026-1498-auto-review-success-priority-confirm.md §2）。
 */

/** 复盘智能体约定名（从实例快照按名字定位，禁止硬编码 agentId） */
const REVIEWER_NAME = 'agent-reviewer';
/** 复盘运行超时（REQ-2026-1439）：缺省 config.reviewTimeoutMs（env REVIEW_TIMEOUT_MS 可配，
 *  clamp [60000, 1800000]，缺省 30 分钟）；硬上限 REVIEW_TIMEOUT_MAX_MS 与路由 zod max 同源（config.ts）。
 *  不影响下发/起草等其他调用方的默认超时。 */
/** SLS 冲洗延迟余量：任务时间窗前后各扩 1 小时 */
const WINDOW_PAD_MS = 3600_000;

export interface AgentReviewDto {
  id: number;
  requirementId: number;
  projectId: number | null;
  instance: string;
  teamId: string | null;
  teamTaskId: string | null;
  status: string;          // running | success | error
  reportMd: string | null;
  findings: unknown;
  evidence: unknown;
  /** REQ-2026-1471：结构化时间线（BFF 确定性组装，null=无结构化数据，前端回落 pre-wrap） */
  timeline: unknown;
  error: string | null;
  /** REQ-2026-1767 additive（只读观测，前端不消费）：AG-UI 会话键 / 恢复簿记 */
  threadId: string | null;
  recoverState: string | null;
  recoverAttempts: number;
  autoReruns: number;
  createdAt: string;
  updatedAt: string;
}

interface ReviewRow {
  id: number;
  requirement_id: number;
  project_id: number | null;
  instance: string;
  team_id: string | null;
  team_task_id: string | null;
  status: string;
  report_md: string | null;
  findings: unknown;
  evidence: unknown;
  timeline: unknown;
  error: string | null;
  thread_id: string | null;
  recover_state: string | null;
  recover_attempts: number;
  auto_reruns: number;
  created_at: string;
  updated_at: string;
}

function toDto(r: ReviewRow): AgentReviewDto {
  return {
    // PG BIGINT 经 node-postgres 运行时返回 string，Number() 收敛为契约声明的 number
    id: Number(r.id),
    requirementId: Number(r.requirement_id),
    projectId: r.project_id == null ? null : Number(r.project_id),
    instance: r.instance,
    teamId: r.team_id,
    teamTaskId: r.team_task_id,
    status: r.status,
    reportMd: r.report_md,
    findings: r.findings,
    evidence: r.evidence,
    timeline: r.timeline ?? null,
    error: r.error,
    threadId: r.thread_id ?? null,
    recoverState: r.recover_state ?? null,
    recoverAttempts: Number(r.recover_attempts ?? 0),
    autoReruns: Number(r.auto_reruns ?? 0),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

interface SnapshotAgent { agentId?: string; name?: string; workspaceId?: string }

/** 从实例快照按名字定位复盘智能体（禁止硬编码 agentId）；缺失 → 422 引导「立即同步」。
 *  多 ws 快照按项目工作空间消歧；reviewer 不属于任何团队，故只能走项目上下文（byProject）。 */
async function locateReviewer(instance: string, workspaceId: string): Promise<{ agentId: string; agentName: string }> {
  const snap = await getSnapshot(instance);
  const data = (snap?.data || {}) as { agents?: SnapshotAgent[] };
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」后再发起复盘');
  }
  const candidates = data.agents.filter(a => a.name === REVIEWER_NAME);
  const agent = (workspaceId ? candidates.find(a => a.workspaceId === workspaceId) : undefined) ?? candidates[0];
  if (!agent?.agentId) {
    throw new AdapterError(
      `未在实例「${instance}」快照中找到复盘智能体「${REVIEWER_NAME}」：请先在「Agent 管理」页点「立即同步」，并确认该智能体已部署到当前工作空间`);
  }
  return { agentId: agent.agentId, agentName: String(agent.name || REVIEWER_NAME) };
}

/** Task API 时间戳解析 cstToUtc 已原样移址 adapters/agentteams-task 并导出（REQ-2026-1471 §4.2，
 *  行为零改动，顶部 import 复用）；复盘时间线组装同源复用，禁止复制第二份。 */

/** 组装复盘 prompt：只带需求定位信息 + 任务时间窗，绝不携带任何凭证；要求 reviewer 按固定模板输出。 */
function buildReviewPrompt(input: {
  code: string; title: string; teamTaskId: string; teamId: string; workspaceId: string;
  windowStart: string | null; windowEnd: string | null;
}): string {
  const window = input.windowStart && input.windowEnd
    ? `【任务时间窗（UTC，已含 SLS 冲洗延迟 ±1h 余量）】${input.windowStart} ~ ${input.windowEnd}`
    : '【任务时间窗】未能从 Task API 取得 createdAt/updatedAt，请经 agent-review MCP 按 task_id 自行确定时间范围';
  return [
    '你是独立只读的复盘分析智能体 agent-reviewer。请对下面这条研发需求对应的 Agent 团队任务执行复盘分析，',
    '证据采集与分析全部经你挂载的 agent-review MCP 完成（Matrix 聊天/事件、SLS 轨迹、AgentCore 元数据）。',
    `【需求】${input.code} ${input.title}`,
    `【团队任务 task_id】${input.teamTaskId}`,
    input.teamId ? `【团队 team_id】${input.teamId}` : '',
    `【工作空间 workspace】${input.workspaceId}`,
    window,
    '【纪律】独立只读：禁止任何写操作、禁止发 Matrix 消息、禁止回写 instruction；仅产出诊断报告。',
    '【输出要求】请严格按你的固定模板输出中文报告，至少包含以下章节：',
    '1. 任务概况（Task/团队/时间段/子任务 DAG 执行情况）',
    '2. 证据源摘要（Matrix/SLS/AgentCore 元数据采集情况）',
    '3. 按严重度排序的问题（每条：证据引用+时点 → 根因 → 涉及成员）',
    '4. 涉及成员',
    '5. instruction 最小修改建议（before/after diff，仅建议，不回写）',
    '6. 下一步需补充的证据',
    '报告正文将原样落库展示，请直接输出报告内容，不要附加与报告无关的寒暄。',
  ].filter(Boolean).join('\n').slice(0, 8000);
}

/** 复盘复盘事件进事件流（source=agentcore，与下发任务事件同表，总览/流水线页可见） */
async function logReviewEvent(
  instance: string, agentId: string, status: string,
  reviewId: number, requirementId: number, teamTaskId: string,
): Promise<void> {
  await recordEvent({
    source: 'agentcore',
    eventType: 'task',
    refKey: `${instance}:review:${reviewId}`,
    title: `需求复盘${status === 'success' ? '完成' : '失败'}（#${reviewId}）`,
    status,
    buildNo: null,
    durationMs: null,
    payload: { reviewId, requirementId, agentId, instance, teamTaskId },
    occurredAt: new Date(),
  }).catch(() => undefined);
}

/** REQ-2026-1767：复盘目标运行时共享解析段（startReview 逐字行为抽取，单一事实源，设计 §2.4）：
 *  按任务绑定解析原实例/原 workspace/原 region（REQ-2026-1558 C13）；无绑定（legacy 旧数据）→
 *  现状 byProject + 首团队逐字保留；instanceOverride 显式覆盖语义不变（仅 reviewer 定位/AG-UI 实例）。
 *  startReview 与恢复查询共用；手动/自动复盘行为零变化。 */
async function resolveReviewRuntime(
  projectId: number, requirementId: number, teamTaskId: string, instanceOverride?: string,
): Promise<{
  instance: string; workspaceId: string; region: string;
  reviewer: { agentId: string; agentName: string };
  binding: Awaited<ReturnType<typeof resolveTaskBinding>>;
  isBound: boolean;
  rt: Awaited<ReturnType<typeof resolveProjectAgentcoreRuntime>> | null;
}> {
  const binding = await resolveTaskBinding(projectId, requirementId, { taskId: teamTaskId });
  const isBound = !!binding && binding.source !== 'legacy-team-id' && binding.source !== 'legacy-first-team';
  const rt = isBound ? null : await resolveProjectAgentcoreRuntime(projectId);
  const instance = instanceOverride?.trim() || (isBound ? binding!.acInstance : rt!.instance);
  const workspaceId = isBound ? binding!.workspaceId : rt!.workspaceId;
  const region = isBound ? binding!.region : rt!.region;
  const reviewer = await locateReviewer(instance, workspaceId);
  return { instance, workspaceId, region, reviewer, binding, isBound, rt };
}

/** 发起复盘的前置准备（同步预检，失败直接 4xx，不落 running 孤儿）：
 *  需求有 team_task_id、无 running 复盘、reviewer 已同步 → 落 running 复盘记录 + 准备 AG-UI 下发上下文。
 *  并发重复由 uniq_review_running_req 部分唯一索引兜底翻译 422。 */
export async function startReview(idOrCode: string, opts: {
  instance?: string; timeoutMs?: number;
  /** REQ-2026-1498：触发口径（缺省 manual）；auto 仅队列 finishCompleted 自动复盘钩子传入，
   *  review_started 事件 message/payload 带自动口径（设计 §2.3） */
  trigger?: 'manual' | 'auto';
  /** REQ-2026-1767：兜底重跑内部入参（仅恢复驱动器传入；缺省 = 手动/自动现状逐字）：
   *  新行继承 lineage 自动重跑计数（上限防崩溃循环）；人工新行无此入参，计数归零（设计 §2.5） */
  recover?: { fromReviewId: number; autoReruns: number };
}): Promise<{ reviewId: number; prepared: PreparedAgentTask; requirementId: number; teamTaskId: string }> {
  assertNotDraining(); // 优雅停机中拒绝新复盘（部署协调 P1）
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const requirementId = Number(row.id);
  const projectId = Number(row.project_id);
  const teamTaskId = row.team_task_id;
  if (!teamTaskId) {
    throw new AdapterError('该需求尚未发送到 Agent 团队（缺少 team_task_id），无法复盘：请先「发送需求队列」创建团队任务后再发起复盘');
  }
  // 无 running 复盘（前置友好提示；并发兜底靠下方 uniq_review_running_req）
  const running = await queryOne<{ id: number }>(
    'SELECT id FROM agent_review WHERE requirement_id = $1 AND status = $2', [requirementId, 'running']);
  if (running) throw new AdapterError(`该需求已有进行中的复盘（#${running.id}），请等待完成后再发起`);

  // REQ-2026-1558（设计 §3.2 C13）：按任务绑定解析原实例/原 workspace（reviewer 定位原工作空间快照）；
  // 无绑定（legacy 旧数据）→ 现状 byProject + 首团队逐字保留。opts.instance 显式覆盖语义不变（仅 reviewer 定位/AG-UI 实例）。
  // REQ-2026-1767：解析段移址 resolveReviewRuntime（逐字行为抽取，与恢复查询共用单一事实源）
  const runtime = await resolveReviewRuntime(projectId, requirementId, teamTaskId, opts.instance);
  const { instance, reviewer, binding, isBound, rt } = runtime;
  const reviewWorkspaceId = runtime.workspaceId;
  const reviewRegion = runtime.region;

  // 团队上下文 + 任务原始 JSON（取 createdAt/updatedAt 组装时间窗）；Task API 瞬态失败不阻断复盘（reviewer 可经 MCP 自取）
  // 已绑定 → 统一解析原语（团队行缺失 W1 上抛，不静默改查当前环境）；legacy → 首团队现状
  const boundCtx = isBound ? await buildBoundTaskContext(projectId, binding!) : null;
  const team = boundCtx ? boundCtx.team : await getProjectTeamSendContext(projectId);
  let windowStart: string | null = null;
  let windowEnd: string | null = null;
  try {
    const baseUrl = boundCtx ? boundCtx.taskApiBase : await (async () => {
      const homeserver = await resolveHomeserverBase(rt!.workspaceId, rt!.region, rt!.ak, rt!.sk, rt!.securityToken);
      return homeserver.replace(/\/+$/, '') + '/agentteams-app';
    })();
    const { task: rawResp } = await getTeamTask({
      baseUrl,
      accessToken: team.accessToken,
      taskId: teamTaskId,
    });
    const taskRaw = ((rawResp.task && typeof rawResp.task === 'object') ? rawResp.task : rawResp) as Record<string, unknown>;
    const created = cstToUtc(taskRaw.createdAt);
    const updated = cstToUtc(taskRaw.updatedAt);
    if (created) windowStart = new Date(created.getTime() - WINDOW_PAD_MS).toISOString();
    if (updated) windowEnd = new Date(updated.getTime() + WINDOW_PAD_MS).toISOString();
  } catch {
    // 时间窗为 SLS 查询余量提示，取不到时降级（prompt 内注明），不阻断复盘下发
  }

  const prompt = buildReviewPrompt({
    code: row.code, title: row.title, teamTaskId,
    teamId: team.teamId, workspaceId: reviewWorkspaceId, windowStart, windowEnd,
  });
  const timeoutMs = Math.min(opts.timeoutMs ?? config.reviewTimeoutMs, REVIEW_TIMEOUT_MAX_MS);

  // 落 running 复盘记录（uniq_review_running_req 并发兜底）；findings/evidence P0 留空（结构化摘要为后续单）
  // REQ-2026-1735（R2）：claim 即写归属 + 心跳（设计 §4.3）；off 回退档两列不写（逐字现状 SQL）
  // REQ-2026-1767：预生成 AG-UI 会话键（claim 即落库；重启后恢复查询按同 threadId 找回报告，设计 §2.1）；
  // 恢复簿记初值：人工/自动新行计数归零，兜底重跑新行继承 lineage autoReruns（设计 §2.5）
  const threadId = `heideng-review-${randomUUID()}`;
  const bookkeeping = initialRecoveryBookkeeping(new Date(), opts.recover);
  const podAware = config.recoveryPodAware;
  let reviewId: number;
  try {
    const inserted = await queryOne<{ id: number }>(
      'INSERT INTO agent_review (requirement_id, project_id, instance, team_id, team_task_id, status, thread_id, recover_attempts, auto_reruns, recover_log' +
      (podAware ? ', owner_pod, heartbeat_at' : '') + ') ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10' + (podAware ? ', $11, NOW()' : '') + ') RETURNING id',
      [requirementId, projectId, instance, team.teamId, teamTaskId, 'running', threadId,
        bookkeeping.recoverAttempts, bookkeeping.autoReruns,
        bookkeeping.recoverLog ? JSON.stringify(bookkeeping.recoverLog) : null,
        ...(podAware ? [getProcessIdentity().ownerPod] : [])]);
    reviewId = Number(inserted!.id);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      const cur = await queryOne<{ id: number }>(
        'SELECT id FROM agent_review WHERE requirement_id = $1 AND status = $2', [requirementId, 'running']);
      throw new AdapterError(`该需求已有进行中的复盘（#${cur?.id ?? '?'}），请等待完成后再发起`);
    }
    throw e;
  }

  // REQ-2026-1498（设计 §2.3）：message 按 trigger 分支——前端时间线只渲染 message 不渲染 payload，
  // 自动口径必须进 message 才可观测；manual 现文案逐字不变
  const trigger = opts.trigger ?? 'manual';
  await addRequirementEvent(requirementId, 'review_started', null,
    trigger === 'auto'
      ? `任务完成，自动发起复盘（#${reviewId}），下发至复盘智能体「${reviewer.agentName}」`
      : `已发起复盘（#${reviewId}），下发至复盘智能体「${reviewer.agentName}」`,
    { reviewId, teamTaskId, instance, agentId: reviewer.agentId, trigger }).catch(() => undefined);

  // 准备 AG-UI 下发（必须带 projectId 走 byProject）；失败则把已落 running 复盘收敛为 error，不留孤儿
  let prepared: PreparedAgentTask;
  try {
    prepared = await prepareAgentTask({
      agentId: reviewer.agentId, prompt, instance, projectId, timeoutMs,
      // REQ-2026-1767（AC1）：threadId 透传 → agent_task.thread_id claim 即落库，
      // invokeAgentTask 以同值作 X-AgentCore-Session-ID 请求头（既有能力，agentcore.ts 零改动）
      threadId,
      // REQ-2026-1558（C13）：AG-UI 端点定位用绑定 ws/region（1545 additive 覆盖；legacy=rt 值，与 byProject 推导等价）
      workspaceId: reviewWorkspaceId, region: reviewRegion,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await exec(
      "UPDATE agent_review SET status = 'error', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'running'",
      [msg, reviewId]).catch(() => undefined);
    await addRequirementEvent(requirementId, 'review_error', null,
      `复盘下发失败（#${reviewId}）：${msg}`, { reviewId }).catch(() => undefined);
    throw e;
  }

  return { reviewId, prepared, requirementId, teamTaskId };
}

/** 后台执行已准备的复盘下发，把报告/错误写回 agent_review + 需求时间线 + 事件流（不抛出到 HTTP 层）。
 *  仿 requirement-service.runRequirementTask 的 202 后台模式。 */
export async function runReviewTask(
  prep: PreparedAgentTask, reviewId: number, requirementId: number, teamTaskId: string,
): Promise<void> {
  // 在途登记覆盖「AG-UI 执行 + 复盘报告落库」全程（部署协调 P1），停机宽限内等待收尾
  return trackInflight(runReviewTaskInner(prep, reviewId, requirementId, teamTaskId));
}

async function runReviewTaskInner(
  prep: PreparedAgentTask, reviewId: number, requirementId: number, teamTaskId: string,
): Promise<void> {
  try {
    const task = await runPreparedAgentTask(prep);
    if (task.status === 'success') {
      // REQ-2026-1471：仅 success 落库时组装结构化时间线（两次只读 GET，计入 trackInflight 在途登记）；
      // Task API 失败 → null 回落，不影响复盘终态（error/中断分支不组装，列保持 NULL）
      const timeline = await assembleReviewTimeline(prep, teamTaskId, requirementId);
      await exec(
        "UPDATE agent_review SET status = 'success', report_md = $1, timeline = $2, error = NULL, updated_at = NOW() WHERE id = $3",
        [task.resultText ?? '', timeline ? JSON.stringify(timeline) : null, reviewId]);
      await addRequirementEvent(requirementId, 'review_success', null,
        `复盘完成（#${reviewId}，${((task.durationMs ?? 0) / 1000).toFixed(1)}s）`,
        { reviewId, taskId: task.id, runId: task.runId }).catch(() => undefined);
      await logReviewEvent(prep.instance, prep.agentId, 'success', reviewId, requirementId, teamTaskId);
    } else {
      const msg = task.error || '复盘智能体运行失败';
      // REQ-2026-1439：error 终态保留已产出的部分报告（interrupted/RUN_ERROR 等；空则写 NULL，不写空串）
      await exec(
        "UPDATE agent_review SET status = 'error', error = $1, report_md = $2, updated_at = NOW() WHERE id = $3",
        [msg, task.resultText || null, reviewId]);
      await addRequirementEvent(requirementId, 'review_error', null,
        `复盘失败（#${reviewId}）：${msg}`, { reviewId, taskId: task.id }).catch(() => undefined);
      await logReviewEvent(prep.instance, prep.agentId, 'error', reviewId, requirementId, teamTaskId);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // REQ-2026-1439：超时保留超时前已聚合的部分文本（AgentTaskTimeoutError.partialText；error 已为中文含时长与重试指引）
    const partial = e instanceof AgentTaskTimeoutError && e.partialText ? e.partialText : null;
    // 对账兜底：runPreparedAgentTask 正常已回写 agent_task 终态；此处只收敛仍 running 的复盘，不覆盖终态
    await exec(
      "UPDATE agent_review SET status = 'error', error = $1, report_md = $2, updated_at = NOW() WHERE id = $3 AND status = 'running'",
      [msg, partial, reviewId]).catch(() => undefined);
    await addRequirementEvent(requirementId, 'review_error', null,
      `复盘执行失败（#${reviewId}）：${msg}`, { reviewId }).catch(() => undefined);
    await logReviewEvent(prep.instance, prep.agentId, 'error', reviewId, requirementId, teamTaskId);
  }
}

/** 单条复盘记录（前端轮询用） */
export async function getReview(id: number): Promise<AgentReviewDto | null> {
  const row = await queryOne<ReviewRow>('SELECT * FROM agent_review WHERE id = $1', [id]);
  return row ? toDto(row) : null;
}

/** 某需求的历史复盘列表（最新在前） */
export async function listReviews(requirementId: number, limit = 50): Promise<AgentReviewDto[]> {
  const rows = await query<ReviewRow>(
    'SELECT * FROM agent_review WHERE requirement_id = $1 ORDER BY id DESC LIMIT $2',
    [requirementId, Math.min(limit, 100)]);
  return rows.map(toDto);
}

/** 孤儿复盘修复（REQ-2026-1735 R2 Pod 化，设计 §5）：与 recoverStaleTasks 同形——
 *  scope='stale' 只收敛「非本进程且心跳超时」或「NULL 历史遗留」；scope='own' 排水自收敛；
 *  off 回退档 scope='stale' 逐字旧全局 UPDATE。条件 UPDATE 保证收敛恰 1 次（无时间线副作用，现状即无）。 */
export async function recoverStaleReviews(scope: RecoveryScope = 'stale'): Promise<number> {
  const reasons = RECOVERY_REASONS.review;
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    return await exec(
      "UPDATE agent_review SET status = 'error', error = $1, updated_at = NOW() WHERE status = 'running'",
      [reasons.legacy]);
  }
  const ctx = recoveryContext();
  const params: unknown[] = scope === 'own' ? [reasons.drain] : [reasons.legacy, reasons.timeout];
  const where = scope === 'own'
    ? ownLeftoversWhere(ctx, 'status', 'running', params)
    : staleOwnerWhere(ctx, 'status', 'running', params);
  const errorExpr = scope === 'own' ? '$1' : 'CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END';
  return await exec(
    `UPDATE agent_review SET status = 'error', error = ${errorExpr}, updated_at = NOW() WHERE ${where.sql}`,
    params);
}

/* ---------------- REQ-2026-1767：复盘重启中断恢复（设计 §2.3–§2.6） ----------------
 * 恢复流程 = 领取（claim 沿用 owner_pod+heartbeat_at）→ 同 threadId 恢复查询 → 校验 →
 * 成功按既有 success 同口径收敛 / 失败先收敛旧行再 startReview(trigger:'auto') 兜底重跑 / 超限保留 error。
 * 挂点：启动补偿（index.ts，快 DB 段 + void 异步周期不阻塞 listen）+ 既有 30s sweep（recovery-sweep.ts），
 * 零新增定时器；每行周期包 trackInflight，排水 waitInflight 覆盖全程；off 档整体 no-op（逐字现状）。 */

/** 恢复查询：目标解析 + 同 threadId AG-UI 追问（设计 §2.4）。
 *  解析失败（绑定丢失/reviewer 未同步/快照缺失/端点未同步）→ RecoveryResolveError（重跑无法修复，不重跑）；
 *  drain 422 原样上抛 → 引擎 endpoint-error → 重跑触发失败兜底（行保持可领取，排水语义不回归）。 */
async function recoveryQueryReviewer(row: RecoverableRow): Promise<{ ok: boolean; text: string; error: string | null; prep: PreparedAgentTask }> {
  let runtime: Awaited<ReturnType<typeof resolveReviewRuntime>>;
  try {
    if (row.projectId == null || !row.teamTaskId) {
      throw new AdapterError('复盘行缺少项目/团队任务绑定，无法解析恢复目标');
    }
    runtime = await resolveReviewRuntime(row.projectId, row.requirementId, row.teamTaskId, row.instance);
  } catch (e) {
    throw new RecoveryResolveError(e instanceof Error ? e.message : String(e));
  }
  let prep: PreparedAgentTask;
  try {
    // 不传 requirementId（与正常复盘下发同口径：复盘任务 requirement_id=NULL，不触发任务 running 唯一索引）
    prep = await prepareAgentTask({
      agentId: runtime.reviewer.agentId, prompt: buildRecoveryPrompt(), instance: row.instance,
      projectId: row.projectId ?? undefined, threadId: row.threadId,
      timeoutMs: config.reviewRecoverQueryTimeoutMs,
      workspaceId: runtime.workspaceId, region: runtime.region,
    });
  } catch (e) {
    if (isDraining()) throw e; // 排水 422：引擎走重跑触发失败兜底，旧行恢复可领取态
    throw new RecoveryResolveError(e instanceof Error ? e.message : String(e));
  }
  // runPreparedAgentTask 自带 trackInflight + agent_task 终态/event_log 回写；超时抛 AgentTaskTimeoutError
  const task = await runPreparedAgentTask(prep);
  return { ok: task.status === 'success', text: task.resultText ?? '', error: task.error, prep };
}

/** recover_log 追加表达式（jsonb 拼接，只增不删；单写者由条件 UPDATE 保证） */
const RECOVER_LOG_APPEND = "COALESCE(recover_log, '[]'::jsonb) || $";

/** 生产端口装配（PG + AG-UI + 时间线/事件流；单测注入内存假端口，设计 §3.1） */
const reviewRecoveryPorts: ReviewRecoveryPorts = {
  queryReviewer: recoveryQueryReviewer,
  assembleTimeline: (row, prep) => assembleReviewTimeline(prep, row.teamTaskId, row.requirementId),
  async convergeSuccess(row, body, timeline, log, prep) {
    const n = await exec(
      "UPDATE agent_review SET status = 'success', report_md = $1, timeline = $2, error = NULL, recover_state = NULL, " +
      `recover_log = ${RECOVER_LOG_APPEND}3::jsonb, updated_at = NOW() ` +
      "WHERE id = $4 AND status = 'running' AND recover_state = 'querying'",
      [body, timeline ? JSON.stringify(timeline) : null, JSON.stringify(log), row.id]);
    if (n > 0) {
      // event_log 与正常 success 分支同口径（source=agentcore，type=task）
      await logReviewEvent(row.instance, prep.agentId, 'success', row.id, row.requirementId, row.teamTaskId);
    }
    return n > 0;
  },
  async convergeSuperseded(reviewId, errorText, log) {
    const n = await exec(
      "UPDATE agent_review SET status = 'error', recover_state = 'superseded', error = $1, " +
      `recover_log = ${RECOVER_LOG_APPEND}2::jsonb, updated_at = NOW() ` +
      "WHERE id = $3 AND status = 'running' AND recover_state = 'querying'",
      [errorText, JSON.stringify(log), reviewId]);
    return n > 0;
  },
  async convergeExhausted(reviewId, errorText, log) {
    const n = await exec(
      "UPDATE agent_review SET status = 'error', recover_state = 'exhausted', error = $1, " +
      `recover_log = ${RECOVER_LOG_APPEND}2::jsonb, updated_at = NOW() ` +
      "WHERE id = $3 AND status = 'running' AND recover_state = 'querying'",
      [errorText, JSON.stringify(log), reviewId]);
    return n > 0;
  },
  async restorePickup(reviewId, interruptText, log) {
    const n = await exec(
      'UPDATE agent_review SET recover_state = NULL, error = $1, ' +
      `recover_log = ${RECOVER_LOG_APPEND}2::jsonb, updated_at = NOW() ` +
      "WHERE id = $3 AND recover_state = 'superseded'",
      [interruptText, JSON.stringify(log), reviewId]);
    return n > 0;
  },
  async rerunReview(row, autoReruns) {
    // startReview 全部现状预检（team_task_id/无 running/reviewer 已同步/drain 守卫）；
    // 旧行已 superseded 让位 uniq_review_running_req；trigger:'auto' 沿用既有自动口径文案逐字不变
    const r = await startReview(String(row.requirementId), {
      trigger: 'auto', recover: { fromReviewId: row.id, autoReruns },
    });
    void runReviewTask(r.prepared, r.reviewId, r.requirementId, r.teamTaskId).catch(() => undefined);
    return { reviewId: r.reviewId };
  },
  timelineEvent: (requirementId, type, message, payload) =>
    addRequirementEvent(requirementId, type, null, message, payload),
  now: () => new Date(),
};

/** claim RETURNING 行投影 */
interface RecoveryClaimRow {
  id: number; requirement_id: number; project_id: number | null; instance: string;
  team_id: string | null; team_task_id: string | null; thread_id: string;
  recover_attempts: number; auto_reruns: number; error: string | null;
}

function toRecoverableRow(r: RecoveryClaimRow): RecoverableRow {
  return {
    id: Number(r.id), requirementId: Number(r.requirement_id),
    projectId: r.project_id == null ? null : Number(r.project_id),
    instance: r.instance, teamId: r.team_id, teamTaskId: r.team_task_id ?? '',
    threadId: r.thread_id, recoverAttempts: Number(r.recover_attempts),
    autoReruns: Number(r.auto_reruns), error: r.error ?? '',
  };
}

/** 恢复驱动器入口（设计 §2.6）：off / HD_REVIEW_RECOVERY=off / 排水中 → no-op。
 *  只做快 DB 段（超限扫描收敛 + 领取，单轮预算 10），每行周期 void trackInflight 后台异步——
 *  启动补偿 await 的是毫秒级 DB 段，AG-UI 长调用不阻塞 listen；余量由下一轮 30s sweep 承接。
 *  入口谓词统一覆盖三类中断行：遗留 running 收敛行 / 排水 drain 行 / querying 残留行（恢复周期自身被中断）。 */
export async function recoverInterruptedReviews(): Promise<number> {
  if (!config.recoveryPodAware || !config.reviewRecovery) return 0;
  if (isDraining()) return 0;
  const cfg: RecoveryCfg = { queryMax: config.reviewRecoverQueryMax, rerunMax: config.reviewAutoRerunMax };

  // 1) 超限扫描收敛（含 querying 残留；条件 UPDATE + RETURNING 唯一事件源，事件恰 1 次）
  const exhausted = await query<{ id: number; requirement_id: number }>(
    "UPDATE agent_review SET recover_state = 'exhausted', error = $1, updated_at = NOW() " +
    "WHERE status = 'error' AND error IN ($2,$3,$4) AND thread_id IS NOT NULL " +
    "AND (recover_state IS NULL OR recover_state = 'querying') AND recover_attempts >= $5 " +
    'RETURNING id, requirement_id',
    [exhaustedErrorText(cfg), ...REVIEW_INTERRUPT_REASONS, cfg.queryMax]);
  for (const r of exhausted) {
    await addRequirementEvent(Number(r.requirement_id), 'review_recovery_failed', null,
      recoveryExhaustedMessage(Number(r.id)),
      { reviewId: Number(r.id), exhausted: true, reason: '恢复查询尝试已达上限' }).catch(() => undefined);
  }

  // 2) 领取（SELECT 预算 + 条件 UPDATE claim；23505 = 人工已再发起，人工优先跳过）
  const candidates = await query<RecoveryClaimRow>(
    'SELECT id, requirement_id, project_id, instance, team_id, team_task_id, thread_id, recover_attempts, auto_reruns, error ' +
    "FROM agent_review WHERE status = 'error' AND error IN ($1,$2,$3) AND thread_id IS NOT NULL " +
    "AND (recover_state IS NULL OR recover_state = 'querying') AND recover_attempts < $4 ORDER BY id LIMIT 10",
    [...REVIEW_INTERRUPT_REASONS, cfg.queryMax]);
  let claimed = 0;
  for (const c of candidates) {
    if (isDraining()) break; // 排水中不启新周期（在途周期由 waitInflight/convergeOwnLeftovers 收尾）
    let row: RecoveryClaimRow | undefined;
    try {
      row = await queryOne<RecoveryClaimRow>(
        "UPDATE agent_review SET status = 'running', recover_state = 'querying', owner_pod = $1, heartbeat_at = NOW(), " +
        'recover_attempts = recover_attempts + 1, updated_at = NOW() ' +
        "WHERE id = $2 AND status = 'error' AND (recover_state IS NULL OR recover_state = 'querying') " +
        'RETURNING id, requirement_id, project_id, instance, team_id, team_task_id, thread_id, recover_attempts, auto_reruns, error',
        [getProcessIdentity().ownerPod, Number(c.id)]);
    } catch (e) {
      if ((e as { code?: string }).code === '23505') continue; // 该需求已有 running 复盘（人工优先）
      console.warn(`[review-recovery] 领取失败（#${c.id}，不阻断其余行）：` + (e instanceof Error ? e.message : String(e)));
      continue;
    }
    if (!row) continue; // 并发败者（他入口已领取/已收敛），零副作用
    claimed++;
    const rec = toRecoverableRow(row);
    void trackInflight(runRecoveryCycle(rec, reviewRecoveryPorts, cfg).catch(async e => {
      // 周期异常兜底：还原可领取态（原中断文案 + recover_state=NULL），attempts 已耗上限兜底，下轮 sweep 重试
      console.warn(`[review-recovery] 恢复周期异常（#${rec.id}）：` + (e instanceof Error ? e.message : String(e)));
      await exec(
        "UPDATE agent_review SET status = 'error', recover_state = NULL, error = $1, updated_at = NOW() " +
        "WHERE id = $2 AND status = 'running' AND recover_state = 'querying'",
        [rec.error, rec.id]).catch(() => undefined);
    }));
  }
  if (claimed > 0 || exhausted.length > 0) {
    console.info(`[review-recovery] 领取 ${claimed} 条中断复盘进入恢复，超限收敛 ${exhausted.length} 条`);
  }
  return claimed;
}
