/**
 * REQ-2026-1760：任意两轮范围变更对照——只读对照服务。
 * 设计：docs/design/2026-12-27-req-2026-1760-round-range-compare.md（契约冻结，BE/FE 共同事实源）。
 * 职责：两轮流式取数（单条 SELECT）→ 掩码 → 规范化 → 行级 LCS / 验收条目多重集匹配 →
 *       五分区结构化差异 DTO + 长文本分块降级 + 响应预算阶梯 + 脱敏纯文本摘要。
 * 纪律（设计 §2.4 / §5.1）：
 *  - 纯只读：零 DB 写、零 requirement_event 写、零上游调用、零队列推进、零 requirement.status 变更、零新增定时器；
 *  - 后端为脱敏最终权威：原始文本 → 掩码 → 规范化/diff → 分块 → DTO/摘要；diff 与日志均不接触原文凭证；
 *  - 缺历史字段一律 value=null + semantics=unknown，禁止用目标轮/当前轮/需求本体值倒填（§3.4）；
 *  - ''（present）与键缺失（unknown）严格区分；富文本 HTML/图片键不进对照 DTO（§1.3）。
 * 实现澄清（冻结契约未穷尽的两处角落，语义不变）：
 *  - items 模式两组同时块级降级时，BLOCK 条目 key 用 'BLOCK:{group}' 避免碰撞（lines 模式仍为 'BLOCK'）；
 *  - 预算阶梯第 2 步占位仅作用于 lines/items 文本条目（value 分区条目为 O(1) 字节，保留原值与中文标签）。
 */
import { query } from '../db/pool';
import { maskHint } from '../crypto/secret-box';
import { ROUND_SCOPE_LABEL, TRUNCATION_MARKER, type RoundScope } from './requirement-round-service';

/* ---------------- DTO 契约（设计 §3.1 冻结；FE 以 JSDoc 镜像） ---------------- */

/** 差异类别（条目级，五值冻结；与 AC3 前端标记一一对应） */
export type CompareKind = 'added' | 'removed' | 'modified' | 'unchanged' | 'reordered';
/** 语义（条目级，三值冻结）：increment=本轮追加 / cumulative=累计快照 / unknown=未知（历史缺失） */
export type CompareSemantics = 'increment' | 'cumulative' | 'unknown';
/** 五分区 key（固定顺序） */
export type ComparePartitionKey = 'supplement' | 'enhancedBody' | 'acceptance' | 'scope' | 'authorization';
/** 分区粒度：lines=行级文本 / items=条目级（验收） / value=单值（范围/授权） */
export type CompareMode = 'lines' | 'items' | 'value';
export type ComparePartitionState = 'present' | 'missing';
/** 降级原因（null=未降级） */
export type CompareDegraded = null | 'line-limit' | 'item-limit' | 'response-budget';

/** 单侧值（可空字段显式 null，禁止省略——release-consistency-service.ts:22 范式） */
export interface CompareSideValue {
  /** 文本分区=string；scope=枚举 string；授权=boolean；缺失=null（禁止倒填） */
  value: string | boolean | null;
  /** 该侧源字段是否存在（键存在且值非 null；空串 '' 算 present） */
  present: boolean;
  /** 该侧语义：present → 源声明语义；缺失 → 'unknown' */
  semantics: CompareSemantics;
  /** 行号/条目序（0-based）；value 分区=null；collapsed 汇总条目存起始行（设计 §4.3） */
  position: number | null;
  /** 中文标签：scope=ROUND_SCOPE_LABEL[value]；授权='已授予'/'未授予'；文本/缺失=null */
  label: string | null;
  /** 该侧原始文本字符数（截断前）；非文本/缺失=null */
  fullLength: number | null;
  /** 该侧值是否被分块截断 */
  truncated: boolean;
  /** 分块数组（truncated=true 时非 null，末块以 TRUNCATION_MARKER 结尾）；未降级=null */
  chunks: string[] | null;
}

/** 差异条目 */
export interface CompareEntry {
  /** 分区内稳定标识（规则见设计 §3.3） */
  key: string;
  kind: CompareKind;
  /** 数据来源字段路径（设计 §1.3 映射表精确值） */
  source: string;
  /** 条目语义：两侧源均 present → 源声明语义；任一侧源缺失 → 'unknown' */
  semantics: CompareSemantics;
  base: CompareSideValue;
  target: CompareSideValue;
  /** 未变段汇总条目标记（lines 模式长未变段折叠，设计 §4.3） */
  collapsed: boolean;
  /** collapsed 条目覆盖行数；其余=null */
  lineCount: number | null;
  /** 中文注记（如「基准轮缺该字段（历史缺失），未倒填」）；无=null */
  note: string | null;
}

/** 分区对照 */
export interface ComparePartition {
  key: ComparePartitionKey;
  /** '原始补充' | 'AI增强正文' | '验收条目' | '执行范围' | '授权字段' */
  label: string;
  mode: CompareMode;
  /** 分区源清单（acceptance 两组；其余一组；scope/authorization 按维） */
  sources: Array<{
    path: string;
    role: 'baseline' | 'increment';
    semantics: 'increment' | 'cumulative';
    basePresent: boolean;
    targetPresent: boolean;
  }>;
  baseState: ComparePartitionState;
  targetState: ComparePartitionState;
  /** 聚合类别：全未变=unchanged；仅顺序变化=reordered；纯新增=added；纯删除=removed；混合=modified；两侧全缺='unknown' */
  kind: CompareKind | 'unknown';
  counts: Record<CompareKind, number>;
  entries: CompareEntry[];
  /** 分区文本总长（截断前；value 分区=null） */
  fullLength: { base: number | null; target: number | null };
  truncated: boolean;
  degraded: CompareDegraded;
}

/** 顶层 DTO */
export interface RoundCompareDto {
  requirementId: number;
  requirementCode: string;
  baseRoundNo: number;
  targetRoundNo: number;
  generatedAt: string;
  /** 固定顺序：supplement → enhancedBody → acceptance → scope → authorization */
  partitions: ComparePartition[];
  /** Σ 各分区 added+removed+modified+reordered（供 FE「仅看变化」与头部徽标） */
  changedTotal: number;
  /** 后端构建的脱敏纯文本摘要（≤4000 字符，设计 §5.3），FE 复制专用，逐字复制不再加工 */
  maskedSummaryText: string;
  truncated: boolean;
  degraded: CompareDegraded;
}

/* ---------------- 冻结阈值（设计 §4.4） ---------------- */

export const ENTRY_FULL_MAX = 16384;                 // 单侧值 ≤ 此 → value=全文、chunks=null
export const CHUNK_SIZE = 4096;                      // 分块块长
export const MAX_CHUNKS = 8;                         // 单侧最多保留块数（覆盖 32768 字符）
export const LCS_MAX_LINES = 1500;                   // 行/侧，超限 → 块级降级（line-limit）
export const ITEMS_MAX = 400;                        // 条/侧/组，超限 → 该组块级降级（item-limit）
export const RESPONSE_BUDGET_BYTES = 2 * 1024 * 1024; // 2MiB，镜像 TEXT_PREVIEW_MAX_BYTES / DLV_TEXT_PREVIEW_MAX
export const SUMMARY_MAX = 4000;                     // maskedSummaryText 上限
export const CONTEXT_LINES = 3;                      // 变更块两侧上下文行数

/* ---------------- 脱敏（设计 §5.2 冻结规则集 M1–M9，按序应用；后端最终权威） ---------------- */

/** M2 凭证赋值键值（保留键名与引号，值走 maskHint 前 4 后 4） */
const M2_CRED_ASSIGN = /((?:access[_-]?key(?:[_-]?(?:id|secret))?|secret[_-]?key|password|passwd|pwd|token|api[_-]?key|apikey|authorization|credential|private[_-]?token)\s*[:=]\s*)(["']?)([^\s"',;}{)]{6,})/gi;
/** M5 signed URL 签名参数 */
const M5_SIGNED_PARAM = /([?&])(Signature|X-Amz-Signature|x-oss-signature|OSSAccessKeyId|security-token|x-oss-security-token|X-Amz-Credential|X-Amz-Security-Token|Expires|token|access_token)=[^&\s"')]+/gi;

/** M9 workspaceId 掩码（镜像 views-requirements.js maskWsId：ws- 前缀 + 首 4…末 3；M9 命中体必 ≥8 位） */
function maskWsIdCompare(ws: string): string {
  const body = ws.slice(3);
  if (body.length <= 7) return ws;
  return 'ws-' + body.slice(0, 4) + '…' + body.slice(-3);
}

/** 统一脱敏（幂等：mask(mask(x)) === mask(x)）。应用顺序 M1→M9 冻结；
 *  M8 排除 40/64 位纯小写 hex commit SHA（基线/提交引用非凭证，保持可读）。 */
export function maskCompareText(input: string): string {
  let t = String(input ?? '');
  t = t.replace(/\bLTAI[A-Za-z0-9]{12,24}\b/g, 'LTAI****');                                          // M1 阿里云 AccessKeyId
  t = t.replace(M2_CRED_ASSIGN, (_m, key: string, quote: string, val: string) => key + quote + maskHint(val)); // M2 凭证赋值
  t = t.replace(/\bBearer\s+[A-Za-z0-9\-._~+\/]+=*/gi, 'Bearer ****');                                // M3 Bearer 票据
  t = t.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '****（JWT 已掩码）');  // M4 JWT
  t = t.replace(M5_SIGNED_PARAM, '$1$2=****');                                                       // M5 signed URL 参数
  t = t.replace(/(https?:\/\/[a-z0-9-]+\.devops\.aliyuncs\.com\/codeup\/)[^\s"'<>)]+/gi, '$1****（私有仓库路径已掩码）'); // M6 私有仓库 HTTPS URL
  t = t.replace(/\bgit@[A-Za-z0-9.-]+:[^\s"'<>)]+/g, 'git@****:****');                                // M7 Git SSH URL
  t = t.replace(/\b(?![0-9a-f]{40}\b)(?![0-9a-f]{64}\b)[A-Za-z0-9+\/_=-]{32,}\b/g, m => maskHint(m)); // M8 通用长随机 token（排除 SHA）
  t = t.replace(/\bws-[A-Za-z0-9]{8,}\b/g, m => maskWsIdCompare(m));                                  // M9 workspaceId
  return t;
}

/* ---------------- 规范化（设计 §4.1；掩码之后应用，两侧同规则） ---------------- */

/** 实体单次解码（与 html-text.ts ENTITIES 同口径；&amp; 最后，避免二次解码） */
const ENTITY_DECODE: Array<[RegExp, string]> = [
  [/&lt;/g, '<'], [/&gt;/g, '>'], [/&quot;/g, '"'], [/&#39;/g, "'"],
  [/&nbsp;/g, ' '], [/&amp;/g, '&'],
];

/** 行规范化：实体单次解码 → 按 \r\n|\r|\n 拆行 → 水平空白折叠 + trimEnd → 丢弃尾部连续空行（内部空行保留） */
export function normalizeCompareLines(text: string): string[] {
  let t = String(text ?? '');
  for (const [re, ch] of ENTITY_DECODE) t = t.replace(re, ch);
  const lines = t.split(/\r\n|\r|\n/).map(l => l.replace(/[ \t]+/g, ' ').trimEnd());
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** 验收条目标记（设计 §4.1.3 冻结正则） */
const ITEM_MARKER = /^\s*(?:\d+[.、)．]|[（(]\d+[)）]|[-*•])\s+/;

/** 验收条目抽取：标记起始行切分，续行并入当前条目；首个标记前非空文本为前言条目（序 0）；
 *  无任何标记时每个非空行为一条目。输入为已掩码文本。 */
export function extractAcceptanceItems(text: string): string[] {
  const lines = normalizeCompareLines(text);
  const items: string[] = [];
  let preamble: string[] = [];
  let cur: string[] | null = null;
  let sawMarker = false;
  const flushCur = () => {
    if (!cur) return;
    while (cur.length && cur[cur.length - 1] === '') cur.pop();
    if (cur.length) items.push(cur.join('\n'));
    cur = null;
  };
  for (const line of lines) {
    if (ITEM_MARKER.test(line)) {
      sawMarker = true;
      if (preamble.length) { items.push(preamble.join('\n')); preamble = []; }
      flushCur();
      cur = [line];
    } else if (cur) {
      cur.push(line);
    } else if (!sawMarker && line !== '') {
      preamble.push(line);
    }
  }
  flushCur();
  if (preamble.length) items.push(preamble.join('\n'));
  if (!sawMarker) return lines.filter(l => l !== '');
  return items;
}

/* ---------------- 行级 LCS（设计 §4.2；自研轻量 DP，零新增依赖） ---------------- */

export interface LineOp { type: 'match' | 'del' | 'ins'; basePos: number; targetPos: number }

/** 行内化（Map line→int）+ 经典 DP LCS（Uint32Array），回溯产出编辑脚本（匹配/删除/插入）。
 *  调用方守卫行数 ≤ LCS_MAX_LINES（超限走块级降级，O(N) 相等判定）。 */
export function diffLinesLcs(baseLines: string[], targetLines: string[]): LineOp[] {
  const n = baseLines.length, m = targetLines.length;
  const ids = new Map<string, number>();
  const intern = (l: string): number => {
    let id = ids.get(l);
    if (id === undefined) { id = ids.size; ids.set(l, id); }
    return id;
  };
  const a = baseLines.map(intern);
  const b = targetLines.map(intern);
  const W = m + 1;
  const dp = new Uint32Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = a[i] === b[j]
        ? dp[(i + 1) * W + j + 1] + 1
        : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
  }
  const ops: LineOp[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { ops.push({ type: 'match', basePos: i, targetPos: j }); i++; j++; }
    else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) { ops.push({ type: 'del', basePos: i, targetPos: -1 }); i++; }
    else { ops.push({ type: 'ins', basePos: -1, targetPos: j }); j++; }
  }
  while (i < n) { ops.push({ type: 'del', basePos: i, targetPos: -1 }); i++; }
  while (j < m) { ops.push({ type: 'ins', basePos: -1, targetPos: j }); j++; }
  return ops;
}

/** 最长上升子序列（patience，O(k log k)）：验收条目重排判定——LIS 内=unchanged，其余匹配对=reordered */
function lisIndices(seq: number[]): Set<number> {
  const tails: number[] = [];
  const tailIdx: number[] = [];
  const prev: number[] = new Array(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    const v = seq[i];
    let lo = 0, hi = tails.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (tails[mid] < v) lo = mid + 1; else hi = mid; }
    if (lo > 0) prev[i] = tailIdx[lo - 1];
    tails[lo] = v;
    tailIdx[lo] = i;
  }
  const out = new Set<number>();
  let k = tailIdx.length ? tailIdx[tailIdx.length - 1] : -1;
  while (k >= 0) { out.add(k); k = prev[k]; }
  return out;
}

/* ---------------- 侧值承载与分块（设计 §4.4） ---------------- */

interface CarriedText { value: string; fullLength: number; truncated: boolean; chunks: string[] | null }

/** 长文本分块：>ENTRY_FULL_MAX → 按 CHUNK_SIZE 顺序切块最多 maxChunks 块，末块追加 TRUNCATION_MARKER；
 *  value=chunks[0]+TRUNCATION_MARKER（摘要展示位）。maxChunks 恒 ≥2（8 或预算档 2），首块非末块，标记不重复。 */
function carryText(text: string, maxChunks: number): CarriedText {
  if (text.length <= ENTRY_FULL_MAX) return { value: text, fullLength: text.length, truncated: false, chunks: null };
  const chunks: string[] = [];
  for (let i = 0; i < maxChunks; i++) {
    const start = i * CHUNK_SIZE;
    if (start >= text.length) break;
    chunks.push(text.slice(start, start + CHUNK_SIZE));
  }
  chunks[chunks.length - 1] += TRUNCATION_MARKER;
  return { value: chunks[0] + TRUNCATION_MARKER, fullLength: text.length, truncated: true, chunks };
}

/** 缺失侧恒 null+unknown（禁止倒填，设计 §3.4） */
function nullSide(): CompareSideValue {
  return { value: null, present: false, semantics: 'unknown', position: null, label: null, fullLength: null, truncated: false, chunks: null };
}

function textSide(text: string, position: number | null, semantics: CompareSemantics, maxChunks: number): CompareSideValue {
  const c = carryText(text, maxChunks);
  return { value: c.value, present: true, semantics, position, label: null, fullLength: c.fullLength, truncated: c.truncated, chunks: c.chunks };
}

function valueSide(value: string | boolean, label: string | null, semantics: CompareSemantics): CompareSideValue {
  return { value, present: true, semantics, position: null, label, fullLength: null, truncated: false, chunks: null };
}

/* ---------------- 取数行与侧准备（掩码在规范化之前，设计 §5.1） ---------------- */

/** 两轮流式点查行（单条 SELECT，设计 §2.4；不做投入富化） */
export interface CompareRoundRow {
  id: number;
  round_no: number;
  scope: string | null;
  authorization: { write?: unknown; deploy?: unknown } | null;
  input_snapshot: Record<string, unknown> | null;
  created_at: string;
}

/** 单侧准备好的对照源（已掩码原文 + 规范化派生；null=源缺失，'' 为 present） */
interface PreparedSide {
  supplement: string | null;
  enhancedBody: string | null;
  acceptanceBaseline: string | null;
  acceptanceSupplement: string | null;
  scope: string | null;
  authWrite: boolean | null;
  authDeploy: boolean | null;
  supplementLines: string[] | null;
  enhancedLines: string[] | null;
  baselineItems: string[] | null;
  supplementItems: string[] | null;
  supplementNorm: string | null;
  enhancedNorm: string | null;
  baselineNorm: string | null;
  supNorm: string | null;
}

const asRecord = (v: unknown): Record<string, unknown> | null =>
  (v && typeof v === 'object' && !Array.isArray(v)) ? v as Record<string, unknown> : null;
const asString = (v: unknown): string | null => (typeof v === 'string' ? v : null);

function prepareSide(row: CompareRoundRow): PreparedSide {
  const snap = asRecord(row.input_snapshot) ?? {};
  const confirmed = asRecord(snap.confirmed);
  const original = asRecord(snap.original);
  // 掩码先行：diff/分块/摘要全链路只见已掩码文本
  const supplement = asString(snap.supplement) === null ? null : maskCompareText(asString(snap.supplement) as string);
  const enhancedBody = confirmed === null ? null : (asString(confirmed.descriptionText) === null ? null : maskCompareText(asString(confirmed.descriptionText) as string));
  const acceptanceBaseline = original === null ? null : (asString(original.acceptance) === null ? null : maskCompareText(asString(original.acceptance) as string));
  const acceptanceSupplement = asString(snap.acceptanceSupplement) === null ? null : maskCompareText(asString(snap.acceptanceSupplement) as string);
  const scopeRaw = typeof row.scope === 'string' && row.scope !== '' ? row.scope : null;
  const scope = scopeRaw === null ? null : maskCompareText(scopeRaw);
  const auth = asRecord(row.authorization);
  const authWrite = auth !== null && typeof auth.write === 'boolean' ? auth.write : null;
  const authDeploy = auth !== null && typeof auth.deploy === 'boolean' ? auth.deploy : null;
  const norm = (t: string | null): string | null => (t === null ? null : normalizeCompareLines(t).join('\n'));
  return {
    supplement, enhancedBody, acceptanceBaseline, acceptanceSupplement, scope, authWrite, authDeploy,
    supplementLines: supplement === null ? null : normalizeCompareLines(supplement),
    enhancedLines: enhancedBody === null ? null : normalizeCompareLines(enhancedBody),
    baselineItems: acceptanceBaseline === null ? null : extractAcceptanceItems(acceptanceBaseline),
    supplementItems: acceptanceSupplement === null ? null : extractAcceptanceItems(acceptanceSupplement),
    supplementNorm: norm(supplement),
    enhancedNorm: norm(enhancedBody),
    baselineNorm: norm(acceptanceBaseline),
    supNorm: norm(acceptanceSupplement),
  };
}

/* ---------------- 条目/分区构建 helpers ---------------- */

interface BuildOpts { maxChunks: number; placeholderUnchanged?: boolean; dropUnchanged?: boolean }

function countEntries(entries: CompareEntry[]): Record<CompareKind, number> {
  const c: Record<CompareKind, number> = { added: 0, removed: 0, modified: 0, unchanged: 0, reordered: 0 };
  for (const e of entries) c[e.kind]++;
  return c;
}

/** 分区聚合类别（设计 §3.1）：两侧全缺=unknown；空条目（非全缺，如两侧皆 ''）=unchanged */
function aggregateKind(entries: CompareEntry[], bothMissing: boolean): CompareKind | 'unknown' {
  if (bothMissing) return 'unknown';
  if (!entries.length) return 'unchanged';
  const s = new Set(entries.map(e => e.kind).filter(k => k !== 'unchanged'));
  if (s.size === 0) return 'unchanged';
  if (s.size === 1) {
    const k = [...s][0];
    if (k === 'reordered' || k === 'added' || k === 'removed') return k;
  }
  return 'modified';
}

const NOTE_BASE_MISSING = '基准轮缺该字段（历史缺失），未倒填';
const NOTE_TARGET_MISSING = '目标轮缺该字段（历史缺失），未倒填';
const NOTE_BOTH_MISSING = '两轮均缺该字段（历史缺失），未倒填';
const NOTE_BLOCK = '文本超行级/条目级对照上限，按块降级对照';

/** 未变段折叠（设计 §4.3）：连续未变段 >2*CONTEXT_LINES+1 行 → 首尾各留 CONTEXT_LINES 行，中段折叠单条汇总 */
function foldUnchangedRuns(entries: CompareEntry[], baseLines: string[], targetLines: string[], semantics: CompareSemantics, source: string, maxChunks: number): CompareEntry[] {
  const out: CompareEntry[] = [];
  let i = 0;
  while (i < entries.length) {
    if (entries[i].kind !== 'unchanged') { out.push(entries[i]); i++; continue; }
    let j = i;
    while (j < entries.length && entries[j].kind === 'unchanged') j++;
    const run = entries.slice(i, j);
    if (run.length > 2 * CONTEXT_LINES + 1) {
      out.push(...run.slice(0, CONTEXT_LINES));
      const mid = run.slice(CONTEXT_LINES, run.length - CONTEXT_LINES);
      const baseStart = mid[0].base.position as number;
      const baseEnd = mid[mid.length - 1].base.position as number;
      const targetStart = mid[0].target.position as number;
      const targetEnd = mid[mid.length - 1].target.position as number;
      out.push({
        key: `C${baseStart}-${baseEnd}`, kind: 'unchanged', source, semantics,
        base: textSide(baseLines.slice(baseStart, baseEnd + 1).join('\n'), baseStart, semantics, maxChunks),
        target: textSide(targetLines.slice(targetStart, targetEnd + 1).join('\n'), targetStart, semantics, maxChunks),
        collapsed: true, lineCount: mid.length, note: null,
      });
      out.push(...run.slice(run.length - CONTEXT_LINES));
    } else {
      out.push(...run);
    }
    i = j;
  }
  return out;
}

/** lines 分区（supplement / enhancedBody；设计 §3.2/§4.2/§4.3） */
function buildLinesPartition(
  key: ComparePartitionKey, label: string, sourcePath: string,
  base: PreparedSide, target: PreparedSide,
  pick: (s: PreparedSide) => { text: string | null; lines: string[] | null; norm: string | null },
  opts: BuildOpts,
): ComparePartition {
  const b = pick(base), t = pick(target);
  const basePresent = b.text !== null, targetPresent = t.text !== null;
  const bothMissing = !basePresent && !targetPresent;
  const semantics: CompareSemantics = 'increment';
  const entrySemantics: CompareSemantics = basePresent && targetPresent ? semantics : 'unknown';
  const sources = [{ path: sourcePath, role: 'increment' as const, semantics, basePresent, targetPresent }];
  const fullLength = { base: b.norm === null ? null : b.norm.length, target: t.norm === null ? null : t.norm.length };
  const shell = {
    key, label, mode: 'lines' as CompareMode, sources,
    baseState: (basePresent ? 'present' : 'missing') as ComparePartitionState,
    targetState: (targetPresent ? 'present' : 'missing') as ComparePartitionState,
    fullLength,
  };
  if (bothMissing) {
    return { ...shell, kind: 'unknown', counts: countEntries([]), entries: [], truncated: false, degraded: null };
  }
  const baseLines = b.lines ?? [], targetLines = t.lines ?? [];
  // 块级降级（line-limit）：任一侧行数超限 → 单条 BLOCK，O(N) 相等判定
  if (baseLines.length > LCS_MAX_LINES || targetLines.length > LCS_MAX_LINES) {
    const kind: CompareKind = !basePresent ? 'added' : !targetPresent ? 'removed'
      : (b.norm === t.norm ? 'unchanged' : 'modified');
    const entry: CompareEntry = {
      key: 'BLOCK', kind, source: sourcePath, semantics: entrySemantics,
      base: basePresent ? textSide(b.norm as string, null, semantics, opts.maxChunks) : nullSide(),
      target: targetPresent ? textSide(t.norm as string, null, semantics, opts.maxChunks) : nullSide(),
      collapsed: false, lineCount: null, note: NOTE_BLOCK,
    };
    return { ...shell, kind, counts: countEntries([entry]), entries: [entry], truncated: entry.base.truncated || entry.target.truncated, degraded: 'line-limit' };
  }
  let entries: CompareEntry[] = [];
  if (!basePresent || !targetPresent) {
    // 一侧源缺失：存在侧逐行 added/removed，缺失侧恒 null+unknown（禁止倒填）
    const lines = basePresent ? baseLines : targetLines;
    const note = basePresent ? NOTE_TARGET_MISSING : NOTE_BASE_MISSING;
    entries = lines.map((line, pos) => ({
      key: basePresent ? `L${pos}:-` : `L-:${pos}`,
      kind: (basePresent ? 'removed' : 'added') as CompareKind,
      source: sourcePath, semantics: 'unknown' as CompareSemantics,
      base: basePresent ? textSide(line, pos, semantics, opts.maxChunks) : nullSide(),
      target: targetPresent ? textSide(line, pos, semantics, opts.maxChunks) : nullSide(),
      collapsed: false, lineCount: null, note,
    }));
  } else {
    // LCS 编辑脚本 → 变更块「连续删除段+紧随连续插入段」按序 zip 配对 modified，余量 removed/added
    const ops = diffLinesLcs(baseLines, targetLines);
    let k = 0;
    while (k < ops.length) {
      if (ops[k].type === 'match') {
        const op = ops[k];
        entries.push({
          key: `L${op.basePos}:${op.targetPos}`, kind: 'unchanged', source: sourcePath, semantics,
          base: textSide(baseLines[op.basePos], op.basePos, semantics, opts.maxChunks),
          target: textSide(targetLines[op.targetPos], op.targetPos, semantics, opts.maxChunks),
          collapsed: false, lineCount: null, note: null,
        });
        k++;
        continue;
      }
      const dels: number[] = [], inss: number[] = [];
      while (k < ops.length && ops[k].type !== 'match') {
        if (ops[k].type === 'del') dels.push(ops[k].basePos); else inss.push(ops[k].targetPos);
        k++;
      }
      const zip = Math.min(dels.length, inss.length);
      for (let z = 0; z < zip; z++) {
        entries.push({
          key: `L${dels[z]}:${inss[z]}`, kind: 'modified', source: sourcePath, semantics,
          base: textSide(baseLines[dels[z]], dels[z], semantics, opts.maxChunks),
          target: textSide(targetLines[inss[z]], inss[z], semantics, opts.maxChunks),
          collapsed: false, lineCount: null, note: null,
        });
      }
      for (let z = zip; z < dels.length; z++) {
        entries.push({
          key: `L${dels[z]}:-`, kind: 'removed', source: sourcePath, semantics,
          base: textSide(baseLines[dels[z]], dels[z], semantics, opts.maxChunks),
          target: nullSide(), collapsed: false, lineCount: null, note: null,
        });
      }
      for (let z = zip; z < inss.length; z++) {
        entries.push({
          key: `L-:${inss[z]}`, kind: 'added', source: sourcePath, semantics,
          base: nullSide(),
          target: textSide(targetLines[inss[z]], inss[z], semantics, opts.maxChunks),
          collapsed: false, lineCount: null, note: null,
        });
      }
    }
    entries = foldUnchangedRuns(entries, baseLines, targetLines, semantics, sourcePath, opts.maxChunks);
  }
  const truncated = entries.some(e => e.base.truncated || e.target.truncated);
  return { ...shell, kind: aggregateKind(entries, false), counts: countEntries(entries), entries, truncated, degraded: null };
}

/** 验收条目多重集匹配（设计 §4.6）：同文案计次配对 → LIS 判 unchanged/reordered → 余量按序 zip modified */
function matchItems(baseItems: string[], targetItems: string[]): {
  matched: Array<{ bp: number; tp: number }>; lis: Set<number>;
  modified: Array<{ bp: number; tp: number }>; removed: number[]; added: number[];
} {
  const basePos = new Map<string, number[]>();
  const targetPos = new Map<string, number[]>();
  baseItems.forEach((text, i) => { const a = basePos.get(text) ?? []; a.push(i); basePos.set(text, a); });
  targetItems.forEach((text, i) => { const a = targetPos.get(text) ?? []; a.push(i); targetPos.set(text, a); });
  const matched: Array<{ bp: number; tp: number }> = [];
  const usedBase = new Set<number>(), usedTarget = new Set<number>();
  for (const [text, bps] of basePos) {
    const tps = targetPos.get(text);
    if (!tps) continue;
    const common = Math.min(bps.length, tps.length);
    for (let k = 0; k < common; k++) {
      matched.push({ bp: bps[k], tp: tps[k] });
      usedBase.add(bps[k]); usedTarget.add(tps[k]);
    }
  }
  matched.sort((a, b) => a.bp - b.bp);
  const lis = lisIndices(matched.map(p => p.tp));
  const removedCand = baseItems.map((_v, i) => i).filter(i => !usedBase.has(i));
  const addedCand = targetItems.map((_v, i) => i).filter(i => !usedTarget.has(i));
  const zip = Math.min(removedCand.length, addedCand.length);
  const modified = removedCand.slice(0, zip).map((bp, k) => ({ bp, tp: addedCand[k] }));
  return { matched, lis, modified, removed: removedCand.slice(zip), added: addedCand.slice(zip) };
}

/** acceptance 分区（items；双源组 baseline=cumulative / increment=increment；设计 §1.3/§4.6） */
function buildAcceptancePartition(base: PreparedSide, target: PreparedSide, opts: BuildOpts): ComparePartition {
  const groups = [
    { group: 'base', path: 'input_snapshot.original.acceptance', role: 'baseline' as const, semantics: 'cumulative' as const, baseItems: base.baselineItems, targetItems: target.baselineItems, baseNorm: base.baselineNorm, targetNorm: target.baselineNorm },
    { group: 'sup', path: 'input_snapshot.acceptanceSupplement', role: 'increment' as const, semantics: 'increment' as const, baseItems: base.supplementItems, targetItems: target.supplementItems, baseNorm: base.supNorm, targetNorm: target.supNorm },
  ];
  const sources = groups.map(g => ({
    path: g.path, role: g.role, semantics: g.semantics,
    basePresent: g.baseItems !== null, targetPresent: g.targetItems !== null,
  }));
  const basePresent = groups.every(g => g.baseItems !== null);
  const targetPresent = groups.every(g => g.targetItems !== null);
  const bothMissing = groups.every(g => g.baseItems === null && g.targetItems === null);
  const sideLen = (s: PreparedSide): number | null => {
    const parts = [s.baselineNorm, s.supNorm].filter((v): v is string => v !== null);
    return parts.length ? parts.reduce((a, b) => a + b.length, 0) : null;
  };
  const shell = {
    key: 'acceptance' as ComparePartitionKey, label: '验收条目', mode: 'items' as CompareMode, sources,
    baseState: (basePresent ? 'present' : 'missing') as ComparePartitionState,
    targetState: (targetPresent ? 'present' : 'missing') as ComparePartitionState,
    fullLength: { base: sideLen(base), target: sideLen(target) },
  };
  if (bothMissing) {
    return { ...shell, kind: 'unknown', counts: countEntries([]), entries: [], truncated: false, degraded: null };
  }
  const entries: CompareEntry[] = [];
  let degraded: CompareDegraded = null;
  for (const g of groups) {
    const bItems = g.baseItems, tItems = g.targetItems;
    if (bItems === null && tItems === null) continue; // 该组两侧全缺：无条目（sources 已表达缺失）
    const entrySemantics: CompareSemantics = bItems !== null && tItems !== null ? g.semantics : 'unknown';
    const itemEntry = (kind: CompareKind, bp: number | null, tp: number | null, note: string | null): CompareEntry => ({
      key: `I:${g.group}:${kind === 'removed' ? bp : tp}`, kind, source: g.path, semantics: entrySemantics,
      base: bp !== null ? textSide((bItems as string[])[bp], bp, g.semantics, opts.maxChunks) : nullSide(),
      target: tp !== null ? textSide((tItems as string[])[tp], tp, g.semantics, opts.maxChunks) : nullSide(),
      collapsed: false, lineCount: null, note,
    });
    // 该组块级降级（item-limit）：任一侧条目数超限 → 单条 BLOCK:{group}（全文相等性判定）
    if ((bItems !== null && bItems.length > ITEMS_MAX) || (tItems !== null && tItems.length > ITEMS_MAX)) {
      degraded = 'item-limit';
      const kind: CompareKind = bItems === null ? 'added' : tItems === null ? 'removed'
        : (g.baseNorm === g.targetNorm ? 'unchanged' : 'modified');
      entries.push({
        key: `BLOCK:${g.group}`, kind, source: g.path, semantics: entrySemantics,
        base: bItems !== null ? textSide(g.baseNorm as string, null, g.semantics, opts.maxChunks) : nullSide(),
        target: tItems !== null ? textSide(g.targetNorm as string, null, g.semantics, opts.maxChunks) : nullSide(),
        collapsed: false, lineCount: null, note: NOTE_BLOCK,
      });
      continue;
    }
    if (bItems === null || tItems === null) {
      // 一侧组缺失：存在侧逐条 added/removed，缺失侧恒 null+unknown（禁止倒填）
      const items = (bItems ?? tItems) as string[];
      const note = bItems === null ? NOTE_BASE_MISSING : NOTE_TARGET_MISSING;
      items.forEach((_text, pos) => entries.push(itemEntry(bItems === null ? 'added' : 'removed', bItems === null ? null : pos, tItems === null ? null : pos, note)));
      continue;
    }
    const { matched, lis, modified, removed, added } = matchItems(bItems, tItems);
    const byTarget = new Map<number, CompareEntry>();
    matched.forEach((p, k) => byTarget.set(p.tp, itemEntry(lis.has(k) ? 'unchanged' : 'reordered', p.bp, p.tp, null)));
    modified.forEach(p => byTarget.set(p.tp, itemEntry('modified', p.bp, p.tp, null)));
    added.forEach(tp => byTarget.set(tp, itemEntry('added', null, tp, null)));
    for (let tp = 0; tp < tItems.length; tp++) {
      const e = byTarget.get(tp);
      if (e) entries.push(e);
    }
    removed.forEach(bp => entries.push(itemEntry('removed', bp, null, null)));
  }
  const truncated = entries.some(e => e.base.truncated || e.target.truncated);
  return { ...shell, kind: aggregateKind(entries, false), counts: countEntries(entries), entries, truncated, degraded };
}

/** value 分区（scope 单维 / authorization write+deploy 双维；设计 §3.2/§3.4） */
function buildValuePartition(
  key: ComparePartitionKey, label: string,
  dims: Array<{ dimKey: string; path: string; baseVal: string | boolean | null; targetVal: string | boolean | null; labelOf: (v: string | boolean) => string }>,
): ComparePartition {
  const sources = dims.map(d => ({
    path: d.path, role: 'increment' as const, semantics: 'increment' as const,
    basePresent: d.baseVal !== null, targetPresent: d.targetVal !== null,
  }));
  const basePresent = dims.every(d => d.baseVal !== null);
  const targetPresent = dims.every(d => d.targetVal !== null);
  const bothMissing = dims.every(d => d.baseVal === null && d.targetVal === null);
  const shell = {
    key, label, mode: 'value' as CompareMode, sources,
    baseState: (basePresent ? 'present' : 'missing') as ComparePartitionState,
    targetState: (targetPresent ? 'present' : 'missing') as ComparePartitionState,
    fullLength: { base: null, target: null },
  };
  if (bothMissing) {
    return { ...shell, kind: 'unknown', counts: countEntries([]), entries: [], truncated: false, degraded: null };
  }
  const entries: CompareEntry[] = dims.map(d => {
    const bNull = d.baseVal === null, tNull = d.targetVal === null;
    const kind: CompareKind = bNull && tNull ? 'unchanged' : bNull ? 'added' : tNull ? 'removed'
      : (d.baseVal === d.targetVal ? 'unchanged' : 'modified');
    const semantics: CompareSemantics = bNull || tNull ? 'unknown' : 'increment';
    const note = bNull && tNull ? NOTE_BOTH_MISSING : bNull ? NOTE_BASE_MISSING : tNull ? NOTE_TARGET_MISSING : null;
    return {
      key: d.dimKey, kind, source: d.path, semantics,
      base: bNull ? nullSide() : valueSide(d.baseVal as string | boolean, d.labelOf(d.baseVal as string | boolean), 'increment'),
      target: tNull ? nullSide() : valueSide(d.targetVal as string | boolean, d.labelOf(d.targetVal as string | boolean), 'increment'),
      collapsed: false, lineCount: null, note,
    };
  });
  return { ...shell, kind: aggregateKind(entries, false), counts: countEntries(entries), entries, truncated: false, degraded: null };
}

/* ---------------- 脱敏摘要（设计 §5.3；≤SUMMARY_MAX，超限自尾截断+标记） ---------------- */

function clipText(v: string, max: number): string {
  const first = String(v ?? '').split('\n')[0];
  return first.length > max ? first.slice(0, max - 1) + '…' : first;
}

function buildMaskedSummary(code: string, baseNo: number, targetNo: number, partitions: ComparePartition[]): string {
  const lines: string[] = [`【两轮范围变更对照】${code} · 第 ${baseNo} 轮 → 第 ${targetNo} 轮`];
  const sideText = (side: CompareSideValue): string =>
    side.present ? (side.label ?? clipText(String(side.value ?? ''), 120)) : '未知（历史缺失）';
  for (const p of partitions) {
    const semLabel = p.key === 'acceptance' ? '累计快照+本轮追加' : '本轮追加';
    if (p.kind === 'unknown') {
      lines.push(`■ ${p.label}（${semLabel}）：两轮均未知（历史缺失）`);
      continue;
    }
    if (p.key === 'scope') {
      const e = p.entries[0];
      const bt = e ? sideText(e.base) : '—';
      const tt = e ? sideText(e.target) : '—';
      lines.push(`■ 执行范围（${semLabel}）：${bt} → ${tt}${e && e.kind === 'unchanged' ? '（未变）' : ''}`);
      continue;
    }
    if (p.key === 'authorization') {
      const w = p.entries.find(e => e.key === 'write');
      const d = p.entries.find(e => e.key === 'deploy');
      const dim = (e: CompareEntry | undefined): string => e ? `${sideText(e.base)}→${sideText(e.target)}` : '—→—';
      lines.push(`■ 授权字段（${semLabel}）：写入 ${dim(w)}；部署 ${dim(d)}`);
      continue;
    }
    const c = p.counts;
    let head = `■ ${p.label}（${semLabel}）：新增${c.added}/删除${c.removed}/修改${c.modified}/顺序变化${c.reordered}/未变${c.unchanged}`;
    if (p.baseState === 'missing') head += '；基准轮未知（历史缺失）';
    if (p.targetState === 'missing') head += '；目标轮未知（历史缺失）';
    lines.push(head);
    let shown = 0;
    for (const e of p.entries) {
      if (shown >= 5) break;
      if (e.kind === 'unchanged') continue;
      const clip = (side: CompareSideValue): string => side.present ? clipText(String(side.value ?? ''), 120) : '未知（历史缺失）';
      if (e.kind === 'added') lines.push(`  + ${clip(e.target)}`);
      else if (e.kind === 'removed') lines.push(`  - ${clip(e.base)}`);
      else if (e.kind === 'modified') lines.push(`  ~ ${clip(e.base)} → ${clip(e.target)}`);
      else if (e.kind === 'reordered') lines.push(`  ⇄ ${clip(e.target)}`);
      shown++;
    }
  }
  lines.push('（敏感信息已掩码；缺失历史显示为未知，未倒填）');
  let text = lines.join('\n');
  if (text.length > SUMMARY_MAX) text = text.slice(0, SUMMARY_MAX - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
  return text;
}

/* ---------------- DTO 组装与响应预算阶梯（设计 §4.5） ---------------- */

function buildDto(
  requirementId: number, code: string, baseNo: number, targetNo: number,
  base: PreparedSide, target: PreparedSide, opts: BuildOpts,
): RoundCompareDto {
  const partitions: ComparePartition[] = [
    buildLinesPartition('supplement', '原始补充', 'input_snapshot.supplement', base, target,
      s => ({ text: s.supplement, lines: s.supplementLines, norm: s.supplementNorm }), opts),
    buildLinesPartition('enhancedBody', 'AI增强正文', 'input_snapshot.confirmed.descriptionText', base, target,
      s => ({ text: s.enhancedBody, lines: s.enhancedLines, norm: s.enhancedNorm }), opts),
    buildAcceptancePartition(base, target, opts),
    buildValuePartition('scope', '执行范围', [
      { dimKey: 'scope', path: 'requirement_execution_round.scope', baseVal: base.scope, targetVal: target.scope, labelOf: v => ROUND_SCOPE_LABEL[v as RoundScope] ?? String(v) },
    ]),
    buildValuePartition('authorization', '授权字段', [
      { dimKey: 'write', path: 'requirement_execution_round."authorization".write', baseVal: base.authWrite, targetVal: target.authWrite, labelOf: v => (v ? '已授予' : '未授予') },
      { dimKey: 'deploy', path: 'requirement_execution_round."authorization".deploy', baseVal: base.authDeploy, targetVal: target.authDeploy, labelOf: v => (v ? '已授予' : '未授予') },
    ]),
  ];
  // 预算阶梯第 2 步：未变文本条目占位（字符串占位，非 null——null 专属缺失语义；value 分区保留原值）
  if (opts.placeholderUnchanged) {
    for (const p of partitions) {
      if (p.mode === 'value') continue;
      for (const e of p.entries) {
        if (e.kind !== 'unchanged') continue;
        const placeholder = `…（${e.lineCount ?? 1} 行未变）`;
        for (const side of [e.base, e.target]) {
          if (!side.present) continue;
          side.value = placeholder; side.chunks = null; side.truncated = false;
        }
        e.note = '响应预算省略未变文本';
      }
    }
  }
  // 预算阶梯第 3 步：丢弃全部 unchanged 条目（counts 保留）
  if (opts.dropUnchanged) {
    for (const p of partitions) p.entries = p.entries.filter(e => e.kind !== 'unchanged');
  }
  const changedTotal = partitions.reduce((a, p) => a + p.counts.added + p.counts.removed + p.counts.modified + p.counts.reordered, 0);
  const truncated = partitions.some(p => p.truncated);
  const degraded: CompareDegraded = partitions.some(p => p.degraded === 'line-limit') ? 'line-limit'
    : partitions.some(p => p.degraded === 'item-limit') ? 'item-limit' : null;
  return {
    requirementId, requirementCode: code, baseRoundNo: baseNo, targetRoundNo: targetNo,
    generatedAt: new Date().toISOString(),
    partitions, changedTotal,
    maskedSummaryText: buildMaskedSummary(code, baseNo, targetNo, partitions),
    truncated, degraded,
  };
}

/** 纯函数 DTO 构建（单测可直接注入两行夹具，不触 DB）；含 2MiB 响应预算阶梯。 */
export function buildRoundCompareDto(
  requirementId: number, requirementCode: string, baseRoundNo: number, targetRoundNo: number,
  baseRow: CompareRoundRow, targetRow: CompareRoundRow,
): RoundCompareDto {
  const base = prepareSide(baseRow), target = prepareSide(targetRow);
  const size = (d: RoundCompareDto): number => Buffer.byteLength(JSON.stringify({ ok: true, compare: d }), 'utf8');
  let dto = buildDto(requirementId, requirementCode, baseRoundNo, targetRoundNo, base, target, { maxChunks: MAX_CHUNKS });
  if (size(dto) > RESPONSE_BUDGET_BYTES) {
    dto = buildDto(requirementId, requirementCode, baseRoundNo, targetRoundNo, base, target, { maxChunks: 2 });
  }
  if (size(dto) > RESPONSE_BUDGET_BYTES) {
    dto = buildDto(requirementId, requirementCode, baseRoundNo, targetRoundNo, base, target, { maxChunks: 2, placeholderUnchanged: true });
  }
  if (size(dto) > RESPONSE_BUDGET_BYTES) {
    dto = buildDto(requirementId, requirementCode, baseRoundNo, targetRoundNo, base, target, { maxChunks: 2, placeholderUnchanged: true, dropUnchanged: true });
    dto.truncated = true;
    dto.degraded = 'response-budget';
  }
  if (size(dto) > RESPONSE_BUDGET_BYTES) {
    // 病态输入兜底：仅保留 counts + maskedSummaryText（sources/状态保留供 FE 渲染未知态）
    for (const p of dto.partitions) p.entries = [];
    dto.truncated = true;
    dto.degraded = 'response-budget';
  }
  return dto;
}

/** 对照取数结果：ok=false 时 missingRoundNo 供路由 404「第 N 轮不存在」 */
export type RoundCompareOutcome =
  | { ok: true; compare: RoundCompareDto }
  | { ok: false; missingRoundNo: number };

/** 只读对照入口：两轮流式点查恰 1 次 SELECT（设计 §2.4），纯计算构建 DTO；零写入零副作用。 */
export async function getRoundCompare(
  requirementId: number, requirementCode: string, baseRoundNo: number, targetRoundNo: number,
): Promise<RoundCompareOutcome> {
  const rows = await query<CompareRoundRow>(
    'SELECT id, round_no, scope, "authorization", input_snapshot, created_at FROM requirement_execution_round WHERE requirement_id = $1 AND round_no = ANY($2::int[])',
    [requirementId, [baseRoundNo, targetRoundNo]]);
  const base = rows.find(r => Number(r.round_no) === baseRoundNo);
  const target = rows.find(r => Number(r.round_no) === targetRoundNo);
  if (!base) return { ok: false, missingRoundNo: baseRoundNo };
  if (!target) return { ok: false, missingRoundNo: targetRoundNo };
  return { ok: true, compare: buildRoundCompareDto(requirementId, requirementCode, baseRoundNo, targetRoundNo, base, target) };
}