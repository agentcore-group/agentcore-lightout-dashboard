import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { exec, query, queryOne } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';
import { requireProjectAgentCtx, importTeam } from './agent-team-service';
import { saveTemplateFromProvision, stripContractClause } from './agent-team-template-service';
import { getManagedAgentSpecification } from '../adapters/managed-agent-admin';
import {
  createCredential, createManagedAgent, createMcp, createModelConnection, createTeam, createUser,
  forcePublishSkillVersion, getModelConnection, getMcp, getSkillDetail, getSkillImportFileUrl,
  listCredentials, listManagedAgentsFull, listMcps, listModelConnections, listSkills, listSkillMarket,
  listTeamsWithStatus, listUsers, putSkillZipToOss, uploadSkillViaOss,
  type AgentcoreAdminCtx,
} from '../adapters/agentcore-admin';
// REQ-2026-1693 additive：包流程扩展（占位符/安装令牌/external 复用/预检判定/创建后验证）
import { getMcpTokenValue } from './platform-mcp-token-service';
import { ensureWorkspaceMcp, projectYunxiaoCred } from './agent-mcp-service';
import { HEIDENG_BASE_PLACEHOLDER, YUNXIAO_BASE_PLACEHOLDER, isPackageFlowBody } from './team-package-rules';
import { getTeam, listMcpTools } from '../adapters/agentcore';
import { verifyWorkspaceUserPassword } from '../adapters/agentcore-sso';

/**
 * 创建 Agent 团队（P0 最小闭环，唯一契约 = docs/design/2026-12-14-hd-create-agent-team.md）：
 * 清单驱动（非画布）→ 202 + provisionId 后台编排「模型连接 → Admin 用户 → Leader/Worker managed agent
 * → CreateTeam → 绑定项目（复用 importTeam）」，前端轮询进度。
 * 敏感信息（模型连接 apiKey、用户初始密码、ak/sk）只存在进程内存闭包（ProvisionCtx），绝不落库/落日志/进 DTO；
 * 落库的 request/steps/result/error 全部脱敏。
 */

/* ==================== 常量 ==================== */

// 命名规则单一事实源 = domain/team-assist.ts（对话式助手补丁校验与本契约共用）
import { TEAM_NAME_RULE, USER_NAME_RULE } from '../domain/team-assist';
const CONNECTION_POLL_TIMES = 12;    // 模型连接 Active：12×5s
const AGENT_POLL_TIMES = 60;         // managed agent succeeded：60×5s
const TEAM_POLL_TIMES = 12;          // 团队 Active：12×5s
const MCP_POLL_TIMES = 30;           // MCP READY：30×5s=150s（代理型 MCP 就绪远快于部署型，30 次足够）
const POLL_INTERVAL_MS = 5000;

/* ==================== 请求体 schema ==================== */

/** Agent Harness（运行框架）枚举：qwenpaw 默认内置（省略不显式下发）；codex/pi/hermes/deepseek-harness 显式内置；qodercli 连接器形态（需服务账号） */
const AGENT_HARNESS_TYPES = ['qwenpaw', 'qodercli', 'codex', 'pi', 'hermes', 'deepseek-harness'] as const;
const agentHarnessSchema = z.object({
  type: z.enum(AGENT_HARNESS_TYPES).default('qwenpaw'),
  /** 仅 qodercli（连接器）需要；connectorServiceAccountKey 仅进请求体，绝不落库/日志/DTO */
  connectorServiceAccountName: z.string().min(1).max(128).optional(),
  connectorServiceAccountKey: z.string().min(1).max(2048).optional(),
});

/** Agent 资源规格枚举：与 AgentCore CreateManagedAgent runtime.compute.computeClass 一一对应
 *（REQ-2026-1571 设计 §1.2，TL 核实恰三档，无独立 cpu/memory 字段）；缺省 INTERACTIVE = 1核2G，与改前硬编码行为一致 */
const AGENT_SPEC_CLASSES = ['INTERACTIVE', 'STANDARD', 'HEAVY'] as const;
export type AgentSpecClass = typeof AGENT_SPEC_CLASSES[number];
const agentSpecSchema = z.enum(AGENT_SPEC_CLASSES, {
  errorMap: () => ({ message: '规格仅支持三档：INTERACTIVE（1核2G）/ STANDARD（2核4G）/ HEAVY（4核8G）' }),
}).default('INTERACTIVE');

/** 弹性与会话整数范围校验（REQ-2026-1590 设计 §2.2）：非数字/非整数/越界统一同一中文消息，
 *  与前端 AT_HPA_FIELDS 校验文案逐字同口径（设计 §3.3） */
const hpaInt = (label: string, min: number, max: number) => {
  const message = `${label}需为 ${min}–${max} 的整数`;
  return z.number({ invalid_type_error: message }).int(message).min(min, message).max(max, message);
};

/** Agent 弹性与会话四元组：与 AgentCore CreateManagedAgent runtime.hpa 四键一一对应
 *（REQ-2026-1590 设计 §1.2，范围对齐控制台：0–100 / 0–100 / 1–100 / 20–86400）；
 * 整体与逐字段均可缺省，缺省回落 1/10/5/600（additive：旧调用方不传不报错） */
const agentHpaSchema = z.object({
  minSandboxCount: hpaInt('最小实例数', 0, 100).default(1),
  maxSandboxCount: hpaInt('最大实例数', 0, 100).default(10),
  maxConcurrentSessionsPerSandbox: hpaInt('实例最大Session数', 1, 100).default(5),
  sessionTtlSeconds: hpaInt('Session TTL（秒）', 20, 86400).default(600),
}, { invalid_type_error: '弹性与会话配置（hpa）需为对象' }).default({});
export type AgentHpa = z.infer<typeof agentHpaSchema>;

/** 逐 Agent 模型覆盖（REQ-2026-1598 设计 delta §4.1；additive 可选）。modelName 必填，连接方式三选一：
 *  ① 省略全部连接字段 → 沿用团队默认连接，仅模型名不同；
 *  ② connectionId → 复用工作空间已有连接；
 *  ③ name + providerType + endpoint + protocol + apiKey → 新建连接（五项须齐全；apiKey 仅进请求体，绝不落库/日志/DTO） */
const agentModelSchema = z.object({
  connectionId: z.string().min(1).max(64).refine(id => !id.startsWith('mc-platform-'), '内部环境请使用自有模型连接').optional(),
  name: z.string().min(1).max(64).optional(),
  providerType: z.string().min(1).max(32).optional(),
  endpoint: z.string().min(1).max(512).optional(),
  protocol: z.enum(['openai', 'anthropic']).optional(),
  apiKey: z.string().min(1).max(512).optional(),
  modelName: z.string().min(1).max(128),
});
export type AgentModelOverride = z.infer<typeof agentModelSchema>;

export const createTeamBody = z.object({
  region: z.string().min(1).max(24),
  workspaceId: z.string().min(1).max(64),
  teamName: z.string().min(1).max(63).regex(TEAM_NAME_RULE, '团队名仅支持小写字母、数字和连字符，字母或数字开头结尾，≤63 字符'),
  admin: z.object({
    userName: z.string().min(1).max(32).regex(USER_NAME_RULE, '管理员用户名仅支持小写字母/数字/-/_/.，字母数字开头'),
    password: z.string().min(8).max(128),
    displayName: z.string().max(64).optional(),
    email: z.string().max(128).optional(),
  }),
  /** 成员用户（「用户管理」页「添加成员」）：每人同样 3 项（用户名/初始密码/显示名），MEMBER 角色新建；密码仅内存 */
  members: z.array(z.object({
    userName: z.string().min(1).max(32).regex(USER_NAME_RULE, '成员用户名仅支持小写字母/数字/-/_/.，字母数字开头'),
    password: z.string().min(8).max(128),
    displayName: z.string().max(64).optional(),
  })).max(20).default([]),
  /** 从工作空间已有用户中选择加入（MEMBER 角色）：按 userId 引用，不新建、无密码（wizard/users 下发） */
  existingUserIds: z.array(z.string().min(1).max(64)).max(20).default([]),
  model: z.object({
    /** 复用已有连接：与 name/providerType/endpoint/protocol/apiKey 互斥 */
    connectionId: z.string().min(1).max(64).refine(id => !id.startsWith('mc-platform-'), '内部环境请使用自有模型连接').optional(),
    name: z.string().min(1).max(64).optional(),
    providerType: z.string().min(1).max(32).optional(),
    endpoint: z.string().min(1).max(512).optional(),
    protocol: z.enum(['openai', 'anthropic']).optional(),
    apiKey: z.string().min(1).max(512).optional(),
    modelName: z.string().min(1).max(128),
  }).superRefine((m, ctx) => {
    const reuse = !!m.connectionId;
    const fresh = [m.name, m.providerType, m.endpoint, m.protocol, m.apiKey];
    if (reuse) {
      // 复用已有连接：不得再带新建连接的字段（避免语义冲突）
      if (fresh.some(Boolean)) {
        ctx.addIssue({ code: 'custom', message: '复用已有连接时请勿再填连接名/供应商/端点/协议/API Key' });
      }
    } else {
      const required: Array<[keyof typeof m, string]> = [
        ['name', '模型连接名'], ['providerType', '模型供应商'], ['endpoint', '供应商端点'],
        ['protocol', '协议'], ['apiKey', '模型 API Key'],
      ];
      for (const [k, label] of required) {
        if (!m[k]) ctx.addIssue({ code: 'custom', path: [k], message: `请填写${label}` });
      }
    }
  }),
  leader: z.object({ name: z.string().min(1).max(64), instruction: z.string().min(1).max(20000), harness: agentHarnessSchema.optional(), spec: agentSpecSchema, hpa: agentHpaSchema, model: agentModelSchema.optional() }),
  workers: z.array(z.object({ name: z.string().min(1).max(64), instruction: z.string().max(20000).optional(), harness: agentHarnessSchema.optional(), spec: agentSpecSchema, hpa: agentHpaSchema, model: agentModelSchema.optional() })).max(20).default([]),
  /** Skills 列表（第 3 页）：上传 zip（source=upload）/ 复用工作空间已有 skill（source=existing）/ 从 Skill 广场选择（source=market，scope=PUBLIC）；bindTo = 绑定的 Agent 名 */
  skills: z.array(z.object({
    source: z.enum(['upload', 'existing', 'market']),
    name: z.string().min(1).max(64).optional(),
    zipBase64: z.string().min(1).optional(),
    fileName: z.string().max(256).optional(),
    targetVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
  /** MCP 列表（第 4 页）：定义新 MCP（source=new：代理接入既有 MCP server 或 HTTP API 转 MCP）或复用工作空间已有 MCP（source=existing）；bindTo = 绑定的 Agent 名 */
  mcps: z.array(z.object({
    source: z.enum(['new', 'existing']).default('new'),
    name: z.string().min(1).max(64),
    type: z.enum(['DIRECT_PROXY', 'HTTP_TO_MCP']).default('DIRECT_PROXY'),
    /** 端点地址（单个 URL，source=new 必填） */
    address: z.string().min(1).max(512).optional(),
    /** 传输协议：仅 DIRECT_PROXY 使用（SSE / StreamableHTTP）；HTTP_TO_MCP 固定 HTTP（后端强制，用户可省略，勿在此传 HTTP） */
    protocol: z.enum(['SSE', 'StreamableHTTP']).optional(),
    description: z.string().max(256).optional(),
    /** 认证（可选）：开启时 headerName/apiKey 必填；header 值仅进请求体，绝不落库/DTO/日志 */
    authEnabled: z.boolean().optional(),
    headerName: z.string().max(64).optional(),
    authType: z.enum(['apiKey', 'bearer', 'basic']).optional(),
    apiKey: z.string().max(512).optional(),
    /** REQ-2026-1693 additive：MCP 来源（缺省 undefined = custom 既有语义；旧调用方零影响） */
    origin: z.enum(['builtin', 'external', 'custom']).optional(),
    /** REQ-2026-1693 additive：鉴权值来源（缺省 undefined = manual 既有语义）；
     *  install-token = 内置服务自动取安装令牌；platform-credential = 外部云效复用平台凭证 */
    authSource: z.enum(['install-token', 'platform-credential', 'manual']).optional(),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
  /** 凭证（第 5 页）：定义 apiKey 凭证；apiKey 仅进请求体，绝不落库/DTO/日志 */
  credentials: z.array(z.object({
    name: z.string().min(1).max(99),
    credentialType: z.enum(['apiKey']).default('apiKey'),
    apiKey: z.string().min(1).max(512),
    description: z.string().max(256).optional(),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
  /** REQ-2026-1598 路径 B：编排成功后另存为平台模板（可选；失败不影响团队交付） */
  saveAsTemplate: z.object({
    name: z.string().trim().min(1).max(64).refine(v => !/[\u0000-\u001f\u007f]/.test(v), '模板名不能包含换行或控制字符'),
    description: z.string().trim().max(256).optional(),
  }).optional(),
  /** REQ-2026-1693 additive：请求级幂等键（UUID；同键重复提交返回既有 provisionId，不重复创建） */
  // 模板快捷创建要求新团队，既有客户端仍可按名称复用。
  requireNewTeam: z.boolean().optional(),
  idempotencyKey: z.string().uuid('幂等键需为 UUID').optional(),
  /** REQ-2026-1693 additive：客户可达黑灯 HTTPS 地址（内置 MCP 占位符 {{HEIDENG_BASE_URL}} 解析用；https 强制） */
  heidengBaseUrl: z.string().max(512).refine(v => /^https:\/\//i.test(v), '客户可达黑灯地址必须为 https').optional(),
}).superRefine((v, ctx) => {
  const names = [v.leader.name, ...v.workers.map(w => w.name)];
  if (new Set(names).size !== names.length) {
    ctx.addIssue({ code: 'custom', message: 'Leader/Worker 名称不得重复' });
  }
  // 「用户管理」页：管理员与新建成员用户名不得重复（已有用户按 userId 引用，与新建名可能撞名时由编排层按名幂等复用去重）
  const userNames = [v.admin.userName, ...v.members.map(m => m.userName)];
  if (new Set(userNames).size !== userNames.length) {
    ctx.addIssue({ code: 'custom', message: '管理员与成员用户名不得重复' });
  }
  // Qoder CLI（连接器）须提供服务账号名 + Key；Key 仅进请求体，不落库
  [v.leader, ...v.workers].forEach((a, i) => {
    const h = a.harness;
    if (h?.type === 'qodercli' && (!h.connectorServiceAccountName || !h.connectorServiceAccountKey)) {
      ctx.addIssue({
        code: 'custom',
        path: i === 0 ? ['leader', 'harness'] : ['workers', i - 1, 'harness'],
        message: 'Qoder CLI（连接器）需填写服务账号名与服务账号 Key',
      });
    }
  });
  // REQ-2026-1590：最小实例数 ≤ 最大实例数（leader 与每个 worker 独立校验；zod 缺省后 hpa 恒为完整四元组）
  [v.leader, ...v.workers].forEach((a, i) => {
    if (a.hpa.minSandboxCount > a.hpa.maxSandboxCount) {
      ctx.addIssue({
        code: 'custom',
        path: i === 0 ? ['leader', 'hpa'] : ['workers', i - 1, 'hpa'],
        message: '最小实例数不得大于最大实例数',
      });
    }
  });
  // REQ-2026-1598 设计 delta：逐 Agent 模型——连接方式互斥 + 新建连接字段完整性（消息点名 Agent）
  [v.leader, ...v.workers].forEach((a, i) => {
    const m = a.model;
    if (!m) return;
    const at: (string | number)[] = i === 0 ? ['leader', 'model'] : ['workers', i - 1, 'model'];
    const who = i === 0 ? `Leader「${a.name}」` : `Worker「${a.name}」`;
    const fresh = [m.name, m.providerType, m.endpoint, m.protocol, m.apiKey].filter(Boolean).length;
    if (m.connectionId && fresh) {
      ctx.addIssue({ code: 'custom', path: at, message: `${who}单独指定模型时，复用已有连接与新建连接字段不能同时填写` });
    } else if (!m.connectionId && fresh > 0 && fresh < 5) {
      ctx.addIssue({ code: 'custom', path: at, message: `${who}单独指定模型时，新建连接需完整填写连接名、供应商、端点、协议与 API Key` });
    }
  });
  const nameSet = new Set(names);
  v.skills.forEach((s, i) => {
    if (s.source === 'upload' && !s.zipBase64) {
      ctx.addIssue({ code: 'custom', path: ['skills', i, 'zipBase64'], message: '上传 Skill 需提供 zip 包' });
    }
    if ((s.source === 'existing' || s.source === 'market') && !s.name) {
      ctx.addIssue({ code: 'custom', path: ['skills', i, 'name'], message: s.source === 'market' ? '从广场选择 Skill 需选择具体技能' : '复用 Skill 需选择已存在的 Skill' });
    }
    for (const b of s.bindTo) {
      if (!nameSet.has(b)) ctx.addIssue({ code: 'custom', path: ['skills', i, 'bindTo'], message: `Skill 绑定了不存在的 Agent「${b}」` });
    }
  });
  v.mcps.forEach((m, i) => {
    if (m.source === 'new' && !m.address) {
      ctx.addIssue({ code: 'custom', path: ['mcps', i, 'address'], message: '定义新 MCP 需填写端点地址' });
    }
    // REQ-2026-1693：authSource=install-token/platform-credential 时鉴权值自动取用，无需手填 apiKey（缺省 manual 保持既有校验）
    if (m.source === 'new' && m.authEnabled && !m.apiKey && (m.authSource ?? 'manual') === 'manual') {
      ctx.addIssue({ code: 'custom', path: ['mcps', i, 'apiKey'], message: '启用认证需填写凭证值（API Key / Token）' });
    }
    if (m.authSource === 'install-token' && m.origin === 'external') {
      ctx.addIssue({ code: 'custom', path: ['mcps', i, 'authSource'], message: '外部 MCP 不支持安装令牌鉴权（请用平台凭证或手工填写）' });
    }
    for (const b of m.bindTo) {
      if (!nameSet.has(b)) ctx.addIssue({ code: 'custom', path: ['mcps', i, 'bindTo'], message: `MCP 绑定了不存在的 Agent「${b}」` });
    }
  });
  v.credentials.forEach((c, i) => {
    for (const b of c.bindTo) {
      if (!nameSet.has(b)) ctx.addIssue({ code: 'custom', path: ['credentials', i, 'bindTo'], message: `凭证绑定了不存在的 Agent「${b}」` });
    }
  });
});

export type CreateTeamBody = z.infer<typeof createTeamBody>;
type AgentHarness = NonNullable<CreateTeamBody['leader']['harness']>;

/* ==================== 类型 ==================== */

type StepStatus = 'pending' | 'running' | 'done' | 'failed';
interface StepRecord { step: string; status: StepStatus; detail: string; at: string }

interface ResultRecord {
  modelConnectionId?: string;
  adminUserId?: string;
  memberUserIds?: string[];
  leaderAgentId?: string;
  workerAgentIds?: string[];
  teamId?: string;
  skills?: Array<{ name: string; version: string; bindTo: string[] }>;
  mcps?: Array<{ mcpServerId: string; name: string; bindTo: string[] }>;
  credentialIds?: Array<{ credentialId: string; name: string; bindTo: string[] }>;
  /** REQ-2026-1598 additive：路径 B 另存成功后的模板 id（失败无此键；无密钥） */
  templateId?: number;
  /** REQ-2026-1693 additive：创建后验证（verify 步骤产物；零密钥；未验证项如实标注 blocked） */
  verification?: VerificationRecord;
}

/** REQ-2026-1693 创建后验证记录（设计 §5.6）：期望=包清单/创建请求，实际=平台回读 */
export interface VerificationItem { key: string; label: string; status: 'pass' | 'diff' | 'blocked' | 'warn'; detail: string }
export interface VerificationRecord {
  items: VerificationItem[];
  diffs: string[];
  durationMs: number;
  taskIds: string[];
  blocked: string[];
}

/** 编排上下文（进程内存闭包，含密钥；绝不落库） */
interface ProvisionCtx {
  provisionId: string;
  projectId: number;
  userId: number;
  instance: string;
  ak: string;
  sk: string;
  region: string;
  workspaceId: string;
  teamName: string;
  admin: { userName: string; password: string; displayName?: string; email?: string };
  members: Array<{ userName: string; password: string; displayName?: string }>;
  existingUserIds: string[];
  model: CreateTeamBody['model'];
  leader: { name: string; instruction: string; harness?: AgentHarness; spec: AgentSpecClass; hpa: AgentHpa; model?: AgentModelOverride };
  workers: Array<{ name: string; instruction?: string; harness?: AgentHarness; spec: AgentSpecClass; hpa: AgentHpa; model?: AgentModelOverride }>;
  skills: CreateTeamBody['skills'];
  mcps: CreateTeamBody['mcps'];
  credentials: CreateTeamBody['credentials'];
  /** REQ-2026-1598 additive：创建时另存为模板（可选；名称/描述非敏感） */
  saveAsTemplate?: { name: string; description?: string };
  /** REQ-2026-1693 additive：请求级幂等键 / 客户可达黑灯 HTTPS 地址 / STS token（内存） */
  requireNewTeam?: boolean;
  idempotencyKey?: string;
  heidengBaseUrl?: string;
  securityToken?: string;
  /** REQ-2026-1693：运行期解析出的鉴权值（安装令牌/云效 PAT），仅用于 sanitizeError 脱敏，绝不落库 */
  extraSecrets: string[];
  /** REQ-2026-1693：MCP 步骤附注（如「认证已按当前 PAT 刷新」），非敏感 */
  mcpNotes: string[];
}

interface ProvisionRow {
  provision_id: string;
  project_id: number;
  status: 'running' | 'succeeded' | 'failed' | 'interrupted';
  request: unknown;
  steps: StepRecord[];
  result: ResultRecord | null;
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface ProvisionDto {
  provisionId: string;
  projectId: number;
  status: ProvisionRow['status'];
  steps: StepRecord[];
  result: ResultRecord | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

function toDto(r: ProvisionRow): ProvisionDto {
  return {
    provisionId: r.provision_id,
    projectId: Number(r.project_id),
    status: r.status,
    steps: r.steps || [],
    result: r.result,
    error: r.error,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
    finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null,
  };
}

/* ==================== 脱敏 ==================== */

/** harness 脱敏（落库 request 快照）：仅保留 type 与服务账号名，剔除 connectorServiceAccountKey */
function redactHarness(harness?: AgentHarness): { type: string; connectorServiceAccountName?: string } | undefined {
  if (!harness?.type) return undefined;
  return { type: harness.type, connectorServiceAccountName: harness.connectorServiceAccountName };
}

/** 逐 Agent 模型脱敏（落库 request 快照）：剔除 apiKey，与顶层 model 同口径 */
function redactAgentModel(m?: AgentModelOverride): Record<string, unknown> | undefined {
  if (!m) return undefined;
  return m.connectionId
    ? { connectionId: m.connectionId, modelName: m.modelName }
    : { name: m.name, providerType: m.providerType, endpoint: m.endpoint, protocol: m.protocol, modelName: m.modelName };
}

/** 落库的 request 快照：剔除 apiKey/密码/ak/sk */
function redactedRequest(ctx: ProvisionCtx): Record<string, unknown> {
  return {
    teamName: ctx.teamName,
    region: ctx.region,
    workspaceId: ctx.workspaceId,
    admin: { userName: ctx.admin.userName, displayName: ctx.admin.displayName || '', email: ctx.admin.email || '' },
    members: ctx.members.map(m => ({ userName: m.userName, displayName: m.displayName || '' })),
    existingUserIds: ctx.existingUserIds,
    model: ctx.model.connectionId
      ? { connectionId: ctx.model.connectionId, modelName: ctx.model.modelName }
      : { name: ctx.model.name, providerType: ctx.model.providerType, endpoint: ctx.model.endpoint, protocol: ctx.model.protocol, modelName: ctx.model.modelName },
    leader: { name: ctx.leader.name, instruction: ctx.leader.instruction, harness: redactHarness(ctx.leader.harness), spec: ctx.leader.spec, hpa: ctx.leader.hpa, model: redactAgentModel(ctx.leader.model) },
    workers: ctx.workers.map(w => ({ name: w.name, instruction: w.instruction || '', harness: redactHarness(w.harness), spec: w.spec, hpa: w.hpa, model: redactAgentModel(w.model) })),
    skills: ctx.skills.map(s => ({
      source: s.source,
      ...(s.source === 'upload' ? { fileName: s.fileName || '', targetVersion: s.targetVersion || '' } : { name: s.name }),
      bindTo: s.bindTo,
    })),
    mcps: ctx.mcps.map(m => ({
      source: m.source,
      name: m.name,
      type: m.type,
      address: m.address || '',
      protocol: m.protocol || '',
      description: m.description || '',
      authEnabled: !!m.authEnabled,
      headerName: m.headerName || '',
      authType: m.authType || '',
      // REQ-2026-1693 additive：来源/鉴权来源（非敏感枚举；未传为 undefined，JSON 序列化自然省略）
      origin: m.origin,
      authSource: m.authSource,
      bindTo: m.bindTo,
    })),
    credentials: ctx.credentials.map(c => ({ name: c.name, credentialType: c.credentialType, description: c.description || '', bindTo: c.bindTo })),
    // REQ-2026-1598 additive：另存请求溯源（非敏感；未勾选为 undefined，JSON 序列化自然省略）
    saveAsTemplate: ctx.saveAsTemplate ? { name: ctx.saveAsTemplate.name, description: ctx.saveAsTemplate.description } : undefined,
    // REQ-2026-1693 additive：幂等键/黑灯地址（非敏感；未传为 undefined，JSON 序列化自然省略）
    idempotencyKey: ctx.idempotencyKey,
    heidengBaseUrl: ctx.heidengBaseUrl,
  };
}

/** 错误脱敏：剔除可能在 message 里出现的密钥子串 + 截断 1024 */
function sanitizeError(e: unknown, ctx: ProvisionCtx): string {
  let msg = e instanceof Error ? e.message : String(e);
  const secrets = [ctx.model.apiKey, ctx.admin.password, ctx.ak, ctx.sk, ctx.securityToken, ...ctx.members.map(m => m.password), ...ctx.credentials.map(c => c.apiKey), ...ctx.mcps.map(m => m.apiKey), ctx.leader.harness?.connectorServiceAccountKey, ...ctx.workers.map(w => w.harness?.connectorServiceAccountKey), ...[ctx.leader, ...ctx.workers].map(a => a.model?.apiKey), ...ctx.extraSecrets];
  for (const s of secrets) {
    if (s && s.length >= 4) msg = msg.split(s).join('***');
  }
  return msg.slice(0, 1024);
}

/* ==================== DB 回写 ==================== */

async function writeSteps(provisionId: string, steps: StepRecord[]): Promise<void> {
  await query(
    'UPDATE agent_team_provision SET steps = $1::jsonb, updated_at = NOW() WHERE provision_id = $2',
    [JSON.stringify(steps), provisionId],
  );
}

async function setResult(provisionId: string, steps: StepRecord[], result: ResultRecord): Promise<void> {
  await query(
    'UPDATE agent_team_provision SET status = \'succeeded\', result = $1::jsonb, steps = $2::jsonb, finished_at = NOW(), updated_at = NOW() WHERE provision_id = $3',
    [JSON.stringify(result), JSON.stringify(steps), provisionId],
  );
}

async function setFailed(provisionId: string, steps: StepRecord[], result: ResultRecord, error: string): Promise<void> {
  await query(
    'UPDATE agent_team_provision SET status = \'failed\', error = $1, result = $2::jsonb, steps = $3::jsonb, finished_at = NOW(), updated_at = NOW() WHERE provision_id = $4',
    [error, JSON.stringify(result), JSON.stringify(steps), provisionId],
  );
}

/* ==================== 编排链 ==================== */

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

async function pollUntil(label: string, times: number, fn: () => Promise<boolean>): Promise<void> {
  for (let i = 0; i < times; i++) {
    if (await fn()) return;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new AdapterError(`${label}未在 ${Math.round((times * POLL_INTERVAL_MS) / 1000)}s 内就绪`);
}

/** REQ-2026-1590：step detail 四值摘要（非敏感；进度弹窗直接展示，兼作排障证据，设计 §3.6） */
function hpaDetail(hpa: AgentHpa): string {
  return `实例 ${hpa.minSandboxCount}–${hpa.maxSandboxCount}，Session ${hpa.maxConcurrentSessionsPerSandbox}，TTL ${hpa.sessionTtlSeconds} 秒`;
}

async function runStep(ctx: ProvisionCtx, steps: StepRecord[], step: string, detail: string, fn: () => Promise<void>): Promise<void> {
  const rec: StepRecord = { step, status: 'running', detail, at: new Date().toISOString() };
  steps.push(rec);
  await writeSteps(ctx.provisionId, steps);
  try {
    await fn();
    rec.status = 'done';
    rec.at = new Date().toISOString();
    await writeSteps(ctx.provisionId, steps);
  } catch (e) {
    rec.status = 'failed';
    rec.detail = sanitizeError(e, ctx); // 步骤明细同样脱敏，防止原始错误串误含密钥
    rec.at = new Date().toISOString();
    await writeSteps(ctx.provisionId, steps);
    throw e;
  }
}

/** 组装 AgentCore 侧 harness 字段：
 *  - 缺省/undefined 或 qwenpaw → 省略（回落内置缺省 qwenpaw，不显式下发）；
 *  - codex/pi/hermes/deepseek-harness → 下发 { type }；
 *  - qodercli → 下发 { type, configuration:{ connectorServiceAccountName, connectorServiceAccountKey } }（连接器，走服务账号）。 */
function normalizeHarness(harness?: AgentHarness): Record<string, unknown> | undefined {
  if (!harness || !harness.type || harness.type === 'qwenpaw') return undefined;
  if (harness.type === 'qodercli') {
    return {
      type: 'qodercli',
      configuration: {
        connectorServiceAccountName: harness.connectorServiceAccountName,
        connectorServiceAccountKey: harness.connectorServiceAccountKey,
      },
    };
  }
  return { type: harness.type };
}

/** 组装托管 Agent spec（复用 managed-agent-isolation.ts 已知合法形状，去掉专用隔离语义）。
 *  skills/credentialIds/mcpNames 为按 bindTo 注入的绑定（skill name + 已建凭证 credentialId + MCP name）。 */
function buildManagedAgentSpec(
  projectId: number, role: 'leader' | 'worker', name: string, instruction: string,
  model: { connectionId: string; modelName: string },
  skills: string[],
  credentialIds: string[],
  mcpNames: string[],
  harness?: AgentHarness,
  spec?: AgentSpecClass,
  hpa?: AgentHpa,
): Record<string, unknown> {
  const harnessSpec = normalizeHarness(harness);
  return {
    name,
    description: `heideng-created:${projectId}:${role}:v1`,
    accessMode: 'API_KEY',
    // harness：qwenpaw 省略回落内置缺省；非 qwenpaw 时按 normalizeHarness 下发
    ...(harnessSpec ? { harness: harnessSpec } : {}),
    model: { modelConnectionId: model.connectionId, modelName: model.modelName },
    instruction,
    // MCP 绑定走 tools 数组（type=MCP），口径与 AgentCore 控制台/部署引擎一致
    tools: mcpNames.map(n => ({ name: n, type: 'MCP' })),
    skills: skills.map(n => ({ name: n, sourceType: 'REFERENCE', versionSelector: { type: 'LABEL', value: 'latest' } })),
    subAgents: [], promptVariables: [], ossMounts: [], agenticFsMounts: [],
    contextConfiguration: { enabled: false, bindings: [] },
    environment: { variables: [], credentialReferences: credentialIds.map(credentialId => ({ credentialId })) },
    network: { accessInternet: { enabled: false }, accessVpc: { enabled: false } },
    runtime: {
      // REQ-2026-1571：spec 字面量直通 computeClass（三档枚举）；?? 缺省为防御性双保险（zod 已保证非空）
      compute: { computeClass: spec ?? 'INTERACTIVE' },
      sessionPolicy: { type: 'ISOLATED_HEADER_FIELD', headerName: 'X-AgentCore-Session-ID' },
      // REQ-2026-1590：四元组透传替换硬编码（设计 §2.3）；enabled 恒 true；?? 缺省 1/10/5/600 为防御性双保险（zod 已保证非空）
      hpa: {
        enabled: true,
        minSandboxCount: hpa?.minSandboxCount ?? 1,
        maxSandboxCount: hpa?.maxSandboxCount ?? 10,
        maxConcurrentSessionsPerSandbox: hpa?.maxConcurrentSessionsPerSandbox ?? 5,
        sessionTtlSeconds: hpa?.sessionTtlSeconds ?? 600,
      },
    },
  };
}

async function ensureModelConnection(rt: AgentcoreAdminCtx, model: ProvisionCtx['model']): Promise<string> {
  // 复用已有连接：直接在 AgentCore 侧就绪校验（名单由向导已选定），不再创建
  if (model.connectionId) {
    await pollUntil('模型连接', CONNECTION_POLL_TIMES, async () => {
      const c = await getModelConnection(rt, model.connectionId!);
      return c.status === 'Active';
    });
    return model.connectionId;
  }
  // 新建连接：先按 name 幂等复用，否则创建
  const existing = (await listModelConnections(rt)).find(m => m.name === model.name);
  if (existing) return existing.connectionId;
  const created = await createModelConnection(rt, {
    name: model.name!,
    providerType: model.providerType!,
    endpoint: model.endpoint!,
    protocol: model.protocol!,
    apiKeys: [model.apiKey!],
  });
  await pollUntil('模型连接', CONNECTION_POLL_TIMES, async () => {
    const c = await getModelConnection(rt, created.connectionId);
    return c.status === 'Active';
  });
  return created.connectionId;
}

async function ensureAdminUser(rt: AgentcoreAdminCtx, admin: ProvisionCtx['admin']): Promise<string> {
  const existing = (await listUsers(rt)).find(u => u.name === admin.userName);
  if (existing) return existing.userId;
  const created = await createUser(rt, {
    name: admin.userName,
    // AgentCore CreateUser 的 displayName 必填（1-32 非空白），前端未填时回落到登录用户名兜底
    displayName: admin.displayName || admin.userName,
    ...(admin.email ? { email: admin.email } : {}),
    authMethod: 'password',
    password: admin.password,
  });
  return created.userId;
}

/** 成员用户编排：新建成员按 name 幂等复用（与 admin 同口径，密码仅内存）；
 *  已有用户按 userId 校验确实存在于工作空间后直接引用（MEMBER 角色，无密码）。
 *  返回统一下发给 CreateTeam.users 的 MEMBER userId 列表（新建成员在前、已有用户在后）。 */
async function ensureTeamMembers(
  rt: AgentcoreAdminCtx,
  members: ProvisionCtx['members'],
  existingUserIds: string[],
): Promise<string[]> {
  const existing = await listUsers(rt);
  const byName = new Map(existing.map(u => [u.name, u.userId]));
  const userIds: string[] = [];
  for (const m of members) {
    let uid = byName.get(m.userName);
    if (!uid) {
      const created = await createUser(rt, {
        name: m.userName,
        displayName: m.displayName || m.userName,
        authMethod: 'password',
        password: m.password,
      });
      uid = created.userId;
      byName.set(m.userName, uid);
    }
    userIds.push(uid);
  }
  // 已有用户：校验其确实存在于工作空间（否则 CreateTeam 会因 userId 非法而失败）
  const knownIds = new Set(existing.map(u => u.userId));
  for (const uid of existingUserIds) {
    if (!knownIds.has(uid)) throw new AdapterError(`所选用户「${uid}」在工作空间中不存在，请刷新后重新选择`);
    userIds.push(uid);
  }
  return userIds;
}

async function ensureManagedAgent(
  rt: AgentcoreAdminCtx, projectId: number, role: 'leader' | 'worker',
  def: { name: string; instruction?: string; harness?: AgentHarness; spec?: AgentSpecClass; hpa?: AgentHpa }, model: { connectionId: string; modelName: string },
  skills: string[], credentialIds: string[], mcpNames: string[],
): Promise<string> {
  const marker = `heideng-created:${projectId}:${role}:v1`;
  const existing = (await listManagedAgentsFull(rt)).find(a => a.name === def.name);
  if (existing) {
    const spec = await getManagedAgentSpecification(rt, existing.agentId);
    if (String(spec.description ?? '') !== marker) {
      throw new AdapterError(`同名智能体「${def.name}」已存在但不属于本次创建（description 不匹配），请改用其它名称`);
    }
    return existing.agentId;
  }
  const created = await createManagedAgent(rt, buildManagedAgentSpec(projectId, role, def.name, def.instruction || '', model, skills, credentialIds, mcpNames, def.harness, def.spec, def.hpa));
  await pollUntil(`智能体「${def.name}」`, AGENT_POLL_TIMES, async () => {
    const s = await getManagedAgentSpecification(rt, created.agentId);
    return s.latestVersionStatus === 'succeeded';
  });
  return created.agentId;
}

/** REQ-2026-1598 设计 delta §4.2：逐 Agent 有效模型的来源（纯函数，无 IO）
 *  default = 连接与模型名均取团队默认；inherit = 沿用团队默认连接、仅换模型名；reuse / new = 使用单独的连接 */
type AgentModelPlan =
  | { kind: 'default' }
  | { kind: 'inherit'; modelName: string }
  | { kind: 'reuse'; connectionId: string; modelName: string }
  | { kind: 'new'; model: CreateTeamBody['model']; modelName: string };

function planAgentModel(m?: AgentModelOverride): AgentModelPlan {
  if (!m) return { kind: 'default' };
  if (m.connectionId) return { kind: 'reuse', connectionId: m.connectionId, modelName: m.modelName };
  if (m.name) return { kind: 'new', model: m, modelName: m.modelName };
  return { kind: 'inherit', modelName: m.modelName };
}

/** Agent 步骤明细后缀：仅单独指定模型的成员追加模型名 */
function agentModelDetail(agent: { model?: AgentModelOverride }, effective: { connectionId: string; modelName: string }): string {
  return agent.model ? `，模型 ${effective.modelName}` : '';
}

/* ==================== Skills / 凭证 编排 ==================== */

/** D2 修复（REQ-2026-1598，TL 裁定纳入本需求，幂等化方向修正与设计 §1/AC7「按名幂等复用」声明一致）：
 *  版本解析草稿优先——editingVersion（非 HEAD，= 本次 overwrite 上传的新草稿）> 用户目标版本 > versions[] 末版。
 *  旧逻辑优先取 versions[] 末版（= 已发布版），对已发布版本 force-publish 必 409（QA A3 同 zip 重传 / A4 递增重传）。
 *  HEAD 草稿模式下 versions[] 只含 "HEAD"（过滤后为空），行为与改前一致。 */
function resolveSkillPublishVersion(detail: Record<string, unknown>, fallback: string): string {
  const ev = String(detail.editingVersion ?? '');
  if (ev && ev !== 'HEAD') return ev;
  if (fallback && fallback !== 'HEAD') return fallback;
  const versions = (Array.isArray(detail.versions) ? detail.versions : [])
    .map(v => String((v as Record<string, unknown>).version ?? ''))
    .filter(v => v && v !== 'HEAD');
  if (versions.length) return versions[versions.length - 1];
  return fallback;
}

/** Skills 编排：existing/market 按 name 引用（校验存在；market 源 = scope=PUBLIC 广场技能）；upload 走 OSS 中转上传 → UploadSkillViaOss（拿真实 name）→ force-publish */
async function ensureSkills(
  rt: AgentcoreAdminCtx, skills: CreateTeamBody['skills'],
): Promise<Array<{ name: string; version: string; bindTo: string[] }>> {
  const out: Array<{ name: string; version: string; bindTo: string[] }> = [];
  for (const s of skills) {
    if (s.source === 'existing') {
      const existing = (await listSkills(rt)).find(x => x.name === s.name);
      if (!existing) throw new AdapterError(`Skill「${s.name}」在工作空间中不存在，请重新选择或改为上传`);
      out.push({ name: existing.name, version: existing.version || 'latest', bindTo: s.bindTo });
      continue;
    }
    if (s.source === 'market') {
      const market = (await listSkillMarket(rt)).find(x => x.name === s.name);
      if (!market) throw new AdapterError(`广场 Skill「${s.name}」暂不可用，请刷新广场后重新选择`);
      out.push({ name: market.name, version: market.version || 'latest', bindTo: s.bindTo });
      continue;
    }
    // upload：zip 内容只在本步骤内流转，绝不落库/落日志/进 DTO
    const zip = Buffer.from(s.zipBase64!, 'base64');
    const { uploadUrl, ossObjectName, maxSize } = await getSkillImportFileUrl(rt);
    if (maxSize > 0 && zip.length > maxSize) {
      throw new AdapterError(`Skill zip 过大（${zip.length} 字节，AgentCore 上限 ${maxSize} 字节≈${(maxSize / 1024 / 1024).toFixed(0)}MB）`);
    }
    await putSkillZipToOss(uploadUrl, zip);
    const targetVersion = s.targetVersion || '0.0.1';
    const { skillName } = await uploadSkillViaOss(rt, { ossObjectName, targetVersion, overwrite: true });
    const detail = await getSkillDetail(rt, skillName);
    const version = resolveSkillPublishVersion(detail, targetVersion);
    // D2 幂等守卫：目标版本已发布即跳过 force-publish——同 zip 重传/同版本失败重试复用已发布版（不再 409）；
    // targetVersion 递增重传解析到新草稿版本正常发布；全新 skill 名（versions 空）行为不变
    const published = new Set(
      (Array.isArray(detail.versions) ? detail.versions : [])
        .map(v => String((v as Record<string, unknown>).version ?? ''))
        .filter(v => v && v !== 'HEAD'),
    );
    if (!published.has(version)) {
      await forcePublishSkillVersion(rt, skillName, version);
    }
    out.push({ name: skillName, version, bindTo: s.bindTo });
  }
  return out;
}

/** 凭证编排：按 name 幂等复用（credential 值脱敏不可读，重复创建同名会失败）；apiKey 明文仅进请求体 */
async function ensureCredentials(
  rt: AgentcoreAdminCtx, credentials: CreateTeamBody['credentials'],
): Promise<Array<{ credentialId: string; name: string; bindTo: string[] }>> {
  const out: Array<{ credentialId: string; name: string; bindTo: string[] }> = [];
  const existing = await listCredentials(rt);
  for (const c of credentials) {
    const found = existing.find(x => x.name === c.name);
    if (found) {
      out.push({ credentialId: found.credentialId, name: found.name, bindTo: c.bindTo });
      continue;
    }
    const created = await createCredential(rt, {
      name: c.name,
      credentialType: c.credentialType,
      credentialMetadata: JSON.stringify({ apiKey: c.apiKey }),
      ...(c.description ? { description: c.description } : {}),
    });
    out.push({ credentialId: created.credentialId, name: c.name, bindTo: c.bindTo });
  }
  return out;
}

function skillNamesForAgent(skills: Array<{ name: string; bindTo: string[] }>, agentName: string): string[] {
  return skills.filter(s => s.bindTo.includes(agentName)).map(s => s.name);
}

function mcpNamesForAgent(mcps: Array<{ name: string; bindTo: string[] }>, agentName: string): string[] {
  return mcps.filter(m => m.bindTo.includes(agentName)).map(m => m.name);
}

function credentialIdsForAgent(creds: Array<{ credentialId: string; bindTo: string[] }>, agentName: string): string[] {
  return creds.filter(c => c.bindTo.includes(agentName)).map(c => c.credentialId);
}

/** 组装 CreateMcp 的 auth：enabled=false 时 {enabled:false}；
 *  DIRECT_PROXY 启用 → directProxy{name,value}（name 缺省 Authorization）；
 *  HTTP_TO_MCP 启用 → httpToMcp:[{type,credential,position:header,name?}]（与 AgentCore 部署引擎口径一致） */
function buildMcpAuth(m: CreateTeamBody['mcps'][number]): Record<string, unknown> {
  if (!m.authEnabled) return { enabled: false };
  if (m.type === 'HTTP_TO_MCP') {
    return {
      enabled: true,
      httpToMcp: [{
        type: m.authType || 'apiKey',
        credential: m.apiKey,
        position: 'header',
        ...(m.headerName ? { name: m.headerName } : {}),
      }],
    };
  }
  return {
    enabled: true,
    directProxy: { name: m.headerName || 'Authorization', value: m.apiKey },
  };
}

/** REQ-2026-1693：归一化地址比较（origin+path 去尾斜杠、host 小写；query 保留） */
function normalizeAddress(a: string): string {
  try {
    const u = new URL(a);
    return (u.origin + u.pathname).replace(/\/+$/, '').toLowerCase() + (u.search || '');
  } catch {
    return a.replace(/\/+$/, '').toLowerCase();
  }
}

/** REQ-2026-1693（设计 §5.1）：占位符解析（provision 启动时，纯内存）。
 *  {{HEIDENG_BASE_URL}} → heidengBaseUrl（https 强制、去尾斜杠）；{{YUNXIAO_API_BASE}} → 项目云效实例 apiBaseUrl；
 *  {{MCP_<NAME>_URL}} → 向导人工填写值（未解析 → 显式失败点名缺失项，绝不猜测）。 */
export async function resolveMcpPlaceholders(ctx: ProvisionCtx): Promise<void> {
  const needHeideng = ctx.mcps.some(m => (m.address || '').includes(HEIDENG_BASE_PLACEHOLDER));
  const heidengBase = (ctx.heidengBaseUrl || '').replace(/\/+$/, '');
  if (needHeideng) {
    if (!heidengBase) throw new AdapterError('MCP 地址占位符未解析：缺少客户可达黑灯 HTTPS 地址（请在向导填写 heidengBaseUrl）');
    if (!/^https:\/\//i.test(heidengBase)) throw new AdapterError('客户可达黑灯地址必须为 https');
  }
  let yunxiaoBase = '';
  if (ctx.mcps.some(m => (m.address || '').includes(YUNXIAO_BASE_PLACEHOLDER))) {
    const cred = await projectYunxiaoCred(ctx.projectId);
    if (!cred?.apiBaseUrl || !cred.pat) throw new AdapterError('MCP 地址占位符未解析：云效实例凭证未配置（{{YUNXIAO_API_BASE}}），请先在系统配置 → 数据源接入 → 云效保存凭证');
    yunxiaoBase = cred.apiBaseUrl.replace(/\/+$/, '');
    ctx.extraSecrets.push(cred.pat);
  }
  for (const m of ctx.mcps) {
    let addr = m.address || '';
    if (heidengBase) addr = addr.split(HEIDENG_BASE_PLACEHOLDER).join(heidengBase);
    if (yunxiaoBase) addr = addr.split(YUNXIAO_BASE_PLACEHOLDER).join(yunxiaoBase);
    const left = /\{\{[^}]+\}\}/.exec(addr);
    if (left) throw new AdapterError(`MCP「${m.name}」地址占位符未解析：${left[0]}（请在向导填写具体地址）`);
    m.address = addr;
  }
}

/** MCP 编排：按 name 幂等复用（ListMcps 命中即用，重试安全）；source=existing 未命中则报错；source=new 走 CreateMcp；
 *  仅新建的参与 READY 就绪轮询（复用已就绪）。auth 的 header 值/apiKey 仅在本步骤内存流转，绝不落库/落日志/进 DTO。
 *  REQ-2026-1693 扩展（设计 §5.4）：
 *  - origin=builtin：复用必须过「名称+归一化地址相等」等价门，不符 → conflict 点名（禁止静默覆盖）；
 *    authSource=install-token 自动取安装令牌（Bearer），缺失显式中文失败；
 *  - origin=external + authSource=platform-credential：复用 ensureWorkspaceMcp 语义
 *    （isYunxiaoMcp 等价判定非仅同名、PAT 轮换、ProbeMcpOrigin、READY），显式记录刷新附注；
 *  - 缺省（custom/manual）= 既有行为逐字不变。全程不调用任何 Delete* 接口。 */
async function ensureMcps(
  rt: AgentcoreAdminCtx, mcps: CreateTeamBody['mcps'], ctx: ProvisionCtx,
): Promise<Array<{ mcpServerId: string; name: string; bindTo: string[] }>> {
  const out: Array<{ mcpServerId: string; name: string; bindTo: string[] }> = [];
  const existing = await listMcps(rt);
  const createdIds: string[] = [];
  for (const m of mcps) {
    const origin = m.origin ?? 'custom';
    const authSource = m.authSource ?? 'manual';

    // external + 平台凭证：复用云效官方托管 MCP 共享语义（等价判定/PAT 轮换/探测/READY）
    if (origin === 'external' && authSource === 'platform-credential') {
      const cred = await projectYunxiaoCred(ctx.projectId);
      if (!cred?.apiBaseUrl || !cred.pat) {
        throw new AdapterError('云效实例凭证未配置：请先在「系统配置 → 数据源接入 → 云效」保存实例访问域名、用户名与 PAT');
      }
      ctx.extraSecrets.push(cred.pat);
      const { mcp, reused, authRefreshed } = await ensureWorkspaceMcp(ctx.region, ctx.workspaceId, ctx.ak, ctx.sk, cred.apiBaseUrl, cred.pat, ctx.securityToken);
      if (authRefreshed) ctx.mcpNotes.push(`MCP「${mcp.name}」认证已按当前 PAT 刷新`);
      else if (reused) ctx.mcpNotes.push(`MCP「${mcp.name}」已复用`);
      out.push({ mcpServerId: mcp.mcpServerId, name: mcp.name, bindTo: m.bindTo });
      continue;
    }

    // 鉴权值解析：install-token 自动取安装令牌（仅内存；缺失显式中文失败，预检已前置拦截）
    let authValue = m.apiKey || '';
    if (authSource === 'install-token') {
      const token = await getMcpTokenValue(m.name);
      ctx.extraSecrets.push(token);
      authValue = 'Bearer ' + token;
    }

    const found = existing.find(x => x.name === m.name);
    if (found) {
      // builtin 等价门：名称+归一化地址相等才复用；不符 → conflict（禁止静默覆盖或删除）
      if (origin === 'builtin') {
        const full = await getMcp(rt, found.mcpServerId);
        const actual = normalizeAddress(full.addresses[0] || '');
        const expected = normalizeAddress(m.address || '');
        if (!expected || actual !== expected) {
          throw new AdapterError(`MCP「${m.name}」已存在但地址不一致（等价验证不通过），请改名或人工处理；禁止静默覆盖既有资源`);
        }
      }
      out.push({ mcpServerId: found.mcpServerId, name: found.name, bindTo: m.bindTo });
      continue;
    }
    if (m.source === 'existing') {
      throw new AdapterError(`MCP「${m.name}」在工作空间中不存在，请重新选择或改为定义新 MCP`);
    }
    const protocol = m.type === 'HTTP_TO_MCP' ? 'HTTP' : (m.protocol || 'SSE');
    const authEnabled = authSource !== 'manual' ? true : !!m.authEnabled;
    const body: Record<string, unknown> = {
      name: m.name,
      addresses: [m.address],
      type: m.type,
      protocol,
      auth: buildMcpAuth({ ...m, authEnabled, apiKey: authValue || m.apiKey, headerName: m.headerName || (authSource !== 'manual' ? 'Authorization' : m.headerName) }),
    };
    if (m.description) body.description = m.description;
    const created = await createMcp(rt, body);
    out.push({ mcpServerId: created.mcpServerId, name: m.name, bindTo: m.bindTo });
    createdIds.push(created.mcpServerId);
  }
  // 代理型 MCP 就绪后 agent 才能绑定（否则 AgentProjection.Incomplete / MCP server not ready）
  if (createdIds.length) {
    await pollUntil('MCP 服务', MCP_POLL_TIMES, async () => {
      const list = await listMcps(rt);
      const ready = new Set(list.filter(x => x.status === 'READY').map(x => x.mcpServerId));
      return createdIds.every(id => ready.has(id));
    });
  }
  return out;
}

async function ensureTeam(
  rt: AgentcoreAdminCtx, teamName: string, adminUserId: string, memberUserIds: string[], leaderAgentId: string, workerAgentIds: string[],
  packageFlow = false,
): Promise<string> {
  const existing = (await listTeamsWithStatus(rt)).find(t => t.name === teamName);
  if (existing) {
    // REQ-2026-1693（设计 §5.2）：包流程收紧为冲突——避免把既有团队静默当本次产物；非包流程保持既有按名复用（零回归）
    if (packageFlow) {
      throw new AdapterError(`团队「${teamName}」在目标工作空间已存在：包流程不允许静默复用既有团队，请改名（如加后缀）后重试`);
    }
    return existing.teamId;
  }
  // users：恰好 1 个 ADMIN + N 个 MEMBER（新建成员 + 选择的已有用户）；按 userId 去重（防 admin 与某 member 撞同 userId 的极端情形）
  const users: Array<{ userId: string; teamRole: string }> = [{ userId: adminUserId, teamRole: 'ADMIN' }];
  for (const uid of memberUserIds) {
    if (uid !== adminUserId && !users.some(u => u.userId === uid)) users.push({ userId: uid, teamRole: 'MEMBER' });
  }
  const created = await createTeam(rt, {
    name: teamName,
    users,
    agents: [
      { agentId: leaderAgentId, teamRole: 'LEADER' },
      ...workerAgentIds.map(agentId => ({ agentId, teamRole: 'WORKER' })),
    ],
  });
  await pollUntil(`团队「${teamName}」`, TEAM_POLL_TIMES, async () => {
    const t = (await listTeamsWithStatus(rt)).find(x => x.teamId === created.teamId);
    return !!t && t.status === 'Active';
  });
  return created.teamId;
}

/** 后台编排：逐步骤回写；任何失败 → failed（脱敏 error + 已建资源 result）；绝不上抛、绝不留下 running 孤儿 */
async function runProvision(ctx: ProvisionCtx): Promise<void> {
  const steps: StepRecord[] = [];
  const result: ResultRecord = {};
  const rt: AgentcoreAdminCtx = { region: ctx.region, workspaceId: ctx.workspaceId, ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken };

  try {
    // REQ-2026-1693（设计 §5.1）：占位符解析先行（纯内存；未解析显式失败，不创建任何资源）
    await resolveMcpPlaceholders(ctx);
    const packageFlow = isPackageFlowBody(ctx);
    // REQ-2026-1598 设计 delta：逐 Agent 有效模型（成员名 → 连接 + 模型名；未单独指定的成员取团队默认）
    const effectiveModels = new Map<string, { connectionId: string; modelName: string }>();
    const agentPlans = [ctx.leader, ...ctx.workers].map(agent => ({ agent, plan: planAgentModel(agent.model) }));
    const standalone = agentPlans.filter(p => p.plan.kind === 'reuse' || p.plan.kind === 'new').length;
    await runStep(ctx, steps, 'model', standalone ? `创建/复用模型连接（${standalone} 个 Agent 使用单独的模型连接）` : '创建/复用模型连接', async () => {
      result.modelConnectionId = await ensureModelConnection(rt, ctx.model);
      const resolved = new Map<string, string>();
      for (const { agent, plan } of agentPlans) {
        let effective = { connectionId: result.modelConnectionId, modelName: ctx.model.modelName };
        if (plan.kind === 'reuse' || plan.kind === 'new') {
          const key = plan.kind === 'reuse' ? `id:${plan.connectionId}` : `name:${plan.model.name}`;
          if (!resolved.has(key)) {
            resolved.set(key, await ensureModelConnection(rt, plan.kind === 'reuse'
              ? { connectionId: plan.connectionId, modelName: plan.modelName }
              : plan.model));
          }
          effective = { connectionId: resolved.get(key)!, modelName: plan.modelName };
        } else if (plan.kind === 'inherit') {
          effective = { connectionId: result.modelConnectionId, modelName: plan.modelName };
        }
        effectiveModels.set(agent.name, effective);
      }
    });
    await runStep(ctx, steps, 'admin', '创建/复用 Admin 用户', async () => {
      result.adminUserId = await ensureAdminUser(rt, ctx.admin);
    });
    result.memberUserIds = [];
    if (ctx.members.length || ctx.existingUserIds.length) {
      await runStep(ctx, steps, 'members', '创建/复用成员用户并校验已有用户', async () => {
        result.memberUserIds = await ensureTeamMembers(rt, ctx.members, ctx.existingUserIds);
      });
    }
    // Skills + MCP + 凭证先行创建（绑定表达式引用其 name/mcpServerId/credentialId），后续 leader/worker 组装 spec 时按 bindTo 注入
    result.skills = [];
    if (ctx.skills.length) {
      await runStep(ctx, steps, 'skills', '创建/导入 Skill 并发布', async () => {
        result.skills = await ensureSkills(rt, ctx.skills);
      });
    }
    result.mcps = [];
    if (ctx.mcps.length) {
      await runStep(ctx, steps, 'mcps', '创建/复用 MCP 服务并等待就绪', async () => {
        result.mcps = await ensureMcps(rt, ctx.mcps, ctx);
      });
      // REQ-2026-1693：MCP 步骤附注（复用/PAT 刷新显式记录，非敏感）
      if (ctx.mcpNotes.length) {
        const rec = steps[steps.length - 1];
        rec.detail += '；' + ctx.mcpNotes.join('；');
        await writeSteps(ctx.provisionId, steps);
      }
    }
    result.credentialIds = [];
    if (ctx.credentials.length) {
      await runStep(ctx, steps, 'credentials', '创建/复用凭证', async () => {
        result.credentialIds = await ensureCredentials(rt, ctx.credentials);
      });
    }
    await runStep(ctx, steps, 'leader', `创建 Leader 智能体「${ctx.leader.name}」（${hpaDetail(ctx.leader.hpa)}）${agentModelDetail(ctx.leader, effectiveModels.get(ctx.leader.name)!)}`, async () => {
      result.leaderAgentId = await ensureManagedAgent(rt, ctx.projectId, 'leader', ctx.leader,
        effectiveModels.get(ctx.leader.name)!,
        skillNamesForAgent(result.skills!, ctx.leader.name),
        credentialIdsForAgent(result.credentialIds!, ctx.leader.name),
        mcpNamesForAgent(result.mcps!, ctx.leader.name));
    });
    result.workerAgentIds = [];
    for (let i = 0; i < ctx.workers.length; i++) {
      const w = ctx.workers[i];
      await runStep(ctx, steps, `worker-${i + 1}`, `创建 Worker 智能体「${w.name}」（${hpaDetail(w.hpa)}）${agentModelDetail(w, effectiveModels.get(w.name)!)}`, async () => {
        const id = await ensureManagedAgent(rt, ctx.projectId, 'worker', w,
          effectiveModels.get(w.name)!,
          skillNamesForAgent(result.skills!, w.name),
          credentialIdsForAgent(result.credentialIds!, w.name),
          mcpNamesForAgent(result.mcps!, w.name));
        result.workerAgentIds!.push(id);
      });
    }
    await runStep(ctx, steps, 'team', `创建团队「${ctx.teamName}」`, async () => {
      result.teamId = await ensureTeam(rt, ctx.teamName, result.adminUserId!, result.memberUserIds || [], result.leaderAgentId!, result.workerAgentIds!, packageFlow || !!ctx.requireNewTeam);
    });
    await runStep(ctx, steps, 'bind', '绑定团队到项目（SSO 登录 + 落库）', async () => {
      await importTeam(ctx.projectId, {
        region: ctx.region,
        workspaceId: ctx.workspaceId,
        teamId: result.teamId!,
        userName: ctx.admin.userName,
        password: ctx.admin.password,
        injectContract: true,
      });
    });

    // REQ-2026-1598 路径 B：另存为模板（成功尾部、setResult 之前）。冻结语义：独立 try/catch 绝不上抛——
    // 团队已交付，模板失败不得把 provision 打成 failed；失败仅步骤 failed（detail 经既有 sanitizeError 脱敏）。
    if (ctx.saveAsTemplate) {
      const rec: StepRecord = { step: 'template', status: 'running', detail: `另存为模板「${ctx.saveAsTemplate.name}」`, at: new Date().toISOString() };
      steps.push(rec);
      await writeSteps(ctx.provisionId, steps);
      try {
        const tpl = await saveTemplateFromProvision({ ...ctx, saveAsTemplate: ctx.saveAsTemplate }, result);
        rec.status = 'done';
        rec.detail = `模板「${tpl.name}」已保存`;
        result.templateId = tpl.id;
      } catch (e) {
        rec.status = 'failed';
        rec.detail = sanitizeError(e, ctx);
      }
      rec.at = new Date().toISOString();
      await writeSteps(ctx.provisionId, steps);
    }

    // REQ-2026-1693（设计 §5.5/§5.6）：创建后验证 verify 步骤——**仅包流程执行**（B3 返修，TL 裁决方案①）：
    // 非包流程（手工创建/AI 助手/1598 旧模板）行为零改动（兼容红线 §0.3），不新增失败模式、无 verification 键
    //（前端验证摘要抽屉以 result.verification 存在为触发守卫，自动对齐）。
    // 回读比对 + MCP 工具核对 + 登录校验；真实派单样例需授权隔离环境，未授权项如实标注 blocked。
    // 失败不回滚已建资源（禁止删除），差异清单供人工处置。
    if (packageFlow) {
      await runStep(ctx, steps, 'verify', '创建后验证（回读比对角色/模型/Skill/MCP 逐项绑定）', async () => {
        const verification = await runVerification(ctx, result, effectiveModels);
        result.verification = verification;
        if (verification.diffs.length) {
          throw new AdapterError(`创建后验证发现 ${verification.diffs.length} 处差异：${verification.diffs.slice(0, 3).join('；')}${verification.diffs.length > 3 ? '…（完整清单见 verification）' : ''}`);
        }
      });
      if (result.verification?.blocked.length) {
        const rec = steps[steps.length - 1];
        rec.detail += `；${result.verification.blocked.length} 项未验证（阻塞原因见 verification.blocked）`;
        await writeSteps(ctx.provisionId, steps);
      }
    }

    // 全部成功：result 交付那些已建资源 id（无任何密钥），供前端展示与排障
    await setResult(ctx.provisionId, steps, result);
  } catch (e) {
    await setFailed(ctx.provisionId, steps, result, sanitizeError(e, ctx)).catch(() => undefined);
  }
}

/* ==================== REQ-2026-1693 创建后验证（设计 §5.6） ==================== */

/** MCP StreamableHTTP 只读探测（initialize → tools/list）：以安装令牌对 {{HEIDENG_BASE_URL}}/<name>/mcp
 *  做真实只读交互；URL/令牌仅内存。失败返回原因（调用方决定 warn/blocked），绝不输出凭证。 */
async function mcpStreamableReadonlyProbe(baseUrl: string, name: string, token: string): Promise<{ ok: boolean; toolCount?: number; reason?: string }> {
  const url = baseUrl.replace(/\/+$/, '') + '/' + name + '/mcp';
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
    Authorization: 'Bearer ' + token,
  };
  const parseBody = async (res: Response): Promise<Record<string, unknown>> => {
    const text = await res.text();
    // SSE 形态：取 data: 行；JSON 形态直接 parse
    const dataLine = text.split('\n').find(l => l.startsWith('data:'));
    const payload = dataLine ? dataLine.slice(5).trim() : text;
    try { return JSON.parse(payload) as Record<string, unknown>; } catch { return {}; }
  };
  try {
    const init = await fetch(url, {
      method: 'POST', headers, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'heideng-verify', version: '1.0.0' } } }),
    });
    if (!init.ok) return { ok: false, reason: 'initialize HTTP ' + init.status };
    const sessionId = init.headers.get('mcp-session-id') || '';
    await parseBody(init);
    const h2 = { ...headers, ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}) };
    const list = await fetch(url, {
      method: 'POST', headers: h2, signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    });
    if (!list.ok) return { ok: false, reason: 'tools/list HTTP ' + list.status };
    const body = await parseBody(list);
    const result = (body.result && typeof body.result === 'object' ? body.result : {}) as Record<string, unknown>;
    const tools = Array.isArray(result.tools) ? result.tools : [];
    return { ok: true, toolCount: tools.length };
  } catch (e) {
    return { ok: false, reason: (e instanceof Error ? e.message : '网络错误').replace(/https?:\/\/\S+/g, '[地址已脱敏]').slice(0, 120) };
  }
}

/** 创建后验证：期望=创建请求/包清单，实际=平台回读；差异逐项记录（零密钥）。
 *  回读比对 + ListMcpTools/ProbeMcpOrigin + 团队登录校验为自动化部分；
 *  真实只读 tools/call 样例与黑灯派单回执需授权隔离环境，未授权项标注 blocked（不得写成通过）。 */
async function runVerification(
  ctx: ProvisionCtx, result: ResultRecord, effectiveModels: Map<string, { connectionId: string; modelName: string }>,
): Promise<VerificationRecord> {
  const started = Date.now();
  const items: VerificationItem[] = [];
  const diffs: string[] = [];
  const blocked: string[] = [];
  const rt: AgentcoreAdminCtx = { region: ctx.region, workspaceId: ctx.workspaceId, ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken };
  const addDiff = (label: string, detail: string): void => {
    diffs.push(`${label}：${detail}`);
    items.push({ key: label, label, status: 'diff', detail });
  };
  const addPass = (label: string, detail: string): void => { items.push({ key: label, label, status: 'pass', detail }); };

  // 1. 团队回读：成员/角色
  try {
    const team = await getTeam(ctx.region, ctx.workspaceId, result.teamId!, ctx.ak, ctx.sk, ctx.securityToken);
    const expectAgents = new Map<string, string>([[ctx.leader.name, 'LEADER'], ...ctx.workers.map(w => [w.name, 'WORKER'] as [string, string])]);
    const actualAgents = new Map(team.agents.map(a => [a.name, a.teamRole]));
    // N7 返修：pass 判定只看本项自身差异，不受先前无关 diff 影响
    const diffsBefore = diffs.length;
    for (const [nm, role] of expectAgents) {
      if (actualAgents.get(nm) !== role) addDiff(`团队成员「${nm}」`, `期望角色 ${role}，实际 ${actualAgents.get(nm) ?? '缺失'}`);
    }
    if (diffs.length === diffsBefore) addPass('团队成员/角色', `${expectAgents.size} 个智能体角色一致`);
    const adminOk = team.users.some(u => u.teamRole === 'ADMIN' && u.name === ctx.admin.userName);
    if (!adminOk) addDiff('团队 ADMIN', `期望管理员 ${ctx.admin.userName}，实际未命中`);
    else addPass('团队 ADMIN', '管理员一致');
  } catch (e) {
    addDiff('团队回读', sanitizeError(e, ctx));
  }

  // 2. 逐 agent spec 回读：instruction（剥契约）/model/skills/tools/credentialReferences
  const agentIds = new Map<string, string>([[ctx.leader.name, result.leaderAgentId!], ...ctx.workers.map((w, i) => [w.name, result.workerAgentIds![i]] as [string, string])]);
  for (const [nm, agentId] of agentIds) {
    const def = nm === ctx.leader.name ? ctx.leader : ctx.workers.find(w => w.name === nm)!;
    try {
      const spec = await getManagedAgentSpecification(rt, agentId);
      // instruction：两侧剥契约后比对
      const actualInstr = stripContractClause(String(spec.instruction ?? '')).text;
      const expectInstr = stripContractClause(def.instruction || '').text;
      if (actualInstr !== expectInstr) addDiff(`成员「${nm}」instruction`, '回读与期望不一致（剥契约后）');
      // model
      const m = (spec.model && typeof spec.model === 'object' ? spec.model : {}) as Record<string, unknown>;
      const eff = effectiveModels.get(nm)!;
      if (String(m.modelConnectionId ?? '') !== eff.connectionId || String(m.modelName ?? '') !== eff.modelName) {
        addDiff(`成员「${nm}」模型`, `期望 ${eff.modelName}，实际 ${String(m.modelName ?? '缺失')}`);
      }
      // skills 集合
      const skillArr = (Array.isArray(spec.configuredSkills) ? spec.configuredSkills : Array.isArray(spec.skills) ? spec.skills : []) as Array<Record<string, unknown>>;
      const actualSkills = new Set(skillArr.map(s => String(s.name ?? '')).filter(Boolean));
      const expectSkills = new Set(skillNamesForAgent(result.skills || [], nm));
      for (const s of expectSkills) if (!actualSkills.has(s)) addDiff(`成员「${nm}」Skill 绑定`, `期望「${s}」未回读到`);
      for (const s of actualSkills) if (!expectSkills.has(s)) addDiff(`成员「${nm}」Skill 绑定`, `回读到非期望「${s}」`);
      // MCP tools 集合
      const tools = (Array.isArray(spec.tools) ? spec.tools : []) as Array<Record<string, unknown>>;
      const actualMcps = new Set(tools.filter(t => String(t.type ?? '') === 'MCP').map(t => String(t.name ?? '')).filter(Boolean));
      const expectMcps = new Set(mcpNamesForAgent(result.mcps || [], nm));
      for (const x of expectMcps) if (!actualMcps.has(x)) addDiff(`成员「${nm}」MCP 绑定`, `期望「${x}」未回读到`);
      for (const x of actualMcps) if (!expectMcps.has(x)) addDiff(`成员「${nm}」MCP 绑定`, `回读到非期望「${x}」`);
      // credentialReferences 数量
      const env = (spec.environment && typeof spec.environment === 'object' ? spec.environment : {}) as Record<string, unknown>;
      const refs = Array.isArray(env.credentialReferences) ? env.credentialReferences : [];
      const expectCreds = credentialIdsForAgent(result.credentialIds || [], nm).length;
      if (refs.length !== expectCreds) addDiff(`成员「${nm}」凭证引用`, `期望 ${expectCreds} 条，实际 ${refs.length} 条`);
      if (!diffs.some(d => d.startsWith(`成员「${nm}」`))) addPass(`成员「${nm}」回读`, 'instruction/模型/Skill/MCP/凭证引用一致');
    } catch (e) {
      addDiff(`成员「${nm}」spec 回读`, sanitizeError(e, ctx));
    }
  }

  // 3. MCP 工具核对：ListMcpTools（工具数>0）+ ProbeMcpOrigin（best-effort）
  for (const m of result.mcps || []) {
    try {
      const tools = await listMcpTools(ctx.region, ctx.workspaceId, m.mcpServerId, ctx.ak, ctx.sk, ctx.securityToken);
      if (tools.length > 0) addPass(`MCP「${m.name}」工具`, `ListMcpTools 返回 ${tools.length} 个工具`);
      else addDiff(`MCP「${m.name}」工具`, 'ListMcpTools 返回 0 个工具');
    } catch (e) {
      items.push({ key: `MCP「${m.name}」工具`, label: `MCP「${m.name}」工具`, status: 'warn', detail: '工具清单读取失败：' + sanitizeError(e, ctx) });
    }
  }

  // 4. 团队登录：只读校验管理员口令（不重置）
  try {
    const v = await verifyWorkspaceUserPassword({
      region: ctx.region, workspaceId: ctx.workspaceId,
      userName: ctx.admin.userName, password: ctx.admin.password,
      accessKeyId: ctx.ak, accessKeySecret: ctx.sk, securityToken: ctx.securityToken,
    });
    if (v.ok) addPass('团队登录', '管理员 SSO 口令校验通过');
    else addDiff('团队登录', v.detail);
  } catch (e) {
    addDiff('团队登录', sanitizeError(e, ctx));
  }

  // 5. 内置 MCP 真实只读交互（StreamableHTTP initialize→tools/list）：前提具备才执行
  const heidengBase = (ctx.heidengBaseUrl || '').replace(/\/+$/, '');
  for (const m of ctx.mcps) {
    if ((m.origin ?? 'custom') !== 'builtin' || (m.authSource ?? 'manual') !== 'install-token') continue;
    if (!heidengBase) {
      blocked.push(`MCP「${m.name}」真实只读交互：未验证（缺少客户可达黑灯 HTTPS 地址）`);
      items.push({ key: `MCP「${m.name}」只读交互`, label: `MCP「${m.name}」只读交互`, status: 'blocked', detail: '未验证（缺少黑灯 HTTPS 地址）' });
      continue;
    }
    try {
      const token = await getMcpTokenValue(m.name);
      const probe = await mcpStreamableReadonlyProbe(heidengBase, m.name, token);
      if (probe.ok) addPass(`MCP「${m.name}」只读交互`, `initialize+tools/list 通过（${probe.toolCount} 个工具）`);
      else addDiff(`MCP「${m.name}」只读交互`, probe.reason || '探测失败');
    } catch (e) {
      blocked.push(`MCP「${m.name}」真实只读交互：未验证（${sanitizeError(e, ctx)}）`);
      items.push({ key: `MCP「${m.name}」只读交互`, label: `MCP「${m.name}」只读交互`, status: 'blocked', detail: '未验证（安装令牌不可用）' });
    }
  }

  // 6. 真实只读 tools/call 样例与黑灯派单回执：需授权隔离环境执行无副作用样例；未获授权如实标注 blocked
  blocked.push('黑灯派单与回执样例：未验证（需在授权隔离环境执行无副作用样例任务，本轮未获授权，不以模拟冒充实测）');
  items.push({ key: '黑灯派单样例', label: '黑灯派单与回执样例', status: 'blocked', detail: '未验证（需授权隔离环境）' });

  return { items, diffs, durationMs: Date.now() - started, taskIds: [], blocked };
}

/* ==================== 对外 API ==================== */

/** 发起创建：同步预检（凭证/落库）→ 202 返回 provisionId → 后台编排。
 *  REQ-2026-1693（设计 §5.5）：带 idempotencyKey 时请求级幂等——命中 running/succeeded 直接返回既有 id；
 *  命中 failed/interrupted → 422 引导重提（资源按名复用不重复创建）；并发撞键（23505）回读返回既有 id。
 *  不带键 = 既有行为逐字不变。 */
export async function createAgentTeam(projectId: number, body: CreateTeamBody, userId: number): Promise<string> {
  const { instance, ak, sk, securityToken } = await requireProjectAgentCtx(projectId);
  if (body.idempotencyKey) {
    const prior = await queryOne<{ provision_id: string; status: ProvisionRow['status'] }>(
      'SELECT provision_id, status FROM agent_team_provision WHERE project_id = $1 AND idempotency_key = $2',
      [projectId, body.idempotencyKey]);
    if (prior) {
      if (prior.status === 'running' || prior.status === 'succeeded') return prior.provision_id;
      throw new AdapterError('该幂等键的创建已失败：请重新提交（已建资源将按名复用，不会重复创建）');
    }
  }
  const provisionId = 'prov-' + randomUUID();
  const ctx: ProvisionCtx = {
    provisionId, projectId, userId, instance, ak, sk,
    region: body.region, workspaceId: body.workspaceId, teamName: body.teamName,
    admin: body.admin, members: body.members ?? [], existingUserIds: body.existingUserIds ?? [],
    model: body.model, leader: body.leader, workers: body.workers,
    skills: body.skills ?? [], mcps: body.mcps ?? [], credentials: body.credentials ?? [],
    saveAsTemplate: body.saveAsTemplate,
    // REQ-2026-1693 additive（内存）
    requireNewTeam: body.requireNewTeam, idempotencyKey: body.idempotencyKey, heidengBaseUrl: body.heidengBaseUrl, securityToken,
    extraSecrets: [], mcpNotes: [],
  };
  const steps: StepRecord[] = [{ step: 'prepared', status: 'done', detail: '已受理', at: new Date().toISOString() }];
  try {
    // REQ-2026-1735（R2）：claim 即写归属 + 心跳（设计 §4.3）；off 回退档两列不写（逐字现状 SQL）
    const podAware = config.recoveryPodAware;
    await query(
      `INSERT INTO agent_team_provision
         (provision_id, project_id, instance, region, workspace_id, status, request, steps, created_by, idempotency_key, created_at, updated_at` +
      (podAware ? ', owner_pod, heartbeat_at' : '') + `)
       VALUES ($1,$2,$3,$4,$5,'running',$6::jsonb,$7::jsonb,$8,$9,NOW(),NOW()` + (podAware ? ', $10, NOW()' : '') + `)`,
      [provisionId, projectId, instance, body.region, body.workspaceId, JSON.stringify(redactedRequest(ctx)), JSON.stringify(steps), userId, body.idempotencyKey ?? null,
        ...(podAware ? [getProcessIdentity().ownerPod] : [])],
    );
  } catch (e) {
    // 并发撞键：回读返回既有 id（不新建编排）
    if ((e as { code?: string }).code === '23505' && body.idempotencyKey) {
      const prior = await queryOne<{ provision_id: string; status: ProvisionRow['status'] }>(
        'SELECT provision_id, status FROM agent_team_provision WHERE project_id = $1 AND idempotency_key = $2',
        [projectId, body.idempotencyKey]);
      if (prior) {
        if (prior.status === 'running' || prior.status === 'succeeded') return prior.provision_id;
        throw new AdapterError('该幂等键的创建已失败：请重新提交（已建资源将按名复用，不会重复创建）');
      }
    }
    throw e;
  }
  void runProvision(ctx);
  return provisionId;
}

/** 轮询进度（读库；脱敏结果零密钥） */
export async function getAgentTeamProvision(projectId: number, provisionId: string): Promise<ProvisionDto> {
  const row = await queryOne<ProvisionRow>(
    'SELECT * FROM agent_team_provision WHERE provision_id = $1 AND project_id = $2', [provisionId, projectId]);
  if (!row) throw new AdapterError('创建任务不存在或已过期');
  return toDto(row);
}

/** 孤儿编排恢复（REQ-2026-1735 R2 Pod 化，设计 §5.2）：遗留 running 编排标记 interrupted（内存密钥已随进程消失，不可续跑）。
 *  scope='stale' 只收敛「非本进程且心跳超时」或「NULL 历史遗留」；scope='own' 排水自收敛；
 *  off 回退档 scope='stale' 逐字旧全局 UPDATE。finished_at=NOW() 保留；条件 UPDATE 保证收敛恰 1 次。 */
export async function recoverStaleProvisions(scope: RecoveryScope = 'stale'): Promise<number> {
  const reasons = RECOVERY_REASONS.provision;
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    return exec(
      `UPDATE agent_team_provision SET status='interrupted', error=$1,
         finished_at=NOW(), updated_at=NOW() WHERE status='running'`,
      [reasons.legacy]);
  }
  const ctx = recoveryContext();
  const params: unknown[] = scope === 'own' ? [reasons.drain] : [reasons.legacy, reasons.timeout];
  const where = scope === 'own'
    ? ownLeftoversWhere(ctx, 'status', 'running', params)
    : staleOwnerWhere(ctx, 'status', 'running', params);
  const errorExpr = scope === 'own' ? '$1' : 'CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END';
  return exec(
    `UPDATE agent_team_provision SET status='interrupted', error=${errorExpr},
       finished_at=NOW(), updated_at=NOW() WHERE ${where.sql}`,
    params);
}
