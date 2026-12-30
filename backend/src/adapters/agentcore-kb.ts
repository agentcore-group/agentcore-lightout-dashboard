import { acsGet, acsRequest } from './acs-signature';
import { agentcoreHost } from './agentcore';
import { AdapterError } from '../domain/ports';

/**
 * REQ-2026-1657：AgentCore 知识库（KB）资产 API 原语（ACS ROA，version 2026-08-04）。
 * 【未真实联调】契约来自阿里云公开 OpenAPI 元数据（ARCH 设计 §1 调查结论，文档已核实）：
 * BeginAssetUpload → OSS 原始 PUT → CompleteAssetUpload → GetAsset 轮询；ListAssets nextToken 分页；
 * DeleteAsset 墓碑退役；SearchKnowledgeBase 只读检索。实现后必须显式标注「未真实联调」，不得谎称成功。
 * 凭证纪律：ak/sk/securityToken 仅进签名请求；uploadUrl 与签名 headers 视同凭证——绝不落日志/进错误文案/进 DTO。
 */

export interface AgentcoreKbCtx {
  region: string;
  workspaceId: string;
  ak: string;
  sk: string;
  securityToken?: string;
}

function rc(ctx: AgentcoreKbCtx) {
  return {
    host: agentcoreHost(ctx.region),
    style: 'roa' as const,
    version: '2026-08-04',
    accessKeyId: ctx.ak,
    accessKeySecret: ctx.sk,
    securityToken: ctx.securityToken,
  };
}

function kbPath(ctx: AgentcoreKbCtx, kbId: string): string {
  return `/workspaces/${encodeURIComponent(ctx.workspaceId)}/knowledge-bases/${encodeURIComponent(kbId)}`;
}

/** 从响应里取字段：优先 json.data，兜底 json 顶层（fieldOf 先例，agentcore-admin.ts 同口径） */
function fieldOf(json: Record<string, unknown>, key: string): string {
  const d = (json.data || {}) as Record<string, unknown>;
  return String(d[key] ?? json[key] ?? '');
}

function dataOf(json: Record<string, unknown>): Record<string, unknown> {
  const d = json.data;
  return d && typeof d === 'object' ? d as Record<string, unknown> : json;
}

/** 列表响应统一取 items：优先 json.items，兜底 json.data.items（firstItems 先例） */
function firstItems(json: Record<string, unknown>): Array<Record<string, unknown>> {
  const d = (json.data || {}) as Record<string, unknown>;
  const arr = json.items ?? d.items;
  return Array.isArray(arr) ? arr as Array<Record<string, unknown>> : [];
}

/** 平台资产状态枚举（设计 §1.2） */
export type KbAssetStatusRaw = 'UPLOADING' | 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'DELETING' | 'DELETED';

function asStatus(s: string): KbAssetStatusRaw {
  const up = s.toUpperCase();
  const known: KbAssetStatusRaw[] = ['UPLOADING', 'PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'DELETING', 'DELETED'];
  return (known as string[]).includes(up) ? up as KbAssetStatusRaw : 'PROCESSING';
}

/** GetKnowledgeBase（只读）：目标库核对（status=Active、name）；租户+工作空间+KB 三元组由路径保证。【未真实联调】 */
export async function getKnowledgeBase(ctx: AgentcoreKbCtx, kbId: string): Promise<{ kbId: string; name: string; status: string }> {
  const json = await acsGet<Record<string, unknown>>({
    ...rc(ctx),
    action: 'GetKnowledgeBase',
    path: kbPath(ctx, kbId),
    timeoutMs: 15_000,
  });
  return { kbId: fieldOf(json, 'knowledgeBaseId') || fieldOf(json, 'kbId') || kbId, name: fieldOf(json, 'name'), status: fieldOf(json, 'status') };
}

export interface BeginUploadResult {
  assetId: string;
  uploadId: string;
  status: KbAssetStatusRaw;
  /** 仅 status=UPLOADING 时存在；OSS 预签名地址视同凭证，绝不落日志/进错误文案 */
  uploadUrl: string | null;
  /** 上传 PUT 必须原样携带的签名 headers（含 Content-Type 与禁覆盖头）；视同凭证 */
  headers: Record<string, string> | null;
}

/** BeginAssetUpload 请求体（设计 §1.3 冻结字段） */
export interface BeginUploadBody {
  assetId: string;
  overwrite: boolean;
  fileName: string;
  contentType: string;
  sourceETag: string;
  clientToken: string;
  sourceUri: string;
}

/** BeginAssetUpload（POST begin-upload）：登记上传会话；稳定 assetId + overwrite + sourceETag 来源去重。【未真实联调】 */
export async function beginAssetUpload(ctx: AgentcoreKbCtx, kbId: string, body: BeginUploadBody): Promise<BeginUploadResult> {
  const json = await acsRequest<Record<string, unknown>>({
    ...rc(ctx),
    action: 'BeginAssetUpload',
    path: kbPath(ctx, kbId) + '/assets/begin-upload',
    method: 'POST',
    body,
    timeoutMs: 15_000,
  });
  const d = dataOf(json);
  const headersRaw = d.headers;
  const headers: Record<string, string> | null = headersRaw && typeof headersRaw === 'object'
    ? Object.fromEntries(Object.entries(headersRaw as Record<string, unknown>).map(([k, v]) => [k, String(v)]))
    : null;
  return {
    assetId: String(d.assetId ?? body.assetId),
    uploadId: String(d.uploadId ?? ''),
    status: asStatus(String(d.status ?? '')),
    uploadUrl: typeof d.uploadUrl === 'string' && d.uploadUrl ? d.uploadUrl : null,
    headers,
  };
}

/** 原始二进制 PUT 到 Begin 返回的预签名地址（非 JSON/multipart；原样携带返回 headers）。
 *  putSkillZipToOss 先例同构；错误文案绝不包含 uploadUrl/headers。【未真实联调】 */
export async function putAssetBinary(uploadUrl: string, headers: Record<string, string> | null, bytes: Buffer, timeoutMs = 60_000): Promise<void> {
  let res: Response;
  try {
    res = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { ...(headers ?? {}), 'Content-Length': String(bytes.length) },
      body: bytes as unknown as Uint8Array,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const reason = (e as Error).name === 'TimeoutError' ? '超时' : '网络错误';
    throw new AdapterError('知识库资料上传 OSS 失败：' + reason);
  }
  if (res.status < 200 || res.status >= 300) {
    throw new AdapterError('知识库资料上传 OSS 被拒（HTTP ' + res.status + '），请稍后重试');
  }
}

/** CompleteAssetUpload（POST complete-upload）：确认上传；迟到 Complete 返回状态冲突（不覆盖新任务）。【未真实联调】 */
export async function completeAssetUpload(ctx: AgentcoreKbCtx, kbId: string, assetId: string, uploadId: string): Promise<void> {
  await acsRequest<Record<string, unknown>>({
    ...rc(ctx),
    action: 'CompleteAssetUpload',
    path: kbPath(ctx, kbId) + '/assets/' + encodeURIComponent(assetId) + '/complete-upload',
    method: 'POST',
    body: { uploadId },
    timeoutMs: 15_000,
  });
}

export interface KbAssetDetail {
  assetId: string;
  fileName: string;
  status: KbAssetStatusRaw;
  /** 已发布结果是否仍可读（覆盖上传时旧版本在新结果发布前持续可读） */
  publishedResultAvailable: boolean;
  sourceETag: string | null;
  /** 平台已脱敏错误 */
  lastError: string | null;
}

function mapAsset(m: Record<string, unknown>): KbAssetDetail {
  const lastErrorRaw = m.lastError;
  const lastError = lastErrorRaw && typeof lastErrorRaw === 'object'
    ? String((lastErrorRaw as Record<string, unknown>).message ?? '')
    : (typeof lastErrorRaw === 'string' ? lastErrorRaw : '');
  return {
    assetId: String(m.assetId ?? ''),
    fileName: String(m.fileName ?? m.name ?? ''),
    status: asStatus(String(m.status ?? '')),
    publishedResultAvailable: m.publishedResultAvailable === true || m.publishedResultAvailable === 'true',
    sourceETag: typeof m.sourceETag === 'string' && m.sourceETag ? m.sourceETag : null,
    lastError: lastError || null,
  };
}

/** GetAsset（只读轮询）：不存在（404）返回 null。【未真实联调】 */
export async function getAsset(ctx: AgentcoreKbCtx, kbId: string, assetId: string): Promise<KbAssetDetail | null> {
  try {
    const json = await acsGet<Record<string, unknown>>({
      ...rc(ctx),
      action: 'GetAsset',
      path: kbPath(ctx, kbId) + '/assets/' + encodeURIComponent(assetId),
      timeoutMs: 15_000,
    });
    const d = dataOf(json);
    const detail = mapAsset(d.assetId ? d : { ...d, assetId });
    return detail.assetId ? detail : null;
  } catch (e) {
    if (e instanceof AdapterError && /返回 404/.test(e.message)) return null;
    throw e;
  }
}

/** ListAssets（只读分页）：翻页终止只以 nextToken 为空为准（totalCount 缓存可能陈旧，不得用于判断下一页）。【未真实联调】 */
export async function listAssets(
  ctx: AgentcoreKbCtx, kbId: string, opts: { fileNamePrefix?: string; maxResults?: number; nextToken?: string },
): Promise<{ items: KbAssetDetail[]; nextToken: string | null }> {
  const query: Record<string, string> = { maxResults: String(opts.maxResults ?? 100) };
  if (opts.fileNamePrefix) query.fileNamePrefix = opts.fileNamePrefix;
  if (opts.nextToken) query.nextToken = opts.nextToken;
  const json = await acsGet<Record<string, unknown>>({
    ...rc(ctx),
    action: 'ListAssets',
    path: kbPath(ctx, kbId) + '/assets',
    query,
    timeoutMs: 15_000,
  });
  const next = fieldOf(json, 'nextToken');
  return { items: firstItems(json).map(mapAsset).filter(a => a.assetId), nextToken: next || null };
}

/** DeleteAsset：写删除墓碑 + 异步清理；重复删除幂等；受理≠物理清理完成。【未真实联调】 */
export async function deleteAsset(ctx: AgentcoreKbCtx, kbId: string, assetId: string): Promise<void> {
  try {
    await acsRequest<Record<string, unknown>>({
      ...rc(ctx),
      action: 'DeleteAsset',
      path: kbPath(ctx, kbId) + '/assets/' + encodeURIComponent(assetId),
      method: 'DELETE',
      timeoutMs: 15_000,
    });
  } catch (e) {
    // 已删除/不存在 → 幂等成功（墓碑语义）
    if (e instanceof AdapterError && /返回 404/.test(e.message)) return;
    throw e;
  }
}

/** SearchKnowledgeBase（只读检索，与 MCP 网关同 API）。【未真实联调】 */
export async function searchKnowledgeBase(
  ctx: AgentcoreKbCtx, kbId: string, body: { query: string; topK?: number; mode?: string },
): Promise<Array<{ assetId: string; assetName: string; content: string; score: number }>> {
  const json = await acsRequest<Record<string, unknown>>({
    ...rc(ctx),
    action: 'SearchKnowledgeBase',
    path: kbPath(ctx, kbId) + '/search',
    method: 'POST',
    body: { query: body.query, topK: body.topK ?? 10, mode: body.mode ?? 'KEYWORD' },
    timeoutMs: 15_000,
  });
  return firstItems(json).map(m => ({
    assetId: String(m.assetId ?? ''),
    assetName: String(m.assetName ?? m.fileName ?? ''),
    content: String(m.content ?? ''),
    score: Number(m.score ?? 0),
  })).filter(h => h.assetId);
}