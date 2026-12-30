/**
 * agent-review MCP（BFF 内原生 TS，《mcp-host-in-dashboard》D5）。
 * 由宿主服务（mcp-host-service）调用 createAgentReviewServer({ env, host }) 取得 McpServer 实例并挂到 /agent-review/mcp。
 */
export {
  createAgentReviewServer, resolveAgentReviewEnv, AGENT_REVIEW_SERVER_NAME, AGENT_REVIEW_SERVER_VERSION,
} from './server';
export type { AgentReviewEnv } from './server';
export { createDefaultAgentReviewHost, closeAgentReviewHostResources } from './host';
export type { AgentReviewHost, DefaultAgentReviewHostOptions, DashboardDbResult } from './host';
export { resolveAgentReviewMatrixContext } from '../../services/agent-review-mcp-host-service';
export type { AgentReviewMatrixConfig } from '../../services/agent-review-mcp-host-service';
