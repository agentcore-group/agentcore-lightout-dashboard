import { query, queryOne, exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { sha256Hex, parseCentralDirectory } from './design-system-zip';
import { loadManifestForDispatch, loadManifestItems } from './design-asset-service';
import { loadVersionForDispatch } from './design-system-service';
import { addRequirementEvent, requirementEditLock, findRequirement } from './requirement-service';
import { advanceProject } from './queue-advance';
import { resolveBoundTaskContext, type TeamSendContext } from './agent-team-service';
import { listTaskFiles, readTaskFile, type TeamTaskEvent, type TeamTaskResult } from '../adapters/agentteams-task';
import {
  PARSER_VERSION, PARSE_TIMEOUT_MS, DigestParseError, parseDesignDigest, buildDigestFiles,
  canonicalDigestJson, type DigestResult, type DigestSources, type DigestInputFile, type DigestAnnotation,
} from './design-digest-parse';
import {
  DIGEST_RECEIPT_DIR, digestEntriesFromEvents, parseDigestReceipt, parseDigestReadFromText,
  type DigestReadReceipt,
} from './design-digest-receipt';
import type { UserDto } from './user-service';

/** 404 语义错误（Fastify 4xx statusCode 透传通道，先例 design-system-service notFound）：不泄露跨需求存在性 */
function notFound(msg: string): Error {
  return Object.assign(new Error(msg), { statusCode: 404 });
}

/**
 * 设计摘要服务层（REQ-2026-1514 / DTC-03，设计 §6.3/§8）。
 * 解析状态机（入队触发/等待/部分成功/失败人工出口）、不可变版本（指纹去重）、
 * 成员级回执采集（文件主通道 + TL 事件 + 结果兜底）、详情 DTO、派发产物确定性重建。
 * 与 requirement-queue-service 的双向 import 沿用 requirement-dependency-service 先例
 * （函数级运行期调用，CJS 提升安全）；DTC-01/02 语义零触碰。
 */

/* ---------------- 行形态 ---------------- */

interface VersionRow {
  id: number; requirement_id: number; project_id: number; version: number;
  input_fingerprint: string; parser_version: string;
  asset_manifest_id: number | null; design_system_version_id: number | null;
  entry_path: string | null; status: string; summary: string;
  result: DigestResult; sources: DigestSources;
  files: Array<{ path: string; size: number; sha256: string }>;
  warning_count: number; created_by: string; created_at: string;
}

interface ReadRow {
  id: number; requirement_id: number; project_id: number; task_id: string;
  member_id: string; member_name: string; role: string; sub_task_id: string | null;
  digest_version_id: number | null; status: string;
  sha256_expected: string; sha256_actual: string | null; sha256_match: boolean | null;
  files: DigestReadReceipt['files'] | null;
  read_at: string | null; reason: string | null; evidence: string | null;
  source: string; source_meta: { fileRef?: string; lastModified?: string; size?: number };
  created_at: string; updated_at: string;
}

/** 无队列条目时的后台解析在途标记（内存态，重启丢失回落最近事件态——观测缓存同取舍） */
const parsingWithoutEntry = new Set<number>();

/* ---------------- 期望收件与角色映射（D8/S1，团队快照权威） ---------------- */

export interface ExpectedRecipient { memberId: string; memberName: string; role: 'tl' | 'design' | 'frontend' | 'qa' }

const ROLE_MAP: Record<string, ExpectedRecipient['role']> = {
  '领队': 'tl', '设计师': 'design', '前端开发': 'frontend', '测试': 'qa',
};

/** DEF-1514-02：期望收件四角色恒定（验收 3「缺席角色标未验证」可观察）——
 *  无成员的角色在 DTO 出 unassigned 占位行（memberId/memberName=null，设计 §6.2 示例对齐）。
 *  占位行仅 DTO 派生不落库（member_id 为回执唯一键成分，null 不可持久化）；
 *  expectedRecipients 保持真实成员权威（采集/指派快照/白名单校验语义不变）。 */
const DIGEST_ROLES: ReadonlyArray<ExpectedRecipient['role']> = ['tl', 'design', 'frontend', 'qa'];

export function localpartOf(userId: string): string {
  return String(userId).replace(/^@/, '').split(':')[0];
}

/** 期望收件 = TL（LEADER 强信号）+ 岗位角色匹配成员（设计师/前端开发/测试） */
export function expectedRecipients(team: TeamSendContext | null): ExpectedRecipient[] {
  if (!team) return [];
  const out: ExpectedRecipient[] = [];
  const seen = new Set<string>();
  for (const a of team.members.agents || []) {
    const memberId = localpartOf(a.agentId);
    if (seen.has(memberId)) continue;
    const role = a.teamRole === 'LEADER' ? 'tl' : ROLE_MAP[a.role ?? ''];
    if (!role) continue;
    seen.add(memberId);
    out.push({ memberId, memberName: a.name, role });
  }
  return out;
}

/* ---------------- 输入指纹与版本（D2：不可变 + 去重） ---------------- */

function inputFingerprint(manifestId: number | null, dsVersionId: number | null, entryPath: string | null, annotations: Record<string, DigestAnnotation>): string {
  return sha256Hex(Buffer.from(canonicalDigestJson({
    manifestId, dsVersionId, entryPath, parserVersion: PARSER_VERSION, annotations,
  }), 'utf8'));
}

async function loadAnnotations(requirementId: number): Promise<Record<string, DigestAnnotation>> {
  const rows = await query<{ asset_name: string; theme: string | null; viewport: string | null; scale: string | null; state: string | null }>(
    'SELECT asset_name, theme, viewport, scale, state FROM design_digest_annotation WHERE requirement_id = $1 ORDER BY asset_name', [requirementId]);
  const out: Record<string, DigestAnnotation> = {};
  for (const r of rows) out[r.asset_name] = { theme: r.theme, viewport: r.viewport, scale: r.scale, state: r.state };
  return out;
}

async function loadParseInputs(manifestId: number | null, dsVersionId: number | null): Promise<{ files: DigestInputFile[]; manifestVersion: number | null }> {
  const files: DigestInputFile[] = [];
  let manifestVersion: number | null = null;
  if (manifestId != null) {
    const m = await loadManifestForDispatch(manifestId);
    manifestVersion = m.manifest.version;
    const purposeOf = new Map(m.manifest.items.map(it => [it.name, it.purpose]));
    for (const f of m.files) {
      files.push({ name: f.name, mime: f.mime, bytes: f.bytes, sha256: f.sha256, version: f.version, purpose: purposeOf.get(f.name) ?? 'design', origin: 'asset' });
    }
  }
  if (dsVersionId != null) {
    const v = await loadVersionForDispatch(dsVersionId);
    for (const f of v.files) {
      files.push({ name: f.path, mime: f.mime, bytes: f.bytes, sha256: f.sha256, version: 0, origin: 'ds' });
    }
  }
  return { files, manifestVersion };
}

/** 核心解析（纯计算 + 版本落库）：成功/部分成功落不可变版本（指纹去重）；失败上抛（调用方置 failed 保留原因） */
async function runParse(opts: {
  requirementId: number; projectId: number;
  manifestId: number | null; dsVersionId: number | null; triggeredBy: string;
}): Promise<{ versionId: number; status: 'ok' | 'partial'; reused: boolean }> {
  const { files, manifestVersion } = await loadParseInputs(opts.manifestId, opts.dsVersionId);
  if (!files.length) throw new AdapterError('该需求无设计资料/规范可用文件，无法解析');
  const req = await queryOne<{ digest_entry_path: string | null }>(
    'SELECT digest_entry_path FROM requirement WHERE id = $1', [opts.requirementId]);
  const annotations = await loadAnnotations(opts.requirementId);
  const deadline = Date.now() + PARSE_TIMEOUT_MS;
  const { result, status, sources } = parseDesignDigest({
    files, entryPath: req?.digest_entry_path ?? null, annotations,
    manifestId: opts.manifestId, manifestVersion, designSystemVersionId: opts.dsVersionId,
  }, deadline);
  const fingerprint = inputFingerprint(opts.manifestId, opts.dsVersionId, sources.entryPath, annotations);
  // 指纹去重：同输入复用既有版本（重试/重入队不产生版本膨胀，D2）
  const existing = await queryOne<{ id: number }>(
    'SELECT id FROM design_digest_version WHERE requirement_id = $1 AND input_fingerprint = $2 ORDER BY id DESC LIMIT 1',
    [opts.requirementId, fingerprint]);
  if (existing) return { versionId: Number(existing.id), status, reused: true };
  const digestFiles = buildDigestFiles(result, sources);
  const filesMeta = digestFiles.map(f => ({ path: f.path, size: f.size, sha256: f.sha256 }));
  try {
    const row = await queryOne<{ id: number }>(
      'INSERT INTO design_digest_version (requirement_id, project_id, version, input_fingerprint, parser_version, ' +
      'asset_manifest_id, design_system_version_id, entry_path, status, summary, result, sources, files, warning_count, created_by) ' +
      "VALUES ($1,$2,COALESCE((SELECT MAX(version) FROM design_digest_version WHERE requirement_id = $1),0)+1,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb,$12::jsonb,$13,$14) RETURNING id",
      [opts.requirementId, opts.projectId, fingerprint, PARSER_VERSION, opts.manifestId, opts.dsVersionId,
        sources.entryPath, status, result.summary, JSON.stringify(result), JSON.stringify(sources),
        JSON.stringify(filesMeta), result.warnings.length, opts.triggeredBy]);
    return { versionId: Number(row!.id), status, reused: false };
  } catch (e) {
    // 并发解析撞 uniq_ddv：另一解析已落同指纹版本 → 复用（不重复落版本）
    if ((e as { code?: string }).code === '23505') {
      const again = await queryOne<{ id: number }>(
        'SELECT id FROM design_digest_version WHERE requirement_id = $1 AND input_fingerprint = $2 ORDER BY id DESC LIMIT 1',
        [opts.requirementId, fingerprint]);
      if (again) return { versionId: Number(again.id), status, reused: true };
    }
    throw e;
  }
}

/* ---------------- 队列解析状态机（§6.3，D4/D6） ---------------- */

/** 队列条目解析（入队/reparse 触发的后台纯计算）：parsing 守卫；成功绑定版本 + advance；失败保留原因等待人工出口 */
export async function parseQueueEntry(entryId: number): Promise<void> {
  const row = await queryOne<{ id: number; requirement_id: number; project_id: number; parse_status: string; asset_manifest_id: number | null; design_system_version_id: number | null }>(
    'SELECT id, requirement_id, project_id, parse_status, asset_manifest_id, design_system_version_id FROM requirement_queue WHERE id = $1', [entryId]);
  if (!row || row.parse_status !== 'parsing') return;
  const requirementId = Number(row.requirement_id);
  try {
    if (row.asset_manifest_id == null && row.design_system_version_id == null) {
      await exec("UPDATE requirement_queue SET parse_status='skipped', parse_error=NULL, updated_at=NOW() WHERE id=$1", [entryId]);
      return;
    }
    const r = await runParse({
      requirementId, projectId: Number(row.project_id),
      manifestId: row.asset_manifest_id != null ? Number(row.asset_manifest_id) : null,
      dsVersionId: row.design_system_version_id != null ? Number(row.design_system_version_id) : null,
      triggeredBy: 'system',
    });
    const upd = await exec(
      "UPDATE requirement_queue SET digest_version_id=$1, parse_status=$2, parse_error=NULL, updated_at=NOW() WHERE id=$3 AND parse_status='parsing'",
      [r.versionId, r.status === 'ok' ? 'done' : 'partial', entryId]);
    if (upd > 0) {
      await addRequirementEvent(requirementId, 'digest_parsed', null,
        `设计摘要解析完成（版本 ID ${r.versionId}，${r.status === 'ok' ? '全部成功' : '部分成功（带告警）'}${r.reused ? '，同输入复用既有版本' : ''}）`,
        { versionId: r.versionId, status: r.status, queueEntryId: entryId }).catch(() => undefined);
    }
    void advanceProject(Number(row.project_id)).catch(() => undefined);
  } catch (e) {
    const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    const code = e instanceof DigestParseError ? e.code : 'DIGEST_PARSE_INTERNAL';
    const candidates = e instanceof DigestParseError ? e.candidates : [];
    await exec(
      "UPDATE requirement_queue SET parse_status='failed', parse_error=$1, updated_at=NOW() WHERE id=$2 AND parse_status='parsing'",
      [msg, entryId]);
    await addRequirementEvent(requirementId, 'digest_parse_failed', null,
      `设计摘要解析失败：${msg}`, { code, queueEntryId: entryId, ...(candidates.length ? { candidates } : {}) }).catch(() => undefined);
    // 不 advance 派发：failed 等待人工出口（重新解析 / 按原始资料继续），绝不静默跳过（D6）
  }
}

/** 启动补跑 parsing 条目（纯计算安全，仿 resumePendingAnalyses 纪律） */
export async function resumePendingParses(): Promise<void> {
  const rows = await query<{ id: number }>("SELECT id FROM requirement_queue WHERE parse_status = 'parsing'");
  for (const r of rows) void parseQueueEntry(Number(r.id)).catch(() => undefined);
}

/** 入队触发判定：有资料（清单或规范任一）→ parsing + 后台解析；无资料 → skipped（派发零注入）。
 *  返回解析 Promise 句柄供入队短等待（Promise.race）；null = 无资料跳过。 */
export async function triggerParseOnEnqueue(entryId: number, manifestId: number | null, dsVersionId: number | null): Promise<{ parsing: Promise<void> } | null> {
  if (manifestId == null && dsVersionId == null) {
    await exec("UPDATE requirement_queue SET parse_status='skipped', parse_error=NULL, updated_at=NOW() WHERE id=$1", [entryId]);
    return null;
  }
  await exec("UPDATE requirement_queue SET parse_status='parsing', parse_error=NULL, digest_version_id=NULL, updated_at=NOW() WHERE id=$1", [entryId]);
  return { parsing: parseQueueEntry(entryId) };
}

/* ---------------- 人工出口与用户动作（§6.1） ---------------- */

async function requireLocalRequirement(idOrCode: string) {
  const row = await findRequirement(idOrCode);
  if (!row) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  if (row.source !== 'local') throw new AdapterError('外部需求不支持设计摘要操作');
  return row;
}

async function hasMaterials(requirementId: number): Promise<boolean> {
  const set = await queryOne<{ id: number }>('SELECT id FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
  if (set) return true;
  const req = await queryOne<{ design_system_version_id: number | null }>(
    'SELECT design_system_version_id FROM requirement WHERE id = $1', [requirementId]);
  return req?.design_system_version_id != null;
}

/** 重新解析（原地重试/刷新）：本地 + 条目非 sent；202 语义后台解析 */
export async function reparseRequirement(idOrCode: string, user: UserDto): Promise<{ parseStatus: string }> {
  const row = await requireLocalRequirement(idOrCode);
  const requirementId = Number(row.id);
  if (!(await hasMaterials(requirementId))) throw new AdapterError('该需求无设计资料/规范，无需解析');
  const q = await queryOne<{ id: number; status: string }>(
    'SELECT id, status FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  if (q && q.status === 'sent') throw new AdapterError('已派发，不能重新解析（等待任务收敛或取消后重入队）');
  if (q) {
    await exec("UPDATE requirement_queue SET parse_status='parsing', parse_error=NULL, updated_at=NOW() WHERE id=$1", [q.id]);
    void parseQueueEntry(Number(q.id)).catch(() => undefined);
    return { parseStatus: 'parsing' };
  }
  // 无队列条目：用当前最新固定清单 + 需求规范锁作输入，后台解析（内存态标记，DTO 回落最近事件态）
  const latest = await queryOne<{ id: number }>(
    'SELECT id FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1', [requirementId]);
  const req = await queryOne<{ design_system_version_id: number | null; project_id: number }>(
    'SELECT design_system_version_id, project_id FROM requirement WHERE id = $1', [requirementId]);
  parsingWithoutEntry.add(requirementId);
  void (async () => {
    try {
      const r = await runParse({
        requirementId, projectId: Number(req!.project_id),
        manifestId: latest ? Number(latest.id) : null,
        dsVersionId: req?.design_system_version_id != null ? Number(req.design_system_version_id) : null,
        triggeredBy: user.username,
      });
      await addRequirementEvent(requirementId, 'digest_parsed', null,
        `设计摘要重新解析完成（版本 ID ${r.versionId}，${r.status === 'ok' ? '全部成功' : '部分成功（带告警）'}）`,
        { versionId: r.versionId, status: r.status, triggeredBy: user.username }).catch(() => undefined);
    } catch (e) {
      const msg = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      const code = e instanceof DigestParseError ? e.code : 'DIGEST_PARSE_INTERNAL';
      const candidates = e instanceof DigestParseError ? e.candidates : [];
      await addRequirementEvent(requirementId, 'digest_parse_failed', null,
        `设计摘要重新解析失败：${msg}`, { code, triggeredBy: user.username, ...(candidates.length ? { candidates } : {}) }).catch(() => undefined);
    } finally {
      parsingWithoutEntry.delete(requirementId);
    }
  })();
  return { parseStatus: 'parsing' };
}

/** 入口候选：最近 ENTRY_REQUIRED 失败事件 > 最近版本 sources > 当前清单 ZIP 即时枚举 */
export async function entryCandidatesOf(requirementId: number): Promise<string[]> {
  const ev = await queryOne<{ payload: { code?: string; candidates?: string[] } }>(
    "SELECT payload FROM requirement_event WHERE requirement_id = $1 AND event_type = 'digest_parse_failed' ORDER BY id DESC LIMIT 1", [requirementId]);
  if (ev?.payload?.code === 'DIGEST_ENTRY_REQUIRED' && Array.isArray(ev.payload.candidates) && ev.payload.candidates.length) {
    return ev.payload.candidates;
  }
  const v = await queryOne<{ sources: DigestSources }>(
    'SELECT sources FROM design_digest_version WHERE requirement_id = $1 ORDER BY id DESC LIMIT 1', [requirementId]);
  if (v?.sources?.entryCandidates?.length) return v.sources.entryCandidates;
  // 无解析历史：即时枚举当前最新清单中的 ZIP（只读中央目录，不落盘）
  const latest = await queryOne<{ id: number }>(
    'SELECT id FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1', [requirementId]);
  if (!latest) return [];
  const { files } = await loadParseInputs(Number(latest.id), null);
  const out: string[] = [];
  for (const f of files) {
    if (!/\.zip$/i.test(f.name)) continue;
    try {
      for (const e of parseCentralDirectory(f.bytes)) {
        if (!e.isDir && /\.(html|htm)$/i.test(e.name) && !out.includes(e.name)) out.push(e.name);
      }
    } catch { /* 坏包：候选为空，解析时给结构化错误 */ }
  }
  return out.sort();
}

/** ZIP 入口选择（显式用户动作）；failed(入口未选) 时自动触发重新解析。
 *  实现裁定 IR1（设计 v1.1 §16）：守卫与 reparse 同口径「本地 + 条目非 sent」——
 *  ENTRY_REQUIRED 失败态恰存在于条目 pending 在队时，字面 editLock（在队即锁）会使
 *  「原地选择入口→自动重解析」恢复路径不可达，违背需求 4「原地重试」与验收 2「多入口未选择能反馈与恢复」。
 *  入口选择属解析恢复流程（不改需求业务文本），故不适用内容编辑锁；标注/业务字段编辑仍走 editLock。 */
export async function setDigestEntry(idOrCode: string, path: string, user: UserDto): Promise<{ entryPath: string; parseStatus: string }> {
  const row = await requireLocalRequirement(idOrCode);
  const requirementId = Number(row.id);
  const q = await queryOne<{ id: number; status: string; parse_status: string; parse_error: string | null }>(
    'SELECT id, status, parse_status, parse_error FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  if (q && q.status === 'sent') throw new AdapterError('已派发，不能修改入口（等待任务收敛或取消后重入队）');
  const candidates = await entryCandidatesOf(requirementId);
  if (!candidates.includes(path)) {
    throw new AdapterError(`入口「${path}」不在资源包候选中（候选：${candidates.join('、') || '无'}）`);
  }
  await exec('UPDATE requirement SET digest_entry_path = $1, updated_at = NOW() WHERE id = $2', [path, requirementId]);
  await addRequirementEvent(requirementId, 'digest_entry_selected', null,
    `已指定 ZIP 入口：${path}`, { entryPath: path, operator: user.username }).catch(() => undefined);
  if (q && q.parse_status === 'failed') {
    await exec("UPDATE requirement_queue SET parse_status='parsing', parse_error=NULL, updated_at=NOW() WHERE id=$1", [q.id]);
    void parseQueueEntry(Number(q.id)).catch(() => undefined);
    return { entryPath: path, parseStatus: 'parsing' };
  }
  return { entryPath: path, parseStatus: q?.parse_status ?? 'none' };
}

/** 按原始资料继续（S4/D6）：developer + 显式 confirm（路由 zod literal）；仅 failed；bypassed + 审计 + advance */
export async function continueWithOriginal(idOrCode: string, user: UserDto): Promise<{ parseStatus: string }> {
  const row = await requireLocalRequirement(idOrCode);
  const q = await queryOne<{ id: number; project_id: number; parse_status: string }>(
    'SELECT id, project_id, parse_status FROM requirement_queue WHERE requirement_id = $1', [Number(row.id)]);
  if (!q) throw new AdapterError('该需求不在队列中，无需「按原始资料继续」');
  if (q.parse_status !== 'failed') throw new AdapterError('仅解析全部失败的条目可以「按原始资料继续」');
  await exec("UPDATE requirement_queue SET parse_status='bypassed', updated_at=NOW() WHERE id=$1", [q.id]);
  await addRequirementEvent(Number(row.id), 'digest_bypassed', null,
    `解析失败后由 ${user.username} 明确选择「按原始资料继续」：本次派发不携带设计摘要（原始资料/规范照常下发，操作留痕）`,
    { queueEntryId: q.id, operator: user.username });
  void advanceProject(Number(q.project_id)).catch(() => undefined);
  return { parseStatus: 'bypassed' };
}

/** 图片标注 overlay（S5）：editLock 守卫；assetName 必须命中当前清单图片；解析时合并生效 */
export async function patchDigestAnnotation(idOrCode: string, input: {
  assetName: string; theme?: string | null; viewport?: string | null; scale?: string | null; state?: string | null;
}, user: UserDto): Promise<{ ok: true }> {
  const row = await requireLocalRequirement(idOrCode);
  const requirementId = Number(row.id);
  const q = await queryOne<{ status: string }>('SELECT status FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  const lock = requirementEditLock(row, q?.status ?? null);
  if (lock) throw new AdapterError(lock);
  const latest = await queryOne<{ id: number }>(
    'SELECT id FROM design_asset_manifest WHERE requirement_id = $1 AND round_id IS NULL ORDER BY version DESC LIMIT 1', [requirementId]);
  const items = latest ? (await loadManifestItems(Number(latest.id)))?.items ?? [] : [];
  const hit = items.find(it => it.name === input.assetName && /^image\//.test(it.mime));
  if (!hit) throw new AdapterError(`资料清单中不存在图片「${input.assetName}」`);
  await exec(
    'INSERT INTO design_digest_annotation (requirement_id, project_id, asset_name, theme, viewport, scale, state, updated_by, created_at, updated_at) ' +
    'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),NOW()) ' +
    'ON CONFLICT ON CONSTRAINT uniq_dda DO UPDATE SET theme=EXCLUDED.theme, viewport=EXCLUDED.viewport, scale=EXCLUDED.scale, state=EXCLUDED.state, updated_by=EXCLUDED.updated_by, updated_at=NOW()',
    [requirementId, Number(row.project_id), input.assetName, input.theme ?? null, input.viewport ?? null,
      input.scale ?? null, input.state ?? null, user.username]);
  return { ok: true };
}

/* ---------------- 版本查询 / 产物下载 ---------------- */

export async function listDigestVersions(idOrCode: string) {
  const row = await findRequirement(idOrCode);
  if (!row) throw notFound(`需求 ${idOrCode} 不存在`);
  const rows = await query<VersionRow>(
    'SELECT * FROM design_digest_version WHERE requirement_id = $1 ORDER BY id DESC', [Number(row.id)]);
  return rows.map(v => ({
    id: Number(v.id), version: Number(v.version), status: v.status, parserVersion: v.parser_version,
    summary: v.summary, warningCount: Number(v.warning_count), entryPath: v.entry_path,
    createdBy: v.created_by, createdAt: new Date(v.created_at).toISOString(),
  }));
}

async function requireVersion(idOrCode: string, versionId: number): Promise<VersionRow> {
  const row = await findRequirement(idOrCode);
  if (!row) throw notFound(`需求 ${idOrCode} 不存在`);
  const v = await queryOne<VersionRow>(
    'SELECT * FROM design_digest_version WHERE id = $1 AND requirement_id = $2', [versionId, Number(row.id)]);
  if (!v) throw notFound('解析版本不存在'); // 跨需求 404 不泄露存在性
  return v;
}

export async function getDigestVersionDetail(idOrCode: string, versionId: number) {
  const v = await requireVersion(idOrCode, versionId);
  return {
    id: Number(v.id), version: Number(v.version), status: v.status, parserVersion: v.parser_version,
    summary: v.summary, entryPath: v.entry_path, createdBy: v.created_by,
    createdAt: new Date(v.created_at).toISOString(),
    result: v.result, sources: v.sources, files: v.files,
  };
}

/** 产物下载（永远 attachment，S6）：从 result/sources 确定性重建，sha 与落库快照比对 */
export async function getDigestFileContent(idOrCode: string, versionId: number, path: string): Promise<{ bytes: Buffer; contentType: string; fileName: string }> {
  const v = await requireVersion(idOrCode, versionId);
  const files = buildDigestFiles(v.result, v.sources);
  const f = files.find(x => x.path === path);
  if (!f) throw notFound('产物文件不存在');
  const meta = v.files.find(x => x.path === path);
  if (meta && meta.sha256 !== f.sha256) throw new AdapterError('产物重建摘要与落库快照不符，拒绝下载（存储损坏防御）');
  return { bytes: f.bytes, contentType: f.contentType, fileName: f.path };
}

/** 派发加载（§8.1）：版本行 + 确定性重建 + 逐份 sha 比对（不符中止派发，防存储损坏扩散） */
export async function loadDigestForDispatch(versionId: number): Promise<{
  version: { id: number; version: number; status: string; parserVersion: string; summary: string; entryPath: string | null; manifestId: number | null; manifestVersion: number | null; designSystemVersionId: number | null };
  files: Array<{ path: string; bytes: Buffer; sha256: string; size: number; contentType: string }>;
  warnings: DigestResult['warnings'];
}> {
  const v = await queryOne<VersionRow>('SELECT * FROM design_digest_version WHERE id = $1', [versionId]);
  if (!v) throw new AdapterError('设计摘要版本不存在，无法派发');
  const files = buildDigestFiles(v.result, v.sources);
  for (const f of files) {
    const meta = v.files.find(x => x.path === f.path);
    if (!meta || meta.sha256 !== f.sha256) {
      throw new AdapterError(`设计摘要产物「${f.path}」重建摘要与版本快照不符，派发中止（存储损坏防御）`);
    }
  }
  let manifestVersion: number | null = null;
  if (v.asset_manifest_id != null) {
    const m = await queryOne<{ version: number }>('SELECT version FROM design_asset_manifest WHERE id = $1', [Number(v.asset_manifest_id)]);
    manifestVersion = m ? Number(m.version) : null;
  }
  return {
    version: {
      id: Number(v.id), version: Number(v.version), status: v.status, parserVersion: v.parser_version,
      summary: v.summary, entryPath: v.entry_path,
      manifestId: v.asset_manifest_id != null ? Number(v.asset_manifest_id) : null,
      manifestVersion,
      designSystemVersionId: v.design_system_version_id != null ? Number(v.design_system_version_id) : null,
    },
    files: files.map(f => ({ path: f.path, bytes: f.bytes, sha256: f.sha256, size: f.size, contentType: f.contentType })),
    warnings: v.result.warnings ?? [],
  };
}

/* ---------------- 成员级回执采集（D7/D8/D9，monitorHead 30s 节奏） ---------------- */

interface DigestExecEntry { id: number; requirement_id: number; project_id: number; digest_version_id: number | null }

async function upsertDigestRead(input: {
  requirementId: number; projectId: number; taskId: string;
  receipt: DigestReadReceipt; expectedSha: string; versionId: number;
  member: ExpectedRecipient; subTaskId: string | null;
  source: 'file' | 'event' | 'result' | 'assignment';
  sourceMeta?: { fileRef?: string; lastModified?: string; size?: number };
  fillOnly?: boolean;
}): Promise<boolean> {
  const r = input.receipt;
  const dj = r.files.find(f => f.path === 'digest.json');
  const actual = dj?.sha256 ?? null;
  const match = actual != null ? actual === input.expectedSha : null;
  const readAt = r.files.map(f => f.readAt).filter(Boolean).sort().pop() ?? new Date().toISOString();
  const evidence = r.files.find(f => f.evidence)?.evidence ?? null;
  const params = [
    input.requirementId, input.projectId, input.taskId, input.member.memberId, input.member.memberName,
    input.member.role, input.subTaskId, input.versionId, r.status, input.expectedSha, actual, match,
    JSON.stringify(r.files), readAt, r.reason, evidence, input.source, JSON.stringify(input.sourceMeta ?? {}),
  ];
  // DEF-1514-03：fillOnly（结果围栏兜底）冲突分支不能 DO NOTHING——IR2 已为已指派成员物化
  // unread/assignment 占位行，DO NOTHING 使兜底对正常流程（已指派成员）必然跳过（设计 §8.4 死路）。
  // 改为条件 DO UPDATE：只补「未读占位行」（status='unread' AND source='assignment'），
  // 绝不覆盖 read/failed 真实回执与已补 result 行（R4b 补缺不覆盖语义保持）。
  const lastWinsSet = 'DO UPDATE SET digest_version_id=EXCLUDED.digest_version_id, status=EXCLUDED.status, ' +
    'sha256_expected=EXCLUDED.sha256_expected, sha256_actual=EXCLUDED.sha256_actual, sha256_match=EXCLUDED.sha256_match, ' +
    'files=EXCLUDED.files, read_at=EXCLUDED.read_at, reason=EXCLUDED.reason, evidence=EXCLUDED.evidence, ' +
    'source=EXCLUDED.source, source_meta=EXCLUDED.source_meta, sub_task_id=COALESCE(EXCLUDED.sub_task_id, design_digest_read.sub_task_id), updated_at=NOW()';
  const conflict = input.fillOnly
    ? `ON CONFLICT ON CONSTRAINT uniq_ddr ${lastWinsSet} WHERE design_digest_read.status='unread' AND design_digest_read.source='assignment'`
    : `ON CONFLICT ON CONSTRAINT uniq_ddr ${lastWinsSet}`;
  const row = await queryOne<{ inserted: boolean }>(
    'INSERT INTO design_digest_read (requirement_id, project_id, task_id, member_id, member_name, role, sub_task_id, ' +
    'digest_version_id, status, sha256_expected, sha256_actual, sha256_match, files, read_at, reason, evidence, source, source_meta, created_at, updated_at) ' +
    `VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18::jsonb,NOW(),NOW()) ${conflict} ` +
    'RETURNING (created_at = updated_at) AS inserted', params);
  // 返回值 = changed 语义：插入 → RETURNING inserted=true；last-wins/占位补缺命中 → RETURNING inserted=false
  // 但行存在 → true；fillOnly WHERE 排除（真实回执/已补行）→ 无 RETURNING 行 → false。与既有边沿事件判定兼容。
  return row != null;
}

/** 指派快照物化（§6.2 左联的实现形态）：TL 恒分配；有子任务的期望成员落 unread 占位行（DO NOTHING 不覆盖已有回执） */
async function snapshotAssignments(entry: DigestExecEntry, taskId: string, version: VersionRow, expected: ExpectedRecipient[], task: Record<string, unknown>): Promise<Map<string, string | null>> {
  const subTasks = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  const assigned = new Map<string, string | null>();
  for (const st of subTasks) {
    const uid = (st.assignedTo as Record<string, unknown> | undefined)?.userId;
    if (typeof uid === 'string' && uid) assigned.set(localpartOf(uid), st.subTaskId ? String(st.subTaskId) : null);
  }
  const expectedSha = version.files.find(f => f.path === 'digest.json')?.sha256;
  if (!expectedSha) return assigned;
  for (const m of expected) {
    const subTaskId = assigned.get(m.memberId) ?? null;
    if (m.role !== 'tl' && !subTaskId) continue; // 未分配 → 无行（DTO 派生 unassigned）
    await exec(
      'INSERT INTO design_digest_read (requirement_id, project_id, task_id, member_id, member_name, role, sub_task_id, ' +
      "digest_version_id, status, sha256_expected, source, source_meta, created_at, updated_at) " +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'unread',$9,'assignment','{}'::jsonb,NOW(),NOW()) " +
      'ON CONFLICT ON CONSTRAINT uniq_ddr DO NOTHING',
      [entry.requirement_id, entry.project_id, taskId, m.memberId, m.memberName, m.role, subTaskId, Number(version.id), expectedSha]);
  }
  return assigned;
}

/** 回执主采集（monitorHead 每轮）：指派快照 + TL 事件（同一次事件拉取本地过滤）+ 成员回执文件（指纹变化才回读）。
 *  REQ-2026-1545（设计 §2.5）：teamCtx = monitorHead 已解析的目标团队上下文（期望收件人按目标团队成员）；
 *  缺省回落首团队（兼容旧调用，口径与升级前一致） */
export async function collectDigestReads(
  entry: DigestExecEntry, taskId: string, events: TeamTaskEvent[], task: Record<string, unknown>,
  api: { baseUrl: string; accessToken: string }, teamCtx?: TeamSendContext,
): Promise<void> {
  if (entry.digest_version_id == null) return;
  const version = await queryOne<VersionRow>('SELECT * FROM design_digest_version WHERE id = $1', [Number(entry.digest_version_id)]);
  if (!version) return; // 版本极端删除（SET NULL 已兜底大部分）
  const expectedSha = version.files.find(f => f.path === 'digest.json')?.sha256;
  if (!expectedSha) return;
  const team = teamCtx ?? await resolveBoundTaskContext(Number(entry.project_id), Number(entry.requirement_id), { taskId })
    .then(c => c.team).catch(() => null);
  const expected = expectedRecipients(team);
  const byId = new Map(expected.map(m => [m.memberId, m]));
  const assigned = await snapshotAssignments(entry, taskId, version, expected, task);
  let changed = false;

  // ① TL 事件通道（assignee 特权；actor 服务端盖章交叉校验，不符以 actor 为准）
  for (const { receipt, actorId } of digestEntriesFromEvents(events, Number(version.id))) {
    let memberId = receipt.memberId;
    if (actorId) {
      const al = localpartOf(actorId);
      if (al !== memberId) memberId = al;
    }
    const member = byId.get(memberId);
    if (!member) continue; // 未知成员跳过（期望收表白名单）
    const up = await upsertDigestRead({
      requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id), taskId,
      receipt: { ...receipt, memberId }, expectedSha, versionId: Number(version.id),
      member, subTaskId: assigned.get(memberId) ?? null, source: 'event',
    });
    changed = changed || up;
  }

  // ② 成员回执文件主通道（prefix 归一去尾斜杠——Spike P6 陷阱；指纹变化才回读，D9）
  const items = await listTaskFiles({
    baseUrl: api.baseUrl, accessToken: api.accessToken, taskId,
    prefix: DIGEST_RECEIPT_DIR.replace(/\/+$/, ''), limit: 100,
  });
  for (const it of items) {
    const m = /^([A-Za-z0-9._-]{1,128})\.json$/.exec(it.name);
    if (!m) continue;
    const memberId = m[1];
    const member = byId.get(memberId);
    if (!member) continue;
    const existing = await queryOne<{ source_meta: ReadRow['source_meta'] }>(
      'SELECT source_meta FROM design_digest_read WHERE task_id = $1 AND member_id = $2', [taskId, memberId]);
    const meta = existing?.source_meta;
    if (meta && meta.fileRef === it.fileRef && meta.lastModified === it.lastModified && meta.size === it.size) continue;
    const text = await readTaskFile({ baseUrl: api.baseUrl, accessToken: api.accessToken, taskId, fileRef: it.fileRef });
    const receipt = parseDigestReceipt(text, Number(version.id));
    if (!receipt || receipt.memberId !== memberId) continue; // 文件名与回执身份不符 → 跳过（不造数）
    const up = await upsertDigestRead({
      requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id), taskId,
      receipt, expectedSha, versionId: Number(version.id),
      member, subTaskId: assigned.get(memberId) ?? null, source: 'file',
      sourceMeta: { fileRef: it.fileRef, lastModified: it.lastModified, size: it.size },
    });
    changed = changed || up;
  }

  if (changed) {
    const counts = await readStateCounts(taskId, expected);
    await addRequirementEvent(Number(entry.requirement_id), 'digest_read_updated', null,
      `设计摘要成员读取状态更新（taskId=${taskId}）：已读取 ${counts.read}，失败 ${counts.failed}，未读取 ${counts.unread}，未分配 ${counts.unassigned}`,
      { taskId, versionId: Number(version.id), ...counts }).catch(() => undefined);
  }
}

async function readStateCounts(taskId: string, expected: ExpectedRecipient[]): Promise<{ read: number; failed: number; unread: number; unassigned: number }> {
  const rows = await query<{ status: string; member_id: string }>('SELECT status, member_id FROM design_digest_read WHERE task_id = $1', [taskId]);
  const read = rows.filter(r => r.status === 'read').length;
  const failed = rows.filter(r => r.status === 'failed').length;
  const unread = rows.filter(r => r.status === 'unread').length;
  // DEF-1514-02：未分配 = 缺席角色数（四角色中无成员者）+ 有成员但无回执行者（与 DTO 占位口径一致）
  const presentRoles = new Set(expected.map(m => m.role));
  const absentRoles = DIGEST_ROLES.filter(r => !presentRoles.has(r)).length;
  const rowMembers = new Set(rows.map(r => r.member_id));
  const unassigned = absentRoles + expected.filter(m => !rowMembers.has(m.memberId)).length;
  return { read, failed, unread, unassigned };
}

/** 结果兜底（验收/完成分支，含子任务结果）：围栏块补缺不覆盖；子任务归属平台权威（subTaskId→assignedTo）。
 *  REQ-2026-1545（设计 §2.5）：teamCtx = monitorHead 已解析的目标团队上下文；缺省回落首团队（兼容旧调用） */
export async function fillDigestReadsFromResults(
  entry: DigestExecEntry, results: TeamTaskResult[], task: Record<string, unknown>,
  baseUrl: string, token: string, taskId: string, teamCtx?: TeamSendContext,
): Promise<void> {
  if (entry.digest_version_id == null || !results.length) return;
  const version = await queryOne<VersionRow>('SELECT * FROM design_digest_version WHERE id = $1', [Number(entry.digest_version_id)]);
  if (!version) return;
  const expectedSha = version.files.find(f => f.path === 'digest.json')?.sha256;
  if (!expectedSha) return;
  const team = teamCtx ?? await resolveBoundTaskContext(Number(entry.project_id), Number(entry.requirement_id), { taskId })
    .then(c => c.team).catch(() => null);
  const expected = expectedRecipients(team);
  const byId = new Map(expected.map(m => [m.memberId, m]));
  const subTasks = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  const assigneeOf = new Map<string, string>();
  for (const st of subTasks) {
    const uid = (st.assignedTo as Record<string, unknown> | undefined)?.userId;
    if (typeof uid === 'string' && st.subTaskId) assigneeOf.set(String(st.subTaskId), localpartOf(uid));
  }
  const readText = (fileRef: string) => readTaskFile({ baseUrl, accessToken: token, taskId, fileRef }).catch(() => '');
  let changed = false;
  for (const r of results) {
    const texts: string[] = [r.summary];
    let reads = 0;
    for (const ref of r.fileRefs) {
      if (reads >= 8) break;
      if (!/\.(md|txt)$/i.test(ref)) continue;
      reads++;
      const text = await readText(ref);
      if (text && text.length <= 1_000_000) texts.push(text);
    }
    for (const t of texts) {
      const receipt = parseDigestReadFromText(t, Number(version.id));
      if (!receipt) continue;
      // 子任务结果归属 = 平台指派（权威）；顶层结果信任回执 memberId（期望收表白名单内）
      const authoritative = r.subTaskId ? assigneeOf.get(r.subTaskId) ?? null : null;
      const memberId = authoritative ?? receipt.memberId;
      const member = byId.get(memberId);
      if (!member) continue;
      const up = await upsertDigestRead({
        requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id), taskId,
        receipt: { ...receipt, memberId }, expectedSha, versionId: Number(version.id),
        member, subTaskId: r.subTaskId ?? null, source: 'result', fillOnly: true,
      });
      changed = changed || up;
    }
  }
  if (changed) {
    const counts = await readStateCounts(taskId, expected);
    await addRequirementEvent(Number(entry.requirement_id), 'digest_read_updated', null,
      `设计摘要成员读取回执已补缺（taskId=${taskId}，结果围栏块）：已读取 ${counts.read}，失败 ${counts.failed}，未读取 ${counts.unread}，未分配 ${counts.unassigned}`,
      { taskId, versionId: Number(version.id), source: 'result', ...counts }).catch(() => undefined);
  }
}

/* ---------------- 详情 DTO（§6.2） ---------------- */

export interface DigestMemberDto {
  role: string; memberId: string | null; memberName: string | null; subTaskId: string | null;
  state: 'unassigned' | 'unread' | 'read' | 'failed';
  sha256Match: boolean | null; readAt: string | null; reason: string | null; evidence: string | null; source?: string;
}

export interface RequirementDigestDto {
  parseStatus: string; parseError: string | null;
  entryPath: string | null; entryCandidates: string[]; entryRequired: boolean;
  version: {
    id: number; version: number; status: string; parserVersion: string; summary: string;
    warningCount: number; createdAt: string; createdBy: string;
    sources: DigestSources; files: Array<{ path: string; size: number; sha256: string }>;
  } | null;
  warnings: DigestResult['warnings'];
  counts: { pages: number; styles: number; images: number; conflicts: number; missing: number };
  annotations: Array<{ assetName: string; theme: string | null; viewport: string | null; scale: string | null; state: string | null; updatedBy: string; updatedAt: string }>;
  reads: Array<{ taskId: string; attempt: number; sentAt: string | null; digestVersionId: number; members: DigestMemberDto[] }>;
  canReparse: boolean; canContinueOriginal: boolean;
}

export async function getRequirementDigest(requirementId: number): Promise<RequirementDigestDto | null> {
  const q = await queryOne<{ id: number; status: string; parse_status: string; parse_error: string | null; digest_version_id: number | null; team_id: string | null }>(
    'SELECT id, status, parse_status, parse_error, digest_version_id, team_id FROM requirement_queue WHERE requirement_id = $1', [requirementId]);
  const latest = await queryOne<VersionRow>(
    'SELECT * FROM design_digest_version WHERE requirement_id = $1 ORDER BY id DESC LIMIT 1', [requirementId]);
  const set = await queryOne<{ id: number }>('SELECT id FROM design_asset_set WHERE requirement_id = $1 AND round_id IS NULL', [requirementId]);
  const req = await queryOne<{ source: string; status: string; project_id: number; design_system_version_id: number | null; digest_entry_path: string | null }>(
    'SELECT source, status, project_id, design_system_version_id, digest_entry_path FROM requirement WHERE id = $1', [requirementId]);
  if (!q && !latest && !set && req?.design_system_version_id == null) return null; // 无资料且无解析历史 → null（详情页零变化）

  const bound = q?.digest_version_id != null
    ? await queryOne<VersionRow>('SELECT * FROM design_digest_version WHERE id = $1', [Number(q.digest_version_id)])
    : undefined;
  const version = bound ?? latest;

  // 解析状态：队列条目优先；无条目取内存在途/最近事件态
  let parseStatus = q?.parse_status ?? 'none';
  let parseError = q?.parse_error ?? null;
  if (!q) {
    if (parsingWithoutEntry.has(requirementId)) parseStatus = 'parsing';
    else {
      const lastEv = await queryOne<{ event_type: string; message: string; created_at: string }>(
        "SELECT event_type, message, created_at FROM requirement_event WHERE requirement_id = $1 AND event_type IN ('digest_parsed','digest_parse_failed') ORDER BY id DESC LIMIT 1", [requirementId]);
      if (lastEv?.event_type === 'digest_parse_failed' && (!latest || new Date(lastEv.created_at) > new Date(latest.created_at))) {
        parseStatus = 'failed'; parseError = lastEv.message.replace(/^设计摘要重新解析失败：/, '').slice(0, 500);
      } else if (latest) parseStatus = latest.status === 'ok' ? 'done' : 'partial';
    }
  }

  const entryCandidates = await entryCandidatesOf(requirementId);
  const lastFail = await queryOne<{ payload: { code?: string } }>(
    "SELECT payload FROM requirement_event WHERE requirement_id = $1 AND event_type = 'digest_parse_failed' ORDER BY id DESC LIMIT 1", [requirementId]);
  const entryRequired = parseStatus === 'failed' && lastFail?.payload?.code === 'DIGEST_ENTRY_REQUIRED';

  const annotations = await query<{ asset_name: string; theme: string | null; viewport: string | null; scale: string | null; state: string | null; updated_by: string; updated_at: string }>(
    'SELECT * FROM design_digest_annotation WHERE requirement_id = $1 ORDER BY asset_name', [requirementId]);

  // reads：每个绑定了 digest 版本的团队执行 × 期望收件角色左联回执行
  const execs = await query<{ task_id: string; attempt: number; sent_at: string | null; digest_version_id: number }>(
    "SELECT task_id, attempt, sent_at, digest_version_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND digest_version_id IS NOT NULL ORDER BY id", [requirementId]);
  // REQ-2026-1545（设计 §2.5）→ REQ-2026-1558（设计 §3.2 C16）：需求级展示按任务绑定解析期望收件团队
  const team = await resolveBoundTaskContext(Number(req?.project_id ?? 0), requirementId)
    .then(c => c.team).catch(() => null);
  const expected = expectedRecipients(team);
  const reads: RequirementDigestDto['reads'] = [];
  for (const ex of execs) {
    const rows = await query<ReadRow>('SELECT * FROM design_digest_read WHERE task_id = $1', [ex.task_id]);
    const byMember = new Map(rows.map(r => [r.member_id, r]));
    const memberDto = (m: ExpectedRecipient): DigestMemberDto => {
      const r = byMember.get(m.memberId);
      if (!r) {
        return { role: m.role, memberId: m.memberId, memberName: m.memberName, subTaskId: null, state: 'unassigned' as const, sha256Match: null, readAt: null, reason: null, evidence: null };
      }
      return {
        role: m.role, memberId: m.memberId, memberName: r.member_name || m.memberName, subTaskId: r.sub_task_id,
        state: r.status === 'read' ? 'read' as const : r.status === 'failed' ? 'failed' as const : 'unread' as const,
        sha256Match: r.sha256_match, readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
        reason: r.reason, evidence: r.evidence, source: r.source,
      };
    };
    // DEF-1514-02：四角色恒定出序（tl/design/frontend/qa）；缺席角色出 unassigned 占位行（标未验证）
    const members: DigestMemberDto[] = [];
    for (const role of DIGEST_ROLES) {
      const roleMembers = expected.filter(m => m.role === role);
      if (!roleMembers.length) {
        members.push({ role, memberId: null, memberName: null, subTaskId: null, state: 'unassigned', sha256Match: null, readAt: null, reason: null, evidence: null });
        continue;
      }
      for (const m of roleMembers) members.push(memberDto(m));
    }
    // 非期望角色但落了回执的成员（如其他岗位主动读取）如实追加
    for (const r of rows) {
      if (!expected.some(m => m.memberId === r.member_id)) {
        members.push({
          role: r.role || 'other', memberId: r.member_id, memberName: r.member_name, subTaskId: r.sub_task_id,
          state: r.status === 'read' ? 'read' : r.status === 'failed' ? 'failed' : 'unread',
          sha256Match: r.sha256_match, readAt: r.read_at ? new Date(r.read_at).toISOString() : null,
          reason: r.reason, evidence: r.evidence, source: r.source,
        });
      }
    }
    reads.push({
      taskId: ex.task_id, attempt: Number(ex.attempt),
      sentAt: ex.sent_at ? new Date(ex.sent_at).toISOString() : null,
      digestVersionId: Number(ex.digest_version_id), members,
    });
  }

  const result = version?.result;
  return {
    parseStatus, parseError,
    entryPath: req?.digest_entry_path ?? version?.entry_path ?? null,
    entryCandidates, entryRequired,
    version: version ? {
      id: Number(version.id), version: Number(version.version), status: version.status,
      parserVersion: version.parser_version, summary: version.summary, warningCount: Number(version.warning_count),
      createdAt: new Date(version.created_at).toISOString(), createdBy: version.created_by,
      sources: version.sources, files: version.files,
    } : null,
    warnings: (result?.warnings ?? []).slice(0, 50),
    counts: {
      pages: result?.pages?.length ?? 0, styles: result?.styles?.files?.length ?? 0,
      images: result?.images?.length ?? 0, conflicts: result?.tokens?.conflicts?.length ?? 0,
      missing: result?.missing?.length ?? 0,
    },
    annotations: annotations.map(a => ({
      assetName: a.asset_name, theme: a.theme, viewport: a.viewport, scale: a.scale, state: a.state,
      updatedBy: a.updated_by, updatedAt: new Date(a.updated_at).toISOString(),
    })),
    reads,
    canReparse: req?.source === 'local' && (!q || q.status !== 'sent'),
    canContinueOriginal: parseStatus === 'failed' && !!q,
  };
}