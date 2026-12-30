import { exec, query, queryOne } from '../db/pool';
import { config, REVIEW_TIMEOUT_MAX_MS } from '../config';
import { AdapterError } from '../domain/ports';
import { AgentTaskTimeoutError, getEndpointApiKey, invokeAgentTask, type AgentTaskResult } from '../adapters/agentcore';
import { getSnapshot, resolveAgentcoreWorkspace, resolveProjectAgentcoreRuntime } from './sync-service';
import { recordEvent } from './event-service';
import { addRequirementEvent, finishExecution } from './requirement-service';
// REQ-2026-1569：multi 轮次失败收敛挂点（函数级运行期引用，沿用本模块 ↔ requirement-service 双向 import 先例）
import { convergeRoundFailed } from './requirement-round-service';
import { assertNotDraining, trackInflight } from './runtime-state';
// REQ-2026-1781：AG-UI 过程事件采集（回调只入内存缓冲，落库失败不影响任务终态）
import { AgentEventRecorder } from './agent-task-event-service';
import { parseComparisonFromText, type ComparisonDto } from './task-comparison';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, taskTimelineMessage, type RecoveryScope } from './recovery-policy';

/**
 * Agent 任务下发（M5）：BFF → AgentCore 数据面真实闭环。
 * 链路：快照定位智能体默认端点 → 管理面取端点 API Key（仅内存）→ AG-UI 协议下发任务
 * → 聚合 SSE 回复 → 落 agent_task 表 + event_log 事件流。
 */

export interface AgentTaskDto {
  id: number;
  instance: string;
  agentId: string;
  agentName: string;
  prompt: string;
  status: string;          // running | success | error
  resultText: string | null;
  runId: string | null;
  threadId: string | null;
  durationMs: number | null;
  usage: unknown;
  error: string | null;
  /** REQ-2026-1047：改前/改后对比（归一化 ComparisonDto；null = 未提供，前端占位） */
  comparison: ComparisonDto | null;
  requirementId: number | null;
  projectId: number | null;
  createdAt: string;
  updatedAt: string;
}

interface TaskRow {
  id: number;
  instance: string;
  agent_id: string;
  agent_name: string;
  prompt: string;
  status: string;
  result_text: string | null;
  run_id: string | null;
  thread_id: string | null;
  duration_ms: number | null;
  usage: unknown;
  error: string | null;
  comparison: unknown;
  requirement_id: number | null;
  project_id: number | null;
  created_at: string;
  updated_at: string;
}

function toDto(r: TaskRow): AgentTaskDto {
  return {
    id: Number(r.id),
    instance: r.instance,
    agentId: r.agent_id,
    agentName: r.agent_name,
    prompt: r.prompt,
    status: r.status,
    resultText: r.result_text,
    runId: r.run_id,
    threadId: r.thread_id,
    durationMs: r.duration_ms == null ? null : Number(r.duration_ms),
    usage: r.usage,
    error: r.error,
    comparison: (r.comparison ?? null) as ComparisonDto | null,
    requirementId: r.requirement_id == null ? null : Number(r.requirement_id),
    projectId: r.project_id == null ? null : Number(r.project_id),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

interface SnapshotAgent { agentId?: string; name?: string; workspaceId?: string; region?: string }
/** REQ-2026-1560：仅加 export 供 findAgentEndpoints 返回类型引用（形状零变化，additive） */
export interface SnapshotEndpoint { agentId?: string; endpointId?: string; status?: string; authType?: string; internetUrl?: string; vpcUrl?: string; workspaceId?: string; region?: string }

/** 从实例快照定位智能体的可调用端点（优先公网 DEFAULT 端点）。
 *  workspaceId 传入时按 ws 标签消歧（多 ws 快照）；端点未带标签（过渡期旧快照）退化为现行为。
 *  HD-DRAFT-009 起导出：AI 帮写草稿链路复用（仅加 export，签名/行为零变化）。 */
export async function locateEndpoint(inst: string, agentId: string, workspaceId?: string): Promise<{ endpoint: SnapshotEndpoint; agentName: string }> {
  const snap = await getSnapshot(inst);
  const data = (snap?.data || {}) as { agents?: SnapshotAgent[]; endpoints?: SnapshotEndpoint[] };
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」');
  }
  // 多 ws 快照中同 agentId 多命中时，优先解析出的工作空间内的项
  const candidates = data.agents.filter(a => a.agentId === agentId);
  const agent = (workspaceId ? candidates.find(a => a.workspaceId === workspaceId) : undefined) ?? candidates[0];
  if (!agent) throw new AdapterError(`快照中不存在智能体 ${agentId}：请先同步或检查实例选择`);
  const eps = (data.endpoints || []).filter(e =>
    e.agentId === agentId && e.status === 'READY' &&
    (!workspaceId || !e.workspaceId || e.workspaceId === workspaceId));
  const endpoint = eps.find(e => e.internetUrl) || eps[0];
  if (!endpoint?.endpointId) {
    throw new AdapterError(`智能体「${agent.name}」没有就绪的服务端点：请在 AgentCore 控制台确认部署完成后再同步`);
  }
  if (!endpoint.internetUrl) {
    throw new AdapterError(`智能体「${agent.name}」端点未开公网入口：当前 BFF 无法直达 VPC 端点`);
  }
  return { endpoint, agentName: String(agent.name || agentId) };
}

/** REQ-2026-1560（additive 导出，locateEndpoint 本体零变化）：返回智能体在实例快照中的全部端点
 *  （不过滤 status），供 AI 帮写预检区分「端点正在部署（CREATING 等）」与「端点不存在（未创建/已删除）」。
 *  快照/agent 存在性检查、ws 消歧与端点 ws 过滤口径与 locateEndpoint 完全一致（逐字同式）；
 *  唯一差异是不含 status==='READY' 过滤——这正是本导出的目的（暴露中间态供分类）。 */
export async function findAgentEndpoints(inst: string, agentId: string, workspaceId?: string): Promise<{ agentName: string; endpoints: SnapshotEndpoint[] }> {
  const snap = await getSnapshot(inst);
  const data = (snap?.data || {}) as { agents?: SnapshotAgent[]; endpoints?: SnapshotEndpoint[] };
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」');
  }
  // 多 ws 快照中同 agentId 多命中时，优先解析出的工作空间内的项（与 locateEndpoint 同式）
  const candidates = data.agents.filter(a => a.agentId === agentId);
  const agent = (workspaceId ? candidates.find(a => a.workspaceId === workspaceId) : undefined) ?? candidates[0];
  if (!agent) throw new AdapterError(`快照中不存在智能体 ${agentId}：请先同步或检查实例选择`);
  const endpoints = (data.endpoints || []).filter(e =>
    e.agentId === agentId &&
    (!workspaceId || !e.workspaceId || e.workspaceId === workspaceId));
  return { agentName: String(agent.name || agentId), endpoints };
}

/** 已在执行的任务：任务记录 + 运行所需上下文（API Key 不在其中，运行时才取） */
export interface PreparedAgentTask {
  taskId: number;
  instance: string;
  agentId: string;
  agentName: string;
  prompt: string;
  threadId?: string;
  timeoutMs?: number;
  region: string;
  workspaceId: string;
  accessKeyId: string;
  accessKeySecret: string;
  /** STS 临时凭证 SecurityToken（ramRole 共享回落；仅内存流转，绝不落库/日志） */
  securityToken?: string;
  endpointId: string;
  endpointUrl: string;
  requirementId?: number;
  projectId?: number;
}

/**
 * 准备一次下发：校验集成与端点 → 落 running 任务记录 → 返回运行上下文。
 * 失败时不会留下 running 孤儿记录。
 */
export async function prepareAgentTask(opts: {
  agentId: string;
  prompt: string;
  instance?: string;
  threadId?: string;
  timeoutMs?: number;
  requirementId?: number;
  projectId?: number;
  /** REQ-2026-1545（设计 §2.2 自测补充，additive）：目标成员归属团队的工作空间/地域覆盖。
   *  仅项目下发分支消费；缺省 = 项目上下文首团队 ws（既有调用方行为逐字不变）。
   *  多团队跨工作空间时，单兵目标端点定位须用成员自身团队的 ws（byProject 恒首团队会 422） */
  workspaceId?: string;
  region?: string;
}): Promise<PreparedAgentTask> {
  assertNotDraining(); // 优雅停机中拒绝新下发（部署协调 P1）
  let inst = opts.instance?.trim() || 'agentcore';
  let region: string;
  let wsId: string;
  let accessKeyId: string;
  let accessKeySecret: string;
  let securityToken: string | undefined;
  if (opts.projectId != null) {
    // 项目下发：凭证/工作空间走项目上下文（团队 + 共享 AK/SK），实例名以项目绑定为准
    const rt = await resolveProjectAgentcoreRuntime(opts.projectId);
    inst = rt.instance;
    // REQ-2026-1545：目标团队 ws 覆盖（缺省回落项目上下文，凭证语义不变）
    region = opts.region?.trim() || rt.region;
    wsId = opts.workspaceId?.trim() || rt.workspaceId;
    accessKeyId = rt.ak;
    accessKeySecret = rt.sk;
    securityToken = rt.securityToken;
  } else {
    // 全局手动下发（无项目上下文）：byAgent 跨项目反查智能体所在团队推导 ws（HD-WS-004，不再读实例 config）；
    // 凭证 = 实例自有 → 共享回落；实例名以团队行为准（可纠正前端传入的实例名）
    const hit = await resolveAgentcoreWorkspace({ mode: 'byAgent', agentId: opts.agentId, instance: inst });
    inst = hit.instance;
    region = hit.region;
    wsId = hit.workspaceId;
    accessKeyId = hit.ak;
    accessKeySecret = hit.sk;
    securityToken = hit.securityToken;
  }

  const { endpoint, agentName } = await locateEndpoint(inst, opts.agentId, wsId);

  let row: { id: number } | undefined;
  try {
    // REQ-2026-1735（R2）：claim 即写归属 + 心跳（设计 §4.3）；off 回退档两列不写（保持 NULL，逐字现状 SQL）
    const podAware = config.recoveryPodAware;
    row = await queryOne<{ id: number }>(
      'INSERT INTO agent_task (instance, agent_id, agent_name, prompt, status, thread_id, requirement_id, project_id' +
      (podAware ? ', owner_pod, heartbeat_at' : '') + ') ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8' + (podAware ? ', $9, NOW()' : '') + ') RETURNING id',
      [inst, opts.agentId, agentName, opts.prompt, 'running', opts.threadId ?? null,
        opts.requirementId ?? null, opts.projectId ?? null,
        ...(podAware ? [getProcessIdentity().ownerPod] : [])]);
  } catch (e) {
    // 并发下发：部分唯一索引 uniq_agent_task_running_req 兜底拦截第二个 running 任务，
    // 把 23505 翻译成业务错误（422），避免落全局 500
    if ((e as { code?: string }).code === '23505' && opts.requirementId != null) {
      const running = await queryOne<{ id: number }>(
        'SELECT id FROM agent_task WHERE requirement_id = $1 AND status = $2', [opts.requirementId, 'running']);
      throw new AdapterError(`该需求已有执行中的任务（#${running?.id ?? '?'}），请等待完成后再下发`);
    }
    throw e;
  }

  return {
    // D-02：PG BIGINT 经 node-postgres 运行时返回 string，Number() 收敛为契约声明的 number
    // （与 AgentTaskDto.toDto 的 Number(r.id) 口径一致；/dispatch agent 模式响应 taskId 由此透传）
    taskId: Number(row!.id),
    instance: inst,
    agentId: opts.agentId,
    agentName,
    prompt: opts.prompt,
    threadId: opts.threadId,
    timeoutMs: opts.timeoutMs,
    region,
    workspaceId: wsId,
    accessKeyId,
    accessKeySecret,
    securityToken,
    endpointId: endpoint.endpointId!,
    endpointUrl: endpoint.internetUrl!,
    requirementId: opts.requirementId,
    projectId: opts.projectId,
  };
}

/** 执行已准备的下发：取端点 API Key（仅内存）→ AG-UI → 更新任务记录与事件流。
 *  全程登记为在途任务（部署协调 P1）：优雅停机时在宽限预算内等待收尾落库。 */
export async function runPreparedAgentTask(prep: PreparedAgentTask): Promise<AgentTaskDto> {
  return trackInflight(runPreparedAgentTaskInner(prep));
}

async function runPreparedAgentTaskInner(prep: PreparedAgentTask): Promise<AgentTaskDto> {
  let result: AgentTaskResult;
  // REQ-2026-1781：过程事件采集器（任务级；AGENT_TASK_EVENT_CAPTURE=off 时为空操作）
  const recorder = new AgentEventRecorder(prep.taskId);
  try {
    const key = await getEndpointApiKey(
      prep.region, prep.workspaceId, prep.endpointId, prep.accessKeyId, prep.accessKeySecret, prep.securityToken);
    result = await invokeAgentTask({
      endpointUrl: prep.endpointUrl,
      apiKey: key.apiKey,
      apiKeyName: key.apiKeyName,
      prompt: prep.prompt,
      threadId: prep.threadId,
      timeoutMs: prep.timeoutMs,
      onEvent: ev => recorder.push(ev),
    });
  } catch (e) {
    // REQ-2026-1781：超时/取消/连接失败也要把已收到的事件落库（先于终态 UPDATE；失败不阻塞回写）
    await recorder.finalize().catch(() => undefined);
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof AgentTaskTimeoutError) {
      // REQ-2026-1439：超时保留部分文本与真实耗时（显式 updated_at，UTC；partialText 为空写 NULL），
      // 与 agent_review 部分报告保留对账一致；其余错误路径行为不变
      await exec(
        'UPDATE agent_task SET status=$1, error=$2, result_text=$3, duration_ms=$4, updated_at=NOW() WHERE id=$5',
        ['error', msg, e.partialText || null, e.durationMs, prep.taskId]);
    } else {
      await exec(
        'UPDATE agent_task SET status=$1, error=$2, updated_at=NOW() WHERE id=$3',
        ['error', msg, prep.taskId]);
    }
    await logTaskEvent(prep.instance, prep.agentId, prep.agentName, prep.prompt, 'error', prep.taskId);
    throw e;   // rethrow 保持既有语义：同步路由 AdapterError→422，202 后台链路由上层兜底回写
  }

  // REQ-2026-1781：终态可见 ⇒ 已收到的事件已全部落库（或已计入丢弃）：finalize 先于终态 UPDATE；失败不阻塞回写
  await recorder.finalize().catch(() => undefined);
  // REQ-2026-1047：终态同一条 UPDATE 原子写入对比载荷（显式 updated_at，UTC）。
  // 仅 success 解析 result_text 末尾 heideng-comparison 围栏块；纯函数任何失败 → null，绝不阻塞任务完成。
  const comparison = result.ok ? parseComparisonFromText(result.text, 'solo') : null;
  await exec(
    'UPDATE agent_task SET status=$1, result_text=$2, run_id=$3, thread_id=$4, duration_ms=$5, usage=$6::jsonb, error=$7, comparison=$8::jsonb, updated_at=NOW() WHERE id=$9',
    [result.ok ? 'success' : 'error', result.text, result.runId, result.threadId,
      result.durationMs, JSON.stringify(result.usage ?? null), result.error,
      comparison == null ? null : JSON.stringify(comparison), prep.taskId]);
  await logTaskEvent(prep.instance, prep.agentId, prep.agentName, prep.prompt, result.ok ? 'success' : 'error', prep.taskId);

  const done = await queryOne<TaskRow>('SELECT * FROM agent_task WHERE id=$1', [prep.taskId]);
  return toDto(done!);
}

/** 下发任务：同步等待 AG-UI 运行完成（长任务可调 timeoutMs），全程落任务记录。
 *  projectId 可选：带项目上下文走 byProject（团队推导）；不带走 byAgent（HD-WS-004）。 */
export async function dispatchAgentTask(opts: {
  agentId: string;
  prompt: string;
  instance?: string;
  threadId?: string;
  timeoutMs?: number;
  projectId?: number;
}): Promise<AgentTaskDto> {
  const prep = await prepareAgentTask(opts);
  return await runPreparedAgentTask(prep);
}

/** 任务结果进事件流（与 Jenkins/GitLab 事件同表，总览/流水线页可见） */
async function logTaskEvent(inst: string, agentId: string, agentName: string, prompt: string, status: string, taskId: number): Promise<void> {
  await recordEvent({
    source: 'agentcore',
    eventType: 'task',
    refKey: `${inst}:agent:${agentId}`,
    title: `${agentName} 任务${status === 'success' ? '完成' : '失败'}：${prompt.slice(0, 60)}`,
    status,
    buildNo: null,
    durationMs: null,
    payload: { taskId, agentId, instance: inst },
    occurredAt: new Date(),
  }).catch(() => undefined);
}

/** 任务记录查询（最新在前；可按实例/智能体/需求过滤） */
export async function listAgentTasks(opts: {
  instance?: string; agentId?: string; requirementId?: number; limit?: number;
}): Promise<AgentTaskDto[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (opts.instance) { params.push(opts.instance); where.push(`instance=$${params.length}`); }
  if (opts.agentId) { params.push(opts.agentId); where.push(`agent_id=$${params.length}`); }
  if (opts.requirementId != null) { params.push(opts.requirementId); where.push(`requirement_id=$${params.length}`); }
  params.push(Math.min(opts.limit ?? 20, 100));
  const sql = 'SELECT * FROM agent_task' + (where.length ? ' WHERE ' + where.join(' AND ') : '') +
    ` ORDER BY id DESC LIMIT $${params.length}`;
  const rows = await query<TaskRow>(sql, params);
  return rows.map(toDto);
}

/** 单条任务记录（需求详情轮询用） */
export async function getAgentTask(id: number): Promise<AgentTaskDto | null> {
  const row = await queryOne<TaskRow>('SELECT * FROM agent_task WHERE id=$1', [id]);
  return row ? toDto(row) : null;
}

/**
 * 孤儿任务修复（REQ-2026-1735 R2 Pod 化，设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §5）：
 * - scope='stale'（启动补偿/周期收敛）：只收敛「owner_pod 非本进程且心跳超时」或「owner_pod NULL 历史遗留」；
 *   本进程在途行不得误杀（谓词显式排除）。
 * - scope='own'（排水末尾自收敛，设计 §7.2）：只收敛本进程名下仍在途的行（进程即将退出，保持 Recreate 等价）。
 * - off 回退档：scope='stale' 逐字旧全局无条件 UPDATE；scope='own' no-op。
 * 收敛事件每条恰 1 次：条件 UPDATE + RETURNING 唯一事件源，并发调用败者零 RETURNING 零事件（设计 §5.3）。
 */
export async function recoverStaleTasks(scope: RecoveryScope = 'stale'): Promise<number> {
  const reasons = RECOVERY_REASONS.task;
  let sql: string;
  let params: unknown[];
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0; // off 无排水自收敛（逐字现状：遗留行由下次启动全局收敛）
    sql = 'UPDATE agent_task SET status=$1, error=$2, updated_at=NOW() WHERE status=$3 RETURNING id, requirement_id, owner_pod';
    params = ['error', reasons.legacy, 'running'];
  } else {
    const ctx = recoveryContext();
    params = scope === 'own' ? [reasons.drain] : [reasons.legacy, reasons.timeout];
    const where = scope === 'own'
      ? ownLeftoversWhere(ctx, 'status', 'running', params)
      : staleOwnerWhere(ctx, 'status', 'running', params);
    // NULL 历史遗留分支沿用既有文案；超时分支新文案（CASE 一条 UPDATE 携带两种原因，设计 §5.2）
    const errorExpr = scope === 'own' ? '$1' : 'CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END';
    sql = `UPDATE agent_task SET status='error', error=${errorExpr}, updated_at=NOW() WHERE ${where.sql} RETURNING id, requirement_id, owner_pod`;
  }
  const rows = await query<{ id: number; requirement_id: number | null; owner_pod: string | null }>(sql, params);
  // 部署协调 P1：中断原因写入需求时间线，详情页可见、可人工重新下发（不自动重跑有副作用的任务）
  for (const r of rows) {
    if (r.requirement_id != null) {
      await addRequirementEvent(r.requirement_id, 'agent_error', null,
        taskTimelineMessage(Number(r.id), scope, r.owner_pod), { taskId: Number(r.id) }).catch(() => undefined);
      // REQ-2026-1508 H8：重启中断的单兵执行历史收敛 failed（与 agent_task.status='error' 同口径；
      // 函数级运行期引用，同 addRequirementEvent 既有双向 import 先例，无 TDZ 风险）
      await finishExecution(Number(r.requirement_id), 'solo', String(r.id), 'failed');
      // REQ-2026-1569（B10）：multi 轮次失败收敛（G3 + round_failed 事件；single 只读 SELECT 后返回，零写点）
      await convergeRoundFailed(Number(r.requirement_id), String(r.id)).catch(() => undefined);
    }
  }
  return rows.length;
}

/** 运行时长硬上限（HD-BUG-005 口径延续，REQ-2026-1439 对齐）：全链路最大超时 = 复盘硬上限
 *  REVIEW_TIMEOUT_MAX_MS（30 分钟）+ 5 分钟宽限 = 35 分钟，与复盘上限常量同源联动，杜绝口径漂移。
 *  AG-UI 调用自带 AbortSignal.timeout（正常路径必然先于守护触发），但信号失效/进程异常时仍可能悬挂，
 *  此守卫兜底收敛；复盘任务（requirement_id=NULL）不再被 15 分钟旧口径误杀。 */
const MAX_RUN_MS = REVIEW_TIMEOUT_MAX_MS + 5 * 60 * 1000;
/** 守护文案用分钟数（从常量推导，替换硬编码） */
const MAX_RUN_MINUTES = MAX_RUN_MS / 60000;

/**
 * 最大运行时长守卫：把超过硬上限仍 running 的任务标记为 error（含需求时间线回写）。
 * 由 30s 队列轮询（pollQueueOnce）挂载调用，不新增定时器；与 recoverStaleTasks（启动时）互补。
 */
export async function guardStaleRunningTasks(): Promise<number> {
  const rows = await query<{ id: number; requirement_id: number | null }>(
    `UPDATE agent_task SET status='error', error='超过最大运行时长（${MAX_RUN_MINUTES} 分钟），已由守护标记中断', updated_at=NOW() ` +
    'WHERE status=\'running\' AND created_at < NOW() - make_interval(secs => $1) RETURNING id, requirement_id',
    [MAX_RUN_MS / 1000]);
  for (const r of rows) {
    if (r.requirement_id != null) {
      await addRequirementEvent(r.requirement_id, 'agent_error', null,
        `任务 #${r.id} 超过最大运行时长（${MAX_RUN_MINUTES} 分钟），已标记中断`, { taskId: r.id }).catch(() => undefined);
      // REQ-2026-1508 H8：超时守护中断的单兵执行历史收敛 failed（守卫 UPDATE 幂等）
      await finishExecution(Number(r.requirement_id), 'solo', String(r.id), 'failed');
      // REQ-2026-1569（B10）：multi 轮次失败收敛（G3；轮次 failed 可重试，不增轮号；single 零写点）
      await convergeRoundFailed(Number(r.requirement_id), String(r.id)).catch(() => undefined);
    }
  }
  return rows.length;
}