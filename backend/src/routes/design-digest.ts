import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AdapterError } from '../domain/ports';
import { requestUser, requireProjectRole } from '../auth-context';
import { findRequirement } from '../services/requirement-service';
import { DigestParseError } from '../services/design-digest-parse';
import {
  reparseRequirement, setDigestEntry, continueWithOriginal, patchDigestAnnotation,
  listDigestVersions, getDigestVersionDetail, getDigestFileContent,
} from '../services/design-digest-service';

/**
 * 设计摘要路由（REQ-2026-1514 / DTC-03，设计 docs/design/2026-12-14-req-2026-1514-design-digest.md §6）。
 * 门禁纪律与需求域一致（REQ-2026-1489 落点）：全局 Bearer 钩子自动覆盖（无新白名单）；
 * 写操作（重新解析/入口选择/按原始资料继续/标注）= developer；读操作 = viewer。
 * 先定位需求取 project_id 再门禁；「需求不存在」语义：GET 详情类 404、写类 422（服务层裁决）。
 * 解析语义错误（DigestParseError）→ 400 结构化 {code,candidates}（仿 DsZipError 先例），
 * detail/candidates 只含元数据，绝不携带文件内容/base64/凭证。
 * 产物下载永远 attachment + nosniff + private,no-store（S6：请求 inline → 422）。
 */

const idParam = z.object({ idOrCode: z.string().min(1).max(64) });
const versionParam = z.object({
  idOrCode: z.string().min(1).max(64),
  versionId: z.coerce.number().int().positive(),
});

const entryBody = z.object({
  path: z.string().min(1).max(255)
    .refine(p => !p.includes('..') && !p.startsWith('/') && !p.includes('\\') && !/[\x00-\x1f\x7f]/.test(p),
      { message: '入口路径无效' }),
});

/** 按原始资料继续：显式 confirm（S4「有权者明确」= literal true + 审计事件） */
const continueBody = z.object({ confirm: z.literal(true, { errorMap: () => ({ message: '须显式确认（confirm:true）才能按原始资料继续' }) }) });

const annotationBody = z.object({
  assetName: z.string().min(1).max(255),
  theme: z.string().max(32).nullish(),
  viewport: z.string().max(32).nullish(),
  scale: z.string().max(16).nullish(),
  state: z.string().max(64).nullish(),
}).refine(v => v.theme !== undefined || v.viewport !== undefined || v.scale !== undefined || v.state !== undefined,
  { message: '至少提供一个标注字段（theme/viewport/scale/state）' });

const fileQuery = z.object({
  path: z.string().min(1).max(255),
  disposition: z.enum(['attachment', 'inline']).default('attachment'),
});

/** 解析语义错误 → 400 结构化（candidates ≤50 条，路由层截断） */
function digestInvalidReply(e: DigestParseError) {
  return {
    ok: false as const,
    detail: e.message,
    error: { code: e.code, candidates: e.candidates.slice(0, 50) },
  };
}

/** 定位需求 → 项目门禁（写类 422 / 读类 404 语义由服务层保持） */
async function gate(req: { params: unknown }, level: 'viewer' | 'developer') {
  const user = requestUser(req as never);
  const { idOrCode } = idParam.parse(req.params);
  const row = await findRequirement(idOrCode);
  if (!row) {
    if (level === 'viewer') throw Object.assign(new Error(`需求 ${idOrCode} 不存在`), { statusCode: 404 });
    throw new AdapterError(`需求 ${idOrCode} 不存在`);
  }
  await requireProjectRole(user, Number(row.project_id), level);
  return { user, idOrCode };
}

export default async function designDigestRoutes(app: FastifyInstance): Promise<void> {
  /** 重新解析（原地重试/刷新）：developer；守卫本地 + 条目非 sent（服务层）；202 后台解析 */
  app.post('/api/requirements/:idOrCode/digest/reparse', async (req, reply) => {
    const { user, idOrCode } = await gate(req, 'developer');
    try {
      const out = await reparseRequirement(idOrCode, user);
      return reply.code(202).send({ ok: true, ...out });
    } catch (e) {
      if (e instanceof DigestParseError) return reply.code(400).send(digestInvalidReply(e));
      throw e;
    }
  });

  /** ZIP 入口选择（多入口需用户指定）：developer + editLock；failed(入口未选) 自动触发重新解析 */
  app.post('/api/requirements/:idOrCode/digest/entry', async req => {
    const { user, idOrCode } = await gate(req, 'developer');
    const body = entryBody.parse(req.body);
    return { ok: true, ...await setDigestEntry(idOrCode, body.path, user) };
  });

  /** 按原始资料继续（全部失败人工出口，S4/D6）：developer + 显式 confirm；审计留痕 */
  app.post('/api/requirements/:idOrCode/digest/continue-original', async req => {
    const { user, idOrCode } = await gate(req, 'developer');
    continueBody.parse(req.body);
    return { ok: true, ...await continueWithOriginal(idOrCode, user) };
  });

  /** 图片标注 overlay（主题/视口/倍率/状态，S5）：developer + editLock；重新解析后生效于派发 */
  app.patch('/api/requirements/:idOrCode/digest/annotations', async req => {
    const { user, idOrCode } = await gate(req, 'developer');
    const body = annotationBody.parse(req.body);
    await patchDigestAnnotation(idOrCode, {
      assetName: body.assetName, theme: body.theme ?? null, viewport: body.viewport ?? null,
      scale: body.scale ?? null, state: body.state ?? null,
    }, user);
    return { ok: true };
  });

  /** 解析版本历史（不含 result 全文）：viewer */
  app.get('/api/requirements/:idOrCode/digest/versions', async req => {
    const { idOrCode } = await gate(req, 'viewer');
    return { ok: true, versions: await listDigestVersions(idOrCode) };
  });

  /** 版本详情（完整结构化结果 + 来源快照 + 产物元数据）：viewer；跨需求 404 */
  app.get('/api/requirements/:idOrCode/digest/versions/:versionId', async req => {
    const { idOrCode } = await gate(req, 'viewer');
    const { versionId } = versionParam.parse(req.params);
    return { ok: true, version: await getDigestVersionDetail(idOrCode, versionId) };
  });

  /** 产物下载（digest.md/digest.json/_sources.json）：永远 attachment（S6，inline → 422）+ nosniff + no-store */
  app.get('/api/requirements/:idOrCode/digest/versions/:versionId/files/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：字节流 opt-out 压缩
    const { idOrCode } = await gate(req, 'viewer');
    const { versionId } = versionParam.parse(req.params);
    const { path, disposition } = fileQuery.parse(req.query);
    if (disposition === 'inline') {
      throw new AdapterError('设计摘要产物仅支持附件下载，不内联渲染（安全红线）');
    }
    const out = await getDigestFileContent(idOrCode, versionId, path);
    return reply
      .type(out.contentType)
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(out.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });
}