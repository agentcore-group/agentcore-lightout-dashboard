import { createHash } from 'node:crypto';

/**
 * REQ-2026-1657：paw14 文件级代码导航资料生成（设计 docs/design/2026-12-20-req-2026-1657-kb-incremental-sync.md §2）。
 * 逐字段对齐实测样例（spec/paw14-samples.md）：
 * - 行1 固定句式（仓库数字 id + 40 位来源 SHA）；行2 路径 + 行尾空格（主题词本轮一律省略）；
 * - 行3+ 符号行 L<startLine> <name> <驼峰拆词小写描述>，符号集 = codegraph fileSymbols 照单全收（同名照录、不去重）；
 * - 文件名 paw14-<路径摘要前16位>-<内容摘要前20位>.txt（SHA256）；
 * - 资料仅导航元数据：不含完整源码、signature/doc、密钥、日志（红线 §8.1）。
 */

/** SHA256 hex（UTF-8 字符串或字节） */
export function sha256Hex(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 路径摘要 = SHA256(仓库相对路径 UTF-8 字节，无尾随换行) 前 16 位（5 个实测样例复算命中） */
export function pathDigest16(path: string): string {
  return sha256Hex(path).slice(0, 16);
}

/** 仓库主键标识：cd-/gl-/ca- 保持去非数字（存量行为逐字不变，cd-4990484 → 4990484）；
 *  REQ-2026-1729：gt-/fj- 保留带前缀整体（'gt-123'/'fj-123'）——哈希输入含字母前缀，
 *  与纯数字主键天然隔离，杜绝跨平台资产 id 碰撞（设计 §7.2；字段名不重命名，仅语义扩展） */
export function repoNumericIdOf(repoId: string): string {
  if (/^(gt|fj)-/.test(repoId)) return repoId;
  return repoId.replace(/\D/g, '');
}

/** 确定性 assetId：只依赖 (仓库主键标识, 路径)，跨提交稳定 → 覆盖更新天然命中同一资产（设计 §3.4） */
export function deriveAssetId(repoNumericId: string, path: string): string {
  return 'asset-' + sha256Hex(repoNumericId + ':' + path).slice(0, 32);
}

/** 溯源声明（系统不核实；不含凭据）：<scheme>://<仓库主键标识>/<path>@<40位SHA>。
 *  REQ-2026-1729：scheme 可选第 4 参（缺省 'codeup'，存量调用逐字不变）；gt-/fj- 传 gitea/forgejo */
export function buildSourceUri(repoNumericId: string, path: string, sourceSha: string, scheme = 'codeup'): string {
  return scheme + '://' + repoNumericId + '/' + path + '@' + sourceSha;
}

/** 符号名驼峰拆词 → 全小写单空格连接（设计 §2.2 冻结规则；连续大写缩写边界 HTTPSProxy → https proxy） */
export function camelSplit(name: string): string {
  return name
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase();
}

/** 生成端符号最小口径（codegraph GraphSymbolDto 的投影；不输出 signature/doc/endLine） */
export interface Paw14Symbol {
  name: string;
  startLine: number;
}

export interface Paw14Document {
  fileName: string;
  /** 资料全文（UTF-8，每行以 \n 结尾含末行） */
  content: string;
  /** 资料全文 SHA256（= 发布通道 sourceETag 的来源版本标记基础） */
  contentSha: string;
}

/**
 * 生成一份 paw14 资料。symbols 须非空（零符号文件不生成资料，调用方先过滤）；
 * 按 startLine 升序稳定排序（适配器已排序，此处兜底保证确定性）。
 */
export function generatePaw14(repoNumericId: string, path: string, sourceSha: string, symbols: Paw14Symbol[]): Paw14Document {
  const lines: string[] = [
    `黑灯 ${repoNumericId} 代码导航 摘取自 ${sourceSha} 使用前以任务 Git 版本核对`,
    // 主题词本轮一律省略；实测样例行2 无主题词时保留路径后的那个行尾空格（逐字对齐）
    `${path} `,
  ];
  const sorted = [...symbols].sort((a, b) => a.startLine - b.startLine);
  for (const s of sorted) {
    lines.push(`L${s.startLine} ${s.name} ${camelSplit(s.name)}`);
  }
  const content = lines.join('\n') + '\n';
  const contentSha = sha256Hex(content);
  const fileName = `paw14-${pathDigest16(path)}-${contentSha.slice(0, 20)}.txt`;
  return { fileName, content, contentSha };
}

/** 纳入生成的源码扩展名（设计 §2.3 冻结规则） */
export const PAW14_SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);

/** 排除的目录段（tests/docs/遗留 mysql/构建产物等不生成导航资料） */
export const PAW14_EXCLUDED_DIRS = new Set([
  'tests', 'docs', 'node_modules', 'dist', 'data', 'mysql', 'scripts', 'manifests',
  '.git', '.github', '.agents', '.claude',
]);

/** 文件选择规则（设计 §2.3）：tracked 源码扩展名 + 路径不含排除目录段；符号非空由调用方按 fileSymbols 判定 */
export function isPaw14Candidate(path: string): boolean {
  const segs = path.split('/').filter(Boolean);
  if (!segs.length) return false;
  if (segs.some(s => PAW14_EXCLUDED_DIRS.has(s))) return false;
  const file = segs[segs.length - 1];
  const dot = file.lastIndexOf('.');
  if (dot < 0) return false;
  return PAW14_SOURCE_EXTS.has(file.slice(dot).toLowerCase());
}