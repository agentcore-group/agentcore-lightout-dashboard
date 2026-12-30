import { randomBytes, createHash } from 'node:crypto';
import { AdapterError } from '../domain/ports';
import { resolveHomeserverBase, matrixOrigin } from '../adapters/agentcore-sso';
import { listServiceEndpoints, AgentcoreTeamUser } from '../adapters/agentcore';
import * as db from '../db/pool';
export interface BrowserInput {
  region: string;
  workspaceId: string;
  teamId: string;
  userName: string;
  actor: number;
  injectContract?: boolean;
  browser?: 'start' | 'finish';
  state?: string;
  ticket?: string;
}
export interface BrowserRedirect {
  state: string;
  url: string;
}
function nonce(state: string) {
  return 'ac1:' + createHash('sha256').update(state).digest('base64url').slice(0, 28);
}
function fail(msg: string): never {
  throw new AdapterError(msg);
}
async function request(base: string, path: string, body?: object, token?: string) {
  const headers: Record<string, string> = token ? { Authorization: 'Bearer ' + token } : {};
  if (body) headers['Content-Type'] = 'application/json';
  try {
    const res = await fetch(base + '/_matrix/client/v3/' + path, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      headers,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) fail('Matrix ' + path + ' 返回 HTTP ' + res.status + '，请重新授权或检查协作端点');
    return (await res.json()) as {
      flows?: { type: string; identity_providers?: { id: string }[] }[];
      access_token?: string;
      user_id?: string;
      device_id?: string;
    };
  } catch (e) {
    if (e instanceof AdapterError) throw e;
    fail('无法访问 Matrix ' + path + '，请检查协作端点、DNS 和 HTTPS 连通性');
  }
}
export async function authorize(
  project: number,
  d: BrowserInput,
  user: AgentcoreTeamUser,
  c: { instance: string; ak: string; sk: string; securityToken?: string },
): Promise<BrowserRedirect | import('../adapters/agentcore-sso').WorkspaceUserLogin> {
  const { region, workspaceId, teamId, userName, actor, injectContract } = d;
  const binding = JSON.stringify([
    actor,
    project,
    c.instance,
    region,
    workspaceId,
    teamId,
    userName,
    user.userId,
    injectContract,
  ]);
  const hs = await resolveHomeserverBase(workspaceId, region, c.ak, c.sk, c.securityToken);
  matrixOrigin(hs);
  if (d.browser === 'start') {
    const eps = await listServiceEndpoints(region, workspaceId, c.ak, c.sk, c.securityToken);
    const ep = eps.find((e) => e.name.endsWith('-collaboration-matrix_client'));
    if (!ep) fail('未找到 Matrix 协作入口');
    const url = matrixOrigin(ep.internetUrl || ep.vpcUrl);
    const flows = await request(hs, 'login');
    const idp = flows.flows?.find((f) => f.type === 'm.login.sso')?.identity_providers?.[0]?.id;
    if (!idp) fail('未找到 SSO 身份提供方，请检查用户池');
    await db.exec("DELETE FROM app_setting WHERE key LIKE 'ac1:%' AND updated_at < now()-interval '5 minutes'");
    const state = randomBytes(32).toString('hex');
    await db.exec('INSERT INTO app_setting(key,value) VALUES ($1,$2::jsonb)', [
      nonce(state),
      JSON.stringify({ binding, hs }),
    ]);
    return { state, url: url + '/_matrix/client/v3/login/sso/redirect/' + encodeURIComponent(idp) };
  }
  if (!d.state || !d.ticket) fail('请重新登录授权');
  const consumed = await db.exec(
    "DELETE FROM app_setting WHERE key=$1 AND value=$2::jsonb AND updated_at >= now()-interval '5 minutes'",
    [nonce(d.state), JSON.stringify({ binding, hs })],
  );
  if (consumed !== 1) fail('授权已过期、已使用或团队信息变化，请重新授权');
  const s = await request(hs, 'login', {
    type: 'm.login.token',
    token: d.ticket,
    initial_device_display_name: 'lightout-dashboard',
  });
  if (!s.access_token) fail('未获得 Matrix 会话');
  try {
    const who = await request(hs, 'account/whoami', undefined, s.access_token);
    if (
      !s.device_id ||
      !s.user_id ||
      who.user_id !== s.user_id ||
      ![userName, user.userId].filter(Boolean).some((n) => '@' + n === s.user_id?.split(':')[0])
    )
      fail('浏览器登录账号与所选成员不一致，请切换账号后重新授权');
    return { userId: s.user_id, accessToken: s.access_token, homeserver: hs, deviceId: s.device_id };
  } catch (e) {
    await request(hs, 'logout', {}, s.access_token).catch(() => {});
    throw e;
  }
}
