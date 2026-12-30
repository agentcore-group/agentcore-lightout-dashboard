import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod/v4';
import { InspectError, toMcpError } from './errors.js';
import { queryDb } from './db.js';
import { getPodLogs, getWorkloadStatus } from './k8s.js';
import {
  SERVER_NAME, SERVER_VERSION,
  TOOL_QUERY_DB, TOOL_GET_POD_LOGS, TOOL_GET_WORKLOAD_STATUS,
  TOOL_LIST_TOOLS_SUMMARY, TOOL_DESCRIBE_TOOL,
  TOOL_GET_PROJECT_OVERVIEW, TOOL_SEARCH_PROJECT_CODE,
} from './meta.js';
import { getProjectOverview, searchProjectCode } from './project.js';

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
    TOOL_QUERY_DB,
    {
      title: 'Query heideng database (read-only)',
      description:
        '对 heideng-dashboard 的 RDS PostgreSQL 库执行只读 SQL。仅允许单条 SELECT / WITH…SELECT；写/DDL/多语句被拒绝，且在 READ ONLY 事务中执行（Postgres 兜底）。返回列名与行（行数截断保护）。凭证不回显。用于排查需求/任务/事件等数据。',
      inputSchema: {
        sql: z.string().trim().min(1).describe('只读 SQL，单条 SELECT 或 WITH…SELECT'),
        maxRows: z.number().int().positive().optional().describe('返回行数上限（默认 200，服务端有硬上限）'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return textResult(await queryDb(args, { env, host }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_POD_LOGS,
    {
      title: 'Read pod logs (in-cluster, read-only)',
      description:
        '集群内只读：按 podName 或 labelSelector 读取应用 Pod 日志尾部（如 heideng 命名空间的 heideng-api）。受保护命名空间禁止。previous=true 读崩溃前容器日志。用于排查 dashboard 运行日志。',
      inputSchema: {
        namespace: z.string().trim().min(1).describe('命名空间，如 heideng'),
        podName: z.string().trim().optional().describe('指定 Pod 名（与 labelSelector 二选一）'),
        labelSelector: z.string().trim().optional().describe('标签选择器，如 app=heideng-api'),
        container: z.string().trim().optional().describe('容器名（多容器 Pod 时）'),
        tailLines: z.number().int().positive().optional().describe('日志尾行数，默认 200，上限 2000'),
        previous: z.boolean().optional().describe('读上一次崩溃容器日志'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return textResult(await getPodLogs(args, { env, host }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_WORKLOAD_STATUS,
    {
      title: 'Read workload status (in-cluster, read-only)',
      description:
        '集群内只读：Deployment 副本/conditions + 所属 Pod 状态/重启次数 + 关联 Events。用于排查应用就绪/重启。受保护命名空间禁止。',
      inputSchema: {
        namespace: z.string().trim().min(1).describe('命名空间，如 heideng'),
        name: z.string().trim().min(1).describe('Deployment 名称，如 heideng-api'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return textResult(await getWorkloadStatus(args, { env, host }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  // 项目上下文包 P3（设计 §4.4）：项目全貌拉取通道（只读；与派发注入段同源，全量不截断到推送预算）
  server.registerTool(
    TOOL_GET_PROJECT_OVERVIEW,
    {
      title: 'Project overview (read-only)',
      description:
        '项目业务全貌概览：业务背景 + 项目档案综述 + 在途需求 + 需求依赖边 + 最近交付台账（与派发注入段同源同口径，全量不截断到推送预算）。只读；凭证不回显。用于开工前理解项目现状。',
      inputSchema: {
        projectCode: z.string().trim().min(1).max(64)
          .regex(/^[A-Za-z0-9_.-]+$/, '项目编码仅允许字母/数字/下划线/点/连字符')
          .describe('项目编码（project.code，如 PRJ-001）'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return textResult(await getProjectOverview(args, { env, host }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_SEARCH_PROJECT_CODE,
    {
      title: 'Search project code (read-only, via BFF)',
      description:
        '需求文本 → 项目代码索引检索（免 clone）：返回符号/文件/行号/相关度命中。索引未就绪/引擎不可用/超预算如实返回 available=false，绝不现场建索引。需 BFF_BASE_URL + 管理员口令（登录模式，部署推荐）或 BFF_TOKEN（静态令牌，开发用）；凭证不回显。',
      inputSchema: {
        projectCode: z.string().trim().min(1).max(64)
          .regex(/^[A-Za-z0-9_.-]+$/, '项目编码仅允许字母/数字/下划线/点/连字符')
          .describe('项目编码（project.code）'),
        query: z.string().trim().min(1).max(200).describe('需求/想法文本（中文或英文标识符）'),
        limit: z.number().int().min(1).max(20).optional().describe('返回命中上限（默认 20）'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return textResult(await searchProjectCode(args, { env, host }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  // 紧凑工具发现（与 create-repo/create-flow 一致）：summary 永不截断，describe 按需取单工具 schema。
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
      description: '紧凑工具发现：返回全部工具 name+title+首句描述（不含 schema，输出小、永不截断）。清单可能截断时优先用它，再用 describe_tool 取单工具参数。',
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
      description: '按工具名返回单个工具的完整 inputSchema/描述/annotations（与 tools/list 一致）。未知工具名报 UNKNOWN_TOOL。',
      inputSchema: { name: z.string().trim().min(1).describe('工具名，如 query_db') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const tool = server._registeredTools[args.name];
      if (!tool || !tool.enabled) {
        return errorResult(new InspectError(`未知工具: ${args.name}。请用 list_tools_summary 查看可用工具名。`, 'UNKNOWN_TOOL'));
      }
      return textResult({
        success: true, name: args.name, title: tool.title, description: tool.description,
        inputSchema: toolToJsonSchema(tool), annotations: tool.annotations,
      });
    }
  );

  return server;
}