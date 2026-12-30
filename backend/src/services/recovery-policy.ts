import { config } from '../config';
import { getProcessIdentity } from './process-identity';

/**
 * REQ-2026-1735（多副本安全 R2）：恢复链收敛判定策略（纯 SQL 片段构造器 + 文案常量，无 DB 访问，可单测）
 *（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §5.1）。
 *
 * 收敛判定（契约 2）：只收敛「owner_pod 非本进程且心跳超时」或「owner_pod 为 NULL 的历史遗留行」；
 * 本进程在途行（owner_pod = 本进程）永不自我误杀。排水自收敛（scope='own'）是唯一例外入口，
 * 且只发生在进程即将退出时（设计 §7.2）。
 *
 * off 回退档（HD_RECOVERY_POD_AWARE=off）：各 recover* 保留逐字现状 SQL，本模块不参与。
 */

/** 收敛入口范围：stale=启动补偿/周期收敛（他进程超时行 + NULL 遗留行）；own=排水末尾本进程遗留行 */
export type RecoveryScope = 'stale' | 'own';

export interface RecoveryContext {
  /** 本进程归属标识（podName#bootId） */
  ownerPod: string;
  /** 心跳超时阈值（秒；make_interval(secs => $N) 注入，不拼字符串） */
  timeoutSec: number;
}

/** 当前进程的收敛上下文（identity + config 组合；on 模式专用） */
export function recoveryContext(): RecoveryContext {
  return { ownerPod: getProcessIdentity().ownerPod, timeoutSec: config.heartbeatTimeoutMs / 1000 };
}

/**
 * 「非本进程且心跳超时」或「NULL 历史遗留」谓词（on 模式 recover* 共用）。
 * statusCol/inflight 为代码内部常量（非用户输入），内联安全；ownerPod/阈值经 $N 占位符注入。
 * nullAgeGuard：NULL 分支附加年龄守卫（仅 requirement_forward 沿用现状 2 分钟守卫，设计 §5.2）。
 * heartbeat_at IS NULL 而 owner_pod 非空 = 异常行（R2 写入点 claim 必写心跳，正常不存在），保守视同超时。
 */
export function staleOwnerWhere(
  ctx: RecoveryContext, statusCol: string, inflight: string, params: unknown[], nullAgeGuard?: string,
): { sql: string; params: unknown[] } {
  params.push(ctx.ownerPod);
  const me = `$${params.length}`;
  params.push(ctx.timeoutSec);
  const to = `$${params.length}`;
  const nullBranch = nullAgeGuard ? `(owner_pod IS NULL AND ${nullAgeGuard})` : 'owner_pod IS NULL';
  return {
    sql: `${statusCol} = '${inflight}' AND (${nullBranch} OR (owner_pod <> ${me} AND ` +
      `(heartbeat_at IS NULL OR heartbeat_at < NOW() - make_interval(secs => ${to}))))`,
    params,
  };
}

/** 排水自收敛谓词：只命中本进程名下仍在途的行（设计 §7.2；进程即将退出，收敛后新 Pod 启动无遗留） */
export function ownLeftoversWhere(
  ctx: RecoveryContext, statusCol: string, inflight: string, params: unknown[],
): { sql: string; params: unknown[] } {
  params.push(ctx.ownerPod);
  return { sql: `${statusCol} = '${inflight}' AND owner_pod = $${params.length}`, params };
}

/**
 * 各表收敛原因文案（设计 §5.1 冻结）：
 * - legacy：owner_pod NULL 历史遗留分支，沿用各表既有原文（升级兼容，单实例语义零回归）；
 * - timeout：他进程心跳超时分支（新文案，按各表既有指引风格适配）；
 * - drain：排水预算耗尽本进程自收敛（新文案）。
 */
export const RECOVERY_REASONS = {
  task: {
    legacy: '服务重启，任务中断（可重新下发）',
    timeout: '归属进程心跳超时，任务中断（可重新下发）',
    drain: '服务停机排水超时，任务中断（可重新下发）',
  },
  review: {
    legacy: '服务重启，复盘中断',
    timeout: '归属进程心跳超时，复盘中断',
    drain: '服务停机排水超时，复盘中断',
  },
  forward: {
    legacy: '服务重启导致转发中断（结果未知）：请先到目标平台确认是否已创建，如未创建可重试',
    timeout: '归属进程心跳超时，转发中断（结果未知）：请先到目标平台确认是否已创建，如未创建可重试',
    drain: '服务停机排水超时，转发中断（结果未知）：请先到目标平台确认是否已创建，如未创建可重试',
  },
  provision: {
    legacy: '服务重启，创建流程中断，请重新发起创建（已创建资源重复创建时按名复用）',
    timeout: '归属进程心跳超时，创建流程中断，请重新发起创建（已创建资源重复创建时按名复用）',
    drain: '服务停机排水超时，创建流程中断，请重新发起创建（已创建资源重复创建时按名复用）',
  },
  refactor: {
    legacy: '服务重启，瓶颈分析中断',
    timeout: '归属进程心跳超时，瓶颈分析中断',
    drain: '服务停机排水超时，瓶颈分析中断',
  },
  kb: {
    legacy: '重启中断，待核对恢复',
    timeout: '归属进程心跳超时中断，待核对恢复',
    drain: '停机排水超时中断，待核对恢复',
  },
  // REQ-2026-1736（R3）：三类异步状态外置后的在途收敛文案（设计 §8.2；按各流程既有可重试指引风格）。
  // 草稿/一键创建收敛为 error 终态（前端 draftFail/provisionFail 可重试）；assist 收敛在途轮（会话保留，重发即可）。
  draft: {
    legacy: '服务重启，起草中断（可重新发起 AI 帮写）',
    timeout: '归属进程心跳超时，起草中断（可重新发起 AI 帮写）',
    drain: '服务停机排水超时，起草中断（可重新发起 AI 帮写）',
  },
  drafterProvision: {
    legacy: '服务重启，创建中断，请重试（将收编既有实例，不会重复创建）',
    timeout: '归属进程心跳超时，创建中断，请重试（将收编既有实例，不会重复创建）',
    drain: '服务停机排水超时，创建中断，请重试（将收编既有实例，不会重复创建）',
  },
  assist: {
    legacy: '服务重启，本轮中断，请重新发送',
    timeout: '归属进程心跳超时，本轮中断，请重新发送',
    drain: '服务停机排水超时，本轮中断，请重新发送',
  },
} as const;

/** 需求时间线中断文案（agent_task 专用；按收敛原因适配，事件链结构不变，设计 §5.2/§5.3） */
export function taskTimelineMessage(taskId: number, scope: RecoveryScope, ownerPod: string | null): string {
  if (scope === 'own') return `任务 #${taskId} 因服务停机排水超时中断，可重新下发`;
  if (ownerPod == null) return `任务 #${taskId} 因服务重启中断，可重新下发`;
  return `任务 #${taskId} 因归属进程心跳超时中断，可重新下发`;
}