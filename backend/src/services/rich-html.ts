/** 富文本 HTML 白名单：contenteditable 编辑器（纯文本粘贴 + 内联图片）能产生的安全子集 */
const ALLOWED_TAGS = new Set([
  'p', 'div', 'br', 'hr', 'span', 'b', 'strong', 'i', 'em', 'u', 's', 'strike', 'del', 'sup', 'sub',
  'code', 'pre', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'a', 'img',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th',
]);

/** 不保留内容的标签（脚本/样式）：连同标签内的文本一起剥离 */
const SKIP_CONTENT_TAGS = new Set(['script', 'style', 'iframe', 'object', 'embed', 'template']);

/** 标签：仅以字母 / / ! ? 起头才算标签（与浏览器一致，`a < b` 中的 `<` 按文本处理）；引号内允许出现 `>` */
const TAG_RE = /<[a-zA-Z/!?](?:[^>"']|"[^"]*"|'[^']*')*>/g;
/** 属性：name 或 name="v" / name='v' / name=v（值内的实体按 HTML 规则解码） */
const ATTR_RE = /([a-zA-Z_:][a-zA-Z0-9_:.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ENTITY_RE = /&(amp|lt|gt|quot|apos|nbsp|#x[0-9a-fA-F]+|#[0-9]+);/g;
const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
};
/** 内联图片：仅接受 base64 的位图 data URL（外链图片可能仅内网可达，目标平台无法访问） */
const DATA_IMAGE_RE = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=]+$/;
/** 未保留图片的占位提示（原位置保留一行文字，避免读者不知道此处缺图） */
const DROPPED_IMAGE_TEXT = '〔图片未转发〕';

/** 单趟实体解码（整体匹配后替换，`&amp;lt;` 只解一层，还原为字面量 `&lt;`） */
function decodeEntities(s: string): string {
  return s.replace(ENTITY_RE, (whole, body: string) => {
    if (body[0] === '#') {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      // 非法码点（超出 Unicode / 代理区）原样保留，fromCodePoint 对非法值会抛错
      if (!Number.isFinite(code) || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return whole;
      return String.fromCodePoint(code);
    }
    return NAMED_ENTITIES[body] ?? whole;
  });
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/"/g, '&quot;');
}

/** 读取标签字符串上的某个属性值（已做实体解码）；缺失返回 null */
function attrValue(tag: string, name: string): string | null {
  const start = tag.search(/\s/);
  const attrs = tag.slice(start < 0 ? tag.length : start, -1);
  for (const m of attrs.matchAll(ATTR_RE)) {
    if (m[1].toLowerCase() === name) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return null;
}

export interface SanitizeRichHtmlOptions {
  /** 单张内联图片允许的最大字符数（data URL 长度）；缺省 0 = 不保留任何图片 */
  maxImageChars?: number;
  /** 全部内联图片允许的最大总字符数；缺省 0 = 不保留任何图片 */
  maxTotalImageChars?: number;
}

/**
 * 富文本 HTML 净化（需求转发到外部平台前使用）：输出只含白名单标签的配平 HTML 片段。
 * - 标签仅保留结构，属性一律丢弃（链接仅保留 http/https href）；
 * - 图片仅保留 base64 位图 data URL，且受单张/总量上限约束，其余图片在原位置替换为占位文字；
 * - script/style 等标签连同内容剥离；输出标签保证配平（未闭合的补齐、多余的闭合丢弃）。
 */
export function sanitizeRichHtml(input: string, opts: SanitizeRichHtmlOptions = {}): string {
  const src = String(input ?? '');
  if (!src) return '';
  const maxImage = opts.maxImageChars ?? 0;
  let imageBudget = opts.maxTotalImageChars ?? 0;
  const stack: string[] = [];   // 已输出、尚未闭合的标签（保证配平）
  let skipping = '';            // 正在剥离内容的标签名（script/style…）
  let out = '';
  let last = 0;

  const emitText = (raw: string) => { if (raw && !skipping) out += escapeHtml(decodeEntities(raw)); };

  for (const m of src.matchAll(TAG_RE)) {
    emitText(src.slice(last, m.index));
    last = m.index + m[0].length;
    const tag = m[0];
    if (/^<!--/.test(tag)) continue;
    const name = (/^<\s*\/?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(tag)?.[1] ?? '').toLowerCase();
    if (!name) continue;
    if (SKIP_CONTENT_TAGS.has(name)) {
      // 进入/退出「剥离内容」状态：开标签开始剥离，对应闭标签结束
      if (/^<\//.test(tag)) { if (skipping === name) skipping = ''; } else skipping = name;
      continue;
    }
    const closing = /^<\//.test(tag);
    if (skipping) continue;
    if (!ALLOWED_TAGS.has(name)) continue;

    if (closing) {
      const at = stack.lastIndexOf(name);
      // 多余的闭合标签：忽略；否则连同中间未闭合的标签一并闭合
      if (at >= 0) while (stack.length > at) out += `</${stack.pop()}>`;
      continue;
    }
    if (name === 'br') { out += '<br>'; continue; }
    if (name === 'hr') { out += '<hr>'; continue; }
    if (name === 'img') {
      const imgSrc = attrValue(tag, 'src');
      if (imgSrc && DATA_IMAGE_RE.test(imgSrc) && imgSrc.length <= maxImage && imgSrc.length <= imageBudget) {
        imageBudget -= imgSrc.length;
        out += `<img src="${imgSrc}" alt="">`;
      } else {
        out += DROPPED_IMAGE_TEXT;
      }
      continue;
    }
    stack.push(name);
    if (name === 'a') {
      const href = (attrValue(tag, 'href') || '').trim();
      out += /^https?:\/\//i.test(href)
        ? `<a href="${escapeAttr(href)}" target="_blank" rel="noopener noreferrer">`
        : '<a>';
      continue;
    }
    out += `<${name}>`;
  }
  emitText(src.slice(last));
  while (stack.length) out += `</${stack.pop()}>`;
  return out;
}
