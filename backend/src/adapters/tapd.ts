import { AdapterError, Tester } from '../domain/ports';
import { basic, requireString, timed } from './http-util';

/**
 * TAPD 开放平台适配器（REST API，Basic Auth）。
 * 参考 yunxiao-agentcore-bridge-client：端点 api.tapd.cn，账号/口令 Basic Auth；
 * 响应统一壳 { status: 1, data: ..., info: 'success' }，需求实体外包一层 { Story: {...} }。
 * 只做只读（探活 + 回源单条需求）；状态/评论回写为将来「回执」预留（写接口必填 current_user）。
 */

/** TAPD 需求（story）快照元素，Webhook 归一化回源使用 */
export interface TapdStory {
  id: string;          // 19 位长整型需求 ID
  name: string;        // 标题
  status: string;      // 英文状态键（planning / developing…）
  vStatus: string;     // 中文状态显示名（with_v_status=1 返回，自定义工作流时更有意义）
  priority: string;    // 优先级显示名（priority_label 优先，兼容自定义）
  description: string; // 描述纯文本（富文本剥离）
  workspaceId: string;
  creator: string;     // 创建人（回执/归属参考）
}

const DEFAULT_ENDPOINT = 'api.tapd.cn';

/** 端点归一：允许用户填 host 或完整 URL，统一为 host */
function tapdHost(raw: string): string {
  return String(raw || DEFAULT_ENDPOINT).trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
}

/** TAPD 统一请求：返回响应中的 data 字段；鉴权失败/接口错误抛 AdapterError */
async function tapdCall(
  endpoint: string, apiUser: string, apiPassword: string,
  method: 'GET' | 'POST', path: string, params?: Record<string, string>,
): Promise<unknown> {
  let url = `https://${tapdHost(endpoint)}${path}`;
  if (params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, v);
    url += '?' + qs.toString();
  }
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: { Authorization: basic(apiUser, apiPassword), Accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
  } catch (e) {
    throw new AdapterError(`无法连接 TAPD：${(e as Error).message}`);
  }
  if (!res.ok) throw new AdapterError(`TAPD 返回 HTTP ${res.status}`);
  const body = (await res.json().catch(() => null)) as { status?: number | string; data?: unknown; info?: string } | null;
  if (!body || typeof body !== 'object') throw new AdapterError('TAPD 响应格式异常');
  if (typeof body.status === 'number' && body.status !== 1) {
    throw new AdapterError(`TAPD 接口错误：${body.info || ('status=' + body.status)}`);
  }
  return body.data;
}

/** 富文本描述 → 纯文本（TAPD description 为 JSON 串，含 htmlValue） */
export function tapdDescriptionText(raw: unknown): string {
  if (!raw) return '';
  let html = '';
  try {
    const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
    html = (data && typeof data === 'object' && (data as Record<string, unknown>).htmlValue)
      ? String((data as Record<string, unknown>).htmlValue) : String(raw);
  } catch {
    html = String(raw);
  }
  const entity: Record<string, string> = { '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>' };
  return html
    .replace(/&nbsp;|&#160;|&amp;|&lt;|&gt;/g, m => entity[m] ?? m)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>|<\/div>|<\/li>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/\n[ \t]*\n+/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .trim().slice(0, 500);
}

function normalizeStory(s: Record<string, unknown>): TapdStory {
  return {
    id: String(s.id ?? ''),
    name: String(s.name ?? '（无标题）'),
    status: String(s.status ?? ''),
    vStatus: String(s.v_status ?? ''),
    priority: String(s.priority_label ?? s.priority ?? ''),
    description: tapdDescriptionText(s.description),
    workspaceId: String(s.workspace_id ?? ''),
    creator: String(s.creator ?? ''),
  };
}

/** 探活：官方 Basic Auth 校验端点 GET /quickstart/testauth，仅校验 API 账号/口令，不依赖 workspace_id */
export const testTapd: Tester = input => timed(async () => {
  const endpoint = String(input.config.endpoint || DEFAULT_ENDPOINT);
  const apiUser = requireString(input.secrets, 'apiUser', 'API 账号');
  const apiPassword = requireString(input.secrets, 'apiPassword', 'API 口令');
  await tapdCall(endpoint, apiUser, apiPassword, 'GET', '/quickstart/testauth');
  return { ok: true, detail: '已认证（API 账号/口令校验通过）' };
});

/** 回源拉取单条需求（Webhook 载荷只有 ID，标题/描述/状态/优先级必须回源）；取不到返回 null */
export async function getTapdStory(
  endpoint: string, apiUser: string, apiPassword: string,
  workspaceId: string, storyId: string,
): Promise<TapdStory | null> {
  const data = await tapdCall(endpoint, apiUser, apiPassword, 'GET', '/stories', {
    workspace_id: workspaceId, id: String(storyId), with_v_status: '1',
  });
  const items = Array.isArray(data) ? data : (data ? [data] : []);
  for (const item of items) {
    const s = ((item as Record<string, unknown>)?.Story ?? item) as Record<string, unknown>;
    if (s && typeof s === 'object' && String(s.id ?? '') === String(storyId)) return normalizeStory(s);
  }
  return null;
}