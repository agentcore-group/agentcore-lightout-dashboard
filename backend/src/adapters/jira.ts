import { AdapterError, Tester } from '../domain/ports';
import { basic, httpProbe, normalizeBaseUrl, requireString, timed } from './http-util';

/** Jira issue 快照元素（与云效工作项同构，供需求页统一渲染） */
export interface JiraIssue {
  key: string;          // 需求编号（如 SCRUM-1）
  summary: string;      // 标题
  statusName: string;   // Jira 状态名（To Do / IN PROGRESS / Done）
  owner: string;        // 经办人显示名（未分配为空串）
  createdAt: string;    // ISO 时间
  /** REQ-2026-1737（R4 契约 3，additive）：上游最后修改时刻（fields.updated，含编辑/评论噪声）。
   *  轮询基线事件 occurredAt 改用本字段（跨 Pod 同一变更时间一致，uniq_event 可去重）；其余消费方忽略零回归 */
  updatedAt: string;    // ISO 时间（上游缺失为空串）
  project: string;      // 项目 Key
  description: string;  // 描述纯文本（ADF 剥离）
  priority: string;     // Highest / High / Medium / Low / Lowest
  issueType: string;    // Task / Story / Bug…
  url: string;          // 站点浏览地址
}

/** DC 凭证形态分流（纯函数）：{pat} → Bearer；{username,password} → Basic。
 *  判定以 trim 后非空为准；互斥/成对/缺失校验在此强制（直连 API 同样受约束）。 */
export function resolveDcAuth(secrets: Record<string, string>):
  { mode: 'pat'; pat: string } | { mode: 'basic'; username: string; password: string } {
  const hasPat = typeof secrets.pat === 'string' && secrets.pat.trim() !== '';
  const hasUser = typeof secrets.username === 'string' && secrets.username.trim() !== '';
  const hasPass = typeof secrets.password === 'string' && secrets.password.trim() !== '';
  if (hasPat && (hasUser || hasPass))
    throw new AdapterError('凭证形态冲突：PAT 与用户名+口令互斥，请仅保留一种认证方式');
  if (hasPat) return { mode: 'pat', pat: requireString(secrets, 'pat', 'Personal Access Token') };
  if (hasUser || hasPass) {
    if (!hasUser || !hasPass) throw new AdapterError('用户名与口令需成对填写');
    return { mode: 'basic', username: requireString(secrets, 'username', '用户名'),
      password: requireString(secrets, 'password', '口令') };
  }
  throw new AdapterError('缺少 Personal Access Token');   // 与现状 requireString 缺失文案逐字一致
}

/** 提交路径一致性校验：config.authMethod 存在且 secrets 非空时，形态必须匹配（防 config/凭证漂移）。
 *  authMethod 缺省（存量）不校验匹配；secrets 为空（保留语义）不校验。ping 不调用本函数。 */
export function assertJiraAuthMethod(config: Record<string, unknown>, secrets: Record<string, string>): void {
  if (config.kind !== 'dc') return;
  const am = config.authMethod;
  if (am !== 'pat' && am !== 'basic') return;
  if (!Object.keys(secrets).length) return;
  const auth = resolveDcAuth(secrets);   // 复用互斥/成对校验
  if (auth.mode !== am)
    throw new AdapterError(`认证方式与凭证不匹配：当前认证方式为 ${am === 'pat' ? 'PAT' : '用户名+口令'}，请核对提交的凭证`);
}

/**
 * Jira（Cloud / Data Center 双形态）。
 * Cloud：登录邮箱 + API Token（Basic）；Cloud 上用户密码无法调用 REST API。
 * Data Center / Server：Personal Access Token（Bearer，默认）或用户名+口令（Basic，旧版 Jira）。
 */
export const testJira: Tester = input => timed(async () => {
  const kind = input.config.kind === 'dc' ? 'dc' : 'cloud';
  const site = normalizeBaseUrl(requireString(input.config, 'site', '站点 URL'));

  let res: Response;
  if (kind === 'cloud') {
    const email = requireString(input.secrets, 'email', '登录邮箱');
    const apiToken = requireString(input.secrets, 'apiToken', 'API Token');
    res = await httpProbe(site + '/rest/api/3/myself',
      { headers: { Authorization: basic(email, apiToken), Accept: 'application/json' } },
      status => status === 401
        ? '凭证无效（401）：请核对登录邮箱与 API Token（id.atlassian.com → 安全 → API 令牌）'
        : `Jira 返回 ${status}：站点可达但认证未通过`);
  } else {
    const auth = resolveDcAuth(input.secrets);
    const authorization = auth.mode === 'pat' ? 'Bearer ' + auth.pat : basic(auth.username, auth.password);
    const unauthorized = auth.mode === 'pat'
      ? '凭证无效（401）：请核对 Personal Access Token'
      : '凭证无效（401）：请核对用户名与口令（Jira DC 本地账号）';
    res = await httpProbe(site + '/rest/api/latest/myself',
      { headers: { Authorization: authorization, Accept: 'application/json' } },
      status => status === 401 ? unauthorized : `Jira 返回 ${status}：站点可达但认证未通过`);
  }

  const me = (await res.json()) as { displayName?: string; name?: string; emailAddress?: string };
  const who = me.displayName || me.name || '未知用户';
  return { ok: true, detail: `已认证为 ${who}（Jira ${kind === 'cloud' ? 'Cloud' : 'Data Center'}）` };
});

/* ---------- 只读数据拉取：需求快照 ---------- */

/** ADF（Atlassian Document Format）→ 纯文本（Webhook 归一化也复用） */
export function adfText(node: unknown): string {
  if (!node || typeof node !== 'object') return typeof node === 'string' ? node : '';
  const n = node as { type?: string; text?: string; content?: unknown[] };
  if (n.type === 'text' && n.text) return n.text;
  if (n.type === 'hardBreak') return '\n';
  return (n.content ?? []).map(adfText).join('');
}

/** 拉取项目下工作项（JQL 按创建时间倒序，上限 50 条；v3 旧 /search 已 410 下线，走 /search/jql） */
export async function listJiraIssues(site: string, projectKey: string, email: string, apiToken: string): Promise<JiraIssue[]> {
  const base = normalizeBaseUrl(site);
  const res = await fetch(base + '/rest/api/3/search/jql', {
    method: 'POST',
    headers: { Authorization: basic(email, apiToken), Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql: `project = ${JSON.stringify(projectKey)} ORDER BY created DESC`,
      maxResults: 50,
      fields: ['summary', 'status', 'assignee', 'created', 'updated', 'priority', 'issuetype', 'description'],
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new AdapterError(`Jira 搜索失败（HTTP ${res.status}）：${body.slice(0, 200) || res.statusText}`);
  }
  const j = (await res.json()) as { issues?: Array<Record<string, unknown>> };
  return (j.issues ?? []).map(i => {
    const f = (i.fields ?? {}) as Record<string, unknown>;
    const status = (f.status ?? {}) as { name?: string };
    const assignee = (f.assignee ?? null) as { displayName?: string } | null;
    const priority = (f.priority ?? {}) as { name?: string };
    const issueType = (f.issuetype ?? {}) as { name?: string };
    return {
      key: String(i.key ?? ''),
      summary: String(f.summary ?? '（无标题）'),
      statusName: String(status.name ?? ''),
      owner: assignee?.displayName ?? '',
      createdAt: String(f.created ?? ''),
      updatedAt: String(f.updated ?? ''),
      project: projectKey,
      description: adfText(f.description).slice(0, 500),
      priority: String(priority.name ?? 'Medium'),
      issueType: String(issueType.name ?? 'Task'),
      url: base + '/browse/' + String(i.key ?? ''),
    };
  });
}
