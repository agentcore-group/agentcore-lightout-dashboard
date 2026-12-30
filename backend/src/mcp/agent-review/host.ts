import { resolveAliyunCredContext, type AliyunCredContext } from '../../services/aliyun-cred-context';
import { queryReadOnly, endReadOnlyPool } from '../../db/read-only-pool';
import {
  resolveAgentReviewMatrixContext, type AgentReviewMatrixConfig, type MatrixContext,
} from '../../services/agent-review-mcp-host-service';

/**
 * agent-review MCP 的宿主回调集（《mcp-host-in-dashboard》D2 / D4）。
 *
 * 工具代码只依赖本接口，不直接读数据库或解密凭证：单元测试注入替身，宿主服务（mcp-host-service）注入默认实现。
 * 默认实现把工具接到 BFF 既有体系上——平台阿里云凭证、已导入团队的 Matrix 令牌、只读数据库通道，
 * 对应 Python 版 credentials.py / MATRIX_* 环境变量 / DB_* 环境变量各自承载的角色。
 */

export interface DashboardDbResult {
  columns: string[];
  rows: unknown[][];
  /** 查询命中的总行数（截断前） */
  rowCount: number;
}

export interface AgentReviewHost {
  /** 平台阿里云凭证：AccessKey 直通，或角色模式换取的 STS 临时凭证；未配置返回 null */
  aliyunCredentials(): Promise<AliyunCredContext | null>;
  /** Matrix homeserver 与访问令牌 */
  matrixContext(): Promise<MatrixContext>;
  /** dashboard 数据库只读单条 SELECT（READ ONLY 事务） */
  dashboardDb(sql: string, maxRows: number): Promise<DashboardDbResult>;
}

/** 调用所凭安装令牌绑定的工作空间（按工作空间签发的令牌才有值） */
export interface AgentReviewBoundWorkspace {
  instance: string;
  workspaceId: string;
  region: string;
}

/** 某次调用所属的工作空间：地域与 AgentCore 实例决定 AgentCore 与 SLS 的接入点，homeserver 与访问令牌决定 Matrix 账号 */
export interface AgentReviewWorkspace {
  instance: string;
  workspaceId: string;
  region: string;
  teamId: string | null;
  /** Matrix 服务地址；未知为空串 */
  homeserver: string;
  /** Matrix 访问令牌（仅内存）；不可用时为空串 */
  accessToken: string;
}

/**
 * 宿主为每次调用提供的上下文能力：同一个 MCP 服务被多个工作空间的 Agent 调用时，
 * 地域、凭证与 Matrix 账号都按该次调用所属的工作空间解析（宿主实现见 mcp-workspace-context-service）。
 */
export interface AgentReviewRequestContext {
  /** 调用所凭令牌绑定的工作空间；使用全局令牌时为 null */
  workspace: AgentReviewBoundWorkspace | null;
  /** 数据类工具的工作空间：入参里的工作空间 ID → 任务/房间所属团队 → 令牌绑定 */
  resolveWorkspace(args: { workspaceId?: string; teamId?: string; taskId?: string; roomId?: string }): Promise<AgentReviewWorkspace | null>;
  /** Matrix 类工具的工作空间：令牌绑定 → 任务/房间所属团队 */
  resolveMatrixWorkspace(args: { taskId?: string; roomId?: string }): Promise<AgentReviewWorkspace | null>;
  /** 某个 AgentCore 实例的凭证（实例自有，未配置时回落平台共享凭证） */
  credentialsFor(instance: string): Promise<AliyunCredContext>;
}

export interface DefaultAgentReviewHostOptions {
  /**
   * 宿主配置里的 Matrix 手工配置（mcp_host_settings 的配置项与密钥信封），每次调用时读取，
   * 管理员改完配置下一次工具调用即生效；不提供表示只依赖已导入团队的令牌。
   */
  matrixConfig?: () => Promise<AgentReviewMatrixConfig>;
}

/** 默认宿主：接 BFF 的平台凭证服务、团队令牌与只读数据库通道 */
export function createDefaultAgentReviewHost(opts: DefaultAgentReviewHostOptions = {}): AgentReviewHost {
  return {
    aliyunCredentials: () => resolveAliyunCredContext(),
    matrixContext: async () => {
      const cfg = (await opts.matrixConfig?.()) ?? {};
      return resolveAgentReviewMatrixContext(cfg, await resolveAliyunCredContext());
    },
    dashboardDb: (sql, maxRows) => queryReadOnly(sql, maxRows),
  };
}

/** 宿主停止 agent-review 或进程优雅停机时调用：关闭只读连接池 */
export function closeAgentReviewHostResources(): Promise<void> {
  return endReadOnlyPool();
}
