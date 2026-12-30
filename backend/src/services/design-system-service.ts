import { query, queryOne, exec, withTx } from '../db/pool';
import { AdapterError } from '../domain/ports';
import type { UserDto } from './user-service';
import {
  MAX_DS_ZIP_BYTES, DS_PREVIEWABLE_MIMES, DsZipError,
  inspectDesignSystemZip, extractUsableFiles, extractSingleFile, sha256Hex,
  type DsInventory, type DsInventoryFile, type DsUsableFile,
} from './design-system-zip';
import {
  DS_REMOTE_DIR, DS_INVENTORY_NAME, type DsReadEntry,
} from './design-system-receipt';

/**
 * 项目级设计规范服务（REQ-2026-1513 / DTC-02，设计 docs/design/2026-12-14-req-2026-1513-design-system.md）。
 * 每项目一个规范（design_system）→ 不可变版本（原始 ZIP BYTEA + inventory JSONB）→
 * 需求保存时锁定版本 ID + 摘要快照 → 队列绑定/派发注入 → TL 读取回执（事件 last-wins / 结果补缺）。
 * 分层纪律：路由做项目门禁（requireProjectRole），本服务做归属/状态/语义校验；
 * 字节全程内存流转，不落盘、不日志内容；操作人存用户名快照（无 app_user 外键，DTC-01 同纪律）。
 * DTC-01 design_asset_* 表与清单语义零触碰（设计 §10.2）。
 */

/* ---------------- 行类型与 DTO ---------------- */

interface SystemRow {
  id: number; project_id: number; name: string; description: string;
  state: string; default_version_id: number | null;
  created_by: string; updated_by: string; created_at: string; updated_at: string;
}
interface VersionMetaRow {
  id: number; system_id: number; project_id: number; version_label: string; description: string;
  zip_name: string; zip_size: number; zip_sha256: string; file_count: number; ignored_count: number;
  total_expanded_bytes: number; inventory: DsInventory; uploaded_by: string; created_at: string;
}
interface VersionRow extends VersionMetaRow { content: Buffer }
interface DsEventRow {
  id: number; system_id: number; project_id: number; kind: string; actor_name: string;
  version_id: number | null; detail: Record<string, unknown>; created_at: string;
}
interface DsReadRow {
  id: number; requirement_id: number; project_id: number; task_id: string;
  version_id: number | null; file_path: string;
  sha256_expected: string; sha256_actual: string | null; sha256_match: boolean | null;
  status: string; reason: string | null; evidence: string | null;
  read_at: string | null; source: string; created_at: string; updated_at: string;
}

/** 规范概要 DTO（设计 §5.1） */
export interface DesignSystemDto {
  id: number; name: string; description: string; state: string;
  defaultVersionId: number | null; defaultVersionLabel: string | null; versionCount: number;
  createdBy: string; createdAt: string; updatedBy: string; updatedAt: string;
}
/** 版本 DTO（历史列表不含 inventory/字节；详情含完整校验结果） */
export interface DesignSystemVersionDto {
  id: number; versionLabel: string; description: string;
  zipName: string; zipSize: number; zipSha256: string;
  fileCount: number; ignoredCount: number; totalExpandedBytes: number;
  isDefault: boolean; uploadedBy: string; uploadedAt: string;
  inventory?: DsInventory;
}
export interface DesignSystemEventDto {
  id: number; kind: string; actorName: string;
  versionId: number | null; versionLabel: string | null;
  detail: Record<string, unknown>; createdAt: string;
}

/** 需求锁定快照（requirement.design_system_snapshot JSONB 形态，设计 §5.4） */
export interface DsLockSnapshot {
  versionId: number; versionLabel: string; systemId: number; systemName: string;
  zipSha256: string; zipSize: number; fileCount: number; files: DsInventoryFile[];
  lockedBy: string; lockedAt: string;
}
export interface DsReadItemDto {
  path: string; status: 'read' | 'failed' | 'unread';
  sha256Match: boolean | null; readAt: string | null; reason: string | null; evidence: string | null;
}
export interface DsReadExecDto {
  taskId: string; attempt: number; sentAt: string | null;
  versionId: number; versionLabel: string; items: DsReadItemDto[];
}
/** 需求详情 DTO designSystem（additive；未锁定 null，设计 §5.5） */
export interface RequirementDesignSystemDto {
  versionId: number; versionLabel: string; systemId: number; systemName: string;
  zipSha256: string; zipSize: number; fileCount: number; files: DsInventoryFile[];
  lockedBy: string; lockedAt: string;
  systemState: string;
  currentDefaultVersionId: number | null; currentDefaultVersionLabel: string | null;
  defaultChanged: boolean;
  reads: DsReadExecDto[];
}

/** 404 语义错误（Fastify 4xx statusCode 透传通道，先例 design-asset-service notFound）：不泄露跨项目存在性 */
function notFound(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 404 });
}

const iso = (v: string | Date | null | undefined) => (v ? new Date(v).toISOString() : null);

/* ---------------- 规范概要 / 管理动作（设计 §5.1/§5.3） ---------------- */

export async function getSystem(projectId: number): Promise<DesignSystemDto | null> {
  const s = await queryOne<SystemRow>('SELECT * FROM design_system WHERE project_id = $1', [projectId]);
  if (!s) return null;
  const [cnt, def] = await Promise.all([
    queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM design_system_version WHERE system_id = $1', [s.id]),
    s.default_version_id != null
      ? queryOne<{ version_label: string }>('SELECT version_label FROM design_system_version WHERE id = $1', [s.default_version_id])
      : Promise.resolve(undefined),
  ]);
  return {
    id: Number(s.id), name: s.name, description: s.description, state: s.state,
    defaultVersionId: s.default_version_id != null ? Number(s.default_version_id) : null,
    defaultVersionLabel: def?.version_label ?? null,
    versionCount: Number(cnt?.n ?? 0),
    createdBy: s.created_by, createdAt: new Date(s.created_at).toISOString(),
    updatedBy: s.updated_by, updatedAt: new Date(s.updated_at).toISOString(),
  };
}

/** 管理动作合一（manager 门禁在路由层）：改信息/设默认/停用/启用；逐变更写审计；显式 updated_at/updated_by。
 *  默认切换/停用只改指针与 state，不触碰任何已锁定需求（设计 D8）。 */
export async function patchSystem(projectId: number, user: UserDto, patch: {
  name?: string; description?: string; state?: 'active' | 'disabled'; defaultVersionId?: number;
}): Promise<DesignSystemDto> {
  const s = await queryOne<SystemRow>('SELECT * FROM design_system WHERE project_id = $1', [projectId]);
  if (!s) throw new AdapterError('本项目尚未配置设计规范');
  const sets: string[] = [];
  const params: unknown[] = [];
  const events: Array<{ kind: string; versionId: number | null; detail: Record<string, unknown> }> = [];
  const metaDetail: Record<string, unknown> = {};
  if (patch.name !== undefined && patch.name !== s.name) {
    params.push(patch.name); sets.push(`name = $${params.length}`);
    metaDetail.name = { from: s.name, to: patch.name };
  }
  if (patch.description !== undefined && patch.description !== s.description) {
    params.push(patch.description); sets.push(`description = $${params.length}`);
    metaDetail.description = { from: s.description, to: patch.description };
  }
  if (Object.keys(metaDetail).length) events.push({ kind: 'meta_changed', versionId: null, detail: metaDetail });
  if (patch.state !== undefined && patch.state !== s.state) {
    params.push(patch.state); sets.push(`state = $${params.length}`);
    events.push({ kind: 'state_changed', versionId: null, detail: { from: s.state, to: patch.state } });
  }
  if (patch.defaultVersionId !== undefined && Number(s.default_version_id) !== patch.defaultVersionId) {
    const v = await queryOne<{ id: number; version_label: string }>(
      'SELECT id, version_label FROM design_system_version WHERE id = $1 AND system_id = $2',
      [patch.defaultVersionId, s.id]);
    if (!v) throw new AdapterError('版本不属于本项目设计规范');
    const fromLabel = s.default_version_id != null
      ? (await queryOne<{ version_label: string }>('SELECT version_label FROM design_system_version WHERE id = $1', [s.default_version_id]))?.version_label ?? null
      : null;
    params.push(patch.defaultVersionId); sets.push(`default_version_id = $${params.length}`);
    events.push({
      kind: 'default_changed', versionId: Number(v.id),
      detail: {
        fromVersionId: s.default_version_id != null ? Number(s.default_version_id) : null,
        toVersionId: Number(v.id), fromLabel, toLabel: v.version_label,
      },
    });
  }
  if (!sets.length) return (await getSystem(projectId))!; // 无实际变更：零写入零事件
  params.push(user.username, s.id);
  await exec(
    `UPDATE design_system SET ${sets.join(', ')}, updated_by = $${params.length - 1}, updated_at = NOW() WHERE id = $${params.length}`,
    params);
  for (const ev of events) {
    await exec(
      'INSERT INTO design_system_event (system_id, project_id, kind, actor_name, version_id, detail) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
      [s.id, projectId, ev.kind, user.username, ev.versionId, JSON.stringify(ev.detail)]);
  }
  return (await getSystem(projectId))!;
}

/* ---------------- 上传（设计 §5.2，校验同步于请求，失败不落库不动默认） ---------------- */

/** 裸 base64 字符集（标准字母表 + 可选尾部填充；拒绝 data: 前缀/空白/换行，DTC-01 先例） */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function decodeDsBase64(b64: string): Buffer {
  if (!BASE64_RE.test(b64) || b64.length % 4 !== 0) {
    throw new DsZipError('规范包数据无效（须为裸 base64，不含 data: 前缀）', 'DS_CONTENT_INVALID');
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength === 0) throw new DsZipError('规范包内容为空', 'DS_CONTENT_INVALID');
  return bytes;
}

/** 原始文件名净化（仅展示用）：取最后路径段、去控制字符与分隔符、≤255；缺省回落 */
function sanitizeZipName(raw: string | undefined): string {
  const base = (raw ?? '').trim().split(/[\\/]/).pop() ?? '';
  const clean = base.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 255);
  return clean || 'design-system.zip';
}

export async function uploadVersion(projectId: number, user: UserDto, input: {
  versionLabel: string; name?: string; description?: string;
  contentBase64: string; sha256?: string; fileName?: string;
}): Promise<{ version: DesignSystemVersionDto; system: DesignSystemDto; validation: { passed: true } }> {
  // 先授权后业务（路由 manager 门禁已先行）：状态/名称/查重 → 解码 → ZIP 安全校验 → 落库
  const sys = await queryOne<SystemRow>('SELECT * FROM design_system WHERE project_id = $1', [projectId]);
  if (sys && sys.state === 'disabled') throw new AdapterError('设计规范已停用，请先启用后再上传新版本');
  if (!sys && !input.name) throw new AdapterError('首次上传须填写规范名称');
  if (sys) {
    const dup = await queryOne<{ id: number }>(
      'SELECT id FROM design_system_version WHERE system_id = $1 AND version_label = $2', [sys.id, input.versionLabel]);
    if (dup) throw new AdapterError(`版本号 ${input.versionLabel} 已存在，不可覆盖；请换一个版本号（可在版本历史查看已上传版本）`);
  }
  const bytes = decodeDsBase64(input.contentBase64);
  if (bytes.byteLength > MAX_DS_ZIP_BYTES) {
    throw new DsZipError(`规范包不能超过 20MiB（实际 ${(bytes.byteLength / (1024 * 1024)).toFixed(1)}MiB）`, 'DS_ZIP_TOO_LARGE');
  }
  const inspection = inspectDesignSystemZip(bytes); // DsZipError → 路由 400 结构化；失败不落库
  const zipSha256 = sha256Hex(bytes);
  if (input.sha256 && input.sha256 !== zipSha256) {
    throw new DsZipError('上传内容与客户端 SHA-256 不符（传输损坏），请重试', 'DS_SHA256_MISMATCH');
  }
  const zipName = sanitizeZipName(input.fileName);
  const inv = inspection.inventory;
  const out = await withTx(async tx => {
    let systemId: number;
    let created = false;
    if (!sys) {
      const s = await tx.queryOne<{ id: number }>(
        'INSERT INTO design_system (project_id, name, created_by, updated_by) VALUES ($1,$2,$3,$3) RETURNING id',
        [projectId, input.name!, user.username]);
      systemId = Number(s!.id);
      created = true;
    } else {
      systemId = Number(sys.id);
    }
    let v: { id: number } | undefined;
    try {
      v = await tx.queryOne<{ id: number }>(
        'INSERT INTO design_system_version (system_id, project_id, version_label, description, zip_name, zip_size, ' +
        'zip_sha256, file_count, ignored_count, total_expanded_bytes, inventory, content, uploaded_by) ' +
        'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13) RETURNING id',
        [systemId, projectId, input.versionLabel, input.description ?? '', zipName, bytes.byteLength,
          zipSha256, inv.stats.usableCount, inv.stats.ignoredCount, inv.stats.totalExpandedBytes,
          JSON.stringify(inv), bytes, user.username]);
    } catch (e) {
      // 并发上传同版本号：唯一约束兜底（预查之外的竞态窗口）
      if ((e as { code?: string }).code === '23505') {
        throw new AdapterError(`版本号 ${input.versionLabel} 已存在，不可覆盖；请换一个版本号（可在版本历史查看已上传版本）`);
      }
      throw e;
    }
    const versionId = Number(v!.id);
    if (created) {
      // 首个版本自动设为默认（设计 S5）；后续上传不自动改默认
      await tx.exec(
        'UPDATE design_system SET default_version_id = $2, updated_by = $3, updated_at = NOW() WHERE id = $1',
        [systemId, versionId, user.username]);
      await tx.exec(
        'INSERT INTO design_system_event (system_id, project_id, kind, actor_name, detail) VALUES ($1,$2,$3,$4,$5::jsonb)',
        [systemId, projectId, 'created', user.username, JSON.stringify({ name: input.name })]);
      await tx.exec(
        'INSERT INTO design_system_event (system_id, project_id, kind, actor_name, version_id, detail) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
        [systemId, projectId, 'default_changed', user.username, versionId,
          JSON.stringify({ fromVersionId: null, toVersionId: versionId, fromLabel: null, toLabel: input.versionLabel })]);
    }
    await tx.exec(
      'INSERT INTO design_system_event (system_id, project_id, kind, actor_name, version_id, detail) VALUES ($1,$2,$3,$4,$5,$6::jsonb)',
      [systemId, projectId, 'version_uploaded', user.username, versionId,
        JSON.stringify({ versionLabel: input.versionLabel, zipSha256, zipSize: bytes.byteLength, fileCount: inv.stats.usableCount, ignoredCount: inv.stats.ignoredCount })]);
    return { versionId };
  });
  const version = await versionDto(out.versionId, true);
  return { version: version!, system: (await getSystem(projectId))!, validation: { passed: true } };
}

/* ---------------- 版本历史 / 详情 / 下载（设计 §5.1/§5.6） ---------------- */

async function versionDto(versionId: number, withInventory: boolean): Promise<DesignSystemVersionDto | null> {
  const v = await queryOne<VersionMetaRow>('SELECT * FROM design_system_version WHERE id = $1', [versionId]);
  if (!v) return null;
  const s = await queryOne<SystemRow>('SELECT * FROM design_system WHERE id = $1', [v.system_id]);
  const dto: DesignSystemVersionDto = {
    id: Number(v.id), versionLabel: v.version_label, description: v.description,
    zipName: v.zip_name, zipSize: Number(v.zip_size), zipSha256: v.zip_sha256,
    fileCount: Number(v.file_count), ignoredCount: Number(v.ignored_count),
    totalExpandedBytes: Number(v.total_expanded_bytes),
    isDefault: s?.default_version_id != null && Number(s.default_version_id) === Number(v.id),
    uploadedBy: v.uploaded_by, uploadedAt: new Date(v.created_at).toISOString(),
  };
  if (withInventory) dto.inventory = v.inventory;
  return dto;
}

export async function listVersions(projectId: number): Promise<DesignSystemVersionDto[]> {
  const s = await queryOne<SystemRow>('SELECT * FROM design_system WHERE project_id = $1', [projectId]);
  if (!s) return [];
  const rows = await query<VersionMetaRow>(
    'SELECT * FROM design_system_version WHERE system_id = $1 ORDER BY id DESC', [s.id]);
  return rows.map(v => ({
    id: Number(v.id), versionLabel: v.version_label, description: v.description,
    zipName: v.zip_name, zipSize: Number(v.zip_size), zipSha256: v.zip_sha256,
    fileCount: Number(v.file_count), ignoredCount: Number(v.ignored_count),
    totalExpandedBytes: Number(v.total_expanded_bytes),
    isDefault: s.default_version_id != null && Number(s.default_version_id) === Number(v.id),
    uploadedBy: v.uploaded_by, uploadedAt: new Date(v.created_at).toISOString(),
  }));
}

/** 版本归属校验（跨项目 404 不泄露存在性）；withContent 控制是否读字节 */
async function requireVersion(projectId: number, versionId: number, withContent: boolean): Promise<VersionRow | VersionMetaRow> {
  const v = withContent
    ? await queryOne<VersionRow>('SELECT * FROM design_system_version WHERE id = $1', [versionId])
    : await queryOne<VersionMetaRow>(
      'SELECT id, system_id, project_id, version_label, description, zip_name, zip_size, zip_sha256, ' +
      'file_count, ignored_count, total_expanded_bytes, inventory, uploaded_by, created_at ' +
      'FROM design_system_version WHERE id = $1', [versionId]);
  if (!v || Number(v.project_id) !== projectId) throw notFound('设计规范版本不存在');
  return v;
}

export async function getVersionDetail(projectId: number, versionId: number): Promise<DesignSystemVersionDto> {
  await requireVersion(projectId, versionId, false);
  return (await versionDto(versionId, true))!;
}

export async function getVersionZip(projectId: number, versionId: number): Promise<{ bytes: Buffer; fileName: string }> {
  const v = await requireVersion(projectId, versionId, true) as VersionRow;
  return { bytes: v.content, fileName: v.zip_name };
}

/** 单文件下载/预览：内存重提取 + sha256 与 inventory 比对；inline 仅限已验证位图 */
export async function getVersionFile(
  projectId: number, versionId: number, path: string, disposition: 'attachment' | 'inline',
): Promise<{ bytes: Buffer; mime: string; fileName: string; size: number }> {
  const v = await requireVersion(projectId, versionId, true) as VersionRow;
  if (!v.inventory.files.some(f => f.path === path)) throw notFound('文件不在该版本的可用清单内');
  let f: DsUsableFile;
  try {
    f = extractSingleFile(v.content, v.inventory, path);
  } catch (e) {
    if (e instanceof DsZipError) throw new AdapterError(`文件校验失败：${e.message}`);
    throw e;
  }
  if (disposition === 'inline' && !DS_PREVIEWABLE_MIMES.has(f.mime)) {
    throw new AdapterError('该类型仅支持下载，不支持内联预览');
  }
  return { bytes: f.bytes, mime: f.mime, fileName: path.slice(path.lastIndexOf('/') + 1), size: f.size };
}

export async function listEvents(projectId: number, limit: number): Promise<DesignSystemEventDto[]> {
  const rows = await query<DsEventRow & { version_label: string | null }>(
    'SELECT e.*, v.version_label FROM design_system_event e ' +
    'LEFT JOIN design_system_version v ON v.id = e.version_id ' +
    'WHERE e.project_id = $1 ORDER BY e.id DESC LIMIT $2', [projectId, Math.min(Math.max(limit, 1), 100)]);
  return rows.map(r => ({
    id: Number(r.id), kind: r.kind, actorName: r.actor_name,
    versionId: r.version_id != null ? Number(r.version_id) : null,
    versionLabel: r.version_label ?? null,
    detail: r.detail, createdAt: new Date(r.created_at).toISOString(),
  }));
}
/* ---------------- 需求锁定支持（设计 §5.4/§7.4，requirement-service 调用） ---------------- */

/** 锁定预校验元数据：版本必须属于路径项目（跨项目 404 不泄露存在性）。
 *  systemState 由调用方裁决：新选择须 active；保持原锁定即使停用也允许（设计 S2）。 */
export async function resolveLockMeta(projectId: number, versionId: number): Promise<{
  versionId: number; versionLabel: string; systemId: number; systemName: string; systemState: string;
  zipSha256: string; zipSize: number; fileCount: number; files: DsInventoryFile[];
}> {
  const v = await queryOne<VersionMetaRow & { system_name: string; system_state: string }>(
    'SELECT v.id, v.version_label, v.system_id, v.zip_sha256, v.zip_size, v.file_count, v.inventory, ' +
    's.name AS system_name, s.state AS system_state ' +
    'FROM design_system_version v JOIN design_system s ON s.id = v.system_id ' +
    'WHERE v.id = $1 AND v.project_id = $2', [versionId, projectId]);
  if (!v) throw notFound('设计规范版本不存在');
  return {
    versionId: Number(v.id), versionLabel: v.version_label, systemId: Number(v.system_id),
    systemName: v.system_name, systemState: v.system_state,
    zipSha256: v.zip_sha256, zipSize: Number(v.zip_size), fileCount: Number(v.file_count),
    files: v.inventory.files,
  };
}

/** 保存时锁定快照（版本 ID + 摘要 + 文件清单 + 锁定人/时间；不可变版本来源，设计 §5.4） */
export function buildLockSnapshot(meta: Awaited<ReturnType<typeof resolveLockMeta>>, username: string): DsLockSnapshot {
  return {
    versionId: meta.versionId, versionLabel: meta.versionLabel, systemId: meta.systemId,
    systemName: meta.systemName, zipSha256: meta.zipSha256, zipSize: meta.zipSize,
    fileCount: meta.fileCount, files: meta.files,
    lockedBy: username, lockedAt: new Date().toISOString(),
  };
}

/** 入队绑定（enqueueRequirement 调用，TL 派发口径）：绑定需求行当前锁定版本；
 *  失败重试（retryQueueEntry）不调用本函数——重试始终沿用原绑定；
 *  cancelled 复用重入队在此重绑需求锁（锁仅经显式编辑改变，不会静默升级，设计 §7.4）。 */
export async function bindQueueDesignSystem(requirementId: number, queueEntryId: number): Promise<void> {
  await exec(
    'UPDATE requirement_queue SET design_system_version_id = ' +
    '(SELECT design_system_version_id FROM requirement WHERE id = $1), ' +
    'updated_at = NOW() WHERE id = $2',
    [requirementId, queueEntryId]);
}

/* ---------------- 派发支持（设计 §7.1） ---------------- */

/** 派发加载：版本元数据 + 从原始 ZIP 内存重提取全部可用文件（逐份 sha256 与 inventory 比对）。
 *  忽略项（含脚本）绝不返回（分发侧红线，设计 D6）；校验失败 → AdapterError 走队列既有 failed 路径。 */
export async function loadVersionForDispatch(versionId: number): Promise<{
  version: {
    id: number; versionLabel: string; systemName: string; zipSha256: string; zipSize: number;
    fileCount: number; totalExpandedBytes: number; files: DsInventoryFile[];
  };
  files: DsUsableFile[];
  inventory: DsInventory;
}> {
  const v = await queryOne<VersionRow & { system_name: string }>(
    'SELECT v.*, s.name AS system_name FROM design_system_version v ' +
    'JOIN design_system s ON s.id = v.system_id WHERE v.id = $1', [versionId]);
  if (!v) throw new AdapterError('设计规范版本不存在，无法派发设计规范');
  let files: DsUsableFile[];
  try {
    files = extractUsableFiles(v.content, v.inventory);
  } catch (e) {
    throw new AdapterError(`设计规范包校验失败，派发中止：${e instanceof Error ? e.message : String(e)}`);
  }
  return {
    version: {
      id: Number(v.id), versionLabel: v.version_label, systemName: v.system_name,
      zipSha256: v.zip_sha256, zipSize: Number(v.zip_size), fileCount: Number(v.file_count),
      totalExpandedBytes: Number(v.total_expanded_bytes), files: v.inventory.files,
    },
    files,
    inventory: v.inventory,
  };
}

/** 回执解析用：仅版本 inventory files（不读字节）；版本不存在返回 null（调用方跳过） */
export async function loadVersionItems(versionId: number): Promise<{ id: number; items: DsInventoryFile[] } | null> {
  const v = await queryOne<{ id: number; inventory: DsInventory }>(
    'SELECT id, inventory FROM design_system_version WHERE id = $1', [versionId]);
  if (!v) return null;
  return { id: Number(v.id), items: v.inventory.files };
}

/** 全量清单任务文件载荷（_inventory.json，设计 D10；数据文件非脚本） */
export function buildInventoryFilePayload(version: { id: number; versionLabel: string; zipSha256: string }, inventory: DsInventory): Buffer {
  return Buffer.from(JSON.stringify({
    versionId: version.id, versionLabel: version.versionLabel, zipSha256: version.zipSha256,
    files: inventory.files,
  }, null, 2), 'utf8');
}

/* ---------------- 需求详情 DTO（设计 §5.5） ---------------- */

export async function getRequirementDesignSystem(requirementId: number): Promise<RequirementDesignSystemDto | null> {
  const req = await queryOne<{ design_system_version_id: number | null; design_system_snapshot: DsLockSnapshot | null }>(
    'SELECT design_system_version_id, design_system_snapshot FROM requirement WHERE id = $1', [requirementId]);
  if (!req || req.design_system_version_id == null || !req.design_system_snapshot) return null;
  const snap = req.design_system_snapshot;
  // 实时 join 规范当前状态/默认指针（锁定快照本身稳定，不随项目侧变化）
  const sys = await queryOne<SystemRow>(
    'SELECT s.* FROM design_system s JOIN design_system_version v ON v.system_id = s.id WHERE v.id = $1',
    [req.design_system_version_id]);
  const currentDefaultVersionId = sys?.default_version_id != null ? Number(sys.default_version_id) : null;
  const currentDefaultVersionLabel = currentDefaultVersionId != null
    ? (await queryOne<{ version_label: string }>('SELECT version_label FROM design_system_version WHERE id = $1', [currentDefaultVersionId]))?.version_label ?? null
    : null;

  // 读取情况：每个绑定了规范版本的团队执行（执行历史快照版本左联回执；无回执 → unread 派生）
  const execs = await query<{ task_id: string; attempt: number; sent_at: string | null; design_system_version_id: number }>(
    "SELECT task_id, attempt, sent_at, design_system_version_id FROM requirement_execution " +
    "WHERE requirement_id = $1 AND channel = 'team' AND design_system_version_id IS NOT NULL ORDER BY id", [requirementId]);
  const reads: DsReadExecDto[] = [];
  for (const ex of execs) {
    const v = await loadVersionItems(Number(ex.design_system_version_id));
    if (!v) continue; // 版本极端删除（SET NULL 已兜底大部分）：跳过不展示
    const rows = await query<DsReadRow>('SELECT * FROM design_system_read WHERE task_id = $1', [ex.task_id]);
    const byPath = new Map(rows.map(r => [r.file_path, r]));
    const label = (await queryOne<{ version_label: string }>(
      'SELECT version_label FROM design_system_version WHERE id = $1', [v.id]))?.version_label ?? '';
    reads.push({
      taskId: ex.task_id, attempt: Number(ex.attempt), sentAt: iso(ex.sent_at),
      versionId: v.id, versionLabel: label,
      items: v.items.map(it => {
        const r = byPath.get(it.path);
        if (!r) {
          return { path: it.path, status: 'unread' as const, sha256Match: null, readAt: null, reason: null, evidence: null };
        }
        return {
          path: it.path, status: r.status === 'read' ? 'read' as const : 'failed' as const,
          sha256Match: r.sha256_match, readAt: iso(r.read_at), reason: r.reason, evidence: r.evidence,
        };
      }),
    });
  }

  return {
    versionId: snap.versionId, versionLabel: snap.versionLabel, systemId: snap.systemId,
    systemName: snap.systemName, zipSha256: snap.zipSha256, zipSize: snap.zipSize,
    fileCount: snap.fileCount, files: snap.files, lockedBy: snap.lockedBy, lockedAt: snap.lockedAt,
    systemState: sys?.state ?? 'active',
    currentDefaultVersionId, currentDefaultVersionLabel,
    defaultChanged: currentDefaultVersionId != null && currentDefaultVersionId !== snap.versionId,
    reads,
  };
}

/* ---------------- TL 回执落库（设计 §7.5，仿 upsertAssetReads 纪律） ---------------- */

/** 回执 upsert：事件通道 last-wins（调用方按事件 createdAt 升序处理）；结果兜底只补缺（DO NOTHING）。
 *  sha256_match 服务端确定性复算；返回 changed 供边沿事件判定与计数。 */
export async function upsertDsReads(input: {
  requirementId: number; projectId: number; taskId: string; versionId: number;
  items: DsInventoryFile[]; entries: DsReadEntry[]; source: 'event' | 'result';
}): Promise<{ changed: boolean; read: number; failed: number; unread: number }> {
  const { requirementId, projectId, taskId, versionId, items, entries, source } = input;
  const byPath = new Map(items.map(it => [it.path, it]));
  // 批内同 path 仅保留时间序最末条目（输入按 createdAt 升序，后者覆盖前者）——last-wins 终态语义
  const latestPerPath = new Map<string, DsReadEntry>();
  for (const e of entries) latestPerPath.set(e.path, e);
  const finalEntries = [...latestPerPath.values()];
  const before = await query<DsReadRow>('SELECT * FROM design_system_read WHERE task_id = $1', [taskId]);
  const beforeByPath = new Map(before.map(r => [r.file_path, r]));
  let changed = false;
  for (const e of finalEntries) {
    const it = byPath.get(e.path);
    if (!it) continue; // 未知路径跳过（防注入/串单，解析层已过滤，此处纵深防御）
    const sha256Match = e.sha256 ? e.sha256 === it.sha256 : null;
    const prev = beforeByPath.get(e.path);
    const isChanged = !prev
      || prev.status !== e.status
      || (prev.sha256_actual ?? null) !== (e.sha256 ?? null)
      || iso(prev.read_at) !== iso(e.readAt)
      || (prev.reason ?? null) !== (e.reason ?? null) || (prev.evidence ?? null) !== (e.evidence ?? null);
    const n = await exec(
      'INSERT INTO design_system_read ' +
      '(requirement_id, project_id, task_id, version_id, file_path, sha256_expected, sha256_actual, ' +
      ' sha256_match, status, reason, evidence, read_at, source) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) ' +
      (source === 'event'
        ? 'ON CONFLICT ON CONSTRAINT uniq_dsr DO UPDATE SET ' +
          'sha256_actual = EXCLUDED.sha256_actual, sha256_match = EXCLUDED.sha256_match, ' +
          'status = EXCLUDED.status, reason = EXCLUDED.reason, evidence = EXCLUDED.evidence, ' +
          'read_at = EXCLUDED.read_at, source = EXCLUDED.source, updated_at = NOW()'
        : 'ON CONFLICT ON CONSTRAINT uniq_dsr DO NOTHING'),
      [requirementId, projectId, taskId, versionId, e.path, it.sha256, e.sha256,
        sha256Match, e.status, e.reason, e.evidence, e.readAt, source]);
    if (source === 'result' ? n > 0 : isChanged) changed = true;
  }
  const counts = await query<{ status: string; n: number }>(
    'SELECT status, COUNT(*)::int AS n FROM design_system_read WHERE task_id = $1 GROUP BY status', [taskId]);
  const read = Number(counts.find(c => c.status === 'read')?.n ?? 0);
  const failed = Number(counts.find(c => c.status === 'failed')?.n ?? 0);
  return { changed, read, failed, unread: Math.max(0, items.length - read - failed) };
}

/** 任务文件远端路径再导出（派发上传用；单一事实源在 design-system-receipt） */
export { DS_REMOTE_DIR, DS_INVENTORY_NAME };
