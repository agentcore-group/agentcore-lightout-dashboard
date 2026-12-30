import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { exec, query, queryOne } from '../db/pool';
import { maskHint, openSecret, sealSecret, type CipherEnvelope } from '../crypto/secret-box';

/**
 * MCP 宿主按工作空间签发的安装令牌（《mcp-host-in-dashboard》按工作空间的上下文与令牌）。
 *
 * 同一个 MCP 服务在每个已导入的 AgentCore 工作空间各有一个令牌，注册到该工作空间的 AgentCore 后，
 * 宿主凭令牌就能确定调用所属的工作空间，不需要改工具契约，也不依赖 Agent 在入参里传对工作空间。
 *
 * 存储（mcp_host_workspace_token）：
 *   - token_cipher：secret-box 信封，供注册到 AgentCore 与轮换时取回明文（仅内存）；
 *   - token_sha256：明文的 SHA-256，请求时按 (service_name, token_sha256) 索引查找，与登录会话令牌同一做法。
 * 一个工作空间的令牌失效或被注销，不影响其他工作空间。
 */

export interface McpWorkspaceTokenScope {
  instance: string;
  workspaceId: string;
  region: string;
}

interface TokenRow {
  id: number;
  service_name: string;
  instance: string;
  workspace_id: string;
  region: string;
  token_cipher: CipherEnvelope;
  token_hint: string;
  registered_mcp_id: string | null;
  updated_at: string;
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizeScope(scope: McpWorkspaceTokenScope): McpWorkspaceTokenScope {
  return { instance: String(scope.instance || '').trim(), workspaceId: String(scope.workspaceId || '').trim(), region: String(scope.region || '').trim() };
}

/** 签发（或覆盖）某个工作空间的令牌：返回明文，仅此一次 */
export async function issueWorkspaceToken(
  serviceName: string, scope: McpWorkspaceTokenScope, userId: number | null,
): Promise<{ token: string; hint: string }> {
  const s = normalizeScope(scope);
  if (!s.instance || !s.workspaceId) throw new Error('签发 MCP 工作空间令牌需要实例名与工作空间 ID');
  const token = randomBytes(32).toString('hex');
  const hint = maskHint(token);
  await exec(
    `INSERT INTO mcp_host_workspace_token
       (service_name, instance, workspace_id, region, token_cipher, token_sha256, token_hint, updated_by, updated_at)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,NOW())
     ON CONFLICT (service_name, instance, workspace_id) DO UPDATE SET
       region = CASE WHEN EXCLUDED.region <> '' THEN EXCLUDED.region ELSE mcp_host_workspace_token.region END,
       token_cipher = EXCLUDED.token_cipher, token_sha256 = EXCLUDED.token_sha256, token_hint = EXCLUDED.token_hint,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [serviceName, s.instance, s.workspaceId, s.region, JSON.stringify(sealSecret(token)), sha256Hex(token), hint, userId],
  );
  return { token, hint };
}

/** 按请求携带的令牌查找其绑定的工作空间；不是该服务的任何工作空间令牌 → null */
export async function findWorkspaceTokenScope(serviceName: string, bearer: string): Promise<McpWorkspaceTokenScope | null> {
  if (!bearer) return null;
  const row = await queryOne<TokenRow>(
    'SELECT instance, workspace_id, region, token_cipher FROM mcp_host_workspace_token WHERE service_name = $1 AND token_sha256 = $2',
    [serviceName, sha256Hex(bearer)],
  );
  if (!row) return null;
  // 索引命中后再比对明文（防哈希碰撞与脏数据）
  let plain = '';
  try {
    plain = openSecret(row.token_cipher);
  } catch {
    return null;
  }
  if (!sameToken(plain, bearer)) return null;
  return { instance: row.instance, workspaceId: row.workspace_id, region: row.region };
}

/** 取某个工作空间当前的令牌明文（注册到 AgentCore 时使用，仅内存）；未签发 → null */
export async function getWorkspaceTokenValue(serviceName: string, scope: McpWorkspaceTokenScope): Promise<string | null> {
  const row = await queryOne<TokenRow>(
    'SELECT token_cipher FROM mcp_host_workspace_token WHERE service_name = $1 AND instance = $2 AND workspace_id = $3',
    [serviceName, scope.instance, scope.workspaceId]);
  if (!row) return null;
  return openSecret(row.token_cipher);
}

export interface McpWorkspaceTokenDto {
  instance: string;
  workspaceId: string;
  region: string;
  hint: string;
  registeredMcpId: string | null;
  updatedAt: string;
}

/** 某个服务已签发的工作空间令牌（只出掩码） */
export async function listWorkspaceTokens(serviceName: string): Promise<McpWorkspaceTokenDto[]> {
  const rows = await query<TokenRow>(
    'SELECT instance, workspace_id, region, token_hint, registered_mcp_id, updated_at FROM mcp_host_workspace_token '
    + 'WHERE service_name = $1 ORDER BY id', [serviceName]);
  return rows.map(r => ({
    instance: r.instance, workspaceId: r.workspace_id, region: r.region, hint: r.token_hint,
    registeredMcpId: r.registered_mcp_id, updatedAt: r.updated_at,
  }));
}

/** 记录该工作空间令牌已注册到的 AgentCore MCP（mcpServerId；传 null 表示注销登记） */
export async function markWorkspaceTokenRegistered(serviceName: string, scope: McpWorkspaceTokenScope, mcpServerId: string | null): Promise<void> {
  await exec(
    'UPDATE mcp_host_workspace_token SET registered_mcp_id = $4, updated_at = NOW() '
    + 'WHERE service_name = $1 AND instance = $2 AND workspace_id = $3',
    [serviceName, scope.instance, scope.workspaceId, mcpServerId]);
}

/** 注销某个工作空间的令牌：之后该令牌的调用将被拒绝。AgentCore 里已注册的 MCP 条目不自动删除 */
export async function revokeWorkspaceToken(serviceName: string, scope: McpWorkspaceTokenScope): Promise<boolean> {
  const n = await exec(
    'DELETE FROM mcp_host_workspace_token WHERE service_name = $1 AND instance = $2 AND workspace_id = $3',
    [serviceName, scope.instance, scope.workspaceId]);
  return n > 0;
}
