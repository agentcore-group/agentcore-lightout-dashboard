import { exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { getRegionWorkitem } from '../adapters/yunxiao';
import { adfText } from '../adapters/jira';
import { getTapdStory } from '../adapters/tapd';
import { requireYunxiao, yunxiaoProviderOf } from './yunxiao-credential-service';
import { listProjects } from './project-service';
import { openStoredSecrets, listIntegrations } from './integration-service';
import { upsertExternalRequirement, type ExternalRequirementItem } from './external-requirement-service';
import { autoEnqueueOnInsert } from './requirement-routing-service';

/**
 * 需求 Webhook 接收与落库编排。
 * 云效 / Jira / TAPD 在各自系统「创建需求」时推送 → 归一化 → 定位项目 → upsert 进 requirement →
 * （按实例开关）自动入队派发 → 全程落投递记录（含发送者地址，回执预留）。
 *
 * 关键设计（参考 yunxiao-bridge-ac / yunxiao-agentcore-bridge-client 经验）：
 * - 只处理「创建」事件，更新/删除/状态变更不重复入队；
 * - 云效 payload 尽量直接解析，关键字段缺失时按 workitemId 回源取权威数据（不盲信 payload）；
 * - TAPD payload 只携带需求 ID，标题/描述/状态/优先级必须回源；
 * - 幂等：(source, external_id) 唯一 upsert + requirement_queue(project_id, requirement_id) 唯一，
 *   配合「仅新建才自动入队」避免重复派发。
 */

type WebhookSource = 'yunxiao' | 'jira' | 'tapd';

interface NormalizedRequirement {
  externalId: string;
  code: string;      // 外部编号（Jira key / 云效 serialNumber / TAPD 19 位 ID）
  title: string;
  description: string;
  priority: string;  // P0 / P1 / P2
  owner: string;
  statusName: string;
  locator: Record<string, string>; // 项目精确匹配（yunxiao=spaceId / jira=projectKey / tapd=workspaceId）
  receiptTo: string | null;        // 回执目标（预留）
  senderMeta: Record<string, unknown>;
  eventType: string;
}

export interface IngestResult {
  handled: boolean;             // 是否为「创建需求」事件
  status: 'ok' | 'skipped' | 'error';
  detail: string;
  requirementId?: number;
  enqueued?: boolean;
  taskId?: string;
}

/* ---------------- 通用工具 ---------------- */

/** 产线统一优先级：P0（最高/紧急）/ P1（高）/ P2（其余，兜底）。
 *  REQ-2026-1750：加 export 供自定义通道归一复用（函数体逐字不变） */
export function normPriority(raw: string): string {
  const s = String(raw ?? '').toLowerCase();
  if (/(p0|最高|紧急|urgent|critical|blocker|highest)/.test(s)) return 'P0';
  if (/(p1|高|high|major)/.test(s)) return 'P1';
  return 'P2';
}

/** 外部需求描述纯文本上限（项目上下文包 P1 设计 §2.5：500→4000，云效/Jira 两处同值；
 *  requirement.description 为 TEXT，无 DDL；既有入库数据不回刷） */
export const EXTERNAL_DESC_MAX_CHARS = 4000;

/** 云效描述（富文本 JSON / HTML 片段）降为纯文本，裁剪到 EXTERNAL_DESC_MAX_CHARS 字符以内。
 *  REQ-2026-1750：加 export 供自定义通道描述归一复用（函数体逐字不变） */
export function extractPlainText(desc: unknown): string {
  const s = typeof desc === 'string' ? desc : (desc ? JSON.stringify(desc) : '');
  return s.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, EXTERNAL_DESC_MAX_CHARS);
}

/** 云效工作项 ID 提取：顶层完整 workitem 优先，否则递归收集 id 型字段（参考 yunxiao-bridge） */
const ID_KEYS = new Set(['workitemid', 'workitem_id', 'work_item_id', 'resourceid', 'objectid', 'object_id', 'targetid', 'identifier', 'id']);
const SKIP_KEYS = new Set(['spaceidentifier', 'organizationidentifier', 'workitemtypeidentifier', 'fieldidentifier', 'categoryidentifier', 'spaceid', 'space_id', 'workspaceid', 'workspace_id']);

function collectIds(node: unknown, out: string[]): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const it of node.slice(0, 20)) collectIds(it, out); return; }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    const kl = k.toLowerCase();
    if (ID_KEYS.has(kl) && !SKIP_KEYS.has(kl) && (typeof v === 'string' || typeof v === 'number')) {
      const s = String(v);
      if (s.length >= 8) out.push(s);
    }
    collectIds(v, out);
  }
}

function extractYunxiaoWorkitemId(body: Record<string, unknown>): string {
  const topId = body.identifier ?? body.id;
  if ((body.subject || body.serialNumber || body.workitemType) && (typeof topId === 'string' || typeof topId === 'number') && String(topId).length >= 8) {
    return String(topId);
  }
  const ids: string[] = [];
  collectIds(body, ids);
  return ids[0] ?? '';
}

/** 云效优先级：从 customFieldValues / priority 字段提取 */
function extractYunxiaoPriority(body: Record<string, unknown>): string {
  const cfv = Array.isArray(body.customFieldValues) ? body.customFieldValues : [];
  for (const cf of cfv) {
    const o = (cf ?? {}) as Record<string, unknown>;
    const name = String(o.fieldIdentifier ?? o.name ?? o.fieldName ?? '');
    const val = String(o.value ?? '');
    if (/(priority|优先级|紧急|重要)/.test(name + ' ' + val)) return normPriority(val);
  }
  return normPriority(String(body.priority ?? body.priorityLabel ?? ''));
}

/* ---------------- 归一化器 ---------------- */

/** Jira：只处理 jira:issue_created；Bug/缺陷不视为需求 */
async function normalizeJira(body: Record<string, unknown>): Promise<NormalizedRequirement | null> {
  const webhookEvent = String(body.webhookEvent ?? '');
  if (!/issue_created/.test(webhookEvent)) return null;
  const issue = (body.issue ?? {}) as Record<string, unknown>;
  const fields = (issue.fields ?? {}) as Record<string, unknown>;
  const key = String(issue.key ?? '');
  if (!key) return null;
  const project = (fields.project ?? {}) as { key?: string };
  const priority = (fields.priority ?? {}) as { name?: string };
  const status = (fields.status ?? {}) as { name?: string };
  const issueType = ((fields.issuetype ?? {}) as { name?: string }).name ?? '';
  if (/bug|defect|缺陷|故障/i.test(issueType)) return null; // Bug 不进入需求队列
  const assignee = (fields.assignee ?? null) as { displayName?: string } | null;
  const user = (body.user ?? null) as { displayName?: string } | null;
  return {
    externalId: key,
    code: key,
    title: String(fields.summary ?? '（无标题）'),
    description: adfText(fields.description).slice(0, EXTERNAL_DESC_MAX_CHARS),
    priority: normPriority(String(priority.name ?? '')),
    owner: assignee?.displayName ?? '',
    statusName: String(status.name ?? ''),
    locator: { projectKey: String(project.key ?? '') },
    receiptTo: null,
    senderMeta: { user: user?.displayName ?? '', project: String(project.key ?? ''), issueType, webhookEvent },
    eventType: webhookEvent,
  };
}

/** 云效：识别「创建」事件；直接解析 + 关键字段缺失时回源 */
async function normalizeYunxiao(body: Record<string, unknown>, instance: string): Promise<NormalizedRequirement | null> {
  const evt = String(body.eventType ?? body.event ?? body.action ?? '');
  const et = evt.toLowerCase();
  const isCreateEvent = et === '' || /creat|新建|创建/.test(et);
  // 有明确事件类型且非创建 → 跳过（状态变更/更新等不重复入队）
  if (et && !isCreateEvent) return null;

  const wid = extractYunxiaoWorkitemId(body);
  let title = String(body.subject ?? '');
  let desc = String(body.description ?? '');
  let serial = String(body.serialNumber ?? '');
  const statusObj = (body.status ?? {}) as Record<string, unknown>;
  let statusName = String(statusObj.displayName ?? statusObj.name ?? '');
  const assignedObj = (body.assignedTo ?? {}) as Record<string, unknown>;
  let owner = String(assignedObj.name ?? '');
  const space = (body.space ?? {}) as Record<string, unknown>;
  const spaceId = String(space.id ?? body.spaceIdentifier ?? body.space_id ?? '');

  // 关键字段缺失且能取到 id → 回源补齐（云效 Webhook 载荷不稳定）
  if (wid && (!title || !serial)) {
    const conn = await requireYunxiao(yunxiaoProviderOf('yunxiao', instance)).catch(() => ({ base: '', pat: '' }));
    if (conn.base && conn.pat) {
      const w = await getRegionWorkitem(conn, wid).catch(() => null);
      if (w) {
        title = w.title || title;
        desc = w.description || desc;
        serial = w.serialNumber || serial;
        statusName = w.statusName || statusName;
        owner = (w.owner === '—' ? '' : w.owner) || owner;
      }
    }
  }

  const externalId = wid || serial || String(body.id ?? '');
  if (!externalId) return null; // 完全无法识别，落 raw payload 供排查

  return {
    externalId,
    code: serial || '',
    title: title || serial || '（无标题）',
    description: extractPlainText(desc),
    priority: extractYunxiaoPriority(body),
    owner: owner === '—' ? '' : owner,
    statusName,
    locator: spaceId ? { spaceId } : {},
    receiptTo: null,
    senderMeta: {
      spaceIdentifier: String(body.spaceIdentifier ?? ''),
      organizationIdentifier: String(body.organizationIdentifier ?? ''),
      eventType: evt,
    },
    eventType: evt || 'workitem_created',
  };
}

/* ---------------- TAPD 归一化 ---------------- */

/** TAPD 需求/缺陷/任务 ID 均为 19 位长整型；提取载荷中的 story id（顶层优先，缺失再递归） */
function extractTapdStoryId(body: Record<string, unknown>): string {
  const add = (v: unknown): string | null => {
    const s = String(v ?? '').trim();
    return s && /^\d{15,}$/.test(s) ? s : null;
  };
  for (const k of ['id', 'story_id', 'entity_id', 'object_id']) {
    const hit = add(body[k]);
    if (hit) return hit;
  }
  // 递归兜底（平台可能包一层 data/story）
  const stack: unknown[] = [body];
  const seen = new Set<unknown>();
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    if (Array.isArray(node)) { for (const it of node.slice(0, 20)) stack.push(it); continue; }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (/^(id|story_id|entity_id|object_id)$/i.test(k)) { const hit = add(v); if (hit) return hit; }
      else stack.push(v);
    }
  }
  return '';
}

/** 读取 TAPD 实例的 config + 已存凭证（回源用）；未接入返回空 */
async function tapdInstanceConfig(instance: string): Promise<{ cfg: Record<string, unknown>; secrets: Record<string, string> }> {
  const dto = (await listIntegrations()).find(d => d.key === 'tapd' && d.name === instance);
  const cfg = (dto?.config ?? {}) as Record<string, unknown>;
  const secrets = dto ? ((await openStoredSecrets(instance)) ?? {}) : {};
  return { cfg, secrets };
}

/**
 * TAPD：只处理 story 的创建事件（story::create）。TAPD 载荷只有 ID/事件元信息，
 * 标题/描述/状态/优先级一律回源 get_story（回源失败视为错误，不静默丢弃）。
 */
async function normalizeTapd(body: Record<string, unknown>, instance: string): Promise<NormalizedRequirement | null> {
  const evt = String(body.event ?? body.eventType ?? '').trim();
  const et = evt.toLowerCase();
  if (!et) throw new AdapterError('TAPD 载荷缺少 event 字段');
  if (et.startsWith('bug::') || et.startsWith('task::') || et.startsWith('launchform::')) return null; // 非需求对象
  if (et.endsWith('::delete')) return null;                                                           // 删除事件
  if (!/(story|requirement|workitem)/.test(et)) return null;                                          // 非需求类事件
  if (!et.includes('::create')) return null;                                                          // 仅创建（更新/其它忽略）

  const storyId = extractTapdStoryId(body);
  if (!storyId) throw new AdapterError('TAPD 载荷无法识别需求 ID');

  const { cfg, secrets } = await tapdInstanceConfig(instance);
  const endpoint = String(cfg.endpoint || 'api.tapd.cn');
  const workspaceId = String(body.workspace_id ?? '').trim() || String(cfg.workspaceId ?? '').trim();
  if (!workspaceId) throw new AdapterError(`TAPD 需求 ${storyId} 缺少项目 ID（载荷与实例配置均未提供）`);
  if (!secrets.apiUser || !secrets.apiPassword) {
    throw new AdapterError(`未配置 TAPD 实例「${instance}」的 API 凭证，无法回源需求详情`);
  }

  const story = await getTapdStory(endpoint, secrets.apiUser, secrets.apiPassword, workspaceId, storyId);
  if (!story) throw new AdapterError(`TAPD 需求 ${storyId} 回源失败或不存在（workspace=${workspaceId}）`);

  return {
    externalId: storyId,
    code: storyId,
    title: story.name || '（无标题）',
    description: story.description,
    priority: normPriority(story.priority),
    owner: story.creator,
    statusName: story.vStatus || story.status,
    locator: { workspaceId },
    receiptTo: null,
    senderMeta: { eventType: et, workspaceId, currentUser: String(body.current_user ?? '') },
    eventType: evt,
  };
}

/* ---------------- 项目定位 ---------------- */

/** 实例 → 项目 req 绑定的 provider（Jira/TAPD=实例名；云效=组织名映射为 provider） */
function providerFor(source: WebhookSource, instance: string): string {
  if (source === 'jira' || source === 'tapd') return instance;
  return yunxiaoProviderOf('yunxiao', instance);
}

/** 依「provider 绑定 + locator」定位归属项目；无法唯一确定返回 null */
async function resolveProjectId(
  source: WebhookSource, instance: string, locator: Record<string, string>,
): Promise<number | null> {
  const provider = providerFor(source, instance);
  const projects = await listProjects();
  const bound = projects.filter(p => p.sources?.req?.provider === provider);
  if (!bound.length) return null;
  const entries = Object.entries(locator).filter(([, v]) => v);
  if (entries.length) {
    const [k, v] = entries[0];
    const matched = bound.filter(p => String(p.sources?.req?.locator?.[k] ?? '') === v);
    if (matched.length === 1) return matched[0].id;
    if (!matched.length && bound.length === 1) return bound[0].id; // locator 失配但实例唯一
    return null; // 歧义或失配
  }
  return bound.length === 1 ? bound[0].id : null;
}

/* ---------------- 投递记录 ---------------- */

/** 落投递记录。REQ-2026-1750：加 export + source 参数类型放宽为 string（自定义通道传 'custom'），
 *  函数体与既有三处调用逐字不变 */
export async function recordDelivery(
  source: string, instance: string, eventType: string,
  externalId: string | null, projectId: number | null, requirementId: number | null,
  senderAddr: string, senderMeta: Record<string, unknown>, rawPayload: unknown,
  handleStatus: 'ok' | 'skipped' | 'error', error: string | null,
): Promise<void> {
  await exec(
    'INSERT INTO webhook_delivery (source, instance, event_type, external_id, project_id, requirement_id, ' +
    'sender_addr, sender_meta, raw_payload, handle_status, error) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10,$11)',
    [source, String(instance || source).slice(0, 32), String(eventType || '').slice(0, 64),
      externalId ? String(externalId).slice(0, 128) : null, projectId, requirementId,
      String(senderAddr || '').slice(0, 64) || null,
      JSON.stringify(senderMeta ?? {}), JSON.stringify(rawPayload ?? {}),
      handleStatus, error ? String(error).slice(0, 1000) : null]);
}

/* ---------------- 编排入口 ---------------- */

export async function ingestRequirementWebhook(
  source: WebhookSource, instance: string, body: Record<string, unknown>, senderAddr: string,
): Promise<IngestResult> {
  let normalized: NormalizedRequirement | null = null;
  try {
    normalized = source === 'jira' ? await normalizeJira(body)
      : source === 'tapd' ? await normalizeTapd(body, instance)
      : await normalizeYunxiao(body, instance);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await recordDelivery(source, instance, 'unknown', null, null, null, senderAddr, {}, body, 'error', msg).catch(() => undefined);
    return { handled: false, status: 'error', detail: msg };
  }

  if (!normalized) {
    const evt = String(body.webhookEvent ?? body.eventType ?? body.event ?? '');
    await recordDelivery(source, instance, evt, null, null, null, senderAddr, {}, body, 'skipped', '非「创建需求」事件，忽略').catch(() => undefined);
    return { handled: false, status: 'skipped', detail: '非「创建需求」事件，忽略' };
  }

  const projectId = await resolveProjectId(source, instance, normalized.locator);
  if (projectId == null) {
    await recordDelivery(source, instance, normalized.eventType, normalized.externalId, null, null,
      senderAddr, normalized.senderMeta, body, 'skipped', '无法定位所属项目（实例未绑定项目或绑定不唯一）').catch(() => undefined);
    return { handled: false, status: 'skipped', detail: '无法定位所属项目（实例未绑定项目或绑定不唯一）' };
  }

  const item: ExternalRequirementItem = {
    externalId: normalized.externalId, code: normalized.code, title: normalized.title,
    description: normalized.description, statusName: normalized.statusName,
    owner: normalized.owner, priority: normalized.priority,
  };
  // source 存实例名（provider）：Jira/TAPD=集成实例名，云效=yunxiaoProviderOf(组织)
  // （(source, external_id) 唯一 + mapExternalStatus 依赖 source.startsWith('jira') 判定系统类型）
  const requirementSource = providerFor(source, instance);
  // spaceId 随入参透传：本平台转发到已绑定云效项目的工作项会被推回，入库前据此识别回声
  const upserted = await upsertExternalRequirement(projectId, requirementSource, item, {
    spaceId: normalized.locator.spaceId,
    // REQ-2026-1764（设计 D4.11）：外部入库来源身份（synced 事件 operator + requirement.create 审计行）
    actor: { kind: 'webhook', source },
  });

  if (upserted.status === 'upserted' && upserted.echo) {
    // 回声不是新需求：不重复入库、不自动派发，只落「已跳过」投递记录备查
    const reason = `本平台转发产生的工作项，已关联本地需求 ${upserted.code}，不重复入库`;
    await recordDelivery(source, instance, normalized.eventType, normalized.externalId, projectId, upserted.id,
      senderAddr, normalized.senderMeta, body, 'skipped', reason).catch(() => undefined);
    return { handled: true, status: 'ok', detail: reason, requirementId: upserted.id, enqueued: false };
  }

  if (upserted.status !== 'upserted') {
    // excluded：该外部需求已在本项目删除并进入排除清单（HD-BUG-010），重复推送不复活；
    // skipped：归一化结果缺外部 ID。两种情况均不落库、不入队，落「已跳过」投递记录备查
    const reason = upserted.status === 'excluded'
      ? '该需求已在本项目删除，按排除清单跳过入库'
      : '归一化结果缺少外部需求 ID';
    await recordDelivery(source, instance, normalized.eventType, normalized.externalId, projectId, null,
      senderAddr, normalized.senderMeta, body, 'skipped', reason).catch(() => undefined);
    return { handled: false, status: 'skipped', detail: reason };
  }

  // 自动派发：仅「新建」触发；已存在/已在队列不重复（幂等）。
  // 实例自动入队三态（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：关闭 / 派发到默认团队 /
  // 按产线分流规则入队（未命中回落默认团队）——统一经 autoEnqueueOnInsert，入队失败不阻断（需求已落库）
  let enqueued = false;
  let taskId: string | undefined;
  if (upserted.inserted) {
    const r = await autoEnqueueOnInsert({ settingKey: instance, requirementId: upserted.id, projectId, actor: { kind: 'webhook', source } });
    enqueued = r.enqueued;
    taskId = r.taskId;
  }

  await recordDelivery(source, instance, normalized.eventType, normalized.externalId, projectId,
    upserted.id, senderAddr, normalized.senderMeta, body, 'ok', null).catch(() => undefined);

  return {
    handled: true, status: 'ok',
    detail: upserted.inserted ? '需求已创建并保存' : '需求已更新',
    requirementId: upserted.id, enqueued, taskId,
  };
}