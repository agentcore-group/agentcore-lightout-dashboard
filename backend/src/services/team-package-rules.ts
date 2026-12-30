import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AdapterError } from '../domain/ports';
import { teamTemplateManifest, type TeamTemplateManifest } from '../domain/team-template-manifest';

/**
 * REQ-2026-1693 团队模板包共享规则（设计 docs/design/2026-12-22-req-2026-1693-dev-team-offline-zip.md §2/§3）：
 * 包级 manifest schema（内嵌既有 teamTemplateManifest v1，零改动）、checksums 口径、SKILL.md  frontmatter 解析、
 * S/V/R 安全校验规则。导入服务与构建脚本（scripts/build-dev-team-package.mjs 经 dist 复用本模块导出）共用，
 * 保证「构建即合规」，导入侧是第二道闸。纯函数 + zod，无 DB/网络 IO。
 */

/* ==================== 常量（冻结） ==================== */

export const TEAM_PACKAGE_FORMAT_VERSION = 1;
/** 包体 base64 解码后上限 32MB（base64≈42.7MB < 全局 bodyLimit 48MB） */
export const PACKAGE_MAX_BYTES = 32 * 1024 * 1024;
export const PACKAGE_MAX_ENTRIES = 64;
export const SKILL_ZIP_MAX_ENTRIES = 512;
export const SKILL_ZIP_MAX_BYTES = 30 * 1024 * 1024;
export const PACKAGE_TOTAL_INFLATED_MAX = 120 * 1024 * 1024;
export const MANIFEST_MAX_BYTES = 1 * 1024 * 1024;
export const DOC_MAX_BYTES = 256 * 1024;
export const CHECKSUMS_MAX_BYTES = 64 * 1024;
export const COMPRESSION_RATIO_MAX = 100;

/** 包根文件白名单（恰好 4 个；skills/ 下为 <name>-<version>.zip） */
export const PACKAGE_ROOT_FILES = ['manifest.json', 'checksums.sha256', 'README.md', 'AGENTS.md'] as const;
export const SKILL_ENTRY_PATTERN = /^skills\/[a-z0-9-]+-\d+\.\d+\.\d+\.zip$/;

/** 6 MCP 约定集：builtin=黑灯单机栈自建（5）；external=云效官方托管（yunxiao-devops） */
export const BUILTIN_MCP_NAMES = ['create-repo', 'heideng-inspect', 'heideng-team-admin', 'acr-repository', 'create-flow'] as const;
export const YUNXIAO_MCP_NAME = 'yunxiao-devops';
export const HEIDENG_BASE_PLACEHOLDER = '{{HEIDENG_BASE_URL}}';
export const YUNXIAO_BASE_PLACEHOLDER = '{{YUNXIAO_API_BASE}}';
export const YUNXIAO_MCP_ADDRESS_TEMPLATE = `${YUNXIAO_BASE_PLACEHOLDER}/ai/mcp?toolsets=code-management`;

/** builtin MCP 地址占位符模板：{{HEIDENG_BASE_URL}}/<路由>/mcp（路由=服务名） */
export function builtinMcpAddressTemplate(name: string): string {
  return `${HEIDENG_BASE_PLACEHOLDER}/${name}/mcp`;
}
/** 自定义 MCP 人工占位符：{{MCP_<NAME>_URL}}（导入后需人工填写，不静默丢弃） */
export function customMcpPlaceholder(name: string): string {
  return `{{MCP_${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_URL}}`;
}
/** 地址是否为合法占位符形态（R5：manifest.mcps[].address 必须占位符） */
export function isMcpAddressPlaceholder(address: string): boolean {
  return /^\{\{HEIDENG_BASE_URL\}\}\/[a-z0-9-]+\/mcp$/.test(address)
    || address === YUNXIAO_MCP_ADDRESS_TEMPLATE
    || /^\{\{MCP_[A-Z0-9_]+_URL\}\}$/.test(address);
}

/** 包流程判定（结构化入参，避免与 provision-service 模块环）：
 *  请求携带 heidengBaseUrl 或任一 MCP origin/authSource 键 = 包流程（设计 §5.1/§5.2 additive 键）；
 *  非包流程（手工创建/AI 助手/其他模板）行为逐字不变。 */
export function isPackageFlowBody(body: { heidengBaseUrl?: string; mcps?: Array<{ origin?: string; authSource?: string }> }): boolean {
  return !!body.heidengBaseUrl || (body.mcps ?? []).some(m => m.origin !== undefined || m.authSource !== undefined);
}

/* ==================== 包级 manifest schema（设计 §2.2 冻结） ==================== */

const pkgSkill = z.object({
  name: z.string().min(1).max(64),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  fileName: z.string().regex(/^skills\/[a-z0-9-]+-\d+\.\d+\.\d+\.zip$/),
  sha256: z.string().length(64),
  sizeBytes: z.number().int().positive().max(SKILL_ZIP_MAX_BYTES),
  /** 内容摘要记录：源 AC 回读时 = GetSkillDetail versions[].contentMd5；受信 Git/上传原包时 = null */
  contentMd5: z.string().length(32).nullable().default(null),
  bindTo: z.array(z.string().min(1)).min(1).max(20),
});

const pkgMcpProfile = z.object({
  name: z.string().min(1).max(64),
  origin: z.enum(['builtin', 'external']),
  addressTemplate: z.string().min(1).max(512),
  protocol: z.enum(['SSE', 'StreamableHTTP']),
  authHeaderName: z.string().max(64).default('Authorization'),
  authSource: z.enum(['install-token', 'platform-credential']),
  description: z.string().max(256).default(''),
  bindTo: z.array(z.string().min(1)).min(1).max(20),
});

export const teamPackageManifest = z.object({
  packageFormat: z.literal('heideng-team-package'),
  packageFormatVersion: z.number().int().positive(),
  packageVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
  packageName: z.string().min(1).max(64),
  teamManifestSchemaVersion: z.literal(1),
  /** 内嵌团队清单 = 既有 teamTemplateManifest（v1）parse 结果，零改动 */
  team: teamTemplateManifest,
  skillPackages: z.array(pkgSkill).min(1).max(20),
  mcpProfiles: z.array(pkgMcpProfile).max(20).default([]),
  provenance: z.object({
    kind: z.enum(['ac-readback', 'trusted-git', 'uploaded-original']),
    sourceRef: z.string().max(128).default(''),
    builtAt: z.string().datetime(),
    builder: z.string().max(64),
  }),
  compatibility: z.object({
    minReaderFormatVersion: z.number().int().positive().default(1),
    downgradePolicy: z.literal('reject-newer-ignore-additive'),
  }),
}).superRefine((v, ctx) => {
  // 包剖面：源坐标零进入包（V6）
  if (v.team.region !== undefined || v.team.workspaceId !== undefined) {
    ctx.addIssue({ code: 'custom', message: '包内团队清单不得携带源环境坐标（region/workspaceId）' });
  }
  // skillPackages 与 team.skills 一一对应（name 集合相等、bindTo 逐字一致、source 恒 upload、版本/双锚一致）
  const a = [...v.skillPackages].map(s => s.name).sort();
  const b = [...v.team.skills].map(s => s.name).sort();
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    ctx.addIssue({ code: 'custom', message: 'skillPackages 与团队清单 skills 名称集合不一致' });
  }
  for (const p of v.skillPackages) {
    const t = v.team.skills.find(s => s.name === p.name);
    if (!t) continue;
    if (t.source !== 'upload') ctx.addIssue({ code: 'custom', message: `包内 Skill「${p.name}」必须为 upload 形态（含实物 zip）` });
    if (JSON.stringify(t.bindTo) !== JSON.stringify(p.bindTo)) {
      ctx.addIssue({ code: 'custom', message: `Skill「${p.name}」的 bindTo 在包清单与团队清单中不一致` });
    }
    if (t.targetVersion !== p.version) {
      ctx.addIssue({ code: 'custom', message: `Skill「${p.name}」版本在包清单与团队清单中不一致` });
    }
    if (t.zipAsset?.sha256 !== p.sha256 || t.zipAsset?.sizeBytes !== p.sizeBytes) {
      ctx.addIssue({ code: 'custom', message: `Skill「${p.name}」的 sha256/sizeBytes 双锚不一致` });
    }
    if (p.fileName !== `skills/${p.name}-${p.version}.zip`) {
      ctx.addIssue({ code: 'custom', message: `Skill 包文件名与清单版本不一致：${p.fileName}` });
    }
  }
  // 包内 mcps 恒 source=new、address 为占位符；mcpProfiles 按 name 对应且 address=addressTemplate
  for (const m of v.team.mcps) {
    if (m.source !== 'new') ctx.addIssue({ code: 'custom', message: `包内 MCP「${m.name}」必须为 new 形态（目标环境创建/复用）` });
    if (!isMcpAddressPlaceholder(m.address)) {
      ctx.addIssue({ code: 'custom', message: `MCP「${m.name}」address 必须为占位符模板（禁止具体地址）` });
    }
  }
  for (const p of v.mcpProfiles) {
    const t = v.team.mcps.find(m => m.name === p.name);
    if (!t) ctx.addIssue({ code: 'custom', message: `mcpProfiles「${p.name}」在团队清单中不存在` });
    else if (t.address !== p.addressTemplate) {
      ctx.addIssue({ code: 'custom', message: `MCP「${p.name}」address 必须等于占位符模板 addressTemplate` });
    }
  }
});

export type TeamPackageManifest = z.infer<typeof teamPackageManifest>;
export type PackageSkillEntry = z.infer<typeof pkgSkill>;
export type PackageMcpProfile = z.infer<typeof pkgMcpProfile>;

/** 包级信封 parse：ZodError → 422 中文 detail（与 parseManifest 先例同口径） */
export function parsePackageManifest(raw: unknown): TeamPackageManifest {
  try {
    return teamPackageManifest.parse(raw);
  } catch (e) {
    if (e instanceof z.ZodError) {
      const first = e.issues[0];
      const where = first?.path.length ? formatPath(first.path) + ' ' : '';
      throw new AdapterError('团队配置不完整：' + where + (first?.message || '形状非法'));
    }
    throw e;
  }
}

function formatPath(path: (string | number)[]): string {
  return path.reduce<string>((acc, seg) => (typeof seg === 'number' ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : String(seg)), '');
}

/** 版本兼容门（V1，设计 §2.6）：先于 zod 形状校验，给出专属中文文案 */
export function assertPackageVersionCompatible(raw: Record<string, unknown>): void {
  if (raw.packageFormat !== 'heideng-team-package' || typeof raw.packageFormatVersion !== 'number') {
    throw new AdapterError('不是有效的黑灯团队模板包（缺少 packageFormat/packageFormatVersion）');
  }
  if (raw.packageFormatVersion > TEAM_PACKAGE_FORMAT_VERSION) {
    throw new AdapterError('模板包版本过新，请升级服务后再导入');
  }
  if (raw.packageFormatVersion < 1) {
    throw new AdapterError('不是有效的黑灯团队模板包（缺少 packageFormat/packageFormatVersion）');
  }
  if (raw.teamManifestSchemaVersion !== 1) {
    throw new AdapterError('模板版本过新，请升级服务');
  }
}

/* ==================== checksums.sha256（设计 §2.3 冻结） ==================== */

export function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** 生成逐文件清单：除自身外全部文件，按路径字典序，`<64hex>  <路径>`，LF，末尾换行 */
export function buildChecksums(files: Array<{ name: string; data: Buffer }>): string {
  return files
    .filter(f => f.name !== 'checksums.sha256')
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(f => `${sha256Hex(f.data)}  ${f.name}`)
    .join('\n') + '\n';
}

/** 解析清单：严格格式（两空格分隔、64 位小写 hex、无重复行）；非法即拒绝 */
export function parseChecksums(text: string): Map<string, string> {
  if (!text.endsWith('\n') || text.includes('\r')) throw new AdapterError('checksums.sha256 格式非法（需 LF 行尾与末尾换行）');
  const map = new Map<string, string>();
  for (const line of text.slice(0, -1).split('\n')) {
    const m = /^([0-9a-f]{64})  (\S+)$/.exec(line);
    if (!m) throw new AdapterError('checksums.sha256 格式非法（需「<64位hex>  <路径>」）');
    if (map.has(m[2])) throw new AdapterError('checksums.sha256 存在重复条目');
    map.set(m[2], m[1]);
  }
  return map;
}

/* ==================== SKILL.md frontmatter（V4） ==================== */

/** 解析 SKILL.md 头部 YAML frontmatter 的 name/version（轻量解析，零依赖；与 quickstart 打包口径一致） */
export function parseSkillFrontmatter(text: string): { name: string; version: string } | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const pick = (key: string): string => {
    const km = new RegExp(`^${key}:\\s*(.+?)\\s*$`, 'm').exec(m[1]);
    if (!km) return '';
    return km[1].replace(/^["']|["']$/g, '').trim();
  };
  const name = pick('name');
  const version = pick('version');
  if (!name || !version) return null;
  return { name, version };
}

/** skill zip 内层校验：必含 <name>/SKILL.md 且 frontmatter name/version 与清单一致（V4） */
export function assertSkillZipContent(
  entries: Array<{ name: string; data: Buffer }>, expectedName: string, expectedVersion: string,
): void {
  const md = entries.find(e => e.name === `${expectedName}/SKILL.md`);
  if (!md) throw new AdapterError(`Skill 包缺少 SKILL.md（${expectedName}/SKILL.md）`);
  const fm = parseSkillFrontmatter(md.data.toString('utf8'));
  if (!fm || fm.name !== expectedName || fm.version !== expectedVersion) {
    throw new AdapterError(`Skill「${expectedName}」的 SKILL.md 名称/版本与清单不一致`);
  }
}

/* ==================== 敏感信息扫描（R 系列，设计 §3.4 冻结语义） ==================== */

export interface SensitiveHit { rule: string; message: string }

/** 占位符/示例值判定（R2 豁免）：{{…}}、<…>、全 x/*、example/placeholder/your-/changeme 等 */
function isPlaceholderValue(v: string): boolean {
  const s = v.toLowerCase();
  return v.includes('{{') || v.startsWith('<') || /^[x*]+$/i.test(v)
    || /example|placeholder|your[-_]|changeme|xxxx|dummy|sample/.test(s);
}

const R1_PATTERNS = [/LTAI[A-Za-z0-9]{12,24}/, /STS\.[A-Za-z0-9]{12,}/];
const R2_PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const R2_KV = /(?:password|passwd|api[_-]?key|secret|token)\s*[:=]\s*["']?([A-Za-z0-9+\/_.\-]{8,})["']?/gi;
const R3_PATTERNS = [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/, /syt_[A-Za-z0-9_]{16,}/, /Bearer [A-Za-z0-9._-]{24,}/];
const R4_PATTERNS = [/ws-[0-9a-f]{16,}/, /acs:agentcore:/, /(?:agent|team|mcp)-[0-9a-f]{16,}/];
const R5_PATTERNS = [/https?:\/\/\d{1,3}(?:\.\d{1,3}){3}/, /localhost(?::\d+)?/i, /\.svc\.cluster\.local/, /\.nip\.io/, /\.(?:internal|lan|corp|intranet)(?:[:/]|$)/i];
const R6_PATTERN = /https:\/\/[^/\s]+:[^/\s]+@/;
const R7_PATTERN = /[A-Za-z0-9_-]{40,}/;

/** 文本条目敏感扫描：命中即返回首个（确定性）；提示只含规则类别与文件路径，绝不回显命中原文 */
export function scanSensitiveText(fileName: string, text: string): SensitiveHit | null {
  const hit = (rule: string, msg: string): SensitiveHit => ({ rule, message: msg.replace('{文件}', fileName) });
  for (const p of R1_PATTERNS) if (p.test(text)) return hit('R1', '{文件} 含疑似云访问密钥标识（R1），请移除后重试');
  if (R2_PRIVATE_KEY.test(text)) return hit('R2', '{文件} 含疑似密钥/口令内容（R2），已拒绝');
  R2_KV.lastIndex = 0;
  let kv: RegExpExecArray | null;
  while ((kv = R2_KV.exec(text)) !== null) {
    if (!isPlaceholderValue(kv[1])) return hit('R2', '{文件} 含疑似密钥/口令内容（R2），已拒绝');
  }
  for (const p of R3_PATTERNS) if (p.test(text)) return hit('R3', '{文件} 含疑似会话凭证（R3），已拒绝');
  for (const p of R4_PATTERNS) if (p.test(text)) return hit('R4', '{文件} 含源环境标识（R4），已拒绝');
  for (const p of R5_PATTERNS) if (p.test(text)) return hit('R5', '{文件} 含固定环境地址（R5），请改用占位符参数化');
  if (R6_PATTERN.test(text)) return hit('R6', '{文件} 含内嵌凭证的地址（R6），已拒绝');
  if (R7_PATTERN.test(text)) return hit('R7', '{文件} 含疑似凭证串（R7），请人工核对后移除');
  return null;
}

/** 深度掩码对象中指定键的字符串值（sha256/contentMd5 豁免；不改动原对象） */
function maskKeysDeep(obj: unknown, keys: Set<string>): unknown {
  if (Array.isArray(obj)) return obj.map(x => maskKeysDeep(x, keys));
  if (obj && typeof obj === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
      out[k] = keys.has(k) && typeof v === 'string' ? '***' : maskKeysDeep(v, keys);
    }
    return out;
  }
  return obj;
}

/** manifest.json 扫描：sha256/contentMd5 字段值豁免；provenance.sourceRef 的受信 Git 提交 SHA/掩码豁免；
 *  team.model.endpoint 与逐 Agent model.endpoint 的公网 https 模型服务定义豁免（R5）；
 *  mcps[].address 非占位符 → R5。 */
export function scanPackageManifestObject(manifest: Record<string, unknown>): SensitiveHit | null {
  const masked = maskKeysDeep(manifest, new Set(['sha256', 'contentMd5'])) as Record<string, unknown>;
  // provenance.sourceRef：仅允许 40 位 hex 提交 SHA 或 ≤128 掩码（schema 已限长）；40hex 豁免 R7
  const prov = masked.provenance as Record<string, unknown> | undefined;
  if (prov && typeof prov.sourceRef === 'string' && /^[0-9a-f]{40}$/.test(prov.sourceRef)) prov.sourceRef = '***';
  // 模型 endpoint 公网 https 定义豁免（可替换模型定义，非源环境地址）
  const team = masked.team as Record<string, unknown> | undefined;
  const maskModelEndpoint = (node: unknown): void => {
    const model = (node as Record<string, unknown> | undefined)?.model as Record<string, unknown> | undefined;
    if (model && typeof model.endpoint === 'string' && /^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\//i.test(model.endpoint)) {
      model.endpoint = '***';
    }
  };
  if (team) {
    maskModelEndpoint(team);
    maskModelEndpoint(team.leader);
    if (Array.isArray(team.workers)) team.workers.forEach(maskModelEndpoint);
    // mcps 地址占位符强校验（R5）
    if (Array.isArray(team.mcps)) {
      for (const m of team.mcps as Array<Record<string, unknown>>) {
        if (typeof m.address === 'string' && !isMcpAddressPlaceholder(m.address)) {
          return { rule: 'R5', message: 'manifest.json 含固定环境地址（R5），请改用占位符参数化' };
        }
      }
    }
  }
  return scanSensitiveText('manifest.json', JSON.stringify(masked));
}

/** 判断 skill zip 条目是否文本（按扩展名；二进制只做限额不扫内容） */
export function isTextEntry(name: string): boolean {
  return /\.(md|markdown|txt|json|ya?ml|mjs|cjs|js|ts|tsx|jsx|py|sh|bash|toml|ini|cfg|conf|csv|html|css|sql|gitignore|env\.example)$/i.test(name)
    || /(^|\/)(README|AGENTS|SKILL|LICENSE|Makefile|Dockerfile)(\.[^/]*)?$/i.test(name);
}

/** 对包内全部文本内容执行 R 扫描（manifest 走对象豁免口径）；返回首个命中 */
export function scanPackageContents(files: Array<{ name: string; data: Buffer }>): SensitiveHit | null {
  for (const f of files) {
    if (f.name === 'checksums.sha256') continue;   // 全文件豁免（R7）
    if (f.name === 'manifest.json') {
      let obj: Record<string, unknown>;
      try { obj = JSON.parse(f.data.toString('utf8')) as Record<string, unknown>; } catch { continue; }
      const hit = scanPackageManifestObject(obj);
      if (hit) return hit;
      continue;
    }
    if (f.name === 'README.md' || f.name === 'AGENTS.md') {
      const hit = scanSensitiveText(f.name, f.data.toString('utf8'));
      if (hit) return hit;
      continue;
    }
    // skill zip 内层文本条目在导入服务解压后逐个调用 scanSensitiveText（此处不重复解压）
  }
  return null;
}