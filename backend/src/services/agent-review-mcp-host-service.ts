import { query } from '../db/pool';
import { openSecret, type CipherEnvelope } from '../crypto/secret-box';
import { AdapterError } from '../domain/ports';
import { resolveHomeserverBase, loginWorkspaceUser } from '../adapters/agentcore-sso';
import type { AliyunCredContext } from './aliyun-cred-context';

/**
 * agent-review MCP 的 Matrix 访问上下文解析（《mcp-host-in-dashboard》§4）。
 *
 * Python 版用一组全局环境变量（MATRIX_HOMESERVER + 访问令牌，或用户名口令走 SSO）配置唯一的 Matrix 账号；
 * 进程内宿主后改为按下面的顺序解析，凭证不重复登记：
 *   1. 宿主配置里显式填写了 homeserver + 访问令牌 → 直接使用（等价 Python 的 MATRIX_ACCESS_TOKEN）；
 *   2. 已导入 Agent 团队的访问令牌（project_agent_team.access_token_cipher，导入时 SSO 登录获得，内存解密）：
 *      配置了 username 时只认该用户导入的团队，否则取令牌最近更新的团队；
 *      homeserver 未显式配置时经 resolveHomeserverBase 解析（与团队任务派发同一来源）；
 *   3. 配置了 username + password 且以上都没有 → 走 workspace SSO 登录换令牌（等价 Python 的 MATRIX_USERNAME/PASSWORD）；
 *   4. 都没有 → 可读错误。
 * 令牌只在内存流转，不写日志、不进返回值。
 */

/** agent-review 的 Matrix 手工配置（宿主从 mcp_host_settings 的配置与密钥信封中解析后传入；全部可选） */
export interface AgentReviewMatrixConfig {
  homeserver?: string;
  accessToken?: string;
  /** 导入团队时使用的 workspace 登录用户名；用于在已导入团队中挑选账号，或与 password 一起走 SSO */
  username?: string;
  password?: string;
}

export interface MatrixContext {
  homeserver: string;
  accessToken: string;
}

interface TeamTokenRow {
  id: number;
  instance: string;
  region: string;
  workspace_id: string;
  verified_by: string;
  access_token_cipher: CipherEnvelope | null;
  token_updated_at: Date | string | null;
}

/** 解密团队行里的 Matrix 访问令牌；密文缺失或无法解密返回空串（调用方换下一个候选）。 */
function teamAccessToken(row: TeamTokenRow): string {
  if (!row.access_token_cipher) return '';
  try {
    const auth = JSON.parse(openSecret(row.access_token_cipher)) as { accessToken?: unknown };
    return typeof auth.accessToken === 'string' ? auth.accessToken : '';
  } catch {
    return '';
  }
}

function normalizeHomeserver(raw: string): string {
  return raw.replace(/\/+$/, '');
}

export async function resolveAgentReviewMatrixContext(
  cfg: AgentReviewMatrixConfig,
  /** 平台阿里云凭证；解析 homeserver 与 SSO 登录需要，未配置时传 null */
  creds?: AliyunCredContext | null,
): Promise<MatrixContext> {
  // 1. 显式配置的访问令牌
  if (cfg.accessToken && cfg.homeserver) {
    return { homeserver: normalizeHomeserver(cfg.homeserver), accessToken: cfg.accessToken };
  }

  const rows = await query<TeamTokenRow>(
    'SELECT id, instance, region, workspace_id, verified_by, access_token_cipher, token_updated_at '
    + 'FROM project_agent_team ORDER BY token_updated_at DESC NULLS LAST, id DESC');

  // 2. 已导入团队的访问令牌
  const wantedUser = String(cfg.username ?? '').trim();
  for (const row of rows) {
    if (wantedUser && row.verified_by !== wantedUser) continue;
    const accessToken = teamAccessToken(row);
    if (!accessToken) continue;
    const homeserver = cfg.homeserver
      ? normalizeHomeserver(cfg.homeserver)
      : normalizeHomeserver(await resolveHomeserverBase(row.workspace_id, row.region, creds?.ak, creds?.sk, creds?.securityToken));
    return { homeserver, accessToken };
  }

  // 3. 用户名 + 口令走 SSO（沿用任意一个已导入团队所在的 workspace）
  if (wantedUser && cfg.password && rows.length > 0) {
    const { region, workspace_id: workspaceId } = rows[0];
    const login = await loginWorkspaceUser({
      region, workspaceId, userName: wantedUser, password: cfg.password,
      accessKeyId: creds?.ak, accessKeySecret: creds?.sk, securityToken: creds?.securityToken,
    });
    return { homeserver: normalizeHomeserver(login.homeserver), accessToken: login.accessToken };
  }

  throw new AdapterError('Matrix 未配置：请在系统配置页为 agent-review 填写 homeserver 与访问令牌，或先导入一个 Agent 团队');
}
