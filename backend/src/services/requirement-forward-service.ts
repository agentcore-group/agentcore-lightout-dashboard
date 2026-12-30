import { exec, query, queryOne } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import {
  createRegionWorkitem, discoverIdentity, getRegionWorkitem, getRegionWorkitemTypeFields,
  listRegionProjects, listRegionWorkitemTypes, yunxiaoUpstreamStatus,
  type YunxiaoConn, type YunxiaoRegionWorkitemCreateInput, type YunxiaoRegionWorkitemType,
} from '../adapters/yunxiao';
import { listYunxiaoInstances, requireYunxiao, YUNXIAO_DEFAULT, yunxiaoOrgOf, yunxiaoProviderOf } from './yunxiao-credential-service';
import { sanitizeRichHtml } from './rich-html';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';

/**
 * 需求转发服务：把本地需求转发到外部需求平台的目标地址（在该平台生成一条需求）。
 *
 * 目标地址 = 平台类型（type）+ 平台实例（instance）+ 目标项目（targetId）。
 * 每个平台实现 ForwardTargetKind 并注册到 FORWARD_TARGET_KINDS —— 新增转发平台（如 Jira）
 * 只需增加一个处理器，路由 / 表结构 / 前端目标选择器均无需改动。
 * 当前已注册：云效 Projex（在指定云效项目的需求列表中创建工作项）。
 *
 * 转发结果落 requirement_forward：同一需求对同一目标地址只保留一条记录（失败重试复用该行）；
 * 转发失败只记录原因、不影响本地需求本身，可在详情页重试。
 */

/** 转发目标地址引用（与平台类型无关的通用形态，也是路由入参与前端提交的形态） */
export interface ForwardTargetRef {
  type: string;         // 平台类型：yunxiao …
  instance: string;     // 平台实例名（云效 = 云效实例名，默认实例为 'default'）
  targetId: string;     // 目标地址键（云效 = 项目 spaceId）
  targetName?: string;  // 目标显示名（仅用于展示，转发成功后以平台返回为准）
}

export interface ForwardDto {
  id: number;
  requirementId: number;
  type: string;
  typeLabel: string;
  instance: string;
  targetId: string;
  targetName: string;
  /** 目标平台生成的工作项 ID / 编号（转发成功后有值） */
  externalId: string | null;
  externalCode: string | null;
  status: 'pending' | 'success' | 'failed';
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

/** 转发所依赖的需求字段 */
interface ForwardSource {
  id: number;
  code: string;
  title: string;
  description: string;
  acceptance: string;
  priority: string;
}

interface ForwardRow {
  id: number;
  requirement_id: number;
  target_type: string;
  instance: string;
  target_id: string;
  target_name: string;
  external_id: string | null;
  external_code: string | null;
  status: 'pending' | 'success' | 'failed';
  error: string | null;
  created_at: string | Date;
  updated_at: string | Date;
}

/** 目标平台处理器 */
interface ForwardTargetKind {
  type: string;
  label: string;
  /** 已配置凭证、可用的实例（未配置的不出现在可选范围） */
  listInstances(): Promise<Array<{ name: string; label: string }>>;
  /** 某实例下可选的目标地址 */
  listTargets(instance: string): Promise<Array<{ id: string; name: string }>>;
  /** 在目标地址创建外部需求，返回其标识 */
  create(req: ForwardSource, target: { instance: string; targetId: string; targetName: string }): Promise<{
    externalId: string;
    externalCode?: string | null;
    targetName?: string | null;
  }>;
}

/* ---------------- 云效 Projex：在指定云效项目中创建「需求」工作项 ---------------- */

/** 内联图片上限：单张 1MB（云效建议描述内图片小于 1M），全部图片合计 3MB */
const MAX_INLINE_IMAGE_CHARS = 1_000_000;
const MAX_INLINE_IMAGES_CHARS = 3_000_000;
/** 转发进行中的记录超过该时长仍为 pending 视为被中断（服务重启等），允许重试 */
const PENDING_STALE_MS = 5 * 60_000;
/** 这些状态码表示目标平台明确拒绝了请求（未创建任何数据），可去掉非必填内容后重试一次 */
const REJECTED_STATUS = [400, 413, 422];

/** 产线优先级 → 云效优先级可选值：中文名（displayValue / value）按关键词匹配，
 *  英文名（valueEn）须整词相等（避免 Highest 命中 P1 的 high）；匹配不到则不设置，云效按默认值处理 */
const PRIORITY_MATCHERS: Record<string, { zh: RegExp; en: RegExp }> = {
  P0: { zh: /最高|紧急/, en: /^(highest|urgent|critical|blocker|p0)$/i },
  P1: { zh: /(?<!最)高|重要/, en: /^(high|major|important|serious|p1)$/i },
  P2: { zh: /中(?!低)|一般|普通/, en: /^(medium|normal|middle|p2)$/i },
};

type PriorityOption = { id?: string; identifier?: string; value?: string; displayValue?: string; valueEn?: string };

/** 在可选值中找出与产线优先级对应的一项，返回写入创建接口的值（可选值标识） */
function pickPriorityOption(options: PriorityOption[], priority: string): string | undefined {
  const matcher = PRIORITY_MATCHERS[priority];
  if (!matcher) return undefined;
  const label = (o: PriorityOption, keys: Array<keyof PriorityOption>) =>
    keys.map(k => String(o[k] ?? '').trim()).filter(Boolean);
  const hit = options.find(o =>
    label(o, ['displayValue', 'value']).some(s => matcher.zh.test(s))
    || label(o, ['valueEn', 'displayValue', 'value']).some(s => matcher.en.test(s)));
  return hit ? (hit.id || hit.identifier || hit.value) : undefined;
}

/** 工作项类型（创建接口必填）：项目内「需求」的默认类型，否则首个启用类型 */
function pickWorkitemType(types: YunxiaoRegionWorkitemType[]): YunxiaoRegionWorkitemType | undefined {
  const usable = types.filter(t => t.enable);
  return usable.find(t => t.defaultType) || usable[0];
}

/** 读取目标项目「优先级」字段并映射产线优先级；无对应可选值返回 undefined（不设置该字段） */
async function resolvePriorityField(
  conn: YunxiaoConn, spaceId: string, workitemTypeId: string, priority: string,
): Promise<{ fieldId: string; value: string } | undefined> {
  const fields = await getRegionWorkitemTypeFields(conn, spaceId, workitemTypeId);
  const field = fields.find(f => f.id === 'priority') || fields.find(f => /优先级|priority/i.test(f.name));
  const value = field ? pickPriorityOption(field.options || [], priority) : undefined;
  return field && value ? { fieldId: field.id, value } : undefined;
}

function escapeText(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 转发描述：按本地表单字段分节（小标题与本地字段名一致），末尾附来源信息；
 *  keepImages=false 时内联图片替换为占位文字（用于被平台拒绝后的降级重试）。
 *  字段内容为纯文本（没有任何标签）时按行转 <br>，保留本地展示的换行 */
function buildDescriptionHtml(req: ForwardSource, keepImages: boolean): string {
  const opts = keepImages ? { maxImageChars: MAX_INLINE_IMAGE_CHARS, maxTotalImageChars: MAX_INLINE_IMAGES_CHARS } : {};
  const content = (html: string) => {
    const s = String(html ?? '');
    if (s && !/<[a-zA-Z/!?]/.test(s)) return escapeText(s).replace(/\r\n?/g, '\n').replace(/\n/g, '<br>');
    return sanitizeRichHtml(s, opts);
  };
  const section = (title: string, html: string, empty: string) =>
    `<h3>${title}</h3>` + (content(html) || `<p>${empty}</p>`);
  return [
    section('需求描述', req.description, '（暂无描述）'),
    section('开发环境描述与验收标准', req.acceptance, '（未填写）'),
    `<hr/><p>${escapeText(`来源：黑灯产线需求 ${req.code} · 优先级 ${req.priority}`)}</p>`,
  ].join('');
}

async function createYunxiaoWorkitem(req: ForwardSource, target: { instance: string; targetId: string; targetName: string }) {
  const conn = await requireYunxiao(yunxiaoProviderOf('yunxiao', target.instance));
  const spaceId = target.targetId;

  // 指派人（接口必填）：云效凭证（PAT）所属账号
  const { user } = await discoverIdentity(conn);
  if (!user.id) throw new AdapterError('无法识别云效凭证所属用户，创建工作项缺少指派人');
  // 工作项类型（接口必填）
  const type = pickWorkitemType(await listRegionWorkitemTypes(conn, spaceId));
  if (!type) throw new AdapterError(`云效项目「${target.targetName || spaceId}」下没有可用的「需求」工作项类型，无法转发`);

  const essential = {
    spaceId, subject: req.title, workitemTypeId: type.id, assignedTo: user.id,
    formatType: 'RICHTEXT' as const,
  };
  const richDescription = buildDescriptionHtml(req, true);
  const leanDescription = buildDescriptionHtml(req, false);
  // 优先级：按目标项目的可选值尽力映射（非必填项，读取失败不阻断转发）
  const priority = await resolvePriorityField(conn, spaceId, type.id, req.priority).catch(() => undefined);
  const rich: YunxiaoRegionWorkitemCreateInput = {
    ...essential, description: richDescription,
    ...(priority ? { customFieldValues: { [priority.fieldId]: priority.value } } : {}),
  };

  let id: string;
  try {
    ({ id } = await createRegionWorkitem(conn, rich));
  } catch (e) {
    const status = yunxiaoUpstreamStatus(e);
    if (status == null || !REJECTED_STATUS.includes(status)) {
      // 超时 / 网络错误 / 其它拒绝：结果未知（可能已创建），不重试，避免在目标项目重复创建
      if (status == null) {
        throw new AdapterError(`${e instanceof Error ? e.message : String(e)}（创建结果未知：请先到云效项目确认是否已创建，再决定是否重试）`);
      }
      throw e;
    }
    // 平台明确拒绝且未创建任何数据：若请求带有非必填内容（优先级 / 内联图片），去掉后重试一次
    if (richDescription === leanDescription && !priority) throw e;
    ({ id } = await createRegionWorkitem(conn, { ...essential, description: leanDescription }));
  }

  // 回源补充工作项编号与项目名（仅用于展示，失败不影响转发结果）
  const item = await getRegionWorkitem(conn, id).catch(() => null);
  return {
    externalId: id,
    externalCode: item?.serialNumber || null,
    targetName: item?.project || target.targetName,
  };
}

const yunxiaoKind: ForwardTargetKind = {
  type: 'yunxiao',
  label: '云效 Projex',
  async listInstances() {
    return (await listYunxiaoInstances())
      .filter(i => i.configured)
      .map(i => ({ name: i.name, label: i.name === YUNXIAO_DEFAULT ? '云效 Projex（默认实例）' : '云效 Projex · ' + i.name }));
  },
  async listTargets(instance) {
    const conn = await requireYunxiao(yunxiaoProviderOf('yunxiao', instance));
    return (await listRegionProjects(conn)).filter(p => p.id).map(p => ({ id: p.id, name: p.name || p.id }));
  },
  create: createYunxiaoWorkitem,
};

/** 已注册的转发目标平台（类型 → 处理器） */
const FORWARD_TARGET_KINDS: Record<string, ForwardTargetKind> = { [yunxiaoKind.type]: yunxiaoKind };

function kindOf(type: string): ForwardTargetKind {
  const kind = FORWARD_TARGET_KINDS[type];
  if (!kind) throw new AdapterError(`不支持的转发目标平台：${type}`);
  return kind;
}

/** 校验并归一化转发目标（平台类型必须在注册表内） */
export function validateForwardTarget(ref: ForwardTargetRef): Required<ForwardTargetRef> {
  const kind = kindOf(ref.type);
  return {
    type: kind.type,
    instance: String(ref.instance || '').trim(),
    targetId: String(ref.targetId || '').trim(),
    targetName: String(ref.targetName || '').trim(),
  };
}

/** 全部可用的转发目标平台及其已配置实例（供前端「转发到」下拉） */
export async function listForwardKinds(): Promise<Array<{
  type: string; label: string; instances: Array<{ name: string; label: string }>;
}>> {
  const out: Array<{ type: string; label: string; instances: Array<{ name: string; label: string }> }> = [];
  for (const kind of Object.values(FORWARD_TARGET_KINDS)) {
    out.push({ type: kind.type, label: kind.label, instances: await kind.listInstances() });
  }
  return out;
}

/** 某平台某实例下可选的目标地址（云效 = 项目列表，实时拉取） */
export async function listForwardTargets(type: string, instance: string): Promise<Array<{ id: string; name: string }>> {
  const kind = kindOf(type);
  const inst = String(instance || '').trim();
  if (!inst) throw new AdapterError(`请选择${kind.label}实例`);
  return kind.listTargets(inst);
}

function toDto(r: ForwardRow): ForwardDto {
  return {
    id: Number(r.id),
    requirementId: Number(r.requirement_id),
    type: r.target_type,
    typeLabel: FORWARD_TARGET_KINDS[r.target_type]?.label || r.target_type,
    instance: r.instance,
    targetId: r.target_id,
    targetName: r.target_name,
    externalId: r.external_id,
    externalCode: r.external_code,
    status: r.status,
    error: r.error,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function addEvent(
  requirementId: number, eventType: string, message: string, payload: Record<string, unknown>,
): Promise<void> {
  await exec(
    'INSERT INTO requirement_event (requirement_id, event_type, status, message, payload) VALUES ($1,$2,NULL,$3,$4::jsonb)',
    [requirementId, eventType, message, JSON.stringify(payload)]);
}

/** 某需求的全部转发记录 */
export async function listRequirementForwards(requirementId: number): Promise<ForwardDto[]> {
  const rows = await query<ForwardRow>(
    'SELECT * FROM requirement_forward WHERE requirement_id = $1 ORDER BY id', [requirementId]);
  return rows.map(toDto);
}

/**
 * 把需求转发到目标地址（结果写入 requirement_forward 与需求时间线）。
 * 平台调用失败不抛错：记录为 failed 并返回（本地需求不受影响，可在详情页重试）。
 * 仅「无法发起转发」的前置问题抛 AdapterError：平台不支持、需求不存在、该目标已转发成功或正在转发中。
 */
export async function forwardRequirement(requirementId: number, ref: ForwardTargetRef): Promise<ForwardDto> {
  const kind = kindOf(ref.type);
  const target = { instance: ref.instance, targetId: ref.targetId, targetName: ref.targetName || '' };
  const req = await queryOne<ForwardSource>(
    'SELECT id, code, title, description, acceptance, priority FROM requirement WHERE id = $1', [requirementId]);
  if (!req) throw new AdapterError(`需求 ${requirementId} 不存在`);

  // 同一目标地址只保留一条转发记录：已转发成功 → 拒绝重复转发；失败 / 被中断 → 复用该行重试
  const existing = await queryOne<ForwardRow>(
    'SELECT * FROM requirement_forward WHERE requirement_id = $1 AND target_type = $2 AND instance = $3 AND target_id = $4',
    [requirementId, kind.type, target.instance, target.targetId]);
  if (existing?.status === 'success') {
    const code = existing.external_code || existing.external_id;
    throw new AdapterError(`该需求已转发到${kind.label}「${existing.target_name || existing.target_id}」${code ? '（' + code + '）' : ''}，无需重复转发`);
  }
  const inFlight = existing?.status === 'pending'
    && Date.now() - new Date(existing.updated_at).getTime() < PENDING_STALE_MS;
  if (inFlight) throw new AdapterError(`该需求正在转发到${kind.label}「${existing.target_name || existing.target_id}」，请稍后刷新查看结果`);

  let rowId: number;
  // REQ-2026-1735（R2）：claim 即写归属 + 心跳（设计 §4.3；重新转发复用行同样重置归属）；off 回退档逐字现状 SQL
  const podAware = config.recoveryPodAware;
  if (existing) {
    rowId = existing.id;
    await exec(
      "UPDATE requirement_forward SET target_name = $1, external_id = NULL, external_code = NULL, status = 'pending', error = NULL, updated_at = NOW()" +
      (podAware ? ', owner_pod = $3, heartbeat_at = NOW()' : '') + ' WHERE id = $2',
      [target.targetName, rowId, ...(podAware ? [getProcessIdentity().ownerPod] : [])]);
  } else {
    const inserted = await queryOne<{ id: number }>(
      'INSERT INTO requirement_forward (requirement_id, target_type, instance, target_id, target_name' +
      (podAware ? ', owner_pod, heartbeat_at' : '') + ') VALUES ($1,$2,$3,$4,$5' + (podAware ? ', $6, NOW()' : '') + ') ' +
      'ON CONFLICT DO NOTHING RETURNING id',
      [requirementId, kind.type, target.instance, target.targetId, target.targetName,
        ...(podAware ? [getProcessIdentity().ownerPod] : [])]);
    if (!inserted) throw new AdapterError('该需求正在转发到这个目标，请稍后刷新查看结果'); // 并发重复提交
    rowId = inserted.id;
  }
  const row = { id: rowId, target_type: kind.type, instance: target.instance, target_id: target.targetId };
  const displayName = target.targetName || target.targetId;
  const eventPayload = { forwardId: rowId, type: kind.type, instance: target.instance, targetId: target.targetId, targetName: target.targetName };

  try {
    const r = await kind.create(req, { ...target, targetName: displayName });
    const name = r.targetName || target.targetName || target.targetId;
    // 回声回调可能先于本次调用返回、已确认同一条记录（同外部 ID）：结果仍以本次调用为准回写
    // （补全项目名等展示字段），但不重复写时间线
    const before = await queryOne<{ status: string; external_id: string | null }>(
      'SELECT status, external_id FROM requirement_forward WHERE id = $1', [rowId]);
    await exec(
      "UPDATE requirement_forward SET external_id = $1, external_code = $2, target_name = $3, status = 'success', error = NULL, updated_at = NOW() WHERE id = $4",
      [r.externalId, r.externalCode ?? null, name, rowId]);
    if (!(before?.status === 'success' && before.external_id === r.externalId)) {
      await addEvent(requirementId, 'forwarded',
        `已转发到${kind.label}「${name}」（${r.externalCode || r.externalId}）`,
        { ...eventPayload, targetName: name, externalId: r.externalId, externalCode: r.externalCode ?? null });
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // 仅当记录仍为转发中才置为失败：回声回调已确认创建成功时保留成功结果
    const failed = await exec(
      "UPDATE requirement_forward SET status = 'failed', error = $1, updated_at = NOW() WHERE id = $2 AND status = 'pending'",
      [msg.slice(0, 1000), rowId]);
    if (failed) {
      await addEvent(requirementId, 'forward_failed', `转发到${kind.label}「${displayName}」失败：${msg}`, eventPayload);
    }
  }
  const latest = await queryOne<ForwardRow>('SELECT * FROM requirement_forward WHERE id = $1', [rowId]);
  return toDto(latest!);
}

/**
 * Webhook 回声识别：本平台转发到云效的工作项，其「创建」事件会被云效推回本平台。
 * 不识别回声就会在本地重复入库（并可能重复自动派发）。命中则补全转发记录并返回关联的本地需求。
 *  1) 外部 ID / 编号精确命中已转发的记录（转发调用已返回结果的常规时序）；
 *  2) 转发调用尚未返回（或因超时 / 服务重启没有返回）时回调先到：同实例、同项目、同标题、
 *     1 小时内创建且尚无外部 ID 的记录 —— 以回调携带的 ID 补全并置为转发成功。
 * 非云效来源或未命中返回 null。
 */
export async function linkForwardedExternal(
  source: string, item: { externalId: string; code?: string; title: string }, ctx?: { spaceId?: string },
): Promise<{ requirementId: number; code: string } | null> {
  if (!source.startsWith('yunxiao')) return null;
  const instance = yunxiaoOrgOf(source);
  const externalId = String(item.externalId || '').trim();
  const code = String(item.code || '').trim();

  const hit = await queryOne<ForwardRow & { code: string }>(
    "SELECT f.*, r.code FROM requirement_forward f JOIN requirement r ON r.id = f.requirement_id " +
    "WHERE f.target_type = 'yunxiao' AND f.instance = $1 AND f.external_id IS NOT NULL " +
    'AND (f.external_id = $2 OR ($3 <> \'\' AND f.external_code = $3)) LIMIT 1',
    [instance, externalId, code]);
  if (hit) return { requirementId: Number(hit.requirement_id), code: hit.code };

  const spaceId = String(ctx?.spaceId || '').trim();
  if (!spaceId || !item.title) return null;
  const pending = await queryOne<ForwardRow & { code: string; title: string }>(
    "SELECT f.*, r.code, r.title FROM requirement_forward f JOIN requirement r ON r.id = f.requirement_id " +
    "WHERE f.target_type = 'yunxiao' AND f.instance = $1 AND f.target_id = $2 AND f.external_id IS NULL " +
    "AND r.title = $3 AND f.created_at > NOW() - INTERVAL '1 hour' ORDER BY f.id LIMIT 1",
    [instance, spaceId, item.title]);
  if (!pending) return null;

  await exec(
    "UPDATE requirement_forward SET external_id = $1, external_code = COALESCE($2, external_code), status = 'success', error = NULL, updated_at = NOW() WHERE id = $3",
    [externalId || null, code || null, pending.id]);
  await addEvent(pending.requirement_id, 'forwarded',
    `已转发到${FORWARD_TARGET_KINDS[pending.target_type]?.label || pending.target_type}「${pending.target_name || pending.target_id}」（${code || externalId}），并经 Webhook 回调确认`,
    {
      forwardId: Number(pending.id), type: pending.target_type, instance: pending.instance,
      targetId: pending.target_id, targetName: pending.target_name, externalId: externalId || null, externalCode: code || null,
    });
  return { requirementId: Number(pending.requirement_id), code: pending.code };
}

/** 孤儿转发回收（REQ-2026-1735 R2 Pod 化，设计 §5.2）：转发在请求内同步执行，遗留 pending 标记失败以便重试。
 *  scope='stale'：只收敛「非本进程且心跳超时」或「NULL 历史遗留」（NULL 分支保留现状 2 分钟 updated_at 守卫）；
 *  scope='own'：排水自收敛；off 回退档 scope='stale' 逐字旧 SQL（含 2 分钟守卫）。
 *  返回收敛行数（原 void → number，additive：既有调用点 index.ts 不消费返回值）。 */
export async function recoverStaleForwards(scope: RecoveryScope = 'stale'): Promise<number> {
  const reasons = RECOVERY_REASONS.forward;
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    return await exec(
      "UPDATE requirement_forward SET status = 'failed', error = $1, updated_at = NOW() " +
      "WHERE status = 'pending' AND updated_at < NOW() - INTERVAL '2 minutes'",
      [reasons.legacy]);
  }
  const ctx = recoveryContext();
  const params: unknown[] = scope === 'own' ? [reasons.drain] : [reasons.legacy, reasons.timeout];
  const where = scope === 'own'
    ? ownLeftoversWhere(ctx, 'status', 'pending', params)
    : staleOwnerWhere(ctx, 'status', 'pending', params, "updated_at < NOW() - INTERVAL '2 minutes'");
  const errorExpr = scope === 'own' ? '$1' : 'CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END';
  return await exec(
    `UPDATE requirement_forward SET status = 'failed', error = ${errorExpr}, updated_at = NOW() WHERE ${where.sql}`,
    params);
}
