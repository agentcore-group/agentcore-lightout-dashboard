import { createHash } from 'node:crypto';
import {
  parseCentralDirectory, extractEntry, dsPathUnsafeReason, sha256Hex,
  MAX_DS_FILE_COUNT, MAX_DS_EXPANDED_BYTES, MAX_DS_ZIP_BYTES, MAX_DS_PATH_CHARS,
  type ZipEntry,
} from './design-system-zip';

/**
 * 设计摘要解析引擎（REQ-2026-1514 / DTC-03，设计 docs/design/2026-12-14-req-2026-1514-design-digest.md §7）。
 * 纯函数模块（无 DB/网络依赖）：零新增 npm 依赖（D1），容错 HTML 令牌扫描 + CSS 规则解析 +
 * ZIP 严格管线（复用 DTC-02 原语 additive export）+ 图片文件头尺寸 + SVG 静态结构 + 令牌冲突。
 * 安全红线（§7.6）：不执行脚本、不请求外部资源（一切 URL 只记录）、不渲染 HTML/SVG、
 * 全内存 Buffer 不落盘、无 eval/Function/子进程；超时与节点/声明预算可恢复。
 * 确定性：同输入恒同输出（数组排序固定、无时间戳入结果）；产物序列化 canonical（键排序紧凑），
 * 派发重建与解析落库 sha 恒等（§8.1）。
 * 告警码登记（REQ-2026-1599，设计 docs/design/2026-12-19-req-2026-1599-digest-nonvisual-coverage.md §4.1/§7）：
 * 新增 IGNORED_NON_VISUAL = 非视觉独立资料「忽略+告警」（DTC-03 §7.1①⑧），前端 DIGEST_WARNING_LABEL 逐字镜像；
 * 既有码 JS_DYNAMIC_COVERAGE / INPUT_PARSE_FAILED / BUDGET_TRUNCATED 与 ZIP 红线结构化码语义零变化。
 */

export const PARSER_VERSION = 'dtc03/1';
export const PARSE_TIMEOUT_MS = 30_000;
export const PARSE_WAIT_MS = 4_000;
export const MAX_HTML_NODES = 20_000;
export const MAX_CSS_DECLS = 20_000;
export const MAX_DIGEST_PAGES = 50;
export const DIGEST_BODY_TABLE_ROWS = 10;

/* ---------------- 错误（路由 400 结构化 / 队列 failed 中文原因） ---------------- */

export type DigestParseErrorCode =
  | 'DIGEST_ENTRY_REQUIRED' | 'DIGEST_ENTRY_INVALID' | 'DIGEST_PARSE_TIMEOUT'
  | 'DIGEST_ALL_INPUTS_FAILED' | 'DIGEST_ZIP_INVALID' | 'DIGEST_ZIP_CORRUPT'
  | 'DIGEST_PATH_UNSAFE' | 'DIGEST_ENCRYPTED' | 'DIGEST_SYMLINK' | 'DIGEST_NESTED_ARCHIVE'
  | 'DIGEST_LIMIT_COUNT' | 'DIGEST_LIMIT_EXPANDED' | 'DIGEST_SVG_ENTITY';

export class DigestParseError extends Error {
  constructor(message: string, public readonly code: DigestParseErrorCode,
    public readonly candidates: string[] = []) {
    super(message); this.name = 'DigestParseError';
  }
}

function checkDeadline(deadline: number): void {
  if (Date.now() > deadline) {
    throw new DigestParseError(`解析超时（超过 ${PARSE_TIMEOUT_MS / 1000}s 预算），可重新解析`, 'DIGEST_PARSE_TIMEOUT');
  }
}

/* ---------------- 输入/输出形态（设计 §7.5） ---------------- */

export interface DigestAnnotation { theme?: string | null; viewport?: string | null; scale?: string | null; state?: string | null }

export interface DigestInputFile {
  /** 资产名（DTC-01）或规范包内路径（DTC-02） */
  name: string;
  mime: string;
  bytes: Buffer;
  sha256: string;
  version: number;
  purpose?: string;
  origin: 'asset' | 'ds';
}

export interface DigestParseInput {
  files: DigestInputFile[];
  entryPath: string | null;
  annotations: Record<string, DigestAnnotation>;
  manifestId: number | null;
  manifestVersion: number | null;
  designSystemVersionId: number | null;
}

export interface DigestWarning { code: string; file: string; detail: string }
export interface DigestFact { kind: string; value: string; file: string; line: number }
export interface DigestMissing { kind: 'var' | 'link' | 'import' | 'img'; name: string; fromFile: string; line: number }
export interface DigestTokenRef { name: string; value: string; file: string; selector?: string; keyPath?: string; line?: number }
export interface DigestConflict { name: string; pageSources: DigestTokenRef[]; specSources: DigestTokenRef[] }

export interface DigestPage {
  file: string; title: string; coverage: 'static' | 'js-dynamic';
  headings: Array<{ level: number; text: string; line: number }>;
  sections: Array<{ tag: string; line: number }>;
  nav: Array<{ text: string; href: string; external: boolean }>;
  forms: Array<{ action: string | null; method: string | null; controls: Array<{ tag: string; type: string | null; name: string | null; state: string | null; line: number }> }>;
  states: Array<{ selector: string; kind: 'attr' | 'class-hint'; value: string; line: number }>;
  inlineStyles: Array<{ selector: string; decls: string; line: number }>;
  images: Array<{ src: string; alt: string | null; width: number | null; height: number | null }>;
  scriptsDetected: boolean;
  warnings: DigestWarning[];
}

export interface DigestResult {
  schemaVersion: 1;
  parserVersion: string;
  sources: {
    manifestId: number | null; manifestVersion: number | null;
    designSystemVersionId: number | null; entryPath: string | null;
    files: Array<{ name: string; kind: string; version: number; sha256: string }>;
  };
  pages: DigestPage[];
  styles: {
    files: Array<{ file: string; ruleCount: number; declCount: number }>;
    variables: DigestTokenRef[];
    references: Array<{ from: { file: string; selector: string }; to: string; resolved: boolean }>;
    mediaQueries: Array<{ condition: string; file: string; ruleCount: number }>;
    themes: { light: DigestTokenRef[]; dark: DigestTokenRef[] };
  };
  images: Array<{ name: string; width: number | null; height: number | null; purpose: string; refs: string[]; annotations: DigestAnnotation }>;
  svg: Array<{ file: string; width: string | null; height: string | null; viewBox: string | null; shapeCount: number; texts: string[]; colors: string[] }>;
  tokens: { page: DigestTokenRef[]; spec: DigestTokenRef[]; conflicts: DigestConflict[] };
  missing: DigestMissing[];
  /** OB-1514-01：外部 link/@import/img 引用记录（external 标记；零请求红线不变，仅记录不 fetch） */
  externalRefs: Array<{ kind: 'link' | 'import' | 'img'; url: string; fromFile: string; line: number }>;
  warnings: DigestWarning[];
  facts: DigestFact[];
  roleViews: {
    design: { tokens: DigestResult['tokens']; themes: DigestResult['styles']['themes']; images: DigestResult['images'] };
    frontend: { pages: Array<Pick<DigestPage, 'file' | 'title' | 'coverage' | 'headings' | 'forms' | 'states' | 'nav'>> };
    qa: { facts: DigestFact[]; missing: DigestMissing[]; conflicts: DigestConflict[]; warnings: DigestWarning[] };
  };
  summary: string;
}

/** sources JSONB（_sources.json 同形）：输入快照（清单 items/规范 inventory/标注/入口候选/逐文件 sha） */
export interface DigestSources {
  manifest: { id: number; version: number; items: Array<{ name: string; purpose: string; version: number; sha256: string; size: number }> } | null;
  designSystem: { versionId: number; files: Array<{ path: string; sha256: string; size: number }> } | null;
  entryPath: string | null;
  entryCandidates: string[];
  annotations: Record<string, DigestAnnotation>;
  ignored: Array<{ file: string; path: string; reason: string }>;
}

/* ---------------- canonical 序列化（确定性重建，§8.1） ---------------- */

function sortKeysDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeysDeep);
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return Object.fromEntries(Object.keys(o).sort().map(k => [k, sortKeysDeep(o[k])]));
  }
  return v;
}

/** 键递归排序 + 紧凑序列化：JSONB 存储不保键序，重建恒同字节 */
export function canonicalDigestJson(value: unknown): string {
  return JSON.stringify(sortKeysDeep(value));
}

/* ---------------- HTML 容错令牌扫描（不执行、不渲染） ---------------- */

const VOID_TAGS = new Set(['img', 'br', 'input', 'link', 'meta', 'hr', 'area', 'base', 'col', 'embed', 'source', 'track', 'wbr']);
const SEMANTIC_TAGS = new Set(['header', 'nav', 'footer', 'aside', 'main', 'section', 'article']);
const STATE_ATTRS = new Set(['disabled', 'checked', 'selected', 'readonly', 'required', 'aria-expanded', 'aria-selected', 'aria-current', 'aria-checked', 'aria-disabled', 'aria-hidden', 'data-state']);
const CLASS_HINTS = new Set(['active', 'disabled', 'selected', 'loading', 'checked', 'open', 'closed', 'error', 'success', 'hidden', 'current', 'focused', 'pressed', 'expanded', 'collapsed']);
const CAPTURE_TEXT_TAGS = new Set(['title', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'a', 'label', 'option', 'textarea', 'text']);

interface HtmlToken { tag: string; attrs: Record<string, string>; close: boolean; selfClose: boolean; text: string | null; line: number; index: number }

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

/** 令牌化：注释/doctype/标签/文本；容错（未闭合不抛错）；行号近似（1-based） */
export function tokenizeHtml(text: string, nodeBudget: number): { tokens: HtmlToken[]; truncated: boolean } {
  const tokens: HtmlToken[] = [];
  const re = /<!--[\s\S]*?(?:-->|$)|<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<![^>]*>|<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^<>]*)?>|[^<]+/g;
  let line = 1, lastIndex = 0, truncated = false;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0];
    // 行号：累计匹配间隙与令牌内换行
    for (let i = lastIndex; i < m.index; i++) if (text[i] === '\n') line++;
    const tokenLine = line;
    for (let i = 0; i < raw.length; i++) if (raw[i] === '\n') line++;
    lastIndex = m.index + raw.length;
    if (raw.startsWith('<!--') || raw.startsWith('<!')) continue; // 注释/doctype/CDATA 声明跳过
    if (raw.startsWith('<')) {
      const close = raw.startsWith('</');
      const nameM = /^<\/?\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(raw);
      const tag = (nameM?.[1] ?? '').toLowerCase();
      const selfClose = /\/>$/.test(raw) || VOID_TAGS.has(tag);
      const attrRaw = raw.replace(/^<\/?\s*[a-zA-Z][a-zA-Z0-9-]*/, '').replace(/\/?>$/, '');
      tokens.push({ tag, attrs: close ? {} : parseAttrs(attrRaw), close, selfClose, text: null, line: tokenLine, index: tokens.length });
    } else {
      tokens.push({ tag: '', attrs: {}, close: false, selfClose: false, text: raw, line: tokenLine, index: tokens.length });
    }
    if (tokens.length >= nodeBudget) { truncated = true; break; }
  }
  return { tokens, truncated };
}

function decodeEntities(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&');
}

function selectorOf(tag: string, attrs: Record<string, string>): string {
  let sel = tag;
  if (attrs.id) sel += '#' + attrs.id;
  if (attrs.class) sel += '.' + attrs.class.trim().split(/\s+/).slice(0, 3).join('.');
  return sel;
}

function isExternalUrl(ref: string): boolean {
  return /^(https?:)?\/\//i.test(ref) || /^(data|mailto|tel|javascript):/i.test(ref);
}

/** 页面结构化提取（属性级事实；不推断交互，§7.2） */
export function parseHtmlDocument(file: string, text: string, deadline: number): { page: DigestPage; styleBlocks: Array<{ css: string; line: number }>; linkRefs: Array<{ href: string; line: number }>; imgRefs: Array<{ src: string; line: number }>; buttonTexts: Array<{ text: string; line: number }>; truncated: boolean } {
  const { tokens, truncated } = tokenizeHtml(text, MAX_HTML_NODES);
  const page: DigestPage = {
    file, title: '', coverage: 'static', headings: [], sections: [], nav: [], forms: [],
    states: [], inlineStyles: [], images: [], scriptsDetected: false, warnings: [],
  };
  const styleBlocks: Array<{ css: string; line: number }> = [];
  const linkRefs: Array<{ href: string; line: number }> = [];
  const imgRefs: Array<{ src: string; line: number }> = [];
  const buttonTexts: Array<{ text: string; line: number }> = [];
  interface Frame { tag: string; attrs: Record<string, string>; line: number; textParts: string[]; formIdx: number | null }
  const stack: Frame[] = [];
  let styleBuf: string[] | null = null, styleLine = 0;
  let scriptDepth = 0;
  const standaloneControls: DigestPage['forms'][number]['controls'] = [];
  let nodesSeen = 0;

  const currentForm = (): number | null => {
    for (let i = stack.length - 1; i >= 0; i--) if (stack[i].tag === 'form') return stack[i].formIdx;
    return null;
  };
  const inNav = (): boolean => stack.some(f => f.tag === 'nav');
  const pushControl = (tag: string, attrs: Record<string, string>, line: number) => {
    const stateBits = Object.keys(attrs).filter(k => STATE_ATTRS.has(k)).map(k => `${k}=${attrs[k] || 'true'}`);
    const control = { tag, type: attrs.type ?? null, name: attrs.name ?? null, state: stateBits.length ? stateBits.join(',') : null, line };
    const fi = currentForm();
    if (fi != null) page.forms[fi].controls.push(control);
    else standaloneControls.push(control);
  };

  for (const t of tokens) {
    if (++nodesSeen % 500 === 0) checkDeadline(deadline);
    if (scriptDepth > 0) {
      // 脚本内容绝不解析/执行：只等到闭合（检出即告警）
      if (t.close && t.tag === 'script') scriptDepth--;
      continue;
    }
    if (styleBuf !== null) {
      if (t.close && t.tag === 'style') { styleBlocks.push({ css: styleBuf.join(''), line: styleLine }); styleBuf = null; }
      else if (t.text !== null) styleBuf.push(t.text);
      continue;
    }
    if (t.text !== null) {
      const decoded = decodeEntities(t.text);
      for (const f of stack) if (CAPTURE_TEXT_TAGS.has(f.tag)) f.textParts.push(decoded);
      continue;
    }
    if (t.close) {
      // 容错闭合：弹到匹配标签（未匹配则忽略）
      let found = -1;
      for (let i = stack.length - 1; i >= 0; i--) if (stack[i].tag === t.tag) { found = i; break; }
      if (found < 0) continue;
      const closed = stack.splice(found);
      for (const f of closed) {
        const textContent = f.textParts.join('').replace(/\s+/g, ' ').trim();
        if (f.tag === 'title' && !page.title) page.title = textContent.slice(0, 500);
        if (/^h[1-6]$/.test(f.tag) && textContent) {
          page.headings.push({ level: Number(f.tag[1]), text: textContent.slice(0, 500), line: f.line });
        }
        if (f.tag === 'a' && inNavAt(stack, f)) {
          // nav 判定用闭合前栈（含自身）：href 记录，外部 URL 只记录不请求
          const href = f.attrs.href ?? '';
          if (href) page.nav.push({ text: textContent.slice(0, 200), href, external: isExternalUrl(href) });
        }
        if (f.tag === 'button' && textContent) {
          buttonTexts.push({ text: textContent.slice(0, 200), line: f.line });
        }
      }
      continue;
    }
    // 开标签
    const tag = t.tag, attrs = t.attrs;
    if (tag === 'script') {
      page.scriptsDetected = true;
      page.coverage = 'js-dynamic';
      if (!t.selfClose) scriptDepth++;
      continue;
    }
    if (tag === 'iframe' || Object.keys(attrs).some(k => /^on[a-z]/.test(k))) {
      page.scriptsDetected = true;
      page.coverage = 'js-dynamic';
    }
    if (tag === 'style' && !t.selfClose) { styleBuf = []; styleLine = t.line; continue; }
    if (tag === 'form') {
      page.forms.push({ action: attrs.action ?? null, method: attrs.method ?? null, controls: [] });
      stack.push({ tag, attrs, line: t.line, textParts: [], formIdx: page.forms.length - 1 });
      continue;
    }
    if (tag === 'input' || tag === 'select' || tag === 'textarea' || tag === 'button') pushControl(tag, attrs, t.line);
    if (tag === 'img') {
      const src = attrs.src ?? '';
      page.images.push({ src, alt: attrs.alt ?? null, width: numOrNull(attrs.width), height: numOrNull(attrs.height) });
      if (src) imgRefs.push({ src, line: t.line });
    }
    if (tag === 'link' && (attrs.rel ?? '').toLowerCase().includes('stylesheet') && attrs.href) {
      linkRefs.push({ href: attrs.href, line: t.line });
    }
    if (SEMANTIC_TAGS.has(tag)) page.sections.push({ tag, line: t.line });
    if (attrs.style) {
      page.inlineStyles.push({ selector: `inline:${file}#${t.index}`, decls: attrs.style.slice(0, 2000), line: t.line });
    }
    // 可识别状态：属性级事实 + class 提示（白名单词，标注为提示非断言）
    const sel = selectorOf(tag, attrs);
    for (const k of Object.keys(attrs)) {
      if (STATE_ATTRS.has(k)) page.states.push({ selector: sel, kind: 'attr', value: `${k}=${attrs[k] || 'true'}`, line: t.line });
      else if (/^aria-/.test(k)) page.states.push({ selector: sel, kind: 'attr', value: `${k}=${attrs[k]}`, line: t.line });
    }
    for (const c of (attrs.class ?? '').trim().split(/\s+/)) {
      if (CLASS_HINTS.has(c.toLowerCase())) page.states.push({ selector: sel, kind: 'class-hint', value: c, line: t.line });
    }
    if (!t.selfClose) stack.push({ tag, attrs, line: t.line, textParts: [], formIdx: null });
  }
  // 未闭合容错收尾：栈内捕获文本仍产出
  for (const f of stack) {
    const textContent = f.textParts.join('').replace(/\s+/g, ' ').trim();
    if (f.tag === 'title' && !page.title) page.title = textContent.slice(0, 500);
    if (/^h[1-6]$/.test(f.tag) && textContent) page.headings.push({ level: Number(f.tag[1]), text: textContent.slice(0, 500), line: f.line });
  }
  if (standaloneControls.length) page.forms.push({ action: null, method: null, controls: standaloneControls });
  if (page.scriptsDetected) {
    page.warnings.push({ code: 'JS_DYNAMIC_COVERAGE', file, detail: '检测到脚本/动态内容，静态解析覆盖不足；保留原文件与可确认样式' });
  }
  if (truncated) page.warnings.push({ code: 'BUDGET_TRUNCATED', file, detail: `HTML 节点超过 ${MAX_HTML_NODES} 预算，结构截断` });
  return { page, styleBlocks, linkRefs, imgRefs, buttonTexts, truncated };
}

/** a 闭合时判断是否位于 nav 内（闭合后栈 + 自身 attrs 无法回溯父级——用闭合前栈快照） */
function inNavAt(stackAfter: Array<{ tag: string }>, closedFrame: { tag: string }): boolean {
  // closedFrame 来自 nav 内时，其闭合弹栈前栈含 nav；弹栈后若 nav 仍在栈中或 closedFrame 本身是 nav 的后代。
  // 简化口径：闭合后栈仍含 nav，或 closedFrame 即 nav 内直接链接（nav 自身尚未闭合）
  return stackAfter.some(f => f.tag === 'nav') || closedFrame.tag === 'nav';
}

function numOrNull(v: string | undefined): number | null {
  if (v === undefined) return null;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/* ---------------- CSS 规则解析（变量/引用/主题/媒体查询，§7.3） ---------------- */

export interface CssParseOutput {
  ruleCount: number; declCount: number;
  variables: DigestTokenRef[];
  references: Array<{ from: { file: string; selector: string }; to: string; value: string; line: number }>;
  mediaQueries: Array<{ condition: string; file: string; ruleCount: number }>;
  imports: Array<{ url: string; line: number }>;
  colorFacts: DigestFact[];
  spacingFacts: DigestFact[];
  truncated: boolean;
}

const THEME_DARK_RE = /\[\s*data-theme\s*=\s*["']?dark["']?\s*\]|\.dark\b|:root\.dark\b/i;
const THEME_LIGHT_RE = /\[\s*data-theme\s*=\s*["']?light["']?\s*\]|\.light\b|:root\.light\b/i;
const COLOR_PROP_RE = /(^|-)(color|background|border|fill|stroke|outline)/i;
const SPACING_PROP_RE = /^(margin|padding|gap|row-gap|column-gap|inset)(-|$)/i;
const COLOR_VALUE_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/;

function stripCssComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '');
}

/** 找到与 openIdx 处 '{' 配对的 '}'（尊重引号）；未配对返回 text.length */
function matchBrace(text: string, openIdx: number): number {
  let depth = 0, quote: string | null = null;
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i];
    if (quote) { if (c === quote && text[i - 1] !== '\\') quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return i; }
  }
  return text.length;
}

function splitDecls(body: string): Array<{ prop: string; value: string }> {
  const out: Array<{ prop: string; value: string }> = [];
  let depth = 0, quote: string | null = null, start = 0;
  const push = (seg: string) => {
    const idx = seg.indexOf(':');
    if (idx <= 0) return;
    const prop = seg.slice(0, idx).trim().toLowerCase();
    const value = seg.slice(idx + 1).trim();
    if (prop && value) out.push({ prop, value });
  };
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (quote) { if (c === quote && body[i - 1] !== '\\') quote = null; continue; }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (c === '(') depth++;
    else if (c === ')') depth = Math.max(0, depth - 1);
    else if (c === ';' && depth === 0) { push(body.slice(start, i)); start = i + 1; }
  }
  push(body.slice(start));
  return out;
}

/** @import url 归一：剥 @import 前缀 / url() 包裹 / 首尾引号（OB-1514-01：外部 URL 判定前必须无引号残留） */
function normImportUrl(stmt: string): string {
  return stmt.replace(/^@import\s*/i, '').replace(/;.*$/, '')
    .replace(/^url\(\s*/i, '').replace(/\s*\)\s*$/, '')
    .replace(/^["']|["']$/g, '').trim();
}

export function parseCssText(file: string, rawText: string, deadline: number): CssParseOutput {
  const text = stripCssComments(rawText);
  const out: CssParseOutput = {
    ruleCount: 0, declCount: 0, variables: [], references: [], mediaQueries: [], imports: [],
    colorFacts: [], spacingFacts: [], truncated: false,
  };
  // 行号近似：按偏移累计换行
  const lineAt = (idx: number): number => {
    let line = 1;
    for (let i = 0; i < idx && i < text.length; i++) if (text[i] === '\n') line++;
    return line;
  };
  let declBudget = MAX_CSS_DECLS;

  const walk = (segment: string, base: number, media: string | null, theme: 'light' | 'dark' | null) => {
    let i = 0;
    while (i < segment.length) {
      if (declBudget <= 0) { out.truncated = true; return; }
      if (out.ruleCount % 100 === 0) checkDeadline(deadline);
      const brace = segment.indexOf('{', i);
      const semi = segment.indexOf(';', i);
      if (brace < 0) {
        // 尾部 @import 等无块语句
        if (semi >= 0) {
          const stmt = segment.slice(i, semi).trim();
          if (/^@import/i.test(stmt)) out.imports.push({ url: normImportUrl(stmt), line: lineAt(base + i) });
        }
        return;
      }
      if (semi >= 0 && semi < brace) {
        const stmt = segment.slice(i, semi).trim();
        if (/^@import/i.test(stmt)) out.imports.push({ url: normImportUrl(stmt), line: lineAt(base + i) });
        i = semi + 1;
        continue;
      }
      const prelude = segment.slice(i, brace).trim();
      const close = matchBrace(segment, brace);
      const body = segment.slice(brace + 1, close);
      const line = lineAt(base + i);
      if (/^@media/i.test(prelude)) {
        const condition = prelude.replace(/^@media\s*/i, '').trim();
        const innerTheme = /prefers-color-scheme\s*:\s*dark/i.test(condition) ? 'dark'
          : /prefers-color-scheme\s*:\s*light/i.test(condition) ? 'light' : theme;
        const before = out.ruleCount;
        walk(body, base + brace + 1, condition, innerTheme);
        out.mediaQueries.push({ condition, file, ruleCount: out.ruleCount - before });
      } else if (/^@(keyframes|font-face|supports|layer|container)/i.test(prelude)) {
        // 结构记录：嵌套规则继续走（keyframes 百分比选择器不产生变量语义）
        walk(body, base + brace + 1, media, theme);
        out.ruleCount++;
      } else if (prelude.startsWith('@')) {
        // 其它 at-rule（@charset 等）：跳过块
        out.ruleCount++;
      } else {
        out.ruleCount++;
        const ruleTheme = THEME_DARK_RE.test(prelude) ? 'dark' : THEME_LIGHT_RE.test(prelude) ? 'light' : theme;
        for (const d of splitDecls(body)) {
          if (declBudget-- <= 0) { out.truncated = true; break; }
          out.declCount++;
          if (d.prop.startsWith('--')) {
            const ref: DigestTokenRef = { name: d.prop, value: d.value.slice(0, 500), file, selector: prelude.slice(0, 200), line };
            out.variables.push(ref);
            if (ruleTheme === 'dark') out.variables.push({ ...ref, selector: `[dark] ${ref.selector}` });
            if (ruleTheme === 'light') out.variables.push({ ...ref, selector: `[light] ${ref.selector}` });
          }
          for (const vm of d.value.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,[^)]*)?\)/g)) {
            out.references.push({ from: { file, selector: prelude.slice(0, 200) }, to: vm[1], value: d.value.slice(0, 300), line });
          }
          if (COLOR_PROP_RE.test(d.prop) && COLOR_VALUE_RE.test(d.value)) {
            out.colorFacts.push({ kind: 'color', value: `${d.prop}: ${d.value.slice(0, 200)}`, file, line });
          }
          if (SPACING_PROP_RE.test(d.prop)) {
            out.spacingFacts.push({ kind: 'spacing', value: `${d.prop}: ${d.value.slice(0, 200)}`, file, line });
          }
        }
      }
      i = close + 1;
    }
  };
  walk(text, 0, null, null);
  // 主题变量覆盖表（去重选择器标记）
  return out;
}

/* ---------------- 图片文件头尺寸（纯函数，不解码不渲染，§7.4） ---------------- */

export function pngDimensions(b: Buffer): { width: number; height: number } | null {
  if (b.length < 24 || b.readUInt32BE(0) !== 0x89504e47) return null;
  if (b.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

export function jpegDimensions(b: Buffer): { width: number; height: number } | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    if (marker === 0xda) return null; // SOS 后无 SOF
    const len = b.readUInt16BE(i + 2);
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xc2) {
      return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) };
    }
    i += 2 + len;
  }
  return null;
}

export function webpDimensions(b: Buffer): { width: number; height: number } | null {
  if (b.length < 30 || b.subarray(0, 4).toString('ascii') !== 'RIFF' || b.subarray(8, 12).toString('ascii') !== 'WEBP') return null;
  const chunk = b.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X' && b.length >= 30) {
    return { width: 1 + (b[24] | (b[25] << 8) | (b[26] << 16)), height: 1 + (b[27] | (b[28] << 8) | (b[29] << 16)) };
  }
  if (chunk === 'VP8 ' && b.length >= 30) {
    // 帧头 3B + 起始码 9D 01 2A，随后 14bit 宽/高
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  }
  if (chunk === 'VP8L' && b.length >= 25) {
    if (b[20] !== 0x2f) return null;
    const bits = b.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

export function imageDimensions(name: string, bytes: Buffer): { width: number; height: number } | null {
  const ext = name.toLowerCase().split('.').pop() ?? '';
  if (ext === 'png') return pngDimensions(bytes);
  if (ext === 'jpg' || ext === 'jpeg') return jpegDimensions(bytes);
  if (ext === 'webp') return webpDimensions(bytes);
  // 扩展名不可信时按魔数兜底
  return pngDimensions(bytes) ?? jpegDimensions(bytes) ?? webpDimensions(bytes);
}

/* ---------------- SVG 静态结构（只读，拒绝 ENTITY，D12） ---------------- */

const SVG_SHAPES = new Set(['path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon']);

export function parseSvgStructure(file: string, text: string, deadline: number): DigestResult['svg'][number] {
  if (/<!ENTITY/i.test(text)) {
    throw new DigestParseError(`SVG「${file}」含 <!ENTITY 声明（XXE 风险），拒绝解析`, 'DIGEST_SVG_ENTITY');
  }
  const { tokens } = tokenizeHtml(text, MAX_HTML_NODES);
  let root: Record<string, string> | null = null;
  let shapeCount = 0;
  const texts: string[] = [];
  const colors = new Set<string>();
  let inText = false, textBuf: string[] = [];
  let seen = 0;
  for (const t of tokens) {
    if (++seen % 500 === 0) checkDeadline(deadline);
    if (t.text !== null) { if (inText) textBuf.push(decodeEntities(t.text)); continue; }
    if (t.close) {
      if (t.tag === 'text' && inText) {
        const s = textBuf.join('').replace(/\s+/g, ' ').trim();
        if (s) texts.push(s.slice(0, 200));
        inText = false; textBuf = [];
      }
      continue;
    }
    if (t.tag === 'svg' && !root) root = t.attrs;
    if (SVG_SHAPES.has(t.tag)) shapeCount++;
    if (t.tag === 'text' && !t.selfClose) { inText = true; textBuf = []; }
    for (const k of ['fill', 'stroke']) {
      const v = t.attrs[k];
      if (v && v !== 'none' && /^(#|rgb|hsl|[a-z]+$)/i.test(v)) colors.add(v.slice(0, 60));
    }
  }
  return {
    file, width: root?.width ?? null, height: root?.height ?? null, viewBox: root?.viewbox ?? null,
    shapeCount, texts: texts.slice(0, 50), colors: [...colors].sort().slice(0, 50),
  };
}

/* ---------------- ZIP 严格管线（资产包：同 DTC-02 红线，无令牌门槛，§7.1②） ---------------- */

const NESTED_EXTS = new Set(['zip', 'jar', 'war', 'ear', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'rar', '7z']);
const SCRIPT_EXTS = new Set(['js', 'mjs', 'cjs', 'sh', 'bash', 'bat', 'cmd', 'ps1', 'py', 'rb', 'pl', 'php', 'exe', 'dll', 'so', 'vbs', 'wsf', 'scr', 'com', 'msi', 'jar', 'class']);

/** REQ-2026-1599（DTC-03 §7.1①）：视觉输入扩展名白名单；独立资产其余扩展 = 忽略+告警（IGNORED_NON_VISUAL） */
const VISUAL_EXTS = new Set(['html', 'htm', 'css', 'png', 'jpg', 'jpeg', 'webp', 'svg', 'zip']);

interface ZipUniverse { files: Map<string, Buffer>; ignored: Array<{ path: string; reason: string }>; candidates: string[] }

function isNestedMagic(b: Buffer): boolean {
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] >= 0x03 && b[2] <= 0x08 && b[3] % 2 === 0) return true;
  if (b.length >= 6 && b[0] === 0x37 && b[1] === 0x7a && b[2] === 0xbc && b[3] === 0xaf && b[4] === 0x27 && b[5] === 0x1c) return true;
  if (b.length >= 3 && b.subarray(0, 3).toString('ascii') === 'Rar') return true;
  if (b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b) return true;
  return false;
}

function inspectAssetZip(zipName: string, bytes: Buffer, deadline: number): ZipUniverse {
  if (bytes.byteLength === 0) throw new DigestParseError(`资源包「${zipName}」内容为空`, 'DIGEST_ZIP_INVALID');
  if (bytes.byteLength > MAX_DS_ZIP_BYTES) {
    throw new DigestParseError(`资源包「${zipName}」超过 20MiB 限额`, 'DIGEST_LIMIT_EXPANDED');
  }
  let entries: ZipEntry[];
  try {
    entries = parseCentralDirectory(bytes);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new DigestParseError(`资源包「${zipName}」结构无效：${msg}`, 'DIGEST_ZIP_INVALID');
  }
  const fileEntries = entries.filter(e => !e.isDir);
  if (fileEntries.length > MAX_DS_FILE_COUNT) {
    throw new DigestParseError(`资源包「${zipName}」超过 ${MAX_DS_FILE_COUNT} 个文件`, 'DIGEST_LIMIT_COUNT');
  }
  const declaredTotal = fileEntries.reduce((s, e) => s + e.uncompSize, 0);
  if (declaredTotal > MAX_DS_EXPANDED_BYTES) {
    throw new DigestParseError(`资源包「${zipName}」展开后超过 80MiB 限额`, 'DIGEST_LIMIT_EXPANDED');
  }
  const seen = new Set<string>(), seenLower = new Set<string>();
  const violations: string[] = [];
  for (const e of entries) {
    const checkBytes = e.isDir ? e.nameBytes.subarray(0, e.nameBytes.length - 1) : e.nameBytes;
    const unsafe = dsPathUnsafeReason(checkBytes);
    if (unsafe) { violations.push(`${e.name}: ${unsafe}`); continue; }
    if (seen.has(e.name) || seenLower.has(e.name.toLowerCase())) violations.push(`${e.name}: 路径重复（含大小写碰撞）`);
    seen.add(e.name); seenLower.add(e.name.toLowerCase());
    if (!e.isDir) {
      if (e.flags & 0x1) violations.push(`${e.name}: 加密条目`);
      const mode = e.externalAttrs >>> 16;
      if ((mode & 0xf000) === 0xa000) violations.push(`${e.name}: 符号链接`);
      const ext = e.name.toLowerCase().split('.').pop() ?? '';
      if (NESTED_EXTS.has(ext)) violations.push(`${e.name}: 嵌套压缩包`);
    }
  }
  if (violations.length) {
    const code: DigestParseErrorCode = violations.some(v => v.includes('加密')) ? 'DIGEST_ENCRYPTED'
      : violations.some(v => v.includes('符号链接')) ? 'DIGEST_SYMLINK'
      : violations.some(v => v.includes('嵌套')) ? 'DIGEST_NESTED_ARCHIVE'
      : violations.some(v => v.includes('路径')) ? 'DIGEST_PATH_UNSAFE' : 'DIGEST_ZIP_INVALID';
    throw new DigestParseError(`资源包「${zipName}」安全红线拒绝（${violations.length} 项）：${violations.slice(0, 5).join('；')}`, code);
  }
  const files = new Map<string, Buffer>();
  const ignored: Array<{ path: string; reason: string }> = [];
  const candidates: string[] = [];
  for (const e of fileEntries) {
    checkDeadline(deadline);
    let data: Buffer;
    try {
      data = extractEntry(bytes, e);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new DigestParseError(`资源包「${zipName}」条目「${e.name}」提取失败：${msg}`, 'DIGEST_ZIP_CORRUPT');
    }
    if (isNestedMagic(data)) {
      throw new DigestParseError(`资源包「${zipName}」条目「${e.name}」为嵌套压缩包（魔数）`, 'DIGEST_NESTED_ARCHIVE');
    }
    const ext = e.name.toLowerCase().split('.').pop() ?? '';
    if (SCRIPT_EXTS.has(ext)) {
      ignored.push({ path: e.name, reason: '脚本/可执行内容不作为解析输入（永不执行、不外发）' });
      continue;
    }
    files.set(e.name, data);
    if (ext === 'html' || ext === 'htm') candidates.push(e.name);
  }
  return { files, ignored, candidates: candidates.sort() };
}

/* ---------------- 规范侧令牌归一（DS JSON 平铺/$value/value 嵌套 + DS CSS 变量） ---------------- */

export function normalizeDsJsonTokens(json: unknown, file: string): DigestTokenRef[] {
  const out: DigestTokenRef[] = [];
  const walk = (node: unknown, path: string[]) => {
    if (node === null || node === undefined) return;
    if (typeof node !== 'object') {
      if (path.length) out.push({ name: path.join('.'), value: String(node).slice(0, 500), file, keyPath: path.join('.') });
      return;
    }
    if (Array.isArray(node)) {
      if (path.length) out.push({ name: path.join('.'), value: JSON.stringify(node).slice(0, 500), file, keyPath: path.join('.') });
      return;
    }
    const o = node as Record<string, unknown>;
    const leaf = o.$value ?? o.value;
    if (leaf !== undefined && leaf !== null && typeof leaf !== 'object' && path.length) {
      out.push({ name: path.join('.'), value: String(leaf).slice(0, 500), file, keyPath: path.join('.') });
      return;
    }
    for (const k of Object.keys(o).sort()) {
      if (k.startsWith('$')) continue;
      walk(o[k], [...path, k]);
    }
  };
  walk(json, []);
  return out;
}

function tokenKey(name: string): string {
  return name.replace(/^--/, '');
}

/* ---------------- 引用解析（包内相对路径；外部 URL 只记录不请求） ---------------- */

function posixNormalize(path: string): string {
  const segs: string[] = [];
  for (const s of path.split('/')) {
    if (s === '' || s === '.') continue;
    if (s === '..') { if (segs.length) segs.pop(); continue; }
    segs.push(s);
  }
  return segs.join('/');
}

function resolveRef(fromPath: string, ref: string, universe: Map<string, Buffer>, zipFiles: Map<string, Buffer> | null): 'external' | string | null {
  const clean = ref.split('#')[0].split('?')[0].trim();
  if (!clean) return null;
  if (isExternalUrl(clean)) return 'external';
  if (zipFiles) {
    const baseDir = fromPath.includes('/') ? fromPath.slice(0, fromPath.lastIndexOf('/') + 1) : '';
    const joined = posixNormalize(baseDir + clean);
    if (zipFiles.has(joined)) return joined;
    if (universe.has(clean)) return clean;
    return null;
  }
  if (universe.has(clean)) return clean;
  const base = clean.split('/').pop() ?? clean;
  if (universe.has(base)) return base;
  return null;
}

/* ---------------- 主管线 ---------------- */

export function parseDesignDigest(input: DigestParseInput, deadline: number): { result: DigestResult; status: 'ok' | 'partial'; sources: DigestSources } {
  const warnings: DigestWarning[] = [];
  const facts: DigestFact[] = [];
  const missing: DigestMissing[] = [];
  const externalRefs: DigestResult['externalRefs'] = [];
  const pages: DigestPage[] = [];
  const ignoredAll: Array<{ file: string; path: string; reason: string }> = [];
  const zipUniverses: Array<{ zipName: string; u: ZipUniverse }> = [];
  const standalone = new Map<string, DigestInputFile>();
  const dsFiles: DigestInputFile[] = [];
  const entryCandidates: string[] = [];
  let inputFailed = 0, inputOk = 0;
  /** REQ-2026-1599：非视觉独立资料忽略计数（忽略≠解析失败，不计 inputFailed；供全失败聚合文案点名） */
  let ignoredNonVisual = 0;
  /** 输入级结构化错误（全部失败时传播首个具体码——红线/损坏包反馈可定位，验收 2） */
  const inputErrors: DigestParseError[] = [];

  const extOf = (n: string) => n.toLowerCase().split('.').pop() ?? '';

  // ① 分类 + ② ZIP 管线（单包失败不阻断其余输入——部分成功语义 S3）
  for (const f of input.files) {
    checkDeadline(deadline);
    if (f.origin === 'ds') { dsFiles.push(f); inputOk++; continue; }
    const ext = extOf(f.name);
    if (ext === 'zip') {
      try {
        const u = inspectAssetZip(f.name, f.bytes, deadline);
        zipUniverses.push({ zipName: f.name, u });
        for (const ig of u.ignored) ignoredAll.push({ file: f.name, path: ig.path, reason: ig.reason });
        for (const c of u.candidates) if (!entryCandidates.includes(c)) entryCandidates.push(c);
        inputOk++;
      } catch (e) {
        inputFailed++;
        const code = e instanceof DigestParseError ? e.code : 'DIGEST_ZIP_INVALID';
        warnings.push({ code, file: f.name, detail: e instanceof Error ? e.message : String(e) });
        if (e instanceof DigestParseError) {
          if (e.code === 'DIGEST_ENTRY_REQUIRED') throw e;
          inputErrors.push(e);
        }
      }
      continue;
    }
    // REQ-2026-1599（DTC-03 §7.1①⑧）：非视觉独立资料 = 忽略+告警——点名文件与覆盖原因，入 sources.ignored；
    // 不入 standalone/universe（不参与引用解析与任何产出），不计入可用产出（设计 delta §4.1）
    if (!VISUAL_EXTS.has(ext)) {
      const reason = ext === 'md'
        ? 'Markdown 文本说明非视觉设计输入，静态解析不覆盖'
        : `非视觉设计输入（${ext}），静态解析不覆盖`;
      warnings.push({ code: 'IGNORED_NON_VISUAL', file: f.name, detail: reason });
      ignoredAll.push({ file: f.name, path: f.name, reason });
      ignoredNonVisual++;
      continue;
    }
    standalone.set(f.name, f);
    inputOk++;
  }
  entryCandidates.sort();

  // 入口裁决（多入口需用户指定，需求 1）
  let entryPath = input.entryPath;
  if (entryCandidates.length > 1 && !entryPath) {
    throw new DigestParseError(
      `资源包存在 ${entryCandidates.length} 个 HTML 入口，请先指定入口再解析`,
      'DIGEST_ENTRY_REQUIRED', entryCandidates);
  }
  if (entryPath && entryCandidates.length && !entryCandidates.includes(entryPath)) {
    throw new DigestParseError(`指定的入口「${entryPath}」不在资源包候选中`, 'DIGEST_ENTRY_INVALID', entryCandidates);
  }
  if (!entryPath && entryCandidates.length === 1) entryPath = entryCandidates[0];

  // 可用文件全集（独立资产 + 包内文件；规范侧独立命名空间）
  const universe = new Map<string, Buffer>();
  for (const [name, f] of standalone) universe.set(name, f.bytes);
  const zipOf = (path: string): { zipName: string; u: ZipUniverse } | null => {
    for (const z of zipUniverses) if (z.u.files.has(path)) return z;
    return null;
  };

  // ③ HTML 逐页解析（入口优先，≤MAX_DIGEST_PAGES）
  interface PageJob { file: string; text: string; zip: { zipName: string; u: ZipUniverse } | null }
  const pageJobs: PageJob[] = [];
  const pushHtml = (file: string, bytes: Buffer, zip: { zipName: string; u: ZipUniverse } | null) => {
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      inputFailed++;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file, detail: '不是合法 UTF-8 文本，跳过' });
      return;
    }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text.slice(0, 4096))) {
      inputFailed++;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file, detail: '含二进制控制字符，疑似伪装 HTML，跳过' });
      return;
    }
    pageJobs.push({ file, text, zip });
  };
  for (const [name, f] of [...standalone.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (extOf(name) === 'html' || extOf(name) === 'htm') pushHtml(name, f.bytes, null);
  }
  for (const z of zipUniverses) {
    const htmls = [...z.u.files.keys()].filter(p => extOf(p) === 'html' || extOf(p) === 'htm').sort();
    // 入口页排首
    htmls.sort((a, b) => (a === entryPath ? -1 : b === entryPath ? 1 : a.localeCompare(b)));
    for (const p of htmls) pushHtml(p, z.u.files.get(p)!, z);
  }
  const styleJobs: Array<{ file: string; css: string; zip: { zipName: string; u: ZipUniverse } | null }> = [];
  const linkCheck: Array<{ fromFile: string; href: string; line: number; zip: { zipName: string; u: ZipUniverse } | null }> = [];
  const imgCheck: Array<{ fromFile: string; src: string; line: number; zip: { zipName: string; u: ZipUniverse } | null }> = [];
  let pageCount = 0;
  for (const job of pageJobs) {
    checkDeadline(deadline);
    if (pageCount >= MAX_DIGEST_PAGES) {
      warnings.push({ code: 'BUDGET_TRUNCATED', file: job.file, detail: `页面数超过 ${MAX_DIGEST_PAGES} 上限，未解析` });
      continue;
    }
    try {
      const { page, styleBlocks, linkRefs, imgRefs, buttonTexts } = parseHtmlDocument(job.file, job.text, deadline);
      pages.push(page);
      pageCount++;
      inputOk++;
      for (const sb of styleBlocks) styleJobs.push({ file: job.file, css: sb.css, zip: job.zip });
      for (const l of linkRefs) linkCheck.push({ fromFile: job.file, href: l.href, line: l.line, zip: job.zip });
      for (const im of imgRefs) imgCheck.push({ fromFile: job.file, src: im.src, line: im.line, zip: job.zip });
      warnings.push(...page.warnings);
      if (page.title) facts.push({ kind: 'title', value: page.title, file: job.file, line: 1 });
      for (const h of page.headings) facts.push({ kind: 'heading', value: `h${h.level}: ${h.text}`, file: job.file, line: h.line });
      for (const bt of buttonTexts) facts.push({ kind: 'control', value: `button: ${bt.text}`, file: job.file, line: bt.line });
      for (const form of page.forms) for (const c of form.controls) {
        if (c.tag === 'button' || (c.tag === 'input' && ['button', 'submit', 'reset'].includes(c.type ?? ''))) {
          facts.push({ kind: 'control', value: `button${c.name ? `[name=${c.name}]` : ''}${c.state ? `（${c.state}）` : ''}`, file: job.file, line: c.line });
        }
      }
    } catch (e) {
      if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
      inputFailed++;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file: job.file, detail: e instanceof Error ? e.message : String(e) });
    }
  }

  // ④ CSS 逐文件解析（本地 + 包内 + 内嵌 <style>；规范侧单独汇总）
  const cssOutputs: Array<{ file: string; out: CssParseOutput }> = [];
  const pushCss = (file: string, bytes: Buffer, zip: { zipName: string; u: ZipUniverse } | null) => {
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch {
      inputFailed++;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file, detail: 'CSS 不是合法 UTF-8 文本，跳过' });
      return;
    }
    try {
      const out = parseCssText(file, text, deadline);
      cssOutputs.push({ file, out });
      inputOk++;
      if (out.truncated) warnings.push({ code: 'BUDGET_TRUNCATED', file, detail: `CSS 声明超过 ${MAX_CSS_DECLS} 预算，截断` });
      facts.push(...out.colorFacts, ...out.spacingFacts);
    } catch (e) {
      if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
      inputFailed++;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  for (const [name, f] of [...standalone.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (extOf(name) === 'css') pushCss(name, f.bytes, null);
  }
  for (const z of zipUniverses) {
    for (const p of [...z.u.files.keys()].filter(p => extOf(p) === 'css').sort()) pushCss(p, z.u.files.get(p)!, z);
  }
  for (const sj of styleJobs) {
    try {
      const out = parseCssText(sj.file, sj.css, deadline);
      cssOutputs.push({ file: `${sj.file}#style`, out });
      if (out.truncated) warnings.push({ code: 'BUDGET_TRUNCATED', file: sj.file, detail: '内嵌样式声明超预算，截断' });
      facts.push(...out.colorFacts, ...out.spacingFacts);
    } catch (e) {
      if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
      warnings.push({ code: 'INPUT_PARSE_FAILED', file: sj.file, detail: `内嵌样式解析失败：${e instanceof Error ? e.message : String(e)}` });
    }
  }
  // 规范侧 CSS/JSON（令牌来源，不参与页面引用解析）
  const specTokens: DigestTokenRef[] = [];
  const specCssOutputs: Array<{ file: string; out: CssParseOutput }> = [];
  for (const f of dsFiles.sort((a, b) => a.name.localeCompare(b.name))) {
    checkDeadline(deadline);
    const ext = extOf(f.name);
    if (ext === 'css') {
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(f.bytes);
        const out = parseCssText(f.name, text, deadline);
        specCssOutputs.push({ file: f.name, out });
        specTokens.push(...out.variables
          .filter(v => !(v.selector ?? '').startsWith('[dark]') && !(v.selector ?? '').startsWith('[light]'))
          .map(v => ({ ...v, file: f.name })));
      } catch (e) {
        if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
        warnings.push({ code: 'INPUT_PARSE_FAILED', file: f.name, detail: `规范 CSS 解析失败：${e instanceof Error ? e.message : String(e)}` });
      }
    } else if (ext === 'json') {
      try {
        const json: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(f.bytes));
        specTokens.push(...normalizeDsJsonTokens(json, f.name));
      } catch (e) {
        if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
        warnings.push({ code: 'INPUT_PARSE_FAILED', file: f.name, detail: '规范 JSON 令牌解析失败（非法 JSON/UTF-8）' });
      }
    }
  }

  // ⑤ 图片（尺寸/用途/关联页面/标注合并）
  const images: DigestResult['images'] = [];
  const imgRefsByTarget = new Map<string, Set<string>>();
  for (const ic of imgCheck) {
    const resolved = resolveRef(ic.fromFile, ic.src, universe, ic.zip?.u.files ?? null);
    if (resolved === 'external') { externalRefs.push({ kind: 'img', url: ic.src, fromFile: ic.fromFile, line: ic.line }); continue; }
    if (resolved === null) {
      missing.push({ kind: 'img', name: ic.src, fromFile: ic.fromFile, line: ic.line });
      continue;
    }
    if (!imgRefsByTarget.has(resolved)) imgRefsByTarget.set(resolved, new Set());
    imgRefsByTarget.get(resolved)!.add(ic.fromFile);
  }
  const pushImage = (name: string, bytes: Buffer, purpose: string) => {
    const dims = imageDimensions(name, bytes);
    if (!dims) warnings.push({ code: 'INPUT_PARSE_FAILED', file: name, detail: '图片文件头损坏或格式不符，尺寸未知（不阻断）' });
    else facts.push({ kind: 'image-size', value: `${name}: ${dims.width}x${dims.height}`, file: name, line: 0 });
    images.push({
      name, width: dims?.width ?? null, height: dims?.height ?? null, purpose,
      refs: [...(imgRefsByTarget.get(name) ?? [])].sort(),
      annotations: input.annotations[name] ?? {},
    });
  };
  for (const [name, f] of [...standalone.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (['png', 'jpg', 'jpeg', 'webp'].includes(extOf(name))) pushImage(name, f.bytes, f.purpose ?? 'design');
  }
  for (const z of zipUniverses) {
    for (const p of [...z.u.files.keys()].filter(p => ['png', 'jpg', 'jpeg', 'webp'].includes(extOf(p))).sort()) {
      pushImage(p, z.u.files.get(p)!, 'design');
    }
  }

  // ⑥ SVG 静态结构
  const svg: DigestResult['svg'] = [];
  const pushSvg = (file: string, bytes: Buffer) => {
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      svg.push(parseSvgStructure(file, text, deadline));
      inputOk++;
    } catch (e) {
      if (e instanceof DigestParseError && e.code === 'DIGEST_PARSE_TIMEOUT') throw e;
      inputFailed++;
      warnings.push({ code: e instanceof DigestParseError ? e.code : 'INPUT_PARSE_FAILED', file, detail: e instanceof Error ? e.message : String(e) });
    }
  };
  for (const [name, f] of [...standalone.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (extOf(name) === 'svg') pushSvg(name, f.bytes);
  }
  for (const z of zipUniverses) {
    for (const p of [...z.u.files.keys()].filter(p => extOf(p) === 'svg').sort()) pushSvg(p, z.u.files.get(p)!);
  }

  // link/@import 引用检查（缺失提示；外部只记录）
  for (const lc of linkCheck) {
    const resolved = resolveRef(lc.fromFile, lc.href, universe, lc.zip?.u.files ?? null);
    if (resolved === 'external') externalRefs.push({ kind: 'link', url: lc.href, fromFile: lc.fromFile, line: lc.line });
    else if (resolved === null) missing.push({ kind: 'link', name: lc.href, fromFile: lc.fromFile, line: lc.line });
  }
  for (const { file, out } of cssOutputs) {
    for (const imp of out.imports) {
      const url = imp.url.replace(/^url\(\s*["']?|["']?\s*\)$/g, '');
      const zip = zipOf(file);
      const resolved = resolveRef(file, url, universe, zip?.u.files ?? null);
      if (resolved === 'external') externalRefs.push({ kind: 'import', url, fromFile: file, line: imp.line });
      else if (resolved === null) missing.push({ kind: 'import', name: url, fromFile: file, line: imp.line });
    }
  }

  // ⑦ 令牌汇总与冲突（页面 vs 规范，两侧来源定位到文件，D10）
  const pageVars: DigestTokenRef[] = [];
  const allRefs: Array<{ from: { file: string; selector: string }; to: string; line: number }> = [];
  const mediaQueries: DigestResult['styles']['mediaQueries'] = [];
  const themes: DigestResult['styles']['themes'] = { light: [], dark: [] };
  const styleFiles: DigestResult['styles']['files'] = [];
  for (const { file, out } of cssOutputs) {
    styleFiles.push({ file, ruleCount: out.ruleCount, declCount: out.declCount });
    pageVars.push(...out.variables.filter(v => !(v.selector ?? '').startsWith('[dark]') && !(v.selector ?? '').startsWith('[light]')));
    for (const v of out.variables) {
      if ((v.selector ?? '').startsWith('[dark]')) themes.dark.push({ ...v, selector: v.selector!.replace(/^\[dark\]\s*/, '') });
      else if ((v.selector ?? '').startsWith('[light]')) themes.light.push({ ...v, selector: v.selector!.replace(/^\[light\]\s*/, '') });
    }
    allRefs.push(...out.references.map(r => ({ from: r.from, to: r.to, line: r.line })));
    mediaQueries.push(...out.mediaQueries);
  }
  for (const { file, out } of specCssOutputs) {
    mediaQueries.push(...out.mediaQueries);
    for (const v of out.variables) {
      if ((v.selector ?? '').startsWith('[dark]')) themes.dark.push({ ...v, file, selector: v.selector!.replace(/^\[dark\]\s*/, '') });
      else if ((v.selector ?? '').startsWith('[light]')) themes.light.push({ ...v, file, selector: v.selector!.replace(/^\[light\]\s*/, '') });
    }
  }
  const definedNames = new Set<string>([
    ...pageVars.map(v => tokenKey(v.name)),
    ...specTokens.map(v => tokenKey(v.name)),
  ]);
  const references: DigestResult['styles']['references'] = allRefs.map(r => ({
    from: r.from, to: r.to, resolved: definedNames.has(tokenKey(r.to)),
  }));
  for (const r of allRefs) {
    if (!definedNames.has(tokenKey(r.to))) missing.push({ kind: 'var', name: r.to, fromFile: r.from.file, line: r.line });
  }
  // 冲突：同名（去 -- 前缀）不同值 → 两侧来源
  const specByKey = new Map<string, DigestTokenRef[]>();
  for (const t of specTokens) {
    const k = tokenKey(t.name);
    if (!specByKey.has(k)) specByKey.set(k, []);
    specByKey.get(k)!.push(t);
  }
  const conflicts: DigestConflict[] = [];
  const pageByKey = new Map<string, DigestTokenRef[]>();
  for (const v of pageVars) {
    const k = tokenKey(v.name);
    if (!pageByKey.has(k)) pageByKey.set(k, []);
    pageByKey.get(k)!.push(v);
  }
  for (const [k, pageRefs] of [...pageByKey.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const specRefs = specByKey.get(k);
    if (!specRefs) continue;
    const pageValues = new Set(pageRefs.map(v => v.value.trim()));
    const specValues = new Set(specRefs.map(v => v.value.trim()));
    const differs = [...pageValues].some(pv => ![...specValues].includes(pv));
    if (differs) conflicts.push({ name: k, pageSources: pageRefs, specSources: specRefs });
  }
  // missing 去重排序（确定性）
  const missingDedup = new Map<string, DigestMissing>();
  for (const m of missing) missingDedup.set(`${m.kind}|${m.name}|${m.fromFile}|${m.line}`, m);
  const missingSorted = [...missingDedup.values()].sort((a, b) =>
    a.kind.localeCompare(b.kind) || a.fromFile.localeCompare(b.fromFile) || a.name.localeCompare(b.name) || a.line - b.line);
  const warningsSorted = warnings.sort((a, b) => a.file.localeCompare(b.file) || a.code.localeCompare(b.code));

  // 可用输出判定（S3）：≥1 页/样式/图片尺寸/SVG 结构；REQ-2026-1599 对齐 S3 字面——
  // 规范侧 CSS 解析成功（specCssOutputs）= CSS 样式文件解析成功，计入可用产出（设计 delta §4.2；不扩至 JSON 令牌）
  const usable = pages.length > 0 || styleFiles.length > 0
    || images.some(i => i.width !== null) || svg.length > 0
    || specCssOutputs.length > 0;
  if (!usable) {
    // 全部失败：有结构化输入错误（红线/损坏包）→ 传播首个具体码（IR3，反馈可定位，验收 2）；否则聚合原因
    if (inputErrors.length) throw inputErrors[0];
    // REQ-2026-1599（设计 delta §4.3）：聚合点名忽略文件与覆盖原因 + 忽略计数，不再匿名。
    // 长度预算：单条明细 ≤140 字符、明细总长 ≤440 字符 → 整条 ≤500（parse_error slice(0,500) 不截掉点名信息）
    const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
    const ignoredWs = warningsSorted.filter(w => w.code === 'IGNORED_NON_VISUAL');
    const otherWs = warningsSorted.filter(w => w.code !== 'IGNORED_NON_VISUAL');
    const bits: string[] = ignoredWs.slice(0, 3).map(w => clip(`${w.file}（${w.detail}）`, 140));
    if (ignoredWs.length > 3) bits.push(`等共 ${ignoredWs.length} 份非视觉资料已忽略，详见设计资料清单`);
    for (const w of otherWs.slice(0, 3)) bits.push(clip(`${w.file}: ${w.detail}`, 140));
    const detail = clip(bits.join('；'), 440);
    throw new DigestParseError(
      `全部输入均无法产出可用解析结果（${inputFailed} 份失败，${ignoredNonVisual} 份非视觉资料已忽略）：${detail || '无有效 HTML/CSS/图片/SVG 输入'}`,
      'DIGEST_ALL_INPUTS_FAILED');
  }
  const status: 'ok' | 'partial' = (inputFailed > 0 || warningsSorted.length > 0) ? 'partial' : 'ok';

  const summary = buildSummary(pages, styleFiles, images, svg, conflicts, missingSorted, warningsSorted, entryPath);
  const result: DigestResult = {
    schemaVersion: 1,
    parserVersion: PARSER_VERSION,
    sources: {
      manifestId: input.manifestId, manifestVersion: input.manifestVersion,
      designSystemVersionId: input.designSystemVersionId, entryPath,
      files: input.files.map(f => ({ name: f.name, kind: f.origin, version: f.version, sha256: f.sha256 }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    pages,
    styles: {
      files: styleFiles,
      variables: pageVars.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file)),
      references: references.sort((a, b) => a.from.file.localeCompare(b.from.file) || a.to.localeCompare(b.to)),
      mediaQueries: mediaQueries.sort((a, b) => a.file.localeCompare(b.file) || a.condition.localeCompare(b.condition)),
      themes: {
        light: themes.light.sort((a, b) => a.name.localeCompare(b.name)),
        dark: themes.dark.sort((a, b) => a.name.localeCompare(b.name)),
      },
    },
    images: images.sort((a, b) => a.name.localeCompare(b.name)),
    svg: svg.sort((a, b) => a.file.localeCompare(b.file)),
    tokens: {
      page: pageVars.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file)),
      spec: specTokens.sort((a, b) => a.name.localeCompare(b.name) || a.file.localeCompare(b.file)),
      conflicts,
    },
    missing: missingSorted,
    externalRefs: externalRefs.sort((a, b) => a.fromFile.localeCompare(b.fromFile) || a.kind.localeCompare(b.kind) || a.url.localeCompare(b.url)),
    warnings: warningsSorted,
    facts: facts.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind) || a.value.localeCompare(b.value)),
    roleViews: {
      design: { tokens: { page: pageVars, spec: specTokens, conflicts }, themes, images },
      frontend: { pages: pages.map(p => ({ file: p.file, title: p.title, coverage: p.coverage, headings: p.headings, forms: p.forms, states: p.states, nav: p.nav })) },
      qa: { facts, missing: missingSorted, conflicts, warnings: warningsSorted },
    },
    summary,
  };
  const sources: DigestSources = {
    manifest: input.manifestId != null ? {
      id: input.manifestId, version: input.manifestVersion ?? 0,
      items: input.files.filter(f => f.origin === 'asset').map(f => ({
        name: f.name, purpose: f.purpose ?? 'design', version: f.version, sha256: f.sha256, size: f.bytes.byteLength,
      })).sort((a, b) => a.name.localeCompare(b.name)),
    } : null,
    designSystem: input.designSystemVersionId != null ? {
      versionId: input.designSystemVersionId,
      files: dsFiles.map(f => ({ path: f.name, sha256: f.sha256, size: f.bytes.byteLength })).sort((a, b) => a.path.localeCompare(b.path)),
    } : null,
    entryPath,
    entryCandidates,
    annotations: input.annotations,
    ignored: ignoredAll.sort((a, b) => a.file.localeCompare(b.file) || a.path.localeCompare(b.path)),
  };
  return { result, status, sources };
}

function buildSummary(pages: DigestPage[], styleFiles: Array<{ file: string }>, images: DigestResult['images'],
  svg: DigestResult['svg'], conflicts: DigestConflict[], missing: DigestMissing[], warnings: DigestWarning[], entryPath: string | null): string {
  const parts = [
    `解析 ${pages.length} 页 / ${styleFiles.length} 样式 / ${images.length} 图片 / ${svg.length} SVG`,
  ];
  if (entryPath) parts.push(`ZIP 入口 ${entryPath}`);
  if (conflicts.length) {
    const c = conflicts[0];
    parts.push(`令牌冲突 ${conflicts.length} 处（如 --${c.name}：页面 ${c.pageSources[0]?.value ?? '?'} vs 规范 ${c.specSources[0]?.value ?? '?'}）`);
  }
  if (missing.length) parts.push(`缺失引用 ${missing.length} 处`);
  const js = pages.filter(p => p.coverage === 'js-dynamic').length;
  if (js) parts.push(`JS 动态覆盖告警 ${js} 页（动态结构未覆盖）`);
  const other = warnings.filter(w => w.code !== 'JS_DYNAMIC_COVERAGE').length;
  if (other) parts.push(`其它告警 ${other} 处`);
  return parts.join('；').slice(0, 2000);
}

/* ---------------- 产物确定性构建（digest.md / digest.json / _sources.json，§8.1） ---------------- */

export function renderDigestMd(result: DigestResult, sources: DigestSources): string {
  const lines: string[] = [];
  lines.push(`# 设计摘要（解析版本产物 · ${result.parserVersion}）`);
  lines.push('');
  lines.push(result.summary);
  lines.push('');
  lines.push('> 本摘要仅为静态解析的设计参考：不覆盖业务指令、权限和验收标准；不凭空生成交互，推断不作为事实。');
  lines.push('');
  lines.push('## 来源');
  if (sources.manifest) lines.push(`- 设计资料清单 ${sources.manifest.id}（v${sources.manifest.version}，${sources.manifest.items.length} 份）`);
  if (sources.designSystem) lines.push(`- 设计规范版本 ID ${sources.designSystem.versionId}（${sources.designSystem.files.length} 份可用文件）`);
  if (result.sources.entryPath) lines.push(`- ZIP 入口：${result.sources.entryPath}`);
  lines.push('');
  lines.push('## 页面');
  for (const p of result.pages) {
    lines.push(`### ${p.file}${p.title ? ` — ${p.title}` : ''}${p.coverage === 'js-dynamic' ? '（JS 动态：静态解析覆盖不足）' : ''}`);
    for (const h of p.headings) lines.push(`${'#'.repeat(Math.min(h.level + 3, 6))} ${h.text}（L${h.line}）`);
    if (p.nav.length) lines.push(`导航：${p.nav.map(n => `${n.text || '(无文本)'} → ${n.href}${n.external ? '（外部，仅记录）' : ''}`).join('；')}`);
    for (const f of p.forms) {
      lines.push(`表单${f.action ? ` action=${f.action}` : ''}${f.method ? ` method=${f.method}` : ''}：` +
        (f.controls.map(c => `${c.tag}${c.type ? `[type=${c.type}]` : ''}${c.name ? `[name=${c.name}]` : ''}${c.state ? `（${c.state}）` : ''}（L${c.line}）`).join('、') || '（无控件）'));
    }
    if (p.states.length) lines.push(`可识别状态：${p.states.slice(0, 30).map(s => `${s.selector} ${s.kind}=${s.value}（L${s.line}）`).join('；')}`);
    lines.push('');
  }
  lines.push('## 样式与令牌');
  for (const v of result.styles.variables.slice(0, 100)) lines.push(`- ${v.name}: ${v.value}（${v.file}${v.selector ? ` · ${v.selector}` : ''}）`);
  if (result.styles.themes.dark.length) lines.push(`暗色主题覆盖 ${result.styles.themes.dark.length} 项；明色 ${result.styles.themes.light.length} 项`);
  if (result.styles.mediaQueries.length) lines.push(`媒体查询：${result.styles.mediaQueries.map(m => `${m.condition}（${m.file}，${m.ruleCount} 规则）`).join('；')}`);
  lines.push('');
  if (result.tokens.conflicts.length) {
    lines.push('## 令牌冲突（规范 vs 页面，两侧来源）');
    lines.push('| 令牌 | 页面来源 | 规范来源 |');
    lines.push('|---|---|---|');
    for (const c of result.tokens.conflicts) {
      lines.push(`| ${c.name} | ${c.pageSources.map(s => `${s.file}: ${s.value}`).join('；')} | ${c.specSources.map(s => `${s.file}: ${s.value}`).join('；')} |`);
    }
    lines.push('');
  }
  if (result.missing.length) {
    lines.push('## 缺失引用');
    for (const m of result.missing) lines.push(`- ${m.kind} ${m.name}（来源 ${m.fromFile}${m.line ? ` L${m.line}` : ''}）`);
    lines.push('');
  }
  if (result.externalRefs.length) {
    lines.push('## 外部引用（仅记录，零请求）');
    for (const e of result.externalRefs) lines.push(`- ${e.kind} ${e.url}（来源 ${e.fromFile}${e.line ? ` L${e.line}` : ''}）`);
    lines.push('');
  }
  lines.push('## 图片');
  for (const i of result.images) {
    const ann = [i.annotations.theme, i.annotations.viewport, i.annotations.scale, i.annotations.state].filter(Boolean).join('/');
    lines.push(`- ${i.name}: ${i.width ?? '?'}x${i.height ?? '?'} · 用途 ${i.purpose}${i.refs.length ? ` · 关联页面 ${i.refs.join('、')}` : ''}${ann ? ` · 标注 ${ann}` : ''}`);
  }
  lines.push('');
  if (result.svg.length) {
    lines.push('## SVG（静态结构）');
    for (const s of result.svg) lines.push(`- ${s.file}: ${s.width ?? '?'}x${s.height ?? '?'} viewBox=${s.viewBox ?? '-'} 形状 ${s.shapeCount} 文本 ${s.texts.length} 色值 ${s.colors.join('、') || '-'}`);
    lines.push('');
  }
  if (result.warnings.length) {
    lines.push('## 告警');
    for (const w of result.warnings) lines.push(`- [${w.code}] ${w.file}: ${w.detail}`);
    lines.push('');
  }
  lines.push('## 可确认事实（全部带来源）');
  lines.push('| 类别 | 值 | 来源 |');
  lines.push('|---|---|---|');
  for (const f of result.facts.slice(0, 200)) lines.push(`| ${f.kind} | ${f.value.replace(/\|/g, '\\|')} | ${f.file}${f.line ? `:${f.line}` : ''} |`);
  lines.push('');
  return lines.join('\n');
}

export interface DigestFile { path: string; bytes: Buffer; sha256: string; size: number; contentType: string }

/** 三份产物确定性构建：解析落库与派发重建共用（sha 恒等，§8.1） */
export function buildDigestFiles(result: DigestResult, sources: DigestSources): DigestFile[] {
  const mk = (path: string, text: string, contentType: string): DigestFile => {
    const bytes = Buffer.from(text, 'utf8');
    return { path, bytes, sha256: sha256Hex(bytes), size: bytes.byteLength, contentType };
  };
  return [
    mk('digest.md', renderDigestMd(result, sources), 'text/markdown'),
    mk('digest.json', canonicalDigestJson(result), 'application/json'),
    mk('_sources.json', canonicalDigestJson(sources), 'application/json'),
  ];
}