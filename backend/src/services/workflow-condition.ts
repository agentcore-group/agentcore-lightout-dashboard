// REQ-2026-1741 B 组 · condition 自动分支求值器（唯一契约：docs/design/2026-12-25-workflow-mvp-improvements.md §3）。
// 纯函数、零 IO、零副作用（domain/project-context.ts 同先例）：可单测全操作符真值表。
// 封闭操作符集（Q1 已决 A）：eq/neq/in/gt/gte/lt/lte/contains/exists；
//   - 类型不匹配 → 该规则不命中（不抛错）；字符串比较区分大小写、不做归一；
//   - field 为 conclusion 内点路径（仅 [a-zA-Z0-9_.]，深度 ≤5，保存时 zod 校验）；
//   - source 未执行或 conclusion 为 null → 一律按 onMissing 处理（R1-4 必填，缺省转人工）。
// 路由审计形态 {kind:'auto', rule, field, actual, next}（§3.1）由引擎写入 node_run.decision；本模块只产出路由结果。

/** 封闭操作符集（§3.1，Q1 已决 A） */
export const CONDITION_OPS = ['eq', 'neq', 'in', 'gt', 'gte', 'lt', 'lte', 'contains', 'exists'] as const;
export type ConditionOp = typeof CONDITION_OPS[number];

export interface ConditionWhen { field: string; op: ConditionOp; value?: unknown }
export interface ConditionRule { when: ConditionWhen; next: string }

/** condition 节点路由相关字段（结构子集，避免与定义服务循环依赖） */
export interface ConditionRouteInput { rules: ConditionRule[]; default: string; onMissing: string }

/** 路由结果：next 目标节点；ruleIndex 命中规则下标（null=兜底/缺失）；field/actual 命中规则的字段与实际值；
 *  reason rule=命中规则 / default=无命中走兜底 / missing=结论缺失按 onMissing。 */
export interface ConditionRoute {
  next: string;
  ruleIndex: number | null;
  field: string | null;
  actual: unknown;
  reason: 'rule' | 'default' | 'missing';
}

/** field 点路径深度上限（§3.1） */
export const CONDITION_FIELD_MAX_DEPTH = 5;

/** 取 conclusion 内点路径字段值；路径任一段非对象/缺失 → undefined（不抛错）。 */
export function getConclusionField(conclusion: unknown, field: string): unknown {
  if (conclusion == null || typeof conclusion !== 'object') return undefined;
  let cur: unknown = conclusion;
  for (const part of field.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** 值相等（类型敏感）：同值原始类型 ===；null 仅 eq null；数组/对象按 JSON 规范化比对；类型不匹配 → false。 */
function valueEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a == null || b == null) return false;
  const ta = Array.isArray(a) ? 'array' : typeof a;
  const tb = Array.isArray(b) ? 'array' : typeof b;
  if (ta !== tb) return false;
  if (ta === 'array' || ta === 'object') return JSON.stringify(a) === JSON.stringify(b);
  return false;
}

/** 类型是否匹配（neq 要求同类型才谈「不等」；类型不匹配 → 规则不命中）。 */
function typeMatches(a: unknown, b: unknown): boolean {
  if (a == null || b == null) return a === b;
  const ta = Array.isArray(a) ? 'array' : typeof a;
  const tb = Array.isArray(b) ? 'array' : typeof b;
  return ta === tb;
}

function isFiniteNumber(x: unknown): x is number {
  return typeof x === 'number' && Number.isFinite(x);
}

/** 单条规则求值（纯函数）：类型不匹配 → false（不抛错）；字符串区分大小写。 */
export function matchCondition(when: ConditionWhen, conclusion: unknown): boolean {
  const actual = getConclusionField(conclusion, when.field);
  const expected = when.value;
  switch (when.op) {
    case 'exists':
      return actual !== undefined && actual !== null;
    case 'eq':
      return valueEq(actual, expected);
    case 'neq':
      return typeMatches(actual, expected) && !valueEq(actual, expected);
    case 'in':
      return Array.isArray(expected) && expected.some(e => valueEq(actual, e));
    case 'gt':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual > expected;
    case 'gte':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual >= expected;
    case 'lt':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual < expected;
    case 'lte':
      return isFiniteNumber(actual) && isFiniteNumber(expected) && actual <= expected;
    case 'contains':
      if (typeof actual === 'string' && typeof expected === 'string') return actual.includes(expected);
      if (Array.isArray(actual)) return actual.some(e => valueEq(e, expected));
      return false;
    default:
      return false; // 封闭集外的操作符不命中（防御；zod 已拒绝非法 op）
  }
}

/** condition 路由（纯函数）：结论缺失（source 未执行/conclusion null）→ onMissing；
 *  否则顺序求值首个命中规则路由；无命中 → default 兜底。onMissing='default' 走兜底分支，否则为 human_decision 节点 id。 */
export function routeCondition(node: ConditionRouteInput, conclusion: unknown): ConditionRoute {
  if (conclusion == null) {
    const next = node.onMissing === 'default' ? node.default : node.onMissing;
    return { next, ruleIndex: null, field: null, actual: null, reason: 'missing' };
  }
  for (let i = 0; i < node.rules.length; i++) {
    const r = node.rules[i];
    if (matchCondition(r.when, conclusion)) {
      return { next: r.next, ruleIndex: i, field: r.when.field, actual: getConclusionField(conclusion, r.when.field), reason: 'rule' };
    }
  }
  return { next: node.default, ruleIndex: null, field: null, actual: null, reason: 'default' };
}

/* ---------------- 取值枚举契约（§3.1 R1） ---------------- */

/** 字面量规范化为展示串（字符串原样；数字/布尔 JSON；数组/对象 JSON）。 */
function literalText(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** 汇总图中所有 condition 规则对同一 source 同一 field 的 eq/in 字面量 → 允许取值集合（保序去重）。
 *  返回 Map<source, Map<field, string[]>>。仅 eq/in 生成枚举；exists/contains/数值比较不生成。 */
export function collectConditionEnums(
  graph: { nodes?: Record<string, { type: string; source?: string; rules?: ConditionRule[] }> } | null | undefined,
): Map<string, Map<string, string[]>> {
  const out = new Map<string, Map<string, string[]>>();
  for (const n of Object.values(graph?.nodes ?? {})) {
    if (n.type !== 'condition' || !n.source) continue;
    for (const r of n.rules ?? []) {
      const { field, op, value } = r.when;
      const literals: unknown[] = op === 'eq' ? [value] : (op === 'in' && Array.isArray(value)) ? value : [];
      if (!literals.length) continue;
      if (!out.has(n.source)) out.set(n.source, new Map());
      const byField = out.get(n.source)!;
      if (!byField.has(field)) byField.set(field, []);
      const arr = byField.get(field)!;
      for (const v of literals) {
        const t = literalText(v);
        if (!arr.includes(t)) arr.push(t);
      }
    }
  }
  return out;
}

/** 来源节点输出契约段的枚举行（例：「recommendation 的取值必须是以下之一：team1 | team2」）。
 *  写入来源 agent 节点输出契约段（引擎 buildWorkflowExtra 调用）；无 eq/in 枚举 → 空数组。 */
export function conditionEnumLines(
  graph: { nodes?: Record<string, { type: string; source?: string; rules?: ConditionRule[] }> } | null | undefined,
  sourceId: string,
): string[] {
  const byField = collectConditionEnums(graph).get(sourceId);
  if (!byField) return [];
  const lines: string[] = [];
  for (const [field, values] of byField) {
    if (values.length) lines.push(`「${field}」的取值必须是以下之一：${values.join(' | ')}`);
  }
  return lines;
}

/** 保存时提示（§3.1）：condition 规则对某字段只用 exists/contains/数值比较（无 eq/in 字面量）→ 不生成枚举，给出提示。
 *  返回提示串数组（警告不阻断保存）。 */
export function conditionEnumWarnings(
  graph: { nodes?: Record<string, { type: string; name?: string; source?: string; rules?: ConditionRule[] }> } | null | undefined,
): string[] {
  const enums = collectConditionEnums(graph);
  const warnings: string[] = [];
  const seen = new Set<string>();
  for (const [id, n] of Object.entries(graph?.nodes ?? {})) {
    if (n.type !== 'condition' || !n.source) continue;
    for (const r of n.rules ?? []) {
      const { field, op } = r.when;
      const hasEnum = enums.get(n.source)?.get(field)?.length;
      if (!hasEnum && !seen.has(n.source + ':' + field)) {
        seen.add(n.source + ':' + field);
        warnings.push(`条件节点「${id}」对来源「${n.source}」的字段「${field}」仅用 ${op} 等非枚举比较，未生成取值枚举契约（Agent 自由生成该字段，路由可能不命中）`);
      }
    }
  }
  return warnings;
}