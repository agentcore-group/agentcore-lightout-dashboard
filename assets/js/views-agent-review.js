/* ============================================================
   Agent 复盘（REQ-2026-1046）：详情页「复盘」触发 / 报告抽屉 / 轮询 / 历史复盘
   契约（docs/design/2026-12-08-agent-review-tuning.md §12.1 第4条）：
     POST /api/requirements/:id/review → 202 + reviewId；
     GET  /api/agent-reviews/:id       → { status:'running'|'success'|'error', reportMd, error }；
     GET  /api/requirements/:id/reviews → 该需求历史复盘列表。
   报告以文本节点分节排版，无外部依赖。
   REQ-2026-1471：success 且 timeline（version=1）存在时改用四段结构化渲染
   （views-review-report.js，登记于本文件之前）+ 诊断文本区；timeline 缺失时仅显示报告正文。
   抽屉挂载在 modal-root：路由切换 closeAllModals() 会一并移除，
   轮询每轮以 overlay.isConnected 守卫，离开页面自动停止（仿草稿轮询写法）。
   REQ-2026-1447：历史抽屉/报告抽屉/报告块新增可选 opts { hideTrigger }——
   列表复盘徽标入口隐藏全部复盘触发按钮，详情页默认行为不变（设计 §1.3.4）。
   REQ-2026-1498：triggerRequirementReview 改确认单漏斗（四入口共用，前置 confirmDlg，
   取消不发 POST，原触发逻辑内移 doTriggerReview）；报告抽屉状态行新增只读「历史复盘」
   入口（三态均渲染，opts 透传，只读导航不加确认）。
   契约：docs/design/2026-12-13-req-2026-1498-auto-review-success-priority-confirm.md §3.5/§4。
   REQ-2026-1686：success 且 teamTaskId 非空时追加「Skill 与知识库使用证据」sibling 区
   （原生 details/summary 默认收起，展开才发 GET /agent-reviews/:id/evidence，每抽屉一次内存缓存；
   失败/超时仅区内降级 + 手动重试，绝不改动主报告 success 徽标与 reportMd/timeline 渲染；
   证据到达后以 roles 重调 renderReviewTimeline 挂接 worker 汇总三列。契约 §8.2，
   纯渲染 helper 在 views-review-evidence.js；无 teamTaskId 旧复盘零新增 DOM 逐字节不变）。
   REQ-2026-1772（E03）：success 分支委托共享「Agent 分析」区块（views-agent-analysis.js，
   登记于本文件之前）——报告正文单一实现 + 执行级分析（轮次/尝试/配置/覆盖/统计/角色定位），
   执行级数据一次拉取两处渲染（观测页复盘页签与本抽屉同一组件同一份数据）；
   证据请求层（reviewEvidenceSection/rveFailureNode/RVE_TIMEOUT_MS）迁入共享层并升级为
   reviewId 键控执行级缓存；历史复盘条目追加 teamTaskId 执行匹配标注（additive）。
   ============================================================ */

/* 复盘状态 → 中文徽标（未知状态原样透传，灰色兜底） */
const REVIEW_STATUS_META = {
  running: { label: uiText('运行中'), tone: 'cyan' },
  success: { label: uiText('已完成'), tone: 'green' },
  error: { label: uiText('失败'), tone: 'red' },
};
function reviewStatusBadge(status) {
  const m = REVIEW_STATUS_META[status] || { label: status || uiText('未知'), tone: 'gray' };
  return badge(m.label, m.tone);
}

/* ---------- 抽屉单例与轮询节流（与团队任务进度轮询相互独立，可并存） ---------- */
let reviewOverlay = null;
let reviewPollTimer = null;
function stopReviewPoll() {
  if (reviewPollTimer) { clearTimeout(reviewPollTimer); reviewPollTimer = null; }
}
function closeReviewDrawer() {
  stopReviewPoll();
  if (reviewOverlay) {
    const overlay = reviewOverlay;
    reviewOverlay = null;
    const restore = overlay.isConnected && overlay._reviewTrigger;
    overlay.remove();
    if (restore && restore.isConnected) restore.focus({ preventScroll: true });
  }
}

/** 构建右侧抽屉骨架：标题 + 需求编号 + 关闭按钮；遮罩点击 / Esc 可关闭。
    打开新抽屉前先关闭旧抽屉并停止旧轮询，保证同一时刻只有一个复盘抽屉 */
function buildReviewDrawer(titleText, req) {
  closeReviewDrawer();
  closeAllModals();
  const body = h('div', { class: 'review-drawer-b' });
  const closeBtn = h('button', { class: 'modal-x', type: 'button', title: uiText('关闭'), 'aria-label': uiText('关闭复盘抽屉'),
    onclick: closeReviewDrawer }, icon('hd-close', 18));
  const overlay = h('div', { class: 'review-overlay',
    onclick: e => { if (e.target === overlay) closeReviewDrawer(); } },
    h('aside', { class: 'review-drawer', role: 'dialog', 'aria-modal': 'true', 'aria-label': titleText },
      h('header', { class: 'review-drawer-h' },
        h('h3', null, titleText),
        h('span', { class: 'dim mono', style: 'font-size:12px' }, req.id),
        h('span', { class: 'spacer' }),
        closeBtn),
      body));
  overlay._reviewTrigger = document.activeElement;
  overlay.addEventListener('keydown', e => {
    if (e.isComposing || e.defaultPrevented || overlay.nextElementSibling) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeReviewDrawer();
    }
    if (e.key !== 'Tab') return;
    const controls = Array.from(overlay.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]'))
      .filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
    const first = controls[0], last = controls[controls.length - 1];
    if (first && document.activeElement === (e.shiftKey ? first : last)) {
      e.preventDefault();
      (e.shiftKey ? last : first).focus();
    }
  });
  document.getElementById('modal-root').append(overlay);
  reviewOverlay = overlay;
  closeBtn.focus({ preventScroll: true });
  return { overlay, body };
}

/** 加载占位 */
function reviewLoading() {
  return h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px;padding:6px 0' },
    spinner(), uiText('报告加载中…'));
}

/* 项目上下文包 P3（设计 docs/design/2026-12-19-project-context-pack.md §4.3）：复盘结论人工沉淀。
   仅人工确认后入账（origin='review'）——LLM findings 不自动写入（D8 防噪声污染上下文）。
   预填：标题=需求标题，结论=报告头部 400 字，均可人工编辑；入账后注入后续派发【最近交付】。 */
function openKnowledgePrecipitate(req, rv) {
  const titleIn = input({ value: req.title || '' });
  const outcomeIn = textarea({ rows: 6 });
  outcomeIn.value = String(rv.reportMd || '').slice(0, 400);
  outcomeIn.maxLength = 400;
  const dlg = modal({
    title: uiText('沉淀到项目知识'), width: 520,
    body: [
      field({ label: uiText('标题'), required: true, control: titleIn }),
      field({ label: uiText('结论（≤400 字）'), required: true, control: outcomeIn,
        hint: uiText('人工确认后入项目知识台账，注入后续派发「最近交付」；不会自动写入') }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const title = titleIn.value.trim();
        const outcome = outcomeIn.value.trim();
        if (!title || !outcome) { toast(uiText('请填写标题与结论'), 'red'); return; }
        API.addProjectKnowledge(req.projectId, { title, outcome, reqCode: req.code })
          .then(() => { dlg.close(); toast(uiText('已沉淀到项目知识'), 'green'); })
          .catch(e => toast(uiText("沉淀失败：{0}", e.message), 'red'));
      } }, uiText('确认沉淀')),
    ],
  });
  setTimeout(() => titleIn.focus(), 50);
}

/** 报告主体：状态徽标 + 复盘 ID + 按状态渲染内容。
    success → timeline 存在时四段结构化渲染 + 诊断文本区（REQ-2026-1471），缺失时显示 reportMd 正文；
    error → 中文错误 + 部分报告（若有）+ 重新发起；
    running → 分析中提示（REQ-2026-1439：复盘上限放宽至约 30 分钟）。
    REQ-2026-1447：opts 可选 { hideTrigger?: boolean }——列表入口打开时隐藏 error 态「重新发起复盘」
    按钮（设计 §1.3.4）；缺省（详情页调用）行为不变。
    REQ-2026-1498：状态行追加只读「历史复盘」入口（三态均渲染，opts 原样透传至历史抽屉，
    只读导航不加确认，设计 §3.5）；1471 结构化渲染分支零触碰 */
function reviewReportBlock(rv, req, opts) {
  const hideTrigger = !!(opts && opts.hideTrigger);
  const running = rv.status === 'running';
  let content;
  if (running) {
    content = h('div', { class: 'review-placeholder' },
      h('div', null, uiText('agent-reviewer 正在采集证据并分析本次团队任务执行，每 2.5s 自动刷新…')),
      h('div', { class: 'dim', style: 'margin-top:6px;font-size:12.5px' },
        uiText('分析最长可达约 30 分钟。可关闭抽屉，稍后通过「历史复盘」查看进度与报告。')));
  } else if (rv.status === 'error') {
    /* error 终态三段（REQ-2026-1439 方案 C）：中文错误说明（rv.error 为后端中文文案）
       + 部分报告（reportMd 非空时，与成功态同款 pre-wrap 纯文本）+ 重新发起复盘 */
    const partial = rv.reportMd || '';
    content = h('div', null,
      h('div', { class: 'review-error' },
        uiText("复盘失败：{0}", (rv.error || uiText('未知错误，请重新发起复盘或联系管理员')))),
      partial ? h('div', { style: 'margin-top:12px' },
        h('div', { class: 'dim', style: 'font-size:12.5px;margin-bottom:6px' },
          uiText('以下为超时前已产出的部分报告，内容可能不完整')),
        h('div', { class: 'review-report' }, partial)) : null,
      // REQ-2026-1447：hideTrigger（列表入口）时不渲染「重新发起复盘」——h() 过滤 null 子节点，安全
      hideTrigger ? null : h('div', { style: 'margin-top:12px' },
        h('button', { class: 'btn sm', type: 'button',
          onclick: () => { closeReviewDrawer(); triggerRequirementReview(req); } },
          icon('chart', 13), uiText('重新发起复盘'))));
  } else {
    /* REQ-2026-1772（E03）：success 分支委托共享「Agent 分析」区块（views-agent-analysis.js）——
       报告正文单一实现（REQ-2026-1471 结构化 timeline / pre-wrap 回落语义逐字保留），
       teamTaskId 非空时追加执行级分析扩展区与证据区（执行级缓存，一次拉取两处渲染）；
       无 teamTaskId 旧复盘仅返回报告正文节点，与基线逐字节一致（零新增 DOM）。
       证据到达后的 tlNode 原位替换挂接在共享区块内完成（基线 REQ-2026-1686 语义保留）。 */
    content = agentAnalysisBlock(rv, req, opts);
  }
  return h('div', null,
    h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px' },
      reviewStatusBadge(rv.status),
      running && spinner(),
      h('span', { class: 'spacer' }),
      rv.createdAt && h('span', { class: 'dim', style: 'font-size:12px' }, uiText("发起于 {0}", fmtEvtTime(rv.createdAt))),
      // 项目上下文包 P3（设计 §4.3）：复盘结论人工沉淀入口（仅 success 态 + developer 级；
      // 仅人工触发入账 origin=review，LLM findings 不自动写入，D8）
      rv.status === 'success' && (() => {
        const proj = DB.projects.find(p => p.id === req.projectId);
        return proj && canDevelopProject(proj);
      })()
        ? h('button', { class: 'btn sm ghost', type: 'button',
            onclick: () => openKnowledgePrecipitate(req, rv) },
            icon('hd-bulb', 16), uiText('沉淀到项目知识'))
        : null,
      // REQ-2026-1498：只读「历史复盘」入口（三态均渲染）——opts 原样透传：列表入口 hideTrigger:true
      // 时历史抽屉隐藏全部触发按钮；详情页缺省全功能。只读导航不加确认（设计 §3.5/§4.3）
      h('button', { class: 'btn sm ghost', type: 'button',
        onclick: () => openRequirementReviewHistory(req, opts) },
        icon('hd-history', 16), uiText('历史复盘'))),
    h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;margin-bottom:12px' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('复盘 ID')),
      copyChip(rv.id != null ? String(rv.id) : '—')),
    content);
}

/* ---------- REQ-2026-1686 证据请求层已迁入 views-agent-analysis.js（REQ-2026-1772 E03 共享层）：
   RVE_TIMEOUT_MS / rveFailureNode / reviewEvidenceSection 现由共享「Agent 分析」区块统一承载，
   缓存升级为 reviewId 键控执行级（抽屉与观测页同一复盘一次拉取两处渲染）；
   展开按需查询 / 失败超时区内降级 + 手动重试 / 迟到响应丢弃语义逐字保留。 ---------- */

/** 打开报告抽屉并轮询：running 每 2.5s 自动刷新，终态（success/error）停止。
    live=true 表示本次由「复盘」按钮新触发，终态时 toast 告知；历史报告打开不打扰。
    拉取失败（如 404 记录不存在）停止自动轮询，展示原因 + 手动重试。
    REQ-2026-1447：第 4 可选参 opts 原样透传至报告块（hideTrigger，设计 §1.3.4）；详情页触发链路不传，行为不变 */
function openReviewDrawer(req, reviewId, live, opts) {
  const { overlay, body } = buildReviewDrawer(uiText('复盘报告'), req);
  const paint = node => { body.innerHTML = ''; body.append(node); };
  async function load() {
    if (!overlay.isConnected) { stopReviewPoll(); return; }
    let rv;
    try {
      const d = await API.getAgentReview(reviewId);
      rv = d.review || d; // 兼容 { ok, review:{…} } 与扁平 { ok, status, … } 两种包络
    } catch (e) {
      if (!overlay.isConnected) { stopReviewPoll(); return; }
      paint(h('div', null,
        h('div', { class: 'review-error' }, uiText("报告获取失败：{0}", e.message)),
        h('div', { style: 'margin-top:12px' },
          h('button', { class: 'btn sm', onclick: () => { paint(reviewLoading()); load(); } },
            icon('refresh', 13), uiText('重试')))));
      return;
    }
    if (!overlay.isConnected) { stopReviewPoll(); return; }
    paint(reviewReportBlock(rv, req, opts));
    stopReviewPoll();
    if (rv.status === 'running') {
      reviewPollTimer = setTimeout(load, 2500);
    } else if (live) {
      if (rv.status === 'success') toast(uiText("复盘完成：{0}", req.id), 'green');
      else if (rv.status === 'error') toast(uiText("复盘失败：{0}（详见抽屉）", req.id), 'red');
    }
  }
  paint(reviewLoading());
  load();
}

/** 唯一触发漏斗（REQ-2026-1498 设计 §4.1）：三入口共用——error 报告「重新发起复盘」/
    历史空态「发起首次复盘」/历史顶部「发起新复盘」（REQ-2026-1511：详情页旧「复盘」按钮已移除，
    详情页经「复盘查看」胶囊→历史抽屉到达本漏斗）。前置 confirmDlg（说明下发 agent-reviewer、
    分析最长约 30 分钟），确认后才执行 doTriggerReview；取消仅 closeAllModals，不发 POST、
    按钮不禁用、无 toast。只读入口（历史复盘/查看报告/徽标点击）不经本漏斗、不加确认。
    已知副作用留痕（设计 §4.4）：confirmDlg 取消/确定均 closeAllModals，会连带关闭底层复盘抽屉，
    属组件既有语义（ui.js 零改动）；抽屉轮询以 overlay.isConnected 守卫自停，无泄漏 */
function triggerRequirementReview(req, btn) {
  confirmDlg({
    title: uiText('发起复盘确认'),
    text: uiText("将下发独立只读复盘智能体 agent-reviewer 对本次团队任务执行进行复盘分析，分析最长约 30 分钟。确认发起？"),
    okText: uiText('确认发起'),
    onOk: () => { void doTriggerReview(req, btn); },
  });
}

/** 原触发逻辑内移（REQ-2026-1498）：POST 触发 → 202 拿 reviewId → 打开抽屉轮询。
    422（无团队任务 / 重复 running 复盘 / reviewer 未同步）直接 toast 后端 detail（可操作中文）。
    REQ-2026-1511：移除 #req-review-btn 默认查找与全部文案写入（旧按钮行已删）；btn 仅显式传参时
    生效（禁用防连点），当前全部调用方不传 → 天然无任何按钮状态写入（设计 §2.3 调用点清单） */
async function doTriggerReview(req, btn) {
  if (btn) { btn.disabled = true; }
  try {
    const r = await API.triggerRequirementReview(req.localId || req.id);
    const reviewId = r.reviewId != null ? r.reviewId : (r.review && r.review.id);
    if (reviewId == null) throw new Error(uiText('后端未返回 reviewId，无法跟踪复盘进度'));
    toast(uiText('复盘已发起，agent-reviewer 分析中…'), 'green');
    openReviewDrawer(req, reviewId, true);
  } catch (e) {
    toast(e.message, 'red');
  } finally {
    if (btn) { btn.disabled = false; }
  }
}

/** 历史复盘列表抽屉：GET /requirements/:id/reviews（最新在前），
    点开旧报告复用报告抽屉（running 的旧复盘同样续轮询）。
    REQ-2026-1447：opts 可选 { hideTrigger?: boolean }——列表复盘徽标入口传 true，
    隐藏本抽屉链路全部复盘触发按钮（空态「发起首次复盘」/列表态「发起新复盘」，
    并沿「查看报告」透传隐藏 error 报告「重新发起复盘」，设计 §1.3.4）；
    缺省（详情页调用）行为不变。拉取/错误处理/条目结构均为现状逻辑 */
async function openRequirementReviewHistory(req, opts) {
  const hideTrigger = !!(opts && opts.hideTrigger);
  const { overlay, body } = buildReviewDrawer(uiText('历史复盘'), req);
  body.append(reviewLoading());
  let items;
  try {
    const d = await API.listRequirementReviews(req.localId || req.id);
    items = d.reviews || d.items || [];
  } catch (e) {
    if (!overlay.isConnected) return;
    body.innerHTML = '';
    body.append(h('div', { class: 'review-error' }, uiText("历史复盘获取失败：{0}", e.message)));
    return;
  }
  if (!overlay.isConnected) return;
  body.innerHTML = '';
  if (!items.length) {
    // REQ-2026-1447：hideTrigger 时空态仅保留「暂无复盘记录」纯文案（emptyState 第二参可省）
    body.append(hideTrigger ? emptyState(uiText('暂无复盘记录'))
      : emptyState(uiText('暂无复盘记录'),
        h('button', { class: 'btn sm', onclick: () => triggerRequirementReview(req) },
          icon('chart', 13), uiText('发起首次复盘'))));
    return;
  }
  // REQ-2026-1447：hideTrigger 时不渲染顶部「发起新复盘」按钮行。
  // ⚠ 不得 body.append(hideTrigger ? null : btnRow, …)——原生 append(null) 会渲染文本 "null"，须条件 append
  if (!hideTrigger) {
    body.append(h('div', { style: 'display:flex;justify-content:flex-end;margin-bottom:10px' },
      h('button', { class: 'btn sm', onclick: () => triggerRequirementReview(req) },
        icon('chart', 13), uiText('发起新复盘'))));
  }
  // REQ-2026-1772（E03，AC4）：历史条目执行匹配标注——按 teamTaskId 匹配原团队任务（round-stats attempts
  // 精确相等，与共享「Agent 分析」区块同一 aaRounds 缓存/同一 aaMatchExecution 纯函数）；
  // additive 异步填充不阻塞列表渲染；失配显「未匹配执行」（打开报告后可手动选择执行，绝不静默跳最新轮次）
  const matchHosts = [];
  body.append(
    h('div', { class: 'review-list' }, items.map(rv => {
      const mh = h('span', { class: 'dim', style: 'font-size:11.5px', 'data-aa-exec-match': String(rv.id) }, uiText('匹配中…'));
      matchHosts.push({ rv, mh });
      return h('div', { class: 'review-list-item' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          reviewStatusBadge(rv.status),
          h('span', { class: 'mono', style: 'font-size:12.5px' }, '#' + rv.id),
          mh,
          h('span', { class: 'spacer' }),
          rv.createdAt && h('span', { class: 'dim', style: 'font-size:12px' }, fmtEvtTime(rv.createdAt))),
        h('div', { style: 'margin-top:8px;display:flex;justify-content:flex-end' },
          // REQ-2026-1447：opts 原样透传（第 4 参）——hideTrigger 沿「查看报告」链路隐藏 error 报告触发按钮
          h('button', { class: 'btn sm', onclick: () => openReviewDrawer(req, rv.id, false, opts) },
            icon('hd-report', 16), uiText('查看报告'))));
    })));
  const roundsEnt = aaRounds(req.id);
  roundsEnt.promise.then(() => {
    if (!overlay.isConnected) return;
    const cur = aaSeg('rounds:' + req.id);
    matchHosts.forEach(({ rv, mh }) => {
      if (!mh.isConnected) return;
      if (!cur || cur.state !== 'ok') { mh.replaceChildren(uiText('轮次数据不可用')); return; }
      const stats = cur.data;
      if (!rv.teamTaskId) { mh.replaceChildren(uiText('无团队任务')); return; }
      if (!stats.roundCount) { mh.replaceChildren(uiText('需求级（无轮次记录）')); return; }
      const m = aaMatchExecution(stats, rv.teamTaskId);
      if (m) {
        mh.replaceChildren(uiText("第 {0} 轮 · 第 {1} 次尝试", m.roundNo, m.attempt));
      } else {
        mh.title = uiText('该复盘的 teamTaskId 在轮次记录中无对应尝试；打开报告后可手动选择执行（不静默跳最新轮次）');
        mh.replaceChildren(badge(uiText('未匹配执行'), 'amber'));
      }
    });
  });
}
