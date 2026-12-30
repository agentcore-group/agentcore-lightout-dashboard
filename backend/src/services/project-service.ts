import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { getProviders } from './integration-service';
// REQ-2026-1555：产线暂停态（设计 §3.4）——type-only + 批量读/清理函数，单向依赖无循环
import { deletePauseSetting, listPauseStates, type ProjectPauseState } from './project-pause-service';
// REQ-2026-1703：导入/自动绑定新增代码库后自动触发索引（函数级运行期引用，双向 import 沿用本仓先例：
// code-index-service ↔ kb-sync-service / project-profile-service；本模块仅在 updateSource 运行期调用）
import { refreshProjectIndex, resolveBoundRepos, type BoundRepo } from './code-index-service';

/* ---------- 项目与项目数据源绑定 ----------
 * 项目（project）是数据组织的基本单位：需求/代码库/Agent/流水线均挂在项目下。
 * project_source 保存项目对各类数据源的绑定：
 *  - req    绑定型：locator.projectKey(Jira) / locator.spaceId(云效项目)
 *  - repo   挑选型：selected 为仓库 id 列表（空 = 全部）
 *  - cicd   挑选型：selected 为 Job/流水线名列表；新建默认 mode='pick' 严格归属（空 = 不展示），
 *           存量「空清单且非 pick」宽松行由 init.sql 幂等回填为 pick（REQ-2026-1014）
 *  - agent  挑选型：selected 为 agent id 列表（空 = 全部）
 * 凭证仍归平台级 integration 表，项目只引用集成 key（provider），不持有密钥。
 */

export type SourceKind = 'req' | 'repo' | 'cicd' | 'agent';

export interface ProjectSource {
  provider: string;
  locator: Record<string, unknown>;
  selected: unknown[];
}

export type ProjectStatus = 'active' | 'archived';

/** 项目级授权角色（REQ-2026-1489；REQ-2026-1727 增 line_admin）：
 *  line_admin = 产线管理员（所辖产线内配置管理，rank 与 manager 同档）；developer = 需求类写操作；viewer = 仅浏览 */
export type ProjectRole = 'line_admin' | 'developer' | 'viewer';
/** 有效项目角色：项目负责人在该项目内等同 admin（manager） */
export type EffectiveProjectRole = 'manager' | ProjectRole;
/** 当前用户视角的项目角色（ProjectDto.myRole，前端门禁单一事实源） */
export type MyProjectRole = 'admin' | EffectiveProjectRole;
/** 带角色的项目授权条目（授权接口新形态） */
export interface ProjectRoleEntry { projectId: number; projectRole: ProjectRole; }

/** 防御式归一化（REQ-2026-1727 三值）：viewer/line_admin 原样保留，其余一律 developer
 *  （枚举合法性由路由 zod 保证，DDL 无 CHECK 约束；与前端 views-users.js 四处及 app.js refreshMyProjectRoles 同公式） */
function normalizeProjectRole(v: string): ProjectRole {
  return v === 'viewer' ? 'viewer' : v === 'line_admin' ? 'line_admin' : 'developer';
}

/** 项目表单输入（创建与更新共用） */
export interface ProjectInput {
  name: string;
  description: string;
  /** 项目上下文包 P1（设计 §2.1）：业务背景长文本（≤8000，路由 zod 保证）；空串 = 清空（非密钥字段） */
  businessContext: string;
  code: string;
  owner: string;
  status: ProjectStatus;
}

export interface ProjectDto {
  id: number;
  name: string;
  description: string;
  /** 项目上下文包 P1（additive）：业务背景（注入 Agent 任务上下文；空串 = 未填写） */
  businessContext: string;
  code: string;
  owner: string;
  status: ProjectStatus;
  sources: Partial<Record<SourceKind, ProjectSource>>;
  /** 项目下需求总数（本地 + 外部同步入库），由需求表按 project_id 统计 */
  requirementCount: number;
  createdAt: string;
  updatedAt: string;
  /** REQ-2026-1555：产线暂停态（additive，设计 §3.4）；listProjects 批量读 pause:p% 键全量填充，
   *  无行/非法值回落 running；与 status（active/archived）正交，前端徽标 archived 优先 */
  pauseState: ProjectPauseState;
  /** REQ-2026-1489：当前请求用户的有效项目角色（additive；仅用户可见列表/创建响应携带，
   *  前端 canManageProject 等门禁据此与后端同口径；内部 getProject 路径不携带） */
  myRole?: MyProjectRole;
}

interface ProjectRow {
  id: number;
  name: string;
  description: string;
  business_context: string;
  code: string | null;
  owner: string;
  status: string;
  created_at: string;
  updated_at: string;
  requirement_count: string | number;
}

interface SourceRow {
  project_id: number;
  kind: SourceKind;
  provider: string;
  locator: Record<string, unknown> | string;
  selected: unknown[] | string;
}

/** 启动迁移后调用（项目化 M4 一次性迁移）：仅在存在单项目模式的遗留需求快照时，
 *  创建默认项目并归入其中。此后允许项目列表为空，不再强制保留一个项目。 */
export async function ensureDefaultProject(): Promise<void> {
  const row = await queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM project');
  if ((row?.n ?? 0) > 0) return;
  // 无遗留快照（如全新部署，或用户已主动删除全部项目）时不再补建默认项目
  const legacy = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM sync_snapshot WHERE \"key\" IN ('jira', 'yunxiao') AND item_count > 0");
  if (Number(legacy?.n ?? 0) === 0) return;
  const p = await getProviders();
  const id = await insertProject({ name: '默认项目', description: '迁移自单项目模式的全局配置', businessContext: '', code: '', owner: '', status: 'active' });
  await upsertSource(id, 'req', { provider: p.req, locator: {}, selected: [] });
  await upsertSource(id, 'repo', { provider: p.repo, locator: {}, selected: [] });
  // cicd 源默认严格归属（REQ-2026-1014）：迁移出的默认项目未绑定流水线 = 空集，不展示实例全量
  await upsertSource(id, 'cicd', { provider: p.cicd, locator: { mode: 'pick' }, selected: [] });
  await upsertSource(id, 'agent', { provider: 'agentcore', locator: {}, selected: [] });
  await migrateLegacyReqSnapshots(id);
}

/** 迁移：项目化前的需求快照（key='jira'/'yunxiao'）复制到默认项目的项目化 key，旧数据不丢；
 *  迁移后移除旧 key，保证迁移只执行一次（否则删除全部项目后重启会再次创建默认项目） */
async function migrateLegacyReqSnapshots(projectId: number): Promise<void> {
  for (const src of ['jira', 'yunxiao']) {
    const dest = `${src}:p${projectId}`;
    const exists = await queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM sync_snapshot WHERE "key" = $1', [dest]);
    if (Number(exists?.n ?? 0) === 0) {
      await query(
        'INSERT INTO sync_snapshot ("key", source, data, item_count, last_error, synced_at) ' +
        'SELECT $1, source, data, item_count, last_error, synced_at FROM sync_snapshot WHERE "key" = $2',
        [dest, src]);
    }
    await query('DELETE FROM sync_snapshot WHERE "key" = $1', [src]);
  }
}

async function insertProject(input: ProjectInput): Promise<number> {
  // PG 自增主键须经 RETURNING 显式取回
  const row = await queryOne<{ id: number }>(
    'INSERT INTO project (name, description, business_context, code, owner, status) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [input.name, input.description, input.businessContext, input.code.trim() || null, input.owner.trim(), input.status]);
  if (!row?.id) throw new AdapterError('项目创建失败');
  return row.id;
}

/** 项目编码全局唯一（空编码不参与唯一性校验） */
async function assertCodeAvailable(code: string, excludeId: number): Promise<void> {
  const c = code.trim();
  if (!c) return;
  const row = await queryOne<{ n: number }>(
    'SELECT COUNT(*) AS n FROM project WHERE code = $1 AND id <> $2', [c, excludeId]);
  if ((row?.n ?? 0) > 0) throw new AdapterError(`项目编码「${c}」已被使用`);
}

async function upsertSource(projectId: number, kind: SourceKind, s: ProjectSource): Promise<void> {
  // updated_at 显式刷新（AGENTS.md DB 规范；REQ-2026-1014 补列后 INSERT 侧靠列默认值）
  await query(
    `INSERT INTO project_source (project_id, kind, provider, locator, selected) VALUES ($1, $2, $3, $4::jsonb, $5::jsonb)
     ON CONFLICT (project_id, kind) DO UPDATE SET provider = EXCLUDED.provider, locator = EXCLUDED.locator, selected = EXCLUDED.selected, updated_at = NOW()`,
    [projectId, kind, s.provider, JSON.stringify(s.locator ?? {}), JSON.stringify(s.selected ?? [])]);
}

export async function listProjects(): Promise<ProjectDto[]> {
  const prows = await query<ProjectRow>(
    'SELECT p.id, p.name, p.description, p.business_context, p.code, p.owner, p.status, p.created_at, p.updated_at, ' +
    '(SELECT COUNT(*) FROM requirement r WHERE r.project_id = p.id) AS requirement_count ' +
    'FROM project p ORDER BY p.id');
  const [srows, pauseMap] = await Promise.all([
    query<SourceRow>('SELECT project_id, kind, provider, locator, selected FROM project_source'),
    // REQ-2026-1555（设计 §3.4）：pause:p% 键一次批量查询填充 pauseState（不逐项目 N 次查询）
    listPauseStates(),
  ]);
  const byProject = new Map<number, SourceRow[]>();
  for (const s of srows) {
    const list = byProject.get(s.project_id) ?? [];
    list.push(s);
    byProject.set(s.project_id, list);
  }
  return prows.map(p => ({
    id: p.id,
    name: p.name,
    description: p.description,
    businessContext: p.business_context ?? '',
    code: p.code ?? '',
    owner: p.owner ?? '',
    status: (p.status === 'archived' ? 'archived' : 'active') as ProjectStatus,
    sources: Object.fromEntries(
      (byProject.get(p.id) ?? []).map(s => [s.kind, {
        provider: s.provider,
        locator: typeof s.locator === 'string' ? JSON.parse(s.locator || '{}') : (s.locator ?? {}),
        selected: typeof s.selected === 'string' ? JSON.parse(s.selected || '[]') : (s.selected ?? []),
      }])),
    requirementCount: Number(p.requirement_count ?? 0),
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    pauseState: pauseMap.get(p.id) ?? 'running',
  }));
}

export async function getProject(id: number): Promise<ProjectDto> {
  const all = await listProjects();
  const p = all.find(x => x.id === id);
  if (!p) throw new AdapterError(`项目不存在：${id}`);
  return p;
}

export async function createProject(input: ProjectInput, creator?: { id: number; role: string; displayName: string; username: string }): Promise<ProjectDto> {
  await assertCodeAvailable(input.code, 0);
  // 负责人：普通成员创建固定为自己（displayName 兜底 username，忽略表单值）；admin 由表单从「用户管理」人员中挑选（可为空）
  const owner = creator && creator.role !== 'admin'
    ? (creator.displayName || creator.username)
    : input.owner.trim();
  const id = await insertProject({ ...input, owner });
  // 新项目默认沿用全局 providers，避免开箱空白（用户可在项目配置里调整）；
  // 代码库/流水线源默认「仅已挑选」（locator.mode='pick'）严格归属：只展示显式纳入与自动绑定的资源，
  // 不再默认展示平台全部仓库/流水线（REQ-2026-1014：cicd 对齐 repo 既有设计，未导入任何流水线时列表为空）
  const p = await getProviders();
  await upsertSource(id, 'req', { provider: p.req, locator: {}, selected: [] });
  await upsertSource(id, 'repo', { provider: p.repo, locator: { mode: 'pick' }, selected: [] });
  await upsertSource(id, 'cicd', { provider: p.cicd, locator: { mode: 'pick' }, selected: [] });
  await upsertSource(id, 'agent', { provider: 'agentcore', locator: {}, selected: [] });
  // 普通成员自建项目：写入授权行（可见；角色显式 developer——创建者同时是负责人，
  // 有效角色仍为 manager，行为不变，REQ-2026-1489）
  if (creator && creator.role !== 'admin') {
    await query(
      'INSERT INTO project_member (project_id, user_id, project_role) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [id, creator.id, 'developer']);
  }
  const dto = await getProject(id);
  // myRole（additive）：admin 创建 → admin；普通成员创建者固定为负责人 → manager
  if (creator) dto.myRole = creator.role === 'admin' ? 'admin' : 'manager';
  return dto;
}

export async function updateProject(id: number, input: ProjectInput): Promise<void> {
  await assertCodeAvailable(input.code, id);
  const affected = await exec(
    'UPDATE project SET name = $1, description = $2, business_context = $3, code = $4, owner = $5, status = $6, updated_at = NOW() WHERE id = $7',
    [input.name, input.description, input.businessContext, input.code.trim() || null, input.owner.trim(), input.status, id]);
  if (affected === 0) throw new AdapterError(`项目不存在：${id}`);
}

export async function deleteProject(id: number): Promise<void> {
  // 允许删除到零个项目（不再强制保留一个）；删除项目时级联清空其需求快照，
  // 项目下的需求/需求队列/事件/数据源/云资源/成员授权等随外键级联删除
  await query('DELETE FROM sync_snapshot WHERE "key" ~ (\':p\' || $1::text || \'$\')', [String(id)]);
  // REQ-2026-1555（设计 §3.4）：app_setting 无 FK，删除项目时清理 pause 键防孤儿（幂等）
  await deletePauseSetting(id);
  // 项目上下文包 P2：profile_settings:p<id> 键同款防孤儿清理（pause 先例）
  await query('DELETE FROM app_setting WHERE "key" = $1', ['profile_settings:p' + id]);
  await query('DELETE FROM project WHERE id = $1', [id]);
}

export async function updateSource(
  projectId: number, kind: SourceKind, source: ProjectSource,
): Promise<ProjectDto> {
  await getProject(projectId); // 确保存在
  // REQ-2026-1703：repo 源保存前记录可见绑定集（与索引同口径 resolveBoundRepos；只读本机快照，
  // syncIfMissing:false 不发起远端同步，保证导入接口立即返回）。保存后比对出新增仓库 →
  // fire-and-forget 触发一次索引刷新（trigger='import'，同项目单飞合并批量导入；构建中途新增由补跑覆盖）。
  // 仅改引用（provider/locator/挑选调整）而无新增仓库时不触发。
  // 云效自动发现绑定（poller-service）虽经本函数落绑定，但绑定先于快照整刷，本差分解析不到新仓库、
  // 不在此触发（评审 N1）；由 poller 在快照刷新成功后对该轮绑定项目补偿触发（discoverYunxiaoRepos）。
  const before: BoundRepo[] = kind === 'repo'
    ? await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => [])
    : [];
  await upsertSource(projectId, kind, source);
  if (kind === 'repo') {
    const after = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => [] as BoundRepo[]);
    const prev = new Set(before.map(r => r.provider + '|' + r.repoId));
    const added = after.filter(r => !prev.has(r.provider + '|' + r.repoId));
    if (added.length) {
      console.log(`[code-index] 项目 ${projectId} 新增 ${added.length} 个代码库绑定，后台自动触发索引刷新（trigger=import）`);
      void refreshProjectIndex(projectId, 'import').catch(() => undefined);
    }
  }
  return getProject(projectId);
}

/* ---------- 用户 ↔ 项目授权（REQ-2026-1489 角色化） ----------
 * project_member 记录「谁可见哪个项目 + 项目内角色」：普通成员仅能看到被授权的项目，admin 可见全部。
 * project_role：line_admin = 产线管理员（REQ-2026-1727，所辖产线内与 manager 同档）；developer = 需求类写操作；viewer = 仅浏览；
 * 平台管理权归 admin，产线管理权归 admin、项目负责人与所辖产线 line_admin。
 * 授权由 admin 维护（见 routes/users.ts 的 /api/users/:id/projects）。
 */

/** 某用户被授权的项目 id 列表（兼容保留：授权接口旧字段 projectIds 的数据源） */
export async function listUserProjectIds(userId: number): Promise<number[]> {
  const rows = await query<{ project_id: number }>(
    'SELECT project_id FROM project_member WHERE user_id = $1 ORDER BY project_id', [userId]);
  return rows.map(r => r.project_id);
}

/** 某用户被授权的项目 + 角色列表（授权接口新形态 projects 字段的数据源） */
export async function listUserProjectRoles(userId: number): Promise<ProjectRoleEntry[]> {
  const rows = await query<{ project_id: number; project_role: string }>(
    'SELECT project_id, project_role FROM project_member WHERE user_id = $1 ORDER BY project_id', [userId]);
  return rows.map(r => ({ projectId: r.project_id, projectRole: normalizeProjectRole(r.project_role) }));
}

/**
 * 依「负责人（owner）」字段匹配出的项目 id 列表。
 * owner 存的是 display_name（创建时前端用 u.displayName || u.username 落库），
 * 故用当前用户的 display_name 与 username 双向匹配（忽略大小写、去首尾空格），
 * 使「负责人」自动获得该项目的可见与管理权限，无需再手工维护 project_member。
 */
async function ownedProjectIds(userId: number): Promise<number[]> {
  const u = await queryOne<{ display_name: string; username: string }>(
    'SELECT display_name, username FROM app_user WHERE id = $1', [userId]);
  if (!u) return [];
  const keys = [...new Set([u.display_name, u.username].map(s => s.trim()).filter(Boolean))];
  if (!keys.length) return [];
  const rows = await query<{ id: number }>(
    'SELECT id FROM project WHERE LOWER(TRIM(owner)) = ANY($1::text[])',
    [keys.map(k => k.toLowerCase())]);
  return rows.map(r => r.id);
}

/** 全量成员授权关系（admin 用于列表展示）：projectIds 兼容保留，projects 为带角色新字段（additive） */
export async function listProjectMemberships(): Promise<Array<{ userId: number; projectIds: number[]; projects: ProjectRoleEntry[] }>> {
  const rows = await query<{ user_id: number; project_id: number; project_role: string }>(
    'SELECT user_id, project_id, project_role FROM project_member ORDER BY user_id, project_id');
  const map = new Map<number, ProjectRoleEntry[]>();
  for (const r of rows) {
    const list = map.get(r.user_id) ?? [];
    list.push({ projectId: r.project_id, projectRole: normalizeProjectRole(r.project_role) });
    map.set(r.user_id, list);
  }
  return [...map.entries()].map(([userId, projects]) => ({
    userId, projectIds: projects.map(p => p.projectId), projects,
  }));
}

/** 重置某用户的授权项目集合（带角色；仅保留存在的项目 id，避免外键失败）。
 *  全量重置语义不变：先删后插；同项目重复条目以最后一条为准。
 *  UPSERT 显式刷新 updated_at（AGENTS.md DB 规范；REQ-2026-1489） */
export async function setUserProjectRoles(userId: number, entries: ProjectRoleEntry[]): Promise<void> {
  const byProject = new Map<number, ProjectRole>();
  for (const e of entries) byProject.set(e.projectId, e.projectRole);
  await query('DELETE FROM project_member WHERE user_id = $1', [userId]);
  if (!byProject.size) return;
  const rows = await query<{ id: number }>('SELECT id FROM project WHERE id = ANY($1)', [[...byProject.keys()]]);
  for (const { id } of rows) {
    await query(
      'INSERT INTO project_member (project_id, user_id, project_role) VALUES ($1, $2, $3) ' +
      'ON CONFLICT (project_id, user_id) DO UPDATE SET project_role = EXCLUDED.project_role, updated_at = NOW()',
      [id, userId, byProject.get(id)]);
  }
}

/** 解析用户在某项目的有效角色（REQ-2026-1489 门禁判定口径；REQ-2026-1727 授权行含 line_admin）：
 *  负责人 → manager（项目内等同 admin）；授权行 → project_role（line_admin|developer|viewer）；
 *  无授权且非负责人 → null（项目不可见）。授权行按 project_id 隔离，line_admin 不跨产线传递。
 *  平台 admin 由门禁层直通，不经本函数。 */
export async function resolveProjectRole(userId: number, projectId: number): Promise<EffectiveProjectRole | null> {
  if ((await ownedProjectIds(userId)).includes(projectId)) return 'manager';
  const row = await queryOne<{ project_role: string }>(
    'SELECT project_role FROM project_member WHERE user_id = $1 AND project_id = $2', [userId, projectId]);
  if (!row) return null;
  return normalizeProjectRole(row.project_role);
}

/** 用户可见项目：admin 全部；普通成员 = 被授权（project_member，任意角色）+ 其担任「负责人」的项目。
 *  可见性口径不变（REQ-2026-1489）；每个项目附加当前用户有效角色 myRole（additive，前端口径同源） */
export async function listVisibleProjects(user: { id: number; role: string }): Promise<ProjectDto[]> {
  if (user.role === 'admin') return (await listProjects()).map(p => ({ ...p, myRole: 'admin' as const }));
  const roleMap = new Map((await listUserProjectRoles(user.id)).map(r => [r.projectId, r.projectRole]));
  const owned = await ownedProjectIds(user.id);
  const ids = new Set<number>([...roleMap.keys(), ...owned]);
  if (!ids.size) return [];
  const all = await listProjects();
  return all.filter(p => ids.has(p.id)).map(p => ({
    ...p,
    myRole: owned.includes(p.id) ? 'manager' as const : (roleMap.get(p.id) ?? 'developer'),
  }));
}

export async function mergeIntoSelected(projectId: number, kind: 'repo' | 'cicd', resId: string, instance?: string): Promise<boolean> {
  const proj = (await listProjects()).find(p => p.id === projectId);
  if (!proj) return false;
  const kindKey = kind === 'repo' ? 'codeup' : 'flow';
  const src = proj.sources[kind];
  const provider = String(src?.provider ?? '');
  // 仅当该项目此源指向云效（codeup/flow 或其多实例变体 codeup-X / flow-X）才并入挑选清单
  if (provider !== kindKey && !provider.startsWith(kindKey + '-')) return false;
  // 显式指定实例（探查源自某实例）时，还需匹配项目绑定的实例名
  if (instance && instance.trim() && provider !== instance.trim()) return false;
  const expect = instance && instance.trim() ? instance.trim() : provider;
  const cur: unknown[] = Array.isArray(src?.selected) ? [...src.selected] : [];
  if (cur.includes(resId)) return true;
  // 严格归属（locator.mode='pick'）：清单为空 = 未展示任何仓库，基线应为空而不是「全部可见」，避免自动绑定把全量仓库拉进挑选清单
  const mode = ((src?.locator as Record<string, unknown> | undefined) ?? {}).mode;
  const next = cur.length ? cur : (mode === 'pick' ? [] : await currentVisibleIds(kind, expect));
  if (!next.includes(resId)) next.push(resId);
  await updateSource(projectId, kind, { provider, locator: src?.locator ?? {}, selected: next });
  return true;
}

/** 当前可见全集（前端 id 形态）：repo → 'cd-<id>'；cicd → 'flow-<pipelineId>'；按实例快照 key 隔离 */
async function currentVisibleIds(kind: 'repo' | 'cicd', instance?: string): Promise<string[]> {
  const key = (instance && instance.trim()) || (kind === 'repo' ? 'codeup' : 'flow');
  const raw = await getSnapshotRaw(key);
  if (!Array.isArray(raw)) return [];
  return kind === 'repo'
    ? raw.filter((r: any) => r && r.id != null).map((r: any) => 'cd-' + String(r.id))
    : raw.filter((p: any) => p && p.pipelineId != null).map((p: any) => 'flow-' + String(p.pipelineId));
}

async function getSnapshotRaw(key: string): Promise<unknown> {
  const r = await queryOne<{ data: unknown }>('SELECT data FROM sync_snapshot WHERE "key" = $1', [key]);
  return r?.data ?? null;
}
