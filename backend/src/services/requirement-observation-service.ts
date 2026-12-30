import { queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { slsGetLogsV2, slsGetLogStore, resolveXtraceProject, isSlsAuthError, type SlsCreds } from '../adapters/sls';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import { requireAgentcoreCreds, resolveTaskBinding, type TaskBinding } from './agent-team-service';
import { stageForRole, type ExecUsageItem } from './requirement-service';
import { STATUS_TO_STAGE } from './stage-pipeline';
import type { AgentcoreTeamAgent } from '../adapters/agentcore';

/**
 * REQ-2026-1558：需求执行观测查询（设计 docs/design/2026-12-17-req-2026-1558-workspace-binding.md §4）。
 * 只读端点 GET /api/requirements/:idOrCode/exec-observation 的服务层：usage/logs/trace 三段独立裁决，
 * 五状态（expired/empty/unconfigured/forbidden/unreachable）+ ok；仅确认过期才提示过期（ttl 已知 +
 * 窗口整体超出保留期 + 零行）；usage 未知 data:null（前端显「—」不记 0）；单项不可用不影响其他段，
 * 不自动改查当前环境（绑定权威）。
 * 归属口径（D11）：agentcore.task_id（ULID 全局唯一）等值 + 执行窗口 ±1h；无 task_id 属性 span 不计入。
 * AgentLoop 观测统一走 SLS xtrace 通道（1546 探针实证 agentloop-* logstore 缺失）。
 * 纪律：零 DB 写、零队列推进、零观测缓存写；usage data 唯一来源 = 持久化执行行（1546 采集器独占写入面），
 * usage NULL 仅做轻量分类（凭证/project/ttl），不发起 SLS 聚合查询、不写 usage。凭证仅内存流转，绝不日志/DTO。
 *
 * REQ-2026-1678（设计 docs/design/2026-12-21-req-2026-1678-observation-error-summary.md §1/§2）：
 * logs 行 additive 五个可选错误字段（isError/errorKind/errorMessage/errorStage/rawAttributes），旧六字段逐字不变；
 * 单条 logs 查询内服务端逐键 regexp_extract（extractKey 先例，与 1600 同方向：不再整包 SELECT attributes），
 * 不新增查询语句/权限点；raw 列仅错误行携带 substr(attributes,1,20000)。错误键取样在本实现会话不可行
 * （无授权运行中 BFF、SLS 凭证未绑定本角色），按 §1.3 安全默认仅提取 B 类前两位 error.type/exception.message，
 * 未取样确认的顶层 statusCode/statusMessage 列一律不入 SELECT（缺列致整查询失败=回归）——「未实测」如实披露；
 * 错误字段缺失=缺键/null（前端按非错误处理并走回落链，绝不造错）；errorStage 仅错误行存在时一次只读点查，失败置 null。
 *
 * REQ-2026-1678 返修 D1/D2（QA 首测 FAIL 活体证伪设计假设，tests/reports/evidence-req1678-qa-verify/）：
 * SLS（Presto 系）regexp_extract 无匹配返回 SQL NULL，GetLogs 将 NULL 序列化为字面字符串 "null"（1252/1252 行实证），
 * 并非设计假设的 ''。修复取 TS 侧空语义防御：cellOrNull 将 undefined/''/字面 "null" 三形一律视空（错误列/model/raw 同源），
 * SQL 查询零改动——SQL 三值逻辑判定本就正确（NULL<>'' 为 NULL → CASE 恒 ELSE；仅非空值判真），
 * TS 空集恰为 SQL 假值集 {NULL,''} 在序列化桥下的原像，判定同构；不引入未经活体验证的 SQL 变更（COALESCE 备选未采用）。
 * 1680 拆段集成后（mapLogsSection 统一口径）返修同样三行移植：cellOrNull 三形、mapLogRow model 判空、
 * mapLogsSection 错误行点查判定与 mapLogRow 同源 cellOrNull（本合并由 TL 仲裁执行）。
 *
 * REQ-2026-1680（设计 docs/design/2026-12-21-req-2026-1680-observation-split-anti-race.md §5）：
 * 观测拆段——prep 共享（守卫/归属逐字）、fast 快段先行（usage NULL 分类 5s 预算）、slow/logs/trace 慢段
 * logs∥trace 并行（Promise.allSettled，各保独立 20s 段预算与五状态独立裁决）、resolveObsTarget 每请求
 * 记忆化 ≤1 次、请求级总预算 30s（超预算在途慢段收敛 unreachable，DETAIL_* 既有文案逐字）；
 * full 模式导出签名与 DTO 逐字不变（旧客户端零感知，仅内部并行化改善时延）。
 * 集成融合（main@493d00a 基线前进，契约 §0.1/§5.5 协调条款）：1678 错误字段链路完整融入拆段架构——
 * slow/logs/full 各段 logs 行映射统一走 mapLogRow 口径（errorStage 点查仅错误行存在时一次，随 logs builder
 * 独立裁决）；fast 段无 logs 行不涉错误映射；buildLogsQuery 逐键提取列与 ERROR_KEYS 常量逐字保留。
 */

/* ---------------- 常量（设计 §4 锁定） ---------------- */

const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;   // ULID Crockford base32 守卫（杜绝查询注入，1546 逐字）
const LOGSTORE = 'logstore-tracing';               // 1546 实测定案
const WINDOW_MARGIN_S = 3600;                      // 执行窗口前后 ±1h 余量（1546 先例）
const SEGMENT_SECONDS = 48 * 3600;                 // 单查询窗口 ≤48h 分段
const MAX_SEGMENTS = 30;                           // 分段预算 30 段（60 天）：超出 unreachable（不静默截断）
const SECTION_BUDGET_MS = 20_000;                  // 单段总预算 20s（设计 §4.3）
const QUERY_TIMEOUT_MS = 15_000;                   // 单 GetLogsV2 超时
const TTL_CACHE_MS = 3_600_000;                    // logstore ttl 缓存 1h（resolveXtraceProject 同口径）
const USAGE_DELAY_MS = 60 * 60_000;                // 用量延迟补采窗 60min（1546 口径，detail 区分用）
const LOGS_LIMIT = 200;
const TRACE_LIMIT = 100;
// REQ-2026-1680（设计 §5.3 新增 2 项，其余常量逐字保留）：
const REQUEST_BUDGET_MS = 30_000;                  // 观测请求级总预算（slow/logs/trace/full）：覆盖 prep + target 解析 + 慢段；
                                                   // 超预算仍在途慢段收敛 unreachable（DETAIL_UNREACHABLE 逐字），已裁决段与快段字段不受影响
const USAGE_CLASSIFY_BUDGET_MS = 5_000;            // fast 段 usage NULL 轻量分类预算：超预算 → usage unreachable（逐字文案）；
                                                   // 底层解析不被取消（只读、随其自身超时自然结束并写缓存，惠及后续慢段请求）

/* ---------------- REQ-2026-1678 错误提取常量（设计 §1.3/§1.4 锁定） ---------------- */

const ERROR_KIND_LIMIT = 64;      // errorKind 截断上限（头部保留，无后缀）
const ERROR_MSG_LIMIT = 8000;     // errorMessage 头部截断上限（超出追加「…（已截断）」）
const RAW_ATTRS_LIMIT = 20000;    // rawAttributes 载荷护栏（仅错误行携带，头部保留不加后缀）

/** B 类错误候选键（§1.2 优先级序；§1.3 取样门禁裁决=安全默认前两位）。
 *  取样不可行（未实测）：零命中键待后续取样复核收敛；顶层 statusCode/statusMessage 未经取样确认不入 SELECT。
 *  缺键时 regexp_extract 返回 SQL NULL，GetLogs 序列化为字面 "null"（QA 首测活体实证，返修 D1）——
 *  空语义统一由 cellOrNull 承接；别名固定 err_1..err_n 前缀（§2 与 1600 命名空间不冲突）。 */
const ERROR_KEYS: readonly { name: string; alias: string }[] = [
  { name: 'error.type', alias: 'err_1' },
  { name: 'exception.message', alias: 'err_2' },
];
/** 键名 → SQL 正则转义（extractKey 入参口径，与 attrVal 历史转义同构） */
function sqlKey(name: string): string {
  return name.replace(/\./g, '\\.');
}

/* ---------------- DTO（设计 §4.2 唯一契约） ---------------- */

export type ObservationState = 'ok' | 'expired' | 'empty' | 'unconfigured' | 'forbidden' | 'unreachable';
export interface ObservationSection<T> {
  state: ObservationState;
  detail: string | null;   // 中文用户可读说明（§6 文案同源），不含凭证
  data: T | null;          // null = 无数据（usage 前端显「—」，绝不记 0）
}
export interface ObservationLogItem {
  // —— 旧六字段逐字不变（1558 §4.2）——
  time: string; service: string; spanName: string;
  model: string | null; inputTokens: number | null; outputTokens: number | null;
  // —— REQ-2026-1678 additive（设计 §1.4；全部可选；滚动发布窗口旧后端缺键 → 前端按非错误处理，不造错）——
  /** true=该 span 判定为错误（§1.5 判定式）；缺失/false=非错误。旧后端缺键视同 false */
  isError?: boolean;
  /** 错误分类短标签（≤64 字符截断）：error.type 值优先，否则命中源键名；无错误=null/缺键 */
  errorKind?: string | null;
  /** 错误消息（≤8000 字符头部截断，超出追加「…（已截断）」）；无消息=null/缺键（绝不造文案） */
  errorMessage?: string | null;
  /** 阶段入口键（clarify/develop/test/review/merge/unclassified）；无法归一=null/缺键（前端隐藏阶段入口） */
  errorStage?: string | null;
  /** 原始日志文本：仅错误行携带（服务端 CASE WHEN 错误条件 THEN substr(attributes,1,20000)，超出尾部丢弃）；
      非错误行=null/缺键。20000 字符上限为载荷护栏（基线整包 attributes 无上限，本契约严格收敛） */
  rawAttributes?: string | null;
}
export interface ObservationTraceItem {
  traceId: string; startTime: string; endTime: string; spanCount: number;
}
export interface ExecObservationDto {
  taskId: string;
  requirementId: number;
  binding: {
    acInstance: string; region: string; workspaceId: string; teamId: string; teamName: string;
    roomId: string | null; source: TaskBinding['source'];
  } | null;
  window: { from: string; to: string };
  usage: ObservationSection<ExecUsageItem[]>;
  logs: ObservationSection<ObservationLogItem[]>;
  trace: ObservationSection<ObservationTraceItem[]>;
}

/** REQ-2026-1680（设计 §4.2）：分段响应 DTO（additive 新增；上方 full DTO 逐字不变，旧客户端零感知）。
 *  路由层叠加 { ok:true, section } 外壳；详情嵌入键 obsFast = fast DTO 原样（去外壳嵌套于详情 ok 之下）。 */
export interface ExecObservationFastDto {
  taskId: string;
  requirementId: number;
  binding: ExecObservationDto['binding'];
  window: { from: string; to: string };
  usage: ObservationSection<ExecUsageItem[]>;
}
export interface ExecObservationSlowDto {
  taskId: string;
  requirementId: number;
  logs: ObservationSection<ObservationLogItem[]>;
  trace: ObservationSection<ObservationTraceItem[]>;
}
/** section=logs|trace 单段响应（分段重试通道）：仅含对应段键 */
export interface ExecObservationSectionDto {
  taskId: string;
  requirementId: number;
  logs?: ObservationSection<ObservationLogItem[]>;
  trace?: ObservationSection<ObservationTraceItem[]>;
}

/* ---------------- 五状态文案（设计 §6.1 逐字锁定） ---------------- */

const DETAIL_EXPIRED = '日志已过期：原环境日志已超出 SLS 保留期被自然清理；已保存的结果与用量仍可查看';
const DETAIL_EMPTY = '暂无记录：原环境中未找到该任务的日志或用量（采集尽力而为，在途/刚结束任务请稍后查看）';
const DETAIL_UNCONFIGURED = '未配置：原工作空间观测未配置或凭证缺失，请联系管理员配置共享凭证或导入原团队';
const DETAIL_FORBIDDEN = '权限不足：当前凭证缺少原环境日志读取权限，请联系管理员授予 SLS 读权限';
const DETAIL_UNREACHABLE = '连接异常：无法连接原环境观测服务，请稍后重试（不会自动改查当前环境）';

function section<T>(state: ObservationState, data: T | null, detail: string | null = null): ObservationSection<T> {
  return { state, detail, data };
}
function errSection<T>(e: unknown): ObservationSection<T> {
  if (isSlsAuthError(e)) return section<T>('forbidden', null, DETAIL_FORBIDDEN);
  return section<T>('unreachable', null, DETAIL_UNREACHABLE);
}

/* ---------------- 凭证候选（共享优先 → 绑定实例，按 ak 去重；1546 §2.1.4 口径） ---------------- */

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

/* ---------------- 观测目标解析（凭证 + xtrace project + ttl；段间共享，失败态独立裁决） ---------------- */

interface ObsTarget { creds: SlsCreds; project: string; ttl: number | null }
type TargetResult = { ok: true; target: ObsTarget } | { ok: false; state: ObservationState; detail: string };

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

async function resolveObsTarget(binding: TaskBinding): Promise<TargetResult> {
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

/* ---------------- 查询语句（设计 §4.4 锁定；ULID 守卫先于插值） ---------------- */

function extractKey(escapedKey: string): string {
  return `regexp_extract(attributes, '"${escapedKey}"\\s*:\\s*"([^"]*)"', 1)`;
}
/** REQ-2026-1678（设计 §1.5/§2）：单条 logs 查询内服务端逐键提取——model/tokens 提取列与 1600 目标形态同构
 *  （本需求先落地 → 别名用 model/in_tok/out_tok；1600 先合入时逐字保留其别名，仅追加错误列）；
 *  错误候选列 err_1..err_n ＋ raw 列（CASE WHEN 错误判定式 THEN substr(attributes,1,20000) ELSE NULL END，
 *  仅错误行携带截取文本）。不再整包 SELECT attributes（AC7）；WHERE/ORDER BY/LIMIT 逐字不变；仍是一条查询语句。
 *  错误判定式 SQL = 各候选提取列非空的 OR（statusCode 列未取样确认不入 SELECT）。三值逻辑下缺键 NULL<>'' 为 NULL、
 *  空值 ''<>'' 为 FALSE → CASE 均走 ELSE（raw=NULL），仅真实非空值判真 → substr 截取——与 TS 侧 cellOrNull
 *  空语义（undefined/''/字面 "null" 视空，返修 D1）经序列化桥同构；查询语句本身零改动（不引入未验证 SQL 变更）。 */
export function buildLogsQuery(taskId: string): string {
  const errCols = ERROR_KEYS.map(k => `${extractKey(sqlKey(k.name))} AS ${k.alias}`).join(', ');
  const errCond = ERROR_KEYS.map(k => `${extractKey(sqlKey(k.name))} <> ''`).join(' OR ');
  return 'spanName: chat* | SELECT __time__ AS t, serviceName, spanName, ' +
    `${extractKey('gen_ai\\.request\\.model')} AS model, ` +
    `${extractKey('gen_ai\\.usage\\.input_tokens')} AS in_tok, ` +
    `${extractKey('gen_ai\\.usage\\.output_tokens')} AS out_tok, ` +
    `${errCols}, ` +
    `CASE WHEN ${errCond} THEN substr(attributes, 1, ${RAW_ATTRS_LIMIT}) ELSE NULL END AS raw ` +
    `WHERE ${extractKey('agentcore\\.task_id')} = '${taskId}' ORDER BY t DESC LIMIT ${LOGS_LIMIT}`;
}
function buildTraceQuery(taskId: string): string {
  return '* | SELECT traceId, count(*) AS span_cnt, min(__time__) AS start_t, max(__time__) AS end_t ' +
    `WHERE ${extractKey('agentcore\\.task_id')} = '${taskId}' GROUP BY traceId ORDER BY start_t DESC LIMIT ${TRACE_LIMIT}`;
}

/** 分段查询（≤48h/段、≤30 段；Incomplete 同段重试 ≤2；段预算 20s；超预算/仍 Incomplete → 上抛 unreachable）
 *  REQ-2026-1680（设计 §5.3/§5.5）：增可选请求级 deadline 参数，在既有段间检查点同式比较；
 *  既有 20s 检查与错误消息逐字保留（正常路径段预算先于请求预算触发）；查询语句/分段/重试口径零改动。 */
async function runSegmented(
  query: string, target: ObsTarget, region: string, from: number, to: number, start: number,
  deadline?: number,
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
    if (deadline != null && Date.now() > deadline) throw new AdapterError('观测请求预算耗尽（30s）');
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

/** 零行裁决：仅 ttl 已知且窗口整体超出保留期才判 expired（设计 §4.3，绝不按时间自行推断） */
function zeroRowSection<T>(ttl: number | null, windowToMs: number, emptyDetail: string): ObservationSection<T> {
  if (ttl != null && windowToMs < Date.now() - ttl * 86400_000) return section<T>('expired', null, DETAIL_EXPIRED);
  return section<T>('empty', null, emptyDetail);
}

/* ---------------- 提取列解析（TS 侧；服务端 regexp_extract 已逐键提取，失败置 null 不造数、不抛错） ---------------- */

/** 提取列值 → 空语义（返修 D1/D2，QA 首测活体实证后修订）：SLS 列值一律字符串化，但 regexp_extract 无匹配
 *  返回 SQL NULL，GetLogs 将 NULL 序列化为字面字符串 "null"（并非设计假设的 ''；1252/1252 行活体实证）。
 *  缺列（undefined）/空串/字面 "null" 三形一律视空 → null，错误列/model/raw 同源承接。
 *  与 SQL 判定同构：SQL 侧 NULL<>'' 为 NULL、''<>'' 为 FALSE（CASE 均走 ELSE），仅非空值判真；
 *  TS 空集 {undefined,'','null'} 恰为 SQL 假值集 {NULL,''} 在序列化桥（NULL→"null"、''→''）下的原像。
 *  已知边界：真实值恰为字符串 "null" 时与 SQL NULL 序列化形不可区分，视空（1546 task_id 家族同约定；
 *  如需区分须 SQL COALESCE 归一——本会话无授权 SLS 活体验证条件，不引入未验证 SQL 变更，如实披露）。 */
function cellOrNull(v: string | undefined): string | null {
  return v == null || v === '' || v === 'null' ? null : v;
}
/** 数值防御（attrNum 历史口径不变：空串/非有限数 → null，绝不记 0） */
function numOrNull(v: string | undefined): number | null {
  const s = cellOrNull(v);
  if (s == null) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}
/** 头部截断（超出上限保留前 max 字符＋后缀；未触达上限原样返回） */
function truncateHead(s: string, max: number, suffix: string): string {
  return s.length > max ? s.slice(0, max) + suffix : s;
}
function isoFromUnixSec(v: string | undefined): string | null {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return null;
  return new Date(n * 1000).toISOString();
}

/* ---------------- REQ-2026-1678 错误行映射与阶段归一（设计 §1.5） ---------------- */

/** serviceName → 阶段入口键（仅错误行计算）：去 agentteams-worker- 前缀得 agentId（usage-service 先例）
 *  → 成员快照 agents.find(agentId) → stageForRole(role) → STATUS_TO_STAGE（复用 stage-pipeline 归一事实源，不复制字典）；
 *  领队/未映射角色/团队行缺失/成员快照缺失 → null（前端隐藏阶段入口，不造入口）。纯函数、确定性。 */
export function stageOfService(serviceName: string, agents: AgentcoreTeamAgent[] | null): string | null {
  if (!agents || !serviceName) return null;
  const agentId = serviceName.replace(/^agentteams-worker-/, '');
  const agent = agents.find(a => a.agentId === agentId);
  if (!agent) return null;
  const status = stageForRole(agent.role || '');
  return (status && STATUS_TO_STAGE[status]) || null;
}

/** errorStage 成员快照只读点查（project_id + team_id=binding.teamId；同 team_id 跨实例重复取导入序首行，
 *  locateLegacyTeamRow 先例）。纯只读、零 DB 写；仅在存在错误行时发起一次；失败/缺失 → null，绝不使 logs 段失败。 */
async function errorStageAgents(projectId: number, teamId: string): Promise<AgentcoreTeamAgent[] | null> {
  try {
    const row = await queryOne<{ members: { agents?: AgentcoreTeamAgent[] } | null }>(
      'SELECT members FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [projectId, teamId]);
    return row?.members?.agents ?? null;
  } catch { return null; }
}

/** 单行映射（设计 §1.5/§9）：旧六字段逐字口径（time/service/spanName 直出；model/tokens 改读提取列，
 *  数值防御不变）；错误判定 = 任一候选提取列非空（statusCode 列未取样确认不参与）；
 *  errorKind = error.type 值（≤64 截断）→ 否则首个命中候选键名；errorMessage 优先级 exception.message → error.type 值
 *  （statusMessage 列未入 SELECT；≤8000 头部截断＋「…（已截断）」）；rawAttributes = raw 列（非错误行 NULL → null）。
 *  非错误行不携带任何新字段（缺键=非错误，前端不造错）；任何提取/映射异常仅保留旧六字段，不得使 logs 段整体失败。 */
export function mapLogRow(r: Record<string, string>, agents: AgentcoreTeamAgent[] | null): ObservationLogItem {
  const base: ObservationLogItem = {
    time: isoFromUnixSec(r.t) ?? '',
    service: r.serviceName ?? '',
    spanName: r.spanName ?? '',
    model: cellOrNull(r.model),   // D2：缺 model 键的 SQL NULL 序列化形 "null" → null（基线 null→'—' 口径恢复）
    inputTokens: numOrNull(r.in_tok),
    outputTokens: numOrNull(r.out_tok),
  };
  try {
    const errType = cellOrNull(r[ERROR_KEYS[0].alias]);
    const excMsg = cellOrNull(r[ERROR_KEYS[1].alias]);
    if (errType == null && excMsg == null) return base;
    const kind = errType != null ? errType.slice(0, ERROR_KIND_LIMIT) : ERROR_KEYS[1].name;
    const msg = excMsg ?? errType;
    return {
      ...base,
      isError: true,
      errorKind: kind,
      errorMessage: msg != null ? truncateHead(msg, ERROR_MSG_LIMIT, '…（已截断）') : null,
      errorStage: stageOfService(base.service, agents),
      rawAttributes: cellOrNull(r.raw),
    };
  } catch {
    return base;
  }
}

/* ---------------- REQ-2026-1680：prep 共享、target 记忆化、请求级截止与慢段并行（设计 §5） ---------------- */

/** 请求级截止竞赛（设计 §5.3）：超预算以内部消息拒绝（用户面 detail 经 errSection 仍为 DETAIL_UNREACHABLE 逐字）。
 *  底层 Promise 不被取消（只读解析/查询随其自身超时自然结束并写缓存，惠及后续请求），恒附结算 handler 防未处理拒绝。
 *  AbortSignal.timeout 为请求作用域截止信号（sls.ts 同款，纪律 §0.2-2 成文口径），随请求结束消亡，非新增周期性定时器。 */
function raceDeadline<T>(p: Promise<T>, deadline: number, message: string): Promise<T> {
  const remain = deadline - Date.now();
  if (remain <= 0) {
    p.catch(() => { /* 底层只读解析不被取消：防未处理拒绝 */ });
    return Promise.reject(new AdapterError(message));
  }
  return new Promise<T>((resolve, reject) => {
    const signal = AbortSignal.timeout(remain);
    const onAbort = () => reject(new AdapterError(message));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(
      v => { signal.removeEventListener('abort', onAbort); resolve(v); },
      e => { signal.removeEventListener('abort', onAbort); reject(e); },
    );
  });
}

/** prep 产物（设计 §5.1）：原 buildExecObservation 步骤 1)–4) 的共享中间态 */
interface ObsPrep {
  projectId: number;
  taskId: string;
  requirementId: number;
  binding: TaskBinding | null;
  bindingDto: ExecObservationDto['binding'];
  window: { from: string; to: string };
  from: number;
  to: number;
  execRow: { sent_at: string | null; finished_at: string | null; outcome: string; usage: unknown; usage_collect_at: string | null } | undefined;
  usageItems: ExecUsageItem[] | null;
}

/** prep（设计 §5.1，内部共享不导出路由）：原步骤 1)–4) 逐字——taskId 解析（入参 ?? 活跃 ?? 最近 team 执行行；均无 → W4）
 *  → ULID 守卫 + 归属校验（W5）→ resolveTaskBinding → 执行窗口（±1h、在途 to=now、sent_at 缺失防御回落）。
 *  每个分段请求独立执行同一套守卫与归属校验（1558 纪律不因分段绕过；422 文案逐字）。
 *  REQ-2026-1743 P1-A（重复 3 消除，additive）：路由已取需求行可传入复用（免同请求二次
 *  team_task_id 点查）；归属校验语义逐字不变（AC6：活跃字段/执行行/队列行任一命中，ULID 守卫先于插值）。 */
async function prepareObservation(
  projectId: number, requirementId: number, taskIdInput?: string | null,
  prefetched?: { requirementRow?: { team_task_id: string | null } },
): Promise<ObsPrep> {
  // 1) taskId 解析：入参 ?? 需求活跃 team_task_id ?? 最近 team 执行行；均无 → W4
  const reqRow = prefetched?.requirementRow ?? await queryOne<{ team_task_id: string | null }>(
    'SELECT team_task_id FROM requirement WHERE id = $1', [requirementId]);
  let taskId = taskIdInput?.trim() || reqRow?.team_task_id || null;
  if (!taskId) {
    const latest = await queryOne<{ task_id: string }>(
      "SELECT task_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' ORDER BY id DESC LIMIT 1",
      [requirementId]);
    taskId = latest?.task_id ?? null;
  }
  if (!taskId) throw new AdapterError('该需求暂无团队任务执行记录，无法查询观测数据');

  // 2) 归属校验（AC6 越权防护）：taskId 须属于本需求（活跃字段/执行行/队列行任一），否则 W5；
  //    ULID 守卫先于一切查询插值（非 ULID 不可能是团队任务，拒绝）
  const owned = taskId === reqRow?.team_task_id
    || !!(await queryOne<{ n: number }>(
      "SELECT 1 AS n FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]))
    || !!(await queryOne<{ n: number }>(
      'SELECT 1 AS n FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2 AND team_task_id = $3',
      [projectId, requirementId, taskId]));
  if (!owned || !ULID_PATTERN.test(taskId)) {
    throw new AdapterError('任务不属于该需求，不能查询其观测数据');
  }

  // 3) 绑定解析（权威；legacy 透传 source 供前端待核对提示；null = 项目无团队 → 各段 unconfigured）
  const binding = await resolveTaskBinding(projectId, requirementId, { taskId });

  // 4) 执行窗口 [sent_at−1h, finished_at+1h]（在途 to=now；sent_at 缺失防御回落 finished_at−24h / 队列 sent_at）
  const execRow = await queryOne<{ sent_at: string | null; finished_at: string | null; outcome: string; usage: unknown; usage_collect_at: string | null }>(
    "SELECT sent_at, finished_at, outcome, usage, usage_collect_at FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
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

  const bindingDto = binding ? {
    acInstance: binding.acInstance, region: binding.region, workspaceId: binding.workspaceId,
    teamId: binding.teamId, teamName: binding.teamName, roomId: binding.roomId, source: binding.source,
  } : null;

  // usage data 唯一来源 = 持久化执行行（1546 采集器独占写入面）；纯派生，不发起查询
  const usageItems = Array.isArray(execRow?.usage) ? execRow!.usage as ExecUsageItem[] : null;

  return { projectId, taskId, requirementId, binding, bindingDto, window, from, to, execRow, usageItems };
}

/** resolveObsTarget 请求内记忆化（设计 §5.2，AC2）：usage NULL 分类与 logs/trace 全部消费同一 Promise，
 *  每请求 ≤1 次解析（修复原双调用）；凭证候选链/project/ttl 缓存口径逐字不变。 */
function memoTarget(binding: TaskBinding | null): () => Promise<TargetResult> {
  let p: Promise<TargetResult> | null = null;
  return () => {
    if (!binding) return Promise.resolve<TargetResult>({ ok: false, state: 'unconfigured', detail: DETAIL_UNCONFIGURED });
    return (p ??= resolveObsTarget(binding));
  };
}

/** usage 裁决（fast/full 共用，原步骤 5 逐字）：非空 → ok 纯 DB；无绑定 → unconfigured；NULL → 轻量分类
 *  （凭证/project/ttl），不发起 SLS 聚合查询、不写 usage。budget = 分类截止（fast 5s / full 请求级 30s），
 *  超预算收敛 unreachable（既有文案逐字，设计 §4.4/§5.3）；快段响应时延就此封顶。 */
async function buildUsageSection(
  prep: ObsPrep, getTarget: () => Promise<TargetResult>, budget: { deadline: number; message: string },
): Promise<ObservationSection<ExecUsageItem[]>> {
  if (prep.usageItems) return section('ok', prep.usageItems);
  if (!prep.binding) return section<ExecUsageItem[]>('unconfigured', null, DETAIL_UNCONFIGURED);
  let target: TargetResult;
  try {
    target = await raceDeadline(getTarget(), budget.deadline, budget.message);
  } catch (e) {
    return errSection<ExecUsageItem[]>(e);
  }
  if (!target.ok) return section<ExecUsageItem[]>(target.state, null, target.detail);
  const inDelayWindow = prep.execRow?.finished_at != null
    && Date.now() - Date.parse(prep.execRow.finished_at) < USAGE_DELAY_MS;
  const emptyDetail = inDelayWindow
    ? '用量延迟补采窗口内（60 分钟），请稍后查看'
    : '未采集到用量（采集尽力而为，不造数）';
  return zeroRowSection<ExecUsageItem[]>(target.target.ttl, prep.to * 1000, emptyDetail);
}

/* ---------------- 慢段行映射（logs 统一 1678 mapLogRow 口径；trace 原步骤 6 逐字） ---------------- */

/** logs 段映射（REQ-2026-1678 §1.5 规则 6 融入拆段架构，slow/logs/full 共用）：
 *  仅存在错误行时发起一次 errorStage 只读点查（失败 → null，不使段失败）；
 *  行映射统一 mapLogRow（旧六字段 + additive 五错误字段；提取/映射异常字段级防御不抛错）。 */
async function mapLogsSection(rows: Array<Record<string, string>>, prep: ObsPrep): Promise<ObservationLogItem[]> {
  // REQ-2026-1678 §1.5 规则 6：仅存在错误行时发起一次 errorStage 只读点查（失败 → null，不使段失败）；
  // 错误行判定与 mapLogRow 同源 cellOrNull（返修 D1：字面 "null" 序列化形视空，不触发点查，TL 集成移植）
  const hasErrorRow = rows.some(r => ERROR_KEYS.some(k => cellOrNull(r[k.alias]) != null));
  const agents = hasErrorRow ? await errorStageAgents(prep.projectId, prep.binding!.teamId) : null;
  return rows.map(r => mapLogRow(r, agents)).filter(x => x.time);
}
function mapTraceRows(rows: Array<Record<string, string>>): ObservationTraceItem[] {
  return rows.map(r => ({
    traceId: r.traceId ?? '',
    startTime: isoFromUnixSec(r.start_t) ?? '',
    endTime: isoFromUnixSec(r.end_t) ?? '',
    spanCount: Number(r.span_cnt) || 0,
  })).filter(x => x.traceId && x.startTime);
}

/** 单慢段 builder（设计 §5.3/§5.4）：target 共享记忆化；start = target 就绪后发起时刻（与原代码同口径，
 *  独立 20s 段预算不被 target 解析侵蚀）；独立 try/catch → errSection/zeroRowSection 五状态独立裁决。
 *  行映射为 async（logs 含 1678 errorStage 只读点查，随本段独立裁决与请求级截止收敛）。
 *  请求级截止双重收敛：runSegmented 既有检查点比较 + 在途 race（超预算收敛 unreachable，DETAIL_UNREACHABLE
 *  逐字；底层只读查询不被取消，随其自身 15s/页超时自然结束）。 */
async function buildSlowSection<T>(
  kind: 'logs' | 'trace', prep: ObsPrep, getTarget: () => Promise<TargetResult>, deadline: number,
  mapRows: (rows: Array<Record<string, string>>) => Promise<T>,
): Promise<ObservationSection<T>> {
  const binding = prep.binding!;   // 调用方保证非空（无绑定 → unconfigured 短路，不进入本 builder）
  const work = (async (): Promise<ObservationSection<T>> => {
    const target = await getTarget();
    if (!target.ok) return section<T>(target.state, null, target.detail);
    const t = target.target;
    const start = Date.now();
    try {
      const rows = await runSegmented(
        kind === 'logs' ? buildLogsQuery(prep.taskId) : buildTraceQuery(prep.taskId),
        t, binding.region, prep.from, prep.to, start, deadline,
      );
      if (!rows.length) return zeroRowSection<T>(t.ttl, prep.to * 1000, DETAIL_EMPTY);
      return section('ok', await mapRows(rows));
    } catch (e) { return errSection<T>(e); }
  })();
  try {
    return await raceDeadline(work, deadline, '观测请求预算耗尽（30s）');
  } catch (e) { return errSection<T>(e); }
}

/** logs∥trace 并行（设计 §5.4，AC2/M6）：Promise.allSettled 保证单段异常绝不取消另一段
 *  （builder 内部已独立 try/catch，allSettled 为双保险）；两 builder 同拍发起，各保独立 start/20s 段预算/五状态。 */
async function runSlowParallel(
  prep: ObsPrep, getTarget: () => Promise<TargetResult>, deadline: number,
): Promise<{ logs: ObservationSection<ObservationLogItem[]>; trace: ObservationSection<ObservationTraceItem[]> }> {
  if (!prep.binding) {
    return {
      logs: section<ObservationLogItem[]>('unconfigured', null, DETAIL_UNCONFIGURED),
      trace: section<ObservationTraceItem[]>('unconfigured', null, DETAIL_UNCONFIGURED),
    };
  }
  const [logsR, traceR] = await Promise.allSettled([
    buildSlowSection('logs', prep, getTarget, deadline, rows => mapLogsSection(rows, prep)),
    buildSlowSection('trace', prep, getTarget, deadline, async rows => mapTraceRows(rows)),
  ]);
  return {
    logs: logsR.status === 'fulfilled' ? logsR.value : errSection<ObservationLogItem[]>(logsR.reason),
    trace: traceR.status === 'fulfilled' ? traceR.value : errSection<ObservationTraceItem[]>(traceR.reason),
  };
}

/* ---------------- 主入口（full 导出签名不变；分段入口 REQ-2026-1680 additive） ---------------- */

/** full（缺省 section，旧客户端）：DTO 逐字不变（键名/类型/语义/顺序）；内部 prep 一次 + target 记忆化一次
 *  + usage 与 logs∥trace 并行 + 30s 请求预算（设计 §4.5：仅时延分布改善，失败态文案不变）。 */
export async function buildExecObservation(
  projectId: number, requirementId: number, taskIdInput?: string | null,
): Promise<ExecObservationDto> {
  const deadline = Date.now() + REQUEST_BUDGET_MS;   // 自请求处理起点计时（覆盖 prep + target + 慢段）
  const prep = await prepareObservation(projectId, requirementId, taskIdInput);
  const getTarget = memoTarget(prep.binding);
  // usage 与慢段同拍发起、消费同一记忆化 target（每请求 ≤1 次解析，AC2）
  const usageP = buildUsageSection(prep, getTarget, { deadline, message: '观测请求预算耗尽（30s）' });
  const slowP = runSlowParallel(prep, getTarget, deadline);
  const usage = await usageP;
  const { logs, trace } = await slowP;
  return { taskId: prep.taskId, requirementId, binding: prep.bindingDto, window: prep.window, usage, logs, trace };
}

/** section=fast（设计 §3.2/§5.1）：prep + usage 裁决（NULL 分类 5s 预算）；不发起 logs/trace SLS 查询。
 *  详情 ?include=obsFast 嵌入共用；W4/W5 422 逐字（嵌入语境由路由层 catch → null，独立端点原样上抛）。
 *  REQ-2026-1743 P1-A（additive）：prefetched.requirementRow 复用路由已取需求行（重复 3）；
 *  缺省（独立 fast 端点等）行为逐字不变。 */
export async function buildExecObservationFast(
  projectId: number, requirementId: number, taskIdInput?: string | null,
  prefetched?: { requirementRow?: { team_task_id: string | null } },
): Promise<ExecObservationFastDto> {
  const prep = await prepareObservation(projectId, requirementId, taskIdInput, prefetched);
  const getTarget = memoTarget(prep.binding);
  const usage = await buildUsageSection(prep, getTarget, {
    deadline: Date.now() + USAGE_CLASSIFY_BUDGET_MS, message: '用量分类预算耗尽（5s）',
  });
  return { taskId: prep.taskId, requirementId, binding: prep.bindingDto, window: prep.window, usage };
}

/** section=slow（设计 §3.2/§5.1）：prep + target 一次 + logs∥trace（allSettled，各保独立 20s 段预算，
 *  30s 请求预算）；首屏慢段一次请求，分段重试走 section=logs|trace。 */
export async function buildExecObservationSlow(
  projectId: number, requirementId: number, taskIdInput?: string | null,
): Promise<ExecObservationSlowDto> {
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  const prep = await prepareObservation(projectId, requirementId, taskIdInput);
  const getTarget = memoTarget(prep.binding);
  const { logs, trace } = await runSlowParallel(prep, getTarget, deadline);
  return { taskId: prep.taskId, requirementId, logs, trace };
}

/** section=logs|trace（设计 §3.2）：单段重拉（分段重试通道）；prep/target/预算口径与 slow 逐字一致，
 *  仅发起对应单段查询（20s 段预算，30s 请求预算）。 */
export async function buildExecObservationSection(
  projectId: number, requirementId: number, taskIdInput: string | null | undefined, s: 'logs' | 'trace',
): Promise<ExecObservationSectionDto> {
  const deadline = Date.now() + REQUEST_BUDGET_MS;
  const prep = await prepareObservation(projectId, requirementId, taskIdInput);
  const getTarget = memoTarget(prep.binding);
  if (s === 'logs') {
    const logs = prep.binding
      ? await buildSlowSection('logs', prep, getTarget, deadline, rows => mapLogsSection(rows, prep))
      : section<ObservationLogItem[]>('unconfigured', null, DETAIL_UNCONFIGURED);
    return { taskId: prep.taskId, requirementId, logs };
  }
  const trace = prep.binding
    ? await buildSlowSection('trace', prep, getTarget, deadline, async rows => mapTraceRows(rows))
    : section<ObservationTraceItem[]>('unconfigured', null, DETAIL_UNCONFIGURED);
  return { taskId: prep.taskId, requirementId, trace };
}