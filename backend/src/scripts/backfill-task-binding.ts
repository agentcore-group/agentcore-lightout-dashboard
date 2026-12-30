/**
 * REQ-2026-1558 存量任务环境绑定回填脚本（设计 docs/design/2026-12-17-req-2026-1558-workspace-binding.md §5）。
 *
 * 三模式 + report（人工核对动作，不挂启动钩子；1508 B1-B3 启动重放不受影响）：
 *   node --env-file-if-exists=.env dist/scripts/backfill-task-binding.js --preview [--project <id>] [--out <file>]
 *   node --env-file-if-exists=.env dist/scripts/backfill-task-binding.js --execute --batch <key> [--project <id>] [--batch-size 200] [--out <file>]
 *   node --env-file-if-exists=.env dist/scripts/backfill-task-binding.js --rollback <key> [--dry-run] [--out <file>]
 *   node --env-file-if-exists=.env dist/scripts/backfill-task-binding.js --report <key> [--out <file>]
 *
 * 纪律（设计 §5.2/§5.3，逐字遵守）：
 * - 预览/report 零写入；执行守卫 UPDATE 只补空（WHERE ac_instance IS NULL）+ 台账 ON CONFLICT DO NOTHING，重复执行零新增；
 * - 仅回填归属唯一且无冲突记录；ambiguous/noEvidence/partial 全部进待核对清单，绝不按切换时间/同名多候选猜测；
 * - 在途优先：① 队列 status='sent' → ② 执行 outcome='running' → ③ 其余 id 升序；preview 报告在途置顶 inflight:true；
 * - 回滚守卫恢复：当前值 ≠ after_value（后续合法写入）→ skipped-changed 不覆盖；rolled_back_at 非空 → skipped-already；
 * - 绑定列全非密身份标识；本脚本不 SELECT 任何凭证列、不解密、不打印凭证（import config 要求 SECRET_MASTER_KEY 存在，
 *   与 BFF 启动同先例）；不启动 HTTP、不监听端口、不启动轮询，结束即退出。
 */
import { writeFileSync } from 'node:fs';
import { pool, query, queryOne, exec, withTx } from '../db/pool';

/* ---------------- 类型 ---------------- */

type TargetTable = 'requirement_queue' | 'requirement_execution';
type Mode = 'preview' | 'execute' | 'rollback' | 'report';
type ResolutionKind = 'proposed' | 'ambiguous' | 'noEvidence' | 'partial';

/** 团队行候选（仅身份列——绝不 SELECT 凭证/密文列） */
interface TeamCandidate {
  teamRowId: number;
  instance: string;
  region: string;
  workspaceId: string;
  teamId: string;
  teamName: string;
}

/** 回填绑定值（报告/台账 after_value 的 JS 形态；solo 部分绑定 ws/region/teamId 为 null） */
interface BindingValue {
  acInstance: string | null;
  workspaceId: string | null;
  region: string | null;
  teamId: string | null;
  teamName: string | null;
  roomId: string | null;
  taskId: string | null;
}

interface QueueRow {
  id: number; project_id: number; requirement_id: number; status: string;
  team_task_id: string | null; team_id: string | null; team_name: string | null;
  ac_instance: string | null; workspace_id: string | null; region: string | null;
}

interface ExecRow {
  id: number; project_id: number; requirement_id: number; channel: 'team' | 'solo';
  task_id: string; team_name: string | null; team_id: string | null; room_id: string | null; outcome: string;
}

/** pg int8（BIGINT）默认返回字符串——原始行类型与归一化类型分离 */
interface QueueRowRaw {
  id: string; project_id: number; requirement_id: string; status: string;
  team_task_id: string | null; team_id: string | null; team_name: string | null;
  ac_instance: string | null; workspace_id: string | null; region: string | null;
}
interface ExecRowRaw {
  id: string; project_id: number; requirement_id: string; channel: 'team' | 'solo';
  task_id: string; team_name: string | null; team_id: string | null; room_id: string | null; outcome: string;
}
function normQueue(q: QueueRowRaw): QueueRow {
  return { ...q, id: Number(q.id), requirement_id: Number(q.requirement_id) };
}
function normExec(e: ExecRowRaw): ExecRow {
  return { ...e, id: Number(e.id), requirement_id: Number(e.requirement_id) };
}

/** 单行归属解析结果 */
interface Resolution {
  kind: ResolutionKind;
  rule: string;
  binding: BindingValue | null;
  evidence: Record<string, unknown>;
  reason: string;
}

/** 报告条目（preview/execute/report 共用形态） */
interface ReportItem {
  table: TargetTable;
  rowId: number;
  projectId: number;
  requirementId: number;
  channel: 'team' | 'solo' | null;
  taskId: string | null;
  state: string;
  inflight: boolean;
  kind: ResolutionKind;
  rule: string;
  binding: BindingValue | null;
  evidence: Record<string, unknown>;
  reason: string;
}

interface Options {
  mode: Mode;
  batchKey: string | null;
  projectId: number | null;
  batchSize: number;
  out: string | null;
  dryRun: boolean;
}

/* ---------------- CLI 解析 ---------------- */

const USAGE = `用法（REQ-2026-1558 存量环境绑定回填，设计 §5）：
  --preview                          预览（缺省模式，零写入）：proposed/ambiguous/noEvidence/partial + counts
  --execute --batch <key>            幂等执行：守卫只补空 + 台账留痕（重复执行零新增）
  --rollback <key> [--dry-run]       按批次回滚：守卫恢复 before_value（后续合法写入不覆盖）
  --report <key>                     批次台账汇总 + 待核对清单（零写入）
公共选项：
  --project <id>                     仅预览/执行：限定项目
  --batch-size <n>                   仅执行：单次运行最多写入行数（缺省 200，超出部分 deferred 下轮承接）
  --out <file>                       报告 JSON 另存文件（建议 gitignored 路径，如 .tmp-*.json）
批次 key 约定：req-2026-1558-b1（1..64 字符 [A-Za-z0-9._-]，人工命名，台账按 key 聚合）`;

function parseArgs(argv: string[]): Options {
  const opts: Options = { mode: 'preview', batchKey: null, projectId: null, batchSize: 200, out: null, dryRun: false };
  let modeSeen = false;
  const setMode = (m: Mode) => {
    if (modeSeen) throw new Error(`模式冲突：一次运行只能指定一种模式（--preview/--execute/--rollback/--report）`);
    modeSeen = true;
    opts.mode = m;
  };
  const needValue = (flag: string, i: number): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new Error(`${flag} 缺少取值`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    switch (a) {
      case '--preview': setMode('preview'); break;
      case '--execute': setMode('execute'); break;
      case '--rollback': setMode('rollback'); opts.batchKey = needValue(a, i); i++; break;
      case '--report': setMode('report'); opts.batchKey = needValue(a, i); i++; break;
      case '--batch': opts.batchKey = needValue(a, i); i++; break;
      case '--project': {
        const v = needValue(a, i); i++;
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`--project 非法：「${v}」（须为正整数项目 id）`);
        opts.projectId = n;
        break;
      }
      case '--batch-size': {
        const v = needValue(a, i); i++;
        const n = Number(v);
        if (!Number.isInteger(n) || n <= 0) throw new Error(`--batch-size 非法：「${v}」（须为正整数）`);
        opts.batchSize = n;
        break;
      }
      case '--out': opts.out = needValue(a, i); i++; break;
      case '--dry-run': opts.dryRun = true; break;
      case '--help': case '-h':
        process.stdout.write(USAGE + '\n');
        process.exit(0);
        break;
      default:
        throw new Error(`未知参数「${a}」\n${USAGE}`);
    }
  }
  if (opts.mode === 'execute' && !opts.batchKey) throw new Error(`--execute 必须指定 --batch <key>\n${USAGE}`);
  if ((opts.mode === 'rollback' || opts.mode === 'report') && !opts.batchKey) {
    throw new Error(`--${opts.mode} 必须指定批次 key\n${USAGE}`);
  }
  if (opts.batchKey !== null && !/^[A-Za-z0-9._-]{1,64}$/.test(opts.batchKey)) {
    throw new Error(`批次 key 非法：「${opts.batchKey}」（1..64 字符 [A-Za-z0-9._-]，约定如 req-2026-1558-b1）`);
  }
  if (opts.dryRun && opts.mode !== 'rollback') throw new Error('--dry-run 仅支持 --rollback 模式');
  if (opts.projectId !== null && opts.mode !== 'preview' && opts.mode !== 'execute') {
    throw new Error('--project 仅支持 --preview/--execute 模式（回滚/报告按批次 key 聚合）');
  }
  return opts;
}

/* ---------------- 只读证据查询（仅身份列，零凭证） ---------------- */

interface TeamRowRaw {
  id: string; instance: string; region: string; workspace_id: string; team_id: string; team_name: string;
}
const TEAM_ID_COLS = 'id, instance, region, workspace_id, team_id, team_name';

function toCandidate(r: TeamRowRaw): TeamCandidate {
  return {
    teamRowId: Number(r.id), instance: r.instance, region: r.region,
    workspaceId: r.workspace_id, teamId: r.team_id, teamName: r.team_name,
  };
}

/** Q-E1 口径：项目内按 team_id 查候选（跨实例同 team_id 会返回多行 → ambiguous） */
async function candidatesByTeamId(projectId: number, teamId: string): Promise<TeamCandidate[]> {
  const rows = await query<TeamRowRaw>(
    `SELECT ${TEAM_ID_COLS} FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id`,
    [projectId, teamId]);
  return rows.map(toCandidate);
}

/** Q-E2 口径：项目内按 team_name 精确查候选（跨 workspace 同名会返回多行 → ambiguous，绝不按名称/时间猜） */
async function candidatesByName(projectId: number, teamName: string): Promise<TeamCandidate[]> {
  const rows = await query<TeamRowRaw>(
    `SELECT ${TEAM_ID_COLS} FROM project_agent_team WHERE project_id = $1 AND team_name = $2 ORDER BY id`,
    [projectId, teamName]);
  return rows.map(toCandidate);
}

/** solo 口径：项目内成员 containment（与 workspaceByAgent 同 @> 口径；恰 1 行才填 ws/region/team_id） */
async function candidatesByAgent(projectId: number, agentId: string): Promise<TeamCandidate[]> {
  const rows = await query<TeamRowRaw>(
    `SELECT ${TEAM_ID_COLS} FROM project_agent_team WHERE project_id = $1 AND members @> $2::jsonb ORDER BY id`,
    [projectId, JSON.stringify({ agents: [{ agentId }] })]);
  return rows.map(toCandidate);
}

function bindingFromTeam(c: TeamCandidate, taskId: string | null, roomId: string | null): BindingValue {
  return {
    acInstance: c.instance, workspaceId: c.workspaceId, region: c.region,
    teamId: c.teamId, teamName: c.teamName, roomId, taskId,
  };
}

/** 事件 payload 安全取值（仅字符串字段） */
function payloadStr(payload: unknown, key: string): string {
  if (payload && typeof payload === 'object') {
    const v = (payload as Record<string, unknown>)[key];
    if (typeof v === 'string' && v) return v;
  }
  return '';
}

/** E-E2 roomId 证据：同 taskId 最近一条 assist_submitted 事件 payload.roomId（best-effort） */
async function assistRoomId(requirementId: number, taskId: string): Promise<{ roomId: string | null; eventId: number | null }> {
  const ev = await queryOne<{ id: string; payload: unknown }>(
    "SELECT id, payload FROM requirement_event WHERE requirement_id = $1 AND event_type = 'agent_team_task_assist_submitted' " +
    "AND payload->>'taskId' = $2 AND payload->>'roomId' IS NOT NULL AND payload->>'roomId' <> '' ORDER BY id DESC LIMIT 1",
    [requirementId, taskId]);
  const roomId = ev ? payloadStr(ev.payload, 'roomId') : '';
  return { roomId: roomId || null, eventId: ev ? Number(ev.id) : null };
}

/* ---------------- 归属解析（设计 §5.3，仅唯一且无冲突；绝不猜测） ---------------- */

function proposed(rule: string, binding: BindingValue, evidence: Record<string, unknown>, reason: string): Resolution {
  return { kind: 'proposed', rule, binding, evidence: { rule, ...evidence }, reason };
}
function partial(rule: string, binding: BindingValue, evidence: Record<string, unknown>, reason: string): Resolution {
  return { kind: 'partial', rule, binding, evidence: { rule, ...evidence }, reason };
}
function ambiguous(rule: string, evidence: Record<string, unknown>, reason: string): Resolution {
  return { kind: 'ambiguous', rule, binding: null, evidence: { rule, ...evidence }, reason };
}
function noEvidence(rule: string, evidence: Record<string, unknown>, reason: string): Resolution {
  return { kind: 'noEvidence', rule, binding: null, evidence: { rule, ...evidence }, reason };
}

/** 队列行（ac_instance IS NULL）：Q-E1 → Q-E2 → Q-E3（规则前置条件互斥，0 候选 → noEvidence 保持 NULL） */
async function resolveQueueRow(row: QueueRow): Promise<Resolution> {
  if (row.team_id) {
    const candidates = await candidatesByTeamId(row.project_id, row.team_id);
    if (candidates.length === 1) {
      return proposed('Q-E1', bindingFromTeam(candidates[0], row.team_task_id, null),
        { candidates, teamId: row.team_id }, 'team_id 项目内唯一命中团队行');
    }
    if (candidates.length > 1) {
      return ambiguous('Q-E1', { candidates, teamId: row.team_id },
        'team_id 跨实例命中多个团队行，归属不唯一（待人工核对，绝不取首行）');
    }
    return noEvidence('Q-E1', { candidates: [], teamId: row.team_id },
      'team_id 指向的团队行已移除，无法取得实例/工作空间证据（保持 NULL，legacy 回落继续生效）');
  }
  if (row.team_name) {
    const candidates = await candidatesByName(row.project_id, row.team_name);
    if (candidates.length === 1) {
      return proposed('Q-E2', bindingFromTeam(candidates[0], row.team_task_id, null),
        { candidates, teamName: row.team_name }, 'team_name 项目内唯一命中团队行');
    }
    if (candidates.length > 1) {
      return ambiguous('Q-E2', { candidates, teamName: row.team_name },
        'team_name 命中多个同名团队行（可能跨工作空间），绝不按名称/时间猜测（待人工核对）');
    }
    return noEvidence('Q-E2', { candidates: [], teamName: row.team_name },
      'team_name 无匹配团队行（保持 NULL，legacy 回落继续生效）');
  }
  // Q-E3：无团队信息 → 该需求最近 agent_team_task_created 事件 payload.teamId → Q-E1 口径
  const ev = await queryOne<{ id: string; payload: unknown }>(
    "SELECT id, payload FROM requirement_event WHERE requirement_id = $1 AND event_type = 'agent_team_task_created' ORDER BY id DESC LIMIT 1",
    [row.requirement_id]);
  const teamId = ev ? payloadStr(ev.payload, 'teamId') : '';
  if (!teamId) {
    return noEvidence('Q-E3', { eventId: ev ? Number(ev.id) : null },
      '无团队信息且时间线创建事件无 teamId 证据（保持 NULL，legacy 回落继续生效）');
  }
  const candidates = await candidatesByTeamId(row.project_id, teamId);
  const evidence = { eventId: Number(ev!.id), teamId, candidates };
  if (candidates.length === 1) {
    return proposed('Q-E3', bindingFromTeam(candidates[0], row.team_task_id, null), evidence,
      '最近创建事件 teamId 项目内唯一命中团队行');
  }
  if (candidates.length > 1) {
    return ambiguous('Q-E3', evidence, '创建事件 teamId 跨实例命中多个团队行，归属不唯一（待人工核对）');
  }
  return noEvidence('Q-E3', evidence, '创建事件 teamId 对应团队行已移除（保持 NULL，legacy 回落继续生效）');
}

/** 队列绑定快照（E-E3 消费）：DB 已绑定行直接取列；未绑定候选行取本次解析提案 */
interface QueueBindingInfo {
  queueRowId: number;
  binding: BindingValue;
  origin: 'db' | 'batch';
  queueRule: string;
}

function bindingFromQueueCols(q: QueueRow): BindingValue | null {
  if (!(q.ac_instance && q.workspace_id && q.region && q.team_id)) return null;
  return {
    acInstance: q.ac_instance, workspaceId: q.workspace_id, region: q.region,
    teamId: q.team_id, teamName: q.team_name, roomId: null, taskId: q.team_task_id,
  };
}

/** 执行行 team 通道（ac_instance IS NULL）：E-E1 → E-E2 → E-E3（仅最近一条 team 执行）→ E-E4 */
async function resolveExecTeamRow(
  row: ExecRow,
  queueAll: Map<string, QueueRow>,
  queueResolved: Map<number, Resolution>,
): Promise<Resolution> {
  // E-E1：行 team_id 非空 → Q-E1 口径（0 候选 → 继续后续证据源）
  if (row.team_id) {
    const candidates = await candidatesByTeamId(row.project_id, row.team_id);
    if (candidates.length === 1) {
      return proposed('E-E1', bindingFromTeam(candidates[0], row.task_id, row.room_id),
        { candidates, teamId: row.team_id }, '执行行 team_id 项目内唯一命中团队行');
    }
    if (candidates.length > 1) {
      return ambiguous('E-E1', { candidates, teamId: row.team_id },
        '执行行 team_id 跨实例命中多个团队行，归属不唯一（待人工核对）');
    }
  }
  // E-E2：payload.taskId == 行 task_id 的 created/cancelled 事件 → payload.teamId → Q-E1 口径
  //（历史 attempt 行优先事件证据，避免误绑到后续新团队）；roomId 取同 taskId assist_submitted（best-effort）
  const events = await query<{ id: string; event_type: string; payload: unknown }>(
    "SELECT id, event_type, payload FROM requirement_event WHERE requirement_id = $1 " +
    "AND event_type IN ('agent_team_task_created','agent_team_task_cancelled') AND payload->>'taskId' = $2 ORDER BY id",
    [row.requirement_id, row.task_id]);
  const teamIds = [...new Set(events.map(e => payloadStr(e.payload, 'teamId')).filter(Boolean))];
  const eventIds = events.map(e => Number(e.id));
  const assist = await assistRoomId(row.requirement_id, row.task_id);
  const roomId = row.room_id ?? assist.roomId;
  if (teamIds.length > 1) {
    return ambiguous('E-E2', { eventIds, teamIds }, '同一 taskId 事件证据出现多个不同 teamId，冲突（待人工核对）');
  }
  if (teamIds.length === 1) {
    const candidates = await candidatesByTeamId(row.project_id, teamIds[0]);
    const evidence = { eventIds, teamId: teamIds[0], candidates, roomId, assistEventId: assist.eventId };
    if (candidates.length === 1) {
      return proposed('E-E2', bindingFromTeam(candidates[0], row.task_id, roomId), evidence,
        'taskId 精确事件证据 teamId 项目内唯一命中团队行');
    }
    if (candidates.length > 1) {
      return ambiguous('E-E2', evidence, '事件证据 teamId 跨实例命中多个团队行，归属不唯一（待人工核对）');
    }
  }
  // E-E3：队列行已绑定或可唯一绑定，且本行是该需求最近一条 team 执行 → 复制队列绑定（非最近行禁用，防历史 attempt 串绑）
  const latest = await queryOne<{ id: string }>(
    "SELECT id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
    [row.requirement_id]);
  if (latest && Number(latest.id) === row.id) {
    const q = queueAll.get(`${row.project_id}:${row.requirement_id}`);
    if (q) {
      const dbBinding = bindingFromQueueCols(q);
      let info: QueueBindingInfo | null = null;
      if (dbBinding) {
        info = { queueRowId: q.id, binding: dbBinding, origin: 'db', queueRule: 'db-bound' };
      } else {
        const qr = queueResolved.get(q.id);
        if (qr && qr.kind === 'proposed' && qr.binding) {
          info = { queueRowId: q.id, binding: qr.binding, origin: 'batch', queueRule: qr.rule };
        }
      }
      if (info) {
        const binding: BindingValue = { ...info.binding, taskId: row.task_id, roomId: row.room_id };
        return proposed('E-E3', binding,
          { queueRowId: info.queueRowId, queueBindingOrigin: info.origin, queueRule: info.queueRule, latestExecRowId: row.id },
          info.origin === 'db' ? '最近一条 team 执行行，复制队列行既有绑定' : '最近一条 team 执行行，复制队列行本批次唯一提案绑定');
      }
    }
  }
  // E-E4：行 team_name → Q-E2 口径（唯一匹配）
  if (row.team_name) {
    const candidates = await candidatesByName(row.project_id, row.team_name);
    if (candidates.length === 1) {
      return proposed('E-E4', bindingFromTeam(candidates[0], row.task_id, row.room_id),
        { candidates, teamName: row.team_name }, '执行行 team_name 项目内唯一命中团队行');
    }
    if (candidates.length > 1) {
      return ambiguous('E-E4', { candidates, teamName: row.team_name },
        '执行行 team_name 命中多个同名团队行（可能跨工作空间），绝不按名称猜测（待人工核对）');
    }
  }
  return noEvidence('E-E1/E-E2/E-E3/E-E4', { teamId: row.team_id, teamName: row.team_name, eventIds },
    '无唯一归属证据（保持 NULL，legacy 回落继续生效，待人工核对）');
}

/** 执行行 solo 通道：ac_instance = agent_task.instance（权威，D8）；ws/region/team_id containment 恰 1 团队行才填 */
async function resolveExecSoloRow(row: ExecRow): Promise<Resolution> {
  if (!/^[0-9]+$/.test(row.task_id)) {
    return noEvidence('S-E1', { taskId: row.task_id }, 'solo task_id 非数字 agent_task id，无法点查派发实例');
  }
  const t = await queryOne<{ id: string; instance: string; agent_id: string }>(
    'SELECT id, instance, agent_id FROM agent_task WHERE id = $1::bigint', [row.task_id]);
  if (!t) {
    return noEvidence('S-E1', { taskId: row.task_id }, 'agent_task 记录缺失，无法取得权威派发实例（保持 NULL）');
  }
  const candidates = await candidatesByAgent(row.project_id, t.agent_id);
  const evidence = { agentTaskId: Number(t.id), agentId: t.agent_id, instance: t.instance, candidates };
  if (candidates.length === 1) {
    const c = candidates[0];
    return proposed('S-E1',
      { acInstance: t.instance, workspaceId: c.workspaceId, region: c.region, teamId: c.teamId, teamName: c.teamName, roomId: null, taskId: row.task_id },
      evidence, 'agent_task.instance 权威 + 成员归属团队项目内唯一命中');
  }
  // 0 或 >1 候选：ac_instance 仍权威回填；ws/region/team_id 保持 NULL（partial 待核对；solo 部分绑定不参与团队路由，D8）
  const binding: BindingValue = {
    acInstance: t.instance, workspaceId: null, region: null, teamId: null, teamName: null, roomId: null, taskId: row.task_id,
  };
  return partial('S-E1', binding, evidence, candidates.length > 1
    ? '智能体同属多个团队（containment 多候选），工作空间/团队不填（待人工核对；实例绑定权威不受影响）'
    : '项目内无团队包含该智能体，工作空间/团队不填（待人工核对；实例绑定权威不受影响）');
}

/* ---------------- 候选加载与处理顺序（在途优先，AC7） ---------------- */

interface Analysis {
  items: ReportItem[];
  queueAll: Map<string, QueueRow>;
  queueResolved: Map<number, Resolution>;
  counts: { scanned: number; proposed: number; ambiguous: number; noEvidence: number; partial: number; inflight: number };
}

function toItem(table: TargetTable, row: QueueRow | ExecRow, channel: 'team' | 'solo' | null,
  taskId: string | null, state: string, inflight: boolean, res: Resolution): ReportItem {
  return {
    table, rowId: row.id, projectId: row.project_id, requirementId: row.requirement_id,
    channel, taskId, state, inflight,
    kind: res.kind, rule: res.rule, binding: res.binding, evidence: res.evidence, reason: res.reason,
  };
}

/** 处理顺序：① 队列 sent → ② 执行 running → ③ 其余 id 升序（同 id 队列在前，保证确定性） */
function processOrder(items: ReportItem[]): ReportItem[] {
  const tier = (it: ReportItem) =>
    it.table === 'requirement_queue' && it.state === 'sent' ? 0
      : it.table === 'requirement_execution' && it.state === 'running' ? 1 : 2;
  return [...items].sort((a, b) =>
    tier(a) - tier(b) || a.rowId - b.rowId || (a.table === b.table ? 0 : a.table === 'requirement_queue' ? -1 : 1));
}

/** 分类数组内在途置顶（preview 报告 inflightFirst） */
function inflightFirst(items: ReportItem[]): ReportItem[] {
  return [...items].sort((a, b) => Number(b.inflight) - Number(a.inflight) || a.rowId - b.rowId);
}

async function analyze(projectId: number | null): Promise<Analysis> {
  const projectFilter = projectId !== null ? ' AND project_id = $1' : '';
  const params = projectId !== null ? [projectId] : [];
  const queueRaw = await query<QueueRowRaw>(
    'SELECT id, project_id, requirement_id, status, team_task_id, team_id, team_name, ac_instance, workspace_id, region ' +
    `FROM requirement_queue WHERE ac_instance IS NULL${projectFilter} ORDER BY id`, params);
  const execRaw = await query<ExecRowRaw>(
    'SELECT id, project_id, requirement_id, channel, task_id, team_name, team_id, room_id, outcome ' +
    `FROM requirement_execution WHERE ac_instance IS NULL${projectFilter} ORDER BY id`, params);

  // E-E3 需要全量队列行（含已绑定行，不限于候选）；项目过滤时同口径
  const queueAllRaw = await query<QueueRowRaw>(
    'SELECT id, project_id, requirement_id, status, team_task_id, team_id, team_name, ac_instance, workspace_id, region ' +
    `FROM requirement_queue${projectId !== null ? ' WHERE project_id = $1' : ''} ORDER BY id`, params);
  const queueAll = new Map<string, QueueRow>();
  for (const q of queueAllRaw) {
    const row = normQueue(q);
    queueAll.set(`${row.project_id}:${row.requirement_id}`, row);
  }

  // 先解析全部队列候选（E-E3 消费其唯一提案）
  const queueResolved = new Map<number, Resolution>();
  const items: ReportItem[] = [];
  for (const q of queueRaw) {
    const row = normQueue(q);
    const res = await resolveQueueRow(row);
    queueResolved.set(row.id, res);
    items.push(toItem('requirement_queue', row, null, row.team_task_id, row.status, row.status === 'sent', res));
  }
  for (const e of execRaw) {
    const row = normExec(e);
    const res = row.channel === 'team'
      ? await resolveExecTeamRow(row, queueAll, queueResolved)
      : await resolveExecSoloRow(row);
    items.push(toItem('requirement_execution', row, row.channel, row.task_id, row.outcome, row.outcome === 'running', res));
  }

  const counts = {
    scanned: items.length,
    proposed: items.filter(i => i.kind === 'proposed').length,
    ambiguous: items.filter(i => i.kind === 'ambiguous').length,
    noEvidence: items.filter(i => i.kind === 'noEvidence').length,
    partial: items.filter(i => i.kind === 'partial').length,
    inflight: items.filter(i => i.inflight).length,
  };
  return { items, queueAll, queueResolved, counts };
}

function pendingReview(items: ReportItem[]): { ambiguous: ReportItem[]; noEvidence: ReportItem[]; partial: ReportItem[] } {
  return {
    ambiguous: inflightFirst(items.filter(i => i.kind === 'ambiguous')),
    noEvidence: inflightFirst(items.filter(i => i.kind === 'noEvidence')),
    partial: inflightFirst(items.filter(i => i.kind === 'partial')),
  };
}

/* ---------------- 预览（零写入） ---------------- */

async function runPreview(opts: Options): Promise<Record<string, unknown>> {
  const a = await analyze(opts.projectId);
  return {
    mode: 'preview',
    generatedAt: new Date().toISOString(),
    projectFilter: opts.projectId,
    inflightFirst: true,
    proposed: inflightFirst(a.items.filter(i => i.kind === 'proposed')),
    ...pendingReview(a.items),
    counts: a.counts,
  };
}

/* ---------------- 执行（守卫只补空 + 台账；写契约设计 §5.2 逐字） ---------------- */

/** 台账 before/after 快照键（与 UPDATE 写入列一一对应；team_name 不在回填写入列，不入快照） */
const QUEUE_BIND_COLS = ['ac_instance', 'workspace_id', 'region'] as const;
const EXEC_BIND_COLS = ['ac_instance', 'workspace_id', 'region', 'team_id', 'room_id'] as const;

type BindSnapshot = Record<string, string | null>;

async function readBindSnapshot(table: TargetTable, rowId: number): Promise<BindSnapshot | undefined> {
  const cols = table === 'requirement_queue' ? QUEUE_BIND_COLS : EXEC_BIND_COLS;
  const r = await queryOne<BindSnapshot>(`SELECT ${cols.join(', ')} FROM ${table} WHERE id = $1`, [rowId]);
  return r;
}

/** 合并守卫：既有非 NULL 列值保留（绝不覆盖非 NULL 绑定，如 legacy 监控已补的 room_id），空列取提案值 */
function mergeBinding(current: BindSnapshot, binding: BindingValue, table: TargetTable): BindSnapshot {
  const proposed: BindSnapshot = table === 'requirement_queue'
    ? { ac_instance: binding.acInstance, workspace_id: binding.workspaceId, region: binding.region }
    : { ac_instance: binding.acInstance, workspace_id: binding.workspaceId, region: binding.region, team_id: binding.teamId, room_id: binding.roomId };
  const merged: BindSnapshot = {};
  for (const k of Object.keys(proposed)) merged[k] = current[k] ?? proposed[k];
  return merged;
}

interface WriteResult { action: 'bound' | 'skipped' | 'skipped-conflict' | 'skipped-missing'; after?: BindSnapshot }

/** 单行守卫写入（事务：UPDATE 只补空 + rowCount>0 才写台账；SQL 逐字设计 §5.2） */
async function writeBinding(
  table: TargetTable, rowId: number, binding: BindingValue, batchKey: string, evidence: Record<string, unknown>,
): Promise<WriteResult> {
  return withTx(async tx => {
    const current = await tx.queryOne<BindSnapshot>(
      `SELECT ${(table === 'requirement_queue' ? QUEUE_BIND_COLS : EXEC_BIND_COLS).join(', ')} FROM ${table} WHERE id = $1`, [rowId]);
    if (!current) return { action: 'skipped-missing' };
    if (current.ac_instance !== null) return { action: 'skipped' }; // 已绑定（并发/重放）守卫跳过
    const after = mergeBinding(current, binding, table);
    const n = table === 'requirement_queue'
      ? await tx.exec(
        'UPDATE requirement_queue SET ac_instance=$1, workspace_id=$2, region=$3, updated_at=NOW() ' +
        'WHERE id=$4 AND ac_instance IS NULL',
        [after.ac_instance, after.workspace_id, after.region, rowId])
      : await tx.exec(
        'UPDATE requirement_execution SET ac_instance=$1, workspace_id=$2, region=$3, team_id=$4, room_id=$5, updated_at=NOW() ' +
        'WHERE id=$6 AND ac_instance IS NULL',
        [after.ac_instance, after.workspace_id, after.region, after.team_id, after.room_id, rowId]);
    if (n === 0) return { action: 'skipped' };
    await tx.exec(
      'INSERT INTO binding_backfill_row (batch_key, target_table, target_id, before_value, after_value, evidence) ' +
      'VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb) ' +
      'ON CONFLICT ON CONSTRAINT uniq_bbr DO NOTHING',
      [batchKey, table, rowId, JSON.stringify(current), JSON.stringify(after), JSON.stringify(evidence)]);
    return { action: 'bound', after };
  });
}

/** E-E3 依赖守卫：写执行行前复核队列行绑定（DB 已绑定须与提案一致；未绑定则先落队列行） */
async function ensureQueueDependency(
  item: ReportItem, batchKey: string, writtenQueue: Set<number>, budget: { left: number },
): Promise<{ ok: boolean; detail?: string; queueWritten?: boolean }> {
  const evidence = item.evidence as { queueRowId?: number; queueBindingOrigin?: string };
  if (item.rule !== 'E-E3' || evidence.queueBindingOrigin !== 'batch' || !evidence.queueRowId) return { ok: true };
  const queueRowId = evidence.queueRowId;
  if (writtenQueue.has(queueRowId)) return { ok: true };
  const q = await queryOne<QueueRowRaw>(
    'SELECT id, project_id, requirement_id, status, team_task_id, team_id, team_name, ac_instance, workspace_id, region ' +
    'FROM requirement_queue WHERE id = $1', [queueRowId]);
  if (!q) return { ok: false, detail: '队列行已不存在（退出队列），E-E3 证据失效' };
  const dbBinding = bindingFromQueueCols(normQueue(q));
  const expected = item.binding!;
  if (dbBinding) {
    const same = dbBinding.acInstance === expected.acInstance && dbBinding.workspaceId === expected.workspaceId
      && dbBinding.region === expected.region && dbBinding.teamId === expected.teamId;
    return same ? { ok: true } : { ok: false, detail: '队列行绑定已被合法改写，与提案不一致（不覆盖，待人工核对）' };
  }
  if (budget.left <= 0) return { ok: false, detail: '批次写入额度已用尽，队列依赖行顺延下轮' };
  // 队列行尚未绑定：先落队列行（同批次台账），再写执行行
  const queueBinding: BindingValue = { ...expected, taskId: null, roomId: null };
  const res = await writeBinding('requirement_queue', queueRowId, queueBinding, batchKey,
    { rule: 'E-E3-dep', viaExecRowId: item.rowId, queueRule: (item.evidence as { queueRule?: string }).queueRule ?? null });
  if (res.action !== 'bound') return { ok: false, detail: `队列依赖行写入未生效（${res.action}）` };
  writtenQueue.add(queueRowId);
  budget.left--;
  return { ok: true, queueWritten: true };
}

async function runExecute(opts: Options): Promise<Record<string, unknown>> {
  const batchKey = opts.batchKey!;
  const a = await analyze(opts.projectId);
  const ordered = processOrder(a.items);
  const budget = { left: opts.batchSize };
  const writtenQueue = new Set<number>();
  const rows: Record<string, unknown>[] = [];
  let bound = 0, skipped = 0, skippedConflict = 0, skippedMissing = 0, deferred = 0, partialBound = 0;

  for (const item of ordered) {
    if (item.kind === 'ambiguous' || item.kind === 'noEvidence') continue; // 待核对清单零写入
    const base = {
      table: item.table, rowId: item.rowId, requirementId: item.requirementId,
      taskId: item.taskId, inflight: item.inflight, rule: item.rule, kind: item.kind,
    };
    // 已作为 E-E3 依赖先行落绑定的队列行：本批次台账已留痕，自身轮次计 skipped（不受额度影响）
    if (item.table === 'requirement_queue' && writtenQueue.has(item.rowId)) {
      skipped++;
      rows.push({ ...base, action: 'skipped', reason: '已作为 E-E3 依赖先行落绑定（本批次台账已留痕）' });
      continue;
    }
    if (budget.left <= 0) {
      deferred++;
      rows.push({ ...base, action: 'deferred', reason: '单次运行写入额度（--batch-size）已用尽，下轮执行承接' });
      continue;
    }
    // E-E3 批次依赖：先保证队列行绑定落库（防提案与 DB 漂移）
    const dep = await ensureQueueDependency(item, batchKey, writtenQueue, budget);
    if (!dep.ok) {
      skippedConflict++;
      rows.push({ ...base, action: 'skipped-conflict', reason: dep.detail });
      continue;
    }
    if (dep.queueWritten) {
      bound++;
      const depQueue = a.queueAll.get(`${item.projectId}:${item.requirementId}`);
      rows.push({
        table: 'requirement_queue', rowId: (item.evidence as { queueRowId: number }).queueRowId,
        requirementId: item.requirementId, taskId: null, inflight: depQueue?.status === 'sent',
        rule: 'E-E3-dep', kind: 'proposed',
        action: 'bound', reason: 'E-E3 依赖队列行先行落绑定（同批次台账）',
      });
    }
    const res = await writeBinding(item.table, item.rowId, item.binding!, batchKey,
      { ...item.evidence, inflight: item.inflight, kind: item.kind });
    if (res.action === 'bound') {
      bound++;
      budget.left--;
      if (item.kind === 'partial') partialBound++;
      rows.push({ ...base, action: 'bound', binding: res.after });
    } else if (res.action === 'skipped') {
      skipped++;
      rows.push({ ...base, action: 'skipped', reason: '行已绑定（守卫 ac_instance IS NULL 跳过，零副作用）' });
    } else if (res.action === 'skipped-missing') {
      skippedMissing++;
      rows.push({ ...base, action: 'skipped-missing', reason: '目标行已不存在' });
    } else {
      skippedConflict++;
      rows.push({ ...base, action: 'skipped-conflict', reason: '写入守卫未生效（并发变更）' });
    }
  }

  const pr = pendingReview(a.items);
  return {
    mode: 'execute',
    batchKey,
    generatedAt: new Date().toISOString(),
    projectFilter: opts.projectId,
    batchSize: opts.batchSize,
    inflightFirst: true,
    rows,
    pendingReview: pr,
    summary: {
      scanned: a.counts.scanned, bound, skipped, skippedConflict, skippedMissing, deferred,
      ambiguous: a.counts.ambiguous, noEvidence: a.counts.noEvidence,
      partial: a.counts.partial, partialBound,
      inflight: a.counts.inflight,
    },
  };
}

/* ---------------- 回滚（守卫恢复；写契约设计 §5.2） ---------------- */

interface LedgerRow {
  id: string; batch_key: string; target_table: TargetTable; target_id: string;
  before_value: BindSnapshot; after_value: BindSnapshot; evidence: Record<string, unknown>;
  rolled_back_at: string | null; created_at: string;
}

function snapshotEquals(a: BindSnapshot, b: BindSnapshot, cols: readonly string[]): boolean {
  return cols.every(k => (a[k] ?? null) === (b[k] ?? null));
}

async function runRollback(opts: Options): Promise<Record<string, unknown>> {
  const batchKey = opts.batchKey!;
  const ledger = await query<LedgerRow>(
    'SELECT id, batch_key, target_table, target_id, before_value, after_value, evidence, rolled_back_at, created_at ' +
    'FROM binding_backfill_row WHERE batch_key = $1 ORDER BY id', [batchKey]);
  const rows: Record<string, unknown>[] = [];
  let restored = 0, skippedChanged = 0, skippedAlready = 0, skippedMissing = 0;

  for (const l of ledger) {
    const base = { ledgerId: Number(l.id), targetTable: l.target_table, targetId: Number(l.target_id) };
    if (l.rolled_back_at !== null) {
      skippedAlready++;
      rows.push({ ...base, action: 'skipped-already', reason: '该台账行已回滚（幂等跳过）' });
      continue;
    }
    const cols = l.target_table === 'requirement_queue' ? QUEUE_BIND_COLS : EXEC_BIND_COLS;
    const current = await readBindSnapshot(l.target_table, Number(l.target_id));
    if (!current) {
      // 目标行已删除（需求级联）：无可恢复内容，关闭台账条目
      skippedMissing++;
      if (!opts.dryRun) {
        await exec('UPDATE binding_backfill_row SET rolled_back_at=NOW() WHERE id=$1 AND rolled_back_at IS NULL', [Number(l.id)]);
      }
      rows.push({ ...base, action: 'skipped-missing', reason: '目标行已不存在（无可恢复内容，台账条目关闭）' });
      continue;
    }
    if (!snapshotEquals(current, l.after_value, cols)) {
      skippedChanged++;
      rows.push({ ...base, action: 'skipped-changed', reason: '当前绑定值 ≠ 批次写入值（后续合法写入），跳过不覆盖' });
      continue;
    }
    if (opts.dryRun) {
      restored++;
      rows.push({ ...base, action: 'restored', dryRun: true, restoreTo: l.before_value });
      continue;
    }
    const n = await withTx(async tx => {
      const before = l.before_value;
      const affected = l.target_table === 'requirement_queue'
        ? await tx.exec(
          'UPDATE requirement_queue SET ac_instance=$1, workspace_id=$2, region=$3, updated_at=NOW() ' +
          'WHERE id=$4 AND ac_instance=$5',
          [before.ac_instance ?? null, before.workspace_id ?? null, before.region ?? null, Number(l.target_id), l.after_value.ac_instance])
        : await tx.exec(
          'UPDATE requirement_execution SET ac_instance=$1, workspace_id=$2, region=$3, team_id=$4, room_id=$5, updated_at=NOW() ' +
          'WHERE id=$6 AND ac_instance=$7',
          [before.ac_instance ?? null, before.workspace_id ?? null, before.region ?? null,
            before.team_id ?? null, before.room_id ?? null, Number(l.target_id), l.after_value.ac_instance]);
      if (affected === 0) return 0;
      await tx.exec('UPDATE binding_backfill_row SET rolled_back_at=NOW() WHERE id=$1 AND rolled_back_at IS NULL', [Number(l.id)]);
      return affected;
    });
    if (n > 0) {
      restored++;
      rows.push({ ...base, action: 'restored', restoreTo: l.before_value });
    } else {
      skippedChanged++;
      rows.push({ ...base, action: 'skipped-changed', reason: '回滚守卫未生效（并发变更），跳过不覆盖' });
    }
  }

  return {
    mode: 'rollback',
    batchKey,
    dryRun: opts.dryRun,
    generatedAt: new Date().toISOString(),
    rows,
    summary: { total: ledger.length, restored, skippedChanged, skippedAlready, skippedMissing },
  };
}

/* ---------------- 报告（零写入：台账汇总 + 待核对清单） ---------------- */

async function runReport(opts: Options): Promise<Record<string, unknown>> {
  const batchKey = opts.batchKey!;
  const ledger = await query<LedgerRow>(
    'SELECT id, target_table, target_id, before_value, after_value, evidence, rolled_back_at, created_at ' +
    'FROM binding_backfill_row WHERE batch_key = $1 ORDER BY id', [batchKey]);
  const byTable: Record<string, number> = { requirement_queue: 0, requirement_execution: 0 };
  let restored = 0;
  for (const l of ledger) {
    byTable[l.target_table] = (byTable[l.target_table] ?? 0) + 1;
    if (l.rolled_back_at !== null) restored++;
  }
  const a = await analyze(opts.projectId);
  return {
    mode: 'report',
    batchKey,
    generatedAt: new Date().toISOString(),
    ledger: {
      total: ledger.length,
      byTable,
      restored,
      active: ledger.length - restored,
      rows: ledger.map(l => ({
        ledgerId: Number(l.id), targetTable: l.target_table, targetId: Number(l.target_id),
        rule: (l.evidence as { rule?: string }).rule ?? null,
        binding: l.after_value, rolledBackAt: l.rolled_back_at, createdAt: l.created_at,
      })),
    },
    pendingReview: pendingReview(a.items),
    counts: a.counts,
  };
}

/* ---------------- 入口 ---------------- */

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  let report: Record<string, unknown>;
  switch (opts.mode) {
    case 'preview': report = await runPreview(opts); break;
    case 'execute': report = await runExecute(opts); break;
    case 'rollback': report = await runRollback(opts); break;
    case 'report': report = await runReport(opts); break;
  }
  const json = JSON.stringify(report, null, 2);
  process.stdout.write(json + '\n');
  if (opts.out) {
    writeFileSync(opts.out, json + '\n', 'utf8');
    process.stderr.write(`报告已写入 ${opts.out}\n`);
  }
  await pool.end();
}

main().catch(async (e: unknown) => {
  const msg = e instanceof Error ? e.message : String(e);
  process.stderr.write(`回填脚本失败：${msg}\n`);
  await pool.end().catch(() => undefined);
  process.exit(1);
});