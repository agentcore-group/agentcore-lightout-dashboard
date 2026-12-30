import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { actions, authenticate, readProject, type ReadDb } from '../services/agent-read-service';
import type { searchProjectCode } from '../services/code-graph-service';

const input = z
  .object({
    q: z.string().trim().min(1).max(200).optional(),
    limit: z.number().int().positive().max(20).default(10),
  })
  .strict();

export function agentRoutes(db: ReadDb, search: typeof searchProjectCode) {
  return async (app: FastifyInstance) => {
    for (const action of actions) {
      app.post('/agent/v1/' + action, { bodyLimit: 4096 }, async (req, reply) => {
        const requestId = randomUUID();
        const start = Date.now();
        reply.header('Cache-Control', 'no-store').header('X-Request-Id', requestId);
        const fail = (status: number, detail: string) =>
          reply.code(status).send({ ok: false, detail, requestId });
        let ctx;
        try {
          ctx = await authenticate(db, req.headers.authorization || '', requestId);
          if (!ctx) return fail(401, 'unauthenticated');
          if (Object.keys(req.query as object).length) return fail(403, 'scope_denied');
          const body = input.safeParse(req.body);
          if (!body.success) return fail(400, 'invalid_input');
          const { q, limit } = body.data;
          const needsQuery = [
            'task/search',
            'task/executions',
            'task/get',
            'task/context',
            'task/history',
            'code/search',
            'knowledge/search',
            'observe/review',
          ].includes(action);
          if (needsQuery !== Boolean(q)) return fail(400, 'invalid_input');
          const data = await readProject(db, search, ctx, action, q || '', limit);
          if (data === null) return fail(404, 'not_found');
          if ('available' in data && !data.available) return fail(503, 'index_unavailable');
          return { ok: true, data, requestId };
        } catch {
          return fail(500, 'internal_error');
        } finally {
          req.log.info(
            {
              requestId,
              action,
              projectId: ctx?.projectId,
              bindingId: ctx?.bindingId,
              teamId: ctx?.teamId,
              status: reply.statusCode,
              elapsedMs: Date.now() - start,
            },
            '项目只读调用',
          );
        }
      });
    }
  };
}
