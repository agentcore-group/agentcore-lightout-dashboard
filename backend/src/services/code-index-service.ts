import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { exec, query, queryOne } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';
import { AdapterError } from '../domain/ports';
import { codegraph, CodeGraphUnavailableError, type IndexProgressInfo } from '../adapters/codegraph';
import {
  cloneShallow, ensureAskpassScript, fetchLatestOrReclone, headSha, isGitRepo, lsRemoteHead, trackedFileCount, type GitAuth,
} from '../adapters/code-source-git';
import { listIntegrations, openStoredSecrets } from './integration-service';
import { getSnapshot, requireCtx, syncCodeartsRepos, syncGiteaFamilyRepos, syncGitlabRepos, syncYunxiaoRepos } from './sync-service';
import { GITEA_FAMILY, parseGiteaConfig, parseGiteaSecrets, resolveGiteaLogin } from '../adapters/gitea';
import { openYunxiaoCredential, yunxiaoOrgOf } from './yunxiao-credential-service';
import { reanalyzeFailedEntries, reanalyzeWaitingEntries } from './requirement-dependency-service';
// 项目上下文包 P2（设计 §3.2/D6）：索引刷新成功搭便车重建档案（函数级运行期引用，双向 import 沿用本仓先例）
import { rebuildProjectProfile } from './project-profile-service';
// REQ-2026-1657：索引 ready 搭便车触发知识库增量同步（函数级运行期引用，双向 import 同上先例）
import { enqueueKbSyncFromIndex } from './kb-sync-service';

/**
 * 项目代码索引（codegraph）：为每个项目维护一份「项目绑定代码库」的代码图谱，供需求依赖分析使用。
 * - 源码：项目「代码库」页可见的仓库（可多个）浅克隆到 工作区/p<项目>/ 下，整个目录建一个索引，跨仓库的调用关系可被分析到
 * - 更新时机：导入/自动绑定新增代码库后自动（REQ-2026-1703，trigger='import'）、需求完成（代码合入）后自动、
 *   定期检查远端新提交、入队分析前兜底、界面手动
 * - 没有代码库绑定 / 引擎不可用 / 同步失败时如实暴露原因，依赖分析据此降级为串行排队
 * - 失败原因按六类用户可读文案分类落库（REQ-2026-1703），底层细节仅留服务端日志
 */

export type CodeIndexState = 'empty' | 'syncing' | 'ready' | 'error';
export type CodeIndexTrigger = 'manual' | 'completion' | 'schedule' | 'analyze' | 'import';

/** REQ-2026-1703：索引失败六分类（error_kind 落库值；null = 未分类/历史数据） */
export type CodeIndexErrorKind = 'permission' | 'connection' | 'not_found' | 'timeout' | 'engine' | 'disk';

/** 六类失败的用户可读文案（last_error 存分类文案，DTO 透出；底层错误原文仅留服务端日志） */
export const CODE_INDEX_ERROR_TEXT: Record<CodeIndexErrorKind, string> = {
  permission: '仓库权限不足：请检查代码平台凭证是否有效、账号是否拥有该仓库的读取权限',
  connection: '平台连接失败：请检查代码平台地址与网络连通性后重试',
  not_found: '地址或分支不存在：请核对仓库克隆地址与索引分支设置',
  timeout: '拉取超时：仓库较大或网络较慢，请稍后重试更新索引',
  engine: 'CodeGraph 组件异常：索引引擎暂不可用，请联系管理员检查组件状态',
  disk: '磁盘空间不足：请清理服务器索引工作区磁盘空间后重试',
};

/** 索引建立超时的文案：分类为 timeout，但成因不同于代码拉取超时（非网络问题），单独给出准确原因与对策 */
export const CODE_INDEX_BUILD_TIMEOUT_TEXT =
  '建立索引超时：代码量较大或服务器资源不足，请稍后重试更新索引；持续超时可在「代码库」页减少纳入分析的代码库';

/** REQ-2026-1703：把底层错误映射为六类用户可读文案。
 *  已是用户可读的聚合文案（未绑定/全部同步失败/索引不完整）原样保留；
 *  锁错误保留 REQ-2026-1588 冻结的可操作指引；未命中任何类别时给通用兜底文案（不透出原文）。
 *  判定顺序：1705 归一错误码精确映射（GIT_DNS/GIT_TIMEOUT_NET→连接、GIT_TIMEOUT→超时、
 *  CODEGRAPH_TIMEOUT→索引建立超时）
 *  → 引擎 → 磁盘 → 传输不可达窄口径连接 → 超时 → 地址/分支 → 权限 → 宽口径连接
 *  （git「不存在或无权访问」归地址/分支类；窄口径先于超时，避免「网络不可达或连接超时」误判超时）。 */
export function classifyCodeIndexError(e: unknown): { kind: CodeIndexErrorKind | null; text: string } {
  // 返修（QA D1/D2）：优先按 REQ-2026-1705 归一错误码精确映射——仅匹配这几个精确字符串，
  // 避免与 fs ENOENT/EACCES 等系统错误码冲突；连接拒绝/网络不可达/DNS 属平台连接失败而非拉取超时。
  // 索引建立超时（CODEGRAPH_TIMEOUT）的文案含「codegraph」，若不在此精确映射会被下方的引擎类正则误判为引擎故障
  if (e instanceof AdapterError) {
    if (e.code === 'GIT_DNS' || e.code === 'GIT_TIMEOUT_NET') return { kind: 'connection', text: CODE_INDEX_ERROR_TEXT.connection };
    // HTTPS 证书校验不通过（含运行镜像缺少系统 CA 证书）：归连接类，沿用 git 适配器给出的可操作文案
    if (e.code === 'GIT_SSL') return { kind: 'connection', text: e.message };
    if (e.code === 'GIT_TIMEOUT') return { kind: 'timeout', text: CODE_INDEX_ERROR_TEXT.timeout };
    if (e.code === 'CODEGRAPH_TIMEOUT') return { kind: 'timeout', text: CODE_INDEX_BUILD_TIMEOUT_TEXT };
  }
  const raw = e instanceof Error ? e.message : String(e);
  if (raw.startsWith('项目未绑定代码库') || raw.startsWith('代码库源码同步全部失败')) return { kind: null, text: raw };
  if (raw.startsWith('代码索引不完整')) return { kind: 'engine', text: raw };
  if (e instanceof CodeGraphUnavailableError
    || /codegraph|代码图谱引擎|locked by another process|could not acquire the file lock/i.test(raw)) {
    const guide = raw.indexOf('指引：');
    return { kind: 'engine', text: CODE_INDEX_ERROR_TEXT.engine + (guide >= 0 ? ' ' + raw.slice(guide) : '') };
  }
  if (/enospc|no space left|磁盘空间不足/i.test(raw)) return { kind: 'disk', text: CODE_INDEX_ERROR_TEXT.disk };
  // 返修（QA D1/D2）：传输不可达窄口径连接判定，先于超时正则——「网络不可达或连接超时」类文案
  // 含「超时」但本质是连接失败；git 2.47「Couldn't connect to server」与 DNS 失败一并覆盖。
  // 模式经核对不出现在 401/403/404/权限/不存在类文案中，先行安全；宽口径连接正则保持原位置不动。
  if (/网络不可达|域名解析|couldn't connect to server|couldn't connect|failed to connect|connection refused|econnrefused|econnreset|enotfound|ehostunreach|enetunreach|getaddrinfo|could not resolve host|name or service not known|connection reset|socket hang up|fetch failed|无法连接/i.test(raw)) {
    return { kind: 'connection', text: CODE_INDEX_ERROR_TEXT.connection };
  }
  if (/超时|timed?\s*out|etimedout|esockettimedout/i.test(raw)) return { kind: 'timeout', text: CODE_INDEX_ERROR_TEXT.timeout };
  if (/404|not found|does not exist|couldn't find remote ref|不存在|缺少.*克隆地址|克隆地址.*格式/i.test(raw)) {
    return { kind: 'not_found', text: CODE_INDEX_ERROR_TEXT.not_found };
  }
  if (/401|403|forbidden|authentication failed|permission denied|access denied|无权|权限|认证失败|凭证未配置|未配置|私钥|口令|could not read username|ssh 密钥/i.test(raw)) {
    return { kind: 'permission', text: CODE_INDEX_ERROR_TEXT.permission };
  }
  if (/fetch failed|econnrefused|econnreset|enotfound|ehostunreach|enetunreach|getaddrinfo|could not resolve host|connection refused|connection reset|socket hang up|network|host key verification|无法连接|返回\s*(error:\s*)?[45]\d\d|http\s*[45]\d\d/i.test(raw)) {
    return { kind: 'connection', text: CODE_INDEX_ERROR_TEXT.connection };
  }
  return { kind: null, text: '索引更新失败：请稍后重试；若持续失败请联系管理员查看服务端日志' };
}

export interface BoundRepo {
  /** 集成实例名 */
  provider: string;
  kind: 'codeup' | 'gitlab' | 'codearts' | 'gitea' | 'forgejo';
  /** 与前端代码库 id 一致（cd-<id> / gl-<id> / ca-<id> / gt-<id> / fj-<id>） */
  repoId: string;
  name: string;
  webUrl: string;
  /** CodeArts SSH 克隆地址（gitAuthType=ssh 时使用；其它来源为空） */
  sshUrl: string;
  defaultBranch: string;
}

interface RepoRow {
  id: number;
  provider: string;
  repo_id: string;
  name: string;
  dir: string;
  branch: string;
  branch_locked: boolean;
  head_sha: string;
  file_count: number | string;
  synced_at: Date | string | null;
  last_error: string | null;
  enabled: boolean;
}

interface IndexRow {
  state: string;
  indexed_at: Date | string | null;
  file_count: number | string;
  node_count: number | string;
  edge_count: number | string;
  last_error: string | null;
  last_trigger: string | null;
  /** REQ-2026-1703：失败分类（六类之一；null = 无失败/未分类/历史数据） */
  error_kind: string | null;
  /** REQ-2026-1737（R4 契约 5）：刷新领取归属/心跳/进度共享事实（off 档恒 NULL；SELECT * additive 读出） */
  refresh_owner_pod?: string | null;
  refresh_boot_id?: string | null;
  refresh_heartbeat_at?: Date | string | null;
  progress?: { phase?: string; current?: number; total?: number; observedAt?: string } | null;
}

export interface CodeIndexRepoDto {
  provider: string;
  repoId: string;
  name: string;
  enabled: boolean;
  /** 实际用于索引的分支（空 = 远端默认分支） */
  branch: string;
  /** 是否人工指定了索引分支 */
  branchLocked: boolean;
  defaultBranch: string;
  headSha: string;
  fileCount: number;
  syncedAt: string | null;
  error: string | null;
}

export interface CodeIndexDto {
  projectId: number;
  available: boolean;
  unavailableReason: string | null;
  engineVersion: string | null;
  state: CodeIndexState;
  indexedAt: string | null;
  fileCount: number;
  nodeCount: number;
  edgeCount: number;
  lastError: string | null;
  /** REQ-2026-1703（additive）：最近一次失败的分类（六类之一；null = 无失败/未分类/历史数据） */
  errorKind: CodeIndexErrorKind | null;
  lastTrigger: string | null;
  progress: IndexProgressInfo | null;
  repos: CodeIndexRepoDto[];
}

const CLONE_TIMEOUT_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 2 * 60_000;

const inflight = new Map<number, Promise<CodeIndexDto>>();
const progressByProject = new Map<number, IndexProgressInfo>();
const timers = new Map<number, NodeJS.Timeout[]>();

export function projectCodeRoot(projectId: number): string {
  return resolve(config.codegraphWorkspaceDir, 'p' + projectId);
}

/** 只读：该项目索引更新是否在途（依赖保鲜/热点扫描前置用；不触发刷新、不建索引） */
export function isIndexSyncing(projectId: number): boolean {
  return inflight.has(projectId);
}

/* ---------------- REQ-2026-1737（R4 契约 5）：跨 Pod 刷新互斥 + 进度共享事实 ----------------
 * 设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §8。
 * 机制 = 条件 UPDATE 领取 + owner_pod/boot_id/心跳 TTL（R2 范式）：索引刷新含分钟级 git/codegraph 外呼，
 * 不得长持 advisory 锁（withQueueCapacityLock「fn 内毫秒级 DB」纪律）；领取列 + 心跳 + stale 重领 = 崩溃自愈。
 * 不选 leader-only 单写者：HTTP 手动同步在任何 Pod 受理（R3 §2.2 否决先例），且 LEADER_ELECTION=off 档也须安全。 */

/** 刷新领取心跳 stale 判定（缺省 3min = 12× 心跳周期；config.indexRefreshStaleMs 供夹具加速） */
function refreshHeartbeatFresh(hb: Date | string | null | undefined): boolean {
  if (!hb) return false;
  const t = new Date(hb).getTime();
  return Number.isFinite(t) && Date.now() - t < config.indexRefreshStaleMs;
}

/** REQ-2026-1737（R4）：刷新领取已失效（stale 重领发生）→ 中止本轮剩余 round/补跑，丢弃结果，不污染胜者 */
class IndexOwnershipLostError extends Error {
  constructor() {
    super('索引刷新领取已失效（他 Pod 已接管），丢弃本轮结果');
    this.name = 'IndexOwnershipLostError';
  }
}

/** 领取索引刷新（设计 §8.2）：bootstrap 建行（首次刷新无行）+ 条件 UPDATE 领取。
 *  state='syncing' 且心跳新鲜 = 他 Pod 在途 → 0 行（败者）；stale（崩溃残留）/非 syncing/无归属 → 可领。
 *  领取即写 syncing + 归属 + 心跳 + last_trigger + 清错误（与现状首轮 setIndexState 同口径）。 */
async function claimIndexRefresh(projectId: number, trigger: CodeIndexTrigger): Promise<boolean> {
  const { ownerPod, bootId } = getProcessIdentity();
  await exec(
    "INSERT INTO project_code_index (project_id, state, updated_at) VALUES ($1,'empty',NOW()) ON CONFLICT (project_id) DO NOTHING",
    [projectId]);
  const n = await exec(
    `UPDATE project_code_index
        SET state = 'syncing', refresh_owner_pod = $2, refresh_boot_id = $3, refresh_heartbeat_at = NOW(),
            last_trigger = $4, last_error = NULL, error_kind = NULL, updated_at = NOW()
      WHERE project_id = $1
        AND (state <> 'syncing' OR refresh_owner_pod IS NULL
             OR refresh_heartbeat_at < NOW() - ($5::double precision * INTERVAL '1 millisecond'))
      RETURNING project_id`,
    [projectId, ownerPod, bootId, trigger, config.indexRefreshStaleMs]);
  return n > 0;
}

/** 进度共享事实节流 DB 写间隔（毫秒）：阶段切换立即，其余 ≥2s 一次（长索引不刷屏纪律保持，设计 §8.3） */
const INDEX_PROGRESS_DB_INTERVAL_MS = 2_000;

/** 进度共享事实写入器（设计 §8.3）：on 模式把进度回调投影到 project_code_index.progress（归属守卫，best-effort）。
 *  节流：阶段切换立即写，同阶段 ≥2s 一次。now 可注入以便测试（createIndexPhaseTimer 先例同形）。
 *  导出供单测断言；refreshProjectIndex 内部使用。 */
export function createIndexProgressWriter(projectId: number, now: () => number = Date.now): (p: IndexProgressInfo) => void {
  const me = getProcessIdentity().ownerPod;
  let lastAt = 0;
  let lastPhase = '';
  return (p: IndexProgressInfo): void => {
    const t = now();
    if (p.phase === lastPhase && t - lastAt < INDEX_PROGRESS_DB_INTERVAL_MS) return;
    lastAt = t;
    lastPhase = p.phase;
    void exec(
      'UPDATE project_code_index SET progress = $1::jsonb, updated_at = NOW() WHERE project_id = $2 AND refresh_owner_pod = $3',
      [JSON.stringify({ phase: p.phase, current: p.current, total: p.total, observedAt: new Date(t).toISOString() }), projectId, me])
      .catch(() => undefined);
  };
}

/** 项目「代码库」页可见的仓库（与前端 projectFilter 同口径：排除清单 → 挑选清单 → 严格归属空清单即空集） */
export async function resolveBoundRepos(projectId: number, opts: { syncIfMissing?: boolean } = {}): Promise<BoundRepo[]> {
  const src = await queryOne<{ provider: string; locator: Record<string, unknown> | null; selected: unknown[] }>(
    'SELECT provider, locator, selected FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'repo']);
  const provider = String(src?.provider ?? '').trim();
  if (!src || !provider) return [];
  const registered = (await listIntegrations()).find(x => x.name === provider)?.key;
  const kind: BoundRepo['kind'] = registered === 'gitlab' || registered === 'codearts' || registered === 'codeup'
    || registered === 'gitea' || registered === 'forgejo'
    ? registered
    : (provider.startsWith('gitlab') ? 'gitlab' : provider.startsWith('codearts') ? 'codearts'
      : provider.startsWith('gitea') ? 'gitea' : provider.startsWith('forgejo') ? 'forgejo' : 'codeup');
  let snap = await getSnapshot(provider).catch(() => null);
  if (opts.syncIfMissing !== false && (!snap || !Array.isArray(snap.data) || !snap.data.length)) {
    await (kind === 'gitlab' ? syncGitlabRepos(provider)
      : kind === 'codearts' ? syncCodeartsRepos(provider)
        : kind === 'gitea' || kind === 'forgejo' ? syncGiteaFamilyRepos(kind, provider)
          : syncYunxiaoRepos(provider)).catch(() => undefined);
    snap = await getSnapshot(provider).catch(() => null);
  }
  const items = (Array.isArray(snap?.data) ? snap!.data : []) as Array<{ id?: string | number; name?: string; defaultBranch?: string; webUrl?: string; sshUrl?: string }>;
  const prefix = kind === 'gitlab' ? 'gl-' : kind === 'codearts' ? 'ca-' : kind === 'gitea' ? 'gt-' : kind === 'forgejo' ? 'fj-' : 'cd-';
  const excluded = new Set((Array.isArray(src.locator?.excluded) ? (src.locator.excluded as unknown[]) : []).map(String));
  const selected = (Array.isArray(src.selected) ? src.selected : []).map(String);
  let base = items.filter(r => r?.id != null).filter(r => !excluded.has(prefix + String(r.id)));
  if (selected.length) {
    const picked = new Set(selected);
    base = base.filter(r => picked.has(prefix + String(r.id)));
  } else if (String(src.locator?.mode ?? '') === 'pick') {
    base = [];
  }
  return base.map(r => ({
    provider, kind, repoId: prefix + String(r.id),
    name: String(r.name ?? ''), webUrl: String(r.webUrl ?? ''), sshUrl: String(r.sshUrl ?? ''),
    defaultBranch: String(r.defaultBranch ?? ''),
  }));
}

/** git 认证信息：仅服务端内存使用，绝不落库、不写日志 */
// REQ-2026-1685：导出供发布一致性服务复用（设计 §2.4/§8，仅加 export 关键字，逻辑零改动）
export async function gitAuthFor(repo: BoundRepo): Promise<GitAuth> {
  if (repo.kind === 'codearts') {
    const secrets = await openStoredSecrets(repo.provider).catch(() => null);
    const dto = (await listIntegrations()).find(x => x.name === repo.provider);
    const authType = String(dto?.config?.gitAuthType ?? 'https') === 'ssh' ? 'ssh' : 'https';
    if (authType === 'ssh') {
      if (!secrets?.gitSshPrivateKey) {
        throw new AdapterError('CodeArts 实例「' + repo.provider + '」未配置 Git SSH 私钥，无法拉取代码库源码');
      }
      const passphrase = String(secrets.gitSshPassphrase ?? '');
      // 加密私钥未填口令时提前给出可操作提示，避免 SSH 反复弹问/超时
      if (/ENCRYPTED/i.test(secrets.gitSshPrivateKey) && !passphrase) {
        throw new AdapterError('CodeArts 实例「' + repo.provider + '」的 SSH 私钥已加密，请补充私钥口令');
      }
      return { kind: 'ssh', privateKey: secrets.gitSshPrivateKey, passphrase: passphrase || undefined };
    }
    if (!secrets?.gitUsername || !secrets?.gitPassword) {
      throw new AdapterError('CodeArts 实例「' + repo.provider + '」未配置 Git 用户名/HTTPS 密码，无法拉取代码库源码');
    }
    return { kind: 'https', username: secrets.gitUsername, password: secrets.gitPassword };
  }
  if (repo.kind === 'gitlab') {
    const secrets = await openStoredSecrets(repo.provider).catch(() => null);
    if (!secrets?.pat) throw new AdapterError('GitLab 实例「' + repo.provider + '」凭证未配置，无法拉取代码库源码');
    return { kind: 'https', username: 'oauth2', password: secrets.pat };
  }
  // REQ-2026-1729：Gitea/Forgejo HTTPS 克隆 = Basic（用户名=令牌所有者 login，密码=访问令牌）；
  // login 经 /api/v1/user 运行时解析（进程内缓存），凭证仅内存流转（GIT_ASKPASS），不落库/不写日志。
  // 本期索引恒 HTTPS；sshPort 实例字段仅用于连接诊断（SSH 只读 clone 为 E2E 验证项，设计 §0.3/§6.2）。
  if (repo.kind === 'gitea' || repo.kind === 'forgejo') {
    const label = GITEA_FAMILY[repo.kind].label;
    const secrets = await openStoredSecrets(repo.provider).catch(() => null);
    if (!secrets?.pat) throw new AdapterError(label + ' 实例「' + repo.provider + '」凭证未配置，无法拉取代码库源码');
    const ctx = await requireCtx(repo.kind, label, repo.provider);
    const login = await resolveGiteaLogin(parseGiteaConfig(ctx.config), parseGiteaSecrets(secrets));
    return { kind: 'https', username: login, password: secrets.pat };
  }
  const org = yunxiaoOrgOf(repo.provider);
  const shared = await openYunxiaoCredential(org === 'default' ? undefined : org).catch(() => null);
  if (shared?.pat) return { kind: 'https', username: shared.username || 'oauth2', password: shared.pat };
  const secrets = await openStoredSecrets(repo.provider).catch(() => null);
  if (secrets?.pat) return { kind: 'https', username: String(secrets.username ?? 'oauth2'), password: secrets.pat };
  throw new AdapterError('云效实例「' + org + '」凭证未配置，无法拉取 Codeup 代码库源码');
}

/** 仓库在索引根目录下的目录名：沿用平台上的仓库路径（如 nba/heideng-dashboard），仅保留安全字符 */
export function repoDirName(repo: { name: string; repoId: string }): string {
  const parts = repo.name.split('/').map(s => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+|[.]+$/g, '')).filter(Boolean);
  return parts.length ? parts.join('/') : 'repo-' + repo.repoId.replace(/[^A-Za-z0-9._-]+/g, '').slice(0, 24);
}

// REQ-2026-1685：导出供发布一致性服务复用（设计 §2.4/§8，仅加 export 关键字，逻辑零改动）
export function cloneUrl(repo: BoundRepo, auth?: GitAuth): string {
  if (auth?.kind === 'ssh') {
    const ssh = String(repo.sshUrl || '').trim().replace(/\/+$/, '');
    if (!ssh) throw new AdapterError('代码库「' + repo.name + '」快照缺少 SSH 克隆地址：请在代码库页重新同步后再试');
    if (!/^(ssh:\/\/|[\w.-]+@[^:\s]+:)/i.test(ssh)) {
      throw new AdapterError('代码库「' + repo.name + '」的 SSH 克隆地址格式不正确');
    }
    return ssh;
  }
  const base = repo.webUrl.replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw new AdapterError('代码库「' + repo.name + '」缺少可用的克隆地址');
  return base.endsWith('.git') ? base : base + '.git';
}

/** REQ-2026-1603（D6，additive）：main 基线引用（继续修改创建轮次时捕获进快照）。
 *  live git ls-remote 优先，索引 head_sha 兜底（标注滞后），失败不阻塞下发；
 *  凭证仅内存（GIT_ASKPASS），绝不落库/落日志/入快照（快照只含公开 commit 引用）。 */
export interface BaselineRef { name: string; branch: string; commitSha: string; source: 'live' | 'indexed' }

const BASELINE_FAIL_NOTE = '基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准';

/** REQ-2026-1604（§1.7② additive）：opts.live 缺省 true = 现状逐字不变（live ls-remote 优先 → 索引兜底）；
 *  live:false = 只读索引模式——跳过 ls-remote/凭证/askpass，仅点查 project_code_repo.head_sha（≤8 条 DB 查询，
 *  不拖慢派发），供 legacy 轮 buildRoundSnapshot 捕获索引兜底基线。 */
export async function resolveRepoBaselines(
  projectId: number, opts: { live?: boolean } = {},
): Promise<{ repos: BaselineRef[]; note: string | null }> {
  const live = opts.live !== false;
  try {
    // 绑定仓库挑选/排除口径与既有 resolveBoundRepos 一致；只读不触发远端同步（best-effort，加分项先例）
    const bound = (await resolveBoundRepos(projectId, { syncIfMissing: false })).slice(0, 8);
    if (!bound.length) return { repos: [], note: BASELINE_FAIL_NOTE };
    const askpass = live ? ensureAskpassScript(config.codegraphWorkspaceDir) : '';
    const repos: BaselineRef[] = [];
    let fallbackUsed = false;
    for (const repo of bound) {
      const branch = repo.defaultBranch || 'main';
      let sha = '';
      let source: BaselineRef['source'] = 'live';
      if (live) {
        try {
          const auth = await gitAuthFor(repo);
          sha = await lsRemoteHead(cloneUrl(repo, auth), branch, {
            cwd: config.codegraphWorkspaceDir, auth, askpass, timeoutMs: 15_000,
          });
        } catch { /* live 失败 → 索引兜底（不阻塞） */ }
      }
      if (!sha) {
        const row = await queryOne<{ head_sha: string }>(
          'SELECT head_sha FROM project_code_repo WHERE project_id = $1 AND provider = $2 AND repo_id = $3',
          [projectId, repo.provider, repo.repoId]).catch(() => undefined);
        const indexed = String(row?.head_sha ?? '').trim();
        if (/^[0-9a-f]{40}$/.test(indexed)) { sha = indexed; source = 'indexed'; fallbackUsed = true; }
      }
      if (sha) repos.push({ name: repo.name, branch, commitSha: sha, source });
    }
    if (!repos.length) return { repos: [], note: BASELINE_FAIL_NOTE };
    // live:false 未尝试实时获取，注记如实标注索引口径（不谎称实时失败）
    if (!live) return { repos, note: '引用最近索引提交（索引兜底，可能滞后）' };
    return { repos, note: fallbackUsed ? '实时获取失败，引用最近索引提交（可能滞后）' : null };
  } catch {
    return { repos: [], note: BASELINE_FAIL_NOTE };
  }
}

async function upsertRepoRow(projectId: number, repo: { provider: string; repoId: string; name: string }, data: {
  dir: string; branch: string; branchLocked: boolean; headSha: string; fileCount: number;
  syncedAt: Date | null; error: string | null; enabled: boolean;
}): Promise<void> {
  await exec(
    `INSERT INTO project_code_repo (project_id, provider, repo_id, name, dir, branch, branch_locked, head_sha, file_count,
       synced_at, last_error, enabled, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (project_id, provider, repo_id) DO UPDATE SET name = EXCLUDED.name, dir = EXCLUDED.dir,
       branch = EXCLUDED.branch, branch_locked = EXCLUDED.branch_locked, head_sha = EXCLUDED.head_sha,
       file_count = EXCLUDED.file_count, synced_at = EXCLUDED.synced_at, last_error = EXCLUDED.last_error,
       enabled = EXCLUDED.enabled, updated_at = NOW()`,
    [projectId, repo.provider, repo.repoId, repo.name, data.dir, data.branch, data.branchLocked, data.headSha,
      data.fileCount, data.syncedAt, data.error, data.enabled]);
}

async function loadRepoRows(projectId: number): Promise<Map<string, RepoRow>> {
  const rows = await query<RepoRow>('SELECT * FROM project_code_repo WHERE project_id = $1', [projectId]);
  return new Map(rows.map(r => [r.provider + '|' + r.repo_id, r]));
}

/** 同步项目全部代码库源码：浅克隆 / 对齐远端最新提交，逐仓库记录提交号与错误 */
async function syncProjectSources(projectId: number, root: string): Promise<{ synced: number; enabled: number }> {
  const repos = await resolveBoundRepos(projectId);
  const rows = await loadRepoRows(projectId);
  const bound = new Set(repos.map(r => r.provider + '|' + r.repoId));
  const askpass = ensureAskpassScript(config.codegraphWorkspaceDir);
  let synced = 0;
  let enabled = 0;
  for (const repo of repos) {
    const row = rows.get(repo.provider + '|' + repo.repoId);
    const isEnabled = row ? row.enabled : true;
    const dir = join(root, repoDirName(repo));
    if (!isEnabled) {
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      await upsertRepoRow(projectId, repo, {
        dir: repoDirName(repo), branch: String(row?.branch ?? ''), branchLocked: !!row?.branch_locked,
        headSha: '', fileCount: 0, syncedAt: null, error: null, enabled: false,
      });
      continue;
    }
    enabled++;
    const branchLocked = !!row?.branch_locked;
    const branch = branchLocked ? String(row?.branch ?? '') : '';
    try {
      if (!repo.webUrl && !repo.sshUrl) throw new AdapterError('代码库「' + repo.name + '」缺少克隆地址');
      const auth = await gitAuthFor(repo);
      const opts = { cwd: root, auth, askpass, timeoutMs: FETCH_TIMEOUT_MS };
      if (!isGitRepo(dir)) {
        if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
        await cloneShallow(cloneUrl(repo, auth), dir, branch, { ...opts, timeoutMs: CLONE_TIMEOUT_MS });
      } else {
        // BUG-1602-01：fetch 失败自愈（stale lock 等损坏 → 删残缺目录转全新浅克隆，一次重试幂等）
        await fetchLatestOrReclone(cloneUrl(repo, auth), dir, branch, opts, CLONE_TIMEOUT_MS);
      }
      const sha = await headSha(dir).catch(() => '');
      const fileCount = sha ? await trackedFileCount(dir) : 0;
      await upsertRepoRow(projectId, repo, {
        dir: repoDirName(repo), branch: branch || repo.defaultBranch, branchLocked, headSha: sha, fileCount,
        syncedAt: new Date(), error: null, enabled: true,
      });
      synced++;
    } catch (e) {
      // REQ-2026-1703：逐仓库错误同样按六类分类落库（用户可读），底层原文仅留服务端日志
      const cls = classifyCodeIndexError(e);
      console.error(`[code-index] 项目 ${projectId} 仓库 ${repo.name} 源码同步失败（分类=${cls.kind ?? '未分类'}）：`,
        e instanceof Error ? e.message : String(e));
      await upsertRepoRow(projectId, repo, {
        dir: repoDirName(repo), branch: branch || repo.defaultBranch, branchLocked,
        headSha: String(row?.head_sha ?? ''), fileCount: Number(row?.file_count ?? 0),
        syncedAt: row?.synced_at ? new Date(row.synced_at) : null,
        error: cls.text.slice(0, 500), enabled: true,
      });
    }
  }
  // 已不再属于项目的仓库：删除目录与记录
  for (const [key, row] of rows) {
    if (bound.has(key)) continue;
    if (row.dir && existsSync(join(root, row.dir))) rmSync(join(root, row.dir), { recursive: true, force: true });
    await exec('DELETE FROM project_code_repo WHERE id = $1', [row.id]);
  }
  return { synced, enabled };
}

/** 写索引状态。REQ-2026-1737（R4 契约 5，设计 §8.2）：on 模式 DO UPDATE 追加归属守卫
 *  WHERE refresh_owner_pod = 本进程（中间态/终态写全守卫）；终态（ready/error）写同时释放互斥位
 *  （owner/boot/heartbeat/progress 置 NULL）。返回受影响行数：0 行 ⇒ 归属已失效（stale 重领发生），
 *  调用方据此中止本轮（镜像 R3 写点守卫范式）。off 逐字现状（返回值被忽略）。 */
async function setIndexState(projectId: number, patch: {
  state?: CodeIndexState; indexedAt?: Date | null; fileCount?: number; nodeCount?: number; edgeCount?: number;
  lastError?: string | null; lastTrigger?: CodeIndexTrigger | null; errorKind?: CodeIndexErrorKind | null;
}): Promise<number> {
  const cur = await queryOne<IndexRow>('SELECT * FROM project_code_index WHERE project_id = $1', [projectId]);
  const next = {
    state: patch.state ?? (cur?.state as CodeIndexState) ?? 'empty',
    indexed_at: patch.indexedAt === undefined ? (cur?.indexed_at ?? null) : patch.indexedAt,
    file_count: patch.fileCount ?? Number(cur?.file_count ?? 0),
    node_count: patch.nodeCount ?? Number(cur?.node_count ?? 0),
    edge_count: patch.edgeCount ?? Number(cur?.edge_count ?? 0),
    last_error: patch.lastError === undefined ? (cur?.last_error ?? null) : patch.lastError,
    last_trigger: patch.lastTrigger === undefined ? (cur?.last_trigger ?? null) : patch.lastTrigger,
    // REQ-2026-1703：失败分类与 last_error 同步写入/清空（undefined = 沿用现值）
    error_kind: patch.errorKind === undefined ? (cur?.error_kind ?? null) : patch.errorKind,
  };
  const guards = config.crossPodGuards;
  const terminal = next.state === 'ready' || next.state === 'error';
  // 终态写释放互斥位（进度共享事实随终态清空，镜像现状 finally progressByProject.delete）
  const releaseSql = guards && terminal
    ? ', refresh_owner_pod = NULL, refresh_boot_id = NULL, refresh_heartbeat_at = NULL, progress = NULL'
    : '';
  const whereSql = guards ? ' WHERE project_code_index.refresh_owner_pod = $10' : '';
  const params: unknown[] = [projectId, next.state, next.indexed_at, next.file_count, next.node_count, next.edge_count, next.last_error, next.last_trigger, next.error_kind];
  if (guards) params.push(getProcessIdentity().ownerPod);
  return await exec(
    `INSERT INTO project_code_index (project_id, state, indexed_at, file_count, node_count, edge_count, last_error, last_trigger, error_kind, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW())
     ON CONFLICT (project_id) DO UPDATE SET state = EXCLUDED.state, indexed_at = EXCLUDED.indexed_at,
       file_count = EXCLUDED.file_count, node_count = EXCLUDED.node_count, edge_count = EXCLUDED.edge_count,
       last_error = EXCLUDED.last_error, last_trigger = EXCLUDED.last_trigger, error_kind = EXCLUDED.error_kind, updated_at = NOW()${releaseSql}${whereSql}`,
    params);
}

export async function getCodeIndexStatus(projectId: number): Promise<CodeIndexDto> {
  const [idx, repoRows, ping] = await Promise.all([
    queryOne<IndexRow>('SELECT * FROM project_code_index WHERE project_id = $1', [projectId]),
    loadRepoRows(projectId),
    codegraph.ping(),
  ]);
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => [] as BoundRepo[]);
  const seen = new Set<string>();
  const repos: CodeIndexRepoDto[] = [];
  for (const repo of bound) {
    const key = repo.provider + '|' + repo.repoId;
    const row = repoRows.get(key);
    seen.add(key);
    repos.push({
      provider: repo.provider, repoId: repo.repoId, name: repo.name,
      enabled: row ? row.enabled : true,
      branch: row?.branch_locked ? row.branch : '',
      branchLocked: !!row?.branch_locked,
      defaultBranch: repo.defaultBranch,
      headSha: String(row?.head_sha ?? ''),
      fileCount: Number(row?.file_count ?? 0),
      syncedAt: row?.synced_at ? new Date(row.synced_at).toISOString() : null,
      error: row?.last_error ?? null,
    });
  }
  for (const [key, row] of repoRows) {
    if (seen.has(key)) continue;
    repos.push({
      provider: row.provider, repoId: row.repo_id, name: row.name, enabled: row.enabled,
      branch: row.branch_locked ? row.branch : '', branchLocked: row.branch_locked,
      defaultBranch: '', headSha: row.head_sha, fileCount: Number(row.file_count),
      syncedAt: row.synced_at ? new Date(row.synced_at).toISOString() : null, error: row.last_error,
    });
  }
  const indexed = !!idx?.indexed_at;
  // R4 on：state 直接读 DB（去掉本地 inflight 覆盖——DB state='syncing' 已是共享事实，冷 Pod 一致，设计 §8.3）；
  // off 逐字现状（本地 inflight 覆盖 + indexed_at 推导）
  const state: CodeIndexState = config.crossPodGuards
    ? ((idx?.state as CodeIndexState) ?? 'empty')
    : inflight.has(projectId) ? 'syncing'
      : indexed ? 'ready' : ((idx?.state as CodeIndexState) === 'error' ? 'error' : 'empty');
  // R4 on：进度读 DB progress 列（共享事实）；off 读本地 Map（逐字现状）
  const progress: IndexProgressInfo | null = config.crossPodGuards
    ? (idx?.progress
      ? { phase: String(idx.progress.phase ?? ''), current: Number(idx.progress.current ?? 0), total: Number(idx.progress.total ?? 0) }
      : null)
    : progressByProject.get(projectId) ?? null;
  return {
    projectId,
    available: ping.available,
    unavailableReason: ping.error,
    engineVersion: ping.version,
    state,
    indexedAt: idx?.indexed_at ? new Date(idx.indexed_at).toISOString() : null,
    fileCount: Number(idx?.file_count ?? 0),
    nodeCount: Number(idx?.node_count ?? 0),
    edgeCount: Number(idx?.edge_count ?? 0),
    lastError: idx?.last_error ?? null,
    // REQ-2026-1703（additive）：仅透出合法分类值，历史/脏数据按未分类处理
    errorKind: (idx?.error_kind && idx.error_kind in CODE_INDEX_ERROR_TEXT)
      ? (idx.error_kind as CodeIndexErrorKind) : null,
    lastTrigger: idx?.last_trigger ?? null,
    progress,
    repos,
  };
}

/** REQ-2026-1703：单飞补跑上限——一轮结束后绑定集仍有差异时最多补跑的轮数（防极端并发绑定下无限循环） */
const MAX_MAKEUP_ROUNDS = 3;

/** REQ-2026-1703：比对当前可见绑定集与 project_code_repo 行集，返回差异键（provider|repo_id）。
 *  构建中途新增的仓库（有绑定无行）与中途解绑的仓库（有行无绑定）都算差异；
 *  口径与 syncProjectSources 一致（resolveBoundRepos 同口径），行存在即视为已覆盖（同步失败的仓库已有行，不触发无限重试）。 */
async function repoCoverageGap(projectId: number): Promise<string[]> {
  const bound = await resolveBoundRepos(projectId);
  const rows = await loadRepoRows(projectId);
  const boundKeys = new Set(bound.map(r => r.provider + '|' + r.repoId));
  const gap: string[] = [];
  for (const r of bound) {
    const key = r.provider + '|' + r.repoId;
    if (!rows.has(key)) gap.push(key);
  }
  for (const key of rows.keys()) {
    if (!boundKeys.has(key)) gap.push(key);
  }
  return gap;
}

/** 索引进度日志的最小输出间隔：阶段切换立即输出，其余至多每分钟一行（长索引不刷屏，又能看到当前处理的文件） */
const INDEX_PROGRESS_LOG_INTERVAL_MS = 60_000;

/** 索引建立过程的阶段计时（仅服务端日志用，不落库）：按阶段累计耗时，并控制进度日志的输出频率。
 *  now 可注入以便测试。 */
export function createIndexPhaseTimer(now: () => number = Date.now) {
  const phaseMs = new Map<string, number>();
  let phase = '';
  let phaseAt = now();
  let loggedAt = phaseAt;
  const seconds = (ms: number): string => (ms / 1000).toFixed(1) + 's';
  return {
    /** 记录一次进度；返回 true 表示应输出一行进度日志（阶段切换，或距上次输出已满间隔） */
    tick(p: IndexProgressInfo): boolean {
      const t = now();
      const changed = p.phase !== phase;
      if (changed) {
        if (phase) phaseMs.set(phase, (phaseMs.get(phase) ?? 0) + (t - phaseAt));
        phase = p.phase;
        phaseAt = t;
      }
      if (changed || t - loggedAt >= INDEX_PROGRESS_LOG_INTERVAL_MS) {
        loggedAt = t;
        return true;
      }
      return false;
    },
    /** 各阶段耗时摘要：已结束的阶段取累计值，进行中的阶段计到当前时刻 */
    summary(): string {
      const parts = [...phaseMs.entries()].map(([name, ms]) => name + ' ' + seconds(ms));
      if (phase) parts.push(phase + ' ' + seconds(now() - phaseAt));
      return parts.join(' / ');
    },
  };
}

/** 更新项目代码索引（同一项目单飞：进行中时复用同一 Promise）。失败时保留既有索引并记录分类原因。
 *  REQ-2026-1703 单飞补跑：每轮成功结束后比对绑定集与 project_code_repo，构建中途新增/解绑的仓库
 *  自动补跑一轮（上限 MAX_MAKEUP_ROUNDS），最终覆盖全部绑定仓库；批量导入经同项目单飞合并为一次构建。 */
export function refreshProjectIndex(projectId: number, trigger: CodeIndexTrigger): Promise<CodeIndexDto> {
  const running = inflight.get(projectId);
  if (running) return running;
  // R4：本进程是否赢得 DB 领取（off 恒 true = 逐字现状）；败者/归属失效者不执行补跑分析与成功钩子
  let claimWon = true;
  const task = (async (): Promise<CodeIndexDto> => {
    // REQ-2026-1737（R4 契约 5，设计 §8.2）：task 启动处 DB 领取（本地 inflight 保留第一层，同 Pod 复用 Promise 逐字）。
    // 未命中 → 直接返回共享 syncing 快照（手动同步路由 202+DTO 语义不变，调用方看到「更新中」）
    if (config.crossPodGuards) {
      claimWon = await claimIndexRefresh(projectId, trigger);
      if (!claimWon) return await getCodeIndexStatus(projectId);
    }
    // 任一轮成功（索引 ready）即保留成功路径钩子；失败轮不钩（沿用原语义）
    let everReady = false;
    const writeProgressDb = config.crossPodGuards ? createIndexProgressWriter(projectId) : null;
    try {
      await codegraph.requireAvailable();
      const root = projectCodeRoot(projectId);
      mkdirSync(root, { recursive: true });
      for (let round = 0; ; round++) {
        let indexStartedAt = 0;
        try {
          // R4 on：每轮起始的守卫写即归属复读（原子写强于先读后写）——0 行 ⇒ stale 重领发生 ⇒ 中止本轮
          const syncingRows = await setIndexState(projectId, { state: 'syncing', lastTrigger: trigger, lastError: null, errorKind: null });
          if (config.crossPodGuards && syncingRows === 0) throw new IndexOwnershipLostError();
          const { synced, enabled } = await syncProjectSources(projectId, root);
          if (!enabled) throw new AdapterError('项目未绑定代码库：请先在「代码库」页导入代码库');
          if (!synced) throw new AdapterError('代码库源码同步全部失败（详见各仓库错误）');
          const timing = createIndexPhaseTimer();
          indexStartedAt = Date.now();
          const result = await codegraph.ensureIndex(root, p => {
            // 接口的 progress 字段保持「阶段 + 计数」形状；当前处理的文件只进入服务端日志
            progressByProject.set(projectId, { phase: p.phase, current: p.current, total: p.total });
            writeProgressDb?.(p); // R4 on：进度节流写共享事实（阶段切换立即，其余 ≥2s；冷 Pod 一致，设计 §8.3）
            if (timing.tick(p)) {
              console.log(`[code-index] 项目 ${projectId} 索引进度：${p.phase} ${p.current}/${p.total}`
                + (p.currentFile ? '（' + p.currentFile + '）' : '')
                + `，已运行 ${Math.round((Date.now() - indexStartedAt) / 1000)}s`);
            }
          });
          if (result.state === 'failed' || result.state === 'partial') {
            throw new AdapterError('代码索引不完整（' + result.state + '），请重试更新');
          }
          console.log(`[code-index] 项目 ${projectId} 索引就绪：动作=${result.action} 耗时=${Math.round(result.seconds)}s`
            + ` 文件=${result.fileCount} 节点=${result.nodeCount} 边=${result.edgeCount} 触发=${trigger}`
            + ` 阶段耗时[${timing.summary()}]`);
          const readyRows = await setIndexState(projectId, {
            state: 'ready', indexedAt: new Date(), fileCount: result.fileCount,
            nodeCount: result.nodeCount, edgeCount: result.edgeCount, lastError: null, errorKind: null,
          });
          if (config.crossPodGuards && readyRows === 0) throw new IndexOwnershipLostError();
          everReady = true;
        } catch (e) {
          // R4：归属失效 → 直接中止（不写 error 态污染胜者；上抛外层 catch 统一收敛，设计 §8.2）
          if (e instanceof IndexOwnershipLostError) throw e;
          // REQ-2026-1703：底层错误映射为六类用户可读文案落库（error_kind + last_error），原文仅留服务端日志；
          // 已有索引时失败保留 ready 态的语义不变
          const cls = classifyCodeIndexError(e);
          const progress = progressByProject.get(projectId);
          console.error(`[code-index] 项目 ${projectId} 索引刷新失败（分类=${cls.kind ?? '未分类'}）：`,
            e instanceof Error ? e.message : String(e),
            indexStartedAt && progress ? `（最近进度 ${progress.phase} ${progress.current}/${progress.total}）` : '',
            indexStartedAt ? `（索引阶段已运行 ${Math.round((Date.now() - indexStartedAt) / 1000)}s）` : '');
          const cur = await queryOne<IndexRow>('SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
          const errRows = await setIndexState(projectId, {
            state: cur?.indexed_at ? 'ready' : 'error', lastError: cls.text.slice(0, 1000), errorKind: cls.kind,
          });
          if (config.crossPodGuards && errRows === 0) throw new IndexOwnershipLostError();
        }
        // 本轮结束后（无论成败）复查覆盖：无差异即收敛；有差异（构建中途绑定变化）自动补跑一轮。
        // 失败轮已为处理过的仓库落行（含错误行），差异只剩中途新增/解绑，补跑必然收敛；上限防极端并发。
        const gap = await repoCoverageGap(projectId);
        if (!gap.length) break;
        if (round >= MAX_MAKEUP_ROUNDS) {
          console.warn(`[code-index] 项目 ${projectId} 补跑已达上限（${MAX_MAKEUP_ROUNDS} 轮），仍有 ${gap.length} 个仓库差异，等待下次触发覆盖`);
          break;
        }
        console.log(`[code-index] 项目 ${projectId} 构建期间绑定集变化（${gap.length} 个仓库差异），自动补跑第 ${round + 2} 轮`);
      }
      if (everReady) {
        // 依赖分析补跑不在此处进行：须等本次刷新结束、inflight 清除后再做（见下方 runPostRefreshAnalyses）
        // 项目上下文包 P2（设计 docs/design/2026-12-19-project-context-pack.md §3.2/D6）：
        // 搭索引刷新便车重建项目档案（fire-and-forget + 同项目单飞 + 指纹跳过，不阻塞索引流程）
        void rebuildProjectProfile(projectId).catch(() => undefined);
        // REQ-2026-1657：索引 ready 搭便车触发知识库增量同步（fire-and-forget，入队仅写 DB 毫秒级，
        // 不阻塞索引/合并/发布/QA/派单；五类触发 import/completion/schedule/manual/analyze 均经此成功路径全覆盖）
        void enqueueKbSyncFromIndex(projectId).catch(() => undefined);
      }
    } catch (e) {
      if (e instanceof IndexOwnershipLostError) {
        // R4：领取已失效（他 Pod stale 重领接管）——丢弃本轮结果：零 DB 写、零成功钩子、零补跑分析
        claimWon = false;
        console.warn(`[code-index] 项目 ${projectId} 刷新领取已失效（他 Pod 接管），丢弃本轮结果`);
      } else {
        // 循环外的兜底（requireAvailable/目录准备/覆盖复查自身异常）：分类落库，保留既有索引语义
        const cls = classifyCodeIndexError(e);
        console.error(`[code-index] 项目 ${projectId} 索引刷新失败（分类=${cls.kind ?? '未分类'}）：`,
          e instanceof Error ? e.message : String(e));
        const cur = await queryOne<IndexRow>('SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
        // R4 on：守卫写（0 行 = 归属已失效，本轮已在中止路径，不再追加处理）
        await setIndexState(projectId, {
          state: cur?.indexed_at ? 'ready' : 'error', lastError: cls.text.slice(0, 1000), errorKind: cls.kind,
        });
      }
    } finally {
      progressByProject.delete(projectId);
    }
    return await getCodeIndexStatus(projectId);
  })();
  // 依赖分析补跑必须在 inflight 清除之后：ensureIndexForAnalysis 会等待「进行中的索引刷新」，
  // 若在刷新 Promise 内部补分析，分析等待的正是自己所在的这次刷新，只能等满 180 秒后以失败收场。
  const tracked: Promise<CodeIndexDto> = task.then(
    status => {
      inflight.delete(projectId);
      // R4：补跑分析仅领取胜者执行（败者/归属失效者跳过；胜者补跑经契约 4 领取二次互斥，设计 §8.2）
      if (claimWon) void runPostRefreshAnalyses(projectId, status).catch(() => undefined);
      return status;
    },
    (e: unknown) => { inflight.delete(projectId); throw e; },
  );
  inflight.set(projectId, tracked);
  return tracked;
}

/** 索引刷新结束后的依赖分析补跑（此时 inflight 已清除）：
 *  - 索引可用：等待索引更新的条目立即重新分析；本次刷新成功的，此前分析失败的条目一并重试（沿用原语义）
 *  - 刷新后仍无可用索引：等待中的条目记为分析失败并带上索引的失败原因 */
async function runPostRefreshAnalyses(projectId: number, status: CodeIndexDto): Promise<void> {
  if (!status.indexedAt) {
    await reanalyzeWaitingEntries(projectId, status.lastError || '代码索引建立失败');
    return;
  }
  await reanalyzeWaitingEntries(projectId, null);
  if (!status.lastError) await reanalyzeFailedEntries(projectId);
}

/** 延迟触发一次索引更新（触发时若该项目正在更新，则并入进行中的那次更新） */
export function scheduleIndexRefresh(projectId: number, trigger: CodeIndexTrigger, delayMs: number): void {
  const timer = setTimeout(() => {
    timers.set(projectId, (timers.get(projectId) ?? []).filter(t => t !== timer));
    void refreshProjectIndex(projectId, trigger).catch(() => undefined);
  }, delayMs);
  timer.unref?.();
  timers.set(projectId, [...(timers.get(projectId) ?? []), timer]);
}

/** 需求完成后的索引更新：先延迟等待代码合入，再复查一次，覆盖合并/推送晚于任务完成的情况。
 *  REQ-2026-1734：复查 timer 一并纳入 timers Map 跟踪（调度时机语义逐字不变），失主停表时可一并清除。 */
export function scheduleCompletionRefresh(projectId: number): void {
  scheduleIndexRefresh(projectId, 'completion', config.codeIndexCompletionDelayMs);
  const followUp = setTimeout(() => {
    timers.set(projectId, (timers.get(projectId) ?? []).filter(t => t !== followUp));
    scheduleIndexRefresh(projectId, 'completion', config.codeIndexRefreshIntervalMs / 2);
  }, config.codeIndexCompletionDelayMs + 30_000);
  followUp.unref?.();
  timers.set(projectId, [...(timers.get(projectId) ?? []), followUp]);
}

/** 定期检查：队列中仍有未完成条目的项目，拉取远端新提交并增量更新索引。
 *  REQ-2026-1734：timer 提升为模块级并补导出 stop（失主立即停表/优雅停机）；start 增加幂等守卫
 *  （与其余 4 个 poller 的 start 同形）；tick 内部逻辑逐字不动。 */
let codeIndexTimer: NodeJS.Timeout | null = null;

export function startCodeIndexPoller(): void {
  if (codeIndexTimer) return;
  codeIndexTimer = setInterval(() => {
    void (async () => {
      const rows = await query<{ project_id: number }>(
        "SELECT DISTINCT q.project_id FROM requirement_queue q JOIN project_code_index i ON i.project_id = q.project_id " +
        "WHERE q.status NOT IN ('completed','cancelled') AND i.indexed_at IS NOT NULL");
      // R4 on：批量读共享 syncing 事实（syncing + 心跳新鲜 = 他 Pod 在途 → 跳过；设计 §8.4）。
      // 本地 inflight 检查保留第一层；领取竞争由 refreshProjectIndex 内条件 UPDATE 兜底（恰一胜者）
      const busy = new Set<number>();
      if (config.crossPodGuards && rows.length) {
        const idxRows = await query<{ project_id: number; state: string; refresh_heartbeat_at: Date | string | null }>(
          'SELECT project_id, state, refresh_heartbeat_at FROM project_code_index WHERE project_id = ANY($1::int[])',
          [rows.map(r => Number(r.project_id))]);
        for (const ir of idxRows) {
          if (ir.state === 'syncing' && refreshHeartbeatFresh(ir.refresh_heartbeat_at)) busy.add(Number(ir.project_id));
        }
      }
      for (const r of rows) {
        const projectId = Number(r.project_id);
        if (inflight.has(projectId)) continue;
        if (busy.has(projectId)) continue;
        void refreshProjectIndex(projectId, 'schedule').catch(() => undefined);
      }
    })().catch(() => undefined);
  }, config.codeIndexRefreshIntervalMs);
  codeIndexTimer.unref?.();
}

/** REQ-2026-1734：停止代码索引 poller（选主失主/优雅停机）：清周期 timer + 清全部待触发的一次性刷新
 *  timer（含 scheduleCompletionRefresh 复查 timer）；在途刷新自然收敛（与 stopPoller「已在途的一轮
 *  自然收敛」同口径）。幂等。 */
export function stopCodeIndexPoller(): void {
  if (codeIndexTimer) { clearInterval(codeIndexTimer); codeIndexTimer = null; }
  for (const list of timers.values()) for (const t of list) clearTimeout(t);
  timers.clear();
}

/** 依赖分析前确保索引可用：未建立则现场建立；过期则在后台刷新、本次沿用现有索引。
 *  索引刷新进行中时最多等待 180 秒，仍未结束则返回 waiting（非失败）：由调用方把条目记为等待状态，
 *  刷新结束后自动重新分析。 */
export async function ensureIndexForAnalysis(projectId: number): Promise<
  { ok: true; stale: boolean } | { ok: false; waiting: true; reason: string } | { ok: false; waiting?: false; reason: string }> {
  const ping = await codegraph.ping();
  if (!ping.available) return { ok: false, reason: '代码图谱引擎不可用：' + (ping.error || '未知原因') };
  const running = inflight.get(projectId);
  if (running) {
    const settled = await Promise.race([running.then(() => true), new Promise<false>(r => setTimeout(() => r(false), 180_000))]);
    if (!settled) return { ok: false, waiting: true, reason: '代码索引正在更新，更新完成后自动分析' };
  } else if (config.crossPodGuards) {
    // R4 on：无本地在途时改 DB 轮询等待他 Pod 刷新（设计 §8.4）：每 2s 读 state/心跳，≤180s（现状上界逐字）；
    // syncing + 心跳新鲜 → 继续等；ready/非 syncing → 走下方常规路径；心跳 stale（崩溃残留）→ 视同无在途（现场建立/领取）
    const waitStart = Date.now();
    for (;;) {
      const r = await queryOne<{ state: string; refresh_heartbeat_at: Date | string | null }>(
        'SELECT state, refresh_heartbeat_at FROM project_code_index WHERE project_id = $1', [projectId]);
      if (r?.state !== 'syncing' || !refreshHeartbeatFresh(r.refresh_heartbeat_at)) break;
      if (Date.now() - waitStart >= 180_000) return { ok: false, waiting: true, reason: '代码索引正在更新，更新完成后自动分析' };
      await new Promise(rr => setTimeout(rr, 2_000));
    }
  }
  const idx = await queryOne<IndexRow>('SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx?.indexed_at) {
    let refreshed: CodeIndexDto | null = null;
    try {
      refreshed = await refreshProjectIndex(projectId, 'analyze');
    } catch (e) {
      return { ok: false, reason: e instanceof Error ? e.message : String(e) };
    }
    const after = await queryOne<IndexRow>('SELECT indexed_at, last_error FROM project_code_index WHERE project_id = $1', [projectId]);
    if (!after?.indexed_at) {
      // R4 on：本次刷新未赢得领取（返回共享 syncing 快照 = 他 Pod 正在建立）→ waiting 语义而非失败
      // （刷新结束后胜者 Pod 的 runPostRefreshAnalyses 自动补跑；单实例领取必然命中，此分支不生效）
      if (config.crossPodGuards && refreshed?.state === 'syncing') {
        return { ok: false, waiting: true, reason: '代码索引正在更新，更新完成后自动分析' };
      }
      return { ok: false, reason: after?.last_error || '代码索引建立失败' };
    }
    return { ok: true, stale: false };
  }
  const age = Date.now() - new Date(idx.indexed_at).getTime();
  const stale = age > config.codeIndexRefreshIntervalMs * 2;
  if (stale && !inflight.has(projectId)) void refreshProjectIndex(projectId, 'analyze').catch(() => undefined);
  return { ok: true, stale };
}

/** 保存代码分析范围设置：是否纳入某仓库、是否人工指定索引分支（branch 为空 = 跟随平台默认分支） */
export async function updateRepoSettings(
  projectId: number, settings: Array<{ provider: string; repoId: string; enabled?: boolean; branch?: string | null }>,
): Promise<void> {
  const bound = new Set((await resolveBoundRepos(projectId)).map(r => r.provider + '|' + r.repoId));
  const rows = await loadRepoRows(projectId);
  for (const s of settings) {
    const key = s.provider + '|' + s.repoId;
    if (!bound.has(key)) throw new AdapterError('代码库 ' + s.repoId + ' 不属于当前项目');
    const row = rows.get(key);
    const branch = String(s.branch ?? '').trim();
    if (branch && !/^[A-Za-z0-9._\/-]+$/.test(branch)) throw new AdapterError('分支名不合法：' + branch);
    await upsertRepoRow(projectId, { provider: s.provider, repoId: s.repoId, name: row?.name ?? s.repoId }, {
      dir: row?.dir ?? '',
      branch: branch || String(row?.branch ?? ''),
      branchLocked: !!branch,
      headSha: String(row?.head_sha ?? ''),
      fileCount: Number(row?.file_count ?? 0),
      syncedAt: row?.synced_at ? new Date(row.synced_at) : null,
      error: row?.last_error ?? null,
      enabled: s.enabled === undefined ? (row ? row.enabled : true) : s.enabled,
    });
  }
}
