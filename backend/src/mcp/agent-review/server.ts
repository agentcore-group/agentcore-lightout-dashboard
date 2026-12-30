import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError,
  type CallToolResult, type ListToolsResult, type ToolAnnotations,
} from '@modelcontextprotocol/sdk/types.js';
import { agentcoreGetRaw } from '../../adapters/agentcore';
import { agentTeamsGetRaw } from '../../adapters/agentteams-task';
import { matrixGetRaw } from '../../adapters/matrix-room';
import { slsGetLogsV2, slsListProjectsRaw } from '../../adapters/sls';
import type { AliyunCredContext } from '../../services/aliyun-cred-context';
import { compactResponse, firstDescriptionSentence, parseTime, pyQuote, stripId } from './sanitize';
import { localLogEntries } from './local-logs';
import type { AgentReviewHost, AgentReviewRequestContext, AgentReviewWorkspace } from './host';

/**
 * agent-review MCP 的工具集（《mcp-host-in-dashboard》D5：Python 版 mcp/agent-review-mcp/server.py 的 TS 重写）。
 *
 * 契约对齐 Python 版，基准数据为 backend/test/fixtures/agent-review-python-golden.json
 * （由 mcp/agent-review-mcp/dump_tools_golden.py 经 Python 版的真实 MCP 会话层导出），单测逐项比对：
 *   - 18 个工具的名称、注册顺序、描述、入参 schema（与 Python pydantic 生成的 JSON 逐字段相同）、outputSchema、
 *     初始化时返回的 instructions；
 *   - 返回 JSON 的字段集合、脱敏与截断行为、可读错误文案（含 "Error executing tool <name>: " 前缀）；
 *   - 入参校验沿用 Python 的宽松规则（"5" 视作 5），未知参数忽略。
 *
 * 实现选择：使用 SDK 底层 Server 自行声明 tools/list，而不是 McpServer + zod。原因是 McpServer 不支持 instructions，
 * 且其工具 schema 由 zod 生成，格式与 Python 版不同；复盘 Agent 看到的工具清单应与现状完全一致。
 *
 * 与 Python 版的有意差异（已记录在设计稿 §5）：
 *   - SLS 日志查询走 GetLogsV2（BFF 既有通道，带响应体上限保护），不再使用 Python SDK 的旧 GetLogs；
 *   - query_dashboard_db 返回真实列名（Python 版的 columns 恒为空数组）；取回行数由 SQL 层 LIMIT 限制；
 *   - 上游接口返回非 2xx 时 AgentCore / Matrix 工具以工具错误返回（Python 版把错误响应体当作正常结果返回）。
 *
 * 只读：本模块不发起任何写操作；凭证经宿主回调取得，只在内存流转。
 */

export const AGENT_REVIEW_SERVER_NAME = 'agent-review-mcp';
export const AGENT_REVIEW_SERVER_VERSION = '0.1.0';
const INSTRUCTIONS = 'Agent 任务复盘专用只读 MCP。优先用 task/run/thread/agentId 定位证据；'
  + '所有结论必须引用返回数据中的时间戳或 ID，不得凭空推断。';

/** 非密钥配置：默认值与 Python 版的环境变量缺省值一致 */
export interface AgentReviewEnv {
  /** SLS 地域（Python REGION） */
  region: string;
  /** AgentCore 地域（Python AGENTCORE_REGION），默认跟随 region */
  agentcoreRegion: string;
  /** 复盘日志来源：sls，或单机栈无 SLS 时的 local（回退本地 app 容器日志） */
  logSource: 'sls' | 'local';
  /** 本地 docker json-file 日志根目录（Python LOCAL_LOG_DIR） */
  localLogDir: string;
  /** AgentCore / Matrix / SLS 请求超时（秒，Python HTTP_TIMEOUT_SECONDS） */
  httpTimeoutSeconds: number;
  /** SLS 接入网络；不填沿用 BFF 的 SLS_NETWORK 配置（缺省内网） */
  slsNetwork?: 'public' | 'intranet';
}

export function resolveAgentReviewEnv(overrides: Partial<AgentReviewEnv> = {}): AgentReviewEnv {
  const region = String(overrides.region ?? '').trim() || 'cn-beijing';
  const timeout = overrides.httpTimeoutSeconds;
  return {
    region,
    agentcoreRegion: String(overrides.agentcoreRegion ?? '').trim() || region,
    logSource: overrides.logSource === 'local' ? 'local' : 'sls',
    localLogDir: overrides.localLogDir || '/var/lib/docker/containers',
    httpTimeoutSeconds: typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0 ? timeout : 15,
    ...(overrides.slsNetwork ? { slsNetwork: overrides.slsNetwork } : {}),
  };
}

export type { AgentReviewHost };

/** 入参规格：对应 Python 工具函数签名里的一个参数 */
interface ParamSpec {
  name: string;
  type: 'string' | 'integer';
  /** 必填（Python 签名里无默认值） */
  required?: boolean;
  /** 默认值；存在即为可选参数 */
  default?: string | number | null;
  /** Python Literal[...] 的取值集合 */
  enum?: string[];
  /** Python `X | None` */
  nullable?: boolean;
}

type RunFn = (args: Record<string, unknown>) => Promise<string> | string;

interface ToolSpec {
  name: string;
  description: string;
  params: ParamSpec[];
  run: RunFn;
  /** 仅 Python 版显式给了 title 的工具（两个工具发现工具）有值 */
  title?: string;
  annotations?: ToolAnnotations;
}

const SLS_LOGSTORES: Record<string, string> = {
  xtrace: 'logstore-tracing',
  apm_logs: 'logstore-apm-logs',
  trajectory: 'agent-trajectory',
  tool_event: 'trajectory-feature-event',
  stats: 'trajectory-feature-stats',
};
/** GetLogs 单次返回行数上限（官方 100）；Python 版传入更大的 size 时上游同样只返回 100 行 */
const SLS_MAX_LINE = 100;
const HOUR = 3600;
const AGENTCORE_API_ACTIONS = {
  workspaces: 'ListWorkspaces', managedAgents: 'ListManagedAgents', customAgents: 'ListCustomAgents',
  managedAgent: 'GetManagedAgent', externalAgent: 'GetExternalAgent', customAgent: 'GetCustomAgent',
  teams: 'ListTeams', team: 'GetTeam', serviceEndpoints: 'ListServiceEndpoints',
} as const;
const DISCOVERY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
};
const TRACE_SOURCES = ['xtrace', 'apm_logs', 'trajectory', 'tool_event', 'stats'];

/* ---------------- 入参 schema 与校验（Python pydantic 的等价实现） ---------------- */

/** pydantic 的字段标题：下划线分词，每词首字母大写（workspace_id → Workspace Id） */
function paramTitle(name: string): string {
  return name.split('_').map(word => (word ? word.charAt(0).toUpperCase() + word.slice(1) : word)).join(' ');
}

/** 与 Python 版 tools/list 里 inputSchema / outputSchema 逐字段相同的对象 schema（用类型别名以便满足 SDK 的索引签名） */
type ObjectSchema = {
  type: 'object';
  properties: Record<string, object>;
  required?: string[];
  title: string;
}

function inputSchema(spec: Pick<ToolSpec, 'name' | 'params'>): ObjectSchema {
  const properties: Record<string, object> = {};
  for (const p of spec.params) {
    const typed = p.enum ? { type: 'string', enum: p.enum } : { type: p.type };
    const schema: Record<string, unknown> = sortedKeys({
      ...(p.nullable ? { anyOf: [typed, { type: 'null' }] } : typed),
      ...(p.default !== undefined ? { default: p.default } : {}),
      title: paramTitle(p.name),
    });
    properties[p.name] = schema;
  }
  const required = spec.params.filter(p => p.required).map(p => p.name);
  return sortedKeys({ type: 'object', properties, ...(required.length ? { required } : {}), title: `${spec.name}Arguments` });
}

/** Python FastMCP 为返回 str 的工具生成的 outputSchema */
function outputSchema(toolName: string): ObjectSchema {
  return sortedKeys({
    type: 'object', properties: { result: { title: 'Result', type: 'string' } }, required: ['result'], title: `${toolName}Output`,
  });
}

/** pydantic 序列化时按字母序输出对象键；这里同样排序，使 describe_tool 返回的 JSON 文本与 Python 版逐字节相同 */
function sortedKeys<T extends object>(obj: T): T {
  return Object.fromEntries(Object.keys(obj).sort().map(k => [k, (obj as Record<string, unknown>)[k]])) as T;
}

/** pydantic 枚举校验错误里的取值列表写法：'a', 'b' or 'c'（最后一项前用 or） */
function literalList(values: string[]): string {
  const quoted = values.map(v => `'${v}'`);
  if (quoted.length <= 1) return quoted.join('');
  return quoted.slice(0, -1).join(', ') + ' or ' + quoted[quoted.length - 1];
}

/**
 * 入参校验与取值，规则对应 pydantic 的宽松模式：
 * 缺省参数取默认值；必填参数缺失报错；str 不接受非字符串；int 接受整数、整数值的浮点数、布尔值和整数字符串；
 * Literal 只接受枚举内的值；可空参数接受 null；未声明的参数忽略。
 * 错误文案沿用 pydantic 的"… validation error for <工具名>Arguments"形式。
 */
function coerceArgs(spec: ToolSpec, raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const p of spec.params) {
    const supplied: unknown = Object.prototype.hasOwnProperty.call(raw, p.name) ? raw[p.name] : undefined;
    if (supplied === undefined) {
      if (p.default !== undefined) out[p.name] = p.default;
      else errors.push(`${p.name}\n  Field required`);
      continue;
    }
    if (supplied === null) {
      if (!p.nullable) errors.push(`${p.name}\n  Input should be a valid ${p.type}`);
      else out[p.name] = null;
      continue;
    }
    if (p.type === 'string') {
      if (typeof supplied !== 'string') errors.push(`${p.name}\n  Input should be a valid string`);
      else if (p.enum && !p.enum.includes(supplied)) errors.push(`${p.name}\n  Input should be ${literalList(p.enum)}`);
      else out[p.name] = supplied;
      continue;
    }
    let value: number | null = null;
    if (typeof supplied === 'number') value = Number.isInteger(supplied) ? supplied : null;
    else if (typeof supplied === 'boolean') value = supplied ? 1 : 0;
    else if (typeof supplied === 'string' && /^[+-]?\d+$/.test(supplied.trim())) value = Number(supplied.trim());
    if (value === null) errors.push(`${p.name}\n  Input should be a valid integer`);
    else out[p.name] = value;
  }
  if (errors.length > 0) {
    throw new Error(`${errors.length} validation error${errors.length > 1 ? 's' : ''} for ${spec.name}Arguments\n${errors.join('\n')}`);
  }
  return out;
}

function parseJsonOrRaw(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 1000) };
  }
}

/** Python json.dumps(ensure_ascii=False) 的缺省格式（逗号与冒号后各一个空格）；两个发现工具的错误 JSON 用这种格式 */
function pyJsonDumps(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return '[' + value.map(pyJsonDumps).join(', ') + ']';
  if (typeof value === 'object') {
    return '{' + Object.entries(value as Record<string, unknown>)
      .map(([k, v]) => `${JSON.stringify(k)}: ${pyJsonDumps(v)}`).join(', ') + '}';
  }
  return JSON.stringify(value);
}

function str(value: unknown): string {
  return String(value ?? '');
}

/* ---------------- 服务端实例 ---------------- */

/** 一次调用的上游上下文：所属工作空间（解析不到时为空）、地域与凭证 */
interface CallContext {
  workspace: AgentReviewWorkspace | null;
  /** SLS 接入地域：随工作空间 */
  region: string;
  /** AgentCore 接口地域：随工作空间 */
  agentcoreRegion: string;
  creds: AliyunCredContext;
}

type MatrixScope = { taskId?: string; roomId?: string };

/** 创建 agent-review MCP 服务端实例（无状态：每次调用得到独立的实例与工具注册表） */
export function createAgentReviewServer(opts: { env: AgentReviewEnv; host: AgentReviewHost; request?: AgentReviewRequestContext }): Server {
  const { env, host } = opts;
  const request = opts.request;
  const timeoutMs = Math.round(env.httpTimeoutSeconds * 1000);
  const tools: ToolSpec[] = [];

  async function credentials(): Promise<AliyunCredContext> {
    const creds = await host.aliyunCredentials();
    if (!creds) throw new Error('未配置平台阿里云凭证：请在系统配置页「阿里云凭证」填写 AccessKey，或切换为角色模式');
    return creds;
  }

  /**
   * 解析一次调用的上游上下文。入参带工作空间 ID 时按该工作空间解析（地域、AgentCore 实例凭证随之确定）；
   * 否则按调用所凭令牌绑定的工作空间；都没有时使用平台默认凭证与服务配置里的地域。
   */
  async function callContext(args: { workspaceId?: string; teamId?: string } = {}): Promise<CallContext> {
    const workspace = request ? await request.resolveWorkspace({ workspaceId: args.workspaceId, teamId: args.teamId }) : null;
    if (!workspace) return { workspace: null, region: env.region, agentcoreRegion: env.agentcoreRegion, creds: await credentials() };
    const creds = await request!.credentialsFor(workspace.instance);
    return { workspace, region: workspace.region || env.region, agentcoreRegion: workspace.region || env.agentcoreRegion, creds };
  }

  /** workspace → 关联 SLS project（匹配规则与 Python 版 resolve_workspace_projects 一致；接入地域随工作空间） */
  async function resolveWorkspaceProjects(workspaceId: string, ctx?: CallContext): Promise<{
    workspaceId: string;
    projects: { xtrace: Record<string, unknown> | null; agentloop: Record<string, unknown> | null; topology: Record<string, unknown> | null };
    allMatched: Array<Record<string, unknown>>;
  }> {
    const ws = stripId(workspaceId);
    if (!ws) throw new Error('workspaceId 非法');
    const call = ctx ?? await callContext({ workspaceId: ws });
    const all = await slsListProjectsRaw(call.region, call.creds, env.slsNetwork);
    const matched = all.filter(p => str(p.description).includes(ws) || str(p.projectName) === ws);
    const byPrefix = (prefix: string) => matched.find(p => str(p.projectName).startsWith(prefix)) ?? null;
    const projects = {
      xtrace: byPrefix('proj-xtrace-'),
      agentloop: byPrefix('agentloop-'),
      topology: matched.find(p => str(p.projectName) === `agentcore-ws-${ws}`) ?? null,
    };
    if (!projects.xtrace && !projects.agentloop) throw new Error(`未找到 workspace ${ws} 关联的 xtrace/agentloop SLS project`);
    return { workspaceId: ws, projects, allMatched: matched };
  }

  function checkWindow(startRaw: unknown, endRaw: unknown, endBeforeMessage: string): { start: number; end: number } {
    const start = parseTime(startRaw, 'start_time');
    const end = parseTime(endRaw, 'end_time');
    if (end <= start) throw new Error(endBeforeMessage);
    if (end - start > 48 * HOUR) throw new Error('查询窗口不能超过 48 小时');
    return { start, end };
  }

  function agentcoreGet(path: string, query: Record<string, string> | undefined, action: string, ctx: CallContext): Promise<unknown> {
    return agentcoreGetRaw(ctx.agentcoreRegion, path, query, ctx.creds, { action, timeoutMs });
  }

  /**
   * Matrix 访问上下文。有宿主上下文时，用本次调用所属的工作空间（令牌绑定的工作空间，或任务 / 房间所属团队所在的工作空间）
   * 的服务地址与访问令牌；该工作空间没有可用凭证时给出可读错误，不借用其他工作空间的账号。
   * 解析不到所属工作空间（也没有令牌绑定）时，回落到服务配置的默认账号。
   */
  async function matrixContextFor(scope: MatrixScope): Promise<{ homeserver: string; accessToken: string }> {
    if (request) {
      const ws = await request.resolveMatrixWorkspace(scope);
      if (ws) {
        if (ws.accessToken && ws.homeserver) return { homeserver: ws.homeserver.replace(/\/+$/, ''), accessToken: ws.accessToken };
        throw new Error(`工作空间「${ws.workspaceId}」没有可用的 Matrix 凭证：请重新导入该工作空间的团队`);
      }
    }
    return host.matrixContext();
  }

  /** Matrix Client-Server API 原样请求；非 2xx 与非 JSON 的处理与 Python 版一致 */
  async function matrixRequest(path: string, params: Record<string, string> | undefined, scope: MatrixScope): Promise<unknown> {
    const ctx = await matrixContextFor(scope);
    const query = params ? new URLSearchParams(params).toString() : '';
    const out = await matrixGetRaw({
      homeserver: ctx.homeserver, accessToken: ctx.accessToken,
      path: path + (query ? '?' + query : ''), timeoutMs,
    });
    if (out.status >= 400) throw new Error(`Matrix 请求失败 HTTP ${out.status}：${out.text.slice(0, 500)}`);
    return parseJsonOrRaw(out.text);
  }

  /** AgentTeams Task API（homeserver + /agentteams-app）原样请求 */
  async function agentTeamsRequest(path: string, params: Record<string, string> | undefined, scope: MatrixScope): Promise<unknown> {
    const ctx = await matrixContextFor(scope);
    const query = params ? new URLSearchParams(params).toString() : '';
    const out = await agentTeamsGetRaw({
      baseUrl: ctx.homeserver.replace(/\/+$/, '') + '/agentteams-app', accessToken: ctx.accessToken,
      path: path + (query ? '?' + query : ''), timeoutMs,
    });
    if (out.status >= 400) throw new Error(`Matrix 请求失败 HTTP ${out.status}：${out.text.slice(0, 500)}`);
    return parseJsonOrRaw(out.text);
  }

  const def = (
    name: string, description: string, params: ParamSpec[], run: RunFn,
    extra?: { title?: string; annotations?: ToolAnnotations },
  ): void => {
    tools.push({ name, description, params, run, ...(extra ?? {}) });
  };

  // ---- 注册顺序与 Python 版一致（tools/list 即此顺序） ----

  def('list_agentcore_sls_projects',
    '列出某个 AgentCore workspace 关联的 xtrace / agentloop / topology SLS project。',
    [{ name: 'workspace_id', type: 'string', required: true }],
    async (args) => compactResponse(await resolveWorkspaceProjects(str(args.workspace_id))));

  def('query_local_logs',
    '只读采集 ECS 本地容器日志（docker json-file 轮转存储）。service: app/pg/gitea/forge/create-repo/heideng-team-admin/heideng-inspect/agent-review/nginx/all。',
    [
      { name: 'start_time', type: 'string', required: true }, { name: 'end_time', type: 'string', required: true },
      { name: 'service', type: 'string', default: 'app' }, { name: 'keyword', type: 'string', default: '' },
      { name: 'limit', type: 'integer', default: 200 },
    ],
    async (args) => {
      const limit = args.limit as number;
      if (!(limit >= 1 && limit <= 500)) throw new Error('limit 须在 1..500');
      const start = parseTime(args.start_time, 'start_time');
      const end = parseTime(args.end_time, 'end_time');
      if (end <= start || end - start > 48 * HOUR) throw new Error('时间窗非法（须 ≤48h 且 end>start）');
      const logs = await localLogEntries({
        logDir: env.localLogDir, service: str(args.service), start, end,
        keyword: str(args.keyword) || null, limit,
      });
      return compactResponse({ source: 'local-docker-jsonfile', service: args.service, from: start, to: end, count: logs.length, logs });
    });

  def('query_dashboard_db',
    '只读查询 dashboard Postgres（agent_task/event_log/requirement 等时间线证据）；单条 SELECT，READ ONLY 事务。',
    [{ name: 'sql', type: 'string', required: true }, { name: 'max_rows', type: 'integer', default: 200 }],
    async (args) => compactResponse(await host.dashboardDb(str(args.sql), args.max_rows as number)));

  def('query_agent_trace',
    '只读查询 AgentCore workspace 关联 SLS；适合查 span、轨迹、工具事件和统计。',
    [
      { name: 'workspace_id', type: 'string', required: true }, { name: 'start_time', type: 'string', required: true },
      { name: 'end_time', type: 'string', required: true }, { name: 'query', type: 'string', default: '*' },
      { name: 'source', type: 'string', enum: TRACE_SOURCES, default: 'xtrace' }, { name: 'limit', type: 'integer', default: 100 },
    ],
    async (args) => {
      const limit = args.limit as number;
      if (!(limit >= 1 && limit <= 200)) throw new Error('limit 须在 1..200');
      const { start, end } = checkWindow(args.start_time, args.end_time, 'end_time 必须晚于 start_time');
      const query = str(args.query).trim() || '*';
      if (query.includes(';')) throw new Error('SLS 查询不允许多语句');
      if (env.logSource === 'local') {
        const logs = await localLogEntries({ logDir: env.localLogDir, service: 'app', start, end, keyword: null, limit });
        return compactResponse({
          source: 'local-docker-jsonfile',
          note: 'REVIEW_LOG_SOURCE=local：SLS 不可用，回退 ECS 本地 app 容器日志；细粒度 trace 请用 query_local_logs / query_dashboard_db',
          from: start, to: end, count: logs.length, logs,
        });
      }
      const ctx = await callContext({ workspaceId: str(args.workspace_id) });
      const source = args.source as string;
      const { projects } = await resolveWorkspaceProjects(str(args.workspace_id), ctx);
      const project = source === 'xtrace' || source === 'apm_logs' ? projects.xtrace : projects.agentloop;
      if (!project) throw new Error(`workspace 没有查询 ${source} 所需的 SLS project`);
      const projectName = str(project.projectName);
      const logstore = SLS_LOGSTORES[source];
      const { rows } = await slsGetLogsV2({
        project: projectName, region: ctx.region, logstore, from: start, to: end, query,
        line: Math.min(limit, SLS_MAX_LINE), offset: 0, reverse: true, timeoutMs,
      }, ctx.creds);
      return compactResponse({ project: projectName, logstore, from: start, to: end, count: rows.length, logs: rows });
    });

  def('query_custom_agent_logs',
    '只读查询 custom agent 自声明 SLS 应用日志；先读 Agent spec 再定位 project/logstore。',
    [
      { name: 'workspace_id', type: 'string', required: true }, { name: 'agent_id', type: 'string', required: true },
      { name: 'start_time', type: 'string', required: true }, { name: 'end_time', type: 'string', required: true },
      { name: 'keyword', type: 'string', nullable: true, default: null }, { name: 'limit', type: 'integer', default: 100 },
    ],
    async (args) => {
      const limit = args.limit as number;
      if (!(limit >= 1 && limit <= 100)) throw new Error('limit 须在 1..100');
      const { start, end } = checkWindow(args.start_time, args.end_time, 'end_time 必须晚于 start_time');
      const ws = stripId(str(args.workspace_id));
      const aid = stripId(str(args.agent_id));
      if (!ws || !aid) throw new Error('workspace_id / agent_id 非法');
      const ctx = await callContext({ workspaceId: ws });
      // 上游 404 等视为不存在（Python 版把非 2xx 的响应体当正常结果返回，随后在下面的 agentId 判定里报"未找到"）
      let detail: unknown = null;
      try {
        detail = await agentcoreGet(`/workspaces/${ws}/custom-agents/${aid}`, undefined, AGENTCORE_API_ACTIONS.customAgent, ctx);
      } catch {
        detail = null;
      }
      const data = (detail as { data?: unknown } | null)?.data;
      if (!data || typeof data !== 'object' || (data as Record<string, unknown>).agentId !== aid) {
        throw new Error('未找到该 custom agent，或它不是 custom 类型');
      }
      const sls = ((data as Record<string, unknown>).logging as Record<string, unknown> | undefined)?.sls as Record<string, unknown> | undefined;
      const project = str(sls?.project).trim();
      const logstore = str(sls?.logstore).trim();
      if (!project || !logstore) throw new Error('该 custom agent 未声明 logging.sls.project/logstore');
      const keyword = typeof args.keyword === 'string' ? args.keyword : null;
      const needle = keyword ? keyword.toLowerCase() : '';
      const logs: Array<Record<string, string>> = [];
      for (let page = 0; page < 10; page++) {
        const { rows } = await slsGetLogsV2({
          project, region: ctx.region, logstore, from: start, to: end, query: '*',
          line: SLS_MAX_LINE, offset: page * SLS_MAX_LINE, reverse: true, timeoutMs,
        }, ctx.creds);
        logs.push(...(needle ? rows.filter(log => JSON.stringify(log).toLowerCase().includes(needle)) : rows));
        if (rows.length < SLS_MAX_LINE || logs.length >= limit) break;
      }
      return compactResponse({
        agentId: aid, agentType: 'custom', project, logstore, from: start, to: end,
        keyword: keyword ?? '', count: Math.min(logs.length, limit), logs: logs.slice(0, limit),
      });
    });

  def('agentcore_list_workspaces', '只读列出 AgentCore workspace。', [],
    async () => compactResponse(await agentcoreGet('/workspaces', { maxResults: '100' }, AGENTCORE_API_ACTIONS.workspaces, await callContext())));

  def('agentcore_list_agents', '只读列出 managed / custom agent。', [{ name: 'workspace_id', type: 'string', required: true }],
    async (args) => {
      const ws = stripId(str(args.workspace_id));
      if (!ws) throw new Error('workspace_id 非法');
      const ctx = await callContext({ workspaceId: ws });
      const managed = await agentcoreGet(`/workspaces/${ws}/managed-agents`, { maxResults: '100' }, AGENTCORE_API_ACTIONS.managedAgents, ctx);
      const custom = await agentcoreGet(`/workspaces/${ws}/custom-agents`, { maxResults: '100' }, AGENTCORE_API_ACTIONS.customAgents, ctx);
      return compactResponse({ managed, custom });
    });

  def('agentcore_get_agent',
    '只读获取 Agent 详情（自动探测 managed/external/custom；疑似密钥字段自动脱敏）。',
    [{ name: 'workspace_id', type: 'string', required: true }, { name: 'agent_id', type: 'string', required: true }],
    async (args) => {
      const ws = stripId(str(args.workspace_id));
      const aid = stripId(str(args.agent_id));
      if (!ws || !aid) throw new Error('workspace_id / agent_id 非法');
      const ctx = await callContext({ workspaceId: ws });
      for (const kind of ['managed', 'external', 'custom'] as const) {
        let result: unknown;
        try {
          result = await agentcoreGet(`/workspaces/${ws}/${kind}-agents/${aid}`, undefined, AGENTCORE_API_ACTIONS[`${kind}Agent`], ctx);
        } catch {
          continue; // 该类型下不存在（404 等）→ 探下一种
        }
        const data = (result as { data?: unknown } | null)?.data;
        if (data && typeof data === 'object' && (data as Record<string, unknown>).agentId === aid) {
          return compactResponse({ agentType: kind, agent: data });
        }
      }
      return compactResponse({ agentType: 'unknown', agent: null, detail: '未找到 Agent，请检查 region/workspace/agentId' });
    });

  def('agentcore_list_teams', '只读列出 workspace 团队。', [{ name: 'workspace_id', type: 'string', required: true }],
    async (args) => compactResponse(await agentcoreGet(`/workspaces/${stripId(str(args.workspace_id))}/teams`, { maxResults: '100' }, AGENTCORE_API_ACTIONS.teams,
      await callContext({ workspaceId: str(args.workspace_id) }))));

  def('agentcore_get_team', '只读获取团队详情和成员。', [{ name: 'workspace_id', type: 'string', required: true }, { name: 'team_id', type: 'string', required: true }],
    async (args) => compactResponse(await agentcoreGet(
      `/workspaces/${stripId(str(args.workspace_id))}/teams/${stripId(str(args.team_id))}`, undefined, AGENTCORE_API_ACTIONS.team,
      await callContext({ workspaceId: str(args.workspace_id), teamId: str(args.team_id) }))));

  def('agentcore_list_service_endpoints', '只读列出 Agent 服务端点元数据；不返回端点 API Key。', [{ name: 'workspace_id', type: 'string', required: true }],
    async (args) => compactResponse(await agentcoreGet(
      `/workspaces/${stripId(str(args.workspace_id))}/service-endpoints`, { maxResults: '100' }, AGENTCORE_API_ACTIONS.serviceEndpoints,
      await callContext({ workspaceId: str(args.workspace_id) }))));

  def('matrix_list_tasks', '只读列出 AgentTeams 任务。', [
    { name: 'limit', type: 'integer', default: 50 },
    { name: 'status', type: 'string', nullable: true, default: null },
    { name: 'team_id', type: 'string', nullable: true, default: null },
  ],
    async (args) => {
      const limit = args.limit as number;
      if (!(limit >= 1 && limit <= 100)) throw new Error('limit 须在 1..100');
      const params: Record<string, string> = { limit: String(limit) };
      if (args.status) params.status = str(args.status);
      if (args.team_id) params.teamId = str(args.team_id);
      return compactResponse(await agentTeamsRequest('/v1/tasks', params, {}));
    });

  def('matrix_get_task', '只读获取 AgentTeams 任务详情（含 subTasks、roomId、时间）。', [{ name: 'task_id', type: 'string', required: true }],
    async (args) => compactResponse(await agentTeamsRequest(`/v1/tasks/${stripId(str(args.task_id))}`, undefined, { taskId: stripId(str(args.task_id)) })));

  def('matrix_get_task_events', '只读获取任务事件流；该接口上限 100 且可能滞后。', [{ name: 'task_id', type: 'string', required: true }, { name: 'limit', type: 'integer', default: 100 }],
    async (args) => {
      const limit = args.limit as number;
      if (!(limit >= 1 && limit <= 100)) throw new Error('limit 须在 1..100');
      const taskId = stripId(str(args.task_id));
      return compactResponse(await agentTeamsRequest(`/v1/tasks/${taskId}/events`, { limit: String(limit) }, { taskId }));
    });

  def('matrix_get_room_history', '只读分页拉取 Matrix 房间消息；按 Matrix room_id 定位任务现场。', [
    { name: 'room_id', type: 'string', required: true }, { name: 'limit', type: 'integer', default: 100 }, { name: 'pages', type: 'integer', default: 1 },
  ],
    async (args) => {
      const limit = args.limit as number;
      const pages = args.pages as number;
      if (!(limit >= 1 && limit <= 100)) throw new Error('limit 须在 1..100');
      if (!(pages >= 1 && pages <= 10)) throw new Error('pages 须在 1..10');
      const room = pyQuote(str(args.room_id), '!:');
      const messages: unknown[] = [];
      let fromToken = '';
      for (let i = 0; i < pages; i++) {
        const params: Record<string, string> = { dir: 'b', limit: String(limit) };
        if (fromToken) params.from = fromToken;
        const data = await matrixRequest(`/_matrix/client/v3/rooms/${room}/messages`, params, { roomId: str(args.room_id) }) as { chunk?: unknown; end?: unknown } | null;
        const chunk = Array.isArray(data?.chunk) ? data.chunk : [];
        messages.push(...chunk);
        fromToken = typeof data?.end === 'string' ? data.end : '';
        if (!fromToken || chunk.length < limit) break;
      }
      return compactResponse({ roomId: args.room_id, count: messages.length, nextToken: fromToken, messages });
    });

  def('matrix_get_room_members', '只读获取 Matrix 房间成员。', [{ name: 'room_id', type: 'string', required: true }],
    async (args) => compactResponse(await matrixRequest(`/_matrix/client/v3/rooms/${pyQuote(str(args.room_id), '!:')}/joined_members`, undefined, { roomId: str(args.room_id) })));

  def('list_tools_summary',
    '紧凑工具发现：返回全部工具名、标题和首句描述，不含 input schema，输出小且不截断；清单可能截断时优先用它，再用 describe_tool 获取精确参数。',
    [],
    async () => JSON.stringify({
      success: true, count: tools.length,
      tools: tools.map(t => ({ name: t.name, title: t.title ?? null, description: firstDescriptionSentence(t.description) })),
    }),
    { title: 'List tools (compact summary)', annotations: DISCOVERY_ANNOTATIONS });

  def('describe_tool',
    '按工具名返回单个工具的完整 inputSchema、描述和 annotations，与 tools/list 一致；未知工具名返回 UNKNOWN_TOOL。',
    [{ name: 'name', type: 'string', required: true }],
    async (args) => {
      const cleanName = str(args.name).trim();
      const tool = tools.find(t => t.name === cleanName);
      if (!tool) {
        throw new Error(pyJsonDumps({
          success: false, code: 'UNKNOWN_TOOL', message: `未知工具: ${cleanName}。请用 list_tools_summary 查看可用工具名。`,
        }));
      }
      return JSON.stringify({
        success: true, name: tool.name, title: tool.title ?? null, description: tool.description,
        inputSchema: inputSchema(tool), annotations: tool.annotations ?? null,
      });
    },
    { title: 'Describe one tool (full schema)', annotations: DISCOVERY_ANNOTATIONS });

  const server = new Server(
    { name: AGENT_REVIEW_SERVER_NAME, version: AGENT_REVIEW_SERVER_VERSION },
    { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
  );

  server.setRequestHandler(ListToolsRequestSchema, async (): Promise<ListToolsResult> => ({
    tools: tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: inputSchema(t),
      outputSchema: outputSchema(t.name),
      ...(t.title ? { title: t.title } : {}),
      ...(t.annotations ? { annotations: t.annotations } : {}),
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
    const tool = tools.find(t => t.name === request.params.name);
    if (!tool) throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${request.params.name}`);
    try {
      const args = coerceArgs(tool, (request.params.arguments ?? {}) as Record<string, unknown>);
      const text = await tool.run(args);
      return { content: [{ type: 'text', text }], structuredContent: { result: text }, isError: false };
    } catch (e) {
      // 与 Python FastMCP 一致：处理器抛出的任何错误都作为工具错误返回，带统一前缀，不影响服务端其他调用
      return { content: [{ type: 'text', text: `Error executing tool ${tool.name}: ${(e as Error)?.message ?? String(e)}` }], isError: true };
    }
  });

  return server;
}
