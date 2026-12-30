import pg from 'pg';
import { config } from '../config';
import { AdapterError } from '../domain/ports';

/* ==================== REQ-2026-1743 P1-B：连接等待有界 + 慢查询分级预算 ====================
 * 现状锚点（00-precheck §3）：max 8，无 connectionTimeoutMillis、无 statement_timeout——
 * 池耗尽时请求无限等待、慢查询无上限穿透到请求时延。
 * 治理（全部 env 开关，池构造期取值——改值需重启，回退档 =0 逐字回到改前无界行为）：
 * - HD_DB_CONN_TIMEOUT_MS（缺省 5000，precheck 建议级）：池获取等待上限，超时显式映射
 *   AdapterError DB_POOL_BUSY（422 用户可见中文 + 重试语义，与 team-task 预算同范式）；
 * - HD_DB_STATEMENT_TIMEOUT_MS（缺省 10000）：连接级 statement_timeout（读路径预算档）。
 *   定档依据 be-baseline 冻结 P95：读路径最慢 req-list-full P95≈162ms / queue-list≈106ms /
 *   detail≈80ms——10s ≈ 60× 余量，正常读路径零影响， runaway 查询有界快速失败（57014 →
 *   AdapterError DB_STATEMENT_TIMEOUT）；
 * - HD_DB_TX_STATEMENT_TIMEOUT_MS（缺省 30000）：事务档——withTx BEGIN 后 SET LOCAL 放宽
 *   （多语句派发/收敛事务长于单读），=0 → 不 SET LOCAL（沿用连接级预算）。
 * 错误映射仅新增分类，不改既有非超时错误传播；withTx 提交/回滚语义逐字不变。 */

function envMs(name: string, fallback: number): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}
const connTimeoutMs = envMs('HD_DB_CONN_TIMEOUT_MS', 5000);
const stmtTimeoutMs = envMs('HD_DB_STATEMENT_TIMEOUT_MS', 10000);
const txStmtTimeoutMs = envMs('HD_DB_TX_STATEMENT_TIMEOUT_MS', 30000);

export const pool: pg.Pool = new pg.Pool({
  ...config.db,
  max: 8,
  // 时间戳统一按 UTC 会话解析，与容器 TZ=UTC 约定一致，避免快照时间差 8 小时
  // P1-B：statement_timeout 经启动参数下发（0=不下发，逐字回退）
  options: '-c timezone=UTC' + (stmtTimeoutMs > 0 ? ` -c statement_timeout=${stmtTimeoutMs}` : ''),
  ...(connTimeoutMs > 0 ? { connectionTimeoutMillis: connTimeoutMs } : {}),
});

/** P1-B 显式错误映射：池获取超时 / 语句超时 → AdapterError（422 可重试语义）；其余错误原样上抛 */
function mapDbError(e: unknown): never {
  const msg = (e as Error)?.message ?? '';
  const code = (e as { code?: string })?.code;
  if (/timeout exceeded when trying to connect/i.test(msg)) {
    throw new AdapterError('数据库连接繁忙，请稍后重试', 'DB_POOL_BUSY');
  }
  if (code === '57014' || /canceling statement due to statement timeout/i.test(msg)) {
    throw new AdapterError('数据库查询超时，请稍后重试', 'DB_STATEMENT_TIMEOUT');
  }
  throw e;
}

/** 查询：返回行数组（参数用 $N 占位符） */
export async function query<T = unknown>(sql: string, params?: unknown[]): Promise<T[]> {
  try {
    const r = await pool.query(sql, params);
    return r.rows as T[];
  } catch (e) { mapDbError(e); }
}

/** 查询单行：无结果返回 undefined */
export async function queryOne<T = unknown>(sql: string, params?: unknown[]): Promise<T | undefined> {
  const rows = await query<T>(sql, params);
  return rows[0];
}

/** 写操作：返回受影响行数（等价 MySQL affectedRows；取自增 id 请用 RETURNING + queryOne） */
export async function exec(sql: string, params?: unknown[]): Promise<number> {
  try {
    const r = await pool.query(sql, params);
    return r.rowCount ?? 0;
  } catch (e) { mapDbError(e); }
}

/** REQ-2026-1736（R3）：会话级 advisory lock 临界区（lease-wait-service.ts withQueueCapacityLock 先例同形）。
 *  专用连接 pg_advisory_lock(hashtext(key))，fn 内只做毫秒级 DB 读写（不做上游网络调用），
 *  finally 保证 unlock + release（unlock 失败不抛出：连接异常 release 后 pool 丢弃会话，锁随会话结束自动释放）。
 *  用于跨 Pod 容量治理 + INSERT 临界区串行化（设计 §6）。 */
export async function withAdvisoryLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('SELECT pg_advisory_lock(hashtext($1))', [key]);
    try {
      return await fn();
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

export interface TxQuery {
  query: <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<R[]>;
  queryOne: <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<R | undefined>;
  exec: (sql: string, params?: unknown[]) => Promise<number>;
}

/** 事务包装：fn 内部用 tx 的执行器，正常提交、异常回滚并上抛。
 *  P1-B：BEGIN 后 SET LOCAL statement_timeout 事务档（HD_DB_TX_STATEMENT_TIMEOUT_MS，=0 不 SET）；
 *  SET LOCAL 仅本事务生效，不污染池内会话。提交/回滚/释放语义逐字不变。 */
export async function withTx<T>(fn: (tx: TxQuery) => Promise<T>): Promise<T> {
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (e) { mapDbError(e); }
  try {
    await client.query('BEGIN');
    if (txStmtTimeoutMs > 0) {
      await client.query(`SET LOCAL statement_timeout = ${txStmtTimeoutMs}`);
    }
    const r = await fn({
      query: async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<R[]> =>
        (await client.query<R>(sql, params)).rows as R[],
      queryOne: async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<R | undefined> =>
        (await client.query<R>(sql, params)).rows[0] as R | undefined,
      exec: async (sql: string, params?: unknown[]): Promise<number> =>
        (await client.query(sql, params)).rowCount ?? 0,
    });
    await client.query('COMMIT');
    return r;
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    mapDbError(e);
  } finally {
    client.release();
  }
}