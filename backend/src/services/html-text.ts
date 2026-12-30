/** 块级标签集：开/闭标签条件转换行（相邻边界合并）；未列名标签按内联直接剥离 */
const BLOCK_TAGS = new Set([
  'div', 'p', 'li', 'ul', 'ol', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'pre', 'hr', 'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
  'dl', 'dt', 'dd', 'section', 'article', 'header', 'footer', 'aside', 'nav',
  'figure', 'figcaption', 'address', 'main', 'form', 'fieldset',
]);

/** HTML void 元素集（自界定语法元素，无需闭标签）：开标签即真实标签（REQ-2026-1755 规则 2） */
const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
  'link', 'meta', 'param', 'source', 'track', 'wbr',
]);

/** 实体解码映射：&amp; 必须最后解码，避免 '&amp;lt;' 被二次解码 */
const ENTITIES: Array<[RegExp, string]> = [
  [/&lt;/g, '<'], [/&gt;/g, '>'], [/&quot;/g, '"'], [/&#39;/g, "'"],
  [/&nbsp;/g, ' '], [/&amp;/g, '&'],
];

/** 文本节点处理：实体单次解码 + 仅折叠水平空白（空格/制表符），'\n' 原样保留。
 *  字面 '<' 序列（未判定为真实标签的 token）同样走本处理（REQ-2026-1755 规则 5）。 */
function decodeText(t: string): string {
  for (const [re, ch] of ENTITIES) t = t.replace(re, ch);
  return t.replace(/[ \t]+/g, ' ');
}

/** Pass 1（REQ-2026-1755）：反引号代码区保护。
 *  ≥3 连续反引号开启围栏，向后找下一个 ≥3 反引号序列闭合；1-2 连续反引号开启行内代码，
 *  向后找等长反引号序列闭合。闭合成功 → 整段（含标记）以哨兵 '\u0000{idx}\u0000' 替换并登记原文；
 *  未闭合 → 反引号序列本身按字面继续。代码区内一切（尖括号/实体/空白/缩进）原文直出，
 *  且 Pass 2 的标签配对搜索天然跳过哨兵（代码区内的 '</x>' 不参与配对）。
 *  闭合规则为简化口径（设计 R4，非完整 CommonMark）。 */
function protectCode(s: string): { guarded: string; segments: string[] } {
  const segments: string[] = [];
  const runs = [...s.matchAll(/`+/g)];
  let guarded = '';
  let cursor = 0;
  let i = 0;
  while (i < runs.length) {
    const start = runs[i].index;
    const len = runs[i][0].length;
    let closeIdx = -1;
    for (let j = i + 1; j < runs.length; j++) {
      const l = runs[j][0].length;
      if (len >= 3 ? l >= 3 : l === len) { closeIdx = j; break; }
    }
    if (closeIdx === -1) {
      // 未闭合：反引号序列按字面保留，继续扫描其后内容
      guarded += s.slice(cursor, start + len);
      cursor = start + len;
      i++;
      continue;
    }
    const end = runs[closeIdx].index + runs[closeIdx][0].length;
    guarded += s.slice(cursor, start);
    guarded += '\u0000' + segments.length + '\u0000';
    segments.push(s.slice(start, end));
    cursor = end;
    i = closeIdx + 1;
  }
  guarded += s.slice(cursor);
  return { guarded, segments };
}

/** 在 from 之后查找同名「完整」闭标签 token 的结束位置（绝对下标）；不存在返回 -1。
 *  完整 = 闭标签名后跟非名字字符，且 token 在下一个 '<' 之前以 '>' 终止。
 *  name 已由 [a-zA-Z][a-zA-Z0-9]* 提取，正则安全；大小写不敏感。 */
function findClosingTagEnd(s: string, from: number, name: string): number {
  const rest = s.slice(from);
  const m = new RegExp('<\\s*\\/\\s*' + name + '(?![a-zA-Z0-9])', 'i').exec(rest);
  if (!m) return -1;
  const gt = rest.indexOf('>', m.index);
  if (gt === -1) return -1;
  const lt = rest.indexOf('<', m.index + 1);
  if (lt !== -1 && lt < gt) return -1;
  return from + gt + 1;
}

/** 富文本 HTML → 保留换行的纯文本（REQ-2026-1035；REQ-2026-1755 结构化 token 解析修复）：
 *  块级标签/<br> 转换行、仅折叠水平空白、保留文本节点既有 '\n'、
 *  <img>（含内联 base64）整标签剥离；单 Agent 与团队两条下发链路共用。
 *  REQ-2026-1755：三遍管线（代码区哨兵保护 → 结构 token 判定 → 收尾还原），
 *  纯文本占位符（<编号>、List<String>、a < b、反引号代码区）逐字符保留；
 *  配对 script/style 开→闭整体丢弃（含内容，修复泄漏）；无闭标签的 <script> 按字面保留。
 *  真实标签判定（设计 §3.1）：void 元素 / 自闭合 /> / 同名完整闭标签在后存在；否则字面。
 *  闭标签保持旧按名行为（img/br→换行、块级→条件换行、其余剥离）——设计规则 3 的保守解释，
 *  见 docs/design/2026-12-27-req-2026-1755-dispatch-plaintext-preserve.md 实施记录。 */
export function htmlToText(input: string): string {
  const s = String(input ?? '').replace(/\r\n?/g, '\n');
  // Pass 1：围栏/行内代码哨兵保护
  const { guarded, segments } = protectCode(s);
  let out = '';
  // 块边界条件换行：输出为空或已以换行（可带水平空白）结尾时不重复追加
  const emitBreak = () => { if (out.trim() && !/\n[ \t]*$/.test(out)) out += '\n'; };
  // Pass 2：结构 token 解析。末位 '<' 兜底未终止序列（旧正则静默丢弃 'a < b' 的 '<'，属修复面）
  const re = /<[^>]*>|[^<]+|</g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(guarded)) !== null) {
    const tok = m[0];
    if (tok[0] !== '<' || tok === '<') { out += decodeText(tok); continue; } // 文本/哨兵/未终止 '<'
    if (tok[1] === '!') continue; // 注释/doctype：自界定结构，剥离（现状不变）
    const name = (/^<\s*\/?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tok)?.[1] ?? '').toLowerCase();
    if (/^<\s*\//.test(tok)) {
      // 闭标签：保持旧按名行为（现状兼容，最小漂移）
      if (name === 'img' || name === 'br') out += '\n';
      else if (BLOCK_TAGS.has(name)) emitBreak();
      continue; // 其余闭标签剥离不插空格
    }
    if (!name) { out += decodeText(tok); continue; } // 名字提取失败（<编号> 等）→ 字面
    // script/style（raw text 元素）：配对时开→闭整体丢弃（含内容）；无闭标签落入字面判定
    if (name === 'script' || name === 'style') {
      const end = findClosingTagEnd(guarded, re.lastIndex, name);
      if (end >= 0) { re.lastIndex = end; continue; }
    }
    // 真实标签判定：void 元素 / 自闭合（允许尾空白）/ 同名完整闭标签在后存在
    const real = VOID_TAGS.has(name) || /\/\s*>$/.test(tok)
      || findClosingTagEnd(guarded, re.lastIndex, name) >= 0;
    if (!real) { out += decodeText(tok); continue; } // 字面 '<...>' 序列按文本节点输出
    if (name === 'img' || name === 'br') out += '\n'; // img 整标签剥离（base64 不入输出）；br 无条件换行
    else if (BLOCK_TAGS.has(name)) emitBreak();
    // 其余真实标签（内联等）直接剥离，不插入空格
  }
  // Pass 3：收尾正则沿用旧实现（哨兵不含空白/换行故不受影响），trim 后还原代码区原文
  const cleaned = out
    .replace(/[ \t]*\n[ \t]*/g, '\n') // 换行前后水平空白去除
    .replace(/\n{3,}/g, '\n\n')       // 3 个及以上连续换行折叠为一个空行
    .trim();
  // ?? 兜底：输入本身含字面 NUL 数字序列时不误还原（保留原匹配）
  return cleaned.replace(/\u0000(\d+)\u0000/g, (match, i: string) => segments[Number(i)] ?? match);
}