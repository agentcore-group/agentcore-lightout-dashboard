import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  BODY_IMAGE_BODY_LIMIT, BODY_IMAGE_MAX_B64,
  uploadBodyImage, getBodyImageContent, BodyImageInvalidError,
} from '../services/requirement-body-image-service';

/**
 * 需求正文图片路由（REQ-2026-1721 B 项，设计 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B.4/§3.4）。
 * 门禁纪律与需求域一致（REQ-2026-1489 落点）：全局 Bearer 钩子自动覆盖（无新白名单）；
 * 上传 developer 级、内容浏览 viewer 级（项目维度门禁）。
 * 语义校验错误（BodyImageInvalidError）→ 400 结构化 {code,reason}（仿 1512 AssetInvalidError 先例），
 * detail 只含元数据，绝不携带文件内容/base64/凭证。内容端点 compress:false（位图已压缩，避免无效再压缩，D 项 §2.D.2）。
 * 绝不把会话令牌放进 URL/query——<img> 直连会 401，前端显示统一走 Bearer blob 水合（fetchBodyImage）。
 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const imageIdParam = z.object({
  projectId: z.coerce.number().int().positive(),
  imageId: z.coerce.number().int().positive(),
});

/** 单张上传：裸 base64（无 data: 前缀），zod 结构上限 = ceil(10MB/3)*4；
 *  解码后字节限额/类型嗅探/sha256 由服务层语义校验（400 结构化） */
const uploadBody = z.object({
  contentBase64: z.string().min(1, '图片内容不能为空').max(BODY_IMAGE_MAX_B64, '单张图片不能超过 10MB'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 须为 64 位小写十六进制').optional(),
});

/** 语义校验错误 → 400 结构化（路由层 catch，先例 design-assets.ts assetInvalidReply） */
function bodyImageInvalidReply(e: BodyImageInvalidError) {
  return {
    ok: false as const,
    detail: e.message,
    error: { code: e.code, reason: e.message },
  };
}

export default async function requirementBodyImageRoutes(app: FastifyInstance): Promise<void> {
  /** 上传正文图片（创建/编辑弹窗粘贴图）：developer 级；201 返回逻辑路径供正文引用 */
  app.post('/api/projects/:projectId/requirement-body-images', { bodyLimit: BODY_IMAGE_BODY_LIMIT }, async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const body = uploadBody.parse(req.body ?? {});
    try {
      const image = await uploadBodyImage(projectId, user, body);
      reply.code(201);
      return { ok: true, image };
    } catch (e) {
      if (e instanceof BodyImageInvalidError) return reply.code(400).send(bodyImageInvalidReply(e));
      throw e;
    }
  });

  /** 内容浏览（viewer 级，项目维度；创建前/后一致可解析）：仅位图 inline；nosniff + private,no-store；
   *  不存在 404（不泄露存在性）；compress:false（D 项二进制 opt-out） */
  app.get('/api/projects/:projectId/requirement-body-images/:imageId/content', { compress: false }, async (req, reply) => {
    const user = requestUser(req);
    const { projectId, imageId } = imageIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const out = await getBodyImageContent(projectId, imageId);
    if (!out) return reply.code(404).send({ ok: false, detail: '图片不存在' });
    return reply.type(out.mime)
      .header('Content-Disposition', `inline; filename*=UTF-8''body-image-${imageId}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });
}