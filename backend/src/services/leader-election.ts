import pg from 'pg';
import { config } from '../config';

/**
 * REQ-2026-1734（多副本安全 R1）：进程级选主状态机（设计 docs/design/2026-12-27-req-2026-1734-leader-election.md §2/§5.1）。
 *
 * 形态：PostgreSQL 会话级咨询锁为唯一权威——`SELECT pg_try_advisory_lock(hashtext('heideng-leader'))`
 * （单 int4 键、非阻塞 try 形；与 lease-wait-service.ts:583-596 / deploy-lease-service.ts:127 先例同形态，
 * 但两文件零改动）。获主回调 onAcquire（启动后台作业），失主回调 onLose（立即停表）。
 *
 * 专用连接（硬契约）：`new pg.Client` 独立长连接，**绝不经过 db/pool.ts 请求池（max 8）**——
 * 选主连接是进程生命周期长持，若走 pool.connect()（lease-wait 短借短还先例）将永久挤占 1/8 池容量。
 * application_name=heideng-leader-election 供 pg_stat_activity 只读识别（池不被占用证据面）。
 *
 * 失主判定（任一命中立即失主）：① 专用连接 error/end 事件；② 持主探活（SELECT 1，连接级
 * statement_timeout=5000 兜底）失败；③ 进程优雅停机主动 stopLeaderElection()。
 * 失主后销毁旧连接、重建专用连接回 follower 重试。
 *
 * 进程退出释放：会话级咨询锁随连接断开自动释放（PG 语义，lease-wait-service.ts:590 注释同口径）——
 * 进程被杀 → TCP 断开 → PG 释放锁 → 其余实例 ≤ retryMs 接管，天然故障转移，无新表/无 DDL。
 * 不做显式 pg_advisory_unlock（避免重入计数不匹配；依赖会话终止语义）。
 *
 * 凭证纪律：本模块只读 config.db 连接参数建连，不读 integration/secret-box；日志与状态快照不含任何凭证。
 */

/** 只读选主状态（诊断端点与日志共用；不含任何凭证/连接串） */
export interface LeaderElectionStatus {
  /** LEADER_ELECTION=off → false */
  enabled: boolean;
  /** off 模式恒 true（语义=本进程运行后台作业，与 on 模式 leader 同义，设计 §6.1） */
  isLeader: boolean;
  /** 持主起始时间 ISO8601 UTC；非 leader/off 为 null */
  since: string | null;
  /** 最近一次状态切换时间 ISO8601 UTC */
  lastChangeAt: string | null;
  /** 最近切换原因（中文，设计 §6.2 文案口径） */
  lastChangeReason: string | null;
  /** 生效重试周期（clamp 后） */
  retryMs: number;
  /** 生效探活周期（clamp 后） */
  probeMs: number;
  /** 累计 try-lock 尝试次数（进程生命周期） */
  attempts: number;
}

type Hooks = {
  onAcquire: () => void | Promise<void>;
  onLose: (reason: string) => void;
};

/** 失主原因枚举（DTO lastChangeReason 与日志共用，设计 §6.2） */
const REASON_ACQUIRE = '获得领导权（pg_try_advisory_lock 成功）';
const REASON_CONN_LOST = '选主连接断开';
const REASON_PROBE_FAIL = '探活查询失败';
const REASON_SHUTDOWN = '进程停机主动释放';
const REASON_INITIAL = '未获得领导权，按周期重试中';
const REASON_OFF = '选主关闭（LEADER_ELECTION=off）：后台作业无条件运行';

/** 重试失败日志节流窗口：首次失败必记，其后每 60s 至多一条（防 follower 每 retryMs 刷屏） */
const RETRY_LOG_THROTTLE_MS = 60_000;

let started = false;
let stopping = false;
let leader = false;
let since: string | null = null;
let lastChangeAt: string | null = null;
let lastChangeReason: string | null = null;
let attempts = 0;
let hooks: Hooks | null = null;
let client: pg.Client | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let probeTimer: NodeJS.Timeout | null = null;
let probeInFlight = false;
let attemptInFlight = false;
let lastRetryLogAt = 0;
let retryLogSuppressed = 0;

function nowIso(): string {
  return new Date().toISOString();
}

/** 节流中文日志：首次必记，窗口内抑制并累计，窗口外补记抑制条数 */
function throttledRetryLog(msg: string): void {
  const now = Date.now();
  if (now - lastRetryLogAt >= RETRY_LOG_THROTTLE_MS) {
    const suffix = retryLogSuppressed > 0 ? `（期间另有 ${retryLogSuppressed} 次同类失败未逐条记录）` : '';
    console.log(`[leader-election] ${msg}${suffix}`);
    lastRetryLogAt = now;
    retryLogSuppressed = 0;
  } else {
    retryLogSuppressed++;
  }
}

/** 销毁当前专用连接（end 内部对死 socket/在途查询会强制断开；锁随会话终止自动释放） */
function destroyClient(): void {
  const c = client;
  client = null;
  if (!c) return;
  c.removeAllListeners();
  void c.end().catch(() => undefined);
}

/** 建立专用连接（池外 pg.Client；UTC + application_name + 探活语句超时兜底 + TCP keepalive 加速死连接探测） */
function newClient(): pg.Client {
  const c = new pg.Client({
    ...config.db,
    options: '-c timezone=UTC -c application_name=heideng-leader-election -c statement_timeout=5000',
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });
  // idle 连接错误必须挂监听（否则 uncaughtException）：leader → 立即失主；follower → 重建重试
  c.on('error', (err: Error) => {
    if (client !== c) return; // 已废弃的旧连接
    if (leader) {
      console.warn(`[leader-election] 选主连接断开（视为失主）：${err.message}`);
      loseLeadership(REASON_CONN_LOST);
    } else {
      destroyClient();
      throttledRetryLog(`选主连接断开：${err.message}，${config.leaderRetryMs}ms 后重试`);
      scheduleRetry();
    }
  });
  c.on('end', () => {
    if (client !== c) return;
    if (leader) {
      loseLeadership(REASON_CONN_LOST);
    } else {
      destroyClient();
      scheduleRetry();
    }
  });
  return c;
}

/** 失主（幂等：非 leader 时 no-op）：立即停表 → 中文日志 → 销毁连接 → 回 follower 重试 */
function loseLeadership(reason: string): void {
  if (!leader) return;
  leader = false;
  since = null;
  lastChangeAt = nowIso();
  lastChangeReason = reason;
  if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
  console.warn(`[leader-election] 失去领导权（${reason}），已立即停止全部后台定时器`);
  try {
    hooks?.onLose(reason);
  } catch (e) {
    console.error('[leader-election] 失主停表回调异常（不影响重试竞选）：', e instanceof Error ? e.message : e);
  }
  destroyClient();
  scheduleRetry();
}

/** 获主：置状态 → 启动探活 → 回调 onAcquire（首次补偿 + 启动 timer；异步允许，异常只记日志） */
function becomeLeader(): void {
  leader = true;
  since = nowIso();
  lastChangeAt = since;
  lastChangeReason = REASON_ACQUIRE;
  console.log(`[leader-election] 获得领导权（pg_try_advisory_lock 成功），启动后台作业（持主起始 ${since}）`);
  probeTimer = setInterval(() => { void probe(); }, config.leaderProbeMs);
  void (async () => {
    try {
      await hooks?.onAcquire();
    } catch (e) {
      console.error('[leader-election] 获主回调异常（后台作业启动可能不完整）：', e instanceof Error ? e.message : e);
    }
  })();
}

/** 持主探活：SELECT 1（连接级 statement_timeout=5000 兜底）；失败/超时 → 立即失主。单飞防重叠。 */
async function probe(): Promise<void> {
  if (!leader || probeInFlight || !client) return;
  probeInFlight = true;
  try {
    await client.query('SELECT 1');
  } catch (e) {
    console.warn(`[leader-election] 探活查询失败：${e instanceof Error ? e.message : String(e)}（视为失主）`);
    loseLeadership(REASON_PROBE_FAIL);
  } finally {
    probeInFlight = false;
  }
}

/** 重试调度（setTimeout 链，不用 setInterval 防慢查询叠加；幂等：先清旧 timer） */
function scheduleRetry(): void {
  if (stopping || !started) return;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  retryTimer = setTimeout(() => { retryTimer = null; void attempt(); }, config.leaderRetryMs);
}

/** 一次竞选尝试：确保专用连接 → try-lock；true → 获主；false → 按周期重试；异常 → 重建重试 */
async function attempt(): Promise<void> {
  if (stopping || !started || leader || attemptInFlight) return;
  attemptInFlight = true;
  try {
    if (!client) {
      const c = newClient();
      try {
        await c.connect();
      } catch (e) {
        throttledRetryLog(`选主连接建立失败：${e instanceof Error ? e.message : String(e)}，${config.leaderRetryMs}ms 后重试`);
        c.removeAllListeners();
        void c.end().catch(() => undefined); // 未建连时 end 为立即 noop；半建连死 socket 强制断开
        scheduleRetry();
        return;
      }
      client = c;
    }
    attempts++;
    const r = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', ['heideng-leader']);
    const locked = Boolean((r.rows[0] as { locked?: boolean } | undefined)?.locked);
    if (locked) {
      becomeLeader();
    } else {
      throttledRetryLog(`未获得领导权，${config.leaderRetryMs}ms 后重试（累计 ${attempts} 次）`);
      scheduleRetry();
    }
  } catch (e) {
    // 非 leader 的查询失败（连接中途断开等）：销毁重建，按周期重试
    throttledRetryLog(`竞选查询失败：${e instanceof Error ? e.message : String(e)}，${config.leaderRetryMs}ms 后重试`);
    destroyClient();
    scheduleRetry();
  } finally {
    attemptInFlight = false;
  }
}

/**
 * 启动选主（仅 on 模式由 index.ts 调用；幂等：重复调用 no-op）。
 * hooks.onAcquire：获主回调（background-gate.onAcquire）；hooks.onLose：失主回调（同步停表）。
 */
export function startLeaderElection(h: Hooks): void {
  if (started || config.leaderElection === 'off') return;
  started = true;
  stopping = false;
  hooks = h;
  lastChangeReason = REASON_INITIAL;
  lastChangeAt = nowIso();
  void attempt();
}

/** 优雅停机：停重试/探活 timer → 失主回调（若在任）→ 销毁专用连接（锁随会话结束释放）。off/未启动 no-op。 */
export async function stopLeaderElection(): Promise<void> {
  if (!started) return;
  stopping = true;
  started = false;
  if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
  if (probeTimer) { clearInterval(probeTimer); probeTimer = null; }
  if (leader) {
    leader = false;
    since = null;
    lastChangeAt = nowIso();
    lastChangeReason = REASON_SHUTDOWN;
    try {
      hooks?.onLose(REASON_SHUTDOWN);
    } catch { /* 停机路径已有兜底 stop */ }
  }
  const c = client;
  client = null;
  if (c) {
    c.removeAllListeners();
    // 2s 兜底防半开连接悬挂（end 对死 socket/在途查询本就会强制断开；此处仅防极端等待）
    await Promise.race([
      c.end().catch(() => undefined),
      new Promise<void>(r => { const t = setTimeout(r, 2000); t.unref?.(); }),
    ]);
  }
  console.log('[leader-election] 进程停机，释放选主连接（咨询锁随会话结束自动释放）');
}

/** 只读状态快照（诊断端点/单测用；off 模式返回 enabled:false 的固定形状，设计 §6.1） */
export function getLeaderElectionStatus(): LeaderElectionStatus {
  if (config.leaderElection === 'off') {
    return {
      enabled: false,
      isLeader: true,
      since: null,
      lastChangeAt: null,
      lastChangeReason: REASON_OFF,
      retryMs: config.leaderRetryMs,
      probeMs: config.leaderProbeMs,
      attempts: 0,
    };
  }
  return {
    enabled: true,
    isLeader: leader,
    since,
    lastChangeAt,
    // 尚未启动/尚未切换时回显初始口径（进程启动即处于「未获主」语义，诊断形状确定）
    lastChangeReason: lastChangeReason ?? REASON_INITIAL,
    retryMs: config.leaderRetryMs,
    probeMs: config.leaderProbeMs,
    attempts,
  };
}