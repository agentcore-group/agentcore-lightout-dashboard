// REQ-2026-1761（设计 docs/design/2026-12-27-req-2026-1761/design.md §2/§3）：
// 批量下发「确认前」只读就绪预检组装服务——六项检查结论 / 四类分类 / 原因码聚合 / 前置链接 / 队列快照时间。
// 两段结构与 getQueueDiagnostics 同构（REQ-2026-1596 D14 只读范式 / mcp-host probe()「不改变运行态」语义）：
//   getBatchPrecheck —— IO 包装，仅既有只读读取器（全部 SELECT）+ 两条与 enqueue 前置校验同表同序的项目级只读 SELECT；
//   computeBatchPrecheck —— 纯函数组装，脱库单测入口（node:test + dist require 先例）。
// 零写副作用（B6 源级断言冻结）：不调用 exec / 任何 INSERT/UPDATE/DELETE、addRequirementEvent、enqueueRequirement、
// advanceProject、analyzeQueueEntry、triggerParseOnEnqueue、bindQueue*、releaseDependency*、claimHead、dispatch*、monitorHead；
// 不创建/取消/恢复任何任务或子任务；不改权限/调度/队列条目。
// 预检结果不是放行凭证：batch-send 服务端逐条复核语义逐字节冻结（设计 §6，AC8）；提交路径不 import 本服务。
import { z } from 'zod';
import { findRequirement, statusLabelOf } from './requirement-service';
import { computeSlots, countOccupied, type OccupiedWaitRow } from './queue-dispatch-rules';
// 类型仅编译期消费（运行期擦除，不触发模块加载）
import type { ProjectPauseState } from './project-pause-service';
import type { DependencyStateDto } from './requirement-dependency-service';
// IO 读取器模块（queue-store/queue-settings/project-pause-service/requirement-dependency-service/
// lease-wait-service/workflow-engine）在 getBatchPrecheck 调用时经动态 import 延迟加载（commonjs 编译为
// 调用期 require）：本服务被 routes/requirements 顶层 import，若静态引入上述模块会在模块加载期连带加载
// queue-observation（其加载期向 requirement-service 注册读取器），与既有测试对 requirement-service 的
// 部分替身注入产生加载时序交互。延迟加载保持运行期读取器与调用语义逐字不变（设计 §3.1 同源口径），
// 仅把加载时机从 import 期移到调用期；未被调用的路径零加载、零副作用。

/* ---------- 请求契约（设计 §2.2，BE 定义即契约；路由层 import 消费，单测直接 parse） ---------- */

/** REQ-2026-1761：批量就绪预检请求体——与 batchSendBody 同口径（≤50、teamId 可选）；
 *  不含 workflowDefinitionId（路由层显式 422，见设计 §2.1）；未知键 zod 剥离。 */
export const precheckBody = z.object({
  requirementIds: z.array(z.coerce.number().int().positive())
    .min(1, '请至少选择一条需求').max(50, '单次最多批量下发 50 条'),
  teamId: z.string().max(64).optional(),
});

/* ---------- 响应契约（设计 §2.3；成功包络 {ok:true,...} 由路由层包装） ---------- */

const precheckCheckStatus = z.object({
  ok: z.boolean(), current: z.string().nullable(), label: z.string().nullable(),
});
const precheckCheckTeamAuth = z.object({
  ok: z.boolean(), resolution: z.enum(['explicit', 'first-team', 'none']),
});
const precheckCheckInQueue = z.object({
  ok: z.boolean(),                       // ok = 不在队（可入队；cancelled 历史行可复用重入队）
  entryId: z.number().int().nullable(),
  entryStatus: z.string().nullable(),    // pending/sent/completed/failed/cancelled/round_done
  pendingRank: z.number().int().nullable(),
});
const precheckCheckDeps = z.object({
  ok: z.boolean(),                       // ok = 无已知未满足强边
  willAnalyze: z.boolean(),              // 入队后将（重新）自动分析依赖
  knownUnsatisfied: z.array(z.object({
    requirementId: z.number().int(), code: z.string(), title: z.string(),
  })),
});
const precheckCheckTeamBinding = z.object({
  ok: z.boolean(), teamId: z.string().nullable(), teamName: z.string().nullable(),
  workspaceId: z.string().nullable(),
});
const precheckCheckCapacity = z.object({
  ok: z.boolean(),                       // ok = slots>0 且 pauseState==='running'
  slots: z.number().int(), pauseState: z.enum(['running', 'pausing', 'paused']),
});
export const precheckItemSchema = z.object({
  requirementId: z.number().int(),
  code: z.string().nullable(), title: z.string().nullable(),
  classification: z.enum(['submit-ready', 'queueable', 'blocked', 'unknown']),
  reasonCodes: z.array(z.string()),      // blocked/unknown/queueable ≥1；submit-ready 恒 []
  notes: z.array(z.string()),            // 信息码（设计 §3.4），不影响分类
  checks: z.object({
    status: precheckCheckStatus, teamAuth: precheckCheckTeamAuth,
    inQueue: precheckCheckInQueue, deps: precheckCheckDeps,
    teamBinding: precheckCheckTeamBinding, capacity: precheckCheckCapacity,
  }),
  links: z.object({
    detail: z.string().nullable(),       // REQ_NOT_FOUND / CHECK_ERROR 时 null
    queue: z.string(), team: z.string(), deps: z.string(),
  }),
  error: z.string().nullable(),          // CHECK_ERROR 时的中文 detail
});
export const precheckResponseSchema = z.object({
  ok: z.literal(true),
  projectId: z.number().int(),
  requestTeamId: z.string().nullable(),  // 入参回显（FE teamId 守卫比对键）
  teamId: z.string().nullable(),         // 解析后的目标团队（显式命中/首团队/null）
  teamName: z.string().nullable(),
  teamResolution: z.enum(['explicit', 'first-team', 'none']),
  snapshotAt: z.string(),                // ISO 组装时刻 = 队列快照时间
  queue: z.object({
    maxParallel: z.number().int(), sentCount: z.number().int(),
    occupiedCount: z.number().int(), slots: z.number().int(),
    pendingCount: z.number().int(), activeCount: z.number().int(),
    pauseState: z.enum(['running', 'pausing', 'paused']),
  }),
  summary: z.object({
    total: z.number().int(), submitReady: z.number().int(),
    queueable: z.number().int(), blocked: z.number().int(), unknown: z.number().int(),
  }),
  reasons: z.array(z.object({
    code: z.string(), label: z.string(), count: z.number().int(),
    requirementIds: z.array(z.number().int()),
  })),
  items: z.array(precheckItemSchema),
});

/** 服务返回 DTO = 响应契约去掉路由层包装的 ok 键（zod 推导，契约与类型构造性同源） */
export type BatchPrecheckDto = Omit<z.infer<typeof precheckResponseSchema>, 'ok'>;
export type BatchPrecheckItem = z.infer<typeof precheckItemSchema>;

/* ---------- 原因码表（设计 §3.4 冻结；label 服务端中文，FE 直接渲染） ---------- */

export const PRECHECK_REASON_LABELS: Record<string, string> = {
  STATUS_NOT_REVIEW: '状态不可下发',
  ALREADY_QUEUED: '已在需求队列',
  TEAM_NOT_IMPORTED: '目标团队未导入',
  NO_TEAM_BINDING: '项目未绑定团队',
  REQ_NOT_FOUND: '需求不存在',
  REQ_NOT_IN_PROJECT: '需求不属于本项目',
  CAPACITY_FULL: '并行容量已满',
  PROJECT_PAUSED: '产线暂停中',
  DEPS_UNSATISFIED: '已知依赖未满足',
  CHECK_ERROR: '检查失败',
};

/** 信息码（notes[]，不参与分类与原因聚合；设计 §3.2「notes+=DEP_ANALYSIS_ON_ENQUEUE」口径——
 *  notes 承载信息码本体，中文文案由本表给出供 FE 镜像渲染，与 reasons[].label 服务端直渲口径区分） */
export const PRECHECK_NOTE_LABELS: Record<string, string> = {
  DEP_ANALYSIS_ON_ENQUEUE: '入队后将自动分析依赖，若存在未满足依赖将排队等待',
  FIRST_TEAM_FALLBACK: '未指定团队，将回落项目首团队',
  CANCELLED_REUSE: '存在已取消历史队列行，将复用该行重新入队',
};

/* ---------- 纯函数输入（结构子集，QueueRow/ReqRow 可赋值；合成 fixture 脱库单测） ---------- */

/** findRequirement 行的最小结构子集（判定只消费五字段） */
export interface PrecheckReqRef { id: number; code: string; title: string; status: string; project_id: number }
/** 队列全状态行引用（重复判定需全状态，含 cancelled/completed 历史；与 enqueue existing 查询同列） */
export interface PrecheckQueueRef { id: number; position: number; status: string }
/** 单条事实（IO 包装组装；error 非空 = 该条读取异常 → unknown[CHECK_ERROR] 隔离，不失败整批） */
export interface PrecheckItemFacts {
  requirementId: number;
  row: PrecheckReqRef | null;
  existing: PrecheckQueueRef | null;
  /** pending 既有行的真实排队位次（countPendingAhead+1 口径，IO 侧计算）；非 pending 恒 null */
  pendingRank: number | null;
  /** 既有队列行的依赖边（loadDependencyStates 按 entry_id）；纯函数仅消费 cancelled 复用行的 manual 强边 */
  depEdges: DependencyStateDto[];
  error: string | null;
}
/** 已导入团队行（project_agent_team ORDER BY id，与 enqueue 团队绑定同表同序） */
export interface PrecheckTeamRef { team_id: string; team_name: string; workspace_id: string }
/** 项目级队列快照事实（占用口径与 dispatchReadyEntries/getQueueDiagnostics 同源传参） */
export interface PrecheckQueueFacts {
  activeRows: Array<{ id: number | string; status: string }>;
  maxParallel: number;
  pauseState: ProjectPauseState;
  activeWaits: OccupiedWaitRow[];
  workflowWaitingEntryIds: Array<number | string>;
}
export interface PrecheckInput {
  projectId: number;
  requestTeamId: string | null;
  facts: PrecheckItemFacts[];
  teamRows: PrecheckTeamRef[];
  queue: PrecheckQueueFacts;
  now: string;
}

/* ---------- 纯函数组装（设计 §3.3 分类优先级 + §2.3 不变式；零 IO） ---------- */

export function computeBatchPrecheck(input: PrecheckInput): BatchPrecheckDto {
  const { projectId, requestTeamId, facts, teamRows, queue, now } = input;

  // 团队解析（与 enqueueRequirement 团队绑定同口径：显式命中 / 缺省首团队回落 / 无团队 null）
  const explicitHit = requestTeamId ? teamRows.find(t => t.team_id === requestTeamId) ?? null : null;
  const resolved = explicitHit ?? (requestTeamId ? null : teamRows[0] ?? null);
  const resolution: 'explicit' | 'first-team' | 'none' =
    explicitHit ? 'explicit' : (!requestTeamId && teamRows.length > 0 ? 'first-team' : 'none');

  // 队列快照（占用计数单一事实源 countOccupied；slots 非负钳制在组装侧，与诊断同口径）
  const sentRows = queue.activeRows.filter(r => r.status === 'sent');
  const sentCount = sentRows.length;
  const occupiedCount = countOccupied(sentRows, queue.activeWaits, queue.workflowWaitingEntryIds);
  const slots = Math.max(0, computeSlots(queue.maxParallel, occupiedCount));
  const pendingCount = queue.activeRows.filter(r => r.status === 'pending').length;
  const capacityOk = slots > 0 && queue.pauseState === 'running';

  const queueLink = `/projects/${projectId}/requirements?queue=1`;
  const teamLink = `/projects/${projectId}/agentcore`;

  const items: BatchPrecheckItem[] = facts.map(f => {
    const links = {
      detail: f.row ? `/projects/${projectId}/requirements/${f.row.code}` : null,
      queue: queueLink, team: teamLink, deps: queueLink,
    };
    // 单条读取异常 → unknown[CHECK_ERROR]（不虚构结论；项目级 capacity 事实如实携带）
    if (f.error != null) {
      return {
        requirementId: f.requirementId, code: null, title: null,
        classification: 'unknown', reasonCodes: ['CHECK_ERROR'], notes: [],
        checks: {
          status: { ok: false, current: null, label: null },
          teamAuth: { ok: false, resolution: 'none' },
          inQueue: { ok: false, entryId: null, entryStatus: null, pendingRank: null },
          deps: { ok: false, willAnalyze: false, knownUnsatisfied: [] },
          teamBinding: { ok: false, teamId: null, teamName: null, workspaceId: null },
          capacity: { ok: false, slots, pauseState: queue.pauseState },
        },
        links, error: f.error,
      };
    }
    const row = f.row;
    const existing = f.existing;
    const reusable = !existing || existing.status === 'cancelled';
    // 检查 4：仅 cancelled 复用行的 manual 强边权威（auto 边重入队时清理，不权威）；新需求入队后自动分析
    const willAnalyze = reusable;
    const knownUnsatisfied = existing && existing.status === 'cancelled'
      ? f.depEdges
        .filter(d => d.origin === 'manual' && d.blocking && !d.satisfied)
        .map(d => ({ requirementId: d.dependsOnRequirementId, code: d.code, title: d.title }))
      : [];
    const checks: BatchPrecheckItem['checks'] = {
      status: row
        ? { ok: row.status === 'review', current: row.status, label: statusLabelOf(row.status) }
        : { ok: false, current: null, label: null },
      teamAuth: { ok: requestTeamId ? !!explicitHit : true, resolution },
      inQueue: {
        ok: reusable,
        entryId: existing ? existing.id : null,
        entryStatus: existing ? existing.status : null,
        pendingRank: existing && existing.status === 'pending' ? f.pendingRank : null,
      },
      deps: { ok: knownUnsatisfied.length === 0, willAnalyze, knownUnsatisfied },
      teamBinding: resolved
        ? { ok: true, teamId: resolved.team_id, teamName: resolved.team_name, workspaceId: resolved.workspace_id }
        : { ok: false, teamId: null, teamName: null, workspaceId: null },
      capacity: { ok: capacityOk, slots, pauseState: queue.pauseState },
    };

    // 四类分类优先级（设计 §3.3，命中即止；1-7 与 enqueueRequirement 前置校验一一对应 = 入队必然成功线）
    let classification: BatchPrecheckItem['classification'];
    const reasonCodes: string[] = [];
    if (!row) { classification = 'blocked'; reasonCodes.push('REQ_NOT_FOUND'); }
    else if (Number(row.project_id) !== projectId) { classification = 'blocked'; reasonCodes.push('REQ_NOT_IN_PROJECT'); }
    else if (row.status !== 'review') { classification = 'blocked'; reasonCodes.push('STATUS_NOT_REVIEW'); }
    else if (existing && existing.status !== 'cancelled') { classification = 'blocked'; reasonCodes.push('ALREADY_QUEUED'); }
    else if (requestTeamId && !explicitHit) { classification = 'blocked'; reasonCodes.push('TEAM_NOT_IMPORTED'); }
    else if (!requestTeamId && teamRows.length === 0) { classification = 'blocked'; reasonCodes.push('NO_TEAM_BINDING'); }
    else {
      // 累积排队因（可多因并存，全部列出）
      if (queue.pauseState !== 'running') reasonCodes.push('PROJECT_PAUSED');
      if (slots <= 0) reasonCodes.push('CAPACITY_FULL');
      if (knownUnsatisfied.length > 0) reasonCodes.push('DEPS_UNSATISFIED');
      classification = reasonCodes.length > 0 ? 'queueable' : 'submit-ready';
    }

    // 信息码（不参与分类与原因聚合）
    const notes: string[] = [];
    if (willAnalyze) notes.push('DEP_ANALYSIS_ON_ENQUEUE');
    if (!requestTeamId && teamRows.length > 0) notes.push('FIRST_TEAM_FALLBACK');
    if (existing && existing.status === 'cancelled') notes.push('CANCELLED_REUSE');

    return {
      requirementId: f.requirementId,
      code: row ? row.code : null, title: row ? row.title : null,
      classification, reasonCodes, notes, checks, links, error: null,
    };
  });

  // 按原因码聚合（与逐条 reasonCodes 构造性同源：按 code 分组，count=持该 code 的条数，
  // requirementIds 按 items 序；一条可入多组；组序=首次出现序，FE 从 items 本地重算必须全等，AC2）
  const reasonMap = new Map<string, { code: string; label: string; count: number; requirementIds: number[] }>();
  for (const it of items) {
    for (const code of it.reasonCodes) {
      let g = reasonMap.get(code);
      if (!g) {
        g = { code, label: PRECHECK_REASON_LABELS[code] ?? code, count: 0, requirementIds: [] };
        reasonMap.set(code, g);
      }
      g.count++;
      g.requirementIds.push(it.requirementId);
    }
  }

  const summary = {
    total: items.length,
    submitReady: items.filter(i => i.classification === 'submit-ready').length,
    queueable: items.filter(i => i.classification === 'queueable').length,
    blocked: items.filter(i => i.classification === 'blocked').length,
    unknown: items.filter(i => i.classification === 'unknown').length,
  };

  return {
    projectId,
    requestTeamId,
    teamId: resolved ? resolved.team_id : null,
    teamName: resolved ? resolved.team_name : null,
    teamResolution: resolution,
    snapshotAt: now,
    queue: {
      maxParallel: queue.maxParallel, sentCount, occupiedCount, slots,
      pendingCount, activeCount: queue.activeRows.length, pauseState: queue.pauseState,
    },
    summary,
    reasons: [...reasonMap.values()],
    items,
  };
}

/* ---------- IO 包装（仅只读读取器；单条读取失败隔离为 CHECK_ERROR，不失败整批） ---------- */

export async function getBatchPrecheck(projectId: number, input: {
  requirementIds: number[]; teamId?: string | null;
}): Promise<BatchPrecheckDto> {
  // 按首次出现序去重（FE 选择集为 Set 天然唯一；去重保证 summary.total=已勾选条数）
  const ids = [...new Set(input.requirementIds)];
  const wantTeamId = input.teamId?.trim() || null;

  // IO 读取器调用期加载（见文件头注释：加载时序兼容，运行期读取器与设计 §3.1 逐字同源）
  const [
    { query },
    { loadActiveQueueRows, countPendingAhead },
    { getQueueMaxParallel },
    { getProjectPauseState },
    { loadDependencyStates },
    { loadActiveWaits },
    { loadWorkflowWaitingEntryIds },
  ] = await Promise.all([
    import('../db/pool'),
    import('./queue-store'),
    import('./queue-settings'),
    import('./project-pause-service'),
    import('./requirement-dependency-service'),
    import('./lease-wait-service'),
    import('./workflow-engine'),
  ]);

  const [reqResults, queueRows, teamRows, maxParallel, pauseState, depStates, activeWaits, wfWaiting] =
    await Promise.all([
      // ≤50 PK SELECT；单条异常捕获为 facts.error（CHECK_ERROR 隔离，不吞成 REQ_NOT_FOUND）
      Promise.all(ids.map(async id => {
        try {
          const row = await findRequirement(String(id));
          return { row: row ?? null, error: null as string | null };
        } catch (err) {
          return { row: null, error: err instanceof Error ? err.message : String(err) };
        }
      })),
      // 队列全状态行（重复判定需全状态；与 enqueue existing 查询同表同列，批量 ANY 一次取回）
      query<{ id: number; requirement_id: number; position: number; status: string }>(
        'SELECT id, requirement_id, position, status FROM requirement_queue WHERE project_id = $1 AND requirement_id = ANY($2::bigint[])',
        [projectId, ids]),
      // 已导入团队行（与 enqueue 团队绑定同表同序 ORDER BY id；首团队=首行）
      query<PrecheckTeamRef>(
        'SELECT team_id, team_name, workspace_id FROM project_agent_team WHERE project_id = $1 ORDER BY id',
        [projectId]),
      getQueueMaxParallel(projectId),
      getProjectPauseState(projectId),
      loadDependencyStates(projectId),
      loadActiveWaits(projectId),
      loadWorkflowWaitingEntryIds(projectId),
    ]);
  // 占用/位次口径（调度同源活跃条目集：历史排除 + position 升序）
  const activeRows = await loadActiveQueueRows(projectId);

  const existingByReq = new Map<number, PrecheckQueueRef>();
  for (const q of queueRows) {
    if (!existingByReq.has(Number(q.requirement_id))) {
      existingByReq.set(Number(q.requirement_id), { id: Number(q.id), position: Number(q.position), status: q.status });
    }
  }

  const facts: PrecheckItemFacts[] = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const { row, error } = reqResults[i];
    const existing = existingByReq.get(id) ?? null;
    let pendingRank: number | null = null;
    let itemError = error;
    if (itemError == null && existing && existing.status === 'pending') {
      try {
        pendingRank = await countPendingAhead(projectId, existing.position) + 1;
      } catch (err) {
        itemError = err instanceof Error ? err.message : String(err);
      }
    }
    facts.push({
      requirementId: id,
      row: row ? { id: Number(row.id), code: row.code, title: row.title, status: row.status, project_id: Number(row.project_id) } : null,
      existing,
      pendingRank,
      depEdges: existing ? depStates.get(existing.id) ?? [] : [],
      error: itemError,
    });
  }

  return computeBatchPrecheck({
    projectId, requestTeamId: wantTeamId, facts, teamRows,
    queue: { activeRows, maxParallel, pauseState, activeWaits, workflowWaitingEntryIds: wfWaiting },
    now: new Date().toISOString(),
  });
}