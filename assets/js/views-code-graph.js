/* ============================================================
   视图：代码图谱（一个代码库一张图谱）。入口是代码库详情页的「代码图谱」标签。
   三种图：
   - 文件依赖图：按目录逐层展开，目录和文件是点，文件之间的依赖是带箭头的线；
   - 调用关系图：以一个函数为中心，上方是调用它的函数，下方是它调用的函数；
   - 类关系图：以一个类或接口为中心，上方是它继承或实现的，下方是继承或实现它的。
   用 SVG 直接绘制，不依赖图表库；数据来自该项目的代码索引。
   ============================================================ */

window.Views = window.Views || {};

const CG_KIND_LABEL = {
  class: uiText('类'), struct: uiText('结构体'), interface: uiText('接口'), trait: uiText('特征'), protocol: uiText('协议'), union: uiText('联合类型'),
  enum: uiText('枚举'), type_alias: uiText('类型别名'), function: uiText('函数'), method: uiText('方法'), route: uiText('路由'), component: uiText('组件'),
};
const CG_TYPE_KINDS = ['class', 'struct', 'interface', 'trait', 'protocol', 'union', 'enum', 'type_alias'];
const CG_EDGE_LABEL = {
  calls: uiText('调用'), references: uiText('引用'), instantiates: uiText('实例化'), imports: uiText('导入'), extends: uiText('继承'), implements: uiText('实现'), overrides: uiText('重写'),
};
const CG_HUES = [197, 168, 222, 262, 292, 330, 182, 238, 275, 312];
/** 节点不超过这个数量时全部显示名称，否则只给关系最多的节点显示 */
const CG_LABEL_LIMIT = 24;

function cgSvg(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(attrs || {})) if (v != null) el.setAttribute(k, String(v));
  return el;
}
function cgHash(text) {
  let x = 5381;
  for (const ch of String(text)) x = ((x * 33) ^ ch.charCodeAt(0)) >>> 0;
  return x;
}
function cgClamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function cgColor(i) { return cgHueColor(CG_HUES[i % CG_HUES.length]); }
function cgHueColor(hue) { return 'hsl(' + hue + ' 72% 62%)'; }
function cgKindLabel(kind) { return CG_KIND_LABEL[kind] || kind; }
function cgFileName(path) { return String(path || '').split('/').pop(); }
function cgShort(text, max) { return text.length > max ? text.slice(0, max - 1) + '…' : text; }

/** 力导向布局：节点相互排斥、连线像弹簧、整体向中心收拢。
 *  带 tier 的节点分带排布（负值在中间带上方，正值在下方），用于区分「调用它的」和「它调用的」。
 *  每个节点最终坐标写在 node.x / node.y，起始坐标写在 node.sx / node.sy 供入场动画使用。 */
function cgForce(nodes, edges, width, height) {
  const count = nodes.length;
  const cx = width / 2, cy = height / 2;
  const link = cgClamp(Math.sqrt((width * height) / Math.max(count, 1)) * 0.8, 60, 150);
  const band = height * 0.15;
  nodes.forEach((node, i) => {
    const angle = (i / count) * Math.PI * 2 + ((cgHash(node.id) % 97) / 97);
    const radius = Math.min(width, height) * 0.27;
    node.sx = cx + Math.cos(angle) * radius;
    node.sy = (node.tier != null ? cy + node.tier * band : cy) + Math.sin(angle) * radius * 0.7;
    node.x = node.sx; node.y = node.sy; node.vx = 0; node.vy = 0;
  });
  const byId = new Map(nodes.map(n => [n.id, n]));
  const links = edges.map(e => ({ a: byId.get(e.source), b: byId.get(e.target), weight: e.count || 1 })).filter(l => l.a && l.b);
  const steps = 360;
  for (let step = 0; step < steps; step++) {
    const temp = 1 - step / steps;
    for (const node of nodes) { node.fx = 0; node.fy = 0; }
    for (let i = 0; i < count; i++) {
      const a = nodes[i];
      for (let j = i + 1; j < count; j++) {
        const b = nodes[j];
        let dx = a.x - b.x, dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 0.01) { dx = (((cgHash(a.id) + j) % 13) - 6) || 3; dy = 5; d2 = dx * dx + dy * dy; }
        const reach = a.r + b.r + link * 0.7;
        if (d2 > reach * reach) continue;
        const d = Math.sqrt(d2);
        const force = (link * link) / d2;
        const fx = dx / d * force, fy = dy / d * force;
        a.fx += fx; a.fy += fy; b.fx -= fx; b.fy -= fy;
      }
    }
    for (const l of links) {
      const dx = l.b.x - l.a.x, dy = l.b.y - l.a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const force = (d - link * (1.05 - Math.min(l.weight, 10) * 0.04)) * 0.06;
      l.a.fx += dx / d * force; l.a.fy += dy / d * force;
      l.b.fx -= dx / d * force; l.b.fy -= dy / d * force;
    }
    for (const node of nodes) {
      const homeY = node.tier != null ? cy + node.tier * band : cy;
      node.fx += (cx - node.x) * 0.015;
      node.fy += (homeY - node.y) * (node.tier != null ? 0.08 : 0.015);
      node.vx = (node.vx + node.fx) * 0.55;
      node.vy = (node.vy + node.fy) * 0.55;
      const speed = Math.sqrt(node.vx * node.vx + node.vy * node.vy) || 1;
      const limit = 8 * temp + 0.5;
      const scale = Math.min(1, limit / speed);
      node.x = cgClamp(node.x + node.vx * scale, node.r + 14, width - node.r - 14);
      node.y = cgClamp(node.y + node.vy * scale, node.r + 14, height - node.r - 14);
    }
  }
  // 整体缩放并居中，让图占满画布的大部分；分层布局（调用关系 / 类关系）只轻微放大，避免各层被挤到边缘
  if (count) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const node of nodes) {
      minX = Math.min(minX, node.x - node.r); maxX = Math.max(maxX, node.x + node.r);
      minY = Math.min(minY, node.y - node.r); maxY = Math.max(maxY, node.y + node.r);
    }
    const tiered = nodes[0].tier != null;
    // 分层图节点很少时不必铺满，避免几个点分散在画布四角
    const cap = tiered ? Math.min(1.9, 0.6 + count * 0.12) : 2.6;
    const fit = cgClamp(Math.min((width * 0.8) / (maxX - minX || 1), (height * 0.8) / (maxY - minY || 1)), 0.5, cap);
    const midX = (minX + maxX) / 2, midY = (minY + maxY) / 2;
    for (const node of nodes) {
      node.x = cgClamp(cx + (node.x - midX) * fit, node.r + 14, width - node.r - 14);
      node.y = cgClamp(cy + (node.y - midY) * fit, node.r + 14, height - node.r - 14);
    }
  }
}

/** 文件按扩展名着色，目录按所在的一级目录着色 */
const CG_EXT_HUES = {
  ts: 222, tsx: 222, mts: 222, js: 262, jsx: 262, mjs: 262, cjs: 262, py: 168, yml: 330, yaml: 330, json: 275,
  sh: 312, sql: 238, java: 292, go: 182, rs: 182, md: 197, html: 238, css: 292, xml: 292,
};
function cgFileColor(name) {
  const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : '';
  return cgHueColor(CG_EXT_HUES[ext] != null ? CG_EXT_HUES[ext] : CG_HUES[cgHash(ext) % CG_HUES.length]);
}

/** 文件依赖图的一层：children 是当前目录的直接子项，edges 以子项名表示两端 */
function cgFileModel(data, dir, colorOf) {
  const nodes = data.children.map(c => {
    const isDir = c.kind === 'dir';
    return {
      id: c.kind + ':' + c.name,
      label: c.name,
      // REQ-2026-1706 D2：小标签优先用与符号列表同口径的 symbolCount，旧数据无该字段时回落 nodeCount；
      // 节点半径仍用 nodeCount（下方 r 计算），SVG 布局不变
      sub: isDir ? uiText("{0} 个文件", c.fileCount) : uiText("{0} 个符号", (c.symbolCount ?? c.nodeCount)),
      kind: c.kind,
      hollow: isDir,
      r: isDir ? cgClamp(9 + Math.sqrt(c.fileCount) * 2.4, 10, 26) : cgClamp(5 + Math.sqrt(c.nodeCount), 6, 13),
      color: isDir ? colorOf(dir ? dir + '/' + c.name : c.name) : cgFileColor(c.name),
      colorLabel: isDir ? (dir ? uiText("{0} 下的目录", dir.split('/')[0]) : c.name) : (c.name.includes('.') ? uiText(".{0} 文件", c.name.split('.').pop().toLowerCase()) : uiText('文件')),
      data: c,
    };
  });
  const idOf = key => (key.endsWith('/') ? 'dir:' : 'file:') + key.replace(/\/$/, '');
  return {
    mode: 'files',
    dir,
    nodes,
    edges: data.edges.map(e => ({ source: idOf(e.source), target: idOf(e.target), count: e.count })),
    external: data.external || [],
    hidden: data.hidden || 0,
    totals: data.totals || null,
    truncated: false,
    centerId: null,
  };
}

/** 调用关系图 / 类关系图。mode = call 时上方是调用者，mode = type 时上方是父类型（连线由子类型指向父类型） */
function cgSymbolModel(data, mode) {
  const centerId = data.center.id;
  let frontier = [centerId];
  const up = new Set([centerId]);
  while (frontier.length) {
    frontier = data.edges.filter(e => frontier.includes(e.target)).map(e => e.source).filter(id => !up.has(id) && up.add(id));
  }
  frontier = [centerId];
  const down = new Set([centerId]);
  while (frontier.length) {
    frontier = data.edges.filter(e => frontier.includes(e.source)).map(e => e.target).filter(id => !down.has(id) && down.add(id));
  }
  const nodes = data.nodes.map(n => {
    const isType = CG_TYPE_KINDS.includes(n.kind);
    const isCenter = n.id === centerId;
    let tier = 0;
    if (!isCenter) tier = up.has(n.id) && !down.has(n.id) ? 1 : down.has(n.id) && !up.has(n.id) ? -1 : 0;
    if (mode === 'call') tier = -tier;
    let color = 'var(--pink)';
    if (isCenter) color = 'var(--cyan)';
    else if (mode === 'call') color = tier < 0 ? 'var(--blue)' : tier > 0 ? 'var(--purple)' : 'var(--pink)';
    else if (mode === 'type') color = ['interface', 'type_alias', 'trait', 'protocol', 'union'].includes(n.kind) ? 'var(--purple)' : 'var(--blue)';
    return {
      id: n.id,
      label: n.name,
      sub: (n.outside ? uiText('其它代码库 · ') : '') + cgFileName(n.filePath) + ':' + n.startLine,
      kind: n.kind,
      r: isType ? 13 : cgClamp(7 + (n.endLine - n.startLine) / 30, 8, 15),
      tier,
      color,
      dashed: !!n.outside,
      data: n,
    };
  });
  return {
    mode,
    dir: '',
    nodes,
    edges: data.edges,
    external: [],
    hidden: 0,
    truncated: !!data.truncated,
    centerId,
  };
}

function cgNeighbors(model, id) {
  const out = new Set([id]);
  for (const e of model.edges) {
    if (e.source === id) out.add(e.target);
    if (e.target === id) out.add(e.source);
  }
  return out;
}

/** 图中的边：带箭头，按类型区分线型 */
function cgEdgeStyle(edge) {
  if (edge.kind === 'references') return '2 4';
  if (edge.kind === 'instantiates' || edge.kind === 'implements') return '7 4';
  return null;
}

Views.codeGraph = function (repo) {
  const project = currentProject();
  const projectId = project ? project.id : null;
  const rid = repo.id;
  const topColors = new Map();
  const colorOf = path => {
    const top = path.split('/')[0];
    if (!topColors.has(top)) topColors.set(top, cgColor(topColors.size));
    return topColors.get(top);
  };
  const symbolCache = new Map();

  const bar = h('div', { class: 'cg-bar' });
  const note = h('div', { class: 'cg-note', role: 'status', 'aria-live': 'polite' });
  const svg = cgSvg('svg', { class: 'cg-svg', role: 'group', 'aria-label': uiText('代码图谱') });
  const canvas = h('div', { class: 'cg-canvas' }, svg);
  const side = h('aside', { class: 'cg-side', 'aria-label': uiText('节点详情') });
  const wrap = h('div', { class: 'cg' }, bar, note, h('div', { class: 'cg-body' }, canvas, side));

  let model = null;
  let selected = null;
  let hovered = null;
  /** 用户是否点选过节点：点选后才淡化无关节点 */
  let picked = false;
  let zoom = { k: 1, x: 0, y: 0 };
  let requestId = 0;
  let world = null;

  function run(loader) {
    const id = ++requestId;
    note.innerHTML = '';
    note.append(spinner(), uiText(' 正在读取代码索引…'));
    return loader()
      .then(next => { if (id === requestId) present(next); })
      .catch(e => { if (id === requestId) showError(e); });
  }

  function showFiles(dir) {
    return run(async () => cgFileModel(await API.codeGraphFiles(projectId, rid, dir || ''), dir || '', colorOf));
  }
  function showCalls(nodeId, depth, direction) {
    return run(async () => {
      const m = cgSymbolModel(await API.codeGraphCalls(projectId, rid, nodeId, depth || 1, direction || 'both'), 'call');
      m.depth = depth || 1;
      m.direction = direction || 'both';
      return m;
    });
  }
  function showTypes(nodeId) {
    return run(async () => cgSymbolModel(await API.codeGraphTypes(projectId, rid, nodeId), 'type'));
  }

  function showError(e) {
    const text = e && e.message ? e.message : String(e);
    // REQ-2026-1703：未建立/建立中/组件不可用不再原样展示技术错误，
    // 改由索引状态视图承接（重新读取 state/available 后按状态渲染）
    if (/尚未建立代码索引/.test(text) || /代码图谱引擎.*不可用/.test(text)) { boot(); return; }
    model = null;
    // 出错时只显示原因和处理入口，不留下空白的画布和详情栏
    wrap.classList.add('is-error');
    const actions = [];
    // REQ-2026-1489（设计 §3.2.5 D2 定稿 / §5.4）：「纳入分析」写分析范围（PUT code-index/repos）
    // 属 manager 级（开发者/浏览者隐藏）；图谱浏览本身全角色只读开放
    if (/未纳入代码分析/.test(text)) {
      if (canManageProject(project)) {
        const provider = project && project.sources && project.sources.repo ? project.sources.repo.provider : '';
        actions.push(h('button', {
          class: 'btn primary sm',
          onclick: () => afterIndex(API.setCodeIndexRepos(projectId, [{ provider, repoId: rid, enabled: true }])),
        }, icon('check', 13), uiText('纳入分析并建立索引')));
      }
    }
    bar.innerHTML = '';
    renderBarStatic(uiText('代码图谱'));
    side.innerHTML = '';
    svg.replaceChildren();
    note.innerHTML = '';
    note.append(h('div', { class: 'cg-empty' }, icon('alert', 24), h('div', null, text), h('div', { class: 'cg-empty-actions' }, ...actions)));
  }

  /* ---------- REQ-2026-1703：索引状态驱动渲染 ----------
     进页先读 GET /code-index 的 state/available/progress，按状态渲染：
     empty→「暂未建立代码索引」+「立即建立索引」（developer 可见、浏览者隐藏）；
     syncing→展示进度并自动轮询（复用 afterIndex 轮询），ready 后自动出图无需手动刷新；
     error→后端分类后的友好原因（lastError）+「重新建立索引」；
     available=false→CodeGraph 组件不可用提示与处理建议（unavailableReason）。
     state 未达 ready 不调用图谱查询，避免触发「尚未建立索引」类原始 AdapterError。 */

  let indexTimer = null;    // 索引状态轮询定时器（视图移除即停）
  let stateRequestId = 0;   // 状态读取竞态守卫（与图谱查询的 requestId 相互独立）

  function stopIndexPoll() {
    if (indexTimer) { clearInterval(indexTimer); indexTimer = null; }
  }

  /** 非 ready 状态的统一画布：保留标题栏，隐藏图区与详情栏，中部展示状态与动作 */
  function showStateView(content) {
    model = null;
    wrap.classList.add('is-error');
    bar.innerHTML = '';
    renderBarStatic(uiText('代码图谱'));
    side.innerHTML = '';
    svg.replaceChildren();
    note.innerHTML = '';
    note.append(content);
  }

  function stateBox(iconEl, lines, actions) {
    return h('div', { class: 'cg-empty' }, iconEl,
      h('div', null, ...lines),
      actions && actions.length ? h('div', { class: 'cg-empty-actions' }, ...actions) : null);
  }

  /** 建立索引按钮：developer 级（浏览者隐藏，与后端 POST code-index/sync 门禁一致） */
  function buildIndexBtn(label) {
    if (!canDevelopProject(project)) return null;
    return h('button', { class: 'btn primary sm', onclick: () => afterIndex(API.syncCodeIndex(projectId)) }, icon('hd-sync', 16), label);
  }

  /** 建立中视图：阶段进度（阶段名 + 当前/总数）+ 自动轮询说明 */
  function showSyncingView(progress) {
    const phase = progress && CODE_INDEX_PHASE_LABEL[progress.phase];
    const step = progress && progress.total ? '（' + progress.current + '/' + progress.total + '）' : '';
    showStateView(h('div', { class: 'cg-empty' }, spinner(),
      h('div', null, uiText("正在建立代码索引{0}{1}…", (phase ? '：' + phase : ''), step)),
      h('div', { class: 'dim' }, uiText('代码库较大时需要一两分钟，完成后将自动展示图谱，无需手动刷新。'))));
  }

  /** CodeGraph 组件不可用：原因（unavailableReason）+ 处理建议；不提供建立入口 */
  function showUnavailableView(st) {
    showStateView(stateBox(icon('alert', 24), [
      uiText('CodeGraph 组件不可用，暂时无法建立或查看代码图谱。'),
      h('div', { class: 'dim' }, codeGraphUnavailableReason(st.unavailableReason)),
      h('div', { class: 'dim' }, uiText('组件恢复后，重新进入本页即可。')),
    ], []));
  }

  /** 按索引状态渲染入口视图：ready 直接出图，syncing 展示进度并轮询，其余给状态与动作 */
  function renderIndexState(st) {
    if (st.available === false) { stopIndexPoll(); showUnavailableView(st); return; }
    if (st.state === 'ready') { stopIndexPoll(); showFiles(''); return; }
    if (st.state === 'syncing') { showSyncingView(st.progress); pollIndexState(); return; }
    if (st.state === 'error') {
      // lastError 由后端分类脱敏后落库，这里直接展示分类文案，不再拼接原始错误
      showStateView(stateBox(icon('alert', 24), [
        uiText("代码索引建立失败：{0}", (st.lastError || uiText('未知原因'))),
        h('div', { class: 'dim' }, uiText('已导入的代码库与既有索引不受影响，可重新建立索引。')),
      ], [buildIndexBtn(uiText('重新建立索引'))].filter(Boolean)));
      return;
    }
    // empty：尚未建立
    const canDevelop = canDevelopProject(project);
    showStateView(stateBox(icon('hd-graph', 24), [
      uiText('暂未建立代码索引'),
      h('div', { class: 'dim' }, canDevelop
        ? uiText('建立索引后即可查看文件依赖、调用关系与类关系图谱。')
        : uiText('建立索引需要开发者及以上权限，请联系项目开发者或负责人建立后查看。')),
    ], [buildIndexBtn(uiText('立即建立索引'))].filter(Boolean)));
  }

  /** 建立/更新索引后轮询状态（进页 syncing 态复用同一轮询）：ready 自动出图，失败展示分类原因 */
  function afterIndex(promise) {
    stopIndexPoll();
    showSyncingView(null);
    promise.catch(e => { toast(uiText("操作失败：{0}", e.message), 'red'); boot(); });
    pollIndexState();
  }

  function pollIndexState() {
    stopIndexPoll();
    let tries = 0;
    indexTimer = setInterval(async () => {
      // 视图切换守卫：标签页移除后停止轮询，不再渲染（与代码分析面板 host.isConnected 同口径）
      if (!wrap.isConnected) { stopIndexPoll(); return; }
      tries++;
      let st = null;
      try { st = await API.getCodeIndex(projectId); } catch (e) { /* 下一轮再试 */ }
      if (!wrap.isConnected) { stopIndexPoll(); return; }
      if (st && st.state !== 'syncing') {
        stopIndexPoll();
        if (st.available !== false && st.state === 'ready') { toast(uiText('代码索引已就绪'), 'green'); showFiles(''); }
        else renderIndexState(st);
        return;
      }
      if (st) showSyncingView(st.progress);
      if (tries > 100) {
        stopIndexPoll();
        toast(uiText('建立索引耗时较长，稍后可在「代码分析」中查看进度'), 'amber');
      }
    }, 3000);
    // REQ-2026-1747（FE-3，design §8.2 迁移清单 3）：disposer 兜底——切换即停（不等下一拍）；
    // 既有 isConnected 自清理保留，disposer 幂等（Set 去重同一 stopIndexPoll 引用）。typeof 守卫隔离 vm 单测。
    if (typeof registerViewTeardown === 'function') registerViewTeardown(wrap, stopIndexPoll);
  }

  /** 进页入口：先读索引状态，ready 才调用图谱查询（未建立/建立中不弹原始技术错误） */
  async function boot() {
    const id = ++stateRequestId;
    stopIndexPoll();
    note.innerHTML = '';
    note.append(spinner(), uiText(' 正在读取代码索引状态…'));
    let st = null;
    try {
      st = await API.getCodeIndex(projectId);
    } catch (e) {
      if (id !== stateRequestId || !wrap.isConnected) return;
      showStateView(stateBox(icon('alert', 24),
        [uiText("代码索引状态加载失败：{0}", e.message)],
        [h('button', { class: 'btn sm', onclick: () => boot() }, icon('hd-refresh', 16), uiText('重试'))]));
      return;
    }
    if (id !== stateRequestId || !wrap.isConnected) return;
    renderIndexState(st);
  }

  function present(next) {
    model = next;
    wrap.classList.remove('is-error');
    selected = next.centerId ? next.nodes.find(n => n.id === next.centerId) : null;
    hovered = null;
    picked = false;
    zoom = { k: 1, x: 0, y: 0 };
    renderBar();
    draw();
    renderSide();
    renderNote();
  }

  /* ---------- 顶部工具栏 ---------- */

  function renderBarStatic(title) {
    bar.append(h('span', { class: 'cg-title' }, title));
  }

  function renderBar() {
    bar.innerHTML = '';
    const m = model;
    const left = h('div', { class: 'cg-crumb' });
    if (m.mode === 'files') {
      left.append(h('span', { class: 'cg-title' }, uiText('文件依赖图')));
      const parts = m.dir ? m.dir.split('/') : [];
      left.append(crumbLink(uiText('全部文件'), () => showFiles('')));
      parts.forEach((part, i) => {
        left.append(h('span', { class: 'dim' }, '/'), crumbLink(part, () => showFiles(parts.slice(0, i + 1).join('/'))));
      });
    } else {
      left.append(crumbLink(uiText('文件依赖图'), () => showFiles('')), h('span', { class: 'dim' }, '/'),
        h('span', { class: 'cg-title' }, m.mode === 'call' ? uiText('调用关系') : uiText('类关系')),
        h('span', { class: 'dim' }, '·'), h('span', { class: 'mono' }, m.nodes.find(n => n.id === m.centerId).label));
    }
    const right = h('div', { class: 'cg-controls' });
    if (m.mode === 'call') {
      const depthSel = select({
        options: [{ value: '1', label: uiText('展开 1 层') }, { value: '2', label: uiText('展开 2 层') }, { value: '3', label: uiText('展开 3 层') }],
        value: String(m.depth || 1),
        onChange: v => showCalls(m.centerId, Number(v), m.direction || 'both'),
      });
      depthSel.setAttribute('aria-label', uiText('调用关系展开的层数'));
      const directionSel = select({
        options: [{ value: 'both', label: uiText('调用者与被调用者') }, { value: 'callers', label: uiText('只看调用它的') }, { value: 'callees', label: uiText('只看它调用的') }],
        value: m.direction || 'both',
        onChange: v => showCalls(m.centerId, m.depth || 1, v),
      });
      directionSel.setAttribute('aria-label', uiText('调用关系显示的方向'));
      right.append(depthSel, directionSel);
    }
    right.append(
      h('button', { class: 'btn sm ghost', onclick: () => zoomAtCenter(1 / 1.25) }, icon('hd-zoom-out', 16), uiText('缩小')),
      h('button', { class: 'btn sm ghost', onclick: () => zoomAtCenter(1.25) }, icon('hd-zoom-in', 16), uiText('放大')),
      h('button', { class: 'btn sm ghost', onclick: resetZoom }, icon('hd-reset', 16), uiText('复位视图')));
    bar.append(left, h('div', { class: 'spacer' }), searchBox(), right);
  }

  /** 面包屑中的可点击路径段：用按钮保证键盘可达 */
  function crumbLink(text, fn) {
    return h('button', { class: 'cg-link', type: 'button', title: text, onclick: fn }, cgShort(text, 24));
  }

  let searchTimer = null;
  function searchBox() {
    const inputEl = input({ placeholder: uiText('搜索符号，如 queueHead') });
    inputEl.classList.add('cg-search');
    inputEl.setAttribute('aria-label', uiText('搜索本代码库中的函数、类等符号'));
    inputEl.setAttribute('name', 'code-graph-search');
    inputEl.setAttribute('autocomplete', 'off');
    inputEl.style.paddingLeft = '32px'; // ICON-01（I144）：符号搜索框内放大镜
    const list = h('div', { class: 'cg-search-list' });
    const box = h('div', { class: 'cg-searchbox', style: 'position:relative' },
      h('span', { style: 'position:absolute;left:10px;top:17px;transform:translateY(-50%);display:inline-flex;line-height:0;color:var(--ink-3);pointer-events:none;z-index:1' }, icon('hd-search', 16)),
      inputEl, list);
    inputEl.addEventListener('input', () => {
      clearTimeout(searchTimer);
      const q = inputEl.value.trim();
      list.replaceChildren();
      if (q.length < 2) return;
      searchTimer = setTimeout(async () => {
        let items = [];
        try { items = (await API.codeGraphSearch(projectId, rid, q)).items || []; } catch (e) { items = []; }
        if (inputEl.value.trim() !== q) return;
        items.slice(0, 8).forEach(s => {
          list.append(h('button', {
            class: 'cg-search-item', type: 'button',
            onclick: () => { inputEl.value = ''; list.replaceChildren(); openSymbol(s); },
          },
          h('span', { class: 'bdg t-gray' }, cgKindLabel(s.kind)),
          h('span', { class: 'mono cg-search-name' }, s.name),
          h('span', { class: 'dim' }, cgFileName(s.filePath))));
        });
        if (!items.length) list.append(h('div', { class: 'cg-search-empty' }, uiText('没有找到同名符号')));
      }, 300);
    });
    return box;
  }

  function openSymbol(sym) {
    if (CG_TYPE_KINDS.includes(sym.kind)) return showTypes(sym.id);
    return showCalls(sym.id, 1, 'both');
  }

  /* ---------- 绘图 ---------- */

  function applyZoom() {
    if (world) world.setAttribute('transform', 'translate(' + zoom.x + ' ' + zoom.y + ') scale(' + zoom.k + ')');
  }
  function resetZoom() { zoom = { k: 1, x: 0, y: 0 }; applyZoom(); }
  /** 缩放到 next 倍，并保持画布上的 (px, py) 这一点不动 */
  function zoomAt(px, py, next) {
    if (next === zoom.k) return;
    zoom.x = px - (px - zoom.x) * (next / zoom.k);
    zoom.y = py - (py - zoom.y) * (next / zoom.k);
    zoom.k = next;
    applyZoom();
  }
  /** 以画布中心为基准缩放（按钮入口，供不便使用滚轮的场景） */
  function zoomAtCenter(factor) {
    zoomAt((canvas.clientWidth || 960) / 2, (canvas.clientHeight || 600) / 2, cgClamp(zoom.k * factor, 0.4, 3));
  }

  function draw() {
    const W = canvas.clientWidth || 960, H = canvas.clientHeight || 600;
    const m = model;
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.replaceChildren();
    const defs = cgSvg('defs');
    for (const [id, color] of [['cg-arrow', 'var(--ink3)'], ['cg-arrow-on', 'var(--cyan)']]) {
      const marker = cgSvg('marker', {
        id, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 8, markerHeight: 8,
        orient: 'auto', markerUnits: 'userSpaceOnUse',
      });
      marker.append(cgSvg('path', { d: 'M0 0 L10 5 L0 10 z', fill: color }));
      defs.append(marker);
    }
    world = cgSvg('g', { class: 'cg-world' });
    applyZoom();
    const edgesG = cgSvg('g');
    const nodesG = cgSvg('g');
    world.append(edgesG, nodesG);
    svg.append(defs, world);

    const degree = new Map();
    for (const e of m.edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }
    cgForce(m.nodes, m.edges, W, H);

    for (const e of m.edges) {
      e.el = cgSvg('line', { class: 'cg-edge', 'marker-end': 'url(#cg-arrow)' });
      const dash = cgEdgeStyle(e);
      if (dash) e.el.setAttribute('stroke-dasharray', dash);
      if (e.count) e.el.setAttribute('stroke-width', String(1 + Math.min(5, Math.log2(e.count + 1))));
      const title = cgSvg('title');
      title.textContent = e.kind ? CG_EDGE_LABEL[e.kind] || e.kind : (e.count ? uiText("{0} 处依赖", e.count) : uiText('依赖'));
      e.el.append(title);
      edgesG.append(e.el);
    }
    const labeledAll = m.nodes.length <= CG_LABEL_LIMIT;
    for (const node of m.nodes) {
      node.degree = degree.get(node.id) || 0;
      const g = cgSvg('g', {
        class: 'cg-node', tabindex: '0', role: 'button',
        'aria-label': (node.kind === 'dir' ? uiText('目录 ') : node.kind === 'file' ? uiText('文件 ') : cgKindLabel(node.kind) + ' ') + node.label + '，' + node.sub,
      });
      const ring = cgSvg('circle', { class: 'cg-ring', r: node.r + 7 });
      // 目录画成空心圆，文件和符号画成实心圆
      const dot = cgSvg('circle', { class: 'cg-dot', r: node.r, fill: node.color });
      if (node.hollow) {
        dot.setAttribute('fill-opacity', '0.18');
        dot.style.stroke = node.color;
        dot.style.strokeWidth = '2.5px';
      }
      if (node.dashed) { dot.style.stroke = 'var(--ink2)'; dot.style.strokeDasharray = '4 3'; }
      const label = cgSvg('text', { class: 'cg-label', y: node.r + 14, 'text-anchor': 'middle' });
      label.textContent = cgShort(node.label, 26);
      g.append(ring, dot, label);
      if (labeledAll || node.degree >= 2 || node.id === m.centerId) g.classList.add('is-labeled');
      bindNode(g, node);
      node.el = g;
      nodesG.append(g);
    }
    positionAll();
    highlight();
    reveal();
  }

  /** 入场动画：节点从起始位置滑到布局位置；系统设置了「减少动态效果」时直接呈现 */
  function reveal() {
    const reduce = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const m = model;
    if (reduce || !m) { positionAll(); return; }
    const started = performance.now();
    const duration = 420;
    const frame = now => {
      if (model !== m) return;
      const t = Math.min(1, (now - started) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      for (const node of m.nodes) {
        node.x = node.sx + (node.tx - node.sx) * eased;
        node.y = node.sy + (node.ty - node.sy) * eased;
      }
      positionAll();
      if (t < 1) requestAnimationFrame(frame);
    };
    for (const node of m.nodes) { node.tx = node.x; node.ty = node.y; }
    requestAnimationFrame(frame);
  }

  function positionAll() {
    if (!model) return;
    const byId = new Map(model.nodes.map(n => [n.id, n]));
    for (const node of model.nodes) node.el.setAttribute('transform', 'translate(' + node.x + ' ' + node.y + ')');
    for (const e of model.edges) {
      const a = byId.get(e.source), b = byId.get(e.target);
      if (!a || !b) continue;
      const dx = b.x - a.x, dy = b.y - a.y;
      const d = Math.sqrt(dx * dx + dy * dy) || 1;
      const ux = dx / d, uy = dy / d;
      e.el.setAttribute('x1', a.x + ux * a.r); e.el.setAttribute('y1', a.y + uy * a.r);
      e.el.setAttribute('x2', b.x - ux * (b.r + 5)); e.el.setAttribute('y2', b.y - uy * (b.r + 5));
    }
  }

  /** 悬停或点选某节点时，突出它与相邻节点，其余淡化。刚打开关系图时中心节点只用于显示详情，
   *  相邻节点保持常亮，便于先看全貌 */
  function highlight() {
    const focus = hovered || selected;
    if (!model) return;
    const keep = focus && (hovered || picked) ? cgNeighbors(model, focus.id) : null;
    const near = focus ? cgNeighbors(model, focus.id) : null;
    for (const node of model.nodes) {
      node.el.classList.toggle('is-off', !!keep && !keep.has(node.id));
      node.el.classList.toggle('is-selected', !!selected && node.id === selected.id);
      node.el.classList.toggle('is-labeled', model.nodes.length <= CG_LABEL_LIMIT || node.degree >= 2 || (!!near && near.has(node.id)));
    }
    for (const e of model.edges) {
      const on = !!focus && (e.source === focus.id || e.target === focus.id);
      e.el.classList.toggle('is-on', on);
      e.el.classList.toggle('is-off', !!keep && !(keep.has(e.source) && keep.has(e.target)));
      e.el.setAttribute('marker-end', on ? 'url(#cg-arrow-on)' : 'url(#cg-arrow)');
    }
  }

  function bindNode(g, node) {
    g.addEventListener('click', e => { if (!g.dataset.moved) { selected = node; picked = true; afterSelect(); } delete g.dataset.moved; });
    g.addEventListener('dblclick', e => { e.stopPropagation(); activate(node); });
    g.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selected = node; picked = true; afterSelect(); activate(node); }
    });
    g.addEventListener('pointerenter', () => { hovered = node; highlight(); });
    g.addEventListener('pointerleave', () => { if (hovered === node) { hovered = null; highlight(); } });
    // 拖动节点：按住后跟随指针移动，松开后停留在新位置
    g.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      e.stopPropagation();
      const start = { px: e.clientX, py: e.clientY, x: node.x, y: node.y };
      g.setPointerCapture(e.pointerId);
      const move = ev => {
        const k = zoom.k;
        const nx = start.x + (ev.clientX - start.px) / k, ny = start.y + (ev.clientY - start.py) / k;
        if (Math.abs(ev.clientX - start.px) + Math.abs(ev.clientY - start.py) > 3) g.dataset.moved = '1';
        node.x = nx; node.y = ny;
        positionAll();
      };
      const up = () => { g.removeEventListener('pointermove', move); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up); };
      g.addEventListener('pointermove', move);
      g.addEventListener('pointerup', up);
      g.addEventListener('pointercancel', up);
    });
  }

  function afterSelect() {
    highlight();
    renderSide();
  }

  /** 节点的主要动作：目录进入下一层，符号打开对应的关系图 */
  function activate(node) {
    if (node.kind === 'dir') return showFiles(node.data.path);
    if (node.kind === 'file') return loadFileSymbols(node);
    if (CG_TYPE_KINDS.includes(node.kind)) return showTypes(node.id);
    return showCalls(node.id, 1, 'both');
  }

  /* ---------- 平移与缩放 ---------- */
  let pan = null;
  canvas.addEventListener('pointerdown', e => {
    if (e.target.closest('.cg-node')) return;
    pan = { px: e.clientX, py: e.clientY, x: zoom.x, y: zoom.y };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', e => {
    if (!pan) return;
    zoom.x = pan.x + (e.clientX - pan.px);
    zoom.y = pan.y + (e.clientY - pan.py);
    applyZoom();
  });
  const endPan = () => { pan = null; };
  canvas.addEventListener('pointerup', endPan);
  canvas.addEventListener('pointercancel', endPan);
  canvas.addEventListener('wheel', e => {
    if (!model) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    zoomAt(e.clientX - rect.left, e.clientY - rect.top, cgClamp(zoom.k * (e.deltaY < 0 ? 1.12 : 0.89), 0.4, 3));
  }, { passive: false });

  /* ---------- 右侧详情 ---------- */

  function renderNote() {
    const m = model;
    note.innerHTML = '';
    const parts = [uiText("{0} 个节点", m.nodes.length), uiText("{0} 条关系", m.edges.length)];
    if (m.hidden) parts.push(uiText("另有 {0} 个节点未展示", m.hidden));
    if (m.truncated) parts.push(uiText('相邻符号过多，部分已省略'));
    // REQ-2026-1706 D3：totals.files 是递归总数（含子目录、仅已索引代码文件），措辞与真实口径一致
    if (m.mode === 'files' && m.totals) parts.push(uiText("目录内共 {0} 个已索引代码文件（含子目录）", m.totals.files));
    if (m.mode === 'files' && !m.edges.length && m.nodes.length > 1) parts.push(uiText('这些子项之间没有直接的文件依赖，点开目录可以看内部的依赖'));
    const ext = (m.external || []).map(x => uiText("{0} {1} 处", x.target, x.count)).join('，');
    note.append(parts.join('，'));
    if (ext) note.append(h('span', { class: 'dim' }, uiText("；指向当前目录之外的依赖：{0}", ext)));
  }
  function renderSide() {
    side.innerHTML = '';
    const node = selected;
    if (!node || !model) {
      side.append(h('div', { class: 'cg-side-title' }, uiText('节点详情')));
      side.append(h('p', { class: 'hint' }, uiText('点击图中的节点查看详情。双击目录进入下一层，双击函数查看调用关系，双击类查看继承与实现关系。')));
      if (model && model.mode === 'files' && model.external.length) {
        side.append(h('div', { class: 'cg-side-title' }, uiText('指向当前目录之外的依赖')));
        side.append(h('div', { class: 'cg-ext' }, ...model.external.map(x => h('div', null, x.target + ' ', h('span', { class: 'num mono' }, uiText("{0} 处", x.count))))));
      }
      if (model && model.mode === 'files') {
        // 颜色含义：目录对应所在的一级目录，文件对应扩展名
        const seen = new Map();
        model.nodes.forEach(n => { const key = (n.hollow ? 'd' : 'f') + n.color; if (!seen.has(key)) seen.set(key, n); });
        side.append(h('div', { class: 'cg-side-title' }, uiText('颜色含义')));
        side.append(h('div', { class: 'cg-ext' }, ...[...seen.values()].map(n => h('div', { class: 'cg-legend-row' },
          h('i', { class: 'cg-swatch' + (n.hollow ? ' is-hollow' : ''), style: (n.hollow ? 'border-color:' : 'background:') + n.color }),
          n.colorLabel))));
      }
    } else if (node.kind === 'dir') {
      side.append(h('div', { class: 'cg-side-title' }, node.data.path));
      // REQ-2026-1706 D2：目录无符号列表，去掉误导性的「M 个符号」；fileCount 本就是递归口径，补「含子目录」
      side.append(h('div', { class: 'hint' }, uiText("{0} 个文件（含子目录）", node.data.fileCount)));
      side.append(h('button', { class: 'btn primary sm', onclick: () => showFiles(node.data.path) }, icon('arrow', 13), uiText('进入目录')));
    } else if (node.kind === 'file') {
      side.append(h('div', { class: 'cg-side-title mono' }, node.data.path));
      // REQ-2026-1706 D2：计数以实际加载的符号列表条数为准（恒等于列表条数），
      // 初始「正在读取符号…」，由 loadFileSymbols 加载完成后回写定稿文案
      const hint = h('div', { class: 'hint' }, uiText('正在读取符号…'));
      side.append(hint);
      const list = h('div', { class: 'cg-symbols' }, spinner(), uiText(' 正在读取符号…'));
      side.append(h('div', { class: 'cg-side-title' }, uiText('符号')));
      side.append(list);
      loadFileSymbols(node, list, hint);
    } else {
      const s = node.data;
      side.append(h('div', { class: 'cg-side-title' }, h('span', { class: 'bdg t-gray' }, cgKindLabel(s.kind)), ' ', h('span', { class: 'mono' }, s.name)));
      if (s.outside) side.append(h('p', { class: 'hint' }, uiText('该符号不在当前代码库中，来自项目索引里的其它代码库。')));
      if (s.signature) side.append(h('pre', { class: 'cg-sign' }, cgShort(s.signature, 200)));
      if (s.doc) side.append(h('p', { class: 'hint' }, s.doc));
      side.append(h('div', { class: 'cg-loc dim' }, cgFileName(s.filePath) + ':' + s.startLine + (s.endLine > s.startLine ? '-' + s.endLine : '')));
      side.append(h('div', { class: 'cg-side-actions' },
        h('button', { class: 'btn sm', onclick: () => showCalls(node.id, 1, 'both') }, uiText('调用关系')),
        CG_TYPE_KINDS.includes(s.kind) ? h('button', { class: 'btn sm', onclick: () => showTypes(node.id) }, uiText('类关系')) : null,
        h('button', { class: 'btn sm ghost', onclick: () => toggleSource(node) }, uiText('源码'))));
      const src = symbolCache.get('src:' + node.id);
      if (src != null) {
        // REQ-2026-1706 D1：截断时在源码框上方给出诚实提示条（含真实总行数）；未截断不渲染
        if (src.truncated) {
          side.append(h('div', { class: 'cg-trunc', role: 'note' }, src.shownLines > 0
            ? uiText("源码共 {0} 行，此处显示前 {1} 行，其余已省略。完整源码请在代码库中查看。", src.totalLines, src.shownLines)
            : uiText("源码内容过长已截断显示（共 {0} 行）。完整源码请在代码库中查看。", src.totalLines)));
        }
        side.append(h('pre', { class: 'cg-code' }, src.code));
      }
    }
  }

  function loadFileSymbols(node, target, hintEl) {
    const key = 'sym:' + node.data.path;
    // REQ-2026-1706 D2：缓存 {items,total,truncated}；paint 同时回写侧栏 hint——
    // 计数恒等于列表实际条数 items.length，触 150 上限时诚实标注真实总数。
    // target/hintEl 均做存在性守卫（activate 单参调用时二者为 undefined，不再抛 TypeError）
    const paint = r => {
      const items = r.items || [];
      if (hintEl && hintEl.isConnected) {
        hintEl.textContent = r.truncated
          ? uiText("{0} 个符号（共 {1} 个，已省略其余）", items.length, r.total)
          : uiText("{0} 个符号", items.length);
      }
      if (!target || !target.isConnected) return;
      target.innerHTML = '';
      if (!items.length) { target.append(h('span', { class: 'dim' }, uiText('这个文件里没有可展示的符号'))); return; }
      items.forEach(s => {
        target.append(h('button', {
          class: 'cg-symbol', type: 'button',
          onclick: () => openSymbol(s),
          title: uiText("{0} · 第 {1} 行", cgKindLabel(s.kind), s.startLine),
        },
        h('span', { class: 'bdg t-gray' }, cgKindLabel(s.kind)),
        h('span', { class: 'cg-symbol-name' }, s.name),
        h('span', { class: 'dim mono' }, String(s.startLine))));
      });
    };
    if (symbolCache.has(key)) return paint(symbolCache.get(key));
    API.codeGraphSymbols(projectId, rid, node.data.path)
      .then(r => {
        // 旧响应无 total/truncated 时回落：truncated 视为 false，hint 仍恒等于列表条数（渐进兼容）
        const v = { items: r.items || [], total: r.total, truncated: !!r.truncated };
        symbolCache.set(key, v); paint(v);
      })
      .catch(e => {
        if (hintEl && hintEl.isConnected) hintEl.textContent = uiText('符号读取失败');
        if (target && target.isConnected) { target.innerHTML = ''; target.append(h('span', { style: 'color:var(--red)' }, uiText("读取失败：{0}", e.message))); }
      });
  }

  function toggleSource(node) {
    const key = 'src:' + node.id;
    if (symbolCache.has(key)) symbolCache.delete(key); else symbolCache.set(key, undefined);
    renderSide();
    if (symbolCache.has(key)) {
      API.codeGraphNodeSource(projectId, rid, node.id)
        .then(r => {
          // REQ-2026-1706 D1：缓存整个源码结果对象（含截断元信息），code 缺失沿用既有兜底文案；
          // 旧响应无截断字段时 truncated 视为 false（不渲染提示条，行为同今）
          symbolCache.set(key, {
            code: r.code || uiText('（没有读取到源码）'),
            truncated: !!r.truncated,
            totalLines: r.totalLines || 0,
            shownLines: r.shownLines || 0,
          });
          if (selected === node) renderSide();
        })
        .catch(e => { symbolCache.delete(key); toast(uiText("读取源码失败：{0}", e.message), 'red'); });
    }
  }

  // REQ-2026-1703：进页先读索引状态再决定出图或状态视图（ready 前不调用图谱查询）
  boot();
  return wrap;
};
