import { resolve } from 'node:path';

/** 环境配置集中读取（node --env-file-if-exists=.env 注入） */
function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`缺少必需环境变量 ${name}（参考 backend/.env.example）`);
  return v;
}

/** 复盘超时硬上限（毫秒）= 30 分钟（REQ-2026-1439）：路由 zod max 与 service 封顶共用同一常量，杜绝口径漂移 */
export const REVIEW_TIMEOUT_MAX_MS = 1_800_000;
/** env REVIEW_TIMEOUT_MS 的 clamp 下限（毫秒）= 1 分钟：防止误配过短导致复盘必败 */
export const REVIEW_TIMEOUT_MIN_MS = 60_000;

/** 复盘缺省超时（毫秒）：env REVIEW_TIMEOUT_MS 可配（模块加载时读一次，改 env 需重启生效）。
 *  缺失/非法（parseInt 得 NaN）→ 缺省 30 分钟；合法整数 → clamp 到 [60000, 1800000]。 */
function resolveReviewTimeoutMs(): number {
  const raw = Number.parseInt(String(process.env.REVIEW_TIMEOUT_MS ?? ''), 10);
  if (!Number.isFinite(raw)) return REVIEW_TIMEOUT_MAX_MS;
  return Math.min(Math.max(raw, REVIEW_TIMEOUT_MIN_MS), REVIEW_TIMEOUT_MAX_MS);
}

function intEnv(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** 带 clamp 的毫秒 env（REQ-2026-1734）：缺失/非法/非正回落缺省；合法值 clamp 到 [min, max]（intEnv 同口径加上下限） */
function clampMsEnv(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/** 带 clamp 的整数 env（REQ-2026-1767）：缺失/非法回落缺省；合法值 clamp 到 [min, max]（允许 0，与 intEnv 非正回落不同） */
function clampIntEnv(name: string, fallback: number, min: number, max: number): number {
  const n = Number(process.env[name]);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

/** REQ-2026-1735：心跳超时阈值——clamp [1000,600000] 且生效值 ≥ 3×心跳周期（N=3 硬下限，
 *  配置不足自动抬升 + 中文 warn，不静默不启动失败；设计 §4.2「阈值 > 周期 × N」契约） */
function resolveHeartbeatTimeoutMs(): number {
  const interval = clampMsEnv('HD_HEARTBEAT_INTERVAL_MS', 15_000, 1_000, 60_000);
  const raw = clampMsEnv('HD_HEARTBEAT_TIMEOUT_MS', 90_000, 1_000, 600_000);
  const min = 3 * interval;
  if (raw < min) {
    console.warn(`[recovery] HD_HEARTBEAT_TIMEOUT_MS=${raw} 低于 3×心跳周期（${min}ms），已自动抬升`);
    return min;
  }
  return raw;
}

/** REQ-2026-1735：codegraph 锁残留判定阈值——clamp [1000,600000] 且生效值 ≥ 3×touch 周期（同形硬下限，设计 §6.1） */
function resolveLockStaleMs(): number {
  const touch = clampMsEnv('CODEGRAPH_LOCK_TOUCH_MS', 15_000, 1_000, 60_000);
  const raw = clampMsEnv('CODEGRAPH_LOCK_STALE_MS', 120_000, 1_000, 600_000);
  const min = 3 * touch;
  if (raw < min) {
    console.warn(`[recovery] CODEGRAPH_LOCK_STALE_MS=${raw} 低于 3×touch 周期（${min}ms），已自动抬升`);
    return min;
  }
  return raw;
}

/** 子路径部署前缀规范化（REQ-2026-1519）：缺省空 = 根路径部署（行为与改前完全一致）；
 *  非空必须以 / 开头、不带尾斜杠，允许多段（如 /apps/lightout），段字符集 [A-Za-z0-9._~-]，
 *  大小写原样保留（路径大小写敏感）。非法值启动即抛（模块加载 → main().catch → exit(1)，
 *  与 SECRET_MASTER_KEY 缺失同先例）。注意 '/' 命中尾斜杠规则亦非法——根路径部署请留空，
 *  报错信息已明示，不做静默归一。 */
function resolveBasePath(): string {
  const raw = (process.env.BASE_PATH ?? '').trim();
  if (raw === '') return '';
  if (!/^\/[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*$/.test(raw)) {
    throw new Error(`BASE_PATH 非法：「${raw}」。必须以 / 开头且不带尾斜杠（如 /lightout）；根路径部署请留空或不设置 BASE_PATH`);
  }
  return raw;
}

/** REQ-2026-1781：过程事件保留天数——显式 0 = 不清理；缺失/非法/负数回落缺省（0 是合法值，不能复用 intEnv 的「非正回落」口径） */
function resolveAgentTaskEventRetentionDays(fallback: number): number {
  const raw = Number(process.env.AGENT_TASK_EVENT_RETENTION_DAYS);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : fallback;
}

export const config = {
  port: Number(process.env.PORT || 8080),
  /** 子路径部署前缀（REQ-2026-1519）：'' = 根路径；'/lightout' 等 = 页面/API/version/静态统一挂前缀下，
   *  /healthz 保留根级（探针不迁移）。契约见 resolveBasePath；设计 docs/design/2026-12-15-base-path-subpath-deploy.md */
  basePath: resolveBasePath(),
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 5433),
    user: process.env.DB_USER || 'heideng',
    password: process.env.DB_PASSWORD || 'heideng-dev-pwd',
    database: process.env.DB_NAME || 'heideng',
  },
  /** AES-256-GCM 主密钥（hex，64 字符）。生产应换 KMS 信封加密 */
  secretMasterKeyHex: required('SECRET_MASTER_KEY'),

  /** 首启动播种的管理员账号（app_user 为空时创建） */
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin123',

  /** 复盘缺省超时（毫秒，REQ-2026-1439）：env REVIEW_TIMEOUT_MS 可配，clamp [60000, 1800000]，缺省 1800000（30 分钟） */
  reviewTimeoutMs: resolveReviewTimeoutMs(),

  /* ---------- REQ-2026-1785（产线效能 be-al）：AgentLoop 异步评估配置 ---------- */
  /** 效能评估智能体约定名（从实例快照按名字定位，禁止硬编码 agentId；沿用 locateReviewer 式前置校验）。
   *  缺省复用平台既有独立只读分析智能体 agent-reviewer；env EFFICIENCY_AL_AGENT_NAME 可指向专用评估智能体。 */
  efficiencyAlAgentName: process.env.EFFICIENCY_AL_AGENT_NAME || 'agent-reviewer',
  /** 效能评估缺省超时（毫秒）：env EFFICIENCY_AL_TIMEOUT_MS 可配，clamp [60000, 1800000]，缺省复用复盘超时口径 */
  efficiencyAlTimeoutMs: (() => {
    const raw = Number.parseInt(String(process.env.EFFICIENCY_AL_TIMEOUT_MS ?? ''), 10);
    if (!Number.isFinite(raw)) return resolveReviewTimeoutMs();
    return Math.min(Math.max(raw, REVIEW_TIMEOUT_MIN_MS), REVIEW_TIMEOUT_MAX_MS);
  })(),

  /** 优雅停机排水预算（毫秒，部署协调 P1）：SIGTERM 后等待在途 AG-UI 任务收尾落库的上限。
   *  必须小于 K8s terminationGracePeriodSeconds（manifests 设 120s），缺省 100s；env SHUTDOWN_DRAIN_MS 可配 */
  shutdownDrainMs: intEnv('SHUTDOWN_DRAIN_MS', 100_000),

  /** 代码图谱工作区：按项目存放已绑定代码库的浅克隆与 codegraph 索引（容器内需可写卷） */
  codegraphWorkspaceDir: process.env.CODEGRAPH_WORKSPACE_DIR || resolve(__dirname, '../data/codegraph'),
  /** 需求队列每个项目同时执行（sent）的团队任务上限，依赖就绪的条目按顺序在此额度内并行派发 */
  queueMaxParallelDefault: intEnv('QUEUE_MAX_PARALLEL', 3),
  /** 定期检查已绑定代码库远端是否有新提交并增量更新索引的间隔 */
  codeIndexRefreshIntervalMs: intEnv('CODE_INDEX_REFRESH_INTERVAL_MS', 10 * 60_000),
  /** 需求完成（代码合入）后延迟更新索引，给远端推送/合并留出时间 */
  codeIndexCompletionDelayMs: intEnv('CODE_INDEX_COMPLETION_DELAY_MS', 60_000),
  /** 单条依赖分析后台任务的整体收敛上限（毫秒）：超时仍未收敛 → 自动收敛 failed（防 analyzing 孤儿永久停留）。
   *  须大于 ensureIndexForAnalysis 的索引等待上限（180s）+ codegraph 查询超时（60s），缺省 5 分钟。 */
  dependencyAnalysisTimeoutMs: clampMsEnv('DEPENDENCY_ANALYSIS_TIMEOUT_MS', 5 * 60_000, 30_000, 30 * 60_000),
  /** SLS 网络模式（REQ-2026-1546 设计 §2.1.5）：intranet（缺省，集群内内网 endpoint）| public（本地开发覆盖）。
   *  env SLS_NETWORK 仅显式 'public' 生效，其余值一律回落 intranet（TL 定夺：集群内使用内网 endpoint） */
  slsNetwork: (process.env.SLS_NETWORK === 'public' ? 'public' : 'intranet') as 'public' | 'intranet',

  /** 静态资源缓存模式（REQ-2026-1747 BE-1，设计 docs/design/2026-12-26-req-2026-1747/design.md §6）：
   *  immutable（缺省）= assets/* 一年长缓存 + immutable（配合 FE 内容哈希 ?v= URL，内容变→哈希变→URL 变→旧条目自然作废），
   *  其余（index.html 等）no-cache 重验证（部署后首次导航即取新入口/新引用）；
   *  legacy = 恢复改前缺省 public, max-age=0 协商行为（L1 配置级回退档，重启生效）。
   *  env HD_STATIC_CACHE_MODE 仅显式 'legacy' 生效，其余值一律回落 immutable（同 slsNetwork 先例） */
  staticCacheMode: (process.env.HD_STATIC_CACHE_MODE === 'legacy' ? 'legacy' : 'immutable') as 'legacy' | 'immutable',

  /* ---------- REQ-2026-1657：代码知识库增量同步（设计 §4.1，env 可配） ---------- */
  /** 同步 poller tick 间隔（毫秒）：触发→开始 ≤ tick + 入队延迟 ≪ 60s（AC-1） */
  kbSyncTickMs: intEnv('KB_SYNC_TICK_MS', 15_000),
  /** 连续失败自动重试上限：达到后停止自动重试，页面告警等待人工「重试」 */
  kbSyncMaxAttempts: intEnv('KB_SYNC_MAX_ATTEMPTS', 5),
  /** 失败退避基数（毫秒）：next_retry = min(base × 2^(attempts-1), cap) */
  kbSyncBackoffBaseMs: intEnv('KB_SYNC_BACKOFF_BASE_MS', 30_000),
  /** 失败退避封顶（毫秒）= 30 分钟 */
  kbSyncBackoffCapMs: intEnv('KB_SYNC_BACKOFF_CAP_MS', 30 * 60_000),
  /** 单文件发布预算（毫秒）：真实通道 Begin+PUT+Complete+轮询总预算（设计值，联调后校准） */
  kbSyncFileBudgetMs: intEnv('KB_SYNC_FILE_BUDGET_MS', 90_000),
  /** 每日低峰校准窗口（UTC 小时 'start-end' 含起不含止）：缺省 18-21 = 北京 02:00-05:00（容器 TZ=UTC） */
  kbSyncCalibrationWindowUtc: process.env.KB_SYNC_CALIBRATION_WINDOW_UTC || '18-21',

  /* ---------- REQ-2026-1734：多副本安全 R1 后台作业 PostgreSQL 选主单活 ----------
   * 设计 docs/design/2026-12-27-req-2026-1734-leader-election.md §4（env 开关契约）。
   * 模块加载读一次，改 env 需重启生效（与既有 env 同口径）。 */
  /** 选主开关：仅字面 'off' 关闭（逐字回落「无条件启动」现状，单副本回退档）；
   *  其余值（含未设置）一律 'on'（MCP_HOST_RESTORE / staticCacheMode 先例同形） */
  leaderElection: (process.env.LEADER_ELECTION === 'off' ? 'off' : 'on') as 'off' | 'on',
  /** 未获主重试周期（毫秒）：clamp [1000, 60000]，缺省 5000（生产建议 5–10s；下限 1000 供隔离夹具加速接管计时） */
  leaderRetryMs: clampMsEnv('LEADER_ELECTION_RETRY_MS', 5_000, 1_000, 60_000),
  /** 持主探活周期（毫秒）：clamp [1000, 60000]，缺省 10000；探活失败/连接断开立即失主停表 */
  leaderProbeMs: clampMsEnv('LEADER_ELECTION_PROBE_MS', 10_000, 1_000, 60_000),

  /* ---------- REQ-2026-1735：多副本安全 R2 恢复链 Pod 化（owner_pod + 心跳） ----------
   * 设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §9（env 开关契约）。
   * 模块加载读一次，改 env 需重启生效（与既有 env 同口径）。 */
  /** R2 回退开关：仅字面 'off' 关闭（逐字回落旧全局收敛：recover* 无条件 UPDATE、claim 不写归属/心跳、
   *  心跳不启动、锁清理无条件删、无排水自收敛、无周期 sweep）；其余值（含未设置）一律 on（LEADER_ELECTION 先例同形） */
  recoveryPodAware: process.env.HD_RECOVERY_POD_AWARE !== 'off',
  /** 执行期心跳周期（毫秒）：clamp [1000, 60000]，缺省 15000（下限 1000 供隔离夹具加速） */
  heartbeatIntervalMs: clampMsEnv('HD_HEARTBEAT_INTERVAL_MS', 15_000, 1_000, 60_000),
  /** 心跳超时阈值（毫秒）：clamp [1000, 600000] 且 ≥ 3×周期（不足自动抬升 + warn）；缺省 90000 = 6×15s */
  heartbeatTimeoutMs: resolveHeartbeatTimeoutMs(),
  /** codegraph worker 锁 sidecar touch 周期（毫秒）：clamp [1000, 60000]，缺省 15000 */
  codegraphLockTouchMs: clampMsEnv('CODEGRAPH_LOCK_TOUCH_MS', 15_000, 1_000, 60_000),
  /** codegraph 锁残留判定阈值（毫秒）：clamp [1000, 600000] 且 ≥ 3×touch（不足自动抬升 + warn）；缺省 120000 */
  codegraphLockStaleMs: resolveLockStaleMs(),

  /* ---------- REQ-2026-1736：多副本安全 R3 三类异步状态外置到 DB ----------
   * 设计 docs/design/2026-12-27-req-2026-1736-async-state-db.md §4.3（env 回退开关契约）。
   * 模块加载读一次，改 env 需重启生效（与既有 env 同口径）。 */
  /** R3 回退开关：仅字面 'off' 关闭（逐字回落「草稿/一键创建/assist 会话纯内存态」现状，零 DB 读写、
   *  三新表恒空、心跳/收敛/purge 对三新表 no-op）；其余值（含未设置）一律 on（LEADER_ELECTION / HD_RECOVERY_POD_AWARE 先例同形）。
   *  on 模式依赖 R2（HD_RECOVERY_POD_AWARE）提供心跳/收敛；推荐三开关同 on（多副本）或同 off（单实例回退）。 */
  asyncStateDb: process.env.HD_ASYNC_STATE_DB !== 'off',

  /* ---------- REQ-2026-1737：多副本安全 R4 跨 Pod 幂等与互斥守卫 ----------
   * 设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §3.3/§11（env 回退开关契约）。
   * 模块加载读一次，改 env 需重启生效（与既有 env 同口径）。 */
  /** R4 回退开关：仅字面 'off' 关闭（逐字回落进程内状态现状：观测/收敛/去重 Map、原 SQL、原 occurredAt、
   *  原 check-then-set、原本地单飞；新表恒空、新列恒 NULL、心跳追加项/水合/TTL 清扫 no-op）；
   *  其余值（含未设置）一律 on（LEADER_ELECTION / HD_RECOVERY_POD_AWARE / HD_ASYNC_STATE_DB 先例同形）。
   *  与 R1/R2/R3 开关正交，四者解析与语义互不改动；单实例 on 与现状等价（设计 §11.2 逐契约论证）；
   *  推荐多副本同 on、单实例回退同 off。 */
  crossPodGuards: process.env.HD_CROSS_POD_GUARDS !== 'off',
  /** R4 契约 2：条目级监控领取 stale TTL（缺省 90s = 6× 心跳周期 15s；崩溃残留领取到期可他 Pod 重领）。
   *  夹具加速档经 env 调低（clamp 10s–600s，设计 §12.2）；读时 clamp、模块加载定型。 */
  monitorClaimTtlMs: clampMsEnv('HD_MONITOR_CLAIM_TTL_MS', 90_000, 10_000, 600_000),
  /** R4 契约 4：依赖分析领取 stale 阈值（毫秒，§7.1）：clamp [1000, 3600000]，缺省 900000 = 15min
   *  （≫ 单条分析上界 180s；崩溃残留 analyzing 超龄后可重领；下限 1000 供隔离夹具加速） */
  depClaimStaleMs: clampMsEnv('HD_DEP_CLAIM_STALE_MS', 15 * 60_000, 1_000, 3_600_000),
  /** R4 契约 4：用量采集领取 stale 阈值（毫秒，§7.2）：clamp [1000, 3600000]，缺省 600000 = 10min
   *  （≫ 单行预算 120s；usage_collect_at 6h 退避语义不动） */
  usageClaimStaleMs: clampMsEnv('HD_USAGE_CLAIM_STALE_MS', 10 * 60_000, 1_000, 3_600_000),
  /** R4 契约 4：用量回填 running 标记 stale 阈值（毫秒，§7.3）：clamp [1000, 7200000]，缺省 1200000 = 20min
   *  （> 回填总预算 15min：崩溃残留 running 超龄后他 Pod/重启可重领） */
  usageBackfillStaleMs: clampMsEnv('HD_USAGE_BACKFILL_STALE_MS', 20 * 60_000, 1_000, 7_200_000),
  /** R4 契约 5：索引刷新领取心跳 stale 阈值（毫秒，§8.2）：clamp [1000, 1800000]，缺省 180000 = 3min
   *  （= 12× 缺省心跳周期 15s；崩溃 → 超龄后他 Pod 可重领） */
  indexRefreshStaleMs: clampMsEnv('HD_INDEX_REFRESH_STALE_MS', 3 * 60_000, 1_000, 1_800_000),

  /* ---------- REQ-2026-1781：单兵任务 AG-UI 过程事件落库 ----------
   * 设计 docs/design/2026-12-28-req-2026-1781-solo-agent-transcript.md §2.4/§2.7（env 开关契约）。
   * 模块加载读一次，改 env 需重启生效（与既有 env 同口径）。 */
  /** 采集回退档：仅字面 'off' 关闭（过程事件不落库，回放弹窗只显示请求与回复）；其余值（含未设置）一律采集 */
  agentTaskEventCapture: process.env.AGENT_TASK_EVENT_CAPTURE !== 'off',
  /** 单个任务最多落库的事件行数（增量事件已合并计行）；超出丢弃并在 HD_OVERFLOW 行记录丢弃数 */
  agentTaskEventMaxRows: intEnv('AGENT_TASK_EVENT_MAX_ROWS', 5000),
  /** 单条事件落库体积上限（字符数，脱敏后 JSON）：超出只保留 preview 前缀并标记 hdTruncated */
  agentTaskEventMaxBytes: intEnv('AGENT_TASK_EVENT_MAX_BYTES', 20_000),
  /** 过程事件保留天数：过期行由事件轮询周期清理；显式 0 = 不清理；缺失/非法/负数回落 30 */
  agentTaskEventRetentionDays: resolveAgentTaskEventRetentionDays(30),

  /* ---------- REQ-2026-1767：复盘重启中断恢复（设计 §2.8，env 可配） ---------- */
  /** 恢复驱动器总开关：仅字面 off 关闭（驱动器 no-op，threadId 仍生成落库）；
   *  HD_RECOVERY_POD_AWARE=off 时恢复亦整体 no-op（off 回退档逐字现状） */
  reviewRecovery: process.env.HD_REVIEW_RECOVERY !== 'off',
  /** 本行恢复查询尝试上限（claim 原子 +1，防查询段崩溃循环）：clamp [1, 5]，缺省 2 */
  reviewRecoverQueryMax: clampIntEnv('HD_REVIEW_RECOVER_QUERY_MAX', 2, 1, 5),
  /** lineage 自动重跑上限（继承 +1，防重跑链延伸；0 = 只找回不重跑）：clamp [0, 5]，缺省 2 */
  reviewAutoRerunMax: clampIntEnv('HD_REVIEW_AUTO_RERUN_MAX', 2, 0, 5),
  /** 恢复查询限时（毫秒）：clamp [10000, 600000]，缺省 120000（长报告逐字回放保真未验证，可调） */
  reviewRecoverQueryTimeoutMs: clampMsEnv('HD_REVIEW_RECOVER_QUERY_TIMEOUT_MS', 120_000, 10_000, 600_000),
};
