import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import type { ScryptOptions } from 'node:crypto';

// scrypt 参数（N=2^14, r=8, p=1）；keylen=64 字节
const DEFAULT_OPTS: ScryptOptions = { N: 16384, r: 8, p: 1 };
const KEYLEN = 64;

/** scrypt 异步封装（避免同步阻塞事件循环） */
function scryptAsync(password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, keylen, opts, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * 密码哈希：格式 `scrypt:N:r:p:saltHex:derivedHex`。
 * 用 Node 内置 scrypt（带盐），避免明文/可逆存储。
 */
export async function hashPassword(plain: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await scryptAsync(plain, salt, KEYLEN, DEFAULT_OPTS);
  return `scrypt:${DEFAULT_OPTS.N}:${DEFAULT_OPTS.r}:${DEFAULT_OPTS.p}:${salt.toString('hex')}:${derived.toString('hex')}`;
}

/** 校验密码（timingSafeEqual 防时序攻击） */
export async function verifyPassword(plain: string, stored: string): Promise<boolean> {
  const parts = (stored || '').split(':');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const n = Number(parts[1]), r = Number(parts[2]), p = Number(parts[3]);
  const salt = Buffer.from(parts[4], 'hex');
  const expected = Buffer.from(parts[5], 'hex');
  if (!n || !r || !p || salt.length === 0 || expected.length === 0) return false;
  let derived: Buffer;
  try {
    derived = await scryptAsync(plain, salt, expected.length, { N: n, r, p });
  } catch {
    return false;
  }
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

/** 随机会话令牌（32 字节 hex；仅把 SHA-256 摘要落库，防库泄露泄令牌） */
export function randomToken(): string {
  return randomBytes(32).toString('hex');
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}