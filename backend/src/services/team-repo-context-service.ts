import { AdapterError } from '../domain/ports';
import { parseGitUrl, matchRepo, buildContextBlock, pickContextFiles, type ContextParts } from '../domain/repo-context';
import { getProject } from './project-service';
import { listIntegrations } from './integration-service';
import { requireCtx } from './sync-service';
import { requireYunxiao } from './yunxiao-credential-service';
import { listRegionRepoLite } from '../adapters/yunxiao';
import { gitlabProjectByPath, headCommit, repoTree, fileText, type RepoConn } from '../adapters/repo-context';

/**
 * 仓库上下文服务（HD-TEAMGEN-002 M2）：git URL → 项目已绑定仓库实例 → 只读拉取上下文（预算裁剪）。
 * 仅支持已绑定实例内的仓库（凭证边界 + 防 SSRF）；不 clone、不执行仓库内容。
 */

export interface ResolvedRepo { conn: RepoConn; repoId: string; ref: string; label: string }

/** 解析 git URL 到项目绑定的仓库实例；host 必须与实例一致，仓库必须在实例内可查到 */
export async function resolveRepoByUrl(projectId: number, url: string): Promise<ResolvedRepo> {
  const project = await getProject(projectId);
  const instance = String(project.sources.repo?.provider || '');
  if (!instance) throw new AdapterError('项目尚未绑定代码仓库源：请先在「项目配置 → 数据源」绑定 GitLab/Codeup 实例');
  const parsed = parseGitUrl(url);
  if (!parsed) throw new AdapterError('git 地址无法解析（支持 https/ssh 形态，需含 group/repo 两段路径）');

  const integrations = await listIntegrations();
  const isGitlab = integrations.some(x => x.key === 'gitlab' && x.name === instance);
  const isCodeArts = integrations.some(x => x.key === 'codearts' && x.name === instance);
  // REQ-2026-1729：Gitea/Forgejo 沿用 CodeArts 先例显式拒绝（设计 §9.2；避免误走云效凭证分支产生误导文案）
  const isGiteaFamily = integrations.some(x => (x.key === 'gitea' || x.key === 'forgejo') && x.name === instance);
  let conn: RepoConn;
  if (isCodeArts) {
    throw new AdapterError('CodeArts 仓库上下文暂未接入：请使用代码库页的代码图谱，或为项目配置 Codeup/GitLab 代码源');
  }
  if (isGiteaFamily) {
    throw new AdapterError('Gitea/Forgejo 仓库上下文暂未接入：请使用代码库页的代码图谱，或为项目配置 Codeup/GitLab 代码源');
  }
  if (isGitlab) {
    const ctx = await requireCtx('gitlab', 'GitLab', instance);
    conn = { provider: 'gitlab', base: String(ctx.config.baseUrl || '').replace(/\/+$/, ''), pat: ctx.secrets.pat };
  } else {
    const yx = await requireYunxiao(instance);
    conn = { provider: 'codeup', base: yx.base, pat: yx.pat, ...(yx.orgId ? { orgId: yx.orgId } : {}) };
  }
  let baseHost = '';
  try { baseHost = new URL(conn.base).hostname.toLowerCase(); } catch { /* base 非法时下面 host 比对自然失败 */ }
  // Region/GitLab：host 必须与实例接入点一致（逐字不变）；中心版 API 接入点 host（openapi-rdc）≠ 仓库 web host
  // （组织 web 域名，REQ-2026-1696 设计契约 §2.2.4/§3.5.2 实证），改为仓库匹配后与平台返回 webUrl host 比对（见下）
  if (!conn.orgId && parsed.host !== baseHost) throw new AdapterError(`该地址 host（${parsed.host}）与项目绑定仓库实例（${baseHost || instance}）不一致，仅支持已绑定实例内的仓库`);

  if (conn.provider === 'gitlab') {
    const id = await gitlabProjectByPath(conn, parsed.path);
    return { conn, repoId: id.repoId, ref: id.defaultBranch, label: id.path };
  }
  const repos = await listRegionRepoLite(conn);
  const m = matchRepo(parsed, repos);
  if (!m) throw new AdapterError('该地址未匹配到实例内仓库：请确认仓库存在且当前凭证有读权限');
  const hit = repos.find(r => r.name === m.name)!;
  if (conn.orgId) {
    // 中心版：URL 必须命中绑定实例凭证拉回的仓库清单，且 host 等于该仓库平台返回的 web host（平台数据，非用户输入）——
    // 凭证边界 + 防 SSRF 不放宽
    let webHost = '';
    try { webHost = new URL(hit.webUrl).hostname.toLowerCase(); } catch { /* webUrl 非法时 host 比对自然失败 */ }
    if (parsed.host !== webHost) throw new AdapterError(`该地址 host（${parsed.host}）与实例内仓库 web 地址（${webHost || hit.webUrl}）不一致，仅支持已绑定实例内的仓库`);
  }
  // Codeup lite 清单不含默认分支：按 master/main 候选探测 HEAD，取先命中者
  let ref = '', commit = '';
  for (const cand of ['master', 'main']) {
    commit = await headCommit(conn, String(hit.id), cand).catch(() => '');
    if (commit) { ref = cand; break; }
  }
  if (!ref) throw new AdapterError('无法确定仓库默认分支（master/main 均无提交）');
  return { conn, repoId: String(hit.id), ref, label: hit.name };
}

export interface RepoContextResult { block: string; commit: string; label: string; truncated: string[]; treeEntries: number }

/** 按默认分支 HEAD 拉 README/清单/树/入口源码并预算组装；单文件失败降级跳过不阻塞 */
export async function fetchRepoContext(r: ResolvedRepo): Promise<RepoContextResult> {
  const commit = await headCommit(r.conn, r.repoId, r.ref).catch(() => '');
  const tree = await repoTree(r.conn, r.repoId, r.ref).catch(() => []);
  const pick = pickContextFiles(tree);
  const read = async (p: string): Promise<string> => fileText(r.conn, r.repoId, r.ref, p).catch(() => '');
  const readmeText = pick.readme ? await read(pick.readme) : '';
  const manifests: ContextParts['manifests'] = [];
  for (const p of pick.manifests) { const t = await read(p); if (t) manifests.push({ path: p, text: t }); }
  const entryFiles: ContextParts['entryFiles'] = [];
  for (const p of pick.entry) { const t = await read(p); if (t) entryFiles.push({ path: p, text: t }); }
  const { block, stats } = buildContextBlock({
    readme: pick.readme && readmeText ? { path: pick.readme, text: readmeText } : null,
    manifests, tree, entryFiles, commit, repoLabel: r.label,
  });
  return { block, commit: stats.commit, label: r.label, truncated: stats.truncated, treeEntries: stats.treeEntries };
}
