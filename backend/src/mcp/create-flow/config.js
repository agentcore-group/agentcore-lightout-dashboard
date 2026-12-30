const DEFAULT_YUNXIAO_BASE_URL = 'https://openapi-rdc.aliyuncs.com';
const DEFAULT_DEVOPS_ENDPOINT = 'https://devops.cn-hangzhou.aliyuncs.com';
const DEFAULT_TIMEOUT_MS = 30000;

export function resolveTransport(env = process.env) {
  const value = (env.MCP_TRANSPORT || 'stdio').trim().toLowerCase();
  if (value !== 'stdio' && value !== 'http') {
    throw new Error('MCP_TRANSPORT 仅支持 stdio 或 http。');
  }
  return value;
}

function firstTrimmed(env, names) {
  for (const name of names) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

/**
 * 平台级模板变量默认值。凭证/配置从 Agent 下沉到 MCP 后，Agent 只传应用级变量。
 * 显式传入的 variables 永远优先于这里的环境变量。
 */
export function resolveFlowPlatformDefaults(env = process.env) {
  const variables = {};
  const put = (name, value) => {
    if (value) {
      variables[name] = value;
    }
  };
  put(
    'yunxiao.codeupServiceConnection',
    firstTrimmed(env, ['CODEUP_SERVICE_CONNECTION_ID'])
  );
  put(
    'yunxiao.acrServiceConnection',
    firstTrimmed(env, ['ACR_SERVICE_CONNECTION_ID'])
  );
  put(
    'yunxiao.ackServiceConnection',
    firstTrimmed(env, ['ACK_SERVICE_CONNECTION_ID'])
  );
  put(
    'build.acrInstance',
    firstTrimmed(env, ['ACR_INSTANCE_NAME'])
  );
  put(
    'build.namespace',
    firstTrimmed(env, ['ACR_NAMESPACE', 'FLOW_BUILD_NAMESPACE'])
  );
  put(
    'deploy.edgeIp',
    firstTrimmed(env, ['K8S_INGRESS_IP'])
  );
  return {
    variables,
    ingressHostSuffix: firstTrimmed(env, ['K8S_INGRESS_HOST_SUFFIX']),
  };
}

/**
 * 合并平台默认变量。Host 需要按应用命名空间生成，因此单独处理。
 */
export function mergeFlowPlatformVariables(variables, env = process.env) {
  const explicit = variables || {};
  const { variables: defaults, ingressHostSuffix } = resolveFlowPlatformDefaults(env);
  const merged = { ...defaults, ...explicit };
  if (
    !String(merged['deploy.ingressHost'] ?? '').trim() &&
    ingressHostSuffix
  ) {
    const namespace = String(merged['deploy.namespace'] || 'nba').trim();
    const suffix = ingressHostSuffix.replace(/^\.+/, '');
    if (namespace && suffix) {
      merged['deploy.ingressHost'] = `${namespace}.${suffix}`;
    }
  }
  return merged;
}

export function resolveDefaultVariableGroupNames(env = process.env) {
  const names = [
    firstTrimmed(env, ['FLOW_VARIABLE_GROUP_INGRESS_IP_NAME']),
    firstTrimmed(env, ['FLOW_VARIABLE_GROUP_RDS_PG_PASSWORD_NAME']),
  ].filter(Boolean);
  return [...new Set(names)];
}

export function resolveDefaultTemplatePipelineId(env = process.env) {
  return firstTrimmed(env, [
    'FLOW_TEMPLATE_PIPELINE_ID',
    'FLOW_CLONE_SOURCE_PIPELINE_ID',
  ]);
}

export function readPositiveInt(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} 必须是正整数。`);
  }
  return parsed;
}

function readToken(env) {
  const raw =
    env.YUNXIAO_ACCESS_TOKEN ||
    env.ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN ||
    '';
  return raw.trim().replace(/^Bearer\s+/i, '');
}

function readBaseUrl(env) {
  const raw =
    env.YUNXIAO_API_BASE_URL ||
    env.ALIBABA_CLOUD_YUNXIAO_API_BASE_URL ||
    DEFAULT_YUNXIAO_BASE_URL;
  return raw.trim().replace(/\/+$/, '');
}

export function resolveYunxiaoConfig(options = {}) {
  const env = options.env || process.env;
  const token = (options.token || readToken(env)).trim();
  if (!token) {
    const error = new Error(
      '缺少云效访问令牌。请传入 token，或设置 YUNXIAO_ACCESS_TOKEN / ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN 环境变量。'
    );
    error.code = 'MISSING_YUNXIAO_TOKEN';
    throw error;
  }
  const organizationId = (
    options.organizationId ||
    env.YUNXIAO_ORGANIZATION_ID ||
    env.ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID ||
    ''
  ).trim();
  const baseUrl = readBaseUrl(env);
  const apiStyle = resolveApiStyle(baseUrl, env);
  const timeoutMs = readPositiveInt(
    env.YUNXIAO_API_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    'YUNXIAO_API_TIMEOUT_MS'
  );
  const profile = (env.ALIBABA_CLOUD_PROFILE || '').trim() || null;
  return { token, organizationId, baseUrl, apiStyle, timeoutMs, profile };
}

export function resolveDevopsConfig(options = {}) {
  const env = options.env || process.env;
  const accessKeyId = (
    options.accessKeyId ||
    env.ALIBABA_CLOUD_ACCESS_KEY_ID ||
    env.ALIYUN_ACCESS_KEY_ID ||
    ''
  ).trim();
  const accessKeySecret = (
    options.accessKeySecret ||
    env.ALIBABA_CLOUD_ACCESS_KEY_SECRET ||
    env.ALIYUN_ACCESS_KEY_SECRET ||
    ''
  ).trim();
  const securityToken = (
    env.ALIBABA_CLOUD_SECURITY_TOKEN ||
    env.ALIBABA_CLOUD_STS_TOKEN ||
    env.ALIYUN_SECURITY_TOKEN ||
    ''
  ).trim();
  if (!accessKeyId || !accessKeySecret) {
    return null;
  }
  const endpoint = (
    env.YUNXIAO_DEVOPS_ENDPOINT ||
    options.endpoint ||
    DEFAULT_DEVOPS_ENDPOINT
  )
    .trim()
    .replace(/\/+$/, '');
  const timeoutMs = readPositiveInt(
    env.YUNXIAO_DEVOPS_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    'YUNXIAO_DEVOPS_TIMEOUT_MS'
  );
  return {
    accessKeyId,
    accessKeySecret,
    securityToken: securityToken || null,
    endpoint,
    timeoutMs,
  };
}

export function requireOrganizationId(config, explicitOrganizationId) {
  const organizationId = (
    explicitOrganizationId ||
    config.organizationId ||
    ''
  ).trim();
  if (!organizationId) {
    const error = new Error(
      '缺少云效组织 ID。请传入 organizationId，或设置 YUNXIAO_ORGANIZATION_ID 环境变量。'
    );
    error.code = 'MISSING_ORGANIZATION_ID';
    throw error;
  }
  if (!/^[0-9a-zA-Z-]+$/.test(organizationId)) {
    const error = new Error(`云效组织 ID 格式无效: ${organizationId}`);
    error.code = 'INVALID_ORGANIZATION_ID';
    throw error;
  }
  return organizationId;
}
// ── 云效接入形态（中心版 vs Region 版/标准版）───────────────────────────────
// 中心版：domain = openapi-rdc.aliyuncs.com，路径含 /oapi/v1/<产品>/organizations/{organizationId}/...
// Region 版：domain = 组织专属域名 {orgIdentifier}-{regionId}.devops.aliyuncs.com，
//            路径不含 organizations/{organizationId}（带上直接 404）。
// 参考 help.aliyun.com/zh/yunxiao/developer-reference/service-access-point-domain
const CENTER_ONLY_HOSTS = new Set(['openapi-rdc.aliyuncs.com']);

/**
 * 判定云效接入风格；可用 YUNXIAO_API_STYLE=center|region 强制覆盖。
 * @param {string} baseUrl
 * @param {Record<string,string>} env
 * @returns {'center'|'region'}
 */
export function resolveApiStyle(baseUrl, env = {}) {
  const forced = String(env.YUNXIAO_API_STYLE || '').trim().toLowerCase();
  if (forced === 'center' || forced === 'region') {
    return forced;
  }
  try {
    const { hostname } = new URL(baseUrl);
    return CENTER_ONLY_HOSTS.has(hostname) ? 'center' : 'region';
  } catch {
    return 'center';
  }
}

/**
 * Region 版剥离路径中的 /organizations/{organizationId} 段；中心版原样返回。
 * @param {string} path
 * @param {'center'|'region'} style
 * @returns {string}
 */
export function applyApiStyle(path, style) {
  if (style !== 'region') {
    return path;
  }
  return path.replace(/^(\/oapi\/v1\/[A-Za-z]+)\/organizations\/[^/]+(?=\/)/, '$1');
}
