import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { config } from '../config';

const ALGO = 'aes-256-gcm';

function masterKey(): Buffer {
  const hex = config.secretMasterKeyHex;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('SECRET_MASTER_KEY 必须是 32 字节的 hex（64 字符），生成：openssl rand -hex 32');
  }
  return Buffer.from(hex, 'hex');
}

export interface CipherEnvelope { iv: string; tag: string; data: string; }

/** 加密明文凭证 → 信封 JSON（落库用） */
export function sealSecret(plain: string): CipherEnvelope {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, masterKey(), iv);
  const data = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') };
}

/** 解密信封 JSON → 明文凭证 */
export function openSecret(envelope: CipherEnvelope): string {
  const decipher = createDecipheriv(ALGO, masterKey(), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString('utf8');
}

/** 生成掩码提示：保留前 4 后 4，其余打码 */
export function maskHint(value: string): string {
  const v = value.trim();
  if (v.length <= 8) return '****';
  return v.slice(0, 4) + '****' + v.slice(-4);
}
