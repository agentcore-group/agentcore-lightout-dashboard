import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  ASSET_BODY_LIMIT, MAX_BASE64_CHARS,
  createDraftSet, getSetRow, uploadAsset, patchAssetPurpose, deleteAsset,
  getAssetContentForDownload, AssetInvalidError,
} from '../services/design-asset-service';
import { findRequirement } from '../services/requirement-service';

/**
 * 设计资料路由（REQ-2026-1512，设计 docs/design/2026-12-14-req-2026-1512-design-assets.md §5）。
 * 门禁纪律与需求域一致（REQ-2026-1489 落点）：全局 Bearer 钩子自动覆盖（无新白名单）；
 * 带 :projectId 的端点直接项目门禁；带 :setId 的先定位集取 project_id 再门禁；
 * 下载/预览先定位需求（404）再 viewer 门禁 + 资产归属校验（跨集 404 不泄露存在性）。
 * 语义校验错误（AssetInvalidError）→ 400 结构化 {code,name,reason}（仿 DRAFT_IMAGE_INVALID 先例），
 * detail 只含元数据，绝不携带文件内容/base64。
 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const setIdParam = z.object({ setId: z.coerce.number().int().positive() });
const assetIdParam = z.object({
  setId: z.coerce.number().int().positive(),
  assetId: z.coerce.number().int().positive(),
});
const assetPurpose = z.enum(['prototype', 'design', 'style', 'bundle']);

/** 单份上传（设计 §5.2）：裸 base64（无 data: 前缀），zod 结构上限 = ceil(20MiB/3)*4；
 *  解码后字节限额/类型伪装/份数/合计由服务层语义校验（400 结构化） */
const uploadBody = z.object({
  name: z.string().trim().min(1, '文件名不能为空').max(255, '文件名不能超过 255 字符'),
  purpose: assetPurpose.default('design'),
  contentBase64: z.string().min(1, '文件内容不能为空').max(MAX_BASE64_CHARS, '单份文件不能超过 20MiB'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 须为 64 位小写十六进制').optional(),
});

const purposeBody = z.object({ purpose: assetPurpose });

const contentQuery = z.object({
  version: z.coerce.number().int().positive().optional(),
  disposition: z.enum(['attachment', 'inline']).default('attachment'),
  /** REQ-2026-1724（D8 additive）：可选轮次号——命中轮级资料集解析；缺省仍解析需求级 bound 集（现状不变） */
  roundNo: z.coerce.number().int().positive().optional(),
});

/** 语义校验错误 → 400 结构化（路由层 catch，先例 requirements.ts DRAFT_IMAGE_INVALID） */
function assetInvalidReply(e: AssetInvalidError) {
  return {
    ok: false as const,
    detail: e.message,
    error: { code: e.reason, name: e.assetName, reason: e.message },
  };
}

export default async function designAssetRoutes(app: FastifyInstance): Promise<void> {
  /** 创建暂存资料集（创建弹窗首个文件选择时惰性调用）：developer 级 */
  app.post('/api/projects/:projectId/design-asset-sets', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    return { ok: true, set: await createDraftSet(projectId, user) };
  });

  /** 单份上传：新建资产 v1 / 同名替换新版本 / 同 SHA 幂等去重（设计 §5.2/§5.3）。
   *  请求体上限 28MiB（base64 膨胀 + JSON 开销）；先授权后业务校验 */
  app.post('/api/design-asset-sets/:setId/files', { bodyLimit: ASSET_BODY_LIMIT }, async (req, reply) => {
    const user = requestUser(req);
    const { setId } = setIdParam.parse(req.params);
    const set = await getSetRow(setId);
    await requireProjectRole(user, Number(set.project_id), 'developer');
    const parsed = uploadBody.parse(req.body ?? {});
    try {
      const out = await uploadAsset(setId, user, parsed);
      return reply.code(201).send({ ok: true, ...out });
    } catch (e) {
      if (e instanceof AssetInvalidError) return reply.code(400).send(assetInvalidReply(e));
      throw e;
    }
  });

  /** 用途标记修改（staged：保存需求时随清单固定，设计 §5.3） */
  app.patch('/api/design-asset-sets/:setId/assets/:assetId', async req => {
    const user = requestUser(req);
    const { setId, assetId } = assetIdParam.parse(req.params);
    const set = await getSetRow(setId);
    await requireProjectRole(user, Number(set.project_id), 'developer');
    const { purpose } = purposeBody.parse(req.body ?? {});
    return { ok: true, asset: await patchAssetPurpose(setId, assetId, user, purpose) };
  });

  /** 删除：draft 集硬删（释放额度）；bound 集 tombstone（当前清单不变，保存后剔除，设计 §5.3） */
  app.delete('/api/design-asset-sets/:setId/assets/:assetId', async req => {
    const user = requestUser(req);
    const { setId, assetId } = assetIdParam.parse(req.params);
    const set = await getSetRow(setId);
    await requireProjectRole(user, Number(set.project_id), 'developer');
    return { ok: true, ...(await deleteAsset(setId, assetId, user)) };
  });

  /** 下载/预览字节（设计 §5.5）：viewer 级 + 资产归属该需求 bound 集（跨集 404）；
   *  inline 仅限上传时已验证位图（png/jpeg/webp），其余类型 422——SVG/HTML/CSS/ZIP 永不内联。
   *  二进制包络例外先例 = task-comparison/image；nosniff + private,no-store，无公开永久链接。 */
  app.get('/api/requirements/:idOrCode/design-assets/:assetId/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：字节流 opt-out 压缩
    const user = requestUser(req);
    const idOrCode = z.object({ idOrCode: z.string().min(1) }).parse(req.params).idOrCode;
    const assetId = z.object({ assetId: z.coerce.number().int().positive() }).parse(req.params).assetId;
    const row = await findRequirement(idOrCode);
    if (!row) return reply.code(404).send({ ok: false, detail: `需求 ${idOrCode} 不存在` });
    await requireProjectRole(user, Number(row.project_id), 'viewer');
    const { version, disposition, roundNo } = contentQuery.parse(req.query ?? {});
    const out = await getAssetContentForDownload(Number(row.id), assetId, version, disposition, roundNo);
    return reply
      .type(out.mime)
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(out.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });
}