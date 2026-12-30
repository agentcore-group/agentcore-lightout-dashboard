import pg from 'pg';
import { config } from '../config';

/**
 * MCP 只读连接池（《mcp-host-in-dashboard》§4 / D5）：独立于主连接池的小容量只读通道，
 * 供进程内 MCP 的数据库证据查询使用（agent-review 的 query_dashboard_db；后续 heideng-inspect 接入时复用本模块）。
 *
 * 两道只读守卫，与 mcp/heideng-inspect/src/db.js 同款：
 *   ① 应用层 assertReadOnlySql：仅允许单条 SELECT / WITH…SELECT；
 *   ② 会话级 default_transaction_read_only=on：第一道被绕过时（如数据修改型 CTE），由 Postgres 拒绝写入与 DDL。
 *
 * 与 Python 版 query_dashboard_db 的一处有意差异：Python 把查询结果全部取回内存后再截断到 maxRows，
 * 在 BFF 进程内这会让一条宽查询吃掉整个 dashboard 的内存；这里改为把原查询包成子查询并加 LIMIT，
 * 最多取回 maxRows + 1 行。返回结构 { columns, rows, rowCount } 与 Python 一致（rowCount 仍为总行数）。
 */
const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
/** 单次最多返回的行数上限（Python 版未设上限；进程内托管需要兜底） */
const MAX_ROWS_CAP = 1000;

let cachedPool: pg.Pool | null = null;

function readOnlyPool(): pg.Pool {
  if (!cachedPool) {
    cachedPool = new pg.Pool({
      ...config.db,
      max: 3,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 8000,
      // 会话级只读 + 语句超时；时间戳按 UTC 会话解析（与主连接池一致）
      options: `-c default_transaction_read_only=on -c statement_timeout=${DEFAULT_STATEMENT_TIMEOUT_MS} -c timezone=UTC`,
    });
    cachedPool.on('error', () => { /* 空闲连接异常只影响该连接，由 pg 自动回收；不向调用方抛未捕获异常 */ });
  }
  return cachedPool;
}

/** 关闭只读连接池（宿主停止该服务或进程优雅停机时调用） */
export async function endReadOnlyPool(): Promise<void> {
  const pool = cachedPool;
  cachedPool = null;
  if (pool) await pool.end().catch(() => { /* 尽力而为 */ });
}

/** 去掉 SQL 注释（行注释与块注释）。简化版：不处理字符串字面量内的伪注释。 */
export function stripSqlComments(sql: string): string {
  return String(sql || '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
}

/**
 * 只读守卫（第一道）：仅允许单条 SELECT / WITH…SELECT，返回去掉注释与末尾分号后的语句。
 * 真正的硬保证是只读事务（第二道）——数据修改型 CTE 等会被 Postgres 拒绝。
 */
export function assertReadOnlySql(sql: string): string {
  const cleaned = stripSqlComments(sql).trim();
  if (!cleaned) throw new Error('SQL 为空。');
  const withoutTrailing = cleaned.replace(/;+\s*$/, '');
  if (withoutTrailing.includes(';')) {
    throw new Error('仅允许单条语句，检测到多语句（;）。');
  }
  if (!/^(SELECT|WITH)\b/i.test(withoutTrailing)) {
    throw new Error('只读模式仅允许 SELECT / WITH…SELECT 查询。');
  }
  return withoutTrailing;
}

export interface ReadOnlyQueryResult {
  /** 列名（按查询返回顺序） */
  columns: string[];
  /** 最多 maxRows 行，每行为按列顺序排列的数组 */
  rows: unknown[][];
  /** 查询命中的总行数（截断前） */
  rowCount: number;
}

/** 查询失败：pgCode 为 Postgres 的 SQLSTATE（只读事务拒绝写入为 25006，语句超时为 57014） */
class ReadOnlyQueryError extends Error {
  constructor(message: string, public readonly pgCode: string) {
    super(message);
  }
}

/**
 * 只读查询的内部实现：校验 → BEGIN READ ONLY → 取回至多 limit + 1 行 → ROLLBACK。
 * maxRows 夹取到 [1, 1000]；statementTimeoutMs 缺省沿用连接池的语句超时。失败抛 ReadOnlyQueryError，
 * 错误消息不回显 SQL 之外的敏感信息（凭证仅用于建连，不在任何消息中出现）。
 */
async function runReadOnlyQuery(
  sql: string, limit: number, statementTimeoutMs?: number,
): Promise<{ columns: string[]; objectRows: Record<string, unknown>[]; rowCount: number; truncated: boolean }> {
  const statement = assertReadOnlySql(sql);
  const client = await readOnlyPool().connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    if (statementTimeoutMs !== undefined) {
      // SET 不接受绑定参数；set_config(..., true) 等价于事务内的 SET LOCAL
      await client.query("SELECT set_config('statement_timeout', $1, true)", [String(Math.max(1, Math.trunc(statementTimeoutMs)))]);
    }
    // limit + 1：多取一行用于判断是否截断；limit 是夹取后的整数，直接拼入 SQL
    const result = await client.query<Record<string, unknown>>(`SELECT * FROM (${statement}) AS _hd_readonly LIMIT ${limit + 1}`);
    let rowCount = result.rowCount ?? 0;
    if (rowCount > limit) {
      // 截断时补一次总数，保持 rowCount = 命中总行数的语义（与 Python 版一致）
      const counted = await client.query<{ n: string }>(`SELECT count(*) AS n FROM (${statement}) AS _hd_readonly`);
      rowCount = Number(counted.rows[0]?.n ?? limit + 1);
    }
    await client.query('ROLLBACK');
    const columns = (result.fields ?? []).map(f => f.name);
    const truncated = rowCount > limit;
    return { columns, objectRows: truncated ? result.rows.slice(0, limit) : result.rows, rowCount, truncated };
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    const err = e as { code?: string; message?: string };
    throw new ReadOnlyQueryError(err.message ?? String(e), String(err.code ?? ''));
  } finally {
    client.release();
  }
}

function clipRows(maxRows: number): number {
  return Number.isFinite(maxRows) ? Math.min(Math.max(Math.trunc(maxRows), 1), MAX_ROWS_CAP) : MAX_ROWS_CAP;
}

/**
 * 执行只读查询（行数组形态）：BEGIN READ ONLY → 取回至多 maxRows + 1 行 → ROLLBACK。
 * 只读事务拒绝写入与语句超时给出可读的中文提示，其余失败为「查询失败：…」。
 */
export async function queryReadOnly(sql: string, maxRows: number, statementTimeoutMs?: number): Promise<ReadOnlyQueryResult> {
  const limit = clipRows(maxRows);
  const timeout = statementTimeoutMs ?? DEFAULT_STATEMENT_TIMEOUT_MS;
  try {
    const r = await runReadOnlyQuery(sql, limit, statementTimeoutMs);
    return { columns: r.columns, rows: r.objectRows.map(row => r.columns.map(c => row[c])), rowCount: r.rowCount };
  } catch (e) {
    if (e instanceof ReadOnlyQueryError && e.pgCode === '25006') throw new Error('只读事务拒绝写操作：该数据源仅允许 SELECT 查询');
    if (e instanceof ReadOnlyQueryError && e.pgCode === '57014') throw new Error(`查询超时（超过 ${timeout}ms）：请缩小查询范围或增加过滤条件后重试`);
    throw new Error(`查询失败：${(e as Error).message}`);
  }
}

export interface ReadOnlyDetailedResult {
  success: true;
  /** 命中的总行数（截断前） */
  rowCount: number;
  /** 实际返回的行数 */
  returnedRows: number;
  truncated: boolean;
  /** 列名 */
  fields: string[];
  /** 行对象（键为列名） */
  rows: Array<Record<string, unknown>>;
}

/**
 * 只读查询（行列对象形态，供迁入的 heideng-inspect 使用）：返回结构与其独立部署时的 query_db 工具逐字段相同。
 * cap 为服务端的行数硬上限（入参 maxRows 只能在 1..cap 内生效，缺省 200）；失败抛出的错误带 Postgres 错误码 pgCode，
 * 由调用方按原口径翻译为「只读事务拒绝写入」或「查询失败」。
 */
export async function queryReadOnlyDetailed(
  args: { sql: string; maxRows?: number },
  opts: { cap?: number; statementTimeoutMs?: number } = {},
): Promise<ReadOnlyDetailedResult> {
  const cap = Number.isInteger(opts.cap) && (opts.cap as number) > 0 ? Math.min(opts.cap as number, MAX_ROWS_CAP) : 200;
  const requested = Number.isInteger(args.maxRows) && (args.maxRows as number) > 0
    ? Math.min(args.maxRows as number, cap) : cap;
  const r = await runReadOnlyQuery(args.sql, requested, opts.statementTimeoutMs);
  return {
    success: true,
    rowCount: r.rowCount,
    returnedRows: r.objectRows.length,
    truncated: r.truncated,
    fields: r.columns,
    rows: r.objectRows,
  };
}
