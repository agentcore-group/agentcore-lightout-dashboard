import { query, queryOne } from '../db/pool';
import { listIntegrations } from './integration-service';
import { listYunxiaoInstances, YUNXIAO_DEFAULT } from './yunxiao-credential-service';

/**
 * Webhook 共享能力：验签（多实例）与配置读写。
 * 密钥映射存于 app_setting.webhook_secrets（键 = 实例名；云效键 = 组织名如 default/acme，
 * Jira/GitLab/Jenkins 键 = 集成实例名）；需求 Webhook 的自动派发开关存于 app_setting.webhook_req_settings。
 */

/** 读取 webhook 密钥映射（实例名 → secret） */
async function readSecrets(): Promise<Record<string, string>> {
  const r = await queryOne<{ value: Record<string, unknown> }>('SELECT value FROM app_setting WHERE "key" = $1', ['webhook_secrets']);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(r?.value ?? {})) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

/** 写单个实例的 webhook 密钥（只覆盖该键，不动其它） */
async function writeSecret(key: string, secret: string): Promise<void> {
  await query(
    'UPDATE app_setting SET value = value || $2::jsonb, updated_at = NOW() WHERE "key" = $1',
    ['webhook_secrets', JSON.stringify({ [key]: secret })]);
}

/** 仅显式指定初始密钥时为新实例初始化，不覆盖管理员保存的配置。 */
export async function ensureDefaultYunxiaoWebhookSecret(): Promise<void> {
  const initial = process.env.YUNXIAO_INITIAL_WEBHOOK_SECRET?.trim();
  if (!initial) return;
  await query(
    "UPDATE app_setting SET value = value || jsonb_build_object($1::text, $2::text) " +
    "WHERE key = 'webhook_secrets' AND COALESCE(value ->> $1::text, '') = ''",
    [YUNXIAO_DEFAULT, initial]);
}

/**
 * webhook 验签（多实例）：token 与某实例在 webhook_secrets 中的 secret 匹配，返回实例名。
 * - gitlab/jenkins/jira：实例 = integration.name；
 * - yunxiao：实例 = 云效组织名（default 为默认实例，其余为命名组织）。
 */
export async function matchWebhookInstance(
  kind: 'gitlab' | 'jenkins' | 'jira' | 'tapd' | 'yunxiao', token: string,
): Promise<string | null> {
  if (!token) return null;
  const map = await readSecrets();
  // 云效：实例即云效组织（'default' 为默认组织，始终存在；其余为命名组织），与集成表无关
  if (kind === 'yunxiao') {
    const names = new Set<string>(['default']);
    for (const inst of await listYunxiaoInstances()) names.add(inst.name);
    for (const name of names) {
      const s = map[name];
      if (s && s === token) return name;
    }
    return null;
  }
  const all = await listIntegrations();
  for (const it of all) {
    if (it.key !== kind) continue;
    const s = map[it.name];
    if (s && s === token) return it.name;
  }
  return null;
}

/** 自动入队模式（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：
 *  off = 仅入库；team = 派发到默认团队（首团队，原开关打开的行为）；rules = 按产线分流规则入队（未命中回落默认团队） */
export type AutoEnqueueMode = 'off' | 'team' | 'rules';

/** 需求 Webhook 设置（自动派发开关按实例名；autoEnqueueMode 为 additive 模式表，缺省 = team） */
export interface ReqWebhookConfig {
  autoEnqueue: Record<string, boolean>;
  autoEnqueueMode: Record<string, Exclude<AutoEnqueueMode, 'off'>>;
}

/** 读取需求 Webhook 设置 */
export async function readReqWebhookConfig(): Promise<ReqWebhookConfig> {
  const r = await queryOne<{ value: { autoEnqueue?: Record<string, unknown>; autoEnqueueMode?: Record<string, unknown> } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['webhook_req_settings']);
  const autoEnqueue: Record<string, boolean> = {};
  for (const [k, v] of Object.entries(r?.value?.autoEnqueue ?? {})) {
    if (typeof v === 'boolean') autoEnqueue[k] = v;
  }
  const autoEnqueueMode: Record<string, Exclude<AutoEnqueueMode, 'off'>> = {};
  for (const [k, v] of Object.entries(r?.value?.autoEnqueueMode ?? {})) {
    if (v === 'team' || v === 'rules') autoEnqueueMode[k] = v;
  }
  return { autoEnqueue, autoEnqueueMode };
}

/** 某实例是否开启「创建即自动派发到需求队列」（缺省关闭） */
export async function isAutoEnqueueEnabled(instance: string): Promise<boolean> {
  return !!(await readReqWebhookConfig()).autoEnqueue[instance];
}

/** 已读取配置上的模式判定（纯函数；供批量读取场景避免逐键重读）：关闭 → off；开启且模式项 rules → rules；其余 → team */
export function autoEnqueueModeOf(cfg: ReqWebhookConfig, instance: string): AutoEnqueueMode {
  if (!cfg.autoEnqueue[instance]) return 'off';
  return cfg.autoEnqueueMode[instance] === 'rules' ? 'rules' : 'team';
}

/** 某实例的自动入队模式：开关关闭 → off；开启且模式表为 rules → rules；其余开启 → team（旧开关兼容） */
export async function getAutoEnqueueMode(instance: string): Promise<AutoEnqueueMode> {
  return autoEnqueueModeOf(await readReqWebhookConfig(), instance);
}

async function writeReqWebhookConfig(cur: ReqWebhookConfig): Promise<void> {
  await query(
    `INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    ['webhook_req_settings', JSON.stringify(cur)]);
}

/** 写某实例的自动派发开关（开启 = team 模式，清除模式表项；关闭 = 同时清除模式表项） */
export async function setAutoEnqueue(instance: string, enabled: boolean): Promise<void> {
  const cur = await readReqWebhookConfig();
  cur.autoEnqueue[instance] = enabled;
  delete cur.autoEnqueueMode[instance];
  await writeReqWebhookConfig(cur);
}

/** 写某实例的自动入队模式（设计 §5）：
 *  off → 开关关闭并清除模式项；team → 开关开启、清除模式项；rules → 开关开启且模式项 = rules */
export async function setAutoEnqueueMode(instance: string, mode: AutoEnqueueMode): Promise<void> {
  const cur = await readReqWebhookConfig();
  if (mode === 'off') {
    delete cur.autoEnqueue[instance];
    delete cur.autoEnqueueMode[instance];
  } else if (mode === 'team') {
    cur.autoEnqueue[instance] = true;
    delete cur.autoEnqueueMode[instance];
  } else {
    cur.autoEnqueue[instance] = true;
    cur.autoEnqueueMode[instance] = 'rules';
  }
  await writeReqWebhookConfig(cur);
}

/** 删除某实例的自动派发开关（REQ-2026-1750：自定义通道删除时清理 custom:<channel> 键，
 *  防同名重建继承旧开关）。键不存在零写入（幂等）；纯新增函数，既有读写函数零改动。
 *  自动入队模式表项一并清除（同名重建不继承旧模式）。 */
export async function clearAutoEnqueue(instance: string): Promise<void> {
  const cur = await readReqWebhookConfig();
  if (!(instance in cur.autoEnqueue) && !(instance in cur.autoEnqueueMode)) return;
  delete cur.autoEnqueue[instance];
  delete cur.autoEnqueueMode[instance];
  await writeReqWebhookConfig(cur);
}

/** 读取某实例的 webhook 配置快照（secret 是否已设置 + 自动派发开关与模式），供设置页展示 */
export async function getInstanceWebhookConfig(instance: string): Promise<{ secretSet: boolean; autoEnqueue: boolean; autoEnqueueMode: AutoEnqueueMode }> {
  const map = await readSecrets();
  const cfg = await readReqWebhookConfig();
  const autoEnqueue = !!cfg.autoEnqueue[instance];
  return {
    secretSet: !!(map[instance]),
    autoEnqueue,
    autoEnqueueMode: autoEnqueue ? (cfg.autoEnqueueMode[instance] === 'rules' ? 'rules' : 'team') : 'off',
  };
}

/** 保存某实例的 webhook 配置（secret 留空 = 保留原值；autoEnqueue/autoEnqueueMode 缺省 = 保留原设置；
 *  两者同传时 autoEnqueueMode 优先）。 */
export async function saveInstanceWebhookConfig(
  instance: string, opts: { secret?: string; autoEnqueue?: boolean; autoEnqueueMode?: AutoEnqueueMode },
): Promise<void> {
  const s = (opts.secret ?? '').trim();
  if (s) await writeSecret(instance, s);
  if (opts.autoEnqueueMode !== undefined) await setAutoEnqueueMode(instance, opts.autoEnqueueMode);
  else if (opts.autoEnqueue !== undefined) await setAutoEnqueue(instance, opts.autoEnqueue);
}

/** 全局公网回调基地址（云效/Jira/TAPD 从公网回调到本实例的对外地址）：
 *  手动值（app_setting.webhook_public_base_url）trim 非空优先；未配置回落环境变量
 *  WEBHOOK_PUBLIC_BASE_URL（trim，K8s 由 ConfigMap 注入公网 IP 直连地址）；
 *  两者皆空 = 未配置返回 ''，前端回落当前访问 origin（既有行为保留）。
 *  路径段语义（REQ-2026-1519 子路径部署）：基地址允许携带路径段（如 http://8.146.199.3/heideng），
 *  trim 后原样透传、后端不做裁剪；尾斜杠由前端统一修剪。前端仅在 origin 回落分支追加运行时推导的
 *  部署前缀，已配置基地址绝不二次叠加前缀（防双前缀）。 */
export async function getWebhookPublicBaseUrl(): Promise<string> {
  const r = await queryOne<{ value: unknown }>('SELECT value FROM app_setting WHERE "key" = $1', ['webhook_public_base_url']);
  const manual = typeof r?.value === 'string' ? (r.value as string).trim() : '';
  if (manual) return manual;
  return (process.env.WEBHOOK_PUBLIC_BASE_URL || '').trim();
}

/** 写全局公网回调基地址（存储为 jsonb 字符串值） */
export async function setWebhookPublicBaseUrl(baseUrl: string): Promise<void> {
  await query(
    `INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    ['webhook_public_base_url', JSON.stringify(baseUrl)]);
}