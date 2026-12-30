/**
 * REQ-2026-1682（实施规格 §1/§3.1.2/§3.1.3）：需求列表个人视图筛选/排序纯函数——零 DB 依赖。
 * 镜像 requirement-team-filter.ts 范式：缺省 → 零 push / 默认排序逐字返回 → 缺省 SQL 与改前逐字节一致。
 * - buildOwnerPredicate：「待我处理」owner=me 谓词（LOWER(TRIM(r.owner)) = LOWER(会话username)，
 *   与 JOIN_REQ_OWNER 同式；只引用 r.owner，无需 JOIN，行/COUNT/GROUP BY 同式可用）。
 * - buildStalledPredicate：「长期未推进」谓词（非终态六态 AND updated_at 严格早于 NOW()-N 天；
 *   非终态复用 INFLIGHT_STATUSES 唯一口径常量，禁止另写字面量——常量注释明令；
 *   REQ-2026-1723 阶段二 B2：常量下沉 domain/requirement-status，本文件不再反向 import services）。
 * - buildSortClause：排序白名单 SQL 映射（6 列 × asc/desc；稳定次序键 r.id DESC 恒追加；
 *   sentAt NULLS LAST 升/降序均是；status 按工作流序 REQ_SORT_STATUS_ORDER，cancelled 殿后）。
 * 语义留痕（规格 §1.3/§2.3）：updated_at 随一切写操作刷新，stalled 口径 =「最近 N 天无任何变化」；
 * exec/耗时/tokens 为派生聚合值、updated_at 非可见列，均不入排序白名单（防范围蔓延）。
 */
import { INFLIGHT_STATUSES } from './requirement-status';

export interface ViewPredicate {
  sql: string;
  params: unknown[];
}

/** owner=me 谓词（规格 §3.1.2 冻结形：仅 owner 匹配片段；「待我处理」的未终态约束由服务层
 *  以 INFLIGHT_STATUSES 同式 ANY 片段追加，规格 §1.2/§3.1.5）。paramIndex = 调用方 params 尾后一号（$N 动态编号延续）。
 *  username 由路由从会话注入（不接受客户端传入任意用户名）；username 侧无需 TRIM 的依据见
 *  requirement-service JOIN_REQ_OWNER 注释（USERNAME_SCHEMA 禁空白 + uniq_user_username 建在 LOWER(username)）。 */
export function buildOwnerPredicate(username: string, paramIndex: number): ViewPredicate {
  return {
    sql: `LOWER(TRIM(r.owner)) = LOWER($${paramIndex})`,
    params: [username],
  };
}

/** 长期未推进谓词（规格 §3.1.2 冻结形）：非终态六态 + updated_at 严格早于阈值（恰等于阈值时刻不命中）。
 *  make_interval(days => $n) 参数化无注入面；DB 时钟 UTC 权威（AGENTS.md）。params 顺序 = [六态常量, N]。 */
export function buildStalledPredicate(days: number, paramIndex: number): ViewPredicate {
  return {
    sql: `r.status = ANY($${paramIndex}::varchar[]) AND r.updated_at < NOW() - make_interval(days => $${paramIndex + 1})`,
    params: [INFLIGHT_STATUSES, days],
  };
}

/** 排序白名单列（规格 §3.1.3 定稿 6 列；表头展示键 → 主查询列映射见 SORT_EXPR） */
export const REQ_SORT_COLUMNS = ['id', 'title', 'status', 'owner', 'source', 'sentAt'] as const;
export type ReqSortColumn = (typeof REQ_SORT_COLUMNS)[number];
export type ReqSortDirection = 'asc' | 'desc';

/** status 排序工作流序（规格 §3.1.3：cancelled 殿后；注意与 STATUS_LABEL 对象键序不同——后者 done 在第 4 位是展示序） */
export const REQ_SORT_STATUS_ORDER = ['review', 'sent', 'designing', 'dev', 'test', 'deploy', 'done', 'cancelled']; // REQ-2026-1740：online 并入 done（八态工作流序）

/** 解析 sort 参数 `<col>:<dir>`（白名单精确匹配，大小写敏感）；非法列/方向/格式 → null（路由 zod 据此 400） */
export function parseSortParam(value: string): { col: ReqSortColumn; dir: ReqSortDirection } | null {
  const m = /^([A-Za-z]+):(asc|desc)$/.exec(value ?? '');
  if (!m) return null;
  if (!(REQ_SORT_COLUMNS as readonly string[]).includes(m[1])) return null;
  return { col: m[1] as ReqSortColumn, dir: m[2] as ReqSortDirection };
}

/** 白名单列 → SQL 表达式（规格 §3.1.3 冻结映射）：
 *  id=编号序（code 由序列按创建序生成，r.id 序=编号序）；owner 与负责人列展示口径一致（1556 姓名优先、原值兜底）；
 *  status=array_position 工作流序；sentAt=始/终/耗时间列主字段（未发送行恒殿后）。 */
const SORT_EXPR: Record<ReqSortColumn, string> = {
  id: 'r.id',
  title: 'r.title',
  status: `array_position(ARRAY[${REQ_SORT_STATUS_ORDER.map(s => `'${s}'`).join(',')}]::varchar[], r.status)`,
  owner: `LOWER(COALESCE(NULLIF(au.display_name,''), r.owner))`,
  source: 'r.source',
  sentAt: 'r.sent_at',
};

/** 构造 ORDER BY 子句（含前导空格，调用点直接拼接）：
 *  缺省/非法 → ' ORDER BY r.id DESC'（与改前逐字一致，零回归）；
 *  命中 → ' ORDER BY <expr> <ASC|DESC>[ NULLS LAST], r.id DESC'（稳定次序键恒追加，分页确定性）。
 *  路由 zod 已保证入参合法，此处对非法值防御性回落默认排序（不抛错）。 */
export function buildSortClause(sort: string | undefined): string {
  const parsed = sort ? parseSortParam(sort) : null;
  if (!parsed) return ' ORDER BY r.id DESC';
  const dir = parsed.dir === 'asc' ? 'ASC' : 'DESC';
  // sentAt 可空（未发送）：升/降序均 NULLS LAST；其余白名单列恒非 NULL（CHECK/NOT NULL/COALESCE 保证）
  const nulls = parsed.col === 'sentAt' ? ' NULLS LAST' : '';
  return ` ORDER BY ${SORT_EXPR[parsed.col]} ${dir}${nulls}, r.id DESC`;
}