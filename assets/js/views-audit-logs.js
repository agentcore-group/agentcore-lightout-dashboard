/* ============================================================
   视图：操作审计（REQ-2026-1764）
   平台「审计日志」页（Views.auditLogs，仅 admin）+ 项目详情「操作审计」TAB（Views.projectAudit，manager 档）
   设计：docs/design/2026-12-27-req-2026-1764-operation-audit.md D7 / §4（接口契约唯一口径）
   形态：vanilla JS 经典脚本（无框架无构建无 ES modules），HDLoader audit bundle 登记
   （scripts/hash-assets.mjs）；两页共享筛选/表格/分页渲染闭包 auditLogPage；
   仅消费 core 全局（ui.js/components.js/api.js/data.js/auth.js/app.js），零跨 bundle 依赖；
   两种范围共用筛选区，按容器宽度排列。
   ============================================================ */

/* ---------- action 词表 → 中文标签（设计 §4.4 词表同源消费；未知 action 原样展示，不吞不改） ---------- */
const AUDIT_ACTION_LABELS = {
  'auth.login.success': uiText('登录成功'),
  'auth.login.failure': uiText('登录失败'),
  'auth.logout': uiText('退出登录'),
  'user.create': uiText('创建用户'),
  'user.update': uiText('更新用户'),
  'user.delete': uiText('删除用户'),
  'user.grant_projects': uiText('用户产线授权'),
  'project.create': uiText('创建产线'),
  'project.update': uiText('更新产线'),
  'project.delete': uiText('删除产线'),
  'requirement.create': uiText('创建需求'),
  'requirement.delete': uiText('删除需求'),
  'requirement.transition': uiText('需求状态流转'),
  'requirement.confirm_done': uiText('确认需求完成'),
  'requirement.send_team': uiText('需求入队（单条）'),
  'requirement.batch_send': uiText('需求批量入队'),
  'requirement.dispatch': uiText('需求派发'),
  'queue.enqueue': uiText('队列入队'),
  'queue.dispatch_now': uiText('队列立即派发'),
  'queue.retry': uiText('队列重试'),
  'queue.cancel': uiText('队列取消'),
  'queue.move': uiText('队列移动'),
  'queue.remove': uiText('退出队列'),
  'queue.analyze': uiText('队列依赖分析'),
  'queue.auto_dispatch': uiText('队列自动派发'),
  'queue.auto_complete': uiText('队列自动完成'),
  'integration.update': uiText('集成配置更新'),
  'credential.update': uiText('凭证配置更新'),
  'app_access.save': uiText('应用访问登记'),
  'app_access.reveal': uiText('应用访问明文查看'),
  'app_access.clear': uiText('应用访问清除'),
  'http.write': uiText('其他写操作'),
};

/* 对象类型 → 中文标签（设计 §4.4 词表 resource_type 值域；未知类型原样展示） */
const AUDIT_RESOURCE_LABELS = {
  user: uiText('用户'), project: uiText('产线'), requirement: uiText('需求'), queue_entry: uiText('队列条目'), integration: uiText('集成实例'),
};

/* 操作者来源徽标（actor_kind 三态可区分：用户 / 系统 / 外部推送，设计 D4） */
const AUDIT_ACTOR_META = {
  user: { label: uiText('用户'), tone: 'cyan' },
  system: { label: uiText('系统'), tone: 'gray' },
  webhook: { label: uiText('外部推送'), tone: 'purple' },
};

/* 时间展示：UTC ISO → 本地时区 YYYY-MM-DD HH:mm:ss（数据时间戳仍 UTC，设计 D7.4） */
function fmtAuditTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/* ---------- 共享页面闭包：筛选条 + 表格（行展开 detail/UA）+ 分页 ----------
   opts.mode='platform'：平台级（GET /api/audit-logs，额外项目筛选，独立页头）；
   opts.mode='project'：项目级（GET /api/projects/:id/audit-logs，固定本项目过滤，嵌入 TAB 壳省略页头）。
   三态范式：加载 Loading / 失败 toast + ErrorState 重试（不整页崩）/ 空态 emptyState；
   403 → 无权限空态（后端为最终权威防线）；筛选变更回第 1 页；page/pageSize 不持久化。 */
function auditLogPage(opts) {
  const platform = opts.mode === 'platform';
  const proj = opts.proj || null;
  const wrap = h('div', null);
  const viewSeq = renderSeq; // 竞态守卫（与 app.js paint / views-projects 同源）：seq 变化 = 视图已被取代
  const stale = () => renderSeq !== viewSeq || !wrap.isConnected
    || (!platform && proj && state.projectId !== proj.id);

  // 筛选态（设计 D7.4 契约字段；文本框 Enter/「查询」触发，下拉/时间变更即触发）
  const filters = { username: '', action: '', resourceType: '', resourceId: '', from: '', to: '', result: '', projectId: '' };
  let page = 1, pageSize = 50, total = 0;
  let items = [];
  let expandedId = null; // 行展开单槽（同时至多一行展开 detail/UA）
  let loadToken = 0;     // 请求序号：并发响应后发先至时仅最新一次生效

  /* datetime-local（本地时区）→ ISO 传参；to 为闭区间上界——分钟精度（无秒段）补 :59.999，
     保证所选分钟整段纳入（设计 §4.1 from/to 闭区间口径） */
  function toIso(v, isTo) {
    if (!v) return undefined;
    let s = v;
    if (isTo && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(s)) s += ':59.999';
    const d = new Date(s);
    return isNaN(d.getTime()) ? undefined : d.toISOString();
  }

  function buildQuery() {
    const q = { page, pageSize };
    const uname = filters.username.trim();
    const rid = filters.resourceId.trim();
    if (uname) q.username = uname;
    if (filters.action) q.action = filters.action;
    if (filters.resourceType) q.resourceType = filters.resourceType;
    if (rid) q.resourceId = rid;
    if (filters.result) q.result = filters.result;
    const from = toIso(filters.from, false);
    const to = toIso(filters.to, true);
    if (from) q.from = from;
    if (to) q.to = to;
    if (platform && filters.projectId) q.projectId = filters.projectId; // 项目端点不接受 projectId（后端 zod 剥离）
    return q;
  }

  /* ---------- 筛选条控件 ---------- */
  const usernameIn = input({ placeholder: uiText('输入完整用户名'), value: '' });
  const resourceIdIn = input({ placeholder: uiText('输入完整 ID'), value: '' });
  const actionSel = select({
    options: [{ value: '', label: uiText('全部动作') }].concat(Object.keys(AUDIT_ACTION_LABELS).map(k => ({
      value: k, label: AUDIT_ACTION_LABELS[k],
    }))),
    value: '', onChange: v => { filters.action = v; reload(); },
  });
  const typeSel = select({
    options: [{ value: '', label: uiText('全部对象类型') }].concat(Object.keys(AUDIT_RESOURCE_LABELS).map(k => ({
      value: k, label: AUDIT_RESOURCE_LABELS[k],
    }))),
    value: '', onChange: v => { filters.resourceType = v; reload(); },
  });
  const resultSel = select({
    options: [{ value: '', label: uiText('全部结果') }, { value: 'success', label: uiText('成功') }, { value: 'failure', label: uiText('失败') }],
    value: '', onChange: v => { filters.result = v; reload(); },
  });
  const fromIn = input({ type: 'datetime-local', value: '' });
  const toIn = input({ type: 'datetime-local', value: '' });
  fromIn.setAttribute('step', '1');
  toIn.setAttribute('step', '1');
  fromIn.setAttribute('aria-label', uiText('起始时间'));
  toIn.setAttribute('aria-label', uiText('截止时间'));
  fromIn.addEventListener('change', () => { filters.from = fromIn.value; reload(); });
  toIn.addEventListener('change', () => { filters.to = toIn.value; reload(); });
  let projSel = null;
  if (platform) {
    projSel = select({
      options: [{ value: '', label: uiText('全部产线') }].concat((DB.projects || []).map(p => ({ value: String(p.id), label: p.name }))),
      value: '', onChange: v => { filters.projectId = v; reload(); },
    });
  }
  [usernameIn, resourceIdIn].forEach(inp => inp.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) reload();
  }));
  const resetFilters = () => {
    Object.keys(filters).forEach(k => { filters[k] = ''; });
    usernameIn.value = ''; resourceIdIn.value = ''; fromIn.value = ''; toIn.value = '';
    actionSel.value = ''; typeSel.value = ''; resultSel.value = '';
    if (projSel) projSel.value = '';
    reload();
  };
  // 常用条件常驻。收起附加条件时保留已选值和计数，重置同时清空两组。
  const field = (label, control) => h('label', { class: 'audit-filter' },
    h('span', { class: 'hint' }, label), control);
  const extra = h('div', { id: 'audit-extra', class: 'audit-extra', hidden: true },
    field(uiText('对象类型'), typeSel), field(uiText('对象 ID'), resourceIdIn),
    field(uiText('起始时间'), fromIn), field(uiText('截止时间'), toIn));
  const extraLabel = h('span', null, uiText('更多筛选'));
  const toggle = h('button', { class: 'btn ghost audit-more', type: 'button',
    'aria-controls': 'audit-extra', 'aria-expanded': 'false', onclick: () => {
      extra.hidden = !extra.hidden;
      toggle.setAttribute('aria-expanded', String(!extra.hidden));
      if (extra.hidden && resourceIdIn.value !== filters.resourceId) reload();
      else updateExtraLabel();
    } }, icon('hd-filter', 16), extraLabel);
  function updateExtraLabel() {
    const count = [filters.resourceType, filters.resourceId.trim(), filters.from, filters.to].filter(Boolean).length;
    extraLabel.textContent = (extra.hidden ? uiText('更多筛选') : uiText('收起筛选')) + (count ? ' · ' + count : '');
  }
  usernameIn.setAttribute('aria-label', uiText('用户名'));
  actionSel.setAttribute('aria-label', uiText('动作'));
  resultSel.setAttribute('aria-label', uiText('结果'));
  if (projSel) projSel.setAttribute('aria-label', uiText('产线'));
  const filterBar = h('div', { class: 'audit-filters', role: 'search', 'aria-label': uiText('筛选审计记录') },
    h('div', { class: 'audit-primary' + (platform ? '' : ' audit-project') },
      h('div', { class: 'resource-search' }, icon('hd-search', 16), usernameIn),
      actionSel, resultSel, projSel,
      h('div', { class: 'audit-actions' },
        h('button', { class: 'btn primary', type: 'button', onclick: reload }, uiText('查询')),
        h('button', { class: 'btn ghost', type: 'button', onclick: resetFilters }, uiText('重置')))),
    extra);

  /* ---------- 表格单元格 ---------- */
  function actorCell(it) {
    const meta = AUDIT_ACTOR_META[it.actorKind] || { label: it.actorKind || uiText('未知'), tone: 'gray' };
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      h('span', null, it.username || '—'), badge(meta.label, meta.tone));
  }
  function actionCell(it) {
    const label = AUDIT_ACTION_LABELS[it.action];
    return h('div', null,
      h('div', { class: 'cell-main' }, label || it.action || '—'),
      label ? h('div', { class: 'cell-sub mono' }, it.action) : null);
  }
  function resourceCell(it) {
    if (!it.resourceType && !it.resourceId) return h('span', { class: 'dim' }, '—');
    const t = AUDIT_RESOURCE_LABELS[it.resourceType] || it.resourceType || '';
    return h('span', { style: 'display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap' },
      t ? badge(t, 'gray') : null,
      it.resourceId ? h('span', { class: 'mono', style: 'font-size:12.5px' }, it.resourceId) : null);
  }
  function projectCell(it) {
    if (it.projectId == null) return h('span', { class: 'dim' }, uiText('平台级'));
    const p = (DB.projects || []).find(x => x.id === it.projectId);
    return h('span', null, p ? p.name : uiText("产线 {0}", it.projectId));
  }
  /* 行展开块：detail JSON 只读 pretty-print + UA（设计 D7.4；写入侧已保证 detail 零凭证，D3） */
  function detailBlock(it) {
    let json;
    try { json = JSON.stringify(it.detail == null ? {} : it.detail, null, 2); }
    catch (e) { json = String(it.detail); }
    return h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
      h('div', { class: 'hint' }, uiText('详情（detail，只读）')),
      h('pre', { class: 'mono', style: 'margin:0;padding:8px 10px;background:var(--bg1);border:1px solid var(--line);border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto' }, json),
      h('div', { class: 'hint', style: 'word-break:break-all' }, 'User-Agent：' + (it.ua || '—')));
  }

  const tableHost = h('div', { class: 'audit-table record-list' });
  const pagerHost = h('div', null);
  const countSub = h('span', null, uiText('共 0 条'));

  function renderTable() {
    const cols = platform
      ? [uiText('时间'), uiText('操作者'), uiText('动作'), uiText('对象'), uiText('产线'), uiText('结果'), 'IP']
      : [uiText('时间'), uiText('操作者'), uiText('动作'), uiText('对象'), uiText('结果'), 'IP'];
    const colspan = String(cols.length);
    const thead = h('thead', null, h('tr', null, cols.map(c => h('th', null, c))));
    const tbody = h('tbody', null);
    const rowRefs = new Map(); // id → {tr, detailTr}（单槽展开切换，不做 DOM 查询）
    if (!items.length) {
      tbody.append(h('tr', null, h('td', { colspan }, emptyState(uiText('暂无审计记录')))));
    }
    items.forEach(it => {
      const cells = [
        h('span', { class: 'mono', style: 'font-size:12.5px;white-space:nowrap' }, fmtAuditTime(it.createdAt)),
        actorCell(it),
        actionCell(it),
        resourceCell(it),
      ];
      if (platform) cells.push(projectCell(it));
      cells.push(
        it.result === 'success' ? badge(uiText('成功'), 'green') : badge(uiText('失败'), 'red'),
        h('span', { class: 'mono', style: 'font-size:12.5px' }, it.ip || '—'));
      const open = expandedId === it.id;
      const tr = h('tr', { class: 'click', tabindex: '0', 'aria-expanded': open ? 'true' : 'false',
        title: uiText('点击展开详情与 User-Agent') }, cells.map((c, i) => h('td', { 'data-label': cols[i] }, c)));
      const detailTr = h('tr', { style: open ? '' : 'display:none' },
        h('td', { colspan, style: 'background:var(--bg2);padding:10px 16px' }, detailBlock(it)));
      const toggle = () => {
        const willOpen = detailTr.style.display === 'none';
        // 单槽展开：收起上一行（若有）
        if (expandedId != null && expandedId !== it.id) {
          const prev = rowRefs.get(expandedId);
          if (prev) { prev.detailTr.style.display = 'none'; prev.tr.setAttribute('aria-expanded', 'false'); }
        }
        expandedId = willOpen ? it.id : null;
        detailTr.style.display = willOpen ? '' : 'none';
        tr.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
      };
      tr.addEventListener('click', toggle);
      tr.addEventListener('keydown', e => { if (e.key === 'Enter') toggle(); });
      rowRefs.set(it.id, { tr, detailTr });
      tbody.append(tr, detailTr);
    });
    tableHost.replaceChildren(h('table', { class: 'tbl' }, thead, tbody));
  }

  /* 分页条（queuePagerBar 范式同构，本 bundle 自包含不跨 bundle 消费）：
     共 N 条 · 第 p/P 页 + 上/下一页 + 每页条数（20/50/100/200，缺省 50） */
  function renderPager() {
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const go = p => { if (p >= 1 && p <= totalPages && p !== page) { page = p; load(); } };
    const sizeSel = select({
      options: [20, 50, 100, 200].map(n => ({ value: String(n), label: uiText("每页 {0} 条", n) })),
      value: String(pageSize),
      onChange: v => { pageSize = Number(v); page = 1; load(); },
    });
    sizeSel.setAttribute('aria-label', uiText('每页条数'));
    pagerHost.replaceChildren(h('div', { role: 'navigation', 'aria-label': uiText('审计日志分页'),
      style: 'display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap' },
      h('span', { style: 'font-size:12.5px;color:var(--ink2)' }, uiText("共 {0} 条 · 第 {1}/{2} 页", total, page, totalPages)),
      h('div', { style: 'flex:1' }),
      h('button', { class: 'btn sm ghost', disabled: page <= 1 ? true : null, onclick: () => go(page - 1) }, uiText('上一页')),
      h('button', { class: 'btn sm ghost', disabled: page >= totalPages ? true : null, onclick: () => go(page + 1) }, uiText('下一页')),
      h('div', { style: 'width:130px;flex:none' }, sizeSel)));
  }

  /* ---------- 数据加载（三态 + 403 无权限空态 + 竞态守卫） ---------- */
  function load() {
    const token = ++loadToken;
    tableHost.replaceChildren(Loading(uiText('审计日志加载中…')));
    pagerHost.replaceChildren();
    const p = platform ? API.getAuditLogs(buildQuery()) : API.getProjectAuditLogs(proj.id, buildQuery());
    p.then(res => {
      if (token !== loadToken || stale()) return;
      items = Array.isArray(res && res.items) ? res.items : [];
      total = Number(res && res.total) || 0;
      // 越界钳制（筛选收缩/删除后页码超界）：回落末页重取
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      if (page > totalPages) { page = totalPages; load(); return; }
      expandedId = null;
      countSub.textContent = uiText("共 {0} 条", total);
      renderTable();
      renderPager();
    }).catch(err => {
      if (token !== loadToken || stale()) return;
      if (err && err.status === 403) {
        // 无权限空态（项目页 developer/viewer 深链 / 平台页会话角色变化）：重试无意义，不给重试按钮
        countSub.textContent = uiText('共 0 条');
        tableHost.replaceChildren(emptyState(platform
          ? uiText('审计日志仅管理员可见')
          : uiText('你没有查看本产线操作审计的权限。仅限平台管理员、产线负责人和产线管理员查看。')));
        return;
      }
      toast(uiText("审计日志加载失败：{0}", (err && err.message || uiText('未知错误'))), 'red');
      tableHost.replaceChildren(ErrorState({ title: uiText('审计日志加载失败'), detail: err && err.message, onRetry: load }));
    });
  }
  function reload() {
    filters.username = usernameIn.value;
    filters.resourceId = resourceIdIn.value;
    updateExtraLabel();
    page = 1;
    load();
  }

  /* ---------- 骨架 ---------- */
  wrap.append(panel({ class: 'audit-results', title: platform ? uiText('全平台操作记录') : uiText('当前产线操作记录'),
    sub: countSub, actions: [toggle], flush: true, body: [filterBar, tableHost] }));
  wrap.append(pagerHost);

  // 顶栏刷新原位重载（保留筛选/页码，REQ-2026-1537 范式）；无轮询无定时器，视图卸载零残留
  if (typeof registerViewRefresh === 'function') registerViewRefresh(wrap, load);
  load();
  return wrap;
}

/* ---------- 平台「审计日志」页（仅 admin 入口；非 admin 深链门禁空态，不发请求，设计 D7.1） ---------- */
Views.auditLogs = function () {
  if (!Auth.isAdmin()) {
    return emptyState(uiText('审计日志仅管理员可见'),
      h('button', { class: 'btn', onclick: () => navigate('/dashboard') }, uiText('返回产线总览')));
  }
  return auditLogPage({ mode: 'platform' });
};

/* ---------- 项目详情「操作审计」TAB 内容视图（manager 档；嵌入 TAB 壳省略页头） ----------
   注册表条目恒在（深链可达）：developer/viewer 深链由 API 403 → 无权限空态，后端为最终权威（设计 D7.2）。 */
Views.projectAudit = function (proj) {
  return auditLogPage({ mode: 'project', proj });
};
