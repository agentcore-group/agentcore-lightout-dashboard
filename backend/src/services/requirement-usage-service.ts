import { query, queryOne, exec } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';
import { AdapterError } from '../domain/ports';
import { slsGetLogsV2, resolveXtraceProject, isSlsAuthError, SlsCreds } from '../adapters/sls';
import { getManagedAgent } from '../adapters/agentcore';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import { requireProjectAgentCtx, requireAgentcoreCreds } from './agent-team-service';
import type { ExecUsageItem } from './requirement-service';

/**
 * REQ-2026-1546：团队执行 token 用量延迟补采（设计 docs/design/2026-12-16-req-2026-1546-team-usage-sls.md §2.2）。
 * D1：收敛后 best-effort 延迟补采——SLS 冲洗延迟实测约 40min，终态即时采集漏尾部 span；
 *     独立 poller 扫描「team 终态 + usage IS NULL + finished_at 超 60min 延迟窗」的行，
 *     usage 填充为独立守卫 UPDATE（只补空、绝不覆盖非空、SET 不含 outcome/finished_at 绝不改终态）。
 * D3：历史回填 = 同一采集例程启动一次性执行（app_setting 标记防重复全量），窗口外保持 NULL。
 * 失败/超时绝不阻塞终态收敛：finishExecution 两分支 SQL 逐字不变（requirement-service.ts），本服务零触碰收敛路径。
 * 凭证纪律：候选凭证仅内存流转，绝不日志/DTO；日志仅来源标识（shared/instance）与错误码。
 */

/* ---------------- 常量（设计 §2.2.1 锁定） ---------------- */

const USAGE_DELAY_MS = 60 * 60_000;        // 延迟窗 60min（实测冲洗 ~40min + 50% 余量）
const USAGE_RETRY_MS = 6 * 3_600_000;      // 失败/空结果退避重试间隔 6h（自愈晚到 span/权限修复）
const USAGE_POLL_MS = 5 * 60_000;          // 稳态 poller 间隔 5min（独立 timer，既有 20s/30s 节奏零改动）
const USAGE_BATCH = 5;                     // 每轮最多处理行数（限 SLS 查询面）
const SEGMENT_SECONDS = 48 * 3600;         // 单查询窗口 ≤48h（保守分段：官方无硬限，查询性能与 Incomplete 风险控制）
const MAX_SEGMENTS = 30;                   // 分段预算 30 段（60 天）：超出跳过不静默截断（避免长任务少计）
const QUERY_TIMEOUT_MS = 15_000;           // 单 GetLogsV2 超时
const ROW_BUDGET_MS = 120_000;             // 单行采集总预算（超时放弃本次尝试）
const BACKFILL_BUDGET_MS = 15 * 60_000;    // 启动一次性回填总预算
const BACKFILL_ROW_GAP_MS = 200;           // 回填行间隔（SLS 查询面 courtesy）
const WINDOW_MARGIN_S = 3600;              // 执行窗口前后 ±1h 余量（agent-review-service.ts:32 先例）
const CRED_PREF_TTL_MS = 3_600_000;        // 胜出凭证来源偏好缓存 TTL（仅来源标识，不缓存凭证值）
const LOG_THROTTLE_MS = 600_000;           // 同类降级日志节流 10min

const BACKFILL_KEY = 'team_usage_backfill';   // app_setting 标记键（19 字符 ≤32）
const ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;   // ULID Crockford base32 守卫（杜绝查询注入）
const PROVIDER = 'agentcore-gateway';      // 实测 gen_ai.provider.name 恒 unknown → 自填约定值对齐单兵口径（设计 §1.2/§1.5，非实测归属）
const LOGSTORE = 'logstore-tracing';       // 实测定案（sls-probe 证据 §3-①）

/* ---------------- 选择 SQL（设计 §2.2.2 逐字） ---------------- */

// REQ-2026-1558（设计 §3.2 C15）：增选行级绑定列（解析第一优先，不依赖团队行）
const EXEC_COLS = 'id, requirement_id, project_id, task_id, team_name, sent_at, finished_at, ac_instance, workspace_id, region, team_id';
const EXEC_WHERE =
  "FROM requirement_execution WHERE channel = 'team' AND usage IS NULL " +
  "AND outcome IN ('success','failed','cancelled') AND finished_at IS NOT NULL " +
  "AND finished_at <= NOW() - INTERVAL '60 minutes' ";

/** 稳态选择：未尝试或距上次尝试 ≥6h（退避）；每轮 ≤5 行 */
const STEADY_SELECT =
  `SELECT ${EXEC_COLS} ${EXEC_WHERE}` +
  "AND (usage_collect_at IS NULL OR usage_collect_at <= NOW() - INTERVAL '6 hours') " +
  `ORDER BY finished_at DESC LIMIT ${USAGE_BATCH}`;

/** 回填选择：存量全量一次性（设计 §2.2.6）——仅取从未尝试的行（usage_collect_at IS NULL）：
 *  每行处理后必标记 usage_collect_at（成功/空/失败/跳过均标记），批间天然去重、循环必然终止；
 *  已尝试行的续采由稳态 6h 退避接管（同一例程），不重复全量。 */
const BACKFILL_SELECT =
  `SELECT ${EXEC_COLS} ${EXEC_WHERE}AND usage_collect_at IS NULL ORDER BY finished_at DESC LIMIT 500`;

/** BIGINT 列 pg 返回字符串；TIMESTAMPTZ 返回 ISO 字符串（会话 timezone=UTC） */
interface ExecRow {
  id: string; requirement_id: string; project_id: number; task_id: string;
  team_name: string | null; sent_at: string | null; finished_at: string;
  /** REQ-2026-1558：行级环境绑定（NULL=未绑定旧数据 → legacy 解析链 + 待核对） */
  ac_instance: string | null; workspace_id: string | null; region: string | null; team_id: string | null;
}

type CollectOutcome = 'filled' | 'empty' | 'failed' | 'skipped';

/* ---------------- 查询语句（设计 §1.7 原文锁定；TS 转义后与原文逐字一致） ---------------- */

/** regexp_extract 提取式（attributes 为 JSON 字符串；键内点号转义） */
function extractKey(escapedKey: string): string {
  return `regexp_extract(attributes, '"${escapedKey}"\\s*:\\s*"([^"]*)"', 1)`;
}
/** 数值求和式（"?(\d+) 兼容带引号数值；bigint cast） */
function sumKey(escapedKey: string): string {
  return `sum(cast(regexp_extract(attributes, '"${escapedKey}"\\s*:\\s*"?(\\d+)', 1) AS bigint))`;
}

/** S1 主聚合：按 model 分组（落库形态对齐单兵六字段数组）；别名不含 tokens 字样（沿用实测别名） */
function buildAggQuery(taskId: string): string {
  return 'spanName: chat* | SELECT ' +
    `${extractKey('gen_ai\\.request\\.model')} AS model, count(*) AS chat_cnt, ` +
    `${sumKey('gen_ai\\.usage\\.input_tokens')} AS in_sum, ` +
    `${sumKey('gen_ai\\.usage\\.output_tokens')} AS out_sum, ` +
    `${sumKey('gen_ai\\.usage\\.cache_read\\.input_tokens')} AS cr_sum ` +
    `WHERE ${extractKey('agentcore\\.task_id')} = '${taskId}' GROUP BY model LIMIT 100`;
}

/** S2 空 model 桶细分（仅 S1 出现 model='' 且 chat_cnt>0 时触发）：serviceName+spanName 定位回落来源 */
function buildEmptyModelQuery(taskId: string): string {
  return 'spanName: chat* | SELECT serviceName, spanName, count(*) AS cnt ' +
    `WHERE ${extractKey('agentcore\\.task_id')} = '${taskId}' ` +
    `AND ${extractKey('gen_ai\\.request\\.model')} = '' GROUP BY serviceName, spanName LIMIT 50`;
}

/* ---------------- 凭证候选（设计 §2.1.4：共享优先 → 项目 AgentCore 实例回落，按 ak 去重） ---------------- */

interface CredsCandidate extends SlsCreds { source: 'shared' | 'instance' }

/** 胜出来源偏好（仅标识不缓存凭证值）；鉴权失败即失效 */
const credPref = new Map<number, { source: 'shared' | 'instance'; at: number }>();

async function resolveCredCandidates(projectId: number, acInstance?: string | null): Promise<CredsCandidate[]> {
  const cands: CredsCandidate[] = [];
  const shared = await resolveAliyunCredContext().catch(() => null);
  if (shared?.ak && shared?.sk) cands.push({ ak: shared.ak, sk: shared.sk, securityToken: shared.securityToken, source: 'shared' });
  try {
    // REQ-2026-1558（设计 §3.2 C15）：绑定实例优先（实例自有 → 共享回落）；未绑定 → 现状项目实例口径
    const ctx = acInstance
      ? await requireAgentcoreCreds(acInstance)
      : await requireProjectAgentCtx(projectId);
    // 按 ak 去重：实例解析内部「实例自有 → 共享回落」，与候选 1 同 ak 时跳过（避免同一凭证重复尝试）
    if (ctx.ak && ctx.sk && !cands.some(c => c.ak === ctx.ak)) {
      cands.push({ ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken, source: 'instance' });
    }
  } catch { /* 无实例上下文（未绑定/无凭证）：共享候选为唯一路径 */ }
  const pref = credPref.get(projectId);
  if (pref && Date.now() - pref.at < CRED_PREF_TTL_MS) {
    const i = cands.findIndex(c => c.source === pref.source);
    if (i > 0) cands.unshift(...cands.splice(i, 1));
  }
  return cands;
}

// REQ-2026-1558（设计 §4.6）：鉴权类失败判定移址 adapters/sls.ts isSlsAuthError（单一来源，口径逐字不变）

/* ---------------- 团队/workspace 解析（只读 project_agent_team，不解密 Matrix token，设计 §2.2.3） ---------------- */

interface TeamLoc { region: string; workspace_id: string; ac_instance: string | null }
interface TeamLocRow { region: string; workspace_id: string; instance: string }

/** REQ-2026-1558（设计 §3.2 C15）：行级绑定第一优先（不依赖团队行，团队行移除仍可采集）；
 *  legacy 链：行 team_id → 队列 team_id → team_name 唯一匹配（多候选跳过待核对，不猜）→ 首团队回落（仅未绑定旧数据）。
 *  原「team_name 优先 ORDER BY id 首行」同名误归属根因消除。 */
async function resolveTeamWorkspace(row: ExecRow): Promise<TeamLoc | null> {
  // ① 行级绑定（权威快照）
  if (row.workspace_id && row.region) {
    return { region: row.region, workspace_id: row.workspace_id, ac_instance: row.ac_instance };
  }
  // ② legacy：行 team_id → 团队行
  if (row.team_id) {
    const t = await queryOne<TeamLocRow>(
      'SELECT region, workspace_id, instance FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [row.project_id, row.team_id]);
    if (t) return { region: t.region, workspace_id: t.workspace_id, ac_instance: t.instance };
  }
  // ③ legacy：队列归属 team_id（REQ-2026-1545 口径）
  const q = await queryOne<{ team_id: string | null }>(
    'SELECT team_id FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2',
    [row.project_id, Number(row.requirement_id)]);
  if (q?.team_id) {
    const t = await queryOne<TeamLocRow>(
      'SELECT region, workspace_id, instance FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [row.project_id, q.team_id]);
    if (t) return { region: t.region, workspace_id: t.workspace_id, ac_instance: t.instance };
  }
  // ④ legacy：team_name 唯一匹配（项目内恰 1 行才用；多候选 → 跳过采集待核对，绝不按名称猜）
  if (row.team_name) {
    const candidates = await query<TeamLocRow>(
      'SELECT region, workspace_id, instance FROM project_agent_team WHERE project_id = $1 AND team_name = $2 ORDER BY id',
      [row.project_id, row.team_name]);
    if (candidates.length === 1) {
      const t = candidates[0];
      return { region: t.region, workspace_id: t.workspace_id, ac_instance: t.instance };
    }
    if (candidates.length > 1) {
      logThrottled('ambiguous-name', `用量归属同名团队多候选（${candidates.length} 行，taskId=${row.task_id}），跳过采集待核对（不猜测；回填脚本唯一性规则同源）`);
      return null;
    }
  }
  // ⑤ legacy：首团队回落（仅未绑定旧数据；待核对清单由回填脚本承接）
  const t = await queryOne<TeamLocRow>(
    'SELECT region, workspace_id, instance FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1',
    [row.project_id]);
  if (t) {
    logThrottled('legacy-fallback', `用量行未绑定环境，回落项目首团队采集（taskId=${row.task_id}；待核对，回填脚本将绑定存量）`);
    return { region: t.region, workspace_id: t.workspace_id, ac_instance: t.instance };
  }
  return null;
}

/* ---------------- model 元数据回落（设计 §1.5 第 4 级：GetManagedAgent，best-effort + 缓存） ---------------- */

const agentModelCache = new Map<string, { model: string | null; at: number }>();

async function agentMetaModel(region: string, workspaceId: string, agentId: string, creds: SlsCreds): Promise<string | null> {
  const hit = agentModelCache.get(agentId);
  if (hit && Date.now() - hit.at < CRED_PREF_TTL_MS) return hit.model;
  let model: string | null = null;
  try {
    const d = await getManagedAgent(region, workspaceId, agentId, creds.ak, creds.sk, creds.securityToken);
    model = d.model.modelName || null;
  } catch { /* 元数据不可得（非 managed/瞬态失败）→ 下一级 unknown，不阻塞 */ }
  agentModelCache.set(agentId, { model, at: Date.now() });
  return model;
}

/* ---------------- 数值解析与聚合合并 ---------------- */

interface ModelSum { in: number; out: number; cr: number; cnt: number; any: boolean }

function parseNum(v: string | undefined): { n: number; valid: boolean } {
  if (v === undefined || v === '' || v === 'null') return { n: 0, valid: false };
  const n = Number(v);
  return Number.isFinite(n) ? { n, valid: true } : { n: 0, valid: false };
}

function mergeSum(target: Map<string, ModelSum>, model: string, row: Record<string, string>): void {
  const cur = target.get(model) ?? { in: 0, out: 0, cr: 0, cnt: 0, any: false };
  const i = parseNum(row.in_sum), o = parseNum(row.out_sum), c = parseNum(row.cr_sum), cnt = parseNum(row.chat_cnt);
  cur.in += i.n; cur.out += o.n; cur.cr += c.n; cur.cnt += cnt.n;
  cur.any = cur.any || i.valid || o.valid || c.valid;
  target.set(model, cur);
}

/* ---------------- 采集例程（回填与稳态共用，D3「同一例程」；设计 §2.2.3） ---------------- */

/** 单行采集：任何异常 catch 于例程边界（标记尝试后返回），绝不外抛、绝不阻塞收敛。
 *  导出供自测探针注入验证（backend/probe-*.ts，gitignored）。 */
export async function collectTeamExecutionUsage(row: ExecRow): Promise<CollectOutcome> {
  const rowStart = Date.now();
  try {
    // 1) ULID 守卫：不合法 task_id 绝不插入查询语句
    if (!ULID_PATTERN.test(row.task_id)) {
      await markAttempt(row.id);
      return 'skipped';
    }
    // 2) 团队/workspace 解析
    const team = await resolveTeamWorkspace(row);
    if (!team) {
      logThrottled('no-team', `项目 ${row.project_id} 无已导入团队，跳过用量采集（taskId=${row.task_id}）`);
      await markAttempt(row.id);
      return 'skipped';
    }
    // 3) 凭证候选（REQ-2026-1558 C15：绑定实例优先）
    const cands = await resolveCredCandidates(row.project_id, team.ac_instance);
    if (!cands.length) {
      logThrottled('no-creds', '未配置平台共享阿里云凭证且项目无 AgentCore 实例凭证，用量采集跳过（不阻塞；配置后 6h 重试自愈）');
      await markAttempt(row.id);
      return 'skipped';
    }
    // 4) 逐候选尝试：仅鉴权/权限类失败切换下一候选
    let lastAuthErr: AdapterError | null = null;
    for (const cand of cands) {
      try {
        const outcome = await collectWithCreds(row, team, cand, rowStart);
        credPref.set(row.project_id, { source: cand.source, at: Date.now() });
        return outcome;
      } catch (e) {
        if (isSlsAuthError(e)) {
          credPref.delete(row.project_id);
          lastAuthErr = e as AdapterError;
          continue;
        }
        // 网络/5xx/限流/Incomplete/预算：不切换凭证，标记尝试 6h 后重试
        logThrottled('collect-fail', `用量采集失败（6h 后重试，不阻塞收敛）：${errMsg(e)}`);
        await markAttempt(row.id);
        return 'failed';
      }
    }
    // 全部候选鉴权失败：usage 保持 NULL，显式降级留痕（设计 §2.1.4：发布后权限首测失败上报口径）
    logThrottled('auth-fail', `SLS 读权限不足（全部凭证候选被拒，usage 保持 NULL 不造数；请为共享 AK 授予 log:GetLogStoreLogs/log:ListProject 或配置具备 SLS 读的实例凭证）：${lastAuthErr ? errMsg(lastAuthErr) : ''}`);
    await markAttempt(row.id);
    return 'failed';
  } catch (e) {
    // 例程边界兜底：任何未预期异常不外抛
    logThrottled('unexpected', `用量采集未预期异常（不阻塞）：${errMsg(e)}`);
    await markAttempt(row.id).catch(() => undefined);
    return 'failed';
  }
}

/** 单候选采集：project 解析 → 窗口分段 → S1 聚合（Complete 才累计）→ 空 model 桶回落 → 归一 → 守卫填充 */
async function collectWithCreds(
  row: ExecRow, team: TeamLoc, creds: CredsCandidate, rowStart: number,
): Promise<CollectOutcome> {
  const project = await resolveXtraceProject(team.workspace_id, team.region, creds);
  if (!project) {
    logThrottled('no-project', `workspace ${team.workspace_id} 未解析到 xtrace project，用量保持 NULL（不造数）`);
    await markAttempt(row.id);
    return 'empty';
  }

  // 窗口 [sent_at−1h, finished_at+1h]；sent_at 缺失防御回落 finished_at−24h（设计 §1.6）
  const finishedMs = Date.parse(row.finished_at);
  if (Number.isNaN(finishedMs)) { await markAttempt(row.id); return 'skipped'; }
  const sentMs = row.sent_at ? Date.parse(row.sent_at) : NaN;
  const startMs = (Number.isNaN(sentMs) ? finishedMs - 24 * 3_600_000 : sentMs) - WINDOW_MARGIN_S * 1000;
  const endMs = finishedMs + WINDOW_MARGIN_S * 1000;
  let from = Math.floor(startMs / 1000);
  const to = Math.ceil(endMs / 1000);
  if (to <= from) { await markAttempt(row.id); return 'skipped'; }

  // ≤48h 左闭右开分段；超 30 段预算跳过（不静默截断聚合）
  const segments: Array<{ from: number; to: number }> = [];
  while (from < to) {
    const segTo = Math.min(from + SEGMENT_SECONDS, to);
    segments.push({ from, to: segTo });
    from = segTo;
  }
  if (segments.length > MAX_SEGMENTS) {
    logThrottled('too-long', `执行窗口超分段预算（${segments.length} 段 > ${MAX_SEGMENTS}），用量保持 NULL（taskId=${row.task_id}）`);
    await markAttempt(row.id);
    return 'skipped';
  }

  const aggQuery = buildAggQuery(row.task_id);
  const merged = new Map<string, ModelSum>();
  for (const seg of segments) {
    if (Date.now() - rowStart > ROW_BUDGET_MS) throw new AdapterError('单行采集预算耗尽（120s），放弃本次尝试');
    // Incomplete 同段重试 ≤2 次；仍 Incomplete 放弃本次（不写部分聚合，设计 §1.7）
    let complete = false;
    for (let attempt = 0; attempt < 3 && !complete; attempt++) {
      const res = await slsGetLogsV2({
        project, region: team.region, logstore: LOGSTORE,
        from: seg.from, to: seg.to, query: aggQuery, timeoutMs: QUERY_TIMEOUT_MS,
      }, creds);
      if (res.progress === 'Complete') {
        for (const r of res.rows) mergeSum(merged, r.model ?? '', r);
        complete = true;
      }
    }
    if (!complete) throw new AdapterError('SLS 查询结果不完整（Incomplete），放弃本次采集尝试');
  }

  // 空 model 桶回落（设计 §1.5/§2.2.3 步骤 7）：S2 细分定位来源；
  // S2 仅 cnt（语句锁定）——全部空键 span 解析到同一 model 时整桶并入；多 model/无法解析时归 unknown 桶（不按 cnt 比例分摊，不造数）
  const emptyBucket = merged.get('');
  if (emptyBucket && emptyBucket.cnt > 0) {
    merged.delete('');
    const resolved = await resolveEmptyBucketModels(row, team, creds, emptyBucket);
    if (resolved.size === 1) {
      const [model] = [...resolved.keys()];
      const cur = merged.get(model) ?? { in: 0, out: 0, cr: 0, cnt: 0, any: false };
      cur.in += emptyBucket.in; cur.out += emptyBucket.out; cur.cr += emptyBucket.cr;
      cur.cnt += emptyBucket.cnt; cur.any = cur.any || emptyBucket.any;
      merged.set(model, cur);
    } else {
      merged.set('unknown', emptyBucket);
    }
  }

  // 归一为单兵对齐数组（六字段锁定；total=input+output 派生，实测恒等于 total_tokens；cached⊆input 不重复计总量）
  const items: ExecUsageItem[] = [...merged.entries()]
    .filter(([, s]) => s.any)   // 无任何有效数值不入数组（不造数）
    .map(([model, s]) => ({
      model: model || 'unknown',
      provider: PROVIDER,
      inputTokens: s.in,
      outputTokens: s.out,
      totalTokens: s.in + s.out,
      cachedInputTokens: s.cr,
    }))
    .sort((a, b) => (b.totalTokens ?? 0) - (a.totalTokens ?? 0)
      || String(a.model).localeCompare(String(b.model)));
  if (!items.length) {
    // 查询成功但零 span/全无数值 → 空结果不写（D2），仅标记尝试
    await markAttempt(row.id);
    return 'empty';
  }

  // 守卫填充 UPDATE（设计 §2.2.4 逐字）：只补空 + 终态守卫；SET 不含 outcome/finished_at
  const filled = await exec(
    'UPDATE requirement_execution SET usage = $1::jsonb, usage_collect_at = NOW(), updated_at = NOW() ' +
    "WHERE id = $2 AND channel = 'team' AND usage IS NULL AND outcome IN ('success','failed','cancelled')",
    [JSON.stringify(items), Number(row.id)]);
  if (filled > 0) {
    const total = items.reduce((s, it) => s + (it.totalTokens ?? 0), 0);
    console.log(`[usage-collect] 用量补采成功 taskId=${row.task_id} ΣtotalTokens=${total}（${items.length} 个模型，凭证来源=${creds.source}）`);
    return 'filled';
  }
  // 0 行 = 已被并发填充/行已删：幂等跳过
  return 'empty';
}

/** S2 细分 → 逐行 model 回落链：spanName 内嵌（chat <model>）→ serviceName 剥前缀 → GetManagedAgent 元数据 */
async function resolveEmptyBucketModels(
  row: ExecRow, team: TeamLoc, creds: CredsCandidate, bucket: ModelSum,
): Promise<Map<string, ModelSum>> {
  const out = new Map<string, ModelSum>();
  let res: { progress: string; rows: Array<Record<string, string>> };
  try {
    res = await slsGetLogsV2({
      project: await resolveXtraceProject(team.workspace_id, team.region, creds) ?? '',
      region: team.region, logstore: LOGSTORE,
      from: Math.floor((Date.parse(row.sent_at || row.finished_at) - WINDOW_MARGIN_S * 1000) / 1000),
      to: Math.ceil((Date.parse(row.finished_at) + WINDOW_MARGIN_S * 1000) / 1000),
      query: buildEmptyModelQuery(row.task_id), timeoutMs: QUERY_TIMEOUT_MS,
    }, creds);
  } catch {
    return out;   // S2 失败 → 整桶归 unknown（调用方处理），不阻塞
  }
  if (res.progress !== 'Complete') return out;
  for (const r of res.rows) {
    let model = '';
    const m = /^chat\s+(.+)$/.exec(r.spanName ?? '');
    if (m) model = m[1].trim();
    if (!model) {
      const agentId = (r.serviceName ?? '').replace(/^agentteams-worker-/, '');
      if (agentId) model = (await agentMetaModel(team.region, team.workspace_id, agentId, creds)) ?? '';
    }
    const key = model || 'unknown';
    const cur = out.get(key) ?? { in: 0, out: 0, cr: 0, cnt: 0, any: bucket.any };
    cur.cnt += parseNum(r.cnt).n;
    out.set(key, cur);
  }
  return out;
}

/* ---------------- 写入助手（设计 §2.2.4） ---------------- */

/** 标记尝试（空结果/失败/跳过，不写 usage）：usage IS NULL 守卫，显式 updated_at */
async function markAttempt(id: string): Promise<void> {
  await exec(
    'UPDATE requirement_execution SET usage_collect_at = NOW(), updated_at = NOW() WHERE id = $1 AND usage IS NULL',
    [Number(id)]).catch(() => undefined);
}

/** REQ-2026-1737（R4 契约 4，设计 §7.2）：用量稳态行级领取（条件 UPDATE + RETURNING，跨 Pod 互斥）。
 *  领取谓词 = 候选条件（EXEC_WHERE + 6h 退避，逐字）+ claim TTL（缺省 10min ≫ 单行预算 120s）：
 *  同一行全局至多一个 Pod 进入采集（SLS 外呼次数 = 单实例口径，AC4）；0 行 = 他 Pod 在途/已填充/退避中 → 跳过。
 *  usage_collect_at 语义零漂移：markAttempt 仍在采集结束后标记，6h 退避锚点不变。
 *  崩溃残留 claim → TTL 超龄后可重领（有界延迟，best-effort 数据接受，设计 §11.2 披露）。 */
async function claimUsageRow(id: string): Promise<boolean> {
  const n = await exec(
    `UPDATE requirement_execution SET usage_claim_at = NOW(), updated_at = NOW()
     WHERE id = $1 AND channel = 'team' AND usage IS NULL
       AND outcome IN ('success','failed','cancelled') AND finished_at IS NOT NULL
       AND finished_at <= NOW() - INTERVAL '60 minutes'
       AND (usage_collect_at IS NULL OR usage_collect_at <= NOW() - INTERVAL '6 hours')
       AND (usage_claim_at IS NULL OR usage_claim_at < NOW() - ($2::double precision * INTERVAL '1 millisecond'))
     RETURNING id`,
    [Number(id), config.usageClaimStaleMs]);
  return n > 0;
}

/* ---------------- 日志节流（中文，不含凭证） ---------------- */

const lastLogAt = new Map<string, number>();
function logThrottled(key: string, message: string): void {
  const now = Date.now();
  if (now - (lastLogAt.get(key) ?? 0) < LOG_THROTTLE_MS) return;
  lastLogAt.set(key, now);
  console.warn(`[usage-collect] ${message}`);
}
function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 200);
}

/* ---------------- 一次性回填（D3：启动触发 + app_setting 标记；设计 §2.2.6） ---------------- */

let backfillRunning = false;

/** REQ-2026-1737（R4 契约 4，设计 §7.3）：backfill 标记原子领取（app_setting 两相 marker）。
 *  ① 首启 INSERT ON CONFLICT DO NOTHING 竞争恰一胜者（三 Pod 同时启动只跑 1 次，AC4）；
 *  ② 未命中 → 读 marker：done/legacy（无 state 字段）→ 跳过（升级后零重跑）；
 *     running 且 startedAt 超龄（缺省 20min > 回填预算 15min）→ 条件 UPDATE stale 重领（崩溃自愈）。
 *  返回 true = 本进程取得运行权。off 回退档由调用方走原 check-then-set。 */
async function claimBackfillMarker(): Promise<boolean> {
  const runningValue = JSON.stringify({
    state: 'running', startedAt: new Date().toISOString(), ownerPod: getProcessIdentity().ownerPod,
  });
  const won = await exec(
    'INSERT INTO app_setting ("key", value) VALUES ($1, $2::jsonb) ' +
    'ON CONFLICT ("key") DO NOTHING RETURNING "key"',
    [BACKFILL_KEY, runningValue]);
  if (won > 0) return true;
  const marker = await queryOne<{ value: { state?: string; startedAt?: string } | null }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [BACKFILL_KEY]);
  const v = marker?.value;
  if (!v || typeof v !== 'object' || v.state !== 'running') return false; // done 或 legacy（无 state）→ 跳过
  const stale = await exec(
    `UPDATE app_setting SET value = $2::jsonb, updated_at = NOW()
     WHERE "key" = $1 AND value->>'state' = 'running' AND value->>'startedAt' IS NOT NULL
       AND (value->>'startedAt')::timestamptz < NOW() - ($3::double precision * INTERVAL '1 millisecond')
     RETURNING "key"`,
    [BACKFILL_KEY, runningValue, config.usageBackfillStaleMs]);
  return stale > 0; // 0 行 = 他 Pod 在途且未超龄（或刚收敛）→ 跳过
}

async function runBackfillOnce(): Promise<void> {
  if (config.crossPodGuards) {
    if (!(await claimBackfillMarker())) return; // 已执行过/他 Pod 在途：重启重放零副作用
  } else {
    // off 回退档：逐字现状 check-then-set
    const marker = await queryOne<{ value: unknown }>('SELECT value FROM app_setting WHERE "key" = $1', [BACKFILL_KEY]);
    if (marker) return;   // 已执行过：重启重放零副作用
  }
  backfillRunning = true;
  const startedAt = Date.now();
  const counts = { scanned: 0, filled: 0, empty: 0, failed: 0, skipped: 0 };
  try {
    for (;;) {
      if (stopped || Date.now() - startedAt > BACKFILL_BUDGET_MS) break;
      const rows = await query<ExecRow>(BACKFILL_SELECT);
      if (!rows.length) break;
      let processed = 0;
      for (const row of rows) {
        if (stopped || Date.now() - startedAt > BACKFILL_BUDGET_MS) break;
        // R4 on：逐行领取（与稳态同一 claimUsageRow）——stale 重领与旧进程残轮重叠时行级互斥兜底（双保险）；
        // 领取失败不计 scanned（设计 §7.2/§7.3）
        if (config.crossPodGuards && !(await claimUsageRow(row.id))) continue;
        processed++;
        counts.scanned++;
        const outcome = await collectTeamExecutionUsage(row);
        counts[outcome]++;
        await new Promise(r => setTimeout(r, BACKFILL_ROW_GAP_MS));
      }
      // 整批零领取（他 Pod 持有新鲜 claim 的崩溃残留窗口）：行间隔节流防热循环，TTL 超龄/预算耗尽自然退出
      if (!processed) await new Promise(r => setTimeout(r, BACKFILL_ROW_GAP_MS));
    }
  } finally {
    backfillRunning = false;
  }
  // 无论完成/预算耗尽均写标记：逐行失败由稳态 6h 重试自愈；预算耗尽剩余行 usage_collect_at NULL → 稳态下轮即 eligible
  // R4 on：两相 marker 终态 {state:'done',...}（legacy 无 state 按 done 兼容）；off 逐字原 value 形状
  const value = {
    ...(config.crossPodGuards ? { state: 'done' } : {}),
    doneAt: new Date().toISOString(), ...counts,
    note: 'REQ-2026-1546 启动一次性回填（同一采集例程；SLS 窗口外保持 NULL；失败行稳态 6h 重试自愈）',
  };
  await exec(
    'INSERT INTO app_setting ("key", value) VALUES ($1, $2::jsonb) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [BACKFILL_KEY, JSON.stringify(value)]).catch(() => undefined);
  console.log(`[usage-backfill] 一次性回填结束：扫描 ${counts.scanned} 行，填充 ${counts.filled}，空 ${counts.empty}，失败 ${counts.failed}，跳过 ${counts.skipped}（预算 15min；窗口外保持 NULL）`);
}

/* ---------------- 稳态 poller 与启停（独立 timer，既有节奏零改动；设计 §2.2.7） ---------------- */

let timer: NodeJS.Timeout | null = null;
let stopped = false;
let ticking = false;

async function tick(): Promise<void> {
  if (stopped || backfillRunning || ticking) return;   // 回填期间跳过，避免双处理
  ticking = true;
  try {
    const rows = await query<ExecRow>(STEADY_SELECT);
    for (const row of rows) {
      if (stopped) break;
      // R4 on：采集前逐行领取（候选扫描 STEADY_SELECT 逐字不动）；0 行 = 他 Pod 在途/已填充/退避中 → 跳过
      if (config.crossPodGuards && !(await claimUsageRow(row.id))) continue;
      await collectTeamExecutionUsage(row);   // 例程内部全 catch，绝不外抛
    }
  } catch (e) {
    console.error('[usage-collect] 轮询失败（不阻塞）：', errMsg(e));
  } finally {
    ticking = false;
  }
}

/** 启动（index.ts 接线）：fire-and-forget 一次性回填 + 5min 稳态 timer；不 await、不阻塞 listen */
export function startUsageCollector(): void {
  if (timer) return;
  stopped = false;
  void runBackfillOnce().catch(e => console.error('[usage-backfill] 启动回填失败（不阻塞启动）：', errMsg(e)));
  timer = setInterval(() => { void tick(); }, USAGE_POLL_MS);
  console.log('[usage-collect] 已启动：团队用量延迟补采（60min 延迟窗 / 5min 轮询批 5 / 6h 退避；启动一次性回填 best-effort，失败不阻塞收敛）');
}

/** 优雅停机（index.ts gracefulShutdown 接线）：清 timer + 置停止标志，在途行自然收敛 */
export function stopUsageCollector(): void {
  stopped = true;
  if (timer) { clearInterval(timer); timer = null; }
}