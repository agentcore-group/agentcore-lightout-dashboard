import { exec, query, queryOne } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
// REQ-2026-1735（R2）：进程身份 + 收敛判定策略（Pod 归属 + 心跳超时，设计 §4.3/§5）
import { getProcessIdentity } from './process-identity';
import { recoveryContext, staleOwnerWhere, ownLeftoversWhere, RECOVERY_REASONS, type RecoveryScope } from './recovery-policy';
import { codegraph } from '../adapters/codegraph';
import { isIndexSyncing, projectCodeRoot } from './code-index-service';
import { addRequirementEvent, createRequirement } from './requirement-service';
import {
  loadDependencyStates, reanalyzeAllPending, releaseDependenciesOnCancelledTarget,
} from './requirement-dependency-service';
import { advanceProject } from './queue-advance';
import { cancelQueueEntry, removeQueueEntry } from './queue-admin';
import { dispatchRefactorEntry } from './queue-dispatch';
import { enqueueRequirement } from './queue-enqueue';
import {
  addProjectEvent, clearRefactorPause, getPauseInfo, setRefactorPause, updateRefactorPauseEntry,
} from './project-pause-service';
import { isDraining } from './runtime-state';

/**
 * 热点文件并行度瓶颈：周期性依赖分析与独占拆分重构
 * （docs/design/2026-12-17-hotspot-refactor-exclusive-split.md）。
 *
 * 链路：周期扫描（边 evidence 聚合，与调度口径严格一致）→ 结构取证报告 → 人工审批
 * → 系统生成拆分需求 + 独占暂停（owner=refactor）→ 在途收敛 → 豁免派发 → 完成
 * → 索引刷新 + 全量重分析 → 自动恢复；失败/取消/中止一律自动恢复（D5），
 * 状态全部落 DB、由既有 30s 轮询对账推进（D6，重启自愈）。
 *
 * 开关与周期统一契约：默认关闭（opt-in）、保存即生效、关闭只停新触发不中止活跃计划、
 * 手动触发不受开关影响。模块级循环（queue↔本模块）沿用既有纪律：函数级运行期引用。
 */

/* ---------------- 配置（refactor_scan:p<id>，独立新键，读时回落） ---------------- */

export interface RefactorScanSettings {
  enabled: boolean;
  intervalDays: number;
  /** 瓶颈阈值：被同一文件阻塞的不同 pending 需求数下限 */
  minBlocked: number;
  cooldownDays: number;
  /** 项目级最小拆分间隔（R4：防「每周拆一个不同文件」慢性停摆） */
  minSplitGapDays: number;
  /** 待审批报告超期自动驳回天数（R11） */
  reportExpiryDays: number;
  /** drain 超时自动中止小时数（R5：黑灯无人中止兜底） */
  drainTimeoutHours: number;
  /** 派发前提交静默期分钟数（R13 近似：刚同步的仓库等待合入沉淀） */
  quietMinutes: number;
}

const DEFAULTS: RefactorScanSettings = {
  enabled: false, intervalDays: 7, minBlocked: 5, cooldownDays: 30,
  minSplitGapDays: 14, reportExpiryDays: 14, drainTimeoutHours: 24, quietMinutes: 10,
};

const scanKey = (projectId: number): string => 'refactor_scan:p' + projectId;
const lastKey = (projectId: number): string => 'refactor_scan_last:p' + projectId;

function intSetting(x: unknown, fallback: number, min: number, max: number): number {
  const n = Number(x);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export async function getRefactorSettings(projectId: number): Promise<RefactorScanSettings> {
  const row = await queryOne<{ value: Partial<RefactorScanSettings> }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [scanKey(projectId)]);
  const v = row?.value ?? {};
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULTS.enabled,
    intervalDays: intSetting(v.intervalDays, DEFAULTS.intervalDays, 1, 90),
    minBlocked: intSetting(v.minBlocked, DEFAULTS.minBlocked, 2, 50),
    cooldownDays: intSetting(v.cooldownDays, DEFAULTS.cooldownDays, 1, 365),
    minSplitGapDays: intSetting(v.minSplitGapDays, DEFAULTS.minSplitGapDays, 0, 365),
    reportExpiryDays: intSetting(v.reportExpiryDays, DEFAULTS.reportExpiryDays, 1, 365),
    drainTimeoutHours: intSetting(v.drainTimeoutHours, DEFAULTS.drainTimeoutHours, 1, 168),
    quietMinutes: intSetting(v.quietMinutes, DEFAULTS.quietMinutes, 0, 120),
  };
}

export async function setRefactorSettings(projectId: number, s: RefactorScanSettings): Promise<void> {
  if (typeof s.enabled !== 'boolean') throw new AdapterError('扫描开关须为布尔值');
  if (!Number.isInteger(s.intervalDays) || s.intervalDays < 1 || s.intervalDays > 90) throw new AdapterError('扫描间隔须为 1–90 的整数（天）');
  if (!Number.isInteger(s.minBlocked) || s.minBlocked < 2 || s.minBlocked > 50) throw new AdapterError('阻塞阈值须为 2–50 的整数');
  if (!Number.isInteger(s.cooldownDays) || s.cooldownDays < 1 || s.cooldownDays > 365) throw new AdapterError('冷却天数须为 1–365 的整数');
  if (!Number.isInteger(s.minSplitGapDays) || s.minSplitGapDays < 0 || s.minSplitGapDays > 365) throw new AdapterError('项目级最小拆分间隔须为 0–365 的整数（天）');
  if (!Number.isInteger(s.reportExpiryDays) || s.reportExpiryDays < 1 || s.reportExpiryDays > 365) throw new AdapterError('报告超期天数须为 1–365 的整数');
  if (!Number.isInteger(s.drainTimeoutHours) || s.drainTimeoutHours < 1 || s.drainTimeoutHours > 168) throw new AdapterError('drain 超时须为 1–168 的整数（小时）');
  if (!Number.isInteger(s.quietMinutes) || s.quietMinutes < 0 || s.quietMinutes > 120) throw new AdapterError('提交静默期须为 0–120 的整数（分钟）');
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [scanKey(projectId), JSON.stringify(s)]);
}

async function getLastScanAt(projectId: number): Promise<number> {
  const row = await queryOne<{ value: { lastScanAt?: string } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [lastKey(projectId)]);
  const t = row?.value?.lastScanAt ? Date.parse(row.value.lastScanAt) : NaN;
  return Number.isFinite(t) ? t : 0;
}

async function setLastScanAt(projectId: number): Promise<void> {
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [lastKey(projectId), JSON.stringify({ lastScanAt: new Date().toISOString() })]);
}

/* ---------------- 计划行与 DTO ---------------- */

const ACTIVE_STATUSES = ['analyzing', 'reported', 'approved', 'dispatched', 'finalizing'];
const TERMINAL_STATUSES = ['completed', 'failed', 'rejected', 'aborted'];

interface PlanRow {
  id: number;
  project_id: number;
  file_path: string;
  status: string;
  evidence: Record<string, unknown> | null;
  report: string | null;
  requirement_id: number | null;
  queue_entry_id: number | null;
  team_task_id: string | null;
  approved_by: number | null;
  error: string | null;
  cooldown_until: Date | string | null;
  reanalyzed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface RefactorPlanDto {
  id: number;
  projectId: number;
  filePath: string;
  status: string;
  blockedCount: number;
  requirementId: number | null;
  queueEntryId: number | null;
  teamTaskId: string | null;
  error: string | null;
  cooldownUntil: string | null;
  reanalyzedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

function toDto(r: PlanRow): RefactorPlanDto {
  return {
    id: Number(r.id),
    projectId: Number(r.project_id),
    filePath: r.file_path,
    status: r.status,
    blockedCount: Number((r.evidence as { blockedCount?: number } | null)?.blockedCount ?? 0),
    requirementId: r.requirement_id != null ? Number(r.requirement_id) : null,
    queueEntryId: r.queue_entry_id != null ? Number(r.queue_entry_id) : null,
    teamTaskId: r.team_task_id,
    error: r.error,
    cooldownUntil: r.cooldown_until ? new Date(r.cooldown_until).toISOString() : null,
    reanalyzedAt: r.reanalyzed_at ? new Date(r.reanalyzed_at).toISOString() : null,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

async function loadPlan(planId: number): Promise<PlanRow> {
  const row = await queryOne<PlanRow>('SELECT * FROM refactor_plan WHERE id = $1', [planId]);
  if (!row) throw new AdapterError('拆分计划不存在');
  return row;
}

export async function listPlans(projectId: number): Promise<RefactorPlanDto[]> {
  const rows = await query<PlanRow>(
    'SELECT * FROM refactor_plan WHERE project_id = $1 ORDER BY created_at DESC LIMIT 100', [projectId]);
  return rows.map(toDto);
}

export async function getPlan(planId: number): Promise<{ plan: RefactorPlanDto; report: string | null; evidence: unknown }> {
  const r = await loadPlan(planId);
  return { plan: toDto(r), report: r.report, evidence: r.evidence ?? {} };
}

/** 守卫状态转移（并发仲裁恰一方胜出，仿 convergeCancelled 先例）；0 行 = 已被并发处理 */
async function transition(planId: number, from: string[], to: string, patch: Record<string, unknown> = {}): Promise<boolean> {
  const sets = ['status = $3', 'updated_at = NOW()'];
  const params: unknown[] = [planId, from, to];
  for (const [col, val] of Object.entries(patch)) {
    params.push(val);
    sets.push(`${col} = $${params.length}${col === 'evidence' ? '::jsonb' : ''}`);
  }
  const n = await exec(
    `UPDATE refactor_plan SET ${sets.join(', ')} WHERE id = $1 AND status = ANY($2::text[])`, params);
  return n > 0;
}

/* ---------------- 瓶颈聚合（D1：与调度口径严格一致，只从未满足 pending 边 evidence 聚合） ---------------- */

/** 文件 → 被它阻塞的不同 pending 需求 id 集合（依赖方仍 pending、边未满足才计入） */
async function aggregateBlocked(projectId: number): Promise<Map<string, Set<number>>> {
  const states = await loadDependencyStates(projectId);
  const pending = await query<{ id: number; requirement_id: number }>(
    "SELECT id, requirement_id FROM requirement_queue WHERE project_id = $1 AND status = 'pending'", [projectId]);
  const out = new Map<string, Set<number>>();
  for (const e of pending) {
    const reqId = Number(e.requirement_id);
    for (const d of states.get(Number(e.id)) ?? []) {
      if (d.satisfied || d.state === 'released') continue;
      const files = new Set<string>();
      for (const f of d.evidence?.files ?? []) if (f.path) files.add(f.path);
      for (const s of d.evidence?.symbols ?? []) if (s.filePath) files.add(s.filePath);
      for (const p of files) {
        const set = out.get(p) ?? new Set<number>();
        set.add(reqId);
        out.set(p, set);
      }
    }
  }
  return out;
}

async function repoShas(projectId: number): Promise<Record<string, string>> {
  const rows = await query<{ provider: string; repo_id: string; head_sha: string }>(
    'SELECT provider, repo_id, head_sha FROM project_code_repo WHERE project_id = $1 AND enabled', [projectId]);
  const out: Record<string, string> = {};
  for (const r of rows) out[r.provider + '|' + r.repo_id] = r.head_sha;
  return out;
}

/** 扫描前置（设计 §5.1）：running + 无活跃计划 + 索引 ready 且非 syncing + 引擎可用 + 非 drain */
async function scanPreconditions(projectId: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (isDraining()) return { ok: false, reason: '服务停机排水中' };
  if ((await getPauseInfo(projectId)).state !== 'running') return { ok: false, reason: '产线非运行态（暂停/待暂停）' };
  const active = await queryOne<{ id: number }>(
    `SELECT id FROM refactor_plan WHERE project_id = $1 AND status = ANY($2::text[]) LIMIT 1`, [projectId, ACTIVE_STATUSES]);
  if (active) return { ok: false, reason: '已有活跃拆分计划' };
  const idx = await queryOne<{ indexed_at: Date | string | null }>(
    'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx?.indexed_at) return { ok: false, reason: '代码索引未建立（不现场建索引）' };
  if (isIndexSyncing(projectId)) return { ok: false, reason: '代码索引更新中' };
  const ping = await codegraph.ping();
  if (!ping.available) return { ok: false, reason: '代码图谱引擎不可用：' + (ping.error || '未知原因') };
  return { ok: true };
}

/* ---------------- 报告生成（v1 系统结构取证，D3） ---------------- */

async function buildEvidenceAndReport(projectId: number, filePath: string, blockedReqIds: Set<number>): Promise<{ evidence: Record<string, unknown>; report: string }> {
  const root = projectCodeRoot(projectId);
  const [relations, symbols] = await Promise.all([
    codegraph.fileRelations(root, [filePath]).catch(() => []),
    codegraph.fileSymbols(root, filePath).catch(() => []),
  ]);
  const rel = relations[0];
  const reqs = await query<{ id: number; code: string; title: string }>(
    'SELECT id, code, title FROM requirement WHERE id = ANY($1::bigint[])', [[...blockedReqIds]]);
  // 文件 → 仓库映射 + 跨项目共享仓库警示（R9）
  const repos = await query<{ provider: string; repo_id: string; dir: string; name: string }>(
    'SELECT provider, repo_id, dir, name FROM project_code_repo WHERE project_id = $1 AND enabled', [projectId]);
  const repo = repos.find(r => filePath.startsWith(r.dir + '/')) ?? repos[0];
  let crossProjects: Array<{ projectId: number; name: string }> = [];
  if (repo) {
    crossProjects = (await query<{ project_id: number; name: string }>(
      'SELECT DISTINCT r.project_id, p.name FROM project_code_repo r JOIN project p ON p.id = r.project_id ' +
      'WHERE r.provider = $1 AND r.repo_id = $2 AND r.project_id <> $3 ' +
      "AND EXISTS (SELECT 1 FROM requirement_queue q WHERE q.project_id = r.project_id AND q.status NOT IN ('completed','cancelled'))",
      [repo.provider, repo.repo_id, projectId]).catch(() => []))
      .map(r => ({ projectId: Number(r.project_id), name: r.name }));
  }
  const dependents = rel?.dependents ?? [];
  const symbolNames = symbols.map(s => s.name);
  const evidence: Record<string, unknown> = {
    blockedCount: blockedReqIds.size,
    blockedRequirements: reqs.map(r => ({ id: Number(r.id), code: r.code, title: r.title })),
    dependents: dependents.length,
    dependentSample: dependents.slice(0, 10),
    symbolCount: symbols.length,
    symbolNames: symbolNames.slice(0, 200),
    crossProjects,
    repoName: repo?.name ?? '',
  };
  const lines: string[] = [
    `# 并行度瓶颈分析报告：${filePath}`,
    '',
    '## 瓶颈概述',
    `该文件被 **${blockedReqIds.size} 个排队需求**的未满足依赖边共同引用（判定口径与队列调度严格一致：仅统计依赖方仍排队、边未满足的 evidence）。围绕它形成串行依赖链，是当前队列并行度的结构性瓶颈。`,
    '',
    '## 被阻塞的需求',
    ...reqs.map(r => `- ${r.code}　${r.title}`),
    '',
    '## 结构取证（codegraph）',
    `- 符号数量：${symbols.length}（函数/类/接口）`,
    `- 影响面：${dependents.length} 个文件直接依赖本文件（拆分需同步更新全部引用方）`,
    dependents.length ? `- 主要引用方：${dependents.slice(0, 10).join('、')}` : '',
    symbolNames.length ? `- 符号清单（前 30）：${symbolNames.slice(0, 30).join('、')}` : '',
    '',
    '## 启发式提示（仅建议，拆分与否由审批人裁决）',
    symbols.length >= 15
      ? '- 符号数量较多，存在按功能簇拆分的可能；建议结合调用图确认弱连通簇边界。'
      : '- 符号数量不多，拆分收益可能有限；请确认瓶颈是否源于逻辑耦合而非文件体积。',
    dependents.length >= 20 ? '- 引用面较宽，拆分波及范围大，请在低峰期执行并预留验收时间。' : '',
    '',
    '## 跨项目警示',
    crossProjects.length
      ? `⚠ 该文件所在仓库同时被以下有未完成队列的项目绑定：${crossProjects.map(p => p.name).join('、')}。独占是项目级的，拆分期间这些项目的在途任务仍可能修改同一份代码，请协调后再批准。`
      : '无跨项目共享仓库风险。',
    '',
    '## 拆分约束（批准后将写入拆分需求验收条款）',
    '1. 行为等价：不得夹带功能变更、不得删除既有功能（符号保全将在完成后自动校验并留痕）。',
    '2. 更新全部引用方（import 路径/符号归属），保证构建通过（npm run build 或项目等价构建命令）。',
    '3. 按功能簇拆分为内聚模块，目标是降低需求间代码足迹重叠，提高队列并行度。',
    '4. 任务结果须携带合入证据（commit/MR 号），代码合入默认分支后方可验收。',
    '',
    '## 执行方式',
    '批准后产线自动进入「重构独占暂停」：等待在途需求全部收敛 → 自动派发本拆分任务 → 完成后自动更新代码索引与全部排队需求依赖 → 自动恢复产线。期间不可手动启动，可随时「中止拆分并恢复」。',
  ];
  return { evidence, report: lines.filter(l => l !== undefined).join('\n') };
}

/* ---------------- 扫描 ---------------- */

async function scanProject(projectId: number): Promise<{ planId: number | null; candidates: Array<{ filePath: string; blockedCount: number }>; reason?: string }> {
  const s = await getRefactorSettings(projectId);
  // 项目级最小拆分间隔（R4）
  const lastSplit = await queryOne<{ m: Date | string | null }>(
    "SELECT MAX(created_at) AS m FROM refactor_plan WHERE project_id = $1 AND status IN ('dispatched','finalizing','completed')", [projectId]);
  if (lastSplit?.m && Date.now() - new Date(lastSplit.m).getTime() < s.minSplitGapDays * 86_400_000) {
    return { planId: null, candidates: [], reason: `距上次拆分不足 ${s.minSplitGapDays} 天（项目级最小间隔）` };
  }
  const blocked = await aggregateBlocked(projectId);
  const candidates = [...blocked.entries()]
    .filter(([, set]) => set.size >= s.minBlocked)
    .sort((a, b) => b[1].size - a[1].size)
    .map(([filePath, set]) => ({ filePath, blockedCount: set.size }));
  if (!candidates.length) return { planId: null, candidates: [] };
  // 同文件冷却过滤（D9）
  const cooled = await query<{ file_path: string }>(
    'SELECT DISTINCT file_path FROM refactor_plan WHERE project_id = $1 AND cooldown_until > NOW()', [projectId]);
  const cooledSet = new Set(cooled.map(r => r.file_path));
  const eligible = candidates.filter(c => !cooledSet.has(c.filePath));
  if (!eligible.length) return { planId: null, candidates, reason: '候选文件均在冷却期内' };
  const top = eligible[0];
  const { evidence, report } = await buildEvidenceAndReport(projectId, top.filePath, blocked.get(top.filePath)!);
  // 单活跃计划兜底（部分唯一索引）：并发扫描恰一方立项
  let planId: number;
  try {
    // REQ-2026-1735（R2）：claim 即写归属 + 心跳（设计 §4.3）；off 回退档两列不写（逐字现状 SQL）
    const podAware = config.recoveryPodAware;
    const row = await queryOne<{ id: number }>(
      "INSERT INTO refactor_plan (project_id, file_path, status, evidence, report" +
      (podAware ? ', owner_pod, heartbeat_at' : '') + ") VALUES ($1,$2,'analyzing',$3::jsonb,$4" + (podAware ? ', $5, NOW()' : '') + ") RETURNING id",
      [projectId, top.filePath, JSON.stringify(evidence), report,
        ...(podAware ? [getProcessIdentity().ownerPod] : [])]);
    planId = Number(row!.id);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') return { planId: null, candidates, reason: '并发扫描已立项' };
    throw e;
  }
  await transition(planId, ['analyzing'], 'reported');
  return { planId, candidates };
}

/** 报告超期自动驳回（R11：防待审批计划淤塞扫描循环）；短冷却 3 天（证据可能已变化） */
async function expireStaleReports(projectId: number): Promise<void> {
  const s = await getRefactorSettings(projectId);
  const rows = await query<{ id: number }>(
    "SELECT id FROM refactor_plan WHERE project_id = $1 AND status = 'reported' AND updated_at < NOW() - ($2 || ' days')::interval",
    [projectId, s.reportExpiryDays]);
  for (const r of rows) {
    const won = await exec(
      "UPDATE refactor_plan SET status = 'rejected', error = '报告超期未审批，自动驳回（可手动扫描重新立项）', " +
      "cooldown_until = NOW() + interval '3 days', updated_at = NOW() WHERE id = $1 AND status = 'reported'", [Number(r.id)]);
    if (won > 0) {
      await addProjectEvent(projectId, 'refactor_abort', 'system',
        { planId: Number(r.id), message: '瓶颈分析报告超期未审批，自动驳回' }).catch(() => undefined);
    }
  }
}

/** 周期入口：挂 pollQueueOnce 既有 30s 循环；enabled + intervalDays 节流（lastScanAt 持久化，重启不丢） */
export async function maybeScanHotspots(): Promise<void> {
  if (isDraining()) return;
  const rows = await query<{ project_id: number }>('SELECT DISTINCT project_id FROM requirement_queue');
  for (const r of rows) {
    const projectId = Number(r.project_id);
    const s = await getRefactorSettings(projectId);
    // 超期报告清理不受开关/间隔限制（淤塞防护始终生效）
    await expireStaleReports(projectId).catch(() => undefined);
    if (!s.enabled) continue;
    const last = await getLastScanAt(projectId);
    if (Date.now() - last < s.intervalDays * 86_400_000) continue;
    const pre = await scanPreconditions(projectId);
    if (!pre.ok) continue;
    await setLastScanAt(projectId);
    await scanProject(projectId).catch(() => undefined);
  }
}

/** 手动扫描（绕过间隔，保留其余前置；不受 enabled 开关影响——显式人工动作） */
export async function manualScan(projectId: number): Promise<{ planId: number | null; candidates: Array<{ filePath: string; blockedCount: number }>; reason?: string }> {
  const pre = await scanPreconditions(projectId);
  if (!pre.ok) throw new AdapterError('暂不能扫描：' + pre.reason);
  await setLastScanAt(projectId);
  return await scanProject(projectId);
}

/* ---------------- 审批 / 驳回 / 中止 ---------------- */

/** 批准（设计 §5.5）：reported→approved + 创建拆分需求 + 先写独占暂停再入队（P13） */
export async function approvePlan(planId: number, user: { id: number; username: string }, teamId?: string | null): Promise<RefactorPlanDto> {
  const plan = await loadPlan(planId);
  const projectId = Number(plan.project_id);
  if (plan.status !== 'reported') throw new AdapterError('只有待审批的报告可以批准');
  if ((await getPauseInfo(projectId)).state !== 'running') throw new AdapterError('产线非运行态（暂停/待暂停），不能启动独占拆分');
  const won = await transition(planId, ['reported'], 'approved', { approved_by: user.id });
  if (!won) throw new AdapterError('该报告已被处理（可能刚被批准/驳回/超期），请刷新');
  // 系统生成拆分需求（复用既有创建与编号口径；无资料/规范，天然跳过绑定与解析）
  const req = await createRequirement(projectId, {
    title: `热点文件拆分重构：${plan.file_path}`,
    description: (plan.report ?? '') + '\n\n---\n本需求由「并行度瓶颈分析」系统生成，独占执行（不与本项目其它需求并行）。',
    acceptance: '1. 行为等价，不夹带功能变更、不删除既有功能；2. 全部引用方已更新，构建通过；3. 代码已合入默认分支，任务结果携带合入证据（commit/MR 号）；4. 按功能簇拆分，降低需求间代码足迹重叠。',
    priority: 'P1',
    owner: 'system',
  }, undefined, { kind: 'system', reason: 'refactor-split' }); // REQ-2026-1764（设计 D4.10）：系统建需求 created 事件 operator
  // 先写暂停再入队：入队触发的 advanceProject 被闸门挡住，拆分条目只走豁免派发
  await setRefactorPause(projectId, planId);
  let entryId: number;
  try {
    const enq = await enqueueRequirement(req.code, { teamId: teamId ?? null, refactorPlanId: planId, operator: { kind: 'system', reason: 'refactor-plan' } });
    entryId = enq.entry.id;
  } catch (e) {
    // 入队失败：收敛 failed + 清除暂停，不留孤儿独占态
    await clearRefactorPause(projectId, planId);
    await transition(planId, ['approved'], 'failed', { error: ('入队失败：' + (e instanceof Error ? e.message : String(e))).slice(0, 500) });
    throw e;
  }
  await updateRefactorPauseEntry(projectId, planId, entryId);
  const evidence = { ...(plan.evidence ?? {}), pausedAt: new Date().toISOString() };
  await exec(
    'UPDATE refactor_plan SET requirement_id = $2, queue_entry_id = $3, evidence = $4::jsonb, updated_at = NOW() WHERE id = $1',
    [planId, req.id, entryId, JSON.stringify(evidence)]);
  await addRequirementEvent(req.id, 'refactor_planned', null,
    `独占拆分已批准（计划 #${planId}）：产线进入暂停保护，等待在途需求收敛后自动派发`, { planId, filePath: plan.file_path });
  await addProjectEvent(projectId, 'refactor_pause', user.username,
    { planId, filePath: plan.file_path, message: '批准热点拆分：产线进入重构独占暂停' }).catch(() => undefined);
  return toDto(await loadPlan(planId));
}

export async function rejectPlan(planId: number, user: { id: number; username: string }, note?: string): Promise<RefactorPlanDto> {
  const plan = await loadPlan(planId);
  if (plan.status !== 'reported') throw new AdapterError('只有待审批的报告可以驳回');
  const s = await getRefactorSettings(Number(plan.project_id));
  const won = await transition(planId, ['reported'], 'rejected', {
    error: (note ? '人工驳回：' + note : '人工驳回').slice(0, 500),
    cooldown_until: new Date(Date.now() + s.cooldownDays * 86_400_000),
  });
  if (!won) throw new AdapterError('该报告已被处理，请刷新');
  await addProjectEvent(Number(plan.project_id), 'refactor_abort', user.username,
    { planId, message: '驳回瓶颈分析报告' + (note ? '：' + note : '') }).catch(() => undefined);
  return toDto(await loadPlan(planId));
}

/** 中止（设计 §5.8，D4 逃生出口）：覆盖未派发（移除条目）与在途（取消任务）两阶段；
 *  统一收敛 aborted + 释放指向拆分需求的 pending 边（R8）+ 清除独占暂停 + 自动恢复 */
export async function abortPlan(planId: number, user: { id: number; username: string }, reason?: string): Promise<RefactorPlanDto> {
  const plan = await loadPlan(planId);
  const projectId = Number(plan.project_id);
  if (plan.status === 'analyzing') throw new AdapterError('瓶颈分析进行中，请稍候再操作');
  if (plan.status === 'finalizing') throw new AdapterError('拆分已完成，正在更新索引与依赖，请稍候（分钟级）');
  if (!ACTIVE_STATUSES.includes(plan.status)) throw new AdapterError('该计划已终态，无需中止');
  const s = await getRefactorSettings(projectId);
  const entryId = plan.queue_entry_id != null ? Number(plan.queue_entry_id) : null;
  if (entryId) {
    const entry = await queryOne<{ status: string }>('SELECT status FROM requirement_queue WHERE id = $1', [entryId]);
    if (entry?.status === 'sent') {
      await cancelQueueEntry(projectId, entryId, {
        reason: reason || '中止拆分重构', operator: { id: user.id, username: user.username },
      }).catch(() => undefined); // 已终态/并发收敛：继续统一收敛路径
    } else if (entry && entry.status !== 'completed' && entry.status !== 'cancelled') {
      await removeQueueEntry(projectId, entryId, { allowRefactor: true }).catch(() => undefined);
    }
  }
  // R8：释放指向拆分需求的全部 pending 边（pending 阶段移除条目无 cancelled 口径兜底，必须显式释放）
  if (plan.requirement_id != null) {
    await releaseDependenciesOnCancelledTarget(projectId, Number(plan.requirement_id)).catch(() => undefined);
  }
  const won = await transition(planId, ACTIVE_STATUSES, 'aborted', {
    error: (reason || '用户中止拆分').slice(0, 500),
    cooldown_until: new Date(Date.now() + s.cooldownDays * 86_400_000),
  });
  await clearRefactorPause(projectId, planId);
  if (won) {
    await addProjectEvent(projectId, 'refactor_abort', user.username,
      { planId, message: '中止拆分并恢复产线' + (reason ? '：' + reason : '') }).catch(() => undefined);
    if (plan.requirement_id != null) {
      await addRequirementEvent(Number(plan.requirement_id), 'refactor_aborted', null,
        `拆分已中止：${reason || '用户操作'}；产线已恢复自动派发`, { planId }).catch(() => undefined);
    }
  }
  void advanceProject(projectId).catch(() => undefined);
  return toDto(await loadPlan(planId));
}

/* ---------------- 独占对账（设计 §5.6/§5.7：DB 状态驱动，重启自愈） ---------------- */

/** 失败/取消收敛（D5 + R8）：任何终态都自动恢复，锁定不得比拆分任务长寿 */
async function convergeFailure(plan: PlanRow, reason: string): Promise<void> {
  const projectId = Number(plan.project_id);
  const planId = Number(plan.id);
  const s = await getRefactorSettings(projectId);
  const won = await transition(planId, ['approved', 'dispatched'], 'failed', {
    error: reason.slice(0, 500),
    cooldown_until: new Date(Date.now() + s.cooldownDays * 86_400_000),
  });
  if (!won) return; // 已被并发收敛（abort/另一次对账）
  if (plan.requirement_id != null) {
    await releaseDependenciesOnCancelledTarget(projectId, Number(plan.requirement_id)).catch(() => undefined);
    await addRequirementEvent(Number(plan.requirement_id), 'refactor_failed', null,
      `拆分任务失败：${reason}；产线已自动恢复（冷却期内不再自动立项）`, { planId }).catch(() => undefined);
  }
  await clearRefactorPause(projectId, planId);
  await addProjectEvent(projectId, 'refactor_resume', 'system',
    { planId, message: '拆分失败，产线自动恢复：' + reason }).catch(() => undefined);
  void advanceProject(projectId).catch(() => undefined);
}

/** finalizing 收敛链（D7/R1/R12）：合入证据闸门 → 全量重分析 → 自动恢复；30 分钟超时兜底照常恢复 */
async function finalizePlan(plan: PlanRow): Promise<void> {
  const projectId = Number(plan.project_id);
  const planId = Number(plan.id);
  const root = projectCodeRoot(projectId);
  const ev = (plan.evidence ?? {}) as {
    dispatchShas?: Record<string, string>; dispatchSymbols?: string[]; missingSymbols?: string[];
  };
  const finalizingMs = Date.now() - new Date(plan.updated_at).getTime();
  const timeout = finalizingMs > 30 * 60_000;
  // R1 闸门：head_sha 变化 + 热点文件形态变化（符号数骤降/文件消失）才证明拆分代码已合入
  const shas = await repoShas(projectId);
  const shaChanged = !!ev.dispatchShas && Object.keys(shas).some(k => shas[k] !== ev.dispatchShas![k]);
  let shapeChanged = false;
  if (shaChanged && !isIndexSyncing(projectId)) {
    const syms = await codegraph.fileSymbols(root, plan.file_path).catch(() => []);
    const before = ev.dispatchSymbols?.length ?? 0;
    shapeChanged = syms.length === 0 || (before > 0 && syms.length <= before * 0.5);
  }
  if (!(shaChanged && shapeChanged) && !timeout) return; // 等待合入/索引刷新，下轮再查
  if (isIndexSyncing(projectId) && !timeout) return; // 索引更新中：等新鲜索引再重分析
  // 全量重分析（best-effort：单条失败回退串行纪律，不扣押产线）
  await reanalyzeAllPending(projectId, { skipEntryId: plan.queue_entry_id != null ? Number(plan.queue_entry_id) : undefined })
    .catch(() => undefined);
  // R12 符号保全启发式校验（警示级：重命名/合并会误报，不硬阻断）
  const missing: string[] = [];
  if (ev.dispatchSymbols?.length) {
    for (const name of ev.dispatchSymbols.slice(0, 50)) {
      const hits = await codegraph.search(root, [name], 3).catch(() => []);
      if (!hits.some(t => t.hits.length > 0)) missing.push(name);
    }
  }
  const s = await getRefactorSettings(projectId);
  const won = await transition(planId, ['finalizing'], 'completed', {
    reanalyzed_at: new Date(),
    cooldown_until: new Date(Date.now() + s.cooldownDays * 86_400_000),
    evidence: { ...(plan.evidence ?? {}), missingSymbols: missing, finalizedByTimeout: timeout && !(shaChanged && shapeChanged) },
  });
  if (!won) return;
  await clearRefactorPause(projectId, planId);
  const warn = missing.length ? `；符号保全警示：${missing.slice(0, 10).join('、')} 未在索引中找到（可能重命名，请人工复核）` : '';
  if (plan.requirement_id != null) {
    await addRequirementEvent(Number(plan.requirement_id), 'refactor_completed', null,
      `拆分完成：代码索引与全部排队需求依赖已更新，产线自动恢复${warn}`, { planId, missingSymbols: missing }).catch(() => undefined);
  }
  await addProjectEvent(projectId, 'refactor_resume', 'system',
    { planId, message: '拆分完成，索引与依赖已刷新，产线自动恢复' + (timeout ? '（合入证据超时兜底）' : '') }).catch(() => undefined);
  void advanceProject(projectId).catch(() => undefined);
}

async function reconcileOne(projectId: number, planId: number, entryId: number | null, pauseState: string): Promise<void> {
  let plan = await queryOne<PlanRow>('SELECT * FROM refactor_plan WHERE id = $1', [planId]);
  // 孤儿守卫（P4）：计划不存在/已终态/非独占态 → 清除暂停，锁定不得比拆分任务长寿
  if (!plan || TERMINAL_STATUSES.includes(plan.status) || plan.status === 'analyzing' || plan.status === 'reported') {
    await clearRefactorPause(projectId, planId);
    return;
  }
  const s = await getRefactorSettings(projectId);
  const entry = entryId
    ? await queryOne<{ status: string; completed_at: Date | string | null }>('SELECT status, completed_at FROM requirement_queue WHERE id = $1', [entryId])
    : null;

  if (plan.status === 'approved') {
    if (!entry) {
      // 崩溃窗口兜底：暂停已写但条目未入队（approve 中途重启）→ 10 分钟后自动中止
      if (Date.now() - new Date(plan.updated_at).getTime() > 10 * 60_000) {
        await abortPlan(planId, { id: 0, username: 'system' }, '派发前条目缺失（启动/竞态兜底）').catch(() => undefined);
      }
      return;
    }
    if (entry.status === 'pending') {
      if (isDraining()) return; // drain 窗口跳过本轮，不置 failed（P10）
      // R5：drain 超时自动中止（黑灯无人介入兜底）
      const pausedAt = (plan.evidence as { pausedAt?: string } | null)?.pausedAt;
      if (pausedAt && Date.now() - Date.parse(pausedAt) > s.drainTimeoutHours * 3_600_000) {
        await abortPlan(planId, { id: 0, username: 'system' }, `等待在途需求收敛超过 ${s.drainTimeoutHours} 小时，自动中止`).catch(() => undefined);
        return;
      }
      if (pauseState !== 'paused') return; // 仍在 pausing：等在途收敛（既有 convergePausingProjects 落 paused）
      // R13 近似静默期：刚同步过的仓库等待合入沉淀
      if (s.quietMinutes > 0) {
        const recent = await queryOne<{ x: number }>(
          "SELECT 1 AS x FROM project_code_repo WHERE project_id = $1 AND enabled AND synced_at > NOW() - ($2 || ' minutes')::interval LIMIT 1",
          [projectId, s.quietMinutes]);
        if (recent) return;
      }
      // R10：派发前重验瓶颈——drain 期间队列可能已变化，瓶颈蒸发则取消本次拆分
      const blocked = await aggregateBlocked(projectId);
      if ((blocked.get(plan.file_path)?.size ?? 0) < s.minBlocked) {
        await abortPlan(planId, { id: 0, username: 'system' }, '瓶颈已消失（阻塞需求数低于阈值），取消本次拆分').catch(() => undefined);
        return;
      }
      const r = await dispatchRefactorEntry(projectId, entryId!, planId);
      if (r.action === 'dispatched') {
        // R1/R12 基线：派发时仓库 head_sha + 热点文件符号清单
        const root = projectCodeRoot(projectId);
        const [shas, syms] = await Promise.all([
          repoShas(projectId),
          codegraph.fileSymbols(root, plan.file_path).catch(() => []),
        ]);
        const evidence = { ...(plan.evidence ?? {}), dispatchShas: shas, dispatchSymbols: syms.map(x => x.name), dispatchedAt: new Date().toISOString() };
        const won = await transition(planId, ['approved'], 'dispatched', { team_task_id: r.taskId ?? null, evidence });
        if (won) {
          if (plan.requirement_id != null) {
            await addRequirementEvent(Number(plan.requirement_id), 'refactor_dispatched', null,
              `独占拆分已派发（taskId=${r.taskId}）：产线保持暂停保护，完成后自动更新索引与依赖并恢复`, { planId, taskId: r.taskId }).catch(() => undefined);
          }
          await addProjectEvent(projectId, 'refactor_dispatch', 'system',
            { planId, taskId: r.taskId, message: '在途需求已全部收敛，独占拆分任务自动派发' }).catch(() => undefined);
        }
      } else if (r.action === 'failed') {
        await convergeFailure(plan, '派发失败：' + (r.error || '未知错误'));
      }
      return;
    }
    if (entry.status === 'sent') {
      // 派发成功但计划转移竞态漏网：补同步 dispatched
      await transition(planId, ['approved'], 'dispatched');
      return;
    }
    if (entry.status === 'failed' || entry.status === 'cancelled') {
      await convergeFailure(plan, entry.status === 'failed' ? '拆分任务失败' : '拆分任务已取消');
      return;
    }
    if (entry.status === 'completed') {
      await transition(planId, ['approved'], 'finalizing');
      plan = await queryOne<PlanRow>('SELECT * FROM refactor_plan WHERE id = $1', [planId]);
      if (plan && plan.status === 'finalizing') await finalizePlan(plan);
    }
    return;
  }

  if (plan.status === 'dispatched') {
    if (!entry) { await convergeFailure(plan, '队列条目缺失'); return; }
    if (entry.status === 'completed') {
      const won = await transition(planId, ['dispatched'], 'finalizing');
      if (won) {
        plan = await queryOne<PlanRow>('SELECT * FROM refactor_plan WHERE id = $1', [planId]);
        if (plan && plan.status === 'finalizing') await finalizePlan(plan);
      }
      return;
    }
    if (entry.status === 'failed' || entry.status === 'cancelled') {
      await convergeFailure(plan, entry.status === 'failed' ? '拆分任务失败' : '拆分任务已取消');
    }
    // sent/pending：monitorHead 照常收敛，下轮再查
    return;
  }

  if (plan.status === 'finalizing') {
    await finalizePlan(plan);
  }
}

/** 每轮对账 owner=refactor 的 pause 行（挂 pollQueueOnce，best-effort：单项目失败不影响其它） */
export async function reconcileRefactorPauses(): Promise<void> {
  const rows = await query<{ key: string; value: { state?: string; planId?: number; entryId?: number } }>(
    "SELECT \"key\", value FROM app_setting WHERE \"key\" LIKE 'pause:p%' AND value->>'owner' = 'refactor'");
  for (const r of rows) {
    const projectId = Number(r.key.slice('pause:p'.length));
    if (!Number.isInteger(projectId) || projectId <= 0) continue;
    const planId = Number(r.value?.planId);
    if (!Number.isInteger(planId) || planId <= 0) {
      await exec('DELETE FROM app_setting WHERE "key" = $1', [r.key]);
      continue;
    }
    const entryId = Number(r.value?.entryId) > 0 ? Number(r.value.entryId) : null;
    await reconcileOne(projectId, planId, entryId, String(r.value?.state ?? '')).catch(() => undefined);
  }
}

/** 孤儿瓶颈分析修复（REQ-2026-1735 R2 Pod 化，设计 §5.2）：analyzing 是内存扫描态，归属进程消失后不可续跑。
 *  scope='stale' 只收敛「非本进程且心跳超时」或「NULL 历史遗留」；scope='own' 排水自收敛；
 *  off 回退档 scope='stale' 逐字旧全局 UPDATE。独占态由 DB 对账续做（现状语义不变）；条件 UPDATE 保证收敛恰 1 次。 */
export async function recoverStaleRefactorPlans(scope: RecoveryScope = 'stale'): Promise<number> {
  const reasons = RECOVERY_REASONS.refactor;
  if (!config.recoveryPodAware) {
    if (scope === 'own') return 0;
    return await exec(
      "UPDATE refactor_plan SET status = 'failed', error = $1, updated_at = NOW() WHERE status = 'analyzing'",
      [reasons.legacy]);
  }
  const ctx = recoveryContext();
  const params: unknown[] = scope === 'own' ? [reasons.drain] : [reasons.legacy, reasons.timeout];
  const where = scope === 'own'
    ? ownLeftoversWhere(ctx, 'status', 'analyzing', params)
    : staleOwnerWhere(ctx, 'status', 'analyzing', params);
  const errorExpr = scope === 'own' ? '$1' : 'CASE WHEN owner_pod IS NULL THEN $1 ELSE $2 END';
  return await exec(
    `UPDATE refactor_plan SET status = 'failed', error = ${errorExpr}, updated_at = NOW() WHERE ${where.sql}`,
    params);
}
