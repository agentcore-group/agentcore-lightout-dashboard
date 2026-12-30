import { TeamAdminError } from './errors.js';

export function resolveTransport(env = process.env) {
  const value = String(env.MCP_TRANSPORT || 'stdio').toLowerCase();
  if (value !== 'stdio' && value !== 'http') {
    throw new TeamAdminError(`MCP_TRANSPORT 仅支持 stdio/http，收到 "${value}"`, 'INVALID_TRANSPORT');
  }
  return value;
}

/** 配置从 env 读取（经 K8s Secret 注入）。凭证绝不回显。 */
export function resolveConfig(env = process.env) {
  const baseUrl = String(env.DASHBOARD_BASE_URL || 'http://heideng-api.heideng.svc.cluster.local:8080').replace(/\/+$/, '');
  const adminUsername = String(env.DASHBOARD_ADMIN_USERNAME || 'admin');
  const adminPassword = String(env.DASHBOARD_ADMIN_PASSWORD || '');
  const ssoPassword = String(env.WORKSPACE_ADMIN_PASSWORD || '');
  const ssoUsername = String(env.WORKSPACE_ADMIN_USERNAME || 'admin-user');
  if (!adminPassword) {
    throw new TeamAdminError('缺少 DASHBOARD_ADMIN_PASSWORD（dashboard 登录口令，经 K8s Secret 注入）。', 'CONFIG_MISSING');
  }
  if (!ssoPassword) {
    throw new TeamAdminError('缺少 WORKSPACE_ADMIN_PASSWORD（workspace SSO 口令，经 K8s Secret 注入）。', 'CONFIG_MISSING');
  }
  return { baseUrl, adminUsername, adminPassword, ssoPassword, ssoUsername };
}