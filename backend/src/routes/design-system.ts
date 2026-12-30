import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  DS_BODY_LIMIT, MAX_DS_BASE64_CHARS, DsZipError,
} from '../services/design-system-zip';
import {
  getSystem, patchSystem, uploadVersion, listVersions, getVersionDetail,
  getVersionZip, getVersionFile, listEvents,
} from '../services/design-system-service';

/**
 * 项目级设计规范路由（REQ-2026-1513 / DTC-02，设计 docs/design/2026-12-14-req-2026-1513-design-system.md §5）。
 * 门禁纪律与需求域一致（REQ-2026-1489 落点）：全局 Bearer 钩子自动覆盖（无新白名单）；
 * 写操作（上传/设默认/停用/改信息）= manager（项目配置权限）；读操作 = viewer。
 * 版本归属路径项目校验（跨项目 404 不泄露存在性，服务层 requireVersion）。
 * ZIP 语义校验错误（DsZipError）→ 400 结构化 {code,entries,entryTotal}（仿 AssetInvalidError 先例），
 * detail/entries 只含元数据，绝不携带文件内容/base64/凭证。
 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const versionIdParam = z.object({
  projectId: z.coerce.number().int().positive(),
  versionId: z.coerce.number().int().positive(),
});

/** 上传契约（设计 §5.2）：裸 base64（无 data: 前缀）；name 必填性由服务层裁决（首次上传必填） */
const uploadBody = z.object({
  versionLabel: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/,
    '版本号须为 1-32 位字母/数字/._-（如 v1、1.0.0）'),
  name: z.string().trim().min(1, '规范名称不能为空').max(100, '规范名称不能超过 100 字符').optional(),
  description: z.string().max(2000, '说明不能超过 2000 字符').default(''),
  contentBase64: z.string().min(1, '文件内容不能为空').max(MAX_DS_BASE64_CHARS, '规范包不能超过 20MiB'),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 须为 64 位小写十六进制').optional(),
  fileName: z.string().max(255).optional(),
});

/** 管理动作合一（设计 §5.3）：≥1 键；defaultVersionId 归属校验在服务层 */
const patchBody = z.object({
  name: z.string().trim().min(1, '规范名称不能为空').max(100, '规范名称不能超过 100 字符').optional(),
  description: z.string().max(2000, '说明不能超过 2000 字符').optional(),
  state: z.enum(['active', 'disabled']).optional(),
  defaultVersionId: z.number().int().positive().optional(),
}).refine(v => Object.keys(v).length > 0, { message: '至少提供一个要更新的字段' });

/** 单文件下载/预览 query：path 拒绝越界/控制字符（zod 结构层），命中 inventory 由服务层 404 裁决 */
const fileQuery = z.object({
  path: z.string().min(1).max(255)
    .refine(p => !p.includes('..') && !p.startsWith('/') && !p.includes('\\') && !/[\x00-\x1f\x7f]/.test(p),
      { message: '文件路径无效' }),
  disposition: z.enum(['attachment', 'inline']).default('attachment'),
});

const eventsQuery = z.object({ limit: z.coerce.number().int().positive().max(100).default(50) });

/** ZIP 语义校验错误 → 400 结构化（entries ≤20 条 + 总数，路由层截断） */
function dsInvalidReply(e: DsZipError) {
  return {
    ok: false as const,
    detail: e.message,
    error: {
      code: e.reason,
      entries: e.entries.slice(0, 20),
      ...(e.entryTotal !== undefined ? { entryTotal: e.entryTotal } : {}),
    },
  };
}

export default async function designSystemRoutes(app: FastifyInstance): Promise<void> {
  /** 规范概要（未配置 system:null）：viewer 级 */
  app.get('/api/projects/:projectId/design-system', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, system: await getSystem(projectId) };
  });

  /** 管理动作（改信息/设默认/停用/启用）：manager 级（项目配置权限，验收 3） */
  app.patch('/api/projects/:projectId/design-system', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const patch = patchBody.parse(req.body ?? {});
    return { ok: true, system: await patchSystem(projectId, user, patch) };
  });

  /** 上传规范 ZIP（同步校验，成功 201 落不可变版本；失败 400 结构化/422，不落库不动默认）。
   *  请求体上限 28MiB（base64 膨胀 + JSON 开销）；先授权后业务校验 */
  app.post('/api/projects/:projectId/design-system/versions', { bodyLimit: DS_BODY_LIMIT }, async (req, reply) => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const parsed = uploadBody.parse(req.body ?? {});
    try {
      const out = await uploadVersion(projectId, user, parsed);
      return reply.code(201).send({ ok: true, ...out });
    } catch (e) {
      if (e instanceof DsZipError) return reply.code(400).send(dsInvalidReply(e));
      throw e;
    }
  });

  /** 版本历史（不含字节）：viewer 级 */
  app.get('/api/projects/:projectId/design-system/versions', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, versions: await listVersions(projectId) };
  });

  /** 版本详情 + 完整校验结果（inventory 可用文件 + 忽略项）：viewer 级；跨项目 404 */
  app.get('/api/projects/:projectId/design-system/versions/:versionId', async req => {
    const user = requestUser(req);
    const { projectId, versionId } = versionIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    return { ok: true, version: await getVersionDetail(projectId, versionId) };
  });

  /** 下载原始 ZIP（二进制包络例外先例 = DTC-01 设计 §5.5）：永远 attachment + nosniff + private,no-store */
  app.get('/api/projects/:projectId/design-system/versions/:versionId/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：zip 已压缩 opt-out
    const user = requestUser(req);
    const { projectId, versionId } = versionIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const out = await getVersionZip(projectId, versionId);
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(out.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });

  /** 单文件下载/预览：viewer 级；inline 仅限已验证位图（png/jpeg/webp），其余 422；
   *  path 未命中可用清单 404；重提取 sha256 与 inventory 比对（不符 422） */
  app.get('/api/projects/:projectId/design-system/versions/:versionId/files/content', { compress: false }, async (req, reply) => { // REQ-2026-1721（D）：字节流 opt-out 压缩
    const user = requestUser(req);
    const { projectId, versionId } = versionIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { path, disposition } = fileQuery.parse(req.query ?? {});
    const out = await getVersionFile(projectId, versionId, path, disposition);
    return reply
      .type(out.mime)
      .header('Content-Disposition', `${disposition}; filename*=UTF-8''${encodeURIComponent(out.fileName)}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Cache-Control', 'private, no-store')
      .send(out.bytes);
  });

  /** 变更审计（版本切换/回退记录，验收 4）：viewer 级 */
  app.get('/api/projects/:projectId/design-system/events', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'viewer');
    const { limit } = eventsQuery.parse(req.query ?? {});
    return { ok: true, events: await listEvents(projectId, limit) };
  });
}