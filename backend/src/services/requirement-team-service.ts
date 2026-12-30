import { randomBytes } from 'node:crypto';
import { AdapterError, IdempotencyConflictError } from '../domain/ports';
import { resolveHomeserverBase } from '../adapters/agentcore-sso';
import {
  buildCreateTaskIdempotencyKey, cancelTeamTask, createTeamTask, cstToUtc, getTeamTask, listTaskEvents, listTaskResults,
  readTaskFile, readTaskFileBytes, writeTaskFile,
  type CreatedTeamTask, type TeamTaskBody, type TeamTaskEvent, type TeamTaskMember,
} from '../adapters/agentteams-task';
import { readRoomMessages, sendRoomMessage, type RoomMessage } from '../adapters/matrix-room';
import {
  getProjectTeamSendContext, getProjectTeamSendContextByTeamId, resolveBoundTaskContext,
  requireAgentcoreCreds, type TeamSendContext,
} from './agent-team-service';
import {
  addRequirementEvent, buildRepoContext, buildPipelineContext, buildCloudResourceContext,
  getRequirementDetail, markRequirementSent, readTeamTaskObservation, readStallDiagnosisFact,
  type RequirementDto, type ExecUsageItem,
} from './requirement-service';
import { queryOne } from '../db/pool';
import { htmlToText } from './html-text';
import { assertNotDraining } from './runtime-state';
// REQ-2026-1779：分段 Trace（状态请求同步链路；后台诊断链路在 queue-observation 侧采集）
import { TeamTaskTrace, traceErrorCode } from './team-task-trace';
import { COMPARISON_CLAUSE, pickTeamComparison, sniffImageMime, type ComparisonDto } from './task-comparison';
// REQ-2026-1512：设计资料派发注入（清单 ID + 任务范围内读取方式 + 回执契约，设计 §7）
import { loadManifestForDispatch, assetRemotePath } from './design-asset-service';
import { buildAssetsTaskSection, ASSETS_READ_CLAUSE } from './asset-read-receipt';
// REQ-2026-1513：设计规范派发注入（锁定版本 + 任务范围内读取方式 + 回执契约，设计 §7）
import { loadVersionForDispatch, buildInventoryFilePayload } from './design-system-service';
import {
  buildDesignSystemSection, DESIGN_SYSTEM_READ_CLAUSE, dsRemotePath, DS_INVENTORY_NAME,
} from './design-system-receipt';
// REQ-2026-1514：设计摘要派发注入（解析版本 + 同版入口 + 角色重点 + 成员回执契约，设计 §8）
import { loadDigestForDispatch } from './design-digest-service';
import { buildDigestTaskSection, DIGEST_READ_CLAUSE, digestRemotePath } from './design-digest-receipt';
// REQ-2026-1515：视觉验收派发注入（场景段 + 批次 b1 + scenes.json；函数级运行期引用，双向 import 沿用先例）
import { getCurrentVisualPlan, setupVisualDispatch } from './visual-acceptance-service';
import { buildVisualTaskSection, VISUAL_CAPTURE_CLAUSE } from './visual-capture-receipt';
import {
  buildSubTaskDtos, buildStageStats, SUBTASK_STATUS_LABEL, STATUS_TO_STAGE, type TeamSubTaskDto, type TeamStageStatDto,
} from './stage-pipeline';
// REQ-2026-1569：多轮次执行（函数级运行期引用，双向 import 沿用本仓先例；顶层零跨模块调用）
import { bindRoundTask, buildRoundTaskSection, getLatestRound } from './requirement-round-service';
// REQ-2026-1770（E01）：团队配置快照采集（绑定成功后 fire-and-forget；服务内部吞异常 + 结构化日志）
import { captureDeclaredAtBinding } from './team-config-snapshot-service';
// 项目上下文包 P1（设计 docs/design/2026-12-19-project-context-pack.md §2.3/§2.4）：
// 项目概况 + 在途需求与依赖段注入；预算分配器替换尾部盲截（纯函数在 domain/project-context）
import { buildProjectContextSection } from './project-context-service';
import { assembleWithBudget, SECTION_PRIORITY, type BudgetSection } from '../domain/project-context';
// 项目上下文包 P2（设计 §3.6/D13）：项目档案综述段 + 任务文件实体（上传失败降级不取消）
import { loadProfileForDispatch } from './project-profile-service';
import { buildProfileTaskSection } from '../domain/project-profile';

/** 需求 → Agent 团队 TL：调用 AgentTeams Task API 创建任务，记录 taskId 并把状态置为「已发送」 */

function mapPriority(p: string): string {
  return p === 'P0' ? 'high' : p === 'P1' ? 'medium' : 'low';
}

function matrixId(localpart: string, domain: string): string {
  return '@' + localpart.replace(/^@/, '') + ':' + domain;
}

/** 任务正文：只带需求文本与仓库/流水线/云资源公开定位信息，不携带任何凭证。
 *  REQ-2026-1512：assetsSection（【设计资料】段+回执契约）置于云资源之后、需求描述之前——
 *  资料段优先保全（设计 §7.1）；无资料缺省零注入，输出与现状逐字一致。
 *  REQ-2026-1513：dsSection（【设计规范】段+回执契约）置于资料段之后、需求描述之前（同款截断防御，
 *  文件表 ≤30 行 + _inventory.json 任务文件兜底，设计 D10）；无规范缺省零注入。
 *  REQ-2026-1569：roundSection（【多轮执行上下文】段，预算 3500）置于 cloudCtx 之后、assetsSection 之前；
 *  缺省 undefined → 零注入，single 输出逐字节一致。
 *  项目上下文包 P1（设计 §2.3/§2.4）：projectSection（【项目概况】+【在途需求与依赖】，预算 3000）
 *  置于 cloudCtx 之后、roundSection 之前；缺省空串零注入。尾部 slice(0,12000) 盲截改为预算分配器：
 *  未超限输出逐字节一致；超限保描述/验收（配额 4000/2000 clip），可选段按优先级从低到高整段丢弃。
 *  项目上下文包 P2（设计 §3.6）：profileSection（【项目档案】综述，预算 2000）置于 projectSection 之后、
 *  roundSection 之前（分配器优先级 profileSection=45 > projectSection=40）；缺省空串零注入。 */
async function buildTaskContent(req: RequirementDto, assetsSection?: string, dsSection?: string, digestSection?: string, visualSection?: string, roundSection?: string, projectSection?: string, profileSection?: string, workflowExtraSection?: string): Promise<string> {
  const [repoCtx, pipeCtx, cloudCtx] = await Promise.all([
    buildRepoContext(req.projectId, req), buildPipelineContext(req.projectId), buildCloudResourceContext(req.projectId),
  ]);
  const sections: BudgetSection[] = [
    { key: 'header', required: true, text: [
      `【需求编号】${req.code}`,
      `【项目】${req.projectName || '默认项目'}`,
      `【标题】${req.title}`,
      `【优先级】${req.priority}`,
    ].join('\n') },
    { key: 'repoCtx', text: repoCtx, priority: SECTION_PRIORITY.repoCtx, label: '项目绑定代码库' },
    { key: 'pipeCtx', text: pipeCtx, priority: SECTION_PRIORITY.pipeCtx, label: '项目绑定流水线' },
    { key: 'cloudCtx', text: cloudCtx, priority: SECTION_PRIORITY.cloudCtx, label: '项目云资源' },
    // 项目上下文包 P1：项目概况 + 在途需求与依赖（空串零注入，输出与基线逐字节一致）
    { key: 'projectSection', text: projectSection ?? '', priority: SECTION_PRIORITY.projectSection, label: '项目上下文' },
    // 项目上下文包 P2：项目档案综述（空串零注入；全量地图走任务文件实体）
    { key: 'profileSection', text: profileSection ?? '', priority: SECTION_PRIORITY.profileSection, label: '项目档案' },
    // REQ-2026-1569：多轮上下文段（single 缺省零注入，逐字节不变）
    { key: 'round', text: roundSection ?? '', priority: SECTION_PRIORITY.round, label: '多轮执行上下文' },
    { key: 'assets', text: assetsSection ?? '', priority: SECTION_PRIORITY.assets, label: '设计资料' },
    { key: 'ds', text: dsSection ?? '', priority: SECTION_PRIORITY.ds, label: '设计规范' },
    // REQ-2026-1514：【设计摘要】段（D16 截断防御；无摘要缺省零注入）
    { key: 'digest', text: digestSection ?? '', priority: SECTION_PRIORITY.digest, label: '设计摘要' },
    // REQ-2026-1515：【视觉验收】段（同款截断防御；无场景缺省零注入）
    { key: 'visual', text: visualSection ?? '', priority: SECTION_PRIORITY.visual, label: '视觉验收' },
    { key: 'description', required: true, text: '【需求描述】\n' + (htmlToText(req.description) || '（无）') },
    { key: 'acceptance', required: true, text: '【验收标准】\n' + (htmlToText(req.acceptance) || '（无）') },
    // REQ-2026-1047：对比交付契约随任务正文送达 TL（不改 injectTeamContract/TL 提示词注入机制）
    { key: 'comparison', required: true, text: COMPARISON_CLAUSE },
    { key: 'source', required: true, text: '【来源】黑灯产线' },
    // REQ-2026-1733（设计 §6.2，additive）：流程节点附加要求段——引擎渲染后 promptTemplate + 输出契约段，
    // 追加现行 prompt 组装尾部；缺省/空串零注入（非流程派发输出逐字节不变）。
    // REQ-2026-1741 A3c（设计 §2.3）：声明 required:true——节点要求为节点任务核心载荷（含输出契约），
    // 不再进入 assembleWithBudget 可选段丢弃逻辑；段内自设上限并按 promptTemplate→上游结论→决策意见 收缩
    //（引擎 assembleWorkflowExtra 承载，必需段合计 ≤12000，描述/验收既有配额不变）。
    { key: 'workflowExtra', required: true, text: workflowExtraSection ?? '', priority: 110, label: '流程节点要求' },
  ];
  return assembleWithBudget(sections, 12000, { description: 4000, acceptance: 2000 });
}

function leaderOf(team: TeamSendContext) {
  const leader = (team.members.agents || []).find(a => a.teamRole === 'LEADER');
  if (!leader) throw new AdapterError('Agent 团队未配置 TL（LEADER 智能体）');
  return leader;
}

function buildVisibleMembers(team: TeamSendContext): TeamTaskMember[] {
  const out: TeamTaskMember[] = [];
  const seen = new Set<string>();
  const push = (m: TeamTaskMember) => {
    if (!m.userId || seen.has(m.userId)) return;
    seen.add(m.userId);
    out.push(m);
  };

  const humanUserId = team.matrixUserId || matrixId(team.verifiedBy, team.matrixDomain);
  push({ userId: humanUserId, displayName: team.verifiedBy, role: 'human' });
  for (const u of team.members.users || []) {
    push({ userId: matrixId(u.name, team.matrixDomain), displayName: u.name, role: 'human' });
  }
  for (const a of team.members.agents || []) {
    push({
      userId: matrixId(a.agentId, team.matrixDomain),
      displayName: a.name,
      role: a.teamRole === 'LEADER' ? 'leader' : 'worker',
    });
  }
  return out;
}

export async function sendRequirementToTeam(idOrCode: string, opts?: {
  attempt?: number;
  /** REQ-2026-1512：队列条目入队时绑定的清单（dispatchEntry 传入；重试沿用原绑定，设计 §5.4/§7.3） */
  assetManifestId?: number | null;
  /** REQ-2026-1513：队列条目入队时绑定的规范版本（dispatchEntry 传入；重试沿用原绑定，设计 §7.4） */
  designSystemVersionId?: number | null;
  /** REQ-2026-1514：队列条目绑定的解析版本（dispatchEntry 传入；先绑定后派发；bypassed/skipped 恒 null，设计 §8.1） */
  digestVersionId?: number | null;
  /** REQ-2026-1545（设计 §2.4）：目标团队注册 id（dispatchEntry 按队列行归属传入）；
   *  缺省/NULL = 首团队（旧队列行与非 dispatch 调用方现状语义不变） */
  teamId?: string | null;
  /** REQ-2026-1558（设计 §3.2 C2）：绑定 AC 实例名（dispatchEntry 按队列行绑定传入）——
   *  非空 → (project,instance,team_id) 精确解析（跨实例同 team_id 不串单）；NULL（旧数据）现状逐字 */
  acInstance?: string | null;
  /** 项目上下文包 P1（设计 §2.3）：队列条目 id（dispatchEntry 传入）——注入本需求依赖边/足迹/兄弟重合；
   *  缺省 null（非队列调用方）→ 相关单元跳过，在途需求行照常 */
  entryId?: number | null;
  /** REQ-2026-1733（设计 §6.2，additive）：流程节点附加要求（引擎渲染后 promptTemplate + 输出契约段）——
   *  追加现行 prompt 组装尾部，预算截断口径不变；缺省零注入（非流程调用方输出逐字节不变）。
   *  段进入 taskContent → body 哈希随节点要求变化（HD-BUG-008 幂等键语义自然覆盖） */
  extraPrompt?: string;
  /** REQ-2026-1741 A1（设计 §2.1，additive）：流程节点身份（格式 wf<instanceId>-<nodeId>-s<seq>）——
   *  非空时幂等键前缀追加 '-n'+nodeKey，修同需求同 attempt 多节点同 body 幂等去重串单；
   *  普通下发不传，前缀与键逐字不变（HD-BUG-008 语义零回归）。节点重试 attempt+1 已保证新键（seq 不变）。 */
  nodeKey?: string;
  /** REQ-2026-1764（设计 D4.6，additive）：派发操作者（推进链透传）——缺省 system auto-advance；
   *  落 agent_team_task_created 事件 payload.operator 与 queue.auto_dispatch 审计行 */
  operator?: import('./audit-service').AuditActor;
}): Promise<{
  taskId: string; teamName: string; requirement: RequirementDto;
}> {
  assertNotDraining(); // 优雅停机中拒绝新的团队任务创建（部署协调 P1）
  const detail = await getRequirementDetail(idOrCode);
  if (!detail) throw new AdapterError(`需求 ${idOrCode} 不存在`);
  const req = detail.requirement;

  // 已发送过则直接返回已记录的任务，避免重复创建
  if (req.teamTaskId) return { taskId: req.teamTaskId, teamName: '', requirement: req };

  // REQ-2026-1545（设计 §2.4）：按目标团队创建任务——显式 teamId 精确解析（未导入 422）；
  // 缺省首团队（旧数据回落口径）。后续 leaderOf/homeserver/body.teamId/assignedTo/visibleMembers
  // 全部自然跟随目标团队行，幂等键与资料/规范/摘要注入机制零改动
  // REQ-2026-1558（设计 §3.2 C2/D7）：绑定实例非空 → (project,instance,team_id) 精确解析；
  // 凭证改按团队行实例解析（实例自有 → 平台共享回落），不再用当前项目 agent 源实例（切换后凭证错配根因消除）；
  // body 结构与幂等键逐字不变（路由收敛靠解析，不改 body）
  const team = opts?.teamId
    ? await getProjectTeamSendContextByTeamId(req.projectId, opts.teamId, opts?.acInstance ?? null)
    : await getProjectTeamSendContext(req.projectId);
  const leader = leaderOf(team);
  const { ak, sk, securityToken } = await requireAgentcoreCreds(team.instance);
  const homeserver = await resolveHomeserverBase(team.workspaceId, team.region, ak, sk, securityToken);

  // REQ-2026-1512：加载绑定清单字节（缺失先于建任务抛 422，走队列既有 failed 路径）；
  // 清单内容进入 taskContent → 幂等键 body 哈希随清单变化（HD-BUG-008 语义自然覆盖）
  const assetManifestId = opts?.assetManifestId ?? null;
  const assetFiles = assetManifestId != null ? await loadManifestForDispatch(assetManifestId) : null;
  const assetsSection = assetFiles
    ? buildAssetsTaskSection(assetFiles.manifest) + '\n' + ASSETS_READ_CLAUSE
    : undefined;

  // REQ-2026-1513：加载绑定规范版本（缺失/包校验失败先于建任务抛 422，走队列既有 failed 路径）；
  // 规范段进入 taskContent → 幂等键 body 哈希随版本变化（HD-BUG-008 语义自然覆盖，机制零改动）。
  // 快照交叉校验：需求锁定摘要 vs 版本行 zip_sha256（不可变来源应恒等；不符 → 中止，防御性兜底）
  const designSystemVersionId = opts?.designSystemVersionId ?? null;
  const dsFiles = designSystemVersionId != null ? await loadVersionForDispatch(designSystemVersionId) : null;
  if (dsFiles && detail.designSystem && detail.designSystem.zipSha256 !== dsFiles.version.zipSha256) {
    throw new AdapterError('设计规范版本与需求锁定摘要不符，派发中止（请检查需求锁定状态）');
  }
  const dsSection = dsFiles
    ? buildDesignSystemSection(dsFiles.version) + '\n' + DESIGN_SYSTEM_READ_CLAUSE
    : undefined;

  // REQ-2026-1514：加载绑定解析版本（确定性重建 + 逐份 sha 比对，不符先于建任务抛 422 走既有 failed 路径）；
  // 摘要段进入 taskContent → 幂等键 body 哈希随版本变化（HD-BUG-008 语义自然覆盖，机制零改动）
  const digestVersionId = opts?.digestVersionId ?? null;
  const digestFiles = digestVersionId != null ? await loadDigestForDispatch(digestVersionId) : null;
  const digestSection = digestFiles
    ? buildDigestTaskSection(
        { ...digestFiles.version, designSystemLabel: dsFiles?.version.versionLabel ?? null },
        digestFiles.files, digestFiles.warnings) + '\n' + DIGEST_READ_CLAUSE
    : undefined;

  // REQ-2026-1515：视觉验收场景段（设计 §6.5）：有场景才注入（无场景缺省零注入，派发行为与现状逐字一致）；
  // 场景段进入 taskContent → 幂等键 body 哈希随场景变化（HD-BUG-008 语义自然覆盖，机制零改动）
  const visualPlan = await getCurrentVisualPlan(req.id);
  const visualSection = visualPlan
    ? buildVisualTaskSection(visualPlan.items, 1) + '\n' + VISUAL_CAPTURE_CLAUSE
    : undefined;

  // REQ-2026-1569（B8）/1603（D2）：轮次上下文段改轮次行驱动——读最新轮（pending/failed，即本轮）快照构建；
  // single 无轮次行不注入（taskContent 逐字节不变）。段进入 taskContent → body 哈希随轮次快照变化（HD-BUG-008 自然覆盖）
  let roundSection: string | undefined;
  const latestRound = await getLatestRound(req.id);
  if (latestRound && (latestRound.status === 'pending' || latestRound.status === 'failed')) {
    roundSection = buildRoundTaskSection(Number(latestRound.round_no), latestRound.input_snapshot);
  }
  // REQ-2026-1724（D7 additive）：团队任务优先级读最新轮确认版优先级（缺省继承 req.priority，legacy 逐字不变）
  const effectivePriority = latestRound?.input_snapshot?.confirmed?.priority ?? req.priority;

  // 项目上下文包 P1（设计 §2.3）：项目概况 + 在途需求与依赖段（entryId 由 dispatchEntry 传入；
  // 非队列调用方缺省 null → 依赖/足迹/兄弟单元跳过）；失败 → 空串零注入，绝不阻塞派发。
  // 段进入 taskContent → body 哈希随项目上下文变化（HD-BUG-008 自然覆盖，机制零改动）
  const projectSection = await buildProjectContextSection(req.projectId, req.id, opts?.entryId ?? null).catch(() => '');

  // 项目上下文包 P2（设计 §3.6）：项目档案综述段（无档案零注入）；全量地图/术语表在建任务后上传任务文件
  const profile = await loadProfileForDispatch(req.projectId).catch(() => null);
  const profileSection = profile ? buildProfileTaskSection(profile.summary) : '';

  const body: TeamTaskBody = {
    title: req.title.slice(0, 60),
    description: `黑灯产线需求 ${req.code} 的团队派发`,
    taskContent: await buildTaskContent(req, assetsSection, dsSection, digestSection, visualSection, roundSection, projectSection, profileSection, opts?.extraPrompt),
    priority: mapPriority(effectivePriority),
    teamId: team.teamName,
    assignedTo: {
      userId: matrixId(leader.agentId, team.matrixDomain),
      displayName: leader.name,
      assigneeType: 'leader',
    },
    reviewer: {
      channel: 'matrix',
      actorId: team.matrixUserId || matrixId(team.verifiedBy, team.matrixDomain),
      displayName: team.verifiedBy,
    },
    visibleMembers: buildVisibleMembers(team),
    metadata: {
      sourceSystem: 'heideng-dashboard',
      requirementId: String(req.id),
      requirementCode: req.code,
      projectId: String(req.projectId),
    },
  };

  // 幂等键（HD-BUG-008）：前缀含需求id与队列尝试次数，再追加 body 规范化短哈希。
  // 语义：同 attempt 同 body 的网络重试 → 同键 → 服务端幂等去重（不产生重复任务）；
  // body 变化（repoCtx/pipeCtx/cloudCtx 快照刷新、visibleMembers 成员变化、需求文本变化）
  // 或 attempt+1（failed 队首重试）→ 新键 → 不再撞旧记录的 409 IDEMPOTENCY_CONFLICT。
  const attempt = opts?.attempt ?? 1;
  // REQ-2026-1741 A1（设计 §2.1）：流程节点身份后缀——非空 nodeKey 追加 '-n'+nodeKey，
  // 同需求同 attempt 多节点同 body 时键不同（修幂等去重串单）；普通下发不传，前缀逐字不变（HD-BUG-008）
  const keyPrefix = 'create-task:heideng-' + req.id + '-a' + attempt
    + (opts?.nodeKey ? '-n' + opts.nodeKey : '');
  const idempotencyKey = buildCreateTaskIdempotencyKey(keyPrefix, body);
  const taskApi = {
    baseUrl: homeserver.replace(/\/+$/, '') + '/agentteams-app',
    accessToken: team.accessToken,
    body,
  };

  let task: CreatedTeamTask;
  try {
    task = await createTeamTask({ ...taskApi, idempotencyKey });
  } catch (e) {
    if (!(e instanceof IdempotencyConflictError)) throw e;
    // 409 兜底（HD-BUG-008）：同键已记录「另一份 body」的旧结果（认领它只会拿到过期上下文），
    // 追加一次性随机后缀换全新键重试恰好一次；随机 nonce 避免确定性后缀再次成为可复用稳定键。
    // 再失败则原样抛出，走队列既有 failed 路径（人工重试 attempt+1 必新键），无无限重试。
    const retryKey = idempotencyKey + '-r' + randomBytes(4).toString('hex');
    await addRequirementEvent(req.id, 'agent_team_idempotency_retry', null,
      '幂等键冲突（409 IDEMPOTENCY_CONFLICT），已换新键自动重试一次', { attempt });
    task = await createTeamTask({ ...taskApi, idempotencyKey: retryKey });
  }

  // REQ-2026-1558（设计 §2.3 W-exec）：创建响应 best-effort 提取 roomId（嵌套 task.roomId 或顶层 roomId；
  // 缺失 NULL，monitorHead 观测到 task.roomId 时守卫补空）——非密查询标识，可安全落库
  const createdRaw = ((task.raw.task && typeof task.raw.task === 'object') ? task.raw.task : task.raw) as Record<string, unknown>;
  const createdRoomId = typeof createdRaw.roomId === 'string' && createdRaw.roomId ? createdRaw.roomId : null;

  // REQ-2026-1512：把固定清单字节上传到任务文件空间 attachments/design-assets/（设计 §7.1，v1.1 通道修订）。
  // DEF-02（TL 仲裁）：平台 ACL 普通路径写入仅限任务 assignee，可见非 guest 成员可写 attachments/**；
  // BFF 团队令牌=创建者（可见 human 成员、非 assignee），故走 attachments/ 前缀（ASSET_REMOTE_DIR 单一事实源）。
  // 同 path 重传 = 覆盖（幂等）：同键去重/网络重试不产生重复文件。
  // 上传失败 → best-effort 取消任务（至多 2 次）+ 时间线留痕 → 抛错走 dispatchEntry 既有 failed 路径；
  // markRequirementSent 未执行：需求保持 review、无执行历史行；人工重试 attempt+1 新键新任务重新上传。
  // 残余风险（设计 R1）：取消两次均失败 → 孤儿任务留痕 events 含 taskId，人工经控制台取消。
  if (assetFiles) {
    const baseUrl = homeserver.replace(/\/+$/, '') + '/agentteams-app';
    try {
      for (const f of assetFiles.files) {
        await writeTaskFile({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          remotePath: assetRemotePath(f.name), fileName: f.name, bytes: f.bytes, contentType: f.mime,
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (let i = 0; i < 2; i++) {
        const ok = await cancelTeamTask({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          reason: '设计资料上传失败，派发中止（重试将创建新任务）',
        }).then(() => true).catch(() => false);
        if (ok) break;
      }
      await addRequirementEvent(req.id, 'assets_upload_failed', null,
        `设计资料任务文件上传失败，派发中止（taskId=${task.taskId}）：${msg}`,
        { taskId: task.taskId, manifestId: assetFiles.manifest.id, error: msg }).catch(() => undefined);
      throw new AdapterError(`设计资料上传失败：${msg}`);
    }
  }

  // REQ-2026-1513：把锁定版本的可用文件上传到任务文件空间 attachments/design-system/（设计 §7.1，D6）。
  // 仅上传校验通过的可用文件 + 全量清单 _inventory.json；原始 ZIP 与忽略项（含脚本）绝不上传。
  // 复用 writeTaskFile（attachments/ ACL 先例 = DTC-01 DEF-02）；同 path 重传 = 覆盖（幂等）。
  // 失败语义与资料上传完全同构：best-effort 取消任务（至多 2 次）+ 时间线留痕 → 既有 failed 路径；
  // markRequirementSent 未执行：需求保持 review、无执行历史行；人工重试 attempt+1 新键新任务重传同一锁定版本。
  if (dsFiles) {
    const baseUrl = homeserver.replace(/\/+$/, '') + '/agentteams-app';
    try {
      for (const f of dsFiles.files) {
        await writeTaskFile({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          remotePath: dsRemotePath(f.path), fileName: f.path.slice(f.path.lastIndexOf('/') + 1),
          bytes: f.bytes, contentType: f.mime,
        });
      }
      // 全量清单任务文件（正文文件表 ≤30 行的截断兜底，设计 D10；数据文件非脚本）
      const invBytes = buildInventoryFilePayload(dsFiles.version, dsFiles.inventory);
      await writeTaskFile({
        baseUrl, accessToken: team.accessToken, taskId: task.taskId,
        remotePath: dsRemotePath(DS_INVENTORY_NAME), fileName: DS_INVENTORY_NAME,
        bytes: invBytes, contentType: 'application/json',
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (let i = 0; i < 2; i++) {
        const ok = await cancelTeamTask({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          reason: '设计规范上传失败，派发中止（重试将创建新任务）',
        }).then(() => true).catch(() => false);
        if (ok) break;
      }
      await addRequirementEvent(req.id, 'design_system_upload_failed', null,
        `设计规范任务文件上传失败，派发中止（taskId=${task.taskId}）：${msg}`,
        { taskId: task.taskId, versionId: dsFiles.version.id, error: msg }).catch(() => undefined);
      throw new AdapterError(`设计规范上传失败：${msg}`);
    }
  }

  // REQ-2026-1514：把解析产物上传到任务文件空间 attachments/design-digest/（设计 §8.1，D5 唯一入口）。
  // 全体可见成员（TL/设计/前端/QA）读同一版本同一目录（Spike P1/P2 实证可见成员读权限）；
  // 复用 writeTaskFile（attachments/ ACL 先例 = DTC-01 DEF-02）；同 path 重传 = 覆盖（幂等）。
  // 失败语义与资料/规范上传完全同构：best-effort 取消（至多 2 次）+ 时间线留痕 → 既有 failed 路径；
  // markRequirementSent 未执行：需求保持 review；人工重试 attempt+1 新键新任务重传同一绑定版本。
  if (digestFiles) {
    const baseUrl = homeserver.replace(/\/+$/, '') + '/agentteams-app';
    try {
      for (const f of digestFiles.files) {
        await writeTaskFile({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          remotePath: digestRemotePath(f.path), fileName: f.path, bytes: f.bytes, contentType: f.contentType,
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      for (let i = 0; i < 2; i++) {
        const ok = await cancelTeamTask({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          reason: '设计摘要上传失败，派发中止（重试将创建新任务）',
        }).then(() => true).catch(() => false);
        if (ok) break;
      }
      await addRequirementEvent(req.id, 'digest_upload_failed', null,
        `设计摘要任务文件上传失败，派发中止（taskId=${task.taskId}）：${msg}`,
        { taskId: task.taskId, digestVersionId: digestFiles.version.id, error: msg }).catch(() => undefined);
      throw new AdapterError(`设计摘要上传失败：${msg}`);
    }
  }

  // 项目上下文包 P2（设计 §3.6/D13）：全量档案地图 + 术语表上传 attachments/project-context/。
  // 与设计资料强契约（上传失败取消任务）不同：本资料尽力而为——失败仅时间线留痕，不取消、不阻塞派发；
  // 正文综述段照常注入，指引措辞自带「文件缺失时以本段为准」降级语义。同 path 重传 = 覆盖（幂等）。
  if (profile && profile.mapMd) {
    const baseUrl = homeserver.replace(/\/+$/, '') + '/agentteams-app';
    try {
      await writeTaskFile({
        baseUrl, accessToken: team.accessToken, taskId: task.taskId,
        remotePath: 'attachments/project-context/profile-map.md', fileName: 'profile-map.md',
        bytes: Buffer.from(profile.mapMd, 'utf8'), contentType: 'text/markdown',
      });
      if (profile.glossary.length) {
        await writeTaskFile({
          baseUrl, accessToken: team.accessToken, taskId: task.taskId,
          remotePath: 'attachments/project-context/glossary.json', fileName: 'glossary.json',
          bytes: Buffer.from(JSON.stringify(profile.glossary, null, 2), 'utf8'), contentType: 'application/json',
        });
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await addRequirementEvent(req.id, 'project_context_upload_failed', null,
        `项目档案任务文件上传失败（已降级为正文综述段，派发不受影响）：${msg}`,
        { taskId: task.taskId, error: msg }).catch(() => undefined);
    }
  }

  const updated = await markRequirementSent({
    id: req.id,
    taskId: task.taskId,
    teamName: team.teamName,
    teamId: team.teamId,
    leaderAgentId: leader.agentId,
    // REQ-2026-1508：执行历史追加所需（H1）——projectId 定位项目，attempt 与 HD-BUG-008 幂等键同源
    projectId: req.projectId,
    attempt: opts?.attempt ?? 1,
    // REQ-2026-1512：执行历史快照清单（该任务实际上传/读取的清单；无资料 null）
    assetManifestId,
    // REQ-2026-1513：执行历史快照规范版本（该任务实际上传/读取的版本；无规范 null）
    designSystemVersionId,
    // REQ-2026-1514：执行历史快照解析版本（该任务实际上传/成员读取的版本；无摘要 null）
    digestVersionId,
    // REQ-2026-1558（设计 §2.3 W-exec/C3）：环境绑定落执行行（不可变身份快照，不存凭证）；
    // roomId 取创建响应 best-effort（缺失 NULL，monitorHead 观测到再守卫补空）
    acInstance: team.instance,
    region: team.region,
    workspaceId: team.workspaceId,
    roomId: createdRoomId,
    // REQ-2026-1764（设计 D4.6）：操作者与队列条目 id 透传（事件 operator + queue.auto_dispatch 审计；缺省不传键）
    ...(opts?.operator ? { operator: opts.operator } : {}),
    ...(opts?.entryId != null ? { queueEntryId: opts.entryId } : {}),
  });
  // REQ-2026-1569（B8）/1603（D2）：轮次任务绑定（G1：pending/failed→running，attempt+1；round_dispatched 事件仅命中时写）；
  // 挂点条件改轮次行驱动（复用上方同一次最新轮点查；G1 守卫本身幂等，0 行无副作用）。
  // 绑定失败上抛走 dispatchEntry 既有 failed 路径（与 markRequirementSent 写失败同口径）
  if (latestRound && (latestRound.status === 'pending' || latestRound.status === 'failed')) {
    await bindRoundTask(req.id, task.taskId, team.teamName);
  }
  // REQ-2026-1770（E01）：团队配置快照——下发/续轮/重试三类绑定事件共用本绑定点，绑定成功后采集。
  // fire-and-forget（零 await）：服务内部 try/catch + 结构化日志，失败不阻塞下发——返回值/状态/时序
  // 与基线逐字节一致（沿用 buildPipelineContext「读取失败不阻塞下发」约定）；幂等由 DB 五元组唯一约束保证。
  void captureDeclaredAtBinding({
    projectId: req.projectId, requirementId: req.id, taskId: task.taskId,
    team: { teamId: team.teamId, teamName: team.teamName, members: team.members },
    preBindRound: latestRound ? { status: latestRound.status, round_no: Number(latestRound.round_no) } : null,
    queueAttempt: opts?.attempt ?? 1,
  });
  // REQ-2026-1515：视觉验收派发注入（设计 §6.5/§12.3）：批次 b1 + scenes.json 任务文件 + 时间线事件。
  // best-effort 不阻断派发主流程（失败留痕，批次可由面板重采请求补建）；无场景需求零动作。
  if (visualPlan) {
    await setupVisualDispatch({
      requirementId: req.id, projectId: req.projectId, requirementCode: req.code, taskId: task.taskId,
      baseUrl: homeserver.replace(/\/+$/, '') + '/agentteams-app', accessToken: team.accessToken,
    }).catch(async e => {
      await addRequirementEvent(req.id, 'visual_dispatch_setup_failed', null,
        `视觉验收派发注入失败（不影响派发；可经面板重采补建批次）：${(e as Error).message.slice(0, 200)}`,
        { taskId: task.taskId }).catch(() => undefined);
    });
  }
  return { taskId: task.taskId, teamName: team.teamName, requirement: updated };
}

/** 团队任务进度 DTO（HD-BUG-005 契约：GET /api/requirements/:idOrCode/team-task） */
export interface TeamTaskProgressDto {
  taskId: string;
  status: string;
  statusLabel: string;
  processing: boolean;
  subTaskCount: number;
  completedSubTaskCount: number;
  /** 阻塞原因摘要（REQ-2026-1473 决策⑧：内存观测缓存只读并入；仅 status=blocked 时非 null，≤200 字） */
  blockedReason: string | null;
  /** 进入 blocked 的观测时间（ISO UTC；仅 status=blocked 时非 null） */
  blockedAt: string | null;
  /** REQ-2026-1502（设计 §2.1，additive）：子任务明细（AC 原序；stage 归一 + UTC 时间戳 + 时长） */
  subTasks: TeamSubTaskDto[];
  /** REQ-2026-1502（设计 §2.1，additive）：阶段有序统计（字典序 + unclassified 恒最后，count=0 也输出） */
  stages: TeamStageStatDto[];
  /** REQ-2026-1509（设计 §2.3，additive）：该团队任务执行历史行的用量（requirement_execution 只读并入，零 DB 写）。
   *  REQ-2026-1546：usage 由收敛后延迟补采填充（xtrace SLS，best-effort 只补空）；未采集/失败/窗口外保持 null，
   *  前端显「—」+中文口径说明，不造数。 */
  usage: ExecUsageItem[] | null;
  /** HD-BUG-xxx（additive）：卡死/启动异常子任务明细（与 subTasks 共用同一次 getTeamTask 响应）。
   *  REQ-2026-1779：状态路径零 Matrix 依赖——start 类（平台 start-timeout 权威信号/未接手启发式）
   *  纯内存判定直接透传；heartbeat 类（疑似停滞）的复核事实仅来自后台诊断缓存（queue-observation
   *  唯一通道，带时效 TTL）：新鲜事实 → 按房间活跃度抑制长回合误报（1569 语义保持）；
   *  缺失/过期/失败 → 保守抑制 heartbeat 候选（不误报，AC5），经 stallDiagnosis 显式告知。
   *  空数组 = 无（已确认的）卡死。前端据此在顶层仍 running 时显式预警「执行异常」。 */
  stalledSubtasks: TeamSubTaskStallDto[];
  /** REQ-2026-1765（additive 只读）：子任务待 TL 验收超时提示（主任务 running 且子任务 pending_review
   *  有效 updatedAt 距服务端当前 ≥15 分钟）。与 subTasks/stalledSubtasks 共用同一次 getTeamTask 响应，
   *  纯内存计算、零新增上游调用/DB 写/状态流转；仅提示「成果已交付、等 TL 验收」，不代表任务故障。
   *  无命中条目时字段整体缺省（不输出空数组）——非命中场景响应与旧版逐字节一致（旧数据兼容）。 */
  teamTaskReviewWait?: TeamTaskReviewWaitDto;
  /** REQ-2026-1779（additive 只读）：心跳停滞复核诊断可用性（仅当本次纯检测存在 heartbeat 候选时输出；
   *  无候选场景响应与旧版逐字节一致）。available=false 时 stalledSubtasks 不含 heartbeat 类条目
   *  （保守抑制防误报），前端据此显式展示「无诊断数据」而非停滞告警（AC5）。
   *  诊断事实由后台 queue-observation 唯一通道产生，本字段只读透传其时效元数据，零新增上游调用。 */
  stallDiagnosis?: TeamStallDiagnosisDto;
}

/** REQ-2026-1779：心跳停滞复核诊断可用性 DTO（additive；仅 heartbeat 候选存在时附加） */
export interface TeamStallDiagnosisDto {
  /** 是否存在新鲜（TTL 内）且房间读取成功的后台诊断事实 */
  available: boolean;
  /** 后台诊断观测时间（ISO UTC）；从未诊断 null */
  observedAt: string | null;
  /** 诊断事实年龄（整数毫秒）；从未诊断 null */
  ageMs: number | null;
  /** 本次被保守抑制的 heartbeat 候选数（available=true 时为房间活跃度抑制数） */
  suppressedCandidates: number;
  /** 不可用原因：missing=无诊断事实 stale=事实过期 failed=房间读取失败；available=true 时 null */
  unavailableReason: 'missing' | 'stale' | 'failed' | null;
}

/** Task API 状态 → 中文标签（未知状态原样透传）。
 *  REQ-2026-1728（P2-B6，additive export）：供交付成果聚合主任务卡 statusLabel 复用；常量本体与既有消费零改动。 */
export const TEAM_TASK_STATUS_LABEL: Record<string, string> = {
  pending: '待启动', running: '执行中', paused: '已暂停', blocked: '已阻塞',
  pending_review: '待验收', completed: '已完成', failed: '失败', cancelled: '已取消',
};

/** 终态集合：到终态后前端停止轮询；未知状态按处理中保守对待 */
const TEAM_TASK_TERMINAL = new Set(['completed', 'failed', 'cancelled']);

/* ---------------- 子任务卡死 / 启动异常检测（HD-BUG-xxx） ----------------
 * 背景：AgentTeams 顶层任务异常时可能长期停在 running（如子任务依赖的 QwenPaw 工作空间不可用，
 *  反复 Run failed 但顶层状态不回写），dashboard 只透传顶层 status 会把「执行中」误判为正常。
 * 结论：以子任务层面权威信号判定卡死，additive 只读透传，不驱动任何状态流转/队列推进/终态收敛。
 *
 * 权威信号（基础判定零新增上游调用——元数据就在既有 getTeamTask 响应里）：
 *  1) 启动卡死（kind=start）：子任务 metadata._fallback.strategies["start-timeout"].attempts ≥ 1——
 *     平台已 N 次启动超时提醒（start_timeout fallback），子任务仍未接手（lastHeartbeatAt 恒 null）。
 *  2) 心跳停滞（kind=heartbeat）：曾有历史心跳但最近一次已超阈值（执行中静默/疑似卡死）。
 *     误报修复（REQ-2026-1569 实证）：QwenPaw 长回合不上报子任务心跳，仅凭心跳会误判执行中为卡死；
 *     存在 heartbeat 候选时 best-effort 交叉验证任务室消息活跃度（指派人近 20min 发过消息 → 抑制），
 *     见下方 detectStalledSubtasksWithRoomCheck / fetchRoomLastActivity。
 * 兜底启发式：无 fallback 信号时，assigned 且无心跳且指派时间超阈值 → 启动卡死（阈值保守防误报）。
 * 仅评估非终态子任务；纯函数（nowMs 作入参），确定性可复算。 */

/** 子任务启动卡死兜底阈值（已指派但无心跳超过该时长判「启动异常」，默认 10 分钟） */
export const SUBTASK_START_STALL_MS = 10 * 60_000;
/** 子任务心跳停滞阈值（最近一次心跳超过该时长判「执行卡死」，默认 20 分钟） */
export const SUBTASK_HEARTBEAT_STALL_MS = 20 * 60_000;

/** 卡死子任务摘要（additive DTO） */
export interface TeamSubTaskStallDto {
  subTaskId: string;
  title: string;
  /** AC 原始状态原样透传 */
  status: string;
  statusLabel: string;
  assigneeName: string;
  /** 卡死类型：start=启动超时/未接手；heartbeat=心跳停滞 */
  kind: 'start' | 'heartbeat';
  /** 平台 start-timeout fallback 已尝试次数（无/0 为 null）；启动卡死的重要判定依据 */
  startTimeoutAttempts: number | null;
  /** 中文原因摘要（≤200 字） */
  reason: string;
  /** 判定依据时间（ISO UTC）：start 取 assignedAt/createdAt，heartbeat 取 lastHeartbeatAt；缺失 null */
  referenceAt: string | null;
  /** 卡死持续时长（整数毫秒，nowMs − reference）；reference 缺失 null */
  stalledForMs: number | null;
}

/** 从子任务 metadata 提取平台 start-timeout fallback 的已尝试次数（>0 才有意义，否则 null）。
 *  结构防御：逐层 is-object 校验，平台内部字段形状变化只降级为 null（回退启发式），不抛错。 */
function startTimeoutAttempts(raw: Record<string, unknown>): number | null {
  const meta = (raw.metadata && typeof raw.metadata === 'object' ? raw.metadata : {}) as Record<string, unknown>;
  const fb = (meta._fallback && typeof meta._fallback === 'object' ? meta._fallback : {}) as Record<string, unknown>;
  const strategies = (fb.strategies && typeof fb.strategies === 'object' ? fb.strategies : {}) as Record<string, unknown>;
  const startTimeout = (strategies['start-timeout'] && typeof strategies['start-timeout'] === 'object'
    ? strategies['start-timeout'] : {}) as Record<string, unknown>;
  const n = Number(startTimeout.attempts ?? 0);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** 检测卡死子任务（纯函数，nowMs 入参保证确定性可复算）。
 *  仅评估非终态（completed/failed/cancelled 跳过）；返回数组为空 = 无卡死。
 *  roomActivity（可选，发送者 MXID → 最近消息毫秒时间戳）：心跳停滞交叉验证——
 *  QwenPaw worker 长回合期间不上报子任务心跳（lastHeartbeatAt 冻结在接手时刻，
 *  REQ-2026-1569 实证：FE 35 分钟无心跳但正常完成），仅凭心跳会把执行中误判卡死。
 *  指派人在阈值窗口内于任务室发过消息 → 视为仍在执行，抑制 heartbeat 类判定；
 *  start 类（平台 start-timeout 权威信号/未接手启发式）不受影响。null/缺省 = 未知，保持原判。 */
export function detectStalledSubtasks(
  rawSubTasks: Array<Record<string, unknown>>,
  nowMs: number,
  roomActivity?: Record<string, number> | null,
): TeamSubTaskStallDto[] {
  const out: TeamSubTaskStallDto[] = [];
  for (const raw of rawSubTasks) {
    if (!raw || typeof raw !== 'object') continue;
    const status = String(raw.status ?? '');
    if (TEAM_TASK_TERMINAL.has(status)) continue;
    const subTaskId = String(raw.subTaskId ?? '');
    const title = String(raw.title ?? '');
    const assignee = (raw.assignedTo && typeof raw.assignedTo === 'object' ? raw.assignedTo : {}) as Record<string, unknown>;
    const assigneeName = String(assignee.displayName ?? '');
    const statusLabel = SUBTASK_STATUS_LABEL[status] || status;
    const assignedAt = cstToUtc(raw.assignedAt)?.getTime() ?? null;
    const createdAt = cstToUtc(raw.createdAt)?.getTime() ?? null;
    const lastHeartbeatAt = cstToUtc(raw.lastHeartbeatAt)?.getTime() ?? null;
    const startRef = assignedAt ?? createdAt;
    const base = { subTaskId, title, status, statusLabel, assigneeName };

    // 1) 启动卡死（权威）：平台已 N 次 start-timeout 提醒仍未接手
    const attempts = startTimeoutAttempts(raw);
    if (attempts !== null) {
      out.push({
        ...base,
        kind: 'start',
        startTimeoutAttempts: attempts,
        reason: `子任务启动超时（平台已 ${attempts} 次提醒，Agent 可能未启动或运行环境异常）`,
        referenceAt: startRef ? new Date(startRef).toISOString() : null,
        stalledForMs: startRef ? Math.max(0, nowMs - startRef) : null,
      });
      continue;
    }
    // 2) 启动卡死（兜底启发式）：已指派无心跳且指派超过阈值
    if (lastHeartbeatAt === null && startRef !== null && nowMs - startRef >= SUBTASK_START_STALL_MS) {
      out.push({
        ...base,
        kind: 'start',
        startTimeoutAttempts: null,
        reason: '子任务已指派但长时间未启动（无心跳）',
        referenceAt: startRef ? new Date(startRef).toISOString() : null,
        stalledForMs: Math.max(0, nowMs - startRef),
      });
      continue;
    }
    // 3) 心跳停滞：曾有历史心跳但最近一次已超阈值（房间活跃度交叉验证可抑制，见函数头注）
    if (lastHeartbeatAt !== null && nowMs - lastHeartbeatAt >= SUBTASK_HEARTBEAT_STALL_MS) {
      const assigneeUserId = String(assignee.userId ?? '');
      const lastMsgAt = roomActivity && assigneeUserId ? roomActivity[assigneeUserId] : undefined;
      if (typeof lastMsgAt === 'number' && nowMs - lastMsgAt < SUBTASK_HEARTBEAT_STALL_MS) continue;
      out.push({
        ...base,
        kind: 'heartbeat',
        startTimeoutAttempts: null,
        reason: '子任务执行中心跳停滞（长时间无进展）',
        referenceAt: new Date(lastHeartbeatAt).toISOString(),
        stalledForMs: Math.max(0, nowMs - lastHeartbeatAt),
      });
    }
  }
  return out;
}

/* ---------------- 心跳停滞误报修复：任务室活跃度交叉验证 ----------------
 * 背景（REQ-2026-1569 实证，2026-12-18）：QwenPaw worker 的长回合（35min+）期间不调用
 * at-cli subtask heartbeat，子任务 lastHeartbeatAt 冻结在接手时刻，20min 阈值把正常执行
 * 误判为卡死（FE/BE 双双误报，FE 随后正常 completed）。任务室消息是执行活性的权威旁证：
 * 指派人近期在任务室发过消息（工具回显/推理均为 m.room.message）→ 抑制 heartbeat 类判定。
 * 纪律：仅存在 heartbeat 候选时才读房间（其余场景零新增上游调用）；30s 内存缓存防重复翻页；
 * 读取失败回落原判（后台边沿口径）；纯只读零 DB 写。
 * REQ-2026-1779：房间翻页仅由后台诊断通道执行（queue-observation scheduleStallDiagnosis）；
 * 状态接口只读消费诊断事实（computeStatusStalls），缺失/过期/失败保守抑制不误报（AC5）。 */

/** 房间活跃度缓存（roomId → 采集时刻 + 各发送者最近消息毫秒时间戳）；null = 读取失败（同样缓存防穿透）。
 *  REQ-2026-1779：本缓存仅由后台诊断通道写入（状态路径只读消费，绝不触发翻页）；容量上限防无界增长。 */
const roomActivityCache = new Map<string, { at: number; activity: Record<string, number> | null }>();
/** 缓存 TTL：与队列 poller 30s 节奏一致（防重复翻页的去重窗口；消费侧时效另见 stallDiagnosisTtlMs） */
const ROOM_ACTIVITY_TTL_MS = 30_000;

/** REQ-2026-1779：后台诊断房间读取治理参数（读时取值，env 可配；非法/缺省回落默认） */
function roomActivityMaxPages(): number {
  const v = Number(process.env.HD_ROOM_ACTIVITY_MAX_PAGES);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 10;
}
function roomActivityBudgetMs(): number {
  const v = Number(process.env.HD_ROOM_ACTIVITY_BUDGET_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 10_000;
}
function roomActivityPageTimeoutMs(): number {
  const v = Number(process.env.HD_ROOM_ACTIVITY_PAGE_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 5_000;
}
function roomActivityCacheMax(): number {
  const v = Number(process.env.HD_ROOM_ACTIVITY_CACHE_MAX);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : 500;
}

/** 只读缓存条目（后台诊断取采集时刻作 observedAt；状态路径经诊断事实消费，不直接读本函数） */
export function roomActivityCacheEntry(roomId: string): { at: number; activity: Record<string, number> | null } | null {
  return roomActivityCache.get(roomId) ?? null;
}
/** 隔离测试/终态清理钩子：清单个房间或全部缓存 */
export function resetRoomActivityCache(roomId?: string): void {
  if (roomId) roomActivityCache.delete(roomId); else roomActivityCache.clear();
}
/** 只读统计（隔离测试用） */
export function roomActivityCacheStats(): { size: number } { return { size: roomActivityCache.size }; }

function cacheRoomActivity(roomId: string, entry: { at: number; activity: Record<string, number> | null }): void {
  roomActivityCache.set(roomId, entry);
  const max = roomActivityCacheMax();
  while (roomActivityCache.size > max) {
    const oldestKey = roomActivityCache.keys().next().value;
    if (oldestKey === undefined) break;
    roomActivityCache.delete(oldestKey);
  }
}

/** 读任务室各发送者最近消息时间（dir=b 翻页直至覆盖 windowMs 窗口或到上限）。
 *  任何失败返回 null（调用方回落原判定）；结果缓存 30s。只读，不落库。
 *  REQ-2026-1779：仅后台诊断通道调用（状态路径零 Matrix 依赖）。治理 additive：
 *  - 分页上限 HD_ROOM_ACTIVITY_MAX_PAGES（缺省 10 逐字不变）；
 *  - 总耗时预算 HD_ROOM_ACTIVITY_BUDGET_MS（缺省 10s）：逐页透传剩余预算，耗尽即中止在途页（signal 取消）；
 *  - 单页超时 HD_ROOM_ACTIVITY_PAGE_TIMEOUT_MS（缺省 5s，与剩余预算取小）；
 *  - trace：Matrix 每页耗时/条数/结果 + 超时/取消/缓存命中标记（无密钥与消息正文）。 */
export async function fetchRoomLastActivity(opts: {
  homeserver: string; accessToken: string; roomId: string; windowMs: number;
  trace?: TeamTaskTrace; signal?: AbortSignal;
}): Promise<Record<string, number> | null> {
  const now = Date.now();
  const cached = roomActivityCache.get(opts.roomId);
  if (cached && now - cached.at < ROOM_ACTIVITY_TTL_MS) {
    opts.trace?.mark('room_cache_hit', { ageMs: now - cached.at, ok: cached.activity !== null });
    return cached.activity;
  }
  const maxPages = roomActivityMaxPages();
  const deadline = now + roomActivityBudgetMs();
  const ac = new AbortController();
  const onExternalAbort = () => ac.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ac.abort();
    else opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  let activity: Record<string, number> | null = null;
  let pages = 0;
  let timedOut = false;
  let cancelled = false;
  let windowCovered = false;
  try {
    const map: Record<string, number> = {};
    let from: string | undefined;
    let oldest = now;
    for (let page = 0; page < maxPages; page++) {
      const remaining = deadline - Date.now();
      if (ac.signal.aborted) { cancelled = true; break; }
      if (remaining <= 0) { timedOut = true; break; }
      const pageTimeout = Math.max(1, Math.min(roomActivityPageTimeoutMs(), remaining));
      const t0 = Date.now();
      pages = page + 1;
      try {
        const { events, nextCursor } = await readRoomMessages({
          homeserver: opts.homeserver, accessToken: opts.accessToken, roomId: opts.roomId, limit: 100, from,
          timeoutMs: pageTimeout, signal: ac.signal,
        });
        for (const ev of events) {
          const ts = ev.ts ? Date.parse(ev.ts) : NaN;
          if (!Number.isFinite(ts)) continue;
          if (ts < oldest) oldest = ts;
          if (!ev.sender) continue;
          if (!(ev.sender in map) || ts > map[ev.sender]) map[ev.sender] = ts;
        }
        opts.trace?.markTimed('matrix_page', Date.now() - t0, true, { page: pages, events: events.length, result: 'ok' });
        if (!nextCursor || oldest <= now - opts.windowMs) { windowCovered = true; break; }
        from = nextCursor;
      } catch (e) {
        const code = traceErrorCode(e);
        timedOut = code === 'MX_TIMEOUT';
        cancelled = code === 'MX_CANCELLED' || ac.signal.aborted;
        opts.trace?.markTimed('matrix_page', Date.now() - t0, false, { page: pages, result: timedOut ? 'timeout' : cancelled ? 'cancelled' : 'error', code });
        throw e; // 任何页失败 → 整体 null（与改前回落语义一致）
      }
    }
    activity = map;
  } catch { activity = null; }
  finally {
    if (opts.signal) opts.signal.removeEventListener('abort', onExternalAbort);
  }
  if (pages >= maxPages && !windowCovered && activity !== null) {
    opts.trace?.mark('room_page_cap', { pages, windowCovered: false });
  }
  opts.trace?.mark('room_fetch', { pages, windowCovered, timedOut, cancelled, ok: activity !== null });
  cacheRoomActivity(opts.roomId, { at: now, activity });
  return activity;
}

/** 卡死检测 + 心跳停滞房间活跃度交叉验证。
 *  REQ-2026-1779：本函数是「疑似停滞复核」的唯一执行入口，仅供后台诊断通道调用
 *  （queue-observation 的 scheduleStallDiagnosis：30s 观测 / 启动重建）——状态请求路径零 Matrix 依赖，
 *  只读消费后台诊断事实（computeStatusStalls）。先纯检测；仅当存在 heartbeat 类候选且 roomId 可用时
 *  best-effort 读房间活跃度并重算；读取失败/无 roomId → 保持原判（后台边沿事件口径与修复前一致）。
 *  room 传 null 等价纯检测。opts.trace/signal additive：分段 Trace 与总预算取消透传。 */
export async function detectStalledSubtasksWithRoomCheck(
  rawSubTasks: Array<Record<string, unknown>>,
  nowMs: number,
  room: { homeserver: string; accessToken: string; roomId: string } | null,
  opts?: { trace?: TeamTaskTrace; signal?: AbortSignal },
): Promise<TeamSubTaskStallDto[]> {
  const first = detectStalledSubtasks(rawSubTasks, nowMs);
  if (!room || !room.roomId || !first.some(s => s.kind === 'heartbeat')) return first;
  const activity = await fetchRoomLastActivity({
    homeserver: room.homeserver, accessToken: room.accessToken, roomId: room.roomId,
    windowMs: SUBTASK_HEARTBEAT_STALL_MS,
    trace: opts?.trace, signal: opts?.signal,
  }).catch(() => null);
  return activity ? detectStalledSubtasks(rawSubTasks, nowMs, activity) : first;
}

/* ---------------- REQ-2026-1779：后台诊断事实只读消费（状态路径零 Matrix 依赖） ----------------
 * 诊断事实由 queue-observation 后台唯一通道产生并注册读取器（requirement-service 读取器先例同款，
 *  var 承载防模块环/导入顺序 TDZ）。状态路径仅消费新鲜事实：
 *  - 新鲜且房间读取成功 → 用缓存活跃度重算（1569 抑制语义逐字保持，只是数据源改后台缓存）；
 *  - 缺失/过期/失败 → 保守抑制 heartbeat 候选（AC5 不误报），start 类权威信号不受影响；
 *  - 无 heartbeat 候选 → stallDiagnosis 字段整体缺省（响应与旧版逐字节一致）。 */

/** 诊断事实读取器注册表在 requirement-service（StallDiagnosisFactView / registerStallDiagnosisReader /
 *  readStallDiagnosisFact）——与观测/执行人读取器同款先例：queue-observation 顶层注册仅依赖
 *  requirement-service，避免对 requirement-team-service 的顶层函数调用在 CJS 循环导入顺序下
 *  命中未初始化导出（req-2026-1680 路由测试加载序实证）。本模块经既有 import 边只读消费。 */

/** 诊断事实消费时效（读时取值）：缺省 90s ≈ 3 个观测周期（30s poller + 诊断时长余量）；
 *  超期事实不再用于抑制判定（stale），防过期房间活跃度污染实时状态 */
export function stallDiagnosisTtlMs(): number {
  const v = Number(process.env.HD_STALL_DIAGNOSIS_TTL_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : 90_000;
}

/** 状态路径停滞判定（纯内存 + 只读缓存消费；零上游调用、零 Matrix 依赖、零 DB 写）。
 *  返回 stalled（透传 DTO）与 diagnosis（仅 heartbeat 候选存在时非 null，additive 字段）。 */
export function computeStatusStalls(
  rawSubTasks: Array<Record<string, unknown>>,
  nowMs: number,
  taskId: string,
  roomId: string,
): { stalled: TeamSubTaskStallDto[]; diagnosis: TeamStallDiagnosisDto | null } {
  const first = detectStalledSubtasks(rawSubTasks, nowMs);
  const heartbeatCandidates = first.filter(s => s.kind === 'heartbeat');
  if (heartbeatCandidates.length === 0) return { stalled: first, diagnosis: null };
  const fact = roomId ? readStallDiagnosisFact(taskId) : null;
  const ttl = stallDiagnosisTtlMs();
  const fresh = !!fact && fact.roomId === roomId && nowMs - fact.observedAt <= ttl;
  if (fresh && fact!.ok && fact!.activity) {
    // 新鲜成功事实：与改前同函数同语义重算（活跃度数据源 = 后台缓存而非同步翻页）
    const verified = detectStalledSubtasks(rawSubTasks, nowMs, fact!.activity);
    const suppressed = heartbeatCandidates.length - verified.filter(s => s.kind === 'heartbeat').length;
    return {
      stalled: verified,
      diagnosis: {
        available: true,
        observedAt: new Date(fact!.observedAt).toISOString(),
        ageMs: nowMs - fact!.observedAt,
        suppressedCandidates: Math.max(0, suppressed),
        unavailableReason: null,
      },
    };
  }
  // 缺失/过期/失败/房间不符 → 保守抑制全部 heartbeat 候选（start 类权威信号保留）
  const unavailableReason: 'missing' | 'stale' | 'failed' = !fact ? 'missing'
    : !fresh ? 'stale'
    : fact.readAttempted ? 'failed' : 'missing';
  return {
    stalled: first.filter(s => s.kind !== 'heartbeat'),
    diagnosis: {
      available: false,
      observedAt: fact ? new Date(fact.observedAt).toISOString() : null,
      ageMs: fact ? nowMs - fact.observedAt : null,
      suppressedCandidates: heartbeatCandidates.length,
      unavailableReason,
    },
  };
}

/* ---------------- REQ-2026-1765：子任务待 TL 验收超时提示（additive 只读） ----------------
 * 背景（真实场景 REQ-2026-1763）：独立评审子任务提交成果后长期停在 pending_review，主任务仍 running，
 * 需求详情页看不出「卡在谁身上」。本提示把「成果已交付、等 TL 验收」的等待时长显式化——仅提示，
 * 建议 TL 核对子任务成果，不代表任务故障，不驱动任何状态流转/自动批准/改派/调度干预。
 * 纪律（与 stalledSubtasks 同款 additive 先例）：
 * - 复用 getRequirementTeamTask 已取回数据（buildSubTaskDtos 归一明细），纯内存计算，
 *   零新增 Task API/外部调用/DB 写/状态流转；
 * - 仅主任务 status==='running'（字面相等，非 processing、非终态兜底）才计算；
 * - 无命中条目时字段整体缺省（不输出空数组），非命中场景响应与旧版逐字节一致；
 * - 不改 TEAM_TASK_TERMINAL 终态停止轮询口径与 detectStalledSubtasks 既有行为：
 *   pending_review 子任务可能同时命中既有卡死预警（如心跳停滞）属既有行为，两维度独立、
 *   互不抑制、保持不变（本提示不做去重告警合并）。 */

/** 待 TL 验收等待阈值（分钟，含）：有效 updatedAt 距服务端当前 ≥15 分钟才产出条目；14 分钟不产出 */
export const TEAM_TASK_REVIEW_WAIT_THRESHOLD_MINUTES = 15;

/** 待 TL 验收超时条目（additive DTO；updatedAt 为 buildSubTaskDtos 归一后的 ISO UTC 原样透传） */
export interface TeamTaskReviewWaitItemDto {
  subTaskId: string;
  title: string;
  /** AC 原始状态原样透传（命中条目恒 pending_review） */
  status: string;
  statusLabel: string;
  /** 等待整分钟数 = Math.floor((nowMs − updatedAtMs) / 60000)，≥15 */
  minutesWaiting: number;
  updatedAt: string;
}

/** 待 TL 验收超时提示（additive DTO；仅命中时填充，无命中整体缺省） */
export interface TeamTaskReviewWaitDto {
  thresholdMinutes: number;
  items: TeamTaskReviewWaitItemDto[];
}

/** 检测待 TL 验收超时子任务（纯函数，nowMs 入参保证确定性可复算，detectStalledSubtasks 同范式）。
 *  入参为 buildSubTaskDtos 归一明细（updatedAt 已经 cstToUtc 归一为 ISO|null，AC 原序）。
 *  规则（TL 定稿契约）：
 *  - 主任务 status 非 'running'（字面相等）→ null（completed/failed/cancelled/pending/paused/blocked/
 *    pending_review/未知状态整体不产出）；
 *  - 仅子任务 status==='pending_review' 且 updatedAt 有效（存在、可解析、不晚于 nowMs）参与；
 *    缺失/非法/未来一律跳过该条——不推测、不回退 createdAt；
 *  - minutesWaiting=Math.floor((nowMs−updatedAtMs)/60000)，仅 ≥15（含）产出；
 *  - 多条按 minutesWaiting 降序；同分钟保持 subTasks 原序（Array.sort 稳定排序）；
 *  - 无命中 → null（调用方据此整体缺省字段，不输出空数组）。 */
export function detectTeamTaskReviewWait(
  status: string,
  subTaskDtos: TeamSubTaskDto[],
  nowMs: number,
): TeamTaskReviewWaitDto | null {
  if (status !== 'running') return null;
  const items: TeamTaskReviewWaitItemDto[] = [];
  for (const s of subTaskDtos) {
    if (!s || typeof s !== 'object') continue;
    if (s.status !== 'pending_review') continue;
    if (!s.updatedAt) continue;
    const updatedMs = Date.parse(s.updatedAt);
    // 缺失/非法/未来时间一律跳过（不推测、不回退 createdAt）
    if (!Number.isFinite(updatedMs) || updatedMs > nowMs) continue;
    const minutesWaiting = Math.floor((nowMs - updatedMs) / 60_000);
    if (minutesWaiting < TEAM_TASK_REVIEW_WAIT_THRESHOLD_MINUTES) continue;
    items.push({
      subTaskId: s.subTaskId,
      title: s.title,
      status: s.status,
      statusLabel: s.statusLabel,
      minutesWaiting,
      updatedAt: s.updatedAt,
    });
  }
  if (items.length === 0) return null;
  // 降序；同分钟保持原序（ES2019+ Array.sort 稳定，Node 运行时保证）
  items.sort((a, b) => b.minutesWaiting - a.minutesWaiting);
  return { thresholdMinutes: TEAM_TASK_REVIEW_WAIT_THRESHOLD_MINUTES, items };
}

/* ---------------- REQ-2026-1723 阶段二：team-task 外呼预算 + 连续失败退避 + 熔断半开 ----------------
 * 背景（round2 03 根因 R1/R2、06 路线图阶段二）：FE 2.5s 轮询叠加每请求全量解析放大上游；
 * 上游慢时请求无限堆积。治理三件套（回退粒度各自独立）：
 * - 预算分级：解析缓存命中后 Task API 预算缺省 2.5s 级（HD_TEAM_TASK_BUDGET_MS 可配；
 *   设 30000 即恢复改前预算）；解析段由 agentcore-sso 不变量缓存承接。
 * - 连续失败退避 + 熔断半开：按 taskApiBase（上游实例）维度。连续上游失败（超时/网络/5xx）
 *   达阈值 → open：冷却期内快速失败（零外呼，中文文案含重试秒数 hint 供 FE 退避承接）；
 *   冷却到期 → half-open 恰放一个探测：成功 → closed 清零；失败 → 重开且冷却翻倍退避（封顶）。
 *   401/403（凭证类）与 409/4xx（业务类）不计上游失败，防熔断误判。
 *   GAP-2（第三轮评审返修）：探针任何结局必释放 halfOpenInflight（调用侧 try/finally）——
 *   非上游错误（401/403/404/4xx）只释放探测位、熔断状态保持原样（冷却已到期），下次调用可再探测；
 *   不据此直接 closed：4xx 仅证明上游可达，不证明健康恢复（凭证失效仍可能持续），保守留闸防误判。
 * - 实时任务状态/结果绝不缓存：本闸门只决定「是否发起外呼」，放行的每次调用都实时取数。
 * - HD_TEAM_TASK_BREAKER=0 → 熔断关闭（预算仍生效）。poller/monitor 30s 节奏路径不经本闸门
 *   （其防重叠由在途守卫承接，降级路径既有 recordMonitorDegraded 语义不变）。 */

/* REQ-2026-1737（R4 契约 6）取舍注记（设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §9）：
 * 本轮熔断/退避保留每 Pod（下方 teamTaskBreakers Map 及闸门逻辑零改动）。多副本取舍成文：
 * - 阈值被副本数稀释：每 Pod 独立计数连续失败，部分降级时失败被负载均衡打散，任一 Pod 难凑齐
 *   连续阈值（缺省 3）→ 熔断可能永不触发，保护弱于单实例口径；彻底宕机时各 Pod 仍各自开闸。
 * - 半开探测放大：冷却到期每 Pod 各放一个探针，全局 ≤N 个并发探针（单实例为 1）。
 * - 本轮可接受理由：monitor/poller 30s 主路径不经本闸门（R1 leader-only 单活），预算/并发限额仍生效；
 *   现网 replicas=1（R4 不改 manifests），稀释实际不生效；R5 扩副本前复评。HD_TEAM_TASK_BREAKER=0 逃生门保持。
 * - 后续共享候选 A（推荐，本轮不实现）：team_task_breaker 小表 + 条件 UPDATE 计数/探针领取（设计 §9.3）。 */
const TEAM_TASK_BUDGET_DEFAULT_MS = 2500;
const BREAKER_BASE_COOLDOWN_MS = 5000;
const BREAKER_MAX_COOLDOWN_MS = 60000;
const BREAKER_FAILURE_THRESHOLD_DEFAULT = 3;

/** team-task 进度路径 Task API 预算（读时取值；非法/缺省 → 2.5s 级） */
export function teamTaskBudgetMs(): number {
  const v = Number(process.env.HD_TEAM_TASK_BUDGET_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : TEAM_TASK_BUDGET_DEFAULT_MS;
}
function breakerEnabled(): boolean { return process.env.HD_TEAM_TASK_BREAKER !== '0'; }
function breakerThreshold(): number {
  const v = Number(process.env.HD_TEAM_TASK_BREAKER_FAILURES);
  return Number.isFinite(v) && v >= 1 ? Math.floor(v) : BREAKER_FAILURE_THRESHOLD_DEFAULT;
}
function breakerBaseCooldownMs(): number {
  const v = Number(process.env.HD_TEAM_TASK_BREAKER_BASE_MS);
  return Number.isFinite(v) && v > 0 ? Math.floor(v) : BREAKER_BASE_COOLDOWN_MS;
}

interface TeamTaskBreakerState { failures: number; openedAt: number; cooldownMs: number; halfOpenInflight: boolean }
const teamTaskBreakers = new Map<string, TeamTaskBreakerState>();

/** 隔离测试/诊断钩子：清空全部熔断状态 */
export function resetTeamTaskBreakers(): void { teamTaskBreakers.clear(); }

/** 只读快照（诊断/测试用；不含凭证）：closed/open/half_open + 剩余冷却 */
export function teamTaskBreakerSnapshot(baseUrl: string): { state: 'closed' | 'open' | 'half_open'; failures: number; cooldownMs: number; retryAfterMs: number } {
  const st = teamTaskBreakers.get(baseUrl);
  if (!st || st.openedAt === 0) return { state: 'closed', failures: st?.failures ?? 0, cooldownMs: 0, retryAfterMs: 0 };
  const remaining = Math.max(0, st.openedAt + st.cooldownMs - Date.now());
  return { state: remaining > 0 ? 'open' : 'half_open', failures: st.failures, cooldownMs: st.cooldownMs, retryAfterMs: remaining };
}

/** 上游失败分类：仅超时/网络/5xx 计连续失败（凭证/业务错误不触发熔断） */
function isUpstreamFailure(e: unknown): boolean {
  const code = String((e as AdapterError)?.code ?? '');
  return code === 'AC_TIMEOUT' || code === 'AC_NETWORK' || /^AC_HTTP_5\d\d$/.test(code);
}

/** 熔断闸门：open 冷却期快速失败；冷却到期 half-open 恰放一个探测（并发其余快速失败）。
 *  返回「本次是否半开探针」：调用侧须以 try/finally 保证探针任何结局都释放探测位（GAP-2）。 */
function breakerGate(baseUrl: string): boolean {
  if (!breakerEnabled()) return false;
  const st = teamTaskBreakers.get(baseUrl);
  if (!st || st.openedAt === 0) return false;
  const remaining = st.openedAt + st.cooldownMs - Date.now();
  if (remaining > 0) {
    throw new AdapterError(
      `团队任务上游连续不可用，熔断保护中（${Math.ceil(remaining / 1000)}s 后自动半开探测），请稍后重试`, 'AC_BREAKER_OPEN');
  }
  if (st.halfOpenInflight) {
    throw new AdapterError('团队任务上游熔断半开探测进行中，请稍后重试', 'AC_BREAKER_OPEN');
  }
  st.halfOpenInflight = true;
  return true;
}
/** GAP-2：半开探测位释放（任何结局，幂等）——只清 halfOpenInflight，不改 failures/openedAt/cooldownMs：
 *  成功由 breakerOnSuccess 置 closed，上游失败由 breakerOnUpstreamFailure 升级冷却，
 *  非上游错误（401/403/404/4xx）仅释放探测位，下次调用可再探测（上游恢复可自愈）。 */
function breakerReleaseProbe(baseUrl: string): void {
  const st = teamTaskBreakers.get(baseUrl);
  if (st) st.halfOpenInflight = false;
}
function breakerOnSuccess(baseUrl: string): void {
  const st = teamTaskBreakers.get(baseUrl);
  if (st) { st.failures = 0; st.openedAt = 0; st.cooldownMs = breakerBaseCooldownMs(); st.halfOpenInflight = false; }
}
function breakerOnUpstreamFailure(baseUrl: string): void {
  if (!breakerEnabled()) return;
  const base = breakerBaseCooldownMs();
  const st = teamTaskBreakers.get(baseUrl) ?? { failures: 0, openedAt: 0, cooldownMs: base, halfOpenInflight: false };
  st.failures++;
  st.halfOpenInflight = false;
  if (st.failures >= breakerThreshold() || st.openedAt !== 0) {
    st.openedAt = Date.now();
    // 退避翻倍：阈值处 base，其后每多一次失败 ×2（半开探测失败同样升级），封顶 60s
    st.cooldownMs = Math.min(base * Math.pow(2, Math.max(0, st.failures - breakerThreshold())), BREAKER_MAX_COOLDOWN_MS);
  }
  teamTaskBreakers.set(baseUrl, st);
}

/** 团队任务真实进度查询（只读透传 AgentTeams Task API）：
 *  不落库、不推进队列、不自动验收——队列推进/验收由 30s poller 独占，避免双写竞争。
 *  需求存在性与 teamTaskId 前置校验由路由层完成（404/422 语义）。
 *  REQ-2026-1509（设计 §1.4/§2.3）：第三参 requirementId 供执行历史 usage 只读点查
 *  （uniq_req_exec 前缀命中，至多一行）；仅新增读，零 DB 写纪律不破坏，上游调用仍仅 getTeamTask 一次。
 *  REQ-2026-1779：端到端有界预算 ≤2.5s（绑定解析/DB/Task API/聚合全覆盖，超时取消下游并返回
 *  TEAM_TASK_BUDGET_EXCEEDED 可区分错误码）；停滞复核完全解耦——状态路径零 Matrix 依赖，
 *  heartbeat 类复核事实只读消费后台诊断缓存（queue-observation 唯一通道）；opts.trace 供路由层
 *  传入分段 Trace 采集器（缺省服务自建自收尾）。 */
export async function getRequirementTeamTask(projectId: number, taskId: string, requirementId: number, opts?: { trace?: TeamTaskTrace }): Promise<TeamTaskProgressDto> {
  // REQ-2026-1779：端到端有界预算（覆盖绑定解析/DB/Task API/聚合，AC3）——缺省 ≤2.5s（HD_TEAM_TASK_BUDGET_MS 可配）。
  // 预算耗尽 → AbortController 取消在途下游（Task API fetch 真取消；DB 由池 statement_timeout 兜底收尾，
  // homeserver 解析为共享 single-flight 自带预算，不随单请求中止以免伤及并发等待者）→ 可区分错误码
  // TEAM_TASK_BUDGET_EXCEEDED（422 中文错误体），与上游自身超时 AC_TIMEOUT / 熔断 AC_BREAKER_OPEN 互不混淆。
  const budgetMs = teamTaskBudgetMs();
  const deadline = Date.now() + budgetMs;
  const ac = new AbortController();
  let budgetFired = false;
  const timer = setTimeout(() => { budgetFired = true; ac.abort(); }, budgetMs);
  timer.unref?.();
  const budgetError = (stage: string) => new AdapterError(
    `团队任务状态查询超出端到端预算（${budgetMs}ms，${stage}段），已取消下游调用，请稍后重试`, 'TEAM_TASK_BUDGET_EXCEEDED');
  // task_api 段预算耗尽 = 上游未在端到端预算内响应 → 归一 AC_TIMEOUT（可区分超时码，熔断正常计数，
  // 1723/1743 慢上游保护语义保持）；其余段（绑定/DB/聚合）预算耗尽 → TEAM_TASK_BUDGET_EXCEEDED。
  const taskApiBudgetError = () => new AdapterError(
    `AgentTeams Task API 响应超时（端到端预算 ${budgetMs}ms 耗尽，已取消上游调用），请稍后重试`, 'AC_TIMEOUT');
  const ownTrace = !opts?.trace;
  const trace = opts?.trace ?? new TeamTaskTrace({ channel: 'status', taskId, requirementId });
  /** 段级预算竞赛：预算耗尽即拒绝（下游经 signal 取消或自行有界收尾），段耗时/结局入 Trace。
   *  onBudget 缺省 TEAM_TASK_BUDGET_EXCEEDED；task_api 段传 AC_TIMEOUT 归一（上游超时语义）。 */
  const stage = async <T>(name: string, fn: () => Promise<T>, onBudget?: () => AdapterError): Promise<T> => {
    const t0 = Date.now();
    const bErr = onBudget ?? (() => budgetError(name));
    if (budgetFired || Date.now() >= deadline) {
      const err = bErr();
      trace.markTimed(name, 0, false, { code: traceErrorCode(err) });
      throw err;
    }
    const p = fn();
    try {
      const v = await new Promise<T>((resolve, reject) => {
        const onAbort = () => reject(bErr());
        ac.signal.addEventListener('abort', onAbort, { once: true });
        p.then(
          val => { ac.signal.removeEventListener('abort', onAbort); resolve(val); },
          err => { ac.signal.removeEventListener('abort', onAbort); reject(err); },
        );
      });
      trace.markTimed(name, Date.now() - t0, true);
      return v;
    } catch (e) {
      const err = budgetFired ? bErr() : e;
      trace.markTimed(name, Date.now() - t0, false, { code: traceErrorCode(err) });
      throw err;
    }
  };
  let ok = false;
  let failCode: string | undefined;
  try {
  // REQ-2026-1545（设计 §2.6）→ REQ-2026-1558（设计 §3.2 C7）：按任务绑定解析原实例/原 workspace，响应结构零变更
  const bound = await stage('binding_resolve', () => resolveBoundTaskContext(projectId, requirementId, { taskId }));
  const team = bound.team;
  // REQ-2026-1723 阶段二：预算分级 + 熔断闸门（实时状态不缓存——闸门只决定是否外呼，放行即实时取数）
  // GAP-2 返修：探针标记 + finally 保证任何结局（含 401/403/404/4xx 非上游错误）必释放探测位
  const isHalfOpenProbe = breakerGate(bound.taskApiBase);
  let status: string;
  let task: Record<string, unknown>;
  try {
    const resp = await stage('task_api', () => getTeamTask({
      baseUrl: bound.taskApiBase,
      accessToken: team.accessToken,
      taskId,
      timeoutMs: teamTaskBudgetMs(),
      signal: ac.signal, // REQ-2026-1779：端到端预算耗尽真取消在途上游调用
    }), taskApiBudgetError);
    status = resp.status;
    task = resp.task;
  } catch (e) {
    // 预算耗尽在 task_api 段 = 上游慢（AC_CANCELLED）→ 与 AC_TIMEOUT 同计熔断，保持 1723 慢上游保护语义
    if (isUpstreamFailure(e) || (budgetFired && (e as AdapterError)?.code === 'AC_CANCELLED')) breakerOnUpstreamFailure(bound.taskApiBase);
    throw e;
  } finally {
    if (isHalfOpenProbe) breakerReleaseProbe(bound.taskApiBase);
  }
  breakerOnSuccess(bound.taskApiBase);
  const subTasks = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  // REQ-2026-1502（设计 §1.4/§2.1）：子任务明细 + 阶段归一 + 有序统计——纯内存计算，
  // 复用已取的 team.members.agents 快照；零新增上游调用（仍仅 getTeamTask 一次），
  // 不落库、不推进队列、不自动验收（上方既有纪律不变）。
  // REQ-2026-1733（AC3，设计 §7）：显式编排阶段优先——本任务为活跃流程实例当前节点任务时，
  // 取编排状态（引擎 syncRequirementStage 驱动的需求当前阶段）做显式阶段入参，TITLE_STAGE_RULES
  // 降为无显式声明时兜底；普通需求/历史节点任务无命中 → null，归一输出与现状逐字一致
  //（additive 只读点查：活跃实例部分唯一索引 uniq_wf_instance_active_req 命中，至多一行）。
  const wfStageRow = await stage('db_wf_stage', () => queryOne<{ req_status: string }>(
    'SELECT r.status AS req_status FROM workflow_instance i ' +
    'JOIN workflow_node_run n ON n.instance_id = i.id AND n.node_id = i.current_node_id ' +
    'JOIN requirement r ON r.id = i.requirement_id ' +
    "WHERE i.requirement_id = $1 AND i.status IN ('running','waiting_human') AND n.team_task_id = $2 LIMIT 1",
    [requirementId, taskId]));
  const explicitStage = wfStageRow ? (STATUS_TO_STAGE[wfStageRow.req_status] ?? null) : null;
  const subTaskDtos = buildSubTaskDtos(subTasks, team.members.agents || [], explicitStage);
  // REQ-2026-1779：卡死/启动异常检测——状态路径零 Matrix 依赖（AC1）。与子任务明细共用同一次
  // getTeamTask 响应；仅非终态任务评估（终态恒空数组）。start 类权威信号纯内存直透；heartbeat 类
  // 疑似停滞的复核事实只读消费后台诊断缓存（computeStatusStalls：新鲜→1569 抑制语义；缺失/过期/失败
  // →保守抑制防误报 AC5），绝不同步触发/等待 Matrix 翻页或后台诊断。
  const aggT0 = Date.now();
  const stallResult = TEAM_TASK_TERMINAL.has(status)
    ? { stalled: [] as TeamSubTaskStallDto[], diagnosis: null as TeamStallDiagnosisDto | null }
    : computeStatusStalls(subTasks as Array<Record<string, unknown>>, Date.now(), taskId,
      typeof task.roomId === 'string' ? task.roomId : '');
  const stalledSubtasks = stallResult.stalled;
  // REQ-2026-1765（additive 只读）：子任务待 TL 验收超时提示——复用同一次 getTeamTask 响应的归一明细
  //（subTaskDtos），纯内存计算，零新增上游调用/DB 写/状态流转；仅主任务 status==='running' 才计算，
  // 无命中整体缺省（非命中场景响应与旧版逐字节一致）。pending_review 子任务可能同时命中上方既有
  // 卡死预警（如心跳停滞）属既有行为：两维度独立、互不抑制，TEAM_TASK_TERMINAL 与 detectStalledSubtasks 零改动。
  const reviewWait = detectTeamTaskReviewWait(status, subTaskDtos, Date.now());
  // REQ-2026-1473 决策⑧：阻塞摘要只读并入内存观测缓存；以 getTeamTask 实时 status gate，避免缓存滞后误展示
  const obs = readTeamTaskObservation(taskId);
  const isBlocked = status === 'blocked';
  // REQ-2026-1509（设计 §2.3）：执行历史行 usage 只读并入（一期团队恒 NULL；无行/非数组防御归一 null）
  // REQ-2026-1779：同一点查 additive 带出 attempt（Trace 轮次关联，零新增 DB 调用；绑定解析 SQL 逐字不动）
  const execRow = await stage('db_usage', () => queryOne<{ usage: unknown; attempt: number | null }>(
    "SELECT usage, attempt FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
    [requirementId, taskId]));
  const usage = Array.isArray(execRow?.usage) ? execRow.usage as ExecUsageItem[] : null;
  trace.round = typeof execRow?.attempt === 'number' ? execRow.attempt : null;
  if (budgetFired || Date.now() >= deadline) throw budgetError('aggregate');
  trace.markTimed('aggregate', Date.now() - aggT0, true, {
    subTasks: subTasks.length, stalled: stalledSubtasks.length,
    stallDiagnosis: stallResult.diagnosis ? (stallResult.diagnosis.available ? 'fresh' : stallResult.diagnosis.unavailableReason ?? 'unavailable') : 'none',
  });
  ok = true;
  return {
    taskId,
    status,
    statusLabel: TEAM_TASK_STATUS_LABEL[status] || status,
    processing: !TEAM_TASK_TERMINAL.has(status),
    subTaskCount: subTasks.length,
    completedSubTaskCount: subTasks.filter(s => s.status === 'completed').length,
    blockedReason: isBlocked ? (obs?.blockedReason ?? null) : null,
    blockedAt: isBlocked && obs?.blockedAt ? new Date(obs.blockedAt).toISOString() : null,
    subTasks: subTaskDtos,
    stages: buildStageStats(subTaskDtos),
    usage,
    stalledSubtasks,
    // REQ-2026-1765：仅命中时附加（无命中整体缺省，不输出空数组）——非命中场景响应与旧版逐字节一致
    ...(reviewWait ? { teamTaskReviewWait: reviewWait } : {}),
    // REQ-2026-1779：仅 heartbeat 候选存在时附加（无候选场景响应与旧版逐字节一致）
    ...(stallResult.diagnosis ? { stallDiagnosis: stallResult.diagnosis } : {}),
  };
  } catch (e) {
    failCode = traceErrorCode(e);
    throw e;
  } finally {
    clearTimeout(timer);
    // 路由传入 trace 时由路由 finish（含 HTTP 总耗时）；服务自建 trace（直调/测试）此处收尾
    if (ownTrace) trace.finish(ok, failCode);
  }
}

/* ---------------- REQ-2026-1473：阻塞详情与人工协助（设计 §1.2/§1.3/§2.1/§2.2） ---------------- */

/** 任务室消息条目（附发送者显示名，best-effort 解析） */
export interface BlockedDetailRoomMessage extends RoomMessage {
  senderName: string;
}

/** 结构化诊断七要素（REQ-2026-1595，additive；设计 §2.1）。
 *  全部 string|null：null=未提取到（前端显式空态「未识别」）；绝不返回空串（trim 后为空归一 null）。
 *  提取规则见设计 §1.2；仅 status==='blocked' 时可能非 null（与 blockedReasonFull 同 gate）。 */
export interface BlockedDiagnosisDto {
  /** 阻塞原因（标签节提取；null 时前端回落 blockedReasonFull→blockedReason→默认文案） */
  reason: string | null;
  /** 影响范围（标签节提取；回落阻塞子任务清单推导） */
  impactScope: string | null;
  /** 已完成事项（标签节提取；回落已完成子任务统计推导） */
  completedItems: string | null;
  /** 已尝试操作（仅标签节提取，无推导） */
  attemptedActions: string | null;
  /** 推荐处理方案（仅标签节提取，无推导） */
  recommendedAction: string | null;
  /** 责任角色（仅标签节提取，无推导；不回落 TL） */
  responsibleRole: string | null;
  /** 恢复条件（仅标签节提取，无推导） */
  recoveryCondition: string | null;
}

/** 阻塞详情 DTO（只读；设计 §2.1） */
export interface BlockedDetailDto {
  taskId: string;
  requirementCode: string;
  status: string;
  statusLabel: string;
  blocked: boolean;
  blockedReason: string | null;
  blockedReasonFull: string | null;
  blockedAt: string | null;
  roomId: string | null;
  tlUserId: string | null;
  tlDisplayName: string | null;
  messages: { events: BlockedDetailRoomMessage[]; nextCursor: string | null; error: string | null };
  /** REQ-2026-1595（加法；设计 §2.1）：结构化诊断七要素，提取不到置 null；既有字段命名/类型/语义/顺序逐字不变 */
  diagnosis: BlockedDiagnosisDto;
}

/** 阻塞详情/提交协助共享上下文：homeserver（CS API 基址）+ taskApiBase（App API 基址）+ team。
 *  与 getRequirementTeamTask 完全同路径；凭证仅内存流转，绝不落日志。
 *  REQ-2026-1545（设计 §2.6）：按需求队列行归属解析团队（旧数据/无队列行回落首团队）。 */
async function teamMatrixCtx(projectId: number, requirementId: number, taskId?: string | null): Promise<{ team: TeamSendContext; homeserver: string; taskApiBase: string }> {
  // REQ-2026-1558（设计 §3.2 C8/C9）：阻塞详情（人工确认）与补充信息/人工确认回复统一按任务绑定解析原环境
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
  return { team: bound.team, homeserver: bound.homeserver, taskApiBase: bound.taskApiBase };
}

/** 发送者 MXID → 显示名（best-effort：human=verifiedBy、agent=团队快照名、user=name；回落 localpart） */
function resolveSenderName(sender: string, team: TeamSendContext): string {
  const localpart = sender.replace(/^@/, '').split(':')[0];
  if (team.matrixUserId && sender === team.matrixUserId) return team.verifiedBy || localpart;
  // DEF-1（REQ-2026-1473）：团队快照 agentId 已含 'agent-' 前缀（与 syncStageFromTask 的 a.agentId===cur.agentId 同口径），
  // 先按 agentId 全等匹配；兼容裸 id 形态（'agent-'+agentId）兜底。修复前仅拼接前缀致永不命中、显示名回落 localpart。
  const agent = (team.members.agents || []).find(a => a.agentId && (localpart === a.agentId || localpart === 'agent-' + a.agentId));
  if (agent) return agent.name;
  const user = (team.members.users || []).find(u => u.name === localpart || u.userId === sender);
  if (user) return user.name;
  return localpart || sender;
}

/** 最新顶层 blocked_reported 事件（与 fetchBlockReason 同构：顶层优先、createdAt 最新）：返回全文原因 + 事件时间。
 *  best-effort：失败/无事件 → null，调用方回落缓存摘要/默认文案。全文安全上限 8000 字。 */
async function latestBlockedReported(
  ctx: { baseUrl: string; accessToken: string }, taskId: string,
): Promise<{ reasonFull: string | null; eventAt: string | null }> {
  try {
    const events = await listTaskEvents({ ...ctx, taskId, type: 'blocked_reported', limit: 100 });
    const topLevel = events.filter(e => !e.subTaskId);
    const pool = topLevel.length ? topLevel : events;
    let latest: TeamTaskEvent | undefined;
    for (const e of pool) {
      if (!latest) { latest = e; continue; }
      const a = Date.parse(e.createdAt) || 0;
      const b = Date.parse(latest.createdAt) || 0;
      if (a >= b) latest = e;
    }
    if (!latest) return { reasonFull: null, eventAt: null };
    const reason = String(latest.content.reason ?? '').trim();
    const d = cstToUtc(latest.createdAt);
    return { reasonFull: reason ? reason.slice(0, 8000) : null, eventAt: d ? d.toISOString() : null };
  } catch {
    return { reasonFull: null, eventAt: null };
  }
}

/* ---------------- REQ-2026-1595：结构化诊断七要素提取（设计 §1.2；纯函数、确定性、不造数） ---------------- */

/** 诊断字段键（数组表序 = 同一行命中多标签时的字段优先级，设计 §1.2.2 第 3 条） */
type DiagnosisField = keyof BlockedDiagnosisDto;

/** 行首标签表（设计 §1.2.2 定稿，不得增删改；同字段内按长度降序匹配，保证「已完成事项」先于「已完成」） */
const DIAGNOSIS_LABELS: ReadonlyArray<{ field: DiagnosisField; labels: readonly string[] }> = [
  { field: 'reason', labels: ['阻塞原因', '为什么阻塞', '阻塞说明', '阻塞根因', '根因'] },
  { field: 'impactScope', labels: ['影响范围', '波及范围', '影响面', '影响'] },
  { field: 'completedItems', labels: ['已完成事项', '已完成工作', '完成事项', '已完成'] },
  { field: 'attemptedActions', labels: ['已尝试操作', '已尝试', '尝试操作', '已做尝试', '已采取措施', '排查过程'] },
  { field: 'recommendedAction', labels: ['推荐处理方案', '推荐方案', '处理方案', '处理建议', '建议方案', '推荐操作', '需要做什么', '需人工决策', '建议'] },
  { field: 'responsibleRole', labels: ['责任角色', '责任人', '负责角色', '责任方', '处理人', '需要谁', '需谁处理'] },
  { field: 'recoveryCondition', labels: ['恢复条件', '解阻条件', '恢复方式', '解阻方式', '如何继续', '处理后如何继续', '继续条件'] },
];

/** 模块加载时一次性编译（stage-pipeline TITLE_STAGE_COMPILED 同范式）：字段表序优先、同字段标签长度降序。
 *  匹配口径（设计 §1.2.2 第 2 条）：归一化行须形如「标签：内容」（中英文冒号均可、冒号后内容可空）
 *  或整行恰为标签（内容从下一行开始）；标签后紧跟非冒号文字（如「影响范围很大」）不命中，防散文误报。 */
const DIAGNOSIS_MATCHERS: ReadonlyArray<{ field: DiagnosisField; re: RegExp }> = DIAGNOSIS_LABELS.flatMap(
  ({ field, labels }) => [...labels].sort((a, b) => b.length - a.length)
    .map(label => ({ field, re: new RegExp('^(' + label + ')(?:\\s*[:：]\\s*(.*))?$') })),
);

/** 行归一化（设计 §1.2.2 第 1 条，确定性顺序）：trim → 去行首列表标记 → 整行【X】取 X → 去 markdown 加粗包裹。
 *  仅用于标签匹配；节内容累积保留原始行（join 后整体 trim）。 */
function normalizeDiagnosisLine(line: string): string {
  let s = line.trim();
  // 列表标记剥离：* 作列表标记时不得紧跟另一个 *（负向前瞻消歧）——否则行首 ** 加粗包裹的第一个 *
  // 会被当作列表标记吞掉，后续加粗归一永不生效（设计 §1.2.2 两条归一规则须同时生效，顺序不变）。
  s = s.replace(/^(?:[-•·]|\*(?!\*))\s*/, '').replace(/^\d+[.、)]\s*/, '');
  const bracket = /^【(.+)】$/.exec(s);
  if (bracket) s = bracket[1];
  // 去行首加粗包裹（**X** → X）：兼容「**标签**：内容」与「**标签：内容**」两种形态
  s = s.replace(/^\*\*(.+?)\*\*/, '$1');
  return s;
}

/** 阻塞诊断七要素提取（设计 §1.2；私有纯函数：无 IO、无副作用、确定性可复算）。
 *  文本源 reasonFull 复用 latestBlockedReported 已取结果（顶层优先/最新/trim/≤8000 字），不重复请求；
 *  进度源 subTasks 复用同一次 getTeamTask 响应经 buildSubTaskDtos 归一（AC 原序）。
 *  行首标签节提取：节内容截至下一任意字段标签行（不含）或文本结束；每字段 ≤2000 字；同字段首节生效；
 *  无命中 → null，不做语义猜测。仅 completedItems/impactScope 允许子任务进度确定性推导回落
 *  （文本提取为 null 时），其余五字段不推导（宁缺勿猜，D5）；responsibleRole 不回落 tlDisplayName。 */
function extractBlockedDiagnosis(reasonFull: string | null, subTasks: TeamSubTaskDto[]): BlockedDiagnosisDto {
  // 节扫描：任意字段标签行终止当前节；同字段首个节生效，后续同名标签节忽略（确定性，不拼接）
  const sections = new Map<DiagnosisField, string[]>();
  let current: { field: DiagnosisField; lines: string[] } | null = null;
  for (const raw of (reasonFull ?? '').split(/\r?\n/)) {
    const norm = normalizeDiagnosisLine(raw);
    let hit: { field: DiagnosisField; inline: string | undefined } | null = null;
    for (const { field, re } of DIAGNOSIS_MATCHERS) {
      const m = re.exec(norm);
      if (m) { hit = { field, inline: m[2] }; break; }
    }
    if (hit) {
      current = sections.has(hit.field) ? null : { field: hit.field, lines: hit.inline ? [hit.inline] : [] };
      if (current) sections.set(hit.field, current.lines);
    } else if (current) {
      current.lines.push(raw);
    }
  }
  const pick = (field: DiagnosisField): string | null => {
    const lines = sections.get(field);
    if (!lines) return null;
    const v = lines.join('\n').trim().slice(0, 2000);
    return v ? v : null;
  };
  // 进度推导回落（设计 §1.2.3 公式定稿）：仅两字段、仅文本提取为 null 时；不造数
  let completedItems = pick('completedItems');
  if (completedItems === null && subTasks.length > 0) {
    const done = subTasks.filter(s => s.status === 'completed');
    const c = done.length;
    let v = `已完成 ${c}/${subTasks.length} 个子任务`;
    if (c > 0) {
      v += '：' + done.slice(0, 5).map(s => s.title).join('、');
      if (c > 5) v += ` 等 ${c} 项`;
    }
    completedItems = v.slice(0, 2000);
  }
  let impactScope = pick('impactScope');
  if (impactScope === null) {
    const blockedSubs = subTasks.filter(s => s.status === 'blocked');
    if (blockedSubs.length > 0) {
      const k = blockedSubs.length;
      let v = `阻塞子任务 ${k} 个：` + blockedSubs.slice(0, 3).map(s => `「${s.title}」（${s.assigneeName}）`).join('、');
      if (k > 3) v += ` 等 ${k} 项`;
      impactScope = v.slice(0, 2000);
    }
  }
  return {
    reason: pick('reason'),
    impactScope,
    completedItems,
    attemptedActions: pick('attemptedActions'),
    recommendedAction: pick('recommendedAction'),
    responsibleRole: pick('responsibleRole'),
    recoveryCondition: pick('recoveryCondition'),
  };
}

/** 阻塞详情（只读；设计 §1.2/§2.1）：缓存摘要 + 事件全文 + blockedAt + taskId + roomId + 任务室最近消息。
 *  硬边界：零 DB 写、不推进队列、不自动验收、不写观测缓存、与 30s poller 无双写。
 *  getTeamTask 失败 → AdapterError（422）；房间消息读取失败 best-effort（messages.error），不阻塞原因展示。 */
export async function getRequirementBlockedDetail(
  projectId: number, taskId: string, requirementCode: string, requirementId: number,
): Promise<BlockedDetailDto> {
  const { team, homeserver, taskApiBase } = await teamMatrixCtx(projectId, requirementId, taskId);
  const { status, task } = await getTeamTask({ baseUrl: taskApiBase, accessToken: team.accessToken, taskId });
  // REQ-2026-1595（设计 §1.1）：复用同一次 getTeamTask 响应的 subTasks 归一明细（buildSubTaskDtos 纯函数，
  // AC 原序）——供诊断 completedItems/impactScope 确定性推导回落；零新增上游调用、零 DB。
  const rawSubTasks = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  const subTaskDtos = buildSubTaskDtos(rawSubTasks, team.members.agents || []);
  let roomId = typeof task.roomId === 'string' && task.roomId ? task.roomId : null;
  // REQ-2026-1558（设计 §3.2 C8）：live roomId 缺失回落执行行绑定 room_id（additive 兜底，只读）
  if (!roomId) {
    const execRoom = await queryOne<{ room_id: string | null }>(
      "SELECT room_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]);
    roomId = execRoom?.room_id ?? null;
  }
  const assignedTo = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  const tlUserId = typeof assignedTo.userId === 'string' && assignedTo.userId ? assignedTo.userId : null;
  const tlDisplayName = typeof assignedTo.displayName === 'string' && assignedTo.displayName ? assignedTo.displayName : null;
  const isBlocked = status === 'blocked';
  const obs = readTeamTaskObservation(taskId);
  const blockedReason = isBlocked ? (obs?.blockedReason ?? null) : null;
  let blockedAt = isBlocked && obs?.blockedAt ? new Date(obs.blockedAt).toISOString() : null;
  // 事件全文 + blockedAt 回落（缓存缺失/重启窗口）：仅 blocked 时读取，best-effort
  let blockedReasonFull: string | null = null;
  // REQ-2026-1595（设计 §1.1/D13）：诊断七要素与 blockedReasonFull 同 gate——仅 blocked 时提取，非 blocked 恒全 null；
  // 纯内存 best-effort（行首标签提取 + 两字段进度推导），提取不到置 null，不造数、零新增上游调用、零 DB 写。
  let diagnosis: BlockedDiagnosisDto = {
    reason: null, impactScope: null, completedItems: null, attemptedActions: null,
    recommendedAction: null, responsibleRole: null, recoveryCondition: null,
  };
  if (isBlocked) {
    const { reasonFull, eventAt } = await latestBlockedReported({ baseUrl: taskApiBase, accessToken: team.accessToken }, taskId);
    blockedReasonFull = reasonFull;
    if (!blockedAt && eventAt) blockedAt = eventAt;
    diagnosis = extractBlockedDiagnosis(blockedReasonFull, subTaskDtos);
  }
  // 任务室最近消息（best-effort，失败不阻塞详情原因展示与提交）
  let messages: BlockedDetailDto['messages'] = { events: [], nextCursor: null, error: null };
  if (!roomId) {
    messages.error = '任务室 ID 缺失，无法读取消息';
  } else {
    try {
      const page = await readRoomMessages({ homeserver, accessToken: team.accessToken, roomId, limit: 50 });
      messages = {
        events: page.events.map(m => ({ ...m, senderName: resolveSenderName(m.sender, team) })),
        nextCursor: page.nextCursor,
        error: null,
      };
    } catch (e) {
      messages = { events: [], nextCursor: null, error: (e as Error).message || '无法读取任务室消息' };
    }
  }
  return {
    taskId, requirementCode, status,
    statusLabel: TEAM_TASK_STATUS_LABEL[status] || status,
    blocked: isBlocked,
    blockedReason, blockedReasonFull, blockedAt,
    roomId, tlUserId, tlDisplayName, messages,
    // REQ-2026-1595（加法；设计 §2.1）：diagnosis 随 DTO 展开进入响应，路由层签名与鉴权零改动
    diagnosis,
  };
}

/** 提交补充信息（设计 §1.3/§2.2）：以团队人类账号向任务室发 Matrix 消息（可见 @TL 唤醒）+ 写恰一条需求时间线事件。
 *  守卫：终态 / 非 blocked / roomId 缺失 → 422。硬边界：不改需求/队列状态、不推进队列、不代 resume、不自动验收、
 *  不写观测缓存；发送失败不写事件。鉴权=全局 Bearer（TL 合并仲裁定稿，与 send-team/dispatch 同口径）；不加停机守卫。 */
export async function submitRequirementBlockedAssist(
  projectId: number, taskId: string, requirementId: number, requirementCode: string,
  message: string, operator: { id: number; username: string },
): Promise<{ taskId: string; eventId: string; roomId: string }> {
  const { team, homeserver, taskApiBase } = await teamMatrixCtx(projectId, requirementId, taskId);
  const { status, task } = await getTeamTask({ baseUrl: taskApiBase, accessToken: team.accessToken, taskId });
  const statusLabel = TEAM_TASK_STATUS_LABEL[status] || status;
  if (TEAM_TASK_TERMINAL.has(status)) {
    throw new AdapterError(`该团队任务已到终态（${statusLabel}），无法提交补充信息`);
  }
  if (status !== 'blocked') {
    throw new AdapterError(`该团队任务当前未处于阻塞状态（当前：${statusLabel}），无需提交补充信息`);
  }
  const roomId = typeof task.roomId === 'string' && task.roomId ? task.roomId : '';
  if (!roomId) throw new AdapterError('任务室 ID 缺失，无法发送补充信息（请稍后重试或联系管理员）');
  const assignedTo = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  const tlUserId = typeof assignedTo.userId === 'string' ? assignedTo.userId : '';
  const tlDisplayName = typeof assignedTo.displayName === 'string' && assignedTo.displayName ? assignedTo.displayName : 'TL';
  const body = `@${tlDisplayName} 【人工协助·需求 ${requirementCode}】${message}`;
  const { eventId } = await sendRoomMessage({
    homeserver, accessToken: team.accessToken, roomId, body,
    mentionUserIds: tlUserId ? [tlUserId] : [],
  });
  const summary = message.trim().slice(0, 200);
  // 发送成功后写恰一条时间线事件（best-effort：事件写失败不影响 200；payload 零凭证）
  await addRequirementEvent(requirementId, 'agent_team_task_assist_submitted', null,
    `用户 ${operator.username} 向团队 TL 提交了补充信息（需求 ${requirementCode}，taskId=${taskId}）：${summary}`,
    { taskId, requirementCode, projectId, roomId, operator, summary, eventId }).catch(() => undefined);
  return { taskId, eventId, roomId };
}

/** 团队任务对比查询上下文（与 getRequirementTeamTask 完全同路径）：只读，凭证仅内存流转。
 *  REQ-2026-1545（设计 §2.6）：按需求队列行归属解析团队（旧数据/无队列行回落首团队）。 */
async function comparisonApiCtx(projectId: number, requirementId: number, taskId?: string | null): Promise<{ baseUrl: string; accessToken: string }> {
  // REQ-2026-1558（设计 §3.2 C10）：对比查询按任务绑定解析原环境
  const bound = await resolveBoundTaskContext(projectId, requirementId, { taskId });
  return { baseUrl: bound.taskApiBase, accessToken: bound.team.accessToken };
}

/** REQ-2026-1604（§1.6，镜像 1558 W5 先例）：历史轮团队任务归属校验（team-task/task-comparison/image 三端点共用）。
 *  taskId 须命中本需求 team 执行历史行（覆盖全部已派发 attempt，含历史轮）或等于需求活跃 team_task_id；
 *  ULID 守卫先于查询插值（非 ULID 不可能是团队任务，拒绝）。未命中 → AdapterError（422，detail 由路由按端点冻结文案传入）。
 *  只读零写入；不改变缺省（无 taskId）路径的任何行为。 */
const TEAM_TASK_ULID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export async function assertRequirementTeamTaskOwned(
  requirementId: number, activeTeamTaskId: string | null, taskId: string, detail: string,
): Promise<void> {
  if (!TEAM_TASK_ULID_PATTERN.test(taskId)) throw new AdapterError(detail);
  const owned = taskId === activeTeamTaskId
    || !!(await queryOne<{ n: number }>(
      "SELECT 1 AS n FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]));
  if (!owned) throw new AdapterError(detail);
}

/** 团队任务改前/改后对比（REQ-2026-1047 设计 §3）：只读透传 AgentTeams Task API。
 *  硬边界：零 DB 写、不推进队列、不自动验收（不调 acceptTeamTaskResult）——队列推进/验收由 30s poller 独占，无双写竞争。
 *  仅 status=completed 解析结果附件（comparison.json 优先，文本附件/summary 围栏块兼容）；
 *  其余状态（含 failed/cancelled 终态）直接 comparison:null，不读附件。上游失败 → AdapterError（422）。
 *  REQ-2026-1604（§1.6 additive）：第五参 imageTaskId 仅在路由显式携带 ?taskId= 时透传（截图代理路径追加
 *  &taskId= 供归属校验）；缺省不传 = 现状路径逐字不变。 */
export async function getRequirementTaskComparison(
  projectId: number, taskId: string, idOrCode: string, requirementId: number,
  imageTaskId?: string | null,
): Promise<{ taskId: string; status: string; comparison: ComparisonDto | null }> {
  const { baseUrl, accessToken } = await comparisonApiCtx(projectId, requirementId, taskId);
  const { status } = await getTeamTask({ baseUrl, accessToken, taskId });
  if (status !== 'completed') return { taskId, status, comparison: null };
  const results = await listTaskResults({ baseUrl, accessToken, taskId });
  const comparison = await pickTeamComparison(
    results,
    ref => readTaskFile({ baseUrl, accessToken, taskId, fileRef: ref }),
    idOrCode,
    imageTaskId ?? undefined);
  return { taskId, status, comparison };
}

/** 截图代理读取（REQ-2026-1047 设计 §4.3）：fileRef 精确白名单（仅本任务顶层结果附件）→ 字节 → mime 归一。
 *  白名单未命中 → null（路由映射 404，不泄露其他任务/路径附件存在性）；
 *  非 png/jpeg/webp / 超 8MiB / 上游失败 → AdapterError（422）。全程内存流转：不落盘、不日志字节与凭证。 */
export async function getRequirementTaskComparisonImage(
  projectId: number, taskId: string, ref: string, requirementId: number,
): Promise<{ bytes: Buffer; mime: string } | null> {
  const { baseUrl, accessToken } = await comparisonApiCtx(projectId, requirementId, taskId);
  const results = await listTaskResults({ baseUrl, accessToken, taskId });
  const allowed = new Set(results.flatMap(r => r.fileRefs));
  if (!allowed.has(ref)) return null;
  const { bytes, contentType } = await readTaskFileBytes({ baseUrl, accessToken, taskId, fileRef: ref });
  // Content-Type 归一：上游头在白名单内则采用，否则魔数嗅探兜底；均不匹配 → 422
  const headerMime = contentType.split(';')[0].trim().toLowerCase();
  const mime = headerMime === 'image/png' || headerMime === 'image/jpeg' || headerMime === 'image/webp'
    ? headerMime
    : sniffImageMime(bytes);
  if (!mime) throw new AdapterError('附件不是受支持的图片格式（仅 png/jpeg/webp）');
  return { bytes, mime };
}
