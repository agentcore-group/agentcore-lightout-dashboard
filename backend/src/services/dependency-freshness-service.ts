import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { analyzeQueueEntry } from './requirement-dependency-service';
import { isIndexSyncing } from './code-index-service';
import { isDraining } from './runtime-state';

/**
 * 依赖图谱保鲜（docs/design/2026-12-17-dependency-freshness-periodic-reanalysis.md）：
 * 排队需求依赖关系的周期性重分析——分析成功（dep_status='done'）的条目从此不再重算，
 * 而代码持续合入，足迹/依赖边会过期（假依赖卡队列 / 假并行引冲突 / 候选集漂移）。
 *
 * 触发模型（D1）：变化驱动为主 + 超龄兜底——分析时 footprint.base 记录各启用仓库 head_sha 基线，
 * 当前 head_sha 与基线不一致（或基线缺失/超龄）才重分析；不能用 indexed_at 判变化（每次刷新都更新）。
 * 事件纪律（D2）：trigger='refresh' 走 edge-diff——auto 边集无变化静默刷新，有增删才写 dep_refreshed。
 * 机会主义（D3）：索引未建/更新中/引擎不可用一律跳过，不现场建索引；每轮 ≤ maxPerCycle 条串行。
 * 开关与周期统一契约：默认关闭（opt-in）、保存即生效（每轮读 DB）、关闭只停新触发不中止在途、
 * 手动触发不受开关影响（显式人工动作）。
 */

export interface DepRefreshSettings {
  enabled: boolean;
  /** 检查间隔（分钟）：距上次检查 ≥ N 分钟才执行一轮漂移检测 */
  intervalMinutes: number;
  /** 超龄兜底（小时）：dep_analyzed_at 早于 NOW()-N 即重分析 */
  maxAgeHours: number;
  /** 每项目每轮重分析条数上限 */
  maxPerCycle: number;
}

const DEFAULTS: DepRefreshSettings = { enabled: false, intervalMinutes: 5, maxAgeHours: 24, maxPerCycle: 10 };
const KEY_PREFIX = 'dep_refresh:p';
const settingsKey = (projectId: number): string => KEY_PREFIX + projectId;

/** 读配置：无行/非法值读时回落默认（仿 auto_review 先例；默认关闭，三单统一纪律） */
export async function getDepRefreshSettings(projectId: number): Promise<DepRefreshSettings> {
  const row = await queryOne<{ value: Partial<DepRefreshSettings> }>(
    'SELECT value FROM app_setting WHERE "key" = $1', [settingsKey(projectId)]);
  const v = row?.value ?? {};
  const int = (x: unknown, fallback: number, min: number, max: number): number => {
    const n = Number(x);
    return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
  };
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : DEFAULTS.enabled,
    intervalMinutes: int(v.intervalMinutes, DEFAULTS.intervalMinutes, 1, 1440),
    maxAgeHours: int(v.maxAgeHours, DEFAULTS.maxAgeHours, 1, 720),
    maxPerCycle: int(v.maxPerCycle, DEFAULTS.maxPerCycle, 1, 50),
  };
}

export async function setDepRefreshSettings(projectId: number, s: DepRefreshSettings): Promise<void> {
  if (typeof s.enabled !== 'boolean') throw new AdapterError('保鲜开关须为布尔值');
  if (!Number.isInteger(s.intervalMinutes) || s.intervalMinutes < 1 || s.intervalMinutes > 1440) {
    throw new AdapterError('检查间隔须为 1–1440 的整数（分钟）');
  }
  if (!Number.isInteger(s.maxAgeHours) || s.maxAgeHours < 1 || s.maxAgeHours > 720) {
    throw new AdapterError('超龄兜底须为 1–720 的整数（小时）');
  }
  if (!Number.isInteger(s.maxPerCycle) || s.maxPerCycle < 1 || s.maxPerCycle > 50) {
    throw new AdapterError('每轮上限须为 1–50 的整数');
  }
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    [settingsKey(projectId), JSON.stringify(s)]);
}

/** 节流内存态（重启重置 → 首轮即查；检查本身是一条小 SQL，重置无害，设计 D6） */
const lastCheckAt = new Map<number, number>();

/** 前置（设计 §3.4）：索引 ready 且非 syncing、非重构活跃、非 drain；不满足如实返回原因，绝不阻塞队列 */
async function preconditions(projectId: number): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (isDraining()) return { ok: false, reason: '服务停机排水中' };
  const idx = await queryOne<{ indexed_at: Date | string | null }>(
    'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
  if (!idx?.indexed_at) return { ok: false, reason: '代码索引未建立' };
  if (isIndexSyncing(projectId)) return { ok: false, reason: '代码索引更新中' };
  // 重构活跃（pause owner=refactor 或活跃计划）：全量重分析由拆分收敛链负责，避免双跑（D7）
  const pause = await queryOne<{ value: { owner?: string } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['pause:p' + projectId]);
  if (pause?.value?.owner === 'refactor') return { ok: false, reason: '重构独占执行中' };
  const plan = await queryOne<{ id: number }>(
    "SELECT id FROM refactor_plan WHERE project_id = $1 AND status IN ('analyzing','reported','approved','dispatched','finalizing') LIMIT 1",
    [projectId]);
  if (plan) return { ok: false, reason: '存在活跃拆分计划' };
  return { ok: true };
}

interface DriftRow {
  id: number;
  footprint: { files?: unknown[]; base?: Record<string, string> } | null;
  dep_analyzed_at: Date | string | null;
}

/** 漂移检测（设计 §3.3）：base 缺失 / 仓库集或 head_sha 不一致 / 超龄 → 重分析；manual 绕过漂移判定（仍受上限） */
async function driftEntryIds(projectId: number, s: DepRefreshSettings, manual: boolean): Promise<number[]> {
  const rows = await query<DriftRow>(
    "SELECT id, footprint, dep_analyzed_at FROM requirement_queue " +
    "WHERE project_id = $1 AND status = 'pending' AND dep_status = 'done' " +
    'ORDER BY dep_analyzed_at ASC NULLS FIRST LIMIT 200', [projectId]);
  if (!rows.length) return [];
  const repos = await query<{ provider: string; repo_id: string; head_sha: string }>(
    'SELECT provider, repo_id, head_sha FROM project_code_repo WHERE project_id = $1 AND enabled', [projectId]);
  const cur: Record<string, string> = {};
  for (const r of repos) cur[r.provider + '|' + r.repo_id] = r.head_sha;
  const curKeys = Object.keys(cur).sort().join(',');
  const ageMs = s.maxAgeHours * 3_600_000;
  const out: number[] = [];
  for (const r of rows) {
    if (manual) { out.push(Number(r.id)); continue; }
    const base = r.footprint?.base;
    const aged = !r.dep_analyzed_at || Date.now() - new Date(r.dep_analyzed_at).getTime() > ageMs;
    let drift = !base || aged;
    if (!drift && base) {
      // 仓库增删（键集变化）与 head_sha 变化都算漂移
      drift = Object.keys(base).sort().join(',') !== curKeys
        || Object.entries(cur).some(([k, v]) => base[k] !== v);
    }
    if (drift) out.push(Number(r.id));
  }
  return out.slice(0, s.maxPerCycle);
}

export interface DepRefreshResult { refreshed: number; skipped: number; reasons: string[] }

/** 执行一轮保鲜（手动触发入口同函数）：前置不满足如实返回原因；逐条串行，单条失败不中断 */
export async function refreshProjectDependencies(projectId: number, opts?: { manual?: boolean }): Promise<DepRefreshResult> {
  const s = await getDepRefreshSettings(projectId);
  const pre = await preconditions(projectId);
  if (!pre.ok) return { refreshed: 0, skipped: 0, reasons: [pre.reason] };
  const ids = await driftEntryIds(projectId, s, !!opts?.manual);
  let refreshed = 0;
  const reasons: string[] = [];
  for (const id of ids) {
    try {
      await analyzeQueueEntry(id, { trigger: 'refresh' });
      refreshed++;
    } catch (e) {
      reasons.push(`条目 ${id}：${(e instanceof Error ? e.message : String(e)).slice(0, 200)}`);
    }
  }
  return { refreshed, skipped: reasons.length, reasons };
}

/** 周期入口：挂 pollQueueOnce 既有 30s 循环（不新增定时器）；enabled + intervalMinutes 节流/项目。
 *  best-effort：单项目失败不影响其它项目，下轮自愈；绝不阻塞队列轮询 */
export async function maybeRefreshStaleDependencies(): Promise<void> {
  if (isDraining()) return;
  const rows = await query<{ project_id: number }>(
    "SELECT DISTINCT project_id FROM requirement_queue WHERE status = 'pending'");
  for (const r of rows) {
    const projectId = Number(r.project_id);
    const s = await getDepRefreshSettings(projectId);
    if (!s.enabled) continue;
    const last = lastCheckAt.get(projectId) ?? 0;
    if (Date.now() - last < s.intervalMinutes * 60_000) continue;
    lastCheckAt.set(projectId, Date.now());
    await refreshProjectDependencies(projectId).catch(() => undefined);
  }
}
