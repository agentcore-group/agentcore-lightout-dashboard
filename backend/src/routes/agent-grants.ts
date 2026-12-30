import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requireAdminForbidden } from '../auth-context';
import { query } from '../db/pool';
import { rotate, revoke } from '../services/agent-read-service';

export default async function grants(app: FastifyInstance) {
  const path = '/api/agent-read-grants/:bindingId';
  const params = z.object({ bindingId: z.string().regex(/^[1-9][0-9]{0,17}$/) });
  app.put(path, async (req, reply) => {
    requireAdminForbidden(req);
    const { bindingId } = params.parse(req.params);
    const { digest, ttl } = z
      .object({ digest: z.string().regex(/^[a-f0-9]{64}$/), ttl: z.number().int().min(1).max(604800) })
      .strict()
      .parse(req.body);
    try {
      return { ok: true, ...(await rotate(query, bindingId, digest, ttl)) };
    } catch {
      return reply.code(409).send({ ok: false, detail: '无法更新授权，请核对项目绑定及凭证' });
    }
  });
  app.delete(path, async (req) => {
    requireAdminForbidden(req);
    await revoke(query, params.parse(req.params).bindingId);
    return { ok: true };
  });
}
