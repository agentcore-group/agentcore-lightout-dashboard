import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { query, queryOne } from '../db/pool';
import { requestUser, requireProjectRole, requireAdminForbidden } from '../auth-context';
import { getProject } from '../services/project-service';
import {
  CHANNEL_CREATE, CHANNEL_UPDATE, MAPPING,
  listChannels, getChannelDto, findChannel, createChannel, updateChannel, deleteChannel,
} from '../services/webhook-channel-service';
import { previewCustomMapping } from '../services/custom-webhook-service';

/**
 * REQ-2026-1750：自定义 Webhook 通道管理（登录态）+ 映射预览（dry-run）+ 投递记录查询（admin）。
 * 设计契约：docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §4.2–4.4。
 * 门禁：写 = 绑定项目 manager 档；读 = viewer 档；不传 projectId 的列表与投递查询 = 仅 admin。
 * 项目存在性先于门禁校验（仿 /api/projects/:id/feed 先例）：不存在 → 404。
 */

/** 项目存在性（getProject 抛 AdapterError → 此处转 404 包络，先于门禁） */
async function projectExists(id: number): Promise<boolean> {
  return getProject(id).then(() => true).catch(() => false);
}

const NAME_PARAM = z.object({ name: z.string().min(1).max(32) });

/** 映射预览请求体（设计 §4.3）：payload 必填；mapping 可选 = 用未保存的编辑稿预览 */
const PREVIEW_BODY = z.object({
  payload: z.record(z.unknown()),
  mapping: MAPPING.optional(),
}).strict();

/** 投递记录查询（设计 §4.4）：id 游标分页，ORDER BY id DESC */
const DELIVERY_QUERY = z.object({
  source: z.string().max(16).optional(),
  instance: z.string().max(32).optional(),
  handleStatus: z.enum(['ok', 'skipped', 'error']).optional(),
  projectId: z.coerce.number().int().positive().optional(),
  externalId: z.string().max(128).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  before: z.coerce.number().int().positive().optional(),
});

interface DeliveryRow {
  id: number;
  source: string;
  instance: string;
  event_type: string;
  external_id: string | null;
  project_id: number | null;
  requirement_id: number | null;
  sender_addr: string | null;
  sender_meta: Record<string, unknown>;
  handle_status: string;
  error: string | null;
  raw_payload: unknown;
  created_at: Date;
}

function deliveryDto(r: DeliveryRow) {
  return {
    id: Number(r.id),
    source: r.source,
    instance: r.instance,
    eventType: r.event_type,
    externalId: r.external_id,
    projectId: r.project_id === null ? null : Number(r.project_id),
    requirementId: r.requirement_id === null ? null : Number(r.requirement_id),
    senderAddr: r.sender_addr ?? '',
    senderMeta: r.sender_meta ?? {},
    handleStatus: r.handle_status,
    error: r.error,
    rawPayload: r.raw_payload ?? {},
    createdAt: r.created_at.toISOString(),
  };
}

const DELIVERY_COLS = 'id, source, instance, event_type, external_id, project_id, requirement_id, sender_addr, sender_meta, handle_status, error, raw_payload, created_at';

export default async function webhookChannelRoutes(app: FastifyInstance): Promise<void> {
  /* ---------- 通道 CRUD ---------- */

  /** 列表：传 projectId → 该项目 viewer；不传 → 仅 admin 全量 */
  app.get('/api/webhook-custom-channels', async (req, reply) => {
    const { projectId } = z.object({ projectId: z.coerce.number().int().positive().optional() }).parse(req.query);
    if (projectId !== undefined) {
      if (!(await projectExists(projectId))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
      await requireProjectRole(requestUser(req), projectId, 'viewer');
      return { ok: true, items: await listChannels(projectId) };
    }
    requireAdminForbidden(req);
    return { ok: true, items: await listChannels() };
  });

  /** 创建：projectId 决定门禁（manager）；重名 422 */
  app.post('/api/webhook-custom-channels', async (req, reply) => {
    const body = CHANNEL_CREATE.parse(req.body ?? {});
    if (!(await projectExists(body.projectId))) return reply.code(404).send({ ok: false, detail: '项目不存在' });
    await requireProjectRole(requestUser(req), body.projectId, 'manager');
    return { ok: true, channel: await createChannel(body) };
  });

  /** 详情：viewer */
  app.get('/api/webhook-custom-channels/:name', async (req, reply) => {
    const { name } = NAME_PARAM.parse(req.params);
    const row = await findChannel(name);
    if (!row) return reply.code(404).send({ ok: false, detail: '通道不存在' });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'viewer');
    return { ok: true, channel: await getChannelDto(name) };
  });

  /** 更新：manager；name/projectId 不可变（strict 拒绝）；secret 空 = 保留 */
  app.put('/api/webhook-custom-channels/:name', async (req, reply) => {
    const { name } = NAME_PARAM.parse(req.params);
    const row = await findChannel(name);
    if (!row) return reply.code(404).send({ ok: false, detail: '通道不存在' });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'manager');
    const body = CHANNEL_UPDATE.parse(req.body ?? {});
    return { ok: true, channel: await updateChannel(name, body) };
  });

  /** 删除：manager；已入库需求与投递记录保留 */
  app.delete('/api/webhook-custom-channels/:name', async (req, reply) => {
    const { name } = NAME_PARAM.parse(req.params);
    const row = await findChannel(name);
    if (!row) return reply.code(404).send({ ok: false, detail: '通道不存在' });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'manager');
    await deleteChannel(name);
    return { ok: true };
  });

  /** 映射预览（dry-run，零写入）：manager；支持未保存映射稿 */
  app.post('/api/webhook-custom-channels/:name/preview', async (req, reply) => {
    const { name } = NAME_PARAM.parse(req.params);
    const row = await findChannel(name);
    if (!row) return reply.code(404).send({ ok: false, detail: '通道不存在' });
    await requireProjectRole(requestUser(req), Number(row.project_id), 'manager');
    const body = PREVIEW_BODY.parse(req.body ?? {});
    return { ok: true, ...(await previewCustomMapping(row, body.payload, body.mapping)) };
  });

  /* ---------- 投递记录查询（仅 admin：raw_payload 可能含其它项目敏感数据） ---------- */

  app.get('/api/webhook-deliveries', async (req) => {
    requireAdminForbidden(req);
    const q = DELIVERY_QUERY.parse(req.query);
    const conds: string[] = [];
    const params: unknown[] = [];
    const add = (cond: string, v: unknown) => { params.push(v); conds.push(cond.replace('?', '$' + params.length)); };
    if (q.source !== undefined) add('source = ?', q.source);
    if (q.instance !== undefined) add('instance = ?', q.instance);
    if (q.handleStatus !== undefined) add('handle_status = ?', q.handleStatus);
    if (q.projectId !== undefined) add('project_id = ?', q.projectId);
    if (q.externalId !== undefined) add('external_id = ?', q.externalId);
    if (q.before !== undefined) add('id < ?', q.before);
    params.push(q.limit);
    const rows = await query<DeliveryRow>(
      `SELECT ${DELIVERY_COLS} FROM webhook_delivery` +
      (conds.length ? ' WHERE ' + conds.join(' AND ') : '') +
      ` ORDER BY id DESC LIMIT $${params.length}`, params);
    const items = rows.map(deliveryDto);
    return { ok: true, items, nextBefore: items.length === q.limit ? items[items.length - 1].id : null };
  });

  app.get('/api/webhook-deliveries/:id', async (req, reply) => {
    requireAdminForbidden(req);
    const { id } = z.object({ id: z.coerce.number().int().positive() }).parse(req.params);
    const row = await queryOne<DeliveryRow>(`SELECT ${DELIVERY_COLS} FROM webhook_delivery WHERE id = $1`, [id]);
    if (!row) return reply.code(404).send({ ok: false, detail: '投递记录不存在' });
    return { ok: true, delivery: deliveryDto(row) };
  });
}