// REQ-2026-1764：操作审计统一落库服务（设计 docs/design/2026-12-27-req-2026-1764-operation-audit.md）。
// 分层：routes → services → db；本服务是 audit_log 的唯一写入出口（append-only：全仓仅 INSERT，
// 无 UPDATE/DELETE 路径、无清理任务）与读端点查询出口。
// 敏感值红线（设计 D3）：detail 只允许白名单标量元数据；写入前敏感键防御过滤（纵深防御，不替代白名单）；
// 绝不读取/落库请求体原文、密码（含哈希）、密钥/令牌明文或密文、Authorization 头。
import type { FastifyRequest } from 'fastify';
import { exec, query, queryOne } from '../db/pool';

/* ---------- 操作者（设计 D4：user / system / webhook 三态可区分） ---------- */

export type AuditActor =
  | { kind: 'user'; id: number; username: string }
  | { kind: 'system'; reason?: string }
  | { kind: 'webhook'; source: string };

/** 会话用户 → AuditActor（路由侧便捷构造） */
export function userActor(user: { id: number; username: string }): AuditActor {
  return { kind: 'user', id: user.id, username: user.username };
}

/** 事件 payload.operator 归一形状（additive：旧消费方只读 id/username 不受影响，设计 D4 表） */
export function operatorPayload(actor: AuditActor): Record<string, unknown> {
  if (actor.kind === 'user') return { id: actor.id, username: actor.username, kind: 'user' };
  if (actor.kind === 'webhook') {
    return { id: null, username: 'webhook:' + actor.source, kind: 'webhook', source: actor.source };
  }
  return { id: null, username: '系统', kind: 'system', ...(actor.reason ? { reason: actor.reason } : {}) };
}

/** actor → audit_log 身份列（user_id/username/actor_kind；username 为操作时刻快照） */
function actorColumns(actor: AuditActor): { userId: number | null; username: string; actorKind: 'user' | 'system' | 'webhook' } {
  if (actor.kind === 'user') return { userId: actor.id, username: actor.username, actorKind: 'user' };
  if (actor.kind === 'webhook') return { userId: null, username: 'webhook:' + actor.source, actorKind: 'webhook' };
  return { userId: null, username: '系统', actorKind: 'system' };
}

/* ---------- 请求级语义标注（设计 D2：全局钩子兜底 + 显式标注补业务字段） ---------- */

export interface AuditAnnotation {
  action?: string;
  resourceType?: string;
  resourceId?: string;
  projectId?: number | null;
  detail?: Record<string, unknown>;
}

// WeakMap 键为请求对象：请求结束自然回收，无泄漏、无新定时器
const annotations = new WeakMap<FastifyRequest, AuditAnnotation>();

/** 路由层显式标注业务语义（后写覆盖先写同名字段；detail 浅合并） */
export function annotateAudit(req: FastifyRequest, patch: AuditAnnotation): void {
  const prev = annotations.get(req);
  annotations.set(req, {
    ...prev,
    ...patch,
    detail: { ...(prev?.detail ?? {}), ...(patch.detail ?? {}) },
  });
}

/** 钩子取走标注（取后即删，一请求恰一条审计行） */
export function takeAuditAnnotation(req: FastifyRequest): AuditAnnotation | undefined {
  const a = annotations.get(req);
  annotations.delete(req);
  return a;
}

/* ---------- 客户端身份采集（senderAddr 先例：requirement-webhooks.ts L16-19 同口径） ---------- */

/** 真实客户端 IP：X-Forwarded-For 首个非空值（反代场景），回退 socket 地址 */
export function clientIp(req: FastifyRequest): string {
  const fwd = String(req.headers['x-forwarded-for'] ?? '');
  return (fwd.split(',')[0].trim() || req.ip || '').slice(0, 64);
}

/** User-Agent（截断 512，与列宽一致） */
export function clientUa(req: FastifyRequest): string {
  return String(req.headers['user-agent'] ?? '').slice(0, 512);
}

/* ---------- 敏感键防御过滤（设计 D3 配套防线） ---------- */

const SENSITIVE_KEY = /password|passwd|secret|token|cipher|credential|authorization|apikey|api_key|privatekey|private_key|accesskey|access_key/i;

// 白名单布尔标志例外（设计 §4.4 detail 白名单明列 passwordSet/passwordChanged）：
// 仅当键名精确等于标志名且值为布尔时保留——同名携带字符串值仍按敏感键替换（宁严勿松）
const SAFE_BOOL_FLAGS = new Set(['passwordSet', 'passwordChanged']);

/** 递归剔除敏感键（值替换 '[redacted]' 不留原值）；深度上限 6 防环/防失控 */
export function sanitizeAuditDetail(detail: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (depth > 6 || !detail || typeof detail !== 'object') return out;
  for (const [k, v] of Object.entries(detail)) {
    if (SAFE_BOOL_FLAGS.has(k) && typeof v === 'boolean') { out[k] = v; continue; }
    if (SENSITIVE_KEY.test(k)) { out[k] = '[redacted]'; continue; }
    if (Array.isArray(v)) {
      out[k] = v.map(item => (item && typeof item === 'object' ? sanitizeAuditDetail(item as Record<string, unknown>, depth + 1) : item));
    } else if (v && typeof v === 'object') {
      out[k] = sanitizeAuditDetail(v as Record<string, unknown>, depth + 1);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/* ---------- 写入（append-only 唯一出口） ---------- */

export interface WriteAuditInput {
  userId?: number | null;
  username?: string;
  actorKind?: 'user' | 'system' | 'webhook';
  action: string;
  resourceType?: string;
  resourceId?: string;
  projectId?: number | null;
  detail?: Record<string, unknown>;
  ip?: string;
  ua?: string;
  result?: 'success' | 'failure';
}

/** 直写一条审计（INSERT only）。调用方决定失败语义：钩子/登录/系统收敛用 best-effort 包装。
 *  REQ-2026-1764 DEF-2（v3）：FK 违例（23503，目标项目/用户已在同一请求内被删除——如 project.delete
 *  自身审计行、自删用户同类边界）降级重写 user_id/project_id=NULL（username 快照保留，审计行不丢失）；
 *  其余错误原样上抛由调用侧 best-effort 处置。 */
export async function writeAudit(input: WriteAuditInput): Promise<void> {
  const params = [
    input.userId ?? null,
    (input.username ?? '').slice(0, 64),
    input.actorKind ?? 'user',
    input.action.slice(0, 64),
    (input.resourceType ?? '').slice(0, 32),
    (input.resourceId ?? '').slice(0, 64),
    input.projectId ?? null,
    JSON.stringify(sanitizeAuditDetail(input.detail ?? {})),
    (input.ip ?? '').slice(0, 64),
    (input.ua ?? '').slice(0, 512),
    input.result ?? 'success',
  ];
  const sql = 'INSERT INTO audit_log (user_id, username, actor_kind, action, resource_type, resource_id, project_id, detail, ip, ua, result) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11)';
  try {
    await exec(sql, params);
  } catch (e) {
    if ((e as { code?: string }).code === '23503') {
      // 外键目标已不存在：身份列降级 NULL 重写（append-only 语义不变，仍为 INSERT）
      const fallback = [...params];
      fallback[0] = null; // user_id
      fallback[6] = null; // project_id
      await exec(sql, fallback);
      return;
    }
    throw e;
  }
}

/** best-effort 写入：失败仅 warn 通用中文（不含请求内容/凭证），不阻断业务（设计 D2/D5） */
export async function writeAuditBestEffort(input: WriteAuditInput): Promise<void> {
  try {
    await writeAudit(input);
  } catch (e) {
    console.warn('[audit] 审计写入失败（不影响业务）：' + String((e as Error)?.message ?? e).slice(0, 200));
  }
}

/** 按 AuditActor 写一条系统/外部来源审计（服务层显式挂点：webhook 创建、自动派发、完成收敛等） */
export async function writeActorAuditBestEffort(
  actor: AuditActor,
  fields: Omit<WriteAuditInput, 'userId' | 'username' | 'actorKind'>,
): Promise<void> {
  const cols = actorColumns(actor);
  await writeAuditBestEffort({ ...cols, ...fields });
}

/* ---------- 读端点查询（设计 §4.1/§4.2：筛选 + 分页，ORDER BY id DESC） ---------- */

export interface AuditLogFilter {
  page: number;
  pageSize: number;
  userId?: number;
  username?: string;
  action?: string;
  resourceType?: string;
  resourceId?: string;
  projectId?: number;
  actorKind?: 'user' | 'system' | 'webhook';
  result?: 'success' | 'failure';
  from?: Date;
  to?: Date;
}

export interface AuditLogDto {
  id: number;
  userId: number | null;
  username: string;
  actorKind: string;
  action: string;
  resourceType: string;
  resourceId: string;
  projectId: number | null;
  detail: Record<string, unknown>;
  ip: string;
  ua: string;
  result: string;
  createdAt: string;
}

interface AuditRow {
  id: number; user_id: number | null; username: string; actor_kind: string; action: string;
  resource_type: string; resource_id: string; project_id: number | null;
  detail: Record<string, unknown>; ip: string; ua: string; result: string; created_at: string;
}

function toDto(r: AuditRow): AuditLogDto {
  return {
    id: Number(r.id),
    userId: r.user_id != null ? Number(r.user_id) : null,
    username: r.username,
    actorKind: r.actor_kind,
    action: r.action,
    resourceType: r.resource_type,
    resourceId: r.resource_id,
    projectId: r.project_id != null ? Number(r.project_id) : null,
    detail: r.detail ?? {},
    ip: r.ip,
    ua: r.ua,
    result: r.result,
    createdAt: new Date(r.created_at).toISOString(),
  };
}

const AUDIT_COLS = 'id, user_id, username, actor_kind, action, resource_type, resource_id, project_id, detail, ip, ua, result, created_at';

/** 筛选 WHERE 构造（$N 占位符；items 与 total 同一条件）。导出供回归单测钉住时间边界口径。
 *  REQ-2026-1764 DEF-1（v3）：from/to 为**毫秒精度闭区间**——DTO createdAt 序列化为 ISO 毫秒，
 *  而 PG timestamptz 存微秒；to 边界用 `created_at < to + 1ms` 含 to 所在整毫秒，
 *  保证 from=to=DTO.createdAt 时命中本行（微秒尾数不漏）；from 用 >= 原值（毫秒对齐天然含边界）。 */
export function buildAuditWhere(f: AuditLogFilter): { sql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const add = (sql: string, v: unknown) => { params.push(v); clauses.push(sql.replace('?', '$' + params.length)); };
  if (f.userId != null) add('user_id = ?', f.userId);
  if (f.username) add('username = ?', f.username);
  if (f.action) add('action = ?', f.action);
  if (f.resourceType) add('resource_type = ?', f.resourceType);
  if (f.resourceId) add('resource_id = ?', f.resourceId);
  if (f.projectId != null) add('project_id = ?', f.projectId);
  if (f.actorKind) add('actor_kind = ?', f.actorKind);
  if (f.result) add('result = ?', f.result);
  if (f.from) add('created_at >= ?', f.from.toISOString());
  if (f.to) add("created_at < ?::timestamptz + interval '1 millisecond'", f.to.toISOString());
  return { sql: clauses.length ? ' WHERE ' + clauses.join(' AND ') : '', params };
}

export async function listAuditLogs(f: AuditLogFilter): Promise<{ items: AuditLogDto[]; total: number; page: number; pageSize: number }> {
  const { sql: where, params } = buildAuditWhere(f);
  const totalRow = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM audit_log' + where, params);
  const rows = await query<AuditRow>(
    `SELECT ${AUDIT_COLS} FROM audit_log` + where + ' ORDER BY id DESC LIMIT $' + (params.length + 1) + ' OFFSET $' + (params.length + 2),
    [...params, f.pageSize, (f.page - 1) * f.pageSize]);
  return { items: rows.map(toDto), total: Number(totalRow?.n ?? 0), page: f.page, pageSize: f.pageSize };
}