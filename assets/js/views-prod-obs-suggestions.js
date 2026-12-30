/* ============================================================
   REQ-2026-1778 · 产线观测 E09：配置与行为证据优化建议清单（E00 观测页新页签）
   契约来源：BE 任务室公布 api-contract.md（已对齐，基线 e84f63d7）：
   shared/subtasks/01MAX8YFD7NSHB1BCTW7JP35R1/result/api-contract.md
   （GET /requirements/:idOrCode/optimization-suggestions（viewer，纯 DB 只读）
    + POST …/optimization-suggestions/generate（developer，显式生成/刷新，refresh 粘性）
    + PATCH /optimization-suggestions/:suggestionId（developer，人工确认/驳回/撤销））。
   FE 设计说明：docs/design/2026-12-28-req-2026-1778-e09-fe-suggestions.md。
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；零 DOM 加载期副作用，
   经 HDLoader prodObs bundle 路由级延迟注入（scripts/hash-assets.mjs 登记）。

   形态与纪律：
   - 全宽页签「优化建议」（宿主 views-production-observation.js additive 接线），独立于共享执行选择；
     embedOpts={skipHead,query,isAlive,onSync,onCleanup}（E07 attribution 嵌入同款范式）。
   - 三态标记（AC1）：每条建议渲染「已配置/已加载/已调用」徽标（state 服务端权威，FE 不重算判定）；
     仅有配置声明（state=configured）时不渲染实际调用类结论——调用证据段仅在 state=invoked 时渲染，
     configured 卡片明示「仅配置声明，无实际调用证据」（界面断言用例钉住）。
   - 可能原因（AC2）：reason 逐字渲染服务端文案；缺历史版本快照时服务端输出固定占位
     「无法归因到提示词版本」，FE 原样展示、绝不本地推导提示词归因；提示词仅以 SHA-256 引用
     出现在证据抽屉（promptRefs），绝不渲染提示词全文。
   - 证据回查（AC3）：每条建议「回查证据样本」抽屉（复用既有 Drawer 范式）——配置快照声明 /
     E02 执行统计 / 子任务活动 / 调用事件（≤5，仅 invoked）/ 提示词版本引用 / getSkillDetail 投影；
     eventsState（ok/truncated/forbidden/uncollected/no_execution）+ eventsDetail 如实披露。
   - 一键带入 E06（AC3）：「带入批次对比」以建议 batchCompare 载荷（a/b/team）拼分享链接参数，
     navigate 至观测页 batch 页签——复用 views-batch-compare.js 既有 URL 还原入口（bcDedupe/addCodes
     同机制），不重复开发带入逻辑、不用旧基线功能替代。
   - 人工确认/驳回（AC4）：复用 E05 人工标注入口交互范式（views-tl-duty.js tdHintCard 写法）——
     developer 级内联按钮「确认/驳回」，aria-pressed，点按已选决定=撤销（null）；PATCH 成功后
     原位更新该建议并 toast；粘性（refresh 不覆盖人工决定）由服务端保证，FE 只渲染 manualDecision。
     操作审计由服务端 annotateAudit + audit_log 全局钩子记录（REQ-2026-1764 范式），FE 不旁路。
   - 显式生成（E00 纪律）：打开/刷新页签不触发生成；「生成/刷新建议」为 developer 显式按钮
     （POST generate，幂等 unchanged；上游 best-effort 诚实缺省）。除该显式生成与人工决定落库外
     全程只读：零配置写、零 dispatchAgentTask 调用路径（AC5 FE 侧）。
   - 缺失值「—/暂无/未知」绝不显 0（真实 0 是证据原样显示）；summary 计数服务端权威只渲染。
   - 权限与项目隔离沿用现有实现：读 viewer / 生成与决定 developer 由后端门禁权威；
     403 独立提示无重试、404 诚实空态；FE 不本地预判存在性/权限。
   - 竞态：请求序号 + 视图级 AbortController 丢弃迟到响应；alive()=disposed+路径（paint 无关，
     E02 返修缺陷#1 同款）+ 宿主 isAlive 实例守卫；页签切换经宿主 onCleanup 收口、
     路由离开 registerViewTeardown 双保险。
   - 既有组件与 CSS token（h/badge/panel/table/emptyState/select/Drawer/Loading/ErrorState/
     toast/copyChip），胶囊复用 views-req-rounds.js capsuleStyle 范式；无新色板、无新增 CSS 文件，
     深浅主题自适应（AC6）。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 缺失值格式化（冻结：缺失「—/暂无/未知」，绝不显 0；真实 0 是证据原样显示） ---------- */

/** 计数/整数 → 文本：null/非数值 → 「—」；0 是证据原样显示 */
function e09CountText(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—';
  return String(n);
}

/** 文本字段：null/空串 → 「暂无」；有值原样字符串化（reason 占位文案逐字透传） */
function e09Text(v) { return (v == null || v === '') ? uiText('暂无') : String(v); }

/** ISO 时间 → 展示文本（fmtEvtTime 同款；缺失/解析失败 → 「未知」） */
function e09TimeText(iso) {
  if (!iso) return uiText('未知');
  return (typeof fmtEvtTime === 'function') ? fmtEvtTime(iso) : String(iso);
}

/* ---------- 冻结枚举（BE 契约 §1/§2 对齐） ---------- */

/** 三态标记（AC1）：键 → 中文标签 + 徽标色调（stateLabel 在场以服务端为准） */
const E09_STATES = [
  { key: 'configured', label: uiText('已配置'), tone: 'gray' },
  { key: 'loaded',     label: uiText('已加载'), tone: 'cyan' },
  { key: 'invoked',    label: uiText('已调用'), tone: 'green' },
];
const E09_STATE_META = E09_STATES.reduce((m, s) => (m[s.key] = s, m), {});

/** 人工决定（AC4，粘性字段服务端权威）：confirmed/rejected/null（null=待人工决定） */
const E09_DECISIONS = [
  { key: 'confirmed', label: uiText('确认'), badge: uiText('人工已确认'), tone: 'green' },
  { key: 'rejected',  label: uiText('驳回'), badge: uiText('人工已驳回'), tone: 'red' },
];
const E09_DECISION_META = E09_DECISIONS.reduce((m, d) => (m[d.key] = d, m), {});

/** 建议种类（kind）：skill_state=成员×Skill 三态；version_mix=快照版本混用 */
const E09_KIND_LABEL = { skill_state: uiText('Skill 状态'), version_mix: uiText('版本混用') };

/** 调用证据读取态（evidence.eventsState）：诚实披露，非 ok 不下调用结论（AC1/AC5） */
const E09_EVENTS_STATE = {
  ok:           { label: uiText('证据完整'), tone: 'green' },
  truncated:    { label: uiText('证据截断'), tone: 'amber' },
  forbidden:    { label: uiText('证据无权限'), tone: 'red' },
  uncollected:  { label: uiText('证据未归集'), tone: 'amber' },
  no_execution: { label: uiText('无执行记录'), tone: 'gray' },
};

/** 决定筛选（GET decision 查询参数词表；pending=未决定） */
const E09_DECISION_FILTERS = [
  { key: '', label: uiText('全部') },
  { key: 'pending', label: uiText('待决定') },
  { key: 'confirmed', label: uiText('已确认') },
  { key: 'rejected', label: uiText('已驳回') },
];

/* ---------- 归一（契约 DTO 白名单直消费；FE 不重算三态判定、不推导提示词归因） ---------- */

/** 三态徽标（AC1）：state 服务端权威；非法/缺失 → 「未知」灰徽标（不造调用结论）。
    外包一层 data-e09-state-badge 锚点（界面断言用例定位；真实 DOM/测试替身同构） */
function e09StateBadge(it) {
  const m = E09_STATE_META[it && it.state];
  const label = (it && it.stateLabel) || (m ? m.label : uiText('未知'));
  return h('span', { 'data-e09-state-badge': (it && it.state) || 'unknown', style: 'display:inline-flex' },
    badge(label, m ? m.tone : 'gray'));
}

/** 人工决定徽标（AC4）：confirmed/rejected 服务端粘性值；null → 待人工决定 */
function e09DecisionBadge(it) {
  const m = E09_DECISION_META[it && it.manualDecision];
  return h('span', { 'data-e09-decision-badge': (it && it.manualDecision) || 'pending', style: 'display:inline-flex' },
    m ? badge(m.badge, m.tone) : badge(uiText('待人工决定'), 'gray'));
}

/** 调用证据读取态徽标 + 说明（eventsDetail 逐字透传） */
function e09EventsStateBadge(eventsState) {
  const m = E09_EVENTS_STATE[eventsState] || { label: e09Text(eventsState), tone: 'gray' };
  return badge(m.label, m.tone);
}

/** 证据白名单归一（逐字段投影：只渲染引用与计数，绝不渲染提示词全文/凭证/白名单外字段） */
function e09Evidence(raw) {
  const e = (raw && typeof raw === 'object') ? raw : {};
  const arr = v => (Array.isArray(v) ? v : []).filter(x => x && typeof x === 'object');
  const num = v => (typeof v === 'number' && Number.isFinite(v)) ? v : null;
  const str = v => (v == null || v === '') ? null : String(v);
  const sd = (e.skillDeclaration && typeof e.skillDeclaration === 'object') ? e.skillDeclaration : null;
  return {
    snapshots: arr(e.snapshots).map(sn => ({
      id: num(sn.id), source: str(sn.source), bindingEvent: str(sn.bindingEvent),
      roundNo: num(sn.roundNo), attemptNo: num(sn.attemptNo),
      teamTaskId: str(sn.teamTaskId), capturedAt: str(sn.capturedAt), ref: str(sn.ref),
    })),
    attempts: arr(e.attempts).map(a => ({
      attemptId: str(a.attemptId), taskId: str(a.taskId), attemptNo: num(a.attemptNo),
      outcome: str(a.outcome), eventCount: num(a.eventCount), activeMs: num(a.activeMs),
      collectState: str(a.collectState), eventsState: str(a.eventsState),
    })),
    subtasks: arr(e.subtasks).map(st => ({
      subtaskId: str(st.subtaskId), taskId: str(st.taskId), agentId: str(st.agentId),
      eventCount: num(st.eventCount), activeMs: num(st.activeMs),
    })),
    events: arr(e.events).map(ev => ({
      eventId: str(ev.eventId), type: str(ev.type), subTaskId: str(ev.subTaskId),
      occurredAt: str(ev.occurredAt), actorId: str(ev.actorId),
      matchedKey: str(ev.matchedKey), matchedValue: str(ev.matchedValue),
    })),
    promptRefs: arr(e.promptRefs).map(pr => ({ snapshotId: num(pr.snapshotId), ref: str(pr.ref) })),
    skillDeclaration: sd ? {
      latestVersion: str(sd.latestVersion), editingVersion: str(sd.editingVersion),
      versionCount: num(sd.versionCount), draftMode: str(sd.draftMode),
    } : null,
    eventsState: e.eventsState || null,
    eventsDetail: e.eventsDetail || null,
  };
}

/** 单条建议归一（SuggestionDto 白名单；state 非法 → null，按非 invoked 保守渲染） */
function e09Suggestion(raw) {
  const r = (raw && typeof raw === 'object') ? raw : {};
  const state = E09_STATE_META[r.state] ? r.state : null;
  const bc = (r.batchCompare && typeof r.batchCompare === 'object') ? r.batchCompare : {};
  const codes = v => (Array.isArray(v) ? v : []).map(x => String(x == null ? '' : x).trim()).filter(Boolean);
  return {
    id: r.id != null ? r.id : null,
    suggestionKey: r.suggestionKey || null,
    kind: r.kind || null,
    teamTaskId: r.teamTaskId || null,
    teamId: r.teamId || null,
    teamName: r.teamName || null,
    agentId: r.agentId || null,
    skillName: r.skillName || null,
    state,
    stateLabel: r.stateLabel || null,
    title: r.title || null,
    reason: r.reason || null,
    counterExample: r.counterExample || null,
    suggestedAdjustment: r.suggestedAdjustment || null,
    verificationMetric: r.verificationMetric || null,
    evidence: e09Evidence(r.evidence),
    batchCompare: { a: codes(bc.a), b: codes(bc.b), team: bc.team || null },
    manualDecision: E09_DECISION_META[r.manualDecision] ? r.manualDecision : null,
    manualBy: r.manualBy || null,
    manualAt: r.manualAt || null,
    manualNote: r.manualNote || null,
    stale: r.stale === true,
    ruleVersion: r.ruleVersion || null,
    generatedAt: r.generatedAt || null,
    updatedAt: r.updatedAt || null,
  };
}

/** 清单响应归一（summary/notes 服务端权威只渲染；items 逐条白名单） */
function e09Display(dto) {
  const d = (dto && typeof dto === 'object') ? dto : {};
  const s = (d.summary && typeof d.summary === 'object') ? d.summary : {};
  return {
    requirementCode: d.requirementCode || null,
    ruleVersion: d.ruleVersion || null,
    items: (Array.isArray(d.items) ? d.items : []).map(e09Suggestion),
    summary: {
      total: s.total, configured: s.configured, loaded: s.loaded, invoked: s.invoked,
      confirmed: s.confirmed, rejected: s.rejected, pending: s.pending, stale: s.stale,
    },
    notes: (Array.isArray(d.notes) ? d.notes : []).filter(x => typeof x === 'string' && x),
  };
}

/** E06 带入查询串（AC3）：分享链接参数同款口径——冻结顺序 a,b,team；组内编号英文逗号连接、
    逐个 encodeURIComponent；空组不出现；a/b 皆空 → ''（按钮禁用，不造空对比）。
    编号去重/上限由 views-batch-compare.js 既有还原入口（bcDedupe/addCodes 同机制）权威处理，
    本函数只拼参数，不重复开发带入逻辑。 */
function e09BatchQuery(payload) {
  const p = (payload && typeof payload === 'object') ? payload : {};
  const codes = v => (Array.isArray(v) ? v : []).map(x => String(x == null ? '' : x).trim()).filter(Boolean);
  const a = codes(p.a), b = codes(p.b);
  if (!a.length && !b.length) return '';
  const parts = [];
  if (a.length) parts.push('a=' + a.map(encodeURIComponent).join(','));
  if (b.length) parts.push('b=' + b.map(encodeURIComponent).join(','));
  if (p.team) parts.push('team=' + encodeURIComponent(String(p.team)));
  return parts.join('&');
}

/* ---------- 纯渲染层（契约 DTO 直消费，可独立测试） ---------- */

/** 胶囊样式（逐字复用 views-req-rounds.js capsuleStyle 范式：既有 CSS 变量，深浅主题自适应） */
function e09CapsuleStyle(selected) {
  return 'display:inline-flex;align-items:center;gap:6px;flex:none;padding:4px 12px;border-radius:999px;cursor:pointer;'
    + 'border:1px solid ' + (selected ? 'var(--blue)' : 'var(--line)') + ';'
    + 'background:' + (selected ? 'var(--subtle-2)' : 'transparent') + ';'
    + 'color:' + (selected ? 'var(--ink)' : 'var(--ink2)') + ';font-size:12.5px';
}

/** 筛选胶囊组（三态 / 人工决定；role=button + aria-pressed + 键盘可达；切换经服务端查询参数重取） */
function e09FilterCapsules(filters, current, onPick, anchor) {
  const row = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap', role: 'group', 'aria-label': anchor === 'state' ? uiText('按三态筛选建议') : uiText('按人工决定筛选建议') });
  filters.forEach(f => {
    const on = String(current || '') === String(f.key);
    const cap = h('span', {
      role: 'button', tabindex: '0', 'data-e09-filter': anchor + ':' + (f.key || 'all'),
      'aria-pressed': on ? 'true' : 'false',
      style: e09CapsuleStyle(on),
      onclick: () => { if (typeof onPick === 'function') onPick(f.key); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); if (typeof onPick === 'function') onPick(f.key); } },
    }, f.label);
    row.append(cap);
  });
  return row;
}

/** 汇总块（summary 服务端权威只渲染；缺失显「—」不造 0） */
function e09SummaryBlock(summary) {
  const s = (summary && typeof summary === 'object') ? summary : {};
  const cell = (label, v, tip) => h('div', { style: 'flex:1;min-width:110px', title: tip || null },
    h('div', { class: 'dim', style: 'font-size:11.5px;margin-bottom:2px' }, label),
    h('div', { class: 'mono', style: 'font-size:20px;font-weight:600' }, e09CountText(v)));
  return h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap', 'data-e09-summary': '1' },
    cell(uiText('建议总数'), s.total, uiText('该需求已落库建议条数（含已失效）')),
    cell(uiText('已配置'), s.configured, uiText('仅配置声明（E01 快照 skillRefs + getSkillDetail 声明）')),
    cell(uiText('已加载'), s.loaded, uiText('配置声明 + 观测成员 + E02 活动证据')),
    cell(uiText('已调用'), s.invoked, uiText('观测事件白名单键精确命中的直接调用证据')),
    cell(uiText('待决定'), s.pending, uiText('尚无人工确认/驳回')),
    cell(uiText('已确认'), s.confirmed, uiText('人工确认（粘性，refresh 不覆盖）')),
    cell(uiText('已驳回'), s.rejected, uiText('人工驳回（粘性，refresh 不覆盖）')),
    cell(uiText('已失效'), s.stale, uiText('refresh 后配置中已不存在（保留人工决定）')));
}

/** 口径注记（notes 原样列表） */
function e09Notes(notes) {
  if (!notes || !notes.length) return null;
  return h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.7', 'data-e09-notes': '1' },
    notes.map(n => h('div', null, '· ' + n)));
}

/** 键值行（证据抽屉用） */
function e09Row(label, node) {
  return h('div', { style: 'display:flex;gap:8px;align-items:baseline;font-size:12.5px;line-height:1.7;padding:3px 0' },
    h('span', { class: 'dim', style: 'flex:none;width:110px' }, label),
    h('span', { style: 'flex:1;min-width:0;word-break:break-all' }, node));
}

/** 证据样本抽屉体（AC3 回查；白名单引用渲染，绝不渲染提示词全文/凭证）。
    AC1 结构守卫：调用事件段仅 state=invoked 渲染；configured 明示「仅配置声明，无实际调用证据」，
    即使上游异常携带 events 也不渲染调用类结论（界面断言用例钉住）。 */
function e09EvidenceDetail(it) {
  const e = it.evidence || e09Evidence(null);
  const body = [];
  /* 读取态披露（ok/truncated/forbidden/uncollected/no_execution + detail 逐字） */
  body.push(h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px', 'data-e09-events-state-row': '1' },
    h('span', { class: 'dim', style: 'font-size:12px' }, uiText('调用证据读取态')),
    e09EventsStateBadge(e.eventsState),
    e.eventsDetail ? h('span', { style: 'font-size:12px;color:var(--ink2);word-break:break-all' }, e.eventsDetail) : null));

  /* 配置快照声明（已配置源） */
  body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText("配置快照声明（{0}）", e.snapshots.length)));
  if (e.snapshots.length) {
    body.push(h('div', { class: 'stack', style: 'gap:4px', 'data-e09-ev-snapshots': '1' }, e.snapshots.map(sn =>
      h('div', { style: 'border:1px dashed var(--line);border-radius:6px;padding:6px 8px;font-size:12px' },
        h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
          badge(sn.source || uiText('快照'), 'gray'),
          sn.ref ? h('span', { class: 'mono', style: 'word-break:break-all' }, sn.ref) : null,
          sn.bindingEvent ? badge(uiText("绑定：{0}", sn.bindingEvent), 'gray') : null,
          sn.roundNo != null ? h('span', { class: 'dim' }, uiText("第 {0} 轮", sn.roundNo)) : null,
          sn.attemptNo != null ? h('span', { class: 'dim' }, uiText("第 {0} 次尝试", sn.attemptNo)) : null,
          h('span', { class: 'mono dim', style: 'font-size:11px' }, e09TimeText(sn.capturedAt))),
        sn.teamTaskId ? h('div', { style: 'margin-top:2px' }, copyChip(String(sn.teamTaskId))) : null))));
  } else {
    body.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无配置快照样本')));
  }

  /* E02 执行统计（已加载源） */
  body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText("执行统计样本（{0}）", e.attempts.length)));
  if (e.attempts.length) {
    body.push(table({
      cols: [{ label: uiText('尝试') }, { label: uiText('结果') }, { label: uiText('事件数'), w: '70px' }, { label: uiText('活跃时长'), w: '90px' }, { label: uiText('归集态') }],
      rows: e.attempts,
      empty: uiText('暂无执行统计样本'),
      render: a => [
        h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, a.attemptId || '—'),
        a.outcome ? badge(a.outcome, a.outcome === 'success' ? 'green' : a.outcome === 'failed' ? 'red' : 'gray') : h('span', { class: 'dim' }, '—'),
        h('span', { class: 'mono' }, e09CountText(a.eventCount)),
        h('span', { class: 'mono' }, (typeof spFmtDur === 'function' && typeof a.activeMs === 'number' && Number.isFinite(a.activeMs)) ? spFmtDur(a.activeMs) : e09CountText(a.activeMs)),
        h('span', { style: 'font-size:11.5px' }, e09Text(a.collectState)),
      ],
    }));
  } else {
    body.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无执行统计样本')));
  }
  if (e.subtasks.length) {
    body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText("子任务活动样本（{0}）", e.subtasks.length)));
    body.push(h('div', { class: 'stack', style: 'gap:4px', 'data-e09-ev-subtasks': '1' }, e.subtasks.map(st =>
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px;border:1px dashed var(--line);border-radius:6px;padding:4px 8px' },
        copyChip(String(st.subtaskId || '—')),
        st.agentId ? h('span', { class: 'mono dim', style: 'font-size:11px' }, st.agentId) : null,
        h('span', { class: 'mono' }, uiText("{0} 事件", e09CountText(st.eventCount)))))));
  }

  /* 调用事件段（AC1 结构守卫：仅 invoked 渲染；configured/loaded 不渲染实际调用类结论） */
  if (it.state === 'invoked') {
    body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText("直接调用证据事件（{0}）", e.events.length)));
    if (e.events.length) {
      body.push(h('div', { class: 'stack', style: 'gap:4px', 'data-e09-invocation-events': '1' }, e.events.map(ev =>
        h('div', { style: 'border:1px dashed var(--line);border-radius:6px;padding:6px 8px;font-size:12px' },
          h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
            copyChip(String(ev.eventId || '—')),
            ev.type ? badge(ev.type, 'gray') : null,
            h('span', { class: 'mono dim', style: 'font-size:11px' }, e09TimeText(ev.occurredAt)),
            ev.actorId ? h('span', { class: 'mono dim', style: 'font-size:11px;word-break:break-all' }, ev.actorId) : null),
          h('div', { style: 'margin-top:2px;color:var(--ink2)' },
            uiText("命中键：{0} = {1}", e09Text(ev.matchedKey), e09Text(ev.matchedValue)))))));
    } else {
      body.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无调用事件样本')));
    }
  } else if (it.state === 'configured') {
    body.push(h('div', { class: 'hint', style: 'font-size:12px;line-height:1.7;margin-top:8px', 'data-e09-configured-note': '1' },
      uiText('仅配置声明：无观测成员/活动/调用证据，不产生实际调用类结论（三态判定服务端权威，前端不重算）。')));
  }

  /* 提示词版本引用（仅 SHA-256 引用，绝不渲染提示词全文；AC2 缺历史时为空） */
  body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText("提示词版本引用（{0}）", e.promptRefs.length)));
  if (e.promptRefs.length) {
    body.push(h('div', { class: 'stack', style: 'gap:4px', 'data-e09-ev-promptrefs': '1' }, e.promptRefs.map(pr =>
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12px' },
        h('span', { class: 'dim' }, uiText("快照 #{0}", e09CountText(pr.snapshotId))),
        h('span', { class: 'mono', style: 'word-break:break-all', title: uiText('SHA-256 引用（E01 同口径，不存/不显提示词全文）') }, pr.ref || '—')))));
  } else {
    body.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无历史版本引用（缺历史版本快照时不指向具体提示词）')));
  }

  /* getSkillDetail 配置声明投影（失败 null 诚实缺省） */
  if (e.skillDeclaration) {
    const sd = e.skillDeclaration;
    body.push(h('div', { style: 'font-size:12.5px;font-weight:600;margin:8px 0 4px' }, uiText('Skill 配置声明（getSkillDetail 投影）')));
    body.push(h('div', { 'data-e09-ev-skilldecl': '1' },
      e09Row(uiText('最新版本'), h('span', { class: 'mono' }, e09Text(sd.latestVersion))),
      e09Row(uiText('编辑中版本'), h('span', { class: 'mono' }, e09Text(sd.editingVersion))),
      e09Row(uiText('版本数'), h('span', { class: 'mono' }, e09CountText(sd.versionCount))),
      e09Row(uiText('草稿模式'), e09Text(sd.draftMode))));
  }
  return h('div', { style: 'display:flex;flex-direction:column;gap:2px', 'data-e09-evidence': '1' }, body);
}

/** 单条建议卡（AC1/AC2/AC3/AC4）：三态徽标 + 可能原因（占位逐字）+ 反例/建议调整/验证指标 +
    证据回查/带入批次对比 + 人工确认/驳回（E05 tdHintCard 标注范式）。
    opts = { canDecide, onDecide(id, decision), onEvidence(it), onBatch(it) }。缺失字段不渲染，绝不虚构。 */
function e09SuggestionCard(it, opts) {
  const o = opts || {};
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
    e09StateBadge(it),
    it.kind ? badge(E09_KIND_LABEL[it.kind] || it.kind, 'purple') : null,
    it.teamName ? badge(it.teamName, 'gray') : null,
    it.skillName ? h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, it.skillName) : null,
    it.agentId ? h('span', { class: 'mono dim', style: 'font-size:11px;word-break:break-all' }, it.agentId) : null,
    h('span', { class: 'spacer' }),
    it.stale ? badge(uiText('已失效'), 'amber') : null,
    e09DecisionBadge(it));
  const body = [];
  if (it.title) body.push(h('div', { style: 'font-size:13px;font-weight:600;line-height:1.6;margin-bottom:4px;word-break:break-all' }, it.title));
  /* 可能原因（AC2）：reason 逐字渲染——缺历史版本快照时服务端占位「无法归因到提示词版本」原样展示，
     FE 绝不本地推导提示词归因 */
  body.push(h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:4px', 'data-e09-reason': '1' },
    h('span', { class: 'dim' }, uiText('可能原因：')), e09Text(it.reason)));
  if (it.counterExample) {
    body.push(h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:4px', 'data-e09-counter': '1' },
      h('span', { class: 'dim' }, uiText('反例：')), it.counterExample));
  }
  if (it.suggestedAdjustment) {
    body.push(h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:4px' },
      h('span', { class: 'dim' }, uiText('建议调整：')), it.suggestedAdjustment));
  }
  if (it.verificationMetric) {
    body.push(h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:4px' },
      h('span', { class: 'dim' }, uiText('验证指标：')), it.verificationMetric));
  }
  /* AC1 结构守卫：仅配置声明明示无实际调用证据（调用证据段只在 invoked 渲染，见证据抽屉） */
  if (it.state === 'configured') {
    body.push(h('div', { class: 'hint', style: 'font-size:11.5px;line-height:1.6;margin-bottom:4px', 'data-e09-configured-note': '1' },
      uiText('仅配置声明，无实际调用证据（不产生实际调用类结论）。')));
  }
  /* 人工决定痕迹（粘性字段服务端权威；审计由服务端 audit_log 记录） */
  if (it.manualDecision && it.manualBy) {
    body.push(h('div', { style: 'font-size:11.5px;color:var(--ink-3)', 'data-e09-manual-trace': '1' },
      uiText("决定人：{0}{1}{2}", it.manualBy, (it.manualAt ? ' · ' + e09TimeText(it.manualAt) : ''), (it.manualNote ? uiText(" · 备注：{0}", it.manualNote) : ''))));
  }
  /* 证据回查 + 一键带入 E06（AC3） */
  const batchQs = e09BatchQuery(it.batchCompare);
  const actions = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px' },
    h('button', { class: 'btn sm', type: 'button', 'data-e09-evidence-open': it.id != null ? String(it.id) : '',
      title: uiText('回查该建议的证据样本（配置快照 / 执行统计 / 调用事件 / 版本引用）'),
      onclick: () => { if (typeof o.onEvidence === 'function') o.onEvidence(it); } }, icon('hd-inspect', 14), uiText('回查证据样本')),
    h('button', { class: 'btn sm ghost', type: 'button', 'data-e09-batch': it.id != null ? String(it.id) : '',
      disabled: batchQs ? null : '',
      title: batchQs ? uiText('一键带入 E06 执行批次 A/B 对比（复用批次对比分享链接参数还原 A/B 组）') : uiText('该建议无可用批次对比编号'),
      onclick: () => { if (batchQs && typeof o.onBatch === 'function') o.onBatch(it); } }, icon('chart', 14), uiText('带入批次对比')));
  body.push(actions);
  /* 人工确认/驳回（AC4，E05 tdHintCard 标注范式：内联按钮 + aria-pressed + 点按已选=撤销） */
  if (o.canDecide && typeof o.onDecide === 'function' && it.id != null) {
    const btns = E09_DECISIONS.map(d => h('button', {
      class: 'btn sm ' + (it.manualDecision === d.key ? 'primary' : 'ghost'), type: 'button',
      'data-e09-decision': d.key,
      'aria-pressed': it.manualDecision === d.key ? 'true' : 'false',
      title: it.manualDecision === d.key ? uiText("撤销「{0}」（恢复待决定）", d.badge) : uiText("人工{0}该建议（仅落库本表，不改配置、不下发任务）", d.label),
      onclick: () => o.onDecide(it.id, it.manualDecision === d.key ? null : d.key),
    }, d.label));
    body.push(h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;align-items:center' },
      h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('人工决定：')), btns,
      h('span', { class: 'dim', style: 'font-size:11px' }, uiText('（确认后只落库建议表，不自动改配置；刷新不覆盖人工决定）'))));
  }
  const card = h('div', { style: 'border:1px solid var(--line);border-radius:8px;background:var(--bg1);padding:10px 12px',
    'data-e09-suggestion': it.id != null ? String(it.id) : '', 'data-e09-state': it.state || 'unknown' }, head, h('div', null, body));
  return card;
}

/** 建议列表区：空态诚实（未生成 → 引导显式生成；筛选无命中 → 明示筛选口径） */
function e09SuggestionList(model, opts) {
  const items = (model && model.items) || [];
  if (!items.length) {
    return emptyState(opts && opts.emptyText ? opts.emptyText : uiText('暂无优化建议'));
  }
  return h('div', { class: 'stack', style: 'gap:8px', 'data-e09-list': '1' },
    items.map(it => e09SuggestionCard(it, opts)));
}

/* ==================== 视图主体（宿主观测页签嵌入；亦支持独立挂载兜底） ==================== */

Views.prodObsSuggestions = async function (pid, embedOpts) {
  const opts = embedOpts || {};
  /* 项目上下文（E07 先例）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  const projectId = proj.id;
  const canDevelop = Auth.isAdmin() || (proj && canDevelopProject(proj));

  /* ---------- URL 还原（sugReq/sugState/sugDecision；宿主 onSync 委托同步，E07 同款范式） ---------- */
  const q = opts.query || currentQuery();
  let reqCode = q.get('sugReq') || '';
  let stateFilter = E09_STATE_META[q.get('sugState')] ? q.get('sugState') : '';
  let decisionFilter = E09_DECISION_FILTERS.some(f => f.key === q.get('sugDecision')) ? (q.get('sugDecision') || '') : '';
  let reqItems = [];
  let model = null;            // 当前展示模型（e09Display 归一）
  let generated = false;       // 本会话是否已显式生成（空态文案口径）
  let forbidden = false;       // 403 无权限态（独立提示，无重试）
  let notFound = false;        // 404 需求不存在/当前项目不可见（服务端权威）
  let loadError = null;        // 其他加载错误（可重试）
  let sugSeq = 0;
  let decideSeq = 0;
  const viewAbort = new AbortController();
  let disposed = false;
  const obsPath = '/projects/' + projectId + '/observation';
  /* 存活判定：disposed+路径（E02 返修缺陷#1 同款）；宿主经 isAlive 传入实例守卫 */
  const alive = () => !disposed && currentPath() === obsPath
    && (typeof opts.isAlive !== 'function' || opts.isAlive());

  function syncSugUrl() {
    const parts = [];
    if (reqCode) parts.push('sugReq=' + encodeURIComponent(reqCode));
    if (stateFilter) parts.push('sugState=' + encodeURIComponent(stateFilter));
    if (decisionFilter) parts.push('sugDecision=' + encodeURIComponent(decisionFilter));
    const canonical = '#/projects/' + projectId + '/observation-suggestions' + (parts.length ? '?' + parts.join('&') : '');
    if (typeof opts.onSync === 'function') { opts.onSync(canonical); return; }
    try {
      history.replaceState(null, '', '#/projects/' + projectId + '/observation?tab=suggest'
        + (parts.length ? '&' + parts.join('&') : ''));
    } catch (e) { /* URL 同步失败不影响观测 */ }
  }

  /* ---------- 骨架 ---------- */
  const wrap = h('div', { class: 'stack', 'data-e09-suggestions': '1' });
  const reqSelHost = h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' });
  const filterHost = h('div', { class: 'stack', style: 'gap:6px' });
  const actionHost = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;align-items:center' });
  const bannerHost = h('div');
  const stateHost = h('div');
  const summaryHost = h('div');
  const listHost = h('div');
  const notesHost = h('div');

  if (!opts.skipHead) {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId },
        { label: uiText('产线观测'), path: obsPath }, { label: uiText('优化建议') }],
      title: uiText('优化建议'),
      sub: uiText('配置与行为证据生成优化建议：三态标记（已配置/已加载/已调用）· 证据回查 · 一键带入 E06 批次对比 · 人工确认/驳回（粘性，不改配置、不下发任务）。'),
    }));
  }

  /* ---------- 需求选择 + 筛选胶囊 ---------- */
  function paintReqSelect() {
    reqSelHost.innerHTML = '';
    const options = reqItems.map(r => ({ value: r.id, label: r.id + ' · ' + (r.title || '') }));
    if (reqCode && !reqItems.some(r => r.id === reqCode)) options.unshift({ value: reqCode, label: reqCode });
    const selEl = select({
      options: [{ value: '', label: uiText('请选择需求') }].concat(options),
      value: reqCode,
      onChange: v => {
        reqCode = v || '';
        generated = false;
        syncSugUrl();
        loadSuggestions();
      },
    });
    selEl.setAttribute('aria-label', uiText('选择需求'));
    selEl.style.maxWidth = '420px';
    reqSelHost.append(h('span', { class: 'hint', style: 'flex:none' }, uiText('需求')), selEl);
  }

  function paintFilters() {
    filterHost.innerHTML = '';
    if (!reqCode) return;
    filterHost.append(
      h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('三态')),
        e09FilterCapsules([{ key: '', label: uiText('全部') }].concat(E09_STATES.map(s => ({ key: s.key, label: s.label }))),
          stateFilter, k => { stateFilter = k || ''; syncSugUrl(); loadSuggestions(); }, 'state')),
      h('div', { class: 'row', style: 'gap:6px;align-items:center;flex-wrap:wrap' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('人工决定')),
        e09FilterCapsules(E09_DECISION_FILTERS, decisionFilter,
          k => { decisionFilter = k || ''; syncSugUrl(); loadSuggestions(); }, 'decision')));
  }

  /* ---------- 显式动作：生成/刷新建议（developer）+ 只读刷新（E00 显式按钮范式） ---------- */
  function buildActions() {
    actionHost.innerHTML = '';
    if (canDevelop && reqCode) {
      actionHost.append(h('button', { class: 'btn sm', type: 'button', 'data-e09-generate': '1',
        title: uiText('按 E01 配置快照 + E02 执行统计 + 观测事件生成/刷新建议（幂等；显式触发，不自动；人工决定刷新不覆盖）'),
        onclick: doGenerate }, icon('hd-bulb', 14), uiText('生成/刷新建议')));
    }
    actionHost.append(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读刷新已落库建议（不触发生成）'),
      onclick: () => loadSuggestions() }, icon('hd-refresh', 14), uiText('刷新')));
    actionHost.append(h('span', { class: 'dim', style: 'font-size:11.5px' },
      uiText('打开/刷新不触发生成；除人工确认落库与审计外全程只读（不改配置、不下发任务）。')));
  }

  async function doGenerate() {
    if (!reqCode) return;
    const seq = ++decideSeq;
    try {
      const r = await API.generateOptimizationSuggestions(reqCode, {}, { signal: viewAbort.signal, timeoutMs: 35000 });
      if (seq !== decideSeq || !alive()) return;
      generated = true;
      const errs = (r && r.errors) || [];
      toast(uiText("生成完成：新增 {0} · 更新 {1} · 不变 {2} · 标失效 {3}{4}", e09CountText(r && r.created), e09CountText(r && r.updated), e09CountText(r && r.unchanged), e09CountText(r && r.staleMarked), (errs.length ? uiText(" · {0} 个执行读取异常（诚实缺省）", errs.length) : '')), errs.length ? 'amber' : 'green');
      loadSuggestions();
    } catch (e) {
      if ((e && e.aborted) || !alive()) return;
      toast(uiText("生成失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  /* ---------- 人工确认/驳回（AC4，E05 annotateHint 同款：PATCH → 原位更新 → toast） ---------- */
  async function decideSuggestion(suggestionId, decision) {
    const seq = ++decideSeq;
    try {
      const r = await API.decideOptimizationSuggestion(suggestionId, { decision }, { signal: viewAbort.signal });
      if (seq !== decideSeq || !alive()) return;
      const updated = r && r.suggestion;
      if (updated && model && Array.isArray(model.items)) {
        const i = model.items.findIndex(x => x && String(x.id) === String(suggestionId));
        if (i >= 0) model.items[i] = e09Suggestion(updated);
      }
      const meta = E09_DECISION_META[decision];
      toast(decision ? uiText("已{0}该建议（仅落库，不改配置；刷新不覆盖人工决定）", (meta ? meta.label : uiText('决定'))) : uiText('已撤销人工决定'), 'green');
      paintList(); // 原位即时反馈（E05 同款）；汇总计数随后经只读 GET 取服务端权威值
      loadSuggestions();
    } catch (e) {
      if ((e && e.aborted) || !alive()) return;
      toast(uiText("人工决定失败：{0}", ((e && e.message) || e)), 'red');
    }
  }

  /* ---------- 证据回查抽屉（AC3，复用既有 Drawer 范式） ---------- */
  function openEvidenceDrawer(it) {
    const drawer = Drawer({
      title: uiText("证据样本 · {0}", (it.skillName || it.suggestionKey || (uiText("建议 #{0}", it.id)))),
      width: 640,
      body: e09EvidenceDetail(it),
      footer: [
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只存引用不存原文 · 提示词仅 SHA-256 引用 · 审计由服务端记录')),
        h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
      ],
    });
    return drawer;
  }

  /* ---------- 一键带入 E06 批次对比（AC3）：分享链接参数同款入口 ----------
     navigate 改变 hash → 宿主重挂载按 tab=batch + a/b/team 还原（views-batch-compare.js
     既有 URL 还原入口，bcDedupe/addCodes 同机制）；不重复开发带入逻辑、不用旧基线功能替代。 */
  function carryToBatch(it) {
    const qs = e09BatchQuery(it.batchCompare);
    if (!qs) { toast(uiText('该建议无可用批次对比编号'), 'amber'); return; }
    toast(uiText("已带入执行批次对比（A 组 {0} 个编号）", it.batchCompare.a.length), 'green');
    navigate('/projects/' + projectId + '/observation?tab=batch&' + qs);
  }

  /* ---------- 横幅（整页 403 独立态） ---------- */
  function paintBanners() {
    bannerHost.innerHTML = '';
    if (forbidden) {
      bannerHost.append(h('div', { role: 'status', 'data-e09-missing': 'forbidden',
        style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px solid var(--line);border-radius:6px;color:var(--ink2)' },
        badge(uiText('无权限'), 'red'),
        h('span', { style: 'flex:1;min-width:200px;word-break:break-all' },
          uiText('无权限：当前账号没有本需求优化建议的查看权限，数据不可见（权限与项目隔离沿用现有实现）。'))));
    }
  }

  function paintSummary() {
    summaryHost.innerHTML = '';
    if (!model) return;
    summaryHost.append(panel({
      title: uiText('汇总'), sub: uiText("三态与人工决定计数（服务端权威，前端只渲染）{0}", (model.ruleVersion ? uiText(" · 规则版本 {0}", model.ruleVersion) : '')),
      body: [e09SummaryBlock(model.summary)],
    }));
  }

  function paintList() {
    listHost.innerHTML = '';
    if (!model) return;
    const filtering = !!(stateFilter || decisionFilter);
    listHost.append(e09SuggestionList(model, {
      canDecide: canDevelop,
      onDecide: decideSuggestion,
      onEvidence: openEvidenceDrawer,
      onBatch: carryToBatch,
      emptyText: filtering ? uiText('当前筛选口径下暂无建议（三态/人工决定筛选为服务端查询参数）')
        : (generated ? uiText('本次生成未产出建议（无配置快照或无差异证据，诚实缺省不造数）')
          : uiText('该需求尚未生成优化建议。请显式点击「生成/刷新建议」（打开/刷新页签不触发生成）。')),
    }));
  }

  function renderAll() {
    paintReqSelect();
    paintFilters();
    buildActions();
    paintBanners();
    paintSummary();
    paintList();
    notesHost.innerHTML = '';
    if (model) { const n = e09Notes(model.notes); if (n) notesHost.append(n); }
  }

  /* ---------- 建议查询（序号 + abort 丢弃迟到响应；403/404 独立态；state/decision 服务端筛选） ---------- */
  async function loadSuggestions() {
    if (!reqCode) { model = null; forbidden = false; notFound = false; loadError = null; stateHost.innerHTML = ''; renderAll(); return; }
    const seq = ++sugSeq;
    forbidden = false; notFound = false; loadError = null;
    stateHost.replaceChildren(Loading(uiText('优化建议加载中…')));
    try {
      const params = {};
      if (stateFilter) params.state = stateFilter;
      if (decisionFilter) params.decision = decisionFilter;
      const dto = await API.getOptimizationSuggestions(reqCode, params, { signal: viewAbort.signal, timeoutMs: 35000 });
      if (seq !== sugSeq || !alive()) return;
      model = e09Display(dto);
      stateHost.innerHTML = '';
      renderAll();
    } catch (e) {
      if ((e && e.aborted) || seq !== sugSeq || !alive()) return;
      model = null;
      if (e && e.status === 403) forbidden = true;
      else if (e && e.status === 404) notFound = true;
      else loadError = (e && e.message) || uiText('未知错误');
      renderAll();
      if (loadError) {
        stateHost.replaceChildren(ErrorState({ title: uiText('优化建议加载失败'), detail: loadError, onRetry: () => loadSuggestions() }));
      } else if (notFound) {
        stateHost.replaceChildren(emptyState(uiText('暂无该需求的优化建议数据（需求不存在或当前项目不可见）')));
      } else if (forbidden) {
        stateHost.replaceChildren(emptyState(uiText('无权限查看本需求优化建议')));
      }
    }
  }

  /* ---------- 面板组装 ---------- */
  wrap.append(panel({
    title: uiText('优化建议清单'), sub: uiText('三态标记（已配置/已加载/已调用）· 可能原因/反例/建议调整/验证指标 · 证据回查 · 一键带入 E06 批次对比 · 人工确认/驳回'),
    body: [reqSelHost, filterHost, actionHost, bannerHost, stateHost, summaryHost, listHost, notesHost],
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

  /* ---------- 挂载：先拉需求列表，再按 URL/选择加载建议（打开不触发生成） ---------- */
  renderAll();
  await loadReqs();
  if (!alive()) return wrap;
  if (reqCode) await loadSuggestions();
  return wrap;
};