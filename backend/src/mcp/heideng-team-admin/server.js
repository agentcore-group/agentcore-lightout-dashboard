import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod/v4';
import { TeamAdminError, toMcpError } from './errors.js';
import { listProjectTeams, refreshTeamToken } from './dashboard.js';
import {
  SERVER_NAME, SERVER_VERSION,
  TOOL_REFRESH_TEAM_TOKEN, TOOL_LIST_PROJECT_TEAMS, TOOL_LIST_TOOLS_SUMMARY, TOOL_DESCRIBE_TOOL,
} from './meta.js';

function textResult(payload, isError = false) {
  return { isError, content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }] };
}
function errorResult(error) {
  return textResult(toMcpError(error), true);
}

export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  // 宿主注入的服务回调（《mcp-host-in-dashboard》D2/D4）：提供时，BFF 代理类工具改为进程内直调
  const host = options.host || null;
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    TOOL_LIST_PROJECT_TEAMS,
    {
      title: 'List project agent teams',
      description: '列出项目已导入的 Agent 团队（teamId/teamName/region/workspaceId/verifiedBy），只读。用于刷新前确认目标团队。',
      inputSchema: { projectId: z.number().int().positive().describe('项目 id') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try { return textResult(await listProjectTeams(args, { env, host })); }
      catch (error) { return errorResult(error); }
    }
  );

  server.registerTool(
    TOOL_REFRESH_TEAM_TOKEN,
    {
      title: 'Refresh team Matrix token (self-service)',
      description:
        '自助刷新项目团队的 Matrix access token：复用 dashboard import 接口重新导入团队（内部完成 SSO + 以当前 SECRET_MASTER_KEY 加密落库新 token）。用于团队 token 密文因密钥轮换/过期失效后，QA/TL 无需人工输入 SSO 密码即可恢复下发链路。SSO 密码由 MCP 从 K8s Secret 读取，绝不回显。injectContract=false 不重复注入契约。',
      inputSchema: {
        projectId: z.number().int().positive().describe('项目 id'),
        teamId: z.string().trim().optional().describe('目标团队 id（缺省取项目首个团队）'),
        userName: z.string().trim().optional().describe('SSO 用户名（缺省用团队 verifiedBy）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (args) => {
      try { return textResult(await refreshTeamToken(args, { env, host })); }
      catch (error) { return errorResult(error); }
    }
  );

  const toolToJsonSchema = (tool) => {
    const obj = normalizeObjectSchema(tool.inputSchema);
    return obj ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' }) : { type: 'object', properties: {} };
  };
  const shortDescription = (description) => {
    const text = String(description || '').trim();
    const firstSentence = text.split(/(?<=[.!?。])\s/)[0] || text;
    return firstSentence.length > 140 ? firstSentence.slice(0, 137) + '...' : firstSentence;
  };

  server.registerTool(
    TOOL_LIST_TOOLS_SUMMARY,
    {
      title: 'List tools (compact summary)',
      description: '紧凑工具发现：返回全部工具 name+title+首句描述（不含 schema，永不截断）。',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const tools = Object.entries(server._registeredTools)
        .filter(([, tool]) => tool.enabled)
        .map(([name, tool]) => ({ name, title: tool.title, description: shortDescription(tool.description) }));
      return textResult({ success: true, count: tools.length, tools });
    }
  );

  server.registerTool(
    TOOL_DESCRIBE_TOOL,
    {
      title: 'Describe one tool (full schema)',
      description: '按工具名返回单个工具的完整 inputSchema/描述/annotations。未知工具名报 UNKNOWN_TOOL。',
      inputSchema: { name: z.string().trim().min(1).describe('工具名，如 refresh_team_token') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const tool = server._registeredTools[args.name];
      if (!tool || !tool.enabled) {
        return errorResult(new TeamAdminError(`未知工具: ${args.name}。请用 list_tools_summary 查看。`, 'UNKNOWN_TOOL'));
      }
      return textResult({ success: true, name: args.name, title: tool.title, description: tool.description, inputSchema: toolToJsonSchema(tool), annotations: tool.annotations });
    }
  );

  return server;
}