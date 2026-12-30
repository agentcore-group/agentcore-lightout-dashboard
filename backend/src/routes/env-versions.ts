import type { FastifyInstance } from 'fastify';
import { getEnvVersions } from '../services/env-version-service';

/** REQ-2026-1528：双环境版本核验（设计 docs/design/2026-12-15-req-2026-1528-cicd-run-locate-and-station-views.md §4.3）。
 *  Bearer 鉴权（/api/* 全局钩子，不进白名单）；环境级平台信息，无 projectId、无项目角色门禁；
 *  恒 200（peer 失败不是错误，如实降级）；零写入、不产生 422；500 兜底（self 读取失败等极端情形）。 */
export default async function envVersionRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/env-versions', async () => {
    return { ok: true, ...(await getEnvVersions()) };
  });
}