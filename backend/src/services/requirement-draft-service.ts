import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { query, queryOne, exec, withAdvisoryLock } from '../db/pool';
import { config } from '../config';
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';
import { AdapterError } from '../domain/ports';
import { getEndpointApiKey, invokeAgentTask, AgentTaskCancelledError, AgentTaskTimeoutError, type AguiContentPart } from '../adapters/agentcore';
import { resolveProjectAgentcoreRuntime, getSnapshot, syncAgentcoreAgentsForProject } from './sync-service';
import { locateEndpoint, findAgentEndpoints, type SnapshotEndpoint } from './agent-task-service';
import { getProject, type ProjectDto } from './project-service';
import { STATUS_LABEL, findRequirement, ACTIVE_QUEUE_STATUSES } from './requirement-service';
import { assertNotDraining, trackInflight } from './runtime-state';
import { buildDraftCodeContext, buildContinueDraftContext, rankOverlapCandidates, SHARED_WORDS_CLIP, type OverlapCandidate } from './draft-context-service';
// REQ-2026-1724（D2）：续轮预检复用轮次只读查询（函数级运行期引用，模块顶层零跨模块调用）
// REQ-2026-1732：422 文案单一助手 continueModifyBlockedDetail 共用（E-RND-31 同口径，无第二套模板）
import { getLatestRound, continueModifyBlockedDetail } from './requirement-round-service';
// REQ-2026-1746：继续修改状态允许集合（['done']，恢复 done 续轮）——与 E-RND-31 同一常量，禁止另写字面量
import { CONTINUE_MODIFY_ALLOWED_STATUSES } from '../domain/requirement-status';
// 项目上下文包 P1（设计 docs/design/2026-12-19-project-context-pack.md §2.3）：业务背景概况段
// （纯函数渲染，ctx.project 已含 businessContext，零额外查询；空业务背景零注入）
import { renderOverviewSection, DRAFTER_OVERVIEW_BUDGETS } from '../domain/project-context';
// 项目上下文包 P2（设计 §3.6）：项目档案综述段（≤1500 clip；无档案零注入）
import { loadProfileForDispatch } from './project-profile-service';
import { clipProfileForDrafter } from '../domain/project-profile';

/**
 * AI 帮写草稿服务（HD-DRAFT-009，契约 = docs/design/2026-12-09-hd-draft-009-requirement-draft.md；
 * 图片输入扩展 REQ-2026-1030，契约 = docs/design/2026-12-10-req-2026-1030-draft-image-input.md；
 * 既有需求重合度检测 REQ-2026-1440，契约 = docs/design/2026-12-11-req-2026-1440-draft-overlap.md；
 * 代码现状注入与重合粗筛前移 REQ-2026-1520，契约 = docs/design/2026-12-15-req-2026-1520-draft-code-context-and-overlap-prefilter.md）：
 * 一句话想法（可附图片）→ hd-ra（团队外专职起草 agent）AG-UI 起草 → ```json 围栏解析 + zod 校验 → 内存态草稿。
 * REQ-2026-1440：起草前只读注入当前项目九状态全量既有需求清单（条数/摘要上限控 token）；
 * 草稿契约扩展可选 overlap 数组与 suggestion（旧 drafter 输出缺省视为无重合）；重合编号只读 DB 对账防编造。
 * 图片仅内存流转（HTTP body → DraftRunCtx → AG-UI 请求体 → GC），绝不进 DraftRecord/DraftDto/日志/事件/数据库。
 * 链路：byProject 解析工作空间（resolveProjectAgentcoreRuntime）+ 显式 drafter agentId（app_setting 可配置，
 * 禁止 byAgent 反查——hd-ra 不在任何团队）→ locateEndpoint（快照含 custom agents）→ getEndpointApiKey（仅内存）
 * → invokeAgentTask（固定 5 分钟超时）。
 * 硬约束：草稿纯内存态（模块级 Map），零 DDL；不写 agent_task / event_log / requirement_event，
 * 不调用 prepareAgentTask / runPreparedAgentTask / recordEvent / addRequirementEvent（执行记录零污染）。
 * REQ-2026-1560（契约 = docs/design/2026-12-18-req-2026-1560-drafter-endpoint-ready-wait.md）：
 * 预检端点未就绪（agent 在快照中存在但无 READY 端点，且非「未开公网入口」情形）时自动同步一次快照
 * 并重定位（仅一次，防同步风暴）；仍未就绪按「部署中 / 没有服务端点」细化文案。命中路径零新增云调用，
 * 单飞 / 202 / 轮询 / 5 分钟超时语义零变化；locateEndpoint 本体与 resolveDrafterAgentId 消歧口径零改动。
 * REQ-2026-1605（契约 = docs/design/2026-12-20-req-2026-1605-ai-draft-chain-contract.md）：
 * ① invokeAgentTask 终态立即收尾 + 超时/中断 partialText 经完整 parseDraft+zod+重合对账抢救（partialRecovered 标记）；
 * ② 取消端点 cancelDraft（幂等，发起人/管理员所有权门禁）+ AbortController 主动中断 AG-UI；
 * ③ 单飞粒度改「用户×项目」，终态/取消后零冷却立即重发；④ DraftDto additive 阶段枚举/traceId/分阶段耗时/timeoutMs；
 * ⑤ [draft-trace] 单行结构化日志（凭证/图片/prompt/原文脱敏红线）；⑦ 预检冷路径同步 8s 预算（1560 语义不变）。
 * 硬边界不变：零 DDL、草稿纯内存态、执行记录零污染、不加大 5 分钟超时、凭证与图片仅内存流转。
 * REQ-2026-1717（契约 = docs/design/2026-12-24-req-2026-1717-draft-image-downscale.md §2.4/§3.1/§3.2/§3.3）：
 * images 项 additive 允许可选 meta{bytes,width,height}（客户端上报原图元数据，严格校验，违反复用 INVALID_ITEM）；
 * 四项硬校验与 EMPTY_INPUT 组合规则口径不变（受理集只扩大）；draft.accepted additive 新增 imageStats
 * （处理后字节/宽高=服务端派生：精确换算+纯 TS 只读头部解析，失败 null 绝不拒绝；处理前=客户端 meta，缺失 null；
 * 无图省略 imageStats 键，纯文本日志与基线逐字节一致）；meta 仅消费于 startDraft 日志组装，
 * 不进 AG-UI parts/DraftRecord/DraftDto；图片内容与 mime 绝不进日志（1605 §5.2 红线继承）。
 */

/** 缺省起草 agent（hd-ra，团队外）；app_setting 无 drafter_agent_id 行时读时回落，不在 init.sql 播种 */
export const DEFAULT_DRAFTER_AGENT_ID = process.env.DRAFTER_AGENT_ID?.trim() || '';
const SETTING_KEY = 'drafter_agent_id';
/** AG-UI 调用超时：固定 5 分钟（TL 决策⑥），不开放请求参数 */
const DRAFT_TIMEOUT_MS = 300_000;
/** REQ-2026-1605 §7：预检冷路径同步等待预算（模块常量，不开放请求参数；一次性 setTimeout/unref/settle 即 clear，
 *  draft-context-service 3s 预算同范式）。超预算不再等待，用现有快照立即重定位；后台 sync 继续 fire-and-forget。
 *  REQ-2026-1560 触发条件/仅一次/排除项/细化文案逐字不变。 */
const PRECHECK_SYNC_BUDGET_MS = 8_000;
/** 终态草稿保留 30 分钟；惰性清扫（不新增定时器，对既有 poller 节奏零影响） */
const DRAFT_TTL_MS = 30 * 60 * 1000;
/** Map 容量上限：超限时按 createdAt 从最旧终态记录逐出；running 永不逐出 */
const MAX_DRAFTS = 200;

/* ---------- 图片输入（REQ-2026-1030 契约 §3.1/§4.2）：口径终值见设计文档，前后端预校验同口径 ---------- */

/** 张数上限（任务书建议口径，模型 base64 上限 250 张远未触及） */
const MAX_DRAFT_IMAGES = 4;
/** 单图上限：base64 字符数 ≤4MiB（ASCII 字符数=字节数，≈3MB 二进制；createBody 12M 字符先例内收紧） */
const MAX_IMAGE_BASE64 = 4 * 1024 * 1024;
/** mime 白名单（trim+toLowerCase 归一后精确匹配）；拒绝 gif/svg 等 */
const IMAGE_MIME_WHITELIST = ['image/png', 'image/jpeg', 'image/webp'];
/** 裸 base64 字符集（标准字母表 + 可选尾部填充；拒绝 data: 前缀/空白/换行） */
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
/** REQ-2026-1717 §3.1：meta.bytes 上界（与前端原始文件门同口径，20MiB） */
const MAX_META_BYTES = 20 * 1024 * 1024;
/** REQ-2026-1717 §3.1：meta.width/height 上界（覆盖任何现实图片，含超长截图） */
const MAX_META_EDGE = 65535;

/** REQ-2026-1717 §3.1：客户端上报的原图（处理前）元数据，纯观测——仅消费于 startDraft 日志组装
 *  （imageStats src* 字段），绝不进 AG-UI parts/DraftRecord/DraftDto/事件/数据库 */
export interface DraftImageMeta {
  /** 原始文件二进制字节数（File.size） */
  bytes: number;
  /** 原始宽（EXIF 方向修正后） */
  width: number;
  /** 原始高（EXIF 方向修正后） */
  height: number;
}

/** 图片输入项（严格两键 {data,mimeType}，或 additive 三键含可选 meta——REQ-2026-1717 §3.1）：
 *  仅内存流转，绝不进 DraftRecord/DraftDto/日志/事件（meta 仅 startDraft 日志组装消费） */
export interface DraftImageInput {
  /** 裸 base64（无 data: 前缀） */
  data: string;
  /** 归一后的小写 mime（image/png | image/jpeg | image/webp） */
  mimeType: string;
  /** REQ-2026-1717：可选原图元数据（旧客户端两键形态缺省；解码失败兜底透传亦省略） */
  meta?: DraftImageMeta;
}

/** DRAFT_IMAGE_INVALID 机器可读子码（契约 §4.2 reason 表，前端/测试断言用） */
export type DraftImageInvalidReason =
  | 'TOO_MANY_IMAGES' | 'IMAGE_TOO_LARGE' | 'UNSUPPORTED_MIME'
  | 'INVALID_BASE64' | 'INVALID_ITEM' | 'EMPTY_INPUT';

/** 图片校验错误（契约 §4.2）：路由 catch → 400 结构化 error 体（code+index+reason）。
 *  不 extends AdapterError——输入校验属 400 语义，避免误入全局 422 业务预检通道。
 *  detail 只含序号/大小/mime 元数据，绝不携带 base64 内容（隐私红线 §7 P4）。 */
export class DraftImageInvalidError extends Error {
  readonly code = 'DRAFT_IMAGE_INVALID';
  constructor(detail: string, public readonly index: number | null, public readonly reason: DraftImageInvalidReason) {
    super(detail);
    this.name = 'DraftImageInvalidError';
  }
}

/** 图片语义校验（契约 §3.1/§4.2；REQ-2026-1717 §3.1/§3.2 additive 扩展）：项形态/张数/单图大小/mime 白名单/
 *  base64 形态/idea+images 组合。全部图片类违反收敛本函数（单一结构化口径），返回净化后的
 *  {data,mimeType,meta?}[]（mimeType 已归一；meta 仅在客户端携带且形态合法时保留）。
 *  四项硬校验阈值/顺序/reason 码表与 EMPTY_INPUT 组合规则口径不变（受理集只扩大）；
 *  校验顺序：项键集形态 → data 大小 → mime → base64 形态 → meta 最后。
 *  zod 结构层仅宽松数组校验；projectId/idea 长度等仍走 zod（ZodError→全局 400）。 */
export function validateDraftImages(images: unknown, idea: string): DraftImageInput[] {
  const list = Array.isArray(images) ? images : [];
  if (list.length > MAX_DRAFT_IMAGES) {
    throw new DraftImageInvalidError(`最多上传 ${MAX_DRAFT_IMAGES} 张图片（当前 ${list.length} 张）`, null, 'TOO_MANY_IMAGES');
  }
  const out: DraftImageInput[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const nth = `第 ${i + 1} 张图片`;
    // 项形态：严格 {data,mimeType} 两键（旧形态）或 {data,mimeType,meta} 三键（REQ-2026-1717 additive）；
    // 其余键集拒绝（含 url——本单不支持 url 形态）
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw new DraftImageInvalidError(`${nth}字段无效（仅支持 data+mimeType 与可选 meta，本单不支持 url）`, i, 'INVALID_ITEM');
    }
    const rec = item as Record<string, unknown>;
    const keyCount = Object.keys(rec).length;
    if ((keyCount !== 2 && !(keyCount === 3 && 'meta' in rec))
      || typeof rec.data !== 'string' || typeof rec.mimeType !== 'string') {
      throw new DraftImageInvalidError(`${nth}字段无效（仅支持 data+mimeType 与可选 meta，本单不支持 url）`, i, 'INVALID_ITEM');
    }
    const data = rec.data;
    if (data.length > MAX_IMAGE_BASE64) {
      throw new DraftImageInvalidError(`${nth}超出大小限制（单图 base64 不超过 4MB）`, i, 'IMAGE_TOO_LARGE');
    }
    const mimeType = rec.mimeType.trim().toLowerCase();
    if (!IMAGE_MIME_WHITELIST.includes(mimeType)) {
      throw new DraftImageInvalidError(`${nth}格式不支持（仅 PNG/JPEG/WebP）`, i, 'UNSUPPORTED_MIME');
    }
    if (data.length === 0 || !BASE64_RE.test(data)) {
      throw new DraftImageInvalidError(`${nth}数据无效（须为裸 base64，不含 data: 前缀）`, i, 'INVALID_BASE64');
    }
    // meta 最后校验（REQ-2026-1717 §3.1）：纯观测数据，不参与放行/拒绝决策，不做与 data 的一致性交叉校验
    if ('meta' in rec) {
      out.push({ data, mimeType, meta: validateDraftImageMeta(rec.meta, i, nth) });
    } else {
      out.push({ data, mimeType });
    }
  }
  // 组合规则：idea（zod 已 trim）与图片至少其一（仅图起草 idea 可空串）
  if (!idea && out.length === 0) {
    throw new DraftImageInvalidError('想法与图片不能同时为空：请输入想法或至少上传一张图片', null, 'EMPTY_INPUT');
  }
  return out;
}

/** REQ-2026-1717 §3.1：meta 严格校验——非 null 非数组纯对象、严格三键 {bytes,width,height}、
 *  三值 Number.isInteger 且 ≥1、bytes≤20MiB、宽高≤65535；违反复用 INVALID_ITEM（不新增 reason 码）。
 *  detail 仅含序号与口径说明，绝不回显请求内容（§3.5 R4）。 */
function validateDraftImageMeta(raw: unknown, index: number, nth: string): DraftImageMeta {
  const invalid = (): DraftImageInvalidError => new DraftImageInvalidError(
    `${nth}原图元数据无效（meta 须为 {bytes,width,height} 正整数，bytes≤20MB、宽高≤65535）`, index, 'INVALID_ITEM');
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw invalid();
  const m = raw as Record<string, unknown>;
  if (Object.keys(m).length !== 3 || !('bytes' in m) || !('width' in m) || !('height' in m)) throw invalid();
  const { bytes, width, height } = m;
  if (!Number.isInteger(bytes) || !Number.isInteger(width) || !Number.isInteger(height)) throw invalid();
  const b = bytes as number;
  const w = width as number;
  const h = height as number;
  if (b < 1 || w < 1 || h < 1 || b > MAX_META_BYTES || w > MAX_META_EDGE || h > MAX_META_EDGE) throw invalid();
  return { bytes: b, width: w, height: h };
}

/* ---------- REQ-2026-1717 §2.4/§3.3：只读头部宽高解析与 imageStats 派生（纯 TS 零依赖，全程内存） ----------
 * 仅读头部几十字节，不做像素解码/重编码；任何越界/签名不符/未知形态 → null，绝不抛错、绝不拒绝请求
 * （trace 派生是 best-effort，不得成为新失败路径）。缓冲瞬态内存、用毕即 GC，不落 DraftRecord。 */

/** 处理后图片宽高（服务端派生，供 draft.accepted imageStats）：PNG/JPEG/WebP 头部只读解析；失败 → null */
export function parseImageDimensions(data: string): { width: number; height: number } | null {
  try {
    const buf = Buffer.from(data, 'base64');
    // PNG：8 字节签名 + offset 12 处 IHDR，宽/高 = offset 16/20 大端 u32
    if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a
      && buf.toString('ascii', 12, 16) === 'IHDR') {
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      return width >= 1 && height >= 1 ? { width, height } : null;
    }
    // JPEG：FFD8 起逐段扫描至 SOF
    if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xd8) return parseJpegDimensions(buf);
    // WebP：RIFF…WEBP 后按子块（VP8X/VP8 /VP8L）
    if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
      return parseWebpDimensions(buf);
    }
    return null;
  } catch {
    return null;   // 绝不抛错（best-effort 观测）
  }
}

/** JPEG：FFD8 起逐段扫描（跳过填充 FF；无载荷标记 01/D0–D7/D8 直接跳过；其余按 u16 段长前进），
 *  命中 SOF（C0–CF 排除 C4/C8/CC）→ 高/宽 = 段内 +3/+5 大端 u16；至 SOS/EOI 停止 */
function parseJpegDimensions(buf: Buffer): { width: number; height: number } | null {
  let pos = 2;
  while (pos < buf.length) {
    if (buf[pos] !== 0xff) return null;   // 越界/未知形态
    while (pos < buf.length && buf[pos] === 0xff) pos++;   // 跳过填充 FF
    if (pos >= buf.length) return null;
    const marker = buf[pos];
    pos++;
    if (marker === 0xda || marker === 0xd9) return null;   // SOS/EOI：未见 SOF
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;   // 无载荷标记
    if (pos + 2 > buf.length) return null;
    const len = buf.readUInt16BE(pos);   // 段长（含自身 2 字节）
    if (len < 2 || pos + len > buf.length) return null;
    const isSof = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (len < 7) return null;   // 段内须容得下 precision(1)+高(2)+宽(2)
      const height = buf.readUInt16BE(pos + 3);
      const width = buf.readUInt16BE(pos + 5);
      return width >= 1 && height >= 1 ? { width, height } : null;
    }
    pos += len;
  }
  return null;
}

/** WebP：RIFF…WEBP 后按子块——VP8X → 24-bit LE 画布宽高各 +1；VP8 （有损）→ 帧头起始码 9D 01 2A 后
 *  14-bit LE 宽高；VP8L（无损）→ 0x2F 后 32-bit LE 内 14-bit 宽高各 +1；其余子块按尺寸跳过（偶数对齐） */
function parseWebpDimensions(buf: Buffer): { width: number; height: number } | null {
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const fourCC = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const payload = pos + 8;
    if (fourCC === 'VP8X') {
      if (size < 10 || payload + 10 > buf.length) return null;
      const width = 1 + (buf[payload + 4] | (buf[payload + 5] << 8) | (buf[payload + 6] << 16));
      const height = 1 + (buf[payload + 7] | (buf[payload + 8] << 8) | (buf[payload + 9] << 16));
      return { width, height };
    }
    if (fourCC === 'VP8 ') {
      const end = Math.min(payload + size, buf.length);
      for (let i = payload; i + 7 <= end; i++) {
        if (buf[i] === 0x9d && buf[i + 1] === 0x01 && buf[i + 2] === 0x2a) {
          const width = buf.readUInt16LE(i + 3) & 0x3fff;
          const height = buf.readUInt16LE(i + 5) & 0x3fff;
          return width >= 1 && height >= 1 ? { width, height } : null;
        }
      }
      return null;
    }
    if (fourCC === 'VP8L') {
      if (size < 5 || payload + 5 > buf.length || buf[payload] !== 0x2f) return null;
      const bits = buf.readUInt32LE(payload + 1);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return { width, height };
    }
    if (payload + size > buf.length) return null;   // 越界
    pos = payload + size + (size & 1);   // RIFF 子块偶数对齐
  }
  return null;
}

/** 规范 base64 → 二进制字节数精确换算（§3.3：Math.floor(len*3/4) - 尾部'='个数；FileReader 输出恒规范） */
function base64ByteLength(data: string): number {
  const pad = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
  return Math.floor(data.length * 3 / 4) - pad;
}

/** REQ-2026-1717 §3.3：draft.accepted imageStats 项——白名单字段即本接口（仅数值元数据），
 *  实现不得夹带图片 base64 内容/mime/文件名/EXIF（1605 §5.2 红线继承） */
export interface DraftImageStat {
  /** 服务端派生：实际发送二进制字节数（精确换算） */
  sentBytes: number;
  /** 服务端派生：头部解析宽；解析失败 → null */
  sentWidth: number | null;
  /** 服务端派生：头部解析高；解析失败 → null */
  sentHeight: number | null;
  /** 客户端 meta.bytes；无 meta → null */
  srcBytes: number | null;
  /** 客户端 meta.width；无 meta → null */
  srcWidth: number | null;
  /** 客户端 meta.height；无 meta → null */
  srcHeight: number | null;
  /** 服务端派生：src 与 sent 宽高均已知时 = (srcWidth>sentWidth || srcHeight>sentHeight)；任一侧缺失 → null */
  downscaled: boolean | null;
}

/** 按上传序派生 imageStats（长度 = images.length）；startDraft 内 draft.accepted 落日志前一次性同步计算 */
export function buildImageStats(images: DraftImageInput[]): DraftImageStat[] {
  return images.map(im => {
    const sent = parseImageDimensions(im.data);
    const srcWidth = im.meta?.width ?? null;
    const srcHeight = im.meta?.height ?? null;
    const downscaled = sent !== null && srcWidth !== null && srcHeight !== null
      ? (srcWidth > sent.width || srcHeight > sent.height)
      : null;
    return {
      sentBytes: base64ByteLength(im.data),
      sentWidth: sent?.width ?? null,
      sentHeight: sent?.height ?? null,
      srcBytes: im.meta?.bytes ?? null,
      srcWidth,
      srcHeight,
      downscaled,
    };
  });
}

export type DraftErrorCode = 'DRAFT_TIMEOUT' | 'DRAFT_AGENT' | 'DRAFT_PARSE';

/** 重合需求项（REQ-2026-1440 契约 §2.1）：五键齐全；status 为九状态键；overlap 为 0–100 整数 */
export interface DraftOverlapItem {
  /** 既有需求编号（requirement.code，≤32；不限 REQ- 形态，外部需求可为 source-externalId） */
  code: string;
  /** 既有需求标题（≤200） */
  title: string;
  /** 九状态键之一（STATUS_LABEL 键集） */
  status: string;
  /** 0–100 整数，100 = 意图与范围完全一致 */
  overlap: number;
  /** 重合点一句话理由（≤500） */
  reason: string;
}

export interface DraftPayload {
  title: string;
  description: string;
  /** hd-ra 输出的验收数组 join('\n') 为文本，对齐 createBody.acceptance: string */
  acceptance: string;
  priority: 'P0' | 'P1' | 'P2';
  /** REQ-2026-1440：归一化后恒在；空数组 = 无重合（旧 drafter 输出不含该字段视为无重合） */
  overlap: DraftOverlapItem[];
  /** REQ-2026-1440：归一化后恒在；空字符串 = 无建议写法 */
  suggestion: string;
  /** REQ-2026-1724（D2 additive）：实施建议（续轮 drafter 输出；create 路径恒 ''，输出/日志逐字不变） */
  suggestions: string;
}

/** REQ-2026-1724（D2）：起草模式——create（缺省，新建需求）/ continue（续轮，同端点同调用路径 additive） */
export type DraftMode = 'create' | 'continue';

/* ---------- REQ-2026-1605：执行阶段状态机与可观测（契约 §4/§5，前后端唯一口径） ---------- */

/** 草稿主状态（REQ-2026-1605 枚举新增 'cancelled'；终态不可逆，写守卫见 runDraft/failDraft） */
export type DraftStatus = 'running' | 'success' | 'error' | 'cancelled';

/** 执行阶段（固定四段，顺序即执行序） */
export type DraftPhase = 'precheck' | 'context_fetch' | 'agent_run' | 'parse_fill';
export const DRAFT_PHASE_LABEL: Record<DraftPhase, string> = {
  precheck: '预检', context_fetch: '上下文取数', agent_run: '智能体推理', parse_fill: '解析回填',
};
export type DraftPhaseStatus = 'pending' | 'running' | 'done' | 'skipped' | 'failed' | 'cancelled';
export interface DraftPhaseStat {
  phase: DraftPhase;
  /** 服务端渲染中文标签（DRAFT_PHASE_LABEL） */
  label: string;
  status: DraftPhaseStatus;
  /** ISO UTC；pending 为 null */
  startedAt: string | null;
  finishedAt: string | null;
  /** 分阶段耗时（finishedAt-startedAt） */
  durationMs: number | null;
  /** ≤200 字中文摘要；绝不携带凭证/图片/原始回复/想法原文 */
  detail?: string;
}
const DRAFT_PHASE_ORDER: DraftPhase[] = ['precheck', 'context_fetch', 'agent_run', 'parse_fill'];

function initPhases(): DraftPhaseStat[] {
  return DRAFT_PHASE_ORDER.map(phase => ({
    phase, label: DRAFT_PHASE_LABEL[phase], status: 'pending' as DraftPhaseStatus,
    startedAt: null, finishedAt: null, durationMs: null,
  }));
}

/** REQ-2026-1605 §5：[draft-trace] 单行结构化日志（先例 = poller-service console.log 单行）。
 *  脱敏红线（构造保证）：字段白名单即契约 §5.1 事件表——绝不携带凭证值/图片 base64/prompt 原文/
 *  智能体原始回复/partialText 内容（仅长度）/idea 原文。 */
function traceLog(
  r: { traceId: string; draftId: string; projectId: number; userId: number },
  event: string, extra: Record<string, unknown> = {},
): void {
  console.log('[draft-trace] ' + JSON.stringify({
    ts: new Date().toISOString(), traceId: r.traceId, draftId: r.draftId,
    projectId: r.projectId, userId: r.userId, event, ...extra,
  }));
}

/** 阶段起点（即时写内存，3s 轮询可见；AC4 由构造满足）。R3 on 模式同步落库（跨 Pod 轮询可见）。 */
async function startPhase(r: DraftRecord, phase: DraftPhase, detail?: string): Promise<void> {
  const s = r.phases.find(x => x.phase === phase)!;
  s.status = 'running';
  s.startedAt = new Date().toISOString();
  if (detail !== undefined) s.detail = detail;
  r.phase = phase;
  r.updatedAt = Date.now();
  traceLog(r, 'draft.phase.start', { phase });
  await persistDraft(r);
}

/** 阶段终点（仅 running → 终态；durationMs = finishedAt-startedAt）。R3 on 模式全量落库（含已置 success/error 终态）。 */
async function endPhase(r: DraftRecord, phase: DraftPhase, status: 'done' | 'failed' | 'cancelled', detail?: string): Promise<void> {
  const s = r.phases.find(x => x.phase === phase)!;
  if (s.status !== 'running') return;
  const now = Date.now();
  s.status = status;
  s.finishedAt = new Date(now).toISOString();
  s.durationMs = s.startedAt ? now - Date.parse(s.startedAt) : null;
  if (detail !== undefined) s.detail = detail;
  r.updatedAt = now;
  traceLog(r, 'draft.phase.end', { phase, durationMs: s.durationMs, detail: s.detail ?? null });
  await persistDraft(r);
}

/** error 收敛时未执行的 parse_fill → skipped（契约 §4.2；其余 pending 保持 pending） */
function skipParseFill(r: DraftRecord): void {
  const s = r.phases.find(x => x.phase === 'parse_fill')!;
  if (s.status === 'pending') {
    s.status = 'skipped';
    r.updatedAt = Date.now();
  }
}

/** 终态收敛日志（success/error/cancelled 统一出口） */
function logTerminal(r: DraftRecord): void {
  traceLog(r, 'draft.terminal', {
    status: r.status, errorCode: r.error?.code ?? null,
    totalDurationMs: r.updatedAt - r.createdAt, partialRecovered: r.partialRecovered,
  });
}

interface DraftRecord {
  draftId: string;
  projectId: number;
  /** REQ-2026-1605：起草发起人（仅内存与所有权判定用，不进 DraftDto） */
  userId: number;
  /** REQ-2026-1724（D2 additive）：起草模式（缺省 create；仅内存/DTO 标识） */
  mode: DraftMode;
  /** REQ-2026-1724（D2 additive）：续轮目标需求 id（mode=continue 非空；create 恒 null） */
  requirementId: number | null;
  idea: string;
  status: DraftStatus;
  draft: DraftPayload | null;
  error: { code: DraftErrorCode; detail: string } | null;
  runId: string | null;
  threadId: string | null;
  durationMs: number | null;
  createdAt: number;
  updatedAt: number;
  /** REQ-2026-1605：全链路追踪 id（startDraft 入口生成，恒定；'dtrace-' + randomUUID()） */
  traceId: string;
  /** REQ-2026-1605：当前 running 阶段；终态 = 最后实际执行阶段 */
  phase: DraftPhase | null;
  /** REQ-2026-1605：固定 4 项按序；未到达为 pending/null */
  phases: DraftPhaseStat[];
  /** REQ-2026-1605：true = 超时/中断经 partialText 抢救成功（QA 机器可断言信号） */
  partialRecovered: boolean;
  /** REQ-2026-1605：取消中断控制器（仅内存，不进 DTO；取消端点 abort → AG-UI 连接立即释放） */
  abort: AbortController;
}

/** 草稿 DTO（对外契约 §3.2 + REQ-2026-1605 §4.2 additive）：不含 ak/sk/apiKey/完整原始回复；
 *  runId/threadId 为非密钥排障标识（REQ-2026-1605 起运行中即写，不再等返回） */
export interface DraftDto {
  draftId: string;
  projectId: number;
  /** REQ-2026-1724（D2 additive）：起草模式（create/continue） */
  mode: DraftMode;
  /** REQ-2026-1724（D2 additive）：续轮目标需求 id（create 恒 null） */
  requirementId: number | null;
  idea: string;
  status: DraftStatus;
  draft: DraftPayload | null;
  /** cancelled 时恒 null（取消不是失败，无错误码） */
  error: { code: DraftErrorCode; detail: string } | null;
  runId: string | null;
  threadId: string | null;
  /** 语义不变 = AG-UI 调用时长；REQ-2026-1605 起超时/取消路径写入真实已运行时长（原为 null） */
  durationMs: number | null;
  createdAt: string;
  updatedAt: string;
  /** REQ-2026-1605：全链路追踪 id（202 响应同值透出） */
  traceId: string;
  /** REQ-2026-1605：当前 running 阶段；终态 = 最后实际执行阶段 */
  phase: DraftPhase | null;
  /** REQ-2026-1605：固定 4 项按序（预检/上下文取数/智能体推理/解析回填） */
  phases: DraftPhaseStat[];
  /** REQ-2026-1605：起草超时上限透出（DRAFT_TIMEOUT_MS），供前端轮询上限对齐 */
  timeoutMs: number;
  /** REQ-2026-1605：true = 超时/中断经 partialText 抢救成功 */
  partialRecovered: boolean;
}

/** 服务内内存态：单进程 Map，重启即清空（GET 404 引导前端重试，契约 §2.1） */
const drafts = new Map<string, DraftRecord>();

/** 惰性清扫：终态且超过 TTL 的记录删除（cancelled 属终态，可逐出）；now 可注入（探针拨钟验证用） */
export function sweepDrafts(now: number = Date.now()): void {
  for (const [id, r] of drafts) {
    if (r.status !== 'running' && now - r.updatedAt > DRAFT_TTL_MS) drafts.delete(id);
  }
}

function toDto(r: DraftRecord): DraftDto {
  return {
    draftId: r.draftId,
    projectId: r.projectId,
    mode: r.mode,
    requirementId: r.requirementId,
    idea: r.idea,
    status: r.status,
    draft: r.draft,
    error: r.error,
    runId: r.runId,
    threadId: r.threadId,
    durationMs: r.durationMs,
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
    traceId: r.traceId,
    phase: r.phase,
    // 快照投影：DTO 消费方不可触及内存态对象
    phases: r.phases.map(s => ({ ...s })),
    timeoutMs: DRAFT_TIMEOUT_MS,
    partialRecovered: r.partialRecovered,
  };
}

/* ---------- REQ-2026-1736（R3）：DB 权威状态（HD_ASYNC_STATE_DB=on；设计 §5.1） ----------
 * 受理 Pod 仍持内存执行对象（abort/images/ctx 仅内存），但 status/phases/draft/error 以 DB 为准；
 * 每个写点经 persistDraft 条件 UPDATE 全量落库（WHERE status='running' 终态写守卫跨 Pod 成立）；
 * 轮询 DTO 一律从 DB 行投影。off 回退档下列函数 no-op，逐字走纯内存路径。 */

/** requirement_draft 行（DB 投影；时间列为 TIMESTAMPTZ → pg 解析为 Date） */
interface DraftRow {
  draft_id: string; project_id: number; user_id: number; mode: DraftMode; requirement_id: number | null;
  idea: string; status: DraftStatus; phase: DraftPhase | null; phases: DraftPhaseStat[];
  draft: DraftPayload | null; error: { code: DraftErrorCode; detail: string } | null;
  run_id: string | null; thread_id: string | null; duration_ms: string | number | null;
  trace_id: string; partial_recovered: boolean; owner_pod: string | null; heartbeat_at: Date | null;
  created_at: Date; updated_at: Date;
}

/** DB 行 → DTO（与 toDto 逐字段同口径；duration_ms BIGINT → number） */
function draftRowToDto(row: DraftRow): DraftDto {
  return {
    draftId: row.draft_id, projectId: Number(row.project_id), mode: row.mode,
    requirementId: row.requirement_id == null ? null : Number(row.requirement_id),
    idea: row.idea, status: row.status, draft: row.draft, error: row.error,
    runId: row.run_id, threadId: row.thread_id,
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    createdAt: new Date(row.created_at).toISOString(), updatedAt: new Date(row.updated_at).toISOString(),
    traceId: row.trace_id, phase: row.phase, phases: (row.phases || []).map(s => ({ ...s })),
    timeoutMs: DRAFT_TIMEOUT_MS, partialRecovered: row.partial_recovered,
  };
}

/** 写点全量落库（条件 UPDATE WHERE status='running' + RETURNING）。rowCount=0 ⇒ 已被外部收敛
 *  （跨 Pod 取消/恢复）⇒ 同步本地 status + abort，使 runDraft 后续写守卫立即生效（设计 §4.2/§7）。 */
async function persistDraft(r: DraftRecord): Promise<void> {
  if (!config.asyncStateDb) return;
  const rows = await query<{ status: DraftStatus }>(
    `UPDATE requirement_draft SET status=$2, phase=$3, phases=$4::jsonb, draft=$5::jsonb, error=$6::jsonb,
       run_id=$7, thread_id=$8, duration_ms=$9, partial_recovered=$10, updated_at=NOW()
     WHERE draft_id=$1 AND status='running' RETURNING status`,
    [r.draftId, r.status, r.phase, JSON.stringify(r.phases),
      r.draft ? JSON.stringify(r.draft) : null, r.error ? JSON.stringify(r.error) : null,
      r.runId, r.threadId, r.durationMs, r.partialRecovered]);
  if (rows.length === 0) {
    const cur = await queryOne<{ status: DraftStatus }>('SELECT status FROM requirement_draft WHERE draft_id=$1', [r.draftId]);
    if (cur && cur.status !== 'running') {
      r.status = cur.status;
      r.abort.abort();
    }
  }
}

/** DB 惰性清扫：终态且超 TTL 的行删除（cancelled 属终态可逐出）；now 可注入（探针拨钟）。off no-op。 */
export async function sweepDraftsDb(now: number = Date.now()): Promise<void> {
  if (!config.asyncStateDb) return;
  await exec(
    `DELETE FROM requirement_draft WHERE status <> 'running' AND updated_at < $1::timestamptz - make_interval(secs => $2)`,
    [new Date(now).toISOString(), DRAFT_TTL_MS / 1000]);
}

/** 取消时 phases 收敛（running 段→cancelled，pending 保持；与 convergeCancelled 同口径，纯函数） */
function convergeCancelledPhases(phases: DraftPhaseStat[]): DraftPhaseStat[] {
  const now = Date.now();
  return (phases || []).map(s => s.status === 'running'
    ? { ...s, status: 'cancelled' as DraftPhaseStatus, finishedAt: new Date(now).toISOString(),
        durationMs: s.startedAt ? now - Date.parse(s.startedAt) : null }
    : { ...s });
}

/** 收敛时 phases 收敛（running 段→failed，未执行 parse_fill→skipped；与 failDraft 同口径，纯函数） */
function convergePhasesForRecovery(phases: DraftPhaseStat[]): DraftPhaseStat[] {
  const now = Date.now();
  return (phases || []).map(s => {
    if (s.status === 'running') {
      return { ...s, status: 'failed' as DraftPhaseStatus, finishedAt: new Date(now).toISOString(),
        durationMs: s.startedAt ? now - Date.parse(s.startedAt) : null };
    }
    if (s.phase === 'parse_fill' && s.status === 'pending') return { ...s, status: 'skipped' as DraftPhaseStatus };
    return { ...s };
  });
}

/** 重启/切换收敛（设计 §8.2；复用 R2 谓词）：running → error（DRAFT_AGENT 可重试中断文案），
 *  phases 收敛 + duration_ms=已运行时长。条件 UPDATE WHERE status='running' 保证收敛恰 1 次。
 *  off（HD_ASYNC_STATE_DB=off）no-op；R2 off 降级按「非本进程/NULL」保守收敛（设计 §8.4）。 */
export async function recoverStaleDrafts(scope: RecoveryScope = 'stale'): Promise<number> {
  if (!config.asyncStateDb) return 0;
  const reasons = RECOVERY_REASONS.draft;
  let whereSql: string; let params: unknown[];
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    const me = getProcessIdentity().ownerPod;
    whereSql = "status = 'running' AND (owner_pod IS NULL OR owner_pod <> $1)";
    params = [me];
  } else {
    const ctx = recoveryContext();
    params = [];
    whereSql = (scope === 'own' ? ownLeftoversWhere(ctx, 'status', 'running', params) : staleOwnerWhere(ctx, 'status', 'running', params)).sql;
  }
  const rows = await query<DraftRow>(`SELECT * FROM requirement_draft WHERE ${whereSql}`, params);
  let n = 0;
  for (const row of rows) {
    const detail = scope === 'own' ? reasons.drain : (row.owner_pod == null ? reasons.legacy : reasons.timeout);
    const durationMs = Date.now() - new Date(row.created_at).getTime();
    n += await exec(
      `UPDATE requirement_draft SET status='error', error=$2::jsonb, phases=$3::jsonb, duration_ms=$4, updated_at=NOW()
       WHERE draft_id=$1 AND status='running'`,
      [row.draft_id, JSON.stringify({ code: 'DRAFT_AGENT', detail }), JSON.stringify(convergePhasesForRecovery(row.phases)), durationMs]);
  }
  if (n > 0) console.info(`[recovery] 草稿收敛 ${n} 条为可重试中断（scope=${scope}）`);
  return n;
}

/** 跨 Pod 取消感知（心跳 watcher，设计 §7.2）：本进程在途草稿本地注册表与 DB 状态对账，
 *  凡被其他 Pod 取消/恢复收敛（DB status 非 running）→ 同步本地 status + abort。顺带清理本地终态注册表。 */
export async function watchDraftCancels(): Promise<void> {
  if (!config.asyncStateDb) return;
  const localRunning = [...drafts.values()].filter(r => r.status === 'running');
  // 清理本地终态注册表（执行对象已被 runDraft 释放，Map 仅作 abort 查找用）
  for (const [id, r] of drafts) if (r.status !== 'running') drafts.delete(id);
  if (!localRunning.length) return;
  const ids = localRunning.map(r => r.draftId);
  const rows = await query<{ draft_id: string; status: DraftStatus }>(
    'SELECT draft_id, status FROM requirement_draft WHERE draft_id = ANY($1)', [ids]);
  const byId = new Map(rows.map(r => [r.draft_id, r.status]));
  for (const r of localRunning) {
    const dbStatus = byId.get(r.draftId);
    if (dbStatus && dbStatus !== 'running') {
      r.status = dbStatus;
      r.abort.abort();
    }
  }
}

/* ---------- drafter agentId 配置（app_setting，零 DDL；TL 决策④） ---------- */

export interface DrafterSetting {
  agentId: string;
  source: 'default' | 'custom';
  updatedAt: string | null;
}

/** 读配置：行不存在或值形状非法 → 缺省回落（不播种、不改 init.sql） */
export async function getDrafterSetting(): Promise<DrafterSetting> {
  const row = await queryOne<{ value: { agentId?: unknown }; updated_at: string }>(
    'SELECT value, updated_at FROM app_setting WHERE "key" = $1', [SETTING_KEY]);
  const id = typeof row?.value?.agentId === 'string' ? row.value.agentId.trim() : '';
  if (row && id) {
    return { agentId: id, source: 'custom', updatedAt: new Date(row.updated_at).toISOString() };
  }
  return { agentId: DEFAULT_DRAFTER_AGENT_ID, source: 'default', updatedAt: null };
}

/** 写配置：UPSERT 显式 updated_at（无 ON UPDATE 触发器约定）；agentId 为公开标识符，非密钥 */
export async function setDrafterAgentId(agentId: string): Promise<void> {
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [SETTING_KEY, JSON.stringify({ agentId })]);
}

/* ---------- REQ-2026-1016：workspace 感知 drafter 解析（契约 = docs/design/2026-12-10-req-2026-1016-drafter-workspace-provision.md §4.6/§5） ---------- */

/** app_setting 新键：JSONB 直接 map {workspaceId: agentId}；零 DDL、不播种 */
const AGENTS_KEY = 'drafter_agents';

/** drafter 缺失结构化错误（422 + error 体，契约 §4.1）：仅「候选 agent 均不在快照」时抛出；
 *  快照未同步/端点未就绪等仍走既有 AdapterError 消息（无 error 字段），前端据此区分「去同步」与「去创建」 */
export class DrafterMissingError extends AdapterError {
  readonly code = 'DRAFTER_MISSING';
  constructor(readonly workspaceId: string, readonly instance: string) {
    super('该工作空间尚无起草 Agent：管理员可一键创建后重试 AI 帮写');
    this.name = 'DrafterMissingError';
  }
}

/** 读 ws 映射：行不存在或值形状非法（非对象/值非字符串）→ {}（与 getDrafterSetting 容错范式一致）；
 *  每次预检实时读取，provision 写入即生效，无需重启 */
export async function getDrafterAgents(): Promise<Record<string, string>> {
  const row = await queryOne<{ value: unknown }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [AGENTS_KEY]);
  const v = row?.value;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const out: Record<string, string> = {};
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'string' && val.trim()) out[k] = val.trim();
  }
  return out;
}

/** 写 ws 映射：jsonb 顶层键原子合并 UPSERT（显式 updated_at）——不同 ws 并发收尾互不覆盖（契约 §5.2）；
 *  同 ws 并发由 provision 单飞守卫排除。只写 ws 映射，不改全局 drafter_agent_id 键 */
export async function setDrafterAgentMapping(workspaceId: string, agentId: string): Promise<void> {
  await query(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = app_setting.value || EXCLUDED.value, updated_at = NOW()',
    [AGENTS_KEY, JSON.stringify({ [workspaceId]: agentId })]);
}

/** 解析顺序（契约 §4.6）：① ws 映射 → ② 全局缺省（custom/default 回落）；
 *  候选按序在实例快照中查存在性：优先 ws 标签匹配，仅全部命中无 ws 标签（过渡期旧快照）才退化为任一命中；
 *  均无 → DrafterMissingError。快照未同步 → 既有 locateEndpoint 同款消息（422 无 error 字段）。
 *  选定后仍由 locateEndpoint 做端点校验（其自身语义零改动）。 */
export async function resolveDrafterAgentId(rt: { instance: string; workspaceId: string }): Promise<string> {
  const snap = await getSnapshot(rt.instance);
  const data = (snap?.data || {}) as { agents?: Array<{ agentId?: string; workspaceId?: string }> };
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」');
  }
  const mapped = (await getDrafterAgents())[rt.workspaceId];
  const { agentId: globalId } = await getDrafterSetting();
  const candidates = [...new Set([mapped, globalId].filter((x): x is string => !!x && !!x.trim()))];
  for (const id of candidates) {
    const hits = data.agents.filter(a => a.agentId === id);
    // ws 消歧（契约 §4.6）：优先 ws 标签匹配；仅当全部命中都无 ws 标签（过渡期旧快照）才退化为任一命中。
    // 带标签快照中 agent 只存在于其它 ws → 视为本 ws 不存在（继续下一候选 → DRAFTER_MISSING），
    // 避免跨 ws 误命中后在 locateEndpoint 端点阶段报「没有就绪的服务端点」误导用户去同步。
    const agent = hits.find(a => a.workspaceId === rt.workspaceId)
      ?? (hits.length && hits.every(a => !a.workspaceId) ? hits[0] : undefined);
    if (agent) return id;
  }
  throw new DrafterMissingError(rt.workspaceId, rt.instance);
}

/** REQ-2026-1520 §3.3：drafter 深度判定 = 快照 description 标记（一键创建写入「…：full/：lite」，
 *  drafter-provision-service），零新增云调用；无标记缺省 full（存量 hd-ra 与手工配置 drafter 均为 full 能力，
 *  平台产出的 lite 必带标记）。快照异常 → full（代码块注入仍受索引/引擎就绪门控，安全降级）。
 *  ws 消歧口径同 resolveDrafterAgentId。 */
async function resolveDrafterDepth(instance: string, workspaceId: string, agentId: string): Promise<'full' | 'lite'> {
  try {
    const snap = await getSnapshot(instance);
    const agents = ((snap?.data || {}) as { agents?: Array<{ agentId?: string; workspaceId?: string; description?: string }> }).agents ?? [];
    const hits = agents.filter(a => a.agentId === agentId);
    const agent = hits.find(a => a.workspaceId === workspaceId)
      ?? (hits.length && hits.every(a => !a.workspaceId) ? hits[0] : undefined);
    return (agent?.description ?? '').trim().endsWith('：lite') ? 'lite' : 'full';
  } catch {
    return 'full';
  }
}

/* ---------- 既有需求清单注入（REQ-2026-1440 契约 §1）：只读查询，零 DDL、零写入 ---------- */

/** 注入清单条数上限：PRJ-001 实测 33 条，60 条留近一倍余量；超限按 id DESC 保最新 */
const MAX_EXISTING_REQS = 60;
/** 清单内标题截断长度（DB 上限 200，注入时收紧控 token） */
const EXISTING_TITLE_MAX = 80;
/** 清单内描述摘要长度上限（空白归一后截断） */
const EXISTING_SUMMARY_MAX = 120;
/** 总表行标题截断长度（REQ-2026-1520 契约 §2.2：紧凑行控预算；候选行仍用 EXISTING_TITLE_MAX=80） */
const EXISTING_TABLE_TITLE_MAX = 32;

/** 注入清单行（仅 4 列元数据，不含 acceptance/owner/凭证类字段） */
interface ExistingReqRow {
  code: string;
  title: string;
  status: string;
  description: string;
}

/** 只读查询当前项目全状态既有需求（九状态，含 done/cancelled；不做任何状态过滤）。
 *  COUNT + LIMIT 两条 SELECT，走 project_id 索引，毫秒级；不复用 listRequirements
 *  （其兼容模式 limit 缺省 100/上限 200 且 JOIN project 取全列，与注入口径不符，契约 §1.1）。 */
async function loadExistingRequirements(projectId: number): Promise<{ total: number; rows: ExistingReqRow[] }> {
  const count = await queryOne<{ n: string }>(
    'SELECT COUNT(*) AS n FROM requirement WHERE project_id = $1', [projectId]);
  const rows = await query<ExistingReqRow>(
    'SELECT code, title, status, description FROM requirement WHERE project_id = $1 ORDER BY id DESC LIMIT $2',
    [projectId, MAX_EXISTING_REQS]);
  return { total: Number(count!.n), rows };
}

/** 截断 helper：超长截断加省略号（标题/摘要同口径） */
function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** 降级分支（REQ-2026-1520 契约 §2.4）：粗筛异常（candidates=null）时逐字回退 REQ-2026-1440 §1.2 单段全摘要格式。
 *  纯渲染函数（与 DB 解耦，探针可注入合成 rows 验证上限/截断口径）；格式 = REQ-2026-1440 契约 §1.2 精确文本 */
function renderExistingBlockLegacy(total: number, rows: ExistingReqRow[]): string {
  if (total === 0) {
    return '【既有需求】当前项目暂无既有需求（共 0 条）。overlap 请输出空数组。';
  }
  const lines = [
    `【既有需求】当前项目共 ${total} 条既有需求（覆盖全部九状态，含已完成/已取消；按创建从新到旧列出，最多 ${MAX_EXISTING_REQS} 条；列顺序：编号 | 标题 | 状态 | 描述摘要）：`,
  ];
  for (const r of rows) {
    const label = STATUS_LABEL[r.status] ?? r.status;
    const summary = clip(r.description.replace(/\s+/g, ' ').trim(), EXISTING_SUMMARY_MAX);
    lines.push(`- ${r.code} | ${clip(r.title, EXISTING_TITLE_MAX)} | ${r.status}（${label}） | ${summary}`);
  }
  if (total > rows.length) {
    lines.push(`（另有 ${total - rows.length} 条更早需求未列出：完整版可用 heideng-inspect query_db 核实真实编号，基础版以本清单为唯一编号来源；不得编造编号。）`);
  }
  return lines.join('\n');
}

/** 两段式重合注入渲染（REQ-2026-1520 契约 §2.2 逐字模板）：
 *  candidates=null → 逐字回退单段格式（降级）；空数组 → 零候选变体（总表语义复核兜底）；
 *  【重合候选】≤8 条（80 字标题/120 字摘要/粗筛分/共享词，供逐条语义复核）+
 *  【既有需求总表】全量 ≤60 紧凑行（32 字标题/状态键/无摘要；编号唯一来源口径不变，明显重合可补充列入）。
 *  纯渲染函数（与 DB 解耦，探针可注入合成 rows/candidates 断言格式与预算） */
function renderExistingBlock(total: number, rows: ExistingReqRow[], candidates: OverlapCandidate[] | null): string {
  if (candidates === null) return renderExistingBlockLegacy(total, rows);
  if (total === 0) {
    return '【既有需求总表】当前项目暂无既有需求（共 0 条）。overlap 请输出空数组。';
  }
  const lines: string[] = [];
  if (candidates.length > 0) {
    lines.push(`【重合候选】词面粗筛（非语义判定）从下方总表选出 ${candidates.length} 条最可能重合的既有需求，请逐条语义复核（重合度 0–100 整数，仅列入 ≥60；粗筛分只是词面信号，不作为重合度数值依据；「粗筛 引用置顶」条目为想法中直接引用编号，必须复核）：`);
    for (const c of candidates) {
      const r = c.row;
      const label = STATUS_LABEL[r.status] ?? r.status;
      const summary = clip(r.description.replace(/\s+/g, ' ').trim(), EXISTING_SUMMARY_MAX);
      const scoreText = c.mention ? '引用置顶' : c.score.toFixed(2);
      const words = c.shared.length > 0 ? clip(c.shared.join('、'), SHARED_WORDS_CLIP) : '无';
      lines.push(`- ${r.code} | ${clip(r.title, EXISTING_TITLE_MAX)} | ${r.status}（${label}） | 粗筛 ${scoreText} | 共享词 ${words} | ${summary}`);
    }
  } else {
    lines.push('【重合候选】词面粗筛未选出过阈值候选（粗筛只是词面信号，非语义判定）；请直接对下方【既有需求总表】做语义复核，明显重合的条目可补充列入 overlap（重合度 0–100 整数，仅列入 ≥60）。');
  }
  lines.push(`【既有需求总表】当前项目共 ${total} 条既有需求（覆盖全部九状态，含已完成/已取消；按创建从新到旧列出，最多 ${MAX_EXISTING_REQS} 条；列顺序：编号 | 标题 | 状态；本表为编号唯一注入来源，overlap 引用编号必须出自本表或 DB 真实记录；明显重合的条目可经语义复核后补充列入）：`);
  for (const r of rows) {
    lines.push(`- ${r.code} | ${clip(r.title, EXISTING_TABLE_TITLE_MAX)} | ${r.status}`);
  }
  if (total > rows.length) {
    lines.push(`（另有 ${total - rows.length} 条更早需求未列出：完整版可用 heideng-inspect query_db 核实真实编号，基础版以本总表为唯一编号来源；不得编造编号。）`);
  }
  return lines.join('\n');
}

/* ---------- 围栏解析 + zod 校验（TL 决策⑤；REQ-2026-1440 扩展 overlap/suggestion，契约 §2） ---------- */

/** 九状态枚举单一事实源 = STATUS_LABEL（requirement-service.ts:93-96，与 init.sql ck_req_status 一致）。
 *  依赖方向核实：requirement-service 及其依赖链不 import requirement-draft-service，无循环依赖。 */
const REQ_STATUS_VALUES = Object.keys(STATUS_LABEL) as [string, ...string[]];

const overlapItemSchema = z.object({
  code: z.string().trim().min(1, '重合需求编号不能为空').max(32, '重合需求编号不能超过 32 字'),
  title: z.string().trim().min(1, '重合需求标题不能为空').max(200, '重合需求标题不能超过 200 字'),
  status: z.enum(REQ_STATUS_VALUES, { errorMap: () => ({ message: '状态必须是九状态之一' }) }),
  overlap: z.number({ invalid_type_error: '重合度必须为数字' })
    .int('重合度必须为整数').min(0, '重合度不能小于 0').max(100, '重合度不能超过 100'),
  reason: z.string().trim().min(1, '重合理由不能为空').max(500, '重合理由不能超过 500 字'),
});

const draftSchema = z.object({
  title: z.string().trim().min(1, '标题不能为空').max(200, '标题不能超过 200 字'),
  description: z.string().trim().min(1, '描述不能为空'),
  acceptance: z.array(z.string().trim().min(1, '验收条目不能为空')).min(1, '验收标准至少一条'),
  priority: z.enum(['P0', 'P1', 'P2']),
  /** REQ-2026-1440 可选扩展：缺省 = 无重合（旧 drafter 输出兼容） */
  overlap: z.array(overlapItemSchema).max(20, '重合清单不能超过 20 条').optional(),
  suggestion: z.string().trim().max(2000, '建议写法不能超过 2000 字').optional(),
  /** REQ-2026-1724（D2 additive）：实施建议（续轮输出；create drafter 不输出该键 → 归一恒 ''） */
  suggestions: z.string().trim().max(4000, '实施建议不能超过 4000 字').optional(),
}).superRefine((v, ctx) => {
  // 跨字段规则：有重合必须给建议写法（任务书验收标准 2「非空的建议需求写法文本」）
  if (v.overlap && v.overlap.length > 0 && !v.suggestion) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['suggestion'], message: '存在重合需求时必须给出建议写法（suggestion）' });
  }
});

/** 提取最后一个 ```json 围栏（最终答案）→ JSON.parse → zod；任一失败抛错（收敛为 DRAFT_PARSE） */
export function parseDraft(text: string): DraftPayload {
  const fences = [...text.matchAll(/```json\s*([\s\S]*?)```/g)];
  if (!fences.length) throw new Error('回复中未找到 ```json 草稿围栏');
  let obj: unknown;
  try {
    obj = JSON.parse(fences[fences.length - 1][1]);
  } catch {
    throw new Error('草稿 JSON 解析失败');
  }
  const p = draftSchema.safeParse(obj);
  if (!p.success) {
    const summary = p.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('；');
    throw new Error('草稿字段校验失败：' + summary.slice(0, 300));
  }
  return {
    title: p.data.title,
    description: p.data.description,
    acceptance: p.data.acceptance.join('\n'),
    priority: p.data.priority,
    // REQ-2026-1440 归一化：旧 drafter 输出不含新键 → 空数组/空串（视为无重合，契约 §2.3）
    overlap: p.data.overlap ?? [],
    suggestion: p.data.suggestion ?? '',
    // REQ-2026-1724（D2）：suggestions 归一（create 路径 drafter 不输出 → 恒 ''）
    suggestions: p.data.suggestions ?? '',
  };
}

/* ---------- 起草：预检 + 202 后台执行（TL 决策①③⑥） ---------- */

/** AG-UI 运行上下文：ak/sk/apiKey 仅内存流转，绝不进 DTO/日志；
 *  images 同为仅内存字段（REQ-2026-1030 §7 P1/P2：不进 DraftRecord/DraftDto，调用结束即不可达） */
interface DraftRunCtx {
  region: string;
  workspaceId: string;
  ak: string;
  sk: string;
  /** STS 临时凭证 SecurityToken（ramRole 共享回落；仅内存流转，绝不进 DTO/日志） */
  securityToken?: string;
  endpointId: string;
  endpointUrl: string;
  project: ProjectDto;
  images: DraftImageInput[];
  /** REQ-2026-1520 §3.3：drafter 深度（快照 description 标记判定）；lite 不注入代码块（仅内存，不进 DTO/日志） */
  drafterDepth: 'full' | 'lite';
}

/** 图片举证块（REQ-2026-1030 §5.4 措辞；create/continue 两路径共用，输出逐字一致） */
function imageEvidenceLines(imageCount: number): string[] {
  return [
    `【图片】用户附上了 ${imageCount} 张图片（按上传顺序为图 1…图 ${imageCount}），图片内容是需求输入的一部分：`,
    '- 起草时必须引用图片中的实际内容：截图中的文字尽量原文引用；界面元件/布局以「图 N 的 <元件/区域>」举证。',
    '- 若某张图片不可读或内容无法辨认，在草稿中明确说明（如「图 2 内容不清晰」），不得编造图片内容。',
    '- 不要反推图片中未出现的信息（不臆测未展示的流程/数据）；结合想法文字理解需求意图。',
  ];
}

/** 组起草提示词（REQ-2026-1440 契约 §1.3 措辞定稿，有意更新 REQ-2026-1030 §5.4「逐字节一致」口径；
 *  REQ-2026-1520 契约 §3.1 扩展：codeBlock 非 null 时插入【代码现状】块，位于【想法】/【图片】之后、既有需求块之前）：
 *  两条路径均注入既有需求块（existingBlock，两段式或降级单段格式）；
 *  无图时不出现【图片】块；有图时插入【图片】举证块（原文引用/图 N 元件举证/不可见明说/不反推）；
 *  idea 空串仅出现在仅图场景 */
function buildPrompt(project: ProjectDto, idea: string, imageCount = 0, existingBlock: string, codeBlock: string | null = null, overviewSection = '', profileSection = ''): string {
  const lines = [
    `【项目】${project.name}（编号 ${project.code || '无'}）`,
  ];
  // 项目上下文包 P1（设计 §2.3）：业务背景概况段紧随【项目】行（≤800；空业务背景零注入，输出与现状一致）
  if (overviewSection) lines.push(overviewSection);
  // 项目上下文包 P2（设计 §3.6）：项目档案综述段（≤1500 clip；无档案零注入）
  if (profileSection) lines.push(profileSection);
  lines.push(idea ? `【想法】${idea}` : '【想法】（未提供：请以图片内容为主要依据理解需求意图）');
  if (imageCount > 0) lines.push(...imageEvidenceLines(imageCount));
  // REQ-2026-1520：代码现状块（纯文本代码证据，不含凭证/base64；null 时零痕迹，行为与现状一致）
  if (codeBlock !== null) lines.push(codeBlock);
  // REQ-2026-1440：既有需求清单注入（纯文本元数据，不含凭证/base64/图片内容）
  lines.push(existingBlock);
  lines.push(
    '请按你的起草工作流核实代码现状并完成既有需求重合度检查后，仅以 ```json 围栏输出草稿，字段：',
    'title（≤200字）、description（含【现象/背景】【现状/根因(文件:行号)】【修复方向】【约束】）、',
    'acceptance（逐条可测的字符串数组）、priority（P0|P1|P2 之一）、',
    'overlap（可选：既有需求重合度数组，每项 {code,title,status,overlap(0–100整数),reason}；编号必须来自注入的既有需求清单或 DB 真实记录；无重合输出空数组或省略）、',
    'suggestion（可选：有重合时给出建议的需求写法文本；无重合输出空字符串或省略）。',
  );
  return lines.join('\n');
}

/** REQ-2026-1724（D2/D4）：续轮起草提示词——【项目】+【原始需求】+【历史轮次修改】+【上一轮交付】+
 *  【测试结论与遗留问题】+【代码现状】+【本轮想法】+【图片】+ 续轮输出指令。
 *  不注入既有需求清单/重合粗筛（续轮即本需求，重合语义不适用）；overlap 空数组/suggestion 空串。 */
function buildContinuePrompt(project: ProjectDto, idea: string, imageCount: number, contextSections: string, codeBlock: string | null): string {
  const lines = [
    `【项目】${project.name}（编号 ${project.code || '无'}）`,
  ];
  if (contextSections) lines.push(contextSections);
  if (codeBlock !== null) lines.push(codeBlock);
  lines.push(idea ? `【本轮想法】${idea}` : '【本轮想法】（未提供：请以图片内容为主要依据理解本轮修改意图）');
  if (imageCount > 0) lines.push(...imageEvidenceLines(imageCount));
  lines.push(
    '这是同一需求的后续修改轮（继续修改），不是新需求。请基于原始目标、历史轮次修改、上一轮交付、测试结论与遗留问题与代码现状，产出本轮增量草稿，仅以 ```json 围栏输出，字段：',
    'title（本轮标题 ≤200字）、',
    'description（增量描述：只写本轮相对已交付实现的新增/变更，含【本轮目标】【增量改动(文件:行号)】【约束】，不复述原始需求全文）、',
    'acceptance（本轮可量化验收标准，逐条可测的字符串数组）、priority（P0|P1|P2 之一）、',
    'suggestions（可选：实施建议纯文本 ≤4000字；无建议输出空字符串或省略）、',
    'overlap 请输出空数组、suggestion 请输出空字符串（续轮不做既有需求重合检测）。',
  );
  return lines.join('\n');
}

/** REQ-2026-1724（D2）：续轮载荷组装（与 create 同构：无图纯文本 / 有图 [text part, image part×n]） */
function assembleContinuePrompt(project: ProjectDto, idea: string, images: DraftImageInput[], contextSections: string, codeBlock: string | null): string | AguiContentPart[] {
  const text = buildContinuePrompt(project, idea, images.length, contextSections, codeBlock);
  if (images.length === 0) return text;
  return [
    { type: 'text' as const, text },
    ...images.map((im): AguiContentPart => ({
      type: 'image',
      source: { type: 'data', value: im.data, mimeType: im.mimeType },
    })),
  ];
}

/** 失败终态收敛（REQ-2026-1605 终态写守卫：非 running 无操作，杜绝取消/终态后被后台回调覆盖）。
 *  阶段收敛（契约 §4.2）：当前 running 阶段 → failed；未执行的 parse_fill → skipped。 */
async function failDraft(r: DraftRecord, code: DraftErrorCode, detail: string): Promise<void> {
  if (r.status !== 'running') return;
  for (const s of r.phases) {
    if (s.status === 'running') {
      const now = Date.now();
      s.status = 'failed';
      s.finishedAt = new Date(now).toISOString();
      s.durationMs = s.startedAt ? now - Date.parse(s.startedAt) : null;
      traceLog(r, 'draft.phase.end', { phase: s.phase, durationMs: s.durationMs, detail: s.detail ?? null });
    }
  }
  skipParseFill(r);
  r.status = 'error';
  r.error = { code, detail };
  r.updatedAt = Date.now();
  logTerminal(r);
  await persistDraft(r);
}

/** REQ-2026-1605 §2.2：取消收敛（同步）——状态先翻转 → running 阶段置 cancelled（pending 保持）→
 *  单飞占用立即释放（守卫只扫 running）→ abort 中断 AG-UI。cancelled 记录不做抢救、不写 draft。 */
function convergeCancelled(r: DraftRecord): void {
  r.status = 'cancelled';
  const now = Date.now();
  for (const s of r.phases) {
    if (s.status === 'running') {
      s.status = 'cancelled';
      s.finishedAt = new Date(now).toISOString();
      s.durationMs = s.startedAt ? now - Date.parse(s.startedAt) : null;
    }
  }
  r.updatedAt = now;
  r.abort.abort();
  logTerminal(r);
}

/** 解析 + 重合编号只读 DB 对账（REQ-2026-1440 契约 §2.4 口径不变，防编造）：
 *  正常路径与 REQ-2026-1605 抢救路径共用同一全套校验（质量不降）；任一失败抛错。 */
async function parseAndVerify(r: DraftRecord, text: string): Promise<DraftPayload> {
  const payload = parseDraft(text);
  // 以 DB 实时记录为准（清单截断时 full 版经 query_db 核实的更早编号同样合法）；空数组零开销
  if (payload.overlap.length > 0) {
    const codes = payload.overlap.map(o => o.code);
    const found = new Set((await query<{ code: string }>(
      'SELECT code FROM requirement WHERE project_id = $1 AND code = ANY($2)',
      [r.projectId, codes])).map(x => x.code));
    const missing = codes.filter(c => !found.has(c));
    if (missing.length) {
      throw new Error('草稿字段校验失败：重合需求编号不存在或不属于当前项目：' + missing.join('、').slice(0, 200));
    }
  }
  return payload;
}

/** REQ-2026-1605 §1.2：超时/中断部分文本抢救——必须过 parseDraft+zod+重合 DB 对账全套校验：
 *  通过 → success 终态 + partialRecovered=true（草稿已完整产出，仅终态事件丢失/连接拖延）；
 *  失败 → 超时收敛 DRAFT_TIMEOUT / 中断收敛 DRAFT_AGENT，detail 仅携带文本长度，绝不携带 partialText 原文。 */
async function recoverPartialText(r: DraftRecord, text: string, cause: 'timeout' | 'interrupted'): Promise<void> {
  const detail = cause === 'timeout' ? '由超时前部分文本抢救解析' : '由中断前部分文本抢救解析';
  await startPhase(r, 'parse_fill', detail);
  try {
    const payload = await parseAndVerify(r, text);
    if (r.status !== 'running') return;   // 终态写守卫（对账期间被取消）
    r.draft = payload;
    r.status = 'success';
    r.partialRecovered = true;
    r.updatedAt = Date.now();
    await endPhase(r, 'parse_fill', 'done', detail);
    logTerminal(r);
  } catch {
    if (r.status !== 'running') return;
    await endPhase(r, 'parse_fill', 'failed', '部分文本未构成完整草稿');
    if (cause === 'timeout') {
      await failDraft(r, 'DRAFT_TIMEOUT', `AI 起草超时（5 分钟）未完成，已产出部分文本 ${text.length} 字符但未构成完整草稿，请重试`);
    } else {
      await failDraft(r, 'DRAFT_AGENT', `智能体执行失败（outcome=interrupted），已产出部分文本 ${text.length} 字符但未构成完整草稿，请重试`);
    }
  }
}

/** 后台执行：上下文取数（含端点 Key，REQ-2026-1605 §8.2-B4 并行）→ AG-UI（5 分钟超时，可取消）→ 解析校验 → 回写内存态。
 *  全程兜底：任何异常收敛为结构化终态，绝不抛出、绝不留 running 孤儿。
 *  REQ-2026-1605：全部写点前置 status==='running' 守卫（取消/终态后后台回调不得覆盖）；
 *  超时/中断利用已聚合部分文本抢救（recoverPartialText）；取消收敛 cancelled（无错误码）。 */
async function runDraft(r: DraftRecord, ctx: DraftRunCtx): Promise<void> {
  try {
    await startPhase(r, 'context_fetch');
    // REQ-2026-1605 §8.2-B4：端点 Key 取数移入并行取数（key 仅在 invoke 时需要；失败仍由外层 catch 兜底收敛）；
    // REQ-2026-1520 契约 §3.2：代码块 ≤3s 预算、失败 → null；lite 不取代码块（零开销）
    // REQ-2026-1724（D2/D4）：mode=continue 改调 buildContinueDraftContext（原始目标/历史轮次/上轮交付/
    // 测试遗留/代码现状按需组装）；不注入既有需求清单/重合粗筛；create 路径逐字不变。
    const isContinue = r.mode === 'continue' && r.requirementId != null;
    let key: Awaited<ReturnType<typeof getEndpointApiKey>>;
    let codeBlock: string | null;
    let prompt: string | AguiContentPart[];
    if (isContinue) {
      const [k, contCtx] = await Promise.all([
        getEndpointApiKey(ctx.region, ctx.workspaceId, ctx.endpointId, ctx.ak, ctx.sk, ctx.securityToken),
        buildContinueDraftContext(r.requirementId!, r.idea, { includeCode: ctx.drafterDepth !== 'lite' }),
      ]);
      key = k;
      codeBlock = contCtx.codeBlock;
      prompt = assembleContinuePrompt(ctx.project, r.idea, ctx.images, contCtx.sections, codeBlock);
    } else {
      const [k, existing, cb, profile] = await Promise.all([
        getEndpointApiKey(ctx.region, ctx.workspaceId, ctx.endpointId, ctx.ak, ctx.sk, ctx.securityToken),
        loadExistingRequirements(r.projectId),
        ctx.drafterDepth === 'lite' ? Promise.resolve(null) : buildDraftCodeContext(r.projectId, r.idea),
        // 项目上下文包 P2：档案综述（读已存档案，不依赖引擎实时可用；失败 → null 零注入）
        loadProfileForDispatch(r.projectId).catch(() => null),
      ]);
      key = k;
      codeBlock = cb;
      // 词面粗筛（同步纯函数）；任何异常 → null → 渲染降级回 REQ-2026-1440 单段格式（契约 §2.4）
      let candidates: OverlapCandidate[] | null = null;
      try { candidates = rankOverlapCandidates(r.idea, existing.rows); } catch { candidates = null; }
      const existingBlock = renderExistingBlock(existing.total, existing.rows, candidates);
      // 载荷组装（REQ-2026-1030 §5.3；REQ-2026-1440/1520：两条路径 text 均含既有需求块，full 索引 ready 时另含【代码现状】块）：
      // 无图 → 纯文本 string；有图 → [text part(buildPrompt), image part×n]（上传序；source.type='data' 裸 base64）
      const overviewSection = renderOverviewSection(ctx.project, DRAFTER_OVERVIEW_BUDGETS);
      const profileSection = clipProfileForDrafter(profile?.summary ?? '');
      prompt = ctx.images.length === 0
        ? buildPrompt(ctx.project, r.idea, 0, existingBlock, codeBlock, overviewSection, profileSection)
        : [
            { type: 'text' as const, text: buildPrompt(ctx.project, r.idea, ctx.images.length, existingBlock, codeBlock, overviewSection, profileSection) },
            ...ctx.images.map((im): AguiContentPart => ({
              type: 'image',
              source: { type: 'data', value: im.data, mimeType: im.mimeType },
            })),
          ];
    }
    const fetchDetail = ctx.drafterDepth === 'lite'
      ? '基础版（lite）不取代码块'
      : codeBlock !== null ? '代码现状块已注入' : '代码现状块未注入（索引未就绪/引擎不可用/超预算降级）';
    await endPhase(r, 'context_fetch', 'done', fetchDetail);
    if (r.status !== 'running') return;   // 取数期间已被取消：不再调用、不再写
    await startPhase(r, 'agent_run');
    const result = await invokeAgentTask({
      endpointUrl: ctx.endpointUrl,
      apiKey: key.apiKey,
      apiKeyName: key.apiKeyName,
      prompt,
      timeoutMs: DRAFT_TIMEOUT_MS,
      // REQ-2026-1605：取消端点经该信号主动中断 AG-UI；runId/threadId 运行中即写（onRunStart）
      signal: r.abort.signal,
      onRunStart: info => {
        if (r.status !== 'running') return;   // 终态写守卫
        r.runId = info.runId;
        r.threadId = info.threadId;
        r.updatedAt = Date.now();
        traceLog(r, 'draft.agent.start', { runId: info.runId, threadId: info.threadId });
        // R3 on 模式：runId/threadId 运行中即落库（跨 Pod 轮询可见；非关键观测，fire-and-forget）
        if (config.asyncStateDb) void persistDraft(r).catch(() => undefined);
      },
    });
    if (r.status !== 'running') return;   // 已取消/终态：后台回调不得覆盖（契约 §1.2 写守卫）
    r.runId = result.runId;
    r.threadId = result.threadId;
    r.durationMs = result.durationMs;
    traceLog(r, 'draft.agent.end', { outcome: result.outcome, durationMs: result.durationMs, partialTextLength: result.text.length, errorName: null });
    if (!result.ok) {
      // REQ-2026-1605 §1.2：interrupted 且文本非空 → 尝试抢救；RUN_ERROR/其他失败不做抢救（智能体已明确失败）
      if (result.outcome === 'interrupted' && result.text) {
        await endPhase(r, 'agent_run', 'failed', `事件流中断（outcome=interrupted），已产出部分文本 ${result.text.length} 字符`);
        await recoverPartialText(r, result.text, 'interrupted');
        return;
      }
      await endPhase(r, 'agent_run', 'failed', `outcome=${result.outcome}`);
      await failDraft(r, 'DRAFT_AGENT', result.error || `智能体执行失败（outcome=${result.outcome}）`);
      return;
    }
    await endPhase(r, 'agent_run', 'done', `outcome=${result.outcome}`);
    await startPhase(r, 'parse_fill');
    try {
      const payload = await parseAndVerify(r, result.text);
      if (r.status !== 'running') return;   // 终态写守卫（对账期间被取消）
      r.draft = payload;
      r.status = 'success';
      r.updatedAt = Date.now();
      await endPhase(r, 'parse_fill', 'done', `重合编号对账通过（${payload.overlap.length} 条）`);
      logTerminal(r);
    } catch (e) {
      await failDraft(r, 'DRAFT_PARSE', e instanceof Error ? e.message : String(e));
    }
  } catch (e) {
    if (r.status !== 'running') return;   // 取消端点已先行翻转终态：无操作（契约 §2.2 竞态守卫）
    // REQ-2026-1605：用户主动取消（外部 signal 触发）
    if (e instanceof AgentTaskCancelledError) {
      traceLog(r, 'draft.agent.end', { outcome: 'cancelled', durationMs: e.durationMs, partialTextLength: e.partialText.length, errorName: e.name });
      // 防御分支：信号先于端点翻转的竞态 → 收敛 cancelled；不做抢救、不写 draft（用户意图明确）
      convergeCancelled(r);
      return;
    }
    // REQ-2026-1605 §1.2：超时携带 partialText → 完整校验抢救；空文本维持既有 DRAFT_TIMEOUT 口径
    if (e instanceof AgentTaskTimeoutError) {
      traceLog(r, 'draft.agent.end', { outcome: 'timeout', durationMs: e.durationMs, partialTextLength: e.partialText.length, errorName: e.name });
      await endPhase(r, 'agent_run', 'failed', `超时中断，已运行 ${Math.round(e.durationMs / 1000)}s`);
      r.durationMs = e.durationMs;
      if (e.partialText) {
        await recoverPartialText(r, e.partialText, 'timeout');
        return;
      }
      await failDraft(r, 'DRAFT_TIMEOUT', 'AI 起草超时（5 分钟）未完成，请重试');
      return;
    }
    const msg = e instanceof Error ? e.message : String(e);
    // agent_run 已启动才记 agent.end（context_fetch 段异常不记智能体事件）
    if (r.phases.find(x => x.phase === 'agent_run')!.status !== 'pending') {
      traceLog(r, 'draft.agent.end', { outcome: 'error', durationMs: null, partialTextLength: 0, errorName: e instanceof Error ? e.name : null });
    }
    // invokeAgentTask 超时消息固定形如「智能体任务超时（300000ms）未完成」（AdapterError 包装）；
    // 保留 includes('超时') 消息识别兼容其余超时形状错误（REQ-2026-1439 契约维持）
    if (msg.includes('超时')) {
      await failDraft(r, 'DRAFT_TIMEOUT', 'AI 起草超时（5 分钟）未完成，请重试');
    } else {
      await failDraft(r, 'DRAFT_AGENT', msg);
    }
  }
}

/** REQ-2026-1560 方案 B：端点定位 + 至多一次自动同步重试（防同步风暴，无循环/递归）。
 *  触发严格限定「agent 在快照中存在但无任何 READY 端点」且排除「未开公网入口」情形；
 *  「尚未同步 / 快照中不存在智能体 / DRAFTER_MISSING」等既有错误路径逐字不变、不触发同步。
 *  分类依据 findAgentEndpoints 实时快照（与 locateEndpoint 同口径），不依赖错误消息字符串匹配。
 *  命中路径零新增云调用；同步 best-effort（失败不掩盖原始问题）；重定位仍未就绪 →
 *  按同步后快照端点状态细化文案：「部署中（CREATING 等）」vs「没有服务端点（未创建/已删除）」。
 *  细化文案仍为 AdapterError → 422 {ok:false,detail}（无 error 字段，与既有端点类错误同包络）。
 *  REQ-2026-1605 §7：同步等待加 PRECHECK_SYNC_BUDGET_MS 预算（超预算不再等待，用现有快照立即重定位，
 *  后台 sync 继续 fire-and-forget）；触发条件/仅一次/排除项/细化文案逐字不变（1560 契约）。 */
async function locateEndpointWithSyncRetry(
  rt: { instance: string; workspaceId: string }, agentId: string, projectId: number,
  trace: { traceId: string; draftId: string; projectId: number; userId: number } | null = null,
): Promise<{ endpoint: SnapshotEndpoint; agentName: string; syncTriggered: boolean }> {
  try {
    const found = await locateEndpoint(rt.instance, agentId, rt.workspaceId);
    return { ...found, syncTriggered: false };
  } catch (e) {
    if (!(e instanceof AdapterError)) throw e;
    let before: { agentName: string; endpoints: SnapshotEndpoint[] };
    try {
      before = await findAgentEndpoints(rt.instance, agentId, rt.workspaceId);
    } catch {
      throw e; // 尚未同步 / agent 不在快照：同步改变不了这些事实，保留原错误
    }
    if (before.endpoints.some(ep => ep.status === 'READY')) {
      // READY 存在而 locateEndpoint 仍失败 ⟺ 「端点未开公网入口」：同步不会开公网入口，保留原错误
      throw e;
    }
    // 无任何 READY 端点（CREATING/UPDATING 等，或端点列表为空）→ 自动同步一次（仅一次）
    // REQ-2026-1605 §7：8s 预算包装（一次性 setTimeout/unref/settle 即 clear，draft-context-service 同范式）；
    // 超预算 → 不再等待，后台 sync 继续（runSync 自有单飞，无风暴）
    const syncStart = Date.now();
    let budgetExceeded = false;
    let timer: NodeJS.Timeout | undefined;
    try {
      const work = syncAgentcoreAgentsForProject(projectId);
      work.catch(() => undefined);   // race 落败后 sync 后台继续：挂 no-op catch 防 unhandled rejection
      const budget = new Promise<'budget'>(res => {
        timer = setTimeout(() => res('budget'), PRECHECK_SYNC_BUDGET_MS);
        timer.unref?.();
      });
      const winner = await Promise.race([work.then(() => 'sync' as const), budget]);
      budgetExceeded = winner === 'budget';
    } catch { /* best-effort：同步失败不掩盖原始问题，继续用现有快照分类 */ }
    finally { if (timer) clearTimeout(timer); }
    const syncDurationMs = Date.now() - syncStart;
    try {
      const found = await locateEndpoint(rt.instance, agentId, rt.workspaceId);
      if (trace) traceLog(trace, 'draft.precheck.sync', { durationMs: syncDurationMs, budgetExceeded, endpointReadyAfter: true });
      return { ...found, syncTriggered: true };
    } catch (e2) {
      if (trace) traceLog(trace, 'draft.precheck.sync', { durationMs: syncDurationMs, budgetExceeded, endpointReadyAfter: false });
      if (!(e2 instanceof AdapterError)) throw e2;
      let after: { agentName: string; endpoints: SnapshotEndpoint[] } | null = null;
      try {
        after = await findAgentEndpoints(rt.instance, agentId, rt.workspaceId);
      } catch { /* 快照读取失败 → 回落原错误 */ }
      if (!after) throw e2;
      // READY 存在但仍失败 → 必为「端点未开公网入口」，locateEndpoint 原文案已准确
      if (after.endpoints.some(ep => ep.status === 'READY')) throw e2;
      if (after.endpoints.length > 0) {
        const statuses = [...new Set(after.endpoints.map(ep => ep.status || '未知'))].join('、');
        throw new AdapterError(`智能体「${after.agentName}」的服务端点正在部署中（当前状态：${statuses}），请稍后重试；若持续未就绪，请到 AgentCore 控制台查看部署状态`);
      }
      throw new AdapterError(`智能体「${after.agentName}」没有服务端点（未创建或已删除）：请在 AgentCore 控制台确认该智能体的 DEFAULT 端点存在后重试`);
    }
  }
}

/** 发起起草：同步预检（fail-fast 4xx，不产生 draftId）→ 内存落 running → 后台执行。
 *  预检：项目存在 → byProject 运行上下文 → workspace 感知 drafter 解析（REQ-2026-1016：
 *  ws 映射 → 全局缺省 → DRAFTER_MISSING）→ 快照端点定位（REQ-2026-1560：未就绪自动同步一次重试，
 *  REQ-2026-1605 §7 加 8s 预算）→ 「用户×项目」单飞守卫（REQ-2026-1605 §3）。
 *  202/轮询/5 分钟超时/错误包络语义不变；单飞粒度由项目级有意变更为用户级（任务书②③）。
 *  images（REQ-2026-1030）：已经 validateDraftImages 净化的图片项，缺省 []（纯文本路径）；
 *  仅入 DraftRunCtx（内存），不落 DraftRecord。REQ-2026-1717：项内可选 meta 仅消费于本函数
 *  draft.accepted 日志组装（imageStats），不进 runDraft 载荷（AG-UI parts 仍仅 data/mimeType）。
 *  userId（REQ-2026-1605）：起草发起人（路由传 requestUser(req).id），仅内存与所有权判定用。
 *  opts（REQ-2026-1724 D2 additive）：mode='continue' + requirementId 时预检追加「需求存在 + 属于本项目 +
 *  本地 + 允许集合（REQ-2026-1746 ['done'] 恢复 done 续轮，与 E-RND-31 同一常量）+ 无活跃轮次/队列」
 *  （复用 continue 预检子集，422 同文案）；单飞粒度仍「用户×项目」
 *  （create/continue 起草互斥，TL 裁定③接受）。缺省 create 路径行为逐字不变。 */
export async function startDraft(
  projectId: number, idea: string, images: DraftImageInput[] = [], userId: number,
  opts?: { mode?: DraftMode; requirementId?: number },
): Promise<{ draftId: string; traceId: string }> {
  assertNotDraining(); // 优雅停机中拒绝新起草（部署协调 P1；草稿为内存态，重启即失，停机中不再受理）
  const mode: DraftMode = opts?.mode ?? 'create';
  const requirementId = mode === 'continue' ? (opts?.requirementId ?? null) : null;
  // REQ-2026-1605：traceId/draftId 入口生成（预检阶段日志即可携带全链路标识）；precheck 阶段起点
  const traceId = 'dtrace-' + randomUUID();
  const draftId = 'draft-' + randomUUID();
  const precheckStart = Date.now();
  const trace = { traceId, draftId, projectId, userId };
  traceLog(trace, 'draft.phase.start', { phase: 'precheck' });
  const project = await getProject(projectId);
  // REQ-2026-1724（D2）：续轮预检子集（先于运行上下文/端点解析，fail-fast 422 同 continue-modify 文案）
  if (mode === 'continue') {
    if (requirementId == null) throw new AdapterError('续轮起草缺少 requirementId');
    const row = await findRequirement(String(requirementId));
    if (!row) throw new AdapterError(`需求 ${requirementId} 不存在`);
    if (Number(row.project_id) !== projectId) throw new AdapterError('需求不属于当前项目，不能发起续轮起草');
    if (row.source !== 'local') throw new AdapterError('外部需求不支持继续修改');
    // REQ-2026-1746：允许集合 ['done']，done 放行、其余状态拒绝（与 E-RND-31 同一常量 + 同一文案助手，422 逐字同口径）
    if (!CONTINUE_MODIFY_ALLOWED_STATUSES.includes(row.status)) {
      throw new AdapterError(continueModifyBlockedDetail(row.status));
    }
    const qrow = await queryOne<{ status: string }>(
      'SELECT status FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
    if (qrow && ACTIVE_QUEUE_STATUSES.includes(qrow.status)) {
      throw new AdapterError('需求正在队列中（排队/执行/失败待重试），请先完成队列处理后再继续修改');
    }
    const latest = await getLatestRound(requirementId);
    if (latest && (latest.status === 'pending' || latest.status === 'running')) {
      throw new AdapterError(`该需求存在活跃轮次（第 ${latest.round_no} 轮执行中），请等待完成后再发起下一轮`);
    }
  }
  const rt = await resolveProjectAgentcoreRuntime(projectId);
  const agentId = await resolveDrafterAgentId(rt);
  // REQ-2026-1560 方案 B：端点未就绪时自动同步一次并重定位（仍未就绪 → 细化文案）；命中路径语义零变化
  const { endpoint, syncTriggered } = await locateEndpointWithSyncRetry(rt, agentId, projectId, trace);
  // REQ-2026-1520 §3.3：预检全部通过后的快照内 O(1) depth 判定（零新增云调用、不新增失败路径）；
  // REQ-2026-1605：移到单飞守卫前，使「守卫 → 容量治理 → 落记录」同步原子完成（同用户并发 POST 不产生双 running）
  const drafterDepth = await resolveDrafterDepth(rt.instance, rt.workspaceId, agentId);

  // REQ-2026-1605 §3：单飞粒度「用户×项目」——同项目不同用户并行互不阻塞；终态/取消后立即释放，零冷却。
  // off 回退档：内存 Map 守卫（逐字现状）；on 模式：DB 部分唯一索引 + advisory lock 临界区守卫（见 record 构造后）。
  if (!config.asyncStateDb) {
    for (const r of drafts.values()) {
      if (r.projectId === projectId && r.userId === userId && r.status === 'running') {
        throw new AdapterError(`你在该项目已有正在进行的 AI 起草（draftId=${r.draftId}），请等待完成或取消后再试`);
      }
    }
    sweepDrafts();
    if (drafts.size >= MAX_DRAFTS) {
      // 容量治理：按 createdAt 逐出最旧终态记录；running 永不逐出
      const evictable = [...drafts.values()]
        .filter(r => r.status !== 'running')
        .sort((a, b) => a.createdAt - b.createdAt);
      while (drafts.size >= MAX_DRAFTS && evictable.length) {
        drafts.delete(evictable.shift()!.draftId);
      }
      if (drafts.size >= MAX_DRAFTS) {
        throw new AdapterError('起草请求过多，请稍后重试');
      }
    }
  }

  const now = Date.now();
  // precheck 阶段：入口 → 记录创建（202 返回时已 done，首轮轮询即可见）
  const phases = initPhases();
  const pre = phases[0];
  pre.status = 'done';
  pre.startedAt = new Date(precheckStart).toISOString();
  pre.finishedAt = new Date(now).toISOString();
  pre.durationMs = now - precheckStart;
  pre.detail = syncTriggered ? '端点未就绪，触发一次快照同步（冷路径）' : '端点就绪';
  const record: DraftRecord = {
    draftId,
    projectId,
    userId,
    mode,
    requirementId,
    idea,
    status: 'running',
    draft: null,
    error: null,
    runId: null,
    threadId: null,
    durationMs: null,
    createdAt: now,
    updatedAt: now,
    traceId,
    phase: 'precheck',
    phases,
    partialRecovered: false,
    abort: new AbortController(),
  };
  // R3 on：跨 Pod 单飞 + 容量治理 + INSERT 临界区（会话级 advisory lock 串行化，设计 §5.1.3/§6）。
  // 预检（云调用）已在锁外完成；锁内只做毫秒级 DB 读写。撞部分唯一索引（23505）→ 回读既有 running draftId → 422 现状文案。
  if (config.asyncStateDb) {
    await withAdvisoryLock('async-state:draft-capacity', async () => {
      await sweepDraftsDb();
      const existing = await queryOne<{ draft_id: string }>(
        "SELECT draft_id FROM requirement_draft WHERE project_id=$1 AND user_id=$2 AND status='running'", [projectId, userId]);
      if (existing) throw new AdapterError(`你在该项目已有正在进行的 AI 起草（draftId=${existing.draft_id}），请等待完成或取消后再试`);
      const cnt = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM requirement_draft');
      if (Number(cnt!.n) >= MAX_DRAFTS) {
        await exec(
          `DELETE FROM requirement_draft WHERE id IN (SELECT id FROM requirement_draft WHERE status<>'running' ORDER BY created_at ASC LIMIT $1)`,
          [Number(cnt!.n) - MAX_DRAFTS + 1]);
        const cnt2 = await queryOne<{ n: string }>('SELECT COUNT(*) AS n FROM requirement_draft');
        if (Number(cnt2!.n) >= MAX_DRAFTS) throw new AdapterError('起草请求过多，请稍后重试');
      }
      try {
        await exec(
          `INSERT INTO requirement_draft (draft_id, project_id, user_id, mode, requirement_id, idea, status, phase, phases, trace_id, owner_pod, heartbeat_at, created_at, updated_at)
           VALUES ($1,$2,$3,$4,$5,$6,'running','precheck',$7::jsonb,$8,$9,NOW(),NOW(),NOW())`,
          [draftId, projectId, userId, mode, requirementId, idea, JSON.stringify(phases), traceId, getProcessIdentity().ownerPod]);
      } catch (e) {
        if ((e as { code?: string }).code === '23505') {
          const prior = await queryOne<{ draft_id: string }>(
            "SELECT draft_id FROM requirement_draft WHERE project_id=$1 AND user_id=$2 AND status='running'", [projectId, userId]);
          if (prior) throw new AdapterError(`你在该项目已有正在进行的 AI 起草（draftId=${prior.draft_id}），请等待完成或取消后再试`);
        }
        throw e;
      }
    });
  }
  // 本地执行注册表（abort 查找 + 心跳取消感知用；DB 为权威状态）
  drafts.set(record.draftId, record);
  traceLog(record, 'draft.phase.end', { phase: 'precheck', durationMs: pre.durationMs, detail: pre.detail });
  traceLog(record, 'draft.accepted', {
    precheckDurationMs: pre.durationMs, syncTriggered, imageCount: images.length, drafterDepth,
    // REQ-2026-1724（D2）：续轮 additive 标识（仅 continue 路径出现；create 日志逐字节不变）
    ...(mode === 'continue' ? { mode, requirementId } : {}),
    // REQ-2026-1717 §3.3：有图时 additive 新增 imageStats（按上传序，长度=imageCount；仅数值元数据，
    // 绝不携带图片内容/mime）；无图省略 imageStats 键——纯文本路径日志与基线逐字节一致。
    // meta 仅在此处消费（日志组装），不进 runDraft 载荷/DraftRecord/DraftDto。
    ...(images.length > 0 ? { imageStats: buildImageStats(images) } : {}),
  });

  const ctx: DraftRunCtx = {
    region: rt.region,
    workspaceId: rt.workspaceId,
    ak: rt.ak,
    sk: rt.sk,
    securityToken: rt.securityToken,
    endpointId: endpoint.endpointId!,
    endpointUrl: endpoint.internetUrl!,
    project,
    images,
    drafterDepth,
  };
  // 后台执行，不阻塞 HTTP（runDraft 内部已兜住全部异常）；登记在途供优雅停机等待（部署协调 P1）
  void trackInflight(runDraft(record, ctx));
  return { draftId: record.draftId, traceId };
}

/** 轮询查询（同步，读本地内存执行缓存）：不存在 / TTL 已清 → null。off 回退档逐字现状；
 *  on 模式本函数仅供本进程执行缓存读取，跨 Pod 权威轮询经 getDraftDtoAsync（读 DB）。 */
export function getDraftDto(draftId: string): DraftDto | null {
  sweepDrafts();
  const r = drafts.get(draftId);
  return r ? toDto(r) : null;
}

/** 轮询查询（异步，路由用）：R3 on 读 DB 权威状态（任意副本可轮询，跨 Pod 不再误报 404；
 *  重启后在途行已收敛 error 终态，非 404）；off 回退档读内存 Map（重启即清 → 404，逐字现状）。 */
export async function getDraftDtoAsync(draftId: string): Promise<DraftDto | null> {
  if (config.asyncStateDb) {
    await sweepDraftsDb();
    const row = await queryOne<DraftRow>('SELECT * FROM requirement_draft WHERE draft_id=$1', [draftId]);
    return row ? draftRowToDto(row) : null;
  }
  return getDraftDto(draftId);
}

/** REQ-2026-1605 §2：草稿取消（同步、幂等）。路由先 404（不存在/TTL/重启）→ developer 门禁 → 本函数所有权门禁。
 *  running → 状态先翻转 cancelled（单飞占用立即释放）→ 阶段收敛 → abort 中断 AG-UI → 200 {cancelled:true}；
 *  已终态（success/error/cancelled）→ 无操作 200 {cancelled:false}（重复取消/取消已完成草稿不报错、不改写终态）。
 *  所有权：仅起草发起人或管理员可取消（403，防用户 A 取消用户 B 的草稿，保护用户级并发隔离语义）。
 *  停机排水中允许取消（不调 assertNotDraining；取消有助于在途收敛）。取消不写任何 DB/事件（零污染）。 */
export function cancelDraft(draftId: string, user: { id: number; role: string }): { status: DraftStatus; cancelled: boolean } | null {
  sweepDrafts();
  const r = drafts.get(draftId);
  if (!r) return null;
  if (r.userId !== user.id && user.role !== 'admin') {
    throw Object.assign(new Error('仅起草发起人或管理员可取消该草稿'), { statusCode: 403 });
  }
  const prevStatus = r.status;
  if (r.status === 'running') {
    convergeCancelled(r);
    traceLog(r, 'draft.cancel', { byUserId: user.id, prevStatus, cancelled: true });
    return { status: 'cancelled', cancelled: true };
  }
  traceLog(r, 'draft.cancel', { byUserId: user.id, prevStatus, cancelled: false });
  return { status: r.status, cancelled: false };
}

/** 草稿取消（异步，路由用）：R3 on DB 权威取消（任意副本可发起，跨 Pod 生效，设计 §7.1）——条件 UPDATE 翻
 *  cancelled + cancelled_at 标记；同 Pod 快路径即时 abort 本地执行；跨 Pod 由执行 Pod 心跳 watcher 感知 abort（§7.2）。
 *  off 回退档委托同步 cancelDraft（内存态，逐字现状）。 */
export async function cancelDraftAsync(draftId: string, user: { id: number; role: string }): Promise<{ status: DraftStatus; cancelled: boolean } | null> {
  if (!config.asyncStateDb) return cancelDraft(draftId, user);
  await sweepDraftsDb();
  const row = await queryOne<DraftRow>('SELECT * FROM requirement_draft WHERE draft_id=$1', [draftId]);
  if (!row) return null;
  if (Number(row.user_id) !== user.id && user.role !== 'admin') {
    throw Object.assign(new Error('仅起草发起人或管理员可取消该草稿'), { statusCode: 403 });
  }
  const trace = { traceId: row.trace_id, draftId, projectId: Number(row.project_id), userId: Number(row.user_id) };
  const prevStatus = row.status;
  if (row.status !== 'running') {
    traceLog(trace, 'draft.cancel', { byUserId: user.id, prevStatus, cancelled: false });
    return { status: row.status, cancelled: false };
  }
  const upd = await exec(
    `UPDATE requirement_draft SET status='cancelled', cancelled_at=NOW(), phases=$2::jsonb, updated_at=NOW()
     WHERE draft_id=$1 AND status='running'`,
    [draftId, JSON.stringify(convergeCancelledPhases(row.phases))]);
  // 同 Pod 快路径：本地执行对象同步翻转 + abort（跨 Pod 由 watcher 兜底）
  const local = drafts.get(draftId);
  if (local) convergeCancelled(local);
  if (upd > 0) {
    traceLog(trace, 'draft.cancel', { byUserId: user.id, prevStatus, cancelled: true });
    return { status: 'cancelled', cancelled: true };
  }
  // 并发已收敛其他终态（success/error）：幂等返回当前终态，不改写
  const cur = await queryOne<{ status: DraftStatus }>('SELECT status FROM requirement_draft WHERE draft_id=$1', [draftId]);
  traceLog(trace, 'draft.cancel', { byUserId: user.id, prevStatus, cancelled: false });
  return { status: cur?.status ?? 'cancelled', cancelled: false };
}