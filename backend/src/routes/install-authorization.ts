import { FastifyInstance } from 'fastify';
import { getInstallAuthorizationStatus } from '../services/install-authorization-service';

/**
 * 安装授权（REQ-2026-1547，设计 §6）第一阶段只读端点：
 * 返回当前共享凭证的权限体检结果（granted/missing/unconfigured/error）+ 需挂载的策略清单与自定义策略 JSON，
 * 供「系统配置 → 阿里云凭证 → 查看授权策略」弹窗消费（复用/拷贝）。
 * 纯读、即时计算、不落库；无需管理员门禁（与 /api/aliyun-credential 同口径，仅展示策略与状态）。
 */
export default async function installAuthorizationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/install-authorization', async () => ({
    ok: true,
    status: await getInstallAuthorizationStatus(),
  }));
}