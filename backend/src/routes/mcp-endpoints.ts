import type { FastifyInstance } from 'fastify';
import {
  authorizeMcpRequest, dispatchMcpRequest, listMcpHostDefinitions, McpEndpointError,
} from '../services/mcp-host-service';

/**
 * MCP 协议端点（《mcp-host-in-dashboard》D1 / D6 / D7）：POST {BASE_PATH}/<服务名>/mcp。
 *
 * - 不在 /api/* 的会话鉴权范围内：由宿主按该服务的安装令牌校验（401 / 503 / 404 由宿主给出状态）。
 * - 无状态 Streamable HTTP（JSON 响应）：每个请求新建服务端实例与 transport，响应关闭后释放；
 *   GET / DELETE 等方法返回 405（不提供 SSE 会话）。
 * - 请求体由 Fastify 按 JSON 解析后交给 SDK transport；在途请求经宿主登记，停机排水时会等待。
 */
export default async function mcpEndpointRoutes(app: FastifyInstance): Promise<void> {
  for (const def of listMcpHostDefinitions()) {
    const url = `/${def.name}/mcp`;

    app.post(url, async (req, reply) => {
      let api;
      try {
        api = await authorizeMcpRequest(def.name, req.headers.authorization);
      } catch (e) {
        if (e instanceof McpEndpointError) return reply.code(e.status).send({ ok: false, detail: e.message });
        throw e;
      }
      if (req.body === undefined || req.body === null) {
        return reply.code(400).send({ ok: false, detail: 'MCP 请求体不能为空' });
      }
      // 响应由 SDK transport 直接写回原始响应对象，Fastify 不再参与该响应的发送
      reply.hijack();
      await dispatchMcpRequest(def.name, api, req.raw, reply.raw, req.body);
      return reply;    });

    app.route({
      method: ['GET', 'HEAD', 'PUT', 'PATCH', 'DELETE'],
      url,
      handler: async (_req, reply) => {
        reply.header('allow', 'POST');
        return reply.code(405).send({ ok: false, detail: 'MCP 端点仅支持 POST（无状态 Streamable HTTP，不提供 SSE 会话）' });
      },
    });
  }
}
