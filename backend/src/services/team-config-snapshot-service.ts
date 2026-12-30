/**
 * REQ-2026-1770（产线观测 E01）：团队配置快照服务。
 *
 * 职责：在「绑定实际团队任务」的三类事件（下发 dispatch / 续轮 continue / 重试 retry）处，
 * 把当时生效的团队配置留存为不可变快照（team_config_snapshot 表）；提供强制 projectId 过滤的只读查询。
 *
 * 关键契约（需求描述 a–e 与 AC1–AC9/AC11/AC12 的后端落点）：
 * - 采集挂点：sendRequirementToTeam 绑定成功后（三类事件共用该绑定点，fire-and-forget，见该文件挂点注释）；
 *   运行时观测挂点：queue-monitor.monitorHeadInner 已取 getTeamTask 快照后（零新增上游调用）。
 * - source：config_declared = 绑定时读到的配置声明（本地团队行成员 + 平台 agent 配置投影）；
 *   runtime_observed = 团队任务运行期实际观测到的成员/团队（task.assignedTo / subTasks 指派）。
 *   同一绑定两类来源并存两条，binding_event_key 以 ':<source>' 后缀可辨（五元组唯一约束逐字按需求口径）。
 * - 幂等：(requirement_id, round_no, attempt_no, team_task_id, binding_event_key) DB 唯一约束
 *   （uniq_tcs_binding）+ ON CONFLICT DO NOTHING；重复事件返回既有记录，不产生重复行。
 * - version_mix：同一次绑定内同一 Skill 名解析出多个不同版本引用 → true 并保存冲突集合；单版本 → false。
 * - 诚实缺省：字段只在有证据时写值，无证据写 NULL；读路径只查快照表，绝不回退当前配置（AC6）。
 * - 失败不阻塞：采集全程 try/catch + 结构化日志（logSnapshotFailure），异常不上抛、不影响下发/监控链路
 *   （沿用 requirement-service buildPipelineContext「读取失败不阻塞下发」约定）。
 * - 敏感信息红线：只存版本引用（name@version 口径与 assets/js/views-agent-teams.js:176-181 逐条等价）、
 *   instruction 的 SHA-256 哈希（不存提示词全文）与长度受限的脱敏权限摘要；绝不落任何凭证值。
 * - 范围（AC11）：仅配置快照采集/留存/只读查询；不做执行统计/单次分析/团队汇总/职责分析/版本对比。
 */

import { query, queryOne } from '../db/pool';
import { getProjectAgentConfig } from './agent-team-service';
import type { AgentConfigDetail } from '../adapters/agentcore';

/* ---------------- 类型 ---------------- */

export type SnapshotSource = 'config_declared' | 'runtime_observed';
export type BindingEvent = 'dispatch' | 'continue' | 'retry';

/** 成员稳定 ID + 角色（agent 稳定 ID = agentId；human 稳定 ID = userId） */
export interface SnapshotMember { id: string; name: string; role: string; kind: 'agent' | 'human' }
export interface SnapshotModelItem { agentId: string; modelName: string }
/** Prompt 版本引用 = instruction 全文 SHA-256（REQ-2026-1726 写回基线同口径；不存全文） */
export interface SnapshotPromptRef { agentId: string; ref: string }
/** Skill 版本引用 = skillVersionRef 口径（views-agent-teams.js:176-181 后端等价） */
export interface SnapshotSkillRef { agentId: string; skill: string; ref: string }
export interface VersionConflict { skill: string; refs: string[] }

export interface TeamConfigSnapshotDto {
  id: number;
  projectId: number;
  requirementId: number;
  roundNo: number;
  attemptNo: number;
  teamTaskId: string;
  bindingEventKey: string;
  bindingEvent: BindingEvent;
  teamId: string | null;
  teamName: string | null;
  members: SnapshotMember[] | null;
  model: SnapshotModelItem[] | null;
  promptRefs: SnapshotPromptRef[] | null;
  skillRefs: SnapshotSkillRef[] | null;
  permissionDigest: string | null;
  source: SnapshotSource;
  versionMix: boolean;
  versionConflicts: VersionConflict[] | null;
  capturedAt: string;
}

/** 表行（BIGINT/INT 经 node-postgres 运行时可能为 string，消费点 Number() 收敛） */
interface SnapshotRow {
  id: number; project_id: number; requirement_id: number; round_no: number; attempt_no: number;
  team_task_id: string; binding_event_key: string; binding_event: string;
  team_id: string | null; team_name: string | null;
  members: SnapshotMember[] | null; model: SnapshotModelItem[] | null;
  prompt_refs: SnapshotPromptRef[] | null; skill_refs: SnapshotSkillRef[] | null;
  permission_digest: string | null; source: string;
  version_mix: boolean; version_conflicts: VersionConflict[] | null;
  captured_at: string; created_at: string; updated_at: string;
}

function toDto(r: SnapshotRow): TeamConfigSnapshotDto {
  return {
    id: Number(r.id),
    projectId: Number(r.project_id),
    requirementId: Number(r.requirement_id),
    roundNo: Number(r.round_no),
    attemptNo: Number(r.attempt_no),
    teamTaskId: r.team_task_id,
    bindingEventKey: r.binding_event_key,
    bindingEvent: r.binding_event as BindingEvent,
    teamId: r.team_id ?? null,
    teamName: r.team_name ?? null,
    members: r.members ?? null,
    model: r.model ?? null,
    promptRefs: r.prompt_refs ?? null,
    skillRefs: r.skill_refs ?? null,
    permissionDigest: r.permission_digest ?? null,
    source: r.source as SnapshotSource,
    versionMix: r.version_mix === true,
    versionConflicts: r.version_conflicts ?? null,
    capturedAt: new Date(r.captured_at).toISOString(),
  };
}

/* ---------------- 纯函数口径（可独立单测） ---------------- */

/** Skill 版本引用显示口径——与 assets/js/views-agent-teams.js:176-181 skillVersionLabel 逐条等价：
 *  1. versionSelector 非空 → name@{value}；2. 仅旧版 version 非空 → name@{version}；
 *  3. STATIC → 仅 name；4. REFERENCE 且两者皆缺 → name@latest（平台 documented 缺省语义）。 */
export function skillVersionRef(s: {
  name: string;
  version?: string | null;
  sourceType?: string | null;
  versionSelector?: { type?: string; value?: string } | null;
}): string {
  if (s.versionSelector && s.versionSelector.value) return s.name + '@' + s.versionSelector.value;
  if (s.version) return s.name + '@' + s.version;
  if (s.sourceType === 'STATIC') return s.name;
  return s.name + '@latest';
}

/** 绑定事件分类（轮次语义沿用 requirement-round-service，不新造编号）：
 *  绑定前最新轮 failed → retry（G1 重试复用当前轮 attempt+1）；
 *  最新轮 pending 且 round_no>1 → continue（续轮创建新轮）；其余 → dispatch。
 *  无轮次行（single）：队列 attempt>1 → retry，否则 dispatch。 */
export function classifyBindingEvent(
  preBindRound: { status: string; round_no: number } | null | undefined,
  queueAttempt: number,
): BindingEvent {
  if (preBindRound) {
    if (preBindRound.status === 'failed') return 'retry';
    if (Number(preBindRound.round_no) > 1) return 'continue';
    return 'dispatch';
  }
  return queueAttempt > 1 ? 'retry' : 'dispatch';
}

/** version_mix 判定：同一次绑定内同一 Skill 名解析出多个不同版本引用 → 混合 + 冲突集合（确定性排序）。
 *  不同 Skill 各自单版本、或不同成员各自不同 Skill 均不构成混合。 */
export function detectVersionMix(refs: SnapshotSkillRef[]): { mix: boolean; conflicts: VersionConflict[] } {
  const bySkill = new Map<string, Set<string>>();
  for (const r of refs) {
    if (!bySkill.has(r.skill)) bySkill.set(r.skill, new Set());
    bySkill.get(r.skill)!.add(r.ref);
  }
  const conflicts: VersionConflict[] = [];
  for (const [skill, set] of [...bySkill.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (set.size > 1) conflicts.push({ skill, refs: [...set].sort() });
  }
  return { mix: conflicts.length > 0, conflicts };
}

/** 脱敏权限摘要（mcp-host-service.check「只存非敏感摘要」同范式）：
 *  仅 kind + MCP 名称清单 + Skill 计数，绝不携带凭证/提示词/环境变量；长度受限 ≤500 字符。
 *  无任何配置证据 → null（不造数）。 */
export function buildPermissionDigest(details: Array<{ agentId: string; detail: AgentConfigDetail }>): string | null {
  if (!details.length) return null;
  const parts = details
    .slice()
    .sort((a, b) => a.agentId.localeCompare(b.agentId))
    .map(({ agentId, detail }) => {
      const mcpNames = [...new Set([
        ...detail.mcp.tools.map(t => t.name),
        ...detail.mcp.customServers.map(s => s.name),
      ])].sort();
      return `${agentId}:${detail.kind}:mcp=${mcpNames.join('|') || '-'}:skills=${detail.skills.items.length}`;
    });
  const text = parts.join(';');
  return text.length > 500 ? text.slice(0, 500) : text;
}

/* ---------------- 结构化失败日志（AC7：可检索、不阻塞、不含敏感值） ---------------- */

export function logSnapshotFailure(source: SnapshotSource, requirementId: number, taskId: string, e: unknown): void {
  const msg = e instanceof Error ? e.message : String(e);
  console.warn('[team-config-snapshot] 快照采集失败（不阻塞下发/监控）', JSON.stringify({
    source, requirementId, teamTaskId: taskId, error: msg.slice(0, 200),
  }));
}

/* ---------------- 幂等写入（五元组唯一约束；重复事件返回既有记录） ---------------- */

interface InsertInput {
  projectId: number; requirementId: number; roundNo: number; attemptNo: number;
  teamTaskId: string; bindingEvent: BindingEvent; source: SnapshotSource;
  teamId: string | null; teamName: string | null;
  members: SnapshotMember[] | null; model: SnapshotModelItem[] | null;
  promptRefs: SnapshotPromptRef[] | null; skillRefs: SnapshotSkillRef[] | null;
  permissionDigest: string | null; versionMix: boolean; versionConflicts: VersionConflict[] | null;
}

async function insertSnapshot(input: InsertInput): Promise<TeamConfigSnapshotDto> {
  const bindingEventKey = `${input.bindingEvent}:${input.source}`;
  const params = [
    input.projectId, input.requirementId, input.roundNo, input.attemptNo, input.teamTaskId,
    bindingEventKey, input.bindingEvent, input.teamId, input.teamName,
    input.members ? JSON.stringify(input.members) : null,
    input.model ? JSON.stringify(input.model) : null,
    input.promptRefs ? JSON.stringify(input.promptRefs) : null,
    input.skillRefs ? JSON.stringify(input.skillRefs) : null,
    input.permissionDigest, input.source, input.versionMix,
    input.versionConflicts ? JSON.stringify(input.versionConflicts) : null,
  ];
  const inserted = await queryOne<SnapshotRow>(
    'INSERT INTO team_config_snapshot (project_id, requirement_id, round_no, attempt_no, team_task_id, ' +
    'binding_event_key, binding_event, team_id, team_name, members, model, prompt_refs, skill_refs, ' +
    'permission_digest, source, version_mix, version_conflicts, captured_at, updated_at) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13::jsonb,$14,$15,$16,$17::jsonb,NOW(),NOW()) ' +
    'ON CONFLICT ON CONSTRAINT uniq_tcs_binding DO NOTHING RETURNING *',
    params);
  if (inserted) return toDto(inserted);
  // 重复事件：唯一约束命中 → 回读既有记录返回（AC3：接口重复调用返回既有记录，记录数恒为 1）
  const existing = await queryOne<SnapshotRow>(
    'SELECT * FROM team_config_snapshot WHERE requirement_id = $1 AND round_no = $2 AND attempt_no = $3 ' +
    'AND team_task_id = $4 AND binding_event_key = $5',
    [input.requirementId, input.roundNo, input.attemptNo, input.teamTaskId, bindingEventKey]);
  if (!existing) throw new Error('快照唯一约束命中但回读为空（并发删除？）');
  return toDto(existing);
}

/* ---------------- 配置声明采集（绑定成功后 fire-and-forget 调用；内部吞异常 + 结构化日志） ---------------- */

/** 配置拉取器（默认 getProjectAgentConfig；测试可注入替身） */
export type ConfigLoader = (agentId: string) => Promise<AgentConfigDetail>;

const CONFIG_CONCURRENCY = 3;
const CONFIG_AGENT_TIMEOUT_MS = 10_000;
const CONFIG_BUDGET_MS = 20_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`配置拉取超时（${ms}ms）`)), ms);
    p.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

export async function captureDeclaredAtBinding(input: {
  projectId: number;
  requirementId: number;
  taskId: string;
  team: {
    teamId: string; teamName: string;
    members: {
      agents?: Array<{ agentId: string; name: string; teamRole: string }>;
      users?: Array<{ userId: string; name: string }>;
    };
  };
  /** 绑定前最新轮（sendRequirementToTeam 已点查的同一行；single 无轮次行 → null） */
  preBindRound: { status: string; round_no: number } | null;
  /** 队列尝试次数（HD-BUG-008 幂等键同源） */
  queueAttempt: number;
  configLoader?: ConfigLoader;
}): Promise<TeamConfigSnapshotDto | null> {
  try {
    const bindingEvent = classifyBindingEvent(input.preBindRound, input.queueAttempt);
    // 轮次/尝试权威值：绑定后的轮次行（G1 已 attempt+1）；single 无轮次行 → roundNo=1 + 队列 attempt
    const round = await queryOne<{ round_no: number; attempt: number }>(
      'SELECT round_no, attempt FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
      [input.requirementId, input.taskId]);
    const roundNo = round ? Number(round.round_no) : 1;
    const attemptNo = round ? Math.max(1, Number(round.attempt)) : Math.max(1, input.queueAttempt);

    // 成员稳定 ID + 角色（本地团队行 = 配置声明证据；LEADER→leader / WORKER→worker / human）
    const agents = input.team.members.agents ?? [];
    const users = input.team.members.users ?? [];
    const members: SnapshotMember[] = [
      ...agents.map(a => ({ id: a.agentId, name: a.name, role: a.teamRole === 'LEADER' ? 'leader' : 'worker', kind: 'agent' as const })),
      ...users.map(u => ({ id: u.userId, name: u.name, role: 'human', kind: 'human' as const })),
    ];

    // 平台配置投影（并发 ≤3、单 agent 10s、总预算 20s；单成员失败 → 该成员证据缺失，不阻塞其余）
    const loader: ConfigLoader = input.configLoader
      ?? (agentId => getProjectAgentConfig(input.projectId, input.team.teamId, agentId));
    const details: Array<{ agentId: string; detail: AgentConfigDetail }> = [];
    const deadline = Date.now() + CONFIG_BUDGET_MS;
    const pending = agents.slice();
    async function worker(): Promise<void> {
      while (pending.length) {
        const a = pending.shift()!;
        if (Date.now() > deadline) continue;
        try {
          const detail = await withTimeout(loader(a.agentId), CONFIG_AGENT_TIMEOUT_MS);
          details.push({ agentId: a.agentId, detail });
        } catch { /* 无证据 → 该成员 model/prompt/skill 缺省 NULL（诚实缺省，不造数） */ }
      }
    }
    await Promise.all(Array.from({ length: Math.min(CONFIG_CONCURRENCY, Math.max(1, pending.length)) }, () => worker()));
    details.sort((a, b) => a.agentId.localeCompare(b.agentId));

    const model: SnapshotModelItem[] = details
      .filter(d => d.detail.model?.modelName)
      .map(d => ({ agentId: d.agentId, modelName: d.detail.model!.modelName }));
    const promptRefs: SnapshotPromptRef[] = details.map(d => ({ agentId: d.agentId, ref: d.detail.instructionHash }));
    const skillRefs: SnapshotSkillRef[] = details.flatMap(d =>
      d.detail.skills.state === 'ok'
        ? d.detail.skills.items.map(s => ({ agentId: d.agentId, skill: s.name, ref: skillVersionRef(s) }))
        : []);
    const { mix, conflicts } = detectVersionMix(skillRefs);

    return await insertSnapshot({
      projectId: input.projectId, requirementId: input.requirementId, roundNo, attemptNo,
      teamTaskId: input.taskId, bindingEvent, source: 'config_declared',
      teamId: input.team.teamId, teamName: input.team.teamName,
      members: members.length ? members : null,
      model: model.length ? model : null,
      promptRefs: promptRefs.length ? promptRefs : null,
      skillRefs: skillRefs.length ? skillRefs : null,
      permissionDigest: buildPermissionDigest(details),
      versionMix: mix, versionConflicts: mix ? conflicts : null,
    });
  } catch (e) {
    logSnapshotFailure('config_declared', input.requirementId, input.taskId, e);
    return null;
  }
}

/* ---------------- 运行时观测采集（monitorHead 已取 task 快照后调用；零新增上游调用） ---------------- */

/** 进程级去重：已落库的 taskId 不再重复 INSERT（DB 唯一约束仍是权威；30s 轮询零重复写） */
const runtimeCaptured = new Set<string>();
/** 测试钩子：清空进程级去重缓存 */
export function resetRuntimeSnapshotCache(): void { runtimeCaptured.clear(); }

/** Matrix userId → 稳定 ID（@localpart:domain → localpart；非字符串/空 → null） */
function stableIdOf(userId: unknown): string | null {
  if (typeof userId !== 'string' || !userId) return null;
  const local = userId.replace(/^@/, '').split(':')[0];
  return local || null;
}

/** 从任务快照提取实际观测成员（顶层 assignedTo + 子任务 assignedTo；去重保序） */
export function extractObservedMembers(task: Record<string, unknown>): SnapshotMember[] {
  const out: SnapshotMember[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const m = raw as Record<string, unknown>;
    const id = stableIdOf(m.userId);
    if (!id || seen.has(id)) return;
    seen.add(id);
    const assigneeType = typeof m.assigneeType === 'string' ? m.assigneeType : '';
    const role = assigneeType === 'leader' || assigneeType === 'worker' || assigneeType === 'human'
      ? assigneeType : 'unknown';
    out.push({
      id, name: typeof m.displayName === 'string' ? m.displayName : id, role,
      kind: role === 'human' ? 'human' : 'agent',
    });
  };
  push(task.assignedTo);
  if (Array.isArray(task.subTasks)) {
    for (const st of task.subTasks) {
      if (st && typeof st === 'object') push((st as Record<string, unknown>).assignedTo);
    }
  }
  return out;
}

export async function captureRuntimeObserved(input: {
  projectId: number; requirementId: number; taskId: string;
  /** monitorHead 本轮已取的 getTeamTask 快照（task 原始对象） */
  task: Record<string, unknown>;
}): Promise<TeamConfigSnapshotDto | null> {
  if (runtimeCaptured.has(input.taskId)) return null;
  try {
    // 轮次/尝试/事件分类：以已落库轮次行为权威（attempt>1=重试；round_no>1=续轮）；
    // single 无轮次行 → 执行历史行 attempt；均无 → 1/1 dispatch
    const round = await queryOne<{ round_no: number; attempt: number }>(
      'SELECT round_no, attempt FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2',
      [input.requirementId, input.taskId]);
    let roundNo = 1;
    let attemptNo = 1;
    let bindingEvent: BindingEvent = 'dispatch';
    if (round) {
      roundNo = Number(round.round_no);
      attemptNo = Math.max(1, Number(round.attempt));
      bindingEvent = attemptNo > 1 ? 'retry' : (roundNo > 1 ? 'continue' : 'dispatch');
    } else {
      const execRow = await queryOne<{ attempt: number }>(
        "SELECT attempt FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
        [input.requirementId, input.taskId]);
      attemptNo = Math.max(1, Number(execRow?.attempt ?? 1));
      bindingEvent = attemptNo > 1 ? 'retry' : 'dispatch';
    }

    const members = extractObservedMembers(input.task);
    // teamId（tm-… 注册 id）任务快照不可观测 → NULL；teamName 取任务体 teamId 键（创建时 = 团队名）
    const teamName = typeof input.task.teamId === 'string' && input.task.teamId ? input.task.teamId : null;

    const dto = await insertSnapshot({
      projectId: input.projectId, requirementId: input.requirementId, roundNo, attemptNo,
      teamTaskId: input.taskId, bindingEvent, source: 'runtime_observed',
      teamId: null, teamName,
      members: members.length ? members : null,
      // 模型/Prompt/Skill 版本/权限摘要在任务快照中不可观测 → NULL（诚实缺省，绝不读当前配置回填）
      model: null, promptRefs: null, skillRefs: null, permissionDigest: null,
      versionMix: false, versionConflicts: null,
    });
    runtimeCaptured.add(input.taskId);
    return dto;
  } catch (e) {
    logSnapshotFailure('runtime_observed', input.requirementId, input.taskId, e);
    return null;
  }
}

/* ---------------- 只读查询（AC6/AC9：只查快照表、强制 projectId、禁止回退当前配置） ---------------- */

export async function listTeamConfigSnapshots(
  projectId: number,
  filters: { requirementId?: number; roundNo?: number; teamTaskId?: string; source?: SnapshotSource } = {},
): Promise<TeamConfigSnapshotDto[]> {
  const where = ['project_id = $1'];
  const params: unknown[] = [projectId];
  if (filters.requirementId != null) { params.push(filters.requirementId); where.push(`requirement_id = $${params.length}`); }
  if (filters.roundNo != null) { params.push(filters.roundNo); where.push(`round_no = $${params.length}`); }
  if (filters.teamTaskId != null) { params.push(filters.teamTaskId); where.push(`team_task_id = $${params.length}`); }
  if (filters.source != null) { params.push(filters.source); where.push(`source = $${params.length}`); }
  const rows = await query<SnapshotRow>(
    'SELECT * FROM team_config_snapshot WHERE ' + where.join(' AND ') +
    ' ORDER BY requirement_id ASC, round_no ASC, attempt_no ASC, id ASC',
    params);
  return rows.map(toDto);
}