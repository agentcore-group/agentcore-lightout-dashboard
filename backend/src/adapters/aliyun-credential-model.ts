/**
 * REQ-2026-1743 P1-C：阿里云凭证共享模型（常量/类型/规范化纯函数下沉）。
 * 断边依据（00-precheck §7.1 候选 1，B2 常量下沉先例）：aliyun-common ↔ aliyun-sts 双向值 import
 * 构成模块级环——sts 仅消费 common 的缺省常量，common 消费 sts 的 assumeRole。
 * 将凭证类型/常量/规范化（纯函数，零依赖）提取本共享模块：common 与 sts 均单向消费本模块，
 * common→sts 保留单向（assumeRole），环断开。common 对既有消费方 re-export 面逐字不变。
 * 契约源：docs/design/2026-12-15-req-2026-1535-aliyun-ram-role-credential.md（语义零改动）。
 */

/** 凭证类型：长期 AK/SK（缺省，存量兼容）| RAM 角色（AssumeRole 换 STS 临时凭证） */
export type AliyunCredentialType = 'ak' | 'ramRole';

export interface AliyunCredentials {
  accessKeyId: string;          // ramRole 模式下 = 具备 sts:AssumeRole 权限的基础 AK（LTAI 前缀不变）
  accessKeySecret: string;
  /** 缺省 'ak'：无类型字段的旧密文/旧载荷一律按 ak 兼容（设计 §9 C1/C12） */
  credentialType?: AliyunCredentialType;
  /** ramRole 必填；格式 acs:ram::<账号ID>:role/<角色名>（标识，非密钥，可回显） */
  roleArn?: string;
  /** RAM 角色会话名（RoleSessionName）；缺省 'lightout-dashboard' */
  sessionName?: string;
  /** 临时凭证有效期（秒）；缺省 3600，范围 900–43200（且不得超过角色 MaxSessionDuration） */
  durationSeconds?: number;
}

export const DEFAULT_SESSION_NAME = 'lightout-dashboard';   // 17 字符，符合 RoleSessionName 2–64 规则
export const DEFAULT_DURATION_SECONDS = 3600;
export const MIN_DURATION_SECONDS = 900;
export const MAX_DURATION_SECONDS = 43200;

/** RoleArn 正则（前后端同口径唯一事实源；前端 views-settings.js 内联同一字面量，改动须双侧同步） */
export const ROLE_ARN_PATTERN = /^acs:ram::\d{5,}:role\/[\w.-]+$/;

/** 规范化（读取/合并后调用）：补齐缺省，返回完整有效形态。
 *  ak 模式不携带 roleArn/sessionName/durationSeconds（空串/0，落库 JSON 中省略）。 */
export function normalizeAliyunCredentials(raw: AliyunCredentials): Required<AliyunCredentials> {
  const credentialType: AliyunCredentialType = raw.credentialType ?? 'ak';
  return {
    accessKeyId: raw.accessKeyId,
    accessKeySecret: raw.accessKeySecret,
    credentialType,
    roleArn: credentialType === 'ramRole' ? String(raw.roleArn ?? '') : '',
    sessionName: credentialType === 'ramRole' ? (raw.sessionName?.trim() || DEFAULT_SESSION_NAME) : '',
    durationSeconds: credentialType === 'ramRole' ? (raw.durationSeconds ?? DEFAULT_DURATION_SECONDS) : 0,
  };
}