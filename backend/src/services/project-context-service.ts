import { query, queryOne } from '../db/pool';
import { STATUS_LABEL } from './requirement-service';
import { loadDependencyStates } from './requirement-dependency-service';
// 项目上下文包 P3（设计 §4.2）：最近交付单元（台账回灌，空台账零注入）
import { listRecentKnowledge } from './project-knowledge-service';
import {
  renderOverviewSection, renderInflightSection, mergeProjectSections, renderRecentDeliveriesUnit,
  PROJECT_SECTION_MAX_CHARS, INFLIGHT_REQS_MAX, DEP_EDGES_MAX, FOOTPRINT_FILES_MAX,
  SIBLING_MAX, SIBLING_SCAN_MAX,
  type InflightReqRow, type DepEdgeRow, type FootprintFile, type SiblingRow,
} from '../domain/project-context';

/**
 * 项目上下文包 P1（docs/design/2026-12-19-project-context-pack.md §2.2）：
 * 项目概况 + 在途需求与依赖的 DB 取数层。全部只读查询，零写入、零定时器；
 * 任何查询失败 → 空串（零注入，绝不阻塞派发/起草）。
 * 与 requirement-service 的双向 import（其 buildPrompt 调用本服务）沿用本仓
 * 「函数级运行期引用、顶层零跨模块调用」先例（requirement-round-service ↔ requirement-team-service 同款）。
 * 渲染纯函数在 domain/project-context.ts（单测脱库）。
 */

/** 进行中状态集（STATUS_FLOW 八状态中的非终态；done/cancelled 之外。REQ-2026-1740 online 并入 done） */
const INFLIGHT_STATUSES = ['review', 'sent', 'designing', 'dev', 'test', 'deploy'];

/** 【项目概况】段：business_context 为空 → 空串（零注入）；查询失败 → 空串 */
export async function buildProjectOverviewSection(
  projectId: number,
  opts?: { maxChars?: number; businessClip?: number },
): Promise<string> {
  try {
    const p = await queryOne<{ name: string; code: string | null; owner: string; business_context: string }>(
      'SELECT name, code, owner, business_context FROM project WHERE id = $1', [projectId]);
    if (!p) return '';
    return renderOverviewSection(
      { name: p.name, code: p.code, owner: p.owner, businessContext: p.business_context }, opts);
  } catch {
    return '';
  }
}

/** 【在途需求与依赖】段：无在途需求且无依赖边且无足迹 → 空串；
 *  entryId=null（单兵/非队列调用方）→ 依赖边/足迹/兄弟单元跳过，在途需求行照常；
 *  任何查询失败 → 整段空串（绝不阻塞派发） */
export async function buildInflightSection(
  projectId: number,
  requirementId: number,
  entryId: number | null,
  opts?: { maxChars?: number },
): Promise<string> {
  try {
    // 在途需求（排除本需求，最近 10 条；状态中文标签与需求列表同口径）
    const rows = await query<{ code: string; title: string; status: string }>(
      `SELECT code, title, status FROM requirement
       WHERE project_id = $1 AND id <> $2 AND status = ANY($3::text[])
       ORDER BY id DESC LIMIT ${INFLIGHT_REQS_MAX}`,
      [projectId, requirementId, INFLIGHT_STATUSES]);
    const reqs: InflightReqRow[] = rows.map(r => ({
      code: r.code, title: r.title, statusLabel: STATUS_LABEL[r.status] || r.status,
    }));
    let deps: DepEdgeRow[] = [];
    let footprint: FootprintFile[] = [];
    let siblings: SiblingRow[] = [];
    if (entryId != null) {
      // 本需求依赖边（与队列调度同口径：loadDependencyStates，满足含 released/done/cancelled 语义）
      const states = await loadDependencyStates(projectId);
      deps = (states.get(entryId) ?? []).slice(0, DEP_EDGES_MAX).map(d => ({
        code: d.code,
        reasonKind: d.reasonKind,
        satisfied: d.satisfied,
        evidenceFiles: (d.evidence?.files ?? []).map(f => f.path),
      }));
      // 本需求代码足迹（库内 top5；JSONB 形状 {files, base}，与队列 DTO 同口径）
      const fp = await queryOne<{ footprint: { files?: FootprintFile[] } | null }>(
        'SELECT footprint FROM requirement_queue WHERE id = $1 AND project_id = $2', [entryId, projectId]);
      footprint = (fp?.footprint?.files ?? []).slice(0, FOOTPRINT_FILES_MAX);
      // 兄弟需求重合预警：未完成条目足迹与本需求共享文件（扫描 ≤60，预警 ≤3 行，每兄弟取首个共享文件）
      if (footprint.length) {
        const mine = new Set(footprint.map(f => f.path));
        const srows = await query<{ code: string; footprint: { files?: FootprintFile[] } | null }>(
          `SELECT r.code, q.footprint FROM requirement_queue q
           JOIN requirement r ON r.id = q.requirement_id
           WHERE q.project_id = $1 AND q.id <> $2 AND q.status NOT IN ('completed','cancelled')
             AND q.footprint IS NOT NULL
           ORDER BY q.position LIMIT ${SIBLING_SCAN_MAX}`,
          [projectId, entryId]);
        for (const s of srows) {
          if (siblings.length >= SIBLING_MAX) break;
          const hit = (s.footprint?.files ?? []).find(f => mine.has(f.path));
          if (hit) siblings.push({ code: s.code, path: hit.path });
        }
      }
    }
    return renderInflightSection({ reqs, deps, footprint, siblings }, opts);
  } catch {
    return '';
  }
}

/** 合并段（团队通道缺省预算 3000；单兵传 SOLO_SECTION_BUDGETS；P3 扩展【最近交付】单元，优先级最低）。
 *  任何失败 → 空串（零注入，绝不阻塞派发）。 */
export async function buildProjectContextSection(
  projectId: number,
  requirementId: number,
  entryId: number | null,
  opts?: { overviewMax?: number; inflightMax?: number; totalMax?: number; businessClip?: number },
): Promise<string> {
  try {
    const [overview, inflight, recentRows] = await Promise.all([
      buildProjectOverviewSection(projectId, { maxChars: opts?.overviewMax, businessClip: opts?.businessClip }),
      buildInflightSection(projectId, requirementId, entryId, { maxChars: opts?.inflightMax }),
      // P3：最近交付台账（失败降级空列表 → 单元零注入）
      listRecentKnowledge(projectId, 10).catch(() => []),
    ]);
    const recent = renderRecentDeliveriesUnit(recentRows.map(r => ({
      code: r.reqCode || '（无编号）', title: r.title, outcome: r.outcome,
    })));
    return mergeProjectSections(overview, inflight, opts?.totalMax ?? PROJECT_SECTION_MAX_CHARS, recent);
  } catch {
    return '';
  }
}
