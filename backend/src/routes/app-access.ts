import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  getAppAccess, putAppAccess, revealAppAccessPassword, clearAppAccessPassword, listAppAccessEvents,
} from '../services/app-access-service';
// REQ-2026-1764（设计 D2）：app-access 写操作统一审计标注（既有 project_event fail-closed 审计逐字不动，并存不冲突）
import { annotateAudit } from '../services/audit-service';

/**
 * REQ-2026-1601：产线应用访问信息端点（契约 docs/design/2026-12-19-req-2026-1601-app-access.md §3）。
 * 门禁：读 viewer / 写与明文查看与清除与审计回读 manager（requireProjectRole 既有三档，admin 直通）。
 * 明文查看为「DTO 只暴露 secretHint」约定的显式例外：独立端点 + confirm literal + 审计先行（服务层 fail-closed）。
 */

const projectIdParam = z.object({ id: z.coerce.number().int().positive() });

// 访问 URL：http(s) 开头、无空白、≤512；裸 IP/域名由前端补全 scheme（设计 §4.4），后端严格校验
const accessUrlSchema = z.string().trim().min(1).max(512)
  .regex(/^https?:\/\/\S+$/i, '访问 URL 须以 http:// 或 https:// 开头');

const putAccessBody = z.object({
  accessUrl: accessUrlSchema,
  loginName: z.string().trim().max(128).optional().default(''),
  // 初始密码：不 trim（首尾空格可能是密码本体）；空串/缺省 = 保留已存凭证（AGENTS.md secrets 约定）
  initialPassword: z.string().max(128).optional().default(''),
});

// 显式确认（仿 design-digest confirm 先例）：防误触，literal true 之外一律 400
const confirmBody = z.object({ confirm: z.literal(true) });

const eventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(200).optional().default(50) });

export default async function appAccessRoutes(app: FastifyInstance): Promise<void> {
  // 读掩码信息（viewer 级）：未登记 access=null；绝不返回密文/明文
  app.get('/api/projects/:id/app-access', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'viewer');
    return { ok: true, access: await getAppAccess(id) };
  });

  // 登记/编辑（manager 级）：空密码 = 保留已存凭证；UPSERT 显式 updated_at
  app.put('/api/projects/:id/app-access', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const body = putAccessBody.parse(req.body ?? {});
    const r = await putAppAccess(id, user, body);
    // URL/登录名非凭证可留痕（先例同口径）；初始密码只记 passwordSet 布尔，值不落审计
    annotateAudit(req, { action: 'app_access.save', resourceType: 'project', resourceId: String(id), projectId: id, detail: { accessUrl: body.accessUrl, loginName: body.loginName, passwordSet: body.initialPassword !== '' } });
    return { ok: true, access: r };
  });

  // 明文查看（manager 级 + 显式 confirm；审计先行 fail-closed）：明文仅此响应体一处暴露
  app.post('/api/projects/:id/app-access/reveal-password', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    confirmBody.parse(req.body ?? {});
    const password = await revealAppAccessPassword(id, user);
    annotateAudit(req, { action: 'app_access.reveal', resourceType: 'project', resourceId: String(id), projectId: id, detail: {} });
    return { ok: true, password };
  });

  // 清除初始密码（manager 级 + 显式 confirm）：不可逆；URL/登录名保留
  app.post('/api/projects/:id/app-access/clear-password', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    confirmBody.parse(req.body ?? {});
    const r = await clearAppAccessPassword(id, user);
    annotateAudit(req, { action: 'app_access.clear', resourceType: 'project', resourceId: String(id), projectId: id, detail: {} });
    return { ok: true, access: r };
  });

  // 审计回读（manager 级）：三 kind 白名单服务层常量；不入动态 feed
  app.get('/api/projects/:id/app-access/events', async req => {
    const user = requestUser(req);
    const { id } = projectIdParam.parse(req.params);
    await requireProjectRole(user, id, 'manager');
    const q = eventsQuery.parse(req.query ?? {});
    return { ok: true, items: await listAppAccessEvents(id, q.limit) };
  });
}