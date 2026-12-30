import type { KbManifestRow } from './store';

/**
 * REQ-2026-1657：增量同步纯规则（设计 §3/§4.1/§6.5）——差分、退役守卫、退避、SHA 单调、错误脱敏、校准窗口。
 * 全部纯函数（零 DB/零 IO），单测直接驱动（backend/test/req-2026-1657-kb-sync.test.cjs）。
 */

/** 作业差分计数（页面展示 +added ~updated −retired；title 未变/失败/跳过退役） */
export interface KbCounts {
  added: number;
  updated: number;
  retired: number;
  unchanged: number;
  failed: number;
  skippedRetire: number;
  /** REQ-2026-1684 additive：四类语义资料计数（顶层六键仍为 paw14 口径；缺省 = 语义阶段未启用） */
  semantic?: KbSemanticCounts | null;
}

/** REQ-2026-1684：语义资料差分计数（设计 §8.2；unchanged = 未受影响/输入未变的已发布主题数，AC2 证据） */
export interface KbSemanticCounts {
  added: number;
  updated: number;
  retired: number;
  unchanged: number;
  failed: number;
  skippedRetire: number;
}

export function emptyCounts(): KbCounts {
  return { added: 0, updated: 0, retired: 0, unchanged: 0, failed: 0, skippedRetire: 0 };
}

export function emptySemanticCounts(): KbSemanticCounts {
  return { added: 0, updated: 0, retired: 0, unchanged: 0, failed: 0, skippedRetire: 0 };
}

export interface CurrentEntry {
  path: string;
  /** 源文件字节 SHA256（差分依据，非资料全文摘要） */
  contentSha: string;
}

export interface KbDiff {
  /** 清单无（或非 published）→ 发布新资产（含改名目标） */
  added: string[];
  /** 两侧都有、内容摘要不同 → 覆盖发布（同 assetId） */
  updated: string[];
  /** 两侧都有、内容摘要相同 → 复用，零调用 */
  unchanged: string[];
  /** 清单 published、当前检出无（非改名）→ 待退役 */
  removed: string[];
  /** 旧路径 removed 且新路径 added 内容摘要相同 → 先发布新路径，成功后退役旧路径 */
  renamed: Array<{ from: string; to: string }>;
}

/**
 * 清单 vs 当前检出内容摘要差分（不依赖 git 历史深度）。
 * 确定性：added/updated/unchanged 按路径升序；改名配对按（旧路径升序 × 新路径升序）取首个未配对同摘要项。
 */
export function diffKbManifest(current: CurrentEntry[], manifest: KbManifestRow[]): KbDiff {
  const published = new Map(manifest.filter(r => r.state === 'published').map(r => [r.path, r]));
  const currentMap = new Map(current.map(c => [c.path, c]));
  const added: string[] = [];
  const updated: string[] = [];
  const unchanged: string[] = [];
  for (const c of [...current].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const old = published.get(c.path);
    if (!old) added.push(c.path);
    else if (old.contentSha !== c.contentSha) updated.push(c.path);
    else unchanged.push(c.path);
  }
  const removedCandidates = [...published.keys()].filter(p => !currentMap.has(p)).sort();
  const renamed: Array<{ from: string; to: string }> = [];
  const pairedNew = new Set<string>();
  const removed: string[] = [];
  for (const oldPath of removedCandidates) {
    const oldSha = published.get(oldPath)!.contentSha;
    const match = added.find(p => !pairedNew.has(p) && currentMap.get(p)!.contentSha === oldSha);
    if (match) {
      renamed.push({ from: oldPath, to: match });
      pairedNew.add(match);
    } else {
      removed.push(oldPath);
    }
  }
  return { added, updated, unchanged, removed, renamed };
}

/** 退役守卫输入（设计 §3.5 四条，全满足才允许退役） */
export interface RetireGuardInput {
  /** 本地清单行（缺失 = 归属不明） */
  manifestRow: KbManifestRow | undefined;
  /** §3.4 派生的期望 assetId（scheme 匹配才允许写入/退役；foreign 资产一律不认领） */
  expectedAssetId: string;
  /** 本次差分完整：检出 SHA 前后一致 + fileSymbols 引擎可用 + 通道 list 核对完整收敛 */
  diffComplete: boolean;
  /** 改名场景：新路径资产已发布成功（非改名场景传 true） */
  renameNewPublished: boolean;
}

export function retireGuard(input: RetireGuardInput): { ok: boolean; reason: string | null } {
  const row = input.manifestRow;
  if (!row || row.state !== 'published') return { ok: false, reason: '清单缺失或非 published：归属不明禁止删除' };
  if (row.assetId !== input.expectedAssetId) return { ok: false, reason: 'assetId 与派生 scheme 不匹配：foreign 资产禁止删除' };
  if (!input.diffComplete) return { ok: false, reason: '索引或清单不全：本轮禁止退役' };
  if (!input.renameNewPublished) return { ok: false, reason: '改名新路径尚未发布成功：旧项暂不退役' };
  return { ok: true, reason: null };
}

/** 失败退避（设计 §4.1）：min(base × 2^(attempts-1), cap)；attempts 为失败后的连续次数（1 起） */
export function retryBackoffMs(attempts: number, baseMs = 30_000, capMs = 30 * 60_000): number {
  const n = Math.max(1, Math.floor(attempts));
  return Math.min(baseMs * Math.pow(2, n - 1), capMs);
}

/** SHA 单调守卫：成功收敛仅当 job.seq > lastSuccessSeq 才推进 last_success_sha/seq（乱序事件不回滚） */
export function shouldAdvanceSuccess(jobSeq: number, lastSuccessSeq: number): boolean {
  return jobSeq > lastSuccessSeq;
}

/** 每日低峰校准窗口（UTC 小时，'start-end' 含起不含止；缺省 18-21 = 北京 02:00-05:00） */
export function parseCalibrationWindow(raw: string): { start: number; end: number } {
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(String(raw ?? '').trim());
  if (m) {
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start >= 0 && start <= 23 && end >= 1 && end <= 24 && start < end) return { start, end };
  }
  return { start: 18, end: 21 };
}

export function inCalibrationWindow(now: Date, rawWindow: string): boolean {
  const w = parseCalibrationWindow(rawWindow);
  const h = now.getUTCHours();
  return h >= w.start && h < w.end;
}

const MAX_ERROR_LEN = 300;

/**
 * 错误脱敏（设计 §6.5 冻结规则）：只保留中文动作 + HTTP 状态 + 稳定错误码 + 归一文案，≤300 字符。
 * 写入前抹除：AK id（LTAI…）、Bearer 令牌、OSS 预签名 URL（整段）、password/secret/token 键值对、
 * 内部 IP 与绝对路径。绝不包含 uploadUrl、签名 headers、ak/sk、请求体、堆栈。
 */
export function sanitizeKbError(raw: unknown): string {
  let s = raw instanceof Error ? raw.message : String(raw ?? '');
  // 1) 带签名参数的 URL 整段脱敏（OSSAccessKeyId/Signature/x-oss-*，以及任意带 query 的 http(s) 地址兜底）
  s = s.replace(/https?:\/\/[^\s'"<>]*(?:OSSAccessKeyId|Signature|x-oss-)[^\s'"<>]*/gi, '[签名地址已脱敏]');
  s = s.replace(/https?:\/\/[^\s'"<>]*\?[^\s'"<>]*/g, '[签名地址已脱敏]');
  // 2) 凭证类令牌与键值对
  s = s.replace(/LTAI[A-Za-z0-9]{8,}/g, '[AK已脱敏]');
  s = s.replace(/Bearer\s+\S+/gi, 'Bearer [已脱敏]');
  s = s.replace(/(password|passwd|secret|token|api[_-]?key|access[_-]?key(?:[_-]?id|[_-]?secret)?)\s*[:=]\s*\S+/gi, '$1=[已脱敏]');
  // 3) 内部地址与绝对路径
  s = s.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '[地址已脱敏]');
  s = s.replace(/(^|[\s（(])\/(?:[^\s/()（）]+\/)+[^\s/()（）]*/g, '$1[路径已脱敏]');
  // 4) 归一空白 + 截断
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return '未知错误';
  return s.length > MAX_ERROR_LEN ? s.slice(0, MAX_ERROR_LEN) : s;
}