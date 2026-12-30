/* ============================================================
   AgentCore 共享助手：状态归一 / 实例快照加载 / 任务结果展示
   release/baseline-trim（2026-12-28）：「运行实例」独立页（实例平铺列表 +
   一对一聊天/下发任务弹窗）基线裁剪删除——Agent 状态与用途经「Agent 团队」
   TAB 的团队卡片/成员表呈现；本文件保留总览/团队/需求详情共享的助手函数。
   ============================================================ */

/* ==================== 状态归一与实例快照 ==================== */

// 智能体原始状态归一（REQ-2026-1475 抽取为共享函数，映射规则与原两处正则逐字一致）：
// run→running / stop|pause→stopped / err|fail→error / 其它→deploying；
// 团队 block 状态胶囊与成员表、首页总览（REQ-2026-1446）共用同一口径
function normalizeAgentStatus(raw) {
  return /^run/i.test(raw) ? 'running' : /stop|pause/i.test(raw) ? 'stopped' : /err|fail/i.test(raw) ? 'error' : 'deploying';
}

// AgentCore 智能体 → 实例列表同构数据（只读；QPS/副本等运营指标待 M3 Webhook 接入）
function mapAgentcoreAgent(a, epMap) {
  const status = normalizeAgentStatus(a.status);
  const ep = epMap ? epMap[a.agentId] : null;
  return {
    id: 'ac-' + a.agentId,
    agentId: a.agentId,
    name: a.name,
    version: '—',
    status,
    replicas: '—', qps: '—', cpu: 0, mem: 0, reqToday: '—', uptime: '—',
    cluster: a.runtime + ' · ' + a.deployType,
    model: '—',
    // REQ-2026-1541：原始工作空间归属字段（原始值，非展示串），供独立「工作空间」列与 ws 筛选使用；
    // 适配器逐 ws 拉取回填保证非空（HD-WS-004），|| '' 为防御式兜底
    workspaceId: a.workspaceId || '',
    wsRegion: a.region || '',
    // 名称副文本收敛为仅端点状态（归属移交独立工作空间列）；无端点时为空串，不渲染副文本行
    region: ep ? uiText("端点 {0}", ep.status) : '',
    createdAt: '—', endpoint: ep ? ep.internetUrl : (a.description || '—'),
    series: [],
    realAgent: a,
  };
}

// 同步结果缓存：过滤切换不再重复拉取；多实例按项目绑定切换时重新拉取
// REQ-2026-1723 阶段一：迁移 SnapshotHub——按用户×实例隔离（登出/401 全清、迟到响应不落地），
// 同参并发合并（过滤切换重绘的并发读共享在途）；force=true 仍走 POST /agents/sync 真实拉取（绕过缓存）
let AC_CACHE = null;

// force=true 时强制走 POST /agents/sync 真实拉取平台最新数据（「立即同步」按钮）；
// 否则读已存快照，仅在从未同步过时兜底触发首次同步
async function loadAgentcoreSnapshot(force) {
  const inst = projectInstance('agent') || 'agentcore';
  if (!force && AC_CACHE && AC_CACHE.inst === inst) return AC_CACHE;
  const loader = async () => {
    let snap = force ? await API.syncAgents(inst) : await API.getAgents(inst);
    if (snap.items === null && !snap.lastError) snap = await API.syncAgents(inst);
    return snap;
  };
  // REQ-2026-1723 阶段一：非 force 路径经 hub（key=用户+实例+force 标记；TTL -1 = 会话内长保鲜，
  // 语义与旧 AC_CACHE 一致，但登出/401 自动全清且并发去重；force 路径直发不经 hub）
  let snap;
  if (force) {
    snap = await loader();
  } else {
    try {
      snap = (await SnapshotHub.load(
        SnapshotHub.scopeKey(['agent-snap', inst, 'cached']),
        loader,
        { ttlMs: -1 })).value;
    } catch (e) { throw e; }
  }
  // force 拉取成功后同步纠偏 hub 内的会话缓存（同 key 直接作废+重放当前值，语义=写后失效）
  if (force) {
    try {
      SnapshotHub.invalidate(SnapshotHub.scopeKey(['agent-snap', inst, 'cached']));
    } catch (e) { /* 静默 */ }
  }
  const data = snap.items || {};
  const epMap = {};
  (data.endpoints || []).forEach(e => { if (e.agentId) epMap[e.agentId] = e; });
  AC_CACHE = {
    inst,
    agents: data.agents || [],
    epMap,
    // HD-WS-004：workspace/region 单一事实源 = 已导入团队，快照为多工作空间集合（实例 config 不再存 ws 属性）
    workspaces: data.workspaces || [],
    warnings: data.warnings || [],
    syncedAt: snap.syncedAt,
    lastError: snap.lastError,
  };
  return AC_CACHE;
}

/* ==================== 任务结果展示（需求详情/团队任务单兵任务块共享；M5 AG-UI 数据面） ==================== */

/** 任务状态徽标 */
function taskStatusBadge(status) {
  const map = { running: [uiText('运行中'), 'amber'], success: [uiText('成功'), 'green'], error: [uiText('失败'), 'red'] };
  const [label, tone] = map[status] || [status, 'gray'];
  return badge(label, tone);
}

/** 单条任务结果展示（回复文本 / 错误 / 用量；REQ-2026-1546 补输入/输出/缓存命中拆分） */
function taskResultBlock(t) {
  const usage = Array.isArray(t.usage) && t.usage[0] ? t.usage[0] : null;
  // REQ-2026-1546：拆分聚合口径复用 sumExecUsage（声明于 views-overview.js，index.html 加载序先于本文件，
  // 渲染期调用，跨文件先例 renderStagePipeline）；无有效用量 → null → 不渲染拆分块（零噪音）
  // REQ-2026-1546：sumExecUsage 定义于 views-requirements.js（reqList bundle）；未附带 reqList 的路由
  // typeof 守卫降级为不渲染拆分块（完整 bundle 路由下逐字不变）
  const usageSum = typeof sumExecUsage === 'function' ? sumExecUsage(t.usage) : null;
  return h('div', { style: 'margin-top:10px' },
    h('div', { class: 'task-result-meta' },
      taskStatusBadge(t.status),
      t.durationMs != null && h('span', { class: 'dim mono', style: 'font-size:12px' }, (t.durationMs / 1000).toFixed(1) + 's'),
      usage && h('span', { class: 'dim mono', style: 'font-size:12px' }, 'tokens ' + (usage.totalTokens ?? '—')),
      h('span', { class: 'dim', style: 'font-size:12px' }, timeAgo(t.createdAt)),
      // REQ-2026-1781：「交互回放」入口（请求全文 + AG-UI 执行过程 + 回复）；typeof 守卫，脚本未加载时不渲染
      t.id && typeof openAgentTaskTranscriptModal === 'function'
        ? h('button', {
            class: 'btn sm ghost', title: uiText('查看该任务的请求、执行过程与回复'),
            onclick: () => openAgentTaskTranscriptModal(t.id, { task: t }),
          }, icon('hd-history', 13), uiText('交互回放'))
        : null),
    // REQ-2026-1546：单兵用量拆分——既有 tokens 总量行（usage[0].totalTokens）逐字不变；
    // 此处按 sumExecUsage 跨模型求和补输入/输出/缓存命中拆分，结构与 views-overview.js 详情团队块逐字同构；
    // cached 为 input 的缓存命中子集，仅拆分展示不重复计入总量；多模型（t.usage.length > 1）追加逐模型明细行；
    // 总量行取 usage[0]、拆分取全量和：单模型（常态）两者恒等，多模型差异为既有锁定口径的既定取舍（设计 §2.5.2）；
    // details 展开态不跨 2.5s 轮询重绘保持（与既有块重绘语义一致）
    usageSum && h('div', { style: 'margin-bottom:8px' },
      h('details', { style: 'display:inline-flex;flex-direction:column;align-items:flex-start' },
        h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' }, uiText('拆分')),
        h('div', { style: 'display:flex;flex-direction:column;gap:4px;margin-top:6px' },
          h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
            h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('输入 tokens')),
            h('span', { class: 'mono' }, String(usageSum.input))),
          h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
            h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('输出 tokens')),
            h('span', { class: 'mono' }, String(usageSum.output))),
          h('div', { style: 'display:flex;gap:6px;align-items:baseline' },
            h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('缓存命中 tokens')),
            h('span', { class: 'mono' }, String(usageSum.cached))),
          // 多模型逐模型明细行：model（provider）：输入/输出/缓存/total（缺失项「—」防御）
          Array.isArray(t.usage) && t.usage.length > 1 && t.usage.map(u => (u && typeof u === 'object')
            ? h('div', { style: 'display:flex;gap:6px;align-items:baseline;flex-wrap:wrap' },
                h('span', { class: 'dim', style: 'font-size:11.5px' },
                  (u.model || uiText('未知模型')) + (u.provider ? '（' + u.provider + '）' : '')),
                h('span', { class: 'mono', style: 'font-size:12px' },
                  [u.inputTokens, u.outputTokens, u.cachedInputTokens, u.totalTokens]
                    .map(v => (typeof v === 'number' && Number.isFinite(v)) ? String(v) : '—').join(' / ')))
            : null)))),
    t.status === 'running'
      ? h('div', { class: 'dim', style: 'font-size:13px' }, spinner(), uiText(' AG-UI 运行中，等待智能体回复…'))
      : t.error
        ? h('div', { style: 'color:var(--red);font-size:13px;line-height:1.7;white-space:pre-wrap' }, t.error)
        : h('div', { class: 'log sm', style: 'max-height:220px;white-space:pre-wrap' }, t.resultText || uiText('（无文本回复）')),
    // REQ-2026-1047：终态（success/error）在任务块最下方追加改前/改后对比；
    // running 期间不渲染任何对比内容（含占位），2.5s 轮询零影响；
    // 数据来自既有任务 DTO 的 comparison 字段（无额外请求）；无对比数据（含历史存量）→ 中文占位
    // REQ-2026-1047：终态在任务块最下方追加改前/改后对比；comparisonBlock 定义于 views-comparison.js（reqDetail/batchCompare bundle），
    // agent bundle 路由不附带——typeof 守卫降级为不渲染对比区（完整 bundle 路由下逐字不变），避免任务块整体渲染中断
    t.status !== 'running' && typeof comparisonBlock === 'function' && (t.comparison ? comparisonBlock(t.comparison) : comparisonPlaceholder()));
}

/** 撤销对比截图 objectURL 的安全封装：revokeComparisonImages 定义于 views-comparison.js（reqDetail/batchCompare bundle），
 *  本文件所在的 agent/dashboard bundle 路由不一定加载它——typeof 守卫防未定义中断渲染 */
function revokeComparisonImagesSafe(host) {
  if (typeof revokeComparisonImages === 'function') revokeComparisonImages(host);
}
