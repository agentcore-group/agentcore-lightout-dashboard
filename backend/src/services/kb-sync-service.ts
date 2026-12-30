import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { exec, query, queryOne, withTx } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import { codegraph } from '../adapters/codegraph';
import { headSha, listTrackedFiles } from '../adapters/code-source-git';
import { getKnowledgeBase } from '../adapters/agentcore-kb';
import { resolveProjectAgentcoreRuntime } from './sync-service';
import { projectCodeRoot, repoDirName, isIndexSyncing, resolveBoundRepos } from './code-index-service';
import { isPaw14Candidate, repoNumericIdOf, sha256Hex } from './kb-sync/paw14';
import { emptyCounts, inCalibrationWindow, retryBackoffMs, sanitizeKbError, type KbCounts } from './kb-sync/rules';
import { enqueueKbSync, executeKbSyncJob, recoverKbSyncJobs, type KbCheckoutSource } from './kb-sync/engine';
import { SampleKbPublisher } from './kb-sync/sample-publisher';
import { AgentcoreKbPublisher } from './kb-sync/agentcore-publisher';
import type { KnowledgePublisher } from './kb-sync/publisher';
import {
  repoKeyOf,
  type KbSyncStore, type KbSyncSettings, type KbRepoRow, type KbJobRow, type KbManifestRow,
  type KbRepoKey, type SyncableRepo, type KbJobTrigger, type KbRepoState, type KbJobState, type KbManifestState,
  type KbAssetKind, type KbScanStats, type KbStaleSummary, type KbKindCoverage, type StaleJobFilter,
} from './kb-sync/store';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5.4）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, RECOVERY_REASONS } from './recovery-policy';

/**
 * REQ-2026-1657：代码知识库增量同步服务（设计 docs/design/2026-12-20-req-2026-1657-kb-incremental-sync.md）。
 * 功能并入 BFF 进程：索引 ready 钩子入队（毫秒级写 DB，零阻塞）→ 进程内 poller 按仓库串行执行 →
 * KnowledgePublisher 发布（隔离样本默认；正式通道默认禁用须管理员授权）。持久化复用现有 PG（三张幂等迁移表）。
 * 凭证仅内存；错误脱敏（sanitizeKbError）；关闭同步保留全部资料。
 */

/* ==================== 项目开关（app_setting kb_sync:p<projectId>） ==================== */

const settingsKey = (projectId: number): string => 'kb_sync:p' + projectId;

/** 读取项目开关：缺省 enabled = project.code === 'PRJ-001'（仅 PRJ-001 默认启用），channel 缺省 sample（正式库写入默认禁用） */
export async function getKbSyncSettings(projectId: number): Promise<KbSyncSettings> {
  const row = await queryOne<{ value: { enabled?: boolean; channel?: string; kbId?: string } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [settingsKey(projectId)]);
  const proj = await queryOne<{ code: string | null }>('SELECT code FROM project WHERE id = $1', [projectId]);
  const enabled = typeof row?.value?.enabled === 'boolean' ? row.value.enabled : proj?.code === 'PRJ-001';
  const channel = row?.value?.channel === 'agentcore' ? 'agentcore' : 'sample';
  const kbId = typeof row?.value?.kbId === 'string' && row.value.kbId ? row.value.kbId : null;
  return { enabled, channel, kbId };
}

async function saveKbSyncSettings(projectId: number, patch: { enabled?: boolean; channel?: 'sample' | 'agentcore'; kbId?: string }): Promise<void> {
  const cur = await getKbSyncSettings(projectId);
  const next: KbSyncSettings = {
    enabled: patch.enabled ?? cur.enabled,
    channel: patch.channel ?? cur.channel,
    kbId: patch.kbId ?? cur.kbId,
  };
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [settingsKey(projectId), JSON.stringify(next)]);
}

/* ==================== PG 持久化实现 ==================== */

interface RepoRowRaw {
  project_id: number; provider: string; repo_id: string; state: string;
  target_sha: string; last_success_sha: string; last_success_seq: number | string;
  last_success_at: Date | string | null; last_attempt_at: Date | string | null;
  counts: KbCounts | null; last_error: string | null; attempts: number;
  next_retry_at: Date | string | null; calibrated_on: Date | string | null;
  stats?: KbScanStats | null; stale?: KbStaleSummary | null;
}

interface JobRowRaw {
  id: number | string; project_id: number; provider: string; repo_id: string;
  trigger: string; target_sha: string; state: string;
}

interface ManifestRowRaw {
  path: string; asset_id: string; file_name: string; content_sha: string; source_sha: string;
  state: string; last_error: string | null;
  kind?: string | null; members?: string[] | null; anchor_path?: string | null;
  fail_phase?: string | null; published_at?: Date | string | null; updated_at?: Date | string | null;
}

const iso = (v: Date | string | null | undefined): string | null => (v ? new Date(v).toISOString() : null);
const day = (v: Date | string | null | undefined): string | null => (v ? new Date(v).toISOString().slice(0, 10) : null);

function mapRepo(r: RepoRowRaw): KbRepoRow {
  return {
    projectId: Number(r.project_id), provider: r.provider, repoId: r.repo_id,
    state: r.state as KbRepoState,
    targetSha: r.target_sha ?? '', lastSuccessSha: r.last_success_sha ?? '',
    lastSuccessSeq: Number(r.last_success_seq ?? 0),
    lastSuccessAt: iso(r.last_success_at), lastAttemptAt: iso(r.last_attempt_at),
    counts: r.counts ?? null, lastError: r.last_error ?? null,
    attempts: Number(r.attempts ?? 0), nextRetryAt: iso(r.next_retry_at), calibratedOn: day(r.calibrated_on),
    stats: r.stats ?? null, stale: r.stale ?? null,
  };
}

function mapJob(r: JobRowRaw): KbJobRow {
  return {
    id: Number(r.id), projectId: Number(r.project_id), provider: r.provider, repoId: r.repo_id,
    trigger: r.trigger as KbJobTrigger, targetSha: r.target_sha ?? '', state: r.state as KbJobState,
  };
}

function mapManifest(r: ManifestRowRaw): KbManifestRow {
  return {
    path: r.path, assetId: r.asset_id, fileName: r.file_name,
    contentSha: r.content_sha, sourceSha: r.source_sha,
    state: r.state as KbManifestState, lastError: r.last_error ?? null,
    kind: (r.kind ?? 'paw14') as KbAssetKind,
    members: r.members ?? [],
    anchorPath: r.anchor_path ?? r.path,
    failPhase: (r.fail_phase === 'generate' || r.fail_phase === 'publish') ? r.fail_phase : null,
    publishedAt: iso(r.published_at),
    updatedAt: iso(r.updated_at) ?? undefined,
  };
}

class PgKbSyncStore implements KbSyncStore {
  getSettings(projectId: number): Promise<KbSyncSettings> {
    return getKbSyncSettings(projectId);
  }

  /** 可同步仓库：code-index 范围内 enabled 且有效分支为 main（branch_locked 非 main / 未纳入分析 → 不同步） */
  async listSyncableRepos(projectId: number): Promise<SyncableRepo[]> {
    const settings = await getKbSyncSettings(projectId);
    if (!settings.enabled) return [];
    const bound = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => []);
    if (!bound.length) return [];
    const rows = await query<{ provider: string; repo_id: string; dir: string; branch: string; branch_locked: boolean; enabled: boolean }>(
      'SELECT provider, repo_id, dir, branch, branch_locked, enabled FROM project_code_repo WHERE project_id = $1', [projectId]);
    const byKey = new Map(rows.map(r => [r.provider + '|' + r.repo_id, r]));
    const out: SyncableRepo[] = [];
    for (const repo of bound) {
      const row = byKey.get(repo.provider + '|' + repo.repoId);
      if (row && !row.enabled) continue;
      const effectiveBranch = row?.branch_locked ? String(row.branch ?? '') : (repo.defaultBranch || 'main');
      if (effectiveBranch !== 'main') continue;
      out.push({
        projectId, provider: repo.provider, repoId: repo.repoId, name: repo.name,
        repoNumericId: repoNumericIdOf(repo.repoId),
        dir: row?.dir || repoDirName(repo),
      });
    }
    return out;
  }

  async getRepo(key: KbRepoKey): Promise<KbRepoRow | null> {
    const r = await queryOne<RepoRowRaw>(
      'SELECT * FROM kb_sync_repo WHERE project_id = $1 AND provider = $2 AND repo_id = $3',
      [key.projectId, key.provider, key.repoId]);
    return r ? mapRepo(r) : null;
  }

  async saveRepo(row: KbRepoRow): Promise<void> {
    await exec(
      `INSERT INTO kb_sync_repo (project_id, provider, repo_id, state, target_sha, last_success_sha, last_success_seq,
         last_success_at, last_attempt_at, counts, last_error, attempts, next_retry_at, calibrated_on, stats, stale, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12,$13,$14,$15::jsonb,$16::jsonb,NOW())
       ON CONFLICT (project_id, provider, repo_id) DO UPDATE SET
         state = EXCLUDED.state, target_sha = EXCLUDED.target_sha, last_success_sha = EXCLUDED.last_success_sha,
         last_success_seq = EXCLUDED.last_success_seq, last_success_at = EXCLUDED.last_success_at,
         last_attempt_at = EXCLUDED.last_attempt_at, counts = EXCLUDED.counts, last_error = EXCLUDED.last_error,
         attempts = EXCLUDED.attempts, next_retry_at = EXCLUDED.next_retry_at, calibrated_on = EXCLUDED.calibrated_on,
         stats = EXCLUDED.stats, stale = EXCLUDED.stale,
         updated_at = NOW()`,
      [row.projectId, row.provider, row.repoId, row.state, row.targetSha, row.lastSuccessSha, row.lastSuccessSeq,
        row.lastSuccessAt, row.lastAttemptAt, row.counts ? JSON.stringify(row.counts) : null, row.lastError, row.attempts,
        row.nextRetryAt, row.calibratedOn, row.stats ? JSON.stringify(row.stats) : null, row.stale ? JSON.stringify(row.stale) : null]);
  }

  async enqueueJob(key: KbRepoKey, trigger: KbJobTrigger, targetSha: string): Promise<{ jobId: number; merged: boolean }> {
    // 部分唯一索引 uniq_kbsync_job_queued 强制同仓库至多一个 queued：冲突 = 合并触发（只更新 target_sha 提示）
    const r = await queryOne<{ id: number | string; inserted: boolean }>(
      `INSERT INTO kb_sync_job (project_id, provider, repo_id, trigger, target_sha, state, updated_at)
       VALUES ($1,$2,$3,$4,$5,'queued',NOW())
       ON CONFLICT (project_id, provider, repo_id) WHERE state = 'queued'
       DO UPDATE SET target_sha = EXCLUDED.target_sha, updated_at = NOW()
       RETURNING id, (xmax = 0) AS inserted`,
      [key.projectId, key.provider, key.repoId, trigger, targetSha]);
    if (!r) throw new AdapterError('知识库同步作业入队失败，请重试');
    return { jobId: Number(r.id), merged: !r.inserted };
  }

  async claimNextJob(): Promise<KbJobRow | null> {
    // 原子领取最老 queued（同仓库已有 running 则跳过 → 按仓库串行；部分唯一索引 uniq_kbsync_job_running 兜底）
    // REQ-2026-1735（R2）：领取即写归属 + 心跳（设计 §4.3）；off 回退档两列不写（逐字现状 SQL）
    const podAware = config.recoveryPodAware;
    const r = await queryOne<JobRowRaw>(
      `UPDATE kb_sync_job j SET state = 'running', started_at = NOW(), updated_at = NOW()` +
      (podAware ? `, owner_pod = $1, heartbeat_at = NOW()` : '') + `
       WHERE j.id = (
         SELECT c.id FROM kb_sync_job c
         WHERE c.state = 'queued'
           AND NOT EXISTS (
             SELECT 1 FROM kb_sync_job r WHERE r.state = 'running'
               AND r.project_id = c.project_id AND r.provider = c.provider AND r.repo_id = c.repo_id)
         ORDER BY c.enqueued_at, c.id LIMIT 1)
       AND j.state = 'queued'
       RETURNING j.*`,
      podAware ? [getProcessIdentity().ownerPod] : []);
    return r ? mapJob(r) : null;
  }

  async finishJob(jobId: number, state: 'done' | 'failed' | 'superseded', counts: KbCounts | null, error: string | null): Promise<void> {
    await exec(
      'UPDATE kb_sync_job SET state = $2, finished_at = NOW(), counts = $3::jsonb, error = $4, updated_at = NOW() WHERE id = $1',
      [jobId, state, JSON.stringify(counts ?? {}), error]);
  }

  async failRunningJobs(error: string, filter?: StaleJobFilter): Promise<number> {
    // off 回退档 / 既有调用（filter 缺省）：逐字现状全局收敛（job + repo 全量 running → failed）
    if (!filter) {
      return withTx(async tx => {
        const n = await tx.exec(
          'UPDATE kb_sync_job SET state = $2, error = $3, finished_at = NOW(), updated_at = NOW() WHERE state = $1',
          ['running', 'failed', error]);
        await tx.exec(
          'UPDATE kb_sync_repo SET state = $2, last_error = $3, next_retry_at = NULL, updated_at = NOW() WHERE state = $1',
          ['running', 'failed', error]);
        return n;
      });
    }
    // REQ-2026-1735（R2，设计 §5.4）：单事务 CTE 联动收敛——只有被收敛作业对应的 repo 行才联动 failed，
    // 其他 Pod 活作业对应的 repo running 行零触碰（修复现状「全量 repo failed」的多副本误伤）。
    if (filter.scope === 'own') {
      // 排水自收敛：只命中本进程名下 running 作业（进程即将退出）
      return withTx(async tx => {
        return await tx.exec(
          `WITH converged AS (
             UPDATE kb_sync_job SET state = 'failed', error = $1, finished_at = NOW(), updated_at = NOW()
             WHERE state = 'running' AND owner_pod = $2
             RETURNING project_id, provider, repo_id)
           UPDATE kb_sync_repo r SET state = 'failed', last_error = $1, next_retry_at = NULL, updated_at = NOW()
           FROM converged c
           WHERE r.state = 'running' AND r.project_id = c.project_id AND r.provider = c.provider AND r.repo_id = c.repo_id`,
          [error, filter.ownerPod]);
      });
    }
    // stale：NULL 历史遗留立即收敛 + 他进程心跳超时收敛；job error 按原因分支（CASE），repo last_error 用传入文案
    return withTx(async tx => {
      return await tx.exec(
        `WITH converged AS (
           UPDATE kb_sync_job SET state = 'failed',
             error = CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END,
             finished_at = NOW(), updated_at = NOW()
           WHERE state = 'running' AND (
             owner_pod IS NULL
             OR (owner_pod <> $3 AND (heartbeat_at IS NULL OR heartbeat_at < NOW() - make_interval(secs => $4)))
           )
           RETURNING project_id, provider, repo_id)
         UPDATE kb_sync_repo r SET state = 'failed', last_error = $1, next_retry_at = NULL, updated_at = NOW()
         FROM converged c
         WHERE r.state = 'running' AND r.project_id = c.project_id AND r.provider = c.provider AND r.repo_id = c.repo_id`,
        [RECOVERY_REASONS.kb.legacy, RECOVERY_REASONS.kb.timeout, filter.ownerPod, filter.timeoutSec]);
    });
  }

  async listDueRetries(now: Date, maxAttempts: number): Promise<KbRepoRow[]> {
    const rows = await query<RepoRowRaw>(
      'SELECT * FROM kb_sync_repo WHERE state = $1 AND next_retry_at IS NOT NULL AND next_retry_at <= $2 AND attempts < $3 ORDER BY next_retry_at',
      ['failed', now.toISOString(), maxAttempts]);
    return rows.map(mapRepo);
  }

  async listManifest(key: KbRepoKey): Promise<KbManifestRow[]> {
    const rows = await query<ManifestRowRaw>(
      'SELECT * FROM kb_sync_manifest WHERE project_id = $1 AND provider = $2 AND repo_id = $3 ORDER BY kind, path',
      [key.projectId, key.provider, key.repoId]);
    return rows.map(mapManifest);
  }

  async saveManifest(key: KbRepoKey, row: KbManifestRow): Promise<void> {
    // REQ-2026-1684：唯一键含 kind（同路径 paw14 行与 flow/state 行并存）；新列全量 UPSERT，显式 updated_at
    await exec(
      `INSERT INTO kb_sync_manifest (project_id, provider, repo_id, kind, path, asset_id, file_name, content_sha, source_sha, state, published_at, last_error, members, anchor_path, fail_phase, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,NOW())
       ON CONFLICT (project_id, provider, repo_id, kind, path) DO UPDATE SET
         asset_id = EXCLUDED.asset_id, file_name = EXCLUDED.file_name, content_sha = EXCLUDED.content_sha,
         source_sha = EXCLUDED.source_sha, state = EXCLUDED.state,
         published_at = CASE WHEN EXCLUDED.state = 'published' THEN EXCLUDED.published_at ELSE kb_sync_manifest.published_at END,
         last_error = EXCLUDED.last_error, members = EXCLUDED.members, anchor_path = EXCLUDED.anchor_path,
         fail_phase = EXCLUDED.fail_phase, updated_at = NOW()`,
      [key.projectId, key.provider, key.repoId, row.kind ?? 'paw14', row.path, row.assetId, row.fileName, row.contentSha, row.sourceSha,
        row.state, row.state === 'published' ? new Date().toISOString() : null, row.lastError,
        JSON.stringify(row.members ?? []), row.anchorPath ?? row.path, row.failPhase ?? null]);
  }
}

const store: KbSyncStore = new PgKbSyncStore();

/* ==================== 检出源与发布通道工厂 ==================== */

/** 路径段安全化（provider 实例名等进目录名前过滤） */
function safeSeg(s: string): string {
  return s.replace(/[^A-Za-z0-9._-]+/g, '_');
}

function samplePublisherFor(projectId: number, provider: string, repoId: string): SampleKbPublisher {
  // 复用既有可写卷（codegraph 工作区），不新建基础设施；kb-sample 一级目录不匹配 /^p\d+$/，不会被索引锁清理误扫
  return new SampleKbPublisher(join(config.codegraphWorkspaceDir, 'kb-sample', 'p' + projectId, safeSeg(provider), safeSeg(repoId)));
}

function publisherFor(projectId: number, provider: string, repoId: string, settings: KbSyncSettings): KnowledgePublisher {
  if (settings.channel === 'agentcore') {
    if (!settings.kbId) throw new AdapterError('正式通道未配置目标知识库 kbId（须管理员授权配置）');
    const kbId = settings.kbId;
    // 凭证仅内存：每次调用即时解析项目 AgentCore 运行上下文（HD-WS-004：已导入团队推导 ws/region，实例自有→平台共享回落）
    return new AgentcoreKbPublisher(async () => {
      const rt = await resolveProjectAgentcoreRuntime(projectId);
      return { region: rt.region, workspaceId: rt.workspaceId, ak: rt.ak, sk: rt.sk, securityToken: rt.securityToken };
    }, kbId);
  }
  return samplePublisherFor(projectId, provider, repoId);
}

function checkoutSource(projectId: number, dir: string): KbCheckoutSource {
  const root = projectCodeRoot(projectId);
  const abs = join(root, dir);
  return {
    isIndexSyncing: () => isIndexSyncing(projectId),
    engineAvailable: async () => (await codegraph.ping()).available,
    headSha: () => headSha(abs),
    listCandidateFiles: async () => (await listTrackedFiles(abs)).filter(isPaw14Candidate),
    contentSha: async (path: string) => sha256Hex(await readFile(join(abs, path))),
    fileSymbols: async (path: string) => {
      const symbols = await codegraph.fileSymbols(root, dir + '/' + path);
      // REQ-2026-1684：kind 投影 additive（paw14 生成忽略 kind，行为零回归）
      return symbols.map(s => ({ name: s.name, startLine: s.startLine, kind: s.kind }));
    },
    // REQ-2026-1684：fileRelations 端口（codegraph fileRelations，dir+'/' 前缀传入、剥前缀返回；
    // 他仓库路径剥不掉前缀 → 过滤，只保留本仓库相对路径；trimPath/repoOf 先例 project-profile-service）
    fileRelations: async (paths: string[]) => {
      const rels = await codegraph.fileRelations(root, paths.map(p => dir + '/' + p));
      const strip = (p: string): string | null => (p.startsWith(dir + '/') ? p.slice(dir.length + 1) : null);
      return rels.map(r => ({
        path: strip(r.path) ?? r.path,
        dependents: r.dependents.map(strip).filter((p): p is string => p !== null),
        dependencies: r.dependencies.map(strip).filter((p): p is string => p !== null),
      }));
    },
  };
}

/* ==================== 作业执行与调度 ==================== */

async function runKbJob(job: KbJobRow): Promise<void> {
  const key: KbRepoKey = { projectId: job.projectId, provider: job.provider, repoId: job.repoId };
  try {
    const settings = await getKbSyncSettings(job.projectId);
    if (!settings.enabled) {
      await store.finishJob(job.id, 'superseded', null, '项目知识库同步已关闭（资料保留）');
      return;
    }
    const syncable = await store.listSyncableRepos(job.projectId);
    const repo = syncable.find(r => r.provider === job.provider && r.repoId === job.repoId);
    if (!repo) {
      await store.finishJob(job.id, 'superseded', null, '仓库不再满足同步条件（未启用/非 main/移出分析）');
      return;
    }
    await executeKbSyncJob({
      store,
      publisher: publisherFor(job.projectId, job.provider, job.repoId, settings),
      source: checkoutSource(job.projectId, repo.dir),
      repoNumericId: repo.repoNumericId,
      // REQ-2026-1729：溯源 scheme 按 repoId 前缀推导（gt-→gitea / fj-→forgejo / 其余→codeup，设计 §7.3）
      sourceScheme: repo.repoId.startsWith('gt-') ? 'gitea' : repo.repoId.startsWith('fj-') ? 'forgejo' : 'codeup',
      job,
      maxAttempts: config.kbSyncMaxAttempts,
      backoffBaseMs: config.kbSyncBackoffBaseMs,
      backoffCapMs: config.kbSyncBackoffCapMs,
      fileBudgetMs: config.kbSyncFileBudgetMs,
    });
  } catch (e) {
    // 工厂/DB 异常兜底：作业收敛 failed（脱敏），不向调度器抛出
    const error = sanitizeKbError(e);
    await store.finishJob(job.id, 'failed', null, error).catch(() => undefined);
    const row = await store.getRepo(key).catch(() => null);
    if (row) {
      const attempts = row.attempts + 1;
      await store.saveRepo({
        ...row, state: 'failed', lastError: error, attempts,
        nextRetryAt: attempts < config.kbSyncMaxAttempts
          ? new Date(Date.now() + retryBackoffMs(attempts, config.kbSyncBackoffBaseMs, config.kbSyncBackoffCapMs)).toISOString()
          : null,
      }).catch(() => undefined);
    }
  }
}

/** 启用仓库全集（校准/重启恢复扫描）：项目开关 enabled + 可同步仓库 */
async function collectEnabledRepoKeys(): Promise<KbRepoKey[]> {
  const projects = await query<{ id: number }>('SELECT id FROM project ORDER BY id');
  const out: KbRepoKey[] = [];
  for (const p of projects) {
    const settings = await getKbSyncSettings(Number(p.id)).catch(() => null);
    if (!settings?.enabled) continue;
    const repos = await store.listSyncableRepos(Number(p.id)).catch(() => []);
    for (const r of repos) out.push({ projectId: r.projectId, provider: r.provider, repoId: r.repoId });
  }
  return out;
}

let tickBusy = false;
let kbTimer: NodeJS.Timeout | null = null;

/** 单次调度 tick：到期失败重试入队 → 每日低峰校准入队 → 领取一个作业执行（进程内单飞） */
export async function kbSyncTickOnce(now: Date = new Date()): Promise<void> {
  if (tickBusy) return;
  tickBusy = true;
  try {
    const due = await store.listDueRetries(now, config.kbSyncMaxAttempts);
    for (const r of due) await enqueueKbSync(store, { projectId: r.projectId, provider: r.provider, repoId: r.repoId }, 'retry', r.targetSha);
    if (inCalibrationWindow(now, config.kbSyncCalibrationWindowUtc)) {
      const today = now.toISOString().slice(0, 10);
      for (const key of await collectEnabledRepoKeys()) {
        const row = await store.getRepo(key);
        if (row?.calibratedOn === today) continue;
        await enqueueKbSync(store, key, 'calibration', '');
        const cur = await store.getRepo(key);
        if (cur) await store.saveRepo({ ...cur, calibratedOn: today });
      }
    }
    const job = await store.claimNextJob();
    if (job) await runKbJob(job);
  } finally {
    tickBusy = false;
  }
}

/** 启动同步 poller（startCodeIndexPoller 先例；缺省 15s tick，触发→开始 ≪ 60s） */
export function startKbSyncPoller(): void {
  if (kbTimer) return;
  kbTimer = setInterval(() => void kbSyncTickOnce().catch(() => undefined), config.kbSyncTickMs);
  kbTimer.unref?.();
}

export function stopKbSyncPoller(): void {
  if (kbTimer) clearInterval(kbTimer);
  kbTimer = null;
}

/** 重启恢复（recoverStaleTasks 先例位置）：running 作业收敛 failed + 启用仓库入队核对校准（只补缺失，不重复发布）。
 *  REQ-2026-1735（R2）：on 模式透传 Pod 归属上下文（设计 §5.4）；off 模式不传（逐字现状）。 */
export async function recoverKbSync(): Promise<void> {
  const keys = await collectEnabledRepoKeys();
  await recoverKbSyncJobs(store, keys, config.recoveryPodAware ? recoveryContext() : undefined);
}

/** REQ-2026-1735（R2）周期收敛：只 fail  stale running 作业（不启校准入队——校准是启动补偿语义；
 *  到期重试由 kb tick 自然覆盖）。off 模式 no-op（设计 §8.2：off 严禁周期全局收敛）。 */
export async function convergeStaleKbJobs(): Promise<number> {
  if (!config.recoveryPodAware) return 0;
  return store.failRunningJobs(RECOVERY_REASONS.kb.legacy, { ...recoveryContext(), scope: 'stale' });
}

/** REQ-2026-1735（R2）排水自收敛：只收敛本进程名下 running 作业（进程即将退出，不启校准入队，设计 §7.2） */
export async function convergeOwnLeftoverKbJobs(): Promise<number> {
  if (!config.recoveryPodAware) return 0;
  return store.failRunningJobs(RECOVERY_REASONS.kb.drain, { ...recoveryContext(), scope: 'own' });
}

/** 索引 ready 钩子（code-index-service 成功路径 fire-and-forget 调用）：仅入队写 DB，毫秒级，零阻塞 */
export async function enqueueKbSyncFromIndex(projectId: number): Promise<void> {
  const settings = await getKbSyncSettings(projectId);
  if (!settings.enabled) return;
  const repos = await store.listSyncableRepos(projectId);
  for (const r of repos) await enqueueKbSync(store, { projectId: r.projectId, provider: r.provider, repoId: r.repoId }, 'index-ready', '');
}

/* ==================== DTO（设计 §6.1，与前端展示字段一一对应） ==================== */

export interface KbSyncRepoDto {
  provider: string;
  repoId: string;
  name: string;
  state: KbRepoState;
  targetSha: string;
  lastSuccessSha: string;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  /** 顶层六键仍为 paw14 口径；REQ-2026-1684 additive：semantic = 四类语义资料计数（缺省/null = 语义阶段未启用） */
  counts: KbCounts | null;
  lastError: string | null;
  attempts: number;
  nextRetryAt: string | null;
  disabledReason: string | null;
  /** REQ-2026-1684 additive：五 kind 覆盖率（设计 §8.2/§8.5）；null = 从未同步（stats 缺失） */
  coverage: { paw14: KbKindCoverage; flow: KbKindCoverage; module: KbKindCoverage; state: KbKindCoverage; rel: KbKindCoverage } | null;
  /** REQ-2026-1684 additive：陈旧项快照（设计 §8.3）；null = 从未同步 */
  stale: KbStaleSummary | null;
}

export interface KbSyncDto {
  projectId: number;
  enabled: boolean;
  channel: 'sample' | 'agentcore';
  targetKb: { kind: 'sample' | 'agentcore'; kbId: string | null; name: string };
  repos: KbSyncRepoDto[];
  updatedAt: string;
}

/** 代码索引范围内的仓库视图（project_code_repo 行 + 绑定仓库默认分支） */
export interface BoundRepoView {
  provider: string;
  repoId: string;
  name: string;
  enabled: boolean;
  branchLocked: boolean;
  branch: string;
  defaultBranch: string;
}

/** coverage 比率：四舍五入 4 位小数；candidates=0 → null（设计 §8.5） */
function coverageOf(covered: number, candidates: number): KbKindCoverage {
  return { covered, candidates, ratio: candidates > 0 ? Math.round((covered / candidates) * 10000) / 10000 : null };
}

/**
 * 纯 DTO 组装（单测直接驱动）：disabled 推导 + 状态行投影；从未同步 counts=null。
 * REQ-2026-1684 additive：coverage/stale（设计 §8）——stats 缺失 → coverage=null、stale=null；
 * publishedByRepo = 清单各 kind published 行数（getKbSyncStatus 查询注入；缺省按 0，纯单测可夹具化）。
 */
export function buildKbSyncDto(
  projectId: number, settings: KbSyncSettings, bound: BoundRepoView[], rows: Map<string, KbRepoRow>,
  publishedByRepo?: Map<string, Partial<Record<KbAssetKind, number>>>,
): KbSyncDto {
  const repos: KbSyncRepoDto[] = bound.map(b => {
    const key = repoKeyOf({ projectId, provider: b.provider, repoId: b.repoId });
    const row = rows.get(key) ?? null;
    const effectiveBranch = b.branchLocked ? b.branch : (b.defaultBranch || 'main');
    let disabledReason: string | null = null;
    if (!settings.enabled) disabledReason = '项目知识库同步开关未启用';
    else if (!b.enabled) disabledReason = '未纳入代码分析范围';
    else if (effectiveBranch !== 'main') disabledReason = '索引分支非 main（同步源只读 main）';
    const state: KbRepoState = disabledReason ? 'disabled' : (row?.state ?? 'idle');
    const stats = row?.stats ?? null;
    const published = publishedByRepo?.get(key) ?? {};
    const coverage = stats ? {
      paw14: coverageOf(published.paw14 ?? 0, stats.symbolFiles),
      flow: coverageOf(published.flow ?? 0, stats.topics.flow.total),
      module: coverageOf(published.module ?? 0, stats.topics.module.total),
      state: coverageOf(published.state ?? 0, stats.topics.state.total),
      rel: coverageOf(published.rel ?? 0, stats.topics.rel.total),
    } : null;
    return {
      provider: b.provider, repoId: b.repoId, name: b.name, state,
      targetSha: row?.targetSha ?? '', lastSuccessSha: row?.lastSuccessSha ?? '',
      lastSuccessAt: row?.lastSuccessAt ?? null, lastAttemptAt: row?.lastAttemptAt ?? null,
      counts: row?.counts ?? null, lastError: row?.lastError ?? null,
      attempts: row?.attempts ?? 0, nextRetryAt: row?.nextRetryAt ?? null,
      disabledReason,
      coverage, stale: row?.stale ?? null,
    };
  });
  const active = repos.filter(r => r.state !== 'disabled');
  const targetKb = settings.channel === 'agentcore'
    ? { kind: 'agentcore' as const, kbId: settings.kbId, name: 'AgentCore 知识库' }
    : {
        kind: 'sample' as const,
        kbId: 'sample-p' + projectId + (active.length === 1 ? '-' + active[0].repoId : ''),
        name: '隔离样本库（本地）',
      };
  return { projectId, enabled: settings.enabled, channel: settings.channel, targetKb, repos, updatedAt: new Date().toISOString() };
}

/** GET 状态（viewer 级） */
export async function getKbSyncStatus(projectId: number): Promise<KbSyncDto> {
  const settings = await getKbSyncSettings(projectId);
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => []);
  const repoRows = await query<{ provider: string; repo_id: string; enabled: boolean; branch: string; branch_locked: boolean }>(
    'SELECT provider, repo_id, enabled, branch, branch_locked FROM project_code_repo WHERE project_id = $1', [projectId]);
  const byKey = new Map(repoRows.map(r => [r.provider + '|' + r.repo_id, r]));
  const views: BoundRepoView[] = bound.map(b => {
    const row = byKey.get(b.provider + '|' + b.repoId);
    return {
      provider: b.provider, repoId: b.repoId, name: b.name,
      enabled: row ? row.enabled : true,
      branchLocked: !!row?.branch_locked, branch: String(row?.branch ?? ''),
      defaultBranch: b.defaultBranch,
    };
  });
  const kbRows = await query<RepoRowRaw>('SELECT * FROM kb_sync_repo WHERE project_id = $1', [projectId]);
  const rows = new Map(kbRows.map(r => [repoKeyOf({ projectId, provider: r.provider, repoId: r.repo_id }), mapRepo(r)]));
  // REQ-2026-1684：coverage covered 口径 = 清单各 kind published 行数（设计 §8.5；请求路径只读聚合，不扫描文件）
  const pubRows = await query<{ provider: string; repo_id: string; kind: string; n: number | string }>(
    `SELECT provider, repo_id, kind, COUNT(*) AS n FROM kb_sync_manifest
     WHERE project_id = $1 AND state = 'published' GROUP BY provider, repo_id, kind`, [projectId]);
  const publishedByRepo = new Map<string, Partial<Record<KbAssetKind, number>>>();
  for (const r of pubRows) {
    const key = repoKeyOf({ projectId, provider: r.provider, repoId: r.repo_id });
    const cur = publishedByRepo.get(key) ?? {};
    cur[r.kind as KbAssetKind] = Number(r.n);
    publishedByRepo.set(key, cur);
  }
  return buildKbSyncDto(projectId, settings, views, rows, publishedByRepo);
}

/* ==================== 运维操作（路由 §6.2-§6.5 调用） ==================== */

/** 立即同步（developer）：为每个可同步仓库入队 manual 作业（queued 合并） */
export async function triggerKbSync(projectId: number): Promise<KbSyncDto> {
  const repos = await store.listSyncableRepos(projectId);
  if (!repos.length) throw new AdapterError('当前项目没有可同步的代码库（需启用开关、纳入代码分析且跟随 main）');
  for (const r of repos) await enqueueKbSync(store, { projectId: r.projectId, provider: r.provider, repoId: r.repoId }, 'manual', '');
  return getKbSyncStatus(projectId);
}

/** 失败重试（developer）：仅 failed 仓库重置 attempts 并入队 retry（清单驱动只补失败项） */
export async function retryKbSync(projectId: number): Promise<KbSyncDto> {
  const rows = await query<RepoRowRaw>('SELECT * FROM kb_sync_repo WHERE project_id = $1 AND state = $2', [projectId, 'failed']);
  if (!rows.length) throw new AdapterError('当前没有失败的同步任务');
  for (const raw of rows) {
    const row = mapRepo(raw);
    await store.saveRepo({ ...row, attempts: 0, nextRetryAt: null });
    await enqueueKbSync(store, { projectId: row.projectId, provider: row.provider, repoId: row.repoId }, 'retry', row.targetSha);
  }
  return getKbSyncStatus(projectId);
}

/** 开关与通道（manager；agentcore/kbId 须 admin，路由门禁）：正式通道先 GetKnowledgeBase 只读核对。
 *  关闭 = 停止后续同步，不退役/不删除任何资料。 */
export async function updateKbSyncSettings(
  projectId: number, patch: { enabled?: boolean; channel?: 'sample' | 'agentcore'; kbId?: string },
): Promise<KbSyncDto> {
  if (patch.channel === 'agentcore') {
    const kbId = patch.kbId;
    if (!kbId) throw new AdapterError('切换正式通道必须提供 kbId');
    const rt = await resolveProjectAgentcoreRuntime(projectId);
    const kb = await getKnowledgeBase(
      { region: rt.region, workspaceId: rt.workspaceId, ak: rt.ak, sk: rt.sk, securityToken: rt.securityToken }, kbId);
    if (kb.status !== 'Active') {
      throw new AdapterError('目标知识库状态非 Active（' + (kb.status || '未知') + '），不能启用正式通道');
    }
  }
  await saveKbSyncSettings(projectId, patch);
  return getKbSyncStatus(projectId);
}

/** 隔离样本检索（viewer，QA 验证用）：只读无副作用；跨项目样本目录天然隔离 */
export async function searchKbSample(projectId: number, query: string, topK = 10): Promise<{ hits: Array<{ assetId: string; assetName: string; content: string; score: number }>; total: number }> {
  const settings = await getKbSyncSettings(projectId);
  if (settings.channel !== 'sample') throw new AdapterError('当前发布通道不是隔离样本');
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => []);
  const hits: Array<{ assetId: string; assetName: string; content: string; score: number }> = [];
  for (const b of bound) {
    const pub = samplePublisherFor(projectId, b.provider, b.repoId);
    hits.push(...await pub.search(query, topK));
  }
  hits.sort((a, b) => b.score - a.score || (a.assetId < b.assetId ? -1 : 1));
  const top = hits.slice(0, topK);
  return { hits: top, total: top.length };
}

/* 供单测引用的缺省计数构造（保持与引擎同口径） */
export { emptyCounts };