import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { normalizeObjectSchema } from '@modelcontextprotocol/sdk/server/zod-compat.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { z } from 'zod/v4';
import {
  analyzeAppYaml,
  analyzeAppYamlInput,
  collectRequiredSecrets,
  AppYamlError,
} from './app-yaml.js';
import {
  resolveYunxiaoConfig,
  resolveDevopsConfig,
  requireOrganizationId,
  mergeFlowPlatformVariables,
  resolveDefaultVariableGroupNames,
  resolveDefaultTemplatePipelineId,
} from './config.js';
import { createDevopsClient } from './devops.js';
import { toMcpError } from './errors.js';
import {
  deleteK8sTempResources,
  getK8sPodLogs,
  getK8sSecretKeys,
  getK8sWorkloadStatus,
  restartK8sDeployment,
  TEMP_CLUSTER_KINDS,
  TEMP_NAMESPACED_KINDS,
} from './k8s.js';
import {
  SERVER_NAME,
  SERVER_VERSION,
  TOOL_CLONE_FLOW,
  TOOL_CREATE_FLOW,
  TOOL_DELETE_FLOW_PIPELINE,
  TOOL_ENSURE_VAR_GROUP,
  TOOL_FLOW_DIAGNOSTICS,
  TOOL_GET_FLOW,
  TOOL_GET_FLOW_RUN,
  TOOL_K8S_DELETE_TEMP,
  TOOL_K8S_POD_LOGS,
  TOOL_K8S_RESTART_DEPLOYMENT,
  TOOL_K8S_SECRET_KEYS,
  TOOL_K8S_WORKLOAD_STATUS,
  TOOL_LIST_FLOW_PIPELINES,
  TOOL_LIST_FLOW_RUNS,
  TOOL_RUN_FLOW,
  TOOL_UPDATE_FLOW,
  TOOL_VALIDATE_YAML,
  TOOL_WAIT_FLOW_RUN,
  TOOL_LIST_TOOLS_SUMMARY,
  TOOL_DESCRIBE_TOOL,
  TOOL_START_PROJECT_DEPLOYMENT,
} from './meta.js';
import { createYunxiaoClient } from './yunxiao.js';

const yamlInputSchema = {
  appYaml: z
    .string()
    .optional()
    .describe(
      'Optional Flow pipeline YAML text (usually the contents of nba_app.yaml). When omitted, the server built-in default template (the NBA single-image + shared Ingress + external RDS shape) is used and filled with `variables`. Provide it only for custom pipeline shapes.'
    ),
  appYamlPath: z
    .string()
    .optional()
    .describe(
      'Optional local path to the Flow YAML; only in stdio mode or when ALLOW_APP_YAML_PATH=true. Omitted together with appYaml falls back to the built-in default template.'
    ),
  variables: z
    .record(
      z.string().min(1),
      z.union([z.string(), z.number(), z.boolean()])
    )
    .optional()
    .describe(
      'Template variables for {{ vars.xxx }} placeholders. Required: app.name, app.endpoint, build.dockerRegistry (ACR repo name), deploy.imagePlaceholder, deploy.secretName, deploy.serviceName. Optional: app.branch (default main), build.namespace (default nba), deploy.namespace (default nba), deploy.ingressHost (default <deploy.namespace>.<K8S_INGRESS_HOST_SUFFIX>). Platform defaults (service connections, ACR instance, Ingress IP) come from server config; explicit values win. Deprecated deploy.externalIp/externalPort are ignored with a warning.'
    ),
};

const createInputSchema = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .describe('Pipeline name, max 60 characters'),
  ...yamlInputSchema,
  variableGroupIds: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .describe(
      'Variable group IDs to link after creation (via PAT), e.g. ["2036"]. Defaults resolve from FLOW_VARIABLE_GROUP_INGRESS_IP_NAME / FLOW_VARIABLE_GROUP_RDS_PG_PASSWORD_NAME. No AK required.'
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe('Validate YAML and return a summary only; do not create'),
};

const validateInputSchema = {
  ...yamlInputSchema,
};

const getInputSchema = {
  pipelineId: z
    .union([z.string(), z.number()])
    .describe('Flow pipeline ID'),
  includeContent: z
    .boolean()
    .default(false)
    .describe('Also return the current pipeline YAML (set true before update_flow_pipeline)'),
};

const ensureVariableGroupInputSchema = {
  name: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('Variable group name; if it exists, updateExisting decides whether to overwrite'),
  description: z
    .string()
    .trim()
    .max(256)
    .optional()
    .describe('Variable group description'),
  variables: z
    .array(
      z.object({
        name: z.string().trim().min(1).describe('Variable name, e.g. RDS_PG_PASSWORD'),
        value: z.string().describe('Variable value; keep isEncrypted=true for secrets'),
        isEncrypted: z
          .boolean()
          .default(true)
          .describe('Store encrypted, default true'),
      })
    )
    .min(1)
    .describe('Variable list; duplicate names are not allowed'),
  updateExisting: z
    .boolean()
    .default(false)
    .describe('Overwrite an existing group with these variables; default false (validate only)'),
  pipelineId: z
    .union([z.string(), z.number()])
    .optional()
    .describe('Optional: link the group to this pipeline after create/validate (via PAT)'),
};

const pipelineIdSchema = z
  .union([z.string(), z.number()])
  .describe('Flow pipeline ID');

const pipelineRunIdSchema = z
  .union([z.string(), z.number()])
  .describe('Pipeline run ID (pipelineRunId)');

const cloneFlowInputSchema = {
  sourcePipelineId: pipelineIdSchema
    .optional()
    .describe(
      'Source pipeline ID; defaults to FLOW_TEMPLATE_PIPELINE_ID. Its YAML is copied verbatim'
    ),
  name: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .describe('New pipeline name; an existing same-name pipeline returns its pipelineId'),
  variableGroupIds: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .describe(
      'Optional variable group IDs, e.g. [48159, 48213]; defaults resolve from FLOW_VARIABLE_GROUP_*_NAME'
    ),
};
const updateFlowInputSchema = {
  pipelineId: pipelineIdSchema,
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .optional()
    .describe('New pipeline name, max 60 chars; omit to keep the current name'),
  ...yamlInputSchema,
  content: z
    .string()
    .optional()
    .describe(
      'Full Flow YAML text. When provided it is used directly and appYaml/appYamlPath/variables are ignored; ideal for read-modify-update via get_flow_pipeline includeContent=true'
    ),
  variableGroupIds: z
    .array(z.union([z.string(), z.number()]))
    .optional()
    .describe(
      'Optional: link these variable groups after update (via PAT); omit to leave links unchanged'
    ),
  expectedName: z
    .string()
    .trim()
    .optional()
    .describe('Optional: verify the current name before updating; mismatch is rejected to avoid editing the wrong pipeline'),
  patches: z
    .array(
      z.object({
        search: z
          .string()
          .min(1)
          .describe('Exact text to find in the current pipeline YAML; whitespace and indentation must match verbatim'),
        replace: z.string().describe('Replacement text (literal; no regex or $-substitution)'),
        replaceAll: z
          .boolean()
          .optional()
          .describe('Replace every occurrence; by default search must match exactly once'),
      })
    )
    .optional()
    .describe(
      'Server-side search/replace edits on the current YAML (read-modify-write happens on the server; no full-YAML transcription). Mutually exclusive with content/appYaml/appYamlPath/variables'
    ),
  dryRun: z
    .boolean()
    .optional()
    .describe('Preview the resulting YAML and validation without writing to Yunxiao'),
};


const runFlowInputSchema = {
  pipelineId: pipelineIdSchema,
  params: z
    .union([z.string(), z.record(z.string(), z.any())])
    .optional()
    .describe(
      'Optional full run-params object or JSON string. Empty uses pipeline defaults. Merged with runningBranchs/runningTags/envs/comment; explicit structured fields win'
    ),
  runningBranchs: z
    .record(z.string(), z.string())
    .optional()
    .describe('Optional run branches: key=repo URL, value=branch, e.g. {"https://.../repo.git":"feature/x"}'),
  runningTags: z
    .record(z.string(), z.string())
    .optional()
    .describe('Optional run tags: key=repo URL, value=tag'),
  envs: z
    .record(z.string(), z.string())
    .optional()
    .describe('Optional run variables, e.g. {"APP_ENV":"staging"}'),
  comment: z
    .string()
    .trim()
    .optional()
    .describe('Optional run comment'),
};

const getFlowRunInputSchema = {
  pipelineId: pipelineIdSchema,
  pipelineRunId: pipelineRunIdSchema,
  includeStages: z
    .boolean()
    .default(true)
    .describe('Return stage/job status detail'),
};

const waitFlowRunInputSchema = {
  pipelineId: pipelineIdSchema,
  pipelineRunId: pipelineRunIdSchema
    .optional()
    .describe('Run to wait for; omit to use the latest run of the pipeline'),
  maxWaitSeconds: z
    .number()
    .int()
    .min(0)
    .max(90)
    .default(30)
    .describe('Max seconds to wait in this call (0 = single status poll). Call again to continue waiting'),
  pollIntervalSeconds: z
    .number()
    .int()
    .min(2)
    .max(15)
    .default(5)
    .describe('Server-side polling interval'),
  includeStages: z
    .boolean()
    .default(true)
    .describe('Return stage/job status detail'),
};

const listFlowRunsInputSchema = {
  pipelineId: pipelineIdSchema,
  page: z.number().int().positive().default(1).describe('Page number, from 1'),
  perPage: z
    .number()
    .int()
    .positive()
    .max(30)
    .default(10)
    .describe('Page size, max 30'),
  status: z
    .string()
    .trim()
    .optional()
    .describe('Optional status filter: SUCCESS / FAIL / RUNNING / WAITING / CANCELED'),
  startTime: z
    .number()
    .int()
    .optional()
    .describe('Optional start time (epoch ms)'),
  endTime: z
    .number()
    .int()
    .optional()
    .describe('Optional end time (epoch ms)'),
  triggerMode: z
    .number()
    .int()
    .optional()
    .describe('Optional trigger-mode filter'),
};

const diagnosticsInputSchema = {
  pipelineId: pipelineIdSchema,
  pipelineRunId: pipelineRunIdSchema,
  tailBytes: z
    .number()
    .int()
    .positive()
    .max(60000)
    .default(16000)
    .describe('Tail bytes of the failed step log to return, default 16000'),
  pageSize: z
    .number()
    .int()
    .positive()
    .max(50000)
    .default(20000)
    .describe('Bytes read per log page, default 20000'),
  maxPages: z
    .number()
    .int()
    .positive()
    .max(20)
    .default(5)
    .describe('Max log pages to read, default 5'),
  jobId: z
    .union([z.string(), z.number()])
    .optional()
    .describe(
      'Optional job ID to read logs from (effective with stepIndex); can read successful steps too'
    ),
  stepIndex: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Optional step index (effective with jobId)'),
};

const k8sNamespaceSchema = z
  .string()
  .trim()
  .min(1)
  .max(63)
  .describe(
    'App namespace, e.g. team-checkin. System/platform namespaces (kube-system, default, nba-mcp) are blocked'
  );

const podLogsInputSchema = {
  namespace: k8sNamespaceSchema,
  podName: z
    .string()
    .trim()
    .optional()
    .describe('Pod name; if omitted, locate via labelSelector'),
  labelSelector: z
    .string()
    .trim()
    .optional()
    .describe(
      'Pod label selector, e.g. app=team-checkin; required when podName is omitted; returns logs for up to 3 matching pods'
    ),
  container: z
    .string()
    .trim()
    .optional()
    .describe('Container name; optional when the pod has a single container'),
  tailLines: z
    .number()
    .int()
    .positive()
    .max(2000)
    .default(200)
    .describe('Tail log lines, default 200, max 2000'),
  previous: z
    .boolean()
    .default(false)
    .describe('Read the previous crashed container log (set true for CrashLoopBackOff)'),
};

const workloadStatusInputSchema = {
  namespace: k8sNamespaceSchema,
  name: z.string().trim().min(1).describe('Deployment name, e.g. team-checkin'),
  includeIngress: z
    .boolean()
    .default(false)
    .describe('Also read the same-name Ingress Host and load-balancer status'),
};

const secretKeysInputSchema = {
  namespace: k8sNamespaceSchema,
  name: z
    .string()
    .trim()
    .optional()
    .describe('Secret name; omit to list keys of all Secrets in the namespace'),
  keys: z
    .array(z.string().trim().min(1))
    .optional()
    .describe(
      'Optional: check only these keys exist and are non-empty, e.g. ["SECRET_KEY"]; never returns plaintext'
    ),
};

const restartDeploymentInputSchema = {
  namespace: k8sNamespaceSchema,
  name: z.string().trim().min(1).describe('Deployment name, e.g. team-checkin'),
  dryRun: z
    .boolean()
    .default(false)
    .describe('true previews the rolling restart without changing the cluster'),
};

const deleteTempInputSchema = {
  namespace: k8sNamespaceSchema,
  labelSelector: z
    .string()
    .trim()
    .min(1)
    .describe(
      'Must include agentcore.io/temp=true; each resource label is re-checked and unlabeled resources are refused'
    ),
  kinds: z
    .array(z.enum(TEMP_NAMESPACED_KINDS))
    .optional()
    .describe(
      `Optional: limit resource kinds; default all supported (${TEMP_NAMESPACED_KINDS.join(', ')})`
    ),
  includeClusterScoped: z
    .boolean()
    .default(false)
    .describe(
      `Also clean cluster-scoped resources named <namespace>-debug* (${TEMP_CLUSTER_KINDS.join(', ')}); temp label still required`
    ),
  dryRun: z
    .boolean()
    .default(false)
    .describe('List resources that would be deleted without deleting'),
};

const listPipelinesInputSchema = {
  page: z.number().int().positive().default(1).describe('Page number, from 1'),
  perPage: z
    .number()
    .int()
    .positive()
    .max(100)
    .default(20)
    .describe('Page size, max 100'),
  name: z
    .string()
    .trim()
    .optional()
    .describe('Filter by pipeline name'),
};

const deletePipelineInputSchema = {
  pipelineId: pipelineIdSchema,
  expectedName: z
    .string()
    .trim()
    .optional()
    .describe('Optional: verify the pipeline name before deleting; mismatch is rejected'),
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

function resolveOrgForDryRun(args, env) {
  const organizationId = (
    args.organizationId ||
    env.YUNXIAO_ORGANIZATION_ID ||
    env.ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID ||
    ''
  ).trim();
  return organizationId || null;
}

function normalizeVariableGroupIds(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  const ids = value
    .map((id) => String(id ?? '').trim())
    .filter((id) => id.length > 0);
  return [...new Set(ids)];
}

async function resolveVariableGroupIdsByName({
  client,
  organizationId,
  names,
}) {
  if (!names.length) {
    return { ids: [], missing: [] };
  }
  const groups = await client.listVariableGroups({ organizationId });
  const byName = new Map(
    groups.map((group) => [String(group.name ?? '').trim(), group.id])
  );
  const ids = [];
  const missing = [];
  for (const name of names) {
    const id = byName.get(name);
    if (id === undefined || id === null || String(id).trim() === '') {
      missing.push(name);
    } else {
      ids.push(String(id));
    }
  }
  return { ids: [...new Set(ids)], missing };
}

function devopsClientFor(env, options) {
  const config = resolveDevopsConfig({ env });
  if (!config) {
    return { client: null, config: null };
  }
  const clientOptions =
    options.devopsClientOptions ||
    (options.clientOptions?.fetchImpl
      ? { fetchImpl: options.clientOptions.fetchImpl }
      : {});
  return { client: createDevopsClient(config, clientOptions), config };
}

function missingDevopsCredentialError(variableGroupIds) {
  const error = new Error(
    `流水线需要关联变量组 ${variableGroupIds.join(
      ', '
    )}，但云效 PAT 通道未能完成关联，且未配置阿里云 AK 作为回退。请确认令牌具备「流水线-读写」权限点（Region 版还需 YUNXIAO_API_BASE_URL 指向组织专属域名），或设置 ALIBABA_CLOUD_ACCESS_KEY_ID / ALIBABA_CLOUD_ACCESS_KEY_SECRET，或在云效控制台手工关联变量组后重试。`
  );
  error.code = 'DEVOPS_CREDENTIAL_REQUIRED';
  return error;
}

async function verifyVariableGroups({
  client,
  devopsClient,
  organizationId,
  pipelineId,
  requestedIds,
}) {
  // 优先云效 PAT 通道（oapi pipelineObjRel，中心版与 Region 版均可用），
  // 仅在 PAT 通道不可用或报错且配置了 AK 时回退 AK 签名的 devops RPC。
  let attached = null;
  let patError = null;
  const patCapable =
    client && typeof client.addPipelineRelations === 'function' &&
    typeof client.listPipelineRelations === 'function';
  if (patCapable) {
    try {
      await client.addPipelineRelations({
        organizationId,
        pipelineId,
        relObjectIds: requestedIds,
      });
      const { relations } = await client.listPipelineRelations({
        organizationId,
        pipelineId,
      });
      attached = relations.map((relation) => relation.id);
    } catch (error) {
      patError = error;
      attached = null;
    }
  }
  if (attached === null) {
    if (!devopsClient) {
      if (patError) {
        throw patError;
      }
      throw missingDevopsCredentialError(requestedIds);
    }
    await devopsClient.addPipelineRelations({
      organizationId,
      pipelineId,
      relObjectIds: requestedIds,
    });
    const { relations } = await devopsClient.listPipelineRelations({
      organizationId,
      pipelineId,
    });
    attached = relations.map((relation) => relation.id);
  }
  const missing = requestedIds.filter((id) => !attached.includes(id));
  if (missing.length > 0) {
    const error = new Error(
      `流水线 ${pipelineId} 已创建，但变量组 ${missing.join(
        ', '
      )} 关联后回查不到，请检查变量组 ID 是否属于当前组织，或手工在云效控制台关联。`
    );
    error.code = 'VARIABLE_GROUP_ATTACH_FAILED';
    throw error;
  }
  return { requested: requestedIds, attached, missing, checked: true };
}

export async function createFlowPipeline(args, options = {}) {
  const env = options.env || process.env;
  const analysis = analyzeAppYamlInput(
    {
      ...args,
      variables: mergeFlowPlatformVariables(args.variables, env),
    },
    env
  );
  let variableGroupIds = normalizeVariableGroupIds(args.variableGroupIds);
  const defaultVariableGroupNames = variableGroupIds.length
    ? []
    : resolveDefaultVariableGroupNames(env);

  // 变量组关联改走云效 PAT 的 oapi pipelineObjRel，因此不再硬性要求配置 AK；
  // 缺失 AK 只在 PAT 通道失败时才会暴露（见 verifyVariableGroups 的回退分支）。

  if (args.dryRun) {
    return {
      success: true,
      dryRun: true,
      name: args.name,
      organizationId: resolveOrgForDryRun(args, env),
      source: analysis.source,
      templateVersion: analysis.templateVersion,
      templateVariables: analysis.templateVariables,
      resolvedVariables: analysis.resolvedVariables,
      ignoredVariables: analysis.ignoredVariables,
      requiredSecrets: analysis.requiredSecrets,
      variableGroupIds,
      defaultVariableGroupNames,
      summary: analysis.summary,
      warnings: analysis.warnings,
    };
  }

  const config = resolveYunxiaoConfig({ organizationId: args.organizationId, env });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  const warnings = [...analysis.warnings];
  if (defaultVariableGroupNames.length > 0) {
    let resolved;
    try {
      resolved = await resolveVariableGroupIdsByName({
        client,
        organizationId,
        names: defaultVariableGroupNames,
      });
    } catch (error) {
      throw new AppYamlError(
        `读取 MCP 默认变量组失败: ${error?.message || String(error)}；已停止创建流水线，避免部署时缺少变量。`,
        'VARIABLE_GROUP_RESOLVE_FAILED'
      );
    }
    if (resolved.missing.length > 0) {
      throw new AppYamlError(
        `未找到 MCP 默认变量组: ${resolved.missing.join(
          '、'
        )}；已停止创建流水线，请检查变量组名称或云效组织。`,
        'VARIABLE_GROUP_NOT_FOUND'
      );
    }
    variableGroupIds = resolved.ids;
    warnings.push(
      `已按 MCP 默认变量组名称自动关联: ${defaultVariableGroupNames.join('、')}`
    );
  }
  const created = await client.createPipeline({
    organizationId,
    name: args.name,
    content: analysis.content,
  });

  if (!created.pipelineId) {
    throw new AppYamlError(
      '云效创建流水线的响应中没有 pipelineId，无法确认创建结果。',
      'MISSING_PIPELINE_ID'
    );
  }

  const { client: devopsClient } = devopsClientFor(env, options);
  let variableGroups = null;

  if (devopsClient || client) {
    if (variableGroupIds.length > 0) {
      variableGroups = await verifyVariableGroups({
        client,
        devopsClient,
        organizationId,
        pipelineId: created.pipelineId,
        requestedIds: variableGroupIds,
      });
    } else {
      const listClient = client ?? devopsClient;
      const { relations } = await listClient.listPipelineRelations({
        organizationId,
        pipelineId: created.pipelineId,
      });
      variableGroups = {
        requested: [],
        attached: relations.map((relation) => relation.id),
        missing: [],
        checked: true,
      };
    }
    if (
      variableGroups.attached.length === 0 &&
      analysis.requiredSecrets.length > 0
    ) {
      warnings.push(
        `流水线未关联任何变量组，但部署脚本要求变量 ${analysis.requiredSecrets.join(
          '、'
        )}；请在创建时传入 variableGroupIds，或手工在云效控制台关联变量组。`
      );
    }
  } else if (analysis.requiredSecrets.length > 0) {
    variableGroups = {
      requested: variableGroupIds,
      attached: [],
      missing: variableGroupIds,
      checked: false,
    };
    warnings.push(
      `部署脚本要求变量 ${analysis.requiredSecrets.join(
        '、'
      )}，但当前既无可用 PAT 通道也未配置 AK，无法回查流水线变量组关联关系；请检查云效令牌权限，或手工在云效控制台确认。`
    );
  }

  return {
    success: true,
    pipelineId: created.pipelineId,
    name: created.name,
    organizationId,
    credentialProfile: config.profile,
    source: analysis.source,
    templateVersion: analysis.templateVersion,
    templateVariables: analysis.templateVariables,
    resolvedVariables: analysis.resolvedVariables,
    ignoredVariables: analysis.ignoredVariables,
    requiredSecrets: analysis.requiredSecrets,
    variableGroups,
    defaultVariableGroupNames,
    summary: analysis.summary,
    warnings,
  };
}

export function validateFlowYaml(args, options = {}) {
  const env = options.env || process.env;
  const analysis = analyzeAppYamlInput(
    {
      ...args,
      variables: mergeFlowPlatformVariables(args.variables, env),
    },
    env
  );
  return {
    success: true,
    valid: true,
    source: analysis.source,
    templateVersion: analysis.templateVersion,
    templateVariables: analysis.templateVariables,
    resolvedVariables: analysis.resolvedVariables,
    ignoredVariables: analysis.ignoredVariables,
    summary: analysis.summary,
    warnings: analysis.warnings,
  };
}

function normalizeVariables(value) {
  const list = Array.isArray(value) ? value : [];
  const seen = new Set();
  return list.map((item, index) => {
    const name = String(item?.name ?? '').trim();
    if (!name) {
      throw new AppYamlError(
        `variables[${index}].name 不能为空。`,
        'INVALID_VARIABLE_GROUP'
      );
    }
    if (seen.has(name)) {
      throw new AppYamlError(
        `变量名 ${name} 重复，变量组内变量名必须唯一。`,
        'INVALID_VARIABLE_GROUP'
      );
    }
    seen.add(name);
    return {
      name,
      value: item?.value === undefined ? '' : String(item.value),
      isEncrypted: item?.isEncrypted !== false,
    };
  });
}

export async function ensureFlowVariableGroup(args, options = {}) {
  const env = options.env || process.env;
  const config = resolveYunxiaoConfig({ organizationId: args.organizationId, env });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  const name = String(args.name ?? '').trim();
  if (!name) {
    throw new AppYamlError('变量组名称不能为空。', 'INVALID_VARIABLE_GROUP');
  }
  const variables = normalizeVariables(args.variables);

  const warnings = [];
  const plainVariables = variables
    .filter((variable) => !variable.isEncrypted)
    .map((variable) => variable.name);
  if (plainVariables.length > 0) {
    warnings.push(
      `以下变量以明文存储（isEncrypted=false）：${plainVariables.join(
        '、'
      )}；密码类变量建议使用 isEncrypted=true。`
    );
  }

  const groups = await client.listVariableGroups({ organizationId });
  const existing = groups.find((group) => group.name === name) || null;
  let variableGroupId = existing?.id ?? null;
  let created = false;
  let updated = false;

  if (existing) {
    if (args.updateExisting) {
      await client.updateVariableGroup({
        organizationId,
        variableGroupId: existing.id,
        name,
        description: args.description,
        variables,
      });
      updated = true;
      warnings.push(
        `变量组 ${name}（${existing.id}）已存在，已用本次变量整体覆盖，原有变量已被替换。`
      );
    } else {
      warnings.push(
        `变量组 ${name}（${existing.id}）已存在，未做修改；如需覆盖请传 updateExisting=true。`
      );
      const existingNames = new Set(
        existing.variables.map((variable) => variable.name)
      );
      const missing = variables
        .map((variable) => variable.name)
        .filter((variableName) => !existingNames.has(variableName));
      if (missing.length > 0) {
        warnings.push(
          `已存在的变量组缺少变量：${missing.join(
            '、'
          )}；若部署需要这些变量，请传 updateExisting=true 或手工补全。`
        );
      }
    }
  } else {
    const created_result = await client.createVariableGroup({
      organizationId,
      name,
      description: args.description,
      variables,
    });
    variableGroupId = created_result.variableGroupId;
    if (!variableGroupId) {
      throw new AppYamlError(
        '云效创建变量组的响应中没有 id，无法确认创建结果。',
        'MISSING_VARIABLE_GROUP_ID'
      );
    }
    created = true;
  }

  let attachedToPipeline = null;
  if (args.pipelineId) {
    const { client: devopsClient } = devopsClientFor(env, options);
    if (!devopsClient && !client) {
      throw missingDevopsCredentialError([String(variableGroupId)]);
    }
    attachedToPipeline = await verifyVariableGroups({
      client,
      devopsClient,
      organizationId,
      pipelineId: args.pipelineId,
      requestedIds: [String(variableGroupId)],
    });
  }

  return {
    success: true,
    variableGroupId,
    name,
    organizationId,
    created,
    updated,
    variables: variables.map((variable) => ({
      name: variable.name,
      isEncrypted: variable.isEncrypted,
    })),
    attachedToPipeline,
    warnings,
  };
}

export async function getFlowPipeline(args, options = {}) {
  const env = options.env || process.env;
  const config = resolveYunxiaoConfig({ organizationId: args.organizationId, env });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  const pipeline = await client.getPipeline({
    organizationId,
    pipelineId: args.pipelineId,
  });

  const result = {
    success: true,
    pipelineId: pipeline.pipelineId,
    name: pipeline.name,
    organizationId,
    type: pipeline.type,
    createTime: pipeline.createTime,
    updateTime: pipeline.updateTime,
    pipelineConfigId: pipeline.pipelineConfigId,
    credentialProfile: config.profile,
  };

  // 关联关系优先用云效 PAT 回查（Region 版没有 AK 签名的 devops RPC 可用），
  // 失败时再退回 AK 通道；两者都不通则只告警不阻断。
  const { client: devopsClient } = devopsClientFor(env, options);
  const relationReaders = [client, devopsClient].filter(
    (item) => item && typeof item.listPipelineRelations === 'function'
  );
  if (relationReaders.length > 0) {
    let lastError = null;
    for (const reader of relationReaders) {
      try {
        const { relations } = await reader.listPipelineRelations({
          organizationId,
          pipelineId: pipeline.pipelineId,
        });
        result.variableGroups = {
          attached: relations.map((relation) => relation.id),
          checked: true,
        };
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) {
      result.variableGroups = {
        attached: [],
        checked: false,
        error: lastError?.message || String(lastError),
      };
      result.warnings = [
        `无法读取流水线变量组关联关系（${lastError?.code || 'YUNXIAO_API_ERROR'}），请检查云效令牌权限点或 AK 权限。`,
      ];
    }
  }

  if (args.includeContent) {
    const flow =
      pipeline.response?.pipelineConfig?.flow ??
      pipeline.response?.flow ??
      null;
    result.content = flow;
    result.contentLength = typeof flow === 'string' ? flow.length : 0;
    const requiredSecrets = collectRequiredSecrets(flow || '');
    result.requiredSecrets = requiredSecrets;
    if (
      requiredSecrets.length > 0 &&
      result.variableGroups?.attached.length === 0
    ) {
      result.warnings = [
        ...(result.warnings || []),
        `流水线未关联任何变量组，但部署脚本要求变量 ${requiredSecrets.join(
          '、'
        )}；部署会因变量缺失失败，请关联包含这些变量的流水线变量组。`,
      ];
    }
  }

  return result;
}

export async function updateFlowPipeline(args, options = {}) {
  const env = options.env || process.env;
  const config = resolveYunxiaoConfig({ organizationId: args.organizationId, env });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  const warnings = [];

  const current = await client.getPipeline({
    organizationId,
    pipelineId: args.pipelineId,
  });
  if (args.expectedName) {
    const expected = String(args.expectedName).trim();
    if (current.name !== expected) {
      throw new AppYamlError(
        `更新前名称校验失败：流水线 ${args.pipelineId} 当前名为 "${current.name}"，与 expectedName "${expected}" 不一致，已拒绝更新。请核对 pipelineId，或传入正确的 expectedName。`,
        'PIPELINE_NAME_MISMATCH'
      );
    }
  } else {
    warnings.push(
      `未传 expectedName；当前流水线名为 "${current.name}"，请确认要更新的就是这一条。`
    );
  }

  const analysis = {
    source: null,
    templateVersion: null,
    templateVariables: null,
    resolvedVariables: null,
    ignoredVariables: null,
    requiredSecrets: [],
    summary: null,
  };

  let content = null;
  const hasContent = typeof args.content === 'string' && args.content.trim();
  const patches = Array.isArray(args.patches) ? args.patches : [];
  const hasTemplateInput =
    (typeof args.appYaml === 'string' && args.appYaml.trim()) ||
    (typeof args.appYamlPath === 'string' && args.appYamlPath.trim()) ||
    (args.variables && Object.keys(args.variables).length > 0);
  if (patches.length > 0 && (hasContent || hasTemplateInput)) {
    throw new AppYamlError(
      'patches 与 content/appYaml/appYamlPath/variables 互斥：patches 在当前 YAML 上做服务端读改写，其余字段会整体替换内容。请只保留一种输入方式。',
      'PATCH_INPUT_CONFLICT'
    );
  }
  if (patches.length > 0) {
    const currentContent =
      current.response?.pipelineConfig?.flow ?? current.response?.flow ?? null;
    if (typeof currentContent !== 'string' || !currentContent.trim()) {
      throw new AppYamlError(
        `无法读取流水线 ${args.pipelineId} 的当前 YAML，patches 无从应用。请改用 content 传入完整 YAML。`,
        'PIPELINE_CONTENT_UNAVAILABLE'
      );
    }
    let patched = currentContent;
    const applied = [];
    patches.forEach((patch, index) => {
      const search = patch?.search;
      const replace = patch?.replace;
      if (typeof search !== 'string' || !search) {
        throw new AppYamlError(`patches[${index}].search 必须是非空字符串。`, 'INVALID_PATCH');
      }
      if (typeof replace !== 'string') {
        throw new AppYamlError(`patches[${index}].replace 必须是字符串。`, 'INVALID_PATCH');
      }
      const occurrences = patched.split(search).length - 1;
      if (occurrences === 0) {
        throw new AppYamlError(
          `patches[${index}] 未在当前 YAML 中找到匹配文本（前 80 字符：${JSON.stringify(
            search.slice(0, 80)
          )}）。空白与缩进必须逐字一致；可先用 get_flow_pipeline includeContent=true 核对原文。`,
          'PATCH_SEARCH_NOT_FOUND',
          { index, searchPreview: search.slice(0, 80) }
        );
      }
      if (occurrences > 1 && patch.replaceAll !== true) {
        throw new AppYamlError(
          `patches[${index}] 匹配到 ${occurrences} 处，默认要求恰好 1 处。请加长 search 上下文使其唯一，或显式设置 replaceAll=true。`,
          'PATCH_SEARCH_AMBIGUOUS',
          { index, occurrences }
        );
      }
      // split/join 做字面替换，避免 String.replace 对 $&/$1 等的特殊展开。
      patched = patched.split(search).join(replace);
      applied.push({ index, occurrences: patch.replaceAll === true ? occurrences : 1 });
    });
    analyzeAppYaml(patched);
    content = patched;
    analysis.source = 'patches';
    analysis.requiredSecrets = collectRequiredSecrets(content);
    analysis.patchesApplied = applied;
  } else if (hasContent) {
    content = args.content;
    analysis.source = 'content';
    analysis.requiredSecrets = collectRequiredSecrets(content);
    warnings.push('使用了 content 字段，忽略 appYaml/appYamlPath/variables。');
  } else {
    const rendered = analyzeAppYamlInput(
      {
        ...args,
        variables: mergeFlowPlatformVariables(args.variables, env),
      },
      env
    );
    content = rendered.content;
    analysis.source = rendered.source;
    analysis.templateVersion = rendered.templateVersion;
    analysis.templateVariables = rendered.templateVariables;
    analysis.resolvedVariables = rendered.resolvedVariables;
    analysis.ignoredVariables = rendered.ignoredVariables;
    analysis.requiredSecrets = rendered.requiredSecrets;
    analysis.summary = rendered.summary;
    warnings.push(...(rendered.warnings || []));
  }

  if (args.dryRun) {
    return {
      success: true,
      dryRun: true,
      pipelineId: args.pipelineId,
      name: args.name || current.name,
      previousName: current.name,
      organizationId,
      source: analysis.source,
      templateVersion: analysis.templateVersion,
      patchesApplied: analysis.patchesApplied ?? null,
      requiredSecrets: analysis.requiredSecrets,
      content,
      contentLength: content.length,
      warnings: warnings.length > 0 ? warnings : undefined,
    };
  }

  const updated = await client.updatePipeline({
    organizationId,
    pipelineId: args.pipelineId,
    name: args.name || current.name,
    content,
  });

  if (updated.updated !== true && updated.statusCode && updated.statusCode >= 400) {
    throw new AppYamlError(
      `云效更新流水线返回 HTTP ${updated.statusCode}。`,
      'UPDATE_PIPELINE_FAILED'
    );
  }

  const result = {
    success: true,
    pipelineId: updated.pipelineId,
    name: updated.name,
    organizationId,
    credentialProfile: config.profile,
    previousName: current.name,
    source: analysis.source,
    templateVersion: analysis.templateVersion,
    templateVariables: analysis.templateVariables,
    resolvedVariables: analysis.resolvedVariables,
    ignoredVariables: analysis.ignoredVariables,
    requiredSecrets: analysis.requiredSecrets,
    summary: analysis.summary,
    contentLength: content.length,
  };
  if (analysis.patchesApplied) {
    result.patchesApplied = analysis.patchesApplied;
  }

  const variableGroupIds = normalizeVariableGroupIds(args.variableGroupIds);
  const { client: devopsClient } = devopsClientFor(env, options);
  if (variableGroupIds.length > 0) {
    result.variableGroups = await verifyVariableGroups({
      client,
      devopsClient,
      organizationId,
      pipelineId: updated.pipelineId,
      requestedIds: variableGroupIds,
    });
    result.variableGroups.kind = 'attached';
  } else {
    try {
      const { relations } = await client.listPipelineRelations({
        organizationId,
        pipelineId: updated.pipelineId,
      });
      result.variableGroups = {
        kind: 'existing',
        attached: relations.map((relation) => relation.id),
        checked: true,
      };
    } catch (error) {
      result.variableGroups = {
        kind: 'existing',
        attached: [],
        checked: false,
        error: error?.message || String(error),
      };
      warnings.push(
        `流水线已更新，但未能回查变量组关联关系：${error?.code || 'YUNXIAO_API_ERROR'}。`
      );
    }
  }

  if (analysis.requiredSecrets.length > 0 && result.variableGroups.attached.length === 0) {
    warnings.push(
      `更新后的流水线要求保密变量 ${analysis.requiredSecrets.join(
        '、'
      )}，但当前未关联任何变量组；部署可能会因变量缺失失败。可传 variableGroupIds 重新关联。`
    );
  }

  if (warnings.length > 0) {
    result.warnings = warnings;
  }

  return result;
}


function resolveFlowContext(args, options = {}) {
  const env = options.env || process.env;
  const config = resolveYunxiaoConfig({
    organizationId: args.organizationId,
    env,
  });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  return { env, config, organizationId, client };
}

function flattenRunJobs(run) {
  const jobs = [];
  for (const stage of run.stages || []) {
    for (const job of stage.jobs || []) {
      jobs.push({
        ...job,
        stageName: stage.name,
      });
    }
  }
  return jobs;
}

function compactRun(run, includeStages = true) {
  const result = {
    success: true,
    pipelineId: run.pipelineId,
    pipelineRunId: run.pipelineRunId,
    status: run.status,
    triggerMode: run.triggerMode,
    sourceCommit: run.sourceCommit,
    createTime: run.createTime,
    updateTime: run.updateTime,
  };
  if (includeStages) {
    result.stages = (run.stages || []).map((stage) => ({
      name: stage.name,
      status: stage.status,
      startTime: stage.startTime,
      endTime: stage.endTime,
      jobs: (stage.jobs || []).map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
        startTime: job.startTime,
        endTime: job.endTime,
      })),
    }));
    result.failedJobs = flattenRunJobs(run)
      .filter((job) => String(job.status).toUpperCase() === 'FAIL')
      .map((job) => ({
        id: job.id,
        name: job.name,
        stageName: job.stageName,
        status: job.status,
      }));
  }
  return result;
}

function parseRunParams(args) {
  let base = {};
  if (args.params !== undefined && args.params !== null) {
    if (typeof args.params === 'string') {
      const text = args.params.trim();
      if (text) {
        try {
          base = JSON.parse(text);
        } catch (error) {
          throw new AppYamlError(
            `params 不是合法 JSON：${error.message}`,
            'INVALID_RUN_PARAMS'
          );
        }
      }
    } else {
      base = args.params;
    }
  }
  const structured = {};
  if (args.runningBranchs && Object.keys(args.runningBranchs).length > 0) {
    structured.runningBranchs = args.runningBranchs;
  }
  if (args.runningTags && Object.keys(args.runningTags).length > 0) {
    structured.runningTags = args.runningTags;
  }
  if (args.envs && Object.keys(args.envs).length > 0) {
    structured.envs = args.envs;
  }
  if (args.comment) {
    structured.comment = args.comment;
  }
  const merged = { ...base, ...structured };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

async function fetchStepLogTail(client, logArgs, options) {
  const { pageSize, maxPages, tailBytes } = options;
  let offset = 0;
  let pages = 0;
  let more = true;
  const chunks = [];
  const warnings = [];
  while (more && pages < maxPages) {
    const page = await client.getPipelineJobStepLog({
      ...logArgs,
      offset,
      limit: pageSize,
    });
    chunks.push(page.logs || '');
    pages += 1;
    more = Boolean(page.more);
    if (more) {
      const next = Number(page.last);
      if (Number.isFinite(next) && next > offset) {
        offset = next;
      } else {
        offset += pageSize;
      }
    }
  }
  if (more) {
    warnings.push(`日志超过 ${maxPages} 页，仅返回已读取部分；可增大 maxPages。`);
  }
  const full = chunks.join('');
  const logTail = full.length > tailBytes ? full.slice(-tailBytes) : full;
  return {
    logTail,
    logBytes: full.length,
    logTruncated: more || full.length > tailBytes,
    logPages: pages,
    warnings,
  };
}

export async function runFlowPipeline(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const params = parseRunParams(args);
  const result = await client.createPipelineRun({
    organizationId,
    pipelineId: args.pipelineId,
    params,
  });
  if (!result.runId) {
    throw new AppYamlError(
      '云效创建流水线运行后没有返回 pipelineRunId，无法确认运行是否已触发。',
      'MISSING_PIPELINE_RUN_ID'
    );
  }
  return {
    success: true,
    organizationId,
    pipelineId: result.pipelineId,
    pipelineRunId: result.runId,
    credentialProfile: config.profile,
    paramsUsed: params ?? null,
  };
}

export async function getFlowPipelineRun(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const run = await client.getPipelineRun({
    organizationId,
    pipelineId: args.pipelineId,
    pipelineRunId: args.pipelineRunId,
  });
  return {
    ...compactRun(run, args.includeStages !== false),
    organizationId,
    credentialProfile: config.profile,
  };
}

const TERMINAL_RUN_STATUSES = new Set([
  'SUCCESS',
  'FAIL',
  'FAILED',
  'CANCELED',
  'CANCELLED',
  'ERROR',
  'SKIPPED',
]);

function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(num)));
}

/**
 * 服务端轮询等待 run 终态，替代 Agent 侧 sleep+get 的手工轮询。
 * 单次调用最多等 maxWaitSeconds（默认 30s，上限 90s，避免超出桥接层请求超时）；
 * 未到终态就返回当前状态，调用方可再次调用继续等。maxWaitSeconds=0 表示只查一次。
 */
export async function waitFlowPipelineRun(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const maxWaitSeconds = clampNumber(args.maxWaitSeconds, 0, 90, 30);
  const pollIntervalSeconds = clampNumber(args.pollIntervalSeconds, 2, 15, 5);
  const sleep =
    options.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));

  let pipelineRunId = args.pipelineRunId;
  if (pipelineRunId === undefined || pipelineRunId === null) {
    const { items } = await client.listPipelineRuns({
      organizationId,
      pipelineId: args.pipelineId,
      page: 1,
      perPage: 1,
    });
    if (!items.length || items[0].pipelineRunId === null || items[0].pipelineRunId === undefined) {
      throw new AppYamlError(
        `流水线 ${args.pipelineId} 没有运行记录，无法等待。请先 run_flow_pipeline 触发运行。`,
        'PIPELINE_RUN_NOT_FOUND'
      );
    }
    pipelineRunId = items[0].pipelineRunId;
  }

  const startedAt = Date.now();
  let polls = 0;
  let lastStatus = null;
  let statusChanged = false;
  for (;;) {
    const run = await client.getPipelineRun({
      organizationId,
      pipelineId: args.pipelineId,
      pipelineRunId,
    });
    polls += 1;
    const status = String(run.status || '').toUpperCase();
    if (lastStatus !== null && status !== lastStatus) {
      statusChanged = true;
    }
    lastStatus = status;
    const waitedSeconds = Math.round((Date.now() - startedAt) / 1000);
    if (TERMINAL_RUN_STATUSES.has(status)) {
      return {
        success: true,
        terminal: true,
        status: run.status,
        waitedSeconds,
        polls,
        organizationId,
        credentialProfile: config.profile,
        run: compactRun(run, args.includeStages !== false),
      };
    }
    const elapsed = (Date.now() - startedAt) / 1000;
    if (elapsed >= maxWaitSeconds) {
      const result = {
        success: true,
        terminal: false,
        status: run.status,
        waitedSeconds,
        polls,
        organizationId,
        credentialProfile: config.profile,
        pipelineRunId,
        run: compactRun(run, args.includeStages !== false),
        hint:
          'Run not terminal yet. Call wait_flow_pipeline_run again to continue waiting; if the status seems stuck, cross-check list_flow_pipeline_runs or read step logs via get_flow_pipeline_diagnostics.',
      };
      if (!statusChanged && polls > 1) {
        result.warnings = [
          '等待期间状态未变化；若长时间停滞，可用 list_flow_pipeline_runs 交叉核对是否接口缓存。',
        ];
      }
      return result;
    }
    const remaining = maxWaitSeconds - elapsed;
    await sleep(Math.min(pollIntervalSeconds, remaining) * 1000);
  }
}

export async function listFlowPipelineRuns(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const result = await client.listPipelineRuns({
    organizationId,
    pipelineId: args.pipelineId,
    page: args.page,
    perPage: args.perPage,
    status: args.status,
    startTime: args.startTime,
    endTime: args.endTime,
    triggerMode: args.triggerMode,
  });
  return {
    success: true,
    organizationId,
    pipelineId: args.pipelineId,
    page: args.page,
    perPage: args.perPage,
    count: result.items.length,
    items: result.items,
    credentialProfile: config.profile,
  };
}

export async function getFlowPipelineDiagnostics(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const run = await client.getPipelineRun({
    organizationId,
    pipelineId: args.pipelineId,
    pipelineRunId: args.pipelineRunId,
  });
  const jobs = flattenRunJobs(run);
  const explicitTarget = args.jobId != null && args.stepIndex != null;
  let targetJob = null;
  if (explicitTarget) {
    targetJob = jobs.find((job) => String(job.id) === String(args.jobId));
    if (!targetJob) {
      throw new AppYamlError(
        `Run ${args.pipelineRunId} 中不存在任务 ${args.jobId}，无法读取指定步骤日志。`,
        'JOB_NOT_FOUND'
      );
    }
  }
  const failedJob =
    targetJob ||
    jobs.find((job) => String(job.status).toUpperCase() === 'FAIL') ||
    jobs.find((job) => String(job.status).toUpperCase() === 'RUNNING');
  const result = {
    success: true,
    organizationId,
    pipelineId: run.pipelineId,
    pipelineRunId: run.pipelineRunId,
    targetMode: explicitTarget ? 'explicit' : 'auto',
    status: run.status,
    triggerMode: run.triggerMode,
    sourceCommit: run.sourceCommit,
    createTime: run.createTime,
    updateTime: run.updateTime,
    stages: (run.stages || []).map((stage) => ({
      name: stage.name,
      status: stage.status,
      jobs: (stage.jobs || []).map((job) => ({
        id: job.id,
        name: job.name,
        status: job.status,
      })),
    })),
    failedJobs: jobs
      .filter((job) => String(job.status).toUpperCase() === 'FAIL')
      .map((job) => ({
        id: job.id,
        name: job.name,
        stageName: job.stageName,
        status: job.status,
      })),
    failedJob: failedJob
      ? {
          id: failedJob.id,
          name: failedJob.name,
          stageName: failedJob.stageName,
          status: failedJob.status,
        }
      : null,
    failedStep: null,
    buildId: null,
    logTail: null,
    logTruncated: false,
    credentialProfile: config.profile,
    warnings: [],
  };

  if (!failedJob) {
    result.message = '未发现失败或运行中的任务。';
    return result;
  }

  let steps;
  try {
    steps = await client.getPipelineJobSteps({
      organizationId,
      pipelineId: run.pipelineId,
      pipelineRunId: run.pipelineRunId,
      jobId: failedJob.id,
    });
  } catch (error) {
    result.warnings.push(
      `读取任务步骤失败：${error?.message || String(error)}`
    );
    return result;
  }

  const build = steps.builds[0];
  if (!build) {
    result.warnings.push('任务步骤响应为空，无法定位失败步骤。');
    return result;
  }

  const failedStep = explicitTarget
    ? build.steps.find(
        (step) => Number(step.stepIndex) === Number(args.stepIndex)
      )
    : build.steps.find(
        (step) => String(step.status).toLowerCase() === 'fail'
      ) ||
      [...build.steps]
        .reverse()
        .find((step) => String(step.status).toLowerCase() !== 'success');

  if (!failedStep) {
    result.warnings.push(
      explicitTarget
        ? `任务 ${args.jobId} 中没有 stepIndex=${args.stepIndex} 的步骤。`
        : '任务步骤中没有失败步骤。'
    );
    return result;
  }

  result.failedStep = {
    stepIndex: failedStep.stepIndex,
    nodeName: failedStep.nodeName,
    status: failedStep.status,
  };
  result.buildId = build.buildId;

  if (failedStep.stepIndex === null || build.buildId === null) {
    result.warnings.push('缺少 stepIndex 或 buildId，无法读取步骤日志。');
    return result;
  }

  try {
    const log = await fetchStepLogTail(
      client,
      {
        organizationId,
        pipelineId: run.pipelineId,
        pipelineRunId: run.pipelineRunId,
        jobId: failedJob.id,
        stepIndex: failedStep.stepIndex,
        buildId: build.buildId,
      },
      {
        pageSize: args.pageSize ?? 20000,
        maxPages: args.maxPages ?? 5,
        tailBytes: args.tailBytes ?? 16000,
      }
    );
    result.logTail = log.logTail;
    result.logBytes = log.logBytes;
    result.logTruncated = log.logTruncated;
    result.logPages = log.logPages;
    result.warnings.push(...log.warnings);
  } catch (error) {
    result.warnings.push(
      `读取步骤日志失败：${error?.message || String(error)}`
    );
  }

  return result;
}

export async function listFlowPipelines(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  const result = await client.listPipelines({
    organizationId,
    page: args.page,
    perPage: args.perPage,
    name: args.name,
  });
  return {
    success: true,
    organizationId,
    page: args.page,
    perPage: args.perPage,
    count: result.items.length,
    items: result.items,
    credentialProfile: config.profile,
  };
}

export async function deleteFlowPipeline(args, options = {}) {
  const { config, organizationId, client } = resolveFlowContext(args, options);
  let pipelineName = null;
  if (args.expectedName) {
    const pipeline = await client.getPipeline({
      organizationId,
      pipelineId: args.pipelineId,
    });
    pipelineName = pipeline.name;
    if (pipelineName !== args.expectedName) {
      throw new AppYamlError(
        `流水线名称不匹配：期望 "${args.expectedName}"，实际 "${pipelineName ?? 'unknown'}"，已拒绝删除。`,
        'PIPELINE_NAME_MISMATCH'
      );
    }
  }
  const result = await client.deletePipeline({
    organizationId,
    pipelineId: args.pipelineId,
  });
  return {
    success: true,
    organizationId,
    pipelineId: result.pipelineId,
    pipelineName,
    deleted: result.deleted,
    credentialProfile: config.profile,
  };
}

async function resolveVariableGroupsForPipeline({
  client,
  devopsClient,
  organizationId,
  pipelineId,
  variableGroupIds,
}) {
  if (variableGroupIds.length > 0) {
    return verifyVariableGroups({
      client,
      devopsClient,
      organizationId,
      pipelineId,
      requestedIds: variableGroupIds,
    });
  }
  const listClient = client ?? devopsClient;
  if (!listClient) {
    return null;
  }
  const { relations } = await listClient.listPipelineRelations({
    organizationId,
    pipelineId,
  });
  return {
    requested: [],
    attached: relations.map((relation) => relation.id),
    missing: [],
    checked: true,
  };
}

export async function cloneFlowPipeline(args, options = {}) {
  const env = options.env || process.env;
  const sourcePipelineId = String(
    args.sourcePipelineId ?? resolveDefaultTemplatePipelineId(env) ?? ''
  ).trim();
  if (!sourcePipelineId) {
    throw new AppYamlError(
      '缺少源流水线 ID。请传入 sourcePipelineId，或设置 FLOW_TEMPLATE_PIPELINE_ID 环境变量。',
      'MISSING_SOURCE_PIPELINE_ID'
    );
  }
  const config = resolveYunxiaoConfig({
    organizationId: args.organizationId,
    env,
  });
  const organizationId = requireOrganizationId(config, args.organizationId);
  const client = createYunxiaoClient(config, options.clientOptions);
  let variableGroupIds = normalizeVariableGroupIds(args.variableGroupIds);
  const defaultVariableGroupNames = variableGroupIds.length
    ? []
    : resolveDefaultVariableGroupNames(env);
  const { client: devopsClient } = devopsClientFor(env, options);
  const warnings = [];
  if (String(args.sourcePipelineId ?? '').trim() === '') {
    warnings.push(
      `未传 sourcePipelineId，使用 MCP 默认模板流水线 ${sourcePipelineId}。`
    );
  }
  if (defaultVariableGroupNames.length > 0) {
    let resolved;
    try {
      resolved = await resolveVariableGroupIdsByName({
        client,
        organizationId,
        names: defaultVariableGroupNames,
      });
    } catch (error) {
      throw new AppYamlError(
        `读取 MCP 默认变量组失败: ${error?.message || String(error)}；已停止创建流水线，避免部署时缺少变量。`,
        'VARIABLE_GROUP_RESOLVE_FAILED'
      );
    }
    if (resolved.missing.length > 0) {
      throw new AppYamlError(
        `未找到 MCP 默认变量组: ${resolved.missing.join(
          '、'
        )}；已停止创建流水线，请检查变量组名称或云效组织。`,
        'VARIABLE_GROUP_NOT_FOUND'
      );
    }
    variableGroupIds = resolved.ids;
    warnings.push(
      `已按 MCP 默认变量组名称自动关联: ${defaultVariableGroupNames.join('、')}`
    );
  }

  const listed = await client.listPipelines({
    organizationId,
    page: 1,
    perPage: 100,
    name: args.name,
  });
  const existing = listed.items.filter((item) => item.name === args.name);

  if (existing.length > 0) {
    if (existing.length > 1) {
      warnings.push(
        `发现 ${existing.length} 条同名流水线（${existing
          .map((item) => item.pipelineId)
          .join(', ')}），本次复用第一条；建议清理重复项。`
      );
    }
    const variableGroups = await resolveVariableGroupsForPipeline({
      client,
      devopsClient,
      organizationId,
      pipelineId: existing[0].pipelineId,
      variableGroupIds,
    });
    return {
      success: true,
      created: false,
      existed: true,
      sourcePipelineId,
      pipelineId: existing[0].pipelineId,
      name: existing[0].name,
      organizationId,
      credentialProfile: config.profile,
      variableGroups,
      warnings,
    };
  }

  const source = await client.getPipeline({
    organizationId,
    pipelineId: sourcePipelineId,
  });
  const flow =
    source.response?.pipelineConfig?.flow ??
    source.response?.flow ??
    null;
  if (typeof flow !== 'string' || flow.trim().length === 0) {
    throw new AppYamlError(
      `源流水线 ${sourcePipelineId} 没有可复制的 pipelineConfig.flow。`,
      'SOURCE_PIPELINE_FLOW_MISSING'
    );
  }

  const created = await client.createPipeline({
    organizationId,
    name: args.name,
    content: flow,
  });
  if (!created.pipelineId) {
    throw new AppYamlError(
      '云效创建流水线的响应中没有 pipelineId，无法确认克隆结果。',
      'MISSING_PIPELINE_ID'
    );
  }

  const variableGroups = await resolveVariableGroupsForPipeline({
    client,
    devopsClient,
    organizationId,
    pipelineId: created.pipelineId,
    variableGroupIds,
  });

  return {
    success: true,
    created: true,
    existed: false,
    sourcePipelineId,
    pipelineId: created.pipelineId,
    name: created.name || args.name,
    organizationId,
    credentialProfile: config.profile,
    variableGroups,
    warnings,
  };
}

export function createMcpServer(options = {}) {
  const env = options.env || process.env;
  // REQ-2026-1768：宿主注入的项目发布回调（与 heideng-team-admin 同范式）：
  // 提供时 start_project_deployment 进程内直调 BFF 唯一 startDeployment 实现；不调用任何其它 MCP 工具。
  const host = options.host || null;
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    TOOL_START_PROJECT_DEPLOYMENT,
    {
      title: 'Start project deployment (register once, trigger once)',
      description:
        '项目级发布唯一入口（REQ-2026-1768）：由工作空间专属令牌的受信绑定解析项目/仓库/环境/流水线/当前顶层任务权限，核对 main SHA、在途运行与本任务有效 deploy 租约后「登记一次、触发一次」。同一租约并发/重试不重复触发；已知成功重复调用返回既有 runId 与提交。触发结果未知返回 PENDING_VERIFICATION（待核实）：不自动重发，请用 list_flow_pipeline_runs 人工核对。前置：先经 hd lease acquire deploy 获取本任务部署租约。不接受项目/流水线/地址/凭据参数（受信绑定解析，禁止任意指定）。仅 dashboard 宿主内可用。',
      inputSchema: {
        task: z
          .string()
          .regex(/^[A-Za-z0-9_-]{8,64}$/)
          .describe('当前顶层团队任务 id（与租约授权一致）'),
        env: z
          .enum(['integration', 'verification'])
          .describe('目标环境：integration 集成 / verification 验证'),
        sha: z
          .string()
          .regex(/^[a-f0-9]{40}$/)
          .describe('期望的 main HEAD 完整 SHA（40 位小写 hex）'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        if (!host || typeof host.startProjectDeployment !== 'function') {
          throw new AppYamlError(
            '项目发布仅在 dashboard 宿主内可用（需工作空间专属令牌）；独立部署形态不支持。',
            'HOST_UNAVAILABLE'
          );
        }
        const result = await host.startProjectDeployment(args);
        if (result && result.state === 'pending_verification') {
          return textResult(
            {
              success: false,
              code: 'PENDING_VERIFICATION',
              message:
                '发布登记成功但触发结果未知（待核实）：不自动重发、不把登记当成功。请用 list_flow_pipeline_runs 核对是否已产生运行，再决定后续操作。',
              ...result,
            },
            true
          );
        }
        return textResult({ success: true, ...result });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_CREATE_FLOW,
    {
      title: 'Create Yunxiao Flow pipeline from app YAML',
      description:
        'Create a Flow pipeline via Yunxiao OpenAPI. YAML is optional: omit appYaml/appYamlPath to use the server built-in default template (single image to ACR, shared Ingress by Host, external RDS PostgreSQL) filled by variables. Pass appYaml/appYamlPath only for custom pipeline shapes. variables fill {{ vars.xxx }} placeholders; variableGroupIds auto-link variable groups after creation (via PAT, no AK needed). dryRun=true validates only. Organization and credentials come from server config.',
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
          await createFlowPipeline(args, { env, clientOptions: options.clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_VALIDATE_YAML,
    {
      title: 'Validate Flow pipeline YAML',
      description:
        'Parse and validate the sources/stages/jobs/steps structure of a Flow pipeline YAML after substituting {{ vars.xxx }} variables. YAML is optional: omit appYaml/appYamlPath to validate the server built-in default template filled by variables. Returns a summary of sources, stages, jobs, steps and variables. No Yunxiao API call.',
      inputSchema: validateInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        return textResult(validateFlowYaml(args, { env }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_FLOW,
    {
      title: 'Get Yunxiao Flow pipeline',
      description:
        'Get a Flow pipeline by pipelineId. Set includeContent=true to also return its current YAML (needed before update_flow_pipeline). Organization comes from server config.',
      inputSchema: getInputSchema,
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
          await getFlowPipeline(args, { env, clientOptions: options.clientOptions })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );


  server.registerTool(
    TOOL_UPDATE_FLOW,
    {
      title: 'Update Yunxiao Flow pipeline YAML and name',
      description:
        'Update a Flow pipeline by pipelineId. Three mutually exclusive input modes: patches (server-side search/replace on the current YAML — no full-YAML transcription), content (full YAML), or appYaml/appYamlPath/variables template rendering (omit appYaml to render the built-in default template). dryRun=true previews the result without writing. Pass expectedName to guard against editing the wrong pipeline. Optional variableGroupIds re-link groups after update. YAML-based pipelines only. Organization comes from server config.',
      inputSchema: updateFlowInputSchema,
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
          await updateFlowPipeline(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_ENSURE_VAR_GROUP,
    {
      title: 'Ensure Yunxiao Flow variable group',
      description:
        'Idempotently ensure an org-level variable group exists by name: create if absent; if present, validate only unless updateExisting=true (then overwrite). Results echo variable names, never values. Optional pipelineId links the group to a pipeline after creation (via PAT).',
      inputSchema: ensureVariableGroupInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await ensureFlowVariableGroup(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_RUN_FLOW,
    {
      title: 'Run Yunxiao Flow pipeline',
      description:
        'Trigger one pipeline run and return pipelineRunId. Empty params use the pipeline default branch/variables; to pin a branch pass runningBranchs, e.g. {"https://.../repo.git":"main"}. Does not wait for completion; poll with get_flow_pipeline_run or get_flow_pipeline_diagnostics.',
      inputSchema: runFlowInputSchema,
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
          await runFlowPipeline(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_GET_FLOW_RUN,
    {
      title: 'Get Yunxiao Flow pipeline run',
      description:
        'Get run status by pipelineId and pipelineRunId: stage/job states and failed jobs. Status summary only, no long logs; use get_flow_pipeline_diagnostics to investigate failures.',
      inputSchema: getFlowRunInputSchema,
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
          await getFlowPipelineRun(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_WAIT_FLOW_RUN,
    {
      title: 'Wait for a Flow pipeline run',
      description:
        'Poll a run server-side until it reaches a terminal status (SUCCESS/FAIL/CANCELED) or maxWaitSeconds elapses. Returns immediately when terminal; otherwise returns the current status — call again to continue waiting. Use instead of manual sleep-and-poll loops. Omit pipelineRunId to wait for the latest run.',
      inputSchema: waitFlowRunInputSchema,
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
          await waitFlowPipelineRun(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_LIST_FLOW_RUNS,
    {
      title: 'List Yunxiao Flow pipeline runs',
      description:
        'List recent runs of a pipeline by pipelineId. Filters: page/perPage/status/startTime/endTime/triggerMode. Returns pipelineRunId, status and start/end time to locate the latest run.',
      inputSchema: listFlowRunsInputSchema,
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
          await listFlowPipelineRuns(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_FLOW_DIAGNOSTICS,
    {
      title: 'Diagnose a failed Flow pipeline run',
      description:
        'One-shot run diagnosis: auto-locate the failed/running job, resolve buildId and stepIndex, and return the failed step log tail (failedJob, failedStep, buildId, logTail). Pass jobId+stepIndex together to read any step log, including successful ones.',
      inputSchema: diagnosticsInputSchema,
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
          await getFlowPipelineDiagnostics(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_LIST_FLOW_PIPELINES,
    {
      title: 'List Yunxiao Flow pipelines',
      description:
        'List pipelines in the configured organization. Supports page/perPage and name filter. Returns pipelineId, name, createTime; use to dedupe before creating or to find duplicates.',
      inputSchema: listPipelinesInputSchema,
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
          await listFlowPipelines(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_DELETE_FLOW_PIPELINE,
    {
      title: 'Delete Yunxiao Flow pipeline',
      description:
        'Delete a pipeline by pipelineId. Irreversible. Pass expectedName to guard against deleting the wrong pipeline; confirm the target with list_flow_pipelines first. Do not delete pipelines still used by other apps.',
      inputSchema: deletePipelineInputSchema,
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
          await deleteFlowPipeline(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_CLONE_FLOW,
    {
      title: 'Clone Yunxiao Flow pipeline',
      description:
        'Copy a source pipeline YAML (default: the configured template) into a new pipeline by name, optionally linking variable groups. Idempotent: an existing same-name pipeline returns its pipelineId. The clone keeps the source YAML verbatim, so update_flow_pipeline afterwards to point sources/image/namespace at your app.',
      inputSchema: cloneFlowInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(
          await cloneFlowPipeline(args, {
            env,
            clientOptions: options.clientOptions,
          })
        );
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_K8S_POD_LOGS,
    {
      title: 'Read K8s pod logs (in-cluster, read-only)',
      description:
        'Read pod log tail and status via the server ServiceAccount, for post-deploy 503/not-ready/CrashLoopBackOff triage. Provide podName or labelSelector (at least one); previous=true reads the last crashed container. Read-only, app namespaces only, never returns Secret values.',
      inputSchema: podLogsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await getK8sPodLogs(args));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_K8S_WORKLOAD_STATUS,
    {
      title: 'Get K8s Deployment/Pod/Events status (read-only)',
      description:
        'Read Deployment replicas/conditions, pod status/restart/wait reasons, and recent Events (last 20) via the server ServiceAccount; optionally the same-name Ingress. One call shows whether pods are ready and why not. Read-only, app namespaces only.',
      inputSchema: workloadStatusInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await getK8sWorkloadStatus(args));
      } catch (error) {
        return errorResult(error);
      }
    }
  );


  server.registerTool(
    TOOL_K8S_SECRET_KEYS,
    {
      title: 'Check K8s Secret keys for missing/empty (read-only)',
      description:
        'List Secret key names and empty/valueBytes flags via the server ServiceAccount; never returns plaintext values. Omit name to list all Secrets in the namespace; pass keys to check specific ones and get missingKeys/emptyKeys. Read-only, app namespaces only.',
      inputSchema: secretKeysInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await getK8sSecretKeys(args));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_K8S_RESTART_DEPLOYMENT,
    {
      title: 'Rolling-restart a K8s Deployment (restricted write)',
      description:
        'Trigger a rolling restart by patching the pod template with kubectl.kubernetes.io/restartedAt (equivalent to kubectl rollout restart), e.g. after fixing a Secret value. System/platform namespaces are blocked; cannot change image or replicas. dryRun=true previews only; confirm completion with get_k8s_workload_status.',
      inputSchema: restartDeploymentInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await restartK8sDeployment(args));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    TOOL_K8S_DELETE_TEMP,
    {
      title: 'Clean up temp-labeled K8s resources (restricted delete)',
      description:
        'Delete temporary diagnostic resources (debug Deployment/Service/Ingress/ConfigMap/ServiceAccount/Pod, optionally cluster-scoped ClusterRole/ClusterRoleBinding). Safety: labelSelector must include agentcore.io/temp=true and each resource label is re-checked; unlabeled resources are refused. System namespaces blocked; cluster-scoped names must start with <namespace>-debug. dryRun previews; returns deleted/skipped/failed plus an audit record.',
      inputSchema: deleteTempInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) => {
      try {
        return textResult(await deleteK8sTempResources(args, { env }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  // 紧凑工具发现：list_tools_summary 只回 name+描述（永不截断），
  // describe_tool 按需回单个工具的完整 inputSchema（与 tools/list 同一转换）。
  const toolToJsonSchema = (tool) => {
    const obj = normalizeObjectSchema(tool.inputSchema);
    return obj
      ? toJsonSchemaCompat(obj, { strictUnions: true, pipeStrategy: 'input' })
      : { type: 'object', properties: {} };
  };

  // 摘要只保留首句（截到 140 字符），完整描述经 describe_tool 获取。
  const shortDescription = (description) => {
    const text = String(description || '').trim();
    const firstSentence = text.split(/(?<=[.!?])\s/)[0] || text;
    return firstSentence.length > 140
      ? firstSentence.slice(0, 137) + '...'
      : firstSentence;
  };

  server.registerTool(
    TOOL_LIST_TOOLS_SUMMARY,
    {
      title: 'List tools (compact summary)',
      description:
        'Compact tool discovery: returns every tool name + title + one-line description, WITHOUT input schemas (small output, never truncated). Prefer this over a full tools/list when the listing may be truncated; then call describe_tool with a tool name to get its exact parameters.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const tools = Object.entries(server._registeredTools)
        .filter(([, tool]) => tool.enabled)
        .map(([name, tool]) => ({
          name,
          title: tool.title,
          description: shortDescription(tool.description),
        }));
      return textResult({ success: true, count: tools.length, tools });
    }
  );

  server.registerTool(
    TOOL_DESCRIBE_TOOL,
    {
      title: 'Describe one tool (full schema)',
      description:
        'Return the full inputSchema, description and annotations of ONE tool by name (same schema as tools/list). Use after list_tools_summary to get exact parameters without fetching the whole tool list. Unknown name returns UNKNOWN_TOOL with a pointer to list_tools_summary.',
      inputSchema: {
        name: z
          .string()
          .trim()
          .min(1)
          .describe('Tool name, e.g. update_flow_pipeline'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      const tool = server._registeredTools[args.name];
      if (!tool || !tool.enabled) {
        return errorResult(
          new AppYamlError(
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
