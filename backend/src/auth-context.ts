import type { FastifyRequest } from 'fastify';
import { AdapterError, AuthError } from './domain/ports';
import { resolveProjectRole, type EffectiveProjectRole } from './services/project-service';
import type { UserDto } from './services/user-service';

/** 全局 preHandler 钩子会把已登录会话用户挂到 req.user（见 index.ts） */
export type AuthedRequest = FastifyRequest & { user?: UserDto };

/** 读取当前登录用户（兜底缺失时抛 401） */
export function requestUser(req: FastifyRequest): UserDto {
  const user = (req as AuthedRequest).user;
  if (!user) throw new AuthError('未登录或登录已过期，请重新登录');
  return user;
}

export function requireAdmin(req: FastifyRequest): UserDto {
  const user = requestUser(req);
  if (user.role !== 'admin') throw new AdapterError('仅管理员可执行此操作');
  return user;
}

/** REQ-2026-1016（契约 §4.5）：provision 端点 admin 门禁——未登录 401（requestUser 既有语义）、
 *  非 admin 403（Fastify 自身 4xx 经全局 handler 的 statusCode 透传通道，index.ts 零改动）。
 *  不改既有 requireAdmin 的 422 语义（其它端点零回归）。 */
export function requireAdminForbidden(req: FastifyRequest): UserDto {
  const user = requestUser(req);
  if (user.role !== 'admin') {
    throw Object.assign(new Error('仅管理员可执行此操作'), { statusCode: 403 });
  }
  return user;
}

/** REQ-2026-1489：项目级门禁档位——viewer = 任意被授权成员可读；developer = 需求类写操作 + 团队导入（REQ-2026-1497）；
 *  manager = 项目管理操作（基础配置/删除/数据源/团队删除/云资源增删等）。
 *  档位词表为路由侧契约，REQ-2026-1727 不增档（line_admin 是角色不是档位，见 PROJECT_ROLE_RANK） */
export type ProjectAccessLevel = 'viewer' | 'developer' | 'manager';
const PROJECT_LEVEL_RANK: Record<ProjectAccessLevel, number> = { viewer: 0, developer: 1, manager: 2 };

/** 有效角色 rank（REQ-2026-1727）：line_admin 与 manager 同档（=2）——授权行产线管理员在所辖产线内
 *  拥有全部 manager 档配置管理权（管理档 ⊇ 开发档 ⊇ 只读档）；跨产线隔离由授权行按 project_id 隔离保证 */
const PROJECT_ROLE_RANK: Record<EffectiveProjectRole, number> = { viewer: 0, developer: 1, line_admin: 2, manager: 2 };

/** 统一项目级门禁（REQ-2026-1489，替换六处路由复制的 manager 级门禁；REQ-2026-1727 角色 rank 分表）：
 *  admin 直通；项目负责人 = manager；授权行按 project_role（line_admin|developer|viewer）分级，line_admin 与 manager 同档。
 *  未登录 401（requestUser 既有语义）；无项目访问权 / 角色不足 → 403（中文 detail，
 *  参照上方 requireAdminForbidden 先例走 Fastify 4xx statusCode 透传通道，index.ts 零改动）。
 *  不改既有 requireAdmin 的 422 语义（其它端点零回归）。 */
export async function requireProjectRole(user: UserDto, projectId: number, level: ProjectAccessLevel): Promise<void> {
  if (user.role === 'admin') return;
  const role = await resolveProjectRole(user.id, projectId);
  if (!role) {
    throw Object.assign(new Error('你没有访问该项目的权限'), { statusCode: 403 });
  }
  if (PROJECT_ROLE_RANK[role] < PROJECT_LEVEL_RANK[level]) {
    const msg = level === 'manager'
      ? '仅管理员、项目负责人或产线管理员可执行此操作'
      : '浏览者仅可浏览该项目，不能执行此操作';
    throw Object.assign(new Error(msg), { statusCode: 403 });
  }
}
