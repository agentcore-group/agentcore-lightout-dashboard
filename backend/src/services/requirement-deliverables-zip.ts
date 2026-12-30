import { Readable } from 'node:stream';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { crc32, assertSafeEntryName } from './team-package-zip';

/**
 * REQ-2026-1708：交付产物打包流式 ZIP 写出器（设计 §3.3/§3.4）。
 * 复用 team-package-zip 导出 crc32/assertSafeEntryName（零新增 npm 依赖）；不复用其 buildZip 整体——
 * 交付产物打包需 HTTP 流式输出（总量上限 200MiB，全内存拼接 + 同步 deflate 会阻塞事件循环并放大内存），
 * 且目录化条目名天然允许不同任务同名文件共存。
 * 逐文件「读取（≤20MiB，调用方 read 闭包负责）→ crc32/sha256 → deflateRawSync（级别 6，method 8）→ 立即写流」，
 * 中央目录仅累积元数据（每条 ≤1KiB），内存峰值 ≈ 单文件字节 + 中央目录元数据；不发全部文件同时驻留。
 * 本模块为纯写出器（不做 DB/网络 IO）：read 闭包由服务层注入，失败抛错由本模块记入 manifest.skipped。
 * 硬边界：不落盘、不日志字节内容与凭证。
 */

/** UTF-8 标志位 / versionNeeded（与 team-package-zip 写出口径一致） */
const UTF8_FLAG = 0x0800;
const VERSION_NEEDED = 20;
/** 固定回落 DOS 时间戳：1980-01-01 00:00:00（date=0x0021, time=0x0000） */
const DOS_DATE_FALLBACK = 0x0021;
const DOS_TIME_FALLBACK = 0x0000;

/** 打包源条目（服务层构造：条目名已做大小写不敏感撞名防御并经 assertSafeEntryName 校验） */
export interface ZipSourceEntry {
  /** 最终条目名（含轮次/任务目录，撞名已追加 __2/__3） */
  entry: string;
  fileRef: string;
  /** 列表元数据大小（字节；manifest 记录实际读取字节） */
  size: number;
  /** UTC ISO 毫秒（解析失败 null → DOS 时间戳回落 1980-01-01） */
  lastModified: string | null;
  stage: string;
  agent: string;
  subTaskId: string | null;
  /** 读取字节闭包（≤20MiB，超限/失效抛错 → 跳过并记入 manifest.skipped，不中断整包） */
  read: () => Promise<Buffer>;
  /** REQ-2026-1725（additive 可选）：聚合打包溯源字段——既有 1708 调用不传，manifest 逐字不变；
   *  聚合打包（aggregate-zip）传入后 manifest entries 增补对应可空字段（契约 §4.4）。 */
  sourceType?: 'agent-result' | 'task-attachment' | 'repo-commit';
  sourceRef?: string;
  version?: number | null;
  resultId?: string | null;
  repoId?: string | null;
  commitSha?: string | null;
  repoPath?: string | null;
}

/** manifest 头部元数据（entries/skipped 由写出器在流内累积填充） */
export interface ZipManifestMeta {
  requirementCode: string;
  roundNo: number | null;
  legacy: boolean;
  taskId: string | null;
  generatedAt: string;
}

export interface ZipStreamOptions {
  /** 已按条目名字典序排序、撞名防御后的源条目 */
  entries: ZipSourceEntry[];
  manifest: ZipManifestMeta;
  /** 运行期累计解压字节上限（元数据与实物不一致的极端情形守卫；超限销毁流） */
  maxTotalBytes: number;
}

/** lastModified（UTC ISO）→ DOS 时间戳分量；解析失败/早于 1980 回落 1980-01-01 */
function dosTimestamp(iso: string | null): { time: number; date: number } {
  if (!iso) return { time: DOS_TIME_FALLBACK, date: DOS_DATE_FALLBACK };
  const d = new Date(iso);
  if (Number.isNaN(d.getTime()) || d.getUTCFullYear() < 1980) {
    return { time: DOS_TIME_FALLBACK, date: DOS_DATE_FALLBACK };
  }
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1);
  const date = ((d.getUTCFullYear() - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate();
  return { time, date };
}

/** 构造本地文件头（30 字节定长 + 名 + 压缩字节分离 yield，避免大拼接） */
function localHeader(nameBuf: Buffer, crc: number, compSize: number, uncompSize: number, time: number, date: number): Buffer {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(VERSION_NEEDED, 4);
  h.writeUInt16LE(UTF8_FLAG, 6);
  h.writeUInt16LE(8, 8);              // deflate
  h.writeUInt16LE(time, 10);
  h.writeUInt16LE(date, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(compSize, 18);
  h.writeUInt32LE(uncompSize, 22);
  h.writeUInt16LE(nameBuf.length, 26);
  h.writeUInt16LE(0, 28);             // extraLen=0
  return h;
}

/** 构造中央目录条目（46 字节定长 + 名） */
function centralEntry(nameBuf: Buffer, crc: number, compSize: number, uncompSize: number, time: number, date: number, localOffset: number): Buffer {
  const c = Buffer.alloc(46);
  c.writeUInt32LE(0x02014b50, 0);
  c.writeUInt16LE(VERSION_NEEDED, 4);   // versionMadeBy
  c.writeUInt16LE(VERSION_NEEDED, 6);   // versionNeeded
  c.writeUInt16LE(UTF8_FLAG, 8);
  c.writeUInt16LE(8, 10);
  c.writeUInt16LE(time, 12);
  c.writeUInt16LE(date, 14);
  c.writeUInt32LE(crc, 16);
  c.writeUInt32LE(compSize, 20);
  c.writeUInt32LE(uncompSize, 24);
  c.writeUInt16LE(nameBuf.length, 28);
  // extraLen/commentLen/diskStart/internalAttrs 全 0；externalAttrs=0（普通文件，无权限位）
  c.writeUInt32LE(localOffset, 42);
  return c;
}

/**
 * 构造流式 ZIP（Readable.from(async generator)，Fastify 5 原生管道，背压由框架处理）。
 * 逐文件读取→压缩→立即 yield 本地头+名+压缩字节；中央目录仅累积元数据；末尾 yield 根 _manifest.json + CD + EOCD。
 * 单文件读取失败 → 跳过并记入 manifest.skipped（不中断整包）；运行期累计解压字节超 maxTotalBytes → 抛错销毁流。
 * 无 extra field/注释/zip64（上限保证不越界）；UTF-8 标志位 0x0800、versionNeeded 20、method 8。
 */
export function buildDeliverablesZipStream(opts: ZipStreamOptions): Readable {
  async function* generate(): AsyncGenerator<Buffer> {
    const centrals: Buffer[] = [];
    const manifestEntries: Array<{ entry: string; fileRef: string; size: number; sha256: string; stage: string; agent: string; subTaskId: string | null;
      sourceType?: string; sourceRef?: string; version?: number | null; resultId?: string | null; repoId?: string | null; commitSha?: string | null; repoPath?: string | null }> = [];
    const skipped: Array<{ fileRef: string; reason: string }> = [];
    let offset = 0;
    let totalRaw = 0;

    for (const e of opts.entries) {
      assertSafeEntryName(e.entry);
      let bytes: Buffer;
      try {
        bytes = await e.read();
      } catch (err) {
        // best-effort：单文件失效/超时/超限跳过，记入 manifest.skipped，不中断整包
        skipped.push({ fileRef: e.fileRef, reason: (err as Error).message });
        continue;
      }
      totalRaw += bytes.byteLength;
      if (totalRaw > opts.maxTotalBytes) {
        // 元数据与实物不一致的极端情形：销毁流（客户端收到不完整包；预检已使该情形罕见）
        throw new Error('打包总大小超过 200MiB 上限，流已终止');
      }
      const crc = crc32(bytes);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const comp = deflateRawSync(bytes, { level: 6 });
      const { time, date } = dosTimestamp(e.lastModified);
      const nameBuf = Buffer.from(e.entry, 'utf8');
      yield localHeader(nameBuf, crc, comp.length, bytes.byteLength, time, date);
      yield nameBuf;
      yield comp;
      centrals.push(centralEntry(nameBuf, crc, comp.length, bytes.byteLength, time, date, offset), nameBuf);
      offset += 30 + nameBuf.length + comp.length;
      manifestEntries.push({
        entry: e.entry, fileRef: e.fileRef, size: bytes.byteLength, sha256,
        stage: e.stage, agent: e.agent, subTaskId: e.subTaskId,
        // REQ-2026-1725（additive）：仅聚合打包传入时增补溯源字段；既有调用 undefined → 键不出现，manifest 逐字不变
        ...(e.sourceType !== undefined ? {
          sourceType: e.sourceType, sourceRef: e.sourceRef ?? e.fileRef,
          version: e.version ?? null, resultId: e.resultId ?? null,
          repoId: e.repoId ?? null, commitSha: e.commitSha ?? null, repoPath: e.repoPath ?? null,
        } : {}),
      });
    }

    // 根目录固定附 _manifest.json（QA 交叉核对与溯源用；sha256 逐文件已在内存计算）
    const manifest = { ...opts.manifest, entries: manifestEntries, skipped };
    const mBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    const mComp = deflateRawSync(mBytes, { level: 6 });
    const mCrc = crc32(mBytes);
    const mName = Buffer.from('_manifest.json', 'utf8');
    const { time: mTime, date: mDate } = dosTimestamp(opts.manifest.generatedAt);
    yield localHeader(mName, mCrc, mComp.length, mBytes.byteLength, mTime, mDate);
    yield mName;
    yield mComp;
    centrals.push(centralEntry(mName, mCrc, mComp.length, mBytes.byteLength, mTime, mDate, offset), mName);
    offset += 30 + mName.length + mComp.length;

    // 中央目录 + EOCD
    const cdBuf = Buffer.concat(centrals);
    yield cdBuf;
    const entryCount = manifestEntries.length + 1;   // +1 = _manifest.json
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);             // diskNo
    eocd.writeUInt16LE(0, 6);             // cdDisk
    eocd.writeUInt16LE(entryCount, 8);
    eocd.writeUInt16LE(entryCount, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);            // commentLen=0
    yield eocd;
  }
  return Readable.from(generate());
}