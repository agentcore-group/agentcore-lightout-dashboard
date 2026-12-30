// 人工决策节点「决策人」规则（唯一契约：docs/design/2026-12-26-workflow-decision-assignee.md §3）。
// 纯函数模块：决策人配置的读取与「当前用户能否对该决策节点决策」的判定，供三处共用同一规则——
//   ① 流程引擎 decide 鉴权（workflow-engine.decideWorkflowInstance）；
//   ② 待决策列表/徽标计数聚合（workflow-inbox-service）；
//   ③ 前端镜像（assets/js/views-req-workflow.js wfCanDecideNode）。
// 规则：
//   - 未指定决策人（缺省）：本产线开发者及以上权限者均可决策（REQ-2026-1733 Q1 现状）；
//   - 指定决策人后：仅「指定的人员」「指定的角色」可以决策；多人/多角色任一命中即可（一人决策即完成）；
//   - 兜底：系统管理员与本产线的产线管理员（含产线负责人，系统按产线管理员权限处理）始终可以决策，
//     避免指定人全部失效时流程停摆。
// 可指定的角色仅产线内角色：产线开发者 / 产线管理员（产线浏览者无决策权不提供；系统管理员恒为兜底无需指定）。

import type { EffectiveProjectRole } from './project-service';

export const DECISION_ASSIGNEE_ROLES = ['developer', 'line_admin'] as const;
export type DecisionAssigneeRole = typeof DECISION_ASSIGNEE_ROLES[number];

export const DECISION_ASSIGNEE_ROLE_LABEL: Record<DecisionAssigneeRole, string> = {
  developer: '产线开发者',
  line_admin: '产线管理员',
};

/** 人工决策节点的决策人配置（graph JSONB 内，additive 可选键） */
export interface DecisionAssignee {
  roles?: DecisionAssigneeRole[];
  userIds?: number[];
}

export interface DecisionAssigneeContext {
  userId: number;
  /** 系统管理员（app_user.role = admin）：恒可决策 */
  systemAdmin: boolean;
  /** 当前用户在本产线的有效角色（project_member 授权 / 产线负责人 → manager）；无授权为 null */
  projectRole: EffectiveProjectRole | null;
}

/** 读取节点的决策人配置：无配置或形状不合法 → null（按「未指定」处理，防御式不抛错） */
export function decisionAssigneeOf(node: unknown): DecisionAssignee | null {
  const raw = node && typeof node === 'object' ? (node as { assignee?: unknown }).assignee : undefined;
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { roles?: unknown; userIds?: unknown };
  const roles = Array.isArray(o.roles)
    ? o.roles.filter((r): r is DecisionAssigneeRole => (DECISION_ASSIGNEE_ROLES as readonly string[]).includes(String(r)))
    : [];
  const userIds = Array.isArray(o.userIds)
    ? o.userIds.map(Number).filter(n => Number.isInteger(n) && n > 0)
    : [];
  if (!roles.length && !userIds.length) return null;
  return { roles, userIds };
}

/** 当前用户能否对该人工决策节点决策（纯函数；三处同规则，见模块头注释） */
export function canDecideWorkflowNode(
  node: unknown, ctx: DecisionAssigneeContext,
): boolean {
  if (ctx.systemAdmin) return true;
  const role = ctx.projectRole;
  if (!role || role === 'viewer') return false;
  // 兜底角色：产线管理员 / 产线负责人（manager）始终可决策
  if (role === 'line_admin' || role === 'manager') return true;
  const assignee = decisionAssigneeOf(node);
  if (!assignee) return true; // 未指定：开发者及以上均可
  if (assignee.userIds && assignee.userIds.includes(ctx.userId)) return true;
  if (assignee.roles && (assignee.roles as string[]).includes(role)) return true;
  return false;
}
