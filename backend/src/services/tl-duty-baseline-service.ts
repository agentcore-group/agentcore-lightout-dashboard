/**
 * REQ-2026-1774（产线观测 E05）：TL 职责基线服务（设计 docs/design/2026-12-28-req-2026-1774-tl-duty-baseline.md §1/§3/§5）。
 *
 * 职责基线按「项目 × 团队」版本递增维护（只增不改不删）；八类职责固定含「未知」，
 * 每版携带规则版本（行为→职责映射规则版本 TL_DUTY_RULE_VERSION）。
 * unknown 恒落库且 enabled 恒 false（未知不是应然职责，仅分类兜底桶）。
 * 并发撞唯一键重试一次取 max+1，再撞 → AdapterError（422 用户可见）。
 * UTC；UPSERT/UPDATE 显式 updated_at；凭证零接触（本服务只读写基线表）。
 */
import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';

/* ---------------- 八类职责（冻结） ---------------- */

export const DUTY_CATEGORIES = [
  'intent', 'dispatch', 'code_reading', 'tech_review', 'compile_test', 'env_debug', 'delivery_summary', 'unknown',
] as const;
export type DutyCategory = typeof DUTY_CATEGORIES[number];

export const DUTY_LABELS: Record<DutyCategory, string> = {
  intent: '意图理解',
  dispatch: '派单协调',
  code_reading: '代码阅读',
  tech_review: '技术评审',
  compile_test: '编译测试',
  env_debug: '环境排障',
  delivery_summary: '交付总结',
  unknown: '未知',
};

/** 行为→职责映射规则版本（提示与基线共同携带；规则变更时递增） */
export const TL_DUTY_RULE_VERSION = 'e05-r1';

export function isDutyCategory(v: unknown): v is DutyCategory {
  return typeof v === 'string' && (DUTY_CATEGORIES as readonly string[]).includes(v);
}

/* ---------------- DTO ---------------- */

export interface DutyEntry { category: DutyCategory; label: string; enabled: boolean; note: string | null }
export interface BaselineDto {
  id: number;
  projectId: number;
  teamId: string;
  version: number;
  ruleVersion: string;
  duties: DutyEntry[];
  note: string | null;
  createdBy: string | null;
  createdAt: string;
}

interface BaselineRow {
  id: number; project_id: number; team_id: string; version: number; rule_version: string;
  duties: Record<string, { enabled?: boolean; note?: string }>;
  note: string | null; created_by: string | null; created_at: Date;
}

const BASELINE_COLS = 'id, project_id, team_id, version, rule_version, duties, note, created_by, created_at';

function toDto(r: BaselineRow): BaselineDto {
  const duties: DutyEntry[] = DUTY_CATEGORIES.map(c => ({
    category: c,
    label: DUTY_LABELS[c],
    enabled: c === 'unknown' ? false : r.duties?.[c]?.enabled === true,
    note: typeof r.duties?.[c]?.note === 'string' && r.duties[c].note !== '' ? r.duties[c].note! : null,
  }));
  return {
    id: Number(r.id), projectId: Number(r.project_id), teamId: r.team_id, version: Number(r.version),
    ruleVersion: r.rule_version, duties, note: r.note ?? null, createdBy: r.created_by ?? null,
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
  };
}

/* ---------------- 读 ---------------- */

/** 最新基线版本；无基线 → null（无基线团队只展示行为、不出提示） */
export async function getLatestBaseline(projectId: number, teamId: string): Promise<BaselineDto | null> {
  const row = await queryOne<BaselineRow>(
    `SELECT ${BASELINE_COLS} FROM tl_duty_baseline WHERE project_id = $1 AND team_id = $2 ORDER BY version DESC LIMIT 1`,
    [projectId, teamId]);
  return row ? toDto(row) : null;
}

export async function listBaselineVersions(projectId: number, teamId: string): Promise<BaselineDto[]> {
  const rows = await query<BaselineRow>(
    `SELECT ${BASELINE_COLS} FROM tl_duty_baseline WHERE project_id = $1 AND team_id = $2 ORDER BY version DESC`,
    [projectId, teamId]);
  return rows.map(toDto);
}

/* ---------------- 写（新版本） ---------------- */

export interface DutyInput { category: DutyCategory; enabled: boolean; note?: string | null }

/** 校验八类全量各恰一次；unknown.enabled 必 false（路由 zod 之外的服务层双保险） */
export function validateDutyInputs(duties: DutyInput[]): void {
  if (!Array.isArray(duties) || duties.length !== DUTY_CATEGORIES.length) {
    throw new AdapterError('职责基线须包含全部八类职责（含「未知」）各恰一次');
  }
  const seen = new Set<string>();
  for (const d of duties) {
    if (!isDutyCategory(d.category)) throw new AdapterError(`未知职责类别：${String(d.category)}`);
    if (seen.has(d.category)) throw new AdapterError(`职责类别重复：${d.category}`);
    seen.add(d.category);
    if (typeof d.enabled !== 'boolean') throw new AdapterError(`职责 ${d.category} 的 enabled 须为布尔值`);
    if (d.category === 'unknown' && d.enabled !== false) {
      throw new AdapterError('「未知」不是应然职责，enabled 必须为 false');
    }
  }
}

/** 新建基线版本（max+1）；并发撞唯一键重试一次，再撞 → 422。返回新版本 DTO。 */
export async function createBaselineVersion(
  projectId: number, teamId: string, duties: DutyInput[], note: string | null, createdBy: string | null,
): Promise<BaselineDto> {
  validateDutyInputs(duties);
  const payload: Record<string, { enabled: boolean; note?: string }> = {};
  for (const c of DUTY_CATEGORIES) {
    const d = duties.find(x => x.category === c)!;
    payload[c] = c === 'unknown'
      ? { enabled: false }
      : { enabled: d.enabled === true, ...(typeof d.note === 'string' && d.note.trim() !== '' ? { note: d.note.trim().slice(0, 500) } : {}) };
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const max = await queryOne<{ v: number }>(
      'SELECT COALESCE(MAX(version), 0) AS v FROM tl_duty_baseline WHERE project_id = $1 AND team_id = $2',
      [projectId, teamId]);
    const version = Number(max?.v ?? 0) + 1;
    try {
      const row = await queryOne<BaselineRow>(
        `INSERT INTO tl_duty_baseline (project_id, team_id, version, rule_version, duties, note, created_by, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, NOW(), NOW())
         RETURNING ${BASELINE_COLS}`,
        [projectId, teamId, version, TL_DUTY_RULE_VERSION, JSON.stringify(payload), note?.trim().slice(0, 1000) || null, createdBy]);
      if (!row) throw new AdapterError('职责基线写入失败：未返回记录');
      return toDto(row);
    } catch (e) {
      // 唯一键冲突（并发同版本）→ 重试一次取最新 max+1；其余错误原样上抛
      const msg = e instanceof Error ? e.message : String(e);
      if (attempt === 0 && /uniq_tl_duty_baseline|duplicate key/i.test(msg)) continue;
      throw e;
    }
  }
  throw new AdapterError('职责基线版本并发冲突：请稍后重试');
}

/** 基线应然职责集合（enabled=true 的类别；unknown 永不入集合） */
export function enabledDutiesOf(baseline: BaselineDto): Set<DutyCategory> {
  return new Set(baseline.duties.filter(d => d.enabled && d.category !== 'unknown').map(d => d.category));
}

