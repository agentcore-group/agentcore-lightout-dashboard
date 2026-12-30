/* ============================================================
   REQ-2026-1774 · 产线观测 E05：TL 职责基线与行为差异（E00 观测页新页签）
   契约唯一来源：BE 任务室公布 api-contract-and-design.md §6（基线 712dfdd4，已对齐）。
   承载：views-production-observation.js「TL 职责差异」页签复用本视图（Views.tlDuty），
   共享 E00 执行选择上下文（sel.reqCode）；行为分析按需求口径（executions[]），
   职责基线按「项目 × 团队」版本维护（独立团队选择器）。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   范围（父任务 AC3/AC4 为本端验收）：
   - 行为分布：以「去重行为事件数」呈现并明示「非工时占比」（notWorkTimeRatio/distributionNote）；未知单列。
   - 提示列表：每条含角色/时间/证据引用/规则版本/可能解释，可标注 合理兜底/职责偏离/误判（developer）。
   - 无职责基线的执行：只展示行为分布，不出提示（AC3）。
   - 汇总：命中执行数／可判定执行数（同一执行多次命中只计一次，服务端 DISTINCT，前端只渲染）。
   - 异步语义分类失败/降级：确定性行为数据仍完整可用（AC4）；未知事件 semanticState 单独标注。
   - 职责基线按团队版本维护界面（八类含「未知」，unknown.enabled 恒 false；canManage 编辑生成新版本）。
   - 显式动作：归集行为数据 / 语义分类（developer，沿用 E00 显式按钮范式，不自动触发）。
   - E06 版本对比不在本项。

   复用：ui.js h()/badge()/panel()/table()/emptyState()/select()/modal()/toast()/copyChip()；
   views-review-evidence.js 三态徽标 rveLevelBadge()（执行「可判定」yes/no/unknown）/计数 rveNum()（prodObs 同载）；
   views-requirements.js fmtReqTime()（reqList bundle 附带）。深浅主题走既有 CSS 变量，零新增 CSS 文件。

   纪律：只读观测 + 显式写（基线维护/归集/语义分类/提示标注）；缺失「—/未知」不造数；
   服务端权限过滤为权威，前端不本地预判存在性/权限；沿用既有权限模型与项目隔离。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 八类职责（含「未知」）：键 → 中文标签（契约 §1，顺序冻结） ---------- */
const TD_DUTIES = [
  { key: 'intent',           label: uiText('意图理解') },
  { key: 'dispatch',         label: uiText('派单协调') },
  { key: 'code_reading',     label: uiText('代码阅读') },
  { key: 'tech_review',      label: uiText('技术评审') },
  { key: 'compile_test',     label: uiText('编译测试') },
  { key: 'env_debug',        label: uiText('环境排障') },
  { key: 'delivery_summary', label: uiText('交付总结') },
  { key: 'unknown',          label: uiText('未知') },
];
const TD_DUTY_LABEL = TD_DUTIES.reduce((m, d) => (m[d.key] = d.label, m), {});
/* 分布表展示的七类已知职责（「未知」单列，不混入七类行） */
const TD_KNOWN_DUTIES = TD_DUTIES.filter(d => d.key !== 'unknown');

/* ---------- 提示标注三态（人工裁决，契约 §6.7）：键 → 中文标签 + 徽标色调 ---------- */
const TD_ANNOTATIONS = [
  { key: 'reasonable_fallback', label: uiText('合理兜底'), tone: 'green' },
  { key: 'deviation',           label: uiText('职责偏离'), tone: 'red' },
  { key: 'misjudgment',         label: uiText('误判'),     tone: 'gray' },
];
const TD_ANNOTATION_META = TD_ANNOTATIONS.reduce((m, a) => (m[a.key] = a, m), {});

/* ---------- 未知事件语义分类态（契约 §5 semantic_state）：键 → 中文标签 + 色调 ---------- */
const TD_SEMANTIC_STATE = {
  none:        { label: uiText('待分类'), tone: 'gray' },
  pending:     { label: uiText('分类中'), tone: 'cyan' },
  done:        { label: uiText('已分类'), tone: 'green' },
  failed:      { label: uiText('分类失败'), tone: 'amber' },
  unavailable: { label: uiText('未配置'), tone: 'gray' },
};

/* ---------- 展示格式化（缺失 = null/非有限数 → 「未知」，绝不记 0；复用证据计数口径 rveNum） ---------- */
function tdNum(v) {
  if (typeof rveNum === 'function') return rveNum(v);
  return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : uiText('未知');
}
function tdDutyLabel(key) { return TD_DUTY_LABEL[key] || key || uiText('未知'); }
/* 三态徽标（复用 views-review-evidence.js rveLevelBadge；非法/缺失按 unknown 兜底） */
function tdLevelBadge(state) {
  if (typeof rveLevelBadge === 'function') return rveLevelBadge(state);
  const m = { yes: [uiText('是'), 'green'], no: [uiText('否'), 'gray'], unknown: [uiText('未知'), 'amber'] }[state] || [uiText('未知'), 'amber'];
  return badge(m[0], m[1]);
}
/* 语义分类态徽标（非法按 none 兜底） */
function tdSemanticStateBadge(state) {
  const m = TD_SEMANTIC_STATE[state] || TD_SEMANTIC_STATE.none;
  return badge(m.label, m.tone);
}

/* ==================== 纯渲染层（契约 DTO 直消费，可独立测试） ==================== */

/** 汇总块（契约 summary）：命中执行数／可判定执行数／总执行数。缺失显「未知」不记 0。
    summary = { hitExecutions, determinableExecutions, totalExecutions } */
function tdSummaryBlock(summary) {
  const s = (summary && typeof summary === 'object') ? summary : {};
  const cell = (label, v, tip) => h('div', { style: 'flex:1;min-width:140px', title: tip || null },
    h('div', { class: 'dim', style: 'font-size:11.5px;margin-bottom:2px' }, label),
    h('div', { class: 'mono', style: 'font-size:20px;font-weight:600' }, tdNum(v)));
  return h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap' },
    cell(uiText('命中执行数'), s.hitExecutions, uiText('存在 ≥1 条职责差异提示的执行数；同一执行多次命中只计一次（服务端 DISTINCT）')),
    cell(uiText('可判定执行数'), s.determinableExecutions, uiText('有基线且 ≥1 条 duty≠unknown 的 TL 行为事件的执行数')),
    cell(uiText('总执行数'), s.totalExecutions, uiText('该需求的团队执行总数')));
}

/** 执行「可判定」三态（复用三态徽标）：有基线且存在 duty≠unknown 计数>0 → yes；
    有基线但全为 unknown → no；无基线 → unknown。与汇总「可判定执行数」同口径。 */
function tdDeterminableState(exec) {
  const e = (exec && typeof exec === 'object') ? exec : {};
  if (!e.baseline) return 'unknown';
  const dist = Array.isArray(e.dutyDistribution) ? e.dutyDistribution : [];
  const hasKnown = dist.some(d => d && d.duty !== 'unknown' && typeof d.count === 'number' && d.count > 0);
  return hasKnown ? 'yes' : 'no';
}

/** 职责行为分布表（AC3）：七类已知职责逐行「去重行为事件数」；「未知」单列分隔。
    明示「非工时占比」。dutyDistribution=[{duty,label,count}…含 unknown]，unknownCount 兜底。
    缺失计数显「未知」不记 0。 */
function tdDutyDistributionTable(dutyDistribution, unknownCount) {
  const rows = (Array.isArray(dutyDistribution) ? dutyDistribution : []).filter(x => x && typeof x === 'object');
  const byKey = {};
  rows.forEach(r => { byKey[r.duty] = r; });
  const body = TD_KNOWN_DUTIES.map(d => {
    const r = byKey[d.key] || {};
    return [h('span', { style: 'font-size:12.5px' }, d.label), h('span', { class: 'mono' }, tdNum(r.count))];
  });
  /* 「未知」单列：与七类已知职责视觉分隔（AC4 未知单列）；计数取 dutyDistribution.unknown 或 unknownCount */
  const uCount = (byKey.unknown && byKey.unknown.count != null) ? byKey.unknown.count : unknownCount;
  body.push([
    h('span', { style: 'font-size:12.5px;font-weight:600', title: uiText('未能归入七类已知职责的行为，单列统计，不产生提示') }, uiText('未知（单列）')),
    h('span', { class: 'mono' }, tdNum(uCount)),
  ]);
  return h('div', null,
    h('div', { class: 'hint', style: 'font-size:12px;margin-bottom:6px' },
      uiText('按「去重行为事件数」统计，非工时占比；eventId 去重后计数，不按工具调用次数或 Shell 次数累加。')),
    table({
      cols: [{ label: uiText('职责'), w: '60%' }, { label: uiText('去重行为事件数'), w: '40%' }],
      rows: body, render: r => r, empty: uiText('暂无行为分布数据'),
    }));
}

/** 行为种分布明细（behaviorDistribution，折叠）：派发测试任务/亲自运行测试等行为种计数（去重事件数）。 */
function tdBehaviorDetail(behaviorDistribution, behaviorTotal) {
  const rows = (Array.isArray(behaviorDistribution) ? behaviorDistribution : []).filter(x => x && typeof x === 'object');
  if (!rows.length) return null;
  return h('details', { style: 'margin-top:8px' },
    h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--ink-3)' },
      uiText("行为种明细（{0} 种 · 共 {1} 事件）", rows.length, tdNum(behaviorTotal))),
    h('div', { style: 'margin-top:6px' }, table({
      cols: [{ label: uiText('行为'), w: '60%' }, { label: uiText('去重事件数'), w: '40%' }],
      rows: rows.map(r => [h('span', { style: 'font-size:12px' }, r.label || r.behavior || '—'), h('span', { class: 'mono' }, tdNum(r.count))]),
      render: r => r, empty: uiText('暂无行为种数据'),
    })));
}

/** 证据白名单渲染（HintDto.evidence / unknownEvents.evidence，JSONB 白名单）：
    eventId/subTaskId 可复制芯片；其余键值中文展示。缺失不渲染，绝不虚构。 */
function tdEvidence(evidence, extraIds) {
  const ev = (evidence && typeof evidence === 'object') ? evidence : {};
  const bits = [];
  const ids = Object.assign({}, extraIds || {});
  if (ev.eventId != null) ids.eventId = ev.eventId;
  if (ev.subTaskId != null) ids.subTaskId = ev.subTaskId;
  Object.keys(ids).forEach(k => { if (ids[k] != null && ids[k] !== '') bits.push(copyChip(String(ids[k]))); });
  const kv = Object.keys(ev).filter(k => k !== 'eventId' && k !== 'subTaskId' && ev[k] != null && ev[k] !== '');
  const kvNodes = kv.map(k => h('span', { style: 'font-size:11px;color:var(--ink-3);word-break:break-all' },
    k + '：' + (typeof ev[k] === 'object' ? JSON.stringify(ev[k]) : String(ev[k]))));
  if (!bits.length && !kvNodes.length) return null;
  return h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;align-items:center;margin-top:3px' }, bits, kvNodes);
}

/** 未知事件单列明细（AC4）：eventId/行为/时间/语义态/语义职责/语义说明/证据。semanticState 单独徽标。 */
function tdUnknownEvents(unknownEvents) {
  const list = (Array.isArray(unknownEvents) ? unknownEvents : []).filter(x => x && typeof x === 'object');
  if (!list.length) return h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无未知行为事件'));
  return h('div', { class: 'stack', style: 'gap:6px' }, list.map(ev => {
    const head = h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
      copyChip(String(ev.eventId || '—')),
      ev.behavior ? badge(ev.behavior, 'gray') : null,
      ev.occurredAt ? h('span', { class: 'mono dim', style: 'font-size:11px' }, fmtReqTime(ev.occurredAt)) : null,
      tdSemanticStateBadge(ev.semanticState));
    const body = [];
    if (ev.semanticDuty) body.push(h('div', { style: 'font-size:12px;color:var(--ink-3)' }, uiText("语义职责：{0}", tdDutyLabel(ev.semanticDuty))));
    if (ev.semanticNote) body.push(h('div', { style: 'font-size:12px;color:var(--ink-3);line-height:1.6' }, ev.semanticNote));
    const refs = tdEvidence(ev.evidence, { eventId: ev.eventId });
    if (refs) body.push(refs);
    return h('div', { class: 'duty-entry' }, head, h('div', null, body));
  }));
}

/** 单条提示卡（AC4，HintDto）：角色 + 时间 + 证据引用 + 基线/规则版本 + 可能解释 + 标注入口。
    opts = { canAnnotate, onAnnotate(hintId, annotationKey) }。缺失字段不渲染，绝不虚构。 */
function tdHintCard(hint, opts) {
  const it = (hint && typeof hint === 'object') ? hint : {};
  const o = opts || {};
  const ann = TD_ANNOTATION_META[it.annotation] || null;
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
    it.actorRole ? badge(it.actorRole === 'leader' ? 'TL' : it.actorRole, it.actorRole === 'leader' ? 'cyan' : 'gray') : null,
    it.actorId ? h('span', { class: 'mono dim', style: 'font-size:11px;word-break:break-all' }, it.actorId) : null,
    it.duty ? badge(it.dutyLabel || tdDutyLabel(it.duty), 'purple') : null,
    it.behaviorLabel ? badge(it.behaviorLabel, 'gray') : null,
    it.occurredAt ? h('span', { class: 'mono dim', style: 'font-size:11.5px' }, fmtReqTime(it.occurredAt)) : null,
    h('span', { class: 'spacer' }),
    ann ? badge(ann.label, ann.tone) : badge(uiText('未标注'), 'gray'));
  const metaBits = [];
  if (it.ruleVersion) metaBits.push(h('span', { style: 'font-size:11.5px;color:var(--ink-3)' }, uiText("规则版本：{0}", it.ruleVersion)));
  if (it.baselineVersion != null) metaBits.push(h('span', { style: 'font-size:11.5px;color:var(--ink-3)' }, uiText("基线版本：v{0}", it.baselineVersion)));
  const body = [];
  if (metaBits.length) body.push(h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:center;margin-bottom:4px' }, metaBits));
  if (it.explanation) {
    body.push(h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:4px' },
      h('span', { class: 'dim' }, uiText('可能解释：')), it.explanation));
  }
  const refs = tdEvidence(it.evidence, { eventId: it.eventId, subTaskId: it.subTaskId });
  if (refs) body.push(h('div', { style: 'margin-bottom:4px' }, h('div', { class: 'dim', style: 'font-size:11.5px;margin-bottom:2px' }, uiText('证据引用')), refs));
  if (it.annotatedBy) {
    body.push(h('div', { style: 'font-size:11.5px;color:var(--ink-3)' },
      uiText("标注人：{0}{1}", it.annotatedBy, (it.annotatedAt ? ' · ' + fmtReqTime(it.annotatedAt) : ''))));
  }
  if (o.canAnnotate && typeof o.onAnnotate === 'function' && it.id != null) {
    const btns = TD_ANNOTATIONS.map(a => h('button', {
      class: 'btn sm ' + (it.annotation === a.key ? 'primary' : 'ghost'), type: 'button',
      'aria-pressed': it.annotation === a.key ? 'true' : 'false',
      title: uiText("标注为「{0}」", a.label),
      onclick: () => o.onAnnotate(it.id, it.annotation === a.key ? null : a.key),
    }, a.label));
    body.push(h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px' },
      h('span', { class: 'dim', style: 'font-size:11.5px;align-self:center' }, uiText('标注：')), btns));
  }
  return h('div', { class: 'duty-entry' }, head, h('div', null, body));
}

/** 提示列表区（AC4）：无提示空态。hints 逐条 tdHintCard。 */
function tdHintsSection(hints, opts) {
  const list = (Array.isArray(hints) ? hints : []).filter(x => x && typeof x === 'object');
  if (!list.length) return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无职责差异提示'));
  return h('div', { class: 'stack', style: 'gap:8px' }, list.map(it => tdHintCard(it, opts)));
}

/** 单执行分析卡（ExecutionAnalysis）：头（团队/任务/尝试/结果/基线版本/可判定三态）+
    职责分布（去重事件数/非工时占比/未知单列）+ 行为种明细 + 未知事件单列 + 提示（仅有基线）。
    无基线只展示行为、不出提示（AC3）。opts = { canAnnotate, onAnnotate }。 */
function tdExecutionCard(exec, opts) {
  const e = (exec && typeof exec === 'object') ? exec : {};
  const hasBaseline = !!e.baseline;
  const detState = tdDeterminableState(e);
  const detTip = { yes: uiText('可判定：有基线且存在已知职责行为'), no: uiText('不可判定：有基线但行为均为未知'), unknown: uiText('未知：该执行无职责基线') }[detState];
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' },
    e.teamName ? badge(e.teamName, 'purple') : null,
    e.taskId ? copyChip(String(e.taskId)) : null,
    e.attempt != null ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("第 {0} 次尝试", e.attempt)) : null,
    e.outcome ? badge(e.outcome, 'gray') : null,
    h('span', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:11.5px;color:var(--ink-3)', title: detTip }, uiText('可判定：'), tdLevelBadge(detState)),
    h('span', { class: 'spacer' }),
    hasBaseline ? badge(uiText("基线 v{0}", e.baseline.version), 'green') : badge(uiText('无基线'), 'amber'));
  const timeBits = [];
  if (e.sentAt) timeBits.push(h('span', { style: 'font-size:11.5px;color:var(--ink-3)' }, uiText("派发：{0}", fmtReqTime(e.sentAt))));
  if (e.finishedAt) timeBits.push(h('span', { style: 'font-size:11.5px;color:var(--ink-3)' }, uiText("结束：{0}", fmtReqTime(e.finishedAt))));
  const body = [];
  if (timeBits.length) body.push(h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;margin-bottom:8px' }, timeBits));
  body.push(tdDutyDistributionTable(e.dutyDistribution, e.unknownCount));
  const behDetail = tdBehaviorDetail(e.behaviorDistribution, e.behaviorTotal);
  if (behDetail) body.push(behDetail);
  /* 未知事件单列（AC4） */
  body.push(h('div', { style: 'margin-top:10px' },
    h('div', { style: 'font-size:12.5px;font-weight:600;margin-bottom:4px' }, uiText("未知行为事件（单列 · {0}）", tdNum(e.unknownCount))),
    tdUnknownEvents(e.unknownEvents)));
  /* 提示区：仅有基线才展示（AC3 无基线不出提示） */
  if (hasBaseline) {
    body.push(h('div', { style: 'margin-top:10px' },
      h('div', { style: 'font-size:12.5px;font-weight:600;margin-bottom:4px' }, uiText("职责差异提示（{0}）", (Array.isArray(e.hints) ? e.hints.length : 0))),
      tdHintsSection(e.hints, opts)));
  } else {
    body.push(h('div', { class: 'hint', style: 'font-size:12px;line-height:1.7;margin-top:10px' },
      uiText('该执行无职责基线，仅展示行为分布，不生成职责差异提示。维护该团队基线并重新归集后可生成提示。')));
  }
  return h('div', { class: 'duty-entry' }, head, h('div', null, body));
}

/** 职责基线只读视图（BaselineDto）：版本 + 规则版本 + 八类职责表（启用态/说明）+ 版本历史。
    baseline = { id, version, ruleVersion, duties:[{category,label,enabled,note}], note, createdBy, createdAt }；
    categories = [{category,label}…8]（后端权威清单）；versions = [BaselineDto…] 降序。 */
function tdBaselineView(baseline, categories, versions) {
  const b = (baseline && typeof baseline === 'object') ? baseline : {};
  const cats = (Array.isArray(categories) && categories.length) ? categories : TD_DUTIES.map(d => ({ category: d.key, label: d.label }));
  const duties = (Array.isArray(b.duties) ? b.duties : []).filter(x => x && typeof x === 'object');
  const byKey = {};
  duties.forEach(d => { byKey[d.category] = d; });
  const rows = cats.map(c => {
    const it = byKey[c.category] || {};
    return [
      h('span', { style: 'font-size:12.5px' }, c.label || tdDutyLabel(c.category)),
      it.enabled === true ? badge(uiText('启用'), 'green') : badge(uiText('停用'), 'gray'),
      h('span', { style: 'font-size:12px;color:var(--ink-3);word-break:break-word' }, it.note || '—'),
    ];
  });
  const meta = h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:center;font-size:12px;color:var(--ink-3);margin-bottom:8px' },
    h('span', null, uiText('版本：'), h('b', { class: 'mono' }, b.version != null ? 'v' + b.version : '—')),
    b.ruleVersion ? h('span', null, uiText('规则版本：'), h('span', { class: 'mono' }, b.ruleVersion)) : null,
    b.createdAt ? h('span', null, uiText('创建于：'), fmtReqTime(b.createdAt)) : null,
    b.createdBy ? h('span', null, uiText('维护人：'), b.createdBy) : null);
  const nodes = [meta];
  if (b.note) nodes.push(h('div', { style: 'font-size:12px;color:var(--ink-3);margin-bottom:8px' }, uiText("版本说明：{0}", b.note)));
  nodes.push(table({
    cols: [{ label: uiText('职责'), w: '24%' }, { label: uiText('状态'), w: '16%' }, { label: uiText('说明'), w: '60%' }],
    rows, render: r => r, empty: uiText('暂无职责基线项'),
  }));
  const vers = (Array.isArray(versions) ? versions : []).filter(x => x && typeof x === 'object');
  if (vers.length) {
    nodes.push(h('details', { style: 'margin-top:10px' },
      h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--ink-3)' }, uiText("版本历史（{0} 个 · 只增不改不删）", vers.length)),
      h('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:12px;color:var(--ink-3);line-height:1.8' },
        vers.map(v => h('li', null,
          'v' + (v.version != null ? v.version : '—') +
          (v.ruleVersion ? uiText(" · 规则 {0}", v.ruleVersion) : '') +
          (v.createdAt ? ' · ' + fmtReqTime(v.createdAt) : '') +
          (v.createdBy ? ' · ' + v.createdBy : '') +
          (v.note ? ' · ' + v.note : ''))))));
  }
  return h('div', null, nodes);
}

/* ==================== 视图主体（取数 + 编排；契约 §6 端点） ==================== */
Views.tlDuty = async function (pid, opts) {
  const o = opts || {};
  const proj = o.proj;
  const projectId = pid;
  const reqCode = o.reqCode || '';
  const canManage = Auth.isAdmin() || (proj && canManageProject(proj));
  const canDevelop = Auth.isAdmin() || (proj && canDevelopProject(proj));
  const signal = o.signal || undefined;
  const localAbort = new AbortController();
  const reqSignal = signal || localAbort.signal;

  const wrap = h('div', { class: 'stack' });
  if (!reqCode) {
    wrap.append(emptyState(uiText('请先在「任务观测」选择一条需求，再查看 TL 职责基线与行为差异。')));
    return wrap;
  }

  let analysis = null;
  let teams = [];
  let curTeamId = o.dutyTeam || '';
  let baseline = null, categories = [], versions = [];
  let analysisSeq = 0, baselineSeq = 0;
  /* 修复（QA 缺陷#1，REQ-2026-1774 fe-fix）：视图销毁旗标。wrap 由宿主 renderDutyTab 在
     Views.tlDuty resolve 之后才 replaceChildren 挂载，故初始取数阶段 wrap.isConnected 恒 false，
     不能作存活判据（原守卫据此早退导致首访永不加载）。改以 teardown 置位的 disposed 判定离页；
     挂载后的 loadAnalysis/loadBaseline 仍用 isConnected 守卫丢弃热切换/离页迟到回写。 */
  let disposed = false;

  const actionHost = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' });
  const summaryHost = h('div');
  const execHost = h('div');
  const teamSelHost = h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
  const baselineHost = h('div');

  /* ---------- 显式动作：归集 / 语义分类 / 刷新（developer；沿用 E00 显式按钮范式） ---------- */
  function buildActions() {
    actionHost.innerHTML = '';
    if (canDevelop) {
      actionHost.append(h('button', { class: 'btn sm', type: 'button', title: uiText('拉取 TL 确定性行为事件并归集（幂等；显式触发，不自动）'),
        onclick: doAggregate }, icon('hd-refresh', 14), uiText('归集行为数据')));
      actionHost.append(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('对未知行为事件按需异步语义分类（显式触发）'),
        onclick: doClassify }, icon('hd-bulb', 14), uiText('语义分类')));
    }
    actionHost.append(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新分析（不触发归集）'),
      onclick: () => loadAnalysis() }, icon('hd-refresh', 14), uiText('刷新')));
    actionHost.append(h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("需求 {0} · 分析为只读 DB 快照，归集后刷新可见", reqCode)));
  }

  async function doAggregate() {
    try {
      const r = await API.aggregateTlDuty(reqCode, {}, { signal: reqSignal });
      if (!wrap.isConnected) return;
      const stored = ((r && r.executions) || []).reduce((n, x) => n + (x.stored || 0), 0);
      const hints = ((r && r.executions) || []).reduce((n, x) => n + (x.hintsCreated || 0), 0);
      const errs = (r && r.errors) || [];
      toast(uiText("归集完成：新增行为事件 {0} · 新提示 {1}{2}", stored, hints, (errs.length ? uiText(" · {0} 个执行失败", errs.length) : '')), errs.length ? 'amber' : 'green');
      loadAnalysis();
    } catch (e) {
      if (e && e.aborted) return;
      toast(uiText("归集失败：{0}", ((e && e.message) || e)), 'red');
    }
  }
  async function doClassify() {
    try {
      const r = await API.classifyTlDuty(reqCode, {}, { signal: reqSignal });
      if (!wrap.isConnected) return;
      const st = r && r.state;
      if (st === 'started') toast(uiText('语义分类已启动（异步），稍后刷新查看'), 'green');
      else if (st === 'unavailable') toast(uiText('语义分类未配置生成模型，不可用（确定性数据不受影响）'), 'amber');
      else toast(uiText('暂无待分类的未知行为事件'), 'gray');
      loadAnalysis();
    } catch (e) {
      if (e && e.aborted) return;
      toast(uiText("语义分类触发失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  /* ---------- 提示标注（developer；PATCH 成功后原位更新该提示） ---------- */
  async function annotateHint(hintId, annotationKey) {
    try {
      const r = await API.annotateTlDutyHint(hintId, { annotation: annotationKey }, { signal: reqSignal });
      const updated = r && r.hint;
      if (updated && analysis && Array.isArray(analysis.executions)) {
        analysis.executions.forEach(ex => {
          if (!Array.isArray(ex.hints)) return;
          const i = ex.hints.findIndex(x => x && x.id === hintId);
          if (i >= 0) ex.hints[i] = updated;
        });
      }
      toast(annotationKey ? uiText("已标注为「{0}」", (TD_ANNOTATION_META[annotationKey] || {}).label) : uiText('已清除标注'), 'green');
      paintExecutions();
    } catch (e) {
      if (e && e.aborted) return;
      toast(uiText("标注失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  /* ---------- 汇总 + 分布说明 + 错误 ---------- */
  function paintSummary() {
    summaryHost.innerHTML = '';
    if (!analysis) return;
    const note = analysis.distributionNote || uiText('按去重行为事件数统计，非工时占比。');
    const errs = Array.isArray(analysis.errors) ? analysis.errors : [];
    summaryHost.append(panel({
      title: uiText('汇总'), sub: uiText('命中执行数／可判定执行数 · 同一执行多次命中只计一次'),
      body: [
        tdSummaryBlock(analysis.summary),
        h('div', { class: 'hint', style: 'font-size:12px;margin-top:8px' }, note),
        errs.length ? h('div', { role: 'status', style: 'color:var(--amber);font-size:12px;line-height:1.7;margin-top:6px' },
          uiText("部分执行归集/分析异常：{0}", errs.map(x => (x && x.detail) || '').filter(Boolean).join('；'))) : null,
      ],
    }));
  }

  /* ---------- 执行分析列表 ---------- */
  function paintExecutions() {
    execHost.innerHTML = '';
    if (!analysis) return;
    const execs = Array.isArray(analysis.executions) ? analysis.executions : [];
    if (!execs.length) {
      execHost.append(panel({ title: uiText('执行分析'), body: [emptyState(uiText('暂无执行分析数据，请先「归集行为数据」后刷新。'))] }));
      return;
    }
    execHost.append(panel({
      title: uiText("执行分析（{0}）", execs.length), sub: uiText('行为分布（去重事件数 · 非工时占比）· 未知单列 · 职责差异提示'),
      body: [h('div', { class: 'stack', style: 'gap:12px' }, execs.map(e => tdExecutionCard(e, { canAnnotate: canDevelop, onAnnotate: annotateHint })))],
    }));
  }

  /* ---------- 基线团队选择器 ---------- */
  function buildTeamSelector() {
    teamSelHost.innerHTML = '';
    const tOpts = teams.map(t => ({ value: t.teamId, label: t.teamName || t.teamId }));
    if (curTeamId && !teams.some(t => t.teamId === curTeamId)) tOpts.unshift({ value: curTeamId, label: curTeamId });
    const selEl = select({
      options: tOpts.length ? tOpts : [{ value: '', label: uiText('暂无已导入团队') }],
      value: curTeamId, disabled: !tOpts.length,
      onChange: v => { curTeamId = v; if (typeof o.onDutyTeamSync === 'function') o.onDutyTeamSync(curTeamId); loadBaseline(); },
    });
    selEl.setAttribute('aria-label', uiText('选择基线团队'));
    teamSelHost.append(h('span', { class: 'hint', style: 'flex:none' }, uiText('基线团队')), selEl,
      h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('（职责基线按「项目 × 团队」版本维护）')));
  }

  /* ---------- 基线编辑浮层（canManage；保存生成新版本，unknown.enabled 恒 false） ---------- */
  function openBaselineEditor() {
    const cur = (baseline && Array.isArray(baseline.duties)) ? baseline.duties : [];
    const byKey = {};
    cur.forEach(d => { byKey[d.category] = d; });
    const cats = (categories && categories.length) ? categories : TD_DUTIES.map(d => ({ category: d.key, label: d.label }));
    const inputs = {};
    const rows = cats.map(c => {
      const it = byKey[c.category] || {};
      const isUnknown = c.category === 'unknown';
      const enabled = h('input', { type: 'checkbox', checked: (isUnknown || it.enabled !== true) ? null : '', disabled: isUnknown ? '' : null });
      const note = h('input', { class: 'ti', type: 'text', value: it.note || '', placeholder: uiText('职责说明（可选）'), style: 'width:100%' });
      inputs[c.category] = { enabled, note };
      return h('div', { style: 'display:flex;gap:8px;align-items:center;padding:6px 0;border-bottom:1px dashed var(--line)' },
        h('span', { style: 'flex:none;width:90px;font-size:12.5px' }, c.label || tdDutyLabel(c.category)),
        h('label', { style: 'display:flex;align-items:center;gap:4px;flex:none;font-size:12px', title: isUnknown ? uiText('未知恒为分类兜底桶，不可启用') : null }, enabled, uiText('启用')),
        note);
    });
    const noteInput = h('input', { class: 'ti', type: 'text', placeholder: uiText('版本说明（可选）'), style: 'width:100%' });
    const m = modal({
      title: uiText('维护职责基线（保存生成新版本）'), width: 640,
      body: [h('div', { class: 'stack', style: 'gap:8px' },
        h('div', { class: 'hint', style: 'font-size:12px' }, uiText('八类职责（含「未知」）；「未知」恒停用（分类兜底桶）。保存后按团队生成新版本并带规则版本。')),
        h('div', null, rows), noteInput)],
      footer: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => m.close() }, uiText('取消')),
        h('button', { class: 'btn primary', type: 'button', onclick: save }, uiText('保存新版本')),
      ],
    });
    async function save() {
      const duties = cats.map(c => ({
        category: c.category,
        enabled: c.category === 'unknown' ? false : !!inputs[c.category].enabled.checked,
        note: inputs[c.category].note.value.trim(),
      }));
      try {
        await API.saveTlDutyBaseline(projectId, { teamId: curTeamId, duties, note: noteInput.value.trim() }, { signal: reqSignal });
        m.close();
        toast(uiText('职责基线已保存为新版本'), 'green');
        loadBaseline();
      } catch (e) {
        if (e && e.aborted) return;
        toast(uiText("基线保存失败：{0}", ((e && e.message) || e)), 'red');
      }
    }
  }

  /* ---------- 基线区渲染 ---------- */
  function paintBaseline() {
    baselineHost.innerHTML = '';
    if (!curTeamId) { baselineHost.append(emptyState(uiText('请先选择基线团队'))); return; }
    const actions = canManage ? [h('button', { class: 'btn sm', type: 'button', onclick: openBaselineEditor },
      icon('gear', 14), baseline ? uiText('编辑基线（新版本）') : uiText('初始化基线'))] : [];
    if (!baseline) {
      baselineHost.append(panel({
        title: uiText('职责基线'), sub: uiText('按团队版本维护'), actions,
        body: [emptyState(uiText('该团队尚未维护职责基线；无基线的执行仅展示行为分布，不生成职责差异提示。'))],
      }));
      return;
    }
    baselineHost.append(panel({
      title: uiText('职责基线'), sub: uiText('按团队版本维护 · 八类含「未知」'), actions,
      body: [tdBaselineView(baseline, categories, versions)],
    }));
  }

  /* ---------- 取数：分析（按需求） ---------- */
  async function loadAnalysis() {
    const seq = ++analysisSeq;
    summaryHost.replaceChildren(Loading(uiText('职责差异分析加载中…')));
    execHost.replaceChildren(Loading(uiText('执行分析加载中…')));
    try {
      const r = await API.getTlDutyAnalysis(reqCode, undefined, { signal: reqSignal });
      if (seq !== analysisSeq || !wrap.isConnected) return;
      analysis = r || null;
      paintSummary();
      paintExecutions();
      /* 基线团队默认：未选时取首个执行的团队 */
      if (!curTeamId && analysis && Array.isArray(analysis.executions) && analysis.executions.length) {
        curTeamId = analysis.executions[0].teamId || '';
        buildTeamSelector();
        loadBaseline();
      }
    } catch (e) {
      if ((e && e.aborted) || seq !== analysisSeq || !wrap.isConnected) return;
      summaryHost.innerHTML = '';
      execHost.replaceChildren(ErrorState({ title: uiText('职责差异分析加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => loadAnalysis() }));
    }
  }

  /* ---------- 取数：基线 + 版本（按团队） ---------- */
  async function loadBaseline() {
    if (!curTeamId) { baseline = null; categories = []; versions = []; paintBaseline(); return; }
    const seq = ++baselineSeq;
    baselineHost.replaceChildren(Loading(uiText('职责基线加载中…')));
    try {
      const [bRes, vRes] = await Promise.all([
        API.getTlDutyBaseline(projectId, curTeamId, { signal: reqSignal }).catch(e => ({ __err: e })),
        API.listTlDutyBaselineVersions(projectId, curTeamId, { signal: reqSignal }).catch(e => ({ __err: e })),
      ]);
      if (seq !== baselineSeq || !wrap.isConnected) return;
      if (bRes && bRes.__err) throw bRes.__err;
      baseline = (bRes && bRes.baseline) || null;
      categories = (bRes && bRes.categories) || [];
      versions = (vRes && !vRes.__err && vRes.versions) || [];
      paintBaseline();
    } catch (e) {
      if ((e && e.aborted) || seq !== baselineSeq || !wrap.isConnected) return;
      baselineHost.replaceChildren(ErrorState({ title: uiText('职责基线加载失败'), detail: (e && e.message) || uiText('未知错误'),
        onRetry: () => loadBaseline() }));
    }
  }

  /* ---------- 组装 ---------- */
  wrap.append(panel({
    title: uiText('TL 职责基线与行为差异'), sub: uiText('行为分布（去重事件数 · 非工时占比）· 未知单列 · 职责差异提示与标注 · 基线按团队版本维护'),
    body: [actionHost],
  }));
  wrap.append(summaryHost);
  wrap.append(execHost);
  wrap.append(panel({ title: uiText('职责基线维护'), body: [teamSelHost] }));
  wrap.append(baselineHost);

  buildActions();
  /* 尽早注册销毁回调（先于初始取数）：离页路由 teardown 置 disposed 并 abort，覆盖初始加载阶段离页取消。 */
  registerViewTeardown(wrap, () => { disposed = true; try { localAbort.abort(); } catch (e) {} });
  /* 团队列表（SnapshotHub 同键缓存；服务端权限过滤为权威） */
  try {
    const r = await SnapshotHub.load(SnapshotHub.scopeKey(['agent-teams', projectId]),
      () => API.listProjectAgentTeams(projectId), { ttlMs: 10000 });
    if (disposed) return wrap;
    teams = (r.value && r.value.teams) || [];
  } catch (e) {
    if (!disposed) toast(uiText("团队列表加载失败：{0}", ((e && e.message) || e)), 'red');
  }
  buildTeamSelector();
  loadAnalysis();
  if (curTeamId) loadBaseline();

  return wrap;
};
