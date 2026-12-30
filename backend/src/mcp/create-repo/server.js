import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod/v4';
import {
  requireOrganizationId,
  resolveYunxiaoConfig,
  resolvePlatformConfig,
} from './config.js';
import { RepositoryArgumentError, toMcpError } from './errors.js';
import {
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_CREATE_BRANCH,
  TOOL_CREATE_MR,
  TOOL_CREATE_REPOSITORY,
  TOOL_GET_BRANCH,
  TOOL_GET_CURRENT_USER,
  TOOL_GET_MR,
  TOOL_GET_PLATFORM_CONFIG,
  TOOL_GET_NAMESPACE,
  TOOL_GET_REPOSITORY,
  TOOL_LIST_BRANCHES,
  TOOL_LIST_GROUPS,
  TOOL_LIST_MRS,
  TOOL_MERGE_MR,
  TOOL_REVIEW_MR,
  TOOL_LIST_TOOLS_SUMMARY,
  TOOL_DESCRIBE_TOOL,
} from './meta.js';
import {
  buildCreateRepositoryBody,
  resolveRepositoryPath,
  summarizeNamespace,
  summarizeRepository,
} from './repository.js';
import { createYunxiaoClient } from './yunxiao.js';

const templateProjectSchema = z
  .object({
    templateProjectId: z
      .union([z.string(), z.number()])
      .describe('Template repository ID'),
    templateType: z
      .union([z.string(), z.number()])
      .optional()
      .describe('Template type'),
    syncAllBranches: z.boolean().optional().describe('Sync all template branches'),
  })
  .optional();

const createInputSchema = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .describe('Repository name, e.g. nba-suggestion-app'),
  path: z
    .string()
    .trim()
    .optional()
    .describe(
      'Repository path; derived from name by default (pass explicitly for non-ASCII names). Letters, digits, dot, underscore, hyphen only'
    ),
  namespaceId: z
    .union([z.string(), z.number()])
    .optional()
    .describe(
      'Group ID; defaults to YUNXIAO_DEFAULT_NAMESPACE_PATH, else the org root (fails when group control is enabled)'
    ),
  namespacePath: z
    .string()
    .trim()
    .optional()
    .describe(
      'Full group path, e.g. <orgId>/nba; mutually exclusive with namespaceId. Required (or use the default group) when group control is enabled'
    ),
  visibility: z
    .enum(['private', 'internal'])
    .default('private')
    .describe('Visibility: private, or internal (org-wide)'),
  description: z
    .string()
    .max(65535)
    .optional()
    .describe('Repository description'),
  readMeType: z
    .enum(['EMPTY', 'USER_GUIDE'])
    .optional()
    .describe('Auto-create README: EMPTY or USER_GUIDE'),
  repositoryTags: z
    .array(z.string())
    .optional()
    .describe('Repository tag names, max 20'),
  createParentPath: z
    .boolean()
    .default(false)
    .describe('Auto-create the group parent path if missing'),
  templateProject: templateProjectSchema,
  dryRun: z
    .boolean()
    .default(false)
    .describe('Validate and return the create request preview only'),
  verify: z
    .boolean()
    .default(true)
    .describe('Re-fetch the repository after creation to confirm'),
  protectMain: z
    .boolean()
    .default(true)
    .describe(
      'Auto-create the main protected branch at creation: no direct push, MR required with 1 approval, self-approval ALLOWED (platform agents share one Codeup identity). Set false only for special repos; do not hand-configure review gates afterwards.'
    ),
};

const getRepositoryInputSchema = {
  repositoryId: z
    .union([z.string(), z.number()])
    .describe('Repository ID, or URL-encoded full path'),
};

const getNamespaceInputSchema = {
  namespaceId: z
    .union([z.string(), z.number()])
    .describe('Group ID or full group path, e.g. <orgId>/nba'),
};

const getUserInputSchema = {};

const listGroupsInputSchema = {
  search: z
    .string()
    .trim()
    .optional()
    .describe('Fuzzy search by group name or path'),
  page: z.number().int().positive().default(1).describe('Page number, from 1'),
  perPage: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(100)
    .describe('Page size, max 100'),
};

const branchRepositoryIdSchema = z
  .union([z.string(), z.number()])
  .describe('Repository ID (numeric preferred) or full path, e.g. 7767091');

const branchNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .describe('Branch name, e.g. feature/team-shoutbox');

const createBranchInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  branch: branchNameSchema,
  ref: z
    .string()
    .trim()
    .min(1)
    .default('main')
    .describe('Source branch or commit, default main'),
};

const getBranchInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  branchName: branchNameSchema,
};

const listBranchesInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  page: z.number().int().positive().default(1).describe('Page number, from 1'),
  perPage: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(100)
    .describe('Page size, max 100'),
  sort: z
    .enum(['name_asc', 'name_desc', 'updated_asc', 'updated_desc'])
    .optional()
    .describe('Sort order'),
  search: z.string().trim().optional().describe('Search by branch name'),
};

const createChangeRequestInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  title: z
    .string()
    .trim()
    .min(1)
    .max(256)
    .describe('Merge request title'),
  sourceBranch: branchNameSchema.describe('Source branch, e.g. feature/team-shoutbox'),
  targetBranch: branchNameSchema.describe('Target branch, e.g. main'),
  description: z
    .string()
    .max(10000)
    .optional()
    .describe('Merge request description'),
  sourceProjectId: z
    .union([z.string(), z.number()])
    .optional()
    .describe('Source repo numeric ID; defaults to repositoryId or auto-lookup'),
  targetProjectId: z
    .union([z.string(), z.number()])
    .optional()
    .describe('Target repo numeric ID; defaults to repositoryId or auto-lookup'),
  reviewerUserIds: z
    .array(z.string().trim().min(1))
    .optional()
    .describe('Reviewer user IDs'),
  workItemIds: z
    .string()
    .trim()
    .optional()
    .describe('Linked work-item IDs, comma-separated'),
  triggerAIReviewRun: z
    .boolean()
    .default(false)
    .describe('Trigger AI review, default false'),
};

const getChangeRequestInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  localId: z
    .union([z.string(), z.number()])
    .describe('Merge request local ID (localId)'),
};

const listChangeRequestsInputSchema = {
  repositoryId: branchRepositoryIdSchema
    .optional()
    .describe('Optional: filter by repository; omit to list org-wide merge requests'),
  page: z.number().int().positive().default(1).describe('Page number, from 1'),
  perPage: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(20)
    .describe('Page size, max 100'),
  state: z
    .enum(['opened', 'merged', 'closed'])
    .optional()
    .describe('State filter: opened / merged / closed'),
  search: z.string().trim().optional().describe('Search by title keyword'),
  orderBy: z
    .enum(['created_at', 'updated_at'])
    .optional()
    .describe('Order-by field'),
  sort: z.enum(['asc', 'desc']).optional().describe('Sort direction'),
};

const mergeChangeRequestInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  localId: z
    .union([z.string(), z.number()])
    .describe('Merge request local ID (localId)'),
  mergeType: z
    .enum(['ff-only', 'no-fast-forward', 'squash', 'rebase'])
    .default('no-fast-forward')
    .describe('Merge method, default no-fast-forward'),
  mergeMessage: z.string().trim().optional().describe('Merge commit message'),
  removeSourceBranch: z
    .boolean()
    .default(false)
    .describe('Delete the source branch after merge, default false'),
};

const reviewChangeRequestInputSchema = {
  repositoryId: branchRepositoryIdSchema,
  localId: z
    .union([z.string(), z.number()])
    .describe('Merge request local ID (localId)'),
  reviewOpinion: z
    .enum(['PASS', 'NOT_PASS'])
    .describe('Review conclusion: PASS approves, NOT_PASS rejects. Required to satisfy protection minimumApproval before merge.'),
  reviewComment: z
    .string()
    .trim()
    .optional()
    .describe('Optional review comment submitted with the opinion'),
};

function textResult(payload, isError = false) {
  return {
    isError,
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorResult(error) {
  return textResult(toMcpError(error), true);
}

function parseNamespaceId(value) {
  const namespaceId = Number.parseInt(String(value), 10);
  if (!Number.isInteger(namespaceId) || namespaceId <= 0) {
    throw new RepositoryArgumentError(
      `namespaceId 必须是正整数，收到 "${value}"。`,
      'INVALID_NAMESPACE_ID'
    );
  }
  return namespaceId;
}

function resolveConfigAndOrg(args, env) {
  const config = resolveYunxiaoConfig({
    organizationId: args.organizationId,
    env,
  });
  const organizationId = requireOrganizationId(config, args.organizationId);
  return { config, organizationId };
}

async function resolveCloneUsernameSafely(client, organizationId) {
  try {
    return await client.resolveCloneUsername({ organizationId });
  } catch {
    return null;
  }
}

function buildAuthReport(config, cloneUsername) {
  return {
    tokenSource: config.tokenSource,
    gitUser: config.gitUser,
    gitUserSource: config.gitUserSource,
    httpsCloneUsername: cloneUsername || null,
  };
}

function isGroupControlError(error) {
  const text = [
    error?.message,
    error?.body?.errorDescription,
    error?.body?.errorMessage,
  ]
    .filter(Boolean)
    .join(' ');
  return (
    error?.statusCode === 403 &&
    (error?.code === 'SYSTEM_FORBIDDEN_ERROR' || /组管控|空间下直接创建/.test(text))
  );
}

function summarizeGroups(namespaces) {
  return (namespaces || []).map(summarizeNamespace).filter(Boolean);
}

async function loadGroupsSafely(client, organizationId) {
  try {
    const result = await client.listNamespaces({
      organizationId,
      kind: 'group',
      page: 1,
      perPage: 100,
    });
    return summarizeGroups(result.namespaces);
  } catch {
    return [];
  }
}

async function resolveConfiguredNamespace(client, organizationId, defaultNamespace) {
  if (defaultNamespace.id) {
    return {
      id: defaultNamespace.id,
      namespace: null,
      source: 'default',
      configured: defaultNamespace,
    };
  }
  if (!defaultNamespace.path) {
    return null;
  }
  const result = await client.getNamespace({
    organizationId,
    namespaceId: defaultNamespace.path,
  });
  const namespace = result.namespace;
  const id = Number.parseInt(String(namespace?.id ?? ''), 10);
  if (!Number.isInteger(id) || id <= 0) {
    throw new RepositoryArgumentError(
      `默认代码组 "${defaultNamespace.path}" 的响应中没有有效 ID。`,
      'INVALID_NAMESPACE'
    );
  }
  return {
    id,
    namespace,
    source: 'default',
    configured: defaultNamespace,
  };
}

export async function resolveTargetNamespace(
  client,
  organizationId,
  args,
  defaultNamespace = null
) {
  if (
    args.namespaceId !== undefined &&
    args.namespaceId !== null &&
    args.namespacePath
  ) {
    throw new RepositoryArgumentError(
      'namespaceId 与 namespacePath 只能指定一个。',
      'INVALID_NAMESPACE'
    );
  }
  if (args.namespaceId !== undefined && args.namespaceId !== null) {
    return {
      id: parseNamespaceId(args.namespaceId),
      namespace: null,
      source: 'argument',
    };
  }
  if (args.namespacePath) {
    const result = await client.getNamespace({
      organizationId,
      namespaceId: args.namespacePath,
    });
    const namespace = result.namespace;
    const id = Number.parseInt(String(namespace?.id ?? ''), 10);
    if (!Number.isInteger(id) || id <= 0) {
      throw new RepositoryArgumentError(
        `代码组 "${args.namespacePath}" 的响应中没有有效 ID。`,
        'INVALID_NAMESPACE'
      );
    }
    return { id, namespace, source: 'argument' };
  }
  if (defaultNamespace) {
    const resolved = await resolveConfiguredNamespace(
      client,
      organizationId,
      defaultNamespace
    );
    if (resolved) {
      return resolved;
    }
  }
  return { id: undefined, namespace: null, source: 'none' };
}

// main 保护分支的安全默认：禁直推、走 MR、需 1 个审批，但允许自审
// （平台所有 Agent 共用同一 Codeup 身份，作者=评审，不开自审会死锁）。
const MAIN_PROTECTION_MERGE_SETTING = Object.freeze({
  allowMergeRequestRoles: [40],
  isAllowSelfApproval: true,
  isAllowSourceBranchPushUserApproval: false,
  isRequireDiscussionProcessed: true,
  isRequired: true,
  isResetApprovalWhenNewPush: true,
  minimumApproval: 1,
  mrMode: 'general',
});

async function protectMainBranch(client, organizationId, repositoryId, warnings) {
  try {
    const result = await client.createProtectedBranch({
      organizationId,
      repositoryId,
      branch: 'main',
      allowMergeRoles: [40],
      allowPushRoles: [],
      mergeRequestSetting: { ...MAIN_PROTECTION_MERGE_SETTING },
    });
    return {
      branch: 'main',
      applied: true,
      selfApproval: true,
      required: true,
      minimumApproval: 1,
      directPush: false,
      statusCode: result.statusCode,
    };
  } catch (error) {
    const code = error?.code || '';
    if (error?.statusCode === 409 || /ALREADY_EXISTS/i.test(code)) {
      return { branch: 'main', applied: false, alreadyExists: true };
    }
    warnings.push(
      `main 保护分支自动设置失败（${code || error?.message || error}）；仓库已创建，请人工核对保护分支与自审设置（isAllowSelfApproval 须为 true）。`
    );
    return {
      branch: 'main',
      applied: false,
      error: code || String(error?.message || error),
    };
  }
}

export async function createCodeupRepository(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const path = resolveRepositoryPath(args.name, args.path);
  const target = await resolveTargetNamespace(
    client,
    organizationId,
    args,
    config.defaultNamespace
  );
  const body = buildCreateRepositoryBody(
    { ...args, namespaceId: target.id },
    path
  );
  const warnings = [];
  if (target.source === 'none') {
    warnings.push(
      '未指定代码组；若企业开启组管控，创建会被拒绝。请传 namespacePath，或配置 YUNXIAO_DEFAULT_NAMESPACE_PATH。'
    );
  }

  const requestPreview = {
    method: 'POST',
    path: `/oapi/v1/codeup/organizations/${organizationId}/repositories`,
    createParentPath: Boolean(args.createParentPath),
    body,
  };

  if (args.dryRun) {
    return {
      success: true,
      dryRun: true,
      organizationId,
      request: requestPreview,
      namespace: summarizeNamespace(target.namespace),
      namespaceSource: target.source,
      usedDefaultNamespace: target.source === 'default',
      defaultNamespace: config.defaultNamespace,
      warnings,
      auth: buildAuthReport(config, null),
    };
  }

  let created;
  try {
    created = await client.createRepository({
      organizationId,
      body,
      createParentPath: Boolean(args.createParentPath),
    });
  } catch (error) {
    if (isGroupControlError(error)) {
      const groups = await loadGroupsSafely(client, organizationId);
      throw new RepositoryArgumentError(
        '企业已开启代码组管控，不能直接在组织空间下创建代码库。请指定 namespacePath（例如 <orgId>/example），或配置 YUNXIAO_DEFAULT_NAMESPACE_PATH。',
        'GROUP_CONTROL_REQUIRED',
        { groups, defaultNamespace: config.defaultNamespace }
      );
    }
    throw error;
  }
  const createdRepository = created.repository;
  if (!createdRepository || typeof createdRepository !== 'object') {
    throw new RepositoryArgumentError(
      '云效创建代码库的响应不是有效对象，无法确认创建结果。',
      'MISSING_REPOSITORY'
    );
  }
  if (createdRepository.id === undefined || createdRepository.id === null) {
    throw new RepositoryArgumentError(
      '云效创建代码库的响应中没有代码库 ID，无法确认创建结果。',
      'MISSING_REPOSITORY_ID'
    );
  }

  let repository = createdRepository;
  let verified = false;
  if (args.verify !== false) {
    const fetched = await client.getRepository({
      organizationId,
      repositoryId: createdRepository.id,
    });
    if (fetched.repository?.id !== undefined) {
      repository = fetched.repository;
      verified = true;
    }
  }

  const cloneUsername = await resolveCloneUsernameSafely(
    client,
    organizationId
  );

  // 建库即自动设置 main 保护分支（含自审），不再由 TL 事后手配。
  // 平台所有 Agent 共用同一 Codeup 身份，isAllowSelfApproval=true 是避免 MR 死锁的关键默认。
  let protection = null;
  if (args.protectMain !== false) {
    protection = await protectMainBranch(client, organizationId, repository.id, warnings);
  }

  return {
    success: true,
    ...summarizeRepository(repository, {
      organizationId,
      gitUser: cloneUsername || config.gitUser,
    }),
    namespace:
      summarizeNamespace(target.namespace) ||
      (repository.namespace
        ? summarizeNamespace(repository.namespace)
        : null),
    namespaceSource: target.source,
    usedDefaultNamespace: target.source === 'default',
    defaultNamespace: config.defaultNamespace,
    request: {
      name: body.name,
      path: body.path,
      visibility: body.visibility,
      namespaceId: body.namespaceId ?? null,
    },
    warnings,
    verified,
    protection,
    auth: buildAuthReport(config, cloneUsername),
  };
}

export async function listCodeupGroups(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const page = args.page || 1;
  const perPage = args.perPage || 100;
  const result = await client.listNamespaces({
    organizationId,
    kind: 'group',
    page,
    perPage,
    search: args.search,
  });
  const groups = summarizeGroups(result.namespaces);
  return {
    success: true,
    organizationId,
    page,
    perPage,
    total: groups.length,
    groups,
    defaultNamespace: config.defaultNamespace,
    auth: buildAuthReport(config, null),
  };
}

export async function getCodeupRepository(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.getRepository({
    organizationId,
    repositoryId: args.repositoryId,
  });
  const cloneUsername = await resolveCloneUsernameSafely(
    client,
    organizationId
  );
  return {
    success: true,
    ...summarizeRepository(result.repository, {
      organizationId,
      gitUser: cloneUsername || config.gitUser,
    }),
    namespace: summarizeNamespace(result.repository?.namespace),
    auth: buildAuthReport(config, cloneUsername),
  };
}

export async function getCodeupNamespace(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.getNamespace({
    organizationId,
    namespaceId: args.namespaceId,
  });
  return {
    success: true,
    ...summarizeNamespace(result.namespace),
    organizationId,
    auth: buildAuthReport(config, null),
  };
}

export async function getCurrentYunxiaoUser(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.getCurrentUser();
  let httpsCloneUsername = null;
  if (result.user?.id) {
    try {
      const clone = await client.getHttpsCloneUsername({
        organizationId,
        userId: result.user.id,
      });
      httpsCloneUsername = clone.httpsCloneUsername;
    } catch {
      httpsCloneUsername = null;
    }
  }
  return {
    success: true,
    authenticatedUser: {
      id: result.user?.id ?? null,
      name: result.user?.name ?? null,
      lastOrganization: result.user?.lastOrganization ?? null,
      createdAt: result.user?.createdAt ?? null,
      httpsCloneUsername,
    },
    organizationId,
    configuredGitUser: config.gitUser,
    gitUserMatches: Boolean(
      config.gitUser && result.user?.name === config.gitUser
    ),
    defaultNamespace: config.defaultNamespace,
    auth: buildAuthReport(config, httpsCloneUsername),
  };
}

export async function createCodeupBranch(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.createBranch({
    organizationId,
    repositoryId: args.repositoryId,
    branch: args.branch,
    ref: args.ref,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    branch: result.branch,
  };
}

export async function getCodeupBranch(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.getBranch({
    organizationId,
    repositoryId: args.repositoryId,
    branchName: args.branchName,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    branch: result.branch,
  };
}

export async function listCodeupBranches(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.listBranches({
    organizationId,
    repositoryId: args.repositoryId,
    page: args.page,
    perPage: args.perPage,
    sort: args.sort,
    search: args.search,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    page: args.page,
    perPage: args.perPage,
    count: result.branches.length,
    branches: result.branches,
  };
}

export async function createCodeupChangeRequest(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.createChangeRequest({
    organizationId,
    repositoryId: args.repositoryId,
    title: args.title,
    sourceBranch: args.sourceBranch,
    targetBranch: args.targetBranch,
    description: args.description,
    sourceProjectId: args.sourceProjectId,
    targetProjectId: args.targetProjectId,
    reviewerUserIds: args.reviewerUserIds,
    workItemIds: args.workItemIds,
    triggerAIReviewRun: args.triggerAIReviewRun,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    changeRequest: result.changeRequest,
  };
}

export async function getCodeupChangeRequest(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.getChangeRequest({
    organizationId,
    repositoryId: args.repositoryId,
    localId: args.localId,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    changeRequest: result.changeRequest,
  };
}

export async function listCodeupChangeRequests(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.listChangeRequests({
    organizationId,
    repositoryId: args.repositoryId,
    page: args.page,
    perPage: args.perPage,
    state: args.state,
    search: args.search,
    orderBy: args.orderBy,
    sort: args.sort,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId ?? null,
    page: args.page,
    perPage: args.perPage,
    count: result.changeRequests.length,
    changeRequests: result.changeRequests,
  };
}

export async function mergeCodeupChangeRequest(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.mergeChangeRequest({
    organizationId,
    repositoryId: args.repositoryId,
    localId: args.localId,
    mergeType: args.mergeType,
    mergeMessage: args.mergeMessage,
    removeSourceBranch: args.removeSourceBranch,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    changeRequest: result.changeRequest,
  };
}

export async function reviewCodeupChangeRequest(args, options = {}) {
  const env = options.env || process.env;
  const { config, organizationId } = resolveConfigAndOrg(args, env);
  const client = createYunxiaoClient(config, options.clientOptions);
  const result = await client.reviewChangeRequest({
    organizationId,
    repositoryId: args.repositoryId,
    localId: args.localId,
    reviewOpinion: args.reviewOpinion,
    reviewComment: args.reviewComment,
  });
  return {
    success: true,
    organizationId,
    repositoryId: args.repositoryId,
    localId: args.localId,
    reviewOpinion: args.reviewOpinion,
    result: result.result,
  };
}

export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  const clientOptions = options.clientOptions;
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    TOOL_CREATE_REPOSITORY,
    {
      title: 'Create Yunxiao Codeup repository',
      description:
        'Create a Codeup repository via Yunxiao OpenAPI using GIT_USER/GIT_PAT. Defaults to YUNXIAO_DEFAULT_NAMESPACE_PATH when no group is given; orgs with group control cannot create at the org root. Supports visibility, description, README, tags and templates. dryRun=true returns a request preview only.',
      inputSchema: createInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await createCodeupRepository(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_REPOSITORY,
    {
      title: 'Get Yunxiao Codeup repository',
      description:
        'Get a Codeup repository by ID or full path: URL, default branch, visibility and other basics.',
      inputSchema: getRepositoryInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await getCodeupRepository(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_NAMESPACE,
    {
      title: 'Get Yunxiao Codeup group',
      description:
        'Get a Codeup group (namespace) by ID or full path to obtain the namespaceId needed for repository creation. If the path is unknown, call list_codeup_groups first.',
      inputSchema: getNamespaceInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await getCodeupNamespace(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_LIST_GROUPS,
    {
      title: 'List Yunxiao Codeup groups',
      description:
        'List Codeup groups (namespaces): ID, name, full path, visibility. Orgs with group control should pick a namespacePath here before creating a repository.',
      inputSchema: listGroupsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await listCodeupGroups(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_PLATFORM_CONFIG,
    {
      title: 'Get platform non-secret config',
      description:
        'Return non-secret platform config from the server environment: Codeup group/URL, ACR instance and registry domains, RDS connection info, K8s cluster/Ingress, Git user, etc. Never returns secrets such as GIT_PAT or RDS_PG_PASSWORD.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        return textResult(resolvePlatformConfig(env));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_CURRENT_USER,
    {
      title: 'Get current Yunxiao user',
      description:
        'Get the Yunxiao user for the current GIT_PAT to verify credentials; also returns the configured GIT_USER.',
      inputSchema: getUserInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await getCurrentYunxiaoUser(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_CREATE_BRANCH,
    {
      title: 'Create Codeup branch',
      description:
        'Create a branch in a Codeup repository. Prefer a numeric repositoryId; ref defaults to main. An existing branch returns a Yunxiao error; check with get_codeup_branch or list_codeup_branches first.',
      inputSchema: createBranchInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await createCodeupBranch(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_BRANCH,
    {
      title: 'Get Codeup branch',
      description:
        'Get branch detail by repository and branch name: latest commit and whether it is the default branch.',
      inputSchema: getBranchInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await getCodeupBranch(args, { env, clientOptions }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_LIST_BRANCHES,
    {
      title: 'List Codeup branches',
      description:
        'List repository branches with pagination, sorting and name search: branch name, latest commit, default-branch flag.',
      inputSchema: listBranchesInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await listCodeupBranches(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_CREATE_MR,
    {
      title: 'Create Codeup merge request',
      description:
        'Create a Codeup merge request (MR). Prefer a numeric repositoryId; sourceBranch is the feature branch, targetBranch usually main. sourceProjectId/targetProjectId default to repositoryId or auto-lookup. AI review is off by default.',
      inputSchema: createChangeRequestInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await createCodeupChangeRequest(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_MR,
    {
      title: 'Get Codeup merge request',
      description:
        'Get a merge request by repository and localId: state (opened/merged/closed), merge status, source/target branches and author.',
      inputSchema: getChangeRequestInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await getCodeupChangeRequest(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_LIST_MRS,
    {
      title: 'List Codeup merge requests',
      description:
        'List merge requests org-wide or per repository, with state (opened/merged/closed), title search, pagination and sorting. Use to confirm whether an MR was created/merged.',
      inputSchema: listChangeRequestsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await listCodeupChangeRequests(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_MERGE_MR,
    {
      title: 'Merge Codeup merge request',
      description:
        'Merge a Codeup merge request. Defaults: mergeType=no-fast-forward, removeSourceBranch=false. Merging is irreversible; confirm state and branches with get_codeup_change_request first.',
      inputSchema: mergeChangeRequestInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await mergeCodeupChangeRequest(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_REVIEW_MR,
    {
      title: 'Review Codeup merge request',
      description:
        'Submit a review opinion (PASS/NOT_PASS) on a Codeup merge request. When main protection requires approval (minimumApproval>=1), call this with PASS before merge_codeup_change_request, otherwise merge returns 405. Platform agents share one Codeup identity and main protection allows self-approval, so the TL can approve its own team MR after content review. Confirm MR state with get_codeup_change_request first.',
      inputSchema: reviewChangeRequestInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await reviewCodeupChangeRequest(args, { env, clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  // 紧凑工具发现（与 create-flow 一致）：summary 永不截断，describe 按需取单工具 schema。
  const toolToJsonSchema = (tool) => {
    const obj = normalizeObjectSchema(tool.inputSchema);
    return obj
      ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' })
      : { type: 'object', properties: {} };
  };
  const shortDescription = (description) => {
    const text = String(description || '').trim();
    const firstSentence = text.split(/(?<=[.!?])\s/)[0] || text;
    return firstSentence.length > 140 ? firstSentence.slice(0, 137) + '...' : firstSentence;
  };

  server.registerTool(
    TOOL_LIST_TOOLS_SUMMARY,
    {
      title: 'List tools (compact summary)',
      description:
        'Compact tool discovery: returns every tool name + title + one-line description, WITHOUT input schemas (small output, never truncated). Prefer this over a full tools/list when the listing may be truncated; then call describe_tool with a tool name to get its exact parameters.',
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
      description:
        'Return the full inputSchema, description and annotations of ONE tool by name (same schema as tools/list). Use after list_tools_summary to get exact parameters without fetching the whole tool list. Unknown name returns UNKNOWN_TOOL.',
      inputSchema: {
        name: z.string().trim().min(1).describe('Tool name, e.g. review_codeup_change_request'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      const tool = server._registeredTools[args.name];
      if (!tool || !tool.enabled) {
        return errorResult(
          new RepositoryArgumentError(
            `未知工具: ${args.name}。请用 list_tools_summary 查看可用工具名。`,
            'UNKNOWN_TOOL'
          )
        );
      }
      return textResult({
        success: true,
        name: args.name,
        title: tool.title,
        description: tool.description,
        inputSchema: toolToJsonSchema(tool),
        annotations: tool.annotations,
      });
    }
  );

  return server;
}
