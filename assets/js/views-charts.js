/* ============================================================
   视图辅助：总览页统计图表（REQ-2026-1472）
   契约：docs/design/2026-12-12-req-2026-1472-overview-charts.md §3
   SVG 手绘（createElementNS，无第三方图表库、无构建步骤）；
   plain script 共享全局，加载序登记于 ui.js 之后、views-overview.js 之前。
   数据一律来自 BFF 单聚合端点 GET /api/stats/charts（api.js getStatsCharts），
   本模块不造数、不做前端 mock 分支。
   ============================================================ */

/* ---------- SVG 版 h()：语义与 h() 一致（class、on* 事件、dataset、文本子节点） ----------
   注意 SVG 元素 className 为 SVGAnimatedString，class 一律走 setAttribute（icon() 先例） */
function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null) continue;
      if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else el.setAttribute(k, v);
    }
  }
  appendChildren(el, children);
  return el;
}

/* ---------- 周趋势折线图面板 ----------
   buckets = [{ weekStart:'YYYY-MM-DD', count }]（服务端补 0，weekStart 原样展示不做 Date 解析，决策⑨）
   unit = { verb, suffix }：数据点悬浮口径，如 { verb:'交付', suffix:'个需求' } / { verb:'提交', suffix:'次' }
   buckets 全 0 → 空态 hint 替换 SVG（面板标题/副标题保留，§3.5）
   lastValueLabel（REQ-2026-1505，可选布尔，默认 false）：末数据点显式数值标注，仅「需求周交付」面板启用（1505 设计 §2.4） */
function chartLinePanel({ title, sub, buckets, unit, color, emptyHint, lastValueLabel = false }) {
  const rows = Array.isArray(buckets) ? buckets : [];
  const total = rows.reduce((s, b) => s + (Number(b.count) || 0), 0);
  if (!rows.length || total === 0) {
    return panel({ title, sub, body: [h('div', { class: 'hint' }, emptyHint)] });
  }

  // 绘图区：viewBox 640×240，padding 左 36 / 右 12 / 上 14 / 下 26（§3.2）
  const W = 640, H = 240, L = 36, R = 12, T = 14, B = 26;
  const x0 = L, x1 = W - R, y0 = T, y1 = H - B;
  const n = rows.length;
  const maxCount = Math.max(...rows.map(b => Number(b.count) || 0));
  const yMax = Math.max(4, Math.ceil(maxCount / 4) * 4);   // 刻度恒整数（5 条网格线均分）
  const px = i => n > 1 ? x0 + i * (x1 - x0) / (n - 1) : (x0 + x1) / 2;
  const py = c => y1 - (Number(c) || 0) / yMax * (y1 - y0);

  const svg = svgEl('svg', {
    viewBox: '0 0 ' + W + ' ' + H, width: '100%', role: 'img',
    'aria-label': uiText("{0}趋势图", title), style: 'display:block',
  });

  // Y 轴：5 条水平网格线（0, ¼, ½, ¾, yMax）+ 左侧整数刻度
  for (let k = 0; k <= 4; k++) {
    const v = yMax * k / 4, y = py(v);
    svg.append(svgEl('line', { x1: x0, y1: y, x2: x1, y2: y, stroke: 'var(--line)', 'stroke-width': 1 }));
    svg.append(svgEl('text', {
      x: x0 - 6, y: y + 3.5, 'text-anchor': 'end', fill: 'var(--ink3)',
      'font-size': 10, 'font-family': 'var(--mono)',
    }, String(v)));
  }

  // 数据线 + 面积填充 + 数据点（每点内嵌中文 <title> 悬浮口径）
  const pts = rows.map((b, i) => px(i).toFixed(1) + ',' + py(b.count).toFixed(1));
  svg.append(svgEl('polygon', {
    points: pts.join(' ') + ' ' + px(n - 1).toFixed(1) + ',' + y1 + ' ' + px(0).toFixed(1) + ',' + y1,
    fill: color, opacity: '.12',
  }));
  svg.append(svgEl('polyline', {
    points: pts.join(' '), fill: 'none', stroke: color, 'stroke-width': 2,
    'stroke-linejoin': 'round', 'stroke-linecap': 'round',
  }));
  rows.forEach((b, i) => {
    svg.append(svgEl('circle', { cx: px(i).toFixed(1), cy: py(b.count).toFixed(1), r: 3.5, fill: color },
      svgEl('title', null, uiText("{0} 周 · {1} {2} {3}", b.weekStart, unit.verb, (Number(b.count) || 0), unit.suffix))));
  });

  // REQ-2026-1505：末数据点显式数值标注（值=本周桶；末点位于绘图区右缘，end 锚定防溢出；1505 设计 §2.4）
  if (lastValueLabel) {
    const last = rows[n - 1];
    svg.append(svgEl('text', {
      x: px(n - 1).toFixed(1),
      y: String(Math.max(10, py(last.count) - 8)),   // 末点上方 8px；近顶时钳制 y≥10 防 viewBox 裁剪
      'text-anchor': 'end', fill: 'var(--ink)',
      'font-size': 11, 'font-weight': 600, 'font-family': 'var(--mono)',
    }, String(Number(last.count) || 0)));
  }

  // X 轴：桶位等距，标签 = weekStart.slice(5)（MM-DD 原样字符串）；weeks>8 隔一显示，首末恒显
  rows.forEach((b, i) => {
    if (n > 8 && i % 2 !== 0 && i !== n - 1) return;
    svg.append(svgEl('text', {
      x: px(i).toFixed(1), y: y1 + 17, 'text-anchor': i === n - 1 ? 'end' : 'middle',
      fill: 'var(--ink3)', 'font-size': 10, 'font-family': 'var(--mono)',
    }, String(b.weekStart).slice(5)));
  });

  return panel({ title, sub, body: [svg] });
}

/* ---------- 任务完成度环形饼图面板 ----------
   counts = { success, failed, cancelled, running }（需求维度四分类：需求终态优先 +「最近通道 wins」仲裁，
   1472 §1.2.2 修订版 / 1505 设计 §2.2；仲裁在后端 stats-service，本面板仅渲染与口径披露）
   total=0 → 空态 hint；单分类占 100% → circle 整环（避免弧起止点重合退化）；0 值分类跳过 */
function chartDonutPanel({ title, sub, counts, total, emptyHint }) {
  // REQ-2026-1505：图例四分类各自补口径 title（文案逐字照 1505 设计 §3.5）
  const cats = [
    { key: 'success',   label: uiText('成功'),   color: 'var(--green)', hint: uiText('最近通道任务执行成功，且需求未取消') },
    { key: 'failed',    label: uiText('失败'),   color: 'var(--red)', hint: uiText('最近通道任务执行失败（含重启中断/超龄收敛），且需求未取消') },
    { key: 'cancelled', label: uiText('已取消'), color: 'var(--ink3)', hint: uiText('需求已取消（需求终态优先，不论任务执行结果）；或需求未取消但团队任务已取消') },
    { key: 'running',   label: uiText('进行中'), color: 'var(--cyan)', hint: uiText('含排队/执行中/阻塞/暂停（需求未取消）') },
  ];
  const sum = Number(total) || 0;
  if (sum <= 0) {
    return panel({ title, sub, body: [h('div', { class: 'hint' }, emptyHint)] });
  }

  // 环形：viewBox 240×240，圆心 (120,120)，环半径 84，stroke-width 26；12 点方向起顺时针
  const CX = 120, CY = 120, RR = 84;
  const polar = (deg) => {
    const rad = deg * Math.PI / 180;
    return [CX + RR * Math.sin(rad), CY - RR * Math.cos(rad)];
  };
  const svg = svgEl('svg', {
    viewBox: '0 0 240 240', role: 'img', 'aria-label': uiText("{0}构成图", title),
    style: 'width:180px;max-width:100%;flex:none;display:block',
  });
  let acc = 0;
  cats.forEach(c => {
    const v = Number(counts && counts[c.key]) || 0;
    if (v <= 0) return;
    const frac = v / sum;
    if (frac >= 1) {
      svg.append(svgEl('circle', { cx: CX, cy: CY, r: RR, fill: 'none', stroke: c.color, 'stroke-width': 26 }));
    } else {
      const a0 = acc * 360, a1 = (acc + frac) * 360;
      const [sx, sy] = polar(a0), [ex, ey] = polar(a1);
      svg.append(svgEl('path', {
        d: 'M ' + sx.toFixed(2) + ' ' + sy.toFixed(2) +
           ' A ' + RR + ' ' + RR + ' 0 ' + (frac > 0.5 ? 1 : 0) + ' 1 ' + ex.toFixed(2) + ' ' + ey.toFixed(2),
        fill: 'none', stroke: c.color, 'stroke-width': 26,
      }));
    }
    acc += frac;
  });
  // 中心文本：total（mono 24px）+「已下发需求」（11px）
  // REQ-2026-1505：中心文本组加口径 <title> 悬浮（文案逐字照 1505 设计 §3.5；title 置首子元素保证悬浮语义）
  svg.append(svgEl('g', null,
    svgEl('title', null, uiText('已下发需求 = 有 Agent 任务或团队队列记录的需求（每需求一票，重试不重复计票）。已下发 ≠ 已交付 ≠ 在途：人工完成的需求无任务记录，不计入这里；取消需求有任务记录时计入这里并归「已取消」。')),
    svgEl('text', {
      x: CX, y: CY - 2, 'text-anchor': 'middle', fill: 'var(--ink)',
      'font-size': 24, 'font-weight': 600, 'font-family': 'var(--mono)',
    }, String(sum)),
    svgEl('text', {
      x: CX, y: CY + 18, 'text-anchor': 'middle', fill: 'var(--ink2)', 'font-size': 11,
    }, uiText('已下发需求'))));

  // 图例：色点 + 中文标签 + 计数 + 百分比（窄列自动换行到环下方）
  const legend = h('div', { style: 'flex:1;min-width:140px;display:flex;flex-direction:column;gap:9px' },
    cats.map(c => {
      const v = Number(counts && counts[c.key]) || 0;
      return h('div', {
        style: 'display:flex;align-items:center;gap:8px;font-size:12.5px',
        title: c.hint || null,
      },
        h('span', { style: 'width:9px;height:9px;border-radius:50%;flex:none;background:' + c.color, 'aria-hidden': 'true' }),
        h('span', { style: 'color:var(--ink2)' }, c.label),
        h('span', { class: 'mono', style: 'margin-left:auto;color:var(--ink)' }, String(v)),
        h('span', { class: 'mono', style: 'color:var(--ink3);width:52px;text-align:right' },
          (v / sum * 100).toFixed(1) + '%'));
    }));

  const p = panel({ title, sub, body: [
    h('div', { style: 'display:flex;gap:18px;align-items:center;flex-wrap:wrap' }, svg, legend),
  ] });
  // 窄列（g-2-1 的 1fr）下标题+副标题同行挤压会断词折行：副标题独立成行（内联样式先例 batchBar/pagerBar）
  const h2 = p.querySelector('.panel-h h2');
  if (h2) h2.style.flexWrap = 'wrap';
  const subEl = p.querySelector('.panel-h .sub');
  if (subEl) subEl.style.flexBasis = '100%';
  return p;
}

/* ---------- 统计卡（复用 .kpis/.kpi DOM 结构；独立实现，不引用 Views.dashboard 闭包内 kpi()） ---------- */
function chartKpi(label, num, unit, delta, title) {
  return h('div', { class: 'kpi', title: title || null },
    h('div', { class: 'lbl' }, h('span', null, label),
      delta && h('span', { class: 'delta ' + delta.cls }, delta.text)),
    h('div', { class: 'num' }, num, unit && h('span', { class: 'unit' }, unit)));
}

/* generatedAt（UTC ISO）→ 展示字符串：纯字符串截取，不做 Date 解析（杜绝时区漂移，决策⑨同精神） */
function chartGeneratedLabel(generatedAt) {
  const s = String(generatedAt || '');
  return s.length >= 16 ? s.slice(0, 16).replace('T', ' ') + ' UTC' : '—';
}

/* ---------- 图表区整体（§3.1）：区头 → 4 统计卡 → g-2-1（周交付折线 + 完成度环形）→ 周提交折线（整宽） ----------
   统计卡四值全部由同一端点响应派生（§1.4），无额外请求；
   内部兜底 try/catch：任何渲染异常降级为提示面板，绝不阻塞总览其余内容（决策⑧） */
function overviewChartsSection(data) {
  try {
    const weeks = Number(data.weeks) || 12;
    const d = data.delivery || {}, tc = data.taskCompletion || {}, c = data.commits || {};
    const terminal = (Number(tc.success) || 0) + (Number(tc.failed) || 0) + (Number(tc.cancelled) || 0);
    const rate = tc.successRate == null ? null : Number(tc.successRate);

    // 区头：icon('chart') +「统计图表」+ 数据截至时刻
    const head = h('header', { style: 'display:flex;justify-content:space-between;align-items:center;margin-bottom:14px' },
      h('h2', { style: 'font-size:14px;font-weight:600;display:flex;gap:8px;align-items:center' },
        icon('chart', 15), uiText('统计图表'),
        h('span', { class: 'sub', style: 'font-weight:400;font-size:12px;color:var(--ink3)' },
          uiText("数据截至 {0}", chartGeneratedLabel(data.generatedAt)))));

    // 4 张统计卡（§1.4：累计交付 / 任务成功率 / 本周提交 / 本周交付）
    // REQ-2026-1505：title 口径说明按 1505 设计 §3.3 定稿逐字采用（「近 N 周」以 weeks 插值；本周提交维持现状文案）
    const kpis = h('div', { class: 'kpis' },
      chartKpi(uiText('累计交付需求'), String(Number(d.deliveredAllTime) || 0), uiText('个'),
        { text: uiText("本周 +{0}", (Number(d.thisWeek) || 0)), cls: (Number(d.thisWeek) || 0) > 0 ? 'up' : 'flat' },
        uiText("已交付 = 需求首次进入「已完成/已上线」的时刻（completed_at），每需求计一次，不受近 {0} 周窗口限制；完成后被取消的需求保留历史交付事实。已交付 ≠ 已下发：人工完成的需求无任务记录，不进环图；取消需求有任务记录时进环图归「已取消」（从未完成的不计交付）。", weeks)),
      chartKpi(uiText('任务成功率'), rate == null ? '—' : (rate * 100).toFixed(1), rate == null ? null : '%',
        { text: uiText("终态任务 {0} 个", terminal), cls: 'flat' },
        uiText('终态成功率 = 成功 /（成功 + 失败 + 已取消），与环图同源同值；进行中不参与分母；无终态任务时显示「—」。需求已取消（status=cancelled）一律归「已取消」（需求终态优先），不计成功。')),
      chartKpi(uiText('本周提交'), String(Number(c.thisWeek) || 0), uiText('次'),
        { text: uiText("近 {0} 周共 {1}", weeks, (Number(c.total) || 0)), cls: 'flat' },
        uiText('默认分支提交次数（含 merge 提交），来自 GitLab/Codeup push 事件采集；历史提交不回填')),
      chartKpi(uiText('本周交付'), String(Number(d.thisWeek) || 0), uiText('个'),
        { text: uiText("近 {0} 周共 {1}", weeks, (Number(d.total) || 0)), cls: 'flat' },
        uiText("本周首次进入「已完成/已上线」的需求数（UTC 周，周一起）；全部完成均落在窗口内时，近 {0} 周桶合计 = 累计交付。", weeks)));

    // 周交付折线（1.9fr）+ 完成度环形（1fr）
    const grid = h('div', { class: 'grid g-2-1' },
      chartLinePanel({
        // REQ-2026-1505：sub 定稿注明顶刻度非数据值（设计 §3.4）；末点显式数值标注仅本面板启用（设计 §2.4）
        title: uiText('需求周交付'), sub: uiText("UTC 周（周一起）· 近 {0} 周 · 首次完成口径 · 顶为 Y 轴刻度，末点标注为本周值", weeks),
        buckets: d.buckets, unit: { verb: uiText('交付'), suffix: uiText('个需求') }, color: 'var(--cyan)',
        emptyHint: uiText("近 {0} 周暂无交付需求：需求首次进入「已完成/已上线」后计入这里", weeks),
        lastValueLabel: true,
      }),
      chartDonutPanel({
        // REQ-2026-1505：副文案不再宣称「与列表任务徽标一致」，显式标注需求终态优先及与列表徽标差异（设计 §2.3/§3.5）
        title: uiText('需求任务完成度'), sub: uiText('需求维度 · 最近通道口径 · 需求已取消一律归「已取消」（与列表任务徽标可能不同）'),
        counts: { success: tc.success, failed: tc.failed, cancelled: tc.cancelled, running: tc.running },
        total: tc.total,
        emptyHint: uiText('暂无已下发的 Agent 任务：在需求管理页发送需求给 Agent 或团队后，这里会呈现完成构成'),
      }));

    // 周提交量折线（整宽）；空态按 refKeyCount 区分「未绑定代码库」与「有绑定但无事件」（§3.5）
    const commitsPanel = chartLinePanel({
      title: uiText('代码周提交量'), sub: uiText("默认分支提交次数 · 近 {0} 周 · GitLab/Codeup 事件采集", weeks),
      buckets: c.buckets, unit: { verb: uiText('提交'), suffix: uiText('次') }, color: 'var(--purple)',
      emptyHint: (Number(c.refKeyCount) || 0) > 0
        ? uiText("近 {0} 周暂无提交事件：提交事件来自 GitLab/Codeup 轮询采集，请确认代码源已接入；历史提交不回填", weeks)
        : uiText('本产线暂无仓库。请在「代码库」中选择仓库。'),
    });
    commitsPanel.classList.add('mt');

    return h('section', { style: 'margin-bottom:20px' }, head, kpis, grid, commitsPanel);
  } catch (e) {
    console.warn(uiText('统计图表渲染异常，图表区降级'), e);
    return overviewChartsFallback(uiText("渲染异常（{0}）", (e && e.message ? e.message : uiText('未知错误'))));
  }
}

/* ---------- 端点失败降级（§3.5）：单提示面板，不阻塞总览其余内容 ---------- */
function overviewChartsFallback(message) {
  return h('section', { style: 'margin-bottom:20px' },
    panel({
      title: uiText('统计图表'),
      body: [h('div', { class: 'hint' },
        uiText("图表数据加载失败：{0}。总览其余内容不受影响，刷新页面可重试", message))],
    }));
}
