// 《mcp-host-in-dashboard》D4：宿主内与 agent-review 共用 BFF 的只读连接池（backend/src/db/read-only-pool.ts），
// 不再要求注入 DB_* 环境变量（连接参数来自 BFF 自身的数据库配置）。
// 两道只读守卫（应用层单条 SELECT / WITH…SELECT 校验 + 会话级只读事务）、返回结构与错误码逐字保留；
// 独立部署形态的原实现（自建 pg 连接池）见 mcp/heideng-inspect/src/db.js。
import { assertReadOnlySql, queryReadOnlyDetailed, stripSqlComments } from '../../db/read-only-pool';
import { InspectError } from './errors.js';

export { stripSqlComments, assertReadOnlySql };

/** 服务端的行数硬上限（原实现读 DB_MAX_ROWS，缺省 200）与语句超时（原实现读 DB_STATEMENT_TIMEOUT_MS，缺省 15000ms） */
function readLimits(env) {
  const cap = Number.parseInt(String(env.DB_MAX_ROWS || '200'), 10);
  const timeout = Number.parseInt(String(env.DB_STATEMENT_TIMEOUT_MS || '15000'), 10);
  return {
    cap: Number.isInteger(cap) && cap > 0 ? cap : 200,
    statementTimeoutMs: Number.isInteger(timeout) && timeout > 0 ? timeout : 15000,
  };
}

/** 执行只读查询：BEGIN READ ONLY → query → ROLLBACK。行数截断保护，绝不回显凭证。 */
export async function queryDb(args, options = {}) {
  const { cap, statementTimeoutMs } = readLimits(options.env || {});
  try {
    return await queryReadOnlyDetailed(
      { sql: args.sql, maxRows: args.maxRows },
      { cap, statementTimeoutMs },
    );
  } catch (error) {
    if (error instanceof InspectError) throw error;
    const code = typeof error?.pgCode === 'string' ? error.pgCode : '';
    throw new InspectError(`查询失败：${error?.message || error}`, code === '25006' ? 'READ_ONLY_VIOLATION' : 'QUERY_FAILED');
  }
}
