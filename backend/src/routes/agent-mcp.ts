import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import { checkAgentMcp, setupYunxiaoMcp } from '../services/agent-mcp-service';

/**
 * Agent 云效 MCP 能力校验与一键配置：
 *  - check：下发前只读校验目标 Agent 是否挂载云效/Codeup MCP；
 *  - setup：创建/复用工作空间云效托管 MCP 并挂载到目标 Agent（触发重新部署，长耗时同步等待）。
 */

const projectIdParam = z.object({ projectId: z.coerce.number().int().positive() });
const agentIdSchema = z.string().max(64).optional();

export default async function agentMcpRoutes(app: FastifyInstance): Promise<void> {
  /** 下发前校验（agentId 缺省 = 按派发规则自动解析目标）
   *  REQ-2026-1489：服务开发者下发链路的只读预检 → developer 级 */
  app.get('/api/projects/:projectId/agent-mcp/check', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'developer');
    const { agentId } = z.object({ agentId: agentIdSchema }).parse(req.query);
    return { ok: true, ...(await checkAgentMcp(projectId, agentId)) };
  });

  /** 一键配置：创建/复用云效 MCP 并挂载到目标 Agent（可能耗时 1~3 分钟）
   *  REQ-2026-1489：改 Agent 挂载并触发重新部署，属团队/平台配置 → manager 级 */
  app.post('/api/projects/:projectId/agent-mcp/setup', async req => {
    const user = requestUser(req);
    const { projectId } = projectIdParam.parse(req.params);
    await requireProjectRole(user, projectId, 'manager');
    const { agentId } = z.object({ agentId: agentIdSchema }).parse(req.body ?? {});
    return { ok: true, ...(await setupYunxiaoMcp(projectId, agentId)) };
  });
}