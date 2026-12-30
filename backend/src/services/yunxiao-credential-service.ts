import { CipherEnvelope, maskHint, openSecret, sealSecret } from '../crypto/secret-box';
import { exec, query, queryOne } from '../db/pool';
import { discoverIdentity, normalizeInstanceBase, withYunxiaoDefaults, YUNXIAO_CENTRAL_BASE, YunxiaoConn, YunxiaoCredentialInput, validateYunxiaoCredential } from '../adapters/yunxiao';
import { AdapterError } from '../domain/ports';
import { listProjects, updateSource } from './project-service';

/** 平台级设置键：云效共享凭证（多实例：一个云效组织 = 一个命名实例，一份 {域名, 用户名, PAT}，供 Projex/Codeup/Flow 统一复用） */
const SETTING_KEY = 'yunxiao_credentials';

/** 默认实例（= 默认组织）：provider 无后缀时（codeup/flow/yunxiao）映射到它；新增组织用自定义实例名 */
export const YUNXIAO_DEFAULT = 'default';

/** 实例名保留字：与系统类型 / 默认实例冲突，禁止用作云效实例名 */
export const YUNXIAO_RESERVED_NAMES = ['default', 'yunxiao', 'codeup', 'flow'];

export { YunxiaoCredentialInput };

/** 对前端返回的实例状态（永不返回密文/明文，仅实例名 + 域名 + 用户名掩码 + 更新时间 + 版本标识 + 非密组织标识） */
export interface YunxiaoInstanceDto {
  name: string;
  configured: boolean;
  apiBaseUrl: string | null;
  usernameHint: string | null;
  updatedAt: string | null;
  /** 版本类型：存量无 mode 字段缺省按 region 解读（不迁移） */
  mode: 'region' | 'central';
  /** 中心版组织标识（非密，可回显）；region 恒 null */
  orgId: string | null;
}

/** app_setting.value 的 JSON 形态（新格式）：实例名 → 密文信封 + 域名（非密文，展示用）+ 用户名掩码
 *  + mode/orgId（REQ-2026-1696：orgId 非密信息，与 apiBaseUrl 同级明文存展示位；密文载荷仍仅 {username, pat}） */
interface StoredInstance {
  apiBaseUrl?: string;
  usernameHint?: string;
  secretCipher?: CipherEnvelope;
  updatedAt?: string;
  mode?: 'region' | 'central';
  orgId?: string;
}

export function buildYunxiaoHint(cred: YunxiaoCredentialInput): { apiBaseUrl: string; usernameHint: string } {
  return {
    // 中心版接入点恒为常量（展示位与数据面推导共用）；region 为实例域名
    apiBaseUrl: cred.mode === 'central' ? YUNXIAO_CENTRAL_BASE : cred.apiBaseUrl.trim().replace(/\/+$/, ''),
    usernameHint: 'username=' + maskHint(cred.username.trim()),
  };
}

/** 读取并归一化：旧单凭证形态（顶层含 secretCipher）视为默认实例；否则为 实例名 → 实例 的映射 */
async function readStored(): Promise<Record<string, StoredInstance>> {
  const row = await queryOne<{ value: unknown; updated_at: string | Date | null }>(
    'SELECT value, updated_at FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const raw = (row?.value ?? {}) as Record<string, unknown>;
  if (raw && (raw.secretCipher !== undefined || raw.apiBaseUrl !== undefined) && raw.usernameHint !== undefined) {
    // 旧单凭证：{ secretCipher, apiBaseUrl, usernameHint } → 默认实例
    const inst: StoredInstance = { ...(raw as StoredInstance) };
    if (!inst.updatedAt && row?.updated_at) inst.updatedAt = new Date(row.updated_at).toISOString();
    return { [YUNXIAO_DEFAULT]: inst };
  }
  const out: Record<string, StoredInstance> = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = (v && typeof v === 'object') ? (v as StoredInstance) : {};
  }
  return out;
}

async function writeStored(map: Record<string, StoredInstance>): Promise<void> {
  if (!Object.keys(map).length) {
    await query('DELETE FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
    return;
  }
  await query(
    `INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTING_KEY, JSON.stringify(map)]);
}

/** 全部云效实例（默认实例排最前，其余按名称排序） */
export async function listYunxiaoInstances(): Promise<YunxiaoInstanceDto[]> {
  const map = await readStored();
  const names = Object.keys(map).sort((a, b) =>
    a === YUNXIAO_DEFAULT ? -1 : (b === YUNXIAO_DEFAULT ? 1 : a.localeCompare(b)));
  return names.map(name => {
    const v = map[name] ?? {};
    return {
      name,
      configured: !!v.secretCipher,
      apiBaseUrl: v.apiBaseUrl ?? null,
      usernameHint: v.usernameHint ?? null,
      updatedAt: v.updatedAt ?? null,
      mode: v.mode === 'central' ? 'central' : 'region',
      orgId: v.orgId ?? null,
    };
  });
}

/** 保存（加密落库）：仅本地格式校验，不探活；供面板「测试并保存」在探活通过后调用。
 *  REQ-2026-1696：mode/orgId 落展示位（非密）；密文载荷恒 {username, pat} 不变 */
export async function saveYunxiaoCredential(name: string, cred: YunxiaoCredentialInput): Promise<void> {
  const c = withYunxiaoDefaults(cred);
  validateYunxiaoCredential(c);
  const key = name.trim() || YUNXIAO_DEFAULT;
  const cipher = sealSecret(JSON.stringify({ username: c.username.trim(), pat: c.pat.trim() }));
  const map = await readStored();
  map[key] = {
    secretCipher: cipher, ...buildYunxiaoHint(c),
    mode: c.mode, ...(c.mode === 'central' && c.orgId ? { orgId: c.orgId } : {}),
    updatedAt: new Date().toISOString(),
  };
  await writeStored(map);
}

/** 清除某实例（缺省 = 默认实例）；删空则整行移除 */
export async function clearYunxiaoCredential(name?: string): Promise<void> {
  const map = await readStored();
  delete map[(name && name.trim()) || YUNXIAO_DEFAULT];
  await writeStored(map);
}

/** 解密某实例凭证（name 缺省 = 默认实例；仅供服务端调用云效数据面 API，绝不外传、绝不打日志） */
export async function openYunxiaoCredential(name?: string): Promise<YunxiaoCredentialInput | null> {
  const key = (name && name.trim()) || YUNXIAO_DEFAULT;
  const map = await readStored();
  const v = map[key];
  if (!v?.secretCipher) return null;
  try {
    const inner = JSON.parse(openSecret(v.secretCipher)) as { username: string; pat: string };
    // 存量无 mode 字段缺省按 region 解读（不迁移）；central 实例 apiBaseUrl 落库即中心版常量
    return {
      apiBaseUrl: String(v.apiBaseUrl ?? ''), username: inner.username, pat: inner.pat,
      mode: v.mode === 'central' ? 'central' : 'region', orgId: v.orgId,
    };
  } catch {
    // SECRET_MASTER_KEY 变更会导致旧密文无法解密：翻译成用户可操作的 422（对齐 sync-service 实例凭证范式），而非 500；
    // 不透出原生 crypto 错误细节，绝不含明文/密文
    throw new AdapterError('云效实例' + (key === YUNXIAO_DEFAULT ? '' : '「' + key + '」')
      + '凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 数据源接入 → 云效」重新保存域名、用户名与 PAT');
  }
}

/* ---------- 实例（组织）与数据源 provider 的映射 ---------- */

/** provider（如 codeup / codeup-acme / flow / yunxiao-x）→ 云效实例名（默认实例 = 'default'） */
export function yunxiaoOrgOf(provider?: string): string {
  const p = (provider || '').trim();
  if (!p) return YUNXIAO_DEFAULT;
  for (const k of ['yunxiao', 'codeup', 'flow']) {
    if (p === k) return YUNXIAO_DEFAULT;
    if (p.startsWith(k + '-')) return p.slice(k.length + 1);
  }
  return p;
}

/** 云效实例名 → 某数据源 provider（默认实例无后缀；非默认实例 = 类型-实例名） */
export function yunxiaoProviderOf(kind: 'yunxiao' | 'codeup' | 'flow', org: string): string {
  return org === YUNXIAO_DEFAULT ? kind : kind + '-' + org;
}

/** Flow 运行事件的 refKey（REQ-2026-1010 §2；采集 pollFlowRuns 与统计 stats-service 共用，保证读写同口径）：
 *  默认实例 = 'flow:pipe:<pipelineId>'（兼容多实例改造前已落库的事件）；
 *  其它实例 = 'flow-<组织>:pipe:<pipelineId>' —— 各组织流水线 id 各自独立，不带实例维度时不同组织的同号流水线会互相串数。 */
export function flowRefKeyOf(provider: string | undefined, pipelineId: number | string): string {
  const inst = (provider || '').trim() || 'flow';
  return `${inst}:pipe:${pipelineId}`;
}

/** 云效数据面调用上下文：按 provider（= 绑定实例名）解析 YunxiaoConn {接入点, PAT, orgId?}；
 *  orgId 存在 ⇔ 中心版（数据面产品路径插 organizations/{orgId} 段）；未配置给可操作提示 */
export async function requireYunxiao(provider?: string): Promise<YunxiaoConn> {
  const org = yunxiaoOrgOf(provider);
  const cred = await openYunxiaoCredential(org === YUNXIAO_DEFAULT ? undefined : org);
  if (!cred || !cred.apiBaseUrl || !cred.pat) {
    throw new AdapterError('云效实例' + (org === YUNXIAO_DEFAULT ? '' : '「' + org + '」')
      + '凭证未配置：请先在「系统配置 → 数据源接入 → 云效」中配置实例域名、用户名与 PAT');
  }
  if (cred.mode === 'central' && !cred.orgId) {
    throw new AdapterError('云效实例「' + org + '」凭证不完整（中心版缺少组织标识）：请到「系统配置 → 数据源接入 → 云效」重新保存');
  }
  return {
    base: normalizeInstanceBase(cred.apiBaseUrl), pat: cred.pat,
    ...(cred.mode === 'central' && cred.orgId ? { orgId: cred.orgId } : {}),
  };
}

/** 全部已配置的云效实例（组织），供轮询引擎逐实例探查资源（中心版携带 orgId） */
export async function listConfiguredYunxiaoOrgs(): Promise<Array<{ org: string; base: string; pat: string; orgId?: string }>> {
  const out: Array<{ org: string; base: string; pat: string; orgId?: string }> = [];
  for (const inst of await listYunxiaoInstances()) {
    if (!inst.configured) continue;
    try {
      const cred = await openYunxiaoCredential(inst.name === YUNXIAO_DEFAULT ? undefined : inst.name);
      if (!cred || !cred.apiBaseUrl || !cred.pat) continue;
      out.push({
        org: inst.name, base: normalizeInstanceBase(cred.apiBaseUrl), pat: cred.pat,
        ...(cred.mode === 'central' && cred.orgId ? { orgId: cred.orgId } : {}),
      });
    } catch {
      // 单实例解密失败不阻断其他实例探查；告警不含任何凭证值
      console.warn(`[yunxiao] 实例「${inst.name}」凭证无法解密，已跳过：请到「系统配置 → 数据源接入 → 云效」重新保存`);
    }
  }
  return out;
}

/* ---------- 换账号/组织变更检测 + 清理（避免盲覆盖后悬挂引用静默失效） ---------- */

function hostOf(base: string): string {
  try { return new URL(base.startsWith('http') ? base : 'https://' + base).hostname; } catch { return base; }
}

/** 某云效实例的快照/绑定键（默认实例无后缀） */
function instanceKeys(org: string): { repo: string; cicd: string; req: string } {
  if (org === YUNXIAO_DEFAULT) return { repo: 'codeup', cicd: 'flow', req: 'yunxiao' };
  return { repo: 'codeup-' + org, cicd: 'flow-' + org, req: 'yunxiao-' + org };
}

export interface CredentialChangePreview {
  changed: boolean;
  old: { username: string; host: string; orgId: string; mode: 'region' | 'central' } | null;
  new: { username: string; host: string; orgId: string; mode: 'region' | 'central' };
  impacts: { projectsWithSelected: number; snapshots: number; teams: number };
}

/** 凭证输入 → 数据面 conn（central 携带 orgId；base 已归一为接入点） */
function connOf(cred: YunxiaoCredentialInput): YunxiaoConn {
  return {
    base: normalizeInstanceBase(cred.apiBaseUrl), pat: cred.pat.trim(),
    ...(cred.mode === 'central' && cred.orgId ? { orgId: cred.orgId } : {}),
  };
}

/** 保存前探活新凭证身份/组织，与该实例旧凭证比对；变化则列出受影响关联供前端告警+处置。
 *  REQ-2026-1696：按 mode 分版探活（旧实例按其库内 mode）；changed 判定逻辑不变——
 *  region↔central 切换 host 必变、central 换组织 orgId 变 → changed=true → 前端换账号确认 */
export async function previewYunxiaoCredentialChange(name: string, cred: YunxiaoCredentialInput): Promise<CredentialChangePreview> {
  const org = name.trim() || YUNXIAO_DEFAULT;
  const c = withYunxiaoDefaults(cred);
  const newId = await discoverIdentity(connOf(c));
  const newHost = hostOf(c.apiBaseUrl);
  // 旧凭证不可解密时不阻断重配恢复路径：按「无旧凭证可比」处理（changed=false），保存流程照常可走
  const old = await openYunxiaoCredential(org === YUNXIAO_DEFAULT ? undefined : org).catch(() => null);
  let oldInfo: CredentialChangePreview['old'] = null;
  if (old) {
    let oldOrg = '';
    try { oldOrg = (await discoverIdentity(connOf(old))).orgId; } catch { /* 旧凭证失效则仅比域名/用户名 */ }
    oldInfo = { username: old.username, host: hostOf(old.apiBaseUrl), orgId: oldOrg, mode: old.mode === 'central' ? 'central' : 'region' };
  }
  const changed = !!oldInfo && (
    oldInfo.username !== c.username.trim() ||
    oldInfo.host !== newHost ||
    (!!oldInfo.orgId && !!newId.orgId && oldInfo.orgId !== newId.orgId));
  const keys = instanceKeys(org);
  const projects = await listProjects();
  const projectsWithSelected = projects.filter(p =>
    ((p.sources?.repo?.provider === keys.repo && ((p.sources?.repo?.selected) || []).length) ||
     (p.sources?.cicd?.provider === keys.cicd && ((p.sources?.cicd?.selected) || []).length))).length;
  const snaps = await query<{ key: string }>(
    'SELECT "key" FROM sync_snapshot WHERE "key" IN ($1,$2,$3) OR "key" LIKE $4',
    [keys.repo, keys.cicd, keys.req, keys.req + ':%']);
  const teams = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM project_agent_team');
  return {
    changed, old: oldInfo,
    new: { username: c.username.trim(), host: newHost, orgId: newId.orgId, mode: c.mode === 'central' ? 'central' : 'region' },
    impacts: { projectsWithSelected, snapshots: snaps.length, teams: Number(teams?.n ?? 0) },
  };
}

/** 换账号后清理某实例的失效引用：重置该实例快照 + 清空指向该实例的项目 repo/cicd 挑选清单 */
export async function cleanupAfterYunxiaoChange(name = YUNXIAO_DEFAULT): Promise<{ snapshotsCleared: number; sourcesCleared: number }> {
  const keys = instanceKeys(name.trim() || YUNXIAO_DEFAULT);
  const snaps = await query<{ key: string }>(
    'SELECT "key" FROM sync_snapshot WHERE "key" IN ($1,$2,$3) OR "key" LIKE $4',
    [keys.repo, keys.cicd, keys.req, keys.req + ':%']);
  await exec('DELETE FROM sync_snapshot WHERE "key" IN ($1,$2,$3) OR "key" LIKE $4',
    [keys.repo, keys.cicd, keys.req, keys.req + ':%']);
  const rows = await query<{ project_id: number; kind: 'repo' | 'cicd'; provider: string; locator: unknown; selected: unknown[] }>(
    "SELECT project_id, kind, provider, locator, selected FROM project_source WHERE kind IN ('repo','cicd')");
  let sourcesCleared = 0;
  for (const r of rows) {
    const expect = r.kind === 'repo' ? keys.repo : keys.cicd;
    if (String(r.provider ?? '') !== expect) continue;
    const sel = Array.isArray(r.selected) ? r.selected : [];
    if (!sel.length) continue;
    await updateSource(r.project_id, r.kind, { provider: String(r.provider), locator: (r.locator as Record<string, unknown>) || {}, selected: [] });
    sourcesCleared++;
  }
  return { snapshotsCleared: snaps.length, sourcesCleared };
}
