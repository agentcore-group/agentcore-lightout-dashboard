import { inflateRawSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { sniffImageMime } from './task-comparison';

/**
 * 设计规范 ZIP 安全校验与提取（REQ-2026-1513 / DTC-02，设计 §6）。
 * 契约唯一来源：docs/design/2026-12-14-req-2026-1513-design-system.md。
 * 零新增 npm 依赖（TL 派发「零新增 npm 依赖优先」，设计 v1.1 D5 修订）：
 * 纯 TS 严格中央目录解析 + node:zlib inflateRawSync（maxOutputLength 防 zip-bomb）+ 自实现 CRC32。
 * 严格拒绝一切不可完全理解的形态：zip64、多卷、非 store/deflate 压缩、加密、符号链接、
 * 不安全路径、嵌套包、超限、CRC/尺寸不符——宁可误拒不可误放（安全面窄于通用解压库）。
 * 红线：全程内存 Buffer，不落盘、不起子进程、不 eval、不执行任何包内脚本；
 * 错误只携带元数据（路径/原因/计数），绝不携带文件内容。
 */

/* ---------------- 常量（前后端镜像，设计 §3.3） ---------------- */

export const MAX_DS_FILE_COUNT = 200;
export const MAX_DS_EXPANDED_BYTES = 80 * 1024 * 1024;
export const MAX_DS_ZIP_BYTES = 20 * 1024 * 1024;
/** 上传请求体上限（20MiB base64 膨胀 + JSON 开销余量，同 DTC-01 式） */
export const DS_BODY_LIMIT = 28 * 1024 * 1024;
/** zod 结构上限：ceil(20MiB/3)*4 */
export const MAX_DS_BASE64_CHARS = 27_962_028;
export const MAX_DS_PATH_CHARS = 255;
/** 任务正文文件表上限（全量清单以 _inventory.json 任务文件承载，设计 D10） */
export const DS_BODY_TABLE_ROWS = 30;

export type DsFileKind = 'style' | 'token' | 'doc' | 'icon' | 'font';

/** 可用文件清单条目（inventory.files JSONB 形态；派发/下载重提取时逐份 sha256 比对） */
export interface DsInventoryFile {
  path: string;
  kind: DsFileKind;
  size: number;
  sha256: string;
}
export interface DsIgnoredItem { path: string; reason: string }
export interface DsInventory {
  files: DsInventoryFile[];
  ignored: DsIgnoredItem[];
  stats: {
    entryCount: number; dirCount: number; usableCount: number;
    ignoredCount: number; totalExpandedBytes: number;
  };
}

/** 扩展名 → kind 白名单（设计 §6.3；白名单外 → 忽略项） */
const EXT_KIND: Record<string, DsFileKind> = {
  css: 'style', json: 'token',
  md: 'doc', txt: 'doc', html: 'doc', htm: 'doc',
  svg: 'icon', png: 'icon', jpg: 'icon', jpeg: 'icon', webp: 'icon', ico: 'icon',
  woff: 'font', woff2: 'font', ttf: 'font', otf: 'font',
};
/** kind/扩展名 → 归一 MIME（派发上传 contentType 与下载响应同口径） */
export const DS_EXT_MIME: Record<string, string> = {
  css: 'text/css', json: 'application/json',
  md: 'text/markdown', txt: 'text/plain', html: 'text/html', htm: 'text/html',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', ico: 'image/x-icon',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf',
};
/** 可内联预览 MIME（仅已验证位图；SVG/HTML/CSS/JSON/字体永不内联，设计 §5.6） */
export const DS_PREVIEWABLE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** 嵌套包扩展名（大小写不敏感；整包拒绝，设计 §6.2） */
const NESTED_EXTS = new Set(['zip', 'jar', 'war', 'ear', 'gz', 'tgz', 'bz2', 'xz', 'tar', 'rar', '7z']);
/** 脚本/可执行扩展名（忽略项：永不派发、永不执行，设计 §6.4） */
const SCRIPT_EXTS = new Set([
  'js', 'ts', 'mjs', 'cjs', 'sh', 'bash', 'bat', 'cmd', 'ps1', 'exe', 'dll', 'so',
  'py', 'rb', 'pl', 'php', 'com', 'scr', 'msi', 'app', 'deb', 'rpm',
]);
/** 系统垃圾文件（忽略项） */
const JUNK_NAMES = new Set(['.ds_store', 'thumbs.db', 'desktop.ini']);

/* ---------------- 错误类型（400 结构化，仿 AssetInvalidError 先例） ---------------- */

export type DsZipErrorCode =
  | 'DS_CONTENT_INVALID' | 'DS_ZIP_TOO_LARGE' | 'DS_ZIP_INVALID' | 'DS_ZIP_CORRUPT'
  | 'DS_LIMIT_COUNT' | 'DS_LIMIT_EXPANDED' | 'DS_PATH_UNSAFE' | 'DS_ENCRYPTED'
  | 'DS_SYMLINK' | 'DS_NESTED_ARCHIVE' | 'DS_NO_TOKEN_FILE' | 'DS_SHA256_MISMATCH';

/** ZIP 语义校验错误：路由 catch → 400 结构化 {code,entries,entryTotal}。
 *  不 extends AdapterError——输入校验属 400 语义；detail/entries 只含元数据。 */
export class DsZipError extends Error {
  readonly code = 'DS_INVALID';
  constructor(
    detail: string,
    public readonly reason: DsZipErrorCode,
    public readonly entries: Array<{ path: string; reason: string }> = [],
    public readonly entryTotal?: number,
  ) {
    super(detail);
    this.name = 'DsZipError';
  }
}

/* ---------------- CRC32（ZIP 多项式 0xEDB88320，查表法） ---------------- */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 严格中央目录解析 ---------------- */

export interface ZipEntry {
  nameBytes: Buffer;
  name: string;          // UTF-8 解码后的路径（目录已去尾部 /；合法性在 inspect 阶段裁决）
  isDir: boolean;
  flags: number;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  externalAttrs: number;
  localOffset: number;
}

function invalid(detail: string): DsZipError {
  return new DsZipError(detail, 'DS_ZIP_INVALID');
}
function corrupt(detail: string): DsZipError {
  return new DsZipError(detail, 'DS_ZIP_CORRUPT');
}

/** 路径安全检查（设计 §6.2）：返回拒绝原因，null = 安全。目录名先去掉尾部 /。 */
export function dsPathUnsafeReason(raw: Buffer): string | null {
  let name: string;
  try {
    name = new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    return '文件名不是合法 UTF-8';
  }
  if (name.length > MAX_DS_PATH_CHARS) return `路径超过 ${MAX_DS_PATH_CHARS} 字符`;
  if (/[\x00-\x1f\x7f]/.test(name)) return '路径含控制字符';
  if (name.includes('\\')) return '路径含反斜杠';
  if (name.startsWith('/')) return '绝对路径';
  if (/^[A-Za-z]:/.test(name)) return '盘符绝对路径';
  const segs = name.split('/');
  for (const s of segs) {
    if (s === '') return '空路径段';
    if (s === '..') return '路径含 .. 越界段';
    if (s === '.') return '路径含 . 段';
  }
  return null;
}

/** EOCD 定位 + 中央目录枚举（严格：拒绝 zip64/多卷/截断/尾随垃圾）。
 *  限额（≤20MiB/≤200 文件/≤80MiB 展开）使 zip64 永不必要——直接拒绝而非支持（设计 v1.1 D5）。 */
export function parseCentralDirectory(buf: Buffer): ZipEntry[] {
  if (buf.length < 22) throw invalid('不是有效的 ZIP 文件（长度不足）');
  // EOCD 扫描：签名 PK\x05\x06，注释 ≤65535，从尾部向前找
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= minPos; i--) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) { eocd = i; break; }
  }
  if (eocd < 0) throw invalid('不是有效的 ZIP 文件（缺少中央目录结束记录）');
  const commentLen = buf.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLen !== buf.length) throw invalid('ZIP 结构不完整（尾随数据或注释长度不符）');
  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entriesDisk = buf.readUInt16LE(eocd + 8);
  const entriesTotal = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) throw invalid('不支持多卷 ZIP');
  if (entriesTotal === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
    throw invalid('不支持 zip64 格式（包限额内无需 zip64，请用普通 ZIP 重新打包）');
  }
  if (cdOffset + cdSize > eocd) throw corrupt('中央目录范围越界');
  const entries: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < entriesTotal; i++) {
    if (p + 46 > cdOffset + cdSize) throw corrupt('中央目录条目截断');
    if (buf.readUInt32LE(p) !== 0x02014b50) throw corrupt('中央目录条目签名不符');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen2 = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    if (diskStart !== 0) throw invalid('不支持多卷 ZIP');
    if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localOffset === 0xFFFFFFFF) {
      throw invalid('不支持 zip64 格式（包限额内无需 zip64，请用普通 ZIP 重新打包）');
    }
    const nameBytes = buf.subarray(p + 46, p + 46 + nameLen);
    if (nameBytes.length !== nameLen) throw corrupt('中央目录文件名截断');
    const rawName = nameBytes.toString('utf8');
    const isDir = rawName.endsWith('/');
    entries.push({
      nameBytes, name: isDir ? rawName.slice(0, -1) : rawName, isDir,
      flags, method, crc, compSize, uncompSize, externalAttrs, localOffset,
    });
    p += 46 + nameLen + extraLen + commentLen2;
  }
  if (p !== cdOffset + cdSize) throw corrupt('中央目录尺寸不符');
  return entries;
}

/** 单条目提取（本地头核验 + store/deflate + 尺寸/CRC 双校验；zip-bomb 第二道裁决） */
export function extractEntry(buf: Buffer, e: ZipEntry): Buffer {
  const off = e.localOffset;
  if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) throw corrupt(`「${e.name}」本地文件头缺失或损坏`);
  const nameLen = buf.readUInt16LE(off + 26);
  const extraLen = buf.readUInt16LE(off + 28);
  if (!buf.subarray(off + 30, off + 30 + nameLen).equals(e.nameBytes)) throw corrupt(`「${e.name}」本地头与中央目录文件名不符`);
  const dataStart = off + 30 + nameLen + extraLen;
  const comp = buf.subarray(dataStart, dataStart + e.compSize);
  if (comp.length !== e.compSize) throw corrupt(`「${e.name}」压缩数据截断`);
  let data: Buffer;
  if (e.method === 0) {
    data = Buffer.from(comp);
  } else if (e.method === 8) {
    try {
      // maxOutputLength = 声明尺寸+1：实际展开超声明即抛 ERR_BUFFER_TOO_LARGE（zip-bomb 防线）
      data = inflateRawSync(comp, { maxOutputLength: e.uncompSize + 1 });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') {
        throw new DsZipError(`「${e.name}」实际展开超过声明尺寸（疑似压缩炸弹），已拒绝`, 'DS_LIMIT_EXPANDED',
          [{ path: e.name, reason: '实际展开超过声明尺寸' }]);
      }
      throw corrupt(`「${e.name}」deflate 解压失败（数据损坏）`);
    }
  } else {
    throw invalid(`「${e.name}」使用了不支持的压缩方法（仅支持 store/deflate）`);
  }
  if (data.length !== e.uncompSize) throw corrupt(`「${e.name}」展开尺寸与声明不符`);
  if (crc32(data) !== e.crc) throw corrupt(`「${e.name}」CRC32 校验失败（数据损坏）`);
  return data;
}

/* ---------------- 内容有效性（设计 §6.4，尽力而为口径成文） ---------------- */

function decodeTextStrict(bytes: Buffer): string | null {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text)) return null;
    return text;
  } catch {
    return null;
  }
}

/** CSS 有效：UTF-8 严格 + 无二进制 + 剥注释非空 + 花括号配对 + 至少一条声明或 @ 规则 */
function cssInvalidReason(bytes: Buffer): string | null {
  const text = decodeTextStrict(bytes);
  if (text === null) return 'CSS 内容无效（编码损坏或混入二进制）';
  const stripped = text.replace(/\/\*[\s\S]*?\*\//g, '').trim();
  if (!stripped) return 'CSS 内容无效（空文件或仅注释）';
  const open = (stripped.match(/\{/g) || []).length;
  const close = (stripped.match(/\}/g) || []).length;
  if (open !== close) return 'CSS 内容无效（花括号不配对）';
  if (!/[A-Za-z_-][A-Za-z0-9_-]*\s*:/.test(stripped) && !/@/.test(stripped)) {
    return 'CSS 内容无效（无任何声明或 @ 规则）';
  }
  return null;
}

/** JSON 令牌有效：UTF-8 严格 + JSON.parse 成功 + 非空对象（非数组/标量，≥1 键；schema 不可知，设计 S3/§6.4） */
function jsonInvalidReason(bytes: Buffer): string | null {
  const text = decodeTextStrict(bytes);
  if (text === null) return 'JSON 内容无效（编码损坏或混入二进制）';
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return 'JSON 解析失败';
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v) || Object.keys(v as object).length === 0) {
    return 'JSON 不是非空令牌对象';
  }
  return null;
}

/** 位图魔数核验（内联预览前提，DTC-01 同纪律）；svg 文本结构核验；字体轻魔数（尽力而为） */
function iconFontInvalidReason(ext: string, bytes: Buffer): string | null {
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'webp') {
    const expect = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
    if (sniffImageMime(bytes) !== expect) return '位图内容与扩展名不符';
    return null;
  }
  if (ext === 'svg') {
    const text = decodeTextStrict(bytes);
    if (text === null) return 'SVG 内容无效（编码损坏或混入二进制）';
    if (/<!ENTITY/i.test(text)) return 'SVG 含实体声明（安全拒绝）';
    if (!/<svg[\s>]/i.test(text)) return 'SVG 缺少 <svg> 根元素';
    return null;
  }
  if (ext === 'ico') {
    if (!(bytes.length >= 4 && bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 1 && bytes[3] === 0)) return 'ICO 魔数不符';
    return null;
  }
  if (ext === 'woff') return bytes.subarray(0, 4).toString('ascii') === 'wOFF' ? null : 'WOFF 魔数不符';
  if (ext === 'woff2') return bytes.subarray(0, 4).toString('ascii') === 'wOF2' ? null : 'WOFF2 魔数不符';
  if (ext === 'ttf' || ext === 'otf') {
    if (bytes.length < 4) return '字体魔数不符';
    const sig = bytes.subarray(0, 4).toString('ascii');
    const hex = bytes.readUInt32BE(0);
    if (sig === 'OTTO' || sig === 'true' || sig === 'ttcf' || hex === 0x00010000) return null;
    return '字体魔数不符';
  }
  return null;
}

function extOf(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  const i = base.lastIndexOf('.');
  return i >= 0 ? base.slice(i + 1).toLowerCase() : '';
}

/** 嵌套包魔数（PK 系 + 常见归档魔数兜底，防伪装扩展名） */
function hasArchiveMagic(bytes: Buffer): boolean {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08))) return true;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) return true;            // gzip
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'BZh') return true;  // bzip2
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'Rar!') return true; // rar
  if (bytes.length >= 4 && bytes[0] === 0x37 && bytes[1] === 0x7a && bytes[2] === 0xbc && bytes[3] === 0xaf) return true; // 7z
  if (bytes.length >= 6 && bytes[0] === 0xfd && bytes.subarray(1, 6).toString('ascii') === '7zXZ\x00') return true;       // xz
  return false;
}
/* ---------------- 校验管线（设计 §6.1，顺序即裁决顺序） ---------------- */

export interface DsUsableFile extends DsInventoryFile { bytes: Buffer; mime: string }
export interface DsZipInspection { inventory: DsInventory; usable: DsUsableFile[] }

/** 上传校验主管线：包级限额 → 条目枚举与红线 → 逐条目提取（尺寸/CRC/炸弹）→
 *  分类与内容校验 → 令牌门槛 → inventory。任一红线整包拒绝（DsZipError → 路由 400 结构化）。 */
export function inspectDesignSystemZip(bytes: Buffer): DsZipInspection {
  // ① 包级
  if (bytes.byteLength === 0) throw new DsZipError('规范包内容为空', 'DS_CONTENT_INVALID');
  if (bytes.byteLength > MAX_DS_ZIP_BYTES) {
    throw new DsZipError(`规范包不能超过 20MiB（实际 ${(bytes.byteLength / (1024 * 1024)).toFixed(1)}MiB）`, 'DS_ZIP_TOO_LARGE');
  }
  const magicOk = bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b
    && ((bytes[2] === 0x03 && bytes[3] === 0x04) || (bytes[2] === 0x05 && bytes[3] === 0x06) || (bytes[2] === 0x07 && bytes[3] === 0x08));
  if (!magicOk) throw new DsZipError('不是有效的 ZIP 文件（魔数不符）', 'DS_ZIP_INVALID');
  const entries = parseCentralDirectory(bytes);

  // ② 条目枚举限额（先于读字节裁决）
  const fileEntries = entries.filter(e => !e.isDir);
  if (fileEntries.length > MAX_DS_FILE_COUNT) {
    throw new DsZipError(`规范包最多 ${MAX_DS_FILE_COUNT} 个文件（实际 ${fileEntries.length} 个）`, 'DS_LIMIT_COUNT');
  }
  const declaredTotal = fileEntries.reduce((s, e) => s + e.uncompSize, 0);
  if (declaredTotal > MAX_DS_EXPANDED_BYTES) {
    throw new DsZipError(`规范包展开后合计不能超过 80MiB（声明 ${(declaredTotal / (1024 * 1024)).toFixed(1)}MiB）`, 'DS_LIMIT_EXPANDED');
  }

  // ③ 逐条目红线（读字节之前可裁决的先裁决；同类违规收集后整包拒绝）
  const violations: Array<{ path: string; reason: string; code: DsZipErrorCode }> = [];
  const seen = new Set<string>();
  const seenLower = new Set<string>();
  for (const e of entries) {
    // 目录条目名含尾部 /（如 tokens/）：路径检查前先去掉，避免误判空路径段
    const checkBytes = e.isDir ? e.nameBytes.subarray(0, e.nameBytes.length - 1) : e.nameBytes;
    const unsafe = dsPathUnsafeReason(checkBytes);
    if (unsafe) { violations.push({ path: e.name.slice(0, MAX_DS_PATH_CHARS), reason: unsafe, code: 'DS_PATH_UNSAFE' }); continue; }
    const key = e.name;
    const lower = e.name.toLowerCase();
    if (seen.has(key) || seenLower.has(lower)) {
      violations.push({ path: key, reason: '规范化后路径重复（含大小写碰撞）', code: 'DS_PATH_UNSAFE' });
      continue;
    }
    seen.add(key); seenLower.add(lower);
    if (e.flags & 0x01) { violations.push({ path: key, reason: '条目已加密', code: 'DS_ENCRYPTED' }); continue; }
    const unixMode = e.externalAttrs >>> 16;
    if ((unixMode & 0xF000) === 0xA000) { violations.push({ path: key, reason: '符号链接条目', code: 'DS_SYMLINK' }); continue; }
    if (!e.isDir && NESTED_EXTS.has(extOf(key))) {
      violations.push({ path: key, reason: '嵌套压缩包', code: 'DS_NESTED_ARCHIVE' });
    }
  }
  if (violations.length) {
    const first = violations[0];
    const group = violations.filter(v => v.code === first.code);
    const label: Record<string, string> = {
      DS_PATH_UNSAFE: '不安全路径', DS_ENCRYPTED: '加密条目', DS_SYMLINK: '符号链接', DS_NESTED_ARCHIVE: '嵌套压缩包',
    };
    throw new DsZipError(
      `规范包包含${label[first.code] || '违规条目'}，已拒绝（${group.length} 处）`,
      first.code, group.map(v => ({ path: v.path, reason: v.reason })), violations.length);
  }

  // ④⑤ 逐条目提取 + 分类与内容校验（实际字节累计二次裁决展开限额）
  const files: DsUsableFile[] = [];
  const ignored: DsIgnoredItem[] = [];
  let actualTotal = 0;
  let dirCount = 0;
  for (const e of entries) {
    if (e.isDir) { dirCount++; continue; }
    const data = extractEntry(bytes, e);
    actualTotal += data.length;
    if (actualTotal > MAX_DS_EXPANDED_BYTES) {
      throw new DsZipError('规范包展开后合计不能超过 80MiB（实际字节裁决）', 'DS_LIMIT_EXPANDED');
    }
    if (hasArchiveMagic(data)) {
      throw new DsZipError('规范包包含嵌套压缩包（内容魔数检出），已拒绝', 'DS_NESTED_ARCHIVE',
        [{ path: e.name, reason: '内容为压缩包（伪装扩展名）' }]);
    }
    const ext = extOf(e.name);
    const base = e.name.slice(e.name.lastIndexOf('/') + 1).toLowerCase();
    const kind = EXT_KIND[ext];
    if (JUNK_NAMES.has(base) || e.name.startsWith('__MACOSX/') || e.name.includes('/__MACOSX/')) {
      ignored.push({ path: e.name, reason: '系统文件已忽略' });
      continue;
    }
    if (SCRIPT_EXTS.has(ext)) {
      ignored.push({ path: e.name, reason: '脚本/可执行内容不作为规范资料（永不执行）' });
      continue;
    }
    if (!kind) {
      ignored.push({ path: e.name, reason: '不支持的文件类型' });
      continue;
    }
    let reason: string | null = null;
    if (kind === 'style') reason = cssInvalidReason(data);
    else if (kind === 'token') reason = jsonInvalidReason(data);
    else if (kind === 'doc') {
      if (decodeTextStrict(data) === null) reason = '文档内容无效（编码损坏或混入二进制）';
    } else reason = iconFontInvalidReason(ext, data);
    if (reason) { ignored.push({ path: e.name, reason }); continue; }
    files.push({
      path: e.name, kind, size: data.length, sha256: sha256Hex(data),
      bytes: data, mime: DS_EXT_MIME[ext] || 'application/octet-stream',
    });
  }

  // ⑥ 令牌门槛：至少一份有效 CSS 或 JSON 令牌
  if (!files.some(f => f.kind === 'style' || f.kind === 'token')) {
    throw new DsZipError('规范包至少需要一份有效的 CSS 或 JSON 令牌文件', 'DS_NO_TOKEN_FILE');
  }

  // ⑦ inventory（files 按 path 排序，落库即持久化校验结果）
  files.sort((a, b) => a.path.localeCompare(b.path));
  ignored.sort((a, b) => a.path.localeCompare(b.path));
  const inventory: DsInventory = {
    files: files.map(f => ({ path: f.path, kind: f.kind, size: f.size, sha256: f.sha256 })),
    ignored,
    stats: {
      entryCount: entries.length, dirCount, usableCount: files.length,
      ignoredCount: ignored.length, totalExpandedBytes: actualTotal,
    },
  };
  return { inventory, usable: files };
}

/** 派发/下载重提取：从原始 ZIP 按 inventory 逐份提取可用文件并 sha256 比对（防存储损坏扩散）。
 *  不符 → DsZipError(DS_SHA256_MISMATCH)（调用方映射 422/中止派发）。仅提取 inventory 内可用文件，
 *  忽略项（含脚本）绝不返回（分发侧红线，设计 D6）。 */
export function extractUsableFiles(bytes: Buffer, inventory: DsInventory): DsUsableFile[] {
  const entries = parseCentralDirectory(bytes);
  const byName = new Map(entries.filter(e => !e.isDir).map(e => [e.name, e]));
  const out: DsUsableFile[] = [];
  for (const it of inventory.files) {
    const e = byName.get(it.path);
    if (!e) throw new DsZipError(`规范包缺少清单文件「${it.path}」，无法分发`, 'DS_SHA256_MISMATCH');
    const data = extractEntry(bytes, e);
    const sha = sha256Hex(data);
    if (sha !== it.sha256 || data.length !== it.size) {
      throw new DsZipError(`规范文件「${it.path}」校验失败（与上传时清单不符），已拒绝分发`, 'DS_SHA256_MISMATCH');
    }
    out.push({ ...it, bytes: data, mime: DS_EXT_MIME[extOf(it.path)] || 'application/octet-stream' });
  }
  return out;
}

/** 单文件重提取（下载/预览）：path 必须命中 inventory 可用文件（调用方先 404 裁决） */
export function extractSingleFile(bytes: Buffer, inventory: DsInventory, path: string): DsUsableFile {
  const it = inventory.files.find(f => f.path === path);
  if (!it) throw new DsZipError(`文件「${path}」不在可用清单内`, 'DS_SHA256_MISMATCH');
  const entries = parseCentralDirectory(bytes);
  const e = entries.find(x => !x.isDir && x.name === path);
  if (!e) throw new DsZipError(`规范包缺少清单文件「${path}」`, 'DS_SHA256_MISMATCH');
  const data = extractEntry(bytes, e);
  if (sha256Hex(data) !== it.sha256 || data.length !== it.size) {
    throw new DsZipError(`规范文件「${path}」校验失败（与上传时清单不符）`, 'DS_SHA256_MISMATCH');
  }
  return { ...it, bytes: data, mime: DS_EXT_MIME[extOf(path)] || 'application/octet-stream' };
}
