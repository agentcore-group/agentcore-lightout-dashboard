import { CipherEnvelope, maskHint, openSecret, sealSecret } from '../crypto/secret-box';
import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';

/**
 * 平台级「生成模型」凭证（HD-TEAMGEN-002 §8 决策④）：系统配置页配置，对话式创建助手直连 LLM 用。
 * endpoint/protocol/modelName 为非密钥明文存 app_setting；apiKey 走 secret-box AES-256-GCM 信封，
 * DTO 仅掩码；空 apiKey 更新 = 保留已存凭证。模式对齐 aliyun-credential-service。
 */

const SETTING_KEY = 'generation_model';

export interface GenerationModelConfig {
  endpoint: string;
  protocol: 'openai' | 'anthropic';
  apiKey: string;
  modelName: string;
}

export interface GenerationModelDto {
  configured: boolean;
  endpoint: string | null;
  protocol: string | null;
  modelName: string | null;
  apiKeyHint: string | null;
  updatedAt: string | null;
}

interface StoredValue {
  secretCipher?: CipherEnvelope;
  secretHint?: string;
  endpoint?: string;
  protocol?: string;
  modelName?: string;
}

function validate(cfg: { endpoint: string; protocol: string; modelName: string }): void {
  let url: URL;
  try { url = new URL(cfg.endpoint); } catch { throw new AdapterError('端点必须是合法 URL（如 https://dashscope.aliyuncs.com/compatible-mode/v1）'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AdapterError('端点仅支持 http(s)，不得内嵌账号/查询串');
  if (!['openai', 'anthropic'].includes(cfg.protocol)) throw new AdapterError('协议仅支持 openai / anthropic');
  if (!cfg.modelName.trim()) throw new AdapterError('请填写模型名');
}

export async function getGenerationModel(): Promise<GenerationModelDto> {
  const row = await queryOne<{ value: StoredValue; updated_at: string }>('SELECT value, updated_at FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const v = row?.value ?? {};
  return {
    configured: !!v.secretCipher,
    endpoint: v.endpoint ?? null,
    protocol: v.protocol ?? null,
    modelName: v.modelName ?? null,
    apiKeyHint: v.secretHint ?? null,
    updatedAt: row?.updated_at ? new Date(row.updated_at).toISOString() : null,
  };
}

/** 保存：apiKey 留空且已有存储 = 保留旧 Key 只更新非密钥字段 */
export async function saveGenerationModel(input: { endpoint: string; protocol: 'openai' | 'anthropic'; apiKey?: string; modelName: string }): Promise<void> {
  validate(input);
  const row = await queryOne<{ value: StoredValue }>('SELECT value FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const old = row?.value ?? {};
  const apiKey = input.apiKey?.trim() || '';
  if (!apiKey && !old.secretCipher) throw new AdapterError('首次配置必须填写 API Key');
  const value: StoredValue = {
    endpoint: input.endpoint.trim(), protocol: input.protocol, modelName: input.modelName.trim(),
    secretCipher: apiKey ? sealSecret(apiKey) : old.secretCipher,
    secretHint: apiKey ? maskHint(apiKey) : old.secretHint,
  };
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [SETTING_KEY, JSON.stringify(value)]);
}

export async function clearGenerationModel(): Promise<void> {
  await query('DELETE FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
}

/** 解密（仅服务端调用 LLM 用；绝不外传/打日志） */
export async function openGenerationModel(): Promise<GenerationModelConfig | null> {
  const row = await queryOne<{ value: StoredValue }>('SELECT value FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const v = row?.value;
  if (!v?.secretCipher || !v.endpoint || !v.modelName) return null;
  try {
    return { endpoint: v.endpoint, protocol: v.protocol === 'anthropic' ? 'anthropic' : 'openai', apiKey: openSecret(v.secretCipher), modelName: v.modelName };
  } catch {
    throw new AdapterError('生成模型凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 生成模型」重新保存 API Key');
  }
}
