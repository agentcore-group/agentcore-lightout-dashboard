// REQ-2026-1785（产线效能 be-al）：AgentLoop（AL）异步评估链路（独立服务，复用 agent-review-service AG-UI 下发范式）。
// 链路：be-data 聚合产出脱敏白名单样本 → 指纹去重（同 scope 同样本成功结果直接复用）→ locateEvaluator 同步前置校验
//   （实例快照按名字定位真实存在的已授权评估智能体，禁止硬编码 agentId）→ prepareAgentTask（byProject）→ 202 后台
//   runPreparedAgentTask（AG-UI 真实下发）→ 解析结构化结果落 efficiency_al_run + 事件流留痕 + team-task-trace
//   channel='efficiency-al' 结构化单行 JSON（白名单字段脱敏纪律同源）。
// 红线：异步零队列写、零研发派单触发（仅下发独立只读评估智能体，不推进 requirement_queue）；
//   无授权/缺配置/评估智能体缺失 → 显式降级披露（status none/failed + notes），绝不伪造 AL 成功；
//   打开页面不自动重复评估（去重复用，仅失败/缺失才真正重派）。
// 脱敏红线：样本仅白名单字段（时间/阶段/步骤/状态/错误码/等待区间），绝不发送提示词/命令全文/密钥/工具原文/消息正文；
//   凭证仅内存流转（prepareAgentTask 内部纪律），绝不落库/日志/样本。事实与推断经 basis 分标。
// 与 E09 协同：AL 归纳解释层（业务动作/疑点/原因 + 优化对象/动作/验证指标），E09 规则建议层；
//   AL 建议经 evidenceRefs 引用原始事件，与 optimization_suggestion 既有建议引用关系清楚（不重复实现规则建议）。

import { exec, queryOne } from '../db/pool';
import { randomUUID, createHash } from 'node:crypto';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import { prepareAgentTask, runPreparedAgentTask, type PreparedAgentTask } from './agent-task-service';
import { getSnapshot, resolveProjectAgentcoreRuntime } from './sync-service';
import { resolveTaskBinding } from './agent-team-service';
import { addRequirementEvent } from './requirement-service';
import { recordEvent } from './event-service';
import { assertNotDraining, trackInflight } from './runtime-state';
import { TeamTaskTrace, traceErrorCode } from './team-task-trace';
import { getEfficiencyAnalysis, type EfficiencyRequirementRow, type EfficiencyAnalysisQuery } from './efficiency/service';
import type { EfficiencyAnalysisDto, EfficiencyEvidenceRef } from './efficiency/contract';
import { parseAlResult, type AlRunRow, type AlSuggestion, type AlStepNote } from './efficiency/al-section';

/** 评估触发返回（route 消费 prepared 启动后台；reused/degraded 披露） */
export interface StartEvaluationResult {
  runId: string | null;
  status: 'running' | 'ready' | 'failed' | 'none';
  reused: boolean;
  degraded?: boolean;
  notes?: string[];
  evaluatedAt?: string | null;
  agentName?: string | null;
  /**  only 新派发时携带，供 route 启动后台 AG-UI 执行 */
  prepared?: PreparedAgentTask;
  runRowId?: number;
  requirementId: number;
  scope: EfficiencyAnalysisDto['scope'];
}

/* ---------------- 脱敏白名单样本（绝不携带提示词/命令全文/密钥/工具原文/消息正文） ---------------- */

/** 防御过滤键名（双保险；正常路径根本不含这些键）：命中即丢弃，字符串截断防夹带 */
const SENSITIVE_KEY = /token|secret|password|authorization|credential|prompt|commandPreview|command|errorMessage|rawText|rawAttributes|content|message|payload|body|instruction/i;

/** 递归白名单清洗：丢弃敏感键、字符串截断（≤500）、深度/数组上限护栏（防载荷膨胀与正文夹带） */
export function redactSample<T>(value: T, depth = 0): unknown {
  if (depth > 8) return null;
  if (value == null) return null;
  if (typeof value === 'string') return value.slice(0, 500);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 300).map(v => redactSample(v, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY.test(k)) continue;
      const cleaned = redactSample(v, depth + 1);
      if (cleaned !== null && cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return null;
}

/** 由 be-data 聚合产出脱敏样本（显式白名单字段构造，非整体透传；再经 redactSample 防御清洗） */
export function buildAlSample(a: EfficiencyAnalysisDto): Record<string, unknown> {
  return {
    requirement: { code: a.requirement.code, title: a.requirement.title, status: a.requirement.status, priority: a.requirement.priority },
    scope: {
      g: a.scope.g, roundNo: a.scope.roundNo, attempt: a.scope.attempt, taskId: a.scope.taskId,
      channel: a.scope.channel, teamName: a.scope.teamName, status: a.scope.status,
      startedAt: a.scope.startedAt, finishedAt: a.scope.finishedAt, running: a.scope.running,
    },
    // 计时三值 + 覆盖度（程序核算事实；notes 为程序披露文本，不入样本以保持精简）
    overall: { wallClockMs: a.overall.wallClockMs, parallelTotalMs: a.overall.parallelTotalMs, serialSumMs: a.overall.serialSumMs, coverage: a.overall.coverage },
    // 粗时间轴分段（业务名称/角色/起止/时长/并行；不含证据原文）
    coarse: a.coarse.map(c => ({
      subtaskId: c.subtaskId, name: c.name, role: c.role, startAt: c.startAt, endAt: c.endAt,
      durationMs: c.durationMs, parallel: c.parallel, stage: c.stage, status: c.status,
    })),
    // 阶段 + 步骤树（动态归纳；步骤含等待/执行时长，多次指派分段计数）
    stages: a.stages.map(s => ({
      key: s.key, label: s.label, stageSource: s.stageSource, durationMs: s.durationMs,
      serialSumMs: s.serialSumMs, parallel: s.parallel,
      steps: s.steps.map(st => ({
        subtaskId: st.subtaskId, name: st.name, role: st.role, status: st.status,
        durationMs: st.durationMs, waitingMs: st.waitingMs, executionMs: st.executionMs,
        segmentCount: st.segments.length,
      })),
    })),
    // 操作耗时（瞬时调用 vs 等待区间；name=工具类别名/等待类型，绝不携带命令预览/错误正文）
    operations: a.operations.map(o => ({
      kind: o.kind, name: o.name, role: o.role, subtaskId: o.subtaskId,
      startAt: o.startAt, endAt: o.endAt, durationMs: o.durationMs, maxCallMs: o.maxCallMs,
      relatedRoles: o.relatedRoles, outcome: o.outcome,
    })),
    // 异常线索：仅错误分类码（errorKind）+ 角色/步骤/时点，绝不携带 errorMessage 正文
    errorCodes: a.techExcerpt.lines.filter(l => l.isError).map(l => ({
      errorKind: l.errorKind, role: l.role, subtaskId: l.subtaskId, at: l.at,
    })),
    // 关键路径骨干（程序推导，推断标注）
    criticalPath: a.criticalPath.nodes.map(n => ({
      key: n.key, name: n.name, role: n.role, relativeStartMs: n.relativeStartMs, durationMs: n.durationMs,
    })),
  };
}

/** 稳定序列化（键排序，保证同样本同 digest） */
function stableStringify(v: unknown): string {
  if (v == null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const obj = v as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().map(k => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

/** 样本指纹 = sha256(scope + sampleDigest)：同 scope 同样本 → 同指纹（去重复用）；数据变化 → 新指纹（重评估） */
export function computeFingerprint(requirementId: number, scope: EfficiencyAnalysisDto['scope'], sampleDigest: string): string {
  return sha256(`${requirementId}|${scope.g}|${scope.roundNo ?? ''}|${scope.attempt ?? ''}|${scope.taskId ?? ''}|${sampleDigest}`);
}

/* ---------------- 评估智能体定位 + 运行时解析（沿用 locateReviewer 式同步前置校验） ---------------- */

interface SnapshotAgent { agentId?: string; name?: string; workspaceId?: string }

/** 从实例快照按名字定位评估智能体（禁止硬编码 agentId）；缺失 → AdapterError（route 降级披露，不伪造成功） */
export async function locateEvaluator(instance: string, workspaceId: string): Promise<{ agentId: string; agentName: string }> {
  const name = config.efficiencyAlAgentName;
  const snap = await getSnapshot(instance);
  const data = (snap?.data || {}) as { agents?: SnapshotAgent[] };
  if (!snap || !Array.isArray(data.agents)) {
    throw new AdapterError('AgentCore 尚未同步：请先在「Agent 管理」页点「立即同步」后再发起效能评估');
  }
  const candidates = data.agents.filter(a => a.name === name);
  const agent = (workspaceId ? candidates.find(a => a.workspaceId === workspaceId) : undefined) ?? candidates[0];
  if (!agent?.agentId) {
    throw new AdapterError(`未在实例「${instance}」快照中找到评估智能体「${name}」：请先同步并确认该智能体已部署到当前工作空间`);
  }
  return { agentId: agent.agentId, agentName: String(agent.name || name) };
}

/** 评估运行时解析（绑定权威 C13：原实例/原 workspace/原 region；legacy → byProject 首团队） */
async function resolveAlRuntime(projectId: number, requirementId: number, taskId: string | null): Promise<{
  instance: string; workspaceId: string; region: string; evaluator: { agentId: string; agentName: string };
}> {
  const binding = await resolveTaskBinding(projectId, requirementId, { taskId });
  const isBound = !!binding && binding.source !== 'legacy-team-id' && binding.source !== 'legacy-first-team';
  const rt = isBound ? null : await resolveProjectAgentcoreRuntime(projectId);
  const instance = isBound ? binding!.acInstance : rt!.instance;
  const workspaceId = isBound ? binding!.workspaceId : rt!.workspaceId;
  const region = isBound ? binding!.region : rt!.region;
  const evaluator = await locateEvaluator(instance, workspaceId);
  return { instance, workspaceId, region, evaluator };
}

/* ---------------- 评估 prompt（仅脱敏样本 + 输出要求，绝不携带凭证） ---------------- */

function buildAlPrompt(sample: Record<string, unknown>, code: string): string {
  return [
    '你是独立只读的产线效能评估智能体（AgentLoop）。下面是一条研发需求经程序聚合的【脱敏效能样本】',
    '（仅时间/阶段/步骤/状态/错误码/等待区间等白名单字段；不含提示词、命令全文、密钥、工具原文、消息正文）。',
    '请基于样本归纳任务与步骤级的业务解释，并给出优化建议。纪律：',
    '1. 区分事实与推断：每条结论标 basis=evidence（有样本证据）或 inference（推断），不猜测无证据的原因（未知留空）。',
    '2. 优化建议指明优化对象(target)、可执行动作(action)、验证指标(metric)，与既有 E09 规则建议协同而非重复。',
    '3. 证据引用 refs 指向样本中的步骤/操作/事件（kind/id/at/note），可回溯原始事件。',
    '4. 独立只读：禁止任何写操作、禁止发 Matrix 消息、禁止回写 instruction。',
    `【需求】${code}`,
    '【脱敏效能样本（JSON）】',
    JSON.stringify(sample),
    '【输出要求】请严格输出一个语言标记为 heideng-al-result 的围栏 JSON 块，结构：',
    '{ "explanation": "整单业务解释（中文）",',
    '  "steps": [ { "subtaskId": "...", "stepName": "...", "businessAction": "业务动作", "doubt": "疑点", "cause": "原因", "basis": "evidence|inference", "refs": [ {"kind":"task-event","id":"...","at":"...","note":"..."} ] } ],',
    '  "suggestions": [ { "target": "优化对象", "action": "可执行动作", "metric": "验证指标", "basis": "evidence|inference", "refs": [] } ],',
    '  "evidenceRefs": [ {"kind":"task-event","id":"...","at":"...","note":"..."} ] }',
    '无证据的字段留空字符串或省略，绝不编造。围栏块外可附简短中文说明。',
  ].join('\n').slice(0, 16000);
}

/* ---------------- 触发（同步预检 + 指纹去重 + 落 running + 准备 AG-UI） ---------------- */

export async function startEvaluation(
  projectId: number, req: EfficiencyRequirementRow, q: EfficiencyAnalysisQuery,
): Promise<StartEvaluationResult> {
  assertNotDraining();
  const requirementId = Number(req.id);
  // be-data 聚合 = 样本输入源（复用既有聚合，含 scope 解析/降级）
  const analysis = await getEfficiencyAnalysis(projectId, req, q);
  const scope = analysis.scope;
  const sample = redactSample(buildAlSample(analysis)) as Record<string, unknown>;
  const sampleDigest = sha256(stableStringify(sample));
  const fingerprint = computeFingerprint(requirementId, scope, sampleDigest);

  // 指纹去重：同 scope 同样本已有成功 → 直接复用（不重复计算/写入）；running → 返回在途（不重复派发）
  const existing = await queryOne<AlRunRow>(
    'SELECT * FROM efficiency_al_run WHERE fingerprint = $1 ORDER BY id DESC LIMIT 1', [fingerprint]);
  if (existing && existing.status === 'success') {
    return {
      runId: String(existing.id), status: 'ready', reused: true,
      evaluatedAt: existing.evaluated_at ? new Date(existing.evaluated_at).toISOString() : null,
      agentName: existing.agent_name, requirementId, scope,
    };
  }
  if (existing && existing.status === 'running') {
    return { runId: String(existing.id), status: 'running', reused: false, agentName: existing.agent_name, requirementId, scope };
  }

  // 失败/缺失 → 真正重派。先解析运行时 + 定位评估智能体（缺配置/智能体缺失 → 显式降级，不伪造成功）
  let runtime: Awaited<ReturnType<typeof resolveAlRuntime>>;
  try {
    runtime = await resolveAlRuntime(projectId, requirementId, scope.taskId);
  } catch (e) {
    const msg = e instanceof AdapterError ? e.message : '评估运行时解析失败';
    return { runId: null, status: 'none', reused: false, degraded: true, notes: [`AL 评估未触发：${msg}（显式降级，不伪造成功）`], requirementId, scope };
  }

  const threadId = `heideng-al-${randomUUID()}`;
  const retryCount = existing && existing.status === 'failed' ? Number(existing.retry_count) + 1 : 0;
  let runRowId: number;
  try {
    const inserted = await queryOne<{ id: number }>(
      'INSERT INTO efficiency_al_run (project_id, requirement_id, requirement_code, scope_g, round_no, attempt_no, team_task_id, fingerprint, sample_digest, status, thread_id, instance, agent_id, agent_name, sample, retry_count) ' +
      'VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16) RETURNING id',
      [projectId, requirementId, req.code, scope.g, scope.roundNo, scope.attempt, scope.taskId,
        fingerprint, sampleDigest, 'running', threadId, runtime.instance, runtime.evaluator.agentId,
        runtime.evaluator.agentName, JSON.stringify(sample), retryCount]);
    runRowId = Number(inserted!.id);
  } catch (e) {
    if ((e as { code?: string }).code === '23505') {
      // 并发重复触发兜底：已有活跃/成功行 → 复用其在途/成功状态
      const cur = await queryOne<AlRunRow>('SELECT * FROM efficiency_al_run WHERE fingerprint = $1 ORDER BY id DESC LIMIT 1', [fingerprint]);
      if (cur) {
        return {
          runId: String(cur.id), status: cur.status === 'success' ? 'ready' : 'running',
          reused: cur.status === 'success', requirementId, scope,
        };
      }
    }
    throw e;
  }

  // 准备 AG-UI 下发（byProject）；失败收敛 running → failed，不留孤儿
  const prompt = buildAlPrompt(sample, req.code);
  let prepared: PreparedAgentTask;
  try {
    prepared = await prepareAgentTask({
      agentId: runtime.evaluator.agentId, prompt, instance: runtime.instance, projectId,
      timeoutMs: config.efficiencyAlTimeoutMs, threadId,
      workspaceId: runtime.workspaceId, region: runtime.region, requirementId,
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await exec("UPDATE efficiency_al_run SET status='failed', error=$1, updated_at=NOW() WHERE id=$2 AND status='running'", [msg, runRowId]).catch(() => undefined);
    return { runId: String(runRowId), status: 'failed', reused: false, degraded: true, notes: [`AL 下发失败：${msg}（可重试）`], requirementId, scope };
  }

  // 事件流留痕（零队列写；requirement_event 时间线 + event_log）
  await addRequirementEvent(requirementId, 'efficiency_al_started', null,
    `已发起效能评估（#${runRowId}），下发至评估智能体「${runtime.evaluator.agentName}」`,
    { runId: runRowId, taskId: scope.taskId, instance: runtime.instance, agentId: runtime.evaluator.agentId }).catch(() => undefined);
  await recordEvent({
    source: 'agentcore', eventType: 'task', refKey: `${runtime.instance}:al:${runRowId}`,
    title: `效能评估发起（#${runRowId}）`, status: 'running', buildNo: null, durationMs: null,
    payload: { runId: runRowId, requirementId, agentId: runtime.evaluator.agentId, instance: runtime.instance, taskId: scope.taskId },
    occurredAt: new Date(),
  }).catch(() => undefined);

  return { runId: String(runRowId), status: 'running', reused: false, agentName: runtime.evaluator.agentName, prepared, runRowId, requirementId, scope };
}

/* ---------------- 后台执行（AG-UI 真实下发 + trace 留痕 + 落库；不抛出到 HTTP 层） ---------------- */

export async function runEvaluation(
  prep: PreparedAgentTask, runRowId: number, requirementId: number, scope: EfficiencyAnalysisDto['scope'],
): Promise<void> {
  return trackInflight(runEvaluationInner(prep, runRowId, requirementId, scope));
}

async function runEvaluationInner(
  prep: PreparedAgentTask, runRowId: number, requirementId: number, scope: EfficiencyAnalysisDto['scope'],
): Promise<void> {
  const trace = new TeamTaskTrace({
    channel: 'efficiency-al', taskId: scope.taskId ?? '', requirementId, round: scope.attempt ?? null,
  });
  trace.mark('dispatch', { agentId: prep.agentId, reused: false });
  try {
    const task = await trace.seg('ag-ui-dispatch', () => runPreparedAgentTask(prep));
    if (task.status === 'success') {
      const parsed = parseAlResult(task.resultText);
      // 证据引用可回溯：agent_task id + AG-UI runId + 智能体引用的原始事件
      const refs: EfficiencyEvidenceRef[] = [
        { kind: 'task-event', id: String(task.id), at: null, note: `agent_task；AG-UI runId:${task.runId ?? '未知'}` },
        ...parsed.evidenceRefs,
      ];
      await exec(
        'UPDATE efficiency_al_run SET status=$1, explanation=$2, suggestions=$3::jsonb, step_notes=$4::jsonb, evidence_refs=$5::jsonb, run_id=$6, agent_task_id=$7, error=NULL, evaluated_at=NOW(), updated_at=NOW() WHERE id=$8',
        ['success', parsed.explanation, JSON.stringify(parsed.suggestions), JSON.stringify(parsed.stepNotes),
          JSON.stringify(refs), task.runId, task.id, runRowId]);
      trace.mark('result', { suggestions: parsed.suggestions.length, steps: parsed.stepNotes.length, runId: task.runId ?? '' });
      trace.finish(true);
      await addRequirementEvent(requirementId, 'efficiency_al_success', null,
        `效能评估完成（#${runRowId}，${((task.durationMs ?? 0) / 1000).toFixed(1)}s）`,
        { runId: runRowId, taskId: task.id, agUiRunId: task.runId }).catch(() => undefined);
      await logAlEvent(prep.instance, prep.agentId, 'success', runRowId, requirementId, scope.taskId);
    } else {
      const msg = task.error || '评估智能体运行失败';
      await exec("UPDATE efficiency_al_run SET status='failed', error=$1, evaluated_at=NOW(), updated_at=NOW() WHERE id=$2", [msg, runRowId]);
      trace.finish(false, 'RUN_ERROR');
      await addRequirementEvent(requirementId, 'efficiency_al_error', null, `效能评估失败（#${runRowId}）：${msg}`, { runId: runRowId }).catch(() => undefined);
      await logAlEvent(prep.instance, prep.agentId, 'error', runRowId, requirementId, scope.taskId);
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await exec("UPDATE efficiency_al_run SET status='failed', error=$1, updated_at=NOW() WHERE id=$2 AND status='running'", [msg, runRowId]).catch(() => undefined);
    trace.finish(false, traceErrorCode(e));
    await addRequirementEvent(requirementId, 'efficiency_al_error', null, `效能评估执行失败（#${runRowId}）：${msg}`, { runId: runRowId }).catch(() => undefined);
    await logAlEvent(prep.instance, prep.agentId, 'error', runRowId, requirementId, scope.taskId);
  }
}

/** AL 调用/返回进事件流（source=agentcore，与下发任务事件同表；脱敏 payload 仅标量） */
async function logAlEvent(instance: string, agentId: string, status: string, runRowId: number, requirementId: number, taskId: string | null): Promise<void> {
  await recordEvent({
    source: 'agentcore', eventType: 'task', refKey: `${instance}:al:${runRowId}`,
    title: `效能评估${status === 'success' ? '完成' : '失败'}（#${runRowId}）`,
    status, buildNo: null, durationMs: null,
    payload: { runId: runRowId, requirementId, agentId, instance, taskId },
    occurredAt: new Date(),
  }).catch(() => undefined);
}