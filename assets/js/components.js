/* ============================================================
   黑灯产线 · 公共组件库（REQ-2026-1521 / UI-01 设计 §3.7）
   纯函数 + h() 构建，全部消费 Design Tokens（assets/css/tokens.css）。
   加载序：ui.js 之后、views-*.js 之前（index.html 严格登记）。
   供首页五区域与后续业务页重构复用；不引入框架/构建/ES modules。
   ============================================================ */

/* ---------- 当前产线的资源与共享平台连接 ---------- */
function resourceToolbar({ project, kind, pair, systems, items, status, sync, create, choose, search, stats }) {
  const name = kind === 'repo' ? uiText('代码库') : uiText('流水线');
  const options = resourceOptions(pair, systems, items);
  const provider = resourceInstance(pair);
  const connected = systems.some(p => resourceInstance(p) === provider);
  const bound = projectInstance(kind);
  const canManage = canManageProject(project);
  const source = connected || bound || items.length ? resourceSourceName(provider) : uiText('未选择');
  const detail = !connected && items.length ? uiText('仅有快照')
    : status.incomplete ? uiText('部分连接读取失败')
    : !connected && bound ? uiText('缺少连接') : !bound && connected ? uiText('系统默认') : '';
  const settings = canManage ? h('a', { class: 'resource-settings', href: '#' + resourceSettingsPath(project, kind) },
    options.length ? uiText('管理数据源') : uiText('接入数据源')) : null;
  const picker = canManage && options.length ? h('button', { class: 'btn primary sm resource-choose', type: 'button',
    onclick: () => choose(options) }, uiText("选择{0}", name)) : null;
  return h('div', { class: 'resource-bar' },
    h('div', { class: 'resource-line' },
      h('div', { class: 'resource-info' },
        h('span', { class: 'muted' }, uiText('本产线数据源')),
        h('strong', null, source),
        detail ? h('span', { class: 'resource-detail' }, detail) : null),
      settings,
      h('div', { class: 'resource-buttons' }, connected ? sync : null, connected ? create : null, picker)),
    h('div', { class: 'resource-tools' }, search, stats));
}

/** 从平台连接返回时仅打开选择器，先消费一次性参数，刷新或保存后不会重复打开。 */
function openResourceChoice(wrap, project, kind) {
  if (currentQuery().get('choose') !== '1') return;
  requestAnimationFrame(() => {
    if (!wrap.isConnected || currentPath() !== projectResourcePath(project, kind)) return;
    const params = currentQuery();
    if (params.get('choose') !== '1') return;
    params.delete('choose');
    history.replaceState(null, '', '#' + currentPath() + (params.size ? '?' + params : ''));
    wrap.querySelector('.resource-choose')?.click();
  });
}

function resourceEmptyText(kind, systems, status, canManage, hasSnapshot) {
  const name = kind === 'repo' ? uiText('代码库') : uiText('流水线');
  if (status.incomplete && !systems.length && !hasSnapshot) return uiText('暂时无法读取数据源，请刷新重试。');
  if (!systems.length && !hasSnapshot) return canManage
    ? uiText("请先接入支持{0}的平台，再为本产线选择{1}。", name, name)
    : uiText("请联系管理员接入{0}数据源。", name);
  return uiText("本产线尚未选择{0}。{1}", name, (canManage ? uiText("点击「选择{0}」添加。", name) : uiText('请联系产线管理员添加。')));
}

/** 选择器只修改产线引用。先按实例读取资源，快速切换时只接受最后一次请求的结果。 */
function openResourcePicker({ project, kind, pair, sources, initialItems, selected, optionLabel, loadItems, row, pageSize, save }) {
  const repo = kind === 'repo';
  const name = repo ? uiText('代码库') : uiText('流水线');
  const unit = repo ? uiText('个') : uiText('条');
  const active = resourceInstance(pair);
  const list = sources?.length ? sources : [pair];
  const key = p => p.source + '|' + (p.inst || '');
  let cur = list.find(p => key(p) === key(pair)) || list[0];
  let items = [], checked = new Set(), generation = 0, shown = 0;
  let busy = false;
  const same = () => key(cur) === key(pair);
  const replacing = () => !same() && !!project.sources?.[kind]?.provider;
  const host = h('div', { class: 'resource-picker' });
  const intro = h('p', { class: 'picker-note' });
  const counter = h('span', { class: 'dim', 'aria-live': 'polite' });
  const box = h('div', { class: 'pick-list' });
  const results = h('div', null);
  const search = input({ placeholder: repo ? uiText('搜索仓库全名…') : uiText('搜索流水线名称…') });
  search.setAttribute('aria-label', uiText("筛选{0}", name));
  search.addEventListener('input', () => { shown = pageSize(cur); draw(); });
  const sourceSelect = select({
    options: list.map(p => ({ value: key(p), label: optionLabel(p) + (p.snapshotOnly ? uiText('（快照）') : '') })),
    value: key(cur), disabled: list.length === 1,
    onChange: value => { if (!busy) load(list.find(p => key(p) === value) || cur); },
  });
  const refreshButton = () => h('button', { class: 'source-action', type: 'button', onclick: () => load(cur, true) }, uiText('刷新列表'));
  const refresh = refreshButton();
  const submit = h('button', { class: 'btn primary', onclick: commit }, uiText('保存'));
  const cancel = h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消'));
  const dlg = modal({
    title: uiText("选择{0} · {1}", name, project.name), width: 560,
    body: [field({ label: uiText('数据源'), control: sourceSelect }), intro, host],
    footer: [cancel, submit],
    onClose: () => { generation++; },
  });
  function count() {
    const filtered = search.value.trim().toLowerCase();
    const total = filtered ? items.filter(r => r.name.toLowerCase().includes(filtered)).length : items.length;
    counter.textContent = uiText("共 {0} {1} · 已选 {2} {3}", total, unit, checked.size, unit);
    submit.disabled = busy || !items.length || (!same() && !checked.size);
  }
  function toggle(yes) {
    box.querySelectorAll('input').forEach(cb => {
      cb.checked = yes;
      if (yes) checked.add(cb.dataset.id); else checked.delete(cb.dataset.id);
    });
    count();
  }
  const tools = h('div', { class: 'picker-tools' }, counter, refresh,
    h('button', { class: 'btn sm', title: uiText('选中当前显示的资源'), onclick: () => toggle(true) }, uiText('全选')),
    h('button', { class: 'btn sm', title: uiText('取消当前显示的选择'), onclick: () => toggle(false) }, uiText('全不选')));
  function draw() {
    const kw = search.value.trim().toLowerCase();
    const filtered = kw ? items.filter(r => r.name.toLowerCase().includes(kw)) : items;
    const visible = filtered.slice(0, shown);
    box.innerHTML = '';
    for (const item of visible) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = checked.has(item.id);
      cb.dataset.id = item.id;
      cb.addEventListener('change', () => {
        if (cb.checked) checked.add(item.id); else checked.delete(item.id);
        count();
      });
      box.append(row(cur, item, cb));
    }
    results.innerHTML = '';
    if (visible.length) results.append(box);
    else results.append(h('p', { class: 'hint' }, repo ? uiText('没有匹配的仓库') : uiText('没有匹配的流水线')));
    if (visible.length < filtered.length) results.append(h('button', { class: 'btn sm ghost',
      onclick: () => { shown += pageSize(cur); draw(); } },
      uiText("加载更多（已显示 {0} / 共 {1}）", visible.length, filtered.length)));
    count();
  }
  async function load(p, force = false, initial = false) {
    const request = ++generation;
    cur = p;
    const previous = force ? checked : same() ? selected : new Set();
    items = [];
    search.value = '';
    submit.disabled = true;
    submit.textContent = replacing() ? uiText('更换并保存') : uiText('保存');
    intro.textContent = replacing()
      ? uiText("保存后将替换本产线在 {0} 的{1}选择。原平台资源保留。", resourceSourceName(active), name)
      : uiText("只更新本产线显示的{0}，不会删除平台上的资源。", name);
    intro.className = 'picker-note' + (replacing() ? ' warning' : '');
    host.innerHTML = '';
    host.append(h('span', { class: 'hint' }, spinner(), uiText(" 正在加载{0}…", name)));
    try {
      let loaded;
      if (p.snapshotOnly || (initial && same())) loaded = initialItems;
      else {
        let snap = await (force ? p.sync() : p.get());
        if (request !== generation) return;
        if (!force && snap.items == null && !snap.lastError) snap = await p.sync();
        if (request !== generation) return;
        if (snap.lastError) throw new Error(snap.lastError);
        loaded = loadItems(p, snap);
      }
      items = loaded;
      checked = new Set(items.filter(x => previous.has(x.id)).map(x => x.id));
      shown = pageSize(cur);
      host.innerHTML = '';
      refresh.hidden = !!p.snapshotOnly;
      if (!items.length) {
        host.append(h('div', { class: 'picker-tools' }, uiText("此实例暂无可选{0}", name), p.snapshotOnly ? null : refreshButton()));
        return;
      }
      if (Number.isFinite(shown) || items.length > 10) host.append(search);
      host.append(tools, results);
      draw();
    } catch (e) {
      if (request !== generation) return;
      items = [];
      submit.disabled = true;
      host.innerHTML = '';
      host.append(h('div', { class: 'picker-tools', role: 'alert' }, uiText("读取失败，{0}", e.message),
        h('button', { class: 'btn sm', onclick: () => load(p, force) }, uiText('重试'))));
    }
  }
  async function commit() {
    if (submit.disabled || busy || currentProject()?.id !== project.id) return;
    const ids = items.filter(x => checked.has(x.id)).map(x => x.id);
    busy = true;
    submit.disabled = sourceSelect.disabled = cancel.disabled = true;
    host.inert = true;
    submit.textContent = uiText('保存中…');
    try {
      await save(cur, ids, items, same());
      dlg.close();
    } catch (e) {
      toast(uiText("保存失败，{0}", e.message), 'red');
      sourceSelect.disabled = list.length === 1;
      busy = cancel.disabled = submit.disabled = host.inert = false;
      submit.textContent = replacing() ? uiText('更换并保存') : uiText('保存');
    }
  }
  load(cur, false, true);
}

/* ---------- 分段控件（趋势视角 / 通用 TAB 切换） ---------- */
function SegControl(o) {
  const seg = h('div', { class: 'seg' + (o.class ? ' ' + o.class : ''), role: 'group', 'aria-label': o.ariaLabel || null });
  (o.options || []).forEach(opt => {
    seg.append(h('button', {
      type: 'button',
      class: opt.value === o.active ? 'active' : '',
      'aria-pressed': opt.value === o.active ? 'true' : 'false',
      title: opt.title || null,
      onclick: () => o.onChange && o.onChange(opt.value),
    }, opt.label));
  });
  return seg;
}

/* ---------- 主题切换器（三态 dark/light/system；切换仅换属性，不重载页面） ---------- */
/* 工具栏菜单。原生按钮保留 Tab/空格语义，打开期间支持方向键、Esc 和点外关闭。 */
function toolbarMenu(id, label, glyph, rows) {
  const root = h('span', { class: 'toolbar-menu' });
  const trigger = h('button', { class: 'icon-btn tool-trigger', type: 'button', 'aria-label': label,
    title: label, 'aria-expanded': 'false', 'aria-controls': id }, icon(glyph, 18));
  const list = h('div', { id, class: 'tool-options', hidden: true, role: 'group', 'aria-label': label }, rows);
  function outside(e) { if (e.type === 'hashchange' || !root.contains(e.target)) close(); }
  function close(focus = false) {
    list.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('focusin', outside);
    window.removeEventListener('hashchange', outside);
    if (focus) trigger.focus({ preventScroll: true });
  }
  function open() {
    list.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    const bounds = trigger.getBoundingClientRect();
    list.style.left = Math.max(8, Math.min(bounds.left, window.innerWidth - list.offsetWidth - 10)) - root.getBoundingClientRect().left + 'px';
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside);
    window.addEventListener('hashchange', outside);
    (list.querySelector('[aria-pressed="true"]') || rows[0]).focus({ preventScroll: true });
  }
  trigger.addEventListener('click', () => list.hidden ? open() : close(true));
  list.addEventListener('click', e => {
    if (e.target.closest('button')) close(list.contains(document.activeElement));
  });
  root.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !list.hidden) { e.preventDefault(); e.stopPropagation(); close(true); return; }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    e.preventDefault();
    if (list.hidden) { open(); return; }
    const index = rows.indexOf(document.activeElement);
    const next = e.key === 'End' ? rows.length - 1 : e.key === 'Home' ? 0
      : (index + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    rows[next].focus();
  });
  root.append(trigger, list);
  return root;
}

function ThemeSwitcher(o) {
  const prefs = [
    { value: 'light', label: uiText('浅色'), icon: 'hd-sun' },
    { value: 'dark', label: uiText('深色'), icon: 'hd-moon' },
    { value: 'system', label: uiText('跟随系统'), icon: 'hd-auto-theme' },
  ];
  const items = prefs.map(p => h('button', {
    type: 'button', dataset: { pref: p.value },
    onclick: () => { o.onChange(p.value); paint(p.value); },
  }, icon(p.icon, 17), h('span', { class: 'grow' }, p.label), icon('hd-done', 16)));
  const wrap = toolbarMenu('appearance-options', uiText('外观'), 'hd-auto-theme', items);
  wrap.classList.add('theme-wrap');
  wrap.lastElementChild.classList.add('theme-control');
  function paint(pref) {
    items.forEach(b => b.setAttribute('aria-pressed', String(b.dataset.pref === pref)));
    const selected = prefs.find(p => p.value === pref) || prefs[2];
    wrap.firstElementChild.title = uiText("外观（{0}）", selected.label);
    wrap.firstElementChild.replaceChildren(icon(selected.icon, 18));
  }
  wrap.setThemePref = paint;
  paint(o.pref);
  return wrap;
}

/* ---------- 状态标签（原型 .pill 四态机制；tone 经 data.js TONE_TOKENS 映射令牌） ---------- */
function StatusPill(o) {
  // o: { state:'running'|'completed'|'failed'|'pending', label } 或 { tone, label }
  if (o.state) return h('span', { class: 'pill ' + o.state }, o.label);
  const t = (typeof TONE_TOKENS !== 'undefined' && TONE_TOKENS[o.tone]) || TONE_TOKENS.gray;
  const tint = t.bg ? 'var(' + t.bg + ')' : 'color-mix(in srgb, var(' + t.spot + ') 14%, var(--surface))';
  return h('span', {
    class: 'pill',
    style: '--fg:var(' + t.fg + ');--tint:' + tint + ';--spot:var(' + t.spot + ')',
  }, o.label);
}

/* ---------- Agent 头像（AgentCore Design System 契约：--ac 色调 + --mask 字形遮罩） ---------- */
function AgentAvatar(o) {
  // o: { kind:'agent'|'human'|'system', name, role, agentId, size, glyph, ac }
  const size = o.size || 40;
  if (o.kind === 'human') {
    const ch = (o.name || '?').charAt(0).toUpperCase();
    return h('span', { class: 'avatar human', 'aria-label': o.name || null,
      style: 'width:' + size + 'px;height:' + size + 'px;font-size:' + (size * 0.38).toFixed(2) + 'px' }, ch);
  }
  if (o.kind === 'system') {
    return h('span', { class: 'hd-ev-ic', 'aria-label': o.name || uiText('系统'), style: 'width:' + size + 'px;height:' + size + 'px' },
      icon(o.icon || 'server', Math.round(size * 0.55)));
  }
  const ac = o.ac || agentAcOf(o.role, o.agentId);
  const glyph = o.glyph || agentGlyphOf(o.role, o.agentId);
  return h('span', { class: 'avatar', 'aria-label': o.name || null,
    style: '--ac:var(' + ac + ');width:' + size + 'px;height:' + size + 'px' },
    h('i', { style: '--mask:var(' + glyph + ')' }));
}

/* ---------- 团队成员卡片（首页团队网格） ---------- */
function MemberCard(o) {
  // o: { member:{agentId,name,role}, hint, working, error, leaderTag, onClick }
  // REQ-2026-1527（设计 §6.7）：leaderTag=true 时名前加「负责人」小标（additive 可选入参，旧调用零影响）；
  // 色调复用既有 t-purple 令牌（与领队头像同色系），不新增色板，深浅主题均经现有 token；
  // 内联压缩尺寸对齐 miniBadge 先例（标准 bdg 21px → 16px），不改 ui.js / CSS
  const leaderTag = o.leaderTag
    ? h('span', { class: 'bdg t-purple', title: uiText('团队负责人（统筹）'),
        style: 'font-size:10.5px;height:16px;padding:0 5px;margin-right:6px;vertical-align:middle' }, uiText('负责人'))
    : null;
  return h('button', { class: 'row hd-member', type: 'button', title: uiText("查看{0}的状态与关联任务", o.member.name),
    'aria-label': [o.member.name, o.leaderTag ? uiText('负责人') : null, o.hint].filter(Boolean).join(' · '),
    onclick: () => o.onClick && o.onClick(o.member) },
    AgentAvatar({ kind: 'agent', name: o.member.name, role: o.member.role, agentId: o.member.agentId, size: 40 }),
    h('div', { class: 'grow' },
      h('b', { class: 'truncate' }, leaderTag, o.member.name),
      h('span', { class: 'hint truncate' + (o.error ? ' failed' : o.working ? ' working' : '') },
        o.working ? h('i', { class: 'dot' }) : null, o.hint)));
}

/* ---------- 指标项（趋势区三联指标；点击打开口径说明） ---------- */
function MetricStat(o) {
  return h('button', { class: 'hd-stat', type: 'button', title: o.title || uiText('查看指标明细与统计口径'),
    onclick: () => o.onClick && o.onClick() },
    h('span', null, o.label),
    h('strong', null, o.value));
}

/* ---------- 柱状图（12 周趋势；当前周品牌主色突出；点击看周明细） ---------- */
/* REQ-2026-1530 ③：周标签按实际渲染宽度抽稀——相邻可见标签保留 ≥6px 可见缝隙，
   优先保留末柱「本周」（恒显）；仅以 visibility 隐藏标签文字，柱体、点按区域与数据零改动。
   以实际几何（offsetLeft/offsetWidth）度量，容器尺寸变化经 ResizeObserver 自动重算，
   替代原 CSS 固定偶数位抽稀（窄屏下「12/07」与「本周」交叠的根因）。 */
const BAR_LABEL_GAP = 6;
function fitBarWeekLabels(bars) {
  if (!bars.isConnected) return;
  const items = Array.from(bars.querySelectorAll('.bar-item'));
  if (!items.length) return;
  const width = bars.clientWidth;
  if (!width) return;
  let prevLeft = Infinity; // 右侧最近一个保留标签的左缘
  for (let i = items.length - 1; i >= 0; i--) {
    const label = items[i].querySelector('.bar-week');
    if (!label) continue;
    const w = label.offsetWidth; // visibility:hidden 不影响布局宽度，可再度量
    const center = items[i].offsetLeft + items[i].offsetWidth / 2;
    const left = center - w / 2;
    const right = center + w / 2;
    const last = i === items.length - 1;
    const keep = last || (right + BAR_LABEL_GAP <= prevLeft && left >= 0 && right <= width);
    label.style.visibility = keep ? '' : 'hidden';
    if (keep) prevLeft = left;
  }
}
/* 等距的周统计。分段三次曲线在极值处保持水平，绘制范围始终在相邻数据点间。 */
function weeklyPath(values, ceiling) {
  const step = 100 / values.length;
  const points = values.map((n, i) => [(i + 0.5) * step, 100 - n * 100 / ceiling]);
  const slopes = points.map(([x, y], i) => {
    if (!i || i === points.length - 1) return 0;
    const a = y - points[i - 1][1], b = points[i + 1][1] - y;
    return a * b > 0 ? 2 * a * b / (a + b) : 0;
  });
  return points.map(([x, y], i) => {
    if (!i) return 'M' + x + ' ' + y;
    const [px, py] = points[i - 1];
    return 'C' + [px + step / 3, py + slopes[i - 1] / 3, x - step / 3, y - slopes[i] / 3, x, y].join(' ');
  }).join(' ');
}

let weekChartId = 0;
function weeklyPlot(values, ceiling) {
  const ns = 'http://www.w3.org/2000/svg';
  function node(tag, attrs) {
    const el = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    return el;
  }
  const svg = node('svg', { class: 'week-curve', viewBox: '0 0 100 100', preserveAspectRatio: 'none', 'aria-hidden': true });
  const id = 'week-fill-' + ++weekChartId;
  const gradient = node('linearGradient', { id, x1: 0, y1: 0, x2: 0, y2: 1 });
  gradient.append(node('stop', { 'stop-color': 'currentColor', 'stop-opacity': .23 }),
    node('stop', { offset: 1, 'stop-color': 'currentColor', 'stop-opacity': .015 }));
  const path = weeklyPath(values, ceiling);
  const edge = 50 / values.length;
  svg.append(gradient,
    node('path', { d: path + 'V100H' + edge + 'Z', fill: 'url(#' + id + ')' }),
    node('path', { d: path, fill: 'none', stroke: 'currentColor', 'stroke-width': 2.6,
      'stroke-linecap': 'round', 'vector-effect': 'non-scaling-stroke' }));
  return svg;
}

function BarChart(o) {
  const rows = Array.isArray(o.buckets) ? o.buckets : [];
  const values = rows.map(b => Math.max(0, Number(b.count) || 0));
  const max = Math.max(...values, 0);
  const bars = h('div', { class: 'bars', role: 'group', 'aria-label': uiText("近 {0} 周趋势", rows.length) });
  if (!max) {
    bars.append(h('div', { class: 'hint', style: 'margin:auto' }, o.emptyHint || uiText('近 12 周暂无数据')));
    return bars;
  }
  const ticks = Math.min(4, max);
  const step = Math.ceil(max / ticks);
  const ceiling = step * ticks;
  const axis = h('div', { class: 'week-axis', 'aria-hidden': 'true' });
  for (let i = 0; i <= ticks; i++) axis.append(h('span', { style: 'bottom:' + (100 * i / ticks) + '%' }, String(i * step)));
  bars.append(axis, weeklyPlot(values, ceiling));
  const buttons = rows.map((b, i) => {
    const last = i === rows.length - 1;
    const label = last ? uiText('本周') : String(b.weekStart).slice(5).replace('-', '/');
    const value = values[i] + ' ' + (o.unitSuffix || uiText('条'));
    return h('button', {
      class: 'bar-item' + (last ? ' last' : ''), type: 'button',
      'aria-label': uiText("{0} 当周 {1}，查看明细", label, value),
      style: '--point:' + (values[i] * 100 / ceiling) + '%',
      onclick: () => o.onBarClick && o.onBarClick(b, last),
      onkeydown: e => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
        e.preventDefault();
        const index = e.key === 'Home' ? 0 : e.key === 'End' ? rows.length - 1 : i + (e.key === 'ArrowLeft' ? -1 : 1);
        buttons[Math.max(0, Math.min(index, rows.length - 1))].focus({ preventScroll: true });
      },
    }, h('span', { class: 'bar-rail' },
      h('span', { class: 'bar-fill' }, h('b', null, label + '　' + value))),
    h('span', { class: 'bar-week' }, label));
  });
  bars.append(...buttons);
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => fitBarWeekLabels(bars));
    ro.observe(bars);
  } else requestAnimationFrame(() => fitBarWeekLabels(bars));
  return bars;
}

/* ---------- 时间轴（产线动态；左侧竖线连接） ---------- */
/* ICON-01（REQ-2026-1532 第一批 I042–I048）：动态事件类别图形。
   系统 actor 的通用双层框（server）按事件对象替换为类别键；具名 actor（agent/user）保留头像
   （独立身份资产，跨页稳定），并在事件标题前补类别图形以标识对象/状态。阶段推进（I048）沿用处理人头像。 */
const FEED_KIND_ICON = {
  requirement_created: 'hd-requirements',   // I042 需求创建
  requirement_dispatched: 'hd-dispatch',    // I043 下发到团队（纸飞机）
  commit: 'hd-commit',                      // I044 代码提交（补充，保留作者头像）
  build: 'hd-build',                        // I045 流水线构建
  task_completed: 'hd-success',             // I046 任务完成（圆框成功）
  task_failed: 'hd-failure',                // I046 异常分支（圆框失败）
  review_generated: 'hd-report',            // I047 复盘生成（补充，保留复盘者头像）
  // REQ-2026-1555（设计 §6.4）：产线暂停/启动动态（feed 第 5 源 project_event，既有图标零新增资产）
  project_paused: 'hd-stop',                // 暂停产线（pause/auto_paused 共用，description 区分口径）
  project_resumed: 'hd-play',               // 启动产线
};
function Timeline(o) {
  // o: { items:[{id,kind,actor:{type,name,role,agentId},title,description,timeLabel,ref}], onItemClick }
  const feed = h('div', { class: 'hd-feed' });
  if (!o.items || !o.items.length) {
    feed.append(h('div', { class: 'hint', style: 'padding:18px 8px' }, o.emptyHint || uiText('暂无动态')));
    return feed;
  }
  o.items.forEach(ev => {
    const actor = ev.actor || { type: 'system' };
    const kindIcon = FEED_KIND_ICON[ev.kind] || null;
    const named = actor.type === 'agent' || actor.type === 'user';
    const av = actor.type === 'agent'
      ? AgentAvatar({ kind: 'agent', name: actor.name, role: actor.role, agentId: actor.agentId, size: 29 })
      : actor.type === 'user'
        ? AgentAvatar({ kind: 'human', name: actor.name, size: 29 })
        : AgentAvatar({ kind: 'system', name: actor.name, icon: kindIcon || 'server', size: 29 });
    // 具名 actor 保留头像，标题前补类别图形；系统 actor 类别图形已在头像位，避免重复
    const titleIcon = named && kindIcon ? h('span', { class: 'hd-ev-kind' }, icon(kindIcon, 16)) : null;
    // REQ-2026-1529 ③：截断标题/描述挂完整内容 title（悬停可见全文）；按钮 aria-label 供键盘/读屏获取全名+动作；跳转语义 title 保留
    // 全平台事件没有可靠的产线归属，仅展示记录，避免跳转到当前产线的同名资源。
    const attrs = o.onItemClick
      ? { class: 'hd-event row', type: 'button', title: uiText('进入对应业务对象'),
          'aria-label': uiText("进入对应业务对象：{0}", ev.title), onclick: () => o.onItemClick(ev) }
      : { class: 'hd-event row' };
    feed.append(h(o.onItemClick ? 'button' : 'div', attrs,
      av,
      h('div', { class: 'grow' },
        h('div', { class: 'between' },
          h('b', { class: 'truncate', title: ev.title }, titleIcon, ev.title),
          h('span', { class: 'hint mono' }, ev.timeLabel || '')),
        h('div', { class: 'truncate hint', title: ev.description || null }, ev.description || ''))));
  });
  return feed;
}

/* ---------- 通用抽屉（右侧滑入；--panel-raised + --sh-lg + scrim；主题切换不重建） ---------- */
/* REQ-2026-1530 ④：抽屉键盘交互——打开时焦点移入（关闭按钮，兜底首个可聚焦元素）、
   Esc 关闭最上层、Tab/Shift+Tab 圈禁在抽屉内、关闭后焦点还原到触发元素。
   「最上层」按 #modal-root 直接子节点 DOM 序判定（兼容复盘抽屉等非 Drawer 弹层）；
   closeAllModals 整体清空时经 ui.js 调用 _hdOnRemove 清理文档级监听（防泄漏）。 */
function Drawer(o) {
  const root = document.getElementById('modal-root');
  const trigger = document.activeElement; // 打开前记录触发元素（关闭后还原焦点）
  const body = h('div', { class: 'pop-body' }, ...(Array.isArray(o.body) ? o.body : [o.body]));
  const closeBtn = h('button', { class: 'icon-btn', type: 'button', title: uiText('关闭'), 'aria-label': uiText('关闭'), onclick: () => close() }, icon('hd-close', 18));
  const popup = h('div', { class: 'popup drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': o.title || uiText('抽屉'), tabindex: '-1',
      style: o.width ? 'width:min(' + o.width + 'px,94vw)' : '' },
      h('header', { class: 'pop-top between' },
        h('h2', null, o.titleIcon ? icon(o.titleIcon, 16) : null, o.title || ''),
        closeBtn),
      body,
      o.footer && h('footer', { class: 'pop-foot between' }, ...o.footer));
  const overlay = h('div', { class: 'veil side', onclick: e => { if (e.target === overlay) close(); } }, popup);
  let closed = false;
  function isTop() {
    const kids = root.children;
    return kids.length > 0 && kids[kids.length - 1] === overlay;
  }
  function focusables() {
    return Array.from(popup.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'))
      .filter(el => !el.disabled && el.offsetParent !== null);
  }
  function onKey(e) {
    if (!overlay.isConnected) { document.removeEventListener('keydown', onKey, true); return; }
    if (!isTop()) return; // 仅最上层抽屉响应，下层不抢 Esc/Tab
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    if (e.key === 'Tab') {
      const els = focusables();
      if (!els.length) { e.preventDefault(); popup.focus({ preventScroll: true }); return; }
      const first = els[0], last = els[els.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !popup.contains(active)) { e.preventDefault(); last.focus(); }
      } else if (active === last || !popup.contains(active)) { e.preventDefault(); first.focus(); }
    }
  }
  function cleanup() { document.removeEventListener('keydown', onKey, true); }
  function close() {
    if (closed) return;
    closed = true;
    cleanup();
    overlay.remove();
    // 焦点还原到触发元素；触发元素已随视图重建移除时跳过（不抢焦点）
    if (trigger && trigger.isConnected && typeof trigger.focus === 'function') trigger.focus({ preventScroll: true });
    if (o.onClose) o.onClose();
  }
  overlay._hdOnRemove = cleanup; // 供 ui.js closeAllModals 清理（页面级跳转场景不做焦点还原）
  root.append(overlay);
  document.addEventListener('keydown', onKey, true);
  // 打开即移入焦点：优先关闭按钮，兜底首个可聚焦元素，再兜底抽屉容器
  (focusables()[0] || popup).focus({ preventScroll: true });
  return { close, overlay, body };
}

/* ---------- 加载态 ---------- */
function Loading(text) {
  return h('div', { class: 'hd-loading', role: 'status' }, spinner(), h('span', null, text || uiText('加载中…')));
}

/* ---------- 区域错误态（单区域失败不阻塞整页；可重试） ---------- */
function ErrorState(o) {
  return h('div', { class: 'hd-error', role: 'alert' },
    icon('hd-failure', 16),
    h('div', { class: 'grow' },
      h('b', null, o.title || uiText('数据加载失败')),
      h('div', { class: 'hint' }, o.detail || uiText('未知错误'))),
    o.onRetry && h('button', { class: 'btn sm', type: 'button', onclick: o.onRetry }, uiText('重试')));
}

/* ---------- REQ-2026-1770（E01）：团队配置快照只读展示（轮次视图 / 团队配置抽屉共享） ----------
   数据面 = 执行开始时留存的配置快照（后端快照表），读路径只查快照、绝不回退当前配置（AC6）；
   无证据字段（null/undefined/空串）一律渲染「未知」，不造数；versionMix===true 才出现「混合」标注（AC5）。
   展示模型 configSnapshotDisplay 为纯函数（零 DOM，node:test 可测）；卡片 configSnapshotCard 复用
   h()/badge()/table()/copyChip() 与既有设计令牌（--line/--subtle/--ink2/--amber），深浅主题随动（AC10）。 */
const CONFIG_SNAPSHOT_SOURCE_META = {
  config_declared: { label: uiText('配置声明'), tone: 'cyan' },
  runtime_observed: { label: uiText('运行时观测'), tone: 'purple' },
};

/** 快照字段诚实缺省：null/undefined/空串 → 「未知」；其余原样字符串化（不回退当前配置、不造数） */
function configSnapshotText(v) {
  return (v == null || v === '') ? uiText('未知') : String(v);
}

/** 纯展示模型（零 DOM）：把 ConfigSnapshotDto 归一为可直接渲染的文本/标记。
    members=null（无成员证据）保持 null；成员内缺失字段逐字段「未知」；
    skillVersionRefs 仅接受非空字符串数组（后端已按 name@version 口径解析），缺失/空 → null；
    mix 严格 === true（false/缺失不出现「混合」）；capturedAt 原样透传由渲染层格式化（null → 未知）。 */
function configSnapshotDisplay(snap) {
  const s = snap || {};
  const srcMeta = CONFIG_SNAPSHOT_SOURCE_META[s.source] || null;
  const members = Array.isArray(s.members) ? s.members.map(m => {
    const x = m || {};
    const refs = Array.isArray(x.skillVersionRefs) ? x.skillVersionRefs.filter(r => typeof r === 'string' && r !== '') : [];
    return {
      agentId: x.agentId != null && x.agentId !== '' ? String(x.agentId) : null,
      name: configSnapshotText(x.name),
      role: configSnapshotText(x.role),
      postRole: x.postRole != null && x.postRole !== '' ? String(x.postRole) : null,
      model: configSnapshotText(x.model),
      promptVersionRef: configSnapshotText(x.promptVersionRef),
      skillVersionRefs: refs.length ? refs : null,
    };
  }) : null;
  return {
    requirementCode: configSnapshotText(s.requirementCode),
    roundNo: s.roundNo != null ? String(s.roundNo) : uiText('未知'),
    attemptNo: s.attemptNo != null ? String(s.attemptNo) : uiText('未知'),
    sourceLabel: srcMeta ? srcMeta.label : uiText('未知'),
    sourceTone: srcMeta ? srcMeta.tone : 'gray',
    mix: s.versionMix === true,
    versionConflicts: Array.isArray(s.versionConflicts) ? s.versionConflicts.filter(x => typeof x === 'string' && x !== '') : [],
    teamTaskId: configSnapshotText(s.teamTaskId),
    teamName: configSnapshotText(s.teamName),
    capturedAt: s.capturedAt != null && s.capturedAt !== '' ? String(s.capturedAt) : null,
    permissionDigest: configSnapshotText(s.permissionDigest),
    members,
  };
}

/** 快照成员行（成员/角色/模型/Prompt 版本/Skill 版本引用）——table() 单元格数组，缺失逐字段「未知」 */
function configSnapshotMemberCells(m) {
  const unknown = () => h('span', { class: 'dim', 'data-cfg-unknown': '1' }, uiText('未知'));
  const field = (text, mono) => text === uiText('未知')
    ? unknown()
    : h('span', { class: mono ? 'mono' : '', style: mono ? 'font-size:12px;word-break:break-word' : 'word-break:break-word' }, text);
  return [
    h('div', { style: 'min-width:120px' },
      h('div', null, m.name),
      m.agentId ? h('div', { class: 'dim mono', style: 'font-size:11px;word-break:break-all', title: uiText('成员稳定 ID') }, m.agentId) : null),
    h('span', null, m.role + (m.postRole ? ' · ' + m.postRole : '')),
    field(m.model, true),
    field(m.promptVersionRef, true),
    m.skillVersionRefs ? field(m.skillVersionRefs.join(HDLocale.listSeparator), true) : unknown(),
  ];
}

/** 配置快照只读卡（复用既有卡片/徽标/表格与设计令牌）。
    opts.showRequirement=true → 头部含需求编号（抽屉跨需求场景）；
    opts.focusAgentId 非空 → 仅渲染该成员行（成员抽屉视角），未收录/无成员证据诚实显「未知」；
    缺省渲染全量成员表（轮次视角）。data-cfg-* 标记供自测断言（来源/混合/未知）。 */
function configSnapshotCard(snap, opts) {
  const o = opts || {};
  const d = configSnapshotDisplay(snap);
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
    h('span', { style: 'font-weight:600;font-size:12.5px' },
      uiText("{0}第 {1} 轮 · 尝试 {2}", (o.showRequirement ? d.requirementCode + ' · ' : ''), d.roundNo, d.attemptNo)),
    badge(d.sourceLabel, d.sourceTone),
    d.mix ? h('span', { class: 'bdg t-amber', 'data-cfg-mix': 'true', style: 'font-size:11px',
      title: uiText('本次绑定解析出多个版本引用（version_mix=true）') }, uiText('混合')) : null);
  const meta = h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:6px' },
    h('span', { 'data-cfg-field': 'capturedAt' }, uiText("采集于 {0}", (d.capturedAt ? fmtEvtTime(d.capturedAt) : uiText('未知')))),
    h('span', null, '·'),
    h('span', { 'data-cfg-field': 'teamName' }, uiText("团队：{0}", d.teamName)),
    h('span', null, '·'),
    h('span', { style: 'display:inline-flex;align-items:center;gap:4px' }, uiText('任务 ID：'),
      snap && snap.teamTaskId ? copyChip(String(snap.teamTaskId)) : h('span', { class: 'dim', 'data-cfg-unknown': '1' }, uiText('未知'))));
  const nodes = [head, meta];
  if (o.focusAgentId) {
    const m = d.members ? d.members.find(x => x.agentId === String(o.focusAgentId)) : null;
    if (!d.members) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px', 'data-cfg-unknown': '1' }, uiText('成员列表：未知（该快照无成员证据）')));
    } else if (!m) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px', 'data-cfg-unknown': '1' }, uiText('该成员在此快照中无记录（未知）')));
    } else {
      nodes.push(h('div', { style: 'margin-top:8px;overflow-x:auto' }, table({
        cols: [{ label: uiText('成员') }, { label: uiText('角色') }, { label: uiText('模型') }, { label: uiText('Prompt 版本') }, { label: uiText('Skill 版本引用') }],
        rows: [m], render: configSnapshotMemberCells,
      })));
    }
  } else if (!d.members) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px', 'data-cfg-unknown': '1' }, uiText('成员列表：未知（该快照无成员证据）')));
  } else if (!d.members.length) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px' }, uiText('（该快照成员列表为空）')));
  } else {
    nodes.push(h('div', { style: 'margin-top:8px;overflow-x:auto' }, table({
      cols: [{ label: uiText('成员') }, { label: uiText('角色') }, { label: uiText('模型') }, { label: uiText('Prompt 版本') }, { label: uiText('Skill 版本引用') }],
      rows: d.members, render: configSnapshotMemberCells,
    })));
  }
  nodes.push(h('div', { style: 'font-size:12px;margin-top:8px;line-height:1.7' },
    h('span', { class: 'dim' }, uiText('权限摘要：')),
    d.permissionDigest === uiText('未知')
      ? h('span', { class: 'dim', 'data-cfg-unknown': '1' }, uiText('未知'))
      : h('span', { class: 'mono', 'data-cfg-field': 'permissionDigest', style: 'font-size:11.5px;word-break:break-word' }, d.permissionDigest)));
  if (d.mix && d.versionConflicts.length) {
    nodes.push(h('div', { style: 'color:var(--amber);font-size:11.5px;margin-top:4px;word-break:break-word' },
      uiText("版本冲突：{0}", d.versionConflicts.join(HDLocale.listSeparator))));
  }
  return h('div', {
    'data-config-snapshot': '1', 'data-cfg-source': snap && snap.source ? String(snap.source) : 'unknown',
    style: 'border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--subtle)',
  }, ...nodes);
}

/* ---------- 项目切换器（侧栏顶部；弹层选择，数据源 DB.projects） ---------- */
function ProjectPicker(o) {
  // o: { projects, currentId, onPick }
  const cur = (o.projects || []).find(p => p.id === o.currentId) || (o.projects || [])[0] || null;
  const abbr = cur ? String(cur.code || cur.name || 'HD').slice(0, 2).toUpperCase() : 'HD';
  const btn = h('button', {
    class: 'project-picker row', type: 'button',
    title: cur ? uiText("切换项目（当前：{0}）", cur.name) : uiText('切换项目'), // ICON-01（I015）main 侧新文案，合并保留
    'aria-haspopup': 'menu', 'aria-expanded': 'false',
  },
    h('span', { class: 'pr-abbr' }, abbr),
    h('span', { class: 'grow truncate' }, cur ? cur.name : uiText('暂无可见项目')),
    icon('hd-chevron', 18));
  // 包裹层作为弹层定位上下文（.picker-wrap 设 position:relative）：弹层挂这里而非
  // 无定位声明的 #sidebar，使 .picker-menu 在按钮正下方、与按钮同宽展开，桌面/窄屏/折叠三态均可见
  const wrap = h('div', { class: 'picker-wrap' }, btn);
  let menu = null;
  let items = [];

  /* 弹层定位（REQ-2026-1525）：按按钮下方可用空间钳制最大高度；下方放不下且上方空间更大时
     向上翻转（.flip-up 改为底部锚定）。--picker-max-h 内联写入，由 style.css .picker-menu 消费 */
  function positionMenu() {
    if (!menu) return;
    const r = btn.getBoundingClientRect();
    const gap = 6, edge = 8;                        // 与样式一致的弹层间距 + 视口安全边距
    const below = Math.max(0, window.innerHeight - r.bottom - gap - edge);
    const above = Math.max(0, r.top - gap - edge);
    const want = Math.min(menu.scrollHeight, 300);  // 内容自然高度，基础上限 300px（与样式默认一致）
    const flip = below < want && above > below;     // 仅下方不足且上方更宽裕时翻转
    const maxH = Math.max(88, Math.min(want, flip ? above : below));
    menu.classList.toggle('flip-up', flip);
    menu.style.setProperty('--picker-max-h', maxH + 'px');
  }

  /* 键盘高亮：.active 底色 + 全局 :focus-visible 焦点环；scrollIntoView 保证目标项在可滚动弹层内可见 */
  function focusItem(idx) {
    if (!items.length) return;
    const i = ((idx % items.length) + items.length) % items.length;
    items.forEach((el, j) => el.classList.toggle('active', j === i));
    items[i].focus({ preventScroll: true });
    items[i].scrollIntoView({ block: 'nearest' });
  }

  /* 关闭后焦点回到项目按钮；选择后主应用会重建侧栏，取 DOM 中的新按钮（隔离页不重建则回原按钮） */
  function focusPickerBtn() {
    const target = document.querySelector('#sidebar .project-picker') || btn;
    if (target.isConnected) target.focus({ preventScroll: true });
  }
  function onDocClick(e) { if (menu && !wrap.contains(e.target)) closeMenu(true); }
  function closeMenu(returnFocus) {
    if (!menu) return;
    menu.remove(); menu = null; items = [];
    btn.setAttribute('aria-expanded', 'false');
    btn.removeAttribute('aria-controls');
    document.removeEventListener('click', onDocClick);
    window.removeEventListener('resize', positionMenu);
    if (returnFocus) focusPickerBtn();
  }

  function openMenu(initialIdx) {
    if (menu) return;
    if (!o.projects || !o.projects.length) { toast(uiText('暂无可见项目'), 'amber'); return; }
    menu = h('div', { class: 'picker-menu', id: 'project-picker-menu', role: 'menu', 'aria-label': uiText('选择项目') },
      o.projects.map((p, i) => h('button', {
        class: 'picker-item' + (p.id === o.currentId ? ' chosen' : ''), type: 'button', role: 'menuitem',
        id: 'picker-opt-' + i, tabindex: '-1',
        'aria-current': p.id === o.currentId ? 'true' : null,
        onclick: () => {
          closeMenu(false);
          o.onPick && o.onPick(p.id);
          focusPickerBtn(); // 选择后焦点回到（可能已重建的）项目按钮
        },
      },
        h('span', { class: 'pr-abbr' }, String(p.code || p.name || 'HD').slice(0, 2).toUpperCase()),
        h('span', { class: 'grow truncate' }, p.name),
        p.id === o.currentId ? icon('check', 14) : null)));
    items = Array.from(menu.querySelectorAll('.picker-item'));
    // 菜单内键盘导航：方向键循环移动、Home/End 首尾、Esc 关闭回按钮、Tab 关闭后继续自然跳序；
    // Enter/Space 由菜单项按钮原生 click 触发选择
    menu.addEventListener('keydown', e => {
      const idx = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown') { e.preventDefault(); focusItem(idx + 1); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); focusItem(idx - 1); }
      else if (e.key === 'Home') { e.preventDefault(); focusItem(0); }
      else if (e.key === 'End') { e.preventDefault(); focusItem(items.length - 1); }
      else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
      else if (e.key === 'Tab') { closeMenu(true); }
    });
    wrap.append(menu);
    positionMenu();
    btn.setAttribute('aria-expanded', 'true');
    btn.setAttribute('aria-controls', 'project-picker-menu');
    // 延后注册外点关闭，避免捕获打开本次点击；关闭时显式移除，防止残留监听
    setTimeout(() => { if (menu) document.addEventListener('click', onDocClick); }, 0);
    window.addEventListener('resize', positionMenu);
    const chosen = o.projects.findIndex(p => p.id === o.currentId);
    focusItem(initialIdx != null ? initialIdx : (chosen >= 0 ? chosen : 0));
  }

  btn.addEventListener('click', e => {
    e.stopPropagation();
    if (menu) { closeMenu(true); return; }
    openMenu();
  });
  // 触发按钮键盘打开：ArrowDown 首项 / ArrowUp 末项；Enter/Space 走原生 click 打开并聚焦当前项目
  btn.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!menu) openMenu(e.key === 'ArrowUp' ? -1 : 0);
      else focusItem(e.key === 'ArrowUp' ? items.length - 1 : 0);
    } else if (e.key === 'Escape' && menu) {
      e.preventDefault();
      closeMenu(true);
    }
  });
  return wrap;
}

/* ---------- 全局框架：侧栏构建器（app.js 与 visual-lab 共享真实实现） ---------- */
function AppSidebar(o) {
  // o: { projects, currentId, onPick, groups, activeKey, onNav, onFold, onBrand,
  //      user:{name,roleHint}, onUser, onEnv, onMenu, assetBase }
  // assetBase：静态资源根（主应用 'assets/'；visual-lab 子目录 '../assets/'）
  const assetBase = o.assetBase || 'assets/';
  const aside = h('aside', { id: 'sidebar', 'aria-label': uiText('主导航') });

  // 品牌行：logo + 产品名 + 折叠按钮（I012 品牌标志为独立资产，保留官方比例与保护区）
  const foldedNow = document.documentElement.dataset.navFolded === '1';
  const foldAct = foldedNow ? uiText('展开导航') : uiText('收起导航');
  const brand = h('div', { class: 'brand between' },
    h('button', { class: 'row', type: 'button', 'aria-label': uiText('黑灯产线首页'), title: uiText('返回产线总览'),
      onclick: () => o.onBrand && o.onBrand() },
      h('img', { src: assetBase + 'img/agentcore-logo.png', alt: uiText('黑灯产线'), width: '29', height: '29' }),
      h('b', null, uiText('黑灯产线'))),
    h('button', { class: 'icon-btn', type: 'button', title: foldAct, 'aria-label': foldAct,
      onclick: () => o.onFold && o.onFold() }, icon('hd-panel', 18)));
  aside.append(brand);

  // 项目切换入口
  aside.append(ProjectPicker({ projects: o.projects, currentId: o.currentId, onPick: o.onPick }));

  // REQ-2026-1530 ②：紧凑菜单（≤960px 抽屉式侧栏）保留刷新信息——刷新时间 + 刷新按钮；
  // 当前项目仍由上方 ProjectPicker 呈现。桌面（≥961px）经 CSS 隐藏本块，既有布局零影响；
  // 刷新时间文案由 app.js markDataSynced 就地同步（#sb-sync-text），重建侧栏时就地恢复
  const compactMeta = h('div', { class: 'sb-compact-meta' },
    h('span', { class: 'hint', id: 'sb-sync-text' }, uiText('已更新 --:--:--')),
    h('button', { class: 'btn sm', type: 'button', id: 'sb-refresh-btn', title: uiText('刷新当前视图数据'),
      onclick: () => o.onRefresh && o.onRefresh() }, icon('hd-refresh', 14), uiText('刷新')));
  aside.append(compactMeta);

  // 分组导航（产线空间 + 平台管理；REQ-2026-1536 移除需求队列项；
  // release/baseline-trim 移除产线效能/流程编排/运行实例项，见 app.js NAV_GROUPS）
  const nav = h('nav', { 'aria-label': uiText('主导航') });
  (o.groups || []).forEach(g => {
    nav.append(h('div', { class: 'nav-label' }, g.label));
    g.items.forEach(item => {
      const chosen = item.key === o.activeKey;
      nav.append(h('button', {
        class: 'nav-btn' + (chosen ? ' chosen' : ''), type: 'button',
        dataset: { key: item.key },
        'aria-current': chosen ? 'page' : null, 'aria-label': item.label,
        title: item.disabled ? uiText('暂无可见项目') : item.label,
        disabled: item.disabled ? '' : null,
        onclick: () => { if (!item.disabled) o.onNav && o.onNav(item); },
      },
        icon(item.icon, 20),
        h('span', { class: 'grow' }, item.label),
        item.badge != null && item.badge !== 0 ? h('small', { title: item.badgeTitle || null }, String(item.badge)) : null));
    });
  });
  aside.append(nav);

  // 底部：环境/连接/版本（REQ-2026-1493 探活模块就地更新这些 id）+ 用户行
  const envBtn = h('button', { class: 'row env-status', id: 'sb-conn-card', type: 'button', title: uiText('平台连接探测中…'),
    onclick: () => o.onEnv && o.onEnv() },
    h('span', { class: 'dot gray', id: 'sb-conn-dot' }),
    icon('hd-connector', 18),
    h('span', { class: 'grow truncate', id: 'sb-conn-env' }, uiText('正在读取环境…')),
    h('small', { id: 'sb-conn-ver' }, '—'));
  const connText = h('div', { class: 'sb-sub', id: 'sb-conn-text' }, uiText('平台连接探测中…'));
  const userBtn = h('button', { class: 'row user-btn', type: 'button', title: o.user ? uiText("{0} · 账号", o.user.name) : uiText('账号'),
    onclick: e => { e.stopPropagation(); o.onUser && o.onUser(userBtn); } },
    AgentAvatar({ kind: 'human', name: o.user ? o.user.name : '?', size: 36 }),
    h('div', { class: 'grow truncate' },
      h('b', null, o.user ? o.user.name : uiText('未登录')),
      h('div', { class: 'hint' }, o.user && o.user.roleHint ? o.user.roleHint : uiText('账号'))),
    icon('hd-chevron', 18));
  aside.append(h('div', { class: 'rail-bottom' }, envBtn, connText, userBtn));
  return aside;
}

/* ---------- 全局框架：顶栏构建器 ---------- */
function AppTopbar(o) {
  // o: { title, themePref, onTheme, onRefresh, onCreate, onMenu, onSyncClick }
  const syncBtn = h('button', { class: 'sync-label row', id: 'sync-label', type: 'button', title: uiText('数据最近一次成功拉取时刻（本地时区）'),
    onclick: () => o.onSyncClick && o.onSyncClick() },
    h('i', { class: 'dot green' }),
    h('span', { id: 'sync-text' }, uiText('已更新 --:--:--')));
  const search = h('label', { class: 'quick-search row', 'aria-label': uiText('全局搜索') },
    icon('hd-search', 17),
    h('input', { id: 'global-search', type: 'search', placeholder: uiText('搜索当前产线…'), 'aria-label': uiText('搜索需求、仓库、流水线'), autocomplete: 'off' }),
    h('kbd', null, '⌘ K'));
  // REQ-2026-1530 ①：窄屏（≤690px）放大镜为真实可聚焦按钮——点按/Enter/Space 打开全宽搜索层；
  // Escape/取消收起并还原焦点到按钮。桌面行内搜索（label+input+⌘K）行为逐字保留。
  const searchToggle = h('button', { class: 'icon-btn search-toggle', type: 'button', title: uiText('搜索'), 'aria-label': uiText('搜索'),
    'aria-haspopup': 'dialog', 'aria-expanded': 'false' }, icon('hd-search', 18));
  const layerInput = h('input', { id: 'global-search-narrow', type: 'text', placeholder: uiText('搜索需求、仓库、流水线'), autocomplete: 'off', 'aria-label': uiText('全局搜索') });
  const layerCancel = h('button', { class: 'btn sm search-cancel', type: 'button' }, uiText('取消'));
  const searchLayer = h('div', { class: 'search-layer', role: 'dialog', 'aria-modal': 'true', 'aria-label': uiText('全局搜索'), hidden: '' },
    icon('hd-search', 18), layerInput, layerCancel);
  const narrowMq = window.matchMedia('(max-width:690px)');
  function openSearchLayer() {
    searchLayer.hidden = false;
    searchToggle.setAttribute('aria-expanded', 'true');
    layerInput.focus();
  }
  function closeSearchLayer(returnFocus) {
    if (searchLayer.hidden) return;
    searchLayer.hidden = true;
    searchToggle.setAttribute('aria-expanded', 'false');
    layerInput.value = '';
    if (returnFocus !== false) searchToggle.focus({ preventScroll: true });
  }
  searchToggle.addEventListener('click', openSearchLayer); // Enter/Space 经原生 button click 打开
  layerCancel.addEventListener('click', () => closeSearchLayer(true));
  layerInput.addEventListener('keydown', e => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeSearchLayer(true); }
  });
  // 跨断点回到桌面时自动收起搜索层（不抢焦点）；构建器随壳层重建，旧监听在元素离 DOM 后自清理
  const onMqChange = () => {
    if (!searchToggle.isConnected) {
      if (narrowMq.removeEventListener) narrowMq.removeEventListener('change', onMqChange);
      return;
    }
    if (!narrowMq.matches) closeSearchLayer(false);
  };
  if (narrowMq.addEventListener) narrowMq.addEventListener('change', onMqChange);
  // 搜索层 API 挂在按钮元素上（buildTopbar 仅搬运 childNodes，header 本体不保留）；
  // Enter 匹配逻辑由 app.js wireGlobalSearch 复用同一 globalSearchNavigate 接线
  searchToggle.searchLayer = { open: openSearchLayer, close: closeSearchLayer, input: layerInput, toggle: searchToggle, mq: narrowMq };
  const header = h('header', { id: 'topbar' },
    h('div', { class: 'row grow' },
      h('button', { class: 'icon-btn', type: 'button', title: uiText('打开菜单'), 'aria-label': uiText('打开菜单'),
        dataset: { act: 'toggle-menu' }, onclick: () => o.onMenu && o.onMenu() }, icon('hd-menu', 18)),
      h('h1', { id: 'page-title' }, o.title || uiText('产线总览')),
      h('span', { id: 'page-tools' }), syncBtn),
    h('div', { class: 'row top-actions' },
      search, searchToggle, languageSwitch(false),
      ThemeSwitcher({ pref: o.themePref || 'system', onChange: o.onTheme }),
      h('button', { class: 'icon-btn', type: 'button', title: uiText('刷新视图'), 'aria-label': uiText('刷新视图'),
        onclick: () => o.onRefresh && o.onRefresh() }, icon('hd-refresh', 18)),
      h('button', { class: 'btn primary', type: 'button', id: 'topbar-create-req', title: uiText('在当前产线新建需求'),
        'aria-label': uiText('新建需求'),
        onclick: () => o.onCreate && o.onCreate() }, icon('hd-new-task', 17), h('span', null, uiText('新建需求')))),
    searchLayer);
  return header;
}
