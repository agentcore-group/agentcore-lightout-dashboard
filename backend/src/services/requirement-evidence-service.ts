import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  slsGetLogsV2, slsGetLogStore, slsListProjects, resolveXtraceProject, isSlsAuthError,
  type SlsCreds,
} from '../adapters/sls';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import {
  requireAgentcoreCreds, resolveTaskBinding, getProjectAgentConfig, type TaskBinding,
} from './agent-team-service';
import { getKbSyncSettings } from './kb-sync-service';
import type { AgentConfigDetail } from '../adapters/agentcore';

/**
 * REQ-2026-1686：复盘「Skill 与知识库使用证据」只读查询服务
 * （唯一契约 = docs/design/2026-12-21-req-2026-1686-review-skill-kb-evidence.md，arch evidence-design 评审稿）。
 * 四级证据（挂载/加载/真实调用/命中及引用，每级三态 yes/no/unknown + 证据来源时间戳/ID）、
 * mcporter 间接调用归因（仅 server/tool 名、耗时、成败白名单投影）、按角色聚合（与 TimelineWorker 同键）。
 * 纪律：查询链路只读——零 INSERT/UPDATE/DELETE、零队列推进、零观测缓存写、零 usage 写、零 Matrix 发送、
 * 零 AgentCore 写接口；凭证仅内存流转，绝不落日志/进 DTO/进错误文案；缺证据显式「未知」（null），
 * 不记 0、不虚构命中；时间一律 UTC，span 时间轴一律 startTime（纳秒），绝不用 __time__（冲洗时间）。
 * 共享文件零改动（REQ-2026-1680/1678 在途）：观测服务私有函数不 import，同口径逻辑独立实现
 * （1558/1546 口径来源逐处注释）；五状态文案逐字复制（QA 字符串相等断言防漂移）。
 * 首查锁定（契约 §4.5）：工具 span arguments/result 等字面键名未锁定项在查询时以原始行采样自适应检测，
 * 检测失败 → 对应通道降级「未知」+ notes 如实披露，不造数。
 */

/* ---------------- 常量（契约 §4.1/§4.2 锁定；1558/1546 口径独立实现） ---------------- */

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;   // ULID Crockford base32 守卫（杜绝查询注入，1546 逐字）
const LOGSTORE = 'logstore-tracing';               // xtrace 主通道（1546 实测定案）
const WINDOW_MARGIN_S = 3600;                      // 执行窗口前后 ±1h 余量（1558 同口径）
const SEGMENT_SECONDS = 48 * 3600;                 // 单查询窗口 ≤48h 分段
const MAX_SEGMENTS = 30;                           // 分段预算 30 段：超出 unreachable（不静默截断）
const TOTAL_BUDGET_MS = 30_000;                    // 端点总预算 30s（契约 §4.1）
const QUERY_TIMEOUT_MS = 15_000;                   // 单 GetLogsV2 超时
const CONFIG_BUDGET_MS = 12_000;                   // L1 配置拉取子预算 12s
const CONFIG_AGENT_TIMEOUT_MS = 15_000;            // 单 agent 配置 15s
const CONFIG_CONCURRENCY = 3;                      // 配置拉取并发 ≤3
const TTL_CACHE_MS = 3_600_000;                    // logstore ttl 缓存 1h（内存只读缓存，非观测缓存写）
const PROJECT_TTL_MS = 3_600_000;                  // agentloop project 解析缓存：命中 1h
const PROJECT_NULL_TTL_MS = 300_000;               // 解析 null 缓存 5min（防热循环）
const FLUSH_DELAY_MS = 60 * 60_000;                // 冲洗延迟窗守卫 60min（1546 口径：~40min 冲洗延迟）
const SPAN_LIMIT = 200;                            // 工具 span 明细上限（契约 E2）
const RAW_SAMPLE_LIMIT = 3;                        // 首查原始行采样条数（字段锁定用）
const TOOL_EVENT_LIMIT = 200;                      // agentloop tool_event 上限
const TRAJECTORY_LIMIT = 50;                       // trajectory 上限（input/output 大字段，预算守卫）
const MCPORTER_LIMIT = 200;                        // mcporter 归因清单上限（契约 §2.2）
const REFS_PER_LEVEL = 5;                          // 每级证据 refs ≤5（超出截断 + notes）
const NOTES_MAX = 20;                              // notes ≤20 条
const NOTE_LEN_MAX = 120;                          // 每条 ≤120 字
const SERVICE_PREFIX = 'agentteams-worker-';       // serviceName 剥前缀 → agentId（1546 §1.4 实测约定，含 leader）
const KB_TOOL_NAME = 'SearchKnowledgeBase';        // KB 检索工具名（arch 活体实证 A-5）
const CONTEXT_MCP_MARK = 'agentcore-context-mcp';  // runtime 注入 KB 检索通道标记（arch 活体实证 A-6；不在 spec.tools）

/* ---------------- DTO（契约 §2.2 唯一契约，逐字） ---------------- */

/** 证据段可用性：与观测五状态同值域（requirement-observation-service.ts ObservationState 同构，独立定义避免共享文件改动） */
export type EvidenceSectionState = 'ok' | 'expired' | 'empty' | 'unconfigured' | 'forbidden' | 'unreachable';
/** 单级三态：yes=实证存在 / no=实证缺席（查询成功零命中且过冲洗窗） / unknown=证据不足（绝不记 0/不虚构） */
export type EvidenceLevelState = 'yes' | 'no' | 'unknown';

export interface EvidenceRef {
  kind: 'span' | 'tool-event' | 'trajectory' | 'agentcore-spec' | 'kb-config' | 'result-text' | 'shell-output';
  id: string | null;
  traceId: string | null;
  agentId: string | null;
  at: string | null;
  note: string | null;
}

export interface EvidenceLevel {
  state: EvidenceLevelState;
  refs: EvidenceRef[];
  detail: string | null;
}

export interface SkillEvidenceItem {
  kind: 'skill';
  name: string;
  mounted: {
    state: EvidenceLevelState;
    members: Array<{
      agentId: string; role: string; state: EvidenceLevelState;
      versionSelector: { type: string; value: string } | null; sourceType: string | null;
      ref: EvidenceRef | null;
    }>;
  };
  loaded: EvidenceLevel;
  invoked: EvidenceLevel;
  cited: EvidenceLevel;
  calls: number | null;
}

export interface KbEvidenceItem {
  kind: 'kb';
  kbId: string | null; name: string | null;
  mounted: EvidenceLevel; loaded: EvidenceLevel; invoked: EvidenceLevel;
  hit: EvidenceLevel;
  cited: EvidenceLevel;
  searches: number | null;
  hits: number | null;
}

/** mcporter 间接调用白名单投影（契约 §3 归因产物；禁录字段见契约 §2.5） */
export interface McporterCallItem {
  server: string;
  tool: string;
  matchedServer: string | null;
  agentId: string | null;
  at: string | null;
  durationMs: number | null;
  outcome: 'success' | 'failed' | 'unknown';
  ref: EvidenceRef;
}

/** 按成员聚合行：role/userId 与 TimelineWorker 完全同键（契约 §6.1） */
export interface RoleEvidenceRow {
  role: string;
  userId: string;
  teamRole: 'leader' | 'worker' | null;
  calls: number | null;
  totalDurationMs: number | null;
  failedCalls: number | null;
  mcporterCalls: number | null;
  state: EvidenceSectionState;
}

export interface RoleTotals {
  calls: number | null; totalDurationMs: number | null; failedCalls: number | null; mcporterCalls: number | null;
}

export interface ReviewEvidenceDto {
  reviewId: number; taskId: string; requirementId: number;
  binding: {
    acInstance: string; region: string; workspaceId: string; teamId: string;
    teamName: string; roomId: string | null; source: string;
  } | null;
  window: { from: string; to: string };
  state: EvidenceSectionState;
  detail: string | null;
  skills: SkillEvidenceItem[];
  kbs: KbEvidenceItem[];
  mcporterCalls: McporterCallItem[];
  roles: RoleEvidenceRow[];
  roleTotals: { leader: RoleTotals | null; worker: RoleTotals | null };
  generatedAt: string;
  degraded: boolean;
  notes: string[];
}

/* ---------------- 五状态中文文案（契约 §5：与 requirement-observation-service.ts:64-68 逐字同源） ----------------
 * 复制原因：DETAIL_* 为观测服务私有常量（未导出），REQ-2026-1680 在途共享文件零改动，不 import 私有面；
 * QA 以字符串相等断言防漂移（tests/api/req-2026-1686）。1680 合入后若导出公共 helper，切换复用另单评估。 */

export const EVIDENCE_DETAIL_EXPIRED = '日志已过期：原环境日志已超出 SLS 保留期被自然清理；已保存的结果与用量仍可查看';
export const EVIDENCE_DETAIL_EMPTY = '暂无记录：原环境中未找到该任务的日志或用量（采集尽力而为，在途/刚结束任务请稍后查看）';
export const EVIDENCE_DETAIL_UNCONFIGURED = '未配置：原工作空间观测未配置或凭证缺失，请联系管理员配置共享凭证或导入原团队';
export const EVIDENCE_DETAIL_FORBIDDEN = '权限不足：当前凭证缺少原环境日志读取权限，请联系管理员授予 SLS 读权限';
export const EVIDENCE_DETAIL_UNREACHABLE = '连接异常：无法连接原环境观测服务，请稍后重试（不会自动改查当前环境）';

const STATE_DETAILS: Record<EvidenceSectionState, string | null> = {
  ok: null, expired: EVIDENCE_DETAIL_EXPIRED, empty: EVIDENCE_DETAIL_EMPTY,
  unconfigured: EVIDENCE_DETAIL_UNCONFIGURED, forbidden: EVIDENCE_DETAIL_FORBIDDEN, unreachable: EVIDENCE_DETAIL_UNREACHABLE,
};

/** 冲洗延迟窗专属中文提示（契约 §2.1：窗内一切「缺席」判定降级 unknown） */
const FLUSH_DETAIL = 'SLS 冲洗延迟窗口内（约 40 分钟），证据可能不完整';
const CHANNEL_UNKNOWN_DETAIL = '证据通道不可用或字段未锁定，无法判定（不记 0、不虚构）';
const NO_MARK_DETAIL = '查询成功且窗口内无相关标记（已过冲洗延迟窗，实证缺席）';

/* ---------------- 通用小工具 ---------------- */

function note(notes: string[], text: string): void {
  if (notes.length >= NOTES_MAX) return;
  notes.push(text.slice(0, NOTE_LEN_MAX));
}

/** 纳秒时间戳 → UTC ISO（span startTime 专用；BigInt 精确换算，失败 null 不造数） */
export function isoFromNs(v: string | null | undefined): string | null {
  if (!v) return null;
  try {
    const ms = BigInt(v) / 1_000_000n;
    if (ms <= 0n) return null;
    return new Date(Number(ms)).toISOString();
  } catch {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? new Date(Math.floor(n / 1e6)).toISOString() : null;
  }
}

/** statusCode 语义（契约 §3.4：2=错误多份实证；0/1 按 OTel UNSET/OK 视为成功；缺失=未知） */
export function spanOutcome(statusCode: string | null | undefined): 'success' | 'failed' | 'unknown' {
  if (statusCode === '2') return 'failed';
  if (statusCode === '0' || statusCode === '1') return 'success';
  return 'unknown';
}

/** attributes 单键提取（1558 attrVal 同构独立实现；失败 null 不造数） */
function attrVal(attributes: string, key: string): string | null {
  const re = new RegExp('"' + key.replace(/\./g, '\\.') + '"\\s*:\\s*"([^"]*)"');
  const m = re.exec(attributes || '');
  return m ? m[1] : null;
}

/** ULID 守卫先于一切查询插值（1546 逐字）；空值字符串 "null" 由精确等值天然排除 */
function extractKey(escapedKey: string): string {
  return `regexp_extract(attributes, '"${escapedKey}"\\s*:\\s*"([^"]*)"', 1)`;
}
const TASK_FILTER = extractKey('agentcore\\.task_id');

/* ---------------- mcporter 命令解析（契约 §3.2；纯函数，白盒可测） ----------------
 * 保守解析：只提取 server/tool 名；--args/--params 及其后内容整体丢弃，绝不解析入参 JSON；
 * 命令文本中间量不出解析函数边界（投影后丢弃）；日志不记命令原文。 */

export interface McporterParsed { kind: 'call' | 'list'; server: string | null; tool: string | null }

const NAME_CHARSET = /^[A-Za-z0-9._-]+$/;
function guardName(v: string | null, maxLen: number): string | null {
  if (!v || v.length > maxLen || !NAME_CHARSET.test(v)) return null;
  return v;
}

/** 解析一条命令文本中的全部 mcporter 调用/发现标记（一条命令多次 call 逐次归因）。
 *  支持 --server <name>/--server=<name>、--tool 同形、位置参数 <server>.<tool>（首个点号分割）。 */
export function parseMcporterCommand(commandText: string): McporterParsed[] {
  const out: McporterParsed[] = [];
  if (!commandText) return out;
  const re = /\bmcporter\s+(call|list)\b/g;
  const matches: Array<{ kind: 'call' | 'list'; end: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(commandText)) !== null) matches.push({ kind: m[1] as 'call' | 'list', end: m.index + m[0].length });
  for (let i = 0; i < matches.length; i++) {
    const segEnd = i + 1 < matches.length ? matches[i + 1].end - (matches[i + 1].kind === 'call' ? 0 : 0) : commandText.length;
    let seg = commandText.slice(matches[i].end, segEnd);
    // 下一次 mcporter 出现处截断（避免把下一条命令的 flag 误归本条）
    const nextMc = seg.search(/\bmcporter\s+(?:call|list)\b/);
    if (nextMc >= 0) seg = seg.slice(0, nextMc);
    // --args/--params 及其后内容整体丢弃（敏感中间量禁录，契约 §2.5）
    const argsAt = seg.search(/\s--(?:args|params)\b/);
    const head = argsAt >= 0 ? seg.slice(0, argsAt) : seg;
    let server: string | null = null;
    let tool: string | null = null;
    const sm = /--server(?:\s+|=)([A-Za-z0-9._-]+)/.exec(head);
    const tm = /--tool(?:\s+|=)([A-Za-z0-9._-]+)/.exec(head);
    if (sm) server = sm[1];
    if (tm) tool = tm[1];
    if (!server || !tool) {
      // 位置参数 <server>.<tool>：取 head 中首个非 flag 且含点号的 token（server 名可含连字符）
      const tokens = head.split(/\s+/).filter(t => t && !t.startsWith('-'));
      for (const t of tokens) {
        const dot = t.indexOf('.');
        if (dot > 0 && dot < t.length - 1) {
          if (!server) server = t.slice(0, dot);
          if (!tool) tool = t.slice(dot + 1);
          break;
        }
      }
    }
    if (matches[i].kind === 'list') {
      // mcporter list [server]：发现/加载标记，不计调用（契约 §3.2）
      const tokens = head.split(/\s+/).filter(t => t && !t.startsWith('-'));
      out.push({ kind: 'list', server: guardName(tokens[0] ?? null, 128), tool: null });
      continue;
    }
    out.push({ kind: 'call', server: guardName(server, 128), tool: guardName(tool, 256) });
  }
  return out;
}

/** 归一化匹配挂载 MCP 清单（契约 §3.3）：先精确、再剥 -<32hex> 后缀前缀匹配；未匹配 null（不虚构归属） */
export function matchMountedServer(server: string, mountedNames: string[]): string | null {
  if (mountedNames.includes(server)) return server;
  const stripped = server.replace(/-[0-9a-f]{32}$/, '');
  for (const name of mountedNames) {
    const n = name.replace(/-[0-9a-f]{32}$/, '');
    if (n && (n === stripped || server.startsWith(n + '-') || name.startsWith(stripped + '-'))) return name;
  }
  return null;
}

/* ---------------- 查询语句（契约 §4.2；ULID 守卫先于插值，精确键过滤） ---------------- */

function buildVocabQuery(taskId: string): string {
  return `* | SELECT spanName, count(*) AS cnt WHERE ${TASK_FILTER} = '${taskId}' GROUP BY spanName LIMIT 100`;
}
function buildToolSpanQuery(taskId: string): string {
  return `spanName: execute_tool* | SELECT serviceName, spanName, traceId, spanId, statusCode, startTime, endTime, attributes ` +
    `WHERE ${TASK_FILTER} = '${taskId}' ORDER BY startTime DESC LIMIT ${SPAN_LIMIT}`;
}
/** 首查原始行采样（契约 §4.5：字面键名自适应锁定；SELECT * 取全字段，仅内存解析投影后丢弃） */
function buildRawSampleQuery(taskId: string): string {
  return `spanName: execute_tool* | SELECT * WHERE ${TASK_FILTER} = '${taskId}' LIMIT ${RAW_SAMPLE_LIMIT}`;
}
function buildAgentloopQuery(taskId: string, limit: number): string {
  // agentloop 全文前缀命中 + TS 侧任务字段精确过滤（列名首查自适应）
  return `${taskId} | SELECT * LIMIT ${limit}`;
}

/* ---------------- 分段查询（1558 runSegmented 同口径独立实现；总预算守卫） ---------------- */

interface SlsTarget { creds: SlsCreds; project: string; ttl: number | null }

async function runSegmented(
  query: string, target: SlsTarget, region: string, from: number, to: number, deadline: number,
): Promise<Array<Record<string, string>>> {
  const segments: Array<{ from: number; to: number }> = [];
  let cur = from;
  while (cur < to) {
    const segTo = Math.min(cur + SEGMENT_SECONDS, to);
    segments.push({ from: cur, to: segTo });
    cur = segTo;
  }
  if (segments.length > MAX_SEGMENTS) throw new AdapterError('证据查询窗口超分段预算');
  const out: Array<Record<string, string>> = [];
  for (const seg of segments) {
    if (Date.now() > deadline) throw new AdapterError('证据查询预算耗尽（30s）');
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

/* ---------------- 凭证候选与目标解析（1558 :82-126 同口径独立实现，私有函数不导出） ---------------- */

async function credCandidates(acInstance: string): Promise<SlsCreds[]> {
  const cands: SlsCreds[] = [];
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) cands.push({ ak: shared.ak, sk: shared.sk, securityToken: shared.securityToken });
  try {
    const ctx = await requireAgentcoreCreds(acInstance);
    if (ctx.ak && ctx.sk && !cands.some(c => c.ak === ctx.ak)) {
      cands.push({ ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken });
    }
  } catch { /* 无实例凭证：共享候选为唯一路径 */ }
  return cands;
}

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

type TargetResult = { ok: true; target: SlsTarget } | { ok: false; state: EvidenceSectionState };

async function resolveSlsTarget(binding: TaskBinding): Promise<TargetResult> {
  const cands = await credCandidates(binding.acInstance);
  if (!cands.length) return { ok: false, state: 'unconfigured' };
  for (const cand of cands) {
    try {
      const project = await resolveXtraceProject(binding.workspaceId, binding.region, cand);
      if (!project) return { ok: false, state: 'unconfigured' };
      const ttl = await getTtlCached(binding.region, project, cand);
      return { ok: true, target: { creds: cand, project, ttl } };
    } catch (e) {
      if (isSlsAuthError(e)) continue;   // 仅鉴权类切换下一候选（1558 口径）
      return { ok: false, state: 'unreachable' };
    }
  }
  return { ok: false, state: 'forbidden' };
}

/** agentloop project 解析（MCP 先例 server.py resolve_workspace_projects 同规则：前缀 + description 含 workspaceId）。
 *  新服务内缓存（命中 1h/null 5min）；解析 null → xtrace-only 降级 + notes（契约 §0.4/§4.3）。 */
const agentloopCache = new Map<string, { project: string | null; at: number }>();
async function resolveAgentloopProject(workspaceId: string, region: string, creds: SlsCreds): Promise<string | null> {
  const ws = workspaceId.replace(/[^0-9A-Za-z_-]/g, '');
  if (!ws) return null;
  const key = `${region}:${ws}`;
  const hit = agentloopCache.get(key);
  if (hit && Date.now() - hit.at < (hit.project ? PROJECT_TTL_MS : PROJECT_NULL_TTL_MS)) return hit.project;
  const projects = await slsListProjects(region, creds);
  const match = projects.find(p => p.projectName.startsWith('agentloop-') && p.description.includes(ws));
  const project = match?.projectName ?? null;
  agentloopCache.set(key, { project, at: Date.now() });
  return project;
}

/* ---------------- 首查字段自适应锁定（契约 §4.5；检测失败 → 降级未知，不造数） ---------------- */

interface SpanFieldLock {
  /** 工具入参 JSON 的 attributes 候选键（按优先级；命中即锁定） */
  argsKeys: string[];
  /** 工具返回的 attributes 候选键 */
  resultKeys: string[];
  /** duration 列（未锁定时 endTime−startTime 回落） */
  durationKey: string | null;
  /** 锁定说明（入 notes/MR；不含任何原始值） */
  locked: boolean;
}

/** 从原始采样行检测 attributes 内入参/返回键名：语义候选（argument/input/command vs result/output），
 *  仅记录键名，绝不携带值。检测不到 → locked=false，对应通道降级。 */
function detectSpanFields(rawRows: Array<Record<string, string>>): SpanFieldLock {
  const argCandidates = new Set<string>();
  const resultCandidates = new Set<string>();
  let durationKey: string | null = null;
  for (const row of rawRows) {
    for (const col of Object.keys(row)) {
      if (/^duration$/i.test(col)) durationKey = col;
    }
    let attrs: Record<string, unknown> = {};
    try { attrs = JSON.parse(row.attributes || '{}') as Record<string, unknown>; } catch { /* 非 JSON */ }
    for (const key of Object.keys(attrs)) {
      const k = key.toLowerCase();
      if (k.includes('token') || k.includes('usage')) continue;  // 别名纪律：不触碰 token 类键
      if (k.includes('argument') || k === 'input' || k.includes('command') || k.endsWith('.input') || k.includes('tool_input')) {
        argCandidates.add(key);
      } else if (k.includes('result') || k === 'output' || k.endsWith('.output') || k.includes('tool_output')) {
        resultCandidates.add(key);
      }
    }
  }
  const argsKeys = Array.from(argCandidates);
  const resultKeys = Array.from(resultCandidates);
  return { argsKeys, resultKeys, durationKey, locked: argsKeys.length > 0 || resultKeys.length > 0 };
}

/** 从入参 JSON 文本提取 Skill 名（本会话活体形状 {skill,path}；候选键 skill/name，保守不猜测） */
function skillNameFromArgs(argsText: string): string | null {
  try {
    const o = JSON.parse(argsText) as Record<string, unknown>;
    for (const k of ['skill', 'name', 'skillName']) {
      if (typeof o[k] === 'string' && (o[k] as string)) return o[k] as string;
    }
  } catch { /* 非 JSON */ }
  const m = /"(?:skill|name)"\s*:\s*"([^"]+)"/.exec(argsText || '');
  return m ? m[1] : null;
}

/** 从命令文本/返回文本提取 KB 检索命中投影（仅来源标识/分数/耗时；正文特征仅内存中间量，契约 §2.5） */
interface KbHitProjection { assetIds: string[]; fileNames: string[]; chunkTokens: string[]; scores: number[]; timeSpentMs: number | null; emptyCaptured: boolean; fragments: string[] }
function projectKbHits(text: string): KbHitProjection | null {
  if (!text || !text.includes('"chunks"') || !text.includes(KB_TOOL_NAME)) return null;
  const assetIds = Array.from(text.matchAll(/"assetId"\s*:\s*"(asset-[0-9a-zA-Z]+)"/g)).map(m => m[1]);
  const fileNames = Array.from(text.matchAll(/"fileName"\s*:\s*"([^"]+)"/g)).map(m => m[1]);
  const chunkTokens = Array.from(text.matchAll(/"chunkToken"\s*:\s*"(ct-[0-9a-zA-Z]+)"/g)).map(m => m[1]);
  const scores = Array.from(text.matchAll(/"score"\s*:\s*([0-9.]+)/g)).map(m => Number(m[1])).filter(Number.isFinite);
  const ts = /"timeSpent"\s*:\s*(\d+)/.exec(text);
  const emptyCaptured = /"chunks"\s*:\s*\[\s*\]/.test(text);
  // 正文特征片段（≥16 字连续片段，仅用于引用匹配的内部中间量，绝不入 DTO）
  const fragments: string[] = [];
  for (const m of text.matchAll(/"content"\s*:\s*"((?:[^"\\]|\\.){16,})"/g)) {
    try { fragments.push(JSON.parse('"' + m[1] + '"').slice(0, 48)); } catch { /* 转义异常跳过 */ }
    if (fragments.length >= 10) break;
  }
  return { assetIds, fileNames, chunkTokens, scores, timeSpentMs: ts ? Number(ts[1]) : null, emptyCaptured, fragments };
}

/* ---------------- Skill 脚本指纹（契约 §2.3：从仓库 skills 目录 SKILL.md 只读提取，不硬编码） ---------------- */

/** 读取仓库内 skills 目录（.agents/skills 与 skills）SKILL.md 的脚本路径片段。
 *  目录不可得（如镜像未打包）→ 空 Map，调用方仅用 skill 名指纹 + notes 披露（不虚构）。 */
export async function readSkillScriptFingerprints(): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const root = resolve(__dirname, '../../..');
  for (const dir of ['.agents/skills', 'skills']) {
    let names: string[] = [];
    try { names = await readdir(resolve(root, dir)); } catch { continue; }
    for (const name of names) {
      try {
        const md = await readFile(resolve(root, dir, name, 'SKILL.md'), 'utf8');
        const scripts = Array.from(md.matchAll(/scripts\/[A-Za-z0-9._/-]+/g)).map(m => m[0]);
        const uniq = Array.from(new Set(scripts)).slice(0, 10);
        if (uniq.length) out.set(name, uniq);
      } catch { /* 单 skill 读取失败跳过 */ }
    }
  }
  return out;
}

/* ---------------- 内部采集结构 ---------------- */

interface ToolSpanRec {
  agentId: string | null; spanName: string; toolName: string;
  spanId: string | null; traceId: string | null;
  at: string | null; startNs: string | null; endNs: string | null;
  durationMs: number | null; outcome: 'success' | 'failed' | 'unknown';
  /** 命令文本/入参/返回：仅内存解析中间量，投影后绝不入 DTO/notes/日志（契约 §2.5） */
  commandText: string | null; argsText: string | null; resultText: string | null;
  isSkillLoad: boolean; skillName: string | null;
}

interface ToolEventRec {
  id: string | null; agentId: string | null; toolName: string | null;
  at: string | null; commandText: string | null;
}

function stripService(serviceName: string): string | null {
  if (!serviceName) return null;
  return serviceName.startsWith(SERVICE_PREFIX) ? serviceName.slice(SERVICE_PREFIX.length) : serviceName;
}

/** 工具 span 行 → 内存记录（白名单投影前的解析；attributes 原文仅内存流转） */
function mapToolSpan(row: Record<string, string>, lock: SpanFieldLock): ToolSpanRec {
  const attrs = row.attributes || '';
  const startNs = row.startTime || null;
  const endNs = row.endTime || null;
  let durationMs: number | null = null;
  // 时长优先 endTime−startTime（纳秒语义已实证）；duration 列单位未锁定仅作回落（启发式换算，notes 披露）
  if (startNs && endNs) {
    try {
      const d = (BigInt(endNs) - BigInt(startNs)) / 1_000_000n;
      if (d >= 0n) durationMs = Number(d);
    } catch { /* 缺失 → null */ }
  }
  if (durationMs == null && lock.durationKey && row[lock.durationKey]) {
    const n = Number(row[lock.durationKey]);
    if (Number.isFinite(n) && n >= 0) durationMs = n > 1e12 ? Math.round(n / 1e6) : n > 1e9 ? Math.round(n / 1e3) : Math.round(n);
  }
  // attributes 为 JSON 字符串（1546 实证）：入参/返回常为嵌套 JSON 字符串值，
  // 须整体 JSON.parse 后按键取值（正则会截断转义引号）；非 JSON 时回落单键正则
  let attrsObj: Record<string, unknown> = {};
  try { attrsObj = JSON.parse(attrs) as Record<string, unknown>; } catch { /* 非 JSON */ }
  const attrByKey = (k: string): string | null => {
    const v = attrsObj[k];
    if (typeof v === 'string') return v || null;
    if (v != null) return JSON.stringify(v);
    return attrVal(attrs, k);
  };
  let argsText: string | null = null;
  for (const k of lock.argsKeys) { const v = attrByKey(k); if (v != null && v !== '') { argsText = v; break; } }
  let resultText: string | null = null;
  for (const k of lock.resultKeys) { const v = attrByKey(k); if (v != null && v !== '') { resultText = v; break; } }
  const spanName = row.spanName || '';
  const toolName = spanName.startsWith('execute_tool ') ? spanName.slice('execute_tool '.length) : spanName;
  const isSkillLoad = /^execute_tool Skill$/i.test(spanName);
  // shell 类工具命令文本：入参 JSON 的 command 键或裸文本（首查自适应；不预设工具名，契约 §4.5-2）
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
  return {
    agentId: stripService(row.serviceName || ''), spanName, toolName,
    spanId: row.spanId || null, traceId: row.traceId || null,
    at: isoFromNs(startNs), startNs, endNs, durationMs,
    outcome: spanOutcome(row.statusCode),
    commandText, argsText, resultText,
    isSkillLoad, skillName: isSkillLoad && argsText ? skillNameFromArgs(argsText) : null,
  };
}

/** agentloop 原始行字段自适应（契约 §4.5-5/6：列名未锁定 → 语义候选检测；失败降级） */
function detectEventFields(rows: Array<Record<string, string>>): { commandKey: string | null; toolKey: string | null; agentKey: string | null; timeKey: string | null; idKey: string | null } {
  const score = (re: RegExp) => {
    const keys = new Set<string>();
    for (const r of rows) for (const k of Object.keys(r)) if (re.test(k)) keys.add(k);
    return Array.from(keys)[0] ?? null;
  };
  let commandKey = score(/^(command|cmd|command_line|commandline|tool_input|args|arguments)$/i);
  if (!commandKey) {
    // 值特征兜底：含 mcporter/at-cli 命令文本的列（仅检测列名，不携带值）
    outer: for (const r of rows) {
      for (const [k, v] of Object.entries(r)) {
        if (typeof v === 'string' && /\b(mcporter|at-cli)\s/.test(v) && !/token|secret/i.test(k)) { commandKey = k; break outer; }
      }
    }
  }
  // 时间键优先事件时间字段，__time__（冲洗时间）仅作末位回落（与 span startTime 口径对齐）
  const timeKey = score(/^(time|timestamp|event_time|start_time|starttime|created_at)$/i) ?? score(/^__time__$/i);
  return {
    commandKey,
    toolKey: score(/^(tool|tool_name|toolname|event_name|name)$/i),
    agentKey: score(/^(agent_id|agentid|agent|agent_name|service|servicename|user_id)$/i),
    timeKey,
    idKey: score(/^(id|event_id|record_id|trajectory_id)$/i),
  };
}

function mapToolEvent(row: Record<string, string>, f: ReturnType<typeof detectEventFields>, taskId: string): ToolEventRec | null {
  // 任务归属精确过滤：存在任务字段时须等值（subtask_id 非任务键，不参与排除）；
  // 无任务字段时全文命中已含 taskId（保守保留）；"null" 字符串行保留（命令文本可能引用本任务）
  for (const [k, v] of Object.entries(row)) {
    if (/(^|\.|_)task_id$/i.test(k) && !/subtask/i.test(k) && v && v !== taskId && v !== 'null') return null;
  }
  const commandText = f.commandKey ? (row[f.commandKey] || null) : null;
  let agentId: string | null = f.agentKey ? (row[f.agentKey] || null) : null;
  if (agentId) agentId = stripService(agentId);
  let at: string | null = null;
  if (f.timeKey && row[f.timeKey]) {
    const v = row[f.timeKey];
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) {
      // 秒/毫秒/纳秒自适应（>1e17 纳秒、>1e14 毫秒、其余秒）
      at = n > 1e17 ? isoFromNs(v) : new Date(n > 1e14 ? n : n * 1000).toISOString();
    } else {
      const p = Date.parse(v);
      if (!Number.isNaN(p)) at = new Date(p).toISOString();
    }
  }
  return { id: f.idKey ? (row[f.idKey] || null) : null, agentId, toolName: f.toolKey ? (row[f.toolKey] || null) : null, at, commandText };
}

/* ---------------- 证据级裁决小工具 ---------------- */

function level(state: EvidenceLevelState, refs: EvidenceRef[], detail: string | null, notes: string[], truncMsg?: string): EvidenceLevel {
  if (refs.length > REFS_PER_LEVEL) {
    if (truncMsg) note(notes, truncMsg);
    refs = refs.slice(0, REFS_PER_LEVEL);
  }
  return { state, refs, detail: state === 'yes' ? detail : (detail ?? (state === 'no' ? NO_MARK_DETAIL : CHANNEL_UNKNOWN_DETAIL)) };
}

/** 缺席裁决（契约 §2.1）：查询成功零命中且过冲洗窗 → no；冲洗窗内/通道不可用 → unknown */
function absenceLevel(channelOk: boolean, flushGuard: boolean, refs: EvidenceRef[], notes: string[], yesDetail: string | null = null): EvidenceLevel {
  const truncMsg = '证据 refs 超 5 条已截断（完整证据可按 refs 锚点回查 SLS）';
  if (refs.length) return level('yes', refs, yesDetail, notes, truncMsg);
  if (!channelOk) return level('unknown', [], CHANNEL_UNKNOWN_DETAIL, notes);
  if (flushGuard) return level('unknown', [], FLUSH_DETAIL, notes);
  return level('no', [], NO_MARK_DETAIL, notes);
}

function spanRef(s: ToolSpanRec, noteText: string | null = null): EvidenceRef {
  return { kind: 'span', id: s.spanId, traceId: s.traceId, agentId: s.agentId, at: s.at, note: noteText };
}

/* ---------------- 主入口 ---------------- */

/**
 * 构建复盘使用证据 DTO（只读）。路由前置：review 存在/项目门禁/developer/teamTaskId 非空（routes/agent-reviews.ts）。
 * 内部失败绝不 500：降级为 state/detail/degraded/notes（五状态裁决，契约 §4.1）。
 */
export async function buildReviewEvidence(
  projectId: number, requirementId: number, reviewId: number, taskId: string, reportMd: string | null,
): Promise<ReviewEvidenceDto> {
  const start = Date.now();
  const deadline = start + TOTAL_BUDGET_MS;
  const notes: string[] = [];
  let degraded = false;
  const markDegraded = () => { degraded = true; };

  // ULID 守卫先于一切查询插值（非 ULID 不可能是团队任务，拒绝）
  if (!ULID_PATTERN.test(taskId)) throw new AdapterError('任务 ID 非法，无法查询使用证据');

  const generatedAt = new Date(start).toISOString();
  const binding = await resolveTaskBinding(projectId, requirementId, { taskId });

  // 执行窗口 [sent_at−1h, finished_at+1h]（1558 同口径；在途 to=now；sent_at 缺失防御回落）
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
  const window = { from: new Date(from * 1000).toISOString(), to: new Date(to * 1000).toISOString() };
  // 冲洗延迟窗守卫（契约 §2.1）：在途或终态距今 <60min → 一切缺席判定降级 unknown
  const flushGuard = running || (!Number.isNaN(finishedMs) && Date.now() - finishedMs < FLUSH_DELAY_MS);
  if (flushGuard) note(notes, '任务在途或终态距今不足 60 分钟：处于 SLS 冲洗延迟窗，缺席判定一律「未知」');

  const bindingDto = binding ? {
    acInstance: binding.acInstance, region: binding.region, workspaceId: binding.workspaceId,
    teamId: binding.teamId, teamName: binding.teamName, roomId: binding.roomId, source: binding.source,
  } : null;

  const emptyDto = (state: EvidenceSectionState): ReviewEvidenceDto => ({
    reviewId, taskId, requirementId, binding: bindingDto, window,
    state, detail: STATE_DETAILS[state],
    skills: [], kbs: [], mcporterCalls: [], roles: [],
    roleTotals: { leader: null, worker: null },
    generatedAt, degraded: true, notes,
  });

  if (!binding) {
    note(notes, '无团队绑定：无法定位原工作空间，证据各段未配置');
    return emptyDto('unconfigured');
  }

  /* ---- 名册（契约 §4.4：团队行只读 SELECT + matrix_domain；不解密 Matrix token，不复用 buildTeamSendContext） ---- */
  let teamRow: { members: { agents: Array<{ agentId: string; name: string; teamRole: string; role?: string }> } | null; matrix_domain: string | null } | undefined;
  if (binding.source === 'legacy-team-id' || binding.source === 'legacy-first-team') {
    teamRow = binding.source === 'legacy-team-id'
      ? await queryOne('SELECT members, matrix_domain FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1', [projectId, binding.teamId])
      : await queryOne('SELECT members, matrix_domain FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  } else {
    teamRow = await queryOne(
      'SELECT members, matrix_domain FROM project_agent_team WHERE project_id = $1 AND instance = $2 AND team_id = $3 ORDER BY id LIMIT 1',
      [projectId, binding.acInstance, binding.teamId]);
  }
  const rosterAgents = teamRow?.members?.agents ?? [];
  const matrixDomain = String(teamRow?.matrix_domain ?? '');
  if (!teamRow) { markDegraded(); note(notes, '绑定团队行不在本项目：名册不可得，成员聚合仅按 span 归属（可能不完整）'); }
  if (teamRow && !matrixDomain) note(notes, '团队行缺少 Matrix 域：userId 键可能不完整，请重新导入团队');

  /* ---- SLS 主通道目标解析 ---- */
  const targetResult = await resolveSlsTarget(binding);
  if (!targetResult.ok) {
    markDegraded();
    note(notes, `SLS 主通道不可用（${targetResult.state}）：Skill/调用证据降级「未知」`);
    const dto = emptyDto(targetResult.state);
    // KB 配置侧证据独立于 SLS：仍尝试 kb_sync 配置（L1 不依赖 SLS）
    dto.kbs = [await buildKbItem(projectId, [], [], null, false, flushGuard, notes, markDegraded)];
    return dto;
  }
  const target = targetResult.target;

  /* ---- E1 词汇盘点 + E2 工具 span + 首查原始采样（契约 §4.2/§4.5） ---- */
  let spanRows: Array<Record<string, string>> = [];
  let rawRows: Array<Record<string, string>> = [];
  let vocabRows: Array<Record<string, string>> = [];
  let spanChannelState: EvidenceSectionState = 'ok';
  try {
    vocabRows = await runSegmented(buildVocabQuery(taskId), target, binding.region, from, to, deadline);
    spanRows = await runSegmented(buildToolSpanQuery(taskId), target, binding.region, from, to, deadline);
    rawRows = await runSegmented(buildRawSampleQuery(taskId), target, binding.region, from, to, deadline);
    if (!spanRows.length) {
      // 零行裁决（1558 zeroRowSection 同口径）：仅 ttl 已知且窗口整体超保留期才 expired
      spanChannelState = target.ttl != null && to * 1000 < Date.now() - target.ttl * 86400_000 ? 'expired' : 'empty';
    }
  } catch (e) {
    spanChannelState = isSlsAuthError(e) ? 'forbidden' : 'unreachable';
    markDegraded();
    note(notes, `工具 span 查询失败（${spanChannelState}）：调用级证据降级「未知」，不阻断其他段`);
  }
  const spanChannelOk = spanChannelState === 'ok';
  if (vocabRows.length) {
    const toolKinds = vocabRows.filter(r => (r.spanName || '').startsWith('execute_tool')).length;
    note(notes, `首查词汇盘点：span 类型 ${vocabRows.length} 种，其中 execute_tool 类 ${toolKinds} 种（按全量解析，不预设工具名）`);
  }
  const lock = detectSpanFields(rawRows.length ? rawRows : spanRows);
  if (spanRows.length && !lock.locked) {
    markDegraded();
    note(notes, '首查未锁定工具入参/返回字面键名：Skill 加载与 KB 命中通道降级「未知」（不造数）');
  } else if (lock.locked) {
    note(notes, `首查锁定：入参键 ${lock.argsKeys.slice(0, 3).join('/') || '无'}；返回键 ${lock.resultKeys.slice(0, 3).join('/') || '无'}；duration 列 ${lock.durationKey ?? '无（endTime−startTime 回落）'}`);
  }
  if (spanRows.length >= SPAN_LIMIT) note(notes, `工具 span 明细达 ${SPAN_LIMIT} 条上限：可能截断，聚合按返回子集（如实披露）`);
  const spans = spanRows.map(r => mapToolSpan(r, lock));
  // 查询成功裁决：ok（有行）与 empty（成功零行）均属「通道查询成功」——缺席判定（no）的前提；
  // expired（超保留期清理）不构成实证缺席 → 级别 unknown；失败态同理
  const spanQueryOk = spanChannelState === 'ok' || spanChannelState === 'empty';
  // 字段解释可用性：零行无需解释；有行但入参键未锁定 → 加载/调用解释通道降级
  const interpretOk = spanQueryOk && (spans.length === 0 || lock.argsKeys.length > 0);

  /* ---- agentloop 增强通道（存在才用；缺失自动降级 xtrace-only + notes，契约 §0.4） ---- */
  let toolEvents: ToolEventRec[] = [];
  let trajectoryTexts: Array<{ id: string | null; agentId: string | null; at: string | null; text: string }> = [];
  let eventChannelOk = false;
  try {
    const agentloopProject = await resolveAgentloopProject(binding.workspaceId, binding.region, target.creds);
    if (!agentloopProject) {
      note(notes, 'agentloop project 解析为空：xtrace-only 降级（tool_event/trajectory 增强不可用）');
    } else if (Date.now() > deadline - 2000) {
      markDegraded();
      note(notes, '总预算不足：agentloop 增强通道跳过（xtrace-only）');
    } else {
      const alTarget: SlsTarget = { creds: target.creds, project: agentloopProject, ttl: null };
      const evRows = await runSegmented(buildAgentloopQuery(taskId, TOOL_EVENT_LIMIT), alTarget, binding.region, from, to, deadline);
      const f = detectEventFields(evRows);
      if (!f.commandKey && !f.toolKey) {
        note(notes, 'tool_event 命令行/工具名列未锁定：该通道降级（xtrace 主通道不受影响）');
      } else {
        eventChannelOk = true;
        toolEvents = evRows.map(r => mapToolEvent(r, f, taskId)).filter((x): x is ToolEventRec => !!x);
      }
      // trajectory：KB 命中/加载标记增强（input/output 原文仅内存解析，投影后丢弃）
      const tjRows = await runSegmented(buildAgentloopQuery(taskId, TRAJECTORY_LIMIT), { ...alTarget, project: agentloopProject }, binding.region, from, to, deadline);
      const tjf = detectEventFields(tjRows);
      for (const r of tjRows) {
        const text = [r.input, r.output].filter(v => typeof v === 'string' && v).join('\n');
        if (!text) continue;
        let at: string | null = null;
        const tk = tjf.timeKey ?? 'time';
        if (r[tk]) {
          const n = Number(r[tk]);
          if (Number.isFinite(n) && n > 0) at = n > 1e17 ? isoFromNs(r[tk]) : new Date(n > 1e14 ? n : n * 1000).toISOString();
        }
        const tjId = r.trajectory_id || (tjf.idKey ? r[tjf.idKey] : null) || null;
        trajectoryTexts.push({ id: tjId, agentId: stripService(r.serviceName || r.agent || ''), at, text });
      }
      if (tjRows.some(r => r.degraded === '1')) note(notes, 'trajectory degraded=1（agent_version_missing）：证据 refs 不承诺 spec 版本归属');
    }
  } catch (e) {
    markDegraded();
    note(notes, `agentloop 增强通道失败（${isSlsAuthError(e) ? 'forbidden' : 'unreachable'}）：xtrace-only 降级`);
  }

  /* ---- L1 配置投影（1544 复用；并发 ≤3、单 agent 15s、子预算 12s） ---- */
  const configByAgent = new Map<string, AgentConfigDetail & { fetchedAt: string }>();
  const configFailed = new Set<string>();
  const configDeadline = Math.min(deadline, Date.now() + CONFIG_BUDGET_MS);
  const queue = rosterAgents.slice();
  async function configWorker(): Promise<void> {
    while (queue.length) {
      const a = queue.shift()!;
      if (Date.now() > configDeadline) { configFailed.add(a.agentId); continue; }
      try {
        const detail = await withTimeout(getProjectAgentConfig(projectId, binding!.teamId, a.agentId), CONFIG_AGENT_TIMEOUT_MS);
        configByAgent.set(a.agentId, detail);
      } catch {
        configFailed.add(a.agentId);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONFIG_CONCURRENCY, Math.max(1, queue.length)) }, () => configWorker()));
  if (configFailed.size) {
    markDegraded();
    note(notes, `L1 配置拉取失败/超时 ${configFailed.size} 个成员：对应挂载级「未知」（不影响其他成员）`);
  }
  const mountedMcpNames = new Set<string>();
  for (const d of configByAgent.values()) for (const t of d.mcp.tools) mountedMcpNames.add(t.name);

  /* ---- mcporter 归因（契约 §3：xtrace shell 命令文本优先，tool_event 补充去重） ---- */
  const mcporterCalls: McporterCallItem[] = [];
  const mcporterKeys = new Set<string>();
  let listMarkerSeen = false;
  const addMcporter = (p: McporterParsed, agentId: string | null, at: string | null, durationMs: number | null, outcome: 'success' | 'failed' | 'unknown', ref: EvidenceRef, dedupKey: string) => {
    if (p.kind === 'list') { listMarkerSeen = true; return; }
    if (!p.server || !p.tool) { note(notes, 'mcporter 命令解析：server/tool 名缺失或非法，跳过该次归因（不虚构）'); return; }
    if (mcporterKeys.has(dedupKey)) return;
    mcporterKeys.add(dedupKey);
    mcporterCalls.push({
      server: p.server, tool: p.tool,
      matchedServer: matchMountedServer(p.server, Array.from(mountedMcpNames)),
      agentId, at, durationMs, outcome, ref,
    });
  };
  let shellChannelOk = false;
  for (const s of spans) {
    if (!s.commandText) continue;
    shellChannelOk = true;
    const parsed = parseMcporterCommand(s.commandText);
    parsed.forEach((p, idx) => addMcporter(p, s.agentId, s.at, s.durationMs, s.outcome, spanRef(s), `${s.spanId ?? s.at ?? ''}#${idx}`));
  }
  // tool_event 补充：仅当 xtrace 无同 (agentId, 秒级时间, server, tool) 记录时计入（记录 id 去重优先）
  let eventSupplement = 0;
  for (const ev of toolEvents) {
    if (!ev.commandText) continue;
    const parsed = parseMcporterCommand(ev.commandText);
    parsed.forEach((p, idx) => {
      if (p.kind === 'list') { listMarkerSeen = true; return; }
      if (!p.server || !p.tool) return;
      const sec = ev.at ? ev.at.slice(0, 19) : '';
      const dup = mcporterCalls.some(c => c.agentId === ev.agentId && c.server === p.server && c.tool === p.tool && (c.at ?? '').slice(0, 19) === sec);
      if (dup) return;
      const key = ev.id ? `ev:${ev.id}#${idx}` : `ev:${ev.agentId ?? ''}:${sec}:${p.server}.${p.tool}#${idx}`;
      // tool_event 无 statusCode → outcome=unknown（不猜测，契约 §3.4）
      addMcporter(p, ev.agentId, ev.at, null, 'unknown',
        { kind: 'tool-event', id: ev.id, traceId: null, agentId: ev.agentId, at: ev.at, note: 'agentloop tool_event 补充归因' }, key);
      eventSupplement++;
    });
  }
  if (!shellChannelOk && !eventChannelOk && spanQueryOk && spans.length > 0) {
    note(notes, 'mcporter 归因通道不可用（命令文本字段未锁定）：间接调用证据「未知」，不虚构');
  }
  if (eventSupplement) note(notes, `tool_event 补充归因 ${eventSupplement} 次（与 xtrace 按记录/时间+server/tool 去重）`);
  mcporterCalls.sort((a, b) => (a.at ?? '') < (b.at ?? '') ? -1 : (a.at ?? '') > (b.at ?? '') ? 1 : 0);
  if (mcporterCalls.length > MCPORTER_LIMIT) {
    note(notes, `mcporter 归因清单超 ${MCPORTER_LIMIT} 条，已截断（at 升序保留前段）`);
    mcporterCalls.length = MCPORTER_LIMIT;
  }
  const mcporterChannelOk = shellChannelOk || eventChannelOk;

  /* ---- KB 检索调用/命中/引用 ---- */
  const kbSearchSpans = spans.filter(s => s.toolName === KB_TOOL_NAME);
  const kbSearchMcporter = mcporterCalls.filter(c => c.tool === KB_TOOL_NAME);
  // mcporter 命令类 tool_event 已计入 mcporterCalls，此处仅计直接工具事件（防重复计数）
  const kbSearchEvents = toolEvents.filter(ev =>
    !(ev.commandText ?? '').includes('mcporter') && (ev.toolName === KB_TOOL_NAME || (ev.commandText ?? '').includes(KB_TOOL_NAME)));
  const searchRefs: EvidenceRef[] = [
    ...kbSearchSpans.map(s => spanRef(s)),
    ...kbSearchMcporter.map(c => c.ref),
    ...kbSearchEvents.map(ev => ({ kind: 'tool-event' as const, id: ev.id, traceId: null, agentId: ev.agentId, at: ev.at, note: null })),
  ];
  const searches = mcporterChannelOk || spanQueryOk ? kbSearchSpans.length + kbSearchMcporter.length + kbSearchEvents.length : null;
  // 命中投影：shell span result（若捕获）+ trajectory input/output（仅内存解析）
  const hitProjections: Array<{ proj: KbHitProjection; ref: EvidenceRef }> = [];
  for (const s of spans) {
    if (!s.resultText) continue;
    const proj = projectKbHits(s.resultText);
    if (proj) hitProjections.push({ proj, ref: spanRef(s, 'shell 返回文本捕获的检索结果') });
  }
  for (const tj of trajectoryTexts) {
    const proj = projectKbHits(tj.text);
    if (proj) hitProjections.push({ proj, ref: { kind: 'trajectory', id: tj.id, traceId: null, agentId: tj.agentId, at: tj.at, note: 'trajectory input/output 内嵌检索结果' } });
  }
  const nonEmptyHits = hitProjections.filter(h => h.proj.assetIds.length > 0);
  const emptyCaptured = hitProjections.some(h => h.proj.emptyCaptured);
  const hitRefs = nonEmptyHits.slice(0, REFS_PER_LEVEL).map(h => ({
    ...h.ref,
    note: `命中 ${h.proj.assetIds.length} chunk（最高分 ${h.proj.scores.length ? Math.max(...h.proj.scores).toFixed(3) : '未知'}${h.proj.timeSpentMs != null ? `，检索耗时 ${h.proj.timeSpentMs}ms` : ''}）`,
  }));
  const hits = nonEmptyHits.length ? nonEmptyHits.reduce((n, h) => n + h.proj.assetIds.length, 0) : (emptyCaptured ? 0 : null);

  /* ---- 引用判定文本（契约 §2.4：BFF 已落库通道，零写；子任务 Result 文本未落库 → notes 披露） ---- */
  const resultTexts: Array<{ id: string; text: string }> = [];
  if (reportMd) resultTexts.push({ id: `review:${reviewId}`, text: reportMd });
  try {
    const rounds = await queryOne<{ n: number }>(
      'SELECT count(*)::int AS n FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2 AND result_summary IS NOT NULL',
      [requirementId, taskId]);
    if (rounds?.n) {
      // 逐轮读取（轮次数量有限；只读 SELECT）
      for (let i = 0; i < Math.min(rounds.n, 20); i++) {
        const r = await queryOne<{ id: string; result_summary: string }>(
          'SELECT id, result_summary FROM requirement_execution_round WHERE requirement_id = $1 AND task_id = $2 AND result_summary IS NOT NULL ORDER BY id LIMIT 1 OFFSET $3',
          [requirementId, taskId, i]);
        if (r?.result_summary) resultTexts.push({ id: `round:${r.id}`, text: r.result_summary });
      }
    }
  } catch { /* 轮次文本不可得 → 引用判定降级 */ }
  const citationTextAvailable = resultTexts.length > 0;
  if (!citationTextAvailable) note(notes, 'Result/报告文本不可得：引用级判定「未知」（子任务 Result 文本未走落库通道）');
  else note(notes, '引用判定基于顶层轮次 Result 摘要与复盘报告正文（子任务级 Result 文本未落库，覆盖缺口如实披露）');
  const citedMatch = (needles: string[]): EvidenceRef | null => {
    for (const n of needles) {
      if (!n || n.length < 3) continue;
      for (const t of resultTexts) {
        if (t.text.includes(n)) return { kind: 'result-text', id: t.id, traceId: null, agentId: null, at: generatedAt, note: '来源标识/特征片段命中文本' };
      }
    }
    return null;
  };

  /* ---- Skill 四级证据 ---- */
  const scriptFingerprints = await readSkillScriptFingerprints().catch(() => new Map<string, string[]>());
  if (!scriptFingerprints.size) note(notes, 'SKILL.md 脚本指纹目录不可得：L3 归因仅用 skill 名指纹（保守，不虚构）');
  const skillNames = new Set<string>();
  for (const d of configByAgent.values()) for (const s of d.skills.items) skillNames.add(s.name);
  for (const s of spans) if (s.isSkillLoad && s.skillName) skillNames.add(s.skillName);
  const skills: SkillEvidenceItem[] = [];
  for (const name of Array.from(skillNames).sort()) {
    const fingerprints = [name, ...(scriptFingerprints.get(name) ?? [])];
    // L2 加载：Skill span（args skill 名匹配）或 tool_event/trajectory 加载标记
    const loadSpans = spans.filter(s => s.isSkillLoad && s.skillName === name);
    const loadEvents = toolEvents.filter(ev => (ev.toolName === 'Skill' || (ev.commandText ?? '').includes('Skill')) && (ev.commandText ?? '').includes(name));
    const loadRefs: EvidenceRef[] = [
      ...loadSpans.map(s => spanRef(s, s.skillName ? 'Skill 工具加载（入参 skill 名匹配）' : 'convention 推断')),
      ...loadEvents.map(ev => ({ kind: 'tool-event' as const, id: ev.id, traceId: null, agentId: ev.agentId, at: ev.at, note: 'tool_event 加载标记' })),
    ];
    const loadChannelOk = interpretOk || eventChannelOk;
    // L3 真实调用：指纹归因（命令文本/spanName 含 skill 名或脚本片段）；Skill span 仅计 L2 不计 L3
    const invokeSpans = spans.filter(s => !s.isSkillLoad && fingerprints.some(f => (s.commandText ?? '').includes(f) || s.spanName.includes(f)));
    const invokeEvents = toolEvents.filter(ev => ev.toolName !== 'Skill' && fingerprints.some(f => (ev.commandText ?? '').includes(f)));
    const invokeRefs: EvidenceRef[] = [
      ...invokeSpans.map(s => spanRef(s, '指纹归因（skill 名/脚本路径）')),
      ...invokeEvents.map(ev => ({ kind: 'tool-event' as const, id: ev.id, traceId: null, agentId: ev.agentId, at: ev.at, note: '指纹归因' })),
    ];
    const invokeChannelOk = interpretOk || eventChannelOk;
    // L4 引用：skill 名/产出文件名匹配；无匹配 → unknown（skill 产出引用天然模糊，宁可未知不虚构，契约 §2.4）
    const citedRef = citationTextAvailable ? citedMatch([name]) : null;
    const cited: EvidenceLevel = citedRef
      ? level('yes', [citedRef], null, notes)
      : level('unknown', [], citationTextAvailable ? '文本匹配成功执行但无 skill 名命中：产出引用天然模糊，判「未知」不虚构' : CHANNEL_UNKNOWN_DETAIL, notes);
    // L1 按成员展开
    const members = rosterAgents.map(a => {
      const d = configByAgent.get(a.agentId);
      if (!d) {
        return { agentId: a.agentId, role: a.name, state: 'unknown' as EvidenceLevelState, versionSelector: null, sourceType: null, ref: null };
      }
      if (d.skills.state === 'not_returned' || d.skills.state === 'not_applicable') {
        return { agentId: a.agentId, role: a.name, state: 'unknown' as EvidenceLevelState, versionSelector: null, sourceType: null, ref: { kind: 'agentcore-spec' as const, id: a.agentId, traceId: null, agentId: a.agentId, at: d.fetchedAt, note: '平台未返回 configuredSkills' } };
      }
      const item = d.skills.items.find(s => s.name === name);
      return {
        agentId: a.agentId, role: a.name,
        state: (item ? 'yes' : 'no') as EvidenceLevelState,
        versionSelector: item?.versionSelector ?? null, sourceType: item?.sourceType ?? null,
        ref: { kind: 'agentcore-spec' as const, id: a.agentId, traceId: null, agentId: a.agentId, at: d.fetchedAt, note: null },
      };
    });
    const mountedState: EvidenceLevelState = members.some(m => m.state === 'yes') ? 'yes'
      : members.length && members.every(m => m.state === 'no') ? 'no' : 'unknown';
    skills.push({
      kind: 'skill', name,
      mounted: { state: mountedState, members },
      loaded: absenceLevel(loadChannelOk, flushGuard, loadRefs, notes),
      invoked: absenceLevel(invokeChannelOk, flushGuard, invokeRefs, notes),
      cited,
      calls: invokeChannelOk ? invokeSpans.length + invokeEvents.length : null,
    });
  }

  /* ---- KB 四级证据 ---- */
  const kbs = [await buildKbItem(
    projectId, searchRefs, hitRefs, hits,
    listMarkerSeen, flushGuard, notes, markDegraded,
    { searches, searchesChannelOk: mcporterChannelOk || spanQueryOk, emptyCaptured, nonEmptyHitCount: nonEmptyHits.length, citationTextAvailable, citedMatch, hitProjections },
  )];

  /* ---- 按角色聚合（契约 §6.1：与 TimelineWorker 同键同纪律，指标分列不混算） ---- */
  const roles = buildRoleRows(rosterAgents, matrixDomain, spans, toolEvents, mcporterCalls, spanChannelState, spanQueryOk, eventChannelOk, flushGuard, notes);
  const roleTotals = buildRoleTotals(roles, notes);

  // 快照外 serviceName 剔除披露（探针/复盘会话污染防护，1546 §1.8 同纪律）
  const rosterIds = new Set(rosterAgents.map(a => a.agentId));
  const outsiders = new Set(spans.map(s => s.agentId).filter(id => id && !rosterIds.has(id)));
  if (outsiders.size) note(notes, `快照外 serviceName ${outsiders.size} 个（如复盘/探针会话）已剔除成员聚合，不计调用`);

  const state: EvidenceSectionState = spanChannelState;
  return {
    reviewId, taskId, requirementId, binding: bindingDto, window,
    state, detail: STATE_DETAILS[state],
    skills, kbs, mcporterCalls, roles, roleTotals,
    generatedAt, degraded, notes,
  };
}

/* ---------------- KB 证据项构建（L1 以 kb_sync 配置 + runtime 标记为源，契约 §0.3 偏差定案） ---------------- */

async function buildKbItem(
  projectId: number,
  searchRefs: EvidenceRef[],
  hitRefs: EvidenceRef[],
  hits: number | null,
  listMarkerSeen: boolean,
  flushGuard: boolean,
  notes: string[],
  markDegraded: () => void,
  extra?: {
    searches: number | null; searchesChannelOk: boolean; emptyCaptured: boolean; nonEmptyHitCount: number;
    citationTextAvailable: boolean; citedMatch: (needles: string[]) => EvidenceRef | null;
    hitProjections: Array<{ proj: KbHitProjection; ref: EvidenceRef }>;
  },
): Promise<KbEvidenceItem> {
  let settings: { enabled: boolean; channel: string; kbId: string | null } | null = null;
  try { settings = await getKbSyncSettings(projectId); } catch { markDegraded(); note(notes, 'kb_sync 配置读取失败：KB 挂载级「未知」'); }
  const kbId = settings?.kbId ?? null;
  // L1 挂载：kb_sync 配置为主源；runtime 注入 MCP 不在 spec.tools（arch 实证偏差），mcporter list 标记为辅
  let mounted: EvidenceLevel;
  const configRef: EvidenceRef = { kind: 'kb-config', id: kbId ?? `kb_sync:p${projectId}`, traceId: null, agentId: null, at: new Date().toISOString(), note: 'kb_sync 项目配置（只读）' };
  if (!settings) {
    mounted = level('unknown', [], 'kb_sync 配置不可得：挂载级「未知」', notes);
  } else if (settings.enabled && settings.channel === 'agentcore' && kbId) {
    mounted = level('yes', [configRef], null, notes);
  } else if (!settings.enabled) {
    mounted = level('no', [configRef], '知识库同步未启用（kb_sync disabled）：无正式知识库绑定', notes);
  } else if (listMarkerSeen) {
    mounted = level('yes', [{ kind: 'shell-output', id: null, traceId: null, agentId: null, at: new Date().toISOString(), note: 'mcporter list 输出含 runtime 注入 KB 通道标记' }], null, notes);
  } else {
    mounted = level('unknown', [configRef], '正式知识库绑定缺失且 runtime KB 挂载标记不可见：挂载级「未知」（不虚构）', notes);
  }
  const searches = extra?.searches ?? null;
  const searchesChannelOk = extra?.searchesChannelOk ?? false;
  // L2 加载：list 健康标记或存在检索调用反推（basis='inferred'，契约 §2.1）
  const loadedRefs: EvidenceRef[] = listMarkerSeen
    ? [{ kind: 'shell-output', id: null, traceId: null, agentId: null, at: new Date().toISOString(), note: 'mcporter list 发现标记' }]
    : (searchRefs.length ? [{ ...searchRefs[0], note: 'inferred：存在检索调用反推通道可用' }] : []);
  const loaded = absenceLevel(searchesChannelOk || listMarkerSeen, flushGuard, loadedRefs, notes);
  const invoked = absenceLevel(searchesChannelOk, flushGuard, searchRefs, notes);
  // L4a 命中：result 已捕获且 chunks>0 → yes；已捕获且 chunks=0 → no（调用未命中）；未捕获 → unknown
  let hit: EvidenceLevel;
  if (extra && extra.nonEmptyHitCount > 0) {
    hit = level('yes', hitRefs, null, notes);
  } else if (extra?.emptyCaptured) {
    hit = level('no', [], '检索返回已捕获且 chunks 为空：调用未命中（实证缺席）', notes);
  } else {
    hit = level('unknown', [], '检索返回未捕获（result/trajectory 不可得）：命中级「未知」，绝不虚构命中', notes);
  }
  // L4b 引用：命中来源标识/正文特征片段匹配 Result/报告文本（确定性匹配，契约 §2.4）
  let cited: EvidenceLevel;
  if (!extra?.citationTextAvailable) {
    cited = level('unknown', [], CHANNEL_UNKNOWN_DETAIL, notes);
  } else {
    const needles: string[] = [];
    for (const h of extra.hitProjections) {
      needles.push(...h.proj.assetIds, ...h.proj.fileNames, ...h.proj.chunkTokens, ...h.proj.fragments);
    }
    const ref = needles.length ? extra.citedMatch(needles) : null;
    cited = ref
      ? level('yes', [ref], null, notes)
      : (needles.length
        ? level('no', [], '来源标识/特征片段匹配成功执行且零命中：未被引用（实证缺席）', notes)
        : level('unknown', [], '无已捕获命中来源可供匹配：引用级「未知」', notes));
  }
  return { kind: 'kb', kbId, name: null, mounted, loaded, invoked, hit, cited, searches, hits };
}

/* ---------------- 按角色聚合（契约 §6.1） ---------------- */

function buildRoleRows(
  rosterAgents: Array<{ agentId: string; name: string; teamRole: string; role?: string }>,
  matrixDomain: string,
  spans: ToolSpanRec[],
  toolEvents: ToolEventRec[],
  mcporterCalls: McporterCallItem[],
  spanChannelState: EvidenceSectionState,
  spanQueryOk: boolean,
  eventChannelOk: boolean,
  flushGuard: boolean,
  notes: string[],
): RoleEvidenceRow[] {
  const rosterIds = new Set(rosterAgents.map(a => a.agentId));
  const byAgent = new Map<string, ToolSpanRec[]>();
  for (const s of spans) {
    if (!s.agentId || !rosterIds.has(s.agentId)) continue;
    const arr = byAgent.get(s.agentId) ?? [];
    arr.push(s);
    byAgent.set(s.agentId, arr);
  }
  // tool_event 补充调用（与 span 按 agentId+toolName+秒级时间去重；无时长/成败 → 不混算）
  const supplementByAgent = new Map<string, number>();
  if (eventChannelOk) {
    for (const ev of toolEvents) {
      if (!ev.agentId || !rosterIds.has(ev.agentId) || !ev.toolName) continue;
      const sec = (ev.at ?? '').slice(0, 19);
      const dup = (byAgent.get(ev.agentId) ?? []).some(s => s.toolName === ev.toolName && (s.at ?? '').slice(0, 19) === sec);
      if (!dup) supplementByAgent.set(ev.agentId, (supplementByAgent.get(ev.agentId) ?? 0) + 1);
    }
  }
  const rows: RoleEvidenceRow[] = [];
  let partialDuration = false;
  for (const a of rosterAgents) {
    const ss = byAgent.get(a.agentId) ?? [];
    const supplement = supplementByAgent.get(a.agentId) ?? 0;
    const knownDurations = ss.map(s => s.durationMs).filter((d): d is number => d != null);
    const totalDurationMs = knownDurations.length ? knownDurations.reduce((x, y) => x + y, 0) : null;
    if (ss.length && knownDurations.length < ss.length) partialDuration = true;
    const failedCalls = spanQueryOk ? ss.filter(s => s.outcome === 'failed').length : null;
    const calls = spanQueryOk ? ss.length + supplement : (eventChannelOk && supplement ? supplement : null);
    const mc = mcporterCalls.filter(c => c.agentId === a.agentId).length;
    const teamRole = a.teamRole === 'LEADER' ? 'leader' : a.teamRole === 'WORKER' ? 'worker' : null;
    rows.push({
      role: a.name || '其它',
      userId: a.name ? '@' + String(a.agentId).replace(/^@/, '') + ':' + matrixDomain : '',
      teamRole,
      calls,
      totalDurationMs: spanQueryOk ? totalDurationMs : null,
      failedCalls,
      mcporterCalls: spanQueryOk || eventChannelOk ? mc : null,
      state: spanQueryOk ? (calls ? 'ok' : 'empty') : spanChannelState,
    });
  }
  if (partialDuration) note(notes, '部分 span 时长缺失：累计耗时仅对已知时长求和（缺失不记 0）');
  if (!spanQueryOk && eventChannelOk) note(notes, 'span 通道不可用：成员调用数仅 tool_event 补充口径（不完整，如实披露）');
  if (flushGuard) note(notes, '冲洗延迟窗内：调用计数可能不完整（晚到 span 未计入，不冒充实证缺席）');
  // 排序同 TimelineWorker 纪律：calls 降序（null 视为 -1）→ role 字典序；「其它」恒最后
  rows.sort((a, b) => {
    if (a.role === '其它' && b.role !== '其它') return 1;
    if (b.role === '其它' && a.role !== '其它') return -1;
    return (b.calls ?? -1) - (a.calls ?? -1) || (a.role < b.role ? -1 : a.role > b.role ? 1 : 0);
  });
  return rows;
}

function buildRoleTotals(rows: RoleEvidenceRow[], notes: string[]): { leader: RoleTotals | null; worker: RoleTotals | null } {
  const sum = (group: RoleEvidenceRow[], pick: (r: RoleEvidenceRow) => number | null): number | null => {
    const known = group.map(pick).filter((v): v is number => v != null);
    if (!known.length) return null;
    if (known.length < group.length) note(notes, '小计含未知成员：仅对已知值求和（未知不记 0）');
    return known.reduce((a, b) => a + b, 0);
  };
  const mk = (tr: 'leader' | 'worker'): RoleTotals | null => {
    const group = rows.filter(r => r.teamRole === tr);
    if (!group.length) return null;
    return {
      calls: sum(group, r => r.calls),
      totalDurationMs: sum(group, r => r.totalDurationMs),
      failedCalls: sum(group, r => r.failedCalls),
      mcporterCalls: sum(group, r => r.mcporterCalls),
    };
  };
  return { leader: mk('leader'), worker: mk('worker') };
}

/* ---------------- 超时守卫（只读等待，不产生副作用） ---------------- */

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new AdapterError('配置拉取超时')), ms);
    p.then(v => { clearTimeout(timer); resolvePromise(v); }, e => { clearTimeout(timer); reject(e); });
  });
}