// M3 入队与响应推导（重复入队 422、cancelled 复用重入队、团队/环境绑定、资料/规范绑定、解析触发、依赖分析等待）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { exec, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
// REQ-2026-1741 A2b（设计 §2.2）：入队时创建 queued 实例需图快照类型（type-only import，运行期零循环）
import type { WorkflowGraph } from './workflow-definition-service';
import { addRequirementEvent, getRequirementDetail } from './requirement-service';
import { assertNotDraining } from './runtime-state';
// REQ-2026-1512：设计资料（入队绑定/派发快照/回执监控/暂存清理，设计 §5.4/§7/§8）
import { bindQueueManifest } from './design-asset-service';
// REQ-2026-1513：设计规范（入队绑定/派发快照/回执监控；与 DTC-01 资料回执共用同一次事件拉取，设计 §7.5/§7.6）
import { bindQueueDesignSystem } from './design-system-service';
// REQ-2026-1514：设计摘要（入队触发解析/解析等待/派发绑定/成员级回执采集，设计 §6.3/§8）
import { triggerParseOnEnqueue } from './design-digest-service';
import { PARSE_WAIT_MS } from './design-digest-parse';
import { analyzeQueueEntry } from './requirement-dependency-service';
// REQ-2026-1569：多轮次执行收敛挂点（函数级运行期引用，双向 import 沿用本模块 ↔ requirement-service 先例）
// REQ-2026-1603（D2/D3）：hasRoundRows 轮次行驱动守卫；finishCompleted 统一 single 收敛（multi 早退分支移除）
import { ensureNextRound, hasRoundRows } from './requirement-round-service';
import { queryEntry, countPendingAhead, type QueueEntryDto, type AdvanceResult } from './queue-store';
import { advanceProject } from './queue-advance';
// REQ-2026-1764（设计 D4）：入队操作者透传——queued 事件 payload 补 operator；缺省 system
import { operatorPayload, type AuditActor } from './audit-service';

/** 入队等待依赖分析的时间上限：索引就绪时通常 1–2 秒内出结果；首次建索引较慢则先返回「分析中」，分析在后台继续。
 *  REQ-2026-1569：导出供续轮尾链复用（仅加 export，值与语义逐字不变） */
export const ANALYSIS_WAIT_MS = 4000;

/** 重复入队报错（422，REQ-2026-1444）：pending 报真实排队位次（与 DTO 出口同口径）；
 *  非 pending 改述状态、不报位次。前置检查与并发 23505 兜底共用本函数，两处文案完全一致。
 *  前缀「该需求已在需求队列中」为前端分流正则契约（views-overview.js），不得改动。 */
async function duplicateEnqueueError(projectId: number, requirementId: number): Promise<AdapterError> {
  const row = await queryOne<{ position: number; status: string }>(
    'SELECT position, status FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2',
    [projectId, requirementId]);
  if (!row) return new AdapterError('该需求已在需求队列中'); // 竞态下条目刚退出队列：保守兜底，仍 422
  const detail = row.status === 'pending'
    ? `该需求已在需求队列中（排队第 ${await countPendingAhead(projectId, Number(row.position)) + 1} 位）`
    : row.status === 'sent' ? '该需求已在需求队列中（已发送，正在执行）'
    : row.status === 'completed' ? '该需求已在需求队列中（已完成）'
    // REQ-2026-1569（additive）：round_done 待确认引导（前缀契约不变；single 永不产生 round_done，既有四态文案逐字保留）
    : row.status === 'round_done' ? '该需求已在需求队列中（本轮已完成待确认，请使用「继续执行下一轮」或「确认需求完成」）'
    : '该需求已在需求队列中（执行失败，可重试或退出队列）';
  return new AdapterError(detail);
}

/** REQ-2026-1589（设计 §2.2）：入队/续轮尾链响应推导——条目终态为权威，adv 匹配优先。
 *  竞态背景：分析完成会自行触发 advanceProject（requirement-dependency-service.ts finally），
 *  尾链 ③ 拿到的 adv 可能是 idle，而条目已被该推进派发成 sent——forwarded 不得只认 adv。
 *  纯函数（零 DB / 零副作用）：enqueueRequirement 与 continueRound(team) 共用，构造性同构（设计 D4）。
 *  边界定案：① failed 优先于 adv 匹配（派发后监控立即收敛 failed 的极端窗口，条目终态覆盖 adv）；
 *  ② sent 但 teamTaskId=null（claimHead 已抢占、任务号未回写的派发窗口）→ forwarded=true、taskId 省略；
 *  ③ error 条目作用域——仅 failed 条目或本条目 adv 匹配时携带，不透传其它条目的 adv.error。 */
export function deriveEnqueueOutcome(entry: QueueEntryDto, adv: AdvanceResult): {
  forwarded: boolean; taskId?: string; error?: string;
} {
  if (entry.status === 'failed') {
    const advSelf = Number(adv.entryId) === entry.id;
    return { forwarded: false, error: entry.error ?? (advSelf ? adv.error : undefined) };
  }
  const advMatched = adv.action === 'dispatched' && Number(adv.entryId) === entry.id;
  // forwarded 严格以条目终态为权威（真值表：仅 sent ⇒ true；advMatched 只影响 taskId 优先级与 error 作用域——
  // 可达路径上 advMatched ⇒ sent，与设计 §2.2 行为逐字一致；防御行 pending/completed 等 × adv 匹配恒 false）
  const forwarded = entry.status === 'sent';
  // taskId：adv 匹配时 adv.taskId 优先（不匹配不取，防泄漏它条目任务号）；sent 回落 entry.teamTaskId
  const taskId = forwarded
    ? (advMatched ? adv.taskId : undefined) ?? entry.teamTaskId ?? undefined
    : undefined;
  return { forwarded, taskId, error: advMatched && forwarded ? adv.error : undefined };
}

/** 入队：当前项目一个需求只能入队一次；入队后做依赖分析并尝试推进队列 */
export async function enqueueRequirement(idOrCode: string, opts?: {
  /** REQ-2026-1545（设计 §2.3/§4.3）：目标团队注册 id（dispatch team 模式传入）；
   *  缺省 = 首团队（send-team/手动入队/Webhook autoEnqueue 现状语义不变） */
  teamId?: string | null;
  /** 热点拆分（设计 §5.5/P8）：重构计划 id——跳过依赖分析（dep_status='done'、footprint NULL），
   *  防止拆分需求「依赖」正要被它解锁的需求；派发由独占对账豁免负责 */
  refactorPlanId?: number | null;
  /** REQ-2026-1733（设计 §8.3，additive）：流程定义 id——入队即落 workflow_definition_id 列；
   *  与 refactorPlanId 互斥（同传 422）；流程条目照常需求级依赖分析（§7 不变式）；
   *  团队/环境展示快照取首 agent 节点团队，派发分支绑定（§4.4，queue-dispatch）；
   *  Webhook autoEnqueue/send-team 不传，现状逐字不变 */
  workflowDefinitionId?: number | null;
  /** REQ-2026-1764（设计 D4，additive）：入队操作者——用户路由传 {kind:'user'}；webhook 自动入队传
   *  {kind:'webhook', source}；系统调用方传 {kind:'system', reason}；缺省 system（旧调用方行为不变） */
  operator?: AuditActor;
}): Promise<{
  entry: QueueEntryDto;
  forwarded: boolean;
  taskId?: string;
  error?: string;
}> {
  assertNotDraining(); // 优雅停机中拒绝新入队（部署协调 P1）
  // REQ-2026-1733（§6.5）：流程与重构独占互斥——同传 422（纯入参校验，先于一切 DB 读取）
  const wfDefId = opts?.workflowDefinitionId != null ? Number(opts.workflowDefinitionId) : null;
  if (wfDefId != null && opts?.refactorPlanId != null) {
    throw new AdapterError('流程下发与热点拆分独占互斥，不能同时传入');
  }
  const detail = await getRequirementDetail(idOrCode);
  if (!detail) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const req = detail.requirement;
  const projectId = req.projectId;

  // REQ-2026-1733：流程定义前置校验（存在 + 项目归属 + 启用；派发时引擎再硬校验首节点目标）
  // REQ-2026-1741 A2b（设计 §2.2）：同查询取 version/graph 供入队建 queued 实例快照；并前置校验一需求一活跃实例
  let wfDefGraph: WorkflowGraph | null = null;
  let wfDefVersion = 1;
  if (wfDefId != null) {
    const def = await queryOne<{ id: number; project_id: number; enabled: boolean; version: number; graph: WorkflowGraph }>(
      'SELECT id, project_id, enabled, version, graph FROM workflow_definition WHERE id = $1', [wfDefId]);
    if (!def || Number(def.project_id) !== projectId) throw new AdapterError('流程定义不存在或不属于本项目');
    if (!def.enabled) throw new AdapterError('流程已停用，不能下发：请先启用该流程或改选其它流程');
    wfDefGraph = def.graph;
    wfDefVersion = Number(def.version);
  }

  const existing = await queryOne<{ id: number; position: number; status: string }>(
    'SELECT id, position, status FROM requirement_queue WHERE project_id = $1 AND requirement_id = $2',
    [projectId, req.id]);
  // cancelled 历史行不算重复（REQ-2026-1468 决策⑤）：uniq_rq_req 唯一约束下复用该行重置入队；
  // 其余状态（pending/sent/completed/failed）仍按既有重复入队 422 契约报错（文案前缀不变）
  if (existing && existing.status !== 'cancelled') {
    throw await duplicateEnqueueError(projectId, req.id);
  }
  // REQ-2026-1741 A2b：一需求一活跃实例（含 queued）前置校验——置于重复入队检查之后（重复入队前缀契约优先）；
  // cancelled 复用重入队时旧实例应已随取消联动 aborted，此处防御残留活跃实例（与派发同口径 422）
  if (wfDefId != null) {
    const active = await queryOne<{ id: number }>(
      "SELECT id FROM workflow_instance WHERE requirement_id = $1 AND status IN ('queued','running','waiting_human')", [req.id]);
    if (active) throw new AdapterError('该需求已有进行中的流程实例，请等待完成或先中止后再派发');
  }

  // REQ-2026-1545（设计 §2.3）：入队即落团队归属（team_id/team_name）——显式 teamId 校验已导入（422）；
  // 缺省首团队（ORDER BY id，与升级前派发路由同源）；项目无团队 → NULL/NULL（派发时报错时序不变，
  // E1 在 dispatch 路径仍由 resolveAgent 前置拦截）
  const wantTeamId = opts?.teamId?.trim() || null;
  // REQ-2026-1558（设计 §2.3 W-queue/C1）：同一条 SELECT 扩展 instance/region/workspace_id——
  // 入队即落环境绑定快照（ac_instance/workspace_id/region），切换 Workspace 后派发/监控仍解析原环境
  // REQ-2026-1733（§4.4）：流程条目不做首团队回落绑定——团队/环境展示快照取首 agent 节点团队，
  // 由派发分支（queue-dispatch）绑定；入队时五列 NULL，节点执行时按节点自身目标重新解析环境（Q6）
  const teamRow = wfDefId != null ? null : wantTeamId
    ? await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
      'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 AND team_id = $2 ORDER BY id LIMIT 1',
      [projectId, wantTeamId])
    : await queryOne<{ team_id: string; team_name: string; instance: string; region: string; workspace_id: string }>(
      'SELECT team_id, team_name, instance, region, workspace_id FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  if (wantTeamId && !teamRow) throw new AdapterError('指定团队未导入：请先在「Agent 管理」导入该团队');
  const enqueueTeamId = teamRow?.team_id ?? null;
  const enqueueTeamName = teamRow?.team_name ?? null;
  const enqueueAcInstance = teamRow?.instance ?? null;
  const enqueueWorkspaceId = teamRow?.workspace_id ?? null;
  const enqueueRegion = teamRow?.region ?? null;

  const posRow = await queryOne<{ m: number }>(
    'SELECT COALESCE(MAX(position), -1) AS m FROM requirement_queue WHERE project_id = $1', [projectId]);
  let row: { id: number } | undefined;
  if (existing) {
    // 复用 cancelled 行：追加队尾（position=MAX+1）、attempt+1（派发幂等键前缀必为新键，HD-BUG-008）、
    // 清任务/终态字段、依赖重新分析（dep_status=analyzing，analyzeQueueEntry 事务自带旧 auto 边清理）；
    // enqueued_at 保留原值（retry 先例：历史入队时间不重置）；manual 依赖与 released 边保留
    row = await queryOne<{ id: number }>(
      "UPDATE requirement_queue SET status='pending', position=$2, attempt=attempt+1, " +
      // REQ-2026-1545：cancelled 复用行重入队按本次目标重落团队归属（替代原 team_name=NULL 清空）
      // REQ-2026-1558（C1）：环境绑定随本次目标重落（与 team_id 重落同构）
      "error=NULL, team_task_id=NULL, team_id=$3, team_name=$4, sent_at=NULL, completed_at=NULL, " +
      "ac_instance=$5, workspace_id=$6, region=$7, " +
      // REQ-2026-1733（additive）：流程归属随本次目标重落（普通入队 NULL 清旧流程绑定）；
      // 实例号清 NULL——历史实例只增不删（workflow_instance 表保留），重入队派发创建新实例
      "workflow_definition_id=$8, workflow_instance_id=NULL, " +
      "dep_status='analyzing', dep_analyzed_at=NULL, dep_error=NULL, footprint=NULL, " +
      // REQ-2026-1514：cancelled 重入队重置解析态（随后重新解析，指纹去重；bypassed 不跨重入队沿用，S4）
      "parse_status='none', parse_error=NULL, digest_version_id=NULL, updated_at=NOW() " +
      "WHERE id=$1 AND status='cancelled' RETURNING id",
      [existing.id, Number(posRow!.m) + 1, enqueueTeamId, enqueueTeamName, enqueueAcInstance, enqueueWorkspaceId, enqueueRegion, wfDefId]);
    // 守卫 0 行 = 并发窗口内该行已被另一次入队复用或已退出队列：重读按届时状态报错（行消失走既有兜底文案）
    if (!row) throw await duplicateEnqueueError(projectId, req.id);
  } else {
    try {
      row = await queryOne<{ id: number }>(
        // REQ-2026-1545（设计 §2.3）：入队即落团队归属（team_id/team_name；无团队 NULL/NULL）
        // 热点拆分：refactorPlanId 跳过依赖分析（dep_status='done'，设计 §5.5/P8）
        // REQ-2026-1558（设计 §2.3 W-queue/C1）：入队即落环境绑定（ac_instance/workspace_id/region；无团队 NULL）
        // REQ-2026-1733（§4.4）：入队即落流程定义归属（workflow_definition_id；普通条目 NULL 行为逐字不变）
        "INSERT INTO requirement_queue (project_id, requirement_id, position, dep_status, team_id, team_name, ac_instance, workspace_id, region, workflow_definition_id) " +
        "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
        [projectId, req.id, Number(posRow!.m) + 1, opts?.refactorPlanId ? 'done' : 'analyzing', enqueueTeamId, enqueueTeamName, enqueueAcInstance, enqueueWorkspaceId, enqueueRegion, wfDefId]);
    } catch (e) {
      // 并发入队：uniq_rq_req 唯一约束兜底拦截重复条目，把 23505 翻译成业务错误（422）
      if ((e as { code?: string }).code === '23505') {
        throw await duplicateEnqueueError(projectId, req.id);
      }
      throw e;
    }
  }
  // REQ-2026-1741 A2b（设计 §2.2）：流程实例与快照入队时创建（status='queued'）——锁定下发时选定的定义版本，
  // 入队后定义编辑/停用不影响已入队条目（快照隔离）；派发复用 queued 实例置 running（不再读定义表）。
  // requirement_execution 行仍派发时写（Q8）；cancelled 复用重入队在此创建新实例（历史实例只增不删）。
  if (wfDefId != null && wfDefGraph) {
    try {
      const instRow = await queryOne<{ id: number }>(
        "INSERT INTO workflow_instance (project_id, requirement_id, queue_entry_id, definition_id, definition_version, graph_snapshot, status, current_node_id, context) " +
        "VALUES ($1,$2,$3,$4,$5,$6::jsonb,'queued',$7,'{}'::jsonb) RETURNING id",
        [projectId, req.id, Number(row!.id), wfDefId, wfDefVersion, JSON.stringify(wfDefGraph), wfDefGraph.start]);
      await exec('UPDATE requirement_queue SET workflow_instance_id = $1, updated_at = NOW() WHERE id = $2',
        [Number(instRow!.id), Number(row!.id)]);
    } catch (e) {
      // 并发兜底：uniq_wf_instance_active_req（含 queued）撞键 = 竞态下已有活跃实例（前置检查已拦截绝大多数）。
      // 条目 workflow_instance_id 留 NULL，派发链按届时活跃实例幂等裁决（dispatchWorkflowEntry 早退/续跑/422），不重复建。
      if ((e as { code?: string }).code !== '23505') throw e;
    }
  }
  // REQ-2026-1569（B4）/1603（D2）：轮次解析挂点条件泛化为 multi || 存在轮次行（入队尾链之前；
  // 覆盖 dispatch(team)/send-team/队列 POST/Webhook 全部入队路径）——single 无轮次行条件 false 零调用；
  // 复用/INSERT/尾链语句零搬移
  const modeRow = await queryOne<{ execution_mode: string }>(
    'SELECT execution_mode FROM requirement WHERE id = $1', [req.id]);
  if (modeRow?.execution_mode === 'multi' || (await hasRoundRows(req.id))) {
    await ensureNextRound(req.id, projectId, 'team');
  }
  // REQ-2026-1512：入队即绑定当前最新清单（先绑定后派发，覆盖手动/自动/批量/Webhook autoEnqueue；
  // cancelled 复用重入队在此重绑当前清单）；失败重试 retryQueueEntry 不重绑——始终引用原清单（设计 §5.4/§7.3）
  await bindQueueManifest(req.id, row!.id);
  // REQ-2026-1513：入队即绑定需求行当前锁定的规范版本（锁在保存时写入，在队期间 editLock 保证不可改；
  // cancelled 重入队重绑需求锁——锁仅经显式编辑改变，不会静默升级）；失败重试不重绑（沿用原绑定）
  await bindQueueDesignSystem(req.id, row!.id);
  // REQ-2026-1514：绑定后触发解析（有资料 parsing + 后台纯计算；无资料 skipped 零注入，设计 §6.3）。
  // 解析等待与依赖分析同构：isReadyForDispatch 对 parsing/failed 返回 false，30s poller 自然推进
  const boundRow = await queryOne<{ asset_manifest_id: number | null; design_system_version_id: number | null }>(
    'SELECT asset_manifest_id, design_system_version_id FROM requirement_queue WHERE id = $1', [row!.id]);
  const parseHandle = await triggerParseOnEnqueue(
    Number(row!.id),
    boundRow?.asset_manifest_id != null ? Number(boundRow.asset_manifest_id) : null,
    boundRow?.design_system_version_id != null ? Number(boundRow.design_system_version_id) : null);
  // 真实排队位次（REQ-2026-1444）：新条目 position=MAX+1 追加队尾，全部既有 pending 都在它前面，
  // countPendingAhead+1 即入队瞬间的 pendingRank（与 DTO 出口同式同源）。事件为入队瞬间快照：
  // 随后若被自动/立即派发（条目转 sent、响应 pendingRank=null），本事件不回写
  const rank = await countPendingAhead(projectId, Number(posRow!.m) + 1) + 1;
  await addRequirementEvent(req.id, 'queued', null,
    opts?.refactorPlanId
      ? `重构需求已加入发送队列（排队第 ${rank} 位），独占执行：产线暂停保护生效后自动派发`
      : `需求已加入发送队列（排队第 ${rank} 位），正在分析对前序需求的依赖`,
    // REQ-2026-1764（设计 D4）：payload additive 补 operator（存量事件不回填；旧消费方只读 projectId 不受影响）
    { projectId, operator: operatorPayload(opts?.operator ?? { kind: 'system', reason: 'enqueue' }) });

  const analysis = opts?.refactorPlanId ? Promise.resolve() : analyzeQueueEntry(row!.id);
  // REQ-2026-1514：解析与依赖分析并行短等待（快解析可即时派发；超时由 poller 推进，节奏零变更）
  const waiters: Array<Promise<void>> = [analysis];
  if (parseHandle) waiters.push(parseHandle.parsing.catch(() => undefined));
  await Promise.race([...waiters, new Promise<void>(r => setTimeout(r, Math.max(ANALYSIS_WAIT_MS, parseHandle ? PARSE_WAIT_MS : 0)))]);
  // REQ-2026-1764（设计 D4.6）：入队触发的即时推进沿调用链携带操作者（锁合并窗口归属首个调用方，成文接受）
  const adv = await advanceProject(projectId, opts?.operator);
  const entry = await queryEntry(row!.id);
  // REQ-2026-1589（设计 §2.3）：条目终态为权威（修 forwarded 竞态；推导规则见 deriveEnqueueOutcome）
  return { entry, ...deriveEnqueueOutcome(entry, adv) };
}
