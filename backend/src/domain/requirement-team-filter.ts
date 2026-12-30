/**
 * REQ-2026-1568（设计 §2.5 U1 / §3.2）：需求列表「执行团队」筛选纯函数——零 DB 依赖（U1 测试缝隙）。
 * buildTeamPredicate：构造 team 谓词 SQL 片段与参数（trim 后空 → null，零 push 零追加 → 缺省 SQL 与改前逐字节一致，AC-01；
 * 'unassigned' → 双 NOT EXISTS 零参数；命名团队 → 双 EXISTS 单参数，同一 $N 两处引用）。
 * mergeTeamOptions：执行/队列历史 team_name 合并去重升序（normName 同口径剔 null/空串/纯空白）。
 * 行/分页 COUNT/兼容 COUNT 共享同一 whereSql 与 params（COUNT 仅 slice 掉 LIMIT）；EXISTS 非 JOIN 零行倍增（U5）。
 */

/** 保留字面量：未分配团队（设计 §3.6 D4——真实团队恰名 unassigned 时保留语义优先，无转义） */
export const TEAM_UNASSIGNED = 'unassigned';

export interface TeamPredicate {
  sql: string;
  params: string[];
}

/** 名称归一与 requirement-service normName 同口径（设计 §2.3）：null/空串/纯空白 → null；非空原样返回（不 trim 改写） */
const normName = (v: string | null | undefined): string | null => (v && v.trim() ? v : null);

/**
 * 构造执行团队谓词（设计 §3.2 冻结形）。paramIndex = 调用方 params 尾后一号（$N 动态编号延续）。
 * 命名团队：历史执行（channel='team'，全部 outcome 含 cancelled/failed）OR 当前队列行同名；
 * unassigned：无任何团队执行历史（NULL legacy 不算已分配）AND 无命名团队队列行（NULL/空串不算已分配）。
 */
export function buildTeamPredicate(team: string, paramIndex: number): TeamPredicate | null {
  const name = (team ?? '').trim();
  if (!name) return null;
  if (name === TEAM_UNASSIGNED) {
    return {
      sql: `(NOT EXISTS (SELECT 1 FROM requirement_execution e
              WHERE e.requirement_id = r.id AND e.channel = 'team')
 AND NOT EXISTS (SELECT 1 FROM requirement_queue q
              WHERE q.project_id = r.project_id AND q.requirement_id = r.id
                AND q.team_name IS NOT NULL AND q.team_name <> ''))`,
      params: [],
    };
  }
  return {
    sql: `(EXISTS (SELECT 1 FROM requirement_execution e
          WHERE e.requirement_id = r.id AND e.channel = 'team' AND e.team_name = $${paramIndex})
 OR EXISTS (SELECT 1 FROM requirement_queue q
          WHERE q.project_id = r.project_id AND q.requirement_id = r.id AND q.team_name = $${paramIndex}))`,
    params: [name],
  };
}

/**
 * 团队选项合并（设计 §2.3/§3.3）：两源 DISTINCT team_name → 剔 null/空串/纯空白 → 按名称精确去重 →
 * 名称升序（UTF-16 码元序 .sort()，百行级无性能问题）。不 join project_agent_team（从未执行的导入团队不出现，AC-02）。
 */
export function mergeTeamOptions(
  execNames: Array<string | null>,
  queueNames: Array<string | null>,
): string[] {
  const set = new Set<string>();
  for (const v of [...execNames, ...queueNames]) {
    const n = normName(v);
    if (n) set.add(n);
  }
  return [...set].sort();
}