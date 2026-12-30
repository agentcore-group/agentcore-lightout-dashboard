/* ============================================================
   REQ-2026-1771 · 产线观测 E02：执行统计视图（角色 × 实例聚合 + 按需求补算 + 历史回填）
   契约来源：父任务【验收标准】AC5/AC10/AC11/AC14/AC15/AC17（冻结基线 9c26e4ea）。
   FE 消费契约与集成对齐：docs/design/2026-12-28-req-2026-1771-e02-fe-stats.md（candidate 收口基准）。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   形态与纪律：
   - 全宽页签「执行统计」（宿主 views-production-observation.js additive 接线），独立于共享执行选择；
     embedOpts={skipHead,query,onSync,onCleanup}（batchCompare 嵌入同款范式）。
   - 数值全部来自服务端预计算落库（请求路径零 SLS 逐单）：活跃时长=角色区间并集（重叠不重复累加、
     间隙不计入），FE 原样透传绝不客户端重算/求和（AC5）；Token 沿用 requirement-usage-service
     单一来源不叠加（AC9 展示侧）；未知角色单列「未知」参与对账（AC8 展示侧）。
   - 三态独立提示（AC10）：截断=200+collection.truncated / 无权限=403 / 未采集=state='not_collected'；
     文案冻结于 E02_MISSING_META，页面 data-e02-missing 锚点可分别断言。
   - 缺失值「—/暂无/统计不完整」绝不显 0（真实 0 是证据原样显示）；时长复用 spFmtDur、Token 复用
     bcFmtTokens（title 附精确值）；既有组件与 CSS token，无新色板、无新增 CSS 文件（AC14）。
   - 实例明细复用 segBody 同款行式布局（dim 标签 min-width:96px + mono 值 + 来源注记 + dashed 分段）；
     归属边界徽标直调 subtaskReplayBoundaryLabel + SUBTASK_REPLAY_BOUNDARY_TONE（初始指派/改派/接管）。
   - 权限与项目隔离沿用现有实现（AC15）：项目级路径 + 后端门禁权威；401 走 api.js 全局单点治理；
     403 独立提示无重试；需求存在性/可见性由服务端裁决（404/空集），FE 不本地预判。
   - 竞态：请求序号 + 视图级 AbortController 丢弃迟到响应；轮询统一 PollHub view scope（补算 3s×20 拍、
     回填 3s×40 拍预算），页签切换经宿主 onCleanup 收口、路由离开 registerViewTeardown 双保险。
   - 补算/回填为显式受控写入（确认漏斗 modal），不推进队列、不触发派单；与既有轮次统计口径并行展示
     互不改写（ROUND_STATS_NOTES 冻结口径本节点零触碰）。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 缺失值格式化（冻结：缺失「—/暂无」，绝不显 0；真实 0 是证据原样显示） ---------- */

/** 毫秒 → 时长文本：null/非数值 → 「—」；数值 → spFmtDur 同款（服务端并集值原样透传，FE 不重算） */
function e02MsText(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return '—';
  return (typeof spFmtDur === 'function') ? spFmtDur(ms) : String(Math.floor(ms / 1000)) + 's';
}

/** Token → 缩写文本：null/非数值 → 「—」；数值 → bcFmtTokens 同款（调用方 title 附精确整数） */
function e02TokenText(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return (typeof bcFmtTokens === 'function') ? bcFmtTokens(n) : String(n);
}

/** 计数/整数 → 文本：null/非数值 → 「—」；0 是证据原样显示 */
function e02CountText(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return String(n);
}

/** 文本字段：null/空串 → 「暂无」；有值原样字符串化 */
function e02Text(v) { return (v == null || v === '') ? uiText('暂无') : String(v); }

/** 数值归一：仅有限数值保留，其余 → null（不造数、不把缺失记 0） */
function e02NumOrNull(v) { return (typeof v === 'number' && Number.isFinite(v)) ? v : null; }

/** ISO 时间 → 展示文本（fmtEvtTime 同款；缺失/解析失败 → 「未知」） */
function e02TimeText(iso) {
  if (!iso) return uiText('未知');
  return (typeof fmtEvtTime === 'function') ? fmtEvtTime(iso) : String(iso);
}

/* ---------- 三种缺失情形（AC10：独立状态字段 + 独立提示文案，冻结） ---------- */

const E02_MISSING_META = {
  truncated: {
    label: uiText('统计不完整'), tone: 'amber',
    text: uiText('统计不完整：响应体达上限被截断，以下仅为已归集部分；缺失值以「—」显示，不记 0。'),
  },
  forbidden: {
    label: uiText('无权限'), tone: 'red',
    text: uiText('无权限：当前账号没有本产线执行统计的查看权限，数据不可见（权限与项目隔离沿用现有实现）。'),
  },
  not_collected: {
    label: uiText('未采集'), tone: 'gray',
    text: uiText('未采集：该需求尚未归集执行统计，可点击「按需求补算」发起归集（幂等，不重复计数）。'),
  },
};

/** 归集状态 → 徽标（collection.state 冻结枚举；未知形状回落未采集，不造数） */
const E02_COLLECTION_META = {
  completed: { label: uiText('已归集'), tone: 'green' },
  running: { label: uiText('归集中'), tone: 'cyan' },
  failed: { label: uiText('归集失败'), tone: 'red' },
  not_collected: { label: uiText('未采集'), tone: 'gray' },
};

/** 三态横幅（每种情形独立渲染，data-e02-missing 供页面分别断言） */
function e02MissingBanner(kinds) {
  const wrap = h('div', { class: 'stack', style: 'gap:6px' });
  (Array.isArray(kinds) ? kinds : []).forEach(kind => {
    const meta = E02_MISSING_META[kind];
    if (!meta) return;
    wrap.append(h('div', {
      role: 'status', 'data-e02-missing': kind,
      style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)',
    },
      badge(meta.label, meta.tone),
      h('span', { style: 'flex:1;min-width:200px;word-break:break-all' }, meta.text)));
  });
  return wrap;
}

/* ---------- 展示模型（纯归一透传：零客户端重算/求和，并集值与总量均来自服务端预计算） ---------- */

/** dto → 展示模型。未知角色（role='unknown'/缺失）单列「未知」，不与已知角色合并（AC8 展示侧）。
    collection.truncated 严格 ===true 才判截断；缺失字段一律 null（渲染「—/暂无」，不造数）。 */
function e02StatsDisplay(dto) {
  const d = dto || {};
  const col = d.collection || {};
  const totals = d.totals || {};
  const missing = (Array.isArray(col.missing) ? col.missing : [])
    .filter(m => m && E02_MISSING_META[m.kind])
    .map(m => ({ kind: m.kind, reason: m.reason || null }));
  const roles = (Array.isArray(d.roles) ? d.roles : []).map(r => {
    const unknown = !r.role || r.role === 'unknown';
    return {
      role: r.role || 'unknown',
      roleLabel: unknown ? uiText('未知') : (r.roleLabel || r.role),
      unknown,
      activeMs: e02NumOrNull(r.activeMs),
      tokenTotal: e02NumOrNull(r.tokenTotal),
      attemptCount: e02NumOrNull(r.attemptCount),
      instances: (Array.isArray(r.instances) ? r.instances : []).map(inst => ({
        agentId: inst.agentId || null,
        displayName: inst.displayName || null,
        boundaryKind: inst.boundaryKind || null,
        activeMs: e02NumOrNull(inst.activeMs),
        tokenTotal: e02NumOrNull(inst.tokenTotal),
        attemptCount: e02NumOrNull(inst.attemptCount),
        missingReason: inst.missingReason || null,
        segments: Array.isArray(inst.segments) ? inst.segments : null,
      })),
    };
  });
  return {
    requirementCode: d.requirementCode || null,
    computeVersion: e02NumOrNull(d.computeVersion),
    collectedAt: d.collectedAt || null,
    window: (d.window && typeof d.window === 'object') ? d.window : null,
    totals: {
      requirementCount: e02NumOrNull(totals.requirementCount),
      attemptCount: e02NumOrNull(totals.attemptCount),
      activeMs: e02NumOrNull(totals.activeMs),
      tokenTotal: e02NumOrNull(totals.tokenTotal),
    },
    roles,
    collection: {
      state: E02_COLLECTION_META[col.state] ? col.state : 'not_collected',
      truncated: col.truncated === true,
      retryCount: e02NumOrNull(col.retryCount),
      lastError: col.lastError || null,
      missing,
    },
  };
}

/** 模型 → 缺失情形清单（missing 数组优先；truncated/state 兜底推导，保证三态各自可断言） */
function e02MissingKinds(model) {
  const kinds = model.collection.missing.map(m => m.kind);
  if (model.collection.truncated && !kinds.includes('truncated')) kinds.push('truncated');
  if (model.collection.state === 'not_collected' && !kinds.includes('not_collected')) kinds.push('not_collected');
  return kinds;
}

/** 角色 × 实例聚合表行：角色汇总行 + 实例行（kind 区分；实例行可开 segBody 式明细抽屉） */
function e02TableRows(model) {
  const rows = [];
  model.roles.forEach(r => {
    rows.push({
      kind: 'role', role: r.role, label: r.roleLabel, unknown: r.unknown,
      boundaryKind: null, activeMs: r.activeMs, tokenTotal: r.tokenTotal, attemptCount: r.attemptCount,
    });
    r.instances.forEach(inst => rows.push({
      kind: 'instance', role: r.role, roleLabel: r.roleLabel,
      label: inst.displayName || inst.agentId || uiText('未知实例'),
      agentId: inst.agentId, displayName: inst.displayName, boundaryKind: inst.boundaryKind,
      activeMs: inst.activeMs, tokenTotal: inst.tokenTotal, attemptCount: inst.attemptCount,
      missingReason: inst.missingReason, segments: inst.segments,
    }));
  });
  return rows;
}

/** 归属边界徽标（boundaryKind 冻结标签：初始指派/改派/接管；缺失 → 「—」不造数） */
function e02BoundaryBadge(kind) {
  if (!kind) return h('span', { class: 'dim' }, '—');
  return badge(subtaskReplayBoundaryLabel(kind), SUBTASK_REPLAY_BOUNDARY_TONE[kind] || 'gray');
}

/** 角色 × 实例聚合表（复用 table() 组件；实例行点击开明细；缺失值「—」绝不显 0，AC14） */
function e02AggTable(model, onInstance) {
  return table({
    cols: [
      { label: uiText('角色 / 实例') },
      { label: uiText('归属边界'), w: '110px' },
      { label: uiText('活跃时长（区间并集）'), w: '160px' },
      { label: uiText('Token 用量'), w: '110px' },
      { label: uiText('尝试数'), w: '80px' },
    ],
    rows: e02TableRows(model),
    empty: uiText('暂无角色聚合数据'),
    onRow: r => { if (r.kind === 'instance' && typeof onInstance === 'function') onInstance(r); },
    render: r => {
      const isRole = r.kind === 'role';
      const nameCell = isRole
        ? h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
            h('b', null, r.label),
            r.unknown ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('（无法归属，单列对账）')) : null)
        : h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;padding-left:18px' },
            h('span', { class: 'dim' }, '└'),
            h('span', null, r.label),
            r.agentId ? h('span', { class: 'mono dim', style: 'font-size:11px' }, r.agentId) : null);
      return [
        nameCell,
        isRole ? h('span', { class: 'dim' }, '—') : e02BoundaryBadge(r.boundaryKind),
        h('span', { class: 'mono' }, e02MsText(r.activeMs)),
        h('span', { class: 'mono', title: r.tokenTotal == null ? uiText('缺失（—）') : uiText("精确值：{0}", r.tokenTotal) },
          e02TokenText(r.tokenTotal)),
        h('span', { class: 'mono' }, e02CountText(r.attemptCount)),
      ];
    },
  });
}

/* ---------- segBody 同款行式布局（dim 标签 min-width:96px + mono 值 + 来源注记） ----------
   segBody 为 openSubtaskReplayDialog 内闭包不可直引，此处按其行式范式逐字复用（工作文本冻结）。 */

function e02Row(label, valueNode) {
  return h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.7' },
    h('span', { class: 'dim', style: 'flex:none;min-width:96px' }, label), valueNode);
}
function e02Txt(s, mono) {
  return h('span', { class: mono ? 'mono' : null, style: 'word-break:break-all' }, s);
}
function e02DurNode(ms, note) {
  return h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
    h('span', { class: 'mono' }, e02MsText(ms)),
    note ? h('span', { class: 'dim', style: 'font-size:11.5px' }, note) : null);
}

/** 总量行（需求数按需求去重 / 尝试数按尝试保留 / 活跃时长并集 / Token 单一来源；缺失「—」） */
function e02TotalsRows(model) {
  const t = model.totals;
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e02-totals': '1' },
    e02Row(uiText('需求数（去重）'), e02Txt(e02CountText(t.requirementCount), true)),
    e02Row(uiText('执行尝试数'), e02Txt(e02CountText(t.attemptCount), true)),
    e02Row(uiText('活跃时长（并集）'), e02DurNode(t.activeMs, uiText('（角色区间并集：重叠不重复累加、间隙不计入）'))),
    e02Row(uiText('Token 总量'), h('span', { class: 'mono', title: t.tokenTotal == null ? uiText('缺失（—）') : uiText("精确值：{0}", t.tokenTotal) },
      e02TokenText(t.tokenTotal))));
}

/** 采集状态行（归集状态/计算版本/采集窗口/重试留痕；retryCount 缺失「—」、lastError 缺失「暂无」） */
function e02CollectionRows(model) {
  const col = model.collection;
  const meta = E02_COLLECTION_META[col.state] || E02_COLLECTION_META.not_collected;
  const win = model.window;
  const winText = win ? (e02TimeText(win.startAt) + ' → ' + e02TimeText(win.endAt)) : uiText('暂无');
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e02-collection': '1' },
    e02Row(uiText('归集状态'), badge(meta.label, meta.tone)),
    e02Row(uiText('计算版本'), e02Txt(model.computeVersion == null ? '—' : 'v' + model.computeVersion, true)),
    e02Row(uiText('采集时间'), e02Txt(model.collectedAt ? e02TimeText(model.collectedAt) : uiText('暂无'))),
    e02Row(uiText('采集窗口'), e02Txt(winText)),
    e02Row(uiText('重试次数'), e02Txt(e02CountText(col.retryCount), true)),
    e02Row(uiText('最近失败原因'), e02Txt(col.lastError || uiText('暂无'))),
    col.truncated ? e02Row(uiText('截断标记'), badge(uiText('统计不完整'), 'amber')) : null);
}

/** 实例明细（segBody 行式 + boundaryKind 归属段；缺失「未知/暂无/—」不造数） */
function e02InstanceDetail(inst) {
  const kids = [
    e02Row(uiText('实例 ID'), e02Txt(inst.agentId || uiText('未知'), true)),
    e02Row(uiText('显示名'), e02Txt(inst.displayName || uiText('未知'))),
    e02Row(uiText('所属角色'), e02Txt(inst.roleLabel || uiText('未知'))),
    e02Row(uiText('归属边界'), inst.boundaryKind ? e02BoundaryBadge(inst.boundaryKind) : e02Txt(uiText('未知'))),
    e02Row(uiText('活跃时长'), e02DurNode(inst.activeMs, uiText('（角色区间并集：重叠不重复累加、间隙不计入）'))),
    e02Row(uiText('Token 用量'), h('span', { class: 'mono', title: inst.tokenTotal == null ? uiText('缺失（—）') : uiText("精确值：{0}", inst.tokenTotal) },
      e02TokenText(inst.tokenTotal))),
    e02Row(uiText('尝试数'), e02Txt(e02CountText(inst.attemptCount), true)),
    e02Row(uiText('缺失原因'), e02Txt(inst.missingReason || uiText('暂无'))),
  ];
  if (inst.segments && inst.segments.length) {
    kids.push(h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px' }, uiText('角色归属段（来源：执行尝试事实层）')));
    inst.segments.forEach((seg, i) => {
      kids.push(h('div', { style: 'border-top:1px dashed var(--line);padding:6px 0' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px' },
          h('b', null, uiText("段 #{0}", (i + 1))),
          e02BoundaryBadge(seg.boundaryKind),
          h('span', { class: 'mono dim' }, e02TimeText(seg.startAt) + ' → ' + e02TimeText(seg.endAt))),
        e02Row(uiText('段活跃时长'), e02DurNode(seg.activeMs, null))));
    });
  }
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e02-instance-detail': '1' }, kids);
}

/* ==================== 视图主体（宿主观测页签嵌入；亦支持独立挂载兜底） ==================== */

Views.prodObsStats = async function (pid, embedOpts) {
  const opts = embedOpts || {};
  /* 项目上下文（batchCompare 先例）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  const projectId = proj.id;

  /* ---------- URL 还原（statsReq；宿主 onSync 委托同步，batch 同款范式） ---------- */
  const q = opts.query || currentQuery();
  let reqCode = q.get('statsReq') || '';
  let reqItems = [];
  let model = null;            // 当前展示模型（e02StatsDisplay 归一）
  let forbidden = false;       // 403 无权限态（独立提示，无重试）
  let notFound = false;        // 404 需求不存在/当前项目不可见（服务端权威）
  let loadError = null;        // 其他加载错误（可重试）
  let statsSeq = 0;
  let backfillId = null;
  let backfillModel = null;
  let recomputeTicks = 0, backfillTicks = 0;
  let budgetNote = null;       // 轮询预算耗尽提示（诚实：仍在进行，可手动刷新）
  const viewAbort = new AbortController();
  let disposed = false;
  const obsPath = '/projects/' + projectId + '/observation';
  const alive = () => !disposed && currentPath() === obsPath;
  const RECOMPUTE_POLL = 'e02-recompute:' + projectId;
  const BACKFILL_POLL = 'e02-backfill:' + projectId;
  const RECOMPUTE_MAX_TICKS = 20;   // 3s × 20 = 60s 预算
  const BACKFILL_MAX_TICKS = 40;    // 3s × 40 = 120s 预算

  function syncStatsUrl() {
    const canonical = '#/projects/' + projectId + '/execution-stats'
      + (reqCode ? '?statsReq=' + encodeURIComponent(reqCode) : '');
    if (typeof opts.onSync === 'function') { opts.onSync(canonical); return; }
    try {
      history.replaceState(null, '', '#/projects/' + projectId + '/observation?tab=stats'
        + (reqCode ? '&statsReq=' + encodeURIComponent(reqCode) : ''));
    } catch (e) { /* URL 同步失败不影响统计 */ }
  }

  /* ---------- 骨架 ---------- */
  const wrap = h('div', { class: 'stack', 'data-e02-stats': '1' });
  const reqSelHost = h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
  const collectionHost = h('div');
  const missingHost = h('div');
  const totalsHost = h('div');
  const aggHost = h('div', { 'data-e02-agg': '1' });
  const backfillHost = h('div');
  const bfReqInput = h('input', { class: 'ti', type: 'text', placeholder: uiText('需求编号（可选，空=全部可见需求）'),
    'aria-label': uiText('回填需求编号'), style: 'width:220px' });
  const bfSinceInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('回填起始时间') });
  const bfUntilInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('回填截止时间') });

  if (!opts.skipHead) {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId },
        { label: uiText('产线观测'), path: obsPath }, { label: uiText('执行统计') }],
      title: uiText('执行统计'),
      sub: uiText('角色 × 实例聚合（区间并集口径）· 按需求补算 · 历史回填。数值来自预计算事实层，缺失不记 0。'),
    }));
  }

  /* ---------- 需求选择 + 补算入口 ---------- */
  function paintReqSelect() {
    reqSelHost.innerHTML = '';
    const options = reqItems.map(r => ({ value: r.id, label: r.id + ' · ' + (r.title || '') }));
    if (reqCode && !reqItems.some(r => r.id === reqCode)) options.unshift({ value: reqCode, label: reqCode });
    const selEl = select({
      options: [{ value: '', label: uiText('请选择需求') }].concat(options),
      value: reqCode,
      onChange: v => {
        reqCode = v || '';
        stopRecomputePoll();
        syncStatsUrl();
        loadStats();
      },
    });
    selEl.setAttribute('aria-label', uiText('选择需求'));
    selEl.style.maxWidth = '420px';
    const recomputeBtn = h('button', {
      class: 'btn sm', type: 'button', 'data-e02-recompute': '1',
      disabled: (!reqCode || forbidden || (model && model.collection.state === 'running')) ? true : null,
      title: uiText('按需求补算执行统计（幂等：同一 attemptId+computeVersion 不重复计数）'),
      onclick: () => confirmRecompute(),
    }, icon('hd-refresh', 14), uiText('按需求补算'));
    // DOM append 不过滤 null（h() 才过滤）：条件子节点先组装再 append，避免渲染「null」文本
    const toolbarKids = [
      h('span', { class: 'hint', style: 'flex:none' }, uiText('需求')), selEl,
      h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新当前需求统计'),
        onclick: () => loadStats() }, icon('hd-refresh', 14), uiText('刷新')),
      recomputeBtn,
    ];
    if (model && model.collection.state === 'running') toolbarKids.push(spinner());
    reqSelHost.append(...toolbarKids);
  }

  /* ---------- 聚合渲染 ---------- */
  function renderStats() {
    paintReqSelect();
    collectionHost.innerHTML = '';
    missingHost.innerHTML = '';
    totalsHost.innerHTML = '';
    aggHost.innerHTML = '';
    if (forbidden) {
      missingHost.append(e02MissingBanner(['forbidden']));
      aggHost.append(emptyState(uiText('无权限查看本产线执行统计')));
      return;
    }
    if (notFound) {
      aggHost.append(emptyState(uiText('暂无该需求的执行统计（需求不存在或当前项目不可见）')));
      return;
    }
    if (loadError) {
      aggHost.append(ErrorState({ title: uiText('执行统计加载失败'), detail: loadError, onRetry: () => loadStats() }));
      return;
    }
    if (!model) {
      aggHost.append(emptyState(uiText('请选择需求后查看执行统计')));
      return;
    }
    collectionHost.append(e02CollectionRows(model));
    const kinds = e02MissingKinds(model);
    if (kinds.length) missingHost.append(e02MissingBanner(kinds));
    if (budgetNote) {
      missingHost.append(h('div', { role: 'status', class: 'hint', style: 'font-size:12px;line-height:1.6' }, budgetNote));
    }
    if (model.collection.state === 'not_collected' && !model.roles.length) {
      totalsHost.append(emptyState(uiText('未采集：暂无统计事实，可发起按需求补算')));
      return;
    }
    totalsHost.append(e02TotalsRows(model));
    aggHost.append(e02AggTable(model, inst => openInstanceDrawer(inst)));
  }

  function openInstanceDrawer(inst) {
    const drawer = Drawer({
      title: uiText("实例统计明细 · {0}", (inst.displayName || inst.agentId || uiText('未知'))),
      width: 620,
      body: e02InstanceDetail(inst),
      footer: [
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只读明细 · 数值来自预计算事实层（并集口径）')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
      ],
    });
    return drawer;
  }

  /* ---------- 聚合查询（序号 + abort 丢弃迟到响应；403/404 独立态） ---------- */
  async function loadStats() {
    if (!reqCode) { model = null; forbidden = false; notFound = false; loadError = null; renderStats(); return; }
    const seq = ++statsSeq;
    forbidden = false; notFound = false; loadError = null;
    aggHost.replaceChildren(Loading(uiText('执行统计加载中…')));
    try {
      const dto = await API.getExecutionStats(projectId, reqCode, { signal: viewAbort.signal });
      if (seq !== statsSeq || !alive()) return;
      model = e02StatsDisplay(dto);
      renderStats();
      if (model.collection.state === 'running') startRecomputePoll();
    } catch (e) {
      if ((e && e.aborted) || seq !== statsSeq || !alive()) return;
      model = null;
      if (e && e.status === 403) forbidden = true;
      else if (e && e.status === 404) notFound = true;
      else loadError = (e && e.message) || uiText('未知错误');
      renderStats();
    }
  }

  /* ---------- 按需求补算（确认漏斗 → POST → 轮询至终态；重试留痕经采集状态行可见） ---------- */
  function confirmRecompute() {
    if (!reqCode || forbidden) return;
    const m = modal({
      title: uiText('按需求补算执行统计'),
      width: 480,
      body: [h('div', { style: 'font-size:12.5px;line-height:1.8;color:var(--ink2)' },
        h('p', null, uiText('将对需求 '), h('b', { class: 'mono' }, reqCode), uiText(' 重新归集执行统计事实。')),
        h('p', null, uiText("幂等保证：同一 (attemptId, computeVersion) 重复计算结果一致，不新增事实行、不重复计数；归集失败自动重试并留痕（重试次数与失败原因见采集状态）。")))],
      footer: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => m.close() }, uiText('取消')),
        h('button', { class: 'btn primary', type: 'button', 'data-e02-recompute-confirm': '1',
          onclick: () => { m.close(); doRecompute(); } }, uiText('确认补算')),
      ],
    });
  }

  async function doRecompute() {
    try {
      await API.recomputeExecutionStats(projectId, reqCode, { signal: viewAbort.signal });
      if (!alive()) return;
      toast(uiText("补算已发起：{0}", reqCode), 'green');
      budgetNote = null;
      await loadStats();
    } catch (e) {
      if ((e && e.aborted) || !alive()) return;
      if (e && e.status === 403) { forbidden = true; model = null; renderStats(); return; }
      toast(uiText("补算发起失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  function startRecomputePoll() {
    recomputeTicks = 0;
    PollHub.register(RECOMPUTE_POLL, {
      intervalMs: 3000, immediate: false, scope: 'view',
      fn: async () => {
        if (!alive() || !reqCode) { stopRecomputePoll(); return; }
        if (++recomputeTicks > RECOMPUTE_MAX_TICKS) {
          stopRecomputePoll();
          budgetNote = uiText('归集仍在进行（轮询预算已用尽），可稍后点击「刷新」查看最新结果。');
          renderStats();
          return;
        }
        const seq = ++statsSeq;
        const dto = await API.getExecutionStats(projectId, reqCode, { signal: viewAbort.signal });
        if (seq !== statsSeq || !alive()) return;
        model = e02StatsDisplay(dto);
        renderStats();
        if (model.collection.state !== 'running') {
          stopRecomputePoll();
          if (model.collection.state === 'completed') toast(uiText("补算完成：{0}", reqCode), 'green');
          else if (model.collection.state === 'failed') toast(uiText("补算失败：{0}", (model.collection.lastError || uiText('原因未知'))), 'red');
        }
      },
    });
  }
  function stopRecomputePoll() { PollHub.unregister(RECOMPUTE_POLL); }

  /* ---------- 历史回填（需求/时间窗 + 确认漏斗 + 进度与结果统计） ---------- */
  function confirmBackfill() {
    const code = bfReqInput.value.trim();
    const sinceRaw = bfSinceInput.value, untilRaw = bfUntilInput.value;
    let since = null, until = null;
    try {
      if (sinceRaw) since = new Date(sinceRaw).toISOString();
      if (untilRaw) until = new Date(untilRaw).toISOString();
    } catch (e) { toast(uiText('时间格式非法'), 'red'); return; }
    if (since && until && since > until) { toast(uiText('起始时间不能晚于截止时间'), 'red'); return; }
    const scopeText = (code ? uiText("需求 {0}", code) : uiText('全部可见需求'))
      + (since || until ? uiText(" · 时间窗 {0} → {1}", (since || uiText('不限')), (until || uiText('不限'))) : uiText(' · 时间窗不限'));
    const m = modal({
      title: uiText('历史回填执行统计'),
      width: 480,
      body: [h('div', { style: 'font-size:12.5px;line-height:1.8;color:var(--ink2)' },
        h('p', null, uiText('回填范围：'), h('b', null, scopeText)),
        h('p', null, uiText('批量离线归集（幂等去重，不重复计数），返回进度与结果统计；不影响既有轮次统计口径。')))],
      footer: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => m.close() }, uiText('取消')),
        h('button', { class: 'btn primary', type: 'button', 'data-e02-backfill-confirm': '1',
          onclick: () => { m.close(); doBackfill(code || null, since, until); } }, uiText('确认回填')),
      ],
    });
  }

  async function doBackfill(code, since, until) {
    try {
      const body = {};
      if (code) body.requirementCode = code;
      if (since) body.since = since;
      if (until) body.until = until;
      const r = await API.backfillExecutionStats(projectId, body, { signal: viewAbort.signal });
      if (!alive()) return;
      backfillId = (r && r.backfillId) || null;
      backfillModel = { state: 'running', processed: 0, total: null, succeeded: null, failed: null, lastError: null };
      backfillTicks = 0;
      paintBackfill();
      if (backfillId) startBackfillPoll();
      else toast(uiText('回填响应缺少 backfillId，无法跟踪进度'), 'amber');
    } catch (e) {
      if ((e && e.aborted) || !alive()) return;
      if (e && e.status === 403) { toast(uiText('无权限发起历史回填'), 'red'); return; }
      toast(uiText("回填发起失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  function paintBackfill() {
    backfillHost.innerHTML = '';
    if (!backfillModel) return;
    const b = backfillModel;
    const stateMeta = b.state === 'completed' ? { label: uiText('已完成'), tone: 'green' }
      : b.state === 'failed' ? { label: uiText('失败'), tone: 'red' } : { label: uiText('进行中'), tone: 'cyan' };
    const progressText = (e02CountText(b.processed) === '—' ? '—' : b.processed)
      + ' / ' + (b.total == null ? '—' : b.total);
    backfillHost.append(h('div', { style: 'display:flex;flex-direction:column;gap:2px;margin-top:8px', 'data-e02-backfill-progress': '1' },
      e02Row(uiText('回填状态'), h('span', { style: 'display:inline-flex;align-items:center;gap:6px' },
        badge(stateMeta.label, stateMeta.tone), b.state === 'running' ? spinner() : null)),
      e02Row(uiText('进度（已处理/总数）'), e02Txt(progressText, true)),
      e02Row(uiText('成功'), e02Txt(e02CountText(b.succeeded), true)),
      e02Row(uiText('失败'), e02Txt(e02CountText(b.failed), true)),
      e02Row(uiText('最近失败原因'), e02Txt(b.lastError || uiText('暂无')))));
  }

  function startBackfillPoll() {
    PollHub.register(BACKFILL_POLL, {
      intervalMs: 3000, immediate: false, scope: 'view',
      fn: async () => {
        if (!alive() || !backfillId) { stopBackfillPoll(); return; }
        if (++backfillTicks > BACKFILL_MAX_TICKS) {
          stopBackfillPoll();
          backfillModel = Object.assign({}, backfillModel, { lastError: backfillModel.lastError || uiText('轮询预算已用尽，回填可能仍在进行') });
          paintBackfill();
          return;
        }
        const r = await API.getExecutionStatsBackfill(projectId, backfillId, { signal: viewAbort.signal });
        if (!alive()) return;
        backfillModel = {
          state: (r && (r.state === 'completed' || r.state === 'failed')) ? r.state : 'running',
          processed: e02NumOrNull(r && r.processed),
          total: e02NumOrNull(r && r.total),
          succeeded: e02NumOrNull(r && r.succeeded),
          failed: e02NumOrNull(r && r.failed),
          lastError: (r && r.lastError) || null,
        };
        paintBackfill();
        if (backfillModel.state !== 'running') {
          stopBackfillPoll();
          toast(backfillModel.state === 'completed' ? uiText('历史回填完成') : uiText("历史回填失败：{0}", (backfillModel.lastError || uiText('原因未知'))),
            backfillModel.state === 'completed' ? 'green' : 'red');
        }
      },
    });
  }
  function stopBackfillPoll() { PollHub.unregister(BACKFILL_POLL); }

  /* ---------- 面板组装 ---------- */
  wrap.append(panel({
    title: uiText('采集与补算'), sub: uiText('只读预计算落库 · 补算为显式受控操作（幂等）'),
    body: [reqSelHost, collectionHost, missingHost],
  }));
  wrap.append(panel({
    title: uiText('角色 × 实例聚合'), sub: uiText('活跃时长=角色区间并集 · Token 单一来源 · 未知角色单列对账'),
    body: [
      totalsHost, aggHost,
      h('div', { class: 'hint', style: 'font-size:12px;line-height:1.7;margin-top:8px' },
        uiText("口径说明：活跃时长为同角色时间区间并集（重叠不重复累加、间隙不计入活跃）；重试尝试不重复计数；Token 总量沿用既有用量统计单一来源，不叠加第二路；与既有需求轮次统计口径并行展示、互不改写。缺失值显示「—/暂无/统计不完整」，不记 0。点击实例行查看 segBody 式明细。")),
    ],
  }));
  wrap.append(panel({
    title: uiText('历史回填'), sub: uiText('按需求 / 时间窗批量归集 · 返回进度与结果统计'),
    body: [
      h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' },
        bfReqInput,
        h('span', { class: 'hint', style: 'flex:none' }, uiText('起始')), bfSinceInput,
        h('span', { class: 'hint', style: 'flex:none' }, uiText('截止')), bfUntilInput,
        h('button', { class: 'btn sm', type: 'button', 'data-e02-backfill': '1',
          title: uiText('发起历史回填（确认漏斗；幂等去重）'), onclick: () => confirmBackfill() },
          icon('hd-refresh', 14), uiText('发起回填'))),
      backfillHost,
    ],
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

  /* ---------- 清理收口（页签切换经宿主 onCleanup；路由离开 registerViewTeardown + PollHub.stopViewScoped） ---------- */
  function cleanup() {
    disposed = true;
    stopRecomputePoll();
    stopBackfillPoll();
    try { viewAbort.abort(); } catch (e) { /* 静默 */ }
  }
  if (typeof opts.onCleanup === 'function') opts.onCleanup(cleanup);
  registerViewTeardown(wrap, cleanup);

  /* ---------- 挂载：先拉需求列表，再按 URL/选择加载统计 ---------- */
  renderStats();
  await loadReqs();
  if (!alive()) return wrap;
  if (reqCode) await loadStats();
  return wrap;
};