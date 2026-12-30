import { inflateRawSync, deflateRawSync } from 'node:zlib';
import { AdapterError } from '../domain/ports';

/**
 * REQ-2026-1693 团队模板包 ZIP 读写（设计 docs/design/2026-12-22-req-2026-1693-dev-team-offline-zip.md §2.7/§3.2）：
 * - 读：手写最小 ZIP 解析（零第三方依赖），流式解压按实际写出字节计数（zlib maxOutputLength），
 *   拒绝加密位/分卷/zip64/符号链接/重复条目/路径穿越/解压超限/压缩率异常；不信任 central directory 声明值。
 * - 写：确定性打包——条目按路径字典序、固定 DOS 时间戳（1980-01-01 00:00:00）、UTF-8 标志位统一、
 *   deflate 固定级别 9、不写 extra field/注释/zip64。同源素材重复构建产物字节一致（AC1）。
 * 本模块为纯函数，不做 DB/网络 IO；错误一律 AdapterError（中文 detail，全局映射 422）。
 */

/* ==================== CRC32（ZIP 标准多项式） ==================== */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ==================== 路径安全（S3，内外层同规则） ==================== */

/** 条目名安全校验：UTF-8、正斜杠、无绝对路径/`..` 段/反斜杠/盘符/控制字符 */
export function assertSafeEntryName(name: string): void {
  if (!name || name.length > 512) throw new AdapterError('模板包包含非法路径（疑似路径穿越），已拒绝');
  if (/[\u0000-\u001f\u007f]/.test(name)) throw new AdapterError('模板包包含非法路径（疑似路径穿越），已拒绝');
  if (name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) {
    throw new AdapterError('模板包包含非法路径（疑似路径穿越），已拒绝');
  }
  if (name.split('/').some(seg => seg === '..' || seg === '.')) {
    throw new AdapterError('模板包包含非法路径（疑似路径穿越），已拒绝');
  }
}

/* ==================== 安全读取 ==================== */

export interface ZipEntry { name: string; data: Buffer }

export interface ZipReadLimits {
  /** 条目数上限（外层 64 / 单个 skill zip 内层 512） */
  maxEntries: number;
  /** 逐条目解压后字节上限（按实际写出字节计数，不信任声明值） */
  maxEntryBytes: (name: string) => number;
  /** 解压总量上限 */
  maxTotalBytes: number;
  /** 压缩率上限（解压后/压缩前，含整体），缺省 100 */
  maxRatio?: number;
}

const BOMB_MSG = '模板包解压后超过大小上限，已拒绝（疑似压缩炸弹）';
const RATIO_MSG = '模板包压缩率异常（超过 100:1），已拒绝';
const BAD_ZIP_MSG = '不是有效的 ZIP 文件';
const ENC_MSG = '不支持加密或分卷压缩包';

interface CentralEntry {
  name: string; flags: number; method: number; crc: number;
  compSize: number; uncompSize: number; externalAttrs: number; localOffset: number;
}

/** 读取 ZIP：结构/路径/限额/压缩率/CRC 全校验；任一失败整体拒绝（不落半截数据） */
export function readZip(buf: Buffer, limits: ZipReadLimits): ZipEntry[] {
  const maxRatio = limits.maxRatio ?? 100;
  if (buf.length < 22 || buf.readUInt32LE(0) !== 0x04034b50) throw new AdapterError(BAD_ZIP_MSG);

  // EOCD：从尾部向前搜索（注释最长 65535）
  let eocd = -1;
  const scanFrom = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= scanFrom; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new AdapterError(BAD_ZIP_MSG);
  // zip64 EOCD locator 紧邻 EOCD 之前 → 拒绝
  if (eocd >= 20 && buf.readUInt32LE(eocd - 20) === 0x07064b50) throw new AdapterError(ENC_MSG);
  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const entryCount = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (diskNo !== 0 || cdDisk !== 0) throw new AdapterError(ENC_MSG);
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new AdapterError(ENC_MSG);
  if (entryCount > limits.maxEntries) throw new AdapterError('模板包条目数超限');
  if (cdOffset + cdSize > buf.length) throw new AdapterError(BAD_ZIP_MSG);

  // central directory 逐条目
  const entries: CentralEntry[] = [];
  const seen = new Set<string>();
  let p = cdOffset;
  for (let i = 0; i < entryCount; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new AdapterError(BAD_ZIP_MSG);
    const versionNeeded = buf.readUInt16LE(p + 6) & 0xff;
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const uncompSize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const externalAttrs = buf.readUInt32LE(p + 38);
    const localOffset = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen + extraLen + commentLen > buf.length) throw new AdapterError(BAD_ZIP_MSG);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    if (flags & 1) throw new AdapterError(ENC_MSG);                 // 加密位
    if (versionNeeded > 20) throw new AdapterError(ENC_MSG);        // zip64/AES 等更高版本需求
    if (method !== 0 && method !== 8) throw new AdapterError(BAD_ZIP_MSG);
    if (((externalAttrs >>> 16) & 0xf000) === 0xa000) {
      throw new AdapterError('模板包包含非法条目（符号链接），已拒绝');
    }
    assertSafeEntryName(name);
    if (name.endsWith('/')) throw new AdapterError('模板包结构不完整：不允许目录条目');
    const fold = name.toLowerCase();
    if (seen.has(name) || seen.has(fold)) throw new AdapterError('模板包存在重复文件条目');
    seen.add(name); seen.add(fold);
    entries.push({ name, flags, method, crc, compSize, uncompSize, externalAttrs, localOffset });
    p += 46 + nameLen + extraLen + commentLen;
  }

  // 逐条目解压（按实际写出字节计数）
  const out: ZipEntry[] = [];
  let total = 0, totalComp = 0;
  for (const e of entries) {
    const cap = limits.maxEntryBytes(e.name);
    const off = e.localOffset;
    if (off + 30 > buf.length || buf.readUInt32LE(off) !== 0x04034b50) throw new AdapterError(BAD_ZIP_MSG);
    const lNameLen = buf.readUInt16LE(off + 26);
    const lExtraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + lNameLen + lExtraLen;
    if (dataStart + e.compSize > buf.length) throw new AdapterError(BAD_ZIP_MSG);
    const comp = buf.subarray(dataStart, dataStart + e.compSize);
    let data: Buffer;
    if (e.method === 0) {
      if (comp.length > cap) throw new AdapterError(BOMB_MSG);
      data = Buffer.from(comp);
    } else {
      try {
        // maxOutputLength：zlib 按实际解压输出计数，超限即抛 ERR_BUFFER_TOO_LARGE（压缩炸弹防线）
        data = inflateRawSync(comp, { maxOutputLength: cap });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new AdapterError(BOMB_MSG);
        throw new AdapterError(BAD_ZIP_MSG);
      }
    }
    if (data.length !== e.uncompSize) throw new AdapterError(`文件 ${e.name} 的解压大小与目录声明不符，包可能已被篡改`);
    if (crc32(data) !== e.crc) throw new AdapterError(`文件 ${e.name} 的 CRC 校验不符，包可能已被篡改`);
    if (e.compSize > 0 && data.length / e.compSize > maxRatio) throw new AdapterError(RATIO_MSG);
    total += data.length;
    totalComp += e.compSize;
    if (total > limits.maxTotalBytes) throw new AdapterError(BOMB_MSG);
    out.push({ name: e.name, data });
  }
  if (totalComp > 0 && total / totalComp > maxRatio) throw new AdapterError(RATIO_MSG);
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/* ==================== 确定性写入 ==================== */

/** 固定 DOS 时间戳：1980-01-01 00:00:00（date=0x0021, time=0x0000） */
const DOS_DATE = 0x0021;
const DOS_TIME = 0x0000;
const UTF8_FLAG = 0x0800;

/** 确定性 ZIP 打包：条目按路径字典序（UTF-8 字节序）、固定时间戳、deflate 级别 9、
 *  无 extra field/注释/zip64。同一输入（名称+字节）恒产出同一字节序列。 */
export function buildZip(files: Array<{ name: string; data: Buffer }>): Buffer {
  const sorted = [...files].sort((a, b) => Buffer.compare(Buffer.from(a.name, 'utf8'), Buffer.from(b.name, 'utf8')));
  const seen = new Set<string>();
  for (const f of sorted) {
    assertSafeEntryName(f.name);
    const fold = f.name.toLowerCase();
    if (seen.has(f.name) || seen.has(fold)) throw new AdapterError('模板包存在重复文件条目');
    seen.add(f.name); seen.add(fold);
  }
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of sorted) {
    const nameBuf = Buffer.from(f.name, 'utf8');
    const comp = deflateRawSync(f.data, { level: 9 });
    const crc = crc32(f.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);            // versionNeeded
    local.writeUInt16LE(UTF8_FLAG, 6);
    local.writeUInt16LE(8, 8);             // deflate
    local.writeUInt16LE(DOS_TIME, 10);
    local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(f.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);            // extraLen=0
    locals.push(local, nameBuf, comp);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);          // versionMadeBy
    central.writeUInt16LE(20, 6);          // versionNeeded
    central.writeUInt16LE(UTF8_FLAG, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(f.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    // extraLen/commentLen/diskStart/internalAttrs 全 0；externalAttrs=0（普通文件，无权限位）
    central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += local.length + nameBuf.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}