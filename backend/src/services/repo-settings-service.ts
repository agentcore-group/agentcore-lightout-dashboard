import { exec, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { resolveBoundRepos, refreshProjectIndex, type BoundRepo } from './code-index-service';
import { requireYunxiao } from './yunxiao-credential-service';
import { requireCtx, syncYunxiaoRepos, syncGitlabRepos, syncGiteaFamilyRepos, getSnapshot } from './sync-service';
import { listRegionRepoBranches, setRegionRepoDefaultBranch } from '../adapters/yunxiao';
import { listProjectBranches, setProjectDefaultBranch } from '../adapters/gitlab';
import { GITEA_FAMILY, listGiteaBranches, parseGiteaConfig, parseGiteaSecrets, setGiteaDefaultBranch } from '../adapters/gitea';

/** REQ-2026-1701（设计契约 docs/design/2026-12-23-req-2026-1701-repo-default-branch.md v1.1）：
 *  仓库分支全量列表 + 设置默认分支（真实修改源平台）。
 *  主语义 = 源平台 PUT + 读回确认 → 全量实例快照刷新（失败降级定向校正）→ 异步索引刷新；
 *  失败路径零快照/零 DB 写入。HD-BUG-005 核实逻辑与 branch_locked 覆盖优先语义不改（经快照间接跟随）。 */

/** CodeArts 只读导入源：两端点一律拒绝（设计契约 §2.6/§3.1，adapters/codearts.ts 零改动） */
const CODEARTS_READONLY = '华为 CodeArts 为只读导入源，不支持在 dashboard 拉取分支清单或修改默认分支，请到 CodeArts 控制台操作';

/** 门禁后的成员资格校验（与 updateRepoSettings 同口径，code-index-service.ts:522-526）：
 *  项目未绑定 repo 源 → 可操作提示；仓库不在项目绑定可见集 → 拒绝（防越权操作他项目仓库）。
 *  syncIfMissing:false —— 读/写前置校验零副作用（不触发快照同步）。 */
async function requireBoundRepo(projectId: number, provider: string, repoId: string): Promise<BoundRepo> {
  const src = await queryOne<{ provider: string }>(
    'SELECT provider FROM project_source WHERE project_id = $1 AND kind = $2', [projectId, 'repo']);
  if (!src?.provider) {
    throw new AdapterError('当前项目尚未绑定代码库数据源：请先完成「导入代码库」');
  }
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false });
  const repo = bound.find(r => r.provider === provider && r.repoId === repoId);
  if (!repo) throw new AdapterError('代码库 ' + repoId + ' 不属于当前项目');
  return repo;
}

/** 剥系统前缀（cd-/gl-/gt-/fj-，前缀同长 3）取源平台数字 id；ca- 在 kind 路由层已拒绝 */
function rawRepoId(repo: BoundRepo): number {
  const raw = Number(repo.repoId.slice(3));
  if (!Number.isFinite(raw) || raw <= 0) throw new AdapterError('仓库标识不合法：' + repo.repoId);
  return raw;
}

/** 仓库分支全量列表（实时分页拉满 + truncated 显式标记，设计契约 §3.1） */
export async function listRepoBranches(projectId: number, provider: string, repoId: string):
  Promise<{ branches: Array<{ name: string; commit: string; msg: string }>; truncated: boolean }> {
  const repo = await requireBoundRepo(projectId, provider, repoId);
  if (repo.kind === 'codearts') throw new AdapterError(CODEARTS_READONLY);
  const id = rawRepoId(repo);
  if (repo.kind === 'codeup') {
    const conn = await requireYunxiao(provider);
    return listRegionRepoBranches(conn, id);
  }
  // REQ-2026-1729：Gitea/Forgejo 以 owner/repo 全名寻址（BoundRepo.name=full_name），非数字 id
  if (repo.kind === 'gitea' || repo.kind === 'forgejo') {
    const ctx = await requireCtx(repo.kind, GITEA_FAMILY[repo.kind].label, provider);
    return listGiteaBranches(parseGiteaConfig(ctx.config), parseGiteaSecrets(ctx.secrets), repo.name);
  }
  const ctx = await requireCtx('gitlab', 'GitLab', provider);
  const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
  return listProjectBranches(base, ctx.secrets.pat, id);
}

export interface SetDefaultBranchResult {
  /** 读回确认后的新默认分支（权威值） */
  defaultBranch: string;
  /** 刷新/校正后实例快照中目标仓库条目（与 GET /api/codeup/repos、/api/repos items 元素同构）；快照不存在为 null */
  repo: Record<string, unknown> | null;
  /** 全量快照刷新失败原因（此时已走定向校正，defaultBranch 不回退）；成功为 null */
  syncError: string | null;
}

/** 定向快照校正（设计契约 §2.4-3 机制，触发条件有二）：
 *  ① 全量刷新失败（降级，defaultBranch 不回退）；
 *  ② 全量刷新成功但目标仓库快照值与读回确认值分歧——2026-12-23 实现阶段实证：oapi 仓库列表响应
 *     不含 default_branch 字段，快照同步的 defaultBranch 经 HD-BUG-005 兜底推导（main 存在即 main），
 *     与源平台真实默认分支可能不一致；读回确认值（单仓 GET）为权威，校正保证 AC3「同步/刷新不回退」。
 *  仅改目标仓库条目 defaultBranch，不动 synced_at/last_error/item_count（不伪造「最近同步」时间；该表无 updated_at 列）；
 *  HD-BUG-005 核实逻辑与其余仓库快照口径零改动。并发语义 last-write-wins（与 mergeAgentcoreSlice 先例一致，不引入锁）。 */
async function ensureSnapshotDefaultBranch(key: string, rawId: number, defaultBranch: string): Promise<void> {
  const snap = await getSnapshot(key);
  if (!snap || !Array.isArray(snap.data)) return;
  const items = snap.data as Array<Record<string, unknown>>;
  const row = items.find(r => Number(r.id) === rawId);
  if (!row || String(row.defaultBranch ?? '') === defaultBranch) return;
  row.defaultBranch = defaultBranch;
  await exec('UPDATE sync_snapshot SET data = $1::jsonb WHERE "key" = $2', [JSON.stringify(items), key]);
}

/** 设置默认分支（设计契约 §3.2 执行序）：预检 → 源平台 PUT → 读回确认（适配层内完成）
 *  → 全量实例快照刷新（失败降级定向校正）→ 异步索引刷新（PUT /code-index/repos 同款先例）。
 *  预检/PUT/读回任一失败 → 抛错终止，零快照/零 DB 写入（AC5）。 */
export async function setRepoDefaultBranch(projectId: number, provider: string, repoId: string, branch: string):
  Promise<SetDefaultBranchResult> {
  const repo = await requireBoundRepo(projectId, provider, repoId);
  if (repo.kind === 'codearts') throw new AdapterError(CODEARTS_READONLY);
  const id = rawRepoId(repo);

  // 1) 真实修改源平台 + 读回确认（适配层内：分支存在性预检 → PUT/PATCH → GET 确认）
  let confirmed: string;
  if (repo.kind === 'codeup') {
    const conn = await requireYunxiao(provider);
    confirmed = await setRegionRepoDefaultBranch(conn, id, branch);
  } else if (repo.kind === 'gitea' || repo.kind === 'forgejo') {
    // REQ-2026-1729：Gitea/Forgejo 唯一源端写 = PATCH default_branch（AC5 要求，需仓库管理员权限）
    const ctx = await requireCtx(repo.kind, GITEA_FAMILY[repo.kind].label, provider);
    confirmed = await setGiteaDefaultBranch(parseGiteaConfig(ctx.config), parseGiteaSecrets(ctx.secrets), repo.name, branch);
  } else {
    const ctx = await requireCtx('gitlab', 'GitLab', provider);
    const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
    confirmed = await setProjectDefaultBranch(base, ctx.secrets.pat, id, branch);
  }

  // 2) 全量实例快照刷新（与创建代码库后自动同步同口径）；失败或快照值与读回确认值分歧 → 定向校正（defaultBranch 不回退）
  let syncError: string | null = null;
  try {
    await (repo.kind === 'codeup' ? syncYunxiaoRepos(provider)
      : repo.kind === 'gitea' || repo.kind === 'forgejo' ? syncGiteaFamilyRepos(repo.kind, provider)
        : syncGitlabRepos(provider));
  } catch (e) {
    syncError = e instanceof Error ? e.message : String(e);
  }
  await ensureSnapshotDefaultBranch(provider, id, confirmed).catch(() => undefined);

  // 3) 异步索引刷新（不阻塞响应；inflight 去重既有）：未设覆盖仓库下次克隆即取新默认分支
  void refreshProjectIndex(projectId, 'manual').catch(() => undefined);

  const snap = await getSnapshot(provider).catch(() => null);
  const items = Array.isArray(snap?.data) ? (snap!.data as Array<Record<string, unknown>>) : [];
  const row = items.find(r => Number(r.id) === id) ?? null;
  return { defaultBranch: confirmed, repo: row, syncError };
}