import { z } from 'zod';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { sealSecret, openSecret, maskHint, type CipherEnvelope } from '../crypto/secret-box';

/**
 * REQ-2026-1693 内置 MCP 安装令牌登记（设计 docs/design/2026-12-22-req-2026-1693-dev-team-offline-zip.md §5.3）：
 * 黑灯单机栈自建 MCP（create-repo/heideng-inspect/heideng-team-admin/acr-repository/create-flow）的
 * Bearer 安装令牌由 quickstart 安装编排自动登记（写入路径①），系统配置页 admin 手工兜底（路径②）。
 * 值经 AES-256-GCM 信封落库；DTO 只暴露 name/hasToken/hint，绝不回值；provision 解密仅内存流转。
 */

/** 令牌名 = MCP 服务名（小写字母/数字/连字符，1–64） */
export const mcpTokenNameSchema = z.string().min(1).max(64).regex(/^[a-z0-9-]+$/, '令牌名仅支持小写字母、数字和连字符');
export const mcpTokenBody = z.object({ token: z.string().min(8, '安装令牌至少 8 个字符').max(512) });

interface TokenRow { name: string; token_cipher: CipherEnvelope; token_hint: string; updated_by: number | null; updated_at: string }

export interface McpTokenDto { name: string; hasToken: boolean; hint: string }

/** 登记/覆盖（upsert，显式 updated_at）；仅 admin（路由层门禁）。绝不回显明文/密文。
 *  userId 传 null 表示系统写入（MCP 宿主首次启动时自动生成令牌，见 mcp-host-service） */
export async function putMcpToken(name: string, token: string, userId: number | null): Promise<McpTokenDto> {
  const cipher = sealSecret(token);
  const hint = maskHint(token);
  await exec(
    `INSERT INTO platform_mcp_token (name, token_cipher, token_hint, updated_by, updated_at)
     VALUES ($1,$2::jsonb,$3,$4,NOW())
     ON CONFLICT (name) DO UPDATE SET token_cipher = EXCLUDED.token_cipher, token_hint = EXCLUDED.token_hint,
       updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [name, JSON.stringify(cipher), hint, userId],
  );
  return { name, hasToken: true, hint };
}

/** 列表（登录用户可读就绪状态；绝不回值） */
export async function listMcpTokens(): Promise<McpTokenDto[]> {
  const rows = await query<TokenRow>('SELECT name, token_hint FROM platform_mcp_token ORDER BY name');
  return rows.map(r => ({ name: r.name, hasToken: true, hint: r.token_hint }));
}

/** 就绪状态查询（预检用） */
export async function hasMcpToken(name: string): Promise<boolean> {
  const row = await queryOne<{ name: string }>('SELECT name FROM platform_mcp_token WHERE name = $1', [name]);
  return !!row;
}

/** 解密取安装令牌（仅 provision 内存使用；缺失 → 中文 AdapterError，预检已前置拦截） */
export async function getMcpTokenValue(name: string): Promise<string> {
  const row = await queryOne<TokenRow>('SELECT token_cipher FROM platform_mcp_token WHERE name = $1', [name]);
  if (!row) throw new AdapterError(`MCP「${name}」安装令牌未登记：请完成产线安装或在系统配置手工登记`);
  try {
    return openSecret(row.token_cipher);
  } catch {
    throw new AdapterError(`MCP「${name}」安装令牌无法解密（SECRET_MASTER_KEY 可能已变更）：请重新登记`);
  }
}