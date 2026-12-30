import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { getProject } from './project-service';
import { CipherEnvelope, maskHint, openSecret, sealSecret } from '../crypto/secret-box';
import { addProjectEvent } from './project-pause-service';
import type { UserDto } from './user-service';

/**
 * REQ-2026-1601：产线应用访问信息（每项目一条）——访问 URL + 登录名 + 初始密码（secret-box AES-256-GCM 信封落库）。
 * 契约：docs/design/2026-12-19-req-2026-1601-app-access.md（§2/§3）。
 * 密钥红线：DTO 只暴露 hasInitialPassword 布尔 + maskHint 掩码；明文仅 reveal 成功响应体一处暴露，
 * 绝不进日志/审计 payload/需求时间线（本服务对 requirement_event / event_log 零写入）。
 * 审计复用 project_event（append-only，仿 REQ-2026-1555 pause/resume 先例）；动态 feed 白名单零改动。
 */

export interface AppAccessDto {
  accessUrl: string;
  loginName: string;
  /** initial_password_cipher != null；绝不返回密文/明文 */
  hasInitialPassword: boolean;
  /** maskHint 掩码（前4后4，≤8字符→'****'）；无密码时 null */
  initialPasswordHint: string | null;
  /** 「密码已修改」清除时刻（ISO UTC）；未清除过 null */
  passwordClearedAt: string | null;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

interface AppAccessRow {
  project_id: number;
  access_url: string;
  login_name: string;
  initial_password_cipher: CipherEnvelope | null;
  initial_password_hint: string | null;
  password_cleared_at: string | null;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

function toDto(r: AppAccessRow): AppAccessDto {
  return {
    accessUrl: r.access_url,
    loginName: r.login_name,
    hasInitialPassword: !!r.initial_password_cipher,
    initialPasswordHint: r.initial_password_hint,
    passwordClearedAt: r.password_cleared_at ? new Date(r.password_cleared_at).toISOString() : null,
    updatedBy: r.updated_by,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function findRow(projectId: number): Promise<AppAccessRow | undefined> {
  return queryOne<AppAccessRow>('SELECT * FROM project_app_access WHERE project_id = $1', [projectId]);
}

/** 读掩码信息（viewer 级门禁在路由层）；未登记返回 null */
export async function getAppAccess(projectId: number): Promise<AppAccessDto | null> {
  await getProject(projectId);
  const r = await findRow(projectId);
  return r ? toDto(r) : null;
}

export interface PutAppAccessInput {
  accessUrl: string;
  loginName: string;
  /** 空串 = 保留已存凭证（AGENTS.md secrets 约定）；非空 = 登记新初始密码（清除标记复位） */
  initialPassword: string;
}

/** 登记/编辑（manager 级门禁在路由层）：UPSERT 显式 updated_at；审计 best-effort 不阻断业务写 */
export async function putAppAccess(projectId: number, user: UserDto, input: PutAppAccessInput): Promise<AppAccessDto> {
  await getProject(projectId);
  const cur = await findRow(projectId);
  // 密码「空 = 保留」：cipher/hint/clearedAt 沿用既有行；首次登记且未给密码 → 三者均 NULL
  let cipher: CipherEnvelope | null = cur?.initial_password_cipher ?? null;
  let hint: string | null = cur?.initial_password_hint ?? null;
  let clearedAt: string | null = cur?.password_cleared_at ?? null;
  const passwordSet = input.initialPassword !== '';
  if (passwordSet) {
    cipher = sealSecret(input.initialPassword);
    hint = maskHint(input.initialPassword);
    clearedAt = null; // 登记新初始密码 = 新登记语义（非恢复已清除的旧密码）
  }
  await exec(
    'INSERT INTO project_app_access ' +
    '(project_id, access_url, login_name, initial_password_cipher, initial_password_hint, password_cleared_at, updated_by) ' +
    'VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7) ' +
    'ON CONFLICT (project_id) DO UPDATE SET ' +
    'access_url = EXCLUDED.access_url, login_name = EXCLUDED.login_name, ' +
    'initial_password_cipher = EXCLUDED.initial_password_cipher, initial_password_hint = EXCLUDED.initial_password_hint, ' +
    'password_cleared_at = EXCLUDED.password_cleared_at, updated_by = EXCLUDED.updated_by, updated_at = NOW()',
    [projectId, input.accessUrl, input.loginName, cipher ? JSON.stringify(cipher) : null, hint, clearedAt, user.username]);
  // 审计（仅元数据，零凭证；URL/登录名非凭证可留痕）
  await addProjectEvent(projectId, 'app_access_saved', user.username, {
    accessUrl: input.accessUrl, loginName: input.loginName, passwordSet,
  }).catch(() => undefined);
  const r = await findRow(projectId);
  return toDto(r!);
}

/**
 * 明文查看（manager 级 + confirm 门禁在路由层；「DTO 只暴露 secretHint」约定的显式例外）。
 * 执行序冻结（设计 §3.4，fail-closed）：解密 → 审计先行（写失败不返回明文）→ 一次性返回。
 * 明文仅存在于返回响应体；全程禁止 log/console 明文，错误消息不得携带密码内容。
 */
export async function revealAppAccessPassword(projectId: number, user: UserDto): Promise<string> {
  await getProject(projectId);
  const r = await findRow(projectId);
  if (!r || !r.initial_password_cipher) throw new AdapterError('初始密码未登记或已清除，无法查看');
  let plain: string;
  try {
    plain = openSecret(r.initial_password_cipher);
  } catch {
    // 信封损坏/主密钥不匹配：通用错误，零密码内容
    throw new AdapterError('初始密码解密失败，请联系管理员检查密钥配置');
  }
  // 审计先行（fail-closed）：写入失败经全局错误映射返回，不返回明文
  await addProjectEvent(projectId, 'app_access_revealed', user.username, {});
  return plain;
}

/** 清除初始密码（manager 级 + confirm 门禁在路由层）：不可逆；URL/登录名保留；显式 updated_at */
export async function clearAppAccessPassword(projectId: number, user: UserDto): Promise<AppAccessDto> {
  await getProject(projectId);
  const r = await findRow(projectId);
  if (!r || !r.initial_password_cipher) throw new AdapterError('当前没有可清除的初始密码');
  await exec(
    'UPDATE project_app_access SET initial_password_cipher = NULL, initial_password_hint = NULL, ' +
    'password_cleared_at = NOW(), updated_by = $2, updated_at = NOW() WHERE project_id = $1',
    [projectId, user.username]);
  await addProjectEvent(projectId, 'app_access_cleared', user.username, {}).catch(() => undefined);
  const after = await findRow(projectId);
  return toDto(after!);
}

/** 审计 kind 白名单（服务层常量，不接受客户端传入；均 ≤24 字符，project_event.kind 容量内） */
export const APP_ACCESS_EVENT_KINDS = ['app_access_saved', 'app_access_revealed', 'app_access_cleared'] as const;

export interface AppAccessEventDto {
  id: number;
  kind: string;
  actorName: string;
  detail: Record<string, unknown>;
  createdAt: string;
}

/** 审计回读（manager 级门禁在路由层）：时间倒序；不入动态 feed（PROJECT_EVENT_KIND 白名单零改动） */
export async function listAppAccessEvents(projectId: number, limit: number): Promise<AppAccessEventDto[]> {
  await getProject(projectId);
  const rows = await query<{
    id: string; kind: string; actor_name: string; detail: Record<string, unknown>; created_at: string;
  }>(
    'SELECT id, kind, actor_name, detail, created_at FROM project_event ' +
    'WHERE project_id = $1 AND kind = ANY($2) ORDER BY id DESC LIMIT $3',
    [projectId, [...APP_ACCESS_EVENT_KINDS], limit]);
  return rows.map(r => ({
    id: Number(r.id),
    kind: r.kind,
    actorName: r.actor_name,
    detail: r.detail ?? {},
    createdAt: new Date(r.created_at).toISOString(),
  }));
}

/**
 * 上线非阻断提示信号（实现期偏差，TL 评审追认，契约见设计 §5.1 delta）：无访问信息行或 URL 为空 = 待补充登记。
 * 仅供 transition 路由 to==='done' 时 best-effort 附加（additive 可选字段；REQ-2026-1740 D2 改挂进入 done）；
 * 调用方 catch 后省略字段——状态机 / completed_at / 时间线零改动（设计 §5 硬边界）。
 */
export async function isAppAccessMissing(projectId: number): Promise<boolean> {
  const r = await queryOne<{ access_url: string }>(
    'SELECT access_url FROM project_app_access WHERE project_id = $1', [projectId]);
  return !r || !r.access_url;
}