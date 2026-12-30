import { CipherEnvelope, maskHint, openSecret, sealSecret } from '../crypto/secret-box';
import { query, queryOne } from '../db/pool';
import {
  AliyunCredentialType,
  AliyunCredentials,
  DEFAULT_DURATION_SECONDS,
  DEFAULT_SESSION_NAME,
  normalizeAliyunCredentials,
  validateAliyunCredentials,
} from '../adapters/aliyun-common';
import { AdapterError } from '../domain/ports';
// REQ-2026-1743 P1-C：凭证变更失效钩子注册表（断 credential-service↔cred-context 环，precheck §7.1 候选6）。
// 缓存侧（cred-context）模块加载时注册 invalidateAliyunCredContext；未注册 = 缓存模块未加载 = 无缓存可失效
//（no-op 语义正确）。save/clear 成功后经 notifyCredChange 通知，行为与改前直调逐字等价。
type CredChangeHook = () => void;
const credChangeHooks: CredChangeHook[] = [];
export function registerAliyunCredChangeHook(fn: CredChangeHook): void { credChangeHooks.push(fn); }
function notifyCredChange(): void { for (const h of credChangeHooks) h(); }

/** 平台级设置键：阿里云共享凭证（与 providers / webhook_secrets 同存 app_setting） */
const SETTING_KEY = 'aliyun_credentials';

export { AliyunCredentials };

/** 对前端返回的凭证状态（永不返回密文/明文密钥，仅掩码与公开标识；REQ-2026-1535 增 credentialType/roleArn） */
export interface AliyunCredentialDto {
  configured: boolean;
  accessKeyHint: string | null;
  updatedAt: string | null;
  /** 凭证类型：元数据 ?? 'ak'（旧数据免解密按 ak 兼容） */
  credentialType: AliyunCredentialType;
  /** RoleArn（标识非密钥，明文回显）：ak 模式 / 旧数据 = null */
  roleArn: string | null;
}

/** app_setting.value 的 JSON 形态：密文信封 + 掩码提示 + 明文元数据（credentialType/roleArn 为公开标识，
 *  非密钥，供 DTO 免解密回显；accessKeyId/accessKeySecret 仍一并加密，不落明文）。零 DDL（JSONB 内扩展）。 */
interface StoredValue {
  secretCipher?: CipherEnvelope;
  secretHint?: string;
  /** 明文元数据：旧数据缺失 → 按 'ak' / null 兼容，无需解密 */
  credentialType?: AliyunCredentialType;
  roleArn?: string | null;
}

/** PUT/TEST 载荷形状（zod 解析后；credentialType 经 .default('ak') 恒有值，旧载荷完全兼容） */
export interface AliyunCredentialInput {
  credentialType: AliyunCredentialType;
  accessKeyId?: string;
  accessKeySecret?: string;
  roleArn?: string;
  sessionName?: string;
  durationSeconds?: number;
}

export function buildAliyunHint(secrets: AliyunCredentials): string {
  return 'accessKeyId=' + maskHint(secrets.accessKeyId);
}

export async function getAliyunCredential(): Promise<AliyunCredentialDto> {
  const row = await queryOne<{ value: StoredValue; updated_at: string | Date | null }>(
    'SELECT value, updated_at FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const v = row?.value ?? {};
  return {
    configured: !!v.secretCipher,
    accessKeyHint: v.secretHint ?? null,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
    credentialType: v.credentialType ?? 'ak',
    roleArn: v.roleArn ?? null,
  };
}

/** 合并规则（PUT 与 TEST 共用，设计 §4.3）：双空=保留已存（无已存→422）；单填→validate 抛 422 成对；
 *  roleArn/sessionName/durationSeconds 留空继承已存/缺省。合并结果经规范化，供落库或探活。 */
export async function mergeAliyunCredentialInput(input: AliyunCredentialInput): Promise<Required<AliyunCredentials>> {
  const stored = await openAliyunCredential();   // 不可解密时其既有 422 文案直接透传
  const akProvided = !!(input.accessKeyId ?? '').trim();
  const skProvided = !!(input.accessKeySecret ?? '');
  let accessKeyId: string;
  let accessKeySecret: string;
  if (akProvided || skProvided) {
    // 成对更换；单填时保留空值交由 validateAliyunCredentials 统一抛 422 成对文案
    accessKeyId = (input.accessKeyId ?? '').trim();
    accessKeySecret = input.accessKeySecret ?? '';
  } else {
    if (!stored) throw new AdapterError('请填写 AccessKey ID 与 AccessKey Secret');
    accessKeyId = stored.accessKeyId;
    accessKeySecret = stored.accessKeySecret;
  }
  const credentialType = input.credentialType;
  let roleArn = '';
  let sessionName = '';
  let durationSeconds = 0;
  if (credentialType === 'ramRole') {
    // 仅继承已存 ramRole 的元数据（ak 规范化后 durationSeconds=0/sessionName='' 不参与继承）
    const storedRam = stored?.credentialType === 'ramRole' ? stored : null;
    const roleArnInput = (input.roleArn ?? '').trim();
    // payload 非空 → 用 payload；否则继承已存 ramRole 的 roleArn；两者皆无 → validate 抛 422 必填
    roleArn = roleArnInput || storedRam?.roleArn || '';
    sessionName = (input.sessionName ?? '').trim() || storedRam?.sessionName || DEFAULT_SESSION_NAME;
    durationSeconds = input.durationSeconds ?? storedRam?.durationSeconds ?? DEFAULT_DURATION_SECONDS;
  }
  return normalizeAliyunCredentials({ accessKeyId, accessKeySecret, credentialType, roleArn, sessionName, durationSeconds });
}

/** 保存（加密落库）：仅本地格式校验，不探活；供向导「测试并保存」在探活通过后调用。
 *  成功后立即失效统一凭证上下文缓存（设计 §6.2）。 */
export async function saveAliyunCredential(secrets: AliyunCredentials): Promise<void> {
  const cred = normalizeAliyunCredentials(secrets);
  validateAliyunCredentials(cred);
  // ak 模式落库 JSON 与旧形态一致（不带 roleArn/sessionName/durationSeconds）；ramRole 四字段齐全
  const plain: AliyunCredentials = cred.credentialType === 'ramRole'
    ? {
      accessKeyId: cred.accessKeyId, accessKeySecret: cred.accessKeySecret,
      credentialType: 'ramRole', roleArn: cred.roleArn,
      sessionName: cred.sessionName, durationSeconds: cred.durationSeconds,
    }
    : { accessKeyId: cred.accessKeyId, accessKeySecret: cred.accessKeySecret, credentialType: 'ak' };
  const cipher = sealSecret(JSON.stringify(plain));
  await query(
    `INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW())
     ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
    [SETTING_KEY, JSON.stringify({
      secretCipher: cipher,
      secretHint: buildAliyunHint(cred),
      credentialType: cred.credentialType,
      roleArn: cred.credentialType === 'ramRole' ? cred.roleArn : null,
    })]);
  notifyCredChange();
}

/** 清除已保存凭证（成功后立即失效统一凭证上下文缓存） */
export async function clearAliyunCredential(): Promise<void> {
  await query('DELETE FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  notifyCredChange();
}

/** 解密已存凭证（仅供服务端后续调用阿里云 API 复用；绝不外传、绝不打日志）。
 *  返回规范化形态：旧密文无类型字段 → credentialType='ak'（存量兼容，设计 §9 C1）。 */
export async function openAliyunCredential(): Promise<AliyunCredentials | null> {
  const row = await queryOne<{ value: StoredValue }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  if (!row?.value?.secretCipher) return null;
  try {
    return normalizeAliyunCredentials(JSON.parse(openSecret(row.value.secretCipher)) as AliyunCredentials);
  } catch {
    // SECRET_MASTER_KEY 变更会导致旧密文无法解密：翻译成用户可操作的 422（对齐 sync-service 实例凭证范式），而非 500；
    // 不透出原生 crypto 错误细节，绝不含明文/密文
    throw new AdapterError('阿里云共享凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 阿里云凭证」重新保存 AK/SK');
  }
}