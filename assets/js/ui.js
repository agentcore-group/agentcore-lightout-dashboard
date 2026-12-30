/* ============================================================
   黑灯产线 · UI 组件库（DOM 构建 / 图标 / 徽标 / 弹窗 / 模拟执行）
   ============================================================ */
window.Views = window.Views || {};

/* ---------- DOM 构建 ---------- */
function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      // DEF-1741-03：布尔 false 与 null/undefined 同样跳过——HTML 布尔属性（disabled/checked/selected 等）
      // 存在即生效与值无关，setAttribute(k,false) 会渲染 disabled="false" 导致恒禁用；
      // 禁用语义仅由 true/'' 显式表达（调用方约定 ? '' : null 或直传 true，false 一律不设置属性）
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v);
    }
  }
  appendChildren(el, children);
  return el;
}
function appendChildren(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c.nodeType ? c : document.createTextNode(String(c)));
  }
}

/* ---------- 图标（内联 SVG，线性风格） ---------- */
const ICON_PATHS = {
  gauge:  'M12 4a8 8 0 0 1 8 8h-3.2M12 4a8 8 0 0 0-8 8h3.2M12 4v3m-5.7 9.5L9 12.8M12 13.5l3.4-3.4M4.5 17h15',
  tasks:  'M4 6l1.5 1.5L8 5M4 12l1.5 1.5L8 11M4 18l1.5 1.5L8 17M10.5 6.5H20M10.5 12.5H20M10.5 18.5H20',
  branch: 'M7 4v9m0 0a3 3 0 1 0 3 3m-3-3a3 3 0 1 1 3-3m0 0h5a3 3 0 0 1 3 3v2m0 0a2.5 2.5 0 1 0 .01 0M7 7a2 2 0 1 0-.01 0',
  core:   'M12 3l7.8 4.5v9L12 21l-7.8-4.5v-9L12 3zm0 5.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7z',
  pipeline:'M5 5h4v4H5zM15 5h4v4h-4zM9.5 15h5M5 9v6.5h4M19 9v6.5h-4M9.5 19.5h5',
  gear:   'M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6zm7.4 3.8l1.8 1.3-1.6 3-2.1-.7a7 7 0 0 1-1.7 1l-.4 2.1h-3.4l-.4-2.1a7 7 0 0 1-1.7-1l-2.1.7-1.6-3 1.8-1.3a7 7 0 0 1 0-2L4.6 9.5l1.6-3 2.1.7a7 7 0 0 1 1.7-1l.4-2.1h3.4l.4 2.1a7 7 0 0 1 1.7 1l2.1-.7 1.6 3-1.8 1.3a7 7 0 0 1 0 2z',
  search: 'M10.5 4a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13zm5 11.5L20 20',
  rocket: 'M12 15c-1-3.5.5-8 5-10.5 1.5 5-1 9.5-5 10.5zm0 0l-3-3c-2 0-4 1-5 3 1.5.5 3 .5 4 0m4 0v4m-5-1c-.5 1-1.5 2-3 2.5.5-1.5 1.5-2.5 2.5-3',
  plus:   'M12 5v14M5 12h14',
  play:   'M8 5.5v13l10-6.5-10-6.5z',
  refresh:'M4 10a8 8 0 0 1 14-3.5M20 14a8 8 0 0 1-14 3.5M18 3v4h-4M6 21v-4h4',
  stop:   'M7 7h10v10H7z',
  check:  'M5 12.5l4.5 4.5L19 7.5',
  x:      'M6 6l12 12M18 6L6 18',
  alert:  'M12 4L2.5 20h19L12 4zm0 6v4.5m0 3v.5',
  chart:  'M4 20V6m0 14h16M8 20v-6m4 6V9m4 11v-8',
  chat:   'M4 6h16v10H9l-5 4V6zm4 5h.01M12 11h.01M16 11h.01',
  shield: 'M12 3l7 3v5.5c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3zm-3 8.5l2.2 2.2L15.5 9',
  code:   'M9 8l-4 4 4 4m6-8l4 4-4 4M13 6l-2 12',
  book:   'M5 5a2 2 0 0 1 2-2h12v16H7a2 2 0 0 0-2 2V5zm2 12h12',
  box:    'M4 8l8-4.5L20 8v8l-8 4.5L4 16V8zm0 0l8 4.5L20 8M12 12.5V21',
  arrow:  'M5 12h13m-5-6l6 6-6 6',
  back:   'M11 6l-6 6 6 6M19 12H5',
  chevron:'M6 9l6 6 6-6',
  external:'M9 5H5v14h14v-4m-2-6l4-4m0 0h-4m4 0v4',
  clock:  'M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16zm0 3.5V12l3 2',
  git:    'M6 4v12m0 0a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM6 4a2 2 0 1 0 .01 0M18 9a2.5 2.5 0 1 0-.01 0M18 11.5V15a4 4 0 0 1-4 4h-3',
  server: 'M4 5h16v5H4zM4 14h16v5H4zM7 7.5h.01M7 16.5h.01',
  eye:    'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zm9.5 2.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  eyeOff: 'M9.88 9.88a3 3 0 1 0 4.24 4.24M10.73 5.08A10.43 10.43 0 0 1 12 5c7 0 10 7 10 7a13.16 13.16 0 0 1-1.67 2.68M6.61 6.61A13.526 13.526 0 0 0 2 12s3 7 10 7a9.74 9.74 0 0 0 5.39-1.61M2 2l20 20',
  user:   'M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z',
  copy:   'M9 9h11v11H9zM5 15V5h11',
  trash:  'M4 7h16M9 7V5h6v2M6.5 7l1 13h9l1-13M10 11v5M14 11v5',
};
/* UI-01（REQ-2026-1521）：原型图标表（19×19 语义、stroke-width 1.75 线性 SVG，
   含 rect/circle 复合图形，逐字取自 Dashboard-Home-v1.1.html 导航/工位/顶栏图标）。
   与 ICON_PATHS 并存：icon() 优先查本表；不引入图标字体/外部图标库。 */
const ICON_SVG = {
  // 面板（产线总览 / 项目管理）
  navPanel: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M14 4.5v15" />',
  // 文档（需求管理 / 需求工位）
  navDoc: '<path d="M14 3.5H7A1.5 1.5 0 0 0 5.5 5v14A1.5 1.5 0 0 0 7 20.5h10A1.5 1.5 0 0 0 18.5 19V8Z" /><path d="M14 3.5V8h4.5" />',
  // 时钟（需求队列）
  navQueue: '<circle cx="12" cy="13" r="8" /><path d="M12 9v4l2.5 2M12 2h0M9 2h6" />',
  // 双人（Agent 团队 / 用户管理 / 运行工位）
  navTeam: '<circle cx="9" cy="8" r="3.2" /><path d="M3 20a6 6 0 0 1 12 0M16 5.2a3.2 3.2 0 0 1 0 5.6M18 20a6 6 0 0 0-3-5.2" />',
  // 代码括号（代码库 / 编码工位）
  navCode: '<path d="m9 8-4 4 4 4M15 8l4 4-4 4" />',
  // 三横线（流水线 / 构建工位 / 菜单）
  navFlow: '<path d="M4 6h16M4 12h16M4 18h10" />',
  // 云（云资源）
  navCloud: '<path d="M6 4v6a6 6 0 0 0 12 0V4M9 13.5A6 6 0 0 0 6 19v1h12v-1a6 6 0 0 0-3-5.5" />',
  // 圆钟（运行实例）
  navInstances: '<circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" />',
  // 齿轮（系统配置）
  navSettings: '<circle cx="12" cy="12" r="3.2" /><path d="M12 3v2.2M12 18.8V21M4.2 7.5l1.9 1.1M17.9 15.4l1.9 1.1M4.2 16.5l1.9-1.1M17.9 8.6l1.9-1.1" />',
  // 折叠（侧栏开合）
  fold: '<rect x="3.5" y="4.5" width="17" height="15" rx="2.5" /><path d="M14 4.5v15" />',
  menu: '<path d="M4 6h16M4 12h16M4 18h10" />',
  searchNew: '<circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" />',
  refreshNew: '<path d="M20 11a8 8 0 1 0-2.3 5.6M20 5v6h-6" />',
  plusNew: '<path d="M12 5v14M5 12h14" />',
  chevDown: '<path d="m6 9 6 6 6-6" />',
  chevRight: '<path d="m9 6 6 6-6 6" />',
  arrowRight: '<path d="M5 12h13M13 7l5 5-5 5" />',
  // 上箭头（部署工位）
  stnDeploy: '<path d="M12 4v16M4 12l8-8 8 8" />',
};
function icon(name, size) {
  size = size || 16;
  const span = h('span', { 'data-icon': name, style: 'display:inline-flex;line-height:0' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', size); svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', ICON_SVG[name] ? '1.75' : '1.7');
  svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  // ICON-01（REQ-2026-1532）：hd-* 命名空间键附加 hd-icon 尺寸类（variant 按点位尺寸落位，
  // 与内联尺寸同源，供 hd-icons.css 令牌校验）；--hd-icon-size 内联兜底，确保任意尺寸不被令牌默认值覆盖。
  if (name.indexOf('hd-') === 0) {
    const variant = size >= 24 ? 'feedback' : size >= 20 ? 'nav' : size >= 18 ? 'header' : 'density';
    svg.setAttribute('class', 'hd-icon hd-icon--' + variant);
    svg.style.setProperty('--hd-icon-size', size + 'px');
  }
  if (ICON_SVG[name]) {
    // 复合图形（rect/circle/path）：原型标记逐字落位
    svg.innerHTML = ICON_SVG[name];
  } else {
    // 按 M/m 命令边界切分（保留相对移动命令；既有全 M 路径行为不变）
    ICON_PATHS[name].split(/(?=[Mm])/).filter(Boolean).forEach(d => {
      const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      p.setAttribute('d', d); svg.append(p);
    });
  }
  span.append(svg);
  return span;
}
// 渲染 index.html 中预置的 data-icon 占位
function hydrateIcons(root) {
  (root || document).querySelectorAll('[data-icon]').forEach(el => {
    if (el.childNodes.length === 0 && (ICON_PATHS[el.dataset.icon] || ICON_SVG[el.dataset.icon])) {
      el.append(icon(el.dataset.icon, 16).firstChild);
    }
  });
}

/* ---------- 徽标 / 状态 ---------- */
function badge(text, tone) {
  return h('span', { class: 'bdg t-' + (tone || 'gray') }, text);
}
function dot(tone, pulse) {
  return h('span', { class: 'dot ' + tone + (pulse ? ' pulse' : '') });
}

/* ---------- 复制到剪贴板（安全上下文优先，非安全上下文回退 execCommand） ---------- */
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(String(text));
    return true;
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = String(text);
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    ta.remove();
    return ok;
  }
}

/* 可点击复制的单值芯片（mono 文本 + copy 图标，点击即复制并提示）
   REQ-2026-1566：源头事件隔离——table() 给整行 tr 绑定 click/keydown(Enter)→onRow，
   芯片点击/按键若冒泡至 tr 会触发行跳转（navigate 改 hash → render 首行 closeAllModals），
   导致队列弹框内点拷贝芯片误关弹框并落详情页。故 onclick/onkeydown 均 stopPropagation；
   键盘可达按 reviewMiniBadge 先例补 role=button/tabindex=0/aria-label，
   Enter/Space 与鼠标点击走同一复制逻辑（toast 文案不变）。 */
function copyChip(text) {
  const txt = String(text);
  // 鼠标与键盘共用的复制逻辑：成功/失败 toast 文案保持原样
  const doCopy = () => copyText(txt).then(ok => toast(ok ? uiText("已复制 {0}", txt) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red'));
  return h('span', {
    class: 'mono',
    role: 'button',
    tabindex: '0',
    title: uiText("点击复制 {0}", txt),
    'aria-label': uiText("点击复制 {0}", txt),
    style: 'display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--ink2)',
    onclick: e => { e.stopPropagation(); doCopy(); },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); doCopy(); } },
  },
    h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:170px' }, txt),
    icon('hd-copy', 16));
}
function statusBadge(meta) {
  return h('span', { class: 'bdg t-' + meta.tone }, meta.label);
}
function srcTag(key) {
  // key 可为系统类型或实例名（如 'gitlab-b'）：徽标按系统类型取样式，实例名进 title
  const kind = typeof srcKindOf === 'function' ? srcKindOf(key) : key;
  const m = SRC_META[kind];
  if (!m) return null;
  return h('span', { class: 'src ' + m.cls, title: uiText("数据源：{0}{1}", m.name, (key !== kind ? uiText("（实例 {0}）", key) : '')) },
    m.name + (key !== kind ? ' · ' + key : ''));
}
function priTag(p) {
  return h('span', { class: 'pri p' + p.slice(1) }, p);
}
function spinner() {
  // ICON-01（I215）：加载用 hd-loading；保留 .spin（旋转 + 加载态检测依赖），全局 prefers-reduced-motion:reduce 停转
  return h('span', { class: 'spin', style: 'display:inline-flex;line-height:0' }, icon('hd-loading', 16));
}

/* 页签支持首尾循环。部分视图会在激活时重建按钮，焦点交给更新后的当前项。 */
function navigateTabStrip(event) {
  if (event.altKey || event.metaKey || event.ctrlKey) return;
  const bar = event.currentTarget;
  const tabs = Array.from(bar.children);
  const i = tabs.indexOf(event.target);
  const next = { ArrowLeft: i - 1, ArrowRight: i + 1, Home: 0, End: tabs.length - 1 }[event.key];
  if (i === -1 || !Number.isInteger(next)) return;
  event.preventDefault();
  tabs[(next + tabs.length) % tabs.length].click();
  bar.querySelector('[aria-selected="true"]')?.focus();
}

/* ---------- 页面骨架 ---------- */
function pageHead(opts) {
  // REQ-2026-1494：subInline 可选（仅项目详情需求 TAB 传入）——meta 与标题同行右置、底部对齐、小字次色；
  // 不传 subInline（或无 sub）走原竖排分支，DOM 与现状逐字节一致，其余调用方零感知
  // REQ-2026-1499：titleExtra 可选第三槽位（仅 subInline 内联分支生效）——置于 h1/sub 之后，
  // 成为 title-row 第三个 flex 子节点；不传（或 falsy）时 DOM 与现状逐字节一致，其余调用方零感知
  const inline = !!(opts.subInline && opts.sub);
  return h('div', { class: opts.title ? 'page-head' : 'page-head compact' },
    h('div', null,
      opts.crumb && breadcrumb(opts.crumb),
      inline
        ? h('div', { class: 'title-row' },
            h('h1', null, opts.title),
            h('div', { class: 'sub' }, opts.sub),
            opts.titleExtra || null)
        : opts.title && h('h1', null, opts.title),
      !inline && opts.sub && h('div', { class: 'sub' }, opts.sub)),
    h('div', { class: 'page-actions' }, ...(opts.actions || [])));
}
function breadcrumb(items) {
  return h('nav', { class: 'breadcrumb', 'aria-label': uiText('面包屑') },
    items.map((it, i) => {
      const parts = [];
      if (i > 0) parts.push(h('span', { class: 'sep' }, '/'));
      if (it.path) parts.push(h('a', { href: '#' + it.path, onclick: e => {
        if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
        e.preventDefault();
        navigate(it.path);
      } }, it.label));
      else parts.push(h('span', null, it.label));
      return parts;
    }));
}
function panel(opts) {
  const body = h('div', { class: 'panel-b' + (opts.flush ? ' flush' : '') }, ...(opts.body || []));
  let hdr = null;
  if (opts.title || opts.actions || opts.collapsible) {
    const chev = opts.collapsible ? icon('chevron', 15) : null;
    if (chev) chev.style.cssText = 'margin-right:-2px;transition:transform .18s;color:var(--ink3)';
    const toggle = chev && h('button', { type: 'button', class: 'panel-toggle', 'aria-expanded': 'true' }, chev, opts.title);
    const h2Children = [toggle || opts.title];
    if (opts.sub) h2Children.push(h('span', { class: 'sub' }, opts.sub));
    hdr = h('header', { class: 'panel-h' },
      h('h2', null, ...h2Children),
      opts.actions && h('div', { class: 'panel-actions' }, ...opts.actions));
    if (opts.collapsible) {
      hdr.classList.add('is-collapsible');
      const setCollapsed = c => {
        body.style.display = c ? 'none' : '';
        hdr.classList.toggle('collapsed', c);
        toggle.setAttribute('aria-expanded', String(!c));
        if (chev) chev.style.transform = c ? 'rotate(-90deg)' : '';
      };
      hdr.addEventListener('click', e => {
        if (e.target.closest('.panel-actions')) return;
        const c = body.style.display !== 'none';
        setCollapsed(c);
        if (opts.ontoggle) opts.ontoggle(c);
      });
      if (opts.collapsed) setCollapsed(true);
    }
  }
  return h('section', { class: 'panel' + (opts.class ? ' ' + opts.class : '') }, ...(hdr ? [hdr, body] : [body]));
}

/* ---------- 表格 ---------- */
function table(opts) {
  const thead = h('thead', null, h('tr', null, opts.cols.map(c => h('th', { style: c.w ? 'width:' + c.w : '' }, c.label))));
  const tbody = h('tbody', null,
    opts.rows.length ? opts.rows.map(r => {
      const cells = opts.render(r);
      const tr = h('tr', { class: opts.onRow ? 'click' : '', tabindex: opts.onRow ? '0' : null },
        cells.map((cell, i) => {
          const col = opts.cols[i];
          return h('td', { class: col.cls || '', 'data-label': typeof col.label === 'string' ? col.label : null }, cell);
        }));
      if (opts.onRow) {
        tr.addEventListener('click', e => {
          if (e.defaultPrevented || e.target.closest('button,a,input,select,textarea,label,[role="button"],[contenteditable]')) return;
          opts.onRow(r);
        });
        tr.addEventListener('keydown', e => { if (e.target === tr && e.key === 'Enter') opts.onRow(r); });
      }
      return tr;
    }) : [h('tr', null, h('td', { colspan: String(opts.cols.length) }, emptyState(opts.empty || uiText('暂无数据'))))]);
  return h('table', { class: 'tbl' }, thead, tbody);
}
function emptyState(text, actionBtn) {
  return h('div', { class: 'empty' }, icon('hd-empty', 24), h('div', null, text), actionBtn || null);
}

/* ---------- 弹窗 ---------- */
function modal(opts) {
  const root = document.getElementById('modal-root');
  // 模态对话框：仅可通过 footer 中的显式按钮（取消 / 保存 / 关闭等）关闭；
  // 点击遮罩、右上角 ✕ 均不再关闭，避免误触导致误关
  const overlay = h('div', { class: 'overlay' },
    h('div', { class: 'modal', style: opts.width ? 'width:min(' + opts.width + 'px,94vw)' : '', role: 'dialog', 'aria-modal': 'true' },
      h('header', { class: 'modal-h' }, h('h3', null, opts.title)),
      h('div', { class: 'modal-b' }, ...(Array.isArray(opts.body) ? opts.body : [opts.body])),
      opts.footer && h('footer', { class: 'modal-f' }, ...opts.footer)));
  function close() { overlay.remove(); if (opts.onClose) opts.onClose(); }
  root.append(overlay);
  return { close, overlay };
}
function closeAllModals() {
  const root = document.getElementById('modal-root');
  // REQ-2026-1567 N2/C3：脏弹窗守卫收口——自最上层向下扫描弹层登记的 _hdCloseGuard（仿 _hdOnRemove 先例）；
  // 命中脏输入则不清空、不调清理钩子，交注册方弹堆叠确认（异步用户交互），同步返回 false 中止本次清空/渲染；
  // 无注册或未命中时，下方钩子调用序与清空行为逐字不变（同步语义保持）；返回 true 仅供 render() 收口消费，
  // 存量调用方均不消费返回值，行为零影响（设计 §2.2）
  const kids = Array.from(root.children);
  for (let i = kids.length - 1; i >= 0; i--) {
    const g = kids[i]._hdCloseGuard;
    if (g && typeof g.isDirty === 'function' && g.isDirty()) { g.onIntercept(); return false; }
  }
  // REQ-2026-1530 ④：整体清空前调用弹层登记的清理钩子（Drawer 文档级键盘监听等），防监听泄漏
  Array.from(root.children).forEach(el => { if (typeof el._hdOnRemove === 'function') el._hdOnRemove(); });
  root.innerHTML = '';
  return true;
}

/* 错误 toast 停留时长：普通 toast 2.6s 即消失，但错误提示往往较长（含后端错误详情），
   用户需要时间阅读并复制给 agent 参考，故延长至 9s；悬停/聚焦会暂停倒计时，移开后按剩余时间恢复 */
const ERROR_TOAST_MS = 9000;

function toast(msg, tone) {
  const root = document.getElementById('toast-root');
  // 错误（red）toast 走可交互分支；其余 tone 保持原 2600ms 自动消失、不可交互行为不变
  if (tone === 'red') { errorToast(root, msg); return; }
  const el = h('div', { class: 'toast' + (tone ? ' t-' + tone : '') }, msg);
  root.append(el);
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 260); }, 2600);
}

/* 错误 toast：文本可选中 + 内联「复制」按钮（复用 copyText，自带 clipboard API + execCommand 降级）。
   复制反馈只改按钮状态（已复制/复制失败），不再弹 toast，避免反馈自身报错时的递归干扰 */
function errorToast(root, msg) {
  const text = String(msg);
  const msgEl = h('span', { class: 'toast-msg' }, text);
  const btn = h('button', { class: 'toast-copy', type: 'button', title: uiText('复制完整错误提示'), onclick: onCopy },
    icon('copy', 13), h('span', null, uiText('复制')));
  const el = h('div', { class: 'toast t-red', role: 'alert' }, msgEl, btn);
  root.append(el);

  /* 倒计时：悬停/聚焦暂停，鼠标移开且焦点离开后按剩余时间恢复 */
  let remain = ERROR_TOAST_MS;
  let timer = null;
  let startedAt = 0;
  function dismiss() {
    timer = null;
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }
  function start(ms) { startedAt = Date.now(); timer = setTimeout(dismiss, ms); }
  function pause() {
    if (timer) { clearTimeout(timer); timer = null; remain = Math.max(remain - (Date.now() - startedAt), 0); }
  }
  function resume() {
    // 鼠标已移开且焦点不在 toast 内才恢复，避免 mouseleave 时焦点仍在按钮上被误恢复
    if (!timer && !el.classList.contains('out') && !el.matches(':hover') && !el.contains(document.activeElement)) start(remain);
  }
  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);
  start(remain);

  /* 复制按钮状态机：复制中禁用防连点；成功/失败短暂展示后还原为「复制」 */
  let revertTimer = null;
  function setBtn(state, iconName, label) {
    btn.classList.remove('ok', 'fail');
    if (state) btn.classList.add(state);
    btn.replaceChildren(icon(iconName, 13), h('span', null, label));
  }
  function revertLater(ms) {
    clearTimeout(revertTimer);
    revertTimer = setTimeout(() => {
      btn.title = uiText('复制完整错误提示');
      setBtn(null, 'copy', uiText('复制'));
    }, ms);
  }
  async function onCopy() {
    btn.disabled = true;
    const ok = await copyText(text);
    btn.disabled = false;
    if (ok) {
      setBtn('ok', 'check', uiText('已复制'));
      btn.title = uiText('完整错误提示已复制到剪贴板');
      revertLater(2000);
    } else {
      // clipboard API 与 execCommand 都失败：按钮态提示手动复制，并预先选中文本，用户直接 Ctrl+C 即可
      setBtn('fail', 'alert', uiText('复制失败'));
      btn.title = uiText('自动复制不可用：已为你选中提示文本，请按 Ctrl+C 手动复制');
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(msgEl);
      sel.removeAllRanges();
      sel.addRange(range);
      revertLater(4000);
    }
  }
}

/* REQ-2026-1782（设计 §2.5）：带按钮提示组件——现有 toast() 仅纯文本，本组件在提示内嵌一枚动作按钮
   （如「去处理」），点击先收起提示再执行 onAction。沿用错误提示的悬停/聚焦暂停倒计时做法（移开按剩余时间恢复），
   停留 ACTION_TOAST_MS（9s，给用户阅读与点击时间）。tone 缺省 amber（提醒语义）。 */
const ACTION_TOAST_MS = 9000;
function actionToast(msg, opts) {
  const o = opts || {};
  const root = document.getElementById('toast-root');
  const msgEl = h('span', { class: 'toast-msg' }, String(msg));
  const btn = h('button', { class: 'toast-copy', type: 'button', onclick: () => { dismiss(); if (typeof o.onAction === 'function') o.onAction(); } },
    o.buttonLabel || uiText('查看'));
  const el = h('div', { class: 'toast t-' + (o.tone || 'amber') + ' toast-action', role: 'status' }, msgEl, btn);
  root.append(el);

  let remain = ACTION_TOAST_MS;
  let timer = null;
  let startedAt = 0;
  function dismiss() {
    if (timer) { clearTimeout(timer); timer = null; }
    el.classList.add('out');
    setTimeout(() => el.remove(), 260);
  }
  function start(ms) { startedAt = Date.now(); timer = setTimeout(dismiss, ms); }
  function pause() {
    if (timer) { clearTimeout(timer); timer = null; remain = Math.max(remain - (Date.now() - startedAt), 0); }
  }
  function resume() {
    if (!timer && !el.classList.contains('out') && !el.matches(':hover') && !el.contains(document.activeElement)) start(remain);
  }
  el.addEventListener('mouseenter', pause);
  el.addEventListener('mouseleave', resume);
  el.addEventListener('focusin', pause);
  el.addEventListener('focusout', resume);
  start(remain);
  return el;
}

function confirmDlg(opts) {
  modal({
    title: opts.title || uiText('确认操作'), width: 420,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' }, opts.text),
    footer: [
      h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('取消')),
      h('button', { class: 'btn ' + (opts.danger ? 'danger' : 'primary'), onclick: () => { closeAllModals(); opts.onOk && opts.onOk(); } },
        opts.okText || uiText('确定')),
    ],
  });
}

/* ---------- 表单控件 ---------- */
function field(opts) {
  return h('label', { class: 'f' },
    h('span', { class: 'fl' }, opts.label, opts.required && h('span', { class: 'req' }, '*')),
    opts.control,
    opts.hint && h('span', { class: 'hint' }, opts.hint));
}
function input(opts) {
  return h('input', { class: 'ti', type: opts.type || 'text', placeholder: opts.placeholder || '',
    value: opts.value || '', id: opts.id || null, disabled: opts.disabled || null });
}
function select(opts) {
  // REQ-2026-1701：additive 支持 option.disabled（禁用提示项，如分支截断提示）；
  // 既有调用不传 disabled 时该属性为 null 被 h() 跳过，行为逐字不变
  const s = h('select', { class: 'ti', id: opts.id || null, disabled: opts.disabled || null },
    opts.options.map(o => h('option', { value: o.value, selected: o.value === opts.value ? '' : null, disabled: o.disabled ? '' : null }, o.label)));
  if (opts.onChange) s.addEventListener('change', e => opts.onChange(e.target.value));
  return s;
}
function textarea(opts) {
  return h('textarea', { class: 'ti', placeholder: opts.placeholder || '', rows: opts.rows || 3 });
}
// REQ-2026-1721（B）：正文粘贴图单张原始字节上限（前后端镜像，后端 BODY_IMAGE_MAX_BYTES 同值；
// 契约 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B.3/§2.B.5）
const BODY_IMAGE_MAX_BYTES = 10 * 1024 * 1024;

// 富文本编辑区（contenteditable）：支持文字 + 粘贴图片，纯文本粘贴防 HTML 注入。
// REQ-2026-1721（B，设计 §2.B.5）：additive 支持 opts.uploadImage?: (file) => Promise<{ url }>——
// 传入（创建/编辑弹窗 desc/accept 两域）→ 粘贴图走资产上传通道，正文存逻辑路径引用不内联 base64；
// 未传（continue-modify opinion 等存量调用）→ paste 行为逐字不变（内联 base64，现状）。
// 仿 REQ-2026-1717 maxFileBytes opt-in 先例：可选参数不改变既有调用路径。
function richText(opts) {
  opts = opts || {};
  const el = h('div', {
    class: 'ti rich-text', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true',
    'data-ph': opts.placeholder || '', tabindex: '0',
  });
  el.addEventListener('paste', function (e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const imgItem = (cd.items ? Array.from(cd.items) : []).find(it => /^image\//.test(it.type || ''));
    if (imgItem) {
      e.preventDefault();
      const file = imgItem.getAsFile();
      if (!file) return;
      if (opts.uploadImage) {
        // 上传模式：超限中文拦截不插入；上传成功插入引用 img（即时预览 objectURL，登记以便撤销）；
        // 失败中文 toast 不插入——绝不静默内联兜底，杜绝新增大 base64
        if (file.size > BODY_IMAGE_MAX_BYTES) { toast(uiText('图片过大，单张不超过 10MB'), 'red'); return; }
        Promise.resolve(opts.uploadImage(file)).then(res => {
          const logical = res && res.url;
          if (!logical) throw new Error(uiText('上传响应缺少图片地址'));
          if (!el.isConnected) return; // 弹窗已关闭：不插入（预览 objectURL 未创建，无泄漏）
          const previewUrl = URL.createObjectURL(file);
          const img = insertImageAtCursor(el, previewUrl);
          img.setAttribute('data-body-img', '1');
          img.setAttribute('data-body-src', logical);
          img.dataset.objectUrl = previewUrl; // 登记：revokeBodyImages / rtValForSave 统一撤销
        }).catch(err => {
          toast(uiText("图片上传失败：{0}，请重试", ((err && err.message) || uiText('未知错误'))), 'red');
        });
        return;
      }
      if (file.size > 3 * 1024 * 1024) { toast(uiText('图片过大，单张不超过 3MB'), 'red'); return; }
      const reader = new FileReader();
      reader.onload = () => insertImageAtCursor(el, reader.result);
      reader.readAsDataURL(file);
      return;
    }
    const text = cd.getData('text/plain');
    if (text) { e.preventDefault(); document.execCommand('insertText', false, text); }
  });
  return el;
}
function insertImageAtCursor(el, src) {
  el.focus();
  const sel = window.getSelection();
  let range = (sel && sel.rangeCount && el.contains(sel.anchorNode)) ? sel.getRangeAt(0) : null;
  if (!range) { range = document.createRange(); range.selectNodeContents(el); range.collapse(false); }
  const img = document.createElement('img');
  img.src = src; img.className = 'req-img'; img.alt = uiText('需求贴图');
  range.deleteContents(); range.insertNode(img);
  range.setStartAfter(img); range.collapse(true);
  sel.removeAllRanges(); sel.addRange(range);
  return img; // REQ-2026-1441：返回插入的 img 供想法控件登记引用（既有调用方忽略返回值，行为零变化）
}

/* ---------- REQ-2026-1721（B）：需求正文参考图显示水合 ----------
   契约：docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B.5
   镜像 views-comparison.js loadComparisonImage / revokeComparisonImages 范式：
   正文引用图（img[data-body-img]）落库 src 为逻辑路径（/api/…），<img> 标签无法携带 Authorization 头，
   统一经 API.fetchBodyImage Bearer blob 通道水合显示；历史内联 data: 图（无 data-body-img）原样渲染零回退。
   objectURL 经 revokeBodyImages 在宿主重绘/弹窗关闭时统一撤销，防内存泄漏。 */

/** 单张参考图水合：data: 开头原样（历史内联防御分支）；逻辑路径走 Bearer blob；
    宿主已重绘（img 脱离文档）→ 撤销 objectURL 放弃写入；失败 → 中文占位 */
async function loadBodyImage(img) {
  const logical = img.dataset.bodySrc || img.getAttribute('src') || '';
  try {
    if (logical.startsWith('data:')) return;
    const url = await API.fetchBodyImage(logical);
    if (!img.isConnected) { URL.revokeObjectURL(url); return; }
    img.dataset.objectUrl = url;
    img.src = url;
  } catch (e) {
    bodyImageFail(img);
  }
}

/** 参考图加载失败 → 中文占位（不抛未捕获错误；已创建的 objectURL 一并撤销） */
function bodyImageFail(img) {
  if (img.dataset.failed) return;
  img.dataset.failed = '1';
  if (img.dataset.objectUrl) {
    try { URL.revokeObjectURL(img.dataset.objectUrl); } catch (e) { /* 撤销失败忽略 */ }
    delete img.dataset.objectUrl;
  }
  img.replaceWith(h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('图片加载失败')));
}

/** 水合宿主内全部正文参考图（渲染后 additive 步骤，不改渲染编排）：
    历史内联 data: 原样；已水合（objectUrl 在案）/已失败不重复请求；其余逐张 Bearer blob 水合 */
function hydrateBodyImages(host) {
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('img[data-body-img]').forEach(img => {
    const src = img.getAttribute('src') || '';
    if (src.startsWith('data:')) return;
    if (img.dataset.objectUrl || img.dataset.failed) return;
    loadBodyImage(img);
  });
}

/** 重绘/关闭宿主前撤销其中参考图的 objectURL，防内存泄漏（data: 内联无需撤销） */
function revokeBodyImages(host) {
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('img[data-object-url]').forEach(img => {
    try { URL.revokeObjectURL(img.dataset.objectUrl); } catch (e) { /* 撤销失败忽略 */ }
    delete img.dataset.objectUrl;
  });
}

/* 想法专用最简富文本（REQ-2026-1441，契约 docs/design/2026-12-11-req-2026-1441-idea-rich-input.md §1/§2.1）：
   文字 + 内联图片混排，无格式工具栏、不引第三方编辑器库。与既有 richText() 完全独立：
   - 预览用 objectURL，File 引用登记 WeakMap（仅内存态）；base64 只在发起 POST 时由调用方读取组装
   - DOM 顺序是唯一事实源：提取/计数/「图 N」序号一律按 DOM 遍历，不维护平行数组
   - 预校验口径常量由调用方注入（与后端 validateDraftImages 同口径），违反中文 toast 且该图不插入
   - REQ-2026-1717：可选 maxFileBytes（原始文件字节门）——传入时插入大小门改按 file.size 判定
     （上传前降尺寸场景，处理后 4MiB base64 硬门由调用方发起时把守）；不传时保持 base64 口径，行为不变
   opts: { placeholder, id, maxCount, mimes, maxB64, maxFileBytes, onCount } */
function ideaRichText(opts) {
  opts = opts || {};
  const maxCount = opts.maxCount || 4;
  const mimes = opts.mimes || ['image/png', 'image/jpeg', 'image/webp'];
  const maxB64 = opts.maxB64 || 4 * 1024 * 1024;
  const maxFileBytes = opts.maxFileBytes; // 可选：原始文件插入大小门（字节）；未传 = 沿用 base64 口径（现状）
  const el = h('div', {
    class: 'ti rich-text idea-rich-text', contenteditable: 'true', role: 'textbox', 'aria-multiline': 'true',
    'data-ph': opts.placeholder || '', tabindex: '0', id: opts.id || null,
    'aria-label': uiText('想法（可输入文字与图片）'),
  });
  // img 元素 → {file, mimeType, url}：键为 DOM 节点，节点回收即引用可回收（不写 localStorage、不落盘）
  const refs = new WeakMap();
  let busy = false;      // 起草中/读图期间：contenteditable=false 等价禁用，addFiles 静默拒绝
  let destroyed = false; // 弹窗移除后：拒绝一切新增，延迟复核只做幂等 revoke

  function imgs() { return Array.from(el.querySelectorAll('img[data-idea-img]')); }
  function count() { return imgs().length; }

  /** 纯文本提取（设计 §1.2 确定性 DOM 遍历器，不用 innerText 避免布局依赖）：
      文本节点原样追加；<br> → '\n'；<img> 跳过；div/p 块级边界先补 '\n' 再递归；其余元素直接递归。
      返回未 trim 结果，调用方 trim（单行场景与 input.value.trim() 逐字符相同） */
  function text() {
    let out = '';
    (function walk(node) {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) { out += child.textContent; continue; }
        if (child.nodeType !== 1) continue;
        const tag = child.tagName;
        if (tag === 'BR') { out += '\n'; continue; }
        if (tag === 'IMG') continue; // 内联图片不产生文本
        if ((tag === 'DIV' || tag === 'P') && out && !out.endsWith('\n')) out += '\n';
        walk(child);
      }
    })(el);
    return out;
  }

  /** 按 DOM 顺序返回 [{file, mimeType}]（即后端「图 N」指代序）；无引用的标记图防御式跳过 */
  function imageFiles() {
    const out = [];
    imgs().forEach(img => {
      const r = refs.get(img);
      if (r) out.push({ file: r.file, mimeType: r.mimeType });
    });
    return out;
  }

  /** 增删后统一刷新：存活图按 DOM 顺序重编「图 N」alt/title、回调计数、空内容恢复占位符 */
  function refresh() {
    const list = imgs();
    list.forEach((img, i) => { img.alt = uiText("图 {0}", (i + 1)); img.title = uiText("图 {0}", (i + 1)); });
    // 无图且纯文本为空：清除浏览器残留（<br> 等），恢复 :empty 占位显示（仅想法控件）
    if (!list.length && !text().trim()) el.replaceChildren();
    if (opts.onCount) opts.onCount(list.length);
  }

  /** 选择/粘贴共用入口：busy 拒绝 → 整批张数拦截 → 逐图 mime/大小/空数据校验
      （违反中文 toast 且该图不插入，框内已有内容不受影响）→ objectURL 光标处内联插入 */
  function addFiles(files) {
    files = Array.from(files || []).filter(Boolean);
    if (busy || destroyed || !files.length) return;
    const have = count();
    // 张数：整批拦截（与后端请求级拒绝一致；N = 已有 + 本次尝试总数）
    if (have + files.length > maxCount) {
      toast(uiText("最多上传 {0} 张图片（当前 {1} 张）", maxCount, (have + files.length)), 'red');
      return;
    }
    files.forEach(file => {
      const no = count() + 1; // 该图将占位的 1-based 序号（后端 detail「第 N 张」同口径）
      const mime = String(file.type || '').trim().toLowerCase();
      if (mimes.indexOf(mime) < 0) {
        toast(uiText("第 {0} 张图片格式不支持（仅 PNG/JPEG/WebP）", no), 'red');
        return;
      }
      // base64 字符数 = ceil(二进制字节数 / 3) * 4（标准 base64 精确换算），与后端 data.length ≤4MiB 同口径；
      // 空文件对应后端 INVALID_BASE64；发起时 readDraftImages 再按实际字符数兜底复核
      const b64Len = Math.ceil(file.size / 3) * 4;
      if (!b64Len) { toast(uiText("第 {0} 张图片数据无效（须为裸 base64，不含 data: 前缀）", no), 'red'); return; }
      // REQ-2026-1717（设计 §2.3）：传入 maxFileBytes 时插入大小门后移为原始文件口径
      // （降尺寸后 3–20MB 原图可受理，处理后 4MiB base64 硬门由调用方发起时把守）；不传时口径不变
      if (maxFileBytes) {
        if (file.size > maxFileBytes) { toast(uiText("第 {0} 张图片文件过大（原始文件不超过 20MB），请压缩或裁剪后重试", no), 'red'); return; }
      } else if (b64Len > maxB64) {
        toast(uiText("第 {0} 张图片超出大小限制（单图 base64 不超过 4MB）", no), 'red'); return;
      }
      const url = URL.createObjectURL(file);
      const img = insertImageAtCursor(el, url);
      img.setAttribute('data-idea-img', '1');
      refs.set(img, { file, mimeType: mime, url });
    });
    refresh();
  }

  /** 禁用态等价手段（contenteditable 无 disabled 属性）：false + aria-disabled + 禁用样式（style.css） */
  function setBusy(b) {
    busy = !!b;
    el.contentEditable = busy ? 'false' : 'true';
    if (busy) el.setAttribute('aria-disabled', 'true');
    else el.removeAttribute('aria-disabled');
  }

  /** 弹窗移除时调用：revoke 全部 objectURL + 断开内部观察器（destroy 后延迟复核再触发亦幂等无害） */
  function destroy() {
    if (destroyed) return;
    destroyed = true;
    imgs().forEach(img => {
      const r = refs.get(img);
      if (r) { URL.revokeObjectURL(r.url); refs.delete(img); }
    });
    mo.disconnect();
  }

  // 框内删除图片（Backspace/Delete/剪切/全选删除）：延迟一拍复核 isConnected 再 revoke，
  // 防「剪切后粘贴回框内 = 同节点移动」误释放；同一调度拍内重编「图 N」、刷新计数与占位符
  const mo = new MutationObserver(records => {
    const removed = [];
    records.forEach(rec => rec.removedNodes.forEach(n => {
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches('img[data-idea-img]')) removed.push(n);
      if (n.querySelectorAll) n.querySelectorAll('img[data-idea-img]').forEach(x => removed.push(x));
    }));
    setTimeout(() => {
      removed.forEach(img => {
        if (!img.isConnected) {
          const r = refs.get(img);
          if (r) { URL.revokeObjectURL(r.url); refs.delete(img); }
        }
      });
      if (!destroyed) refresh();
    }, 0);
  });
  mo.observe(el, { childList: true, subtree: true });

  // 空内容恢复占位：输入清空后浏览器可能残留 <br>，清除以恢复 :empty 占位显示
  el.addEventListener('input', () => {
    if (!count() && !text().trim()) el.replaceChildren();
  });

  // 控件级 paste（收敛原弹窗级分流）：图片项走 addFiles 同口径预校验后光标处内联；
  // 纯文本 preventDefault + insertText 防 HTML 注入（与 richText 同范式）
  el.addEventListener('paste', function (e) {
    const cd = e.clipboardData;
    if (!cd) return;
    const files = (cd.items ? Array.from(cd.items) : [])
      .filter(it => it.kind === 'file' && /^image\//.test(it.type || ''))
      .map(it => it.getAsFile())
      .filter(Boolean);
    if (files.length) { e.preventDefault(); addFiles(files); return; }
    const plain = cd.getData('text/plain');
    if (plain) { e.preventDefault(); document.execCommand('insertText', false, plain); }
  });

  return { el, text, count, imageFiles, addFiles, setBusy, destroy };
}

/* ---------- 指标 / 进度 ---------- */
function metric(v, unit, label, extra) {
  return h('div', { class: 'metric' },
    h('div', { class: 'v' }, v, unit && h('span', { class: 'unit' }, unit)),
    h('div', { class: 'l' }, h('span', null, label), extra || null));
}
function sparkBars(series, opts) {
  opts = opts || {};
  const max = Math.max(...series, 1);
  return h('div', { class: 'bars' }, series.map((v, i) =>
    h('i', { style: 'height:' + Math.max(4, v / max * 100) + '%', class: i === series.length - 1 ? 'hot' : '' })));
}
function progressBar(pct, tone) {
  const bar = h('div', { class: 'pbar' + (tone === 'amber' ? ' amber' : '') }, h('i', null));
  requestAnimationFrame(() => { bar.firstChild.style.width = pct + '%'; });
  return bar;
}

/* ---------- 模拟异步执行：步骤推进 + 日志 ---------- */
function runSteps(opts) {
  // opts: { steps:[{name, logs:[{t,text,cls}]}], stageEls:[], logEl, onStep, onDone, stepMs }
  const stepMs = opts.stepMs || 950;
  let idx = 0;
  const logLine = (entry) => {
    if (!opts.logEl || !entry) return;
    const now = new Date();
    const t = String(now.getHours()).padStart(2, '0') + ':' +
      String(now.getMinutes()).padStart(2, '0') + ':' + String(now.getSeconds()).padStart(2, '0');
    opts.logEl.append(h('div', null,
      h('span', { class: 't' }, '[' + t + '] '),
      entry.cls ? h('span', { class: entry.cls }, entry.text) : entry.text));
    opts.logEl.scrollTop = opts.logEl.scrollHeight;
  };
  function next() {
    if (idx > 0) {
      const prev = opts.stageEls && opts.stageEls[idx - 1];
      if (prev) { prev.classList.remove('running'); prev.classList.add('done'); }
      const s = opts.steps[idx - 1];
      (s.logs || []).forEach((l, i) => setTimeout(() => logLine(l), i * 90));
    }
    if (idx >= opts.steps.length) { opts.onDone && opts.onDone(); return; }
    const cur = opts.stageEls && opts.stageEls[idx];
    if (cur) cur.classList.add('running');
    const s = opts.steps[idx];
    if (opts.logEl && s && s.head) logLine({ text: s.head, cls: 'info' });
    opts.onStep && opts.onStep(idx);
    idx++;
    setTimeout(next, stepMs);
  }
  next();
}

/* ---------- 其他 ---------- */
function kvGrid(pairs) {
  return h('dl', { class: 'kv' }, pairs.map(([k, v]) => [h('dt', null, k), h('dd', null, v)]).flat());
}
function arrowSep() { return h('span', { class: 'stage-arrow' }, icon('arrow', 12)); }

/* ============================================================
   REQ-2026-1747 R2（跨 bundle 消费守卫）：共享展示常量/助手下沉 core
   设计 §4.3「渲染期直调必须保证 callee 已加载」。下列全局被多个 bundle 渲染期消费，
   原定义位于各自 bundle（settings/queue/users/repos），冷直连未加载该 bundle 时 ReferenceError。
   此处以 window 属性形式在 core 提供兜底（core 恒加载）；源文件保留原定义（隔离 vm 单测/全量回退兼容），
   源 bundle 加载时其顶层声明遮蔽 core 兜底（同源同值，行为一致）。window 属性赋值不与源 const/function 冲突。
   消费表与路由附带/入口桩见 app.js routeBundles 注释。
   ============================================================ */
// 种类标签（原 views-settings.js；views-projects.js 产线卡片渲染消费）
window.KIND_LABEL = { req: uiText('需求'), repo: uiText('代码库'), cicd: uiText('流水线'), agent: 'Agent' };
// 队列状态展示元数据（原 views-queue.js；views-req-detail.js 队列状态徽标消费）
window.QUEUE_META = {
  pending:   { label: uiText('排队中'),    tone: 'amber' },
  sent:      { label: uiText('已发送'),    tone: 'cyan'  },
  completed: { label: uiText('已完成'),    tone: 'green' },
  failed:    { label: uiText('失败'),      tone: 'red'   },
  cancelled: { label: uiText('已取消'),    tone: 'gray'  },
  round_done: { label: uiText('待确认'),   tone: 'amber' },
};
// 用户角色元数据（原 views-users.js；views-profile.js 消费）
window.USER_ROLES = { admin: { label: uiText('管理员'), tone: 'purple' }, member: { label: uiText('成员'), tone: 'gray' } };
// AgentCore 区域清单（原 views-settings.js；views-agent-teams.js 团队表单消费）
window.AGENTCORE_REGIONS = [
  { id: 'cn-hangzhou', label: uiText('华东1（杭州）') },
  { id: 'cn-shanghai', label: uiText('华东2（上海）') },
  { id: 'cn-beijing', label: uiText('华北2（北京）') },
];
// 相对时间助手（原 views-repos.js；req-team-task/cicd/cloud/agent-teams/team-templates 等广泛消费）
window.timeAgo = function timeAgo(iso) {
  if (!iso) return '—';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (isNaN(s)) return String(iso);
  if (s < 60) return uiText('刚刚');
  if (s < 3600) return uiText("{0} 分钟前", Math.floor(s / 60));
  if (s < 86400) return uiText("{0} 小时前", Math.floor(s / 3600));
  if (s < 86400 * 30) return uiText("{0} 天前", Math.floor(s / 86400));
  return new Date(iso).toLocaleDateString();
};
// 队列时刻助手（原 views-queue.js；workflow/tl-comm/settings 消费）
window.fmtQueueTime = function fmtQueueTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
};
// 通用确认弹窗（原 views-queue.js；tl-comm/design-digest/req-workflow/workflow 消费；仅依赖 core modal/h）
window.queueConfirmDlg = function queueConfirmDlg(opts) {
  const mm = modal({
    title: opts.title || uiText('确认操作'), width: 420,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' }, opts.text),
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      h('button', { class: 'btn ' + (opts.danger ? 'danger' : 'primary'), onclick: () => { mm.close(); opts.onOk && opts.onOk(); } },
        opts.okText || uiText('确定')),
    ],
  });
  return mm;
};
// 部署目标标签（原 views-req-dispatch.js；views-cicd.js 流水线详情「阶段视图」渲染期消费）。
// hotfix：cicd 路由仅附带 cicd+reqList，reqActions 未加载时冷直连 /cicd/flow-:id 报
// 「targetLabel is not defined」——与 timeAgo 同款下沉 core 兜底，源文件保留原定义（同值遮蔽）。
window.targetLabel = function targetLabel(t) {
  return (t.type === 'k8s' ? 'K8s · ' : t.type === 'codearts' ? 'CodeArts · ' : 'ECS · ') + t.name;
};

/* ---------- REQ-2026-1747 R3：跨 bundle 残余缺口下沉 core（同 R2 范式，源文件保留定义） ---------- */
// 摘要解析状态元数据 + 徽标（原 views-design-digest.js；views-queue.js 队列表格 parse-badge 渲染期消费，R3-2）
window.DIGEST_PARSE_META = {
  none:     { label: uiText('未解析'),           tone: 'gray'  },
  skipped:  { label: uiText('无资料跳过'),       tone: 'gray'  },
  parsing:  { label: uiText('解析中'),           tone: 'cyan'  },
  done:     { label: uiText('解析完成'),         tone: 'green' },
  partial:  { label: uiText('部分成功'),         tone: 'amber' },
  failed:   { label: uiText('解析失败'),         tone: 'red'   },
  bypassed: { label: uiText('已按原始资料继续'), tone: 'gray'  },
};
window.digestParseBadge = function digestParseBadge(parseStatus, parseError) {
  if (!parseStatus || parseStatus === 'none' || parseStatus === 'skipped') return null;
  const m = DIGEST_PARSE_META[parseStatus] || { label: String(parseStatus), tone: 'gray' };
  if (parseStatus === 'parsing') {
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap' },
      spinner(), badge(m.label, m.tone));
  }
  if (parseStatus === 'failed') {
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      badge(m.label, m.tone),
      parseError ? h('span', { class: 'cell-sub', style: 'white-space:normal;color:var(--red);max-width:220px', title: parseError }, parseError) : null);
  }
  return badge(m.label, m.tone);
};
// 数据源系统名映射 + 行内数据源显示（原 views-settings.js；views-projects.js 项目卡片渲染期消费，R3-3）。
// settings 恢复独立 bundle 后，sourceLabel 须 core 恒可用（失败隔离：settings 故障不牵连主流程）。srcKindOf 已在 data.js。
window.PROV_NAME = {
  req:   { jira: 'Jira', tapd: 'TAPD', yunxiao: uiText('云效 Projex'), feishu: uiText('飞书项目') },
  repo:  { codeup: uiText('云效 Codeup'), gitlab: 'GitLab', codearts: uiText('华为 CodeArts'), gitea: 'Gitea', forgejo: 'Forgejo' },
  cicd:  { flow: uiText('云效 Flow'), jenkins: 'Jenkins', codearts: uiText('华为 CodeArts') },
  agent: { agentcore: 'AgentCore' },
};
window.sourceLabel = function sourceLabel(kind, provider) {
  if (!provider) return '—';
  const kindMap = PROV_NAME[kind] || {};
  const label = kindMap[provider] || kindMap[srcKindOf(provider)];
  return label ? (provider in kindMap ? label : label + ' · ' + provider) : provider;
};
// 搜索下拉组件（原 views-settings.js；views-requirement-forward.js 转发弹窗渲染期消费；仅依赖 core input/h）
window.searchSelect = function searchSelect(opts) {
  opts = opts || {};
  let projects = [];
  let current = opts.value || '';
  const search = input({ placeholder: opts.placeholder || uiText('搜索项目…') });
  search.style.cssText = 'display:none;width:100%;height:28px;font-size:12.5px';
  const sel = h('select', { class: 'ti' });
  const status = h('span', { class: 'hint', style: 'display:none;font-size:11.5px;color:var(--ink3)' });
  sel.addEventListener('change', () => { current = sel.value; });
  function build() {
    const kw = search.value.trim().toLowerCase();
    const list = [];
    if (opts.noneLabel !== false) list.push({ value: '', label: opts.noneLabel || uiText('不绑定项目') });
    if (current && !projects.some(p => p.id === current))
      list.push({ value: current, label: uiText("{0}（项目不存在）", current) });
    for (const p of projects) {
      if (kw && !(String(p.name || '').toLowerCase().includes(kw) || String(p.id).includes(kw))) continue;
      list.push({ value: p.id, label: p.name + '（' + p.id + '）' });
    }
    sel.replaceChildren(...list.map(o => h('option', { value: o.value, selected: o.value === current ? '' : null }, o.label)));
  }
  function setStatus(text) { status.textContent = text || ''; status.style.display = text ? '' : 'none'; }
  search.addEventListener('input', build);
  return {
    el: h('div', { style: 'display:flex;flex-direction:column;gap:4px' }, search, sel, status),
    value: () => sel.value,
    setValue: v => { current = v || ''; build(); },
    setOptions: list => {
      projects = list || [];
      sel.disabled = false;
      search.style.display = projects.length > 8 ? '' : 'none';
      build();
      setStatus(projects.length ? '' : uiText('该实例下暂无可选项目'));
    },
    setLoading: v => {
      sel.disabled = v;
      if (v) { setStatus(uiText('正在拉取云效项目…')); sel.replaceChildren(h('option', { value: '', selected: null }, uiText('加载中…'))); }
    },
    setError: msg => {
      sel.disabled = false;
      build();
      setStatus(uiText("拉取失败：{0}", (msg || uiText('未知错误'))));
    },
  };
};
