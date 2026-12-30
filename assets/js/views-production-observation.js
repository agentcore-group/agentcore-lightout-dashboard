/* ============================================================
   REQ-2026-1769 · 产线观测 E00：一级菜单 + Tab 工作区（框架页）
   契约来源：父任务【验收标准】AC1–AC11（冻结基线 f16fda4a）。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   页签（默认「任务观测」）：
   - task   任务观测：左侧执行列表（运行中/阻塞优先）+ 搜索需求 + 轮次/尝试选定；
            右侧状态/角色/Trace（复用 obsTraceTable）/错误 + 按角色筛选事件；空态不造数。
   - replay 子任务回放：所选执行的节点时间线 + 等待/执行/验收三段明细；异常节点跳回任务观测；
            无事件节点标「数据缺失」（复用 getSubtaskReplay 只读契约）。
   - review 复盘报告：最新匹配报告 + 历史版本 + Agent 分析；切换历史版本回看证据；
            打开/刷新不触发生成（生成仅显式按钮，沿用既有 triggerRequirementReview 确认漏斗）。
   - team   团队效能：E04 未交付前按能力位隐藏；URL 直达兜底提示（不报错、不死链）。
   - batch  执行批次对比：全宽复用 Views.batchCompare（BC_METRICS 八项口径 + 分享链接），不重算指标。
   - stats  执行统计（REQ-2026-1771 E02 additive）：全宽复用 Views.prodObsStats（角色×实例聚合表 +
            按需求补算入口 + 历史回填进度）；数值来自预计算事实层，FE 不重算；补算/回填为显式受控操作。
   - evidence 评审修复证据（REQ-2026-1777 E08 additive）：全宽复用 Views.reviewFixEvidence（按需求类型
            聚合 + 缺陷去重列表首报/后续记录 + 已验证修复三项证据抽屉 + 无法关联未知单列）；全链路只读。
   - attribution 协作归因（REQ-2026-1776 E07 additive）：全宽复用 Views.prodObsAttribution（协作等待
            起止事件对/未闭合/重叠合并差值 + 重复操作归并/候选/本地排除 + 工具失败分类下钻脱敏）；
            只读观测，排除为本地标记不新增写操作。
   - suggest  优化建议（REQ-2026-1778 E09 additive）：全宽复用 Views.prodObsSuggestions（配置与行为
            证据建议清单：三态标记/可能原因/反例/建议调整/验证指标 + 证据回查抽屉 + 一键带入 E06
            批次对比 + 人工确认/驳回粘性决定）；打开/刷新不触发生成，生成与人工决定为显式受控操作。

   前三页签共享同一「执行」选择上下文（sel：需求×轮次×尝试→taskId），切页签不漂移到最新执行；
   来源仅需求级（无轮次行）时页面明确标注范围。后两页签全宽、独立于执行选择。

   状态与性能（AC7/AC8/AC9）：
   - 懒加载：仅加载当前页签数据；切页签才发起该页签请求。
   - 离开任务观测页签即停其实时轮询（PollHub view scope + 页签切换手动 unregister）。
   - 切换执行按请求序号 + AbortController 丢弃前次迟到响应，界面不串数据。
   - 刷新/分享还原页签与选择（URL query：tab/req/round/attempt/scroll）；#workspace 内滚容器
     滚动定位沿用 obsScrollParent 口径（直接对 #workspace 还原 scrollTop）。
   - 切换项目由 app.js setProject 联动跳新项目 plain 路径（清空旧选择），视图重挂载按新项目
     重新拉取可见范围（服务端权限过滤为权威，前端不本地预判）。

   纪律：只读观测，不推进队列、不触发派单/复盘生成（除显式按钮）；缺失「—/未知/数据缺失」不造数；
   沿用既有权限模型、深浅主题与通用组件（h/badge/table/panel/emptyState 等），不新增 CSS 文件。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 能力位（E04 团队效能）----------
   E00 框架页：团队效能页签在 E04 交付前隐藏。可见性由后端项目级能力位端点驱动
   （GET /api/projects/:id/observation-capabilities，REQ-2026-1769 be 交付）：
   视图挂载时按当前项目读取 capabilities.teamEfficiency.visible；端点不可用/异常/形状非法
   → 优雅降级为本安全缺省（隐藏 + URL 直达兜底提示，AC2）；切换项目视图重挂载按新项目重读（AC9）。
   E04 交付后由 manager 级开关按项目开放，页签/兜底逻辑不变。 */
const PO_TEAM_EFFICIENCY_CAP = false;

/* 页签定义（顺序冻结；full=全宽独立于执行选择；cap=能力位门控） */
const PO_TABS = [
  { key: 'task',   label: uiText('任务观测') },
  { key: 'replay', label: uiText('子任务回放') },
  { key: 'review', label: uiText('复盘报告') },
  { key: 'team',   label: uiText('团队效能'), cap: 'teamEfficiency' },
  { key: 'batch',  label: uiText('执行批次对比'), full: true },
  { key: 'duty',   label: uiText('TL 职责差异') },
  // REQ-2026-1771（E02）additive：执行统计全宽页签（追加末位，既有页签顺序与行为逐字不变）
  { key: 'stats',  label: uiText('执行统计'), full: true },
  // REQ-2026-1777（E08）additive：评审修复证据全宽页签（追加末位，既有页签顺序与行为逐字不变）
  { key: 'evidence', label: uiText('评审修复证据'), full: true },
  // REQ-2026-1776（E07）additive：协作归因全宽页签（追加末位，既有页签顺序与行为逐字不变）
  { key: 'attribution', label: uiText('协作归因'), full: true },
  // REQ-2026-1778（E09）additive：优化建议全宽页签（追加末位，既有页签顺序与行为逐字不变）
  { key: 'suggest', label: uiText('优化建议'), full: true },
];
const PO_TAB_KEYS = PO_TABS.map(t => t.key);

/* REQ-2026-1776（E07）缺陷修复：宿主实例序号（模块级，跨调用共享）。
   HDLoader 异步 bundle 下，初始加载期连续 render() 会把多次宿主调用排队到 bundle 加载后
   依次执行；runViewTeardowns 早已跑完、注册表机会式清理又会摘除未挂载实例的 teardown，
   被取代实例因此永不 disposed，其 #workspace 滚动监听以过期页签参数覆写 URL。
   序号守卫：仅最新实例可写 URL（syncPoUrl 单收口）/视为存活（viewAlive）；
   被取代实例的滚动监听在下次触发时自摘。单实例路径行为逐字不变。 */
let poInstanceSeq = 0;

/* 团队任务状态 → 徽标色调（与 views-req-team-task.js TEAM_TASK_TONE 同口径，独立声明避免跨 bundle 依赖） */
const PO_TASK_TONE = {
  pending: 'amber', running: 'cyan', paused: 'amber', blocked: 'red',
  pending_review: 'purple', completed: 'green', failed: 'red', cancelled: 'gray',
};

/* 执行列表排序优先级（AC3：运行中、阻塞优先）；数值越小越靠前 */
function poExecPriority(taskStatus) {
  if (taskStatus === 'running') return 0;
  if (taskStatus === 'blocked') return 1;
  if (taskStatus === 'paused' || taskStatus === 'queued') return 2;
  if (taskStatus === 'round_done') return 3;
  if (taskStatus === 'success' || taskStatus === 'error') return 4;
  return 5; // none / 未知
}

/* 子任务状态 → 徽标色调（与 views-stage-pipeline.js SP_SUBTASK_TONE 同口径；缺失回落 gray） */
function poSubtaskTone(status) {
  if (typeof SP_SUBTASK_TONE !== 'undefined' && SP_SUBTASK_TONE[status]) return SP_SUBTASK_TONE[status];
  return 'gray';
}

/* 时长格式化（复用 spFmtDur；null/非数值 → 「未知」，绝不显 0） */
function poDur(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return uiText('未知');
  return (typeof spFmtDur === 'function') ? spFmtDur(ms) : String(Math.floor(ms / 1000)) + 's';
}

/* 事件是否归属某角色（按 payload.agentRole 精确匹配；全部角色恒 true） */
function poEventRole(ev) { return (ev && ev.payload && ev.payload.agentRole) || ''; }

/* 节点是否异常（终态失败/阻塞，或段内出现阻塞事件）——供「跳回任务观测」入口判定 */
function poNodeAbnormal(st) {
  if (!st) return false;
  if (st.currentStatus === 'failed' || st.currentStatus === 'blocked') return true;
  return (st.segments || []).some(seg => (seg.events || []).some(ev => ev && ev.type === 'subtask_fallback_blocked'));
}

/* 节点是否有任意事件（无事件 → 「数据缺失」标记，AC5） */
function poNodeHasEvents(st) {
  return (st.segments || []).some(seg => Array.isArray(seg.events) && seg.events.length > 0);
}

/* 段内验收证据：首个 subtask_accepted 事件（冻结 EVENT_LABELS「验收」）；无 → null（显「数据缺失」） */
function poAcceptEvent(seg) {
  return (seg.events || []).find(ev => ev && ev.type === 'subtask_accepted') || null;
}

/* ==================== 视图主体 ==================== */
Views.productionObservation = async function (pid) {
  /* E07 缺陷修复：实例序号必须在首个 await 之前赋值——挂载顺序=render 顺序，
     与 app.js renderSeq 的 paint 守卫同序；若在 await 后赋值则反映续体完成序，
     被 paint 的宿主可能误判自己被取代（contentHost 空挂）。 */
  const poInstance = ++poInstanceSeq;
  /* 项目上下文（batchCompare/cicdStation 先例）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  if (state.projectId !== proj.id) {
    state.projectId = proj.id;
    localStorage.setItem('hd-project', String(proj.id));
    buildProjSwitch();
    buildSidebar();
  }
  const projectId = proj.id;

  /* ---------- URL 还原（AC8：tab/req/round/attempt/scroll + 批次对比筛选参数） ---------- */
  const q0 = currentQuery();
  const wantTab = PO_TAB_KEYS.includes(q0.get('tab')) ? q0.get('tab') : 'task';
  const wantReq = q0.get('req') || '';
  const wantRound = Number(q0.get('round')) || null;
  const wantAttempt = Number(q0.get('attempt')) || null;
  const wantScroll = Number(q0.get('scroll')) || 0;
  /* REQ-2026-1772（E03，AC3）：回放子任务深链参数（角色定位链接只读直达）——挂载期捕获，
     URL 同步保留（syncPoUrl 重写不丢弃）；切执行后失配自然不命中（诚实降级） */
  const wantSub = q0.get('sub') || '';
  const BATCH_KEYS = ['a', 'b', 'team', 'since', 'until'];
  /* REQ-2026-1773（E04）：团队效能页签筛选参数（team/preset/since/until/sample/page/sel）。
     与批次对比共享 team/since/until 键但页签互斥——URL 仅含当前页签参数，挂载按目标页签提取，
     避免团队筛选串入批次对比（切页签时 syncPoUrl 重写为当前页签参数）。 */
  const TEAM_KEYS = ['team', 'preset', 'since', 'until', 'sample', 'page', 'sel'];
  let batchQs = '';
  let teamQs = '';
  {
    const parts = [];
    const keys = wantTab === 'team' ? TEAM_KEYS : BATCH_KEYS;
    keys.forEach(k => { const v = q0.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); });
    if (wantTab === 'team') teamQs = parts.join('&'); else batchQs = parts.join('&');
  }
  /* REQ-2026-1771（E02）additive：执行统计页签 URL 参数（statsReq，batch 同款范式） */
  const STATS_KEYS = ['statsReq'];
  let statsQs = '';
  {
    const parts = [];
    STATS_KEYS.forEach(k => { const v = q0.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); });
    statsQs = parts.join('&');
  }
  /* REQ-2026-1777（E08）additive：评审修复证据页签 URL 参数（evType/evStatus/evPage，stats 同款范式） */
  const EVIDENCE_KEYS = ['evType', 'evStatus', 'evPage'];
  let evidenceQs = '';
  {
    const parts = [];
    EVIDENCE_KEYS.forEach(k => { const v = q0.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); });
    evidenceQs = parts.join('&');
  }
  /* REQ-2026-1776（E07）additive：协作归因页签 URL 参数（attrReq/attrExcl，stats 同款范式） */
  const ATTR_KEYS = ['attrReq', 'attrExcl'];
  let attrQs = '';
  {
    const parts = [];
    ATTR_KEYS.forEach(k => { const v = q0.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); });
    attrQs = parts.join('&');
  }
  /* REQ-2026-1778（E09）additive：优化建议页签 URL 参数（sugReq/sugState/sugDecision，stats 同款范式） */
  const SUGGEST_KEYS = ['sugReq', 'sugState', 'sugDecision'];
  let suggestQs = '';
  {
    const parts = [];
    SUGGEST_KEYS.forEach(k => { const v = q0.get(k); if (v) parts.push(k + '=' + encodeURIComponent(v)); });
    suggestQs = parts.join('&');
  }
  /* TL 职责差异页签团队选择（REQ-2026-1774 E05；URL 还原/分享） */
  let dutyTeam = q0.get('dutyTeam') || '';

  /* ---------- 共享执行选择上下文（前三页签共用；切页签不漂移，AC4） ---------- */
  const sel = { reqCode: wantReq || null, reqObj: null, roundNo: null, attempt: null, taskId: null, channel: null };
  let curStats = null;          // 当前需求 round-stats（轮次/尝试选择器数据源）
  /* REQ-2026-1772（E03，AC4）：URL 还原/历史进入指定的轮次/尝试失配 → 提示选择执行，
     绝不静默回落最新轮次；列表点选等无指定参数的显式新选择仍默认最新轮（语义不变） */
  let roundMismatch = false;
  let execItems = [];           // 执行列表（项目需求 mapLocalReq 同构）
  let currentTab = wantTab;   // 初始即目标页签（首帧页签栏高亮正确，避免 task→目标闪烁）
  /* 团队效能能力位（本项目挂载期实时态）：安全缺省=隐藏；loadTeamCap 按后端能力位更新，
     端点异常保持缺省（优雅降级，AC2）；视图级 AbortController + viewAlive 守卫丢弃迟到响应（AC7/AC9） */
  let teamCap = PO_TEAM_EFFICIENCY_CAP;
  let roleFilter = '';          // 任务观测事件角色筛选（''=全部）
  let reviewSelId = null;       // 复盘报告当前选中版本 id

  /* 竞态守卫：各页签独立序号 + 视图级 AbortController（切换执行/离开视图丢弃迟到响应，AC7） */
  let taskSeq = 0, replaySeq = 0, reviewSeq = 0, statsSeq = 0;
  let viewAbort = new AbortController();
  let taskAbort = null;
  /* 返修缺陷#1（AC8）：视图销毁旗标 + 存活判定改用 disposed+路径（不依赖 wrap.isConnected）。
     async 视图由 render() 先 paint Loading 占位、Promise resolve 后才接入 wrap；冷直连/刷新时挂载 IIFE
     及各页签首个 await 的落定可能早于 paint，此刻 wrap.isConnected 恒 false——若以 isConnected 守卫会早退，
     令 batch 冷直连永久卡「页面加载中…」、复盘/执行列表初始化被丢弃。render() 导航即 runViewTeardowns
     置 disposed，故 disposed+路径是 paint 无关的正确存活信号（迟到响应/离开视图仍被丢弃，AC7/AC9 语义不变）。 */
  let disposed = false;
  const PO_POLL = 'prod-obs-task:' + projectId;
  const obsPath = '/projects/' + projectId + '/observation';
  const viewAlive = () => !disposed && poInstance === poInstanceSeq && currentPath() === obsPath;
  const selKey = () => [sel.reqCode || '', sel.roundNo == null ? '' : sel.roundNo,
    sel.attempt == null ? '' : sel.attempt, sel.taskId || ''].join(':');

  /* ---------- URL 同步（replaceState 不触发 hashchange/render；syncReqFilterUrl 先例） ---------- */
  function syncPoUrl() {
    if (poInstance !== poInstanceSeq) return; // E07 缺陷修复：被取代实例不得覆写 URL（单收口）
    const parts = ['tab=' + currentTab];
    if (sel.reqCode) parts.push('req=' + encodeURIComponent(sel.reqCode));
    if (sel.roundNo != null) parts.push('round=' + sel.roundNo);
    if (sel.attempt != null) parts.push('attempt=' + sel.attempt);
    if (currentTab === 'replay' && wantSub) parts.push('sub=' + encodeURIComponent(wantSub));
    const ws = document.getElementById('workspace');
    if (ws && ws.scrollTop > 0) parts.push('scroll=' + Math.round(ws.scrollTop));
    if (currentTab === 'batch' && batchQs) parts.push(batchQs);
    if (currentTab === 'stats' && statsQs) parts.push(statsQs);
    if (currentTab === 'evidence' && evidenceQs) parts.push(evidenceQs);
    if (currentTab === 'attribution' && attrQs) parts.push(attrQs);
    if (currentTab === 'suggest' && suggestQs) parts.push(suggestQs);
    if (currentTab === 'duty' && dutyTeam) parts.push('dutyTeam=' + encodeURIComponent(dutyTeam));
    if (currentTab === 'team' && teamQs) parts.push(teamQs);
    try { history.replaceState(null, '', '#' + obsPath + '?' + parts.join('&')); } catch (e) { /* URL 同步失败不影响观测 */ }
  }

  /* ---------- 页头 + 页签栏 + 内容宿主 ---------- */
  const wrap = h('div', { class: 'stack observation-page' });
  /* REQ-2026-1776（E07）缺陷修复：视图销毁注册提前到首个 await 之前——
     初始加载期 app.js 可能连续 render()（登录态恢复/项目联动），异步宿主若仍在 await 中，
     旧实例的 teardown 尚未注册 → runViewTeardowns 无法收口，被取代实例的 #workspace 滚动监听
     泄漏并以过期页签参数覆写 URL（attrExcl 丢失）。提前注册后重渲染即置 disposed+摘监听，
     各 await 续体经 viewAlive()（disposed+路径）早退；teardown 闭包引用的变量均在首个 await
     前的同步段完成初始化，执行时机（下次 render）必晚于同步段，无 TDZ 风险。
     单挂载路径行为与改前逐字一致（注册时机不影响 disposer 语义）。 */
  registerViewTeardown(wrap, () => {
    disposed = true; // 返修缺陷#1：视图销毁旗标（viewAlive 存活判定）
    stopTaskPoll();
    runStatsCleanup(); // REQ-2026-1771（E02）：执行统计页签轮询/在途请求收口
    runEvidenceCleanup(); // REQ-2026-1777（E08）：评审修复证据页签在途请求收口
    runAttrCleanup(); // REQ-2026-1776（E07）：协作归因页签在途请求收口
    runSuggestCleanup(); // REQ-2026-1778（E09）：优化建议页签在途请求收口
    try { viewAbort.abort(); } catch (e) {}
    if (taskAbort) { try { taskAbort.abort(); } catch (e) {} }
    if (ws) ws.removeEventListener('scroll', onWsScroll);
    if (scrollTimer) clearTimeout(scrollTimer);
  });
  const tabBar = h('div', { class: 'tabs observation-tabs', role: 'tablist', 'aria-label': uiText('产线观测页签'),
    onkeydown: e => navigateTabStrip(e) });
  const contentHost = h('div', { class: 'stack', id: 'observation-content', role: 'tabpanel', 'aria-label': uiText('观测结果') });

  function poTabVisible(t) { return !t.cap || (t.cap === 'teamEfficiency' && teamCap); }

  function paintTabBar() {
    const scroll = tabBar.scrollLeft;
    tabBar.innerHTML = '';
    const visible = PO_TABS.filter(poTabVisible);
    const tabStop = visible.find(t => t.key === currentTab) || visible[0];
    visible.forEach(t => {
      const on = currentTab === t.key;
      tabBar.append(h('button', {
        class: on ? 'on' : '', type: 'button', role: 'tab', tabindex: t === tabStop ? '0' : '-1',
        'aria-selected': on ? 'true' : 'false', 'aria-controls': 'observation-content', 'data-po-tab': t.key,
        onclick: () => {
          activateTab(t.key);
          tabBar.querySelector?.('[aria-selected="true"]')?.focus();
        },
      }, t.label));
    });
    tabBar.scrollLeft = scroll;
  }

  wrap.append(pageHead({
    crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId }, { label: uiText('产线观测') }],
    actions: [
      h('button', { class: 'btn ghost', type: 'button', onclick: () => navigate('/projects/' + projectId + '/requirements') },
        icon('back', 16), uiText('返回需求管理')),
    ],
  }));
  wrap.append(tabBar);
  wrap.append(contentHost);

  /* ---------- 执行列表 + 轮次/尝试选择（任务观测左列） ---------- */
  const execSearch = h('input', { class: 'ti', type: 'text', placeholder: uiText('搜索需求编号 / 标题'),
    'aria-label': uiText('搜索需求'), style: 'width:100%',
    oninput: () => paintExecList() });
  const execListHost = h('div', { class: 'stack observation-entries' });
  const roundSelHost = h('div', { class: 'stack', style: 'gap:6px' });

  function paintExecList() {
    const kw = execSearch.value.trim().toLowerCase();
    execListHost.innerHTML = '';
    let rows = execItems.slice();
    if (kw) rows = rows.filter(r => (r.id || '').toLowerCase().includes(kw) || (r.title || '').toLowerCase().includes(kw));
    rows.sort((a, b) => (poExecPriority(a.taskStatus) - poExecPriority(b.taskStatus))
      || (Date.parse(b.sentAt || b.createdAt || 0) - Date.parse(a.sentAt || a.createdAt || 0)));
    if (!rows.length) { execListHost.append(emptyState(kw ? uiText('未找到匹配的需求') : uiText('暂无需求'))); return; }
    rows.slice(0, 100).forEach(r => {
      const on = sel.reqCode === r.id;
      const meta = TASK_BADGE_META[r.taskStatus] || { label: r.taskStatus || uiText('未下发'), tone: 'gray' };
      execListHost.append(h('button', {
        class: 'hd-detail-row', type: 'button', 'data-po-req': r.id,
        'aria-pressed': String(on),
        title: r.title + '（' + r.id + '）',
        onclick: () => selectRequirement(r.id),
      },
        h('div', { class: 'grow' },
          h('b', { class: 'truncate', style: 'font-size:12.5px' }, r.title || r.id),
          h('span', { class: 'hint mono', style: 'font-size:11.5px' }, r.id)),
        badge(meta.label, meta.tone)));
    });
  }

  /* 轮次/尝试选择器（curStats 驱动；无轮次行 → 需求级标注，AC4） */
  function buildRoundAttemptSelectors() {
    roundSelHost.innerHTML = '';
    if (!sel.reqCode) return;
    if (!curStats || !curStats.roundCount) {
      roundSelHost.append(h('div', { class: 'hint', style: 'font-size:12px;line-height:1.6' },
        uiText('该需求无轮次记录，数据来源为需求级（最近一次执行）。')));
      return;
    }
    // REQ-2026-1772（E03，AC4）：失配提示选择（不静默跳最新轮次）
    if (roundMismatch) {
      roundSelHost.append(h('div', { class: 'hint', 'data-po-round-mismatch': '1',
        style: 'font-size:12px;line-height:1.6;color:var(--amber)' },
        uiText('指定的轮次/尝试未匹配，请重新选择执行（不会自动跳转到最新轮次）。')));
    }
    const rounds = curStats.rounds || [];
    const roundSel = select({
      options: (roundMismatch ? [{ value: '', label: uiText('请选择轮次') }] : [])
        .concat(rounds.map(r => ({ value: r.roundNo, label: uiText("第 {0} 轮", r.roundNo) }))),
      value: sel.roundNo,
      onChange: v => {
        const r = rounds.find(x => String(x.roundNo) === String(v));
        if (!r) return;
        roundMismatch = false; // 显式选择解除失配态
        sel.roundNo = r.roundNo; sel.channel = r.channel;
        const ats = r.attempts || [];
        const last = ats[ats.length - 1];
        sel.attempt = last ? last.attempt : null;
        sel.taskId = last ? last.taskId : null;
        buildRoundAttemptSelectors(); syncPoUrl();
        if (currentTab === 'task') loadTaskTab();
      },
    });
    roundSel.setAttribute('aria-label', uiText('选择轮次'));
    const curRound = rounds.find(x => x.roundNo === sel.roundNo);
    const ats = (curRound && curRound.attempts) || [];
    const attemptSel = select({
      options: ats.length ? ats.map(a => ({ value: a.attempt, label: uiText("第 {0} 次尝试", a.attempt) }))
        : [{ value: '', label: uiText('尚未派发') }],
      value: sel.attempt,
      disabled: !ats.length,
      onChange: v => {
        const a = ats.find(x => String(x.attempt) === String(v));
        roundMismatch = false; // 显式选择解除失配态
        sel.attempt = a ? a.attempt : null;
        sel.taskId = a ? a.taskId : null;
        syncPoUrl();
        if (currentTab === 'task') loadTaskTab();
      },
    });
    attemptSel.setAttribute('aria-label', uiText('选择尝试'));
    roundSelHost.append(
      h('div', { class: 'row', style: 'gap:6px;align-items:center' }, h('span', { class: 'hint', style: 'flex:none' }, uiText('轮次')), roundSel),
      h('div', { class: 'row', style: 'gap:6px;align-items:center' }, h('span', { class: 'hint', style: 'flex:none' }, uiText('尝试')), attemptSel));
  }

  /* ---------- 选定需求 → 拉 round-stats → 锁定轮次/尝试/taskId ---------- */
  async function selectRequirement(reqCode, keepRound, keepAttempt, silent) {
    sel.reqCode = reqCode;
    sel.reqObj = execItems.find(r => r.id === reqCode) || null;
    sel.roundNo = null; sel.attempt = null; sel.taskId = null; sel.channel = null;
    curStats = null;
    paintExecList();
    syncPoUrl();
    const seq = ++statsSeq;
    try {
      const stats = await API.getRequirementRoundStats(reqCode, { signal: viewAbort.signal });
      if (seq !== statsSeq || !viewAlive()) return;
      if (stats && stats.roundCount > 0) {
        curStats = stats;
        const rounds = stats.rounds || [];
        const r = rounds.find(x => x.roundNo === keepRound);
        // REQ-2026-1772（E03，AC4）：指定轮次/尝试失配 → 提示选择，不静默跳最新轮次
        const mismatch = (keepRound != null && !r)
          || (r && keepAttempt != null && !(r.attempts || []).some(x => x.attempt === keepAttempt));
        if (mismatch) {
          roundMismatch = true;
          sel.roundNo = null; sel.attempt = null; sel.taskId = null; sel.channel = null;
        } else {
          roundMismatch = false;
          const rr = r || rounds[rounds.length - 1];
          sel.roundNo = rr.roundNo; sel.channel = rr.channel;
          const ats = rr.attempts || [];
          const a = ats.find(x => x.attempt === keepAttempt) || ats[ats.length - 1];
          sel.attempt = a ? a.attempt : null;
          sel.taskId = a ? a.taskId : null;
        }
      } else {
        // 需求级（single/存量无轮次行）：回落最近一次执行标识，明确标注范围（AC4）
        roundMismatch = false;
        curStats = null;
        sel.taskId = (sel.reqObj && (sel.reqObj.teamTaskId || sel.reqObj.lastExecTaskId)) || null;
        sel.channel = (sel.reqObj && sel.reqObj.lastExecChannel) || (sel.reqObj && sel.reqObj.teamTaskId ? 'team' : null);
      }
      buildRoundAttemptSelectors();
      syncPoUrl();
      if (!silent && currentTab === 'task') loadTaskTab();
    } catch (e) {
      if ((e && e.aborted) || seq !== statsSeq || !viewAlive()) return;
      toast(uiText("轮次数据加载失败：{0}", (e && e.message || e)), 'red');
      buildRoundAttemptSelectors();
    }
  }

  /* ==================== 任务观测页签 ==================== */
  const taskLeft = h('div', { class: 'stack observation-list' });
  const taskRight = h('div', { class: 'stack observation-detail' });
  const taskHeaderHost = h('div');
  const taskObsHost = h('div');
  const taskEventsHost = h('div');
  const taskRoleSelHost = h('div', { class: 'row', style: 'gap:6px;align-items:center;margin-bottom:6px' });

  function buildTaskLeft() {
    taskLeft.innerHTML = '';
    taskLeft.append(panel({
      title: uiText('执行列表'), sub: uiText('运行中 / 阻塞优先'),
      body: [execSearch, execListHost,
        h('div', { class: 'observation-rounds' }, roundSelHost)],
    }));
  }

  /* 事件角色筛选下拉（选项来自事件 payload.agentRole 去重；切换仅重绘事件列表，零请求） */
  function buildRoleFilter(events) {
    taskRoleSelHost.innerHTML = '';
    const roles = Array.from(new Set(events.map(poEventRole).filter(Boolean))).sort();
    const selEl = select({
      options: [{ value: '', label: uiText('全部角色') }].concat(roles.map(r => ({ value: r, label: r }))),
      value: roleFilter,
      onChange: v => { roleFilter = v; paintEvents(events); },
    });
    selEl.setAttribute('aria-label', uiText('按角色筛选事件'));
    taskRoleSelHost.append(h('span', { class: 'hint', style: 'flex:none' }, uiText('按角色筛选')), selEl,
      h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('（事件为需求级时间线）')));
  }

  function paintEvents(events) {
    taskEventsHost.innerHTML = '';
    const rows = roleFilter ? events.filter(ev => poEventRole(ev) === roleFilter) : events;
    if (!rows.length) { taskEventsHost.append(emptyState(roleFilter ? uiText('该角色暂无事件') : uiText('暂无事件记录'))); return; }
    const list = h('div', { class: 'stack', style: 'gap:2px;max-height:360px;overflow-y:auto' });
    rows.slice(0, 200).forEach(ev => {
      const role = poEventRole(ev);
      list.append(h('div', { style: 'display:flex;gap:8px;align-items:baseline;font-size:12px;line-height:1.6;padding:4px 0;border-bottom:1px dashed var(--line)' },
        h('span', { class: 'mono dim', style: 'flex:none' }, fmtReqTime(ev.at)),
        role ? badge(role, 'gray') : null,
        h('span', { style: 'flex:1;min-width:0;word-break:break-all;color:' + (ev.type === 'agent_error' ? 'var(--red)' : 'var(--ink2)') }, ev.text || ev.type || '')));
    });
    taskEventsHost.append(list);
  }

  /* 任务观测右列：状态/角色头 + 观测（用量/日志/Trace，Trace 复用 obsTraceTable）+ 事件 */
  async function loadTaskTab() {
    stopTaskPoll();
    if (!sel.reqCode) {
      taskHeaderHost.innerHTML = ''; taskObsHost.innerHTML = ''; taskEventsHost.innerHTML = ''; taskRoleSelHost.innerHTML = '';
      taskRight.replaceChildren(emptyState(uiText('请在执行列表选择需求，查看执行详情')));
      return;
    }
    // REQ-2026-1772（E03，AC4）：指定轮次/尝试失配且未显式选定 → 提示选择，不静默按最新轮次加载
    if (roundMismatch && !sel.taskId) {
      taskHeaderHost.innerHTML = ''; taskObsHost.innerHTML = ''; taskEventsHost.innerHTML = ''; taskRoleSelHost.innerHTML = '';
      taskRight.replaceChildren(emptyState(uiText('未找到指定的轮次或尝试，请在执行列表重新选择')));
      return;
    }
    const seq = ++taskSeq;
    if (taskAbort) taskAbort.abort();
    taskAbort = new AbortController();
    const signal = taskAbort.signal;
    const taskId = sel.taskId;
    taskRight.replaceChildren(Loading(uiText('观测数据加载中…')));
    try {
      const dP = API.getRequirement(sel.reqCode, { signal }).catch(e => ({ __err: e }));
      const obsP = taskId
        ? API.getExecObservation(sel.reqCode, taskId, undefined, { signal, timeoutMs: 35000 }).catch(e => ({ __err: e }))
        : Promise.resolve(null);
      const ttP = taskId && sel.channel === 'team'
        ? API.getRequirementTeamTask(sel.reqCode, taskId, { signal }).catch(e => ({ __err: e }))
        : (taskId && sel.channel === 'solo' ? API.getAgentTask(taskId).catch(e => ({ __err: e })) : Promise.resolve(null));
      const [d, obs, tt] = await Promise.all([dP, obsP, ttP]);
      if (seq !== taskSeq || !viewAlive()) return; // 迟到响应丢弃（AC7）
      if (d && d.__err) throw d.__err;
      if (!d || !d.requirement) throw new Error(uiText('需求详情获取失败'));
      const reqObj = mapLocalReq(d.requirement);
      reqObj.events = (d.events || []).map(e => ({
        time: fmtEvtTime(e.createdAt), text: e.message, type: e.eventType,
        tone: e.eventType === 'agent_error' ? 'red' : 'gray', payload: e.payload || null, at: e.createdAt || null,
      }));
      reqObj.tasks = d.tasks || [];
      sel.reqObj = reqObj;

      /* 状态/角色头 */
      taskHeaderHost.innerHTML = '';
      const ttOk = tt && !tt.__err;
      const teamTask = ttOk && tt.teamTask ? tt.teamTask : null;
      const soloTask = ttOk && tt.task ? tt.task : null;
      const statusLabel = teamTask ? (HDLocale.label(teamTask.statusLabel) || teamTask.status)
        : soloTask ? (soloTask.status === 'success' ? uiText('成功') : soloTask.status === 'running' ? uiText('执行中') : uiText('失败'))
        : (taskId ? uiText('未知') : uiText('未派发'));
      const statusTone = teamTask ? (PO_TASK_TONE[teamTask.status] || 'gray')
        : soloTask ? (soloTask.status === 'success' ? 'green' : soloTask.status === 'running' ? 'cyan' : 'red') : 'gray';
      const scopeNote = curStats && curStats.roundCount
        ? uiText("执行级 · 第 {0} 轮第 {1} 次尝试", sel.roundNo, sel.attempt)
        : uiText('数据来源为需求级（无轮次记录，展示最近一次执行）');
      const procAgent = teamTask ? (teamTask.processingAgent || teamTask.currentProcessingAgent || '') : '';
      const statusBadge = badge(statusLabel, statusTone);
      statusBadge.setAttribute('data-po-status', '1');
      taskHeaderHost.append(panel({
        title: uiText('执行状态'),
        body: [h('div', { class: 'stack', style: 'gap:6px' },
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' },
            h('b', null, reqObj.title || reqObj.id),
            h('a', { class: 'mono hint', style: 'font-size:12px', onclick: () => navigate(reqDetailPath(reqObj)) }, reqObj.id),
            badge(sel.channel === 'team' ? uiText('团队') : sel.channel === 'solo' ? uiText('单兵') : '—', 'purple'),
            statusBadge,
            (teamTask && teamTask.processing !== false) || (soloTask && soloTask.status === 'running') ? spinner() : null),
          h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center;font-size:12.5px' },
            h('span', { class: 'dim' }, uiText('任务 ID')), taskId ? copyChip(taskId) : h('span', { class: 'dim' }, uiText('—（尚未派发）'))),
          procAgent ? h('div', { style: 'font-size:12.5px' }, h('span', { class: 'dim' }, uiText('当前处理：')), String(procAgent)) : null,
          h('div', { class: 'hint', style: 'font-size:12px' }, scopeNote))],
      }));

      /* 观测体（用量/日志/Trace；Trace 经 obsTraceSectionBlock→obsTraceTable 复用） */
      taskObsHost.innerHTML = '';
      if (!taskId) {
        taskObsHost.append(emptyState(uiText('该执行尚未派发任务，暂无观测数据')));
      } else if (obs && obs.__err) {
        taskObsHost.append(panel({ title: uiText('观测'), body: [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("观测查询失败：{0} ", (obs.__err.message || obs.__err)),
          h('button', { class: 'btn sm', type: 'button', onclick: () => loadTaskTab() }, uiText('重试')))] }));
      } else if (obs) {
        taskObsHost.append(panel({ title: uiText('观测'), sub: uiText('按任务绑定查询原环境 · 用量 / 日志 / Trace'),
          body: renderExecObservation(obs, reqObj, taskId) }));
      }

      /* 事件（按角色筛选） */
      buildRoleFilter(reqObj.events);
      paintEvents(reqObj.events);

      taskRight.replaceChildren(taskHeaderHost, taskObsHost,
        panel({ title: uiText('事件时间线'), body: [taskRoleSelHost, taskEventsHost] }));

      /* 运行中 → 启动实时轮询（离开页签/终态即停，AC7） */
      const running = (teamTask && teamTask.processing !== false) || (soloTask && soloTask.status === 'running');
      if (running) startTaskPoll();
    } catch (e) {
      if ((e && e.aborted) || seq !== taskSeq || !viewAlive()) return;
      taskRight.replaceChildren(ErrorState({ title: uiText('观测加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => loadTaskTab() }));
    }
  }

  /* 任务观测实时轮询（PollHub view scope；页签切换手动 unregister；终态自停） */
  function startTaskPoll() {
    PollHub.register(PO_POLL, {
      intervalMs: 5000, immediate: false, scope: 'view',
      fn: async () => {
        if (currentTab !== 'task' || !viewAlive() || !sel.taskId) { stopTaskPoll(); return; }
        const seq = taskSeq;
        try {
          const tt = sel.channel === 'team'
            ? (await API.getRequirementTeamTask(sel.reqCode, sel.taskId, { signal: viewAbort.signal })).teamTask
            : (await API.getAgentTask(sel.taskId)).task;
          if (seq !== taskSeq || !viewAlive() || currentTab !== 'task') return;
          const running = tt && (tt.processing !== false || tt.status === 'running');
          if (!running) { stopTaskPoll(); loadTaskTab(); return; } // 终态 → 停轮询并整段刷新
          // 运行中：仅刷新状态头徽标（轻量，不重拉观测/事件，避免版面抖动）
          const statusEl = taskHeaderHost.querySelector('[data-po-status]');
          if (statusEl && tt.statusLabel) statusEl.textContent = HDLocale.label(tt.statusLabel);
        } catch (e) {
          if (e && e.aborted) return;
          throw e; // PollHub 退避治理
        }
      },
    });
  }
  function stopTaskPoll() { PollHub.unregister(PO_POLL); }

  function renderTaskTab(host) {
    buildTaskLeft();
    paintExecList();
    buildRoundAttemptSelectors();
    ensureExecList(); // 懒加载执行列表（切回本页签时若未加载则补拉）
    host.replaceChildren(h('div', { class: 'observation-layout' }, taskLeft, taskRight));
    loadTaskTab();
  }

  /* ==================== 子任务回放页签 ==================== */
  /* 三段明细行：等待 / 执行 / 验收（验收取 subtask_accepted 事件，无 → 数据缺失，AC5） */
  function poSegDetail(seg) {
    const acc = poAcceptEvent(seg);
    const cell = (label, node) => h('div', { style: 'flex:1;min-width:120px' },
      h('div', { class: 'dim', style: 'font-size:11.5px;margin-bottom:2px' }, label), node);
    return h('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;padding:6px 0' },
      cell(uiText('等待'), h('span', { class: 'mono', style: 'font-size:12.5px' }, poDur(seg.waitingMs))),
      cell(uiText('执行'), h('span', { class: 'mono', style: 'font-size:12.5px' }, poDur(seg.executionMs))),
      cell(uiText('验收'), acc
        ? h('span', { class: 'mono', style: 'font-size:12.5px', title: replayTimeTitle(acc.at) }, replayTimeText(acc.at))
        : badge(uiText('数据缺失'), 'gray')));
  }

  function poReplayNode(st) {
    const abnormal = poNodeAbnormal(st);
    const hasEvents = poNodeHasEvents(st);
    const role = (st.segments && st.segments[0] && st.segments[0].roleLabel) || '';
    const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px' },
      h('span', { style: 'font-weight:600;font-size:13px;word-break:break-all' }, st.currentTitle || st.subTaskId || uiText('（未命名）')),
      badge(st.currentStatusLabel || st.currentStatus || uiText('未知'), poSubtaskTone(st.currentStatus)),
      role ? badge(role, 'gray') : null,
      copyChip(st.subTaskId),
      !hasEvents ? badge(uiText('数据缺失'), 'amber') : null,
      h('span', { class: 'spacer' }),
      abnormal ? h('button', { class: 'btn sm', type: 'button', title: uiText('返回该执行的任务观测视图'),
        onclick: () => activateTab('task') }, icon('hd-inspect', 14), uiText('返回任务观测')) : null);
    const segs = h('div', { style: 'padding:0 10px 8px' },
      (st.segments || []).map(seg => h('div', { style: 'border-top:1px dashed var(--line)' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 0;font-size:12px' },
          h('b', null, uiText("指派 #{0}", seg.index)),
          badge(subtaskReplayBoundaryLabel(seg.boundaryKind), SUBTASK_REPLAY_BOUNDARY_TONE[seg.boundaryKind] || 'gray'),
          h('span', { class: 'mono dim', title: replayTimeTitle(seg.assignmentAt) }, replayTimeText(seg.assignmentAt)),
          seg.roleLabel ? h('span', { class: 'dim' }, seg.roleLabel) : null),
        poSegDetail(seg),
        (seg.events || []).length
          ? h('div', { style: 'display:flex;flex-direction:column;gap:2px;margin-top:4px' },
              seg.events.map(ev => h('div', { style: 'display:flex;gap:8px;font-size:11.5px;line-height:1.6;align-items:baseline' },
                h('span', { class: 'mono dim', style: 'flex:none', title: replayTimeTitle(ev.at) }, replayTimeText(ev.at)),
                h('span', { style: 'flex:none;font-weight:600' }, ev.label || ev.type),
                replayEventContentNote(ev.content))))
          : h('div', { class: 'dim', style: 'font-size:11.5px' }, uiText('暂无事件记录')))));
    return h('div', { class: 'replay-entry',
      'data-sub-id': st.subTaskId || '' }, head, segs);
  }

  async function renderReplayTab(host) {
    if (!sel.reqCode || !sel.taskId) { host.replaceChildren(emptyState(uiText('请先在「任务观测」选择一次已派发的执行'))); return; }
    if (sel.channel !== 'team') { host.replaceChildren(emptyState(uiText('子任务回放仅适用于团队执行（当前为单兵或未知通道）'))); return; }
    host.replaceChildren(Loading(uiText('子任务回放加载中…')));
    const seq = ++replaySeq;
    try {
      const r = await API.getSubtaskReplay(sel.reqCode, sel.taskId, null, 1, 50, { signal: viewAbort.signal });
      if (seq !== replaySeq || !viewAlive()) return;
      const subtasks = (r && r.subtasks) || [];
      if (!subtasks.length) { host.replaceChildren(emptyState(uiText('暂无子任务回放记录'))); return; }
      const nodes = h('div', { class: 'stack', style: 'gap:10px' }, subtasks.map(poReplayNode));
      /* REQ-2026-1772（E03，AC3）：?sub=<subTaskId> 深链定位（角色定位链接只读直达）——
         命中节点描边提亮 + 滚入视野；未命中不报错不造节点（诚实降级） */
      const wantSubQ = wantSub || currentQuery().get('sub');
      if (wantSubQ) {
        const esc = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(wantSubQ) : wantSubQ.replace(/["\\]/g, '\\$&');
        const target = nodes.querySelector('[data-sub-id="' + esc + '"]');
        if (target) {
          target.style.borderColor = 'var(--cyan)';
          target.setAttribute('data-po-sub-target', '1');
          setTimeout(() => { if (target.isConnected) target.scrollIntoView({ block: 'center', behavior: 'smooth' }); }, 60);
        }
      }
      host.replaceChildren(panel({
        title: uiText('子任务回放'), sub: uiText('节点时间线 · 等待 / 执行 / 验收三段明细（只读）'),
        body: [
          r.degradedNote ? h('div', { role: 'status', style: 'color:var(--amber);font-size:12.5px;line-height:1.6;margin-bottom:8px' }, r.degradedNote) : null,
          h('div', { class: 'hint', style: 'font-size:12px;margin-bottom:8px' },
            uiText("执行级 · 第 {0} 轮第 {1} 次尝试 · 任务 {2}", sel.roundNo, sel.attempt, sel.taskId)),
          nodes],
      }));
    } catch (e) {
      if ((e && e.aborted) || seq !== replaySeq || !viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('回放加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderReplayTab(host) }));
    }
  }

  /* ==================== 复盘报告页签 ==================== */
  function renderReviewVersions(host, reviews) {
    // reviews 最新在前；默认最新匹配版本；切换历史版本回看对应报告与证据（AC6）
    if (!reviewSelId || !reviews.some(rv => rv.id === reviewSelId)) reviewSelId = reviews[0].id;
    const verSel = select({
      options: reviews.map(rv => ({ value: rv.id, label: '#' + rv.id + ' · ' + fmtEvtTime(rv.createdAt) + ' · ' + (rv.status === 'success' ? uiText('成功') : rv.status === 'running' ? uiText('进行中') : uiText('失败')) })),
      value: reviewSelId,
      onChange: v => { reviewSelId = Number(v); paintReviewBody(); },
    });
    verSel.setAttribute('aria-label', uiText('选择复盘版本'));
    const bodyHost = h('div');
    function paintReviewBody() {
      const rv = reviews.find(x => x.id === reviewSelId);
      bodyHost.innerHTML = '';
      if (rv) bodyHost.append(reviewReportBlock(rv, sel.reqObj, { hideTrigger: true }));
    }
    host.replaceChildren(panel({
      title: uiText('复盘报告'), sub: uiText('最新匹配报告 + 历史版本 · 打开/刷新不触发生成'),
      actions: [
        h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新（不触发生成）'),
          onclick: () => {
            // REQ-2026-1772（E03）：显式刷新失效执行级分析缓存（一次拉取缓存的显式刷新出口）；复盘列表恒重拉
            if (typeof aaInvalidateExecution === 'function' && sel.reqCode) {
              aaInvalidateExecution(sel.reqCode, sel.taskId, reviewSelId);
            }
            renderReviewTab(host);
          } }, icon('hd-refresh', 14), uiText('刷新')),
        h('button', { class: 'btn sm', type: 'button', title: uiText('显式发起复盘（沿用既有确认漏斗）'),
          onclick: () => triggerRequirementReview(sel.reqObj) }, icon('chart', 14), uiText('生成复盘')),
      ],
      body: [
        h('div', { class: 'row', style: 'gap:6px;align-items:center;margin-bottom:10px' },
          h('span', { class: 'hint', style: 'flex:none' }, uiText('版本')), verSel,
          h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("（共 {0} 个匹配版本）", reviews.length))),
        bodyHost],
    }));
    paintReviewBody();
  }

  async function renderReviewTab(host) {
    if (!sel.reqCode || !sel.reqObj) { host.replaceChildren(emptyState(uiText('请先在「任务观测」选择一条需求'))); return; }
    host.replaceChildren(Loading(uiText('复盘报告加载中…')));
    const seq = ++reviewSeq;
    try {
      // 返修缺陷#2（AC6）：GET /requirements/:id/reviews 后端 idParam=z.coerce.number() 仅接受数字 ID，
      // 传需求 code 恒 400（Expected number, received nan）。改传数字 localId（mapLocalReq 已承载），
      // 对齐既有详情抽屉 views-agent-review.js 的 req.localId 口径。
      const d = await API.listRequirementReviews(sel.reqObj.localId);
      if (seq !== reviewSeq || !viewAlive()) return;
      const all = (d && (d.reviews || d.items)) || [];
      // 执行级锁定：仅匹配当前执行 teamTaskId 的报告（AC4 不漂移）；需求级（无 taskId）展示全部并标注范围
      const matching = sel.taskId ? all.filter(rv => rv.teamTaskId === sel.taskId) : all;
      const scopeNote = sel.taskId
        ? uiText("执行级 · 第 {0} 轮第 {1} 次尝试（仅匹配该执行的复盘）", sel.roundNo, sel.attempt)
        : uiText('数据来源为需求级（无轮次记录，展示该需求全部复盘）');
      if (!matching.length) {
        host.replaceChildren(panel({ title: uiText('复盘报告'), body: [
          h('div', { class: 'hint', style: 'font-size:12px;margin-bottom:8px' }, scopeNote),
          emptyState(uiText('该执行暂无复盘报告'),
            h('button', { class: 'btn sm', type: 'button', onclick: () => triggerRequirementReview(sel.reqObj) }, icon('chart', 14), uiText('生成复盘'))),
        ] }));
        return;
      }
      reviewSelId = null; // 重置到最新匹配版本
      renderReviewVersions(host, matching);
    } catch (e) {
      if ((e && e.aborted) || seq !== reviewSeq || !viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('复盘报告加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderReviewTab(host) }));
    }
  }

  /* 兼容未开放团队效能的产线和失效的历史链接。 */
  function renderTeamFallback(host) {
    host.replaceChildren(emptyState(uiText('当前产线暂时无法查看团队效能，可前往任务观测查看单次执行。'),
      h('button', { class: 'btn', type: 'button', onclick: () => activateTab('task') }, uiText('前往任务观测'))));
  }

  /* ==================== 团队效能页签（REQ-2026-1773 E04 全宽复用 Views.teamEfficiency） ====================
     能力位开放后渲染真实内容（四卡/角色表/样本列表）。筛选/分页/选中行经 teamQs 闭包保留：
     切页签/原位刷新（activateTab(currentTab)）重渲染时把 teamQs 作为 query 传入还原；
     样本行「打开指定轮次」委托 selectRequirement+activateTab('task')，返回 team 页签不丢状态（AC4）。 */
  async function renderTeamTab(host) {
    host.replaceChildren(Loading(uiText('团队效能加载中…')));
    const embedOpts = {
      skipHead: true,
      query: new URLSearchParams(teamQs),
      onSync: qs => { teamQs = qs; syncPoUrl(); },
      onOpenRound: async (reqCode, roundNo, attempt) => {
        // 先静默锁定执行选择（不抢先渲染），再切任务观测页签按新选择渲染；teamQs 保留团队页签状态
        await selectRequirement(reqCode, roundNo, attempt, true);
        if (!viewAlive()) return;
        activateTab('task');
      },
    };
    try {
      const view = await Views.teamEfficiency(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'team') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('团队效能加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderTeamTab(host) }));
    }
  }

  /* ---------- 能力位接线（REQ-2026-1769 集成层）：按本项目读后端能力位决定团队效能可见性 ----------
     挂载期一次 chrome 级只读请求（非页签数据，不阻塞首屏）；成功仅 visible===true 才开放；
     端点不可用/异常/形状非法 → 保持安全缺省（隐藏+兜底，AC2）；viewAlive 守卫丢弃离开视图/
     切换项目后的迟到响应（AC7/AC9）；到达后重绘页签栏，若正停留在 team 页签则按新能力位重渲染。 */
  async function loadTeamCap() {
    try {
      const r = await API.getObservationCapabilities(projectId, { signal: viewAbort.signal });
      if (!viewAlive()) return;
      const cap = r && r.capabilities && r.capabilities.teamEfficiency;
      teamCap = !!(cap && cap.visible === true);
    } catch (e) {
      if (!viewAlive()) return;
      teamCap = PO_TEAM_EFFICIENCY_CAP; // 优雅降级：隐藏 + URL 直达兜底
    }
    paintTabBar();
    if (currentTab === 'team') activateTab('team');
  }

  /* ==================== 执行批次对比页签（全宽复用 Views.batchCompare） ==================== */
  async function renderBatchTab(host) {
    host.replaceChildren(Loading(uiText('批次对比加载中…')));
    const batchQuery = new URLSearchParams();
    BATCH_KEYS.forEach(k => { const v = currentQuery().get(k); if (v) batchQuery.set(k, v); });
    const embedOpts = {
      skipHead: true,
      query: batchQuery,
      onSync: batchPath => {
        const qi = batchPath.indexOf('?');
        batchQs = qi >= 0 ? batchPath.slice(qi + 1) : '';
        syncPoUrl();
      },
    };
    try {
      const view = await Views.batchCompare(projectId, embedOpts);
      // 返修缺陷#1（AC8）：viewAlive 已 paint 无关（disposed+路径），冷直连本 await 早于 paint 落定也不早退
      if (!viewAlive() || currentTab !== 'batch') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('批次对比加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderBatchTab(host) }));
    }
  }

  /* ==================== 执行统计页签（REQ-2026-1771 E02，全宽复用 Views.prodObsStats） ==================== */
  /* 页签级清理收口：离开 stats 页签/视图销毁时停其轮询并 abort 在途请求（宿主 activateTab/teardown 调用） */
  let statsCleanup = null;
  function runStatsCleanup() {
    if (statsCleanup) { try { statsCleanup(); } catch (e) { /* 单个 disposer 异常不阻断页签切换 */ } statsCleanup = null; }
  }
  async function renderStatsTab(host) {
    host.replaceChildren(Loading(uiText('执行统计加载中…')));
    const statsQuery = new URLSearchParams();
    STATS_KEYS.forEach(k => { const v = currentQuery().get(k); if (v) statsQuery.set(k, v); });
    const embedOpts = {
      skipHead: true,
      query: statsQuery,
      onSync: statsPath => {
        const qi = statsPath.indexOf('?');
        statsQs = qi >= 0 ? statsPath.slice(qi + 1) : '';
        syncPoUrl();
      },
      onCleanup: fn => { statsCleanup = fn; },
    };
    try {
      const view = await Views.prodObsStats(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'stats') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('执行统计加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderStatsTab(host) }));
    }
  }

  /* ==================== 评审修复证据页签（REQ-2026-1777 E08，全宽复用 Views.reviewFixEvidence） ==================== */
  /* 页签级清理收口：离开 evidence 页签/视图销毁时 abort 在途请求（宿主 activateTab/teardown 调用） */
  let evidenceCleanup = null;
  function runEvidenceCleanup() {
    if (evidenceCleanup) { try { evidenceCleanup(); } catch (e) { /* 单个 disposer 异常不阻断页签切换 */ } evidenceCleanup = null; }
  }
  async function renderEvidenceTab(host) {
    host.replaceChildren(Loading(uiText('评审修复证据加载中…')));
    const evidenceQuery = new URLSearchParams();
    EVIDENCE_KEYS.forEach(k => { const v = currentQuery().get(k); if (v) evidenceQuery.set(k, v); });
    const embedOpts = {
      skipHead: true,
      query: evidenceQuery,
      onSync: qs => { evidenceQs = qs; syncPoUrl(); },
      onCleanup: fn => { evidenceCleanup = fn; },
    };
    try {
      const view = await Views.reviewFixEvidence(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'evidence') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('评审修复证据加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderEvidenceTab(host) }));
    }
  }

  /* ==================== 协作归因页签（REQ-2026-1776 E07，全宽复用 Views.prodObsAttribution） ==================== */
  /* 页签级清理收口：离开 attribution 页签/视图销毁时 abort 在途请求（宿主 activateTab/teardown 调用） */
  let attrCleanup = null;
  function runAttrCleanup() {
    if (attrCleanup) { try { attrCleanup(); } catch (e) { /* 单个 disposer 异常不阻断页签切换 */ } attrCleanup = null; }
  }
  async function renderAttributionTab(host) {
    host.replaceChildren(Loading(uiText('协作归因加载中…')));
    const attrQuery = new URLSearchParams();
    ATTR_KEYS.forEach(k => { const v = currentQuery().get(k); if (v) attrQuery.set(k, v); });
    const embedOpts = {
      skipHead: true,
      query: attrQuery,
      isAlive: viewAlive, // E07 缺陷修复：宿主被取代时嵌入视图续体早退（不浪费请求/不写 URL）
      onSync: attrPath => {
        const qi = attrPath.indexOf('?');
        attrQs = qi >= 0 ? attrPath.slice(qi + 1) : '';
        syncPoUrl();
      },
      onCleanup: fn => { attrCleanup = fn; },
    };
    try {
      const view = await Views.prodObsAttribution(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'attribution') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('协作归因加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderAttributionTab(host) }));
    }
  }

  /* ==================== 优化建议页签（REQ-2026-1778 E09，全宽复用 Views.prodObsSuggestions） ==================== */
  /* 页签级清理收口：离开 suggest 页签/视图销毁时 abort 在途请求（宿主 activateTab/teardown 调用） */
  let suggestCleanup = null;
  function runSuggestCleanup() {
    if (suggestCleanup) { try { suggestCleanup(); } catch (e) { /* 单个 disposer 异常不阻断页签切换 */ } suggestCleanup = null; }
  }
  async function renderSuggestTab(host) {
    host.replaceChildren(Loading(uiText('优化建议加载中…')));
    const suggestQuery = new URLSearchParams();
    SUGGEST_KEYS.forEach(k => { const v = currentQuery().get(k); if (v) suggestQuery.set(k, v); });
    const embedOpts = {
      skipHead: true,
      query: suggestQuery,
      isAlive: viewAlive, // 宿主被取代时嵌入视图续体早退（E07 同款守卫）
      onSync: sugPath => {
        const qi = sugPath.indexOf('?');
        suggestQs = qi >= 0 ? sugPath.slice(qi + 1) : '';
        syncPoUrl();
      },
      onCleanup: fn => { suggestCleanup = fn; },
    };
    try {
      const view = await Views.prodObsSuggestions(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'suggest') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('优化建议加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderSuggestTab(host) }));
    }
  }

  /* ==================== TL 职责差异页签（复用 Views.tlDuty，REQ-2026-1774 E05） ====================
     共享执行选择上下文（sel.reqCode，按需求口径分析）；基线维护按团队（dutyTeam 经 URL 还原/分享）。
     取数/竞态/归集/语义分类/标注写均在 Views.tlDuty 内收口；宿主传 reqCode/proj/signal（viewAbort 联动）。 */
  async function renderDutyTab(host) {
    if (!sel.reqCode) { host.replaceChildren(emptyState(uiText('请先在「任务观测」选择一条需求，再查看 TL 职责基线与行为差异。'))); return; }
    host.replaceChildren(Loading(uiText('TL 职责差异加载中…')));
    const embedOpts = {
      reqCode: sel.reqCode,
      taskId: sel.taskId,
      proj,
      signal: viewAbort.signal,
      dutyTeam,
      onDutyTeamSync: teamId => { dutyTeam = teamId || ''; syncPoUrl(); },
    };
    try {
      const view = await Views.tlDuty(projectId, embedOpts);
      if (!viewAlive() || currentTab !== 'duty') return;
      host.replaceChildren(view);
    } catch (e) {
      if (!viewAlive()) return;
      host.replaceChildren(ErrorState({ title: uiText('TL 职责差异加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => renderDutyTab(host) }));
    }
  }

  /* ==================== 页签激活（懒加载 + 停轮询 + URL 同步） ==================== */
  function activateTab(tab) {
    if (!PO_TAB_KEYS.includes(tab)) tab = 'task';
    // REQ-2026-1771（E02）：离开执行统计页签即收口其轮询/在途请求（含 team 兜底早退分支）；
    // 原位刷新（stats→stats）同样先收口旧实例再重挂载
    if (currentTab === 'stats') runStatsCleanup();
    // REQ-2026-1777（E08）：离开评审修复证据页签即收口其在途请求（原位刷新同样先收口旧实例）
    if (currentTab === 'evidence') runEvidenceCleanup();
    // REQ-2026-1776（E07）：离开协作归因页签即收口其在途请求；原位刷新同样先收口旧实例再重挂载
    if (currentTab === 'attribution') runAttrCleanup();
    // REQ-2026-1778（E09）：离开优化建议页签即收口其在途请求；原位刷新同样先收口旧实例再重挂载
    if (currentTab === 'suggest') runSuggestCleanup();
    // 团队效能能力位门控：未开放（含端点异常降级）→ 兜底提示（不报错、不死链，AC2）
    if (tab === 'team' && !teamCap) {
      currentTab = 'team';
      stopTaskPoll();
      paintTabBar();
      syncPoUrl();
      renderTeamFallback(contentHost);
      return;
    }
    currentTab = tab;
    if (tab !== 'task') stopTaskPoll(); // 离开任务观测即停轮询（AC7）
    paintTabBar();
    syncPoUrl();
    contentHost.innerHTML = '';
    if (tab === 'task') renderTaskTab(contentHost);
    else if (tab === 'replay') renderReplayTab(contentHost);
    else if (tab === 'review') renderReviewTab(contentHost);
    else if (tab === 'team') renderTeamTab(contentHost);
    else if (tab === 'batch') renderBatchTab(contentHost);
    else if (tab === 'stats') renderStatsTab(contentHost);
    else if (tab === 'evidence') renderEvidenceTab(contentHost);
    else if (tab === 'attribution') renderAttributionTab(contentHost);
    else if (tab === 'suggest') renderSuggestTab(contentHost);
    else if (tab === 'duty') renderDutyTab(contentHost);
  }

  /* ---------- 执行列表数据（reqlist-full 同键共享 SnapshotHub 缓存；服务端权限过滤为权威，AC9） ---------- */
  async function ensureExecList() {
    if (execItems.length) return;
    try {
      const r = await SnapshotHub.load(SnapshotHub.scopeKey(['reqlist-full', projectId]),
        () => API.listRequirements(projectId), { ttlMs: 10000 });
      if (!viewAlive()) return;
      execItems = ((r.value && r.value.items) || []).map(mapLocalReq);
      paintExecList();
    } catch (e) {
      if (viewAlive()) toast(uiText("执行列表加载失败：{0}", (e && e.message || e)), 'red');
    }
  }

  /* ---------- #workspace 滚动定位（AC8：刷新/分享还原；obsScrollParent 内滚容器口径） ---------- */
  let scrollTimer = null;
  const ws = document.getElementById('workspace');
  function onWsScroll() {
    if (scrollTimer) clearTimeout(scrollTimer);
    scrollTimer = setTimeout(() => {
      // E07 缺陷修复：被取代实例自摘滚动监听（不再写 URL）；存活实例照常同步
      if (poInstance !== poInstanceSeq) { if (ws) ws.removeEventListener('scroll', onWsScroll); return; }
      if (viewAlive()) syncPoUrl();
    }, 300);
  }
  if (ws) ws.addEventListener('scroll', onWsScroll);

  /* ---------- 挂载：先还原执行选择（若有），再激活目标页签，避免空态闪烁；还原 #workspace 滚动 ---------- */
  function restoreScroll() {
    if (wantScroll > 0 && ws) {
      const restore = () => { if (viewAlive()) ws.scrollTop = wantScroll; };
      setTimeout(restore, 0);
      setTimeout(restore, 300);
    }
  }
  paintTabBar();
  contentHost.replaceChildren(Loading(uiText('页面加载中…')));
  void loadTeamCap(); // 能力位 chrome 级只读请求：不阻塞首屏页签数据（AC7），到达后重绘页签栏
  (async () => {
    // 懒加载：仅前三页签（共享执行选择）需要执行列表；batch/team 全宽独立，不预拉执行列表（AC7）
    const needsExec = ['task', 'replay', 'review', 'duty'].includes(wantTab) || !!wantReq;
    if (needsExec) {
      await ensureExecList();
      if (!viewAlive()) return;
      if (wantReq) {
        if (execItems.some(r => r.id === wantReq)) {
          await selectRequirement(wantReq, wantRound, wantAttempt, true); // silent：还原不抢先渲染
        } else {
          sel.reqCode = null; // 分享的需求在当前项目不可见 → 清空选择（服务端权限为权威，AC9）
        }
      }
    }
    // 返修缺陷#1（AC8）：viewAlive 已改 disposed+路径（paint 无关），冷直连 batch/team 不再早退卡占位
    if (!viewAlive()) return;
    activateTab(wantTab);
    restoreScroll();
  })();

  /* 原位刷新（顶栏/侧栏刷新入口）：重激活当前页签（只读，不触发生成） */
  registerViewRefresh(wrap, () => { activateTab(currentTab); });
  /* 视图销毁：已在 wrap 创建后提前注册（REQ-2026-1776 缺陷修复，见页头注释）——
     停轮询 + abort 在途请求 + 移除滚动监听（路由离开/重渲染收口）。 */

  return wrap;
};
