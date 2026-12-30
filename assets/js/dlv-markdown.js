/* ============================================================
   REQ-2026-1725 · 交付成果 Markdown 安全渲染器 v2（dlvMarkdownV2，纯函数）
   契约：contracts/req-2026-1725-deliverables-aggregate.md §7（MD-1..8，冻结）
   设计：docs/design/2026-12-25-req-2026-1725-deliverables-aggregation.md D7
   - 零依赖、零构建步骤、无 ES modules；加载期与调用期均不触碰 DOM/BOM，
     可 node:test + vm 单测（tests/unit/req-2026-1725/dlv-markdown.test.cjs）。
   - MD-1 转义优先：所有文本片段先整体 HTML 转义（& < > " '）再做标记变换，
     永不透传原始 HTML——<script>/<iframe>/<style>/<object>/<embed>/<form>/on*
     事件属性一律成为可见转义文本，不可能执行。
   - MD-2 链接协议白名单：仅 http:// / https:// 生成 <a target="_blank"
     rel="noopener noreferrer">；javascript:/data:/vbscript:/file:/相对路径/
     含控制字符或空白 URL → 保留纯文本（不生成锚点）。
   - MD-3 图片零自动加载：![alt](url) 降级为文本链接（仅 http/https），不渲染 <img>。
   - MD-4 GFM 管道表：表头行 + 对齐分隔行 → table/thead/tbody；畸形表降级转义段落。
   - MD-5 确定性标题锚点 + h1-h3 目录（TOC_MAX=200，超限 tocTruncated 提示）。
   - MD-6 围栏代码块：转义 pre/code + 语言标签 + max-height 360px「展开全部」
     切换钩子（.dlv-md-code-toggle，交互由预览宿主委托绑定，渲染器保持纯函数）；
     行内代码占位符保护，末尾还原。
   - MD-8 脚注/内嵌 HTML/嵌套列表（>1 层）降级转义纯文本或扁平列表（既有口径）。
   - 输出 { html, toc:[{id,text,level}], tocTruncated }；html 不含裸换行，
     容器 white-space:normal 消费；toc 供预览模态侧栏目录跳转（容器内滚动）。
   ============================================================ */

/* 目录条目上限（契约 §3.4 FE 镜像，冻结） */
const DLV_MD_TOC_MAX = 200;

/** HTML 转义（& < > " ' 全量；一切文本输出前的必经步骤，MD-1） */
function dlvMdEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** URL 安全判定（MD-2）：仅 http/https 协议；拒绝控制字符/空白/占位符残留。
    输入为已转义文本（&amp; 等实体不影响协议前缀判定）。 */
function dlvMdSafeUrl(url) {
  if (!/^https?:\/\//i.test(url)) return false;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\s]/.test(url)) return false;
  return true;
}

/** 行内标记（输入必须已转义）：行内代码 → 图片 → 链接 → 粗体 → 删除线 → 斜体。
    行内代码先以占位符保护，末尾还原，避免代码内容被二次变换；
    非法协议/含控制字符 URL 原样保留纯文本（不生成 <a>，MD-2）。 */
function dlvMdInline(escaped) {
  const codes = [];
  let s = escaped.replace(/`([^`]+)`/g, (_, c) => {
    codes.push('<code style="background:var(--subtle);border:1px solid var(--border);border-radius:4px;padding:1px 5px;font:12px var(--font-mono)">' + c + '</code>');
    return '\u0000' + (codes.length - 1) + '\u0000';
  });
  // 图片 ![alt](url) → 文本链接（不渲染 <img>，不加载任何外部资源，MD-3）
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (m, alt, url) => dlvMdSafeUrl(url)
    ? '<a href="' + url + '" target="_blank" rel="noopener noreferrer" style="color:var(--blue)">' + (alt || url) + '</a>'
    : m);
  // 链接 [t](url)：仅 http/https 协议，新窗口 + noopener noreferrer（MD-2）
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, t, url) => dlvMdSafeUrl(url)
    ? '<a href="' + url + '" target="_blank" rel="noopener noreferrer" style="color:var(--blue)">' + t + '</a>'
    : m);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>').replace(/__([^_]+)__/g, '<strong>$1</strong>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  s = s.replace(/\*([^*]+)\*/g, '<em>$1</em>');
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)]);
}

/** 标题文本 → 确定性锚点 id（MD-5）：trim → ASCII 小写 → 空白转 '-' →
    剔除非 [\w\u4e00-\u9fff-] 字符 → 空则 'section'；重复 id 追加 -2/-3。
    输入为原始（未转义）标题文本，保证 id 与转义管线无关、可复算。 */
function dlvMdSlug(text, used) {
  let base = String(text).trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fff-]/g, '');
  if (!base) base = 'section';
  let id = base;
  let n = 2;
  while (used.has(id)) { id = base + '-' + n; n++; }
  used.add(id);
  return id;
}

/** 目录展示文本：剥离行内标记（链接取文本、去强调/代码记号），确定性纯文本 */
function dlvMdTocText(raw) {
  return String(raw)
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]/g, '')
    .trim();
}

/** GFM 表格分隔行判定（MD-4）：须含管道；每格 :?-+:?（允许首尾管道与空格） */
function dlvMdTableSep(line) {
  if (line.indexOf('|') < 0) return null;
  const body = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = body.split('|').map(c => c.trim());
  if (!cells.length || !cells.every(c => /^:?-+:?$/.test(c))) return null;
  return cells.map(c => {
    const left = c.charAt(0) === ':';
    const right = c.charAt(c.length - 1) === ':';
    return left && right ? 'center' : right ? 'right' : 'left';
  });
}

/** 管道行 → 单元格数组（转义管道 \| 保护；首尾管道剥离；单元格 trim） */
function dlvMdTableCells(line) {
  const protectedLine = line.replace(/\\\|/g, '\u0001');
  let parts = protectedLine.split('|').map(c => c.trim().replace(/\u0001/g, '|'));
  if (parts.length && parts[0] === '') parts.shift();
  if (parts.length && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

/** 块级 Markdown → 安全 HTML + 目录（MD-1..8）。
    结构识别在原始行上进行（> 等记号不被转义干扰），一切文本片段输出前
    必经 dlvMdEscape + dlvMdInline（转义优先，永不透传原始 HTML）。 */
function dlvMarkdownV2(src) {
  const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const toc = [];
  let tocTruncated = false;
  const usedIds = new Set();
  const para = [];
  const flushPara = () => {
    if (para.length) { out.push('<p style="margin:6px 0">' + para.map(dlvMdInline).join('<br>') + '</p>'); para.length = 0; }
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // 围栏代码块 ```（MD-6：转义 pre/code；语言标签可选展示；未闭合围栏跑到文末确定性降级）
    const fence = /^```(.*)$/.exec(line);
    if (fence) {
      flushPara();
      const lang = (fence[1] || '').trim().split(/\s+/)[0].slice(0, 24);
      const buf = []; i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push('<div class="dlv-md-code" style="margin:8px 0;border:1px solid var(--border);border-radius:8px;overflow:hidden">'
        + '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:4px 10px;background:var(--subtle);border-bottom:1px solid var(--border)">'
        + '<span class="mono" style="font-size:11px;color:var(--ink-2)">' + (lang ? dlvMdEscape(lang) : uiText('代码')) + '</span>'
        + '<button type="button" class="dlv-md-code-toggle btn sm ghost" style="height:22px;font-size:11px">' + uiText('展开全部') + '</button>'
        + '</div>'
        + '<pre style="margin:0;max-height:360px;overflow:auto;padding:10px 12px;white-space:pre;font:12px/1.6 var(--font-mono)"><code>'
        + dlvMdEscape(buf.join('\n')) + '</code></pre></div>');
      continue;
    }
    // ATX 标题 #…######（MD-5：确定性 id + h1-h3 目录，TOC_MAX 截断提示）
    const head = /^(#{1,6})\s+(.*)$/.exec(line);
    if (head) {
      flushPara();
      const lv = head[1].length;
      const rawText = head[2];
      const id = dlvMdSlug(rawText, usedIds);
      if (lv <= 3) {
        if (toc.length < DLV_MD_TOC_MAX) toc.push({ id, text: dlvMdTocText(rawText), level: lv });
        else tocTruncated = true;
      }
      const sizes = [18, 16, 15, 14, 13.5, 13];
      out.push('<h' + lv + ' id="' + id + '" style="font-size:' + sizes[lv - 1] + 'px;font-weight:600;margin:12px 0 6px;line-height:1.5;scroll-margin-top:8px">'
        + dlvMdInline(dlvMdEscape(rawText)) + '</h' + lv + '>');
      i++; continue;
    }
    // 分隔线（--- / *** / ___，允许空格间隔）
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flushPara();
      out.push('<hr style="border:none;border-top:1px dashed var(--border);margin:10px 0">');
      i++; continue;
    }
    // GFM 管道表（MD-4：表头行 + 对齐分隔行；畸形表自然降级为转义段落）
    if (line.indexOf('|') >= 0 && i + 1 < lines.length) {
      const aligns = dlvMdTableSep(lines[i + 1]);
      if (aligns) {
        flushPara();
        const headers = dlvMdTableCells(line);
        i += 2;
        const bodyRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0
          && !/^(#{1,6})\s/.test(lines[i]) && !/^```/.test(lines[i])) {
          bodyRows.push(dlvMdTableCells(lines[i]));
          i++;
        }
        const cellStyle = 'border:1px solid var(--border);padding:5px 10px;font-size:12.5px;line-height:1.6';
        const alignStyle = a => a === 'left' ? '' : ';text-align:' + a;
        let tbl = '<div style="overflow-x:auto;margin:8px 0"><table style="border-collapse:collapse;width:100%;min-width:320px">';
        tbl += '<thead><tr>' + headers.map((c, k) =>
          '<th style="' + cellStyle + ';background:var(--subtle);font-weight:600' + alignStyle(aligns[k] || 'left') + '">'
          + dlvMdInline(dlvMdEscape(c)) + '</th>').join('') + '</tr></thead>';
        tbl += '<tbody>' + bodyRows.map(row => '<tr>' + headers.map((_, k) =>
          '<td style="' + cellStyle + alignStyle(aligns[k] || 'left') + '">'
          + dlvMdInline(dlvMdEscape(row[k] == null ? '' : row[k])) + '</td>').join('') + '</tr>').join('') + '</tbody>';
        tbl += '</table></div>';
        out.push(tbl);
        continue;
      }
    }
    // 引用块（连续 > 行合并；内部走行内标记）
    if (/^\s*>/.test(line)) {
      flushPara();
      const buf = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) { buf.push(lines[i].replace(/^\s*>\s?/, '')); i++; }
      out.push('<blockquote style="border-left:3px solid var(--border);margin:8px 0;padding:2px 12px;color:var(--ink-2)">'
        + buf.map(l => dlvMdInline(dlvMdEscape(l))).join('<br>') + '</blockquote>');
      continue;
    }
    // 无序/有序列表（MD-8：缩进行降级为上一项续文，不做嵌套）
    const isUl = /^\s*[-*+]\s+/.test(line);
    const isOl = /^\s*\d+[.)]\s+/.test(line);
    if (isUl || isOl) {
      flushPara();
      const ordered = isOl;
      const items = [];
      while (i < lines.length) {
        const m = ordered ? /^\s*\d+[.)]\s+(.*)$/.exec(lines[i]) : /^\s*[-*+]\s+(.*)$/.exec(lines[i]);
        if (m) { items.push(m[1]); i++; }
        else if (/^\s+\S/.test(lines[i]) && items.length) { items[items.length - 1] += ' ' + lines[i].trim(); i++; }
        else break;
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push('<' + tag + ' style="margin:6px 0;padding-left:22px">'
        + items.map(t => '<li style="margin:2px 0">' + dlvMdInline(dlvMdEscape(t)) + '</li>').join('') + '</' + tag + '>');
      continue;
    }
    // 空行 → 段落分隔
    if (!line.trim()) { flushPara(); i++; continue; }
    // 其余（含脚注/内嵌 HTML）：转义后降级纯文本段落（MD-1/MD-8）
    para.push(dlvMdEscape(line));
    i++;
  }
  flushPara();
  return { html: out.join(''), toc, tocTruncated };
}