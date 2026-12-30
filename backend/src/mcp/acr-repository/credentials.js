// 《mcp-host-in-dashboard》D10：宿主内的阿里云凭证统一来自平台凭证服务——宿主在每次创建服务实例时，把解析好的凭证
// （AccessKey，或角色模式换取的 STS 临时三元组）经 env 注入，这里按显式凭证构造，不再依赖进程环境变量；
// 凭证轮换与 STS 续期在下次调用即生效。未注入时回落阿里云默认凭证链（独立部署形态的行为，见 mcp/createImageRepo/src/credentials.js）。
import { createHash } from 'node:crypto';

const credentialsModule = require('@alicloud/credentials');
const Credential = credentialsModule.default || credentialsModule;

let explicitCredential = null;
let defaultCredential = null;

/** 由 createMcpServer 在每次创建实例时调用：env 里有 ALIBABA_CLOUD_ACCESS_KEY_ID / _SECRET（可带 _SECURITY_TOKEN）即启用显式凭证 */
export function configureCredential(env = {}) {
  const accessKeyId = String(env.ALIBABA_CLOUD_ACCESS_KEY_ID || '').trim();
  const accessKeySecret = String(env.ALIBABA_CLOUD_ACCESS_KEY_SECRET || '').trim();
  const securityToken = String(env.ALIBABA_CLOUD_SECURITY_TOKEN || '').trim();
  explicitCredential = accessKeyId && accessKeySecret
    // 角色 AssumeRole 换取的是 STS 临时三元组（带 securityToken），对应 SDK 的 sts 凭证类型
    ? { type: securityToken ? 'sts' : 'access_key', accessKeyId, accessKeySecret, securityToken: securityToken || undefined }
    : null;
  return explicitCredential;
}

/** 当前使用的凭证：显式凭证每次新建（不缓存，凭证轮换后立即生效）；否则沿用默认凭证链的单例 */
export function getCredential() {
  if (explicitCredential) return new Credential(explicitCredential);
  if (!defaultCredential) defaultCredential = new Credential();
  return defaultCredential;
}

/** 凭证指纹（不含密钥内容）：AccessKey 标识 + STS 令牌的摘要，用于按凭证区分客户端缓存 */
export function credentialFingerprint() {
  if (!explicitCredential) return 'default';
  const tokenPart = explicitCredential.securityToken
    ? '.' + createHash('sha256').update(explicitCredential.securityToken).digest('hex').slice(0, 12)
    : '';
  return explicitCredential.accessKeyId + tokenPart;
}

function maskAccessKeyId(accessKeyId) {
  if (!accessKeyId) {
    return undefined;
  }
  if (accessKeyId.length <= 4) {
    return '****';
  }
  return `***${accessKeyId.slice(-4)}`;
}

export async function describeCredential() {
  const credential = await getCredential().getCredential();
  return {
    type: credential.type,
    providerName: credential.providerName,
    accessKeyId: maskAccessKeyId(credential.accessKeyId),
    hasSecurityToken: Boolean(credential.securityToken),
  };
}
