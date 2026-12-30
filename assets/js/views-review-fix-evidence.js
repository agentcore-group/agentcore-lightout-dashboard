/* ============================================================
   REQ-2026-1777 · 产线观测 E08：评审-修复证据链视图（缺陷去重 + 三项证据抽屉 + 按需求类型聚合）
   契约来源：父任务【验收标准】AC1–AC5（冻结基线 e8872b70）。
   FE 消费契约与集成对齐：docs/design/2026-12-28-req-2026-1777-e08-fe-review-fix.md（candidate 收口基准）。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   形态与纪律：
   - 全宽页签「评审修复证据」（宿主 views-production-observation.js additive 接线），独立于共享执行选择；
     embedOpts={skipHead,query,onSync,onCleanup}（E02 prodObsStats 嵌入同款范式）。
   - 数值全部来自服务端预计算聚合（意见↔缺陷↔提交↔复验关联存储），FE 原样透传绝不客户端重算/求和；
     同一缺陷多人报告去重只计一次并保留首报（AC1）；首报与后续验证记录抽屉可查。
   - 已验证修复 = 修复提交 + 复验通过 两项证据齐备（AC2/任务口径）；FE 展示侧按 evidence 防御性复核
     （rfeStatusOf），缺提交或缺复验绝不标为已验证——服务端状态与证据不一致时以证据为准降级显示；
     评审意见缺失显式标「未知」（证据卡缺失标记），不影响 verified 判定（candidate 集成收口）。
   - 无法关联记录显式「未知」单列（AC3），不计入任何通过率分母；零发现空态附冻结注记
     「零发现不解释为角色无价值」，页面绝不输出「角色无价值」类结论。
   - 按需求类型（requirement.source，E06 reqType 同口径）展示评审投入/独立发现/采纳修复/返修次数/
     首次通过（AC4），页面冻结标注 E02（REQ-2026-1771）/E04（REQ-2026-1773）口径来源。
   - 缺失计数/比率「—」绝不显 0（真实 0 是证据原样显示）；文本缺失「暂无」；时间缺失「未知」。
   - 胶囊筛选逐字复用 views-req-rounds.js capsuleStyle 范式（bcCapsuleStyle 先例）；卡片/抽屉复用
     panel/Drawer 既有组件与既有 CSS token，无新色板、无新增 CSS 文件（AC5）。
   - 权限与项目隔离沿用现有实现（AC5）：项目级路径 + 后端门禁权威；401 走 api.js 全局单点治理；
     403 独立提示无重试；项目存在性/可见性由服务端裁决（404/空集），FE 不本地预判。
   - 竞态：请求序号 + 视图级 AbortController 丢弃迟到响应；disposed+路径存活判定（E02 返修缺陷#1 同款，
     冷直连不早退）；页签切换经宿主 onCleanup 收口、路由离开 registerViewTeardown 双保险。
   - 全链路只读：零写请求、不推进队列、不触发派单/复盘生成；刷新为只读重拉。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 缺失值格式化（冻结：缺失「—/暂无/未知」，绝不显 0；真实 0 是证据原样显示） ---------- */

/** 数值归一：仅有限数值保留，其余 → null（不造数、不把缺失记 0） */
function rfeNumOrNull(v) { return (typeof v === 'number' && Number.isFinite(v)) ? v : null; }

/** 计数/整数 → 文本：null/非数值 → 「—」；0 是证据原样显示 */
function rfeCountText(n) { return (typeof n === 'number' && Number.isFinite(n)) ? String(n) : '—'; }

/** 比率 0..1 → 百分比（null → 「—」）；与 E04 tePct/交付概览 pct 同口径（×100 保留 1 位小数） */
function rfePct(v) { return (typeof v === 'number' && Number.isFinite(v)) ? (v * 100).toFixed(1) + '%' : '—'; }

/** 文本字段：null/空串 → 「暂无」；有值原样字符串化 */
function rfeText(v) { return (v == null || v === '') ? uiText('暂无') : String(v); }

/** ISO 时间 → 展示文本（fmtReqTime 同款；缺失/解析失败 → 「未知」） */
function rfeTimeText(iso) {
  if (!iso) return uiText('未知');
  return (typeof fmtReqTime === 'function') ? fmtReqTime(iso) : String(iso);
}

/** 需求类型标签（requirement.source，E06 reqType 同口径）：null/'unknown' → 「未知」；
    已知源按 SRC_META 系统名（local=本地需求 / yunxiao=云效 Projex / jira / tapd / custom=自定义协议），
    实例名经 srcKindOf 归一（多实例后缀保留）；未知名原样透传（不造数）。 */
function rfeTypeLabel(t) {
  if (!t || t === 'unknown') return uiText('未知');
  const kind = (typeof srcKindOf === 'function') ? srcKindOf(t) : t;
  const m = (typeof SRC_META !== 'undefined') ? SRC_META[kind] : null;
  if (m) return m.name + (kind !== t ? ' · ' + t : '');
  if (typeof sourceLabel === 'function') {
    const lbl = sourceLabel('req', t);
    if (lbl && lbl !== '—') return lbl;
  }
  return String(t);
}

/* ---------- 展示状态（AC2：已验证 = 三项证据齐备；缺提交或缺复验绝不标已验证） ---------- */

const RFE_STATUS_META = {
  verified:         { label: uiText('已验证修复'), tone: 'green' },
  awaiting_fix:     { label: uiText('待修复'),     tone: 'amber' },
  awaiting_reverify: { label: uiText('待复验'),    tone: 'cyan' },
  rework:           { label: uiText('返修'),       tone: 'purple' },
  incomplete:       { label: uiText('证据不全'),   tone: 'gray' },
};

/** 展示状态防御性推导（AC2 展示侧强制）：以 evidence 齐备性为准，绝不信任服务端 status 单独字段。
    verified 当且仅当 修复提交 + 复验通过 两项齐备（AC2/任务口径：缺提交或缺复验不得计已验证）；
    评审意见缺失显式标「未知」（证据卡缺失标记），不影响 verified 判定（candidate 集成收口）；
    缺提交 → 待修复；有提交缺复验 → 待复验；复验未通过 → 返修；其余证据不齐 → 证据不全。
    非法/缺失 evidence 一律不判 verified。 */
function rfeStatusOf(d) {
  const ev = (d && d.evidence) || {};
  const rv = ev.reverify;
  if (ev.commit && rv && rv.result === 'pass') return 'verified';
  if (!ev.commit) return 'awaiting_fix';
  if (!rv) return 'awaiting_reverify';
  if (rv.result === 'fail') return 'rework';
  return 'incomplete';
}

/** 状态徽标（非法值回落证据不全，不造数） */
function rfeStatusBadge(status) {
  const m = RFE_STATUS_META[status] || RFE_STATUS_META.incomplete;
  return badge(m.label, m.tone);
}

/* ---------- 口径来源注记（AC4：页面标注 E02/E04 口径来源；冻结缺省不依赖后端字段） ---------- */

const RFE_CALIBER_DEFAULT = [
  { key: 'E02', requirement: 'REQ-2026-1771', note: uiText('同一事实去重只计一次、未知单列对账、缺失不记 0') },
  { key: 'E04', requirement: 'REQ-2026-1773', note: uiText('首次通过=首次完成率（分母去重，无分母显「—」）') },
];

/** 口径来源注记节点（data-e08-caliber 锚点）：后端 caliber.sources 存在时逐条渲染其 note，
    缺失时渲染冻结缺省——标注恒在（AC4），数值来自服务端预计算、前端不重算。 */
function rfeCaliberNote(sources) {
  const list = (Array.isArray(sources) && sources.length)
    ? sources.filter(s => s && s.key)
    : RFE_CALIBER_DEFAULT;
  const parts = list.map(s => (s.key || '') + '（' + (s.requirement || '') + '）：' + (s.note || ''));
  return h('div', { class: 'hint', 'data-e08-caliber': '1', style: 'font-size:12px;line-height:1.7;margin-top:8px' },
    uiText("口径来源：{0}。数值来自服务端预计算聚合，前端不重算。", parts.join('；')));
}

/* ---------- 零发现注记（AC3：零发现不输出「角色无价值」类结论） ---------- */

const RFE_ZERO_NOTE = uiText('零发现不解释为角色无价值：评审投入以意见与确认记录为准，发现数受需求规模与质量影响。');

function rfeZeroNote() {
  return h('div', { class: 'hint', 'data-e08-zero-note': '1', style: 'font-size:12px;line-height:1.7;margin-top:6px' }, RFE_ZERO_NOTE);
}

/* ---------- 展示模型（纯归一透传：零客户端重算/求和；去重计数与通过率均来自服务端预计算） ---------- */

/** 单条报告/复验记录归一（缺失字段 null，渲染「暂无/未知」不造数） */
function rfeReportDisplay(r) {
  const x = r || {};
  return {
    reporter: x.reporter != null && x.reporter !== '' ? String(x.reporter) : null,
    role: x.role != null && x.role !== '' ? String(x.role) : null,
    at: x.at || null,
    kind: x.kind === 'reverify' ? 'reverify' : 'report',
    summary: x.summary != null && x.summary !== '' ? String(x.summary) : null,
  };
}

/** 缺陷行归一：展示状态按 evidence 防御性推导（AC2）；首报保留、后续记录时间序透传。 */
function rfeDefectDisplay(d) {
  const x = d || {};
  const ev = x.evidence || {};
  const reports = (Array.isArray(x.reports) ? x.reports : []).map(rfeReportDisplay);
  return {
    defectKey: x.defectKey != null ? String(x.defectKey) : null,
    title: x.title != null && x.title !== '' ? String(x.title) : null,
    reqCode: x.reqCode != null && x.reqCode !== '' ? String(x.reqCode) : null,
    reqTitle: x.reqTitle != null && x.reqTitle !== '' ? String(x.reqTitle) : null,
    reqType: x.reqType || null,
    status: rfeStatusOf(x),
    reportCount: rfeNumOrNull(x.reportCount),
    reworkCount: rfeNumOrNull(x.reworkCount),
    firstReport: x.firstReport ? rfeReportDisplay(x.firstReport) : null,
    reports,
    evidence: {
      opinion: ev.opinion || null,
      commit: ev.commit || null,
      reverify: ev.reverify || null,
    },
  };
}

/** 聚合 dto → 展示模型：已知类型行 + 未知类型行单列（AC3）；totals/unknown 原样透传（FE 零重算）。 */
function rfeSummaryDisplay(dto) {
  const d = dto || {};
  const rows = (Array.isArray(d.byType) ? d.byType : []).map(t => {
    const unknown = !t.reqType || t.reqType === 'unknown';
    return {
      reqType: t.reqType || 'unknown',
      typeLabel: rfeTypeLabel(t.reqType),
      unknown,
      reviewInvestment: rfeNumOrNull(t.reviewInvestment),
      independentFindings: rfeNumOrNull(t.independentFindings),
      adoptedFixes: rfeNumOrNull(t.adoptedFixes),
      reworkCount: rfeNumOrNull(t.reworkCount),
      firstPassCount: rfeNumOrNull(t.firstPassCount),
      verifiedCount: rfeNumOrNull(t.verifiedCount),
      // 未知类型行通过率恒 null（不计入任何通过率分母，AC3）；其余原样透传
      firstPassRate: unknown ? null : rfeNumOrNull(t.firstPassRate),
    };
  });
  const tt = d.totals || {};
  const uk = d.unknown || {};
  return {
    generatedAt: d.generatedAt || null,
    knownRows: rows.filter(r => !r.unknown),
    unknownRows: rows.filter(r => r.unknown),
    totals: {
      reviewInvestment: rfeNumOrNull(tt.reviewInvestment),
      independentFindings: rfeNumOrNull(tt.independentFindings),
      adoptedFixes: rfeNumOrNull(tt.adoptedFixes),
      reworkCount: rfeNumOrNull(tt.reworkCount),
      firstPassCount: rfeNumOrNull(tt.firstPassCount),
      verifiedCount: rfeNumOrNull(tt.verifiedCount),
      firstPassRate: rfeNumOrNull(tt.firstPassRate),
    },
    unknown: { recordCount: rfeNumOrNull(uk.recordCount), note: uk.note || null },
    caliberSources: (d.caliber && Array.isArray(d.caliber.sources)) ? d.caliber.sources : null,
  };
}

/** 无法关联记录归一（AC3：显式未知，单列不入分母） */
function rfeUnknownDisplay(u) {
  const x = u || {};
  const KIND = { opinion: uiText('评审意见'), defect: uiText('缺陷'), commit: uiText('修复提交'), reverify: uiText('复验结果') };
  return {
    kind: x.kind || null,
    kindLabel: KIND[x.kind] || uiText('记录'),
    refId: x.refId != null && x.refId !== '' ? String(x.refId) : null,
    at: x.at || null,
    actor: x.actor != null && x.actor !== '' ? String(x.actor) : null,
    summary: x.summary != null && x.summary !== '' ? String(x.summary) : null,
    reason: x.reason != null && x.reason !== '' ? String(x.reason) : null,
  };
}

/* 按类型和状态独立筛选，使用与总览时间范围相同的分段控件。 */
function rfeCapsules(label, options, current, onPick) {
  const bar = h('div', { class: 'seg evidence-options', role: 'group', 'aria-label': label });
  options.forEach(o => {
    const sel = o.value === current;
    bar.append(h('button', {
      type: 'button', class: sel ? 'on' : '', 'aria-pressed': String(sel),
      'data-e08-capsule': o.value || 'all', title: o.title || null,
      onclick: () => onPick(o.value),
    }, o.label));
  });
  return bar;
}

/* ---------- 行式布局（E02 e02Row 同款范式：dim 标签 min-width:96px + 值 + 来源注记） ---------- */

function rfeRow(label, valueNode) {
  return h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.7' },
    h('span', { class: 'dim', style: 'flex:none;min-width:96px' }, label), valueNode);
}
function rfeTxt(s, mono) {
  return h('span', { class: mono ? 'mono' : null, style: 'word-break:break-all' }, s);
}

/* ---------- 三项证据卡（AC2：评审意见 / 修复提交 / 复验结果；缺失显式标记不计已验证） ---------- */

/** 单项证据卡：present → 证据明细；missing → 「缺失」徽标 + 不计为已验证说明。
    data-e08-evidence=kind / data-e08-missing=kind 锚点供断言。 */
function rfeEvidenceCard(kind, ev) {
  const META = {
    opinion: { title: uiText('评审意见'), missing: uiText('未关联评审意见') },
    commit: { title: uiText('修复提交'), missing: uiText('未关联修复提交（不计为已验证）') },
    reverify: { title: uiText('复验结果'), missing: uiText('未关联复验结果（不计为已验证）') },
  };
  const m = META[kind];
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
    h('b', { style: 'font-size:12.5px' }, m.title),
    ev ? badge(uiText('已关联'), 'green') : badge(uiText('缺失'), 'amber'));
  const kids = [head];
  if (!ev) {
    kids.push(h('div', { class: 'dim', 'data-e08-missing': kind, style: 'font-size:12px;line-height:1.7' }, m.missing));
  } else if (kind === 'opinion') {
    kids.push(
      rfeRow(uiText('评审人'), rfeTxt(rfeText(ev.reviewer))),
      rfeRow(uiText('时间'), rfeTxt(rfeTimeText(ev.at), true)),
      rfeRow(uiText('意见内容'), rfeTxt(rfeText(ev.content))),
      ev.mrRef ? rfeRow(uiText('MR 引用'), copyChip(String(ev.mrRef))) : rfeRow(uiText('MR 引用'), rfeTxt(uiText('暂无'))));
  } else if (kind === 'commit') {
    const shaChip = ev.sha ? copyChip(String(ev.sha)) : rfeTxt(uiText('未知'), true);
    kids.push(
      rfeRow(uiText('提交 SHA'), shaChip),
      rfeRow(uiText('仓库'), rfeTxt(rfeText(ev.repo))),
      rfeRow(uiText('作者'), rfeTxt(rfeText(ev.author))),
      rfeRow(uiText('时间'), rfeTxt(rfeTimeText(ev.at), true)),
      rfeRow(uiText('提交说明'), rfeTxt(rfeText(ev.message))));
  } else {
    const pass = ev.result === 'pass';
    kids.push(
      rfeRow(uiText('复验结论'), pass ? badge(uiText('通过'), 'green') : ev.result === 'fail' ? badge(uiText('未通过'), 'red') : badge(uiText('未知'), 'amber')),
      rfeRow(uiText('复验人'), rfeTxt(rfeText(ev.verifier))),
      rfeRow(uiText('时间'), rfeTxt(rfeTimeText(ev.at), true)),
      rfeRow(uiText('备注'), rfeTxt(rfeText(ev.note))));
  }
  return h('div', {
    'data-e08-evidence': kind,
    style: 'border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--subtle)',
  }, kids);
}

/* ---------- 抽屉内容（AC1 首报+后续记录可查；AC2 三项证据） ---------- */

/** 报告记录行（首报/后续报告/复验记录共用行式） */
function rfeReportLine(r, tag) {
  const kindBadge = r.kind === 'reverify' ? badge(uiText('复验'), 'cyan') : badge(uiText('报告'), 'gray');
  return h('div', { style: 'border-top:1px dashed var(--line);padding:6px 0' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px' },
      tag ? badge(tag, 'purple') : null,
      kindBadge,
      h('span', null, rfeText(r.reporter)),
      r.role ? badge(r.role, 'gray') : null,
      h('span', { class: 'mono dim' }, rfeTimeText(r.at))),
    h('div', { style: 'font-size:12px;color:var(--ink2);line-height:1.7;margin-top:2px;word-break:break-all' },
      rfeText(r.summary)));
}

/** 缺陷抽屉体：首报卡 + 后续验证记录 + 三项证据卡 + 已验证规则注记。
    data-e08-drawer / data-e08-first-report / data-e08-reports 锚点供断言。 */
function rfeDefectDrawerBody(d) {
  const nodes = [];
  nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' },
    h('b', { style: 'font-size:13px;word-break:break-all' }, rfeText(d.title)),
    rfeStatusBadge(d.status),
    d.reqCode ? h('span', { class: 'mono hint', style: 'font-size:12px' }, d.reqCode) : null,
    badge(rfeTypeLabel(d.reqType), 'gray')));
  /* 首报（AC1：保留可查） */
  nodes.push(h('div', { 'data-e08-first-report': '1', style: 'margin-bottom:8px' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' }, uiText('首报记录（同一缺陷多人报告只计一次，保留首报）')),
    d.firstReport ? rfeReportLine(d.firstReport, uiText('首报')) : h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无首报记录'))));
  /* 后续报告与复验记录（AC1） */
  nodes.push(h('div', { 'data-e08-reports': '1', style: 'margin-bottom:10px' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' },
      uiText("后续验证记录（{0} 条）", rfeCountText(d.reports.length))),
    d.reports.length
      ? h('div', null, d.reports.map(r => rfeReportLine(r, null)))
      : h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无后续记录'))));
  /* 三项证据（AC2） */
  nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' },
    uiText('修复验证三项证据（已验证修复须修复提交+复验通过；缺提交或缺复验不计为已验证；意见缺失显式未知）')));
  nodes.push(h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
    rfeEvidenceCard('opinion', d.evidence.opinion),
    rfeEvidenceCard('commit', d.evidence.commit),
    rfeEvidenceCard('reverify', d.evidence.reverify)));
  nodes.push(h('div', { class: 'hint', 'data-e08-rule': '1', style: 'font-size:12px;line-height:1.7;margin-top:10px' },
    uiText("判定规则：已验证修复 = 修复提交 + 复验通过 两项证据齐备；缺提交或缺复验不计为已验证；评审意见缺失显式标「未知」。报告总数 {0} · 返修次数 {1}（去重口径）。", rfeCountText(d.reportCount), rfeCountText(d.reworkCount))));
  return h('div', { 'data-e08-drawer': '1' }, nodes);
}

/* ---------- 聚合表（AC4：按需求类型；未知单列； totals 透传） ---------- */

/** 聚合表行渲染（table() 单元格数组；缺失「—」绝不显 0；未知行通过率恒「—」） */
function rfeSummaryCells(r) {
  const num = v => h('span', { class: 'mono' }, rfeCountText(v));
  return [
    h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      h('b', null, r.typeLabel),
      r.unknown ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('（无法关联，单列不计入分母）')) : null),
    num(r.reviewInvestment),
    num(r.independentFindings),
    num(r.adoptedFixes),
    num(r.reworkCount),
    num(r.firstPassCount),
    h('span', { class: 'mono', title: r.firstPassRate == null ? uiText('无分母或不可得（—）') : uiText('首轮首次执行成功 / 完成需求样本（E04 once 口径）') }, rfePct(r.firstPassRate)),
  ];
}

const RFE_SUMMARY_COLS = [
  { label: uiText('需求类型') },
  { label: uiText('评审投入'), w: '90px' },
  { label: uiText('独立发现'), w: '90px' },
  { label: uiText('采纳修复'), w: '90px' },
  { label: uiText('返修次数'), w: '90px' },
  { label: uiText('首次通过'), w: '90px' },
  { label: uiText('首次通过率'), w: '100px' },
];

/** 聚合表（已知类型行 + 合计行 + 未知类型行单列末位；FE 零重算，全部透传服务端值） */
function rfeSummaryTable(model) {
  const rows = model.knownRows.slice();
  const t = model.totals;
  rows.push({
    reqType: '__total__', typeLabel: uiText('合计（已知类型）'), unknown: false,
    reviewInvestment: t.reviewInvestment, independentFindings: t.independentFindings,
    adoptedFixes: t.adoptedFixes, reworkCount: t.reworkCount,
    firstPassCount: t.firstPassCount, verifiedCount: t.verifiedCount, firstPassRate: t.firstPassRate,
  });
  model.unknownRows.forEach(r => rows.push(r));
  return table({
    cols: RFE_SUMMARY_COLS,
    rows,
    empty: uiText('暂无按需求类型聚合数据'),
    render: rfeSummaryCells,
  });
}

/* ---------- 缺陷去重列表（AC1：首报 + 报告数 + 状态；行点击开抽屉） ---------- */

function rfeDefectTable(items, onRow) {
  return table({
    cols: [
      { label: uiText('缺陷（去重）') },
      { label: uiText('需求'), w: '150px' },
      { label: uiText('需求类型'), w: '120px' },
      { label: uiText('首报'), w: '170px' },
      { label: uiText('报告数'), w: '80px' },
      { label: uiText('状态'), w: '110px' },
    ],
    rows: items,
    empty: uiText('当前筛选下暂无缺陷发现记录'),
    onRow,
    render: d => {
      const fr = d.firstReport;
      return [
        h('div', { style: 'display:flex;flex-direction:column;gap:2px;min-width:180px' },
          h('span', { class: 'cell-main', style: 'word-break:break-all' }, rfeText(d.title)),
          d.defectKey ? h('span', { class: 'dim mono', style: 'font-size:11px' }, d.defectKey) : null),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, rfeText(d.reqCode)),
        badge(rfeTypeLabel(d.reqType), 'gray'),
        fr
          ? h('div', { style: 'display:flex;flex-direction:column;gap:2px' },
              h('span', { style: 'font-size:12px' }, rfeText(fr.reporter) + (fr.role ? ' · ' + fr.role : '')),
              h('span', { class: 'mono dim', style: 'font-size:11px' }, rfeTimeText(fr.at)))
          : h('span', { class: 'dim' }, uiText('暂无')),
        h('span', { class: 'mono', title: uiText('含首报的报告总数（同一缺陷多人报告只计一次）') }, rfeCountText(d.reportCount)),
        rfeStatusBadge(d.status),
      ];
    },
  });
}

/* ---------- 无法关联单列区（AC3：显式未知，不计入任何通过率分母） ---------- */

function rfeUnknownPanel(unknown) {
  const items = (unknown && Array.isArray(unknown.items) ? unknown.items : []).map(rfeUnknownDisplay);
  const body = [];
  body.push(h('div', { class: 'hint', 'data-e08-unknown-note': '1', style: 'font-size:12px;line-height:1.7;margin-bottom:8px' },
    uiText('无法关联的数据显式标「未知」并单列展示，不计入任何通过率分母。')));
  if (!items.length) {
    body.push(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无无法关联记录')));
  } else {
    body.push(table({
      cols: [{ label: uiText('类别'), w: '130px' }, { label: uiText('引用'), w: '150px' }, { label: uiText('来源人'), w: '110px' },
        { label: uiText('时间'), w: '150px' }, { label: uiText('摘要') }, { label: uiText('原因'), w: '180px' }],
      rows: items,
      render: u => [
        h('span', { style: 'display:inline-flex;align-items:center;gap:6px;white-space:nowrap' },
          badge(uiText('未知'), 'amber'), h('span', { style: 'flex:none' }, HDLocale.label(u.kindLabel))),
        u.refId ? copyChip(u.refId) : h('span', { class: 'dim' }, uiText('未知')),
        h('span', null, rfeText(u.actor)),
        h('span', { class: 'mono', style: 'font-size:12px' }, rfeTimeText(u.at)),
        h('span', { style: 'word-break:break-all' }, rfeText(u.summary)),
        h('span', { class: 'dim', style: 'word-break:break-all' }, rfeText(u.reason)),
      ],
    }));
  }
  return panel({
    title: uiText('无法关联（未知）'), sub: uiText('单列对账 · 不计入任何通过率分母'),
    body,
  });
}

/* ==================== 视图主体（宿主观测页签嵌入；亦支持独立挂载兜底） ==================== */

Views.reviewFixEvidence = async function (pid, embedOpts) {
  const opts = embedOpts || {};
  /* 项目上下文（E02 prodObsStats 先例）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  const projectId = proj.id;

  /* ---------- URL 还原（evType/evStatus/evPage；宿主 onSync 委托同步，stats 同款范式） ---------- */
  const q = opts.query || currentQuery();
  let evType = q.get('evType') || '';
  let evStatus = q.get('evStatus') || '';
  let evPage = Math.max(1, Number(q.get('evPage')) || 1);

  let summaryModel = null;     // 聚合展示模型（rfeSummaryDisplay 归一）
  let defectItems = [];        // 当前页去重缺陷行
  let defectTotal = 0;
  let pageSize = 20;
  let unknownBucket = null;    // 无法关联单列数据
  let forbidden = false;       // 403 无权限态（独立提示，无重试）
  let notFound = false;        // 404 项目不存在/不可见（服务端权威）
  let loadError = null;        // 其他加载错误（可重试）
  let querySeq = 0;
  const viewAbort = new AbortController();
  let disposed = false;
  const obsPath = '/projects/' + projectId + '/observation';
  const alive = () => !disposed && currentPath() === obsPath;

  function evidenceQueryString() {
    const p = new URLSearchParams();
    if (evType) p.set('evType', evType);
    if (evStatus) p.set('evStatus', evStatus);
    if (evPage > 1) p.set('evPage', String(evPage));
    return p.toString();
  }
  function syncEvidenceUrl() {
    const qs = evidenceQueryString();
    if (typeof opts.onSync === 'function') { opts.onSync(qs); return; }
    try {
      history.replaceState(null, '', '#' + obsPath + '?tab=evidence' + (qs ? '&' + qs : ''));
    } catch (e) { /* URL 同步失败不影响观测 */ }
  }

  /* ---------- 骨架 ---------- */
  const wrap = h('div', { class: 'stack record-list', 'data-e08-view': '1' });
  const filterHost = h('div', { class: 'stack', style: 'gap:6px' });
  const summaryHost = h('div', { 'data-e08-summary': '1' });
  const defectsHost = h('div', { 'data-e08-defects': '1' });
  const unknownHost = h('div', { 'data-e08-unknown': '1' });
  const stateHost = h('div');

  if (!opts.skipHead) {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId },
        { label: uiText('产线观测'), path: obsPath }, { label: uiText('评审修复证据') }],
      title: uiText('评审修复证据'),
      sub: uiText('缺陷去重（首报保留）· 已验证修复三项证据 · 按需求类型聚合 · 无法关联未知单列。全链路只读。'),
    }));
  }

  /* ---------- 筛选胶囊（需求类型 / 展示状态；capsuleStyle 范式复用） ---------- */
  function paintFilters() {
    filterHost.innerHTML = '';
    const typeOpts = [{ value: '', label: uiText('全部类型') }];
    if (summaryModel) {
      summaryModel.knownRows.forEach(r => typeOpts.push({ value: r.reqType, label: r.typeLabel }));
    }
    if (evType && !typeOpts.some(o => o.value === evType)) typeOpts.push({ value: evType, label: rfeTypeLabel(evType) });
    const statusOpts = [{ value: '', label: uiText('全部状态') }].concat(
      ['verified', 'awaiting_fix', 'awaiting_reverify', 'rework'].map(k => ({ value: k, label: RFE_STATUS_META[k].label })));
    filterHost.append(
      h('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('需求类型')),
        rfeCapsules(uiText('按需求类型筛选'), typeOpts, evType, v => { evType = v; evPage = 1; syncEvidenceUrl(); loadAll(); })),
      h('div', { class: 'row', style: 'gap:8px;align-items:center;flex-wrap:wrap' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('状态')),
        rfeCapsules(uiText('按展示状态筛选'), statusOpts, evStatus, v => { evStatus = v; evPage = 1; syncEvidenceUrl(); loadAll(); }),
        h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新（不触发任何写入）'),
          onclick: () => loadAll() }, icon('hd-refresh', 14), uiText('刷新'))));
  }

  /* ---------- 聚合渲染（AC4：按需求类型 + 口径来源标注；未知单列） ---------- */
  function renderSummary() {
    summaryHost.innerHTML = '';
    if (!summaryModel) return;
    const t = summaryModel.totals;
    summaryHost.append(panel({
      title: uiText('按需求类型聚合'), sub: uiText('按缺陷去重，统计评审投入与修复结果'),
      body: [
        h('div', { class: 'metrics', style: 'margin-bottom:10px' },
          metric(rfeCountText(t.independentFindings), '', uiText('独立发现（去重）'),
            h('span', { class: 'dim', style: 'font-size:11px', title: uiText('同一缺陷多人报告只计一次') }, uiText('多人报告只计一次'))),
          metric(rfeCountText(t.verifiedCount), '', uiText('已验证修复'),
            h('span', { class: 'dim', style: 'font-size:11px', title: uiText('修复提交+复验通过 两项齐备；缺提交或缺复验不计；意见缺失显式未知') }, uiText('提交+复验通过'))),
          metric(rfePct(t.firstPassRate), '', uiText('首次通过率'),
            h('span', { class: 'dim', style: 'font-size:11px', title: uiText('首轮首次执行 outcome=success 的完成需求占比（E04 once 口径）；无分母显「—」') }, uiText('分母=完成需求样本（E04）')))),
        rfeSummaryTable(summaryModel),
        rfeCaliberNote(summaryModel.caliberSources),
        h('div', { class: 'hint', style: 'font-size:12px;line-height:1.7;margin-top:6px' },
          uiText("无法关联记录 {0} 条，单列于下方「无法关联（未知）」区，不计入任何通过率分母。{1}", rfeCountText(summaryModel.unknown.recordCount), (summaryModel.generatedAt ? uiText(" 聚合时间：{0}", rfeTimeText(summaryModel.generatedAt)) : ''))),
      ],
    }));
  }

  /* ---------- 缺陷列表渲染（AC1 去重行 + 分页；AC3 零发现注记） ---------- */
  function renderDefects() {
    defectsHost.innerHTML = '';
    const pages = Math.max(1, Math.ceil(defectTotal / pageSize));
    const prevBtn = h('button', { class: 'btn sm ghost', type: 'button', disabled: evPage <= 1 ? '' : null,
      'aria-label': uiText('上一页'), onclick: () => { if (evPage > 1) { evPage--; syncEvidenceUrl(); loadDefects(); } } }, icon('back', 14), uiText('上一页'));
    const nextBtn = h('button', { class: 'btn sm ghost', type: 'button', disabled: evPage >= pages ? '' : null,
      'aria-label': uiText('下一页'), onclick: () => { if (evPage < pages) { evPage++; syncEvidenceUrl(); loadDefects(); } } }, uiText('下一页'), icon('arrowRight', 14));
    const pageInfo = h('span', { class: 'hint', style: 'font-size:12px' },
      uiText("第 {0} / {1} 页 · 去重后共 {2} 条", evPage, pages, rfeCountText(defectTotal)));
    const kids = [
      rfeDefectTable(defectItems, d => openDefectDrawer(d)),
      h('div', { class: 'row', style: 'gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap' }, prevBtn, pageInfo, nextBtn),
    ];
    if (!defectItems.length) kids.push(rfeZeroNote());
    defectsHost.append(panel({
      title: uiText('缺陷去重列表'), sub: uiText('选择缺陷可查看首报、后续记录和修复证据'),
      body: kids,
    }));
  }

  function renderUnknown() {
    unknownHost.innerHTML = '';
    unknownHost.append(rfeUnknownPanel(unknownBucket));
  }

  /* ---------- 抽屉（AC1/AC2：首报+后续记录+三项证据；复用既有 Drawer 组件） ---------- */
  function openDefectDrawer(d) {
    const drawer = Drawer({
      title: uiText("缺陷证据 · {0}", (d.title || d.defectKey || uiText('未知'))),
      width: 640,
      body: rfeDefectDrawerBody(d),
      footer: [
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只读证据 · 来自评审-修复关联存储')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
      ],
    });
    return drawer;
  }

  /* ---------- 状态态（403 独立无重试 / 404 诚实空态 / 其他错误可重试） ---------- */
  function renderState() {
    stateHost.innerHTML = '';
    if (forbidden) {
      stateHost.append(h('div', { role: 'status', 'data-e08-forbidden': '1',
        style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)' },
        badge(uiText('无权限'), 'red'),
        h('span', { style: 'flex:1;min-width:200px;word-break:break-all' },
          uiText('无权限：当前账号没有本产线评审修复证据的查看权限，数据不可见（权限与项目隔离沿用现有实现）。'))));
      return true;
    }
    if (notFound) {
      stateHost.append(emptyState(uiText('项目不存在或当前账号不可见（服务端裁决）')));
      return true;
    }
    if (loadError) {
      stateHost.append(ErrorState({ title: uiText('评审修复证据加载失败'), detail: loadError, onRetry: () => loadAll() }));
      return true;
    }
    return false;
  }

  function renderAll() {
    paintFilters();
    const blocked = renderState();
    summaryHost.style.display = blocked ? 'none' : '';
    defectsHost.style.display = blocked ? 'none' : '';
    unknownHost.style.display = blocked ? 'none' : '';
    if (blocked) return;
    renderSummary();
    renderDefects();
    renderUnknown();
  }

  /* ---------- 查询（序号 + abort 丢弃迟到响应；403/404 独立态；全只读） ---------- */
  async function loadAll() {
    const seq = ++querySeq;
    forbidden = false; notFound = false; loadError = null;
    stateHost.innerHTML = '';
    summaryHost.replaceChildren(Loading(uiText('评审修复证据加载中…')));
    defectsHost.innerHTML = '';
    unknownHost.innerHTML = '';
    try {
      const params = { page: evPage, pageSize };
      if (evType) params.reqType = evType;
      if (evStatus) params.status = evStatus;
      const [sum, def] = await Promise.all([
        API.getReviewFixEvidenceSummary(projectId, { signal: viewAbort.signal }),
        API.getReviewFixEvidenceDefects(projectId, params, { signal: viewAbort.signal }),
      ]);
      if (seq !== querySeq || !alive()) return;
      summaryModel = rfeSummaryDisplay(sum);
      defectItems = (Array.isArray(def.items) ? def.items : []).map(rfeDefectDisplay);
      defectTotal = rfeNumOrNull(def.total) != null ? def.total : defectItems.length;
      pageSize = rfeNumOrNull(def.pageSize) != null ? def.pageSize : 20;
      evPage = rfeNumOrNull(def.page) != null ? def.page : evPage;
      unknownBucket = def.unknown || { total: 0, items: [] };
      renderAll();
      syncEvidenceUrl();
    } catch (e) {
      if ((e && e.aborted) || seq !== querySeq || !alive()) return;
      summaryModel = null; defectItems = []; unknownBucket = null;
      if (e && e.status === 403) forbidden = true;
      else if (e && e.status === 404) notFound = true;
      else loadError = (e && e.message) || uiText('未知错误');
      renderAll();
    }
  }

  /* 分页仅重拉缺陷列表（聚合不随分页变化，零重复请求） */
  async function loadDefects() {
    const seq = ++querySeq;
    try {
      const params = { page: evPage, pageSize };
      if (evType) params.reqType = evType;
      if (evStatus) params.status = evStatus;
      const def = await API.getReviewFixEvidenceDefects(projectId, params, { signal: viewAbort.signal });
      if (seq !== querySeq || !alive()) return;
      defectItems = (Array.isArray(def.items) ? def.items : []).map(rfeDefectDisplay);
      defectTotal = rfeNumOrNull(def.total) != null ? def.total : defectItems.length;
      pageSize = rfeNumOrNull(def.pageSize) != null ? def.pageSize : 20;
      evPage = rfeNumOrNull(def.page) != null ? def.page : evPage;
      unknownBucket = def.unknown || { total: 0, items: [] };
      renderDefects();
      renderUnknown();
      syncEvidenceUrl();
    } catch (e) {
      if ((e && e.aborted) || seq !== querySeq || !alive()) return;
      if (e && e.status === 403) { forbidden = true; renderAll(); return; }
      toast(uiText("缺陷列表加载失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  /* ---------- 面板组装 ---------- */
  wrap.append(filterHost, stateHost, summaryHost, defectsHost, unknownHost);

  /* ---------- 清理收口（页签切换经宿主 onCleanup；路由离开 registerViewTeardown 双保险） ---------- */
  function cleanup() {
    disposed = true;
    try { viewAbort.abort(); } catch (e) { /* 静默 */ }
  }
  if (typeof opts.onCleanup === 'function') opts.onCleanup(cleanup);
  registerViewTeardown(wrap, cleanup);
  /* 原位刷新（顶栏/侧栏刷新入口）：只读重拉当前筛选 */
  registerViewRefresh(wrap, () => { loadAll(); });

  /* ---------- 挂载：首查（懒加载，仅本页签请求） ---------- */
  await loadAll();
  return wrap;
};
