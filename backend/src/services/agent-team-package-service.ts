import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { exec, query, queryOne, withTx } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  collectTeamExport, getTemplate, teamTemplateManifest, templateNameBody,
  type TemplateDetailDto, type TeamTemplateManifest,
} from './agent-team-template-service';
import {
  PACKAGE_MAX_BYTES, PACKAGE_MAX_ENTRIES, PACKAGE_TOTAL_INFLATED_MAX, PACKAGE_ROOT_FILES,
  SKILL_ENTRY_PATTERN, SKILL_ZIP_MAX_ENTRIES, SKILL_ZIP_MAX_BYTES,
  MANIFEST_MAX_BYTES, DOC_MAX_BYTES, CHECKSUMS_MAX_BYTES,
  parsePackageManifest, assertPackageVersionCompatible, parseChecksums,
  sha256Hex, assertSkillZipContent, scanSensitiveText, scanPackageContents, isTextEntry,
  type TeamPackageManifest, type PackageMcpProfile,
} from './team-package-rules';
import { readZip } from './team-package-zip';
import { assemblePackage, parameterizeMcps, type AssembleInput, type PackageProvenance } from './team-package-build';
import { downloadSkillVersionViaOss, getSkillDetail, type AgentcoreAdminCtx } from '../adapters/agentcore-admin';

/**
 * REQ-2026-1693 团队模板包导入/导出/预置（设计 docs/design/2026-12-22-req-2026-1693-dev-team-offline-zip.md §2/§3/§4）：
 * - 导入：P0-P8 校验流水线（结构/路径/限额/SHA256/版本兼容/内层 SKILL.md/敏感扫描），任一失败整体拒绝，
 *   事务落库（模板 + 资产），零半截数据；错误中文 detail（AdapterError→422）。
 * - 导出：模板→包（DB 资产重建）与运行团队→完整包（路径 C 升级：Skill 实物经 DownloadSkillVersionViaOss
 *   即时下载校验，临时 URL 仅内存流转，禁止存储/输出）；缺实物整体 422 点名，不产半截包。
 * - 预置：install 阶段仅写入 dev-team 预置模板种子（离线、零云调用）；素材缺失显式告警跳过，不假成功。
 * 日志纪律：只记录模板 id/name、文件数、结果码、耗时；不记录包内容、命中原文、临时 OSS 链接。
 */

/* ==================== 导入（P0-P8） ==================== */

export interface ImportPackageOptions {
  name?: string;
  description?: string;
  overwrite?: boolean;
  user: { id: number | null; role: string };
}

/** 外层逐条目解压上限（S5） */
function outerEntryCap(name: string): number {
  if (name === 'manifest.json') return MANIFEST_MAX_BYTES;
  if (name === 'README.md' || name === 'AGENTS.md') return DOC_MAX_BYTES;
  if (name === 'checksums.sha256') return CHECKSUMS_MAX_BYTES;
  return SKILL_ZIP_MAX_BYTES;
}

function md5Hex(data: Buffer): string {
  return createHash('md5').update(data).digest('hex');
}

/** 错误原因脱敏：剔除可能混入的 URL/长凭证串（临时 OSS 链接零输出） */
function sanitizeReason(msg: string): string {
  return msg.replace(/https?:\/\/\S+/g, '[地址已脱敏]').replace(/[A-Za-z0-9_-]{40,}/g, '[串已脱敏]').slice(0, 200);
}

/** 包级导入：buf 为 base64 解码后的包字节。任一校验失败整体拒绝（不落半截模板/资产）。 */
export async function importPackageBuffer(buf: Buffer, opts: ImportPackageOptions): Promise<{ template: TemplateDetailDto; warnings: string[] }> {
  const started = Date.now();
  const warnings: string[] = [];

  // P0 大小门（admin/zod 门在路由层）
  if (buf.length > PACKAGE_MAX_BYTES) throw new AdapterError('模板包过大（上限 32MB）');

  // P1 外层 ZIP 结构 + P3 解压限额（流式按实际写出字节计数）
  const entries = readZip(buf, {
    maxEntries: PACKAGE_MAX_ENTRIES,
    maxEntryBytes: outerEntryCap,
    maxTotalBytes: PACKAGE_TOTAL_INFLATED_MAX,
  });
  const byName = new Map(entries.map(e => [e.name, e.data]));

  // P2 条目白名单与路径安全（路径穿越已在 readZip 内拒绝）
  const names = entries.map(e => e.name);
  for (const root of PACKAGE_ROOT_FILES) {
    if (!byName.has(root)) throw new AdapterError(`模板包结构不完整：缺少 ${root}`);
  }
  const skillEntryNames = names.filter(n => n.startsWith('skills/'));
  if (!skillEntryNames.length) throw new AdapterError('模板包结构不完整：缺少 skills/ 实物包');
  for (const n of names) {
    if ((PACKAGE_ROOT_FILES as readonly string[]).includes(n)) continue;
    if (!SKILL_ENTRY_PATTERN.test(n)) throw new AdapterError(`模板包含未知文件：${n}`);
  }

  // P4 checksums 逐文件 SHA256（行集合与白名单除自身完全一致）
  const expected = parseChecksums(byName.get('checksums.sha256')!.toString('utf8'));
  const fileNames = names.filter(n => n !== 'checksums.sha256');
  for (const n of fileNames) {
    if (!expected.has(n)) throw new AdapterError(`模板包结构不完整：缺少 ${n} 的校验行`);
  }
  for (const n of expected.keys()) {
    if (!byName.has(n)) throw new AdapterError(`模板包含未知文件：${n}`);
  }
  for (const n of fileNames) {
    if (sha256Hex(byName.get(n)!) !== expected.get(n)) {
      throw new AdapterError(`文件 ${n} 的 SHA256 校验不符，包可能已被篡改`);
    }
  }

  // P5 manifest zod + 版本兼容（V1/V2/V6 + 双锚/一致性 superRefine）
  let manifestRaw: Record<string, unknown>;
  try {
    manifestRaw = JSON.parse(byName.get('manifest.json')!.toString('utf8')) as Record<string, unknown>;
  } catch {
    throw new AdapterError('不是有效的黑灯团队模板包（manifest.json 非法 JSON）');
  }
  assertPackageVersionCompatible(manifestRaw);
  const pkg = parsePackageManifest(manifestRaw);

  // skillPackages ↔ 实际 skills/ 条目集合精确一致（V3）
  const declared = pkg.skillPackages.map(s => s.fileName).sort();
  const actual = [...skillEntryNames].sort();
  for (const d of declared) if (!byName.has(d)) throw new AdapterError(`模板包结构不完整：缺少 ${d}`);
  for (const a of actual) if (!declared.includes(a)) throw new AdapterError(`模板包含未知文件：${a}`);
  // 三锚一致（checksums / manifest.skillPackages / team.skills.zipAsset；后两者已在 superRefine 校验）
  for (const p of pkg.skillPackages) {
    if (expected.get(p.fileName) !== p.sha256) {
      throw new AdapterError(`文件 ${p.fileName} 的 SHA256 校验不符，包可能已被篡改`);
    }
  }

  // P6 skill zip 逐个内层校验（结构/限额/SKILL.md/三方一致）
  const innerTexts: Array<{ label: string; text: string }> = [];
  for (const p of pkg.skillPackages) {
    const zip = byName.get(p.fileName)!;
    if (zip.length !== p.sizeBytes) throw new AdapterError(`文件 ${p.fileName} 的大小与清单不符，包可能已被篡改`);
    const inner = readZip(zip, {
      maxEntries: SKILL_ZIP_MAX_ENTRIES,
      maxEntryBytes: () => SKILL_ZIP_MAX_BYTES,
      maxTotalBytes: SKILL_ZIP_MAX_BYTES,
    });
    assertSkillZipContent(inner, p.name, p.version);
    for (const e of inner) {
      if (isTextEntry(e.name) && e.data.length <= MANIFEST_MAX_BYTES) {
        innerTexts.push({ label: `${p.fileName}:${e.name}`, text: e.data.toString('utf8') });
      }
    }
  }

  // P7 敏感信息扫描（SHA256 与结构全部通过之后；命中只报类别+路径）
  const outerHit = scanPackageContents(entries);
  if (outerHit) throw new AdapterError(outerHit.message);
  for (const t of innerTexts) {
    const hit = scanSensitiveText(t.label, t.text);
    if (hit) throw new AdapterError(hit.message);
  }

  // P8 落库（事务：模板 + 资产；失败整体回滚）
  const name = opts.name ?? `${pkg.packageName}-${pkg.packageVersion}`;
  templateNameBody.shape.name.parse(name);
  const description = opts.description ?? '';
  const storedManifest = { ...pkg.team, packageProfiles: buildPackageProfiles(pkg) };

  const existing = await queryOne<{ id: string }>('SELECT id FROM agent_team_template WHERE name = $1', [name]);
  if (existing && !opts.overwrite) throw new AdapterError('模板名已存在，请换名或由管理员覆盖');
  if (existing && opts.overwrite && opts.user.role !== 'admin') throw new AdapterError('仅管理员可覆盖已有模板');

  let templateId: number;
  try {
    templateId = await withTx(async tx => {
      let id: number;
      if (existing) {
        const row = await tx.queryOne<{ id: string }>(
          `UPDATE agent_team_template SET description = $1, manifest = $2::jsonb, updated_at = NOW()
           WHERE id = $3 RETURNING id`,
          [description, JSON.stringify(storedManifest), Number(existing.id)],
        );
        if (!row) throw new AdapterError('模板保存失败（响应缺行），请重试');
        id = Number(row.id);
        await tx.exec('DELETE FROM agent_team_template_asset WHERE template_id = $1', [id]);
      } else {
        const row = await tx.queryOne<{ id: string }>(
          `INSERT INTO agent_team_template
             (name, description, schema_version, manifest, source_project_id, source_team_id, source_provision_id, created_by, created_at, updated_at)
           VALUES ($1,$2,$3,$4::jsonb,NULL,NULL,NULL,$5,NOW(),NOW()) RETURNING id`,
          [name, description, 1, JSON.stringify(storedManifest), opts.user.id],
        );
        if (!row) throw new AdapterError('模板保存失败（响应缺行），请重试');
        id = Number(row.id);
      }
      for (const p of pkg.skillPackages) {
        await tx.exec(
          `INSERT INTO agent_team_template_asset (template_id, kind, name, sha256, size_bytes, data, created_at, updated_at)
           VALUES ($1,'skill_zip',$2,$3,$4,$5,NOW(),NOW())`,
          [id, p.name, p.sha256, p.sizeBytes, byName.get(p.fileName)!],
        );
      }
      return id;
    });
  } catch (e) {
    if ((e as { code?: string }).code === '23505') throw new AdapterError('模板名已存在，请换名或由管理员覆盖');
    throw e;
  }

  // 日志纪律：只记 id/name/文件数/结果/耗时，不记包内容
  console.log(`[team-package] 导入成功 id=${templateId} name=${name} files=${entries.length} elapsedMs=${Date.now() - started}`);
  return { template: await getTemplate(templateId), warnings };
}

/** 落库 additive 键 packageProfiles（既有 v1 消费方经 zod strip 忽略，零影响） */
function buildPackageProfiles(pkg: TeamPackageManifest): Record<string, unknown> {
  return {
    packageFormatVersion: pkg.packageFormatVersion,
    packageVersion: pkg.packageVersion,
    packageName: pkg.packageName,
    skillPackages: pkg.skillPackages,
    mcpProfiles: pkg.mcpProfiles,
    provenance: pkg.provenance,
    compatibility: pkg.compatibility,
  };
}

/* ==================== 导出：模板 → 包（§4.3） ==================== */

export async function exportPackageFromTemplate(id: number): Promise<{ zip: Buffer; fileName: string; warnings: string[] }> {
  const detail = await getTemplate(id);   // 既有门：不存在/schema 过新/manifest 形状
  const row = await queryOne<{ manifest: Record<string, unknown> }>('SELECT manifest FROM agent_team_template WHERE id = $1', [id]);
  const raw = row?.manifest ?? {};
  const profilesRaw = (raw.packageProfiles && typeof raw.packageProfiles === 'object' ? raw.packageProfiles : null) as Record<string, unknown> | null;
  const warnings: string[] = [];

  const team = detail.manifest;
  if (!team.skills.length) throw new AdapterError('该模板不含 Skill 实物，无法导出完整模板包');
  for (const s of team.skills) {
    if (s.source !== 'upload' || !s.zipAsset) {
      throw new AdapterError(`Skill「${s.name}」实物不可得（模板未含 zip 资产），无法导出完整模板包；请补齐素材后重试`);
    }
  }
  const assets = await query<{ name: string; sha256: string; size_bytes: number; data: Buffer }>(
    `SELECT name, sha256, size_bytes, data FROM agent_team_template_asset WHERE template_id = $1 AND kind = 'skill_zip'`, [id]);
  const assetMap = new Map(assets.map(a => [a.name, a]));
  const skillZips: AssembleInput['skillZips'] = [];
  for (const s of team.skills) {
    const a = assetMap.get(s.name);
    if (!a) throw new AdapterError(`Skill「${s.name}」实物不可得（资产行缺失），无法导出完整模板包；请补齐素材后重试`);
    if (sha256Hex(a.data) !== s.zipAsset!.sha256 || a.data.length !== s.zipAsset!.sizeBytes) {
      throw new AdapterError('模板资产校验不符，请重新导入');
    }
    const priorSkills = profilesRaw && Array.isArray(profilesRaw.skillPackages)
      ? (profilesRaw.skillPackages as Array<Record<string, unknown>>).find(x => x.name === s.name) : undefined;
    skillZips.push({
      name: s.name, version: s.targetVersion ?? '1.0.0', data: a.data,
      contentMd5: typeof priorSkills?.contentMd5 === 'string' ? priorSkills.contentMd5 : null,
      bindTo: s.bindTo,
    });
  }

  const priorProfiles = profilesRaw && Array.isArray(profilesRaw.mcpProfiles)
    ? (profilesRaw.mcpProfiles as PackageMcpProfile[]) : undefined;
  const param = parameterizeMcps(team.mcps, priorProfiles);
  warnings.push(...param.warnings);

  let provenance: PackageProvenance;
  if (profilesRaw?.provenance && typeof profilesRaw.provenance === 'object') {
    const p = profilesRaw.provenance as Record<string, unknown>;
    provenance = {
      kind: (p.kind === 'ac-readback' || p.kind === 'uploaded-original' ? p.kind : 'trusted-git'),
      sourceRef: String(p.sourceRef ?? ''),
      builtAt: new Date().toISOString(),
      builder: 'agent-team-package-service@1',
    };
  } else {
    provenance = {
      kind: 'trusted-git',
      sourceRef: sha256Hex(Buffer.from(String(id))).slice(0, 12),
      builtAt: new Date().toISOString(),
      builder: 'agent-team-package-service@1',
    };
    warnings.push('该模板由创建另存/回读生成，包溯源为平台模板');
  }

  const { zip, fileName } = assemblePackage({
    packageName: typeof profilesRaw?.packageName === 'string' ? profilesRaw.packageName : 'team-template',
    packageVersion: typeof profilesRaw?.packageVersion === 'string' ? profilesRaw.packageVersion : '1.0.0',
    team, skillZips, mcps: param.mcps, profiles: param.profiles, provenance,
  });
  console.log(`[team-package] 导出成功 id=${id} files=${skillZips.length + 4}`);
  return { zip, fileName, warnings };
}

/* ==================== 导出：运行团队 → 完整包（§4.2，路径 C 升级） ==================== */

/** 下载单个 Skill 实物：GetSkillDetail 取已发布版本 + contentMd5 → DownloadSkillVersionViaOss 临时地址
 *  → 即时 fetch（≤30MB，60s）→ sha256/md5 双核对 → 内层校验。URL 与字节仅内存流转。 */
async function downloadSkillArtifact(
  rt: AgentcoreAdminCtx, name: string,
): Promise<{ version: string; data: Buffer; contentMd5: string | null }> {
  const detail = await getSkillDetail(rt, name);
  const labels = (detail.labels && typeof detail.labels === 'object' ? detail.labels : {}) as Record<string, unknown>;
  const version = String(labels.latest ?? '');
  if (!version || version === 'HEAD') throw new Error('无已发布版本');
  const versions = (Array.isArray(detail.versions) ? detail.versions : []) as Array<Record<string, unknown>>;
  const vEntry = versions.find(v => String(v.version ?? '') === version);
  const contentMd5 = typeof vEntry?.contentMd5 === 'string' && vEntry.contentMd5 ? vEntry.contentMd5 : null;

  const url = await downloadSkillVersionViaOss(rt, name, version);
  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(60000) });
  } catch (e) {
    throw new Error('下载失败（' + sanitizeReason((e as Error).message || '网络错误') + '）');
  }
  if (!res.ok) throw new Error('下载被拒（HTTP ' + res.status + '）');
  const data = Buffer.from(await res.arrayBuffer());
  if (data.length > SKILL_ZIP_MAX_BYTES) throw new Error('实物超过 30MB 上限');
  if (contentMd5 && md5Hex(data) !== contentMd5) {
    throw new AdapterError(`Skill「${name}」下载内容与平台摘要不符`);
  }
  const inner = readZip(data, { maxEntries: SKILL_ZIP_MAX_ENTRIES, maxEntryBytes: () => SKILL_ZIP_MAX_BYTES, maxTotalBytes: SKILL_ZIP_MAX_BYTES });
  assertSkillZipContent(inner, name, version);
  return { version, data, contentMd5 };
}

export async function exportTeamPackage(
  projectId: number, teamId: string, _body: { name?: string },
): Promise<{ zip: Buffer; fileName: string; warnings: string[] }> {
  // 既有 422 门全部保留（collectTeamExport 与 export-template 同一回读矩阵）
  const { manifest, warnings, rt } = await collectTeamExport(projectId, teamId);

  // Skill 实物下载（替代 zipAsset:null 降级）：任一失败整体 422 点名，不产半截包
  const skillZips: AssembleInput['skillZips'] = [];
  for (const s of manifest.skills) {
    try {
      const art = await downloadSkillArtifact(rt, s.name);
      skillZips.push({ name: s.name, version: art.version, data: art.data, contentMd5: art.contentMd5, bindTo: s.bindTo });
    } catch (e) {
      if (e instanceof AdapterError) throw e;
      throw new AdapterError(`Skill「${s.name}」实物不可得（${sanitizeReason((e as Error).message)}），无法导出完整模板包；请补齐素材后重试`);
    }
  }
  if (!skillZips.length) {
    throw new AdapterError('该团队未绑定任何 Skill，无法导出完整模板包（包格式要求至少 1 个 Skill 实物）');
  }

  const param = parameterizeMcps(manifest.mcps);
  warnings.push(...param.warnings);

  const { zip, fileName } = assemblePackage({
    packageName: manifest.teamName,
    packageVersion: '1.0.0',
    team: manifest,
    skillZips,
    mcps: param.mcps,
    profiles: param.profiles,
    provenance: {
      kind: 'ac-readback',
      sourceRef: sha256Hex(Buffer.from(teamId)).slice(0, 12),
      builtAt: new Date().toISOString(),
      builder: 'agent-team-package-service@1',
    },
  });
  console.log(`[team-package] 团队包导出成功 project=${projectId} skills=${skillZips.length}`);
  return { zip, fileName, warnings };
}

/* ==================== install 预置（§4.4，路径 A：零云调用） ==================== */

export const PRESET_PACKAGE_NAME = 'dev-team-1.0.0';
/** 预置包随仓库分发：backend/presets/dev-team-1.0.0.zip（构建脚本产物提交入库；包零密钥） */
export const PRESET_PACKAGE_PATH = resolve(__dirname, '../../presets/dev-team-1.0.0.zip');

/** 启动预置：同名模板缺失 → 走与导入同一校验流水线（离线、零云调用）落库；存在 → 零触碰
 *（含 admin 覆盖后的版本不被重启回滚）。素材缺失 → 显式告警跳过（不假成功，缺口见交付报告）。 */
export async function ensurePresetDevTeamTemplate(): Promise<{ status: 'seeded' | 'exists' | 'missing-material' }> {
  if (!existsSync(PRESET_PACKAGE_PATH)) {
    console.warn('[team-package] dev-team 预置包素材缺失（backend/presets/dev-team-1.0.0.zip 不存在），跳过预置；请补齐源素材后构建入库');
    return { status: 'missing-material' };
  }
  const existing = await queryOne<{ id: string }>('SELECT id FROM agent_team_template WHERE name = $1', [PRESET_PACKAGE_NAME]);
  if (existing) return { status: 'exists' };
  const buf = readFileSync(PRESET_PACKAGE_PATH);
  await importPackageBuffer(buf, { name: PRESET_PACKAGE_NAME, description: 'Dev Team 离线预置模板（install 阶段种子，零云资源）', user: { id: null, role: 'admin' } });
  return { status: 'seeded' };
}