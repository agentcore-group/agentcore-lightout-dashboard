/* ============================================================
   视图：需求管理 · 需求详情（自 views-requirements.js 物理拆分，2026-12-24）
   包含：详情页骨架
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

let reqPollTimer = null;
let reqPollHubName = null;
function stopReqPoll() {
  if (reqPollTimer) { clearTimeout(reqPollTimer); reqPollTimer = null; }
  // REQ-2026-1723 阶段一：单兵任务轮询统一 PollHub 注销（卸载/登出/hidden 治理同源）
  if (reqPollHubName) {
    PollHub.unregister(reqPollHubName);
    // REQ-2026-1779（AC6）：停轮询同点位作废判序守卫——终态/卸载后在途响应一律不得回写
    if (typeof ReqSeq !== 'undefined') ReqSeq.cancel(reqPollHubName);
    reqPollHubName = null;
  }
}
// 团队任务进度轮询（与单兵 agent_task 轮询相互独立，可并存）
let reqTeamPollTimer = null;
let reqTeamPollHubName = null;
function stopReqTeamPoll() {
  if (reqTeamPollTimer) { clearTimeout(reqTeamPollTimer); reqTeamPollTimer = null; }
  // REQ-2026-1723 阶段一：团队任务轮询统一 PollHub 注销（卸载/登出/hidden 治理同源）
  if (reqTeamPollHubName) {
    PollHub.unregister(reqTeamPollHubName);
    // REQ-2026-1779（AC6）：停轮询同点位作废判序守卫——终态/卸载后在途响应一律不得回写
    if (typeof ReqSeq !== 'undefined') ReqSeq.cancel(reqTeamPollHubName);
    reqTeamPollHubName = null;
  }
}

/* ==================== REQ-2026-1680：详情页渲染 epoch + AbortController 防串（设计契约 §7.1） ==================== */

// 每次 Views.reqDetail 进入 +1（切换需求/终态重绘/规范化 hop 重入）；await 后写入前复核 epoch，
// 过期响应（含 catch 分支）静默丢弃——不写宿主、不 toast、不 render、不重启轮询
let reqDetailEpoch = 0;
// 当前详情页 AbortController：进入时 abort 旧者并换新；离开详情页（hashchange 钩子）abort 并置 null。
// 详情/初始 team-task/观测/round-stats/轮询请求携带其 signal，切换即取消在途请求
let reqDetailAbort = null;
// 本 epoch 终态已处理旗标（防初始回写与轮询拍双触发；epoch 作用域，重入归零）
let reqDetailTerminalHandled = false;
/** REQ-2026-1743 P0：规范化 hop DTO 复用槽——非规范路径进入时详情 DTO 已取，navigate(canonicalPath)
 *  触发的重入在新鲜窗口（3s）内复用同一 DTO（同 id 单次消费），消除 hop 双取；
 *  过期/异 id/异常一律回落正常直发。终态重绘与项目切换重绘不经过本槽（必要刷新语义不变）。
 *  登出/401：clearReqDetailStash 由 auth.js teardownSession 以 typeof 守卫调用（1708 A1 范式）——
 *  槽无用户维度，须随会话拆除清空，杜绝跨用户 3s 窗理论复用。 */
let reqDetailDtoStash = null;
/** 登出/401 会话拆除钩子：清空 hop 复用槽（幂等，auth.js 经 typeof 守卫调用） */
function clearReqDetailStash() { reqDetailDtoStash = null; }
/** 写入前复核助手：epoch 未过期且路径仍为本详情页（调度/渲染时捕获的 detailPath） */
const reqDetailFresh = (epoch, detailPath) => epoch === reqDetailEpoch && currentPath() === detailPath;

// REQ-2026-1747（FE-1/FE-3，design §8.2 迁移清单 1）：原加载期 hashchange 钩子迁移为视图挂载时向
// HDTeardown 注册 disposer——消除「懒加载后监听注册序晚于 app.js render」的时序差异（清理恒先于新视图渲染）。
// 逻辑逐字保留：当前Path 仍匹配详情路由 → 不 abort（规范化 hop 语义、1743 P0 stash 复用不受影响）；
// 否则停两轮询 + abort 在途请求。disposer 于 Views.reqDetail 挂载末尾经 registerViewTeardown 注册（typeof 守卫）。
function reqDetailLeaveCleanup() {
  const p = currentPath();
  if (!/^\/projects\/[\w-]+\/requirements\/[\w-]+$/.test(p) && !/^\/requirements\/[\w-]+$/.test(p)) {
    stopReqPoll();
    stopReqTeamPoll();
    if (reqDetailAbort) { reqDetailAbort.abort(); reqDetailAbort = null; }
    // REQ-2026-1779（AC6）：离开详情页即作废 view 作用域全部在途回写（含首查）——
    // abort 取消网络在途，判序守卫兜底「响应已解析/abort 竞态」的迟到回写
    if (typeof ReqSeq !== 'undefined') ReqSeq.stopViewScoped();
  }
}

/* REQ-2026-1764（设计 D7.5）：「操作记录」行 operator 小字——数据来源 = 既有详情 DTO events[].payload.operator
   （toEventDto 透传 → 上方事件映射已保留 payload，零新端点零新请求）。additive 渲染：operator 存在时
   在事件文本后追加 dim 小字「操作：{username}」；kind='system' → 「操作：系统」；kind='webhook' →
   「操作：外部推送·{source}」；其余（含存量无 kind 的 {id,username} 形状）按 username 展示。
   无 operator 的存量事件返回 null（h() 跳过），渲染逐字不变——旧 FE × 新 BE / 新 FE × 旧 BE 双向兼容。 */
function reqEventOperatorNote(ev) {
  const op = ev && ev.payload && ev.payload.operator;
  if (!op || typeof op !== 'object') return null;
  const label = op.kind === 'system' ? uiText('系统')
    : op.kind === 'webhook' ? uiText("外部推送·{0}", (op.source || uiText('未知来源')))
    : (op.username || (op.id != null ? uiText("用户 {0}", op.id) : uiText('未知')));
  return h('span', { class: 'dim', style: 'font-size:12px;margin-left:8px' }, uiText("操作：{0}", label));
}

Views.reqDetail = async function (id, pidHint) {
  stopReqPoll();
  stopReqTeamPoll();
  // REQ-2026-1680（设计契约 §7.1/§8.1）：进入即 abort 旧详情页在途请求并换新 AbortController；
  // epoch+1 使旧 epoch 的一切 await 后写入（含 catch）复核失败静默丢弃；终态旗标归零
  if (reqDetailAbort) reqDetailAbort.abort();
  reqDetailAbort = new AbortController();
  const epoch = ++reqDetailEpoch;
  reqDetailTerminalHandled = false;
  const signal = reqDetailAbort.signal;
  const detailPath = currentPath();
  // REQ-2026-1779（AC6）：首查与轮询统一判序——本 epoch 新建守卫（同 key 旧代际自动作废），
  // 初始 ttP 与 scheduleTeamTaskPoll 经 ctx.ttSeq 共用同一守卫：后发先至的过期响应按序号丢弃，
  // 同页首查慢响应不得覆盖更新的轮询数据（epoch/路径守卫只覆盖重入，不覆盖同 epoch 内竞态）
  const ttSeq = typeof ReqSeq !== 'undefined' ? ReqSeq.create('req-team-task:' + id) : null;
  let ttSeqNo = 0;
  let req = null;
  let local = null;
  let detailError = null;

  // REQ-2026-1680（设计契约 §8.1/§9 M1/M2）：首屏并行——详情 DTO（?include=obsFast,roundStats 路由层
  // 并行嵌入观测快段与累计统计）与初始 team-task 同拍 t0 发起。team-task 凭 DB 列表快照 hint 预判
  //（深链/刷新无 hint 时于详情返回后补发，不阻塞首绘）；失败包装 __ttError 不阻塞详情首屏（既有 catch 降级语义）
  const hint = reqById(id);
  // REQ-2026-1743 P0：规范化 hop 重入复用首取 DTO——同 id 且 3s 新鲜窗口内单次消费，
  // 消除 hop 双取（hop 前后同需求同 DTO，零时态差）；异 id/过期回落正常直发。
  // 终态整页重绘与项目切换重绘不经本槽（必要刷新语义不变）；登出由全清语义覆盖
  const stashHit = (reqDetailDtoStash && String(reqDetailDtoStash.id) === String(id)
    && Date.now() - reqDetailDtoStash.at < 3000) ? reqDetailDtoStash : null;
  if (stashHit) reqDetailDtoStash = null; // 单次消费：仅紧随其后的规范化重入使用
  const detailP = stashHit
    ? Promise.resolve(stashHit.d)
    : API.getRequirement(id, { signal, include: 'obsFast,roundStats' });
  let ttP = (hint && hint.teamTaskId)
    ? API.getRequirementTeamTask(id, undefined, { signal }).catch(e => ({ __ttError: e }))
    : null;
  // REQ-2026-1779：首查发起即领取序号（与后续轮询拍共用同一守卫判序）
  if (ttP && ttSeq) ttSeqNo = ttSeq.next();

  // 需求表优先：直接打开详情 / 刷新也能拿到真实数据 + 时间线 + 任务历史
  try {
    const d = await detailP;
    // 响应晚到时先判断当前路由，再修改全局项目和侧栏，避免把用户带回旧项目。
    if (!reqDetailFresh(epoch, detailPath) || signal.aborted) return h('div');
    if (d && d.requirement) {
      local = d;
      req = mapLocalReq(d.requirement);
      req.events = (d.events || []).map(e => ({
        time: fmtEvtTime(e.createdAt), text: e.message,
        tone: e.eventType === 'agent_error' ? 'red' : e.eventType === 'agent_success' ? 'green' : 'gray',
        type: e.eventType, payload: e.payload || null,
        // REQ-2026-1569：原始 UTC ISO 透传（additive）——轮次过程视图按时间升序排序消费；
        // 既有 time/text/tone/type/payload 键与「操作记录」渲染逐字不变
        at: e.createdAt || null,
      }));
      req.tasks = d.tasks || [];
      req.forwards = d.forwards || []; // 转发记录（本地需求 → 外部需求平台）
      // REQ-2026-1569（设计 §3.2）：详情顶层 rounds 摘要（round_no 升序；single=[]；
      // 旧响应缺键防御回落 mapLocalReq 的 []）；全量 RoundDto 由轮次时间线区块按需拉取
      if (Array.isArray(d.rounds)) req.rounds = d.rounds;
      // 详情所属项目同步到全局上下文，确保点「返回需求列表」后能看到这条需求
      const pid = Number(d.requirement.projectId);
      if (pid && state.projectId !== pid && DB.projects.some(p => p.id === pid)) {
        state.projectId = pid;
        localStorage.setItem('hd-project', String(pid));
        buildProjSwitch();
        buildSidebar();
      }
    }
  } catch (e) { detailError = e; }
  if (!reqDetailFresh(epoch, detailPath) || signal.aborted) return h('div');
  // 列表中的本地需求只有精简字段，不能在请求失败时冒充最新详情或继续提供写操作。
  if (!req && hint && !hint.localId && (!detailError || detailError.status === 404)) req = hint;
  if (!req) {
    // REQ-2026-1503：空态不 404——新深链携带 pidHint 时返回该项目需求管理 TAB（URL 已带项目上下文，
    // pidHint 项目不在 DB.projects 回落 /projects）；旧路径兼容无 pidHint → 当前项目 TAB → /projects
    const hintProj = pidHint ? DB.projects.find(p => String(p.id) === String(pidHint)) : null;
    const backPath = pidHint
      ? (hintProj ? reqListPath({ projectId: hintProj.id }) : '/projects')
      : reqListPath(null);
    const back = h('button', { class: 'btn', onclick: () => navigate(backPath) }, uiText('返回需求列表'));
    if (detailError && detailError.status !== 404) {
      return emptyState(uiText("需求详情加载失败。{0}", detailError.message),
        h('div', { style: 'display:flex;gap:8px' }, back,
          h('button', { class: 'btn primary', onclick: () => render() }, uiText('重试'))));
    }
    return emptyState(uiText('需求不存在'), back);
  }
  // REQ-2026-1503 URL 规范化：以详情 DTO 的 projectId 为权威，旧路径/错 pid 一律收敛到规范深链
  // （单一规则同时覆盖旧书签兼容重定向与错 pid 自愈；projectId 缺失防御态就地渲染不跳转）。
  // early-return 先于 renderReqDetail（含轮询调度）——兼容/规范化 hop 期间不启动任何轮询
  const canonicalPid = Number(req.projectId);
  const canonicalPath = canonicalPid
    ? '/projects/' + canonicalPid + '/requirements/' + req.id
    : null;
  if (canonicalPath && currentPath() !== canonicalPath) {
    // REQ-2026-1743 P0：跳规范路径前把已取 DTO 存入复用槽（同 id 单次消费，3s 新鲜窗口），
    // 重入复用消除 hop 双取；local 为空（取数失败/空 DTO）不存槽，重入按正常路径直发
    if (local && local.requirement) {
      reqDetailDtoStash = { id: String(id), at: Date.now(), d: local };
    }
    navigate(canonicalPath);
    return h('div'); // 占位：hashchange 触发规范路径重渲染
  }
  // REQ-2026-1680（设计契约 §8.1/§8.3）：首绘不 await team-task——初始即终态的死循环防护由回写旗标承接。
  // 深链无 hint：teamTaskId 只能来自详情 DTO，详情返回后即刻补发（不 await，不阻塞首绘）
  if (req.teamTaskId && !ttP) {
    ttP = API.getRequirementTeamTask(req.id, undefined, { signal }).catch(e => ({ __ttError: e }));
    // REQ-2026-1779：深链无 hint 补发首查同样领取序号（本 epoch 唯一在途首查）
    if (ttSeq) ttSeqNo = ttSeq.next();
  }
  // ctx：本 epoch 渲染上下文（轮询/面板写入前复核 + 初始回写宿主实例引用）
  // REQ-2026-1779：ttSeq 随 ctx 传入轮询——首查与轮询共用同一判序守卫（统一请求管理）
  const ctx = { epoch, detailPath, signal, ttP, ttSeq };
  const body = renderReqDetail(req, local, null, ctx);
  if (ttP) ttP.then(r => {
    // await 后复核（epoch+路径）：过期/已离开 → 静默丢弃
    if (!reqDetailFresh(epoch, detailPath)) return;
    // REQ-2026-1779（AC6）：判序复核——首查慢响应迟到时若已有更新的轮询拍发起（序号更新），
    // 按序号丢弃过期首查结果，不得覆盖轮询已回写的新数据（后发先至防乱序）
    if (ttSeq && !ttSeq.accept(ttSeqNo)) return;
    // 等价改前 catch：teamTask=null，首绘「加载中」占位即降级态，轮询已启动会重试并展示错误
    if (r && r.__ttError) return;
    const tt = (r && r.teamTask) || null;
    // REQ-2026-1678（设计 §4.7）：初始拉取成功顺带写入模块级 tt 缓存（零新增请求；失败路径不写，
    // 保留上一拍已知值）；观测摘要读取守卫 taskId 匹配才消费，绝不拿别的任务进度冒充
    // D3 返修：写入后一次性纠偏「缓存未知时首绘」的同 taskId 摘要（首绘竞态兜底）
    if (tt) { obsTtCache = { taskId: tt.taskId || req.teamTaskId, tt }; obsNotifyTtCacheWritten(); }
    // 宿主用本 epoch 渲染创建的实例引用（回写可能先于 paint 到达，全局 id 查询会命中旧页同名宿主）；
    // 节点身份天然保证写入本页，paint 后自然可见
    if (ctx.teamTaskHostEl) ctx.teamTaskHostEl.replaceChildren(teamTaskBlock(req, tt));
    refreshAgentcoreCard(req, tt, (req.tasks || [])[0] || null, ctx.agentcoreHostEl);
    if (tt && tt.processing === false && !reqDetailTerminalHandled) {
      // 初始即终态：停轮询（防「轮询→终态重绘→再轮询」死循环）+ 一次性对比填充。
      // 不 toast、不 render()：详情 DTO 与 tt 同拍并行拉取，首绘时间线/事件已是新鲜数据
      //（与改前「初始即终态不 toast 不重绘」语义一致）；避免 render→重入→再终态 死循环
      reqDetailTerminalHandled = true;
      stopReqTeamPoll();
      if (ctx.teamComparisonHost) fillTeamComparison(req, ctx.teamComparisonHost);
    }
  });
  // REQ-2026-1747（FE-3，design §8.2）：挂载末尾注册离开清理 disposer（下次 render 先于 paint 执行；
  // 幂等、try/catch 隔离）。typeof 守卫（1708 范式）：隔离 vm 单测无 HDTeardown 时跳过，不破坏既有用例。
  if (typeof registerViewTeardown === 'function') registerViewTeardown(body, reqDetailLeaveCleanup);
  return body;
};

/* ==================== REQ-2026-1507：详情页描述区胶囊化 ==================== */

// REQ-2026-1507：详情页胶囊展开态页面级记忆（参照 views-agent-teams.js collapsedKeys 先例提升为模块级——
// 终态整页重绘会重建 Views.reqDetail 闭包，闭包级 Set 会被重置，不满足「终态重绘不重置」）。
// key = req.id + ':' + capsuleKey（'idea'|'desc'|'env'）；仅同一浏览器页面会话内记忆（含路由离开再进入），
// 2.5s 轮询原地刷新与终态整页重绘不重置；浏览器整页刷新恢复默认全收起（不持久化，设计 §2.2/§3.7 显式声明）。
const reqCapsuleOpenKeys = new Set();

/** REQ-2026-1507：详情页描述区胶囊区块（设计 §2.1，替代原「需求描述/系统生成开发环境描述」两个全量渲染 panel）。
    三胶囊（原始需求/AI 增强需求/环境需求）恒定渲染、默认全部收起；胶囊头交互参照 views-projects.js
    discoveryToolbarWidget 先例（role=button / tabindex=0 / aria-expanded / click+Enter+Space preventDefault）；
    切换仅区块内局部重绘（胶囊元素常驻保焦点，展开宿主重建），不调 app.js render()、不重启轮询、不重置滚动；
    展开内容复用 panel()（非 collapsible——折叠语义由胶囊头承担）；展开态经模块级 Set 恢复（终态重绘不重置）。
    REQ-2026-1511：teamTaskId 非空时在三胶囊之后追加第四「复盘查看」胶囊（打开历史抽屉，非折叠语义）；
    canDevelop 由 renderReqDetail 传入（权限判定单点），仅决定抽屉 hideTrigger（浏览者只读，1489 口径）。
    REQ-2026-1731：可选第三参 tailCapHost = 尾部胶囊宿主（additive）——「交付成果」胶囊头经
    reqDeliverablesPanel 挂入该宿主，并入本行末位（「复盘查看」之后同排）；宿主 display:contents，
    胶囊直接参与行 flex 布局（gap/wrap 与既有胶囊同款）；null/空宿主不追加任何节点，胶囊行与现状逐字一致。 */
function reqCapsuleBlock(req, canDevelop, tailCapHost) {
  const idea = req.idea || '';
  const desc = req.desc || '';
  const accept = req.accept || '';
  // 字数 meta（仅展示，不改数据，设计 §2.1.2）：desc/accept 为富文本，经离屏 div（不挂 DOM）取纯文本字符数；
  // desc==='（暂无描述）' 为 mapLocalReq 兜底文案（编辑弹窗同款还原先例），按空内容计 0 字
  const plainLen = html => {
    const d = document.createElement('div');
    d.innerHTML = html || '';
    return d.textContent.length;
  };
  const descEmpty = !desc || desc === uiText('（暂无描述）');
  const caps = [
    { key: 'idea', name: uiText('原始需求'), meta: idea ? uiText("{0} 字", idea.length) : uiText('未留存') },
    { key: 'desc', name: uiText('AI 增强需求'), meta: uiText("{0} 字", (descEmpty ? 0 : plainLen(desc))) },
    { key: 'env', name: uiText('环境需求'), meta: uiText("{0} 字", plainLen(accept)) },
  ];
  // 展开内容（设计 §2.1.3/§3.3/§3.4）：idea 纯文本渲染（绝不走 html 注入，不新增 XSS 面）；
  // desc 与原全量渲染逐字同款 req-desc html 口径；env 按首个连续「【验收标准】」边界分段——
  // 有边界 → 基线段 + 虚线分隔 + 验收标准块（标记行逐字保留、不另加标题），无边界 → 整体单块（确定性降级）
  function bodyOf(key) {
    if (key === 'idea') {
      return idea
        ? [h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:13.5px;line-height:1.7' }, idea)]
        : [h('div', { class: 'dim', style: 'font-size:13px' }, uiText('原始想法未留存'))];
    }
    if (key === 'desc') return [h('div', { class: 'req-desc', html: desc || uiText('（暂无描述）') })];
    if (!accept) return [h('div', { class: 'dim', style: 'font-size:13px' }, uiText('（暂无环境描述）'))];
    const idx = HDLocale.criteriaIndex(accept);
    if (idx < 0) return [h('div', { class: 'req-desc', html: accept })];
    return [
      h('div', { class: 'req-desc', html: accept.slice(0, idx) }),
      h('div', { class: 'req-desc', style: 'border-top:1px dashed var(--line);margin-top:10px;padding-top:10px', html: accept.slice(idx) }),
    ];
  }
  // REQ-2026-1707：胶囊行置顶为左列首模块——顶距去掉（原 margin:10px 0），行顶边与右列「基本信息」panel 对齐
  //（1533 首模块同款口径）；下方 10px 节奏保持
  const row = h('div', { class: 'req-content-links' });
  const host = h('div', null); // 展开宿主：收起时为空不占位
  for (const c of caps) {
    const key = req.id + ':' + c.key;
    const toggle = () => {
      if (reqCapsuleOpenKeys.has(key)) reqCapsuleOpenKeys.delete(key);
      else reqCapsuleOpenKeys.add(key);
      draw();
    };
    const chev = icon('hd-chevron', 16);
    const nameEl = h('span', { style: 'font-weight:600' }, c.name);
    // 切换时保留焦点，展开样式由 aria-expanded 决定。
    c.cap = h('span', {
      role: 'button', tabindex: '0', 'aria-expanded': 'false', title: uiText("展开/收起{0}", c.name),
      onclick: toggle,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
    }, nameEl, h('span', { class: 'dim', style: 'font-size:11px' }, c.meta), chev);
    c.chev = chev;
    row.append(c.cap);
  }
  // REQ-2026-1511：复盘查看胶囊——追加在三胶囊之后，仅 teamTaskId 非空渲染（与旧按钮行同键门禁）。
  // 「打开抽屉」非折叠语义：不加 aria-expanded/chevron、不进 reqCapsuleOpenKeys 记忆 Set（设计 §2.1.3）。
  // click/Enter/Space 打开历史复盘抽屉：开发者全功能（抽屉内发起新复盘走 1498 确认漏斗）；
  // 浏览者 hideTrigger:true 只读（1489 口径，与旧「历史复盘」按钮 onclick 逐字同款）。
  if (req.teamTaskId) {
    const openReview = () => openRequirementReviewHistory(req, canDevelop ? undefined : { hideTrigger: true });
    row.append(h('span', {
      id: 'req-review-capsule',
      role: 'button', tabindex: '0', title: uiText('查看复盘历史与报告'),
      onclick: openReview,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openReview(); } },
    }, h('span', { style: 'font-weight:600;color:var(--ink2)' }, uiText('复盘查看')), icon('hd-history', 16)));
  }
  // REQ-2026-1731：尾部胶囊宿主追加在行末位（「复盘查看」之后）——「交付成果」胶囊头由
  // reqDeliverablesPanel 挂入；宿主缺失（外部快照/deliverables 文件缺失）时不追加，行 DOM 与现状逐字一致
  if (tailCapHost) row.append(tailCapHost);
  function draw() {
    // REQ-2026-1721（B，设计 §2.B.5）：胶囊局部重绘前撤销旧展开内容参考图 objectURL，
    // 重绘后水合新展开内容的正文参考图（Bearer blob；历史内联 data: 图原样渲染零回退）
    revokeBodyImages(host);
    host.replaceChildren();
    for (const c of caps) { // 固定顺序 idea→desc→env
      const open = reqCapsuleOpenKeys.has(req.id + ':' + c.key);
      c.cap.setAttribute('aria-expanded', String(open));
      // ICON-01（I088/I089）：折叠 hd-chevron / 展开 hd-chevron-up 成对
      const freshChev = icon(open ? 'hd-chevron-up' : 'hd-chevron', 16);
      c.chev.replaceWith(freshChev); c.chev = freshChev;
      if (open) host.append(panel({ title: c.name, class: 'mt', body: bodyOf(c.key) }));
    }
    hydrateBodyImages(host);
  }
  draw();
  return h('div', null, row, host);
}

/* ==================== REQ-2026-1592：AgentCore 状态卡团队/单兵双通道 ==================== */

/** AgentCore 状态卡（纯函数，设计 §1.1-§1.5/§2.1）：winner 仲裁共享 execCellText 单一事实源
    （仅消费其输出做展示映射，不重复 P1-P5 判定）；执行方式/集成实例/最近任务三行 + 状态驱动 sub +
    底部协议小字。tt = 团队进度 DTO（可为 null：初始拉取失败/轮询失败按 §1.4 门禁向下回落，绝不显「加载中」）；
    liveAgentTask = 单兵轮询当拍新鲜任务（缺省回落 req.tasks[0]）。
    契约：docs/design/2026-12-18-req-2026-1592-agentcore-card-dual-channel.md */
function agentcoreCardPanel(req, tt, liveAgentTask) {
  const ex = execCellText(req);
  const soloTask = liveAgentTask || (req.tasks || [])[0] || null;
  // winner 映射（D1）：排队 P1 / 单兵 P3 / 团队 P2+P4（队列绑定即团队下发）/
  // 队列绑定兜底（ex.empty 但队列行存在，期望 7 防御窗口）/ 未下发（真 P5：无队列行且无执行历史）
  const queueFallback = ex.empty && req.queueStatus != null;
  const winner = ex.pending ? 'queue'
    : !ex.empty && req.lastExecChannel === 'solo' ? 'solo'
    : !ex.empty || queueFallback ? 'team'
    : 'none';

  // 执行方式行：通道徽标（身份色：团队紫/单兵青/排队琥珀/未下发灰）+ 名称。
  // 团队/排队逐字消费 ex.text（已含「团队（名称未知）」兜底与脱敏 ws 后缀），完整 ws 进 title（1563 D5 同款）；
  // 单兵按 D3 直接消费 DTO 原始字段（名缺回落 agentId，不消费/不切分 ex.text），智能体 ID 进 title
  const modeBadge = winner === 'queue' ? badge(uiText('排队'), 'amber')
    : winner === 'solo' ? badge(uiText('单兵'), 'cyan')
    : winner === 'team' ? badge(uiText('团队'), 'purple')
    : badge(uiText('未下发'), 'gray');
  let modeName = null;
  if (winner === 'solo') {
    const soloName = req.lastExecAgentName || req.agentId;
    modeName = soloName
      ? h('span', { title: req.agentId ? uiText("智能体 ID：{0}", req.agentId) : null }, soloName)
      : h('span', { class: 'dim' }, '—');
  } else if (queueFallback) {
    // D2：卡片本地组合队列绑定名称/ws（与 execCellText 内部 withWs/fullOf 同构，不改单一事实源、不参与仲裁）
    const name = req.queueTeamName || uiText('团队（名称未知）');
    const ws = req.queueWorkspaceId;
    modeName = h('span', { title: ws ? name + ' · ' + ws : name }, ws ? name + ' · ' + maskWsId(ws) : name);
  } else if (winner !== 'none') {
    modeName = h('span', { title: ex.full || ex.text }, ex.text);
  }

  // 集成实例行（D4）：团队 lastExecAcInstance ?? queueAcInstance；单兵 agentInstance；排队 queueAcInstance；
  // 未下发恒「—」；缺失不猜不造数（1558 D6/1563/1570 同名不猜纪律）
  const instance = winner === 'solo' ? req.agentInstance
    : winner === 'queue' ? req.queueAcInstance
    : winner === 'team' ? (req.lastExecAcInstance ?? req.queueAcInstance)
    : null;

  // 状态徽标来源优先级（§1.4/D6，不造状态，全部复用既有词汇表）：
  // 队列 pending > 活跃团队进度（teamTaskId && tt 非 null，tt=null 跳过绝不「加载中」）>
  // 单兵任务（winner=单兵门禁，防旧单兵任务遮蔽团队最近一次执行）> 队列行 QUEUE_META（承接取消后终态）> 无徽标
  let statusMeta = null;
  if (req.queueStatus === 'pending') statusMeta = QUEUE_META.pending;
  else if (req.teamTaskId && tt) statusMeta = { label: HDLocale.label(tt.statusLabel) || tt.status, tone: TEAM_TASK_TONE[tt.status] || 'gray' };
  else if (winner === 'solo' && soloTask) statusMeta = TASK_BADGE_META[soloTask.status] || { label: soloTask.status, tone: 'gray' };
  else if (req.queueStatus != null) statusMeta = QUEUE_META[req.queueStatus] || { label: req.queueStatus, tone: 'gray' };

  // 最近任务行（§1.3/D5）：copyChip 完整任务号（团队 ULID / 单兵 '#N'，零加工）+ 状态徽标；
  // 无任务号显「—」——徽标依附状态来源而非任务号（failed 派发无历史时「—」+失败徽标如实呈现）
  const taskChip = req.lastExecTaskId ? copyChip(req.lastExecTaskId) : null;
  // 窄列防溢出（§1.3「长 ULID 折行不溢出」）：芯片允许收缩（内部 span 既有 ellipsis 提前生效，
  // title/复制仍含全文）；消费侧实例样式，ui.js copyChip 组件逐字不动
  if (taskChip) { taskChip.style.minWidth = '0'; taskChip.style.maxWidth = '100%'; }
  const taskNode = h('span', { style: 'display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;max-width:100%' },
    taskChip || h('span', { class: 'dim' }, '—'),
    statusMeta ? badge(statusMeta.label, statusMeta.tone) : null);

  // sub 状态驱动一句话（§1.5，与 winner/徽标同源；teamProcessing 与 :2035 同式；
  // 队列绑定兜底 D7 走「最近一次执行 · {状态}」——最近一次派发尝试语义；无可靠状态来源不造状态）
  const teamProcessing = !tt || tt.processing !== false;
  const sub = ex.pending ? uiText('已入队 · 等待自动派发')
    : winner === 'none' ? uiText('尚未下发')
    : winner === 'team' && req.teamTaskId && teamProcessing ? uiText('团队执行中 · 每 2.5s 自动刷新')
    : winner === 'solo' && soloTask && soloTask.status === 'running' ? uiText('单兵执行中 · 每 2.5s 自动刷新')
    : uiText("最近一次执行{0}", (statusMeta ? ' · ' + statusMeta.label : ''));

  const rows = kvGrid([
    [uiText('执行方式'), h('span', { style: 'display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap;max-width:100%' }, modeBadge, modeName)],
    [uiText('集成实例'), instance || h('span', { class: 'dim' }, '—')],
    [uiText('最近任务'), taskNode],
  ]);
  // 窄列防溢出（§1.3「长 ULID 折行不溢出」）：kv 网格 1fr 列 dd 默认 min-width:auto 会被芯片
  // min-content（170+5+16=191px）撑开；消费侧实例样式 dd min-width:0 + 行容器 max-width:100% +
  // 芯片 min-width:0 让芯片在列内收缩省略（title/复制仍含全文）——ui.js kvGrid/copyChip 组件逐字不动
  rows.querySelectorAll('dd').forEach(dd => { dd.style.minWidth = '0'; });
  return panel({
    title: 'AgentCore', class: 'mt', sub,
    body: [
      rows,
      // 只有存在执行记录时才说明该次执行的通道。尚未派发的需求没有可确认的协议。
      req.lastExecTaskId && req.lastExecChannel && h('div',
        { class: 'dim', style: 'font-size:11.5px;margin-top:12px;line-height:1.6' },
        req.lastExecChannel === 'team' ? uiText('团队协作 · AgentTeams') : uiText('单兵执行 · AG-UI')),
    ],
  });
}

// 团队任务结束后，活跃任务号可能被清空，且不会产生单兵任务行。
// 与基本信息使用同一次执行快照，不把历史编号当作活跃任务轮询。
function reqHistorySummary(req) {
  if (req.teamTaskId || !req.lastExecTaskId) return null;
  const team = req.lastExecChannel === 'team';
  if (!team && (req.tasks || []).length) return null;
  const usage = sumExecUsage(req.lastExecUsage);
  const name = team ? req.lastExecTeamName : req.lastExecAgentName;
  return h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;overflow-wrap:anywhere' },
    badge(team ? uiText('团队') : uiText('单兵'), team ? 'purple' : 'cyan'),
    name ? h('span', null, name) : null,
    copyChip(req.lastExecTaskId),
    usage ? h('span', { class: 'dim' }, uiText("Token 用量 {0}", usage.total.toLocaleString(HDLocale.tag))) : null);
}

/** 卡片宿主刷新助手（§1.6/§2.3）：宿主 #req-agentcore-card 存在且 isConnected 时 replaceChildren 原地重建
    （digestHost 先例同款）；宿主不存在（外部快照/已离开详情）静默跳过，不触碰宿主外节点。
    REQ-2026-1680（设计契约 §7.2/§8.3）：第四参 hostEl 可选 additive——初始 tt 回写可能先于 paint 到达，
    传入本 epoch 渲染创建的宿主实例（节点身份保证写入本页，不查全局 id）；缺省 = 既有全局查找 + isConnected 守卫逐字 */
function refreshAgentcoreCard(req, tt, liveAgentTask, hostEl) {
  const host = hostEl || document.getElementById('req-agentcore-card');
  if (host && (hostEl || host.isConnected)) host.replaceChildren(agentcoreCardPanel(req, tt, liveAgentTask));
}

/* ==================== REQ-2026-1754：复制 Markdown 链接（顶层纯函数，便于单测） ==================== */

/** 标题转义（Markdown 链接文本安全形）：换行/回车/制表符及连续空白折叠为单空格并 trim；
    再先转义反斜杠、后转义方括号（\、[、]），保证标准 Markdown 渲染器解析为一条链接且文本语义不变。
    标题空/异常（null/undefined/无法字符串化）返回 ''，由 reqMdLinkText 回退为仅编号 */
function reqMdEscapeTitle(title) {
  let s = '';
  try { s = String(title == null ? '' : title); } catch (e) { return ''; }
  s = s.replace(/\s+/g, ' ').trim();
  return s.replace(/\\/g, '\\\\').replace(/\[/g, '\\[').replace(/\]/g, '\\]');
}

/** 绝对链接 = location.origin + 部署前缀 API.basePath（REQ-2026-1519 唯一前缀来源，根路径 ''/子路径 '/lightout'）
    + '#' + 需求详情规范路由 reqDetailPath（REQ-2026-1503）。
    严禁读 location.href、严禁携带 '?' 及其后任何内容（session/theme/filter 等一次性参数与链接无关） */
function reqMdLinkUrl(req) {
  return location.origin + API.basePath + '#' + reqDetailPath(req);
}

/** 剪贴板文本 = [转义标题](绝对链接)；标题空/异常回退为仅编号（req.id 真实 code，不做大小写/格式改写），
    绝不产出 'undefined'/'null' 文本 */
function reqMdLinkText(req) {
  const label = reqMdEscapeTitle(req && req.title) || String(req && req.id != null ? req.id : '');
  return '[' + label + '](' + reqMdLinkUrl(req) + ')';
}

/** 需求详情渲染：本地/已入库需求可下发与流转；快照只读外部需求只读。
    teamTask = 团队任务初始进度（REQ-2026-1680 起首绘恒 null——初始 tt 并行非阻塞回写，设计契约 §8）。
    ctx = 本 epoch 渲染上下文（REQ-2026-1680，可选）：{ epoch, detailPath, signal, ttP }；
    渲染时回填宿主实例引用（teamTaskHostEl/agentcoreHostEl/teamComparisonHost）供初始回写使用 */
function renderReqDetail(req, local, teamTask, ctx) {
  // REQ-2026-1047：整页重绘前撤销旧页面对比截图的 objectURL（含单兵任务块宿主），防内存泄漏
  revokeComparisonImages(document.getElementById('main'));
  // REQ-2026-1721（B，设计 §2.B.5）：整页重绘前撤销旧页面正文参考图的 objectURL（对比截图同款范式）
  revokeBodyImages(document.getElementById('main'));
  // REQ-2026-1604（D5/§2.6）：整页重绘（含终态探测重绘）清空该需求轮次详情缓存——
  // 收敛数据可能已更新，重绘后选中轮按需重拉；选中态/展开态模块级记忆保留不重置。
  // R1：实时兜底缓存随详情缓存一并清空（重绘后选中历史轮按需重新兜底）。
  for (const k of Array.from(reqRoundDetailCache.keys())) {
    if (k.indexOf(req.id + ':') === 0) reqRoundDetailCache.delete(k);
  }
  for (const k of Array.from(reqRoundLiveFallback.keys())) {
    if (k.indexOf(req.id + ':') === 0) reqRoundLiveFallback.delete(k);
  }
  // REQ-2026-1683（设计 §4.2）：交付证据缓存随详情缓存一并清空（重绘后选中轮按需重拉）
  for (const k of Array.from(reqRoundEvidenceCache.keys())) {
    if (k.indexOf(req.id + ':') === 0) reqRoundEvidenceCache.delete(k);
  }
  // REQ-2026-1770（E01）：配置快照缓存随详情缓存一并清空（重绘后选中轮按需重拉；胶囊「混合」标记随数据新鲜度重置）
  for (const k of Array.from(reqRoundConfigSnapCache.keys())) {
    if (k.indexOf(req.id + ':') === 0) reqRoundConfigSnapCache.delete(k);
  }
  const isLocal = !!req.localId;
  const statusMeta = formatReqStatus(req.status);
  // REQ-2026-1740（T2）：deploy 完成路径改指向 done（原 deploy→online「上线」）；done 无 nextStep（终态）
  const nextStep = { designing: ['dev', uiText('开始开发')], dev: ['test', uiText('提交测试')], test: ['deploy', uiText('验收通过')], deploy: ['done', uiText('完成')] }[req.status];
  const canDispatch = isLocal && (req.status === 'review' || req.status === 'dev');
  const runningTask = (req.tasks || []).find(t => t.status === 'running');
  const agentTask = (req.tasks || [])[0] || null;
  // REQ-2026-1489（设计 §5.4）：下发/流转/转发/删除/复盘触发属 developer 级，浏览者隐藏；
  // 历史复盘/阻塞详情为只读查看，全角色保留（浏览者经 hideTrigger 隐藏抽屉内全部触发按钮）
  const canDevelop = canDevelopProject(projectOfReq(req));

  const actions = [
    h('button', { class: 'btn ghost', onclick: () => navigate(reqListPath(req)) }, icon('hd-back', 16), uiText('返回需求列表')),
    statusBadge(statusMeta),
    priTag(req.priority),
  ];
  if (isLocal && canDevelop) {
    // REQ-2026-1501：编辑门禁升级为共享可编辑性口径（reqEditLock，data.js）——
    // 1500 仅在队锁基础上叠加状态白名单（仅 review）与本地性锁；
    // 非 review 本地需求由 1500 的「在队外可编辑」收紧为「禁用 + 分类原因」（设计 §1.3 行为变化声明）。
    // 前端禁用态为第一道提示，后端 PATCH 实时查库 422 为最终权威（防 API 直调与竞态绕过）
    const editLock = reqEditLock(req);
    actions.push(h('button', {
      class: 'btn', disabled: editLock.editable ? null : true,
      title: editLock.editable ? uiText('编辑需求字段') : editLock.reason,
      onclick: () => { if (editLock.editable) openEditReqModal(req, local); },
    }, icon('hd-edit', 16), uiText('编辑')));
    if (!editLock.editable) actions.push(h('span', { class: 'hint req-lock-reason' }, editLock.reason));
    // REQ-2026-1603（契约⑥，设计 §2.8.1）：done 需求「继续修改」入口（REQ-2026-1740：online 并入 done）——
    // 渲染条件镜像后端预检（活跃轮次/活跃队列/running 单兵任务任一命中即隐藏），后端 422 为最终权威；
    // viewer 天然不渲染（canDevelop=false，AC-11 前端入口不可用）；不受 reqEditLock 状态白名单限制
    //（openVisualSupplementModal 补建通道同款先例：终态需求的轻量回续入口）
    // REQ-2026-1733（Q9 已决 C）：流程需求完成后不可继续修改——入口隐藏并展示引导文案
    //（后端 continue-modify 对流程需求 422 为最终权威；普通需求行为逐字不变）；
    // 流程身份消费详情原始 DTO additive 字段（§8.3，mapLocalReq 不承载）
    const wfRawReq = (local && local.requirement) || {};
    const isWorkflowReq = wfRawReq.workflowInstanceId != null || wfRawReq.workflowDefinitionId != null;
    // REQ-2026-1732（设计 §2.3/§3.3）：渲染条件与可用态拆两层——可见态（done 渲染）与可用态（常量门禁）分离
    //（disabled/title/aria-disabled + onclick 早退零弹窗零请求；复用既有 .btn.primary:disabled/.btn:disabled，零新增 CSS）；
    // 可用态消费 data.js 镜像常量（与后端 E-RND-31 同一口径）
    // REQ-2026-1746：允许集合 ['done'] 恢复 done 续轮——done 可见且可点击（1732 两层渲染结构/活跃性守卫三项零改动），
    // 非 done 状态仍置灰禁用+提示（1732 UX 保留）；渲染层状态集合 ['done'] 不变
    // REQ-2026-1733 合并口径：两检查串联——流程需求走 Q9 引导分支（入口隐藏），
    // 普通需求走两层渲染（done 可点击），各自文案独立不互相覆盖
    const continueModifyVisible = ['done'].includes(req.status)
      && !(req.rounds || []).some(r => r.status === 'pending' || r.status === 'running')
      && !ACTIVE_QUEUE_STATUSES.includes(req.queueStatus)
      && !runningTask;
    const continueModifyEnabled = continueModifyVisible
      && CONTINUE_MODIFY_ALLOWED_STATUSES.includes(req.status);
    if (isWorkflowReq && ['done'].includes(req.status) && canDevelop) {
      actions.push(h('span', { style: 'font-size:12px;color:var(--ink2)' },
        uiText('流程需求完成后不可修改，如需变更请新建需求')));
    } else if (continueModifyVisible) {
      actions.push(h('button', {
        class: 'btn primary',
        disabled: continueModifyEnabled ? null : true,
        title: continueModifyEnabled ? null : continueModifyBlockedHint(req.status),
        'aria-disabled': continueModifyEnabled ? null : 'true',
        onclick: () => { if (!continueModifyEnabled) return; openContinueModifyReq(req, local); },
      }, icon('hd-dispatch', 16), uiText('继续修改')));
    }
    if (canDispatch) {
      actions.push(h('button', { class: 'btn primary' + (runningTask ? ' disabled' : ''), disabled: runningTask ? true : null,
        onclick: () => { if (!runningTask) openDispatchReq(req); } },
      icon('hd-dispatch', 16), runningTask ? uiText('执行中…') : uiText('下发执行')));
    }
    if (nextStep) {
      // ICON-01（I087）：验收通过用完成勾明确语义（与视觉场景判定/任务自动完成分别记录）；其余阶段流转沿用右箭头
      const stepIcon = nextStep[1] === uiText('验收通过') ? 'hd-done' : 'hd-arrow';
      actions.push(h('button', { class: 'btn', onclick: () => transitionReq(req, nextStep[0], nextStep[1]) },
        icon(stepIcon, 16), nextStep[1]));
    }
    // 转发到外部需求平台（创建时未转发 / 追加转发到其它目标项目）
    actions.push(h('button', { class: 'btn', onclick: () => openForwardReqModal(req) }, icon('hd-forward', 16), uiText('转发')));
    actions.push(h('button', { class: 'btn danger', onclick: () => deleteReq(req) }, icon('hd-trash', 16), uiText('删除需求')));
  }

  // 执行记录：每条任务单独一个 host，running 时轮询原地更新
  const taskList = (req.tasks || []).map(t => h('div', { id: 'req-task-' + t.id, class: 'req-task-entry' },
    taskResultBlock(t)));

  // 团队任务进度块（HD-BUG-005）：teamTaskId 非空即展示，轮询 GET /team-task 原地刷新；
  // 团队下发不产生 agent_task，历史单兵任务仍照常展示在下方。
  // 复盘入口（REQ-2026-1046 → REQ-2026-1511）：旧『复盘/历史复盘』按钮行已移除，入口收敛为胶囊行
  // 『复盘查看』胶囊（reqCapsuleBlock，teamTaskId 非空才显示）；进度块与对比宿主仍在轮询宿主之外
  const teamProcessing = !teamTask || teamTask.processing !== false;
  // REQ-2026-1047：对比宿主外置于轮询宿主 #req-team-task（原复盘按钮行同款隔离范式）：
  // processing 期间宿主为空（不渲染对比、不发请求），2.5s 进度重绘不影响本区块；
  // 终态经整页重绘后由 fillTeamComparison 一次性拉取填充
  const teamComparisonHost = req.teamTaskId ? h('div', { id: 'req-team-comparison' }) : null;
  // REQ-2026-1680：进度块内宿主提取为实例引用——初始 tt 回写先于 paint 到达时按节点身份写入本页（§8.3）
  const teamTaskInner = req.teamTaskId ? h('div', { id: 'req-team-task' }, teamTaskBlock(req, teamTask)) : null;
  const teamTaskHost = req.teamTaskId
    ? h('div', { style: 'padding:10px 0;border-bottom:1px dashed var(--line)' },
      teamTaskInner,
      teamComparisonHost)
    : null;
  const historySummary = reqHistorySummary(req);
  const queued = req.queueStatus === 'pending';

  // REQ-2026-1569（设计 §2.9.3）→ REQ-2026-1603（契约⑥/D2，设计 §2.8.3）：轮次时间线改「轮次行存在性」驱动——
  // single 需求经「继续修改」产生轮次行后同样渲染；legacy multi 无轮次行保留空态文案。
  // 待确认操作区（confirmActionPanel）已随人工确认续轮链路移除（契约②/D4：legacy confirm/continue 端点保留做存量兼容，
  // 前端管理入口不再渲染；浏览者只读可见时间线）。无轮次行的 single 需求 roundsSection=null，panel 渲染与现状逐字一致
  const roundsSection = ((req.rounds || []).length > 0 || req.executionMode === 'multi') ? reqRoundsSection(req, local, teamTask, ctx) : null;

  // REQ-2026-1654：遗留待确认操作区——仅 legacy multi 待确认且无在途执行的记录渲染；
  // 条件镜像后端门禁（round-service continueRound/confirmRequirementDone），后端 422 为最终权威。
  // viewer 渲染信息区但无触发按钮（AC1）；任一条件不满足不渲染（AC4 入口隐藏）。
  // 与 done「继续修改」入口天然互斥（legacy 待确认行主状态为进行中五态；REQ-2026-1740：online 并入 done）；
  // 1603 起新需求恒 single 且无 awaiting 标记，legacyAwaiting 恒 false，详情页 DOM 与现状逐字一致。
  const legacyAwaiting = isLocal
    && req.executionMode === 'multi'
    && req.awaitingConfirm
    && !(req.rounds || []).some(r => r.status === 'pending' || r.status === 'running')
    && !ACTIVE_QUEUE_STATUSES.includes(req.queueStatus)
    && !runningTask;
  const confirmActionPanel = legacyAwaiting ? reqConfirmActionPanel(req, local, canDevelop) : null;

  // REQ-2026-1558：观测面板任务标识——活跃 teamTaskId 优先；取消/无活跃任务时回落最近一次 team 执行
  // taskId（lastExecChannel='team' 才回落；单兵通道无团队观测端点语义，不渲染面板）
  const obsTaskId = req.teamTaskId || (req.lastExecChannel === 'team' ? req.lastExecTaskId : null);

  // REQ-2026-1612：详情页标题旁「复制编号和标题」——只读动作，全角色（含浏览者）可见可用，
  // 外部快照需求详情页同样渲染；紧凑 icon-only 按钮复用 btn ghost 语义与既有 CSS 变量（深浅主题自适应），
  // 24px 较标准 .btn（38px）收紧、与 20px h1 垂直居中；原生 button 天然键盘可达（Tab 聚焦，Enter/Space 触发）
  const copyTitleBtn = h('button', {
    class: 'btn ghost', type: 'button',
    title: uiText('复制编号和标题'), 'aria-label': uiText('复制编号和标题'),
    style: 'height:24px;width:24px;padding:0',
    onclick: async () => {
      // 读取当次渲染的 req：切换需求/编辑保存整页重绘后按钮随新渲染重建，天然复制当前详情页内容；
      // 编号与标题间恰好一个空格；制表符/换行折叠为空格（口径同 reqPageTsv 的 clean），保证单行纯文本
      const clean = v => String(v == null ? '' : v).replace(/[\t\r\n]+/g, ' ');
      const ok = await copyText(clean(req.id) + ' ' + clean(req.title));
      toast(ok ? uiText('已复制编号和标题') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
  }, icon('hd-copy', 16));

  // REQ-2026-1754：「复制 Markdown 链接」——与 1612 同款紧凑 icon-only 口径（btn ghost 24px、title+aria-label、
  // 原生 button 键盘可达），紧随 copyTitleBtn；剪贴板文本 = [转义标题](绝对链接)，
  // 链接仅由 origin+API.basePath+'#'+reqDetailPath 组装（严禁读 location.href/携带任何 query）；
  // 复制走既有 copyText（clipboard 失败回落 textarea+execCommand），成功/失败反馈互斥、绝不误报成功，
  // 失败文案对齐 REQ-2026-1632 口径
  const copyMdLinkBtn = h('button', {
    class: 'btn ghost', type: 'button',
    title: uiText('复制 Markdown 链接'), 'aria-label': uiText('复制 Markdown 链接'),
    style: 'height:24px;width:24px;padding:0',
    onclick: async () => {
      const text = reqMdLinkText(req);
      const ok = await copyText(text);
      toast(ok ? uiText("已复制 Markdown 链接：{0}", text) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
  }, icon('hd-export-link', 16));

  // REQ-2026-1680：AgentCore 卡宿主提取为实例引用（初始 tt 回写按节点身份写入，§8.3）
  const agentcoreHost = isLocal ? h('div', { id: 'req-agentcore-card' }, agentcoreCardPanel(req, teamTask, agentTask)) : null;

  // REQ-2026-1731：「交付成果」胶囊尾部宿主——仅本地需求且 deliverables 文件存在时创建；
  // display:contents 使胶囊头成为胶囊行直接 flex 子项（gap/wrap 语义与既有胶囊一致）；
  // 外部快照（无 localId）或文件缺失 → null：reqCapsuleBlock 不追加任何节点，交付成果面板
  // 返回 null/不渲染，详情页与现状逐字一致（typeof 守卫 1708 A1 范式保留）
  const dlvCapHost = (isLocal && typeof reqDeliverablesPanel === 'function') ? h('span', { style: 'display:contents' }) : null;

  const body = h('div', { class: 'req-detail-view' },
    pageHead({
      crumb: [{ label: req.id }],
      // REQ-2026-1612：标题文本 + 紧凑复制按钮组合节点（h1 槽支持 DOM 子节点，ui.js 零改动）；
      // inline-flex 垂直居中，长标题在文本 span 内自然换行，按钮不遮挡标题文本选中；
      // REQ-2026-1754：「复制 Markdown 链接」按钮追加于同一容器末位（copyTitleBtn 旁，既有按钮逐字不动）
      title: h('span', { style: 'display:inline-flex;align-items:center;gap:6px;min-width:0' },
        h('span', { style: 'min-width:0' }, req.title), copyTitleBtn, copyMdLinkBtn),
      actions,
    }),
    h('div', { class: 'grid g-2-1' },
      // REQ-2026-1604：左列网格项 min-width:0——累计统计明细表（9 列）min-content 不得撑宽 1.9fr 轨道，
      // 表格在自身 overflow-x:auto 容器内横向滚动（窄屏适配，契约 §2.9）
      h('div', { style: 'min-width:0' },
        // REQ-2026-1507：描述区胶囊化——三胶囊默认收起（设计 §2.1）；
        // REQ-2026-1707：胶囊行置顶——整块自观测面板之后原样移至左列首模块（「累计研发投入统计」与
        // 「Agent 执行记录」panel 之前，REQ-2026-1533 执行记录置顶同型先例）；胶囊行顶距去掉
        // （margin:0 0 10px），行顶边与右列「基本信息」panel 对齐，下方 10px 节奏保持；
        // REQ-2026-1511：canDevelop 透传——「复盘查看」胶囊抽屉角色口径（浏览者 hideTrigger 只读）；
        // REQ-2026-1731：dlvCapHost 透传——「交付成果」胶囊头并入本行末位（不再独立成行）
        reqCapsuleBlock(req, canDevelop, dlvCapHost),
        // REQ-2026-1604（契约 §2.5，AC5/AC6/AC7）：累计研发投入统计区块——胶囊行之后（REQ-2026-1707：
        // 胶囊行置顶为左列首模块）、「Agent 执行记录」panel 之前；
        // 仅有轮次行时渲染（single 无轮次行不渲染，AC11）；外部快照需求不渲染（isLocal 门禁既有）；
        // REQ-2026-1680（设计契约 §9 M1）：首屏优先消费详情 ?include=roundStats 嵌入数据（零独立请求）；
        // 嵌入 null/失败回落独立 GET round-stats（既有重试通道保留），不阻塞首屏，失败独立重试不影响其余面板
        isLocal && (req.rounds || []).length > 0 ? reqRoundStatsPanel(req, local && local.roundStats, ctx) : null,
        // REQ-2026-1725（设计 §4 UI-1）：「交付成果」面板整块自「Agent 执行记录」之后上移至其前
        //（reqRoundStatsPanel 之后；1711 旧挂点移除）；纯挂载行重排，执行记录 panel 内部逐字不动；
        // typeof 守卫保留（1708 A1 范式）：新文件缺失时行为与现状逐字一致。
        // REQ-2026-1731：第三参 dlvCapHost = 顶部胶囊行尾部宿主——胶囊头并入胶囊行末位，
        // 展开体 bodyHost（#req-deliverables）仍留本挂点；收起态空宿主保留原 12px 顶距节奏
        //（该间距原在胶囊头上方，现平移为统计/执行记录面板间隔，不新增额外空白）
        typeof reqDeliverablesPanel === 'function' ? reqDeliverablesPanel(req, ctx, dlvCapHost) : null,
        // REQ-2026-1533：「Agent 执行记录」曾置顶为左列首模块（整块自设计摘要卡片 #req-digest-card 之后原样移入）；
        // REQ-2026-1707：胶囊行置顶为左列首模块，本 panel 让位其后（胶囊行与累计统计之后），不再称首模块；
        // teamTask 进度块 / 2.5s 轮询 / 对比宿主 #req-team-comparison / 空态文案 / sub 状态行等内部逻辑
        // 与 isLocal 渲染门禁逐字保留（外部快照需求详情页零变化）。
        // 原 class:'mt'（margin-top:20px）顶部间距维持去掉（1533 口径不变）
        isLocal && panel({
          title: [icon('hd-tasks', 16), uiText('Agent 执行记录')],
          sub: queued ? uiText('排队中') : req.teamTaskId
            ? (teamProcessing ? uiText('团队任务 · 每 2.5s 自动刷新') : uiText("团队任务 · {0}", ((teamTask && (HDLocale.label(teamTask.statusLabel) || teamTask.status)) || uiText('已结束'))))
            : runningTask ? uiText('执行中 · 每 2.5s 自动刷新')
            : historySummary || agentTask || (req.rounds || []).length ? uiText('最近一次任务') : uiText('尚未下发'),
          body: (teamTaskHost || historySummary || taskList.length || roundsSection)
            // REQ-2026-1654：遗留待确认操作区 additive 末位追加（轮次时间线之后，镜像 1569 旧挂点）；
            // legacyAwaiting=true 时 roundsSection 必非 null（multi 恒渲染），条件与空态分支逐字不变
            ? [teamTaskHost, historySummary, ...taskList, roundsSection, confirmActionPanel]
            : [h('div', { class: 'dim', style: 'font-size:13px' }, queued
              ? uiText('需求已入队，等待自动派发。')
              : canDevelop && canDispatch ? uiText('还没有下发记录。点击「下发执行」选择智能体开始。')
              : uiText('还没有下发记录。'))],
        }),
        // release/baseline-trim：「流程执行」面板（views-req-workflow.js）随流程编排基线裁剪删除
        // REQ-2026-1558：「观测」面板——仅有团队任务标识（活跃或最近一次 team 执行）时渲染；
        // 打开详情按需拉取 + 手动刷新（零新增定时器）；用量/日志/Trace 三段独立渲染，
        // 单段不可用不影响其他段；五状态徽标与「—」口径见 OBS_STATE_META（设计 §6.1/§6.2）。
        // REQ-2026-1680（设计契约 §6）：分段渲染——快段优先消费详情 ?include=obsFast 嵌入（首绘即渲染），
        // 慢段一次 ?section=slow（后端 logs∥trace），各自独立 spinner/五状态/分段重试
        obsTaskId ? execObservationPanel(req, obsTaskId, local && local.obsFast, ctx) : null,
        // REQ-2026-1512：设计资料卡片——仅详情 DTO assets != null 时渲染（无资料需求详情页零变化，设计 §10.1）；
        // 已保存清单（版本/哈希/上传人时间）+ 未保存变更提示 + 实际读取情况（未读取/已读取/失败原因）
        designAssetsDetailPanel(req, local && local.assets),
        // REQ-2026-1513：设计规范卡片——仅详情 DTO designSystem != null 时渲染（无规范需求详情页零变化，设计 §10.1）；
        // 锁定版本 ID + 摘要快照 + 文件表 + 实际读取情况（既有 team-task 轮询节奏原地刷新，不新增定时器）
        designSystemDetailPanel(req, local && local.designSystem),
        // REQ-2026-1514：设计摘要卡片——仅详情 DTO digest != null 时渲染（无资料/未解析需求详情页零变化，设计 §12.2）；
        // 解析状态/版本/来源/告警/重新解析入口 + 结构化结果查看器 + 成员级回执矩阵；
        // 宿主 #req-digest-card 由既有 team-task 轮询节奏原地刷新（parsing 态随既有详情刷新推进，不新增定时器，设计 §9.1.6）
        h('div', { id: 'req-digest-card' }, designDigestDetailPanel(req, local && local.digest)),
        // REQ-2026-1515：视觉验收卡片——仅详情 DTO visualAcceptance != null 时渲染（无场景需求详情页零变化，设计 §9.1）；
        // 挂载于设计摘要卡片（#req-digest-card）之后（REQ-2026-1533：「Agent 执行记录」置顶后不再紧随其后）；
        // 宿主 #req-visual-card 由既有 team-task 轮询节奏原地刷新（不新增定时器），
        // 面板自带手动「刷新」按钮，批次切换/签署/重采后即时重拉本端点
        h('div', { id: 'req-visual-card' }, visualAcceptanceDetailPanel(req, local && local.visualAcceptance)),
        isLocal && panel({
          title: [icon('hd-history', 16), uiText('操作记录')], class: 'mt',
          // REQ-2026-1764（设计 D7.5）：行末 additive 追加 operator 小字（reqEventOperatorNote）——
          // 有 operator 的新事件展示「操作：X」，无 operator 的存量事件返回 null 渲染逐字不变
          body: [h('div', { class: 'tl' }, (req.events || []).map(ev =>
            h('div', { class: 'tl-item' }, h('span', { class: 't' }, ev.time.split(' ')[1] || ev.time),
              h('span', null, h('span', { class: 'dim' }, ev.time.split(' ')[0] + '　'), ev.text, reqEventOperatorNote(ev)))))],
        })),
      h('aside', { class: 'req-inspector', 'aria-label': uiText('需求信息') },
        panel({
          title: uiText('基本信息'),
          body: [kvGrid([
            [uiText('需求编号'), h('span', { class: 'mono' }, req.id)],
            [uiText('状态'), statusBadge(statusMeta)],
            [uiText('优先级'), priTag(req.priority)],
            // REQ-2026-1556：负责人展示姓名优先、原值兜底（与列表/看板/TSV 同口径，详情经同一 mapLocalReq 携带新字段）
            [uiText('负责人'), req.ownerDisplayName],
            [uiText('录入平台'), srcTag(req.source) || h('span', null, req.source)],
            [uiText('所属产线'), req.project ? h('span', null, req.project) : h('span', { class: 'dim' }, '—')],
            [uiText('创建时间'), h('span', { class: 'mono' }, fmtReqTime(req.createdAt))],
            // REQ-2026-1474：开始时间 = 最近一次实际派发时刻，与列表同口径同精度；未下发由 fmtReqTime 空值兜底显「—」
            [uiText('开始时间'), h('span', { class: 'mono' }, fmtReqTime(req.sentAt))],
            // REQ-2026-1442：完成时间与列表同规则同精度（有值即展示，无值「—」）
            [uiText('完成时间'), h('span', { class: 'mono' }, req.completedAt ? fmtReqTime(req.completedAt) : '—')],
            // REQ-2026-1508：详情 meta 行改「最近一次执行」口径（与列表 copyChip/TSV 同源 lastExecTaskId）；
            // 通道前缀 团队/单兵，编号完整展示不截断；取消后（活跃字段清空）仍可见被取消那次执行的 taskId。
            // 进度块/复盘入口/轮询继续以活跃 teamTaskId 为键（不动，取消/单兵场景自然不展示进度块）
            ...(req.lastExecTaskId ? [[uiText('Agent任务'), h('span', { style: 'word-break:break-all' },
              req.lastExecChannel === 'team' ? uiText('团队 · ') : req.lastExecChannel === 'solo' ? uiText('单兵 · ') : '',
              h('span', { class: 'mono' }, req.lastExecTaskId))]] : []),
          ])] }),
        // 转发记录：有转发过（或转发中 / 失败待重试）才展示
        (req.forwards || []).length ? forwardPanel(req) : null,
        // REQ-2026-1592：AgentCore 状态卡团队/单兵双通道——winner 共享 execCellText 仲裁（不重复 P1-P5），
        // 宿主 #req-agentcore-card 由既有两轮询器成功路径同拍原地刷新（零新增请求/定时器，设计 §1.6）；
        // 初绘 ctx = 初始 teamTask + agentTask（req.tasks[0]）；外部快照（非 isLocal）不渲染宿主，详情页零变化
        isLocal && agentcoreHost)));

  // REQ-2026-1680（设计契约 §8.3）：回填本 epoch 宿主实例引用——初始 tt 回写可能先于 paint 到达，
  // 按节点身份写入本页宿主（全局 id 查询在该窗口会命中旧页同名宿主）
  if (ctx) {
    ctx.teamTaskHostEl = teamTaskInner;
    ctx.agentcoreHostEl = agentcoreHost;
    ctx.teamComparisonHost = teamComparisonHost;
  }
  if (runningTask) scheduleReqPoll(req, runningTask, ctx);
  // 团队任务仍在处理中（或初始进度拉取失败）才轮询；初始即终态不轮询
  // REQ-2026-1680：首绘 teamTask 恒 null → teamProcessing 恒 true → 有 teamTaskId 即启动轮询；
  // 初始即终态由 §8.3 回写停轮询 + 旗标防双触发（节奏与终态整页重绘语义不变）
  if (req.teamTaskId && teamProcessing) scheduleTeamTaskPoll(req, 0, ctx);
  // REQ-2026-1047：团队任务初始即终态 → 一次性拉取对比（轮询探测到终态走既有 render() 整页重绘后回到此路径）；
  // 传宿主元素引用：调用时整页可能尚未插入 DOM，fillTeamComparison 写入前会检查 isConnected
  if (teamComparisonHost && teamTask && teamTask.processing === false) fillTeamComparison(req, teamComparisonHost);
  return body;
}

