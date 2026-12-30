import { z } from 'zod';

/**
 * 设计资料读取回执契约与解析（REQ-2026-1512，设计 §7.2/§8）。
 * 契约唯一来源：docs/design/2026-12-14-req-2026-1512-design-assets.md。
 * 本模块为纯函数（无 DB/网络依赖），便于探针单测（仿 task-resource-manifest/task-comparison 先例）：
 * - 主通道：TL 经 at-cli task event append <taskId> assets_read_reported --content receipt='<JSON>'
 *   回传，队列 30s poller 顺带读取（任务中途可见）；
 * - 兜底通道：最终结果 summary/文本附件末尾 ```heideng-assets-read 围栏 JSON 块，验收时补缺不覆盖。
 * 任何解析/校验失败一律返回 null/跳过非法项，绝不抛错阻塞任务收敛或查询响应。
 * sha256_match/version_match 由服务端落库时确定性复算（design-asset-service），TL 自报值不采信。
 */

/** 围栏块语言标记（沿用 heideng-resources/heideng-comparison 范式） */
export const ASSETS_READ_MARKER = 'heideng-assets-read';
/** 任务事件类型（TL 回传主通道；BFF listTaskEvents 按此过滤） */
export const ASSETS_READ_EVENT_TYPE = 'assets_read_reported';
/** 任务文件空间内设计资料目录（派发上传与 TL 读取的约定路径前缀）。
 *  DEF-02 通道修订（TL 仲裁，设计 v1.1 D3/§7.1）：平台任务文件 ACL——普通路径（inputs/ 等）
 *  写入仅限任务 assignee，可见非 guest 成员可写 attachments/**；BFF 团队令牌为创建者
 *  （可见 human 成员、非 assignee），故上传前缀取 attachments/design-assets/。
 *  读取通道不变：TL 以任务参与者身份 task file list/read（可见成员读权限覆盖全部任务文件）。 */
export const ASSET_REMOTE_DIR = 'attachments/design-assets/';

/** 清单条目（design_asset_manifest.items JSONB 形态，设计 §4） */
export interface AssetManifestItem {
  assetId: number;
  name: string;
  purpose: string;
  version: number;
  fileName: string;
  mime: string;
  size: number;
  sha256: string;
}

/** 归一化后的单文件回执（落库前的纯数据形态） */
export interface AssetReadEntry {
  name: string;
  version: number;
  /** TL 实际计算的 SHA-256（read 必有；failed 可缺） */
  sha256: string | null;
  /** ISO8601 → UTC ISO；解析失败为 null（不阻断） */
  readAt: string | null;
  status: 'read' | 'failed';
  reason: string | null;
  evidence: string | null;
}

/** 用途中文标签（任务正文文件表与前端徽标同口径） */
export const PURPOSE_LABEL: Record<string, string> = {
  prototype: '原型', design: '设计稿', style: '样式', bundle: '资源包',
};

/** 大小展示（任务正文文件表用；KiB/MiB 一位小数） */
export function formatAssetSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + 'MiB';
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + 'KiB';
  return bytes + 'B';
}

/** 执行侧契约条款（单一事实源）：注入 buildTaskContent【设计资料】段之后。
 *  与 COMPARISON_CLAUSE/RESOURCE_MANIFEST_CLAUSE 同机制并列，互不干扰；条款不含任何凭证。 */
export const ASSETS_READ_CLAUSE = [
  '【设计资料实际读取与回执契约（黑灯产线）】',
  '- 你必须实际读取上述每份文件正文（不是只看清单），读取后计算 SHA-256（如 sha256sum）并与清单比对，然后立即回传读取回执：',
  '  at-cli task event append <taskId> assets_read_reported --content receipt=\'<JSON>\' --idempotency-key assets-read:<taskId>:<序号>',
  '  receipt JSON 格式：',
  '  { "manifestId": <清单ID>, "files": [ { "name": "<文件名>", "version": 2, "sha256": "<实际计算值>",',
  '      "readAt": "<ISO8601 UTC>", "status": "read", "evidence": "<≤500字正文摘录，证明实际读取，如文中随机标识>" } ] }',
  '- version 用整型（示例 2）；也兼容纯数字字符串 "2" 或文件表记法 "v1"/"v-1" 字符串（去前缀后仍须正整数）；不确定时用整型。',
  '- 读取失败的文件：status="failed"、reason="<原因>"；先在本任务内重试读取（至多 3 次），仍失败再回传 failed。',
  '- 读取失败不需要也不允许重新下发任务；在原任务重试即可，重试成功后再次回传（同 name 覆盖更新）。',
  '- 发送成功 ≠ 读取成功：未实际读取文件不得回传 read。',
  '- 兜底：最终交付结果末尾另附一个语言标记为 `heideng-assets-read` 的围栏 JSON 块（内容同上 receipt JSON）。',
  '- 归档（ZIP）本期作为原始文件保管：读取=下载并校验 SHA-256，无需解析包内文件。',
  '- 回执只含文件名/版本/哈希/时间/摘录，严禁携带任何凭证。',
].join('\n');

/** 任务正文【设计资料】段（纯函数；manifest 为派发时绑定的固定清单快照） */
export function buildAssetsTaskSection(manifest: {
  id: number; version: number; totalBytes: number; items: AssetManifestItem[];
}): string {
  return [
    '【设计资料】',
    `清单 ID：${manifest.id}（版本 v${manifest.version}，${manifest.items.length} 份，合计 ${formatAssetSize(manifest.totalBytes)}）`,
    `读取方式（任务范围内，无外部链接）：文件已上传至本任务文件空间 ${ASSET_REMOTE_DIR} 目录。`,
    '用 at-cli task file list <taskId> 列出文件，再 at-cli task file read <taskId> <fileRef> --output-file <本地路径> 读取。',
    '文件清单（名称 | 用途 | 版本 | 大小 | SHA-256）：',
    ...manifest.items.map(it =>
      `- ${it.name} | ${PURPOSE_LABEL[it.purpose] || it.purpose} | v${it.version} | ${formatAssetSize(it.size)} | ${it.sha256}`),
  ].join('\n');
}

/* ---------- 回执载荷校验（防御性净化：非法项跳过，不阻断整包） ---------- */

const SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_TEXT_CHARS = 500;
/** 单包文件数上限（清单最多 10 份；超出部分截断，防恶意大包） */
const MAX_FILES_PER_RECEIPT = 10;
/** receipt JSON 字符串长度上限（10 份 × 元数据 + 500 字摘录，64KiB 足够） */
const MAX_RECEIPT_CHARS = 64 * 1024;

/** DEF-04：version 鲁棒归一——TL 按任务正文文件表「v1」展示记法自然回传 "v1" 字符串，
 *  原 z.coerce.number() 得 NaN 致整份回执静默丢弃（QA 第二轮 R1 真实回执两轮被丢）。
 *  接受：正整数、纯数字字符串、vN/v-n 前缀字符串（大小写不敏感，去前缀后仍须正整数）；
 *  垃圾值（v0/x1/0/-1/小数/空串等）照旧拒绝。其余字段不动。 */
const versionSchema = z.preprocess(v => {
  if (typeof v === 'number') return v;
  if (typeof v === 'string') {
    const s = v.trim().replace(/^v-?/i, '');
    if (/^\d+$/.test(s)) return Number(s);
  }
  return v; // 非数字形态原样交给 number 校验拒绝
}, z.number().int().positive());

const readEntrySchema = z.object({
  name: z.string().min(1).max(255),
  version: versionSchema,
  sha256: z.string().regex(SHA256_RE).optional(),
  readAt: z.string().max(64).optional(),
  status: z.enum(['read', 'failed']),
  reason: z.string().max(5000).optional(),
  evidence: z.string().max(5000).optional(),
});

const receiptSchema = z.object({
  manifestId: z.coerce.number().int().positive(),
  files: z.array(z.unknown()).max(100),
});

function normText(v: string | undefined): string | null {
  if (!v) return null;
  const s = v.trim();
  return s ? s.slice(0, MAX_TEXT_CHARS) : null;
}

function normReadAt(v: string | undefined): string | null {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/**
 * 解析并归一化回执载荷。raw 可为对象或 JSON 字符串。
 * manifestId 必须 = 该执行快照清单 ID（防串单）；name 必须命中清单 items（未知名称跳过）。
 * read 缺 sha256/格式非法 → 跳过该项（服务端无法复算校验，不造数）。任何失败 → null，绝不抛错。
 */
export function parseAssetReceipt(
  raw: unknown, expectedManifestId: number, items: AssetManifestItem[],
): AssetReadEntry[] | null {
  try {
    let obj: unknown = raw;
    if (typeof raw === 'string') {
      if (raw.length > MAX_RECEIPT_CHARS) return null;
      obj = JSON.parse(raw);
    }
    const parsed = receiptSchema.safeParse(obj);
    if (!parsed.success) return null;
    if (parsed.data.manifestId !== expectedManifestId) return null;
    const byName = new Map(items.map(it => [it.name, it]));
    const out: AssetReadEntry[] = [];
    for (const f of parsed.data.files.slice(0, MAX_FILES_PER_RECEIPT)) {
      const e = readEntrySchema.safeParse(f);
      if (!e.success) continue;
      const d = e.data;
      if (!byName.has(d.name)) continue;
      if (d.status === 'read' && (!d.sha256 || !SHA256_RE.test(d.sha256))) continue;
      out.push({
        name: d.name,
        version: d.version,
        sha256: d.sha256 ?? null,
        readAt: normReadAt(d.readAt),
        status: d.status,
        reason: d.status === 'failed' ? normText(d.reason) : null,
        evidence: normText(d.evidence),
      });
    }
    return out.length ? out : null;
  } catch {
    return null;
  }
}

/** 围栏块抽取：```heideng-assets-read … ```；多个块时取最后一个可解析且校验通过的（执行侧约定附在末尾） */
const FENCED_RE = /```heideng-assets-read\s*([\s\S]*?)```/g;

export function parseAssetReadFromText(
  text: string | null | undefined, expectedManifestId: number, items: AssetManifestItem[],
): AssetReadEntry[] | null {
  if (!text) return null;
  let last: AssetReadEntry[] | null = null;
  for (const m of text.matchAll(FENCED_RE)) {
    const r = parseAssetReceipt(m[1].trim(), expectedManifestId, items);
    if (r) last = r;
  }
  return last;
}

/** 事件 content → 回执：主形态 content.receipt 为 JSON 字符串；兼容 content 本身即 receipt 对象
 *  （manifestId + files 直挂，TL 用 --content 点键展开时的防御性兼容）。 */
/** 事件 content → 回执（DEF-05 三形态兼容）：
 *  ① content.receipt 为对象——at-cli `--content receipt='<JSON>'` 实际把 JSON 字符串值解析为对象
 *    （R5 真实事件形态，QA r5-tl-receipt-events.json 实证）；
 *  ② content.receipt 为 JSON 字符串（契约文本形态）；
 *  ③ content 本身即 receipt 对象（manifestId + files 直挂，点键展开防御性兼容）。 */
export function receiptFromEventContent(
  content: Record<string, unknown>, expectedManifestId: number, items: AssetManifestItem[],
): AssetReadEntry[] | null {
  if (content.receipt && typeof content.receipt === 'object') {
    return parseAssetReceipt(content.receipt, expectedManifestId, items);
  }
  if (typeof content.receipt === 'string') {
    return parseAssetReceipt(content.receipt, expectedManifestId, items);
  }
  if (content.manifestId !== undefined && Array.isArray(content.files)) {
    return parseAssetReceipt(content, expectedManifestId, items);
  }
  return null;
}

/** DEF-05：事件列表 → 回执条目（运行期主通道纯函数管线，便于探针）。
 *  不依赖服务端 type 过滤（天然兼容过滤参数/包络差异）：本地按 type 过滤 + createdAt 升序
 *  + 逐事件 receiptFromEventContent 解析；混杂的非回执事件天然跳过。
 *  输出按时间序展开，upsert 顺序处理即 last-wins（与逐事件 upsert 终态等价）。 */
export function entriesFromEvents(
  events: Array<{ type: string; content: Record<string, unknown>; createdAt: string }>,
  expectedManifestId: number, items: AssetManifestItem[],
): AssetReadEntry[] {
  const out: AssetReadEntry[] = [];
  const sorted = events
    .filter(ev => ev.type === ASSETS_READ_EVENT_TYPE)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  for (const ev of sorted) {
    const entries = receiptFromEventContent(ev.content, expectedManifestId, items);
    if (entries?.length) out.push(...entries);
  }
  return out;
}
