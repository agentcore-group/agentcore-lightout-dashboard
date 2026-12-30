/* ============================================================
REQ-2026-1682：需求列表个人工作视图（待我处理 / 长期未推进 / 自定义命名视图）
契约：implementation-spec.md（ARCH 口径校准稿 v2，§2/§4/§5）
承载全部新逻辑纯函数与模块态；views-requirements.js 仅外科手术式插桩（P1–P13）。
vanilla-JS 无框架无构建；加载序登记 index.html（views-requirements.js 之后、app.js 之前）；
跨文件全局（state/DB/API/h/icon/toast/modal/select/input/field/confirmDlg/closeAllModals/
normalizeReqFilter/REQ_FILTER_VALUES/INFLIGHT_STATUSES/reqTeamSel/writeReqFilterMemory/
syncReqFilterUrl/Views/navigate…）均在事件回调或异步函数体内消费（页面加载完成后执行）。
个人视图仅作用于列表模式分页通道；全量通道/徽标/TSV/看板零改动（回归红线 §6.5）。
============================================================ */

/* ---------- 模块态（reqTeamSel 同款范式：视图级会话状态，不持久化） ---------- */

/** projectId → 会话视图态 { key, status, q, team, owner, stalledDays, sort, columns, pageSize }。
    key = null 表示未选中个人视图（仅承载会话内排序/可见列操作态）；
    key = 'mine' | 'stalled' | 'c:<id>' 表示个人视图激活。
    列表↔看板往返 / 段点击原位重建 / 视图切换均经本 Map 读回；刷新经 URL(?view=)+返回态恢复。 */
const reqPersonalSel = new Map();

/** 偏好文档缓存：'uid:pid' → 规范化文档（GET 一次 / PUT 后更新；换账号键不同自然失效） */
const reqViewPrefsCache = new Map();
/** 在途 GET 去重：同键并发只发一次请求 */
const reqViewPrefsPending = new Map();

/** 可见列键全集（与列表表头一一对应；勾选列与操作列不参与配置，锚列 id 恒可见） */
const REQ_COL_KEYS = ['id', 'owner', 'title', 'status', 'source', 'exec', 'time'];
/** 列键中文标签（管理弹窗可见列勾选用） */
const REQ_COL_LABELS = {
  id: uiText('需求 / Agent任务'), owner: uiText('负责人'), title: uiText('标题'), status: uiText('状态'),
  source: uiText('来源'), exec: uiText('执行'), time: uiText('始 / 终 / 耗时间'),
};
/** 可排序列 → API sort 参数列名映射（白名单 6 列；time 列主字段=始 sentAt，§3.1.3） */
const REQ_SORT_COL_OF = { id: 'id', owner: 'owner', title: 'title', status: 'status', source: 'source', time: 'sentAt' };
/** sort 参数白名单校验（与后端 §3.1.1 同式） */
const REQ_SORT_RE = /^(id|title|status|owner|source|sentAt):(asc|desc)$/;
/** 每页条数白名单（REQ-2026-1036 锁定） */
const REQ_PAGE_SIZES = [10, 20, 50];
/** 自定义视图上限（任务书给定；服务端 zod 权威 + 前端预检双保险） */
const REQ_VIEW_MAX = 20;
/** 返回态新鲜期（§5.4：≤30 分钟） */
const REQ_RETURN_TTL_MS = 30 * 60 * 1000;

/* ---------- 偏好文档规范化（§4.3 前端镜像；后端 GET 已白名单回落，此处双保险） ---------- */

function reqViewIntInRange(v, lo, hi) {
  return typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
}

/** 规范化偏好文档：整体非对象/version≠1 → 默认文档；逐字段防御归一（写严格读宽松） */
function normalizePrefsDoc(raw) {
  const def = { version: 1, stalledDays: 7, views: [] };
  if (!raw || typeof raw !== 'object' || raw.version !== 1) return def;
  const out = {
    version: 1,
    stalledDays: reqViewIntInRange(raw.stalledDays, 1, 365) ? raw.stalledDays : 7,
    views: [],
  };
  if (!Array.isArray(raw.views)) return out;
  const seenId = new Set();
  const seenName = new Set();
  for (const v of raw.views) {
    if (out.views.length >= REQ_VIEW_MAX) break; // >20 条截断前 20
    if (!v || typeof v !== 'object') continue;
    const id = String(v.id || '');
    if (!/^c[a-z0-9]{5,16}$/.test(id) || seenId.has(id)) continue; // id 非法/重复 → 丢弃该条目
    const name = typeof v.name === 'string' ? v.name.trim() : '';
    if (!name || name.length > 30 || seenName.has(name)) continue; // name 非法/重名 → 丢弃该条目
    seenId.add(id);
    seenName.add(name);
    const nv = {
      id, name,
      status: REQ_FILTER_VALUES.includes(v.status) ? v.status : 'all',
      q: typeof v.q === 'string' && v.q.length <= 200 ? v.q : '',
      team: typeof v.team === 'string' && v.team.length <= 128 ? v.team : '',
      pageSize: REQ_PAGE_SIZES.includes(v.pageSize) ? v.pageSize : 10,
      sort: typeof v.sort === 'string' && REQ_SORT_RE.test(v.sort) ? v.sort : null,
    };
    if (v.owner === 'me') nv.owner = 'me';
    if (reqViewIntInRange(v.stalledDays, 1, 365)) nv.stalledDays = v.stalledDays;
    if (Array.isArray(v.columns)) {
      let cs = v.columns.filter(k => REQ_COL_KEYS.includes(k)); // 未知键剔除
      if (!cs.length) cs = REQ_COL_KEYS.slice();                 // 空集 → 全量
      if (!cs.includes('id')) cs.unshift('id');                  // 缺 id 补 id（锚列恒可见）
      nv.columns = REQ_COL_KEYS.filter(k => cs.includes(k));     // 规范序去重
    }
    out.views.push(nv);
  }
  return out;
}

/** 视图键白名单归一：mine/stalled 直通；c:<id> 须存在于偏好文档；非法 → null */
function normalizeViewKey(key, doc) {
  if (key === 'mine' || key === 'stalled') return key;
  if (typeof key === 'string' && /^c:[a-z0-9]{5,16}$/.test(key)
    && doc && Array.isArray(doc.views) && doc.views.some(v => 'c:' + v.id === key)) return key;
  return null;
}

/** 个人视图规范深链（?view= 标记，镜像 ?filter= 深链先例；plain 入口恒全量锁定不破） */
function personalViewPath(pid, key) {
  return '/projects/' + pid + '/requirements?view=' + key;
}

/* ---------- 偏好读写（账号×项目隔离：缓存键含 uid；身份恒取会话，构造性隔离） ---------- */

function reqViewPrefsKey(pid) {
  const u = state.currentUser || {};
  return u.id + ':' + pid;
}

/** 读偏好（GET 一次/缓存）：无行/失败/损坏 → 默认文档静默降级（console.warn，不 toast 不阻断列表，§5.6） */
async function ensureReqViewPrefs(pid) {
  const def = { version: 1, stalledDays: 7, views: [] };
  const uid = (state.currentUser || {}).id;
  if (!pid || !uid) return def;
  const ck = reqViewPrefsKey(pid);
  if (reqViewPrefsCache.has(ck)) return reqViewPrefsCache.get(ck);
  if (reqViewPrefsPending.has(ck)) return reqViewPrefsPending.get(ck);
  const job = API.getRequirementViewPrefs(pid)
    .then(res => {
      const doc = normalizePrefsDoc(res && res.prefs);
      reqViewPrefsCache.set(ck, doc);
      return doc;
    })
    .catch(e => {
      console.warn(uiText("[REQ-2026-1682] 个人视图偏好读取失败，降级默认视图：{0}", (e && e.message || e)));
      return def; // 失败不缓存：下次 ensure 可重试
    })
    .finally(() => { reqViewPrefsPending.delete(ck); });
  reqViewPrefsPending.set(ck, job);
  return job;
}

/** 同步.peek：缓存命中返回缓存，否则默认文档（工具栏首帧/视图激活用；异步到达后原位刷新选项） */
function peekReqViewPrefs(pid) {
  const uid = (state.currentUser || {}).id;
  if (!pid || !uid) return { version: 1, stalledDays: 7, views: [] };
  return reqViewPrefsCache.get(reqViewPrefsKey(pid)) || { version: 1, stalledDays: 7, views: [] };
}

/** 全量替换偏好（PUT 幂等，last-write-wins）；成功更新缓存并返回规范化文档；失败向上抛（调用方 toast 降级） */
async function putReqViewPrefs(pid, doc) {
  const res = await API.putRequirementViewPrefs(pid, doc);
  const norm = normalizePrefsDoc(res && res.prefs);
  const uid = (state.currentUser || {}).id;
  if (pid && uid) reqViewPrefsCache.set(reqViewPrefsKey(pid), norm);
  return norm;
}

/** 视图 id 生成（满足 ^c[a-z0-9]{5,16}$；文档内唯一由调用方校验） */
function genViewId() {
  return 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

/* ---------- 视图激活（§2.1/§5.2） ---------- */

/** 视图态 → 分页请求 opts（owner/stalledDays/sort；qs() 自动跳过 undefined，缺省 URL 与改前一致） */
function viewToQuery(st) {
  if (!st) return {};
  return { owner: st.owner || undefined, stalledDays: st.stalledDays || undefined, sort: st.sort || undefined };
}

/** 激活个人视图并写入会话态 Map。
    快捷视图 = 谓词叠加：status 归 all、q 清空、team 保留当前选中、sort/columns/pageSize 沿用当前会话 UI 态；
    自定义视图 = 快照整体恢复（team 同步回 reqTeamSel，团队下拉回显）。
    live = { pageSize } 可选（select 切换时传入当前会话每页条数）。返回会话态；非法自定义键 → null。 */
function activatePersonalView(pid, key, doc, live) {
  if (!pid) return null;
  const prev = reqPersonalSel.get(pid) || null;
  const team = reqTeamSel.get(pid) || '';
  const livePageSize = live && REQ_PAGE_SIZES.includes(live.pageSize) ? live.pageSize : null;
  let st;
  if (key === 'mine' || key === 'stalled') {
    st = {
      key,
      status: 'all', q: '', team,
      owner: key === 'mine' ? 'me' : null,
      stalledDays: key === 'stalled' ? ((doc && doc.stalledDays) || 7) : null,
      sort: (prev && prev.sort) || null,
      columns: (prev && prev.columns) || null,
      pageSize: livePageSize || (prev && prev.key && prev.pageSize) || 10,
    };
  } else {
    const v = doc && Array.isArray(doc.views) ? doc.views.find(x => 'c:' + x.id === key) : null;
    if (!v) return null;
    st = {
      key,
      status: v.status || 'all', q: v.q || '', team: v.team || '',
      owner: v.owner === 'me' ? 'me' : null,
      stalledDays: v.stalledDays || null,
      sort: v.sort || null,
      columns: v.columns || null,
      pageSize: v.pageSize || 10,
    };
    reqTeamSel.set(pid, st.team); // 快照团队回显（''=全部团队）
  }
  reqPersonalSel.set(pid, st);
  return st;
}

/* ---------- 排序表头（§2.3：三态循环 无→升→降→无；文本 ▲/▼ 不新增图标） ---------- */

const REQ_SORT_LABELS = { id: uiText('编号'), owner: uiText('负责人'), title: uiText('标题'), status: uiText('状态'), source: uiText('来源'), sentAt: uiText('开始时间') };

/** 构建可点击排序表头元素（table() 的 c.label 支持元素，表头全选 checkbox 先例）。
    currentSort = 当前会话 sort（'col:dir'|null）；onSort = 点击回调（调用方负责循环切换+重拉）。 */
function buildSortHeader(labelText, sortKey, currentSort, onSort) {
  const parts = typeof currentSort === 'string' ? currentSort.split(':') : [];
  const dir = parts[0] === sortKey ? parts[1] : null;
  const stateText = dir === 'asc' ? uiText('升序') : dir === 'desc' ? uiText('降序') : uiText('未排序');
  const label = REQ_SORT_LABELS[sortKey] || sortKey;
  return h('span', {
    role: 'button', tabindex: '0',
    title: uiText("按{0}排序（当前：{1}）", label, stateText),
    'aria-label': uiText("按{0}排序（当前：{1}）", label, stateText),
    style: 'cursor:pointer;user-select:none;display:inline-flex;align-items:center;gap:3px',
    onclick: e => { e.stopPropagation(); onSort(); },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); onSort(); } },
  }, labelText, dir ? h('span', { 'aria-hidden': 'true', style: 'font-size:10px;color:var(--cyan)' }, dir === 'asc' ? '▲' : '▼') : null);
}

/** 可见列同式过滤索引集（cols 与 cells 必须共用，防错位）：
    完整列序 = [勾选(canDevelop)?, id, owner, title, status, source, exec, time, 操作]；
    columns=null → 全量；锚列 id 与勾选/操作列恒保留。 */
function visibleColIndices(columns, canDevelop) {
  const off = canDevelop ? 1 : 0;
  const keep = new Set();
  if (canDevelop) keep.add(0);
  REQ_COL_KEYS.forEach((k, i) => { if (!columns || columns.includes(k)) keep.add(off + i); });
  keep.add(off + REQ_COL_KEYS.length); // 操作列恒保留
  return keep;
}

/* ---------- 返回态（§5.4：sessionStorage，账号×项目隔离，消费即删，≤30 分钟新鲜期） ---------- */

function reqReturnKey(pid) {
  const u = state.currentUser || {};
  return 'hd-req-return:u' + u.id + ':p' + pid;
}

/** 进详情前写返回态（无论是否选中个人视图都写，AC5 不限定个人视图）；存储不可用静默降级 */
function writeReturnState(pid, data) {
  if (!pid || !(state.currentUser || {}).id) return;
  try {
    sessionStorage.setItem(reqReturnKey(pid), JSON.stringify(Object.assign({ v: 1, at: Date.now() }, data)));
  } catch (e) { /* sessionStorage 不可用：返回退化为无恢复（page=1/顶部），不阻塞视图 */ }
}

/** 读返回态（不消费）：键含 uid 天然账号隔离；超时/损坏/缺失 → null */
function readReturnState(pid) {
  if (!pid || !(state.currentUser || {}).id) return null;
  try {
    const raw = sessionStorage.getItem(reqReturnKey(pid));
    if (!raw) return null;
    const d = JSON.parse(raw);
    if (!d || d.v !== 1 || typeof d.at !== 'number' || Date.now() - d.at > REQ_RETURN_TTL_MS) return null;
    return d;
  } catch (e) { return null; }
}

/** 消费即删（一次性） */
function consumeReturnState(pid) {
  const d = readReturnState(pid);
  clearReturnState(pid);
  return d;
}

function clearReturnState(pid) {
  if (!pid || !(state.currentUser || {}).id) return;
  try { sessionStorage.removeItem(reqReturnKey(pid)); } catch (e) { /* 忽略 */ }
}

/** 存在新鲜返回态（reqListPath 回带 back=1 标记用，不消费） */
function hasFreshReturnState(pid) { return !!readReturnState(pid); }

/** 滚动恢复（目标恒为 #workspace——style.css:84 唯一 overflow:auto 主滚动容器；
    #main 无 overflow，app.js:215 main.scrollTop=0 为空操作，v2 校正）。
    首次成功渲染后 rAF 写入；二次 rAF 校验补写同一 S（幂等，防异步高度变化再次钳制）。 */
function restoreWorkspaceScroll(S, wrap) {
  requestAnimationFrame(() => {
    const w = document.getElementById('workspace');
    if (!w || (wrap && !wrap.isConnected)) return;
    w.scrollTop = S;
    requestAnimationFrame(() => {
      if (!w.isConnected || (wrap && !wrap.isConnected)) return;
      if (Math.abs(w.scrollTop - S) > 1) w.scrollTop = S;
    });
  });
}

/* ---------- 工具栏个人视图组（§2.2：select + 保存当前为视图 + 管理/设置） ---------- */

/** 构建个人视图组（仅列表模式渲染；窄屏整组换行，沿用 BUG-1443-02/1568 先例）。
    ctx = { pid, prefs(), prefsNow(), currentKey(), snapshot(), columnsNow(), setColumns(cols),
            setStalledDays(n), switchView(key) }；ctx.refreshGroup 由本函数挂载（PUT 后原位刷新选项）。 */
function buildReqPersonalGroup(ctx) {
  const sel = h('select', { class: 'ti', 'aria-label': uiText('个人工作视图'), style: 'width:170px' });
  const saveBtn = h('button', {
    class: 'btn ghost',
    title: uiText('保存当前筛选/排序/可见列/每页条数为命名视图'),
    onclick: () => openSaveViewModal(ctx),
  }, uiText('保存当前为视图'));
  // REQ-2026-1712：旧 gear 路径为歪斜非对称齿轮（底齿右移约 1.8 单位），改用标准对称齿轮
  // hd-preferences（icons-blacklight.js，侧栏「系统配置」同款）
  const manageBtn = h('button', {
    class: 'btn ghost', title: uiText('管理自定义视图与偏好设置'), 'aria-label': uiText('管理自定义视图与偏好设置'),
    onclick: () => openManageViewsModal(ctx),
  }, icon('hd-preferences', 16));

  function refresh() {
    const doc = ctx.prefsNow();
    const cur = ctx.currentKey();
    sel.innerHTML = '';
    sel.append(h('option', { value: 'none' }, uiText('默认视图')));
    sel.append(h('option', { value: 'mine' }, uiText('待我处理')));
    sel.append(h('option', { value: 'stalled' }, uiText('长期未推进')));
    if (doc.views.length) {
      const grp = h('optgroup', { label: uiText('自定义视图') });
      doc.views.forEach(v => grp.append(h('option', { value: 'c:' + v.id }, v.name)));
      sel.append(grp);
    }
    sel.value = cur;
    if (sel.value !== cur) sel.value = 'none'; // 选中视图已被删除等防御回落
    const full = doc.views.length >= REQ_VIEW_MAX;
    saveBtn.disabled = full;
    saveBtn.title = full ? uiText('自定义视图已达上限（20 个），请先删除不用的视图')
      : uiText('保存当前筛选/排序/可见列/每页条数为命名视图');
  }
  sel.addEventListener('change', () => ctx.switchView(sel.value));
  refresh();
  // 偏好异步到达后原位刷新选项（isConnected 守卫丢弃已重建视图的过期回调，teamSelect 先例）
  ctx.prefs().then(() => { if (sel.isConnected) refresh(); }).catch(() => undefined);
  ctx.refreshGroup = () => { if (sel.isConnected) refresh(); };

  return h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:nowrap' },
    h('span', { class: 'dim', style: 'font-size:12.5px;flex:none' }, uiText('个人视图')),
    sel, saveBtn, manageBtn);
}

/* ---------- 保存当前为视图（§2.2/§5.2） ---------- */

function openSaveViewModal(ctx) {
  const doc = ctx.prefsNow();
  if (doc.views.length >= REQ_VIEW_MAX) {
    toast(uiText('自定义视图已达上限（20 个），请先删除不用的视图'), 'amber');
    return;
  }
  const nameIn = input({ placeholder: uiText('视图名称（1..30 字）'), id: 'req-view-name' });
  modal({
    title: uiText('保存当前为视图'), width: 440,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:10px;line-height:1.7' },
        uiText('将当前状态段、搜索词、执行团队、排序、可见列与每页条数保存为命名视图；仅本账号在本项目可见。')),
      field({ label: uiText('视图名称'), required: true, control: nameIn }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => doSave() }, uiText('保存')),
    ],
  });
  setTimeout(() => nameIn.focus(), 0);

  async function doSave() {
    const name = (nameIn.value || '').trim();
    if (!name || name.length > 30) { toast(uiText('视图名称须为 1..30 字'), 'amber'); return; }
    if (doc.views.some(v => v.name === name)) { toast(uiText('视图名称已存在'), 'amber'); return; }
    const snap = ctx.snapshot();
    let id = genViewId();
    while (doc.views.some(v => v.id === id)) id = genViewId();
    const v = {
      id, name,
      status: snap.status || 'all',
      q: snap.q || '',
      team: snap.team || '',
      pageSize: snap.pageSize || 10,
      sort: snap.sort || null,
    };
    if (snap.owner === 'me') v.owner = 'me';
    if (snap.stalledDays) v.stalledDays = snap.stalledDays;
    if (snap.columns) v.columns = snap.columns;
    const next = { version: 1, stalledDays: doc.stalledDays, views: doc.views.concat([v]) };
    try {
      await putReqViewPrefs(ctx.pid, next);
      closeAllModals();
      toast(uiText("视图「{0}」已保存", name), 'green');
      ctx.switchView('c:' + v.id); // 保存成功自动切换到新视图
    } catch (e) {
      toast(uiText("视图保存失败：{0}", (e && e.message || e)), 'red'); // 会话态保留，本次会话内视图仍可用
    }
  }
}

/* ---------- 管理/设置弹窗（§2.2：阈值 + 视图重命名/删除 + 可见列勾选） ---------- */

function openManageViewsModal(ctx) {
  const bodyHost = h('div', null);
  modal({
    title: uiText('个人视图管理'), width: 560,
    body: [bodyHost],
    footer: [h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('关闭'))],
  });

  function renderBody() {
    const doc = ctx.prefsNow();
    bodyHost.innerHTML = '';

    /* ① 长期未推进阈值（1..365，默认 7；保存即 PUT stalledDays） */
    const daysIn = input({ type: 'number', value: String(doc.stalledDays) });
    daysIn.min = '1'; daysIn.max = '365'; daysIn.step = '1';
    daysIn.style.width = '110px';
    daysIn.setAttribute('aria-label', uiText('长期未推进阈值（天）'));
    const daysBtn = h('button', { class: 'btn sm', onclick: () => saveDays() }, uiText('保存阈值'));
    async function saveDays() {
      const n = Number(daysIn.value);
      if (!reqViewIntInRange(n, 1, 365)) { toast(uiText('停滞天数须为 1..365 的整数'), 'amber'); return; }
      try {
        await putReqViewPrefs(ctx.pid, Object.assign({}, doc, { stalledDays: n }));
        toast(uiText("阈值已保存（{0} 天）", n), 'green');
        ctx.setStalledDays(n); // 激活中的 stalled 视图会话态同步
        renderBody();
      } catch (e) { toast(uiText("阈值保存失败：{0}", (e && e.message || e)), 'red'); }
    }
    bodyHost.append(
      h('div', { style: 'font-size:13px;font-weight:600;margin-bottom:6px' }, uiText('长期未推进阈值')),
      h('div', { style: 'display:flex;align-items:center;gap:8px' }, daysIn, h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('天')), daysBtn),
      h('div', { class: 'hint', style: 'margin:6px 0 14px;line-height:1.7' },
        uiText('未终结且最近 N 天无任何更新的需求（编辑、状态流转、下发等都会刷新更新时间）')));

    /* ② 自定义视图列表（重命名/删除；删除需二次确认，confirmDlg 先例） */
    bodyHost.append(h('div', { style: 'font-size:13px;font-weight:600;margin-bottom:6px' },
      uiText("自定义视图（{0}/{1}）", doc.views.length, REQ_VIEW_MAX)));
    if (!doc.views.length) {
      bodyHost.append(h('div', { class: 'hint', style: 'margin-bottom:14px' }, uiText('暂无自定义视图——在列表工具栏点「保存当前为视图」创建。')));
    } else {
      const listHost = h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-bottom:14px;max-height:220px;overflow:auto' });
      doc.views.forEach(v => {
        const nameSpan = h('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: v.name }, v.name);
        const row = h('div', { style: 'display:flex;align-items:center;gap:8px' },
          nameSpan,
          ctx.currentKey() === 'c:' + v.id ? badge(uiText('当前'), 'cyan') : null,
          h('button', { class: 'btn sm ghost', onclick: () => startRename(row, nameSpan, v) }, uiText('重命名')),
          h('button', { class: 'btn sm ghost danger', onclick: () => confirmDelete(v) }, uiText('删除')));
        listHost.append(row);
      });
      bodyHost.append(listHost);
    }

    function startRename(row, nameSpan, v) {
      const editIn = input({ value: v.name });
      editIn.style.flex = '1';
      editIn.setAttribute('aria-label', uiText("重命名视图 {0}", v.name));
      const okBtn = h('button', { class: 'btn sm primary', onclick: () => doRename() }, uiText('确定'));
      const cancelBtn = h('button', { class: 'btn sm ghost', onclick: () => renderBody() }, uiText('取消'));
      nameSpan.replaceWith(editIn);
      row.querySelectorAll('button').forEach(b => { b.disabled = true; });
      row.append(okBtn, cancelBtn);
      editIn.focus();
      editIn.select();
      async function doRename() {
        const name = (editIn.value || '').trim();
        if (!name || name.length > 30) { toast(uiText('视图名称须为 1..30 字'), 'amber'); return; }
        if (doc.views.some(x => x.id !== v.id && x.name === name)) { toast(uiText('视图名称已存在'), 'amber'); return; }
        const views = doc.views.map(x => x.id === v.id ? Object.assign({}, x, { name }) : x);
        try {
          await putReqViewPrefs(ctx.pid, Object.assign({}, doc, { views }));
          toast(uiText("视图已重命名为「{0}」", name), 'green');
          if (ctx.refreshGroup) ctx.refreshGroup();
          renderBody();
        } catch (e) { toast(uiText("重命名失败：{0}", (e && e.message || e)), 'red'); }
      }
    }

    function confirmDelete(v) {
      confirmDlg({
        title: uiText('删除视图'), danger: true, okText: uiText('删除'),
        text: uiText("确定删除视图「{0}」？删除后不可恢复（不影响需求数据）。", v.name),
        onOk: async () => {
          const views = doc.views.filter(x => x.id !== v.id);
          try {
            await putReqViewPrefs(ctx.pid, Object.assign({}, doc, { views }));
            toast(uiText("视图「{0}」已删除", v.name), 'green');
            if (ctx.currentKey() === 'c:' + v.id) {
              ctx.switchView('none'); // 删除激活中的视图 → 退出个人视图（原位重建）
            } else {
              if (ctx.refreshGroup) ctx.refreshGroup();
              openManageViewsModal(ctx); // confirmDlg 已关闭全部弹窗，重开管理弹窗继续操作
            }
          } catch (e) {
            toast(uiText("删除失败：{0}", (e && e.message || e)), 'red');
            openManageViewsModal(ctx);
          }
        },
      });
    }

    /* ③ 可见列勾选（即时生效于当前会话；随自定义视图快照持久化，§2.4） */
    bodyHost.append(h('div', { style: 'font-size:13px;font-weight:600;margin-bottom:6px' }, uiText('可见列')));
    const curCols = ctx.columnsNow() || REQ_COL_KEYS.slice();
    const colHost = h('div', { style: 'display:flex;flex-wrap:wrap;gap:8px 16px;margin-bottom:6px' });
    REQ_COL_KEYS.forEach(k => {
      const cb = h('input', { type: 'checkbox', 'aria-label': uiText("显示列：{0}", REQ_COL_LABELS[k]) });
      cb.checked = curCols.includes(k);
      if (k === 'id') { cb.checked = true; cb.disabled = true; } // 锚列恒可见
      cb.addEventListener('change', () => {
        const cols = REQ_COL_KEYS.filter(x => {
          const el = colHost.querySelector('input[data-col="' + x + '"]');
          return x === 'id' || (el && el.checked);
        });
        ctx.setColumns(cols); // 原位重绘 drawRows，不重拉数据
      });
      cb.dataset.col = k;
      colHost.append(h('label', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12.5px;cursor:pointer' },
        cb, REQ_COL_LABELS[k] + (k === 'id' ? uiText('（恒可见）') : '')));
    });
    bodyHost.append(colHost,
      h('div', { class: 'hint', style: 'line-height:1.7' },
        uiText('列显隐即时生效于当前会话；「保存当前为视图」后随视图持久化，未保存刷新即回默认全量列。')));
  }
  renderBody();
}