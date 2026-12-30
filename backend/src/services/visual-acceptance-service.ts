import { createHash } from 'node:crypto';
import { query, queryOne, exec, withTx, type TxQuery } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { findRequirement, addRequirementEvent, ACTIVE_QUEUE_STATUSES } from './requirement-service';
import { resolveProjectRole } from './project-service';
import { listActiveLeases } from './deploy-lease-service';
import { resolveBoundTaskContext } from './agent-team-service';
import { sendRoomMessage } from '../adapters/matrix-room';
import {
  listTaskFiles, readTaskFile, readTaskFileBytes, writeTaskFile, getTeamTask, listTaskResults,
  type TaskFileItem,
} from '../adapters/agentteams-task';
import { sniffImageMime } from './task-comparison';
import type { UserDto } from './user-service';
import {
  VISUAL_REMOTE_DIR, VISUAL_BATCH_DIR, VISUAL_REQUEST_DIR, VISUAL_SCENES_FILE,
  MAX_VISUAL_SCENES, MAX_SHOT_BYTES, MAX_CAPTURE_JSON_BYTES, VISUAL_ANOMALY_LABEL,
  CAPTURE_VALIDATOR_VERSION, visualRouteCategory, VISUAL_ROUTE_CATEGORY_LABEL,
  parseCaptureReport, checkCaptureReport, captureFingerprintUnchanged, captureErrorSignature,
  buildScenesFileContract, buildValidateReportContract, VISUAL_INGEST_ONLY_CHECKS,
  pngDimensions, expectedPixels, toUtcIso,
  type VisualPlanItem, type VisualSceneInput, type CaptureReport, type CaptureSceneReport, type VisualAnomaly,
  type CaptureFieldError,
} from './visual-capture-receipt';

/**
 * 视觉验收服务（REQ-2026-1515 / DTC-04）。
 * 唯一契约：docs/design/2026-12-14-req-2026-1515-visual-acceptance.md（已合入 main）。
 * 职责：场景保存即快照（plan 不可变，D4）/ 批次登记（派发 b1 + 重采 b<N>，绝不创建开发任务，D5）/
 * 采集证据确定性校验入库（sha256 复算 + PNG IHDR 尺寸核验 + 基准 SHA 碰撞防伪，§6.3）/
 * 人工判定（developer+ 签署、浏览者 403 由路由门禁、重采新批次重置、必验全过才汇总，§10）/
 * 30s 队列 poller 内有界 sweep（§6.6，无新定时器）。
 * 硬边界：不写 requirement.status、不推进队列、不调 dispatch/send-team/acceptTeamTaskResult；
 * 字节/凭证绝不入日志与响应（BYTEA 仅经同源二进制端点按需输出）。
 */

/* ---------------- 行类型与 DTO ---------------- */

interface PlanRow {
  id: number; requirement_id: number; project_id: number; version: number;
  asset_manifest_id: number | null; items: VisualPlanItem[]; scene_count: number;
  created_by: string; created_at: Date;
}
interface BatchRow {
  id: number; requirement_id: number; project_id: number; plan_id: number;
  execution_id: number | null; task_id: string | null; batch_no: number; status: string;
  trigger_kind: string; expected_commit_sha: string | null; observed_commit_sha: string | null;
  env_host: string; lease_holder: string | null; requested_by: string; note: string;
  anomaly: string | null; captured_at: Date | null; ingested_at: Date | null;
  source: string; source_meta: Record<string, unknown>; created_at: Date; updated_at: Date;
}
interface ShotRow {
  id: number; batch_id: number; scene_key: string; status: string; anomaly: string | null;
  file_ref: string | null; sha256: string | null; mime: string | null; size_bytes: number | null;
  width: number | null; height: number | null; content: Buffer | null;
  route: string; theme: string; page_state: string; viewport_width: number; viewport_height: number;
  scale: string; ready_evidence: string | null; masked_regions: unknown[];
  captured_at: Date | null; reason: string | null; created_at: Date;
}
interface JudgmentRow {
  id: number; batch_id: number; scene_key: string; verdict: string; reason: string | null;
  actor_id: number; actor_name: string; judged_at: Date; updated_at: Date;
}

/** 场景语义校验错误 → 路由层 400 结构化（仿 AssetInvalidError 先例，设计 §8.2） */
export class VisualSceneInvalidError extends Error {
  readonly code = 'VISUAL_SCENE_INVALID';
  constructor(detail: string, public readonly reason: string, public readonly sceneKey: string | null) {
    super(detail);
    this.name = 'VisualSceneInvalidError';
  }
}

/** 404 语义错误（Fastify 4xx statusCode 透传通道，先例 design-asset-service notFound）：不泄露跨需求存在性 */
function notFound(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 404 });
}

const iso = (d: Date | null | undefined): string | null => (d ? new Date(d).toISOString() : null);

/* ---------------- 场景快照（保存即快照，D4） ---------------- */

/** 当前 plan = 最大 version 行；空清单墓碑（scene_count=0）视为无视觉验收（设计 D4/§8.5） */
export async function getCurrentVisualPlan(requirementId: number): Promise<PlanRow | null> {
  const row = await queryOne<PlanRow>(
    'SELECT * FROM visual_acceptance_plan WHERE requirement_id = $1 ORDER BY version DESC LIMIT 1', [requirementId]);
  if (!row || Number(row.scene_count) === 0) return null;
  return row;
}

const BITMAP_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** 冻结场景快照（创建/编辑保存同事务调用，仿 bindSetAndPinFirstManifest 挂钩先例）。
 *  scenes 空数组 = 清除视觉验收 → scene_count=0 墓碑版本（不可变语义保持，历史批次不受影响）。
 *  基准校验：资产属于该需求 bound 集、purpose=design/prototype、位图、版本行存在；sha256 服务端抄录不信任客户端。 */
export async function freezeVisualPlan(tx: TxQuery, opts: {
  requirementId: number; projectId: number; scenes: VisualSceneInput[]; username: string;
}): Promise<PlanRow> {
  const { requirementId, projectId, scenes, username } = opts;
  if (scenes.length > MAX_VISUAL_SCENES) {
    throw new VisualSceneInvalidError(`验收场景最多 ${MAX_VISUAL_SCENES} 个`, 'SCENE_LIMIT_COUNT', null);
  }
  const keys = new Set<string>();
  for (const s of scenes) {
    if (keys.has(s.sceneKey)) {
      throw new VisualSceneInvalidError(`场景键重复：${s.sceneKey}`, 'SCENE_KEY_DUPLICATE', s.sceneKey);
    }
    keys.add(s.sceneKey);
  }
  const versionRow = await tx.queryOne<{ v: number }>(
    'SELECT COALESCE(MAX(version), 0) + 1 AS v FROM visual_acceptance_plan WHERE requirement_id = $1', [requirementId]);
  const version = Number(versionRow?.v ?? 1);

  if (scenes.length === 0) {
    const tomb = await tx.queryOne<PlanRow>(
      'INSERT INTO visual_acceptance_plan (requirement_id, project_id, version, asset_manifest_id, items, scene_count, created_by) ' +
      'VALUES ($1,$2,$3,NULL,$4::jsonb,0,$5) RETURNING *',
      [requirementId, projectId, version, JSON.stringify([]), username]);
    return tomb!;
  }

  // 基准归属校验：任一场景带基准 ⇒ 需求必须已绑定资料集（bound）
  const hasBaseline = scenes.some(s => s.baseline !== null);
  let setId: number | null = null;
  if (hasBaseline) {
    const set = await tx.queryOne<{ id: number }>(
      'SELECT id FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
    if (!set) {
      throw new VisualSceneInvalidError('设置基准图需要先绑定设计资料集（请在创建/编辑需求时上传设计资料）', 'BASELINE_SET_MISSING', null);
    }
    setId = Number(set.id);
  }
  const items: VisualPlanItem[] = [];
  for (const s of scenes) {
    let baseline: VisualPlanItem['baseline'] = null;
    if (s.baseline) {
      const asset = await tx.queryOne<{ id: number; name: string; purpose: string; deleted: boolean }>(
        'SELECT id, name, purpose, deleted FROM design_asset WHERE id = $1 AND set_id = $2', [s.baseline.assetId, setId]);
      if (!asset || asset.deleted) {
        throw new VisualSceneInvalidError(`基准资产不存在或已删除（场景 ${s.name}）`, 'BASELINE_ASSET_MISSING', s.sceneKey);
      }
      if (asset.purpose !== 'design' && asset.purpose !== 'prototype') {
        throw new VisualSceneInvalidError(`基准图必须是设计稿/原型位图（场景 ${s.name}：「${asset.name}」用途为 ${asset.purpose}）`, 'BASELINE_NOT_BITMAP', s.sceneKey);
      }
      const ver = await tx.queryOne<{ file_name: string; mime_type: string; sha256: string }>(
        'SELECT file_name, mime_type, sha256 FROM design_asset_version WHERE asset_id = $1 AND version = $2',
        [s.baseline.assetId, s.baseline.assetVersion]);
      if (!ver) {
        throw new VisualSceneInvalidError(`基准图版本不存在（场景 ${s.name}：v${s.baseline.assetVersion}）`, 'BASELINE_VERSION_MISSING', s.sceneKey);
      }
      if (!BITMAP_MIMES.has(ver.mime_type)) {
        throw new VisualSceneInvalidError(`基准图必须是位图 png/jpeg/webp（场景 ${s.name}：${ver.mime_type}）`, 'BASELINE_NOT_BITMAP', s.sceneKey);
      }
      baseline = {
        assetId: s.baseline.assetId, assetVersion: s.baseline.assetVersion,
        assetName: ver.file_name, sha256: ver.sha256, // 服务端抄录（不信任客户端自报）
      };
    }
    items.push({
      sceneKey: s.sceneKey, name: s.name, baseline,
      route: s.route, theme: s.theme, pageState: s.pageState,
      viewport: s.viewport, scale: s.scale, ready: s.ready, required: s.required,
    });
  }
  const manifest = await tx.queryOne<{ id: number }>(
    'SELECT id FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1', [requirementId]);
  const row = await tx.queryOne<PlanRow>(
    'INSERT INTO visual_acceptance_plan (requirement_id, project_id, version, asset_manifest_id, items, scene_count, created_by) ' +
    'VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7) RETURNING *',
    [requirementId, projectId, version, manifest ? Number(manifest.id) : null,
      JSON.stringify(items), items.length, username]);
  return row!;
}

/* ---------------- 汇总推导（D5：纯推导不落库，结论独立于任务状态） ---------------- */

export interface VisualSummary {
  status: 'pending' | 'passed' | 'changes_requested';
  latestBatchNo: number | null;
  requiredTotal: number;
  requiredPassed: number;
}

/** 必验全过才汇总通过（设计 §10.2）：目标场景 = 必验场景；全为选验时退化为全部场景。
 *  passed 要求目标非空且逐一 pass（pass 前置已在签署时硬校验：干净采集 + 有基准）。 */
function computeSummary(plan: PlanRow | null, latestBatch: BatchRow | null, judgments: JudgmentRow[]): VisualSummary {
  const requiredTotal = plan ? plan.items.filter(i => i.required).length : 0;
  if (!plan || !latestBatch) {
    return { status: 'pending', latestBatchNo: latestBatch ? Number(latestBatch.batch_no) : null, requiredTotal, requiredPassed: 0 };
  }
  const targets = requiredTotal > 0 ? plan.items.filter(i => i.required) : plan.items;
  const byScene = new Map(judgments.map(j => [j.scene_key, j]));
  const requiredPassed = targets.filter(i => byScene.get(i.sceneKey)?.verdict === 'pass').length;
  const anyNeedsChange = judgments.some(j => j.verdict === 'needs_change');
  const status: VisualSummary['status'] =
    targets.length > 0 && requiredPassed === targets.length ? 'passed'
      : anyNeedsChange ? 'changes_requested' : 'pending';
  return { status, latestBatchNo: Number(latestBatch.batch_no), requiredTotal, requiredPassed };
}

/** 详情 DTO additive 轻量字段（设计 §8.5/§9.1：null = 不渲染面板，无场景需求零变化） */
export async function getVisualSummaryLite(requirementId: number): Promise<{
  planVersion: number; sceneCount: number; latestBatchNo: number | null; summaryStatus: VisualSummary['status'];
} | null> {
  const plan = await getCurrentVisualPlan(requirementId);
  if (!plan) return null;
  const latest = await queryOne<BatchRow>(
    'SELECT * FROM visual_acceptance_batch WHERE requirement_id = $1 ORDER BY batch_no DESC LIMIT 1', [requirementId]);
  const judgments = latest
    ? await query<JudgmentRow>('SELECT * FROM visual_acceptance_judgment WHERE batch_id = $1', [Number(latest.id)])
    : [];
  const summary = computeSummary(plan, latest ?? null, judgments);
  return {
    planVersion: Number(plan.version), sceneCount: Number(plan.scene_count),
    latestBatchNo: summary.latestBatchNo, summaryStatus: summary.status,
  };
}

/* ---------------- 查询 DTO（设计 §8.5） ---------------- */

/** 截图元数据（DTO 绝不携带字节：hasContent 仅存在性布尔） */
type ShotMeta = Omit<ShotRow, 'content'> & { hasContent: boolean };

const SHOT_META_COLS =
  'id, batch_id, scene_key, status, anomaly, file_ref, sha256, mime, size_bytes, width, height, ' +
  'route, theme, page_state, viewport_width, viewport_height, scale, ready_evidence, masked_regions, ' +
  'captured_at, reason, created_at, (content IS NOT NULL) AS "hasContent"';

function shotDto(requirementCode: string, batchId: number, s: ShotMeta) {
  const routeCategory = visualRouteCategory(s.route);
  return {
    sceneKey: s.scene_key, status: s.status, anomaly: s.anomaly,
    anomalyLabel: s.anomaly ? (VISUAL_ANOMALY_LABEL[s.anomaly as VisualAnomaly] ?? s.anomaly) : null,
    sha256: s.sha256, mime: s.mime, sizeBytes: s.size_bytes != null ? Number(s.size_bytes) : null,
    width: s.width != null ? Number(s.width) : null, height: s.height != null ? Number(s.height) : null,
    route: s.route, theme: s.theme, pageState: s.page_state,
    routeCategory, routeCategoryLabel: VISUAL_ROUTE_CATEGORY_LABEL[routeCategory],
    viewportWidth: Number(s.viewport_width), viewportHeight: Number(s.viewport_height), scale: Number(s.scale),
    readyEvidence: s.ready_evidence, maskedRegions: s.masked_regions ?? [],
    capturedAt: iso(s.captured_at), reason: s.reason,
    contentPath: s.status === 'captured' && s.hasContent
      ? `/api/requirements/${encodeURIComponent(requirementCode)}/visual-acceptance/batches/${batchId}/shots/${encodeURIComponent(s.scene_key)}/content`
      : null,
  };
}

/** plan item DTO additive：路由类别 + 中文标注（REQ-2026-1526 §4.7，由 route 纯推导） */
export function planItemDto(it: VisualPlanItem) {
  const routeCategory = visualRouteCategory(it.route);
  return { ...it, routeCategory, routeCategoryLabel: VISUAL_ROUTE_CATEGORY_LABEL[routeCategory] };
}

/** 证据四阶段（REQ-2026-1526 §4.4b，纯推导不落库；前端逐字镜像）：
 *  awaiting=等待采集 / returned_invalid=已回传·校验未通过 / ingested=已入库 / pending_review=人工评审待验收 */
export type VisualEvidenceStage = 'awaiting' | 'returned_invalid' | 'ingested' | 'pending_review';
function evidenceStageOf(status: string, lastError: string | null, isLatest: boolean, summaryStatus: VisualSummary['status']): VisualEvidenceStage {
  if (status === 'awaiting_capture') return lastError ? 'returned_invalid' : 'awaiting';
  return isLatest && summaryStatus === 'pending' ? 'pending_review' : 'ingested';
}

function judgmentDto(j: JudgmentRow) {
  return {
    sceneKey: j.scene_key, verdict: j.verdict, reason: j.reason,
    actorId: Number(j.actor_id), actorName: j.actor_name,
    judgedAt: iso(j.judged_at), updatedAt: iso(j.updated_at),
  };
}

function batchDto(requirementCode: string, b: BatchRow, shots: ShotMeta[], judgments: JudgmentRow[], ctx: {
  projectName: string; isLatest: boolean; summaryStatus: VisualSummary['status'];
}) {
  // REQ-2026-1526 §4.4/§6.5：sweep 失败信息暴露（additive 可空，旧前端零变化）
  const rawError = b.source_meta?.lastError;
  const lastError = typeof rawError === 'string' && rawError.length > 0 ? rawError : null;
  const rawFields = b.source_meta?.errorFields;
  const errorFields = Array.isArray(rawFields) ? (rawFields as CaptureFieldError[]) : null;
  return {
    id: Number(b.id), batchNo: Number(b.batch_no), status: b.status, triggerKind: b.trigger_kind,
    planId: Number(b.plan_id), taskId: b.task_id, executionId: b.execution_id != null ? Number(b.execution_id) : null,
    expectedCommitSha: b.expected_commit_sha, observedCommitSha: b.observed_commit_sha,
    envHost: b.env_host, leaseHolder: b.lease_holder, requestedBy: b.requested_by, note: b.note,
    anomaly: b.anomaly, anomalyLabel: b.anomaly ? (VISUAL_ANOMALY_LABEL[b.anomaly as VisualAnomaly] ?? b.anomaly) : null,
    capturedAt: iso(b.captured_at), ingestedAt: iso(b.ingested_at),
    source: b.source, envDrift: (b.source_meta?.envDrift as unknown) ?? null,
    lastError, errorFields,
    evidenceStage: evidenceStageOf(b.status, lastError, ctx.isLatest, ctx.summaryStatus),
    projectName: ctx.projectName,
    createdAt: iso(b.created_at),
    shots: shots.map(s => shotDto(requirementCode, Number(b.id), s)),
    judgments: judgments.map(judgmentDto),
  };
}

/** 租约占用前置提示（只读内部查询，不阻断请求登记，设计 §8.3 第 4 步）。
 *  DEF-1515-03：租约权威 = 集成环境 BFF（部署协调手册 §2），验证环境本地库无权威租约记录；
 *  不引入跨环境查询新依赖——非租约权威环境（DEPLOY_ENV=verification）返回固定提示文案，
 *  占用硬保护仍以 QA 采集时向集成 BFF acquire 的 422 为准（语义不变，设计 §11.4 勘误 6）。 */
async function leaseWarningText(): Promise<string | null> {
  if (process.env.DEPLOY_ENV?.trim() === 'verification') {
    return '租约权威在集成环境，占用以采集时校验为准（QA 向集成环境 acquire 返回 422 即占用）';
  }
  const leases = await listActiveLeases('verification').catch(() => []);
  const deploy = leases.find(l => l.purpose === 'deploy');
  if (!deploy) return null;
  return `验证环境正在部署（持有者 ${deploy.holder}，租约至 ${deploy.expiresAt}），采集将等待部署完成`;
}

/** GET visual-acceptance 完整 DTO（viewer 级由路由门禁；无 plan/墓碑 → null） */
export async function getVisualAcceptance(requirementId: number, projectId: number, user: UserDto) {
  const plan = await getCurrentVisualPlan(requirementId);
  if (!plan) return null;
  const req = await findRequirement(String(requirementId));
  const code = req?.code ?? String(requirementId);
  const batches = await query<BatchRow>(
    'SELECT * FROM visual_acceptance_batch WHERE requirement_id = $1 ORDER BY batch_no DESC', [requirementId]);
  // 汇总先行（evidenceStage 推导依赖 isLatest × summaryStatus，REQ-2026-1526 §4.4b）
  const latest = batches[0] ?? null;
  const latestJudgments = latest
    ? await query<JudgmentRow>('SELECT * FROM visual_acceptance_judgment WHERE batch_id = $1', [Number(latest.id)])
    : [];
  const summary = computeSummary(plan, latest, latestJudgments);
  const projectName = req?.project_name ?? '';
  const out = [];
  for (const b of batches) {
    // 元数据投影（不含 BYTEA 字节）：DTO 绝不携带字节，截图经同源二进制端点按需拉取
    const shots = await query<ShotMeta>(
      `SELECT ${SHOT_META_COLS} FROM visual_acceptance_shot WHERE batch_id = $1 ORDER BY scene_key`,
      [Number(b.id)]);
    const judgments = await query<JudgmentRow>(
      'SELECT * FROM visual_acceptance_judgment WHERE batch_id = $1 ORDER BY scene_key', [Number(b.id)]);
    out.push(batchDto(code, b, shots, judgments, {
      projectName,
      isLatest: latest != null && Number(b.id) === Number(latest.id),
      summaryStatus: summary.status,
    }));
  }
  const role = user.role === 'admin' ? 'manager' : await resolveProjectRole(user.id, projectId);
  const canWrite = role === 'manager' || role === 'developer';
  return {
    plan: {
      id: Number(plan.id), version: Number(plan.version), items: plan.items.map(planItemDto),
      assetManifestId: plan.asset_manifest_id != null ? Number(plan.asset_manifest_id) : null,
      createdBy: plan.created_by, createdAt: iso(plan.created_at),
    },
    batches: out,
    summary,
    canJudge: canWrite,
    canRequestCapture: canWrite,
    leaseWarning: await leaseWarningText(),
    // REQ-2026-1526 §4.9：验证入口（含部署前缀）供前端最终路径预览；未配置 null（前端降级提示）
    verifyBaseUrl: process.env.VISUAL_VERIFY_BASE_URL?.trim() || null,
  };
}

/* ---------------- 批次登记（派发 b1 / 重采 b<N>；绝不创建开发任务，D5/§10.4） ---------------- */

async function insertBatch(input: {
  requirementId: number; projectId: number; planId: number; taskId: string | null;
  executionId: number | null; batchNo: number; triggerKind: 'dispatch' | 'recapture';
  expectedCommitSha: string | null; requestedBy: string; note: string;
}): Promise<BatchRow> {
  try {
    const row = await queryOne<BatchRow>(
      'INSERT INTO visual_acceptance_batch (requirement_id, project_id, plan_id, execution_id, task_id, batch_no, ' +
      'status, trigger_kind, expected_commit_sha, requested_by, note) ' +
      "VALUES ($1,$2,$3,$4,$5,$6,'awaiting_capture',$7,$8,$9,$10) RETURNING *",
      [input.requirementId, input.projectId, input.planId, input.executionId, input.taskId,
        input.batchNo, input.triggerKind, input.expectedCommitSha, input.requestedBy, input.note]);
    return row!;
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      throw new AdapterError('批次登记冲突（并发重采），请重试');
    }
    throw e;
  }
}

/** 派发注入（设计 §6.5）：有场景需求创建批次 b1 + 上传场景快照任务文件 + 时间线事件。
 *  调用方 best-effort（失败不阻断派发主流程，批次可由重采请求补建）；同键重放幂等（ON CONFLICT 认领既有行）。 */
export async function setupVisualDispatch(opts: {
  requirementId: number; projectId: number; requirementCode: string; taskId: string;
  baseUrl: string; accessToken: string;
}): Promise<{ batchNo: number } | null> {
  const plan = await getCurrentVisualPlan(opts.requirementId);
  if (!plan) return null;
  const execution = await queryOne<{ id: number }>(
    "SELECT id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
    [opts.requirementId, opts.taskId]);
  let batch: BatchRow;
  const existing = await queryOne<BatchRow>(
    'SELECT * FROM visual_acceptance_batch WHERE requirement_id = $1 AND batch_no = 1', [opts.requirementId]);
  if (existing) {
    batch = existing;
  } else {
    batch = await insertBatch({
      requirementId: opts.requirementId, projectId: opts.projectId, planId: Number(plan.id),
      taskId: opts.taskId, executionId: execution ? Number(execution.id) : null,
      batchNo: 1, triggerKind: 'dispatch', expectedCommitSha: null, requestedBy: '团队派发', note: '',
    });
  }
  // 场景快照任务文件（QA 读取场景定义；同 path 重传 = 覆盖幂等，attachments/ ACL 先例）
  // REQ-2026-1526 §4.8：payload 增机读契约 contract（逐字段形态 + 校验端点用法，从源头避免 b1 式形态错误）
  const payload = JSON.stringify({
    marker: 'heideng-visual-scenes', requirementCode: opts.requirementCode,
    taskId: opts.taskId, batchNo: Number(batch.batch_no), planVersion: Number(plan.version), items: plan.items,
    contract: buildScenesFileContract(),
  }, null, 2);
  await writeTaskFile({
    baseUrl: opts.baseUrl, accessToken: opts.accessToken, taskId: opts.taskId,
    remotePath: VISUAL_REMOTE_DIR + VISUAL_SCENES_FILE, fileName: VISUAL_SCENES_FILE,
    bytes: Buffer.from(payload, 'utf8'), contentType: 'application/json',
  });
  await addRequirementEvent(opts.requirementId, 'visual_capture_requested', null,
    `视觉验收批次 b${batch.batch_no} 已随派发创建（${plan.scene_count} 个场景，等待 QA 采集）`,
    { taskId: opts.taskId, batchNo: Number(batch.batch_no), planVersion: Number(plan.version), trigger: 'dispatch' });
  return { batchNo: Number(batch.batch_no) };
}

/** 重采/请求采集（设计 §8.3）：developer 门禁由路由完成；只创建批次行 + 请求件 + 房消息 + 时间线事件，
 *  不调用 dispatch/send-team/enqueue/createTeamTask/acceptTeamTaskResult——重试永不创建开发任务。
 *  REQ-2026-1526 §4.6：可选 taskId 指定返修团队任务（getTeamTask 校验属于项目绑定团队），
 *  批次证据目录落该任务文件空间；缺省沿用既有逻辑逐字不变。 */
export async function requestVisualCapture(requirementId: number, projectId: number, user: UserDto, input: {
  expectedCommitSha?: string; note?: string; taskId?: string;
}): Promise<{ batch: ReturnType<typeof batchDto>; leaseWarning: string | null }> {
  const plan = await getCurrentVisualPlan(requirementId);
  if (!plan) throw new AdapterError('该需求未配置验收场景，请先在需求编辑中设置验收场景');
  const req = await findRequirement(String(requirementId));
  if (!req) throw notFound(`需求 ${requirementId} 不存在`);
  let taskId: string | null;
  if (input.taskId) {
    // 指定返修任务：须属于需求归属团队。Task Service 的 task.teamId 为团队名（如 hd-dev-team），
    // 团队上下文 teamId 为 AgentCore 注册 ID（tm-…）——两命名空间并存（b2 登记实测阻塞发现），
    // 归属判定 = task.teamId 等于 teamId 或 teamName 任一（TL 紧急小修 REQ-2026-1526，≤20 行）；
    // REQ-2026-1545（设计 §2.6）→ REQ-2026-1558（设计 §3.2 C12）：按任务绑定解析原实例/原 workspace
    const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId: input.taskId });
    const team = bound.team;
    const baseUrl = bound.taskApiBase;
    let taskRaw: Record<string, unknown>;
    try {
      const { task } = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId: input.taskId });
      taskRaw = ((task.task && typeof task.task === 'object') ? task.task : task) as Record<string, unknown>;
    } catch (e) {
      throw new AdapterError(`指定任务不存在或不可达：${(e as Error).message.slice(0, 200)}`);
    }
    const taskTeamId = String(taskRaw.teamId ?? '');
    if (taskTeamId !== String(team.teamId) && taskTeamId !== String(team.teamName)) {
      throw new AdapterError('指定任务不属于本项目团队，不能用于视觉验收采集');
    }
    taskId = input.taskId;
  } else {
    // 团队任务通道：当前活跃 teamTaskId 优先，回落最近 team 执行历史（任务结束后重采仍可达，设计 §6.6）
    taskId = req.team_task_id ?? null;
    if (!taskId) {
      const execRow = await queryOne<{ task_id: string }>(
        "SELECT task_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
        [requirementId]);
      taskId = execRow?.task_id ?? null;
    }
    if (!taskId) throw new AdapterError('视觉验收采集需要团队任务通道；单兵通道首期不支持（请先下发团队执行）');
  }
  const execution = await queryOne<{ id: number }>(
    "SELECT id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
    [requirementId]);
  const maxRow = await queryOne<{ v: number }>(
    'SELECT COALESCE(MAX(batch_no), 0) + 1 AS v FROM visual_acceptance_batch WHERE requirement_id = $1', [requirementId]);
  const batch = await insertBatch({
    requirementId, projectId, planId: Number(plan.id), taskId,
    executionId: execution ? Number(execution.id) : null,
    batchNo: Number(maxRow?.v ?? 1), triggerKind: 'recapture',
    expectedCommitSha: input.expectedCommitSha ?? null, requestedBy: user.username, note: input.note ?? '',
  });
  const warning = await leaseWarningText();
  // best-effort 通知：请求件 + 任务房房消息（@QA，找不到 QA 成员则 @TL）；失败不阻断 201（设计 §8.3 第 3 步）；
  // REQ-2026-1545（设计 §2.6）→ REQ-2026-1558（C12）：通知打到任务绑定原环境的任务房
  let notified = false;
  try {
    const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
    const team = bound.team;
    const baseUrl = bound.taskApiBase;
    const homeserver = bound.homeserver;
    const requestPayload = JSON.stringify({
      marker: 'heideng-visual-request', requirementCode: req.code, taskId,
      batchNo: Number(batch.batch_no), planVersion: Number(plan.version),
      expectedCommitSha: input.expectedCommitSha ?? null, note: input.note ?? '',
      requestedBy: user.username, requestedAt: new Date().toISOString(), items: plan.items,
    }, null, 2);
    await writeTaskFile({
      baseUrl, accessToken: team.accessToken, taskId,
      remotePath: `${VISUAL_REQUEST_DIR}b${batch.batch_no}.json`, fileName: `b${batch.batch_no}.json`,
      bytes: Buffer.from(requestPayload, 'utf8'), contentType: 'application/json',
    });
    const { task } = await getTeamTask({ baseUrl, accessToken: team.accessToken, taskId });
    const roomId = typeof task.roomId === 'string' && task.roomId ? task.roomId : '';
    if (roomId) {
      const agents = team.members.agents ?? [];
      const qa = agents.find(a => /qa/i.test(a.name)) ?? agents.find(a => a.teamRole === 'LEADER');
      const mentionId = qa ? `@${qa.agentId.replace(/^@/, '')}:${team.matrixDomain}` : '';
      const mentionName = qa?.name ?? 'TL';
      await sendRoomMessage({
        homeserver, accessToken: team.accessToken, roomId,
        body: `@${mentionName} 【视觉验收·需求 ${req.code}】已登记采集批次 b${batch.batch_no}` +
          `（${plan.scene_count} 个场景${input.expectedCommitSha ? `，期望提交 ${input.expectedCommitSha.slice(0, 12)}…` : ''}）。` +
          `请按任务正文采集契约在验证环境租约保护下采集并回传 attachments/visual-acceptance/batches/b${batch.batch_no}/。` +
          (warning ? `注意：${warning}。` : ''),
        mentionUserIds: mentionId ? [mentionId] : [],
      });
      notified = true;
    }
  } catch {
    notified = false; // 通知失败不阻断登记；QA 可经任务文件请求件/任务正文契约获知
  }
  await addRequirementEvent(requirementId, 'visual_capture_requested', null,
    `用户 ${user.username} 登记了视觉验收采集批次 b${batch.batch_no}（${plan.scene_count} 个场景，等待 QA 采集）`,
    { taskId, batchNo: Number(batch.batch_no), planVersion: Number(plan.version), trigger: 'recapture', notified,
      expectedCommitSha: input.expectedCommitSha ?? null });
  // 新登记批次恒为最新批次；尚无判定 → 汇总按空判定推导（awaiting_capture 阶段推导不受影响）
  return {
    batch: batchDto(req.code, batch, [], [], {
      projectName: req.project_name ?? '',
      isLatest: true,
      summaryStatus: computeSummary(plan, batch, []).status,
    }),
    leaseWarning: warning,
  };
}

/* ---------------- 上传前校验（REQ-2026-1526 §4.3/§6.1：viewer 只读，零 DB 写、零上游字节读取） ---------------- */

/** validate-report：与入库共用 checkCaptureReport 纯函数（结构+归属+对齐+就绪+时间窗）。
 *  batchNo 给定 → 该批次上下文（跨需求 404）；缺省 → 最新 awaiting_capture 批次（无则跳过归属/时间窗）。
 *  valid=false 仍是成功响应（校验结论非请求错误）；errors 即修复入口；字节级项入库时独占复算。 */
export async function validateVisualReport(requirementId: number, input: {
  capture: Record<string, unknown>; batchNo?: number;
}): Promise<{
  valid: boolean; errors: CaptureFieldError[];
  contract: ReturnType<typeof buildValidateReportContract>; ingestOnlyChecks: string[];
}> {
  const plan = await getCurrentVisualPlan(requirementId);
  if (!plan) throw new AdapterError('该需求未配置验收场景，无法校验采集报告');
  if (Buffer.byteLength(JSON.stringify(input.capture), 'utf8') > MAX_CAPTURE_JSON_BYTES) {
    throw new AdapterError('capture.json 超过 64KiB 上限');
  }
  const req = await findRequirement(String(requirementId));
  const code = req?.code ?? String(requirementId);
  let taskId: string | null = null;
  let batchNo: number | null = null;
  let batchCreatedAt: string | null = null;
  if (input.batchNo !== undefined) {
    const b = await queryOne<BatchRow>(
      'SELECT * FROM visual_acceptance_batch WHERE requirement_id = $1 AND batch_no = $2',
      [requirementId, input.batchNo]);
    if (!b) throw notFound(`批次 b${input.batchNo} 不存在`);
    taskId = b.task_id;
    batchNo = Number(b.batch_no);
    batchCreatedAt = new Date(b.created_at).toISOString();
  } else {
    const b = await queryOne<BatchRow>(
      "SELECT * FROM visual_acceptance_batch WHERE requirement_id = $1 AND status = 'awaiting_capture' ORDER BY batch_no DESC LIMIT 1",
      [requirementId]);
    if (b) {
      taskId = b.task_id;
      batchNo = Number(b.batch_no);
      batchCreatedAt = new Date(b.created_at).toISOString();
    }
  }
  const result = checkCaptureReport(input.capture, {
    planItems: plan.items, requirementCode: code, taskId, batchNo, batchCreatedAt,
    now: new Date().toISOString(),
  });
  return {
    valid: result.ok,
    errors: result.errors,
    contract: buildValidateReportContract(plan.items),
    ingestOnlyChecks: [...VISUAL_INGEST_ONLY_CHECKS],
  };
}

/* ---------------- 场景补建（REQ-2026-1526 §4.5/§6.2：developer，仅活跃队列拦截，不走状态锁） ---------------- */

/** 已完成（done）需求补建/调整视觉场景（REQ-2026-1740 online 并入 done）：视觉结论独立于需求业务状态（D5），
 *  故不走 requirementEditLock 状态白名单——仅活跃队列条目拦截；不写需求任何业务字段。
 *  复用 freezeVisualPlan 追加新 plan 版本（MAX+1 不可变不覆盖历史）；空数组=墓碑清除亦允许。
 *  不创建批次（批次经 capture-requests 另行登记绑定新 plan）、不推进队列、不创建开发任务。 */
export async function supplementVisualScenes(requirementId: number, projectId: number, user: UserDto, scenes: VisualSceneInput[]): Promise<{
  id: number; version: number; sceneCount: number;
  items: ReturnType<typeof planItemDto>[]; createdBy: string; createdAt: string | null;
}> {
  const queue = await queryOne<{ status: string }>(
    'SELECT status FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  if (queue && ACTIVE_QUEUE_STATUSES.includes(queue.status)) {
    throw new AdapterError('需求在队列中，退出队列后才能补建验收场景');
  }
  const plan = await withTx(tx => freezeVisualPlan(tx, {
    requirementId, projectId, scenes, username: user.username,
  }));
  await addRequirementEvent(requirementId, 'visual_plan_saved', null,
    Number(plan.scene_count) === 0
      ? `验收场景已清除（快照 v${plan.version} 为空清单，历史批次与判定保留）`
      : `验收场景已保存为快照 v${plan.version}（${plan.scene_count} 个场景）`,
    { planId: Number(plan.id), version: Number(plan.version), sceneCount: Number(plan.scene_count),
      operator: user.username, trigger: 'supplement' });
  return {
    id: Number(plan.id), version: Number(plan.version), sceneCount: Number(plan.scene_count),
    items: plan.items.map(planItemDto), createdBy: plan.created_by, createdAt: iso(plan.created_at),
  };
}

/* ---------------- 人工判定（设计 §8.4/§10） ---------------- */

export async function judgeVisualScene(requirementId: number, batchId: number, user: UserDto, input: {
  sceneKey: string; verdict: 'pass' | 'needs_change'; reason?: string;
}): Promise<{ judgment: ReturnType<typeof judgmentDto>; summary: VisualSummary }> {
  const batch = await queryOne<BatchRow>(
    'SELECT * FROM visual_acceptance_batch WHERE id = $1 AND requirement_id = $2', [batchId, requirementId]);
  if (!batch) throw notFound('批次不存在'); // 跨需求 404 不泄露存在性
  const maxRow = await queryOne<{ v: number }>(
    'SELECT MAX(batch_no) AS v FROM visual_acceptance_batch WHERE requirement_id = $1', [requirementId]);
  if (Number(maxRow?.v ?? 0) > Number(batch.batch_no)) {
    throw new AdapterError(`已存在更新批次 b${maxRow!.v}，请在最新批次上判定（重采后本批结论已重置）`);
  }
  const plan = await queryOne<PlanRow>('SELECT * FROM visual_acceptance_plan WHERE id = $1', [Number(batch.plan_id)]);
  const item = plan?.items.find(i => i.sceneKey === input.sceneKey);
  if (!plan || !item) throw notFound('场景不存在');
  const reason = (input.reason ?? '').trim();
  if (input.verdict === 'needs_change' && !reason) {
    throw new AdapterError('「需修改」必须填写原因');
  }
  if (input.verdict === 'pass') {
    // pass 前置硬拦截（设计 §8.4 第 4 步/§10.3：六类异常与缺基准不可自动通过的机制落点）
    if (batch.anomaly) {
      throw new AdapterError(`${VISUAL_ANOMALY_LABEL[batch.anomaly as VisualAnomaly] ?? batch.anomaly}，不能判为通过（请重采）`);
    }
    if (!item.baseline) {
      throw new AdapterError('该场景缺基准图，只能留证，不能判为通过');
    }
    const shot = await queryOne<ShotRow>(
      'SELECT * FROM visual_acceptance_shot WHERE batch_id = $1 AND scene_key = $2', [batchId, input.sceneKey]);
    if (!shot) {
      throw new AdapterError('该场景尚未采集成功，不能判为通过（等待 QA 采集或重采）');
    }
    // DEF-1515 观察项修复：异常 shot（status=failed）先命中异常专属文案（设计 §10.3），
    // 再落到通用「尚未采集成功」存在性文案；422 不可判过语义不变，仅文案顺序调整
    if (shot.anomaly) {
      const dim = shot.anomaly === 'viewport_mismatch' && shot.width != null
        ? `（实测 ${shot.width}×${shot.height}，期望 ${expectedPixels(item.viewport, item.scale).width}×${expectedPixels(item.viewport, item.scale).height}）`
        : '';
      throw new AdapterError(`${VISUAL_ANOMALY_LABEL[shot.anomaly as VisualAnomaly] ?? shot.anomaly}${dim}，不能判为通过（请重采）`);
    }
    if (shot.status !== 'captured' || !shot.content) {
      throw new AdapterError('该场景尚未采集成功，不能判为通过（等待 QA 采集或重采）');
    }
  }
  const judgment = await queryOne<JudgmentRow>(
    'INSERT INTO visual_acceptance_judgment (batch_id, scene_key, verdict, reason, actor_id, actor_name, judged_at, updated_at) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,NOW(),NOW()) ' +
    'ON CONFLICT ON CONSTRAINT uniq_vaj DO UPDATE SET verdict = EXCLUDED.verdict, reason = EXCLUDED.reason, ' +
    'actor_id = EXCLUDED.actor_id, actor_name = EXCLUDED.actor_name, judged_at = NOW(), updated_at = NOW() RETURNING *',
    [batchId, input.sceneKey, input.verdict, input.verdict === 'needs_change' ? reason.slice(0, 1000) : null,
      user.id, user.username]);
  await addRequirementEvent(requirementId, 'visual_judged', null,
    `用户 ${user.username} 判定场景「${item.name}」为${input.verdict === 'pass' ? '通过' : '需修改'}` +
    (input.verdict === 'needs_change' ? `：${reason.slice(0, 200)}` : ''),
    { batchId, batchNo: Number(batch.batch_no), sceneKey: input.sceneKey, verdict: input.verdict,
      reasonSummary: input.verdict === 'needs_change' ? reason.slice(0, 200) : null, operator: user.username });
  const latestJudgments = await query<JudgmentRow>(
    'SELECT * FROM visual_acceptance_judgment WHERE batch_id = $1', [batchId]);
  return { judgment: judgmentDto(judgment!), summary: computeSummary(plan, batch, latestJudgments) };
}

/* ---------------- 截图字节（同源二进制端点，设计 §8.5） ---------------- */

export async function getVisualShotContent(requirementId: number, batchId: number, sceneKey: string): Promise<{
  bytes: Buffer; mime: string; fileName: string; size: number;
}> {
  const batch = await queryOne<{ id: number }>(
    'SELECT id FROM visual_acceptance_batch WHERE id = $1 AND requirement_id = $2', [batchId, requirementId]);
  if (!batch) throw notFound('截图不存在');
  const shot = await queryOne<ShotRow>(
    'SELECT * FROM visual_acceptance_shot WHERE batch_id = $1 AND scene_key = $2', [batchId, sceneKey]);
  if (!shot) throw notFound('截图不存在');
  if (shot.status !== 'captured' || !shot.content) {
    const label = shot.anomaly ? (VISUAL_ANOMALY_LABEL[shot.anomaly as VisualAnomaly] ?? shot.anomaly) : '等待采集';
    throw new AdapterError(`该场景截图不可用（${label}${shot.reason ? `：${shot.reason}` : ''}）`);
  }
  return {
    bytes: shot.content, mime: shot.mime ?? 'image/png',
    fileName: `${sceneKey}.png`, size: Number(shot.size_bytes ?? shot.content.length),
  };
}

/* ---------------- 采集证据入库（确定性校验，设计 §6.3；不信任自报） ---------------- */

interface IngestOpts {
  batch: BatchRow; plan: PlanRow; requirementCode: string; report: CaptureReport;
  /** 字节白名单：本批次目录任务文件（file 通道）或顶层结果附件 fileRefs（result 通道） */
  allowedRefs: Set<string>;
  baseUrl: string; accessToken: string; taskId: string;
  source: 'file' | 'result'; fingerprint: Record<string, unknown>;
}

/** 单场景校验 + 落库（任一不符按对应异常留证，绝不抛错阻塞 poller）。
 *  REQ-2026-1526 §4.2：结构/对齐/就绪/时间窗结论取自共享纯函数 checkCaptureReport
 *  （与 validate-report 同一套规则）；字节级复算（白名单/读字节/sha256/PNG/IHDR/基准碰撞）入库独占。
 *  逐异常落库留证语义（route_mismatch/capture_failed/viewport_mismatch/baseline_reuse）与判定顺序不变。 */
async function ingestScene(opts: IngestOpts, sc: CaptureSceneReport): Promise<{ clean: boolean; anomaly: string | null }> {
  const { batch, plan, baseUrl, accessToken, taskId } = opts;
  const item = plan.items.find(i => i.sceneKey === sc.sceneKey);
  // 共享纯函数校验（ctx 由本批次装配；now 注入当前时刻，与既有时间 sanity 同口径）
  const idx = opts.report.scenes.indexOf(sc);
  const check = checkCaptureReport(opts.report, {
    planItems: plan.items,
    requirementCode: opts.requirementCode,
    taskId,
    batchNo: Number(batch.batch_no),
    batchCreatedAt: new Date(batch.created_at).toISOString(),
    now: new Date().toISOString(),
  });
  const scenePrefix = `scenes.${idx}.`;
  const sceneError = (suffix: string) => check.errors.some(e => e.field === scenePrefix + suffix);
  const timeError = check.errors.some(e => e.field === 'capturedAt');
  const base = {
    route: item?.route ?? sc.route, theme: item?.theme ?? sc.theme, pageState: item?.pageState ?? sc.pageState,
    viewportWidth: item?.viewport.width ?? sc.viewport.width, viewportHeight: item?.viewport.height ?? sc.viewport.height,
    scale: item?.scale ?? sc.scale,
  };
  const upsertShot = async (fields: {
    status: 'captured' | 'failed'; anomaly: string | null; content: Buffer | null;
    sha256: string | null; mime: string | null; sizeBytes: number | null; width: number | null; height: number | null;
    fileRef: string | null; readyEvidence: string | null; reason: string | null; capturedAt: string | null;
    maskedRegions: unknown[];
  }) => {
    await exec(
      'INSERT INTO visual_acceptance_shot (batch_id, scene_key, status, anomaly, file_ref, sha256, mime, size_bytes, ' +
      'width, height, content, route, theme, page_state, viewport_width, viewport_height, scale, ' +
      'ready_evidence, masked_regions, captured_at, reason) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb,$20,$21) ' +
      'ON CONFLICT ON CONSTRAINT uniq_vas DO UPDATE SET status = EXCLUDED.status, anomaly = EXCLUDED.anomaly, ' +
      'file_ref = EXCLUDED.file_ref, sha256 = EXCLUDED.sha256, mime = EXCLUDED.mime, size_bytes = EXCLUDED.size_bytes, ' +
      'width = EXCLUDED.width, height = EXCLUDED.height, content = EXCLUDED.content, route = EXCLUDED.route, ' +
      'theme = EXCLUDED.theme, page_state = EXCLUDED.page_state, viewport_width = EXCLUDED.viewport_width, ' +
      'viewport_height = EXCLUDED.viewport_height, scale = EXCLUDED.scale, ready_evidence = EXCLUDED.ready_evidence, ' +
      'masked_regions = EXCLUDED.masked_regions, captured_at = EXCLUDED.captured_at, reason = EXCLUDED.reason',
      [Number(batch.id), sc.sceneKey, fields.status, fields.anomaly, fields.fileRef, fields.sha256, fields.mime,
        fields.sizeBytes, fields.width, fields.height, fields.content, base.route, base.theme, base.pageState,
        base.viewportWidth, base.viewportHeight, base.scale, fields.readyEvidence,
        JSON.stringify(fields.maskedRegions ?? []), fields.capturedAt, fields.reason]);
  };
  const fail = async (anomaly: VisualAnomaly, reason: string, extra?: {
    content?: Buffer | null; sha256?: string | null; width?: number | null; height?: number | null;
    fileRef?: string | null; sizeBytes?: number | null;
  }) => {
    await upsertShot({
      status: 'failed', anomaly, content: extra?.content ?? null, sha256: extra?.sha256 ?? null,
      mime: extra?.content ? 'image/png' : null, sizeBytes: extra?.sizeBytes ?? null,
      width: extra?.width ?? null, height: extra?.height ?? null, fileRef: extra?.fileRef ?? sc.shot?.fileRef ?? null,
      readyEvidence: sc.readyEvidence, reason: reason.slice(0, 500), capturedAt: toUtcIso(sc.status === 'captured' ? opts.report.capturedAt : null),
      maskedRegions: sc.maskedRegions,
    });
    return { clean: false, anomaly };
  };

  if (!item) return fail('route_mismatch', `场景键 ${sc.sceneKey} 不在批次场景快照内`);
  // 场景对齐（防采别的页面冒充）：路由/主题/状态/视口/倍率逐项与 plan 一致（共享纯函数结论）
  const exp = expectedPixels(item.viewport, item.scale);
  if (['route', 'theme', 'pageState', 'viewport.width', 'viewport.height', 'scale'].some(n => sceneError(n))) {
    return fail('route_mismatch', '采集路由/主题/状态/视口/倍率与场景快照不符');
  }
  if (sc.status === 'failed') {
    return fail((sc.anomaly ?? 'capture_failed') as VisualAnomaly, sc.reason ?? '采集失败（QA 申报）');
  }
  // captured：必须有 shot 元数据与就绪证据（共享纯函数结论，与 validate-report 一致；
  // 本地同规则守卫仅为 TS 类型收窄，判定权威在 checkCaptureReport）
  if (!sc.shot || sceneError('shot')) return fail('capture_failed', '申报 captured 但缺少截图元数据');
  if (!sc.readyEvidence || !sc.readyEvidence.trim() || sceneError('readyEvidence')) {
    return fail('capture_failed', '缺少就绪证据（readyEvidence）');
  }
  if (!opts.allowedRefs.has(sc.shot.fileRef)) {
    return fail('capture_failed', '截图 fileRef 不在本批次任务文件白名单内');
  }
  let bytes: Buffer;
  try {
    const out = await readTaskFileBytes({ baseUrl, accessToken, taskId, fileRef: sc.shot.fileRef });
    bytes = out.bytes;
  } catch (e) {
    return fail('capture_failed', `读取截图字节失败：${(e as Error).message.slice(0, 200)}`);
  }
  if (bytes.length > MAX_SHOT_BYTES) return fail('capture_failed', '截图超过 8MiB 上限');
  // sha256 服务端复算（不信任自报）
  const sha = createHash('sha256').update(bytes).digest('hex');
  if (sha !== sc.shot.sha256) {
    return fail('capture_failed', `SHA-256 不符（自报 ${sc.shot.sha256.slice(0, 12)}…，实算 ${sha.slice(0, 12)}…）`,
      { content: bytes, sha256: sha, sizeBytes: bytes.length, fileRef: sc.shot.fileRef });
  }
  // 魔数必须 PNG（设计 D7）
  if (sniffImageMime(bytes) !== 'image/png') {
    return fail('capture_failed', '实现图必须为 PNG（魔数嗅探不符）', { content: bytes, sha256: sha, sizeBytes: bytes.length });
  }
  // PNG IHDR 宽高核验（视口×倍率，设计 §6.3 第 7 步）
  const dim = pngDimensions(bytes);
  if (!dim || dim.width !== exp.width || dim.height !== exp.height) {
    return fail('viewport_mismatch',
      `实测 ${dim ? `${dim.width}×${dim.height}` : '无法读取'}，期望 ${exp.width}×${exp.height}`,
      { content: bytes, sha256: sha, sizeBytes: bytes.length, width: dim?.width ?? null, height: dim?.height ?? null });
  }
  // 基准图冒充防伪：与 plan 任一基准版本 SHA 相同即拦截（同字节即同图）
  if (item.baseline && sha === item.baseline.sha256) {
    return fail('baseline_reuse', '实现图与基准图字节相同（禁止以原型/基准图充当实现图）',
      { content: bytes, sha256: sha, sizeBytes: bytes.length, width: dim.width, height: dim.height });
  }
  // 时间 sanity（±5min）：共享纯函数结论（与 validate-report 同规则）；落库留证位置不变（字节级复算之后）
  const capturedAt = toUtcIso(opts.report.capturedAt);
  if (timeError) {
    return fail('capture_failed', '采集时间异常（超出批次时间窗 ±5 分钟）',
      { content: bytes, sha256: sha, sizeBytes: bytes.length, width: dim.width, height: dim.height });
  }
  await upsertShot({
    status: 'captured', anomaly: null, content: bytes, sha256: sha, mime: 'image/png',
    sizeBytes: bytes.length, width: dim.width, height: dim.height, fileRef: sc.shot.fileRef,
    readyEvidence: sc.readyEvidence.slice(0, 200), reason: null, capturedAt, maskedRegions: sc.maskedRegions,
  });
  return { clean: true, anomaly: null };
}

/** 入库主流程：批次级异常 → 逐场景校验 → 批次状态收敛 → 显式 updated_at → 时间线事件（零字节零凭证） */
async function ingestVisualCapture(opts: IngestOpts): Promise<void> {
  const { batch, plan, report } = opts;
  const observed = report.env.commitSha;
  const versionMismatch = batch.expected_commit_sha != null && batch.expected_commit_sha !== observed;
  let batchAnomaly: string | null = null;
  let status: string;
  let cleanCount = 0;
  const anomalyCounts: Record<string, number> = {};
  if (report.env.leaseBlocked) {
    batchAnomaly = 'lease_occupied';
    status = 'failed';
  } else {
    if (versionMismatch) batchAnomaly = 'version_mismatch';
    for (const sc of report.scenes) {
      const r = await ingestScene(opts, sc);
      if (r.clean) cleanCount += 1;
      else if (r.anomaly) anomalyCounts[r.anomaly] = (anomalyCounts[r.anomaly] ?? 0) + 1;
    }
    const total = plan.items.length;
    status = report.scenes.length === 0 ? 'failed'
      : cleanCount === total && report.scenes.length === total && !batchAnomaly ? 'captured'
        : cleanCount > 0 ? 'partial' : 'failed';
  }
  // 采集后环境漂移提示（best-effort，D3；可选配置 VISUAL_VERIFY_BASE_URL，未配置/失败静默跳过）
  const sourceMeta: Record<string, unknown> = { ...opts.fingerprint, source: opts.source };
  const verifyBase = process.env.VISUAL_VERIFY_BASE_URL?.trim();
  if (verifyBase) {
    try {
      const res = await fetch(verifyBase.replace(/\/+$/, '') + '/version', { signal: AbortSignal.timeout(5000) });
      if (res.ok) {
        const v = await res.json() as { commitSha?: string };
        if (v.commitSha && v.commitSha !== observed) {
          sourceMeta.envDrift = { liveCommitSha: v.commitSha, note: '采集后验证环境版本已变更，本批证据对应采集时版本' };
        }
      }
    } catch { /* best-effort：不可达不阻断入库 */ }
  }
  await exec(
    'UPDATE visual_acceptance_batch SET status = $1, observed_commit_sha = $2, env_host = $3, lease_holder = $4, ' +
    'anomaly = $5, captured_at = $6, ingested_at = NOW(), source = $7, source_meta = $8::jsonb, updated_at = NOW() ' +
    'WHERE id = $9',
    [status, observed, report.env.host.slice(0, 255), report.env.leaseHolder.slice(0, 64) || null,
      batchAnomaly, toUtcIso(report.capturedAt), opts.source, JSON.stringify(sourceMeta), Number(batch.id)]);
  await addRequirementEvent(Number(batch.requirement_id), 'visual_capture_ingested', null,
    `视觉验收批次 b${batch.batch_no} 证据入库（${status === 'captured' ? '全部场景采集成功' : status === 'partial' ? '部分场景异常' : '采集失败/异常'}：` +
    `成功 ${cleanCount}/${plan.items.length}${batchAnomaly ? `，批次异常 ${VISUAL_ANOMALY_LABEL[batchAnomaly as VisualAnomaly] ?? batchAnomaly}` : ''}）`,
    { batchId: Number(batch.id), batchNo: Number(batch.batch_no), status, cleanCount, anomalyCounts,
      batchAnomaly, observedCommitSha: observed, source: opts.source, taskId: opts.taskId });
}

/* ---------------- 30s poller 内有界 sweep（设计 §6.6，无新定时器） ---------------- */

/** 扫描 awaiting_capture 批次：任务文件通道（指纹门）+ 结果附件兜底；任务已 completed 同样覆盖。
 *  每轮成本有界：仅 awaiting 批次 × 每批次一次 listTaskFiles；指纹未变零回读；失败不抛错阻塞队列轮询。 */
export async function sweepVisualCaptures(): Promise<void> {
  const rows = await query<BatchRow & { code: string }>(
    'SELECT b.*, r.code FROM visual_acceptance_batch b JOIN requirement r ON r.id = b.requirement_id ' +
    "WHERE b.status = 'awaiting_capture' AND b.task_id IS NOT NULL ORDER BY b.id");
  if (!rows.length) return;
  const byProject = new Map<number, Array<BatchRow & { code: string }>>();
  for (const r of rows) {
    const list = byProject.get(Number(r.project_id)) ?? [];
    list.push(r);
    byProject.set(Number(r.project_id), list);
  }
  // REQ-2026-1545（设计 §2.6）：采集上下文按批次所属需求的队列行归属解析（旧数据/无队列行回落首团队）；
  // 上下文缺失/单批次失败仅跳过该批次（best-effort，下一轮自然重试），不阻塞其余批次
  for (const [projectId, batches] of byProject) {
    for (const batch of batches) {
      try {
        const bound = await resolveBoundTaskContext(projectId, Number(batch.requirement_id), { taskId: batch.task_id });
        await sweepOneBatch(batch, bound.taskApiBase, bound.team.accessToken);
      } catch { /* 单批次失败不阻塞其余批次；下一轮自然重试 */ }
    }
  }
}

/** 校验失败留证（REQ-2026-1526 §4.4c）：指纹（含校验器版本键）+ lastError + errorFields + 错误签名落 source_meta；
 *  签名变化才追加一条时间线告警（同签名零重复事件）；批次保持 awaiting_capture 等待 QA 修正重传。 */
async function recordCaptureValidationFailure(
  batch: BatchRow, fingerprint: Record<string, unknown>, reason: string, errors: CaptureFieldError[],
): Promise<void> {
  const signature = captureErrorSignature(reason, errors);
  const prevSignature = typeof batch.source_meta?.prevErrorSignature === 'string'
    ? batch.source_meta.prevErrorSignature as string : null;
  await exec('UPDATE visual_acceptance_batch SET source_meta = $1::jsonb, updated_at = NOW() WHERE id = $2',
    [JSON.stringify({ fingerprint, lastError: reason, errorFields: errors, prevErrorSignature: signature }), Number(batch.id)]);
  if (signature !== prevSignature) {
    await addRequirementEvent(Number(batch.requirement_id), 'visual_capture_ingested', null,
      `视觉验收批次 b${batch.batch_no} 采集报告校验失败（保持等待采集）：${reason}`,
      { batchId: Number(batch.id), batchNo: Number(batch.batch_no), ok: false, reason });
  }
}

async function sweepOneBatch(batch: BatchRow & { code: string }, baseUrl: string, accessToken: string): Promise<void> {
  const taskId = batch.task_id!;
  const plan = await queryOne<PlanRow>('SELECT * FROM visual_acceptance_plan WHERE id = $1', [Number(batch.plan_id)]);
  if (!plan) return;
  const prefix = `${VISUAL_BATCH_DIR}b${batch.batch_no}`;
  const files = await listTaskFiles({ baseUrl, accessToken, taskId, prefix, limit: 100 }).catch(() => [] as TaskFileItem[]);
  const captureFile = files.find(f => f.name === 'capture.json' || f.name.endsWith('/capture.json'));
  if (captureFile) {
    // 指纹含校验器版本键（§4.4c）：旧版本失败（无 validatorVersion）升级后重算一次，刷新字段级文案
    const fp = {
      fileRef: captureFile.fileRef, lastModified: captureFile.lastModified, size: captureFile.size,
      validatorVersion: CAPTURE_VALIDATOR_VERSION,
    };
    const prev = batch.source_meta?.fingerprint as Record<string, unknown> | undefined;
    if (captureFingerprintUnchanged(prev, fp)) return; // 指纹未变且版本未升级 → 零回读
    const text = await readTaskFile({ baseUrl, accessToken, taskId, fileRef: captureFile.fileRef });
    const parsed = parseCaptureReport(text);
    if (!parsed.ok) {
      await recordCaptureValidationFailure(batch, fp, parsed.reason, parsed.errors);
      return;
    }
    const report = parsed.report;
    if (report.taskId !== taskId || report.requirementCode !== batch.code || report.batchNo !== Number(batch.batch_no)) {
      await exec('UPDATE visual_acceptance_batch SET source_meta = $1::jsonb, updated_at = NOW() WHERE id = $2',
        [JSON.stringify({ fingerprint: fp, lastError: '报告归属不符（taskId/需求编号/批次号）' }), Number(batch.id)]);
      return;
    }
    await ingestVisualCapture({
      batch, plan, requirementCode: batch.code, report,
      allowedRefs: new Set(files.map(f => f.fileRef)),
      baseUrl, accessToken, taskId, source: 'file', fingerprint: { fingerprint: fp },
    });
    return;
  }
  // 兜底通道：顶层结果附件中的 capture.json（文件通道缺失时补缺不覆盖，仿 design_asset_read 双通道先例）
  const results = await listTaskResults({ baseUrl, accessToken, taskId }).catch(() => []);
  const allowed = new Set(results.flatMap(r => r.fileRefs));
  const captureRef = results.flatMap(r => r.fileRefs).find(ref => {
    const i = ref.lastIndexOf('/');
    return (i >= 0 ? ref.slice(i + 1) : ref) === 'capture.json';
  });
  if (!captureRef) return;
  // result 通道同口径：版本键 + 签名去重（§4.4c）
  const fp = { fileRef: captureRef, validatorVersion: CAPTURE_VALIDATOR_VERSION };
  const prev = batch.source_meta?.fingerprint as Record<string, unknown> | undefined;
  if (captureFingerprintUnchanged(prev, fp)) return;
  const text = await readTaskFile({ baseUrl, accessToken, taskId, fileRef: captureRef });
  const parsed = parseCaptureReport(text);
  if (!parsed.ok) {
    await recordCaptureValidationFailure(batch, fp, parsed.reason, parsed.errors);
    return;
  }
  const report = parsed.report;
  if (report.taskId !== taskId || report.requirementCode !== batch.code || report.batchNo !== Number(batch.batch_no)) return;
  await ingestVisualCapture({
    batch, plan, requirementCode: batch.code, report,
    allowedRefs: allowed, baseUrl, accessToken, taskId, source: 'result',
    fingerprint: { fingerprint: fp },
  });
}