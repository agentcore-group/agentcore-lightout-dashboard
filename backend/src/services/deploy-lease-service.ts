import { query, queryOne, withTx } from '../db/pool';
import { AdapterError } from '../domain/ports';

/**
 * 环境部署/验证租约（部署协调 P1 + P2 方案B）：把「同一环境不得并发部署、验证期间不得部署」
 * 从口头约定变成机制。两个环境：
 *  - integration 集成环境：随 main 自动部署（ns heideng）；
 *  - verification 验证环境：保持稳定供 QA 实测（ns heideng-verify），部署须无验证占用。
 * 规则：
 *  - 同一环境同时至多一个生效 deploy 租约（部署串行化）；
 *  - verification 存在生效 verify 租约时禁止 deploy（验证期间环境冻结）；
 *  - 验证环境池（2026-12-21 方案A）：槽位 env 键 verification-N 与 verification 语义镜像、按槽位独立互斥；
 *  - deploy 生效期间禁止新 verify（不得在部署中途开始验证）；verify 租约可多个并行；
 *  - verify 租约仅适用于 verification 环境（集成环境随 main 频繁更新，不承载验证）；
 *  - TTL 过期自动失效（无需清理任务）；同持有者重复 acquire = 续期（心跳）。
 * 生效判定一律以 DB 时间为准（expires_at > NOW()），避免多副本/时钟漂移口径分歧。
 */

export type LeaseEnv = 'integration' | 'verification' | `verification-${number}`;
export type LeasePurpose = 'deploy' | 'verify';

/** 槽位 env 键正则（D1：verification-<1..99>，≤15 字符适配 VARCHAR(16)） */
export const SLOT_ENV_KEY_RE = /^verification-[0-9]{1,2}$/;

/** verification 族判定（D2）：legacy 单验证环境 + 池槽位；纯函数导出供单测与 lease-wait/verify-env 复用 */
export function isVerificationEnv(env: string): boolean {
  return env === 'verification' || SLOT_ENV_KEY_RE.test(env);
}

/** 环境显示标签（D2）：legacy 文案逐字不变（1653 分类器零回归）；槽位 = 验证环境#N */
export function envLabel(env: string): string {
  if (env === 'integration') return '集成环境';
  if (env === 'verification') return '验证环境';
  const m = SLOT_ENV_KEY_RE.exec(env);
  return m ? `验证环境#${env.slice('verification-'.length)}` : env;
}

/** LeaseEnv 全集校验（路由 zod 用，D8）：integration/verification/槽位键 */
export function isLeaseEnv(env: string): env is LeaseEnv {
  return env === 'integration' || isVerificationEnv(env);
}

export interface DeployLeaseDto {
  id: number;
  env: LeaseEnv;
  purpose: LeasePurpose;
  holder: string;
  note: string;
  acquiredAt: string;
  expiresAt: string;
  releasedAt: string | null;
  /** REQ-2026-1681（T1）：最后续租/更新时间（续租为原位更新；释放也会更新该字段） */
  updatedAt: string;
}

interface LeaseRow {
  id: number | string;
  env: string;
  purpose: string;
  holder: string;
  note: string;
  acquired_at: Date | string;
  expires_at: Date | string;
  released_at: Date | string | null;
  updated_at: Date | string;
}

/** 缺省 TTL：部署 30 分钟（覆盖流水线 run + 核验）；验证 2 小时（一轮 QA） */
/** REQ-2026-1681（T2）：导出为 TTL 阈值唯一事实源，历史响应 ttlThresholdMs 直接引用，禁止路由/FE 复制常量 */
export const DEFAULT_TTL_MS: Record<LeasePurpose, number> = { deploy: 30 * 60_000, verify: 2 * 60 * 60_000 };
const MIN_TTL_MS = 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;

/** REQ-2026-1763（D2）：租约冲突结构化信息（抛出时刻权威；与 lease-wait activeConflict 镜像规则同构）。
 *  holder 快照口径与一期一致：verify-freeze 为全部 verify holder 顿号连接（≤64 字符），其余为单占用者；
 *  expiresAt 恒 ISO UTC（verify-freeze 取最晚者，保守口径）；holders 为完整占用者列表（其余型单元素数组）。 */
export interface LeaseConflictInfo {
  conflictType: 'deploy-busy' | 'verify-freeze' | 'deploy-freeze';
  env: LeaseEnv;
  purpose: LeasePurpose;
  holder: string;
  expiresAt: string;
  holders: string[];
}

/** REQ-2026-1763（D2）：继承 AdapterError（IdempotencyConflictError 同款先例）——
 *  逸出到全局处理器仍映射 422（中文 message 逐字不变）；agent 路由专门捕获后返回 additive 结构化 409
 *  （detail='lease_busy' 不变）。参数校验类 AdapterError（空 holder/verify 误用/TTL 非法）不携带 conflict。 */
export class LeaseConflictError extends AdapterError {
  readonly conflict: LeaseConflictInfo;
  constructor(message: string, conflict: LeaseConflictInfo) {
    super(message);
    this.name = 'LeaseConflictError';
    this.conflict = conflict;
  }
}

function toDto(r: LeaseRow): DeployLeaseDto {
  return {
    id: Number(r.id),
    env: r.env as LeaseEnv,
    purpose: r.purpose as LeasePurpose,
    holder: r.holder,
    note: r.note,
    acquiredAt: new Date(r.acquired_at).toISOString(),
    expiresAt: new Date(r.expires_at).toISOString(),
    releasedAt: r.released_at ? new Date(r.released_at).toISOString() : null,
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

function clampTtl(purpose: LeasePurpose, ttlMs?: number): number {
  if (ttlMs == null) return DEFAULT_TTL_MS[purpose];
  if (!Number.isInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
    throw new AdapterError('租约时长须为 1 分钟至 24 小时之间的整数毫秒');
  }
  return ttlMs;
}

function fmtTime(v: Date | string): string {
  return new Date(v).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/** 当前生效租约（released_at IS NULL 且未过期），可按环境过滤 */
export async function listActiveLeases(env?: LeaseEnv): Promise<DeployLeaseDto[]> {
  const rows = await query<LeaseRow>(
    'SELECT * FROM deploy_lease WHERE released_at IS NULL AND expires_at > NOW()'
    + (env ? ' AND env = $1' : '') + ' ORDER BY id',
    env ? [env] : []);
  return rows.map(toDto);
}

/**
 * 获取租约。冲突时抛 AdapterError（422，中文 detail 含占用者与到期时间）。
 * 同环境并发 acquire 经事务级咨询锁串行化，杜绝竞态双租约。
 */
export async function acquireLease(opts: {
  env: LeaseEnv; purpose: LeasePurpose; holder: string; note?: string; ttlMs?: number;
}): Promise<DeployLeaseDto> {
  const { env, purpose } = opts;
  const holder = opts.holder.trim();
  if (!holder) throw new AdapterError('租约持有者标识不能为空');
  if (purpose === 'verify' && !isVerificationEnv(env)) {
    throw new AdapterError('验证租约仅适用于验证环境（verification 或槽位 verification-N）：集成环境随 main 自动部署，不承载验证');
  }
  const ttl = clampTtl(purpose, opts.ttlMs);
  const note = (opts.note ?? '').slice(0, 200);

  return await withTx(async tx => {
    // 同环境 acquire 串行化（事务结束自动释放）
    await tx.exec("SELECT pg_advisory_xact_lock(hashtext('deploy-lease:' || $1))", [env]);
    const active = await tx.query<LeaseRow>(
      'SELECT * FROM deploy_lease WHERE env = $1 AND released_at IS NULL AND expires_at > NOW() ORDER BY id', [env]);

    // 同持有者同用途：续期（心跳），不新建
    const mine = active.find(r => r.holder === holder && r.purpose === purpose);
    if (mine) {
      const rows = await tx.query<LeaseRow>(
        'UPDATE deploy_lease SET expires_at = NOW() + make_interval(secs => $1), note = CASE WHEN $2 = \'\' THEN note ELSE $2 END, updated_at = NOW() WHERE id = $3 RETURNING *',
        [ttl / 1000, note, Number(mine.id)]);
      return toDto(rows[0]);
    }

    if (purpose === 'deploy') {
      const otherDeploy = active.find(r => r.purpose === 'deploy');
      if (otherDeploy) {
        // REQ-2026-1763（D2）：改抛 LeaseConflictError 子类（message 逐字不变），携带抛出时刻结构化冲突
        throw new LeaseConflictError(
          `${envLabel(env)}正在部署（持有者 ${otherDeploy.holder}，租约至 ${fmtTime(otherDeploy.expires_at)}），请等待其释放或过期后再获取`,
          {
            conflictType: 'deploy-busy', env, purpose,
            holder: otherDeploy.holder,
            expiresAt: new Date(otherDeploy.expires_at).toISOString(),
            holders: [otherDeploy.holder],
          });
      }
      if (isVerificationEnv(env)) {
        const verifies = active.filter(r => r.purpose === 'verify');
        if (verifies.length) {
          // 冻结至全部 verify 释放/过期：快照到期取最晚者（与 activeConflict 保守口径一致）
          const latest = verifies.reduce((a, b) => (new Date(a.expires_at).getTime() >= new Date(b.expires_at).getTime() ? a : b));
          throw new LeaseConflictError(
            `${envLabel(env)}有 ${verifies.length} 个验证任务占用（${verifies.map(v => v.holder).join('、')}），验证期间禁止部署；请等待验证完成释放租约`,
            {
              conflictType: 'verify-freeze', env, purpose,
              holder: verifies.map(v => v.holder).join('、').slice(0, 64),
              expiresAt: new Date(latest.expires_at).toISOString(),
              holders: verifies.map(v => v.holder),
            });
        }
      }
    } else {
      const deploying = active.find(r => r.purpose === 'deploy');
      if (deploying) {
        throw new LeaseConflictError(
          `${envLabel(env)}正在部署（持有者 ${deploying.holder}，租约至 ${fmtTime(deploying.expires_at)}），请部署完成后再开始验证`,
          {
            conflictType: 'deploy-freeze', env, purpose,
            holder: deploying.holder,
            expiresAt: new Date(deploying.expires_at).toISOString(),
            holders: [deploying.holder],
          });
      }
    }

    const rows = await tx.query<LeaseRow>(
      'INSERT INTO deploy_lease (env, purpose, holder, note, expires_at) VALUES ($1,$2,$3,$4, NOW() + make_interval(secs => $5)) RETURNING *',
      [env, purpose, holder, note, ttl / 1000]);
    return toDto(rows[0]);
  });
}

// REQ-2026-1653（D4/§4.1）：租约释放监听器——lease-wait-service 模块初始化时注册（var 提升防 TDZ，
// requirement-service 读取器注册同款范式；本模块不反向 import lease-wait-service，零模块环）。
var leaseReleaseListener: ((env: LeaseEnv) => void) | undefined;
export function registerLeaseReleaseListener(fn: (env: LeaseEnv) => void): void {
  leaseReleaseListener = fn;
}

/** 按 id 读取生效租约；不存在/已释放/已过期返回 null */
async function findActive(id: number): Promise<LeaseRow | undefined> {
  const rows = await query<LeaseRow>(
    'SELECT * FROM deploy_lease WHERE id = $1 AND released_at IS NULL AND expires_at > NOW()', [id]);
  return rows[0];
}

/**
 * 释放租约。holder 提供时须匹配（防误释放他人租约）；管理员可省略 holder 强制释放。
 * note 可选：释放时补充结果说明（如部署 commitSha / 流水线 run 号），追加到原 note。
 */
export async function releaseLease(id: number, opts: { holder?: string; note?: string } = {}): Promise<DeployLeaseDto> {
  const row = await findActive(id);
  if (!row) throw new AdapterError('租约不存在或已释放/过期');
  if (opts.holder && row.holder !== opts.holder.trim()) {
    throw new AdapterError(`租约持有者不匹配（当前持有者 ${row.holder}）；如确需强制释放请省略 holder`);
  }
  const extra = (opts.note ?? '').trim();
  const note = extra ? (row.note ? row.note + '；' + extra : extra).slice(0, 200) : row.note;
  const rows = await query<LeaseRow>(
    'UPDATE deploy_lease SET released_at = NOW(), note = $1, updated_at = NOW() WHERE id = $2 RETURNING *',
    [note, id]);
  const dto = toDto(rows[0]);
  // REQ-2026-1653（D4）：释放成功后点火对应环境的等待 sweep（同步点火、监听器内部 void async，
  // 不阻塞释放；监听器异常不影响释放结果——既有函数语义不变）
  try { leaseReleaseListener?.(dto.env); } catch { /* 监听器异常不影响释放 */ }
  return dto;
}

/** 续期（心跳）：延长 expires_at；holder 提供时须匹配 */
export async function extendLease(id: number, opts: { holder?: string; ttlMs?: number } = {}): Promise<DeployLeaseDto> {
  const row = await findActive(id);
  if (!row) throw new AdapterError('租约不存在或已释放/过期');
  if (opts.holder && row.holder !== opts.holder.trim()) {
    throw new AdapterError(`租约持有者不匹配（当前持有者 ${row.holder}）`);
  }
  const ttl = clampTtl(row.purpose as LeasePurpose, opts.ttlMs);
  const rows = await query<LeaseRow>(
    'UPDATE deploy_lease SET expires_at = NOW() + make_interval(secs => $1), updated_at = NOW() WHERE id = $2 RETURNING *',
    [ttl / 1000, id]);
  return toDto(rows[0]);
}

/* ---------- REQ-2026-1681：使用时间轴历史（只读，设计 §2/§4） ----------
 * T1 零 DB 变更：不建事件表，updated_at = 最后一次续租/更新时间（续租为原位更新）。
 * T4 仅 SELECT 零写；模块边界不变——本模块不反向 import lease-wait-service（等待段查询在该模块，路由组装）。 */

/** 历史窗口默认跨度 = 24 小时（设计 §2.3 默认窗口 [NOW()−24h, NOW())） */
export const HISTORY_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;
/** 历史窗口最大跨度 = 31 天（设计 §2.2，防全表扫描；违例 → 400） */
export const HISTORY_MAX_WINDOW_MS = 31 * 24 * 60 * 60_000;
/** 历史条数默认上限（设计 §2.2，分别独立作用于 leases 与 waits） */
export const HISTORY_DEFAULT_LIMIT = 200;
/** 历史条数最大上限（越界 → 400，不静默截断） */
export const HISTORY_MAX_LIMIT = 500;

export type LeaseHistoryState = 'released' | 'ttl_expired' | 'active';

/** leases[] 行（设计 §2.5）：既有 DTO 全字段 + 终态/占用时长/holder 反查结果 */
export interface LeaseHistoryRow extends DeployLeaseDto {
  state: LeaseHistoryState;
  durationMs: number;
  reqCode: string | null;
  reqProjectId: number | null;
  /** REQ-2026-1766（additive）：发布登记（Flow 触发意图）状态；旧响应可能整体缺失本字段（FE 按 unknown 处理）。 */
  flowRegistration?: FlowRegistrationInfo;
}

/** 终态分类（设计 §2.5.1）：released > ttl_expired > active，同一 DB NOW() 快照判定。
 *  expires_at == nowMs 算过期（与 listActiveLeases 的 expires_at > NOW() 生效口径边界一致）。 */
export function classifyLeaseState(
  r: { released_at: Date | string | null; expires_at: Date | string }, nowMs: number,
): LeaseHistoryState {
  if (r.released_at != null) return 'released';
  if (new Date(r.expires_at).getTime() <= nowMs) return 'ttl_expired';
  return 'active';
}

/** 占用时长（设计 §2.5.2，整数毫秒钳制 ≥0）：released→释放时刻；ttl_expired→到期时刻；active→now */
export function leaseDurationMs(
  r: { acquired_at: Date | string; expires_at: Date | string; released_at: Date | string | null },
  state: LeaseHistoryState, nowMs: number,
): number {
  const start = new Date(r.acquired_at).getTime();
  const end = state === 'released' ? new Date(r.released_at as Date | string).getTime()
    : state === 'ttl_expired' ? new Date(r.expires_at).getTime()
      : nowMs;
  return Math.max(0, end - start);
}

/** 长占用判定（设计 §2.5.2/T2）：严格大于该用途默认 TTL；等于阈值不算长占用 */
export function isLongOccupancy(durationMs: number, purpose: LeasePurpose, thresholds: Record<LeasePurpose, number>): boolean {
  return durationMs > thresholds[purpose];
}

/** holder 反查第一步（设计 §2.5.3/T3）：仅剥离末尾一层 -QA 后缀（大小写敏感），不做其他改写；
 *  非编号 holder 原样返回，反查自然不命中 → reqCode/reqProjectId 均 null（不虚构跳转）。 */
export function resolveHolderReqCode(holder: string): string {
  return holder.endsWith('-QA') ? holder.slice(0, -3) : holder;
}

/** 区间重叠（设计 §2.3 半开区间，与 SQL 窗口条件同式）：start < to AND end > from；边界相接不算重叠 */
export function overlapsHistoryWindow(startMs: number, endMs: number, fromMs: number, toMs: number): boolean {
  return startMs < toMs && endMs > fromMs;
}

/** 时间窗解析（设计 §2.3）：to 缺省 = DB NOW() 快照，from 缺省 = to−24h；
 *  合法性（from<to、跨度≤31 天）已由路由 historyQuerySchema superRefine 校验，此处仅解析不重复校验。 */
export function resolveHistoryWindow(q: { from?: string; to?: string }, nowMs: number): { fromMs: number; toMs: number } {
  const toMs = q.to != null ? Date.parse(q.to) : nowMs;
  const fromMs = q.from != null ? Date.parse(q.from) : toMs - HISTORY_DEFAULT_WINDOW_MS;
  return { fromMs, toMs };
}

/** 单时钟快照入口（设计 §2.3）：一次请求一次 SELECT NOW()，窗口/终态分类/durationMs/等待段终点共用 */
export async function dbNowMs(): Promise<number> {
  const r = await queryOne<{ now: Date | string }>('SELECT NOW() AS now');
  return new Date(r!.now).getTime();
}

/** 历史行组装（纯函数，设计 §2.5）：DTO + 终态/时长 + holder 反查命中结果；
 *  未命中（非编号 holder / 需求已删除）→ reqCode/reqProjectId 同 null（T3，不造数）。 */
export function buildLeaseHistoryRow(
  r: LeaseRow, reqHit: { code: string; project_id: number | string } | undefined, nowMs: number,
): LeaseHistoryRow {
  const state = classifyLeaseState(r, nowMs);
  return {
    ...toDto(r),
    state,
    durationMs: leaseDurationMs(r, state, nowMs),
    reqCode: reqHit ? reqHit.code : null,
    reqProjectId: reqHit ? Number(reqHit.project_id) : null,
  };
}

/** 只读历史查询（设计 §4.1/§4.4）：窗口重叠 + env 过滤 + ORDER BY acquired_at DESC, id DESC + LIMIT limit+1 探测截断；
 *  holder 剥离一层 -QA 后去重批量反查 requirement.code（UNIQUE 精确命中）。仅 SELECT，零写。 */
export async function listLeaseHistory(opts: {
  env?: LeaseEnv; fromMs: number; toMs: number; limit: number; nowMs: number;
}): Promise<{ leases: LeaseHistoryRow[]; truncated: boolean }> {
  const { env, fromMs, toMs, limit, nowMs } = opts;
  const rows = await query<LeaseRow>(
    'SELECT * FROM deploy_lease' +
    ' WHERE ($1::text IS NULL OR env = $1)' +
    ' AND acquired_at < $2::timestamptz' +
    ' AND COALESCE(released_at, expires_at) > $3::timestamptz' +
    ' ORDER BY acquired_at DESC, id DESC LIMIT $4',
    [env ?? null, new Date(toMs).toISOString(), new Date(fromMs).toISOString(), limit + 1]);
  const truncated = rows.length > limit;
  const page = rows.slice(0, limit);
  // 批量反查（设计 §2.5.3）：code = ANY($1) 即参数化 IN；无行时不发查询
  const codes = [...new Set(page.map(r => resolveHolderReqCode(r.holder)))];
  const reqByCode = new Map<string, { code: string; project_id: number | string }>();
  if (codes.length) {
    const hits = await query<{ code: string; project_id: number | string }>(
      'SELECT code, project_id FROM requirement WHERE code = ANY($1)', [codes]);
    for (const h of hits) reqByCode.set(h.code, h);
  }
  const leases = page.map(r => buildLeaseHistoryRow(r, reqByCode.get(resolveHolderReqCode(r.holder)), nowMs));
  // REQ-2026-1766（additive）：批量发布登记关联——至多一条查询、与租约条数无关；无 deploy 行不发查询
  await attachFlowRegistration(leases);
  return { leases, truncated };
}

/* ---------- REQ-2026-1766：发布登记（Flow 触发意图）状态关联（additive，契约冻结设计 §2） ----------
 * 关联表 agent_flow_claim（lease_id 主键 → deploy_lease.id，claimed_at 登记时间；init.sql:1807-1811，MR #695 引入）。
 * 只读关联：每 history 请求至多一条批量查询（lease_id = ANY($1)，走主键索引），与租约条数无关；
 * 零新增远程调用、零写副作用、零 schema 变更。登记 = 提交过触发意图，不代表实际触发/成功/失败。 */

/** 发布登记四态（设计 §2.2）：registered=已登记 / none=无登记记录（台账覆盖期内确认）/
 *  notApplicable=验证类租约不适用 / unknown=无法判定（旧数据、槽位 deploy、非租约权威环境）。 */
export type FlowRegistrationState = 'registered' | 'none' | 'notApplicable' | 'unknown';

export interface FlowRegistrationInfo {
  state: FlowRegistrationState;
  /** ISO 8601 UTC（toISOString，毫秒精度）；仅 state='registered' 时非 null，其余恒 null。 */
  claimedAt: string | null;
  /** REQ-2026-1768（additive 可选，与 FE 对齐契约 runId?: string|null）：后端已确认的流水线运行号（字符串形态）。
   *  仅 state='registered' 且台账 state='triggered' 且 run_id 非空时出现；registered 无本键 = 尚未确认
   *  （含 legacy 仅登记/触发结果未知）。其余三态不出现。FE 非空字符串消费，null/缺失/空串/非字符串防御回落「尚未确认」。 */
  runId?: string;
}

/** REQ-2026-1766：登记台账（agent_flow_claim）上线 cutoff。早于此获取的 deploy 租约无 claim 行时
 *  不可判定为「无登记」（台账当时不存在）。证据：MR #695 合入 main 时刻
 *  5ec5c07ca16395b364694f5a742d85a43686a81c（2026-12-27T08:47:27+08:00）。
 *  口径说明：合入≠部署生效，集成环境随 main 自动部署，生效略晚于合入（分钟级）。
 *  如需零误报保守口径，TL 可凭首次包含该合入的发布记录（Flow run + /version commitSha 祖先核对）
 *  把本常量上调到确认生效时刻——单行改动，契约形状与 FE 不受影响。 */
export const CLAIM_LEDGER_SINCE_MS = Date.parse('2026-12-27T00:47:27Z');

/** 发布登记判定（纯函数，设计 §2.3，脱库单测入口）：优先级自上而下恰落一类——
 *  verify → 非权威 → claim 命中（正证据压倒，含 cutoff 前获取但台账上线后登记的租约）→ 槽位 → 旧数据 → none。 */
export function classifyFlowRegistration(
  r: { purpose: LeasePurpose; env: LeaseEnv; acquiredAt: string },
  claimedAt: Date | string | undefined,
  opts: { authoritative: boolean; ledgerSinceMs: number },
): FlowRegistrationInfo {
  if (r.purpose === 'verify') return { state: 'notApplicable', claimedAt: null };
  if (!opts.authoritative) return { state: 'unknown', claimedAt: null };
  if (claimedAt != null) return { state: 'registered', claimedAt: new Date(claimedAt).toISOString() };
  if (SLOT_ENV_KEY_RE.test(r.env)) return { state: 'unknown', claimedAt: null };
  if (Date.parse(r.acquiredAt) < opts.ledgerSinceMs) return { state: 'unknown', claimedAt: null };
  return { state: 'none', claimedAt: null };
}

/** 批量登记关联（设计 §2.3，复刻 holder 批量反查先例）：仅 SELECT；至多一条查询，与租约条数无关；
 *  无 deploy 行不发查询。租约权威 = 集成环境 BFF（DEF-1515-03 先例同款口径）：非租约权威环境
 *  （DEPLOY_ENV=verification）本地库无登记记录来源 → deploy 行恒 unknown，且不发查询。
 *  槽位 deploy 租约的 id 同进批量集合（claim 路径结构性不覆盖槽位，命中不可能但正证据优先规则保持算法单一）。 */
export async function attachFlowRegistration(rows: LeaseHistoryRow[]): Promise<void> {
  const authoritative = process.env.DEPLOY_ENV?.trim() !== 'verification';
  const ids = authoritative ? rows.filter(r => r.purpose === 'deploy').map(r => r.id) : [];
  const claimByLease = new Map<number, { claimed_at: Date | string; run_id: number | string | null; state: string | null }>();
  if (ids.length) {
    // REQ-2026-1768：additive 扩展 run_id/state 两列（仍恰一条批量查询，次数不随租约数增长）
    const hits = await query<{ lease_id: number | string; claimed_at: Date | string; run_id: number | string | null; state: string | null }>(
      'SELECT lease_id, claimed_at, run_id, state FROM agent_flow_claim WHERE lease_id = ANY($1)', [ids]);
    for (const c of hits) claimByLease.set(Number(c.lease_id), { claimed_at: c.claimed_at, run_id: c.run_id, state: c.state });
  }
  for (const r of rows) {
    const hit = claimByLease.get(r.id);
    const info = classifyFlowRegistration(r, hit?.claimed_at,
      { authoritative, ledgerSinceMs: CLAIM_LEDGER_SINCE_MS });
    // REQ-2026-1768：已确认运行号 additive 透出（字符串形态，与 FE 契约对齐；仅 registered + triggered + run_id 非空；不解析备注）
    if (info.state === 'registered' && hit?.state === 'triggered' && hit.run_id != null) {
      info.runId = String(hit.run_id);
    }
    r.flowRegistration = info;
  }
}
