/**
 * agent-review MCP 的输出脱敏、截断与时间解析（《mcp-host-in-dashboard》D5）。
 *
 * 行为基准是 Python 版 mcp/agent-review-mcp/server.py 的 sanitize / compact_response / parse_time /
 * _parse_docker_time / _first_description_sentence，逐字对齐；基准数据为
 * backend/test/fixtures/agent-review-python-golden.json（由 mcp/agent-review-mcp/dump_tools_golden.py 从 Python 版导出），
 * 单测以同一批输入比对两者输出。
 *
 * 与 Python 的两处写法差异，均为等价换算，不改变结果：
 *   - 字符串长度与切片按 Unicode 码点计（Python str 的语义），不用 JS 的 UTF-16 码元；
 *   - 正则里的 \s 按 Python re 的 Unicode 空白集合展开（JS 的 \s 比 Python 多 U+FEFF，少 U+001C–001F 与 U+0085）。
 */

/** Python re 的 str 模式下 \s 能匹配的字符集合 */
const PY_WS = '[ \\t\\n\\x0b\\f\\r\\x1c-\\x1f\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';

/** 键名含敏感词即整项脱敏 */
export const SENSITIVE_KEY = new RegExp(
  'api[_-]?key|token|secret|password|passwd|credential|authorization|'
  + 'access[_-]?key[_-]?id|access[_-]?key[_-]?secret|license[_-]?key', 'i');

/** 字符串值里的密钥形态（AK ID、Bearer 令牌、key=value 形态）就地替换 */
export const SENSITIVE_VALUE = new RegExp(
  `(?:AKID[0-9A-Za-z]+|Bearer${PY_WS}+[0-9A-Za-z._~+/=-]{16,}|`
  + `(?:access[_-]?key[_-]?secret|api[_-]?key|token)${PY_WS}*[:=]${PY_WS}*[0-9A-Za-z._~+/=-]{12,})`, 'gi');

/** 名字里带 token 但属于用量计数的键，保留数值不脱敏 */
const TOKEN_COUNTER_KEYS = new Set(['nexttoken', 'maxtokens', 'totaltokens', 'prompttokens', 'completiontokens']);

export const DEFAULT_LIMIT = 16000;

/** 字符串的码点长度（等价 Python len(str)） */
export function codePointLength(text: string): number {
  return Array.from(text).length;
}

/** 按码点截取前 n 个字符（等价 Python str[:n]） */
export function codePointSlice(text: string, n: number): string {
  return Array.from(text).slice(0, n).join('');
}

/** 递归脱敏并限制字符串体积，避免日志与配置里的密钥进入模型上下文。 */
export function sanitize(value: unknown, limit: number = DEFAULT_LIMIT): unknown {
  if (Array.isArray(value)) return value.map(item => sanitize(item, limit));
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(key) && !TOKEN_COUNTER_KEYS.has(key.toLowerCase())) out[key] = '[REDACTED]';
      else out[key] = sanitize(item, limit);
    }
    return out;
  }
  if (typeof value === 'string') {
    const text = value.replace(SENSITIVE_VALUE, '[REDACTED]');
    return codePointSlice(text, limit) + (codePointLength(text) > limit ? `...[截断，原始长度 ${codePointLength(value)}]` : '');
  }
  return value;
}

/** 紧凑 JSON（等价 json.dumps(ensure_ascii=False, separators=(",", ":"))）并限制整体长度 */
export function compactResponse(value: unknown, limit: number = DEFAULT_LIMIT): string {
  const text = JSON.stringify(sanitize(value, limit));
  return codePointSlice(text, limit) + (codePointLength(text) > limit ? `...[截断，响应长度 ${codePointLength(text)}]` : '');
}

/** Python 的 ValueError 等价物：调用方据此拼出与 Python 版一致的可读错误文案 */
export class InputError extends Error {}

/** Unix 秒（10 位）/ 毫秒（13 位）/ ISO 8601 → Unix 秒。无时区的 ISO 时间按 UTC+8 解释（与 Python 版一致）。 */
export function parseTime(value: unknown, field: string): number {
  const text = String(value ?? '').trim();
  if (/^[0-9]{10}$/.test(text)) return Number(text);
  if (/^[0-9]{13}$/.test(text)) return Math.trunc(Number(text) / 1000);
  const iso = toIso8601(text);
  if (iso !== null) {
    const ms = Date.parse(iso);
    if (!Number.isNaN(ms)) return Math.trunc(ms / 1000);
  }
  throw new InputError(`${field} 需为 Unix 秒/毫秒或 ISO 8601 时间`);
}

/**
 * ISO 8601 文本规范化为 Date.parse 可解析的形式；不是 ISO 8601 返回 null。
 * 覆盖 Python datetime.fromisoformat 接受的常用形态：日期、日期+时间（T 或空格分隔，时分秒可省）、
 * 小数秒（. 或 ,）、时区（Z / ±HH / ±HHMM / ±HH:MM）。其余形态（如 2026/12/25）Python 同样拒绝。
 */
function toIso8601(text: string): string | null {
  const m = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?)?)?\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/.exec(text);
  if (!m) return null;
  const date = m[1];
  const hh = m[2] ?? '00';
  const mm = m[3] ?? '00';
  const ss = m[4] ?? '00';
  // 小数秒统一补到毫秒三位，避免 Date.parse 对 6 位小数秒的解析差异
  const frac = m[5];
  const ms = frac === undefined ? '' : '.' + (frac + '000').slice(0, 3);
  let zone: string;
  if (!m[6]) zone = '+08:00';
  else if (m[6] === 'Z') zone = '+00:00';
  else zone = /^[+-]\d{2}$/.test(m[6]) ? m[6] + ':00' : m[6].replace(/([+-]\d{2})(\d{2})$/, '$1:$2');
  return `${date}T${hh}:${mm}:${ss}${ms}${zone}`;
}

/** docker json-file 日志的 time 字段 → Unix 秒（小数）。与 Python 版一致：带小数秒的时间一律按 UTC 解释。 */
export function parseDockerTime(value: string): number {
  let v = value.trim();
  let iso: string;
  const dot = v.indexOf('.');
  if (dot >= 0) {
    const head = v.slice(0, dot);
    const frac = v.slice(dot + 1).replace(/Z+$/, '').slice(0, 6);
    iso = `${head}.${frac}+00:00`;
  } else if (v.endsWith('Z')) {
    iso = v.slice(0, -1) + '+00:00';
  } else {
    iso = v;
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new InputError(`无法解析日志时间：${value}`);
  return ms / 1000;
}

/** 摘要只保留首句并限制在 140 个字符，完整描述经 describe_tool 获取。
 *  首个句末标点之前的内容即首句；文本以句末标点开头时 Python 版切出的首段为空串、回落整段文本，这里保持一致。 */
export function firstDescriptionSentence(description: string | null | undefined): string {
  const text = String(description ?? '').trim();
  const m = /[.!?。！？]/.exec(text);
  const first = m && m.index > 0 ? text.slice(0, m.index + 1) : text;
  return codePointLength(first) > 140 ? codePointSlice(first, 137) + '...' : first;
}

/** Python re.sub(r"[^0-9A-Za-z_-]", "", text) 的等价物：去掉 ID 里不允许出现的字符 */
export function stripId(text: string): string {
  return String(text ?? '').replace(/[^0-9A-Za-z_-]/g, '');
}

/** Python urllib.parse.quote(text, safe) 的等价物（百分号编码，十六进制大写） */
export function pyQuote(text: string, safe: string): string {
  let out = '';
  for (const ch of text) {
    if (/[A-Za-z0-9_.\-~]/.test(ch) || safe.includes(ch)) {
      out += ch;
    } else {
      for (const b of Buffer.from(ch, 'utf8')) out += '%' + b.toString(16).toUpperCase();
    }
  }
  return out;
}
