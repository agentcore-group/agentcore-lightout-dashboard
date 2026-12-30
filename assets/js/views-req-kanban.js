/* ============================================================
   REQ-2026-1540：需求管理看板视图（只读浏览 + 详情跳转）
   契约：docs/design/2026-12-15-req-2026-1540-req-kanban-view.md
   REQ-2026-1627：列头折叠由 cancelled 单列推广为九列各自折叠态（colOpen 逐列布尔，默认态与改前一致：
   八列展开、cancelled 收起）；折叠仅留状态徽标+计数+箭头（min-width:120px），展开恢复 260px 列体与滚动；
   搜索/刷新原位重绘逐列保留、视图重建重置；零持久化（不写 localStorage/URL/hd-req-filter）；
   计数口径（statusCounts 随团队筛选）、看板只读语义与后端契约零改动。
   契约：docs/design/2026-12-20-req-2026-1627-kanban-column-collapse.md
   八列按流转顺序；数据 = GET /api/projects/:id/requirements/kanban（q 服务端、limit=1000、truncated 提示）；
   无拖拽/无批量勾选/无批量下发条/无状态写路径；视图切换复用段点击宿主原位重建先例（REQ-2026-1503）。
   REQ-2026-1537 合流适配（设计风险节 1，TL 定案）：工具栏不渲染刷新按钮（随列表侧一并省略），
   刷新收敛顶栏——挂载末尾 registerViewRefresh(wrap, doRefreshKanban)（reqList 注册式先例）。
   加载序：index.html 紧随 views-overview.js 之后——本文件顶层仅定义常量与函数，
   跨文件全局（mapLocalReq/taskMiniBadge/STATUS_COUNT_KEYS/emptyStatusCounts/sumStatusCounts/
   reqDetailPath/priTag/badge/icon/h/input/toast/Loading/ErrorState/emptyState/openCreateReq/openQueueModal/
   navigate/currentProject/…）均在事件回调或异步函数体内消费（页面加载完成后执行），
   与 reqList 消费 openQueueModal（views-queue.js，后加载）同一安全先例。
   ============================================================ */

/** 八列流转顺序（决策③）：与列表 segDefs 八态段顺序一致（cancelled 末列，列表不设段、行在「全部」可见）
    REQ-2026-1740：删 online 列（online 并入 done），余列序零改动 */
const KANBAN_COLUMN_ORDER = ['review', 'sent', 'designing', 'dev', 'deploy', 'test', 'done', 'cancelled'];
/** 单次拉取上限（与后端 zod 缺省/上限一致，显式传参防未来缺省漂移） */
const KANBAN_LIMIT = 1000;

/** REQ-2026-1540：视图切换 = 写视图偏好 + TAB 内容宿主原位重建（复用 REQ-2026-1503 段点击先例
 *  views-overview.js seg onclick）。保留项目页头/TAB 行/胶囊；不写 hd-req-filter、不改 URL
 *  （REQ-2026-1527 记忆语义与 ?filter= 深链白名单零改动）。
 *  双守卫：host 仍在 DOM + 发起视图仍挂载——异步 resolve 时用户已切走（旧 wrap 被上一次重建移除）
 *  则丢弃过期重建，防慢响应覆盖新视图（段点击先例 isConnected 守卫的加强版）。 */
function switchReqViewHost(fromWrap, pid, target, filterStatus, embedOpts) {
  if (!pid) return;
  writeReqViewPref(pid, target);
  const host = fromWrap.parentElement; // projectDetail 的 content 宿主
  const next = target === 'kanban'
    ? Views.reqKanban(filterStatus, embedOpts)
    : Views.reqList(filterStatus, embedOpts);
  Promise.resolve(next).then(el => {
    if (host && host.isConnected && fromWrap.isConnected) { host.innerHTML = ''; host.append(el); }
  });
}

Views.reqKanban = async function (filterStatus, embedOpts) {
  // 双保险归一（reqList 入口同式）；不参与看板数据过滤（恒八列全量），仅切回列表时透传（决策⑤）
  filterStatus = normalizeReqFilter(filterStatus || 'all');
  const wrap = h('div', null);

  const cur = currentProject();
  const projectId = cur ? cur.id : undefined;
  // 角色门控与 reqList 同式：浏览者全只读（写入口隐藏 + 常驻提示，文案逐字一致）
  const viewer = isViewerProject(cur);
  if (viewer) {
    wrap.append(h('div', { class: 'hint', style: 'margin-bottom:10px' },
      uiText('你是该项目的浏览者，仅可只读浏览')));
  }

  /* ===== 视图状态（全部闭包私有，视图重建即重置——除视图偏好外零持久化，设计 §2.6.2） ===== */
  let kanbanSeq = 0;         // 请求序号过期守卫（reqList pageSeq 先例）：快速连续搜索/刷新只落地最后一次
  let booted = false;        // 首次加载是否成功落地：失败首帧落 ErrorState（可重试），后续失败 toast + 保留已有看板
  // REQ-2026-1627：逐列展开态（1540 cancelledOpen 单布尔推广为 colOpen 对象）：
  // 七列默认展开、cancelled 默认收起（与改前默认态逐列一致，1540 决策③延续）；
  // REQ-2026-1740：删 online 键（online 并入 done，八列）；
  // 不持久化（零 localStorage/URL/hd-req-filter 写入）；搜索/刷新原位重绘逐列保留，视图重建闭包重置
  const colOpen = { review: true, sent: true, designing: true, dev: true, deploy: true, test: true, done: true, cancelled: false };
  let refreshing = false;    // 刷新防重入旗标（REQ-2026-1537 按钮移除后为唯一防重入机制，reqList 同式）
  let statusCounts = emptyStatusCounts(); // 八键归一落地（reqList absorbPage 同式：Number(v) || 0）
  let boardItems = [];       // 当前看板行（mapLocalReq 后；到达序 = 服务端 ORDER BY r.id DESC，与列表行序一致）
  let boardTotal = 0;        // q 过滤后总数（头行「共 N 张卡片」，对应列表分页条「共 N 条」口径）
  let boardTruncated = false; // 截断标志（total > items.length，设计 §3.2）

  // REQ-2026-1506：宿主 projectDetail 留存的需求管理 TAB 徽标 span（可选字段）；
  // 缺省/null 时跳过徽标回写（降级），仍同步 DB.projects，不报错
  const reqTabCntSpan = (embedOpts && embedOpts.reqTabCntSpan) || null;

  let team = reqTeamSel.get(projectId) || '';
  let projectTotal;
  const searchInput = input({ placeholder: uiText('搜索需求…'), 'aria-label': uiText('搜索看板需求'), id: 'req-kanban-search' });
  searchInput.style.paddingLeft = '32px';
  searchInput.value = embedOpts?.switchQuery || '';
  const copyBtn = h('button', { class: 'btn ghost', title: uiText('复制看板需求信息'), 'aria-label': uiText('复制看板需求信息'),
    disabled: true, onclick: async () => {
      const ok = await copyText(reqPageTsv(boardItems));
      toast(ok ? uiText("已复制看板 {0} 条需求", boardItems.length) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    } }, icon('hd-copy', 16));
  const columnButton = (label, open) => h('button', { class: 'btn sm', onclick: () => {
    KANBAN_COLUMN_ORDER.forEach(key => { colOpen[key] = open; });
    renderBoard();
  } }, label);
  reqToolbar({
    board: true, wrap, projectId, searchInput, copyBtn, team,
    options: [columnButton(uiText('展开全部列'), true), columnButton(uiText('收起全部列'), false)],
    onTeam: value => { team = value; clearTimeout(searchTimer); loadKanban(); },
    reset: () => {
      clearTimeout(searchTimer);
      reqPersonalSel.delete(projectId);
      reqTeamSel.delete(projectId);
      writeReqFilterMemory(projectId, 'all');
      syncReqFilterUrl(projectId, 'all');
      team = searchInput.value = '';
      filterStatus = 'all';
      loadKanban();
    },
    switchView: () => {
      clearTimeout(searchTimer);
      switchReqViewHost(wrap, projectId, 'list', filterStatus, { ...embedOpts, switchQuery: searchInput.value });
    },
  });

  /* ===== 看板头行：「共 N 张卡片」（q 过滤后 total）+ 截断 hint（仅 truncated=true 显示，文案锁定 §2.6.6） ===== */
  const totalSpan = h('span', { style: 'font-size:12.5px;color:var(--ink-2)' }, uiText('共 0 张卡片'));
  const truncHintEl = h('span', { class: 'hint', style: 'display:none' });
  const headRow = h('div', { style: 'display:flex;gap:10px;align-items:baseline;margin:0 0 10px;flex-wrap:wrap' },
    totalSpan, truncHintEl);

  const boardHost = h('div', null);
  wrap.append(headRow, boardHost);
  // 首帧加载中占位（app.js 对 Promise 视图 resolve 后才 paint，首帧即有数据或 ErrorState，无闪烁空窗）
  boardHost.append(Loading(uiText('需求看板加载中…')));

  /** 计数回写（REQ-2026-1506 单一实时源跨视图延续，设计 §2.6.7）：八键求和 → DB.projects.requirementCount + TAB 徽标；
      与 reqList updateCounts 同式，去掉段 span 分支（看板无分段行）。
      initial=true 仅用于首帧：徽标 span 尚未 paint（isConnected=false）属合法新节点，跳过门控直接写 */
  function updateKanbanCounts(initial) {
    if (team && projectTotal == null) return;
    const total = team ? projectTotal : sumStatusCounts(statusCounts); // 八键求和（含 cancelled），项目全量口径不随 q
    // 串项目守卫：只回写渲染时闭包捕获的 projectId，不读 state.projectId，防切项目后污染他项目
    if (projectId) {
      const p = DB.projects.find(x => x.id === projectId);
      if (p) p.requirementCount = total;
    }
    if (reqTabCntSpan && (initial || reqTabCntSpan.isConnected)) reqTabCntSpan.textContent = String(total);
  }

  /** 卡片（决策④五要素：编号/优先级徽标/标题/负责人/任务徽标）：整卡点击 navigate(reqDetailPath) 进详情，
      Enter/Space 键盘等价（table onRow 先例的卡片化）；无勾选/无写按钮/无拖拽属性（draggable 缺省 false）。
      看板行与列表共用悬停和键盘焦点样式。 */
  function kanbanCard(r) {
    const card = h('div', {
      role: 'button', tabindex: '0',
      'aria-label': uiText("需求 {0}：{1}，进入详情", r.id, r.title),
      class: 'kanban-item',
      onclick: () => navigate(reqDetailPath(r)),
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); navigate(reqDetailPath(r)); } },
    },
      // 行1：需求编号（mono 12px 单行不折行）+ 右端优先级徽标（priTag 既有 P0/P1/P2 样式）
      h('div', { style: 'display:flex;align-items:center;gap:6px' },
        h('span', { style: 'font-family:var(--mono);font-size:12px;color:var(--ink-2);white-space:nowrap;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis' }, r.id),
        h('span', { style: 'flex:none;display:inline-flex' }, priTag(r.priority))),
      // 行2：标题（13px/500 两行截断，全文挂 title 悬浮；长标题不逐字竖排，1442 先例精神）
      h('div', { title: r.title,
        style: 'font-size:13px;font-weight:500;color:var(--text-title);line-height:1.5;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;overflow-wrap:anywhere' }, r.title),
      // 行3：负责人（省略号；REQ-2026-1556 改显 ownerDisplayName 姓名优先、原值兜底，title 悬浮同口径，
      // mapLocalReq 已兜底「—」）+ 任务状态小徽标（列表同款函数/文案/色调，不可点击仅 title 提示）
      h('div', { style: 'display:flex;align-items:center;gap:6px' },
        h('span', { style: 'flex:1;min-width:0;font-size:12px;color:var(--ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: r.ownerDisplayName }, r.ownerDisplayName),
        h('span', { style: 'flex:none;display:inline-flex' }, taskMiniBadge(r))));
    return card;
  }

  /** 列（设计 §2.6.4；REQ-2026-1627 推广为九列统一折叠）：列头 = 状态徽标（REQ_STATUS label/tone 同源）
      + statusCounts 计数（项目维度，不随搜索/折叠变化）；八列列头均可点击展开/收起
      （role=button + tabindex=0 + Enter/Space 键盘等价，aria-expanded 与实际态同步，
      aria-label/title 按 REQ_STATUS 各列 label 生成；展开态不持久化）。
      折叠列仅渲染列头（徽标+计数+箭头，min-width:120px）；展开列 260px + 列体纵向滚动，
      空列显「暂无需求」轻量占位（1540 cancelled 折叠先例逐列推广，交互/文案范式不变） */
  function kanbanColumn(key, rows) {
    const meta = REQ_STATUS[key] || { label: key, tone: 'gray' };
    const expanded = colOpen[key] !== false; // 八列各自折叠态；未知键防御回落展开（与改前八列恒展开同语义）
    const cntSpan = h('span', { style: 'font-family:var(--mono);font-size:11px;color:var(--ink-3)' },
      String(Number(statusCounts[key]) || 0));
    const headChildren = [badge(meta.label, meta.tone), cntSpan];
    const headAttrs = { style: 'display:flex;align-items:center;gap:6px' };
    // 折叠箭头（panel collapsible 先例）：收起态 rotate(-90deg)，动效仅响应用户点击
    const chev = icon('hd-chevron', 16);
    chev.style.cssText = 'flex:none;color:var(--ink-3);transition:transform .18s;transform:' + (expanded ? 'rotate(0deg)' : 'rotate(-90deg)');
    headChildren.push(chev);
    headAttrs.style += ';cursor:pointer';
    headAttrs.role = 'button';
    headAttrs.tabindex = '0';
    headAttrs['aria-expanded'] = expanded ? 'true' : 'false';
    headAttrs['aria-label'] = uiText("{0}需求列", (expanded ? uiText('收起') : uiText('展开')) + meta.label);
    headAttrs.title = expanded ? uiText("点击收起{0}需求列", meta.label) : uiText("点击展开{0}需求列", meta.label);
    // 只替换当前列，保留其他列的位置与滚动状态。
    const toggle = () => {
      colOpen[key] = !expanded;
      const next = kanbanColumn(key, rows);
      col.replaceWith(next);
      next.firstElementChild.focus({ preventScroll: true });
      next.firstElementChild.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    headAttrs.onclick = toggle;
    headAttrs.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } };
    const col = h('div', { class: 'kanban-column', style: expanded ? 'width:260px' : 'min-width:120px' },
      h('div', headAttrs, ...headChildren));
    if (expanded) {
      // 列体独立纵向滚动（列头恒可见）；卡片序 = items 过滤到该列后的到达序（服务端 id DESC）
      const body = h('div', { class: 'kanban-items' });
      if (rows.length) rows.forEach(r => body.append(kanbanCard(r)));
      else body.append(h('div', { style: 'font-size:12px;color:var(--ink-3);padding:8px 4px' }, uiText('暂无需求')));
      col.append(body);
    }
    return col;
  }

  /** 看板主体原位重绘（搜索/刷新/八列列头展开收起共用；保留 colOpen 逐列当前态，REQ-2026-1627）：
      total=0 → 整体 emptyState（toolbar/头行保留）；八列横向滚动容器承接窄屏（不压缩列、不折行，1442/1443/1486 先例） */
  function renderBoard() {
    boardHost.innerHTML = '';
    if (!projectId) { boardHost.append(emptyState(uiText('请先选择产线'))); return; }
    if (boardTotal === 0) { boardHost.append(emptyState(uiText('没有符合条件的需求'))); return; }
    const cols = h('div', { class: 'kanban-lanes' });
    KANBAN_COLUMN_ORDER.forEach(key => {
      cols.append(kanbanColumn(key, boardItems.filter(r => r.status === key)));
    });
    boardHost.append(h('div', { class: 'kanban-scroll', role: 'region', 'aria-label': uiText('各状态需求') }, cols));
  }

  /** 看板通道（唯一卡片数据源，设计 §2.6.2）：q 服务端 ILIKE code/title/owner 与列表同口径，limit=1000；
      kanbanSeq + wrap.isConnected 双过期守卫——过期响应/视图已离开静默丢弃（不写死节点、不 toast）。
      首帧例外：wrap 尚未挂载（宿主 await resolve 后才 append），isConnected=false 属合法新节点，
      仅 seq 守卫（reqList 首帧 pageJob 同语义；updateKanbanCounts(initial) 同款论证）。
      首帧失败落 ErrorState（可重试）；已有看板时失败 toast 保留现状不清空 */
  async function loadKanban() {
    if (!projectId) return false;
    const seq = ++kanbanSeq;
    const kw = (searchInput.value || '').trim();
    let res;
    try {
      res = await API.requirementsKanban(projectId, { q: kw || undefined, team: team || undefined, limit: KANBAN_LIMIT });
    } catch (e) {
      if (seq !== kanbanSeq || (booted && !wrap.isConnected)) return false; // 过期/视图已离开：静默丢弃
      if (!booted) {
        boardHost.innerHTML = '';
        boardHost.append(ErrorState({ title: uiText('需求看板加载失败'), detail: e.message, onRetry: () => loadKanban() }));
      } else {
        toast(uiText("加载需求看板失败：{0}", e.message), 'red'); // 已有看板保留不清空，可重试
      }
      return false;
    }
    if (seq !== kanbanSeq || (booted && !wrap.isConnected)) return false;
    // 落地：八键归一（reqList absorbPage 同式）+ items mapLocalReq（与列表行同构，零改动消费）
    const sc = emptyStatusCounts();
    if (res.statusCounts) STATUS_COUNT_KEYS.forEach(k => { sc[k] = Number(res.statusCounts[k]) || 0; });
    statusCounts = sc;
    boardItems = (res.items || []).map(mapLocalReq);
    copyBtn.disabled = !boardItems.length;
    boardTotal = Number(res.total) || 0;
    boardTruncated = !!res.truncated;
    booted = true;
    renderBoard();
    // 头行：q 过滤后 total（随搜索变化）+ 截断 hint（文案锁定设计 §2.6.6，⚠ 前缀）
    totalSpan.textContent = uiText("共 {0} 张卡片", boardTotal);
    if (boardTruncated) {
      truncHintEl.textContent = uiText("⚠ 匹配需求共 {0} 条，超出单次展示上限 1000 条，仅显示编号最新的 1000 条；可用搜索缩小范围，或切回列表视图分页浏览全部", boardTotal);
      truncHintEl.style.display = '';
    } else {
      truncHintEl.style.display = 'none';
    }
    updateKanbanCounts(); // TAB 徽标 + DB.projects 回写（设计 §2.6.7，异步路径走 isConnected 死节点守卫）
    return true;
  }

  /** 刷新（REQ-2026-1537 合流适配：无工具栏按钮/spinner 逻辑，注册顶栏刷新入口；reqList doRefresh 同式）：
      保留当前搜索关键词重拉双通道；refreshing 旗标防重入；成功不弹 toast，
      wrap.isConnected 守卫下同步顶栏「已更新」时刻（markDataSynced，1537 同款）。
      看板通道失败由 loadKanban 内部 toast（已有看板保留）；缓存通道失败向上抛 → 此处提示 */
  async function doRefreshKanban() {
    if (refreshing) return;
    // projectId 用渲染时捕获的闭包值，避免请求期间切换项目造成串项目污染
    if (!projectId) { toast(uiText('请先选择产线'), 'amber'); return; }
    refreshing = true;
    try {
      const boardJob = loadKanban(); // 看板通道：搜索词闭包实时读取（保留）；自带序号守卫与失败 toast
      // 缓存维护通道：无参全量重拉 → wrap.isConnected 守卫后原地 splice 保持引用同一性（reloadReqs 同式）；
      // 看板行绝不合并进 DB.requirements（列表缓存契约逐字保留：兼容模式 ≤200 行、分页行不合并）
      const local = await API.listRequirements(projectId);
      if (wrap.isConnected) {
        projectTotal = local.total;
        const items = (local.items || []).map(mapLocalReq);
        scopedReqs.splice(0, scopedReqs.length, ...items);
      }
      await boardJob;
      // 刷新成功后同步顶栏/紧凑侧栏「已更新」时刻（markDataSynced 同源）；
      // typeof 守卫沿用视图内先例（app.js 后加载）；wrap.isConnected 防视图已离开仍写时刻
      if (wrap.isConnected && typeof markDataSynced === 'function') markDataSynced();
    } catch (e) {
      toast(uiText("刷新看板失败：{0}", e.message), 'red'); // 已有看板保留不清空，可立即重试
    } finally {
      refreshing = false;
    }
  }

  // 搜索 300ms 防抖重拉（reqList 同式）：q 下推服务端；kanbanSeq 守卫保证快速输入只落地最后一次；
  // 搜索改变头行 total 与列内卡片，不改变列头计数（statusCounts 随团队筛选）；切换视图保留搜索词
  let searchTimer = null;
  searchInput.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { loadKanban(); }, 300);
  });

  /* ===== 首帧双通道并行（reqList 双通道先例同式）：缓存维护通道维护 DB.requirements（无参兼容模式），
     看板通道提供卡片数据；各自独立守卫互不阻塞；看板行绝不合并进 DB.requirements =====
     REQ-2026-1719（设计 §6.2）：首帧只等看板通道（卡片数据），缓存维护通道后台到达后原地 splice + 徽标回写 */
  let localItems = [];
  let fullJob = null;
  if (projectId) {
    fullJob = API.listRequirements(projectId)
      .then(local => { projectTotal = local.total; localItems = (local.items || []).map(mapLocalReq); })
      .catch(() => { /* 缓存通道失败静默：不阻塞看板（reqList localError 先例同式） */ });
    await loadKanban();
  } else {
    renderBoard(); // 无项目：看板主体空态（设计 §2.6.6），不发起任何请求
  }
  DB.requirements = localItems;
  const scopedReqs = DB.requirements; // 缓存引用同一性（reloadReqs 原地 splice 契约，1032 先例）

  // REQ-2026-1719（设计 §6.2）：缓存维护通道晚到回调——原地 splice + 徽标回写（updateKanbanCounts 读看板通道
  // statusCounts，首帧已校正；此处回写为同值幂等）。守卫与 reqList 同式：renderSeq 变化或 wrap 脱离 content
  // 宿主 → 丢弃；首帧 paint 前合法新节点不误判。看板行绝不合并进 DB.requirements 的契约逐字保留
  if (fullJob) {
    const kanbanViewSeq = renderSeq;
    fullJob.then(() => {
      if (renderSeq !== kanbanViewSeq || !wrap.parentElement) return;
      scopedReqs.splice(0, scopedReqs.length, ...localItems);
      updateKanbanCounts(!wrap.isConnected);
    });
  }

  // 首帧计数校正（reqList updateCounts(true) 同式）：initial=true 跳过 isConnected 门控（新节点尚未 paint）
  updateKanbanCounts(true);
  // REQ-2026-1537 合流适配（TL 定案，设计风险节 1）：注册视图级刷新入口——顶栏/紧凑侧栏刷新走
  // doRefreshKanban 原位刷新（保留搜索词、计数原位更新、防重入）；typeof 守卫沿用视图内 markDataSynced 先例
  if (typeof registerViewRefresh === 'function') registerViewRefresh(wrap, doRefreshKanban);
  return wrap;
};
