import { exec } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';

/**
 * REQ-2026-1735（多副本安全 R2）：执行期心跳（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §4）。
 *
 * 进程级单 ticker：每 HD_HEARTBEAT_INTERVAL_MS 把本进程名下全部在途行 heartbeat_at 推进到 NOW()。
 * **非 gated**——在途工作由受理 Pod 执行（R1 设计 §7.3），follower 也必须心跳，
 * 否则 leader 的周期收敛会误杀 follower 的活任务。gated 边界清单新增非 gated 项（R2 设计 §8.1）。
 *
 * 写入面隔离：只写 owner_pod = 本进程 的行，绝不触碰其他 Pod 的行。
 * 显式 updated_at = NOW()（仓库硬约定）；全链路 UTC（NOW() 依赖 pg 会话 timezone=UTC）。
 * 停机语义：beginDrain 时**不停**（排水期在途任务仍在跑，必须持续心跳防误杀）；
 * 排水收敛完成后由 gracefulShutdown 调用 stop（先收敛后停表，顺序不可颠倒，设计 §7.2）。
 *
 * off 回退档（HD_RECOVERY_POD_AWARE=off）：start 为 no-op，零写入（逐字现状）。
 */

/** 6 张表的在途态心跳 UPDATE（状态列/在途值与 DDL partial index 定义一致，设计 §3/§4.1） */
const HEARTBEAT_UPDATES: ReadonlyArray<{ table: string; sql: string }> = [
  { table: 'agent_task', sql: "UPDATE agent_task SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'running' AND owner_pod = $1" },
  { table: 'agent_review', sql: "UPDATE agent_review SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'running' AND owner_pod = $1" },
  { table: 'requirement_forward', sql: "UPDATE requirement_forward SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'pending' AND owner_pod = $1" },
  { table: 'agent_team_provision', sql: "UPDATE agent_team_provision SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'running' AND owner_pod = $1" },
  { table: 'kb_sync_job', sql: "UPDATE kb_sync_job SET heartbeat_at = NOW(), updated_at = NOW() WHERE state = 'running' AND owner_pod = $1" },
  { table: 'refactor_plan', sql: "UPDATE refactor_plan SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'analyzing' AND owner_pod = $1" },
];

/** REQ-2026-1736（R3）：三类异步状态外置新表的在途态心跳（设计 §8.1）。
 *  仅 HD_ASYNC_STATE_DB=on 时写入（off 回退档三新表恒空、零写入）；assist 只在途轮（running=true）心跳，
 *  空闲会话非在途工作不心跳。状态列/在途值与 DDL partial index 定义一致。 */
const ASYNC_STATE_HEARTBEAT_UPDATES: ReadonlyArray<{ table: string; sql: string }> = [
  { table: 'requirement_draft', sql: "UPDATE requirement_draft SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'running' AND owner_pod = $1" },
  { table: 'drafter_provision', sql: "UPDATE drafter_provision SET heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'running' AND owner_pod = $1" },
  { table: 'team_assist_session', sql: "UPDATE team_assist_session SET heartbeat_at = NOW(), updated_at = NOW() WHERE running = TRUE AND owner_pod = $1" },
];

/** REQ-2026-1737（R4 契约 2）：条目级监控领取在途心跳（设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §5.1）。
 *  仅 HD_CROSS_POD_GUARDS=on 时写入（off 回退档 monitor_owner_pod 恒 NULL、零写入）；
 *  心跳推进使长监控轮次不被 stale 重领（TTL 缺省 90s = 6× 本周期）；崩溃 → TTL 到期他 Pod 接管。 */
const R4_MONITOR_HEARTBEAT_UPDATES: ReadonlyArray<{ table: string; sql: string }> = [
  { table: 'requirement_queue', sql: "UPDATE requirement_queue SET monitor_heartbeat_at = NOW(), updated_at = NOW() WHERE status = 'sent' AND monitor_owner_pod = $1" },
];

/** REQ-2026-1737（R4 契约 5）：索引刷新领取在途心跳（设计 §3.4/§8.2）。
 *  仅 HD_CROSS_POD_GUARDS=on 时写入（off 回退档新列恒 NULL、零写入）；非 gated 全副本（R2 范式，受理 Pod 执行）。
 *  state='syncing' 且归属本进程的行推进 refresh_heartbeat_at：git fetch/codegraph 分钟级外呼期间心跳不断，
 *  TTL 3min 崩溃自愈。与契约 2 监控心跳同开关同节奏（两簇段落 rebase 合并保留）。 */
const CROSS_POD_GUARD_HEARTBEAT_UPDATES: ReadonlyArray<{ table: string; sql: string }> = [
  { table: 'project_code_index', sql: "UPDATE project_code_index SET refresh_heartbeat_at = NOW(), updated_at = NOW() WHERE state = 'syncing' AND refresh_owner_pod = $1" },
];

/** REQ-2026-1736（R3）：心跳 tick 附带 watcher（设计 §7.2 跨 Pod 取消感知）。
 *  执行 Pod 把本进程在途草稿的本地 AbortController 注册表与 DB 状态对账：凡被其他 Pod 取消/恢复收敛
 *  （DB status 非 running）→ abort 本地控制器。复用既有心跳节奏，无新定时器。index.ts 启动时注册（避免模块环）。 */
const heartbeatWatchers: Array<() => Promise<void>> = [];
export function registerHeartbeatWatcher(fn: () => Promise<void>): void {
  heartbeatWatchers.push(fn);
}

let timer: NodeJS.Timeout | null = null;
/** 单飞守卫：上一 tick 未结束则跳过本 tick（防慢 DB 叠加） */
let ticking = false;
let lastTickAt: string | null = null;
let lastTickRows = 0;
/** 心跳失败 warn 节流（60s 窗口，leader-election 先例） */
let lastWarnAt = 0;

export interface HeartbeatStatus {
  enabled: boolean;
  intervalMs: number;
  timeoutMs: number;
  lastTickAt: string | null;
  lastTickRows: number;
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    const me = getProcessIdentity().ownerPod;
    let rows = 0;
    for (const t of HEARTBEAT_UPDATES) rows += await exec(t.sql, [me]);
    // REQ-2026-1736（R3）：三新表心跳仅 on 模式（off 回退档零写入）；best-effort 单项失败不阻断其余
    if (config.asyncStateDb) {
      for (const t of ASYNC_STATE_HEARTBEAT_UPDATES) rows += await exec(t.sql, [me]).catch(() => 0);
    }
    // REQ-2026-1737（R4）：跨 Pod 守卫领取心跳仅 on 模式（off 回退档零写入）；best-effort 单项失败不阻断其余。
    // 契约 2 监控领取（impl-observation）+ 契约 5 索引刷新领取（impl-collect）同开关同节奏
    if (config.crossPodGuards) {
      for (const t of R4_MONITOR_HEARTBEAT_UPDATES) rows += await exec(t.sql, [me]).catch(() => 0);
      for (const t of CROSS_POD_GUARD_HEARTBEAT_UPDATES) rows += await exec(t.sql, [me]).catch(() => 0);
    }
    lastTickAt = new Date().toISOString();
    lastTickRows = rows;
    // REQ-2026-1736（R3）：跨 Pod 取消感知 watcher（设计 §7.2）——best-effort，失败不阻断心跳
    for (const w of heartbeatWatchers) await w().catch(() => undefined);
  } catch (e) {
    // best-effort：DB 故障窗口内既不能心跳也不能收敛（收敛谓词同样依赖 DB），无误杀面（设计 §7.4）
    const now = Date.now();
    if (now - lastWarnAt >= 60_000) {
      lastWarnAt = now;
      console.warn('[recovery] 执行期心跳写入失败（60s 节流）：' + (e instanceof Error ? e.message : String(e)));
    }
  } finally {
    ticking = false;
  }
}

/** 启动心跳循环（幂等；off 模式 no-op）。unref 不阻塞退出（startSessionCleanupLoop 先例） */
export function startExecutionHeartbeat(): void {
  if (!config.recoveryPodAware || timer) return;
  timer = setInterval(() => void tick(), config.heartbeatIntervalMs);
  timer.unref?.();
}

/** 停止心跳循环（幂等）：排水收敛完成后调用（设计 §7.2） */
export function stopExecutionHeartbeat(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** 只读心跳状态（诊断端点用；不含任何凭证） */
export function getHeartbeatStatus(): HeartbeatStatus {
  return {
    enabled: config.recoveryPodAware,
    intervalMs: config.heartbeatIntervalMs,
    timeoutMs: config.heartbeatTimeoutMs,
    lastTickAt,
    lastTickRows,
  };
}