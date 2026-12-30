import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { requestUser, requireProjectRole } from '../auth-context';
import {
  importResource, listProjectResources, removeProjectResource, wizardInstances, wizardRegions,
} from '../services/cloud-resource-service';

const typeEnum = z.enum(['ecs', 'rds', 'acr', 'ack', 'cloudphone']);

const instancesBody = z.object({ type: typeEnum, region: z.string().min(1).max(32) });
const importBody = z.object({
  type: typeEnum,
  region: z.string().max(32).optional().default(''),
  instanceId: z.string().max(192).optional(),
  name: z.string().max(192).optional(),
  userName: z.string().max(64).optional(),
  password: z.string().max(128).optional(),
  kubeconfig: z.string().max(100000).optional(),
  // 连接方式（REQ-2026-1011）：缺省/存量语义 = public；云手机忽略该字段
  connectionType: z.enum(['private', 'public']).optional(),
  // 手工连接地址覆盖：仅 ACR 个人版虚拟候选可用（服务层校验，其余对象携带 → 422）
  endpoint: z.string().max(255).optional(),
});

/** 云资源导入：向导（类型 → 地域 → 实例 → [ECS/RDS 用户名+口令 | ACK kubeconfig] 认证）+ 项目归属 */
export default async function cloudResourceRoutes(app: FastifyInstance): Promise<void> {
  const pid = (req: { params: unknown }): number => Number((req.params as { id: string }).id);

  // 已导入资源列表（REQ-2026-1489：浏览放开到任意被授权成员 viewer 级——开发者选用云资源、浏览者只读浏览）
  app.get('/api/projects/:id/cloud-resources', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'viewer');
    return { resources: await listProjectResources(id) };
  });

  // 向导 Step 1：可用地域
  app.post('/api/projects/:id/cloud-resources/wizard/regions', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    return { regions: await wizardRegions(id) };
  });

  // 向导 Step 2：按类型 + 地域列实例/集群
  app.post('/api/projects/:id/cloud-resources/wizard/instances', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const body = instancesBody.parse(req.body);
    return { instances: await wizardInstances(id, body.type, body.region) };
  });

  // 导入：按 connectionType（缺省 public）取地址——ECS/RDS 认证成功、ACK（列表取 kubeconfig/粘贴）核验通过后落库；
  // ACR 记录公网/VPC 域名；云手机列表直接导入。私网失败直接报错，禁止静默回落公网
  app.post('/api/projects/:id/cloud-resources/import', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const body = importBody.parse(req.body);
    return { ok: true, resource: await importResource(id, body) };
  });

  // 移除资源
  app.delete('/api/projects/:id/cloud-resources/:resourceId', async req => {
    const user = requestUser(req);
    const id = pid(req);
    await requireProjectRole(user, id, 'manager');
    const resourceId = Number((req.params as { resourceId: string }).resourceId);
    await removeProjectResource(id, resourceId);
    return { ok: true };
  });
}