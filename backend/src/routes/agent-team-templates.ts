import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser } from '../auth-context';
import { AdapterError } from '../domain/ports';
import { deleteTemplate, getTemplate, getTemplateAsset, listTemplates } from '../services/agent-team-template-service';
import { exportPackageFromTemplate, importPackageBuffer } from '../services/agent-team-package-service';

/**
 * Agent 团队模板库（REQ-2026-1598，契约 = docs/design/2026-12-19-req-2026-1598-agent-team-template.md §3.5）：
 * 平台级资产浏览放开到全体登录用户（模板零密钥，敏感度与 viewer 级配置抽屉同档，REQ-2026-1544 先例）；
 * 删除仅 admin（422 中文 detail）；路径 C 导出在 routes/agent-teams.ts（requireProjectManager）。
 * REQ-2026-1693 additive：包级导入（admin，与删除同档）/包级导出（登录用户，zip 二进制 no-store）。
 * 全局错误映射沿用：ZodError→400 / AuthError→401 / AdapterError→422。
 */
export default async function agentTeamTemplateRoutes(app: FastifyInstance): Promise<void> {
  const idParam = z.object({ id: z.coerce.number().int().positive() });
  const assetParams = z.object({ id: z.coerce.number().int().positive(), assetName: z.string().min(1).max(64) });

  // 列表（摘要 DTO，不含 manifest 全文；REQ-2026-1693 additive 增 packageFormatVersion?/hasPackage）
  app.get('/api/agent-team-templates', async req => {
    requestUser(req);
    return { ok: true, templates: await listTemplates() };
  });

  // REQ-2026-1693 包级导入（仅 admin；§3 全校验流水线；撞名非覆盖 422，overwrite 仅 admin）
  const importPackageBody = z.object({
    packageBase64: z.string().min(1, '请上传模板包'),
    name: z.string().trim().min(1).max(64).refine(v => !/[\u0000-\u001f\u007f]/.test(v), '模板名不能包含换行或控制字符').optional(),
    description: z.string().trim().max(256).optional(),
    overwrite: z.boolean().optional(),
  });
  app.post('/api/agent-team-templates/import-package', async req => {
    const user = requestUser(req);
    if (user.role !== 'admin') throw new AdapterError('仅管理员可导入团队模板包');
    const body = importPackageBody.parse(req.body);
    const buf = Buffer.from(body.packageBase64, 'base64');
    const { template, warnings } = await importPackageBuffer(buf, {
      name: body.name, description: body.description, overwrite: body.overwrite,
      user: { id: user.id, role: user.role },
    });
    return { ok: true, template, warnings };
  });

  // REQ-2026-1693 包级导出（登录用户，与详情/资产同档，零密钥；zip 二进制 + no-store）
  app.get('/api/agent-team-templates/:id/export-package', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：zip 已压缩 opt-out
    requestUser(req);
    const { id } = idParam.parse(req.params);
    const { zip, fileName } = await exportPackageFromTemplate(id);
    reply.header('Content-Type', 'application/zip');
    reply.header('Content-Disposition', `attachment; filename="${encodeURIComponent(fileName)}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
    reply.header('Cache-Control', 'no-store');
    return reply.send(zip);
  });

  // 详情（manifest + secretsRequired 派生 + assets 元数据，不含 zip 本体）
  app.get('/api/agent-team-templates/:id', async req => {
    requestUser(req);
    const { id } = idParam.parse(req.params);
    return { ok: true, template: await getTemplate(id) };
  });

  // zip 资产（模板预填专用；zip 只进响应体，与创建向导 upload 同语义；不做缓存头）
  app.get('/api/agent-team-templates/:id/assets/:assetName', async (req, reply) => {
    requestUser(req);
    const { id, assetName } = assetParams.parse(req.params);
    reply.header('Cache-Control', 'no-store');
    return { ok: true, ...(await getTemplateAsset(id, assetName)) };
  });

  // 删除（仅 admin；资产 FK CASCADE 级联）
  app.delete('/api/agent-team-templates/:id', async req => {
    const user = requestUser(req);
    if (user.role !== 'admin') throw new AdapterError('仅管理员可删除模板');
    const { id } = idParam.parse(req.params);
    await deleteTemplate(id);
    return { ok: true };
  });
}