import { createHash } from 'node:crypto';
import { query, queryOne, exec, withTx, type TxQuery } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { requirementEditLock } from './requirement-service';
import { sniffImageMime } from './task-comparison';
import type { UserDto } from './user-service';
import {
  ASSET_REMOTE_DIR, type AssetManifestItem, type AssetReadEntry,
} from './asset-read-receipt';

/**
 * 设计资料服务（REQ-2026-1512，设计 docs/design/2026-12-14-req-2026-1512-design-assets.md）。
 * 资料集（draft 暂存 / bound 绑定）→ 资产（同名替换新版本）→ 版本（BYTEA 不可变）→
 * 固定清单（创建/保存时冻结快照）→ TL 读取回执（事件 last-wins / 结果补缺）。
 * 分层纪律：路由做项目门禁（requireProjectRole），本服务做集归属/编辑锁/语义校验；
 * 字节全程内存流转，不落盘、不日志内容；上传人/固定人存用户名快照（无 app_user 外键）。
 * 与 requirement-service 为函数级双向引用（仿 requirement-service ↔ requirement-queue-service 先例），
 * 模块顶层零跨模块调用。
 */

/* ---------------- 常量（前后端镜像，设计 §3.3；前端逐字镜像本表） ---------------- */

export const MAX_ASSET_COUNT = 10;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
/** 单份上传请求体上限（20MiB base64 膨胀 27,962,028 字符 + JSON 开销余量） */
export const ASSET_BODY_LIMIT = 28 * 1024 * 1024;
/** zod 结构上限：ceil(20MiB/3)*4 */
export const MAX_BASE64_CHARS = 27_962_028;
/** 未绑定暂存清单清理时限 */
export const DRAFT_SET_TTL_MS = 24 * 3600 * 1000;

export type AssetPurpose = 'prototype' | 'design' | 'style' | 'bundle';
export const ASSET_PURPOSES: AssetPurpose[] = ['prototype', 'design', 'style', 'bundle'];

/** 扩展名 → 归一 MIME 白名单（大小写不敏感；服务端嗅探后落库值，客户端声明不采信） */
const EXT_MIME: Record<string, string> = {
  html: 'text/html', htm: 'text/html', css: 'text/css',
  md: 'text/markdown',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', svg: 'image/svg+xml', zip: 'application/zip',
};
/** 可内联预览 MIME（仅上传时已验证位图；SVG/HTML/CSS/MD/ZIP 永不内联，设计 D6/§9.4） */
const PREVIEWABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** 裸 base64 字符集（标准字母表 + 可选尾部填充；拒绝 data: 前缀/空白/换行，先例 validateDraftImages） */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** 文件名允许字符：Unicode 字母/数字（含中文）、空格与 ._()-；其余拒绝（含路径分隔符/控制字符） */
const NAME_ALLOWED_RE = /^[\p{L}\p{N} ._\-()]+$/u;

/* ---------------- 错误类型（400 结构化，仿 DraftImageInvalidError 先例） ---------------- */

export type AssetInvalidReason =
  | 'ASSET_NAME_INVALID' | 'ASSET_TYPE_UNSUPPORTED' | 'ASSET_CONTENT_INVALID'
  | 'ASSET_TOO_LARGE' | 'ASSET_TYPE_MISMATCH' | 'ASSET_LIMIT_COUNT'
  | 'ASSET_LIMIT_TOTAL' | 'ASSET_SHA256_MISMATCH';

/** 资料语义校验错误：路由 catch → 400 结构化 {code,name,reason}。
 *  不 extends AdapterError——输入校验属 400 语义；detail 只含元数据，绝不携带文件内容/base64。 */
export class AssetInvalidError extends Error {
  readonly code = 'ASSET_INVALID';
  constructor(detail: string, public readonly reason: AssetInvalidReason, public readonly assetName: string | null) {
    super(detail);
    this.name = 'AssetInvalidError';
  }
}

/** 404 语义错误（Fastify 4xx statusCode 透传通道，先例 requireAdminForbidden）：不泄露跨集存在性 */
function notFound(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 404 });
}

/* ---------------- 行类型与 DTO ---------------- */

interface SetRow {
  id: number; project_id: number; requirement_id: number | null;
  /** REQ-2026-1724（D3）：轮级绑定（round_bound 集非空；需求级 bound/draft 集恒 NULL） */
  round_id: number | null;
  state: string; owner_id: number; owner_name: string;
  created_at: string; updated_at: string;
}
interface AssetRow {
  id: number; set_id: number; project_id: number; name: string; purpose: string;
  current_version: number; deleted: boolean; created_by: string;
  created_at: string; updated_at: string;
}
interface VersionMetaRow {
  id: number; asset_id: number; version: number; file_name: string; mime_type: string;
  size_bytes: number; sha256: string; uploaded_by: string; created_at: string;
}
interface ManifestRow {
  id: number; set_id: number; requirement_id: number; version: number;
  /** REQ-2026-1724（D3）：轮级清单非空；需求级清单恒 NULL */
  round_id: number | null;
  items: AssetManifestItem[]; total_bytes: number; pinned_by: string; created_at: string;
}
interface ReadRow {
  id: number; requirement_id: number; project_id: number; task_id: string;
  manifest_id: number | null; asset_name: string; asset_version: number;
  sha256_expected: string; sha256_actual: string | null;
  sha256_match: boolean | null; version_match: boolean | null;
  status: string; reason: string | null; evidence: string | null;
  read_at: string | null; source: string; created_at: string; updated_at: string;
}

/** 上传响应资产 DTO（设计 §5.2） */
export interface AssetDto {
  id: number; name: string; purpose: string; version: number;
  fileName: string; mime: string; size: number; sha256: string;
  uploadedBy: string; uploadedAt: string;
}

/** 详情 DTO assets（设计 §5.6，additive；无 bound 集为 null） */
export interface AssetItemDto extends Omit<AssetDto, 'id'> { assetId: number }
export interface AssetCurrentDto {
  assetId: number; name: string; purpose: string; version: number;
  size: number; sha256: string; deleted: boolean;
}
export interface AssetReadItemDto {
  name: string; version: number; status: 'read' | 'failed' | 'unread';
  sha256Match: boolean | null; versionMatch: boolean | null;
  readAt: string | null; reason: string | null; evidence: string | null;
}
export interface AssetReadExecDto {
  taskId: string; attempt: number; sentAt: string | null;
  manifestId: number; manifestVersion: number; items: AssetReadItemDto[];
}
export interface RequirementAssetsDto {
  setId: number;
  manifest: { id: number; version: number; pinnedAt: string; pinnedBy: string; totalBytes: number } | null;
  items: AssetItemDto[];
  current: AssetCurrentDto[];
  staged: { changed: boolean; added: string[]; replaced: string[]; removed: string[] };
  reads: AssetReadExecDto[];
}

/** 执行器抽象：pool 三函数与 withTx 的 tx 同构，助手函数可在事务内/外复用 */
type Db = Pick<TxQuery, 'query' | 'queryOne' | 'exec'>;
const poolDb: Db = { query, queryOne, exec };

/* ---------------- 校验助手 ---------------- */

/** 文件名净化（设计 §5.2）：trim 后白名单字符校验；拒绝路径分隔符/控制字符/保留名 */
export function sanitizeAssetName(raw: string): string {
  const name = raw.trim();
  if (!name || name === '.' || name === '..' || name.length > 255 || !NAME_ALLOWED_RE.test(name)) {
    throw new AssetInvalidError(`文件名「${raw.slice(0, 64)}」无效（仅允许文字/数字/空格与 ._()-，不超过 255 字符）`,
      'ASSET_NAME_INVALID', raw.slice(0, 255));
  }
  return name;
}

function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** 严格 base64 解码（拒绝非法字符/填充/空内容） */
function decodeBase64(b64: string, name: string): Buffer {
  if (!BASE64_RE.test(b64) || b64.length % 4 !== 0) {
    throw new AssetInvalidError(`「${name}」数据无效（须为裸 base64，不含 data: 前缀）`, 'ASSET_CONTENT_INVALID', name);
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength === 0) {
    throw new AssetInvalidError(`「${name}」文件内容为空`, 'ASSET_CONTENT_INVALID', name);
  }
  return bytes;
}

/** 类型伪装检测（设计 D6/§5.2）：位图/ZIP 魔数；文本类 UTF-8 合法性 + 结构签名 + 拒绝二进制。
 *  返回归一 MIME（落库值）；扩展名与内容不符 → ASSET_TYPE_MISMATCH。 */
export function validateAssetContent(name: string, bytes: Buffer): string {
  const ext = extOf(name);
  const mime = EXT_MIME[ext];
  if (!mime) {
    throw new AssetInvalidError(`「${name}」类型不支持（仅 HTML/CSS/MD/PNG/JPEG/WebP/SVG/ZIP）`, 'ASSET_TYPE_UNSUPPORTED', name);
  }
  const mismatch = (why: string) => new AssetInvalidError(`「${name}」不是有效的 ${ext.toUpperCase()} 文件（${why}）`, 'ASSET_TYPE_MISMATCH', name);
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') {
    if (sniffImageMime(bytes) !== mime) throw mismatch('内容魔数与扩展名不符');
    return mime;
  }
  if (mime === 'application/zip') {
    const ok = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
      && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
    if (!ok) throw mismatch('内容魔数与扩展名不符');
    return mime;
  }
  // 文本类（html/css/md/svg）：无魔数，UTF-8 严格解码 + 拒绝二进制控制字符（尽力而为口径成文于设计 R6）
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw mismatch('内容不是合法 UTF-8 文本');
  }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) throw mismatch('文本中混入二进制内容');
  if (mime === 'image/svg+xml') {
    if (/<!ENTITY/i.test(text)) throw mismatch('SVG 含实体声明（安全拒绝）');
    if (!/^\s*(<\?xml[\s\S]*?\?>\s*)?(<!DOCTYPE[^>]*>\s*)?<svg[\s>]/i.test(text)) throw mismatch('缺少 <svg> 根元素');
  }
  return mime;
}

/* ---------------- 资料集访问与归属 ---------------- */

export async function getSetRow(setId: number): Promise<SetRow> {
  const row = await queryOne<SetRow>('SELECT * FROM design_asset_set WHERE id = $1', [setId]);
  if (!row) throw new AdapterError('资料集不存在');
  return row;
}

/** 集写访问（设计 §9.1）：draft 集 owner 本人（admin 直通）；bound 集过 requirementEditLock（422 中文原因逐字复用）。
 *  项目级门禁（developer）在路由层先行；本函数只做集归属/状态裁决。 */
async function assertSetWriteAccess(set: SetRow, user: UserDto): Promise<void> {
  if (set.state === 'draft') {
    if (user.role !== 'admin' && Number(set.owner_id) !== user.id) {
      throw Object.assign(new Error('该暂存资料集由其他用户创建，不能操作'), { statusCode: 403 });
    }
    return;
  }
  // REQ-2026-1724（D3）：轮级集绑定后不可变（轮次创建面产物，历史证据不覆盖）——
  // 显式拒绝写，不依赖 requirementEditLock 的状态白名单（需求回到可编辑态也不放行）
  if (set.state === 'round_bound') {
    throw new AdapterError('该设计资料集已绑定轮次，不能再修改');
  }
  const req = await queryOne<{ source: string; status: string }>(
    'SELECT source, status FROM requirement WHERE id = $1', [set.requirement_id]);
  if (!req) throw new AdapterError('需求不存在');
  const qrow = await queryOne<{ status: string }>(
    'SELECT status FROM requirement_queue WHERE requirement_id = $1', [set.requirement_id]);
  const lock = requirementEditLock(req, qrow?.status ?? null);
  if (lock) throw new AdapterError(lock);
}

/** 创建暂存资料集（创建弹窗首个文件选择时惰性调用） */
export async function createDraftSet(projectId: number, user: UserDto): Promise<{ id: number; state: string; projectId: number }> {
  const row = await queryOne<{ id: number }>(
    'INSERT INTO design_asset_set (project_id, owner_id, owner_name) VALUES ($1,$2,$3) RETURNING id',
    [projectId, user.id, user.username]);
  return { id: Number(row!.id), state: 'draft', projectId };
}

/** 集内未删除资产 + 当前版本元数据（份数/合计/清单快照的唯一口径） */
async function activeAssetsOf(setId: number, db: Db = poolDb): Promise<Array<AssetRow & VersionMetaRow>> {
  return await db.query<AssetRow & VersionMetaRow>(
    'SELECT a.*, v.file_name, v.mime_type, v.size_bytes, v.sha256, v.uploaded_by, v.created_at AS version_created_at ' +
    'FROM design_asset a JOIN design_asset_version v ON v.asset_id = a.id AND v.version = a.current_version ' +
    'WHERE a.set_id = $1 AND NOT a.deleted ORDER BY a.name', [setId]);
}

function toAssetDto(a: AssetRow, v: VersionMetaRow): AssetDto {
  return {
    id: Number(a.id), name: a.name, purpose: a.purpose, version: Number(a.current_version),
    fileName: v.file_name, mime: v.mime_type, size: Number(v.size_bytes), sha256: v.sha256,
    uploadedBy: v.uploaded_by, uploadedAt: new Date(v.created_at).toISOString(),
  };
}

async function setStateOf(setId: number): Promise<{ id: number; count: number; totalBytes: number }> {
  const active = await activeAssetsOf(setId);
  return {
    id: setId, count: active.length,
    totalBytes: active.reduce((s, a) => s + Number(a.size_bytes), 0),
  };
}

/* ---------------- 上传 / 用途 / 删除（设计 §5.2/§5.3） ---------------- */

export async function uploadAsset(setId: number, user: UserDto, input: {
  name: string; purpose: AssetPurpose; contentBase64: string; sha256?: string;
}): Promise<{ asset: AssetDto; replaced: boolean; deduped: boolean; set: { id: number; count: number; totalBytes: number } }> {
  const set = await getSetRow(setId);
  await assertSetWriteAccess(set, user);

  const name = sanitizeAssetName(input.name);
  const bytes = decodeBase64(input.contentBase64, name);
  if (bytes.byteLength > MAX_FILE_BYTES) {
    throw new AssetInvalidError(`「${name}」超出大小限制（单份不超过 20MiB，当前 ${(bytes.byteLength / (1024 * 1024)).toFixed(2)}MiB）`,
      'ASSET_TOO_LARGE', name);
  }
  const mime = validateAssetContent(name, bytes);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (input.sha256 && input.sha256 !== sha256) {
    throw new AssetInvalidError(`「${name}」SHA-256 校验不一致（传输可能损坏，请重试）`, 'ASSET_SHA256_MISMATCH', name);
  }

  const active = await activeAssetsOf(setId);
  const existing = await queryOne<AssetRow & { cur_sha: string; cur_size: number }>(
    'SELECT a.*, v.sha256 AS cur_sha, v.size_bytes AS cur_size FROM design_asset a ' +
    'JOIN design_asset_version v ON v.asset_id = a.id AND v.version = a.current_version ' +
    'WHERE a.set_id = $1 AND a.name = $2', [setId, name]);

  // 幂等去重（D7）：同名 + 同 SHA（= 当前版本）→ 零写入返回既有版本（中断重试不重复关联/计量）
  if (existing && !existing.deleted && existing.cur_sha === sha256) {
    const v = await queryOne<VersionMetaRow>(
      'SELECT * FROM design_asset_version WHERE asset_id = $1 AND version = $2', [existing.id, existing.current_version]);
    return { asset: toAssetDto(existing, v!), replaced: false, deduped: true, set: await setStateOf(setId) };
  }

  const isNewAsset = !existing || existing.deleted;
  if (isNewAsset && active.length >= MAX_ASSET_COUNT) {
    throw new AssetInvalidError(`设计资料最多 ${MAX_ASSET_COUNT} 份（当前已 ${active.length} 份）`, 'ASSET_LIMIT_COUNT', name);
  }
  const activeTotal = active.reduce((s, a) => s + Number(a.size_bytes), 0);
  const newTotal = activeTotal - (existing && !existing.deleted ? Number(existing.cur_size) : 0) + bytes.byteLength;
  if (newTotal > MAX_TOTAL_BYTES) {
    throw new AssetInvalidError(`设计资料合计不能超过 50MiB（当前 ${(activeTotal / (1024 * 1024)).toFixed(2)}MiB，本份 ${(bytes.byteLength / (1024 * 1024)).toFixed(2)}MiB）`,
      'ASSET_LIMIT_TOTAL', name);
  }

  const asset = await withTx(async tx => {
    if (existing) {
      // 同名替换：新版本（旧版本行保留，历史证据不覆盖）；tombstone 资产同名重传 = 恢复 + 新版本
      const ver = Number(existing.current_version) + 1;
      await tx.exec(
        'INSERT INTO design_asset_version (asset_id, version, file_name, mime_type, size_bytes, sha256, content, uploaded_by) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
        [existing.id, ver, input.name.slice(0, 255), mime, bytes.byteLength, sha256, bytes, user.username]);
      const updated = await tx.queryOne<AssetRow>(
        'UPDATE design_asset SET current_version = $2, purpose = $3, deleted = false, updated_at = NOW() ' +
        'WHERE id = $1 RETURNING *', [existing.id, ver, input.purpose]);
      return updated!;
    }
    const inserted = await tx.queryOne<AssetRow>(
      'INSERT INTO design_asset (set_id, project_id, name, purpose, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [setId, set.project_id, name, input.purpose, user.username]);
    await tx.exec(
      'INSERT INTO design_asset_version (asset_id, version, file_name, mime_type, size_bytes, sha256, content, uploaded_by) ' +
      'VALUES ($1,1,$2,$3,$4,$5,$6,$7)',
      [inserted!.id, input.name.slice(0, 255), mime, bytes.byteLength, sha256, bytes, user.username]);
    return inserted!;
  });
  const v = await queryOne<VersionMetaRow>(
    'SELECT * FROM design_asset_version WHERE asset_id = $1 AND version = $2', [asset.id, asset.current_version]);
  return {
    asset: toAssetDto(asset, v!), replaced: !!existing && !existing.deleted, deduped: false,
    set: await setStateOf(setId),
  };
}

/** 用途标记修改（staged：保存需求时随清单固定） */
export async function patchAssetPurpose(setId: number, assetId: number, user: UserDto, purpose: AssetPurpose): Promise<AssetDto> {
  const set = await getSetRow(setId);
  await assertSetWriteAccess(set, user);
  const a = await queryOne<AssetRow>('SELECT * FROM design_asset WHERE id = $1 AND set_id = $2', [assetId, setId]);
  if (!a || a.deleted) throw new AdapterError('资料不存在或不属于该资料集');
  const updated = await queryOne<AssetRow>(
    'UPDATE design_asset SET purpose = $2, updated_at = NOW() WHERE id = $1 RETURNING *', [assetId, purpose]);
  const v = await queryOne<VersionMetaRow>(
    'SELECT * FROM design_asset_version WHERE asset_id = $1 AND version = $2', [assetId, updated!.current_version]);
  return toAssetDto(updated!, v!);
}

/** 删除：draft 集硬删（版本级联，释放额度）；bound 集 tombstone（当前清单不变，保存后剔除） */
export async function deleteAsset(setId: number, assetId: number, user: UserDto): Promise<{ hard: boolean }> {
  const set = await getSetRow(setId);
  await assertSetWriteAccess(set, user);
  const a = await queryOne<AssetRow>('SELECT * FROM design_asset WHERE id = $1 AND set_id = $2', [assetId, setId]);
  if (!a) throw new AdapterError('资料不存在或不属于该资料集');
  if (set.state === 'draft') {
    await exec('DELETE FROM design_asset WHERE id = $1', [assetId]);
    return { hard: true };
  }
  await exec('UPDATE design_asset SET deleted = true, updated_at = NOW() WHERE id = $1', [assetId]);
  return { hard: false };
}

/* ---------------- 清单固定（设计 §5.4） ---------------- */

function buildManifestItems(active: Array<AssetRow & VersionMetaRow>): AssetManifestItem[] {
  return active.map(a => ({
    assetId: Number(a.id), name: a.name, purpose: a.purpose, version: Number(a.current_version),
    fileName: a.file_name, mime: a.mime_type, size: Number(a.size_bytes), sha256: a.sha256,
  }));
}

async function latestManifestOf(requirementId: number, db: Db = poolDb): Promise<ManifestRow | undefined> {
  return await db.queryOne<ManifestRow>(
    'SELECT * FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1', [requirementId]);
}

/** 创建绑定（createRequirement 事务内调用）：预校验失败抛 422 → 整体回滚，需求不创建、set 保持 draft。
 *  返回清单信息供时间线事件 payload。 */
export async function bindSetAndPinFirstManifest(
  tx: Db, setId: number, requirementId: number, projectId: number, user: UserDto,
): Promise<{ manifestId: number; version: number; count: number; totalBytes: number }> {
  const set = await tx.queryOne<SetRow>('SELECT * FROM design_asset_set WHERE id = $1 FOR UPDATE', [setId]);
  if (!set) throw new AdapterError('资料集不存在');
  if (Number(set.project_id) !== projectId) throw new AdapterError('资料集不属于该项目');
  if (set.state !== 'draft') throw new AdapterError('资料集已绑定需求，不能重复使用');
  if (user.role !== 'admin' && Number(set.owner_id) !== user.id) throw new AdapterError('资料集由其他用户创建，不能绑定');
  const active = await activeAssetsOf(setId, tx);
  if (!active.length) throw new AdapterError('设计资料集为空，请上传至少一份文件或不带资料创建');
  await tx.exec(
    "UPDATE design_asset_set SET state = 'bound', requirement_id = $2, updated_at = NOW() WHERE id = $1",
    [setId, requirementId]);
  const items = buildManifestItems(active);
  const totalBytes = items.reduce((s, it) => s + it.size, 0);
  const m = await tx.queryOne<{ id: number }>(
    'INSERT INTO design_asset_manifest (set_id, requirement_id, version, items, total_bytes, pinned_by) ' +
    'VALUES ($1,$2,1,$3,$4,$5) RETURNING id',
    [setId, requirementId, JSON.stringify(items), totalBytes, user.username]);
  return { manifestId: Number(m!.id), version: 1, count: items.length, totalBytes };
}

/** REQ-2026-1724（D3，设计 §2.D3）：续轮绑定（continue-modify v2 事务内调用）——
 *  镜像 bindSetAndPinFirstManifest：set 须 draft + owner 本人/admin + 非空，预校验失败抛 422 → 整体回滚
 *  （轮次行不残留，set 保持 draft）。落 state='round_bound' + requirement_id + round_id，固定清单 v1
 *  （每轮一份，uniq_dam_round）。需求级 bound 集与 editLock 语义零改动；轮级清单/版本行不可变。 */
export async function bindSetAndPinRoundManifest(
  tx: Db, setId: number, roundId: number, requirementId: number, projectId: number,
  user: { id: number; username: string; role?: string },
): Promise<{ manifestId: number; version: number; count: number; totalBytes: number }> {
  const set = await tx.queryOne<SetRow>('SELECT * FROM design_asset_set WHERE id = $1 FOR UPDATE', [setId]);
  if (!set) throw new AdapterError('资料集不存在');
  if (Number(set.project_id) !== projectId) throw new AdapterError('资料集不属于该项目');
  if (set.state !== 'draft') throw new AdapterError('资料集已绑定，不能重复使用');
  if (user.role !== 'admin' && Number(set.owner_id) !== user.id) throw new AdapterError('资料集由其他用户创建，不能绑定');
  const active = await activeAssetsOf(setId, tx);
  if (!active.length) throw new AdapterError('设计资料集为空，请上传至少一份文件或不带资料提交');
  await tx.exec(
    "UPDATE design_asset_set SET state = 'round_bound', requirement_id = $2, round_id = $3, updated_at = NOW() WHERE id = $1",
    [setId, requirementId, roundId]);
  const items = buildManifestItems(active);
  const totalBytes = items.reduce((s, it) => s + it.size, 0);
  const m = await tx.queryOne<{ id: number }>(
    'INSERT INTO design_asset_manifest (set_id, requirement_id, version, items, total_bytes, pinned_by, round_id) ' +
    'VALUES ($1,$2,1,$3,$4,$5,$6) RETURNING id',
    [setId, requirementId, JSON.stringify(items), totalBytes, user.username, roundId]);
  return { manifestId: Number(m!.id), version: 1, count: items.length, totalBytes };
}

/** DEF-03：清单条目语义比较（逐字段）——Postgres JSONB 往返不保留对象键序，
 *  JSON.stringify 串比较恒不等，曾导致无差异保存也固定新版本。本函数为 pin 与 staged 差异的唯一口径。 */
function manifestItemChanged(old: AssetManifestItem, cur: AssetManifestItem): boolean {
  return old.assetId !== cur.assetId || old.version !== cur.version || old.sha256 !== cur.sha256
    || old.purpose !== cur.purpose || old.size !== cur.size || old.mime !== cur.mime || old.fileName !== cur.fileName;
}

/** 保存时固定清单（updateRequirement 事务内调用）：当前快照与最新清单有语义差异才 INSERT 新版本；
 *  无差异零写入、零事件。上传/删除/改用途本身不固定清单（「保存时固定」语义）。 */
export async function pinManifestIfChanged(
  requirementId: number, username: string, db: Db = poolDb,
): Promise<{ pinned: boolean; manifestId?: number; version?: number; added?: string[]; replaced?: string[]; removed?: string[] }> {
  const set = await db.queryOne<SetRow>(
    'SELECT * FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
  if (!set) return { pinned: false };
  const items = buildManifestItems(await activeAssetsOf(Number(set.id), db));
  const latest = await latestManifestOf(requirementId, db);
  // DEF-03：先算语义 diff（与时间线事件 payload 同口径），三类全空 → 零写入返回；
  // 不再使用 JSON.stringify 串比较（JSONB 键序往返问题）
  const oldByName = new Map((latest?.items ?? []).map(it => [it.name, it]));
  const newByName = new Map(items.map(it => [it.name, it]));
  const added: string[] = [], replaced: string[] = [], removed: string[] = [];
  for (const it of items) {
    const old = oldByName.get(it.name);
    if (!old) added.push(it.name);
    else if (manifestItemChanged(old, it)) replaced.push(it.name);
  }
  for (const old of latest?.items ?? []) if (!newByName.has(old.name)) removed.push(old.name);
  if (latest && !added.length && !replaced.length && !removed.length) return { pinned: false };
  const version = (latest ? Number(latest.version) : 0) + 1;
  const totalBytes = items.reduce((s, it) => s + it.size, 0);
  const m = await db.queryOne<{ id: number }>(
    'INSERT INTO design_asset_manifest (set_id, requirement_id, version, items, total_bytes, pinned_by) ' +
    'VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [set.id, requirementId, version, JSON.stringify(items), totalBytes, username]);
  return { pinned: true, manifestId: Number(m!.id), version, added, replaced, removed };
}

/** 入队绑定（enqueueRequirement 调用）：绑定当前最新清单；无清单 → NULL。
 *  失败重试（retryQueueEntry）不调用本函数——重试始终引用原清单（设计 §5.4/§7.3）。 */
export async function bindQueueManifest(requirementId: number, queueEntryId: number): Promise<void> {
  await exec(
    'UPDATE requirement_queue SET asset_manifest_id = ' +
    '(SELECT id FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1), ' +
    'updated_at = NOW() WHERE id = $2',
    [requirementId, queueEntryId]);
}

/* ---------------- 详情 DTO（设计 §5.6） ---------------- */

export async function getRequirementAssets(requirementId: number): Promise<RequirementAssetsDto | null> {
  const set = await queryOne<SetRow>('SELECT * FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
  if (!set) return null;
  const latest = await latestManifestOf(requirementId);
  const active = await activeAssetsOf(Number(set.id));

  // 固定清单 items + 版本行上传元数据（一次查询取集内全部版本元数据，内存按 assetId+version 命中）
  const versionMetas = await query<VersionMetaRow>(
    'SELECT v.* FROM design_asset_version v JOIN design_asset a ON a.id = v.asset_id WHERE a.set_id = $1', [set.id]);
  const metaOf = (assetId: number, version: number) =>
    versionMetas.find(v => Number(v.asset_id) === assetId && Number(v.version) === version);
  const items: AssetItemDto[] = (latest?.items ?? []).map(it => {
    const v = metaOf(it.assetId, it.version);
    return {
      assetId: it.assetId, name: it.name, purpose: it.purpose, version: it.version,
      fileName: it.fileName, mime: it.mime, size: it.size, sha256: it.sha256,
      uploadedBy: v?.uploaded_by ?? '', uploadedAt: v ? new Date(v.created_at).toISOString() : '',
    };
  });
  const current: AssetCurrentDto[] = active.map(a => ({
    assetId: Number(a.id), name: a.name, purpose: a.purpose, version: Number(a.current_version),
    size: Number(a.size_bytes), sha256: a.sha256, deleted: false,
  }));

  // staged 差异（当前快照 vs 最新固定清单）
  const pinnedByName = new Map((latest?.items ?? []).map(it => [it.name, it]));
  const currentByName = new Map(current.map(it => [it.name, it]));
  const added: string[] = [], replaced: string[] = [], removed: string[] = [];
  for (const it of current) {
    const old = pinnedByName.get(it.name);
    if (!old) added.push(it.name);
    else if (old.version !== it.version || old.sha256 !== it.sha256 || old.purpose !== it.purpose) replaced.push(it.name);
  }
  for (const old of latest?.items ?? []) if (!currentByName.has(old.name)) removed.push(old.name);

  // 读取情况：每个绑定了清单的团队执行（执行历史快照清单左联回执；无回执 → unread 派生）
  const execs = await query<{ task_id: string; attempt: number; sent_at: string | null; asset_manifest_id: number }>(
    "SELECT task_id, attempt, sent_at, asset_manifest_id FROM requirement_execution " +
    "WHERE requirement_id = $1 AND channel = 'team' AND asset_manifest_id IS NOT NULL ORDER BY id", [requirementId]);
  const reads: AssetReadExecDto[] = [];
  for (const ex of execs) {
    const m = await queryOne<ManifestRow>('SELECT * FROM design_asset_manifest WHERE id = $1', [ex.asset_manifest_id]);
    if (!m) continue; // 清单极端删除（SET NULL 已兜底大部分）：跳过不展示
    const rows = await query<ReadRow>('SELECT * FROM design_asset_read WHERE task_id = $1', [ex.task_id]);
    const byName = new Map(rows.map(r => [r.asset_name, r]));
    reads.push({
      taskId: ex.task_id, attempt: Number(ex.attempt),
      sentAt: ex.sent_at ? new Date(ex.sent_at).toISOString() : null,
      manifestId: Number(m.id), manifestVersion: Number(m.version),
      items: m.items.map(it => {
        const r = byName.get(it.name);
        if (!r) {
          return {
            name: it.name, version: it.version, status: 'unread' as const,
            sha256Match: null, versionMatch: null, readAt: null, reason: null, evidence: null,
          };
        }
        return {
          name: it.name, version: Number(r.asset_version),
          status: r.status === 'read' ? 'read' as const : 'failed' as const,
          sha256Match: r.sha256_match, versionMatch: r.version_match,
          readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
          reason: r.reason, evidence: r.evidence,
        };
      }),
    });
  }

  return {
    setId: Number(set.id),
    manifest: latest ? {
      id: Number(latest.id), version: Number(latest.version),
      pinnedAt: new Date(latest.created_at).toISOString(), pinnedBy: latest.pinned_by,
      totalBytes: Number(latest.total_bytes),
    } : null,
    items, current,
    staged: { changed: added.length + replaced.length + removed.length > 0, added, replaced, removed },
    reads,
  };
}

/* ---------------- 下载 / 预览（设计 §5.5） ---------------- */

export async function getAssetContentForDownload(
  requirementId: number, assetId: number, version: number | undefined, disposition: 'attachment' | 'inline',
  /** REQ-2026-1724（D8）：可选轮次号——命中轮级集解析（归属校验 轮→需求→项目）；缺省仍解析需求级 bound 集 */
  roundNo?: number,
): Promise<{ bytes: Buffer; mime: string; fileName: string; size: number }> {
  let set: SetRow | undefined;
  if (roundNo != null) {
    // 轮 → 快照 assetManifestId → 清单 → 集；任一环节不匹配 → 404（跨集/跨轮不泄露存在性）
    const round = await queryOne<{ id: number; input_snapshot: { assetManifestId?: unknown } | null }>(
      'SELECT id, input_snapshot FROM requirement_execution_round WHERE requirement_id = $1 AND round_no = $2',
      [requirementId, roundNo]);
    if (!round) throw notFound('资料不存在');
    const mid = Number(round.input_snapshot?.assetManifestId);
    if (!Number.isInteger(mid) || mid <= 0) throw notFound('资料不存在');
    const m = await queryOne<ManifestRow>('SELECT * FROM design_asset_manifest WHERE id = $1', [mid]);
    if (!m || Number(m.requirement_id) !== requirementId || m.round_id == null || Number(m.round_id) !== Number(round.id)) {
      throw notFound('资料不存在');
    }
    set = await queryOne<SetRow>('SELECT * FROM design_asset_set WHERE id = $1', [m.set_id]);
    if (!set || Number(set.requirement_id) !== requirementId || Number(set.round_id) !== Number(round.id)) {
      throw notFound('资料不存在');
    }
  } else {
    set = await queryOne<SetRow>('SELECT * FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
  }
  if (!set) throw notFound('资料不存在');
  const a = await queryOne<AssetRow>('SELECT * FROM design_asset WHERE id = $1 AND set_id = $2', [assetId, set.id]);
  if (!a) throw notFound('资料不存在'); // 跨集访问 404，不泄露存在性
  const ver = version ?? Number(a.current_version);
  const v = await queryOne<VersionMetaRow & { content: Buffer }>(
    'SELECT * FROM design_asset_version WHERE asset_id = $1 AND version = $2', [assetId, ver]);
  if (!v) throw notFound('资料版本不存在');
  if (disposition === 'inline' && !PREVIEWABLE_MIMES.has(v.mime_type)) {
    throw new AdapterError('该类型仅支持下载，不支持内联预览');
  }
  return { bytes: v.content, mime: v.mime_type, fileName: v.file_name, size: Number(v.size_bytes) };
}

/* ---------------- 派发支持（设计 §7.1） ---------------- */

/** 派发加载：清单 + 各版本字节（上传任务文件空间用） */
export async function loadManifestForDispatch(manifestId: number): Promise<{
  manifest: { id: number; version: number; totalBytes: number; items: AssetManifestItem[] };
  files: Array<{ name: string; mime: string; bytes: Buffer; sha256: string; version: number }>;
}> {
  const m = await queryOne<ManifestRow>('SELECT * FROM design_asset_manifest WHERE id = $1', [manifestId]);
  if (!m) throw new AdapterError('资料清单不存在，无法派发设计资料');
  const files: Array<{ name: string; mime: string; bytes: Buffer; sha256: string; version: number }> = [];
  for (const it of m.items) {
    const v = await queryOne<{ content: Buffer }>(
      'SELECT content FROM design_asset_version WHERE asset_id = $1 AND version = $2', [it.assetId, it.version]);
    if (!v) throw new AdapterError(`资料「${it.name}」v${it.version} 字节缺失，无法派发`);
    files.push({ name: it.name, mime: it.mime, bytes: v.content, sha256: it.sha256, version: it.version });
  }
  return {
    manifest: { id: Number(m.id), version: Number(m.version), totalBytes: Number(m.total_bytes), items: m.items },
    files,
  };
}

/** 回执解析用：仅清单 items（不读字节）；清单不存在返回 null（调用方跳过） */
export async function loadManifestItems(manifestId: number): Promise<{ id: number; items: AssetManifestItem[] } | null> {
  const m = await queryOne<ManifestRow>('SELECT * FROM design_asset_manifest WHERE id = $1', [manifestId]);
  if (!m) return null;
  return { id: Number(m.id), items: m.items };
}

/** 任务文件远端路径（派发上传与 TL 读取指引同口径） */
export function assetRemotePath(name: string): string {
  return ASSET_REMOTE_DIR + name;
}

/* ---------------- TL 回执落库（设计 §8.3/§8.4） ---------------- */

/** 回执 upsert：事件通道 last-wins（调用方按事件 createdAt 升序处理）；结果兜底只补缺（DO NOTHING）。
 *  sha256_match/version_match 服务端确定性复算；返回 changed 供边沿事件判定与计数。 */
export async function upsertAssetReads(input: {
  requirementId: number; projectId: number; taskId: string; manifestId: number;
  items: AssetManifestItem[]; entries: AssetReadEntry[]; source: 'event' | 'result';
}): Promise<{ changed: boolean; read: number; failed: number; unread: number }> {
  const { requirementId, projectId, taskId, manifestId, items, entries, source } = input;
  const byName = new Map(items.map(it => [it.name, it]));
  // DEF-05：批内同名仅保留时间序最末条目（输入按 createdAt 升序，后者覆盖前者）——
  // 重放含 failed→read 历史时避免中间态翻转落库、误触发边沿事件（last-wins 终态语义）
  const latestPerName = new Map<string, AssetReadEntry>();
  for (const e of entries) latestPerName.set(e.name, e);
  const finalEntries = [...latestPerName.values()];
  const before = await query<ReadRow>('SELECT * FROM design_asset_read WHERE task_id = $1', [taskId]);
  const beforeByName = new Map(before.map(r => [r.asset_name, r]));
  let changed = false;
  for (const e of finalEntries) {
    const it = byName.get(e.name);
    if (!it) continue; // 未知名称跳过（防注入/串单，解析层已过滤，此处纵深防御）
    const sha256Match = e.sha256 ? e.sha256 === it.sha256 : null;
    const versionMatch = e.version === it.version;
    const prev = beforeByName.get(e.name);
    const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);
    const isChanged = !prev
      || prev.status !== e.status || prev.asset_version !== e.version
      || (prev.sha256_actual ?? null) !== (e.sha256 ?? null)
      || iso(prev.read_at) !== iso(e.readAt)
      || (prev.reason ?? null) !== (e.reason ?? null) || (prev.evidence ?? null) !== (e.evidence ?? null);
    const n = await exec(
      'INSERT INTO design_asset_read ' +
      '(requirement_id, project_id, task_id, manifest_id, asset_name, asset_version, sha256_expected, sha256_actual, ' +
      ' sha256_match, version_match, status, reason, evidence, read_at, source) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) ' +
      (source === 'event'
        ? 'ON CONFLICT ON CONSTRAINT uniq_dar DO UPDATE SET ' +
          'asset_version = EXCLUDED.asset_version, sha256_actual = EXCLUDED.sha256_actual, ' +
          'sha256_match = EXCLUDED.sha256_match, version_match = EXCLUDED.version_match, ' +
          'status = EXCLUDED.status, reason = EXCLUDED.reason, evidence = EXCLUDED.evidence, ' +
          'read_at = EXCLUDED.read_at, source = EXCLUDED.source, updated_at = NOW()'
        : 'ON CONFLICT ON CONSTRAINT uniq_dar DO NOTHING'),
      [requirementId, projectId, taskId, manifestId, e.name, e.version, it.sha256, e.sha256,
        sha256Match, versionMatch, e.status, e.reason, e.evidence, e.readAt, source]);
    if (source === 'result' ? n > 0 : isChanged) changed = true;
  }
  const counts = await query<{ status: string; n: number }>(
    'SELECT status, COUNT(*)::int AS n FROM design_asset_read WHERE task_id = $1 GROUP BY status', [taskId]);
  const read = Number(counts.find(c => c.status === 'read')?.n ?? 0);
  const failed = Number(counts.find(c => c.status === 'failed')?.n ?? 0);
  return { changed, read, failed, unread: Math.max(0, items.length - read - failed) };
}

/* ---------------- 暂存清理（设计 D8/§7.4） ---------------- */

/** 清理未绑定的过期 draft 集（级联删资产/版本）；bound 集永不清理。返回删除行数。 */
export async function purgeExpiredDraftSets(): Promise<number> {
  return await exec(
    "DELETE FROM design_asset_set WHERE state = 'draft' AND updated_at < NOW() - ($1 || ' milliseconds')::interval",
    [DRAFT_SET_TTL_MS]);
}
