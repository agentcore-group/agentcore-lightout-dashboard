import { exec, query, queryOne, type TxQuery } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { linkForwardedExternal } from './requirement-forward-service';
// REQ-2026-1764（设计 D4.11）：外部入库操作者透传 + 创建审计（audit-service 仅依赖 db/pool，无循环）
import { operatorPayload, writeActorAuditBestEffort, type AuditActor } from './audit-service';

/**
 * 外部需求入库：云效 Projex / Jira / TAPD 经 Webhook 推送「创建需求」时，
 * 把工作项 upsert 进 requirement 表，让外部需求与本地需求共用同一张表、同一状态机与下发链路。
 * （外部需求无 pull 同步；历史同步入库的行同样保留在表中。）
 *
 * 语义约定：
 * - (source, external_id) 唯一，source 存集成实例名（如 yunxiao / jira / jira-b）；
 * - 重复推送只更新标题/描述/优先级/负责人，**不回写本地已推进的状态**，避免把已下发/已上线的需求打回；
 * - 首次入库时按源系统状态映射到产线状态（review/dev/test/deploy/done/cancelled；REQ-2026-1740 online 并入 done）；
 * - 入库前按项目排除清单（HD-BUG-010）过滤：在本项目被删除的外部需求不会因重复推送而复活。
 */

export interface ExternalRequirementItem {
  externalId: string;
  code: string;
  title: string;
  description?: string;
  statusName?: string;
  owner?: string;
  priority?: string;
}

export interface UpsertCount {
  inserted: number;
  updated: number;
  skipped: number;
  /** 被项目排除清单过滤的条数（HD-BUG-010：移除后同步不再入库/复活） */
  excluded: number;
}

/** 云效 Projex 状态显示名 → 产线状态。
 *  覆盖云效标准需求工作流（含英文 nameEn）：待处理→待评审；设计中/研发中→开发中；
 *  待测试→测试；待发布→部署；已完成/已发布→已完成（REQ-2026-1740 online 并入 done）；取消/拒绝→已取消。 */
function mapYunxiaoStatus(name: string): string {
  if (/取消|废弃|拒绝|cancel|reject/i.test(name)) return 'cancelled';
  if (/完成|已发布|上线|关闭|done|released|closed/i.test(name)) return 'done'; // REQ-2026-1740：online 并入 done
  if (/发布|部署|deploy/i.test(name)) return 'deploy';
  if (/测试|验证|test/i.test(name)) return 'test';
  if (/设计|开发|研发|进行中|处理中|design|develop|progress|doing/i.test(name)) return 'dev';
  return 'review';
}

/** Jira 工作流状态名（英文/中文）→ 产线状态 */
function mapJiraStatus(name: string): string {
  if (/cancel|取消|废弃|reject|拒绝/i.test(name)) return 'cancelled';
  if (/done|完成|关闭|resolved/i.test(name)) return 'done'; // REQ-2026-1740：online 并入 done
  if (/deploy|发布|部署/i.test(name)) return 'deploy';
  if (/test|验证|测试|审查|review/i.test(name)) return 'test';
  if (/progress|进行|开发|处理/i.test(name)) return 'dev';
  return 'review';
}

/** TAPD 工作流状态名（英文键 / 中文显示名）→ 产线状态；planning 等默认归待评审 */
function mapTapdStatus(name: string): string {
  if (/取消|废弃|拒绝|reject|关闭不被采纳/i.test(name)) return 'cancelled';
  if (/完成|已发布|上线|resolved|closed|done|发布成功/i.test(name)) return 'done'; // REQ-2026-1740：online 并入 done
  if (/发布|部署|deploy|待发布/i.test(name)) return 'deploy';
  if (/测试|验证|testing|test/i.test(name)) return 'test';
  if (/开发|研发|进行|处理|developing|progress/i.test(name)) return 'dev';
  return 'review';
}

/** 状态映射：source 以实例名前缀（jira-xxx / tapd-xxx）时按系统类型判断 */
export function mapExternalStatus(source: string, statusName: string): string {
  if (source.startsWith('jira')) return mapJiraStatus(statusName);
  if (source.startsWith('tapd')) return mapTapdStatus(statusName);
  return mapYunxiaoStatus(statusName);
}

/** 需求编号兜底：外部工作项无编号时用来源+外部 id 生成，长度受 requirement.code(32) 限制 */
function fallbackCode(source: string, externalId: string): string {
  return (source + '-' + externalId).slice(0, 32);
}

/** 编号全局唯一（HD-BUG-010 §3.7 加固）：同 (source, external_id) 复用已落库的码（幂等）；
 *  与其它来源/本地需求撞号时依次探测来源后缀、来源后缀-2…直到空闲，
 *  消除「单次确定性后缀自身也撞号 → INSERT 23505 被静默跳过 → 工作项永不入库」的失败类 */
async function uniqueCode(code: string, source: string, externalId: string): Promise<string> {
  const base = (code || fallbackCode(source, externalId)).slice(0, 32);
  const own = await queryOne<{ code: string }>(
    'SELECT code FROM requirement WHERE source = $1 AND external_id = $2', [source, externalId]);
  if (own) return own.code;
  const taken = async (c: string) => !!(await queryOne(
    'SELECT id FROM requirement WHERE code = $1 AND (source <> $2 OR external_id IS DISTINCT FROM $3)',
    [c, source, externalId]));
  if (!(await taken(base))) return base;
  const stem = base.slice(0, 24) + '-' + source;
  for (let i = 0; i < 50; i++) {
    const cand = (i === 0 ? stem : stem.slice(0, 28) + '-' + (i + 1)).slice(0, 32);
    if (!(await taken(cand))) return cand;
  }
  // 极端兜底：50 次探测仍撞号时用时间戳后缀，保证入库不被永久阻塞
  return (stem.slice(0, 24) + '-' + Date.now().toString(36)).slice(0, 32);
}

/* ---------------- 排除清单（HD-BUG-010）：按项目隐藏外部需求，不影响源系统 ---------------- */

/** 排除匹配器：code 集合 + external_id 集合（双键命中其一即排除） */
export interface ExclusionMatcher { codes: Set<string>; extIds: Set<string> }

/** 读项目排除清单 → 匹配器 */
export async function loadExclusionMatcher(projectId: number, source: string): Promise<ExclusionMatcher> {
  const rows = await query<{ code: string; external_id: string | null }>(
    'SELECT code, external_id FROM requirement_exclusion WHERE project_id = $1 AND source = $2',
    [projectId, source]);
  return {
    codes: new Set(rows.map(r => r.code)),
    extIds: new Set(rows.map(r => r.external_id).filter((x): x is string => !!x)),
  };
}

/** 快照项/待入库项是否被排除（yunxiao: code=serialNumber、ext=id；jira: code=key、ext=key；入库项: code+externalId） */
export function isExcluded(
  it: { serialNumber?: string; key?: string; id?: string; code?: string; externalId?: string },
  m: ExclusionMatcher,
): boolean {
  const code = String(it.serialNumber ?? it.key ?? it.code ?? '').trim();
  const ext = String(it.externalId ?? it.id ?? it.key ?? '').trim();
  return (code !== '' && m.codes.has(code)) || (ext !== '' && m.extIds.has(ext));
}

/** 排除行 DTO（writeExclusion 返回） */
export interface ExclusionDto { projectId: number; source: string; code: string; externalId: string | null }

/** 幂等写排除行（UPSERT 显式 updated_at；external_id 新值优先、缺省保留已存值）；可传入事务执行器 */
export async function writeExclusion(
  input: { projectId: number; source: string; code: string; externalId?: string | null },
  tx?: TxQuery,
): Promise<ExclusionDto> {
  const q = tx ? tx.queryOne : queryOne;
  const row = await q<{ project_id: number; source: string; code: string; external_id: string | null }>(
    'INSERT INTO requirement_exclusion (project_id, source, code, external_id) VALUES ($1,$2,$3,$4) ' +
    'ON CONFLICT (project_id, source, code) ' +
    'DO UPDATE SET external_id = COALESCE(EXCLUDED.external_id, requirement_exclusion.external_id), updated_at = NOW() ' +
    'RETURNING project_id, source, code, external_id',
    [input.projectId, input.source, input.code, input.externalId ?? null]);
  return { projectId: Number(row!.project_id), source: row!.source, code: row!.code, externalId: row!.external_id };
}

/** 单条入库结果：upserted=已入库；skipped=缺外部 ID 未入库；excluded=命中项目排除清单未入库。
 *  echo=true：该外部需求是本平台转发产生的（Webhook 回声），已关联原本地需求，未新入库 */
export type ExternalRequirementUpsert =
  | { status: 'upserted'; id: number; code: string; inserted: boolean; echo?: true }
  | { status: 'skipped' }
  | { status: 'excluded' };

/**
 * 单条外部需求 upsert（Webhook 接收入库路径）。
 * 规则：(source, external_id) 唯一、不回写本地已推进的状态；返回需求 id / 编号 / 是否新建，
 * 供「创建 → 自动入队」链路使用（仅新建才入队）。
 * HD-BUG-010 整合：入库前按项目排除清单过滤（code 或 external_id 命中即不入库），
 * 由调用方落「已跳过」投递记录 —— 已在本项目删除的外部需求不会因重复推送而复活。
 * ctx.spaceId：外部需求所属的云效项目，用于识别本平台转发的回声（见 linkForwardedExternal）。
 */
export async function upsertExternalRequirement(
  projectId: number, source: string, it: ExternalRequirementItem,
  ctx?: { spaceId?: string; actor?: AuditActor },
): Promise<ExternalRequirementUpsert> {
  const externalId = String(it.externalId || '').trim();
  if (!externalId) return { status: 'skipped' };
  // 回声：本平台转发到云效的工作项被推回 → 关联原本地需求，不重复入库（也不触发自动派发）
  const echo = await linkForwardedExternal(source, it, ctx);
  if (echo) return { status: 'upserted', id: echo.requirementId, code: echo.code, inserted: false, echo: true };
  const exclusions = await loadExclusionMatcher(projectId, source);
  if (isExcluded(it, exclusions)) return { status: 'excluded' };
  const code = await uniqueCode(String(it.code || ''), source, externalId);
  // REQ-2026-1442：首次入库即带成功终态 done 时 completed_at=入库 NOW()；cancelled/非终态为 NULL（REQ-2026-1740 online 并入 done）。
  // DO UPDATE 分支不回写 status 与 completed_at（重复推送不更新完成时刻，维持「不回写本地已推进状态」规则）。
  // CASE 内 $6::varchar 与 status 列类型显式对齐，避免 PG 参数类型推断冲突（42P08）
  const row = await queryOne<{ id: number; code: string; inserted: boolean }>(
    'INSERT INTO requirement (code, project_id, title, description, priority, status, owner, source, external_id, completed_at) ' +
    "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, CASE WHEN $6::varchar = 'done' THEN NOW() ELSE NULL END) " +
    'ON CONFLICT (source, external_id) WHERE external_id IS NOT NULL ' +
    'DO UPDATE SET title = EXCLUDED.title, description = EXCLUDED.description, ' +
    'priority = EXCLUDED.priority, owner = EXCLUDED.owner, updated_at = NOW() ' +
    'RETURNING id, code, (xmax = 0) AS inserted',
    [code, projectId, it.title || '（无标题）', it.description || '', it.priority || 'P2',
      mapExternalStatus(source, it.statusName || ''), it.owner || '', source, externalId]);
  if (!row) return { status: 'skipped' };
  if (row.inserted) {
    // REQ-2026-1764（设计 D4.11）：synced 事件 payload additive 补 operator（webhook/system 可区分）
    const actor: AuditActor = ctx?.actor ?? { kind: 'system', reason: 'external-sync' };
    await exec(
      'INSERT INTO requirement_event (requirement_id, event_type, status, message, payload) ' +
      "VALUES ($1,'synced',$2,$3,$4::jsonb)",
      [row.id, mapExternalStatus(source, it.statusName || ''),
        `从 ${source} 接收入库（${it.statusName || '未知状态'}）`,
        JSON.stringify({ source, externalId, code, operator: operatorPayload(actor) })]);
    // 创建审计行：webhook 公开端点无会话请求（全局钩子不覆盖），服务层显式写入唯一覆盖；
    // 重复推送（inserted=false）不写（幂等）；best-effort 不阻塞入库
    await writeActorAuditBestEffort(actor, {
      action: 'requirement.create', resourceType: 'requirement', resourceId: String(row.id),
      projectId, detail: { code: String(row.code), source, externalId },
    });
  }
  return { status: 'upserted', id: row.id, code: String(row.code), inserted: row.inserted };
}