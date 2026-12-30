/* ============================================================
视图：产线总览（驾驶舱）
需求管理已拆分至 views-requirements.js（2026-12-17，REQ-2026-1552，见 docs/design/2026-12-17-req-2026-1552-split-views-overview.md）
============================================================ */

/* ==================== 产线总览 ==================== */

/* 首页预加载：DB.* 内存缓存平时只由各模块页填充，直接进入/刷新首页时缓存为空会导致统计全 0。
   这里并行拉取代码库/流水线/Agent/需求四类数据（复用各模块加载器）；单项失败不阻塞其它项与整页渲染。
   UI-01：返回各通道错误信息供首页区域级降级展示（调用方可忽略返回值，语义不变）。 */
async function preloadDashboardData() {
  const proj = currentProject();
  const pid = state.projectId; // 竞态守卫（REQ-2026-1525）：拉取前捕获当前项目，写缓存前校验未切换
  const errs = {};
  const jobs = [
    loadRepoSnapshot().catch(e => { errs.repo = e.message; }),
    loadPipelineSnapshot().catch(e => { errs.pipe = e.message; }),
    loadAgentcoreSnapshot()
      .then(c => {
        // 同函数内同模式守卫：旧项目慢响应不得覆盖当前项目的 Agent 快照缓存
        if (state.projectId !== pid) {
          console.info(uiText('[竞态守卫] 丢弃过期 Agent 快照：项目已切换'), pid, '→', state.projectId);
          return;
        }
        DB.instances = c.agents.map(a => mapAgentcoreAgent(a, c.epMap));
      })
      .catch(e => { errs.agent = e.message; }),
  ];
  if (proj) {
    jobs.push((async () => {
      // 需求由 dashboard 自己管理：首页统计仅读本地需求表，不合并云效/Jira 外部快照
      try {
        // REQ-2026-1723 阶段一：需求通道经 SnapshotHub（同参并发合并+短 TTL；重复进入不再重拉；
        // 需求写路径（创建/更新/派发等）经 invalidateOverviewSnapshot 统一失效）
        // REQ-2026-1743 P0：键与需求列表全量通道归一（['reqlist-full', pid]，loader 同为无参全量
        // API.listRequirements）——登录落地 preload 与列表视图进入共享同键，消除跨键双取
        // （dashboard 落地→需求列表旅程全量列表由 2 次外呼降为 1 次；TTL 内互为缓存/在途复用）
        const r = await SnapshotHub.load(
          SnapshotHub.scopeKey(['reqlist-full', pid]),
          () => API.listRequirements(proj.id),
          { ttlMs: OV_SNAPSHOT_TTL_MS });
        if (state.projectId !== pid) {
          console.info(uiText('[竞态守卫] 丢弃过期需求快照：项目已切换'), pid, '→', state.projectId);
          return;
        }
        const reqs = (r.value.items || []).map(mapLocalReq);
        // 写缓存前校验项目未切换：旧项目慢响应丢弃并记录，不得覆盖当前项目数据
        DB.requirements = reqs;
      } catch (e) { errs.req = e.message; }
    })());
  }
  await Promise.allSettled(jobs);
  return errs;
}

/* ==================== 产线总览 · 首页五区域（UI-01 设计 §3） ====================
   区域一 产线流水（五工位）/ 区域二 交付趋势 / 区域三 Agent 团队 /
   区域四 需求跟踪 / 区域五 产线动态。
   数据一律真实 BFF 接口（stats/overview、stats/charts、G1~G4）；
   单区域失败不阻塞整页（区域级错误态 + 重试）；切换项目随 render() 全量重建，无跨项目残留。 */

/* REQ-2026-1723 阶段一：总览快照保鲜窗口——同参并发合并（在途共享）+ 短 TTL 复用：
   重复进入（数秒窗口）不再全量重拉（非必要重复请求治理）；错误不缓存（失败重试语义不变）；
   登出/401 全清（SnapshotHub 会话代次）；需求写路径经 invalidateOverviewSnapshot 失效。 */
const OV_SNAPSHOT_TTL_MS = 10000;
/** 需求写路径（创建/更新/删除/派发/轮次变更）统一失效总览侧缓存（stats/tracking/feed/reqs 通道） */
function invalidateOverviewSnapshot(projectId) {
  try {
    const pid = projectId != null ? projectId : state.projectId;
    SnapshotHub.invalidate(SnapshotHub.scopeKey(['ov', pid]), { prefix: true });
    // REQ-2026-1743 P0：总览需求通道键已与列表全量通道归一（['reqlist-full', pid]），
    // 本失效同步覆盖该键（api.js 需求域写后钩子已失效 reqlist/reqlist-full 前缀，此处为非 req() 通道兜底）
    SnapshotHub.invalidate(SnapshotHub.scopeKey(['reqlist-full', pid]), { prefix: true });
  } catch (e) { /* 失效失败不阻断写路径主流程 */ }
}

Views.dashboard = async function () {
  const wrap = h('div', { class: 'hd-home' });
  const proj = currentProject();
  const pid = proj ? proj.id : null;

  // 首次安装尚无产线时，不触发默认实例的同步请求。
  if (!pid) {
    wrap.append(h('section', { class: 'panel hd-panel' },
      emptyState(uiText('请先创建或加入一条产线'),
        h('button', { class: 'btn primary', onclick: () => navigate('/projects') }, uiText('前往产线管理')))));
    return wrap;
  }

  // 「今日」口径保留现状：浏览器本地今日 00:00 的 ISO 显式传 since（REQ-2026-1010 约定不变）
  const dayStart = new Date(); dayStart.setHours(0, 0, 0, 0);
  const since = dayStart.toISOString();

  // 并行预载 + 五区域数据；各通道独立 catch，失败降级为区域级错误态
  // REQ-2026-1723 阶段一：五通道经 SnapshotHub（同参并发合并+TTL；重复进入命中缓存/在途共享，
  // 单区域失败仍降级 __error——hub 错误不缓存，重试语义不变）
  const ovGet = (name, loader) => SnapshotHub.load(
    SnapshotHub.scopeKey(['ov', pid, name]), loader, { ttlMs: OV_SNAPSHOT_TTL_MS })
    .then(r => r.value)
    .catch(e => ({ __error: e.message }));
  const [preloadErrs, stats, charts, agentStatus, tracking, feed] = await Promise.all([
    preloadDashboardData(),
    pid ? ovGet('stats:' + since, () => API.getStatsOverview(pid, since)) : Promise.resolve(null),
    pid ? ovGet('charts', () => API.getStatsCharts(pid, 12)) : Promise.resolve(null),
    pid ? ovGet('agentStatus', () => API.getProjectAgentStatus(pid)) : Promise.resolve(null),
    pid ? ovGet('tracking', () => API.getRequirementTracking(pid, { tab: 'dispatched', page: 1, pageSize: 5 })) : Promise.resolve(null),
    pid ? ovGet('feed', () => API.getProjectFeed(pid, { limit: 5 })) : Promise.resolve(null),
  ]);
  if (typeof markDataSynced === 'function') markDataSynced();
  if (typeof buildSidebar === 'function') buildSidebar(); // 待评审徽标随需求缓存就绪更新

  const ctx = { pid, proj, preloadErrs, stats, charts, agentStatus, tracking, feed };

  // 区域一：产线流水（五工位）
  const grid = h('div', { class: 'hd-grid' });
  const trend = hdTrendPanel(ctx), stations = hdStationsSection(ctx);
  const tracker = hdTrackerPanel(ctx), team = hdTeamPanel(ctx), feedPanel = hdFeedPanel(ctx);
  const delivery = deliveryOverviewSection(pid), usage = tokenInsightSection(pid);
  grid.append(trend, stations, tracker, team, feedPanel);
  wrap.append(grid, delivery, usage);

  // 长页面保留原有筛选和组件状态。标题旁的目录可从任意滚动位置直达各区。
  const sections = [
    [uiText('交付趋势'), 'hd-chart', trend], [uiText('产线状态'), 'hd-overview', stations],
    [uiText('需求跟踪'), 'hd-requirements', tracker], [uiText('Agent 团队'), 'hd-team', team],
    [uiText('产线动态'), 'hd-history', feedPanel], [uiText('交付概览'), 'hd-build', delivery],
    [uiText('Token 用量'), 'hd-runtime', usage],
  ];
  wrap.pageTools = [toolbarMenu('overview-index', uiText('跳转到总览分区'), 'hd-chevron',
    sections.map(([label, glyph, section]) => h('button', { type: 'button', onclick: () => {
      section.tabIndex = -1;
      section.focus({ preventScroll: true });
      section.scrollIntoView({ block: 'start' });
    } }, icon(glyph, 16), label)))];
  scheduleDashboardVisualReady(wrap, ctx, pid);
  return wrap;
};

/* 真实首页就绪信号（REQ-2026-1526 §5.4）：六通道全成功 + DOM 挂载 + fonts.ready + 双 rAF 后置
   html[data-visual-ready="true"]；任一通道错误态不置位（错误页不得充当首页证据）；
   路由离开 dashboard 由 app.js render() 清除；visual-lab（window.LAB）跳过，由 lab.js 管理。
   六通道口径（F13）：preload（errs 空对象）/ stats / charts / agentStatus / tracking / feed
   全部存在且无 __error；pid=null 空态不调用本函数（空态不是首页证据）。 */
function scheduleDashboardVisualReady(wrap, ctx, pid) {
  if (window.LAB) return;                       // 隔离测试页就绪由 lab.js markReady 负责（F15）
  const ok = !Object.keys(ctx.preloadErrs || {}).length   // preload 通道无 repo/pipe/agent/req 错误
    && ctx.stats && !ctx.stats.__error
    && ctx.charts && !ctx.charts.__error
    && ctx.agentStatus && !ctx.agentStatus.__error
    && ctx.tracking && !ctx.tracking.__error
    && ctx.feed && !ctx.feed.__error;
  if (!ok) return;                              // 任一通道错误态 → 不置位（保持清除态）
  const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
  fontsReady.then(() => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!wrap.isConnected) return;            // DOM 已挂载（paint 微任务先于 rAF）
      if (state.projectId !== pid) return;      // 竞态守卫：项目已切换不置位（REQ-2026-1525 同口径）
      if (currentPath() !== '/dashboard') return; // 仍在 dashboard 路由（currentPath 已剥离查询串，§5.1 路由解析契约；带 ?theme= 路由同样成立）
      document.documentElement.dataset.visualReady = 'true';
    }));
  });
}

/* ---------- 区域一：五工位（需求→编码→构建→部署→运行，整卡可点击跳转） ---------- */
function hdStationsSection(ctx) {
  const { pid, stats, charts, agentStatus, tracking } = ctx;
  // REQ-2026-1527（设计 §3.3/§6.5）：需求工位数字源切换到 G3 服务端 counts（requirement 表 GROUP BY 单源，
  // 按需求 ID 去重，队列标识不参与计数）——不再用 DB.requirements 客户端 filter（兼容模式列表 limit≤200，
  // 大项目缓存截断会造成工位与列表口径漂移）。G3 拉取失败或旧后端缺 counts.inflight → 工位区域级降级
  // （value=null + 「需求统计加载失败」），不造数、不回落客户端计数。preloadDashboardData 需求通道保留
  // （侧栏待评审徽标等其它消费点仍用 DB.requirements 缓存），仅工位计数源切换
  const tCounts = tracking && !tracking.__error && tracking.counts ? tracking.counts : null;
  const inflightN = tCounts && tCounts.inflight != null ? Number(tCounts.inflight) || 0 : null;
  const reqErr = inflightN == null;

  // 运行工位统计范围 = 项目绑定团队（G1），不是工作空间全量智能体快照（release/baseline-trim：运行实例导航已删）
  let runningAgents = null, errorAgents = 0;
  if (agentStatus && !agentStatus.__error) {
    runningAgents = 0;
    (agentStatus.teams || []).forEach(t => {
      (t.members || []).forEach(m => { if (m.status === 'running') runningAgents += 1; });
      errorAgents += Number(t.errorCount) || 0;
    });
  }

  const num = v => v == null ? '—' : String(v);
  const defs = [
    // REQ-2026-1527（设计 §6.5）：主数字=在途 counts；hint=待评审 X · 进行中 Y（「已派发」一词移除，
    // 跟踪面板「已派发」TAB 语义保留，二者不再混同）；title 全产品文案（去内部枚举）；点击落在途筛选深链
    { name: uiText('需求'), icon: 'hd-requirements', value: reqErr ? null : inflightN, unit: uiText('条在途'),
      hint: reqErr ? uiText('需求统计加载失败') : uiText("{0} 待评审 · {1} 进行中", (Number(tCounts.review) || 0), (Number(tCounts.active) || 0)),
      title: uiText('查看待评审、已发送、设计中及开发、测试、部署中的需求。每条需求只计一次。'),
      path: '/projects/' + pid + '/requirements?filter=inflight' },
    { name: uiText('编码'), icon: 'hd-code', value: charts && !charts.__error ? Number((charts.commits || {}).refKeyCount) || 0 : null, unit: uiText('个仓库'),
      hint: charts && !charts.__error ? uiText("本周提交 {0} 次", (Number((charts.commits || {}).thisWeek) || 0)) : uiText('统计图表加载失败'),
      title: uiText('本产线选用的仓库数量。本周提交来自 GitLab 和云效 Codeup 的推送记录。'),
      path: '/projects/' + pid + '/repos' },
    { name: uiText('构建'), icon: 'hd-build', value: stats && !stats.__error ? Number(stats.buildToday) || 0 : null, unit: uiText('次'),
      hint: stats && !stats.__error ? uiText("今日构建，{0} 条流水线", (Number(stats.refKeyCount) || 0)) : uiText('构建统计加载失败'),
      title: uiText('本产线今天的全部构建，包括运行中和失败的构建。同一流水线的同一构建号只计一次。'),
      // REQ-2026-1528（设计 §5.6）：构建工位 → 构建视角（今日全部运行）；主数字/hint/title 口径逐字不动
      path: '/projects/' + pid + '/cicd/build' },
    { name: uiText('部署'), icon: 'hd-deploy', value: stats && !stats.__error ? Number(stats.deployToday) || 0 : null, unit: uiText('次成功'),
      hint: uiText('今日成功的流水线运行'),
      title: uiText('统计今天运行成功的流水线次数。实际部署结果请在环境中核对版本。'),
      // REQ-2026-1528（设计 §5.6）：部署工位 → 部署视角（今日成功运行 + 环境版本核验入口）
      path: '/projects/' + pid + '/cicd/deploy' },
    { name: uiText('运行'), icon: 'hd-runtime', value: runningAgents, unit: uiText('个 Agent'),
      hintNode: agentStatus && !agentStatus.__error
        ? h('span', null, h('i', { class: 'dot', style: errorAgents ? 'background:var(--failed)' : '' }), ' ' + (errorAgents ? uiText("{0} 个异常", errorAgents) : uiText('无异常实例')))
        : null,
      hint: agentStatus && agentStatus.__error ? uiText('Agent 状态加载失败') : null,
      title: uiText('本产线已导入团队中运行正常的 Agent 数量。'),
      path: '/projects/' + pid + '/agentcore' },
  ];

  const st = h('section', { class: 'hd-stations', 'aria-label': uiText('产线状态') }, h('h2', null, uiText('产线状态')));
  defs.forEach(d => {
    st.append(h('a', { class: 'stn', title: d.title, href: '#' + d.path },
      h('span', { class: 'stn-ic' }, icon(d.icon, 19)),
      h('span', { class: 'stn-caption' },
        h('span', { class: 'stn-top' }, d.name),
        h('span', { class: 'hint' }, d.hintNode || d.hint || '')),
      h('span', { class: 'stn-value' }, num(d.value), h('small', null, d.unit)),
      icon('hd-chevron-right', 14)));
  });
  return st;
}

/* ---------- 区域二：交付趋势（需求交付 / 代码提交双视角 + 12 周柱状图） ---------- */
function hdTrendPanel(ctx) {
  const { pid, charts } = ctx;
  const panelEl = h('section', { class: 'panel hd-panel hd-chart' });
  let mode = 'delivery';
  let columns = false;

  function paint() {
    panelEl.innerHTML = '';
    if (!charts || charts.__error) {
      panelEl.append(h('div', { class: 'between' }, h('h2', null, uiText('交付趋势'))),
        ErrorState({ detail: (charts && charts.__error) || uiText('暂无数据'), onRetry: () => render() }));
      return;
    }
    const d = charts.delivery || {}, c = charts.commits || {}, tc = charts.taskCompletion || {};
    const weeks = Number(charts.weeks) || 12;
    const rate = tc.successRate == null ? null : Number(tc.successRate);
    const isDelivery = mode === 'delivery';

    const seg = SegControl({
      ariaLabel: uiText('统计视角'),
      options: [
        { value: 'delivery', label: uiText('需求交付'), title: uiText('在需求交付和代码提交间切换') },
        { value: 'commits', label: uiText('代码提交'), title: uiText('在需求交付和代码提交间切换') },
      ],
      active: mode,
      onChange: v => { mode = v; paint(); }, // 仅重绘本区域，不重拉数据
    });
    const switchPlot = h('button', { type: 'button', class: 'icon-btn chart-style', onclick: () => {
      columns = !columns;
      applyPlotStyle();
    } });
    function applyPlotStyle() {
      panelEl.classList.toggle('show-columns', columns);
      const action = columns ? uiText('切换为折线图') : uiText('切换为柱状图');
      switchPlot.title = action;
      switchPlot.setAttribute('aria-label', action);
      switchPlot.replaceChildren(icon(columns ? 'hd-chart' : 'hd-columns', 17));
    }
    applyPlotStyle();
    panelEl.append(h('div', { class: 'between' }, h('h2', null, uiText('交付趋势')),
      h('div', { class: 'row' }, seg, switchPlot)));

    // 三联指标（点击打开口径说明抽屉）
    const rateText = rate == null ? '—' : (rate * 100).toFixed(1) + '%';
    const stats = isDelivery ? [
      { label: uiText('累计交付'), value: String(Number(d.deliveredAllTime) || 0),
        info: uiText('统计本产线历来已完成的需求。每条需求按首次完成时间计入一次。') },
      { label: uiText('本周交付'), value: String(Number(d.thisWeek) || 0),
        info: uiText('从本周一零时（UTC）起首次完成的需求数。') },
      { label: uiText('任务成功率'), value: rateText,
        info: uiText('已结束的任务中，成功任务所占的比例。失败和取消的任务都计入总数。需求取消后，相关任务按取消计算。') },
    ] : [
      { label: uiText("近 {0} 周提交", weeks), value: String(Number(c.total) || 0),
        info: uiText('统计接入 GitLab 或云效 Codeup 后记录的默认分支提交，包括合并提交。') },
      { label: uiText('本周提交'), value: String(Number(c.thisWeek) || 0),
        info: uiText('本周一零时（UTC）起，推送到默认分支的提交次数。') },
      { label: uiText('关联仓库'), value: String(Number(c.refKeyCount) || 0),
        info: uiText('本产线选用的仓库数量。可在「代码库」查看或调整。') },
    ];
    const statRow = h('div', { class: 'hd-stats' },
      stats.map(s => MetricStat({ label: s.label, value: s.value, onClick: () => Drawer({
        title: uiText("{0} · 统计口径", s.label), width: 460,
        // I040 成功率明细：趋势图形用于详情标题（不在每个百分比旁加图）
        titleIcon: s.label === uiText('任务成功率') ? 'hd-chart' : null,
        body: h('div', { class: 'note' }, s.info),
      }) })));
    panelEl.append(statRow);

    // 12 周柱状图：历史柱 --bar-history，当前周 --primary 突出；点击柱看周明细（G4）
    const buckets = (isDelivery ? d.buckets : c.buckets) || [];
    const emptyHint = isDelivery
      ? uiText("近 {0} 周没有已完成的需求。", weeks)
      : (Number(c.refKeyCount) || 0) > 0
        ? uiText("近 {0} 周没有提交记录。可在「代码库」检查同步状态。", weeks)
        : uiText('本产线暂无仓库。请在「代码库」中选择仓库。');
    panelEl.append(BarChart({
      buckets,
      unitSuffix: isDelivery ? uiText('条交付') : uiText('次提交'),
      emptyHint,
      onBarClick: (b, last) => openWeeklyDetailDrawer(pid, isDelivery ? 'delivery' : 'commits', b.weekStart, last),
    }));
  }
  paint();
  return panelEl;
}

/* DEF-1521-01（REQ-2026-1521 修订）：refKey → 仓库详情路径解析。
   G4/G2 的 refKey 形如 yunxiao:[org:]repo:cd-<id> / <provider>:project:<id>（含冒号），
   直接拼 /repos/<refKey> 不匹配路由 [\w-]+ 会落「页面不存在」。此处经 DB.repos 快照
   （id 形态 cd-<id>/gl-<id>，与后端 resolveRepoRefKeys 同源）解析出资源 id 再跳转；
   快照缺失按 repoName 回落，再缺失回落项目代码库 TAB（可达不死链）。路由表零改动。 */
function repoDetailPathByRef(refKey, repoName, pid) {
  const repos = DB.repos || [];
  const rk = String(refKey == null ? '' : refKey);
  const tail = rk.match(/(cd-\d+|gl-\d+)$/);
  let hit = tail ? repos.find(r => r.id === tail[1]) : null;
  if (!hit && /^\d+$/.test(rk)) hit = repos.find(r => r.id === 'cd-' + rk || r.id === 'gl-' + rk);
  if (!hit && repoName) hit = repos.find(r => r.name === repoName);
  if (hit) return '/repos/' + hit.id;
  return pid ? '/projects/' + pid + '/repos' : '/repos';
}

/* REQ-2026-1528（设计 §5.2）：构建动态 ref → 流水线详情路径解析（运行级深链定位）。
   refKey 形如 <实例>:pipe:<pipelineId>（Flow）/ <实例>:job:<job名>（Jenkins），含冒号不能直拼
   [\w-]+ 路由；经 refKey 解析资源 id（flow-<pipelineId> / job 名，与 mergePipelineStats 映射同口径），
   优先经 DB.pipelines 快照确认命中（未命中不阻断，pipeDetail 自带快照加载与 id 归一）。
   ref.buildNo 非空 → /cicd/<资源id>/run/<buildNo>；缺失（历史事件）回落流水线级，不虚构运行号。
   全部解析失败 → 项目流水线 TAB 兜底（可达不死链）。与 DEF-1521-01 repoDetailPathByRef 先例同构。 */
function pipeDetailPathByRef(ref, pid) {
  const rk = String(ref.refKey == null ? '' : ref.refKey);
  let resourceId = null;
  const pipeHit = rk.match(/:pipe:(\d+)$/);
  const jobHit = rk.match(/:job:(.+)$/);
  if (pipeHit) resourceId = 'flow-' + pipeHit[1];
  else if (jobHit) resourceId = jobHit[1];
  else if (ref.id != null && /^\d+$/.test(String(ref.id))) resourceId = 'flow-' + ref.id;
  if (resourceId != null) {
    const hit = (DB.pipelines || []).find(p => String(p.id) === String(resourceId));
    if (hit) resourceId = hit.id;
    return ref.buildNo != null
      ? '/cicd/' + resourceId + '/run/' + ref.buildNo
      : '/cicd/' + resourceId;
  }
  return pid ? '/projects/' + pid + '/cicd' : '/cicd';
}

/* G4 周明细抽屉：交付视角列当周完成需求；提交视角列当周 push 事件 */
function openWeeklyDetailDrawer(pid, kind, weekStart, isCurrentWeek) {
  const title = uiText("{0}明细 · {1} 当周{2}", (kind === 'delivery' ? uiText('需求交付') : uiText('代码提交')), weekStart, (isCurrentWeek ? uiText('（本周）') : ''));
  const body = h('div', null, Loading(uiText('正在加载周明细…')));
  const dr = Drawer({ title, width: 560, body });
  API.getWeeklyDetail(pid, weekStart, kind).then(res => {
    body.innerHTML = '';
    const items = res.items || [];
    if (!items.length) { body.append(emptyState(uiText('该周暂无记录'))); return; }
    if (kind === 'delivery') {
      body.append(h('div', { class: 'hd-detail-list' }, items.map(it =>
        h('button', { class: 'hd-detail-row', type: 'button', onclick: () => { dr.close(); navigate('/projects/' + pid + '/requirements/' + it.code); } },
          h('div', { class: 'grow' },
            h('b', { class: 'truncate' }, it.title),
            h('span', { class: 'hint mono' }, it.code + (it.agentName ? ' · ' + it.agentName : ''))),
          h('span', { class: 'hint mono' }, it.completedAt ? fmtEvtTime(it.completedAt) : '—'),
          icon('chevRight', 15)))));
    } else {
      body.append(h('div', { class: 'hd-detail-list' }, items.map(it =>
        h('button', { class: 'hd-detail-row', type: 'button', onclick: () => { dr.close(); navigate(repoDetailPathByRef(it.refKey, it.repoName, pid)); } },
          h('div', { class: 'grow' },
            h('b', { class: 'truncate' }, it.title || it.hash || uiText('提交')),
            h('span', { class: 'hint mono' }, (it.repoName || it.refKey) + (it.author ? ' · ' + it.author : ''))),
          h('span', { class: 'hint mono' }, it.occurredAt ? fmtEvtTime(it.occurredAt) : '—'),
          icon('chevRight', 15)))));
    }
  }).catch(e => {
    body.innerHTML = '';
    body.append(ErrorState({ detail: e.message }));
  });
}

/* ---------- 区域三：Agent 团队（切换已绑定团队，复用同一份成员快照） ---------- */
function hdTeamPanel(ctx) {
  const { pid, agentStatus } = ctx;
  const panelEl = h('section', { class: 'panel hd-panel hd-team' });
  const moreBtn = h('button', { class: 'row hd-more', type: 'button', title: uiText('查看团队和运行实例'),
    onclick: () => navigate('/projects/' + pid + '/agentcore') }, uiText('管理团队'), icon('hd-chevron-right', 16));
  panelEl.append(h('div', { class: 'between' }, h('h2', null, uiText('Agent 团队')), moreBtn));

  if (!agentStatus || agentStatus.__error) {
    panelEl.append(ErrorState({ detail: (agentStatus && agentStatus.__error) || uiText('暂无数据'), onRetry: () => render() }));
    return panelEl;
  }
  const teams = agentStatus.teams || [];
  if (!teams.length) {
    panelEl.append(emptyState(uiText('当前产线未绑定 Agent 团队'),
      h('button', { class: 'btn', onclick: () => navigate('/projects/' + pid + '/agentcore') }, uiText('去导入团队'))));
    return panelEl;
  }
  const online = h('span', { class: 'row', 'aria-live': 'polite' });
  const grid = h('div', { class: 'hd-members' });
  const stale = h('div', { class: 'hint', style: 'margin-top:8px' }, uiText('当前显示上次导入的成员状态'));
  const picker = teams.length === 1
    ? h('span', { class: 'truncate', title: teams[0].teamName }, teams[0].teamName)
    : h('select', { class: 'team-picker', 'aria-label': uiText('切换展示的 Agent 团队'),
        onchange: e => showTeam(teams[e.target.selectedIndex]) },
      teams.map(t => h('option', { value: t.teamId }, t.teamName)));
  panelEl.append(h('div', { class: 'team-line row' }, picker, online), grid, stale);
  function showTeam(team) {
    const count = Number(team.onlineCount) || 0;
    const total = Number(team.totalCount) || 0;
    const tone = team.errorCount ? 'failed' : count < total ? 'warning' : 'completed';
    online.replaceChildren(h('i', { class: 'dot', style: 'background:var(--' + tone + ')' }),
      uiText("{0} / {1} 在线", count, total));
    stale.hidden = !team.stale;
    grid.replaceChildren();
    (team.members || []).forEach(m => {
      const stage = m.currentTask ? ((REQ_STATUS[m.currentTask.stage] || {}).label || m.currentTask.stage) : null;
      // REQ-2026-1527（设计 §6.7）：taskRole='leader' → 「统筹」（阶段详情进抽屉看）；'executor' → 阶段中文标签（现状）；
      // 旧后端无 taskRole → 按现状阶段标签降级；无任务 → 空闲/异常/已停止（现状逐字保留）
      const hint = m.currentTask
        ? (m.currentTask.taskRole === 'leader' ? uiText('统筹') : stage)
        : m.status === 'error' ? uiText('异常') : m.status === 'deploying' ? uiText('部署中') : m.online ? uiText('空闲') : uiText('已停止');
      grid.append(MemberCard({
        member: m, hint, working: !!m.currentTask, error: m.status === 'error',
        // REQ-2026-1527：团队负责人（LEADER）名前加「负责人」小标（additive；旧后端无 teamRole → false 不显示）
        leaderTag: m.teamRole === 'LEADER',
        onClick: () => openMemberDrawer(m, team, agentStatus),
      }));
    });
    if (!(team.members || []).length) grid.append(h('div', { class: 'hint', style: 'padding:12px 6px' }, uiText('该团队暂无成员快照')));
  }
  showTeam(teams[0]);
  return panelEl;
}

/* 成员详情抽屉：基本信息 / 运行状态 / 当前任务 / 关联需求 + 进入需求详情 */
function openMemberDrawer(m, team, agentStatus) {
  const task = m.currentTask;
  const reqLike = task ? { id: task.requirementCode, projectId: team.projectId || (currentProject() || {}).id } : null;
  const body = h('div', { class: 'stack', style: 'gap:14px' },
    h('div', { class: 'row', style: 'gap:12px' },
      AgentAvatar({ kind: 'agent', name: m.name, role: m.role, agentId: m.agentId, size: 48 }),
      h('div', null,
        h('b', { style: 'font-size:15px' }, m.name),
        h('div', { class: 'hint' }, (m.role || uiText('未知岗位')) + ' · ' + (team.teamName || '') + (m.roleSource === 'manual' ? uiText(' · 手动标注') : uiText(' · 自动打标'))))),
    h('dl', { class: 'kv' },
      h('dt', null, uiText('运行状态')), h('dd', null, (INST_STATUS[m.status] || {}).label || m.status || '—'),
      h('dt', null, uiText('平台原始状态')), h('dd', { class: 'mono' }, m.rawStatus || '—'),
      // REQ-2026-1527（设计 §6.7）：团队角色 / 当前任务角色两行（teamRole/taskRole 推导；旧后端缺字段 → 「—」）。
      // 在线率与任务归属独立：运行状态/原始状态口径零改动
      h('dt', null, uiText('团队角色')), h('dd', null, m.teamRole === 'LEADER' ? uiText('团队负责人（统筹）') : m.teamRole === 'WORKER' ? uiText('执行成员') : '—'),
      h('dt', null, uiText('当前任务角色')), h('dd', null, task ? (task.taskRole === 'leader' ? uiText('统筹') : task.taskRole === 'executor' ? uiText('执行') : '—') : '—'),
      h('dt', null, uiText('最近同步')), h('dd', null, agentStatus.generatedAt ? uiText("{0}（本地时区）", fmtEvtTime(agentStatus.generatedAt)) : '—')),
    task ? h('div', { class: 'note' },
      h('b', { style: 'display:inline-flex;align-items:center;gap:6px' }, icon('hd-tasks', 16), uiText("当前任务 · {0}", (task.kind === 'team' ? uiText('团队任务') : uiText('单兵任务')))),
      h('div', { class: 'mono', style: 'margin-top:4px' }, task.requirementCode || ''),
      h('div', { style: 'margin-top:4px' }, task.title || ''),
      h('div', { class: 'hint', style: 'margin-top:4px' }, uiText("阶段：{0}", ((REQ_STATUS[task.stage] || {}).label || task.stage || '—'))),
      // REQ-2026-1527：任务角色行（统筹=团队负责人观测 / 执行=当前执行成员；旧后端无 taskRole → 「—」）。
      // QA 抽屉定位需求：归属修复后 currentTask 非空 → 下方既有「关联需求 → 进入需求详情」按钮自然生效（代码零改动）
      h('div', { class: 'hint', style: 'margin-top:4px' }, uiText("角色：{0}", (task.taskRole === 'leader' ? uiText('统筹') : task.taskRole === 'executor' ? uiText('执行') : '—'))))
      : h('div', { class: 'note' }, uiText('当前无在途任务')),
    task && task.requirementCode ? h('div', null,
      h('div', { class: 'hint', style: 'margin-bottom:6px' }, uiText('关联需求')),
      h('button', { class: 'btn', type: 'button', onclick: () => { closeAllModals(); navigate(reqDetailPath(reqLike)); } },
        icon('hd-requirements', 16), uiText("{0} · 进入需求详情", task.requirementCode))) : null);
  Drawer({ title: uiText("成员详情 · {0}", m.name), width: 480, body });
}

/* ---------- 区域四：需求跟踪（已派发 / 待评审 / 有复盘 三分类） ---------- */
function hdTrackerPanel(ctx) {
  const { pid, tracking, agentStatus } = ctx;
  const panelEl = h('section', { class: 'panel hd-tracker hd-panel' });
  let tab = 'dispatched';
  let data = tracking;
  let counts = (tracking && tracking.counts) || {};
  let page = 1;
  let loading = false;
  let sequence = 0;

  // 分类和页码共用请求代次，切换期间保留页签，避免旧响应覆盖当前选择。
  async function load(key, nextPage) {
    const request = ++sequence;
    tab = key;
    page = nextPage;
    loading = true;
    paint();
    try {
      const res = await API.getRequirementTracking(pid, { tab, page, pageSize: 5 });
      if (request !== sequence) return;
      data = res;
      counts = res.counts || counts;
      if (!res.items.length && page > 1) return load(tab, 1);
    } catch (e) {
      if (request !== sequence) return;
      data = { __error: e.message || uiText('加载失败') };
    }
    loading = false;
    paint();
  }

  function paint() {
    panelEl.innerHTML = '';
    const active = counts.active == null ? '—' : Number(counts.active);
    panelEl.append(h('div', { class: 'between wrap' },
      h('div', { class: 'row' },
        h('h2', null, uiText('需求跟踪')),
        // REQ-2026-1527（设计 §6.6）：「进行中 N」跳进行中筛选深链（改前落全量）；title 产品文案保留
        h('button', { class: 'hint hd-active-count', type: 'button', title: uiText('仅统计开发中、测试中与部署中'),
          onclick: () => navigate('/projects/' + pid + '/requirements?filter=active') }, uiText("进行中 {0}", active))),
      // REQ-2026-1759（设计 §5.1）：右侧两按钮 row 包裹——「批次对比」入口置于「全部需求」之前，
      // 纯 navigate 零新增首页取数；首页五区域布局/数据零改动（验收 1）
      h('div', { class: 'row' },
        h('button', { class: 'row hd-more', type: 'button', title: uiText('对比任意两批需求的执行效率'),
          onclick: () => navigate('/projects/' + pid + '/batch-compare') }, uiText('批次对比'), icon('hd-compare', 16)),
        // REQ-2026-1527（设计 §6.6）：「全部需求」走无 filter 的 plain 路径——projectDetail fresh entry
        // 恒打开完整列表并把记忆重置为 all，不被非 all 记忆劫持（保障验收标准 1）
        h('button', { class: 'row hd-more', type: 'button', title: uiText('按项目与权限进入对应模块或记录'),
          onclick: () => navigate('/projects/' + pid + '/requirements') }, uiText('全部需求'), icon('hd-chevron-right', 16)))));

    const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': uiText('需求跟踪分类') });
    [['dispatched', uiText('已派发')], ['review', uiText('待评审')], ['reviewed', uiText('有复盘')]].forEach(([key, label]) => {
      tabs.append(h('button', {
        type: 'button', role: 'tab', class: key === tab ? 'active' : '',
        'aria-selected': key === tab ? 'true' : 'false',
        title: uiText('切换需求跟踪状态，联动列表和计数'),
        onclick: () => { if (key !== tab) load(key, 1); },
      }, label, h('span', null, String(Number(counts[key]) || 0))));
    });
    panelEl.append(tabs);
    if (loading) {
      panelEl.append(h('div', { class: 'empty', role: 'status' }, uiText('正在加载需求…')));
      return;
    }
    if (!data || data.__error) {
      panelEl.append(ErrorState({ detail: (data && data.__error) || uiText('暂无数据'), onRetry: () => load(tab, page) }));
      return;
    }

    const items = data.items || [];
    if (!items.length) { panelEl.append(emptyState(uiText('该分类暂无需求'))); return; }
    const canDevelop = canDevelopProject(currentProject());
    items.forEach(it => {
      const reqLike = { id: it.code, localId: it.id, title: it.title, status: it.status, projectId: pid, agentId: it.agent && it.agent.agentId };
      // REQ-2026-1527（设计 §6.6）：执行 chip 优先 executor（当前执行人），旧后端无新字段回落 agent（优雅降级）；
      // executorPending=true → 灰色「待确认」（不可点击，不伪造执行人）；executor=null 且非待确认 → 「—」（任务已收敛）
      const exec = it.executor || it.agent || null;
      const leader = it.leader || null;
      const workerChip = it.executorPending === true
        ? h('span', { class: 'hd-worker hint', title: uiText('当前执行人暂未观测到（服务重启或任务未指派），稍后自动刷新') }, uiText('待确认'))
        : exec ? h('button', { class: 'row hd-worker', type: 'button',
            'aria-label': uiText("查看执行人 {0} 的详情", exec.name),
            title: it.executor ? uiText('当前执行人（打开成员抽屉并查看关联任务）') : uiText('打开成员抽屉并查看关联任务'),
            onclick: () => {
              // 执行人可能在任意团队。多团队同一成员时，优先选择关联当前需求的快照。
              const teams = (agentStatus && !agentStatus.__error && agentStatus.teams) || [];
              const matches = teams.filter(t => (t.members || []).some(x => x.agentId === exec.agentId));
              const team = matches.find(t => t.members.some(x => x.agentId === exec.agentId &&
                x.currentTask && x.currentTask.requirementCode === it.code)) || matches[0];
              const m = team && team.members.find(x => x.agentId === exec.agentId);
              if (m) openMemberDrawer(m, team, agentStatus);
              else Drawer({ title: uiText("成员 · {0}", exec.name), width: 420, body: h('div', { class: 'note' }, uiText("{0} · 暂无实时状态快照", (exec.role || uiText('未知岗位')))) });
            } },
            AgentAvatar({ kind: 'agent', name: exec.name, role: exec.role, agentId: exec.agentId, size: 26 }),
            h('span', { class: 'truncate', title: exec.name }, exec.name))
        : h('span', { class: 'hd-worker hint' }, '—');
      // 负责人标注：leader 存在且与展示的执行 chip 非同一人时追加次级小字（同一人=TL 亲自执行，不重复标注）
      // REQ-2026-1529 ③：内联样式改语义类 .hd-leader-note（有界截断防挤占标题列），title 补负责人全名
      const leaderNote = leader && (!exec || leader.agentId !== exec.agentId)
        ? h('span', { class: 'hd-leader-note', title: uiText("团队负责人（统筹）：{0}", leader.name) },
            uiText("负责人 {0}", leader.name))
        : null;
      const row = h('div', { class: 'hd-job row' },
        // REQ-2026-1529 ③：截断标题挂完整内容 title（悬停可见全名）；按钮 aria-label 供键盘/读屏获取全名+动作；行点击进详情=完整内容入口（既有）
        h('button', { class: 'grow', type: 'button', title: uiText('进入需求详情'), 'aria-label': uiText("进入需求详情：{0}（{1}）", it.title, it.code), onclick: () => navigate(reqDetailPath(reqLike)) },
          h('b', { class: 'truncate', title: it.title }, it.title),
          h('span', { class: 'hint mono' }, it.code)),
        workerChip,
        leaderNote,
        StatusPill({ state: REQ_PILL_STATE[it.status] || 'pending', label: formatReqStatus(it.status).label })); // REQ-2026-1740：标签经 formatReqStatus 兜底
      // 快捷操作：待评审→下发（现有权限与流程）；有复盘→查看复盘；其余→详情箭头
      if (tab === 'review' && canDevelop) {
        row.append(h('button', { class: 'btn sm', type: 'button', onclick: () => openDispatchReq(reqLike) }, uiText('下发')));
      } else if (tab === 'reviewed' && it.review) {
        row.append(h('button', { class: 'btn sm', type: 'button',
          onclick: () => { if (typeof openReviewDrawer === 'function') openReviewDrawer(reqLike, it.review.reviewId, false, { hideTrigger: true }); } }, uiText('查看复盘')));
      } else {
        // I037 行末详情：纯图标按钮提供对应需求的名称（aria-label/title）
        const detailName = uiText("查看详情：{0}", (it.title || it.code));
        row.append(h('button', { class: 'icon-btn', type: 'button', title: detailName, 'aria-label': detailName,
          onclick: () => navigate(reqDetailPath(reqLike)) }, icon('hd-chevron-right', 16)));
      }
      panelEl.append(row);
    });
    const pages = Math.ceil(data.total / 5);
    if (pages > 1) panelEl.append(h('div', { class: 'row tracker-pages' },
      h('button', { type: 'button', class: 'btn sm ghost', disabled: page <= 1, onclick: () => load(tab, page - 1) }, uiText('上一页')),
      h('span', { class: 'hint', 'aria-live': 'polite' }, page + ' / ' + pages),
      h('button', { type: 'button', class: 'btn sm ghost', disabled: page >= pages, onclick: () => load(tab, page + 1) }, uiText('下一页'))));
  }
  paint();
  return panelEl;
}

/* ---------- 区域五：产线动态（统一时间轴；最近 5 条 + 全量抽屉） ---------- */
function hdFeedPanel(ctx) {
  const { pid, feed } = ctx;
  const panelEl = h('section', { class: 'panel hd-panel hd-side' });
  panelEl.append(h('div', { class: 'between' },
    h('h2', null, uiText('产线动态')),
    h('button', { class: 'row hd-more', type: 'button', title: uiText('查看当前产线动态或全平台事件'),
      onclick: () => openFeedDrawer(pid) }, uiText('全部动态'), icon('hd-chevron-right', 16))));
  if (!feed || feed.__error) {
    panelEl.append(ErrorState({ detail: (feed && feed.__error) || uiText('暂无数据'), onRetry: () => render() }));
    return panelEl;
  }
  panelEl.append(Timeline({
    items: (feed.items || []).map(feedDisplayItem),
    emptyHint: uiText('暂无动态：需求创建/派发、任务执行、代码提交、流水线构建与复盘生成后会出现在这里'),
    onItemClick: ev => feedNavigate(ev, pid),
  }));
  return panelEl;
}

/** 动态时刻（REQ-2026-1530 ⑤）：今天 HH:MM；昨天「昨天 HH:MM」；更早「MM/DD HH:MM」。
    本地时区展示（存储/聚合 UTC），日界按本地日历日；时间倒序由服务端排序保证，本函数仅改显示文案 */
function feedDisplayItem(ev) {
  const item = { ...ev, timeLabel: feedTimeLabel(ev.occurredAt) };
  if (!HDLocale.en) return item;
  const actor = ev.actor;
  if (actor?.type === 'system') item.actor = { ...actor, name: HDLocale.label(actor.name) };
  if (ev.kind === 'build') {
    item.description = HDLocale.label(ev.description);
  } else if (ev.title && ev.title.includes(' · ')) {
    // Translate the generated action only. Names, commit messages and requirement content are user data.
    const separator = ev.title.lastIndexOf(' · ');
    const name = ev.title.slice(0, separator);
    const verb = ev.title.slice(separator + 3);
    const stage = /^推进至「(.+)」$/.exec(verb);
    const action = stage ? uiText('推进至「{0}」', HDLocale.label(stage[1]))
      : ({ requirement_created: uiText('已创建需求'), project_paused: uiText('已暂停产线'),
          project_resumed: uiText('已恢复产线') }[ev.kind] || HDLocale.label(verb));
    item.title = (actor?.type === 'system' ? HDLocale.label(name) : name) + ' · ' + action;
  }
  return item;
}

function feedTimeLabel(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  const hm = p(d.getHours()) + ':' + p(d.getMinutes());
  const dayStart = x => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((dayStart(new Date()) - dayStart(d)) / 86400000);
  if (diff <= 0) return hm;
  if (diff === 1) return uiText("昨天 {0}", hm);
  return p(d.getMonth() + 1) + '/' + p(d.getDate()) + ' ' + hm;
}

/** 动态点击跳转：需求类→需求详情；提交类→仓库详情；构建类→流水线详情；复盘类→复盘报告抽屉；产线类→产线详情 */
function feedNavigate(ev, pid) {
  const ref = ev.ref || {};
  if (ref.type === 'requirement' && ref.code) { navigate('/projects/' + pid + '/requirements/' + ref.code); return; }
  // REQ-2026-1555（设计 §6.4，TL 决策 6）：产线暂停/启动动态 ref.type='project'（id=产线 id）→ 跳产线详情
  if (ref.type === 'project' && ref.id != null) { navigate('/projects/' + ref.id); return; }
  if (ref.type === 'repo' && (ref.refKey != null || ref.id != null)) { navigate(repoDetailPathByRef(ref.refKey != null ? ref.refKey : ref.id, null, pid)); return; }
  // REQ-2026-1528：构建动态经 refKey 解析资源 id + buildNo 运行级深链（设计 §5.2）；
  // 删除原 ref.id != null 守卫——Jenkins 动态 ref.id=null 但 refKey 可解析，附带修复点击静默失效
  if (ref.type === 'pipeline') { navigate(pipeDetailPathByRef(ref, pid)); return; }
  if (ref.type === 'review') {
    const reqLike = { id: ref.requirementCode || ref.code, projectId: pid };
    if (reqLike.id && typeof openReviewDrawer === 'function') openReviewDrawer(reqLike, ref.id, false, { hideTrigger: true });
    else if (reqLike.id) navigate('/projects/' + pid + '/requirements/' + reqLike.id);
    return;
  }
  if (ref.code) navigate('/projects/' + pid + '/requirements/' + ref.code);
}

// 两个范围独立保存搜索和分页。仅在明确选择全平台时读取跨产线事件。
function openFeedDrawer(pid) {
  const current = feedPane(pid, false);
  let global;
  const projectBtn = h('button', { type: 'button', class: 'on', 'aria-pressed': 'true', onclick: () => show(false) }, uiText('当前产线'));
  const globalBtn = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => show(true) }, uiText('全平台事件'));
  const scope = h('div', { class: 'seg', role: 'group', 'aria-label': uiText('动态范围') }, projectBtn, globalBtn);
  const body = h('div', { class: 'feed-browser' }, scope, current);
  function show(platform) {
    if (platform && !global) {
      global = feedPane(pid, true);
      body.append(global);
    }
    current.hidden = platform;
    if (global) global.hidden = !platform;
    [projectBtn, globalBtn].forEach((btn, i) => {
      const active = Boolean(i) === platform;
      btn.classList.toggle('on', active);
      btn.setAttribute('aria-pressed', String(active));
    });
  }
  Drawer({ title: uiText('全部动态'), width: 560, body });
}

function platformEventItem(e) {
  const types = { push: uiText('代码提交'), build: uiText('构建'), issue_status: uiText('需求状态'), discover: uiText('自动探查'),
    task: uiText('Agent 任务'), mcp_setup: uiText('MCP 配置'), prompt_edit: uiText('提示词修改'), lifecycle: uiText('生命周期') };
  const states = { running: uiText('运行中'), success: uiText('成功'), failed: uiText('失败'), repo: uiText('新代码库'), pipeline: uiText('新流水线'),
    cancelled: uiText('已取消'), completed: uiText('已完成') };
  const source = e.source === 'yunxiao' ? uiText('云效') : SRC_META[e.source]?.name || e.source;
  const kind = { push: 'commit', build: 'build', issue_status: 'requirement_created' }[e.type];
  return { title: e.title || '—', kind, timeLabel: feedTimeLabel(e.occurredAt || e.receivedAt || ''),
    description: [source, types[e.type] || e.type, states[e.status] || e.status].filter(Boolean).join(' · ') };
}

function feedPane(pid, platform) {
  let all = [];                 // 已加载动态累计集合（原始 title/description/ref/occurredAt + 显示用 timeLabel）
  let kwRaw = '';               // 关键词输入框原始值镜像（kw=trim().toLowerCase() 匹配，kwShow=trim() 展示）
  const listWrap = h('div', null);
  const moreBtn = h('button', { class: 'btn', type: 'button', style: 'margin-top:12px' }, uiText('加载更多'));

  // 筛选当前范围内已加载的记录。
  const filterInput = h('input', { class: 'ti', type: 'text', placeholder: uiText('按标题或描述筛选动态…'),
    'aria-label': uiText('筛选动态关键词'), style: 'flex:1;min-width:min(180px,100%);width:auto',
    oninput: e => { kwRaw = e.target.value; renderList(); } });
  const clearBtn = h('button', { class: 'btn sm', type: 'button', 'aria-label': uiText('清空筛选'),
    title: uiText('清空关键词，恢复全部已加载动态'), onclick: clearFilter }, icon('hd-close', 14), uiText('清空'));
  const countEl = h('span', { class: 'hint', style: 'white-space:nowrap;flex:none', 'aria-live': 'polite' }, uiText('已加载 0 条'));
  const filterBar = h('div', { class: 'row feed-filter' }, filterInput, clearBtn, countEl);

  const body = h('div', { class: platform ? 'platform-feed' : 'project-feed' }, filterBar, listWrap, moreBtn);

  function clearFilter() { kwRaw = ''; filterInput.value = ''; renderList(); filterInput.focus(); }

  // 本地过滤 + 重渲染 + 计数：命中标题或描述（真实 feed 字段为 description）；纯本地，无 API
  function renderList() {
    const kw = kwRaw.trim().toLowerCase(), kwShow = kwRaw.trim();
    const filtered = kw ? all.filter(ev => (ev.title || '').toLowerCase().includes(kw)
                                        || (ev.description || '').toLowerCase().includes(kw)) : all;
    listWrap.innerHTML = '';
    if (loadError) listWrap.append(ErrorState({ detail: loadError }));
    if (!all.length) {
      if (!loadError) listWrap.append(emptyState(platform ? uiText('暂无平台事件') : uiText('暂无动态')));
    } else if (!filtered.length) listWrap.append(emptyState(
      uiText("未找到匹配「{0}」的动态。{1}", kwShow, (before ? uiText('可加载更早的动态继续查找。') : '')),
      h('button', { class: 'btn sm', type: 'button', onclick: clearFilter }, uiText('清空筛选'))));
    else listWrap.append(Timeline({ items: filtered, onItemClick: platform ? null : ev => { closeAllModals(); feedNavigate(ev, pid); } }));
    countEl.textContent = uiText("{0} 条{1}", (platform ? uiText('最新 ') : uiText('已加载 ')) + all.length, (kw ? uiText(" · 匹配 {0} 条", filtered.length) : ''));
    moreBtn.hidden = !platform && !before && !loadError;
  }

  let before = null, loading = false, loadError = '';
  function load() {
    if (loading) return;
    loading = true;
    moreBtn.disabled = true;
    moreBtn.textContent = uiText('加载中…');
    const request = platform ? API.getEvents(20) : API.getProjectFeed(pid, { limit: 100, before: before || undefined });
    request.then(res => {
      const items = res.items || [];
      all = platform ? items.map(platformEventItem)
        : all.concat(items.map(feedDisplayItem));
      before = res.nextBefore || null;
      loadError = '';
      renderList();
      moreBtn.disabled = false;
      moreBtn.textContent = platform ? uiText('刷新事件') : uiText('加载更多');
      loading = false;
    }).catch(e => {
      loading = false;
      moreBtn.disabled = false;
      moreBtn.textContent = uiText('重试');
      loadError = e.message || uiText('读取动态失败');
      renderList();
    });
  }
  moreBtn.addEventListener('click', load);
  load();
  return body;
}

