import { AdapterError } from '../domain/ports';
import { acsRequest } from './acs-signature';
import { DEFAULT_DURATION_SECONDS, DEFAULT_SESSION_NAME } from './aliyun-credential-model';

/**
 * STS AssumeRole 适配器（REQ-2026-1535）：用基础长期 AK/SK 扮演 RAM 角色，换取自动过期的临时凭证。
 * 范式移植 quickstart/server/cloud.mjs:78-89（sts.aliyuncs.com RPC / Action=AssumeRole / Version=2015-04-01），
 * 走既有 acs-signature 层（ACS3-HMAC-SHA256），不新造签名实现；quickstart 链路零改动。
 * 工具型适配器：不进 adapters/index.ts 注册表（注册表仅 integration.key→Tester，与 aliyun-common 同范式）。
 * 角色信任策略与授权由用户在阿里云控制台配置，平台只负责 AssumeRole。
 * 契约：docs/design/2026-12-15-req-2026-1535-aliyun-ram-role-credential.md §5
 */

/** STS 临时凭证三元组 + 到期时间（仅内存流转，绝不落库/日志/DTO） */
export interface StsTemporaryCredentials {
  accessKeyId: string;       // 'STS.' 前缀临时 AK
  accessKeySecret: string;
  securityToken: string;     // 长度不固定，不做任何长度限制（官方明示）
  expiration: string;        // ISO8601 UTC，如 '2026-12-15T15:00:00Z'
}

/** STS 错误码 → 可操作中文 422 文案（封闭清单，设计 §5.3；官方错误码已核实，实现不得自由发挥新增文案） */
const STS_ERROR_MESSAGES: Record<string, string> = {
  // 403 两类同码：① 基础 AK 对应 RAM 用户缺 sts:AssumeRole 授权；② 角色信任策略不包含该调用者；另主账号 AK 不能调 AssumeRole
  NoPermission: 'AssumeRole 被拒绝（NoPermission）：请检查 ① 该 AccessKey 对应的 RAM 用户已授予 sts:AssumeRole 权限（如系统策略 AliyunSTSAssumeRoleAccess）；② 目标角色的信任策略已允许该 RAM 用户/账号扮演（RAM 控制台 → 角色 → 信任策略管理）；③ 使用的是 RAM 用户 AK 而非主账号 AK',
  'EntityNotExist.Role': 'AssumeRole 失败：角色不存在（EntityNotExist.Role）。请核对 RoleArn 中的账号 ID 与角色名（RAM 控制台 → 角色详情页可复制 ARN）',
  'InvalidParameter.RoleArn': 'AssumeRole 失败：RoleArn 格式不符（InvalidParameter.RoleArn）。应为 acs:ram::<账号ID>:role/<角色名>',
  'InvalidParameter.RoleSessionName': 'AssumeRole 失败：会话名格式不符（InvalidParameter.RoleSessionName）。需为 2–64 个字符，仅限字母/数字与 . @ - _',
  'InvalidParameter.DurationSeconds': 'AssumeRole 失败：有效期不合法（InvalidParameter.DurationSeconds）。需为 900–43200 秒，且不能超过角色的最大会话时间 MaxSessionDuration（缺省 3600 秒；如需更长，请在 RAM 控制台角色详情页调大最大会话时间）',
  InternalError: 'STS 服务内部异常（InternalError）：请稍后重试；持续失败请携带 RequestId 联系阿里云支持',
};

/** 兜底指引（未知 Code / 网络异常；移植 cloud.mjs:86 范式） */
const FALLBACK_GUIDANCE = '。请检查角色信任策略、AK 的 sts:AssumeRole 权限与 DurationSeconds 后重试';

/**
 * AssumeRole 换取临时凭证：用长期 AK/SK 签名（不带 securityToken，cloud.mjs:80 token:null 同范式）。
 * 失败抛 AdapterError（→422）：已知 Code 按封闭清单映射，未知 Code/网络异常保留原始消息 + 兜底指引。
 * RoleArn 属公开标识可出现在文案中；临时三元组任何字段绝不进错误文案/日志。
 */
export async function assumeRole(opts: {
  accessKeyId: string; accessKeySecret: string;      // 基础长期 AK/SK（RAM 用户，需 sts:AssumeRole 权限）
  roleArn: string; sessionName?: string; durationSeconds?: number;
}): Promise<StsTemporaryCredentials> {
  let json: { Credentials?: { AccessKeyId?: string; AccessKeySecret?: string; SecurityToken?: string; Expiration?: string } };
  try {
    json = await acsRequest<{ Credentials?: { AccessKeyId?: string; AccessKeySecret?: string; SecurityToken?: string; Expiration?: string } }>({
      host: process.env.HD_AC_NETWORK === 'vpc'
        ? 'sts-vpc.' + (process.env.HD_REGION || 'cn-beijing') + '.aliyuncs.com'
        : 'sts.aliyuncs.com',
      action: 'AssumeRole',
      version: '2015-04-01',                           // RPC 风格（缺省 style='rpc'，Action/Version 进 query）
      query: {
        RoleArn: opts.roleArn,
        RoleSessionName: opts.sessionName?.trim() || DEFAULT_SESSION_NAME,
        DurationSeconds: String(opts.durationSeconds ?? DEFAULT_DURATION_SECONDS),
      },
      accessKeyId: opts.accessKeyId,
      accessKeySecret: opts.accessKeySecret,
      timeoutMs: 30000,                                // cloud.mjs:82 同口径
    });
  } catch (e) {
    if (e instanceof AdapterError) {
      const mapped = e.code ? STS_ERROR_MESSAGES[e.code] : undefined;
      throw new AdapterError(mapped ?? (e.message + FALLBACK_GUIDANCE), e.code);
    }
    throw e;
  }
  const c = json.Credentials ?? {};
  if (!c.AccessKeyId || !c.AccessKeySecret || !c.SecurityToken || !c.Expiration) {
    throw new AdapterError(`AssumeRole 未返回完整临时凭证（RoleArn=${opts.roleArn}）：请检查角色信任策略、AK 的 sts:AssumeRole 权限与 DurationSeconds`);
  }
  return {
    accessKeyId: c.AccessKeyId,
    accessKeySecret: c.AccessKeySecret,
    securityToken: c.SecurityToken,
    expiration: c.Expiration,
  };
}
