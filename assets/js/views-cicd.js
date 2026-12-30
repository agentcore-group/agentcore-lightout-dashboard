/* ============================================================
   视图：CICD 流水线（云效 Flow / Jenkins）
   ============================================================ */

/* ---------- M3：Jenkins 快照 → DB.pipelines ---------- */
let PIPE_CACHE = null;

/* REQ-2026-1550（设计 §4.2）：#pipe-log 异步填充代际序号——每次 pipeDetail 调用递增；
   异步回调写 DOM 前须校验序号仍为当前值且 #pipe-log 仍在文档中，防过期视图写入（导航/重渲染后旧日志不残留） */
let pipeLogSeq = 0;

function fmtDur(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? uiText("{0} 秒", s) : uiText("{0} 分 {1} 秒", Math.floor(s / 60), String(s % 60).padStart(2, '0'));
}

function jenkinsStatus(j) {
  const b = j.lastBuild;
  if (!b || !b.number) return 'idle';
  if (b.building || b.result === null) return 'running';
  return (b.result === 'SUCCESS') ? 'success' : 'failed';
}

function mapJenkinsJob(j) {
  const b = j.lastBuild;
  const st = jenkinsStatus(j);
  return {
    id: j.name, name: j.name, repo: uiText('freestyle · Jenkins 内置节点'),
    source: 'jenkins', trigger: uiText('Webhook / 手动'),
    target: { type: 'ecs', name: uiText('Jenkins 内置节点') },
    stages: [uiText('Webhook 触发'), uiText('Shell 构建')],
    lastRun: {
      no: b ? b.number : 0, status: st,
      time: b && b.timestamp ? timeAgo(new Date(b.timestamp).toISOString()) : '—',
      duration: b && !b.building && b.duration ? fmtDur(b.duration) : '—',
    },
    runs: [], reqId: null, linkAgent: null, realJob: j,
  };
}

/* 云效 Flow 流水线 → 平台同构（列表接口仅含基础信息；运行记录/触发走 /flow/pipelines/{id}/runs） */
function mapFlowPipeline(f) {
  const st = String(f.status || '').toUpperCase();
  const status = st === 'SUCCESS' ? 'success'
    : st === 'RUNNING' ? 'running'
      : (st === 'FAIL' || st === 'FAILED') ? 'failed' : 'idle';
  return {
    id: 'flow-' + f.pipelineId, name: f.name,
    repo: uiText("云效 Flow · #{0}", f.pipelineId),
    source: 'flow', trigger: uiText('手动 / 定时 / Webhook'),
    target: { type: 'ecs', name: uiText('云效 Flow 托管') },
    stages: [uiText('流水线同步（只读）')],
    lastRun: {
      no: 0, status,
      // 创建时间不代表运行时间。缺少构建统计时保持空值。
      time: '—',
      duration: '—',
    },
    runs: [], reqId: null, linkAgent: null, realPipeline: f,
  };
}

/* 华为 CodeArts 流水线/构建任务 → 平台同构（快照元素 kind = pipeline | build） */
function mapCodeArtsResource(f) {
  const isBuild = f.kind === 'build';
  const lr = f.lastRun || null;
  const status = lr && RUN_STATUS[lr.status] ? lr.status : 'idle';
  return {
    id: (isBuild ? 'ca-b-' : 'ca-p-') + f.id,
    name: f.name,
    repo: uiText("华为 CodeArts · {0}", (isBuild ? uiText('构建任务') : uiText('流水线'))),
    source: 'codearts', trigger: uiText('CodeArts 控制台 / Webhook'),
    target: { type: 'codearts', name: uiText('CodeArts 托管') },
    stages: [uiText('流水线同步（只读）')],
    lastRun: {
      no: lr && lr.no ? lr.no : 0, status,
      time: lr && lr.startTime ? timeAgo(lr.startTime) : '—',
      duration: lr && lr.durationMs ? fmtDur(lr.durationMs) : '—',
    },
    runs: [], reqId: null, linkAgent: null, realCodeArts: f,
  };
}

/* CICD 实例名（多实例：项目绑定 > 全局 provider 缺省）；类型按实例名反推（flow-xxx → flow） */
const cicdInst = () => projectInstance('cicd') || state.provider.cicd;
const isFlowProvider = () => srcKindOf(cicdInst()) === 'flow';
const isCodeArtsProvider = () => srcKindOf(cicdInst()) === 'codearts';

/* REQ-2026-1010：服务端统计 lastRuns 合并进快照 lastRun —— Flow 占位值（#0/创建时间）替换为
   真实运行编号/开始时间/状态/耗时；Jenkins 快照值同按事件口径校准。
   统计结果缓存到 PIPE_CACHE.stats 供列表页「今日构建」KPI 复用；端点失败静默跳过，不阻塞快照返回 */
async function mergePipelineStats(fresh) {
  try {
    const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
    const proj = currentProject();
    const pid = state.projectId; // 竞态守卫（REQ-2026-1525）：统计回填前同样校验项目未切换
    // REQ-2026-1743 P0：项目未就绪（DB.projects 为空——登录首帧项目未加载，或确无可见项目）时
    // 跳过统计拉取：登录落地窗的无 projectId 变体外呼随即被项目就绪后的带参快照路径整体覆盖，
    // 属纯浪费外呼；确无可见项目时服务端跨项目聚合亦无有效数据，KPI 沿统计失败口径回落事件窗口（语义不变）
    if (!proj) return;
    // REQ-2026-1743 P0：统计调用与总览 stats 通道共享同一 SnapshotHub 键（同 URL 同参恰 1 次外呼；
    // 10s TTL 内流水线快照回填与总览五区互为缓存/在途复用；错误不缓存，失败重试/静默回落语义不变）。
    // fresh=true（force 快照路径）先失效该键再取，保持手动强制刷新的即时语义
    const since = dayStart.toISOString();
    const statsKey = SnapshotHub.scopeKey(['ov', proj.id, 'stats:' + since]);
    if (fresh) { try { SnapshotHub.invalidate(statsKey); } catch (e) { /* 静默 */ } }
    const stats = (await SnapshotHub.load(
      statsKey, () => API.getStatsOverview(proj.id, since), { ttlMs: 10000 })).value;
    // 统计端点慢响应返回时项目可能已切换：丢弃，避免旧项目统计改写当前项目的 PIPE_CACHE/DB.pipelines
    if (state.projectId !== pid) {
      console.info(uiText('[竞态守卫] 丢弃过期流水线统计：项目已切换'), pid, '→', state.projectId);
      return;
    }
    if (PIPE_CACHE) PIPE_CACHE.stats = stats;
    // lastRuns → 前端资源 id（Flow = 'flow-<pipelineId>'；Jenkins = job 名）
    const byId = new Map();
    (stats.lastRuns || []).forEach(r => {
      const id = r.source === 'flow' ? 'flow-' + r.pipelineId : r.job;
      if (id != null) byId.set(String(id), r);
    });
    (DB.pipelines || []).forEach(p => {
      const r = byId.get(String(p.id));
      if (!r) return; // 无匹配 lastRun 的条目保留原值（Jenkins 快照值 / Flow 占位值）
      p.lastRun.no = r.buildNo ?? 0;
      p.lastRun.status = RUN_STATUS[r.status] ? r.status : 'idle';
      p.lastRun.time = r.occurredAt ? timeAgo(r.occurredAt) : '—';
      p.lastRun.duration = r.durationMs ? fmtDur(r.durationMs) : '—';
    });
  } catch (e) { /* 统计端点失败：保留快照原值，列表 KPI 回落事件窗口口径 */ }
}

/* 构造某数据源/实例的流水线快照接口对（flow → 云效实例；其余 → Jenkins）；
 * mode = 云效实例版本类型（REQ-2026-1697：仅中心版在选项文案加版本标识，Region 逐字不变） */
function pipelinePairFor(source, inst, mode) {
  const kind = srcKindOf(inst || source);
  const isCodeArts = source === 'codearts' || kind === 'codearts';
  const isFlow = source === 'flow' || kind === 'flow';
  const suffix = inst && inst !== srcKindOf(inst) ? ' · ' + inst : '';
  if (isCodeArts) {
    return { inst: inst || '', source: 'codearts', label: uiText("华为 CodeArts{0}", suffix),
      get: () => API.getCodeArtsPipelines(inst), sync: () => API.syncCodeArtsPipelines(inst) };
  }
  return isFlow
    ? { inst: inst || '', source: 'flow', label: uiText("云效 Flow{0}", suffix),
        get: () => API.getFlowPipelines(inst), sync: () => API.syncFlowPipelines(inst),
        mode: mode === 'central' ? 'central' : 'region' }
    : { inst: inst || '', source: 'jenkins', label: 'Jenkins' + suffix,
        get: () => API.getPipelines(inst), sync: () => API.syncPipelines(inst) };
}

/* 按数据源选择快照接口对：实例取当前项目 cicd 绑定（多实例），无绑定时回落全局激活源（系统默认实例） */
function pipelineApiPair() {
  const inst = cicdInst();
  const kind = srcKindOf(inst);
  return pipelinePairFor(kind === 'flow' ? 'flow' : kind === 'codearts' ? 'codearts' : 'jenkins', inst);
}

/* 数据源选择器选项文案：系统类型 + 实例名（+ 中心版版本标识，REQ-2026-1697；Region 逐字不变） */
function pipelineSourceLabel(p) {
  const base = SRC_META[p.source]?.name || p.source;
  if (p.source === 'flow') return resourceSourceName(resourceInstance(p)) + (p.mode === 'central' ? uiText('（中心版）') : '');
  const ver = p.mode === 'central' ? uiText('·中心版') : '';
  return p.inst ? base + '（' + p.inst + ver + '）' : base;
}

/* 快照 items → 平台同构流水线（Jenkins items={jobs}；Flow/CodeArts items=[]，按源区分） */
function mapPipelineItems(pair, snap) {
  if (pair.source === 'jenkins') {
    const jobs = (snap.items && snap.items.jobs) || [];
    return jobs.map(j => mapJenkinsJob(j));
  }
  if (pair.source === 'codearts') return (snap.items || []).map(f => mapCodeArtsResource(f));
  return (snap.items || []).map(f => mapFlowPipeline(f));
}

/* 勾选清单次级标识（Flow：#id；CodeArts：流水线/构建 + 最近运行；Jenkins：#最近构建号 + 状态） */
function pipeSubLabel(p) {
  if (p.source === 'flow') return '#' + (p.realPipeline && p.realPipeline.pipelineId);
  if (p.source === 'codearts') {
    const f = p.realCodeArts || {};
    const lr = f.lastRun;
    const st = lr && RUN_STATUS[lr.status] ? RUN_STATUS[lr.status].label : '';
    return (f.kind === 'build' ? uiText('构建') : uiText('流水线'))
      + (lr ? ' · ' + (lr.no ? '#' + lr.no + ' ' : '') + st : uiText(' · 未运行'));
  }
  const st = jenkinsStatus(p.realJob);
  return st === 'idle' ? uiText('未构建') : '#' + p.realJob.lastBuild.number + ' ' + RUN_STATUS[st].label;
}

function availablePipelineSystems(status) {
  return availableResourceSystems('cicd', pipelinePairFor, status);
}

/* REQ-2026-1719（设计 §5.2）：流水线快照短 TTL 缓存 + in-flight 共享（key = pid + inst，TTL 5s）——
   宿主与 pipeList 共享一次快照 + 一次统计（mergePipelineStats 随同一 Promise 回填），消除双重复；
   PIPE_CACHE 写入语义不变（pipeDetail 消费点零改动）；写路径（导入/删除引用）显式失效 */
/* REQ-2026-1743 P1-C：流水线快照缓存接入 SnapshotHub（统一缓存机制——替代模块级
   PIPE_SNAP_CACHE/INFLIGHT 双变量；TTL 5s/同参并发恰 1 次/写后失效/登出全清语义等价迁移；
   force 直发 = 先失效再取（立即同步语义保留）；键含用户×项目×实例维度（跨项目/实例/用户
   天然隔离；原「项目切换后旧结果不入缓存」守卫由键隔离结构性承接） */
const PIPE_SNAP_TTL_MS = 5000;
/** 流水线快照缓存失效（导入流水线/删除引用等写路径成功后调用）——前缀失效覆盖全部键 */
function invalidatePipeSnapCache() {
  try { SnapshotHub.invalidate(SnapshotHub.scopeKey(['pipe-snap']), { prefix: true }); } catch (e) { /* 静默 */ }
}

/* REQ-2026-1719（设计 §4.1）：空快照首次同步后台单飞（flow/codearts/jenkins 三分支同构）——
   宿主与内容视图并发触发只发一次；完成写 DB.pipelines/PIPE_CACHE（flow/jenkins 含 mergePipelineStats）
   + 原位更新缓存 + 广播 hd-snapshot-synced。失败语义与现状内联失败一致：DB 空 + lastError，
   pipeList 经事件消费保留现有 toast 语义；宿主计数路径静默 */
let PIPE_BG_SYNC = null; // { pid, inst, promise }
function startPipeBackgroundSync(kind, inst, pid) {
  if (PIPE_BG_SYNC && PIPE_BG_SYNC.pid === pid && PIPE_BG_SYNC.inst === inst) return PIPE_BG_SYNC.promise;
  const promise = (async () => {
    let snap;
    try {
      const r = kind === 'flow' ? await API.syncFlowPipelines(inst)
        : kind === 'codearts' ? await API.syncCodeArtsPipelines(inst)
        : await API.syncPipelines(inst);
      // 竞态守卫（REQ-2026-1525）：项目已切换 → 丢弃过期同步结果，不写 DB/缓存/广播
      if (state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期流水线后台同步：项目已切换'), pid, '→', state.projectId);
        return;
      }
      snap = { items: r.items, syncedAt: r.syncedAt, lastError: null };
      if (kind === 'flow') DB.pipelines = (snap.items || []).map(f => ({ ...mapFlowPipeline(f), inst }));
      else if (kind === 'codearts') DB.pipelines = (snap.items || []).map(f => ({ ...mapCodeArtsResource(f), inst }));
      else DB.pipelines = ((snap.items && snap.items.jobs) || []).map(j => ({ ...mapJenkinsJob(j), inst }));
      PIPE_CACHE = { ...snap, inst };
      if (kind !== 'codearts') await mergePipelineStats(); // 统计失败内部静默（现状语义），不影响快照回填
    } catch (e) {
      if (state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期流水线后台同步失败：项目已切换'), pid, '→', state.projectId);
        return;
      }
      DB.pipelines = [];
      snap = { items: null, syncedAt: null, lastError: e.message };
      PIPE_CACHE = { ...snap, inst };
    }
    // REQ-2026-1743 P1-C：原位更新缓存经 SnapshotHub 写穿（宿主/内容视图共享最新结果，无需重拉）；
    // 事件消费方读 PIPE_CACHE 取 lastError（不变）
    try {
      SnapshotHub.load(SnapshotHub.scopeKey(['pipe-snap', pid, inst]), () => snap, { ttlMs: PIPE_SNAP_TTL_MS })
        .catch(() => { /* 写穿失败静默：TTL 过期自然重取 */ });
    } catch (e) { /* 静默 */ }
    window.dispatchEvent(new CustomEvent('hd-snapshot-synced', { detail: { kind: 'pipe', projectId: pid } }));
  })();
  PIPE_BG_SYNC = { pid, inst, promise };
  promise.finally(() => { if (PIPE_BG_SYNC && PIPE_BG_SYNC.promise === promise) PIPE_BG_SYNC = null; });
  return promise;
}

/* 实际拉取流水线快照（内部助手，入口去重见 loadPipelineSnapshot）：非空/force 路径逐字不变；
   REQ-2026-1719（设计 §4.1）：从未同步的空快照不再内联 await 全量同步——先以空列表返回（页面先可见），
   后台点火同步（单飞），完成后经 hd-snapshot-synced 事件原位回填 */
async function fetchPipelineSnapshot(inst, pid, force) {
  // 写缓存前校验项目未切换：旧项目慢响应丢弃并记录，不得覆盖当前项目数据
  const stale = () => {
    if (state.projectId === pid) return false;
    console.info(uiText('[竞态守卫] 丢弃过期流水线快照：项目已切换'), pid, '→', state.projectId);
    return true;
  };
  if (isFlowProvider()) {
    let snap = await API.getFlowPipelines(inst);
    if (snap.items === null && !snap.lastError && !force) {
      if (stale()) return snap;
      DB.pipelines = [];
      PIPE_CACHE = { items: [], syncedAt: null, lastError: null, inst };
      startPipeBackgroundSync('flow', inst, pid);
      return { items: [], syncedAt: null, lastError: null, firstSync: true };
    }
    if ((snap.items === null && !snap.lastError) || force) {
      const r = await API.syncFlowPipelines(inst);
      snap = { items: r.items, syncedAt: r.syncedAt, lastError: null };
    }
    if (stale()) return snap;
    DB.pipelines = (snap.items || []).map(f => ({ ...mapFlowPipeline(f), inst }));
    PIPE_CACHE = { ...snap, inst };
    await mergePipelineStats(force); // REQ-2026-1743 P0：force 路径带 fresh，统计键先失效再取
    return snap;
  }
  if (isCodeArtsProvider()) {
    let snap = await API.getCodeArtsPipelines(inst);
    if (snap.items === null && !snap.lastError && !force) {
      if (stale()) return snap;
      DB.pipelines = [];
      PIPE_CACHE = { items: [], syncedAt: null, lastError: null, inst };
      startPipeBackgroundSync('codearts', inst, pid);
      return { items: [], syncedAt: null, lastError: null, firstSync: true };
    }
    if ((snap.items === null && !snap.lastError) || force) {
      const r = await API.syncCodeArtsPipelines(inst);
      snap = { items: r.items, syncedAt: r.syncedAt, lastError: null };
    }
    if (stale()) return snap;
    DB.pipelines = (snap.items || []).map(f => ({ ...mapCodeArtsResource(f), inst }));
    PIPE_CACHE = { ...snap, inst };
    return snap;
  }
  let snap = await API.getPipelines(inst);
  if (snap.items === null && !snap.lastError && !force) {
    if (stale()) return snap;
    DB.pipelines = [];
    PIPE_CACHE = { items: [], syncedAt: null, lastError: null, inst };
    startPipeBackgroundSync('jenkins', inst, pid);
    return { items: [], syncedAt: null, lastError: null, firstSync: true };
  }
  if ((snap.items === null && !snap.lastError) || force) {
    const r = await API.syncPipelines(inst);
    snap = { items: r.items, syncedAt: r.syncedAt, lastError: null };
  }
  if (stale()) return snap;
  const jobs = (snap.items && snap.items.jobs) || [];
  DB.pipelines = jobs.map(j => ({ ...mapJenkinsJob(j), inst }));
  PIPE_CACHE = { ...snap, inst };
  await mergePipelineStats(force); // REQ-2026-1743 P0：force 路径带 fresh，统计键先失效再取
  return snap;
}

async function loadPipelineSnapshot(force) {
  const inst = cicdInst();
  const pid = state.projectId; // 竞态守卫（REQ-2026-1525）：拉取前捕获当前项目
  // REQ-2026-1719/1743：TTL 命中 / in-flight 共享经 SnapshotHub（force = 先失效再取，立即同步语义不变）
  const key = SnapshotHub.scopeKey(['pipe-snap', pid, inst]);
  if (force) { try { SnapshotHub.invalidate(key); } catch (e) { /* 静默 */ } }
  const r = await SnapshotHub.load(key, () => fetchPipelineSnapshot(inst, pid, force), { ttlMs: PIPE_SNAP_TTL_MS });
  return r.value;
}

/* REQ-2026-1719（设计 §4.1）：hd-snapshot-synced 流水线事件消费槽——模块级单监听（视图卸载不累积监听器）：
   同一时刻至多一个 pipeList 活跃，新视图注册覆盖旧槽；renderSeq 与 app.js paint 守卫同源，
   seq 变化 = 视图已被取代 → 清槽。首帧 paint 前（seq 未变）合法新节点不误判过期 */
let pipeSnapSyncHandler = null;
window.addEventListener('hd-snapshot-synced', ev => {
  const d = ev.detail || {};
  if (d.kind === 'pipe' && pipeSnapSyncHandler) pipeSnapSyncHandler(ev);
});

/* 流水线始终保存显式选择。不同实例可能存在同名 Job，不能按名称跨实例沿用。 */
function openImportPipelineModal(pair, sources) {
  const project = currentProject();
  if (!project) { toast(uiText('请先选择产线'), 'amber'); return; }
  openResourcePicker({
    project, kind: 'cicd', pair, sources, initialItems: DB.pipelines,
    selected: new Set(project.sources?.cicd?.selected || []),
    optionLabel: pipelineSourceLabel,
    loadItems: mapPipelineItems, pageSize: () => Infinity,
    row: (p, flow, cb) => h('label', { class: 'pick-item' }, cb,
      h('span', { class: 'grow' }, flow.name), h('small', null, pipeSubLabel(flow))),
    save: async (p, selected) => {
      await API.updateProjectSource(project.id, 'cicd', {
        provider: resourceInstance(p), locator: { mode: 'pick', excluded: [] }, selected,
      });
      toast(uiText("已更新「{0}」的流水线选择", project.name), 'green');
      invalidatePipeSnapCache();
      API.listProjects().then(({ projects }) => {
        DB.projects = projects;
        if (state.projectId === project.id) render();
      }).catch(e => toast(uiText("刷新列表失败，{0}", e.message), 'red'));
    },
  });
}

Views.pipeList = async function (embedded) {
  // 已登记实例类型时并行读取当前产线的可用数据源与快照，否则先登记再解析。
  const pipeListSeq = renderSeq;
  const entryPid = state.projectId;
  const project = currentProject();
  if (!project) return emptyState(uiText('请先选择产线'), h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('产线管理')));
  const sourceStatus = {};
  let pipeSources;
  const load = () => loadPipelineSnapshot().catch(e => {
    if (renderSeq === pipeListSeq && state.projectId === entryPid) {
      DB.pipelines = [];
      PIPE_CACHE = { inst: cicdInst(), lastError: e.message };
    }
  });
  if (integrationKindsLoaded) {
    [pipeSources] = await Promise.all([availablePipelineSystems(sourceStatus), load()]);
  } else {
    pipeSources = await availablePipelineSystems(sourceStatus);
    await load();
  }
  const pair = pipelineApiPair();
  const wrap = h('div', null);
  const canManage = canManageProject(project);
  const connected = pipeSources.some(p => resourceInstance(p) === resourceInstance(pair));
  const controls = h('div', null);
  const searchInput = input({ placeholder: uiText('搜索流水线名称…'), id: 'pipe-search' });
  searchInput.setAttribute('aria-label', uiText('搜索流水线名称'));
  searchInput.addEventListener('input', drawList);
  const search = h('div', { class: 'resource-search' }, icon('hd-search', 16), searchInput);
  const stats = h('span', { class: 'resource-stats' });
  const sync = h('button', { class: 'btn sm ghost', onclick: async () => {
    sync.disabled = true;
    sync.textContent = uiText('同步中…');
    try {
      await loadPipelineSnapshot(true);
      if (renderSeq !== pipeListSeq || state.projectId !== entryPid) return;
      drawList();
      window.dispatchEvent(new CustomEvent('hd-snapshot-synced', { detail: { kind: 'pipe', projectId: entryPid } }));
      toast(uiText('流水线已同步'), 'green');
    } catch (e) {
      toast(uiText("同步失败，{0}", e.message), 'red');
    } finally {
      sync.disabled = false;
      sync.textContent = uiText('立即同步');
    }
  } }, uiText('立即同步'));
  function drawControls() {
    controls.innerHTML = '';
    controls.append(resourceToolbar({
      project, kind: 'cicd', pair, systems: pipeSources, items: DB.pipelines, status: sourceStatus,
      search, stats, sync, choose: options => openImportPipelineModal(pair, options),
    }));
  }
  drawControls();
  wrap.append(controls);
  if (embedded && canManage) openResourceChoice(wrap, project, 'cicd');

  /* 删除流水线引用：解除当前项目与该流水线的关联（仅改本平台引用，不影响源平台）
   *  REQ-2026-1014 统一 pick：从显式清单移除；移除最后一项 = 保持空集 pick（列表为空 + 空态引导），
   *  任何情况下不再写 excluded、不回落「全部 + 排除」 */
  function removePipeline(p) {
    const proj = currentProject();
    if (!proj) { toast(uiText('请先创建并选择产线'), 'amber'); return; }
    const label = p.source === 'jenkins' ? 'Jenkins Job'
      : p.source === 'codearts' ? uiText('华为 CodeArts 流水线/构建任务')
        : uiText('云效 Flow 流水线');
    confirmDlg({
      title: uiText('从产线移除流水线'), okText: uiText('移除'),
      text: uiText("从「{0}」移除「{1}」？{2} 上的资源和运行记录都会保留。", proj.name, p.name, label),
      onOk: () => {
        const proj = currentProject();
        if (!proj) { toast(uiText('请先创建并选择产线'), 'amber'); return; }
        const s = (proj.sources && proj.sources.cicd) || {};
        const current = Array.isArray(s.selected) ? s.selected : [];
        let selected;
        if (current.length) {
          // 显式清单：直接移除；移除最后一项 → []，保持 pick 空集（列表为空 + 空态引导）
          selected = current.filter(id => id !== p.id);
        } else {
          // 防御分支：遗留「全部」行（回填前窗口/绕过 UI 直写）→ 把「全部可见减一」物化为显式清单
          selected = projectFilter(DB.pipelines, 'cicd').map(x => x.id).filter(id => id !== p.id);
        }
        // 统一写严格归属 pick + 空排除清单（不再写 excluded、不回落「全部 + 排除」）
        API.updateProjectSource(proj.id, 'cicd', {
          provider: String(s.provider || p.source),
          locator: { mode: 'pick', excluded: [] },
          selected,
        })
          .then(() => {
            toast(uiText("已从产线移除「{0}」", p.name), 'green');
            invalidatePipeSnapCache(); // REQ-2026-1719（设计 §5.2）：删除引用写路径成功，快照缓存失效
            return API.listProjects().then(({ projects }) => { DB.projects = projects; render(); });
          })
          .catch(e => toast(uiText("移除失败，{0}", e.message), 'red'));
      },
    });
  }

  const listHost = h('div', { class: 'pipeline-list-table record-list' });
  function drawList() {
    const scoped = projectFilter(DB.pipelines, 'cicd');
    const kw = searchInput.value.trim().toLowerCase();
    const rows = kw ? scoped.filter(p => p.name.toLowerCase().includes(kw)) : scoped;
    const count = uiText("{0} 条流水线", (kw ? uiText("匹配 {0} / ", rows.length) : uiText('共 ')) + scoped.length);
    const buildToday = PIPE_CACHE?.stats?.buildToday;
    const updated = PIPE_CACHE?.syncedAt;
    stats.textContent = count + (buildToday == null ? '' : uiText("　今日构建 {0} 次", buildToday))
      + (updated ? uiText("　最近同步 {0}", timeAgo(updated)) : '');
    listHost.innerHTML = '';
    listHost.append(panel({ flush: true, body: [table({
    cols: [
      { label: uiText('流水线') }, { label: uiText('触发方式'), w: '190px' }, { label: uiText('运行平台'), w: '155px' },
      { label: uiText('最近运行') }, { label: uiText('操作'), w: '142px' },
    ],
    rows,
    empty: kw && scoped.length ? uiText('没有匹配的流水线')
      : connected && PIPE_CACHE?.lastError ? uiText("同步失败，{0}", PIPE_CACHE.lastError)
        : connected && !DB.pipelines.length ? uiText('当前实例没有可用流水线，请检查访问权限或重新同步。')
          : resourceEmptyText('cicd', pipeSources, sourceStatus, canManage, DB.pipelines.length),
    render: p => {
      const rs = RUN_STATUS[p.lastRun.status];
      // REQ-2026-1528（设计 §5.3）：运行号未知（Flow 占位 0 / 快照未校准）显示「—」，不再显示虚构 #0
      const noLabel = p.lastRun.no > 0 ? '#' + p.lastRun.no : '—';
      return [
        h('div', null,
          h('div', { class: 'cell-main' }, p.name),
          h('div', { class: 'cell-sub' }, p.source === 'flow' ? pipeSubLabel(p) : p.repo)),
        h('span', null, p.trigger),
        p.target.name,
        h('div', null,
          h('div', { style: 'display:flex;gap:7px;align-items:center' },
            dot(rs.dot.split(' ')[0], rs.dot.includes('pulse')), h('span', { class: 'cell-main' }, noLabel + ' ' + rs.label)),
          h('div', { class: 'cell-sub' }, p.lastRun.time + (p.lastRun.duration !== '—' ? ' · ' + p.lastRun.duration : ''))),
        h('span', { class: 'resource-row-tools' },
          h('button', { class: 'btn sm ghost', onclick: () => navigate('/cicd/' + p.id) }, uiText('详情')),
          canManage ? h('button', { class: 'btn sm ghost', 'aria-label': uiText("从产线移除 {0}", p.name), onclick: () => removePipeline(p) }, uiText('移除')) : null),
      ];
    },
    onRow: p => navigate('/cicd/' + p.id),
    })] }));
  }
  wrap.append(listHost);

  drawList();
  // REQ-2026-1719（设计 §4.1/§4.2）：首次后台同步完成 → 列表与统计原位回填（读 DB/PIPE_CACHE 最新态，不重拉）；
  // 同步失败 lastError → pipeList 现有 toast 语义保留（宿主计数路径静默）；renderSeq 守卫防过期视图写入
  pipeSnapSyncHandler = ev => {
    if (renderSeq !== pipeListSeq) { pipeSnapSyncHandler = null; return; }
    const d = ev.detail || {};
    if (String(d.projectId) !== String(entryPid)) return;
    if (connected && PIPE_CACHE?.lastError) toast(PIPE_CACHE.lastError, 'red');
    drawControls();
    drawList();
  };
  return wrap;
};

/* ==================== 流水线详情 ==================== */
function mapJenkinsBuild(b) {
  const running = b.building || b.result === null;
  return {
    no: b.number,
    status: running ? 'running' : (b.result === 'SUCCESS' ? 'success' : 'failed'),
    trigger: 'Webhook',
    time: timeAgo(new Date(b.timestamp).toISOString()),
    duration: running || !b.duration ? '—' : fmtDur(b.duration),
  };
}

/* 云效 Flow 运行记录 → 平台同构（GET /flow/pipelines/:id/runs，最新在前） */
function mapFlowRun(r) {
  const running = r.status === 'RUNNING';
  const status = running ? 'running'
    : (r.status === 'SUCCESS' ? 'success'
      : (r.status === 'FAIL' || r.status === 'FAILED' || r.status === 'CANCELLED') ? 'failed' : 'idle');
  const start = r.startTime ? new Date(r.startTime).getTime() : 0;
  const end = r.endTime ? new Date(r.endTime).getTime() : 0;
  return {
    no: r.pipelineRunId,
    status,
    trigger: r.triggerMode === 4 ? uiText('手动') : uiText('自动'),
    time: r.startTime ? timeAgo(r.startTime) : '—',
    duration: !running && start > 0 && end >= start ? fmtDur(end - start) : '—',
  };
}

/* 华为 CodeArts 运行记录 → 平台同构（后端已归一 status/startTime/durationMs） */
function mapCodeArtsRun(r) {
  return {
    no: r.no || r.runId,
    status: RUN_STATUS[r.status] ? r.status : 'idle',
    trigger: r.trigger || '—',
    time: r.startTime ? timeAgo(r.startTime) : '—',
    duration: r.status === 'running' || r.durationMs == null ? '—' : fmtDur(r.durationMs),
  };
}

// 实时接口不可用时，仅展示当前产线、当前实例、同一流水线的当日事件。快照没有触发方式或可验证的日志。
async function recordedPipelineRuns(p, projectId) {
  if (!projectId || (p.source !== 'flow' && p.source !== 'jenkins')) return [];
  const inst = p.inst || cicdInst();
  const refKey = p.source === 'flow' ? inst + ':pipe:' + p.realPipeline.pipelineId : inst + ':job:' + p.id;
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const data = await API.getStatsRuns(projectId, day.toISOString(), 'all');
  if (data.projectId !== projectId || currentProject()?.id !== projectId || cicdInst() !== inst) return [];
  return data.runs.filter(r => r.refKey === refKey && r.source === p.source && r.buildNo > 0).map(r => ({
    no: r.buildNo, status: RUN_STATUS[r.status] ? r.status : 'idle', trigger: '—',
    time: r.occurredAt ? timeAgo(r.occurredAt) : '—',
    duration: r.durationMs == null || r.status === 'running' ? '—' : fmtDur(r.durationMs),
  }));
}

/* REQ-2026-1528（设计 §5.3/§5.4）：runNo 可选第二参（URL 运行级深链 /cicd/:id/run/:no 携带，字符串数字）；
   既有单参调用（列表「详情」/旧链接）行为不变——最近运行语义。所选运行与最近运行双语义位区分，
   任何情况下不渲染虚构 #0 */
Views.pipeDetail = async function (id, runNo) {
  const projectId = currentProject()?.id;
  const listPath = projectId ? '/projects/' + projectId + '/cicd' : '/cicd';
  const pipeLogGen = ++pipeLogSeq;
  // id 归一（R1 兜底）：历史动态深链为数字 pipelineId（如 1413188），前端资源 id 形态为 flow-<pipelineId>；
  // Flow 源下数字 id 归一后 pipeById 命中真实条目（真实名称 + 经 mergePipelineStats 校准的 lastRun）。
  // Jenkins job 名为数字的极端情形由 isFlowProvider 守卫排除
  if (/^\d+$/.test(String(id)) && isFlowProvider()) id = 'flow-' + id;

  let snapshotFallback = false;
  if (!PIPE_CACHE || PIPE_CACHE.inst !== cicdInst() || !DB.pipelines.length) {
    try { await loadPipelineSnapshot(); } catch (e) { snapshotFallback = true; }
  }
  let p = pipeById(id);
  if (p?.inst && p.inst !== cicdInst()) p = null;
  if (!p) {
    // 快照未命中兜底：name 只能以资源 id 显示（不虚构真实名称），页头 sub 追加诚实提示
    snapshotFallback = true;
    p = isCodeArtsProvider() || /^ca-[pb]-/.test(String(id))
      ? mapCodeArtsResource({ kind: String(id).startsWith('ca-b-') ? 'build' : 'pipeline', id: String(id).replace(/^ca-[pb]-/, ''), name: id })
      : isFlowProvider()
        ? mapFlowPipeline({ pipelineId: String(id).replace(/^flow-/, ''), name: id, status: '' })
        : mapJenkinsJob({ name: id, color: 'notbuilt', url: '', lastBuild: null });
  }

  // 运行记录实时双源拉取（最新在前）；拉取异常记 runsError——E1 内联错误态 + 重试，不再只 toast
  let runs = [];
  let runsError = null;
  if (p.realJob && p.realJob.name) {
    try {
      const data = await API.getPipelineRuns(p.realJob.name, p.inst || cicdInst());
      if (data.reason) runsError = data.reason;
      else runs = data.items.map(mapJenkinsBuild);
    } catch (e) { runsError = e.message; }
  } else if (p.realPipeline) {
    try { runs = (await API.getFlowPipelineRuns(p.realPipeline.pipelineId, p.inst || cicdInst())).items.map(mapFlowRun); } catch (e) { runsError = e.message; }
  } else if (p.realCodeArts) {
    try { runs = (await API.getCodeArtsResourceRuns(p.id, p.inst || cicdInst())).items.map(mapCodeArtsRun); } catch (e) { runsError = e.message; }
  }

  // 实时结果优先。失败或返回空时保留重试入口，所选运行只有在实际记录中匹配才展示其状态。
  const snapshotRun = (p.lastRun && p.lastRun.no > 0) ? p.lastRun : null;
  const needsFallback = !!runsError || (!runs.length && !!snapshotRun);
  if (needsFallback) {
    try { runs = await recordedPipelineRuns(p, projectId); } catch (e) { /* 保留实时接口原错误和重试入口 */ }
  }
  const recorded = needsFallback && runs.length > 0;
  const suffix = recorded ? uiText('（快照）') : '';
  const latestRun = runs[0] || null;
  const neverRun = !runsError && !runs.length && !snapshotRun;
  const wantNo = runNo != null && (p.source === 'codearts'
    ? String(runNo).trim().length > 0
    : /^\d+$/.test(String(runNo))) ? String(runNo).trim() : null;
  const selectedRun = wantNo != null ? (runs.find(r => String(r.no) === wantNo) || null) : null;
  const selectedMissing = wantNo != null && !selectedRun;
  const selectedIsLatest = !!(selectedRun && latestRun && String(selectedRun.no) === String(latestRun.no));

  // 页头运行上下文 badge（设计 §5.3 渲染定案表）：所选=最近时单枚「（即最近运行）」，编号/状态与列表首行同源
  const runBadgeText = (prefix, r, suffix) => prefix + ' #' + r.no + ' · ' + RUN_STATUS[r.status].label + (suffix || '');
  let latestBadge;
  if (latestRun) latestBadge = badge(runBadgeText(uiText('最近运行'), latestRun, suffix), RUN_STATUS[latestRun.status].tone);
  else if (runsError) latestBadge = snapshotRun
    ? badge(runBadgeText(uiText('最近运行'), snapshotRun, uiText('（快照）')), RUN_STATUS[snapshotRun.status].tone)
    : badge(uiText('最近运行：拉取失败'), 'red');
  else if (neverRun) latestBadge = badge(uiText('从未运行'), 'gray');
  else latestBadge = badge(runBadgeText(uiText('最近运行'), snapshotRun, uiText('（快照）')), RUN_STATUS[snapshotRun.status].tone);
  let selectedBadge = null;
  if (selectedRun) selectedBadge = badge(runBadgeText(uiText('所选运行'), selectedRun, (selectedIsLatest ? uiText('（即最近运行）') : '') + suffix), RUN_STATUS[selectedRun.status].tone);
  else if (selectedMissing) selectedBadge = badge(uiText("所选运行 #{0} · {1}", wantNo, (runsError ? uiText('未拉取到') : uiText('不在最近记录'))), runsError ? 'red' : 'amber');
  const ctxBadges = [];
  if (selectedBadge) ctxBadges.push(selectedBadge);
  if (!selectedIsLatest) ctxBadges.push(latestBadge);

  // 阶段视图 panel actions 文案（与页头同源语义；从未运行/拉取失败不显示 #0）
  let stageAction;
  if (selectedRun) stageAction = uiText("所选：#{0} {1}{2}", selectedRun.no, RUN_STATUS[selectedRun.status].label, suffix);
  else if (selectedMissing) stageAction = uiText("所选：#{0}（未拉取到）", wantNo);
  else if (latestRun) stageAction = uiText("最近：#{0} {1}{2}", latestRun.no, RUN_STATUS[latestRun.status].label, suffix);
  else if (runsError) stageAction = snapshotRun ? uiText("最近：#{0} {1}（快照）", snapshotRun.no, RUN_STATUS[snapshotRun.status].label) : uiText('最近：拉取失败');
  else if (neverRun) stageAction = uiText('暂无运行');
  else stageAction = uiText("最近：#{0} {1}（快照）", snapshotRun.no, RUN_STATUS[snapshotRun.status].label);

  /* REQ-2026-1550（设计 §4.1 判定表）：失败日志目标运行——深链所选运行优先；
     selectedMissing（深链运行号不在最近记录）不拉日志、保持占位（所选状态未知，不以他运行日志顶替）；
     未带深链时跟随最近运行。仅 Flow 源的实时 failed 运行才拉取，快照不含日志。 */
  const logTargetRun = wantNo != null ? selectedRun : latestRun;
  const wantRunLog = !!(!needsFallback && p.realPipeline && logTargetRun && logTargetRun.status === 'failed');

  const wrap = h('div', { class: 'pipeline-detail' });
  wrap.append(pageHead({
    title: p.name,
    // 快照未命中兜底时名称只能以资源 id 显示：追加诚实提示，不虚构真实流水线名（设计 §5.3）
    sub: uiText("{0} · 触发：{1} · 来源：{2}{3}", p.repo, p.trigger, SRC_META[p.source].name, (snapshotFallback ? uiText(' · 快照未加载，名称以流水线标识显示') : '')),
    actions: [
      h('button', { class: 'btn ghost', onclick: () => navigate(listPath) }, icon('hd-back', 18), uiText('返回流水线列表')),
      p.realCodeArts ? badge(uiText('只读导入'), 'gray') : h('button', { class: 'btn primary', id: 'run-btn', onclick: () => (p.realPipeline
        ? triggerFlowPipeline(p)
        : runRealPipeline(p)) }, icon('hd-play', 16), uiText('立即运行')),
    ],
  }));
  // 运行上下文独立行（pageHead sub 之下，badge 呈现）：所选运行 / 最近运行双语义位（设计 §5.3）
  wrap.append(h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin:-10px 0 16px' }, ...ctxBadges));

  // 阶段视图（REQ-2026-1528 设计 §5.4 E3）：Flow/Jenkins 现有接口均不含阶段级数据——
  // 不再渲染占位阶段 chips，改为按源区分的诚实内联提示（与 E1 拉取失败/E2 从未运行文案互异，可同屏共存）
  const noStageText = p.source === 'flow'
    ? uiText('云效 Flow 运行记录不含阶段明细，可在云效控制台查看。')
    : p.source === 'codearts'
      ? uiText('CodeArts 运行记录为只读导入，可在 CodeArts 控制台查看阶段明细。')
      : uiText('Jenkins 快照不含阶段明细。');
  wrap.append(panel({
    title: uiText('阶段视图'), sub: p.target.name,
    actions: [h('span', { class: 'dim', style: 'font-size:12px' }, stageAction)],
    body: [h('div', { class: 'stage-note' }, noStageText),
      h('div', { class: wantRunLog ? 'log sm' : 'hint', id: 'pipe-log', style: 'margin-top:12px' },
        h('div', null, h('span', { class: 't' }, wantRunLog
          ? uiText("正在拉取运行 #{0} 的失败日志…", logTargetRun.no)
          : needsFallback ? uiText('实时记录暂不可用，快照不含构建日志。')
          : p.realCodeArts ? uiText('触发运行与查看完整日志请前往 CodeArts 控制台。')
          : p.realJob ? uiText('完整构建日志请前往 Jenkins 查看。')
          : uiText('选择失败的运行记录可查看失败日志。'))))] }));

  /* 运行记录 panel（设计 §5.4 判定顺序 E1 → E2）：
     E1 拉取失败 → ErrorState + 重试（不得把失败误报为「从未运行」）；
     E2 拉取成功且确认为空且无真实运行证据 → 「从未运行」专属空态；
     其余 → 运行表：行/编号可点击进 /cicd/:id/run/:no（URL 可分享、刷新可复原），所选行 badge 高亮 */
  let runsBody;
  const retry = needsFallback ? ErrorState({
    title: runsError ? uiText('实时运行记录拉取失败') : uiText('实时接口未返回运行记录'),
    detail: runsError || uiText('可稍后重试，或在源平台核对运行记录。'), onRetry: () => render(),
  }) : null;
  if (needsFallback && !recorded) {
    runsBody = null;
  } else if (neverRun) {
    runsBody = emptyState(p.realCodeArts
      ? uiText('该流水线/构建任务暂无可见运行记录（CodeArts 只读导入，触发请前往 CodeArts 控制台）')
      : uiText('该流水线从未运行：点击「立即运行」触发首次构建，或检查源平台触发配置'));
  } else {
    runsBody = table({
      cols: [{ label: uiText('编号'), w: '120px', cls: 'mono' }, { label: uiText('状态'), w: '100px' }, { label: uiText('触发'), w: '150px' }, { label: uiText('时间'), w: '140px' }, { label: uiText('耗时'), w: '110px' }],
      rows: runs,
      empty: uiText('最近拉取窗口暂无运行记录'),
      render: r => {
        const rs = RUN_STATUS[r.status] || RUN_STATUS.idle;
        const isSel = wantNo != null && String(r.no) === wantNo;
        return [
          h('span', { style: 'display:inline-flex;gap:6px;align-items:center' },
            h('button', { type: 'button', title: uiText("定位运行 #{0}", r.no),
              style: 'background:none;border:none;padding:0;cursor:pointer;color:var(--action-fg);font:inherit',
              onclick: e => { e.stopPropagation(); navigate('/cicd/' + p.id + '/run/' + r.no); } }, '#' + r.no),
            isSel ? badge(uiText('所选'), 'cyan') : null),
          h('span', { style: 'display:inline-flex;gap:7px;align-items:center' },
            dot(rs.dot.split(' ')[0], rs.dot.includes('pulse')), rs.label),
          h('span', null, r.trigger),
          h('span', { class: 'num' }, r.time),
          h('span', { class: 'num' }, r.duration),
        ];
      },
      onRow: r => navigate('/cicd/' + p.id + '/run/' + r.no),
    });
  }
  wrap.append(h('div', { class: 'mt' }, panel({
    title: uiText('运行记录'), class: 'run-history record-list', actions: [h('span', { class: 'dim', style: 'font-size:12px' },
      recorded ? uiText("今日构建快照 · {0} 次", runs.length) : needsFallback ? uiText('暂无可用记录') : uiText('实时拉取最近 10 次'))],
    flush: true,
    body: [retry, runsBody] })));

  // 同步 / 触发集成链路说明（按数据源形态区分）
  const integrationSteps = (...lines) => h('ol', { class: 'integration-steps' },
    lines.map(line => h('li', null, line)));
  if (p.realCodeArts) {
    wrap.append(h('div', { class: 'mt' }, panel({
      title: uiText('同步链路'), sub: uiText('华为 CodeArts → 黑灯产线（只读导入）'),
      body: [integrationSteps(
        uiText('AK/SK 签名调用 CodeArts Pipeline / Build OpenAPI，按 CodeArts 项目同步列表'),
        uiText('运行记录走 /api/codearts/resources/:id/runs（详情页实时只读拉取）'),
        uiText('触发运行与完整日志请前往 CodeArts 控制台（本平台只读导入）'),
      )] })));
  } else if (p.realPipeline) {
    wrap.append(h('div', { class: 'mt' }, panel({
      title: uiText('同步链路'), sub: uiText('云效 Flow → 黑灯产线'),
      body: [integrationSteps(
        uiText('云效标准版实例以 PAT（x-yunxiao-token）调用 /oapi/v1/flow/pipelines 同步列表'),
        uiText('运行记录走 GET /oapi/v1/flow/pipelines/{id}/runs（最新在前）'),
        uiText('触发运行走 POST /oapi/v1/flow/pipelines/{id}/runs（创建新运行，返回 pipelineRunId）'),
      )] })));
  } else {
    const triggerUrl = uiText("{0}/build?token=<远程触发token>", (p.realJob && p.realJob.url ? p.realJob.url.replace(/\/+$/, '') : ''));
    wrap.append(h('div', { class: 'mt' }, panel({
      title: uiText('触发集成'), sub: uiText('GitLab → Jenkins → 黑灯产线'),
      body: [h('pre', { class: 'code' }, [
        uiText('# 1. GitLab push 经 Webhook 远程触发（GitLab 侧已配置）'),
        'curl -X POST -u admin:<API-Token> "' + triggerUrl + '"',
        '',
        uiText('# 2. 平台 BFF 每 20s 轮询构建状态并写入 event_log'),
        uiText('# 3. 生产形态：平台具公网入口后改由 POST /api/webhooks/jenkins 推送（验签 X-Jenkins-Token）'),
      ].join('\n'))] })));
  }
  /* REQ-2026-1550（设计 §4.2）：失败日志两阶段渲染——不 await 日志请求，运行记录与整页照常返回；
     setTimeout(0) 保证 render() 的 paint（Promise 微任务）先把 wrap 挂载进 DOM，再发起拉取与原位填充；
     代际守卫在 fillPipeLog 内执行（序号 + 元素存在双条件） */
  if (wantRunLog) {
    const logPipelineId = p.realPipeline.pipelineId;
    const logRunNo = logTargetRun.no;
    const logInst = p.inst || cicdInst();
    setTimeout(() => { fillPipeLog(pipeLogGen, logPipelineId, logRunNo, logInst); }, 0);
  }
  return wrap;
};

/* ==================== REQ-2026-1550：失败运行日志渲染（设计 §4.2/§4.3/§4.4） ==================== */

/* 错误行高亮模式（契约冻结：宁宽勿漏，仅着色不改文本） */
const PIPE_LOG_ERR_RE = /error|failed|exception|fatal|错误|失败/i;

/* #pipe-log 异步填充：只更新 #pipe-log 子树，绝不置 runsError、绝不触碰运行记录 panel 与 E1/E2 判定。
   写 DOM 前双守卫：① 代际序号仍为当前视图（防过期写入）② #pipe-log 仍在文档中（防已导航离开） */
async function fillPipeLog(gen, pipelineId, runNo, inst) {
  const guard = () => gen === pipeLogSeq ? document.getElementById('pipe-log') : null;
  let el = guard();
  if (!el) return;
  removePipeLogSearch();   // REQ-2026-1621：重入（含 L1 重试）先重置查找状态，加载态不残留工具条
  el.replaceChildren(h('div', null, h('span', { class: 't' }, uiText("正在拉取运行 #{0} 的失败日志…", runNo))));
  let dto;
  try {
    dto = await API.getFlowPipelineRunLog(pipelineId, runNo, inst);
  } catch (e) {
    el = guard();
    if (!el) return;
    /* L1 拉取失败（冻结文案）：诚实提示 + 云效控制台引导；重试仅重发日志请求原位更新，不整页 render */
    el.replaceChildren(
      h('div', null, h('span', { class: 'err' }, uiText("失败日志拉取失败：{0}。运行记录不受影响；完整日志请前往云效控制台查看。", e.message))),
      h('div', { style: 'margin-top:8px' },
        h('button', { class: 'btn', onclick: () => fillPipeLog(gen, pipelineId, runNo, inst) }, uiText('重试'))));
    return;
  }
  el = guard();
  if (!el) return;
  renderPipeLog(el, dto, runNo, gen);
}

/* REQ-2026-1621：移除查找工具条并恢复日志区默认上边距。
   切换运行/离开页面随视图重建自然卸载；L1 重试、降级态与加载态经此重置，绝不残留旧关键字/命中/高亮 */
function removePipeLogSearch() {
  const bar = document.getElementById('pipe-log-search');
  if (bar) bar.remove();
  const log = document.getElementById('pipe-log');
  if (log) log.style.marginTop = '16px';
}

/* 成功/降级渲染（设计 §4.3/§4.4）：日志文本一律经 h() 文本节点插入，禁止 innerHTML 拼接（防 XSS/布局注入） */
function renderPipeLog(el, dto, runNo, gen) {
  removePipeLogSearch();   // REQ-2026-1621：任何非成功态（L1/L2 降级）均不呈现查找工具条
  /* L2 诚实降级（200 + degraded 标记，与传输/上游失败 L1 严格区分；文案冻结逐字） */
  if (dto.degraded === 'no-failed-job') {
    el.replaceChildren(h('div', null, h('span', { class: 't' }, uiText('未定位到该运行的失败任务日志（运行失败但无失败任务明细），请前往云效控制台查看。'))));
    return;
  }
  if (dto.degraded === 'empty-log' || !dto.log) {
    el.replaceChildren(h('div', null, h('span', { class: 't' }, uiText('该运行的失败日志为空（可能已被清理），请前往云效控制台查看。'))));
    return;
  }
  /* 信息行：运行号 + 失败任务名（多失败任务如实提示展示首个）+ 拉取时间本地化短时间（文案冻结逐字） */
  let info = uiText("运行 #{0} · 失败任务：{1}", runNo, (dto.job ? dto.job.name : '—'));
  if (dto.failedJobCount > 1) info += uiText("（共 {0} 个失败任务，展示首个）", dto.failedJobCount);
  const ft = new Date(dto.fetchedAt);
  info += uiText(" · 拉取于 {0}", (isNaN(ft.getTime()) ? String(dto.fetchedAt) : ft.toLocaleTimeString(HDLocale.tag, { hour12: false })));
  const infoNode = h('div', null, h('span', { class: 't' }, info));
  /* 截断/上游提示（条件渲染，诚实告知片段边界；文案冻结逐字）。信息行与提示不属于日志正文，不参与查找 */
  const tailNodes = [];
  if (dto.truncated) tailNodes.push(h('div', null, h('span', { class: 't' }, uiText('（日志过长，仅展示尾部 ≤200 行 / 16KB 片段）'))));
  if (dto.upstreamMore) tailNodes.push(h('div', null, h('span', { class: 't' }, uiText('（上游仍有更新日志未拉取，完整日志请前往云效控制台查看）'))));

  /* 日志正文行（仅当前已加载尾部片段 ≤200 行/16KB；查找不触发任何全量拉取或新后端请求） */
  const lines = String(dto.log).split('\n');

  /* ===== REQ-2026-1621：已加载日志内关键字查找（纯前端，零新后端请求） =====
     不区分大小写字面匹配，含同一行多处命中；命中一律经 h() 文本节点 + <mark> 插入，禁用 innerHTML。
     查找状态随视图代际（gen）守卫：切换运行/离开页面/降级/L1 重试均重置，旧命中不残留。 */
  let hits = [];                 // [{line, start, end, idx}]，idx 为全局命中下标（0 基）
  let hitsByLine = new Map();    // 行号 → 该行命中列表（含同一行多处）
  let cur = -1;                  // 当前命中下标，-1 = 无命中

  function computeHits(kw) {
    hits = []; hitsByLine = new Map();
    if (!kw) return;
    // 字面匹配：转义正则元字符后以 gi 标志执行（不区分大小写）；关键字含 HTML 也仅作纯文本搜索
    const re = new RegExp(kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    lines.forEach((line, li) => {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line)) !== null) {
        const ht = { line: li, start: m.index, end: m.index + m[0].length, idx: hits.length };
        hits.push(ht);
        if (!hitsByLine.has(li)) hitsByLine.set(li, []);
        hitsByLine.get(li).push(ht);
        if (m.index === re.lastIndex) re.lastIndex++;   // 零宽防御（关键字非空，正常不触发）
      }
    });
  }

  /* 单行渲染：保留既有 span.err 着色与空行换行占位；命中段以 <mark> 文本节点包裹，当前命中附加 .cur */
  function lineNode(li) {
    const line = lines[li];
    const isErr = PIPE_LOG_ERR_RE.test(line);
    const lh = hitsByLine.get(li);
    if (!lh || !lh.length) {
      return h('div', null, isErr ? h('span', { class: 'err' }, line) : (line || '\n'));
    }
    const parts = [];
    let pos = 0;
    lh.forEach(ht => {
      if (ht.start > pos) parts.push(line.slice(pos, ht.start));
      parts.push(h('mark', { class: 'pipe-hit' + (ht.idx === cur ? ' cur' : ''), 'data-hit': ht.idx },
        line.slice(ht.start, ht.end)));
      pos = ht.end;
    });
    if (pos < line.length) parts.push(line.slice(pos));
    return h('div', null, isErr ? h('span', { class: 'err' }, ...parts) : parts);
  }

  function renderBody() {
    const kids = [infoNode];
    for (let li = 0; li < lines.length; li++) kids.push(lineNode(li));
    el.replaceChildren(...kids, ...tailNodes);
  }

  /* 仅滚动日志容器使被命中行进入可视区，绝不滚动整页（手动调 scrollTop，不用 scrollIntoView 以免带动祖先） */
  function scrollToHit(idx) {
    const mark = el.querySelector('mark.pipe-hit[data-hit="' + idx + '"]');
    if (!mark) return;
    const mr = mark.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (mr.top >= er.top + 2 && mr.bottom <= er.bottom - 2) return;   // 已在可视区，无需滚动
    el.scrollTop += (mr.top - er.top) - (el.clientHeight - mr.height) / 2;
  }

  const countEl = h('span', { class: 'pipe-log-search-count', 'aria-live': 'polite' });
  const input = h('input', { type: 'text', class: 'ti pipe-log-search-input',
    placeholder: uiText('在已加载日志内查找（不区分大小写）'), 'aria-label': uiText('在已加载日志内查找关键字') });
  const prevBtn = h('button', { class: 'btn sm', type: 'button', 'data-nav': 'prev', title: uiText('上一个命中') }, uiText('上一个'));
  const nextBtn = h('button', { class: 'btn sm', type: 'button', 'data-nav': 'next', title: uiText('下一个命中') }, uiText('下一个'));
  const clearBtn = h('button', { class: 'btn sm ghost', type: 'button', 'data-act': 'clear', title: uiText('清除关键字') }, uiText('清除'));

  function updateCount() {
    const kw = input.value;
    if (!kw) { countEl.textContent = ''; prevBtn.disabled = true; nextBtn.disabled = true; return; }
    if (!hits.length) { countEl.textContent = uiText('命中 0 处'); prevBtn.disabled = true; nextBtn.disabled = true; return; }
    countEl.textContent = uiText("命中 {0} 处 · {1}/{2}", hits.length, (cur + 1), hits.length);
    prevBtn.disabled = false; nextBtn.disabled = false;
  }

  // 代际 + 元素双守卫：视图已切换/离开时旧工具条回调一律作废（与 pipeLogSeq 语义一致）
  const alive = () => gen === pipeLogSeq && document.getElementById('pipe-log') === el;

  function onKeyword() {
    if (!alive()) return;
    computeHits(input.value);
    cur = hits.length ? 0 : -1;
    renderBody();
    updateCount();
    if (hits.length) scrollToHit(cur);
    else if (!input.value) el.scrollTop = el.scrollHeight;   // 清空关键字恢复无高亮原态（自动滚底）
  }

  function step(d) {
    if (!alive() || !hits.length) return;
    cur = (cur + d + hits.length) % hits.length;   // 循环：首个「上一个」→末个；末个「下一个」→首个
    renderBody();
    updateCount();
    scrollToHit(cur);
  }

  input.addEventListener('input', onKeyword);
  prevBtn.addEventListener('click', () => step(-1));
  nextBtn.addEventListener('click', () => step(1));
  clearBtn.addEventListener('click', () => { input.value = ''; onKeyword(); input.focus(); });

  const bar = h('div', { id: 'pipe-log-search', class: 'pipe-log-search' },
    icon('search', 14), input, countEl, prevBtn, nextBtn, clearBtn);

  renderBody();
  updateCount();
  el.before(bar);              // 工具条置于日志容器之上（同属阶段视图 panel body）
  el.style.marginTop = '0';    // 有工具条时由工具条 margin 承接间距
  /* 自动滚至底部（错误通常在尾部）；用户可区内回滚，区内滚动不撑破布局（.log.sm 固定高 + overflow-y:auto） */
  el.scrollTop = el.scrollHeight;
}

/* ==================== REQ-2026-1528：构建/部署工位视角（共用页面双模式） ====================
   契约 docs/design/2026-12-15-req-2026-1528-cicd-run-locate-and-station-views.md §5.5：
   build=今日全部运行（status=all）；deploy=今日成功运行（status=success）+ 环境版本核验入口。
   数据源 GET /api/stats/runs——与首页工位数字同源（同项目 cicd 绑定 refKey 集合、同 (流水线,运行号)
   去重键、同浏览器本地自然日 since）；部署视角绝不显示「已上线」：流水线成功 ≠ 实际部署成功，
   版本核验为人工对照入口（env-versions 提供参照，运行↔版本无自动关联）。 */
Views.cicdStation = async function (pid, mode) {
  mode = mode === 'deploy' ? 'deploy' : 'build';
  // 直达深链可能先于项目列表加载：补拉一次兜底（与首页 refreshRemoteState 同语义）
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  // 进入项目上下文：与 projectDetail 逐字同款（列表与侧栏项目切换器同步）
  if (state.projectId !== proj.id) {
    state.projectId = proj.id;
    localStorage.setItem('hd-project', String(proj.id));
    buildProjSwitch();
    buildSidebar();
  }

  // 「今日」=浏览器本地自然日 00:00 ISO 显式传 since（与首页/overview 逐字同口径，REQ-2026-1010 约定不变）
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const since = dayStart.toISOString();
  const isBuild = mode === 'build';
  let data = null, dataErr = null;
  try { data = await API.getStatsRuns(proj.id, since, isBuild ? 'all' : 'success'); }
  catch (e) { dataErr = e.message; }

  const wrap = h('div', null);
  wrap.append(pageHead({
    crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + proj.id }, { label: uiText('流水线'), path: '/projects/' + proj.id + '/cicd' }],
    title: isBuild ? uiText('构建视角') : uiText('部署视角'),
    sub: isBuild
      ? uiText('查看首页「构建」统计中的全部运行，包括进行中和失败的构建。')
      : uiText('首页「部署」统计今日运行成功的次数。请对照环境版本和运行记录，确认哪些版本已上线。'),
    actions: [SegControl({
      ariaLabel: uiText('工位视角'),
      options: [
        { value: 'build', label: uiText('构建 · 今日全部'), title: uiText('今日全部运行（全状态）') },
        { value: 'deploy', label: uiText('部署 · 今日成功'), title: uiText('今日成功运行 + 环境版本核验') },
      ],
      active: mode,
      onChange: v => { if (v !== mode) navigate('/projects/' + proj.id + '/cicd/' + v); },
    })],
  }));

  // KPI 行：total + refKeyCount + 口径 hint（与首页工位数字同源可回查）
  if (!dataErr) {
    const total = Number(data.total) || 0;
    const refKeyCount = Number(data.refKeyCount) || 0;
    wrap.append(h('div', { class: 'kpis', style: 'grid-template-columns:repeat(2,1fr)' },
      h('div', { class: 'kpi' }, h('div', { class: 'lbl' }, h('span', null, isBuild ? uiText('今日构建（次）') : uiText('今日成功（次）'))), h('div', { class: 'num' }, String(total))),
      h('div', { class: 'kpi' }, h('div', { class: 'lbl' }, h('span', null, uiText('流水线（条）'))), h('div', { class: 'num' }, String(refKeyCount)))));
    wrap.append(h('div', { class: 'hint', style: 'margin:-10px 0 16px' },
      uiText('从本地时间今天零点起统计，同一流水线的相同运行号只计一次。')));
  }

  // 运行清单（两模式共用列）；端点失败 → ErrorState + 重试；空态两模式文案互异
  const runRows = ((data && data.runs) || []).map(r => Object.assign({}, r, {
    resourceId: r.source === 'flow' ? 'flow-' + r.pipelineId : r.job,
  }));
  const canLocate = r => r.resourceId != null && r.buildNo != null;
  const locate = r => navigate('/cicd/' + r.resourceId + '/run/' + r.buildNo);
  wrap.append(panel({
    title: isBuild ? uiText('今日构建运行') : uiText('今日成功运行'),
    class: 'station-runs-table record-list',
    sub: isBuild ? '' : uiText('成功运行 ≠ 已上线'),
    actions: [h('span', { class: 'dim', style: 'font-size:12px' }, dataErr ? uiText('加载失败') : uiText("共 {0} 条 · 最新在前", runRows.length))],
    flush: true,
    body: [dataErr
      ? ErrorState({ detail: dataErr, onRetry: () => render() })
      : table({
          cols: [{ label: uiText('流水线') }, { label: uiText('运行号'), w: '90px', cls: 'mono' }, { label: uiText('状态'), w: '100px' }, { label: uiText('时间'), w: '130px' }, { label: uiText('耗时'), w: '110px' }, { label: '', w: '110px' }],
          rows: runRows,
          empty: isBuild ? uiText('今日暂无构建运行') : uiText('今日暂无成功运行'),
          render: r => {
            const rs = RUN_STATUS[r.status] || RUN_STATUS.idle;
            return [
              h('div', null,
                h('div', { class: 'cell-main mono' }, r.pipelineName || r.resourceId || r.refKey),
                h('div', { class: 'cell-sub' }, r.refKey)),
              h('span', { class: 'cell-main mono' }, r.buildNo != null ? '#' + r.buildNo : '—'),
              h('span', { style: 'display:inline-flex;gap:7px;align-items:center' },
                dot(rs.dot.split(' ')[0], rs.dot.includes('pulse')), rs.label),
              h('span', { class: 'num' }, r.occurredAt ? fmtEvtTime(r.occurredAt) : '—'),
              h('span', { class: 'num' }, r.durationMs ? fmtDur(r.durationMs) : '—'),
              canLocate(r)
                ? h('button', { class: 'btn sm', onclick: e => { e.stopPropagation(); locate(r); } }, uiText('运行详情'))
                : h('span', { class: 'dim' }, '—'),
            ];
          },
          onRow: r => { if (canLocate(r)) locate(r); },
        })],
  }));

  // 部署模式叠加：环境版本核验 panel（独立异步，不阻塞运行清单；端点失败 → panel 级 ErrorState + 重试）
  if (!isBuild) {
    const envBody = h('div', null);
    wrap.append(h('div', { class: 'mt' }, panel({
      title: uiText('环境版本核验'),
      sub: uiText('环境=服务部署环境（/version 同源，推断口径），非单条运行的部署目标；运行↔版本无自动关联，需人工对照。'),
      body: [envBody],
    })));
    const loadEnv = () => {
      envBody.innerHTML = '';
      envBody.append(Loading(uiText('正在拉取环境版本…')));
      API.getEnvVersions().then(res => {
        envBody.innerHTML = '';
        envBody.append(stationEnvRow(uiText('自身环境'), res.self, null));
        const peer = res.peer || {};
        envBody.append(stationEnvRow(uiText('对端环境'), peer.reachable ? peer.version : null, peer));
      }).catch(e => {
        envBody.innerHTML = '';
        envBody.append(ErrorState({ detail: e.message, onRetry: loadEnv }));
      });
    };
    loadEnv();
    // REQ-2026-1685：发布一致性 panel（环境版本核验之后叠加；独立异步＋条件轮询，既有 panel 零改动）
    wrap.append(h('div', { class: 'mt' }, releaseConsistencyPanel(proj.id)));
    // REQ-2026-1780 v2：Paw 环境实测核验 panel（仅 Paw 启用才渲染；未启用/404/门禁失败整节隐藏，
    // 与升级前逐字一致；host 自带 display:none 安全缺省，隐藏时零布局占位）
    wrap.append(pawEnvVerifyPanel(proj.id));
  }
  return wrap;
};

/* 环境版本行（REQ-2026-1528 设计 §5.5）：v=版本对象（null=不可达/未知）；peer=对端包络（不可达时提供
   env 名与中文原因）。环境/地域复用 app.js CONN_ENV_LABELS/CONN_REGION_LABELS 映射，未知一律兜底不猜测 */
function stationEnvRow(label, v, peer) {
  const envRaw = v ? v.env : (peer && peer.env);
  const envLabel = CONN_ENV_LABELS[envRaw] || uiText('未知环境');
  const row = h('div', { style: 'display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:9px 0;border-bottom:1px solid var(--border)' },
    h('span', { style: 'width:72px;color:var(--ink-2);font-size:12.5px' }, label),
    badge(envLabel, v ? 'cyan' : 'gray'));
  if (!v) {
    row.append(h('span', { class: 'hint' }, peer
      ? uiText("对端环境不可达（{0}）", (peer.detail || uiText('未知原因')))
      : uiText('版本未知')));
    return row;
  }
  const ver = v.version && v.version !== 'unknown' ? 'v' + v.version : uiText('版本未知');
  row.append(h('span', { class: 'mono', style: 'font-size:12.5px' }, ver));
  if (v.commitSha && v.commitSha !== 'unknown') row.append(copyChip(String(v.commitSha).slice(0, 7)));
  row.append(h('span', { class: 'dim', style: 'font-size:12px' }, CONN_REGION_LABELS[v.region] || uiText('未知地域')));
  return row;
}

/* ==================== REQ-2026-1685：发布一致性 panel（部署工位叠加） ====================
   契约 docs/design/2026-12-21-req-2026-1685-release-consistency.md §3/§5：
   按仓库比对目标提交（main HEAD）× 最近成功运行制品提交 × 集成/验证环境实际 commitSha；
   祖先判定经云效提交比较，不可判一律「未知」——200 降级包络是正常态，不是错误态。
   只读核验，不触发任何运行。刷新/轮询沿用 kbSyncPanel 范式：host.isConnected 守卫＋
   busyAction 防重复提交＋定时器先清后续（防旧回调抢焦点/泄漏）。 */

/** grade 枚举 → 中文徽标（枚举 token 英文为代码惯例，展示一律中文，§5.2 同色映射） */
const RC_GRADE_META = {
  consistent: { label: uiText('一致'), tone: 'green' },
  behind: { label: uiText('滞后'), tone: 'amber' },
  diverged: { label: uiText('回滚或分叉'), tone: 'red' },
  unknown: { label: uiText('未知'), tone: 'gray' },
};
const rcGradeMeta = g => RC_GRADE_META[g] || RC_GRADE_META.unknown;

/** 带 12px 中文前缀的短码 chip 组（title 承载全量 SHA 与上下文；copyChip 复制行为不变） */
function rcShaGroup(label, sha, title) {
  const g = h('span', { style: 'display:inline-flex;align-items:center;gap:5px' },
    h('span', { style: 'font-size:12px;color:var(--ink-3)' }, label));
  if (sha) {
    const chip = copyChip(String(sha).slice(0, 7));
    if (title) { chip.title = uiText("{0}（点击复制）", title); chip.setAttribute('aria-label', uiText("{0}，点击复制", title)); }
    g.append(chip);
  } else {
    g.append(h('span', { class: 'dim', title: title || null }, '—'));
  }
  return g;
}

/** 发布一致性 panel：挂载即 load()；仅上次成功且 host.isConnected && !document.hidden 时 60s 静默续约；
 *  手动刷新 refresh='1' 绕缓存（在途 aria-disabled 保焦点，kbSyncPanel 同范式）；失败保留旧行＋中文 toast */
function releaseConsistencyPanel(projectId) {
  const body = h('div', null);
  let timer = null;
  let busyAction = false;   // 刷新在途防重复提交（重绘后的新按钮同样受此守卫）
  let lastOk = false;       // 仅上次加载成功才续约轮询（失败态不轮询，等手动重试）
  let lastData = null;      // 刷新失败保留旧行

  const refreshBtn = h('button', {
    class: 'btn sm ghost',
    'aria-label': uiText('立即刷新发布一致性（绕过服务端缓存）'),
    onclick: () => { if (refreshBtn.getAttribute('aria-disabled') !== 'true') load('1', false); },
  }, icon('hd-refresh', 16), uiText('刷新'));

  const host = h('div', null, panel({
    title: uiText('发布一致性'),
    sub: uiText('按仓库比对目标提交（main HEAD）× 最近成功运行制品提交 × 集成/验证环境实际 commitSha；祖先判定经云效提交比较，不可判一律「未知」。只读核验，不触发任何运行。'),
    actions: [refreshBtn],
    body: [body],
  }));

  function clearTimer() { if (timer) { clearTimeout(timer); timer = null; } }

  /** 条件轮询（§5.4）：成功才续约；脱离文档即停；页面隐藏时本轮不拉取仅续约（不产生重复定时器） */
  function schedulePoll() {
    clearTimer();
    if (!lastOk) return;
    timer = setTimeout(() => {
      timer = null;
      if (!host.isConnected) return;
      if (document.hidden) { schedulePoll(); return; }
      load(null, true);
    }, 60000);
  }

  async function load(refresh, silent) {
    if (busyAction) { if (silent) schedulePoll(); return; }
    busyAction = true;
    clearTimer();
    // 重绘前记录焦点标识（行按钮带 data-rc-focus），重绘后原位恢复（§5.5 焦点不丢失）
    const active = document.activeElement;
    const focusKey = active && host.contains(active) ? active.getAttribute('data-rc-focus') : null;
    if (!lastData) {
      body.innerHTML = '';
      body.append(Loading(uiText('正在核验发布一致性…')));
    } else if (!silent) {
      refreshBtn.setAttribute('aria-disabled', 'true');
      refreshBtn.replaceChildren(spinner(), uiText('刷新中…'));
    }
    let res = null, err = null;
    try { res = await API.getReleaseConsistency(projectId, refresh || undefined); }
    catch (e) { err = e; }
    busyAction = false;
    refreshBtn.removeAttribute('aria-disabled');
    refreshBtn.replaceChildren(icon('hd-refresh', 16), uiText('刷新'));
    if (!host.isConnected) return;   // 视图已切换：停渲染停轮询（kbSyncPanel:636-641 同构）
    if (err) {
      lastOk = false;
      if (lastData) {
        // 刷新失败：保留旧行；手动刷新给中文 toast，静默轮询不打扰（停轮询等手动重试）
        if (!silent) toast(uiText("刷新发布一致性失败：{0}", err.message), 'red');
        return;
      }
      body.innerHTML = '';
      const detail = err.status === 401 ? uiText('未登录或登录已过期，请重新登录')
        : err.status === 403 ? (err.message || uiText('你没有访问该项目的权限'))
        : err.message;
      body.append(ErrorState({ detail, onRetry: () => load(null, false) }));
      return;
    }
    lastData = res;
    lastOk = true;
    renderRows(res);
    if (focusKey) {
      const el = host.querySelector('[data-rc-focus="' + focusKey + '"]');
      if (el) el.focus();
    }
    schedulePoll();
  }

  function renderRows(res) {
    body.innerHTML = '';
    const repos = res.repos || [];
    if (!repos.length) {
      body.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, res.note || uiText('项目未绑定代码仓库')));
      return;
    }
    if (res.note) {
      body.append(h('div', { style: 'font-size:12.5px;color:var(--amber);margin-bottom:6px;word-break:break-all' }, res.note));
    }
    repos.forEach(r => body.append(rcRepoRow(r, res)));
  }

  load(null, false);
  return host;
}

/** 单仓库一致性行（§5.2）：行 1 仓库徽标＋判级徽标＋四方短码；行 2 中文原因（异常/未知时）；
 *  行 3 服务端采样时间＋排查入口。异常行整行可点击（优先运行详情，无运行号回落仓库页），
 *  行内按钮 stopPropagation 且为键盘等价入口（行点击仅为增强）。 */
function rcRepoRow(r, res) {
  const meta = rcGradeMeta(r.grade);
  const abnormal = r.grade !== 'consistent';
  const art = r.artifact || {};
  const envsTop = res.environments || {};
  const envs = r.envs || {};
  const runOk = art.pipelineRunId != null && art.pipelineId != null;
  const goRun = () => navigate('/cicd/flow-' + art.pipelineId + '/run/' + art.pipelineRunId);
  const goRepo = () => navigate('/repos/' + r.repoId);

  const row = h('div', {
    style: 'padding:9px 0;border-bottom:1px solid var(--border)' + (abnormal ? ';cursor:pointer' : ''),
    title: abnormal ? (runOk ? uiText('点击排查：直达最近成功运行详情') : uiText('点击排查：前往仓库页')) : null,
    onclick: abnormal ? () => { if (runOk) goRun(); else goRepo(); } : null,
  });

  // 行 1：仓库名徽标（ellipsis 防溢出）＋判级徽标＋「目标/制品/集成/验证」四方短码
  const line1 = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px' },
    h('span', { class: 'bdg t-gray', title: r.provider + ' · ' + r.repoId, style: 'max-width:100%' },
      h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, r.name)),
    badge(meta.label, meta.tone));

  // 目标：source='indexed' → dim 注「索引兜底」（title 承载降级原因）；null → dim「—」
  const tgt = r.target || {};
  const tgtGroup = rcShaGroup(uiText('目标'), tgt.commitSha,
    tgt.commitSha ? uiText("目标提交（{0} HEAD）：{1}", (tgt.branch || 'main'), tgt.commitSha) : (tgt.reason || uiText('目标提交不可得')));
  if (tgt.source === 'indexed') {
    tgtGroup.append(h('span', { class: 'dim', style: 'font-size:12px', title: tgt.reason || uiText('实时获取失败，引用最近索引提交（可能滞后）') }, uiText('索引兜底')));
  }
  line1.append(tgtGroup);

  // 制品：ok=短码 chip；no-success-run=琥珀「无成功运行」；no-pipeline=dim「未绑定流水线」；unknown=灰「未知」
  const artGroup = h('span', { style: 'display:inline-flex;align-items:center;gap:5px' },
    h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText('制品')));
  if (art.status === 'ok' && art.commitSha) {
    const chip = copyChip(String(art.commitSha).slice(0, 7));
    const ctx = uiText("制品提交：{0} · {1}{2}", art.commitSha, (art.pipelineName || uiText('流水线')), (art.pipelineRunId != null ? ' #' + art.pipelineRunId : ''));
    chip.title = uiText("{0}（点击复制）", ctx);
    chip.setAttribute('aria-label', uiText("{0}，点击复制", ctx));
    artGroup.append(chip);
  } else if (art.status === 'no-success-run') {
    artGroup.append(h('span', { style: 'color:var(--amber)', title: art.reason || uiText('最近运行记录中无成功运行') }, uiText('无成功运行')));
  } else if (art.status === 'no-pipeline') {
    artGroup.append(h('span', { class: 'dim', title: art.reason || uiText('项目未绑定流水线') }, uiText('未绑定流水线')));
  } else {
    const b = badge(uiText('未知'), 'gray');
    if (art.reason) b.title = art.reason;
    artGroup.append(b);
  }
  line1.append(artGroup);

  // 集成/验证：环境 commitSha 短码（顶层 environments）＋迷你判级徽标（repo.envs 同色映射）
  for (const [key, label] of [['integration', uiText('集成')], ['verification', uiText('验证')]]) {
    const envInfo = envsTop[key] || {};
    const envJudge = envs[key] || {};
    const jm = rcGradeMeta(envJudge.grade);
    const envTitle = envInfo.commitSha
      ? uiText("{0}环境实际提交：{1}", label, envInfo.commitSha)
      : (envInfo.detail || envJudge.reason || uiText("{0}环境提交不可得", label));
    const g = rcShaGroup(label, envInfo.reachable === false ? null : envInfo.commitSha, envTitle);
    const mini = badge(jm.label, jm.tone);
    mini.style.fontSize = '11px';
    if (envJudge.reason) mini.title = envJudge.reason;
    g.append(mini);
    line1.append(g);
  }
  row.append(line1);

  // 行 2：中文原因（行 grade 异常或任一环境 unknown 时；多环境异常逐条展示，环境名前缀，去重行级原因）
  const envUnknown = ['integration', 'verification'].some(k => (envs[k] || {}).grade === 'unknown');
  if (abnormal || envUnknown) {
    const reasons = [];
    const seen = new Set();
    const pushReason = (text, tone) => { if (text && !seen.has(text)) { seen.add(text); reasons.push({ text, tone }); } };
    if (r.reason) pushReason(r.reason, meta.tone);
    for (const [key, label] of [['integration', uiText('集成环境')], ['verification', uiText('验证环境')]]) {
      const e = envs[key];
      if (e && e.grade !== 'consistent' && e.reason) {
        // 行级 reason 常已含环境名前缀；逐环境原因补前缀后按全文去重，避免同文重复两行
        pushReason(label + '：' + e.reason, rcGradeMeta(e.grade).tone);
      }
    }
    for (const it of reasons) {
      const color = it.tone === 'red' ? 'var(--red)' : it.tone === 'amber' ? 'var(--amber)' : null;
      row.append(h('div', {
        class: color ? null : 'dim',
        style: 'margin-top:6px;font-size:12.5px;word-break:break-all' + (color ? ';color:' + color : ''),
      }, it.text));
    }
  }

  // 行 3：服务端采样时间＋排查入口（运行详情仅在有运行号时显示；按钮 stopPropagation，键盘等价可达）
  const line3 = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:6px' },
    h('span', { class: 'dim', style: 'font-size:12px', title: res.sampledAt || '' },
      uiText("服务端采样 {0}", fmtEvtTime(res.sampledAt))),
    h('span', { style: 'flex:1' }),
    runOk ? h('button', {
      class: 'btn sm', 'data-rc-focus': 'run-' + r.repoId,
      onclick: e => { e.stopPropagation(); goRun(); },
    }, uiText('运行详情')) : null,
    h('button', {
      class: 'btn sm ghost', 'data-rc-focus': 'repo-' + r.repoId,
      onclick: e => { e.stopPropagation(); goRepo(); },
    }, uiText('仓库')));
  row.append(line3);
  return row;
}

/* ==================== REQ-2026-1780 v2：Paw 环境实测核验 panel（部署工位叠加） ====================
   统一 Spec v2（spec-v2-9b00265e…）AC1/AC2 前端展示部分；设计 docs/design/2026-12-28-req-2026-1780-v2-paw-verify-fe.md §2。
   门禁（AC7）：getPawReleaseConfig 读 Paw 启用状态，enabled 严格 true 才渲染；404/未启用/门禁失败整节隐藏不渲染，
   未启用路径与升级前逐字一致。数据复用既有 1685 release-consistency（不重复实现比较逻辑）：
   双环境 /version 实测 SHA、制品 run（显式标注「项目最近成功 run · 非本单实测」）、当前 main（参照）、
   服务端包含性判级；证据不全显式「待核实」，不拿申请值/最新成功 run/当前 HEAD 冒充实测；
   behind（主线前移）仅信息性说明，无复跑 CTA；digest 缺失 → 未提供·待核实（BE v2 提供即留存）。
   手动刷新绕缓存；失败区域错误态（服务端脱敏 detail）+重试；不新增轮询；host 脱离即停。 */

/** v2 包含性判级中文徽标（服务端 grade 透传；未知 token → 待核实，不虚构） */
const PAW_V2_GRADE_META = {
  consistent: { label: uiText('一致'), tone: 'green' },
  behind: { label: uiText('主线已前移'), tone: 'amber' },
  diverged: { label: uiText('回滚或分叉'), tone: 'red' },
  unknown: { label: uiText('待核实'), tone: 'gray' },
};
const pawV2GradeMeta = g => PAW_V2_GRADE_META[g] || { label: uiText('待核实'), tone: 'gray' };

function pawEnvVerifyPanel(projectId) {
  const body = h('div', null);
  const host = h('div', null);
  host.style.display = 'none';   // AC7 安全缺省：启用确认前零可见内容
  let enabled = false;
  let busy = false;
  let lastData = null;

  const refreshBtn = h('button', {
    class: 'btn sm ghost',
    'aria-label': uiText('立即刷新 Paw 环境实测核验（绕过服务端缓存）'),
    onclick: () => { if (enabled && refreshBtn.getAttribute('aria-disabled') !== 'true') loadData(true); },
  }, icon('hd-refresh', 16), uiText('刷新'));

  host.append(panel({
    title: uiText('Paw 环境实测核验（v2）'),
    sub: uiText('按环境关联展示 /version 实测 SHA、制品 run 与包含性判级（服务端判定，复用 1685 口径）；申请值/最新成功 run/当前 HEAD 均不冒充实测，证据不全显式「待核实」；主线前移不要求复跑已验证环境。只读观测，不触发任何运行。'),
    actions: [refreshBtn],
    body: [body],
  }));

  function hidePanel() {
    enabled = false;
    lastData = null;
    host.style.display = 'none';
    host.className = '';
    body.innerHTML = '';
  }

  /** 门禁：Paw 启用严格布尔才渲染；404/未启用/失败 → 隐藏（AC7）。契约对齐面见 api.js getPawReleaseConfig。 */
  async function loadGate() {
    let res = null;
    try { res = await API.getPawReleaseConfig(projectId); }
    catch (e) { hidePanel(); return; }
    if (!host.isConnected) return;
    const en = (res && res.config && res.config.enabled === true) || (res && res.enabled === true);
    if (!en) { hidePanel(); return; }
    enabled = true;
    host.style.display = '';
    host.className = 'mt';
    await loadData(false);
  }

  async function loadData(refresh) {
    if (!enabled || busy) return;
    busy = true;
    if (lastData) {
      refreshBtn.setAttribute('aria-disabled', 'true');
      refreshBtn.replaceChildren(spinner(), uiText('刷新中…'));
    } else {
      body.innerHTML = '';
      body.append(Loading(uiText('正在核验环境实测版本…')));
    }
    let res = null, err = null;
    try { res = await API.getReleaseConsistency(projectId, refresh ? '1' : undefined); }
    catch (e) { err = e; }
    busy = false;
    refreshBtn.removeAttribute('aria-disabled');
    refreshBtn.replaceChildren(icon('hd-refresh', 16), uiText('刷新'));
    if (!host.isConnected || !enabled) return;
    if (err || !res) {
      const detail = err && err.status === 401 ? uiText('未登录或登录已过期，请重新登录')
        : err && err.status === 403 ? (err.message || uiText('你没有访问该项目的权限'))
        : (err && err.message) || uiText('核验失败');
      body.innerHTML = '';
      body.append(ErrorState({ title: uiText('环境实测核验失败'), detail, onRetry: () => loadData(false) }));
      return;
    }
    lastData = res;
    renderRows(res);
  }

  function renderRows(res) {
    body.innerHTML = '';
    if (res.note) body.append(h('div', { style: 'font-size:12.5px;color:var(--ink-2);margin-bottom:6px;word-break:break-all' }, String(res.note)));
    const repos = Array.isArray(res.repos) ? res.repos : [];
    if (!repos.length) {
      body.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('项目未绑定代码仓库，无环境实测核验对象')));
      return;
    }
    repos.forEach(r => {
      const row = h('div', { style: 'padding:9px 0;border-bottom:1px solid var(--border)' });
      const grade = pawV2GradeMeta(r.grade);
      const gradeBadge = badge(grade.label, grade.tone);
      if (r.reason) gradeBadge.title = String(r.reason);
      row.append(h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px' },
        badge(String(r.name || r.repoId || '—'), 'gray'), gradeBadge));
      // 双环境 /version 实测（environments 槽位；缺失 → 待核实）
      const envs = res.environments || {};
      for (const [key, label] of [['integration', uiText('集成环境')], ['verification', uiText('验证环境')]]) {
        const slot = envs[key] || {};
        const reach = slot.reachable === true ? badge(uiText('实测可达'), 'green')
          : slot.reachable === false ? badge(uiText('不可达 · 待核实'), 'amber') : badge(uiText('待核实'), 'gray');
        row.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12.5px' },
          h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText("{0} /version 实测", label)),
          rcShaGroup('', slot.commitSha, slot.commitSha ? uiText("{0}实测 commitSha：{1}", label, slot.commitSha) : uiText("{0}实测 SHA 未提供", label)),
          reach,
          slot.detail ? h('span', { class: 'dim', style: 'font-size:11.5px;word-break:break-all' }, String(slot.detail)) : null));
      }
      // 制品 run：显式标注「项目最近成功 run · 非本单实测」（不冒充本单指定 run 实测）
      const art = r.artifact || {};
      const artLine = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12.5px' },
        h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText('制品 run')),
        art.pipelineRunId != null ? h('span', { class: 'mono' }, '#' + art.pipelineRunId) : h('span', { class: 'dim' }, '—'),
        rcShaGroup('', art.commitSha, art.commitSha ? uiText("制品提交：{0}", art.commitSha) : uiText('制品提交未提供')),
        badge(uiText('项目最近成功 run · 非本单实测'), 'amber'),
        art.runEndTime ? h('span', { class: 'dim', style: 'font-size:11.5px' }, fmtEvtTime(art.runEndTime)) : null);
      row.append(artLine);
      // 当前 main：参照，非实测交付
      const tgt = r.target || {};
      row.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12.5px' },
        h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText('当前 main')),
        rcShaGroup('', tgt.commitSha, tgt.commitSha ? uiText("当前 main HEAD：{0}", tgt.commitSha) : uiText('main HEAD 未提供')),
        badge(uiText('参照 · 非实测交付'), 'gray')));
      // 已有 digest 留存：1685 无 digest → 未提供·待核实；BE v2 提供 artifact.digest 即留存（对齐面）
      const digest = art.digest || art.imageDigest || null;
      const digestBadge = digest ? badge(uiText('已留存'), 'green') : badge(uiText('未提供 · 待核实'), 'amber');
      if (!digest) digestBadge.title = uiText('v2 要求留存已有 digest；当前一致性聚合未提供 digest 字段，不以其他值冒充');
      row.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12.5px' },
        h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText('已有 digest 留存')),
        digest ? copyChip(String(digest)) : h('span', { class: 'dim' }, uiText('未提供')),
        digestBadge));
      // 主线前移信息行（无复跑 CTA）；unknown → 待核实说明
      if (r.grade === 'behind') {
        row.append(h('div', { class: 'dim', 'data-paw-v2-no-rerun': '1', style: 'font-size:11.5px;line-height:1.7;margin-top:4px' },
          uiText('主线已前移；已验证环境无需因此复跑（是否继续以实证包含与 QA 结论为准）。')));
      } else if (r.grade === 'unknown' || !PAW_V2_GRADE_META[r.grade]) {
        row.append(h('div', { class: 'dim', style: 'font-size:11.5px;line-height:1.7;margin-top:4px' },
          uiText("包含性待核实：{0}", (r.reason || uiText('判定所需证据不全')))));
      }
      body.append(row);
    });
    body.append(h('div', { class: 'dim', style: 'font-size:11px;margin-top:6px' },
      uiText("服务端采样 {0} · 只读观测，不触发任何运行", (res.sampledAt ? fmtEvtTime(res.sampledAt) : '—'))));
  }

  loadGate();
  return host;
}

/* ---------- 运行流水线：真实触发 Jenkins 构建，状态由轮询引擎同步 ---------- */
async function runRealPipeline(p) {
  const runBtn = document.getElementById('run-btn');
  const inst = p.inst || (PIPE_CACHE && PIPE_CACHE.inst);
  if (runBtn) { runBtn.disabled = true; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 加载参数…')); }
  let defs = [];
  try {
    const res = await API.getPipelineParams(p.name, inst);
    defs = res && Array.isArray(res.items) ? res.items : [];
  } catch (e) {
    defs = []; // 参数定义拉取失败不阻断直接触发（沿用 Jenkins 默认参数）
  }
  if (defs.length) {
    if (runBtn) { runBtn.disabled = false; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 立即运行')); }
    openJenkinsTriggerModal(p, inst, defs);
    return;
  }
  if (runBtn) { runBtn.disabled = true; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 触发中…')); }
  try {
    const r = await API.triggerPipeline(p.name, inst);
    logActivity(uiText("流水线 {0} 已触发 Jenkins 远程构建", p.name), 'amber');
    toast(r.detail || uiText('已触发，构建状态将在 20s 内同步'), 'cyan');
    setTimeout(render, 1500); // 稍后重渲染，轮询快照应已变为 running
  } catch (e) {
    toast(e.message, 'red');
    if (runBtn) { runBtn.disabled = false; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 立即运行')); }
  }
}

/* ---------- 参数化 Jenkins Job：立即运行弹窗（预填参数定义默认值，可修改后触发） ---------- */
function openJenkinsTriggerModal(p, inst, defs) {
  const controls = defs.map(def => {
    const type = String(def.type || '');
    let ctrl;
    let get;
    if (type === 'ChoiceParameterDefinition' && Array.isArray(def.choices) && def.choices.length) {
      const choices = def.choices.map(c => String(c));
      const value = choices.includes(String(def.defaultValue ?? '')) ? String(def.defaultValue) : choices[0];
      ctrl = select({ value, options: choices.map(c => ({ value: c, label: c })) });
      get = () => ctrl.value;
    } else if (type === 'BooleanParameterDefinition') {
      const value = String(def.defaultValue) === 'true' ? 'true' : 'false';
      ctrl = select({ value, options: [{ value: 'true', label: 'true' }, { value: 'false', label: 'false' }] });
      get = () => ctrl.value;
    } else if (type === 'TextParameterDefinition') {
      ctrl = textarea({ rows: 3 });
      ctrl.value = String(def.defaultValue ?? '');
      get = () => ctrl.value;
    } else {
      ctrl = input({ type: type === 'PasswordParameterDefinition' ? 'password' : 'text', value: String(def.defaultValue ?? '') });
      get = () => ctrl.value;
    }
    return { name: def.name, get, node: field({ label: def.name, control: ctrl, hint: def.description || null }) };
  });
  const triggerBtn = h('button', { class: 'btn primary', onclick: () => submit() }, icon('hd-play', 16), uiText('触发构建'));
  const dlg = modal({
    title: uiText("立即运行 · {0}", p.name),
    width: 600,
    body: [
      h('div', { class: 'note', style: 'margin-bottom:14px' },
        uiText('该流水线为参数化 Job，以下参数已按 Jenkins 默认值预填；若默认值不适用（例如分支不存在），请修改后再触发。')),
      ...controls.map(c => c.node),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      triggerBtn,
    ],
  });
  async function submit() {
    const params = {};
    controls.forEach(c => { params[c.name] = c.get(); });
    triggerBtn.disabled = true;
    triggerBtn.replaceChildren(icon('hd-play', 16), uiText(' 触发中…'));
    try {
      const r = await API.triggerPipeline(p.name, inst, params);
      dlg.close();
      logActivity(uiText("流水线 {0} 已触发 Jenkins 远程构建", p.name), 'amber');
      toast(r.detail || uiText('已触发，构建状态将在 20s 内同步'), 'cyan');
      setTimeout(render, 1500); // 稍后重渲染，轮询快照应已变为 running
    } catch (e) {
      toast(e.message, 'red');
      triggerBtn.disabled = false;
      triggerBtn.replaceChildren(icon('hd-play', 16), uiText(' 触发构建'));
    }
  }
  setTimeout(() => {
    const first = dlg.overlay.querySelector('input,select,textarea');
    if (first) first.focus();
  }, 50);
}

/* ---------- 运行流水线：真实触发云效 Flow 运行（POST /flow/pipelines/{id}/runs） ---------- */
async function triggerFlowPipeline(p) {
  const runBtn = document.getElementById('run-btn');
  if (runBtn) { runBtn.disabled = true; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 触发中…')); }
  try {
    const r = await API.runFlowPipeline(p.realPipeline.pipelineId, p.inst || cicdInst());
    logActivity(uiText("流水线 {0} 已触发云效 Flow 运行（#{1}）", p.name, r.pipelineRunId), 'amber');
    toast(r.detail || uiText('已触发云效 Flow 运行，结果将实时写入运行记录'), 'cyan');
    setTimeout(render, 1200); // 稍后重渲染，运行记录应已出现 running 条目
  } catch (e) {
    toast(e.message, 'red');
    if (runBtn) { runBtn.disabled = false; runBtn.replaceChildren(icon('hd-play', 16), uiText(' 立即运行')); }
  }
}
