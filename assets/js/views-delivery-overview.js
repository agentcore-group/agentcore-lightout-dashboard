/* ============================================================
   视图：产线总览「交付概览」区域（REQ-2026-1661）
   契约：docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md
   独立模块：六指标 + 目标/健康/异常建议 + 六页签团队×指标矩阵；
   数据一律来自 BFF GET /api/stats/delivery-overview（api.js getDeliveryOverview），
   本模块不造数、不做前端 mock 分支；缺数（null）显「—」+ title 口径。
   不入六通道、不入 visual-ready 判定（沿用 REQ-2026-1557 §3.2 先例）：
   自载数据、区域级错误态 + 独立重试、模块局部 5 分钟静默自动刷新。
   竞态守卫（REQ-2026-1525 先例）：seq 过期 / section 脱离 DOM / 项目已切换 → 丢弃过期响应。
   全局筛选（团队/时间范围/自定义）与 Token 概览共享状态、各自请求（契约 §4.3）；
   共享工具块为身份初始化（两模块谁先加载谁创建，另一个复用，互不依赖，契约 §4.1）。
   视觉与交互基准：attachments/design-assets/token-design.html（模拟数据与模拟计算逻辑不复用）。
   ============================================================ */

/* ---------- REQ-2026-1661 共享筛选与工具（身份初始化块，views-token-insight.js 含同款） ---------- */
window.HD_DLV_TOK = window.HD_DLV_TOK || (function () {
  const filter = {
    pid: null, team: '', preset: '8d',        // 默认近 8 天（契约 §2.1 缺省窗）
    customStart: '', customEnd: '',
    toneMode: 'direction', showDelta: true,   // 着色规则 / 环比显隐（纯前端，零请求）
    teams: [], listeners: [], displayListeners: [],
  };
  const PRESET_LABELS = { '3d': uiText('近 3 天'), '8d': uiText('近 8 天'), '14d': uiText('近 14 天'), custom: uiText('自定义') };

  /* preset → since/until：近 N 天 = now−N×24h 滚动窗；自定义按本地自然日解释，
     until = 结束日次日 00:00 半开（含结束日全天）——tokenRangeOf 同口径（契约 §4.3） */
  function range(preset, customStart, customEnd) {
    const now = new Date();
    if (preset === 'custom') {
      const s = localDate(customStart), e = localDate(customEnd);
      e.setDate(e.getDate() + 1);
      return { since: s.toISOString(), until: e.toISOString() };
    }
    const days = preset === '3d' ? 3 : preset === '14d' ? 14 : 8;
    return { since: new Date(now.getTime() - days * 86400000).toISOString(), until: now.toISOString() };
  }
  /* 'YYYY-MM-DD' → 浏览器本地自然日 00:00（tokenLocalDate 逐字同口径，避免 UTC 解析时区漂移） */
  function localDate(s) {
    const parts = String(s).split('-').map(Number);
    return new Date(parts[0], parts[1] - 1, parts[2]);
  }
  function localDateStr(d) {
    const p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }
  /* 自定义范围前端预校验（tokenCustomError 逐字同口径）：返回中文错误文案；null = 通过 */
  function validateCustom(start, end) {
    if (!start || !end) return uiText('请选择完整的起止日期');
    if (start > end) return uiText('起始日期不能晚于结束日期');
    const spanDays = Math.round((localDate(end).getTime() + 86400000 - localDate(start).getTime()) / 86400000);
    if (spanDays > 366) return uiText('时间范围不能超过 366 天');
    return null;
  }

  /* 项目切换重置（切换项目随 render() 全量重建，无跨项目残留，契约 §4.2/AC4） */
  function resetFor(pid) {
    if (filter.pid === pid) return;
    filter.pid = pid; filter.team = ''; filter.preset = '8d'; filter.teams = [];
    const now = new Date();
    filter.customEnd = localDateStr(now);
    filter.customStart = localDateStr(new Date(now.getTime() - 7 * 86400000));
  }
  function subscribe(fn) { filter.listeners.push(fn); return () => { filter.listeners = filter.listeners.filter(f => f !== fn); }; }
  function subscribeDisplay(fn) { filter.displayListeners.push(fn); return () => { filter.displayListeners = filter.displayListeners.filter(f => f !== fn); }; }
  function notify() { filter.listeners.slice().forEach(fn => { try { fn(); } catch (e) { console.warn(uiText('共享筛选回调异常'), e); } }); }
  function notifyDisplay() { filter.displayListeners.slice().forEach(fn => { try { fn(); } catch (e) { console.warn(uiText('共享显示回调异常'), e); } }); }

  /* 环比显示规则（契约 §4.6 冻结）：比率差用百分点 pp；上期缺失不造环比（「缺数」）；
     prev=0 且 value>0 → 「新增」；相等 → 「持平」；direction 上升绿/下降红/持平灰，
     effect 按 dir×better 判改善/变差/中性 */
  function delta(value, prev, unit, better, mode) {
    if (value == null || prev == null) return { dir: 0, tone: 'flat', text: uiText('缺数'), label: uiText('本期或上期缺少数据') };
    const points = unit === '%';
    const prevText = points ? pct(prev) : unit === '时长' ? fmtDuration(prev) : fmt(prev, unit);
    let diff, dir, text;
    if (points) {
      diff = (value - prev) * 100;
      dir = Math.abs(diff).toFixed(1) === '0.0' ? 0 : Math.sign(diff);
      text = dir === 0 ? uiText('持平') : Math.abs(diff).toFixed(1) + ' pp';
    } else if (prev === 0) {
      dir = value > 0 ? 1 : 0;
      text = dir > 0 ? uiText('新增') : uiText('持平');
      diff = dir;
    } else {
      diff = (value / prev - 1) * 100;
      dir = Math.abs(diff).toFixed(1) === '0.0' ? 0 : Math.sign(diff);
      text = dir === 0 ? uiText('持平') : Math.abs(diff).toFixed(1) + '%';
    }
    const score = dir * (mode === 'effect' ? (better || 0) : 1);
    const tone = mode === 'effect'
      ? (score > 0 ? 'good' : score < 0 ? 'warn' : 'flat')
      : (dir > 0 ? 'good' : dir < 0 ? 'warn' : 'flat');
    let label = uiText("上期 {0}，{1}", prevText, (dir === 0 ? uiText('持平') : (dir > 0 ? uiText('上升 ') : uiText('下降 ')) + text));
    if (mode === 'effect' && dir !== 0) label += score > 0 ? uiText('，改善') : score < 0 ? uiText('，变差') : uiText('，中性');
    return { dir, tone, text, label };
  }
  /* 环比徽标（原型 indicator 三 path：上/下/横箭头） */
  function deltaEl(d) {
    const path = d.dir > 0 ? 'M8 14V2M3 7L8 2L13 7' : d.dir < 0 ? 'M8 2V14M3 9L8 14L13 9' : 'M3 8H13';
    const svg = svgEl('svg', { 'aria-hidden': 'true', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' },
      svgEl('path', { d: path }));
    return h('b', { class: 'delta ' + d.tone, 'data-dir': d.dir, title: d.label, 'aria-label': d.label }, svg, d.text);
  }

  /* 指标值格式化（契约 §2.2/§2.3：比率 0..1 ×100 显示；时长单位分钟 → Hh MMm；万 → 千分位） */
  function pct(v) { return v == null ? '—' : (v * 100).toFixed(1) + '%'; }
  function fmtDuration(minutes) {
    if (minutes == null) return '—';
    const m = Math.round(minutes);
    return (m >= 60 ? Math.floor(m / 60) + 'h ' : '') + m % 60 + 'm';
  }
  function fmt(value, unit) {
    if (value == null) return '—';
    if (unit === '%') return pct(value);
    if (unit === '时长') return fmtDuration(value);
    if (unit === '万') return HDLocale.tenThousands(value);
    return Number(value).toLocaleString(HDLocale.tag, { maximumFractionDigits: 2 });
  }
  /* 团队序列色（按 teams 顺序循环，契约 §4.4 模块局部令牌） */
  function teamColor(i, key) {
    // 按全量列表分配颜色，筛选到单个团队时仍能与原曲线对应。
    if (key === 'solo') return 'var(--dlv-solo)';
    const index = filter.teams.findIndex(t => t.teamKey === key);
    return 'var(--dlv-team-' + ((index < 0 ? i : index) % 5 + 1) + ')';
  }
  function teamDot(i, key) { return h('i', { class: 'dlv-dot', style: 'background:' + teamColor(i, key) }); }
  /* 健康徽标四态（契约 §5） */
  const VERDICT = {
    healthy: { text: uiText('健康'), tone: 'var(--dlv-verdict-healthy)' },
    watch: { text: uiText('需关注'), tone: 'var(--dlv-verdict-watch)' },
    risk: { text: uiText('高风险'), tone: 'var(--dlv-verdict-risk)' },
    lowSample: { text: uiText('样本不足'), tone: 'var(--dlv-verdict-low)' },
  };
  /* 目标达标状态五态（契约 §2.2 targetStatus） */
  const TARGET_STATUS = {
    met: { text: uiText('达标'), tone: 'var(--dlv-verdict-healthy)' },
    miss: { text: uiText('未达'), tone: 'var(--dlv-verdict-watch)' },
    risk: { text: uiText('高风险'), tone: 'var(--dlv-verdict-risk)' },
    lowSample: { text: uiText('样本少'), tone: 'var(--dlv-verdict-low)' },
    noData: { text: uiText('缺数'), tone: 'var(--dlv-verdict-low)' },
  };

  /* 截图协议调试开关（契约 §6）：?hdFreeze=1 停自动刷新定时器（只读，不影响正常行为）；
     兼容 hash 查询串（currentQuery 由 app.js 提供，运行期调用） */
  function freeze() {
    try {
      if (new URLSearchParams(location.search).get('hdFreeze') === '1') return true;
      if (typeof currentQuery === 'function' && currentQuery().get('hdFreeze') === '1') return true;
    } catch (e) { /* 忽略：调试开关不影响正常行为 */ }
    return false;
  }

  /* 按团队查询只返回当前团队。保留该产线的可选项，兼容历史接口里重复的单兵行。 */
  function refreshTeamOptions(teams, sel = document.getElementById('dlv-team')) {
    if (!sel || !Array.isArray(teams)) return;
    const options = new Map();
    if (filter.team) filter.teams.forEach(t => options.set(t.teamKey, t));
    teams.forEach(t => options.set(t.teamKey, t));
    filter.teams = Array.from(options.values());
    sel.replaceChildren(h('option', { value: '' }, uiText('全部团队')),
      ...filter.teams.map(t => h('option', { value: t.teamKey }, t.teamName)));
    sel.value = filter.team;
  }

  return {
    filter, PRESET_LABELS, range, localDate, localDateStr, validateCustom,
    resetFor, subscribe, subscribeDisplay, notify, notifyDisplay,
    delta, deltaEl, pct, fmtDuration, fmt, teamColor, teamDot, VERDICT, TARGET_STATUS,
    freeze, refreshTeamOptions,
  };
})();


/* REQ-2026-1743 P1-C：5min 自载区块共享生命周期脚手架（delivery-overview/token-insight 同构收敛，
   预检 §7.4「5min 自载区块脚手架统一」）——定时器/订阅退订/MutationObserver 脱离即停/resize
   防抖重绘统一实现；模块差异点经参数注入（静默刷新载荷/团队范围变更回调/防抖重绘目标）。
   stop/tick/unsub 语义与两模块原内联实现逐字一致；views-token-insight.js 同款消费。 */
function sectionAutoLifecycle(opts) {
  const { section, pid, S, onSilentTick, onFilterChange, onDisplayChange, onResizePaint } = opts;
  let timer = null;
  let resizeT = null;
  let unsub = null, unsubDisplay = null, mo = null;
  function stop() {
    if (timer) { clearInterval(timer); timer = null; }
    if (unsub) unsub();
    if (unsubDisplay) unsubDisplay();
    if (mo) mo.disconnect();
    window.removeEventListener('resize', onResize);
  }
  function tick() {
    if (!section.isConnected || state.projectId !== pid || currentPath() !== '/dashboard') { stop(); return; }
    onSilentTick();
  }
  if (!S.freeze()) timer = setInterval(tick, 5 * 60 * 1000);
  unsub = S.subscribe(() => { if (!section.isConnected) { stop(); return; } onFilterChange(); });
  unsubDisplay = S.subscribeDisplay(() => { if (!section.isConnected) { stop(); return; } onDisplayChange(); });
  // 脱离 DOM 即停（路由离开/项目切换随 render() 全量重建）
  mo = new MutationObserver(() => { if (!section.isConnected) stop(); });
  mo.observe(document.body, { childList: true, subtree: true });
  // REQ-2026-1747（FE-3，design §8.2 迁移清单 2）：disposer 兜底——路由切换 render 统一执行 stop
  // （既有 MutationObserver/isConnected 自清理保留；disposer 幂等双保险，防 observer 漏触发）。
  // views-token-insight.js 经本脚手架同款消费。typeof 守卫（1708 范式）隔离 vm 单测。
  if (typeof registerViewTeardown === 'function') registerViewTeardown(section, stop);
  function onResize() {
    if (!section.isConnected) { window.removeEventListener('resize', onResize); return; }
    if (resizeT) clearTimeout(resizeT);
    resizeT = setTimeout(onResizePaint, 150);
  }
  window.addEventListener('resize', onResize);
  return stop;
}

/* ---------- 区域整体（契约 §4.2/§4.3）：同步返回 section（先渲染 Loading），挂载后自载数据 ---------- */
function deliveryOverviewSection(pid) {
  const S = window.HD_DLV_TOK;
  S.resetFor(pid);
  const section = h('section', { class: 'hd-report dlv', 'aria-label': uiText('交付概览'), 'data-loaded': 'false' });
  const st = {
    data: null, error: null, loading: true, seq: 0, loadedLabel: null,
    tab: 'efficiency', refreshError: null,
  };

  /* ===== 区头：区题 + 健康徽标 + 指标来源弹层入口 ===== */
  const verdictEl = h('span', { class: 'dlv-verdict', id: 'dlv-verdict' });
  const helpDlg = h('dialog', { class: 'dlv-help', id: 'dlv-help', 'aria-label': uiText('指标来源与更新规则') });
  const head = h('div', { class: 'dlv-row dlv-head' },
    h('div', { class: 'dlv-name' }, h('h2', { class: 'major' }, uiText('交付概览')), verdictEl),
    h('button', { class: 'dlv-about', type: 'button', onclick: () => { paintHelp(); helpDlg.showModal(); } }, uiText('指标来源与更新规则')));

  /* ===== 全局筛选（两模块共享状态，各自请求）：团队 select + 时间范围 SegControl + 自定义 ===== */
  const teamSel = h('select', { id: 'dlv-team', 'aria-label': uiText('团队'), onchange: e => { S.filter.team = e.target.value; S.notify(); } },
    h('option', { value: '' }, uiText('全部团队')));
  const customHost = h('div', { class: 'dlv-custom-host' });
  S.refreshTeamOptions(S.filter.teams, teamSel);
  // 自定义为草稿，只有点击应用后才替换交付和 Token 共用的生效窗口。
  let draftPreset = S.filter.preset;
  const rangeSeg = SegControl({
    ariaLabel: uiText('统计时间范围'),
    options: [
      { value: '3d', label: uiText('近 3 天'), title: uiText('近 3×24 小时滚动窗口') },
      { value: '8d', label: uiText('近 8 天'), title: uiText('近 8×24 小时滚动窗口（默认）') },
      { value: '14d', label: uiText('近 14 天'), title: uiText('近 14×24 小时滚动窗口') },
      { value: 'custom', label: uiText('自定义'), title: uiText('自定义起止日期（含结束日全天）') },
    ],
    active: S.filter.preset,
    onChange: v => {
      if (draftPreset === v) return;
      draftPreset = v;
      if (v !== 'custom') S.filter.preset = v;
      paintControls();
      if (v !== 'custom') S.notify();   // 自定义待「应用」后才发请求（旧模块先例）
    },
  });
  const controls = h('div', { class: 'dlv-row dlv-controls' }, teamSel, rangeSeg, customHost);
  /* 数据截至时间（区头常显，契约 §4.2）+ 观测口径 + 静默刷新失败提示 */
  const stampEl = h('div', { class: 'dlv-stamp hint' });

  function paintControls() {
    rangeSeg.querySelectorAll('button').forEach(b => {
      const on = b.textContent === S.PRESET_LABELS[draftPreset];
      b.classList.toggle('active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    teamSel.value = S.filter.team;
    customHost.innerHTML = '';
    if (draftPreset !== 'custom') return;
    const errEl = h('span', { class: 'hint dlv-custom-error', role: 'alert' });
    const startInput = h('input', { type: 'date', class: 'ti', value: S.filter.customStart, 'aria-label': uiText('起始日期'),
      oninput: () => { errEl.textContent = ''; } });
    const endInput = h('input', { type: 'date', class: 'ti', value: S.filter.customEnd, 'aria-label': uiText('结束日期'),
      oninput: () => { errEl.textContent = ''; } });
    function apply() {
      const msg = S.validateCustom(startInput.value, endInput.value);
      if (msg) { errEl.textContent = msg; return; }   // 内联中文提示，不发请求
      Object.assign(S.filter, { preset: 'custom', customStart: startInput.value, customEnd: endInput.value });
      errEl.textContent = '';
      S.notify();
    }
    const applyBtn = h('button', { class: 'btn sm primary', type: 'button', onclick: apply }, uiText('应用'));
    [startInput, endInput].forEach(inp => inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); apply(); }
    }));
    customHost.append(h('div', { class: 'dlv-custom' }, startInput, h('span', { class: 'hint' }, uiText('至')), endInput, applyBtn, errEl));
  }

  /* ===== 着色规则 + 图例键（纯前端零请求） ===== */
  const toneSel = h('select', { id: 'dlv-toneMode', 'aria-label': uiText('环比颜色规则'), onchange: e => { S.filter.toneMode = e.target.value; S.notifyDisplay(); } },
    h('option', { value: 'direction' }, uiText('按涨跌着色')),
    h('option', { value: 'effect' }, uiText('按表现着色')));
  const trendKey = h('div', { class: 'dlv-trendkey', id: 'dlv-trendkey' });
  const trendbar = h('div', { class: 'dlv-trendbar' }, toneSel, trendKey);
  function paintTrendKey() {
    toneSel.value = S.filter.toneMode;
    trendKey.innerHTML = '';
    if (S.filter.toneMode === 'direction') {
      trendKey.append(S.deltaEl({ dir: 1, tone: 'good', text: uiText('上升'), label: uiText('数值上升') }),
        S.deltaEl({ dir: -1, tone: 'warn', text: uiText('下降'), label: uiText('数值下降') }),
        S.deltaEl({ dir: 0, tone: 'flat', text: uiText('持平'), label: uiText('数值持平') }));
    } else {
      trendKey.append(h('span', null, uiText('箭头表示涨跌')),
        h('b', { class: 'delta good' }, uiText('改善')), h('b', { class: 'delta warn' }, uiText('变差')), h('b', { class: 'delta flat' }, uiText('中性 / 持平')));
    }
  }

  /* ===== 六指标网格 ===== */
  const overviewEl = h('div', { class: 'dlv-overview', id: 'dlv-overview' });
  function paintOverview() {
    overviewEl.innerHTML = '';
    const mode = S.filter.toneMode;
    (st.data.overview || []).forEach(m => {
      const strong = h('strong', null, S.fmt(m.value, m.unit === '项' ? 'count' : m.unit));
      if (m.key === 'completed') strong.append(h('span', null, uiText('项')));
      if (m.key === 'blocked') {
        const inflight = m.extra && m.extra.inflight != null ? m.extra.inflight : null;
        strong.append(h('span', null, inflight == null ? uiText(' 项') : uiText(" / {0} 项在途", inflight)));
      }
      if (m.value != null) strong.append(S.deltaEl(S.delta(m.value, m.prev, m.unit, m.better, mode)));
      else strong.append(S.deltaEl(S.delta(null, null, m.unit, m.better, mode)));
      let targetRow;
      if (m.target) {
        const ts = S.TARGET_STATUS[m.targetStatus] || S.TARGET_STATUS.noData;
        targetRow = h('small', { class: 'target', style: '--tone:' + ts.tone }, m.target.label,
          h('span', null, ts.text));
      } else {
        targetRow = h('small', null, uiText('按需求去重'));
      }
      overviewEl.append(h('div', { class: 'metric', title: m.definition },
        h('label', null, m.label), strong, targetRow));
    });
  }

  /* ===== 产线交付效率子题 + 显示环比开关 + 六页签 ===== */
  const deltaToggle = h('input', { type: 'checkbox', id: 'dlv-deltaToggle', checked: S.filter.showDelta ? '' : null,
    onchange: e => { S.filter.showDelta = e.target.checked; S.notifyDisplay(); } });
  const comparison = h('div', { class: 'dlv-row dlv-comparison' },
    h('h2', null, uiText('产线交付效率')),
    h('label', { class: 'switch' }, deltaToggle, uiText(' 显示环比')));
  const tabsEl = h('div', { class: 'dlv-tabs', id: 'dlv-tabs', role: 'tablist', 'aria-label': uiText('交付分析页签') });
  function paintTabs() {
    tabsEl.innerHTML = '';
    (st.data.tabs || []).forEach(t => {
      tabsEl.append(h('button', {
        type: 'button', role: 'tab', 'aria-pressed': t.key === st.tab ? 'true' : 'false',
        'aria-selected': t.key === st.tab ? 'true' : 'false',
        class: t.key === st.tab ? 'active' : '', title: t.source,
        onclick: () => {
          if (st.tab === t.key) return;
          st.tab = t.key;
          paintTable();
          paintTabs();
          tabsEl.querySelector('[aria-selected="true"]').focus({ preventScroll: true });
        },
      }, t.label));
    });
  }

  /* ===== 团队×指标表（首列团队固定；保留网格线、无进度条） ===== */
  const colsEl = h('thead', { id: 'dlv-cols' });
  const rowsEl = h('tbody', { id: 'dlv-rows' });
  const tableWrap = h('div', { class: 'table' }, h('table', null, colsEl, rowsEl));
  const hintEl = h('small', { id: 'dlv-hint' });
  const prevNoteEl = h('small', null, uiText('环比上期　·　pp 为百分点'));
  const noteRow = h('div', { class: 'dlv-row note' }, hintEl, prevNoteEl);
  const defsEl = h('details', { class: 'dlv-defs', id: 'dlv-defs' }, h('summary', null, uiText('查看本页计算口径')), h('div', { class: 'keys', id: 'dlv-keys' }));
  function paintTable() {
    const data = st.data;
    const tab = (data.tabs || []).find(t => t.key === st.tab) || (data.tabs || [])[0];
    if (!tab) return;
    const mode = S.filter.toneMode;
    colsEl.innerHTML = '';
    colsEl.append(h('tr', null, h('th', { scope: 'col' }, uiText('团队')),
      tab.metrics.map(m => h('th', { scope: 'col', title: m.definition + (m.better === -1 ? uiText(' · 越低越好') : m.better === 1 ? uiText(' · 越高越好') : '') }, m.label))));
    rowsEl.innerHTML = '';
    (data.teams || []).forEach((team, ti) => {
      const tr = h('tr', null, h('th', { scope: 'row' }, h('div', { class: 'name' }, S.teamDot(ti, team.teamKey), team.teamName)));
      tab.metrics.forEach(m => {
        if (!m.available) {
          tr.append(h('td', { title: m.unavailableReason || m.definition },
            h('div', { class: 'cell' }, h('span', { class: 'val', 'aria-label': uiText('暂无数据') }, '—'))));
          return;
        }
        const c = (m.cells || {})[team.teamKey] || { value: null, prev: null, sample: 0 };
        const valTitle = uiText("样本 {0}{1}", (c.sample || 0), (c.value == null ? ' · ' + m.definition : ''));
        tr.append(h('td', null, h('div', { class: 'cell' },
          h('span', { class: 'val', title: valTitle }, S.fmt(c.value, m.unit)),
          h('span', { class: 'diff' }, S.deltaEl(S.delta(c.value, c.prev, m.unit, m.better, mode))))));
      });
      rowsEl.append(tr);
    });
    hintEl.textContent = tab.hint || '';
    prevNoteEl.textContent = uiText("环比上期（{0} ~ {1}）　·　pp 为百分点", String(data.prevSince || '').slice(0, 10), String(data.prevUntil || '').slice(0, 10));
    const keys = defsEl.querySelector('#dlv-keys');
    keys.innerHTML = '';
    keys.append(h('div', { class: 'dlv-src', style: 'grid-column:1/-1' }, tab.source));
    tab.metrics.forEach(m => keys.append(h('div', null, h('b', null, m.label), m.definition)));
  }

  /* ===== 异常建议（无异常整区隐藏；首条直显，其余展开） ===== */
  const attentionEl = h('aside', { class: 'dlv-attention', id: 'dlv-attention', 'aria-live': 'polite' });
  function paintAttention() {
    const items = st.data.attention || [];
    attentionEl.hidden = !items.length;
    attentionEl.innerHTML = '';
    if (!items.length) return;
    attentionEl.append(h('div', { class: 'focus' }, h('b', null, uiText('需关注')),
      h('span', null, items[0].text, items[0].detail ? h('small', { class: 'dlv-att-detail' }, items[0].detail) : null)));
    if (items.length > 1) {
      attentionEl.append(h('details', null, h('summary', null, uiText("其余 {0} 条", (items.length - 1))),
        items.slice(1).map(it => h('p', null, it.text, it.detail ? h('small', { class: 'dlv-att-detail' }, it.detail) : null))));
    }
  }

  /* ===== 指标来源与更新规则弹层（真实来源声明，删除原型「静态样例」文案） ===== */
  function paintHelp() {
    helpDlg.innerHTML = '';
    const data = st.data || {};
    const meta = data.meta || {};
    helpDlg.append(h('div', { class: 'dlv-row' }, h('h2', null, uiText('指标来源与更新规则')),
      h('button', { class: 'btn sm', type: 'button', onclick: () => helpDlg.close() }, uiText('关闭　×'))));
    helpDlg.append(h('p', null, uiText("以下为真实数据来源与更新规则，更新频率为设计目标值：交付与 Token 聚合每 5 分钟自动刷新；当前阻塞基于 30 秒观测快照（重启后首轮重建）；团队通道用量经 SLS 延迟补采（终态后约 60 分钟，6 小时退避自愈）。趋势按执行结束日归集，完成需求按最终完成日归集，二者分母不同。无事件或无分母显示 —，不伪造干预、验收或工具效果。")));
    if (meta.backfillNote) helpDlg.append(h('p', null, meta.backfillNote));
    if (meta.observationNote) helpDlg.append(h('p', null, meta.observationNote));
    if (Array.isArray(meta.sources) && meta.sources.length) {
      helpDlg.append(h('p', null, uiText("消费数据表：{0}", meta.sources.join(HDLocale.listSeparator))));
    }
    (data.tabs || []).forEach(t => {
      helpDlg.append(h('h3', null, t.label), h('p', null, t.source),
        h('div', { class: 'dict' }, t.metrics.map(m => h('div', null, h('b', null, m.label),
          m.definition + (m.available ? '' : uiText("（不可得：{0}）", (m.unavailableReason || uiText('无结构化来源'))))))));
    });
  }

  /* ===== 数据区（Loading / 区域级错误态 + 独立重试 / 成功渲染） ===== */
  const bodyHost = h('div', { class: 'dlv-body' });
  section.append(head, controls, stampEl, trendbar, overviewEl, comparison, tabsEl, tableWrap, noteRow, defsEl, attentionEl, helpDlg, bodyHost);
  // 注：overviewEl/tabsEl/tableWrap 等常驻骨架在数据到达前隐藏，Loading/错误态置于 bodyHost
  const skeleton = [trendbar, overviewEl, comparison, tabsEl, tableWrap, noteRow, defsEl, attentionEl];
  function setSkeletonVisible(v) { skeleton.forEach(el => { el.style.display = v ? '' : 'none'; }); }

  function paint() {
    try {
      section.classList.toggle('noDiff', !S.filter.showDelta);
      paintTrendKey();
      if (st.loading && !st.data) {
        setSkeletonVisible(false);
        bodyHost.innerHTML = '';
        bodyHost.append(Loading(uiText('交付概览加载中…')));
        section.setAttribute('data-loaded', 'false');
        return;
      }
      if (st.error) {
        setSkeletonVisible(false);
        bodyHost.innerHTML = '';
        bodyHost.append(ErrorState({ title: uiText('交付概览加载失败'), detail: st.error, onRetry: () => reload() }));
        section.setAttribute('data-loaded', 'false');
        return;
      }
      if (!st.data) return;
      setSkeletonVisible(true);
      bodyHost.innerHTML = '';
      const health = st.data.health || {};
      const vd = S.VERDICT[health.level] || S.VERDICT.lowSample;
      verdictEl.textContent = vd.text;
      verdictEl.style.setProperty('--tone', vd.tone);
      verdictEl.title = uiText("完成需求样本 {0} 项；样本不足 10 项时仅评价在途阻塞", (health.sample || 0));
      paintOverview(); paintTabs(); paintTable(); paintAttention();
      // 数据截至时间（区头常显）+ 观测口径 + 静默刷新失败提示（保留旧数据展示）
      const meta = st.data.meta || {};
      stampEl.innerHTML = '';
      // 原生 append 会把 null 渲染为字符串，须过滤（h()/appendChildren 才跳过 null）
      [
        uiText("数据截至 {0}", chartGeneratedLabel(st.data.generatedAt)),
        meta.observationNote ? h('span', { class: 'dlv-stamp-note' }, '　·　' + meta.observationNote) : null,
        st.refreshError ? h('span', { class: 'dlv-refresh-error', role: 'alert' }, uiText("　·　自动刷新失败（{0}），展示最近成功数据 ", st.refreshError),
          h('button', { class: 'btn sm', type: 'button', onclick: () => reload() }, uiText('重试'))) : null,
      ].forEach(n => { if (n != null) stampEl.append(n); });
      section.setAttribute('data-loaded', 'true');
    } catch (e) {
      // 渲染异常兜底（旧模块先例）：绝不阻塞总览其余内容
      console.warn(uiText('交付概览区域渲染异常，区域降级'), e);
      setSkeletonVisible(false);
      bodyHost.innerHTML = '';
      bodyHost.append(h('div', { class: 'hint' }, uiText("交付概览区域渲染异常（{0}），总览其余内容不受影响，刷新页面可重试", (e && e.message ? e.message : uiText('未知错误')))));
      section.setAttribute('data-loaded', 'false');
    }
  }

  /* 仅重请求本端点 + 重渲染本区域（不调 render()、不触发其他区域请求）；
     silent=true 为自动刷新：保留旧数据展示直至新数据到达 */
  function reload(silent) {
    const r = S.range(S.filter.preset, S.filter.customStart, S.filter.customEnd);
    const reqLabel = S.PRESET_LABELS[S.filter.preset] || S.filter.preset;
    if (!silent) { st.loading = true; st.error = null; }
    st.refreshError = null;
    st.seq += 1;
    const mySeq = st.seq;
    if (!silent) paint();
    API.getDeliveryOverview(pid, r.since, r.until, S.filter.team || undefined).then(data => {
      if (mySeq !== st.seq || !section.isConnected || state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期交付概览响应：范围或项目已切换'), pid, '→', state.projectId);
        return;
      }
      st.data = HDLocale.metrics(data); st.loadedLabel = reqLabel; st.loading = false; st.error = null;
      S.refreshTeamOptions(st.data.teams);
      paint();
    }).catch(e => {
      if (mySeq !== st.seq || !section.isConnected || state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期交付概览错误响应：范围或项目已切换'), pid, '→', state.projectId);
        return;
      }
      st.loading = false;
      if (silent && st.data) { st.refreshError = (e && e.message) || uiText('未知错误'); paint(); }
      else { st.error = (e && e.message) || uiText('未知错误'); paint(); }
    });
  }

  /* ===== 自动刷新（5 分钟静默；路由离开/项目切换即停；hdFreeze=1 停定时器） ===== */
  /* REQ-2026-1743 P1-C：同构脚手架收敛至 sectionAutoLifecycle（差异点经参数注入，语义逐字一致） */
  sectionAutoLifecycle({
    section, pid, S,
    onSilentTick: () => reload(true),
    onFilterChange: () => reload(),
    onDisplayChange: () => paint(),
    onResizePaint: () => { if (st.data) paintTable(); },
  });

  paintControls();
  paint();      // 先渲染 Loading 态
  reload();     // 默认近 8 天首次请求（仅本端点）
  return section;
}
