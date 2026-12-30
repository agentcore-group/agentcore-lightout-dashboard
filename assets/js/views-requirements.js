/* ============================================================
   视图：需求管理（自 views-overview.js 物理拆分，2026-12-17）
   包含：需求列表/看板分流、时间/徽章/计数等渲染辅助（跨域共享全局）。
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md（REQ-2026-1716，2026-12-24 拆出 8 个功能簇模块）
   供 views-req-kanban / views-queue / views-cicd / app.js 等消费。
   ============================================================ */

/* ==================== 需求管理 ==================== */

// REQ-2026-1568（设计 §2.4 U4）：执行团队筛选视图级状态提升——projectId -> team（''/缺省 = 全部团队）。
// 模块级 Map：段点击原位重建 / 重置 / 列表↔看板往返均读回同一选中态；不持久化（刷新即回「全部团队」）。
const reqTeamSel = new Map();

// 列表和看板共用工具栏顺序、团队选项与搜索区域，视图专有操作收在第二行。
function reqToolbar({ board, wrap, projectId, searchInput, copyBtn, switchView,
  team, onTeam, reset, options, expanded = false }) {
  const viewSeg = h('div', { class: 'seg', role: 'group', 'aria-label': uiText('需求视图切换') },
    ...[uiText('列表'), uiText('看板')].map((label, index) => {
      const active = Boolean(index) === board;
      return h('button', { type: 'button', class: active ? 'on' : '', 'aria-pressed': String(active),
        title: active ? uiText("{0}视图（当前）", label) : uiText("切换到{0}视图", label),
        onclick: active ? null : switchView }, label);
    }));
  const queueBtn = h('button', { class: 'btn', onclick: () => openQueueModal() }, icon('hd-queue', 16), uiText('需求队列'));
  const prefs = h('div', { class: 'req-options', id: 'req-options', hidden: !expanded }, ...options);
  const prefsBtn = h('button', { class: 'btn ghost req-options-btn', type: 'button', 'aria-controls': 'req-options',
    'aria-expanded': String(!prefs.hidden), onclick: () => {
      prefs.hidden = !prefs.hidden;
      prefsBtn.setAttribute('aria-expanded', String(!prefs.hidden));
    } }, icon('hd-filter', 16), uiText('视图选项'));
  const teamResetBtn = h('button', { class: 'btn ghost', title: uiText('重置全部筛选'), 'aria-label': uiText('重置全部筛选'),
    onclick: () => { team = teamSelect.value = ''; reset(); } }, uiText('重置'));
  const TEAM_FIXED_OPTS = [{ value: '', label: uiText('全部团队') }, { value: 'unassigned', label: uiText('未分配团队') }];
  const teamSelect = select({
    options: TEAM_FIXED_OPTS.slice(),
    value: team,
    onChange: value => {
      team = value;
      if (projectId) reqTeamSel.set(projectId, value);
      const personal = reqPersonalSel.get(projectId);
      if (personal?.key) personal.team = value;
      onTeam(value);
    },
  });
  teamSelect.setAttribute('aria-label', uiText('执行团队')); // select() 不消费 ariaLabel，构建后补（同 pageSizeSel 先例）
  // 选项组装：固定两项 + 服务端历史团队名；已选团队若不在其中先补占位项，保证选中态不丢
  function teamOptionsWith(names) {
    const opts = TEAM_FIXED_OPTS.concat((names || []).map(n => ({ value: n, label: n })));
    if (team && !opts.some(o => o.value === team)) opts.push({ value: team, label: team });
    return opts;
  }
  function rebuildTeamOptions(names) {
    teamSelect.innerHTML = '';
    teamOptionsWith(names).forEach(o => {
      const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; teamSelect.append(op);
    });
    teamSelect.value = team; // 兜底回显选中态
  }
  rebuildTeamOptions([]); // 首帧：固定两项 + 已选团队占位（同步，视图尚在构建）
  // 缓存命中时选项可能先于项目页挂载返回。只改本次构建私有的下拉框，不会污染切换后的视图。
  if (projectId) {
    // REQ-2026-1723 阶段一：团队选项经 SnapshotHub（同参并发合并+短 TTL；视图重建不重拉，
    // 团队写路径经 agent-teams 域缓存失效联动）
    SnapshotHub.load(SnapshotHub.scopeKey(['req-teams', projectId]),
      () => API.listRequirementTeams(projectId), { ttlMs: 10000 })
      .then(r => r.value).then(res => {
        rebuildTeamOptions((res && res.teams) || []);
      }).catch(e => {
        if (wrap.isConnected) toast(uiText("执行团队选项加载失败：{0}", (e && e.message || e)), 'red');
      });
  }
  const toolbar = h('div', { class: 'toolbar req-list-toolbar' + (board ? ' kanban-toolbar' : '') },
    viewSeg, queueBtn, prefsBtn,
    h('div', { class: 'req-team-choice row' }, teamSelect, teamResetBtn),
    h('div', { class: 'req-find row' },
      h('div', { class: 'resource-search' }, icon('hd-search', 16), searchInput), copyBtn));
  wrap.append(toolbar, prefs);
  return teamResetBtn;
}

/* REQ-2026-1503：需求列表唯一形态 = 项目详情「需求管理」TAB。
   需求所属项目的需求管理 TAB 路径；projectId 缺失回落当前项目，再缺失回落 /projects。
   定义于本文件供 app.js 等后加载脚本消费（index.html 加载序 views-overview 先于 app） */
function reqListPath(req) {
  const pid = Number(req && req.projectId) || (currentProject() || {}).id;
  if (!pid) return '/projects';
  // REQ-2026-1527（设计 §6.4）：按项目筛选记忆回带 ?filter=（白名单校验；all/缺失 → 不带 query）。
  // 返回链接带 ?filter= 属深链（不触发 fresh entry 重置），与「plain 入口恒全量」两语义并存互不冲突：
  // 在途筛选 → 详情 → 返回仍在途；经 plain 入口（记忆已重置 all）后再进详情返回则为全量。
  // 详情页返回按钮/面包屑/删除回落等既有调用点零改动即自动回带（函数签名不变）
  // REQ-2026-1682（P1）：个人视图选中态优先回带 ?view=<key>（个人视图期间不写筛选记忆，1527 语义完整保留）；
  // 末尾统一追加返回标记——存在新鲜返回态（同账号×项目、≤30 分钟）时拼 back=1（有 base 用 &，无 base 用 ?）；
  // 无个人态且无返回态时输出与改前逐字一致
  // 详情刷新后内存中的个人视图已丢失，优先从同账号、同项目的一次性返回态恢复。
  const back = readReturnState(pid);
  const view = back ? back.view : (reqPersonalSel.get(pid) || {}).key;
  let base;
  if (view === 'mine' || view === 'stalled' || /^c:c[a-z0-9]{5,16}$/.test(view)) {
    base = personalViewPath(pid, view);
  } else {
    const f = back && back.status ? normalizeReqFilter(back.status) : readReqFilterMemory(pid);
    base = reqFilterPath(pid, f);
  }
  if (back) base += (base.indexOf('?') >= 0 ? '&' : '?') + 'back=1';
  return base;
}

/** REQ-2026-1527（设计 §6.1/§6.3）：筛选深链规范路径——inflight/active/单状态 → ?filter=<key>；
    all 规范形 = 无 query（与 plain 全量入口同路径） */
function reqFilterPath(pid, key) {
  const base = '/projects/' + pid + '/requirements';
  return key && key !== 'all' ? base + '?filter=' + key : base;
}
/** REQ-2026-1527（设计 §6.3）：段点击原位同步 URL——history.replaceState 仅改地址栏，
    不触发 hashchange/render（TAB 内容宿主已由段点击原位重建）；history 不可用静默降级 */
function syncReqFilterUrl(pid, key) {
  if (!pid) return;
  try { history.replaceState(null, '', '#' + reqFilterPath(pid, key)); }
  catch (e) { /* 忽略：URL 同步失败不影响筛选与记忆 */ }
}

/** REQ-2026-1503：需求详情规范深链 /projects/:pid/requirements/:rid；
    projectId 缺失回落旧路径（由兼容路由解析 DTO 后规范化自愈） */
function reqDetailPath(req) {
  const pid = Number(req && req.projectId);
  return pid ? '/projects/' + pid + '/requirements/' + req.id : '/requirements/' + req.id;
}

/* 已入库需求（requirement 表）→ 视图同构数据；source 区分 local / yunxiao / jira（实例名，来自 Webhook 接入或历史同步） */
function mapLocalReq(r) {
  return {
    id: r.code, localId: r.id, title: r.title, status: r.status, priority: r.priority,
    owner: r.owner || '—', source: r.source || 'local',
    // REQ-2026-1556：负责人展示名透传（旧响应/缺字段防御回落 owner，与 lastExecTeamName 先例同款）；
    // 纯展示派生字段——owner 原值逐字不动（编辑预填/门禁继续消费原值）；三级兜底永不空 cell
    ownerDisplayName: r.ownerDisplayName || r.owner || '—',
    // REQ-2026-1442：保留完整 UTC ISO（不再截断为纯日期）；完成时间透传 completedAt（未完成为 null）
    createdAt: r.createdAt || null,
    completedAt: r.completedAt || null,
    repo: null, pipeline: null, project: r.projectName || null, projectId: r.projectId || null,
    desc: r.description || uiText('（暂无描述）'),
    accept: r.acceptance || '',
    // REQ-2026-1721（A，设计 §2.A.3/§2.A.6）：列表/看板瘦身标记 additive 透传（旧后端缺键防御回落 false）——
    // 编辑弹窗回落预填守卫（needsFullFetch）据此精确识别瘦身行；详情端点不返回该两键，自然回落 false
    descriptionSlimmed: r.descriptionSlimmed === true,
    acceptanceSlimmed: r.acceptanceSlimmed === true,
    // REQ-2026-1507：创建时想法原文透传（旧响应/缺字段防御回落 ''，历史需求占位由胶囊层处理）
    idea: r.idea || '',
    agentId: r.agentId || null, agentInstance: r.agentInstance || null,
    teamTaskId: r.teamTaskId || null, sentAt: r.sentAt || null,
    // REQ-2026-1508：最近一次执行任务标识透传（旧响应/缺字段防御回落活跃 teamTaskId，主路径不回退）；
    // 团队=完整 AgentTeams taskId，单兵='#'+agent_task.id；无执行历史=null（列表显「–」/TSV 显「—」）
    lastExecTaskId: r.lastExecTaskId || r.teamTaskId || null,
    lastExecChannel: r.lastExecChannel || (r.teamTaskId ? 'team' : null),
    // REQ-2026-1509：最近一次执行用量透传（旧响应/缺字段防御回落 null，与 lastExecTaskId 先例同款）；
    // 与 lastExecTaskId 同源 winning 执行行的 usage；无用量 → null（列表显「—」，不造数）
    lastExecUsage: Array.isArray(r.lastExecUsage) ? r.lastExecUsage : null,
    // REQ-2026-1548：执行归属透传（旧响应/缺字段防御回落 null，与 lastExecUsage 先例同款）——
    // lastExecTeamName/lastExecAgentName 与 lastExecTaskId 同 winner（团队执行团队名/单兵执行人名，
    // 名称缺失后端已归一 null，展示层按设计 §4.2 兜底）；非列表端点不返回新键，自然回落不报错
    lastExecTeamName: r.lastExecTeamName ?? null,
    lastExecAgentName: r.lastExecAgentName ?? null,
    // REQ-2026-1447：列表服务端聚合字段透传（旧响应/缺字段防御回落 none/null，设计 §1.3.3）
    taskStatus: r.taskStatus || 'none',
    taskStatusRaw: r.taskStatusRaw || null,
    reviewStatus: r.reviewStatus || 'none',
    // REQ-2026-1498：优先口径选中复盘 id 透传（旧响应/缺字段防御回落 null，设计 §3.2）
    reviewId: r.reviewId ?? null,
    // REQ-2026-1500：需求当前队列条目状态透传（REQ-2026-1501 起详情与列表端点均填充；
    // 旧响应/缺字段防御回落 null，与 taskStatus 先例同款）——
    // 列表「修改」与详情「编辑」入口经共享判定 reqEditLock 消费（pending/sent/failed 在队禁用）
    queueStatus: r.queueStatus ?? null,
    // REQ-2026-1548：当前队列行绑定团队透传（原样含 cancelled；旧响应/缺字段防御回落 null）——
    // 「执行」列 P1 排队未发送 / P4 sent 无执行历史口径消费（设计 §4.2），与 queueStatus 同源队列行
    queueTeamName: r.queueTeamName ?? null,
    // REQ-2026-1563（D3）：队列/最近执行工作空间透传（旧响应/缺字段防御回落 null，与 queueTeamName 先例同款）——
    // 仅列表/详情聚合端点填充；执行列 P1/P4 消费 queueWorkspaceId、P2 消费 lastExecWorkspaceId（与团队名同兜底链）；
    // 存量无 ws → null 仅显团队名，不造数（同名不猜纪律）
    queueWorkspaceId: r.queueWorkspaceId ?? null,
    lastExecWorkspaceId: r.lastExecWorkspaceId ?? null,
    // REQ-2026-1569（设计 §2.9.5/§3.3）：多轮执行字段透传（旧响应/缺字段防御回落，存量消费者零影响）——
    // executionMode 缺省 single；awaitingConfirm 严格 boolean；rounds 摘要仅详情端点填充（列表恒 []）
    executionMode: r.executionMode || 'single',
    awaitingConfirm: r.awaitingConfirm === true,
    awaitingConfirmSince: r.awaitingConfirmSince || null,
    rounds: Array.isArray(r.rounds) ? r.rounds : [],
    // REQ-2026-1570（①）：队列/最近执行 AC 实例透传（旧响应/缺字段防御回落 null，与 queueWorkspaceId 先例同款）——
    // 执行列 P1/P4 消费 queueAcInstance、P2 消费 lastExecAcInstance（与 ws 同兜底链）；
    // 存量无快照且未唯一命中/歧义 → null 仅显团队名，不造数
    queueAcInstance: r.queueAcInstance ?? null,
    lastExecAcInstance: r.lastExecAcInstance ?? null,
    externalId: r.externalId || null, url: null,
    events: [], tasks: [],
  };
}

/** 需求事件时间：MM-DD HH:mm（服务端返回 UTC ISO，本地时区展示） */
function fmtEvtTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

/** 需求创建/完成时间：YYYY-MM-DD HH:mm:ss（服务端返回 UTC ISO，本地时区展示）；无效/空值返回「—」 */
function fmtReqTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** REQ-2026-1486：列表「始 / 终」短格式 MM-DD HH:mm:ss（本地时区展示，服务端 UTC ISO 口径与 fmtReqTime 一致）；
    无效/空值返回「–」（U+2013，图1 口径）。不改 fmtReqTime——详情页/复盘报告/TSV 仍用全格式「—」兜底 */
function fmtReqTimeShort(iso) {
  if (!iso) return '–';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '–';
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds());
}

/** REQ-2026-1486 / REQ-2026-1658：耗时 = completedAt − sentAt 前端派生（不新增后端字段）：
    totalSec≥3600 显「H小时MM分SS秒」——H=floor(totalSec/3600) 不补零、不设上限（跨天仍显总小时数，不引入「天」），MM/SS 补零两位；
    <3600 保持「N分N秒」逐字不变（秒恒显示、不补零）；任一缺失/无效/负值（终早于始防御）显「–」（U+2013） */
function fmtReqDuration(sentAt, completedAt) {
  if (!sentAt || !completedAt) return '–';
  const start = new Date(sentAt).getTime();
  const end = new Date(completedAt).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return '–';
  const diffMs = end - start;
  if (diffMs < 0) return '–';
  const totalSec = Math.floor(diffMs / 1000);
  if (totalSec >= 3600) {
    const p = n => String(n).padStart(2, '0');
    return uiText("{0}小时{1}分{2}秒", Math.floor(totalSec / 3600), p(Math.floor(totalSec / 60) % 60), p(totalSec % 60));
  }
  return uiText("{0}分{1}秒", Math.floor(totalSec / 60), (totalSec % 60));
}

/** REQ-2026-1509：用量聚合——跨模型求和。total=Σ(totalTokens ?? inputTokens+outputTokens)；
 *  无任何有效数值 → null（前端显「—」，不造数）。cached 为 input 的缓存命中子集，仅拆分展示不另计总量。 */
function sumExecUsage(usage) {
  if (!Array.isArray(usage) || !usage.length) return null;
  let total = 0, input = 0, output = 0, cached = 0, any = false;
  for (const u of usage) {
    if (!u || typeof u !== 'object') continue;
    const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const it = num(u.inputTokens), ot = num(u.outputTokens);
    const tt = typeof u.totalTokens === 'number' && Number.isFinite(u.totalTokens) ? u.totalTokens : it + ot;
    if (typeof u.totalTokens === 'number' || typeof u.inputTokens === 'number' || typeof u.outputTokens === 'number') any = true;
    total += tt; input += it; output += ot; cached += num(u.cachedInputTokens);
  }
  return any ? { total, input, output, cached } : null;
}

/** REQ-2026-1486：始/终/耗时间列单行（前缀 + 值）；blue=true 时值用 var(--blue)（耗时行，图1 蓝色）；
    REQ-2026-1509：可选第四参 title（悬浮中文口径说明），非空时挂包裹 div；既有始/终/耗三调用逐字不变 */
function timeRow(prefix, value, blue, title) {
  return h('div', { style: 'display:flex;gap:6px;align-items:baseline;white-space:nowrap', title: title || null },
    h('span', { class: 'dim', style: 'flex:none;font-size:11.5px' }, prefix),
    h('span', { class: 'num', style: blue ? 'color:var(--blue)' : null }, value));
}

/** REQ-2026-1443：来源列文本口径——与 srcTag 徽标文本一致（系统名 + 实例后缀）；未知来源兜底原样值 */
function srcLabel(key) {
  const kind = srcKindOf(key);
  const m = SRC_META[kind];
  if (!m) return key || '—';
  return m.name + (key !== kind ? ' · ' + key : '');
}

/** REQ-2026-1563（D1）：workspaceId 掩码显示（ws- 前缀 + 首 4 位…末 3 位，与设计文档脱敏约定一致）——
    自 openCreateReq 弹窗闭包提升为文件顶层全局（实现逐字不变），执行列/队列列/下发面板三处共用；
    views-queue.js 加载序在本文件之后（index.html :53 < :66），渲染期直接消费，零新增文件零加载序改动 */
function maskWsId(ws) {
  const s = String(ws || '');
  const body = s.startsWith('ws-') ? s.slice(3) : s;
  if (body.length <= 7) return s || uiText('未知');
  return (s.startsWith('ws-') ? 'ws-' : '') + body.slice(0, 4) + '…' + body.slice(-3);
}

/** REQ-2026-1548：「执行」列单元格与 TSV 第 9 字段共享口径（设计 §4.2，优先级自上而下短路）——
    P1 排队未发送（pending）= 入队绑定团队（即使有历史执行也按 P1，与 1547 队列弹框口径对齐）；
    P2 团队执行 = 实际执行团队名（与 lastExecTaskId 同 winner）；P3 单兵 = 「单兵 · 执行人名」（名缺仅显「单兵」）；
    P4 sent 但执行历史缺失 = 防御回落队列绑定团队（挂钩 best-effort 失败窗口，启动回填自愈，非造数）；
    P5 无执行历史且无在队 = 空（单元格「–」U+2013 / TSV「—」U+2014，沿用既有空值口径）。
    名称缺失统一兜底「团队（名称未知）」，永不空串、不造数；
    REQ-2026-1563（D5）：返回增 full（= 团队名 · 完整 ws，无 ws null）供单元格 title，text 含脱敏 ws 后缀（TSV 共享同口径）；
    REQ-2026-1570（④）：返回 additive 增 instance/name/ws 两行布局分解字段（单一事实源，单元格不得重复
    P1-P5 判定或按「 · 」切分 text）；P1/P4 instance=queueAcInstance、P2=lastExecAcInstance、P3/P5 恒 null
    （单兵不消费执行行快照，与 lastExecWorkspaceId 同纪律）；P1-P5 优先级/单兵展示/空值口径零改动，
    text/full/pending/empty 四既有字段组成与取值逐字不变（TSV 第 9 字段锁定）；单元格「排队」小字已删除（1570），
    TSV「（排队）」标记经 pending 保留。返回 { text, full, pending, empty, instance, name, ws } */
function execCellText(r) {
  const unknown = uiText('团队（名称未知）');
  // REQ-2026-1563（D1/D5）：ws 非空时行内追加「 · maskWsId(ws)」，full 承载完整 ws 供 title；
  // ws 后缀独立于名称兜底（名称未知但 ws 已知仍如实追加，不造数）；无 ws → text/full 与现状逐字一致
  const withWs = (name, ws) => ws ? name + ' · ' + maskWsId(ws) : name;
  const fullOf = (name, ws) => ws ? name + ' · ' + ws : null;
  if (r.queueStatus === 'pending') {
    const name = r.queueTeamName || unknown;
    // REQ-2026-1570（④，U1 裁决）：P1 显实例（队列行绑定快照/唯一命中回落，与 P4 同源）
    return { text: withWs(name, r.queueWorkspaceId), full: fullOf(name, r.queueWorkspaceId), pending: true, empty: false,
      instance: r.queueAcInstance ?? null, name, ws: r.queueWorkspaceId ?? null };
  }
  if (r.lastExecChannel === 'team') {
    const name = r.lastExecTeamName || unknown;
    return { text: withWs(name, r.lastExecWorkspaceId), full: fullOf(name, r.lastExecWorkspaceId), pending: false, empty: false,
      instance: r.lastExecAcInstance ?? null, name, ws: r.lastExecWorkspaceId ?? null };
  }
  if (r.lastExecChannel === 'solo') {
    // REQ-2026-1570（④）：单兵 name 为第一行载体（= text 逐字不变）；instance/ws 恒 null 无第二行
    const name = r.lastExecAgentName ? uiText("单兵 · {0}", r.lastExecAgentName) : uiText('单兵');
    return { text: name, full: null, pending: false, empty: false, instance: null, name, ws: null };
  }
  if (r.queueStatus === 'sent' && r.lastExecChannel == null) {
    const name = r.queueTeamName || unknown;
    return { text: withWs(name, r.queueWorkspaceId), full: fullOf(name, r.queueWorkspaceId), pending: false, empty: false,
      instance: r.queueAcInstance ?? null, name, ws: r.queueWorkspaceId ?? null };
  }
  return { text: '–', full: null, pending: false, empty: true, instance: null, name: null, ws: null };
}

/** REQ-2026-1443：当前页需求信息 → 带表头 TSV（8 字段锁定，见设计 §2.4；
    REQ-2026-1548 末尾追加第 9 字段「执行」，既有 8 字段顺序语义逐字不变，见 1548 设计 §4.4）；
    行序 = pageItems 显示序；字段内制表符/换行替换为空格，保证一行一条记录 */
function reqPageTsv(items) {
  const clean = v => String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ');
  const lines = [[uiText('需求编号'), uiText('标题'), uiText('Agent任务编号'), uiText('状态'), uiText('优先级'), uiText('负责人'), uiText('来源'), uiText('开始时间'), uiText('执行')].join('\t')];
  items.forEach(r => lines.push([
    r.id,                              // 需求编号（requirement.code）
    r.title,                           // 标题
    r.lastExecTaskId || '—',           // Agent任务编号：最近一次执行任务标识（团队完整编号/单兵'#N'）；无执行历史「—」（与表格显示一致，REQ-2026-1508）
    formatReqStatus(r.status).label,   // 状态中文标签（与状态徽标文本一致）
    r.priority,                        // 优先级 P0/P1/P2（与 priTag 文本一致）
    r.ownerDisplayName,                // 负责人（REQ-2026-1556：姓名优先、原值兜底，与列表 cell 同口径；mapLocalReq 已兜底「—」）
    srcLabel(r.source),                // 来源（与 srcTag 显示文本同口径）
    fmtReqTime(r.sentAt),              // 开始时间 YYYY-MM-DD HH:mm:ss 本地时区（与表格一致；未下发显「—」，REQ-2026-1474）
    // REQ-2026-1548：第 9 字段「执行」——与单元格同口径（execCellText）；排队追加「（排队）」，
    // 无执行历史「—」（U+2014，TSV 既有空值口径同款）；既有 8 字段顺序语义不变
    (() => { const ex = execCellText(r); return ex.empty ? '—' : ex.pending ? uiText("{0}（排队）", ex.text) : ex.text; })(),
  ].map(clean).join('\t')));
  return lines.join('\n');
}

// REQ-2026-1740：委托 data.js reqStatusMeta（活键→legacy→raw key 回落；stray online 仍优雅渲染「已上线」）
function formatReqStatus(s) {
  return reqStatusMeta(s);
}

/* ===== REQ-2026-1447：状态列任务/复盘双小徽标（设计 §1.3.1 / §2.3） ===== */

/** 小徽标：复用 .bdg t-<tone> 色调类，内联压缩尺寸（标准 bdg 21px/11.5px/0 8px → 18px/11px/0 6px）；
    extra 为附加属性（title/role/tabindex/onclick 等），style 追加合并。不改 ui.js / CSS */
function miniBadge(text, tone, extra) {
  const attrs = Object.assign({ class: 'bdg t-' + (tone || 'gray') }, extra || {});
  attrs.style = 'font-size:11px;height:18px;padding:0 6px' + (attrs.style ? ';' + attrs.style : '');
  return h('span', attrs, text);
}

/** 任务状态小徽标：不可点击，仅 title 提示（文案规则 = 设计 §2.3）；未知枚举兜底 gray。
    REQ-2026-1486：prefix 可选前缀（如「任务 」），拼在 label 前，默认 '' 行为不变 */
function taskMiniBadge(r, prefix) {
  const st = r.taskStatus || 'none';
  const m = TASK_BADGE_META[st] || { label: st, tone: 'gray' };
  let title;
  if (r.taskStatusRaw) title = uiText("团队任务：{0}", (TEAM_TASK_RAW_LABEL[r.taskStatusRaw] || r.taskStatusRaw));
  else if (st === 'queued') title = uiText('已入队，等待派发');
  else if (st === 'none') title = uiText('未下发Agent任务');
  // REQ-2026-1569（additive）：多轮待确认专属提示（管理入口在需求详情；既有分支逐字不变）
  // REQ-2026-1654（AC6）：提示指向恢复后的真实入口（与详情面板按钮逐字一致）；徽标 label/tone 不变
  else if (st === 'round_done') title = uiText('本轮已完成，等待人工确认：详情页可「确认需求完成」或「继续修改」');
  else title = uiText("最新任务：{0}", m.label);
  return miniBadge((prefix || '') + m.label, m.tone, { title });
}

/** 复盘小徽标：none 纯徽标不可点击；其余三态可点击。
    REQ-2026-1498（设计 §3.4）：点击默认打开优先口径（running>success>error）最新一次报告抽屉
    （reviewId 随列表聚合到达，零额外请求；live=false 不打扰），hideTrigger:true 原样透传
    （1447 语义：抽屉链路隐藏全部触发按钮）；缺 reviewId（旧缓存响应）防御回落历史抽屉现状。
    click + keydown 双 stopPropagation 隔离防触发行跳转（1443 v2 勘误口径：包裹 display:inline-flex，严禁 line-height:0）。
    REQ-2026-1486：prefix 可选前缀（如「复盘 」），拼在 label 前，默认 '' 行为与交互语义不变 */
function reviewMiniBadge(r, prefix) {
  const st = r.reviewStatus || 'none';
  const m = REVIEW_BADGE_META[st] || REVIEW_BADGE_META.none;
  if (st === 'none') return miniBadge((prefix || '') + m.label, m.tone);
  const open = () => (r.reviewId != null
    ? openReviewDrawer(r, r.reviewId, false, { hideTrigger: true })
    : openRequirementReviewHistory(r, { hideTrigger: true }));
  const el = miniBadge((prefix || '') + m.label, m.tone, {
    role: 'button', tabindex: '0', title: uiText('查看复盘报告'), style: 'cursor:pointer',
    'aria-label': uiText("查看 {0} 的复盘报告", r.id),
    onclick: open,
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); } },
  });
  // ICON-01（I063）：有报告才可点击的复盘入口补报告图形（none 态纯徽标不加图）
  el.prepend(icon('hd-report', 16));
  return h('span', { style: 'display:inline-flex',
    onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() }, el);
}

/* REQ-2026-1036：状态计数键全集（与后端 STATUS_LABEL 活键一致，含 cancelled；库内无该状态行时服务端补 0）
   REQ-2026-1740：online 并入 done，九键收敛八键（键序与后端 STATUS_LABEL 逐字镜像） */
const STATUS_COUNT_KEYS = ['review', 'sent', 'designing', 'done', 'dev', 'test', 'deploy', 'cancelled'];
function emptyStatusCounts() { const o = {}; STATUS_COUNT_KEYS.forEach(k => { o[k] = 0; }); return o; }
/** 八键求和 = statusCounts 所在口径真实总数（REQ-2026-1587：列表分页通道 team 存在=团队口径、
    缺省=项目全量；看板通道恒项目全量）。countSpan 已于 REQ-2026-1494 删除；1036 设计 §4.4.1 旧口径
    已由 REQ-2026-1587 修订（见该节修订注记） */
function sumStatusCounts(sc) { return STATUS_COUNT_KEYS.reduce((s, k) => s + (Number(sc[k]) || 0), 0); }
/** REQ-2026-1527（设计 §3.4/§6.3）：段计数统一口径——all=八键求和；
    inflight/active=data.js 镜像常量六键/三键对 statusCounts 求和（与 G3 counts.inflight/active 同一
    GROUP BY 源，数字必然一致）；单状态=八键直读。首帧构建与 updateCounts 原位更新共用，杜绝字面量各写一套 */
function segCount(key, sc) {
  if (key === 'all') return sumStatusCounts(sc);
  if (key === 'inflight') return INFLIGHT_STATUSES.reduce((s, k) => s + (Number(sc[k]) || 0), 0);
  if (key === 'active') return ACTIVE_STATUSES.reduce((s, k) => s + (Number(sc[k]) || 0), 0);
  return Number(sc[key]) || 0;
}

/* REQ-2026-1486：embedOpts 可选，传递计数徽标、视图和返回状态。
   工具栏渲染进 wrap 首部（八状态分段行正上方，需求管理 TAB 内）；
   自动探查胶囊与展开面板由宿主（projectDetail）落位标题行/标题行正下方，reqList 不消费。
   REQ-2026-1503：独立模式随 /requirements 路由移除，仅保留嵌入模式（签名收敛为 (filterStatus, embedOpts)） */
/* ============================================================
   REQ-2026-1743 P1-C：Views.reqList 交互子模块（模块级工厂）——
   选择集/表头三态/批量条/表格渲染/批量下发/复制选择 机制块自 reqList 提取；
   共享状态经 L（重赋值变量全路径 L.*），宿主函数经 L.* 装配（函数声明提升）；
   行为等价拆分（按机制边界，不按行数切块）。独立模块测试见
   tests/unit/req-2026-1743/p1c-fe-refactor.test.cjs。
   ============================================================ */
function reqListInteractParts(L) {
  function canPick(r) { return !!(r.localId && r.status === 'review'); }

  function pickDisabledReason(r) {
    if (!r.localId) return uiText('该需求尚未入库，无法发送');
    return uiText("仅「待评审」状态可勾选发送（当前：{0}）", formatReqStatus(r.status).label);
  }

  function pruneSelection() {
    const cacheComplete = L.localTotalValid && L.scopedReqs.length >= L.localTotal;
    const inCache = new Set(L.scopedReqs.map(r => r.localId));
    [...L.selected].forEach(id => {
      if (cacheComplete && !inCache.has(id)) { L.selected.delete(id); return; }
      const row = L.rowCache.get(id);
      if (row && !canPick(row)) L.selected.delete(id);
    });
  }

  function syncHeadCb() {
    if (!L.headCb) return;
    const n = L.visiblePickable.length;
    const sel = L.visiblePickable.filter(r => L.selected.has(r.localId)).length;
    L.headWasAll = n > 0 && sel === n;
    L.headWasPartial = sel > 0 && sel < n;
    L.headCb.disabled = L.batchSending || n === 0;
    L.headCb.checked = L.headWasAll;
    L.headCb.indeterminate = L.headWasPartial;
    L.headCb.title = n === 0 ? uiText('当前页无可勾选需求') : uiText('全选 / 取消全选当前页的可勾选需求');
  }

  function updateBatchBar() {
    if (!L.batchBar) return;
    L.batchCountSpan.textContent = uiText("已选 {0} 条", L.selected.size);
    L.batchBar.style.display = L.selected.size ? 'flex' : 'none';
    // REQ-2026-1623：同步「复制已选编号和标题」按钮——本页选中交集（L.pageItems 显示序 ∩ L.selected）为 0
    // （未勾选 / 已选行全在它页）或批量发送中禁用，title 按态说明原因（沿用 REQ-2026-1443 L.copyBtn 禁用+title 先例）；
    // 勾选/翻页/选择修剪/行删除/状态推进经既有 refreshCheckStates/drawRows → 本函数路径自然刷新
    if (L.batchCopyBtn) {
      const pageSelCount = L.pageItems.filter(r => L.selected.has(r.localId)).length;
      L.batchCopyBtn.disabled = L.batchSending || pageSelCount === 0;
      L.batchCopyBtn.title = L.batchSending ? uiText('批量发送中，暂不可复制')
        : pageSelCount > 0 ? uiText('复制本页已选需求的编号和标题（每条一行，按当前页显示顺序）')
        : L.selected.size ? uiText('已选需求均在其它页，当前页没有已选需求')
        : uiText('未勾选需求，无可复制内容');
    }
  }

  function refreshCheckStates() {
    L.rowCbs.forEach(({ cb, r }) => {
      cb.checked = L.selected.has(r.localId);
      cb.disabled = !canPick(r) || L.batchSending;
    });
    syncHeadCb();
    updateBatchBar();
  }

  function syncSendingDisabled() {
    L.seg.querySelectorAll('button').forEach(b => { b.disabled = L.batchSending; });
    L.searchInput.disabled = L.batchSending;
    L.renderPager();
  }

  function drawRows() {
    // 表格只读分页结果。即使后台全量缓存成功，也不能把分页失败渲染成零条。
    if (L.pageError) {
      L.copyBtn.disabled = true;
      L.copyBtn.title = uiText('列表加载失败，暂时无法复制');
      L.tbodyHost.replaceChildren(h('div', { class: 'empty', role: 'alert' },
        h('div', null, uiText("需求列表加载失败。{0}", L.pageError)),
        h('button', { class: 'btn', onclick: () => L.loadPage() }, uiText('重试'))));
      return;
    }
    // REQ-2026-1036（设计 §4.2）：状态/关键词过滤已下推服务端，直接渲染当前页 L.pageItems（删除原本地过滤）
    const rows = L.pageItems;
    // REQ-2026-1747（FE-2，design §7.2）：页载荷键（行展示字段 + 个人视图列/排序 + 权限 + 页码）未变 →
    // 跳过整表重建（数据未变不重绘，焦点/滚动天然保持；勾选态由 refreshCheckStates 独立原位同步）。
    // 首绘（L.lastRowsSig 未置）与载荷变化恒重建；筛选/页码/搜索/列配置变化经键变化触发重建。
    const rowsSig = JSON.stringify(rows) + '|' + JSON.stringify(L.pvState || null) + '|' + (L.canDevelop ? 1 : 0) + '|' + L.page;
    if (L.lastRowsSig === rowsSig && L.tbodyHost.childElementCount > 0) return;
    L.lastRowsSig = rowsSig;
    // 表头全选作用域 = 当前页可勾选行（设计 §4.5 锁定语义变化）；禁用行永远不被全选触碰
    L.visiblePickable = rows.filter(canPick);
    L.rowCbs = new Map();
    L.headCb = h('input', { type: 'checkbox', 'aria-label': uiText('全选当前页的可勾选需求'),
      style: 'width:15px;height:15px;margin:0;vertical-align:middle;accent-color:var(--cyan)' });
    syncHeadCb();
    L.headCb.addEventListener('change', () => {
      // 未全选 → 按当前页行序加入选择集；已全选/半选 → 仅移除当前页可勾选行（跨页选中不受影响）
      const select = !(L.headWasAll || L.headWasPartial);
      L.visiblePickable.forEach(r => { if (select) L.selected.add(r.localId); else L.selected.delete(r.localId); });
      refreshCheckStates();
    });
    L.tbodyHost.innerHTML = '';
    // ===== REQ-2026-1682（P6）start：排序头注入（6 列）+ 可见列同式过滤 =====
    // 无个人态且未操作排序/列配置时：pvKeep=全集、排序头无指示符（文本与改前一致），行渲染逐字不变
    const pvCols = (L.pvState && L.pvState.columns) || null;   // null = 全量 7 列
    const pvSort = (L.pvState && L.pvState.sort) || null;
    const pvKeep = visibleColIndices(pvCols, L.canDevelop);
    /** 表头点击：三态循环 无→升序→降序→无（§2.3）；L.page=1 + L.loadPage；会话态随视图保存持久化 */
    const pvSortClick = sortKey => {
      const cur = (L.pvState && L.pvState.sort) || null;
      const next = cur === sortKey + ':asc' ? sortKey + ':desc'
        : cur === sortKey + ':desc' ? null : sortKey + ':asc';
      L.pvState = L.pvState || { key: null, sort: null, columns: null };
      L.pvState.sort = next;
      if (L.projectId) reqPersonalSel.set(L.projectId, L.pvState);
      L.page = 1;
      L.loadPage();
    };
    const pvHead = (label, colKey) => buildSortHeader(label, REQ_SORT_COL_OF[colKey], pvSort, () => pvSortClick(REQ_SORT_COL_OF[colKey]));
    // 个人视图显式选择列时尊重原有配置。精简列表复用同一批勾选框、排序、复盘和操作节点。
    const brief = !pvCols && !L.fullTable;
    if (L.tableMode) {
      L.tableMode.hidden = !!pvCols;
      L.tableMode.setAttribute('aria-pressed', String(!!L.fullTable));
      L.tableMode.textContent = brief ? uiText('显示完整列') : uiText('显示精简列');
    }
    const briefCols = [
      ...(L.canDevelop ? [{ label: L.headCb, w: '36px', cls: 'req-col-pick' }] : []),
      { label: h('div', { class: 'row' }, pvHead(uiText('需求'), 'title'), pvHead(uiText('编号'), 'id')), cls: 'req-col-title' },
      { label: pvHead(uiText('负责人'), 'owner'), w: '10%', cls: 'req-col-owner' },
      { label: pvHead(uiText('状态'), 'status'), w: '12%', cls: 'req-col-status' },
      { label: uiText('执行'), w: '14%', cls: 'req-col-exec' },
      { label: pvHead(uiText('来源'), 'source'), w: '13%', cls: 'req-col-source' },
      { label: uiText('操作'), w: L.canDevelop ? '162px' : '62px', cls: 'req-col-actions' },
    ];

    // ===== REQ-2026-1682（P6）end =====
    L.tbodyHost.append(
      // REQ-2026-1486（设计 §2.1.1）：11 列重组为图1 八列——需求/Agent任务合并、优先级内嵌标题、负责人前移、
      // 状态三行前缀胶囊、始/终/耗一列三行；REQ-2026-1501 操作列 180→240px 后固定列合计 1006px
      // + 标题保底 232px，保底总宽 1238 → 1240px；
      // REQ-2026-1548：新增「执行」列 120px → 固定列合计 1126px + 标题保底 232px = 1358 → 保底宽 1360px；
      // REQ-2026-1570（设计 §1.6）：「执行」列 120→200px（两行布局：第一行团队名全文折行 + 第二行实例/脱敏 ws 小字）
      // → 固定列合计 1206px + 标题保底 232px = 1438 → 保底宽 1440px（向上取整 10 倍数，沿用 1486/1501/1548 先例）；
      // REQ-2026-1594：操作列 240→280px（按钮更名「发送需求队列」，6 汉字按钮实测 ≈119px，三按钮单行合计 ≈270px）
      // → 固定列合计 1246px + 标题保底 232px = 1478 → 保底宽 1480px（向上取整 10 倍数，沿用同一先例），
      // 窄屏仍由横向滚动容器承接（不压缩列），宽屏自适应拉伸
      // REQ-2026-1712：flush 面板内滚动容器补顶部圆角裁剪——表头 th 背景 var(--subtle) 原以直角
      // 溢出面板 16px 圆角；内弧半径 = --r-xl(16px) - 1px 边框 = 15px，与面板内缘精确对齐
      panel({ flush: true, body: [h('div', { class: 'req-table-scroll' }, h('div', { class: 'req-list-table' + (brief ? ' brief' : ' detailed') }, table({
        cols: brief ? briefCols : [
          // REQ-2026-1489：浏览者无批量下发能力，勾选列整列隐藏（设计 §5.4「勾选框一并隐藏」）
          ...(L.canDevelop ? [{ label: L.headCb, w: '36px', cls: 'req-col-pick' }] : []),
          // REQ-2026-1486：第 2 列「需求 / Agent任务」合并两行（220px = copyChip 188px + td padding 32px，沿用 1443 先例）
          // REQ-2026-1682（P6）：6 个可排序列注入排序头（文本 ▲/▼ 指示符，不新增图标）；勾选/执行/操作列不可排序
          { label: pvHead(uiText('需求 / Agent任务'), 'id'), w: '220px', cls: 'mono req-col-id' },
          { label: pvHead(uiText('负责人'), 'owner'), w: '90px', cls: 'req-col-owner' },
          { label: pvHead(uiText('标题'), 'title'), cls: 'req-col-title' },
          // 状态列 150px 沿用 1447：三行竖排前缀胶囊（最宽「复盘 复盘失败」≈89px ≤ 内容宽 118px）
          { label: pvHead(uiText('状态'), 'status'), w: '150px', cls: 'req-col-status' },
          { label: pvHead(uiText('来源'), 'source'), w: '110px', cls: 'req-col-source' },
          // REQ-2026-1548（设计 §4.1）：「执行」列置「来源」与「始 / 终 / 耗时间」之间；只读展示、全角色可见（不加 L.canDevelop 门禁）
          // REQ-2026-1570（设计 §1.6）：两行布局（第一行团队名全文折行 + 第二行实例/脱敏 ws 小字），
          // 列宽 120→200px = 内容宽 168px + td padding 32px（第二行典型「实例 <name> · 脱敏ws」@11px 可单行容纳，更长自然折行）
          { label: uiText('执行'), w: '200px', cls: 'req-col-exec' },
          // REQ-2026-1486：始/终/耗一列三行（短格式 14 字符 mono 12.5px + 前缀 ≈122px ≤ 内容宽 128px）
          { label: pvHead(uiText('执行时间与用量'), 'time'), w: '160px', cls: 'req-col-time' },
          // REQ-2026-1486：表头由空字符串改「操作」；REQ-2026-1501 新增「修改」后
          // REQ-2026-1594 复核：280px = 发送需求队列≈119px + gap6 + 修改≈69px + gap6 + 垃圾桶≈38px + td padding32 = 270px，
          // 向上取整 280px 留余量（按钮宽 = 文字 + icon16 + gap6 + padding20 + border2，.btn.sm @12.5px；设计 §1.2）
          { label: uiText('操作'), w: '280px', cls: 'req-col-actions' },
        // REQ-2026-1682（P6）：可见列同式过滤（cols 与 cells 共用 pvKeep 索引集，防错位；null=全量时全集保留）
        ].filter((c, i) => pvKeep.has(i)),
        rows,
        render: r => {
          // REQ-2026-1509：最近一次执行用量聚合取一次局部变量（时间列第四行消费，避免重复调用）
          const tokenSum = sumExecUsage(r.lastExecUsage);
          // 勾选单元格：click + Enter keydown 双隔离，勾选/取消不触发行点击跳转详情
          // REQ-2026-1489：浏览者不渲染勾选框（与表头勾选列整列隐藏对应）
          const pickCells = [];
          if (L.canDevelop) {
            const pickable = canPick(r);
            const cb = h('input', { type: 'checkbox',
              title: pickable ? uiText('勾选后可批量下发Agent') : pickDisabledReason(r),
              'aria-label': pickable ? uiText("勾选需求 {0}", r.id) : pickDisabledReason(r),
              style: 'width:15px;height:15px;margin:0;vertical-align:middle;accent-color:var(--cyan)' });
            cb.checked = L.selected.has(r.localId);
            cb.disabled = !pickable || L.batchSending;
            cb.addEventListener('change', () => {
              if (cb.checked) L.selected.add(r.localId); else L.selected.delete(r.localId);
              syncHeadCb();
              updateBatchBar();
            });
            if (r.localId) L.rowCbs.set(r.localId, { cb, r });
            pickCells.push(h('span', { style: 'display:inline-flex;line-height:0',
              onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() }, cb));
          }
          // REQ-2026-1682（P6）：完整 cells 构建后按 pvKeep 过滤（原 return 数组改为局部常量，内容逐字不动）
          const pvCells = [
            ...pickCells,
            // REQ-2026-1486（设计 §2.1.2）：需求 / Agent任务合并一列两行——第一行需求编号（单行不折行），
            // 第二行 copyChip 截断+复制最近一次执行任务编号（REQ-2026-1508：含单兵 '#N'），无执行历史显「–」（U+2013，图1 口径；TSV 导出仍用「—」）。
            // 隔离包裹防冒泡触发行跳转；v2 勘误（BUG-1443-01）：包裹严禁 line-height:0——会被 copyChip
            // 文本 span（overflow:hidden）继承致零高度行盒被裁剪、编号不可见
            h('div', { style: 'display:flex;flex-direction:column;gap:4px' },
              h('span', { class: 'cell-main mono', style: 'white-space:nowrap' }, r.id),
              h('span', { style: 'display:inline-flex',
                onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() },
                r.lastExecTaskId ? copyChip(r.lastExecTaskId) : brief ? null : h('span', { class: 'dim' }, '–'))),
            // REQ-2026-1486：负责人前移至标题之前；REQ-2026-1556：改显 ownerDisplayName（姓名优先、原值兜底，
            // mapLocalReq 三级兜底「—」；owner 原值字段不动，编辑/门禁不受影响）
            h('span', null, r.ownerDisplayName),
            // REQ-2026-1486（设计 §2.1.3）：优先级徽标内嵌标题文字前（flex:none 不缩不换行），
            // 标题保底 min-width:200px 防逐字竖排（1442 先例），长标题自然折行
            h('div', { style: 'display:flex;align-items:flex-start;gap:6px;min-width:200px' },
              h('span', { style: 'flex:none;display:inline-flex' }, priTag(r.priority)),
              h('span', { class: 'cell-main' }, r.title)),
            // REQ-2026-1486（设计 §2.2）：状态列三行竖排前缀胶囊，统一 miniBadge 尺寸——
            // 「需求 <状态>」「任务 <任务状态>」「复盘 <复盘状态>」；色调沿用既有 meta 映射，
            // 复盘胶囊点击/Enter/Space 打开历史复盘抽屉（交互语义不变）
            h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
              miniBadge(uiText("需求 {0}", formatReqStatus(r.status).label), formatReqStatus(r.status).tone),
              taskMiniBadge(r, uiText('任务 ')),
              reviewMiniBadge(r, uiText('复盘 '))),
            srcTag(r.source),
            // REQ-2026-1548（设计 §4.2）：「执行」列单元格——口径见 execCellText（P1 排队=入队绑定团队；
            // P2 团队=实际执行团队；P3 单兵=「单兵 · 执行人名」；P4 sent 无历史防御回落队列团队；
            // P5 无执行=「–」U+2013，沿用需求编号列空值口径）；只读展示无交互
            // REQ-2026-1570（④，设计 §1.6）：两行布局——第一行团队名全文可折行（去 max-width:88px/.truncate 单行省略），
            // 第二行小字「实例 <name> · 脱敏ws」：实例缺失仅显脱敏 ws，两者均缺无第二行（不造数，无「实例 —」占位）；
            // 「排队」灰色小字删除（pending 语义由状态列胶囊与 TSV「（排队）」承载，TSV 第 9 字段口径不变）；
            // title=full||text 悬浮完整 ws 保留（1563 D5，挂外层容器两行均可悬浮）；empty「–」分支逐字保留
            (() => {
              const ex = execCellText(r);
              if (ex.empty) return h('span', { class: 'dim' }, '–');
              // 第二行组成：实例+ws 均有「实例 <name> · maskWsId(ws)」；仅实例「实例 <name>」；仅 ws 脱敏值；均缺无第二行
              const sub = [ex.instance ? uiText("实例 {0}", ex.instance) : null, ex.ws ? maskWsId(ex.ws) : null]
                .filter(Boolean).join(' · ');
              return h('div', { style: 'display:flex;flex-direction:column;gap:2px', title: ex.full || ex.text },
                h('span', { style: 'white-space:normal;overflow-wrap:anywhere' }, ex.name),
                sub ? h('span', { class: 'dim', style: 'font-size:11px;white-space:normal;overflow-wrap:anywhere' }, sub) : null);
            })(),
            // REQ-2026-1486（设计 §2.3）：始/终/耗一列三行——始=sentAt、终=completedAt（口径不变，
            // REQ-2026-1474/1442），短格式 MM-DD HH:mm:ss；耗=终−始前端派生「N分N秒」蓝色，缺失/负值「–」
            h('div', { style: 'display:flex;flex-direction:column;gap:4px' },
              timeRow(uiText('始'), fmtReqTimeShort(r.sentAt)),
              timeRow(uiText('终'), r.completedAt ? fmtReqTimeShort(r.completedAt) : '–'),
              timeRow(uiText('耗'), fmtReqDuration(r.sentAt, r.completedAt), true),
              // REQ-2026-1509 展示 / REQ-2026-1546 口径：token 消耗第四行——最近一次执行 Σ totalTokens（与 lastExecTaskId 同源）；
              // 团队链路用量由收敛后延迟补采（xtrace SLS）填充，单兵链路 AG-UI RUN_FINISHED 采集，均尽力而为；
              // 无数据「—」（U+2014，对齐单兵 taskResultBlock tokens 占位口径）+ title 中文口径说明，不造数；
              // 既有始/终/耗三行逐字不变（「–」U+2013 口径保留）；八列定义/1240px 保底宽/TSV 8 字段锁定不变
              timeRow('tokens', tokenSum ? String(tokenSum.total) : '—', false,
                tokenSum
                  ? uiText('最近一次执行 token 消耗（输入+输出，含缓存命中部分）；非多次执行累计')
                  : uiText('暂无用量数据：该执行未采集到 token 用量（采集尽力而为，失败或超出日志可查窗口时不造数）；单兵执行无用量记录时同样显 —'))),
            // REQ-2026-1486（设计 §2.4）：操作列——待评审行=「发送需求队列」描边按钮+垃圾桶图标删除；
            // REQ-2026-1501（设计 §1.2）：发送与垃圾桶之间新增纯文字「修改」（btn sm ghost）——
            // 共享可编辑性判定 reqEditLock（data.js）：锁定行禁用 + title 悬浮中文原因（不隐藏）；
            // 点击复用 1500 openEditReqModal(r, null) 回落分支预填列表 DTO 映射值；下发/删除数据行为零改动
            // REQ-2026-1489（设计 §5.4）：发送/修改/删除属 developer 级，浏览者隐藏全部写按钮，操作列显「只读」
            h('span', { style: 'display:inline-flex;gap:6px;white-space:nowrap;align-items:center',
              onclick: e => e.stopPropagation(), onkeydown: e => e.stopPropagation() },
              L.canDevelop && (r.localId && r.status === 'review')
                ? h('button', { class: 'btn sm', 'aria-label': uiText("将 {0} 加入需求队列", r.id), onclick: e => { e.stopPropagation(); sendReqToAgent(r, e.currentTarget); } },
                  icon('hd-dispatch', 16), brief ? uiText('入队') : uiText('发送需求队列'))
                : null,
              L.canDevelop && r.localId
                ? (() => { const lk = reqEditLock(r); return h('span', {
                    // 锁定原因 title 同时挂包裹 span：.btn:disabled 为 pointer-events:none（style.css:163），
                    // 禁用按钮本体不接收 hover，原生 title 悬浮由承接命中的包裹层保证可发现（设计 §1.2 悬浮口径）
                    style: 'display:inline-flex', title: lk.editable ? null : lk.reason,
                  }, h('button', {
                    class: 'btn sm ghost', disabled: lk.editable ? null : true,
                    title: lk.editable ? uiText('修改需求字段') : lk.reason,
                    'aria-label': lk.editable ? uiText("修改需求 {0}", r.id) : lk.reason,
                    onclick: e => { e.stopPropagation(); if (lk.editable) openEditReqModal(r, null); },
                  }, icon('hd-edit', 16), brief ? null : uiText('修改'))); })()
                : null,
              L.canDevelop && r.localId
                ? h('button', { class: 'btn sm ghost danger', title: uiText("删除需求 {0}", r.id), 'aria-label': uiText("删除需求 {0}", r.id),
                    onclick: e => { e.stopPropagation(); deleteReq(r, () => L.afterRowDelete(r)); } }, icon('hd-trash', 16))
                : null,
              // 未入库行（无 localId，防御态）：仅占位符「–」，无按钮
              r.localId ? null : h('span', { class: 'dim', style: 'font-size:12px' }, '–'),
              !L.canDevelop && r.localId ? h('span', { style: 'font-size:12px;color:var(--ink2)' }, uiText('只读')) : null),
          ];
          // REQ-2026-1682（P6）：cells 与 cols 同式过滤（同一 pvKeep 索引集）；全量时逐字不变
          if (brief) {
            const [id, owner, title, , source, executor, , actions] = pvCells.slice(pickCells.length);
            const status = formatReqStatus(r.status);
            return [
              ...pickCells,
              h('div', { class: 'brief-main' }, title, id),
              owner,
              h('div', { class: 'brief-state' }, h('span', { class: 'brief-progress t-' + status.tone }, status.label),
                r.reviewStatus && r.reviewStatus !== 'none' ? reviewMiniBadge(r, '') : null),
              executor, source, actions,
            ];
          }
          return pvCells.filter((c, i) => pvKeep.has(i));
        },
        // REQ-2026-1682（P7）：进详情前写返回态（页码 + #workspace 滚动 + 会话覆盖态；无论是否个人视图都写）
        onRow: r => {
          writeReturnState(L.projectId, {
            page: L.page,
            scroll: (document.getElementById('workspace') || { scrollTop: 0 }).scrollTop || 0,
            view: (L.pvState && L.pvState.key) || null,
            status: L.filterStatus,
            q: (L.searchInput.value || '').trim(),
            team: L.teamSel,
            sort: (L.pvState && L.pvState.sort) || null,
            columns: (L.pvState && L.pvState.columns) || null,
            pageSize: L.pageSize,
          });
          navigate(reqDetailPath(r));
        },
        empty: uiText('没有符合条件的需求'),
      })))] }));
    // REQ-2026-1682（P8）：个人视图激活且分页通道 total=0 → 空态追加「重置」入口（复用既有重置路径 P12；
    // 已保存的自定义视图与偏好文档绝不删除——重置只清会话筛选，不 PUT）；默认视图空态文案与行为逐字不变
    if (L.pvState && L.pvState.key && L.pageTotal === 0) {
      const pvEmpty = L.tbodyHost.querySelector('.empty');
      if (pvEmpty && !pvEmpty.querySelector('[data-req-personal-reset]')) {
        pvEmpty.append(h('button', {
          class: 'btn', 'data-req-personal-reset': '1', style: 'margin-top:10px',
          title: uiText('清空视图筛选，回到全部需求第 1 页'),
          onclick: () => L.teamResetBtn.click(),
        }, uiText('重置')));
      }
    }
    updateBatchBar(); // 重绘后同步批量条（修剪选择集后计数可能变化）
    // REQ-2026-1443：当前页 0 行禁用复制（含初始双通道失败/无项目/搜索筛选无结果），title 同步说明原因
    L.copyBtn.disabled = rows.length === 0;
    L.copyBtn.title = rows.length
      ? uiText('复制当前页需求信息（含表头，可直接粘贴到 Excel）')
      : uiText('当前页没有需求，无法复制');
  }

  async function batchSendReqs() {
    if (L.batchSending) return;
    if (!L.projectId) { toast(uiText('请先选择产线'), 'amber'); return; }
    if (!L.selected.size) return;
    if (L.selected.size > 50) { toast(uiText("单次最多批量下发 50 条，请减少勾选（当前已选 {0} 条）", L.selected.size), 'amber'); return; }
    // 快照有序列表（插入序 = 勾选顺序），发送过程只读快照，不受途中选择集变化影响；
    // REQ-2026-1036（设计 §4.5）：经 L.rowCache 解析选中行（分页/全量响应逐行 upsert，>100 条项目的跨页选中行同样可解析）
    const picks = [...L.selected].map(id => L.rowCache.get(id)).filter(Boolean);
    if (!picks.length) { L.selected.clear(); refreshCheckStates(); return; }
    // REQ-2026-1761（设计 §4.1）：原提交流程之前插入只读就绪预检（不新增并行入口）——
    // 开关开（默认）→ openBatchPrecheckPanel（面板「确认下发」即原确认动作）；开关关 → submitBatchSendCore（原路径逐字）。
    // 面板已打开时重复点击本按钮不产生新请求（在途防重，AC6）；模态遮罩已隔离底层列表交互
    if (precheckPanelHost && precheckPanelHost.isConnected) return;
    if (batchPrecheckEnabled()) { openBatchPrecheckPanel(); return; }
    await submitBatchSendCore();
  }

  /* REQ-2026-1761（设计 §4.1/§6）：提交核心行为保持抽取——原 batchSendReqs 提交段（旗标/禁用/团队前置检查/
     batch-send/映射/刷新/结果弹框）逐字保留，提交语义零改动；picks 于提交时重新快照（面板一键过滤/恢复后
     选择集为用户最新态；勾选顺序=入队顺序由 Set 插入序保证，跨页选中行经 rowCache 解析）。
     预检结果不作为放行凭证：提交仍由服务端逐条复核（AC8）。 */
  async function submitBatchSendCore() {
    const picks = [...L.selected].map(id => L.rowCache.get(id)).filter(Boolean);
    if (!picks.length) { L.selected.clear(); refreshCheckStates(); return; }
    L.batchSending = true;
    refreshCheckStates(); // 发送中禁用全部行 checkbox 与表头全选
    syncSendingDisabled(); // 发送中同时禁用分页条/状态段/搜索输入（设计 §4.5）
    L.batchClearBtn.disabled = true;
    L.batchCopyBtn.disabled = true; // REQ-2026-1623：发送中禁用复制（同 L.batchClearBtn 先例）
    // 单次提交无逐条进度：按钮展示提交中态（完成后 restoreSendBtn 恢复）
    L.batchSendBtn.disabled = true;
    L.batchSendBtn.innerHTML = '';
    L.batchSendBtn.append(spinner(), uiText(' 提交中…'));
    const restoreSendBtn = () => {
      L.batchSendBtn.disabled = false;
      L.batchSendBtn.innerHTML = '';
      L.batchSendBtn.append(icon('hd-dispatch', 16), uiText('批量下发Agent'));
      L.batchClearBtn.disabled = false;
      // REQ-2026-1623：恢复复制按钮（同 L.batchClearBtn 先例）；各恢复位点紧随的 refreshCheckStates
      // 会经 updateBatchBar 按最新本页交集重算禁用态（清空选择/交集为 0 时仍保持禁用）
      L.batchCopyBtn.disabled = false;
    };
    const results = []; // 逐条结果：{ req, kind: sent|queued|queueFailed|duplicate|failure, detail }
    let teamMissing = false;
    try {
      // 团队前置检查（对齐单条发送先例）：无团队 → 与单条一致的引导弹框，一次接口都不调，零入队
      const tr = await API.listProjectAgentTeams(L.projectId);
      if (!(tr.teams || []).length) {
        L.batchSending = false;
        restoreSendBtn();
        refreshCheckStates(); // 选择集保留
        syncSendingDisabled(); // 恢复分页条/状态段/搜索输入
        noAgentTeamDialog(L.projectId);
        return;
      }
      // REQ-2026-1733：单次编排提交（替代浏览器逐条循环）——批量端点事务性入队，
      // 逐条结果（成功/已在队列/失败及原因）由服务端聚合返回，前端仅做展示映射
      const res = await API.batchSendRequirements(L.projectId, { requirementIds: picks.map(r => r.localId) });
      results.push(...batchSendMapResults(res, picks));
    } catch (e) {
      if (/请先配置 Agent 团队/.test(e.message)) {
        // 竞态兜底：前置检查后团队被移除 → 与单条一致的导入引导（正常路径零入队）
        teamMissing = true;
      } else {
        // 批量请求本身失败（网络/服务端校验）：不产生部分结果误导，恢复操作条后可重试
        L.batchSending = false;
        restoreSendBtn();
        refreshCheckStates();
        syncSendingDisabled(); // 恢复分页条/状态段/搜索输入
        toast(uiText("批量下发失败：{0}", e.message), 'red');
        return;
      }
    }
    // 完成后刷新列表与队列状态：L.reloadReqs 原位重绘（筛选/关键词保留）；
    // 刷新失败不阻断聚合弹框，结果以服务端批次结果为准；队列弹框打开即拉最新（既有 10s 轮询）
    L.batchSending = false;
    try { await L.reloadReqs(); } catch (e) { toast(uiText("刷新列表失败：{0}", e.message), 'red'); }
    L.selected.clear();
    restoreSendBtn();
    refreshCheckStates(); // 清空选择 → 隐藏批量条
    syncSendingDisabled(); // 恢复分页条/状态段/搜索输入（越界回退已在 L.reloadReqs 分页通道内完成）
    if (teamMissing) {
      noAgentTeamDialog(L.projectId);
      if (results.length) batchResultDialog(results); // 竞态下如实说明已入队部分（正常路径零入队）
      return;
    }
    batchResultDialog(results);
  }

  function batchSendMapResults(res, picks) {
    const rows = Array.isArray(res && res.results) ? res.results
      : Array.isArray(res && res.items) ? res.items : [];
    const byId = new Map(picks.map(r => [String(r.localId), r]));
    const covered = new Set();
    const KINDS = { sent: 'sent', queued: 'queued', queueFailed: 'queueFailed', duplicate: 'duplicate', failure: 'failure', failed: 'failure' };
    const DEFAULT_DETAIL = {
      sent: uiText('已入队并发送至团队 TL'),
      queued: uiText('已入队'),
      queueFailed: uiText('已入队，但队首发送失败'),
      duplicate: uiText('已在需求队列（幂等去重，未产生重复条目）'),
      failure: uiText('下发失败'),
    };
    const out = [];
    rows.forEach(x => {
      if (!x) return;
      const rid = String(x.requirementId ?? x.id ?? '');
      const r = byId.get(rid);
      if (!r) return;
      covered.add(rid);
      const kind = KINDS[x.status || x.kind] || 'failure';
      let detail = x.detail || x.error || DEFAULT_DETAIL[kind];
      // 位次子句仅 pending 且 pendingRank 有效时渲染（REQ-2026-1589/1444 口径延续）
      if (kind === 'queued' && x.entry && x.entry.status === 'pending' && x.entry.pendingRank) {
        detail = uiText("已入队（排队第 {0} 位）", x.entry.pendingRank);
      }
      out.push({ req: r, kind, detail });
    });
    picks.forEach(r => {
      if (!covered.has(String(r.localId))) {
        out.push({ req: r, kind: 'failure', detail: uiText('服务端未返回该条目结果，请在队列中核查后重试') });
      }
    });
    return out;
  }

  function batchResultDialog(results) {
    // 成功 N = ok:true 条数（含「已入队但队首发送失败」子状态）；M = 已在队列；K = 失败
    const okN = results.filter(x => x.kind === 'sent' || x.kind === 'queued' || x.kind === 'queueFailed').length;
    const dupM = results.filter(x => x.kind === 'duplicate').length;
    const failK = results.filter(x => x.kind === 'failure').length;
    const hasBlock = results.some(x => x.kind === 'queueFailed' || x.kind === 'failure');
    const badgeOf = {
      sent: [uiText('已发送'), 'green'], queued: [uiText('已入队'), 'green'],
      queueFailed: [uiText('入队成功·发送失败'), 'amber'], duplicate: [uiText('已在队列'), 'amber'], failure: [uiText('失败'), 'red'],
    };
    modal({
      title: uiText('批量下发结果'), width: 560,
      body: [
        h('div', { style: 'font-size:13.5px;font-weight:600' },
          uiText("成功 {0} 条 · 已在队列 {1} 条 · 失败 {2} 条", okN, dupM, failK)),
        hasBlock
          ? h('div', { class: 'hint', style: 'margin-top:8px;line-height:1.7;font-size:12.5px' },
            uiText('队首失败会阻塞队列，可在「查看实时需求队列」中查看原因并重试/移除。'))
          : null,
        h('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:8px;max-height:320px;overflow:auto' },
          results.map(x => h('div', null,
            h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px' },
              h('span', { class: 'mono', style: 'flex:none' }, x.req.id),
              h('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: x.req.title }, x.req.title),
              badge(badgeOf[x.kind][0], badgeOf[x.kind][1])),
            h('div', { class: 'dim', style: 'margin-top:2px;font-size:12px;line-height:1.6;word-break:break-all' }, x.detail)))),
      ],
      footer: [
        h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('关闭')),
        h('button', { class: 'btn primary', onclick: () => { closeAllModals(); openQueueModal(); } },
          icon('hd-queue', 16), uiText('查看实时需求队列')),
      ],
    });
  }

  /* ============================================================
     REQ-2026-1761：批量下发「确认前」只读就绪预检面板
     设计：docs/design/2026-12-27-req-2026-1761/design.md §3.4/§4（状态机/四类分组/按原因聚合/
     一键仅勾选可提交与恢复选择/teamId+seq 守卫/超时降级/快照过期/回退开关）。
     预检零副作用：仅 POST batch-precheck 只读端点；提交仍走 submitBatchSendCore（服务端逐条复核）。
     views-queue.js 零改动（?queue=1 深链在 Views.reqList 首帧 additive 消费既有 openQueueModal）。
     ============================================================ */
  const PRECHECK_SWITCH_KEY = 'hd-req-batch-precheck'; // 回退开关持久化键（'0'=关；缺省/其它=开；读时回落，不播种）
  const PRECHECK_TIMEOUT_MS = 8000;                    // 预检请求超时（api.js req 既有 opts.timeoutMs；超时降级「信息不足」）
  const PRECHECK_SNAPSHOT_TTL_MS = 30000;              // 队列快照过期阈值（超龄自动重算一次；过期不阻断确认）
  let precheckPanelHost = null;                        // 当前打开的面板 overlay（null=已关闭；重复点击防重守卫）

  /* 原因码中文 label（设计 §3.4 冻结表；服务端 reasons[] label 优先，本表为 FE 降级/兜底口径，两者逐字一致） */
  const PRECHECK_REASON_LABELS = {
    STATUS_NOT_REVIEW: uiText('状态不可下发'), ALREADY_QUEUED: uiText('已在需求队列'),
    TEAM_NOT_IMPORTED: uiText('目标团队未导入'), NO_TEAM_BINDING: uiText('项目未绑定团队'),
    REQ_NOT_FOUND: uiText('需求不存在'), REQ_NOT_IN_PROJECT: uiText('需求不属于本产线'),
    CAPACITY_FULL: uiText('并行容量已满'), PROJECT_PAUSED: uiText('产线暂停中'),
    DEPS_UNSATISFIED: uiText('已知依赖未满足'), CHECK_ERROR: uiText('检查失败'),
    PRECHECK_TIMEOUT: uiText('预检超时'), PRECHECK_UNAVAILABLE: uiText('预检不可用'),
  };
  /* 信息码（notes[]，不参与分类与原因聚合，设计 §3.4） */
  const PRECHECK_NOTE_LABELS = {
    DEP_ANALYSIS_ON_ENQUEUE: uiText('入队后将自动分析依赖，若存在未满足依赖将排队等待'),
    FIRST_TEAM_FALLBACK: uiText('未指定团队，将回落项目首团队'),
    CANCELLED_REUSE: uiText('存在已取消历史队列行，将复用该行重新入队'),
  };
  /* 四类分组（顺序/中文 label/色调；计数之和=已勾选条数，AC1） */
  const PRECHECK_CLASS_META = [
    ['submit-ready', uiText('可提交'), 'green', uiText('入队将成功，且按当前快照预期可立即派发（预测非承诺，提交时服务端逐条复核）')],
    ['queueable', uiText('可排队'), 'blue', uiText('入队将成功，但预期排队等待（容量满/产线暂停/已知未满足强依赖）')],
    ['blocked', uiText('不可提交'), 'red', uiText('入队将被服务端拒绝（状态/重复/团队/归属）')],
    ['unknown', uiText('信息不足'), 'amber', uiText('预检未能完成该条判定（单条读取异常或整批超时/不可用降级）')],
  ];

  /** 回退开关（默认开）：localStorage '0'=关，缺省/其它=开；存储不可用回落默认开（设计 §4.7） */
  function batchPrecheckEnabled() {
    try { return localStorage.getItem(PRECHECK_SWITCH_KEY) !== '0'; }
    catch (e) { return true; }
  }

  /** 打开就绪预检面板（沿用既有勾选集与确认流程，不新增并行入口；设计 §4.2 状态机） */
  function openBatchPrecheckPanel() {
    // —— 面板闭包状态 ——
    const panelPicks = [...L.selected];  // 预检范围=打开时完整勾选快照（插入序=勾选顺序=入队顺序）；
                                         // 一键过滤/恢复仅改选择集不改预检范围（四类计数之和恒=打开时勾选条数）
    let precheckSeq = 0;                 // 单调请求序号（teamId+seq 守卫：旧响应不得覆盖新结果，AC5）
    let inflight = false;                // 在途旗标（重复点击仅一次在途请求，AC6；切换团队为显式新意图强制新请求）
    let currentTeamId = '';              // 当前目标团队（''=缺省首团队回落）
    let result = null;                   // 最近落地 DTO（含 FE 降级 DTO）
    let degraded = false;                // 降级态（超时/后端异常 → 整批「信息不足」+重试入口，确认仍可用）
    let savedSelection = null;           // 一键过滤前完整选择快照（number[] 插入序，含跨页 id；null=未过滤）
    let viewMode = 'class';              // 'class'=按四类分组（默认）| 'reason'=按原因聚合
    let teams = [];                      // 目标团队选项（API.listProjectAgentTeams）
    let snapshotTimer = null;            // 1s 相对时间刷新定时器（面板关闭即清）
    let panelHost = null;                // overlay（isConnected 守卫）
    let handle = null;

    // —— DOM（一次构建，原位更新） ——
    const teamSel = select({ options: [{ value: '', label: uiText('缺省（首团队）') }], value: '', onChange: v => changeTeam(v) });
    teamSel.setAttribute('aria-label', uiText('预检目标团队'));
    const snapAbsSpan = h('span', { class: 'num', style: 'font-size:12.5px' }, '—');
    const snapRelSpan = h('span', { class: 'dim', style: 'font-size:12px' }, '');
    const expiredBadge = h('span', { class: 'bdg t-amber', style: 'display:none;font-size:11px;height:18px;padding:0 6px' }, uiText('快照已过期'));
    const checkingHint = h('span', { style: 'display:none;align-items:center;gap:6px;color:var(--ink2);font-size:12.5px' }, spinner(), uiText('检查中…'));
    const classViewBtn = h('button', { class: 'on', type: 'button', 'aria-pressed': 'true', onclick: () => setViewMode('class') }, uiText('按四类分组'));
    const reasonViewBtn = h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => setViewMode('reason') }, uiText('按原因聚合'));
    const viewSeg = h('div', { class: 'seg', role: 'group', 'aria-label': uiText('预检视图切换') }, classViewBtn, reasonViewBtn);
    const queueFactLine = h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px' }, '');
    const contentHost = h('div', { style: 'margin-top:10px;display:flex;flex-direction:column;gap:12px;max-height:46vh;overflow:auto' });
    const bodyHost = h('div', null,
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        h('span', { class: 'dim', style: 'font-size:12.5px;flex:none' }, uiText('目标团队')),
        h('div', { style: 'width:200px;flex:none' }, teamSel),
        h('span', { style: 'flex:1' }),
        h('span', { class: 'dim', style: 'font-size:12.5px;flex:none' }, uiText('队列快照')),
        snapAbsSpan, snapRelSpan, expiredBadge, checkingHint),
      queueFactLine,
      h('div', { style: 'margin-top:10px' }, viewSeg),
      contentHost);
    const switchCb = h('input', { type: 'checkbox', checked: '', 'aria-label': uiText('启用就绪预检'),
      style: 'width:15px;height:15px;margin:0;accent-color:var(--cyan)' });
    const switchLabel = h('label', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ink2);margin-right:auto;cursor:pointer',
      title: uiText("关闭后点击「批量下发Agent」将直接提交（原确认流程）；重新勾选或清除浏览器存储 {0} 可恢复", PRECHECK_SWITCH_KEY) },
      switchCb, uiText('启用就绪预检'));
    const filterBtn = h('button', { class: 'btn', onclick: () => { if (savedSelection == null) filterSubmitReady(); else restoreSelection(); } }, uiText('一键仅勾选可提交'));
    const retryBtn = h('button', { class: 'btn', onclick: () => startPrecheck(false) }, icon('refresh', 14), uiText('重新检查'));
    const cancelBtn = h('button', { class: 'btn', onclick: () => closePanel() }, uiText('取消'));
    const confirmBtn = h('button', { class: 'btn primary', onclick: () => confirmSubmit() }, icon('hd-dispatch', 16), uiText('确认下发'));
    // REQ-2026-1761 R-1（mr-gate C5）：具名 handler + cleanup() 配对 removeEventListener（行为零变化）
    function onSwitchChange() {
      if (!switchCb.checked) {
        // 回退开关关闭：写 '0' → 关闭面板 → toast（设计 §4.7；此后点击批量下发直走原确认流程，零预检请求）
        try { localStorage.setItem(PRECHECK_SWITCH_KEY, '0'); } catch (e) { /* 存储不可用：读时回落，不阻断关闭 */ }
        closePanel();
        toast(uiText('就绪预检已关闭，批量下发将直接提交'), 'amber');
      } else {
        try { localStorage.setItem(PRECHECK_SWITCH_KEY, '1'); } catch (e) { /* 同上 */ }
      }
    }
    switchCb.addEventListener('change', onSwitchChange);

    handle = modal({
      title: uiText('批量下发 · 就绪预检（只读）'), width: 860,
      body: [bodyHost],
      footer: [switchLabel, filterBtn, retryBtn, cancelBtn, confirmBtn],
      onClose: cleanup,
    });
    panelHost = handle.overlay;
    precheckPanelHost = panelHost;
    panelHost._hdOnRemove = cleanup; // closeAllModals 整体清空同样清理定时器（REQ-2026-1530④ 钩子先例）

    /** 面板关闭清理（幂等）：清定时器 + 释放在途防重守卫；选择集不变（取消语义） */
    function cleanup() {
      switchCb.removeEventListener('change', onSwitchChange); // R-1：与具名 handler 配对（mr-gate C5）
      if (snapshotTimer != null) { clearInterval(snapshotTimer); snapshotTimer = null; }
      if (precheckPanelHost === panelHost) precheckPanelHost = null;
      panelHost = null;
    }
    function closePanel() { if (handle) handle.close(); }

    /** 切换目标团队即重算（AC5）：显式新意图——即使在途也强制新请求（seq++），旧响应由守卫丢弃 */
    function changeTeam(v) {
      currentTeamId = v || '';
      startPrecheck(true);
    }

    /** 发起预检（force=团队切换强制新请求；否则在途防重：重复点击仅一次在途请求，AC6） */
    async function startPrecheck(force) {
      if (inflight && !force) return;
      inflight = true;
      const seq = ++precheckSeq;
      const teamId = currentTeamId;
      renderPanel(); // checking：确认/团队下拉/重新检查禁用
      let dto = null, err = null;
      try {
        const body = { requirementIds: panelPicks.slice() };
        if (teamId) body.teamId = teamId;
        dto = await API.batchPrecheck(L.projectId, body, { timeoutMs: PRECHECK_TIMEOUT_MS });
      } catch (e) { err = e; }
      // 仅最新请求可清在途旗标（旧响应晚到不得解除新请求的防重）
      if (seq === precheckSeq) inflight = false;
      // teamId+seq 守卫（设计 §3.6/§4.5）：乱序/过期/面板已关闭 → 丢弃，旧响应不得覆盖新结果
      if (seq !== precheckSeq || !panelHost || !panelHost.isConnected) { renderPanel(); return; }
      if (dto && (dto.requestTeamId || '') !== currentTeamId) { renderPanel(); return; }
      if (err || !dto || dto.ok !== true) {
        // 超时/后端异常 → 整批降级「信息不足」+重试入口；确认下发保持可用（预检不成为新阻塞点，AC6）
        const code = err && err.timeout ? 'PRECHECK_TIMEOUT' : 'PRECHECK_UNAVAILABLE';
        const detail = err ? (err.message || String(err)) : uiText('预检响应异常');
        result = buildDegradedDto(code, detail);
        degraded = true;
      } else {
        result = dto;
        degraded = false;
      }
      renderPanel();
    }

    /** FE 降级 DTO（整批 unknown；形状与服务端 DTO 同构，checks=null 表示无结论不虚构） */
    function buildDegradedDto(code, detail) {
      const items = panelPicks.map(id => {
        const row = L.rowCache.get(id);
        return {
          requirementId: id, code: row ? row.id : null, title: row ? row.title : null,
          classification: 'unknown', reasonCodes: [code], notes: [], checks: null,
          links: itemLinks(row), error: detail,
        };
      });
      return {
        ok: true, projectId: L.projectId,
        requestTeamId: currentTeamId || null, teamId: null, teamName: null, teamResolution: 'none',
        snapshotAt: new Date().toISOString(), queue: null,
        summary: { total: items.length, submitReady: 0, queueable: 0, blocked: 0, unknown: items.length },
        reasons: [{ code, label: PRECHECK_REASON_LABELS[code] || code, count: items.length, requirementIds: items.map(i => i.requirementId) }],
        items,
      };
    }

    /** 前置链接（设计 §3.5 同构；渲染时前缀 '#' 走哈希路由，新标签打开后由 ?queue=1 深链消费开队列弹框） */
    function itemLinks(row) {
      const pid = L.projectId;
      return {
        detail: row ? reqDetailPath(row) : null,
        queue: '/projects/' + pid + '/requirements?queue=1',
        team: '/projects/' + pid + '/agentcore',
        deps: '/projects/' + pid + '/requirements?queue=1',
      };
    }

    /** 原因码 label：服务端 reasons[] 优先，FE 冻结表兜底（两者逐字一致，聚合视图与 BE 构造性同源，AC2） */
    function reasonLabel(code) {
      const srv = result && Array.isArray(result.reasons) && result.reasons.find(r => r.code === code);
      return (srv && srv.label) || PRECHECK_REASON_LABELS[code] || code;
    }
    function noteText(code) {
      if (code === 'FIRST_TEAM_FALLBACK') return PRECHECK_NOTE_LABELS[code] + (result && result.teamName ? ' ' + result.teamName : '');
      return PRECHECK_NOTE_LABELS[code] || code;
    }

    /** 六项检查结论 chips（信息不足项不渲染——无结论不虚构，error 明细另行展示） */
    function renderChecks(c) {
      const chip = (ok, okText, failText, title) => miniBadge((ok ? '✓ ' : '✗ ') + (ok ? okText : failText), ok ? 'green' : 'gray', { title: title || null });
      return h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
        chip(c.status.ok, uiText('状态可下发'), uiText('状态不可下发'), uiText("当前：{0}", (c.status.label || c.status.current || uiText('未知')))),
        chip(c.teamAuth.ok, uiText('团队已授权'), uiText('团队未授权'), c.teamAuth.ok ? uiText('目标团队已导入，当前用户具备下发权限') : uiText('显式目标团队未导入')),
        chip(c.inQueue.ok, uiText('未在队列'), uiText('已在队列'), c.inQueue.ok ? uiText('无活跃队列条目，可入队')
          : uiText("条目状态：{0}{1}", (c.inQueue.entryStatus || uiText('未知')), (c.inQueue.pendingRank ? uiText("，排队第 {0} 位", c.inQueue.pendingRank) : ''))),
        chip(c.deps.ok, uiText('依赖满足'), uiText('依赖未满足'), c.deps.ok
          ? (c.deps.willAnalyze ? uiText('无已知未满足强依赖；入队后自动分析') : uiText('无已知未满足强依赖'))
          : uiText("已知未满足：{0}", (c.deps.knownUnsatisfied || []).map(d => d.code).join(HDLocale.listSeparator))),
        chip(c.teamBinding.ok, uiText('团队已绑定'), uiText('未绑定团队'), c.teamBinding.ok ? (c.teamBinding.teamName || c.teamBinding.teamId || uiText('已绑定')) : uiText('项目未绑定团队')),
        chip(c.capacity.ok, uiText('容量可用'), uiText('容量不足'), c.capacity.ok ? uiText("余量 {0}，产线运行中", c.capacity.slots)
          : (c.capacity.pauseState !== 'running' ? uiText("产线{0}", (c.capacity.pauseState === 'paused' ? uiText('已暂停') : uiText('暂停中'))) : uiText('并行容量已满'))));
    }

    /** 逐条明细行：编号+标题+原因码 badge+六检查 chips+信息码+四前置链接（新标签，点击不改勾选集/面板状态，AC3） */
    function renderItemRow(it) {
      const links = it.links || itemLinks(L.rowCache.get(it.requirementId));
      const linkDefs = [['detail', uiText('详情')], ['queue', uiText('队列')], ['team', uiText('团队绑定')], ['deps', uiText('依赖')]];
      const tone = it.classification === 'queueable' ? 'blue' : it.classification === 'blocked' ? 'red' : 'amber';
      return h('div', { style: 'border:1px solid var(--line);border-radius:8px;padding:8px 10px;display:flex;flex-direction:column;gap:4px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'flex:none;font-size:12.5px' }, it.code || ('#' + it.requirementId)),
          h('span', { style: 'flex:1;min-width:0;font-size:12.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: it.title || '' }, it.title || uiText('（标题未知）')),
          (it.reasonCodes || []).map(code => miniBadge(reasonLabel(code), tone, { title: code }))),
        it.classification !== 'unknown' && it.checks ? renderChecks(it.checks) : null,
        it.error ? h('div', { class: 'dim', style: 'font-size:12px;word-break:break-all' }, it.error) : null,
        (it.notes || []).length ? h('div', { class: 'dim', style: 'font-size:11.5px' }, it.notes.map(noteText).join('；')) : null,
        h('div', { style: 'display:flex;gap:10px;flex-wrap:wrap' },
          linkDefs.filter(([k]) => links[k]).map(([k, label]) =>
            // 服务端相对路径前缀 '#'（哈希路由，与 navigate() 同构）；新标签打开，原页面零变化
            h('a', { href: '#' + links[k], target: '_blank', rel: 'noopener', style: 'font-size:12px;color:var(--blue)' }, label))));
    }

    /** 按四类分组视图（默认；节头计数，四计数之和=items.length=已勾选条数，AC1） */
    function renderClassView() {
      const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
      PRECHECK_CLASS_META.forEach(([cls, label, tone, hint]) => {
        const items = result.items.filter(i => i.classification === cls);
        wrap.append(h('div', null,
          h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap' },
            badge(label + ' ' + items.length, tone),
            h('span', { class: 'dim', style: 'font-size:11.5px' }, hint)),
          items.length
            ? h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, items.map(renderItemRow))
            : h('div', { class: 'dim', style: 'font-size:12.5px;padding:2px 0 2px 4px' }, uiText('无'))));
      });
      return wrap;
    }

    /** 按原因聚合视图：从 result.items 的 reasonCodes 本地重算（单一事实源=items，与 BE reasons[] 全等，AC2）；
        submit-ready 无原因码，单列「无阻塞原因」组 */
    function renderReasonView() {
      const groups = new Map();
      result.items.forEach(it => (it.reasonCodes || []).forEach(code => {
        if (!groups.has(code)) groups.set(code, { code, label: reasonLabel(code), items: [] });
        groups.get(code).items.push(it);
      }));
      const readyItems = result.items.filter(i => i.classification === 'submit-ready');
      const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:12px' });
      if (readyItems.length) {
        wrap.append(h('div', null,
          h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px' }, badge(uiText("无阻塞原因 {0}", readyItems.length), 'green')),
          h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, readyItems.map(renderItemRow))));
      }
      [...groups.values()].forEach(g => {
        wrap.append(h('div', null,
          h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px;flex-wrap:wrap' },
            badge(g.label + ' ' + g.items.length, 'amber'),
            h('span', { class: 'dim mono', style: 'font-size:11px' }, g.code)),
          h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, g.items.map(renderItemRow))));
      });
      if (!wrap.children.length) wrap.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无')));
      return wrap;
    }

    /** 快照相对时间原位刷新 + 过期徽标 + 过期自动重算一次（在途不叠加；过期不阻断确认，设计 §3.6） */
    function updateSnapshotAge() {
      if (!result || !panelHost) return;
      const t = new Date(result.snapshotAt).getTime();
      if (Number.isNaN(t)) { snapRelSpan.textContent = ''; expiredBadge.style.display = 'none'; return; }
      const age = Math.max(0, Date.now() - t);
      snapRelSpan.textContent = uiText("（{0} 秒前）", Math.floor(age / 1000));
      const expired = age > PRECHECK_SNAPSHOT_TTL_MS;
      expiredBadge.style.display = expired ? '' : 'none';
      if (expired && !inflight) startPrecheck(false);
    }

    /** 面板原位渲染（状态机各态共用；不重建 modal 骨架） */
    function renderPanel() {
      if (!panelHost) return;
      checkingHint.style.display = inflight ? 'inline-flex' : 'none';
      teamSel.disabled = inflight;
      retryBtn.disabled = inflight;
      if (result) {
        snapAbsSpan.textContent = fmtReqTime(result.snapshotAt);
        updateSnapshotAge();
        queueFactLine.textContent = result.queue
          ? uiText("并行容量 {0}/{1} · 排队 {2} 条 · 活跃 {3} 条 · 产线{4}{5}", result.queue.slots, result.queue.maxParallel, result.queue.pendingCount, result.queue.activeCount, ({ running: uiText('运行中'), pausing: uiText('暂停中'), paused: uiText('已暂停') }[result.queue.pauseState] || result.queue.pauseState), (result.teamName ? uiText(" · 目标团队 {0}", result.teamName) : ''))
          : (result.teamName ? uiText("目标团队 {0}", result.teamName) : '');
      } else {
        snapAbsSpan.textContent = '—';
        snapRelSpan.textContent = '';
        expiredBadge.style.display = 'none';
        queueFactLine.textContent = '';
      }
      contentHost.innerHTML = '';
      if (result) {
        contentHost.append(viewMode === 'class' ? renderClassView() : renderReasonView());
      } else if (inflight) {
        contentHost.append(h('div', { class: 'dim', style: 'padding:18px 0;text-align:center;font-size:13px' },
          uiText("正在检查所选 {0} 条需求在目标团队下的下发就绪状态…", panelPicks.length)));
      }
      filterBtn.disabled = !result || degraded || inflight;
      filterBtn.textContent = savedSelection == null ? uiText('一键仅勾选可提交') : uiText('恢复选择');
      filterBtn.title = savedSelection == null
        ? uiText('仅保留预检判定「可提交」的需求（保持原勾选顺序=入队顺序）')
        : uiText('还原一键过滤前的完整选择集（含跨页选中行，保持原勾选顺序；覆盖此后手工变更）');
      confirmBtn.disabled = inflight || !L.selected.size;
      confirmBtn.innerHTML = '';
      confirmBtn.append(icon('hd-dispatch', 16), uiText("确认下发（{0} 条）", L.selected.size));
      confirmBtn.title = inflight ? uiText('检查中，暂不可提交') : uiText('提交仍由服务端逐条复核，预检结果不作为放行凭证');
    }

    function setViewMode(m) {
      if (viewMode === m) return;
      viewMode = m;
      classViewBtn.className = m === 'class' ? 'on' : '';
      reasonViewBtn.className = m === 'reason' ? 'on' : '';
      classViewBtn.setAttribute('aria-pressed', m === 'class' ? 'true' : 'false');
      reasonViewBtn.setAttribute('aria-pressed', m === 'reason' ? 'true' : 'false');
      renderPanel();
    }

    /** 一键仅勾选可提交（AC4）：选择集恰=可提交集合，按原插入序过滤（勾选顺序=入队顺序不变） */
    function filterSubmitReady() {
      if (!result || degraded || savedSelection != null) return;
      savedSelection = [...L.selected]; // 插入序快照（含跨页 id）
      const ready = new Set(result.items.filter(i => i.classification === 'submit-ready').map(i => i.requirementId));
      const next = savedSelection.filter(id => ready.has(id));
      // 原位 clear+按序重加（保持与 reqList 主体 selected const 的引用同一性；Set 插入序=数组序）
      L.selected.clear();
      next.forEach(id => L.selected.add(id));
      refreshCheckStates(); // 原位同步勾选态/表头三态/批量条（不重建表格）
      renderPanel();
    }

    /** 恢复选择（AC4）：还原过滤前完整选择集（跨页选中行经 rowCache 解析），原勾选顺序不变 */
    function restoreSelection() {
      if (savedSelection == null) return;
      L.selected.clear();
      savedSelection.forEach(id => L.selected.add(id));
      savedSelection = null;
      refreshCheckStates();
      renderPanel();
    }

    /** 确认下发 = 原确认动作：关面板（选择集不变）→ 提交核心（服务端逐条复核，AC8） */
    function confirmSubmit() {
      if (inflight) return; // 重算期间禁提交（disabled 之外双保险）
      if (!L.selected.size) return;
      closePanel();
      submitBatchSendCore();
    }

    /** 目标团队选项（缺省首团队 + 已导入团队；加载失败仅保留缺省项，不阻断预检） */
    function loadTeams() {
      API.listProjectAgentTeams(L.projectId).then(tr => {
        teams = (tr && tr.teams) || [];
        if (!panelHost) return;
        const opts = [{ value: '', label: uiText('缺省（首团队）') }].concat(teams.map(t => ({ value: t.teamId, label: t.teamName || t.teamId })));
        teamSel.innerHTML = '';
        opts.forEach(o => { const op = document.createElement('option'); op.value = o.value; op.textContent = o.label; teamSel.append(op); });
        teamSel.value = currentTeamId;
      }).catch(() => { /* 团队选项加载失败：保留缺省项（服务端首团队回落兜底） */ });
    }

    loadTeams();
    startPrecheck(false); // 打开即首次检查
    snapshotTimer = setInterval(() => updateSnapshotAge(), 1000); // 相对时间 1s 原位刷新（关闭即清）
    // 返回面板句柄（modal 返回 {close, overlay} 先例同构；state 只读快照供测试/检查）
    return {
      close: closePanel, overlay: panelHost,
      state: () => ({ seq: precheckSeq, inflight, currentTeamId, degraded, result, viewMode,
        savedSelection: savedSelection && savedSelection.slice() }),
      setTeam: changeTeam, recheck: () => startPrecheck(false), confirm: confirmSubmit,
      filterSubmitReady, restoreSelection, setViewMode,
    };
  }

  async function copySelectedReqs() {
    const rows = L.pageItems.filter(r => L.selected.has(r.localId));
    // 双保险：disabled 之外再守卫——本页选中交集为 0 时绝不向剪贴板写任何内容（防陈旧态），amber 说明原因
    // （沿用 L.copyCurrentPage 先例）
    if (!rows.length) {
      toast(L.selected.size ? uiText('已选需求均在其它页，当前页没有已选需求，未复制任何内容') : uiText('未勾选需求，无可复制内容'), 'amber');
      return;
    }
    const clean = v => String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ');
    const text = rows.map(r => clean(r.id) + ' ' + clean(r.title)).join('\n');
    const ok = await copyText(text); // 复用 ui.js copyText（navigator.clipboard 失败降级 execCommand）
    toast(ok ? uiText("已复制本页已选 {0} 条需求的编号和标题", rows.length) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
  }

  return { canPick, pickDisabledReason, pruneSelection, syncHeadCb, updateBatchBar,
    refreshCheckStates, syncSendingDisabled, drawRows, batchSendReqs,
    batchSendMapResults, batchResultDialog, copySelectedReqs,
    // REQ-2026-1761 additive：提交核心/预检面板/回退开关（主体解构不消费，测试经工厂直测）
    submitBatchSendCore, openBatchPrecheckPanel, batchPrecheckEnabled };
}

Views.reqList = async function (filterStatus, embedOpts) {
  const requestView = renderSeq;
  // REQ-2026-1527：入口白名单归一（防御非法值；projectDetail 已归一，此处双保险）
  filterStatus = normalizeReqFilter(filterStatus || 'all');
  // REQ-2026-1682（P2）：个人视图深链 ?view= 与返回标记 back 消费（additive 可选字段，旧调用零影响）。
  // viewKey 白名单归一（mine/stalled 直通；c:<id> 须存在于偏好文档，非法 → null 回落默认语义）；
  // 命中时跳过看板分流（§2.6 一次性深链语义，不改写 hd-req-view:p 偏好）
  const pvPid0 = (currentProject() || {}).id;
  const pvBack = !!(embedOpts && embedOpts.back);
  const pvRawKey = embedOpts && embedOpts.viewKey;
  let pvKey = null;
  if (pvRawKey === 'mine' || pvRawKey === 'stalled') pvKey = pvRawKey;
  else if (pvRawKey && /^c:[a-z0-9]{5,16}$/.test(pvRawKey)) {
    pvKey = normalizeViewKey(pvRawKey, await ensureReqViewPrefs(pvPid0));
  }
  if (pvRawKey && !pvKey && pvPid0) {
    // 非法 viewKey 深链 → 按 plain fresh entry 默认语义降级（重置记忆/清会话态与返回态，不报错）
    writeReqFilterMemory(pvPid0, 'all');
    reqPersonalSel.delete(pvPid0);
    clearReturnState(pvPid0);
  }
  // 原位重建（段点击/重置/视图切换/看板往返）一律用净化后的 embedOpts——
  // 深链 viewKey/back 只消费一次，防止重建时重复激活旧深链视图/重复消费返回态
  const pvEmbedOpts = (embedOpts && (embedOpts.viewKey || embedOpts.back))
    ? Object.assign({}, embedOpts, { viewKey: undefined, back: undefined })
    : embedOpts;
  // REQ-2026-1540（设计 §2.5.1）：视图偏好分流——偏好 kanban 时移交看板视图（双通道拉取之前，零列表请求）；
  // 默认 list（偏好缺失/非法/存储不可用）不命中本分支，下方既有逻辑逐字节不变。
  // typeof 守卫 = 防御性双保险（views-req-kanban.js 紧随本文件注册，交互时必然已加载；缺失时回落列表现状）
  const viewPid = (currentProject() || {}).id;
  if (!pvKey && viewPid && readReqViewPref(viewPid) === 'kanban' && typeof Views.reqKanban === 'function') {
    return Views.reqKanban(filterStatus, pvEmbedOpts);
  }
  const wrap = h('div', null);

  // 需求由 dashboard 自己管理：列表只读本地需求表（外部需求仅经 Webhook 接收入库）
  const cur = currentProject();
  const projectId = cur ? cur.id : undefined;
  // REQ-2026-1489（设计 §5.4）：开发者及以上可创建/下发/删除需求；浏览者全只读（写入口隐藏 + 常驻提示）
  const canDevelop = canDevelopProject(cur);
  const viewer = isViewerProject(cur);
  /* REQ-2026-1743 P1-C：交互/选择/批量/表格渲染子模块拆分（模块级工厂 reqListInteractParts）——
     共享状态经 L 对象（重赋值变量全路径 L.* 改写，引用型在声明后装配一次）；宿主函数经函数
     声明提升装配；按机制边界拆分，行为等价。 */
  const L = {};
  L.page = 1; L.pageSize = 10; L.pvState = null; L.pageItems = []; L.pageTotal = 0;
  L.statusCounts = emptyStatusCounts(); L.visiblePickable = []; L.rowCbs = new Map(); L.headCb = null;
  L.headWasAll = false; L.headWasPartial = false; L.batchSending = false; L.batchBar = null;
  L.batchCountSpan = null; L.batchSendBtn = null; L.batchCopyBtn = null; L.batchClearBtn = null;
  L.teamSel = ''; L.localTotal = 0; L.localTotalValid = false; L.localError = null;
  L.pageError = null; L.localItems = [];
  if (viewer) {
    wrap.append(h('div', { class: 'hint', style: 'margin-bottom:10px' },
      uiText('你是该项目的浏览者，仅可只读浏览')));
  }
  // REQ-2026-1568（设计 §2.4 U4）：执行团队筛选 = 视图级状态，从模块级 Map 按 projectId 读回——
  // 段点击/重置/列表↔看板往返重建均保留选中态；不进 ?filter=/筛选记忆/localStorage（刷新即回「全部团队」）
  L.teamSel = (projectId && reqTeamSel.get(projectId)) || '';

  /* ===== REQ-2026-1036 服务端分页状态（设计 §4.2）：表格/计数/分页条唯一来自分页通道 ===== */
  L.page = 1;                 // 当前页码；每次视图重建（进入页面/段点击/单条发送后 render()）重置为 1
  L.pageSize = 10;            // 每页条数（锁定决策：不做 localStorage 持久化，保证任意进入路径默认 10 条）
  // ===== REQ-2026-1682（P3）start：个人视图会话态 + 返回态消费（无个人态且无返回态时下方初值逐字不变） =====
  L.pvState = projectId ? reqPersonalSel.get(projectId) : null; // 会话视图态（key=null 仅承载排序/列操作态）
  let pvScroll = null;          // 待恢复滚动（#workspace.scrollTop，消费一次性）
  let pvBackPage = 0;           // 返回恢复页码（P11 越界回退提示一次性旗标）
  let pvBackQ = embedOpts?.switchQuery || '';             // 默认视图返回恢复的搜索词（个人视图经 L.pvState.q 承载）
  if (pvKey) {
    // 深链激活：快捷视图谓词叠加 / 自定义快照整体恢复（§2.1）
    L.pvState = activatePersonalView(projectId, pvKey, await ensureReqViewPrefs(projectId), null) || L.pvState;
  }
  if (pvKey || pvBack) {
    const rs = consumeReturnState(projectId); // 消费即删（一次性）；超时/键不符/无返回态 → 视图默认 L.page=1
    if (rs && ((pvKey && rs.view === pvKey) || (!pvKey && !rs.view))) {
      L.page = Number(rs.page) > 0 ? Number(rs.page) : 1;
      pvScroll = typeof rs.scroll === 'number' && rs.scroll >= 0 ? rs.scroll : null;
      pvBackPage = L.page;
      if (pvKey && L.pvState) {
        // 个人视图：返回态会话覆盖（status/q/team/sort/columns/L.pageSize）
        L.pvState.status = normalizeReqFilter(rs.status);
        L.pvState.q = typeof rs.q === 'string' ? rs.q : '';
        L.pvState.team = typeof rs.team === 'string' ? rs.team : '';
        L.pvState.sort = rs.sort || null;
        L.pvState.columns = Array.isArray(rs.columns) ? rs.columns : null;
        L.pvState.pageSize = REQ_PAGE_SIZES.includes(rs.pageSize) ? rs.pageSize : 10;
        if (projectId) reqTeamSel.set(projectId, L.pvState.team);
      } else if (!pvKey) {
        // 默认视图：排序/列/每页条数/搜索/团队会话覆盖（key=null；状态段仍由 ?filter=/记忆驱动）
        L.pvState = { key: null, sort: null, columns: null };
        L.pvState.sort = rs.sort || null;
        L.pvState.columns = Array.isArray(rs.columns) ? rs.columns : null;
        if (projectId) reqPersonalSel.set(projectId, L.pvState);
        L.pageSize = REQ_PAGE_SIZES.includes(rs.pageSize) ? rs.pageSize : 10;
        pvBackQ = typeof rs.q === 'string' ? rs.q : '';
        if (typeof rs.team === 'string' && projectId) {
          L.teamSel = rs.team;
          reqTeamSel.set(projectId, L.teamSel);
        }
      }
    }
  }
  if (L.pvState && L.pvState.key) {
    filterStatus = normalizeReqFilter(L.pvState.status); // 个人视图会话状态段覆盖（参数重赋值，下游既有消费点自动跟随）
    if (embedOpts?.switchQuery != null) L.pvState.q = embedOpts.switchQuery;
    L.teamSel = L.pvState.team || '';
    L.pageSize = L.pvState.pageSize || 10;
    if (projectId) reqTeamSel.set(projectId, L.teamSel);
  }
  // ===== REQ-2026-1682（P3）end =====
  L.pageItems = [];           // 当前页行对象（mapLocalReq 后），表格唯一数据源
  L.pageTotal = 0;            // 分页响应 total（当前 status+q 过滤后总数）
  L.statusCounts = emptyStatusCounts(); // 八状态真实计数（段计数唯一数据源；REQ-2026-1587：随执行团队筛选，不随状态段/搜索/翻页变化；countSpan 已删）
  const rowCache = new Map();   // localId → 最新行对象；分页/全量响应逐行 upsert，批量下发解析选中行的依据（设计 §4.5）
  let pageSeq = 0;              // 分页请求序号：过期响应守卫，快速连续翻页/输入只落地最后一次（设计 §4.8）
  let renderedPage = 1;         // 最近一次成功渲染的页码：请求失败时回退，保持内部状态与已有分页条一致（可重试）
  L.pageError = null;         // 分页通道首次加载失败信息，直到分页重试成功才清空
  L.localTotal = 0;           // 全量响应 total：pruneSelection 判定缓存是否完整（未截断）
  // REQ-2026-1587（B1，设计 §2.3/§3.3）：L.localTotal 亦是徽标与 DB.projects.requirementCount 的唯一数据源（项目全量）；
  // L.localTotalValid = 全量通道有效性旗标，本视图实例内至少一次成功才为 true——区分「未知」与「已知为 0」
  // （空项目 total=0 是合法真值，不得用真值判断代替旗标）；失败/未达保持旧值/宿主快照，绝不写错误值
  L.localTotalValid = false;

  /** rowCache upsert（最新覆盖）：凡勾选过的行必在 cache，>100 条项目的跨页选中行同样可解析 */
  function upsertRowCache(items) {
    items.forEach(r => { if (r.localId) rowCache.set(r.localId, r); });
  }
  /** 分页响应数据落地（不渲染，供初始拉取与 loadPage 共用）：回显生效 L.page/L.pageSize，八键计数归一 */
  function absorbPage(res) {
    L.pageError = null;
    L.page = Number(res.page) || 1;
    L.pageSize = Number(res.pageSize) || 10;
    L.pageItems = (res.items || []).map(mapLocalReq);
    L.pageTotal = Number(res.total) || 0;
    const sc = emptyStatusCounts();
    if (res.statusCounts) STATUS_COUNT_KEYS.forEach(k => { sc[k] = Number(res.statusCounts[k]) || 0; });
    L.statusCounts = sc;
    upsertRowCache(L.pageItems);
  }

  L.localItems = [];
  L.localError = null;
  let fullJob = null; // REQ-2026-1719（设计 §6.1）：全量通道首帧后继续在途，晚到回调于函数末尾注册
  // REQ-2026-1503：原独立模式探查第三通道（disc/discJob）删除——胶囊与展开面板由宿主落位
  // （views-projects.js 拉取/降级语义零改动）；嵌入模式该通道本为冗余拉取（1499 事实表 #13）
  if (projectId) {
    // 双通道并行（设计 §4.3）：全量通道维护 DB.requirements（无参兼容模式，缓存语义与现状逐字节一致，
    // 分页行不合并进缓存）；分页通道提供表格/计数/分页条数据。各自独立守卫，互不阻塞
    // REQ-2026-1723 阶段一：双通道经 SnapshotHub（同参并发合并+短 TTL 复用：重复进入数秒窗口不再
    // 全量重拉；写后主动失效见 api.js 需求域写后钩子——reqlist/reqlist-full/ov 三前缀统一作废；
    // pageSeq 过期守卫保留：慢响应不覆盖新页数据；错误不缓存，失败重试语义不变）
    const REQ_LIST_TTL_MS = 10000;
    fullJob = SnapshotHub.load(
      SnapshotHub.scopeKey(['reqlist-full', projectId]),
      () => API.listRequirements(projectId),
      { ttlMs: REQ_LIST_TTL_MS })
      .then(r => {
        const local = r.value;
        L.localItems = (local.items || []).map(mapLocalReq);
        L.localTotal = Number(local.total) || 0;
        L.localTotalValid = true; // REQ-2026-1587（B1）：全量通道成功 → 解锁徽标回写（syncProjectBadge 门控）
        upsertRowCache(L.localItems);
      })
      .catch(e => { L.localError = e.message; });
    const pageJob = (async () => {
      const seq = ++pageSeq;
      try {
        // 切换视图时沿用工具栏关键词
        // REQ-2026-1682（P4）：个人态追加 owner/stalledDays/sort 下推 + 返回态恢复页码/搜索词；
        // 无个人态且无返回态时 L.page=1、q/viewToQuery 均空，请求 URL 与改前逐字一致（qs() 跳过空值）
        const pvQ = ((L.pvState && L.pvState.key) ? L.pvState.q : pvBackQ) || '';
        const q0 = {
          page: L.page, pageSize: L.pageSize, status: filterStatus === 'all' ? undefined : filterStatus, team: L.teamSel || undefined,
          ...(L.pvState ? viewToQuery(L.pvState) : {}),
          q: pvQ.trim() || undefined,
        };
        const res = (await SnapshotHub.load(
          SnapshotHub.scopeKey(['reqlist', projectId, q0]),
          () => API.listRequirements(projectId, q0),
          { ttlMs: REQ_LIST_TTL_MS })).value;
        if (seq === pageSeq) absorbPage(res);
      } catch (e) { if (seq === pageSeq) L.pageError = e.message || String(e); }
    })();
    // REQ-2026-1503：双通道收敛（原第三探查通道 discJob 随独立模式移除，宿主拉取与降级语义不变）
    // REQ-2026-1719（设计 §6.1）：首帧只等分页通道（表格唯一数据源），全量通道继续在途，
    // 晚到后经函数末尾回调原地更新缓存/选择集/徽标（不再首帧等双通道）
    await pageJob;
    if (requestView !== renderSeq || (currentProject() || {}).id !== projectId) return wrap;
    renderedPage = L.page;
  }

  DB.requirements = L.localItems;

  // 当前项目下的需求（需求表已按项目定位拉取）
  const scopedReqs = DB.requirements;

  /* ===== REQ-2026-1031 多选 + 批量下发 Agent（设计文档 §2，仅视图层，不改通用 table()） ===== */
  const selected = new Set(); // 选择集：键 = localId（数据库 id），插入序 = 勾选顺序 = 批量入队顺序
  L.batchSending = false;   // 批量发送中旗标：期间禁用全部勾选交互，防发送途中变更选择集
  L.visiblePickable = [];   // 当前页可勾选行（REQ-2026-1036：表头全选作用域收窄为当前页，设计 §4.5）
  L.rowCbs = new Map();     // localId → { cb, r }：行 checkbox 引用，原位同步勾选态不重建表格
  L.headCb = null;          // 表头全选 checkbox（每次 drawRows 重建并重算三态）
  L.headWasAll = false;     // 表头点击前的三态快照（半选时原生 click 会置 checked=true，须按契约视为取消）
  L.headWasPartial = false;
  L.batchBar = null;        // 批量操作条（勾选 ≥1 显示，两模式共用）
  L.batchCountSpan = null;
  L.batchSendBtn = null;
  L.batchCopyBtn = null;    // REQ-2026-1623：复制本页已选编号和标题（批量下发与清空选择之间）
  L.batchClearBtn = null;


  /** 可勾选条件：与行内「发送需求队列」按钮可点条件完全一致（本地已入库 + 待评审） */
  /** 禁用勾选的原因提示（中文 title 悬浮 + aria-label） */
  /** 修剪选择集（REQ-2026-1036 设计 §4.5）：全量缓存完整（未截断）时剔除已删除 id；
      无论缓存是否截断，凡 rowCache 最新行不再满足 canPick（状态已推进）的选中 id 剔除。
      缓存截断时后台删除可能漏剪——服务端 send-team 的 review-only/存在性校验是最终权威 */
  /** 表头全选三态：全选 / 半选(indeterminate) / 全未选；可见可勾选行为 0 时禁用（每次重算） */
  /** 批量操作条显隐与计数（留存引用原位更新） */
  /** 原位同步行勾选态 + 表头三态 + 批量条（不重建表格，保留焦点） */

  // 状态、个人视图和重置共用同一个请求序号，早于最后一次点击发出的慢请求不得替换新列表。
  let rebuildSeq = 0;
  async function rebuildList(key) {
    const seq = ++rebuildSeq;
    const host = wrap.parentElement;
    clearTimeout(searchTimer);
    try {
      const next = await Views.reqList(key, { ...pvEmbedOpts, switchQuery: undefined });
      if (seq === rebuildSeq && host && wrap.isConnected && wrap.parentElement === host) host.replaceChild(next, wrap);
    } catch (e) {
      if (seq === rebuildSeq && wrap.isConnected) toast(uiText("刷新列表失败：{0}", (e.message || e)), 'red');
    }
  }

  const seg = h('div', { class: 'seg req-list-status', role: 'tablist', 'aria-label': uiText('需求状态') });
  // 按需求流转顺序排列：待评审 → 已发送 → 设计中 → 开发中 → 部署中 → 测试中 → 已完成
  // REQ-2026-1527（设计 §6.3）：「全部」之后插入「在途/进行中」两个聚合段（计数=镜像常量对服务端
  // L.statusCounts 求和）；八态段顺序/文案/计数零改动（cancelled 仍不设段，行在「全部」段可见）
  // REQ-2026-1740：删「已上线」段（online 并入 done），余段序/文案零改动
  const segDefs = [['all', uiText('全部')], ['inflight', uiText('在途')], ['active', uiText('进行中')], ['review', uiText('待评审')], ['sent', uiText('已发送')], ['designing', uiText('设计中')], ['dev', uiText('开发中')], ['deploy', uiText('部署中')], ['test', uiText('测试中')], ['done', uiText('已完成')]];
  const segCntSpans = {}; // 留存各分段计数 span 引用，刷新后原位更新
  segDefs.forEach(([key, label]) => {
    // REQ-2026-1036（设计 §4.4.1，REQ-2026-1587 修订）：段计数 = 服务端 L.statusCounts（随执行团队筛选，
    // 不随状态段/搜索/翻页变化）；「全部」段 = 八键求和（含 cancelled）；REQ-2026-1527 聚合段经 segCount 统一口径（镜像常量求和）
    const n = segCount(key, L.statusCounts);
    const cntSpan = h('span', { class: 'cnt' }, String(n));
    segCntSpans[key] = cntSpan;
    seg.append(h('button', { class: key === filterStatus ? 'on' : '', role: 'tab', 'aria-selected': String(key === filterStatus),
      // REQ-2026-1503：段点击改为 TAB 内容宿主原位重建（保留项目页头/TAB 行/胶囊，收敛 1032/1036/1486
      // 保留的「脱离项目外壳整视图重建」历史行为）；数据语义不变：新实例 L.page=1、搜索清空、选择集重置、计数重拉。
      // isConnected 竞态守卫：异步 resolve 时用户已离开该 TAB（旧宿主脱离 DOM）则不写入死节点
      onclick: () => {
        // REQ-2026-1682（P10）：个人视图激活 → 会话内覆盖状态段（不写筛选记忆，URL 保持 ?view=<key>）；
        // 搜索词随原位重建清空（既有语义）；无个人态时下方既有逻辑逐字不动
        if (L.pvState && L.pvState.key) {
          L.pvState.status = key;
          L.pvState.q = '';
          try { history.replaceState(null, '', '#' + personalViewPath(projectId, L.pvState.key)); }
          catch (e) { /* URL 同步失败不影响筛选 */ }
          rebuildList(key);
          return;
        }
        // REQ-2026-1527（设计 §6.3）：段点击追加两动作——写筛选记忆 + replaceState 同步 URL
        // （inflight/active/单状态 → ?filter=<key>；all → 去 query；不触发 hashchange/render）
        writeReqFilterMemory(projectId, key);
        syncReqFilterUrl(projectId, key);
        rebuildList(key);
      } }, label, cntSpan));
  });

  const searchInput = input({ placeholder: uiText('搜索需求…'), title: uiText('搜索编号、标题、负责人或任务 ID'), id: 'req-search', 'aria-label': uiText('搜索需求') });
  searchInput.setAttribute('aria-label', uiText('搜索需求编号、标题、负责人或执行任务 ID'));
  // ICON-01（I056）：检索框内左侧同一放大镜（绝对定位不占布局），输入框左内边距让位
  searchInput.style.paddingLeft = '32px';
  // REQ-2026-1682（P3）：个人视图会话搜索词 / 默认视图返回恢复搜索词回显（默认入口仍为空，逐字不变）
  if (L.pvState && L.pvState.key) searchInput.value = L.pvState.q || '';
  else if (pvBackQ) searchInput.value = pvBackQ;
  // REQ-2026-1443：复制当前页需求信息（TSV 含表头）；声明须在 drawRows 之前（避免 TDZ）
  const copyBtn = h('button', {
    class: 'btn ghost',
    title: uiText('复制当前页需求信息（含表头，可直接粘贴到 Excel）'),
    'aria-label': uiText('复制当前页需求信息'),
    onclick: copyCurrentPage,
  }, icon('hd-copy', 16));
  /** REQ-2026-1443：复制当前页全部行（决策③）——点击时读取当时的 L.pageItems，天然跟随翻页/搜索/筛选/每页条数 */
  async function copyCurrentPage() {
    if (!L.pageItems.length) { toast(uiText('当前页没有需求，无可复制内容'), 'amber'); return; } // 双保险：disabled 之外再守卫，绝不写空内容
    const ok = await copyText(reqPageTsv(L.pageItems));
    toast(ok ? uiText("已复制当前页 {0} 条需求（含表头）", L.pageItems.length) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
  }
  const tbodyHost = h('div', null);
  // 引用型共享（mutate-only/const）：声明完成后装配一次（工厂与主体同引用）
  L.wrap = wrap; L.rowCache = rowCache; L.projectId = projectId; L.canDevelop = canDevelop;
  L.viewer = viewer; L.scopedReqs = scopedReqs; L.filterStatus = filterStatus;
  L.selected = selected; L.seg = seg; L.searchInput = searchInput; L.copyBtn = copyBtn; L.tbodyHost = tbodyHost;
  // 宿主函数（reqList 内函数声明提升，此处均已可用）
  L.loadPage = loadPage; L.updateCounts = updateCounts; L.reloadReqs = reloadReqs; L.doRefresh = doRefresh;
  L.syncProjectBadge = syncProjectBadge; L.renderPager = renderPager; L.renderPageUi = renderPageUi;
  L.upsertRowCache = upsertRowCache; L.copyCurrentPage = copyCurrentPage; L.afterRowDelete = afterRowDelete;
  // 工厂解构（主体调用点不变）
  const { canPick, pickDisabledReason, pruneSelection, syncHeadCb, updateBatchBar,
    refreshCheckStates, syncSendingDisabled, drawRows, batchSendReqs,
    batchSendMapResults, batchResultDialog, copySelectedReqs } = reqListInteractParts(L);

  // REQ-2026-1036（设计 §4.2）：搜索下推服务端，300ms 防抖 + 重置第 1 页；
  // 关键词实时值仍从 searchInput.value 闭包读取（1032 刷新保留关键词机制不变）
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      // REQ-2026-1682（P13）：个人态激活时同步会话搜索词（既有 L.page=1+loadPage 不变）
      if (L.pvState && L.pvState.key) L.pvState.q = searchInput.value || '';
      L.page = 1; loadPage();
    }, 300);
  });

  // REQ-2026-1489：创建需求（含弹窗内 AI 帮写）属 developer 级，浏览者隐藏入口
  try { L.fullTable = sessionStorage.getItem('hd-req-columns') === 'all'; } catch { L.fullTable = false; }


  // REQ-2026-1494：「需求表 N 条」countSpan 已删除（与「全部」段计数口径完全重复的冗余信息）；
  // 段计数口径见 REQ-2026-1587：随执行团队筛选（不随状态段/搜索/翻页变化）；分页条「共 N 条」口径不变（过滤后总数）

  // 手动刷新：重拉当前项目需求并原位重绘，保留状态筛选与搜索关键词（只读，不触发下发/状态写入）
  let refreshing = false; // 防重复旗标：快速连点仅一个在途请求（REQ-2026-1537 按钮移除后为唯一防重入机制）
  /** 更新状态分段计数（REQ-2026-1036 设计 §4.4.1；REQ-2026-1494 删冗余 countSpan 更新分支；
      REQ-2026-1587 口径修订）：读最新分页响应的 L.statusCounts——随执行团队筛选，不随状态段/搜索/翻页变化
      （分页条「共 N 条」才随 status/q 过滤变化）；原位更新机制（span 引用留存）不变。
      段计数经 segCount 统一口径（all=八键求和、inflight/active=镜像常量求和、单状态直读）自动跟随团队口径，
      不另写各段逻辑。徽标与 DB.projects.requirementCount 回写已解耦至 syncProjectBadge（B1，全量通道
      L.localTotal 项目全量，REQ-2026-1506 恒等式保住）；原 initial 参数随之删除（首帧豁免语义移交 syncProjectBadge） */
  function updateCounts() {
    // REQ-2026-1527：在途/进行中聚合段与八态段共用 segCount 统一口径（镜像常量求和/八键直读）
    segDefs.forEach(([key]) => {
      segCntSpans[key].textContent = L.pageError ? '—' : String(segCount(key, L.statusCounts));
    });
  }
  /** REQ-2026-1587（B1，设计 §2.3/§3.3）：徽标与 DB.projects.requirementCount 唯一数据源 = 全量通道
      L.localTotal（项目全量）。仅全量通道成功过（L.localTotalValid）才回写；失败/未达保持旧值/宿主快照，
      绝不写团队口径求和或 0 占位。REQ-2026-1506「徽标=项目全量」恒等式保住（与团队口径段计数解耦）。
      串项目守卫/isConnected 死节点门控/initial 首帧豁免逐字承继原 updateCounts 徽标分支。
      initial=true 仅用于视图首帧：此时徽标 span 尚未 paint（isConnected=false）但属合法新节点，
      跳过 isConnected 门控直接写 textContent；异步刷新路径不传 initial，走 isConnected 死节点守卫 */
  function syncProjectBadge(initial) {
    if (!L.localTotalValid) return;
    const total = L.localTotal;
    // REQ-2026-1506 串项目守卫：只回写渲染时闭包捕获的 projectId，不读 state.projectId，防切项目后污染他项目
    if (projectId) {
      const p = DB.projects.find(x => x.id === projectId);
      if (p) p.requirementCount = total;
    }
    // REQ-2026-1506 徽标回写：宿主未传（降级/非嵌入）则只同步 DB.projects；isConnected 防写已脱离 DOM 的死节点
    if (reqTabCntSpan && (initial || reqTabCntSpan.isConnected)) {
      reqTabCntSpan.textContent = String(total);
    }
  }
  /** 重拉需求数据通路（REQ-2026-1031 自 doRefresh 抽取，手动刷新/批量完成/删除后共用；
      REQ-2026-1036 扩为双通道，设计 §4.3/§4.7）：
      全量通道——无参重拉 → 过期守卫 → 原地 splice（保持引用同一性，缓存语义与现状一致）→ 修剪选择集；
      分页通道——保留 L.page/筛选/关键词重拉当前页（含越界回退）→ 原位更新表格/计数/分页条。
      筛选与搜索关键词天然保留（pageQuery 闭包实时读取）；projectId 用渲染时捕获的闭包值防串项目 */
  async function reloadReqs() {
    // REQ-2026-1723 阶段一：显式刷新强制新鲜——先作废列表双通道快照（含在途结果不落地），
    // 再重拉；「手动刷新/批量完成/删除后」语义 = 变更后重取（非必要重复统计亦排除本路径）
    try {
      SnapshotHub.invalidate(SnapshotHub.scopeKey(['reqlist', projectId]), { prefix: true });
      SnapshotHub.invalidate(SnapshotHub.scopeKey(['reqlist-full', projectId]));
    } catch (e) { /* 失效失败继续重拉（正确性由服务端数据兜底） */ }
    const pageJob = loadPage().catch(() => false); // 分页通道自带序号守卫与失败 toast，不阻塞全量通道
    const local = (await SnapshotHub.load(
      SnapshotHub.scopeKey(['reqlist-full', projectId]),
      () => API.listRequirements(projectId),
      { ttlMs: 10000 })).value; // 全量通道失败向上抛（doRefresh 捕获提示）
    if (!wrap.isConnected) return; // 视图已离开：丢弃过期响应，不污染新视图
    const items = (local.items || []).map(mapLocalReq);
    L.localTotal = Number(local.total) || 0;
    L.localTotalValid = true; // REQ-2026-1587（B1）：全量通道成功 → 解锁徽标回写
    scopedReqs.splice(0, scopedReqs.length, ...items); // 原地更新，保持数组引用同一性（1032 契约）
    upsertRowCache(items);
    pruneSelection(); // 移除已删除 / 状态已推进而不再可勾选的选中项
    refreshCheckStates(); // 修剪后原位同步勾选态与批量条（表格可能已由分页通道重绘）
    // REQ-2026-1587（B1，设计 §2.3）：徽标仅在全量通道落地后回写（分页先落地也不写——renderPageUi 只调
    // updateCounts）；晚到不产生错误值，也无「刷新后徽标滞留旧值」窗口。全量失败已在上方 throw 向上抛
    // （doRefresh/调用方捕获提示），赋值不可达，L.localTotal 保持上次成功值
    syncProjectBadge();
    return pageJob;
  }
  async function doRefresh() {
    if (refreshing) return;
    // projectId 用渲染时捕获的闭包值，避免请求期间切换项目造成串项目污染
    if (!projectId) { toast(uiText('请先选择产线'), 'amber'); return; }
    refreshing = true;
    try {
      const pageUpdated = await reloadReqs();
      // REQ-2026-1537：刷新成功后同步顶栏/紧凑侧栏「已更新」时刻（markDataSynced 同源）；
      // typeof 守卫沿用视图内 markDataSynced 先例（app.js 后加载）；wrap.isConnected 防视图已离开仍写时刻
      if (pageUpdated && wrap.isConnected && typeof markDataSynced === 'function') markDataSynced();
    } catch (e) {
      toast(uiText("刷新列表失败：{0}", e.message), 'red'); // 已有列表保留不清空，可立即重试
    } finally {
      refreshing = false;
    }
  }

  /* ===== REQ-2026-1036 分页通道与分页条（设计 §4.2/§4.4/§4.6/§4.8） ===== */

  /** 分页请求参数：status/q 下推服务端；'all' 与空关键词不传对应键（设计 §4.1 前端约定）；
      REQ-2026-1527（设计 §4.1/§6.3）：inflight/active 聚合元值原样透传（后端保留值，六态/三态集合过滤），
      双通道/pageSeq 守卫/rowCache/批量选择/搜索防抖等既有机制零改动 */
  function pageQuery() {
    const kw = (searchInput.value || '').trim();
    // REQ-2026-1682（P5）：个人态追加 owner/stalledDays/sort（有值才传；qs() 自动跳过 undefined）；
    // 无个人态且未操作排序时 URL 与改前逐字一致
    return Object.assign({ page: L.page, pageSize: L.pageSize,
      status: filterStatus === 'all' ? undefined : filterStatus,
      q: kw || undefined, team: L.teamSel || undefined },
      L.pvState ? viewToQuery(L.pvState) : {});
  }
  /** 分页数据落地后的原位 UI 更新：表格 + 计数 + 分页条（不重建视图，保留关键词/状态段选中态） */
  function renderPageUi() {
    renderedPage = L.page;
    updateCounts();
    drawRows();
    renderPager();
    // REQ-2026-1682（P11）：返回恢复流程一次性收口——越界回退提示（仅 back 流程；常规回退行为不变）
    // + 滚动恢复（目标 #workspace，首次成功渲染后 rAF 写入 + 二次补写，§5.4）
    if (pvBackPage > 0) {
      if (pvBackPage > 1 && L.page !== pvBackPage && !L.pageError) {
        toast(uiText("原第 {0} 页已不存在，已回落到第 {1} 页", pvBackPage, L.page), 'amber');
      }
      pvBackPage = 0;
      if (pvScroll != null) { const S = pvScroll; pvScroll = null; restoreWorkspaceScroll(S, wrap); }
    }
  }
  /** 拉取并落地当前页（序号守卫 + 统一越界钳制，设计 §4.6/§4.8）：
      空页且 L.page>1 → 回退末页；仍为空 → 回退第 1 页（至多两次回退，防死循环）；
      total=0 → L.page=1 展示空态。失败 toast 并保留已有表格/分页条，可重试 */
  async function loadPage(fallbacks) {
    fallbacks = fallbacks || 0;
    const seq = ++pageSeq;
    const query = pageQuery();
    let res;
    try {
      // REQ-2026-1723 阶段一：分页拉取经 SnapshotHub（同参并发合并；翻页参数天然分 key；
      // 显式刷新路径 reloadReqs 已先作废，此处命中即新鲜数据）
      res = (await SnapshotHub.load(
        SnapshotHub.scopeKey(['reqlist', projectId, query]),
        () => API.listRequirements(projectId, query),
        { ttlMs: 10000 })).value;
    } catch (e) {
      if (seq !== pageSeq || !wrap.isConnected) return; // 过期响应/视图已离开：静默丢弃
      L.page = renderedPage; // 失败回退：内部页码与保留的分页条一致，重试不跳页
      toast(uiText("加载需求列表失败：{0}", e.message), 'red');
      return;
    }
    if (seq !== pageSeq || !wrap.isConnected) return; // 过期响应守卫：快速连续翻页/输入只落地最后一次
    absorbPage(res);
    if (L.pageTotal > 0 && L.pageItems.length === 0 && L.page > 1 && fallbacks < 2) {
      L.page = fallbacks === 0 ? Math.max(1, Math.ceil(L.pageTotal / L.pageSize)) : 1;
      return loadPage(fallbacks + 1);
    }
    if (L.pageTotal === 0) L.page = 1;
    renderPageUi();
    return true;
  }
  /** 列表行删除后的视图内刷新（设计 §4.6）：移除选择/缓存 → 双通道重拉 → 钳制回退；
      不整视图重建，保留搜索关键词/状态段/页码上下文（末页删唯一行自动回退有效页） */
  async function afterRowDelete(r) {
    selected.delete(r.localId);
    rowCache.delete(r.localId);
    try { await reloadReqs(); } catch (e) { toast(uiText("刷新列表失败：{0}", e.message), 'red'); }
  }

  // 分页条元素（表格下方，独立/嵌入两模式共用；新增样式一律 h() 内联，对齐 L.batchBar 先例）
  // 总条数用 --ink2（对比度 ≥7:1）：新增文本不沿用 .dim/--ink3（3.7:1 低于 AA），见 design-review
  const pagerTotalSpan = h('span', { style: 'font-size:12.5px;color:var(--ink2)' }, uiText('共 0 条'));
  const pagerPrevBtn = h('button', { class: 'btn sm ghost', onclick: () => { if (L.page > 1) { L.page--; loadPage(); } } }, icon('hd-previous', 16), uiText('上一页'));
  const pagerNextBtn = h('button', { class: 'btn sm ghost', onclick: () => { L.page++; loadPage(); } }, icon('hd-chevron-right', 16), uiText('下一页'));
  const pagerNums = h('span', { style: 'display:inline-flex;align-items:center;gap:4px' });
  const pageSizeSel = select({
    options: [{ value: 10, label: uiText('10 条/页') }, { value: 20, label: uiText('20 条/页') }, { value: 50, label: uiText('50 条/页') }],
    value: L.pageSize,
    onChange: v => {
      L.pageSize = Number(v);
      // REQ-2026-1682（P13）：个人态激活时同步会话每页条数（随视图快照保存；既有 L.page=1+loadPage 不变）
      if (L.pvState && L.pvState.key) L.pvState.pageSize = L.pageSize;
      L.page = 1; loadPage();
    }, // 切换每页条数：立即刷新并回第 1 页
  });
  pageSizeSel.setAttribute('aria-label', uiText('每页条数'));
  const pagerBar = h('div', { role: 'navigation', 'aria-label': uiText('需求列表分页'),
    style: 'display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap' },
    pagerTotalSpan,
    h('div', { style: 'flex:1' }),
    pagerPrevBtn, pagerNums, pagerNextBtn,
    h('div', { style: 'width:110px;flex:none' }, pageSizeSel));

  /** 分页条原位更新（设计 §4.4）：总条数 = L.pageTotal（过滤后总数）；页码窗口 <=7 全显，
      否则恒显首末页 + 当前页 ±2 窗口，间隙不可点击 …；L.batchSending 期间整体禁用（设计 §4.5） */
  function renderPager() {
    pagerBar.style.display = L.pageError ? 'none' : 'flex';
    const totalPages = Math.max(1, Math.ceil(L.pageTotal / L.pageSize));
    pagerTotalSpan.textContent = uiText("共 {0} 条", L.pageTotal);
    pagerPrevBtn.disabled = L.batchSending || L.page <= 1;
    pagerNextBtn.disabled = L.batchSending || L.page >= totalPages;
    pageSizeSel.disabled = L.batchSending;
    pageSizeSel.value = String(L.pageSize);
    pagerNums.innerHTML = '';
    const nums = [];
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) nums.push(i);
    } else {
      nums.push(1);
      const lo = Math.max(2, L.page - 2), hi = Math.min(totalPages - 1, L.page + 2);
      if (lo > 2) nums.push('…');
      for (let i = lo; i <= hi; i++) nums.push(i);
      if (hi < totalPages - 1) nums.push('…');
      nums.push(totalPages);
    }
    nums.forEach(n => {
      if (n === '…') {
        pagerNums.append(h('span', { class: 'dim', 'aria-hidden': 'true', style: 'padding:0 2px;user-select:none' }, '…'));
        return;
      }
      pagerNums.append(h('button', {
        class: 'btn sm ' + (n === L.page ? 'primary' : 'ghost'),
        disabled: L.batchSending ? true : null,
        'aria-label': uiText("第 {0} 页", n),
        'aria-current': n === L.page ? 'page' : null,
        onclick: () => { L.page = n; loadPage(); },
      }, String(n)));
    });
  }
  /** 批量发送中禁用范围同步（设计 §4.5）：分页条全部按钮/每页选择器 + 状态段按钮 + 搜索输入，
      防发送途中翻页/筛选造成选择集漂移；完成后统一恢复（行/表头勾选由 refreshCheckStates 负责） */

  /** 批量下发Agent（REQ-2026-1733 单次编排提交，设计 §8.3/§9.2）：先查团队（无团队零入队，
      前置引导保留），再一次调用批量端点 POST /projects/:pid/requirements/batch-send——
      服务端事务性入队 + 幂等（同批次不产生重复队列条目），删除浏览器逐条循环
      （页面关闭不再中断、失败补偿由服务端承载）；选中顺序经 requirementIds 数组传递，
      入队 position 顺序语义由服务端保持；50 条上限与结果弹层样式沿用现状。
      REQ-2026-1761：按钮点击与提交核心之间插入只读就绪预检面板（回退开关默认开；
      开关关 → submitBatchSendCore 原路径逐字；提交语义零改动） */

  /** REQ-2026-1733：批量端点响应 → 逐条结果行（纯映射，沿用既有结果弹层消费形态
      { req, kind: sent|queued|queueFailed|duplicate|failure, detail }）。
      status 白名单归一（failed→failure），detail 缺失按 kind 补中文默认文案；
      响应未覆盖的选中项如实标失败（不虚构成功）；服务端多余行不渲染（仅聚合本次选中） */

  /** 批量下发聚合结果弹框（设计文档 §2.6）：成功 N · 已在队列 M · 失败 K + 逐条原因 */

  /* ===== 单行工具栏（REQ-2026-1486 设计 §2.5.1，两模式同一构建逻辑；REQ-2026-1494 重排） =====
     [左按钮组][搜索组] 连续左→右排列（删两个 flex:1 spacer），胶囊 margin-left:auto 居行右端；
     窄屏容器 flex-wrap:wrap，左按钮组/搜索组/胶囊各自 nowrap 按整组换行 */
  // REQ-2026-1506：宿主 projectDetail 留存的需求管理 TAB 徽标 span（可选字段，向后兼容旧调用 { proj }）；
  // 缺省/null 时 syncProjectBadge 跳过徽标回写（降级），仍同步 DB.projects，不报错（REQ-2026-1587 B1 解耦）
  const reqTabCntSpan = (embedOpts && embedOpts.reqTabCntSpan) || null;
  // REQ-2026-1494：「← 返回项目」backBtn 已删除——经页头面包屑「项目管理」返回 /projects
  // REQ-2026-1503：独立模式自建探查胶囊（widget）随独立模式删除；胶囊由宿主落位标题行（REQ-2026-1499，零改动）
  // REQ-2026-1682（P9）：个人视图组上下文——会话态读写 + 原位重建桥接（逻辑主体在 views-req-personal.js）
  const pvCtx = projectId ? {
    pid: projectId,
    prefs: () => ensureReqViewPrefs(projectId),
    prefsNow: () => peekReqViewPrefs(projectId),
    currentKey: () => (L.pvState && L.pvState.key) || 'none',
    snapshot: () => ({
      status: filterStatus, q: (searchInput.value || '').trim(), team: L.teamSel,
      owner: (L.pvState && L.pvState.owner) || null, stalledDays: (L.pvState && L.pvState.stalledDays) || null,
      sort: (L.pvState && L.pvState.sort) || null, columns: (L.pvState && L.pvState.columns) || null, pageSize: L.pageSize,
    }),
    columnsNow: () => (L.pvState && L.pvState.columns) || null,
    setColumns: cols => {
      L.pvState = L.pvState || { key: null, sort: null, columns: null };
      L.pvState.columns = cols;
      reqPersonalSel.set(projectId, L.pvState);
      if (wrap.isConnected) drawRows(); // 即时生效：原位重绘，不重拉数据
    },
    setStalledDays: n => {
      if (L.pvState && L.pvState.key === 'stalled') { L.pvState.stalledDays = n; L.page = 1; loadPage(); }
    },
    switchView: key => {
      if (key === 'none') {
        // 退出个人视图（§2.1）：清会话态 + 记忆归 all + URL 归 plain（与重置同语义但不清团队）
        reqPersonalSel.delete(projectId);
        writeReqFilterMemory(projectId, 'all');
        syncReqFilterUrl(projectId, 'all');
      } else {
        activatePersonalView(projectId, key, peekReqViewPrefs(projectId), { pageSize: L.pageSize });
        try { history.replaceState(null, '', '#' + personalViewPath(projectId, key)); }
        catch (e) { /* URL 同步失败不影响视图切换 */ }
      }
      rebuildList('all');
    },
  } : null;
  L.tableMode = h('button', { class: 'btn sm', type: 'button', onclick: () => {
    L.fullTable = !L.fullTable;
    try { sessionStorage.setItem('hd-req-columns', L.fullTable ? 'all' : 'brief'); } catch {}
    L.lastRowsSig = null;
    drawRows();
  } }, uiText('显示完整列'));
  L.teamResetBtn = reqToolbar({
    board: false, wrap, projectId, searchInput, copyBtn, team: L.teamSel,
    options: [pvCtx ? buildReqPersonalGroup(pvCtx) : null, L.tableMode], expanded: !!L.pvState?.key,
    onTeam: value => { L.teamSel = value; L.page = 1; loadPage(); },
    reset: () => {
      if (projectId) {
        reqPersonalSel.delete(projectId);
        reqTeamSel.delete(projectId);
        writeReqFilterMemory(projectId, 'all');
        syncReqFilterUrl(projectId, 'all');
      }
      rebuildList('all');
    },
    switchView: () => {
      ++rebuildSeq;
      clearTimeout(searchTimer);
      switchReqViewHost(wrap, projectId, 'kanban', filterStatus, { ...pvEmbedOpts, switchQuery: searchInput.value });
    },
  });
  // 批量操作条（REQ-2026-1031 §2.4）：勾选 ≥1 显示，独立页与嵌入 TAB 共用，挂在 toolbar 与表格之间
  L.batchCountSpan = h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('已选 0 条'));
  L.batchSendBtn = h('button', { class: 'btn primary', onclick: batchSendReqs }, icon('hd-dispatch', 16), uiText('批量下发Agent'));
  /** REQ-2026-1623：复制本页已选需求的编号和标题——点击时读取当时状态：
      本页选中行 = L.pageItems（当前页显示序）中 selected.has(localId) 的行，行序 = 显示序（非勾选顺序）；
      每条一行「编号+恰好一个空格+标题」，无表头；制表符/换行折叠为空格（口径同 reqPageTsv 的 clean，
      REQ-2026-1612 详情页按钮同式）；翻页/搜索/筛选/修剪后天然跟随最新当前页数据与选择集 */
  // REQ-2026-1623：btn ghost 语义 + hd-copy 图标，复用既有组件与 CSS 变量（深浅主题自适应）；
  // 初始禁用（选择集为空），禁用态 title 说明原因（1443 copyBtn 先例）；随 updateBatchBar 原位同步
  L.batchCopyBtn = h('button', {
    class: 'btn ghost',
    disabled: true,
    title: uiText('未勾选需求，无可复制内容'),
    'aria-label': uiText('复制已选编号和标题'),
    onclick: copySelectedReqs,
  }, icon('hd-copy', 16), uiText('复制已选编号和标题'));
  L.batchClearBtn = h('button', { class: 'btn ghost', onclick: () => { selected.clear(); refreshCheckStates(); } }, uiText('清空选择'));
  L.batchBar = h('div', { style: 'display:none;align-items:center;gap:10px;margin:0 0 10px;flex-wrap:wrap' },
    L.batchCountSpan, L.batchSendBtn, L.batchCopyBtn, L.batchClearBtn);

  wrap.append(
    // 分段行 = 八状态段（REQ-2026-1494 删右端冗余「需求表 N 条」countSpan 及其 spacer，口径与「全部」段重复）；
    // 搜索框 + 复制按钮在单行工具栏内连续左→右排列
    h('div', { class: 'toolbar' }, seg),
    // REQ-2026-1489：批量下发条仅开发者及以上渲染（浏览者无勾选列）；
    // BUG-1489-01：原生 append 会把 null 字符串化为文本节点，须用条件展开而非三元 null
    ...(canDevelop ? [L.batchBar] : []),
    tbodyHost,
    pagerBar); // REQ-2026-1036：分页条挂在表格下方（设计 §4.4，独立/嵌入两模式共用）

  drawRows();
  renderPager();
  // REQ-2026-1506 首帧校正：创建成功 navigate 重建路径不经过 reloadReqs，DB.projects 仍是旧快照；
  // REQ-2026-1587（B1）：以首帧全量通道落地的 L.localTotal 回写徽标 + 同步 DB.projects（initial=true 跳过
  // isConnected 门控；全量失败 L.localTotalValid=false 保持宿主快照，绝不写错误值）；段计数仍经 updateCounts 读分页 L.statusCounts
  updateCounts();
  syncProjectBadge(true);
  // REQ-2026-1719（设计 §6.1）：全量通道晚到回调——首帧只等分页通道，全量后台到达后原地更新
  // 缓存/选择集/徽标（reloadReqs 同式）。守卫：renderSeq 变化（视图已被取代）或 wrap 脱离 content 宿主
  // （段点击/列表↔看板往返原位重建）→ 丢弃过期响应；首帧 paint 前 wrap 已被宿主 append（parentElement 非空），
  // 合法新节点不误判（看板 loadKanban 首帧例外同款论证）
  if (fullJob) {
    const reqListViewSeq = renderSeq;
    fullJob.then(() => {
      if (renderSeq !== reqListViewSeq || !wrap.parentElement) return;
      if (L.localError) return;
      scopedReqs.splice(0, scopedReqs.length, ...L.localItems); // 原地更新，保持数组引用同一性（1032 契约；绝不重赋值 DB.requirements）
      upsertRowCache(L.localItems);
      pruneSelection();
      refreshCheckStates();
      // 徽标回写：L.localTotalValid 门控/串项目守卫逐字承继；首帧 paint 前 initial=true 跳过 isConnected 门控（合法新节点）
      syncProjectBadge(!wrap.isConnected);
    });
  }
  // REQ-2026-1682（P11）：返回恢复首帧收口——页码失效走既有 loadPage 两级回退链（提示/滚动在 renderPageUi 收口）；
  // 页码有效则原位恢复滚动（#workspace，rAF + 二次补写）；total=0 钳制第 1 页（空态已由 drawRows 渲染）
  if (pvBackPage > 0 && !L.pageError) {
    if (L.pageTotal === 0) { L.page = 1; renderPager(); }
    if (L.pageTotal > 0 && L.pageItems.length === 0 && L.page > 1) {
      loadPage();
    } else {
      if (pvBackPage > 1 && L.page !== pvBackPage && !L.pageError) {
        toast(uiText("原第 {0} 页已不存在，已回落到第 {1} 页", pvBackPage, L.page), 'amber');
      }
      pvBackPage = 0;
      if (pvScroll != null) { const S = pvScroll; pvScroll = null; restoreWorkspaceScroll(S, wrap); }
    }
  }
  // REQ-2026-1537：注册视图级刷新入口——顶栏/紧凑侧栏刷新走 doRefresh 原位刷新（保留筛选/搜索/页码）；
  // typeof 守卫：app.js 后于 views-overview.js 加载（index.html 加载序），沿用视图内 markDataSynced 先例
  if (typeof registerViewRefresh === 'function') registerViewRefresh(wrap, doRefresh);
  // REQ-2026-1761（设计 §4.6）：?queue=1 队列深链一次性消费（additive）——预检面板逐条「队列/依赖」前置链接
  // 新标签打开本 TAB 后自动开队列弹框（按编号定位条目/依赖列）；replaceState 去参（保留其余 query），
  // 段点击原位重建不重复打开；仅需求管理 TAB（本视图）生效；views-queue.js 零改动（只读消费既有全局）
  if (projectId && typeof currentQuery === 'function' && currentQuery().get('queue') === '1') {
    if (typeof openQueueModal === 'function') openQueueModal();
    try {
      const q = currentQuery();
      q.delete('queue');
      const rest = q.toString();
      history.replaceState(null, '', '#' + currentPath() + (rest ? '?' + rest : ''));
    } catch (e) { /* 忽略：URL 同步失败不影响队列弹框 */ }
  }
  return wrap;
};
// REQ-2026-1503：Views.reqListRender（清空 #main 以独立模式整视图重建）已随独立模式删除；
// 段点击重渲染改为 TAB 内容宿主原位重建（见上方 seg onclick）

