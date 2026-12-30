/* ============================================================
   视图：需求管理 · 团队任务（自 views-requirements.js 物理拆分，2026-12-24）
   包含：进度块与轮询
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

/* ==================== 团队任务进度（HD-BUG-005） ==================== */

/** 团队任务原始状态 → 徽标色调（中文标签 statusLabel 由后端映射返回，未知状态原样透传） */
const TEAM_TASK_TONE = {
  pending: 'amber', running: 'cyan', paused: 'amber', blocked: 'red',
  pending_review: 'purple', completed: 'green', failed: 'red', cancelled: 'gray',
};

// REQ-2026-1747（FE-2，design §7.3）：详情 n%12 四卡载荷键（req.id + detail DTO 稳定序列化）。
// 未变 → 跳过区块重绘；变化才替换。含 req.id 故跨需求自然失效；终态/项目切换整页重绘语义不变。
let reqDetailCardsSig = null;

/** 当前处理 Agent 展示名：契约 DTO 未含该字段时，回落阶段同步事件（agent_task_stage）
    payload 里的 agentName/agentRole（由后端 30s 队列轮询写入，真实数据）；
    若后端响应透传了 processingAgent/currentProcessingAgent 则优先使用 */
function teamProcessingAgentName(tt, req) {
  const p = tt && (tt.processingAgent || tt.currentProcessingAgent);
  if (p) return typeof p === 'string' ? p : String(p.displayName || p.agentId || '');
  const ev = (req.events || []).find(e => e.type === 'agent_task_stage' && e.payload && e.payload.agentName);
  return ev ? String(ev.payload.agentName) + (ev.payload.agentRole ? ' · ' + ev.payload.agentRole : '') : '';
}

/** 团队任务进度块：taskId / 中文状态徽标 / 当前处理 Agent / 子任务进度；处理中显示 spinner */
function teamTaskBlock(req, tt, error) {
  const processing = !tt || tt.processing !== false;
  const tone = tt ? (TEAM_TASK_TONE[tt.status] || 'gray') : 'gray';
  const subTotal = tt ? Number(tt.subTaskCount || 0) : 0;
  const subDone = tt ? Number(tt.completedSubTaskCount || 0) : 0;
  const agentName = processing ? teamProcessingAgentName(tt, req) : '';
  return h('div', { style: 'margin-top:10px' },
    h('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:8px;flex-wrap:wrap' },
      badge(uiText('团队任务'), 'purple'),
      tt ? badge(HDLocale.label(tt.statusLabel) || tt.status, tone) : badge(uiText('加载中'), 'gray'),
      processing && spinner(),
      h('span', { class: 'spacer' }),
      req.sentAt && h('span', { class: 'dim', style: 'font-size:12px' }, uiText("发送于 {0}", timeAgo(req.sentAt)))),
    // REQ-2026-1502：阶段流水线（阶段条 + 子任务列表 + 点击过滤 + 时长统计），
    // 声明于 views-stage-pipeline.js（加载序在本文件之后，渲染发生在运行时，与加载序无关）；
    // 旧 DTO 无 subTasks/stages 时返回 null，进度块其余部分不受影响
    renderStagePipeline(req, tt),
    h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;margin-bottom:6px' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('任务 ID')),
      copyChip(tt ? tt.taskId : req.teamTaskId),
      // REQ-2026-1758：「按子任务ID回放」入口（additive）——tt 存在即渲染（含终态，回放主用于事后排障）；
      // localStorage 'hd-subtask-replay-disabled'==='1' → 不渲染，本行既有 DOM 逐字不变（AC11 前端独立开关，
      // 与后端 env HD_SUBTASK_REPLAY_DISABLED 相互独立）；openSubtaskReplayDialog 声明于 views-req-subtask-replay.js
      //（同 reqDetail bundle，点击发生在运行时，与加载序无关；typeof 守卫 1708 A1 范式，文件缺失时零变化）
      tt && localStorage.getItem('hd-subtask-replay-disabled') !== '1' && typeof openSubtaskReplayDialog === 'function'
        ? h('button', {
            class: 'btn sm ghost', type: 'button',
            title: uiText('按子任务 ID 回放历次指派（只读，打开才加载）'), 'aria-label': uiText('按子任务ID回放'),
            onclick: () => openSubtaskReplayDialog(req, tt.taskId || req.teamTaskId),
          }, icon('hd-history', 14), uiText('按子任务ID回放'))
        : null),
    subTotal > 0 && h('div', { style: 'display:flex;align-items:center;gap:10px;font-size:12.5px;margin-bottom:6px' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('子任务进度')),
      h('span', { class: 'mono', style: 'flex:none' }, subDone + '/' + subTotal),
      h('div', { style: 'flex:1;max-width:220px' }, progressBar(Math.round(subDone / subTotal * 100)))),
    // REQ-2026-1509 展示 / REQ-2026-1546 口径：Token 消耗行——数据源 TeamTaskProgressDto.usage（只读并入，
    // 二期由收敛后延迟补采 xtrace SLS 填充；采集失败/超出日志可查窗口时保持 null）；
    // 无数据「—」+ 行内中文口径说明（不造数、无英文报错）；有数据 Σ totalTokens + 原生 details 可展开拆分
    // （输入/输出/缓存命中；cached 为 input 的缓存命中子集，仅拆分展示不重复计入总量；多模型追加逐模型明细行）；
    // tt=null（加载中/错误态）不渲染；details 展开态不跨 2.5s 轮询重绘保持（与既有块重绘语义一致）
    tt && (() => {
      const sum = sumExecUsage(tt.usage);
      return h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;margin-bottom:6px;flex-wrap:wrap' },
        h('span', { class: 'dim', style: 'flex:none' }, uiText('Token 消耗')),
        sum
          ? h('span', { class: 'mono' }, String(sum.total))
          : h('span', { class: 'dim' }, '—'),
        sum
          ? h('details', { style: 'display:inline-flex;flex-direction:column;align-items:flex-start' },
              h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' }, uiText('拆分')),
              h('div', { style: 'display:flex;flex-direction:column;gap:4px;margin-top:6px' },
                h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
                  h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('输入 tokens')),
                  h('span', { class: 'mono' }, String(sum.input))),
                h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
                  h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('输出 tokens')),
                  h('span', { class: 'mono' }, String(sum.output))),
                h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
                  h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('缓存命中 tokens')),
                  h('span', { class: 'mono' }, String(sum.cached))),
                // 多模型逐模型明细行：model（provider）：输入/输出/缓存/total（缺失项「—」防御）
                Array.isArray(tt.usage) && tt.usage.length > 1 && tt.usage.map(u => (u && typeof u === 'object')
                  ? h('div', { style: 'display:flex;gap:6px;align-items:baseline;flex-wrap:wrap' },
                      h('span', { class: 'dim', style: 'font-size:11.5px' },
                        (u.model || uiText('未知模型')) + (u.provider ? '（' + u.provider + '）' : '')),
                      h('span', { class: 'mono', style: 'font-size:12px' },
                        [u.inputTokens, u.outputTokens, u.cachedInputTokens, u.totalTokens]
                          .map(v => (typeof v === 'number' && Number.isFinite(v)) ? String(v) : '—').join(' / ')))
                  : null)))
          : h('span', { class: 'dim', style: 'font-size:12px' }, uiText('（暂无用量数据：用量采集尽力而为，失败或超出日志可查窗口时保持 —，不造数）')));
    })(),
    agentName && h('div', { style: 'font-size:12.5px;margin-bottom:6px' },
      h('span', { class: 'dim' }, uiText('当前处理 Agent：')), h('span', null, agentName)),
    // REQ-2026-1473：blocked 时展示阻塞原因摘要 + 「阻塞详情」入口（与队列弹框共用 openBlockedDetailDialog，
    // 该全局函数声明于 views-queue.js，点击发生在运行时，与脚本加载顺序无关）。
    // 摘要取 GET /team-task 新增 blockedReason（内存观测缓存只读并入），无摘要回落默认文案（与队列同口径）；
    // 按钮在本宿主内随 2.5s 轮询重绘重建，对话框是独立 modal-root 堆叠层，重绘不影响已打开的对话框；
    // 阻塞解除后 tt.status 非 blocked，摘要与入口随轮询重绘自然消失
    tt && tt.status === 'blocked' && h('div', { style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
      h('span', { style: 'flex:1;min-width:200px;color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all' },
        tt.blockedReason || uiText('团队任务等待人工介入')),
      h('button', { class: 'btn sm primary', onclick: () => openBlockedDetailDialog(req.id) }, uiText('阻塞详情'))),
    // REQ-2026-1646（设计 D9/§6）：「与 TL 沟通」入口——running/blocked 显示，终态不显示；
    // blocked 时与上方既有「阻塞详情」并存（后者零改动）。openTlCommDialog 声明于 views-tl-comm.js
    // （加载序在本文件之后，点击发生在运行时，与加载序无关）；对话框是独立 modal-root 堆叠层，
    // 本宿主 2.5s 轮询重绘不影响已打开的对话框；浏览者可打开只读查看（动作区按 1489 口径门禁）
    tt && (tt.status === 'running' || tt.status === 'blocked') && h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:6px' },
      h('button', { class: 'btn sm', onclick: () => openTlCommDialog(req.id) }, icon('hd-chat', 14), uiText('与 TL 沟通'))),
    // HD-BUG-xxx：子任务卡死/启动异常预警（additive）——顶层状态仍 running（如 QwenPaw 工作空间不可用
    // 反复 Run failed 但状态不回写）时，进度块仅凭状态徽标看不出问题；这里显式红字预警，
    // 随 2.5s 轮询重绘，异常解除（stalledSubtasks 清空）后自然消失
    tt && Array.isArray(tt.stalledSubtasks) && tt.stalledSubtasks.length > 0 && h('div', {
      style: 'display:flex;flex-direction:column;gap:4px;margin-bottom:6px;padding:8px 10px;' +
        'border:1px solid var(--red);border-radius:6px;background:rgba(237,106,111,0.07)',
    },
      h('div', { style: 'color:var(--red);font-size:12.5px;font-weight:600' },
        uiText("⚠ 检测到 {0} 个子任务执行异常（任务整体仍显示执行中，可能已卡死）", tt.stalledSubtasks.length)),
      tt.stalledSubtasks.map(s => h('div', {
        style: 'color:var(--ink2);font-size:12px;line-height:1.5;word-break:break-all',
      }, '· 「' + (s.title || s.subTaskId || '') + '」' + (s.statusLabel ? '（' + HDLocale.label(s.statusLabel) + '）' : '')
        + '：' + (s.reason || uiText('执行异常'))))),
    // REQ-2026-1765：「待 TL 验收」超时提示（additive 只读）——主任务 running 且子任务 pending_review
    // 满阈值（15 分钟）时，后端经 GET /team-task 直供 teamTaskReviewWait={thresholdMinutes,items[]}；
    // 位于既有红色卡死预警之下，amber 轻量提示行区分「成果已交付、等 TL 验收」与「执行异常」；
    // minutesWaiting 直接取后端 DTO 数值（前端不再算时间差）；旧 DTO 无字段/无命中 → 零变化零报错；
    // 行样式沿用既有异常预警行口径（flex-wrap:wrap、word-break:break-all、无固定宽度），窄屏可换行不溢出；
    // 随既有 2.5s 轮询重绘自然出现/消失，不新增轮询、定时器、按钮、跳转或任何写操作
    tt && tt.teamTaskReviewWait && Array.isArray(tt.teamTaskReviewWait.items) && tt.teamTaskReviewWait.items.length > 0 && h('div', {
      style: 'display:flex;align-items:flex-start;gap:8px;flex-wrap:wrap;margin-bottom:6px;font-size:12.5px',
    },
      badge(uiText('待 TL 验收'), 'amber'),
      tt.teamTaskReviewWait.items.map(it => it && h('span', {
        style: 'color:var(--ink2);line-height:1.5;word-break:break-all',
      }, uiText("· 「{0}」：距最近更新 {1} 分钟", (it.title || it.subTaskId || ''), it.minutesWaiting))),
      h('span', { class: 'dim', style: 'font-size:12px;line-height:1.5;word-break:break-all' },
        uiText('仅提示，建议 TL 核对子任务成果，不代表任务故障'))),
    // REQ-2026-1779（AC5）：诊断缺失显式空态——处理中且无停滞诊断事实（stalledSubtasks 缺省/空数组）
    // 时中性 dim 提示「无诊断数据」；绝不因缺诊断事实渲染停滞/异常告警（上方红色预警仅非空事实触发，
    // 逐字不变）。诊断事实存在时本行不渲染；终态无「卡死」语义不渲染；tt=null（加载中/错误态）不渲染。
    // 不污染实时状态：状态徽标/子任务进度/阶段流水线均不受本行影响；无按钮、无交互、无新增请求
    tt && processing && (!Array.isArray(tt.stalledSubtasks) || tt.stalledSubtasks.length === 0) && h('div', {
      style: 'display:flex;align-items:flex-start;gap:6px;font-size:12px;margin-bottom:6px',
    }, h('span', { class: 'dim', style: 'line-height:1.6;word-break:break-all' },
      uiText('停滞诊断：无诊断数据（当前暂无停滞诊断事实，不代表任务异常）'))),
    error
      ? h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' }, uiText("进度获取失败：{0}（自动重试中，不影响团队任务执行）", error))
      : processing
        ? h('div', { class: 'dim', style: 'font-size:13px' }, uiText('团队任务处理中，每 2.5s 自动刷新进度…'))
        : h('div', { class: 'dim', style: 'font-size:13px' }, uiText("团队任务已到终态（{0}）。", (HDLocale.label(tt.statusLabel) || tt.status))));
}

/** 团队任务轮询：每 2.5s 原地刷新进度块；processing=false 终态停止并整页重绘刷新时间线。
    单次失败不打断下一轮；离开详情页即停。
    REQ-2026-1512：tick 计数顺带刷新设计资料读取情况（每 12 拍 ≈30s，与后端队列 poller
    读取回执节奏对齐；复用既有轮询，不新增定时器，设计 §6.3.5）
    REQ-2026-1513：同拍顺带刷新设计规范读取情况（#req-ds-reads，同一次 DTO 拉取，设计 §8.5.4） */
function scheduleTeamTaskPoll(req, tick, ctx) {
  stopReqTeamPoll();
  // REQ-2026-1503：守卫改为与调度时刻详情页路径比较（调度发生在 renderReqDetail 内，hash 已是详情路径，
  // 新路由下即规范深链）；捕获式判定天然覆盖 projectId 缺失就地渲染旧路径的防御态，离开详情即停
  // REQ-2026-1680（设计契约 §7.2）：叠加渲染 epoch——await 后（含 catch/卡刷新/终态/n%12）复核
  // epoch+路径才写宿主；2.5s 节奏、单次失败不打断、终态 toast+render 整页重绘语义逐字不变
  // REQ-2026-1723 阶段一：定时器治理统一接入 PollHub——周期防重叠（上轮在途跳过本拍）、
  // document.hidden 暂停（hidden 期间 0 次）+恢复可见立即刷新一次、连续失败退避（2.5s→2×→上限 4×）、
  // 登出/401 停（auth teardown）；epoch/路径守卫与终态语义保留在 fn 体内逐字不变
  const detailPath = ctx ? ctx.detailPath : currentPath();
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  const pollSignal = ctx ? ctx.signal : (reqDetailAbort ? reqDetailAbort.signal : undefined);
  // REQ-2026-1779（AC6）：首查与轮询统一判序——优先复用 ctx.ttSeq（Views.reqDetail 首查同款守卫），
  // 无 ctx 的防御态自建同 key 守卫；每拍发起领取序号，回写前仅最新序号放行（后发先至丢弃过期结果）
  const ttSeq = ctx && ctx.ttSeq ? ctx.ttSeq
    : (typeof ReqSeq !== 'undefined' ? ReqSeq.create('req-team-task:' + req.id) : null);
  let n = tick || 0;
  reqTeamPollHubName = 'req-team-task:' + req.id;
  const fn = async () => {
    if (currentPath() !== detailPath) { stopReqTeamPoll(); return; }
    const seq = ttSeq ? ttSeq.next() : 0;
    try {
      const tt = (await API.getRequirementTeamTask(req.id, undefined, { signal: pollSignal })).teamTask;
      // await 后复核：切换需求/终态重绘/离开详情 → 静默丢弃（不写宿主、不刷卡、不重排轮询）
      if (!reqDetailFresh(epoch, detailPath)) return;
      // REQ-2026-1779（AC6）：判序复核——已有更新请求发起（序号更新）/守卫已作废（终态/切页）→
      // 过期响应静默丢弃，不写宿主、不刷缓存、不触发终态（防乱序回写）
      if (ttSeq && !ttSeq.accept(seq)) return;
      // REQ-2026-1678（设计 §4.7）：每拍成功顺带写入模块级 tt 缓存（复核通过后，零新增请求；
      // catch 路径不写，保留上一拍已知值）；观测摘要读取守卫 taskId 匹配才消费
      // D3 返修：写入后一次性纠偏「缓存未知时首绘」的同 taskId 摘要（初始 tt 失败→轮询恢复路径；
      // 已知首绘不触发——轮询不逐拍更新摘要，§4.7 快照语义不变）
      if (tt) { obsTtCache = { taskId: tt.taskId || req.teamTaskId, tt }; obsNotifyTtCacheWritten(); }
      const host = document.getElementById('req-team-task');
      if (host) { host.innerHTML = ''; host.append(teamTaskBlock(req, tt)); }
      // REQ-2026-1592：AgentCore 卡同拍原地刷新（与进度块同一次 tt DTO，零新增请求；
      // 终态经下方既有 render() 整页重绘自然重建；catch 路径不触碰卡片，失败保留上一拍已知状态）
      refreshAgentcoreCard(req, tt, (req.tasks || [])[0] || null);
      if (tt && tt.processing === false) {
        stopReqTeamPoll();
        // REQ-2026-1680（§8.3）：本 epoch 终态已处理（初始回写先到）→ 不双触发 toast/render
        if (reqDetailTerminalHandled) return;
        reqDetailTerminalHandled = true;
        toast(uiText("团队任务{0}：{1}", (HDLocale.label(tt.statusLabel) || tt.status), req.id),
          tt.status === 'completed' ? 'green' : tt.status === 'failed' ? 'red' : 'amber');
        render();
        return;
      }
      // REQ-2026-1512：读取情况原地刷新（宿主存在才拉详情 DTO；终态整页重绘自然带新 reads）
      // REQ-2026-1513：设计规范读取情况同节奏刷新（#req-ds-reads，同一次 DTO 拉取，不新增请求/定时器）
      // REQ-2026-1514：设计摘要整卡同节奏刷新（#req-digest-card，同一次 DTO 拉取）——
      // 解析状态 chip（parsing→done/partial/failed）与成员回执矩阵随详情 DTO 推进（设计 §9.1.6）
      // REQ-2026-1515：视觉验收整卡同节奏刷新（#req-visual-card，同一次 DTO 拉取，不新增定时器，设计 §9.1）
      if (n > 0 && n % 12 === 0) {
        const readsHost = document.getElementById('req-asset-reads');
        const dsReadsHost = document.getElementById('req-ds-reads');
        const digestHost = document.getElementById('req-digest-card');
        const visualHost = document.getElementById('req-visual-card');
        if (readsHost || dsReadsHost || digestHost || visualHost) {
          try {
            // REQ-2026-1680：n%12 详情刷新不传 include（响应与计算成本与现状逐字一致，§3.1）；
            // await 后既有路径复核叠加 epoch 复核（§7.2），四卡 isConnected 守卫逐字保留
            const d = await API.getRequirement(req.id, { signal: pollSignal });
            if (reqDetailFresh(epoch, detailPath)) {
              // REQ-2026-1747（FE-2，design §7.3）：四卡载荷键未变 → 跳过区块重绘（数据未变不重绘；
              // 执行记录/观测/摘要卡既有原位刷新通道不受影响）。整体序列化 DTO 防漏字段致滞后。
              const cardsSig = req.id + '|' + JSON.stringify(d);
              if (cardsSig !== reqDetailCardsSig) {
                reqDetailCardsSig = cardsSig;
                if (readsHost && readsHost.isConnected) readsHost.replaceChildren(renderAssetReads(d && d.assets));
                if (dsReadsHost && dsReadsHost.isConnected) dsReadsHost.replaceChildren(renderDsReads(d && d.designSystem));
                if (digestHost && digestHost.isConnected) {
                  const digestPanel = designDigestDetailPanel(req, d && d.digest);
                  digestHost.replaceChildren();
                  if (digestPanel) digestHost.append(digestPanel);
                }
                if (visualHost && visualHost.isConnected) {
                  // 重绘前撤销旧图 objectURL（防内存泄漏）；批次/模式/缩放选择经视图状态记忆恢复
                  revokeVisualImages(visualHost);
                  const visualPanel = visualAcceptanceDetailPanel(req, d && d.visualAcceptance);
                  visualHost.replaceChildren();
                  if (visualPanel) visualHost.append(visualPanel);
                }
              }
            }
          } catch (e) { /* 单次刷新失败不打断进度轮询，下一周期重试 */ }
        }
      }
    } catch (e) {
      // REQ-2026-1680（§7.2）：主动取消（切换需求/离开详情/终态重绘 abort）静默丢弃，不写错误块、不重排
      if (e && e.aborted) return;
      // catch 分支同样 await 后复核：过期响应不得写入新需求页同名宿主
      if (!reqDetailFresh(epoch, detailPath)) return;
      // REQ-2026-1779（AC6）：过期失败同样不得回写——已有更新请求发起时，旧失败不覆盖新数据、
      // 不触发退避（静默丢弃；新鲜失败仍走既有错误块+退避语义）
      if (ttSeq && !ttSeq.accept(seq)) return;
      // 单次失败：块内展示错误原因，下一轮继续
      const host = document.getElementById('req-team-task');
      if (host) { host.innerHTML = ''; host.append(teamTaskBlock(req, null, e.message)); }
      // REQ-2026-1723 阶段一：向 PollHub 抛出失败信号（连续失败退避；成功拍自动恢复 2.5s）
      throw e;
    }
    // 复核失败不重启轮询（新 epoch 自有轮询/离开即停）；新鲜 epoch 保持单次失败不打断下一轮
    if (reqDetailFresh(epoch, detailPath)) n = n + 1;
  };
  PollHub.register(reqTeamPollHubName, { fn, intervalMs: 2500, immediate: false, scope: 'view' });
}

/** running 任务轮询：原地替换任务块；终态后整页重绘以刷新时间线与状态 */
function scheduleReqPoll(req, task, ctx) {
  stopReqPoll();
  // REQ-2026-1503：捕获式路径守卫（同 scheduleTeamTaskPoll）——停留详情持续轮询、离开即停
  // REQ-2026-1680（设计契约 §7.2/F8）：单兵同款缺口修复——await 后（写宿主/刷卡/终态）叠加 epoch+路径复核；
  // 2.5s 节奏与终态 toast+render 整页重绘语义逐字不变
  // REQ-2026-1723 阶段一：定时器治理统一接入 PollHub（防重叠/hidden 暂停+恢复刷新/退避/登出停）
  const detailPath = ctx ? ctx.detailPath : currentPath();
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  // REQ-2026-1779（AC6）：单兵轮询同款统一请求管理——判序守卫（同 key 重建=新代际）+
  // 详情页 AbortController 信号（切页/卸载即取消在途请求；改前 getAgentTask 无信号，在途不可取消）
  const soloSeq = typeof ReqSeq !== 'undefined' ? ReqSeq.create('req-task:' + task.id) : null;
  const pollSignal = ctx ? ctx.signal : (reqDetailAbort ? reqDetailAbort.signal : undefined);
  reqPollHubName = 'req-task:' + task.id;
  const fn = async () => {
    if (currentPath() !== detailPath) { stopReqPoll(); return; }
    const seq = soloSeq ? soloSeq.next() : 0;
    try {
      const r = await API.getAgentTask(task.id, { signal: pollSignal });
      const t = r.task;
      // await 后复核：切换需求/重绘 → 静默丢弃（不写宿主、不刷卡、不 toast/render、不重排）
      if (!reqDetailFresh(epoch, detailPath)) return;
      // REQ-2026-1779（AC6）：判序复核——过期响应（更新请求已发起/守卫已作废）静默丢弃
      if (soloSeq && !soloSeq.accept(seq)) return;
      const host = document.getElementById('req-task-' + t.id);
      // REQ-2026-1047：替换任务块宿主前撤销旧对比截图 objectURL（轮询节奏与重绘行为不变）
      if (host) { revokeComparisonImages(host); host.innerHTML = ''; host.append(taskResultBlock(t)); }
      // REQ-2026-1592：单兵拍 AgentCore 卡同拍原地刷新（与任务块同一次 t DTO；此形态 teamTaskId=null，
      // tt=null 语义正确；终态经下方既有 render() 整页重绘自然重建；catch 静默不触碰卡片）
      refreshAgentcoreCard(req, null, t);
      if (t.status !== 'running') {
        // REQ-2026-1680（§8.3）：本 epoch 终态已处理 → 不双触发 toast/render
        if (reqDetailTerminalHandled) { stopReqPoll(); return; }
        reqDetailTerminalHandled = true;
        toast(t.status === 'success' ? uiText("执行完成：{0}", req.id) : uiText("执行失败：{0}", (t.error || uiText('见详情'))),
          t.status === 'success' ? 'green' : 'red');
        render();
        return;
      }
    } catch (e) {
      // REQ-2026-1779（AC6）：主动取消（切页/卸载/终态重绘 abort）静默丢弃——不计失败、不退避、不回写
      if (e && e.aborted) return;
      // 过期失败同样静默丢弃（epoch/路径复核 + 判序复核，与团队轮询同口径）
      if (!reqDetailFresh(epoch, detailPath)) return;
      if (soloSeq && !soloSeq.accept(seq)) return;
      /* 单次轮询失败不打断，下一轮继续 */
      // REQ-2026-1723 阶段一：向 PollHub 抛出失败信号（连续失败退避；成功拍自动恢复）
      throw e;
    }
  };
  PollHub.register(reqPollHubName, { fn, intervalMs: 2500, immediate: false, scope: 'view' });
}

