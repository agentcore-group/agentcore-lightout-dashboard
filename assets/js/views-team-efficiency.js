/* ============================================================
   REQ-2026-1773 · 产线观测 E04：团队效能页签（项目级团队效能聚合）
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。
   入口：① 产线观测「团队效能」页签（views-production-observation.js renderTeamTab 全宽复用，
        Views.batchCompare 嵌入先例）；② Agent 团队页每团队卡片「团队效能」快捷入口
        （views-agent-teams.js，navigate 直达 ?tab=team&team=<团队名> 带入团队筛选）。

   ── FE→BE 契约（candidate 集成对齐完成：以 be 实际 DTO 为准，api.js getTeamEfficiency 封装适配）──
   BE 实际端点（REQ-2026-1773 be 节点已验收，docs/design/2026-12-28-req-2026-1773-team-efficiency.md）：
     GET /api/stats/team-efficiency?projectId=&team=&since=&until=        （四卡+角色表+团队全集+meta）
     GET /api/stats/team-efficiency/samples?projectId=&team=&since=&until=&metric=&page=&pageSize=
   api.js getTeamEfficiency(projectId, {team,since,until,sample,page,pageSize}) 并发两请求并经
   teamEfficiencyToFE 映射为下述渲染层契约（E01 cfgSnapshotToFE 同范式，渲染层零改动）：
     · Bearer + requireProjectRole viewer（与 delivery-overview 逐字同款门禁）；项目不存在 404 先于 403。
     · since/until ISO datetime 半开窗 [since,until)；缺省 until=服务器当前时刻、since=until−30×24h。
     · team 精确匹配 requirement_execution.team_name；保留值 'solo'=channel solo 且 team_name IS NULL；
       不存在团队名 → 200+空数据不报错。sample 样本口径缺省 'completed'=按完成需求（含全部尝试），
       映射 BE metric 参数（BE 另有 p90/once/median/trace 四档与卡片分母一一对应，FE 首版仅 completed）。
     · 响应 { ok, projectId, since, until, team, sample, generatedAt, teams:[{value:teamKey,label:teamName}],
         cards:{ p90, firstPass, medianTokens, traceCoverage }, roles:[…], samples:{…}, meta }。
       teams 筛选值=归属键 teamKey（solo→'solo'），label=显示名（「单兵」）——B1 返修对齐
       views-delivery-overview.js:155 范式，保证选「单兵」请求 team=solo 与交付概览同口径（AC2）。
       cards.* = { value:number|null, sample:number, definition:string }：
         p90 交付P90（单位分钟，与交付概览 p90 同口径）；firstPass 首次通过率（0..1，×100 显示，
         =交付概览首次执行完成率 once）；medianTokens 单需求Token中位数（整数 token，BE 万位×10000 映射）；
         traceCoverage Trace可归属覆盖率（0..1，=交付概览 meta.usageCoverage）。
       roles[] = { role, executions, activeMedianMs:number|null, modelCalls, tokens:number|null }
       （BE participatedExecutions/activeMedianMin 映射；modelCalls/tokens 基线无角色级持久化归属恒 null，
       unavailableReason 随 meta.roleNote 披露，不造数）。
       samples = { total, page, pageSize, items:[{ reqCode, title, roundNo, attempt, channel,
         teamName, taskId, completedAt, tokens:number|null }] }；total=去重后行数=对应卡片分母；
       roundNo/attempt/channel/taskId 来自 BE 样本行 winning 执行投影（最后一次成功执行）。
     · null=不可得/无分母/未采集 → 前端显「—」绝不造数；越权样本服务端 SQL 层过滤，不入列表与任何聚合。
   「待核查占比」E05 上线前不渲染（本视图不含该卡片，AC2）。

   纪律：只读观测，不推进队列、不触发派单；缺失「—」不造数；沿用既有权限模型、深浅主题与通用组件
   （h/badge/table/panel/select/emptyState/metric/Loading/ErrorState），Token 复用 fmtTokens
   （views-token-insight.js，同 bundle 加载），时长复用 spFmtDur（views-stage-pipeline.js，同 bundle）。
   竞态守卫：querySeq 过期 / wrap 脱离 DOM / 项目已切换 → 丢弃迟到响应（REQ-2026-1525 先例）。
   原位刷新：registerViewRefresh 重拉当前筛选（保留团队/时间/样本/分页/选中行，沿用 app.js 刷新收敛）。
   ============================================================ */

window.Views = window.Views || {};

/* 时段预设（缺省近 30 天，AC2 口径）；自定义按本地墙钟 datetime-local → UTC 瞬间 ISO 传参 */
const TE_PRESET_LABELS = { '7d': uiText('近 7 天'), '14d': uiText('近 14 天'), '30d': uiText('近 30 天'), custom: uiText('自定义') };
/* 样本口径选项（缺省 completed=按完成需求含全部尝试，与交付概览同口径；be 可扩展更多口径） */
const TE_SAMPLE_OPTIONS = [
  { value: 'completed', label: uiText('完成需求（含全部尝试）') },
];
const TE_PAGE_SIZE = 20;

/* ISO → datetime-local 本地墙钟值（bcIsoToLocalInput 逐字同口径，避免 UTC 解析时区漂移） */
function teIsoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* 时长格式化：复用 spFmtDur（同 bundle）；缺失/非数值 → 「—」绝不显 0；无 spFmtDur 时回落秒 */
function teFmtDur(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return (typeof spFmtDur === 'function') ? spFmtDur(ms) : Math.max(0, Math.floor(ms / 1000)) + 's';
}
/* 比率 0..1 → 百分比（null → 「—」）；与交付概览 pct 同口径 */
function tePct(v) { return v == null ? '—' : (v * 100).toFixed(1) + '%'; }
/* Token 缩写展示必附 title 精确整数（fmtTokens 复用，设计 §3.8 口径）；null → 「—」 */
function teTokensCell(n) {
  if (n == null || !Number.isFinite(Number(n))) return h('span', { class: 'dim' }, '—');
  return h('span', { title: uiText("精确值：{0} tokens", Number(n)) }, fmtTokens(n));
}

/* ==================== 视图主体（全宽嵌入产线观测「团队效能」页签） ==================== */
Views.teamEfficiency = async function (pid, embedOpts) {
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

  /* ---------- 筛选状态（URL query 一次性还原；宿主传入保留态 → 切页签/原位刷新不丢筛选/分页/选中行） ---------- */
  const q = (embedOpts && embedOpts.query) || currentQuery();
  const sel = {
    team: q.get('team') || '',
    preset: '30d',                 // 缺省近 30 天（AC2）
    sinceCustom: '', untilCustom: '',
    sample: q.get('sample') || 'completed',
    page: Math.max(1, Number(q.get('page')) || 1),
    selRow: q.get('sel') || '',    // 选中样本行 reqCode（返回定位高亮）
  };
  const qp = q.get('preset');
  if (qp && Object.prototype.hasOwnProperty.call(TE_PRESET_LABELS, qp)) sel.preset = qp;
  const qSince = q.get('since'), qUntil = q.get('until');
  if (qSince || qUntil) {
    sel.preset = 'custom';
    sel.sinceCustom = teIsoToLocalInput(qSince);
    sel.untilCustom = teIsoToLocalInput(qUntil);
  }

  let querySeq = 0;          // 竞态守卫：旧查询慢响应不得覆盖新查询结果
  let lastBody = null;       // 最近一次成功查询的请求体（原位刷新同源）
  let teamOptions = [];      // 团队选项 {value:teamKey,label:teamName}（聚合 API；requirement-teams 回落为字符串，rebuild 归一）
  let data = null;           // 最近一次成功聚合响应
  let disposed = false;

  const wrap = h('div', { class: 'stack team-efficiency record-list' });
  const viewAlive = () => !disposed && wrap.isConnected;

  /* ---------- 时段窗口归一（UTC 瞬间；预设只设 since，until 缺省由服务端归一为当前时刻） ---------- */
  function currentWindow() {
    if (sel.preset === 'custom') {
      const w = {};
      if (sel.sinceCustom) { const d = new Date(sel.sinceCustom); if (!Number.isNaN(d.getTime())) w.since = d.toISOString(); }
      if (sel.untilCustom) { const d = new Date(sel.untilCustom); if (!Number.isNaN(d.getTime())) w.until = d.toISOString(); }
      return w;
    }
    const days = sel.preset === '7d' ? 7 : sel.preset === '14d' ? 14 : 30;
    return { since: new Date(Date.now() - days * 86400000).toISOString() };
  }
  function currentBody() {
    const body = { sample: sel.sample, page: sel.page, pageSize: TE_PAGE_SIZE };
    if (sel.team) body.team = sel.team;
    Object.assign(body, currentWindow());
    return body;
  }

  /** 团队页签筛选查询串（委托宿主并入观测 URL；预设滚动窗只存 preset，自定义存 since/until 瞬间） */
  function teamQueryString() {
    const p = new URLSearchParams();
    if (sel.team) p.set('team', sel.team);
    if (sel.preset === 'custom') {
      p.set('preset', 'custom');
      const w = currentWindow();
      if (w.since) p.set('since', w.since);
      if (w.until) p.set('until', w.until);
    } else if (sel.preset !== '30d') {
      p.set('preset', sel.preset);
    }
    if (sel.sample !== 'completed') p.set('sample', sel.sample);
    if (sel.page > 1) p.set('page', String(sel.page));
    if (sel.selRow) p.set('sel', sel.selRow);
    return p.toString();
  }
  /** 查询后原位同步地址栏：嵌入模式委托宿主 onSync（观测页把团队参数并入自身 URL，保持页签可还原） */
  function syncUrl() {
    if (embedOpts && typeof embedOpts.onSync === 'function') { embedOpts.onSync(teamQueryString()); return; }
    try { history.replaceState(null, '', '#/projects/' + projectId + '/observation?tab=team&' + teamQueryString()); } catch (e) { /* URL 同步失败不影响观测 */ }
  }

  /* ---------- 页头（嵌入模式省去面包屑/标题/返回；独立入口保留分享链接） ---------- */
  const shareBtn = h('button', { class: 'btn sm ghost', type: 'button', title: uiText('复制含当前筛选的团队效能深链（打开者按自己的权限重校验）'),
    onclick: () => {
      const link = location.origin + location.pathname + '#/projects/' + projectId + '/observation?tab=team&' + teamQueryString();
      copyText(link).then(ok => toast(ok ? uiText('深链已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red'));
    } }, icon('hd-copy', 14), uiText('复制分享链接'));
  if (!(embedOpts && embedOpts.skipHead)) {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId }, { label: uiText('团队效能') }],
      title: uiText('团队效能'),
      sub: uiText('项目级团队效能聚合：四卡 / 角色表 / 样本列表。全链路只读，不推进队列。'),
      actions: [shareBtn],
    }));
  }

  /* ---------- 筛选栏（不兼容筛选项 UI 标注作用范围，AC6） ---------- */
  const teamSelect = h('select', { class: 'ti', style: 'width:auto;min-width:160px', 'aria-label': uiText('团队筛选'),
    onchange: () => { sel.team = teamSelect.value; sel.page = 1; } });
  function rebuildTeamOptions() {
    teamSelect.innerHTML = '';
    // B1 返修：选项 {value:teamKey,label:teamName}——筛选值保留归属键（solo→'solo'），label 用显示名
    // （「单兵」），与 views-delivery-overview.js:155 既有范式一致；命名团队 value===label，深链/快捷入口不变。
    const opts = teamOptions.map(o => (typeof o === 'string' ? { value: o, label: o } : o)).filter(o => o && o.value != null);
    if (sel.team && !opts.some(o => o.value === sel.team)) opts.unshift({ value: sel.team, label: sel.team });  // URL 还原团队不在选项内补占位（不丢筛选）
    teamSelect.append(h('option', { value: '' }, uiText('不限团队')));
    opts.forEach(o => teamSelect.append(h('option', { value: o.value }, o.label)));
    teamSelect.value = sel.team;
  }
  rebuildTeamOptions();

  const sinceInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('时段起（含）'), style: 'width:auto',
    onchange: () => { sel.sinceCustom = sinceInput.value; } });
  const untilInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('时段止（不含）'), style: 'width:auto',
    onchange: () => { sel.untilCustom = untilInput.value; } });
  const customWrap = h('div', { class: 'row', style: 'flex-wrap:wrap' },
    h('label', { class: 'filter-field' }, uiText('起（含）'), sinceInput), h('label', { class: 'filter-field' }, uiText('止（不含）'), untilInput));
  const presetSelect = h('select', { class: 'ti', style: 'width:auto;min-width:130px', 'aria-label': uiText('时段预设'),
    onchange: () => { sel.preset = presetSelect.value; sel.page = 1; customWrap.style.display = sel.preset === 'custom' ? '' : 'none'; } },
    Object.keys(TE_PRESET_LABELS).map(k => h('option', { value: k }, TE_PRESET_LABELS[k])));
  presetSelect.value = sel.preset;
  sinceInput.value = sel.sinceCustom;
  untilInput.value = sel.untilCustom;
  customWrap.style.display = sel.preset === 'custom' ? '' : 'none';

  const sampleSelect = h('select', { class: 'ti', style: 'width:auto;min-width:180px', 'aria-label': uiText('样本口径'),
    onchange: () => { sel.sample = sampleSelect.value; sel.page = 1; } },
    TE_SAMPLE_OPTIONS.map(o => h('option', { value: o.value }, o.label)));
  sampleSelect.value = sel.sample;

  const queryBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => { sel.page = 1; runQuery(currentBody()); } },
    icon('search', 16), uiText('查询'));

  /* 作用范围标注：团队/时间作用于四卡+角色表+样本列表；样本口径作用于样本列表分母与卡片分母（AC6 不兼容筛选项标注） */
  const scopeNote = h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.7;margin-top:8px' },
    uiText('筛选的作用范围包括指标、角色和样本列表。样本口径按已完成需求去重，包含全部尝试。'));

  wrap.append(panel({
    title: uiText('筛选'), sub: uiText('按团队名称精确匹配。时段含开始时间，不含结束时间。'),
    actions: [shareBtn],
    body: [
      h('div', { class: 'row compare-filters' },
        h('label', { class: 'filter-field' }, uiText('团队'), teamSelect),
        h('label', { class: 'filter-field' }, uiText('时段'), presetSelect), customWrap,
        h('label', { class: 'filter-field' }, uiText('样本'), sampleSelect),
        queryBtn),
      scopeNote],
  }));

  /* ---------- 四卡 / 角色表 / 样本列表 宿主 ---------- */
  const cardsHost = h('div');
  const roleHost = h('div');
  const sampleHost = h('div');
  wrap.append(cardsHost, roleHost, sampleHost);

  /* ---------- 四卡（交付P90 / 首次通过率 / 单需求Token中位数 / Trace可归属覆盖率；不含待核查占比，AC2） ---------- */
  function paintCards() {
    cardsHost.innerHTML = '';
    const c = (data && data.cards) || {};
    const cell = (key, label, fmt, unit) => {
      const m = c[key] || {};
      const val = m.value == null ? '—' : fmt(m.value);
      const extra = h('span', { class: 'dim', style: 'font-size:11px', title: uiText('样本数（分母）') }, 'n=' + (m.sample == null ? '—' : m.sample));
      const card = metric(val, unit, label, extra);
      if (m.definition) card.setAttribute('title', m.definition);
      return card;
    };
    cardsHost.append(panel({
      title: uiText('核心指标'), sub: uiText('交付 P90 和首次通过率与交付概览采用相同口径'),
      body: [h('div', { class: 'metrics' },
        cell('p90', uiText('交付 P90'), v => teFmtDur(v * 60000), ''),          // 分钟 → 毫秒（spFmtDur 口径）
        cell('firstPass', uiText('首次通过率'), tePct, ''),
        cell('medianTokens', uiText('单需求 Token 中位数'), v => fmtTokens(v), ''),
        cell('traceCoverage', uiText('Trace 可归属覆盖率'), tePct, ''))],
    }));
  }

  /* ---------- 角色表（参与执行数 / 活跃中位数 / 模型调用 / Token 四列，AC3） ---------- */
  function paintRoles() {
    roleHost.innerHTML = '';
    const roles = (data && data.roles) || [];
    roleHost.append(panel({
      title: uiText('角色效能'), sub: uiText('按角色统计参与次数、活跃时长和 Token 用量'),
      body: [table({
        cols: [{ label: uiText('角色') }, { label: uiText('参与执行数'), cls: 'mono' }, { label: uiText('活跃中位数'), cls: 'mono' },
          { label: uiText('模型调用'), cls: 'mono' }, { label: 'Token', cls: 'mono' }],
        rows: roles,
        render: r => [
          h('span', { class: 'cell-main' }, r.role || uiText('未知')),
          h('span', null, r.executions == null ? '—' : String(r.executions)),
          h('span', null, teFmtDur(r.activeMedianMs)),
          h('span', null, r.modelCalls == null ? '—' : String(r.modelCalls)),
          teTokensCell(r.tokens)],
        empty: uiText('当前筛选下暂无角色数据'),
      })],
    }));
  }

  /* ---------- 样本列表（分页 + 去重；行点击打开指定轮次；选中行高亮，AC3/AC4） ---------- */
  function paintSamples() {
    sampleHost.innerHTML = '';
    const s = (data && data.samples) || {};
    const items = s.items || [];
    const total = s.total == null ? items.length : s.total;
    const page = s.page || sel.page;
    const pageSize = s.pageSize || TE_PAGE_SIZE;
    const pages = Math.max(1, Math.ceil(total / pageSize));

    const rows = table({
      cols: [{ label: uiText('需求') }, { label: uiText('通道') }, { label: uiText('团队') }, { label: uiText('轮次/尝试'), cls: 'mono' },
        { label: uiText('完成时间'), cls: 'mono' }, { label: 'Token', cls: 'mono' }],
      rows: items,
      render: r => {
        const on = sel.selRow && r.reqCode === sel.selRow;
        const chanBadge = badge(r.channel === 'team' ? uiText('团队') : r.channel === 'solo' ? uiText('单兵') : '—', r.channel === 'team' ? 'purple' : 'cyan');
        return [
          h('div', { style: 'display:flex;flex-direction:column;gap:2px;min-width:200px;max-width:100%' },
            h('span', { class: 'cell-main mono', style: on ? 'color:var(--cyan)' : '' }, r.reqCode || '—'),
            h('span', { class: 'dim truncate', style: 'font-size:11.5px;max-width:min(280px,100%)' }, r.title || '')),
          chanBadge,
          h('span', null, r.teamName || '—'),
          h('span', null, (r.roundNo == null ? '—' : r.roundNo) + ' / ' + (r.attempt == null ? '—' : r.attempt)),
          h('span', { title: r.completedAt || '' }, r.completedAt ? fmtReqTime(r.completedAt) : '—'),
          teTokensCell(r.tokens)];
      },
      onRow: r => openSampleRound(r),
      empty: uiText('当前筛选下暂无样本（去重后行数与卡片分母一致）'),
    });
    /* 选中行高亮（table 无行类钩子，渲染后按 reqCode 标记） */
    if (sel.selRow) {
      const trs = rows.querySelectorAll ? rows.querySelectorAll('tbody tr') : [];
      Array.prototype.forEach.call(trs, tr => {
        const first = tr.querySelector ? tr.querySelector('td .cell-main') : null;
        if (first && first.textContent === sel.selRow) tr.style.background = 'var(--bg2)';
      });
    }

    /* 分页控件（上一页/下一页 + 页码/总数；边界停用） */
    const prevBtn = h('button', { class: 'btn sm ghost', type: 'button', disabled: page <= 1 ? '' : null,
      'aria-label': uiText('上一页'), onclick: () => { if (sel.page > 1) { sel.page--; runQuery(currentBody()); } } }, icon('back', 14), uiText('上一页'));
    const nextBtn = h('button', { class: 'btn sm ghost', type: 'button', disabled: page >= pages ? '' : null,
      'aria-label': uiText('下一页'), onclick: () => { if (sel.page < pages) { sel.page++; runQuery(currentBody()); } } }, uiText('下一页'), icon('arrowRight', 14));
    const pageInfo = h('span', { class: 'hint', style: 'font-size:12px' },
      uiText("第 {0} / {1} 页 · 去重后共 {2} 条（与卡片分母一致）", page, pages, total));

    sampleHost.append(panel({
      title: uiText('样本列表'), sub: uiText('选择需求可查看对应轮次，返回后保留筛选和页码'),
      body: [rows, h('div', { class: 'row', style: 'gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap' }, prevBtn, pageInfo, nextBtn)],
    }));
  }

  /** 点击样本行：记录选中行 → 同步 URL → 委托宿主打开指定轮次（任务观测页签） */
  function openSampleRound(r) {
    if (!r || !r.reqCode) return;
    sel.selRow = r.reqCode;
    syncUrl();
    if (embedOpts && typeof embedOpts.onOpenRound === 'function') {
      embedOpts.onOpenRound(r.reqCode, r.roundNo, r.attempt);
    }
  }

  function paintAll() { paintCards(); paintRoles(); paintSamples(); }

  /* ---------- 聚合查询（竞态守卫 + 错误态重试；原位刷新同源 lastBody） ---------- */
  async function runQuery(body) {
    const seq = ++querySeq;
    lastBody = body;
    cardsHost.replaceChildren(Loading(uiText('团队效能加载中…')));
    roleHost.innerHTML = '';
    sampleHost.innerHTML = '';
    try {
      const r = await API.getTeamEfficiency(projectId, body);
      if (seq !== querySeq || !viewAlive()) return;   // 迟到响应丢弃
      data = r;
      /* 团队选项以响应 teams 为准（requirement-teams 兜底）；URL 还原团队不丢 */
      if (Array.isArray(r.teams) && r.teams.length) { teamOptions = r.teams.slice(); rebuildTeamOptions(); }
      paintAll();
      syncUrl();
    } catch (e) {
      if (seq !== querySeq || !viewAlive()) return;
      cardsHost.replaceChildren(ErrorState({ title: uiText('团队效能加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => runQuery(lastBody || currentBody()) }));
    }
  }

  /* ---------- 团队选项（requirement-teams 既有 API，SnapshotHub 同键复用；失败降级不阻断） ----------
     B1 返修加固：兜底源仅补充聚合响应未含的历史命名团队，绝不覆盖聚合选项（含 solo {value:'solo',label:'单兵'}），
     两源任意解析顺序下 solo 选项不丢失。 */
  async function ensureTeamOptions() {
    try {
      const res = await SnapshotHub.load(SnapshotHub.scopeKey(['requirement-teams', projectId]),
        () => API.listRequirementTeams(projectId), { ttlMs: 10000 });
      if (!viewAlive()) return;
      const names = (res && res.value && res.value.teams) || [];
      const have = new Set(teamOptions.map(o => (typeof o === 'string' ? o : o.value)));
      const add = names.filter(n => !have.has(n)).map(n => ({ value: n, label: n }));
      if (add.length) { teamOptions = teamOptions.concat(add); rebuildTeamOptions(); }
    } catch (e) { /* 团队下拉降级为空（仅「不限团队」），不阻断聚合 */ }
  }

  /* 原位刷新（顶栏/侧栏刷新入口）：重拉当前筛选（保留团队/时间/样本/分页/选中行） */
  registerViewRefresh(wrap, () => { runQuery(lastBody || currentBody()); });
  registerViewTeardown(wrap, () => { disposed = true; });

  /* 挂载：先补团队选项，再首查（懒加载，仅本页签请求） */
  void ensureTeamOptions();
  runQuery(currentBody());
  return wrap;
};
