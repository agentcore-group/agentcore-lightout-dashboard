import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser } from '../auth-context';
import { AdapterError } from '../domain/ports';
import { listMcpTokens, mcpTokenBody, mcpTokenNameSchema, putMcpToken } from '../services/platform-mcp-token-service';
// REQ-2026-1764（设计 D2/D3）：平台凭证写审计——只留实例名与 passwordSet 布尔，令牌值绝不落审计
import { annotateAudit } from '../services/audit-service';

/**
 * REQ-2026-1693 内置 MCP 安装令牌（设计 §5.3）：
 * PUT 仅 admin（quickstart 安装编排以 admin bearer 自动登记；人工兜底同口）；
 * GET 登录用户可读就绪状态（预检/向导展示），绝不回值。
 */
export default async function platformMcpTokenRoutes(app: FastifyInstance): Promise<void> {
  const nameParam = z.object({ name: mcpTokenNameSchema });

  app.get('/api/platform-mcp-tokens', async req => {
    requestUser(req);
    return { ok: true, tokens: await listMcpTokens() };
  });

  app.put('/api/platform-mcp-tokens/:name', async req => {
    const user = requestUser(req);
    if (user.role !== 'admin') throw new AdapterError('仅管理员可登记安装令牌');
    const { name } = nameParam.parse(req.params);
    const body = mcpTokenBody.parse(req.body);
    const r = await putMcpToken(name, body.token, user.id);
    annotateAudit(req, { action: 'credential.update', resourceType: 'integration', resourceId: name, detail: { instance: name, passwordSet: true } });
    return { ok: true, ...r };
  });
}