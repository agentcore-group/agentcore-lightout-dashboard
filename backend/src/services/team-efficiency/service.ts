// REQ-2026-1773（产线观测 E04）：项目级团队效能聚合服务（GET /api/stats/team-efficiency 与 /samples）。
// 设计契约：docs/design/2026-12-28-req-2026-1773-team-efficiency.md。
// 样本口径单一事实源：loadWindowDataset + computeRequirementFacts + computeTabValues 逐字复用
// delivery-insight（完成需求集 = completed_at 半开窗 + status done，一需求一行，含全部尝试/轮次；
// team 过滤在 winning 归属后应用）。P90/首次通过率(=首次执行完成率 once)/Token 中位数与交付概览同式同值。
// 纯 DB 只读聚合（恒定 SQL、零远程零写入零 DDL），不产生 AdapterError/422；
// aggregateTeamEfficiency/buildRoleEvidence/buildSampleRows 为纯函数，node:test 以合成数据集直接覆盖。
// 项目隔离：样本 id 集来自 SQL_COMPLETED 的 project_id=$1 过滤；角色证据批量查询仅消费该 id 集，
// 越权样本结构性不进入列表与任何聚合值（delivery-insight 批量 ANY 同范式）。

import { query } from '../../db/pool';
import type { CompletedReqRow, ExecRow, WindowDataset } from '../delivery-insight/rows';
import { loadWindowDataset, loadWindowTeams, normalizeRowDates } from '../delivery-insight/store';
import { computeTabValues } from '../delivery-insight/delivery-service';
import { classifyExecs, DAY_MS, median, mergeTeams, sumIntervals, unionIntervals } from '../delivery-insight/metrics';
import type { TeamRef } from '../delivery-insight/contract';
import {
  CARD_DEFINITIONS, ROLE_NOTE, ROLE_USAGE_UNAVAILABLE_REASON, TRACE_NOTE,
  TEAM_EFFICIENCY_DEFAULT_DAYS,
  type SampleMetric, type TeamEfficiencyCard, type TeamEfficiencyEvidenceRef,
  type TeamEfficiencyResp, type TeamEfficiencyRoleRow, type TeamEfficiencySampleRow,
  type TeamEfficiencySamplesResp,
} from './contract';
import { SQL_ROLE_STAGE_EVENTS, SQL_ROUND_REFS, SQL_TEAM_MEMBERS } from './sql';

/* ---------------- 原始 DB 行类型（与 init.sql 既有列一一对应；bigint 字符串消费点 Number() 归一） ---------------- */

/** 角色阶段事件行（requirement_event：agent_task_stage；payload 仅消费白名单键） */
export interface RoleStageEventRow {
  requirement_id: string;
  payload: { agentRole?: unknown; agentName?: unknown; taskId?: unknown } | null;
  created_at: string;
}

/** 轮次参与人引用行（requirement_execution_round.deliverable_refs，REQ-2026-1604 收敛持久化） */
export interface RoundRefRow {
  requirement_id: string;
  round_no: number;
  task_id: string | null;
  team_name: string | null;
  deliverable_refs: { participants?: unknown } | null;
}

/** 导入团队成员快照行（members 仅岗位快照；凭证列绝不 SELECT/回显） */
export interface TeamMemberRow {
  id: string;
  team_name: string;
  members: { agents?: { agentId?: unknown; name?: unknown; role?: unknown }[] } | null;
}

/* ---------------- 缺省归一（E04 默认近 30 天；先归一再校验，路由层 tokenOverviewRange 复用） ---------------- */

export function normalizeTeamEfficiencyWindow(q: { since?: string; until?: string }, now: Date): { since: Date; until: Date } {
  const until = q.until ? new Date(q.until) : now;
  const since = q.since ? new Date(q.since) : new Date(until.getTime() - TEAM_EFFICIENCY_DEFAULT_DAYS * DAY_MS);
  return { since, until };
}

/* ---------------- 角色证据（纯函数） ---------------- */

/** 角色参与证据：byRole=role→reqId→taskId 集；activeMinutes=role→reqId→处理区间并集分钟；
 *  refsByRole=role→证据引用（completed_at 降序 ≤10，供前端轮次定位） */
export interface RoleEvidence {
  byRole: Map<string, Map<number, Set<string>>>;
  activeMinutes: Map<string, Map<number, number>>;
  refsByRole: Map<string, TeamEfficiencyEvidenceRef[]>;
}

interface AgentRoleIndex {
  byAgentId: Map<string, string>;
  byName: Map<string, string>;
}

/** 团队快照岗位角色索引（agents 数组序首个非空 role 生效；同名/同 id 多团队取导入序首行，确定性） */
function buildAgentIndex(rows: TeamMemberRow[]): { global: AgentRoleIndex; byTeam: Map<string, AgentRoleIndex> } {
  const global: AgentRoleIndex = { byAgentId: new Map(), byName: new Map() };
  const byTeam = new Map<string, AgentRoleIndex>();
  for (const row of rows) {
    const idx: AgentRoleIndex = { byAgentId: new Map(), byName: new Map() };
    for (const a of row.members?.agents ?? []) {
      const role = typeof a?.role === 'string' ? a.role.trim() : '';
      if (!role) continue;
      const agentId = typeof a?.agentId === 'string' ? a.agentId : '';
      const name = typeof a?.name === 'string' ? a.name.trim() : '';
      if (agentId) {
        if (!idx.byAgentId.has(agentId)) idx.byAgentId.set(agentId, role);
        if (!global.byAgentId.has(agentId)) global.byAgentId.set(agentId, role);
      }
      if (name) {
        if (!idx.byName.has(name)) idx.byName.set(name, role);
        if (!global.byName.has(name)) global.byName.set(name, role);
      }
    }
    byTeam.set(row.team_name, idx);
  }
  return { global, byTeam };
}

/** 参与人 → 岗位角色（轮次团队快照优先 → 全局索引回落；agentId 优先、name 退化，loadTeamContext 同口径）；
 *  无法映射 → null（不造数） */
function participantRole(
  p: { name?: unknown; agentId?: unknown }, roundTeamName: string | null,
  index: { global: AgentRoleIndex; byTeam: Map<string, AgentRoleIndex> },
): string | null {
  const agentId = typeof p.agentId === 'string' ? p.agentId : '';
  const name = typeof p.name === 'string' ? p.name.trim() : '';
  const teamIdx = roundTeamName ? index.byTeam.get(roundTeamName) : undefined;
  if (agentId) {
    const r = teamIdx?.byAgentId.get(agentId) ?? index.global.byAgentId.get(agentId);
    if (r) return r;
  }
  if (name) {
    const r = teamIdx?.byName.get(name) ?? index.global.byName.get(name);
    if (r) return r;
  }
  return null;
}

/** 角色证据构造：阶段事件（参与执行 + 活跃区间）∪ 轮次参与人（参与执行，覆盖领队等不推进阶段的角色）。
 *  活跃区间 = 相邻阶段事件配对 [t_i, t_{i+1} ?? completed_at]，裁剪到 [sent_at ?? t_i, completed_at]，
 *  同角色每需求并集去重（观测近似披露见 ROLE_NOTE）。仅消费样本 id 集内事件/轮次（项目隔离）。 */
export function buildRoleEvidence(
  dataset: WindowDataset, stageEvents: RoleStageEventRow[], roundRefs: RoundRefRow[], teamMembers: TeamMemberRow[],
): RoleEvidence {
  const completedById = new Map<number, CompletedReqRow>(dataset.completed.map(r => [Number(r.id), r]));
  const index = buildAgentIndex(teamMembers);
  const byRole = new Map<string, Map<number, Set<string>>>();
  const intervalsByRole = new Map<string, Map<number, { start: number; end: number }[]>>();
  const refsByRole = new Map<string, TeamEfficiencyEvidenceRef[]>();

  const addEvidence = (role: string, reqId: number, taskId: string, roundNo: number | null): void => {
    const req = completedById.get(reqId);
    if (!req) return;
    let reqMap = byRole.get(role);
    if (!reqMap) { reqMap = new Map(); byRole.set(role, reqMap); }
    let tasks = reqMap.get(reqId);
    if (!tasks) { tasks = new Set(); reqMap.set(reqId, tasks); }
    tasks.add(taskId);
    let refs = refsByRole.get(role);
    if (!refs) { refs = []; refsByRole.set(role, refs); }
    refs.push({ requirementId: reqId, code: req.code, roundNo, taskId });
  };

  // ① 阶段事件：按需求分组（SQL 已 id 升序；防御按 created_at 稳定排序）
  const eventsByReq = new Map<number, RoleStageEventRow[]>();
  for (const ev of stageEvents) {
    const reqId = Number(ev.requirement_id);
    if (!completedById.has(reqId)) continue;
    const list = eventsByReq.get(reqId) ?? [];
    list.push(ev);
    eventsByReq.set(reqId, list);
  }
  for (const [reqId, list] of eventsByReq) {
    const req = completedById.get(reqId)!;
    const completedMs = Date.parse(req.completed_at);
    const sentMs = req.sent_at ? Date.parse(req.sent_at) : null;
    // 有效事件序列：角色/任务标识齐全且不超过完成时刻（缺标识事件不构成角色切换边界；
    // 完成后异常事件不计证据也不计区间——阶段同步仅在途写入，防御历史脏数据）
    const valid = list
      .map(ev => ({
        ev,
        role: typeof ev.payload?.agentRole === 'string' ? ev.payload.agentRole.trim() : '',
        taskId: typeof ev.payload?.taskId === 'string' ? ev.payload.taskId : '',
        start: Date.parse(ev.created_at),
      }))
      .filter(x => x.role && x.taskId && Number.isFinite(x.start) && x.start <= completedMs)
      .sort((a, b) => a.start - b.start);
    valid.forEach((x, i) => {
      addEvidence(x.role, reqId, x.taskId, null);
      // 活跃区间：本事件 → 下一有效事件（任意角色）或完成时刻；裁剪后累计
      const next = valid[i + 1];
      const end = next ? next.start : completedMs;
      const lo = sentMs != null ? Math.max(x.start, sentMs) : x.start;
      const hi = Math.min(end, completedMs);
      if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return;
      let reqMap = intervalsByRole.get(x.role);
      if (!reqMap) { reqMap = new Map(); intervalsByRole.set(x.role, reqMap); }
      const ivs = reqMap.get(reqId) ?? [];
      ivs.push({ start: lo, end: hi });
      reqMap.set(reqId, ivs);
    });
  }

  // ② 轮次参与人（deliverable_refs.participants；历史轮无键 → 跳过不造数）
  for (const round of roundRefs) {
    const reqId = Number(round.requirement_id);
    if (!completedById.has(reqId) || !round.task_id) continue;
    const participants = round.deliverable_refs?.participants;
    if (!Array.isArray(participants)) continue;
    for (const p of participants) {
      if (!p || typeof p !== 'object') continue;
      const role = participantRole(p as { name?: unknown; agentId?: unknown }, round.team_name, index);
      if (!role) continue;
      addEvidence(role, reqId, round.task_id, Number(round.round_no));
    }
  }

  // ③ 活跃并集分钟 + 引用排序（completed_at 降序、同刻 reqId 降序，≤10）
  const activeMinutes = new Map<string, Map<number, number>>();
  for (const [role, reqMap] of intervalsByRole) {
    const out = new Map<number, number>();
    for (const [reqId, ivs] of reqMap) {
      const ms = sumIntervals(unionIntervals(ivs));
      if (ms > 0) out.set(reqId, ms / 60000);
    }
    activeMinutes.set(role, out);
  }
  for (const [role, refs] of refsByRole) {
    refs.sort((a, b) => {
      const ca = completedById.get(a.requirementId)?.completed_at ?? '';
      const cb = completedById.get(b.requirementId)?.completed_at ?? '';
      return Date.parse(cb) - Date.parse(ca) || b.requirementId - a.requirementId;
    });
    refsByRole.set(role, refs.slice(0, 10));
  }
  return { byRole, activeMinutes, refsByRole };
}

/** 角色全集排序：导入团队岗位角色（团队 id 升序、agents 数组序；team 过滤时仅该团队，solo 无导入角色）
 *  在前，证据中新见角色 zh-CN 升序在后（mergeTeams 同范式） */
export function roleUniverse(teamMembers: TeamMemberRow[], teamFilter: string | undefined, evidenceRoles: Iterable<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const row of teamMembers) {
    if (teamFilter && row.team_name !== teamFilter) continue;
    for (const a of row.members?.agents ?? []) {
      const role = typeof a?.role === 'string' ? a.role.trim() : '';
      if (role && !seen.has(role)) { seen.add(role); out.push(role); }
    }
  }
  const extras: string[] = [];
  for (const role of evidenceRoles) {
    if (role && !seen.has(role)) { seen.add(role); extras.push(role); }
  }
  extras.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  return out.concat(extras);
}

/* ---------------- 纯聚合 ---------------- */

export interface TeamEfficiencyInput {
  projectId: number;
  since: Date; until: Date; now: Date;
  team?: string;
  teams: TeamRef[];
  dataset: WindowDataset;
  evidence: RoleEvidence;
  roleOrder: string[];
}

/** 四卡 + 角色表 + meta（合成数据集可测；P90/once/median 直接消费 computeTabValues，口径零漂移） */
export function aggregateTeamEfficiency(input: TeamEfficiencyInput): TeamEfficiencyResp {
  const { dataset, evidence, roleOrder, now } = input;
  const facts = dataset.facts;
  const n = facts.length;
  const values = computeTabValues(facts);
  const onceCount = facts.filter(f => f.onceSuccess).length;
  const completeCount = facts.filter(f => f.completeUsage).length;

  const card = (key: keyof typeof CARD_DEFINITIONS, value: number | null, sample: number, numerator?: number): TeamEfficiencyCard => {
    const def = CARD_DEFINITIONS[key];
    const c: TeamEfficiencyCard = { key, label: def.label, unit: def.unit, better: def.better, value, sample, definition: def.definition };
    if (numerator != null) c.numerator = numerator;
    return c;
  };
  const cards: TeamEfficiencyCard[] = [
    card('p90', values.p90.value, values.p90.sample),
    card('once', values.once.value, values.once.sample, onceCount),
    card('median', values.median.value, values.median.sample),
    card('trace', n ? completeCount / n : null, n, completeCount),
  ];

  const roles: TeamEfficiencyRoleRow[] = roleOrder.map(role => {
    const reqMap = evidence.byRole.get(role);
    const active = evidence.activeMinutes.get(role);
    const activeVals = active ? [...active.values()] : [];
    let executions = 0;
    if (reqMap) for (const tasks of reqMap.values()) executions += tasks.size;
    return {
      role,
      participatedExecutions: executions,
      participatedRequirements: reqMap ? reqMap.size : 0,
      activeMedianMin: median(activeVals),
      activeSample: activeVals.length,
      modelCalls: null,
      tokens: null,
      unavailableReason: ROLE_USAGE_UNAVAILABLE_REASON,
      evidenceRefs: evidence.refsByRole.get(role) ?? [],
    };
  });

  return {
    ok: true,
    projectId: input.projectId,
    since: input.since.toISOString(),
    until: input.until.toISOString(),
    generatedAt: now.toISOString(),
    team: input.team ?? null,
    teams: input.teams,
    cards,
    roles,
    meta: {
      sources: ['requirement', 'requirement_execution', 'requirement_execution_round', 'requirement_event', 'requirement_queue', 'requirement_lease_wait', 'project_agent_team'],
      sampleCompleted: n,
      usageCoverage: n ? completeCount / n : null,
      durationSample: facts.filter(f => f.durationMin != null).length,
      excludedNoSent: dataset.excludedNoSent,
      unattributedCompleted: facts.filter(f => f.winningTeam == null).length,
      traceNote: TRACE_NOTE,
      roleNote: ROLE_NOTE,
    },
  };
}

/* ---------------- 样本列表（纯函数） ---------------- */

/** 一需求一行（id 主键天然去重）；completed_at 降序、同刻 id 降序（最新在前，确定性） */
export function buildSampleRows(dataset: WindowDataset, evidence: RoleEvidence, roleOrder: string[]): TeamEfficiencySampleRow[] {
  const roleRank = new Map(roleOrder.map((r, i) => [r, i]));
  const rows: TeamEfficiencySampleRow[] = dataset.completed.map(req => {
    const reqId = Number(req.id);
    const fact = dataset.facts.find(f => f.requirementId === reqId);
    const execs = dataset.execsByReq.get(reqId) ?? [];
    const rounds = dataset.roundsByReq.get(reqId) ?? [];
    const events = dataset.eventsByReq.get(reqId) ?? [];
    // winning 执行投影：attempt/id 升序最后一次 success（winningTeamOf 同序）；roundNo 经轮次归类
    // （事件映射优先，legacy → null）；无成功执行 → null（不造数）。供 FE 样本行打开指定轮次定位。
    let winExec: ExecRow | null = null;
    for (const e of execs) if (e.outcome === 'success') winExec = e;
    const winning = winExec
      ? {
        channel: winExec.channel, taskId: winExec.task_id,
        roundNo: classifyExecs(execs, rounds, events).get(winExec.id)?.roundNo ?? null,
        attempt: Number(winExec.attempt),
      }
      : null;
    const roleKeys: string[] = [];
    for (const [role, reqMap] of evidence.byRole) {
      if (reqMap.has(reqId)) roleKeys.push(role);
    }
    roleKeys.sort((a, b) => (roleRank.get(a) ?? Number.MAX_SAFE_INTEGER) - (roleRank.get(b) ?? Number.MAX_SAFE_INTEGER) || a.localeCompare(b, 'zh-CN'));
    const teamKey = fact?.winningTeam ?? null;
    return {
      requirementId: reqId,
      code: req.code,
      title: req.title,
      teamKey,
      teamName: teamKey == null ? null : teamKey === 'solo' ? '单兵' : teamKey,
      sentAt: req.sent_at,
      completedAt: req.completed_at,
      durationMin: fact?.durationMin ?? null,
      attemptCount: execs.length,
      roundCount: rounds.length,
      onceSuccess: fact?.onceSuccess ?? false,
      completeUsage: fact?.completeUsage ?? false,
      totalTokens: fact?.totalTokens ?? null,
      traceAttributable: fact?.completeUsage ?? false,
      roleKeys,
      rounds: rounds.map(r => ({ roundNo: Number(r.round_no), taskId: r.task_id, scope: r.scope, status: r.status })),
      winning,
    };
  });
  rows.sort((a, b) => Date.parse(b.completedAt) - Date.parse(a.completedAt) || b.requirementId - a.requirementId);
  return rows;
}

/** metric 筛选（与卡片分母一一对应）+ 可选 role 筛选；去重后行数 = total（无 role 过滤时 = 对应卡片分母） */
export function filterSampleRows(rows: TeamEfficiencySampleRow[], metric: SampleMetric, role?: string): TeamEfficiencySampleRow[] {
  let out = rows;
  if (metric === 'p90') out = out.filter(r => r.durationMin != null);
  else if (metric === 'median') out = out.filter(r => r.completeUsage && r.totalTokens != null);
  // completed/once/trace 分母均为全部完成需求（trace 行携带 traceAttributable 标记供人工核对）
  if (role) out = out.filter(r => r.roleKeys.includes(role));
  return out;
}

/* ---------------- 加载与编排（仅 SELECT；批量 ANY 无 N+1） ---------------- */

interface TeamEfficiencyContext {
  dataset: WindowDataset;
  teams: TeamRef[];
  evidence: RoleEvidence;
  roleOrder: string[];
}

async function loadContext(projectId: number, since: Date, until: Date, team: string | undefined, now: Date): Promise<TeamEfficiencyContext> {
  const dataset = await loadWindowDataset(projectId, since, until, team, { needFinishedExecs: false }, now);
  const ids = dataset.completed.map(r => Number(r.id));
  const [stageEvents, roundRefs, memberRows, windowRows] = await Promise.all([
    ids.length
      ? query<RoleStageEventRow>(SQL_ROLE_STAGE_EVENTS, [ids]).then(rows => rows.map(normalizeRowDates))
      : Promise.resolve([] as RoleStageEventRow[]),
    ids.length
      ? query<RoundRefRow>(SQL_ROUND_REFS, [ids]).then(rows => rows.map(normalizeRowDates))
      : Promise.resolve([] as RoundRefRow[]),
    query<TeamMemberRow>(SQL_TEAM_MEMBERS, [projectId]).then(rows => rows.map(normalizeRowDates)),
    loadWindowTeams(projectId, since, until),
  ]);
  const imported = memberRows.map(r => ({ id: r.id, team_name: r.team_name }));
  const extraNames = [...new Set(dataset.facts.map(f => f.winningTeam).filter((v): v is string => v != null))];
  let soloPresent = false;
  for (const execs of dataset.execsByReq.values()) if (execs.some(e => e.channel === 'solo')) soloPresent = true;
  const teams = mergeTeams(imported, windowRows, extraNames, soloPresent, team);
  const evidence = buildRoleEvidence(dataset, stageEvents, roundRefs, memberRows);
  const roleOrder = roleUniverse(memberRows, team, evidence.byRole.keys());
  return { dataset, teams, evidence, roleOrder };
}

/** 聚合端点入口：项目/团队/时间过滤后的四卡 + 角色表 + 团队全集 + meta */
export async function getTeamEfficiency(
  projectId: number, since: Date, until: Date, team?: string,
): Promise<TeamEfficiencyResp> {
  const now = new Date();
  const ctx = await loadContext(projectId, since, until, team, now);
  return aggregateTeamEfficiency({
    projectId, since, until, now, team, teams: ctx.teams,
    dataset: ctx.dataset, evidence: ctx.evidence, roleOrder: ctx.roleOrder,
  });
}

/** 样本列表端点入口：metric/role 筛选 + 分页；total 与对应卡片分母一致（无 role 过滤时） */
export async function getTeamEfficiencySamples(
  projectId: number, since: Date, until: Date, team: string | undefined,
  metric: SampleMetric, role: string | undefined, page: number, pageSize: number,
): Promise<TeamEfficiencySamplesResp> {
  const now = new Date();
  const ctx = await loadContext(projectId, since, until, team, now);
  const rows = buildSampleRows(ctx.dataset, ctx.evidence, ctx.roleOrder);
  const filtered = filterSampleRows(rows, metric, role);
  const total = filtered.length;
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);
  return {
    ok: true,
    projectId,
    since: since.toISOString(),
    until: until.toISOString(),
    team: team ?? null,
    metric,
    role: role ?? null,
    page,
    pageSize,
    total,
    items,
  };
}