/* ============================================================
   应用入口：全局框架（侧栏/顶栏/折叠/主题） / Hash 路由 / 全局交互
   UI-01（REQ-2026-1521）：壳层重构，契约 docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md
   路由表只增不改不删（历史链接全兼容）；探活/权限/项目隔离语义零改动。
   ============================================================ */

/* ---------- 分组导航（产线空间 + 平台管理，设计 §1.3；REQ-2026-1536 移除需求队列项；
   release/baseline-trim（2026-12-28）：基线裁剪移除「产线效能」「流程编排」「运行实例」三个一级入口，
   见 docs/design/2026-12-28-release-baseline-trim.md；历史深链经路由归一/重定向兼容落位） ---------- */
const NAV_GROUPS = [
  { label: uiText('产线空间'), items: [
    { key: 'dashboard', label: uiText('产线总览'), icon: 'hd-overview', path: () => '/dashboard' },
    { key: 'prodObs', label: uiText('产线观测'), icon: 'hd-runtime', project: true, path: p => '/projects/' + p + '/observation' },
    { key: 'req',   label: uiText('需求管理'), icon: 'hd-requirements',   project: true, path: p => '/projects/' + p + '/requirements', badge: 'review', badgeTitle: uiText('待评审') },
    { key: 'team',  label: uiText('Agent 团队'), icon: 'hd-team', project: true, path: p => '/projects/' + p + '/agentcore' },
    { key: 'repos', label: uiText('代码库'), icon: 'hd-repository',   project: true, path: p => '/projects/' + p + '/repos' },
    { key: 'flow',  label: uiText('流水线'), icon: 'hd-pipeline',   project: true, path: p => '/projects/' + p + '/cicd' },
    { key: 'cloud', label: uiText('云资源'), icon: 'hd-cloud',  project: true, path: p => '/projects/' + p + '/cloud' },
  ] },
  { label: uiText('平台管理'), items: [
    { key: 'projects',  label: uiText('产线管理'), icon: 'hd-projects',    path: () => '/projects' },
    { key: 'audit',     label: uiText('审计日志'), icon: 'hd-history',     path: () => '/audit-logs', adminOnly: true },
    { key: 'settings',  label: uiText('系统配置'), icon: 'hd-preferences', path: () => '/settings' },
    { key: 'users',     label: uiText('用户管理'), icon: 'hd-users',       path: () => '/users' },
  ] },
];

/* 高亮规则（设计 §1.3）：项目 TAB 各自高亮；项目详情默认 TAB=需求管理；
   /requirements* 深链→需求管理；/repos*→代码库；/cicd*→流水线 */
function navActive(path) {
  if (path.startsWith('/settings')) return 'settings';
  if (path.startsWith('/users')) return 'users';
  // REQ-2026-1764（设计 D7.1）：平台「审计日志」页高亮（NAV_GROUPS 平台管理组 audit 项）
  if (path.startsWith('/audit-logs')) return 'audit';
  // release/baseline-trim：/agentcore（运行实例页）已删，历史深链重定向项目 Agent 管理 TAB，高亮与落点同口径
  if (path === '/agentcore') return 'team';
  // REQ-2026-1759：批次对比独立视图无侧栏导航项（profile 先例）——不高亮任何菜单，标题经 navLabelOf 特判
  if (/^\/projects\/[\w-]+\/batch-compare$/.test(path)) return 'batchCompare';
  // release/baseline-trim：产线效能入口已删——旧 /efficiency 深链重定向需求管理/需求详情（高亮同落点）；
  // 观测的各个页签和执行详情深链均高亮「产线观测」。
  if (/^\/projects\/[\w-]+\/efficiency(?:\/req\/[\w-]+)?$/.test(path)) return 'req';
  if (/^\/projects\/[\w-]+\/observation$/.test(path)) return 'prodObs';
  // REQ-2026-1764（设计 D7.2）：项目 TAB 白名单 additive 追加 audit（既有条目逐字不动）
  const pm = path.match(/^\/projects\/([\w-]+)(?:\/(requirements|queue|repos|agentcore|cloud|cicd|mcp|workflow|audit))?/);
  if (pm) {
    const tab = pm[2];
    if (tab === 'requirements') return 'req';
    // REQ-2026-1536：queue 菜单项已删，深链经既有重定向落需求管理 TAB，
    // 高亮/标题与落点同口径，避免过渡帧错显「产线总览」或无高亮
    if (tab === 'queue') return 'req';
    if (tab === 'repos') return 'repos';
    if (tab === 'agentcore') return 'team';
    if (tab === 'cloud') return 'cloud';
    if (tab === 'cicd') return 'flow';
    // mcp（REQ-2026-1730「MCP 服务」页签已取消删除，白名单一词仅作历史深链兼容）：无侧栏导航项，
    // 落下方 'req'——与深链在 projectDetail 内归一到需求管理 TAB 的落点同口径
    // release/baseline-trim：workflow（流程编排）页签已删，白名单一词仅作历史深链兼容，
    // 深链在 projectDetail 内重定向需求管理 TAB，高亮与落点同口径（queue/mcp 先例）
    if (tab === 'workflow') return 'req';
    // REQ-2026-1764（设计 D7.2）：操作审计页签返回 'audit'（profile 先例同口径）——member 身份侧栏
    // 无 audit 项（adminOnly 过滤）即不高亮任何菜单；admin 身份经 NAV_GROUPS 命中平台管理组 audit 项
    if (tab === 'audit') return 'audit';
    return 'req'; // 项目详情无 TAB 段：默认落需求管理 TAB，高亮同口径
  }
  if (path === '/projects') return 'projects';
  if (path.startsWith('/requirements')) return 'req';
  if (path.startsWith('/repos')) return 'repos';
  if (path.startsWith('/cicd')) return 'flow';
  if (path.startsWith('/queue')) return 'req';
  if (path === '/profile') return 'profile'; // REQ-2026-1593：个人设置无侧栏导航项，不高亮任何菜单
  return 'dashboard';
}

function navigate(path) {
  if (location.hash === '#' + path) render();
  else location.hash = '#' + path;
}

/* ---------- 路由表（只增不改不删；现有全部哈希路由保持原语义） ---------- */
const ROUTES = [
  { re: /^\/dashboard$/,            view: () => Views.dashboard() },
  { re: /^\/projects$/,             view: () => Views.projects() },
  // REQ-2026-1759（设计 §5.2）：执行批次对比独立视图——置于项目 TAB 路由之前，^…$ 锚定互斥；
  // query 不参与匹配（currentPath() 已剥离），分享链接 ?a=&b=&team=&since=&until= 由视图内 currentQuery() 还原
  { re: /^\/projects\/([\w-]+)\/batch-compare$/, view: m => Views.batchCompare(m[1]) },
  // release/baseline-trim：产线效能（REQ-2026-1785）基线裁剪删除——历史深链保留为跳转（不 404）：
  // 效能首页 → 该项目需求管理 TAB；统一分析页 → 对应需求详情（queue/mcp 归一先例同构）
  { re: /^\/projects\/([\w-]+)\/efficiency$/, view: m => { navigate('/projects/' + m[1] + '/requirements'); return h('div'); } },
  { re: /^\/projects\/([\w-]+)\/efficiency\/req\/([\w-]+)$/, view: m => { navigate('/projects/' + m[1] + '/requirements/' + m[2]); return h('div'); } },
  // REQ-2026-1769（E00）：产线观测 Tab 工作区独立视图——置于项目 TAB 路由之前，^…$ 锚定互斥；
  // query 不参与匹配（currentPath() 已剥离），?tab=&req=&round=&attempt=&scroll= 由视图内 currentQuery() 还原（AC8）
  // release/baseline-trim：产线效能删除后恢复直达产线观测工作区（原 /efficiency 重定向分发退役）
  { re: /^\/projects\/([\w-]+)\/observation$/, view: m => Views.productionObservation(m[1]) },
  // mcp：REQ-2026-1730「MCP 服务」页签已需求取消并删除（2026-12-28）——白名单保留一词仅作历史深链兼容：
  // projectDetail 按 PROJECT_TABS 归一，/projects/:id/mcp 落需求管理 TAB（路由表只增不删，旧链接不 404）
  // workflow：release/baseline-trim 流程编排页签删除——白名单保留一词仅作历史深链兼容，
  // projectDetail 内重定向需求管理 TAB（?sub=decisions/rules 子页深链经第二级剥 query 匹配同归一）
  // REQ-2026-1764：TAB 白名单 additive 追加 audit（操作审计页签深链 /projects/:id/audit，设计 D7.2；同上只增不改不删）
  { re: /^\/projects\/([\w-]+)\/(requirements|queue|repos|agentcore|cloud|cicd|mcp|workflow|audit)$/, view: m => Views.projectDetail(m[1], m[2]) },
  // REQ-2026-1528：构建/部署工位视角（项目级，共用页面双模式；设计 §5.1/§5.5——独立视图自带页头/面包屑，
  // 不嵌入 projectDetail TAB 壳）；与项目 TAB 路由两正则均 ^…$ 锚定、互斥，既有条目逐字不动
  { re: /^\/projects\/([\w-]+)\/cicd\/(build|deploy)$/, view: m => Views.cicdStation(m[1], m[2]) },
  // REQ-2026-1527：需求管理 TAB 聚合筛选深链（在途/进行中/单状态）；
  // 与既有锚定正则两两互斥（带 query 的路径不会命中无 query 的 TAB 路由），历史链接全兼容。
  // filter 白名单校验与非法值归一 all 在 projectDetail 内完成（不 404、不死循环）
  { re: /^\/projects\/([\w-]+)\/requirements\?filter=([\w-]+)$/,
    view: m => Views.projectDetail(m[1], 'requirements', m[2]) },
  // REQ-2026-1682：个人工作视图深链 ?view=<key>（mine/stalled/c:<id>）+ 可选 back=1 返回标记；
  // 以及 ?filter=&back=1 / ?back=1 两种返回专用形（back=1 把「详情返回」显式标记为深链，
  // 与 1527「?filter= 深链 vs plain 入口」两语义并存完全同构，plain 入口恒全量锁定不破）。
  // 全串精确匹配（沿用 1527 专用正则先例）；手工拼其他双 query 落通用路由 plain（定义留痕）
  { re: /^\/projects\/([\w-]+)\/requirements\?view=([a-z0-9:]+)(?:&back=1)?$/,
    view: m => Views.projectDetail(m[1], 'requirements', null, m[2], /&back=1$/.test(m[0])) },
  { re: /^\/projects\/([\w-]+)\/requirements\?filter=([\w-]+)&back=1$/,
    view: m => Views.projectDetail(m[1], 'requirements', m[2], null, true) },
  { re: /^\/projects\/([\w-]+)\/requirements\?back=1$/,
    view: m => Views.projectDetail(m[1], 'requirements', null, null, true) },
  // release/baseline-trim：流程编排「待决策/分流规则」子页深链（?sub=decisions/rules）随页签删除——
  // 第二级剥 query 匹配命中 TAB 路由白名单的 workflow 一词，projectDetail 内重定向需求管理 TAB（不 404）
  // REQ-2026-1503：需求详情规范深链（与项目 TAB 层级一致）；正则 ^…$ 锚定与 TAB/项目主页路由两两互斥。
  // pidHint 仅作空态返回目标与规范化校验输入，数据权威仍是详情 DTO（Views.reqDetail 内规范化）
  { re: /^\/projects\/([\w-]+)\/requirements\/([\w-]+)$/, view: m => Views.reqDetail(m[2], m[1]) },
  { re: /^\/projects\/([\w-]+)$/,   view: m => Views.projectDetail(m[1]) },
  { re: /^\/requirements$/,         view: () => legacyProjectRedirect('requirements') }, // REQ-2026-1503 收敛；R2 D14 待项目就绪
  { re: /^\/requirements\/([\w-]+)$/, view: m => Views.reqDetail(m[1]) },
  { re: /^\/queue$/,                view: () => legacyProjectRedirect('requirements') }, // 队列并入需求管理；R2 D15 待项目就绪
  { re: /^\/repos$/,                view: () => Views.repoList() },
  { re: /^\/repos\/([\w-]+)$/,      view: m => Views.repoDetail(m[1]) },
  // release/baseline-trim：运行实例页（实例平铺列表 + 一对一任务下发）基线裁剪删除——
  // 历史深链收敛到当前产线 Agent 管理 TAB（legacyProjectRedirect 先例，待项目就绪不劫持新导航）
  { re: /^\/agentcore$/,            view: () => legacyProjectRedirect('agentcore') },
  { re: /^\/cicd$/,                 view: () => Views.pipeList() },
  // REQ-2026-1528：运行级深链（动态直达/运行记录行点击）；:id=前端资源 id（flow-<pipelineId> / Jenkins job 名），
  // :no=运行号。与既有 /cicd/:id 两正则均 ^…$ 锚定、互斥，置于其前仅为可读性（设计 §5.1）
  { re: /^\/cicd\/([\w-]+)\/run\/(\d+)$/, view: m => Views.pipeDetail(m[1], m[2]) },
  { re: /^\/cicd\/([\w-]+)$/,       view: m => Views.pipeDetail(m[1]) },
  { re: /^\/users$/,                 view: () => Views.users() },
  // REQ-2026-1764（设计 D7.1）：平台「审计日志」页深链（仅 admin 入口；非 admin 深链由视图内
  // Auth.isAdmin() 门禁渲染「仅管理员可见」空态，不发请求；后端 403 兜底）；路由表只增不改不删
  { re: /^\/audit-logs$/,            view: () => Views.auditLogs() },
  { re: /^\/settings(?:\/(providers))?$/, view: m => Views.settings(m[1]) },
  // REQ-2026-1722：系统配置 6-tab 深链（路由表只增不改不删；置于 providers 条目之后，
  // 既有 /settings 与 /settings/providers 逐字不动、优先命中；未知 slug 由视图 normalizeTab 回落首 tab）
  { re: /^\/settings\/([\w-]+)$/, view: m => Views.settings(m[1]) },
  // REQ-2026-1593：个人设置页（用户菜单「个人设置」落点；只增不改不删）
  { re: /^\/profile$/, view: () => Views.profile() },
  // REQ-2026-1741 C 组原为跨项目「待决策」收件箱页；release/baseline-trim：流程编排整体删除，
  // 旧地址保留为跳转落当前产线需求管理 TAB（不 404、不死循环；/requirements、/queue 收敛先例同构）
  { re: /^\/decisions$/, view: () => legacyProjectRedirect('requirements') }, // R2 待项目就绪（同 D14/D15 竞态修复）
];

/* REQ-2026-1526（§5.1 路由解析契约）：currentPath() 剥离查询串——不含 '?' 的 hash 返回值与现状逐字节相同；
   剥离后路径参与 ROUTES 兜底匹配、navActive 侧栏高亮、页面标题与首页就绪守卫。
   全串（含 query）由 currentHashRoute() 提供，仅供 ROUTES 全串优先匹配（保护 REQ-2026-1527 ?filter= 深链专用正则）；
   currentQuery() 读 hash 查询参数（capture-only theme 覆盖等消费方），不参与路由匹配。
   navigate()/hashchange→render 零改动。 */
function currentPath() {
  const raw = (location.hash || '#/dashboard').slice(1);
  const path = raw.split('?')[0];
  return path === '' ? '/dashboard' : path;
}
/** 全串 hash 路由（含 query；= 旧 currentPath() 语义），仅供 ROUTES 全串优先匹配 */
function currentHashRoute() {
  const raw = (location.hash || '#/dashboard').slice(1);
  return raw === '' ? '/dashboard' : raw;
}
/** hash 查询参数（无 query → 空 URLSearchParams）；供 theme 覆盖等消费方读参数，不参与路由匹配 */
function currentQuery() {
  const raw = (location.hash || '#/dashboard').slice(1);
  const qi = raw.indexOf('?');
  return new URLSearchParams(qi >= 0 ? raw.slice(qi + 1) : '');
}

/* ---------- 数据更新时刻（顶栏 sync-label；本地时区显示，数据时间戳仍 UTC） ---------- */
/* REQ-2026-1530 ②：紧凑菜单内的刷新时间（#sb-sync-text）与顶栏同源同步 */
function markDataSynced() {
  const t = new Date().toLocaleTimeString(HDLocale.tag, { hour12: false });
  const text = uiText("已更新 {0}", t);
  const el = document.getElementById('sync-text');
  if (el) el.textContent = text;
  const sb = document.getElementById('sb-sync-text');
  if (sb) sb.textContent = text;
}

/* ---------- 视图级刷新注册（REQ-2026-1537：刷新入口收敛） ---------- */
// el → fn 注册表：视图根 wrap 为键、原位刷新函数为值；仅注册视图走原位刷新，
// 未注册/失效一律回落 render()（其余视图语义逐字不变）
const viewRefreshRegistry = new Map();
/** 注册视图级刷新入口：视图挂载末尾调用（el = 已挂载的视图根 wrap，fn = 原位刷新函数）。
    注册时机会式清理已脱离 DOM 的失效条目，防注册表膨胀 */
function registerViewRefresh(el, fn) {
  if (!el || typeof fn !== 'function') return;
  viewRefreshRegistry.forEach((v, k) => { if (!k.isConnected) viewRefreshRegistry.delete(k); });
  viewRefreshRegistry.set(el, fn);
}
/** 顶栏/紧凑侧栏刷新统一入口：存在有效（isConnected）注册视图 → 原位刷新（保留筛选/搜索/页码）；
    否则回落 render() 整页重建（其余视图既有语义）。多有效条目取最后注册者（单视图不变量下至多一个） */
function refreshCurrentView() {
  let hit = null;
  viewRefreshRegistry.forEach((fn, el) => {
    if (!el.isConnected) { viewRefreshRegistry.delete(el); return; }
    hit = fn;
  });
  if (hit) { hit(); return; }
  // 用户点刷新时要重新读总览，普通路由往返仍可复用短期快照。
  if (currentPath() === '/dashboard' && typeof invalidateOverviewSnapshot === 'function') {
    invalidateOverviewSnapshot(state.projectId);
    invalidateRepoSnapCache();
    invalidatePipeSnapCache();
  }
  render();
}

/* ---------- 路由 → bundle 映射（REQ-2026-1747 FE-1，design §4.2；数据表，路由表只增不改不删） ----------
   重定向路由零 bundle（core 即可）；未映射路由回落 []（core 渲染，兼容未来 additive 路由）。

   【跨 bundle 消费表（R2 补全，design §4.3「渲染期直调必须保证 callee 已加载」）】
   ① 共享展示常量/助手已下沉 core/ui.js（window 兜底，源文件保留定义）：KIND_LABEL、QUEUE_META、
      USER_ROLES、AGENTCORE_REGIONS、timeAgo、fmtQueueTime、queueConfirmDlg、targetLabel —— 任意路由冷直连可用，
      无需附带其原定义 bundle（settings/queue/users/repos）。
   ② reqList（views-requirements.js）承载 formatReqStatus/fmtReqTime/fmtEvtTime/reqDetailPath/reqListPath/
      miniBadge/mapLocalReq/sumExecUsage 等共享全局，被 dashboard/reqDetail/queue/review/settings
      渲染期消费；既有 FE 单测依赖其留置，故对消费方路由附带 reqList（不搬移）。
   ③ 函数级跨 bundle 消费以「路由附带」保证 callee 已加载：
      - taskResultBlock/taskStatusBadge（agent，依赖 reqDetail 的 comparisonBlock）+ 详情卡片面板
        designAssetsDetailPanel/forwardPanel/reqConfirmActionPanel/renderAssetReads/fmtAssetSize（reqActions）
        → 详情路由附带 agent+reqActions；
      - loadAgentcoreSnapshot/AC_CACHE（agent）→ agentcore TAB 附带 agent；
      - sourceLabel（渲染期）+ openProjectForm/removeProject/openProjectSourcesModal/openAliyunCredential 等
        项目卡片入口（settings）→ views-settings.js 并入 projectHost bundle（/projects 与全部项目 TAB 覆盖）；
   ④ 入口点击 ensure-then-call（hd-loader 入口桩）：openCreateReq/openEditReqModal/openContinueModifyReq/
      openDispatchReq/openTlCommDialog/openForwardReqModal→reqActions；openQueueModal/openDepGraphModal/
      openBlockedDetailDialog→queue；openReviewDrawer/openRequirementReviewHistory→review。
      （openTlCommDialog 内部消费的 fmtQueueTime/queueConfirmDlg 已下沉 core，无需额外附带 queue。） */
function routeBundles(matched, params) {
  const path = currentPath();
  // 视图内 navigate 重定向（零 bundle，core 即可）；release/baseline-trim 追加 /agentcore 与 /efficiency 历史深链
  if (path === '/requirements' || path === '/queue' || path === '/decisions' || path === '/agentcore') return [];
  if (/^\/projects\/[\w-]+\/efficiency(?:\/req\/[\w-]+)?$/.test(path)) return [];
  if (path === '/dashboard') return ['dashboard', 'reqList'];
  if (path === '/projects') return ['projectHost'];
  if (/^\/projects\/[\w-]+\/requirements\/[\w-]+$/.test(path)) return ['reqDetail', 'reqList', 'agent', 'reqActions']; // taskResultBlock + 详情卡片面板（designAssets/forward/confirm）
  if (/^\/projects\/[\w-]+\/cicd\/(build|deploy)$/.test(path)) return ['cicd', 'reqList']; // 工位视角
  // REQ-2026-1759：批次对比视图 bundle（reqList 附带 formatReqStatus/fmtReqTime/reqDetailPath 共享全局，跨 bundle 消费表②范式）
  if (/^\/projects\/[\w-]+\/batch-compare$/.test(path)) return ['batchCompare', 'reqList'];
  // REQ-2026-1769（E00）：产线观测 bundle——prodObs 自含观测/回放/复盘/批次对比渲染文件，
  // reqList 附带 formatReqStatus/fmtReqTime/fmtEvtTime/reqDetailPath/sumExecUsage/mapLocalReq 共享全局（跨 bundle 消费表②范式）
  // release/baseline-trim：产线效能删除后 /observation 恒直达观测工作区（plain 与带历史参数同口径）
  if (/^\/projects\/[\w-]+\/observation$/.test(path)) return ['prodObs', 'reqList'];
  const tab = path.match(/^\/projects\/[\w-]+(?:\/(requirements|queue|repos|agentcore|cloud|cicd|mcp|workflow|audit))?/);
  if (tab) {
    const t = tab[1];
    if (!t) return ['projectHost', 'reqList'];                 // 项目主页默认 TAB=需求管理
    if (t === 'requirements') return ['projectHost', 'reqList'];
    if (t === 'queue') return ['projectHost'];                 // 视图内重定向到 requirements（早退，页头 job 未点火）
    if (t === 'repos') return ['projectHost', 'repos', 'reqList'];
    if (t === 'agentcore') return ['projectHost', 'agentTeams', 'reqList', 'agent']; // loadAgentcoreSnapshot/AC_CACHE
    if (t === 'workflow') return ['projectHost'];              // release/baseline-trim：流程编排页签已删，视图内重定向 requirements（queue 先例）
    // REQ-2026-1764（设计 D7.2）：操作审计 TAB——宿主 + audit bundle（views-audit-logs.js 自包含，
    // 不消费 reqList 共享全局，无跨 bundle 附带）
    if (t === 'audit') return ['projectHost', 'audit'];
    return ['projectHost', 'reqList'];                         // cloud/cicd/mcp（宿主已含内容视图；mcp 为已取消页签的历史深链，归一落需求管理）
  }
  if (/^\/requirements\/[\w-]+$/.test(path)) return ['reqDetail', 'reqList', 'agent', 'reqActions']; // taskResultBlock + 详情卡片面板
  if (path === '/repos' || /^\/repos\/[\w-]+$/.test(path)) return ['repos', 'reqList'];
  if (path === '/cicd' || /^\/cicd\//.test(path)) return ['cicd', 'reqList'];
  if (path === '/users') return ['users'];
  // REQ-2026-1764（设计 D7.1）：平台「审计日志」页 bundle（views-audit-logs.js 自包含，零跨 bundle 消费）
  if (path === '/audit-logs') return ['audit'];
  if (/^\/settings/.test(path)) return ['settings', 'reqList'];
  if (path === '/profile') return ['profile'];
  return [];
}

/* REQ-2026-1747 R3（R3-4 旅程感知预热）：需求列表就绪后空闲预取「行→详情→返回」复合旅程所需 bundle
   （reqDetail+reqActions+agent），后续 detail 旅程 allLoaded 短路零外呼（req_list/switch fv 收敛）。
   dashboard 不预热（保护 W0 冷首屏 G1/G2/G3）；预取失败静默、已载短路，真实点击仍 ensure 兜底。
   R4（R4-① 预取分级提前）：高频旅程 bundle 追加 queue（队列弹框冷开 allLoaded 短路，queue_diag/cold 收敛），
   时机由 400ms 延迟提前到「首帧后首个 idle」（delay 0 + requestIdleCallback），次级旅程仍保持延迟档。 */
function journeyPrewarm(path) {
  if (/^\/projects\/[\w-]+\/requirements/.test(path)) return ['reqDetail', 'reqActions', 'agent', 'queue'];
  return [];
}

/* REQ-2026-1747 R2（D14/D15 legacy 重定向竞态修复）：项目数据就绪 Promise。
   冷直连 legacy 路由（/requirements、/queue、/decisions）首帧 render 早于 listProjects 就绪时，
   currentProject()=null 会误落 /projects（改前存量竞态）。此 Promise 由 refreshRemoteState 的
   listProjects.finally 决议（含 hd-project 恢复；失败亦决议，幂等），legacy 重定向 await 后再定目标。 */
let resolveProjectsReady;
const projectsReady = new Promise(r => { resolveProjectsReady = r; });
/* legacy 地址收敛重定向：有当前项目直达其目标 TAB；否则待项目就绪（含 hd-project 恢复）再决定，
   无项目回落项目列表。from 守卫：await 期间已导航他处则不劫持新导航。target 为项目内目标路径段。 */
function legacyProjectRedirect(target) {
  const from = currentPath();
  const cur = currentProject();
  if (cur) { navigate('/projects/' + cur.id + '/' + target); return h('div'); }
  return projectsReady.then(() => {
    if (currentPath() !== from) return h('div'); // 已导航他处：不劫持
    const c = currentProject();
    navigate(c ? '/projects/' + c.id + '/' + target : '/projects');
    return h('div');
  });
}

/* ---------- 渲染 ---------- */
let renderSeq = 0;
function render() {
  const main = document.getElementById('main');
  const path = currentPath();
  // REQ-2026-1567：脏守卫命中 → 中止本次渲染（留在原页，不拉数据不重绘）；
  // 「放弃」后由注册方重放 render() 完成导航（设计 §1.2.2/§1.2.4）
  if (closeAllModals() === false) return;
  // REQ-2026-1723 阶段一：视图卸载停轮询——路由切换即停 scope='view' 的全部周期轮询
  //（队列诊断模态/执行记录等视图轮询自此不再随旧视图残留；global 探活不受影响）
  PollHub.stopViewScoped();
  // REQ-2026-1779（AC6）：判序守卫同源停——视图切换即作废 view 作用域全部在途回写，
  // 旧视图迟到响应（含首查）不得写入新视图（typeof 守卫：隔离单测无 poll-lifecycle 时降级）
  if (typeof ReqSeq !== 'undefined') ReqSeq.stopViewScoped();
  // REQ-2026-1747（FE-3，design §8.2）：视图销毁统一收口——先于 main.innerHTML='' 执行全部视图级
  // disposer（一次性监听/区块定时器等残余自清理；幂等、try/catch 隔离）。PollHub 周期轮询已治理不重做。
  HDTeardown.runViewTeardowns();
  // REQ-2026-1526（§5.4）：每次渲染先清除真实首页就绪信号；仅 dashboard 六通道全成功 + 渲染完成后
  // 由 views-overview.js 就绪器重新置位；非 dashboard 视图永不置位 → 路由离开即清除（错误态不置位）
  document.documentElement.removeAttribute('data-visual-ready');

  // 两级匹配（REQ-2026-1526 §5.1 契约 3）：第一级全串优先——既有全部路由在此级命中，行为逐字不变
  // （含 REQ-2026-1527 ?filter= 深链专用正则，依赖全串匹配，不得一刀切剥离）；
  // 第二级剥离路径兜底——#/dashboard?theme=dark 在此级命中 dashboard；其余路由携带未知 query
  // 回落对应无 query 路由（优雅降级，不 404、不死循环）
  let matched = null, params = null;
  const fullRoute = currentHashRoute();
  for (const r of ROUTES) {
    const m = fullRoute.match(r.re);
    if (m) { matched = r; params = m; break; }
  }
  if (!matched) {
    for (const r of ROUTES) {
      const m = path.match(r.re);
      if (m) { matched = r; params = m; break; }
    }
  }

  // REQ-2026-1526（§5.1 capture-only 主题覆盖）：仅剥离路径 === '/dashboard' 且 theme ∈ {dark,light}
  // 才本次渲染换肤（不写 localStorage、不改主题切换器选中态）；'system'/未知/空/缺失 → 忽略覆盖；
  // 离开覆盖路由（或非 dashboard）且覆盖生效中 → 恢复持久化偏好并清标记；
  // 无覆盖且标记为 false → 零主题调用（既有行为逐字不变）
  const themeParam = currentQuery().get('theme');
  if (path === '/dashboard' && (themeParam === 'dark' || themeParam === 'light')) {
    applyThemePref(themeParam);
    themeOverrideActive = true;
  } else if (themeOverrideActive) {
    applyThemePref(getThemePref());
    themeOverrideActive = false;
  }

  const paint = el => {
    main.innerHTML = '';
    main.append(el);
    // 侧栏开合、产线信息展开或窗口变窄时，只在页签栏内滚动到当前项。
    const tabs = main.querySelectorAll('.tabs');
    if (tabs.length && typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(entries => {
        for (const { target: bar } of entries) {
          if (!bar.clientWidth || bar.scrollWidth <= bar.clientWidth) continue;
          const active = bar.querySelector('button:is(.on,.active,[aria-selected="true"])');
          if (!active) continue;
          const box = bar.getBoundingClientRect(), item = active.getBoundingClientRect();
          if (item.left < box.left) bar.scrollLeft -= box.left - item.left;
          else if (item.right > box.right) bar.scrollLeft += item.right - box.right;
        }
      });
      tabs.forEach(bar => observer.observe(bar));
      registerViewTeardown(el, () => observer.disconnect());
    }
    const tools = document.getElementById('page-tools');
    if (tools) tools.replaceChildren(...(el.pageTools || []));
    // 侧栏高亮 + 顶栏页面名（与 document.title 同源文案）
    const active = navActive(path);
    document.querySelectorAll('#sidebar .nav-btn').forEach(item => {
      const on = item.dataset.key === active;
      item.classList.toggle('chosen', on);
      if (on) item.setAttribute('aria-current', 'page');
      else item.removeAttribute('aria-current');
    });
    const label = navLabelOf(active);
    const h1 = document.getElementById('page-title');
    if (h1) h1.textContent = label;
    document.title = uiText("黑灯产线 · {0}", label);
    main.scrollTop = 0;
    const workspace = document.getElementById('workspace');
    if (workspace) workspace.scrollTop = 0;
    markDataSynced();
    // REQ-2026-1727：顶栏「新建需求」门禁随渲染单点重同步——数据就绪（refreshRemoteState .finally）、
    // 切项目（setProject→render/navigate）、导航均经此路径，按钮态恒随当前项目 myRole
    syncTopbarCreate();
  };

  if (matched) {
    const seq = ++renderSeq;
    // REQ-2026-1747（FE-1，design §4.4）：路由级延迟加载——先 ensure 路由所需 bundle 再调 matched.view。
    // bundle 已就绪（暖态/重入）走同步路径，保持既有 sync/async 视图行为（零 Loading 闪烁、零静态外呼）；
    // 未就绪走异步占位（复用既有 Loading + renderSeq 守卫），bundle 加载失败仅降级该视图 + 重试。
    const bundles = routeBundles(matched, params);
    // R3-4 旅程感知预热 / R4-① 分级提前：当前路由首帧后首个 idle 预取高频旅程 bundle（delay 0 + idle 门控；
    // 避开本路由首帧关键路径，失败静默、已载短路，真实点击仍 ensure 兜底）
    const prewarm = journeyPrewarm(path);
    if (prewarm.length) HDLoader.prefetch(prewarm, 0);
    const runView = () => {
      // REQ-2026-1747 R2（review §5.1）：区分视图渲染错误与 bundle 加载失败——同步视图抛错落「页面加载失败」
      // （重试=重渲染），不再误入 bundle-failure catch 显示「页面模块加载失败」（重试=重新外呼）。
      let result;
      try {
        result = matched.view(params);
      } catch (err) {
        if (seq === renderSeq) paint(emptyState(uiText("页面加载失败：{0}", err.message),
          h('button', { class: 'btn', onclick: () => render() }, uiText('重试')),
          h('button', { class: 'btn', onclick: () => navigate('/dashboard') }, uiText('返回产线总览'))));
        return;
      }
      // 视图可返回 Promise（如系统配置页 real 模式需先拉取远端数据）
      if (result && typeof result.then === 'function') {
        // REQ-2026-1694：异步视图即时占位——await 期间主区不再停留旧页面。
        // 占位与成功/失败 paint 同受 seq===renderSeq 守卫；占位不置位 data-visual-ready
        if (seq === renderSeq) paint(Loading(uiText('页面加载中…')));
        result.then(el => { if (seq === renderSeq) paint(el); })
          .catch(err => { if (seq === renderSeq) paint(emptyState(uiText("页面加载失败：{0}", err.message),
            h('button', { class: 'btn', onclick: () => render() }, uiText('重试')),
            h('button', { class: 'btn', onclick: () => navigate('/dashboard') }, uiText('返回产线总览')))); });
      } else {
        if (seq === renderSeq) paint(result);
      }
    };
    if (HDLoader.allLoaded(bundles)) {
      runView();
    } else {
      if (seq === renderSeq) paint(Loading(uiText('页面加载中…')));
      HDLoader.forRoute(bundles)
        .then(() => { if (seq === renderSeq) runView(); })
        .catch(err => {
          // bundle 加载失败仅降级该视图（壳层/其他路由零影响）；失败不缓存 → 重试=真实重新外呼
          if (seq === renderSeq) paint(emptyState(uiText("页面模块加载失败：{0}", err.message),
            h('button', { class: 'btn', onclick: () => render() }, uiText('重试')),
            h('button', { class: 'btn', onclick: () => navigate('/dashboard') }, uiText('返回产线总览'))));
        });
    }
  } else {
    paint(emptyState(uiText('页面不存在'),
      h('button', { class: 'btn', onclick: () => navigate('/dashboard') }, uiText('返回产线总览'))));
  }
}

function navLabelOf(key) {
  for (const g of NAV_GROUPS) {
    const hit = g.items.find(i => i.key === key);
    if (hit) return hit.label;
  }
  if (key === 'profile') return uiText('个人设置'); // REQ-2026-1593
  if (key === 'batchCompare') return uiText('执行批次对比'); // REQ-2026-1759：独立视图无侧栏导航项（profile 先例）
  return uiText('产线总览');
}

/* ---------- 主题三态（dark/light/system；切换不重载、不丢筛选/编辑态，设计 §2.3/§2.4） ---------- */
let themeSwitcherEl = null;
/* REQ-2026-1526（§5.1）：capture-only 主题覆盖标记——render() 命中 /dashboard?theme=dark|light 时置位；
   覆盖期间 OS 跟随监听跳过换肤（防 OS 事件打断采集）；用户操作切换器或离开覆盖路由时清除。
   切换器选中态始终反映持久化偏好（buildTopbar themePref: getThemePref()），采集期间与 html[data-theme]
   的暂时不一致为预期语义；用户操作切换器即写 localStorage + 立即换肤恢复一致 */
let themeOverrideActive = false;
function initTheme() {
  const pref = getThemePref();
  applyThemePref(pref);
  // system 态跟随 OS 变化即时切换（不重载）
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onOs = () => {
      if (themeOverrideActive) return; // REQ-2026-1526：capture 覆盖期间跳过 OS 跟随换肤；覆盖清除后照常跟随
      if (getThemePref() === 'system') {
        applyThemePref('system');
        if (themeSwitcherEl && themeSwitcherEl.setThemePref) themeSwitcherEl.setThemePref('system');
      }
    };
    if (mq.addEventListener) mq.addEventListener('change', onOs);
    else if (mq.addListener) mq.addListener(onOs);
  }
}
function setThemePref(pref) {
  hdSessionTheme = pref;
  try { localStorage.setItem(HD_THEME_KEY, pref); } catch { /* 浏览器限制存储时仅当前标签页生效 */ }
  // REQ-2026-1526：用户操作切换器即恢复一致并清覆盖标记（若路由仍携带合法 theme 参数，
  // 下一次 render 按 §5.1 契约重新覆盖——采集场景假定 QA 不操作切换器）
  themeOverrideActive = false;
  applyThemePref(pref); // 仅换 html[data-theme] + 广播事件；不 render()、不重拉数据
}

/* ---------- 折叠与记忆（设计 §1.5；仅改 CSS 类与宽度，不触发 render） ---------- */
function applyFolded(folded) {
  const app = document.getElementById('app');
  if (app) app.classList.toggle('folded', folded);
  if (folded) document.documentElement.dataset.navFolded = '1';
  else delete document.documentElement.dataset.navFolded;
  // ICON-01（I013）：折叠按钮提示注明当前动作（收起导航 / 展开导航），随折叠态就地更新
  const foldBtn = document.querySelector('#sidebar .brand .icon-btn');
  if (foldBtn) {
    const act = folded ? uiText('展开导航') : uiText('收起导航');
    foldBtn.title = act;
    foldBtn.setAttribute('aria-label', act);
  }
}
function toggleFolded() {
  const folded = !getNavFolded();
  localStorage.setItem(HD_NAV_FOLDED_KEY, folded ? '1' : '0');
  applyFolded(folded);
}
function toggleMenu(open) {
  const app = document.getElementById('app');
  if (!app) return;
  const next = open == null ? !app.classList.contains('menu-open') : open;
  app.classList.toggle('menu-open', next);
}

/* ---------- 侧栏构建（分组导航 + 项目切换 + 底部环境/用户） ---------- */
function buildSidebar() {
  const host = document.getElementById('sidebar');
  if (!host) return;
  // D1 修复（REQ-2026-1525）：重建前捕获焦点态——焦点在项目按钮或其弹层内时，
  // replaceChildren 整体替换 DOM 后恢复聚焦新按钮，防数据就绪重建把焦点抢落回 body
  const focused = document.activeElement;
  const keepPickerFocus = !!(focused && focused.closest && focused.closest('#sidebar .picker-wrap'));
  const proj = currentProject();
  const pid = proj ? proj.id : null;
  const active = navActive(currentPath());
  // 待评审徽标：需求缓存（首页/需求页预载填充）；未加载时不显示徽标，不造数
  const reviewCount = DB.requirements && DB.requirements.length
    ? DB.requirements.filter(r => r.status === 'review').length : null;
  const groups = NAV_GROUPS.map(g => ({
    label: g.label,
    // 徽标：需求管理「待评审」取需求缓存计数（release/baseline-trim：流程编排「待决策」徽标随功能删除）
    // REQ-2026-1764（设计 D7.1）：adminOnly 门控唯一消费点——非 admin 过滤 adminOnly 项（member 侧栏
    // 无「审计日志」入口）；既有项无 adminOnly 字段，过滤恒不命中，行为逐字不变
    items: g.items.filter(item => !(item.adminOnly && !Auth.isAdmin())).map(item => ({
      key: item.key, label: item.label, icon: item.icon,
      disabled: item.project && !pid,
      badge: item.badge === 'review' ? reviewCount : null,
      badgeTitle: item.badgeTitle || null,
    })),
  }));
  const u = Auth.currentUser();
  const aside = AppSidebar({
    projects: DB.projects,
    currentId: state.projectId,
    onPick: id => setProject(id),
    groups,
    activeKey: active,
    onNav: item => {
      const def = NAV_GROUPS.flatMap(g => g.items).find(i => i.key === item.key);
      if (!def) return;
      toggleMenu(false);
      navigate(def.project ? def.path(pid) : def.path());
    },
    onFold: toggleFolded,
    onBrand: () => navigate('/dashboard'),
    onRefresh: () => refreshCurrentView(), // REQ-2026-1537：注册视图原位刷新，其余回落 render()（REQ-2026-1530 ② 紧凑菜单同语义）
    user: u ? { name: u.displayName || u.username, roleHint: userRoleSuffix(u).replace(/^ · /, '') || (u.role === 'admin' ? uiText('平台管理员') : uiText('成员')) } : null,
    onUser: anchor => openUserMenu(anchor),
    onEnv: () => probeConnCard(),
  });
  host.replaceChildren(...aside.childNodes);
  // D1 修复（REQ-2026-1525）：重建后恢复项目按钮焦点（键盘/鼠标选择路径均生效）
  if (keepPickerFocus) {
    const pickerBtn = host.querySelector('.project-picker');
    if (pickerBtn) pickerBtn.focus({ preventScroll: true });
  }
  // 侧栏重建后就地恢复最近一次探活结果（避免占位文案回退）
  if (connLastKind) connRenderState(connLastKind, connLastReason);
  connRenderMeta(connLastMeta);
  // REQ-2026-1530 ②：重建后就地恢复刷新时间文案（与顶栏 #sync-text 同源，避免占位回退）
  const syncSrc = document.getElementById('sync-text');
  const sbSync = host.querySelector('#sb-sync-text');
  if (syncSrc && sbSync) sbSync.textContent = syncSrc.textContent;
}

/* 项目切换器：壳层重构后并入侧栏 ProjectPicker；保留函数名供存量视图调用 */
function buildProjSwitch() {
  if (!DB.projects.length) return;
  // 恢复/校正当前项目：localStorage 记忆优先，失效回落第一个
  const saved = Number(localStorage.getItem('hd-project'));
  if (!state.projectId && saved && DB.projects.some(p => p.id === saved)) state.projectId = saved;
  if (!DB.projects.some(p => p.id === state.projectId)) state.projectId = DB.projects[0].id;
  buildSidebar();
}

function setProject(id) {
  const changed = String(state.projectId) !== String(id);
  if (changed) {
    // 资源列表保存在共享内存里。快速切回上一产线时，不能复用只缓存了状态的旧请求。
    DB.repos = [];
    DB.pipelines = [];
    if (typeof invalidateRepoSnapCache === 'function') invalidateRepoSnapCache();
    if (typeof invalidatePipeSnapCache === 'function') invalidatePipeSnapCache();
  }
  state.projectId = id;
  localStorage.setItem('hd-project', String(id));
  buildProjSwitch();
  buildSidebar(); // 导航徽标随项目数据范围变化
  // 项目详情 / 子 TAB 路由固化了旧项目 id：切项目后需联动跳转到新项目，否则右侧仍显示旧项目
  const path = currentPath();
  // 资源详情路径不带产线编号，沿用旧编号可能命中新产线的同名资源。
  const resource = path.match(/^\/(repos|cicd)\/[^/]+(?:\/run\/[^/]+)?$/);
  if (changed && resource) {
    navigate('/projects/' + id + '/' + resource[1]);
    return;
  }
  // REQ-2026-1503：需求详情深链固化了旧项目 id + 旧需求 id：切项目后跳新项目需求管理 TAB（REQ-2026-1034 语义，
  // 离开详情、不携带 rid 跨项目）；同项目内切项目不跳转。置于 pd 分支之前（四段路径 pd 正则不会误命中）
  const rd = path.match(/^\/projects\/([\w-]+)\/requirements\/[\w-]+$/);
  if (rd && String(id) !== rd[1]) {
    navigate('/projects/' + id + '/requirements');
    return;
  }
  // REQ-2026-1528：工位视角路径固化了旧项目 id + 模式：切项目后跳新项目同模式页（设计 §5.1，
  // 与上方 rd 分支先例同构）；置于 pd 分支之前（pd 正则锚定尾，四段路径不会误命中）
  const cs = path.match(/^\/projects\/([\w-]+)\/cicd\/(build|deploy)$/);
  if (cs && String(id) !== cs[1]) {
    navigate('/projects/' + id + '/cicd/' + cs[2]);
    return;
  }
  // REQ-2026-1759：批次对比路径固化旧项目 id：切项目联动跳新项目同页（保留筛选 query；cs 先例同构，
  // 防视图项目上下文恢复把切换器选择回写旧项目）
  const bc = path.match(/^\/projects\/([\w-]+)\/batch-compare$/);
  if (bc && String(id) !== bc[1]) {
    const qi = location.hash.indexOf('?');
    navigate('/projects/' + id + '/batch-compare' + (qi >= 0 ? location.hash.slice(qi) : ''));
    return;
  }
  // REQ-2026-1769（E00）：产线观测路径固化旧项目 id + 旧执行/轮次/尝试选择：切项目联动跳新项目 plain 观测页
  // （不携带旧 query——清空旧执行/轮次/尝试选择，视图重挂载按新项目重新校验可见范围，AC9；bc 先例同构但恒落 plain）
  const po = path.match(/^\/projects\/([\w-]+)\/observation$/);
  if (po && String(id) !== po[1]) {
    navigate('/projects/' + id + '/observation');
    return;
  }
  // REQ-2026-1527：pd 正则放宽允许 optional ?filter= query 后缀——带筛选深链下切项目同样联动跳转，
  // 且恒落新项目 plain 全量路径（不带旧 filter；projectDetail fresh entry 把新项目记忆重置为 all，不读新项目记忆）。
  // 四段详情路由与切项目语义零改动；扩展后缀不会误命中四段 cicd 工位路径（已由上方 cs 分支先行处理）
  // REQ-2026-1682：optional 后缀扩展 ?view=/?back=1（含 &back=1 组合）——个人视图/返回深链下切项目同样恒落新项目 plain 全量
  // REQ-2026-1742：additive 追加 workflow（REQ-2026-1733 遗漏补齐）——流程编排深链下切项目同样联动跳新项目同页签；既有枚举/后缀语义逐字不变
  // REQ-2026-1764：additive 追加 audit——操作审计深链下切项目同样联动跳新项目同页签（workflow 先例同构）
  const pd = path.match(/^\/projects\/([\w-]+)(\/(?:requirements|queue|repos|agentcore|cloud|cicd|mcp|workflow|audit))?(?:\?(?:filter=[\w-]+|view=[a-z0-9:]+|back=1)(?:&back=1)?)?$/);
  if (pd && String(id) !== pd[1]) {
    navigate('/projects/' + id + (pd[2] || ''));
    return;
  }
  // 需求详情路由固化了旧需求 id：切项目后跳转到新项目的需求管理 TAB，按新项目重新拉取（REQ-2026-1034 语义，
  // REQ-2026-1503 起不再经独立列表中转）
  if (path.match(/^\/requirements\/[\w-]+$/)) {
    navigate('/projects/' + id + '/requirements');
    return;
  }
  render();
}

/* ---------- 顶栏构建（页面名/更新时间/主题/搜索/刷新/新建需求，设计 §1.4） ---------- */
/* REQ-2026-1727（TL 修订裁定，计划 revision 3）：顶栏全局「新建需求」单点门禁——
   与视图内创建入口同源走 canDevelopProject（admin/manager/line_admin/developer 可用；viewer 无入口）。
   首帧 DB.projects/myRole 未就绪：buildTopbar 仅初始同步，此后每次 render paint 重同步
   （refreshRemoteState listProjects .finally、切项目、导航均经 render），不做渲染期一次性判定；
   点击路径 openCreateReqGuarded 兜底拦截（混合角色切换后状态未及同步时中文提示，不打开表单）。 */
function syncTopbarCreate() {
  const btn = document.getElementById('topbar-create-req');
  if (btn) btn.style.display = canDevelopProject(currentProject()) ? '' : 'none';
}

function openCreateReqGuarded() {
  if (!canDevelopProject(currentProject())) {
    toast(uiText('浏览者仅可浏览该项目，不能创建需求'), 'amber');
    return;
  }
  openCreateReq();
}

function buildTopbar() {
  const host = document.getElementById('topbar');
  if (!host) return;
  const header = AppTopbar({
    title: navLabelOf(navActive(currentPath())),
    themePref: getThemePref(),
    onTheme: pref => setThemePref(pref),
    onRefresh: () => { refreshCurrentView(); },
    onCreate: () => { openCreateReqGuarded(); },
    onMenu: () => toggleMenu(),
    onSyncClick: () => probeConnCard(),
  });
  host.replaceChildren(...header.childNodes);
  themeSwitcherEl = host.querySelector('.theme-wrap');
  wireGlobalSearch();
  syncTopbarCreate();
}

/* 全局搜索限定当前产线，优先匹配完整需求编号或标题，再匹配资源名和需求标题片段。
   桌面行内输入与窄屏搜索层共用同一匹配逻辑（REQ-2026-1530 ①） */
function globalSearchTarget(kw, data) {
  return globalSearchMatches(kw, data)[0]?.path || null;
}

// 同名对象按类型区分。精确编号、完整标题优先，然后匹配资源和需求片段。
function globalSearchMatches(kw, data) {
  const key = kw.trim().toLowerCase();
  if (!key || !state.projectId) return [];
  const matches = new Map();
  function include(path, title, detail, glyph) {
    if (matches.size < 8 && !matches.has(path)) matches.set(path, { path, title, detail, glyph });
  }
  const reqs = data.requirements.filter(r => r.projectId === state.projectId);
  const addReq = r => include('/projects/' + r.projectId + '/requirements/' + r.id,
    r.title || String(r.id), uiText("需求 · {0}", r.id), 'hd-requirements');
  reqs.filter(r => String(r.id).toLowerCase() === key).forEach(addReq);
  reqs.filter(r => (r.title || '').toLowerCase() === key).forEach(addReq);
  const named = r => (r.name || '').toLowerCase().includes(key);
  projectFilter(data.pipelines, 'cicd').filter(named).forEach(r => include('/cicd/' + r.id, r.name, uiText('流水线'), 'hd-pipeline'));
  projectFilter(data.repos, 'repo').filter(named).forEach(r => include('/repos/' + r.id, r.name, uiText('代码库'), 'hd-repository'));
  reqs.filter(r => (r.title || '').toLowerCase().includes(key) || String(r.id).toLowerCase().includes(key)).forEach(addReq);
  return Array.from(matches.values());
}

// 详情直刷时列表可能尚未加载。按需读取本地快照，不触发外部同步，不改写页面正在使用的列表。
let globalSearchSeq = 0;
let globalSearchBusy = null;
async function globalSearchNavigate(kw, input, preview) {
  const seq = ++globalSearchSeq;
  if (globalSearchBusy) { globalSearchBusy.removeAttribute('aria-busy'); globalSearchBusy = null; }
  const pid = state.projectId;
  const user = state.currentUser;
  const route = currentHashRoute();
  const fresh = () => seq === globalSearchSeq && pid === state.projectId && user === state.currentUser &&
    route === currentHashRoute() && input.isConnected && input.value.trim() === kw;
  if (!pid) { toast(uiText('请先选择产线'), 'amber'); return false; }
  const cached = !preview && globalSearchTarget(kw, DB);
  if (cached) { navigate(cached); return true; }

  async function resources(kind) {
    if (DB[kind].length) return DB[kind];
    const repo = kind === 'repos';
    await HDLoader.ensureBundle(repo ? 'repos' : 'cicd');
    if (!fresh()) return [];
    const pair = repo ? repoApiPair() : pipelineApiPair();
    const snap = await pair.get();
    return repo ? (snap.items || []).map(r => mapGitlabRepo(r, pair.source, pair.prefix)) : mapPipelineItems(pair, snap);
  }
  globalSearchBusy = input;
  input.setAttribute('aria-busy', 'true');
  const results = await Promise.allSettled([
    API.listRequirements(pid, { q: kw, page: 1, pageSize: 50 }).then(r =>
      r.items.map(item => ({ id: item.code, projectId: item.projectId, title: item.title }))),
    resources('repos'), resources('pipelines'),
  ]);
  if (seq === globalSearchSeq) { input.removeAttribute('aria-busy'); globalSearchBusy = null; }
  if (!fresh()) return false;
  const [requirements, repos, pipelines] = results.map(result => result.status === 'fulfilled' ? result.value : []);
  // 本地快照可能含有当前已加载、服务端分页之外的需求。
  const data = { requirements: requirements.concat(DB.requirements), repos, pipelines };
  if (preview) {
    preview(globalSearchMatches(kw, data), results.some(r => r.status === 'rejected')
      ? uiText('部分数据加载失败，请按回车重试') : uiText('当前产线没有匹配项'));
    return false;
  }
  const target = globalSearchTarget(kw, data);
  if (target) { navigate(target); return true; }
  toast(results.some(r => r.status === 'rejected')
    ? uiText('部分数据加载失败，请重试搜索')
    : uiText("当前产线未找到与「{0}」匹配的对象", kw), 'amber');
  return false;
}

/* 桌面与窄屏共用候选列表。输入时只预览，点击或回车才进入详情。 */
function wireGlobalSearch() {
  const toggle = document.querySelector('#topbar .search-toggle');
  const layer = toggle && toggle.searchLayer;
  function bind(input, api) {
    if (!input || input.dataset.wired) return;
    input.dataset.wired = '1';
    const list = h('div', { id: input.id + '-results', role: 'listbox',
      class: 'search-results', 'aria-label': uiText('当前产线的搜索结果'), hidden: true });
    input.parentElement.insertAdjacentElement(api ? 'beforeend' : 'afterend', list);
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-autocomplete', 'list');
    input.setAttribute('aria-controls', list.id);
    input.setAttribute('aria-expanded', 'false');
    let timer, items = [], index = -1, projectId;
    function clear() {
      clearTimeout(timer);
      if (globalSearchBusy === input) {
        globalSearchSeq++;
        globalSearchBusy = null;
        input.removeAttribute('aria-busy');
      }
      input.setAttribute('aria-expanded', 'false');
      input.removeAttribute('aria-activedescendant');
      list.hidden = true;
      list.replaceChildren();
      items = [];
      index = -1;
    }
    function finish() {
      clear();
      input.value = '';
      if (api) api.close(false);
      document.getElementById('main')?.focus({ preventScroll: true });
    }
    function choose(i) {
      const item = items[i];
      if (!item || projectId !== state.projectId) return clear();
      finish();
      navigate(item.path);
    }
    function select(i) {
      index = i;
      Array.from(list.children).forEach((row, n) => row.setAttribute('aria-selected', String(n === i)));
      const current = list.children[i];
      input.setAttribute('aria-activedescendant', current.id);
      if (current.offsetTop < list.scrollTop) list.scrollTop = current.offsetTop;
      if (current.offsetTop + current.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = current.offsetTop + current.offsetHeight - list.clientHeight;
      }
    }
    function display(matches, message) {
      if (document.activeElement !== input) return;
      items = matches;
      projectId = state.projectId;
      const rows = items.map((m, i) => h('div', { class: 'search-choice', id: list.id + '-' + i,
        role: 'option', onclick: () => choose(i), onmousedown: e => e.preventDefault() },
        icon(m.glyph, 18), h('div', null, h('strong', null, m.title), h('small', null, m.detail))));
      list.replaceChildren(...(rows.length ? rows : [h('div', { class: 'search-empty', role: 'option', 'aria-disabled': 'true' }, message)]));
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      if (rows.length) select(0);
    }
    function preview(e) {
      clear();
      const kw = input.value.trim();
      if (kw && !e.isComposing && state.projectId) timer = setTimeout(() => {
        if (input.isConnected && document.activeElement === input && input.value.trim() === kw)
          globalSearchNavigate(kw, input, display);
      }, 200);
    }
    input.addEventListener('input', preview);
    input.addEventListener('compositionend', preview);
    input.addEventListener('focus', preview);
    input.addEventListener('blur', clear);
    input.addEventListener('keydown', async e => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') {
        clear();
        if (!api) { e.preventDefault(); input.value = ''; input.blur(); }
      } else if (items.length && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
        e.preventDefault();
        select((index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        clearTimeout(timer);
        if (index >= 0) return choose(index);
        const kw = input.value.trim();
        if (kw && await globalSearchNavigate(kw, input)) finish();
      }
    });
  }
  bind(document.getElementById('global-search'));
  if (layer) bind(layer.input, layer);
}

/* ---------- 侧栏底部用户菜单（个人设置 / 退出登录；Auth 流程不变） ---------- */
function userChar(u) { return (u && (u.displayName || u.username || '?')) ? (u.displayName || u.username).charAt(0).toUpperCase() : '?'; }
function closeUserMenus() { document.querySelectorAll('.user-menu').forEach(m => m.remove()); }

/* REQ-2026-1504 设计 §4.3：本人项目授权角色缓存，与用户管理角色列完全同源同规则
   （GET /api/users additive 字段 projects，不用 state 项目 myRole 推导，避免管理档口径不一致）。
   null = 尚未拉取 / 拉取失败 / 旧后端无字段（chip 不显示角色后缀，优雅降级）；[] = 零授权。 */
let myProjectRoles = null;

/* 每次 startApp（含退出重登/换账号）先置 null 再拉取一次；不新增轮询，
   本人授权变更由 admin 操作，刷新页面/重登后同步（与角色列刷新时机一致） */
function refreshMyProjectRoles() {
  myProjectRoles = null;
  const me = Auth.currentUser();
  if (!me || me.role === 'admin') return; // admin chip 固定「管理员」，无需拉取
  API.listUsers().then(({ users }) => {
    const cur = Auth.currentUser();
    if (!cur || cur.id !== me.id) return; // 已换账号：丢弃过期响应
    const mine = (users || []).find(x => x.id === me.id);
    if (mine && Array.isArray(mine.projects)) {
      myProjectRoles = mine.projects.map(x => ({
        projectId: Number(x.projectId),
        // REQ-2026-1727 三值归一化（第 5 处，与 views-users.js 四处同公式）：
        // viewer/line_admin 存续、未知回落 developer——漏改会使 line_admin chip 降档「· 开发者」，违背与角色列同源同规则口径
        projectRole: x.projectRole === 'viewer' ? 'viewer' : x.projectRole === 'line_admin' ? 'line_admin' : 'developer',
      }));
    }
  }).catch(() => undefined); // 拉取失败保持 null：chip 仅显示 @username，不显示错误角色名
}

/* chip 角色后缀（与角色列 §4.2 同一去重规则）：admin=「· 管理员」；
   非 admin 有授权=「· 产线管理员」/「· 产线管理员 / 开发者」等（REQ-2026-1727 权限降序固定序）；
   零授权=「· 未授权」；无数据=无后缀 */
function userRoleSuffix(u) {
  if (!u) return '';
  if (u.role === 'admin') return uiText(' · 管理员');
  if (!Array.isArray(myProjectRoles)) return '';
  if (!myProjectRoles.length) return uiText(' · 未授权');
  const labels = ['line_admin', 'developer', 'viewer']
    .filter(r => myProjectRoles.some(e => e.projectRole === r))
    .map(r => PROJECT_ROLES[r].label);
  return ' · ' + labels.join(' / ');
}

function openUserMenu(anchor) {
  const u = Auth.currentUser();
  closeUserMenus();
  if (!u) { Auth.renderAuthScreen(startApp); return; }
  const menu = h('div', { class: 'user-menu' },
    h('div', { class: 'um-hd' },
      h('b', null, u.displayName || u.username),
      h('span', null, '@' + u.username + userRoleSuffix(u))),
    h('button', { class: 'um-item', onclick: () => { closeUserMenus(); navigate('/profile'); } }, icon('hd-account', 18), uiText('个人设置')),
    h('button', { class: 'um-item danger', onclick: async () => {
      closeUserMenus();
      await Auth.logout();
      toast(uiText('已退出登录'));
      Auth.renderAuthScreen(startApp);
    } }, icon('hd-sign-out', 18), uiText('退出登录')));
  anchor.parentElement.append(menu);
}

/* ---------- 全局初始化 ---------- */
let appStarted = false;

/* 项目可见范围：由 refreshRemoteState() 从 BFF 拉取（后端已按当前用户授权过滤），这里仅校正选中项 */
function applyProjectScope() {
  if (!DB.projects.some(p => p.id === state.projectId)) state.projectId = DB.projects.length ? DB.projects[0].id : null;
}

/* 每次登录（含退出重登）后按当前用户刷新数据源选择与可见项目 */
function refreshRemoteState() {
  API.getProviders().then(({ providers }) => {
    const changed = Object.entries(providers || {}).some(([k, v]) => state.provider[k] !== v);
    if (changed) {
      Object.assign(state.provider, providers);
      render();
    }
  }).catch(() => undefined);

  API.listProjects().then(({ projects }) => {
    DB.projects = Array.isArray(projects) ? projects : [];
  }).catch(() => undefined).finally(() => {
    // 刷新后优先恢复上次选中的项目；失效或未授权时回落第一个可见项目
    const saved = Number(localStorage.getItem('hd-project'));
    if (!DB.projects.some(p => p.id === state.projectId) && saved && DB.projects.some(p => p.id === saved)) {
      state.projectId = saved;
    }
    if (!DB.projects.some(p => p.id === state.projectId)) state.projectId = DB.projects.length ? DB.projects[0].id : null;
    buildProjSwitch();
    buildSidebar();
    // REQ-2026-1747 R2（D14/D15）：项目数据就绪（含 hd-project 恢复）→ 决议 legacy 重定向等待（幂等）
    resolveProjectsReady();
    render();
  });
}

async function startApp() {
  document.body.classList.add('app-ready');
  // REQ-2026-1723 阶段一：401 回登录屏后的重登入口回填（auth.js onUnauthorizedGlobal 消费）
  Auth.bindStartApp(startApp);
  // REQ-2026-1723 阶段一：全局健康探活随会话恢复（登出/401 时 PollHub.stopAll 已停；register 幂等重启）
  PollHub.register('conn', { fn: probeConnCard, intervalMs: CONN_POLL_MS, immediate: false, scope: 'global' });
  // 实例名可自由命名（如 CodeArts 实例 c1）：首帧渲染前先登记集成实例类型，
  // 避免项目数据源绑定被误判成默认系统而拉错快照（如 CodeArts 流水线被当成 Jenkins Job）
  await ensureIntegrationKinds();
  applyProjectScope();
  applyFolded(getNavFolded()); // 首帧前由引导脚本设 html 属性，此处同步 #app 类
  buildTopbar();
  buildSidebar();
  render();

  if (!appStarted) {
    appStarted = true;
    hydrateIcons(document);
    // ⌘K / Ctrl+K：桌面聚焦行内全局搜索；窄屏打开全宽搜索层（REQ-2026-1530 ①）
    document.addEventListener('keydown', e => {
      if ((e.metaKey || e.ctrlKey) && String(e.key).toLowerCase() === 'k') {
        e.preventDefault();
        const toggle = document.querySelector('#topbar .search-toggle');
        const api = toggle && toggle.searchLayer;
        if (api && api.mq.matches) { api.open(); return; }
        const inp = document.getElementById('global-search');
        if (inp) inp.focus();
      }
    });
    // 点击用户行以外关闭下拉菜单；点击遮罩关闭窄屏抽屉
    document.addEventListener('click', e => {
      if (!e.target.closest('.user-btn') && !e.target.closest('.user-menu')) closeUserMenus();
    });
    const shade = document.getElementById('shade');
    if (shade) shade.addEventListener('click', () => toggleMenu(false));
    window.addEventListener('hashchange', render);
    if (!location.hash) location.hash = '#/dashboard';
    render();
  }

  refreshRemoteState();
  refreshMyProjectRoles(); // REQ-2026-1504：本人角色 chip 与角色列同源（启动时一次拉取）
}

/* ---------- 侧栏平台连接卡片（REQ-2026-1493 / REQ-2026-1692） ----------
   实时探活状态：绿点 pulse=正常（至少一个上游平台已配置且有效）/ 红点=异常（db=down 或已配置但无效）/
   灰点=断开（请求失败）或未配置（无任何上游平台配置，REQ-2026-1692 新态，不 pulse）；
   加载立即探活一次 + 25s 轮询（≤30s 留裕量），仅就地更新卡片 DOM，
   不触发 render()、不整页重绘、不弹 toast；独立于登录态（公共端点无鉴权副作用，不读写 hd-token）。
   契约：docs/design/2026-12-12-req-2026-1493-sidebar-conn-card.md
   REQ-2026-1692 契约：docs/design/2026-12-21-req-2026-1692-sidebar-conn-platform-status.md（§5 判定优先级与文案表）
   UI-01：DOM 重构为原型 rail-bottom 环境行（探活逻辑/轮询周期/公共端点语义零改动）。 */
const CONN_POLL_MS = 25000;     // 轮询间隔
const CONN_TIMEOUT_MS = 10000;  // 单轮超时（小于轮询间隔，避免积压）
const CONN_VER_EVERY = 12;      // /version 成功后每 12 轮（约 5 分钟）刷新一次
// 环境/地域中文映射：只映射已知枚举，任何未知值一律「未知」兜底，文案表不含「生产」
const CONN_ENV_LABELS = { integration: uiText('集成测试'), verification: uiText('验证测试') };
const CONN_REGION_LABELS = { 'cn-beijing': uiText('华北 2') };

let connProbing = false;   // 防重叠：上一轮未返回时跳过本轮 tick
let connVerOk = false;     // /version 是否已成功（失败则每轮重试直至成功）
let connVerRound = 0;      // 距上次 /version 成功的轮数
let connLastKind = null;   // 最近探活状态（侧栏重建后就地恢复）
let connLastReason = '';
let connLastMeta = null;   // 最近 /version 成功响应

/** 单轮超时包装：API.health / API.version 契约不带 signal 参数，用 race 实现超时中断，
 *  超时按「请求失败 → 灰点」处理；底层请求的迟到结果由 race 订阅兜底，不产生未处理拒绝 */
function connWithTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(uiText("探活超时（{0}s）", ms / 1000))), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 状态就地更新：仅重建圆点（复用 ui.js dot() 与既有 .dot 样式）+ 状态文本 + 卡片 title */
function connRenderState(kind, reason) {
  connLastKind = kind; connLastReason = reason;
  const card = document.getElementById('sb-conn-card');
  const dotEl = document.getElementById('sb-conn-dot');
  const textEl = document.getElementById('sb-conn-text');
  if (!card || !dotEl || !textEl) return;
  const MAP = {
    up:   { tone: 'green', pulse: true,  text: uiText('平台连接正常') },
    down: { tone: 'red',   pulse: false, text: uiText('平台连接异常') },
    off:  { tone: 'gray',  pulse: false, text: uiText('平台连接断开') },
    // REQ-2026-1692 新态：无任何上游平台配置（灰点、不 pulse；TL 定案④文案「平台未配置」）
    unconfigured: { tone: 'gray', pulse: false, text: uiText('平台未配置') },
  };
  const m = MAP[kind] || MAP.off;
  const fresh = dot(m.tone, m.pulse);
  fresh.id = 'sb-conn-dot';
  dotEl.replaceWith(fresh);
  textEl.textContent = m.text;
  const time = new Date().toLocaleTimeString(HDLocale.tag, { hour12: false });
  card.title = uiText("{0}。{1}\n上次检查 {2}，点击重新检查", m.text, reason, time);
}

/** 环境/版本子行：data 为 /version 成功响应；null = 请求失败，回落「未知」占位（不保留过期值） */
function connRenderMeta(data) {
  connLastMeta = data;
  const envEl = document.getElementById('sb-conn-env');
  const verEl = document.getElementById('sb-conn-ver');
  if (!envEl || !verEl) return;
  if (!data) {
    envEl.textContent = uiText('环境信息不可用');
    verEl.textContent = uiText('版本未知');
    return;
  }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
  const envLabel = CONN_ENV_LABELS[data.env] || (local ? uiText('本地服务') : '');
  envEl.textContent = [envLabel, CONN_REGION_LABELS[data.region]].filter(Boolean).join(' · ') || uiText('服务环境未标注');
  const ver = data.version;
  if (!ver || ver === 'unknown') { verEl.textContent = uiText('版本未知'); return; }
  const sha = data.commitSha;
  const short = sha && sha !== 'unknown' ? ' · ' + String(sha).slice(0, 7) : '';
  verEl.textContent = 'v' + ver + short;
}

/** /api/health 每轮必探（REQ-2026-1692：判定来源改为 platforms 三态，优先级按设计契约 §5.1，首个命中即终止）：
 *  ① 请求失败/超时→灰 off；② ok+db=down→红 down（db 优先，platforms 不参与）；
 *  ③ ok+db=up+形状有效+configured=false→灰 unconfigured「平台未配置」；④ valid=true→绿 up；
 *  ⑤ configured 且 valid!==true→红 down+掩码 reason；⑥ 其余（ok!==true、db 值无效、platforms 缺失/null/形状无效）→现有灰兜底。
 *  灯色只由 kind 决定，禁止按 reason 文本判色；绿态 title 如实解释「为什么绿」（platforms.reason）。 */
async function connProbeHealth() {
  try {
    const data = await connWithTimeout(API.health(), CONN_TIMEOUT_MS);
    if (data && data.ok === true && data.db === 'down') {
      connRenderState('down', uiText('数据库不可达（db=down）'));
      return;
    }
    const p = data && data.platforms;
    // platforms 形状有效：非 null 对象 + configured 布尔 + valid 三态（null|布尔）+ reason 非空字符串
    const shapeOk = !!p && typeof p === 'object'
      && typeof p.configured === 'boolean'
      && (p.valid === null || typeof p.valid === 'boolean')
      && typeof p.reason === 'string' && p.reason.length > 0;
    if (data && data.ok === true && data.db === 'up' && shapeOk) {
      if (p.configured === false) connRenderState('unconfigured', HDLocale.label(p.reason));
      else if (p.valid === true) connRenderState('up', HDLocale.label(p.reason));
      else connRenderState('down', HDLocale.label(p.reason));
    } else {
      connRenderState('off', uiText('健康响应无效（ok!==true 或解析失败）'));
    }
  } catch (err) {
    connRenderState('off', (err && err.message) || uiText('网络错误'));
  }
}

/** /version 独立于三态：失败仅影响子行占位，不影响连接状态判定 */
async function connProbeVersion() {
  try {
    const data = await connWithTimeout(API.version(), CONN_TIMEOUT_MS);
    connVerOk = true;
    connVerRound = 0;
    connRenderMeta(data);
  } catch (e) {
    connVerOk = false;
    connRenderMeta(null);
  }
}

async function probeConnCard() {
  if (connProbing) return;
  connProbing = true;
  try {
    const tasks = [connProbeHealth()];
    connVerRound += 1;
    if (!connVerOk || connVerRound >= CONN_VER_EVERY) tasks.push(connProbeVersion());
    await Promise.all(tasks); // 两请求并行、互不牵连
  } finally {
    connProbing = false;
  }
}

function initConnCard() {
  // REQ-2026-1723 阶段一：健康探活统一接入 PollHub（防重叠沿用 connProbing；新增：
  //  hidden 暂停（hidden 期间 tick 恒 0）+ 恢复可见立即刷新一次 + 连续失败退避 + 登出/401 停，
  //  重新登录由 startApp 幂等重注册恢复；scope='global' 不随视图切换停止）。
  //  顶层首启（boot 前）：登出态也允许探活一次（登录屏显示环境状态），后续周期由 startApp 注册接管。
  PollHub.register('conn', { fn: probeConnCard, intervalMs: CONN_POLL_MS, immediate: true, scope: 'global' });
}

// 顶层立即启动：主题引导 + 探活（脚本位于 body 末尾，DOM 已就绪），先于 boot 的会话恢复
initTheme();
initConnCard();

/* REQ-2026-1747 R4（R4-② 旅程感知预热提前）：冷直连场景路由（agent_exec/req_detail 等全新文档直达）
   在 app.js 加载即按当前 hash 路由预注入所需 bundle，与会话恢复（Auth.restore）+ ensureIntegrationKinds
   的启动 API 等待并行，消除「核心链→render→才注入」串行残留对冷进入 fv 的拖累。
   render 的 forRoute 经 bundleState in-flight 去重共享同一 Promise（零重复下载）；失败静默，render 仍 ensure 兜底。
   W0/G3 保护：overview 与 req_list 首帧由 API 数据门控，提前注入静态 bundle 会与首屏 API 争用连接反抬 fv，
   故这两类路由（及 legacy 重定向）跳过提前预热，保持 render 期注入（G1/G2/G3 不回退）。 */
function earlyRouteWarm() {
  try {
    const path = currentPath();
    // G3/G4 保护：overview（data-visual-ready 六通道）与 req_list（tbody 列表数据）首帧由 API 门控，
    // 提前注入静态 bundle 会与首屏 API 争用连接反抬 fv——这两类路由保持 render 期注入（R3 行为）。
    // 仅对 bundle 加载主导的冷直连路由（详情/仓库/流水线/Agent 等）提前预热，重叠启动 API 等待。
    if (path === '/dashboard' || path === '/requirements' || path === '/queue' || path === '/decisions'
      || /^\/projects\/[\w-]+\/requirements$/.test(path) || /^\/projects\/[\w-]+\/queue$/.test(path)) return;
    const bundles = routeBundles(null, null);
    if (bundles.length) HDLoader.forRoute(bundles).catch(() => {});
  } catch (e) { /* 静默：真实 render 仍 ensure 兜底 */ }
}
earlyRouteWarm();

/* 启动：先恢复登录会话，未登录进入登录界面，登录成功后进入应用 */
(async function boot() {
  const ok = await Auth.restore();
  if (ok) startApp();
  else Auth.renderAuthScreen(startApp);
})();
