import { InspectError } from './errors.js';

export function resolveTransport(env = process.env) {
  const value = String(env.MCP_TRANSPORT || 'stdio').toLowerCase();
  if (value !== 'stdio' && value !== 'http') {
    throw new InspectError(`MCP_TRANSPORT 仅支持 stdio/http，收到 "${value}"`, 'INVALID_TRANSPORT');
  }
  return value;
}

/** DB 连接配置（只读用途）。凭证从 env 读取，绝不回显。 */
export function resolveDbConfig(env = process.env) {
  const host = String(env.DB_HOST || '').trim();
  const database = String(env.DB_NAME || '').trim();
  const user = String(env.DB_USER || '').trim();
  const password = String(env.DB_PASSWORD || '');
  const port = Number.parseInt(String(env.DB_PORT || '5432'), 10);
  if (!host || !database || !user || !password) {
    throw new InspectError(
      'DB 配置缺失：需 DB_HOST/DB_NAME/DB_USER/DB_PASSWORD（经 K8s Secret 注入）。',
      'DB_CONFIG_MISSING'
    );
  }
  return {
    host,
    port: Number.isInteger(port) ? port : 5432,
    database,
    user,
    password,
    maxRows: Number.parseInt(String(env.DB_MAX_ROWS || '200'), 10) || 200,
    statementTimeoutMs: Number.parseInt(String(env.DB_STATEMENT_TIMEOUT_MS || '15000'), 10) || 15000,
    ssl: String(env.DB_SSL || 'false').toLowerCase() === 'true' ? { rejectUnauthorized: false } : undefined,
  };
}

/** BFF 连接配置（项目上下文包 P3 设计 §4.4：search_project_code 代理用）。
 *  鉴权双模式（quickstart 补充）：
 *  - 登录模式（部署推荐，heideng-team-admin 先例）：BFF_ADMIN_USERNAME/BFF_ADMIN_PASSWORD，
 *    每次调用登录取新会话 token——静态会话令牌 7 天过期，登录模式免维护；
 *  - 静态覆盖（开发/探针）：BFF_TOKEN 直接注入会话令牌。
 *  凭证从 env 读取，绝不回显/入错误信息。 */
export function resolveBffConfig(env = process.env) {
  const baseUrl = String(env.BFF_BASE_URL || '').trim().replace(/\/+$/, '');
  const token = String(env.BFF_TOKEN || '').trim();
  const username = String(env.BFF_ADMIN_USERNAME || 'admin').trim();
  const password = String(env.BFF_ADMIN_PASSWORD || '');
  if (!baseUrl) {
    throw new InspectError(
      'BFF 配置缺失：需 BFF_BASE_URL（dashboard BFF 地址，经 K8s Secret/compose 注入）。',
      'BFF_CONFIG_MISSING'
    );
  }
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new InspectError('BFF_BASE_URL 必须是 http(s) 地址。', 'BFF_CONFIG_INVALID');
  }
  if (!token && !password) {
    throw new InspectError(
      'BFF 配置缺失：search_project_code 需 BFF_ADMIN_USERNAME/BFF_ADMIN_PASSWORD（登录模式，部署推荐）或 BFF_TOKEN（静态会话令牌，开发用）。',
      'BFF_CONFIG_MISSING'
    );
  }
  return { baseUrl, token, username, password };
}