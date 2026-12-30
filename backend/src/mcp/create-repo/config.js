const DEFAULT_YUNXIAO_BASE_URL = 'https://openapi-rdc.aliyuncs.com';
// 云效组织分两种形态，OpenAPI 契约不同：
//   中心版：domain = openapi-rdc.aliyuncs.com，路径含 /oapi/v1/<产品>/organizations/{organizationId}/...
//   Region 版（标准版）：domain = 组织专属域名 {orgIdentifier}-{regionId}.devops.aliyuncs.com，
//                        路径不含 organizations/{organizationId}（带上直接 404）。
// 详见 help.aliyun.com/zh/yunxiao/developer-reference/service-access-point-domain
const CENTER_ONLY_HOSTS = new Set(['openapi-rdc.aliyuncs.com']);
const DEFAULT_TIMEOUT_MS = 30000;

const TOKEN_ENV_NAMES = [
  'GIT_PAT',
  'YUNXIAO_ACCESS_TOKEN',
  'ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN',
];

const GIT_USER_ENV_NAMES = ['GIT_USER', 'YUNXIAO_GIT_USER'];

const ORGANIZATION_ENV_NAMES = [
  'YUNXIAO_ORGANIZATION_ID',
  'ALIBABA_CLOUD_YUNXIAO_ORGANIZATION_ID',
];

const DEFAULT_NAMESPACE_ENV_NAMES = [
  'YUNXIAO_DEFAULT_NAMESPACE_PATH',
  'YUNXIAO_DEFAULT_NAMESPACE_ID',
  'YUNXIAO_DEFAULT_NAMESPACE',
];

function firstNonEmpty(env, names) {
  for (const name of names) {
    const raw = env[name];
    if (typeof raw === 'string' && raw.trim()) {
      return { value: raw.trim(), source: name };
    }
  }
  return null;
}

export function resolveTransport(env = process.env) {
  const value = (env.MCP_TRANSPORT || 'stdio').trim().toLowerCase();
  if (value !== 'stdio' && value !== 'http') {
    throw new Error('MCP_TRANSPORT 仅支持 stdio 或 http。');
  }
  return value;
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
  const found = firstNonEmpty(env, TOKEN_ENV_NAMES);
  if (!found) {
    return null;
  }
  const value = found.value.replace(/^Bearer\s+/i, '').trim();
  return value ? { value, source: found.source } : null;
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
  const tokenInfo = options.token
    ? { value: String(options.token).trim(), source: 'options.token' }
    : readToken(env);
  if (!tokenInfo?.value) {
    throw new Error(
      '缺少云效访问令牌。请在 AgentCore 凭证管理中配置 GIT_PAT，或设置 GIT_PAT / YUNXIAO_ACCESS_TOKEN / ALIBABA_CLOUD_YUNXIAO_ACCESS_TOKEN 环境变量。'
    );
  }

  const organization =
    (options.organizationId || '').trim() ||
    firstNonEmpty(env, ORGANIZATION_ENV_NAMES)?.value ||
    '';

  const gitUserInfo = options.gitUser
    ? { value: String(options.gitUser).trim(), source: 'options.gitUser' }
    : firstNonEmpty(env, GIT_USER_ENV_NAMES);

  const baseUrl = readBaseUrl(env);
  const apiStyle = resolveApiStyle(baseUrl, env);
  const timeoutMs = readPositiveInt(
    env.YUNXIAO_API_TIMEOUT_MS,
    DEFAULT_TIMEOUT_MS,
    'YUNXIAO_API_TIMEOUT_MS'
  );
  const profile = (env.ALIBABA_CLOUD_PROFILE || '').trim() || null;
  const defaultNamespaceInfo = options.defaultNamespace
    ? { value: String(options.defaultNamespace), source: 'options.defaultNamespace' }
    : firstNonEmpty(env, DEFAULT_NAMESPACE_ENV_NAMES);
  const defaultNamespace = defaultNamespaceInfo
    ? normalizeDefaultNamespace(defaultNamespaceInfo.value, defaultNamespaceInfo.source)
    : null;

  return {
    token: tokenInfo.value,
    tokenSource: tokenInfo.source,
    organizationId: organization,
    apiStyle,
    gitUser: gitUserInfo?.value || null,
    gitUserSource: gitUserInfo?.source || null,
    defaultNamespace,
    baseUrl,
    timeoutMs,
    profile,
  };
}

export function normalizeDefaultNamespace(value, source = 'options.defaultNamespace') {
  const text = String(value ?? '').trim();
  if (!text) {
    return null;
  }
  if (/^[0-9]+$/.test(text)) {
    return { id: Number(text), path: null, source };
  }
  return { id: null, path: text, source };
}

export function requireOrganizationId(config, explicitOrganizationId) {
  const organizationId = (
    explicitOrganizationId ||
    config.organizationId ||
    ''
  ).trim();
  if (!organizationId) {
    throw new Error(
      '缺少云效组织 ID。请传入 organizationId，或设置 YUNXIAO_ORGANIZATION_ID 环境变量。'
    );
  }
  if (!/^[0-9a-zA-Z-]+$/.test(organizationId)) {
    throw new Error(`云效组织 ID 格式无效: ${organizationId}`);
  }
  return organizationId;
}

export function describeAuth(config) {
  return {
    tokenSource: config.tokenSource,
    gitUser: config.gitUser,
    gitUserSource: config.gitUserSource,
    organizationId: config.organizationId || null,
    defaultNamespace: config.defaultNamespace || null,
    baseUrl: config.baseUrl,
    profile: config.profile,
  };
}
/**
 * 判定云效接入风格。可用 YUNXIAO_API_STYLE=center|region 强制；默认按域名推断。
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
 * Region 版去掉路径中的 /organizations/{organizationId} 段，中心版原样返回。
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

/**
 * 返回 MCP 环境中的平台非敏感配置，供 Agent 替代平台凭证。
 * 绝不返回 GIT_PAT、RDS_PG_PASSWORD 等 secret。
 */
export function resolvePlatformConfig(env = process.env) {
  const pick = (...names) => firstNonEmpty(env, names)?.value || null;
  const baseUrl = pick('CODEUP_BASE_URL') ||
    (() => {
      const apiBase = pick('YUNXIAO_API_BASE_URL');
      return apiBase ? `${apiBase.replace(/\/+$/, '')}/codeup` : null;
    })();
  const candidates = {
    codeupBaseUrl: baseUrl,
    codeupGroup: pick('CODEUP_GROUP', 'YUNXIAO_DEFAULT_NAMESPACE_PATH'),
    acrInstanceId: pick('ACR_INSTANCE_ID'),
    acrInstanceName: pick('ACR_INSTANCE_NAME'),
    acrNamespace: pick('ACR_NAMESPACE'),
    acrRegistry: pick('ACR_REGISTRY'),
    acrRegistryVpc: pick('ACR_REGISTRY_VPC'),
    rdsInstanceId: pick('RDS_INSTANCE_ID'),
    rdsHost: pick('RDS_PG_HOST'),
    rdsPort: pick('RDS_PG_PORT'),
    rdsUser: pick('RDS_PG_USER'),
    rdsAdminDatabase: pick('RDS_PG_ADMIN_DATABASE'),
    k8sClusterId: pick('K8S_CLUSTER_ID'),
    k8sClusterName: pick('K8S_CLUSTER_NAME'),
    k8sIngressIp: pick('K8S_INGRESS_IP'),
    k8sIngressHostSuffix: pick('K8S_INGRESS_HOST_SUFFIX'),
    gitUser: pick('GIT_USER', 'YUNXIAO_GIT_USER'),
    flowTemplatePipelineId: pick('FLOW_TEMPLATE_PIPELINE_ID'),
  };
  const values = {};
  const missing = [];
  for (const [key, value] of Object.entries(candidates)) {
    if (value === null || String(value).trim() === '') {
      missing.push(key);
    } else {
      values[key] = String(value);
    }
  }
  return {
    success: true,
    source: 'mcp-env',
    values,
    missing,
    secretsNotReturned: ['GIT_PAT', 'RDS_PG_PASSWORD'],
  };
}
