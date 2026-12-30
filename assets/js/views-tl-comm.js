/* ============================================================
   黑灯产线 · 与 TL 直接沟通及任务干预对话框（REQ-2026-1646）
   契约：docs/design/2026-12-20-req-2026-1646-tl-communication.md §6（D5/D8/D9/D10）
   堆叠 modal（REQ-2026-1048 先例）：仅关自身，底层详情页/队列弹框保留，各自轮询互不干扰。
   结构：候选选择器（主/关联分组，完整 taskId ULID 区分同名任务，未显式选定禁动作，AC3）
   → 上下文区（项目/需求/轮次/attempt/团队/任务室/任务目标 + 进度 + 阻塞原因 + 最近对话只读 + 手动刷新，随选择切换）
   → 两态输入（询问进度/补充执行指令，developer+，1489 口径）
   → 三态反馈（已送达 eventId / TL 已回复 best-effort 关联 / 任务状态回读变化；送达 ≠ 已恢复，AC4）
   → 恢复操作（manager+，仅活跃 blocked，原因必填 + 二次确认，成功仅 resumed:true，AC5/D8）。
   脏守卫沿用 1567（requestClose / overlay._hdCloseGuard / openDiscardConfirm / 光标滚动快照恢复）；
   浏览者只读无动作不注册守卫（1567 D7）。弹窗内不自动轮询（手动刷新，仿 blocked-detail）；
   详情页 2.5s 轮询独立不受影响。超时结果不明先刷新回查、保留草稿、禁盲重试（消息/恢复同口径）。
   依赖全局：api.js（API）/ data.js（reqById/projectOfReq/currentProject/canDevelopProject/canManageProject）
   / ui.js（h/icon/toast/badge/modal/textarea/field/copyChip/kvGrid/spinner）
   / views-queue.js（queueConfirmDlg/fmtQueueTime）/ views-requirements.js（TEAM_TASK_TONE）——
   index.html 加载序在本文件之前全部就绪；入口按钮由 views-requirements.js 运行时调用，与加载序无关。
   ============================================================ */

/** 打开「与 TL 沟通」弹窗。idOrCode = 需求 id 或 code（与 blocked-detail 同口径）。
 *  权限展示层（D10/1489）：列表 viewer 可开；发送区仅 canDevelopProject；恢复入口仅 canManageProject；
 *  服务端 requireProjectRole 为最终权威（越权 403 中文 detail 经 toast 透传）。
 *  REQ-2026-1698：additive 可选第二参 preselectTaskId = 打开弹窗时希望自动选定的团队任务 taskId
 *  （队列行入口传 it.teamTaskId）；仅非空字符串生效，其余归一 null（详情页等单参调用行为逐字不变）；
 *  仅首个成功 tl-candidates 响应消费一次：命中 taskId 且非只读即自动选定（等价用户显式意图），
 *  未命中/只读回落弹窗内手动选择；不 bypass sendGate 与服务端门禁。 */
function openTlCommDialog(idOrCode, preselectTaskId) {
  let data = null;            // 最近一次 tl-candidates 响应
  let selectedTaskId = null;  // 显式单选（null = 未选定 → 发送/恢复禁用，AC3）
  // REQ-2026-1698：队列行入口预选意图（additive 可选第二参）——非空字符串才生效，
  // undefined/null/非字符串/空串一律归一 null（详情页等单参调用行为逐字不变）；
  // 仅首次成功 load 响应消费一次（见 load() 内消费点），此后尊重用户当前选择
  let pendingPreselect = (typeof preselectTaskId === 'string' && preselectTaskId.trim() !== '')
    ? preselectTaskId.trim() : null;
  let loading = false;        // 拉取中：刷新按钮禁用防并发
  let sending = false;        // 发送中：防连点（AC6）
  let resuming = false;       // 恢复中：防连点（AC6）
  let confirmPending = false; // 脏确认层重入保护（1567 §1.2.2）
  let msgType = 'question';   // 两态输入：question=询问进度 / instruction=补充执行指令
  // 三态反馈记忆（按 taskId）：
  // sentMark = { at(发送时刻 ISO), eventId, tlUserId }——tlUserId 契约不在候选 DTO 中，
  // best-effort 取自「自己已发送消息」的 mentionUserIds（契约 §1.3 步骤 9：mentionUserIds=[tlUserId] 仅该 TL），
  // 刷新后按 eventId 在 messages.events 中定位自己的消息派生；候选若含 tlUserId 字段则优先（防御归一）。
  // prevStatus 对比基准 = 刷新前 data 中选中目标的状态快照（load 内 oldSel），供「任务状态真实变化」回读对比（AC4 第三态）。
  const sentMark = {};
  let statusChangeNote = null; // { taskId, from, to } 刷新回读到的状态变化提示
  let resumeFeedback = null;  // { tone, text } 恢复操作结果提示（成功仅 resumed:true）
  const rows = [];            // { el, radio, taskId }：候选行选中态外观同步

  // 权限展示层：需求经编号定位所属项目；缓存未命中（冷启动深链）回落当前项目上下文（与 blocked-detail 同款）
  const reqRow = reqById(idOrCode);
  const proj = reqRow ? projectOfReq(reqRow) : currentProject();
  const canSend = canDevelopProject(proj);
  const canResume = canManageProject(proj);

  const groupName = 'tl-comm-target-' + Math.random().toString(36).slice(2, 10);
  const typeGroupName = 'tl-comm-type-' + Math.random().toString(36).slice(2, 10);

  /* ---------- 宿主与常驻控件（只创建一次；原位重绘不清空用户已输入内容，1567 口径） ---------- */
  const loadingHost = h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载候选任务…'));
  const errorHost = h('div', { style: 'display:none' });
  const contentHost = h('div', { style: 'display:none' });
  const noteHost = h('div', { role: 'status', style: 'display:none;color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all;margin:0 0 8px' });
  const selectorHost = h('div');
  const contextHost = h('div');
  const feedbackHost = h('div', { role: 'status' });
  const refreshBtn = h('button', { class: 'btn sm ghost', onclick: () => load(false) }, icon('hd-refresh', 16), uiText('刷新'));

  // 两态输入控件（developer+）
  const typeQ = h('input', { type: 'radio', name: typeGroupName, value: 'question', checked: '' });
  const typeI = h('input', { type: 'radio', name: typeGroupName, value: 'instruction' });
  typeQ.addEventListener('change', () => { if (typeQ.checked) msgType = 'question'; });
  typeI.addEventListener('change', () => { if (typeI.checked) msgType = 'instruction'; });
  const ta = textarea({ rows: 3, placeholder: uiText('输入消息（≤2000 字），将发送到选定任务的任务室并 @TL 唤醒') });
  const countEl = h('span', { class: 'dim', style: 'font-size:12px' }, '0/2000');
  const gateHintEl = h('span', { class: 'hint', style: 'font-size:12px' });
  const sendBtn = h('button', { class: 'btn primary' }, icon('hd-chat', 14), uiText('发送'));

  // 恢复操作控件（manager+，独立操作）
  const reasonTa = textarea({ rows: 2, placeholder: uiText('输入恢复原因（必填，≤2000 字），如：阻塞条件已解除，依赖服务已恢复') });
  const reasonCountEl = h('span', { class: 'dim', style: 'font-size:12px' }, '0/2000');
  const resumeBtn = h('button', { class: 'btn primary' }, icon('play', 14), uiText('恢复任务'));
  const resumeSection = h('div', { style: 'display:none;margin-top:14px;padding-top:12px;border-top:1px dashed var(--line)' },
    field({ label: uiText('恢复任务（仅已阻塞的活跃主任务，需项目负责人及以上权限）'), required: true, control: reasonTa,
      hint: uiText('恢复为独立操作：经 AC 恢复后回读任务状态，离开 blocked 才提示成功；受理/送达不等于已恢复') }),
    h('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px' },
      reasonCountEl, h('span', { class: 'spacer' }), resumeBtn));

  // 浏览者只读提示（1489：无发送/恢复控件）
  const viewerHint = h('div', { class: 'hint', style: 'margin-top:14px;padding-top:12px;border-top:1px dashed var(--line)' },
    uiText('你是该项目的浏览者，仅可只读查看任务上下文与最近对话，不能发送消息或恢复任务'));

  // 脏守卫光标快照焦点跟踪（两个输入框取最近聚焦者，1567 快照恢复口径）
  let activeTa = canSend ? ta : (canResume ? reasonTa : null);
  ta.addEventListener('focus', () => { activeTa = ta; });
  reasonTa.addEventListener('focus', () => { activeTa = reasonTa; });

  /* ---------- 数据归一与取值 ---------- */

  /** 防御归一（仿 1595 D14）：candidates 非数组/含非法行一律过滤，保证新 FE × 旧 BE（滚动发布窗口 404/缺键）不白屏 */
  function normalizeCandidates(raw) {
    const list = Array.isArray(raw) ? raw : [];
    return list.filter(c => c && typeof c === 'object' && typeof c.taskId === 'string' && c.taskId);
  }
  function candOf(d, taskId) {
    return normalizeCandidates(d && d.candidates).find(c => c.taskId === taskId) || null;
  }
  function selectedCandidate() {
    return selectedTaskId ? candOf(data, selectedTaskId) : null;
  }
  function statusTone(status) {
    return (typeof TEAM_TASK_TONE !== 'undefined' && status && TEAM_TASK_TONE[status]) || 'gray';
  }

  /** 发送门禁（D5 + 状态门禁，与服务端 §1.3 步骤 4/6 同口径）：null=可发送，否则中文禁用原因 */
  function sendGate(c) {
    if (!c) return uiText('请先显式选定一个候选任务（未选定禁止发送）');
    if (c.readOnly) return uiText('历史轮次/旧尝试任务只读，不能发送消息');
    if (c.status !== 'running' && c.status !== 'blocked') {
      return c.status
        ? uiText("该任务当前状态为「{0}」，仅执行中/已阻塞可发送消息", (HDLocale.label(c.statusLabel) || c.status))
        : uiText('该任务状态未实时加载，暂不能发送消息（请刷新重试）');
    }
    return null;
  }

  /* ---------- 候选选择器（主/关联分组，完整 ULID 区分同名，AC3） ---------- */

  function syncRows() {
    rows.forEach(({ el, radio }) => {
      el.style.background = radio.checked ? 'var(--selected-bg)' : '';
    });
  }
  function sectionHead(text, first) {
    return h('div', { style: 'font-size:11.5px;font-weight:600;color:var(--ink-3);margin:' + (first ? '2px' : '8px') + ' 0 0' }, text);
  }
  function makeRow(c) {
    const radio = h('input', { type: 'radio', name: groupName, checked: c.taskId === selectedTaskId ? '' : null,
      'aria-label': uiText("选择任务 {0}", c.taskId) });
    const el = h('label', { class: 'pick-item', style: 'padding:6px 8px;border-radius:6px;align-items:flex-start' },
      radio,
      h('span', { style: 'flex:1;min-width:0;display:flex;flex-direction:column;gap:3px' },
        h('span', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          // 完整 taskId（ULID，mono + 点击复制）：同名任务按完整编号区分，不按标题猜测（AC3）
          copyChip(c.taskId),
          badge(c.status ? (HDLocale.label(c.statusLabel) || c.status) : uiText('未实时加载'), statusTone(c.status)),
          c.readOnly ? badge(uiText('只读'), 'gray') : badge(uiText('活跃'), 'cyan')),
        h('span', { style: 'font-size:12.5px;color:var(--ink2);word-break:break-all' }, c.title || uiText('（无标题）')),
        h('span', { class: 'dim', style: 'font-size:11.5px' },
          (c.roundNo != null ? uiText("轮次 {0}", c.roundNo) : uiText('轮次 —')) + ' · attempt ' + (c.attempt != null ? c.attempt : '—')
          + ' · ' + (c.teamName || c.teamId || '—'))));
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      if (c.taskId === selectedTaskId) { syncRows(); return; }
      // 目标切换脏守卫（1567 口径延伸）：有未发送内容先恢复原选中态，堆叠丢弃确认；放弃后清草稿再切换
      if (isDirty()) {
        const prev = rows.find(r => r.taskId === selectedTaskId);
        if (prev) prev.radio.checked = true; else radio.checked = false;
        syncRows();
        openDiscardConfirm('switch', () => { clearDrafts(); selectTarget(c.taskId); });
        return;
      }
      selectTarget(c.taskId);
    });
    // 键盘导航可见焦点态（dispatch 面板先例：仅 :focus-visible，鼠标点击不显示）
    radio.addEventListener('focus', () => { if (radio.matches(':focus-visible')) el.style.boxShadow = 'var(--ring)'; });
    radio.addEventListener('blur', () => { el.style.boxShadow = ''; });
    rows.push({ el, radio, taskId: c.taskId });
    return el;
  }
  function renderSelector() {
    selectorHost.innerHTML = '';
    rows.length = 0;
    const cands = normalizeCandidates(data && data.candidates);
    if (!cands.length) {
      // 无可靠关联：note 中文说明原因，无动作；不允许任意输入房间 ID（D11）
      selectorHost.append(h('div', { class: 'hint' },
        (data && data.note) || uiText('该需求暂无可靠关联的团队任务，没有可沟通的对象')));
      return;
    }
    const primary = cands.filter(c => c.group === 'primary');
    const related = cands.filter(c => c.group !== 'primary');
    const list = h('div', { class: 'pick-list', role: 'radiogroup', 'aria-label': uiText('候选团队任务'), style: 'max-height:260px;gap:5px' });
    if (primary.length) list.append(sectionHead(uiText('主任务（当前活跃）'), true));
    primary.forEach(c => list.append(makeRow(c)));
    if (related.length) list.append(sectionHead(uiText('关联任务（历史 · 只读）'), !primary.length));
    related.forEach(c => list.append(makeRow(c)));
    selectorHost.append(list);
    syncRows();
  }
  function selectTarget(taskId) {
    selectedTaskId = taskId;
    rows.forEach(r => { r.radio.checked = r.taskId === taskId; });
    syncRows();
    renderContext();
    renderFeedback();
    syncSendState();
    syncResumeState();
  }

  /* ---------- 上下文区（随选中目标切换，AC3；历史消息只读，无编辑/删除入口） ---------- */

  function renderContext() {
    contextHost.innerHTML = '';
    const c = selectedCandidate();
    if (!c) {
      contextHost.append(h('div', { class: 'hint' }, uiText('请先在上方显式选定一个候选任务查看上下文；未选定任务时禁止发送/恢复')));
      return;
    }
    const projName = (DB.projects.find(p => p.id === (data && data.projectId)) || {}).name;
    // 条件子节点（blocked/liveError 为假时得 false/null）必须经 appendChildren 过滤：
    // 原生 append 会把 false/null 字符串化成 "falsenull" 文本节点混入上下文区
    appendChildren(contextHost, [
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' },
        badge(c.status ? (HDLocale.label(c.statusLabel) || c.status) : uiText('未实时加载'), statusTone(c.status)),
        c.processing === true && spinner(),
        c.readOnly ? badge(uiText('历史 · 只读'), 'gray') : null),
      kvGrid([
        [uiText('项目'), projName || ((data && data.projectId) != null ? uiText("项目 {0}", data.projectId) : '—')],
        [uiText('需求'), (data && data.requirementCode) || idOrCode],
        [uiText('轮次'), c.roundNo != null ? uiText("第 {0} 轮", c.roundNo) : '—'],
        ['attempt', c.attempt != null ? String(c.attempt) : '—'],
        [uiText('团队'), c.teamName || c.teamId || '—'],
        [uiText('任务室'), h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, c.roomId || '—')],
        [uiText('任务 ID'), copyChip(c.taskId)],
        [uiText('发送时间'), h('span', { class: 'mono' }, c.sentAt ? fmtQueueTime(c.sentAt) : '—')],
      ]),
      // 任务目标（goalSummary，后端摘要 ≤200 字，回落 title）
      h('div', { style: 'margin-top:10px;border:1px solid var(--line);border-radius:6px;background:var(--bg1);padding:8px 10px' },
        h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' }, uiText('任务目标')),
        h('div', { style: 'font-size:13px;line-height:1.6;word-break:break-all;white-space:pre-wrap;max-height:120px;overflow:auto' },
          c.goalSummary || c.title || '—')),
      // 阻塞原因（仅 blocked 非 null；blockedAt 并入）
      c.status === 'blocked' && h('div', { style: 'margin-top:8px;border:1px solid var(--line);border-radius:6px;background:var(--bg1);padding:8px 10px' },
        h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' },
          uiText("阻塞原因{0}", (c.blockedAt ? '（' + fmtQueueTime(c.blockedAt) + '）' : ''))),
        h('div', { style: 'font-size:13px;line-height:1.6;color:var(--amber);word-break:break-all;white-space:pre-wrap;max-height:140px;overflow:auto' },
          c.blockedReason || uiText('团队任务等待人工介入'))),
      // 历史任务实时增强失败降级（liveError 中文，不阻塞上下文展示）
      c.liveError && h('div', { role: 'status', style: 'margin-top:8px;color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all' },
        uiText("实时状态加载失败：{0}（历史任务降级展示，不影响列表）", c.liveError))]);
    // 最近对话（只读，含时间；newest-first 反转为时间正序，blocked-detail 同款）
    const msgs = c.messages || {};
    const events = (Array.isArray(msgs.events) ? msgs.events : []).slice().reverse();
    const list = h('div', { style: 'display:flex;flex-direction:column;gap:8px;max-height:280px;overflow:auto' });
    if (msgs.error) {
      list.append(h('div', { role: 'status', style: 'color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all' },
        uiText("任务室消息读取失败：{0}（不影响上下文展示）", msgs.error)));
    }
    if (!events.length && !msgs.error) {
      list.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无任务室消息')));
    }
    events.forEach(ev => {
      list.append(h('div', { style: 'padding:6px 8px;background:var(--bg2);border:1px solid var(--line);border-radius:6px' },
        h('div', { style: 'display:flex;align-items:baseline;gap:8px;flex-wrap:wrap' },
          h('span', { style: 'font-size:12.5px;font-weight:600' }, ev.senderName || ev.sender),
          h('span', { class: 'mono', style: 'font-size:11.5px;color:var(--ink3)' }, fmtQueueTime(ev.ts))),
        h('div', { style: 'font-size:12.5px;line-height:1.6;color:var(--ink2);word-break:break-all;white-space:pre-wrap;margin-top:2px' }, ev.body || '')));
    });
    contextHost.append(
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:12px 0 6px' },
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('最近对话（只读，无编辑/删除）')),
        h('span', { class: 'spacer' })),
      list);
  }

  /* ---------- 三态反馈（AC4：已送达 / TL 已回复 / 状态回读变化；送达 ≠ 已恢复） ---------- */

  /** best-effort 派生 tlUserId：按发送返回的 eventId 定位自己的消息，取其 mentionUserIds[0]
      （契约 §1.3：mentionUserIds=[tlUserId] 仅该 TL）；找不到（消息超出最近 20 条等）返回 null，
      此时不标「TL 已回复」，仅显示新消息（spec §8：无明确关联不标已回复） */
  function deriveTlUserId(c, mark) {
    if (c && typeof c.tlUserId === 'string' && c.tlUserId) return c.tlUserId; // 防御：后端若提供则优先
    if (!mark || !mark.eventId) return null;
    const events = (c && c.messages && Array.isArray(c.messages.events)) ? c.messages.events : [];
    const own = events.find(ev => ev && ev.eventId === mark.eventId);
    const ids = own && Array.isArray(own.mentionUserIds) ? own.mentionUserIds : [];
    return ids.length ? String(ids[0]) : null;
  }
  function feedbackRow(tone, text) {
    const color = tone === 'green' ? 'var(--green)' : tone === 'amber' ? 'var(--amber)'
      : tone === 'red' ? 'var(--red)' : tone === 'cyan' ? 'var(--cyan)' : 'var(--ink3)';
    return h('div', { style: 'color:' + color + ';font-size:12.5px;line-height:1.6;word-break:break-all' }, text);
  }
  function renderFeedback() {
    feedbackHost.innerHTML = '';
    const c = selectedCandidate();
    if (!c) return;
    const nodes = [];
    // 第三态：任务状态真实变化（刷新回读对比；与「已送达」严格区分）
    if (statusChangeNote && statusChangeNote.taskId === c.taskId) {
      nodes.push(feedbackRow('cyan', uiText("任务状态已变化：{0} → {1}（回读结果；消息送达不代表任务已恢复）", statusChangeNote.from, statusChangeNote.to)));
    }
    const mark = sentMark[c.taskId];
    if (mark && mark.eventId) {
      // 第一态：已送达（eventId）
      nodes.push(feedbackRow('green', uiText("已送达（eventId={0}）· 送达成功不等于任务已恢复", mark.eventId)));
      // 第二态：TL 已回复（sender===tlUserId && ts>发送时间，best-effort 关联判定）
      const tl = deriveTlUserId(c, mark);
      if (tl) mark.tlUserId = tl;
      const events = (c.messages && Array.isArray(c.messages.events)) ? c.messages.events : [];
      const sentTs = mark.at ? new Date(mark.at).getTime() : NaN;
      const replied = tl && !Number.isNaN(sentTs)
        && events.some(ev => ev && ev.sender === tl && ev.ts && new Date(ev.ts).getTime() > sentTs);
      if (replied) {
        nodes.push(feedbackRow('green', uiText('TL 已回复（发送时间之后检测到该 TL 的消息，尽力而为关联）')));
      } else {
        nodes.push(feedbackRow('dim', uiText('发送时间之后暂未检测到 TL 回复；新消息见上方最近对话（无明确关联不标记「已回复」）')));
      }
    }
    // 恢复操作结果（成功仅 resumed:true；受理/失败/超时分别提示）
    if (resumeFeedback) nodes.push(feedbackRow(resumeFeedback.tone, resumeFeedback.text));
    if (nodes.length) {
      feedbackHost.append(h('div', { style: 'display:flex;flex-direction:column;gap:4px;margin-top:10px;padding:8px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg2)' }, nodes));
    }
  }

  /* ---------- 输入区状态同步（trim 口径与后端 zod 一致；超限不禁用——点击时红 toast 拦截） ---------- */

  function syncSendState() {
    const len = ta.value.trim().length;
    countEl.textContent = len + '/2000';
    countEl.style.color = len > 2000 ? 'var(--red)' : '';
    const gate = sendGate(selectedCandidate());
    gateHintEl.textContent = gate || '';
    // 1567 U3 口径：门禁不通过用 readOnly 替代 disabled——保留已输入内容的选中复制；发送中防编辑
    ta.disabled = sending;
    ta.readOnly = !!gate;
    sendBtn.disabled = sending || !!gate || len === 0;
  }
  ta.addEventListener('input', syncSendState);

  function syncResumeState() {
    const len = reasonTa.value.trim().length;
    reasonCountEl.textContent = len + '/2000';
    reasonCountEl.style.color = len > 2000 ? 'var(--red)' : '';
    reasonTa.disabled = resuming;
    resumeBtn.disabled = resuming || len === 0;
    // 恢复入口可见性（AC5）：manager+ 且选中活跃主任务且 blocked；其余一律隐藏（服务端同时验证越权拒绝）
    const c = selectedCandidate();
    resumeSection.style.display = (canResume && c && !c.readOnly && c.status === 'blocked') ? '' : 'none';
  }
  reasonTa.addEventListener('input', syncResumeState);

  /* ---------- 脏守卫（沿用 1567：requestClose / openDiscardConfirm / 光标滚动快照恢复） ---------- */

  function isDirty() {
    return (canSend && ta.value.trim().length > 0) || (canResume && reasonTa.value.trim().length > 0);
  }
  function clearDrafts() {
    ta.value = '';
    reasonTa.value = '';
    syncSendState();
    syncResumeState();
  }
  function requestClose() {
    if (!isDirty()) { dlg.close(); return; }
    openDiscardConfirm('close', () => dlg.close());
  }
  /** 丢弃确认层：scene='close'（footer 关闭）| 'leave'（路由切换）| 'switch'（目标切换）；
      堆叠 modal 仅关自身（1567 D4：不改共享 confirmDlg/queueConfirmDlg 存量行为） */
  function openDiscardConfirm(scene, onDiscard) {
    if (confirmPending) return;
    confirmPending = true;
    // 弹确认前快照光标与滚动（textarea 失焦后 selectionStart/End 仍保留最后光标位置）
    const snapTa = activeTa;
    const snap = snapTa ? { start: snapTa.selectionStart, end: snapTa.selectionEnd, scrollTop: snapTa.scrollTop } : null;
    const sceneText = scene === 'leave' ? uiText('离开页面') : scene === 'switch' ? uiText('切换目标任务') : uiText('关闭');
    const mm = modal({
      title: uiText('未发送的内容'), width: 420,
      body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
        uiText("需求「{0}」存在未发送的消息或未提交的恢复原因，{1}后内容将丢弃且无法恢复。", idOrCode, sceneText)),
      footer: [
        h('button', { class: 'btn', onclick: () => {
          mm.close(); confirmPending = false;
          // 继续编辑：仅关确认层；按快照恢复焦点/光标/滚动——preventScroll 防焦点滚动，
          // setSelectionRange 可能滚动光标入视口，故 scrollTop 最后显式恢复
          if (snap && snapTa && snapTa.isConnected) {
            snapTa.focus({ preventScroll: true });
            snapTa.setSelectionRange(snap.start, snap.end);
            snapTa.scrollTop = snap.scrollTop;
          }
        } }, uiText('继续编辑')),
        h('button', { class: 'btn danger', onclick: () => { mm.close(); confirmPending = false; onDiscard(); } },
          scene === 'switch' ? uiText('放弃并切换') : uiText('放弃并关闭')),
      ],
    });
  }

  /* ---------- 拉取候选并原位重绘（不关弹窗；手动刷新/发送后自动刷新共用） ---------- */

  async function load(showLoading) {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    if (showLoading) {
      loadingHost.style.display = '';
      errorHost.style.display = 'none';
      contentHost.style.display = 'none';
    }
    try {
      const d = await API.getTlCandidates(idOrCode);
      // 状态回读对比（AC4 第三态）：刷新前选中目标的状态快照 vs 新响应
      const oldSel = selectedTaskId ? candOf(data, selectedTaskId) : null;
      data = d;
      const cands = normalizeCandidates(d && d.candidates);
      // REQ-2026-1698：队列行入口预选（additive）——仅首次成功 load 响应消费一次：
      // 命中 taskId 且非只读（readOnly）的候选即自动选定（等价用户显式意图）；
      // 未命中或只读不选定，回落弹窗内手动选择；消费后置 null，
      // 后续手动刷新/发送后自动刷新/恢复后刷新均尊重用户当前选择，不再预选
      if (pendingPreselect) {
        const hit = cands.find(c => c.taskId === pendingPreselect && !c.readOnly);
        if (hit) selectedTaskId = hit.taskId;
        pendingPreselect = null;
      }
      if (selectedTaskId && !cands.some(c => c.taskId === selectedTaskId)) {
        // 选中目标已不在候选（极端：绑定被并发清除）：清空选择，回到未选定禁动作态
        selectedTaskId = null;
      }
      const newSel = selectedTaskId ? candOf(data, selectedTaskId) : null;
      if (oldSel && newSel && oldSel.status && newSel.status && oldSel.status !== newSel.status) {
        statusChangeNote = { taskId: selectedTaskId, from: HDLocale.label(oldSel.statusLabel) || oldSel.status, to: HDLocale.label(newSel.statusLabel) || newSel.status };
      }
      // note（无候选原因 / 更老历史未实时加载说明）
      const note = (d && typeof d.note === 'string' && d.note.trim()) ? d.note : null;
      noteHost.style.display = note ? '' : 'none';
      noteHost.textContent = note || '';
      renderSelector();
      renderContext();
      renderFeedback();
      syncSendState();
      syncResumeState();
      loadingHost.style.display = 'none';
      errorHost.style.display = 'none';
      contentHost.style.display = '';
    } catch (e) {
      if (showLoading || !data) {
        // 首次加载失败（含新 FE × 旧 BE 滚动窗口 tl-* 404）：弹窗内错误 + 重试入口，不白屏（仿 1595 D14）
        loadingHost.style.display = 'none';
        contentHost.style.display = 'none';
        errorHost.style.display = '';
        errorHost.innerHTML = '';
        errorHost.append(
          h('div', { style: 'color:var(--red);font-size:13px;line-height:1.7;word-break:break-all' }, uiText("候选任务加载失败：{0}", e.message)),
          h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: () => load(true) }, icon('refresh', 13), uiText('重试')));
      } else {
        toast(uiText("刷新失败：{0}", e.message), 'red');
      }
    } finally {
      loading = false;
      refreshBtn.disabled = false;
    }
  }

  /* ---------- 发送（developer+；防连点；超时先回查、保留草稿、禁盲重试） ---------- */

  sendBtn.addEventListener('click', async () => {
    if (sending) return;
    const c = selectedCandidate();
    const gate = sendGate(c);
    if (gate) { toast(gate, 'red'); return; }
    const msg = ta.value.trim();
    if (!msg) { toast(uiText('消息不能为空'), 'red'); return; }
    if (msg.length > 2000) { toast(uiText('消息不能超过 2000 字'), 'red'); return; }
    sending = true;
    sendBtn.replaceChildren(spinner(), uiText('发送中…'));
    syncSendState();
    const sentAt = new Date().toISOString(); // 客户端发送时刻（TL 回复 best-effort 关联基准）
    try {
      const r = await API.sendTlMessage(idOrCode, c.taskId, msgType, msg);
      sentMark[c.taskId] = { at: sentAt, eventId: r.eventId || null, tlUserId: null };
      toast(uiText("已送达（eventId={0}），已 @TL 唤醒；送达不代表任务已恢复", (r.eventId || '—')));
      ta.value = '';
      sending = false;
      sendBtn.replaceChildren(icon('hd-chat', 14), uiText('发送'));
      syncSendState();
      renderFeedback();
      // 自动刷新：原位展示刚发送的消息（不关弹窗，草稿区已清空）
      load(false);
    } catch (e) {
      sending = false;
      sendBtn.replaceChildren(icon('hd-chat', 14), uiText('发送'));
      syncSendState();
      // 超时类失败上游可能已发送成功：提示先刷新核查再重试，避免重复消息；草稿保留，禁盲重试
      const hint = /超时/.test(e.message || '') ? uiText('（可能已受理，请先刷新核查后再重试）') : '';
      toast(uiText("发送失败：{0}{1}", (e.message || uiText('未知错误')), hint), 'red');
    }
  });

  /* ---------- 恢复（manager+；原因必填 + 二次确认；成功仅 resumed:true，D8） ---------- */

  resumeBtn.addEventListener('click', () => {
    if (resuming) return;
    const c = selectedCandidate();
    if (!c || c.readOnly || c.status !== 'blocked') {
      toast(uiText('仅已阻塞的活跃主任务可恢复，请刷新确认当前状态'), 'red');
      return;
    }
    const reason = reasonTa.value.trim();
    if (!reason) { toast(uiText('恢复原因不能为空'), 'red'); return; }
    if (reason.length > 2000) { toast(uiText('恢复原因不能超过 2000 字'), 'red'); return; }
    // 二次确认（queueConfirmDlg 堆叠先例：仅关自身，本弹窗保持打开）
    queueConfirmDlg({
      title: uiText('恢复任务'), okText: uiText('确认恢复'),
      text: uiText("确认恢复任务 {0}？恢复原因：{1}。此操作将经 AC 恢复任务，成功以任务状态回读离开 blocked 为准（受理不等于已恢复）。", c.taskId, (reason.length > 200 ? reason.slice(0, 200) + '…' : reason)),
      onOk: () => doResume(c.taskId, reason),
    });
  });

  async function doResume(taskId, reason) {
    if (resuming) return;
    resuming = true;
    resumeBtn.replaceChildren(spinner(), uiText('恢复中…'));
    syncResumeState();
    try {
      const r = await API.resumeTlTask(idOrCode, taskId, reason);
      resuming = false;
      resumeBtn.replaceChildren(icon('play', 14), uiText('恢复任务'));
      if (r.resumed === true) {
        // 回读确认离开 blocked 才提示成功（D8）；幂等重放附注
        toast(uiText("任务已恢复（当前状态：{0}）{1}", (HDLocale.label(r.statusLabel) || r.status || '—'), (r.idempotentReplay ? uiText('（重复请求已按幂等处理）') : '')), 'green');
        resumeFeedback = { tone: 'green', text: uiText("恢复成功：任务状态已离开 blocked（当前：{0}）", (HDLocale.label(r.statusLabel) || r.status || '—')) };
        reasonTa.value = '';
      } else {
        // resumed:false：受理成功但状态未变——不得提示恢复成功（琥珀「请刷新核查」）；原因草稿保留
        toast(uiText('恢复请求已受理，任务状态尚未变化，请刷新核查'), 'amber');
        resumeFeedback = { tone: 'amber', text: uiText('恢复请求已受理，任务状态尚未变化（仍为 blocked），请刷新核查；受理不等于恢复成功') };
      }
      syncResumeState();
      renderFeedback();
      load(false);
    } catch (e) {
      resuming = false;
      resumeBtn.replaceChildren(icon('play', 14), uiText('恢复任务'));
      syncResumeState();
      // 失败/超时：红 toast + 先刷新核查提示；原因草稿保留，禁盲重试
      const hint = /超时/.test(e.message || '') ? uiText('（可能已受理，请先刷新核查后再重试）') : '';
      toast(uiText("恢复失败：{0}{1}", (e.message || uiText('未知错误')), hint), 'red');
      resumeFeedback = { tone: 'red', text: uiText("恢复失败：{0}{1}（原因草稿已保留，请先刷新核查再决定是否重试）", (e.message || uiText('未知错误')), hint) };
      renderFeedback();
    }
  }

  /* ---------- 组装弹窗 ---------- */

  const inputSection = canSend
    ? h('div', { style: 'margin-top:14px;padding-top:12px;border-top:1px dashed var(--line)' },
      h('div', { style: 'display:flex;align-items:center;gap:14px;margin-bottom:8px;flex-wrap:wrap', role: 'radiogroup', 'aria-label': uiText('消息类型') },
        h('label', { style: 'display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer' }, typeQ, uiText('询问进度')),
        h('label', { style: 'display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer' }, typeI, uiText('补充执行指令'))),
      field({ label: uiText('向选定任务的 TL 发送消息'), control: ta,
        hint: uiText('消息仅进入选定任务的任务室并 @TL；不改变任务授权范围，不自动触发放行') }),
      h('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap' },
        countEl, gateHintEl, h('span', { class: 'spacer' }), sendBtn))
    : viewerHint;

  contentHost.append(
    noteHost,
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, uiText('选择候选任务（同名任务按完整任务 ID 区分；未显式选定禁止发送/恢复）')),
    selectorHost,
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 8px;padding-top:12px;border-top:1px dashed var(--line)' },
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('任务上下文与最近对话（随选择切换，手动刷新）')),
      h('span', { class: 'spacer' }),
      refreshBtn),
    contextHost,
    feedbackHost,
    inputSection,
    canResume ? resumeSection : null);

  const dlg = modal({
    title: uiText("与 TL 沟通 · 需求 {0}", idOrCode),
    width: 760,
    body: h('div', null, loadingHost, errorHost, contentHost),
    // 仅关自身（REQ-2026-1048 堆叠先例）：底层详情页/队列弹框保持打开；
    // 关闭经统一脏守卫 requestClose——dirty 堆叠确认，空/纯空白直接关（1567 C1）
    footer: [h('button', { class: 'btn', onclick: () => requestClose() }, uiText('关闭'))],
  });
  // 路由切换脏守卫注册（1567 N2）：仅本弹窗注册；浏览者无输入区不注册（1567 D7）；
  // 属性随 overlay 移除自动退出 closeAllModals 扫描；放弃后先关自身再重放 render() 完成导航
  if (canSend || canResume) {
    dlg.overlay._hdCloseGuard = {
      isDirty,
      onIntercept: () => openDiscardConfirm('leave', () => { dlg.close(); render(); }),
    };
  }
  syncSendState();
  syncResumeState();
  load(true);
  return dlg;
}