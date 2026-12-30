import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod/v4';
import {
  createAcrRepository,
  getAcrTag,
  listAcrRepositories,
  listAcrTags,
  updateAcrRepositoryVisibility,
} from './acr.js';
import { toAcrError } from './errors.js';
import { configureCredential } from './credentials.js';
import {
  mergeAcrDefaults,
  requireAcrDefaults,
  resolveAcrDefaults,
} from './config.js';

export function resolveAcrArguments(args, env = process.env) {
  return requireAcrDefaults(mergeAcrDefaults(args, env));
}

export function resolveAcrListArguments(args, env = process.env) {
  const defaults = resolveAcrDefaults(env);
  const instanceId = String(
    args.instanceId || defaults.instanceId || ''
  ).trim();
  if (!instanceId) {
    throw new Error(
      '缺少 ACR 实例 ID。请为 MCP 部署设置 ACR_INSTANCE_ID 环境变量。'
    );
  }
  const explicitNamespace = String(args.namespace ?? '').trim();
  const namespace = explicitNamespace || defaults.namespace || '';
  if (!namespace) {
    throw new Error(
      '缺少 ACR 命名空间。请传入 namespace，或为 MCP 部署设置 ACR_NAMESPACE 环境变量。'
    );
  }
  return { ...args, instanceId, namespace };
}
import {
  GET_TAG_TOOL_NAME,
  LIST_REPOS_TOOL_NAME,
  LIST_TAGS_TOOL_NAME,
  LIST_TOOLS_SUMMARY_TOOL_NAME,
  DESCRIBE_TOOL_NAME,
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_NAME,
  UPDATE_VISIBILITY_TOOL_NAME,
} from './meta.js';

const inputSchema = {
  repoName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('Image repository name, e.g. payment-service'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .optional()
    .describe('Repository summary; defaults to repoName'),
  detail: z.string().trim().optional().describe('Repository detailed description'),
  tagImmutability: z
    .boolean()
    .optional()
    .describe('Enable immutable image tags'),
  region: z
    .string()
    .trim()
    .optional()
    .describe(
      'ACR region, e.g. cn-beijing; defaults to ALIBABA_CLOUD_REGION or the Aliyun CLI config'
    ),
  autoCreateNamespace: z
    .boolean()
    .default(false)
    .describe('Auto-create the namespace if it does not exist'),
};

const updateVisibilityInputSchema = {
  repoName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('Image repository name, e.g. payment-service'),
  repoType: z
    .enum(['PUBLIC', 'PRIVATE'])
    .describe('Target visibility: PUBLIC or PRIVATE. Use PUBLIC in the test environment so K8s can pull without imagePullSecrets'),
  summary: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .optional()
    .describe('Repository summary; omit to keep current'),
  detail: z.string().trim().optional().describe('Repository description; omit to keep current'),
  tagImmutability: z
    .boolean()
    .optional()
    .describe('Enable immutable tags; omit to keep current'),
  region: z
    .string()
    .trim()
    .optional()
    .describe(
      'ACR region, e.g. cn-beijing; defaults to ALIBABA_CLOUD_REGION or the Aliyun CLI config'
    ),
};

const regionSchema = z
  .string()
  .trim()
  .optional()
  .describe(
    'ACR region, e.g. cn-beijing; defaults to ALIBABA_CLOUD_REGION or the Aliyun CLI config'
  );

const namespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .optional()
  .describe('ACR namespace; defaults to ACR_NAMESPACE. Pass docker.io to query the public mirror library');

const pageNoSchema = z.number().int().positive().default(1).describe('Page number, from 1');
const pageSizeSchema = z
  .number()
  .int()
  .positive()
  .max(100)
  .default(30)
  .describe('Page size, max 100, default 30');

const listReposInputSchema = {
  namespace: namespaceSchema,
  repoName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .optional()
    .describe('Filter by repository name'),
  repoStatus: z
    .string()
    .trim()
    .optional()
    .describe('Filter by repository status, e.g. NORMAL or DISABLED'),
  pageNo: pageNoSchema,
  pageSize: pageSizeSchema,
  region: regionSchema,
};

const listTagsInputSchema = {
  repoName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('Image repository name, e.g. nba-dev or library/python'),
  namespace: namespaceSchema,
  pageNo: pageNoSchema,
  pageSize: pageSizeSchema,
  region: regionSchema,
};

const getTagInputSchema = {
  repoName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('Image repository name, e.g. nba-dev or library/python'),
  tag: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('Image tag, e.g. latest, 3.11-slim, or a commit SHA'),
  namespace: namespaceSchema,
  region: regionSchema,
};

export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  // 宿主注入的阿里云凭证（平台凭证服务解析，可能随轮换 / STS 续期变化）：每次创建实例时更新
  configureCredential(env);
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // 紧凑工具发现（平台统一约定）：summary 永不截断，describe 按需取单工具 schema。
  function addDiscoveryTools(srv) {
    const toJson = (tool) => {
      const obj = normalizeObjectSchema(tool.inputSchema);
      return obj ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' }) : { type: 'object', properties: {} };
    };
    const shortDesc = (d) => {
      const t = String(d || '').trim();
      const s = t.split(/(?<=[.!?])\s/)[0] || t;
      return s.length > 140 ? s.slice(0, 137) + '...' : s;
    };
    const jsonResult = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });
    srv.registerTool(LIST_TOOLS_SUMMARY_TOOL_NAME, {
      title: 'List tools (compact summary)',
      description: 'Compact tool discovery: every tool name + title + one-line description, WITHOUT input schemas (small output, never truncated). Prefer over a full tools/list when truncation is possible; then call describe_tool for exact parameters.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async () => {
      const tools = Object.entries(srv._registeredTools).filter(([, t]) => t.enabled)
        .map(([name, t]) => ({ name, title: t.title, description: shortDesc(t.description) }));
      return jsonResult({ success: true, count: tools.length, tools });
    });
    srv.registerTool(DESCRIBE_TOOL_NAME, {
      title: 'Describe one tool (full schema)',
      description: 'Return the full inputSchema, description and annotations of ONE tool by name (same schema as tools/list). Use after list_tools_summary. Unknown name returns UNKNOWN_TOOL.',
      inputSchema: { name: z.string().trim().min(1).describe('Tool name, e.g. create_acr_repository') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, async (args) => {
      const tool = srv._registeredTools[args.name];
      if (!tool || !tool.enabled) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ success: false, code: 'UNKNOWN_TOOL', message: `未知工具: ${args.name}。用 list_tools_summary 查看可用工具名。` }, null, 2) }] };
      }
      return jsonResult({ success: true, name: args.name, title: tool.title, description: tool.description, inputSchema: toJson(tool), annotations: tool.annotations });
    });
  }

  server.registerTool(
    TOOL_NAME,
    {
      title: 'Create ACR image repository',
      description:
        'Create an image repository in an ACR Enterprise instance. Only repoName is required; instance and namespace are fixed by ACR_INSTANCE_ID/ACR_NAMESPACE, and repo type defaults to ACR_DEFAULT_REPO_TYPE (PRIVATE if unset). The namespace must exist unless autoCreateNamespace=true. Idempotent: an existing repo returns success=true, existed=true and its real repoType (warning if it differs), without modifying it. Use PUBLIC in the test environment so K8s pulls without imagePullSecrets.',
      inputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const resolved = resolveAcrArguments(args, env);
        const result = await createAcrRepository(resolved);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                toAcrError(error, {
                  autoCreateNamespace: args.autoCreateNamespace,
                }),
                null,
                2
              ),
            },
          ],
        };
      }
    }
  );

  server.registerTool(
    UPDATE_VISIBILITY_TOOL_NAME,
    {
      title: 'Update ACR repository visibility',
      description:
        'Change an existing ACR Enterprise repository visibility (PUBLIC/PRIVATE). Reads the current repo first; if the target type matches, returns changed=false (idempotent). Otherwise calls UpdateRepository and re-reads to confirm. Needs cr:GetRepository and cr:UpdateRepository. Use PUBLIC in the test environment for pulls without imagePullSecrets; PUBLIC exposes the image, so ensure it contains no secrets.',
      inputSchema: updateVisibilityInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const resolved = resolveAcrArguments(args, env);
        const result = await updateAcrRepositoryVisibility(resolved);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: JSON.stringify(toAcrError(error), null, 2),
            },
          ],
        };
      }
    }
  );


  server.registerTool(
    LIST_REPOS_TOOL_NAME,
    {
      title: 'List ACR repositories (read-only)',
      description:
        'List image repositories in an ACR Enterprise instance with pagination. namespace defaults to ACR_NAMESPACE; pass namespace=docker.io to check whether public mirrors (docker.io/library/python, etc.) are synced. Filter by repoName/repoStatus. Read-only; needs cr:ListRepository.',
      inputSchema: listReposInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const resolved = resolveAcrListArguments(args, env);
        const result = await listAcrRepositories(resolved);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(toAcrError(error), null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    LIST_TAGS_TOOL_NAME,
    {
      title: 'List ACR repository tags (read-only)',
      description:
        'List image tags of an ACR Enterprise repository with pagination: tag/digest/imageId/imageSize/status/update time. Use to confirm a commit SHA was pushed or a public base-image tag exists. repoName required; namespace defaults to ACR_NAMESPACE. Read-only; needs cr:ListRepoTag.',
      inputSchema: listTagsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const resolved = resolveAcrListArguments(args, env);
        const result = await listAcrTags(resolved);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(toAcrError(error), null, 2) }],
        };
      }
    }
  );

  server.registerTool(
    GET_TAG_TOOL_NAME,
    {
      title: 'Get ACR image tag summary (read-only)',
      description:
        'Get a tag summary (digest, imageId, imageSize, status, create/update time) from an ACR Enterprise repository — a read-only manifest summary without config/layers. Use to confirm a base-image tag exists before referencing it in a Dockerfile. repoName and tag required; namespace defaults to ACR_NAMESPACE. Read-only; needs cr:GetRepoTag.',
      inputSchema: getTagInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        const resolved = resolveAcrListArguments(args, env);
        const result = await getAcrTag(resolved);
        return {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify(toAcrError(error), null, 2) }],
        };
      }
    }
  );

  addDiscoveryTools(server);
  return server;
}
