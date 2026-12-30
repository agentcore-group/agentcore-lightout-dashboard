/* ============================================================
   REQ-2026-1759 · 执行批次对比（产线概览独立视图）
   契约唯一来源：docs/design/2026-12-27-req-2026-1759-batch-compare.md（冻结稿 §5）
   - 入口：views-overview.js 需求跟踪面板头「批次对比」按钮（纯 navigate，首页布局/取数零改动）
   - 路由：#/projects/:pid/batch-compare?a=&b=&team=&since=&until=（app.js additive 注册）
   - A/B 两组按需求编号多选（组内 trim 去重不报错；A/B 允许重叠）；同团队不同时段筛选
   - 分享链接含完整筛选参数；打开按访问者会话还原，服务端静默过滤越权/不存在需求，
     仅以 filteredCount 提示被过滤条数（前端绝不本地预判存在性/权限，防存在性泄露）
   - 六指标 + 子任务数逐行 A/B 值、差值（B−A）、方向感知优劣着色（betterDirection 服务端给出）、
     样本数；缺失显「—」绝不显 0；小样本旗标服务端判定前端只渲染
   - 行内下钻复用对比 modal 范式（views-req-rounds.js openEvidenceComparison：width 1100 +
     一次性取数 + 零新路由）；数据全部来自聚合响应 items，零下钻请求
   - 脱敏 CSV 导出（服务端转义公式注入；reqBlob 既有 Bearer blob 通道）
   - 无新定时器/无轮询（一次性取数）；registerViewRefresh 原位刷新保留筛选
   REQ-2026-1775（E06）additive 扩展（契约见 tests/api/req-2026-1775/IMPLEMENTATION.md）：
   - 既有八项指标口径与行序逐字冻结；追加五项角色指标（BC_ROLE_METRICS），逐项有效样本数，
     比率口径 numerator/denominator title 可追溯；角色指标恒中性，不作优劣判定
   - 选样弹窗：按需求编号从需求列表带入 A/B 任一组，去重预览；同团队不同版本 / 跨团队分组
     快捷带入；跨版本需求默认归「混合组」，手选纳入 chips 显式标注（E01 快照 versionMix 口径）
   - 四类对比情形（重叠/样本过少/模型不同/需求类型不同）可见提示；存在提示时抑制优劣结论
   - 旧分享链接（仅原页面参数 a,b,team,since,until）零回归；超每组上限 50 显式提示不静默截断
   ============================================================ */

/* 指标行序冻结（设计 §5.4）：完成率 / 首次启动等待 P50 / P95 / 启动超时占比 / 改派率 /
   交付时长 P50 / 单完成需求 Token / 子任务数（复杂度代理）。kind 决定展示格式与差值单位。
   REQ-2026-1775（E06）：既有八项口径与行序逐字不动；五项角色指标追加于其后（BC_ROLE_METRICS）。 */
const BC_METRICS = [
  { key: 'completionRate',        label: uiText('完成率'),                 kind: 'rate' },
  { key: 'firstStartWaitP50Ms',   label: uiText('首次启动等待 P50'),        kind: 'ms' },
  { key: 'firstStartWaitP95Ms',   label: uiText('首次启动等待 P95'),        kind: 'ms' },
  { key: 'startTimeoutRate',      label: uiText('启动超时占比'),            kind: 'rate' },
  { key: 'reassignRate',          label: uiText('改派率'),                 kind: 'rate' },
  { key: 'deliveryDurationP50Ms', label: uiText('交付时长 P50'),            kind: 'ms' },
  { key: 'tokensPerCompleted',    label: uiText('单完成需求 Token'),        kind: 'tokens' },
  { key: 'subTaskCountAvg',       label: uiText('子任务数（复杂度代理）'),   kind: 'num1' },
];

/* REQ-2026-1775（E06）新增五项角色指标（AC1）：追加在既有八项之后，既有行序/口径零改动。
   契约（additive，详见 tests/api/req-2026-1775/IMPLEMENTATION.md）：BFF batch-compare 响应
   groups.*.metrics 增五个 MetricDto 键（value/sampleCount/smallSample/betterDirection/
   numerator/denominator 与既有八项同形）；betterDirection 恒 neutral——角色指标不作优劣判定
   （AC4：界面不出现因果/优劣结论文案）。响应缺键（旧后端）→ 值显「—」、样本数 0，诚实降级。 */
const BC_ROLE_METRICS = [
  { key: 'tlCallsPerReq',  label: uiText('每需求 TL 调用数'),      kind: 'num1' },
  { key: 'tlTechExecRate', label: uiText('TL 技术执行行为占比'),   kind: 'rate' },
  { key: 'tokensPerReq',   label: uiText('单需求 Token'),          kind: 'tokens' },
  { key: 'firstPassRate',  label: uiText('首次通过率'),            kind: 'rate' },
  { key: 'reworkCountAvg', label: uiText('返修次数'),              kind: 'num1' },
];

/* 每组选样上限（与路由 batchCompareBody zod max(50) 一致）；超限显式提示，绝不静默截断（AC2/AC5） */
const BC_GROUP_LIMIT = 50;

/* 未完成桶状态集（设计 §3：cancelled 单列，不进完成侧均值也不进完成率分母） */
const BC_UNFINISHED_STATUSES = ['review', 'sent', 'designing', 'dev', 'test', 'deploy'];

/* ---------- 展示格式化（缺失 = null → 「—」，绝不记 0） ---------- */

/** 毫秒 → 人性化时长（设计 §5.4：<1s 显 ms，<60s 显 s，<60m 显 m s，否则 h m）；null/非数值 → 「—」 */
function bcFmtMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return Math.round(ms) + 'ms';
  const sec = ms / 1000;
  if (sec < 60) return String(Math.round(sec * 10) / 10).replace(/\.0$/, '') + 's';
  const totalSec = Math.round(sec);
  const m = Math.floor(totalSec / 60), s = totalSec % 60;
  if (m < 60) return m + 'm' + (s ? String(s).padStart(2, '0') + 's' : '');
  const hh = Math.floor(m / 60), mm = m % 60;
  return hh + 'h' + (mm ? mm + 'm' : '');
}

/** Token 千位缩写（设计 §5.4：185k 先例；缩写必附 title 精确整数由调用方补充）；null → 「—」 */
function bcFmtTokens(n) {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '—';
  const trim = s => s.replace(/\.?0+$/, '');
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return trim((n / 1000).toFixed(1)) + 'k';
  return trim((n / 1e6).toFixed(2)) + 'M';
}

/** 指标值文本（kind 分派）；value=null → 「—」（缺失不显 0，验收 5） */
function bcValueText(m, kind) {
  if (!m || m.value == null) return '—';
  if (kind === 'rate') return (m.value * 100).toFixed(1) + '%';
  if (kind === 'ms') return bcFmtMs(m.value);
  if (kind === 'tokens') return bcFmtTokens(m.value);
  return Number(m.value).toFixed(1);
}

/** 差值（B−A）与方向感知着色（冻结规则 §5.4）：betterDirection 由服务端 DTO 给出，前端不硬编码。
    lower：差<0 绿 / >0 红；higher：差>0 绿 / <0 红；neutral 恒灰；任一侧 null → 「—」灰。
    比率差值以百分点 pp 展示。返回 { text, color, title }。 */
function bcDiffOf(ma, mb, kind) {
  const gray = 'var(--ink-3)';
  if (!ma || !mb || ma.value == null || mb.value == null) {
    return { text: '—', color: gray, title: uiText('任一侧指标缺失，无法计算差值') };
  }
  const d = mb.value - ma.value;
  const dir = ma.betterDirection || mb.betterDirection || 'neutral';
  let color = gray, verdict = uiText('持平');
  if (dir !== 'neutral' && d !== 0) {
    const bBetter = dir === 'lower' ? d < 0 : d > 0;
    color = bBetter ? 'var(--completed-fg)' : 'var(--failed-fg)';
    verdict = bBetter ? uiText('B 组更优') : uiText('A 组更优');
  } else if (dir === 'neutral') {
    verdict = uiText('复杂度代理，不着优劣色');
  }
  if (d === 0) return { text: '0', color, title: verdict };
  const sign = d > 0 ? '+' : '−';
  let mag;
  if (kind === 'rate') mag = (Math.abs(d) * 100).toFixed(1) + 'pp';
  else if (kind === 'ms') mag = bcFmtMs(Math.abs(d));
  else if (kind === 'tokens') mag = bcFmtTokens(Math.abs(d));
  else mag = Math.abs(d).toFixed(1);
  return { text: sign + mag, color, title: uiText("{0}（差值 = B − A）", verdict) };
}

/** 组内编号去重（trim 后精确去重，保留首次出现顺序；重复不报错，验收 2） */
function bcDedupe(codes) {
  const seen = new Set(), out = [];
  for (const c of codes) {
    const t = String(c == null ? '' : c).trim();
    if (!t || seen.has(t)) continue;
    seen.add(t); out.push(t);
  }
  return out;
}

/** ISO 瞬间 → datetime-local 本地墙钟值（YYYY-MM-DDTHH:mm）；无效/空 → ''（还原用） */
function bcIsoToLocalInput(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + 'T' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/* ==================== REQ-2026-1775（E06）新增纯函数 ==================== */

/** 差值渲染包装（E06）：既有 bcDiffOf 冻结口径零改动，仅在其外包一层呈现守卫——
 *  ① 角色指标（BC_ROLE_METRICS）恒中性灰、无优劣结论（AC4）；
 *  ② 存在四类对比提示情形时，所有行的优劣着色/结论文案被抑制，差值仅作数值参考（AC4）。
 *  返回 { text, color, title }，text 与 bcDiffOf 完全一致（数值口径不变）。 */
function bcDiffRender(ma, mb, kind, opts) {
  const d = bcDiffOf(ma, mb, kind);
  const o = opts || {};
  if (o.roleMetric) {
    return { text: d.text, color: 'var(--ink-3)',
      title: (d.text === '—' ? d.title : uiText('角色指标，不作优劣判定（差值 = B − A）')) };
  }
  if (o.suppressVerdict && d.text !== '—') {
    return { text: d.text, color: 'var(--ink-3)',
      title: uiText('存在对比提示情形：差值仅作数值参考，不作优劣/因果判定（差值 = B − A）') };
  }
  return d;
}

/** 四类对比情形提示收集（AC4）：重叠样本 / 样本过少 / 模型不同 / 需求类型不同。
 *  服务端判定元数据 res.warnings[{kind,message}] 优先（冻结文案原样展示）；
 *  重叠 = 本地选样事实（A/B 编号交集），不依赖服务端；其余三类在服务端未回传 warnings 时
 *  按响应已有数据兜底推导（有数据才判定，绝不造数）。文案只陈述事实与「谨慎解读」，
 *  不含任何因果/优劣结论。返回 [{kind,text}]（按 kind 去重，服务端优先）。 */
function bcCollectWarnings(res, sel) {
  const out = [], seen = new Set();
  const push = (kind, text) => {
    if (!kind || !text || seen.has(kind)) return;
    seen.add(kind); out.push({ kind, text });
  };
  const srv = Array.isArray(res && res.warnings) ? res.warnings : [];
  srv.forEach(w => { if (w && typeof w === 'object') push(w.kind, w.message); });

  /* 重叠样本：A/B 组合同时包含的编号（选样事实，两组各自独立计样本） */
  const setB = new Set(sel.b);
  const overlap = sel.a.filter(c => setB.has(c));
  if (overlap.length) {
    push('overlap', uiText("A/B 组存在 {0} 个重叠需求编号（{1}）：同一需求同时计入两组，样本不独立，请谨慎解读", overlap.length, overlap.join(HDLocale.listSeparator)));
  }

  const ga = (res && res.groups && res.groups.a) || {};
  const gb = (res && res.groups && res.groups.b) || {};
  const th = res && res.smallSampleThreshold != null ? res.smallSampleThreshold : 5;

  /* 样本过少：任一组样本总数低于阈值，或任一指标小样本旗标（服务端判定）命中 */
  const smallHit = g => {
    if (Number(g.total) > 0 && Number(g.total) < th) return true;
    const ms = g.metrics || {};
    return Object.keys(ms).some(k => ms[k] && ms[k].smallSample === true && ms[k].value != null);
  };
  if (smallHit(ga) || smallHit(gb)) {
    push('smallSample', uiText("样本过少：A 组样本 {0} 条 / B 组样本 {1} 条，存在低于阈值 {2} 的有效样本，请谨慎解读", (Number(ga.total) || 0), (Number(gb.total) || 0), th));
  }

  /* 模型不同 / 需求类型不同：items 元数据（modelName/reqType）两侧集合不一致；
     任一侧无该字段证据 → 不判定（诚实缺省，不造数） */
  const setOf = (g, field) => {
    const s = new Set();
    (Array.isArray(g.items) ? g.items : []).forEach(it => {
      if (it && it[field] != null && String(it[field]).trim()) s.add(String(it[field]).trim());
    });
    return s;
  };
  const diffText = (sa, sb) => Array.from(sa).sort().join(HDLocale.listSeparator) + ' ↔ ' + Array.from(sb).sort().join(HDLocale.listSeparator);
  const ma = setOf(ga, 'modelName'), mb = setOf(gb, 'modelName');
  if (ma.size && mb.size && (ma.size !== mb.size || Array.from(ma).some(x => !mb.has(x)))) {
    push('modelDiff', uiText("模型不同：A/B 组执行模型不一致（{0}），对比口径不齐，请谨慎解读", diffText(ma, mb)));
  }
  const ta = setOf(ga, 'reqType'), tb = setOf(gb, 'reqType');
  if (ta.size && tb.size && (ta.size !== tb.size || Array.from(ta).some(x => !tb.has(x)))) {
    push('reqTypeDiff', uiText("需求类型不同：A/B 组需求类型不一致（{0}），对比口径不齐，请谨慎解读", diffText(ta, tb)));
  }
  return out;
}

/** 切换器胶囊样式（逐字复用 views-req-rounds.js capsuleStyle 范式：既有 CSS 变量，深浅主题自适应） */
function bcCapsuleStyle(selected) {
  return 'display:inline-flex;align-items:center;gap:6px;flex:none;padding:4px 12px;border-radius:999px;cursor:pointer;'
    + 'border:1px solid ' + (selected ? 'var(--blue)' : 'var(--line)') + ';'
    + 'background:' + (selected ? 'var(--subtle-2)' : 'transparent') + ';'
    + 'color:' + (selected ? 'var(--ink)' : 'var(--ink2)') + ';font-size:12.5px;scroll-snap-align:start';
}

/** 需求选样元数据（AC3）：由 E01 团队配置快照（项目级只读端点）推导——
 *  teamName = 最近非空快照团队（回落需求列表 teamName）；
 *  跨版本（混合组）判定 = 任一快照 versionMix===true，或多次绑定出现不同 Skill 版本引用组合；
 *  versionLabel = 单版本时的版本引用集合（name@version 口径）；无快照 → 版本未知（诚实缺省）。
 *  返回 { teamName, mix, versionLabel, hasSnap }。 */
function bcReqMeta(rq, snaps) {
  let teamName = null, mix = false;
  const sigs = new Set(), refs = new Set();
  (Array.isArray(snaps) ? snaps : []).forEach(s => {
    if (!s || typeof s !== 'object') return;
    if (!teamName && s.teamName) teamName = s.teamName;
    if (s.versionMix === true) mix = true;
    const rs = (Array.isArray(s.skillRefs) ? s.skillRefs : [])
      .map(x => (x && typeof x.ref === 'string' ? x.ref : '')).filter(Boolean).sort();
    if (rs.length) { sigs.add(rs.join('|')); rs.forEach(r => refs.add(r)); }
  });
  if (sigs.size > 1) mix = true;   // 跨绑定多版本组合 → 跨版本需求
  return {
    teamName: teamName || (rq && rq.teamName) || null,
    mix,
    versionLabel: mix ? null : (refs.size ? Array.from(refs).sort().join(HDLocale.listSeparator) : null),
    hasSnap: Array.isArray(snaps) && snaps.length > 0,
  };
}

/* ==================== 视图主体 ==================== */

Views.batchCompare = async function (pid, embedOpts) {
  /* REQ-2026-1769（E00）additive：embedOpts 可选（产线观测「执行批次对比」页签全宽复用本视图）。
     { skipHead:true 省去面包屑/标题/返回按钮（保留分享/导出）；query:URLSearchParams 初始筛选参数来源；
       onSync(canonicalPath) 查询后地址同步委托宿主（观测页把批次参数并入自身 URL）}。
     缺省不传 = 独立视图现状逐字不变（原入口/分享链接零回归，AC10）。 */
  /* 项目上下文（cicdStation 先例逐字同款）：冷直连可能先于项目列表加载，补拉一次兜底 */
  if (!DB.projects.length) {
    try { DB.projects = (await API.listProjects()).projects || []; } catch (e) { /* 落入项目不存在空态 */ }
  }
  const proj = DB.projects.find(p => String(p.id) === String(pid));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  if (state.projectId !== proj.id) {
    state.projectId = proj.id;
    localStorage.setItem('hd-project', String(proj.id));
    buildProjSwitch();
    buildSidebar();
  }
  const projectId = proj.id;

  /* ---------- 筛选状态（URL query 一次性还原；分享链接同入口，访问者会话取数） ---------- */
  const q = (embedOpts && embedOpts.query) || currentQuery();
  const sel = {
    a: bcDedupe((q.get('a') || '').split(',')),
    b: bcDedupe((q.get('b') || '').split(',')),
    team: q.get('team') || '',
    preset: 'all',          // all | 7d | 30d | custom
    sinceCustom: '',        // datetime-local 本地墙钟值（custom 模式）
    untilCustom: '',
  };
  const qSince = q.get('since'), qUntil = q.get('until');
  if (qSince || qUntil) {
    sel.preset = 'custom';
    sel.sinceCustom = bcIsoToLocalInput(qSince);
    sel.untilCustom = bcIsoToLocalInput(qUntil);
  }

  let querySeq = 0;          // 竞态守卫：旧查询慢响应不得覆盖新查询结果
  let lastBody = null;       // 最近一次成功查询的请求体（原位刷新/导出同源）
  let teamOptions = [];      // 执行团队选项（requirement-teams 既有 API）
  /* E06：跨版本（混合组）编号集合——选样弹窗元数据与查询响应 items.versionMix 双源更新；
     chips 渲染时显式标注「混合组」（AC3 手选纳入显式标注） */
  const mixCodes = new Set();
  /* E06：需求候选列表（reqlist-full 快照同源），选样弹窗数据源；仅辅助选样，
     绝不用于预判存在性/权限（可见性一律以服务端 filteredCount 为准） */
  let reqCandidates = [];

  const wrap = h('div', { class: 'stack compare-page' });

  /* ---------- 时段窗口归一（UTC 瞬间；预设只设 since，until 缺省由服务端归一为当前时刻） ---------- */
  function currentWindow() {
    if (sel.preset === '7d') return { since: new Date(Date.now() - 7 * 86400000).toISOString() };
    if (sel.preset === '30d') return { since: new Date(Date.now() - 30 * 86400000).toISOString() };
    if (sel.preset === 'custom') {
      const w = {};
      if (sel.sinceCustom) { const d = new Date(sel.sinceCustom); if (!Number.isNaN(d.getTime())) w.since = d.toISOString(); }
      if (sel.untilCustom) { const d = new Date(sel.untilCustom); if (!Number.isNaN(d.getTime())) w.until = d.toISOString(); }
      return w;
    }
    return {};
  }

  function currentBody() {
    const body = { a: sel.a.slice(), b: sel.b.slice() };
    if (sel.team) body.team = sel.team;
    Object.assign(body, currentWindow());
    return body;
  }

  /** 规范分享路径（参数顺序冻结 a,b,team,since,until；未设置不出现；每个值 encodeURIComponent，
      组内编号以英文逗号连接——设计 §5.3） */
  function canonicalPath() {
    const parts = [];
    if (sel.a.length) parts.push('a=' + sel.a.map(encodeURIComponent).join(','));
    if (sel.b.length) parts.push('b=' + sel.b.map(encodeURIComponent).join(','));
    if (sel.team) parts.push('team=' + encodeURIComponent(sel.team));
    const w = currentWindow();
    if (w.since) parts.push('since=' + encodeURIComponent(w.since));
    if (w.until) parts.push('until=' + encodeURIComponent(w.until));
    return '/projects/' + projectId + '/batch-compare' + (parts.length ? '?' + parts.join('&') : '');
  }

  /** 查询后原位同步地址栏（syncReqFilterUrl 先例：replaceState 不触发 hashchange/render）。
      REQ-2026-1769 additive：嵌入模式委托宿主 onSync（观测页把批次参数并入自身 URL，保持页签可还原） */
  function syncUrl() {
    if (embedOpts && typeof embedOpts.onSync === 'function') { embedOpts.onSync(canonicalPath()); return; }
    try { history.replaceState(null, '', '#' + canonicalPath()); } catch (e) { /* URL 同步失败不影响对比 */ }
  }

  /* ---------- 页头 ---------- */
  const shareBtn = h('button', { class: 'btn', type: 'button', title: uiText('复制含完整筛选参数的分享链接（打开者按自己的权限还原）'),
    onclick: () => {
      const link = location.origin + location.pathname + '#' + canonicalPath();
      copyText(link).then(ok => toast(ok ? uiText('分享链接已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red'));
    } }, icon('hd-copy', 16), uiText('复制分享链接'));
  const exportBtn = h('button', { class: 'btn', type: 'button', title: uiText('导出当前筛选的脱敏 CSV（服务端公式注入转义；不含凭证/越权字段）'),
    onclick: exportCsv }, icon('hd-download', 16), uiText('导出 CSV'));
  // REQ-2026-1769 additive：嵌入模式（观测页签）省去面包屑/标题/返回，仅保留分享/导出动作行；
  // 分享链接仍为原批次对比 canonical URL（旧 URL 继续直达，AC8/AC10）。缺省独立视图页头逐字不变。
  if (embedOpts && embedOpts.skipHead) {
    wrap.append(h('div', { class: 'row', style: 'justify-content:flex-end;gap:8px;flex-wrap:wrap' }, shareBtn, exportBtn));
  } else {
    wrap.append(pageHead({
      crumb: [{ label: uiText('产线管理'), path: '/projects' }, { label: proj.name, path: '/projects/' + projectId }, { label: uiText('执行批次对比') }],
      actions: [
        h('button', { class: 'btn ghost', type: 'button', onclick: () => navigate('/dashboard') }, icon('back', 16), uiText('返回产线总览')),
        shareBtn, exportBtn,
      ],
    }));
  }

  /* ---------- 筛选栏 ---------- */
  const chipsHost = { a: h('div', { class: 'row', 'data-bc-chips': 'a', style: 'flex-wrap:wrap;gap:6px' }), b: h('div', { class: 'row', 'data-bc-chips': 'b', style: 'flex-wrap:wrap;gap:6px' }) };
  const codeInput = { a: null, b: null };
  const candidateList = h('datalist', { id: 'bc-code-candidates' });

  function paintChips(g) {
    const host = chipsHost[g];
    host.innerHTML = '';
    if (!sel[g].length) { host.append(h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('尚未选择需求编号'))); return; }
    sel[g].forEach(code => {
      const rm = h('button', { class: 'icon-btn', type: 'button', title: uiText("移除 {0}", code), 'aria-label': uiText("移除编号 {0}", code),
        style: 'width:20px;height:20px', onclick: () => { sel[g] = sel[g].filter(c => c !== code); paintChips(g); } }, icon('hd-close', 12));
      const chipKids = [h('span', { class: 'mono' }, code)];
      /* E06（AC3）：跨版本需求手选纳入时显式标注「混合组」（琥珀小徽标，胶囊范式同源 CSS 变量） */
      if (mixCodes.has(code)) {
        const mb = badge(uiText('混合组'), 'amber');
        mb.style.fontSize = '10px';
        mb.style.padding = '0 5px';
        mb.title = uiText('该需求跨版本（配置快照 version_mix 或多版本执行），默认归混合组');
        chipKids.push(mb);
      }
      chipKids.push(rm);
      host.append(h('span', { class: 'bdg t-' + (g === 'a' ? 'blue' : 'purple'), style: 'gap:4px;padding-right:4px' }, ...chipKids));
    });
  }

  /** 添加编号：支持逗号/中文逗号/空白分隔批量粘贴；组内自动去重不报错（验收 2），去重时轻提示。
      E06（AC2/AC5）：超出每组上限时显式提示且整批不纳入——绝不静默截断。 */
  function addCodes(g, raw) {
    const parts = String(raw || '').split(/[,，;；\s]+/).map(s => s.trim()).filter(Boolean);
    if (!parts.length) return;
    const before = sel[g].length;
    const merged = bcDedupe(sel[g].concat(parts));
    if (merged.length > BC_GROUP_LIMIT) {
      toast(uiText("{0} 组添加后将达 {1} 个编号，超出上限 {2}，本次未纳入（未自动截断），请减少编号", (g === 'a' ? 'A' : 'B'), merged.length, BC_GROUP_LIMIT), 'red');
      return;
    }
    const dupN = before + parts.length - merged.length;
    sel[g] = merged;
    paintChips(g);
    if (dupN > 0) toast(uiText("已自动去重 {0} 个重复编号", dupN), 'amber');
  }

  function groupRow(g) {
    const input = h('input', { class: 'ti', type: 'text', list: 'bc-code-candidates',
      placeholder: uiText('需求编号，多个用逗号分隔'),
      'aria-label': uiText("{0} 组需求编号输入", (g === 'a' ? 'A' : 'B')),
      style: 'flex:1 1 200px;min-width:0;width:auto',
      onkeydown: e => { if (e.key === 'Enter') { e.preventDefault(); addCodes(g, input.value); input.value = ''; } },
      onchange: () => { if (input.value.trim()) { addCodes(g, input.value); input.value = ''; } } });
    codeInput[g] = input;
    return h('div', { class: 'row', style: 'align-items:flex-start;flex-wrap:wrap' },
      h('span', { class: 'bdg t-' + (g === 'a' ? 'blue' : 'purple'), style: 'flex:none;margin-top:6px' }, uiText("{0} 组", (g === 'a' ? 'A' : 'B'))),
      h('div', { class: 'compare-inputs' },
        chipsHost[g],
        h('div', { class: 'row compare-entry' }, input,
          h('button', { class: 'btn sm', type: 'button', onclick: () => { addCodes(g, input.value); input.value = ''; input.focus(); } }, uiText('添加')),
          /* E06（AC2/AC3）：从需求列表按编号选样——同团队不同版本 / 跨团队分组 + 去重预览 */
          h('button', { class: 'btn sm', type: 'button', 'data-bc-picker': g,
            title: uiText('从需求列表按需求编号选样（支持同团队不同版本 / 跨团队对比选择，带入前去重预览）'),
            onclick: () => openPicker(g) }, uiText('选样')))));
  }

  /* 团队下拉：requirement-teams 既有 API（SnapshotHub 同键复用需求列表页缓存）；
     URL 还原的团队名不在选项内时补占位选项（不丢筛选） */
  const teamSelect = h('select', { class: 'ti', style: 'width:auto;min-width:160px', 'aria-label': uiText('执行团队筛选'),
    onchange: () => { sel.team = teamSelect.value; } });
  function rebuildTeamOptions() {
    teamSelect.innerHTML = '';
    const names = teamOptions.slice();
    if (sel.team && !names.includes(sel.team)) names.unshift(sel.team);
    teamSelect.append(h('option', { value: '' }, uiText('不限团队')));
    names.forEach(n => teamSelect.append(h('option', { value: n }, n)));
    teamSelect.value = sel.team;
  }
  rebuildTeamOptions();

  /* 时段：预设 近7天/近30天/自定义（datetime-local 本地墙钟 → UTC 瞬间 ISO 传参；跨日边界由瞬间语义保证） */
  const sinceInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('时段起（含）'), style: 'width:auto',
    onchange: () => { sel.sinceCustom = sinceInput.value; } });
  const untilInput = h('input', { class: 'ti', type: 'datetime-local', 'aria-label': uiText('时段止（不含）'), style: 'width:auto',
    onchange: () => { sel.untilCustom = untilInput.value; } });
  const customWrap = h('div', { class: 'row', style: 'flex-wrap:wrap' },
    h('label', { class: 'filter-field' }, uiText('起（含）'), sinceInput), h('label', { class: 'filter-field' }, uiText('止（不含）'), untilInput));
  const presetSelect = h('select', { class: 'ti', style: 'width:auto;min-width:130px', 'aria-label': uiText('时段预设'),
    onchange: () => {
      sel.preset = presetSelect.value;
      customWrap.style.display = sel.preset === 'custom' ? '' : 'none';
    } },
    h('option', { value: 'all' }, uiText('全部时间')),
    h('option', { value: '7d' }, uiText('近 7 天')),
    h('option', { value: '30d' }, uiText('近 30 天')),
    h('option', { value: 'custom' }, uiText('自定义')));
  presetSelect.value = sel.preset;
  sinceInput.value = sel.sinceCustom;
  untilInput.value = sel.untilCustom;
  customWrap.style.display = sel.preset === 'custom' ? '' : 'none';

  const queryBtn = h('button', { class: 'btn primary', type: 'button', onclick: () => runQuery(currentBody()) },
    icon('search', 16), uiText('查询'));

  wrap.append(panel({
    title: uiText('筛选'),
    sub: uiText('每组最多 50 个需求，自动去重。按最近派发时间筛选，含开始时间，不含结束时间。'),
    body: [
      h('div', { class: 'stack', style: 'gap:12px' },
        groupRow('a'),
        groupRow('b'),
        h('div', { class: 'row compare-filters' },
          h('label', { class: 'filter-field' }, uiText('团队'), teamSelect),
          h('label', { class: 'filter-field' }, uiText('时段'), presetSelect), customWrap,
          queryBtn)),
    ],
  }));
  wrap.append(candidateList);

  /* ---------- 结果区（提示条 / 指标表 / 未完成桶 / 口径注记） ---------- */
  const resultsHost = h('div', { class: 'stack' });
  wrap.append(resultsHost);

  function paintEmpty() {
    resultsHost.innerHTML = '';
    resultsHost.append(emptyState(uiText('请先选择 A/B 组需求编号，再点击「查询」')));
  }

  function paintError(e) {
    resultsHost.innerHTML = '';
    const hint = e && e.status === 400 ? uiText('（请检查筛选参数）') : '';
    resultsHost.append(ErrorState({
      title: uiText("对比失败{0}", hint),
      detail: (e && e.message) || uiText('未知错误'),
      onRetry: () => runQuery(currentBody()),
    }));
  }

  /** 单侧指标值单元格：值 + 样本数括注 + 小样本琥珀徽标（旗标服务端判定，前端只渲染）。
      E06（AC1）：有效样本数逐项展示；比率类 numerator/denominator 口径以 title 可追溯。 */
  function valueCell(m, kind) {
    const cell = h('span', { class: 'row', style: 'gap:6px;flex-wrap:wrap' });
    const txt = bcValueText(m, kind);
    const valEl = h('b', { style: 'color:var(--ink);font-weight:600' }, txt);
    if (txt === '—') valEl.className = 'dim';
    if (kind === 'tokens' && m && m.value != null) valEl.title = String(Math.round(m.value));
    cell.append(valEl);
    if (m) {
      const n = Number(m.sampleCount) || 0;
      const sc = h('span', { class: 'dim', style: 'font-size:12px' }, '(' + n + ')');
      /* 分母口径可追溯：样本数 title + 比率类 numerator/denominator（服务端 DTO 回传） */
      let scTitle = uiText("有效样本数：{0}", n);
      if (m.numerator != null && m.denominator != null) {
        scTitle += uiText("；比率口径 = {0} / {1}（服务端计算，详见统计口径注记）", m.numerator, m.denominator);
      }
      sc.title = scTitle;
      cell.append(sc);
    }
    if (m && m.smallSample) {
      const sb = badge(uiText('小样本'), 'amber');
      sb.title = uiText('样本数低于阈值（服务端判定），解读需谨慎');
      cell.append(sb);
    }
    return cell;
  }

  function paintResults(res) {
    resultsHost.innerHTML = '';
    const ga = (res.groups && res.groups.a) || {}, gb = (res.groups && res.groups.b) || {};

    /* 过滤提示条：仅回传条数，不展示被过滤 code（防存在性泄露，验收 3） */
    const filteredN = (Number(ga.filteredCount) || 0) + (Number(gb.filteredCount) || 0);
    if (filteredN > 0) {
      resultsHost.append(h('div', { class: 'note', role: 'status',
        style: 'display:flex;align-items:center;gap:8px;color:var(--warning)' },
        icon('alert', 16),
        uiText("已过滤 {0} 条不可见或不存在的需求（按你的权限）", filteredN)));
    }

    /* E06（AC4）：四类对比情形可见提示（重叠/样本过少/模型不同/需求类型不同）——
       仅陈述事实与「谨慎解读」，不含因果/优劣结论；存在提示时抑制差值优劣着色与结论文案 */
    const warns = bcCollectWarnings(res, sel);
    const suppressVerdict = warns.length > 0;
    if (warns.length) {
      resultsHost.append(h('div', { class: 'note', role: 'status', 'data-bc-warnings': 'true',
        style: 'display:flex;flex-direction:column;gap:6px;color:var(--warning)' },
        ...warns.map(w => h('div', { class: 'row', style: 'gap:8px;align-items:flex-start', 'data-bc-warn-kind': w.kind },
          icon('alert', 16), h('span', null, w.text)))));
    }

    /* E06（AC3）：查询响应 items.versionMix 更新混合组编号集合，chips 显式标注 */
    [ga, gb].forEach(g => (Array.isArray(g.items) ? g.items : []).forEach(it => {
      if (it && it.versionMix === true && it.code) mixCodes.add(it.code);
    }));
    paintChips('a');
    paintChips('b');

    /* 指标对比表（既有八项行序冻结；差值 = B−A；方向感知着色。E06：五项角色指标追加于后，恒中性） */
    const thead = h('thead', null, h('tr', null,
      h('th', null, uiText('指标')), h('th', null, uiText('A 组值（样本数）')), h('th', null, uiText('B 组值（样本数）')),
      h('th', null, uiText('差值（B−A）')), h('th', { style: 'width:80px' }, uiText('下钻'))));
    const tbody = h('tbody');
    const metricRow = (def, roleMetric) => {
      const ma = (ga.metrics || {})[def.key], mb = (gb.metrics || {})[def.key];
      const diff = bcDiffRender(ma, mb, def.kind, { roleMetric, suppressVerdict });
      return h('tr', roleMetric ? { 'data-bc-role-metric': def.key } : null,
        h('td', { class: 'cell-main' }, def.label),
        h('td', null, valueCell(ma, def.kind)),
        h('td', null, valueCell(mb, def.kind)),
        h('td', null, h('b', { style: 'color:' + diff.color + ';font-weight:600', title: diff.title }, diff.text)),
        h('td', null, h('button', { class: 'btn sm', type: 'button', title: uiText('查看该指标的需求级明细（A/B 双栏）'),
          onclick: () => openMetricDrill(def, ga, gb) }, uiText('下钻'))));
    };
    BC_METRICS.forEach(def => tbody.append(metricRow(def, false)));
    /* 角色指标分隔行（E06 新增区段标识；既有八项行序不受影响） */
    tbody.append(h('tr', null, h('td', { colspan: '5', class: 'dim',
      style: 'font-size:12px;padding:6px 8px;background:var(--subtle-2)' },
      uiText('角色指标（E06 新增 · 不作优劣判定）'))));
    BC_ROLE_METRICS.forEach(def => tbody.append(metricRow(def, true)));
    resultsHost.append(panel({
      title: uiText('指标对比'),
      sub: uiText("缺失显「—」不记 0；小样本 = 样本数 < {0}（服务端判定）；角色指标（末五行）逐项列有效样本数，不作优劣判定", (res.smallSampleThreshold != null ? res.smallSampleThreshold : 5)),
      body: [h('table', { class: 'tbl' }, thead, tbody)],
    }));

    /* 未完成桶 + 已取消（单列成桶，不计完成侧均值/完成率分母，验收 5） */
    const bucketRows = [];
    [['a', uiText('A 组'), ga], ['b', uiText('B 组'), gb]].forEach(([g, label, grp]) => {
      const uf = grp.unfinished || {};
      const byStatus = uf.byStatus || {};
      const breakdown = BC_UNFINISHED_STATUSES
        .filter(s => Number(byStatus[s]) > 0)
        .map(s => formatReqStatus(s).label + ' ' + byStatus[s]).join(' · ');
      bucketRows.push(h('div', { class: 'between', style: 'padding:8px 0;border-bottom:1px solid var(--border)' },
        h('span', null, h('b', null, uiText("{0} 未完成 {1} 条", label, (Number(uf.count) || 0))),
          breakdown ? h('span', { class: 'hint' }, '（' + breakdown + '）') : null),
        Number(uf.count) > 0
          ? h('button', { class: 'btn sm', type: 'button', onclick: () => openBucketDrill(uiText("{0} 未完成需求", label), grp, BC_UNFINISHED_STATUSES) }, uiText('下钻'))
          : h('span', { class: 'dim' }, '—')));
    });
    bucketRows.push(h('div', { class: 'between', style: 'padding:8px 0' },
      h('span', null, h('b', null, uiText("已取消：A {0} 条 / B {1} 条", (Number(ga.cancelledCount) || 0), (Number(gb.cancelledCount) || 0))),
        h('span', { class: 'hint' }, uiText('（不计完成率分母）'))),
      h('span', { class: 'row' },
        Number(ga.cancelledCount) > 0 ? h('button', { class: 'btn sm', type: 'button', onclick: () => openBucketDrill(uiText('A 组已取消需求'), ga, ['cancelled']) }, uiText('A 下钻')) : null,
        Number(gb.cancelledCount) > 0 ? h('button', { class: 'btn sm', type: 'button', onclick: () => openBucketDrill(uiText('B 组已取消需求'), gb, ['cancelled']) }, uiText('B 下钻')) : null)));
    resultsHost.append(panel({ title: uiText('未完成与已取消'), sub: uiText('未完成需求单列成桶，不计入完成侧均值'), body: bucketRows }));

    /* 降级计数（诚实标注：快照不可用/用量缺失按需求级降级为 —） */
    const da = ga.degraded || {}, db = gb.degraded || {};
    if (Number(da.acFetchFailed) || Number(db.acFetchFailed) || Number(da.usageMissing) || Number(db.usageMissing)) {
      resultsHost.append(h('div', { class: 'hint' },
        uiText("数据降级：子任务快照不可用 A {0} 条 / B {1} 条；执行用量缺失 A {2} 条 / B {3} 条（对应指标已按需求级降级为「—」，明细内逐条标注）", (Number(da.acFetchFailed) || 0), (Number(db.acFetchFailed) || 0), (Number(da.usageMissing) || 0), (Number(db.usageMissing) || 0))));
    }

    /* 口径注记：服务端 notes 原样展示（冻结文案，前端不改写）+ 生成时刻 */
    const notes = Array.isArray(res.notes) ? res.notes : [];
    resultsHost.append(h('div', { class: 'note' },
      h('b', { style: 'display:block;margin-bottom:6px' }, uiText('统计口径')),
      h('ol', { style: 'margin:0;padding-left:18px;display:flex;flex-direction:column;gap:4px' },
        notes.map(n => h('li', { class: 'dim', style: 'font-size:12px;line-height:1.7' }, n))),
      h('div', { class: 'dim', style: 'font-size:12px;margin-top:8px' },
        uiText("生成时刻：{0}", (res.generatedAt ? uiText("{0}（本地时区）", fmtReqTime(res.generatedAt)) : '—')))));
  }

  /* ---------- 下钻 modal（复用 openEvidenceComparison 范式：width 1100 + 零新路由 + 零下钻请求） ---------- */

  /** 双栏明细（comparisonSide 同款 flex:1;min-width:0 + dim 组标签）；rows 为空 → 中文占位 */
  function drillSide(label, rows, valueOf) {
    const col = h('div', { style: 'flex:1;min-width:0' },
      h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, uiText("{0}（{1} 条）", label, rows.length)));
    if (!rows.length) {
      col.append(h('div', { class: 'dim', style: 'font-size:12.5px;padding:16px 0' }, uiText('该组无符合样本')));
      return col;
    }
    const list = h('div', { class: 'hd-detail-list', style: 'max-height:52vh;overflow:auto' });
    rows.forEach(it => {
      const degraded = it.acDegraded === true;
      const val = valueOf(it);
      const row = h('button', { class: 'hd-detail-row', type: 'button',
        title: uiText("进入需求详情：{0}（{1}）", it.title, it.code),
        style: degraded ? 'opacity:.6' : '',
        onclick: () => { m.close(); navigate(reqDetailPath({ id: it.code })); } },
        h('div', { class: 'grow' },
          h('b', { class: 'truncate', title: it.title }, it.title),
          h('span', { class: 'hint mono' }, it.code)),
        h('span', { class: 'hint mono', style: 'flex:none' }, val),
        StatusPill({ state: REQ_PILL_STATE[it.status] || 'pending', label: HDLocale.label(it.statusLabel) || formatReqStatus(it.status).label }),
        icon('chevRight', 15));
      list.append(row);
      if (degraded) list.append(h('div', { class: 'dim', style: 'font-size:11.5px;padding:0 6px 6px' }, uiText('快照不可用：子任务级指标已降级为「—」')));
    });
    col.append(list);
    return col;
  }

  /* m 在 drillSide 闭包内引用：先声明后赋值（modal 构建同步完成，行点击发生在赋值之后） */
  let m = null;

  /** 指标下钻：按指标筛选相关需求行（设计 §5.4 冻结口径），值列展示该需求的对应取值 */
  function openMetricDrill(def, ga, gb) {
    const itemsOf = grp => Array.isArray(grp.items) ? grp.items : [];
    let filter, valueOf, caption = '';
    if (def.key === 'completionRate') {
      filter = () => true;
      // 值列 = 该需求对完成率的贡献口径（状态徽标另行展示，避免重复信息）
      valueOf = it => it.status === 'done' ? uiText('计入完成')
        : it.status === 'cancelled' ? uiText('不计分母') : uiText('未完成');
      caption = uiText('样本 = 团队/时段过滤后的全部可见需求；完成率 = 完成 / (样本 − 已取消)。');
    } else if (def.key === 'firstStartWaitP50Ms' || def.key === 'firstStartWaitP95Ms') {
      filter = it => it.channel === 'team';
      valueOf = it => it.acDegraded ? '—' : bcFmtMs(it.firstStartWaitP50Ms);
      caption = uiText('需求级值为该需求子任务等待样本 P50；组级 P50/P95 由服务端跨需求合并样本池计算。仅团队执行有子任务样本。');
    } else if (def.key === 'startTimeoutRate') {
      filter = it => it.channel === 'team';
      valueOf = it => it.acDegraded ? '—'
        : (it.subtaskTotal != null ? (it.startTimeoutSubtaskCount != null ? it.startTimeoutSubtaskCount : '—') + ' / ' + it.subtaskTotal : '—');
      caption = uiText('需求级值 = 启动超时子任务数 / 快照子任务总数（含已取消子任务）。');
    } else if (def.key === 'reassignRate') {
      filter = it => Number(it.execCount) >= 1;
      valueOf = it => uiText("{0} 次执行{1}", it.execCount, (it.reassigned ? uiText(' · 改派') : ''));
      caption = uiText('改派 = 需求被再次派发（执行历史 ≥2 行，含重试与换团队/通道）。');
    } else if (def.key === 'deliveryDurationP50Ms') {
      filter = it => it.status === 'done';
      valueOf = it => bcFmtMs(it.deliveryDurationMs);
      caption = uiText('仅完成需求参与；时长 = 首次派发 → 完成全程（含重试等待）。');
    } else if (def.key === 'tokensPerCompleted') {
      filter = it => it.status === 'done';
      valueOf = it => it.tokenTotal != null ? bcFmtTokens(it.tokenTotal) : uiText('—（用量缺失）');
      caption = uiText('仅完成需求参与；用量缺失剔除不计零。');
    } else if (def.key === 'subTaskCountAvg') {
      filter = it => it.subTaskCount != null;
      valueOf = it => String(it.subTaskCount);
      caption = uiText('子任务数为复杂度代理，不着优劣色；单兵执行结构恒 0。');
    } else if (def.key === 'tlCallsPerReq') {
      /* E06 角色指标下钻：样本 = 有该指标有效证据的需求；口径以服务端统计口径注记为准 */
      filter = it => it.tlCalls != null;
      valueOf = it => uiText("{0} 次", it.tlCalls);
      caption = uiText('样本 = 有 TL 调用数有效证据的需求；缺失显「—」不计零；口径以服务端统计口径注记为准。');
    } else if (def.key === 'tlTechExecRate') {
      filter = it => it.tlActionTotal != null && Number(it.tlActionTotal) > 0;
      valueOf = it => (it.tlTechExecCount != null ? it.tlTechExecCount : '—') + ' / ' + it.tlActionTotal;
      caption = uiText('需求级值 = TL 技术执行行为数 / TL 行为总数；无行为证据的需求剔除；口径以服务端统计口径注记为准。');
    } else if (def.key === 'tokensPerReq') {
      filter = it => it.tokenTotal != null;
      valueOf = it => bcFmtTokens(it.tokenTotal);
      caption = uiText('样本 = 用量可求和的需求（不限完成态）；用量缺失剔除不计零；口径以服务端统计口径注记为准。');
    } else if (def.key === 'firstPassRate') {
      filter = it => it.firstPass != null;
      valueOf = it => it.firstPass ? uiText('首次通过') : uiText('发生返修');
      caption = uiText('样本 = 有首次通过判定证据的需求；无证据剔除；口径以服务端统计口径注记为准。');
    } else if (def.key === 'reworkCountAvg') {
      filter = it => it.reworkCount != null;
      valueOf = it => uiText("{0} 次", it.reworkCount);
      caption = uiText('样本 = 有返修次数有效证据的需求；口径以服务端统计口径注记为准。');
    } else {
      filter = () => false;
      valueOf = () => '—';
      caption = uiText('该指标暂无需求级明细口径。');
    }
    const rowsA = itemsOf(ga).filter(filter), rowsB = itemsOf(gb).filter(filter);
    m = modal({
      title: [icon('hd-compare', 16), uiText("指标下钻 · {0}", def.label)], width: 1100,
      body: [
        caption ? h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:10px' }, caption) : null,
        h('div', { style: 'display:flex;gap:12px' },
          drillSide(uiText('A 组'), rowsA, valueOf),
          drillSide(uiText('B 组'), rowsB, valueOf)),
      ],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, uiText('关闭'))],
    });
  }

  /** 未完成桶/已取消下钻：同范式列出对应 status 的 items */
  function openBucketDrill(title, grp, statuses) {
    const rows = (Array.isArray(grp.items) ? grp.items : []).filter(it => statuses.includes(it.status));
    m = modal({
      title: [icon('hd-compare', 16), title], width: 1100,
      body: [h('div', { style: 'display:flex;gap:12px' },
        drillSide(uiText('需求明细'), rows, it => it.sentAt ? fmtReqTime(it.sentAt) : uiText('未派发')))],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, uiText('关闭'))],
    });
  }

  /* ---------- 查询（一次性取数；竞态守卫；429/400 中文 detail 透传） ---------- */
  function runQuery(body) {
    if (!body.a.length && !body.b.length) { paintEmpty(); toast(uiText('请先选择 A/B 组需求编号'), 'amber'); return; }
    /* E06（AC5）：超选样上限——常驻可见提示 + toast，明确「未自动截断」；编号原样保留不静默丢弃 */
    if (body.a.length > BC_GROUP_LIMIT || body.b.length > BC_GROUP_LIMIT) {
      resultsHost.replaceChildren();
      resultsHost.append(h('div', { class: 'note', role: 'alert', 'data-bc-limit': 'true',
        style: 'display:flex;align-items:flex-start;gap:8px;color:var(--failed-fg)' },
        icon('alert', 16),
        h('span', null, uiText("A 组 {0} 个 / B 组 {1} 个需求编号，超出每组上限 {2} 个。请减少编号后重试；系统未自动截断，已选编号全部保留。", body.a.length, body.b.length, BC_GROUP_LIMIT))));
      toast(uiText("每组最多 {0} 个需求编号，请减少后重试（未自动截断）", BC_GROUP_LIMIT), 'red');
      return;
    }
    if (body.since && body.until && Date.parse(body.since) > Date.parse(body.until)) {
      toast(uiText('时段起不得晚于时段止'), 'red'); return;
    }
    const seq = ++querySeq;
    queryBtn.disabled = true;
    resultsHost.innerHTML = '';
    resultsHost.append(Loading(uiText('对比计算中…')));
    API.batchCompare(body).then(res => {
      if (seq !== querySeq || !wrap.isConnected) return;   // 旧响应/已离开视图：丢弃
      lastBody = body;
      syncUrl();
      paintResults(res);
    }).catch(e => {
      if (seq !== querySeq || !wrap.isConnected) return;
      paintError(e);
    }).finally(() => {
      if (seq === querySeq) queryBtn.disabled = false;
    });
  }

  /* ---------- CSV 导出（reqBlob 既有 Bearer blob 通道；服务端脱敏 + 公式注入转义） ---------- */
  async function exportCsv() {
    const body = currentBody();
    if (!body.a.length && !body.b.length) { toast(uiText('请先选择 A/B 组需求编号'), 'amber'); return; }
    exportBtn.disabled = true;
    try {
      const { blob, filename } = await API.batchCompareExport(body);
      const url = URL.createObjectURL(blob);
      const a = h('a', { href: url, download: filename || 'batch-compare.csv', style: 'display:none' });
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);   // 一次性撤销（views-team-templates 先例同款）
      toast(uiText('CSV 已导出（脱敏）'), 'green');
    } catch (e) {
      toast(uiText("导出失败：{0}", (e && e.message || e)), 'red');
    } finally {
      exportBtn.disabled = false;
    }
  }

  /* ---------- E06 选样弹窗（AC2/AC3）：按需求编号从需求列表选样带入 A/B 任一组 ----------
     - 数据源：需求列表（reqlist-full 快照同源）+ E01 团队配置快照（项目级只读端点，打开时一次性拉取）；
     - 三种分组模式：全部 / 同团队·不同版本（版本区段快捷带入）/ 跨团队（团队区段快捷带入）；
     - 跨版本需求（versionMix 或多版本组合）默认归「混合组」区段；手选纳入后 chips 显式标注「混合组」；
     - 带入前实时预览去重后数量（重复编号不重复计数）；超每组上限显式提示且不纳入，绝不静默截断；
     - 零新增定时器/零轮询；元数据加载失败不阻断选样（按「版本未知」分组，诚实降级）。 */
  function openPicker(initialTarget) {
    let target = initialTarget === 'b' ? 'b' : 'a';
    let mode = 'all';                 // all | version | team
    let filterTeam = '';              // version 模式必选团队（缺省取首个）
    let filterVersion = '';           // version 模式可选版本区段过滤
    let search = '';
    const pickerSel = new Set();      // 勾选编号（Set 天然去重）
    let metaByReq = new Map();        // requirementId → 快照数组（capturedAt 降序）
    let metaState = 'loading';        // loading | ok | error
    let metaErr = '';
    let listLoading = !reqCandidates.length;
    let pickerOpen = true;

    const metaOf = rq => bcReqMeta(rq, metaByReq.get(Number(rq.id)) || []);
    const bucketOf = rq => {
      const mt = metaOf(rq);
      if (mt.mix) return uiText('混合组');
      return mt.versionLabel || uiText('版本未知');
    };
    const teamOf = rq => metaOf(rq).teamName || uiText('团队未知');
    const upper = g => (g === 'a' ? 'A' : 'B');

    /* 带入（去重合并 + 上限显式校验 + 混合组标注）；成功返回 true */
    function applyBring(g, codes) {
      const list = bcDedupe(codes);
      if (!list.length) { toast(uiText('请先勾选需求编号'), 'amber'); return false; }
      const merged = bcDedupe(sel[g].concat(list));
      if (merged.length > BC_GROUP_LIMIT) {
        toast(uiText("{0} 组带入后将达 {1} 个编号，超出上限 {2}，本次未纳入（未自动截断），请减少选择", upper(g), merged.length, BC_GROUP_LIMIT), 'red');
        return false;
      }
      const added = merged.length - sel[g].length;
      const dup = list.length - added;
      let mixN = 0;
      list.forEach(c => {
        const rq = reqCandidates.find(r => r.code === c);
        const mt = rq ? metaOf(rq) : null;
        if (mt && mt.mix) { mixCodes.add(c); mixN++; }
      });
      sel[g] = merged;
      paintChips(g);
      toast(uiText("已带入 {0} 组：新增 {1} 个编号{2}{3}", upper(g), added, (dup > 0 ? uiText("，去重 {0} 个", dup) : ''), (mixN > 0 ? uiText("；其中 {0} 个跨版本需求已标注「混合组」", mixN) : '')), 'green');
      return true;
    }

    /* ----- 控件 ----- */
    const targetRow = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap', role: 'group', 'aria-label': uiText('带入目标组') });
    const modeRow = h('div', { class: 'row', style: 'gap:6px;flex-wrap:wrap', role: 'group', 'aria-label': uiText('分组模式') });
    const teamSelectP = h('select', { class: 'ti', style: 'width:auto;min-width:150px', 'aria-label': uiText('选样团队过滤'),
      onchange: () => { filterTeam = teamSelectP.value; filterVersion = ''; renderList(); } });
    const versionSelectP = h('select', { class: 'ti', style: 'width:auto;min-width:150px', 'aria-label': uiText('选样版本过滤'),
      onchange: () => { filterVersion = versionSelectP.value; renderList(); } });
    const searchInput = h('input', { class: 'ti', type: 'text', placeholder: uiText('搜索编号 / 标题'),
      'aria-label': uiText('搜索需求编号或标题'), style: 'flex:1;min-width:160px;width:auto',
      oninput: () => { search = searchInput.value.trim().toLowerCase(); renderList(); } });
    const filterRow = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap' }, teamSelectP, versionSelectP, searchInput);
    const metaHint = h('div', { class: 'hint', style: 'font-size:12px' });
    const listHost = h('div', { style: 'max-height:46vh;overflow:auto;border:1px solid var(--border);border-radius:8px' });
    const previewRow = h('div', { class: 'row', style: 'gap:8px;flex-wrap:wrap;font-size:12.5px', 'data-bc-preview': 'true' });
    const confirmBtn = h('button', { class: 'btn primary', type: 'button' });
    const cancelBtn = h('button', { class: 'btn', type: 'button' }, uiText('取消'));

    function paintCapsules() {
      targetRow.replaceChildren(h('span', { class: 'hint', style: 'flex:none' }, uiText('带入目标')));
      ['a', 'b'].forEach(g => {
        const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(target === g),
          'data-bc-target': g, style: bcCapsuleStyle(target === g),
          onclick: () => { target = g; paintCapsules(); renderList(); updatePreview(); } }, uiText("{0} 组", upper(g)));
        targetRow.append(b);
      });
      modeRow.replaceChildren(h('span', { class: 'hint', style: 'flex:none' }, uiText('分组')));
      [['all', uiText('全部')], ['version', uiText('同团队 · 不同版本')], ['team', uiText('跨团队')]].forEach(([k, label]) => {
        const b = h('button', { type: 'button', role: 'radio', 'aria-checked': String(mode === k),
          'data-bc-mode': k, style: bcCapsuleStyle(mode === k),
          onclick: () => { mode = k; paintCapsules(); syncFilterControls(); renderList(); } }, label);
        modeRow.append(b);
      });
      confirmBtn.replaceChildren(uiText("带入 {0} 组", upper(target)));
    }

    function syncFilterControls() {
      /* 团队下拉：候选元数据团队集合；version 模式必选（缺省首个）；team 模式隐藏 */
      const teams = Array.from(new Set(reqCandidates.map(rq => metaOf(rq).teamName).filter(Boolean))).sort();
      teamSelectP.replaceChildren();
      if (mode === 'version') {
        if (!filterTeam || !teams.includes(filterTeam)) filterTeam = teams[0] || '';
        teams.forEach(t => teamSelectP.append(h('option', { value: t }, t)));
        if (!teams.length) teamSelectP.append(h('option', { value: '' }, uiText('无团队元数据')));
        teamSelectP.value = filterTeam;
        teamSelectP.style.display = '';
      } else if (mode === 'all') {
        teamSelectP.append(h('option', { value: '' }, uiText('不限团队')));
        teams.forEach(t => teamSelectP.append(h('option', { value: t }, t)));
        teamSelectP.value = filterTeam;
        teamSelectP.style.display = '';
      } else {
        teamSelectP.style.display = 'none';
      }
      /* 版本下拉：仅 version 模式，区段 = 版本标签 / 混合组 / 版本未知 */
      versionSelectP.replaceChildren();
      if (mode === 'version') {
        const buckets = Array.from(new Set(reqCandidates.filter(rq => teamOf(rq) === filterTeam).map(bucketOf))).sort();
        versionSelectP.append(h('option', { value: '' }, uiText('全部版本')));
        buckets.forEach(v => versionSelectP.append(h('option', { value: v }, v)));
        versionSelectP.value = filterVersion;
        versionSelectP.style.display = '';
      } else {
        versionSelectP.style.display = 'none';
      }
    }

    function filteredCandidates() {
      return reqCandidates.filter(rq => {
        if (search && !(String(rq.code || '').toLowerCase().includes(search) || String(rq.title || '').toLowerCase().includes(search))) return false;
        if (mode === 'version') {
          if (teamOf(rq) !== filterTeam) return false;
          if (filterVersion && bucketOf(rq) !== filterVersion) return false;
        } else if (mode === 'all' && filterTeam) {
          if (metaOf(rq).teamName !== filterTeam) return false;
        }
        return true;
      });
    }

    /* 需求行：勾选 + 编号 + 标题 + 状态 + 团队/版本徽标（混合组显式标注） */
    function reqRow(rq) {
      const mt = metaOf(rq);
      const cb = h('input', { type: 'checkbox', 'aria-label': uiText("选择 {0}", rq.code),
        style: 'flex:none;width:15px;height:15px;cursor:pointer',
        onchange: () => { if (cb.checked) pickerSel.add(rq.code); else pickerSel.delete(rq.code); updatePreview(); refreshSectionCounts(); } });
      cb.checked = pickerSel.has(rq.code);
      const verKids = [];
      if (mt.mix) {
        const vb = badge(uiText('混合组'), 'amber');
        vb.title = uiText('跨版本需求（配置快照 version_mix 或多版本执行），默认归混合组');
        verKids.push(vb);
      } else if (mt.versionLabel) {
        const short = mt.versionLabel.length > 28 ? mt.versionLabel.slice(0, 28) + '…' : mt.versionLabel;
        const vb = badge(short, 'gray');
        vb.title = uiText("版本引用：{0}", mt.versionLabel);
        verKids.push(vb);
      } else {
        verKids.push(h('span', { class: 'dim', style: 'font-size:11.5px;flex:none' }, uiText('版本未知')));
      }
      return h('label', { class: 'row', 'data-bc-pick-row': rq.code,
        style: 'gap:8px;padding:6px 8px;border-bottom:1px solid var(--border);cursor:pointer;align-items:center;flex-wrap:wrap' },
        cb,
        h('b', { class: 'mono', style: 'flex:none;font-size:12.5px' }, rq.code),
        h('span', { class: 'truncate', style: 'flex:1;min-width:120px;font-size:12.5px', title: rq.title || '' }, rq.title || ''),
        StatusPill({ state: REQ_PILL_STATE[rq.status] || 'pending', label: formatReqStatus(rq.status).label }),
        h('span', { class: 'hint', style: 'flex:none;font-size:11.5px' }, mt.teamName || uiText('团队未知')),
        ...verKids);
    }

    /* 区段头：名称 + 数量 + 带入后新增预览 + 快捷带入（同团队不同版本 / 跨团队对比选择主路径） */
    function sectionHeader(name, codes) {
      const addedEl = h('span', { class: 'hint', 'data-bc-sec-added': name, style: 'font-size:11.5px' });
      const quick = h('button', { class: 'btn sm', type: 'button', title: uiText('将该区段全部编号带入当前目标组（去重预览，超限显式提示）'),
        onclick: () => { if (applyBring(target, codes)) { updatePreview(); refreshSectionCounts(); } } });
      const head = h('div', { class: 'between', style: 'padding:6px 8px;background:var(--subtle-2);border-bottom:1px solid var(--border);position:sticky;top:0' },
        h('b', { style: 'font-size:12.5px' }, uiText("{0}（{1} 条）", name, codes.length)),
        h('span', { class: 'row', style: 'gap:6px' }, addedEl, quick));
      head._codes = codes;
      return head;
    }

    function refreshSectionCounts() {
      listHost.querySelectorAll('[data-bc-sec-added]').forEach(el => {
        const head = el.closest('.between');
        const codes = (head && head._codes) || [];
        const merged = bcDedupe(sel[target].concat(codes));
        el.textContent = uiText("带入后新增 {0}", (merged.length - sel[target].length));
      });
      listHost.querySelectorAll('[data-bc-sec-quick]').forEach(b => { b.textContent = uiText("→{0} 组", upper(target)); });
    }

    function renderList() {
      listHost.replaceChildren();
      /* 元数据提示（诚实降级） */
      if (metaState === 'loading') metaHint.textContent = uiText('版本 / 团队元数据加载中…（E01 团队配置快照）');
      else if (metaState === 'error') metaHint.textContent = uiText("版本元数据加载失败：{0}（按「版本未知」分组，不影响选样）", metaErr);
      else metaHint.textContent = uiText('版本口径：E01 团队配置快照（version_mix / Skill 版本引用）；无快照 = 版本未知，不回退当前配置');
      if (listLoading) { listHost.append(h('div', { class: 'dim', style: 'padding:16px;font-size:12.5px' }, uiText('需求列表加载中…'))); return; }
      const rows = filteredCandidates();
      if (!rows.length) {
        listHost.append(h('div', { class: 'dim', style: 'padding:16px;font-size:12.5px' },
          reqCandidates.length ? uiText('当前过滤条件下无需求') : uiText('暂无需求候选（可直接在输入框手输编号）')));
        return;
      }
      if (mode === 'all') {
        rows.forEach(rq => listHost.append(reqRow(rq)));
      } else {
        const keyOf = mode === 'version' ? bucketOf : teamOf;
        const groups = new Map();
        rows.forEach(rq => { const k = keyOf(rq); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(rq); });
        let keys = Array.from(groups.keys()).sort();
        if (mode === 'version') {
          /* 混合组 / 版本未知 置后，版本标签升序 */
          keys = keys.filter(k => k !== uiText('混合组') && k !== uiText('版本未知'))
            .concat(keys.includes(uiText('混合组')) ? [uiText('混合组')] : []).concat(keys.includes(uiText('版本未知')) ? [uiText('版本未知')] : []);
        }
        keys.forEach(k => {
          const codes = groups.get(k).map(rq => rq.code);
          const head = sectionHeader(k, codes);
          head.querySelector('button').setAttribute('data-bc-sec-quick', k);
          listHost.append(head);
          groups.get(k).forEach(rq => listHost.append(reqRow(rq)));
        });
      }
      refreshSectionCounts();
    }

    function updatePreview() {
      const codes = Array.from(pickerSel);
      const merged = bcDedupe(sel[target].concat(codes));
      const added = merged.length - sel[target].length;
      const dup = codes.length - added;
      const over = merged.length > BC_GROUP_LIMIT;
      /* replaceChildren 为原生 DOM 方法不跳过 null（1770 同款纪律）——仅传入有效节点 */
      const kids = [h('span', { 'data-bc-preview-text': 'true' }, uiText("已勾选 {0} 个编号（去重后）；带入 {1} 组后共 {2} 个（新增 {3}，去重 {4}）", codes.length, upper(target), merged.length, added, dup))];
      if (over) kids.push(h('span', { style: 'color:var(--failed-fg)', 'data-bc-preview-over': 'true' },
        uiText("超出每组上限 {0}，请减少选择（不自动截断）", BC_GROUP_LIMIT)));
      previewRow.replaceChildren(...kids);
      confirmBtn.disabled = over || !codes.length;
    }

    confirmBtn.onclick = () => { if (applyBring(target, Array.from(pickerSel))) m.close(); };
    cancelBtn.onclick = () => m.close();

    const m = modal({
      title: [icon('hd-compare', 16), uiText('按需求编号选样（带入 A/B 组）')], width: 980,
      body: [h('div', { class: 'stack', style: 'gap:10px' },
        targetRow, modeRow, filterRow, metaHint, listHost, previewRow)],
      footer: [cancelBtn, confirmBtn],
      onClose: () => { pickerOpen = false; },
    });

    paintCapsules();
    syncFilterControls();
    renderList();
    updatePreview();

    /* 需求候选为空时补拉一次（与视图 datalist 同键共享 SnapshotHub 缓存） */
    if (listLoading) {
      SnapshotHub.load(SnapshotHub.scopeKey(['reqlist-full', projectId]),
        () => API.listRequirements(projectId), { ttlMs: 10000 })
        .then(r => r.value).then(res => {
          if (!pickerOpen || !wrap.isConnected) return;
          reqCandidates = (res && res.items) || [];
          listLoading = false;
          syncFilterControls(); renderList();
        }).catch(() => { if (!pickerOpen) return; listLoading = false; renderList(); });
    }
    /* 版本/团队元数据：打开时一次性拉取（零轮询）；失败诚实降级不阻断选样 */
    API.listProjectTeamConfigSnapshots(projectId).then(res => {
      if (!pickerOpen || !wrap.isConnected) return;
      const byReq = new Map();
      ((res && res.items) || []).forEach(s => {
        if (!s || s.requirementId == null) return;
        const k = Number(s.requirementId);
        if (!byReq.has(k)) byReq.set(k, []);
        byReq.get(k).push(s);
      });
      byReq.forEach(arr => arr.sort((a, b) => String(b.capturedAt || '').localeCompare(String(a.capturedAt || ''))));
      metaByReq = byReq;
      metaState = 'ok';
      syncFilterControls(); renderList();
    }).catch(e => {
      if (!pickerOpen || !wrap.isConnected) return;
      metaState = 'error';
      metaErr = (e && e.message) || String(e);
      renderList();
    });
  }

  /* ---------- 选项数据（best-effort：失败不阻断手输编号/不限团队查询） ---------- */
  // 团队选项：与需求列表页同键共享 SnapshotHub 缓存（['req-teams', pid]）
  SnapshotHub.load(SnapshotHub.scopeKey(['req-teams', projectId]),
    () => API.listRequirementTeams(projectId), { ttlMs: 10000 })
    .then(r => r.value).then(res => {
      if (!wrap.isConnected) return;
      teamOptions = (res && res.teams) || [];
      rebuildTeamOptions();
    }).catch(e => {
      if (wrap.isConnected) toast(uiText("执行团队选项加载失败：{0}", (e && e.message || e)), 'red');
    });
  // 编号候选：当前项目需求列表（reqlist-full 同键共享首页/列表缓存）；仅辅助输入与选样弹窗，
  // 绝不用于预判 code 存在性/权限（可见性一律以服务端 filteredCount 为准）
  SnapshotHub.load(SnapshotHub.scopeKey(['reqlist-full', projectId]),
    () => API.listRequirements(projectId), { ttlMs: 10000 })
    .then(r => r.value).then(res => {
      if (!wrap.isConnected) return;
      reqCandidates = (res && res.items) || [];   // E06：选样弹窗同源候选
      candidateList.innerHTML = '';
      reqCandidates.forEach(rq => {
        candidateList.append(h('option', { value: rq.code }, rq.title || ''));
      });
    }).catch(() => { /* 候选加载失败静默：手输任意编号不受影响 */ });

  /* ---------- 挂载：还原 chips；分享链接带 a/b 时自动发起一次聚合（访问者会话） ---------- */
  paintChips('a');
  paintChips('b');
  if (sel.a.length || sel.b.length) runQuery(currentBody());
  else paintEmpty();

  // 原位刷新（顶栏/侧栏刷新入口）：保留筛选，按当前选择重新查询；未查询过则保持空态
  registerViewRefresh(wrap, () => { if (lastBody) runQuery(currentBody()); });
  return wrap;
};
