import { AdapterError } from '../domain/ports';
import { getLatestRound, listRoundRows, type RoundRow } from './requirement-round-service';
import { resolveBoundTaskContext, type BoundTaskContext } from './agent-team-service';
import { buildSubTaskDtos, type TeamSubTaskDto } from './stage-pipeline';
import {
  getTeamTask, listTaskFilesPage, listSubTaskFilesPage, readTaskFileBytes, readSubTaskFileBytes,
  listTaskResults, cstToUtc, type TaskFileItem, type TeamTaskResult,
} from '../adapters/agentteams-task';
import { sniffImageMime } from './task-comparison';
import { buildDeliverablesZipStream, type ZipSourceEntry } from './requirement-deliverables-zip';
import type { Readable } from 'node:stream';

/**
 * REQ-2026-1708：需求详情页「交付产物」聚合/预览/下载/打包（只读）。
 * REQ-2026-1711：最终结果口径 v2——聚合/全部打包面 = 主任务最新版本顶层 Result 的 fileRefs
 *   ∩ 本轮主/子任务空间全前缀列表（listTaskResults 实时 GET，version 降序取首位，不过滤 status）。
 * 契约唯一来源：docs/design/2026-12-23-req-2026-1708-deliverables-tab.md §3（未被替代条目）
 *   + docs/design/2026-12-23-req-2026-1711-deliverables-final-result.md §3（替代条目：聚合口径/全部打包面/state 枚举/finalResult）。
 * 硬边界（沿用 REQ-2026-1683 范式 round-evidence-service）：零 DB 写、零云效/AC 写、零新增定时器/轮询、
 * 不推进队列、不自动验收、不写 requirement.status；仅 SELECT + best-effort 只读上游 GET。
 * 聚合端点可预期上游失败段内降级恒 200（state:'unavailable' + degraded）；内容/打包端点显式报错（交互需明确失败与重试）。
 * 归属构造性保证：taskId 一律取自轮次行/需求行，subTaskId 一律取自 getTeamTask 响应，绝不取客户端入参。
 * 复用既有导出（不改枢纽内部）：requirement-round-service / agent-team-service / stage-pipeline /
 * task-comparison / team-package-zip / agentteams-task（additive 页级/子任务函数 + 既有 listTaskResults）。
 * REQ-2026-1725（additive）：内部助手/常量/类型追加 export 供聚合服务复用（requirement-deliverables-aggregate-service），
 * 全部函数逻辑与既有三端点行为逐字零改动（CMP-1）。
 */

/* ---------------- 上限与常量（设计 §3.4 冻结数值，前后端镜像） ---------------- */

export const PAGE_LIMIT = 100;                 // 列表页大小（适配器钳制 1..100）
export const MAX_PAGES_PER_SPACE = 20;         // 每空间分页上限（≤2000 文件）
export const MAX_SUBTASK_FANOUT = 50;          // 子任务扇出上限
export const LIST_CONCURRENCY = 4;             // 聚合并发（承诺池）
export const MAX_AGG_ITEMS = 2000;             // 聚合总条数上限
export const TEXT_PREVIEW_MAX_BYTES = 2 * 1024 * 1024;   // 文本在线预览上限 2MiB
export const IMAGE_INLINE_MAX_BYTES = 8 * 1024 * 1024;   // 图片内联上限 8MiB
export const DOWNLOAD_MAX_BYTES = 20 * 1024 * 1024;      // 单文件下载上限 20MiB
export const ZIP_MAX_ENTRIES = 500;                      // 打包数量上限
export const ZIP_MAX_TOTAL_BYTES = 200 * 1024 * 1024;    // 打包总大小上限（解压后）

/** 团队任务 ULID 守卫（镜像 assertRequirementTeamTaskOwned 先例）：非 ULID 不可能是 AC 团队任务 */
const TEAM_TASK_ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;

/* ---------------- DTO（设计 §3.1 逐字段冻结） ---------------- */

export type DeliverableKind = 'markdown' | 'text' | 'json' | 'yaml' | 'image' | 'other';
/** REQ-2026-1711（设计 §2.2）：+no-final-result（主任务无顶层 Result，执行中/失败/取消） */
export type DeliverablesState = 'ok' | 'empty' | 'no-task' | 'solo' | 'unavailable' | 'no-final-result';

export interface DeliverableItem {
  fileRef: string;
  name: string;
  size: number;
  lastModified: string | null;
  kind: DeliverableKind;
  ext: string;
  stage: string;
  stageLabel: string;
  stageSource: 'role' | 'title' | 'main-task' | 'none' | 'workflow'; // REQ-2026-1733 additive：显式编排阶段来源（stage-pipeline 扩列编译必需，既有值域零变化）
  agent: string;
  agentRole: string;
  taskId: string;
  subTaskId: string | null;
  subTaskTitle: string | null;
  ownerSpace: 'task' | 'subtask';
  previewable: boolean;
  downloadable: boolean;
  source: 'agent-result';
}

/** REQ-2026-1711（设计 §2.3）：主任务最新版本顶层 Result 元信息。
 *  成功读到顶层 Result 即有值（ok/empty/零命中空间失败 unavailable），否则 null；
 *  submittedAt 取 raw.submittedAt 经 cstToUtc 归一 UTC ISO 毫秒，解析失败 null 不造数。 */
export interface FinalResultMeta {
  resultId: string;
  version: number;
  status: string;
  submittedAt: string | null;
}

export interface DeliverablesDto {
  roundNo: number | null;
  legacy: boolean;
  channel: 'team' | 'solo';
  taskId: string | null;
  state: DeliverablesState;
  items: DeliverableItem[];
  total: number;
  truncated: boolean;
  degraded: string[];
  generatedAt: string;
  /** REQ-2026-1711 additive：最终 Result 元信息（旧客户端零感知） */
  finalResult: FinalResultMeta | null;
}

/* ---------------- 轮次解析（设计 §3.0，三端点共用） ---------------- */

export interface RoundContext {
  roundNo: number | null;
  legacy: boolean;
  channel: 'team' | 'solo';
  taskId: string | null;
  /** team = 进入聚合/白名单流程；no-task/solo = 友好降级 */
  state: 'team' | 'no-task' | 'solo';
}

function ctxFromRow(row: RoundRow): RoundContext {
  const roundNo = Number(row.round_no);
  if (!row.task_id) return { roundNo, legacy: false, channel: row.channel, taskId: null, state: 'no-task' };
  if (row.channel === 'solo') return { roundNo, legacy: false, channel: 'solo', taskId: row.task_id, state: 'solo' };
  return { roundNo, legacy: false, channel: 'team', taskId: row.task_id, state: 'team' };
}

/** 轮次解析：显式 roundNo 命中轮次行；缺省最新轮；无轮次行回落 requirement.team_task_id（legacy）。
 *  返回 null = 显式 roundNo 未命中（路由映射 404「第 N 轮不存在」）。纯 SELECT。 */
export async function resolveRoundContext(requirementId: number, teamTaskId: string | null, roundNo?: number): Promise<RoundContext | null> {
  if (roundNo !== undefined) {
    const rows = await listRoundRows(requirementId);
    const row = rows.find(r => Number(r.round_no) === roundNo);
    if (!row) return null;
    return ctxFromRow(row);
  }
  const latest = await getLatestRound(requirementId);
  if (latest) return ctxFromRow(latest);
  // 无轮次行（legacy 存量）→ 回落最近一次 team 任务；为空 → no-task
  if (teamTaskId) return { roundNo: null, legacy: true, channel: 'team', taskId: teamTaskId, state: 'team' };
  return { roundNo: null, legacy: true, channel: 'team', taskId: null, state: 'no-task' };
}

/* ---------------- 团队上下文与文件列表 ---------------- */

export interface TeamFilesContext {
  bound: BoundTaskContext;
  taskId: string;
  subDtoById: Map<string, TeamSubTaskDto>;
  /** getTeamTask 响应全部子任务 id（双重防线用） */
  subTaskIds: Set<string>;
  tlName: string;
  tlRole: string;
  fanoutTruncated: boolean;
  /** REQ-2026-1728（P2-B9，additive）：主任务原标题（getTeamTask 响应，含包络/嵌套兼容；缺失空串不造数） */
  mainTaskTitle: string;
  /** REQ-2026-1728（P2-B9，additive）：主任务状态原样透传（getTeamTask 响应；缺失空串） */
  mainTaskStatus: string;
}

/** 解析绑定 + getTeamTask + 子任务归一（设计 §3.0 步骤 5 / §3.1 步骤 1）。
 *  可预期失败抛 AdapterError：聚合端点捕获降级 unavailable；内容/打包端点上抛 422。 */
export async function loadTeamContext(projectId: number, requirementId: number, taskId: string): Promise<TeamFilesContext> {
  if (!TEAM_TASK_ULID_PATTERN.test(taskId)) throw new AdapterError('任务 ID 格式无效，无法查询团队任务产物');
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
  const { status: mainTaskStatus, task } = await getTeamTask({ baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken, taskId });
  const rawSubs = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  const subTaskDtos = buildSubTaskDtos(rawSubs, bound.team.members.agents || []);
  const subDtoById = new Map(subTaskDtos.map(s => [s.subTaskId, s]));
  const subTaskIds = new Set(subTaskDtos.map(s => s.subTaskId));
  // 主任务指派 = TL；岗位角色按 normalizeSubTask 同口径匹配（agentId localpart 优先，退化为 displayName）
  const assignedTo = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  const tlName = String(assignedTo.displayName ?? '');
  const tlUserId = String(assignedTo.userId ?? '');
  const m = /^@([^:]+):/.exec(tlUserId);
  const localpart = m ? m[1] : '';
  const tlAgentId = localpart.startsWith('agent-') ? localpart : '';
  const agents = bound.team.members.agents || [];
  let tlAgent = tlAgentId ? agents.find(a => a.agentId === tlAgentId) : undefined;
  if (!tlAgent) tlAgent = agents.find(a => a.name === tlName);
  // REQ-2026-1728（P2-B9，additive）：主任务标题——与 subTasks/assignedTo 同源同一次 getTeamTask 响应
  // （零新增上游调用）；读取含包络/嵌套兼容（task.task 嵌套）；缺失空串不造数。
  const taskBody = ((task.task && typeof task.task === 'object') ? task.task : task) as Record<string, unknown>;
  const mainTaskTitle = String(taskBody.title ?? '');
  return {
    bound, taskId, subDtoById, subTaskIds,
    tlName, tlRole: tlAgent?.role || '',
    fanoutTruncated: subTaskDtos.length > MAX_SUBTASK_FANOUT,
    mainTaskTitle, mainTaskStatus,
  };
}

export interface ListedFile {
  item: TaskFileItem;
  ownerSpace: 'task' | 'subtask';
  ownerId: string;
}

export interface SpaceSpec {
  ownerSpace: 'task' | 'subtask';
  ownerId: string;
  label: string;
}

/** 扇出空间清单：主任务 + 前 50 子任务（原序）。 */
function spaceSpecs(team: TeamFilesContext): SpaceSpec[] {
  const specs: SpaceSpec[] = [{ ownerSpace: 'task', ownerId: team.taskId, label: '主任务' }];
  for (const s of [...team.subDtoById.values()].slice(0, MAX_SUBTASK_FANOUT)) {
    specs.push({ ownerSpace: 'subtask', ownerId: s.subTaskId, label: s.title || s.subTaskId });
  }
  return specs;
}

/** 简单承诺池（并发上限 limit，保序返回）。 */
export async function mapPool<T, R>(inputs: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(inputs.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, inputs.length) }, async () => {
    while (next < inputs.length) {
      const i = next++;
      results[i] = await fn(inputs[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

interface SpaceResult {
  spec: SpaceSpec;
  items: TaskFileItem[];
  /** 页截断等段内降级标注 */
  degraded: string[];
  failed: boolean;
  failReason: string;
  /** REQ-2026-1725（additive 可选）：上游错误分类码（AdapterError.code）与页截断标记，
   *  供聚合服务 AVAIL-2/3/5 消费；既有调用点不读取，行为零改动。 */
  failCode?: string;
  truncated?: boolean;
}

/** 单空间 cursor 分页循环（limit=100，≤20 页）；失败 → failed 标记（调用方决定降级或上抛）。 */
async function listSpace(team: TeamFilesContext, spec: SpaceSpec, prefix?: string): Promise<SpaceResult> {
  const baseUrl = team.bound.taskApiBase;
  const accessToken = team.bound.team.accessToken;
  const items: TaskFileItem[] = [];
  const degraded: string[] = [];
  let truncatedFlag = false;
  let cursor: string | undefined;
  try {
    for (let page = 0; page < MAX_PAGES_PER_SPACE; page++) {
      const p = spec.ownerSpace === 'task'
        ? await listTaskFilesPage({ baseUrl, accessToken, taskId: spec.ownerId, prefix, cursor, limit: PAGE_LIMIT })
        : await listSubTaskFilesPage({ baseUrl, accessToken, subTaskId: spec.ownerId, prefix, cursor, limit: PAGE_LIMIT });
      items.push(...p.items);
      if (!p.nextCursor) break;
      cursor = p.nextCursor;
      if (page === MAX_PAGES_PER_SPACE - 1) {
        truncatedFlag = true;
        degraded.push(`${spec.label} 文件列表超过 ${MAX_PAGES_PER_SPACE} 页，仅展示前 ${MAX_PAGES_PER_SPACE * PAGE_LIMIT} 份`);
      }
    }
  } catch (e) {
    return { spec, items: [], degraded: [], failed: true, failReason: (e as Error).message,
      failCode: e instanceof AdapterError ? e.code : undefined };
  }
  return { spec, items, degraded, failed: false, failReason: '', truncated: truncatedFlag };
}

/** 前缀归属交叉校验（设计 §2③）：fileRef 必须以请求空间 owner 前缀开头，不一致丢弃。 */
export function expectedPrefix(ownerSpace: 'task' | 'subtask', ownerId: string): string {
  return ownerSpace === 'task' ? `shared/tasks/${ownerId}/` : `shared/subtasks/${ownerId}/`;
}

/** 全前缀空间索引（REQ-2026-1711 设计 §3.1：loadWhitelist 泛化）：主任务 + 前 50 子任务，
 *  扇出并发 4、cursor 页级循环、归属前缀交叉校验、按 fileRef 去重（首见保留）。
 *  best-effort：单空间失败记入 failed（spec 顺序）不抛错；页截断等段内标注记入 degraded。 */
export interface SpaceIndex {
  byRef: Map<string, ListedFile>;
  failed: Array<{ spec: SpaceSpec; reason: string; code?: string }>;
  degraded: string[];
  /** REQ-2026-1725（additive）：页截断空间键集（`${ownerSpace}:${ownerId}`），AVAIL-5 用；既有调用点不读取。 */
  truncatedKeys: Set<string>;
}

export async function loadSpaceIndex(team: TeamFilesContext): Promise<SpaceIndex> {
  const results = await mapPool(spaceSpecs(team), LIST_CONCURRENCY, spec => listSpace(team, spec, undefined));
  const byRef = new Map<string, ListedFile>();
  const failed: Array<{ spec: SpaceSpec; reason: string; code?: string }> = [];
  const degraded: string[] = [];
  const truncatedKeys = new Set<string>();
  for (const res of results) {
    if (res.failed) { failed.push({ spec: res.spec, reason: res.failReason, code: res.failCode }); continue; }
    if (res.truncated) truncatedKeys.add(`${res.spec.ownerSpace}:${res.spec.ownerId}`);
    degraded.push(...res.degraded);
    const prefix = expectedPrefix(res.spec.ownerSpace, res.spec.ownerId);
    for (const item of res.items) {
      if (!item.fileRef.startsWith(prefix)) continue;   // 归属交叉校验丢弃
      if (!byRef.has(item.fileRef)) byRef.set(item.fileRef, { item, ownerSpace: res.spec.ownerSpace, ownerId: res.spec.ownerId });
    }
  }
  return { byRef, failed, degraded, truncatedKeys };
}

/** 白名单全集（设计 §3.2，内容/显式 refs 打包用）：全前缀实时重算，无状态。
 *  任一空间列表失败 → 上抛 AdapterError（交互操作需明确失败与重试，绝不静默 404 有效文件）。
 *  REQ-2026-1711：改为 loadSpaceIndex 的 strict 包装——抛错时机（全部列表完成后）、
 *  首个失败空间选择（spec 顺序）与错误文案逐字保留（零回归）；页截断标注不 surfaced（现行为一致）。 */
async function loadWhitelist(team: TeamFilesContext): Promise<Map<string, ListedFile>> {
  const idx = await loadSpaceIndex(team);
  if (idx.failed.length) throw new AdapterError(`${idx.failed[0].spec.label} 文件列表获取失败：${idx.failed[0].reason}`);
  return idx.byRef;
}

/** REQ-2026-1711（设计 §3.1 步骤 6）：最终结果引用集 ∩ 全前缀空间索引。
 *  R = 主任务最新版本顶层 Result 的 fileRefs（去重首见保留、保持提交顺序，截断至前 2000 条）；
 *  命中 → ListedFile（元数据来自空间列表）；未命中四分类 degraded 中文标注：
 *  归属空间列表失败（failedOwnerRefs++，零命中时判 unavailable）/ 扇出截断 / 越界引用 / 空间已列但文件不在。
 *  zip「全部打包」复用本函数（打包面 = 聚合口径，段内降级跳过失败/失效引用）。 */
async function listFinalResultFiles(team: TeamFilesContext, final: TeamTaskResult): Promise<{
  files: ListedFile[]; degraded: string[]; truncated: boolean; failedOwnerRefs: number;
}> {
  const degraded: string[] = [];
  if (team.fanoutTruncated) degraded.push(`子任务超过 ${MAX_SUBTASK_FANOUT} 个，仅聚合前 ${MAX_SUBTASK_FANOUT} 个子任务空间的引用产物`);
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const ref of final.fileRefs) {
    if (seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  const truncated = refs.length > MAX_AGG_ITEMS;
  if (truncated) degraded.push(`最终结果引用超过 ${MAX_AGG_ITEMS} 份，仅聚合前 ${MAX_AGG_ITEMS} 份`);
  const idx = await loadSpaceIndex(team);
  degraded.push(...idx.degraded);
  const failedByKey = new Map(idx.failed.map(f => [`${f.spec.ownerSpace}:${f.spec.ownerId}`, f]));
  const listedSubIds = new Set(spaceSpecs(team).filter(s => s.ownerSpace === 'subtask').map(s => s.ownerId));
  const taskPrefix = expectedPrefix('task', team.taskId);
  const files: ListedFile[] = [];
  let failedOwnerRefs = 0;
  for (const ref of refs.slice(0, MAX_AGG_ITEMS)) {
    const hit = idx.byRef.get(ref);
    if (hit) { files.push(hit); continue; }
    const name = basename(ref);
    // 未命中 → 前缀解析引用归属，四分类标注（设计 §3.1 冻结文案）
    const subMatch = /^shared\/subtasks\/([^/]+)\//.exec(ref);
    const sid = subMatch ? subMatch[1] : null;
    if (ref.startsWith(taskPrefix) || (sid !== null && team.subTaskIds.has(sid))) {
      if (sid !== null && !listedSubIds.has(sid)) {
        degraded.push(`子任务超过 ${MAX_SUBTASK_FANOUT} 个，引用子任务 ${sid} 的最终产物 ${name} 未聚合`);
        continue;
      }
      const f = sid !== null ? failedByKey.get(`subtask:${sid}`) : failedByKey.get(`task:${team.taskId}`);
      if (f) {
        failedOwnerRefs++;
        degraded.push(`${f.spec.label} 文件列表获取失败：${f.reason}，其引用的最终产物 ${name} 暂不可用`);
      } else {
        degraded.push(`最终结果引用 ${name} 未命中任务文件列表（文件可能已删除或移动），已跳过`);
      }
      continue;
    }
    degraded.push(`最终结果引用 ${name} 指向本轮任务之外的文件空间，未聚合`);
  }
  return { files, degraded, truncated, failedOwnerRefs };
}

/* ---------------- 类型/阶段派生 ---------------- */

export function basename(fileRef: string): string {
  const seg = fileRef.split('/');
  return seg[seg.length - 1] || fileRef;
}

export function extOf(name: string): string {
  const i = name.lastIndexOf('.');
  return i > 0 ? name.slice(i + 1).toLowerCase() : '';
}

/** 扩展名 → kind（设计 §3.1；svg 恒 other）。 */
export function kindOfExt(ext: string): DeliverableKind {
  switch (ext) {
    case 'md': case 'markdown': return 'markdown';
    case 'txt': case 'log': return 'text';
    case 'json': return 'json';
    case 'yaml': case 'yml': return 'yaml';
    case 'png': case 'jpg': case 'jpeg': case 'webp': return 'image';
    default: return 'other';
  }
}

export interface Attribution {
  stage: string; stageLabel: string; stageSource: 'role' | 'title' | 'main-task' | 'none' | 'workflow'; // REQ-2026-1733 additive：显式编排阶段来源（stage-pipeline 扩列编译必需，既有值域零变化）
  agent: string; agentRole: string; subTaskId: string | null; subTaskTitle: string | null;
}

/** 阶段/产出 Agent 派生（设计 §2③）：子任务复用 buildSubTaskDtos 归一；主任务固定 merge/TL。 */
export function deriveAttribution(ownerSpace: 'task' | 'subtask', ownerId: string, team: TeamFilesContext): Attribution {
  if (ownerSpace === 'subtask') {
    const sub = team.subDtoById.get(ownerId);
    return {
      stage: sub?.stage ?? 'unclassified',
      stageLabel: sub?.stageLabel ?? '未分类',
      stageSource: sub?.stageSource ?? 'none',
      agent: sub?.assigneeName ?? '',
      agentRole: sub?.assigneeRole ?? '',
      subTaskId: ownerId,
      subTaskTitle: sub?.title ?? null,
    };
  }
  return {
    stage: 'merge', stageLabel: '合入', stageSource: 'main-task',
    agent: team.tlName, agentRole: team.tlRole,
    subTaskId: null, subTaskTitle: null,
  };
}

function buildItem(f: ListedFile, team: TeamFilesContext): DeliverableItem {
  const name = f.item.name || basename(f.item.fileRef);
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  const lm = cstToUtc(f.item.lastModified);
  const size = Number.isFinite(f.item.size) ? f.item.size : 0;
  const attr = deriveAttribution(f.ownerSpace, f.ownerId, team);
  const textPreviewable = (kind === 'markdown' || kind === 'text' || kind === 'json' || kind === 'yaml') && size <= TEXT_PREVIEW_MAX_BYTES;
  const imagePreviewable = kind === 'image' && size <= IMAGE_INLINE_MAX_BYTES;
  return {
    fileRef: f.item.fileRef,
    name,
    size,
    lastModified: lm ? lm.toISOString() : null,
    kind,
    ext,
    ...attr,
    taskId: team.taskId,
    ownerSpace: f.ownerSpace,
    previewable: textPreviewable || imagePreviewable,
    downloadable: size <= DOWNLOAD_MAX_BYTES,
    source: 'agent-result',
  };
}

/** 稳定排序：lastModified 降序（null 最后），同刻按 fileRef 升序。 */
function cmpItems(a: DeliverableItem, b: DeliverableItem): number {
  const ta = a.lastModified ? Date.parse(a.lastModified) : null;
  const tb = b.lastModified ? Date.parse(b.lastModified) : null;
  if (ta === null && tb !== null) return 1;
  if (tb === null && ta !== null) return -1;
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  return a.fileRef < b.fileRef ? -1 : a.fileRef > b.fileRef ? 1 : 0;
}

/* ---------------- A) 聚合端点（1708 设计 §3.0 + 1711 设计 §2.2/§3.1 口径 v2） ---------------- */

/** 交付产物聚合。返回 null = 显式 roundNo 未命中（路由 404）。可预期上游失败恒 200 降级（unavailable）。
 *  REQ-2026-1711：team 通道按 T1-T7 判定表——最终结果口径 = 主任务最新版本顶层 Result fileRefs ∩ 空间列表。 */
export async function getRequirementDeliverables(
  projectId: number, requirementId: number, teamTaskId: string | null, roundNo?: number,
): Promise<DeliverablesDto | null> {
  const ctx = await resolveRoundContext(requirementId, teamTaskId, roundNo);
  if (!ctx) return null;
  const generatedAt = new Date().toISOString();
  const base = { roundNo: ctx.roundNo, legacy: ctx.legacy, channel: ctx.channel, taskId: ctx.taskId, generatedAt };
  if (ctx.state === 'no-task') {
    return { ...base, state: 'no-task', items: [], total: 0, truncated: false, finalResult: null, degraded: ['本轮尚未派发，暂无产物'] };
  }
  if (ctx.state === 'solo') {
    return { ...base, state: 'solo', items: [], total: 0, truncated: false, finalResult: null, degraded: ['单兵轮无任务附件空间：结果正文与截图（data-uri）见「Agent 执行记录」'] };
  }
  let team: TeamFilesContext;
  try {
    team = await loadTeamContext(projectId, requirementId, ctx.taskId!);
  } catch (e) {
    if (e instanceof AdapterError) {
      // T1：绑定/凭证/上游可预期失败 → 段内降级（1708 既有）
      return { ...base, state: 'unavailable', items: [], total: 0, truncated: false, finalResult: null, degraded: [e.message] };
    }
    throw e;
  }
  // T2/T3：主任务最新版本顶层 Result = 最终结果口径唯一数据源（适配器缺省过滤 subTaskId=null、version 降序）
  let results: TeamTaskResult[];
  try {
    results = await listTaskResults({ baseUrl: team.bound.taskApiBase, accessToken: team.bound.team.accessToken, taskId: team.taskId });
  } catch (e) {
    if (e instanceof AdapterError) {
      return { ...base, state: 'unavailable', items: [], total: 0, truncated: false, finalResult: null, degraded: [e.message] };
    }
    throw e;
  }
  if (results.length === 0) {
    // T3：执行中/失败/取消，TL 尚未整合提交 → 新降级态（非错误，无重试）
    return { ...base, state: 'no-final-result', items: [], total: 0, truncated: false, finalResult: null,
      degraded: ['本轮最终结果尚未提交，暂无最终产物；执行进度见「Agent 执行记录」'] };
  }
  const final = results[0];   // version 降序首位 = 最新版本；不过滤 status（设计 §2.1，status 透传标注）
  const submittedAt = cstToUtc(final.raw.submittedAt);
  const finalResult: FinalResultMeta = {
    resultId: final.resultId, version: final.version, status: final.status,
    submittedAt: submittedAt ? submittedAt.toISOString() : null,
  };
  // T4：有 Result 但 0 fileRefs（去重后）→ empty 细分「未附带产物」
  if (new Set(final.fileRefs).size === 0) {
    return { ...base, state: 'empty', items: [], total: 0, truncated: false, finalResult,
      degraded: ['本轮最终结果未附带产物（Result 无文件引用）'] };
  }
  const { files, degraded, truncated, failedOwnerRefs } = await listFinalResultFiles(team, final);
  const items = files.map(f => buildItem(f, team)).sort(cmpItems);
  if (items.length > 0) {
    // T5：命中 > 0 → ok（单空间失败/失效引用段内降级标注，不整体 unavailable）
    return { ...base, state: 'ok', items, total: items.length, truncated, finalResult, degraded };
  }
  if (failedOwnerRefs > 0) {
    // T6：零命中且存在引用归属空间列表失败（瞬态，重试可恢复）→ unavailable
    return { ...base, state: 'unavailable', items: [], total: 0, truncated, finalResult, degraded };
  }
  // T7：零命中且无归属空间失败（引用全部失效/越界/扇出截断，结构性）→ empty 细分「全部失效」
  return { ...base, state: 'empty', items: [], total: 0, truncated, finalResult,
    degraded: ['最终结果产物引用全部失效或不可聚合（文件可能已删除或移动）', ...degraded] };
}

/* ---------------- B) 内容代理（预览 + 单文件下载，设计 §3.2） ---------------- */

export type ContentResult =
  | { kind: 'round-not-found' }
  | { kind: 'not-found' }
  | { kind: 'ok'; bytes: Buffer; contentType: string; fileName: string; disposition: 'inline' | 'attachment' };

/** 安全文件名：fileRef basename 剔除控制字符/引号/反斜杠（路由再 encodeURIComponent 拼 filename*）。 */
export function safeFileName(fileRef: string): string {
  return basename(fileRef).replace(/[\u0000-\u001f\u007f"\\]/g, '') || 'file';
}

export async function readSpaceBytes(team: TeamFilesContext, ownerSpace: 'task' | 'subtask', ownerId: string, fileRef: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string }> {
  const baseUrl = team.bound.taskApiBase;
  const accessToken = team.bound.team.accessToken;
  return ownerSpace === 'task'
    ? await readTaskFileBytes({ baseUrl, accessToken, taskId: ownerId, fileRef, maxBytes })
    : await readSubTaskFileBytes({ baseUrl, accessToken, subTaskId: ownerId, fileRef, maxBytes });
}

export const TEXT_CONTENT_TYPE: Record<string, string> = {
  markdown: 'text/markdown; charset=utf-8',
  text: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  yaml: 'application/yaml; charset=utf-8',
};

/** 内容代理：白名单实时重算 + 需求→轮→任务归属校验；ref 未命中统一 404（不泄露存在性）。
 *  inline：图片 png/jpeg/webp≤8MiB、文本 md/txt/json/yaml≤2MiB（含 NUL → 422）；svg/other 拒绝内联。
 *  attachment：任意类型 ≤20MiB，Content-Type:application/octet-stream。上游读取失败 → AdapterError（422）。 */
export async function getDeliverableContent(opts: {
  projectId: number; requirementId: number; teamTaskId: string | null;
  ref: string; roundNo?: number; disposition: 'inline' | 'attachment';
}): Promise<ContentResult> {
  const ctx = await resolveRoundContext(opts.requirementId, opts.teamTaskId, opts.roundNo);
  if (!ctx) return { kind: 'round-not-found' };
  if (ctx.state !== 'team') return { kind: 'not-found' };   // no-task/solo：白名单为空，任何 ref 统一 404
  const team = await loadTeamContext(opts.projectId, opts.requirementId, ctx.taskId!);
  const whitelist = await loadWhitelist(team);
  const hit = whitelist.get(opts.ref);
  if (!hit) return { kind: 'not-found' };
  // 双重防线：解析出的 owner id 必须 ∈ {本轮主任务 id} ∪ {getTeamTask subTasks ids}
  const ownerOk = hit.ownerSpace === 'task'
    ? hit.ownerId === team.taskId
    : team.subTaskIds.has(hit.ownerId);
  if (!ownerOk) return { kind: 'not-found' };

  const name = hit.item.name || basename(opts.ref);
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  const size = Number.isFinite(hit.item.size) ? hit.item.size : 0;
  const fileName = safeFileName(opts.ref);

  if (opts.disposition === 'inline') {
    if (ext === 'svg') throw new AdapterError('SVG 可能携带脚本，不支持在线预览，请下载查看');
    if (kind === 'image') {
      if (size > IMAGE_INLINE_MAX_BYTES) throw new AdapterError('图片超过 8MiB 上限，请下载');
      const { bytes, contentType } = await readSpaceBytes(team, hit.ownerSpace, hit.ownerId, opts.ref, IMAGE_INLINE_MAX_BYTES);
      const headerMime = contentType.split(';')[0].trim().toLowerCase();
      const mime = headerMime === 'image/png' || headerMime === 'image/jpeg' || headerMime === 'image/webp'
        ? headerMime
        : sniffImageMime(bytes);
      if (!mime) throw new AdapterError('附件不是受支持的图片格式（仅 png/jpeg/webp）');
      return { kind: 'ok', bytes, contentType: mime, fileName, disposition: 'inline' };
    }
    if (kind === 'markdown' || kind === 'text' || kind === 'json' || kind === 'yaml') {
      if (size > TEXT_PREVIEW_MAX_BYTES) throw new AdapterError('文件超过 2MiB 在线预览上限，请下载');
      const { bytes } = await readSpaceBytes(team, hit.ownerSpace, hit.ownerId, opts.ref, TEXT_PREVIEW_MAX_BYTES);
      if (bytes.includes(0)) throw new AdapterError('该文件不是可预览的文本');
      return { kind: 'ok', bytes, contentType: TEXT_CONTENT_TYPE[kind], fileName, disposition: 'inline' };
    }
    throw new AdapterError('该类型不支持在线预览，请下载');
  }

  // attachment（单文件下载）：任意类型，不信任上游头
  if (size > DOWNLOAD_MAX_BYTES) throw new AdapterError('文件超过 20MiB 下载上限');
  const { bytes } = await readSpaceBytes(team, hit.ownerSpace, hit.ownerId, opts.ref, DOWNLOAD_MAX_BYTES);
  return { kind: 'ok', bytes, contentType: 'application/octet-stream', fileName, disposition: 'attachment' };
}

/* ---------------- C) 打包端点（勾选批量 + 全部打包，设计 §3.3） ---------------- */

export type ZipResult =
  | { kind: 'round-not-found' }
  | { kind: 'not-found' }
  | { kind: 'ok'; stream: Readable; fileName: string; skippedPre: number };

interface ZipPlanEntry {
  fileRef: string;
  size: number;
  lastModified: string | null;
  ownerSpace: 'task' | 'subtask';
  ownerId: string;
  stage: string;
  agent: string;
  subTaskId: string | null;
  baseEntry: string;
  entry: string;
}

function entryBaseName(ctx: RoundContext, ownerSpace: 'task' | 'subtask', ownerId: string, fileRef: string): string {
  const root = ctx.roundNo === null ? 'legacy' : `round-${ctx.roundNo}`;
  const prefix = expectedPrefix(ownerSpace, ownerId);
  const rel = fileRef.startsWith(prefix) ? fileRef.slice(prefix.length) : fileRef;
  return ownerSpace === 'task' ? `${root}/task/${rel}` : `${root}/subtasks/${ownerId}/${rel}`;
}

/** 撞名追加 __n（文件名干，保留扩展名；无扩展名则末尾追加）。 */
function appendSuffix(name: string, n: number): string {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  if (dot > slash + 1) return name.slice(0, dot) + `__${n}` + name.slice(dot);
  return name + `__${n}`;
}

/** 条目名规划：字典序处理 + 大小写不敏感撞名防御（确定性）+ assertSafeEntryName 校验。 */
function planEntryNames(ctx: RoundContext, raw: Array<Omit<ZipPlanEntry, 'baseEntry' | 'entry'>>): ZipPlanEntry[] {
  const withBase: ZipPlanEntry[] = raw.map(e => ({
    ...e,
    baseEntry: entryBaseName(ctx, e.ownerSpace, e.ownerId, e.fileRef),
    entry: '',
  }));
  withBase.sort((a, b) => Buffer.compare(Buffer.from(a.baseEntry, 'utf8'), Buffer.from(b.baseEntry, 'utf8')));
  const used = new Set<string>();
  for (const e of withBase) {
    let name = e.baseEntry;
    if (used.has(name.toLowerCase())) {
      let n = 2;
      let cand = appendSuffix(name, n);
      while (used.has(cand.toLowerCase())) { n++; cand = appendSuffix(name, n); }
      name = cand;
    }
    used.add(name.toLowerCase());
    e.entry = name;
  }
  return withBase;
}

function toPlanEntry(f: ListedFile, team: TeamFilesContext): Omit<ZipPlanEntry, 'baseEntry' | 'entry'> {
  const attr = deriveAttribution(f.ownerSpace, f.ownerId, team);
  const lm = cstToUtc(f.item.lastModified);
  return {
    fileRef: f.item.fileRef,
    size: Number.isFinite(f.item.size) ? f.item.size : 0,
    lastModified: lm ? lm.toISOString() : null,
    ownerSpace: f.ownerSpace,
    ownerId: f.ownerId,
    stage: attr.stage,
    agent: attr.agent,
    subTaskId: attr.subTaskId,
  };
}

/** 打包：refs 缺省/空 = 全部最终结果产物（REQ-2026-1711：主任务最新版本 Result 引用集 ∩ 空间列表）；
 *  显式 refs ⊆ 白名单全集（任一未命中 → 404，零改动）。
 *  预检（发响应头前）：数量>500 / Σsize>200MiB / 空 → 422 中文提示。流式写出（内存峰值 ≈ 单文件 + 目录元数据）。
 *  X-Deliverables-Skipped 头 = 预知的超 20MiB 单文件跳过数；运行期读取失败另记入 manifest.skipped（权威）。 */
export async function buildDeliverablesZip(opts: {
  projectId: number; requirementId: number; teamTaskId: string | null; requirementCode: string;
  roundNo?: number; refs?: string[];
}): Promise<ZipResult> {
  const ctx = await resolveRoundContext(opts.requirementId, opts.teamTaskId, opts.roundNo);
  if (!ctx) return { kind: 'round-not-found' };
  if (ctx.state !== 'team') throw new AdapterError('本轮暂无可打包的结果产物');
  const team = await loadTeamContext(opts.projectId, opts.requirementId, ctx.taskId!);

  let planRaw: Array<Omit<ZipPlanEntry, 'baseEntry' | 'entry'>>;
  if (!opts.refs || opts.refs.length === 0) {
    // 全部打包（REQ-2026-1711 设计 §3.3）：打包面 = 最终结果引用集（段内降级跳过失败/失效引用）。
    // listTaskResults 失败上抛 422（交互端点显式失败）；无顶层 Result → 空面 → 预检 422「本轮暂无可打包的结果产物」
    const results = await listTaskResults({ baseUrl: team.bound.taskApiBase, accessToken: team.bound.team.accessToken, taskId: team.taskId });
    const final = results[0];
    const { files } = final ? await listFinalResultFiles(team, final) : { files: [] as ListedFile[] };
    planRaw = files.map(f => toPlanEntry(f, team));
  } else {
    // 显式 refs ⊆ 白名单全集（全前缀实时重算）；任一未命中 → 404；按 fileRef 去重（首见保留）
    const whitelist = await loadWhitelist(team);
    const seen = new Set<string>();
    planRaw = [];
    for (const ref of opts.refs) {
      const hit = whitelist.get(ref);
      if (!hit) return { kind: 'not-found' };
      const ownerOk = hit.ownerSpace === 'task' ? hit.ownerId === team.taskId : team.subTaskIds.has(hit.ownerId);
      if (!ownerOk) return { kind: 'not-found' };
      if (seen.has(ref)) continue;
      seen.add(ref);
      planRaw.push(toPlanEntry(hit, team));
    }
  }

  // 预检（发响应头之前，可正常返回 JSON 错误）
  if (planRaw.length > ZIP_MAX_ENTRIES) throw new AdapterError(`超出打包数量上限 ${ZIP_MAX_ENTRIES} 份，请分批勾选`);
  const totalSize = planRaw.reduce((sum, e) => sum + e.size, 0);
  if (totalSize > ZIP_MAX_TOTAL_BYTES) throw new AdapterError('超出打包总大小上限 200MiB，请分批勾选');
  if (planRaw.length === 0) throw new AdapterError('本轮暂无可打包的结果产物');

  const planned = planEntryNames(ctx, planRaw);
  // 预知超 20MiB 单文件 → read 闭包直接拒绝（记入 manifest.skipped），并计入 X-Deliverables-Skipped 头
  const skippedPre = planned.filter(e => e.size > DOWNLOAD_MAX_BYTES).length;
  const entries: ZipSourceEntry[] = planned.map(e => ({
    entry: e.entry,
    fileRef: e.fileRef,
    size: e.size,
    lastModified: e.lastModified,
    stage: e.stage,
    agent: e.agent,
    subTaskId: e.subTaskId,
    read: async () => {
      if (e.size > DOWNLOAD_MAX_BYTES) throw new AdapterError(`超过单文件 20MiB 读取上限`);
      return (await readSpaceBytes(team, e.ownerSpace, e.ownerId, e.fileRef, DOWNLOAD_MAX_BYTES)).bytes;
    },
  }));

  const stream = buildDeliverablesZipStream({
    entries,
    manifest: {
      requirementCode: opts.requirementCode,
      roundNo: ctx.roundNo,
      legacy: ctx.legacy,
      taskId: ctx.taskId,
      generatedAt: new Date().toISOString(),
    },
    maxTotalBytes: ZIP_MAX_TOTAL_BYTES,
  });
  const fileName = ctx.roundNo === null
    ? `${opts.requirementCode}-legacy-deliverables.zip`
    : `${opts.requirementCode}-round-${ctx.roundNo}-deliverables.zip`;
  return { kind: 'ok', stream, fileName, skippedPre };
}