import { CipherEnvelope, maskHint, openSecret, sealSecret } from '../crypto/secret-box';
import { query, queryOne } from '../db/pool';
import { AdapterError, TestResult } from '../domain/ports';
import { testers } from '../adapters';
import { assertJiraAuthMethod } from '../adapters/jira';
// REQ-2026-1719（设计 §3.2）：providers 切换成功 → 清空全部项目 discovery 缓存。
// 与 discovery-cache-service → discovery-status-service → 本模块构成循环，双方均仅在调用期取函数，
// CJS 下安全（仿 sync-service ↔ agent-team-service 先例）
import { invalidateDiscoveryCache } from './discovery-cache-service';
// REQ-2026-1723 阶段二：集成凭证/实例变更 → 失效 homeserver 解析缓存（低频写点显式失效，TTL 兜底）
import { invalidateHomeserverCache } from '../adapters/agentcore-sso';

interface IntegrationRow {
  key: string;
  name: string | null;
  category: string;
  display_name: string;
  status: string;
  config: Record<string, unknown>;
  secret_cipher: CipherEnvelope | null;
  secret_hint: string | null;
  last_tested_at: string | null;
  last_error: string | null;
}

export interface IntegrationDto {
  key: string;
  /** 实例名（全局唯一）；缺省 = key（默认实例）。多实例后 project_source.provider 引用此值 */
  name: string;
  category: string;
  displayName: string;
  status: string;
  config: Record<string, unknown>;
  /** 凭证掩码提示（永不返回密文/明文） */
  secretHint: string | null;
  lastTestedAt: string | null;
  lastError: string | null;
}

/** 实例名归一：不传时 = 系统类型（默认实例），保证存量语义不变 */
export function instanceName(key: string, name?: string): string {
  return name && name.trim() ? name.trim() : key;
}

function toDto(row: IntegrationRow): IntegrationDto {
  return {
    key: row.key,
    name: row.name ?? row.key,
    category: row.category,
    displayName: row.display_name,
    status: row.status,
    config: row.config ?? {},
    secretHint: row.secret_hint,
    lastTestedAt: row.last_tested_at,
    lastError: row.last_error,
  };
}

export async function listIntegrations(): Promise<IntegrationDto[]> {
  const rows = await query<IntegrationRow>(
    'SELECT "key", name, category, display_name, status, config, secret_cipher, secret_hint, last_tested_at, last_error FROM integration ORDER BY id');
  return rows.map(toDto);
}

/** 执行探活：Adapter 抛错统一翻译为 ok=false（面向用户的 detail） */
async function runTest(key: string, config: Record<string, unknown>, secrets: Record<string, string>): Promise<TestResult> {
  const tester = testers[key];
  if (tester === undefined) throw new AdapterError(`未知集成：${key}`);
  if (!tester) return { ok: true, latencyMs: 0, detail: '已保存配置（该系统探活暂未实现，M1 范围外）' };
  try {
    return await tester({ config, secrets });
  } catch (e) {
    if (e instanceof AdapterError) return { ok: false, latencyMs: 0, detail: e.message };
    throw e;
  }
}

/** 仅测试，不落库 */
export function testIntegration(key: string, config: Record<string, unknown>, secrets: Record<string, string>): Promise<TestResult> {
  if (key === 'jira') assertJiraAuthMethod(config, secrets);   // jira dc 形态一致性校验（REQ-2026-1691）
  return runTest(key, config, secrets);
}

function buildHint(secrets: Record<string, string>): string {
  return Object.entries(secrets)
    .map(([k, v]) => k + '=' + maskHint(v))
    .join(' · ')
    .slice(0, 120);
}

/** 测试并接入：探活通过后加密落库（status=connected）；失败仅记录 last_error，不落凭证 */
/** HD-WS-004：agentcore 实例是纯凭证载体，config 不持久化 region/workspaceId/workspaceName
 *  （region 仅作 connect/test 探活瞬态入参；ws/region 单一事实源 = 已导入团队）。其它系统原样。 */
function stripAgentcoreConfig(key: string, config: Record<string, unknown>): Record<string, unknown> {
  if (key !== 'agentcore') return config;
  const { region: _region, workspaceId: _wsId, workspaceName: _wsName, ...rest } = config;
  return rest;
}

export async function connectIntegration(
  key: string,
  name: string | undefined,
  category: string,
  displayName: string,
  config: Record<string, unknown>,
  secrets: Record<string, string>,
): Promise<TestResult> {
  const inst = instanceName(key, name);
  if (key === 'jira') assertJiraAuthMethod(config, secrets);   // jira dc 形态一致性校验（REQ-2026-1691），违例 422 不落凭证
  // 先以原始 config 探活（agentcore 的瞬态 region 供 ListWorkspaces 使用），通过后剥离三键落库
  const result = await runTest(key, config, secrets);
  if (!result.ok) {
    await query(
      'UPDATE integration SET last_tested_at = NOW(), last_error = $1, updated_at = NOW() WHERE name = $2',
      [result.detail, inst]);
    return result;
  }
  await query(
    `INSERT INTO integration ("key", name, category, display_name, status, config, secret_cipher, secret_hint, last_tested_at, last_error)
     VALUES ($1, $2, $3, $4, 'connected', $5::jsonb, $6::jsonb, $7, NOW(), NULL)
     ON CONFLICT (name) DO UPDATE SET "key" = EXCLUDED."key", category = EXCLUDED.category, display_name = EXCLUDED.display_name,
       status = 'connected', config = EXCLUDED.config, secret_cipher = EXCLUDED.secret_cipher,
       secret_hint = EXCLUDED.secret_hint, last_tested_at = NOW(), last_error = NULL, updated_at = NOW()`,
    [key, inst, category, displayName, JSON.stringify(stripAgentcoreConfig(key, config)), JSON.stringify(sealSecret(JSON.stringify(secrets))), buildHint(secrets)]);
  invalidateHomeserverCache(); // REQ-2026-1723：凭证/配置已变更，解析缓存全清（低频写点）
  return result;
}

/** 仅保存（不探活）：无 secrets 时保留旧密文 */
export async function saveIntegration(
  key: string,
  name: string | undefined,
  category: string,
  displayName: string,
  config: Record<string, unknown>,
  secrets?: Record<string, string>,
): Promise<void> {
  const inst = instanceName(key, name);
  // jira dc 形态一致性校验（REQ-2026-1691）：仅 secrets 非空时；缺省/空 = 保留原凭证，不校验
  if (key === 'jira' && secrets && Object.keys(secrets).length) assertJiraAuthMethod(config, secrets);
  const existing = await queryOne<IntegrationRow>(
    'SELECT secret_cipher FROM integration WHERE name = $1', [inst]);
  if (!existing) throw new AdapterError(`未知集成实例：${inst}`);
  const cipher = secrets && Object.keys(secrets).length
    ? JSON.stringify(sealSecret(JSON.stringify(secrets)))
    : JSON.stringify(existing.secret_cipher);
  const hint = secrets && Object.keys(secrets).length ? buildHint(secrets) : undefined;
  await query(
    'UPDATE integration SET category = $1, display_name = $2, config = $3::jsonb, secret_cipher = $4::jsonb, secret_hint = COALESCE($5, secret_hint), updated_at = NOW() WHERE name = $6',
    [category, displayName, JSON.stringify(stripAgentcoreConfig(key, config)), cipher, hint ?? null, inst]);
  invalidateHomeserverCache(); // REQ-2026-1723：凭证/配置已变更，解析缓存全清（低频写点）
}

/** 解密已存凭证（仅服务端内存使用；按实例名取） */
export async function openStoredSecrets(name: string): Promise<Record<string, string> | null> {
  const row = await queryOne<Pick<IntegrationRow, 'secret_cipher'>>(
    'SELECT secret_cipher FROM integration WHERE name = $1', [name]);
  if (!row?.secret_cipher) return null;
  return JSON.parse(openSecret(row.secret_cipher)) as Record<string, string>;
}

/** 用已存凭证探活（编辑面板「测试连接」）：顺带刷新实例 status / last_tested_at / last_error */
export async function pingIntegration(name: string): Promise<TestResult> {
  const row = await queryOne<Pick<IntegrationRow, 'key' | 'name' | 'config'>>(
    'SELECT "key", name, config FROM integration WHERE name = $1', [name]);
  if (!row) throw new AdapterError(`未知集成实例：${name}`);
  const inst = row.name ?? row.key;
  const secrets = (await openStoredSecrets(inst)) ?? {};
  const result = await runTest(row.key, row.config ?? {}, secrets);
  await query(
    'UPDATE integration SET status = $1, last_tested_at = NOW(), last_error = $2, updated_at = NOW() WHERE name = $3',
    [result.ok ? 'connected' : 'error', result.ok ? null : result.detail, inst]);
  return result;
}

/** 删除实例：默认实例（name=key）不可删；被项目绑定时拒绝并返回引用项目名（由前端提示改绑）。
 *  连带清理：实例快照、webhook_secrets 中的实例键；全局 providers 缺省引用回落到系统类型 */
export async function removeIntegration(name: string): Promise<{ boundProjects: string[] }> {
  const row = await queryOne<Pick<IntegrationRow, 'key' | 'name'>>(
    'SELECT "key", name FROM integration WHERE name = $1', [name]);
  if (!row) throw new AdapterError(`未知集成实例：${name}`);
  const inst = row.name ?? row.key;
  if (inst === row.key) throw new AdapterError(`${row.key} 为系统默认实例，不可删除（仅可编辑配置）`);
  const refs = await query<{ name: string }>(
    'SELECT DISTINCT p.name FROM project_source ps JOIN project p ON p.id = ps.project_id WHERE ps.provider = $1 ORDER BY 1', [inst]);
  if (refs.length) return { boundProjects: refs.map(r => r.name) };
  await query('DELETE FROM integration WHERE name = $1', [inst]);
  invalidateHomeserverCache(); // REQ-2026-1723：实例移除，解析缓存全清（低频写点）
  // CodeArts 流水线/构建快照使用 <实例名>:pipelines，与代码库快照一并清理
  await query('DELETE FROM sync_snapshot WHERE "key" = $1 OR "key" = $1 || \':pipelines\'', [inst]);
  await query('UPDATE app_setting SET value = value - $1 WHERE "key" = $2', [inst, 'webhook_secrets']);
  const provs = await getProviders();
  let changed = false;
  for (const k of ['req', 'repo', 'cicd'] as const) {
    if (provs[k] === inst) { provs[k] = row.key; changed = true; }
  }
  if (changed) await setProviders(provs);
  return { boundProjects: [] };
}

/* ---------- 数据源激活状态（providers） ---------- */

export interface Providers { req: string; repo: string; cicd: string; }

export async function getProviders(): Promise<Providers> {
  const row = await queryOne<{ value: Providers }>('SELECT value FROM app_setting WHERE "key" = $1', ['providers']);
  return row?.value ?? { req: 'yunxiao', repo: 'codeup', cicd: 'flow' };
}

export async function setProviders(p: Providers): Promise<void> {
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['providers', JSON.stringify(p)]);
  // REQ-2026-1719：切换成功 → 清空全部项目缓存（下次 GET 走 miss 路径 + 轮询兜底）；
  // 覆盖 PUT /api/providers 与 removeIntegration 缺省回落两条写路径
  invalidateDiscoveryCache();
}
