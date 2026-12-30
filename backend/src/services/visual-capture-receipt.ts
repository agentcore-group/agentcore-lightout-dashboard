import { z } from 'zod';

/**
 * 视觉验收采集契约与解析（REQ-2026-1515 / DTC-04，设计 §3.3/§4.1/§6.2/§6.5）。
 * 契约唯一来源：docs/design/2026-12-14-req-2026-1515-visual-acceptance.md（已合入 main，唯一契约）。
 * 本模块为纯函数（无 DB/网络依赖），便于探针单测（仿 asset-read-receipt/task-comparison 先例）：
 * - 场景写入 zod 契约（创建/编辑需求 additive 字段 visualScenes）；
 * - capture.json 采集报告解析（QA 经任务文件通道 attachments/visual-acceptance/ 回传）；
 * - PNG IHDR 宽高确定性读取（视口×倍率核验，零图像解码依赖，设计 D7）；
 * - 任务正文【视觉验收】段与采集契约条款（派发注入，仿 buildAssetsTaskSection 先例）。
 * 任何解析/校验失败一律返回结构化失败/null，绝不抛错阻塞 poller 或查询响应。
 */

/** 采集报告标记（沿用 heideng-comparison/heideng-assets-read 围栏范式） */
export const VISUAL_CAPTURE_MARKER = 'heideng-visual-capture';
/** 任务文件空间内视觉验收目录（attachments/ ACL 先例 = DTC-01 DEF-02：可见非 guest 成员可写） */
export const VISUAL_REMOTE_DIR = 'attachments/visual-acceptance/';
/** 批次证据目录前缀：batches/b<N>/capture.json + <sceneKey>.png */
export const VISUAL_BATCH_DIR = VISUAL_REMOTE_DIR + 'batches/';
/** 采集请求件目录：requests/b<N>.json（BFF 登记重采时写入，best-effort） */
export const VISUAL_REQUEST_DIR = VISUAL_REMOTE_DIR + 'requests/';
/** 场景快照任务文件名（派发时上传，QA 读取场景定义） */
export const VISUAL_SCENES_FILE = 'scenes.json';

/** 每需求场景数上限（对齐 MAX_ASSET_COUNT=10 先例，设计 §3.3） */
export const MAX_VISUAL_SCENES = 10;
/** 单张实现图字节上限（对齐 MAX_IMAGE_BYTES=8MiB，agentteams-task.ts 先例） */
export const MAX_SHOT_BYTES = 8 * 1024 * 1024;
/** capture.json 文本上限（64KiB，设计 §3.3） */
export const MAX_CAPTURE_JSON_BYTES = 64 * 1024;
/** 路由白名单（REQ-2026-1526 §4.7：真实首页 /#/dashboard + 隔离测试页 /visual-lab/；
 *  后端单一事实源，前端逐字镜像；放开新路由 = 改本常量 + 评审） */
export const VISUAL_ROUTE_ALLOWLIST = ['/visual-lab/', '/#/dashboard'];

/** 校验器版本（REQ-2026-1526 §4.4：文案/规则升级置 2，后续升级递增；
 *  sweep 指纹门含本版本键——旧版本失败按新校验器重算一次，签名去重防重复告警） */
export const CAPTURE_VALIDATOR_VERSION = 2;

/** 路由类别（REQ-2026-1526 §4.7：样例专用标注，供 UI/DTO 推导） */
export type VisualRouteCategory = 'business' | 'sample';
export function visualRouteCategory(route: string): VisualRouteCategory {
  return route.startsWith('/visual-lab/') ? 'sample' : 'business';
}
export const VISUAL_ROUTE_CATEGORY_LABEL: Record<VisualRouteCategory, string> = {
  business: '业务页面',
  sample: '样例验证专用',
};
/** 路由类别完整提示（机读契约 routeCategory 映射，样例页不得充当业务页面证据） */
export const VISUAL_ROUTE_CATEGORY_NOTE: Record<string, string> = {
  '/visual-lab/': '样例验证专用，不得充当业务页面证据',
  '/#/dashboard': '业务页面（真实首页）',
};

/** 异常态枚举（设计 §10.3 六类 + 防伪附加两类；NULL=干净） */
export const VISUAL_ANOMALIES = [
  'lease_occupied',    // 租约占用（验证环境正在部署，未能采集）
  'login_redirect',    // 跳登录（测试身份失效，页面重定向登录页）
  'version_mismatch',  // 版本不匹配（实测 commit 与期望不符）
  'timeout',           // 就绪超时（就绪条件未在时限内满足）
  'viewport_mismatch', // 视口不符（实测像素 != 视口×倍率）
  'capture_failed',    // 通用采集失败（含哈希不符/时间异常）
  'baseline_reuse',    // 基准图冒充（实现图 SHA 与基准版本相同，防伪拦截）
  'route_mismatch',    // 错页（采集路由/主题/状态/视口与场景快照不符）
] as const;
export type VisualAnomaly = typeof VISUAL_ANOMALIES[number];

/** 异常中文文案（面板横幅与 422 detail 同口径，设计 §10.3） */
export const VISUAL_ANOMALY_LABEL: Record<VisualAnomaly, string> = {
  lease_occupied: '验证环境被部署占用，本批未采集',
  login_redirect: '登录失效：页面跳转到登录页',
  version_mismatch: '版本不匹配：采集版本与期望版本不符',
  timeout: '截图超时：就绪条件未满足',
  viewport_mismatch: '尺寸不符：截图像素与视口×倍率不符',
  capture_failed: '截图失败',
  baseline_reuse: '防伪拦截：实现图与基准图字节相同（禁止以基准图充当实现图）',
  route_mismatch: '错页：采集目标与场景快照不符',
};

/* ---------------- 场景写入契约（设计 §4.1/§8.2，创建/编辑需求 additive） ---------------- */

export const visualSceneBody = z.object({
  sceneKey: z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, '场景键须为小写字母/数字/短横线（≤32字符，首字符非短横线）'),
  name: z.string().trim().min(1, '场景名称不能为空').max(100, '场景名称不能超过 100 字符'),
  baseline: z.object({
    assetId: z.number().int().positive(),
    assetVersion: z.number().int().positive(),
  }).nullable().default(null),
  route: z.string().min(1, '路由不能为空').max(500, '路由不能超过 500 字符')
    .refine(v => v.startsWith('/') && !v.startsWith('//') && !/^[a-z][a-z0-9+.-]*:/i.test(v),
      '路由必须是验证环境内相对路径（禁止绝对 URL/外部地址）')
    .refine(v => VISUAL_ROUTE_ALLOWLIST.some(p => v.startsWith(p)),
      '仅允许白名单路由：真实首页 /#/dashboard 或隔离测试页 /visual-lab/'),
  theme: z.enum(['dark', 'light']),
  pageState: z.string().trim().min(1).max(64).default('default'),
  viewport: z.object({
    width: z.number().int('视口宽须为整数').min(320, '视口宽最小 320').max(3840, '视口宽最大 3840'),
    height: z.number().int('视口高须为整数').min(240, '视口高最小 240').max(2160, '视口高最大 2160'),
  }),
  scale: z.number().min(0.5, '像素倍率最小 0.5').max(3, '像素倍率最大 3').multipleOf(0.5, '像素倍率步长 0.5'),
  ready: z.object({
    kind: z.enum(['selector', 'flag']),
    target: z.string().min(1, '就绪条件目标不能为空').max(200),
    timeoutMs: z.number().int().min(1000, '就绪超时最小 1000ms').max(60000, '就绪超时最大 60000ms').default(15000),
  }),
  required: z.boolean().default(true),
});
export type VisualSceneInput = z.infer<typeof visualSceneBody>;

/** 创建/编辑请求体 additive 字段：缺省=保持（PATCH）/无视觉验收（创建）；空数组=清除（PATCH 墓碑，D4） */
export const visualScenesBody = z.array(visualSceneBody).max(MAX_VISUAL_SCENES, `验收场景最多 ${MAX_VISUAL_SCENES} 个`);

/** plan.items 冻结条目（服务端抄录基准 sha256/资产名后的不可变形态，设计 §4.1） */
export interface VisualPlanItem {
  sceneKey: string;
  name: string;
  baseline: { assetId: number; assetVersion: number; assetName: string; sha256: string } | null;
  route: string;
  theme: 'dark' | 'light';
  pageState: string;
  viewport: { width: number; height: number };
  scale: number;
  ready: { kind: 'selector' | 'flag'; target: string; timeoutMs: number };
  required: boolean;
}

/** 期望输出像素 = round(视口×倍率)（设计 §6.4：1440×1050@2 ⇒ 2880×2100） */
export function expectedPixels(viewport: { width: number; height: number }, scale: number): { width: number; height: number } {
  return { width: Math.round(viewport.width * scale), height: Math.round(viewport.height * scale) };
}

/** PNG IHDR 宽高确定性读取（固定偏移：8 字节签名 + 4 长度 + 4 'IHDR' 后为宽/高各 4 字节大端）。
 *  非 PNG/截断返回 null（调用方按 capture_failed/viewport_mismatch 留证，不抛错）。 */
export function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24) return null;
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) return null;
  if (bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/* ---------------- capture.json 采集报告契约（设计 §6.2） ---------------- */

const captureShotSchema = z.object({
  fileRef: z.string().min(1).max(512),
  fileName: z.string().min(1).max(255),
  sha256: z.string().regex(/^[0-9a-f]{64}$/, 'sha256 须为 64 位小写十六进制'),
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

const captureSceneSchema = z.object({
  sceneKey: z.string().min(1).max(32),
  status: z.enum(['captured', 'failed']),
  anomaly: z.enum(VISUAL_ANOMALIES).nullable().default(null),
  route: z.string().min(1).max(500),
  theme: z.enum(['dark', 'light']),
  pageState: z.string().min(1).max(64),
  viewport: z.object({ width: z.number().int().positive(), height: z.number().int().positive() }),
  scale: z.number().positive(),
  readyEvidence: z.string().max(200).nullable().default(null),
  reason: z.string().max(500).nullable().default(null),
  maskedRegions: z.array(z.object({
    x: z.number(), y: z.number(), w: z.number(), h: z.number(),
    label: z.string().max(64).default(''),
  })).max(20).default([]),
  shot: captureShotSchema.nullable().default(null),
});

export const captureReportSchema = z.object({
  marker: z.literal(VISUAL_CAPTURE_MARKER),
  requirementCode: z.string().min(1).max(64),
  taskId: z.string().min(1).max(64),
  batchNo: z.number().int().positive(),
  env: z.object({
    host: z.string().min(1).max(255),
    commitSha: z.string().regex(/^[0-9a-f]{40}$/, 'commitSha 须为 40 位小写十六进制'),
    versionRaw: z.string().max(500).default(''),
    leaseHolder: z.string().max(64).default(''),
    leaseAcquiredAt: z.string().max(64).default(''),
    leaseBlocked: z.boolean().default(false),
  }),
  identity: z.object({ username: z.string().min(1).max(64) }),
  capturedAt: z.string().min(1).max(64),
  scenes: z.array(captureSceneSchema).max(MAX_VISUAL_SCENES).default([]),
});
export type CaptureReport = z.infer<typeof captureReportSchema>;
export type CaptureSceneReport = z.infer<typeof captureSceneSchema>;

/** 解析 capture.json 文本（纯函数）：成功返回归一化报告，失败返回 {ok:false,reason,errors}（绝不抛错）。
 *  文本超 64KiB / 非法 JSON / marker 不符 / zod 失败一律结构化拒绝。
 *  REQ-2026-1526 §4.1：reason 汇总带字段路径中文文案（不再出现裸 Required）；errors 为逐字段明细（修复入口）。 */
export function parseCaptureReport(text: string): { ok: true; report: CaptureReport } | { ok: false; reason: string; errors: CaptureFieldError[] } {
  if (Buffer.byteLength(text, 'utf8') > MAX_CAPTURE_JSON_BYTES) {
    const reason = 'capture.json 超过 64KiB 上限';
    return { ok: false, reason, errors: [{ field: '(root)', reason, fix: '精简报告文本至 64KiB 以内（移除冗余字段）' }] };
  }
  let raw: unknown;
  try { raw = JSON.parse(text); } catch {
    const reason = 'capture.json 不是合法 JSON';
    return { ok: false, reason, errors: [{ field: '(root)', reason, fix: '修正 JSON 语法后重传' }] };
  }
  const parsed = captureReportSchema.safeParse(raw);
  if (!parsed.success) {
    const errors = zodIssuesToFieldErrors(parsed.error.issues);
    const reason = ('capture.json 契约校验失败：' + errors.map(e => `字段 ${e.field}：${e.reason}`).join('; ')).slice(0, 500);
    return { ok: false, reason, errors };
  }
  return { ok: true, report: parsed.data };
}

/* ---------------- 字段级中文校验（REQ-2026-1526 §4.1/§4.2，validate-report 与入库共用） ---------------- */

/** 逐字段错误明细（field=zod 路径或语义路径；reason 中文原因；fix 修复建议） */
export interface CaptureFieldError { field: string; reason: string; fix: string; }

/** 修复建议路径前缀表（数组下标归一为 *；按最长前缀匹配；REQ-2026-1526 §4.1/§4.2） */
const FIELD_FIX_HINT: Array<[string, string]> = [
  ['marker', `marker 须为字面量 ${VISUAL_CAPTURE_MARKER}`],
  ['requirementCode', '填本需求编号（与批次归属一致）'],
  ['taskId', '填批次所属团队任务 id（与批次归属一致）'],
  ['batchNo', '填本批次号（正整数，与登记批次一致）'],
  ['env.host', '填验证环境主机名（不含协议/前缀）'],
  ['env.commitSha', '填采集时 /version 实读的 40 位小写十六进制提交号（禁止倒填旧版本）'],
  ['env.versionRaw', '/version 响应摘录（≤500 字符）'],
  ['env.leaseHolder', '填验证租约持有者（租约 acquire 返回的 holder）'],
  ['env.leaseAcquiredAt', '填租约获取时间（ISO8601）'],
  ['env.leaseBlocked', '租约占用未采集时置 true（布尔值）'],
  ['identity.username', '填管理员预建的专用测试身份用户名'],
  ['capturedAt', '填 ISO8601 采集时间（UTC，批次时间窗 ±5 分钟内）'],
  ['scenes.*.sceneKey', '用 scenes.json 的 sceneKey'],
  ['scenes.*.status', '申报 captured 或 failed'],
  ['scenes.*.route', '按 scenes.json 快照采集（路由逐字一致，含查询参数）'],
  ['scenes.*.theme', '按场景快照主题采集（dark|light）'],
  ['scenes.*.pageState', '按场景快照页面状态采集'],
  ['scenes.*.viewport', '按场景快照视口采集（如 1440×1050）'],
  ['scenes.*.scale', '按场景快照倍率采集（如 2）'],
  ['scenes.*.maskedRegions', '遮罩条目平铺 {x,y,w,h,label}，勿用 box 嵌套'],
  ['scenes.*.shot', 'captured 行须嵌套 shot{fileRef,fileName,sha256,sizeBytes,width,height}'],
  ['scenes.*.readyEvidence', 'captured 行须 ≤200 字符就绪证据字符串，勿写整个 ready 对象'],
  ['scenes.*.reason', '填写采集失败原因（≤500）'],
  ['scenes.*.anomaly', '异常如实申报（枚举值）或 null'],
  ['scenes', '场景数组（≤10 条），逐条按 scenes.json 快照采集'],
];

/** 路径归一：数组下标 → *（scenes.0.maskedRegions.0.x → scenes.*.maskedRegions.*.x） */
function normalizeFieldPath(path: string): string {
  return path.split('.').map(seg => (/^\d+$/.test(seg) ? '*' : seg)).join('.');
}

/** 按最长前缀匹配修复建议（无匹配给通用兜底） */
function fixForField(field: string): string {
  const norm = normalizeFieldPath(field);
  let best: string | null = null;
  let bestLen = -1;
  for (const [prefix, fix] of FIELD_FIX_HINT) {
    if ((norm === prefix || norm.startsWith(prefix + '.')) && prefix.length > bestLen) {
      best = fix;
      bestLen = prefix.length;
    }
  }
  return best ?? '按 capture.json 契约修正该字段（参见 validate-report 响应 contract 摘要）';
}

/** zod issue → 中文原因（REQ-2026-1526 §4.1 映射表；兜底取 issue.message） */
function zodIssueReason(i: z.ZodIssue): string {
  switch (i.code) {
    case 'invalid_type':
      return i.message === 'Required'
        ? `缺少必填字段（期望 ${i.expected}）`
        : `类型不符（期望 ${i.expected}，实际 ${i.received}）`;
    case 'invalid_enum_value':
      return `取值非法（允许：${i.options.join('|')}）`;
    case 'invalid_literal':
      return `取值非法（须为字面量 ${JSON.stringify(i.expected)}）`;
    case 'too_small': {
      const min = String(i.minimum);
      if (i.type === 'string') return `长度低于下限（最小 ${min} 字符）`;
      if (i.type === 'array') return `条目数低于下限（最少 ${min} 条）`;
      return `低于下限（最小 ${min}）`;
    }
    case 'too_big': {
      const max = String(i.maximum);
      if (i.type === 'string') return `长度超限（最大 ${max} 字符）`;
      if (i.type === 'array') return `条目数超限（最多 ${max} 条）`;
      return `超出上限（最大 ${max}）`;
    }
    case 'invalid_string':
      return i.message; // zod 自定义中文消息（如「sha256 须为 64 位小写十六进制」）原样透出
    default:
      return i.message;
  }
}

/** zod issues → 逐字段明细（路径保留数组下标；空 path 记 (root)） */
export function zodIssuesToFieldErrors(issues: z.ZodIssue[]): CaptureFieldError[] {
  return issues.map(i => {
    const field = i.path.length ? i.path.join('.') : '(root)';
    return { field, reason: zodIssueReason(i), fix: fixForField(field) };
  });
}

/** 校验上下文（纯数据，由调用方从 DB/请求装配；纯函数不查库，REQ-2026-1526 §4.2） */
export interface CaptureCheckContext {
  planItems: VisualPlanItem[];        // 当前 plan 场景快照（对齐基准）
  requirementCode: string;            // 归属校验
  taskId: string | null;              // 归属校验（null=跳过 taskId 比对）
  batchNo: number | null;             // 归属校验（null=跳过批次号比对）
  batchCreatedAt: string | null;      // 时间窗下界（ISO；null=跳过时间窗）
  now: string;                        // 时间窗上界基准（ISO，调用方注入便于探针）
}
export interface CaptureCheckResult {
  ok: boolean;                        // 结构+归属+对齐+就绪+时间窗 全过
  errors: CaptureFieldError[];        // 逐字段（field=zod 路径或语义路径）
  report: CaptureReport | null;       // zod 归一化报告（结构失败=null）
}

/** 共享纯函数校验（REQ-2026-1526 §4.2）：结构(zod)→归属→逐场景对齐/就绪/shot 形态→时间窗。
 *  validate-report 与入库 ingestScene 共用同一套规则，杜绝两处漂移。
 *  字节级复算项（fileRef 白名单/读字节/sha256/PNG 魔数/IHDR/基准碰撞）不在本函数内，由入库独占。
 *  绝不抛错、不查库、不读字节。 */
export function checkCaptureReport(raw: unknown, ctx: CaptureCheckContext): CaptureCheckResult {
  const parsed = captureReportSchema.safeParse(raw);
  if (!parsed.success) {
    // 结构失败不再做语义校验（避免噪音）
    return { ok: false, errors: zodIssuesToFieldErrors(parsed.error.issues), report: null };
  }
  const report = parsed.data;
  const errors: CaptureFieldError[] = [];
  const push = (field: string, reason: string, fix: string) => errors.push({ field, reason, fix });
  // 归属
  if (report.requirementCode !== ctx.requirementCode) {
    push('requirementCode', `报告需求编号不符（实测 ${report.requirementCode}，期望 ${ctx.requirementCode}）`, fixForField('requirementCode'));
  }
  if (ctx.taskId != null && report.taskId !== ctx.taskId) {
    push('taskId', `报告任务 id 不符（实测 ${report.taskId}，期望 ${ctx.taskId}）`, fixForField('taskId'));
  }
  if (ctx.batchNo != null && report.batchNo !== ctx.batchNo) {
    push('batchNo', `报告批次号不符（实测 ${report.batchNo}，期望 ${ctx.batchNo}）`, fixForField('batchNo'));
  }
  // 逐场景：sceneKey ∈ plan → 对齐 → captured 须 shot/readyEvidence、failed 须 reason
  report.scenes.forEach((sc, i) => {
    const p = `scenes.${i}`;
    const item = ctx.planItems.find(it => it.sceneKey === sc.sceneKey);
    if (!item) {
      push(`${p}.sceneKey`, `场景键 ${sc.sceneKey} 不在批次场景快照内`, '用 scenes.json 的 sceneKey');
      return;
    }
    const align: Array<[string, string | number, string | number]> = [
      ['route', sc.route, item.route],
      ['theme', sc.theme, item.theme],
      ['pageState', sc.pageState, item.pageState],
      ['viewport.width', sc.viewport.width, item.viewport.width],
      ['viewport.height', sc.viewport.height, item.viewport.height],
      ['scale', sc.scale, item.scale],
    ];
    for (const [name, actual, expected] of align) {
      if (actual !== expected) {
        push(`${p}.${name}`, `与场景快照不符（实测 ${String(actual)}，期望 ${String(expected)}）`, '按 scenes.json 快照采集');
      }
    }
    if (sc.status === 'captured') {
      if (!sc.shot) push(`${p}.shot`, '申报 captured 但缺少截图元数据', fixForField(`${p}.shot`));
      if (!sc.readyEvidence || !sc.readyEvidence.trim()) {
        push(`${p}.readyEvidence`, '缺少就绪证据（readyEvidence）', fixForField(`${p}.readyEvidence`));
      }
    } else if (!sc.reason || !sc.reason.trim()) {
      push(`${p}.reason`, 'failed 行必填原因', '填写采集失败原因（≤500）');
    }
  });
  // 时间窗（±5min，与入库时间 sanity 同规则）
  if (ctx.batchCreatedAt != null) {
    const capturedAt = toUtcIso(report.capturedAt);
    const t = capturedAt ? new Date(capturedAt).getTime() : NaN;
    const now = new Date(ctx.now).getTime();
    const created = new Date(ctx.batchCreatedAt).getTime();
    if (!capturedAt || Number.isNaN(t) || Number.isNaN(now) || Number.isNaN(created) ||
      t > now + 5 * 60_000 || t < created - 5 * 60_000) {
      push('capturedAt', '采集时间超出批次时间窗 ±5 分钟', '核对采集时钟与批次创建时间');
    }
  }
  return { ok: errors.length === 0, errors, report };
}

/* ---------------- sweep 指纹门/签名去重纯助手（REQ-2026-1526 §4.4，供探针单测） ---------------- */

/** 采集报告指纹（file 通道含 lastModified/size；result 兜底通道仅 fileRef；均含校验器版本键） */
export interface CaptureFingerprint { fileRef: string; lastModified?: string; size?: number; validatorVersion: number; }

/** 指纹门：同 fileRef/lastModified/size 且校验器版本未升级 → 零回读。
 *  旧失败指纹无 validatorVersion（undefined≠当前版本）→ 版本升级后重算一次。 */
export function captureFingerprintUnchanged(prev: Record<string, unknown> | null | undefined, fp: CaptureFingerprint): boolean {
  return !!prev && prev.fileRef === fp.fileRef && prev.lastModified === fp.lastModified &&
    prev.size === fp.size && prev.validatorVersion === CAPTURE_VALIDATOR_VERSION;
}

/** 错误签名（lastError+errorFields 序列化）：签名未变不重复追加时间线告警事件 */
export function captureErrorSignature(lastError: string, errorFields: CaptureFieldError[]): string {
  return JSON.stringify({ lastError, errorFields });
}

/** ISO8601 → UTC ISO（解析失败 null；仿 asset-read-receipt 先例） */
export function toUtcIso(v: string | null | undefined): string | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

/* ---------------- 机读契约（REQ-2026-1526 §4.8：scenes.json / validate-report / 任务正文同源） ---------------- */

/** capture.json 必填字段逐条契约（字段路径 → 类型/上限/形态说明） */
export const VISUAL_CAPTURE_REQUIRED_FIELDS: Record<string, string> = {
  'marker': `literal ${VISUAL_CAPTURE_MARKER}`,
  'requirementCode': 'string 1-64',
  'taskId': 'string 1-64',
  'batchNo': 'int>0',
  'env.host': 'string 1-255（主机名，不含协议/前缀）',
  'env.commitSha': '40 位小写 hex（/version 实读）',
  'identity.username': 'string 1-64',
  'capturedAt': 'ISO8601',
  'scenes[].sceneKey': 'string 1-32（∈ items）',
  'scenes[].status': 'captured|failed',
  'scenes[].route': 'string（== items 对应 route）',
  'scenes[].theme': 'dark|light',
  'scenes[].pageState': 'string 1-64',
  'scenes[].viewport': '{width:int>0,height:int>0}',
  'scenes[].scale': 'number>0',
  'scenes[].maskedRegions[]': '{x:number,y:number,w:number,h:number,label?:string≤64}（平铺，勿用 box 嵌套）',
  'scenes[].shot（captured 必填）': '{fileRef:string≤512,fileName:string≤255,sha256:64hex,sizeBytes:int≥0,width:int>0,height:int>0}',
  'scenes[].readyEvidence（captured 必填）': 'string≤200（就绪证据字符串，勿写整个 ready 对象）',
  'scenes[].reason（failed 必填）': 'string≤500',
};

/** capture.json 可选字段（有 default，缺失不报 Required） */
export const VISUAL_CAPTURE_OPTIONAL_FIELDS: Record<string, string> = {
  'env.versionRaw': 'string≤500（/version 摘录）',
  'env.leaseHolder': 'string≤64',
  'env.leaseAcquiredAt': 'string≤64',
  'env.leaseBlocked': 'boolean（true=租约占用未采集）',
  'scenes[].anomaly': '枚举|null',
  'scenes[].maskedRegions[].label': 'string≤64',
};

/** 入库时独占的字节级校验项（validate-report 响应明示；上传前校验不读字节，§4.3） */
export const VISUAL_INGEST_ONLY_CHECKS = [
  'shot.fileRef 同批次任务文件白名单',
  '截图字节 ≤8MiB',
  'sha256 服务端复算',
  'PNG 魔数 image/png',
  'PNG IHDR 宽高==视口×倍率',
  '基准图 SHA 碰撞防伪',
];

/** scenes.json 载荷 contract 对象（§4.8 机读契约，随派发上传任务文件空间） */
export function buildScenesFileContract() {
  return {
    captureMarker: VISUAL_CAPTURE_MARKER,
    validateEndpoint: 'POST /api/requirements/{idOrCode}/visual-acceptance/validate-report',
    maxCaptureJsonBytes: MAX_CAPTURE_JSON_BYTES,
    maxScenes: MAX_VISUAL_SCENES,
    maxMaskedRegions: 20,
    required: VISUAL_CAPTURE_REQUIRED_FIELDS,
    optional: VISUAL_CAPTURE_OPTIONAL_FIELDS,
    ingestOnlyChecks: ['fileRef 白名单', '字节≤8MiB', 'sha256 复算', 'PNG 魔数', 'IHDR 宽高==视口×倍率', '基准 SHA 碰撞'],
    routeAllowlist: [...VISUAL_ROUTE_ALLOWLIST],
    routeCategory: { ...VISUAL_ROUTE_CATEGORY_NOTE },
  };
}

/** validate-report 响应 contract 摘要（§4.3：marker/必填清单/scenes 形态/限额/当前 plan 快照） */
export function buildValidateReportContract(planItems: VisualPlanItem[]) {
  return {
    marker: VISUAL_CAPTURE_MARKER,
    required: VISUAL_CAPTURE_REQUIRED_FIELDS,
    optional: VISUAL_CAPTURE_OPTIONAL_FIELDS,
    limits: {
      maxScenes: MAX_VISUAL_SCENES,
      maxMaskedRegions: 20,
      maxReadyEvidenceChars: 200,
      maxReasonChars: 500,
      maxCaptureJsonBytes: MAX_CAPTURE_JSON_BYTES,
    },
    scenes: planItems.map(i => ({
      sceneKey: i.sceneKey, route: i.route, theme: i.theme, viewport: i.viewport, scale: i.scale,
    })),
    routeAllowlist: [...VISUAL_ROUTE_ALLOWLIST],
    routeCategory: { ...VISUAL_ROUTE_CATEGORY_NOTE },
  };
}

/* ---------------- 任务正文注入（设计 §6.5，仿 buildAssetsTaskSection 先例） ---------------- */

/** 【视觉验收】段：场景快照表 + 批次号 + 目录约定（无场景需求不注入，派发行为与现状逐字一致） */
export function buildVisualTaskSection(items: VisualPlanItem[], batchNo: number): string {
  const lines: string[] = [
    '【视觉验收（REQ-2026-1515）】',
    `本需求配置了 ${items.length} 个验收场景，采集批次 b${batchNo}。场景快照已上传本任务文件空间 ${VISUAL_REMOTE_DIR}${VISUAL_SCENES_FILE}。`,
    '场景清单（sceneKey｜名称｜主题｜页面状态｜视口｜倍率｜必验｜基准版本｜路由）：',
  ];
  for (const it of items.slice(0, 30)) {
    const base = it.baseline ? `${it.baseline.assetName} v${it.baseline.assetVersion}` : '无基准（只能留证，不能判过）';
    lines.push(`- ${it.sceneKey}｜${it.name}｜${it.theme}｜${it.pageState}｜${it.viewport.width}×${it.viewport.height}｜${it.scale}｜${it.required ? '必验' : '选验'}｜${base}｜${it.route}`);
  }
  lines.push(`采集证据目录：${VISUAL_BATCH_DIR}b${batchNo}/（capture.json + 每场景 <sceneKey>.png）。`);
  // REQ-2026-1526 §4.8：逐字段机读契约 + 上传前自检用法 + 路由类别提示（与 scenes.json contract 同源文案）
  lines.push('');
  lines.push('capture.json 逐字段契约（必填；形态硬约束，shot 嵌套、maskedRegions 平铺、readyEvidence 字符串）：');
  for (const [field, spec] of Object.entries(VISUAL_CAPTURE_REQUIRED_FIELDS)) {
    lines.push(`- ${field}：${spec}`);
  }
  lines.push('可选字段：');
  for (const [field, spec] of Object.entries(VISUAL_CAPTURE_OPTIONAL_FIELDS)) {
    lines.push(`- ${field}：${spec}`);
  }
  lines.push('');
  lines.push('上传前自检（先自检通过再回传）：POST /api/requirements/{需求编号}/visual-acceptance/validate-report，');
  lines.push('body {"capture":<capture.json对象>,"batchNo":<N>}；响应 errors[{field,reason,fix}] 即修复入口。');
  lines.push('字节级项（fileRef 白名单/≤8MiB/sha256 复算/PNG 魔数/IHDR 宽高/基准 SHA 碰撞）入库时复算。');
  lines.push('路由类别：业务场景用 /#/dashboard（真实首页）；/visual-lab/ 仅样例验证专用，不得充当业务页面证据。');
  return lines.join('\n');
}

/** 采集契约条款（随任务正文送达 TL/QA；防伪/遮盖/白名单/租约纪律明文，设计 §6.1/§6.5） */
export const VISUAL_CAPTURE_CLAUSE = [
  '【视觉验收采集契约（必须遵守）】',
  '1. 采集由 QA 在验证环境（lightout-verify.example.com）执行：先向集成环境 BFF 获取 verification 验证租约',
  '   （POST /api/deploy-leases/acquire，422 正在部署则等待），记录 /version 的 commitSha；结束必须释放租约。',
  '2. 使用管理员预建的专用测试身份登录；只允许访问验证环境入口与场景路由白名单（/visual-lab/ 或 /#/dashboard），',
  '   不访问任意外部地址；页面跳转登录页按 login_redirect 异常留证。',
  '3. 只能采集真实验证页面：按场景视口与倍率截图输出 PNG，等待就绪条件满足；',
  '   严禁将上传的原型图/基准图直接充当实现图（服务端按 SHA-256 碰撞与像素尺寸确定性拦截）。',
  '4. 截图前遮盖敏感区域（令牌/口令/个人身份信息），capture.json 申报 maskedRegions；凭证绝不写入任何回传件。',
  `5. 回传：上传 ${VISUAL_BATCH_DIR}b<N>/capture.json（marker=${VISUAL_CAPTURE_MARKER}，含需求编号/taskId/batchNo/`,
  '   env.commitSha/路由/主题/状态/视口/倍率/采集时间/就绪证据）与同目录 <sceneKey>.png，随后按子任务结果流程提交。',
  '6. 异常（租约占用/跳登录/版本不匹配/超时/视口不符）如实申报 anomaly 与原因，只留证不判过；',
  '   无浏览器执行能力时如实报告依赖缺失，保留未验状态，不得造数。',
  '7. 采集必须经 QA 子任务执行，任务 Leader 只派发不代产（角色分离硬边界；TL 代产采集证据属越权，',
  '   损害验收独立性——DEF-1515-06 根因防范）。',
  '8. 回传前先用 validate-report 端点按同一套规则自检（结构+场景对齐+就绪证据+时间窗），按响应 errors 的',
  '   field/reason/fix 修正后再上传；字节级项（sha256/PNG 尺寸/白名单/基准碰撞）入库时复算。',
  '9. capture.json 形态硬约束：env.host 为主机名（非 entry/basePath 别名）；scenes[].status 必填；',
  '   maskedRegions 平铺 {x,y,w,h,label}（禁 box 嵌套）；captured 行须嵌套 shot{fileRef,fileName,sha256,',
  '   sizeBytes,width,height} 与 ≤200 字符 readyEvidence 字符串（禁平铺 file/sha256/pixels、禁整个 ready 对象）。',
].join('\n');