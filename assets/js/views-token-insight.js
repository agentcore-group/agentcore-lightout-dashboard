/* ============================================================
   视图：产线总览「Token 概览」区域（REQ-2026-1661）
   契约：docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md
   独立模块：四卡 + 按团队日趋势（三模式/图例显隐/选中日）+ Token 构成
   + 任务消耗 Top10（四排序/轮次尝试展开）+ 按产线比较；
   数据一律来自 BFF GET /api/stats/token-insight（api.js getTokenInsight），
   本模块不造数、不做前端 mock 分支；缺数（null）显「—」+ title 口径。
   不入六通道、不入 visual-ready 判定（沿用 REQ-2026-1557 §3.2 先例）：
   自载数据、区域级错误态 + 独立重试、模块局部 5 分钟静默自动刷新。
   竞态守卫（REQ-2026-1525 先例）：seq 过期 / section 脱离 DOM / 项目已切换 → 丢弃过期响应。
   承接旧 views-token-usage.js 工具函数（fmtTokens/tokenRawInt/tokenStampLabel/
   tokenLocalDate(Str)/tokenRangeOf/tokenCustomError）与复制摘要能力（REQ-2026-1618 先例，逐字搬移）。
   全局筛选（团队/时间范围/自定义）与交付概览共享状态、各自请求（契约 §4.3）；
   共享工具块为身份初始化（两模块谁先加载谁创建，另一个复用，互不依赖，契约 §4.1）。
   视觉与交互基准：attachments/design-assets/token-design.html（模拟数据与模拟计算逻辑不复用）。
   ============================================================ */

/* ---------- 旧模块工具函数逐字搬移（口径不变，契约 §4.1） ---------- */

/* REQ-2026-1557：token 大数格式化——<1万原样整数；≥1万→「X.XX万」；≥1亿→「X.XX亿」
   （2 位小数去尾零）；缩写展示必附 title 精确整数（设计 §3.8）。非数值/负值防御回落 '0'。 */
function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '0';
  if (HDLocale.en) return HDLocale.compact(v);
  const trim = s => s.replace(/\.?0+$/, '');
  if (v < 10000) return String(Math.round(v));
  if (v < 1e8) return trim((v / 1e4).toFixed(2)) + ' 万';
  return uiText("{0} 亿", trim((v / 1e8).toFixed(2)));
}

/* 'YYYY-MM-DD' → 浏览器本地自然日 00:00（不用 new Date('YYYY-MM-DD')，避免按 UTC 解析造成时区漂移） */
function tokenLocalDate(s) {
  const parts = String(s).split('-').map(Number);
  return new Date(parts[0], parts[1] - 1, parts[2]);
}
/* Date → 本地 'YYYY-MM-DD'（date 输入框值格式） */
function tokenLocalDateStr(d) {
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}

/* preset → since/until 换算（设计 §3.3/A4：今天=浏览器本地自然日 00:00→now；
   近N天=now−N×24h 滚动窗；自定义按本地自然日解释，until=结束日次日 00:00，含结束日全天） */
function tokenRangeOf(preset, customStart, customEnd) {
  const now = new Date();
  if (preset === 'today') {
    const d = new Date(); d.setHours(0, 0, 0, 0);
    return { since: d.toISOString(), until: now.toISOString() };
  }
  if (preset === 'custom') {
    const e = tokenLocalDate(customEnd);
    e.setDate(e.getDate() + 1); // 半开窗口 [since, until)：含结束日全天
    return { since: tokenLocalDate(customStart).toISOString(), until: e.toISOString() };
  }
  const days = preset === '30d' ? 30 : preset === '90d' ? 90 : 7;
  return { since: new Date(now.getTime() - days * 86400000).toISOString(), until: now.toISOString() };
}

/* 自定义范围前端预校验（设计 §3.3/A3）：返回中文错误文案；null=通过。校验失败不发请求。 */
function tokenCustomError(start, end) {
  if (!start || !end) return uiText('请选择完整的起止日期');
  if (start > end) return uiText('起始日期不能晚于结束日期');
  const spanDays = Math.round((tokenLocalDate(end).getTime() + 86400000 - tokenLocalDate(start).getTime()) / 86400000);
  if (spanDays > 366) return uiText('时间范围不能超过 366 天');
  return null;
}

/* ---------- REQ-2026-1618：「复制用量摘要」纯文本构造（纯函数，零请求零 DOM 副作用） ---------- */

/* 档位名与区头 SegControl 文案逐字一致（摘要「时间范围」要素消费） */
const TOKEN_PRESET_LABELS = { today: uiText('今天'), '7d': uiText('近7天'), '30d': uiText('近30天'), '90d': uiText('近90天'), custom: uiText('自定义') };

/* 原始整数出口（AC3/AC4）：缺失/null/非数值 → '未知'；真实 0 → '0'；
   不缩写、不四舍五入、无千分位——与 fmtTokens 缩写展示口径严格区分。 */
function tokenRawInt(v) {
  if (v === null || v === undefined || v === '') return uiText('未知');
  return Number.isFinite(Number(v)) ? String(v) : uiText('未知');
}

/* UTC ISO → 'YYYY-MM-DD HH:mm UTC'：纯字符串截取（chartGeneratedLabel 同范式，不做 Date 解析，
   杜绝时区漂移）；缺失/过短 → '未知'（AC4，区别于 chartGeneratedLabel 的 '—' 占位）。 */
function tokenStampLabel(s) {
  const t = String(s || '');
  return t.length >= 16 ? t.slice(0, 16).replace('T', ' ') + ' UTC' : uiText('未知');
}

/* 六要素纯文本摘要（AC2）：数据一律取最近一次成功加载的快照 st.data——
   summary 原始整数 / generatedAt（与区头「数据截至」同源 chartGeneratedLabel）/ since/until 响应回显；
   档位名用成功加载时记录的 st.loadedLabel（切到自定义未「应用」时仍跟随最近成功数据，AC5）；
   项目名按 pid 查 DB.projects，查不到 → '未知'（AC4）。 */
function tokenSummaryText(pid, st) {
  const data = (st && st.data) || {};
  const s = data.summary || {};
  const proj = (typeof DB !== 'undefined' && DB && Array.isArray(DB.projects))
    ? DB.projects.find(p => p.id === pid) : null;
  const projName = proj && proj.name ? String(proj.name) : uiText('未知');
  const label = (st && st.loadedLabel) || TOKEN_PRESET_LABELS[st && st.preset] || uiText('未知');
  const generated = String(data.generatedAt || '').length >= 16
    ? chartGeneratedLabel(data.generatedAt) : uiText('未知');
  return [
    uiText("项目：{0}", projName),
    uiText("时间范围：{0}（{1} ~ {2}）", label, tokenStampLabel(data.since), tokenStampLabel(data.until)),
    uiText("统计截止时间：{0}", generated),
    uiText("Token 总消耗：{0} tokens", tokenRawInt(s.totalTokens)),
    uiText("有用量执行次数：{0} 次", tokenRawInt(s.usedExecutions)),
    uiText("未采集执行次数：{0} 次", tokenRawInt(s.uncollectedExecutions)),
  ].join('\n');
}

/* ---------- REQ-2026-1661 共享筛选与工具：HD_DLV_TOK 单一定义在 views-delivery-overview.js:16 ----------
   REQ-2026-1743 P1-C：删除本文件同款 IIFE（151 行逐字重复，加载序在其后恒为死代码——
   window.HD_DLV_TOK || 守卫使首次定义生效；行为零变化，window 全局契约不变） */

/* ---------- 区域整体（契约 §4.2/§4.3）：同步返回 section（先渲染 Loading），挂载后自载数据 ---------- */
function tokenInsightSection(pid) {
  const S = window.HD_DLV_TOK;
  S.resetFor(pid);
  const section = h('section', { class: 'hd-report tok', 'aria-label': uiText('Token 概览'), 'data-loaded': 'false' });
  const st = {
    data: null, error: null, loading: true, seq: 0, loadedLabel: null, preset: S.filter.preset,
    mode: 'teams', hidden: new Set(), day: null, rankBy: 'total', refreshError: null,
  };

  /* ===== 区头：区题（紫色 accent bar）+ 补采文案 + 数据截至 + 复制用量摘要 ===== */
  const stampEl = h('span', { class: 'tok-stamp hint' });
  const copyBtn = h('button', { class: 'btn ghost sm', type: 'button', disabled: true,
    title: uiText('数据加载成功后可复制用量摘要'), 'aria-label': uiText('复制用量摘要'), onclick: copyUsageSummary },
    icon('hd-copy', 16), uiText('复制用量摘要'));
  const head = h('div', { class: 'dlv-row sub tok-head' },
    h('h2', { class: 'major' }, uiText('Token 概览')),
    h('small', { class: 'tok-head-note' }, uiText('按 UTC 日 · 结束后约 60 分钟补采')),
    stampEl, copyBtn);

  /* REQ-2026-1618：复制用量摘要——零 API 请求、不调 render()/paint()、不影响总览其他区域；
     双保险（入口 disabled + 点击守卫）；成功绿色 toast、失败红色「复制失败，请手动复制」 */
  async function copyUsageSummary() {
    if (st.loading) { toast(uiText('Token 用量加载中，请稍候再复制'), 'amber'); return; }
    if (st.error) { toast(uiText('Token 用量加载失败，请重试后再复制'), 'amber'); return; }
    if (!st.data) { toast(uiText('暂无 Token 用量数据，无可复制内容'), 'amber'); return; }
    const text = tokenSummaryText(pid, st);
    if (!text || !text.trim()) { toast(uiText('用量摘要为空，无可复制内容'), 'amber'); return; }
    const ok = await copyText(text);
    toast(ok ? uiText('已复制用量摘要') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
  }

  /* ===== 四卡（chartKpi 范式扩展 delta 位 + small 样本说明 + sparkline） ===== */
  const cardsEl = h('div', { class: 'cards tok-cards', id: 'tok-cards' });
  function renderCards() {
    cardsEl.innerHTML = '';
    const s = (st.data && st.data.summary) || {};
    const meta = (st.data && st.data.meta) || {};
    const prev = s.prev || {};
    const mode = S.filter.toneMode;
    const daily = (st.data && st.data.daily) || [];
    function card(label, valueHtml, deltaObj, smallText, spark) {
      const strong = h('strong', null, valueHtml);
      if (deltaObj) strong.append(deltaObj);
      return h('div', { class: 'metric tok-card' }, h('label', null, label, spark), strong, h('small', null, smallText));
    }
    // 卡 1 累计消耗（含 sparkline = daily.total）
    let spark = null;
    if (daily.length > 1) {
      const vs = daily.map(d => Number(d.total) || 0);
      const mx = Math.max(...vs, 1);
      spark = svgEl('svg', { class: 'tok-spark', viewBox: '0 0 90 40', 'aria-hidden': 'true' },
        svgEl('polyline', { fill: 'none', stroke: 'var(--dlv-team-1)', 'stroke-width': 2,
          points: vs.map((v, i) => (i * 90 / (vs.length - 1)).toFixed(1) + ',' + (38 - v / mx * 34).toFixed(1)).join(' ') }));
    }
    cardsEl.append(card(uiText('累计消耗'),
      h('span', { title: uiText("精确值：{0} tokens", (Number(s.totalTokens) || 0)) }, fmtTokens(s.totalTokens)),
      S.deltaEl(S.delta(s.totalTokens, prev.totalTokens, 'count', 0, mode)),
      uiText("{0} 个统计日 · 含未满日", (Number(s.statisticalDays) || 0)), spark));
    // 卡 2 完整日日均
    cardsEl.append(card(uiText('完整日日均'),
      h('span', { title: s.fullDayAvgTokens == null ? uiText('完整日数为 0，日均不可得') : uiText("精确值：{0} tokens", Math.round(Number(s.fullDayAvgTokens) || 0)) },
        s.fullDayAvgTokens == null ? '—' : fmtTokens(s.fullDayAvgTokens)),
      S.deltaEl(S.delta(s.fullDayAvgTokens, prev.fullDayAvgTokens, 'count', 0, mode)),
      uiText("{0} 个完整日", (Number(s.fullDays) || 0)), null));
    // 卡 3 需求用量覆盖率（目标 ≥95% 状态行）
    const cov = s.coverage;
    const covStatus = cov == null ? S.TARGET_STATUS.noData : cov >= 0.95 ? S.TARGET_STATUS.met : S.TARGET_STATUS.miss;
    const covCard = card(uiText('需求用量覆盖率'), S.pct(cov),
      S.deltaEl(S.delta(cov, prev.coverage, '%', 1, mode)),
      uiText("缺失 {0} 项 · 不按零计", (Number(s.coverageMissing) || 0)), null);
    covCard.append(h('small', { class: 'target', style: '--tone:' + covStatus.tone }, uiText('目标 ≥ 95%'), h('span', null, covStatus.text)));
    cardsEl.append(covCard);
    // 卡 4 单需求消耗中位数
    // D4 修复（QA round2）：契约 §2.3 summary.medianPerRequirement 单位=token（BE 正确），
    // 卡显与 delta 均须 /1e4 换算为万口径（原型稿与交付概览 efficiency.median 同为万）；null 仍显「—」。
    const medWan = s.medianPerRequirement == null ? null : Number(s.medianPerRequirement) / 1e4;
    const medPrevWan = prev.medianPerRequirement == null ? null : Number(prev.medianPerRequirement) / 1e4;
    cardsEl.append(card(uiText('单需求消耗中位数'),
      h('span', { title: medWan == null ? uiText('无完整用量样本') : uiText('完整样本全周期用量中位数（万）') },
        medWan == null ? '—' : HDLocale.tenThousands(medWan)),
      S.deltaEl(S.delta(medWan, medPrevWan, '万', -1, mode)),
      uiText("完整用量样本 {0} / {1}", (Number(s.completeSamples) || 0), (Number(meta.sampleCompleted) || 0)), null));
  }

  /* ===== 每日消耗趋势（三模式 + 图例显隐 + 选中日联动） ===== */
  const modes = [
    { value: 'teams', label: uiText('团队对比'), title: uiText('全部团队与各团队曲线对比') },
    { value: 'total', label: uiText('总量'), title: uiText('当前筛选范围的 Token 总量') },
    { value: 'io', label: uiText('输入 / 输出'), title: uiText('输入（含缓存）与输出拆分') },
  ];
  const modeSeg = SegControl({
    ariaLabel: uiText('趋势视角'),
    options: modes,
    active: st.mode,
    onChange: v => {
      st.mode = v;
      modeSeg.querySelectorAll('button').forEach((btn, i) => {
        const active = modes[i].value === v;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
      st.hidden.clear();
      renderTrend();
    },
  });
  const legendEl = h('div', { class: 'legend tok-legend', id: 'tok-legend' });
  const chartEl = h('div', { class: 'tok-chart', id: 'tok-chart' });
  const chartNote = h('p', { class: 'tok-chartnote hint', id: 'tok-chartnote' });
  const trendSection = h('section', { class: 'tok-trend' },
    h('div', { class: 'dlv-row' }, h('h2', null, uiText('每日消耗趋势')), modeSeg), legendEl, chartEl, chartNote);

  function buildSeries() {
    const daily = (st.data && st.data.daily) || [];
    const teams = (st.data && st.data.teams) || [];
    if (st.mode === 'teams') {
      const all = { name: uiText('全部'), color: 'var(--dlv-total)', vs: daily.map(d => Number(d.total) || 0), key: null };
      const ts = teams.map((t, i) => ({
        name: t.teamName, color: S.teamColor(i, t.teamKey), key: t.teamKey,
        vs: daily.map(d => Number(((d.byTeam || {})[t.teamKey] || {}).total) || 0),
      }));
      let avail = S.filter.team ? ts.filter(t => t.key === S.filter.team) : [all].concat(ts);
      if (!avail.length) avail = [all];
      return { avail, toggle: true };
    }
    if (st.mode === 'total') {
      return { avail: [{ name: uiText('Token 总量'), color: 'var(--dlv-team-1)', vs: daily.map(d => Number(d.total) || 0) }], toggle: false, area: true, avg: 0 };
    }
    return {
      avail: [
        { name: uiText('输入（含缓存）'), color: 'var(--dlv-team-1)', vs: daily.map(d => Number(d.input) || 0) },
        { name: uiText('输出'), color: 'var(--dlv-team-2)', vs: daily.map(d => Number(d.output) || 0) },
      ], toggle: false, avg: 0,
    };
  }

  function renderTrend() {
    const daily = (st.data && st.data.daily) || [];
    legendEl.innerHTML = '';
    chartEl.innerHTML = '';
    if (!daily.length) {
      chartNote.textContent = uiText('该范围暂无已结束执行：Token 趋势按执行结束日（UTC 日）归集，在途执行不计入。');
      chartEl.append(h('div', { class: 'hint' }, uiText('该范围暂无已采集用量数据')));
      return;
    }
    const built = buildSeries();
    const avail = built.avail;
    let visible = avail.filter(a => !st.hidden.has(a.key));
    if (!visible.length) { st.hidden.clear(); visible = avail.slice(); }   // 全隐自动恢复（原型先例）
    const n = daily.length;
    const W = Math.max(chartEl.clientWidth || 640, 320), H = 235;
    const plotLeft = 62, plotRight = W - 28;
    const dx = n > 1 ? (plotRight - plotLeft) / (n - 1) : 0;
    const x = i => n > 1 ? plotLeft + i * dx : (plotLeft + plotRight) / 2;
    const peak = Math.max(...visible.flatMap(a => a.vs), 1);
    const mag = Math.pow(10, Math.floor(Math.log10(peak)));
    const yMax = [1, 2, 2.5, 5, 10].map(m => m * mag).find(v => v >= peak) || 10 * mag;
    const y = v => 202 - 174 * (Number(v) || 0) / yMax;
    const sel = st.day ? daily.findIndex(d => d.day === st.day) : -1;
    const dayLabel = d => String(d.day).slice(5).replace('-', '/');
    const sum = a => a.reduce((s, v) => s + v, 0);

    /* 图例：团队对比可显隐（aria-pressed，至少保留一条）+ 区间累计值；其余模式静态图例 + 完整日均值 */
    if (built.toggle) {
      avail.forEach((a, j) => {
        const on = visible.includes(a);
        const btn = h('button', { type: 'button', 'aria-pressed': on ? 'true' : 'false',
          title: uiText("切换{0}曲线，数值为区间累计用量", a.name),
          onclick: () => {
            if (st.hidden.has(a.key)) st.hidden.delete(a.key);
            else if (visible.length > 1) st.hidden.add(a.key);
            else st.hidden.clear();
            renderTrend();
            const btns = legendEl.querySelectorAll('button');
            if (btns[j]) btns[j].focus({ preventScroll: true });
          } },
          h('i', { style: 'background:' + a.color }), a.name + ' ', h('b', null, fmtTokens(sum(a.vs))));
        legendEl.append(btn);
      });
      legendEl.append(h('span', { class: 'tok-unit' }, uiText('单位 · Token')));
      chartNote.textContent = uiText("{0}选中日期查看明细，空心点为未满日。", (S.filter.team ? uiText('选择全部团队可对比各团队。') : uiText('图例显示区间累计，点击可显隐曲线。')));
    } else {
      avail.forEach(a => legendEl.append(h('span', { class: 'tok-legend-item' }, h('i', { style: 'background:' + a.color }), a.name)));
      const avgSeries = avail[built.avg || 0];
      const fullVs = avgSeries.vs.filter((v, i) => !daily[i].partial);
      if (fullVs.length) {
        const avg = sum(fullVs) / fullVs.length;
        legendEl.append(h('span', { class: 'tok-legend-item' }, h('em', null), (st.mode === 'io' ? uiText('完整日输入均值 ') : uiText('完整日均值 ')) + fmtTokens(avg)));
      }
      legendEl.append(h('span', { class: 'tok-unit' }, uiText('单位 · Token')));
      chartNote.textContent = uiText('悬停查看用量，选中日期可查看当日构成。空心点代表未满日，不计入日均。');
    }

    const svg = svgEl('svg', { viewBox: '0 0 ' + W + ' ' + H, width: '100%', height: H, role: 'group', 'aria-label': uiText('每日 Token 消耗趋势图') });
    // 网格线 + Y 轴刻度（fmtTokens 缩写）
    for (let j = 0; j <= 5; j++) {
      const v = yMax * j / 5, yy = y(v);
      svg.append(svgEl('path', { d: 'M' + plotLeft + ' ' + yy.toFixed(1) + 'H' + plotRight, stroke: 'var(--line)', 'stroke-width': .8 }));
      svg.append(svgEl('text', { x: plotLeft - 10, y: yy + 4, 'text-anchor': 'end', fill: 'var(--ink3)', 'font-size': 11 }, fmtTokens(v)));
    }
    // 完整日均值虚线（总量/输入输出模式）
    if (!built.toggle) {
      const avgSeries = avail[built.avg || 0];
      const fullVs = avgSeries.vs.filter((v, i) => !daily[i].partial);
      if (fullVs.length) {
        const ay = y(sum(fullVs) / fullVs.length);
        svg.append(svgEl('path', { d: 'M' + plotLeft + ' ' + ay.toFixed(1) + 'H' + plotRight, stroke: 'var(--ink3)', 'stroke-dasharray': '4 6', opacity: .75 }));
      }
    }
    // 选中日游标（虚线）
    svg.append(svgEl('path', { id: 'tok-cursor', d: 'M0 21V202', stroke: 'var(--ink3)', 'stroke-dasharray': '3 4', opacity: .7,
      transform: 'translate(' + (sel >= 0 ? x(sel) : -50) + ' 0)' }));
    // 面积（总量模式首序列）
    if (built.area && visible.length) {
      const vs = visible[0].vs;
      svg.append(svgEl('polygon', { fill: visible[0].color, opacity: .12,
        points: x(0) + ',202 ' + vs.map((v, i) => x(i).toFixed(1) + ',' + y(v).toFixed(1)).join(' ') + ' ' + x(n - 1).toFixed(1) + ',202' }));
    }
    // 折线段（未满日相邻段虚线）+ 数据点（未满日空心）+ 峰值标注
    visible.forEach(a => {
      const vs = a.vs;
      for (let i = 1; i < n; i++) {
        const partial = daily[i].partial || daily[i - 1].partial;
        svg.append(svgEl('path', {
          d: 'M' + x(i - 1).toFixed(1) + ' ' + y(vs[i - 1]).toFixed(1) + 'L' + x(i).toFixed(1) + ' ' + y(vs[i]).toFixed(1),
          stroke: a.color, 'stroke-width': 2.3, 'stroke-linecap': 'round',
          ...(partial ? { 'stroke-dasharray': '5 5' } : {}),
        }));
      }
      vs.forEach((v, i) => {
        svg.append(svgEl('circle', { cx: x(i).toFixed(1), cy: y(v).toFixed(1),
          r: i === sel ? 4.5 : daily[i].partial ? 3.6 : 2.3,
          stroke: a.color, 'stroke-width': 1.7, fill: daily[i].partial ? 'var(--surface)' : a.color }));
      });
      const pi = vs.indexOf(peak);
      if (pi >= 0) svg.append(svgEl('text', { x: x(pi).toFixed(1), y: y(peak) - 11, 'text-anchor': 'middle',
        fill: a.color, 'font-size': 12, 'font-weight': 600 }, fmtTokens(peak)));
    });
    // X 轴日期标签（隔步显示）+ 每日命中区（键盘可达，点击选中日）
    const stride = Math.max(1, Math.ceil(45 / (dx || 1)));
    daily.forEach((d, i) => {
      if ((n - 1 - i) % stride === 0) {
        svg.append(svgEl('text', { x: x(i).toFixed(1), y: 226, 'text-anchor': 'middle', fill: 'var(--ink3)', 'font-size': 12 }, dayLabel(d)));
      }
      const left = i === 0 ? 0 : x(i) - dx / 2, right = i === n - 1 ? W : x(i) + dx / 2;
      const rect = svgEl('rect', { tabindex: 0, role: 'button', 'data-i': i, 'aria-pressed': String(i === sel),
        'aria-label': dayLabel(d) + ' ' + visible.map(a => a.name + ' ' + fmtTokens(a.vs[i])).join('，'),
        x: left, y: 0, width: Math.max(right - left, 1), height: 205, fill: 'transparent', style: 'cursor:pointer' });
      rect.addEventListener('mouseenter', () => showTip(i));
      rect.addEventListener('focus', () => showTip(i));
      rect.addEventListener('mouseleave', hideTip);
      rect.addEventListener('blur', hideTip);
      rect.addEventListener('click', () => toggleDay(i));
      rect.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleDay(i); } });
      svg.append(rect);
    });
    chartEl.append(svg);
    const tip = h('div', { class: 'tok-tip', id: 'tok-tip' });
    chartEl.append(tip);

    function showTip(i) {
      const cursor = svg.querySelector('#tok-cursor');
      if (cursor) cursor.setAttribute('transform', 'translate(' + x(i) + ' 0)');
      tip.style.left = (x(i) < W / 2 ? 'auto' : '0');
      tip.style.right = (x(i) < W / 2 ? '0' : 'auto');
      tip.innerHTML = '';
      tip.append(h('small', null, dayLabel(daily[i]) + (daily[i].partial ? uiText(' · 未满日') : '') + '　Token'));
      visible.forEach(a => tip.append(h('div', null,
        h('span', null, h('i', { style: 'background:' + a.color }), a.name),
        h('b', { title: uiText("精确值：{0} tokens", (Number(a.vs[i]) || 0)) }, fmtTokens(a.vs[i])))));
    }
    function hideTip() {
      tip.innerHTML = '';
      const cursor = svg.querySelector('#tok-cursor');
      if (cursor) cursor.setAttribute('transform', 'translate(' + (sel >= 0 ? x(sel) : -50) + ' 0)');
    }
    function toggleDay(i) {
      const day = daily[i].day;
      st.day = st.day === day ? null : day;
      renderTrend(); renderBreakdown();
      reload(true);   // day 参数仅作用 topTasks/concentration（契约 §2.1），静默重请求
    }
  }

  /* ===== Token 构成（全时段或选中日；前端由 daily 派生零额外请求） ===== */
  const resetBtn = h('button', { class: 'tok-reset', type: 'button', onclick: () => { st.day = null; renderTrend(); renderBreakdown(); reload(true); } }, uiText('全时段'));
  const breakdownEl = h('div', { id: 'tok-breakdown' });
  const compSection = h('section', { class: 'tok-comp' },
    h('div', { class: 'dlv-row' }, h('h2', null, uiText('Token 构成')), resetBtn), breakdownEl);
  function renderBreakdown() {
    const daily = (st.data && st.data.daily) || [];
    const rows = st.day ? daily.filter(d => d.day === st.day) : daily;
    resetBtn.textContent = st.day ? uiText("{0}　× 清除", String(st.day).slice(5).replace('-', '/')) : uiText('全时段');
    resetBtn.disabled = !st.day;
    breakdownEl.innerHTML = '';
    const total = rows.reduce((s, d) => s + (Number(d.total) || 0), 0);
    const input = rows.reduce((s, d) => s + (Number(d.input) || 0), 0);
    const cached = rows.reduce((s, d) => s + (Number(d.cached) || 0), 0);
    const output = rows.reduce((s, d) => s + (Number(d.output) || 0), 0);
    const fresh = input - cached;
    if (!total) {
      breakdownEl.append(h('div', { class: 'hint' }, st.day ? uiText('选中日暂无已采集用量') : uiText('该范围暂无已采集用量数据')));
      return;
    }
    const segs = [
      { name: uiText('非缓存输入'), v: fresh, color: 'var(--dlv-team-1)' },
      { name: uiText('缓存读取'), v: cached, color: 'var(--dlv-team-2)' },
      { name: uiText('输出'), v: output, color: 'var(--dlv-team-3)' },
    ];
    breakdownEl.append(h('div', { class: 'sum', title: uiText("精确值：{0} tokens", total) }, fmtTokens(total), h('small', null, 'Token')));
    breakdownEl.append(h('div', { class: 'bar' }, segs.map(sg => h('div', { style: 'flex:' + Math.max(sg.v, 0) + ';background:' + sg.color, title: sg.name + ' ' + sg.v + ' tokens' }))));
    segs.forEach(sg => breakdownEl.append(h('div', { class: 'src' },
      h('span', { class: 'name' }, h('i', { class: 'dlv-dot', style: 'background:' + sg.color }), sg.name),
      h('span', { title: uiText("精确值：{0} tokens", sg.v) }, fmtTokens(sg.v)),
      h('span', null, S.pct(total ? sg.v / total : null)))));
    breakdownEl.append(h('div', { class: 'foot' }, uiText('输入缓存命中率　'),
      h('span', { class: 'green' }, S.pct(input ? cached / input : null)),
      h('br'), uiText('按缓存读取量占全部输入的比例计算')));
  }

  /* ===== 任务消耗 Top10（四排序 + 轮次尝试展开 + 行点击跳需求详情） ===== */
  const rankSel = h('select', { id: 'tok-rankBy', 'aria-label': uiText('任务排名依据'), onchange: e => { st.rankBy = e.target.value; reload(true); } },
    h('option', { value: 'total' }, uiText('按总消耗')),
    h('option', { value: 'fresh' }, uiText('按非缓存输入')),
    h('option', { value: 'out' }, uiText('按输出')),
    h('option', { value: 'retry' }, uiText('按重试消耗')));
  const scopeLabelEl = h('small', { id: 'tok-scopeLabel' });
  const concEl = h('div', { class: 'tok-concentration', id: 'tok-concentration' });
  const rankHeadEl = h('thead');
  const rankRowsEl = h('tbody', { id: 'tok-rankRows' });
  const rankTable = h('table', { id: 'tok-ranking' }, rankHeadEl, rankRowsEl);
  const topArticle = h('article', { class: 'tok-top', id: 'tok-topUsage' },
    h('div', { class: 'dlv-row' }, h('h2', null, uiText('任务消耗 Top 10')),
      h('div', { class: 'dlv-row' }, scopeLabelEl, rankSel)),
    concEl,
    h('div', { class: 'rankScroll' }, rankTable),
    h('p', { class: 'rankNote hint' }, uiText('按顶层任务 ID 归集区间内已采集的执行，含重试。占比为任务总量占所选范围总量的比例。重试已计入总量，未采集不按零计算。')));
  const RANK_COLS = [uiText('排名'), uiText('任务 / 团队'), uiText('总消耗'), uiText('占比'), uiText('非缓存输入'), uiText('缓存读取'), uiText('输出'), uiText('缓存命中率'), uiText('重试消耗'), uiText('明细')];
  const SORT_IDX = { total: 2, fresh: 4, out: 6, retry: 8 };
  const KIND_LABEL = { first: uiText('首轮'), continue: uiText('续轮'), rework: uiText('返工轮'), retry: uiText('重试') };
  function renderTop() {
    const data = st.data || {};
    const top = data.topTasks || [];
    const conc = data.concentration || {};
    const meta = data.meta || {};
    scopeLabelEl.textContent = meta.scopeLabel || '';
    rankSel.value = st.rankBy;
    concEl.innerHTML = '';
    [[uiText('已采集任务'), uiText("{0} 项", (Number(conc.collectedTasks) || 0))],
     [uiText('榜内总消耗'), fmtTokens(conc.topTotalTokens)],
     [uiText('榜内占比'), S.pct(conc.topShare)],
     [uiText('全范围重试占比'), S.pct(conc.retryShare)]].forEach(([k, v]) => concEl.append(h('span', null, k, h('b', null, v))));
    rankHeadEl.innerHTML = '';
    rankHeadEl.append(h('tr', null, RANK_COLS.map((c, i) => h('th', {
      class: i === SORT_IDX[st.rankBy] ? 'sortcol' : '', scope: 'col',
    }, c + (i === SORT_IDX[st.rankBy] ? ' ↓' : '')))));
    rankRowsEl.innerHTML = '';
    if (!top.length) {
      rankRowsEl.append(h('tr', null, h('td', { colspan: 10 },
        st.rankBy === 'retry' ? uiText('该范围没有重试消耗') : uiText('该范围暂无已采集用量任务'))));
      return;
    }
    const teams = data.teams || [];
    top.forEach((v, i) => {
      const ti = teams.findIndex(t => t.teamKey === v.teamKey);
      const dateLabel = v.firstFinishedAt ? String(v.firstFinishedAt).slice(5, 10).replace('-', '/') : '—';
      const amt = (k, val) => h('td', { class: st.rankBy === k ? 'sortcol' : '', title: uiText("精确值：{0} tokens", (Number(val) || 0)) },
        k === 'retry' && !val ? '0' : fmtTokens(val));
      const detailId = 'tok-job-' + i;
      const expandBtn = h('button', { type: 'button', 'aria-expanded': 'false', 'aria-controls': detailId,
        onclick: () => {
          const row = document.getElementById(detailId);
          if (!row) return;
          row.hidden = !row.hidden;
          expandBtn.setAttribute('aria-expanded', row.hidden ? 'false' : 'true');
          expandBtn.textContent = row.hidden ? uiText('展开 ＋') : uiText('收起 −');
          expandBtn.closest('tr').classList.toggle('openRow', !row.hidden);
        } }, uiText('展开 ＋'));
      const tr = h('tr', { tabindex: 0, title: uiText("进入需求详情：{0}", v.code),
        onclick: e => { if (e.target.closest('button')) return; navigate(reqDetailPath({ id: v.code, projectId: v.projectId })); },
        onkeydown: e => { if (e.key === 'Enter' && !e.target.closest('button')) navigate(reqDetailPath({ id: v.code, projectId: v.projectId })); } },
        h('td', null, h('span', { class: 'pos' + (i < 3 ? ' lead' : '') }, String(i + 1))),
        h('td', null, h('span', { class: 'title' }, v.title || v.code),
          h('small', null, h('span', null, S.teamDot(ti >= 0 ? ti : 0, v.teamKey), v.teamName || '—'), v.code + '　' + dateLabel)),
        amt('total', v.totalTokens),
        h('td', null, S.pct(v.share)),
        amt('fresh', v.freshTokens),
        amt('cache', v.cachedTokens),
        amt('out', v.outputTokens),
        h('td', null, S.pct(v.cacheHitRate)),
        amt('retry', v.retryTokens),
        h('td', null, expandBtn));
      rankRowsEl.append(tr);
      // 展开明细行：任务编号 · N 轮 · 重试 N 次 · 总计原始整数 + attempts 四列网格
      const detailRow = h('tr', { id: detailId, hidden: true },
        h('td', { colspan: 10, class: 'detail' },
          h('div', { class: 'rank-detail' },
            uiText("{0}　·　{1} 轮　·　重试 {2} 次　·　总计 {3} Token", v.code, (Number(v.rounds) || 0), (Number(v.retries) || 0), (Number(v.totalTokens) || 0).toLocaleString(HDLocale.tag)),
            v.truncated ? h('div', { class: 'hint' }, uiText('明细超出 50 条守卫，已截断展示')) : null,
            h('div', { class: 'attempts' },
              h('span', null, uiText('轮次与执行')), h('span', null, uiText('Token 用量')), h('span', null, uiText('任务内占比')), h('span', null, uiText('类型')),
              (v.attempts || []).flatMap(a => [
                h('div', null, a.label),
                h('div', null, a.tokens == null ? '—' : Number(a.tokens).toLocaleString(HDLocale.tag)),
                h('div', null, S.pct(a.share)),
                h('div', null, KIND_LABEL[a.kind] || a.kind),
              ])))));
      rankRowsEl.append(detailRow);
    });
  }

  /* ===== 按产线比较 Token 用量与成本（details 展开；团队×六指标） ===== */
  const LINE_METRICS = [
    { key: 'median', label: uiText('单需求中位数'), unit: '万', better: -1, definition: uiText('完整样本全周期 Σtotal 中位数（winning 团队归属）') },
    { key: 'u90', label: uiText('单需求 P90'), unit: '万', better: -1, definition: uiText('完整样本全周期用量第 90 百分位') },
    { key: 'cacheHit', label: uiText('输入缓存命中率'), unit: '%', better: 1, definition: uiText('Σcached ÷ Σinput（用量加权）；input=0 → —') },
    { key: 'redoShare', label: uiText('返工 Token 占比'), unit: '%', better: -1, definition: uiText('返工轮（continue-modify）归属执行用量 ÷ 样本总量；返工用量不自动视为浪费') },
    { key: 'wasteShare', label: uiText('确认无效占比'), unit: '%', better: -1, available: false, unavailableReason: uiText('无调用级「审核确认重复/无效空转」标签，不可得') },
    { key: 'coverage', label: uiText('用量覆盖率'), unit: '%', better: 1, definition: uiText('全部执行用量齐全需求 ÷ 完成需求') },
  ];
  const lineColsEl = h('thead');
  const lineRowsEl = h('tbody');
  const lineDetails = h('details', { class: 'tok-tokentable', id: 'tok-tokentable' },
    h('summary', null, uiText('按产线比较 Token 用量与成本')),
    h('div', { class: 'table' }, h('table', null, lineColsEl, lineRowsEl)),
    h('p', { class: 'hint' }, uiText('按完整需求全周期汇总，缓存属于输入。返工用量不自动视为浪费。')));
  function renderLines() {
    const rows = (st.data && st.data.lineComparison) || [];
    const teams = (st.data && st.data.teams) || [];
    const mode = S.filter.toneMode;
    lineColsEl.innerHTML = '';
    lineColsEl.append(h('tr', null, h('th', { scope: 'col' }, uiText('团队')),
      LINE_METRICS.map(m => h('th', { scope: 'col', title: (m.available === false ? m.unavailableReason : m.definition) + (m.better === -1 ? uiText(' · 越低越好') : '') }, m.label))));
    lineRowsEl.innerHTML = '';
    teams.forEach((team, ti) => {
      const row = rows.find(r => r.teamKey === team.teamKey);
      const tr = h('tr', null, h('th', { scope: 'row' }, h('div', { class: 'name' }, S.teamDot(ti, team.teamKey), team.teamName)));
      LINE_METRICS.forEach(m => {
        if (m.available === false) {
          tr.append(h('td', { title: m.unavailableReason }, h('div', { class: 'cell' },
            h('span', { class: 'val' }, '—'), h('span', { class: 'diff' }, h('span', { class: 'dlv-na' }, '—')))));
          return;
        }
        const c = ((row || {}).metrics || {})[m.key] || { value: null, prev: null, sample: 0 };
        tr.append(h('td', null, h('div', { class: 'cell' },
          h('span', { class: 'val', title: uiText("样本 {0}", (c.sample || 0)) }, S.fmt(c.value, m.unit)),
          h('span', { class: 'diff' }, S.deltaEl(S.delta(c.value, c.prev, m.unit, m.better, mode))))));
      });
      lineRowsEl.append(tr);
    });
  }

  /* ===== 数据区骨架与 paint ===== */
  const grid = h('div', { class: 'tok-grid' }, trendSection, compSection);
  const bodyHost = h('div', { class: 'tok-body' });
  const skeleton = [cardsEl, grid, topArticle, lineDetails];
  section.append(head, cardsEl, grid, topArticle, lineDetails, bodyHost);
  function setSkeletonVisible(v) { skeleton.forEach(el => { el.style.display = v ? '' : 'none'; }); }

  function paint() {
    try {
      section.classList.toggle('noDiff', !S.filter.showDelta);
      const copyReady = !st.loading && !st.error && !!st.data;
      copyBtn.disabled = !copyReady;
      copyBtn.title = copyReady ? uiText('复制当前范围用量摘要（原始整数，可直接粘贴到周报）') : uiText('数据加载成功后可复制用量摘要');
      if (st.loading && !st.data) {
        setSkeletonVisible(false);
        bodyHost.innerHTML = '';
        bodyHost.append(Loading(uiText('Token 概览加载中…')));
        section.setAttribute('data-loaded', 'false');
        return;
      }
      if (st.error) {
        setSkeletonVisible(false);
        bodyHost.innerHTML = '';
        bodyHost.append(ErrorState({ title: uiText('Token 概览加载失败'), detail: st.error, onRetry: () => reload() }));
        section.setAttribute('data-loaded', 'false');
        return;
      }
      if (!st.data) return;
      setSkeletonVisible(true);
      bodyHost.innerHTML = '';
      stampEl.textContent = uiText("数据截至 {0}", chartGeneratedLabel(st.data.generatedAt));
      if (st.refreshError) {
        bodyHost.append(h('div', { class: 'hint tok-refresh-error', role: 'alert' },
          uiText("自动刷新失败（{0}），展示最近成功数据 ", st.refreshError),
          h('button', { class: 'btn sm', type: 'button', onclick: () => reload() }, uiText('重试'))));
      }
      renderCards(); renderTrend(); renderBreakdown(); renderTop(); renderLines();
      section.setAttribute('data-loaded', 'true');
    } catch (e) {
      // 渲染异常兜底（旧模块先例）：绝不阻塞总览其余内容
      console.warn(uiText('Token 概览区域渲染异常，区域降级'), e);
      setSkeletonVisible(false);
      bodyHost.innerHTML = '';
      bodyHost.append(h('div', { class: 'hint' }, uiText("Token 概览区域渲染异常（{0}），总览其余内容不受影响，刷新页面可重试", (e && e.message ? e.message : uiText('未知错误')))));
      section.setAttribute('data-loaded', 'false');
    }
  }

  /* 仅重请求本端点 + 重渲染本区域；silent=true 保留旧数据展示直至新数据到达（自动刷新/排序/选中日） */
  function reload(silent) {
    const r = S.range(S.filter.preset, S.filter.customStart, S.filter.customEnd);
    const reqLabel = S.PRESET_LABELS[S.filter.preset] || S.filter.preset;
    if (!silent) { st.loading = true; st.error = null; }
    st.refreshError = null;
    st.preset = S.filter.preset;
    st.seq += 1;
    const mySeq = st.seq;
    if (!silent) paint();
    API.getTokenInsight(pid, r.since, r.until, S.filter.team || undefined, st.rankBy, st.day || undefined).then(data => {
      if (mySeq !== st.seq || !section.isConnected || state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期 Token 概览响应：范围或项目已切换'), pid, '→', state.projectId);
        return;
      }
      st.data = HDLocale.metrics(data); st.loadedLabel = reqLabel; st.loading = false; st.error = null;
      S.refreshTeamOptions(st.data.teams);
      paint();
    }).catch(e => {
      if (mySeq !== st.seq || !section.isConnected || state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期 Token 概览错误响应：范围或项目已切换'), pid, '→', state.projectId);
        return;
      }
      st.loading = false;
      if (silent && st.data) { st.refreshError = (e && e.message) || uiText('未知错误'); paint(); }
      else { st.error = (e && e.message) || uiText('未知错误'); paint(); }
    });
  }

  /* ===== 自动刷新（5 分钟静默；路由离开/项目切换即停；hdFreeze=1 停定时器） ===== */
  /* REQ-2026-1743 P1-C：同构脚手架收敛至 sectionAutoLifecycle（共享定义在 views-delivery-overview.js，
     加载序在前——与 HD_DLV_TOK 同源消费先例；差异点经参数注入，语义逐字一致） */
  sectionAutoLifecycle({
    section, pid, S,
    onSilentTick: () => reload(true),
    // 团队/范围变更：day 选中重置（契约 §4.3），两模块各自重请求
    onFilterChange: () => { st.day = null; st.hidden.clear(); reload(); },
    onDisplayChange: () => paint(),
    onResizePaint: () => { if (st.data) renderTrend(); },
  });

  paint();      // 先渲染 Loading 态
  reload();     // 默认近 8 天首次请求（仅本端点）
  // 挂载后按真实宽度重绘趋势（首绘时 section 尚未入 DOM，clientWidth 为 0 回落 640）
  requestAnimationFrame(() => { if (section.isConnected && st.data) renderTrend(); });
  return section;
}
