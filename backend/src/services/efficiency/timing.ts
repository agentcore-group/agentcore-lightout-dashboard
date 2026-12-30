// REQ-2026-1785（产线效能 be-data）：计时与阶段归纳纯函数（可独立单测，确定性，无 DB/无上游）。
// 区间并集直接复用 E02 execution-attempt-stats-service unionIntervals/unionMs（AC13 复用，不复制实现）；
// 阶段归一复用 stage-pipeline normalizeSubTask（角色→标题正则→未分类，不假定 ARCH 存在）。
// 纪律：缺失 null 不造数、未知不记 0；并行不重复计时（并集 ≤ 串行求和）；时间 UTC毫秒核算。

import { unionIntervals, unionMs, type Interval } from '../execution-attempt-stats-service';
import {
  normalizeSubTask, STAGE_PIPELINE, UNCLASSIFIED_STAGE,
} from '../stage-pipeline';
import type { NodeInfo } from '../review-timeline';
import type { AgentcoreTeamAgent } from '../../adapters/agentcore';
import type {
  EfficiencyOverall, EfficiencyCoarseSegment, EfficiencyStage, EfficiencyStep,
  EfficiencyTrackSegment, EfficiencyCriticalPath, CriticalPathNode, EfficiencyEvidenceRef,
} from './contract';
import { CRITICAL_PATH_RULE } from './contract';

export type { Interval };
export { unionIntervals, unionMs };

/* ---------------- 时间助手 ---------------- */

export const msOfIso = (v: string | null | undefined): number | null => {
  if (v == null || v === '') return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
};
export const isoOfMs = (ms: number | null): string | null => (ms == null ? null : new Date(ms).toISOString());

/** 区间裁剪到窗口（窗口未知不裁剪；非法/零长丢弃由 unionIntervals 承接） */
export function clipToWindow(list: Interval[], startMs: number | null, endMs: number | null): Interval[] {
  if (startMs == null || endMs == null || endMs <= startMs) return list;
  return list
    .map(iv => ({ start: Math.max(iv.start, startMs), end: Math.min(iv.end, endMs) }))
    .filter(iv => iv.end > iv.start);
}

/* ---------------- overall 三值（AC6/AC7 核心口径） ---------------- */

/** 并行口径三值纯计算：
 * - serialSumMs = Σ(每轨并集)——轨内重叠不重复累加（同一 QA 任务首次验收+返修+复验合并）；
 * - parallelTotalMs = 全部轨区间并集——跨轨重叠亦不重复累加（复审内的前端处理不能相加）；
 * - wallClockMs = 窗口跨度（起止缺失 → null，不造数）；
 * 恒有 parallelTotalMs ≤ serialSumMs；窗口已知时区间裁剪到窗口 → parallelTotalMs ≤ wallClockMs。
 * 无任何区间证据 → parallelTotalMs/serialSumMs 均 null（绝不记 0）。 */
export function computeTiming(
  tracks: Interval[][],
  windowStartMs: number | null,
  windowEndMs: number | null,
): { wallClockMs: number | null; parallelTotalMs: number | null; serialSumMs: number | null } {
  const wallClockMs = windowStartMs != null && windowEndMs != null && windowEndMs > windowStartMs
    ? windowEndMs - windowStartMs : null;
  const clipped = tracks.map(t => clipToWindow(t, windowStartMs, windowEndMs));
  const all = clipped.flat();
  if (all.length === 0) {
    return { wallClockMs, parallelTotalMs: null, serialSumMs: null };
  }
  const serialSumMs = clipped.reduce((s, t) => s + unionMs(t), 0);
  const parallelTotalMs = unionMs(all);
  return { wallClockMs, parallelTotalMs, serialSumMs };
}

/** overall 组装（coverage/notes 由服务层裁决传入） */
export function buildOverall(
  tracks: Interval[][],
  windowStartMs: number | null,
  windowEndMs: number | null,
  coverage: EfficiencyOverall['coverage'],
  notes: string[],
): EfficiencyOverall {
  return { ...computeTiming(tracks, windowStartMs, windowEndMs), coverage, notes };
}

/* ---------------- 并行标记 / 关联角色 ---------------- */

export interface TimedSpan { key: string; startMs: number | null; endMs: number | null }

/** 严格重叠（交集 >0）判定；任一端缺失 → 不判并行（不猜测） */
function overlaps(a: TimedSpan, b: TimedSpan): boolean {
  if (a.startMs == null || a.endMs == null || b.startMs == null || b.endMs == null) return false;
  return a.startMs < b.endMs && b.startMs < a.endMs;
}

/** 并行分轨标记：与其他分段存在时间重叠 → parallel=true */
export function markParallel<T extends TimedSpan>(segments: T[]): boolean[] {
  return segments.map(s => segments.some(o => o.key !== s.key && overlaps(s, o)));
}

/** 区间内并行活动的其他角色（去重、排除自身与 unknown/null；无证据 → []，不猜测） */
export function relatedRolesDuring(
  startMs: number | null, endMs: number | null,
  tracks: Array<{ role: string | null; startMs: number; endMs: number }>,
  excludeRole: string | null,
): string[] {
  if (startMs == null || endMs == null || endMs <= startMs) return [];
  const out = new Set<string>();
  for (const t of tracks) {
    if (!t.role || t.role === 'unknown' || t.role === excludeRole) continue;
    if (t.startMs < endMs && startMs < t.endMs) out.add(t.role);
  }
  return [...out].sort();
}

/* ---------------- 粗时间轴分段 ---------------- */

export interface CoarseInput {
  key: string;
  name: string | null;
  role: string | null;
  startMs: number | null;
  endMs: number | null;
  subtaskId: string | null;
  stage: string | null;
  status: string | null;
  evidenceRefs: EfficiencyEvidenceRef[];
}

/** 粗分段组装：时长按真实起止差（比例渲染依据）；缺失 null；按开始时间升序（缺失排最后，同刻 key 升序） */
export function buildCoarse(inputs: CoarseInput[]): EfficiencyCoarseSegment[] {
  const sorted = [...inputs].sort((a, b) => {
    if (a.startMs != null && b.startMs != null) return a.startMs - b.startMs || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    if (a.startMs != null) return -1;
    if (b.startMs != null) return 1;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
  const flags = markParallel(sorted);
  return sorted.map((s, i) => ({
    key: s.key,
    name: s.name,
    role: s.role,
    startAt: isoOfMs(s.startMs),
    endAt: isoOfMs(s.endMs),
    durationMs: s.startMs != null && s.endMs != null && s.endMs >= s.startMs ? s.endMs - s.startMs : null,
    parallel: flags[i],
    evidenceRefs: s.evidenceRefs,
    subtaskId: s.subtaskId,
    stage: s.stage,
    status: s.status,
  }));
}

/* ---------------- 关键路径（确定性骨干链，推断标注） ---------------- */

export interface CriticalInput {
  key: string;
  name: string | null;
  role: string | null;
  startMs: number | null;
  endMs: number | null;
  evidenceRefs: EfficiencyEvidenceRef[];
}

/** 骨干链推导（冻结规则 CRITICAL_PATH_RULE）：自最早分段起，依次选取开始不早于上一段结束的最早分段
 *  （同刻取更长者，再同刻按 key 稳定兜底）；并行重叠分段不入链；缺时间分段不参与（不猜先后）。
 *  相对时刻 = startMs − scopeStartMs（scope 起点缺失时以链首为 0 点并披露）。 */
export function deriveCriticalPath(inputs: CriticalInput[], scopeStartMs: number | null): EfficiencyCriticalPath {
  const timed = inputs.filter((s): s is CriticalInput & { startMs: number; endMs: number } =>
    s.startMs != null && s.endMs != null && s.endMs > s.startMs);
  const skipped = inputs.length - timed.length;
  const notes: string[] = [];
  if (skipped > 0) notes.push(`${skipped} 个分段缺少起止时间证据：不参与关键路径推导（不猜先后）`);
  const sorted = [...timed].sort((a, b) => a.startMs - b.startMs || b.endMs - a.endMs || (a.key < b.key ? -1 : 1));
  const nodes: CriticalPathNode[] = [];
  let cur: (CriticalInput & { startMs: number; endMs: number }) | null = null;
  const used = new Set<string>();
  while (true) {
    const next: (CriticalInput & { startMs: number; endMs: number }) | null = cur == null
      ? (sorted.find(s => !used.has(s.key)) ?? null)
      : (sorted.find(s => !used.has(s.key) && s.startMs >= cur!.endMs) ?? null);
    if (!next) break;
    used.add(next.key);
    const base = scopeStartMs ?? sorted[0]?.startMs ?? next.startMs;
    nodes.push({
      seq: nodes.length + 1,
      key: next.key,
      name: next.name,
      role: next.role,
      startAt: new Date(next.startMs).toISOString(),
      endAt: new Date(next.endMs).toISOString(),
      relativeStartMs: Math.max(0, next.startMs - base),
      durationMs: next.endMs - next.startMs,
      evidenceRefs: next.evidenceRefs,
    });
    cur = next;
  }
  if (scopeStartMs == null && nodes.length > 0) notes.push('scope 起点缺失：相对时刻以链首分段为 0 点（披露，不造数）');
  return {
    nodes,
    totalMs: nodes.length > 0 ? nodes.reduce((s, n) => s + n.durationMs, 0) : null,
    rule: CRITICAL_PATH_RULE,
    notes,
  };
}

/* ---------------- 角色别名归一（兼容历史六角色 / 当前五角色） ---------------- */

/** 英文短角色 → 中文岗位角色（ROLE_STAGE 事实源键）。历史六角色 tl/arch/be/fe/qa/deployer 与
 *  当前五角色（无 arch）均覆盖；未知角色不映射（回落标题正则/未分类，不造语义）。
 *  本映射仅用于阶段归纳前的角色归一，不改写团队快照与既有 ROLE_STAGE。 */
export const ROLE_ALIASES: Record<string, string> = {
  tl: '领队', leader: '领队',
  arch: '架构师', architect: '架构师',
  be: '后端开发', backend: '后端开发',
  fe: '前端开发', frontend: '前端开发',
  dev: '开发', developer: '开发',
  qa: '测试', tester: '测试', test: '测试',
  deployer: '部署', deploy: '部署', ops: '运维',
  pm: '需求分析', product: '需求分析', analysis: '需求分析',
};

/** 团队快照角色归一（additive 扩展：仅替换可识别别名，其余原样；不改动入参数组） */
export function normalizeAgentsRole(agents: AgentcoreTeamAgent[]): AgentcoreTeamAgent[] {
  return agents.map(a => {
    const canonical = a.role ? ROLE_ALIASES[a.role.toLowerCase()] : undefined;
    return canonical ? { ...a, role: canonical } : a;
  });
}

/* ---------------- 阶段动态归纳 ---------------- */

export interface StageStepInput {
  key: string;
  subtaskId: string | null;
  name: string | null;
  /** 指派对象 userId（角色匹配权威）；缺失空串 */
  userId: string;
  /** 指派对象 displayName（退化匹配）；缺失空串 */
  displayName: string;
  role: string | null;
  agentId: string | null;
  status: string | null;
  startMs: number | null;
  endMs: number | null;
  waitingMs: number | null;
  executionMs: number | null;
  segments: EfficiencyTrackSegment[];
  evidenceRefs: EfficiencyEvidenceRef[];
  notes: string[];
}

/** 步骤活动区间（segments 优先；无分段证据时回落步骤跨度并披露——不推断等待） */
export function stepIntervals(step: StageStepInput): Interval[] {
  const segs = step.segments
    .map(s => ({ start: msOfIso(s.startAt), end: msOfIso(s.endAt) }))
    .filter((iv): iv is Interval => iv.start != null && iv.end != null && iv.end > iv.start);
  if (segs.length > 0) return segs;
  if (step.startMs != null && step.endMs != null && step.endMs > step.startMs) {
    return [{ start: step.startMs, end: step.endMs }];
  }
  return [];
}

/** 阶段动态归纳（复用 normalizeSubTask：角色→标题正则→未分类；不假定 ARCH 存在、返修可多次）：
 *  - 仅输出实际出现的阶段（空阶段不造）；按首次出现时间升序（缺时间排最后）；
 *  - 同一阶段键的多次出现（返修/复验子任务）归入同一阶段桶，步骤保留各自分段（不合并丢弃）；
 *  - 阶段时长 = 步骤活动区间并集（并行不重复计时）；serialSumMs = Σ 步骤并集（对照值）；
 *  - stageSource：全部步骤同源取该源，混合取 mixed。 */
export function induceStages(steps: StageStepInput[], agents: AgentcoreTeamAgent[]): EfficiencyStage[] {
  const normalizedAgents = normalizeAgentsRole(agents);
  const buckets = new Map<string, { steps: EfficiencyStep[]; inputs: StageStepInput[]; sources: Set<string>; firstMs: number | null }>();
  for (const step of steps) {
    const info: NodeInfo = {
      subTaskId: step.subtaskId ?? step.key,
      title: step.name ?? '',
      planNodeId: null,
      status: step.status ?? '',
      role: step.displayName,
      userId: step.userId,
      assigneeType: '',
      createdAt: step.startMs,
      updatedAt: null,
      assignedAt: step.startMs,
      completedAt: step.endMs,
      events: [],
      blockedCount: 0,
    };
    const norm = normalizeSubTask(info, normalizedAgents);
    let bucket = buckets.get(norm.stage);
    if (!bucket) {
      bucket = { steps: [], inputs: [], sources: new Set(), firstMs: null };
      buckets.set(norm.stage, bucket);
    }
    bucket.sources.add(norm.stageSource);
    if (step.startMs != null && (bucket.firstMs == null || step.startMs < bucket.firstMs)) bucket.firstMs = step.startMs;
    bucket.inputs.push(step);
    bucket.steps.push({
      key: step.key,
      subtaskId: step.subtaskId,
      name: step.name,
      role: step.role ?? (norm.assigneeRole || null),
      agentId: step.agentId,
      status: step.status,
      startAt: isoOfMs(step.startMs),
      endAt: isoOfMs(step.endMs),
      durationMs: step.startMs != null && step.endMs != null && step.endMs >= step.startMs ? step.endMs - step.startMs : null,
      waitingMs: step.waitingMs,
      executionMs: step.executionMs,
      segments: step.segments,
      evidenceRefs: step.evidenceRefs,
      notes: step.notes,
    });
  }
  const defs = new Map([...STAGE_PIPELINE, UNCLASSIFIED_STAGE].map(d => [d.key, d]));
  const ordered = [...buckets.entries()].sort((a, b) => {
    const ta = a[1].firstMs; const tb = b[1].firstMs;
    if (ta != null && tb != null) return ta - tb || (a[0] < b[0] ? -1 : 1);
    if (ta != null) return -1;
    if (tb != null) return 1;
    return a[0] < b[0] ? -1 : 1;
  });
  return ordered.map(([key, bucket]) => {
    const def = defs.get(key) ?? UNCLASSIFIED_STAGE;
    const allIntervals = bucket.inputs.flatMap(stepIntervals);
    const serialSumMs = bucket.inputs.reduce((s, st) => {
      const ivs = stepIntervals(st);
      return ivs.length > 0 ? s + unionMs(ivs) : s;
    }, 0);
    const hasEvidence = allIntervals.length > 0;
    const spans = bucket.inputs.map(st => ({ key: st.key, startMs: st.startMs, endMs: st.endMs }));
    const starts = bucket.inputs.map(s => s.startMs).filter((x): x is number => x != null);
    const ends = bucket.inputs.map(s => s.endMs).filter((x): x is number => x != null);
    const notes: string[] = [];
    if (!hasEvidence) notes.push('阶段内无活动区间证据：时长未知（不记 0，不推断等待）');
    if (bucket.sources.has('none')) notes.push('含未分类步骤（角色/标题均无法归一）：不猜阶段语义');
    const source = bucket.sources.size === 1 ? [...bucket.sources][0] as EfficiencyStage['stageSource'] : 'mixed';
    return {
      key,
      label: def.label,
      stageSource: source,
      startAt: starts.length > 0 ? isoOfMs(Math.min(...starts)) : null,
      endAt: ends.length > 0 ? isoOfMs(Math.max(...ends)) : null,
      durationMs: hasEvidence ? unionMs(allIntervals) : null,
      serialSumMs: hasEvidence ? serialSumMs : null,
      parallel: markParallel(spans).some(Boolean),
      steps: bucket.steps,
      notes,
    };
  });
}

/* ---------------- 分段去重（Trace/Span 去重纪律的分段侧） ---------------- */

/** 活动分段去重：同 (subtaskId, startAt, endAt, role, agentId) 仅保留一条（事实行与回放重叠证据不重复计时） */
export function dedupeTrackSegments(segments: EfficiencyTrackSegment[]): EfficiencyTrackSegment[] {
  const seen = new Set<string>();
  const out: EfficiencyTrackSegment[] = [];
  for (const s of segments) {
    const key = [s.subtaskId ?? '', s.startAt, s.endAt, s.role ?? '', s.agentId ?? ''].join('\u0000');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out.sort((a, b) => a.startAt.localeCompare(b.startAt) || a.endAt.localeCompare(b.endAt));
}