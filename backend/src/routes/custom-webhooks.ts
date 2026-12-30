import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { CHANNEL_NAME, verifyChannelToken } from '../services/webhook-channel-service';
import { ingestCustomWebhook } from '../services/custom-webhook-service';

/**
 * REQ-2026-1750：自定义协议 Webhook 公开接收端点。
 * 设计契约：docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §4.1。
 * - 动态路径经 index.ts PUBLIC_API_CUSTOM_WEBHOOK 严格正则放行（PUBLIC_API Set 逐字不变）；
 * - 验签走通道自有 secret（AES-256-GCM 信封 + 恒时比较）：X-Webhook-Token 头或 ?token=；
 *   未知通道/停用/token 缺失/不匹配 → 统一 401 同一文案（不泄漏通道存在性）；
 * - 验签通过后 HTTP 恒 200，处理结果在包络内表达（与既有三个需求端点同构），全程落投递记录。
 * 独立插件：不触碰 requirement-webhooks.ts（TAPD form parser 作用域不受影响）。
 */

/** 发送者远端地址：优先 X-Forwarded-For 首个（反代场景），回退 socket 地址（与既有端点同口径） */
function senderAddr(req: FastifyRequest): string {
  const fwd = String(req.headers['x-forwarded-for'] ?? '');
  return fwd.split(',')[0].trim() || req.ip || '';
}

export default async function customWebhookRoutes(app: FastifyInstance): Promise<void> {
  app.post('/api/webhooks/custom/:channel', async (req, reply) => {
    const { channel } = z.object({ channel: CHANNEL_NAME }).parse(req.params);
    const token = String(req.headers['x-webhook-token'] ?? (req.query as { token?: string }).token ?? '');
    const row = await verifyChannelToken(channel, token);
    if (!row) {
      return reply.code(401).send({ ok: false, detail: '自定义 Webhook 验签失败（通道不存在、已停用或 token 不匹配）' });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    return { ok: true, ...(await ingestCustomWebhook(row, body, senderAddr(req))) };
  });
}