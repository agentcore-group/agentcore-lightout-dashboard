import { createHash } from 'node:crypto';
import { config } from '../config';
import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  listRegionPipelineRuns, runRegionPipeline, yunxiaoUpstreamStatus, type YunxiaoRegionRun,
} from '../adapters/yunxiao';
import { ensureAskpassScript, lsRemoteHead } from '../adapters/code-source-git';
import { cloneUrl, gitAuthFor, resolveBoundRepos } from './code-index-service';
import { dbNowMs, listActiveLeases, type LeaseConflictInfo, type LeaseEnv } from './deploy-lease-service';
import { getSnapshot } from './sync-service';
import { requireYunxiao } from './yunxiao-credential-service';
import type { McpBoundWorkspace } from './mcp-workspace-context-service';

/**
 * REQ-2026-1768：项目级发布协调唯一实现（一次登记、一次触发）。
 * 设计：docs/design/2026-12-27-req-2026-1768-project-deployment.md。
 *
 * 三个薄入口（Agent HTTP /agent/v1/deploy、create-flow MCP start_project_deployment、CLI hd flow deploy）
 * 只做参数校验与转发，业务逻辑全部收敛在本模块：
 *  - 受信绑定解析项目/仓库/环境/流水线/当前顶层任务权限（禁止调用方自带项目/流水线/地址/凭据参数）；
 *  - 核对 main SHA、在途运行与本任务有效 deploy 租约后「登记一次、触发一次」；
 *  - 数据库原子登记（agent_flow_claim 主键）防并发/重试重复触发；外部请求与本地事务分开；
 *  - 触发结果未知 → pending_verification（不盲重发、不把登记当成功、不解析备注推断 run）；
 *  - 已知成功重复调用 → 原样返回既有 runId 与提交（不新增登记）。
 * 旧「先申请租约再触发」两步流程与通用 Flow/Codeup/租约接口兼容保留（claim 原语收敛于 registerFlowClaim）。
 */

/* ---------- 错误码（HTTP detail / MCP code 同源） ---------- */

export type DeploymentErrorCode =
  | 'binding_denied'            // 受信绑定不可解析（MCP 全局令牌/工作空间未导入/多绑定）
  | 'inactive_or_unauthorized'  // 令牌过期、任务未 sent、无 deploy 授权、需求不匹配
  | 'no_pipeline_mapping'       // 项目 cicd 绑定无唯一目标环境 Flow 流水线
  | 'no_repo_binding'           // 项目未绑定代码库
  | 'repo_binding_ambiguous'    // 项目绑定多于一个代码库（无法唯一确定 main）
  | 'main_sha_unavailable'      // 实时 main HEAD 不可得（保守不触发）
  | 'main_sha_mismatch'         // main HEAD 与期望 SHA 不符（版本漂移）
  | 'pipeline_busy'             // 在途 run 或运行列表不可得（保守不触发）
  | 'env_busy'                  // 环境被他人 deploy 租约占用 / verify 冻结
  | 'lease_required'            // 无本任务有效 deploy 租约（先 acquire）
  | 'lease_expiring'            // 租约剩余 ≤1 分钟（先 extend）
  | 'trigger_rejected';         // Flow 明确拒绝（4xx，未产生 run）；尝试已消耗

/** 业务错误：code 为稳定错误码（入口直接透出），message 用户可见中文；conflict 仅 env_busy 携带（1763 同构）。 */
export class DeploymentError extends AdapterError {
  readonly code: DeploymentErrorCode;
  readonly httpStatus: number;
  readonly conflict?: LeaseConflictInfo;
  constructor(code: DeploymentErrorCode, message: string, httpStatus: number, conflict?: LeaseConflictInfo) {
    super(message);
    this.name = 'DeploymentError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.conflict = conflict;
  }
}

/* ---------- 受信调用方 ---------- */

export type DeploymentCaller =
  | { kind: 'mcp-team'; workspace: McpBoundWorkspace; bindingId: number; teamId: string; projectId: number }
  | { kind: 'agent-grant'; tokenHash: string }
  | { kind: 'mcp-workspace'; workspace: McpBoundWorkspace | null };

export interface StartDeploymentInput {
  caller: DeploymentCaller;
  /** 当前顶层团队任务 id（与租约授权/队列 sent 行一致） */
  task: string;
  env: 'integration' | 'verification';
  /** 期望的 main HEAD 完整 SHA（40 位小写 hex） */
  sha: string;
}

export interface StartDeploymentResult {
  state: 'triggered' | 'pending_verification';
  leaseId: number;
  pipelineId: number;
  /** 已确认运行号；pending_verification 恒 null */
  runId: number | null;
  /** 已确认触发的提交；pending_verification 恒 null */
  commitSha: string | null;
  /** true = 已知成功态重读既有结果（未新增登记、未触发） */
  replayed?: boolean;
}

/* ---------- 授权解析（authorizedTask 同款语义；exclusive 与路由逐字一致） ---------- */

const exclusive = `NOT EXISTS (SELECT 1 FROM project_agent_team other WHERE
  other.workspace_id=t.workspace_id AND other.team_id=t.team_id AND other.project_id<>t.project_id)`;

/** 任务 deploy 授权：single 需求或 implement 轮显式 deploy 授权且未结束（与 agent-lease authorizedTask 同式） */
const deployAuthorized = `(r.execution_mode='single' OR EXISTS(SELECT 1 FROM requirement_execution_round e
 WHERE e.requirement_id=r.id AND e.task_id=q.team_task_id AND e.scope='implement'
 AND e."authorization"->>'deploy'='true' AND e.finished_at IS NULL))`;

export interface BindingRow { binding_id: number | string; project_id: number | string; requirement_id: number | string; code: string }

/** Agent 租约授权令牌路径：digest + purpose=deploy + 任务 sent + deploy 授权（grant 过期/不匹配 → 空） */
const GRANT_SQL = `SELECT t.id AS binding_id, t.project_id, r.id AS requirement_id, r.code FROM agent_lease_grant g
 JOIN project_agent_team t ON t.id=g.binding_id AND t.project_id=g.project_id
 AND t.instance=g.instance AND t.team_id=g.team_id AND t.workspace_id=g.workspace_id
 JOIN requirement_queue q ON q.project_id=t.project_id AND q.team_id=t.team_id
 JOIN requirement r ON r.id=q.requirement_id AND r.project_id=q.project_id
 WHERE g.digest=$1 AND g.purpose='deploy' AND g.expires_at>now() AND q.team_task_id=$2
 AND r.team_task_id=q.team_task_id AND q.status='sent' AND ${exclusive}
 AND ${deployAuthorized}`;

/** MCP 工作空间路径：同一 exclusive + 任务 sent + deploy 授权（绑定行唯一性先行校验） */
const WORKSPACE_SQL = `SELECT t.id AS binding_id, t.project_id, r.id AS requirement_id, r.code FROM project_agent_team t
 JOIN requirement_queue q ON q.project_id=t.project_id AND q.team_id=t.team_id
 JOIN requirement r ON r.id=q.requirement_id AND r.project_id=q.project_id
 WHERE t.id=$1 AND q.team_task_id=$2
 AND r.team_task_id=q.team_task_id AND q.status='sent' AND ${exclusive}
 AND ${deployAuthorized}`;

export async function resolveBinding(caller: DeploymentCaller, task: string): Promise<BindingRow> {
  if (caller.kind === 'agent-grant') {
    const row = await queryOne<BindingRow>(GRANT_SQL, [caller.tokenHash, task]);
    if (!row) throw new DeploymentError('inactive_or_unauthorized', '租约授权无效或任务未处于可发布状态（令牌过期、任务未派发或缺少 deploy 授权）', 403);
    return row;
  }
  const ws = caller.workspace;
  if (caller.kind === 'mcp-team') {
    const row = await queryOne<BindingRow>(WORKSPACE_SQL +
      ' AND t.workspace_id=$3 AND t.instance=$4 AND t.team_id=$5 AND t.project_id=$6',
      [caller.bindingId, task, caller.workspace.workspaceId, caller.workspace.instance, caller.teamId, caller.projectId]);
    if (!row) throw new DeploymentError('inactive_or_unauthorized', '团队绑定或发布授权无效', 403);
    return row;
  }
  if (!ws) throw new DeploymentError('binding_denied', '项目发布需要工作空间专属令牌（全局安装令牌无法确定受信项目绑定）', 403);
  const teams = await query<{ id: number | string; project_id: number | string }>(
    'SELECT id, project_id FROM project_agent_team WHERE workspace_id=$1 AND instance=$2 ORDER BY id',
    [ws.workspaceId, ws.instance]);
  if (teams.length !== 1) {
    throw new DeploymentError('binding_denied',
      teams.length === 0 ? '工作空间未导入任何项目团队，无法解析受信项目绑定' : '工作空间绑定了多个团队，无法唯一确定项目绑定（拒绝猜测）', 403);
  }
  const row = await queryOne<BindingRow>(WORKSPACE_SQL, [teams[0].id, task]);
  if (!row) throw new DeploymentError('inactive_or_unauthorized', '任务未处于可发布状态（任务未派发、需求不匹配或缺少 deploy 授权）', 403);
  return row;
}

/* ---------- 流水线映射（项目 cicd 绑定，不做全局回退） ---------- */

/** 终态集与旧 CLI flow deploy 逐字一致；其余（RUNNING/WAITING/未知）一律视为在途 */
export const TERMINAL_RUN_STATUSES = new Set(['SUCCESS', 'FAIL', 'FAILED', 'CANCELED', 'CANCELLED', 'STOPPED']);

export function isTerminalRunStatus(status: string): boolean {
  return TERMINAL_RUN_STATUSES.has(String(status ?? '').toUpperCase());
}

interface SnapshotPipeline { pipelineId: number; name: string }

/** 可见流水线集合（与 resolveCicdRefKeys 的 selected/excluded/pick 规则同式，但无全局 provider 回退）：
 *  selected 非空 → 交集；mode='pick' 且 selected 空 → 空集；否则全集减 excluded。 */
export function visiblePipelineIds(
  items: SnapshotPipeline[], locator: Record<string, unknown> | null, selected: unknown[],
): number[] {
  const excluded = new Set((Array.isArray(locator?.excluded) ? (locator!.excluded as unknown[]) : []).map(String));
  const sel = (Array.isArray(selected) ? selected : []).map(String);
  let base = items.filter(p => Number.isFinite(p.pipelineId) && p.pipelineId > 0 && !excluded.has('flow-' + p.pipelineId));
  if (sel.length) {
    const picked = new Set(sel);
    base = base.filter(p => picked.has('flow-' + p.pipelineId));
  } else if (String(locator?.mode ?? '') === 'pick') {
    base = [];
  }
  return base.map(p => p.pipelineId);
}

/** 环境 → 流水线命名约定（deploy-coordination.md §5）：验证流水线名以 -verify 结尾，集成流水线不带该后缀。
 *  恰一个候选才返回；零/多候选 → null（调用方报 no_pipeline_mapping，不猜测）。 */
export function pickPipelineForEnv(
  items: SnapshotPipeline[], visible: number[], env: 'integration' | 'verification',
): SnapshotPipeline | null {
  const byId = new Map(items.map(p => [p.pipelineId, p]));
  const candidates = visible
    .map(id => byId.get(id))
    .filter((p): p is SnapshotPipeline => !!p)
    .filter(p => env === 'verification' ? p.name.endsWith('-verify') : !p.name.endsWith('-verify'));
  return candidates.length === 1 ? candidates[0] : null;
}

export async function resolvePipeline(projectId: number, env: 'integration' | 'verification'): Promise<{ pipelineId: number; provider: string }> {
  const src = await queryOne<{ provider: string; locator: Record<string, unknown> | null; selected: unknown[] }>(
    "SELECT provider, locator, selected FROM project_source WHERE project_id=$1 AND kind='cicd'", [projectId]);
  const provider = String(src?.provider ?? '').trim();
  if (!provider || (provider !== 'flow' && !provider.startsWith('flow-'))) {
    throw new DeploymentError('no_pipeline_mapping', '项目未绑定云效 Flow 流水线源，无法确定发布流水线（不回退全局配置）', 422);
  }
  const snap = await getSnapshot(provider).catch(() => null);
  const rows = (Array.isArray(snap?.data) ? snap!.data : []) as Array<Record<string, unknown>>;
  const items: SnapshotPipeline[] = rows
    .map(p => ({ pipelineId: Number(p.pipelineId), name: String(p.name ?? p.pipelineName ?? '') }))
    .filter(p => Number.isFinite(p.pipelineId) && p.pipelineId > 0);
  const visible = visiblePipelineIds(items, src?.locator ?? null, src?.selected ?? []);
  const picked = pickPipelineForEnv(items, visible, env);
  if (!picked) {
    throw new DeploymentError('no_pipeline_mapping',
      `项目绑定的 Flow 流水线中无法唯一确定${env === 'verification' ? '验证' : '集成'}环境流水线（命名约定：验证流水线以 -verify 结尾）`, 422);
  }
  return { pipelineId: picked.pipelineId, provider };
}

/* ---------- main SHA 核对（1685 同款原语：绑定仓库 + 实时 ls-remote） ---------- */

async function verifyMainSha(projectId: number, expected: string): Promise<void> {
  const repos = await resolveBoundRepos(projectId, { syncIfMissing: false });
  if (repos.length === 0) throw new DeploymentError('no_repo_binding', '项目未绑定代码仓库，无法核对 main SHA', 422);
  if (repos.length > 1) throw new DeploymentError('repo_binding_ambiguous', '项目绑定了多个代码仓库，无法唯一确定发布主线（拒绝猜测）', 422);
  const repo = repos[0];
  let head: string;
  try {
    const auth = await gitAuthFor(repo);
    const askpass = ensureAskpassScript(config.codegraphWorkspaceDir);
    head = await lsRemoteHead(cloneUrl(repo, auth), 'main', {
      cwd: config.codegraphWorkspaceDir, auth, askpass, timeoutMs: 15_000,
    });
  } catch (e) {
    if (e instanceof DeploymentError) throw e;
    throw new DeploymentError('main_sha_unavailable', `实时获取 main HEAD 失败（保守不触发）：${e instanceof Error ? e.message : String(e)}`, 422);
  }
  if (head !== expected) {
    throw new DeploymentError('main_sha_mismatch', `main HEAD 已漂移（当前 ${head.slice(0, 12)}…，期望 ${expected.slice(0, 12)}…）：请基于最新 main 重新发起`, 422);
  }
}

/* ---------- 租约核对（holder 派生与 agent-lease 路由逐字同式） ---------- */

const sha256 = (x: string) => createHash('sha256').update(x).digest('hex');

/** 租约持有者派生（与路由 acquire 同式：bindingId 字符串化参与 JSON） */
export function deriveHolder(bindingId: number | string, task: string, env: string, sha: string): string {
  return 'hd-' + sha256(JSON.stringify([String(bindingId), task, 'deploy', env, sha])).slice(0, 40);
}

const LEASE_MARGIN_MS = 60_000; // 与 claim SQL 的 now()+interval '1 minute' 同口径

async function requireOwnLease(env: LeaseEnv, holder: string): Promise<{ id: number }> {
  const [active, nowMs] = await Promise.all([listActiveLeases(env), dbNowMs()]);
  const mine = active.find(l => l.purpose === 'deploy' && l.holder === holder);
  if (mine) {
    if (new Date(mine.expiresAt).getTime() <= nowMs + LEASE_MARGIN_MS) {
      throw new DeploymentError('lease_expiring', '部署租约剩余不足 1 分钟：请先续期（extend）再发起发布', 422);
    }
    return { id: mine.id };
  }
  const otherDeploy = active.find(l => l.purpose === 'deploy');
  if (otherDeploy) {
    throw new DeploymentError('env_busy', `环境正在部署（持有者 ${otherDeploy.holder}），请等待其释放或过期`, 409, {
      conflictType: 'deploy-busy', env, purpose: 'deploy',
      holder: otherDeploy.holder, expiresAt: otherDeploy.expiresAt, holders: [otherDeploy.holder],
    });
  }
  const verifies = active.filter(l => l.purpose === 'verify');
  if (verifies.length) {
    const latest = verifies.reduce((a, b) => (Date.parse(a.expiresAt) >= Date.parse(b.expiresAt) ? a : b));
    throw new DeploymentError('env_busy', `环境有 ${verifies.length} 个验证任务占用，验证期间禁止部署`, 409, {
      conflictType: 'verify-freeze', env, purpose: 'deploy',
      holder: verifies.map(v => v.holder).join('、').slice(0, 64),
      expiresAt: latest.expiresAt, holders: verifies.map(v => v.holder),
    });
  }
  throw new DeploymentError('lease_required', '本任务无生效的部署租约：请先申请租约（acquire）再发起发布', 422);
}

/* ---------- 原子登记（claim SQL 收敛；旧 claim 动作与 startDeployment 共用原语） ---------- */

/** 旧 claim 动作原语（SQL 与改造前路由逐字一致）：仅登记意图，不触发。返回是否登记成功。 */
export async function registerFlowClaim(leaseId: number, holder: string, env: LeaseEnv): Promise<boolean> {
  const claimed = await query<{ lease_id: number | string }>(
    `INSERT INTO agent_flow_claim(lease_id)
     SELECT id FROM deploy_lease WHERE id=$1 AND holder=$2 AND env=$3 AND purpose='deploy'
      AND released_at IS NULL AND expires_at>now()+interval '1 minute'
     ON CONFLICT DO NOTHING RETURNING lease_id`,
    [leaseId, holder, env]);
  return claimed.length > 0;
}

interface ClaimRow { lease_id: number | string; pipeline_id: number | string | null; run_id: number | string | null; commit_sha: string | null; state: string | null }

/** startDeployment 登记（带流水线/提交/初始 state）：主键冲突或租约失效 → 空（不触发） */
async function insertClaim(leaseId: number, pipelineId: number, sha: string, holder: string, env: LeaseEnv): Promise<boolean> {
  const claimed = await query<{ lease_id: number | string }>(
    `INSERT INTO agent_flow_claim(lease_id, pipeline_id, commit_sha, state)
     SELECT id, $2, $3, 'registered' FROM deploy_lease WHERE id=$1 AND holder=$4 AND env=$5 AND purpose='deploy'
      AND released_at IS NULL AND expires_at>now()+interval '1 minute'
     ON CONFLICT DO NOTHING RETURNING lease_id`,
    [leaseId, pipelineId, sha, holder, env]);
  return claimed.length > 0;
}

async function readClaim(leaseId: number): Promise<ClaimRow | undefined> {
  return queryOne<ClaimRow>(
    'SELECT lease_id, pipeline_id, run_id, commit_sha, state FROM agent_flow_claim WHERE lease_id=$1', [leaseId]);
}

async function markClaim(leaseId: number, state: 'triggered' | 'unknown' | 'rejected', runId: number | null): Promise<void> {
  await query('UPDATE agent_flow_claim SET state=$1, run_id=$2, updated_at=NOW() WHERE lease_id=$3', [state, runId, leaseId]);
}

/** 既有登记行 → 结果：已知成功重读既有 runId/提交；其余（legacy/registered/unknown/rejected）保守待核实。 */
function resultFromExistingClaim(leaseId: number, pipelineId: number, row: ClaimRow | undefined): StartDeploymentResult {
  if (row && row.state === 'triggered' && row.run_id != null) {
    return {
      state: 'triggered', leaseId, pipelineId: Number(row.pipeline_id ?? pipelineId),
      runId: Number(row.run_id), commitSha: row.commit_sha ?? null, replayed: true,
    };
  }
  return { state: 'pending_verification', leaseId, pipelineId, runId: null, commitSha: null };
}

/* ---------- 唯一入口 ---------- */

export async function startDeployment(input: StartDeploymentInput): Promise<StartDeploymentResult> {
  const { caller, task, env, sha } = input;
  // 1. 受信绑定 + 任务 deploy 授权
  const binding = await resolveBinding(caller, task);
  const projectId = Number(binding.project_id);
  // 2. 流水线映射（项目绑定，无全局回退）
  const { pipelineId, provider } = await resolvePipeline(projectId, env);
  // 3. main SHA 核对（实时 ls-remote）
  await verifyMainSha(projectId, sha);
  // 4. 在途运行核对（列表不可得同样保守拒绝）
  const conn = await requireYunxiao(provider);
  let runs: YunxiaoRegionRun[];
  try {
    runs = await listRegionPipelineRuns(conn, pipelineId);
  } catch (e) {
    throw new DeploymentError('pipeline_busy', `流水线运行列表不可得（保守不触发）：${e instanceof Error ? e.message : String(e)}`, 409);
  }
  if (runs.some(r => !isTerminalRunStatus(r.status))) {
    throw new DeploymentError('pipeline_busy', '流水线存在在途运行：请等待其结束后再发起发布', 409);
  }
  // 5. 本任务有效 deploy 租约（holder 与 acquire 同式）
  const holder = deriveHolder(binding.binding_id, task, env, sha);
  const lease = await requireOwnLease(env, holder);
  // 6. 原子登记（autocommit；外部请求与本地事务分开）
  const inserted = await insertClaim(lease.id, pipelineId, sha, holder, env);
  if (!inserted) {
    // 并发/重试：既有登记者负责触发；此处只读既有结果，绝不重发
    return resultFromExistingClaim(lease.id, pipelineId, await readClaim(lease.id));
  }
  // 7. 触发一次（登记已提交；结果未知保守待核实）
  let runId: number;
  try {
    runId = await runRegionPipeline(conn, pipelineId);
  } catch (e) {
    const status = yunxiaoUpstreamStatus(e);
    if (status != null && status >= 400 && status < 500) {
      await markClaim(lease.id, 'rejected', null);
      throw new DeploymentError('trigger_rejected', `流水线明确拒绝触发（未产生运行）：${e instanceof Error ? e.message : String(e)}`, 422);
    }
    await markClaim(lease.id, 'unknown', null);
    return { state: 'pending_verification', leaseId: lease.id, pipelineId, runId: null, commitSha: null };
  }
  if (!Number.isInteger(runId) || runId <= 0) {
    // 2xx 但响应体不可识别 → 结果未知（不猜测 run）
    await markClaim(lease.id, 'unknown', null);
    return { state: 'pending_verification', leaseId: lease.id, pipelineId, runId: null, commitSha: null };
  }
  await markClaim(lease.id, 'triggered', runId);
  return { state: 'triggered', leaseId: lease.id, pipelineId, runId, commitSha: sha };
}

/* ---------- REQ-2026-1780 v2：Paw 交付核验模型版本回读（BFF 与 MCP2.0 打包副本同源） ---------- */
export { PAW_DELIVERY_MODEL_VERSION } from './paw-delivery-verify-service';
