import { projectOverview } from '../../services/project-overview-service';
import { InspectError } from './errors.js';
import { queryDb } from './db.js';
import { resolveBffConfig } from './config.js';

/**
 * 项目上下文包 P3（docs/design/2026-12-19-project-context-pack.md §4.4）：项目全貌拉取通道。
 * get_project_overview —— PG 只读组装（与派发注入段同源同口径，全量不截断到推送预算）；
 * search_project_code —— 经 BFF 内部端点代理 codegraph 检索（免 clone；门控/3s 预算在 BFF 侧，
 * 未就绪如实返回 available=false，绝不现场建索引）。凭证绝不回显（错误信息掩码）。
 */

/** projectCode 经工具 zod 正则约束（^[A-Za-z0-9_.-]+$）后内联安全；id 为查询返回的数值 */
async function resolveProject(projectCode, options) {
  const r = await queryDb({
    sql: `SELECT id, name, code, owner, description, business_context FROM project WHERE code = '${projectCode}'`,
    maxRows: 1,
  }, options);
  if (!r.rows.length) throw new InspectError(`项目编码不存在：${projectCode}`, 'PROJECT_NOT_FOUND');
  return r.rows[0];
}

export async function getProjectOverview(args, options = {}) {
  const project = await resolveProject(args.projectCode, options);
  return projectOverview(project, input => queryDb(input, options));
}

/** BFF 登录（登录模式，heideng-team-admin loginDashboard 先例）：admin 会话 token 7 天过期，
 *  每次调用登录取新 token 免维护；口令绝不入错误信息。 */
async function bffLogin(cfg) {
  let res;
  try {
    res = await fetch(cfg.baseUrl + '/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: cfg.username, password: cfg.password }),
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new InspectError('BFF 登录请求失败：' + String(e?.message || e), 'BFF_LOGIN_FAILED');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) {
    throw new InspectError(`BFF 登录失败（${res.status}）：${String(body?.detail || '').slice(0, 150)}`, 'BFF_LOGIN_FAILED');
  }
  return body.token;
}

export async function searchProjectCode(args, options = {}) {
  const env = options.env || process.env;
  const project = await resolveProject(args.projectCode, options);
  const limit = Math.min(20, Math.max(1, Number(args.limit) || 20));
  // 宿主内（《mcp-host-in-dashboard》D4）：进程内直调 BFF 的代码检索服务，不再经 HTTP 与管理员口令回环；
  // 返回结构与 BFF 接口一致（{ ok, available, hits | reason, indexedAt }）。独立部署形态仍走下方的 HTTP 代理。
  if (options.host && typeof options.host.searchProjectCode === 'function') {
    try {
      return await options.host.searchProjectCode(Number(project.id), args.query, limit);
    } catch (e) {
      throw new InspectError(`BFF 返回 422：${String(e?.message || e).slice(0, 200)}`, 'BFF_ERROR');
    }
  }
  const cfg = resolveBffConfig(env);
  // 凭证掩码：token/口令绝不外泄（错误信息统一过滤）
  const mask = (s) => {
    let out = String(s);
    if (cfg.password) out = out.split(cfg.password).join('***');
    return out;
  };
  const doFetch = (auth) => fetch(cfg.baseUrl + '/api/projects/' + Number(project.id) + '/code-search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth },
    body: JSON.stringify({ q: args.query, limit }),
    signal: AbortSignal.timeout(8000),
  });
  let auth = cfg.token;
  if (!auth) {
    try { auth = await bffLogin(cfg); }
    catch (e) { throw new InspectError(mask(e.message), e.code || 'BFF_LOGIN_FAILED'); }
  }
  let res;
  try {
    res = await doFetch(auth);
    // 登录模式 401（会话过期/被重置）→ 重登录一次重试；静态 token 模式不重试（如实报错）
    if (res.status === 401 && !cfg.token) {
      auth = await bffLogin(cfg);
      res = await doFetch(auth);
    }
  } catch (e) {
    throw new InspectError(mask('BFF 请求失败：' + String(e?.message || e)).split(auth).join('***'), 'BFF_REQUEST_FAILED');
  }
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new InspectError(mask(`BFF 返回 ${res.status}：${String(body?.detail || '').slice(0, 200)}`).split(auth).join('***'), 'BFF_ERROR');
  }
  // {ok, available, hits|reason, indexedAt} —— 如实透传 BFF 侧降级语义
  return body;
}
