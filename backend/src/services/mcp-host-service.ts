import { randomBytes, timingSafeEqual } from 'node:crypto';
import { access } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { config } from '../config';
import { exec, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { maskHint, openSecret, sealSecret, type CipherEnvelope } from '../crypto/secret-box';
import { createAgentReviewServer, resolveAgentReviewEnv } from '../mcp/agent-review/server';
import { createDefaultAgentReviewHost } from '../mcp/agent-review/host';
// 迁入的 Node MCP（《mcp-host-in-dashboard》D2）：工具注册代码保留 JS，经统一注入契约 createMcpServer({ env, host }) 接入宿主
import { createMcpServer as createInspectServer } from '../mcp/heideng-inspect/server.js';
import { createMcpServer as createTeamAdminServer } from '../mcp/heideng-team-admin/server.js';
import { createMcpServer as createGiteaServer } from '../mcp/gitea/server.js';
import { createMcpServer as createRepoServer } from '../mcp/create-repo/server.js';
import { createMcpServer as createAcrServer } from '../mcp/acr-repository/server.js';
import { createMcpServer as createFlowServer } from '../mcp/create-flow/server.js';
import { queryReadOnly } from '../db/read-only-pool';
import { createMcp, getMcp, listMcps, probeMcpOrigin, updateMcpAuth, type AgentcoreMcp } from '../adapters/agentcore';
import { recordEvent } from './event-service';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import { openYunxiaoCredential, yunxiaoOrgOf } from './yunxiao-credential-service';
import { getMcpTokenValue, hasMcpToken, listMcpTokens, putMcpToken } from './platform-mcp-token-service';
import { importTeam, listProjectTeams } from './agent-team-service';
// REQ-2026-1768：create-flow 项目发布工具进程内直调唯一 startDeployment 实现（MCP 不套 MCP）
import { startDeployment } from './project-deployment-service';
import { searchProjectCode as codeGraphSearchProjectCode } from './code-graph-service';
import { listIntegrations, openStoredSecrets } from './integration-service';
import {
  listMcpWorkspaces, mcpWorkspaceCredentials, resolveMcpMatrixWorkspace, resolveMcpProjectBinding, resolveMcpWorkspace, type McpBoundWorkspace,
} from './mcp-workspace-context-service';
import {
  findWorkspaceTokenScope, getWorkspaceTokenValue, issueWorkspaceToken, listWorkspaceTokens, markWorkspaceTokenRegistered,
  revokeWorkspaceToken, type McpWorkspaceTokenScope,
} from './mcp-workspace-token-service';
import { assertNotDraining, isDraining, trackInflight } from './runtime-state';

/**
 * MCP 宿主（《mcp-host-in-dashboard》D1 / D3 / D6 / D7 / D8）：自建 MCP 以 BFF 进程内形态对外提供，
 * 对外地址 {BASE_PATH}/<服务名>/mcp，按需启停。
 *
 * - 服务清单：MCP_HOST_DEFINITIONS。每个服务声明配置 schema、密钥字段和运行时构造函数；接入新服务只需在此追加一项。
 * - 运行态（state / error / 就绪报告）只在内存；管理员的启停选择与配置落 app_setting（key = mcp_host_settings）。
 * - 默认全部 stopped；BFF 重启后恢复管理员上次显式启用的服务，启动失败按指数退避自动重试（逃生开关 MCP_HOST_RESTORE=off）。
 * - 协议端点不经过 /api/* 的会话鉴权，由本服务按该服务的安装令牌（platform_mcp_token）校验。
 * - 无状态 Streamable HTTP：每个请求新建服务端实例与 transport（D1 实测补充），在途请求登记到 runtime-state，
 *   优雅停机时随排水预算一并等待。
 * - 配置变更在下一次请求生效（实例按请求重建，无需重启）；凭证在每次工具调用时解析。
 * - 凭证纪律：安装令牌与密钥只在内存流转，对外只出掩码（轮换响应里的一次性明文除外）。
 */

export type McpHostState = 'stopped' | 'starting' | 'running' | 'stopping' | 'error';

/** 服务对象归类（REQ-2026-1781 设计 §3.1）：展示维度，与 kind（来源）正交；固定五枚举 */
export type McpServiceTarget = 'yunxiao' | 'jenkins' | 'code-hosting' | 'dashboard' | 'other';

const SERVICE_TARGETS: readonly McpServiceTarget[] = ['yunxiao', 'jenkins', 'code-hosting', 'dashboard', 'other'];

/** 归一化（设计 §3.3）：仅五枚举字面量原样通过；未声明(undefined)/null/空串/未知/非字符串一律 other */
export function normalizeServiceTarget(value: unknown): McpServiceTarget {
  return SERVICE_TARGETS.includes(value as McpServiceTarget) ? (value as McpServiceTarget) : 'other';
}

/** 宿主托管服务的运行时接口：由各服务的 createRuntime 按当前配置产出，实例不跨请求保存状态 */
export interface McpHostRuntimeApi {
  /** 就绪解析：解析引用的凭证与配置，缺失时抛出可读错误；返回的非敏感摘要供界面展示 */
  check(): Promise<Record<string, unknown>>;
  /** 新建一个服务端实例（每个协议请求调用一次，须轻量）。workspace 为调用所凭令牌绑定的工作空间，全局令牌为 null */
  createServer(ctx?: { workspace: McpBoundWorkspace | null }): { connect(transport: Transport): Promise<void> };
  /** 就绪检查报告（等价原各 MCP 的 npm run doctor），不改变运行态 */
  probe(): Promise<unknown>;
}

export interface McpHostDefinition {
  /** 服务名 = 路由段 = 安装令牌名 */
  name: string;
  kind: 'builtin' | 'governed';
  /** 一句话用途 */
  title: string;
  /** 专有配置（非密钥）的完整 schema，带默认值 */
  configSchema: z.ZodTypeAny;
  /** 密钥字段名（值以 secret-box 信封保存） */
  secretKeys: readonly string[];
  createRuntime(ctx: { config: Record<string, unknown>; secrets: Record<string, string> }): McpHostRuntimeApi;
  /** 服务对象归类（展示维度，与 kind 正交）；未声明按 other 归一化下发 */
  serviceTarget?: McpServiceTarget;
}

/* ---------------- 服务清单 ---------------- */

const AGENT_REVIEW_CONFIG = z.object({
  region: z.string().trim().min(1).max(32).default('cn-beijing'),
  agentcoreRegion: z.string().trim().max(32).default(''),
  logSource: z.enum(['sls', 'local']).default('sls'),
  localLogDir: z.string().trim().min(1).max(512).default('/var/lib/docker/containers'),
  httpTimeoutSeconds: z.number().int().min(1).max(120).default(15),
  slsNetwork: z.enum(['intranet', 'public']).optional(),
  matrixHomeserver: z.string().trim().max(512).default(''),
  matrixUsername: z.string().trim().max(128).default(''),
});

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function createAgentReviewRuntime(ctx: { config: Record<string, unknown>; secrets: Record<string, string> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  const env = resolveAgentReviewEnv({
    region: text(cfg.region),
    agentcoreRegion: text(cfg.agentcoreRegion),
    logSource: cfg.logSource === 'local' ? 'local' : 'sls',
    localLogDir: text(cfg.localLogDir),
    httpTimeoutSeconds: Number(cfg.httpTimeoutSeconds),
    ...(cfg.slsNetwork ? { slsNetwork: cfg.slsNetwork as 'intranet' | 'public' } : {}),
  });
  const host = createDefaultAgentReviewHost({
    matrixConfig: async () => ({
      homeserver: text(cfg.matrixHomeserver) || undefined,
      username: text(cfg.matrixUsername) || undefined,
      accessToken: ctx.secrets.matrixAccessToken || undefined,
      password: ctx.secrets.matrixPassword || undefined,
    }),
  });
  return {
    // 必需的是平台阿里云凭证（SLS 与 AgentCore 查询都依赖它）；Matrix 未就绪只影响 Matrix 类工具，不阻止启动
    check: async () => {
      const creds = await resolveAliyunCredContext();
      if (!creds) throw new AdapterError('未配置平台阿里云凭证：请在系统配置页「阿里云凭证」填写 AccessKey，或切换为角色模式');
      let matrix = '已就绪';
      try {
        await host.matrixContext();
      } catch (e) {
        matrix = '未就绪：' + message(e);
      }
      return { aliyun: '已就绪', matrix };
    },
    // 令牌绑定的工作空间随请求传入；数据类工具按入参里的工作空间 ID 解析，Matrix 类工具按令牌绑定或任务 / 房间所属团队解析
    createServer: ctx => {
      const bound = ctx?.workspace ?? null;
      return createAgentReviewServer({
        env, host,
        request: {
          workspace: bound,
          resolveWorkspace: args => resolveMcpWorkspace({ ...args, bound }),
          resolveMatrixWorkspace: args => resolveMcpMatrixWorkspace({ ...args, bound }),
          credentialsFor: mcpWorkspaceCredentials,
        },
      });
    },
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      try {
        if (await resolveAliyunCredContext()) {
          items.push({ key: 'aliyun', ok: true, value: '已就绪' });
        } else {
          items.push({ key: 'aliyun', ok: false, value: '未配置' });
          errors.push('平台阿里云凭证未配置：请在系统配置页「阿里云凭证」填写 AccessKey，或切换为角色模式');
        }
      } catch (e) {
        items.push({ key: 'aliyun', ok: false, value: message(e) });
        errors.push('平台阿里云凭证不可用：' + message(e));
      }
      try {
        await host.matrixContext();
        items.push({ key: 'matrix', ok: true, value: '已就绪' });
      } catch (e) {
        items.push({ key: 'matrix', ok: false, value: message(e) });
        warnings.push('Matrix 未就绪，Matrix 类工具将不可用：' + message(e));
      }
      try {
        await access(env.localLogDir);
        items.push({ key: 'localLogDir', ok: true, value: env.localLogDir });
      } catch {
        items.push({ key: 'localLogDir', ok: false, value: env.localLogDir });
        warnings.push('本地容器日志目录不可读：' + env.localLogDir + '（本地日志源不可用，SLS 查询不受影响）');
      }
      return { ok: errors.length === 0, errors, warnings, items, at: new Date().toISOString() };
    },
  };
}

/* ---------------- 迁入的 Node MCP：配置 schema 与运行时 ---------------- */

const INSPECT_CONFIG = z.object({
  /** query_db 的服务端行数硬上限 */
  maxRows: z.number().int().min(1).max(1000).default(200),
  statementTimeoutMs: z.number().int().min(500).max(120000).default(15000),
});

/** heideng-inspect：数据库查询共用 BFF 的只读连接池；代码检索进程内直调 BFF 的检索服务（不再经管理员口令回环） */
function createInspectRuntime(ctx: { config: Record<string, unknown> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  const env = { DB_MAX_ROWS: String(cfg.maxRows), DB_STATEMENT_TIMEOUT_MS: String(cfg.statementTimeoutMs) };
  return {
    check: async () => {
      await queryReadOnly('SELECT 1', 1); // 数据库不可达时抛出可读错误
      return {
        database: '已就绪（只读）',
        kubernetes: process.env.KUBERNETES_SERVICE_HOST
          ? '集群内：可读取 Pod 日志与工作负载状态'
          : '非集群环境：Pod 日志与工作负载状态工具不可用',
      };
    },
    createServer: () => createInspectServer({
      env,
      host: {
        searchProjectCode: async (projectId: number, q: string, limit: number) =>
          ({ ok: true, ...(await codeGraphSearchProjectCode(projectId, q, limit)) }),
      },
    }),
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      try {
        await queryReadOnly('SELECT 1', 1);
        items.push({ key: 'database', ok: true, value: '已就绪（只读）' });
      } catch (e) {
        items.push({ key: 'database', ok: false, value: message(e) });
        errors.push('数据库不可用：' + message(e));
      }
      const inCluster = !!process.env.KUBERNETES_SERVICE_HOST;
      items.push({ key: 'kubernetes', ok: inCluster, value: inCluster ? '集群内' : '非集群环境' });
      return { ok: errors.length === 0, errors, warnings: inCluster ? [] : ['非集群环境：Pod 日志与工作负载状态工具不可用'], items, at: new Date().toISOString() };
    },
  };
}

const TEAM_ADMIN_CONFIG = z.object({
  /** 刷新团队令牌时默认使用的 workspace 登录用户名（工具入参未指定、团队也没有记录导入人时使用） */
  workspaceAdminUsername: z.string().trim().min(1).max(64).default('admin-user'),
});

/** heideng-team-admin：团队列表与重新导入进程内直调 BFF 的团队服务；SSO 口令来自本服务配置里的密钥 */
function createTeamAdminRuntime(ctx: { config: Record<string, unknown>; secrets: Record<string, string> }): McpHostRuntimeApi {
  const env = { WORKSPACE_ADMIN_USERNAME: String(ctx.config.workspaceAdminUsername) };
  const host = {
    listProjectTeams,
    importTeam,
    workspaceSsoPassword: async () => ctx.secrets.workspaceAdminPassword || '',
  };
  return {
    // 没有配置 SSO 口令也允许启动：列出团队的工具可用，只有「刷新团队令牌」会在调用时提示缺少口令
    check: async () => ({
      teamService: '已就绪',
      ssoPassword: ctx.secrets.workspaceAdminPassword ? '已配置' : '未配置：「刷新团队令牌」工具不可用，可在本服务的配置里填写',
    }),
    createServer: () => createTeamAdminServer({ env, host }),
    probe: async () => {
      const configured = !!ctx.secrets.workspaceAdminPassword;
      return {
        ok: true, errors: [], warnings: configured ? [] : ['未配置 workspace SSO 口令：「刷新团队令牌」工具不可用'],
        items: [{ key: 'teamService', ok: true, value: '已就绪' }, { key: 'ssoPassword', ok: configured, value: configured ? '已配置' : '未配置' }],
        at: new Date().toISOString(),
      };
    },
  };
}

const GITEA_CONFIG = z.object({
  /** Gitea / Forgejo 集成实例名（系统配置「数据源接入」里接入的实例）；访问令牌从该实例的凭证读取 */
  giteaInstance: z.string().trim().max(32).default(''),
  /** 留空时使用该实例的地址 */
  baseUrl: z.string().trim().max(512).default(''),
  /** 代码库 clone 地址使用的公网基址；留空时依次使用 baseUrl、实例地址 */
  publicUrl: z.string().trim().max(512).default(''),
  /** 组织名 */
  org: z.string().trim().min(1).max(100).default('hdq'),
});

/** 解析 gitea 的运行环境：访问令牌每次从集成实例的凭证读取（仅内存），实例凭证轮换后下一次调用即生效 */
async function giteaEnv(cfg: Record<string, unknown>): Promise<Record<string, string>> {
  const instanceName = String(cfg.giteaInstance || '');
  const instance = instanceName
    ? (await listIntegrations()).find(i => i.name === instanceName && (i.key === 'gitea' || i.key === 'forgejo'))
    : null;
  const token = instance ? String((await openStoredSecrets(instance.name))?.pat ?? '') : '';
  if (!token) {
    throw new AdapterError('gitea 凭证未就绪：请先在「数据源接入」里接入 Gitea / Forgejo 实例，再在本服务的配置里选择该实例');
  }
  const instanceBaseUrl = String(instance?.config?.baseUrl ?? '').replace(/\/+$/, '');
  const baseUrl = String(cfg.baseUrl || '') || instanceBaseUrl || 'http://gitea:3000';
  return {
    GITEA_BASE_URL: baseUrl,
    GITEA_PUBLIC_URL: String(cfg.publicUrl || '') || baseUrl,
    GITEA_TOKEN: token,
    GITEA_ORG: String(cfg.org || 'hdq'),
  };
}

function createGiteaRuntime(ctx: { config: Record<string, unknown> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  return {
    check: async () => {
      const env = await giteaEnv(cfg);
      return { instance: String(cfg.giteaInstance || '(未选择实例)'), baseUrl: env.GITEA_BASE_URL, org: env.GITEA_ORG };
    },
    // gitea 的配置在创建服务端实例时同步读取，所以先解析出环境再创建实例
    createServer: () => serverWithEnv(() => giteaEnv(cfg), env => createGiteaServer({ env })),
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      try {
        const env = await giteaEnv(cfg);
        items.push({ key: 'instance', ok: true, value: String(cfg.giteaInstance || '') });
        items.push({ key: 'baseUrl', ok: true, value: env.GITEA_BASE_URL });
        items.push({ key: 'org', ok: true, value: env.GITEA_ORG });
      } catch (e) {
        items.push({ key: 'instance', ok: false, value: message(e) });
        errors.push(message(e));
      }
      return { ok: errors.length === 0, errors, warnings: [], items, at: new Date().toISOString() };
    },
  };
}

/** 先解析出本次请求的环境（凭证只在这一刻从平台读取，仅内存），再创建并连接服务端实例 */
function serverWithEnv(
  buildEnv: () => Promise<Record<string, string>>,
  make: (env: Record<string, string>) => { connect(transport: Transport): Promise<void> },
): { connect(transport: Transport): Promise<void> } {
  return {
    connect: async (transport: Transport) => {
      await make(await buildEnv()).connect(transport);
    },
  };
}

/* ---------------- 云效与阿里云凭证 → 迁入 MCP 的环境变量 ---------------- */

const YUNXIAO_INSTANCE = z.string().trim().max(32).default('');
const optionalText = (max: number) => z.string().trim().max(max).default('');

/**
 * 云效凭证实例（「系统配置 → 数据源接入 → 云效」）→ create-repo / create-flow 读取的 YUNXIAO_* 环境变量。
 * 组织 ID：中心版实例取登记的组织 ID；Region 版的接口路径不含组织段，但工具代码要求该值非空，用接口域名的主机名前缀占位。
 */
async function yunxiaoEnv(instance: string): Promise<{ YUNXIAO_ACCESS_TOKEN: string; YUNXIAO_ORGANIZATION_ID: string; YUNXIAO_API_BASE_URL: string; GIT_USER: string }> {
  const cred = await openYunxiaoCredential(instance || undefined);
  if (!cred) {
    throw new AdapterError(instance
      ? `云效实例「${instance}」未配置：请在「系统配置 → 数据源接入 → 云效」填写该实例的域名、用户名与个人访问令牌`
      : '云效凭证未配置：请在「系统配置 → 数据源接入 → 云效」填写域名、用户名与个人访问令牌');
  }
  const orgId = String(cred.orgId || '').trim();
  const hostLabel = (() => {
    try { return new URL(cred.apiBaseUrl).hostname.split('.')[0] || ''; } catch { return ''; }
  })();
  const organizationId = cred.mode === 'central' ? orgId : (orgId || hostLabel || 'region');
  if (!organizationId) {
    throw new AdapterError('中心版云效实例缺少组织 ID：请在「系统配置 → 数据源接入 → 云效」为该实例填写组织 ID');
  }
  return {
    YUNXIAO_ACCESS_TOKEN: cred.pat,
    YUNXIAO_ORGANIZATION_ID: organizationId,
    YUNXIAO_API_BASE_URL: cred.apiBaseUrl,
    GIT_USER: cred.username,
  };
}

/** 平台阿里云凭证（AccessKey，或角色模式换取的 STS 临时凭证）→ ALIBABA_CLOUD_* 环境变量 */
async function platformAliyunEnv(): Promise<Record<string, string>> {
  const c = await resolveAliyunCredContext();
  if (!c) throw new AdapterError('未配置平台阿里云凭证：请在系统配置页「阿里云凭证」填写 AccessKey，或切换为角色模式');
  return {
    ALIBABA_CLOUD_ACCESS_KEY_ID: c.ak,
    ALIBABA_CLOUD_ACCESS_KEY_SECRET: c.sk,
    ...(c.securityToken ? { ALIBABA_CLOUD_SECURITY_TOKEN: c.securityToken } : {}),
  };
}

function onlySet(values: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(values).filter(([, v]) => v !== ''));
}

/**
 * 产线数据源绑定 → 云效凭证实例名（create-repo / create-flow 的动态配置，与 agent-review 按工作空间解析同范式）。
 * 仅云效系 provider 参与：repo = codeup / codeup-<org>，cicd = flow / flow-<org>；
 * 其它平台（gitlab / gitea / jenkins…）或空绑定返回 null，由调用方回落服务级配置。
 */
function boundYunxiaoInstance(provider: string, kind: 'codeup' | 'flow'): string | null {
  const p = provider.trim();
  if (p !== kind && !p.startsWith(kind + '-')) return null;
  const org = yunxiaoOrgOf(p);
  return org === 'default' ? '' : org;
}

const CREATE_REPO_CONFIG = z.object({
  /** 云效凭证实例名（全局令牌 / 解析不到产线绑定时的回落值）；留空使用默认实例。
   *  工作空间专属令牌调用时优先按该空间所属项目的 repo 源绑定（codeup[-org]）动态解析 */
  yunxiaoInstance: YUNXIAO_INSTANCE,
  /** 建库的默认代码组路径 */
  defaultNamespacePath: optionalText(200),
});

function createCreateRepoRuntime(ctx: { config: Record<string, unknown> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  const namespace = String(cfg.defaultNamespacePath || '');
  // 动态解析：令牌绑定的工作空间 → 归属项目 → repo 源绑定的云效实例优先；解析不到回落服务配置。
  // 写操作不做跨组织静默回落：绑定解析出的实例凭证缺失时如实报错（避免把库建到错误组织）。
  const buildEnv = async (bound: McpBoundWorkspace | null) => {
    const binding = await resolveMcpProjectBinding(bound).catch(() => null);
    const instance = boundYunxiaoInstance(binding?.repoProvider ?? '', 'codeup') ?? String(cfg.yunxiaoInstance || '');
    const base = await yunxiaoEnv(instance);
    return { ...base, GIT_PAT: base.YUNXIAO_ACCESS_TOKEN, ...onlySet({ YUNXIAO_DEFAULT_NAMESPACE_PATH: namespace }) };
  };
  return {
    check: async () => {
      const env = await buildEnv(null);
      return {
        yunxiao: '已就绪', organizationId: env.YUNXIAO_ORGANIZATION_ID,
        apiBaseUrl: env.YUNXIAO_API_BASE_URL || 'https://openapi-rdc.aliyuncs.com', gitUser: env.GIT_USER,
        defaultNamespace: namespace || '组织根代码组',
      };
    },
    createServer: call => serverWithEnv(() => buildEnv(call?.workspace ?? null), env => createRepoServer({ env })),
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      try {
        const env = await buildEnv(null);
        items.push({ key: 'yunxiao', ok: true, value: env.YUNXIAO_API_BASE_URL || 'https://openapi-rdc.aliyuncs.com' });
        items.push({ key: 'gitUser', ok: true, value: env.GIT_USER });
        if (namespace) items.push({ key: 'defaultNamespace', ok: true, value: namespace });
      } catch (e) {
        items.push({ key: 'yunxiao', ok: false, value: message(e) });
        errors.push(message(e));
      }
      return { ok: errors.length === 0, errors, warnings: [], items, at: new Date().toISOString() };
    },
  };
}

const ACR_CONFIG = z.object({
  /** ACR 企业版所在地域，如 cn-beijing */
  region: optionalText(32),
  /** ACR 企业版实例 ID */
  instanceId: optionalText(128),
  /** 镜像仓库所在的命名空间 */
  namespace: optionalText(128),
  /** 新建镜像仓库的默认类型；留空为私有 */
  defaultRepoType: z.enum(['PUBLIC', 'PRIVATE']).optional(),
});

function createAcrRuntime(ctx: { config: Record<string, unknown> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  const requireConfig = () => {
    const missing = (['region', 'instanceId', 'namespace'] as const).filter(k => !String(cfg[k] || ''));
    if (missing.length) {
      throw new AdapterError('ACR 配置不完整：请在本服务的配置里填写' + missing.map(k => ({ region: '地域', instanceId: '企业版实例 ID', namespace: '命名空间' }[k])).join('、'));
    }
  };
  const buildEnv = async () => ({
    ...(await platformAliyunEnv()),
    ALIBABA_CLOUD_REGION: String(cfg.region),
    ACR_INSTANCE_ID: String(cfg.instanceId),
    ACR_NAMESPACE: String(cfg.namespace),
    ...onlySet({ ACR_DEFAULT_REPO_TYPE: String(cfg.defaultRepoType || '') }),
  });
  return {
    check: async () => {
      requireConfig();
      await platformAliyunEnv();
      return {
        aliyun: '已就绪', region: String(cfg.region), instanceId: String(cfg.instanceId),
        namespace: String(cfg.namespace), defaultRepoType: String(cfg.defaultRepoType || 'PRIVATE'),
      };
    },
    createServer: () => serverWithEnv(buildEnv, env => createAcrServer({ env })),
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      try {
        requireConfig();
        items.push({ key: 'region', ok: true, value: String(cfg.region) });
        items.push({ key: 'instanceId', ok: true, value: String(cfg.instanceId) });
        items.push({ key: 'namespace', ok: true, value: String(cfg.namespace) });
      } catch (e) {
        items.push({ key: 'config', ok: false, value: message(e) });
        errors.push(message(e));
      }
      try {
        await platformAliyunEnv();
        items.push({ key: 'aliyun', ok: true, value: '已就绪' });
      } catch (e) {
        items.push({ key: 'aliyun', ok: false, value: message(e) });
        errors.push(message(e));
      }
      return { ok: errors.length === 0, errors, warnings: [], items, at: new Date().toISOString() };
    },
  };
}

const CREATE_FLOW_CONFIG = z.object({
  /** 云效凭证实例名（全局令牌 / 解析不到产线绑定时的回落值）；留空使用默认实例。
   *  工作空间专属令牌调用时优先按该空间所属项目的 cicd 源绑定（flow[-org]）动态解析 */
  yunxiaoInstance: YUNXIAO_INSTANCE,
  /** 三个服务连接 ID（云效 Flow「服务连接」的通用 ID）；写入模板变量 yunxiao.*ServiceConnection */
  codeupServiceConnectionId: optionalText(64),
  acrServiceConnectionId: optionalText(64),
  ackServiceConnectionId: optionalText(64),
  /** 平台模板变量默认值（流水线模板里的 build.* / deploy.* 变量） */
  acrInstanceName: optionalText(128),
  acrNamespace: optionalText(128),
  k8sIngressIp: optionalText(64),
  k8sIngressHostSuffix: optionalText(255),
  /** 默认挂载的变量组名（Ingress IP、RDS 口令） */
  variableGroupIngressIpName: optionalText(128),
  variableGroupRdsPgPasswordName: optionalText(128),
  /** 模板流水线 ID；新建流水线以它为模板 */
  templatePipelineId: optionalText(64),
});

function createFlowRuntime(ctx: { config: Record<string, unknown> }): McpHostRuntimeApi {
  const cfg = ctx.config;
  const platformVars = onlySet({
    CODEUP_SERVICE_CONNECTION_ID: String(cfg.codeupServiceConnectionId || ''),
    ACR_SERVICE_CONNECTION_ID: String(cfg.acrServiceConnectionId || ''),
    ACK_SERVICE_CONNECTION_ID: String(cfg.ackServiceConnectionId || ''),
    ACR_INSTANCE_NAME: String(cfg.acrInstanceName || ''),
    ACR_NAMESPACE: String(cfg.acrNamespace || ''),
    K8S_INGRESS_IP: String(cfg.k8sIngressIp || ''),
    K8S_INGRESS_HOST_SUFFIX: String(cfg.k8sIngressHostSuffix || ''),
    FLOW_VARIABLE_GROUP_INGRESS_IP_NAME: String(cfg.variableGroupIngressIpName || ''),
    FLOW_VARIABLE_GROUP_RDS_PG_PASSWORD_NAME: String(cfg.variableGroupRdsPgPasswordName || ''),
    FLOW_TEMPLATE_PIPELINE_ID: String(cfg.templatePipelineId || ''),
  });
  // 动态解析：令牌绑定的工作空间 → 归属项目 → cicd 源绑定的云效实例优先；解析不到回落服务配置。
  // 服务连接 / ACR / Ingress 等平台变量仍取服务级配置（无产线维度存储），调用方可经模板变量显式覆盖。
  const buildEnv = async (bound: McpBoundWorkspace | null): Promise<Record<string, string>> => {
    const binding = await resolveMcpProjectBinding(bound).catch(() => null);
    const instance = boundYunxiaoInstance(binding?.cicdProvider ?? '', 'flow') ?? String(cfg.yunxiaoInstance || '');
    return {
      ...(await yunxiaoEnv(instance)),
      // 部分流水线诊断接口需要阿里云 AccessKey（原实现为「有则用、无则跳过」），这里提供平台凭证作为回退
      ...(await platformAliyunEnv().catch(() => ({}))),
      ...platformVars,
      // 《mcp-host-in-dashboard》D9：宿主不绑定集群删除权限，临时资源清理工具如实返回不可用
      HD_K8S_TEMP_CLEANER_DISABLED: '1',
    };
  };
  return {
    check: async () => {
      const env = await buildEnv(null);
      return {
        yunxiao: '已就绪', organizationId: env.YUNXIAO_ORGANIZATION_ID,
        aliyun: env.ALIBABA_CLOUD_ACCESS_KEY_ID ? '已就绪' : '未配置（需要阿里云 AccessKey 的流水线诊断接口不可用）',
        serviceConnections: [env.CODEUP_SERVICE_CONNECTION_ID, env.ACR_SERVICE_CONNECTION_ID, env.ACK_SERVICE_CONNECTION_ID].filter(Boolean).length + '/3',
        templatePipelineId: env.FLOW_TEMPLATE_PIPELINE_ID || '未配置',
        kubernetes: process.env.KUBERNETES_SERVICE_HOST ? '集群内：可读取 Pod 日志与工作负载状态' : '非集群环境：K8s 工具不可用',
      };
    },
    // REQ-2026-1768：start_project_deployment 经宿主回调进程内直调 startDeployment（受信绑定 = 令牌所属工作空间）；
    // 其余工具仍走云效 env。全局令牌（workspace=null）调用发布工具时由服务层拒绝（binding_denied）。
    createServer: call => {
      const bound = call?.workspace ?? null;
      return serverWithEnv(() => buildEnv(bound), env => createFlowServer({
        env,
        host: {
          startProjectDeployment: (args: { task: string; env: string; sha: string }) =>
            startDeployment({
              caller: { kind: 'mcp-workspace', workspace: bound },
              task: args.task,
              env: args.env as 'integration' | 'verification',
              sha: args.sha,
            }),
        },
      }));
    },
    probe: async () => {
      const items: Array<{ key: string; ok: boolean; value: string }> = [];
      const errors: string[] = [];
      const warnings: string[] = [];
      try {
        const env = await buildEnv(null);
        items.push({ key: 'yunxiao', ok: true, value: env.YUNXIAO_API_BASE_URL || 'https://openapi-rdc.aliyuncs.com' });
        if (!env.ALIBABA_CLOUD_ACCESS_KEY_ID) warnings.push('未配置平台阿里云凭证：需要 AccessKey 的流水线诊断接口不可用');
        const connections = [env.CODEUP_SERVICE_CONNECTION_ID, env.ACR_SERVICE_CONNECTION_ID, env.ACK_SERVICE_CONNECTION_ID].filter(Boolean).length;
        items.push({ key: 'serviceConnections', ok: connections === 3, value: connections + '/3 已配置' });
        if (connections < 3) warnings.push('服务连接未配置完整：流水线模板里的 yunxiao.*ServiceConnection 变量将没有默认值，需要调用方显式传入');
        items.push({ key: 'templatePipelineId', ok: !!env.FLOW_TEMPLATE_PIPELINE_ID, value: env.FLOW_TEMPLATE_PIPELINE_ID || '未配置' });
      } catch (e) {
        items.push({ key: 'yunxiao', ok: false, value: message(e) });
        errors.push(message(e));
      }
      const inCluster = !!process.env.KUBERNETES_SERVICE_HOST;
      items.push({ key: 'kubernetes', ok: inCluster, value: inCluster ? '集群内' : '非集群环境' });
      if (!inCluster) warnings.push('非集群环境：K8s 工具不可用');
      return { ok: errors.length === 0, errors, warnings, items, at: new Date().toISOString() };
    },
  };
}

const MCP_HOST_DEFINITIONS: readonly McpHostDefinition[] = [
  {
    name: 'agent-review',
    kind: 'builtin',
    serviceTarget: 'dashboard',
    title: 'Agent 复盘只读证据：SLS 日志与轨迹、Matrix 会话历史、AgentCore 元数据、dashboard 数据库',
    configSchema: AGENT_REVIEW_CONFIG,
    secretKeys: ['matrixAccessToken', 'matrixPassword'],
    createRuntime: createAgentReviewRuntime,
  },
  {
    name: 'heideng-inspect',
    kind: 'builtin',
    serviceTarget: 'dashboard',
    title: 'dashboard 只读巡检：只读 SQL 查询、Pod 日志与工作负载状态、项目全貌、项目代码检索',
    configSchema: INSPECT_CONFIG,
    secretKeys: [],
    createRuntime: createInspectRuntime,
  },
  {
    name: 'heideng-team-admin',
    kind: 'builtin',
    serviceTarget: 'dashboard',
    title: 'Agent 团队自助管理：列出项目已导入的团队、重新导入团队以刷新 Matrix 令牌',
    configSchema: TEAM_ADMIN_CONFIG,
    secretKeys: ['workspaceAdminPassword'],
    createRuntime: createTeamAdminRuntime,
  },
  {
    name: 'gitea',
    kind: 'builtin',
    serviceTarget: 'code-hosting',
    title: '代码托管操作（Gitea / Forgejo）：建库、建分支、创建与合并 MR、保护主分支',
    configSchema: GITEA_CONFIG,
    secretKeys: [],
    createRuntime: createGiteaRuntime,
  },
  {
    name: 'create-repo',
    kind: 'builtin',
    serviceTarget: 'yunxiao',
    title: '云效代码库操作：建库、分支、合并请求与代码组查询',
    configSchema: CREATE_REPO_CONFIG,
    secretKeys: [],
    createRuntime: createCreateRepoRuntime,
  },
  {
    name: 'acr-repository',
    kind: 'builtin',
    serviceTarget: 'other',
    title: '容器镜像仓库操作：在 ACR 企业版里创建镜像仓库、调整可见性、查询仓库与标签',
    configSchema: ACR_CONFIG,
    secretKeys: [],
    createRuntime: createAcrRuntime,
  },
  {
    name: 'create-flow',
    kind: 'builtin',
    serviceTarget: 'yunxiao',
    title: '云效流水线操作：按模板创建、更新、运行与诊断 Flow 流水线',
    configSchema: CREATE_FLOW_CONFIG,
    secretKeys: [],
    createRuntime: createFlowRuntime,
  },
];

export function listMcpHostDefinitions(): readonly McpHostDefinition[] {
  return MCP_HOST_DEFINITIONS;
}

/* ---------------- 持久化：管理员的选择与各服务配置 ---------------- */

const SETTINGS_KEY = 'mcp_host_settings';

interface StoredSecret { cipher: CipherEnvelope; hint: string }
interface StoredHost {
  enabled: boolean;
  config: Record<string, unknown>;
  secrets: Record<string, StoredSecret>;
  updatedBy: number | null;
  updatedAt: string | null;
}
interface StoredSettings {
  hosts: Record<string, StoredHost>;
  /** dashboard 的对外访问地址（注册 MCP 到 AgentCore 时拼接注册地址用；https://host 或 https://host/前缀，无尾斜杠） */
  publicBaseUrl: string;
}

const storedHostSchema = z.object({
  enabled: z.boolean().default(false),
  config: z.record(z.unknown()).default({}),
  secrets: z.record(z.unknown()).default({}),
  updatedBy: z.number().nullable().default(null),
  updatedAt: z.string().nullable().default(null),
});
const storedSettingsSchema = z.object({ hosts: z.record(z.unknown()).default({}), publicBaseUrl: z.string().trim().max(512).default('') });

/** 单副本部署（Recreate），配置只在管理接口里修改：进程内缓存，保存时同步刷新 */
let settingsCache: StoredSettings | null = null;

function normalizeSettings(raw: unknown): StoredSettings {
  const parsed = storedSettingsSchema.parse(raw && typeof raw === 'object' ? raw : {});
  const hosts: Record<string, StoredHost> = {};
  for (const [name, value] of Object.entries(parsed.hosts)) {
    const host = storedHostSchema.parse(value && typeof value === 'object' ? value : {});
    hosts[name] = { ...host, secrets: host.secrets as Record<string, StoredSecret> };
  }
  return { hosts, publicBaseUrl: parsed.publicBaseUrl };
}

async function loadSettings(): Promise<StoredSettings> {
  if (settingsCache) return settingsCache;
  const row = await queryOne<{ value: unknown }>('SELECT value FROM app_setting WHERE "key" = $1', [SETTINGS_KEY]);
  settingsCache = normalizeSettings(row?.value);
  return settingsCache;
}

async function persistSettings(): Promise<void> {
  const value = JSON.stringify(settingsCache ?? { hosts: {}, publicBaseUrl: '' });
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) '
    + 'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [SETTINGS_KEY, value],
  );
}

function storedHost(name: string): StoredHost {
  const s = settingsCache as StoredSettings;
  if (!s.hosts[name]) {
    s.hosts[name] = { enabled: false, config: {}, secrets: {}, updatedBy: null, updatedAt: null };
  }
  return s.hosts[name];
}

async function setEnabled(name: string, enabled: boolean, userId: number | null): Promise<void> {
  const s = await loadSettings();
  const host = storedHost(name);
  host.enabled = enabled;
  if (!host.updatedAt) {
    host.updatedAt = new Date().toISOString();
    host.updatedBy = userId;
  }
  await persistSettings();
}

/* ---------------- 运行态 ---------------- */

interface HostRuntimeState {
  state: McpHostState;
  startedAt: string | null;
  error: string | null;
  inflight: number;
  ready: Record<string, unknown> | null;
  probe: { at: string; report: unknown } | null;
  /** 进行中的启停任务：同一服务的状态变更串行执行 */
  transition: Promise<unknown> | null;
}

const runtime = new Map<string, HostRuntimeState>();
/** 按当前配置构造的运行时接口；配置保存后失效 */
const runtimeApis = new Map<string, McpHostRuntimeApi>();
const restoreTimers = new Map<string, NodeJS.Timeout>();
const restoreAttempts = new Map<string, number>();

const STOP_WAIT_MS = 30_000;
const STOP_POLL_MS = 200;
const RESTORE_INITIAL_DELAY_MS = 5_000;
const RESTORE_MAX_DELAY_MS = 5 * 60_000;

function runtimeOf(name: string): HostRuntimeState {
  let rt = runtime.get(name);
  if (!rt) {
    rt = { state: 'stopped', startedAt: null, error: null, inflight: 0, ready: null, probe: null, transition: null };
    runtime.set(name, rt);
  }
  return rt;
}

function requireDefinition(name: string): McpHostDefinition {
  const def = MCP_HOST_DEFINITIONS.find(d => d.name === name);
  if (!def) throw new AdapterError(`未知的 MCP 服务：${name}`);
  return def;
}

/** 解析某服务当前的密钥明文（仅内存）；信封无法解密时视为未配置，由就绪检查给出提示 */
function openSecrets(stored: StoredHost): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(stored.secrets)) {
    const envelope = stored.secrets[key]?.cipher as CipherEnvelope | undefined;
    if (!envelope) continue;
    try {
      out[key] = openSecret(envelope);
    } catch {
      // SECRET_MASTER_KEY 变更等情况：保留信封，不影响其他服务
    }
  }
  return out;
}

function runtimeApi(name: string): McpHostRuntimeApi {
  const def = requireDefinition(name);
  const cached = runtimeApis.get(name);
  if (cached) return cached;
  const stored = storedHost(name);
  const configParsed = def.configSchema.parse(stored.config) as Record<string, unknown>;
  const api = def.createRuntime({ config: configParsed, secrets: openSecrets(stored) });
  runtimeApis.set(name, api);
  return api;
}

function invalidateRuntime(name: string): void {
  runtimeApis.delete(name);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** 同一服务的启停串行执行，避免状态互相覆盖 */
function serializeTransition<T>(name: string, task: () => Promise<T>): Promise<T> {
  const rt = runtimeOf(name);
  const run = (rt.transition ?? Promise.resolve()).then(task, task);
  const swallowed = run.catch(() => undefined);
  rt.transition = swallowed;
  void swallowed.finally(() => { if (rt.transition === swallowed) rt.transition = null; });
  return run;
}

async function logLifecycle(
  name: string,
  action: 'started' | 'start_failed' | 'stopped' | 'token_rotated' | 'workspace_registered' | 'workspace_token_revoked',
  detail: { error?: string | null; workspaceId?: string; mcpServerId?: string | null } = {},
): Promise<void> {
  const titles: Record<typeof action, string> = {
    started: `MCP 服务 ${name} 已启动`,
    stopped: `MCP 服务 ${name} 已停止`,
    start_failed: `MCP 服务 ${name} 启动失败`,
    token_rotated: `MCP 服务 ${name} 安装令牌已轮换`,
    workspace_registered: `MCP 服务 ${name} 已注册到工作空间 ${detail.workspaceId ?? ''}`,
    workspace_token_revoked: `MCP 服务 ${name} 在工作空间 ${detail.workspaceId ?? ''} 的令牌已注销`,
  };
  // 审计事件写入失败不影响状态流转；payload 不含令牌与密钥
  await recordEvent({
    source: 'mcp-host',
    eventType: 'lifecycle',
    refKey: name,
    title: titles[action],
    status: action === 'start_failed' ? 'error' : 'success',
    buildNo: null,
    durationMs: null,
    payload: { name, action, ...detail },
    occurredAt: new Date(),
  }).catch(() => undefined);
}

/* ---------------- 安装令牌 ---------------- */

const TOKEN_CACHE_TTL_MS = 30_000;
const tokenCache = new Map<string, { value: string; at: number }>();

/** 取该服务的安装令牌明文（仅内存）；短缓存避免每个协议请求都查库，管理接口手工覆盖后至多 30s 生效 */
async function hostToken(name: string): Promise<string> {
  const hit = tokenCache.get(name);
  if (hit && Date.now() - hit.at < TOKEN_CACHE_TTL_MS) return hit.value;
  const value = await getMcpTokenValue(name); // 未登记 → AdapterError
  tokenCache.set(name, { value, at: Date.now() });
  return value;
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

/** 首次启动时若无令牌则自动生成（64 位十六进制），已存在则沿用 */
async function ensureToken(name: string): Promise<void> {
  if (await hasMcpToken(name)) return;
  await putMcpToken(name, randomBytes(32).toString('hex'), null);
}

/** 协议端点的鉴权失败 / 未启动 / 未知服务：由路由层转成对应 HTTP 状态 */
export class McpEndpointError extends Error {
  constructor(public readonly status: number, detail: string) {
    super(detail);
  }
}

/* ---------------- 对外 DTO ---------------- */

export interface McpHostDto {
  name: string;
  kind: 'builtin' | 'governed';
  title: string;
  state: McpHostState;
  /** 管理员的启停选择（持久化） */
  enabled: boolean;
  startedAt: string | null;
  error: string | null;
  /** 注册地址的路径部分（含部署前缀）；完整地址 = 站点源 + path */
  path: string;
  hasToken: boolean;
  tokenHint: string;
  /** 最近一次启动时的引用项就绪摘要 */
  ready: Record<string, unknown> | null;
  probe: { at: string; report: unknown } | null;
  /** 服务对象归类（归一化值）；TS 可选以兼容旧消费方，实际下发总是携带（REQ-2026-1781） */
  serviceTarget?: McpServiceTarget;
}

async function toDto(name: string, token: { hint: string } | null | undefined): Promise<McpHostDto> {
  const def = requireDefinition(name);
  const rt = runtimeOf(name);
  await loadSettings();
  const s = settingsCache as StoredSettings;
  // 管理操作的响应里带上令牌掩码（只读 token_hint 列，不取密文）
  const hint = token ? token.hint : (await queryOne<{ token_hint: string }>('SELECT token_hint FROM platform_mcp_token WHERE name = $1', [name]))?.token_hint;
  return {
    name,
    kind: def.kind,
    serviceTarget: normalizeServiceTarget(def.serviceTarget),
    title: def.title,
    state: rt.state,
    enabled: s.hosts[name]?.enabled === true,
    startedAt: rt.startedAt,
    error: rt.error,
    path: `${config.basePath}/${name}/mcp`,
    hasToken: !!hint,
    tokenHint: hint ?? '',
    ready: rt.ready,
    probe: rt.probe,
  };
}

/* ---------------- 生命周期 ---------------- */

async function startInner(name: string, opts: { restore: boolean; userId: number | null }): Promise<McpHostDto> {
  await loadSettings();
  const rt = runtimeOf(name);
  if (rt.state === 'running' || rt.state === 'starting') {
    if (!opts.restore && !(settingsCache as StoredSettings).hosts[name]?.enabled) await setEnabled(name, true, opts.userId);
    return toDto(name, null);
  }
  cancelRestoreRetry(name);
  rt.state = 'starting';
  rt.error = null;
  if (!opts.restore) await setEnabled(name, true, opts.userId);
  try {
    const api = runtimeApi(name);
    rt.ready = await api.check();
    await ensureToken(name);
    const report = await api.probe().catch((e: unknown) => ({
      ok: false, errors: [message(e)], warnings: [], items: [], at: new Date().toISOString(),
    }));
    rt.probe = { at: new Date().toISOString(), report };
    rt.state = 'running';
    rt.startedAt = new Date().toISOString();
    restoreAttempts.delete(name);
    await logLifecycle(name, 'started');
  } catch (e) {
    rt.state = 'error';
    rt.error = message(e);
    await logLifecycle(name, 'start_failed', { error: rt.error });
    if (opts.restore) scheduleRestoreRetry(name);
    else throw new AdapterError(rt.error);
  }
  return toDto(name, null);
}

/** 启动（管理员操作）：幂等；就绪解析失败时状态置 error 并抛出可读错误 */
export function startMcpHost(name: string, userId: number | null = null): Promise<McpHostDto> {
  requireDefinition(name);
  assertNotDraining();
  return serializeTransition(name, () => startInner(name, { restore: false, userId }));
}

/** 停止：拒绝新请求，等待在途请求（上限 30s）后置 stopped；幂等 */
export function stopMcpHost(name: string, userId: number | null = null): Promise<McpHostDto> {
  requireDefinition(name);
  assertNotDraining();
  return serializeTransition(name, async () => {
    const rt = runtimeOf(name);
    cancelRestoreRetry(name);
    if (rt.state !== 'stopped' && rt.state !== 'stopping') {
      rt.state = 'stopping';
      const deadline = Date.now() + STOP_WAIT_MS;
      while (rt.inflight > 0 && Date.now() < deadline) await sleep(STOP_POLL_MS);
      rt.state = 'stopped';
      rt.startedAt = null;
      rt.error = null;
      rt.ready = null;
      rt.probe = null;
      await logLifecycle(name, 'stopped');
    }
    await setEnabled(name, false, userId);
    return toDto(name, null);
  });
}

export function restartMcpHost(name: string, userId: number | null = null): Promise<McpHostDto> {
  return stopMcpHost(name, userId).then(() => startMcpHost(name, userId));
}

function cancelRestoreRetry(name: string): void {
  const timer = restoreTimers.get(name);
  if (timer) clearTimeout(timer);
  restoreTimers.delete(name);
}

/** 恢复失败后的自动重试：首次 5s，逐次翻倍，上限 5 分钟，不设次数上限；手动停止即取消 */
function scheduleRestoreRetry(name: string): void {
  cancelRestoreRetry(name);
  const attempts = (restoreAttempts.get(name) ?? 0) + 1;
  restoreAttempts.set(name, attempts);
  const delay = Math.min(RESTORE_INITIAL_DELAY_MS * 2 ** (attempts - 1), RESTORE_MAX_DELAY_MS);
  const timer = setTimeout(() => {
    restoreTimers.delete(name);
    if (isDraining() || (settingsCache as StoredSettings | null)?.hosts[name]?.enabled !== true) return;
    void serializeTransition(name, () => startInner(name, { restore: true, userId: null })).catch(() => undefined);
  }, delay);
  timer.unref?.();
  restoreTimers.set(name, timer);
}

/** BFF 启动后恢复管理员上次显式启用的服务（异步，失败只记事件与重试，不阻塞启动） */
export async function restoreMcpHostsOnBoot(): Promise<void> {
  if (process.env.MCP_HOST_RESTORE === 'off') return;
  const s = await loadSettings();
  for (const [name, stored] of Object.entries(s.hosts)) {
    if (!stored.enabled || !MCP_HOST_DEFINITIONS.some(d => d.name === name)) continue;
    void serializeTransition(name, () => startInner(name, { restore: true, userId: null })).catch(() => undefined);
  }
}

/** 进程停机时取消全部恢复重试 */
export function cancelMcpHostRestoreRetries(): void {
  for (const timer of restoreTimers.values()) clearTimeout(timer);
  restoreTimers.clear();
  restoreAttempts.clear();
}

/* ---------------- 管理接口的数据操作 ---------------- */

export async function listMcpHosts(): Promise<McpHostDto[]> {
  await loadSettings();
  const tokens = new Map((await listMcpTokens().catch((): Array<{ name: string; hint: string }> => [])).map(t => [t.name, t]));
  const out: McpHostDto[] = [];
  for (const def of MCP_HOST_DEFINITIONS) out.push(await toDto(def.name, tokens.get(def.name)));
  return out;
}

export interface McpHostConfigDto {
  name: string;
  config: Record<string, unknown>;
  /** 密钥只出掩码与是否已配置 */
  secrets: Array<{ key: string; hint: string; configured: boolean }>;
  ready: Record<string, unknown> | null;
}

export async function getMcpHostConfig(name: string): Promise<McpHostConfigDto> {
  const def = requireDefinition(name);
  await loadSettings();
  const stored = storedHost(name);
  return {
    name,
    config: def.configSchema.parse(stored.config) as Record<string, unknown>,
    secrets: def.secretKeys.map(key => ({
      key,
      hint: stored.secrets[key]?.hint ?? '',
      configured: !!stored.secrets[key],
    })),
    ready: runtimeOf(name).ready,
  };
}

/**
 * 保存配置：非密钥项与已存配置合并后按 schema 规范化（未声明的键丢弃）；密钥留空或省略表示保留，传 null 表示清除。
 * 保存后的配置从下一次请求起生效。
 */
export async function saveMcpHostConfig(
  name: string,
  input: { config?: Record<string, unknown>; secrets?: Record<string, string | null> },
  userId: number | null,
): Promise<{ needsRestart: false }> {
  const def = requireDefinition(name);
  await loadSettings();
  const stored = storedHost(name);
  const merged: Record<string, unknown> = { ...stored.config };
  for (const [key, value] of Object.entries(input.config ?? {})) {
    if (value !== undefined) merged[key] = value;
  }
  const parsedConfig = def.configSchema.parse(merged) as Record<string, unknown>;
  const secrets: Record<string, StoredSecret> = { ...stored.secrets };
  for (const key of def.secretKeys) {
    const value = input.secrets?.[key];
    if (value === undefined || value === '') continue;
    if (value === null) {
      delete secrets[key];
      continue;
    }
    secrets[key] = { cipher: sealSecret(value), hint: maskHint(value) };
  }
  settingsCache = {
    hosts: { ...(settingsCache as StoredSettings).hosts, [name]: { ...stored, config: parsedConfig, secrets, updatedBy: userId, updatedAt: new Date().toISOString() } },
    publicBaseUrl: (settingsCache as StoredSettings).publicBaseUrl,
  };
  await persistSettings();
  invalidateRuntime(name);
  return { needsRestart: false };
}

/** 轮换安装令牌：返回一次性明文，之后只出掩码；AgentCore 侧的认证配置需同步更新 */
export async function rotateMcpHostToken(name: string, userId: number | null): Promise<{ name: string; token: string; hint: string }> {
  requireDefinition(name);
  assertNotDraining();
  const token = randomBytes(32).toString('hex');
  await putMcpToken(name, token, userId);
  tokenCache.delete(name);
  await logLifecycle(name, 'token_rotated');
  return { name, token, hint: maskHint(token) };
}

/** 重跑就绪检查，返回报告（不改变运行态） */
export async function probeMcpHost(name: string): Promise<{ at: string; report: unknown }> {
  const rt = runtimeOf(name);
  await loadSettings();
  const report = await runtimeApi(name).probe().catch((e: unknown) => ({
    ok: false, errors: [message(e)], warnings: [], items: [], at: new Date().toISOString(),
  }));
  rt.probe = { at: new Date().toISOString(), report };
  return rt.probe;
}

/** 运行中实例的工具清单（工具发现自检） */
export async function listMcpHostTools(name: string): Promise<string[]> {
  await loadSettings();
  const server = runtimeApi(name).createServer();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'heideng-mcp-host', version: '1.0.0' });
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  try {
    return (await client.listTools()).tools.map(t => t.name);
  } finally {
    await client.close().catch(() => undefined);
  }
}

/* ---------------- 按工作空间的令牌与注册 ---------------- */

export interface McpHostWorkspaceDto {
  instance: string;
  workspaceId: string;
  region: string;
  /** 该工作空间已导入的团队数 */
  teams: number;
  /** 是否至少有一个团队保存了 Matrix 访问令牌 */
  hasTeamToken: boolean;
  /** 工作空间令牌（只出掩码）；尚未签发为 null */
  token: { hint: string; registeredMcpId: string | null; updatedAt: string } | null;
  /** 注册到 AgentCore 的 MCP 地址（未填写对外访问地址时只有路径部分） */
  address: string;
}

function registrationAddress(name: string, publicBaseUrl: string): string {
  return `${publicBaseUrl}${config.basePath}/${name}/mcp`;
}

/** 已导入的工作空间及各自的令牌与注册状态（供系统配置页展示） */
export async function listMcpHostWorkspaces(name: string): Promise<{ workspaces: McpHostWorkspaceDto[]; publicBaseUrl: string }> {
  requireDefinition(name);
  await loadSettings();
  const [workspaces, tokens] = await Promise.all([listMcpWorkspaces(), listWorkspaceTokens(name)]);
  const byKey = new Map(tokens.map(t => [`${t.instance}|${t.workspaceId}`, t] as const));
  const publicBaseUrl = (settingsCache as StoredSettings).publicBaseUrl;
  return {
    publicBaseUrl,
    workspaces: workspaces.map(w => ({
      ...w,
      token: byKey.get(`${w.instance}|${w.workspaceId}`) ?? null,
      address: registrationAddress(name, publicBaseUrl),
    })),
  };
}

/** dashboard 对外访问地址：http 或 https，不带查询串与片段，无尾斜杠 */
function normalizePublicBaseUrl(raw: string): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AdapterError('对外访问地址格式不正确，应形如 https://example.com');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new AdapterError('对外访问地址只支持 http 或 https');
  if (url.search || url.hash) throw new AdapterError('对外访问地址不能带查询参数或锚点');
  return value.replace(/\/+$/, '');
}

const MCP_REGISTER_WAIT_MS = 60_000;

/** 等待 AgentCore 中的 MCP 就绪：READY 返回；FAILED 报错；超时返回当前状态（条目已创建，不算失败） */
async function waitWorkspaceMcpReady(
  region: string, workspaceId: string, mcpServerId: string, creds: { ak: string; sk: string; securityToken?: string }, address: string,
): Promise<AgentcoreMcp> {
  const deadline = Date.now() + MCP_REGISTER_WAIT_MS;
  for (;;) {
    const { mcp } = await getMcp(region, workspaceId, mcpServerId, creds.ak, creds.sk, creds.securityToken);
    if (mcp.status === 'READY') return mcp;
    if (mcp.status === 'FAILED') {
      throw new AdapterError(`AgentCore 中的 MCP「${mcp.name}」创建或更新失败：${mcp.statusReason || '未知原因'}（请确认 AgentCore 能访问 ${address}）`);
    }
    if (Date.now() > deadline) return mcp;
    await sleep(3000);
  }
}

/**
 * 为某个已导入的工作空间签发专属令牌，并把 MCP 注册到该工作空间的 AgentCore：
 *   - 令牌：首次签发并返回一次明文；已签发则沿用（rotate 为真时轮换），注册时写入 AgentCore 的 MCP 认证配置；
 *   - AgentCore：工作空间里已有同名 MCP 时复用并校正认证配置，否则新建；不自动挂载到任何 Agent。
 * 需要先导入该工作空间的团队：地域与 AgentCore 实例凭证都来自团队导入时登记的数据。
 */
export async function registerMcpHostWorkspace(
  name: string,
  input: { instance: string; workspaceId: string; publicBaseUrl?: string; rotate?: boolean },
  userId: number | null,
): Promise<{
  workspace: McpWorkspaceTokenScope;
  address: string;
  mcp: { mcpServerId: string; name: string; status: string; reused: boolean; authRefreshed: boolean };
  /** 新签发或轮换时返回明文与掩码，仅此一次 */
  token?: string;
  hint?: string;
}> {
  const def = requireDefinition(name);
  assertNotDraining();
  await loadSettings();
  const workspace = (await listMcpWorkspaces()).find(w => w.instance === input.instance && w.workspaceId === input.workspaceId);
  if (!workspace) {
    throw new AdapterError(`工作空间「${input.workspaceId}」还没有导入团队：请先在「Agent 团队」里导入该工作空间的团队，再注册 MCP`);
  }
  const baseUrl = normalizePublicBaseUrl(input.publicBaseUrl ?? '') || (settingsCache as StoredSettings).publicBaseUrl;
  if (!baseUrl) throw new AdapterError('请填写 dashboard 的对外访问地址（AgentCore 能访问到的 http 或 https 地址）');
  if (baseUrl !== (settingsCache as StoredSettings).publicBaseUrl) {
    settingsCache = { ...(settingsCache as StoredSettings), publicBaseUrl: baseUrl };
    await persistSettings();
  }
  const scope: McpWorkspaceTokenScope = { instance: workspace.instance, workspaceId: workspace.workspaceId, region: workspace.region };
  const address = registrationAddress(name, baseUrl);

  let token: string | null = input.rotate ? null : await getWorkspaceTokenValue(name, scope);
  let issued = false;
  if (!token) {
    token = (await issueWorkspaceToken(name, scope, userId)).token;
    issued = true;
  }
  const authValue = 'Bearer ' + token;
  const creds = await mcpWorkspaceCredentials(scope.instance);
  const mcps = await listMcps(scope.region, scope.workspaceId, creds.ak, creds.sk, creds.securityToken);
  const existing = mcps.find(m => m.name === name) ?? mcps.find(m => m.addresses.includes(address));
  let mcp: AgentcoreMcp;
  let reused = false;
  let authRefreshed = false;
  if (existing) {
    if (existing.status === 'FAILED') {
      throw new AdapterError(`AgentCore 中已有的 MCP「${existing.name}」处于失败状态：${existing.statusReason || '未知原因'}，请到 AgentCore 控制台删除后重试`);
    }
    const current = await getMcp(scope.region, scope.workspaceId, existing.mcpServerId, creds.ak, creds.sk, creds.securityToken).catch(() => null);
    if (!current || current.authValue !== authValue) {
      await updateMcpAuth(scope.region, scope.workspaceId, existing.mcpServerId, 'Authorization', authValue, creds.ak, creds.sk, creds.securityToken);
      authRefreshed = true;
    }
    mcp = existing;
    reused = true;
  } else {
    // 创建前探测源站（含鉴权与协议协商），把推荐的传输/后端协议显式传给 CreateMcp；
    // 不传时云端默认按 SSE 处理，StreamableHTTP 源站会出现 GetMcp READY 但 ListMcpTools 502。
    // 探测能力未开通/网络异常时降级跳过（沿用既有范式）；探测明确失败则给出可读错误。
    let protocol = '';
    let backendMcpProtocol = '';
    let originProtocolVersion = '';
    try {
      const probe = await probeMcpOrigin(scope.region, scope.workspaceId, {
        address, authHeaderName: 'Authorization', authHeaderValue: authValue,
      }, creds.ak, creds.sk, creds.securityToken);
      if (probe.status === 'FAILED') {
        throw new AdapterError(`MCP「${name}」源站探测失败：${probe.error || '未知原因'}（地址 ${address}；请确认 AgentCore 能访问该地址且令牌正确）`);
      }
      protocol = probe.protocol;
      backendMcpProtocol = probe.backendMcpProtocol;
      originProtocolVersion = probe.originProtocolVersion;
    } catch (e) {
      if (e instanceof AdapterError && /源站探测失败/.test(e.message)) throw e;
      // ProbeNotEnabled / ProbeNetworkUnavailable / 超时等：探测不可用不阻塞创建
    }
    mcp = await createMcp(scope.region, scope.workspaceId, {
      name, address,
      ...(protocol ? { protocol } : {}),
      ...(backendMcpProtocol ? { backendMcpProtocol } : {}),
      ...(originProtocolVersion ? { originProtocolVersion } : {}),
      authHeaderName: 'Authorization', authHeaderValue: authValue,
      description: `${def.title} · 由黑灯产线 dashboard 提供`,
    }, creds.ak, creds.sk, creds.securityToken);
  }
  const ready = await waitWorkspaceMcpReady(scope.region, scope.workspaceId, mcp.mcpServerId, creds, address);
  await markWorkspaceTokenRegistered(name, scope, ready.mcpServerId);
  await logLifecycle(name, 'workspace_registered', { workspaceId: scope.workspaceId, mcpServerId: ready.mcpServerId });
  return {
    workspace: scope,
    address,
    mcp: { mcpServerId: ready.mcpServerId, name: ready.name, status: ready.status, reused, authRefreshed },
    ...(issued ? { token, hint: maskHint(token) } : {}),
  };
}

/** 注销某个工作空间的令牌：之后该令牌的调用被拒绝。AgentCore 中已注册的 MCP 条目不会自动删除 */
export async function revokeMcpHostWorkspaceToken(name: string, scope: McpWorkspaceTokenScope, _userId: number | null): Promise<{ revoked: boolean }> {
  requireDefinition(name);
  assertNotDraining();
  const revoked = await revokeWorkspaceToken(name, scope);
  if (revoked) await logLifecycle(name, 'workspace_token_revoked', { workspaceId: scope.workspaceId });
  return { revoked };
}

/* ---------------- 协议端点 ---------------- */

export interface McpAuthorizedRequest {
  api: McpHostRuntimeApi;
  /** 调用所凭令牌绑定的工作空间（按工作空间签发的令牌）；使用全局令牌时为 null */
  workspace: McpBoundWorkspace | null;
}

/**
 * 协议请求的准入校验：服务存在、处于运行态且未在停机排水、安装令牌正确。
 * 先按工作空间令牌匹配（命中即知调用所属的工作空间），其次校验全局令牌。
 */
export async function authorizeMcpRequest(name: string, authorization: string | undefined): Promise<McpAuthorizedRequest> {
  const def = MCP_HOST_DEFINITIONS.find(d => d.name === name);
  if (!def) throw new McpEndpointError(404, '未知的 MCP 服务');
  const rt = runtimeOf(name);
  if (rt.state !== 'running' || isDraining()) throw new McpEndpointError(503, `MCP 服务「${name}」未启动，请在系统配置页启用`);
  const matched = /^Bearer\s+(.+)$/.exec(authorization || '');
  if (!matched) throw new McpEndpointError(401, 'MCP 认证失败');
  const bearer = matched[1].trim();
  const scoped = await findWorkspaceTokenScope(name, bearer);
  if (scoped) return { api: runtimeApi(name), workspace: scoped };
  let token: string;
  try {
    token = await hostToken(name);
  } catch {
    throw new McpEndpointError(503, `MCP 服务「${name}」的安装令牌尚未生成，请在系统配置页重新启动该服务`);
  }
  if (!safeEqual(bearer, token)) throw new McpEndpointError(401, 'MCP 认证失败');
  return { api: runtimeApi(name), workspace: null };
}

/**
 * 把一次已通过准入校验的协议请求交给服务实例（无状态：每个请求新建实例与 transport，响应关闭后释放），
 * 并把令牌绑定的工作空间随请求传入。在途请求计入该服务的 inflight 与 runtime-state 的排水登记：
 * 停止单个服务、进程优雅停机都会等待它。
 */
export async function dispatchMcpRequest(
  name: string, authorized: McpAuthorizedRequest, req: IncomingMessage, res: ServerResponse, body: unknown,
): Promise<void> {
  const rt = runtimeOf(name);
  rt.inflight++;
  const server = authorized.api.createServer({ workspace: authorized.workspace });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close().catch(() => undefined); });
  await trackInflight((async () => {
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (e) {
      // 实例或 transport 的意外异常：给出可读的 500，不冒泡为未捕获异常
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, detail: 'MCP 请求处理失败：' + message(e) }));
      } else {
        res.end();
      }
    } finally {
      rt.inflight--;
    }
  })());
}
