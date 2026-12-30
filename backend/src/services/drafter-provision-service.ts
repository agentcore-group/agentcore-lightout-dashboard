import { randomUUID } from 'node:crypto';
import { query, queryOne, exec, withAdvisoryLock } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';
import { AdapterError } from '../domain/ports';
import {
  listManagedAgents, getManagedAgent, createManagedAgent, deleteManagedAgent,
  listModelConnections, listModels, createModel,
  listCredentials, createCredential,
  listMcps, getMcp, probeMcpOrigin, createMcp, listWorkspaces, listServiceEndpoints,
  getAgentPrompt, replaceAgentInstruction, updateManagedAgentModel,
  type AgentcoreAgent, type AgentcoreModelConnection, type CreateManagedAgentBody, type ManagedAgentDetail,
} from '../adapters/agentcore';
import { resolveProjectAgentcoreRuntime, getSnapshot, syncAgentcoreAgentsForProject, type AgentcoreRuntime } from './sync-service';
import { getDrafterSetting, setDrafterAgentMapping } from './requirement-draft-service';
import { openYunxiaoCredential } from './yunxiao-credential-service';
import { buildDrafterInstruction, DRAFTER_INSTRUCTION_LITE, type DrafterRepoRef } from './drafter-templates';
// 项目上下文包 P2（设计 §3.8）：协作基座参数化——项目绑定仓库解析（best-effort，失败不阻塞创建）
import { resolveBoundRepos } from './code-index-service';

/**
 * drafter 一键创建编排（REQ-2026-1016，唯一契约 = docs/design/2026-12-10-req-2026-1016-drafter-workspace-provision.md §2/§3/§4/§6）。
 * 复用 AI 帮写异步范式：202 + provisionId + 内存态 Map + GET 轮询；零 DDL、零执行记录污染
 * （不写 agent_task / event_log / requirement_event，不调 recordEvent / addRequirementEvent）。
 * 幂等总原则：命名收编兜底一切（官方 clientToken 无幂等保证）——重启/重试/并发都先查约定名
 * hd-drafter，绝不重复创建云资源、不留孤儿；按 workspace 单飞（并发返回同一 provisionId）。
 * hybrid：模型连接+模型=硬前置（缺失结构化失败）；MCP/GIT_PAT=软前置（任一缺失/失败自动降级
 * lite 并记录 degradedReasons，UI 明确告知，不得静默）；软前置部分就绪整体降级（不做半套 MCP）。
 * 凭证纪律：PAT/apiKey/MCP 认证值仅内存流转；DTO/日志绝不携带凭证值。
 * REQ-2026-1560（契约 = docs/design/2026-12-18-req-2026-1560-drafter-endpoint-ready-wait.md）：
 * finalize 开头新增「等待服务端就绪」步骤——DEFAULT 端点 READY 滞后于 agent Running（实测时间差），
 * 等 READY+公网地址再同步快照，保证 success 即 AI 帮写可用；独立超时 3 分钟（TL 裁决），
 * 超时不推翻已创建事实：仍 success + notices 中文降级提示（additive 字段），快照同步照常。
 */

/** 固定约定名（幂等收编锚点，契约 §6.1）；与团队外既有 hd-ra 区分 */
export const DRAFTER_AGENT_NAME = 'hd-drafter';
/** 完整版必需的代码调查 MCP（部分就绪整体降级 lite，契约 §3.2） */
const REQUIRED_MCPS = ['create-repo', 'heideng-inspect'];
/** GIT_PAT 凭证约定名（先收编后创建，契约 §1.3） */
const CREDENTIAL_NAME = 'GIT_PAT';
/** 首选模型（提速初稿 2026-12-24：qwen3.8-flash 取代 qwen4-max，契约 = docs/design/2026-12-24-drafter-speedup-flash-instruction.md §2；
 *  平台模型清单实测 toolCall/vision/multiToolCall/streamToolCall 均支持；REQ-2026-1016 §3.3 选择规则其余不变） */
const PREFERRED_MODEL = 'qwen3.8-flash';
/** 部署等待：5s 间隔，上限 10 分钟（创建为异步部署，分钟级；超时收敛 error，重试收编不重复创建） */
const DEPLOY_POLL_MS = 5_000;
const DEPLOY_TIMEOUT_MS = 10 * 60 * 1000;
/** 端点就绪等待（REQ-2026-1560）：5s 间隔，独立上限 3 分钟（TL 裁决）；
 *  超时不推翻已创建事实——降级 notices 提示后仍 success（与部署等待的 error 语义不同） */
const ENDPOINT_POLL_MS = 5_000;
const ENDPOINT_READY_TIMEOUT_MS = 3 * 60 * 1000;
/** MCP 等待就绪：对齐 agent-mcp-service 先例（4s 间隔 / 120s 上限） */
const MCP_POLL_MS = 4_000;
const MCP_READY_TIMEOUT_MS = 120_000;
/** 终态记录保留 30 分钟；惰性清扫（不新增定时器，对既有 poller 节奏零影响） */
const PROVISION_TTL_MS = 30 * 60 * 1000;
/** Map 容量上限：超限按 createdAt 逐出最旧终态；running 永不逐出 */
const MAX_PROVISIONS = 200;

export type ProvisionErrorCode =
  | 'PROVISION_MODEL_MISSING' | 'PROVISION_NO_MODEL' | 'PROVISION_CREATE_FAILED'
  | 'PROVISION_DEPLOY_FAILED' | 'PROVISION_TIMEOUT' | 'PROVISION_SYNC_FAILED' | 'PROVISION_INTERNAL';

export type DegradedReasonCode =
  | 'MCP_UNAVAILABLE' | 'MCP_CREATE_FAILED' | 'CREDENTIAL_UNAVAILABLE' | 'CREDENTIAL_CREATE_FAILED';

type StepKey = 'adopt' | 'model' | 'mcp' | 'credential' | 'create' | 'deploy' | 'endpoint' | 'finalize';
type StepStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed';

interface ProvisionStep { key: StepKey; label: string; status: StepStatus; detail?: string }

interface ProvisionRecord {
  provisionId: string;
  projectId: number;
  instance: string;
  region: string;
  workspaceId: string;
  status: 'running' | 'success' | 'error';
  depth: 'full' | 'lite' | null;
  adopted: boolean;
  agentId: string | null;
  agentName: string;
  model: { connectionId: string; modelName: string } | null;
  degradedReasons: { code: DegradedReasonCode; detail: string }[];
  /** REQ-2026-1560（additive）：非致命提示（中文，纯内存零 DDL）；当前仅端点就绪等待超时降级时非空，空数组 = 无提示 */
  notices: string[];
  steps: ProvisionStep[];
  error: { code: ProvisionErrorCode; detail: string } | null;
  durationMs: number | null;
  createdAt: number;
  updatedAt: number;
}

/** provision DTO（契约 §4.3）：不含 ak/sk/apiKey/PAT/MCP 认证值；资源 id 为非密钥标识可回显 */
export interface ProvisionDto {
  provisionId: string;
  projectId: number;
  instance: string;
  region: string;
  workspaceId: string;
  status: 'running' | 'success' | 'error';
  depth: 'full' | 'lite' | null;
  adopted: boolean;
  agentId: string | null;
  agentName: string;
  model: { connectionId: string; modelName: string } | null;
  degradedReasons: { code: DegradedReasonCode; detail: string }[];
  /** REQ-2026-1560（additive）：非致命提示（中文，纯内存零 DDL）；当前仅端点就绪等待超时降级时非空，空数组 = 无提示 */
  notices: string[];
  steps: ProvisionStep[];
  error: { code: ProvisionErrorCode; detail: string } | null;
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
}

/** 服务内内存态：单进程 Map，重启即清空（GET 404 引导重试 → 重新 POST 命名收编，契约 §6.3） */
const provisions = new Map<string, ProvisionRecord>();
/** 按 workspace 单飞索引：wsKey → running provisionId（跨项目同 ws 也互斥——云资源按 ws 唯一） */
const runningByWs = new Map<string, string>();
/** 已报错的约定名 Failed 实例（wsKey → agentId）：首次遇到报错，重试时自动清理重建（契约 §6.3/§6.4） */
const failedReported = new Map<string, string>();

const STEP_LABELS: Array<{ key: StepKey; label: string }> = [
  { key: 'adopt', label: '收编预检' },
  { key: 'model', label: '模型前置' },
  { key: 'mcp', label: '代码调查 MCP' },
  { key: 'credential', label: 'GIT_PAT 凭证' },
  { key: 'create', label: '创建 Agent' },
  { key: 'deploy', label: '等待部署就绪' },
  { key: 'endpoint', label: '等待服务端就绪' },
  { key: 'finalize', label: '写映射并同步快照' },
];

function initialSteps(): ProvisionStep[] {
  return STEP_LABELS.map(s => ({ key: s.key, label: s.label, status: 'pending' as StepStatus }));
}

function wsKeyOf(rt: { instance: string; region: string; workspaceId: string }): string {
  return rt.instance + '/' + rt.region + '/' + rt.workspaceId;
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/** 惰性清扫：终态且超 TTL 的记录删除；now 可注入（探针拨钟验证用） */
export function sweepProvisions(now: number = Date.now()): void {
  for (const [id, r] of provisions) {
    if (r.status !== 'running' && now - r.updatedAt > PROVISION_TTL_MS) provisions.delete(id);
  }
}

function toDto(r: ProvisionRecord): ProvisionDto {
  return {
    provisionId: r.provisionId,
    projectId: r.projectId,
    instance: r.instance,
    region: r.region,
    workspaceId: r.workspaceId,
    status: r.status,
    depth: r.depth,
    adopted: r.adopted,
    agentId: r.agentId,
    agentName: r.agentName,
    model: r.model,
    degradedReasons: r.degradedReasons,
    notices: r.notices,
    steps: r.steps,
    error: r.error,
    durationMs: r.durationMs,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
  };
}

/* ---------- REQ-2026-1736（R3）：DB 权威状态（HD_ASYNC_STATE_DB=on；设计 §5.2） ----------
 * 受理 Pod 执行编排（云凭证仅内存），状态/步骤/结果/错误落 DB；任意副本可轮询。
 * 写点经 persistProvision 条件 UPDATE 全量落库（WHERE status='running'）；off 回退档 no-op 走纯内存。 */

interface ProvisionRow {
  provision_id: string; project_id: number; instance: string; region: string; workspace_id: string; ws_key: string;
  status: 'running' | 'success' | 'error'; depth: 'full' | 'lite' | null; adopted: boolean;
  agent_id: string | null; agent_name: string; model: { connectionId: string; modelName: string } | null;
  degraded_reasons: { code: DegradedReasonCode; detail: string }[]; notices: string[];
  steps: ProvisionStep[]; error: { code: ProvisionErrorCode; detail: string } | null;
  duration_ms: string | number | null; owner_pod: string | null; heartbeat_at: Date | null;
  created_at: Date; updated_at: Date;
}

function provisionRowToDto(row: ProvisionRow): ProvisionDto {
  return {
    provisionId: row.provision_id, projectId: Number(row.project_id), instance: row.instance,
    region: row.region, workspaceId: row.workspace_id, status: row.status, depth: row.depth,
    adopted: row.adopted, agentId: row.agent_id, agentName: row.agent_name, model: row.model,
    degradedReasons: row.degraded_reasons || [], notices: row.notices || [], steps: row.steps || [],
    error: row.error, durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** 写点全量落库（条件 UPDATE WHERE status='running'）。rowCount=0 ⇒ 已被恢复收敛 ⇒ 同步本地 status（不覆盖 DB 终态）。 */
async function persistProvision(r: ProvisionRecord): Promise<void> {
  if (!config.asyncStateDb) return;
  const rows = await query<{ status: string }>(
    `UPDATE drafter_provision SET status=$2, depth=$3, adopted=$4, agent_id=$5, agent_name=$6, model=$7::jsonb,
       degraded_reasons=$8::jsonb, notices=$9::jsonb, steps=$10::jsonb, error=$11::jsonb, duration_ms=$12, updated_at=NOW()
     WHERE provision_id=$1 AND status='running' RETURNING status`,
    [r.provisionId, r.status, r.depth, r.adopted, r.agentId, r.agentName,
      r.model ? JSON.stringify(r.model) : null, JSON.stringify(r.degradedReasons), JSON.stringify(r.notices),
      JSON.stringify(r.steps), r.error ? JSON.stringify(r.error) : null, r.durationMs]);
  if (rows.length === 0) {
    const cur = await queryOne<{ status: 'running' | 'success' | 'error' }>('SELECT status FROM drafter_provision WHERE provision_id=$1', [r.provisionId]);
    if (cur && cur.status !== 'running') r.status = cur.status;
  }
}

/** DB 惰性清扫：终态且超 TTL 的行删除；now 可注入。off no-op。 */
export async function sweepProvisionsDb(now: number = Date.now()): Promise<void> {
  if (!config.asyncStateDb) return;
  await exec(
    `DELETE FROM drafter_provision WHERE status <> 'running' AND updated_at < $1::timestamptz - make_interval(secs => $2)`,
    [new Date(now).toISOString(), PROVISION_TTL_MS / 1000]);
}

/** 重启/切换收敛（设计 §8.2）：running → error（PROVISION_INTERNAL 可重试中断文案，三态枚举不变），
 *  steps running 段→failed + duration_ms=已运行时长。条件 UPDATE 保证恰 1 次。off no-op；R2 off 降级保守收敛。 */
export async function recoverStaleDrafterProvisions(scope: RecoveryScope = 'stale'): Promise<number> {
  if (!config.asyncStateDb) return 0;
  const reasons = RECOVERY_REASONS.drafterProvision;
  let whereSql: string; let params: unknown[];
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    whereSql = "status = 'running' AND (owner_pod IS NULL OR owner_pod <> $1)";
    params = [getProcessIdentity().ownerPod];
  } else {
    const ctx = recoveryContext();
    params = [];
    whereSql = (scope === 'own' ? ownLeftoversWhere(ctx, 'status', 'running', params) : staleOwnerWhere(ctx, 'status', 'running', params)).sql;
  }
  const rows = await query<ProvisionRow>(`SELECT * FROM drafter_provision WHERE ${whereSql}`, params);
  let n = 0;
  for (const row of rows) {
    const detail = scope === 'own' ? reasons.drain : (row.owner_pod == null ? reasons.legacy : reasons.timeout);
    const steps = (row.steps || []).map(s => s.status === 'running' ? { ...s, status: 'failed' as StepStatus } : { ...s });
    const durationMs = Date.now() - new Date(row.created_at).getTime();
    n += await exec(
      `UPDATE drafter_provision SET status='error', error=$2::jsonb, steps=$3::jsonb, duration_ms=$4, updated_at=NOW()
       WHERE provision_id=$1 AND status='running'`,
      [row.provision_id, JSON.stringify({ code: 'PROVISION_INTERNAL', detail }), JSON.stringify(steps), durationMs]);
  }
  if (n > 0) console.info(`[recovery] drafter 一键创建收敛 ${n} 条为可重试中断（scope=${scope}）`);
  return n;
}

/** failedReported 外置（设计 §5.2）：ws 级 Failed 实例标记，跨 Pod 共享。off 走内存 Map。 */
async function failedReportedGet(wsKey: string): Promise<string | undefined> {
  if (!config.asyncStateDb) return failedReported.get(wsKey);
  const row = await queryOne<{ agent_id: string }>('SELECT agent_id FROM drafter_provision_failed WHERE ws_key=$1', [wsKey]);
  return row?.agent_id;
}
async function failedReportedSet(wsKey: string, agentId: string): Promise<void> {
  if (!config.asyncStateDb) { failedReported.set(wsKey, agentId); return; }
  await exec(
    `INSERT INTO drafter_provision_failed (ws_key, agent_id, updated_at) VALUES ($1,$2,NOW())
     ON CONFLICT (ws_key) DO UPDATE SET agent_id=EXCLUDED.agent_id, updated_at=NOW()`,
    [wsKey, agentId]);
}
async function failedReportedDelete(wsKey: string): Promise<void> {
  if (!config.asyncStateDb) { failedReported.delete(wsKey); return; }
  await exec('DELETE FROM drafter_provision_failed WHERE ws_key=$1', [wsKey]);
}

/** 编排内结构化失败（携带错误码，runProvision 兜底捕获收敛 error 终态） */
class ProvisionFail extends Error {
  constructor(readonly code: ProvisionErrorCode, message: string) {
    super(message);
    this.name = 'ProvisionFail';
  }
}

async function setStep(r: ProvisionRecord, key: StepKey, status: StepStatus, detail?: string): Promise<void> {
  const s = r.steps.find(x => x.key === key);
  if (s) { s.status = status; if (detail !== undefined) s.detail = detail; }
  r.updatedAt = Date.now();
  await persistProvision(r);
}

async function fail(r: ProvisionRecord, code: ProvisionErrorCode, detail: string): Promise<void> {
  r.status = 'error';
  r.error = { code, detail };
  r.durationMs = Date.now() - r.createdAt;
  r.updatedAt = Date.now();
  const running = r.steps.find(s => s.status === 'running');
  if (running) running.status = 'failed';
  runningByWs.delete(wsKeyOf(r));
  await persistProvision(r);
}

async function succeed(r: ProvisionRecord): Promise<void> {
  r.status = 'success';
  r.durationMs = Date.now() - r.createdAt;
  r.updatedAt = Date.now();
  runningByWs.delete(wsKeyOf(r));
  await persistProvision(r);
}

/** 发起一键创建：同步预检（fail-fast 4xx，不产生 provisionId）→ 单飞检查 → 内存落 running → 后台编排。
 *  预检：项目存在 + 已导入团队（resolveProjectAgentcoreRuntime 既有 422 消息，HD-WS-004 不放宽）。
 *  同 ws 已有 running → 202 + 同一 provisionId（reused:true，幂等友好，前端直接续轮询）。 */
export async function startProvision(projectId: number): Promise<{ provisionId: string; reused: boolean }> {
  const rt = await resolveProjectAgentcoreRuntime(projectId);
  const wsKey = wsKeyOf(rt);
  const now = Date.now();
  const record: ProvisionRecord = {
    provisionId: 'prov-' + randomUUID(),
    projectId,
    instance: rt.instance,
    region: rt.region,
    workspaceId: rt.workspaceId,
    status: 'running',
    depth: null,
    adopted: false,
    agentId: null,
    agentName: DRAFTER_AGENT_NAME,
    model: null,
    degradedReasons: [],
    notices: [],
    steps: initialSteps(),
    error: null,
    durationMs: null,
    createdAt: now,
    updatedAt: now,
  };

  // R3 on：跨 Pod 单飞（ws_key 部分唯一索引）+ 容量治理 + INSERT 临界区（advisory lock，设计 §5.2.3/§6）。
  // 同 ws 已有 running → 同一 provisionId（reused:true）；并发撞唯一索引（23505）→ 回读胜者 reused:true。
  if (config.asyncStateDb) {
    const reuse = await withAdvisoryLock('async-state:provision-capacity', async (): Promise<{ provisionId: string; reused: boolean } | null> => {
      await sweepProvisionsDb();
      const existing = await queryOne<{ provision_id: string }>(
        "SELECT provision_id FROM drafter_provision WHERE ws_key=$1 AND status='running'", [wsKey]);
      if (existing) return { provisionId: existing.provision_id, reused: true };
      const cnt = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM drafter_provision');
      if (Number(cnt!.n) >= MAX_PROVISIONS) {
        await exec(
          `DELETE FROM drafter_provision WHERE id IN (SELECT id FROM drafter_provision WHERE status<>'running' ORDER BY created_at ASC LIMIT $1)`,
          [Number(cnt!.n) - MAX_PROVISIONS + 1]);
        const cnt2 = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM drafter_provision');
        if (Number(cnt2!.n) >= MAX_PROVISIONS) throw new AdapterError('创建请求过多，请稍后重试');
      }
      try {
        await exec(
          `INSERT INTO drafter_provision (provision_id, project_id, instance, region, workspace_id, ws_key, status, agent_name, steps, owner_pod, heartbeat_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'running',$7,$8::jsonb,$9,NOW(),NOW(),NOW())`,
          [record.provisionId, projectId, rt.instance, rt.region, rt.workspaceId, wsKey, record.agentName, JSON.stringify(record.steps), getProcessIdentity().ownerPod]);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          const prior = await queryOne<{ provision_id: string }>(
            "SELECT provision_id FROM drafter_provision WHERE ws_key=$1 AND status='running'", [wsKey]);
          if (prior) return { provisionId: prior.provision_id, reused: true };
        }
        throw e;
      }
      return null;
    });
    if (reuse) return reuse;
    provisions.set(record.provisionId, record); // 本地执行上下文（DB 为权威状态）
    void runProvision(record, rt);
    return { provisionId: record.provisionId, reused: false };
  }

  // off 回退档：内存态单飞 + 容量（逐字现状）
  const existingId = runningByWs.get(wsKey);
  if (existingId) {
    const existing = provisions.get(existingId);
    if (existing && existing.status === 'running') return { provisionId: existingId, reused: true };
    runningByWs.delete(wsKey); // 索引残留（终态未清）自愈
  }
  sweepProvisions();
  if (provisions.size >= MAX_PROVISIONS) {
    const evictable = [...provisions.values()]
      .filter(r => r.status !== 'running')
      .sort((a, b) => a.createdAt - b.createdAt);
    while (provisions.size >= MAX_PROVISIONS && evictable.length) {
      provisions.delete(evictable.shift()!.provisionId);
    }
    if (provisions.size >= MAX_PROVISIONS) throw new AdapterError('创建请求过多，请稍后重试');
  }
  provisions.set(record.provisionId, record);
  runningByWs.set(wsKey, record.provisionId);
  // 后台执行，不阻塞 HTTP（runProvision 内部已兜住全部异常）
  void runProvision(record, rt);
  return { provisionId: record.provisionId, reused: false };
}

/** 轮询查询：不存在 / TTL 已清 → null（路由层 404 引导重试）。
 *  R3 on：读 DB 权威状态（任意副本可轮询，跨 Pod 不再误报 404；重启后在途行已收敛 error 终态，非 404）。
 *  off 回退档：读内存 Map（重启即清 → 404，逐字现状）。 */
export async function getProvisionDto(provisionId: string): Promise<ProvisionDto | null> {
  if (config.asyncStateDb) {
    await sweepProvisionsDb();
    const row = await queryOne<ProvisionRow>('SELECT * FROM drafter_provision WHERE provision_id=$1', [provisionId]);
    return row ? provisionRowToDto(row) : null;
  }
  sweepProvisions();
  const r = provisions.get(provisionId);
  return r ? toDto(r) : null;
}

/* ---------------- 编排状态机（契约 §2/§6.3） ---------------- */

/** 项目绑定仓库 → drafter 协作基座仓库引用（best-effort：解析失败/未绑定 → 空数组，模板走兜底文案；
 *  仅收 http(s) 地址，≤8 仓；创建与收编刷新共用同一口径） */
async function boundRepoRefs(projectId: number): Promise<DrafterRepoRef[]> {
  try {
    const bound = await resolveBoundRepos(projectId, { syncIfMissing: false });
    return bound
      .filter(b => /^https?:\/\//i.test(b.webUrl))
      .slice(0, 8)
      .map(b => {
        const base = b.webUrl.replace(/\/+$/, '');
        return { name: b.name, cloneUrl: base.endsWith('.git') ? base : base + '.git' };
      });
  } catch { return []; }
}

/** 全程兜底：任何异常收敛结构化 error 终态，绝不抛出、绝不留 running 孤儿 */
async function runProvision(r: ProvisionRecord, rt: AgentcoreRuntime): Promise<void> {
  const wsKey = wsKeyOf(rt);
  try {
    // 1) 收编预检：约定名精确匹配（大小写敏感），Deleted 不匹配；多命中取 createdAt 最早并注明
    await setStep(r, 'adopt', 'running');
    const agents = await listManagedAgents(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken);
    const hits = agents
      .filter(a => a.name === DRAFTER_AGENT_NAME && a.status !== 'Deleted')
      .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''));
    let target: AgentcoreAgent | null = hits[0] ?? null;
    if (hits.length > 1 && target) {
      await setStep(r, 'adopt', 'running', `约定名多命中（${hits.length}），收编最早创建实例`);
    }
    if (target && target.status === 'Failed') {
      if ((await failedReportedGet(wsKey)) === target.agentId) {
        // 重试：自动清理失败实例后重建（唯一自动删除的云资源，严格 name+Failed 双条件，契约 §6.4）
        await deleteManagedAgent(rt.region, rt.workspaceId, target.agentId, rt.ak, rt.sk, rt.securityToken);
        await failedReportedDelete(wsKey);
        await setStep(r, 'adopt', 'running', '发现失败实例，已自动清理，重新创建');
        target = null;
      } else {
        await failedReportedSet(wsKey, target.agentId);
        await fail(r, 'PROVISION_DEPLOY_FAILED', '起草 Agent 部署失败：既有约定名实例处于 Failed 状态；重试将自动清理失败实例并重建');
        return;
      }
    }

    if (target) {
      // 收编路径：Running → 直接 finalize；部署中（Creating/Updating 等）→ 等待后 finalize
      r.adopted = true;
      r.agentId = target.agentId;
      await setStep(r, 'adopt', 'done', `收编既有实例 ${target.agentId}（${target.status}）`);
      await setStep(r, 'model', 'skipped', '收编路径无需前置准备');
      await setStep(r, 'mcp', 'skipped', '收编路径无需前置准备');
      await setStep(r, 'credential', 'skipped', '收编路径无需前置准备');
      await setStep(r, 'create', 'skipped', '收编既有实例，未新建');
      // 提速初稿（契约 = docs/design/2026-12-24-drafter-speedup-flash-instruction.md §4，有意更新 REQ-2026-1016 收编语义）：
      // 收编路径核对指令/模型漂移并对齐——存量旧指令仍要求现场 clone（实测 22 轮/236s），不刷新则免 clone 注入不生效；
      // depth 沿用既有实例 description 标记（resolveDrafterDepth 同口径），收编路径不重跑 MCP/凭证前置
      const adoptDepth: 'full' | 'lite' = (target.description ?? '').trim().endsWith('：lite') ? 'lite' : 'full';
      const desiredInstruction = adoptDepth === 'full' ? buildDrafterInstruction(await boundRepoRefs(r.projectId)) : DRAFTER_INSTRUCTION_LITE;
      const curPrompt = await getAgentPrompt(rt.region, rt.workspaceId, target.agentId, rt.ak, rt.sk, rt.securityToken);
      const curDetail = await getManagedAgent(rt.region, rt.workspaceId, target.agentId, rt.ak, rt.sk, rt.securityToken);
      const instructionDrift = curPrompt.kind === 'managed' && curPrompt.instruction !== desiredInstruction;
      const modelDrift = curDetail.model.modelName !== PREFERRED_MODEL;
      if (instructionDrift || modelDrift) {
        await setStep(r, 'deploy', 'running', '既有实例指令/模型漂移，更新后重新部署');
        if (instructionDrift) {
          await replaceAgentInstruction(rt.region, rt.workspaceId, target.agentId, desiredInstruction, rt.ak, rt.sk, rt.securityToken);
        }
        if (modelDrift) {
          const conns = await listModelConnections(rt.region, rt.workspaceId, rt.ak, rt.sk, { includeModels: true }, rt.securityToken);
          const conn = conns.find(c => c.status === 'Active' && c.credentialConfigured && c.models.some(m => m.modelName === PREFERRED_MODEL));
          if (conn) {
            await updateManagedAgentModel(rt.region, rt.workspaceId, target.agentId, { modelConnectionId: conn.connectionId, modelName: PREFERRED_MODEL }, rt.ak, rt.sk, rt.securityToken);
          } else {
            // 首选模型无可用条目 → 保留原模型（不阻断收编；降级留痕 notices）
            r.notices.push(`首选模型 ${PREFERRED_MODEL} 在该工作空间无可用条目，保留原模型 ${curDetail.model.modelName}`);
          }
        }
        const detail = await waitDeploy(r, rt, target.agentId);
        await applyDetail(r, detail);
        await setStep(r, 'deploy', 'done');
      } else if (target.status === 'Running') {
        await applyDetail(r, curDetail);
        await setStep(r, 'deploy', 'skipped', '既有实例已 Running');
      } else {
        await setStep(r, 'deploy', 'running');
        const detail = await waitDeploy(r, rt, target.agentId);
        await applyDetail(r, detail);
        await setStep(r, 'deploy', 'done');
      }
      await finalize(r, rt);
      return;
    }

    await setStep(r, 'adopt', 'done', '无约定名实例，走创建路径');

    // 2) 硬前置：模型连接发现（Active + credentialConfigured；qwen 优先、createdAt 最早稳定序）
    await setStep(r, 'model', 'running');
    const conns = await listModelConnections(rt.region, rt.workspaceId, rt.ak, rt.sk, { includeModels: true }, rt.securityToken);
    const usable = conns
      .filter(c => c.status === 'Active' && c.credentialConfigured)
      .sort((a, b) => {
        const pq = (a.providerType === 'qwen' ? 0 : 1) - (b.providerType === 'qwen' ? 0 : 1);
        return pq !== 0 ? pq : (a.createdAt || '').localeCompare(b.createdAt || '');
      });
    if (!usable.length) {
      await fail(r, 'PROVISION_MODEL_MISSING', '目标工作空间没有可用的模型连接：请先在 AgentCore 控制台为该工作空间配置模型连接（需模型供应商 API Key），再重试一键创建');
      return;
    }
    const conn = usable[0];
    await setStep(r, 'model', 'done', `连接「${conn.name}」（${conn.providerType}）`);

    // 3) 软前置：MCP + GIT_PAT（任一缺失/失败 → 降级 lite；部分就绪整体降级，不做半套 MCP）
    await setStep(r, 'mcp', 'running');
    const mcpReady = await prepareMcps(r, rt);
    await setStep(r, 'mcp', mcpReady ? 'done' : 'skipped', mcpReady ? '两 MCP 就绪（复用或创建）' : '缺失/失败，降级基础版');
    await setStep(r, 'credential', 'running');
    const credentialId = await prepareCredential(r, rt);
    await setStep(r, 'credential', credentialId ? 'done' : 'skipped', credentialId ? 'GIT_PAT 就绪（复用或创建）' : '缺失/失败，降级基础版');
    const depth: 'full' | 'lite' = mcpReady && credentialId ? 'full' : 'lite';
    r.depth = depth;

    // 模型条目选择（按 depth，契约 §3.3；失败 PROVISION_NO_MODEL 由兜底收敛）
    const model = await selectModel(rt, conn, depth);
    r.model = model;

    // 4) CreateManagedAgent（契约 §3.4；受理即返回，异步部署）
    await setStep(r, 'create', 'running');
    // 项目上下文包 P2（设计 §3.8）：协作基座按项目绑定仓库动态生成 clone 地址（替换硬编码本产品仓库）
    const repoRefs = depth === 'full' ? await boundRepoRefs(r.projectId) : [];
    const wsInfo = (await listWorkspaces(rt.region, rt.ak, rt.sk, rt.securityToken)).find(w => w.wsId === rt.workspaceId);
    const body: CreateManagedAgentBody = {
      name: DRAFTER_AGENT_NAME,
      description: `lightout-dashboard AI 帮写起草（REQ-2026-1016 一键创建）：${depth}`,
      instruction: depth === 'full' ? buildDrafterInstruction(repoRefs) : DRAFTER_INSTRUCTION_LITE,
      model: { modelConnectionId: model.connectionId, modelName: model.modelName },
      harness: { type: 'qwenpaw' },
      accessMode: 'API_KEY',
      runtime: { compute: { computeClass: 'STANDARD' }, sessionPolicy: { type: 'AFFINITY' } },
      network: { accessInternet: { enabled: true }, accessVpc: { enabled: !!wsInfo?.vpcId } },
      ...(depth === 'full'
        ? {
            tools: REQUIRED_MCPS.map(name => ({ name, type: 'MCP' })),
            environment: { credentialReferences: [{ credentialId: credentialId! }] },
          }
        : {}),
    };
    let createdAgentId: string;
    try {
      const created = await createManagedAgent(rt.region, rt.workspaceId, body, rt.ak, rt.sk, rt.securityToken);
      createdAgentId = created.agentId;
    } catch (e) {
      // 并发创建撞名（单飞已排除，跨进程/重启窗口兜底）：回读收编（对齐 ensureWorkspaceMcp 先例）
      if (e instanceof AdapterError && /AlreadyExists|already exists/i.test(e.message)) {
        const again = (await listManagedAgents(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken))
          .filter(a => a.name === DRAFTER_AGENT_NAME && a.status !== 'Deleted')
          .sort((a, b) => (a.createdAt || '').localeCompare(b.createdAt || ''))[0];
        if (again) {
          r.adopted = true;
          r.agentId = again.agentId;
          await setStep(r, 'create', 'done', '撞名收编既有实例');
          await setStep(r, 'deploy', 'running');
          const detail = await waitDeploy(r, rt, again.agentId);
          await applyDetail(r, detail);
          await setStep(r, 'deploy', 'done');
          await finalize(r, rt);
          return;
        }
      }
      throw new ProvisionFail('PROVISION_CREATE_FAILED', e instanceof Error ? e.message : String(e));
    }
    if (!createdAgentId) throw new ProvisionFail('PROVISION_CREATE_FAILED', '创建受理未返回 agentId，请重试（重试将收编既有实例）');
    r.agentId = createdAgentId;
    await setStep(r, 'create', 'done');

    // 5) 等待部署就绪（Running + latestVersionStatus=succeeded；DEFAULT 端点由平台自动创建维护，调研 §1.2）
    await setStep(r, 'deploy', 'running');
    const detail = await waitDeploy(r, rt, createdAgentId);
    await applyDetail(r, detail);
    await setStep(r, 'deploy', 'done');

    // 6) 收尾：等端点就绪 + 写映射 + 快照同步（REQ-2026-1560：success 即 AI 帮写可用；超时降级 notices 不推翻创建事实）
    await finalize(r, rt);
  } catch (e) {
    if (e instanceof ProvisionFail) {
      // 自建实例部署失败也登记 Failed 标记：下一次重试 adopt 命中即自动清理重建（契约 §6.3/§6.4）
      if (e.code === 'PROVISION_DEPLOY_FAILED' && r.agentId) await failedReportedSet(wsKey, r.agentId);
      await fail(r, e.code, e.message);
    } else {
      await fail(r, 'PROVISION_INTERNAL', e instanceof Error ? e.message : String(e));
    }
  }
}

/** 收编/部署完成后回填 depth 与 model（depth 按实际挂载 MCP 判定：两 MCP 齐全=full，否则 lite） */
async function applyDetail(r: ProvisionRecord, detail: ManagedAgentDetail): Promise<void> {
  const names = new Set(detail.tools.filter(t => t.type === 'MCP').map(t => t.name));
  r.depth = REQUIRED_MCPS.every(n => names.has(n)) ? 'full' : 'lite';
  if (detail.model.modelConnectionId) {
    r.model = { connectionId: detail.model.modelConnectionId, modelName: detail.model.modelName };
  }
  await persistProvision(r);
}

/** 部署轮询：5s 间隔 / 10 分钟上限；Failed/failed → PROVISION_DEPLOY_FAILED；超时 → PROVISION_TIMEOUT
 *  （agent 可能仍在部署，重试经收编等待，不重复创建） */
async function waitDeploy(r: ProvisionRecord, rt: AgentcoreRuntime, agentId: string): Promise<ManagedAgentDetail> {
  const deadline = Date.now() + DEPLOY_TIMEOUT_MS;
  for (;;) {
    const detail = await getManagedAgent(rt.region, rt.workspaceId, agentId, rt.ak, rt.sk, rt.securityToken);
    if (detail.status === 'Running' && detail.latestVersionStatus === 'succeeded') return detail;
    if (detail.status === 'Failed' || detail.latestVersionStatus === 'failed') {
      throw new ProvisionFail('PROVISION_DEPLOY_FAILED',
        `起草 Agent 部署失败：${detail.statusReason || '未知原因'}；重试将自动清理失败实例并重建`);
    }
    if (Date.now() > deadline) {
      throw new ProvisionFail('PROVISION_TIMEOUT',
        '起草 Agent 部署超时（10 分钟）仍在进行：请稍后重试，系统将收编既有实例，不会重复创建');
    }
    await sleep(DEPLOY_POLL_MS);
  }
}

/** 端点就绪等待（REQ-2026-1560 方案 A）：轮询该 agent 的 DEFAULT 端点，直到 status=READY 且 internetUrl 非空。
 *  复用 listServiceEndpoints（与快照同源同口径）；5s 间隔 / 独立超时 3 分钟（TL 裁决，与部署等待互不共享 deadline）。
 *  成功条件与 locateEndpoint 可用口径对齐（READY + 公网地址）；DEFAULT 端点暂不存在视为未就绪继续轮询
 *  （平台随 agent 创建自动生成并维护，1016 契约 §1.2）。无提前失败分支：任何非就绪状态（含 FAILED）一律等满
 *  独立超时后降级——端点由平台维护可能自愈，提前判失败会推翻已创建事实。
 *  单轮调用异常容忍（best-effort，与快照切片 endpoints catch→[] 同精神）；函数永不抛出，
 *  超时返回 ready:false + 最后观察状态，由 finalize 降级 notices（仍 success，不新增错误码）。
 *  deps 仅供探针注入（短超时/桩序列，先例 sweepProvisions 拨钟）；生产调用恒用缺省值。
 *  export 仅为探针可达（先例 sweepProvisions 同范式）；生产调用方仅 finalize。 */
export async function waitEndpointReady(
  rt: AgentcoreRuntime, agentId: string,
  deps: { pollMs?: number; timeoutMs?: number; list?: typeof listServiceEndpoints } = {},
): Promise<{ ready: boolean; lastStatus: string }> {
  const pollMs = deps.pollMs ?? ENDPOINT_POLL_MS;
  const timeoutMs = deps.timeoutMs ?? ENDPOINT_READY_TIMEOUT_MS;
  const list = deps.list ?? listServiceEndpoints;
  const deadline = Date.now() + timeoutMs;
  let lastStatus = '无端点记录';
  for (;;) {
    try {
      const eps = await list(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken);
      const defaults = eps.filter(e => e.agentId === agentId && e.type === 'DEFAULT');
      if (defaults.some(e => e.status === 'READY' && e.internetUrl)) return { ready: true, lastStatus: 'READY' };
      if (defaults.length) {
        const ep = defaults[0];
        lastStatus = ep.status === 'READY' ? 'READY（无公网地址）' : (ep.status || '未知');
      }
    } catch { /* 单轮调用异常容忍：继续轮询至独立超时（网络抖动/上游瞬时错误不中断等待） */ }
    if (Date.now() > deadline) return { ready: false, lastStatus };
    await sleep(pollMs);
  }
}

/** 收尾（契约 §2-B6/§6.4；REQ-2026-1560：开头新增端点就绪等待）：先等 DEFAULT 端点 READY
 *  （独立超时 3 分钟，超时降级 notices 提示、不推翻已创建事实），再写映射后同步；
 *  同步失败重试一次，仍失败 → PROVISION_SYNC_FAILED（映射已在，重试收编路径重新同步）。成功 → success 终态。
 *  收编/创建/撞名收编全部收尾路径经同一入口，端点等待一处覆盖。 */
async function finalize(r: ProvisionRecord, rt: AgentcoreRuntime): Promise<void> {
  // REQ-2026-1560 方案 A：等端点 READY 再同步快照，保证 success 终态时 AI 帮写预检即可命中
  await setStep(r, 'endpoint', 'running');
  const ep = await waitEndpointReady(rt, r.agentId!);
  if (ep.ready) {
    await setStep(r, 'endpoint', 'done', 'DEFAULT 端点 READY（含公网地址）');
  } else {
    // 超时降级：不推翻已创建事实（仍 success），快照同步照常执行；剩余时间差由起草预检自动同步兜底（方案 B）
    r.notices.push(`等待服务端就绪超时（3 分钟）：起草 Agent 已创建成功，但 DEFAULT 端点尚未就绪（最后观察状态：${ep.lastStatus}）。AI 帮写预检会自动同步重试一次；若仍提示部署中，请稍后重试。`);
    await setStep(r, 'endpoint', 'done', '等待超时（3 分钟），端点仍未就绪：已降级为提示，不影响创建成功');
  }
  await setStep(r, 'finalize', 'running');
  await setDrafterAgentMapping(rt.workspaceId, r.agentId!);
  try {
    await syncAgentcoreAgentsForProject(r.projectId);
  } catch {
    try {
      await syncAgentcoreAgentsForProject(r.projectId);
    } catch {
      await fail(r, 'PROVISION_SYNC_FAILED', '起草 Agent 已创建，但快照同步失败：请重试一键创建（将直接收编）或在 Agent 管理页手动同步');
      return;
    }
  }
  await setStep(r, 'finalize', 'done');
  await succeed(r);
}

/* ---------------- 软前置准备（失败不抛出，降级 lite + degradedReasons，契约 §3.2/§3.5） ---------------- */

/** MCP 源配置参考 ws：实例快照中全局缺省 drafter 所在 ws（hd-ra 注册地）→ 快照 workspaces 首个回落 → 无则缺失 */
async function resolveReferenceWs(rt: AgentcoreRuntime): Promise<string | null> {
  const snap = await getSnapshot(rt.instance);
  const data = (snap?.data || {}) as {
    agents?: Array<{ agentId?: string; workspaceId?: string }>;
    workspaces?: Array<{ region?: string; workspaceId?: string }>;
  };
  const { agentId } = await getDrafterSetting();
  const hit = (data.agents || []).find(a => a.agentId === agentId && a.workspaceId);
  if (hit?.workspaceId) return hit.workspaceId;
  const ws0 = (data.workspaces || []).find(w => w.region === rt.region) ?? (data.workspaces || [])[0];
  return ws0?.workspaceId ?? null;
}

/** 两 MCP 就绪判定：目标 ws 复用（READY）→ 缺则源 ws getMcp 取地址+认证（仅内存）→ ProbeMcpOrigin
 *  预检（不可用降级跳过；FAILED → 降级）→ CreateMcp → 等 READY；撞名回读复用。
 *  任一缺失/失败 → false + degradedReasons（部分就绪整体降级，不做半套 MCP）。 */
async function prepareMcps(r: ProvisionRecord, rt: AgentcoreRuntime): Promise<boolean> {
  const mcps = await listMcps(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken);
  if (REQUIRED_MCPS.every(n => mcps.some(m => m.name === n && m.status === 'READY'))) return true;

  const refWs = await resolveReferenceWs(rt);
  if (!refWs || refWs === rt.workspaceId) {
    r.degradedReasons.push({ code: 'MCP_UNAVAILABLE', detail: '目标工作空间缺少代码调查所需的 MCP 服务，自动创建失败' });
    return false;
  }
  try {
    const refMcps = await listMcps(rt.region, refWs, rt.ak, rt.sk, rt.securityToken);
    for (const name of REQUIRED_MCPS) {
      if (mcps.some(m => m.name === name && m.status === 'READY')) continue;
      const src = refMcps.find(m => m.name === name);
      if (!src) throw new Error(`源工作空间未注册 ${name}`);
      const raw = await getMcp(rt.region, refWs, src.mcpServerId, rt.ak, rt.sk, rt.securityToken);
      const address = raw.mcp.addresses[0];
      if (!address) throw new Error(`${name} 源站地址为空`);
      const authHeaderName = raw.mcp.authHeaderName || 'Authorization';
      // 创建前探测源站（含鉴权与协议协商）；探测能力不可用降级跳过不阻塞；FAILED → 降级 lite
      let protocol = '';
      try {
        const probe = await probeMcpOrigin(rt.region, rt.workspaceId,
          { address, authHeaderName, authHeaderValue: raw.authValue }, rt.ak, rt.sk, rt.securityToken);
        if (probe.status === 'FAILED') throw new Error(`源站探测失败：${probe.error || '未知原因'}`);
        protocol = probe.protocol;
      } catch (e) {
        if (e instanceof Error && /源站探测失败/.test(e.message)) throw e;
        // ProbeNotEnabled / ProbeNetworkUnavailable / 超时等：探测不可用不阻塞创建（先例范式）
      }
      try {
        const created = await createMcp(rt.region, rt.workspaceId, {
          name, address, protocol, authHeaderName, authHeaderValue: raw.authValue,
          description: 'lightout-dashboard AI 帮写代码调查 MCP（REQ-2026-1016 一键创建）',
        }, rt.ak, rt.sk, rt.securityToken);
        await waitMcpReady(rt, created.mcpServerId);
      } catch (e) {
        // 并发创建撞名：回读复用
        if (e instanceof AdapterError && /AlreadyExists|already exists/i.test(e.message)) {
          const again = (await listMcps(rt.region, rt.workspaceId, rt.ak, rt.sk, rt.securityToken)).find(m => m.name === name);
          if (again) { await waitMcpReady(rt, again.mcpServerId); continue; }
        }
        throw e;
      }
    }
    return true;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const unavailable = /源工作空间未注册|源站地址为空/.test(msg);
    r.degradedReasons.push({
      code: unavailable ? 'MCP_UNAVAILABLE' : 'MCP_CREATE_FAILED',
      detail: unavailable
        ? '目标工作空间缺少代码调查所需的 MCP 服务，自动创建失败'
        : `代码调查 MCP 自动创建失败：${msg}`,
    });
    return false;
  }
}

/** MCP 等待就绪（对齐 agent-mcp-service waitMcpReady 先例：READY/FAILED/超时三态） */
async function waitMcpReady(rt: AgentcoreRuntime, mcpServerId: string): Promise<void> {
  const deadline = Date.now() + MCP_READY_TIMEOUT_MS;
  for (;;) {
    const { mcp } = await getMcp(rt.region, rt.workspaceId, mcpServerId, rt.ak, rt.sk, rt.securityToken);
    if (mcp.status === 'READY') return;
    if (mcp.status === 'FAILED') throw new Error(`MCP 服务「${mcp.name}」创建失败：${mcp.statusReason || '未知原因'}`);
    if (Date.now() > deadline) throw new Error(`MCP 服务「${mcp.name}」等待就绪超时（当前 ${mcp.status}）`);
    await sleep(MCP_POLL_MS);
  }
}

/** GIT_PAT：先 ListCredentials 收编既有 → 缺则平台共享云效凭证（openYunxiaoCredential，明文仅内存）
 *  → CreateCredential(apiKey)。未配置/不可解密 → CREDENTIAL_UNAVAILABLE；创建失败 → CREDENTIAL_CREATE_FAILED。 */
async function prepareCredential(r: ProvisionRecord, rt: AgentcoreRuntime): Promise<string | null> {
  try {
    const creds = await listCredentials(rt.region, rt.workspaceId, rt.ak, rt.sk, { name: CREDENTIAL_NAME }, rt.securityToken);
    const existing = creds.find(c => c.name === CREDENTIAL_NAME);
    if (existing) return existing.credentialId;
    const yx = await openYunxiaoCredential();
    if (!yx?.pat) {
      r.degradedReasons.push({ code: 'CREDENTIAL_UNAVAILABLE', detail: '缺少 GIT_PAT 凭证：平台未配置共享云效凭证或不可解密' });
      return null;
    }
    const created = await createCredential(rt.region, rt.workspaceId, {
      name: CREDENTIAL_NAME,
      apiKey: yx.pat,
      description: 'lightout-dashboard AI 帮写 git 只读调查凭证（REQ-2026-1016 一键创建，复用平台共享云效 PAT）',
    }, rt.ak, rt.sk, rt.securityToken);
    if (!created.credentialId) throw new Error('凭证创建受理未返回 credentialId');
    return created.credentialId;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    // openYunxiaoCredential 解密失败抛既有 AdapterError（用户可操作消息）→ 归 CREDENTIAL_UNAVAILABLE
    const unavailable = e instanceof AdapterError && /无法解密|重新保存/.test(msg);
    r.degradedReasons.push({
      code: unavailable ? 'CREDENTIAL_UNAVAILABLE' : 'CREDENTIAL_CREATE_FAILED',
      detail: unavailable
        ? '缺少 GIT_PAT 凭证：平台未配置共享云效凭证或不可解密'
        : `GIT_PAT 凭证自动创建失败：${msg}`,
    });
    return null;
  }
}

/** 模型条目选择（契约 §3.3，确定性稳定序）：PREFERRED_MODEL（qwen3.8-flash）优先 → full 取首个 toolCall / lite 取首个 →
 *  连接下无模型且 qwen 供应商 → CreateModel 自动注册 → 其余 PROVISION_NO_MODEL */
async function selectModel(
  rt: AgentcoreRuntime, conn: AgentcoreModelConnection, depth: 'full' | 'lite',
): Promise<{ connectionId: string; modelName: string }> {
  const models = conn.models.length ? conn.models : await listModels(rt.region, rt.workspaceId, rt.ak, rt.sk, conn.connectionId, rt.securityToken);
  const preferred = models.find(m => m.modelName === PREFERRED_MODEL);
  if (preferred) return { connectionId: conn.connectionId, modelName: preferred.modelName };
  if (depth === 'full') {
    const toolCall = models.find(m => m.capabilities.toolCall === true);
    if (toolCall) return { connectionId: conn.connectionId, modelName: toolCall.modelName };
  } else if (models.length) {
    return { connectionId: conn.connectionId, modelName: models[0].modelName };
  }
  if (!models.length && conn.providerType === 'qwen') {
    await createModel(rt.region, rt.workspaceId, {
      connectionId: conn.connectionId, modelName: PREFERRED_MODEL, capabilities: { toolCall: true },
    }, rt.ak, rt.sk, rt.securityToken);
    return { connectionId: conn.connectionId, modelName: PREFERRED_MODEL };
  }
  throw new ProvisionFail('PROVISION_NO_MODEL', `模型连接下没有可用模型：请在控制台为该连接接入模型（建议 ${PREFERRED_MODEL}），再重试`);
}