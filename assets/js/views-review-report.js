/* ============================================================
   复盘报告结构化渲染（REQ-2026-1471）：元信息卡 → 时间瀑布流 → worker 汇总 → 节点明细
   唯一契约：docs/design/2026-12-12-req-2026-1471-review-structured-report.md §2（数据）/§5（展示）
   数据源 = agent_review.timeline（BFF 从 Task API 确定性组装，非 LLM 产出）；
   timeline 缺失/版本不符时由调用方 views-agent-review.js 回落 pre-wrap 纯文本，本文件不参与。
   本文件纯渲染：不发请求、不写状态、不渲染任何复盘触发按钮（hideTrigger 边界天然满足）。
   加载序：views-overview.js（复用 fmtReqTime）之后、views-agent-review.js（调用方）之前。
   REQ-2026-1686：renderReviewTimeline 新增可选第二参 evidenceRows（按角色证据行，契约 §6.2/§8.4）——
   提供时 worker 汇总五列后追加「调用次数/调用耗时/失败数」三证据列（null 显「未知」，真实 0 显「0」，
   与 executeMs 分列展示绝不混算）；缺省时输出逐字节不变。证据请求归 views-agent-review.js，本文件边界不破。
   ============================================================ */

/** 时长格式化（设计 §5.4）：null → '—'；h>0 → 1h24m22s；m>0 → 8m35s；否则 → 51s/0s。
    命名偏差说明：设计 §5.1 拟暴露全局 fmtDur(ms)，但 views-cicd.js:8 已有同名全局函数
    （「X 分 XX 秒」口径，加载序在本文件之后，会全局覆盖）——为不触碰 CICD 视图（范围边界），
    按 §5.1「rv 前缀防全局碰撞」原则改私有名 rvFmtDur，§5.4 格式语义逐字保留 */
function rvFmtDur(ms) {
  if (typeof ms !== 'number' || !isFinite(ms)) return '—';
  const t = Math.max(0, Math.floor(ms));
  const h = Math.floor(t / 3600000);
  const m = Math.floor((t % 3600000) / 60000);
  const s = Math.floor((t % 60000) / 1000);
  if (h > 0) return h + 'h' + m + 'm' + s + 's';
  if (m > 0) return m + 'm' + s + 's';
  return s + 's';
}

/* ---------- 私有辅助（rv 前缀防全局碰撞） ---------- */

/** 占比展示（设计 §5.4）：整数不带小数点（如图 1「44%」），否则 1 位小数 */
function rvPct(v) {
  if (typeof v !== 'number' || !isFinite(v)) return '—';
  return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + '%';
}

/** 节点状态 → 徽标色调（设计 §5.3：completed→green / failed→red / cancelled→gray / 其余→cyan） */
function rvStatusTone(status) {
  if (status === 'completed') return 'green';
  if (status === 'failed') return 'red';
  if (status === 'cancelled') return 'gray';
  return 'cyan';
}

/** 段标题（12px ink3，无 ALL-CAPS 装饰） */
function rvSecTitle(text, ic) {
  return h('div', { class: 'rv-sec-title', style: ic ? 'display:flex;align-items:center;gap:6px' : null }, ic ? icon(ic, 16) : null, text);
}

/** 段全文提示：瀑布流窄段 title 兜底（「等待段 第k轮 · 起 → 止 · 时长」） */
function rvSegText(kindLabel, round, seg) {
  const start = seg.start ? fmtReqTime(seg.start) : '—';
  const end = seg.end ? fmtReqTime(seg.end) : uiText('未闭合');
  return uiText("{0} 第{1}轮 · {2} → {3} · {4}", kindLabel, round, start, end, rvFmtDur(seg.durationMs));
}

/** ① 元信息卡（设计 §5.3）：3 列 × 2 行，任务号/开始/结束/总耗时/节点完成数 n/m/阻塞次数 */
function rvMetaCard(meta) {
  const item = (label, valueNode, extraClass) => h('div', { class: 'rv-meta-item' },
    h('div', { class: 'rv-meta-label' }, label),
    h('div', { class: 'rv-meta-value' + (extraClass ? ' ' + extraClass : '') }, valueNode));
  const blocked = typeof meta.blockedCount === 'number' ? meta.blockedCount : 0;
  let idNode;
  if (meta.taskId) {
    idNode = copyChip(meta.taskId);
    idNode.style.fontSize = '12px';
    idNode.style.maxWidth = '100%'; // 芯片约束在格内，防复制图标溢入邻格
  } else {
    idNode = h('span', { class: 'mono' }, '—');
  }
  const nDone = meta.nodeCompleted != null ? meta.nodeCompleted : '—';
  const nTotal = meta.nodeTotal != null ? meta.nodeTotal : '—';
  return h('div', { class: 'rv-meta' },
    item(uiText('任务号'), idNode),
    item(uiText('开始时间'), h('span', { class: 'mono' }, fmtReqTime(meta.startedAt))),
    item(uiText('结束时间'), h('span', { class: 'mono' }, fmtReqTime(meta.endedAt))),
    item(uiText('总耗时'), h('span', { class: 'mono' }, rvFmtDur(meta.durationMs))),
    item(uiText('节点完成数'), h('span', { class: 'mono' }, nDone + '/' + nTotal)),
    item(uiText('阻塞次数'), h('span', { class: 'mono' }, String(blocked)), blocked > 0 ? 'warn' : ''));
}

/** 收集节点全部已闭合段（附轮次/类别）；未闭合段（end=null）不参与瀑布流定位（设计 §5.3） */
function rvClosedSegs(node) {
  const out = [];
  const kinds = [['wait', 'wait', uiText('等待段')], ['execute', 'exec', uiText('执行段')], ['accept', 'accept', uiText('验收段')]];
  (Array.isArray(node.rounds) ? node.rounds : []).forEach(r => {
    kinds.forEach(([key, cls, label]) => {
      const seg = r[key];
      if (!seg || !seg.start || !seg.end) return;
      const startMs = Date.parse(seg.start);
      const endMs = Date.parse(seg.end);
      if (isNaN(startMs) || isNaN(endMs)) return;
      const durationMs = typeof seg.durationMs === 'number' ? seg.durationMs : Math.max(0, endMs - startMs);
      out.push({ cls, label, round: r.round, seg, startMs, endMs, durationMs });
    });
  });
  return out;
}

/** ② 时间瀑布流（设计 §5.3）：全局时间轴（meta 窗口），缺失退化为行内归一化；
    灰=等待 / 蓝=执行 / 黄=验收；标签仅段宽 ≥12% 时渲染（防重叠），窄段 title 全文兜底 */
function rvWaterfall(tl) {
  const meta = tl.meta || {};
  const nodes = Array.isArray(tl.nodes) ? tl.nodes : [];
  const t0 = Date.parse(meta.startedAt);
  const t1 = Date.parse(meta.endedAt);
  const globalOk = !isNaN(t0) && !isNaN(t1) && typeof meta.durationMs === 'number' && meta.durationMs > 0;
  const legend = h('div', { class: 'rv-legend' },
    h('span', { class: 'rv-legend-item' }, h('span', { class: 'rv-swatch wait' }), uiText('等待')),
    h('span', { class: 'rv-legend-item' }, h('span', { class: 'rv-swatch exec' }), uiText('执行')),
    h('span', { class: 'rv-legend-item' }, h('span', { class: 'rv-swatch accept' }), uiText('验收')));
  const rows = nodes.map(n => {
    const segs = rvClosedSegs(n);
    let w0 = t0;
    let wspan = globalOk ? meta.durationMs : 0;
    if (!globalOk && segs.length) {
      // 行内归一化：本节点首轮首段 start 至末轮末段 end
      w0 = Math.min.apply(null, segs.map(s => s.startMs));
      const w1 = Math.max.apply(null, segs.map(s => s.endMs));
      wspan = Math.max(1, w1 - w0);
    }
    const track = h('div', { class: 'rv-track' });
    if (!wspan) {
      track.append(h('span', { class: 'rv-track-empty' }, uiText('无时间数据')));
    } else {
      segs.forEach(s => {
        let left = ((s.startMs - w0) / wspan) * 100;
        let width = (s.durationMs / wspan) * 100;
        left = Math.min(100, Math.max(0, left));
        width = Math.min(100 - left, Math.max(0, width));
        const el = h('div', {
          class: 'rv-seg ' + s.cls,
          title: rvSegText(s.label, s.round, s.seg),
          style: 'left:' + left.toFixed(3) + '%;width:' + width.toFixed(3) + '%',
        });
        // 时长标签防重叠：仅段宽 ≥12% 渲染段内标签，窄段以 title 全文兜底
        if (width >= 12) el.append(h('span', { class: 'rv-seg-label' }, rvFmtDur(s.durationMs)));
        track.append(el);
      });
    }
    return h('div', { class: 'rv-wf-row' },
      h('div', { class: 'rv-wf-label' },
        h('div', { class: 'rv-wf-name', title: n.title || '' }, n.title || uiText('（未命名）')),
        h('div', { class: 'rv-wf-badges' },
          n.role ? badge(n.role, 'gray') : null,
          badge(n.status || uiText('未知'), rvStatusTone(n.status))),
        h('div', { class: 'rv-wf-id' }, n.shortId || '')),
      track);
  });
  const wrap = h('div', null, legend,
    rows.length ? h('div', { class: 'rv-wf' }, rows)
      : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无节点数据')));
  if (tl.degraded) {
    wrap.append(h('div', { class: 'rv-degraded', title: (Array.isArray(tl.notes) ? tl.notes : []).join('\n') },
      uiText('部分时间数据由任务时间戳推导（事件证据缺失），详见节点明细')));
  }
  return wrap;
}

/** REQ-2026-1686 证据列数值展示（契约 §6.2）：null/非有限数 → 「未知」（绝不记 0）；真实 0 → 「0」。
    与执行时长列 rvFmtDur 的「—」口径区分：证据未知用中文「未知」（占位符契约锁定） */
function rvEvNum(v) { return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : uiText('未知'); }
function rvEvDur(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return uiText('未知');
  if (v >= 0 && v < 1000) return Math.round(v) + 'ms'; // 亚秒级保留 ms 精度，避免抹成 0s 误读为零
  return rvFmtDur(v);
}

/** ③ worker 汇总（设计 §5.3）：五列固定布局表 + 平涂占比条（不复用 .pbar 渐变）；
    0 节点行整行弱化；行序由 BFF 契约保证（「其它」恒最后），前端原样渲染。
    REQ-2026-1686：可选第二参 evidenceRows（ReviewEvidenceDto.roles，userId/role 与 TimelineWorker 同键）——
    提供时五列后追加「调用次数/调用耗时/失败数」三证据列（契约 §6.2：证据指标与 executeMs 分列，绝不覆盖/混算）；
    缺省（undefined）时五列布局/文案/占比条逐字节不变（AC5）。无匹配证据行的成员三列显「未知」 */
function rvWorkers(tl, evidenceRows) {
  const workers = Array.isArray(tl.workers) ? tl.workers : [];
  if (!workers.length) return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无 worker 数据'));
  const withEv = Array.isArray(evidenceRows);
  const evByUser = new Map();
  const evByRole = new Map();
  if (withEv) {
    evidenceRows.forEach(r => {
      if (!r || typeof r !== 'object') return;
      if (r.userId) evByUser.set(String(r.userId), r);
      if (r.role) evByRole.set(String(r.role), r);
    });
  }
  const cols = [
    h('col', { style: 'width:27%' }), h('col', { style: 'width:15%' }),
    h('col', { style: 'width:17%' }), h('col', { style: 'width:23%' }),
    h('col', { style: 'width:18%' }),
  ];
  const heads = [uiText('角色'), uiText('节点'), uiText('执行时长'), uiText('占比'), uiText('最长单节点')];
  if (withEv) {
    // 八列宽度：五列基础等比压缩，证据三列合计 26%，总和仍 100%
    cols.splice(0, cols.length,
      h('col', { style: 'width:20%' }), h('col', { style: 'width:11%' }),
      h('col', { style: 'width:13%' }), h('col', { style: 'width:17%' }),
      h('col', { style: 'width:13%' }),
      h('col', { style: 'width:9%' }), h('col', { style: 'width:9%' }),
      h('col', { style: 'width:8%' }));
    heads.push(uiText('调用次数'), uiText('调用耗时'), uiText('失败数'));
  }
  return h('table', { class: 'rv-workers' },
    h('colgroup', null, cols),
    h('thead', null, h('tr', null, heads.map(t => h('th', null, t)))),
    h('tbody', null, workers.map(w => {
      const zero = !(w.nodeCount > 0);
      const pct = typeof w.sharePct === 'number' ? Math.max(0, Math.min(100, w.sharePct)) : 0;
      const tr = h('tr', { class: zero ? 'zero' : '' },
        h('td', { title: w.role || '' }, w.role || uiText('其它')),
        h('td', null, uiText("{0} 个节点", (w.nodeCount || 0))),
        h('td', { class: 'mono' }, rvFmtDur(w.executeMs || 0)),
        h('td', null, h('div', { class: 'rv-share' },
          h('span', { class: 'rv-share-num' }, rvPct(w.sharePct)),
          h('span', { class: 'rv-share-bar' },
            h('span', { class: 'rv-share-fill', style: 'width:' + pct + '%' })))),
        h('td', { class: 'mono', title: w.maxNodeTitle || '' }, rvFmtDur(w.maxNodeExecuteMs || 0)));
      if (withEv) {
        const ev = evByUser.get(String(w.userId)) || evByRole.get(String(w.role)) || null;
        tr.append(
          h('td', { class: 'mono' }, rvEvNum(ev && ev.calls)),
          h('td', { class: 'mono' }, rvEvDur(ev && ev.totalDurationMs)),
          h('td', { class: 'mono' }, rvEvNum(ev && ev.failedCalls)));
      }
      return tr;
    })));
}

/** 逐轮段行（设计 §5.3）：「等待段 第 k 轮 · 起 → 止 · 时长」；
    end=null → 未闭合；basis=none → 无事件证据；basis=subtask → 行尾（推导）+ title 兜底说明 */
function rvRoundLine(kindLabel, round, seg) {
  if (!seg || seg.basis === 'none' || (!seg.start && !seg.end)) {
    return h('div', { class: 'rv-round-line none' }, uiText("{0} 第{1}轮 · 无事件证据", kindLabel, round));
  }
  const start = seg.start ? fmtReqTime(seg.start) : '—';
  const end = seg.end ? fmtReqTime(seg.end) : uiText('未闭合');
  const inferred = seg.basis === 'subtask';
  return h('div', {
    class: 'rv-round-line',
    title: inferred ? uiText('该段事件证据缺失，端点由任务时间戳推导（执行段含验收时间）') : null,
  },
    h('span', null, uiText("{0} 第{1}轮 · ", kindLabel, round)),
    h('span', { class: 'mono' }, start + ' → ' + end),
    h('span', null, ' · '),
    h('span', { class: 'mono' }, rvFmtDur(seg.durationMs)),
    inferred ? h('span', { class: 'infer' }, uiText('（推导）')) : null);
}

/** ④ 节点明细卡片（设计 §5.3）：头部名称 + 完整 ID（copyChip）；
    元行 状态/角色/创建/更新/事件条数（间隔符「·」仅此处数据串使用）；逐轮三段行 */
function rvNodeCard(n) {
  const idChip = copyChip(n.subTaskId || '—');
  idChip.style.fontSize = '11px';
  idChip.style.color = 'var(--ink3)';
  if (idChip.firstChild && idChip.firstChild.style) idChip.firstChild.style.maxWidth = 'none'; // 完整 ID 展示
  const parts = [
    badge(n.status || uiText('未知'), rvStatusTone(n.status)),
    n.role ? badge(n.role, 'gray') : null,
    h('span', null, uiText("创建 {0}", fmtReqTime(n.createdAt))),
    h('span', null, uiText("更新 {0}", fmtReqTime(n.updatedAt))),
    h('span', null, uiText("事件 {0} 条", (n.eventCount || 0))),
  ];
  if (n.blockedCount > 0) parts.push(h('span', { class: 'warn' }, uiText("阻塞 {0} 次", n.blockedCount)));
  const metaRow = h('div', { class: 'rv-node-meta' });
  parts.forEach(p => {
    if (!p) return;
    // 分隔符与后随数据同组 nowrap，换行时不产生孤行「·」
    if (metaRow.childNodes.length) metaRow.append(h('span', { class: 'rv-meta-group' }, h('span', { class: 'sep' }, '·'), p));
    else metaRow.append(p);
  });
  const rounds = (Array.isArray(n.rounds) ? n.rounds : []).map(r =>
    h('div', { class: 'rv-round' },
      rvRoundLine(uiText('等待段'), r.round, r.wait),
      rvRoundLine(uiText('执行段'), r.round, r.execute),
      rvRoundLine(uiText('验收段'), r.round, r.accept)));
  return h('div', { class: 'rv-node' },
    h('div', { class: 'rv-node-h' },
      h('span', { class: 'rv-node-name' }, n.title || uiText('（未命名）')),
      idChip),
    metaRow,
    rounds.length ? h('div', { class: 'rv-rounds' }, rounds) : null);
}

/** 四段结构化渲染入口（views-agent-review.js success 分支调用）：
    元信息卡 → 时间瀑布流 → worker 汇总 → 节点明细；诊断文本区由调用方追加。
    调用方已做 version/meta/nodes 判空防御；此处逐字段防御，渲染不抛错。
    REQ-2026-1686：可选第二参 evidenceRows 透传 rvWorkers（证据到达后由调用方以 roles 重调挂接三列；
    缺省 undefined → 现有输出逐字节不变，契约 §6.2/§8.4） */
function renderReviewTimeline(tl, evidenceRows) {
  const nodes = Array.isArray(tl.nodes) ? tl.nodes : [];
  return h('div', { class: 'rv-report' },
    h('section', null, rvSecTitle(uiText('任务概况')), rvMetaCard(tl.meta || {})),
    h('section', null, rvSecTitle(uiText('时间瀑布流'), 'hd-waterfall'), rvWaterfall(tl)),
    h('section', null, rvSecTitle(uiText('Worker 汇总')), rvWorkers(tl, evidenceRows)),
    h('section', null, rvSecTitle(uiText('节点明细')),
      nodes.length ? h('div', null, nodes.map(rvNodeCard))
        : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无节点数据'))));
}