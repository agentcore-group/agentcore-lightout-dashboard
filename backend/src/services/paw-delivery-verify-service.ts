import { query, queryOne, exec } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import {
  getRegionChangeRequest, getRegionCommitCompare, regionCommitExists, getRegionPipelineRun,
  listRegionPipelineRuns, yunxiaoUpstreamStatus,
  type RegionChangeRequest, type YunxiaoConn, type YunxiaoRegionRun, type YunxiaoRegionRunDetail,
} from '../adapters/yunxiao';
import { ensureAskpassScript, lsRemoteHead } from '../adapters/code-source-git';
import { resolveBoundRepos, cloneUrl, gitAuthFor, type BoundRepo } from './code-index-service';
import {
  DeploymentError, resolveBinding, resolvePipeline, deriveHolder, isTerminalRunStatus,
  type BindingRow, type DeploymentCaller,
} from './project-deployment-service';
import { listActiveLeases, type LeaseEnv } from './deploy-lease-service';
import { requireYunxiao } from './yunxiao-credential-service';
import { writeAuditBestEffort } from './audit-service';
import { getReleaseConsistency } from './release-consistency-service';

/**
 * REQ-2026-1780 v2：项目1 Paw 并行发布真实交付核验（用户 2026-12-28 12:30 v2 决议）。
 * 设计：docs/design/2026-12-28-req-2026-1780-v2-paw-delivery-verify.md。
 * 统一 Spec：spec-v2-9b00265e…（v1 固定SHA/一次构建/同digest晋级/切换流水线已废止，不实现）。
 *
 * 方向 a 主线提交判定：受信任务绑定（1768 resolveBinding）+ 独立评审登记（paw_release_review）
 *   + 真实 MR 主线合入回读（含 squash：mergedRevision 权威，不做候选祖先包含误判）。
 * 方向 b 按环境关联：申请SHA（本任务 claim 登记）/指定 run 实测构建SHA（运行详情 sourceCommit，
 *   非全项目最新成功 run）/环境 /version 实测SHA（1685 观测，非申请值/当前 HEAD）/时间/QA证据/
 *   已有 digest 留存；证据不全标待核实。追加快照保留历史、可重新关联。
 * 方向 c 包含性：复用 1685 提交存在性/完整SHA/双向比较原语，区分构建含本单/环境归属/功能验收；
 *   主线前移且实证包含+QA通过 → 允许继续（不复跑已验证环境）；候选落后/分叉/不包含不得覆盖。
 * 方向 d 触发对账：1768 startDeployment 与 HEAD 检查零改动；只读对账按原登记与 run 回查，
 *   仅确认未触发时基于最新 main 重核包含与租约；已触发/未知禁止盲重发；
 *   区分主线前移/权限/并发/超时未知。实现落在服务端真实工作流。
 */

/** 版本回读标记：BFF 状态端点 / MCP2.0 打包副本（v2-project-deployment.cjs）同源导出。 */
export const PAW_DELIVERY_MODEL_VERSION = 'paw-delivery/2';

/* ---------- 错误（阶段/是否已触发标记；UNKNOWN 不作权限结论） ---------- */

export type PawStage =
  | 'resolve_binding' | 'resolve_mainline' | 'association' | 'run_readback'
  | 'env_observation' | 'inclusion' | 'reconcile' | 'overwrite_guard';

export type PawTriggered = boolean | 'unknown';

export class PawDeliveryError extends AdapterError {
  readonly code: string;
  readonly httpStatus: number;
  readonly stage: PawStage;
  readonly triggered: PawTriggered;
  constructor(code: string, message: string, httpStatus: number, stage: PawStage, triggered: PawTriggered = false) {
    super(message);
    this.name = 'PawDeliveryError';
    this.code = code;
    this.httpStatus = httpStatus;
    this.stage = stage;
    this.triggered = triggered;
  }
}

/** 脱敏（选择性复用 v1）：去链接（含 signed URL）/Bearer/键值令牌/JWT 形态；保留 40 位 hex SHA。 */
export function sanitizeUpstreamText(text: unknown): string {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s'"<>]+/gi, '[链接已脱敏]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[已脱敏]')
    .replace(/((?:pat|token|password|secret|accesskey|signature|authorization)\s*[:=]\s*)[^\s,;"']+/gi, '$1[已脱敏]')
    .replace(/[A-Za-z0-9_\-]{16,}\.[A-Za-z0-9_\-]{8,}(?:\.[A-Za-z0-9_\-]+)?/g, '[已脱敏]')
    .slice(0, 400);
}

function wrapError(e: unknown, stage: PawStage, triggered: PawTriggered = false): never {
  if (e instanceof PawDeliveryError) throw e;
  if (e instanceof DeploymentError) {
    throw new PawDeliveryError(e.code, e.message, e.httpStatus, stage, triggered);
  }
  const st = yunxiaoUpstreamStatus(e);
  const raw = e instanceof Error ? e.message : String(e);
  if (st == null && /超时/.test(raw)) {
    throw new PawDeliveryError('upstream_timeout', `上游查询超时（保守不结论）：${sanitizeUpstreamText(raw)}`, 422, stage, triggered);
  }
  throw new PawDeliveryError('upstream_unavailable',
    `上游不可用（保守不结论，非调用方授权结论）：${sanitizeUpstreamText(raw)}`, 422, stage, triggered);
}

const sha40 = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{40}$/.test(s) && !/^0{40}$/.test(s);
const digestOk = (s: unknown): s is string => typeof s === 'string' && /^sha256:[0-9a-f]{64}$/.test(s);
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ---------- 项目开关（仅 Paw 生效；缺省关闭=零变更） ---------- */

export interface PawDeliveryConfig { enabled: boolean; teamId: string }
export const pawSettingKey = (projectId: number) => `paw_delivery:p${projectId}`;

export async function getPawDeliveryConfig(projectId: number): Promise<PawDeliveryConfig> {
  const row = await queryOne<{ value: unknown }>('SELECT value FROM app_setting WHERE "key" = $1', [pawSettingKey(projectId)]);
  const v = row?.value;
  if (!v || typeof v !== 'object') return { enabled: false, teamId: '' };
  const o = v as Record<string, unknown>;
  return { enabled: o.enabled === true, teamId: String(o.teamId ?? '') };
}

export async function setPawDeliveryConfig(projectId: number, config: PawDeliveryConfig, actor: { userId?: number | null; username?: string; actorKind?: 'user' | 'system' }): Promise<PawDeliveryConfig> {
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = $2::jsonb, updated_at = NOW()',
    [pawSettingKey(projectId), JSON.stringify(config)]);
  await writeAuditBestEffort({
    userId: actor.userId ?? null, username: actor.username ?? '', actorKind: actor.actorKind ?? 'system',
    action: 'paw_delivery_config_changed', resourceType: 'project', resourceId: String(projectId), projectId,
    detail: { enabled: config.enabled, teamId: config.teamId },
  });
  return getPawDeliveryConfig(projectId);
}

/** 分流：开关启用 + 受信绑定团队匹配。缺省/关闭/不匹配 → disabled（旧路径零变更）。 */
export async function resolvePawRouting(projectId: number, bindingId: number | string): Promise<{ paw: boolean; config: PawDeliveryConfig; reason: string }> {
  const config = await getPawDeliveryConfig(projectId);
  if (!config.enabled) return { paw: false, config, reason: 'disabled' };
  if (!config.teamId) return { paw: false, config, reason: 'no_team_configured' };
  const team = await queryOne<{ team_id: string }>('SELECT team_id FROM project_agent_team WHERE id=$1', [bindingId]);
  if (!team || team.team_id !== config.teamId) return { paw: false, config, reason: 'team_mismatch' };
  return { paw: true, config, reason: 'enabled_team_match' };
}

/* ---------- 独立评审登记（复用 v1 表与幂等语义） ---------- */

export interface PawReviewRow {
  id: number | string; project_id: number | string; requirement_id: number | string; task_id: string;
  repo_id: string; candidate_sha: string; mr_local_id: number | string; review_ref: string; reviewed_by: string;
  created_at: string; updated_at: string;
}

export interface RegisterReviewInput {
  projectId: number; requirementId: number; task: string; repoId: string;
  candidateSha: string; mrLocalId: number; reviewRef: string; reviewedBy: string;
  actor: { userId?: number | null; username?: string; actorKind?: 'user' | 'system' };
}

export async function registerPawReview(input: RegisterReviewInput): Promise<{ review: PawReviewRow; replayed: boolean }> {
  if (!sha40(input.candidateSha)) throw new PawDeliveryError('wrong_source', '评审候选 SHA 必须为 40 位小写完整 SHA', 422, 'resolve_mainline');
  if (!Number.isInteger(input.mrLocalId) || input.mrLocalId <= 0) throw new PawDeliveryError('wrong_source', 'MR 编号必须为正整数', 422, 'resolve_mainline');
  const inserted = await query<PawReviewRow>(
    'INSERT INTO paw_release_review (project_id, requirement_id, task_id, repo_id, candidate_sha, mr_local_id, review_ref, reviewed_by) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT ON CONSTRAINT uniq_paw_review DO NOTHING RETURNING *',
    [input.projectId, input.requirementId, input.task, input.repoId, input.candidateSha, input.mrLocalId, input.reviewRef.slice(0, 256), input.reviewedBy.slice(0, 64)]);
  const row = inserted[0] ?? await queryOne<PawReviewRow>(
    'SELECT * FROM paw_release_review WHERE requirement_id=$1 AND task_id=$2 AND candidate_sha=$3',
    [input.requirementId, input.task, input.candidateSha]);
  if (!row) throw new PawDeliveryError('upstream_unavailable', '评审登记失败（数据库无返回行）', 422, 'resolve_mainline');
  await writeAuditBestEffort({
    userId: input.actor.userId ?? null, username: input.actor.username ?? '', actorKind: input.actor.actorKind ?? 'system',
    action: 'paw_review_registered', resourceType: 'paw_release_review', resourceId: String(row.id), projectId: input.projectId,
    detail: { requirementId: input.requirementId, task: input.task, candidateSha: input.candidateSha, mrLocalId: input.mrLocalId, reviewRef: input.reviewRef.slice(0, 256), reviewedBy: input.reviewedBy, replayed: inserted.length === 0 },
  });
  return { review: row, replayed: inserted.length === 0 };
}

/* ---------- admin 入口任务绑定解析（1768 同款 sent 队列 + exclusive 语义） ---------- */

export async function resolveTaskBinding(projectId: number, task: string): Promise<BindingRow> {
  const row = await queryOne<BindingRow>(
    'SELECT t.id AS binding_id, t.project_id, r.id AS requirement_id, r.code FROM project_agent_team t ' +
    'JOIN requirement_queue q ON q.project_id=t.project_id AND q.team_id=t.team_id ' +
    'JOIN requirement r ON r.id=q.requirement_id AND r.project_id=q.project_id ' +
    "WHERE t.project_id=$1 AND q.team_task_id=$2 AND q.status='sent' AND r.team_task_id=q.team_task_id " +
    'AND NOT EXISTS(SELECT 1 FROM project_agent_team o WHERE o.workspace_id=t.workspace_id AND o.team_id=t.team_id AND o.project_id<>t.project_id) LIMIT 1',
    [projectId, task]);
  if (!row) throw new PawDeliveryError('inactive_or_unauthorized', '任务未发送或受信绑定不可解析（拒绝核验）', 403, 'resolve_binding');
  return row;
}

/* ---------- 方向 a：主线提交判定（含 squash） ---------- */

export interface MainlineResolution {
  mainlineSha: string; repo: BoundRepo; repoNumericId: number;
  mr: RegionChangeRequest; review: PawReviewRow; conn: YunxiaoConn;
}

export async function resolveMainlineCommit(
  projectId: number, requirementId: number, code: string, task: string,
): Promise<MainlineResolution> {
  const stage: PawStage = 'resolve_mainline';
  // 条件一「受信任务绑定」由调用前置的 1768 resolveBinding 保证。
  const review = await queryOne<PawReviewRow>(
    'SELECT * FROM paw_release_review WHERE requirement_id=$1 AND task_id=$2 ORDER BY id DESC LIMIT 1',
    [requirementId, task]);
  if (!review) {
    throw new PawDeliveryError('unreviewed', '主线提交拒绝推导：当前任务无独立评审登记（先登记候选 SHA 与评审记录引用）', 422, stage);
  }
  let repos: BoundRepo[] = [];
  try { repos = await resolveBoundRepos(projectId, { syncIfMissing: false }); } catch (e) { wrapError(e, stage); }
  if (repos.length === 0) throw new PawDeliveryError('no_repo_binding', '项目未绑定代码仓库，无法核对 MR 主线合入记录', 422, stage);
  if (repos.length > 1) throw new PawDeliveryError('repo_binding_ambiguous', '项目绑定了多个代码仓库，无法唯一确定发布主线（拒绝猜测）', 422, stage);
  const repo = repos[0];
  if (review.repo_id !== repo.repoId) {
    throw new PawDeliveryError('wrong_source', '评审登记的仓库与项目当前绑定仓库不一致（拒绝跨仓库推导）', 422, stage);
  }
  const repoNumericId = Number(repo.repoId.replace(/^[a-z]+-/, ''));
  let conn: YunxiaoConn | null = null;
  try { conn = await requireYunxiao(repo.provider); } catch (e) { wrapError(e, stage); }
  let mr: RegionChangeRequest | null = null;
  try { mr = await getRegionChangeRequest(conn!, repoNumericId, Number(review.mr_local_id)); } catch (e) { wrapError(e, stage); }
  if (!mr) throw new PawDeliveryError('no_merge_record', '主线提交拒绝推导：评审登记的 MR 不存在（无主线合入记录）', 422, stage);
  if (mr!.targetBranch !== 'main' || !new RegExp('^[\\w-]+/' + escapeRe(code) + '(?:[-_]|$)', 'i').test(mr!.sourceBranch)) {
    throw new PawDeliveryError('wrong_source', 'MR 范围不符：必须为本单需求分支合入 main 的合并请求（拒绝任意历史 SHA）', 422, stage);
  }
  if (mr!.state !== 'merged' || !sha40(mr!.mergedRevision)) {
    throw new PawDeliveryError('no_merge_record', '主线提交拒绝推导：MR 尚未合入 main 或缺少完整合入提交（不以当前 HEAD/申请值冒充）', 422, stage);
  }
  if (mr!.allRequirementsPass !== true) {
    throw new PawDeliveryError('unreviewed', '主线提交拒绝推导：MR 合并门禁未通过或不可核实（未评审不放行）', 422, stage);
  }
  // squash 兼容：mergedRevision 即权威主线提交（squash 产生新提交，候选祖先包含判定会误拒，故不做）。
  // 存在性核实复用 1685 同款 regionCommitExists 原语。
  try {
    const exists = await regionCommitExists(conn!, repoNumericId, mr!.mergedRevision!);
    if (!exists) throw new PawDeliveryError('no_merge_record', '合入提交在仓库中不存在（保守拒绝，不臆造主线提交）', 422, stage);
  } catch (e) { wrapError(e, stage); }
  return { mainlineSha: mr!.mergedRevision!, repo, repoNumericId, mr: mr!, review, conn: conn! };
}

/* ---------- 方向 c：包含性分类（纯函数；复用 1685 双向比较语义） ---------- */

export type InclusionState =
  | 'pending_verification' | 'build_not_containing' | 'env_contains' | 'verified' | 'env_behind' | 'diverged';

export interface InclusionInput {
  runId: number | null; runStatus: string | null;
  buildContains: boolean | null; envContains: boolean | null;
  envReachable: boolean; envSha: string | null;
  /** env 是否为主线提交祖先（环境落后）：compare(from=mainline,to=env)===0 且 env≠mainline */
  envIsAncestorOfMainline: boolean | null;
  qaVerdict: string | null;
}

/** 三层区分：构建含本单 × 运行环境归属 × 功能验收。证据不全 → 待核实（不虚构）。 */
export function classifyInclusion(x: InclusionInput): InclusionState {
  if (x.runId == null || x.runStatus == null || !isTerminalRunStatus(x.runStatus)) return 'pending_verification';
  if (x.buildContains === false) return 'build_not_containing';
  if (!x.envReachable || x.envSha == null || x.envContains == null) return 'pending_verification';
  if (x.envContains) return x.qaVerdict === 'pass' ? 'verified' : 'env_contains';
  if (x.envIsAncestorOfMainline) return 'env_behind';
  return 'diverged';
}

export interface OverwriteCheck { allowed: boolean; reason: string | null; relation: 'equal' | 'ahead' | 'behind' | 'diverged' | 'not_containing' | 'unknown' }

/** 覆盖守卫：候选落后于环境、分叉、或明确不包含本单 → 不得覆盖。
 *  cmpCA=compare(from=candidate,to=env)（候选有而环境无）；cmpAC=compare(from=env,to=candidate)；
 *  cmpCM=compare(from=candidate,to=mainline)（本单有而候选无 → >0 即候选不包含本单）。 */
export function checkOverwrite(candidateSha: string, envSha: string | null, mainlineSha: string, cmpCA: number | null, cmpAC: number | null, cmpCM: number | null): OverwriteCheck {
  if (!sha40(candidateSha) || !sha40(mainlineSha)) return { allowed: false, reason: 'SHA 非完整 40 位（拒绝不完整证据）', relation: 'unknown' };
  if (cmpCM != null && cmpCM > 0) return { allowed: false, reason: '候选版本明确不包含本单主线提交（不得覆盖）', relation: 'not_containing' };
  if (envSha == null || cmpCA == null || cmpAC == null) return { allowed: true, reason: null, relation: 'unknown' };
  if (candidateSha === envSha) return { allowed: true, reason: null, relation: 'equal' };
  if (cmpCA === 0 && cmpAC > 0) return { allowed: false, reason: '候选落后于环境已发布版本（不得覆盖较新版本）', relation: 'behind' };
  if (cmpCA > 0 && cmpAC === 0) return { allowed: true, reason: null, relation: 'ahead' };
  return { allowed: false, reason: '候选与环境版本分叉不可序（保守拒绝覆盖）', relation: 'diverged' };
}

/* ---------- 台账快照 ---------- */

export interface PawDeliveryRecord {
  id: number | string; project_id: number | string; requirement_id: number | string; task_id: string; env: string;
  mainline_sha: string; requested_sha: string | null; pipeline_id: number | string | null; run_id: number | string | null;
  build_sha: string | null; run_status: string | null; env_sha: string | null; env_reachable: boolean;
  image_digest: string | null; qa_evidence_ref: string | null; qa_verdict: string | null;
  build_contains: boolean | null; env_contains: boolean | null; inclusion_state: string;
  detail: Record<string, unknown>; observed_at: string; created_at: string; updated_at: string;
}

interface ClaimJoin {
  lease_id: number | string; pipeline_id: number | string | null; run_id: number | string | null;
  commit_sha: string | null; state: string | null; holder: string; env: string; purpose: string;
  expires_at: string; released_at: string | null;
}

const CLAIM_JOIN_SQL =
  'SELECT c.lease_id, c.pipeline_id, c.run_id, c.commit_sha, c.state, l.holder, l.env, l.purpose, l.expires_at, l.released_at ' +
  'FROM agent_flow_claim c JOIN deploy_lease l ON l.id=c.lease_id ';

/** 指定 run 归属校验：join 租约 holder 必须等于本任务绑定派生 holder（防任意 run 冒充）。 */
async function claimByRun(runId: number, binding: BindingRow, task: string, env: string): Promise<ClaimJoin | null> {
  const row = await queryOne<ClaimJoin>(CLAIM_JOIN_SQL + 'WHERE c.run_id=$1', [runId]);
  if (!row) return null;
  if (row.env !== env || row.purpose !== 'deploy') {
    throw new PawDeliveryError('wrong_association', '指定 run 的租约环境/用途与本单不符（拒绝跨环境关联）', 422, 'association');
  }
  const expect = deriveHolder(binding.binding_id, task, env, String(row.commit_sha ?? ''));
  if (row.holder !== expect) {
    throw new PawDeliveryError('wrong_association', '指定 run 非本任务登记触发（holder 归属不符，拒绝冒充实测）', 422, 'association');
  }
  return row;
}

async function claimBySha(binding: BindingRow, task: string, env: string, sha: string): Promise<ClaimJoin | null> {
  const holder = deriveHolder(binding.binding_id, task, env, sha);
  return (await queryOne<ClaimJoin>(CLAIM_JOIN_SQL + 'WHERE l.holder=$1 AND l.env=$2 AND l.purpose=$3 ORDER BY c.lease_id DESC LIMIT 1', [holder, env, 'deploy'])) ?? null;
}

/* ---------- 方向 b/c：按环境关联核验（追加快照） ---------- */

export interface VerifyInput {
  binding: BindingRow; projectId: number; task: string; env: 'integration' | 'verification';
  runId?: number; requestedSha?: string; qaEvidenceRef?: string; qaVerdict?: string; digest?: string;
  actor: { userId?: number | null; username?: string; actorKind?: 'user' | 'system' };
}

export async function verifyPawDelivery(input: VerifyInput): Promise<{ record: PawDeliveryRecord; mainline: { sha: string; mrLocalId: number; mergeType: string | null } }> {
  const { binding, projectId, task, env } = input;
  const requirementId = Number(binding.requirement_id);
  const ml = await resolveMainlineCommit(projectId, requirementId, binding.code, task);
  // 关联定位：显式 runId（归属校验）> 申请 SHA（holder 反查）> 历史快照重新关联
  let claim: ClaimJoin | null = null;
  if (input.runId != null) {
    claim = await claimByRun(input.runId, binding, task, env);
    if (!claim) throw new PawDeliveryError('wrong_association', '指定 run 无本任务登记（agent_flow_claim 无记录，拒绝冒充实测）', 422, 'association');
  } else if (input.requestedSha) {
    if (!sha40(input.requestedSha)) throw new PawDeliveryError('wrong_source', '申请 SHA 必须为 40 位小写完整 SHA', 422, 'association');
    claim = await claimBySha(binding, task, env, input.requestedSha);
  } else {
    const prev = await queryOne<PawDeliveryRecord>(
      'SELECT * FROM paw_delivery_record WHERE requirement_id=$1 AND task_id=$2 AND env=$3 ORDER BY id DESC LIMIT 1',
      [requirementId, task, env]);
    if (prev?.run_id != null) claim = await claimByRun(Number(prev.run_id), binding, task, env);
    else if (prev?.requested_sha) claim = await claimBySha(binding, task, env, prev.requested_sha);
  }
  const requestedSha = claim?.commit_sha ?? input.requestedSha ?? null;
  const pipelineId = claim?.pipeline_id != null ? Number(claim.pipeline_id) : null;
  const runId = claim?.run_id != null ? Number(claim.run_id) : null;
  // 指定 run 实测构建 SHA（运行详情 sourceCommit；绝不取全项目最新成功 run）
  let runStatus: string | null = null;
  let buildSha: string | null = null;
  if (runId != null && pipelineId != null) {
    let detail: YunxiaoRegionRunDetail | null = null;
    try { detail = await getRegionPipelineRun(ml.conn, pipelineId, runId); } catch (e) { wrapError(e, 'run_readback', true); }
    runStatus = String(detail!.status ?? '').toUpperCase() || null;
    buildSha = sha40(detail!.sourceCommit) ? detail!.sourceCommit : null;
  }
  // 环境 /version 实测（1685 观测口径；非申请值/当前 HEAD）
  let envSha: string | null = null;
  let envReachable = false;
  try {
    const consistency = await getReleaseConsistency(projectId);
    const slot = consistency.environments[env] ?? null;
    envReachable = !!slot?.reachable;
    envSha = sha40(slot?.commitSha) ? slot!.commitSha : null;
  } catch (e) { wrapError(e, 'env_observation', runId != null); }
  // 包含性（复用 1685 双向比较原语）
  let buildContains: boolean | null = null;
  let envContains: boolean | null = null;
  let envIsAncestor: boolean | null = null;
  try {
    if (buildSha) buildContains = (await getRegionCommitCompare(ml.conn, ml.repoNumericId, buildSha, ml.mainlineSha)).commitCount === 0;
    if (envSha) {
      envContains = (await getRegionCommitCompare(ml.conn, ml.repoNumericId, envSha, ml.mainlineSha)).commitCount === 0;
      if (!envContains && envSha !== ml.mainlineSha) {
        envIsAncestor = (await getRegionCommitCompare(ml.conn, ml.repoNumericId, ml.mainlineSha, envSha)).commitCount === 0;
      } else envIsAncestor = false;
    }
  } catch (e) { wrapError(e, 'inclusion', runId != null); }
  // QA 证据与已有 digest 留存（承接历史或受信输入；不臆造）
  const prev = await queryOne<PawDeliveryRecord>(
    'SELECT * FROM paw_delivery_record WHERE requirement_id=$1 AND task_id=$2 AND env=$3 ORDER BY id DESC LIMIT 1',
    [requirementId, task, env]);
  const qaEvidenceRef = input.qaEvidenceRef?.slice(0, 256) ?? prev?.qa_evidence_ref ?? null;
  const qaVerdict = input.qaVerdict ?? prev?.qa_verdict ?? null;
  let digest: string | null = null;
  if (input.digest != null) {
    if (!digestOk(input.digest)) throw new PawDeliveryError('wrong_source', 'digest 必须为完整 sha256:<64hex>（拒绝不完整制品证明）', 422, 'association');
    digest = input.digest;
  } else if (prev && prev.run_id != null && runId != null && Number(prev.run_id) === runId) {
    digest = prev.image_digest;
  }
  const state = classifyInclusion({ runId, runStatus, buildContains, envContains, envReachable, envSha, envIsAncestorOfMainline: envIsAncestor, qaVerdict });
  const rows = await query<PawDeliveryRecord>(
    'INSERT INTO paw_delivery_record (project_id, requirement_id, task_id, env, mainline_sha, requested_sha, pipeline_id, run_id, build_sha, run_status, env_sha, env_reachable, image_digest, qa_evidence_ref, qa_verdict, build_contains, env_contains, inclusion_state, detail, observed_at) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,NOW()) RETURNING *',
    [projectId, requirementId, task, env, ml.mainlineSha, requestedSha, pipelineId, runId, buildSha, runStatus, envSha, envReachable, digest, qaEvidenceRef, qaVerdict, buildContains, envContains, state,
      JSON.stringify({ mrLocalId: Number(ml.review.mr_local_id), mergeType: ml.mr.mergeType, reviewRef: ml.review.review_ref, claimState: claim?.state ?? null, candidateSha: ml.review.candidate_sha })]);
  const record = rows[0];
  if (!record) throw new PawDeliveryError('upstream_unavailable', '核验快照落库失败（数据库无返回行）', 422, 'association');
  await writeAuditBestEffort({
    userId: input.actor.userId ?? null, username: input.actor.username ?? '', actorKind: input.actor.actorKind ?? 'system',
    action: 'paw_delivery_verified', resourceType: 'paw_delivery_record', resourceId: String(record.id), projectId,
    detail: { task, env, mainlineSha: ml.mainlineSha, requestedSha, runId, buildSha, envSha, state, qaVerdict },
  });
  return { record, mainline: { sha: ml.mainlineSha, mrLocalId: Number(ml.review.mr_local_id), mergeType: ml.mr.mergeType } };
}

/* ---------- 方向 d：触发对账（只读，零触发零盲重发） ---------- */

export type ReconcileClassification =
  | 'not_triggered' | 'rejected' | 'triggered' | 'timeout_unknown' | 'main_advanced' | 'concurrency' | 'permission';

export interface ReconcileResult {
  classification: ReconcileClassification;
  claim: { leaseId: number; pipelineId: number | null; runId: number | null; requestedSha: string | null; state: string | null } | null;
  run: { runId: number; status: string; sourceCommit: string | null; buildContainsMainline: boolean | null } | null;
  recheck: { head: string | null; mainContainsHead: boolean | null; lease: { id: number; holder: string; expiresAt: string } | null; blockers: Array<{ kind: string; detail: string }> } | null;
  note: string;
}

export async function reconcilePawTrigger(
  binding: BindingRow, projectId: number, task: string, env: 'integration' | 'verification',
  opts: { runId?: number; sha?: string },
): Promise<ReconcileResult> {
  const stage: PawStage = 'reconcile';
  const requirementId = Number(binding.requirement_id);
  // 定位原登记（指定 run 归属校验 / 申请 SHA holder 反查 / 历史快照）
  let claim: ClaimJoin | null = null;
  if (opts.runId != null) {
    claim = await claimByRun(opts.runId, binding, task, env);
  } else if (opts.sha) {
    if (!sha40(opts.sha)) throw new PawDeliveryError('wrong_source', '申请 SHA 必须为 40 位小写完整 SHA', 422, stage);
    claim = await claimBySha(binding, task, env, opts.sha);
  } else {
    const prev = await queryOne<PawDeliveryRecord>(
      'SELECT * FROM paw_delivery_record WHERE requirement_id=$1 AND task_id=$2 AND env=$3 ORDER BY id DESC LIMIT 1',
      [requirementId, task, env]);
    if (prev?.run_id != null) claim = await claimByRun(Number(prev.run_id), binding, task, env);
    else if (prev?.requested_sha) claim = await claimBySha(binding, task, env, prev.requested_sha);
  }
  const claimView = claim ? {
    leaseId: Number(claim.lease_id), pipelineId: claim.pipeline_id != null ? Number(claim.pipeline_id) : null,
    runId: claim.run_id != null ? Number(claim.run_id) : null, requestedSha: claim.commit_sha, state: claim.state,
  } : null;

  // 已触发：按原登记 run 对账（禁止盲重发）
  if (claim && claim.state === 'triggered' && claim.run_id != null && claim.pipeline_id != null) {
    const { provider } = await resolvePipeline(projectId, env).catch(e => wrapError(e, stage, true));
    const conn = await requireYunxiao(provider).catch(e => wrapError(e, stage, true));
    let detail: YunxiaoRegionRunDetail | null = null;
    try { detail = await getRegionPipelineRun(conn, Number(claim.pipeline_id), Number(claim.run_id)); }
    catch (e) { wrapError(e, stage, true); }
    let buildContains: boolean | null = null;
    const ml = await resolveMainlineCommit(projectId, requirementId, binding.code, task).catch(() => null);
    if (ml && sha40(detail!.sourceCommit)) {
      try { buildContains = (await getRegionCommitCompare(ml.conn, ml.repoNumericId, detail!.sourceCommit!, ml.mainlineSha)).commitCount === 0; } catch { buildContains = null; }
    }
    await writeAuditBestEffort({
      actorKind: 'system', action: 'paw_trigger_reconciled', resourceType: 'agent_flow_claim',
      resourceId: String(claim.lease_id), projectId,
      detail: { task, env, classification: 'triggered', runId: Number(claim.run_id), runStatus: String(detail!.status ?? ''), buildContainsMainline: buildContains },
    });
    return {
      classification: 'triggered', claim: claimView,
      run: { runId: Number(claim.run_id), status: String(detail!.status ?? ''), sourceCommit: detail!.sourceCommit, buildContainsMainline: buildContains },
      recheck: null, note: '已触发：按原登记与 run 对账，禁止盲重发；结果未知请先回查运行列表',
    };
  }
  // 未知：timeout_unknown 分类，按原登记回查呈现（不盲重发、不推断 run）
  if (claim && claim.state === 'unknown') {
    await writeAuditBestEffort({
      actorKind: 'system', action: 'paw_trigger_reconciled', resourceType: 'agent_flow_claim',
      resourceId: String(claim.lease_id), projectId,
      detail: { task, env, classification: 'timeout_unknown', requestedSha: claim.commit_sha },
    });
    return {
      classification: 'timeout_unknown', claim: claimView, run: null, recheck: null,
      note: '触发结果未知：按原登记对账（list_flow_pipeline_runs 人工核对），禁止盲重发；UNKNOWN 不作权限结论',
    };
  }
  // 确认未触发（无登记 / rejected）：基于最新 main 重核包含与租约（只读，零触发）
  const classification: ReconcileClassification = claim ? 'rejected' : 'not_triggered';
  const blockers: Array<{ kind: string; detail: string }> = [];
  let head: string | null = null;
  let mainContainsHead: boolean | null = null;
  const ml = await resolveMainlineCommit(projectId, requirementId, binding.code, task).catch(() => null);
  try {
    const repos = await resolveBoundRepos(projectId, { syncIfMissing: false });
    if (repos.length === 1) {
      const auth = await gitAuthFor(repos[0]);
      const askpass = ensureAskpassScript(config.codegraphWorkspaceDir);
      head = await lsRemoteHead(cloneUrl(repos[0], auth), 'main', { cwd: config.codegraphWorkspaceDir, auth, askpass, timeoutMs: 15_000 });
      if (ml && head) {
        mainContainsHead = (await getRegionCommitCompare(ml.conn, ml.repoNumericId, head, ml.mainlineSha)).commitCount === 0;
        if (!mainContainsHead) blockers.push({ kind: 'main_advanced', detail: `最新 main ${head.slice(0, 12)}… 不包含本单主线提交 ${ml.mainlineSha.slice(0, 12)}…（主线前移/分叉，重核后再发起）` });
      }
    }
  } catch (e) {
    blockers.push({ kind: 'main_unavailable', detail: sanitizeUpstreamText(e instanceof Error ? e.message : String(e)) });
  }
  // 租约与并发诊断
  let leaseView: { id: number; holder: string; expiresAt: string } | null = null;
  const holder = claim?.commit_sha ? deriveHolder(binding.binding_id, task, env, claim.commit_sha)
    : ml ? deriveHolder(binding.binding_id, task, env, ml.mainlineSha) : null;
  try {
    const active = await listActiveLeases(env as LeaseEnv);
    const own = holder ? active.find(l => l.holder === holder && l.purpose === 'deploy') ?? null : null;
    if (own) leaseView = { id: own.id, holder: own.holder, expiresAt: own.expiresAt };
    else if (holder) blockers.push({ kind: 'lease_required', detail: '无本任务有效 deploy 租约（先 acquire；确认未触发后重核租约）' });
    const others = active.filter(l => l.holder !== holder);
    if (others.length) blockers.push({ kind: 'concurrency', detail: `环境被占用：${others.map(l => l.holder).join('、')}（等待或协调，禁止降级触发）` });
  } catch (e) {
    blockers.push({ kind: 'lease_unavailable', detail: sanitizeUpstreamText(e instanceof Error ? e.message : String(e)) });
  }
  if (claim?.pipeline_id != null) {
    try {
      const { provider } = await resolvePipeline(projectId, env);
      const conn = await requireYunxiao(provider);
      const runs = await listRegionPipelineRuns(conn, Number(claim.pipeline_id));
      if (runs.some((r: YunxiaoRegionRun) => !isTerminalRunStatus(r.status))) {
        blockers.push({ kind: 'concurrency', detail: '流水线存在在途运行（pipeline_busy 等待态）' });
      }
    } catch { /* 列表不可得：保守呈现，不结论 */ }
  }
  await writeAuditBestEffort({
    actorKind: 'system', action: 'paw_trigger_reconciled', resourceType: 'agent_flow_claim',
    resourceId: claim ? String(claim.lease_id) : task, projectId,
    detail: { task, env, classification, requestedSha: claim?.commit_sha ?? opts.sha ?? null, head, mainContainsHead, blockers: blockers.map(b => b.kind) },
  });
  return {
    classification, claim: claimView, run: null,
    recheck: { head, mainContainsHead, lease: leaseView, blockers },
    note: '确认未触发：已基于最新 main 重核包含与租约（只读）；重新发起仍走 1768 统一入口（HEAD 检查保留）',
  };
}

/* ---------- 只读状态与历史（FE 供数 + 版本回读） ---------- */

export async function getPawDeliveryStatus(projectId: number): Promise<{
  modelVersion: string; config: PawDeliveryConfig; reviews: PawReviewRow[]; records: PawDeliveryRecord[];
}> {
  const config = await getPawDeliveryConfig(projectId);
  const reviews = await query<PawReviewRow>('SELECT * FROM paw_release_review WHERE project_id=$1 ORDER BY id DESC LIMIT 20', [projectId]);
  const records = await query<PawDeliveryRecord>('SELECT * FROM paw_delivery_record WHERE project_id=$1 ORDER BY id DESC LIMIT 50', [projectId]);
  return { modelVersion: PAW_DELIVERY_MODEL_VERSION, config, reviews, records };
}

export async function listPawDeliveryRecords(projectId: number, task: string, env?: string): Promise<PawDeliveryRecord[]> {
  if (env) {
    return await query<PawDeliveryRecord>(
      'SELECT * FROM paw_delivery_record WHERE project_id=$1 AND task_id=$2 AND env=$3 ORDER BY id DESC LIMIT 50', [projectId, task, env]);
  }
  return await query<PawDeliveryRecord>(
    'SELECT * FROM paw_delivery_record WHERE project_id=$1 AND task_id=$2 ORDER BY id DESC LIMIT 50', [projectId, task]);
}

/** QA 证据登记（追加快照：沿用最近记录的关联字段，补 QA 证据与判定）。 */
export async function registerQaEvidence(input: {
  binding: BindingRow; projectId: number; task: string; env: 'integration' | 'verification';
  qaEvidenceRef: string; qaVerdict: 'pass' | 'fail' | 'blocked' | 'unknown';
  actor: { userId?: number | null; username?: string; actorKind?: 'user' | 'system' };
}): Promise<{ record: PawDeliveryRecord }> {
  if (!input.qaEvidenceRef.trim()) throw new PawDeliveryError('wrong_source', 'QA 证据引用不能为空', 422, 'association');
  const r = await verifyPawDelivery({
    binding: input.binding, projectId: input.projectId, task: input.task, env: input.env,
    qaEvidenceRef: input.qaEvidenceRef, qaVerdict: input.qaVerdict, actor: input.actor,
  });
  return { record: r.record };
}

export type { DeploymentCaller };