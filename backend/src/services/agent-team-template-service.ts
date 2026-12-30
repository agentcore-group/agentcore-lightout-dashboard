import { createHash } from 'node:crypto';
import { z } from 'zod';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { requireProjectAgentCtx } from './agent-team-service';
import { RESOURCE_MANIFEST_CLAUSE, RESOURCE_MANIFEST_MARKER } from './task-resource-manifest';
import { getTeam, getAgentConfigDetail } from '../adapters/agentcore';
import { getManagedAgentSpecification } from '../adapters/managed-agent-admin';
import {
  getModelConnection, getMcp, listCredentials, listMcps, listModelConnections, listUsers,
  type AgentcoreAdminCtx,
} from '../adapters/agentcore-admin';

/**
 * Agent 团队模板（REQ-2026-1598，唯一契约 = docs/design/2026-12-19-req-2026-1598-agent-team-template.md）：
 * 平台级资产（跨项目复用），manifest = 脱敏创建清单同构（按名引用，零密钥）。
 * 两条采集路径：B = 创建时另存（provision 成功尾部寄生调用，本服务不 import provision-service，ctx 以参数传入）；
 * C = 运行团队导出（同步只读回读矩阵）。模板创建零新编排——前端预填既有向导后走既有 POST create。
 * 密钥零落库（P0）：manifest/资产/DTO/日志不含任何密码/apiKey/认证值/connectorServiceAccountKey。
 */

/* ==================== 常量与 zod（设计 §3.1 冻结代码） ==================== */

/** 模板名：trim 后 1–64 字符，禁换行/控制字符（仿 roleBody 先例 routes/agent-teams.ts）；允许中文 */
export const templateNameBody = z.object({
  name: z.string().trim().min(1, '模板名不能为空').max(64, '模板名长度不能超过 64 个字符')
    .refine(v => !/[\u0000-\u001f\u007f]/.test(v), '模板名不能包含换行或控制字符'),
  description: z.string().trim().max(256).optional(),
  /** 同名覆盖：仅 admin（路由层校验）；缺省 false → 撞名 422 */
  overwrite: z.boolean().optional(),
});

// REQ-2026-1693：v1 manifest schema 抽取至 domain/team-template-manifest（纯模块，构建脚本共享）；此处导入并再导出，既有消费方零改动
import { teamTemplateManifest, TEAM_TEMPLATE_SCHEMA_VERSION as _SCHEMA_V, type TeamTemplateManifest } from '../domain/team-template-manifest';
export { teamTemplateManifest, type TeamTemplateManifest };
export const TEAM_TEMPLATE_SCHEMA_VERSION = _SCHEMA_V;

function formatIssuePath(path: (string | number)[]): string {
  return path.reduce<string>((acc, seg) => (typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : String(seg)), '');
}

/** manifest 写入前自检：ZodError → 422 中文 detail（设计 §3.6「团队配置不完整：{字段路径 }{zod 首条消息}」） */
function parseManifest(raw: unknown): TeamTemplateManifest {
  try {
    return teamTemplateManifest.parse(raw);
  } catch (e) {
    if (e instanceof z.ZodError) {
      const first = e.issues[0];
      const where = first?.path.length ? formatIssuePath(first.path) + ' ' : '';
      throw new AdapterError('团队配置不完整：' + where + (first?.message || '形状非法'));
    }
    throw e;
  }
}

/* ==================== 纳管契约剥离（设计 §3.3.4 冻结纯函数） ==================== */

/** 导出时剥离自动注入的纳管契约（task-resource-manifest 常量单一来源）：
 *  ① instruction 含 RESOURCE_MANIFEST_CLAUSE 逐字子串 → 移除该子串并 trimEnd（appendAgentInstruction
 *     追加形态为 trimEnd + '\n\n' + CLAUSE + '\n'，移除后残留空白一并清理）；
 *  ② 含 MARKER 但 CLAUSE 非逐字（被人工改写）→ 原样保留 + warning「契约条款被改写，未自动剥离」；
 *     模板创建绑定时 injectTeamContract 按 MARKER 幂等跳过，不会叠加第二份契约（正确性无虞，仅提示）。 */
export function stripContractClause(instruction: string): { text: string; warning?: string } {
  if (instruction.includes(RESOURCE_MANIFEST_CLAUSE)) {
    return { text: instruction.replace(RESOURCE_MANIFEST_CLAUSE, '').trimEnd() };
  }
  if (instruction.includes(RESOURCE_MANIFEST_MARKER)) {
    return { text: instruction, warning: '契约条款被改写，未自动剥离' };
  }
  return { text: instruction };
}

/* ==================== 行/DTO 形状 ==================== */

interface TemplateRow {
  id: string;                    // BIGINT：pg 驱动返回字符串
  name: string;
  description: string;
  schema_version: number;
  manifest: unknown;
  source_project_id: number | null;
  source_team_id: string | null;
  source_provision_id: string | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

interface AssetRow { name: string; sha256: string; size_bytes: number; data: Buffer }

/** 摘要 DTO（设计 §3.4：列表不含 manifest 全文——提示词可达 20×20000 字符，列表轻量化） */
export interface TemplateSummaryDto {
  id: number;
  name: string;
  description: string;
  schemaVersion: number;
  teamName: string;
  region: string | null;
  workspaceId: string | null;
  agentCount: number;
  skillCount: number;
  mcpCount: number;
  credentialCount: number;
  sourceProjectId: number | null;
  sourceTeamId: string | null;
  createdBy: number | null;
  createdAt: string;
  updatedAt: string;
  /** REQ-2026-1693 additive：包剖面格式版本（无包剖面的旧模板缺省该键；旧消费方忽略） */
  packageFormatVersion?: number;
  /** REQ-2026-1693 additive：Skill 实物资产齐全（全部 upload+zipAsset 且资产行齐全）= 可导出完整包 */
  hasPackage: boolean;
}

/** secretsRequired（派生 DTO 字段，不落库；单一事实源 = manifest，设计 §2.2） */
export interface SecretsRequired {
  modelApiKey: boolean;
  mcpAuth: string[];
  credentialValues: string[];
  connectorKeys: string[];
  userPasswords: string[];
  /** REQ-2026-1598 设计 delta：成员单独使用、且与团队默认连接不同的模型连接（按连接名聚合使用它的成员） */
  modelConnectionKeys: Array<{ connectionName: string; agents: string[] }>;
}

export interface TemplateDetailDto extends TemplateSummaryDto {
  manifest: TeamTemplateManifest;
  secretsRequired: SecretsRequired;
  assets: Array<{ name: string; sha256: string; sizeBytes: number }>;
}

function deriveSecretsRequired(m: TeamTemplateManifest): SecretsRequired {
  const teamConnection = m.model.connectionName || m.model.name;
  const modelConnectionKeys: Array<{ connectionName: string; agents: string[] }> = [];
  for (const a of [m.leader, ...m.workers]) {
    if (!a.model) continue;
    const connectionName = a.model.connectionName || a.model.name;
    if (connectionName === teamConnection) continue;
    let entry = modelConnectionKeys.find(x => x.connectionName === connectionName);
    if (!entry) { entry = { connectionName, agents: [] }; modelConnectionKeys.push(entry); }
    if (!entry.agents.includes(a.name)) entry.agents.push(a.name);
  }
  return {
    modelApiKey: true,   // 新建连接需填；模板创建向导选中「复用已有连接」时前端隐藏该项
    mcpAuth: m.mcps.filter(x => x.source === 'new' && x.authEnabled).map(x => x.name),
    credentialValues: m.credentials.map(c => c.name),
    connectorKeys: [m.leader, ...m.workers].filter(a => a.harness?.type === 'qodercli').map(a => a.name),
    userPasswords: [m.admin.userName, ...m.members.map(x => x.userName)],
    modelConnectionKeys,
  };
}

/** 摘要投影（列表用）：manifest 只做防御式读取，不做全文 zod parse（轻量化）。
 *  assetCount = 该模板 skill_zip 资产行数（REQ-2026-1693 hasPackage 判定用；缺省 0） */
function toSummary(r: TemplateRow, assetCount = 0): TemplateSummaryDto {
  const m = (r.manifest || {}) as Record<string, unknown>;
  const arrLen = (k: string): number => (Array.isArray(m[k]) ? (m[k] as unknown[]).length : 0);
  const strOrNull = (k: string): string | null => (typeof m[k] === 'string' && (m[k] as string) ? (m[k] as string) : null);
  // REQ-2026-1693 additive：包剖面（packageProfiles）防御式读取；旧模板无该键 → packageFormatVersion 缺省
  const profiles = (m.packageProfiles && typeof m.packageProfiles === 'object' ? m.packageProfiles : null) as Record<string, unknown> | null;
  const pfv = profiles && typeof profiles.packageFormatVersion === 'number' ? profiles.packageFormatVersion : undefined;
  const skills = Array.isArray(m.skills) ? (m.skills as Array<Record<string, unknown>>) : [];
  const hasPackage = skills.length > 0 && assetCount >= skills.length
    && skills.every(s => s.source === 'upload' && s.zipAsset && typeof s.zipAsset === 'object');
  return {
    id: Number(r.id),
    name: r.name,
    description: r.description,
    schemaVersion: r.schema_version,
    teamName: String(m.teamName ?? ''),
    region: strOrNull('region'),
    workspaceId: strOrNull('workspaceId'),
    agentCount: 1 + arrLen('workers'),
    skillCount: arrLen('skills'),
    mcpCount: arrLen('mcps'),
    credentialCount: arrLen('credentials'),
    sourceProjectId: r.source_project_id == null ? null : Number(r.source_project_id),
    sourceTeamId: r.source_team_id,
    createdBy: r.created_by == null ? null : Number(r.created_by),
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    ...(pfv !== undefined ? { packageFormatVersion: pfv } : {}),
    hasPackage,
  };
}

function toDetail(r: TemplateRow, manifest: TeamTemplateManifest, assets: Array<{ name: string; sha256: string; sizeBytes: number }>): TemplateDetailDto {
  return { ...toSummary(r, assets.length), manifest, secretsRequired: deriveSecretsRequired(manifest), assets };
}

/** 唯一键冲突（23505）→ 中文可操作 detail（并发撞名兜底，预检之外的第二道闸） */
function isUniqueViolation(e: unknown): boolean {
  return (e as { code?: string }).code === '23505';
}

/* ==================== 模板库 CRUD（设计 §3.4） ==================== */

/** 全量列表（摘要 DTO，不含 manifest 全文）；REQ-2026-1693 additive：资产计数供 hasPackage 判定 */
export async function listTemplates(): Promise<TemplateSummaryDto[]> {
  const rows = await query<TemplateRow>('SELECT * FROM agent_team_template ORDER BY id');
  const counts = await query<{ template_id: string; n: string }>(
    `SELECT template_id, COUNT(*) AS n FROM agent_team_template_asset WHERE kind = 'skill_zip' GROUP BY template_id`);
  const countMap = new Map(counts.map(c => [Number(c.template_id), Number(c.n)]));
  return rows.map(r => toSummary(r, countMap.get(Number(r.id)) ?? 0));
}

/** 详情 DTO：摘要 + manifest 全文 + secretsRequired（派生）+ assets 元数据（不含 zip 本体）。
 *  D2 返修（QA 实测重大偏差）：additive 透传 packageProfiles——parseManifest 的 zod strip 会丢弃未知键，
 *  而 FE 包流程守卫依赖 manifest.packageProfiles（views-team-templates.js buildTemplatePrefill/查看抽屉、
 *  views-agent-teams.js isPackageFlow）。此处在 stripped v1 manifest 之外显式回填 DB 原始键：
 *  v1 schema/既有字段零改动；非包模板无该键 → 输出与改前逐字一致（additive 守卫）。 */
export async function getTemplate(id: number): Promise<TemplateDetailDto> {
  const row = await queryOne<TemplateRow>('SELECT * FROM agent_team_template WHERE id = $1', [id]);
  if (!row) throw new AdapterError('模板不存在或已删除');
  if (row.schema_version !== TEAM_TEMPLATE_SCHEMA_VERSION) throw new AdapterError('模板版本过新，请升级服务');
  const manifest = parseManifest(row.manifest) as TeamTemplateManifest & { packageProfiles?: Record<string, unknown> };
  const rawProfiles = (row.manifest as Record<string, unknown> | null)?.packageProfiles;
  if (rawProfiles && typeof rawProfiles === 'object' && !Array.isArray(rawProfiles)) {
    manifest.packageProfiles = rawProfiles as Record<string, unknown>;
  }
  const assets = await query<Pick<AssetRow, 'name' | 'sha256' | 'size_bytes'>>(
    'SELECT name, sha256, size_bytes FROM agent_team_template_asset WHERE template_id = $1 ORDER BY id', [id]);
  return toDetail(row, manifest, assets.map(a => ({ name: a.name, sha256: a.sha256, sizeBytes: a.size_bytes })));
}

/** zip 资产（仅模板预填专用；zip 只进响应体，与创建向导 upload 同语义；路由层置 Cache-Control: no-store） */
export async function getTemplateAsset(id: number, name: string): Promise<{ name: string; sha256: string; sizeBytes: number; zipBase64: string }> {
  const row = await queryOne<TemplateRow>('SELECT id FROM agent_team_template WHERE id = $1', [id]);
  if (!row) throw new AdapterError('模板不存在或已删除');
  const asset = await queryOne<AssetRow>(
    'SELECT name, sha256, size_bytes, data FROM agent_team_template_asset WHERE template_id = $1 AND kind = \'skill_zip\' AND name = $2',
    [id, name]);
  if (!asset) throw new AdapterError('模板资产不存在');
  return { name: asset.name, sha256: asset.sha256, sizeBytes: asset.size_bytes, zipBase64: asset.data.toString('base64') };
}

/** 删除（admin 门禁在路由层）；资产 FK CASCADE 级联删除 */
export async function deleteTemplate(id: number): Promise<void> {
  const n = await exec('DELETE FROM agent_team_template WHERE id = $1', [id]);
  if (!n) throw new AdapterError('模板不存在或已删除');
}

/* ==================== 采集路径 B：创建时另存（设计 §3.2） ==================== */

/** 路径 B 输入（结构化镜像 ProvisionCtx 的非敏感子集 + ak/sk 内存凭证）：
 *  依赖方向冻结 provision-service → template-service（单向），本服务不 import provision-service，
 *  ctx 以参数传入（TypeScript 结构化兼容，ProvisionCtx 多余字段不受影响）。 */
export interface TemplateSaveCtx {
  provisionId: string;
  projectId: number;
  userId: number;
  ak: string;
  sk: string;
  region: string;
  workspaceId: string;
  teamName: string;
  admin: { userName: string; displayName?: string };
  members: Array<{ userName: string; displayName?: string }>;
  existingUserIds: string[];
  model: { connectionId?: string; name?: string; providerType?: string; endpoint?: string; protocol?: string; modelName: string };
  leader: TemplateAgentInput;
  workers: TemplateAgentInput[];
  skills: Array<{ source: 'upload' | 'existing' | 'market'; name?: string; zipBase64?: string; fileName?: string; targetVersion?: string; bindTo: string[] }>;
  mcps: Array<{ source: 'new' | 'existing'; name: string; type: 'DIRECT_PROXY' | 'HTTP_TO_MCP'; address?: string; protocol?: string; description?: string; authEnabled?: boolean; headerName?: string; authType?: string; bindTo: string[] }>;
  credentials: Array<{ name: string; credentialType: 'apiKey'; description?: string; bindTo: string[] }>;
  saveAsTemplate: { name: string; description?: string };
}
interface TemplateAgentInput {
  name: string;
  instruction?: string;
  harness?: { type: string; connectorServiceAccountName?: string; connectorServiceAccountKey?: string };
  spec: string;
  hpa: { minSandboxCount: number; maxSandboxCount: number; maxConcurrentSessionsPerSandbox: number; sessionTtlSeconds: number };
  /** REQ-2026-1598 设计 delta：逐 Agent 模型（内存入参；apiKey 绝不进 manifest，投影时只取连接定义与模型名） */
  model?: { connectionId?: string; name?: string; providerType?: string; endpoint?: string; protocol?: string; apiKey?: string; modelName: string };
}

/** result 最小结构（ResultRecord 结构化兼容）：upload skill 真实 name/version 同序回填（设计 §9.3） */
export interface TemplateProvisionResult {
  modelConnectionId?: string;
  teamId?: string;
  skills?: Array<{ name: string; version: string; bindTo: string[] }>;
}

const ZIP_MAX_BYTES = 30 * 1024 * 1024;    // 单 zip ≤30MB（与前端及平台 maxSize 同口径）
const ZIP_TOTAL_MAX_BYTES = 100 * 1024 * 1024; // 单模板 zip 合计 ≤100MB

/** harness 白名单投影：仅 type + connectorServiceAccountName，Key 绝不拷贝（§2.3 冻结表） */
function projectHarness(h?: TemplateAgentInput['harness']): { type: string; connectorServiceAccountName?: string } | undefined {
  if (!h?.type) return undefined;
  return { type: h.type, ...(h.connectorServiceAccountName ? { connectorServiceAccountName: h.connectorServiceAccountName } : {}) };
}

/** D1 修复（QA 缺陷修复轮，设计 §3.3.2 Amendment）：连接定义读回——GetModelConnection 详情优先，
 *  缺失键逐一回落 ListModelConnections 按 connectionId 匹配条目（平台清单 items[] 原生携带
 *   providerType/protocol/endpoint，见 REQ-2026-1016 设计 §API 探查）；数据全来自平台、不造数。
 *  两来源均不完整返回 null（protocol 先经 D1-R 归一化映射，不可映射视同不完整），由调用门决定各自 422 文案。 */
/** D1-R 修复（TL 补充裁决 2026-12-19，设计 §3.3.2 Amendment 二，映射表冻结）：协议读侧归一化。
 *  平台读侧返回显示形（如 "OpenAI/v1"——前端 AT_PROTOCOL_OPTIONS 的 label 形，value=openai），
 *  与创建侧写入的 value 形（openai/anthropic）不对称（QA 复验根因实锤 rv-wizard-connections.json）。
 *  冻结映射：取合并后 protocol 原始值，trim + 小写后按序匹配——
 *    含 "openai" → 'openai'；含 "anthropic" 或 "claude" → 'anthropic'；均不命中 → null（视同不完整）。
 *  归一是平台显示形 → 契约枚举的确定性映射，数据仍来自平台、不造数；manifest 仍存枚举形（契约形状不变）；
 *  归一只在读回边界，写入侧（createTeamBody/createModelConnection 等）零变化。 */
function normalizeProtocol(raw: string): 'openai' | 'anthropic' | null {
  const v = raw.trim().toLowerCase();
  if (v.includes('openai')) return 'openai';
  if (v.includes('anthropic') || v.includes('claude')) return 'anthropic';
  return null;
}

type ModelConnectionList = Awaited<ReturnType<typeof listModelConnections>>;
type ModelConnectionDef = { name: string; providerType: string; endpoint: string; protocol: 'openai' | 'anthropic' };

async function readConnectionDefinition(
  rt: AgentcoreAdminCtx, connectionId: string,
  connList?: ModelConnectionList,   // REQ-2026-1598 设计 delta：已拉取的连接清单（多连接读回时复用，避免重复拉取）
): Promise<ModelConnectionDef | null> {
  const full = await getModelConnection(rt, connectionId);
  const listItem = (connList || await listModelConnections(rt)).find(c => c.connectionId === connectionId);
  const name = full.name || listItem?.name || '';
  const providerType = full.providerType || listItem?.providerType || '';
  const endpoint = full.endpoint || listItem?.endpoint || '';
  // D1-R：详情与清单两来源合并后的 protocol 原始值先归一再入枚举校验（显示形 OpenAI/v1 → openai）
  const protocol = normalizeProtocol(full.protocol || listItem?.protocol || '');
  if (!name || !providerType || !endpoint || !protocol) return null;
  return { name, providerType, endpoint, protocol };
}

/** 模板规范化（REQ-2026-1598 设计 delta §3.1）：顶层 model = 成员有效模型的众数；
 *  并列取 Leader 的组合，Leader 不在并列集合内时取按成员顺序最先出现的组合。
 *  key =「连接|模型名」，连接标识口径由调用方决定（路径 C 用连接 ID；路径 B 用连接 ID 或连接名）。两条采集路径共用。 */
export function pickDefaultModelKey(members: Array<{ leader: boolean; key: string }>): string {
  const count = new Map<string, number>();
  members.forEach(m => count.set(m.key, (count.get(m.key) || 0) + 1));
  const max = Math.max(...count.values());
  const leaderKey = members.find(m => m.leader)?.key;
  const tied = members.map(m => m.key).filter((k, i, arr) => count.get(k) === max && arr.indexOf(k) === i);
  return leaderKey && tied.includes(leaderKey) ? leaderKey : tied[0];
}

/** 成员有效模型（两条采集路径内部的中介形状；connection 为不含 modelName 的连接定义） */
type MemberModelEntry = {
  name: string; leader: boolean; key: string; modelName: string;
  connection: Omit<TeamTemplateManifest['model'], 'modelName'>;
};

/** 路径 B：以 ctx 为源白名单投影构建 manifest（所有密码/密钥字段一律清空不拷贝），落库模板 + zip 资产。
 *  撞名不覆盖（冻结）：同名已存在 → AdapterError，由 provision 侧记 template 步骤 failed（provision 仍 succeeded）。 */
export async function saveTemplateFromProvision(ctx: TemplateSaveCtx, result: TemplateProvisionResult): Promise<{ id: number; name: string }> {
  const rt: AgentcoreAdminCtx = { region: ctx.region, workspaceId: ctx.workspaceId, ak: ctx.ak, sk: ctx.sk };
  const name = ctx.saveAsTemplate.name;

  // 撞名预检（并发兜底见 INSERT 23505 捕获）
  const dup = await queryOne<{ id: string }>('SELECT id FROM agent_team_template WHERE name = $1', [name]);
  if (dup) throw new AdapterError('模板名已存在，请换名或由管理员覆盖');

  // existingUserIds → 按名引用（解析失败 = 用户已被平台删除 → 步骤 failed 脱敏 detail，设计 §9.4）
  let existingUserNames: string[] = [];
  if (ctx.existingUserIds.length) {
    const users = await listUsers(rt);
    existingUserNames = ctx.existingUserIds.map(uid => {
      const u = users.find(x => x.userId === uid);
      if (!u) throw new AdapterError(`已有用户「${uid}」在工作空间中不存在（可能已被删除），无法另存为模板`);
      return u.name;
    });
  }

  // 连接清单惰性拉取（仅在需要读回复用连接定义时调用；多个成员连接共用一份）
  let connList: ModelConnectionList | undefined;
  const listConnections = async (): Promise<ModelConnectionList> => {
    if (!connList) connList = await listModelConnections(rt);
    return connList;
  };

  // model：复用连接经「详情优先 + 清单回落」补全定义 + connectionName（D1 修复，§3.3.2 Amendment）；新建连接恒带完整定义（§2.2 差异 2）
  let model: TeamTemplateManifest['model'];
  if (ctx.model.connectionId) {
    const def = await readConnectionDefinition(rt, ctx.model.connectionId, await listConnections());
    if (!def) throw new AdapterError('模型连接定义读回不完整，无法另存为模板');
    model = {
      connectionName: def.name, name: def.name, providerType: def.providerType,
      endpoint: def.endpoint, protocol: def.protocol, modelName: ctx.model.modelName,
    };
  } else {
    model = {
      connectionName: ctx.model.name, name: ctx.model.name!, providerType: ctx.model.providerType!,
      endpoint: ctx.model.endpoint!, protocol: ctx.model.protocol as 'openai' | 'anthropic', modelName: ctx.model.modelName,
    };
  }

  // REQ-2026-1598 设计 delta §4.6：逐 Agent 有效模型 → §3.1 规范化。成员沿用团队默认连接时复用其定义；
  // 成员自带连接时读回（复用）或取入参（新建）；apiKey 绝不拷贝
  const teamConnection: MemberModelEntry['connection'] = {
    connectionName: model.connectionName, name: model.name, providerType: model.providerType, endpoint: model.endpoint, protocol: model.protocol,
  };
  const teamConnectionKey = ctx.model.connectionId ? `id:${ctx.model.connectionId}` : `name:${ctx.model.name}`;
  const agents = [ctx.leader, ...ctx.workers];
  const memberEntries: MemberModelEntry[] = [];
  for (let i = 0; i < agents.length; i++) {
    const agent = agents[i];
    const m = agent.model;
    if (m?.connectionId) {
      const def = await readConnectionDefinition(rt, m.connectionId, await listConnections());
      if (!def) throw new AdapterError(`成员「${agent.name}」单独使用的模型连接定义读回不完整，无法另存为模板`);
      memberEntries.push({
        name: agent.name, leader: i === 0, key: `id:${m.connectionId}|${m.modelName}`, modelName: m.modelName,
        connection: { connectionName: def.name, name: def.name, providerType: def.providerType, endpoint: def.endpoint, protocol: def.protocol },
      });
    } else if (m?.name) {
      memberEntries.push({
        name: agent.name, leader: i === 0, key: `name:${m.name}|${m.modelName}`, modelName: m.modelName,
        connection: { connectionName: m.name, name: m.name, providerType: m.providerType!, endpoint: m.endpoint!, protocol: m.protocol as 'openai' | 'anthropic' },
      });
    } else {
      const modelName = m ? m.modelName : ctx.model.modelName;
      memberEntries.push({ name: agent.name, leader: i === 0, key: `${teamConnectionKey}|${modelName}`, connection: teamConnection, modelName });
    }
  }
  const defaultKey = pickDefaultModelKey(memberEntries.map(e => ({ leader: e.leader, key: e.key })));
  const memberModel = (e: MemberModelEntry): TeamTemplateManifest['model'] => ({ ...e.connection, modelName: e.modelName });
  const agentModels = new Map<string, TeamTemplateManifest['model']>();
  for (const e of memberEntries) {
    if (e.key === defaultKey) model = memberModel(e);
    else agentModels.set(e.name, memberModel(e));
  }

  // skills：upload 以 result.skills[i]（同序）回填真实 name/version；zipBase64 → Buffer → sha256 → 资产
  const skills: TeamTemplateManifest['skills'] = [];
  const assets: Array<{ name: string; sha256: string; sizeBytes: number; data: Buffer }> = [];
  let totalZip = 0;
  for (let i = 0; i < ctx.skills.length; i++) {
    const s = ctx.skills[i];
    if (s.source === 'upload') {
      const real = result.skills?.[i];
      if (!real?.name) throw new AdapterError('Skill 上传结果缺失（真实名称未返回），无法另存为模板');
      let zipAsset: { sha256: string; sizeBytes: number } | null = null;
      if (s.zipBase64) {
        const zip = Buffer.from(s.zipBase64, 'base64');
        if (zip.length > ZIP_MAX_BYTES || totalZip + zip.length > ZIP_TOTAL_MAX_BYTES) {
          throw new AdapterError('Skill zip 过大（单包 ≤30MB，模板合计 ≤100MB）');
        }
        totalZip += zip.length;
        const sha256 = createHash('sha256').update(zip).digest('hex');
        zipAsset = { sha256, sizeBytes: zip.length };
        // 同名资产去重（同模板内 uniq_atta；重名 upload 以最后一份为准）
        const existed = assets.findIndex(a => a.name === real.name);
        if (existed >= 0) assets.splice(existed, 1);
        assets.push({ name: real.name, sha256, sizeBytes: zip.length, data: zip });
      }
      skills.push({
        source: 'upload', name: real.name, fileName: s.fileName || '',
        ...( /^\d+\.\d+\.\d+$/.test(real.version) ? { targetVersion: real.version } : {}),
        zipAsset, bindTo: s.bindTo,
      });
    } else {
      skills.push({ source: s.source, name: s.name!, zipAsset: null, bindTo: s.bindTo });
    }
  }

  const raw = {
    teamName: ctx.teamName,
    region: ctx.region,
    workspaceId: ctx.workspaceId,
    admin: { userName: ctx.admin.userName, displayName: ctx.admin.displayName || '' },
    members: ctx.members.map(m => ({ userName: m.userName, displayName: m.displayName || '' })),
    existingUserNames,
    model,
    // leader instruction 原样（创建时未注入契约——注入发生在 importTeam 内作用于平台侧，ctx 是注入前原文，无需剥离）
    leader: { name: ctx.leader.name, instruction: ctx.leader.instruction || '', harness: projectHarness(ctx.leader.harness), spec: ctx.leader.spec, hpa: ctx.leader.hpa, ...(agentModels.has(ctx.leader.name) ? { model: agentModels.get(ctx.leader.name) } : {}) },
    workers: ctx.workers.map(w => ({ name: w.name, instruction: w.instruction || '', harness: projectHarness(w.harness), spec: w.spec, hpa: w.hpa, ...(agentModels.has(w.name) ? { model: agentModels.get(w.name) } : {}) })),
    skills,
    mcps: ctx.mcps.map(m => ({
      source: m.source, name: m.name, type: m.type, address: m.address || '',
      ...(m.protocol === 'SSE' || m.protocol === 'StreamableHTTP' ? { protocol: m.protocol } : {}),
      description: m.description || '', authEnabled: !!m.authEnabled, headerName: m.headerName || '',
      ...(m.authType === 'apiKey' || m.authType === 'bearer' || m.authType === 'basic' ? { authType: m.authType } : {}),
      bindTo: m.bindTo,
    })),
    credentials: ctx.credentials.map(c => ({ name: c.name, credentialType: c.credentialType, description: c.description || '', bindTo: c.bindTo })),
  };
  const manifest = parseManifest(raw);

  let row: TemplateRow | undefined;
  try {
    row = await queryOne<TemplateRow>(
      `INSERT INTO agent_team_template
         (name, description, schema_version, manifest, source_project_id, source_team_id, source_provision_id, created_by, created_at, updated_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8,NOW(),NOW())
       RETURNING *`,
      [name, ctx.saveAsTemplate.description || '', TEAM_TEMPLATE_SCHEMA_VERSION, JSON.stringify(manifest),
        ctx.projectId, result.teamId || null, ctx.provisionId, ctx.userId],
    );
  } catch (e) {
    if (isUniqueViolation(e)) throw new AdapterError('模板名已存在，请换名或由管理员覆盖');
    throw e;
  }
  if (!row) throw new AdapterError('模板保存失败（响应缺行），请重试');
  for (const a of assets) {
    await exec(
      `INSERT INTO agent_team_template_asset (template_id, kind, name, sha256, size_bytes, data, created_at, updated_at)
       VALUES ($1,'skill_zip',$2,$3,$4,$5,NOW(),NOW())`,
      [Number(row.id), a.name, a.sha256, a.sizeBytes, a.data],
    );
  }
  return { id: Number(row.id), name: row.name };
}

/* ==================== 采集路径 C：运行团队导出（设计 §3.3，同步只读） ==================== */

interface TeamBindingRow { region: string; workspace_id: string; team_name: string }

const DESCRIPTION_MAX = 256;

export function clipDescription(text: string): { text: string; clipped: boolean } {
  if (text.length <= DESCRIPTION_MAX) return { text, clipped: false };
  let cut = text.slice(0, DESCRIPTION_MAX);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return { text: cut, clipped: true };
}

/** spec → manifest agent 白名单投影（harness/spec/hpa 降级 + warning，设计 §3.3.1 回读矩阵）。
 *  返回 zod parse 前的宽松形状（hpa 只带合法键，缺省由 tplHpa default 回落）。 */
function projectAgentFromSpec(spec: Record<string, unknown>, name: string, warnings: string[]): { name: string; instruction: string; harness: { type: string; connectorServiceAccountName?: string }; spec: string; hpa: Record<string, number> } {
  const stripped = stripContractClause(String(spec.instruction ?? ''));
  if (stripped.warning) warnings.push(`成员「${name}」：${stripped.warning}`);

  // harness：只投影 type + configuration.connectorServiceAccountName；Key 绝不进 manifest
  const h = (spec.harness && typeof spec.harness === 'object' ? spec.harness : {}) as Record<string, unknown>;
  const hconf = (h.configuration && typeof h.configuration === 'object' ? h.configuration : {}) as Record<string, unknown>;
  const htype = typeof h.type === 'string' && h.type ? h.type : 'qwenpaw';
  const harness: { type: string; connectorServiceAccountName?: string } = { type: htype };
  if (hconf.connectorServiceAccountName) harness.connectorServiceAccountName = String(hconf.connectorServiceAccountName);

  const runtime = (spec.runtime && typeof spec.runtime === 'object' ? spec.runtime : {}) as Record<string, unknown>;
  const compute = (runtime.compute && typeof runtime.compute === 'object' ? runtime.compute : {}) as Record<string, unknown>;
  const cc = String(compute.computeClass ?? '');
  let specClass = 'INTERACTIVE';
  if (cc === 'INTERACTIVE' || cc === 'STANDARD' || cc === 'HEAVY') specClass = cc;
  else warnings.push(`成员「${name}」资源规格缺失或非法，已回落 INTERACTIVE`);

  // hpa：缺失/越界 → 只带合法键，zod default 回落 + warning
  const hpaRaw = (runtime.hpa && typeof runtime.hpa === 'object' ? runtime.hpa : {}) as Record<string, unknown>;
  const pick = (key: string, min: number, max: number): number | undefined => {
    const v = hpaRaw[key];
    return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max ? v : undefined;
  };
  let min = pick('minSandboxCount', 0, 100);
  let max = pick('maxSandboxCount', 0, 100);
  const conc = pick('maxConcurrentSessionsPerSandbox', 1, 100);
  const ttl = pick('sessionTtlSeconds', 20, 86400);
  if (min === undefined || max === undefined || conc === undefined || ttl === undefined) {
    warnings.push(`成员「${name}」弹性与会话配置缺失或越界，已回落缺省值`);
  }
  if ((min ?? 1) > (max ?? 10)) { min = undefined; max = undefined; warnings.push(`成员「${name}」最小实例数大于最大实例数，已回落缺省值`); }
  const hpa: Record<string, number> = {};
  if (min !== undefined) hpa.minSandboxCount = min;
  if (max !== undefined) hpa.maxSandboxCount = max;
  if (conc !== undefined) hpa.maxConcurrentSessionsPerSandbox = conc;
  if (ttl !== undefined) hpa.sessionTtlSeconds = ttl;

  return { name, instruction: stripped.text, harness, spec: specClass, hpa };
}

/** 路径 C 回读产物（REQ-2026-1693 抽取：落库导出与完整包导出共享同一回读矩阵） */
export interface TeamExportReadback {
  manifest: TeamTemplateManifest;
  warnings: string[];
  rt: AgentcoreAdminCtx;
  teamName: string;
}

/** 路径 C 回读矩阵（同步只读；读取顺序与 422 门逐字保持原实现）：
 *  getTeam → 逐 agent kind 门 → 全 managed 确认后逐 agent spec → 模型规范化 → 用户/技能/MCP/凭证矩阵。
 *  REQ-2026-1693 前为 exportTeamTemplate 内部逻辑，抽取后两条导出路径共用，行为零改动。 */
export async function collectTeamExport(projectId: number, teamId: string): Promise<TeamExportReadback> {
  const row = await queryOne<TeamBindingRow>(
    'SELECT region, workspace_id, team_name FROM project_agent_team WHERE project_id = $1 AND team_id = $2',
    [projectId, teamId]);
  if (!row) throw new AdapterError('该团队未导入到此项目');
  const { ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  const rt: AgentcoreAdminCtx = { region: row.region, workspaceId: row.workspace_id, ak, sk };
  const warnings: string[] = [];

  // 读取顺序冻结：getTeam → 逐 agent 顺序 getAgentConfigDetail（kind 门）→ 全 managed 确认后逐 agent spec → 名单各一次
  const detail = await getTeam(row.region, row.workspace_id, teamId, ak, sk, securityToken);
  const agents = detail.agents;
  if (agents.length > 21) throw new AdapterError('团队智能体成员超过 21 个，超出模板容量');
  const leaderRef = agents.find(a => a.teamRole === 'LEADER');
  if (!leaderRef) throw new AdapterError('团队缺少 LEADER 智能体，无法导出为模板');
  for (const a of agents) {
    const cfg = await getAgentConfigDetail(row.region, row.workspace_id, a.agentId, ak, sk, securityToken);
    if (cfg.kind !== 'managed') throw new AdapterError(`成员「${a.name}」为 external/custom 智能体，暂不支持导出为模板`);
  }
  const specs = new Map<string, Record<string, unknown>>();
  for (const a of agents) specs.set(a.agentId, await getManagedAgentSpecification(rt, a.agentId));

  // REQ-2026-1598 设计 delta §4.5：逐 Agent 模型——每个成员读取有效模型并规范化（§3.1）。
  // 任一成员模型读回不完整 → 点名 422（不猜测模型名）；覆盖成员的连接定义读回不完整同样点名 422
  const leaderSpec = specs.get(leaderRef.agentId)!;
  const effectiveModels = agents.map(a => {
    const m = (specs.get(a.agentId)!.model || {}) as Record<string, unknown>;
    const connectionId = String(m.modelConnectionId ?? '');
    const modelName = String(m.modelName ?? '');
    if (!connectionId || !modelName) throw new AdapterError(`成员「${a.name}」的模型配置读回不完整，无法导出`);
    return { name: a.name, leader: a.teamRole === 'LEADER', connectionId, modelName, key: `${connectionId}|${modelName}` };
  });
  const defaultKey = pickDefaultModelKey(effectiveModels.map(e => ({ leader: e.leader, key: e.key })));
  const connList = await listModelConnections(rt);
  const connectionDefs = new Map<string, ModelConnectionDef>();
  const connectionDefinitionOf = async (e: (typeof effectiveModels)[number]): Promise<ModelConnectionDef> => {
    let def = connectionDefs.get(e.connectionId);
    if (!def) {
      def = (await readConnectionDefinition(rt, e.connectionId, connList)) || undefined;
      if (!def) {
        throw new AdapterError(e.key === defaultKey
          ? '模型连接定义读回不完整，无法导出'
          : `成员「${e.name}」单独使用的模型连接定义读回不完整，无法导出`);
      }
      connectionDefs.set(e.connectionId, def);
    }
    return def;
  };
  const toModel = (e: (typeof effectiveModels)[number], def: ModelConnectionDef): TeamTemplateManifest['model'] => ({
    connectionName: def.name, name: def.name, providerType: def.providerType,
    endpoint: def.endpoint, protocol: def.protocol, modelName: e.modelName,
  });
  const defaultMember = effectiveModels.find(e => e.key === defaultKey)!;
  const model = toModel(defaultMember, await connectionDefinitionOf(defaultMember));
  const agentModels = new Map<string, TeamTemplateManifest['model']>();
  for (const e of effectiveModels) {
    if (e.key !== defaultKey) agentModels.set(e.name, toModel(e, await connectionDefinitionOf(e)));
  }

  // 用户：恰好 1 ADMIN 由平台保证，缺失 → 422；MEMBER 全记 members（平台无法区分新建/已有，模板创建统一后缀新建）
  const users = await listUsers(rt);
  const adminRef = detail.users.find(u => u.teamRole === 'ADMIN');
  if (!adminRef) throw new AdapterError('团队缺少 ADMIN 用户，无法导出为模板');
  const displayNameOf = (userId: string, userName: string): string =>
    users.find(u => u.userId === userId || u.name === userName)?.displayName || '';
  const admin = { userName: adminRef.name, displayName: displayNameOf(adminRef.userId, adminRef.name) };
  const members = detail.users.filter(u => u.teamRole === 'MEMBER')
    .map(u => ({ userName: u.name, displayName: displayNameOf(u.userId, u.name) }));

  // leader/workers：instruction 剥契约；harness/spec/hpa 白名单投影 + 降级 warning；
  // 单独模型的成员带 model（REQ-2026-1598 设计 delta §4.5；等于顶层 model 的成员不带该键）
  const withAgentModel = (a: ReturnType<typeof projectAgentFromSpec>): ReturnType<typeof projectAgentFromSpec> & { model?: TeamTemplateManifest['model'] } =>
    agentModels.has(a.name) ? { ...a, model: agentModels.get(a.name) } : a;
  const leader = withAgentModel(projectAgentFromSpec(leaderSpec, leaderRef.name, warnings));
  const workers = agents.filter(a => a.teamRole !== 'LEADER')
    .map(a => withAgentModel(projectAgentFromSpec(specs.get(a.agentId)!, a.name, warnings)));

  // skills：configuredSkills（兜底 spec.skills）按名去重 → 反查 bindTo；统一 existing + zipAsset:null（无 zip 下载原语）
  const skillMap = new Map<string, TeamTemplateManifest['skills'][number]>();
  for (const a of agents) {
    const spec = specs.get(a.agentId)!;
    const arr = Array.isArray(spec.configuredSkills) ? spec.configuredSkills
      : Array.isArray(spec.skills) ? spec.skills : null;
    if (!arr) {
      warnings.push(`成员「${a.name}」Skill 清单平台未返回，已记为空`);
      continue;
    }
    for (const s of arr as Array<Record<string, unknown>>) {
      const n = String(s.name ?? '');
      if (!n) continue;
      const e = skillMap.get(n) || { source: 'existing' as const, name: n, zipAsset: null, bindTo: [] as string[] };
      if (!e.bindTo.includes(a.name)) e.bindTo.push(a.name);
      skillMap.set(n, e);
    }
  }
  if (skillMap.size) warnings.push('Skill 统一按工作空间引用记录；跨空间模板创建需重新选择或补传 zip');

  // mcps：spec.tools[type=MCP].name → listMcps 匹配 → 扩展 getMcp 定义骨架（auth 只投影 enabled/headerName/authType）
  const mcpList = await listMcps(rt);
  const mcpMap = new Map<string, TeamTemplateManifest['mcps'][number]>();
  for (const a of agents) {
    const spec = specs.get(a.agentId)!;
    const tools = (Array.isArray(spec.tools) ? spec.tools : []) as Array<Record<string, unknown>>;
    for (const t of tools) {
      if (String(t.type ?? '') !== 'MCP') continue;
      const n = String(t.name ?? '');
      if (!n) continue;
      const cached = mcpMap.get(n);
      if (cached) { if (!cached.bindTo.includes(a.name)) cached.bindTo.push(a.name); continue; }
      const found = mcpList.find(m => m.name === n);
      if (!found) { warnings.push(`MCP「${n}」在工作空间名单未命中（可能已删除），已跳过`); continue; }
      const full = await getMcp(rt, found.mcpServerId);
      if ((full.type !== 'DIRECT_PROXY' && full.type !== 'HTTP_TO_MCP') || !full.addresses.length || !full.addresses[0]) {
        warnings.push(`MCP「${n}」定义读回不完整，已跳过`);
        continue;
      }
      // auth 骨架不可读（平台未返回认证信息）→ authEnabled:false + warning（保守口径：三键全空视为不可读，宁提示不遗漏）
      if (!full.auth.enabled && !full.auth.headerName && !full.auth.authType) {
        warnings.push(`MCP「${n}」认证配置不可读，模板创建时请人工核对`);
      }
      const desc = clipDescription(full.description);
      if (desc.clipped) warnings.push(`MCP「${n}」描述超过 ${DESCRIPTION_MAX} 字符，已截断后写入模板`);
      mcpMap.set(n, {
        source: 'new', name: n, type: full.type, address: full.addresses[0],
        ...(full.protocol === 'SSE' || full.protocol === 'StreamableHTTP' ? { protocol: full.protocol } : {}),
        description: desc.text, authEnabled: full.auth.enabled, headerName: full.auth.headerName,
        ...(full.auth.authType === 'apiKey' || full.auth.authType === 'bearer' || full.auth.authType === 'basic' ? { authType: full.auth.authType } : {}),
        bindTo: [a.name],
      });
    }
  }

  // credentials：spec.environment.credentialReferences[].credentialId → listCredentials 反查 name（值永不可读）
  const credList = await listCredentials(rt);
  const credMap = new Map<string, TeamTemplateManifest['credentials'][number]>();
  for (const a of agents) {
    const spec = specs.get(a.agentId)!;
    const env = (spec.environment && typeof spec.environment === 'object' ? spec.environment : {}) as Record<string, unknown>;
    const refs = (Array.isArray(env.credentialReferences) ? env.credentialReferences : []) as Array<Record<string, unknown>>;
    for (const r of refs) {
      const cid = String(r.credentialId ?? '');
      if (!cid) continue;
      const found = credList.find(c => c.credentialId === cid);
      if (!found) { warnings.push(`凭证「${cid}」在工作空间名单未命中（可能已删除），已跳过`); continue; }
      let e = credMap.get(found.name);
      if (!e) {
        const desc = clipDescription(found.description || '');
        if (desc.clipped) warnings.push(`凭证「${found.name}」描述超过 ${DESCRIPTION_MAX} 字符，已截断后写入模板`);
        e = { name: found.name, credentialType: 'apiKey' as const, description: desc.text, bindTo: [] as string[] };
      }
      if (!e.bindTo.includes(a.name)) e.bindTo.push(a.name);
      credMap.set(found.name, e);
    }
  }

  const manifest = parseManifest({
    teamName: detail.name || row.team_name,
    region: row.region,
    workspaceId: row.workspace_id,
    admin,
    members,
    existingUserNames: [],
    model,
    leader,
    workers,
    skills: [...skillMap.values()],
    mcps: [...mcpMap.values()],
    credentials: [...credMap.values()],
  });

  return { manifest, warnings, rt, teamName: detail.name || row.team_name };
}

/** 路径 C：运行团队导出为平台模板（同步只读回读矩阵；任一 422 门命中即整体失败，不落半截模板）。
 *  响应 { template, warnings }；warnings 只收集降级不阻断。 */
export async function exportTeamTemplate(
  projectId: number,
  teamId: string,
  body: { name: string; description?: string; overwrite?: boolean },
  user: { id: number; role: string },
): Promise<{ template: TemplateDetailDto; warnings: string[] }> {
  const { manifest, warnings } = await collectTeamExport(projectId, teamId);

  // 落库与覆盖（设计 §3.3.5）：撞名非覆盖 422；overwrite 仅 admin；覆盖保留 id/created_at/created_by
  const existing = await queryOne<TemplateRow>('SELECT * FROM agent_team_template WHERE name = $1', [body.name]);
  let saved: TemplateRow | undefined;
  if (existing) {
    if (!body.overwrite) throw new AdapterError('模板名已存在，请换名或由管理员覆盖');
    if (user.role !== 'admin') throw new AdapterError('仅管理员可覆盖已有模板');
    saved = await queryOne<TemplateRow>(
      `UPDATE agent_team_template
         SET description = $1, manifest = $2::jsonb, source_project_id = $3, source_team_id = $4, source_provision_id = NULL, updated_at = NOW()
       WHERE id = $5
       RETURNING *`,
      [body.description || '', JSON.stringify(manifest), projectId, teamId, Number(existing.id)],
    );
    // 路径 C 无资产 → prune 全部旧资产（先 upsert 后 prune 口径的退化形态：无新资产，直接清空）
    await exec('DELETE FROM agent_team_template_asset WHERE template_id = $1', [Number(existing.id)]);
  } else {
    try {
      saved = await queryOne<TemplateRow>(
        `INSERT INTO agent_team_template
           (name, description, schema_version, manifest, source_project_id, source_team_id, source_provision_id, created_by, created_at, updated_at)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,NULL,$7,NOW(),NOW())
         RETURNING *`,
        [body.name, body.description || '', TEAM_TEMPLATE_SCHEMA_VERSION, JSON.stringify(manifest), projectId, teamId, user.id],
      );
    } catch (e) {
      if (isUniqueViolation(e)) throw new AdapterError('模板名已存在，请换名或由管理员覆盖');
      throw e;
    }
  }
  if (!saved) throw new AdapterError('模板保存失败（响应缺行），请重试');
  return { template: toDetail(saved, manifest, []), warnings };
}