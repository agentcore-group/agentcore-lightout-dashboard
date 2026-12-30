import { queryOne, withTx } from '../db/pool';
import { config } from '../config';
import { allSettledWithConcurrency, concurrencyFromEnv } from './concurrency';
// REQ-2026-1743 P1-C：事件落库/发现绑定提取独立模块（断 poller 反向边，precheck §7.1 候选3）；
// recordEvent/IncomingEvent 对既有消费方 re-export 面不变（routes/events.ts 等零改动）
import { recordEvent, type IncomingEvent } from './event-service';
import { mergeIntoSelected } from './project-service';
export { recordEvent, type IncomingEvent } from './event-service';
import { getProviders, listIntegrations, openStoredSecrets } from './integration-service';
import { listNewCommits } from '../adapters/gitlab';
import { listJobs, type JenkinsJob } from '../adapters/jenkins';
import { listJiraIssues } from '../adapters/jira';
import { listRegionNewCommits, listRegionPipelineRuns, listRegionPipelines, listRegionRepoLite, type YunxiaoRegionPipeline, type YunxiaoRegionRepo } from '../adapters/yunxiao';
import { getSnapshot, syncYunxiaoPipelines, syncYunxiaoRepos, upsertSnapshot } from './sync-service';
import { flowRefKeyOf, listConfiguredYunxiaoOrgs, requireYunxiao, yunxiaoOrgOf, yunxiaoProviderOf } from './yunxiao-credential-service';
import { listProjects as listProjectsSvc, updateSource, type ProjectSource } from './project-service';
// REQ-2026-1703（评审 N1 返修）：自动发现绑定路径补偿触发索引用；无直接反向依赖，
// 传递环经函数级运行期引用安全（先例同 kb-sync/profile，双序加载实测通过，评审 v2 N7 口径）
import { refreshProjectIndex } from './code-index-service';
import { pollQueueOnce } from './queue-advance';
import { sweepStaleDependencyAnalysis } from './requirement-dependency-service';
// REQ-2026-1719（设计 §3.2）：discovery/status 缓存 60s 后台全量刷新（与 pollYunxiao 同频）
import { refreshDiscoveryStatusCache } from './discovery-cache-service';
// REQ-2026-1781：单兵任务过程事件保留期清理（挂本轮询周期，不新增定时器）
import { sweepAgentTaskEvents } from './agent-task-event-service';

/**
 * M3 实时事件轮询引擎。
 * 平台 BFF 运行在内网（云上 GitLab/Jenkins 无法回调本机），故以 20s 拉模式实现近实时：
 * GitLab 增量提交 + Codeup 增量提交（REQ-2026-1472）+ Jenkins 构建状态变化 + Jira 需求状态变更 + Flow 运行状态（REQ-2026-1010）→ event_log；
 * 生产部署具公网入口后可切换 webhook 推送（routes/events.ts 已实现接收端，两种来源写入同一张表）。
 * 另每 3 轮（60s）探测一次云效新增代码库/流水线（Agent 建库建流水线后自动纳入项目，见 pollYunxiao）。
 * 需求工作项不再轮询同步：外部需求仅经 Webhook 接收入库（services/requirement-webhook-service.ts）。
 */

const INTERVAL_MS = 20_000;
let timer: NodeJS.Timeout | null = null;

interface Ctx { config: Record<string, unknown>; secrets: Record<string, string>; }

/** 收集某系统类型下所有已连接实例（name 缺省即默认实例 = 系统类型本身） */
async function connectedInsts(key: string): Promise<Array<{ name: string; ctx: Ctx }>> {
  const all = await listIntegrations();
  const out: Array<{ name: string; ctx: Ctx }> = [];
  for (const it of all) {
    if (it.key !== key || it.status !== 'connected') continue;
    const secrets = await openStoredSecrets(it.name);
    if (!secrets) continue;
    out.push({ name: it.name, ctx: { config: it.config, secrets } });
  }
  return out;
}

/* ---------------- Jenkins：构建状态变化 ---------------- */

async function pollJenkins(): Promise<void> {
  for (const { name, ctx } of await connectedInsts('jenkins')) {
    try {
      const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
      const jobs = await listJobs(base, ctx.secrets.username, ctx.secrets.apiToken);
      // 快照按实例隔离（key=实例名），供流水线视图按项目绑定的实例读取
      await upsertSnapshot(name, 'jenkins', { jobs });
      for (const j of jobs) await recordBuildEvent(name, j);
    } catch (e) {
      console.error(`[poller] Jenkins 实例 ${name} 轮询失败：`, e instanceof Error ? e.message : e);
    }
  }
}

async function recordBuildEvent(inst: string, j: JenkinsJob): Promise<void> {
  const b = j.lastBuild;
  if (!b || b.number <= 0) return; // 从未构建过的 Job 不产生事件
  const refKey = `${inst}:job:${j.name}`;
  const building = b.building || b.result === null;
  const status = building ? 'running' : (b.result ?? 'UNKNOWN').toLowerCase();
  await recordEvent({
    source: 'jenkins',
    eventType: 'build',
    refKey,
    title: `${j.name} #${b.number}`,
    status,
    buildNo: b.number,
    durationMs: building ? null : b.duration,
    payload: { job: j.name, build: b, color: j.color, url: j.url, instance: inst },
    occurredAt: new Date(b.timestamp),
  });
}

/* ---------------- GitLab：增量提交 ---------------- */

async function pollGitlab(): Promise<void> {
  for (const { name, ctx } of await connectedInsts('gitlab')) {
    try {
      const base = String(ctx.config.baseUrl ?? '').replace(/\/+$/, '');
      const pat = ctx.secrets.pat;

      // 项目清单来自各实例的 M2 快照（未同步过则跳过，代码库页会先触发手动同步）
      const snap = await getSnapshotRaw(name);
      const projects = Array.isArray(snap) ? snap as Array<{ id: number }> : [];
      for (const p of projects) {
        if (!p?.id) continue;
        const refKey = `${name}:project:${p.id}`; // 带实例名：不同实例的 project id 互不冲突
        const last = await queryOne<{ last_at: Date | string | null }>(
          'SELECT MAX(occurred_at) AS last_at FROM event_log WHERE source=$1 AND ref_key=$2 AND event_type=$3',
          ['gitlab', refKey, 'push']);
        const lastAt = last?.last_at ?? null;
        const sinceIso = lastAt ? new Date(lastAt).toISOString() : null;
        const commits = await listNewCommits(base, pat, p.id, sinceIso).catch(() => []);
        for (const c of commits) {
          await recordEvent({
            source: 'gitlab',
            eventType: 'push',
            refKey,
            title: `${c.hash} ${c.msg}`,
            status: null,
            buildNo: null,
            durationMs: null,
            payload: { ...c, instance: name },
            occurredAt: new Date(c.time),
          });
        }
      }
    } catch (e) {
      console.error(`[poller] GitLab 实例 ${name} 轮询失败：`, e instanceof Error ? e.message : e);
    }
  }
}

async function getSnapshotRaw(key: string): Promise<unknown> {
  const r = await queryOne<{ data: unknown }>('SELECT data FROM sync_snapshot WHERE "key" = $1', [key]);
  return r?.data ?? null;
}

/* ---------------- Jira：需求状态变更（基线 diff 检测） ---------------- */

/** 基线快照独立 key：不复用需求页主快照（key='jira'），避免污染其手动同步时间语义 */
const JIRA_BASELINE_KEY = 'jira-poll-baseline';

interface JiraBaseline { [issueKey: string]: { statusName: string; summary: string } }

type JiraIssue = Awaited<ReturnType<typeof listJiraIssues>>[number];

async function pollJira(): Promise<void> {
  // 多实例：收集所有已连接的 Jira（仅 Cloud 形态），实例名 → 上下文
  const insts = new Map<string, Ctx>();
  for (const { name, ctx } of await connectedInsts('jira')) {
    if (ctx.config.kind === 'cloud') insts.set(name, ctx);
  }
  if (!insts.size) return;

  // 项目化（M4+多实例）：凡 req 绑定指向某个已连接 Jira 实例的项目各自维护基线与事件；同实例同 projectKey 复用拉取
  const cache = new Map<string, JiraIssue[] | null>();
  const targets = await jiraTargets(insts);
  for (const t of targets) {
    const ctx = insts.get(t.inst)!;
    const cacheKey = `${t.inst}:${t.projectKey}`;
    if (!cache.has(cacheKey)) {
      cache.set(cacheKey, await listJiraIssues(
        t.site || String(ctx.config.site), t.projectKey, ctx.secrets.email, ctx.secrets.apiToken).catch(() => null));
    }
    const issues = cache.get(cacheKey);
    if (issues) await pollJiraBaseline(t.baselineKey, issues, t.inst); // 本轮拉取失败静默跳过，下轮重试
  }
}

/** Jira 轮询目标：项目绑定（provider=实例名 + locator.projectKey）优先，回落默认实例 + 集成配置 projectKey */
async function jiraTargets(
  insts: Map<string, Ctx>,
): Promise<Array<{ inst: string; projectKey: string; baselineKey: string; site: string }>> {
  type Target = { inst: string; projectKey: string; baselineKey: string; site: string };
  try {
    const projects = await listProjectsSvc();
    const out: Target[] = [];
    for (const p of projects) {
      const s = p.sources.req;
      if (!s || !insts.has(s.provider)) continue; // 只轮询 req 绑定指向已连接 Jira 实例的项目
      const cfg = insts.get(s.provider)!.config;
      const pk = (String((s.locator ?? {}).projectKey ?? '').trim() || String(cfg.projectKey ?? '').trim()).toUpperCase();
      if (pk) out.push({ inst: s.provider, projectKey: pk, baselineKey: `jira-poll-baseline:p${p.id}`, site: String(cfg.site ?? '') });
    }
    if (out.length) return out;
  } catch { /* 项目读取失败回落全局单目标，保证事件不中断 */ }
  const def = insts.get('jira');
  const fallbackKey = String(def?.config.projectKey ?? '').trim().toUpperCase();
  return def && fallbackKey
    ? [{ inst: 'jira', projectKey: fallbackKey, baselineKey: JIRA_BASELINE_KEY, site: String(def.config.site ?? '') }]
    : [];
}

/** 单项目基线 diff：状态变更落事件并整体刷新基线（首轮只建基线不产事件）；refKey 带实例名防跨实例冲突。
 *  REQ-2026-1737（R4 契约 3，设计 §6）：on 模式整体包入 withTx + 事务级 advisory lock（deploy-lease 先例同形），
 *  同键「读基线→diff→写事件→刷基线」跨 Pod 串行化：败者拿到锁后读到胜者已刷新的基线 → 无 diff → 零事件；
 *  崩溃于事务中 → 整体回滚（基线未刷新）→ 下轮重检，事件与基线同事务原子（不丢不重）。
 *  occurredAt 改用上游 updated（同一变更全局同一时间戳，uniq_event 五元组纵深防御保持）；
 *  上游拉取（listJiraIssues）在事务外，临界区纯 DB 毫秒级（withQueueCapacityLock 纪律）。
 *  off 回退档逐字现状（读改写 + 检测时刻 occurredAt）。导出供单测断言（collectTeamExecutionUsage 先例）。 */
export async function pollJiraBaseline(baselineKey: string, issues: Awaited<ReturnType<typeof listJiraIssues>>, inst: string): Promise<void> {
  const next: JiraBaseline = {};
  for (const i of issues) next[i.key] = { statusName: i.statusName, summary: i.summary };

  if (!config.crossPodGuards) {
    // off 回退档：逐字现状（非事务读改写；Jira updated 字段含编辑/评论噪声，事件时间用检测到变更的轮询时刻）
    const prevRaw = await getSnapshotRaw(baselineKey) as JiraBaseline | null;
    if (prevRaw && typeof prevRaw === 'object') {
      for (const i of issues) {
        const before = prevRaw[i.key];
        if (!before || before.statusName === i.statusName) continue;
        await recordEvent({
          source: 'jira',
          eventType: 'issue_status',
          refKey: `${inst}:issue:${i.key}`,
          title: `${i.key} 状态变更：${before.statusName} → ${i.statusName}`,
          status: i.statusName.slice(0, 16) || null, // event_log.status VARCHAR(16)
          buildNo: null,
          durationMs: null,
          payload: { key: i.key, summary: i.summary, from: before.statusName, to: i.statusName, url: i.url, instance: inst },
          occurredAt: new Date(),
        });
      }
    }
    await upsertSnapshot(baselineKey, 'jira', next);
    return;
  }

  await withTx(async tx => {
    // 同键事务级咨询锁：事务结束自动释放（pg_advisory_xact_lock，deploy-lease-service 先例）
    await tx.exec("SELECT pg_advisory_xact_lock(hashtext('jira-baseline:' || $1))", [baselineKey]);
    const prevRow = await tx.queryOne<{ data: unknown }>('SELECT data FROM sync_snapshot WHERE "key" = $1', [baselineKey]);
    const prevRaw = (prevRow?.data ?? null) as JiraBaseline | null;
    if (prevRaw && typeof prevRaw === 'object') {
      for (const i of issues) {
        const before = prevRaw[i.key];
        if (!before || before.statusName === i.statusName) continue;
        // occurredAt = 上游最后修改时刻（契约 3 有意口径变更，AC3）；解析失败/空 → 回落检测时刻（设计 §6.2 披露兜底）
        const upstream = i.updatedAt ? new Date(i.updatedAt) : null;
        const occurredAt = upstream && !Number.isNaN(upstream.getTime()) ? upstream : new Date();
        // event-service recordEvent issue_status 同款 SQL（build_no=0 占位 + uniq_event 五元组 ON CONFLICT DO NOTHING）
        await tx.exec(
          'INSERT INTO event_log (source, event_type, ref_key, title, status, build_no, duration_ms, payload, occurred_at) ' +
          'VALUES ($1,$2,$3,$4,$5,0,NULL,$6::jsonb,$7) ' +
          'ON CONFLICT (source, ref_key, event_type, build_no, occurred_at) DO NOTHING',
          ['jira', 'issue_status', `${inst}:issue:${i.key}`,
            `${i.key} 状态变更：${before.statusName} → ${i.statusName}`,
            i.statusName.slice(0, 16) || null, // event_log.status VARCHAR(16)
            JSON.stringify({ key: i.key, summary: i.summary, from: before.statusName, to: i.statusName, url: i.url, instance: inst }),
            occurredAt]);
      }
    }
    // 基线刷新：upsertSnapshot 同款 SQL（sync_snapshot 无 updated_at 列，synced_at=NOW() 显式；设计 §10 注）。
    // JiraBaseline 为对象（非数组、无 agents 键）→ item_count 恒 0，与 upsertSnapshot 计数口径逐字一致
    await tx.exec(
      'INSERT INTO sync_snapshot ("key", source, data, item_count, synced_at) VALUES ($1, $2, $3::jsonb, $4, NOW()) ' +
      'ON CONFLICT ("key") DO UPDATE SET source = EXCLUDED.source, data = EXCLUDED.data, item_count = EXCLUDED.item_count, ' +
      'last_error = NULL, synced_at = NOW()',
      [baselineKey, 'jira', JSON.stringify(next), 0]);
  });
}

/* ---------------- 云效自动探查：Agent 建库/建流水线 → 自动纳入项目与事件流 ---------------- */

const YUNXIAO_POLL_EVERY = 3; // 每 3 轮（60s）探测一次：列表拉取轻量，与 20s 事件轮询错频
/** REQ-2026-1781：过程事件保留期清理周期（轮）——450 轮 ≈ 2.5h；DELETE 走 received_at 索引，代价可忽略 */
const AGENT_TASK_EVENT_SWEEP_EVERY = 450;

async function pollYunxiao(): Promise<void> {
  const orgs = await listConfiguredYunxiaoOrgs();
  if (!orgs.length) return; // 无已配置实例：静默跳过
  // CICD 数据源激活为云效 Flow 时才探查流水线；已停用/切走（jenkins）时不自动回填，代码库仍正常同步
  const cicd = String((await getProviders()).cicd ?? '');
  const cicdFlow = cicd === 'flow' || cicd.startsWith('flow-');
  for (const o of orgs) {
    const repoInst = yunxiaoProviderOf('codeup', o.org);
    await discoverYunxiaoRepos(repoInst)
      .catch(e => console.error(`[poller] 云效代码库探查失败（${repoInst}）：`, e instanceof Error ? e.message : e));
    if (cicdFlow) {
      const flowInst = yunxiaoProviderOf('flow', o.org);
      await discoverYunxiaoPipelines(flowInst)
        .catch(e => console.error(`[poller] 云效流水线探查失败（${flowInst}）：`, e instanceof Error ? e.message : e));
    }
  }
}

/** 代码库：轻量清单 diff 快照；新仓库自动绑定归属项目（需求编号/项目编码匹配）并落探查事件。
 *  instance = 绑定实例名（codeup / codeup-<org>），搜索快照与凭证均按实例隔离 */
async function discoverYunxiaoRepos(instance: string): Promise<void> {
  const key = instance && instance.trim() ? instance.trim() : 'codeup';
  const conn = await requireYunxiao(key);
  const lite = await listRegionRepoLite(conn).catch(() => null);
  if (lite === null) return; // 本轮拉取失败静默跳过，下轮重试
  const prev = await getSnapshotRaw(key);
  if (!Array.isArray(prev)) {
    await syncYunxiaoRepos(key).catch(() => undefined); // 无基准快照：首次静默建基（不产事件）
    return;
  }
  const known = new Set(prev.filter((r: any) => r && r.id != null).map((r: any) => String(r.id)));
  const fresh = lite.filter(r => !known.has(String(r.id)));
  // REQ-2026-1703（评审 N1 返修）：自动发现的新仓库先绑定项目，此时快照尚未包含它，updateSource 的
  // import 差分解析不到新仓库（先绑定后刷快照），故先收集本轮绑定成功的项目，待快照整刷成功后统一补偿触发索引。
  const boundProjects = new Set<number>();
  for (const r of fresh) {
    const boundProject = await autoImportResource('repo', 'cd-' + r.id, r.name, r.webUrl, key);
    if (boundProject != null) boundProjects.add(boundProject);
  }
  if (fresh.length) {
    // 有新增才整刷快照（含分支/提交详情）；整刷成功才补偿触发（失败留待下轮探查重试，绑定本身幂等）
    const synced = await syncYunxiaoRepos(key).then(() => true).catch(() => false);
    if (synced) {
      // REQ-2026-1703：快照就绪后对自动绑定项目 fire-and-forget 触发索引（trigger='import'，
      // 同项目单飞去重），覆盖自动发现路径「绑定后自动建索引」语义；手动导入触发见 project-service.updateSource
      for (const projectId of boundProjects) {
        console.log(`[code-index] 项目 ${projectId} 自动发现绑定新代码库，后台自动触发索引刷新（trigger=import）`);
        void refreshProjectIndex(projectId, 'import').catch(() => undefined);
      }
    }
  }
}

/** 流水线：列表 diff 快照；新流水线自动绑定归属项目并落探查事件 */
async function discoverYunxiaoPipelines(instance: string): Promise<void> {
  const key = instance && instance.trim() ? instance.trim() : 'flow';
  const conn = await requireYunxiao(key);
  const list = await listRegionPipelines(conn).catch(() => null);
  if (list === null) return;
  const prev = await getSnapshotRaw(key);
  if (!Array.isArray(prev)) {
    await syncYunxiaoPipelines(key).catch(() => undefined);
    return;
  }
  const known = new Set(prev.filter((p: any) => p && p.pipelineId != null).map((p: any) => String(p.pipelineId)));
  const fresh = list.filter(p => !known.has(String(p.pipelineId)));
  for (const p of fresh) await autoImportResource('cicd', 'flow-' + p.pipelineId, p.name, '', key);
  if (fresh.length) await syncYunxiaoPipelines(key).catch(() => undefined);
}

/** 新增资源：先尝试绑定归属项目，再落一条探查事件（绑定失败不阻塞事件入库）。
 *  REQ-2026-1703（评审 N1 返修）：返回绑定成功的项目 id（供自动发现路径在快照刷新后补偿触发索引），未绑定返回 null。 */
async function autoImportResource(kind: 'repo' | 'cicd', resId: string, name: string, url: string, instance: string): Promise<number | null> {
  let bound: { projectId: number; label: string } | null = null;
  try {
    bound = await autoBindProjectResource(kind, resId, name, instance);
  } catch (e) {
    console.error(`[poller] 云效新${kind === 'repo' ? '代码库' : '流水线'} ${name} 项目绑定失败：`, e instanceof Error ? e.message : e);
  }
  const org = yunxiaoOrgOf(instance);
  const refKey = `yunxiao:${org === 'default' ? '' : org + ':'}${kind}:${resId}`;
  await recordEvent({
    source: 'yunxiao',
    eventType: 'discover',
    refKey,
    title: `自动探查到新${kind === 'repo' ? '代码库' : '流水线'} ${name}${bound ? ' · 已纳入' + bound.label : ''}`,
    status: kind,
    buildNo: 0,
    durationMs: null,
    payload: { kind, id: resId, name, webUrl: url || null, instance },
    occurredAt: new Date(),
  });
  return bound ? bound.projectId : null;
}

/** 归属项目匹配（导出供探针/自测复用）：
 *  1) 需求编号（requirement.code 为资源名子串，最长优先、忽略大小写，防短码误配）
 *  2) 项目编码（project.code 非空时）
 *  仅当归属项目该源确实指向该云效实例（repo→codeup[-org] / cicd→flow[-org]）才并入挑选清单。
 *  REQ-2026-1703（评审 N1 返修）：返回 { projectId, label }（绑定项目 id 与事件描述文案），未绑定返回 null。 */
export async function autoBindProjectResource(kind: 'repo' | 'cicd', resId: string, name: string, instance?: string): Promise<{ projectId: number; label: string } | null> {
  const req = await queryOne<{ project_id: number; code: string }>(
    `SELECT project_id, code FROM requirement
     WHERE LENGTH(code) >= 4 AND POSITION(LOWER(code) IN LOWER($1)) > 0
     ORDER BY LENGTH(code) DESC LIMIT 1`, [name]);
  if (req) {
    const ok = await mergeIntoSelected(req.project_id, kind, resId, instance);
    return ok ? { projectId: req.project_id, label: '需求 ' + req.code } : null;
  }
  const proj = await queryOne<{ id: number; code: string }>(
    `SELECT id, code FROM project
     WHERE code IS NOT NULL AND code <> '' AND LENGTH(code) >= 3 AND POSITION(LOWER(code) IN LOWER($1)) > 0
     ORDER BY LENGTH(code) DESC LIMIT 1`, [name]);
  if (proj) {
    const ok = await mergeIntoSelected(proj.id, kind, resId, instance);
    return ok ? { projectId: proj.id, label: '项目「' + proj.code + '」' } : null;
  }
  return null;
}

/** 将资源 id 并入项目 sources[kind].selected：
 *  原清单为空（“全部”语义）时先以当前可见全集为基线，避免视野被收窄成“仅新增”。
 *  导出供「任务结果资源清单」验收绑定复用（方案 A，见 requirement-queue-service / task-resource-manifest）。 */
/* ---------------- REQ-2026-1010：Flow 运行采集（设计 docs/design/2026-12-09-req-2026-1010-flow-run-stats.md §2） ---------------- */

/** flow 类实例名判定（与前端 srcKindOf 一致：flow / flow-*） */
function isFlowProvider(provider: string): boolean {
  return provider === 'flow' || provider.startsWith('flow-');
}

/** 读 Flow 流水线快照（key=实例名，缺失回落 'flow'）；从未同步过返回 null */
async function flowSnapshotItems(provider: string): Promise<YunxiaoRegionPipeline[] | null> {
  const snap = (await getSnapshot(provider).catch(() => null))
    ?? (provider !== 'flow' ? await getSnapshot('flow').catch(() => null) : null);
  return snap && Array.isArray(snap.data) ? (snap.data as YunxiaoRegionPipeline[]) : null;
}

/** 项目 cicd 绑定 → 可见 Flow 流水线 id（镜像前端 projectFilter 语义：先 excluded、selected 交集、pick 严格归属） */
function flowVisibleIds(src: ProjectSource, items: YunxiaoRegionPipeline[] | null): number[] {
  const all = (items || []).map(f => Number(f.pipelineId)).filter(id => Number.isFinite(id) && id > 0);
  const ids = all.map(id => 'flow-' + id);
  const selected = (Array.isArray(src.selected) ? src.selected : []).map(String);
  const excluded = Array.isArray(src.locator?.excluded) ? (src.locator.excluded as unknown[]).map(String) : [];
  const mode = String(src.locator?.mode || '');
  // 快照缺失且 selected 非空 → 仅用 selected（设计 §2.1/§3.2）；快照缺失且 selected 空 → 空集
  const base = (items ? ids : selected).filter(id => !excluded.includes(id));
  let visible: string[];
  if (selected.length > 0) { const s = new Set(selected); visible = base.filter(id => s.has(id)); }
  else if (mode === 'pick') visible = [];
  else visible = base;
  return [...new Set(visible.map(id => Number(id.slice('flow-'.length))))].filter(id => Number.isFinite(id) && id > 0);
}

/** Flow 运行采集：每 20s（与 Jenkins 同频）拉项目绑定 Flow 流水线 runs 写 build 事件。
 *  source='flow'、refKey 见 flowRefKeyOf（按项目绑定的 Flow 实例区分，支持云效多实例）、
 *  buildNo=pipelineRunId 去重、running→final 复用 recordEvent 既有路径、occurredAt=startTime。
 *  实例凭证未配置静默跳过；解密失败 warn 跳过；单实例/单流水线失败不打断整轮。 */
export async function pollFlowRuns(): Promise<void> {
  // 目标集 = 各项目 cicd 绑定可见 Flow 流水线并集，按 Flow 实例（provider）分组（同实例内按 pipelineId 去重）
  const targets = new Map<string, Map<number, string>>();
  const addTarget = (provider: string, id: number, name?: string) => {
    if (!Number.isFinite(id) || id <= 0) return;
    const bucket = targets.get(provider) ?? new Map<number, string>();
    if (!bucket.has(id)) bucket.set(id, name || 'Flow 流水线 ' + id);
    targets.set(provider, bucket);
  };
  let flowBound = false;
  for (const p of await listProjectsSvc()) {
    const src = p.sources.cicd;
    const provider = String(src?.provider ?? '');
    if (!src || !provider || !isFlowProvider(provider)) continue;
    flowBound = true;
    const items = await flowSnapshotItems(provider);
    for (const id of flowVisibleIds(src, items)) {
      addTarget(provider, id, (items || []).find(f => Number(f.pipelineId) === id)?.name);
    }
  }
  if (!flowBound) {
    // 回落：无项目绑定 flow 类 cicd 源 → 全局激活 flow 源全部流水线（未绑定阶段事件流不断档）
    const active = String((await getProviders()).cicd || '');
    if (isFlowProvider(active)) {
      const items = await flowSnapshotItems(active);
      for (const f of items || []) addTarget(active, Number(f.pipelineId), String(f.name || ''));
    }
  }
  if (targets.size === 0) return;

  // 已配置且可解密的云效实例（凭证未配置的实例不在其中；解密失败的实例由该函数统一告警，告警不含凭证值）
  const configured = new Set((await listConfiguredYunxiaoOrgs()).map(o => o.org));
  for (const [provider, pipelines] of targets) {
    if (!configured.has(yunxiaoOrgOf(provider))) continue; // 实例凭证未配置：静默跳过
    const conn = await requireYunxiao(provider);
    for (const [pipelineId, name] of pipelines) {
      try {
        const runs = await listRegionPipelineRuns(conn, pipelineId);
        for (const r of runs) {
          const start = r.startTime ? new Date(r.startTime) : null;
          if (!start || Number.isNaN(start.getTime())) continue; // startTime 缺失/非法：不落库（避免 occurred_at 漂移破坏去重）
          const raw = String(r.status || '').toUpperCase();
          const status = raw === 'RUNNING' ? 'running' : raw === 'SUCCESS' ? 'success'
            : (raw === 'FAIL' || raw === 'FAILED' || raw === 'CANCELLED') ? 'failed' : 'idle';
          const end = r.endTime ? new Date(r.endTime) : null;
          const durationMs = status !== 'running' && end && !Number.isNaN(end.getTime())
            ? Math.max(0, end.getTime() - start.getTime()) : null;
          await recordEvent({
            source: 'flow', eventType: 'build',
            refKey: flowRefKeyOf(provider, pipelineId),
            title: (name + ' #' + r.pipelineRunId).slice(0, 255),
            status, buildNo: r.pipelineRunId, durationMs,
            payload: {
              pipelineId, pipelineRunId: r.pipelineRunId, status: r.status,
              startTime: r.startTime, endTime: r.endTime,
              triggerMode: r.triggerMode, creatorAccountId: r.creatorAccountId, via: 'poller',
              instance: provider,
            },
            occurredAt: start,
          });
        }
      } catch (e) {
        console.error('[poller] Flow 运行采集失败（实例 ' + provider + ' 流水线 ' + pipelineId + '）：', e instanceof Error ? e.message : e);
      }
    }
  }
}

/* ---------------- REQ-2026-1472：Codeup 提交采集（设计 docs/design/2026-12-12-req-2026-1472-overview-charts.md §2.4） ---------------- */

/** codeup 类实例名判定（与 isFlowProvider 同构：codeup / codeup-*） */
function isCodeupProvider(provider: string): boolean {
  return provider === 'codeup' || provider.startsWith('codeup-');
}

/** 读 Codeup 仓库快照（key=实例名，缺失回落 'codeup'，同 flowSnapshotItems 先例）；从未同步过返回 null */
async function codeupSnapshotItems(provider: string): Promise<YunxiaoRegionRepo[] | null> {
  const snap = (await getSnapshot(provider).catch(() => null))
    ?? (provider !== 'codeup' ? await getSnapshot('codeup').catch(() => null) : null);
  return snap && Array.isArray(snap.data) ? (snap.data as YunxiaoRegionRepo[]) : null;
}

/** 项目 repo 绑定 → 可见 Codeup 仓库 id（镜像前端 projectFilter 语义，与 flowVisibleIds 同构） */
function codeupVisibleIds(src: ProjectSource, items: YunxiaoRegionRepo[] | null): number[] {
  const all = (items || []).map(r => Number(r.id)).filter(id => Number.isFinite(id) && id > 0);
  const ids = all.map(id => 'cd-' + id);
  const selected = (Array.isArray(src.selected) ? src.selected : []).map(String);
  const excluded = Array.isArray(src.locator?.excluded) ? (src.locator.excluded as unknown[]).map(String) : [];
  const mode = String(src.locator?.mode || '');
  // 快照缺失且 selected 非空 → 仅用 selected；快照缺失且 selected 空 → 空集（同 flowVisibleIds）
  const base = (items ? ids : selected).filter(id => !excluded.includes(id));
  let visible: string[];
  if (selected.length > 0) { const s = new Set(selected); visible = base.filter(id => s.has(id)); }
  else if (mode === 'pick') visible = [];
  else visible = base;
  return [...new Set(visible.map(id => Number(id.slice('cd-'.length))))].filter(id => Number.isFinite(id) && id > 0);
}

/** Codeup 提交采集：每 20s（与 GitLab 同频）拉项目绑定可见仓库默认分支提交写 push 事件。
 *  source='yunxiao'、refKey 与 discover 事件形态逐字一致（yunxiao:[org:]repo:cd-<id>）、
 *  since=该 refKey 已有 push 的 MAX(occurred_at)（含边界，边界重取由 uniq_event 吸收，GitLab 同款语义）、
 *  occurredAt=committedDate（提交时间而非轮询时刻，保证去重键稳定）；首轮无事件拉最近 perPage=20 条。
 *  仅采集默认分支、不回填历史；实例凭证未配置静默跳过；单仓库失败不打断整轮；凭证仅内存流转不落日志。 */
export async function pollCodeupCommits(): Promise<void> {
  // 目标集 = 各项目 repo 绑定可见 Codeup 仓库并集，按实例（provider）分组（同实例内按 repoId 去重）
  const targets = new Map<string, Map<number, { name: string; defaultBranch: string }>>();
  const addTarget = (provider: string, id: number, name?: string, defaultBranch?: string) => {
    if (!Number.isFinite(id) || id <= 0) return;
    const bucket = targets.get(provider) ?? new Map<number, { name: string; defaultBranch: string }>();
    if (!bucket.has(id)) bucket.set(id, { name: name || 'Codeup 代码库 ' + id, defaultBranch: defaultBranch || '' });
    targets.set(provider, bucket);
  };
  let repoBound = false;
  for (const p of await listProjectsSvc()) {
    const src = p.sources.repo;
    const provider = String(src?.provider ?? '');
    if (!src || !provider || !isCodeupProvider(provider)) continue;
    repoBound = true;
    const items = await codeupSnapshotItems(provider);
    for (const id of codeupVisibleIds(src, items)) {
      const row = (items || []).find(r => Number(r.id) === id);
      addTarget(provider, id, row?.name, row?.defaultBranch);
    }
  }
  if (!repoBound) {
    // 回落：无项目绑定 codeup 类 repo 源 → 全局激活 repo 源全部仓库（未绑定阶段事件不断档，同 pollFlowRuns 先例）
    const active = String((await getProviders()).repo || '');
    if (isCodeupProvider(active)) {
      const items = await codeupSnapshotItems(active);
      for (const r of items || []) addTarget(active, Number(r.id), String(r.name || ''), String(r.defaultBranch || ''));
    }
  }
  if (targets.size === 0) return;

  // 已配置且可解密的云效实例（凭证未配置的实例不在其中；解密失败的实例由该函数统一告警，告警不含凭证值）
  const configured = new Set((await listConfiguredYunxiaoOrgs()).map(o => o.org));
  for (const [provider, repos] of targets) {
    const org = yunxiaoOrgOf(provider);
    if (!configured.has(org)) continue; // 实例凭证未配置：静默跳过
    const conn = await requireYunxiao(provider);
    for (const [repoId, repo] of repos) {
      try {
        if (!repo.defaultBranch) continue; // 快照无默认分支（regionRepoDetail 已核实，理论不可达）：不猜分支，跳过
        const refKey = `yunxiao:${org === 'default' ? '' : org + ':'}repo:cd-${repoId}`;
        const last = await queryOne<{ last_at: Date | string | null }>(
          'SELECT MAX(occurred_at) AS last_at FROM event_log WHERE source=$1 AND ref_key=$2 AND event_type=$3',
          ['yunxiao', refKey, 'push']);
        const lastAt = last?.last_at ?? null;
        const sinceIso = lastAt ? new Date(lastAt).toISOString() : null;
        const commits = await listRegionNewCommits(conn, repoId, repo.defaultBranch, sinceIso).catch(() => []);
        for (const c of commits) {
          const at = new Date(c.time);
          if (Number.isNaN(at.getTime())) continue; // committedDate 非法：不落库（避免 occurred_at 漂移破坏去重，同 pollFlowRuns startTime 守卫）
          await recordEvent({
            source: 'yunxiao', eventType: 'push', refKey,
            title: `${c.shortId} ${c.title}`.slice(0, 255),
            status: null, buildNo: null, durationMs: null,
            payload: {
              id: c.hash, shortId: c.shortId, title: c.title, author: c.author,
              committedDate: c.time, webUrl: c.webUrl, repoId, refName: repo.defaultBranch,
              instance: provider, via: 'poller',
            },
            occurredAt: at,
          });
        }
      } catch (e) {
        console.error('[poller] Codeup 提交采集失败（实例 ' + provider + ' 仓库 ' + repoId + '）：', e instanceof Error ? e.message : e);
      }
    }
  }
}

/* ---------------- 循环 ---------------- */

let cycle = 0;

/** 一轮事件轮询（导出供隔离测试；周期 tick/启动首轮/手动 syncNow 经在途守卫调用）。
 *  REQ-2026-1743 P1-B：顶层任务惰性起跳 + 并发上限（HD_POLLER_CONCURRENCY 缺省 3，读时取值；
 *  0 → 逐字回退改前无上限 Promise.allSettled）。失败隔离/结果语义与 allSettled 一致；
 *  各任务内部实例/项目循环与在途守卫逐字不动。 */
export async function pollOnce(): Promise<void> {
  cycle += 1;
  const tasks: Array<() => Promise<void>> = [pollJenkins, pollGitlab, pollJira, pollFlowRuns, pollCodeupCommits];
  if (cycle % YUNXIAO_POLL_EVERY === 0) tasks.push(pollYunxiao);
  // REQ-2026-1719：discovery 缓存后台计算——60s 与 pollYunxiao 同频；首轮（启动立即）也跑一轮，
  // 重启后数秒内缓存转暖；单项目失败隔离 + 每项目 single-flight，不与既有任务互相阻塞
  if (cycle % YUNXIAO_POLL_EVERY === 0 || cycle === 1) tasks.push(refreshDiscoveryStatusCache);
  // REQ-2026-1781：过程事件保留期清理——每 450 轮（20s × 450 ≈ 2.5h）一次幂等 DELETE；保留天数 ≤ 0 时函数内部直接返回
  if (cycle % AGENT_TASK_EVENT_SWEEP_EVERY === 0) tasks.push(async () => { await sweepAgentTaskEvents(); });
  await allSettledWithConcurrency(tasks, concurrencyFromEnv('HD_POLLER_CONCURRENCY', 3));
}

/* ---------------- REQ-2026-1723 阶段二：在途守卫（single-flight 防重叠） ----------------
 * 慢下游时上一轮未结束而周期 tick 已到 → 跳过本轮并留痕（不重叠、不堆积）；
 * 锁在 finally 必释放（抛异常同样释放，下一周期自愈，不漏推进）。
 * 事件轮询与队列轮询各一把独立锁；手动 syncNow 与周期 tick 共享同一把事件锁。 */

/** 通用在途守卫工厂（poller/queue 两锁同构；隔离测试可直接注入慢响应/抛异常函数验证机制） */
export function createInflightGuard(label: string): {
  run: (fn: () => Promise<void>, trigger: string) => Promise<void>;
  stats: () => { inflight: boolean; skipped: number };
} {
  let inflight = false;
  let skipped = 0;
  return {
    async run(fn, trigger) {
      if (inflight) {
        skipped++;
        console.warn('[%s] 防重叠：上一轮仍在途，跳过本轮（%s）', label, trigger);
        return;
      }
      inflight = true;
      try { await fn(); } finally { inflight = false; } // 异常必释放
    },
    stats: () => ({ inflight, skipped }),
  };
}

const pollGuard = createInflightGuard('poller');
const queueGuard = createInflightGuard('queue-poller');

/** 事件轮询单飞入口（周期 tick / 启动首轮 / 手动 syncNow 共用） */
export async function runPollOnceGuarded(trigger: string): Promise<void> {
  await pollGuard.run(pollOnce, trigger);
}

/** 队列轮询单飞入口（30s tick；pollQueueOnce 内另有整轮守卫二层兜底） */
export async function runQueueOnceGuarded(trigger: string): Promise<void> {
  await queueGuard.run(async () => {
    // 依赖分析孤儿收敛兜底（经验总结 2026-12-28）：先收敛超时 analyzing，再推进队列；best-effort 不阻断推进
    await sweepStaleDependencyAnalysis().catch(() => undefined);
    await pollQueueOnce();
  }, trigger);
}

/** 只读守卫统计（诊断/隔离测试用） */
export function pollerGuardStats(): { pollInflight: boolean; pollSkipped: number; queueInflight: boolean; queueSkipped: number } {
  const a = pollGuard.stats(), b = queueGuard.stats();
  return { pollInflight: a.inflight, pollSkipped: a.skipped, queueInflight: b.inflight, queueSkipped: b.skipped };
}

/** 手动触发一轮（POST /api/pipelines/sync）：与周期 tick 共享在途守卫（在途则本轮已有执行，跳过） */
export async function syncNow(): Promise<void> {
  await runPollOnceGuarded('手动同步');
}

/** 启动轮询（BFF 进程内单例；立即跑一轮再进入周期） */
export function startPoller(): void {
  if (timer) return;
  void runPollOnceGuarded('启动首轮').catch(err => console.error('[poller] 首轮失败：', err instanceof Error ? err.message : err));
  timer = setInterval(() => {
    void runPollOnceGuarded('周期 tick').catch(err => console.error('[poller] 轮询失败：', err instanceof Error ? err.message : err));
  }, INTERVAL_MS);
  console.log(`[poller] 已启动，间隔 ${INTERVAL_MS / 1000}s（Jenkins 构建 + GitLab 提交 + Codeup 提交 + Jira 需求状态 + Flow 运行 → event_log；云效新增代码库/流水线每 60s 自动探查）`);
}

const QUEUE_INTERVAL_MS = 30_000;
let queueTimer: NodeJS.Timeout | null = null;

/** 启动需求队列调度器：30s 检查各项目队首 task 状态并串行推进 */
export function startQueuePoller(): void {
  if (queueTimer) return;
  const tick = () => runQueueOnceGuarded('周期 tick').catch(err => console.error('[queue-poller] 轮询失败：', err instanceof Error ? err.message : err));
  void tick();
  queueTimer = setInterval(tick, QUEUE_INTERVAL_MS);
  console.log(`[queue-poller] 已启动，间隔 ${QUEUE_INTERVAL_MS / 1000}s（需求管理队列：监控 Agent 团队 task 状态）`);
}

/** 停止事件轮询（优雅停机，部署协调 P1）：不再触发新一轮；已在途的一轮自然收敛 */
export function stopPoller(): void {
  if (timer) { clearInterval(timer); timer = null; }
}

/** 停止队列轮询（优雅停机）：停机期间不再自动推进/派发队列 */
export function stopQueuePoller(): void {
  if (queueTimer) { clearInterval(queueTimer); queueTimer = null; }
}
