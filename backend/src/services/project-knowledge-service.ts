import { query, queryOne, exec } from '../db/pool';
import { htmlToText } from './html-text';

/**
 * 项目上下文包 P3（docs/design/2026-12-19-project-context-pack.md §4.1/§4.2/§4.3）：交付知识台账。
 * append-only；完成收敛时确定性提取入账（幂等，不经 LLM，D8）；复盘结论仅人工确认入账（origin='review'）。
 * 交付入账失败仅 log，绝不抛出——不影响需求完成收敛（AC-P3-04）。
 */

export interface KnowledgeFile { path: string; score?: number }

export interface KnowledgeDto {
  id: number;
  reqCode: string;
  title: string;
  origin: string;
  files: KnowledgeFile[];
  outcome: string;
  createdAt: string;
}

interface KnowledgeRow {
  id: number; project_id: number; req_code: string; title: string; origin: string;
  files: KnowledgeFile[] | null; outcome: string; created_at: Date | string;
}

function toDto(r: KnowledgeRow): KnowledgeDto {
  return {
    id: Number(r.id), reqCode: r.req_code, title: r.title, origin: r.origin,
    files: r.files ?? [], outcome: r.outcome,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** 交付入账（幂等：同 project+req_code+origin='delivery' 已存在 → 跳过）；绝不抛出 */
export async function appendDeliveryKnowledge(
  projectId: number, reqCode: string, title: string, files: KnowledgeFile[], outcome: string,
): Promise<boolean> {
  try {
    const existing = await queryOne<{ id: number }>(
      "SELECT id FROM project_knowledge WHERE project_id = $1 AND req_code = $2 AND origin = 'delivery' LIMIT 1",
      [projectId, reqCode]);
    if (existing) return false;
    await exec(
      "INSERT INTO project_knowledge (project_id, req_code, title, origin, files, outcome) VALUES ($1,$2,$3,'delivery',$4::jsonb,$5)",
      [projectId, reqCode, String(title).slice(0, 200), JSON.stringify((files ?? []).slice(0, 5)), String(outcome).slice(0, 400)]);
    return true;
  } catch (e) {
    console.error('[project-knowledge] 交付入账失败（不影响收敛）：' + (e instanceof Error ? e.message : String(e)).slice(0, 200));
    return false;
  }
}

/** 完成收敛接线入口（finishCompleted single / confirmRequirementDone multi 共用）：
 *  outcome 取结果正文头部 htmlToText ≤200 字（comparison 结构化载荷无单一 summary 字段，
 *  采用设计 §4.2 缺省口径）；multi 确认无 results 时用 fallbackOutcome（轮次 result_summary/确认备注）。
 *  files = 条目 footprint top5。全程兜底，绝不抛出。 */
export async function appendDeliveryKnowledgeFromEntry(
  entry: { project_id: number | string; requirement_id: number | string; footprint?: { files?: KnowledgeFile[] } | null },
  results?: Array<{ summary?: string | null }>,
  fallbackOutcome?: string,
): Promise<void> {
  try {
    const req = await queryOne<{ code: string; title: string }>(
      'SELECT code, title FROM requirement WHERE id = $1', [Number(entry.requirement_id)]);
    if (!req) return;
    const first = (results ?? []).find(r => r.summary)?.summary ?? '';
    const outcome = (htmlToText(first) || fallbackOutcome || '').slice(0, 200);
    await appendDeliveryKnowledge(Number(entry.project_id), req.code, req.title, entry.footprint?.files ?? [], outcome);
  } catch {
    /* appendDeliveryKnowledge 内部已兜底；此处双保险（查询失败等） */
  }
}

/** 人工入账（复盘沉淀 origin='review' / 手工 'manual'）：失败抛出由路由统一处理 */
export async function addKnowledge(
  projectId: number, input: { title: string; outcome: string; reqCode?: string }, origin: 'review' | 'manual',
): Promise<KnowledgeDto> {
  const row = await queryOne<KnowledgeRow>(
    'INSERT INTO project_knowledge (project_id, req_code, title, origin, files, outcome) VALUES ($1,$2,$3,$4,$5::jsonb,$6) RETURNING *',
    [projectId, input.reqCode ?? '', input.title, origin, '[]', input.outcome]);
  if (!row) throw new Error('知识入账失败');
  return toDto(row);
}

/** 最近交付（注入用，id DESC）；失败由调用方降级 */
export async function listRecentKnowledge(projectId: number, limit = 10): Promise<KnowledgeDto[]> {
  const rows = await query<KnowledgeRow>(
    'SELECT * FROM project_knowledge WHERE project_id = $1 ORDER BY id DESC LIMIT $2', [projectId, limit]);
  return rows.map(toDto);
}
