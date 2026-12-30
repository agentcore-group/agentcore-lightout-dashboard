import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { dispatchAgentTask, getAgentTask, listAgentTasks } from '../services/agent-task-service';
import { findAgentTaskStatus, listAgentTaskEvents } from '../services/agent-task-event-service';

/** M5 Agent 任务下发：真实调用 AgentCore 数据面（AG-UI），?instance= 指定集成实例 */
const dispatchSchema = z.object({
  prompt: z.string().min(1).max(8000),
  /** 续接会话：复用已有 threadId（须与网关会话头一致，由服务端透传） */
  threadId: z.string().min(1).max(64).optional(),
  /** 长任务超时（毫秒），默认 120s，上限 10 分钟 */
  timeoutMs: z.number().int().min(5000).max(600000).optional(),
  /** 项目上下文（HD-WS-004）：带 projectId 走 byProject 团队推导；不带走 byAgent 跨项目反查 */
  projectId: z.number().int().positive().optional(),
});

export default async function agentTaskRoutes(app: FastifyInstance): Promise<void> {
  /** 下发任务（同步等待运行完成，返回聚合回复与任务记录） */
  app.post('/api/agents/:agentId/tasks', async req => {
    const { agentId } = req.params as { agentId: string };
    const instance = (req.query as { instance?: string }).instance?.trim() || undefined;
    const body = dispatchSchema.parse(req.body);
    const task = await dispatchAgentTask({ agentId, instance, ...body });
    return { ok: true, task };
  });

  /** 任务记录（最新在前；?instance=&agentId=&limit=） */
  app.get('/api/agent-tasks', async req => {
    const q = req.query as { instance?: string; agentId?: string; limit?: string };
    const items = await listAgentTasks({
      instance: q.instance?.trim() || undefined,
      agentId: q.agentId?.trim() || undefined,
      limit: Number(q.limit) || 20,
    });
    return { items };
  });

  /** 单条任务记录（需求详情轮询用） */
  app.get('/api/agent-tasks/:id', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) {
      reply.code(400);
      return { ok: false, detail: '任务 id 非法' };
    }
    const task = await getAgentTask(id);
    if (!task) {
      reply.code(404);
      return { ok: false, detail: `任务 ${id} 不存在` };
    }
    return { ok: true, task };
  });

  /** REQ-2026-1781：任务过程事件（交互回放弹窗；?after=seq 只取其后事件，供运行中增量拉取）。
   *  鉴权与单条任务记录一致（登录即可）；taskStatus 随响应返回，轮询方据此判断是否终态 */
  app.get('/api/agent-tasks/:id/events', async (req, reply) => {
    const id = Number((req.params as { id: string }).id);
    if (!Number.isInteger(id) || id <= 0) {
      reply.code(400);
      return { ok: false, detail: '任务 id 非法' };
    }
    const q = req.query as { after?: string };
    let afterSeq: number | undefined;
    if (q.after != null && q.after !== '') {
      afterSeq = Number(q.after);
      if (!Number.isInteger(afterSeq) || afterSeq < 0) {
        reply.code(400);
        return { ok: false, detail: 'after 非法' };
      }
    }
    const taskStatus = await findAgentTaskStatus(id);
    if (!taskStatus) {
      reply.code(404);
      return { ok: false, detail: `任务 ${id} 不存在` };
    }
    const { events, truncated } = await listAgentTaskEvents(id, { afterSeq });
    const lastSeq = events.length ? events[events.length - 1].seq : (afterSeq ?? 0);
    return { ok: true, taskId: id, taskStatus, events, lastSeq, truncated };
  });
}