import { queryOne } from '../db/pool';
import { getProject } from './project-service';
import { upsertExternalRequirement, type ExternalRequirementItem } from './external-requirement-service';
import { isAutoEnqueueEnabled } from './webhook-service';
import { autoEnqueueOnInsert } from './requirement-routing-service';
import { recordDelivery, normPriority, extractPlainText, type IngestResult } from './requirement-webhook-service';
import {
  channelSource, autoEnqueueKey,
  type ChannelRow, type Mapping, type FieldRule, type EventRule, type PipelineStatus,
} from './webhook-channel-service';

/**
 * REQ-2026-1750：自定义协议 Webhook 映射引擎与接收编排。
 * 设计契约：docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §5/§7。
 * - 映射规则是 zod 校验后的纯数据：JSONPath-lite 提取（无 eval/无脚本/无通配/无过滤/无递归）；
 * - 仅处理创建类事件；归一化结果统一走 upsertExternalRequirement（幂等/回声/排除清单语义不变）；
 * - autoEnqueue 复用既有按实例开关（键 custom:<channel>）+ enqueueRequirement 既有链路；通道自动入队支持三态
 *   （关闭 / 默认团队 / 按产线分流规则），入库点统一经 requirement-routing-service.autoEnqueueOnInsert；
 * - 每次推送落 webhook_delivery（source='custom'、instance=通道名），含非创建事件。
 */

/* ---------------- JSONPath-lite 提取器（纯函数） ---------------- */

type PathSegment = { kind: 'key'; key: string } | { kind: 'index'; index: number };

const PATH_TOKEN = /\.([A-Za-z0-9_-]+)|\[(\d+)\]|\["([^"\]]+)"\]/y;

/** 路径解析（与 PATH_RULE zod 正则同语法；防御性二次校验，非法返回 null） */
export function parsePath(path: string): PathSegment[] | null {
  if (!path.startsWith('$')) return null;
  const segs: PathSegment[] = [];
  let i = 1;
  while (i < path.length) {
    PATH_TOKEN.lastIndex = i;
    const m = PATH_TOKEN.exec(path);
    if (!m || m.index !== i) return null;
    if (m[1] !== undefined) segs.push({ kind: 'key', key: m[1] });
    else if (m[2] !== undefined) segs.push({ kind: 'index', index: Number(m[2]) });
    else segs.push({ kind: 'key', key: m[3] });
    i = PATH_TOKEN.lastIndex;
    if (segs.length > 64) return null; // 深度上限（PATH_RULE max 256 字符天然约束之外的兜底）
  }
  return segs;
}

/** 单路径提取：own-property 行走（原型链不穿越）；中途非对象/越界/缺失 → undefined */
export function extractPath(body: unknown, path: string): unknown {
  const segs = parsePath(path);
  if (!segs) return undefined;
  let cur: unknown = body;
  for (const s of segs) {
    if (cur === null || cur === undefined) return undefined;
    if (s.kind === 'index') {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[s.index];
    } else {
      if (typeof cur !== 'object' || Array.isArray(cur)) return undefined;
      const o = cur as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(o, s.key)) return undefined;
      cur = o[s.key];
    }
  }
  return cur;
}

/** 字段规则求值：paths 依序取第一个非空值（undefined/null/'' 视为空）；全空取 default；仍空 → undefined */
export function extractField(body: unknown, rule: FieldRule): unknown {
  for (const p of rule.paths) {
    const v = extractPath(body, p);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return rule.default;
}

/** 提取值 → 字符串（对象/数组 JSON.stringify；null/undefined → ''） */
function asText(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/* ---------------- 事件识别（仅创建类） ---------------- */

export interface EventDecision {
  classification: 'create' | 'non-create' | 'missing-event';
  eventType: string; // 提取到的原始事件值（trim，未 lowercase；缺失为 ''）
}

export function classifyEvent(rule: EventRule, body: unknown): EventDecision {
  const raw = extractField(body, { paths: rule.paths });
  const eventType = asText(raw).trim();
  const et = eventType.toLowerCase();
  if (!et) return { classification: rule.allowMissing ? 'create' : 'missing-event', eventType };
  const eq = (rule.equals ?? []).some(v => v.trim().toLowerCase() === et);
  const ct = (rule.contains ?? []).some(v => et.includes(v.trim().toLowerCase()));
  return { classification: eq || ct ? 'create' : 'non-create', eventType };
}

/* ---------------- 字段归一 ---------------- */

export interface CustomFields {
  externalId: string;
  code: string;
  title: string;
  description: string;
  priority: string;
  owner: string;
  statusName: string;
  locator: string;
}

/** statusMap 规范化显示名（设计 §5.3）：经 mapExternalStatus（custom-* 落 mapYunxiaoStatus）往返确定等于配置枚举 */
const CANONICAL_STATUS_NAME: Record<PipelineStatus, string> = {
  review: '待评审',
  dev: '开发中',
  test: '待测试',
  deploy: '待发布',
  done: '已完成',
  cancelled: '已取消',
};

/** map 键匹配：trim 后精确匹配（区分大小写，设计 §5.3；与 event 的忽略大小写刻意不同） */
function mapLookup<V>(map: Record<string, V> | undefined, raw: string): V | undefined {
  if (!map) return undefined;
  const key = raw.trim();
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
}

/** 字段提取 + 归一（纯函数）：列宽裁剪与既有需求 Webhook 同口径 */
export function extractCustomFields(mapping: Mapping, body: unknown): CustomFields {
  const f = mapping.fields;
  const externalId = asText(extractField(body, f.externalId)).trim().slice(0, 128);
  const codeRaw = f.code ? asText(extractField(body, f.code)).trim() : '';
  const titleRaw = f.title ? asText(extractField(body, f.title)).trim() : '';
  const descRaw = f.description ? extractField(body, f.description) : undefined;
  const priorityRaw = f.priority ? asText(extractField(body, f.priority)) : '';
  const ownerRaw = f.owner ? asText(extractField(body, f.owner)).trim() : '';
  const statusRaw = f.status ? asText(extractField(body, f.status)).trim() : '';
  const locatorRaw = f.locator ? asText(extractField(body, f.locator)).trim() : '';

  const mappedPriority = mapLookup(mapping.priorityMap, priorityRaw);
  const mappedStatus = mapLookup(mapping.statusMap, statusRaw);
  return {
    externalId,
    code: (codeRaw || externalId).slice(0, 128), // uniqueCode 内部再裁 32 并保证全局唯一
    title: titleRaw.slice(0, 200) || '（无标题）',
    description: extractPlainText(descRaw),
    priority: mappedPriority ?? normPriority(priorityRaw),
    owner: ownerRaw.slice(0, 64),
    statusName: mappedStatus ? CANONICAL_STATUS_NAME[mappedStatus] : statusRaw,
    locator: locatorRaw.slice(0, 128),
  };
}

/* ---------------- 接收编排（与既有 ingestRequirementWebhook 同构） ---------------- */

/** 投递元信息（sender_meta） */
function metaOf(name: string, eventType: string, locator?: string): Record<string, unknown> {
  return { channel: name, eventType, ...(locator !== undefined ? { locator } : {}) };
}

export async function ingestCustomWebhook(
  channel: ChannelRow, body: Record<string, unknown>, senderAddr: string,
): Promise<IngestResult> {
  const name = channel.name;
  const source = channelSource(name);
  const mapping = channel.mapping;

  let decision: EventDecision;
  let fields: CustomFields;
  try {
    decision = classifyEvent(mapping.event, body);
    if (decision.classification !== 'create') {
      const reason = decision.classification === 'missing-event'
        ? '载荷缺少事件类型（event.paths 未提取到值）'
        : '非「创建需求」事件，忽略';
      await recordDelivery('custom', name, decision.eventType, null, channel.project_id, null,
        senderAddr, metaOf(name, decision.eventType), body, 'skipped', reason).catch(() => undefined);
      return { handled: false, status: 'skipped', detail: reason };
    }
    fields = extractCustomFields(mapping, body);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await recordDelivery('custom', name, 'unknown', null, channel.project_id, null,
      senderAddr, metaOf(name, ''), body, 'error', msg).catch(() => undefined);
    return { handled: false, status: 'error', detail: msg };
  }

  if (!fields.externalId) {
    const reason = '映射规则未能提取外部需求 ID（fields.externalId）';
    await recordDelivery('custom', name, decision.eventType, null, channel.project_id, null,
      senderAddr, metaOf(name, decision.eventType), body, 'error', reason).catch(() => undefined);
    return { handled: false, status: 'error', detail: reason };
  }

  // 定位项目：通道绑定 projectId 直达（外键级联保证存在；运行期再查一次兜底）
  const project = await getProject(channel.project_id).catch(() => null);
  if (!project) {
    const reason = '无法定位所属项目（通道绑定项目不存在）';
    await recordDelivery('custom', name, decision.eventType, fields.externalId, channel.project_id, null,
      senderAddr, metaOf(name, decision.eventType, fields.locator), body, 'skipped', reason).catch(() => undefined);
    return { handled: false, status: 'skipped', detail: reason };
  }

  // 可选 locator 校验：配置了提取规则且通道设了期望值时，提取值必须相等
  if (mapping.fields.locator && channel.locator_value && fields.locator !== channel.locator_value) {
    const reason = 'locator 与通道期望值不匹配';
    await recordDelivery('custom', name, decision.eventType, fields.externalId, channel.project_id, null,
      senderAddr, metaOf(name, decision.eventType, fields.locator), body, 'skipped', reason).catch(() => undefined);
    return { handled: false, status: 'skipped', detail: reason };
  }

  const item: ExternalRequirementItem = {
    externalId: fields.externalId, code: fields.code, title: fields.title,
    description: fields.description, statusName: fields.statusName,
    owner: fields.owner, priority: fields.priority,
  };
  // ctx 不传 spaceId：custom 源无云效回声（linkForwardedExternal 对非 yunxiao 源返回 null）
  // REQ-2026-1764（设计 D4.11）：外部入库来源身份（synced 事件 operator + requirement.create 审计行）
  const upserted = await upsertExternalRequirement(channel.project_id, source, item, { actor: { kind: 'webhook', source } });

  if (upserted.status === 'upserted' && upserted.echo) {
    // 回声分支对 custom 源不可达（保留仅为与既有编排同构）
    const reason = `本平台转发产生的工作项，已关联本地需求 ${upserted.code}，不重复入库`;
    await recordDelivery('custom', name, decision.eventType, fields.externalId, channel.project_id, upserted.id,
      senderAddr, metaOf(name, decision.eventType, fields.locator), body, 'skipped', reason).catch(() => undefined);
    return { handled: true, status: 'ok', detail: reason, requirementId: upserted.id, enqueued: false };
  }

  if (upserted.status !== 'upserted') {
    const reason = upserted.status === 'excluded'
      ? '该需求已在本项目删除，按排除清单跳过入库'
      : '归一化结果缺少外部需求 ID';
    await recordDelivery('custom', name, decision.eventType, fields.externalId, channel.project_id, null,
      senderAddr, metaOf(name, decision.eventType, fields.locator), body, 'skipped', reason).catch(() => undefined);
    return { handled: false, status: 'skipped', detail: reason };
  }

  // 自动派发：仅「新建 + 通道开关开启」；重复推送不重复入队（幂等）。
  // 通道自动入队三态（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：关闭 / 派发到默认团队 /
  // 按产线分流规则入队（未命中回落默认团队）——统一经 autoEnqueueOnInsert，入队失败不阻断（需求已落库）
  let enqueued = false;
  let taskId: string | undefined;
  if (upserted.inserted) {
    const r = await autoEnqueueOnInsert({ settingKey: autoEnqueueKey(name), requirementId: upserted.id, projectId: channel.project_id, actor: { kind: 'webhook', source } });
    enqueued = r.enqueued;
    taskId = r.taskId;
  }

  await recordDelivery('custom', name, decision.eventType, fields.externalId, channel.project_id,
    upserted.id, senderAddr, metaOf(name, decision.eventType, fields.locator), body, 'ok', null).catch(() => undefined);

  return {
    handled: true, status: 'ok',
    detail: upserted.inserted ? '需求已创建并保存' : '需求已更新',
    requirementId: upserted.id, enqueued, taskId,
  };
}

/* ---------------- 映射预览（dry-run，零写入；设计 §4.3） ---------------- */

export interface PreviewResult {
  dryRun: true;
  classification: 'create' | 'non-create' | 'missing-event' | 'invalid';
  eventType: string;
  fields: CustomFields | null;
  projectId: number;
  projectName: string;
  existingRequirementId: number | null;
  wouldInsert: boolean;
  wouldEnqueue: boolean;
  skipReason: string | null;
}

/** 与真实接收同一纯函数链路；仅 SELECT（存在性判断），不落投递记录、不 upsert、不入队、不改配置 */
export async function previewCustomMapping(
  channel: ChannelRow, payload: Record<string, unknown>, mappingOverride?: Mapping,
): Promise<PreviewResult> {
  const mapping = mappingOverride ?? channel.mapping;
  const base = {
    dryRun: true as const, projectId: Number(channel.project_id), projectName: '',
    existingRequirementId: null, wouldInsert: false, wouldEnqueue: false,
  };
  const decision = classifyEvent(mapping.event, payload);
  if (decision.classification !== 'create') {
    return {
      ...base, classification: decision.classification, eventType: decision.eventType, fields: null,
      skipReason: decision.classification === 'missing-event'
        ? '载荷缺少事件类型（event.paths 未提取到值）'
        : '非「创建需求」事件，忽略',
    };
  }
  const fields = extractCustomFields(mapping, payload);
  if (!fields.externalId) {
    return {
      ...base, classification: 'invalid', eventType: decision.eventType, fields,
      skipReason: '映射规则未能提取外部需求 ID（fields.externalId）',
    };
  }
  const project = await getProject(channel.project_id).catch(() => null);
  if (!project) {
    return {
      ...base, classification: 'create', eventType: decision.eventType, fields,
      skipReason: '无法定位所属项目（通道绑定项目不存在）',
    };
  }
  if (mapping.fields.locator && channel.locator_value && fields.locator !== channel.locator_value) {
    return {
      ...base, classification: 'create', eventType: decision.eventType, fields, projectName: project.name,
      skipReason: 'locator 与通道期望值不匹配',
    };
  }
  const existing = await queryOne<{ id: number }>(
    'SELECT id FROM requirement WHERE source = $1 AND external_id = $2',
    [channelSource(channel.name), fields.externalId]);
  const wouldInsert = !existing;
  return {
    ...base, classification: 'create', eventType: decision.eventType, fields, projectName: project.name,
    existingRequirementId: existing ? Number(existing.id) : null,
    wouldInsert,
    wouldEnqueue: wouldInsert && await isAutoEnqueueEnabled(autoEnqueueKey(channel.name)),
    skipReason: null,
  };
}