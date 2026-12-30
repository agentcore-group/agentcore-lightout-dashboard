import { AdapterError, TestResult } from '../domain/ports';
import { acsGet } from './acs-signature';
import { assumeRole } from './aliyun-sts';
import { timed } from './http-util';

/**
 * 阿里云平台级共享凭证——与具体数据源（云效 / AgentCore / ECS…）解耦。
 * 后续任何阿里云 OpenAPI 调用都可复用这一套凭证（服务端经 openAliyunCredential 解密后签名）。
 * REQ-2026-1535：支持两种凭证类型——长期 AK/SK（'ak'，缺省，存量兼容）与
 * RAM 角色（'ramRole'：基础 AK/SK + RoleArn 经 STS AssumeRole 换自动过期的临时凭证）。
 * 契约：docs/design/2026-12-15-req-2026-1535-aliyun-ram-role-credential.md
 */

// REQ-2026-1743 P1-C：凭证类型/常量/规范化下沉 aliyun-credential-model（断 common↔sts 环）；
// 对既有消费方 re-export 面逐字不变（settings/cloud-resource/cred-context/credential-service 等零改动）。
import {
  DEFAULT_DURATION_SECONDS, DEFAULT_SESSION_NAME, MIN_DURATION_SECONDS, MAX_DURATION_SECONDS,
  ROLE_ARN_PATTERN, normalizeAliyunCredentials, type AliyunCredentials,
} from './aliyun-credential-model';
export type { AliyunCredentialType, AliyunCredentials } from './aliyun-credential-model';
export {
  DEFAULT_SESSION_NAME, DEFAULT_DURATION_SECONDS, MIN_DURATION_SECONDS, MAX_DURATION_SECONDS,
  ROLE_ARN_PATTERN, normalizeAliyunCredentials,
} from './aliyun-credential-model';

/** 校验凭证格式（语义层统一入口，失败抛 AdapterError → 422；zod 仅形状层 → 400，设计 §4.4） */
export function validateAliyunCredentials(secrets: AliyunCredentials): void {
  // 1) AK/SK 成对（两种类型共用）：单填 → 422（后端兜底，前端既有校验同口径）
  const akEmpty = !secrets.accessKeyId?.trim();
  const skEmpty = !secrets.accessKeySecret;
  if (akEmpty !== skEmpty) {
    throw new AdapterError('更换凭证需同时填写 AccessKey ID 与 AccessKey Secret（成对）');
  }
  // 2) AK/SK 格式（与云效接入同一约定：AK 以 LTAI 开头，SK 通常 30 位；现有文案不变）
  if (!/^LTAI[a-zA-Z0-9]{8,}$/.test(secrets.accessKeyId)) {
    throw new AdapterError('AccessKey ID 格式不符（应以 LTAI 开头，可在阿里云控制台 AccessKey 管理中查看）');
  }
  if (secrets.accessKeySecret.length < 16) {
    throw new AdapterError('AccessKey Secret 长度不符（通常为 30 位，请核对是否复制完整）');
  }
  // 3) ramRole 追加校验（设计 §2.4）
  const cred = normalizeAliyunCredentials(secrets);
  if (cred.credentialType === 'ramRole') {
    if (!cred.roleArn) {
      throw new AdapterError('RAM 角色模式需填写 RoleArn（格式 acs:ram::<账号ID>:role/<角色名>，可在 RAM 控制台角色详情页查看）');
    }
    if (!ROLE_ARN_PATTERN.test(cred.roleArn)) {
      throw new AdapterError('RoleArn 格式不符：应为 acs:ram::<账号ID>:role/<角色名>（如 acs:ram::1234567890123456:role/hd-dashboard，可在 RAM 控制台角色详情页查看）');
    }
    if (!/^[a-zA-Z0-9.@_-]{2,64}$/.test(cred.sessionName)) {
      throw new AdapterError('会话名需为 2–64 个字符，仅限字母/数字与 . @ - _');
    }
    if (!Number.isInteger(cred.durationSeconds) || cred.durationSeconds < MIN_DURATION_SECONDS || cred.durationSeconds > MAX_DURATION_SECONDS) {
      throw new AdapterError('有效期需为 900–43200 秒之间的整数（且不能超过角色的最大会话时间 MaxSessionDuration，可在 RAM 控制台角色详情页调整）');
    }
  }
}

/**
 * 通用读接口探测：ECS DescribeRegions 对任意有效凭证均可用（无需开通业务或激活账号），
 * 用于校验签名与连通性 —— 与具体云效/AgentCore 业务无关。
 * securityToken 缺省 = 长期 AK/SK，签名行为与现状一致；提供时以 x-acs-security-token 参与 ACS3 签名。
 */
export async function describeRegions(secrets: AliyunCredentials, securityToken?: string): Promise<string[]> {
  const json = await acsGet<{ Regions?: { Region?: Array<{ RegionId?: string }> } }>({
    host: 'ecs.aliyuncs.com',
    action: 'DescribeRegions',
    version: '2014-05-26',
    accessKeyId: secrets.accessKeyId,
    accessKeySecret: secrets.accessKeySecret,
    securityToken,
  });
  return (json.Regions?.Region ?? []).map(r => String(r.RegionId ?? '')).filter(Boolean);
}

/** 探活（设计 §4.2）：
 *  ak 模式——签名通过即视为凭证有效（现有语义零改动：探活失败 200 + ok:false）；
 *  ramRole 模式——先真实 AssumeRole 再 DescribeRegions，任一步失败 AdapterError 直接上抛（→422 可操作文案）。 */
export async function testAliyunCredential(secrets: AliyunCredentials): Promise<TestResult> {
  return timed(async () => {
    const cred = normalizeAliyunCredentials(secrets);
    validateAliyunCredentials(cred);
    if (cred.credentialType === 'ramRole') {
      const tmp = await assumeRole({
        accessKeyId: cred.accessKeyId,
        accessKeySecret: cred.accessKeySecret,
        roleArn: cred.roleArn,
        sessionName: cred.sessionName,
        durationSeconds: cred.durationSeconds,
      });
      let regions: string[];
      try {
        regions = await describeRegions(
          { accessKeyId: tmp.accessKeyId, accessKeySecret: tmp.accessKeySecret }, tmp.securityToken);
      } catch (e) {
        // AssumeRole 成功但 ECS 校验失败：保留原始消息并追加角色授权指引（仅 TEST 路径，设计 §5.3）
        if (e instanceof AdapterError) {
          throw new AdapterError(e.message + '。临时凭证已换出但 ECS 校验失败：请确认目标角色已授予 ECS 只读权限（如 AliyunECSReadOnlyAccess）', e.code);
        }
        throw e;
      }
      return { ok: true, detail: `RAM 角色 AssumeRole 成功 · 临时凭证有效期 ${cred.durationSeconds} 秒 · ECS DescribeRegions 校验通过（ACS3 签名）· 可见地域 ${regions.length} 个` };
    }
    try {
      const regions = await describeRegions(cred);
      return { ok: true, detail: `阿里云 AK/SK 校验通过（ACS3 签名）· 可见地域 ${regions.length} 个` };
    } catch (e) {
      if (e instanceof AdapterError) return { ok: false, detail: e.message };
      throw e;
    }
  });
}