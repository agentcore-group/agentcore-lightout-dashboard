import { config } from '../config';
import { hashPassword, randomToken, sha256Hex, verifyPassword } from '../crypto/password';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { writeAuditBestEffort } from './audit-service'; // REQ-2026-1764：登录成功/失败留痕（设计 D5）

/* ---------- 用户与登录会话 ----------
 * app_user 存平台账号（用户名唯一、scrypt 密码哈希）；user_session 存登录会话（仅落 SHA-256 令牌摘要）。
 * 首启动若无用户，ensureDefaultUser 播种一个管理员（账号/密码见 env 配置）。
 */

export type UserRole = 'admin' | 'member';
export type UserStatus = 'active' | 'disabled';

export interface UserDto {
  id: number;
  username: string;
  displayName: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  createdAt: string;
  updatedAt: string;
}

interface UserRow {
  id: number;
  username: string;
  display_name: string;
  email: string;
  role: string;
  status: string;
  password_hash: string;
  created_at: string;
  updated_at: string;
}

function toDto(r: UserRow): UserDto {
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name ?? '',
    email: r.email ?? '',
    role: (r.role === 'admin' ? 'admin' : 'member') as UserRole,
    status: (r.status === 'disabled' ? 'disabled' : 'active') as UserStatus,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

const USER_COLS = 'id, username, display_name, email, role, status, password_hash, created_at, updated_at';

async function findUserByUsername(username: string): Promise<UserRow | undefined> {
  return queryOne<UserRow>(
    `SELECT ${USER_COLS} FROM app_user WHERE LOWER(username) = LOWER($1)`, [username.trim()]);
}

async function findUserById(id: number): Promise<UserRow | undefined> {
  return queryOne<UserRow>(`SELECT ${USER_COLS} FROM app_user WHERE id = $1`, [id]);
}

async function assertUsernameAvailable(username: string): Promise<void> {
  const row = await queryOne<{ n: number }>(
    'SELECT COUNT(*) AS n FROM app_user WHERE LOWER(username) = LOWER($1)', [username.trim()]);
  if ((row?.n ?? 0) > 0) throw new AdapterError(`用户名「${username.trim()}」已被使用`);
}

async function countActiveAdmins(): Promise<number> {
  const row = await queryOne<{ n: number }>(
    "SELECT COUNT(*) AS n FROM app_user WHERE role = 'admin' AND status = 'active'");
  return row?.n ?? 0;
}

/* ---------- 登录会话 ---------- */

async function createSession(userId: number): Promise<string> {
  const token = randomToken();
  await query(
    "INSERT INTO user_session (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + INTERVAL '7 days')",
    [sha256Hex(token), userId]);
  return token;
}

/** 令牌 → 用户（会话过期或账号禁用均返回 null）。
 *  REQ-2026-1743 P1-B：每请求过期清理 DELETE 移出本函数（读路径写放大消除）——
 *  鉴权不变：expires_at > NOW() 判定保留（过期会话仍被拒）；过期行清理改低频后台任务
 *  （startSessionCleanupLoop，index.ts 启动挂载）；deleteSession 登出语义逐字保留。 */
export async function getUserByToken(token: string): Promise<UserDto | null> {
  if (!token) return null;
  const hash = sha256Hex(token);
  const row = await queryOne<UserRow>(
    `SELECT u.id, u.username, u.display_name, u.email, u.role, u.status, u.password_hash, u.created_at, u.updated_at
     FROM user_session s JOIN app_user u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW() AND s.revoked_at IS NULL`, [hash]);
  if (!row) return null;
  if (row.status === 'disabled') return null;
  return toDto(row);
}

export async function deleteSession(token: string): Promise<void> {
  if (!token) return;
  // REQ-2026-1764（设计 D5）：登出只标 revoked_at 不删行（守卫 UPDATE 幂等：重复登出 0 行）；
  // 已登出令牌经 getUserByToken 的 revoked_at IS NULL 过滤立即失效。
  // 本表无 updated_at 列（会话行除 revoked 标记外永不改写）；登录/登出历史永久事实在 audit_log。
  await exec('UPDATE user_session SET revoked_at = NOW() WHERE token_hash = $1 AND revoked_at IS NULL', [sha256Hex(token)]);
}

/** REQ-2026-1743 P1-B：过期会话清理（低频后台任务用；幂等 DELETE，多进程并发执行天然安全，
 *  不引入选主——与 1734~1738 多副本工作不重复）。返回清理行数。 */
export async function deleteExpiredSessions(): Promise<number> {
  return await exec('DELETE FROM user_session WHERE expires_at <= NOW()');
}

/** REQ-2026-1743 P1-B：过期会话低频清理循环（index.ts 启动挂载）。
 *  HD_SESSION_CLEANUP_INTERVAL_MS（缺省 300000=5min，读时取值于启动；=0 → 不启动，回退档：
 *  过期会话仍被鉴权拒绝，仅不再后台清理——与改前「每请求顺带清理」的差别仅是清理频率）。
 *  best-effort：单轮失败 warn 不抛（下一轮自愈）；unref 不阻塞进程退出。返回停止函数（测试/停机用）。 */
export function startSessionCleanupLoop(): () => void {
  const v = Number(process.env.HD_SESSION_CLEANUP_INTERVAL_MS);
  const intervalMs = Number.isFinite(v) && v >= 0 ? Math.floor(v) : 300_000;
  if (intervalMs <= 0) return () => undefined;
  const timer = setInterval(() => {
    deleteExpiredSessions()
      .then(n => { if (n > 0) console.log('[session-cleanup] 清理过期会话 %d 条', n); })
      .catch(e => console.warn('[session-cleanup] 清理失败（下一轮自愈）：', e instanceof Error ? e.message : e));
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/* ---------- 登录（注册已取消：用户一律由 admin 创建，见 createUser） ---------- */

export async function loginUser(username: string, password: string, ctx?: { ip?: string; ua?: string }): Promise<{ user: UserDto; token: string }> {
  // REQ-2026-1764（设计 D5）：登录成功/失败留痕（含 IP/UA）；失败只记尝试用户名与原因枚举，
  // 密码永不进入任何审计路径（D3 红线）；审计 best-effort 不阻断登录。
  const attemptName = username.trim().slice(0, 64);
  const row = await findUserByUsername(username);
  if (!row || !(await verifyPassword(password, row.password_hash))) {
    await writeAuditBestEffort({
      userId: row?.id ?? null, username: attemptName, actorKind: 'user',
      action: 'auth.login.failure', resourceType: 'user', resourceId: attemptName,
      detail: { reason: 'bad_credentials' }, ip: ctx?.ip ?? '', ua: ctx?.ua ?? '', result: 'failure',
    });
    throw new AdapterError('用户名或密码错误');
  }
  if (row.status === 'disabled') {
    await writeAuditBestEffort({
      userId: row.id, username: row.username, actorKind: 'user',
      action: 'auth.login.failure', resourceType: 'user', resourceId: String(row.id),
      detail: { reason: 'disabled' }, ip: ctx?.ip ?? '', ua: ctx?.ua ?? '', result: 'failure',
    });
    throw new AdapterError('该账号已被禁用，请联系管理员');
  }
  const token = await createSession(row.id);
  await writeAuditBestEffort({
    userId: row.id, username: row.username, actorKind: 'user',
    action: 'auth.login.success', resourceType: 'user', resourceId: String(row.id),
    detail: {}, ip: ctx?.ip ?? '', ua: ctx?.ua ?? '', result: 'success',
  });
  return { user: toDto(row), token };
}

/* ---------- 用户管理 ---------- */

export interface CreateUserInput {
  username: string;
  password: string;
  displayName: string;
  email: string;
  role: UserRole;
  status: UserStatus;
}

export async function createUser(input: CreateUserInput): Promise<UserDto> {
  await assertUsernameAvailable(input.username);
  const hash = await hashPassword(input.password);
  const row = await queryOne<{ id: number }>(
    'INSERT INTO app_user (username, display_name, email, role, status, password_hash) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
    [input.username.trim(), input.displayName.trim(), input.email.trim(), input.role, input.status, hash]);
  if (!row?.id) throw new AdapterError('用户创建失败');
  return getUserById(row.id);
}

export interface UpdateUserInput {
  displayName?: string;
  email?: string;
  role?: UserRole;
  status?: UserStatus;
  /** 提供非空值 = 修改密码 */
  password?: string;
}

export async function updateUser(id: number, input: UpdateUserInput): Promise<UserDto> {
  const existing = await getUserById(id);
  const wouldRemoveAdmin = existing.role === 'admin'
    && ((input.role !== undefined && input.role !== 'admin')
      || (input.status !== undefined && input.status !== 'active'));
  if (wouldRemoveAdmin && (await countActiveAdmins()) <= 1) {
    throw new AdapterError('不能移除最后一个管理员');
  }

  const fields: string[] = [];
  const params: unknown[] = [];
  if (input.displayName !== undefined) { params.push(input.displayName.trim()); fields.push(`display_name = $${params.length}`); }
  if (input.email !== undefined) { params.push(input.email.trim()); fields.push(`email = $${params.length}`); }
  if (input.role !== undefined) { params.push(input.role); fields.push(`role = $${params.length}`); }
  if (input.status !== undefined) { params.push(input.status); fields.push(`status = $${params.length}`); }
  if (input.password) {
    const hash = await hashPassword(input.password);
    params.push(hash); fields.push(`password_hash = $${params.length}`);
  }
  if (!fields.length) return existing;
  fields.push('updated_at = NOW()');
  params.push(id);
  const affected = await exec(`UPDATE app_user SET ${fields.join(', ')} WHERE id = $${params.length}`, params);
  if (affected === 0) throw new AdapterError(`用户不存在：${id}`);
  return getUserById(id);
}

export async function deleteUser(id: number, currentUserId: number): Promise<void> {
  const target = await getUserById(id);
  if (target.id === currentUserId) throw new AdapterError('不能删除当前登录账号');
  if (target.role === 'admin' && (await countActiveAdmins()) <= 1) {
    throw new AdapterError('不能删除最后一个管理员账号');
  }
  await exec('DELETE FROM app_user WHERE id = $1', [id]);
}

export async function getUserById(id: number): Promise<UserDto> {
  const row = await findUserById(id);
  if (!row) throw new AdapterError(`用户不存在：${id}`);
  return toDto(row);
}

export async function listUsers(): Promise<UserDto[]> {
  const rows = await query<UserRow>(`SELECT ${USER_COLS} FROM app_user ORDER BY id`);
  return rows.map(toDto);
}

const DEFAULT_ADMIN_EMAIL = 'admin@lightout.tech';
const LEGACY_ADMIN_EMAIL = 'admin@heideng.tech';

/* ---------- 首启动播种管理员 + 引导管理员密码自愈（env 为事实源） ----------
 * 引导管理员 = ADMIN_USERNAME（默认 admin）对应账号：每次启动把其密码对齐 ADMIN_PASSWORD——
 * 已存在且哈希不符则更新（密钥轮换残留 / UI 改密都会被重置）；不存在则照旧播种（仅空表时创建）。
 * 仅迁移引导管理员的旧默认邮箱，保留自定义邮箱和其他账号；日志中文、绝不打印密码值。 */
export async function ensureDefaultUser(): Promise<void> {
  const row = await findUserByUsername(config.adminUsername);
  if (!row) {
    // 不存在：照旧播种——仅空表时创建；表非空时不复活已删除账号，仅中文警告
    const n = await queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM app_user');
    if ((n?.n ?? 0) > 0) {
      console.warn(`[user] 引导管理员「${config.adminUsername}」缺失且用户表非空：跳过播种（不复活已删除账号）`);
      return;
    }
    const hash = await hashPassword(config.adminPassword);
    await query(
      'INSERT INTO app_user (username, display_name, email, role, status, password_hash) VALUES ($1, $2, $3, $4, $5, $6)',
      [config.adminUsername, '平台管理员', DEFAULT_ADMIN_EMAIL, 'admin', 'active', hash]);
    return;
  }
  // 在密码校验提前返回前迁移，写入时再次核对，避免覆盖并发保存的邮箱。
  if (row.role === 'admin' && row.email === LEGACY_ADMIN_EMAIL) {
    await exec(
      "UPDATE app_user SET email = $1, updated_at = NOW() WHERE id = $2 AND role = 'admin' AND email = $3",
      [DEFAULT_ADMIN_EMAIL, row.id, LEGACY_ADMIN_EMAIL]);
  }
  if (await verifyPassword(config.adminPassword, row.password_hash)) return;
  const hash = await hashPassword(config.adminPassword);
  await exec('UPDATE app_user SET password_hash = $1, updated_at = NOW() WHERE id = $2', [hash, row.id]);
  console.log(`[user] 引导管理员「${row.username}」密码已按 ADMIN_PASSWORD 环境变量对齐（自愈）`);
}