/* ============================================================
   视图：需求依赖影响图（REQ-2026-1688）
   设计契约：docs/design/2026-12-21-req-2026-1688-dependency-impact-graph.md §4
   （design Result 01MAAD7VKRHWR2H868JATYFDYC accepted；基线 87acbf76）

   口径与红线（契约 §4/§5）：
   - 只读：图内无任何写控件（解除/忽略/调强度仍只在队列弹框依赖证据弹框，developer 门，零改动）；
     解除条件仅文本标注（edge.release.label，后端单一事实源，FE 不重算 satisfied/blocking）。
   - 分层按需（D-F）：首屏仅概览层 1 请求；点击节点才拉邻域（缓存命中零请求）；
     Esc/「返回概览」零请求；「立即刷新」重拉概览并清邻域缓存。零新增定时器（R4）。
   - 双模式：图模式（概览节点卡片 + 邻域 SVG）/ 列表模式（逐字复用 diagImpactSection 数据口径）。
   - 边方向约定（冻结，§4.6）：SVG 箭头 = 依赖等待方向（依赖方 → 前置，GraphEdgeDto.from → to）；
     最长链 bar 按阻塞传播方向（前置 → … → 依赖方），两处方向各自标注不混淆。
   - 边样式（§4.6 按组内最强状态，优先级冻结）：含未满足强边=实线琥珀（目标删除/死局红）；
     仅弱边=虚线 '2 4' 青色（不阻塞，weakReasons 展示）；全已满足（含 released/cancelled）=灰实线
     （target-done 可绿）。legacy 缺 strength/blocking → 按强边渲染（depIsWeak 回落口径逐字）。
   - 截断诚实：所有 truncated 标志如实渲染 amber 标注（真实总数/已返回数），不虚构完整值。
   - 环路：成员 red 描边 + 「循环」徽标/角标 + DIAG_CYCLE_NOTE 逐字（DTO note 透传）。
   - 串行回退（D7）：dep_status=failed/none/waiting 的活跃 pending 条目单独 amber 标注（waiting = 等待代码索引更新）
     DIAG_SERIAL_NOTE 逐字，不混入边分析。
   - api.js 恒走 BFF：本文件无 mock 数据分支；自测经 fixture BFF（tests/api 先例）。

   依赖（加载序均先于本文件，index.html §4.1 注册于 views-code-graph.js 之后）：
   - api.js：API.depGraphOverview / API.depGraphNeighborhood
   - ui.js：h / icon / badge / spinner / modal / toast
   - data.js：DB / currentProject
   - views-requirements.js：reqDetailPath（深链只读导航，经 diagCodeLink）
   - views-queue.js：DEP_REASON_LABEL / depIsWeak / depWeakReasonText / diagQueueStatusBadge /
     diagPrereqStatusBadge / diagCodeLink / diagToggleSet（顶层全局，直接复用）
   - views-code-graph.js：cgSvg / cgHash / cgClamp / cgForce / cgShort（SVG 手绘范式）
   ============================================================ */

/* 概览图模式节点卡片上限（契约 §4.5：Top N ≤50，来自 impact.prerequisites，零额外请求）。
   后端已按 DIAG_MAX_PREREQ_RETURN=50 截断，此处仅防御性兜底，不虚构总数。 */
const DG_OVERVIEW_CARD_LIMIT = 50;
/* 最长链 bar 展示上限（后端 DIAG_MAX_PATH_LEN=16 已截断，超限保留链头；FE 防御性兜底） */
const DG_CHAIN_NODE_LIMIT = 16;
/* 环成员 chip 展示上限（后端 DEP_GRAPH_MAX_CYCLE_MEMBERS=200；FE 防御性兜底） */
const DG_CYCLE_CHIP_LIMIT = 200;
/* 邻域防御性兜底上限（后端 DEP_GRAPH_MAX_NEIGHBORHOOD_* 已截断：50/50/200） */
const DG_NB_PREREQ_LIMIT = 50;
const DG_NB_DEPENDENT_LIMIT = 50;
const DG_NB_EDGE_LIMIT = 200;

/* 串行回退注记（逐字同后端 DIAG_SERIAL_NOTE，queue-diagnostics.ts:42；D7 单独标注不混入边分析） */
const DG_SERIAL_NOTE = uiText('受队内全部前序未完成条目影响');
/* 图例固定文案（契约 §4.6 冻结）：SVG 箭头 = 依赖等待方向 */
const DG_ARROW_LEGEND = uiText('箭头方向：依赖方 → 前置（A → B 表示 A 等待 B 完成）');
/* 进行中需求状态（depUnsatisfiable 同口径，views-queue.js:89-95）：用于死局红边判定 */
const DG_IN_PROGRESS_REQ_STATUSES = ['sent', 'designing', 'dev', 'test', 'deploy'];

/** 边是否已解除（satisfied / released / 目标取消）——§4.6 样式表第三组口径 */
function dgEdgeResolved(e) {
  return e.satisfied === true || e.state === 'released' || e.targetCancelled === true;
}

/** 边目标是否死局/已删除（红边判定）：目标节点 deleted，或不在队列且需求非进行中。
 *  消费邻域节点元信息（inQueue/reqStatus），不重算后端调度判定。 */
function dgTargetDead(e, nodeById) {
  if (e.to && e.to.code === '（已删除）') return true;
  const entry = nodeById.get(e.toRequirementId);
  // 兼容布局节点包装（dgBuildSvg 的 {ref,…}）与裸节点引用两种 Map 值
  const ref = entry ? (entry.ref || entry) : null;
  if (!ref) return false;
  if (ref.deleted) return true;
  return !ref.inQueue && !DG_IN_PROGRESS_REQ_STATUSES.includes(ref.reqStatus);
}

/** 组内最强状态边样式（§4.6 冻结优先级）：同一节点对的平行边按组着色。
 *  返回 {stroke,width,dash,marker}；marker 键用于 SVG defs 同色箭头。 */
function dgGroupVisual(groupEdges, nodeById) {
  const strong = groupEdges.filter(e => !dgEdgeResolved(e) && !depIsWeak(e));
  if (strong.length) {
    const dead = strong.some(e => dgTargetDead(e, nodeById));
    return dead
      ? { stroke: 'var(--red)', width: 1.8, dash: null, marker: 'red' }
      : { stroke: 'var(--amber)', width: 1.8, dash: null, marker: 'amber' };
  }
  const weak = groupEdges.filter(e => !dgEdgeResolved(e) && depIsWeak(e));
  if (weak.length) {
    // 弱关联：虚线 '2 4'（cgEdgeStyle references 先例）+ 箭头，青色，不阻塞派发
    return { stroke: 'var(--cyan)', width: 1.4, dash: '2 4', marker: 'cyan' };
  }
  // 全已满足（含 released/cancelled）：灰实线；全部 target-done（satisfied）可绿
  const allDone = groupEdges.length > 0 && groupEdges.every(e => e.satisfied === true);
  return allDone
    ? { stroke: 'var(--green)', width: 1.4, dash: null, marker: 'green' }
    : { stroke: 'var(--ink2)', width: 1.4, dash: null, marker: 'gray' };
}

/** 边强度徽标（只读标注）：强依赖 / 弱关联 / 未分级旧边（legacy） */
  function dgStrengthBadge(e) {
    if (depIsWeak(e)) return badge(uiText('弱关联'), 'gray');
    // 契约 §3.4：strength='legacy' 为未分级旧边（BE 读时解析单一口径）；null 防御性回落同口径
    if (e.strength == null || e.strength === 'legacy') return badge(uiText('未分级旧边'), 'amber');
    return badge(uiText('强依赖'), 'cyan');
  }

/** 节点队列状态中文（diagQueueStatusBadge :1446 同映射，SVG 文本用） */
function dgStatusLabel(node) {
  if (node.deleted) return uiText('目标已删除');
  if (!node.inQueue) return uiText('不在队列');
  const map = { pending: uiText('排队中'), sent: uiText('开发中'), failed: uiText('失败'), completed: uiText('已完成'), cancelled: uiText('已取消'), round_done: uiText('本轮完成待确认') };
  return map[node.entryStatus] || String(node.entryStatus || uiText('未知'));
}

/** 节点状态徽标组（邻域头部用）：队列状态 + 循环/串行/删除标注 */
function dgNodeBadges(node) {
  const out = [];
  if (node.deleted) out.push(badge(uiText('目标已删除'), 'gray'));
  else if (node.inQueue) out.push(diagQueueStatusBadge(node.entryStatus));
  else out.push(badge(uiText('不在队列'), 'gray'));
  if (node.inCycle) out.push(badge(uiText('循环'), 'red'));
  if (node.serialFallback) out.push(badge(uiText('串行回退'), 'amber'));
  return out;
}

/** 串行回退注记（amber，逐字 DIAG_SERIAL_NOTE；不混入边分析） */
function dgSerialNote() {
  return h('div', { role: 'note', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, DG_SERIAL_NOTE);
}

/** 截断/状态横幅（amber，role=status aria-live=polite）：诚实展示已返回数与真实总数 */
function dgTruncBanner(text) {
  return h('div', { role: 'status', 'aria-live': 'polite', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, text);
}

/* ============================================================
   唯一全局导出：openDepGraphModal(projectId)
   views-queue.js diagImpactSection head 经 typeof 守卫调用（旧前端无本文件时入口隐藏）。
   viewer 可开（只读）；项目隔离：每次打开新闭包，旧响应被 requestId + host.isConnected 守卫丢弃。
   ============================================================ */
function openDepGraphModal(projectId) {
  const pid = Number(projectId);
  if (!pid) { toast(uiText('请先选择项目'), 'amber'); return; }
  const proj = (DB.projects || []).find(p => p.id === pid);

  // tabindex=-1：仅作程序化焦点锚点（不进 Tab 序）——重渲染兜底焦点落在 host 内，
  // 保证 host 级 keydown（Esc/方向键）在异步加载过渡后依然可达（契约 §4.8 键盘路径不中断）
  const host = h('div', { 'data-dg-host': '1', tabindex: '-1', style: 'display:flex;flex-direction:column;gap:10px;outline:none' });

  /* 弹框实例闭包状态（不持久化；关闭即释放，无定时器/全局监听泄漏） */
  const graphState = {
    status: 'loading',          // loading | ok | error（概览层）
    overview: null,             // DependencyGraphOverviewDto
    error: null,                // { message, status, kind }
    mode: 'graph',              // graph | list（双模式，刷新保持）
    showAll: false,             // 列表模式 Top5 ↔ 查看全部（diagState.showAll 同范式）
    openPrereqs: new Set(),     // 列表模式已展开受影响清单的前置 requirementId
    focusId: null,              // 邻域焦点 requirementId；null = 概览层
    nbStatus: 'idle',           // idle | loading | ok | error（邻域层）
    nbError: null,              // { message, status }
    neighborhood: null,         // DependencyGraphNeighborhoodDto
    selectedEdgeId: null,       // 侧栏选中的边 id（GraphEdgeDto.id；点击边/边行高亮）
    svgNodes: [],               // 当前邻域 SVG 节点几何 [{id,x,y,el}]（方向键最近邻导航用）
    cache: new Map(),           // requirementId → 邻域 DTO（弹框实例级；刷新/关闭清空）
    requestId: 0,               // 竞态守卫：概览/邻域共用自增序号
  };

  /* ---------- 渲染（唯一入口 dgRender；重渲染后按 data-graph-key 恢复焦点，renderDiagSafe 同范式） ---------- */

  function dgRender() {
    if (!host.isConnected) return;
    const active = document.activeElement;
    const activeKey = active && host.contains(active) ? active.getAttribute('data-graph-key') : null;
    host.innerHTML = '';
    graphState.svgNodes = [];
    if (graphState.status === 'loading') {
      host.append(h('div', { role: 'status', 'aria-live': 'polite', class: 'dim', style: 'font-size:12.5px;padding:14px 0' },
        spinner(), uiText(' 加载依赖影响图…')));
    } else if (graphState.status === 'error') {
      host.append(dgErrorBlock());
    } else if (graphState.focusId != null) {
      host.append(dgNeighborhoodView());
    } else {
      host.append(dgOverviewView());
    }
    if (activeKey) {
      const el = host.querySelector('[data-graph-key="' + activeKey + '"]');
      // 键仍在（同视图重渲染）→ 原位恢复；键消失（视图切换/加载过渡）→ 兜底锚点，焦点不外泄到 body
      const fallback = host.querySelector('[data-graph-key="back"]') || host.querySelector('[data-dg-group]') || host;
      (el || fallback).focus({ preventScroll: true });
    }
  }

  /** 错误块（契约 §4.9 冻结文案，amber role=status；不 toast 轰炸、不入队列 lastError） */
  function dgErrorBlock() {
    const e = graphState.error || { message: uiText('未知错误'), status: 0 };
    let text;
    if (e.kind === 'schema') text = uiText('影响图响应缺少必需字段（可能为旧版后端）');
    else if (e.status === 401) text = uiText('登录已过期，请重新登录后查看依赖影响图');
    else if (e.status === 403) text = uiText('无权限查看依赖影响图');
    else text = uiText("影响图加载失败：{0}（不影响队列展示，可点击「立即刷新」重试）", e.message);
    const box = h('div', { style: 'display:flex;flex-direction:column;gap:8px;padding:14px 0' });
    box.append(h('div', { role: 'status', 'aria-live': 'polite', style: 'color:var(--amber);font-size:13px;line-height:1.6' }, text));
    box.append(h('button', {
      class: 'btn sm', 'data-graph-key': 'retry',
      onclick: () => dgLoadOverview(),
    }, icon('hd-refresh', 13), uiText('重试')));
    return box;
  }

  /** 空态块（契约 §4.9 逐字文案） */
  function dgEmptyBlock(text) {
    return h('div', { role: 'status', 'aria-live': 'polite', style: 'font-size:12.5px;color:var(--ink2);padding:10px 0;line-height:1.6' }, text);
  }

  /* ---------- 概览层 ---------- */

  function dgOverviewView() {
    const d = graphState.overview;
    const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:10px' });
    // 空队列显式空态（§4.9）：不渲染残缺图
    if (!d.counts.activeEntries) {
      wrap.append(dgEmptyBlock(uiText('队列无活跃条目，暂无依赖影响数据')));
      return wrap;
    }
    wrap.append(dgOverviewCards(d.counts));
    // 双模式切换（aria-pressed；刷新保持模式）
    wrap.append(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
      h('button', {
        class: 'btn sm ' + (graphState.mode === 'graph' ? 'primary' : 'ghost'),
        'data-graph-key': 'mode-graph', 'data-dg-group': 'mode', 'aria-pressed': graphState.mode === 'graph' ? 'true' : 'false',
        onclick: () => { graphState.mode = 'graph'; dgRender(); },
      }, icon('hd-graph', 13), uiText('图模式')),
      h('button', {
        class: 'btn sm ' + (graphState.mode === 'list' ? 'primary' : 'ghost'),
        'data-graph-key': 'mode-list', 'data-dg-group': 'mode', 'aria-pressed': graphState.mode === 'list' ? 'true' : 'false',
        onclick: () => { graphState.mode = 'list'; dgRender(); },
      }, icon('hd-queue', 13), uiText('列表模式')),
      h('span', { class: 'hint', style: 'margin-left:4px' },
        graphState.mode === 'graph' ? uiText('点击节点卡片展开邻域（前置 ↑ · 焦点 · 依赖方 ↓）') : uiText('口径与队列弹框「前置影响」诊断区一致'))));
    if (d.truncated) {
      wrap.append(dgTruncBanner(uiText('部分数据已达计算上限，以下各区按截断口径如实标注（不虚构完整值）')));
    }
    wrap.append(dgChainBar(d.longestPath));
    wrap.append(dgCycleChips(d.cycles));
    wrap.append(graphState.mode === 'graph' ? dgGraphOverview(d.impact) : dgListSection(d.impact));
    return wrap;
  }

  /** 概览计数卡（flex-wrap 窄屏自适应；serialFallbackCount>0 附 DIAG_SERIAL_NOTE 逐字注记） */
  function dgOverviewCards(c) {
    const cards = [
      { label: uiText('活跃条目'), value: c.activeEntries },
      { label: uiText('等待依赖（排队中）'), value: c.pendingCount },
      { label: uiText('图节点（需求去重）'), value: c.graphNodeCount },
      { label: uiText('未满足强边'), value: c.unsatisfiedBlockingEdges },
      { label: uiText('弱关联边'), value: c.weakDisplayEdges },
      { label: uiText('已满足边'), value: c.satisfiedDisplayEdges },
      { label: uiText('前置候选'), value: c.totalPrerequisites },
      { label: uiText('循环分量'), value: c.cycleComponents, sub: uiText("成员 {0} 个", c.cycleMembers), tone: c.cycleComponents > 0 ? 'var(--red)' : null },
      { label: uiText('串行回退'), value: c.serialFallbackCount, tone: c.serialFallbackCount > 0 ? 'var(--amber)' : null },
      { label: uiText('弱关联计数'), value: c.weakAssociationCount },
    ];
    const wrap = h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px' });
    cards.forEach(card => {
      wrap.append(h('div', {
        style: 'flex:1 1 104px;min-width:104px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg1)',
      },
        h('div', { class: 'num', style: 'font-size:18px;font-weight:700;color:' + (card.tone || 'var(--ink)') }, String(card.value ?? 0)),
        h('div', { style: 'font-size:11.5px;color:var(--ink2);margin-top:2px' }, card.label),
        card.sub ? h('div', { style: 'font-size:11px;color:var(--ink3)' }, card.sub) : null));
    });
    if (c.serialFallbackCount > 0) wrap.append(h('div', { style: 'flex-basis:100%' }, dgSerialNote()));
    return wrap;
  }

  /** 最长阻塞链 bar（阻塞传播方向：前置 → … → 依赖方，与 diagImpactedList path 同向）：
   *  codes ' → ' mono dim；节点 chip 可点击/键盘展开邻域；截断尾部 ' …（共 N 节点）'
   *  （后端超限保留链头，方向与诊断最短链相反，契约 §3.6.1）；cycle → amber cycleNote 逐字。 */
  function dgChainBar(lp) {
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
    sec.append(h('div', { style: 'font-size:12px;color:var(--ink2)' },
      uiText("最长阻塞链（前置 → 依赖方）{0}", (lp.totalLength > 0 ? uiText(" · {0} 节点", lp.totalLength) : ''))));
    if (!lp.nodes || !lp.nodes.length) {
      sec.append(h('div', { class: 'hint' }, uiText('当前无阻塞链路')));
      return sec;
    }
    const row = h('div', { style: 'display:flex;align-items:center;gap:4px;flex-wrap:wrap' });
    lp.nodes.slice(0, DG_CHAIN_NODE_LIMIT).forEach((n, i) => {
      if (i > 0) row.append(h('span', { class: 'dim mono', style: 'font-size:11px' }, '→'));
      row.append(h('span', {
        class: 'mono', role: 'button', tabindex: '0',
        'data-graph-key': 'chain-' + n.requirementId, 'data-dg-group': 'chain',
        'aria-label': uiText("最长阻塞链节点 {0}{1}，回车展开邻域", n.code, (n.inCycle ? uiText('，循环成员') : '')),
        title: (n.title || '') + (n.inCycle ? uiText('（循环成员）') : '') + (n.serialFallback ? uiText('（串行回退）') : ''),
        style: 'cursor:pointer;font-size:11.5px;padding:2px 7px;border-radius:5px;border:1px solid '
          + (n.inCycle ? 'var(--red)' : 'var(--line)') + ';background:var(--bg1);color:'
          + (n.inCycle ? 'var(--red)' : 'var(--ink2)') + (n.serialFallback ? ';box-shadow:inset 0 -2px 0 var(--amber)' : ''),
        onclick: () => dgOpenNeighborhood(n.requirementId),
        onkeydown: e => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); dgOpenNeighborhood(n.requirementId); } },
      }, n.code));
    });
    if (lp.truncated) {
      row.append(h('span', { class: 'dim mono', style: 'font-size:11px' }, uiText("…（共 {0} 节点）", lp.totalLength)));
    }
    sec.append(row);
    if (lp.cycle && lp.cycleNote) {
      sec.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, lp.cycleNote));
    }
    return sec;
  }

  /** 循环分量 chips：成员 red 描边可点击展开邻域；note 逐字（DTO 透传）；截断如实总数 */
  function dgCycleChips(cycles) {
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
    if (!cycles.totalComponents) return sec;
    sec.append(h('div', { style: 'font-size:12px;color:var(--ink2)' },
      uiText("循环依赖（{0} 个分量 / {1} 个需求）", cycles.totalComponents, cycles.totalMembers)));
    if (cycles.note) {
      sec.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, cycles.note));
    }
    let chipBudget = DG_CYCLE_CHIP_LIMIT;
    (cycles.components || []).forEach(comp => {
      const row = h('div', { style: 'display:flex;align-items:center;gap:4px;flex-wrap:wrap' });
      (comp.members || []).forEach((m, i) => {
        if (chipBudget <= 0) return;
        chipBudget -= 1;
        if (i > 0) row.append(h('span', { class: 'dim mono', style: 'font-size:11px' }, '⇄'));
        row.append(h('span', {
          class: 'mono', role: 'button', tabindex: '0',
          'data-graph-key': 'cycle-' + m.requirementId, 'data-dg-group': 'cycle-chips',
          'aria-label': uiText("循环成员 {0}，回车展开邻域", m.code),
          title: m.title || '',
          style: 'cursor:pointer;font-size:11.5px;padding:2px 7px;border-radius:5px;border:1px solid var(--red);background:var(--bg1);color:var(--red)',
          onclick: () => dgOpenNeighborhood(m.requirementId),
          onkeydown: e => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); dgOpenNeighborhood(m.requirementId); } },
        }, m.code));
      });
      sec.append(row);
    });
    if (cycles.truncated) {
      sec.append(dgTruncBanner(uiText("循环分量已达展示上限（真实共 {0} 个分量 / {1} 个需求，未纳入分量不返回）", cycles.totalComponents, cycles.totalMembers)));
    }
    return sec;
  }

  /** 概览图模式：Top N 前置节点卡片（≤50，来自 impact.prerequisites，零额外请求）；
   *  点击/Enter/Space 展开邻域。空 → 逐字空态。 */
  function dgGraphOverview(impact) {
    const prereqs = impact.prerequisites || [];
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    if (!prereqs.length) {
      sec.append(dgEmptyBlock(uiText('当前无未满足的前置依赖，暂无影响分析数据')));
      return sec;
    }
    if (impact.truncated) {
      sec.append(dgTruncBanner(uiText("已达计算上限，仅显示前 {0} 个前置需求（候选共 {1} 个，已扫描 {2} 个）", prereqs.length, (impact.totalPrerequisites ?? 0), (impact.scannedPrerequisites ?? 0))));
    }
    const grid = h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px' });
    prereqs.slice(0, DG_OVERVIEW_CARD_LIMIT).forEach(p => {
      const cycleBadge = p.cycle ? badge(uiText('循环'), 'red') : null;
      if (cycleBadge) cycleBadge.title = p.cycleNote || '';
      grid.append(h('div', {
        role: 'button', tabindex: '0',
        'data-graph-key': 'node-' + p.requirementId, 'data-dg-group': 'overview-nodes',
        'aria-label': uiText("需求 {0} {1}，{2}，影响 {3} 个需求{4}，回车展开邻域", p.code, (p.title || ''), dgStatusLabel(p), p.impactedCount, (p.cycle ? uiText('，循环成员') : '')),
        'aria-expanded': 'false',
        title: uiText('点击展开邻域（前置 ↑ · 焦点 · 依赖方 ↓）'),
        style: 'flex:1 1 220px;max-width:340px;min-width:200px;cursor:pointer;padding:8px 10px;border:1px solid '
          + (p.cycle ? 'var(--red)' : 'var(--line)') + ';border-radius:8px;background:var(--bg1);display:flex;flex-direction:column;gap:4px',
        onclick: () => dgOpenNeighborhood(p.requirementId),
        onkeydown: e => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); dgOpenNeighborhood(p.requirementId); } },
      },
        h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'font-size:12px;font-weight:600' }, p.code),
          diagPrereqStatusBadge(p),
          cycleBadge),
        h('div', { style: 'font-size:12px;color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: p.title || '' }, p.title || '—'),
        h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:11.5px;color:var(--ink2)' },
          h('span', null, uiText("影响 {0} 个需求", p.impactedCount)),
          p.readyAfterCount > 0 ? badge(uiText("完成后即可派发 {0}", p.readyAfterCount), 'green') : null,
          p.impactedTruncated ? badge(uiText('截断'), 'amber') : null)));
    });
    sec.append(grid);
    return sec;
  }

  /* ---------- 列表模式（逐字复用 diagImpactSection 口径，views-queue.js:1850-1927；
       状态独立于队列弹框 diagState，互不影响；行排序 = 服务端排序，FE 不重排） ---------- */

  function dgListSection(impact) {
    const prereqs = impact.prerequisites || [];
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      h('span', { style: 'font-size:12px;color:var(--ink2)' }, graphState.showAll ? uiText('前置影响 · 全部') : uiText('前置影响 · Top5')));
    if (prereqs.length > 5) {
      head.append(h('button', {
        class: 'btn sm ghost', 'data-graph-key': 'impact-showall',
        onclick: () => { graphState.showAll = !graphState.showAll; dgRender(); },
      }, graphState.showAll ? uiText('收起') : uiText("查看全部（{0}）", prereqs.length)));
    }
    sec.append(head);
    if (impact.truncated) {
      sec.append(h('div', { role: 'status', 'aria-live': 'polite', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText("已达计算上限，仅显示前 {0} 个前置需求（候选共 {1} 个，已扫描 {2} 个）", prereqs.length, (impact.totalPrerequisites ?? 0), (impact.scannedPrerequisites ?? 0))));
    }
    if (!prereqs.length) {
      sec.append(h('div', { style: 'font-size:12px;color:var(--ink2)' }, uiText('当前无未满足的前置依赖，暂无影响分析数据')));
      return sec;
    }
    // 两口径图例（逐字同诊断区 D6）
    sec.append(h('div', { style: 'font-size:11.5px;color:var(--ink2);line-height:1.6' },
      uiText('口径：「受影响」=沿未满足依赖传递可达（按需求去重）；「完成后即可派发」=该前置是其唯一未满足依赖，完成后即可自动派发')));
    const shown = graphState.showAll ? prereqs : prereqs.slice(0, 5);
    shown.forEach(p => {
      const open = graphState.openPrereqs.has(p.requirementId);
      const key = 'prereq-' + p.requirementId;
      const toggle = () => { diagToggleSet(graphState.openPrereqs, p.requirementId); dgRender(); };
      const cycleBadge = p.cycle ? badge(uiText('循环'), 'red') : null;
      if (cycleBadge) cycleBadge.title = p.cycleNote || '';
      // 列表→图桥接（§4.7 additive）：切图模式并展开该前置邻域；stopPropagation 防触发行展开
      const graphBtn = h('button', {
        class: 'btn sm ghost', 'data-graph-key': 'prereq-graph-' + p.requirementId,
        title: uiText('切换到图模式并展开该前置邻域'),
        onclick: ev => { ev.stopPropagation(); graphState.mode = 'graph'; dgOpenNeighborhood(p.requirementId); },
        onkeydown: ev => {
          if (!ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) {
            ev.preventDefault(); ev.stopPropagation();
            graphState.mode = 'graph'; dgOpenNeighborhood(p.requirementId);
          }
        },
      }, uiText('在图中查看'));
      sec.append(h('div', {
        role: 'button', tabindex: '0', 'data-graph-key': key, 'data-dg-group': 'list-rows',
        'aria-expanded': open ? 'true' : 'false',
        title: uiText('点击展开受影响需求列表与依赖链路'),
        style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)',
        onclick: toggle,
        onkeydown: e => { if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); toggle(); } },
      },
        h('span', { class: 'mono', style: 'font-size:12px;font-weight:600;flex:none' }, p.code),
        h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px', title: p.title || '' }, p.title || '—'),
        diagPrereqStatusBadge(p),
        h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText("影响 {0} 个需求", p.impactedCount)),
        p.readyAfterCount > 0 ? badge(uiText("完成后即可派发 {0}", p.readyAfterCount), 'green') : null,
        cycleBadge,
        p.impactedTruncated ? badge(uiText('截断'), 'amber') : null,
        graphBtn));
      if (open) sec.append(dgImpactedList(p));
    });
    return sec;
  }

  /** 前置展开区（逐字同 diagImpactedList 规格）：受影响清单 + 最短依赖链路 */
  function dgImpactedList(p) {
    const region = h('div', {
      role: 'region', 'aria-label': uiText("受 {0} 影响的需求", p.code),
      style: 'display:flex;flex-direction:column;gap:6px;padding:6px 10px;margin-left:14px;border-left:2px solid var(--line)',
    });
    if (p.cycle) {
      region.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText('存在循环依赖，影响计算按去重口径截断')));
    }
    (p.impacted || []).forEach(it => {
      region.append(h('div', { style: 'display:flex;flex-direction:column;gap:2px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
          diagCodeLink(it.code, pid),
          h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: it.title || '' }, it.title || '—'),
          diagQueueStatusBadge(it.queueStatus),
          it.readyAfter
            ? badge(uiText('完成后即可派发'), 'green')
            : h('span', { class: 'bdg t-gray', title: it.direct ? uiText('直接依赖该前置，但仍有其它未满足依赖或阻塞') : uiText('经中间需求传递受影响') }, uiText('受影响'))),
        h('div', { class: 'dim mono', style: 'font-size:11px;line-height:1.5;word-break:break-all' },
          (it.pathTruncated ? '… → ' : '') + (it.path || []).map(n => n.code).join(' → '))));
    });
    if (p.impactedTruncated) {
      region.append(h('div', { style: 'font-size:11.5px;color:var(--amber)' },
        uiText("已达计算上限，仅显示前 {0} 条（去重总影响 {1} 个）", (p.impacted || []).length, p.impactedCount)));
    }
    return region;
  }

  /* ---------- 邻域层（分层按需：点击节点才请求；缓存命中零请求；Esc/返回概览零请求） ---------- */

  function dgNeighborhoodView() {
    const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:8px' });
    const backBtn = h('button', {
      class: 'btn sm ghost', 'data-graph-key': 'back',
      onclick: () => dgBackToOverview(),
    }, icon('hd-back', 13), uiText('返回概览'));
    if (graphState.nbStatus === 'loading') {
      wrap.append(h('div', { style: 'display:flex;align-items:center;gap:8px' }, backBtn,
        h('span', { role: 'status', 'aria-live': 'polite', class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 加载邻域…'))));
      return wrap;
    }
    if (graphState.nbStatus === 'error') {
      const e = graphState.nbError || { message: uiText('未知错误'), status: 0 };
      // 422 = focus 失效（刷新后节点出图）：amber 逐字 + 返回概览（契约 §4.9）
      const is422 = e.status === 422;
      wrap.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, backBtn));
      wrap.append(h('div', {
        role: 'status', 'aria-live': 'polite',
        style: 'font-size:12.5px;line-height:1.6;color:var(--amber)',
      }, is422 ? uiText('该需求已不在当前依赖图中，请返回概览重新选择')
        : e.kind === 'schema' ? e.message
        : uiText("影响图加载失败：{0}（不影响队列展示，可点击「立即刷新」重试）", e.message)));
      if (!is422) {
        wrap.append(h('button', {
          class: 'btn sm', 'data-graph-key': 'nb-retry',
          onclick: () => { graphState.cache.delete(graphState.focusId); dgOpenNeighborhood(graphState.focusId); },
        }, icon('hd-refresh', 13), uiText('重试')));
      }
      return wrap;
    }
    const nb = graphState.neighborhood;
    if (!nb) { dgBackToOverview(); return wrap; }
    wrap.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      backBtn,
      h('span', { class: 'mono', style: 'font-size:13px;font-weight:700' }, nb.focus.code),
      h('span', { style: 'font-size:12.5px;color:var(--ink2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:380px', title: nb.focus.title || '' }, nb.focus.title || '—'),
      ...dgNodeBadges(nb.focus)));
    if (nb.focus.serialFallback) wrap.append(dgSerialNote());
    // 循环注记（契约 §4.9 逐字 DIAG_CYCLE_NOTE）：focus ∈ 循环分量 → BE cycleNote 非 null
    if (nb.cycleNote) wrap.append(h('div', { role: 'note', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, nb.cycleNote));
    if (nb.focus.deleted) {
      wrap.append(h('div', { role: 'note', style: 'font-size:11.5px;line-height:1.6;color:var(--ink2)' }, uiText('目标需求已删除，仅保留入向依赖边')));
    }
    if (nb.truncated) {
      // counts.* = 真实总数（截断前，契约 §3.4）；已返回数 = 组数组实际长度 / edgesReturned（honesty 范式 §4.5）
      wrap.append(dgTruncBanner(uiText("邻域已达返回上限：仅展示前置 {0} 个（真实 {1}）、依赖方组 {2} 个（真实 {3}）、边 {4} 条（完整规模见概览计数，不虚构完整值）", (nb.prerequisites || []).length, nb.counts.prerequisites, (nb.dependents || []).length, nb.counts.dependents, nb.counts.edgesReturned)));
    }
    // 图 + 侧栏（窄屏 flex-wrap 折到图下方；SVG viewBox 等比缩放）
    const body = h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start' });
    const svgBox = h('div', { style: 'flex:1 1 420px;min-width:300px;display:flex;flex-direction:column;gap:4px' });
    svgBox.append(dgBuildSvg(nb));
    // 图例固定文案（§4.6 冻结）：箭头 = 依赖等待方向（与最长链 bar 方向各自标注）
    svgBox.append(h('div', { class: 'hint', style: 'font-size:11px' }, DG_ARROW_LEGEND));
    body.append(svgBox);
    body.append(dgSidePanel(nb));
    wrap.append(body);
    return wrap;
  }

  /** 邻域 SVG（手绘，复用 cgSvg/cgForce/cgClamp；零图表库、零新 CSS）：
   *  前置 tier=-1 上带 / 焦点 tier=0 中带 / 依赖方 tier=+1 下带；
   *  箭头 = 依赖等待方向（依赖方 → 前置）：edge.from（依赖方）→ edge.to（前置）。
   *  节点 = 矩形 + code（mono）+ 状态文本；focus 高亮描边；inCycle red 描边 + 「循环」角标；
   *  deleted 灰占位；serialFallback amber 「串行」角标。hover/选中 → 关联 is-on 其余 is-off。 */
  function dgBuildSvg(nb) {
    const W = 760, H = 460;
    const RW = 44, RH = 16; // 矩形半宽/半高
    const nodes = [];
    const nodeById = new Map();
    const addNode = (ref, tier, isFocus) => {
      if (nodeById.has(ref.requirementId)) return nodeById.get(ref.requirementId);
      const n = { id: ref.requirementId, ref, tier, r: isFocus ? 46 : 40, isFocus };
      nodes.push(n);
      nodeById.set(ref.requirementId, n);
      return n;
    };
    (nb.prerequisites || []).slice(0, DG_NB_PREREQ_LIMIT).forEach(p => addNode(p.node, -1, false));
    addNode(nb.focus, 0, true);
    (nb.dependents || []).slice(0, DG_NB_DEPENDENT_LIMIT).forEach(d => addNode(d.node, 1, false));
    // 契约 §3.4：边仅存在于 prerequisites[].edges / dependents[].edges（无顶层 edges）；
    // 按组序展平并按边 id 去重（自环边同时出现于两组），防御上限 200（BE 已按边预算截断）
    const edges = [];
    const seenEdgeIds = new Set();
    (nb.prerequisites || []).concat(nb.dependents || []).forEach(g => {
      (g.edges || []).forEach(e => {
        if (seenEdgeIds.has(e.id)) return;
        seenEdgeIds.add(e.id);
        edges.push(e);
      });
    });
    edges.splice(DG_NB_EDGE_LIMIT);
    // cgForce 边：source=依赖方（箭头起点 from），target=前置（箭头终点 to）；仅保留两端都在画布内的边
    const links = edges
      .map(e => ({ source: e.fromRequirementId, target: e.toRequirementId, count: 1 }))
      .filter(l => nodeById.has(l.source) && nodeById.has(l.target));
    cgForce(nodes, links, W, H);
    nodes.forEach(n => {
      n.x = cgClamp(n.x, RW + 10, W - RW - 10);
      n.y = cgClamp(n.y, RH + 18, H - RH - 24);
    });

    const svg = cgSvg('svg', {
      viewBox: '0 0 ' + W + ' ' + H, role: 'group', 'aria-label': uiText('需求依赖影响图'),
      style: 'width:100%;height:auto;max-height:520px;display:block;border:1px solid var(--line);border-radius:8px;background:var(--bg0)',
    });
    // 箭头 marker（按组色分键）
    const defs = cgSvg('defs', {});
    const markerColors = { amber: 'var(--amber)', red: 'var(--red)', cyan: 'var(--cyan)', gray: 'var(--ink2)', green: 'var(--green)' };
    Object.entries(markerColors).forEach(([key, color]) => {
      const m = cgSvg('marker', { id: 'dg-arrow-' + key, viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse' });
      m.append(cgSvg('path', { d: 'M 0 1 L 9 5 L 0 9 z', fill: color }));
      defs.append(m);
    });
    svg.append(defs);

    // 带标注（上=前置 / 中=焦点 / 下=依赖方）
    [[uiText('前置 ↑'), H * 0.12], [uiText('焦点'), H * 0.5], [uiText('依赖方 ↓'), H * 0.88]].forEach(([text, y]) => {
      const t = cgSvg('text', { x: 10, y, fill: 'var(--ink3)', 'font-size': 11 });
      t.textContent = text;
      svg.append(t);
    });

    const edgesG = cgSvg('g', {});
    const nodesG = cgSvg('g', {});
    svg.append(edgesG, nodesG);

    // 平行边按无序节点对分组：组内最强状态着色（§4.6）+ 曲率偏移防重叠
    const groups = new Map();
    edges.forEach(e => {
      if (!nodeById.has(e.fromRequirementId) || !nodeById.has(e.toRequirementId)) return;
      const k = Math.min(e.fromRequirementId, e.toRequirementId) + ':' + Math.max(e.fromRequirementId, e.toRequirementId);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    });
    const edgeEls = [];
    groups.forEach(groupEdges => {
      const v = dgGroupVisual(groupEdges, nodeById);
      groupEdges.forEach((e, idx) => {
        const a = nodeById.get(e.fromRequirementId); // 依赖方（箭头起点）
        const b = nodeById.get(e.toRequirementId);   // 前置（箭头终点）
        const dx = b.x - a.x, dy = b.y - a.y;
        const len = Math.sqrt(dx * dx + dy * dy) || 1;
        const ux = dx / len, uy = dy / len;
        // 矩形边界出/入点（沿方向向量缩放到矩形边）
        const scaleA = Math.min(RW / (Math.abs(ux) || 1e-6), RH / (Math.abs(uy) || 1e-6));
        const scaleB = Math.min(RW / (Math.abs(ux) || 1e-6), RH / (Math.abs(uy) || 1e-6));
        const sx = a.x + ux * (scaleA + 2), sy = a.y + uy * (scaleA + 2);
        const tx = b.x - ux * (scaleB + 7), ty = b.y - uy * (scaleB + 7);
        const off = (idx - (groupEdges.length - 1) / 2) * 16;
        const mx = (sx + tx) / 2 - uy * off, my = (sy + ty) / 2 + ux * off;
        const d = 'M ' + sx.toFixed(1) + ' ' + sy.toFixed(1) + ' Q ' + mx.toFixed(1) + ' ' + my.toFixed(1) + ' ' + tx.toFixed(1) + ' ' + ty.toFixed(1);
        const selected = graphState.selectedEdgeId === e.id;
        const path = cgSvg('path', {
          class: 'cg-edge', d, fill: 'none',
          stroke: v.stroke, 'stroke-width': selected ? v.width + 1.2 : v.width,
          'stroke-dasharray': v.dash, opacity: selected ? 1 : 0.9,
          'marker-end': 'url(#dg-arrow-' + v.marker + ')',
        });
        // 悬浮中文提示：依据 + 强度 + 解除条件（契约 §4.6；release.label 服务端文案直接渲染）
        const title = cgSvg('title', {});
        const strengthText = depIsWeak(e) ? uiText('弱关联 · 不阻塞派发') : ((e.strength == null || e.strength === 'legacy') ? uiText('未分级旧边 · 按阻塞处理') : uiText('强依赖 · 阻塞'));
        // 契约 §3.4：边不携带节点引用/编号字段，节点编号取布局 nodeById 元信息（code 逐字）
        const fromRef = nodeById.get(e.fromRequirementId), toRef = nodeById.get(e.toRequirementId);
        title.textContent = uiText("{0} 依赖 {1}｜{2}｜{3}{4}", (fromRef ? fromRef.ref.code : e.fromRequirementId), (toRef ? toRef.ref.code : e.toRequirementId), strengthText, (e.release ? e.release.label : ''), (depIsWeak(e) && depWeakReasonText(e) ? uiText("｜弱关联原因：{0}", depWeakReasonText(e)) : ''));
        path.append(title);
        // 加宽透明命中区：点击边 → 侧栏选中该边（只读）
        const hit = cgSvg('path', { d, fill: 'none', stroke: 'transparent', 'stroke-width': 12, style: 'cursor:pointer;pointer-events:stroke' });
        hit.addEventListener('click', () => { graphState.selectedEdgeId = e.id; dgRender(); });
        const g = cgSvg('g', {});
        g.append(path, hit);
        edgesG.append(g);
        edgeEls.push({ path, from: e.fromRequirementId, to: e.toRequirementId });
      });
    });

    const nodeEls = [];
    nodes.forEach(n => {
      const ref = n.ref;
      const isFocus = n.isFocus;
      const g = cgSvg('g', {
        class: 'cg-node is-labeled' + (isFocus ? ' is-selected' : ''),
        tabindex: '0', role: 'button',
        'data-graph-key': 'svgnode-' + n.id, 'data-dg-group': 'svg-nodes',
        'aria-label': uiText("需求 {0}{1}，{2}{3}{4}{5}", ref.code, (ref.title ? ' ' + ref.title : ''), dgStatusLabel(ref), (isFocus ? uiText("，当前焦点，前置 {0} 个，依赖方 {1} 个", nb.counts.prerequisites, nb.counts.dependents) : uiText('，回车展开邻域')), (ref.inCycle ? uiText('，循环成员') : ''), (ref.serialFallback ? uiText('，串行回退') : '')),
        'aria-expanded': isFocus ? 'true' : 'false',
        transform: 'translate(' + n.x.toFixed(1) + ',' + n.y.toFixed(1) + ')',
      });
      // 矩形节点（§4.6）：focus 青色高亮描边 / inCycle red 描边 / deleted 灰占位虚线
      const stroke = isFocus ? 'var(--cyan)' : ref.inCycle ? 'var(--red)' : ref.deleted ? 'var(--ink3)' : 'var(--line)';
      const rect = cgSvg('rect', {
        x: -RW, y: -RH, width: RW * 2, height: RH * 2, rx: 6,
        fill: 'var(--bg1)', stroke, 'stroke-width': isFocus || ref.inCycle ? 2.2 : 1.2,
      });
      if (ref.deleted) {
        rect.setAttribute('fill-opacity', '0.5');
        rect.setAttribute('stroke-dasharray', '4 3');
      }
      const code = cgSvg('text', {
        y: -1, 'text-anchor': 'middle', fill: ref.deleted ? 'var(--ink3)' : 'var(--ink)',
        'font-size': 11, style: 'font-family:var(--font-mono);pointer-events:none',
      });
      code.textContent = ref.deleted ? uiText('（已删除）') : cgShort(ref.code, 13);
      const status = cgSvg('text', {
        y: 11, 'text-anchor': 'middle', fill: 'var(--ink2)', 'font-size': 9.5, style: 'pointer-events:none',
      });
      status.textContent = dgStatusLabel(ref);
      g.append(rect, code, status);
      if (ref.inCycle) {
        const cy = cgSvg('text', { x: -RW + 4, y: -RH - 5, fill: 'var(--red)', 'font-size': 10, 'font-weight': 700, style: 'pointer-events:none' });
        cy.textContent = uiText('循环');
        g.append(cy);
      }
      if (ref.serialFallback) {
        // 串行回退 amber 角标（D7：单独标注，不混入边分析）
        const corner = cgSvg('text', { x: RW - 4, y: -RH - 5, 'text-anchor': 'end', fill: 'var(--amber)', 'font-size': 10, 'font-weight': 700, style: 'pointer-events:none' });
        corner.textContent = uiText('串行');
        g.append(corner);
      }
      const ntitle = cgSvg('title', {});
      ntitle.textContent = ref.code + (ref.title ? ' · ' + ref.title : '') + (isFocus ? uiText('（当前焦点）') : uiText('（点击展开邻域）'));
      g.append(ntitle);
      g.addEventListener('click', () => { if (!isFocus) dgOpenNeighborhood(n.id); });
      g.addEventListener('keydown', e => {
        if (!e.repeat && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); if (!isFocus) dgOpenNeighborhood(n.id); }
      });
      // hover 高亮：关联边/节点 is-on，其余 is-off（views-code-graph highlight 范式）
      g.addEventListener('pointerenter', () => dgHighlight(n.id));
      g.addEventListener('pointerleave', () => dgHighlight(null));
      nodesG.append(g);
      nodeEls.push({ g, id: n.id });
      graphState.svgNodes.push({ id: n.id, x: n.x, y: n.y, el: g });
    });

    /** 高亮应用：activeId=null 恢复全部；否则关联 is-on、其余 is-off */
    function dgHighlight(activeId) {
      if (activeId == null) {
        edgeEls.forEach(x => x.path.classList.remove('is-on', 'is-off'));
        nodeEls.forEach(x => x.g.classList.remove('is-off'));
        return;
      }
      const neighbors = new Set([activeId]);
      edgeEls.forEach(x => {
        const on = x.from === activeId || x.to === activeId;
        if (on) { neighbors.add(x.from); neighbors.add(x.to); }
        x.path.classList.toggle('is-on', on);
        x.path.classList.toggle('is-off', !on);
      });
      nodeEls.forEach(x => x.g.classList.toggle('is-off', !neighbors.has(x.id)));
    }
    return svg;
  }

  /** 邻域侧栏（aside aria-label='节点详情'，§4.6）：焦点元信息 + impact 三计数摘要
   *  + 前置/依赖方逐边明细（release.label 只读标注 + reasonKind 中文 + weakReasons） */
  function dgSidePanel(nb) {
    const side = h('aside', {
      'aria-label': uiText('节点详情'),
      style: 'flex:1 1 320px;min-width:280px;max-width:420px;display:flex;flex-direction:column;gap:8px;max-height:520px;overflow:auto',
    });
    const f = nb.focus;
    const depStatusMap = { none: uiText('未分析'), analyzing: uiText('分析中'), done: uiText('已完成'), failed: uiText('失败'), waiting: uiText('等待代码索引更新') };
    side.append(h('div', { class: 'dim', style: 'font-size:11px;line-height:1.6' },
      uiText("需求状态：{0}｜队列：{1}｜依赖分析：{2}", (f.reqStatus || '—'), (f.inQueue ? dgStatusLabel(f) : uiText('不在队列')), (f.depStatus ? (depStatusMap[f.depStatus] || f.depStatus) : '—'))));
    if (nb.impact) {
      side.append(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--ink2)' },
        h('span', null, uiText("影响 {0} 个需求", nb.impact.impactedCount)),
        h('span', null, uiText("直接依赖 {0}", (nb.impact.directCount ?? 0))),
        nb.impact.readyAfterCount > 0 ? badge(uiText("完成后即可派发 {0}", nb.impact.readyAfterCount), 'green') : null,
        nb.impact.cycle ? badge(uiText('循环'), 'red') : null));
      if (nb.impact.cycle && nb.impact.cycleNote) {
        side.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' }, nb.impact.cycleNote));
      }
    }
    // 契约 §3.4 分组语义：prerequisites = focus 的出边（focus 等待的目标）；dependents = 指向 focus 的入边。
    // 边编号/readyAfter 取自组节点（边不携带节点元信息）；自环（from==to==focus）两组均含，去重归入前置组（循环口径）
    const refById = new Map([[f.requirementId, f]]);
    (nb.prerequisites || []).forEach(g => refById.set(g.node.requirementId, g.node));
    (nb.dependents || []).forEach(g => refById.set(g.node.requirementId, g.node));
    const prereqEdges = [];
    const selfEdges = [];
    const seenSelf = new Set();
    (nb.prerequisites || []).forEach(g => (g.edges || []).forEach(e => {
      if (e.fromRequirementId === f.requirementId && e.toRequirementId === f.requirementId) {
        if (!seenSelf.has(e.id)) { seenSelf.add(e.id); selfEdges.push(e); }
      } else prereqEdges.push(e);
    }));
    const dependentEdges = [];
    (nb.dependents || []).forEach(g => (g.edges || []).forEach(e => {
      if (e.fromRequirementId === f.requirementId && e.toRequirementId === f.requirementId) return; // 自环已归前置组
      dependentEdges.push({ edge: e, readyAfter: g.readyAfter });
    }));
    side.append(h('div', { style: 'font-size:12px;font-weight:600;color:var(--ink)' }, uiText("前置依赖（{0}）", (prereqEdges.length + selfEdges.length))));
    if (!prereqEdges.length && !selfEdges.length) side.append(h('div', { class: 'hint' }, uiText('无前置依赖')));
    prereqEdges.concat(selfEdges).forEach(e => side.append(dgEdgeRow(e, 'prereq', null, refById)));
    side.append(h('div', { style: 'font-size:12px;font-weight:600;color:var(--ink);margin-top:4px' }, uiText("依赖方（{0}）", dependentEdges.length)));
    if (!dependentEdges.length) side.append(h('div', { class: 'hint' }, uiText('无依赖方')));
    dependentEdges.forEach(x => side.append(dgEdgeRow(x.edge, 'dependent', x.readyAfter, refById)));
    return side;
  }

  /** 单边明细行（只读）：编号深链 + 强度/解除条件徽标 + 依据 + weakReasons；
   *  点击选中高亮对应 SVG 边；readyAfter 取自依赖方组（契约 §3.4，边不携带该字段）：
   *  true → green / false → gray / null（不在闭包图）→ 不渲染徽标。 */
  function dgEdgeRow(e, group, readyAfter, refById) {
    const otherId = group === 'prereq' ? e.toRequirementId : e.fromRequirementId;
    const otherRef = refById.get(otherId);
    const otherCode = otherRef ? otherRef.code : String(otherId);
    const selected = graphState.selectedEdgeId === e.id;
    const row = h('div', {
      role: 'button', tabindex: '0',
      'data-graph-key': 'edge-' + e.id, 'data-dg-group': 'edge-rows',
      'aria-label': uiText("{0}，{1}，回车选中对应边", (group === 'prereq' ? uiText('前置 ') : uiText('依赖方 ')) + otherCode, (e.release ? e.release.label : '')),
      'aria-expanded': selected ? 'true' : 'false',
      style: 'cursor:pointer;padding:5px 8px;border:1px solid ' + (selected ? 'var(--cyan)' : 'var(--line)')
        + ';border-radius:6px;background:' + (selected ? 'var(--bg2)' : 'var(--bg1)') + ';display:flex;flex-direction:column;gap:3px',
      onclick: () => { graphState.selectedEdgeId = selected ? null : e.id; dgRender(); },
      onkeydown: ev => {
        if (!ev.repeat && (ev.key === 'Enter' || ev.key === ' ')) {
          ev.preventDefault();
          graphState.selectedEdgeId = selected ? null : e.id;
          dgRender();
        }
      },
    });
    row.append(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
      diagCodeLink(otherCode, pid),
      dgStrengthBadge(e),
      h('span', { class: 'bdg t-gray' }, e.release ? e.release.label : ''),
      group === 'dependent' && readyAfter === true ? badge(uiText('完成后即可派发'), 'green') : null,
      group === 'dependent' && readyAfter === false ? h('span', { class: 'bdg t-gray', title: uiText('直接依赖焦点，但仍有其它未满足依赖或阻塞') }, uiText('受影响')) : null));
    row.append(h('div', { style: 'font-size:11px;color:var(--ink2);line-height:1.5' },
      uiText("依据：{0}{1}", (DEP_REASON_LABEL[e.reasonKind] || e.reasonKind), (depIsWeak(e) && depWeakReasonText(e) ? uiText("｜弱关联原因：{0}", depWeakReasonText(e)) : ''))));
    if (selected) {
      // 选中展开完整判定依据（只读透传，FE 不重算）
      row.append(h('div', { class: 'dim', style: 'font-size:11px;line-height:1.6;word-break:break-all' },
        uiText("边 #{0}｜state={1}｜satisfied={2}｜blocking={3}｜origin={4}｜targetCancelled={5}", e.id, e.state, (e.satisfied ? uiText('是') : uiText('否')), (e.blocking === false ? uiText('否') : uiText('是')), (e.origin || '—'), (e.targetCancelled ? uiText('是') : uiText('否')))));
    }
    return row;
  }

  /* ---------- 数据加载（竞态守卫 requestId + host.isConnected；缓存弹框实例级） ---------- */

  function dgLoadOverview() {
    const rid = ++graphState.requestId;
    graphState.status = 'loading';
    graphState.error = null;
    dgRender();
    API.depGraphOverview(pid).then(d => {
      if (rid !== graphState.requestId || !host.isConnected) return;
      // 防御性 DTO 校验（旧后端/异常响应显式报错，不静默渲染残缺图；:2020-2023 范式）
      if (!d || !d.counts || !d.impact || !d.longestPath || !d.cycles) {
        graphState.status = 'error';
        graphState.error = { message: uiText('影响图响应缺少必需字段（可能为旧版后端）'), status: 200, kind: 'schema' };
      } else {
        graphState.overview = d;
        graphState.status = 'ok';
      }
      dgRender();
    }).catch(e => {
      if (rid !== graphState.requestId || !host.isConnected) return;
      graphState.status = 'error';
      graphState.error = { message: e.message || uiText('请求失败'), status: e.status || 0 };
      dgRender();
    });
  }

  function dgOpenNeighborhood(reqId) {
    const id = Number(reqId);
    if (!id) return;
    graphState.focusId = id;
    graphState.selectedEdgeId = null;
    const cached = graphState.cache.get(id);
    if (cached) {
      // 缓存命中：零请求（契约 §4.5）
      graphState.neighborhood = cached;
      graphState.nbStatus = 'ok';
      graphState.nbError = null;
      dgRender();
      dgFocusNeighborhoodNode(id);
      return;
    }
    const rid = ++graphState.requestId;
    graphState.nbStatus = 'loading';
    graphState.nbError = null;
    dgRender();
    API.depGraphNeighborhood(pid, id).then(d => {
      if (rid !== graphState.requestId || !host.isConnected) return;
      // 契约 §3.4 必需字段：focus/prerequisites/dependents/counts（边仅在分组内，无顶层 edges）
      if (!d || !d.focus || !Array.isArray(d.prerequisites) || !Array.isArray(d.dependents) || !d.counts) {
        graphState.nbStatus = 'error';
        graphState.nbError = { kind: 'schema', message: uiText('影响图响应缺少必需字段（可能为旧版后端）'), status: 200 };
      } else {
        graphState.cache.set(id, d);
        graphState.neighborhood = d;
        graphState.nbStatus = 'ok';
      }
      dgRender();
      if (graphState.nbStatus === 'ok') dgFocusNeighborhoodNode(id);
    }).catch(e => {
      if (rid !== graphState.requestId || !host.isConnected) return;
      graphState.nbStatus = 'error';
      graphState.nbError = { message: e.message || uiText('请求失败'), status: e.status || 0 };
      dgRender();
    });
  }

  /** 邻域就绪后把焦点送到新焦点节点（键盘 Enter 切换的自然延续；鼠标点击同样无害） */
  function dgFocusNeighborhoodNode(id) {
    const el = host.querySelector('[data-graph-key="svgnode-' + id + '"]');
    if (el) el.focus({ preventScroll: true });
  }

  /** 返回概览（零请求）：焦点回触发节点（卡片/链 chip/环 chip，data-graph-key 恢复） */
  function dgBackToOverview() {
    const lastFocus = graphState.focusId;
    graphState.focusId = null;
    graphState.neighborhood = null;
    graphState.nbStatus = 'idle';
    graphState.nbError = null;
    graphState.selectedEdgeId = null;
    dgRender();
    const el = host.querySelector('[data-graph-key="node-' + lastFocus + '"]')
      || host.querySelector('[data-graph-key="chain-' + lastFocus + '"]')
      || host.querySelector('[data-graph-key="cycle-' + lastFocus + '"]')
      || host.querySelector('[data-graph-key="prereq-' + lastFocus + '"]')
      || host.querySelector('[data-dg-group]') || host;
    el.focus({ preventScroll: true });
  }

  /* ---------- 键盘导航（契约 §4.8；host 级监听，随弹框释放，无全局泄漏） ----------
     Tab 原生顺序遍历；SVG 内方向键 = 几何最近邻（方向半平面内欧氏距离最近，
     等距 tie-break requirementId 升序，无候选停留）；列表/卡片组 Up/Down 顺序移动；
     Enter/Space 由各控件 onkeydown 承接（单次激活，e.repeat 守卫）；
     Esc：邻域 → 收起回概览（焦点回触发节点）；概览 → 收起行展开/侧栏选中。
     Esc 不关闭弹框（modal() 仅 footer 显式按钮关闭约定）。 */
  host.addEventListener('keydown', e => {
    const t = e.target;
    if (!t || !t.getAttribute) return;
    const key = t.getAttribute('data-graph-key');
    const group = t.getAttribute('data-dg-group');
    if (e.key === 'Escape') {
      if (graphState.focusId != null) {
        e.preventDefault();
        e.stopPropagation();
        dgBackToOverview();
      } else if (graphState.openPrereqs.size || graphState.selectedEdgeId != null) {
        e.preventDefault();
        graphState.openPrereqs.clear();
        graphState.selectedEdgeId = null;
        dgRender();
      }
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      // SVG 节点：几何最近邻（§4.8 冻结算法）
      if (group === 'svg-nodes' && graphState.svgNodes.length) {
        const cur = graphState.svgNodes.find(n => n.el === t);
        if (!cur) return;
        const dir = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[e.key];
        let best = null, bestDist = Infinity;
        graphState.svgNodes.forEach(n => {
          if (n.id === cur.id) return;
          const dx = n.x - cur.x, dy = n.y - cur.y;
          // 方向半平面：位移与方向向量点积 > 0
          if (dx * dir[0] + dy * dir[1] <= 0) return;
          const dist = dx * dx + dy * dy;
          if (dist < bestDist || (dist === bestDist && best && n.id < best.id)) { best = n; bestDist = dist; }
        });
        if (best) { e.preventDefault(); best.el.focus({ preventScroll: true }); }
        return;
      }
      // 列表行/卡片/链/环 chip 组：Up/Down 顺序移动（列表模式 §4.8；其余组合同范式扩展）
      if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && group) {
        const items = Array.from(host.querySelectorAll('[data-dg-group="' + group + '"]'));
        const i = items.indexOf(t);
        if (i < 0 || items.length < 2) return;
        e.preventDefault();
        const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
        items[next].focus({ preventScroll: true });
      }
    }
  });

  /* ---------- 弹框（modal width 数字 px → min(1280px,94vw)；footer 显式关闭；零定时器） ---------- */
  const dlg = modal({
    title: uiText("需求依赖影响图 · {0}", (proj ? proj.name : uiText("项目 {0}", pid))),
    width: 1280,
    body: host,
    footer: [
      h('button', {
        class: 'btn', 'data-graph-key': 'refresh',
        title: uiText('重新拉取概览层（清空邻域缓存；保持当前模式）'),
        onclick: () => {
          graphState.cache.clear();
          graphState.focusId = null;
          graphState.neighborhood = null;
          graphState.nbStatus = 'idle';
          graphState.selectedEdgeId = null;
          dgLoadOverview();
        },
      }, icon('hd-refresh', 14), uiText('立即刷新')),
      h('button', { class: 'btn primary', 'data-graph-key': 'close', onclick: () => dlg.close() }, uiText('关闭')),
    ],
    onClose: () => { graphState.cache.clear(); },
  });
  dgLoadOverview();
  return dlg;
}
