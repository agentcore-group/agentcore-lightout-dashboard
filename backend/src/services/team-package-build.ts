import { AdapterError } from '../domain/ports';
import type { TeamTemplateManifest } from '../domain/team-template-manifest';
import {
  BUILTIN_MCP_NAMES, YUNXIAO_MCP_NAME, YUNXIAO_MCP_ADDRESS_TEMPLATE,
  SKILL_ZIP_MAX_ENTRIES, SKILL_ZIP_MAX_BYTES, MANIFEST_MAX_BYTES, TEAM_PACKAGE_FORMAT_VERSION,
  builtinMcpAddressTemplate, customMcpPlaceholder,
  parsePackageManifest, buildChecksums, sha256Hex, assertSkillZipContent,
  scanSensitiveText, scanPackageContents, isTextEntry,
  type TeamPackageManifest, type PackageSkillEntry, type PackageMcpProfile,
} from './team-package-rules';
import { readZip, buildZip } from './team-package-zip';

/**
 * REQ-2026-1693 团队模板包纯构建模块（设计 §2.4/§2.5/§2.7/§4.2）：
 * MCP 地址参数化 + 包组装（确定性 ZIP）+ README/AGENTS.md 生成 + 构建侧同规则敏感扫描。
 * 零 DB/config/网络依赖——导入导出服务与离线构建脚本（scripts/build-dev-team-package.mjs 经 dist 复用）共享。
 */

/* ==================== MCP 地址参数化（§4.2 第 5 步 / §4.3 共享） ==================== */

export interface ParameterizedMcps {
  mcps: TeamTemplateManifest['mcps'];
  profiles: PackageMcpProfile[];
  warnings: string[];
}

/** 地址参数化：builtin（名称∈约定集）→ {{HEIDENG_BASE_URL}}/<路由>/mcp；
 *  yunxiao-devops（名称或 /ai/mcp 地址语义）→ {{YUNXIAO_API_BASE}}/ai/mcp?toolsets=code-management；
 *  无法归类 → {{MCP_<NAME>_URL}} + warning（不静默丢弃）。已有包剖面优先沿用其模板。
 *  N6 约定边界注记：builtin/external 强制 authEnabled=true + authType=bearer 仅适用于 6 MCP 约定集
 *（黑灯单机栈 Bearer 安装令牌 / 云效官方托管 PAT）；约定外同名 MCP 若为 apiKey 形态会被改写，
 *  此类 MCP 应走 custom 通道（origin 缺省）保留原鉴权字段。 */
export function parameterizeMcps(
  mcps: TeamTemplateManifest['mcps'],
  existingProfiles?: PackageMcpProfile[],
): ParameterizedMcps {
  const out: TeamTemplateManifest['mcps'] = [];
  const profiles: PackageMcpProfile[] = [];
  const warnings: string[] = [];
  for (const m of mcps) {
    const prior = existingProfiles?.find(p => p.name === m.name);
    let origin: 'builtin' | 'external' | 'custom';
    let addressTemplate: string;
    if (prior) {
      origin = prior.origin;
      addressTemplate = prior.addressTemplate;
    } else if ((BUILTIN_MCP_NAMES as readonly string[]).includes(m.name)) {
      origin = 'builtin';
      addressTemplate = builtinMcpAddressTemplate(m.name);
    } else if (m.name === YUNXIAO_MCP_NAME || /\/ai\/mcp/.test(m.address)) {
      origin = 'external';
      addressTemplate = YUNXIAO_MCP_ADDRESS_TEMPLATE;
    } else {
      origin = 'custom';
      addressTemplate = customMcpPlaceholder(m.name);
      warnings.push(`MCP「${m.name}」无法参数化，已按自定义地址占位符 ${addressTemplate} 记录，导入后需人工填写`);
    }
    const protocol = m.protocol === 'SSE' || m.protocol === 'StreamableHTTP' ? m.protocol : 'StreamableHTTP';
    out.push({
      ...m,
      source: 'new',
      address: addressTemplate,
      protocol,
      ...(origin !== 'custom' ? { authEnabled: true, headerName: m.headerName || 'Authorization', authType: 'bearer' as const } : {}),
    });
    if (origin !== 'custom') {
      profiles.push({
        name: m.name, origin, addressTemplate, protocol,
        authHeaderName: m.headerName || 'Authorization',
        authSource: origin === 'builtin' ? 'install-token' : 'platform-credential',
        description: m.description || '',
        bindTo: m.bindTo,
      });
    }
  }
  return { mcps: out, profiles, warnings };
}

/* ==================== 包组装（确定性构建 + 构建侧同规则扫描） ==================== */

export interface PackageProvenance { kind: 'ac-readback' | 'trusted-git' | 'uploaded-original'; sourceRef: string; builtAt: string; builder: string }

export interface AssembleInput {
  packageName: string;
  packageVersion: string;
  team: TeamTemplateManifest;             // region/workspaceId 已剥离
  skillZips: Array<{ name: string; version: string; data: Buffer; contentMd5: string | null; bindTo: string[] }>;
  mcps: TeamTemplateManifest['mcps'];
  profiles: PackageMcpProfile[];
  provenance: PackageProvenance;
}

/** 组装完整包：manifest + checksums + README + AGENTS.md + skill zips → 确定性 ZIP。
 *  构建侧跑同一套 R 扫描（构建即合规）；任一 Skill 实物缺失由调用方先行 422，不产半截包。 */
export function assemblePackage(input: AssembleInput): { zip: Buffer; fileName: string; manifest: TeamPackageManifest } {
  const skillPackages: PackageSkillEntry[] = input.skillZips.map(s => ({
    name: s.name, version: s.version,
    fileName: `skills/${s.name}-${s.version}.zip`,
    sha256: sha256Hex(s.data), sizeBytes: s.data.length,
    contentMd5: s.contentMd5, bindTo: s.bindTo,
  }));
  const team: TeamTemplateManifest = {
    ...input.team,
    region: undefined, workspaceId: undefined,
    skills: input.skillZips.map(s => ({
      source: 'upload' as const, name: s.name,
      fileName: `skills/${s.name}-${s.version}.zip`,
      targetVersion: s.version,
      zipAsset: { sha256: sha256Hex(s.data), sizeBytes: s.data.length },
      bindTo: s.bindTo,
    })),
    mcps: input.mcps,
  };
  const manifestObj = {
    packageFormat: 'heideng-team-package',
    packageFormatVersion: TEAM_PACKAGE_FORMAT_VERSION,
    packageVersion: input.packageVersion,
    packageName: input.packageName,
    teamManifestSchemaVersion: 1,
    team,
    skillPackages,
    mcpProfiles: input.profiles,
    provenance: input.provenance,
    compatibility: { minReaderFormatVersion: 1, downgradePolicy: 'reject-newer-ignore-additive' },
  };
  const pkg = parsePackageManifest(manifestObj);

  const files: Array<{ name: string; data: Buffer }> = [
    { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifestObj, null, 2) + '\n', 'utf8') },
    { name: 'README.md', data: Buffer.from(renderPackageReadme(pkg), 'utf8') },
    { name: 'AGENTS.md', data: Buffer.from(renderPackageAgentsMd(pkg), 'utf8') },
    ...input.skillZips.map(s => ({ name: `skills/${s.name}-${s.version}.zip`, data: s.data })),
  ];

  // 构建侧敏感扫描（与导入同规则）：外层文本 + skill zip 内层文本
  const hit = scanPackageContents(files);
  if (hit) throw new AdapterError(hit.message);
  for (const s of input.skillZips) {
    const inner = readZip(s.data, { maxEntries: SKILL_ZIP_MAX_ENTRIES, maxEntryBytes: () => SKILL_ZIP_MAX_BYTES, maxTotalBytes: SKILL_ZIP_MAX_BYTES });
    assertSkillZipContent(inner, s.name, s.version);
    for (const e of inner) {
      if (isTextEntry(e.name) && e.data.length <= MANIFEST_MAX_BYTES) {
        const h = scanSensitiveText(`skills/${s.name}-${s.version}.zip:${e.name}`, e.data.toString('utf8'));
        if (h) throw new AdapterError(h.message);
      }
    }
  }

  const checksums = buildChecksums(files);
  const zip = buildZip([...files, { name: 'checksums.sha256', data: Buffer.from(checksums, 'utf8') }]);
  return { zip, fileName: `${input.packageName}-${input.packageVersion}.zip`, manifest: pkg };
}

/* ==================== README / AGENTS.md 生成（§2.4/§2.5 内容约定，中文） ==================== */

function renderPackageReadme(pkg: TeamPackageManifest): string {
  const t = pkg.team;
  const agents = [{ ...t.leader, role: 'LEADER' }, ...t.workers.map(w => ({ ...w, role: 'WORKER' }))];
  const modelOf = (a: { model?: TeamTemplateManifest['model'] }): string => (a.model ?? t.model).modelName;
  const provText = pkg.provenance.kind === 'ac-readback'
    ? '源 AC 只读回读导出（ac-readback）'
    : pkg.provenance.kind === 'trusted-git'
      ? '受信 Git 版本构建（trusted-git）——与源团队实物的等价性未验证，导入后请按需核对'
      : '受信原包上传构建（uploaded-original）';
  const lines: string[] = [
    `# ${pkg.packageName} ${pkg.packageVersion} —— 黑灯团队离线模板包`,
    '',
    '## 1. 包信息',
    `- 包名/版本：${pkg.packageName} ${pkg.packageVersion}`,
    `- 包格式版本：${pkg.packageFormatVersion}（读取方支持最高版本 ${TEAM_PACKAGE_FORMAT_VERSION}；更高版本拒绝导入）`,
    `- 构建时间（UTC）：${pkg.provenance.builtAt}`,
    `- 构建器：${pkg.provenance.builder}`,
    '',
    '## 2. 来源声明（脱敏）',
    `- 来源：${provText}；溯源标识：${pkg.provenance.sourceRef || '（无）'}`,
    '- 源配置以源 AC 只读回读或受信原包为唯一事实源；需求矩阵仅作比对期望值。',
    '',
    '## 3. 角色表（默认模型可在创建向导中替换）',
    '| 角色 | 定位 | 默认模型（可替换） | 规格 | 弹性（min–max） |',
    '| --- | --- | --- | --- | --- |',
    ...agents.map(a => `| ${a.name} | ${a.role} | ${modelOf(a)} | ${a.spec} | ${a.hpa.minSandboxCount}–${a.hpa.maxSandboxCount} |`),
    '',
    '## 4. Skill 清单（sha256 前 12 位展示，全文见 checksums.sha256）',
    '| Skill | 版本 | sha256（前 12 位） | 绑定角色 |',
    '| --- | --- | --- | --- |',
    ...pkg.skillPackages.map(s => `| ${s.name} | ${s.version} | ${s.sha256.slice(0, 12)} | ${s.bindTo.join('、')} |`),
    '',
    '## 5. MCP 清单（地址一律占位符，由向导/provision 参数化）',
    '| MCP | 来源 | 地址占位符 | 鉴权来源 | 绑定角色 |',
    '| --- | --- | --- | --- | --- |',
    ...t.mcps.map(m => {
      const p = pkg.mcpProfiles.find(x => x.name === m.name);
      const origin = p ? (p.origin === 'builtin' ? '内置（黑灯单机栈）' : '外部（云效官方托管）') : '自定义（需人工填地址）';
      const auth = p ? (p.authSource === 'install-token' ? '安装令牌（自动）' : '平台云效凭证（复用）') : '人工';
      return `| ${m.name} | ${origin} | ${m.address} | ${auth} | ${m.bindTo.join('、')} |`;
    }),
    '',
    '外部服务说明：yunxiao-devops 为云效官方托管 MCP，需目标项目已配置云效实例凭证（复用已配置项，无需复制密码）。',
    '',
    '## 6. 凭证需求清单（只列名称与来源，绝不列值）',
    '- 模型 API Key（新建连接时填写；复用已有连接免填）',
    `- 管理员/成员初始密码（${[t.admin.userName, ...t.members.map(m => m.userName)].join('、')}；仅创建时一次性填写）`,
    '- 内置 MCP 安装令牌（安装编排自动登记，无需客户复制）',
    '- 云效 PAT（平台凭证复用）',
    ...t.credentials.map(c => `- 凭证「${c.name}」（创建时填写值）`),
    '',
    '## 7. 导入与创建步骤',
    '1. Agent 管理 → 团队模板 → 导入 ZIP 包（管理员）；',
    '2. 创建向导选择该模板 → 选目标地域/Workspace、团队名、管理员及成员、模型映射（可替换）、客户可达黑灯 HTTPS 地址；',
    '3. 预检（权限/配额/模型/网络/TLS/依赖/重名）→ 一次确认创建并绑定当前项目；',
    '4. 进度弹窗查看步骤；创建后自动回读比对（角色/模型/Skill/MCP 逐项绑定）。',
    '',
    '## 8. 预置说明',
    'install 阶段仅预置模板（写入模板库种子），不创建任何云资源、不需云 AK/SK；登录后即可在模板库看到并选用。',
    '',
    '## 9. 安全声明',
    '包内零密钥、零源环境坐标（region/workspaceId/团队 ID/固定地址一律占位符或不携带）；',
    '导入校验：结构白名单、路径穿越拒绝、解压限额、逐文件 SHA256、版本兼容、SKILL.md 三方一致、敏感信息扫描（R1–R7）。',
    '',
    '## 10. 已知限制与未验证项',
    ...(pkg.provenance.kind === 'trusted-git'
      ? ['- 素材来自受信 Git 副本，与源团队实物等价性未验证（须源 AC 回读摘要比对确认）。']
      : pkg.provenance.kind === 'uploaded-original'
        ? ['- 素材来自上传原包，来源说明见构建报告。']
        : ['- 素材经源 AC 只读回读，内容摘要（contentMd5）已交叉核对。']),
    '- 创建后验证中的真实派单样例需授权隔离环境，未授权时该项标注「未验证」。',
    '',
  ];
  return lines.join('\n');
}

function renderPackageAgentsMd(pkg: TeamPackageManifest): string {
  const t = pkg.team;
  const agents = [t.leader, ...t.workers];
  return [
    `# ${pkg.packageName} 团队协作契约（包内 AGENTS.md）`,
    '',
    '定位：目标仓库根 AGENTS.md 仍是工程规范唯一事实源；本文件只承载团队协作契约，不复制目标仓库规范全文，不与其冲突。',
    '',
    '## 基线与分支',
    '- 基线分支 main（唯一基线）；一需求一分支 feat/REQ-xxxx，所有产出提同一需求分支。',
    '- 禁止直推 main；合并由 TL 按授权评审执行。',
    '',
    '## 设计先行',
    '- 大需求先产出 docs/design/YYYY-MM-DD-<topic>.md（背景/方案/契约/验证），经 TL 评审通过后方可编码。',
    '',
    '## 角色指派域',
    '| 角色 | 定位 |',
    '| --- | --- |',
    `| ${t.leader.name} | LEADER：分析拆解、任务编排、设计/代码评审、main 守门与最终验收 |`,
    ...t.workers.map(w => `| ${w.name} | WORKER：按 TL 指派域执行子任务并提交结果 |`),
    '',
    '## 密钥红线',
    '- 不打印/回显/提交任何密钥、令牌、口令；任务结果与日志不含凭证值。',
    '- 源环境 ID、会话、固定地址不进入包/日志/前端。',
    '',
    '## 纳管契约',
    '- 最终交付报告末尾附语言标记 `heideng-resources` 的围栏 JSON，列出本需求新建的资源 id，供 dashboard 验收纳入归属项目。',
    '- 条款全文由 dashboard injectTeamContract 在导入/绑定时注入（按 MARKER 幂等跳过），包内只说明不重复注入。',
    '',
    '## 占位符约定',
    '- `{{HEIDENG_BASE_URL}}`：客户可达黑灯 HTTPS 地址（向导填写，https 强制）。',
    '- `{{YUNXIAO_API_BASE}}`：项目云效实例 API 基地址（复用已配置凭证）。',
    '- `{{MCP_<NAME>_URL}}`：自定义 MCP 地址（人工填写）。',
    '- 禁止在包/提示词/日志中写死具体环境地址。',
    '',
    `角色清单：${agents.map(a => a.name).join('、')}。`,
    '',
  ].join('\n');
}

