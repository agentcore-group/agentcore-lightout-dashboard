import { z } from 'zod';
import type { TeamTaskResult } from '../adapters/agentteams-task';

/**
 * 任务「改前/改后」对比载荷（REQ-2026-1047）。
 * 契约唯一来源：docs/design/2026-12-11-req-2026-1047-task-comparison.md。
 * 本模块为纯函数（无 DB/网络依赖），便于探针单测：
 * - 单兵链路：agent_task.result_text 末尾 ```heideng-comparison 围栏 JSON 块 → 任务终态 UPDATE 写 comparison 列；
 * - 团队链路：结果附件 comparison.json（优先）/ final-report.md 等文本附件或 summary 围栏块 → 只读查询实时归一，不落库。
 * 任何解析/校验失败一律返回 null（前端占位语义），绝不抛错阻塞任务完成或查询响应。
 */

/** 围栏块语言标记（沿用 heideng-resources 范式） */
export const COMPARISON_MARKER = 'heideng-comparison';

/** 载荷 JSON 总长上限（字符）：对齐富文本 MAX_RICH_TEXT 先例 */
const MAX_PAYLOAD_CHARS = 12_000_000;
/** 单图 data-uri 的 base64 部分上限（字符）：4MiB ≈ 3MB 二进制（对齐草稿图片先例） */
const MAX_DATA_URI_B64_CHARS = 4 * 1024 * 1024;
/** image 字段上限：data-uri 前缀 + base64；fileRef 形态另受 512 字符约束 */
const MAX_IMAGE_FIELD_CHARS = MAX_DATA_URI_B64_CHARS + 64;
/** fileRef 形态长度上限 */
const MAX_FILE_REF_CHARS = 512;
/** data-uri 形态：仅 png/jpeg/webp（拒绝 gif/svg——svg 可携带脚本，安全红线） */
const DATA_URI_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;

/** 执行侧契约条款（单一事实源）：单兵注入 buildPrompt【输出格式】、团队注入 buildTaskContent 任务正文。
 *  不改 injectTeamContract/TL 提示词注入机制；对 parseResourceManifest（只认 heideng-resources）零干扰。 */
export const COMPARISON_CLAUSE = [
  '【改前/改后对比交付契约（REQ-2026-1047）】',
  '任务完成时，若本次改动存在可对比的前后差异，必须在最终回复/交付报告末尾附一个语言标记为 `heideng-comparison` 的围栏 JSON 块，示例：',
  '```heideng-comparison',
  '{ "type": "feature", "before": { "text": "改前功能说明" }, "after": { "text": "改后功能说明" } }',
  '```',
  '- type=ui（UI 类改动）：before/after 各给 { "image": "<截图引用>", "caption": "可选说明≤200字符" }。',
  '  单兵（AG-UI 回复）截图必须 data-uri 内联（data:image/png;base64,…，仅 png/jpeg/webp，单图二进制 ≤3MB）；',
  '  团队链路推荐把改前/改后截图作为本任务结果附件上传（建议命名 before.png/after.png），image 填上传返回的精确 fileRef；data-uri 内联亦可（兜底）。',
  '- type=feature（功能类改动）：before/after 各给 { "text": "改前/改后功能说明" }（各 ≤4000 字符，如实描述差异，不夸大）。',
  '- 可选 title ≤60 字符；某侧截图缺失时 image 填空串（dashboard 显示缺失占位）。',
  '- 团队链路也可上传 comparison.json 结果附件（内容即上述载荷 JSON，无围栏），dashboard 优先解析该附件。',
  '- 无对比数据则不附块（dashboard 显示「本次任务未提供改前/改后对比」占位）；块内/附件内严禁携带任何凭证。',
].join('\n');

/** 对比侧归一化 DTO：ui → kind:'image'；feature → kind:'text'（设计 §1.5） */
export type ComparisonSideDto =
  | { kind: 'image'; image: string; caption: string | null }  // image = data-uri 或同源代理路径；'' = 缺失
  | { kind: 'text'; text: string };

export interface ComparisonDto {
  type: 'ui' | 'feature';
  title: string | null;
  before: ComparisonSideDto;
  after: ComparisonSideDto;
}

/** 解析上下文：单兵仅 data-uri；团队需 idOrCode（拼代理路径）与结果附件 fileRefs 白名单。
 *  REQ-2026-1604（§1.6 additive）：taskId 非空时代理路径追加 &taskId=（历史轮对比归属校验用）；
 *  缺省不传 = 现状路径逐字不变。 */
export type ComparisonCtx = 'solo' | { idOrCode: string; allowedFileRefs: ReadonlySet<string>; taskId?: string };

/* ---------- zod 载荷校验（设计 §1.2） ---------- */

/** ui 侧：严格 {image, caption?} 形态（出现 text 等额外键 → 无效） */
const uiSideSchema = z.object({
  image: z.string().max(MAX_IMAGE_FIELD_CHARS),
  caption: z.string().max(200).optional(),
}).strict();

/** feature 侧：严格 {text} 形态（出现 image 等额外键 → 无效） */
const featureSideSchema = z.object({
  text: z.string().max(4000),
}).strict();

const payloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ui'),
    title: z.string().max(60).optional(),
    before: uiSideSchema,
    after: uiSideSchema,
  }),
  z.object({
    type: z.literal('feature'),
    title: z.string().max(60).optional(),
    before: featureSideSchema,
    after: featureSideSchema,
  }),
]);

/** 归一化单侧截图引用：data-uri 校验透传；团队 fileRef 白名单外 → ''（缺失占位）；命中 → 同源代理路径 */
function normalizeImage(image: string, ctx: ComparisonCtx): string | null {
  if (image === '') return '';                       // 该侧截图缺失（合法，前端占位）
  const m = DATA_URI_RE.exec(image);
  if (m) {
    // data-uri：mime 白名单 + base64 长度上限；违反 → 整个载荷无效
    return m[2].length <= MAX_DATA_URI_B64_CHARS ? image : null;
  }
  if (image.startsWith('data:')) return null;        // 非法 data-uri（gif/svg/畸形）→ 无效
  // fileRef 形态：仅团队链路合法（单兵无附件空间）
  if (ctx === 'solo') return null;
  if (image.length > MAX_FILE_REF_CHARS) return null;
  if (!ctx.allowedFileRefs.has(image)) return '';    // 白名单外 → 缺失占位（代理端点仍二次校验，纵深防御）
  // REQ-2026-1604（§1.6）：显式历史轮 taskId 追加代理参数（缺省不传 = 现状路径逐字不变）
  return '/api/requirements/' + encodeURIComponent(ctx.idOrCode) +
    '/task-comparison/image?ref=' + encodeURIComponent(image) +
    (ctx.taskId ? '&taskId=' + encodeURIComponent(ctx.taskId) : '');
}

/**
 * 解析并归一化对比载荷。raw 可为对象或 JSON 字符串（comparison.json 附件内容）。
 * 任何失败 → null；绝不抛错。
 */
export function parseComparisonPayload(raw: unknown, ctx: ComparisonCtx): ComparisonDto | null {
  try {
    let obj: unknown = raw;
    if (typeof raw === 'string') {
      if (raw.length > MAX_PAYLOAD_CHARS) return null;
      obj = JSON.parse(raw);
    }
    const parsed = payloadSchema.safeParse(obj);
    if (!parsed.success) return null;
    const p = parsed.data;
    if (p.type === 'ui') {
      const before = normalizeImage(p.before.image, ctx);
      const after = normalizeImage(p.after.image, ctx);
      if (before == null || after == null) return null;
      return {
        type: 'ui',
        title: p.title ?? null,
        before: { kind: 'image', image: before, caption: p.before.caption ?? null },
        after: { kind: 'image', image: after, caption: p.after.caption ?? null },
      };
    }
    return {
      type: 'feature',
      title: p.title ?? null,
      before: { kind: 'text', text: p.before.text },
      after: { kind: 'text', text: p.after.text },
    };
  } catch {
    return null;
  }
}

/** 围栏块抽取：```heideng-comparison … ```；多个块时取最后一个可解析且校验通过的（执行侧约定附在末尾） */
const FENCED_RE = /```heideng-comparison\s*([\s\S]*?)```/g;

export function parseComparisonFromText(text: string | null | undefined, ctx: ComparisonCtx): ComparisonDto | null {
  if (!text) return null;
  let last: ComparisonDto | null = null;
  for (const m of text.matchAll(FENCED_RE)) {
    const c = parseComparisonPayload(m[1].trim(), ctx);
    if (c) last = c;
  }
  return last;
}

/** basename（fileRef 形如 shared/tasks/<id>/result/comparison.json） */
function baseName(ref: string): string {
  const i = ref.lastIndexOf('/');
  return i >= 0 ? ref.slice(i + 1) : ref;
}

/**
 * 团队链路解析优先级（设计 §3.2）：逐结果（version 降序，最新交付优先）——
 * ① comparison.json 附件（JSON.parse + 校验）；② summary 与文本附件（.md/.txt，每结果至多读 8 个）围栏块。
 * 命中即停；单附件读取失败跳过继续（readText 由调用方注入，内部已容错）；全部无效 → null。
 * 纯逻辑依赖注入（results + readText），无网络/DB，便于探针单测。
 * REQ-2026-1604（§1.6 additive）：第四参 taskId 非空时截图代理路径追加 &taskId=（历史轮对比）；
 * 缺省不传 = 现状路径逐字不变。
 */
export async function pickTeamComparison(
  results: TeamTaskResult[],
  readText: (fileRef: string) => Promise<string>,
  idOrCode: string,
  taskId?: string,
): Promise<ComparisonDto | null> {
  const allowedFileRefs = new Set(results.flatMap(r => r.fileRefs));
  const ctx: ComparisonCtx = { idOrCode, allowedFileRefs, ...(taskId ? { taskId } : {}) };
  for (const r of results) {
    // ① comparison.json 附件（basename 精确匹配，取第一个）
    const jsonRef = r.fileRefs.find(ref => baseName(ref) === 'comparison.json');
    if (jsonRef) {
      const text = await readText(jsonRef).catch(() => '');
      if (text && text.length <= MAX_PAYLOAD_CHARS) {
        const c = parseComparisonPayload(text, ctx);
        if (c) return c;
      }
    }
    // ② summary 围栏块
    const fromSummary = parseComparisonFromText(r.summary, ctx);
    if (fromSummary) return fromSummary;
    // ② 文本附件围栏块（.md/.txt；每结果至多读 8 个文件；读取后 >12M 字符跳过）
    let reads = 0;
    for (const ref of r.fileRefs) {
      if (reads >= 8) break;
      if (ref === jsonRef || !/\.(md|txt)$/i.test(ref)) continue;
      reads++;
      const text = await readText(ref).catch(() => '');
      if (!text || text.length > MAX_PAYLOAD_CHARS) continue;
      const c = parseComparisonFromText(text, ctx);
      if (c) return c;
    }
  }
  return null;
}

/** 图片魔数嗅探（设计 §4.3）：上游 Content-Type 不在白名单时兜底；仅 png/jpeg/webp */
export function sniffImageMime(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}