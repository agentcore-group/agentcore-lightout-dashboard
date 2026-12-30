import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_CLI_CONFIG_PATH = path.join(
  os.homedir(),
  '.aliyun',
  'config.json'
);

export function readAliyunCliConfig(
  configPath = process.env.ALIYUN_CONFIG_FILE || DEFAULT_CLI_CONFIG_PATH
) {
  try {
    const raw = fs.readFileSync(configPath, 'utf8');
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function resolveRegion(explicitRegion, options = {}) {
  const env = options.env || process.env;
  const configPath = options.configPath;
  const explicit = explicitRegion?.trim();
  if (explicit) {
    return explicit;
  }

  const envRegion = (
    env.ALIBABA_CLOUD_REGION ||
    env.ALIBABA_CLOUD_REGION_ID ||
    ''
  ).trim();
  if (envRegion) {
    return envRegion;
  }

  const cliConfig = readAliyunCliConfig(configPath);
  const profileName = env.ALIBABA_CLOUD_PROFILE || cliConfig?.current;
  const profile = cliConfig?.profiles?.find(
    (item) => item.name === profileName
  );
  const profileRegion = profile?.region_id?.trim();
  if (profileRegion) {
    return profileRegion;
  }

  throw new Error(
    '无法确定 ACR 地域。请传入 region 参数，或设置 ALIBABA_CLOUD_REGION 环境变量。'
  );
}

export function resolveEndpoint(region, options = {}) {
  const env = options.env || process.env;
  const override = (env.ACR_ENDPOINT || env.ALIBABA_CLOUD_CR_ENDPOINT || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  return override || `cr.${region}.aliyuncs.com`;
}

export function resolveTransport(env = process.env) {
  const value = (env.MCP_TRANSPORT || 'stdio').trim().toLowerCase();
  if (value !== 'stdio' && value !== 'http') {
    throw new Error('MCP_TRANSPORT 仅支持 stdio 或 http。');
  }
  return value;
}

/**
 * 平台级 ACR 默认值。实例与命名空间固定来自部署环境，不再作为工具入参。
 */
export function resolveAcrDefaults(env = process.env) {
  const instanceId = (
    env.ACR_INSTANCE_ID ||
    env.ALIBABA_CLOUD_CR_INSTANCE_ID ||
    ''
  ).trim();
  const namespace = (env.ACR_NAMESPACE || '').trim();
  const repoType = (env.ACR_DEFAULT_REPO_TYPE || '')
    .trim()
    .toUpperCase();
  return {
    instanceId: instanceId || null,
    namespace: namespace || null,
    repoType: repoType === 'PUBLIC' || repoType === 'PRIVATE' ? repoType : null,
  };
}

export function mergeAcrDefaults(input = {}, env = process.env) {
  const defaults = resolveAcrDefaults(env);
  return {
    ...input,
    instanceId: defaults.instanceId || '',
    namespace: defaults.namespace || '',
    repoType: input.repoType || defaults.repoType || null,
  };
}

export function requireAcrDefaults(input) {
  if (!input.instanceId) {
    throw new Error(
      '缺少 ACR 实例 ID。请为 MCP 部署设置 ACR_INSTANCE_ID 环境变量。'
    );
  }
  if (!input.namespace) {
    throw new Error(
      '缺少 ACR 命名空间。请为 MCP 部署设置 ACR_NAMESPACE 环境变量。'
    );
  }
  return input;
}
