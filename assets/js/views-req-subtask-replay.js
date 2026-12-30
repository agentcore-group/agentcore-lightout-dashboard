/* ============================================================
   视图：需求管理 · 子任务指派回放（REQ-2026-1758，只读抽屉）
   执行记录区「按子任务ID回放」：以指派事件为单位回放同一子任务 ID 的历次派发/改派/接管，
   逐段还原当时标题/角色/Agent ID，分段展示等待/执行时长；实例心跳与任务进度心跳分列标注互不混用（AC2）；
   缺证据一律「未知」（不 0、不推断、不造数，AC3）；乱序/重复由后端冻结规则去重排序（AC4）；
   抽屉内「复制排障摘要」输出脱敏纯文本（结构化字段白名单，AC5，口径与 REQ-2026-1756 同源）。
   数据源：GET /api/requirements/:idOrCode/subtask-replay（be-impl 冻结契约，只读零写）。
   范式复用：
   - 弹层 = Drawer（components.js 既有右侧抽屉：modal-root 独立堆叠层，不受详情 2.5s 轮询重绘影响；
     role=dialog+aria-label、Esc 关最上层、关闭按钮、焦点圈禁/还原、_hdOnRemove 清理均为既有能力）；
   - 分段折叠 = roundBlock 范式（role=button/tabindex=0/aria-expanded/Enter+Space toggle，
     views-req-rounds.js roundBlock 先例）；
   - 缓存 = reqRoundDetailCache 范式模块级 Map（taskId 键控；切换需求/任务失效）；
   - 懒加载 = 入口点击才发起首个请求（打开=page 1，「加载更多」翻页追加，total 边界停用），
     详情首屏零新增请求、零新增轮询定时器（obsRecentProgress 快照语义，AC6）；
   - 时长格式化 = spFmtDur 同款（views-stage-pipeline.js，null 防御在前：null→「未知」绝不显 0）。
   入口按钮在 views-req-team-task.js teamTaskBlock 任务 ID 行（additive）；
   localStorage 'hd-subtask-replay-disabled'==='1' 时入口不渲染（AC11 前端独立开关，
   与后端 env HD_SUBTASK_REPLAY_DISABLED 停用开关相互独立）。
   ============================================================ */

/** boundaryKind → 中文标签（冻结：create=初始指派 / reassign=改派 / takeover=接管） */
function subtaskReplayBoundaryLabel(kind) {
  return kind === 'reassign' ? uiText('改派') : kind === 'takeover' ? uiText('接管') : uiText('初始指派');
}

/** boundaryKind → 徽标色调（既有 CSS token，无新色板） */
const SUBTASK_REPLAY_BOUNDARY_TONE = { create: 'cyan', reassign: 'amber', takeover: 'purple' };

/** 模块级缓存（reqRoundDetailCache 范式）：taskId → { reqId, pages, total, degradedNote, expanded }。
    pages = 已加载页数组（每项 { page, subtasks }）；expanded = 分段折叠记忆（subTaskId:index → bool）。
    切换需求（entry.reqId 不符）/切换任务（taskId 键不同）即失效；重开命中缓存直接渲染零请求。
    不进入 2.5s 轮询、零新增定时器；手动「刷新」重拉当前页更新缓存。 */
const reqSubtaskReplayCache = new Map();

/** 分页页大小（后端 zod 1..50 缺省 10；前端固定 10，按子任务分页） */
const SUBTASK_REPLAY_PAGE_SIZE = 10;

/** null/缺失 → 「未知」（AC3：不 0、不推断、不造数；obsNum 纪律，文案按本需求冻结口径） */
function replayUnknown(v) { return (v == null || v === '') ? uiText('未知') : String(v); }

/** 时长显示：null/非数值 → 「未知」（绝不显 0）；数值 → spFmtDur 同款格式化（向下取整到秒） */
function replayDurText(ms) {
  return (typeof ms === 'number' && Number.isFinite(ms)) ? spFmtDur(ms) : uiText('未知');
}

/** 时间三元组显示：beijing 优先；缺失/解析失败（beijing=null）→ 「未知」（raw 经 title 悬浮可追溯） */
function replayTimeText(t) { return (t && t.beijing) ? t.beijing : uiText('未知'); }

/** 时间三元组 title 悬浮：raw 原文 + ISO（AC3 可追溯原始时间/时区）；缺失如实说明 */
function replayTimeTitle(t) {
  if (!t || !t.raw) return uiText('原始时间缺失（未知）');
  return uiText("原始时间：{0}{1}", t.raw, (t.iso ? '\nISO（UTC）：' + t.iso : uiText('\nISO：未知（原始时间解析失败）')));
}

/** AC5 脱敏排障摘要（纯文本，结构化字段白名单）：
    行 1『需求编号：<code>』、行 2『任务 ID：<taskId>』（与 REQ-2026-1756 口径同源）；
    其后按已加载子任务逐段追加结构化行：
    『子任务 <subTaskId> 指派 #<n>（<初始指派|改派|接管>）：标题=<title|未知> 角色=<roleLabel|未知>
      Agent=<agentId|未知> 指派=<北京时间|未知> 等待=<时长|未知> 执行=<时长|未知>』
    与关键事件行（北京时间 + 中文标签 + attempts，attempts 缺失不追加）。
    仅结构化字段白名单：不含自由文本 reason、不含凭证/token/密钥/内网敏感地址。
    与 1756 差异：多行结构化摘要 vs 两行固定（写入 MR 描述）。 */
function buildSubtaskReplaySummary(reqCode, taskId, subtasks) {
  const lines = [uiText("需求编号：{0}", replayUnknown(reqCode)), uiText("任务 ID：{0}", replayUnknown(taskId))];
  for (const st of (subtasks || [])) {
    if (!st || typeof st !== 'object') continue;
    for (const seg of (st.segments || [])) {
      if (!seg || typeof seg !== 'object') continue;
      lines.push(uiText("子任务 {0} 指派 #{1}（{2}）：标题={3} 角色={4} Agent={5} 指派={6} 等待={7} 执行={8}", replayUnknown(st.subTaskId), seg.index, subtaskReplayBoundaryLabel(seg.boundaryKind), replayUnknown(seg.titleAtAssignment), replayUnknown(seg.roleLabel), replayUnknown(seg.agentId), replayTimeText(seg.assignmentAt), replayDurText(seg.waitingMs), replayDurText(seg.executionMs)));
      for (const ev of (seg.events || [])) {
        if (!ev || typeof ev !== 'object') continue;
        let line = replayTimeText(ev.at) + ' ' + replayUnknown(ev.label || ev.type);
        const attempts = ev.content ? ev.content.attempts : null;
        if (typeof attempts === 'number' && Number.isFinite(attempts)) line += ' attempts=' + attempts;
        lines.push(line);
      }
    }
  }
  return lines.join('\n');
}

/** 事件时间线白名单内容短注（仅后端白名单结构化字段；reason 短文截断，全文进 title；
    自由文本诊断字段后端已剥离，前端不再消费任何白名单外键） */
function replayEventContentNote(content) {
  if (!content || typeof content !== 'object') return null;
  const parts = [];
  if (typeof content.title === 'string' && content.title !== '') parts.push(uiText("标题={0}", content.title));
  if (content.assignedTo && typeof content.assignedTo === 'object' && content.assignedTo.displayName) {
    parts.push(uiText("指派给 {0}", content.assignedTo.displayName));
  }
  if (typeof content.attempts === 'number' && Number.isFinite(content.attempts)) parts.push('attempts=' + content.attempts);
  if (typeof content.version === 'number' && Number.isFinite(content.version)) parts.push('version=' + content.version);
  let reasonTitle = null;
  if (typeof content.reason === 'string' && content.reason !== '') {
    reasonTitle = content.reason;
    parts.push(content.reason.length > 80 ? content.reason.slice(0, 80) + '…' : content.reason);
  }
  if (!parts.length) return null;
  return h('span', { class: 'dim', style: 'font-size:11.5px;word-break:break-all', title: reasonTitle }, parts.join(' · '));
}

/** 打开「按子任务ID回放」只读抽屉（入口点击才发起首个请求；缓存命中零请求）。
    req = 视图同构需求（req.id 即需求编号 code）；taskId = 团队任务 ULID。 */
function openSubtaskReplayDialog(req, taskId) {
  const reqCode = req ? req.id : null;
  const tid = taskId || (req ? req.teamTaskId : null) || null;
  if (!tid) { toast(uiText('暂无团队任务，无法回放子任务指派'), 'amber'); return null; }

  // 切换需求/任务失效：缓存 entry.reqId 不符 → 清除重取（taskId 键天然隔离不同任务）
  let entry = reqSubtaskReplayCache.get(tid);
  if (entry && entry.reqId !== reqCode) { reqSubtaskReplayCache.delete(tid); entry = null; }
  if (!entry) {
    entry = { reqId: reqCode, taskId: tid, pages: [], total: 0, degradedNote: null, expanded: new Map() };
    reqSubtaskReplayCache.set(tid, entry);
  }

  // 对话框实例态（错误/停用/加载不缓存：重开按缓存数据渲染，失败可重试）
  let loading = false;
  let error = null;         // { message, page }（请求失败 → 抽屉内错误块 + 重试）
  let disabledNote = null;  // detail 含「已停用」→ 停用说明（不报错，AC11）
  let closed = false;
  // 详情页 AbortController（离开详情/切换需求 abort 在途回放请求；AbortError 静默丢弃）
  const signal = (typeof reqDetailAbort !== 'undefined' && reqDetailAbort) ? reqDetailAbort.signal : undefined;

  const bodyHost = h('div');
  const items = () => entry.pages.reduce((acc, p) => acc.concat(p.subtasks || []), []);

  /** total 收缩防御：刷新后已加载条目超出 total → 自尾部裁剪（不造数、不残留过期页） */
  function trimToTotal() {
    let count = items().length;
    while (count > entry.total && entry.pages.length > 0) {
      const last = entry.pages[entry.pages.length - 1];
      const over = count - entry.total;
      if ((last.subtasks || []).length > over) { last.subtasks = last.subtasks.slice(0, last.subtasks.length - over); count = entry.total; }
      else { count -= (last.subtasks || []).length; entry.pages.pop(); }
    }
  }

  /** 拉取指定页（单飞防并发；打开=page 1 / 加载更多=下一页追加 / 刷新=重拉当前页替换）。
      await 后复核 closed + bodyHost.isConnected（弹层已关/宿主脱离 → 静默丢弃，不写缓存）。 */
  async function loadPage(page) {
    if (loading || closed) return;
    loading = true; error = null; disabledNote = null;
    draw();
    try {
      const r = await API.getSubtaskReplay(reqCode, tid, null, page, SUBTASK_REPLAY_PAGE_SIZE,
        signal ? { signal } : undefined);
      if (closed || !bodyHost.isConnected) return;
      entry.pages[page - 1] = { page, subtasks: Array.isArray(r.subtasks) ? r.subtasks : [] };
      if (entry.pages.length > page) entry.pages.length = page;
      entry.total = (typeof r.total === 'number' && Number.isFinite(r.total)) ? r.total : 0;
      entry.degradedNote = (typeof r.degradedNote === 'string' && r.degradedNote !== '') ? r.degradedNote : null;
      trimToTotal();
    } catch (e) {
      if (closed || !bodyHost.isConnected || (e && e.aborted)) return;
      const msg = String((e && e.message) || uiText('回放加载失败'));
      if (msg.indexOf(uiText('已停用')) !== -1) disabledNote = msg;
      else error = { message: msg, page };
    } finally {
      loading = false;
      if (!closed && bodyHost.isConnected) draw();
    }
  }

  /** 复制排障摘要：copyText 一次写入纯文本；成功/失败 toast 双态走 copyText 返回值
      （1756 口径逐字：green 含「已复制」/ red『复制失败，请手动复制』） */
  async function doCopy() {
    const text = buildSubtaskReplaySummary(reqCode, tid, items());
    const ok = await copyText(text);
    toast(ok ? uiText('已复制排障摘要') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
  }

  /* ---------- 分段块（roundBlock 折叠范式：role=button/tabindex=0/aria-expanded/Enter+Space） ---------- */

  /** 分段展开体：当时标题/角色/Agent ID/指派人/操作人/指派类型/指派时间（title 含 raw+ISO）/
      等待时长/执行时长（spFmtDur 同款 + note；null→「未知」）/实例心跳首末（来源=平台恢复事件）/事件时间线 */
  function segBody(seg) {
    const row = (label, valueNode) => h('div', { style: 'display:flex;gap:6px;font-size:12.5px;line-height:1.7' },
      h('span', { class: 'dim', style: 'flex:none;min-width:96px' }, label), valueNode);
    const txt = (s, mono) => h('span', { class: mono ? 'mono' : null, style: 'word-break:break-all' }, s);
    const timeSpan = t => h('span', { class: 'mono', title: replayTimeTitle(t) }, replayTimeText(t));
    const durNode = (ms, note) => h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
      h('span', { class: 'mono' }, replayDurText(ms)),
      note ? h('span', { class: 'dim', style: 'font-size:11.5px' }, note) : null);
    const assigneeName = seg.assignee ? (seg.assignee.displayName || seg.assignee.userId || uiText('未知')) : uiText('未知');
    const actorName = seg.actor ? (seg.actor.displayName || seg.actor.actorId || uiText('未知')) : uiText('未知');
    const hbRow = (label, t) => row(label, h('span', { style: 'display:inline-flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
      timeSpan(t), h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('（来源：平台恢复事件）'))));
    const events = Array.isArray(seg.events) ? seg.events : [];
    return h('div', { style: 'display:flex;flex-direction:column;gap:2px' },
      row(uiText('当时标题'), txt(replayUnknown(seg.titleAtAssignment))),
      row(uiText('角色'), txt(replayUnknown(seg.roleLabel))),
      row('Agent ID', txt(replayUnknown(seg.agentId), true)),
      row(uiText('指派人'), txt(assigneeName)),
      row(uiText('操作人'), txt(actorName)),
      row(uiText('指派类型'), txt(subtaskReplayBoundaryLabel(seg.boundaryKind))),
      row(uiText('指派时间'), timeSpan(seg.assignmentAt)),
      row(uiText('等待时长'), durNode(seg.waitingMs, seg.waitingNote)),
      row(uiText('执行时长'), durNode(seg.executionMs, seg.executionNote)),
      // 实例心跳（段内 subtask_fallback_recovered reason=agent_heartbeat_seen 首次/最近）——
      // 与子任务头部「任务进度心跳（来源：任务快照）」分列标注，互不混用（AC2）
      hbRow(uiText('实例心跳（首次）'), seg.instanceHeartbeatFirstAt),
      hbRow(uiText('实例心跳（最近）'), seg.instanceHeartbeatLastAt),
      h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px' }, uiText('事件时间线（来源：AgentTeams 事件流）')),
      events.length
        ? h('div', { style: 'display:flex;flex-direction:column;gap:2px' },
            events.map(ev => h('div', { style: 'display:flex;gap:8px;font-size:12px;line-height:1.6;align-items:baseline' },
              h('span', { class: 'mono dim', style: 'flex:none', title: replayTimeTitle(ev.at) }, replayTimeText(ev.at)),
              h('span', { style: 'flex:none;font-weight:600' }, replayUnknown(ev.label || ev.type)),
              replayEventContentNote(ev.content))))
        : h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无事件记录')));
  }

  /** 单个指派分段块：头元素常驻（展开/收起仅重建展开宿主，键盘焦点不丢失——roundBlock 同款范式）；
      折叠态记忆 entry.expanded（subTaskId:index 键控）——「加载更多」追加/刷新重绘不重置已展开态 */
  function segmentBlock(st, seg) {
    const key = st.subTaskId + ':' + seg.index;
    const isOpen = () => entry.expanded.has(key) ? entry.expanded.get(key) : true;
    const segBodyHost = h('div', { style: 'padding:0 10px 8px' });
    let chev = icon(isOpen() ? 'hd-chevron-up' : 'hd-chevron', 16);
    function drawSegBody() {
      segBodyHost.replaceChildren();
      segBodyHost.style.display = isOpen() ? '' : 'none';
      if (isOpen()) segBodyHost.append(segBody(seg));
    }
    function toggle() {
      entry.expanded.set(key, !isOpen());
      head.setAttribute('aria-expanded', String(isOpen()));
      const fresh = icon(isOpen() ? 'hd-chevron-up' : 'hd-chevron', 16);
      chev.replaceWith(fresh); chev = fresh;
      drawSegBody();
    }
    const head = h('div', {
      role: 'button', tabindex: '0', 'aria-expanded': String(isOpen()),
      title: uiText("展开/收起指派 #{0}", seg.index),
      style: 'display:flex;align-items:center;gap:8px;padding:8px 10px;cursor:pointer;flex-wrap:wrap',
      onclick: toggle,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
    },
      chev,
      h('span', { style: 'font-weight:600;font-size:12.5px' }, uiText("指派 #{0}", seg.index)),
      badge(subtaskReplayBoundaryLabel(seg.boundaryKind), SUBTASK_REPLAY_BOUNDARY_TONE[seg.boundaryKind] || 'gray'),
      h('span', { class: 'mono dim', style: 'font-size:11.5px', title: replayTimeTitle(seg.assignmentAt) },
        replayTimeText(seg.assignmentAt)));
    drawSegBody();
    return h('div', { style: 'border-top:1px dashed var(--line)' }, head, segBodyHost);
  }

  /** 子任务分组：头部 = currentTitle + 状态徽标 + subTaskId copyChip + 任务进度心跳行（来源=任务快照） */
  function subtaskGroup(st) {
    const tone = (typeof SP_SUBTASK_TONE !== 'undefined' && SP_SUBTASK_TONE[st.currentStatus]) || 'gray';
    const hb = st.taskProgressHeartbeat;
    return h('div', { style: 'border:1px solid var(--line);border-radius:8px;margin-top:10px;background:var(--bg1)' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:8px 10px' },
        h('span', { style: 'font-weight:600;font-size:13px;word-break:break-all' }, replayUnknown(st.currentTitle)),
        badge(st.currentStatusLabel || st.currentStatus || uiText('未知'), tone),
        copyChip(st.subTaskId)),
      // 任务进度心跳（快照 lastHeartbeatAt，子任务级）——与分段内实例心跳分列标注互不混用（AC2）
      h('div', { class: 'dim', style: 'display:flex;gap:6px;align-items:baseline;font-size:12px;padding:0 10px 8px;flex-wrap:wrap' },
        h('span', null, uiText('任务进度心跳：')),
        h('span', { class: 'mono', title: replayTimeTitle(hb) }, replayTimeText(hb)),
        h('span', { style: 'font-size:11.5px' }, uiText('（来源：任务快照）'))),
      (st.segments || []).map(seg => segmentBlock(st, seg)));
  }

  /** 抽屉体原位重绘（头部动作行 + 降级/停用/错误/加载/空态 + 子任务分组 + 加载更多）。
      折叠态经 entry.expanded 记忆，重绘不重置；按钮 disabled 随 loading/total 边界同步 */
  function draw() {
    const loaded = items();
    const hasMore = loaded.length < entry.total;
    const copyBtn = h('button', {
      class: 'btn sm', type: 'button',
      title: uiText('复制脱敏排障摘要（纯文本，结构化字段白名单，不含凭证与自由文本原因）'),
      'aria-label': uiText('复制排障摘要'),
      onclick: () => doCopy(),
    }, icon('hd-copy', 14), uiText('复制排障摘要'));
    const refreshBtn = h('button', {
      class: 'btn sm ghost', type: 'button', disabled: loading ? true : null,
      title: uiText('重新拉取当前页（只读，不新增轮询）'), 'aria-label': uiText('刷新回放'),
      onclick: () => { if (!loading) loadPage(Math.max(1, entry.pages.length)); },
    }, icon('hd-refresh', 14), uiText('刷新'));
    const kids = [
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px' },
        h('span', { class: 'dim', style: 'font-size:12px;flex:none' }, uiText('任务 ID')),
        copyChip(tid),
        h('span', { class: 'spacer' }),
        copyBtn, refreshBtn),
    ];
    // degradedNote 非空 → 顶部如实展示截断说明（不隐瞒数据边界）
    if (entry.degradedNote) {
      kids.push(h('div', { role: 'status', style: 'color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all;margin-bottom:8px' },
        entry.degradedNote));
    }
    // 停用态（detail 含「已停用」）：显示停用说明不报错（AC11 后端开关；无重试入口）
    if (disabledNote) {
      kids.push(h('div', { role: 'status', style: 'color:var(--ink2);font-size:12.5px;line-height:1.7;padding:10px 12px;border:1px dashed var(--line);border-radius:6px' },
        disabledNote, h('div', { class: 'dim', style: 'font-size:12px;margin-top:4px' },
          uiText('回放接口已停用（HD_SUBTASK_REPLAY_DISABLED）；既有观测面板与轮次视图不受影响'))));
    }
    // 错误态：抽屉内错误块 + 重试（roundBlock detailErrors 范式；重试重拉失败页）
    if (error) {
      kids.push(h('div', { role: 'alert', style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;color:var(--amber);font-size:12.5px;line-height:1.6;padding:10px 12px;border:1px solid var(--line);border-radius:6px;margin-bottom:8px' },
        h('span', { style: 'flex:1;min-width:200px;word-break:break-all' }, uiText("回放加载失败：{0}", error.message)),
        h('button', { class: 'btn sm', type: 'button', onclick: () => { const p = error.page; error = null; loadPage(p); } }, uiText('重试'))));
    }
    if (loading && loaded.length === 0) {
      kids.push(h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 回放加载中…')));
    }
    if (!loading && !error && !disabledNote && entry.pages.length > 0 && loaded.length === 0) {
      kids.push(emptyState(uiText('暂无子任务回放记录')));
    }
    loaded.forEach(st => kids.push(subtaskGroup(st)));
    // 底部翻页：「加载更多」追加不重置已展开态；total 边界停用
    if (entry.pages.length > 0 && !disabledNote) {
      kids.push(h('div', { style: 'display:flex;align-items:center;gap:10px;margin-top:10px' },
        h('button', {
          class: 'btn sm', type: 'button', disabled: (!hasMore || loading) ? true : null,
          'aria-label': uiText('加载更多子任务'),
          onclick: () => { if (!loading && hasMore) loadPage(entry.pages.length + 1); },
        }, uiText('加载更多')),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("已加载 {0} / {1} 个子任务", loaded.length, entry.total))));
    }
    bodyHost.replaceChildren(...kids);
  }

  // Drawer 既有能力：role=dialog+aria-label、Esc 关最上层、关闭按钮、焦点圈禁/还原、
  // modal-root 独立堆叠层（详情 2.5s 轮询重绘不影响本抽屉）；_hdOnRemove 清理由组件自带
  const drawer = Drawer({
    title: uiText("子任务指派回放 · 需求 {0}", replayUnknown(reqCode)),
    width: 760,
    body: bodyHost,
    footer: [
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只读回放 · 打开才加载 · 不新增轮询')),
      h('button', { class: 'btn', type: 'button', onclick: () => drawer.close() }, uiText('关闭')),
    ],
    onClose: () => { closed = true; },
  });

  // 懒加载：缓存命中直接渲染（零请求）；无缓存才发起首个请求（打开=page 1）
  if (entry.pages.length > 0) draw();
  else loadPage(1);
  return drawer;
}