// REQ-2026-1785（产线效能 be-al）：AL 段只读映射 + 评估结果解析（叶子模块，避免 be-data↔be-al 循环依赖）。
// be-data analysis 的 al 段经 getAlSection 接入真实状态（ready/running/failed/none）；
// be-al 评估执行经 parseAlResult 解析智能体返回的结构化围栏块。
// 纪律：缺失/无评估 → none 占位 + 降级披露，绝不伪造 AL 成功；事实与推断经 basis 分标。

import { queryOne } from '../../db/pool';
import type { EfficiencyAlSection, EfficiencyEvidenceRef } from './contract';
import { AL_PLACEHOLDER_NOTE } from './contract';

/** efficiency_al_run 表行（BIGINT 经 node-postgres 运行时为 string，消费点 Number() 收敛） */
export interface AlRunRow {
  id: number;
  project_id: number;
  requirement_id: number;
  requirement_code: string;
  scope_g: 'round' | 'task';
  round_no: number | null;
  attempt_no: number | null;
  team_task_id: string | null;
  fingerprint: string;
  sample_digest: string;
  status: 'running' | 'success' | 'failed';
  run_id: string | null;
  agent_task_id: number | null;
  thread_id: string | null;
  instance: string | null;
  agent_id: string | null;
  agent_name: string | null;
  explanation: string | null;
  suggestions: AlSuggestion[];
  step_notes: AlStepNote[];
  evidence_refs: EfficiencyEvidenceRef[];
  sample: unknown;
  error: string | null;
  retry_count: number;
  evaluated_at: string | null;
  created_at: string;
  updated_at: string;
}

/** AL 优化建议（对象/动作/验证指标，事实与推断分标） */
export interface AlSuggestion {
  target: string;
  action: string;
  metric: string;
  basis: 'evidence' | 'inference';
  refs: EfficiencyEvidenceRef[];
}

/** 步骤级业务解释（业务动作/疑点/原因） */
export interface AlStepNote {
  subtaskId: string | null;
  stepName: string | null;
  businessAction: string | null;
  doubt: string | null;
  cause: string | null;
  basis: 'evidence' | 'inference';
  refs: EfficiencyEvidenceRef[];
}

const iso = (v: string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

/** AL 占位（无评估/未接入）：status none + 降级披露，绝不伪造成功 */
export function alPlaceholder(note?: string): EfficiencyAlSection {
  return {
    status: 'none', runId: null, evaluatedAt: null, explanation: null,
    suggestions: [], degraded: true, notes: [note ?? AL_PLACEHOLDER_NOTE],
  };
}

/** 读最新 AL 运行映射 al 段（scope.taskId 精确匹配；无运行 → none 占位）。
 *  runId = 运行行 id（触发即返回的稳定标识，供轮询/回溯）；AG-UI run_id 经 evidenceRefs 回溯。 */
export async function getAlSection(
  requirementId: number, scope: { taskId: string | null; roundNo?: number | null; attempt?: number | null },
): Promise<EfficiencyAlSection> {
  if (!scope.taskId) return alPlaceholder('该粒度尚无执行任务：无 AL 评估样本（不造数）');
  const row = await queryOne<AlRunRow>(
    'SELECT * FROM efficiency_al_run WHERE requirement_id = $1 AND team_task_id = $2 ORDER BY id DESC LIMIT 1',
    [requirementId, scope.taskId]);
  if (!row) return alPlaceholder('暂无 AL 评估记录：可点击「评估」触发异步评估（打开页面不自动重复评估）');
  const runId = String(row.id);
  const refs: EfficiencyEvidenceRef[] = Array.isArray(row.evidence_refs) ? row.evidence_refs : [];
  if (row.status === 'success') {
    return {
      status: 'ready', runId, evaluatedAt: iso(row.evaluated_at),
      explanation: row.explanation ?? null,
      suggestions: Array.isArray(row.suggestions) ? row.suggestions : [],
      degraded: false,
      notes: row.explanation ? [] : ['评估成功但未产出业务解释（智能体返回为空）：显未知，不造数'],
    };
  }
  if (row.status === 'running') {
    return {
      status: 'running', runId, evaluatedAt: null, explanation: null,
      suggestions: [], degraded: false, notes: ['AL 评估进行中（异步，不阻塞研发派单）：完成后刷新可见'],
    };
  }
  return {
    status: 'failed', runId, evaluatedAt: iso(row.evaluated_at), explanation: null,
    suggestions: [], degraded: true,
    notes: [`AL 评估失败：${row.error ?? '未知错误'}（可重试，重试成功复用去重结果）`],
  };
}

/* ---------------- 评估结果解析（结构化围栏块 heideng-al-result） ---------------- */

export interface ParsedAlResult {
  explanation: string | null;
  suggestions: AlSuggestion[];
  stepNotes: AlStepNote[];
  evidenceRefs: EfficiencyEvidenceRef[];
  /** 解析降级注记（无围栏/形状非法时如实披露，不造数） */
  notes: string[];
}

const BASIS = new Set(['evidence', 'inference']);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 4000) : null);
const basisOf = (v: unknown): 'evidence' | 'inference' => (BASIS.has(String(v)) ? (v as 'evidence' | 'inference') : 'inference');

function refsOf(v: unknown): EfficiencyEvidenceRef[] {
  if (!Array.isArray(v)) return [];
  const out: EfficiencyEvidenceRef[] = [];
  for (const r of v.slice(0, 20)) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    out.push({
      kind: typeof o.kind === 'string' ? (o.kind as EfficiencyEvidenceRef['kind']) : 'task-event',
      id: str(o.id), at: str(o.at), note: str(o.note),
    });
  }
  return out;
}

/** 从智能体返回文本解析 heideng-al-result 围栏 JSON；无围栏 → explanation 回落原文（截断）+ 降级注记。
 *  纯函数：任何解析失败绝不抛出、绝不伪造结构化结论。 */
export function parseAlResult(text: string | null | undefined): ParsedAlResult {
  const notes: string[] = [];
  const raw = (text ?? '').trim();
  if (!raw) return { explanation: null, suggestions: [], stepNotes: [], evidenceRefs: [], notes: ['智能体返回为空：业务解释未知（不造数）'] };
  const m = /```heideng-al-result\s*([\s\S]*?)```/.exec(raw);
  if (!m) {
    notes.push('智能体未按 heideng-al-result 结构化围栏输出：业务解释回落原文摘要，优化建议未知（不造数）');
    return { explanation: raw.slice(0, 8000), suggestions: [], stepNotes: [], evidenceRefs: [], notes };
  }
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(m[1].trim()) as Record<string, unknown>;
  } catch {
    notes.push('heideng-al-result 围栏 JSON 解析失败：业务解释回落原文摘要（不造数）');
    return { explanation: raw.slice(0, 8000), suggestions: [], stepNotes: [], evidenceRefs: [], notes };
  }
  const explanation = str(obj.explanation);
  const suggestions: AlSuggestion[] = [];
  if (Array.isArray(obj.suggestions)) {
    for (const s of obj.suggestions.slice(0, 50)) {
      if (!s || typeof s !== 'object') continue;
      const o = s as Record<string, unknown>;
      const target = str(o.target); const action = str(o.action); const metric = str(o.metric);
      if (!target && !action) continue;
      suggestions.push({ target: target ?? '未知', action: action ?? '未知', metric: metric ?? '未知', basis: basisOf(o.basis), refs: refsOf(o.refs) });
    }
  }
  const stepNotes: AlStepNote[] = [];
  if (Array.isArray(obj.steps)) {
    for (const s of obj.steps.slice(0, 200)) {
      if (!s || typeof s !== 'object') continue;
      const o = s as Record<string, unknown>;
      stepNotes.push({
        subtaskId: str(o.subtaskId), stepName: str(o.stepName),
        businessAction: str(o.businessAction), doubt: str(o.doubt), cause: str(o.cause),
        basis: basisOf(o.basis), refs: refsOf(o.refs),
      });
    }
  }
  const evidenceRefs = refsOf(obj.evidenceRefs);
  if (!explanation) notes.push('评估结果缺业务解释字段：显未知（不造数）');
  return { explanation, suggestions, stepNotes, evidenceRefs, notes };
}