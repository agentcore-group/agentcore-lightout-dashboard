import type { FastifyInstance, FastifyRequest } from 'fastify';
import { matchWebhookInstance } from '../services/webhook-service';
import { ingestRequirementWebhook } from '../services/requirement-webhook-service';

/**
 * 需求 Webhook 接收端：云效 Projex / Jira / TAPD 在「创建需求」时推送。
 * 公开端点（在 index.ts PUBLIC_API 白名单），凭 webhook_secrets 验签：
 * - 云效：X-Yunxiao-Token 头或 ?token= 查询参数；
 * - Jira：X-Jira-Token 头或 ?token= 查询参数（Jira 无原生签名头，secret 挂在 URL 上）；
 * - TAPD：?token= 查询参数 / X-Webhook-Token 头 / 载荷 secret 字段任一（TAPD 默认以
 *   x-www-form-urlencoded 推送，此处注册对应 content type parser）。
 * 多实例共用同一 URL，靠 secret 区分归属实例。
 */

/** 发送者远端地址：优先 X-Forwarded-For 首个（反代场景），回退 socket 地址 */
function senderAddr(req: FastifyRequest): string {
  const fwd = String(req.headers['x-forwarded-for'] ?? '');
  return fwd.split(',')[0].trim() || req.ip || '';
}

/** TAPD 载荷归一：表单/JSON 兼容，并解包可能外包的 data/payload/body JSON 串 */
function tapdPayload(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object') return {};
  const o = body as Record<string, unknown>;
  for (const k of ['data', 'payload', 'body']) {
    const v = o[k];
    if (typeof v === 'string') {
      try {
        const p = JSON.parse(v);
        if (p && typeof p === 'object' && !Array.isArray(p)) return p as Record<string, unknown>;
      } catch { /* 非 JSON，忽略 */ }
    }
  }
  return o;
}

export default async function requirementWebhookRoutes(app: FastifyInstance): Promise<void> {
  // TAPD 以 x-www-form-urlencoded 推送；在插件作用域注册解析器，不影响其它路由
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    } catch (e) {
      done(e as Error);
    }
  });

  app.post('/api/webhooks/yunxiao', async (req, reply) => {
    const token = String(req.headers['x-yunxiao-token'] ?? (req.query as { token?: string }).token ?? '');
    const inst = await matchWebhookInstance('yunxiao', token);
    if (!inst) return reply.code(401).send({ ok: false, detail: '云效 Webhook 验签失败（token 缺失或不匹配）' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    return { ok: true, ...(await ingestRequirementWebhook('yunxiao', inst, body, senderAddr(req))) };
  });

  app.post('/api/webhooks/jira', async (req, reply) => {
    const token = String(req.headers['x-jira-token'] ?? (req.query as { token?: string }).token ?? '');
    const inst = await matchWebhookInstance('jira', token);
    if (!inst) return reply.code(401).send({ ok: false, detail: 'Jira Webhook 验签失败（token 缺失或不匹配）' });
    const body = (req.body ?? {}) as Record<string, unknown>;
    return { ok: true, ...(await ingestRequirementWebhook('jira', inst, body, senderAddr(req))) };
  });

  app.post('/api/webhooks/tapd', async (req, reply) => {
    const body = tapdPayload(req.body);
    // TAPD secret 三选一：?token= / X-Webhook-Token 头 / 载荷 secret 字段
    const token = String(
      (req.query as { token?: string }).token
      ?? req.headers['x-webhook-token']
      ?? req.headers['x-tapd-token']
      ?? body.secret ?? '',
    );
    const inst = await matchWebhookInstance('tapd', token);
    if (!inst) return reply.code(401).send({ ok: false, detail: 'TAPD Webhook 验签失败（token/secret 缺失或不匹配）' });
    return { ok: true, ...(await ingestRequirementWebhook('tapd', inst, body, senderAddr(req))) };
  });
}