import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdmin, requestUser } from '../auth-context';
import { mcpTokenNameSchema } from '../services/platform-mcp-token-service';
import {
  getMcpHostConfig, listMcpHosts, listMcpHostTools, listMcpHostWorkspaces, probeMcpHost, registerMcpHostWorkspace,
  restartMcpHost, revokeMcpHostWorkspaceToken, rotateMcpHostToken, saveMcpHostConfig, startMcpHost, stopMcpHost,
} from '../services/mcp-host-service';

/**
 * MCP 宿主管理接口（《mcp-host-in-dashboard》§8 及「按工作空间的上下文与令牌」）：系统配置页「MCP 服务」调用。
 * 列表登录即可读；启停、配置、令牌轮换、就绪检查、工具清单、按工作空间的注册与注销仅 admin。
 */
const nameParam = z.object({ name: mcpTokenNameSchema });
const configBody = z.object({
  /** 非密钥配置：与已存配置合并后按各服务的 schema 规范化 */
  config: z.record(z.unknown()).optional(),
  /** 密钥：留空或省略表示保留，传 null 表示清除 */
  secrets: z.record(z.string().nullable()).optional(),
});
const workspaceParam = z.object({
  name: mcpTokenNameSchema,
  instance: z.string().trim().min(1).max(32),
  workspaceId: z.string().trim().min(1).max(64),
});
const registerBody = z.object({
  /** dashboard 的对外访问地址；省略时沿用上次保存的地址 */
  publicBaseUrl: z.string().trim().max(512).optional(),
  /** 为真时轮换该工作空间的令牌 */
  rotate: z.boolean().optional(),
});

export default async function mcpHostRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/mcp-hosts', async req => {
    requestUser(req);
    return { ok: true, hosts: await listMcpHosts() };
  });

  app.post('/api/mcp-hosts/:name/start', async req => {
    const user = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, host: await startMcpHost(name, user.id) };
  });

  app.post('/api/mcp-hosts/:name/stop', async req => {
    const user = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, host: await stopMcpHost(name, user.id) };
  });

  app.post('/api/mcp-hosts/:name/restart', async req => {
    const user = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, host: await restartMcpHost(name, user.id) };
  });

  app.get('/api/mcp-hosts/:name/config', async req => {
    requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, ...(await getMcpHostConfig(name)) };
  });

  app.put('/api/mcp-hosts/:name/config', async req => {
    const user = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    const body = configBody.parse(req.body ?? {});
    return { ok: true, ...(await saveMcpHostConfig(name, body, user.id)) };
  });

  app.post('/api/mcp-hosts/:name/token/rotate', async req => {
    const user = requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, ...(await rotateMcpHostToken(name, user.id)) };
  });

  app.get('/api/mcp-hosts/:name/probe', async req => {
    requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, ...(await probeMcpHost(name)) };
  });

  app.get('/api/mcp-hosts/:name/tools', async req => {
    requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, tools: await listMcpHostTools(name) };
  });

  // 已导入的工作空间，以及各自的专属令牌与 AgentCore 注册状态
  app.get('/api/mcp-hosts/:name/workspaces', async req => {
    requireAdmin(req);
    const { name } = nameParam.parse(req.params);
    return { ok: true, ...(await listMcpHostWorkspaces(name)) };
  });

  // 为某个工作空间签发专属令牌，并把 MCP 注册到该工作空间的 AgentCore（不自动挂载到 Agent）
  app.post('/api/mcp-hosts/:name/workspaces/:instance/:workspaceId/register', async req => {
    const user = requireAdmin(req);
    const { name, instance, workspaceId } = workspaceParam.parse(req.params);
    const body = registerBody.parse(req.body ?? {});
    return { ok: true, ...(await registerMcpHostWorkspace(name, { instance, workspaceId, ...body }, user.id)) };
  });

  // 注销某个工作空间的专属令牌
  app.post('/api/mcp-hosts/:name/workspaces/:instance/:workspaceId/revoke', async req => {
    const user = requireAdmin(req);
    const { name, instance, workspaceId } = workspaceParam.parse(req.params);
    return { ok: true, ...(await revokeMcpHostWorkspaceToken(name, { instance, workspaceId, region: '' }, user.id)) };
  });
}
