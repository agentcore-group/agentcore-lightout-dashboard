import { createHash } from 'node:crypto';
import { query, queryOne, exec, type TxQuery } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { sniffImageMime } from './task-comparison';
import type { UserDto } from './user-service';

/**
 * 需求正文图片服务（REQ-2026-1721 B 项，设计 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B/§3.4/§3.5）。
 * 等价通道：复用 REQ-2026-1512 设计资料的存储/校验/投递范式（BYTEA 不可变字节、裸 base64 上传、
 * 服务端 sniffImageMime 嗅探、sha256、viewer 门禁 inline 投递、nosniff + private,no-store、TTL 清理），
 * 但独立于 design-asset-sets（不污染其额度/purpose/固定清单/TL 读取回执）。
 * 项目维度内容 URL（上传即可解析，规避创建前「需求尚未存在」鸡生蛋）；requirement_id 可空（创建前暂存），
 * 创建/编辑时绑定。字节全程内存流转，不落盘、不日志内容；detail 只含元数据，绝不携带 base64/凭证。
 * 与 requirement-service 为函数级引用（仿本模块 ↔ design-asset-service 先例），模块顶层零跨模块调用。
 */

/* ---------------- 常量（前后端镜像，设计 §2.B.3/§2.B.6） ---------------- */

/** 单图原始字节上限 10MB */
export const BODY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
/** 上传请求体上限（10MB base64 膨胀 ~13.3MB + JSON 余量） */
export const BODY_IMAGE_BODY_LIMIT = 14 * 1024 * 1024;
/** zod 结构上限：ceil(10MB/3)*4 */
export const BODY_IMAGE_MAX_B64 = Math.ceil(BODY_IMAGE_MAX_BYTES / 3) * 4;
/** 未绑定暂存清理时限（仿 1512 DRAFT_SET_TTL_MS） */
export const BODY_IMAGE_ORPHAN_TTL_MS = 24 * 3600 * 1000;

/** 残留内联 data: URI 尺寸上限（设计 §2.B.6）：单张 base64 payload ~750KB 图 */
export const INLINE_DATA_URI_MAX_B64 = 1_000_000;
/** 单字段全部（新增）内联图 base64 payload 合计上限 ~1.5MB */
export const INLINE_FIELD_TOTAL_MAX_B64 = 2_000_000;

/** 裸 base64 字符集（标准字母表 + 可选尾部填充；拒绝 data: 前缀/空白/换行，先例 1512 BASE64_RE） */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

/* ---------------- 错误类型（400 结构化，仿 AssetInvalidError 先例） ---------------- */

export type BodyImageInvalidReason =
  | 'BODY_IMAGE_CONTENT_INVALID' | 'BODY_IMAGE_TYPE_UNSUPPORTED'
  | 'BODY_IMAGE_TOO_LARGE' | 'BODY_IMAGE_SHA256_MISMATCH';

/** 正文图片语义校验错误：路由 catch → 400 结构化 {code,reason}。
 *  不 extends AdapterError——输入校验属 400 语义；detail 只含元数据，绝不携带文件内容/base64。 */
export class BodyImageInvalidError extends Error {
  readonly code = 'BODY_IMAGE_INVALID';
  constructor(detail: string, public readonly reason: BodyImageInvalidReason) {
    super(detail);
    this.name = 'BodyImageInvalidError';
  }
}

/* ---------------- DTO 与 URL ---------------- */

export interface BodyImageDto {
  imageId: number;
  mime: string;
  size: number;
  sha256: string;
  /** 同源绝对逻辑路径（不含部署前缀 BASE；前端 api.js 唯一咽喉叠加，仿 fetchComparisonImage） */
  url: string;
}

/** 正文图片内容逻辑路径（项目维度；创建前/后一致可解析） */
export function bodyImageUrl(projectId: number, imageId: number): string {
  return `/api/projects/${projectId}/requirement-body-images/${imageId}/content`;
}

/* ---------------- 上传（设计 §2.B.3/§3.4） ---------------- */

/** 上传正文图片（developer 门禁在路由层）：裸 base64 → 嗅探归一 MIME（仅 PNG/JPEG/WebP）→ sha256 →
 *  同项目同 sha256 幂等去重 → INSERT（requirement_id NULL 暂存）RETURNING id。返回逻辑路径供正文引用。 */
export async function uploadBodyImage(
  projectId: number, user: UserDto, input: { contentBase64: string; sha256?: string },
): Promise<BodyImageDto> {
  const b64 = input.contentBase64;
  if (!BASE64_RE.test(b64) || b64.length % 4 !== 0) {
    throw new BodyImageInvalidError('图片数据无效（须为裸 base64，不含 data: 前缀）', 'BODY_IMAGE_CONTENT_INVALID');
  }
  const bytes = Buffer.from(b64, 'base64');
  if (bytes.byteLength === 0) {
    throw new BodyImageInvalidError('图片内容为空', 'BODY_IMAGE_CONTENT_INVALID');
  }
  if (bytes.byteLength > BODY_IMAGE_MAX_BYTES) {
    throw new BodyImageInvalidError(
      `图片超出大小限制（单张不超过 10MB，当前 ${(bytes.byteLength / (1024 * 1024)).toFixed(2)}MB）`,
      'BODY_IMAGE_TOO_LARGE');
  }
  const mime = sniffImageMime(bytes);
  if (!mime) {
    throw new BodyImageInvalidError('图片格式不支持（仅支持 PNG/JPEG/WebP）', 'BODY_IMAGE_TYPE_UNSUPPORTED');
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  if (input.sha256 && input.sha256 !== sha256) {
    throw new BodyImageInvalidError('图片 SHA-256 校验不一致（传输可能损坏，请重试）', 'BODY_IMAGE_SHA256_MISMATCH');
  }
  // 同项目同 sha256 幂等去重（复用既有行，避免重复字节；中断重试不重复落库）
  const existing = await queryOne<{ id: number; mime_type: string; size_bytes: number }>(
    'SELECT id, mime_type, size_bytes FROM requirement_body_image WHERE project_id = $1 AND sha256 = $2 ORDER BY id LIMIT 1',
    [projectId, sha256]);
  if (existing) {
    const id = Number(existing.id);
    return { imageId: id, mime: existing.mime_type, size: Number(existing.size_bytes), sha256, url: bodyImageUrl(projectId, id) };
  }
  const row = await queryOne<{ id: number }>(
    'INSERT INTO requirement_body_image (project_id, mime_type, size_bytes, sha256, content, uploaded_by) ' +
    'VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
    [projectId, mime, bytes.byteLength, sha256, bytes, user.username]);
  const imageId = Number(row!.id);
  return { imageId, mime, size: bytes.byteLength, sha256, url: bodyImageUrl(projectId, imageId) };
}

/* ---------------- 绑定（创建/编辑事务内，设计 §2.B.4） ---------------- */

/** 从正文 HTML 提取本项目正文图片引用 id（逻辑路径 /api/projects/<pid>/requirement-body-images/<id>/content）。
 *  权威来源 = 实际落库正文（不采信客户端清单）；跨项目引用不收集。 */
const BODY_IMG_REF_RE = /\/api\/projects\/(\d+)\/requirement-body-images\/(\d+)\/content/g;
export function extractBodyImageIds(html: string, projectId: number): number[] {
  const ids = new Set<number>();
  for (const m of String(html ?? '').matchAll(BODY_IMG_REF_RE)) {
    if (Number(m[1]) === projectId) ids.add(Number(m[2]));
  }
  return [...ids];
}

/** 绑定正文图片到需求（事务内）：只绑本项目未绑定行（requirement_id IS NULL），幂等；
 *  已绑定行（含 bound 到他需求）跳过——内容端点项目维度仍可服务。显式 updated_at=NOW()（无 ON UPDATE 触发器）。
 *  返回实际绑定行数。 */
export async function bindBodyImages(
  tx: TxQuery, requirementId: number, projectId: number, imageIds: number[],
): Promise<number> {
  const ids = [...new Set(imageIds.filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return 0;
  return await tx.exec(
    'UPDATE requirement_body_image SET requirement_id = $1, updated_at = NOW() ' +
    'WHERE project_id = $2 AND id = ANY($3::bigint[]) AND requirement_id IS NULL',
    [requirementId, projectId, ids]);
}

/** REQ-2026-1724（D3，设计 §2.D3）：绑定正文图片到轮次（continue-modify v2 事务内）：
 *  只绑本项目未绑定行（requirement_id IS NULL AND round_id IS NULL），幂等；
 *  已绑定行（含 bound 到他需求/他轮）跳过——内容端点项目维度仍可服务，历史轮附件不被新轮覆盖。
 *  创建/编辑绑定（bindBodyImages）语义不变（round_id 恒 NULL）。显式 updated_at=NOW()。返回实际绑定行数。 */
export async function bindRoundBodyImages(
  tx: TxQuery, requirementId: number, roundId: number, projectId: number, imageIds: number[],
): Promise<number> {
  const ids = [...new Set(imageIds.filter(n => Number.isInteger(n) && n > 0))];
  if (!ids.length) return 0;
  return await tx.exec(
    'UPDATE requirement_body_image SET requirement_id = $1, round_id = $2, updated_at = NOW() ' +
    'WHERE project_id = $3 AND id = ANY($4::bigint[]) AND requirement_id IS NULL AND round_id IS NULL',
    [requirementId, roundId, projectId, ids]);
}

/* ---------------- 内容投递（设计 §3.4，viewer 门禁在路由层） ---------------- */

/** 项目维度点查字节（主键命中）；不存在返回 null（路由 404，不泄露存在性）。 */
export async function getBodyImageContent(
  projectId: number, imageId: number,
): Promise<{ bytes: Buffer; mime: string; size: number } | null> {
  const row = await queryOne<{ content: Buffer; mime_type: string; size_bytes: number }>(
    'SELECT content, mime_type, size_bytes FROM requirement_body_image WHERE project_id = $1 AND id = $2',
    [projectId, imageId]);
  if (!row) return null;
  return { bytes: row.content, mime: row.mime_type, size: Number(row.size_bytes) };
}

/* ---------------- 残留内联上限（设计 §2.B.6/§3.5） ---------------- */

/** 提取字段内全部 data:…;base64,<payload> 的 payload（base64 唯一标识图字节，用于 grandfather 比对）。 */
const INLINE_DATA_URI_RE = /data:[a-z]+\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=]+)/gi;
function inlinePayloads(html: string): string[] {
  const out: string[] = [];
  for (const m of String(html ?? '').matchAll(INLINE_DATA_URI_RE)) out.push(m[1]);
  return out;
}

/** 创建/编辑内联上限校验（服务层调用；Webhook/continue-modify 不调用 → 全文保真/存量行为保留）。
 *  storedField 提供时（编辑）豁免与存量逐字相同的 data: URI（grandfather，历史 1712/1707 全文回写不误拦）；
 *  仅对新增 data: URI 施加单张/合计上限。违反抛 AdapterError（422 中文 detail，用户可见）。 */
export function assertInlineBodyLimit(field: string, storedField?: string | null): void {
  const payloads = inlinePayloads(field);
  if (!payloads.length) return;
  const storedSet = storedField != null ? new Set(inlinePayloads(storedField)) : null;
  let newTotal = 0;
  for (const p of payloads) {
    if (storedSet && storedSet.has(p)) continue; // 存量豁免（grandfather）
    if (p.length > INLINE_DATA_URI_MAX_B64) {
      throw new AdapterError(
        '需求正文内嵌图片过大：单张内嵌图片不得超过 750KB。粘贴图片会自动上传为正文附件，请勿直接内嵌超大图片；如确需内联请压缩后重试。');
    }
    newTotal += p.length;
  }
  if (newTotal > INLINE_FIELD_TOTAL_MAX_B64) {
    throw new AdapterError(
      '需求正文内嵌图片合计过大：单字段内嵌图片合计不得超过 1.5MB。粘贴图片会自动上传为正文附件，请减少内嵌图片或压缩后重试。');
  }
}

/* ---------------- 孤儿暂存清理（设计 §2.B.3，best-effort） ---------------- */

/** 清理未绑定的过期暂存正文图片（requirement_id IS NULL 且超 TTL）；已绑定行永不清理（随需求/项目级联）。
 *  启动调用一次 + 队列轮询每小时节流（复用 1512 purgeExpiredDraftSets 节奏，不新增定时器）。返回删除行数。 */
export async function purgeOrphanBodyImages(): Promise<number> {
  return await exec(
    'DELETE FROM requirement_body_image WHERE requirement_id IS NULL ' +
    "AND created_at < NOW() - ($1 || ' milliseconds')::interval",
    [BODY_IMAGE_ORPHAN_TTL_MS]);
}