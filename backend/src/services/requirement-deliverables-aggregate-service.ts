import { AdapterError } from '../domain/ports';
import { listRoundRows, type RoundRow } from './requirement-round-service';
import {
  resolveRoundContext, loadTeamContext, loadSpaceIndex, deriveAttribution, kindOfExt, extOf, basename,
  safeFileName, readSpaceBytes, expectedPrefix, mapPool,
  MAX_SUBTASK_FANOUT, MAX_AGG_ITEMS, TEXT_PREVIEW_MAX_BYTES, IMAGE_INLINE_MAX_BYTES, DOWNLOAD_MAX_BYTES,
  ZIP_MAX_ENTRIES, ZIP_MAX_TOTAL_BYTES, TEXT_CONTENT_TYPE,
  type RoundContext, type TeamFilesContext, type ListedFile, type DeliverableKind, type FinalResultMeta, type Attribution,
} from './requirement-deliverables-service';
import { listTaskResults, cstToUtc, type TeamTaskResult } from '../adapters/agentteams-task';
// REQ-2026-1728（P2-B6，additive）：主任务状态中文标签复用既有常量（requirement-team-service additive export）
import { TEAM_TASK_STATUS_LABEL } from './requirement-team-service';
import {
  collectMergeRequests, deriveRoundWindow, parseCodeupRefKeys,
  type MergedCommitItem, type MrItem,
} from './round-evidence-service';
import { resolveRepoRefKeys } from './stats-service';
import { requireYunxiao, yunxiaoProviderOf } from './yunxiao-credential-service';
import { getRegionCommit, getRegionCommitDiffPaths, yunxiaoUpstreamStatus, type YunxiaoConn } from '../adapters/yunxiao';
import { fileBlob } from '../adapters/repo-context';
import { sniffImageMime } from './task-comparison';
import { buildDeliverablesZipStream, type ZipSourceEntry } from './requirement-deliverables-zip';
import type { Readable } from 'node:stream';

/**
 * REQ-2026-1725：交付成果聚合（三类来源 / 全部 Result 版本 / 元数据 only）+ 单项重试 + 仓库文档内容 + 跨来源打包。
 * REQ-2026-1728（additive）：envelope 新增 taskData（每覆盖轮 mainTask/subTasks/finalResult，P2-B1..B10）——
 *   复用同轮既有 getTeamTask/listTaskResults 结果组装，零新增上游调用；既有 items 构造/DEDUP/VER/CAT/AVAIL/
 *   排序/状态机/错误文案逐字零改动（RL-2）；契约 = docs/design/2026-12-25-req-2026-1728-deliverables-phase2.md §9。
 * 契约唯一来源：子任务 01MAN97QBN41NPSFVHZ53DM61Q Result 文件 contracts/req-2026-1725-deliverables-aggregate.md
 *   （SR/DEDUP/VER/CAT/CORE/AVAIL/AV/SEC/SIZE/CMP 规则 ID 均指该契约）。
 * 既有 1708/1711 三端点逐字节零改动（CMP-1）；本服务纯新增，复用其 additive exports。
 * 硬边界（沿用 1708/1683）：零 DB 写、零云效/AC 上游写、零新增定时器/轮询、不推进队列、不自动验收、
 * 不写 requirement.status；仅 SELECT + best-effort 只读上游 GET。无新增表、无迁移。
 * 归属构造性保证：taskId 取自轮次行/需求行，subTaskId 取自 getTeamTask 响应，绝不取客户端入参（SEC-3）。
 *
 * 契约解释（TL 已裁定批准，2026-12-25 REQ-2026-1725 review 节点 planRevision 6；评审与后续维护按裁定口径核对）：
 * 1) CAT 分类按两趟序冻结：先名称/类型/repoPath 规则（CAT-1→6 序，首命中即停），再 stage 规则
 *    （clarify→design / review→review / test→qa），最后未分类兜底（CAT-02「名字优先于 stage」冻结断言）。14 个冻结样例全部满足。
 * 2) §3.3 T1 与 DL-12/AV-1 reconciliation：绑定/getTeamTask/listTaskResults 失败 = 结果未知（非「无结果」）——
 *    有存活条目（含仓库段）→ state=ok + degraded；零条目 → unavailable；上下文成功且确实零 Result → no-final-result
 *    （附件/repo 条目保留不丢弃）。SpaceIndex 可选字段 failCode/truncated/truncatedKeys 为 additive 扩展。
 * 3) repo-content 读取 URL 按 TL 裁定的实测形态 GET /oapi/v1/codeup/repositories/{repoId}/files/{encodeURIComponent(filePath)}?ref=<commit>
 *    （原 files/blobs?filePath= 实测 404；见 repo-context.fileBlob 注释与 BE 探针日志）。
 */

/* ---------------- 上限常量（契约 §3.4 冻结） ---------------- */

export const ROUND_FANOUT_MAX = 10;      // rounds=all 轮次上限（最近优先）
export const ROUND_CONCURRENCY = 2;      // 轮次间并发
export const REPO_COMMIT_CAP = 10;       // 每轮归属合入提交上限
export const REPO_FILES_CAP = 200;       // 单提交文档候选上限

/* ---------------- DTO（契约 §1.2 逐字段冻结） ---------------- */

export type AggregateSourceType = 'agent-result' | 'task-attachment' | 'repo-commit';
export type AggregateAvailability = 'ok' | 'missing' | 'unverified' | 'forbidden' | 'unavailable';
export type AggregateCategory = 'evidence' | 'data' | 'design' | 'review' | 'qa' | 'summary' | 'unclassified';
export type AggregateState = 'ok' | 'empty' | 'no-task' | 'solo' | 'unavailable' | 'no-final-result';

export interface AggregateRepoRef {
  repoId: string; repoName: string; commitSha: string; path: string;
  mrLocalId: number | null; matchBasis: 'branch' | 'title'; webUrl: string | null;
}

export interface AggregateItem {
  itemKey: string;
  sourceType: AggregateSourceType;
  sourceRef: string;
  version: number | null;
  resultId: string | null;
  resultStatus: string | null;
  versionState: 'current' | 'superseded' | null;
  overwrittenBy: number | null;
  isFinal: boolean;
  isCore: boolean;
  roundNo: number | null;
  taskId: string | null;
  subTaskId: string | null;
  subTaskTitle: string | null;
  ownerSpace: 'task' | 'subtask' | 'repo';
  stage: string;
  stageLabel: string;
  stageSource: 'role' | 'title' | 'main-task' | 'none' | 'workflow'; // REQ-2026-1733 additive：显式编排阶段来源（Attribution 扩列编译必需，既有值域零变化）
  agent: string;
  agentRole: string;
  repo: AggregateRepoRef | null;
  name: string;
  size: number | null;
  lastModified: string | null;
  kind: DeliverableKind;
  ext: string;
  category: AggregateCategory;
  categoryLabel: string;
  availability: AggregateAvailability;
  availabilityReason: string | null;
  retryable: boolean;
  previewable: boolean;
  downloadable: boolean;
}

export interface AggregateSources {
  agentResult: { items: number; owners: number };
  taskAttachment: { items: number };
  repoCommit: { items: number; commits: number };
}

/* ---------------- REQ-2026-1728（P2-B，additive）：任务数据明细 DTO ----------------
 * 契约 = docs/design/2026-12-25-req-2026-1728-deliverables-phase2.md §9（P2-B1..B10）。
 * 仅 additive：既有 envelope 字段/items 字段表/排序/状态机/错误表逐字零改动（RL-2）；
 * 组装复用同轮既有 getTeamTask/listTaskResults 调用结果，零新增上游调用、元数据 only（P2-B7）。 */

/** P2-B3：主任务交付卡元数据（执行者/状态/交付总结/遗留问题取数；全部来自既有上游调用） */
export interface MainTaskCard {
  taskId: string;
  /** getTeamTask 任务原标题（缺失空串） */
  title: string;
  /** AC 主任务状态原样透传 */
  status: string;
  /** TEAM_TASK_STATUS_LABEL 映射（未知原样） */
  statusLabel: string;
  /** assignedTo.displayName（TL；缺失空串） */
  assigneeName: string;
  /** 团队快照岗位角色（loadTeamContext tlRole 既有口径；未匹配空串） */
  assigneeRole: string;
  /** 最新顶层 Result（version 降序首位，不过滤 status）；无顶层 Result / listTaskResults 失败 → null */
  result: {
    resultId: string;
    version: number;
    /** Result status 原样 */
    status: string;
    /** cstToUtc 归一 UTC ISO（解析失败 null） */
    submittedAt: string | null;
    /** TeamTaskResult.summary 原样（缺失空串） */
    summary: string;
    /** P2-B5 确定性抽取；未注明 null */
    issues: string | null;
    /** new Set(fileRefs).size（Result 引用计数，含指向子任务空间的引用） */
    fileRefCount: number;
  } | null;
}

/** P2-B4：子任务卡（buildSubTaskDtos 输出 TeamSubTaskDto 的字段子集，getTeamTask 原序保留；
 *  含全部子任务，不受 MAX_SUBTASK_FANOUT 文件列表扇出上限影响） */
export interface SubTaskCard {
  subTaskId: string;
  title: string;
  status: string;
  statusLabel: string;
  stage: string;
  stageLabel: string;
  stageSource: 'role' | 'title' | 'none' | 'workflow'; // REQ-2026-1733 合并语义修复：本值域承接 buildSubTaskDtos 已扩列的 TeamSubTaskDto.stageSource（1728 新增接口与本需求 AC3 扩列的编译期交集）
  assigneeName: string;
  assigneeRole: string;
  /** UTC ISO（cstToUtc 归一；缺失 null） */
  createdAt: string | null;
}

/** P2-B2：每覆盖轮一条任务数据明细（current 恰 1 条；all 与 roundsCovered 同序同集合；legacy roundNo=null） */
export interface RoundTaskData {
  roundNo: number | null;
  taskId: string | null;
  channel: 'team' | 'solo';
  /** 本轮聚合状态（与单轮状态机同口径，P2-B8） */
  state: AggregateState;
  /** no-task/solo/loadTeamContext 失败 → null */
  mainTask: MainTaskCard | null;
  /** no-task/solo/上下文失败 → [] */
  subTasks: SubTaskCard[];
  /** 本轮主任务最新顶层 Result 元信息（1711 既有类型） */
  finalResult: FinalResultMeta | null;
}

export interface AggregateDto {
  roundNo: number | null;
  roundsMode: 'current' | 'all';
  roundsCovered: number[];
  legacy: boolean;
  channel: 'team' | 'solo';
  taskId: string | null;
  state: AggregateState;
  items: AggregateItem[];
  total: number;
  truncated: boolean;
  degraded: string[];
  generatedAt: string;
  finalResult: FinalResultMeta | null;
  sources: AggregateSources;
  /** REQ-2026-1728 additive：每覆盖轮的任务数据明细（旧客户端忽略零感知，P2-B1） */
  taskData: RoundTaskData[];
}

/* ---------------- itemKey（契约 §1.2：base64url(JSON {r,t,s,v})，无 padding；服务端重算校验） ---------------- */

export function encodeItemKey(r: number | null, t: AggregateSourceType, s: string, v: string | null): string {
  return Buffer.from(JSON.stringify({ r, t, s, v }), 'utf8').toString('base64url');
}

/** 解码 + 结构校验 + 规范化往返校验（防伪造/非规范编码）；非法 → null（路由 400「产物标识无效」）。 */
export function decodeItemKey(key: string): { r: number | null; t: AggregateSourceType; s: string; v: string | null } | null {
  try {
    const j = JSON.parse(Buffer.from(key, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (!j || typeof j !== 'object') return null;
    if (j.t !== 'agent-result' && j.t !== 'task-attachment' && j.t !== 'repo-commit') return null;
    if (typeof j.s !== 'string' || j.s.length < 1 || j.s.length > 512) return null;
    if (!(j.r === null || (typeof j.r === 'number' && Number.isInteger(j.r) && j.r > 0))) return null;
    if (!(j.v === null || typeof j.v === 'string')) return null;
    const out = { r: j.r as number | null, t: j.t as AggregateSourceType, s: j.s, v: j.v as string | null };
    if (encodeItemKey(out.r, out.t, out.s, out.v) !== key) return null;   // 规范化往返
    return out;
  } catch {
    return null;
  }
}

/* ---------------- CAT 分类（契约 §2 + CAT-02 名字优先于 stage；纯函数，首命中即停） ---------------- */

const CATEGORY_LABEL: Record<AggregateCategory, string> = {
  evidence: '证据', data: '数据', design: '设计', review: '评审', qa: 'QA', summary: '摘要报告', unclassified: '未分类',
};

export function classifyCategory(input: {
  name: string; ext: string; kind: DeliverableKind; stage: string;
  sourceType: AggregateSourceType; repoPath: string | null;
}): { category: AggregateCategory; categoryLabel: string } {
  const lower = input.name.toLowerCase();
  const zh = input.name;
  const hit = (c: AggregateCategory) => ({ category: c, categoryLabel: CATEGORY_LABEL[c] });
  // 趟 1：名称/类型/repoPath 规则（CAT-1→6 序，名字优先于 stage——CAT-02 冻结断言）
  if (input.ext === 'log' || input.kind === 'image'
    || /(evidence|receipt|diff|fault|run-meta|screenshot|shot|trace|verify|probe)/.test(lower)
    || /证据|回执|截图|日志|探针|差异|故障/.test(zh)) return hit('evidence');
  if (input.kind === 'json' || input.kind === 'yaml' || ['jsonl', 'csv', 'tsv', 'sql'].includes(input.ext)
    || /(metrics|baseline|inventory|sample)/.test(lower) || /数据|基线|样例|盘点|指标/.test(zh)) return hit('data');
  if (/(design|spec|contract|architecture|readme)/.test(lower) || /设计|规格|契约|架构|说明/.test(zh)
    || (input.repoPath != null && input.repoPath.startsWith('docs/design/'))) return hit('design');
  if (/review/.test(lower) || /评审|审查|复盘/.test(zh)) return hit('review');
  if (/(^|[^a-z])(qa|test)([^a-z]|$)/.test(lower) || /验收|测试|验证|质量/.test(zh)) return hit('qa');
  if (/(report|summary|final)/.test(lower) || /报告|摘要|总结|终验/.test(zh)) return hit('summary');
  // 趟 2：stage 规则（CAT-3/4/5 的 stage 条件）
  if (input.stage === 'clarify') return hit('design');
  if (input.stage === 'review') return hit('review');
  if (input.stage === 'test') return hit('qa');
  return hit('unclassified');
}

/* ---------------- AVAIL 文案（契约 §5 冻结） ---------------- */

const AVAIL_REASON = {
  forbidden: '无权限读取该来源（凭证失效或缺少权限点），请恢复授权后重试',
  missing: '引用文件未在任务文件空间登记（可能未上传或已删除），可重试',
  unverifiedPages: `文件列表超过 20 页上限，该引用存在性未核实，可重试`,
  unverifiedFanout: `子任务超过 ${MAX_SUBTASK_FANOUT} 个，该引用存在性未核实，可重试`,
  outOfRound: '引用指向本轮任务之外的文件空间，不予聚合',
  repoForbidden: '仓库提交来源无权限（权限点缺失），请恢复授权后重试',
  repoWindowMissing: '本轮开始时间缺失，无法按窗口归属仓库提交',
  repoPathMissing: '该文件不在合入提交变更集中（可能已删除或移动），可重试',
  gone: '该引用已不在来源中（文件可能已删除或移动）',
} as const;

function unavailableReason(msg: string): string {
  return `来源暂不可用（上游异常：${msg}），可重试`;
}
function repoUnavailableReason(msg: string): string {
  return `仓库提交来源暂不可用（上游异常：${msg}），可重试`;
}

/** AC 上游错误分类（消费适配器 additive code；消息兜底）：401/403 → forbidden，其余 → unavailable */
function classifyAcError(code: string | undefined, msg: string): { availability: AggregateAvailability; reason: string } {
  if (code === 'AC_UNAUTHORIZED' || /凭证已失效/.test(msg)) {
    return { availability: 'forbidden', reason: AVAIL_REASON.forbidden };
  }
  return { availability: 'unavailable', reason: unavailableReason(msg) };
}

/** 云效上游错误分类（既有 yunxiaoUpstreamStatus；401/403/凭证未配置 → forbidden） */
function classifyYunxiaoError(e: unknown): { availability: AggregateAvailability; reason: string } {
  const st = yunxiaoUpstreamStatus(e);
  const msg = e instanceof Error ? e.message : String(e);
  if (st === 401 || st === 403 || (e instanceof AdapterError && /凭证未配置|凭证无法解密/.test(e.message))) {
    return { availability: 'forbidden', reason: AVAIL_REASON.repoForbidden };
  }
  return { availability: 'unavailable', reason: repoUnavailableReason(msg) };
}

/* ---------------- 类型/大小判定（SIZE，size=null 与 0 语义不同） ---------------- */

function sizeFlags(kind: DeliverableKind, ext: string, size: number | null): { previewable: boolean; downloadable: boolean } {
  const textKind = kind === 'markdown' || kind === 'text' || kind === 'json' || kind === 'yaml';
  const previewable = size === null
    ? (textKind || kind === 'image')
    : (textKind && size <= TEXT_PREVIEW_MAX_BYTES) || (kind === 'image' && size <= IMAGE_INLINE_MAX_BYTES);
  const downloadable = size === null || size <= DOWNLOAD_MAX_BYTES;
  return { previewable, downloadable };
}

function finiteSize(v: unknown): number | null {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function isoOrNull(v: unknown): string | null {
  const d = cstToUtc(v);
  return d ? d.toISOString() : null;
}

/* ---------------- CORE-1 / 排序（契约 §1.5 / §4.1 冻结） ---------------- */

function isCoreOf(kind: DeliverableKind, category: AggregateCategory, versionState: 'current' | 'superseded' | null): boolean {
  return kind === 'markdown' && (category === 'summary' || category === 'design' || category === 'qa' || category === 'review')
    && versionState !== 'superseded';
}

/** 稳定全序：isFinal 降序 → roundNo 降序（null 最后）→ current 优先 → lastModified 降序（null 最后）→ sourceRef 升序 */
function cmpAggItems(a: AggregateItem, b: AggregateItem): number {
  if (a.isFinal !== b.isFinal) return a.isFinal ? -1 : 1;
  if (a.roundNo !== b.roundNo) {
    if (a.roundNo === null) return 1;
    if (b.roundNo === null) return -1;
    return b.roundNo - a.roundNo;
  }
  const sa = a.versionState === 'superseded' ? 1 : 0;
  const sb = b.versionState === 'superseded' ? 1 : 0;
  if (sa !== sb) return sa - sb;
  const ta = a.lastModified ? Date.parse(a.lastModified) : null;
  const tb = b.lastModified ? Date.parse(b.lastModified) : null;
  if (ta === null && tb !== null) return 1;
  if (tb === null && ta !== null) return -1;
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  return a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
}

/* ---------------- REQ-2026-1728（P2-B5/B6，additive）：遗留问题抽取与主任务卡组装 ---------------- */

/** P2-B5 输出上限：超出截断追加「…」 */
const ISSUES_MAX_CHARS = 2000;

function capIssues(s: string): string {
  return s.length > ISSUES_MAX_CHARS ? s.slice(0, ISSUES_MAX_CHARS) + '…' : s;
}

/** P2-B5 遗留问题确定性抽取（纯函数：无随机/无当前时间/无 LLM）。规则按序首命中即停：
 *  1. 标题节：首个 markdown 标题含「遗留」的行，取其后连续行至下一个级别 ≤ 该标题级的标题行或文本末尾；
 *     trim 后非空 → 返回；为空 → 进入规则 2（多节取首个）；
 *  2. 标签行：首个「遗留/遗留问题/遗留事项：…」行（可带列表符/加粗），返回捕获组 trim（单行不续行）；
 *  3. 均未命中 → null（FE 显「交付总结未注明」，不虚构）。summary 原样全文同时展示，不隐藏信息。 */
export function extractIssuesFromSummary(summary: string): string | null {
  const text = String(summary ?? '');
  if (!text) return null;
  const lines = text.split(/\r?\n/);
  const headingRe = /^\s{0,3}(#{1,6})\s+/;
  // 规则 1：标题节（首个含「遗留」的标题）
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s{0,3}(#{1,6})\s+.*遗留/.exec(lines[i]);
    if (!m) continue;
    const level = m[1].length;
    const body: string[] = [];
    for (let j = i + 1; j < lines.length; j++) {
      const h = headingRe.exec(lines[j]);
      if (h && h[1].length <= level) break;
      body.push(lines[j]);
    }
    const section = body.join('\n').trim();
    if (section) return capIssues(section);
    break;   // 首个标题节为空 → 进入规则 2（不看后续标题节）
  }
  // 规则 2：标签行（单行，不续行）
  for (const line of lines) {
    const m = /^\s*(?:[-*]\s*)?(?:\*\*)?遗留(?:问题|事项)?(?:\*\*)?\s*[:：]\s*(\S.*)$/.exec(line);
    if (m) return capIssues(m[1].trim());
  }
  return null;
}

/** P2-B6 主任务状态中文标签：复用 TEAM_TASK_STATUS_LABEL，未知原样透传。
 *  测试替身可能未提供该 additive export（1725 范式模块替身）——缺失时按未知状态原样透传，语义一致。 */
function mainTaskStatusLabel(status: string): string {
  return TEAM_TASK_STATUS_LABEL?.[status] || status;
}

/** P2-B3 主任务卡组装：元数据来自 loadTeamContext（同轮既有 getTeamTask），result 来自顶层最新 Result。 */
function buildMainTaskCard(team: TeamFilesContext, top: TeamTaskResult | null): MainTaskCard {
  return {
    taskId: team.taskId,
    title: team.mainTaskTitle,
    status: team.mainTaskStatus,
    statusLabel: mainTaskStatusLabel(team.mainTaskStatus),
    assigneeName: team.tlName,
    assigneeRole: team.tlRole,
    result: top ? {
      resultId: top.resultId,
      version: top.version,
      status: top.status,
      submittedAt: isoOrNull(top.raw.submittedAt),
      summary: top.summary,
      issues: extractIssuesFromSummary(top.summary),
      fileRefCount: new Set(top.fileRefs).size,
    } : null,
  };
}

/** P2-B4 子任务卡集合：TeamSubTaskDto 字段子集，getTeamTask 原序（Map 插入序）保留；含全部子任务。 */
function subTaskCardsOf(team: TeamFilesContext): SubTaskCard[] {
  return [...team.subDtoById.values()].map(s => ({
    subTaskId: s.subTaskId, title: s.title,
    status: s.status, statusLabel: s.statusLabel,
    stage: s.stage, stageLabel: s.stageLabel, stageSource: s.stageSource,
    assigneeName: s.assigneeName, assigneeRole: s.assigneeRole,
    createdAt: s.createdAt,
  }));
}

/* ---------------- 任务空间段（契约 §3.1：agent-result 全版本 + task-attachment） ---------------- */

interface TaskSegment {
  items: AggregateItem[];
  degraded: string[];
  finalResult: FinalResultMeta | null;
  /** 上下文/结果查询可预期失败（零条目时判 unavailable 的依据） */
  contextFailed: boolean;
  resultsCount: number;
  totalFileRefs: number;
  owners: Set<string>;
  /** REQ-2026-1728（additive）：主任务卡（loadTeamContext 失败 → null；listTaskResults 失败保留元数据 result=null） */
  mainTask: MainTaskCard | null;
  /** REQ-2026-1728（additive）：子任务卡集合（上下文失败 → []） */
  subTasks: SubTaskCard[];
}

/** fileRef 前缀解析产出空间（SEC-3：仅用于归属派生，白名单校验另行重算） */
function parseOwner(fileRef: string): { ownerSpace: 'task' | 'subtask'; ownerId: string } | null {
  const t = /^shared\/tasks\/([^/]+)\//.exec(fileRef);
  if (t) return { ownerSpace: 'task', ownerId: t[1] };
  const s = /^shared\/subtasks\/([^/]+)\//.exec(fileRef);
  if (s) return { ownerSpace: 'subtask', ownerId: s[1] };
  return null;
}

async function collectTaskSegment(
  projectId: number, requirementId: number, ctx: RoundContext,
): Promise<TaskSegment> {
  const empty: TaskSegment = { items: [], degraded: [], finalResult: null, contextFailed: false, resultsCount: 0, totalFileRefs: 0, owners: new Set(), mainTask: null, subTasks: [] };
  let team: TeamFilesContext;
  try {
    team = await loadTeamContext(projectId, requirementId, ctx.taskId!);
  } catch (e) {
    if (e instanceof AdapterError) return { ...empty, contextFailed: true, degraded: [e.message] };
    throw e;
  }
  // REQ-2026-1728（additive）：任务数据明细——复用同轮既有 getTeamTask 结果，零新增上游调用
  const subTasks = subTaskCardsOf(team);
  const mainTaskMeta = buildMainTaskCard(team, null);
  let results: TeamTaskResult[];
  try {
    results = await listTaskResults({
      baseUrl: team.bound.taskApiBase, accessToken: team.bound.team.accessToken,
      taskId: team.taskId, includeSubTasks: true,   // 1514 既有 additive 参数（零适配器改动）
    });
  } catch (e) {
    // P2-B3：listTaskResults 失败而 getTeamTask 成功 → mainTask 保留元数据、result=null + 既有 degraded
    if (e instanceof AdapterError) return { ...empty, contextFailed: true, degraded: [e.message], mainTask: mainTaskMeta, subTasks };
    throw e;
  }

  // 按 Result 归属分组（null=顶层），各组 version 降序；不过滤 status（VER-2）
  const byOwner = new Map<string, TeamTaskResult[]>();
  for (const r of results) {
    const key = r.subTaskId ?? '';
    if (!byOwner.has(key)) byOwner.set(key, []);
    byOwner.get(key)!.push(r);
  }
  for (const list of byOwner.values()) list.sort((a, b) => b.version - a.version);
  const latestVersionByOwner = new Map<string, number>();
  for (const [key, list] of byOwner) latestVersionByOwner.set(key, list[0]?.version ?? 0);
  // 同归属同 fileRef 的最高引用版本（VER-3 overwrittenBy）
  const maxRefVersion = new Map<string, number>();
  for (const [key, list] of byOwner) {
    for (const r of list) {
      for (const ref of new Set(r.fileRefs)) {
        const k = `${key}\u0000${ref}`;
        maxRefVersion.set(k, Math.max(maxRefVersion.get(k) ?? 0, r.version));
      }
    }
  }

  const topList = byOwner.get('') ?? [];
  const final = topList[0] ?? null;
  const finalResult: FinalResultMeta | null = final ? {
    resultId: final.resultId, version: final.version, status: final.status,
    submittedAt: isoOrNull(final.raw.submittedAt),
  } : null;
  const finalRefs = new Set(final ? final.fileRefs : []);

  const idx = await loadSpaceIndex(team);
  const degraded: string[] = [...idx.degraded];
  if (team.fanoutTruncated) {
    degraded.push(`子任务超过 ${MAX_SUBTASK_FANOUT} 个，仅聚合前 ${MAX_SUBTASK_FANOUT} 个子任务空间的引用产物`);
  }
  const failedByKey = new Map(idx.failed.map(f => [`${f.spec.ownerSpace}:${f.spec.ownerId}`, f]));
  const listedSubIds = new Set([...team.subDtoById.keys()].slice(0, MAX_SUBTASK_FANOUT));
  for (const f of idx.failed) {
    degraded.push(`${f.spec.label} 文件列表获取失败：${f.reason}，其引用的产物暂不可用`);
  }

  const items: AggregateItem[] = [];
  const seen = new Set<string>();   // DEDUP-1 唯一键（roundKey 在单轮内恒定）
  const owners = new Set<string>();
  let totalFileRefs = 0;

  // 遍历顺序（DEDUP-1）：主任务顶层（version 降序）→ 各子任务（getTeamTask 原序，各自 version 降序）
  const ownerOrder: string[] = [''];
  for (const sid of team.subDtoById.keys()) if (byOwner.has(sid)) ownerOrder.push(sid);
  for (const ownerKey of ownerOrder) {
    const list = byOwner.get(ownerKey);
    if (!list) continue;
    for (const r of list) {
      totalFileRefs += r.fileRefs.length;
      const latest = latestVersionByOwner.get(ownerKey) ?? r.version;
      for (const ref of r.fileRefs) {
        const dedupKey = `agent-result\u0000${ref}\u0000${r.resultId}`;
        if (seen.has(dedupKey)) continue;   // DEDUP-2 同 Result 重复引用折叠
        seen.add(dedupKey);
        owners.add(ownerKey);
        items.push(buildAgentResultItem(ref, r, latest, maxRefVersion.get(`${ownerKey}\u0000${ref}`) ?? r.version,
          finalRefs, ctx, team, idx, failedByKey, listedSubIds));
      }
    }
  }

  // task-attachment（SR-2）：空间索引 attachments/ 前缀，排除三个设计面板前缀；每 fileRef 一条
  for (const [ref, f] of idx.byRef) {
    const prefix = expectedPrefix(f.ownerSpace, f.ownerId);
    if (!ref.startsWith(prefix + 'attachments/')) continue;
    const rel = ref.slice(prefix.length);
    if (/^attachments\/(design-assets|design-system|design-digest)\//.test(rel)) continue;
    const dedupKey = `task-attachment\u0000${ref}\u0000`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    items.push(buildAttachmentItem(ref, f, ctx, team));
  }

  return { items, degraded, finalResult, contextFailed: false, resultsCount: results.length, totalFileRefs, owners, mainTask: buildMainTaskCard(team, final), subTasks };
}

function buildAgentResultItem(
  ref: string, r: TeamTaskResult, latestVersion: number, maxRefVer: number,
  finalRefs: Set<string>, ctx: RoundContext, team: TeamFilesContext,
  idx: Awaited<ReturnType<typeof loadSpaceIndex>>,
  failedByKey: Map<string, { spec: { label: string }; reason: string; code?: string }>,
  listedSubIds: Set<string>,
): AggregateItem {
  const owner = parseOwner(ref);
  const hit: ListedFile | undefined = idx.byRef.get(ref);
  const name = basename(ref);
  const ext = extOf(name);
  const kind = kindOfExt(ext);

  // 归属（1711：跟随 fileRef 前缀=产出者）；越界/未列出 → 无派生上下文
  let attr: Attribution = { stage: 'unclassified', stageLabel: '未分类', stageSource: 'none', agent: '', agentRole: '', subTaskId: null, subTaskTitle: null };
  let ownerSpace: 'task' | 'subtask' = 'task';
  let availability: AggregateAvailability = 'ok';
  let availabilityReason: string | null = null;
  let retryable = false;

  if (!owner || (owner.ownerSpace === 'task' && owner.ownerId !== team.taskId)
    || (owner.ownerSpace === 'subtask' && !team.subTaskIds.has(owner.ownerId))) {
    // AVAIL-7：指向本轮任务空间之外（构造性不聚合，不可重试）
    availability = 'missing'; availabilityReason = AVAIL_REASON.outOfRound; retryable = false;
    if (owner) ownerSpace = owner.ownerSpace;
  } else {
    ownerSpace = owner.ownerSpace;
    attr = deriveAttribution(owner.ownerSpace, owner.ownerId, team);
    if (hit) {
      availability = 'ok';   // AVAIL-1
    } else if (owner.ownerSpace === 'subtask' && !listedSubIds.has(owner.ownerId)) {
      availability = 'unverified'; availabilityReason = AVAIL_REASON.unverifiedFanout; retryable = true;   // AVAIL-6
    } else {
      const f = failedByKey.get(`${owner.ownerSpace}:${owner.ownerId}`);
      if (f) {
        const c = classifyAcError(f.code, f.reason);
        availability = c.availability; availabilityReason = c.reason; retryable = true;   // AVAIL-2/3
      } else if (idx.truncatedKeys.has(`${owner.ownerSpace}:${owner.ownerId}`)) {
        availability = 'unverified'; availabilityReason = AVAIL_REASON.unverifiedPages; retryable = true;   // AVAIL-5
      } else {
        availability = 'missing'; availabilityReason = AVAIL_REASON.missing; retryable = true;   // AVAIL-4
      }
    }
  }

  const size = hit ? finiteSize(hit.item.size) : null;
  const lastModified = hit ? isoOrNull(hit.item.lastModified) : null;
  const versionState: 'current' | 'superseded' = r.version === latestVersion ? 'current' : 'superseded';
  const overwrittenBy = maxRefVer > r.version ? maxRefVer : null;   // VER-3
  const { category, categoryLabel } = classifyCategory({ name, ext, kind, stage: attr.stage, sourceType: 'agent-result', repoPath: null });
  const isFinal = finalRefs.has(ref);
  const flags = sizeFlags(kind, ext, size);
  return {
    itemKey: encodeItemKey(ctx.roundNo, 'agent-result', ref, r.resultId),
    sourceType: 'agent-result', sourceRef: ref,
    version: r.version, resultId: r.resultId, resultStatus: r.status,
    versionState, overwrittenBy,
    isFinal, isCore: isCoreOf(kind, category, versionState),
    roundNo: ctx.roundNo, taskId: ctx.taskId,
    subTaskId: attr.subTaskId, subTaskTitle: attr.subTaskTitle, ownerSpace,
    stage: attr.stage, stageLabel: attr.stageLabel, stageSource: attr.stageSource,
    agent: attr.agent, agentRole: attr.agentRole,
    repo: null, name, size, lastModified, kind, ext, category, categoryLabel,
    availability, availabilityReason, retryable,
    previewable: flags.previewable, downloadable: flags.downloadable,
  };
}

function buildAttachmentItem(ref: string, f: ListedFile, ctx: RoundContext, team: TeamFilesContext): AggregateItem {
  const name = basename(ref);
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  const attr = deriveAttribution(f.ownerSpace, f.ownerId, team);
  const size = finiteSize(f.item.size);
  const { category, categoryLabel } = classifyCategory({ name, ext, kind, stage: attr.stage, sourceType: 'task-attachment', repoPath: null });
  const flags = sizeFlags(kind, ext, size);
  return {
    itemKey: encodeItemKey(ctx.roundNo, 'task-attachment', ref, null),
    sourceType: 'task-attachment', sourceRef: ref,
    version: null, resultId: null, resultStatus: null, versionState: null, overwrittenBy: null,   // VER-4
    isFinal: false, isCore: isCoreOf(kind, category, null),
    roundNo: ctx.roundNo, taskId: ctx.taskId,
    subTaskId: attr.subTaskId, subTaskTitle: attr.subTaskTitle, ownerSpace: f.ownerSpace,
    stage: attr.stage, stageLabel: attr.stageLabel, stageSource: attr.stageSource,
    agent: attr.agent, agentRole: attr.agentRole,
    repo: null, name, size, lastModified: isoOrNull(f.item.lastModified), kind, ext, category, categoryLabel,
    availability: 'ok', availabilityReason: null, retryable: false,
    previewable: flags.previewable, downloadable: flags.downloadable,
  };
}

/* ---------------- 仓库提交段（契约 §3.2：MR 权威锚点 + 轮次时间窗 + GetCommit/GetCompare + SR-3） ---------------- */

interface RepoSegment {
  items: AggregateItem[];
  degraded: string[];
  commits: number;
}

/** SR-3 文档过滤：新增/修改/重命名（排除删除）；*.md/*.markdown 任意路径，或需求 tests/api 目录，或 docs/design/ */
function sr3Filter(path: string, changeType: string, code: string): boolean {
  if (changeType === 'deleted') return false;
  if (/\.(md|markdown)$/i.test(path)) return true;
  if (path.startsWith(`tests/api/${code.toLowerCase()}/`)) return true;
  if (path.startsWith('docs/design/')) return true;
  return false;
}

async function collectRepoSegment(
  projectId: number, code: string, ctx: RoundContext, window: { from: string; to: string; toIsNow: boolean } | null,
): Promise<RepoSegment> {
  const degraded: string[] = [];
  if (window == null) {
    // AVAIL-8：窗口缺失（legacy/started_at null）→ unverified 注记，不产出 repo 条目
    degraded.push(AVAIL_REASON.repoWindowMissing);
    return { items: [], degraded, commits: 0 };
  }
  const mr = await collectMergeRequests(projectId, code, window);
  if (mr.segment.degradedNote) degraded.push(mr.segment.degradedNote);
  if (mr.segment.status === 'unavailable') {
    degraded.push(AVAIL_REASON.repoForbidden);
    return { items: [], degraded, commits: 0 };
  }
  if (mr.segment.status === 'error') {
    degraded.push(repoUnavailableReason('MR 查询失败'));
    return { items: [], degraded, commits: 0 };
  }
  // (repoId, commitSha) 去重（DEDUP-5），每轮上限 REPO_COMMIT_CAP
  const byCommit = new Map<string, MergedCommitItem>();
  for (const c of mr.mergedCommits) {
    const k = `${c.repoId}@${c.commitSha}`;
    if (!byCommit.has(k)) byCommit.set(k, c);
  }
  let commits = [...byCommit.values()];
  if (commits.length > REPO_COMMIT_CAP) {
    degraded.push(`归属合入提交超过 ${REPO_COMMIT_CAP} 个，仅聚合前 ${REPO_COMMIT_CAP} 个`);
    commits = commits.slice(0, REPO_COMMIT_CAP);
  }
  if (commits.length === 0) return { items: [], degraded, commits: 0 };

  // repoId → org 映射（conn 解析用；与 collectMergeRequests 同源 resolveRepoRefKeys）
  let repoOrg = new Map<number, string>();
  try {
    const info = await resolveRepoRefKeys(projectId);
    for (const r of parseCodeupRefKeys(info.refKeys)) repoOrg.set(r.repoId, r.org);
  } catch { /* 映射失败 → 逐提交降级 */ }
  const mrById = new Map<number, MrItem>(mr.segment.items.map(i => [i.localId, i]));
  const featBranch = `feat/${code}`;

  const items: AggregateItem[] = [];
  let okCommits = 0;
  for (const c of commits) {
    const org = repoOrg.get(c.repoId);
    if (org === undefined) { degraded.push(`代码库 ${c.repoId} 未解析到云效实例绑定，提交 ${c.commitSha.slice(0, 8)} 未聚合`); continue; }
    let conn: YunxiaoConn;
    try {
      conn = await requireYunxiao(yunxiaoProviderOf('codeup', org));
    } catch (e) {
      degraded.push(classifyYunxiaoError(e).reason);
      continue;
    }
    // a. GetCommit（命中即证明 sha 存在；1685 E6：不得以 compare 空集判存在）
    let detail: Awaited<ReturnType<typeof getRegionCommit>>;
    try {
      detail = await getRegionCommit(conn, c.repoId, c.commitSha);
    } catch (e) {
      degraded.push(`提交 ${c.commitSha.slice(0, 8)} 详情获取失败：${classifyYunxiaoError(e).reason}`);
      continue;
    }
    const parent = detail.parentIds[0];
    if (!parent) { degraded.push(`提交 ${c.commitSha.slice(0, 8)} 无父提交，无法计算变更集`); continue; }
    // b. GetCompare 仅路径（diff 内容丢弃，1550 纪律）
    let paths: Awaited<ReturnType<typeof getRegionCommitDiffPaths>>;
    try {
      paths = await getRegionCommitDiffPaths(conn, c.repoId, parent, c.commitSha);
    } catch (e) {
      degraded.push(`提交 ${c.commitSha.slice(0, 8)} 变更集获取失败：${classifyYunxiaoError(e).reason}`);
      continue;
    }
    okCommits++;
    // c. SR-3 过滤 + REPO_FILES_CAP
    let candidates = paths.filter(p => sr3Filter(p.path, p.changeType, code));
    if (candidates.length > REPO_FILES_CAP) {
      degraded.push(`提交 ${c.commitSha.slice(0, 8)} 文档候选超过 ${REPO_FILES_CAP} 份，仅聚合前 ${REPO_FILES_CAP} 份`);
      candidates = candidates.slice(0, REPO_FILES_CAP);
    }
    const mrItem = mrById.get(c.mrLocalId);
    const matchBasis: 'branch' | 'title' = mrItem && mrItem.sourceBranch === featBranch ? 'branch' : 'title';
    const mergeTime = isoOrNull(c.committedDate);
    const seenPath = new Set<string>();   // DEDUP-5 文件级
    for (const p of candidates) {
      if (seenPath.has(p.path)) continue;
      seenPath.add(p.path);
      const name = basename(p.path);
      const ext = extOf(name);
      const kind = kindOfExt(ext);
      const { category, categoryLabel } = classifyCategory({ name, ext, kind, stage: 'merge', sourceType: 'repo-commit', repoPath: p.path });
      const flags = sizeFlags(kind, ext, null);   // SIZE-5：列表期 size=null
      const sourceRef = `codeup:${c.repoId}@${c.commitSha}:${p.path}`;
      items.push({
        itemKey: encodeItemKey(ctx.roundNo, 'repo-commit', sourceRef, null),
        sourceType: 'repo-commit', sourceRef,
        version: null, resultId: null, resultStatus: null, versionState: null, overwrittenBy: null,   // VER-4
        isFinal: false, isCore: isCoreOf(kind, category, null),
        roundNo: ctx.roundNo, taskId: ctx.taskId,
        subTaskId: null, subTaskTitle: null, ownerSpace: 'repo',
        stage: 'merge', stageLabel: '合入', stageSource: 'main-task',
        agent: mrItem?.authorName ?? '', agentRole: '',
        repo: {
          repoId: String(c.repoId), repoName: c.repoName ?? '', commitSha: c.commitSha, path: p.path,
          mrLocalId: c.mrLocalId, matchBasis, webUrl: c.webUrl ?? null,
        },
        name, size: null, lastModified: mergeTime, kind, ext, category, categoryLabel,
        availability: 'ok', availabilityReason: null, retryable: false,
        previewable: flags.previewable, downloadable: true,
      });
    }
  }
  return { items, degraded, commits: okCommits };
}

/* ---------------- 单轮聚合（状态机 §3.3；任务空间段与仓库段并行） ---------------- */

interface RoundAgg {
  ctx: RoundContext;
  items: AggregateItem[];
  degraded: string[];
  state: AggregateState;
  finalResult: FinalResultMeta | null;
  sources: AggregateSources;
  truncated: boolean;
  /** REQ-2026-1728（additive）：本轮任务数据明细（P2-B2） */
  taskData: RoundTaskData;
}

async function aggregateOneRound(
  projectId: number, requirementId: number, code: string, ctx: RoundContext, rounds: RoundRow[],
): Promise<RoundAgg> {
  const sources: AggregateSources = { agentResult: { items: 0, owners: 0 }, taskAttachment: { items: 0 }, repoCommit: { items: 0, commits: 0 } };
  if (ctx.state === 'no-task') {
    return { ctx, items: [], degraded: ['本轮尚未派发，暂无产物'], state: 'no-task', finalResult: null, sources, truncated: false,
      taskData: { roundNo: ctx.roundNo, taskId: ctx.taskId, channel: ctx.channel, state: 'no-task', mainTask: null, subTasks: [], finalResult: null } };
  }
  if (ctx.state === 'solo') {
    return { ctx, items: [], degraded: ['单兵轮无任务附件空间：结果正文与截图（data-uri）见「Agent 执行记录」'], state: 'solo', finalResult: null, sources, truncated: false,
      taskData: { roundNo: ctx.roundNo, taskId: ctx.taskId, channel: ctx.channel, state: 'solo', mainTask: null, subTasks: [], finalResult: null } };
  }
  const window = ctx.roundNo === null ? null : deriveRoundWindow(rounds, ctx.roundNo);
  // 段并行（契约 §3.3）：单段失败不阻塞另一段
  const [taskSeg, repoSeg] = await Promise.all([
    collectTaskSegment(projectId, requirementId, ctx),
    collectRepoSegment(projectId, code, ctx, window).catch(e => {
      if (e instanceof AdapterError) return { items: [] as AggregateItem[], degraded: [repoUnavailableReason(e.message)], commits: 0 };
      throw e;
    }),
  ]);

  const items = [...taskSeg.items, ...repoSeg.items];
  const degraded = [...taskSeg.degraded, ...repoSeg.degraded];
  let truncated = false;
  if (items.length > MAX_AGG_ITEMS) {
    truncated = true;
    degraded.push(`聚合条目超过 ${MAX_AGG_ITEMS} 份，仅展示前 ${MAX_AGG_ITEMS} 份`);
    items.length = MAX_AGG_ITEMS;
  }
  items.sort(cmpAggItems);

  sources.agentResult = { items: items.filter(i => i.sourceType === 'agent-result').length, owners: taskSeg.owners.size };
  sources.taskAttachment = { items: items.filter(i => i.sourceType === 'task-attachment').length };
  sources.repoCommit = { items: items.filter(i => i.sourceType === 'repo-commit').length, commits: repoSeg.commits };

  // 状态机（§3.3 表序；T1 与 DL-12/AV-1 reconciliation 见文件头披露 2）：
  // 上下文失败=结果未知（非「无结果」）：有存活条目（含仓库段）→ ok，零条目 → unavailable；
  // 上下文成功且确实零 Result → no-final-result（表行 2，附件/repo 条目仍保留不丢弃）。
  let state: AggregateState;
  if (taskSeg.contextFailed) {
    state = items.length > 0 ? 'ok' : 'unavailable';
  } else if (taskSeg.resultsCount === 0) {
    state = 'no-final-result';
    degraded.push('本轮尚未提交任何结果，暂无产物；执行进度见「Agent 执行记录」');
  } else if (items.length > 0) {
    state = 'ok';
    if (!taskSeg.finalResult && taskSeg.items.some(i => i.sourceType === 'agent-result')) {
      degraded.push('主任务最终结果尚未提交，当前展示子任务过程成果');
    }
  } else if (taskSeg.totalFileRefs === 0) {
    state = 'empty';
    degraded.push('本轮结果未附带产物');
  } else {
    // 有引用但零条目（理论上 AVAIL 保留 missing 条目后不可达；防御兜底）
    state = 'empty';
    degraded.push('本轮结果未附带产物');
  }
  return { ctx, items, degraded, state, finalResult: taskSeg.finalResult, sources, truncated,
    taskData: { roundNo: ctx.roundNo, taskId: ctx.taskId, channel: ctx.channel, state, mainTask: taskSeg.mainTask, subTasks: taskSeg.subTasks, finalResult: taskSeg.finalResult } };
}

/* ---------------- A) 聚合端点（契约 §4.1） ---------------- */

/** 返回 null = 显式 roundNo 未命中（路由 404）。可预期上游失败恒 200 段内降级。 */
export async function getDeliverablesAggregate(
  projectId: number, requirementId: number, teamTaskId: string | null, requirementCode: string,
  opts: { roundNo?: number; rounds?: 'current' | 'all' } = {},
): Promise<AggregateDto | null> {
  const generatedAt = new Date().toISOString();
  const roundsMode = opts.rounds ?? 'current';
  const rows = await listRoundRows(requirementId);   // 升序（listRoundRows 同序）

  if (roundsMode === 'all' && rows.length > 0) {
    const desc = [...rows].sort((a, b) => Number(b.round_no) - Number(a.round_no));
    let selected = desc;
    const degraded: string[] = [];
    if (desc.length > ROUND_FANOUT_MAX) {
      degraded.push(`轮次超过 ${ROUND_FANOUT_MAX} 个，仅聚合最近 ${ROUND_FANOUT_MAX} 轮`);
      selected = desc.slice(0, ROUND_FANOUT_MAX);
    }
    const aggs = await mapPool(selected, ROUND_CONCURRENCY, row =>
      aggregateOneRound(projectId, requirementId, requirementCode, ctxFromRowLocal(row), rows));
    const items: AggregateItem[] = [];
    let truncated = false;
    for (const a of aggs) {
      items.push(...a.items);
      degraded.push(...a.degraded);
      if (a.truncated) truncated = true;
    }
    if (items.length > MAX_AGG_ITEMS) {
      truncated = true;
      degraded.push(`聚合条目超过 ${MAX_AGG_ITEMS} 份，仅展示前 ${MAX_AGG_ITEMS} 份`);
      items.length = MAX_AGG_ITEMS;
    }
    items.sort(cmpAggItems);
    const anyTeam = aggs.some(a => a.ctx.channel === 'team');
    let state: AggregateState;
    if (items.length > 0) state = 'ok';
    else if (aggs.every(a => a.state === 'no-task')) state = 'no-task';
    else if (aggs.every(a => a.state === 'solo')) state = 'solo';
    else if (anyTeam && aggs.filter(a => a.ctx.channel === 'team').every(a => a.state === 'unavailable')) state = 'unavailable';
    else state = 'empty';
    const sources: AggregateSources = {
      agentResult: { items: items.filter(i => i.sourceType === 'agent-result').length, owners: aggs.reduce((s, a) => s + a.sources.agentResult.owners, 0) },
      taskAttachment: { items: items.filter(i => i.sourceType === 'task-attachment').length },
      repoCommit: { items: items.filter(i => i.sourceType === 'repo-commit').length, commits: aggs.reduce((s, a) => s + a.sources.repoCommit.commits, 0) },
    };
    return {
      roundNo: null, roundsMode: 'all', roundsCovered: selected.map(r => Number(r.round_no)),
      legacy: false, channel: anyTeam ? 'team' : 'solo', taskId: null,
      state, items, total: items.length, truncated, degraded: [...new Set(degraded)], generatedAt,
      finalResult: aggs[0]?.finalResult ?? null,   // 最新覆盖轮
      sources,
      // REQ-2026-1728（additive）：每覆盖轮一条，与 roundsCovered 同序同集合（P2-B2）
      taskData: aggs.map(a => a.taskData),
    };
  }

  // current（含 rounds=all 的 legacy 回落：无轮次行 ≡ current legacy）
  const ctx = await resolveRoundContext(requirementId, teamTaskId, opts.roundNo);
  if (!ctx) return null;
  const agg = await aggregateOneRound(projectId, requirementId, requirementCode, ctx, rows);
  return {
    roundNo: agg.ctx.roundNo, roundsMode, roundsCovered: agg.ctx.roundNo === null ? [] : [agg.ctx.roundNo],
    legacy: agg.ctx.legacy, channel: agg.ctx.channel, taskId: agg.ctx.taskId,
    state: agg.state, items: agg.items, total: agg.items.length, truncated: agg.truncated,
    degraded: [...new Set(agg.degraded)], generatedAt, finalResult: agg.finalResult, sources: agg.sources,
    // REQ-2026-1728（additive）：current 恰 1 条（解析轮；legacy roundNo=null，P2-B2）
    taskData: [agg.taskData],
  };
}

/** ctxFromRow 同口径（1708 内部函数未导出；此处按冻结语义本地构造，逐字一致） */
function ctxFromRowLocal(row: RoundRow): RoundContext {
  const roundNo = Number(row.round_no);
  if (!row.task_id) return { roundNo, legacy: false, channel: row.channel, taskId: null, state: 'no-task' };
  if (row.channel === 'solo') return { roundNo, legacy: false, channel: 'solo', taskId: row.task_id, state: 'solo' };
  return { roundNo, legacy: false, channel: 'team', taskId: row.task_id, state: 'team' };
}

/* ---------------- B) 单项重试（契约 §4.2） ---------------- */

export type ItemStatusResult =
  | { kind: 'bad-key' }
  | { kind: 'round-not-found'; roundNo: number | null }
  | { kind: 'ok'; found: true; item: AggregateItem }
  | { kind: 'ok'; found: false; item: null; availability: 'missing'; availabilityReason: string; retryable: true };

/** 上游失败时的降级条目（恒 200，不 500）：按解码键构造最小字段，availability=unavailable */
function syntheticUnavailableItem(key: { r: number | null; t: AggregateSourceType; s: string; v: string | null }, ctx: RoundContext, msg: string): AggregateItem {
  const name = basename(key.s);
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  const { category, categoryLabel } = classifyCategory({ name, ext, kind, stage: 'unclassified', sourceType: key.t, repoPath: key.t === 'repo-commit' ? repoPathOf(key.s) : null });
  const owner = key.t === 'repo-commit' ? null : parseOwner(key.s);
  const flags = sizeFlags(kind, ext, null);
  let repo: AggregateRepoRef | null = null;
  if (key.t === 'repo-commit') {
    const m = /^codeup:(\d+)@([0-9a-f]{40}):(.+)$/.exec(key.s);
    if (m) repo = { repoId: m[1], repoName: '', commitSha: m[2], path: m[3], mrLocalId: null, matchBasis: 'title', webUrl: null };
  }
  return {
    itemKey: encodeItemKey(key.r, key.t, key.s, key.v),
    sourceType: key.t, sourceRef: key.s,
    version: null, resultId: key.v, resultStatus: null, versionState: null, overwrittenBy: null,
    isFinal: false, isCore: false,
    roundNo: key.r, taskId: ctx.taskId,
    subTaskId: owner?.ownerSpace === 'subtask' ? owner.ownerId : null, subTaskTitle: null,
    ownerSpace: key.t === 'repo-commit' ? 'repo' : (owner?.ownerSpace ?? 'task'),
    stage: 'unclassified', stageLabel: '未分类', stageSource: 'none',
    agent: '', agentRole: '',
    repo, name, size: null, lastModified: null, kind, ext, category, categoryLabel,
    availability: 'unavailable', availabilityReason: unavailableReason(msg), retryable: true,
    previewable: flags.previewable, downloadable: true,
  };
}

function repoPathOf(sourceRef: string): string | null {
  const m = /^codeup:\d+@[0-9a-f]{40}:(.+)$/.exec(sourceRef);
  return m ? m[1] : null;
}

export async function getAggregateItemStatus(
  projectId: number, requirementId: number, teamTaskId: string | null, requirementCode: string, itemKey: string,
): Promise<ItemStatusResult> {
  const key = decodeItemKey(itemKey);
  if (!key) return { kind: 'bad-key' };
  const ctx = await resolveRoundContext(requirementId, teamTaskId, key.r === null ? undefined : key.r);
  if (!ctx) return { kind: 'round-not-found', roundNo: key.r };
  const rows = await listRoundRows(requirementId);
  let agg: RoundAgg;
  try {
    agg = await aggregateOneRound(projectId, requirementId, requirementCode, ctx, rows);
  } catch (e) {
    if (e instanceof AdapterError) return { kind: 'ok', found: true, item: syntheticUnavailableItem(key, ctx, e.message) };
    throw e;
  }
  if (agg.state === 'unavailable' && agg.items.length === 0) {
    return { kind: 'ok', found: true, item: syntheticUnavailableItem(key, ctx, agg.degraded[0] ?? '上游异常') };
  }
  const hit = agg.items.find(i => i.itemKey === itemKey);
  if (hit) return { kind: 'ok', found: true, item: hit };
  return { kind: 'ok', found: false, item: null, availability: 'missing', availabilityReason: AVAIL_REASON.gone, retryable: true };
}

/* ---------------- C) 仓库文档内容代理（契约 §4.3；双重重算白名单 SEC-5） ---------------- */

export type RepoContentResult =
  | { kind: 'round-not-found' }
  | { kind: 'not-found' }
  | { kind: 'ok'; bytes: Buffer; contentType: string; fileName: string; disposition: 'inline' | 'attachment' };

export async function getRepoDeliverableContent(opts: {
  projectId: number; requirementId: number; teamTaskId: string | null; requirementCode: string;
  repoId: string; commit: string; path: string; roundNo?: number; disposition: 'inline' | 'attachment';
}): Promise<RepoContentResult> {
  const ctx = await resolveRoundContext(opts.requirementId, opts.teamTaskId, opts.roundNo);
  if (!ctx) return { kind: 'round-not-found' };
  if (ctx.state !== 'team') return { kind: 'not-found' };
  const rows = await listRoundRows(opts.requirementId);
  const window = ctx.roundNo === null ? null : deriveRoundWindow(rows, ctx.roundNo);
  if (window == null) return { kind: 'not-found' };   // 无窗口 → 无归属提交 → 任何选择器 404
  const mr = await collectMergeRequests(opts.projectId, opts.requirementCode, window);
  const byCommit = new Map<string, MergedCommitItem>();
  for (const c of mr.mergedCommits) {
    const k = `${c.repoId}@${c.commitSha}`;
    if (!byCommit.has(k)) byCommit.set(k, c);
  }
  const target = [...byCommit.values()].slice(0, REPO_COMMIT_CAP)
    .find(c => String(c.repoId) === opts.repoId && c.commitSha === opts.commit);
  if (!target) return { kind: 'not-found' };
  // repoId 必须项目绑定（SEC-5）
  let org: string | undefined;
  try {
    const info = await resolveRepoRefKeys(opts.projectId);
    org = parseCodeupRefKeys(info.refKeys).find(r => String(r.repoId) === opts.repoId)?.org;
  } catch { /* 绑定解析失败 → 404 统一 */ }
  if (org === undefined) return { kind: 'not-found' };
  const conn = await requireYunxiao(yunxiaoProviderOf('codeup', org));
  // 重算候选路径集（GetCommit + GetCompare + SR-3）
  const detail = await getRegionCommit(conn, target.repoId, target.commitSha);
  const parent = detail.parentIds[0];
  if (!parent) return { kind: 'not-found' };
  const paths = await getRegionCommitDiffPaths(conn, target.repoId, parent, target.commitSha);
  const candidates = new Set(paths.filter(p => sr3Filter(p.path, p.changeType, opts.requirementCode)).map(p => p.path));
  if (!candidates.has(opts.path)) return { kind: 'not-found' };

  const name = basename(opts.path);
  const ext = extOf(name);
  const kind = kindOfExt(ext);
  const fileName = safeFileName(opts.path);
  // 读取（maxBytes=20MiB：已知 size>20MiB 先拒绝不解码，SIZE-5）；内联阈值按实际字节强制
  let bytes: Buffer;
  try {
    ({ bytes } = await fileBlob({ ...conn, provider: 'codeup' }, opts.repoId, opts.commit, opts.path, { maxBytes: DOWNLOAD_MAX_BYTES }));
  } catch (e) {
    if (e instanceof AdapterError && /读取上限/.test(e.message)) throw new AdapterError('文件超过 20MiB 下载上限');
    throw new AdapterError(`仓库文件读取失败（codeup）：${e instanceof Error ? e.message : String(e)}`);
  }
  if (opts.disposition === 'inline') {
    if (ext === 'svg') throw new AdapterError('SVG 可能携带脚本，不支持在线预览，请下载查看');
    if (kind === 'image') {
      if (bytes.byteLength > IMAGE_INLINE_MAX_BYTES) throw new AdapterError('图片超过 8MiB 上限，请下载');
      const mime = sniffImageMime(bytes);
      if (!mime) throw new AdapterError('附件不是受支持的图片格式（仅 png/jpeg/webp）');
      return { kind: 'ok', bytes, contentType: mime, fileName, disposition: 'inline' };
    }
    if (kind === 'markdown' || kind === 'text' || kind === 'json' || kind === 'yaml') {
      if (bytes.byteLength > TEXT_PREVIEW_MAX_BYTES) throw new AdapterError('文件超过 2MiB 在线预览上限，请下载');
      if (bytes.includes(0)) throw new AdapterError('该文件不是可预览的文本');
      return { kind: 'ok', bytes, contentType: TEXT_CONTENT_TYPE[kind], fileName, disposition: 'inline' };
    }
    throw new AdapterError('该类型不支持在线预览，请下载');
  }
  return { kind: 'ok', bytes, contentType: 'application/octet-stream', fileName, disposition: 'attachment' };
}

/* ---------------- D) 聚合打包（契约 §4.4；ZIP-1 物理去重 + read 闭包预算） ---------------- */

export type AggregateZipResult =
  | { kind: 'round-not-found' }
  | { kind: 'not-found' }
  | { kind: 'ok'; stream: Readable; fileName: string; skippedPre: number };

export interface AggregateZipSelector {
  sourceType: AggregateSourceType;
  fileRef?: string;
  repoId?: string;
  commit?: string;
  path?: string;
}

/** 撞名追加 __n（1708 同口径） */
function appendSuffix(name: string, n: number): string {
  const slash = name.lastIndexOf('/');
  const dot = name.lastIndexOf('.');
  if (dot > slash + 1) return name.slice(0, dot) + `__${n}` + name.slice(dot);
  return name + `__${n}`;
}

function repoNameSafe(repoName: string): string {
  return repoName.replace(/[^A-Za-z0-9._-]/g, '_') || 'repo';
}

function zipEntryBase(item: AggregateItem): string {
  const root = item.roundNo === null ? 'legacy' : `round-${item.roundNo}`;
  if (item.sourceType === 'repo-commit') {
    return `${root}/repo/${repoNameSafe(item.repo?.repoName ?? '')}/${item.repo?.path ?? item.name}`;
  }
  const owner = parseOwner(item.sourceRef);
  if (owner?.ownerSpace === 'subtask') {
    const prefix = expectedPrefix('subtask', owner.ownerId);
    const rel = item.sourceRef.startsWith(prefix) ? item.sourceRef.slice(prefix.length) : item.sourceRef;
    return `${root}/subtasks/${owner.ownerId}/${rel}`;
  }
  const taskId = owner?.ownerId ?? item.taskId ?? 'task';
  const prefix = expectedPrefix('task', taskId);
  const rel = item.sourceRef.startsWith(prefix) ? item.sourceRef.slice(prefix.length) : item.sourceRef;
  return `${root}/task/${rel}`;
}

export async function buildAggregateZip(opts: {
  projectId: number; requirementId: number; teamTaskId: string | null; requirementCode: string;
  roundNo?: number; rounds?: 'current' | 'all'; items?: AggregateZipSelector[];
}): Promise<AggregateZipResult> {
  const dto = await getDeliverablesAggregate(opts.projectId, opts.requirementId, opts.teamTaskId, opts.requirementCode,
    { roundNo: opts.roundNo, rounds: opts.rounds });
  if (!dto) return { kind: 'round-not-found' };

  // 选择 → 面内校验（404 统一）→ 可用性/大小校验（422）
  let selected: AggregateItem[];
  if (!opts.items || opts.items.length === 0) {
    selected = dto.items.filter(i => i.availability === 'ok' && i.downloadable);
  } else {
    selected = [];
    for (const sel of opts.items) {
      let matches: AggregateItem[];
      if (sel.sourceType === 'repo-commit') {
        const ref = `codeup:${sel.repoId}@${sel.commit}:${sel.path}`;
        matches = dto.items.filter(i => i.sourceType === 'repo-commit' && i.sourceRef === ref);
      } else {
        matches = dto.items.filter(i => i.sourceType === sel.sourceType && i.sourceRef === sel.fileRef);
      }
      if (matches.length === 0) return { kind: 'not-found' };
      const bad = matches.find(i => i.availability !== 'ok');
      if (bad) throw new AdapterError(`该产物当前不可用：${bad.availabilityReason ?? bad.availability}`);
      const tooBig = matches.find(i => !i.downloadable);
      if (tooBig) throw new AdapterError('超过 20MiB 单文件上限');
      selected.push(...matches);
    }
  }

  // ZIP-1 物理去重：(sourceType, sourceRef)；manifest 版本取所选最高版本
  const physical = new Map<string, AggregateItem>();
  for (const i of selected) {
    const k = `${i.sourceType}\u0000${i.sourceRef}`;
    const prev = physical.get(k);
    if (!prev || (i.version ?? 0) > (prev.version ?? 0)) physical.set(k, i);
  }
  const plan = [...physical.values()];
  if (plan.length > ZIP_MAX_ENTRIES) throw new AdapterError(`超出打包数量上限 ${ZIP_MAX_ENTRIES} 份，请分批勾选`);
  const knownTotal = plan.reduce((s, i) => s + (i.size ?? 0), 0);
  if (knownTotal > ZIP_MAX_TOTAL_BYTES) throw new AdapterError('超出打包总大小上限 200MiB，请分批勾选');
  if (plan.length === 0) throw new AdapterError('本轮暂无可打包的结果产物');

  // 条目名：字典序 + 大小写不敏感撞名 __n（1708 同款）
  const withBase = plan.map(i => ({ item: i, base: zipEntryBase(i) }));
  withBase.sort((a, b) => Buffer.compare(Buffer.from(a.base, 'utf8'), Buffer.from(b.base, 'utf8')));
  const used = new Set<string>();
  const named = withBase.map(({ item, base }) => {
    let name = base;
    if (used.has(name.toLowerCase())) {
      let n = 2;
      let cand = appendSuffix(name, n);
      while (used.has(cand.toLowerCase())) { n++; cand = appendSuffix(name, n); }
      name = cand;
    }
    used.add(name.toLowerCase());
    return { item, entry: name };
  });

  // 按轮缓存团队上下文 / 按 repoId 缓存 conn（读取闭包用；有界 ≤10 轮）
  const teamByRound = new Map<string, TeamFilesContext>();
  const connByRepo = new Map<string, YunxiaoConn>();
  const rows = await listRoundRows(opts.requirementId);
  async function teamFor(item: AggregateItem): Promise<TeamFilesContext> {
    const key = `${item.roundNo ?? 'legacy'}:${item.taskId}`;
    let t = teamByRound.get(key);
    if (!t) {
      t = await loadTeamContext(opts.projectId, opts.requirementId, item.taskId!);
      teamByRound.set(key, t);
    }
    return t;
  }
  async function connFor(repoId: string): Promise<YunxiaoConn> {
    let c = connByRepo.get(repoId);
    if (!c) {
      const info = await resolveRepoRefKeys(opts.projectId);
      const org = parseCodeupRefKeys(info.refKeys).find(r => String(r.repoId) === repoId)?.org;
      if (org === undefined) throw new AdapterError('仓库提交来源仅支持本项目绑定的云效 Codeup 实例');
      c = await requireYunxiao(yunxiaoProviderOf('codeup', org));
      connByRepo.set(repoId, c);
    }
    return c;
  }

  // read 闭包累计解压字节预算（repo size=null 不计入预检 Σ；运行期守卫，SIZE-4）
  let budgetUsed = 0;
  const entries: ZipSourceEntry[] = named.map(({ item, entry }) => ({
    entry,
    fileRef: item.sourceRef,
    size: item.size ?? 0,
    lastModified: item.lastModified,
    stage: item.stage,
    agent: item.agent,
    subTaskId: item.subTaskId,
    sourceType: item.sourceType,
    sourceRef: item.sourceRef,
    version: item.version,
    resultId: item.resultId,
    repoId: item.repo?.repoId ?? null,
    commitSha: item.repo?.commitSha ?? null,
    repoPath: item.repo?.path ?? null,
    read: async () => {
      let bytes: Buffer;
      if (item.sourceType === 'repo-commit') {
        const conn = await connFor(item.repo!.repoId);
        ({ bytes } = await fileBlob({ ...conn, provider: 'codeup' }, item.repo!.repoId, item.repo!.commitSha, item.repo!.path, { maxBytes: DOWNLOAD_MAX_BYTES }));
      } else {
        const team = await teamFor(item);
        const owner = parseOwner(item.sourceRef);
        if (!owner) throw new AdapterError('附件不存在或不属于本需求本轮产物');
        const ownerOk = owner.ownerSpace === 'task' ? owner.ownerId === team.taskId : team.subTaskIds.has(owner.ownerId);
        if (!ownerOk) throw new AdapterError('附件不存在或不属于本需求本轮产物');
        bytes = (await readSpaceBytes(team, owner.ownerSpace, owner.ownerId, item.sourceRef, DOWNLOAD_MAX_BYTES)).bytes;
      }
      if (budgetUsed + bytes.byteLength > ZIP_MAX_TOTAL_BYTES) {
        throw new AdapterError('打包总大小超过 200MiB 上限，该文件已跳过');
      }
      budgetUsed += bytes.byteLength;
      return bytes;
    },
  }));

  const stream = buildDeliverablesZipStream({
    entries,
    manifest: {
      requirementCode: opts.requirementCode,
      roundNo: dto.roundNo,
      legacy: dto.legacy,
      taskId: dto.taskId,
      generatedAt: new Date().toISOString(),
    },
    maxTotalBytes: ZIP_MAX_TOTAL_BYTES,
  });
  const fileName = dto.roundsMode === 'all'
    ? `${opts.requirementCode}-all-rounds-aggregate.zip`
    : dto.roundNo === null
      ? `${opts.requirementCode}-legacy-aggregate.zip`
      : `${opts.requirementCode}-round-${dto.roundNo}-aggregate.zip`;
  return { kind: 'ok', stream, fileName, skippedPre: 0 };
}