import { queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  slsGetLogsV2, slsGetLogStore, resolveXtraceProject, isSlsAuthError, type SlsCreds,
} from '../adapters/sls';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import {
  requireAgentcoreCreds, resolveTaskBinding, buildBoundTaskContext, type TaskBinding,
} from './agent-team-service';
import { cstToUtc, listTaskEvents, listTaskEventsPaged, type TeamTaskEvent } from '../adapters/agentteams-task';
import { dedupeSortEvents, replayEventLabel } from './requirement-subtask-replay-service';
import { unionMs } from './execution-attempt-stats-service';
import { spanOutcome } from './requirement-evidence-service';
import type { AgentcoreTeamAgent } from '../adapters/agentcore';

/**
 * REQ-2026-1776（产线观测 E07）：协作等待 / 重复操作 / 工具失败归因只读服务
 * （契约 docs/design/2026-12-28-req-2026-1776-collab-attribution.md）。
 *
 * 两通道独立裁决（单通道失败不影响另一通道）：
 * - 等待通道：任务事件流（listTaskEventsPaged 只读游标分页，E02 同口径 ≤50 页/5000 条）→
 *   提交/通知/重新调度/阻塞事件与启动/验收/返修/重派/恢复事件配对生成等待起止区间；
 *   缺结束（恢复）事件标「未闭合」，不计入已完成等待均值（AC1）；
 *   重叠区间并集复用 E02 unionMs（重叠不重复累加），overlapSavedMs = 直接累加 − 并集（AC2）。
 * - 工具通道：SLS execute_tool* span（1686 同通道只读查询，≤500 条）→
 *   重复操作按 角色×工具×操作对象×版本 归并（AC3）；同一提交重复检查列候选；
 *   独立 QA 验证（role=qa）与改版后复测（最新返修事件后的检查类操作）读时排除，零持久化；
 *   工具失败按 MCP/CLI/Shell 分类计数（未归类 other 单列），下钻脱敏事件详情（AC4）。
 *
 * 角色归属写法复用：stripService（requirement-evidence-service.ts:504，剥 agentteams-worker- 前缀）
 * 与 stageOfService（requirement-observation-service.ts:315，团队成员快照点查归属）同口径独立实现
 * （私有函数不跨文件 import，1686 先例）；导出纯函数（dedupeSortEvents/replayEventLabel/unionMs/spanOutcome）直接复用。
 *
 * 硬纪律：零 DB 写、零上游写、零队列推进、零观测缓存写；凭证仅内存流转绝不落日志/DTO/SQL 输出；
 * attributes/入参/返回原文仅内存解析中间量，投影（脱敏+截断）后绝不出口；
 * 缺失 null 不造数、未知不记 0；ULID/spanId 守卫先于一切查询插值；
 * 权限与项目隔离沿用路由层 findRequirement 404 优先 + requireProjectRole(viewer) + taskId 归属校验（AC5）。
 */

/* ---------------- 常量（1558/1680/1686/E02 同口径） ---------------- */

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;   // ULID Crockford base32 守卫（1546/1558 逐字）
const SPAN_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;   // spanId 字符集守卫（先于插值）
const SERVICE_PREFIX = 'agentteams-worker-';       // serviceName 剥前缀 → agentId（1546 §1.4 实测约定）
const LOGSTORE = 'logstore-tracing';               // xtrace 主通道（1546 实测定案）
const WINDOW_MARGIN_S = 3600;                      // 执行窗口 ±1h（1558 口径）
const SEGMENT_SECONDS = 48 * 3600;                 // 单查询窗口 ≤48h 分段
const MAX_SEGMENTS = 30;                           // 分段预算 30 段（超出 unreachable，不静默截断）
const SECTION_BUDGET_MS = 20_000;                  // SLS 段预算 20s（1680 口径）
const QUERY_TIMEOUT_MS = 15_000;                   // 单 GetLogsV2 超时
const REQUEST_BUDGET_MS = 30_000;                  // 请求级总预算 30s（1680 口径）
const TTL_CACHE_MS = 3_600_000;                    // logstore ttl 缓存 1h（内存只读缓存）
const SPAN_LIMIT = 500;                            // 工具 span 明细上限（达上限如实 truncated）
const MAX_EVENT_PAGES = 50;                        // 事件流 ≤50 页（E02 口径）
const EVENT_PAGE_LIMIT = 100;
const MAX_EVENTS = 5000;
const COMMAND_PREVIEW_LIMIT = 200;                 // 脱敏命令预览头部上限
const ERROR_MSG_LIMIT = 512;                       // 脱敏错误消息头部上限
const ERROR_KIND_LIMIT = 64;                       // 错误分类短标签上限（1678 口径）
const TARGET_LIMIT = 256;                          // 操作对象投影上限
const UNKNOWN_ROLE = 'unknown';
const UNKNOWN_ROLE_LABEL = '未知';

/* ---------------- 五状态文案（观测 DETAIL_* 逐字复用，QA 字符串相等断言防漂移） ---------------- */

const DETAIL_EXPIRED = '日志已过期：原环境日志已超出 SLS 保留期被自然清理；已保存的结果与用量仍可查看';
const DETAIL_EMPTY = '暂无记录：原环境中未找到该任务的日志或用量（采集尽力而为，在途/刚结束任务请稍后查看）';
const DETAIL_UNCONFIGURED = '未配置：原工作空间观测未配置或凭证缺失，请联系管理员配置共享凭证或导入原团队';
const DETAIL_FORBIDDEN = '权限不足：当前凭证缺少原环境日志读取权限，请联系管理员授予 SLS 读权限';
const DETAIL_UNREACHABLE = '连接异常：无法连接原环境观测服务，请稍后重试（不会自动改查当前环境）';
/** 事件通道专用文案（E02 DETAIL_EVENTS_FORBIDDEN 逐字 + 本服务读取语境） */
const DETAIL_EVENTS_FORBIDDEN = '无权限读取任务事件（上游 401/403）：请重新导入团队刷新凭证后重试';
const DETAIL_EVENTS_UNREACHABLE = '连接异常：无法读取任务事件流，请稍后重试（不会自动改查当前环境）';
const DETAIL_EVENTS_EMPTY = '暂无记录：该任务事件流为空（采集尽力而为，在途/刚结束任务请稍后查看）';

export const COLLAB_NOTES: string[] = [
  '等待区间仅闭合样本计入均值与可节省时长；缺结束（恢复）事件标「未闭合」，不造数、不按当前时间推断计入',
  '可节省交付时间 = 重叠区间合并（并集）后时长；overlapSavedMs = 闭合区间直接累加 − 并集时长',
  '重复次数 = 归并组保留次数 − 1（首次操作不计重复）；exclude 为读时过滤，零持久化、零新增写操作',
  '独立 QA 验证 = 操作者角色 qa；改版后复测 = 最新返修事件之后的检查类操作；排除后不计入重复次数',
  '同一提交重复检查候选 = 版本为 commit SHA 且组内全部为检查类操作（build/test/tsc 等）',
  '工具失败 = span statusCode 2；未归类工具 other 单列不造语义；statusCode 缺失 unknown 不计失败',
  'commandPreview/errorMessage 已脱敏并头部截断；原始 attributes/入参/返回绝不出口',
];

/* ---------------- DTO（契约 §1） ---------------- */

export type CollabSectionState = 'ok' | 'empty' | 'unconfigured' | 'forbidden' | 'unreachable' | 'expired';
export type WaitKind = 'ack' | 'review' | 'reschedule' | 'blocked';
export type ToolClass = 'mcp' | 'cli' | 'shell' | 'other';
export type ExcludeFlag = 'independent-qa' | 'post-revision-retest';

export const WAIT_KIND_LABELS: Record<WaitKind, string> = {
  ack: '启动等待', review: '评审等待', reschedule: '重新调度等待', blocked: '阻塞等待',
};

export interface EventRefDto {
  eventId: string; type: string; typeLabel: string;
  at: string | null; actorId: string | null; actorDisplayName: string | null;
}

export interface WaitIntervalDto {
  kind: WaitKind; kindLabel: string; subTaskId: string | null;
  startEvent: EventRefDto; endEvent: EventRefDto | null;
  closed: boolean; statusLabel: '已闭合' | '未闭合'; durationMs: number | null;
}

export interface WaitStatsDto {
  total: number; closed: number; unclosed: number;
  /** 仅闭合区间均值（ms 四舍五入）；无闭合 → null（不记 0；未闭合绝不参与，AC1） */
  avgClosedWaitMs: number | null;
  naiveSumMs: number; mergedMs: number; overlapSavedMs: number;
}

export interface WaitsSection {
  state: CollabSectionState; detail: string | null; truncated: boolean;
  items: WaitIntervalDto[]; stats: WaitStatsDto; byKind: Record<WaitKind, WaitStatsDto>;
}

export interface ToolOpDto {
  spanId: string | null; traceId: string | null;
  at: string | null; durationMs: number | null;
  agentId: string | null; role: string;
  tool: string; klass: ToolClass;
  target: string | null; version: string | null;
  outcome: 'success' | 'failed' | 'unknown';
  isCheck: boolean;
  excludable: { independentQa: boolean; postRevisionRetest: boolean };
  commandPreview: string | null;
}

export interface ToolFailureDto extends ToolOpDto {
  errorKind: string | null; errorMessage: string | null;
}

export interface DuplicateGroupDto {
  role: string; roleLabel: string; tool: string; klass: ToolClass;
  target: string | null; version: string | null;
  occurrences: number; excludedCount: number; duplicateCount: number;
  candidate: boolean;
  excludable: { independentQa: number; postRevisionRetest: number };
  events: ToolOpDto[];
}

export interface DuplicatesSection {
  state: CollabSectionState; detail: string | null; truncated: boolean;
  exclude: ExcludeFlag[];
  groups: DuplicateGroupDto[];
  totals: { operations: number; duplicateCount: number; excludedCount: number; candidateGroups: number };
}

export interface ToolFailuresSection {
  state: CollabSectionState; detail: string | null; truncated: boolean;
  byClass: Record<ToolClass, number>; total: number; items: ToolFailureDto[];
}

export interface CollabAttributionDto {
  requirementId: number; requirementCode: string; taskId: string;
  window: { from: string; to: string };
  waits: WaitsSection;
  duplicates: DuplicatesSection;
  toolFailures: ToolFailuresSection;
  notes: string[];
}

/* ---------------- 等待配对（AC1/AC2；delivery-insight pairEventIntervals 同范式，多结束类型扩展） ---------------- */

/** 四类等待的起止事件型（冻结契约 §2.1；事件型名来自 1758 真实事件流实证映射） */
const WAIT_PAIRS: Record<WaitKind, { starts: string[]; ends: string[] }> = {
  ack: { starts: ['subtask_created', 'subtask_dispatched', 'subtask_updated'], ends: ['subtask_acknowledged'] },
  review: { starts: ['subtask_submitted'], ends: ['subtask_accepted', 'subtask_revision_requested'] },
  reschedule: { starts: ['subtask_queued'], ends: ['subtask_dispatched'] },
  blocked: { starts: ['blocked_reported', 'subtask_fallback_blocked'], ends: ['subtask_resumed', 'subtask_fallback_recovered'] },
};

function assignedToOf(content: Record<string, unknown> | null | undefined): boolean {
  const a = content?.assignedTo;
  return !!a && typeof a === 'object' && typeof (a as Record<string, unknown>).userId === 'string'
    && (a as Record<string, unknown>).userId !== '';
}

function eventRef(e: TeamTaskEvent, ms: number | null): EventRefDto {
  return {
    eventId: e.eventId, type: e.type, typeLabel: replayEventLabel(e),
    at: ms != null ? new Date(ms).toISOString() : null,
    actorId: e.actorId, actorDisplayName: e.actorDisplayName ?? null,
  };
}

/** 等待区间配对（纯函数）：同 subTaskId 域（null=顶层）、时序首个未消费配对；
 *  subtask_updated 仅含 assignedTo 时作 ack 起始（1758 指派边界同口径）；
 *  缺结束事件 → closed=false「未闭合」durationMs=null（AC1）；时间解析失败的事件不参与（不猜先后）。
 *  同一事件可作不同 kind 的边界（subtask_dispatched 既是 reschedule 结束又是 ack 起始），各 kind 独立消费。 */
export function pairWaitIntervals(events: TeamTaskEvent[]): WaitIntervalDto[] {
  const rows = dedupeSortEvents(events)
    .map(e => ({ e, ms: cstToUtc(e.createdAt)?.getTime() ?? null }))
    .filter((r): r is { e: TeamTaskEvent; ms: number } => r.ms != null);
  const out: WaitIntervalDto[] = [];
  for (const kind of Object.keys(WAIT_PAIRS) as WaitKind[]) {
    const { starts, ends } = WAIT_PAIRS[kind];
    const endRows = rows.filter(r => ends.includes(r.e.type));
    const consumed = new Set<number>();
    for (const r of rows) {
      if (!starts.includes(r.e.type)) continue;
      if (r.e.type === 'subtask_updated' && !assignedToOf(r.e.content)) continue;
      const scope = r.e.subTaskId ?? '';
      let end: { e: TeamTaskEvent; ms: number } | null = null;
      for (let i = 0; i < endRows.length; i++) {
        if (consumed.has(i)) continue;
        const c = endRows[i];
        if ((c.e.subTaskId ?? '') !== scope || c.ms < r.ms) continue;
        consumed.add(i);
        end = c;
        break;
      }
      out.push({
        kind, kindLabel: WAIT_KIND_LABELS[kind], subTaskId: r.e.subTaskId,
        startEvent: eventRef(r.e, r.ms),
        endEvent: end ? eventRef(end.e, end.ms) : null,
        closed: end != null,
        statusLabel: end != null ? '已闭合' : '未闭合',
        durationMs: end != null ? end.ms - r.ms : null,
      });
    }
  }
  return out.sort((a, b) =>
    (a.startEvent.at ?? '').localeCompare(b.startEvent.at ?? '')
    || a.kind.localeCompare(b.kind)
    || (a.subTaskId ?? '').localeCompare(b.subTaskId ?? ''));
}

/** 等待统计（纯函数）：仅闭合区间参与时长口径；并集复用 E02 unionMs（重叠/相接合并、包含吸收、零长丢弃）。 */
export function waitStatsOf(intervals: WaitIntervalDto[]): WaitStatsDto {
  const closed = intervals.filter(i => i.closed && i.durationMs != null
    && i.startEvent.at != null && i.endEvent?.at != null);
  const naiveSumMs = closed.reduce((s, i) => s + (i.durationMs ?? 0), 0);
  const mergedMs = unionMs(closed.map(i => ({
    start: Date.parse(i.startEvent.at!), end: Date.parse(i.endEvent!.at!),
  })));
  return {
    total: intervals.length,
    closed: closed.length,
    unclosed: intervals.length - closed.length,
    avgClosedWaitMs: closed.length > 0 ? Math.round(naiveSumMs / closed.length) : null,
    naiveSumMs,
    mergedMs,
    overlapSavedMs: naiveSumMs - mergedMs,
  };
}

export function waitStatsByKind(intervals: WaitIntervalDto[]): Record<WaitKind, WaitStatsDto> {
  const out = {} as Record<WaitKind, WaitStatsDto>;
  for (const kind of Object.keys(WAIT_PAIRS) as WaitKind[]) {
    out[kind] = waitStatsOf(intervals.filter(i => i.kind === kind));
  }
  return out;
}

/* ---------------- 脱敏（AC4：先脱敏后截断；原文绝不出口） ---------------- */

/** 凭证键值/令牌/URL userinfo/敏感 flag 一律 ***；commit SHA、路径、任务 ID 等非凭证文本保留。
 *  键名口径：含 TOKEN/SECRET/PASSWORD/PASSWD/APIKEY/API_KEY/ACCESS_KEY/SECRET_KEY/MASTER_KEY/CREDENTIAL，
 *  或以 _KEY/_PAT/_AK/_SK 结尾（需前缀段，避免误伤 TASK 等普通词），或受管凭证专名。 */
const SECRET_KEY_RE = new RegExp(
  '\\b((?:[A-Za-z0-9]+[_-])*(?:TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API[_-]?KEY|ACCESS[_-]?KEY|SECRET[_-]?KEY|MASTER[_-]?KEY|CREDENTIALS?)(?:[_-][A-Za-z0-9]+)*'
  + '|(?:[A-Za-z0-9]+[_-])+(?:KEY|PAT|AK|SK)'
  + '|GIT_PAT|HDCODE_[A-Z0-9_]*KEY|HD_PAW_[A-Z0-9_]+|SECRET_MASTER_KEY|ADMIN_PASSWORD)'
  + '\\s*([=:])\\s*("?)([^\\s"\',;}&<>]+)\\3',
  'gi',
);

/** REQ-2026-1776 rework B1：JSON 引号键凭证（"AccessKeyId": "…" 与紧凑形 "key":"value"）。
 *  键名口径同上，另允许驼峰复合（AccessKeyId/SecurityToken：键内包含强凭证键名即命中）；
 *  仅匹配双引号显式包裹的键，不误伤 taskId/monkey 等普通词。引号值保留引号形（"***"），无引号值 ***。
 *  实现为「平坦键值匹配 + 键名判定」两步（键名单层交替，无嵌套量词，线性时间无回溯爆炸）。 */
const JSON_KV_RE = /"([A-Za-z0-9_-]+)"\s*:\s*("(?:[^"\\]|\\.)*"|[^\s,}\]]+)/g;
const SECRET_KEY_NAME_RE = /TOKEN|SECRET|PASSWORD|PASSWD|APIKEY|API[_-]?KEY|ACCESS[_-]?KEY|SECRET[_-]?KEY|MASTER[_-]?KEY|CREDENTIALS?|GIT_PAT|HDCODE_[A-Z0-9_]*KEY|HD_PAW_[A-Z0-9_]+/i;

export function redactSecrets(text: string): string {
  if (!text) return text;
  let s = text;
  // URL userinfo（https://user:pass@host）
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1***:***@');
  // Bearer 令牌
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, 'Bearer ***');
  // Authorization 头
  s = s.replace(/\b(Authorization\s*[:=]\s*)("?)[^"',;\r\n}]+\2/gi, '$1***');
  // JSON 引号键凭证（rework B1：云 API/工具返回最常见格式；errorMessage 回落 resultText 同受保护）
  s = s.replace(JSON_KV_RE, (m, key: string, val: string) =>
    SECRET_KEY_NAME_RE.test(key) ? `"${key}": ` + (val.startsWith('"') ? '"***"' : '***') : m);
  // 凭证键值（key=value / key: value）
  s = s.replace(SECRET_KEY_RE, (_m, key: string, sep: string) => `${key}${sep}***`);
  // --token/--password 等敏感 flag 值（rework B1：补云 CLI --access-key-id/--access-key-secret/--security-token）
  s = s.replace(/(--(?:token|password|passwd|api-key|apikey|secret|pat|access-key-id|access-key-secret|security-token)(?:\s+|=))("?)[^\s"',;}&]+\2/gi, '$1***');
  // 裸阿里云 AccessKeyId / STS token（无键值上下文；口径对齐仓库既有 M1/R1 凭证识别：
  // requirement-round-compare maskCompareText M1、team-package-rules R1_PATTERNS）
  s = s.replace(/\bLTAI[A-Za-z0-9]{12,24}\b/g, 'LTAI****');
  s = s.replace(/\bSTS\.[A-Za-z0-9]{12,}\b/g, 'STS.****');
  return s;
}

function truncateHead(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…（已截断）' : s;
}

/* ---------------- 工具分类 / 对象与版本提取（AC3/AC4 确定性规则） ---------------- */

const SHELL_TOOLS = new Set(['execute_shell_command', 'bash', 'shell', 'run_shell_command', 'execute_shell']);
const CLI_HEADS = new Set(['at-cli', 'git', 'npm', 'npx', 'node', 'python3', 'python', 'tsc', 'curl', 'docker', 'kubectl', 'mvn', 'go']);
/** 检查类操作（build/test/tsc/pytest/go test/mvn test；确定性命令模式，不预设工具名） */
const CHECK_PATTERN = /\bnpm\s+(?:run\s+)?(?:build|test)\b|\bnode\s+--test\b|\btsc\b|\bpytest\b|\bgo\s+test\b|\bmvn\s+(?:-\S+\s+)*test\b/;
const SHA40_PATTERN = /\b[0-9a-f]{40}\b/;
const ULID_ARG_PATTERN = /\b01[A-HJKMNP-TV-Z0-9]{24}\b/;

/** 命令首个有效 token（跳过 env 赋值前缀与 sudo；取 basename；含 shell 元字符 → null 不猜） */
function firstToken(cmd: string): string | null {
  const tokens = cmd.trim().split(/\s+/);
  for (const t of tokens) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) continue;   // FOO=bar 前缀
    if (t === 'sudo' || t === 'env') continue;
    if (/[|&;<>()$`\\'"]/.test(t)) return null;
    const base = t.split('/').pop() ?? t;
    return base || null;
  }
  return null;
}

/** 工具失败分类（契约 §2.3）：shell 类工具按命令细分 mcp/cli/shell；mcp 前缀工具名 → mcp；其余 other 单列。 */
export function classifyTool(toolName: string, commandText: string | null): ToolClass {
  const t = (toolName || '').toLowerCase();
  if (t.startsWith('mcp__') || /^mcp[-_]/.test(t)) return 'mcp';
  if (SHELL_TOOLS.has(t)) {
    const cmd = commandText ?? '';
    if (/\bmcporter\s+(?:call|list)\b/.test(cmd)) return 'mcp';
    const head = firstToken(cmd);
    if (head && CLI_HEADS.has(head)) return 'cli';
    return 'shell';
  }
  return 'other';
}

/** 操作对象/版本提取（契约 §2.2；提取失败 null 单列不造数）。原文仅内存中间量。 */
export function extractTargetVersion(commandText: string | null, argsText: string | null): { target: string | null; version: string | null } {
  const cmd = commandText ?? '';
  const version = SHA40_PATTERN.exec(cmd + ' ' + (argsText ?? ''))?.[0] ?? null;
  let target: string | null = null;
  // ① 入参 JSON 的路径/引用键（read_file/grep_search 等内置工具）
  if (argsText) {
    try {
      const o = JSON.parse(argsText) as Record<string, unknown>;
      for (const k of ['file_path', 'path', 'fileRef', 'url']) {
        if (typeof o[k] === 'string' && (o[k] as string) !== '') { target = o[k] as string; break; }
      }
    } catch { /* 非 JSON */ }
  }
  if (!target && cmd) {
    // ② mcporter：server.tool（--server/--tool 或位置参数）
    if (/\bmcporter\s+(?:call|list)\b/.test(cmd)) {
      const srv = /--server(?:\s+|=)([A-Za-z0-9._-]+)/.exec(cmd)?.[1] ?? null;
      const tl = /--tool(?:\s+|=)([A-Za-z0-9._-]+)/.exec(cmd)?.[1] ?? null;
      if (srv || tl) target = [srv, tl].filter(Boolean).join('.');
      else {
        const pos = /\bmcporter\s+(?:call|list)\s+([A-Za-z0-9._-]+)/.exec(cmd)?.[1] ?? null;
        if (pos && pos.includes('.')) target = pos;
      }
    } else if (/\bat-cli\b/.test(cmd)) {
      // ③ at-cli：子命令 + 首个任务/子任务 ULID 参（ID 非凭证，可出口）
      const sub = /\bat-cli\s+([a-z-]+)(?:\s+([a-z-]+))?/.exec(cmd);
      if (sub) {
        const id = ULID_ARG_PATTERN.exec(cmd)?.[0] ?? null;
        target = ['at-cli', sub[1], sub[2], id].filter(Boolean).join(' ');
      }
    } else if (/^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:sudo\s+)?git\b/.test(cmd)) {
      // ④ git：SHA 优先，否则首个路径样 token
      target = version ?? cmd.split(/\s+/).find(t => t.includes('/') && !t.startsWith('-')) ?? null;
    } else {
      // ⑤ 命令首个非 flag token
      const tokens = cmd.trim().split(/\s+/).filter(t => t && !t.startsWith('-') && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t));
      target = tokens[0] ?? null;
    }
  }
  return { target: target ? target.slice(0, TARGET_LIMIT) : null, version };
}

/* ---------------- 工具 span 行 → 内存记录 → 脱敏投影（1686 mapToolSpan 同口径简化） ---------------- */

/** 内存中间量：commandText/argsText/resultText 原文仅在此结构流转，投影后绝不出口（契约 §2.3） */
interface ToolOpRec extends ToolOpDto {
  commandText: string | null;
  errorKindRaw: string | null;
  errorMessageRaw: string | null;
}

function stripService(serviceName: string): string | null {
  // requirement-evidence-service.ts:504 同写法（私有函数不跨文件 import，独立实现）
  if (!serviceName) return null;
  return serviceName.startsWith(SERVICE_PREFIX) ? serviceName.slice(SERVICE_PREFIX.length) : serviceName;
}

/** serviceName → 团队快照角色（stageOfService:315 同写法：剥前缀 → agentId → members.agents 精确匹配）；
 *  无法归属 → unknown 单列（不丢弃、不与已知角色合并）。 */
export function roleOfService(serviceName: string, agents: AgentcoreTeamAgent[] | null): string {
  const agentId = stripService(serviceName);
  if (!agentId || !agents) return UNKNOWN_ROLE;
  return agents.find(a => a.agentId === agentId)?.role || UNKNOWN_ROLE;
}

function isoFromNs(v: string | null | undefined): string | null {
  if (!v) return null;
  try {
    const n = BigInt(v);
    return n > 0n ? new Date(Number(n / 1_000_000n)).toISOString() : null;
  } catch { return null; }
}

/** 入参/返回键自适应（1686 detectSpanFields 同口径：键名特征检测，token/usage 键不触碰） */
function detectAttrKeys(rows: Array<Record<string, string>>): { argsKeys: string[]; resultKeys: string[] } {
  const args = new Set<string>();
  const results = new Set<string>();
  for (const row of rows) {
    let attrs: Record<string, unknown> = {};
    try { attrs = JSON.parse(row.attributes || '{}') as Record<string, unknown>; } catch { /* 非 JSON */ }
    for (const key of Object.keys(attrs)) {
      const k = key.toLowerCase();
      if (k.includes('token') || k.includes('usage')) continue;
      if (k.includes('argument') || k === 'input' || k.includes('command') || k.endsWith('.input') || k.includes('tool_input')) args.add(key);
      else if (k.includes('result') || k === 'output' || k.endsWith('.output') || k.includes('tool_output')) results.add(key);
    }
  }
  return { argsKeys: [...args], resultKeys: [...results] };
}

/** 单 span 行 → 内存记录（白名单投影前的解析；原文仅内存流转）。
 *  revisionAtMs = 事件流最新 subtask_revision_requested 时刻（null=不可用 → 无复测标记）。 */
function mapToolOp(
  row: Record<string, string>, keys: { argsKeys: string[]; resultKeys: string[] },
  agents: AgentcoreTeamAgent[] | null, revisionAtMs: number | null,
): ToolOpRec {
  const attrs = row.attributes || '';
  let attrsObj: Record<string, unknown> = {};
  try { attrsObj = JSON.parse(attrs) as Record<string, unknown>; } catch { /* 非 JSON */ }
  const attrByKey = (k: string): string | null => {
    const v = attrsObj[k];
    if (typeof v === 'string') return v || null;
    if (v != null) return JSON.stringify(v);
    const m = new RegExp('"' + k.replace(/\./g, '\\.') + '"\\s*:\\s*"([^"]*)"').exec(attrs);
    return m ? m[1] : null;
  };
  let argsText: string | null = null;
  for (const k of keys.argsKeys) { const v = attrByKey(k); if (v != null && v !== '') { argsText = v; break; } }
  let resultText: string | null = null;
  for (const k of keys.resultKeys) { const v = attrByKey(k); if (v != null && v !== '') { resultText = v; break; } }

  const startNs = row.startTime || null;
  const endNs = row.endTime || null;
  let durationMs: number | null = null;
  if (startNs && endNs) {
    try {
      const d = (BigInt(endNs) - BigInt(startNs)) / 1_000_000n;
      if (d >= 0n) durationMs = Number(d);
    } catch { /* 缺失 → null */ }
  }
  const at = isoFromNs(startNs);
  const atMs = at != null ? Date.parse(at) : null;

  const spanName = row.spanName || '';
  const tool = spanName.startsWith('execute_tool ') ? spanName.slice('execute_tool '.length) : spanName;
  // shell 类命令文本：入参 JSON command/cmd/command_line 键或裸文本（1686 同口径）
  let commandText: string | null = null;
  if (argsText) {
    try {
      const o = JSON.parse(argsText) as Record<string, unknown>;
      for (const k of ['command', 'cmd', 'command_line']) {
        if (typeof o[k] === 'string') { commandText = o[k] as string; break; }
      }
    } catch { /* 非 JSON */ }
    if (!commandText && /mcporter|at-cli|npm |git |python3? /.test(argsText)) commandText = argsText;
  }
  const agentId = stripService(row.serviceName || '');
  const role = roleOfService(row.serviceName || '', agents);
  const { target, version } = extractTargetVersion(commandText, argsText);
  const isCheck = CHECK_PATTERN.test(commandText ?? '');
  const outcome = spanOutcome(row.statusCode);
  // 错误提取（1678 候选键口径：error.type / exception.message；回落 resultText）
  const errType = attrByKey('error.type');
  const excMsg = attrByKey('exception.message') ?? attrByKey('error.message');
  return {
    spanId: row.spanId || null, traceId: row.traceId || null,
    at, durationMs, agentId, role,
    tool, klass: classifyTool(tool, commandText),
    target, version, outcome, isCheck,
    excludable: {
      independentQa: role === 'qa',
      postRevisionRetest: isCheck && revisionAtMs != null && atMs != null && atMs > revisionAtMs,
    },
    commandPreview: commandText ? truncateHead(redactSecrets(commandText), COMMAND_PREVIEW_LIMIT) : null,
    commandText,
    errorKindRaw: outcome === 'failed' ? (errType ?? (excMsg != null ? 'exception.message' : null)) : null,
    errorMessageRaw: outcome === 'failed' ? (excMsg ?? errType ?? resultText) : null,
  };
}

/** 内存记录 → 脱敏 DTO（原文丢弃；errorKind 脱敏 ≤64 / errorMessage 脱敏 ≤512） */
function projectOp(rec: ToolOpRec): ToolOpDto {
  const { commandText: _c, errorKindRaw: _k, errorMessageRaw: _m, ...dto } = rec;
  return dto;
}
function projectFailure(rec: ToolOpRec): ToolFailureDto {
  return {
    ...projectOp(rec),
    // rework N1（评审建议，纵深防御）：errorKind 同过脱敏再截断（先脱敏后截断，与 errorMessage 同口径）
    errorKind: rec.errorKindRaw != null ? redactSecrets(rec.errorKindRaw).slice(0, ERROR_KIND_LIMIT) : null,
    errorMessage: rec.errorMessageRaw != null
      ? truncateHead(redactSecrets(rec.errorMessageRaw), ERROR_MSG_LIMIT) : null,
  };
}

/* ---------------- 重复归并（AC3；读时排除，零持久化） ---------------- */

const dupKeyOf = (op: { role: string; tool: string; target: string | null; version: string | null }): string =>
  [op.role, op.tool, op.target ?? '\u0000null', op.version ?? '\u0000null'].join('\u0000');

/** 重复操作归并（纯函数）：键 = 角色×工具×操作对象×版本；duplicateCount = max(0, 保留次数−1)；
 *  candidate = 版本为 40 位 SHA 且组内全检查类且原始次数 ≥2（同一提交重复检查候选）；
 *  exclude 命中 excludable 标记即移除（excludedCount 计数，排除后不计入重复次数）。 */
export function groupDuplicateOps(ops: ToolOpDto[], exclude: ReadonlySet<ExcludeFlag>): DuplicateGroupDto[] {
  const buckets = new Map<string, ToolOpDto[]>();
  for (const op of ops) {
    const key = dupKeyOf(op);
    const list = buckets.get(key);
    if (list) list.push(op); else buckets.set(key, [op]);
  }
  const groups: DuplicateGroupDto[] = [];
  for (const list of buckets.values()) {
    const first = list[0];
    const isExcluded = (op: ToolOpDto): boolean =>
      (exclude.has('independent-qa') && op.excludable.independentQa)
      || (exclude.has('post-revision-retest') && op.excludable.postRevisionRetest);
    const kept = list.filter(op => !isExcluded(op));
    const versionIsSha = first.version != null && /^[0-9a-f]{40}$/.test(first.version);
    groups.push({
      role: first.role,
      roleLabel: first.role === UNKNOWN_ROLE ? UNKNOWN_ROLE_LABEL : first.role,
      tool: first.tool, klass: first.klass,
      target: first.target, version: first.version,
      occurrences: list.length,
      excludedCount: list.length - kept.length,
      duplicateCount: Math.max(0, kept.length - 1),
      candidate: versionIsSha && list.length >= 2 && list.every(op => op.isCheck),
      excludable: {
        independentQa: list.filter(op => op.excludable.independentQa).length,
        postRevisionRetest: list.filter(op => op.excludable.postRevisionRetest).length,
      },
      events: kept,
    });
  }
  return groups.sort((a, b) =>
    b.duplicateCount - a.duplicateCount || b.occurrences - a.occurrences
    || dupKeyOf(a).localeCompare(dupKeyOf(b)));
}

/* ---------------- SLS 通道（1558/1680/1686 同口径独立实现；私有函数不跨文件 import） ---------------- */

interface CredsCandidate extends SlsCreds { source: 'shared' | 'instance' }

async function credCandidates(acInstance: string): Promise<CredsCandidate[]> {
  const cands: CredsCandidate[] = [];
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) cands.push({ ak: shared.ak, sk: shared.sk, securityToken: shared.securityToken, source: 'shared' });
  try {
    const ctx = await requireAgentcoreCreds(acInstance);
    if (ctx.ak && ctx.sk && !cands.some(c => c.ak === ctx.ak)) {
      cands.push({ ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken, source: 'instance' });
    }
  } catch { /* 无实例凭证：共享候选为唯一路径 */ }
  return cands;
}

interface SpanTarget { creds: SlsCreds; project: string; ttl: number | null }
type SpanTargetResult = { ok: true; target: SpanTarget } | { ok: false; state: CollabSectionState; detail: string };

const ttlCache = new Map<string, { ttl: number | null; at: number }>();
async function getTtlCached(region: string, project: string, creds: SlsCreds): Promise<number | null> {
  const key = `${region}:${project}:${LOGSTORE}`;
  const hit = ttlCache.get(key);
  if (hit && Date.now() - hit.at < TTL_CACHE_MS) return hit.ttl;
  let ttl: number | null = null;
  try { ttl = (await slsGetLogStore(region, project, LOGSTORE, creds)).ttl; } catch { /* ttl 未知 → 绝不判 expired */ }
  ttlCache.set(key, { ttl, at: Date.now() });
  return ttl;
}

async function resolveSpanTarget(binding: TaskBinding): Promise<SpanTargetResult> {
  const cands = await credCandidates(binding.acInstance);
  if (!cands.length) return { ok: false, state: 'unconfigured', detail: DETAIL_UNCONFIGURED };
  for (const cand of cands) {
    try {
      const project = await resolveXtraceProject(binding.workspaceId, binding.region, cand);
      if (!project) return { ok: false, state: 'unconfigured', detail: DETAIL_UNCONFIGURED };
      const ttl = await getTtlCached(binding.region, project, cand);
      return { ok: true, target: { creds: cand, project, ttl } };
    } catch (e) {
      if (isSlsAuthError(e)) continue;   // 仅鉴权类切换下一候选
      return { ok: false, state: 'unreachable', detail: DETAIL_UNREACHABLE };
    }
  }
  return { ok: false, state: 'forbidden', detail: DETAIL_FORBIDDEN };
}

function extractKey(escapedKey: string): string {
  return `regexp_extract(attributes, '"${escapedKey}"\\s*:\\s*"([^"]*)"', 1)`;
}
const TASK_FILTER = extractKey('agentcore\\.task_id');

/** 工具 span 查询（1686 buildToolSpanQuery 同口径；ULID 守卫先于插值；LIMIT 500） */
export function buildToolSpanQuery(taskId: string): string {
  return 'spanName: execute_tool* | SELECT serviceName, spanName, traceId, spanId, statusCode, startTime, endTime, attributes ' +
    `WHERE ${TASK_FILTER} = '${taskId}' ORDER BY startTime DESC LIMIT ${SPAN_LIMIT}`;
}

/** 分段查询（1558/1680 同口径：≤48h/段 ≤30 段；Incomplete 同段重试 ≤2；段预算 20s + 请求级截止） */
async function runSegmented(
  query: string, target: SpanTarget, region: string, from: number, to: number, start: number, deadline: number,
): Promise<Array<Record<string, string>>> {
  const segments: Array<{ from: number; to: number }> = [];
  let cur = from;
  while (cur < to) {
    const segTo = Math.min(cur + SEGMENT_SECONDS, to);
    segments.push({ from: cur, to: segTo });
    cur = segTo;
  }
  if (segments.length > MAX_SEGMENTS) throw new AdapterError('观测查询窗口超分段预算');
  const out: Array<Record<string, string>> = [];
  for (const seg of segments) {
    if (Date.now() - start > SECTION_BUDGET_MS) throw new AdapterError('观测查询预算耗尽（20s）');
    if (Date.now() > deadline) throw new AdapterError('观测请求预算耗尽（30s）');
    let complete = false;
    for (let attempt = 0; attempt < 3 && !complete; attempt++) {
      const res = await slsGetLogsV2({
        project: target.project, region, logstore: LOGSTORE,
        from: seg.from, to: seg.to, query, timeoutMs: QUERY_TIMEOUT_MS,
      }, target.creds);
      if (res.progress === 'Complete') { out.push(...res.rows); complete = true; }
    }
    if (!complete) throw new AdapterError('SLS 查询结果不完整（Incomplete）');
  }
  return out;
}

/** 团队成员快照只读点查（errorStageAgents:315 邻域同写法；失败 → null → 角色 unknown，不使通道失败） */
async function teamAgents(projectId: number, teamId: string): Promise<AgentcoreTeamAgent[] | null> {
  try {
    const row = await queryOne<{ members: { agents?: AgentcoreTeamAgent[] } | null }>(
      'SELECT members FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [projectId, teamId]);
    return row?.members?.agents ?? null;
  } catch { return null; }
}

/* ---------------- 事件通道（E02 fetchAllEvents 同口径只读分页） ---------------- */

async function fetchAllEvents(baseUrl: string, accessToken: string, taskId: string): Promise<{ events: TeamTaskEvent[]; truncated: boolean }> {
  const events: TeamTaskEvent[] = [];
  let cursor: string | undefined;
  let truncated = false;
  const seenCursors = new Set<string>();
  for (let p = 0; p < MAX_EVENT_PAGES; p++) {
    const page = await listTaskEventsPaged({ baseUrl, accessToken, taskId, cursor, limit: EVENT_PAGE_LIMIT });
    for (const e of page.events) {
      if (events.length < MAX_EVENTS) events.push(e);
    }
    if (!page.nextCursor) break;
    if (events.length >= MAX_EVENTS || p === MAX_EVENT_PAGES - 1 || seenCursors.has(page.nextCursor)) {
      truncated = true;
      break;
    }
    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return { events, truncated };
}

/* ---------------- prep（观测 prepareObservation 步骤 1/2/4 同口径；归属校验 W4/W5） ---------------- */

interface CollabPrep {
  projectId: number; requirementId: number; taskId: string;
  binding: TaskBinding | null;
  window: { from: string; to: string };
  from: number; to: number;
}

async function prepareCollab(projectId: number, requirementId: number, taskIdInput?: string | null): Promise<CollabPrep> {
  // 1) taskId 解析：入参 ?? 需求活跃 team_task_id ?? 最近 team 执行行；均无 → W4
  const reqRow = await queryOne<{ team_task_id: string | null }>(
    'SELECT team_task_id FROM requirement WHERE id = $1', [requirementId]);
  let taskId = taskIdInput?.trim() || reqRow?.team_task_id || null;
  if (!taskId) {
    const latest = await queryOne<{ task_id: string }>(
      "SELECT task_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
      [requirementId]);
    taskId = latest?.task_id ?? null;
  }
  if (!taskId) throw new AdapterError('该需求暂无团队任务执行记录，无法查询协作归因数据');

  // 2) 归属校验（AC5 越权防护，观测 W5 同口径）：活跃字段/执行行/队列行任一命中；ULID 守卫先于插值
  const owned = taskId === reqRow?.team_task_id
    || !!(await queryOne<{ n: number }>(
      "SELECT 1 AS n FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]))
    || !!(await queryOne<{ n: number }>(
      'SELECT 1 AS n FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2 AND team_task_id = $3',
      [projectId, requirementId, taskId]));
  if (!owned || !ULID_PATTERN.test(taskId)) {
    throw new AdapterError('任务不属于该需求，不能查询其协作归因数据');
  }

  // 3) 绑定解析（权威；null = 项目无团队 → 各通道 unconfigured）
  const binding = await resolveTaskBinding(projectId, requirementId, { taskId });

  // 4) 执行窗口 [sent_at−1h, finished_at+1h]（在途 to=now；sent_at 缺失防御回落，观测同口径）
  const execRow = await queryOne<{ sent_at: string | null; finished_at: string | null; outcome: string }>(
    "SELECT sent_at, finished_at, outcome FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
    [requirementId, taskId]);
  let sentMs = execRow?.sent_at ? Date.parse(execRow.sent_at) : NaN;
  const finishedMs = execRow?.finished_at ? Date.parse(execRow.finished_at) : NaN;
  if (Number.isNaN(sentMs)) {
    const q = await queryOne<{ sent_at: string | null }>(
      'SELECT sent_at FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2', [projectId, requirementId]);
    sentMs = q?.sent_at ? Date.parse(q.sent_at) : NaN;
  }
  if (Number.isNaN(sentMs)) sentMs = (Number.isNaN(finishedMs) ? Date.now() : finishedMs) - 24 * 3600_000;
  const running = !execRow || execRow.outcome === 'running';
  const endMs = running || Number.isNaN(finishedMs) ? Date.now() : finishedMs + WINDOW_MARGIN_S * 1000;
  const from = Math.floor((sentMs - WINDOW_MARGIN_S * 1000) / 1000);
  const to = Math.ceil(endMs / 1000);
  return {
    projectId, requirementId, taskId, binding,
    window: { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() },
    from, to,
  };
}

/* ---------------- 通道 builder（独立裁决；单通道失败不影响另一通道） ---------------- */

function emptyWaitStats(): WaitStatsDto {
  return { total: 0, closed: 0, unclosed: 0, avgClosedWaitMs: null, naiveSumMs: 0, mergedMs: 0, overlapSavedMs: 0 };
}
function waitsSection(state: CollabSectionState, detail: string | null): WaitsSection {
  return { state, detail, truncated: false, items: [], stats: emptyWaitStats(), byKind: waitStatsByKind([]) };
}

interface WaitsResult { section: WaitsSection; revisionAtMs: number | null }

/** 等待通道：绑定 → 事件流只读分页 → 配对 + 统计；forbidden=AC_UNAUTHORIZED（E02 同判定）；
 *  绑定/配置类 AdapterError → unconfigured（用户可见消息）；其余 → unreachable。 */
async function buildWaitsChannel(prep: CollabPrep): Promise<WaitsResult> {
  if (!prep.binding) return { section: waitsSection('unconfigured', DETAIL_UNCONFIGURED), revisionAtMs: null };
  try {
    const bound = await buildBoundTaskContext(prep.projectId, prep.binding);
    const { events, truncated } = await fetchAllEvents(bound.taskApiBase, bound.team.accessToken, prep.taskId);
    const sorted = dedupeSortEvents(events);
    if (!sorted.length) {
      return { section: { ...waitsSection('empty', DETAIL_EVENTS_EMPTY), truncated }, revisionAtMs: null };
    }
    const items = pairWaitIntervals(sorted);
    const revisions = sorted.filter(e => e.type === 'subtask_revision_requested');
    const revisionAtMs = revisions.length > 0
      ? cstToUtc(revisions[revisions.length - 1].createdAt)?.getTime() ?? null : null;
    return {
      section: {
        state: 'ok', detail: null, truncated,
        items, stats: waitStatsOf(items), byKind: waitStatsByKind(items),
      },
      revisionAtMs,
    };
  } catch (e) {
    if (e instanceof AdapterError && e.code === 'AC_UNAUTHORIZED') {
      return { section: waitsSection('forbidden', DETAIL_EVENTS_FORBIDDEN), revisionAtMs: null };
    }
    if (e instanceof AdapterError && !e.code) {
      return { section: waitsSection('unconfigured', e.message), revisionAtMs: null };
    }
    return { section: waitsSection('unreachable', DETAIL_EVENTS_UNREACHABLE), revisionAtMs: null };
  }
}

interface SpanChannelResult {
  duplicates: DuplicatesSection; toolFailures: ToolFailuresSection;
}

function spanSections(state: CollabSectionState, detail: string | null, exclude: ExcludeFlag[]): SpanChannelResult {
  return {
    duplicates: {
      state, detail, truncated: false, exclude, groups: [],
      totals: { operations: 0, duplicateCount: 0, excludedCount: 0, candidateGroups: 0 },
    },
    toolFailures: { state, detail, truncated: false, byClass: { mcp: 0, cli: 0, shell: 0, other: 0 }, total: 0, items: [] },
  };
}

/** 工具通道：span 查询 → 脱敏投影 → 重复归并 + 失败分类（共用一次查询，两节同状态）。 */
async function buildSpanChannel(
  prep: CollabPrep, revisionAtMs: number | null, exclude: ExcludeFlag[], deadline: number,
): Promise<SpanChannelResult> {
  if (!prep.binding) return spanSections('unconfigured', DETAIL_UNCONFIGURED, exclude);
  const target = await resolveSpanTarget(prep.binding);
  if (!target.ok) return spanSections(target.state, target.detail, exclude);
  const t = target.target;
  const start = Date.now();
  let rows: Array<Record<string, string>>;
  try {
    rows = await runSegmented(buildToolSpanQuery(prep.taskId), t, prep.binding.region, prep.from, prep.to, start, deadline);
  } catch (e) {
    const r = isSlsAuthError(e)
      ? spanSections('forbidden', DETAIL_FORBIDDEN, exclude)
      : spanSections('unreachable', DETAIL_UNREACHABLE, exclude);
    return r;
  }
  const truncated = rows.length >= SPAN_LIMIT;
  if (rows.length > SPAN_LIMIT) rows = rows.slice(0, SPAN_LIMIT);
  if (!rows.length) {
    // 零行裁决（1558 口径）：仅 ttl 已知且窗口整体超出保留期才 expired
    const state: CollabSectionState = t.ttl != null && prep.to * 1000 < Date.now() - t.ttl * 86400_000 ? 'expired' : 'empty';
    return spanSections(state, state === 'expired' ? DETAIL_EXPIRED : DETAIL_EMPTY, exclude);
  }
  const agents = await teamAgents(prep.projectId, prep.binding.teamId);
  const keys = detectAttrKeys(rows);
  const recs = rows.map(r => mapToolOp(r, keys, agents, revisionAtMs));
  const ops = recs.map(projectOp);
  const excludeSet = new Set(exclude);
  const groups = groupDuplicateOps(ops, excludeSet);
  const failures = recs.filter(r => r.outcome === 'failed').map(projectFailure);
  const byClass: Record<ToolClass, number> = { mcp: 0, cli: 0, shell: 0, other: 0 };
  for (const f of failures) byClass[f.klass] += 1;
  return {
    duplicates: {
      state: 'ok', detail: null, truncated, exclude, groups,
      totals: {
        operations: ops.length,
        duplicateCount: groups.reduce((s, g) => s + g.duplicateCount, 0),
        excludedCount: groups.reduce((s, g) => s + g.excludedCount, 0),
        candidateGroups: groups.filter(g => g.candidate).length,
      },
    },
    toolFailures: { state: 'ok', detail: null, truncated, byClass, total: failures.length, items: failures },
  };
}

/* ---------------- 主入口（契约 §1.1） ---------------- */

export async function buildCollabAttribution(
  projectId: number, requirementId: number, requirementCode: string,
  opts?: { taskId?: string | null; exclude?: ExcludeFlag[] },
): Promise<CollabAttributionDto> {
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  const prep = await prepareCollab(projectId, requirementId, opts?.taskId);
  const exclude = opts?.exclude ?? [];
  // 两通道独立裁决：等待通道先行（供 revisionAtMs），工具通道消费之；任一失败不阻塞另一通道
  const waits = await buildWaitsChannel(prep);
  const spans = await buildSpanChannel(prep, waits.revisionAtMs, exclude, deadline);
  const notes = [...COLLAB_NOTES];
  if (waits.section.truncated) notes.push(`事件流超出读取上限（${MAX_EVENT_PAGES} 页/${MAX_EVENTS} 条），已截断：等待统计不完整，仅基于已读取事件`);
  if (spans.duplicates.truncated) notes.push(`工具 span 达读取上限（${SPAN_LIMIT} 条），已截断：重复/失败统计不完整`);
  if (waits.section.state !== 'ok' && waits.section.state !== 'empty') {
    notes.push('事件流不可用：改版后复测标记缺失（无法定位最新返修事件），重复归并不因此失败');
  }
  return {
    requirementId, requirementCode, taskId: prep.taskId, window: prep.window,
    waits: waits.section, duplicates: spans.duplicates, toolFailures: spans.toolFailures, notes,
  };
}

/* ---------------- 下钻入口（契约 §1.2；脱敏单 span 详情） ---------------- */

/** 单 span 下钻：同窗口工具 span 查询按 spanId 精确过滤；未命中 → null（路由 404）；
 *  通道不可用 → AdapterError（五状态文案，路由 422）。revisionAtMs 经 type 过滤只读事件查询 best-effort。 */
export async function getCollabToolEvent(
  projectId: number, requirementId: number, spanId: string, taskIdInput?: string | null,
): Promise<ToolFailureDto | null> {
  if (!SPAN_ID_PATTERN.test(spanId)) throw new AdapterError('事件 ID 非法');
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  const prep = await prepareCollab(projectId, requirementId, taskIdInput);
  if (!prep.binding) throw new AdapterError(DETAIL_UNCONFIGURED);
  const target = await resolveSpanTarget(prep.binding);
  if (!target.ok) throw new AdapterError(target.detail);
  const t = target.target;
  let rows: Array<Record<string, string>>;
  try {
    rows = await runSegmented(buildToolSpanQuery(prep.taskId), t, prep.binding.region, prep.from, prep.to, Date.now(), deadline);
  } catch (e) {
    throw new AdapterError(isSlsAuthError(e) ? DETAIL_FORBIDDEN : DETAIL_UNREACHABLE);
  }
  const row = rows.find(r => r.spanId === spanId);
  if (!row) return null;
  const agents = await teamAgents(prep.projectId, prep.binding.teamId);
  let revisionAtMs: number | null = null;
  try {
    const bound = await buildBoundTaskContext(prep.projectId, prep.binding);
    const revs = await listTaskEvents({
      baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken,
      taskId: prep.taskId, type: 'subtask_revision_requested', limit: 100,
    });
    const times = revs.map(e => cstToUtc(e.createdAt)?.getTime() ?? null).filter((x): x is number => x != null);
    revisionAtMs = times.length > 0 ? Math.max(...times) : null;
  } catch { /* 事件通道不可用 → 无复测标记（不使下钻失败） */ }
  const keys = detectAttrKeys([row]);
  return projectFailure(mapToolOp(row, keys, agents, revisionAtMs));
}