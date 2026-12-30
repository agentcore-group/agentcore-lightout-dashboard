/* ============================================================
   REQ-2026-1776 · 产线观测 E07：协作归因视图（协作等待 / 重复操作 / 工具失败）
   契约来源：父任务【验收标准】AC1/AC2/AC3/AC4/AC6（冻结基线 e8872b70）。
   API 契约以 BE 任务室公布稿为准（已对齐）：
   shared/subtasks/01MAWSTXVEJVB0AB27R9NA8JPX/result/api-contract.md
   （GET /requirements/:idOrCode/collab-attribution + tool-events/:spanId 下钻；
    sha256 4185968b16dfce62ddda8086db5d15527bcc8428e0f65191c857f63667c9d1a1）。
   FE 设计说明：docs/design/2026-12-28-req-2026-1776-e07-fe-attribution.md。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   形态与纪律：
   - 全宽页签「协作归因」（宿主 views-production-observation.js additive 接线），独立于共享执行选择；
     embedOpts={skipHead,query,onSync,onCleanup}（E02 stats 嵌入同款范式）。
   - 协作等待：起止事件对卡片（EventRef typeLabel/at/actorDisplayName）；缺恢复（结束）事件
     标「未闭合」且不计入已完成等待均值（AC1）；重叠区间合并后可节省交付时间差值展示
     （naiveSumMs → mergedMs → overlapSavedMs，样例数据可校验，AC2）。
     waits.stats 在场一律原样透传（服务端预归集权威，复用 E02 unionIntervals 口径）；
     缺失时 FE 按同口径纯函数派生（e07WaitStats fallback，诚实注记来源）。
   - 重复操作：按角色/工具/操作对象/版本归并（AC3，服务端归并为权威）；同一提交重复检查
     组标「候选」（candidate）；排除交互 = BE 读时 exclude 过滤器（independent-qa /
     post-revision-retest 查询参数，零持久化、零新增写操作）：切换即带参重取，
     排除后 duplicateCount/totals 随响应即时更新（无需手动刷新）。
   - 工具失败：MCP/CLI/Shell（+未归类 other 单列）分类计数胶囊（views-req-rounds.js
     capsuleStyle 同款写法），下钻至脱敏事件详情抽屉（items 内联白名单投影 +
     tool-events/:spanId 单 span 刷新）；FE 仅渲染白名单字段，不渲染原始 attributes/凭证（AC4）。
   - 五状态（ok/empty/unconfigured/forbidden/unreachable/expired）逐字消费服务端 detail 文案，
     分段独立横幅；truncated 如实披露；缺失值「—/暂无/未知」绝不显 0（真实 0 是证据原样显示）。
   - 时长复用 spFmtDur、时间复用 fmtEvtTime；既有组件与 CSS token，无新色板、无新增 CSS 文件（AC6）。
   - 权限与项目隔离沿用现有实现：findRequirement 404 优先 + requireProjectRole(viewer) 403
     由后端门禁权威；401 走 api.js 全局单点治理；403 独立提示无重试；FE 不本地预判。
   - 竞态：请求序号 + 视图级 AbortController 丢弃迟到响应；alive()=disposed+路径（paint 无关，
     E02 返修缺陷#1 同款）；页签切换经宿主 onCleanup 收口、路由离开 registerViewTeardown 双保险。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 缺失值格式化（冻结：缺失「—/暂无/未知」，绝不显 0；真实 0 是证据原样显示） ---------- */

/** 毫秒 → 时长文本：null/非数值 → 「—」；数值 → spFmtDur 同款 */
function e07MsText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return (typeof spFmtDur === 'function') ? spFmtDur(ms) : String(Math.floor(ms / 1000)) + 's';
}

/** 计数/整数 → 文本：null/非数值 → 「—」；0 是证据原样显示 */
function e07CountText(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return String(n);
}

/** 文本字段：null/空串 → 「暂无」；有值原样字符串化 */
function e07Text(v) { return (v == null || v === '') ? uiText('暂无') : String(v); }

/** 数值归一：仅有限数值保留，其余 → null（不造数、不把缺失记 0） */
function e07NumOrNull(v) { return (typeof v === 'number' && Number.isFinite(v)) ? v : null; }

/** ISO 时间 → 展示文本（fmtEvtTime 同款；缺失/解析失败 → 「未知」） */
function e07TimeText(iso) {
  if (!iso) return uiText('未知');
  return (typeof fmtEvtTime === 'function') ? fmtEvtTime(iso) : String(iso);
}

/* ---------- 冻结枚举（BE 契约 §1/§2 对齐） ---------- */

/** 等待种类 → 缺省中文标签（kindLabel 在场以服务端为准） */
const E07_WAIT_KIND = { ack: uiText('启动等待'), review: uiText('评审等待'), reschedule: uiText('重新调度等待'), blocked: uiText('阻塞等待') };

/** 读时排除过滤器（BE exclude 查询参数子集；零持久化、零新增写操作） */
const E07_EXCLUDE_FILTERS = [
  { key: 'independent-qa', label: uiText('独立 QA 验证'), field: 'independentQa' },
  { key: 'post-revision-retest', label: uiText('改版后复测'), field: 'postRevisionRetest' },
];

/** 工具失败分类（顺序冻结；other=未归类单列不造语义；计数缺失显「—」，真实 0 原样显示） */
const E07_TOOL_CLASSES = [
  { key: 'mcp', label: 'MCP' },
  { key: 'cli', label: 'CLI' },
  { key: 'shell', label: 'Shell' },
  { key: 'other', label: uiText('其他') },
];

/** 分段五状态 → 徽标色调（文案逐字消费服务端 detail，不复制字典） */
const E07_STATE_TONE = { ok: 'green', empty: 'gray', unconfigured: 'amber', forbidden: 'red', unreachable: 'amber', expired: 'amber' };
const E07_STATE_LABEL = { ok: uiText('正常'), empty: uiText('无数据'), unconfigured: uiText('未配置'), forbidden: uiText('无权限'), unreachable: uiText('通道不可达'), expired: uiText('超出保留期') };

/* ---------- 协作等待：区间归一与口径（AC1/AC2） ---------- */

/** EventRef 白名单归一（BE §1：eventId/type/typeLabel/at/actorId/actorDisplayName） */
function e07EventRef(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return {
    eventId: raw.eventId || null,
    type: raw.type || null,
    typeLabel: raw.typeLabel || raw.type || null,
    at: raw.at || null,
    actorId: raw.actorId || null,
    actorDisplayName: raw.actorDisplayName || null,
  };
}

/** 等待区间归一：closed 优先服务端布尔，缺失按结束事件在场推导；
    durationMs 优先服务端数值，缺失且已闭合按起止时间差推导；未闭合时长恒 null（显「—」，不按 now 推断）。 */
function e07Interval(raw) {
  const r = raw || {};
  const startEvent = e07EventRef(r.startEvent);
  const endEvent = e07EventRef(r.endEvent);
  const closed = (typeof r.closed === 'boolean') ? r.closed : !!(endEvent && endEvent.at);
  let durationMs = e07NumOrNull(r.durationMs);
  if (durationMs == null && closed && startEvent && startEvent.at && endEvent && endEvent.at) {
    const d = Date.parse(endEvent.at) - Date.parse(startEvent.at);
    if (Number.isFinite(d) && d >= 0) durationMs = d;
  }
  const kind = E07_WAIT_KIND[r.kind] ? r.kind : null;
  return {
    kind,
    kindLabel: HDLocale.label(r.kindLabel) || (kind ? E07_WAIT_KIND[kind] : uiText('等待')),
    subTaskId: r.subTaskId || null,
    startEvent, endEvent, closed,
    statusLabel: HDLocale.label(r.statusLabel) || (closed ? uiText('已闭合') : uiText('未闭合')),
    durationMs: closed ? durationMs : null,
  };
}

/** 已闭合区间重叠合并（纯函数，样例可校验；E02 unionIntervals 同口径：重叠/相接合并）：
    按起点排序，重叠/相接区间并为一段，返回并集时长与合并段。非法时间区间跳过（不造数）。 */
function e07MergeIntervals(intervals) {
  const spans = [];
  (Array.isArray(intervals) ? intervals : []).forEach(iv => {
    if (!iv || !iv.closed || !iv.startEvent || !iv.endEvent) return;
    const s = Date.parse(iv.startEvent.at), e = Date.parse(iv.endEvent.at);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return;
    spans.push({ s, e });
  });
  spans.sort((a, b) => a.s - b.s || a.e - b.e);
  const merged = [];
  spans.forEach(sp => {
    const last = merged[merged.length - 1];
    if (last && sp.s <= last.e) { if (sp.e > last.e) last.e = sp.e; }
    else merged.push({ s: sp.s, e: sp.e });
  });
  const mergedMs = merged.reduce((sum, sp) => sum + (sp.e - sp.s), 0);
  return {
    mergedMs,
    segments: merged.map(sp => ({ startAt: new Date(sp.s).toISOString(), endAt: new Date(sp.e).toISOString() })),
  };
}

/** 等待统计：stats 在场一律原样透传（服务端预归集权威，FE 不重算）；
    缺失 → 按同口径从区间派生（仅已闭合入均值；重叠合并后统计可节省差值）。
    derived 标记供来源注记（诚实披露口径来源）。 */
function e07WaitStats(items, stats) {
  const list = Array.isArray(items) ? items : [];
  const closed = list.filter(iv => iv.closed);
  if (stats && typeof stats === 'object') {
    return {
      total: e07NumOrNull(stats.total) != null ? stats.total : list.length,
      closed: e07NumOrNull(stats.closed) != null ? stats.closed : closed.length,
      unclosed: e07NumOrNull(stats.unclosed) != null ? stats.unclosed : list.length - closed.length,
      avgClosedWaitMs: e07NumOrNull(stats.avgClosedWaitMs),
      naiveSumMs: e07NumOrNull(stats.naiveSumMs),
      mergedMs: e07NumOrNull(stats.mergedMs),
      overlapSavedMs: e07NumOrNull(stats.overlapSavedMs),
      derived: false,
    };
  }
  const durations = closed.map(iv => iv.durationMs).filter(ms => ms != null);
  const naiveSumMs = durations.length ? durations.reduce((a, b) => a + b, 0) : null;
  const avgClosedWaitMs = durations.length ? Math.round(naiveSumMs / durations.length) : null;
  const mergedMs = closed.length ? e07MergeIntervals(closed).mergedMs : null;
  const overlapSavedMs = (naiveSumMs != null && mergedMs != null) ? naiveSumMs - mergedMs : null;
  return {
    total: list.length, closed: closed.length, unclosed: list.length - closed.length,
    avgClosedWaitMs, naiveSumMs, mergedMs, overlapSavedMs,
    derived: true,
  };
}

/* ---------- 重复操作：归并组归一（AC3，服务端归并/计数为权威） ---------- */

/** 可排除标记归一（BE excludable 双键布尔/计数） */
function e07Excludable(raw) {
  const r = raw || {};
  return { independentQa: r.independentQa === true || e07NumOrNull(r.independentQa) || 0,
    postRevisionRetest: r.postRevisionRetest === true || e07NumOrNull(r.postRevisionRetest) || 0 };
}

/** ToolOp 白名单投影（BE §1；attributes 原文绝不入口）：
    spanId/traceId/at/durationMs/agentId/role/tool/klass/target/version/outcome/isCheck/excludable/commandPreview */
function e07ToolOp(raw) {
  const r = raw || {};
  return {
    spanId: r.spanId || null,
    traceId: r.traceId || null,
    at: r.at || null,
    durationMs: e07NumOrNull(r.durationMs),
    agentId: r.agentId || null,
    role: r.role || null,
    tool: r.tool || null,
    klass: E07_TOOL_CLASSES.some(c => c.key === r.klass) ? r.klass : null,
    target: r.target || null,
    version: r.version || null,
    outcome: (r.outcome === 'success' || r.outcome === 'failed' || r.outcome === 'unknown') ? r.outcome : 'unknown',
    isCheck: r.isCheck === true,
    excludable: e07Excludable(r.excludable),
    commandPreview: r.commandPreview || null,
  };
}

/** ToolFailure = ToolOp + errorKind/errorMessage（脱敏后文本原样透传） */
function e07ToolFailure(raw) {
  const r = raw || {};
  return Object.assign(e07ToolOp(r), {
    errorKind: r.errorKind || null,
    errorMessage: r.errorMessage || null,
  });
}

/** 归并组归一：归并键 = 角色 × 工具 × 操作对象 × 版本；计数（occurrences/excludedCount/
    duplicateCount）与 candidate 一律服务端权威透传（duplicateCount = max(0, 保留次数 − 1)）。 */
function e07DupGroup(raw) {
  const r = raw || {};
  return {
    role: r.role || null,
    roleLabel: r.roleLabel || r.role || uiText('未知'),
    tool: r.tool || null,
    klass: E07_TOOL_CLASSES.some(c => c.key === r.klass) ? r.klass : null,
    target: r.target || null,
    version: r.version || null,
    occurrences: e07NumOrNull(r.occurrences),
    excludedCount: e07NumOrNull(r.excludedCount),
    duplicateCount: e07NumOrNull(r.duplicateCount),
    candidate: r.candidate === true,
    excludable: e07Excludable(r.excludable),
    events: (Array.isArray(r.events) ? r.events : []).map(e07ToolOp),
  };
}

/** 分段状态归一（五状态 + detail + truncated；未知状态回落 unreachable 语义不造数据） */
function e07Section(raw) {
  const r = raw || {};
  const state = E07_STATE_TONE[r.state] ? r.state : 'unreachable';
  return { state, detail: r.detail || null, truncated: r.truncated === true };
}

/* ---------- 整体展示模型（纯归一；服务端字段原样透传，缺失 null 不造数） ---------- */

function e07Display(dto) {
  const d = dto || {};
  const w = d.waits || {};
  const dup = d.duplicates || {};
  const tf = d.toolFailures || {};
  const items = (Array.isArray(w.items) ? w.items : []).map(e07Interval);
  const byClass = tf.byClass || {};
  const dupTotals = dup.totals || {};
  return {
    requirementId: e07NumOrNull(d.requirementId),
    requirementCode: d.requirementCode || null,
    taskId: d.taskId || null,
    window: (d.window && typeof d.window === 'object') ? { from: d.window.from || null, to: d.window.to || null } : null,
    waits: Object.assign(e07Section(w), {
      items,
      stats: e07WaitStats(items, w.stats),
    }),
    duplicates: Object.assign(e07Section(dup), {
      exclude: (Array.isArray(dup.exclude) ? dup.exclude : []).filter(k => E07_EXCLUDE_FILTERS.some(f => f.key === k)),
      groups: (Array.isArray(dup.groups) ? dup.groups : []).map(e07DupGroup),
      totals: {
        operations: e07NumOrNull(dupTotals.operations),
        duplicateCount: e07NumOrNull(dupTotals.duplicateCount),
        excludedCount: e07NumOrNull(dupTotals.excludedCount),
        candidateGroups: e07NumOrNull(dupTotals.candidateGroups),
      },
    }),
    toolFailures: Object.assign(e07Section(tf), {
      byClass: E07_TOOL_CLASSES.map(c => ({
        key: c.key, label: c.label,
        count: e07NumOrNull(byClass[c.key]),
      })),
      total: e07NumOrNull(tf.total),
      items: (Array.isArray(tf.items) ? tf.items : []).map(e07ToolFailure),
    }),
    notes: (Array.isArray(d.notes) ? d.notes : []).filter(n => typeof n === 'string' && n),
  };
}

/** exclude 集合 → 查询参数值（逗号分隔子集；空集 → ''，qs() 自动省略） */
function e07ExcludeParam(excludeSet) {
  return E07_EXCLUDE_FILTERS.filter(f => excludeSet && excludeSet.has(f.key)).map(f => f.key).join(',');
}

/* ---------- segBody 同款行式布局（dim 标签 min-width:96px + mono 值 + 来源注记） ---------- */

function e07Row(label, valueNode) {
  return h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.7' },
    h('span', { class: 'dim', style: 'flex:none;min-width:96px' }, label), valueNode);
}
function e07Txt(s, mono) {
  return h('span', { class: mono ? 'mono' : null, style: 'word-break:break-all' }, s);
}

/** 分段状态横幅（五状态独立提示；detail 逐字消费服务端文案；truncated 如实披露） */
function e07SectionBanner(section, name) {
  const wrap = h('div', { class: 'stack', style: 'gap:6px' });
  if (section.state !== 'ok') {
    wrap.append(h('div', { role: 'status', 'data-e07-state': name + ':' + section.state,
      style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)' },
      badge(E07_STATE_LABEL[section.state] || section.state, E07_STATE_TONE[section.state] || 'gray'),
      h('span', { style: 'flex:1;min-width:200px;word-break:break-all' },
        section.detail || (name + '：' + (E07_STATE_LABEL[section.state] || section.state)))));
  }
  if (section.truncated) {
    wrap.append(h('div', { role: 'status', 'data-e07-truncated': name,
      style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)' },
      badge(uiText('统计不完整'), 'amber'),
      h('span', { style: 'flex:1;min-width:200px;word-break:break-all' },
        uiText("统计不完整：{0}响应达上限被截断，以下仅为已归集部分；缺失值以「—」显示，不记 0。", name))));
  }
  return wrap;
}

/* ---------- 协作等待渲染（AC1/AC2） ---------- */

/** 单个 EventRef 节点（typeLabel + 时间 + actorDisplayName；缺失 → 「未知」不造事件） */
function e07EventNode(ev) {
  if (!ev) return h('span', { class: 'dim' }, uiText('未知'));
  const actor = ev.actorDisplayName || ev.actorId;
  return h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
    h('span', { style: 'font-weight:600' }, e07Text(ev.typeLabel)),
    h('span', { class: 'mono dim', style: 'font-size:11.5px', title: ev.at || uiText('时间缺失') }, e07TimeText(ev.at)),
    actor ? h('span', { class: 'dim', style: 'font-size:11.5px' }, actor) : null);
}

/** 等待区间卡片：起止事件对 + 时长；缺恢复事件 → 「未闭合」徽标 + 时长「—」+ 不入均值注记（AC1） */
function e07IntervalCard(iv) {
  const statusBadge = badge(HDLocale.label(iv.statusLabel), iv.closed ? 'green' : 'amber');
  return h('div', {
    style: 'border:1px solid var(--line);border-radius:8px;background:var(--bg1);padding:8px 10px',
    'data-e07-interval': iv.subTaskId || '', 'data-closed': iv.closed ? '1' : '0',
  },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px' },
      badge(HDLocale.label(iv.kindLabel), 'gray'), statusBadge,
      iv.subTaskId ? copyChip(iv.subTaskId) : h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('顶层任务域')),
      h('span', { class: 'spacer' }),
      h('span', { class: 'mono', style: 'font-size:12.5px', title: iv.durationMs == null ? uiText('缺失/未闭合（—）') : uiText("精确值：{0}ms", iv.durationMs) },
        e07MsText(iv.durationMs))),
    h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.8;flex-wrap:wrap' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('起')), e07EventNode(iv.startEvent)),
    h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.8;flex-wrap:wrap' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('止')),
      iv.endEvent ? e07EventNode(iv.endEvent) : h('span', { class: 'dim' }, uiText('恢复事件缺失'))),
    iv.closed ? null : h('div', { class: 'hint', style: 'font-size:11.5px;margin-top:2px;color:var(--amber)' },
      uiText('未闭合区间不计入已完成等待均值')));
}

/** 等待统计行（均值仅已闭合；可节省差值 = 直接累加 − 合并并集；来源注记诚实披露） */
function e07WaitStatsRows(model) {
  const s = model.waits.stats;
  const srcNote = s.derived ? uiText('（FE 按同口径从区间派生）') : uiText('（服务端预归集）');
  const win = model.window;
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e07-wait-stats': '1' },
    win ? e07Row(uiText('执行窗口'), e07Txt(e07TimeText(win.from) + ' → ' + e07TimeText(win.to), true)) : null,
    e07Row(uiText('已完成等待均值'), h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
      h('span', { class: 'mono', 'data-e07-avg': '1', title: uiText("仅已闭合样本（未闭合不计入）；精确值：{0}", (s.avgClosedWaitMs == null ? uiText('缺失') : s.avgClosedWaitMs + 'ms')) },
        e07MsText(s.avgClosedWaitMs)),
      h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("仅已闭合 {0} / {1} 段{2}", e07CountText(s.closed), e07CountText(s.total), srcNote)))),
    e07Row(uiText('未闭合区间'), h('span', { style: 'display:inline-flex;align-items:center;gap:6px' },
      badge(uiText('未闭合'), 'amber'),
      h('span', { class: 'mono', 'data-e07-unclosed': '1' }, e07CountText(s.unclosed)),
      h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('不计入完成均值')))),
    e07Row(uiText('可节省交付时间'), h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap', 'data-e07-savable': '1' },
      h('span', { class: 'mono', title: uiText('重叠区间合并前直接累加（naiveSumMs）') }, e07MsText(s.naiveSumMs)),
      h('span', { class: 'dim' }, '→'),
      h('span', { class: 'mono', title: uiText('重叠区间合并后并集（mergedMs）') }, e07MsText(s.mergedMs)),
      h('span', { class: 'dim' }, uiText('→ 可节省')),
      h('b', { class: 'mono', style: 'color:var(--green)', title: uiText("差值 = 直接累加 − 合并并集（overlapSavedMs）；精确值：{0}", (s.overlapSavedMs == null ? uiText('缺失') : s.overlapSavedMs + 'ms')) },
        e07MsText(s.overlapSavedMs)))),
    h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.6' },
      uiText('口径：并行（重叠）等待区间合并后统计，不累加为可节省交付时间；未闭合区间不入均值与差值。')));
}

/* ---------- 重复操作渲染（AC3） ---------- */

/** 排除过滤器切换胶囊（读时 exclude 参数；aria-pressed；切换即带参重取，计数随响应即时更新） */
function e07ExcludeToggles(model, excludeSet, onToggle) {
  const row = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap', 'data-e07-exclude-toggles': '1' });
  // 可排除计数 = 各组 excludable 求和（服务端标记，供展示；排除生效以响应 exclude/excludedCount 为准）
  const sums = { independentQa: 0, postRevisionRetest: 0 };
  model.duplicates.groups.forEach(g => {
    sums.independentQa += g.excludable.independentQa || 0;
    sums.postRevisionRetest += g.excludable.postRevisionRetest || 0;
  });
  E07_EXCLUDE_FILTERS.forEach(f => {
    const on = !!(excludeSet && excludeSet.has(f.key));
    const cap = h('span', {
      role: 'button', tabindex: '0', 'data-e07-exclude': f.key, 'aria-pressed': on ? 'true' : 'false',
      'aria-label': uiText("{0}（读时过滤器，不写服务端）", (on ? uiText('取消排除') : uiText('排除')) + f.label),
      style: e07CapsuleStyle(on),
      onclick: () => { if (typeof onToggle === 'function') onToggle(f.key); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (typeof onToggle === 'function') onToggle(f.key); } },
    },
      h('span', null, (on ? uiText('已排除 · ') : uiText('排除 · ')) + f.label),
      h('b', { class: 'mono', title: uiText('可排除操作数（服务端标记）') }, e07CountText(sums[f.field])));
    row.append(cap);
  });
  return row;
}

/** 归并列表（table() 复用）：操作次数 / 已排除 / 重复次数（服务端权威，排除后随响应更新）/ 候选徽标 */
function e07DupTable(model, onGroup) {
  const groups = model.duplicates.groups;
  return table({
    cols: [
      { label: uiText('角色') },
      { label: uiText('工具') },
      { label: uiText('操作对象') },
      { label: uiText('版本') },
      { label: uiText('操作次数'), w: '80px' },
      { label: uiText('已排除'), w: '70px' },
      { label: uiText('重复次数'), w: '80px' },
      { label: uiText('候选'), w: '70px' },
    ],
    rows: groups,
    empty: uiText('暂无重复操作记录'),
    onRow: g => { if (typeof onGroup === 'function') onGroup(g); },
    render: g => [
      h('span', null, g.roleLabel),
      h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
        h('span', { class: 'mono', style: 'font-size:12px' }, e07Text(g.tool)),
        g.klass ? badge((E07_TOOL_CLASSES.find(c => c.key === g.klass) || {}).label || g.klass, 'gray') : null),
      h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, e07Text(g.target)),
      h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all', title: g.version || uiText('版本缺失') },
        g.version ? g.version.slice(0, 12) : uiText('暂无')),
      h('span', { class: 'mono' }, e07CountText(g.occurrences)),
      h('span', { class: 'mono', style: (g.excludedCount || 0) > 0 ? 'color:var(--green)' : null,
        title: uiText('读时 exclude 过滤器命中数（零持久化）') }, e07CountText(g.excludedCount)),
      h('span', { class: 'mono', 'data-e07-dup-count': [g.role, g.tool, g.target, g.version].join('|'),
        title: uiText('duplicateCount = max(0, 保留次数 − 1)；首次操作不计重复') }, e07CountText(g.duplicateCount)),
      g.candidate ? badge(uiText('候选'), 'purple') : h('span', { class: 'dim' }, '—'),
    ],
  });
}

/** 组明细（抽屉体）：服务端计数 + 排除后保留的操作明细（脱敏白名单投影） */
function e07GroupDetail(group) {
  const rows = group.events.map(o => h('div', { style: 'border-top:1px dashed var(--line);padding:6px 0', 'data-e07-op': o.spanId || '' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px' },
      h('span', { class: 'mono dim', title: o.at || uiText('时间缺失') }, e07TimeText(o.at)),
      badge(o.tool || uiText('未知工具'), 'gray'),
      o.role ? badge(o.role, 'gray') : null,
      o.isCheck ? badge(uiText('检查类'), 'cyan') : null,
      o.excludable.independentQa ? badge(uiText('独立 QA 验证'), 'cyan') : null,
      o.excludable.postRevisionRetest ? badge(uiText('改版后复测'), 'cyan') : null,
      o.outcome === 'failed' ? badge(uiText('失败'), 'red') : null,
      h('span', { class: 'spacer' }),
      h('span', { class: 'mono dim', style: 'font-size:11.5px' }, e07MsText(o.durationMs))),
    o.target ? h('div', { class: 'mono dim', style: 'font-size:11.5px;margin-top:2px;word-break:break-all' }, o.target) : null,
    o.commandPreview ? h('div', { class: 'mono', style: 'font-size:11.5px;margin-top:2px;word-break:break-all;color:var(--ink2)' }, o.commandPreview) : null));
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e07-group-detail': '1' },
    e07Row(uiText('归并键'), e07Txt(group.roleLabel + ' / ' + e07Text(group.tool) + ' / ' + e07Text(group.target) + ' / ' + e07Text(group.version))),
    e07Row(uiText('操作 / 排除 / 重复'), h('span', { class: 'mono', 'data-e07-group-counts': '1' },
      e07CountText(group.occurrences) + ' / ' + e07CountText(group.excludedCount) + ' / ' + e07CountText(group.duplicateCount))),
    group.candidate ? e07Row(uiText('候选标记'), badge(uiText('同一提交重复检查候选'), 'purple')) : null,
    h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.6;margin:4px 0' },
      uiText('明细为排除后保留的操作（脱敏白名单投影）；排除经读时 exclude 过滤器生效，零持久化、不新增写操作。')),
    rows.length ? h('div', null, rows) : emptyState(uiText('该组暂无保留操作明细')));
}

/* ---------- 工具失败渲染（AC4） ---------- */

/** 胶囊样式（views-req-rounds.js capsuleStyle 同款写法：既有 CSS 变量，深浅主题自适应） */
function e07CapsuleStyle(selected) {
  return 'display:inline-flex;align-items:center;gap:6px;flex:none;padding:4px 12px;border-radius:999px;cursor:pointer;'
    + 'border:1px solid ' + (selected ? 'var(--blue)' : 'var(--line)') + ';'
    + 'background:' + (selected ? 'var(--subtle-2)' : 'transparent') + ';'
    + 'color:' + (selected ? 'var(--ink)' : 'var(--ink2)') + ';font-size:12.5px';
}

/** 分类计数胶囊行（MCP/CLI/Shell/其他；点击下钻脱敏事件抽屉；键盘可达） */
function e07ToolClassCapsules(model, onDrill) {
  const row = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap', 'data-e07-tool-cats': '1' });
  model.toolFailures.byClass.forEach(c => {
    const cap = h('span', {
      role: 'button', tabindex: '0', 'data-e07-tool-cat': c.key,
      'aria-label': uiText("下钻 {0} 类工具失败脱敏事件", c.label),
      style: e07CapsuleStyle(false),
      onclick: () => { if (typeof onDrill === 'function') onDrill(c.key); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (typeof onDrill === 'function') onDrill(c.key); } },
    },
      h('span', null, c.label),
      h('b', { class: 'mono', title: c.count == null ? uiText('缺失（—）') : uiText("精确值：{0}", c.count) }, e07CountText(c.count)));
    row.append(cap);
  });
  return row;
}

/** 脱敏失败事件列表（白名单字段；commandPreview/errorMessage 为服务端脱敏文本原样渲染） */
function e07ToolFailureList(events, onRefresh) {
  if (!events.length) return emptyState(uiText('该分类暂无失败事件'));
  return h('div', { class: 'stack', style: 'gap:6px', 'data-e07-tool-events': '1' },
    events.map(ev => h('div', { style: 'border:1px solid var(--line);border-radius:8px;background:var(--bg1);padding:8px 10px', 'data-e07-tool-event': ev.spanId || '' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px' },
        h('span', { class: 'mono dim', style: 'font-size:11.5px', title: ev.at || uiText('时间缺失') }, e07TimeText(ev.at)),
        badge(ev.tool || uiText('未知工具'), 'gray'),
        ev.role ? badge(ev.role, 'gray') : null,
        ev.errorKind ? badge(ev.errorKind, 'red') : null,
        ev.agentId ? h('span', { class: 'mono dim', style: 'font-size:11px' }, ev.agentId) : null,
        h('span', { class: 'spacer' }),
        (ev.spanId && typeof onRefresh === 'function') ? h('button', {
          class: 'btn sm ghost', type: 'button', 'data-e07-span-refresh': ev.spanId,
          title: uiText('按 spanId 刷新单事件脱敏详情（只读）'),
          onclick: e => { e.stopPropagation(); onRefresh(ev); },
        }, icon('hd-refresh', 14), uiText('刷新详情')) : null),
      ev.errorMessage ? h('div', { style: 'font-size:12.5px;line-height:1.7;color:var(--red);word-break:break-all' }, ev.errorMessage) : null,
      ev.commandPreview ? h('div', { class: 'mono', style: 'font-size:11.5px;line-height:1.6;color:var(--ink2);white-space:pre-wrap;word-break:break-all;margin-top:4px' }, ev.commandPreview) : null,
      ev.target ? h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:2px;word-break:break-all' }, uiText("对象：{0}", ev.target)) : null)));
}

/** 口径注记（notes 原样列表） */
function e07Notes(notes) {
  if (!notes.length) return null;
  return h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.7', 'data-e07-notes': '1' },
    notes.map(n => h('div', null, '· ' + n)));
}

/* ==================== 视图主体（宿主观测页签嵌入；亦支持独立挂载兜底） ==================== */

Views.prodObsAttribution = async function (pid, embedOpts) {
  const opts = embedOpts || {};
  /* 项目上下文（E02 先例）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  const projectId = proj.id;

  /* ---------- URL 还原（attrReq/attrExcl；宿主 onSync 委托同步，E02 同款范式） ---------- */
  const q = opts.query || currentQuery();
  let reqCode = q.get('attrReq') || '';
  let excludeSet = new Set((q.get('attrExcl') || '').split(',').filter(k => E07_EXCLUDE_FILTERS.some(f => f.key === k)));
  let reqItems = [];
  let model = null;            // 当前展示模型（e07Display 归一）
  let forbidden = false;       // 403 无权限态（独立提示，无重试）
  let notFound = false;        // 404 需求不存在/当前项目不可见（服务端权威）
  let loadError = null;        // 其他加载错误（可重试）
  let attrSeq = 0;
  const viewAbort = new AbortController();
  let disposed = false;
  const obsPath = '/projects/' + projectId + '/observation';
  /* 存活判定：disposed+路径（E02 返修缺陷#1 同款）；宿主经 isAlive 传入实例守卫
     （E07 缺陷修复：HDLoader 异步排队下被取代宿主的嵌入视图续体早退） */
  const alive = () => !disposed && currentPath() === obsPath
    && (typeof opts.isAlive !== 'function' || opts.isAlive());

  function syncAttrUrl() {
    const parts = [];
    if (reqCode) parts.push('attrReq=' + encodeURIComponent(reqCode));
    const ex = e07ExcludeParam(excludeSet);
    if (ex) parts.push('attrExcl=' + encodeURIComponent(ex));
    const canonical = '#/projects/' + projectId + '/observation-attribution' + (parts.length ? '?' + parts.join('&') : '');
    if (typeof opts.onSync === 'function') { opts.onSync(canonical); return; }
    try {
      history.replaceState(null, '', '#/projects/' + projectId + '/observation?tab=attribution'
        + (parts.length ? '&' + parts.join('&') : ''));
    } catch (e) { /* URL 同步失败不影响观测 */ }
  }

  /* ---------- 骨架 ---------- */
  const wrap = h('div', { class: 'stack', 'data-e07-attribution': '1' });
  const reqSelHost = h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
  const bannerHost = h('div');
  const stateHost = h('div');
  const waitStatsHost = h('div');
  const waitListHost = h('div');
  const dupToggleHost = h('div');
  const dupTotalHost = h('div');
  const dupHost = h('div', { 'data-e07-dup': '1' });
  const toolHost = h('div', { 'data-e07-tool': '1' });
  const notesHost = h('div');

  if (!opts.skipHead) {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId },
        { label: uiText('产线观测'), path: obsPath }, { label: uiText('协作归因') }],
      title: uiText('协作归因'),
      sub: uiText('协作等待（起止事件对 / 未闭合 / 重叠合并）· 重复操作（归并 / 候选 / 读时排除）· 工具失败（MCP/CLI/Shell 下钻脱敏）。只读观测，不新增写操作。'),
    }));
  }

  /* ---------- 需求选择 + 只读刷新 ---------- */
  function paintReqSelect() {
    reqSelHost.innerHTML = '';
    const options = reqItems.map(r => ({ value: r.id, label: r.id + ' · ' + (r.title || '') }));
    if (reqCode && !reqItems.some(r => r.id === reqCode)) options.unshift({ value: reqCode, label: reqCode });
    const selEl = select({
      options: [{ value: '', label: uiText('请选择需求') }].concat(options),
      value: reqCode,
      onChange: v => {
        reqCode = v || '';
        syncAttrUrl();
        loadAttribution();
      },
    });
    selEl.setAttribute('aria-label', uiText('选择需求'));
    selEl.style.maxWidth = '420px';
    reqSelHost.append(
      h('span', { class: 'hint', style: 'flex:none' }, uiText('需求')), selEl,
      h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新当前需求归因数据'),
        onclick: () => loadAttribution() }, icon('hd-refresh', 14), uiText('刷新')));
  }

  /* ---------- 横幅（整页 403 + 分段五状态/截断，独立提示） ---------- */
  function paintBanners() {
    bannerHost.innerHTML = '';
    if (forbidden) {
      bannerHost.append(h('div', { role: 'status', 'data-e07-missing': 'forbidden',
        style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)' },
        badge(uiText('无权限'), 'red'),
        h('span', { style: 'flex:1;min-width:200px;word-break:break-all' },
          uiText('无权限：当前账号没有本需求协作归因的查看权限，数据不可见（权限与项目隔离沿用现有实现）。'))));
      return;
    }
    if (!model) return;
    bannerHost.append(e07SectionBanner(model.waits, uiText('协作等待')));
    bannerHost.append(e07SectionBanner(model.duplicates, uiText('重复操作')));
    bannerHost.append(e07SectionBanner(model.toolFailures, uiText('工具失败')));
  }

  /* ---------- 三段渲染 ---------- */
  function renderWaiting() {
    waitStatsHost.innerHTML = '';
    waitListHost.innerHTML = '';
    if (!model) return;
    if (model.waits.state !== 'ok' && !model.waits.items.length) {
      waitListHost.append(emptyState(model.waits.detail || uiText('暂无协作等待区间')));
      return;
    }
    waitStatsHost.append(e07WaitStatsRows(model));
    if (!model.waits.items.length) { waitListHost.append(emptyState(uiText('暂无协作等待区间'))); return; }
    waitListHost.append(h('div', { class: 'stack', style: 'gap:8px;margin-top:8px' },
      model.waits.items.map(e07IntervalCard)));
  }

  function renderDuplicates() {
    dupToggleHost.innerHTML = '';
    dupTotalHost.innerHTML = '';
    dupHost.innerHTML = '';
    if (!model) return;
    dupToggleHost.append(e07ExcludeToggles(model, excludeSet, key => {
      // 读时排除过滤器切换：带参重取（GET），排除后计数随响应即时更新（零写操作）
      if (excludeSet.has(key)) excludeSet.delete(key); else excludeSet.add(key);
      syncAttrUrl();
      loadAttribution();
    }));
    const t = model.duplicates.totals;
    dupTotalHost.append(e07Row(uiText('总计（操作 / 重复 / 排除）'), h('span', { class: 'mono', 'data-e07-dup-total': '1' },
      uiText("{0} / {1} / {2}（候选组 {3}）", e07CountText(t.operations), e07CountText(t.duplicateCount), e07CountText(t.excludedCount), e07CountText(t.candidateGroups)))));
    if (model.duplicates.state !== 'ok' && !model.duplicates.groups.length) {
      dupHost.append(emptyState(model.duplicates.detail || uiText('暂无重复操作记录')));
      return;
    }
    dupHost.append(e07DupTable(model, g => openGroupDrawer(g)));
  }

  function renderTools() {
    toolHost.innerHTML = '';
    if (!model) return;
    toolHost.append(e07ToolClassCapsules(model, key => openToolDrawer(key)));
    if (model.toolFailures.state !== 'ok' && !model.toolFailures.items.length) {
      toolHost.append(h('div', { style: 'margin-top:8px' }, emptyState(model.toolFailures.detail || uiText('暂无工具失败记录'))));
      return;
    }
    if (!model.toolFailures.items.length) {
      toolHost.append(h('div', { style: 'margin-top:8px' }, emptyState(uiText('暂无工具失败记录'))));
      return;
    }
    toolHost.append(h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.6;margin-top:8px' },
      uiText('点击分类胶囊下钻脱敏事件详情；事件文本为服务端脱敏输出，不含凭证与未脱敏原文。')));
  }

  function renderAll() {
    paintReqSelect();
    paintBanners();
    renderWaiting();
    renderDuplicates();
    renderTools();
    notesHost.innerHTML = '';
    if (model) { const n = e07Notes(model.notes); if (n) notesHost.append(n); }
  }

  /* ---------- 组明细抽屉（只读明细；排除经面板过滤器生效） ---------- */
  function openGroupDrawer(group) {
    const drawer = Drawer({
      title: uiText("重复操作明细 · {0} / {1}", group.roleLabel, e07Text(group.tool)),
      width: 640,
      body: e07GroupDetail(group),
      footer: [
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只读明细 · 排除经读时过滤器（不写服务端）')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
      ],
    });
    return drawer;
  }

  /* ---------- 工具失败下钻抽屉（脱敏白名单渲染 + 单 span 只读刷新） ---------- */
  function openToolDrawer(key) {
    const meta = E07_TOOL_CLASSES.find(c => c.key === key);
    const events = model ? model.toolFailures.items.filter(ev => ev.klass === key) : [];
    const bodyHost = h('div');
    const paintList = list => { bodyHost.replaceChildren(e07ToolFailureList(list, ev => refreshSpan(ev, list))); };
    async function refreshSpan(ev, list) {
      try {
        const r = await API.getCollabAttributionToolEvent(reqCode, ev.spanId, model && model.taskId ? { taskId: model.taskId } : {}, { signal: viewAbort.signal });
        if (!alive()) return;
        const fresh = e07ToolFailure(r && r.event);
        const i = list.findIndex(x => x.spanId === ev.spanId);
        if (i >= 0) list[i] = fresh;
        paintList(list);
        toast(uiText('详情已刷新（脱敏）'), 'green');
      } catch (e) {
        if ((e && e.aborted) || !alive()) return;
        toast(uiText("详情刷新失败：{0}", ((e && e.message) || e)), 'red');
      }
    }
    paintList(events);
    const drawer = Drawer({
      title: uiText("工具失败详情 · {0}（脱敏）", (meta ? meta.label : key)),
      width: 640,
      body: bodyHost,
      footer: [
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('详情为服务端脱敏输出 · 前端仅渲染白名单字段')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
      ],
    });
    return drawer;
  }

  /* ---------- 归因查询（序号 + abort 丢弃迟到响应；403/404 独立态；exclude 读时过滤器） ---------- */
  async function loadAttribution() {
    if (!reqCode) { model = null; forbidden = false; notFound = false; loadError = null; stateHost.innerHTML = ''; renderAll(); return; }
    const seq = ++attrSeq;
    forbidden = false; notFound = false; loadError = null;
    stateHost.replaceChildren(Loading(uiText('协作归因加载中…')));
    try {
      const params = {};
      const ex = e07ExcludeParam(excludeSet);
      if (ex) params.exclude = ex;
      const dto = await API.getCollabAttribution(reqCode, params, { signal: viewAbort.signal, timeoutMs: 35000 });
      if (seq !== attrSeq || !alive()) return;
      model = e07Display(dto);
      stateHost.innerHTML = '';
      renderAll();
    } catch (e) {
      if ((e && e.aborted) || seq !== attrSeq || !alive()) return;
      model = null;
      if (e && e.status === 403) forbidden = true;
      else if (e && e.status === 404) notFound = true;
      else loadError = (e && e.message) || uiText('未知错误');
      renderAll();
      if (loadError) {
        stateHost.replaceChildren(ErrorState({ title: uiText('协作归因加载失败'), detail: loadError, onRetry: () => loadAttribution() }));
      } else if (notFound) {
        stateHost.replaceChildren(emptyState(uiText('暂无该需求的协作归因数据（需求不存在或当前项目不可见）')));
      } else if (forbidden) {
        stateHost.replaceChildren(emptyState(uiText('无权限查看本需求协作归因')));
      }
    }
  }

  /* ---------- 面板组装 ---------- */
  wrap.append(panel({
    title: uiText('协作等待'), sub: uiText('起止事件对 · 未闭合不计入完成均值 · 重叠区间合并后可节省交付时间'),
    body: [reqSelHost, bannerHost, stateHost, waitStatsHost, waitListHost],
  }));
  wrap.append(panel({
    title: uiText('重复操作'), sub: uiText('按角色/工具/操作对象/版本归并 · 同提交重复检查标候选 · 排除为读时过滤器（不写服务端）'),
    body: [dupToggleHost, dupTotalHost, dupHost,
      h('div', { class: 'hint', style: 'font-size:12px;line-height:1.7;margin-top:8px' },
        uiText("口径说明：同一提交的重复检查列为候选（可能为合理复核）；独立 QA 验证与改版后复测可经读时 exclude 过滤器排除，排除后不计入重复次数（duplicateCount = max(0, 保留次数 − 1)，首次操作不计重复）。排除为零持久化查询参数，不新增写操作；切换后计数随响应即时更新。点击组行查看脱敏明细。"))],
  }));
  wrap.append(panel({
    title: uiText('工具失败'), sub: uiText('MCP / CLI / Shell 分类计数（未归类单列）· 下钻脱敏事件详情'),
    body: [toolHost, notesHost],
  }));

  /* ---------- 需求列表（reqlist-full 同键共享 SnapshotHub 缓存；服务端权限过滤为权威） ---------- */
  async function loadReqs() {
    try {
      const r = await SnapshotHub.load(SnapshotHub.scopeKey(['reqlist-full', projectId]),
        () => API.listRequirements(projectId), { ttlMs: 10000 });
      if (!alive()) return;
      reqItems = ((r.value && r.value.items) || []).map(mapLocalReq);
    } catch (e) {
      if (alive()) toast(uiText("需求列表加载失败：{0}", ((e && e.message) || e)), 'red');
    }
    paintReqSelect();
  }

  /* ---------- 清理收口（页签切换经宿主 onCleanup；路由离开 registerViewTeardown） ---------- */
  function cleanup() {
    disposed = true;
    try { viewAbort.abort(); } catch (e) { /* 静默 */ }
  }
  if (typeof opts.onCleanup === 'function') opts.onCleanup(cleanup);
  registerViewTeardown(wrap, cleanup);

  /* ---------- 挂载：先拉需求列表，再按 URL/选择加载归因 ---------- */
  renderAll();
  await loadReqs();
  if (!alive()) return wrap;
  if (reqCode) await loadAttribution();
  return wrap;
};