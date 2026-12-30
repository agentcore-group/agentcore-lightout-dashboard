/**
 * REQ-2026-1682（实施规格 §3.2/§4）：账号×项目个人视图偏好服务——复用 app_setting 键值表，零 DDL。
 * - 键 = reqview:u<userId>:p<projectId>（会话身份推导，构造性账号×项目双维隔离，AC3）。
 *   VARCHAR(32) 键长证明（规格 §4.1）：前缀 8 + u+INT 极值 11 + :p 2 + INT 极值 10 = 31 ≤ 32，全 INT 值域安全。
 *   先例同式：profile_settings:p<id>（project-profile-service getProfileSettings/setProfileSettings）。
 * - 值 = version=1 文档 { stalledDays, views[≤20] }；不存 activeView（选中态是会话/URL 状态，
 *   避免 plain 入口被持久化选中态劫持——REQ-2026-1527「plain 恒全量」锁定决策）。
 * - 写严格（PUT zod 权威校验，非法 400 中文 detail）、读宽松（GET 损坏/非法白名单回落，绝不 500 阻断列表，AC7）。
 * - 身份恒取会话（路由注入 userId），本服务不接受任何客户端传入的 userId 参数——他人偏好不可寻址。
 */
import { z } from 'zod';
import { query, queryOne } from '../db/pool';
import { STATUS_LABEL } from './requirement-service';
import { parseSortParam } from '../domain/requirement-view-filter';

/** 命名视图快照（规格 §3.2.2/§4.2：字段与 PUT body 逐字同构） */
export interface ReqViewSnapshot {
  id: string;
  name: string;
  status: string;
  q: string;
  team: string;
  owner?: 'me';
  stalledDays?: number;
  sort: string | null;
  columns: string[];
  pageSize: number;
}

/** 偏好文档（version=1；stalledDays 账号×项目级阈值 1..365 缺省 7；views ≤20） */
export interface ReqViewPrefsDoc {
  version: 1;
  stalledDays: number;
  views: ReqViewSnapshot[];
}

/** 可见列键全集（规格 §2.4：与列表表头一一对应；勾选列与操作列不参与配置；锚列 id 恒可见） */
export const REQ_VIEW_COLUMNS = ['id', 'owner', 'title', 'status', 'source', 'exec', 'time'];
/** 视图状态筛选白名单：all/inflight/active + 九态单值（九态复用 STATUS_LABEL 键，禁止另写字面量） */
export const REQ_VIEW_STATUSES = ['all', 'inflight', 'active', ...Object.keys(STATUS_LABEL)];
/** 每账号每项目自定义视图上限（任务书给定；服务端 zod 权威 + 前端预检双保险） */
export const REQ_VIEW_MAX_VIEWS = 20;
/** 视图 id 形（前端生成 'c'+Date.now().toString(36)+随机 4 位，规格 §4.2） */
const VIEW_ID_RE = /^c[a-z0-9]{5,16}$/;
const STALLED_MSG = '停滞天数须为 1..365 的整数';
const SORT_MSG = '排序参数非法（支持 id/title/status/owner/source/sentAt 的 asc/desc）';
const PAGE_SIZE_MSG = '每页条数仅支持 10/20/50';
const COLUMNS_MSG = '可见列须包含 id 且仅支持 id/owner/title/status/source/exec/time';

/** 存储键（账号×项目双维隔离；极值长度 31 ≤ VARCHAR(32)，证明见文件头） */
export function reqViewPrefsKey(userId: number, projectId: number): string {
  return `reqview:u${userId}:p${projectId}`;
}

/** 默认文档（无行/读失败/整体损坏回落；规格 §3.2.1/§4.3） */
export function defaultPrefsDoc(): ReqViewPrefsDoc {
  return { version: 1, stalledDays: 7, views: [] };
}

const isIntIn = (v: unknown, lo: number, hi: number): v is number =>
  typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;

/**
 * GET 规范化（规格 §4.3 逐字段防御归一，normalizeReqFilter/normalizeReqView 先例范式）：
 * 整体非对象/version≠1 → 默认文档；stalledDays 非法 → 7；views 非数组 → []；
 * 逐条目：id/name 非法 → 丢弃该条目；status 非法 → 'all'；q 超长/非串 → ''；team 非法 → ''；
 * owner 非法 → 删键；stalledDays 非法 → 删键；sort 非法 → null；columns 未知键剔除、缺 id 补 id、空集 → 全量；
 * pageSize 非法 → 10；重复 id 保留首条；>20 条截断前 20。纯函数可脱库单测。
 */
export function normalizePrefsDoc(raw: unknown): ReqViewPrefsDoc {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaultPrefsDoc();
  const doc = raw as Record<string, unknown>;
  if (doc.version !== 1) return defaultPrefsDoc();
  const stalledDays = isIntIn(doc.stalledDays, 1, 365) ? doc.stalledDays : 7;
  const views: ReqViewSnapshot[] = [];
  const seenIds = new Set<string>();
  if (Array.isArray(doc.views)) {
    for (const entry of doc.views) {
      if (views.length >= REQ_VIEW_MAX_VIEWS) break; // >20 截断前 20
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const v = entry as Record<string, unknown>;
      if (typeof v.id !== 'string' || !VIEW_ID_RE.test(v.id)) continue; // id 非法 → 丢弃条目
      if (typeof v.name !== 'string') continue;
      const name = v.name.trim();
      if (name.length < 1 || name.length > 30) continue; // name 非法 → 丢弃条目
      if (seenIds.has(v.id)) continue; // 重复 id 保留首条
      seenIds.add(v.id);
      const snap: ReqViewSnapshot = {
        id: v.id,
        name,
        status: typeof v.status === 'string' && REQ_VIEW_STATUSES.includes(v.status) ? v.status : 'all',
        q: typeof v.q === 'string' && v.q.trim().length <= 200 ? v.q.trim() : '',
        team: typeof v.team === 'string' && v.team.trim().length <= 128 ? v.team.trim() : '',
        sort: typeof v.sort === 'string' && parseSortParam(v.sort) ? v.sort : null,
        columns: [...REQ_VIEW_COLUMNS],
        pageSize: 10,
      };
      if (v.owner === 'me') snap.owner = 'me';
      if (isIntIn(v.stalledDays, 1, 365)) snap.stalledDays = v.stalledDays;
      if (Array.isArray(v.columns)) {
        const cols = [...new Set(v.columns.filter((c): c is string => typeof c === 'string' && REQ_VIEW_COLUMNS.includes(c)))];
        if (cols.length) {
          if (!cols.includes('id')) cols.unshift('id'); // 锚列 id 恒可见
          snap.columns = cols;
        }
      }
      if (v.pageSize === 10 || v.pageSize === 20 || v.pageSize === 50) snap.pageSize = v.pageSize;
      views.push(snap);
    }
  }
  return { version: 1, stalledDays, views };
}

/**
 * PUT 请求体 zod 严格校验（规格 §3.2.2 冻结；写严格——非法载荷 400 中文 detail，全局 ZodError 映射）。
 * 未知键沿用本仓 zod 默认剥离先例（createBody executionMode 同款成文兼容口径）；
 * 重复 id/重名在 superRefine 拒绝（文档内唯一）。缺省值：stalledDays=7、views=[]、
 * status='all'、q/team=''、sort=null、columns=全量 7 列、pageSize=10。
 */
const viewSnapshotBody = z.object({
  id: z.string({ invalid_type_error: '视图 id 须为字符串' }).regex(VIEW_ID_RE, '视图 id 非法（须为 c 开头的 6..17 位小写字母数字）'),
  name: z.string({ invalid_type_error: '视图名称须为字符串' }).trim().min(1, '视图名称不能为空').max(30, '视图名称最多 30 字'),
  status: z.string({ invalid_type_error: '视图状态筛选非法' }).refine(v => REQ_VIEW_STATUSES.includes(v), '视图状态筛选非法').default('all'),
  q: z.string({ invalid_type_error: '搜索关键词须为字符串' }).trim().max(200, '搜索关键词过长（最多 200 字）').default(''),
  team: z.string({ invalid_type_error: '执行团队名须为字符串' }).trim().max(128, '执行团队名过长（最多 128 字）').default(''),
  owner: z.literal('me', { errorMap: () => ({ message: 'owner 参数仅支持 me' }) }).optional(),
  stalledDays: z.number({ invalid_type_error: STALLED_MSG }).int(STALLED_MSG).min(1, STALLED_MSG).max(365, STALLED_MSG).optional(),
  sort: z.string({ invalid_type_error: SORT_MSG }).refine(v => parseSortParam(v) !== null, SORT_MSG)
    .nullable().optional().transform(v => v ?? null),
  columns: z.array(z.string({ invalid_type_error: '可见列键须为字符串' }), { invalid_type_error: COLUMNS_MSG })
    .refine(cols => cols.every(c => REQ_VIEW_COLUMNS.includes(c)) && cols.includes('id'), COLUMNS_MSG)
    .optional().transform(cols => (cols ? [...new Set(cols)] : [...REQ_VIEW_COLUMNS])),
  pageSize: z.number({ invalid_type_error: PAGE_SIZE_MSG }).refine(v => v === 10 || v === 20 || v === 50, PAGE_SIZE_MSG).default(10),
});

export const requirementViewPrefsBody = z.object({
  version: z.literal(1, { errorMap: () => ({ message: '偏好文档 version 须为 1' }) }),
  stalledDays: z.number({ invalid_type_error: STALLED_MSG }).int(STALLED_MSG).min(1, STALLED_MSG).max(365, STALLED_MSG).default(7),
  views: z.array(viewSnapshotBody, { invalid_type_error: '视图列表须为数组' }).max(REQ_VIEW_MAX_VIEWS, '自定义视图每账号每项目最多 20 个').default([]),
}).superRefine((doc, ctx) => {
  const ids = new Set<string>();
  const names = new Set<string>();
  doc.views.forEach((v, i) => {
    if (ids.has(v.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['views', i, 'id'], message: '视图 id 重复' });
    ids.add(v.id);
    if (names.has(v.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['views', i, 'name'], message: '视图名称已存在' });
    names.add(v.name);
  });
});

/**
 * 读偏好（viewer 门禁在路由层；身份恒取会话）。降级（AC7）：无行/DB 读失败/JSON 损坏/非法值
 * → 默认文档或逐字段白名单回落，try/catch 全包，绝不因存储问题 500/阻断列表（getProfileSettings 静默降级先例）。
 */
export async function getRequirementViewPrefs(userId: number, projectId: number): Promise<ReqViewPrefsDoc> {
  try {
    const row = await queryOne<{ value: unknown }>(
      'SELECT value FROM app_setting WHERE "key" = $1', [reqViewPrefsKey(userId, projectId)]);
    return normalizePrefsDoc(row?.value);
  } catch {
    return defaultPrefsDoc();
  }
}

/**
 * 全量替换偏好（幂等，last-write-wins；单账号单写者，无并发合并需求）。
 * UPSERT 与 setProfileSettings 逐字同式（显式 updated_at=NOW()，AGENTS.md 无 ON UPDATE 触发器约定）。
 * DB 写失败 → 上抛走全局 500（前端 toast 降级，不阻断列表）；写成功后归一复读已存文档，
 * 复读失败不否定已成功写入——回落写入载荷归一形（zod 严格校验 + 缺省补齐后与已存文档同构，归一幂等）。
 */
export async function putRequirementViewPrefs(userId: number, projectId: number, doc: ReqViewPrefsDoc): Promise<ReqViewPrefsDoc> {
  const key = reqViewPrefsKey(userId, projectId);
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [key, JSON.stringify(doc)]);
  try {
    const row = await queryOne<{ value: unknown }>(
      'SELECT value FROM app_setting WHERE "key" = $1', [key]);
    return normalizePrefsDoc(row?.value ?? doc);
  } catch {
    return normalizePrefsDoc(doc);
  }
}