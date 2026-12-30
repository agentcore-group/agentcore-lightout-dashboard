/**
 * 端口（Port）层：统一领域接口与类型。
 * 每个外部系统一个 Adapter 实现 Tester；M2 起在此扩展 Requirement/Repo/Pipeline 读写端口。
 */

export interface TestInput {
  /** 非敏感配置（region、orgId、baseUrl、部署形态…） */
  config: Record<string, unknown>;
  /** 明文凭证（由服务层从密文解出，仅在内存流转，绝不落日志） */
  secrets: Record<string, string>;
}

/** REQ-2026-1705（additive）：连接诊断项。status unknown = 「未获取」，不计为连接失败；
 *  fail 为确定性负面结果（信息性输出，同样不改变总体 ok）。label/value/reason/advice/note 均为中文展示文本。 */
export interface DiagnosticItem {
  /** 机器键（GitLab 固定 8 个：serverVersion/apiVersion/httpVersion/tlsVersion/certStatus/tokenValidity/projectListAccess/repoReadAccess） */
  key: string;
  /** 中文项名（后端给出，前端直显） */
  label: string;
  status: 'ok' | 'fail' | 'unknown';
  /** 展示值（ok 时为结果摘要；unknown 时为空串，前端显示「未获取」） */
  value: string;
  /** fail 时：中文原因 */
  reason?: string;
  /** fail 时：可操作建议 */
  advice?: string;
  /** 补充说明（如 unknown 时「HTTP 明文连接」），前端直显、不硬编码 */
  note?: string;
}

export interface TestResult {
  ok: boolean;
  latencyMs: number;
  /** 成功时为身份/连通性摘要，失败时为可向用户展示的原因 */
  detail: string;
  /** REQ-2026-1705（additive 可选）：结构化连接诊断；GitLab 固定 8 项、固定顺序。
   *  其他适配器不返回该字段，行为零影响；旧前端忽略多余字段。 */
  diagnostics?: { items: DiagnosticItem[] };
}

export type Tester = (input: TestInput) => Promise<TestResult>;

/** Adapter 抛出的可展示错误：message 直接面向用户 */
export class AdapterError extends Error {
  /** 外部系统错误码（可选；REQ-2026-1535：STS 错误码精确映射用，既有调用零改动，缺省 undefined） */
  readonly code?: string;
  constructor(message: string, code?: string) { super(message); this.name = 'AdapterError'; this.code = code; }
}

/** AgentTeams 幂等键冲突（409 IDEMPOTENCY_CONFLICT）：同键已记录不同请求体。
 *  继承 AdapterError：逸出到路由层时仍映射 422（用户可见中文消息）；
 *  服务层专门捕获后换新键兜底重试一次（HD-BUG-008）。 */
export class IdempotencyConflictError extends AdapterError {
  constructor(message: string) { super(message); this.name = 'IdempotencyConflictError'; }
}

/** 未认证 / 会话过期：全局错误处理器映射为 401 */
export class AuthError extends Error {
  constructor(message: string) { super(message); this.name = 'AuthError'; }
}
