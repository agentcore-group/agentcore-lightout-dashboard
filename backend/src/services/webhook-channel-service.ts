import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { query, queryOne, exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { sealSecret, openSecret, maskHint, type CipherEnvelope } from '../crypto/secret-box';
import { listProjects } from './project-service';
import {
  readReqWebhookConfig, setAutoEnqueue, setAutoEnqueueMode, clearAutoEnqueue, autoEnqueueModeOf,
  type AutoEnqueueMode,
} from './webhook-service';

/**
 * REQ-2026-1750：自定义协议 Webhook 通道存储与 CRUD。
 * 设计契约：docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §4.2/§6。
 * - 一行一通道（webhook_channel），通道名全局 UNIQUE = URL 路径段 = requirement.source 后缀；
 * - secret 走 AES-256-GCM 信封（sealSecret/openSecret），DTO 只暴露 secretSet/secretHint，绝不回显明文/密文；
 * - autoEnqueue 复用既有 webhook_req_settings.autoEnqueue['custom:<channel>']（命名空间防与集成实例名碰撞）；
 * - 绑定项目创建后不可变（改绑 = 删除重建，避免已入库需求 source 归属漂移）。
 */

/* ---------------- zod 契约（设计 §4.2，实现事实源） ---------------- */

/** 通道名：小写字母/数字/短横线，1–32 位，字母数字开头；与 index.ts 白名单正则字符集一致 */
export const CHANNEL_NAME = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/,
  '通道名仅允许小写字母、数字、短横线，1–32 位且以字母或数字开头');

/** JSONPath-lite 单路径（设计 §5.1）：$ 根 + .name 子字段 + [n] 数组下标 + ["key"] 引号键 */
export const PATH_RULE = z.string().min(1).max(256).regex(
  /^\$(\.[A-Za-z0-9_-]+|\[\d+\]|\["[^"\]]+"\])*$/,
  '路径仅支持 JSONPath-lite：$.a.b、$[0]、$["a.b"]（不支持通配符/过滤/递归）');

/** 字段提取规则：paths 依序取第一个非空值；default 为全缺失兜底 */
export const FIELD_RULE = z.object({
  paths: z.array(PATH_RULE).min(1).max(5),
  default: z.string().max(200).optional(),
});
export type FieldRule = z.infer<typeof FIELD_RULE>;

/** 事件识别规则：仅创建类事件放行（equals 忽略大小写精确 / contains 忽略大小写子串 / allowMissing 显式兜底） */
export const EVENT_RULE = z.object({
  paths: z.array(PATH_RULE).min(1).max(5),
  equals: z.array(z.string().min(1).max(64)).max(20).optional(),
  contains: z.array(z.string().min(1).max(64)).max(20).optional(),
  allowMissing: z.boolean().optional(),
}).refine(e => !!(e.equals?.length || e.contains?.length || e.allowMissing),
  'event 至少配置 equals/contains 之一，或显式 allowMissing=true');
export type EventRule = z.infer<typeof EVENT_RULE>;

/** 产线状态枚举（statusMap 值域；与 mapExternalStatus 输出一致） */
export const PIPELINE_STATUS = z.enum(['review', 'dev', 'test', 'deploy', 'done', 'cancelled']);
export type PipelineStatus = z.infer<typeof PIPELINE_STATUS>;

/** 映射规则（纯数据，无脚本）：event 必填；fields.externalId 必填，其余可选 */
export const MAPPING = z.object({
  event: EVENT_RULE,
  fields: z.object({
    externalId: FIELD_RULE,
    code: FIELD_RULE.optional(),
    title: FIELD_RULE.optional(),
    description: FIELD_RULE.optional(),
    priority: FIELD_RULE.optional(),
    owner: FIELD_RULE.optional(),
    status: FIELD_RULE.optional(),
    locator: FIELD_RULE.optional(),
  }),
  priorityMap: z.record(z.string().max(64), z.enum(['P0', 'P1', 'P2'])).optional(),
  statusMap: z.record(z.string().max(64), PIPELINE_STATUS).optional(),
});
export type Mapping = z.infer<typeof MAPPING>;

export const CHANNEL_CREATE = z.object({
  name: CHANNEL_NAME,
  displayName: z.string().trim().max(64).optional(),
  projectId: z.number().int().positive(),
  secret: z.string().min(8).max(128),
  mapping: MAPPING,
  locatorValue: z.string().trim().max(128).optional(),
  autoEnqueue: z.boolean().optional(),
  /** 自动入队模式（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：与 autoEnqueue 同传时本字段优先 */
  autoEnqueueMode: z.enum(['off', 'team', 'rules']).optional(),
  enabled: z.boolean().optional(),
}).strict();
export type ChannelCreateInput = z.infer<typeof CHANNEL_CREATE>;

export const CHANNEL_UPDATE = z.object({
  displayName: z.string().trim().max(64).optional(),
  secret: z.string().max(128).optional()
    .refine(s => s === undefined || s === '' || s.length >= 8, 'secret 非空时至少 8 位'),
  mapping: MAPPING.optional(),
  locatorValue: z.string().trim().max(128).nullable().optional(),
  autoEnqueue: z.boolean().optional(),
  autoEnqueueMode: z.enum(['off', 'team', 'rules']).optional(),
  enabled: z.boolean().optional(),
}).strict(); // name/projectId 出现即 400（不可变字段）
export type ChannelUpdateInput = z.infer<typeof CHANNEL_UPDATE>;

/* ---------------- 行 / DTO ---------------- */

export interface ChannelRow {
  id: number;
  name: string;
  display_name: string;
  project_id: number;
  secret_cipher: CipherEnvelope;
  secret_hint: string;
  mapping: Mapping;
  locator_value: string | null;
  enabled: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface WebhookChannelDto {
  name: string;
  displayName: string;
  projectId: number;
  projectName: string;
  enabled: boolean;
  secretSet: boolean;
  secretHint: string;
  autoEnqueue: boolean;
  /** 自动入队模式：off | team（默认团队）| rules（按产线分流规则，未命中回落默认团队） */
  autoEnqueueMode: AutoEnqueueMode;
  mapping: Mapping;
  locatorValue: string | null;
  path: string;
  createdAt: string;
  updatedAt: string;
}

/** requirement.source 命名（设计 §7.1）：custom- 前缀永不命中 mapExternalStatus 的 jira/tapd 分流 */
export function channelSource(name: string): string {
  return 'custom-' + name;
}

/** autoEnqueue 存储键（设计 §6.3）：custom: 命名空间防与集成实例名/云效组织名碰撞 */
export function autoEnqueueKey(name: string): string {
  return 'custom:' + name;
}

/** 通道的自动入队模式（键 custom:<channel>；与 isAutoEnqueueEnabled 同一存储） */
async function getAutoEnqueueModeOfChannel(name: string): Promise<AutoEnqueueMode> {
  return autoEnqueueModeOf(await readReqWebhookConfig(), autoEnqueueKey(name));
}

const CHANNEL_COLS = 'id, name, display_name, project_id, secret_cipher, secret_hint, mapping, locator_value, enabled, created_at, updated_at';

/** 按名查通道原始行（含信封，仅供验签/编排内部使用，绝不出 DTO） */
export async function findChannel(name: string): Promise<ChannelRow | undefined> {
  return queryOne<ChannelRow>(`SELECT ${CHANNEL_COLS} FROM webhook_channel WHERE name = $1`, [name]);
}

async function toDto(row: ChannelRow, projectName: string, autoEnqueueMode: AutoEnqueueMode): Promise<WebhookChannelDto> {
  return {
    name: row.name,
    displayName: row.display_name,
    projectId: Number(row.project_id),
    projectName,
    enabled: row.enabled,
    secretSet: !!row.secret_cipher,
    secretHint: row.secret_hint,
    autoEnqueue: autoEnqueueMode !== 'off',
    autoEnqueueMode,
    mapping: row.mapping,
    locatorValue: row.locator_value,
    path: '/api/webhooks/custom/' + row.name,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/** 列表（projectId 缺省 = 全部，门禁在路由层）；按 id 升序 */
export async function listChannels(projectId?: number): Promise<WebhookChannelDto[]> {
  const rows = projectId === undefined
    ? await query<ChannelRow>(`SELECT ${CHANNEL_COLS} FROM webhook_channel ORDER BY id`)
    : await query<ChannelRow>(`SELECT ${CHANNEL_COLS} FROM webhook_channel WHERE project_id = $1 ORDER BY id`, [projectId]);
  if (!rows.length) return [];
  const [projects, cfg] = await Promise.all([listProjects(), readReqWebhookConfig()]);
  const nameOf = new Map(projects.map(p => [p.id, p.name]));
  return Promise.all(rows.map(r => toDto(r, nameOf.get(Number(r.project_id)) ?? '', autoEnqueueModeOf(cfg, autoEnqueueKey(r.name)))));
}

/** 详情（不存在返回 undefined，路由层 404） */
export async function getChannelDto(name: string): Promise<WebhookChannelDto | undefined> {
  const row = await findChannel(name);
  if (!row) return undefined;
  const projects = await listProjects();
  const projectName = projects.find(p => p.id === Number(row.project_id))?.name ?? '';
  return toDto(row, projectName, await getAutoEnqueueModeOfChannel(name));
}

/** 创建通道（重名 23505 → 422 用户可见中文）；autoEnqueue 默认关闭（仅 true 时写键） */
export async function createChannel(input: ChannelCreateInput): Promise<WebhookChannelDto> {
  const cipher = sealSecret(input.secret);
  const hint = maskHint(input.secret);
  let row: ChannelRow | undefined;
  try {
    row = await queryOne<ChannelRow>(
      `INSERT INTO webhook_channel (name, display_name, project_id, secret_cipher, secret_hint, mapping, locator_value, enabled)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,$7,$8)
       RETURNING ${CHANNEL_COLS}`,
      [input.name, input.displayName ?? '', input.projectId, JSON.stringify(cipher), hint,
        JSON.stringify(input.mapping), input.locatorValue ?? null, input.enabled ?? true]);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new AdapterError('通道名已存在');
    throw e;
  }
  // 自动入队：模式优先（off/team/rules），缺省回落布尔开关（true = team）；两者皆缺省 = 关闭
  const mode: AutoEnqueueMode = input.autoEnqueueMode ?? (input.autoEnqueue ? 'team' : 'off');
  if (mode !== 'off') await setAutoEnqueueMode(autoEnqueueKey(input.name), mode);
  const projects = await listProjects();
  const projectName = projects.find(p => p.id === input.projectId)?.name ?? '';
  return toDto(row!, projectName, mode);
}

/** 更新通道（name/projectId 不可变由 CHANNEL_UPDATE.strict 保证）；secret 空/缺省 = 保留原信封；
 *  mapping 出现 = 整体替换；UPDATE 显式 updated_at（无 ON UPDATE 触发器约定） */
export async function updateChannel(name: string, input: ChannelUpdateInput): Promise<WebhookChannelDto | undefined> {
  const row = await findChannel(name);
  if (!row) return undefined;
  const sets: string[] = [];
  const params: unknown[] = [];
  const add = (col: string, val: unknown, cast = '') => { params.push(val); sets.push(`${col} = $${params.length}${cast}`); };
  if (input.displayName !== undefined) add('display_name', input.displayName);
  if (input.secret !== undefined && input.secret !== '') {
    add('secret_cipher', JSON.stringify(sealSecret(input.secret)), '::jsonb');
    add('secret_hint', maskHint(input.secret));
  }
  if (input.mapping !== undefined) add('mapping', JSON.stringify(input.mapping), '::jsonb');
  if (input.locatorValue !== undefined) add('locator_value', input.locatorValue); // null = 清除校验
  if (input.enabled !== undefined) add('enabled', input.enabled);
  if (sets.length) {
    params.push(name);
    await exec(`UPDATE webhook_channel SET ${sets.join(', ')}, updated_at = NOW() WHERE name = $${params.length}`, params);
  }
  if (input.autoEnqueueMode !== undefined) await setAutoEnqueueMode(autoEnqueueKey(name), input.autoEnqueueMode);
  else if (input.autoEnqueue !== undefined) await setAutoEnqueue(autoEnqueueKey(name), input.autoEnqueue);
  return getChannelDto(name);
}

/** 删除通道：联动清理 autoEnqueue 键（防同名重建继承旧开关）；不删除已入库需求与投递记录（审计保留） */
export async function deleteChannel(name: string): Promise<boolean> {
  const n = await exec('DELETE FROM webhook_channel WHERE name = $1', [name]);
  if (n > 0) await clearAutoEnqueue(autoEnqueueKey(name));
  return n > 0;
}

/* ---------------- 验签（设计 §4.1.2：通道自有 secret，恒时比较） ---------------- */

function tokenMatches(expected: string, token: string): boolean {
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(token, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 通道 token 验签：行不存在 / 停用 / token 缺失 / 不匹配 → null（路由层统一 401 同一文案，不泄漏存在性）。
 * 解密仅在内存中比对；明文/密文绝不入日志、绝不出 DTO。
 */
export async function verifyChannelToken(name: string, token: string): Promise<ChannelRow | null> {
  if (!token) return null;
  const row = await findChannel(name);
  if (!row || !row.enabled) return null;
  let plain: string;
  try {
    plain = openSecret(row.secret_cipher);
  } catch {
    return null; // 信封损坏（主密钥轮换等）按验签失败处理，不泄漏内部细节
  }
  return tokenMatches(plain, token) ? row : null;
}