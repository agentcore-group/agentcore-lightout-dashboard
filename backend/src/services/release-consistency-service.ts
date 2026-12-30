import { config } from '../config';
import { AdapterError } from '../domain/ports';
import {
  getRegionCommitCompare, getRegionPipelineRun, listRegionPipelineRuns, regionCommitExists, type YunxiaoConn,
} from '../adapters/yunxiao';
import { ensureAskpassScript, lsRemoteHead } from '../adapters/code-source-git';
import { cloneUrl, gitAuthFor, resolveBoundRepos, type BoundRepo } from './code-index-service';
import { getEnvVersions, type EnvVersionsResult } from './env-version-service';
import { resolveCicdRefKeys } from './stats-service';
import { getSnapshot } from './sync-service';
import { requireYunxiao } from './yunxiao-credential-service';
import { queryOne } from '../db/pool';

/** REQ-2026-1685：项目级发布一致性（只读三方比对）。
 *  设计基准：docs/design/2026-12-21-req-2026-1685-release-consistency.md（§3 契约冻结，字段唯一事实源）。
 *  目标提交 T（main HEAD，ls-remote live → 索引兜底）× 制品提交 A（绑定 flow 流水线最近 SUCCESS 运行，
 *  params CI_COMMIT_SHA 族主路径 + sources 防御兜底）× 环境提交 E（getEnvVersions self/peer，/version 同源）。
 *  判级：一致 consistent / 滞后 behind / 回滚或分叉 diverged / 未知 unknown；祖先不可判一律「未知」+中文原因。
 *  硬约束：全链路只读（不触发流水线、不部署、零 DDL、零落库，缓存仅内存）；
 *  对端不可达 / 制品降级 / 单仓库失败不阻断 self 与其它仓库；/version 与 /api/env-versions 响应体逐字不变。 */

/* ---------- DTO（设计 §3.2 冻结契约：可空字段显式 null，禁止省略；不输出 diff 内容/敏感字段） ---------- */

export type ConsistencyGrade = 'consistent' | 'behind' | 'diverged' | 'unknown';
export type ArtifactStatus = 'ok' | 'no-success-run' | 'no-pipeline' | 'unknown';
type EnvName = 'integration' | 'verification';

/** 环境槽位：self=本 BFF 部署环境；peer=对端。不可达/未注入时 commitSha=null + 中文 detail */
export interface EnvSlot {
  role: 'self' | 'peer';
  reachable: boolean;
  env: string | null;
  region: string | null;
  version: string | null;
  commitSha: string | null;
  detail: string | null;
}

/** 单环境判级（契约仅 grade+reason 两字段） */
export interface EnvVerdict { grade: ConsistencyGrade; reason: string | null }

export interface RepoConsistencyRow {
  provider: string;
  repoId: string;
  name: string;
  webUrl: string | null;
  defaultBranch: string | null;
  target: { commitSha: string | null; branch: string; source: 'live' | 'indexed' | null; reason: string | null };
  artifact: {
    status: ArtifactStatus; commitSha: string | null; pipelineId: number | null; pipelineName: string | null;
    instance: string | null; pipelineRunId: number | null; runEndTime: string | null; reason: string | null;
  };
  envs: Record<EnvName, EnvVerdict>;
  grade: ConsistencyGrade;
  reason: string | null;
}

export interface ReleaseConsistencyDto {
  ok: true;
  projectId: number;
  sampledAt: string;
  note: string | null;
  environments: Record<EnvName, EnvSlot>;
  repos: RepoConsistencyRow[];
}

/* ---------- 常量与文案（设计 §3.1/§4.2/§4.4 冻结口径） ---------- */

const CACHE_TTL_MS = 30_000;                 // §3.1：30s TTL
const CACHE_MAX = 100;                       // §3.1：上限 100 条 FIFO（镜像 sync-service 运行日志缓存范式）
const REPO_BUDGET_MS = 25_000;               // §3.1：按仓库 25s 预算
const TIMEOUT_REASON = '查询超时（25 秒预算），请稍后重试';
const TARGET_MISSING_REASON = '目标提交不可得（远端与索引均失败），无法判定';
const INDEXED_REASON = '实时获取失败，引用最近索引提交（可能滞后）';
const NO_PIPELINE_REASON = '项目未绑定流水线';
const NO_SUCCESS_REASON = '最近运行记录中无成功运行，不虚构制品提交';
const NO_COMMIT_REASON = '运行详情未携带可识别的制品提交（sources/params 缺失）';
const UNATTRIBUTED_REASON = '绑定流水线的制品提交无法归属到该仓库';
const JENKINS_REASON = 'Jenkins 流水线暂不支持制品提交提取';
const CODEARTS_ARTIFACT_REASON = 'CodeArts 流水线暂不支持制品提交提取（发布一致性后续迭代）';
const GITLAB_ARTIFACT_REASON = 'GitLab 仓库暂不支持制品提交归属（存在性守卫仅适用云效 Codeup 仓库）';
const GITLAB_ENV_REASON = 'GitLab 仓库暂不支持祖先判定（提交比较接口仅适用云效 Codeup 仓库）';
const CODEARTS_ENV_REASON = 'CodeArts 仓库暂不支持祖先判定（发布一致性后续迭代）';
const COMPARE_FAIL_REASON = '祖先关系判定失败（提交比较接口不可用或超时）';
const SHA_MISSING_DETAIL = '环境 COMMIT_SHA 未注入（unknown），无法判定';
const DEPLOY_ENV_MISSING_DETAIL = '当前部署环境标识缺失（DEPLOY_ENV 未注入），无法归属环境';
const ENV_LABEL: Record<EnvName, string> = { integration: '集成环境', verification: '验证环境' };
const GRADE_RANK: Record<ConsistencyGrade, number> = { consistent: 0, unknown: 1, behind: 2, diverged: 3 };

/** 40 位小写 hex 且非全 0（§4.1-1 格式守卫；短 SHA/'unknown'/脏值 → null，绝不虚构） */
function validSha(v: unknown): string | null {
  const s = String(v ?? '');
  return /^[0-9a-f]{40}$/.test(s) && !/^0{40}$/.test(s) ? s : null;
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Codeup 数字 id（存在性守卫/compare 用）；GitLab 或非法 id → null（降级未知，不臆造） */
function codeupNumericId(repo: BoundRepo): number | null {
  if (repo.kind !== 'codeup' || !repo.repoId.startsWith('cd-')) return null;
  const n = Number(repo.repoId.slice(3));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/* ---------- 30s 内存缓存 + 在途去重（§3.1：只缓存 ok:true；命中返回缓存 sampledAt；不落库） ---------- */

const cache = new Map<string, { at: number; dto: ReleaseConsistencyDto }>();
const inflight = new Map<number, Promise<ReleaseConsistencyDto>>();

function cacheGet(key: string): ReleaseConsistencyDto | null {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > CACHE_TTL_MS) {
    cache.delete(key);
    return null;
  }
  return hit.dto;
}

function cacheSet(key: string, dto: ReleaseConsistencyDto): void {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), dto });
}

/** 入口：refresh=true 绕过缓存读取（仍写缓存）；同项目在途请求共享同一次采样（防抖）。
 *  上游失败一律在采样内部降级为 200 包络；仅系统性意外错误（如 DB 不可达）向上抛 → 全局 500。 */
export async function getReleaseConsistency(projectId: number, refresh = false): Promise<ReleaseConsistencyDto> {
  const key = `rc:p${projectId}`;
  if (!refresh) {
    const hit = cacheGet(key);
    if (hit) return hit;
  }
  const existing = inflight.get(projectId);
  if (existing) return existing;
  const p = sample(projectId)
    .then(dto => { cacheSet(key, dto); return dto; })
    .finally(() => { inflight.delete(projectId); });
  inflight.set(projectId, p);
  return p;
}

/* ---------- 环境槽位（§2.4：getEnvVersions 零改动复用；DEPLOY_ENV 缺失 → 两槽不可归属） ---------- */

function buildEnvSlots(ev: EnvVersionsResult): Record<EnvName, EnvSlot> {
  const selfEnv = ev.self.env;
  if (selfEnv !== 'integration' && selfEnv !== 'verification') {
    // DEPLOY_ENV 未注入：无法归属环境，两槽均不可达语义 + 中文 detail（§4.4 行 12）
    const slot = (): EnvSlot => ({
      role: 'peer', reachable: false, env: null, region: null, version: null, commitSha: null,
      detail: DEPLOY_ENV_MISSING_DETAIL,
    });
    return { integration: slot(), verification: slot() };
  }
  const selfSha = validSha(ev.self.commitSha);
  const selfSlot: EnvSlot = {
    role: 'self', reachable: true, env: ev.self.env, region: ev.self.region, version: ev.self.version,
    commitSha: selfSha, detail: selfSha ? null : SHA_MISSING_DETAIL,
  };
  let peerSlot: EnvSlot;
  if (ev.peer.reachable && ev.peer.version) {
    const sha = validSha(ev.peer.version.commitSha);
    peerSlot = {
      role: 'peer', reachable: true, env: ev.peer.version.env, region: ev.peer.version.region,
      version: ev.peer.version.version, commitSha: sha, detail: sha ? null : SHA_MISSING_DETAIL,
    };
  } else {
    peerSlot = {
      role: 'peer', reachable: false, env: ev.peer.env, region: null, version: null, commitSha: null,
      detail: `对端环境不可达（${ev.peer.detail ?? '未知原因'}）`,
    };
  }
  return selfEnv === 'integration'
    ? { integration: selfSlot, verification: peerSlot }
    : { integration: peerSlot, verification: selfSlot };
}

/* ---------- 请求级共享上下文（凭证/存在性守卫缓存：归属与祖先判定复用同一 (repo,sha) 结果，§4.1-2） ---------- */

type YxCtx = YunxiaoConn; // REQ-2026-1696：数据面上下文统一为 YunxiaoConn（中心版携带 orgId）

interface RequestCtx {
  sourceKind: 'flow' | 'jenkins' | null;
  cicdProvider: string;
  pipelineIds: number[];
  nameMap: Map<number, string>;
  askpass: string;
  ctxFor: (provider: string) => Promise<YxCtx>;
  exists: (provider: string, numericId: number, sha: string) => Promise<boolean>;
}

function makeRequestCtx(sourceKind: 'flow' | 'jenkins' | null, cicdProvider: string, pipelineIds: number[],
  nameMap: Map<number, string>, askpass: string): RequestCtx {
  const ctxCache = new Map<string, Promise<YxCtx>>();
  const ctxFor = (provider: string): Promise<YxCtx> => {
    let p = ctxCache.get(provider);
    if (!p) {
      p = requireYunxiao(provider);
      ctxCache.set(provider, p);
    }
    return p;
  };
  const guardCache = new Map<string, Promise<boolean>>();
  const exists = (provider: string, numericId: number, sha: string): Promise<boolean> => {
    const key = `${provider}|${numericId}|${sha}`;
    let p = guardCache.get(key);
    if (!p) {
      // 守卫调用异常（404/超时/权限）→ false（「不存在或不可确认」），绝不把空集当祖先证明（E6）
      p = ctxFor(provider).then(ctx => regionCommitExists(ctx, numericId, sha)).catch(() => false);
      guardCache.set(key, p);
    }
    return p;
  };
  return { sourceKind, cicdProvider, pipelineIds, nameMap, askpass, ctxFor, exists };
}

/* ---------- 目标提交 T（§2.1：ls-remote live → project_code_repo.head_sha 索引兜底 → null） ---------- */

async function fillTarget(projectId: number, repo: BoundRepo, row: RepoConsistencyRow, askpass: string): Promise<void> {
  const branch = repo.defaultBranch || 'main';
  try {
    const auth = await gitAuthFor(repo);
    const sha = await lsRemoteHead(cloneUrl(repo, auth), branch, {
      cwd: config.codegraphWorkspaceDir, auth, askpass, timeoutMs: 15_000,
    });
    if (!validSha(sha)) throw new AdapterError(`git ls-remote 返回无效提交号：${sha}`);
    row.target = { commitSha: sha, branch, source: 'live', reason: null };
  } catch (e) {
    const msg = errMsg(e);
    const indexed = await queryOne<{ head_sha: string | null }>(
      'SELECT head_sha FROM project_code_repo WHERE project_id = $1 AND provider = $2 AND repo_id = $3',
      [projectId, repo.provider, repo.repoId],
    ).catch(() => null);
    const sha = validSha(indexed?.head_sha);
    row.target = sha
      ? { commitSha: sha, branch, source: 'indexed', reason: INDEXED_REASON }
      : { commitSha: null, branch, source: null, reason: `目标提交不可得（远端与索引均失败）：${msg}` };
  }
}

/* ---------- 制品提交 A（§2.2/§4.5：最近 SUCCESS 运行；单页窗口口径；存在性归属，多命中取最新） ---------- */

interface ArtifactCandidate {
  sha: string; pipelineId: number; pipelineRunId: number;
  runEndTime: string | null; startTime: string | null;
}

function runTs(r: { startTime: string; endTime: string }): number {
  return Date.parse(r.startTime || r.endTime || '') || 0;
}

async function fillArtifact(repo: BoundRepo, row: RepoConsistencyRow, rc: RequestCtx): Promise<void> {
  const a = row.artifact;
  if (rc.cicdProvider.startsWith('codearts')) { a.status = 'unknown'; a.reason = CODEARTS_ARTIFACT_REASON; return; }
  if (rc.sourceKind === 'jenkins') { a.status = 'unknown'; a.reason = JENKINS_REASON; return; }
  if (rc.sourceKind !== 'flow' || rc.pipelineIds.length === 0) { a.status = 'no-pipeline'; a.reason = NO_PIPELINE_REASON; return; }
  a.instance = rc.cicdProvider;
  const numericId = codeupNumericId(repo);
  if (numericId === null) { a.status = 'unknown'; a.reason = GITLAB_ARTIFACT_REASON; return; }
  let flow: YxCtx;
  try { flow = await rc.ctxFor(rc.cicdProvider); } catch (e) { a.status = 'unknown'; a.reason = errMsg(e); return; }

  // 每条绑定流水线取最近一次 SUCCESS 运行（runs 单页窗口，最新优先；§4.5 口径如实声明）。
  // 单条流水线失败不阻断其它流水线（allSettled 隔离）。
  const settled = await Promise.allSettled(rc.pipelineIds.map(async pid => {
    const runs = await listRegionPipelineRuns(flow, pid);
    const success = runs.filter(r => /^success$/i.test(r.status));
    if (!success.length) return { kind: 'no-success' as const };
    const latest = success.slice().sort((x, y) => runTs(y) - runTs(x))[0];
    const detail = await getRegionPipelineRun(flow, pid, latest.pipelineRunId);
    if (!detail.sourceCommit) return { kind: 'no-commit' as const };
    const cand: ArtifactCandidate = {
      sha: detail.sourceCommit, pipelineId: pid, pipelineRunId: latest.pipelineRunId,
      runEndTime: latest.endTime || null, startTime: latest.startTime || null,
    };
    return { kind: 'candidate' as const, cand };
  }));

  const candidates: ArtifactCandidate[] = [];
  const errors: string[] = [];
  let sawNoCommit = false;
  for (const s of settled) {
    if (s.status === 'rejected') { errors.push(errMsg(s.reason)); continue; }
    if (s.value.kind === 'candidate') candidates.push(s.value.cand);
    else if (s.value.kind === 'no-commit') sawNoCommit = true;
  }

  if (candidates.length) {
    // 归属：制品提交须在该仓库存在（存在性守卫与祖先判定共享请求级缓存）；多命中取 runEndTime 最新
    const uniqueShas = [...new Set(candidates.map(c => c.sha))];
    const hits = await Promise.all(uniqueShas.map(async sha => ({ sha, ok: await rc.exists(repo.provider, numericId, sha) })));
    const okShas = new Set(hits.filter(h => h.ok).map(h => h.sha));
    const attributable = candidates.filter(c => okShas.has(c.sha));
    if (attributable.length) {
      attributable.sort((x, y) => {
        const tx = Date.parse(x.runEndTime || x.startTime || '') || 0;
        const ty = Date.parse(y.runEndTime || y.startTime || '') || 0;
        return ty - tx || y.pipelineRunId - x.pipelineRunId;
      });
      const best = attributable[0];
      a.status = 'ok';
      a.commitSha = best.sha;
      a.pipelineId = best.pipelineId;
      a.pipelineName = rc.nameMap.get(best.pipelineId) || null;
      a.pipelineRunId = best.pipelineRunId;
      a.runEndTime = best.runEndTime;
      a.reason = null;
      return;
    }
    a.status = 'unknown'; a.reason = UNATTRIBUTED_REASON; return;
  }
  if (errors.length === rc.pipelineIds.length) { a.status = 'unknown'; a.reason = errors[0]; return; }
  if (sawNoCommit) { a.status = 'unknown'; a.reason = NO_COMMIT_REASON; return; }
  a.status = 'no-success-run'; a.reason = NO_SUCCESS_REASON;
}

/* ---------- 环境判级 E vs T（§4.1/§4.2：格式守卫 → 存在性守卫 → 双向 compare；E==T 短路） ---------- */

async function judgeEnv(envName: EnvName, T: string | null, slot: EnvSlot, repo: BoundRepo,
  numericId: number | null, rc: RequestCtx): Promise<EnvVerdict> {
  const label = ENV_LABEL[envName];
  const E = slot.commitSha;
  if (!E) {
    // 透传环境槽位中文 detail（§4.2；已含「无法判定」则不重复追加）
    const d = slot.detail ?? '环境提交不可得';
    return { grade: 'unknown', reason: d.endsWith('无法判定') ? d : `${d}，无法判定` };
  }
  if (!T) return { grade: 'unknown', reason: TARGET_MISSING_REASON };
  if (E === T) return { grade: 'consistent', reason: null };   // §4.1-3 短路：无需 compare/守卫
  if (numericId === null) {
    return { grade: 'unknown', reason: repo.kind === 'codearts' ? CODEARTS_ENV_REASON : GITLAB_ENV_REASON };
  }
  let ctx: YxCtx;
  try { ctx = await rc.ctxFor(repo.provider); } catch (e) { return { grade: 'unknown', reason: `${errMsg(e)}，无法判定` }; }

  // 存在性守卫（E6 实证：compare 对无效 SHA 静默空集，空集≠祖先证明）
  const [tOk, eOk] = await Promise.all([rc.exists(repo.provider, numericId, T), rc.exists(repo.provider, numericId, E)]);
  if (!tOk) return { grade: 'unknown', reason: `提交 ${T.slice(0, 7)} 在仓库中不存在或不可确认（可能已被强制推送覆盖）` };
  if (!eOk) return { grade: 'unknown', reason: `提交 ${E.slice(0, 7)} 在仓库中不存在或不可确认（可能已被强制推送覆盖）` };

  try {
    // 双向 compare（merge-base 口径，straight=false）：te=环境独有提交数，et=目标独有提交数
    const [te, et] = await Promise.all([
      getRegionCommitCompare(ctx, numericId, T, E),
      getRegionCommitCompare(ctx, numericId, E, T),
    ]);
    if (te.commitCount === 0 && et.commitCount > 0) {
      return { grade: 'behind', reason: `${label}落后于目标提交（环境提交是 main HEAD 的祖先）` };
    }
    if (te.commitCount > 0 && et.commitCount === 0) {
      return { grade: 'diverged', reason: `${label}领先于目标提交（main 可能已回滚，或环境含未合入提交）` };
    }
    if (te.commitCount > 0 && et.commitCount > 0) {
      return { grade: 'diverged', reason: `${label}与目标提交分叉（互不包含）` };
    }
    return { grade: 'consistent', reason: null };   // 防御分支：双向均空（§4.2）
  } catch {
    return { grade: 'unknown', reason: COMPARE_FAIL_REASON };
  }
}

/* ---------- 行聚合（§4.3：diverged > behind > unknown > consistent；reason 取最严重环境加环境名前缀） ---------- */

function aggregateRow(row: RepoConsistencyRow): void {
  const entries: Array<[string, EnvVerdict]> = [
    [ENV_LABEL.integration, row.envs.integration],
    [ENV_LABEL.verification, row.envs.verification],
  ];
  let worst = entries[0];
  for (const e of entries) {
    if (GRADE_RANK[e[1].grade] > GRADE_RANK[worst[1].grade]) worst = e;
  }
  row.grade = worst[1].grade;
  if (row.grade === 'consistent') { row.reason = null; return; }
  const r = worst[1].reason ?? '未知原因';
  row.reason = r.startsWith(worst[0]) ? r : `${worst[0]}：${r}`;
}

function emptyRow(repo: BoundRepo): RepoConsistencyRow {
  return {
    provider: repo.provider,
    repoId: repo.repoId,
    name: repo.name,
    webUrl: repo.webUrl || null,
    defaultBranch: repo.defaultBranch || null,
    target: { commitSha: null, branch: repo.defaultBranch || 'main', source: null, reason: null },
    artifact: {
      status: 'unknown', commitSha: null, pipelineId: null, pipelineName: null,
      instance: null, pipelineRunId: null, runEndTime: null, reason: null,
    },
    envs: { integration: { grade: 'unknown', reason: null }, verification: { grade: 'unknown', reason: null } },
    grade: 'unknown',
    reason: null,
  };
}

/** 超时收尾：未完成部分置「未知」+超时文案（已完成部分保留），随后重算行聚合 */
function fillTimeout(row: RepoConsistencyRow): void {
  if (row.target.commitSha === null && row.target.reason === null) row.target.reason = TIMEOUT_REASON;
  if (row.artifact.status !== 'ok' && row.artifact.reason === null) row.artifact.reason = TIMEOUT_REASON;
  for (const envName of ['integration', 'verification'] as const) {
    const v = row.envs[envName];
    if (v.grade === 'unknown' && v.reason === null) v.reason = TIMEOUT_REASON;
  }
}

/** 按仓库 25s 预算（§3.1）：Promise.race；超时取已填充部分快照，未填充置未知；仓库间 allSettled 并行互不阻断 */
async function withRepoBudget(row: RepoConsistencyRow, work: () => Promise<void>): Promise<RepoConsistencyRow> {
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<'timeout'>(resolve => {
    timer = setTimeout(() => resolve('timeout'), REPO_BUDGET_MS);
    timer.unref?.();
  });
  const workP = work().then(() => 'done' as const);
  // 超时后 work 仍在后台收尾：迟到的拒绝不得成为 unhandledRejection（快照已返回，结果被丢弃）
  workP.catch(() => undefined);
  try {
    const outcome = await Promise.race([workP, deadline]);
    if (outcome === 'done') {
      aggregateRow(row);
      return row;
    }
    const snap = JSON.parse(JSON.stringify(row)) as RepoConsistencyRow;
    fillTimeout(snap);
    aggregateRow(snap);
    return snap;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function buildRepoRow(projectId: number, repo: BoundRepo, envSlots: Record<EnvName, EnvSlot>,
  rc: RequestCtx): Promise<RepoConsistencyRow> {
  const row = emptyRow(repo);
  const numericId = codeupNumericId(repo);
  try {
    return await withRepoBudget(row, async () => {
      // 目标与制品互不依赖，并行取数；各阶段内部捕获降级，绝不向上抛业务错误
      await Promise.all([
        fillTarget(projectId, repo, row, rc.askpass),
        fillArtifact(repo, row, rc),
      ]);
      const T = row.target.commitSha;
      await Promise.all((['integration', 'verification'] as const).map(async envName => {
        row.envs[envName] = await judgeEnv(envName, T, envSlots[envName], repo, numericId, rc);
      }));
    });
  } catch (e) {
    // 意外系统性错误（非业务降级）：整行未知 + 中文原因，不阻断其它仓库（§4.4 行 13）
    const msg = `仓库查询异常：${errMsg(e)}`;
    const fallback = emptyRow(repo);
    fallback.target.reason = msg;
    fallback.artifact.reason = msg;
    fallback.envs.integration = { grade: 'unknown', reason: msg };
    fallback.envs.verification = { grade: 'unknown', reason: msg };
    fallback.grade = 'unknown';
    fallback.reason = msg;
    return fallback;
  }
}

/* ---------- 采样主流程 ---------- */

async function sample(projectId: number): Promise<ReleaseConsistencyDto> {
  // 环境版本：零改动复用 getEnvVersions（恒不抛；self 本地读，peer 集群内 4s 超时）
  const ev = await getEnvVersions();
  const environments = buildEnvSlots(ev);

  // 仓库绑定：syncIfMissing=false 严禁触发远端同步/落库（只读硬约束）；上限 8 个（§2.4）
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false });
  const cicd = await resolveCicdRefKeys(projectId);
  const pipelineIds = cicd.sourceKind === 'flow'
    ? [...new Set(cicd.refKeys.map(k => Number(k.split(':pipe:')[1])).filter(n => Number.isFinite(n) && n > 0))]
    : [];

  // 流水线名表（flow 快照只读；缺失 → null，不虚构）
  const nameMap = new Map<number, string>();
  if (cicd.sourceKind === 'flow' && pipelineIds.length) {
    const snap = (await getSnapshot(cicd.provider).catch(() => null))
      ?? (cicd.provider !== 'flow' ? await getSnapshot('flow').catch(() => null) : null);
    const rows = Array.isArray(snap?.data) ? (snap!.data as Array<Record<string, unknown>>) : [];
    for (const p of rows) {
      const id = Number(p.pipelineId);
      if (Number.isFinite(id) && id > 0) nameMap.set(id, String(p.name ?? ''));
    }
  }

  let note: string | null = bound.length ? null : '项目未绑定代码仓库';
  // flow 凭证失败 → 全局 note（中文）；各仓库行内另行降级，不阻断
  if (cicd.sourceKind === 'flow' && pipelineIds.length) {
    const probe = makeRequestCtx(cicd.sourceKind, cicd.provider, pipelineIds, nameMap, '');
    await probe.ctxFor(cicd.provider).catch((e: unknown) => { if (!note) note = errMsg(e); });
  }

  const askpass = bound.length ? ensureAskpassScript(config.codegraphWorkspaceDir) : '';
  const rc = makeRequestCtx(cicd.sourceKind, cicd.provider, pipelineIds, nameMap, askpass);

  const settled = await Promise.allSettled(
    bound.slice(0, 8).map(repo => buildRepoRow(projectId, repo, environments, rc)),
  );
  const repos: RepoConsistencyRow[] = settled.map((s, i) => {
    if (s.status === 'fulfilled') return s.value;
    const repo = bound[i];
    const msg = `仓库查询异常：${errMsg(s.reason)}`;
    const row = emptyRow(repo);
    row.target.reason = msg;
    row.artifact.reason = msg;
    row.envs.integration = { grade: 'unknown', reason: msg };
    row.envs.verification = { grade: 'unknown', reason: msg };
    row.grade = 'unknown';
    row.reason = msg;
    return row;
  });

  return { ok: true, projectId, sampledAt: new Date().toISOString(), note, environments, repos };
}