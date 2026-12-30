/* ============================================================
   视图：项目管理（项目增删改查；任何需求必须属于某一个项目）
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 数据源有效性红绿灯（REQ-2026-1037，设计契约 §2.4 / §4.2） ----------
 * 健康快照来自 GET /api/projects/source-health：status = loading | ok | error；
 * map[projectId][kind] = { provider, valid, reason }。灯色只由 valid 决定
 * （true 绿 / false 红 / null 灰），禁止按 reason 文本反推；reason 仅用于 hover。 */
let SOURCE_HEALTH = { status: 'loading', map: {} };
let sourceHealthSeq = 0;

/** 某项目某类别胶囊的圆点色与 hover 原因（三态映射 + 前端本地兜底灰态） */
function healthDotState(p, kind) {
  const s = p.sources && p.sources[kind];
  if (!s || !s.provider) return { color: 'gray', reason: uiText('未绑定数据源') };
  if (SOURCE_HEALTH.status === 'loading') return { color: 'gray', reason: uiText('有效性未知（加载中）') };
  if (SOURCE_HEALTH.status === 'error') return { color: 'gray', reason: uiText('有效性加载失败，请刷新重试') };
  const entry = (SOURCE_HEALTH.map[p.id] || {})[kind];
  // 健康无条目或 provider 与当前绑定不一致 = 过期数据：灰态并触发重拉
  if (!entry || entry.provider !== s.provider) return { color: 'gray', reason: uiText('有效性未知（绑定已变更，刷新中）') };
  const color = entry.valid === true ? 'green' : entry.valid === false ? 'red' : 'gray';
  const missing = /^云效实例「(.+)」不存在或凭证已清除$/.exec(entry.reason);
  return { color, reason: missing
    ? uiText('云效实例「{0}」不存在或凭证已清除', missing[1]) : HDLocale.label(entry.reason) };
}

/** 就地更新列表内全部健康圆点与父级胶囊 title（不重建表格，避免闪烁）；视图已卸载时跳过。
 *  D-01 修复：胶囊主体是用户自然 hover 目标（圆点仅 8×8px），其 title 必须与圆点同步刷新——
 *  否则首帧 loading 文案 / 二进视图的上一轮快照文案会永久停留；健康响应到达后统一就地纠正。 */
function paintHealthDots(wrap) {
  if (!wrap.isConnected) return;
  wrap.querySelectorAll('[data-health-dot]').forEach(el => {
    const p = DB.projects.find(x => String(x.id) === el.dataset.project);
    if (!p) return;
    const st = healthDotState(p, el.dataset.kind);
    el.className = 'dot ' + st.color;
    el.title = st.reason;
    el.setAttribute('aria-label', st.reason);
    const capsule = el.closest('[data-health-capsule]');
    if (capsule) capsule.title = st.reason;
  });
}

/** 拉取健康快照：进页面即发、不阻塞列表渲染；allowRetry 限定过期比对后最多重拉一次（防循环） */
function loadSourceHealth(wrap, allowRetry) {
  const seq = ++sourceHealthSeq;
  API.listSourceHealth().then(r => {
    if (seq !== sourceHealthSeq) return; // 已有更新的渲染/请求，丢弃过期响应
    const map = {};
    for (const item of (r && r.health) || []) map[item.projectId] = item.sources || {};
    SOURCE_HEALTH = { status: 'ok', map };
    paintHealthDots(wrap);
    // 过期比对：任一已绑定 provider 与健康条目不一致 → 重拉一次
    const stale = DB.projects.some(p => ['req', 'repo', 'cicd', 'agent'].some(kind => {
      const s = p.sources && p.sources[kind];
      if (!s || !s.provider) return false;
      const entry = (map[p.id] || {})[kind];
      return !entry || entry.provider !== s.provider;
    }));
    if (allowRetry && stale && wrap.isConnected) loadSourceHealth(wrap, false);
  }).catch(() => {
    if (seq !== sourceHealthSeq) return;
    // 降级：健康请求失败不阻塞列表，圆点全灰 + 加载失败文案
    SOURCE_HEALTH = { status: 'error', map: {} };
    paintHealthDots(wrap);
  });
}

/* ---------- REQ-2026-1555：产线级暂停/启动（设计 §6.1/§6.2，契约 §4.1） ----------
 * 注意与需求级「已暂停」（data.js:62，团队观测态 paused）区分：此处操作的是产线派发开关
 * pauseState（running/pausing/paused），文案/语义/数据源均不同（TL 决策 8 注释留痕）。
 * 门禁 canManageProject（admin/负责人），与后端 requireProjectRole(…,'manager') 对齐（AC7）。 */

/** 暂停/启动按钮（列表行操作区与详情页头共用同款）：
 *  running（含旧响应缺省回落）→「暂停」（hd-stop）；pausing/paused →「启动」（hd-play）。
 *  暂停期间「需求与规范」入口保持可用（后端 updateSource 无暂停校验，前端零改动即满足 AC4）。 */
function pauseResumeButton(p) {
  const paused = p.pauseState === 'pausing' || p.pauseState === 'paused';
  return paused
    ? h('button', { class: 'btn sm', onclick: () => resumeProjectAction(p),
        title: uiText('启动产线：恢复自动派发，排队需求按既有顺序与并行上限续发') }, icon('hd-play', 16), uiText('启动'))
    : h('button', { class: 'btn sm', onclick: () => pauseProjectAction(p),
        title: uiText('暂停自动派发：已发送需求继续执行完毕，排队需求暂停发送') }, icon('hd-stop', 16), uiText('暂停'));
}

/** 暂停：confirmDlg 二次确认（可逆但影响整线派发，设计 §6.1 建议）；
 *  成功以响应 pauseState 收尾（sent=0 直落 paused，否则 pausing 等收敛）；失败透传后端中文 detail */
function pauseProjectAction(p) {
  confirmDlg({
    title: uiText('暂停产线'), okText: uiText('确认暂停'),
    text: uiText("将暂停产线「{0}」的自动派发：已发送需求将继续执行完毕，排队需求暂停发送；全部已发送需求完成后产线自动转入「已暂停」。暂停期间可修改产线配置，随时可点「启动」恢复。", p.name),
    onOk: () => {
      API.pauseProject(p.id)
        .then(r => {
          toast(r.pauseState === 'paused' ? uiText('产线已暂停') : uiText('产线进入待暂停：等待已发送需求收敛'), 'green');
          afterPauseResume(p.id, r.pauseState);
        })
        .catch(e => toast(uiText("暂停失败：{0}", e.message), 'red'));
    },
  });
}

/** 启动：恢复性操作无破坏面，直接调用 + toast（设计 §6.1）；对 pausing（取消待暂停出口）/paused 均可用 */
function resumeProjectAction(p) {
  API.resumeProject(p.id)
    .then(r => { toast(uiText('产线已启动，排队需求将自动续发'), 'green'); afterPauseResume(p.id, r.pauseState); })
    .catch(e => toast(uiText("启动失败：{0}", e.message), 'red'));
}

/** 暂停/启动成功统一收尾（设计 §6.1/§6.2 + 子任务契约「操作后重拉项目列表」）：
 *  ① 以响应 pauseState 就地更新 DB.projects 对应项目并重渲染——徽标/按钮立即翻转，无需手动刷新；
 *  ② 重拉项目列表对齐服务端权威态（removeProject 先例同款链路）：快照与就地态一致时不重复重建视图
 *     （详情页全 TAB 重建成本高），不一致（如等待期内已收敛 paused）才再渲染；
 *     重拉失败静默保留就地态（响应本身即权威），不影响已完成的翻转。 */
function afterPauseResume(projectId, pauseState) {
  const p = DB.projects.find(x => String(x.id) === String(projectId));
  if (p) p.pauseState = pauseState;
  render();
  API.listProjects().then(({ projects }) => {
    if (!Array.isArray(projects)) return;
    const stale = projects.length !== DB.projects.length || projects.some(np => {
      const old = DB.projects.find(x => x.id === np.id);
      return !old || old.pauseState !== np.pauseState;
    });
    DB.projects = projects;
    if (stale) render();
  }).catch(() => undefined);
}

/* 项目列表行渲染（复用系统配置页的 openProjectForm / removeProject / openProjectSourcesModal） */
function projectRow(p) {
  const reqCount = reqCountOfProject(p.id);
  const isCur = p.id === state.projectId;
  // REQ-2026-1489：配置/编辑/删除均属 manager 级（admin/负责人），开发者与浏览者隐藏；
  // 行内展示当前用户角色徽标（设计 §5.3/§5.4）
  const canManage = canManageProject(p);
  return [
    h('div', { class: 'project-name' },
      h('a', { href: '#/projects/' + p.id, title: uiText('查看产线详情') }, p.name),
      p.code ? h('span', { class: 'cell-sub mono' }, p.code) : null,
      h('div', null, projectRoleBadge(p),
        isCur ? h('span', { class: 'dim' }, uiText('当前产线'))
          : h('button', { class: 'source-action', type: 'button', onclick: () => setProject(p.id) }, uiText('设为当前')))),
    h('span', null, p.owner || '—'),
    // REQ-2026-1555（设计 §6.1）：产线级四态徽标。注意与需求级「已暂停」（data.js:62，团队观测态 paused）区分——
    // 此处是产线级暂停开关（pauseState），文案/语义/数据源均不同，注释留痕（TL 决策 8）。
    // archived 优先级最高；旧响应无 pauseState 字段按 running 渲染（防御式回落，与后端读时回落同口径）。
    p.status === 'archived' ? badge(uiText('已归档'), 'gray')
      : p.pauseState === 'pausing' ? badge(uiText('待暂停'), 'amber')
      : p.pauseState === 'paused' ? badge(uiText('已暂停'), 'gray')
      : badge(uiText('进行中'), 'green'),
    h('a', { href: '#/projects/' + p.id + '/requirements', 'aria-label': uiText("查看「{0}」的 {1} 条需求", p.name, reqCount) }, String(reqCount)),
    h('span', { class: 'project-sources' },
      ['req', 'repo', 'cicd', 'agent'].map(kind => {
        const s = p.sources && p.sources[kind];
        const hs = healthDotState(p, kind);
        const resource = kind === 'repo' || kind === 'cicd';
        // 红绿灯圆点复用既有 .dot.green/.red/.gray 样式（零新增 CSS）；
        // title 同时挂在圆点与胶囊上：hover 胶囊任意位置均可见中文原因；
        // 胶囊带 data-health-capsule 标记，paintHealthDots 刷新圆点时同步刷新胶囊 title（D-01）
        return h('span', { title: hs.reason, dataset: { healthCapsule: '' }, class: 'project-source' },
          // 状态点非纯装饰：role=img + aria-label 让读屏可获知有效性原因（色彩之外的文本通道）
          h('span', { class: 'dot ' + hs.color, title: hs.reason, role: 'img', 'aria-label': hs.reason, dataset: { healthDot: '', project: String(p.id), kind } }),
          resource ? h('a', { href: '#' + projectResourcePath(p, kind), 'aria-label': uiText("查看「{0}」{1}", p.name, KIND_LABEL[kind]) },
            KIND_LABEL[kind] + ' · ' + resourceSourceName(s?.provider))
            : KIND_LABEL[kind] + ' · ' + sourceLabel(kind, s?.provider));
      })),
    h('span', { class: 'num' }, (p.createdAt || '').slice(0, 10) || '—'),
    h('span', { class: 'project-actions' },
      // REQ-2026-1555（设计 §6.1，AC7）：产线级暂停/启动——manager 级且非归档才渲染，
      // developer/viewer 不显示（canManage=false），与后端 403 双层防线
      (canManage && p.status !== 'archived') ? pauseResumeButton(p) : null,
      canManage ? h('button', { class: 'btn sm', title: uiText('管理本产线的 Webhook 接入和设计规范'), onclick: () => openProjectSourcesModal(p) }, icon('hd-sliders-vertical', 16), uiText('需求与规范')) : null,
      canManage ? h('button', { class: 'btn sm ghost', onclick: () => openProjectForm(p) }, icon('hd-edit', 16), uiText('编辑')) : null,
      canManage ? h('button', { class: 'btn sm ghost danger', onclick: () => removeProject(p) }, icon('hd-trash', 16), uiText('删除')) : null),
  ];
}

Views.projects = function () {
  const archived = DB.projects.filter(p => p.status === 'archived').length;
  const totalReqs = DB.projects.reduce((s, p) => s + (p.requirementCount || 0), 0);
  const wrap = h('div', { class: 'project-directory record-list' },
    h('div', { class: 'resource-line' },
      h('h2', null, uiText("{0} 条产线", DB.projects.length)),
      h('span', { class: 'resource-stats' }, uiText("未归档 {0}　已归档 {1}　需求 {2}", (DB.projects.length - archived), archived, totalReqs)),
      h('div', { class: 'resource-buttons' },
        h('button', { class: 'btn primary sm', onclick: () => openProjectForm(null) }, icon('hd-new-task', 16), uiText('新建产线')))),
    panel({ flush: true, body: [table({
      cols: [
        { label: uiText('产线') }, { label: uiText('负责人') }, { label: uiText('状态') }, { label: uiText('需求数') },
        { label: uiText('产线数据源') }, { label: uiText('创建时间') }, { label: uiText('操作') },
      ],
      rows: DB.projects, render: projectRow,
      empty: uiText('暂无产线。点击「新建产线」开始。'),
    })] }));
  loadSourceHealth(wrap, true);
  return wrap;
};

/* ==================== 项目详情：需求管理（含需求队列折叠面板）/ 代码库 / Agent 团队 / 云资源 / 流水线 / 操作审计 六个子 TAB ====================
   release/baseline-trim（2026-12-28）：「流程编排」TAB 基线裁剪删除（历史深链重定向需求管理 TAB） */
const PROJECT_TABS = [
  { key: 'requirements', label: uiText('需求管理'),   icon: 'tasks' },
  { key: 'repos',        label: uiText('代码库'),     icon: 'branch' },
  { key: 'agentcore',    label: uiText('Agent 团队'), icon: 'core' },
  { key: 'cloud',        label: uiText('云资源'),     icon: 'server' },
  { key: 'cicd',         label: uiText('流水线'),     icon: 'pipeline' },
  // REQ-2026-1764（设计 D7.2）：「操作审计」TAB——manager 档入口（TAB 行渲染循环 canManageProject 门控，
  // developer/viewer 无按钮无计数占位）；注册表条目恒在（深链 /projects/:id/audit 可达，内容视图按 API 403
  // 渲染无权限空态）；TAB 行去图标口径延续（icon 键省略）；无计数徽标（避免额外查询）；置于末位
  { key: 'audit',        label: uiText('操作审计') },
];

/* ---------- 自动探查启用引导 checklist（可见缺哪环、去哪配） ---------- */
function discoveryFix(action, proj, itemKey) {
  if (action === 'sources') {
    const kind = itemKey === 'repo-source' ? 'repo' : itemKey === 'cicd-source' ? 'cicd' : '';
    if (kind) navigate(projectResourcePath(proj, kind) + '?choose=1');
    else openProjectSourcesModal(proj);
    return;
  }
  if (action === 'credential') {
    navigate('/settings/yunxiao');
    return;
  }
  if (action === 'aliyun-credential') {
    // AgentCore 凭证缺失：打开阿里云共享 AK/SK 面板（复用系统配置页既有弹窗）
    API.getAliyunCredential().then(r => openAliyunCredential(r.credential)).catch(e => toast(e.message, 'red'));
    return;
  }
  if (action === 'providers') { navigate(resourceSettingsPath(proj, 'cicd')); return; }
  navigate('/settings'); // 兜底：其余项在系统配置
}

/* REQ-2026-1486（设计 §2.5.4）：自动探查共享闭包工厂——rows/meta/injectContract/switchCicdProvider
   提取自 discoveryPanel，供 discoveryToolbarWidget（项目详情全 TAB 标题行胶囊，REQ-2026-1510）复用，
   行为逻辑单一事实源。refresh(fresh) 为注入/切换成功后以最新 disc 重建视图的回调 */
function discoveryCore(disc, proj, refresh) {
  // REQ-2026-1489：契约注入（inject-contract）与数据源配置均属 manager 级写操作，
  // 开发者/浏览者隐藏对应入口（设计 §5.4「探查面板去注入」）；其余平台级引导（凭证/数据源字典）按 D3 定稿不动
  const canManage = canManageProject(proj);
  async function injectContract(item, btn) {
    if (btn.disabled) return;
    btn.disabled = true;
    const original = btn.textContent;
    btn.textContent = uiText('注入中…');
    try {
      for (const teamId of item.teamIds || []) {
        await API.injectTeamContract(proj.id, teamId);
      }
      toast(uiText('已向待注入团队 TL 追加纳管契约（幂等）'), 'green');
      const fresh = await API.discoveryStatus(proj.id);
      refresh(fresh);
    } catch (e) {
      toast(uiText("注入失败：{0}", e.message), 'red');
      btn.disabled = false;
      btn.textContent = original;
    }
  }
  // 一键切换：CICD 数据源 = 云效 Flow（全局缺省；已绑定实例的项目不受影响）
  function switchCicdProvider(item) {
    confirmDlg({
      title: uiText('更改系统默认流水线平台'),
      text: uiText('将云效 Flow 设为系统默认平台后，所有未选择流水线数据源的产线都会使用它。已单独选择数据源的产线保持原设置。'),
      okText: uiText('确认切换'),
      onOk: async () => {
        try {
          const { providers } = await API.getProviders();
          const next = { ...providers, cicd: 'flow' };
          await API.setProviders(next);
          state.provider = next;
          toast(uiText('系统默认流水线平台已改为云效 Flow'), 'green');
          const fresh = await API.discoveryStatus(proj.id);
          refresh(fresh);
        } catch (e) {
          toast(uiText("切换失败：{0}", e.message), 'red');
        }
      },
    });
  }
  const rows = () => disc.items.map(it => {
    // REQ-2026-1522：applicable===false 为「不适用」——状态符号渲染灰色「—」（既有灰色 token --ink3，
    // 非绿 ✓ 非红 ✗），label/detail 正常显示，且不渲染任何操作按钮（防御式兼容：即使 action 非空也不出入口）；
    // 旧响应无 applicable 字段按 true 处理，✓/✗ 两态与按钮行为完全不变
    const na = it.applicable === false;
    return h('div', { style: 'display:flex;align-items:flex-start;gap:8px;padding:4px 0;font-size:12.5px' },
      // ICON-01（I052）：通过=hd-success 圆框勾 / 未通过=✗ / 不适用=—，三态分别呈现
      na ? h('span', { style: 'color:var(--ink3);font-weight:600', title: uiText('不适用') }, '—')
        : it.ok ? h('span', { style: 'color:var(--green);display:inline-flex;line-height:0', title: uiText('通过') }, icon('hd-success', 16))
        : h('span', { style: 'color:var(--red);font-weight:600', title: uiText('未通过') }, '✗'),
      h('div', { style: 'flex:1' },
        h('div', { style: 'color:var(--ink)' }, it.label),
        h('div', { class: 'dim', style: 'font-size:11.5px' }, it.detail)),
      !na && it.action && (it.action === 'contract'
        ? (canManage ? h('button', { class: 'btn sm ghost', onclick: e => injectContract(it, e.currentTarget) }, uiText('去注入')) : null)
        : it.action === 'agentcore'
          // HD-WS-004：工作空间由团队推导，缺团队时引导去 Agent 团队导入（一键校准已退役）
          ? h('button', { class: 'btn sm', onclick: () => navigate('/projects/' + proj.id + '/agentcore'), title: uiText('前往 Agent 团队导入团队（工作空间由团队推导）') }, uiText('去导入团队'))
          : it.action === 'providers'
            ? h('span', { style: 'display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end' },
                h('button', { class: 'btn sm', onclick: () => switchCicdProvider(it) }, uiText('将 Flow 设为系统默认')),
                h('button', { class: 'btn sm ghost', onclick: () => discoveryFix(it.action, proj, it.key), title: uiText('查看支持流水线的平台') }, uiText('管理数据源')))
            // REQ-2026-1489：数据源配置入口（openProjectSourcesModal）属 manager 级，非管理者隐藏
            : (it.action === 'sources' && !canManage)
              ? null
              : h('button', { class: 'btn sm ghost', onclick: () => discoveryFix(it.action, proj, it.key) }, uiText('去配置'))));
  });
  const meta = () => h('span', { class: 'dim', style: 'font-size:11.5px' },
    uiText("轮询 {0}s · 近1h探查 {1} 条", disc.poller.intervalSec, disc.poller.recentDiscover));
  return { rows, meta };
}

/* REQ-2026-1522：已启用态面板 sub 文案按源适用性四态动态选择（诚实化：不承诺未使用云效的源会自动探查）。
   源适用性由 repo-source/cicd-source 两项的 applicable 推导（additive 可选字段，不新增 DTO 字段）；
   缺省/缺项按适用处理——旧响应（无 applicable 字段）行为完全兼容。未启用态文案不走此函数，保持现状 */
function discoveryEnabledSub(disc) {
  const applicableOf = key => {
    const it = disc.items.find(i => i.key === key);
    return !it || it.applicable !== false;
  };
  const repo = applicableOf('repo-source');
  const cicd = applicableOf('cicd-source');
  if (repo && cicd) return uiText('已启用：代码库/流水线新建后自动纳入本产线');
  if (repo) return uiText('已启用：新建代码库自动纳入本产线；流水线未使用云效，不自动探查');
  if (cicd) return uiText('已启用：新建流水线自动纳入本产线；代码库未使用云效，不自动探查');
  return uiText('已启用：本产线未使用云效自动探查（GitLab/Jenkins 事件轮询不受影响）');
}

/* REQ-2026-1486（设计 §2.5.4）：项目详情全 TAB 标题行第三槽位自动探查胶囊组件（REQ-2026-1510）。
   返回 { capsule, panelHost }：capsule 收起态胶囊（图1 绿色胶囊），整胶囊 click/Enter/Space 切换展开；
   panelHost 为展开面板落位宿主（标题行正下方整行宽、TAB 行上方，收起时为空不占位）。
   注入/切换成功后重拉 disc 重建内容并保留当前展开/收起状态；胶囊 meta 不随列表刷新更新（沿用现状）。
   REQ-2026-1494：胶囊整体健康两态着色（已启用且 checklist 全 ✓ → 绿；未启用或任一 ✗ → 红），
   高度对齐 34px、margin-left:auto 居标题行右端；展开面板附 disc-panel 样式类。
   REQ-2026-1522：checklist 支持 applicable=false「不适用」项（灰色「—」、无操作按钮，见 discoveryCore）；
   胶囊 healthy 判定不动（不适用项 ok=true，纯 GitLab/Jenkins 已启用项目胶囊保持绿）；面板 sub 四态动态见 discoveryEnabledSub
   REQ-2026-1719（设计 §3.1）：additive pending 冷启动态——items 含 pending===true 项时胶囊走中性灰「检测中」分支
   （既有红/绿两态判定与着色逻辑不变；旧响应无 pending 字段行为逐字不变） */
function discoveryToolbarWidget(disc, proj) {
  let open = false; // 收起态默认（图1 胶囊形态）
  let core = discoveryCore(disc, proj, refreshWith);
  const capsule = h('span', {
    role: 'button', tabindex: '0', 'aria-expanded': 'false', title: uiText('展开/收起自动探查详情'),
    class: 'resource-discovery',
    onclick: () => { open = !open; render(); },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open = !open; render(); } },
  });
  const panelHost = h('div', null);
  // 注入/切换成功：以 fresh disc 重建 core 与内容，保留当前展开/收起状态
  function refreshWith(fresh) {
    disc = fresh;
    core = discoveryCore(fresh, proj, refreshWith);
    render();
  }
  function render() {
    // REQ-2026-1494：健康判定 = 已启用且 checklist 全 ✓（空 checklist 视为全 ✓）；
    // 复用 disc.enabled 与 items[].ok，不新增探查逻辑；refreshWith 重建后按最新 disc 重算，颜色自动翻转
    // REQ-2026-1719（设计 §3.1）：pending 冷启动态 additive 分支——任一项 pending → 中性灰「检测中」，
    // 边框/底色回落胶囊默认 token（var(--line)/var(--bg1)），文字次色 var(--ink2)；红/绿两态逻辑逐字不变
    const pending = disc.items.some(it => it.pending === true);
    const healthy = disc.enabled && disc.items.every(it => it.ok);
    capsule.innerHTML = '';
    capsule.setAttribute('aria-expanded', String(open));
    capsule.classList.toggle('enabled', !pending && healthy);
    const chev = icon('chevron', 13);
    chev.style.transition = 'transform .18s';
    chev.style.transform = open ? 'rotate(180deg)' : '';
    capsule.append(icon('hd-inspect', 16), uiText('自动探查'),
      h('span', null, pending ? uiText('检测中') : !disc.enabled ? uiText('未启用') : healthy ? uiText('已启用') : uiText('需检查')), chev);
    panelHost.innerHTML = '';
    if (open) {
      // 展开态面板 = 原独立行面板展开态结构原样（discoveryPanel 已随 REQ-2026-1510 退役，checklist rows 与全部按钮逻辑零改动）；
      // REQ-2026-1494：附 disc-panel 作用域类优化边框/阴影/内边距/标题层级（style.css 新增规则）
      panelHost.append(panel({
        class: 'disc-panel',
        title: uiText('自动探查启用状态'),
        // REQ-2026-1522：已启用态 sub 按源适用性四态动态（discoveryEnabledSub）；未启用态文案不变
        sub: disc.enabled ? discoveryEnabledSub(disc) : uiText('未启用：补齐下列缺失项后自动探查生效'),
        actions: [badge(disc.enabled ? uiText('已启用') : uiText('未启用'), healthy ? 'green' : 'red'), core.meta(),
          h('button', { class: 'btn sm ghost', onclick: () => { open = false; render(); } }, uiText('收起'))],
        body: core.rows(),
      }));
    }
  }
  render();
  return { capsule, panelHost };
}

/* REQ-2026-1719（设计 §4.1/§2.1）：项目详情计数徽标快照同步事件消费槽——模块级单监听（视图卸载不累积监听器）：
   同一时刻至多一个 projectDetail 活跃，新视图注册覆盖旧槽；renderSeq 与 app.js paint 守卫同源，
   seq 变化 = 视图已被取代 → 清槽。首帧 paint 前（seq 未变）合法新节点不误判过期 */
let projDetailSnapHandler = null;
window.addEventListener('hd-snapshot-synced', ev => {
  if (projDetailSnapHandler) projDetailSnapHandler(ev);
});

// REQ-2026-1682：第四参 viewKey（个人视图深链 ?view=）/ 第五参 back（返回标记 back=1）可选，旧调用零影响
Views.projectDetail = async function (id, tab, filter, viewKey, back) {
  const proj = DB.projects.find(p => String(p.id) === String(id));
  if (!proj) return emptyState(uiText('项目不存在'),
    h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('返回产线管理')));
  // 旧「需求队列」子 TAB 已并入「需求管理」：旧链接重定向到需求管理 TAB
  if (tab === 'queue') { navigate('/projects/' + proj.id + '/requirements'); return h('div'); }
  // release/baseline-trim：旧「流程编排」子 TAB 基线裁剪删除，历史深链重定向到需求管理 TAB（queue 先例）
  if (tab === 'workflow') { navigate('/projects/' + proj.id + '/requirements'); return h('div'); }
  // 是否从某个子 TAB（agentcore/cloud/cicd 等）直达：仅用于 tab 合法性归一（REQ-2026-1510 返回按钮已删，面包屑「项目管理」返回项目列表）
  const onTabPage = PROJECT_TABS.some(t => t.key === tab);
  if (!onTabPage) tab = 'requirements';

  // 进入该项目上下文：列表与侧栏项目切换器同步
  if (state.projectId !== proj.id) {
    state.projectId = proj.id;
    localStorage.setItem('hd-project', String(proj.id));
    buildProjSwitch();
    buildSidebar();
  }

  const wrap = h('div', { class: 'project-view' });
  // 需求接入与设计规范由产线管理页统一维护，暂停期间仍可使用。
  // REQ-2026-1719（设计 §2.1）：六个独立页头 job 函数头部并行点火（各自独立 catch，降级语义与现状逐字一致：
  // 失败 = 省略展示/计数归 0、不弹 toast、不阻断页面）；不再串行 await——首帧门 = 仅 await 当前 TAB 内容视图，
  // 页头总耗时从串行求和变取最大值；discoveryStatus 按方案 B 单独异步点火（骨架构建后），不进入首帧门
  const pid = proj.id;
  const viewSeq = renderSeq; // 竞态守卫（REQ-2026-1525/1719）：与 app.js paint 守卫同源，seq 变化 = 视图已被取代
  // REQ-2026-1723 阶段一：项目画像经 SnapshotHub（同参并发合并+短 TTL；登出/401 全清）
  const profileJob = SnapshotHub.load(SnapshotHub.scopeKey(['proj-profile', proj.id]),
    () => API.getProjectProfile(proj.id), { ttlMs: 10000 })
    .then(r => r.value).catch(() => null);
  const cloudJob = loadProjectCloudResources(proj.id).catch(() => null);
  // REQ-2026-1747（FE-1，design §4.3）：teamsJob typeof 守卫——listProjectAgentTeamsCached 属 agentTeams
  // bundle，宿主非 agentcore TAB 不加载该 bundle；回落 API.listProjectAgentTeams（DTO 同形 {teams:[...]}，
  // 去重 agentId 计数公式不变）。agentcore TAB 仍 ensure agentTeams，命中缓存包装（至多一次请求语义保留）。
  const teamsJob = (typeof listProjectAgentTeamsCached === 'function'
    ? listProjectAgentTeamsCached(proj.id)
    : API.listProjectAgentTeams(proj.id)).catch(() => null);
  const repoJob = loadRepoSnapshot().catch(() => null); // 设计 §5.1 TTL + in-flight 共享（与 repoList 至多一次请求）
  const pipeJob = loadPipelineSnapshot().catch(() => null); // 设计 §5.2 同构
  // 回填守卫：renderSeq 变化或项目已切换 → 丢弃过期响应并留痕；首帧 paint 前（seq 未变）合法新节点不误判
  const staleFill = what => {
    if (renderSeq !== viewSeq || state.projectId !== pid) {
      console.info(uiText("[竞态守卫] 丢弃过期项目详情回填（{0}）：视图已取代或项目已切换", what), pid, '→', state.projectId);
      return true;
    }
    return false;
  };

  // REQ-2026-1510/1719：标题行第三槽位胶囊占位宿主（空 span 不占视觉位，discovery 成功异步原位回填）；
  // disc 面板宿主（pageHead 正下方，现状位置）
  // 背景为空时保留管理入口，避免多一层空面板。
  const bizText = (proj.businessContext || '').trim();
  const editContext = canManageProject(proj) ? h('button', {
    class: 'hint', onclick: () => openProjectForm(proj),
  }, bizText ? uiText('编辑业务背景') : uiText('填写业务背景')) : null;
  const capsuleHost = h('span', null);
  const discPanelHost = h('div', null);

  // 主导航承载日常切换。产线资料、暂停操作、审计及各模块计数按需展开。
  const context = h('section', { class: 'line-info', id: 'line-info', hidden: true, 'aria-label': uiText('产线信息') });
  const infoBtn = h('button', { class: 'line-toggle', type: 'button', 'aria-controls': 'line-info',
    'aria-expanded': 'false', 'aria-label': uiText("产线信息与操作，{0}", proj.name), title: uiText('查看产线信息、自动探查和操作审计'),
    onclick: () => showInfo(context.hidden) },
    icon('hd-info', 17), h('span', { class: 'truncate' }, proj.name));
  function showInfo(visible) {
    context.hidden = !visible;
    infoBtn.setAttribute('aria-expanded', String(visible));
    if (visible) {
      context.scrollIntoView({ block: 'start' });
      context.focus({ preventScroll: true });
    } else infoBtn.focus({ preventScroll: true });
  }
  context.tabIndex = -1;
  context.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !e.defaultPrevented) { e.stopPropagation(); showInfo(false); }
  });
  const nonActive = proj.status === 'archived' ? uiText('已归档') : proj.pauseState === 'paused' ? uiText('已暂停')
    : proj.pauseState === 'pausing' ? uiText('待暂停') : '';
  wrap.pageTools = [infoBtn];
  if (nonActive) wrap.pageTools.push(h('span', { class: 'line-state' }, nonActive));
  wrap.append(context);
  context.append(pageHead({
    crumb: [{ label: uiText('产线管理'), path: '/projects' }],
    title: proj.name,
    // REQ-2026-1510：全 TAB meta 内联右置（底部对齐小字次色，与需求 TAB 同款）
    subInline: true,
    sub: h('span', { style: 'display:inline-flex;align-items:center;gap:8px;flex-wrap:wrap' },
      proj.code ? h('span', null, proj.code) : null,
      proj.owner ? h('span', null, uiText("负责人 {0}", proj.owner)) : null,
      h('span', null, proj.status === 'archived' ? uiText('已归档')
        : proj.pauseState === 'pausing' ? uiText('待暂停')
        : proj.pauseState === 'paused' ? uiText('已暂停') : uiText('进行中')),
      projectRoleBadge(proj)),
    // 第三槽位 = 自动探查胶囊占位宿主（REQ-2026-1719 设计 §3.1：异步补齐，失败保持空 = 省略，标题行两槽位形态）
    titleExtra: capsuleHost,
    // REQ-2026-1510：返回/配置按钮已迁出页头（见上方注释）；
    // REQ-2026-1555（设计 §6.2）：仅产线级暂停/启动按钮（canManage && 非归档），成功后同步 DB.projects 并重建页头
    actions: [!bizText ? editContext : null,
      canManageProject(proj) && proj.status !== 'archived' ? pauseResumeButton(proj) : null].filter(Boolean),
  }));

  // REQ-2026-1510：面板宿主全 TAB 落标题行正下方（TAB 行上方）；收起/失败时为空 div，不占位（降级语义现状一致）
  context.append(discPanelHost);

  // 项目上下文包 P1（设计 docs/design/2026-12-19-project-context-pack.md §2.6）：业务背景展示
  if (bizText) context.append(h('details', { class: 'biz-ctx', style: 'margin:6px 0' },
    h('summary', { class: 'hint', style: 'cursor:pointer' }, uiText('业务背景')),
    h('div', { class: 'hint', style: 'white-space:pre-wrap;word-break:break-word;margin-top:6px;max-height:200px;overflow:auto' }, bizText),
    editContext));

  // 项目上下文包 P2（设计 §3.6/§3.7）：产线档案展示（details 默认收起；拉取失败/无档案隐藏块，不阻塞页面）；
  // 重建按钮 developer 级（与后端门禁对齐），触发后轮询 generatedAt 变化就地重渲染（视图卸载即停）；
  // wiki 自动生成开关（默认关；需生成模型配置，下次重建生效）
  // REQ-2026-1719（设计 §2.1）：取数时机改异步——宿主先落位（空 = 隐藏块），档案到达后原位回填；
  // 块内部结构、重建按钮、wikiGen 开关、3s 轮询重渲染逻辑逐字搬移
  const profileHost = h('div', null);
  context.append(profileHost);
  profileJob.then(pr => { if (!staleFill(uiText('产线档案'))) fillProfile(pr); });

  function fillProfile(pr) {
    const profile = pr && pr.profile;
    const profSettings = (pr && pr.settings) || { wikiGen: false };
    if (!(profile && profile.exists)) return; // 拉取失败/无档案 → 宿主保持空 = 隐藏块（现状同语义）
    const st = profile.stats || {};
    const profMeta = uiText("仓库 {0} · 关键符号 {1} · 接口 {2} · 跨仓依赖边 {3}{4}{5}", (st.repos || 0), (st.keySymbols || 0), (st.interfaces || 0), (st.crossRepoEdges || 0), (profile.wikiMaturity != null ? uiText(" · wiki 成熟度 {0}", Number(profile.wikiMaturity).toFixed(2)) : uiText(' · 无 wiki')), (profile.wikiGenerated ? uiText('（自动生成）') : ''));
    const llmLabel = profile.llmStatus === 'ok' ? uiText('LLM 富化')
      : profile.llmStatus === 'failed' ? uiText('规则骨架 · 富化失败')
      : profile.llmStatus === 'skipped' ? uiText('规则骨架 · 未配生成模型')
      : uiText('规则骨架');
    const profBtn = canDevelopProject(proj) ? h('button', {
      class: 'btn sm', style: 'margin-top:6px',
      onclick: () => {
        API.rebuildProjectProfile(proj.id).then(() => {
          toast(uiText('档案重建已开始（指纹未变时自动跳过）'), 'green');
          const before = profile.generatedAt;
          let tries = 0;
          const timer = setInterval(() => {
            tries++;
            if (!wrap.isConnected || tries > 30) { clearInterval(timer); return; }
            API.getProjectProfile(proj.id).then(r => {
              if (r.profile && r.profile.generatedAt && r.profile.generatedAt !== before) {
                clearInterval(timer);
                toast(uiText('产线档案已更新'), 'green');
                render();
              }
            }).catch(() => undefined);
          }, 3000);
        }).catch(e => toast(uiText("重建失败：{0}", e.message), 'red'));
      },
    }, uiText('重建档案')) : null;
    const wikiGenCtl = canDevelopProject(proj) ? h('label', {
      class: 'hint', style: 'display:inline-flex;align-items:center;gap:6px;margin-top:6px;margin-left:10px;cursor:pointer',
    }, (() => {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = !!profSettings.wikiGen;
      cb.addEventListener('change', () => {
        API.putProfileSettings(proj.id, { wikiGen: cb.checked })
          .then(() => toast(cb.checked ? uiText('已开启 wiki 自动生成（需已配生成模型，下次重建生效）') : uiText('已关闭 wiki 自动生成'), 'green'))
          .catch(e => { cb.checked = !cb.checked; toast(uiText("设置失败：{0}", e.message), 'red'); });
      });
      return cb;
    })(), uiText('缺 docs 时自动生成 wiki')) : null;
    profileHost.replaceChildren(h('details', { class: 'biz-ctx', style: 'margin:6px 0' },
      h('summary', { class: 'hint', style: 'cursor:pointer' },
        uiText("产线档案 · {0}{1}", llmLabel, (profile.generatedAt ? uiText(" · 生成 {0}", profile.generatedAt.slice(0, 16).replace('T', ' ')) : ''))),
      h('div', { class: 'hint', style: 'margin-top:6px' }, profMeta),
      h('div', { class: 'hint', style: 'white-space:pre-wrap;word-break:break-word;margin-top:6px;max-height:260px;overflow:auto' }, profile.summary),
      h('div', null, profBtn, wikiGenCtl)));
  }

  // REQ-2026-1499：删除 toolbarHost 宿主块——工具栏改由 reqList 嵌入分支渲染进其 wrap 首部
  // （九状态分段行正上方，需求管理 TAB 内）

  // 六个子 TAB（操作审计仅 manager 档渲染按钮，REQ-2026-1764）：
  // REQ-2026-1719（设计 §2.1）requirements 徽标 = 同步真值（现状）；
  // repos/agentcore/cloud/cicd 四徽标先渲染占位符「…」，各 job 到达后原位回填（计数公式与现状逐字一致）
  const cntSpans = {};
  const tabs = h('div', { class: 'tabs' });
  let reqTabCntSpan = null; // REQ-2026-1506：留存需求管理 TAB 徽标 span，供 reqList 原位回写（单一实时源）
  PROJECT_TABS.forEach(t => {
    // REQ-2026-1764（设计 D7.2）：操作审计 TAB 仅 canManageProject 档渲染按钮（admin/项目负责人/产线管理员）；
    // developer/viewer 无按钮无计数占位；注册表条目恒在，深链内容视图按 API 403 渲染无权限空态
    if (t.key === 'audit' && !canManageProject(proj)) return;
    // REQ-2026-1764（设计 D7.2）：audit TAB 无计数徽标——不建 cntSpan（下方 fillCnt 回填不以 audit 为键）
    if (t.key === 'audit') {
      tabs.append(h('button', { class: t.key === tab ? 'on' : '',
        onclick: () => navigate('/projects/' + proj.id + '/' + t.key) }, t.label));
      return;
    }
    // REQ-2026-1486（设计 §2.5.6）：TAB 行去图标（图1），label+计数保留；PROJECT_TABS 数据结构不动
    const cntSpan = t.key === 'requirements'
      ? h('span', { class: 'cnt' }, String(reqCountOfProject(proj.id)))
      : h('span', { class: 'cnt' }, '…'); // REQ-2026-1719：计数占位，数据到达原位回填
    cntSpans[t.key] = cntSpan;
    // REQ-2026-1506：仅需求管理 TAB 留存计数 span 引用（其余 TAB 引用留存供 1719 回填）
    if (t.key === 'requirements') reqTabCntSpan = cntSpan;
    tabs.append(h('button', { class: t.key === tab ? 'on' : '',
      onclick: () => navigate('/projects/' + proj.id + '/' + t.key) },
      t.label, cntSpan));
  });
  context.append(tabs);

  // 原位回填（设计 §2.1.4/§2.1.5）：计数公式与现状逐字一致；失败降级现状语义（计数归 0，不弹 toast）
  const fillCnt = (key, val) => { if (!staleFill(uiText("计数 {0}", key))) cntSpans[key].textContent = String(val); };
  cloudJob.then(list => fillCnt('cloud', list ? list.length : 0));
  // Agent 团队 TAB 只展示已导入团队成员，计数与其保持一致（无团队 = 0）；去重 agentId 公式逐字承继
  teamsJob.then(tr => {
    const ids = new Set();
    ((tr && tr.teams) || []).forEach(t => ((t.members && t.members.agents) || []).forEach(a => ids.add(a.agentId)));
    fillCnt('agentcore', ids.size);
  });
  repoJob.then(() => fillCnt('repos', projectFilter(DB.repos, 'repo').length));
  pipeJob.then(() => fillCnt('cicd', projectFilter(DB.pipelines, 'cicd').length));

  // REQ-2026-1719（设计 §4.1）：快照首次后台同步完成 → repos/cicd 计数徽标原位回填（模块级单槽，不累积监听器）
  projDetailSnapHandler = ev => {
    if (renderSeq !== viewSeq || state.projectId !== pid) { projDetailSnapHandler = null; return; }
    const d = ev.detail || {};
    if (String(d.projectId) !== String(pid)) return;
    if (d.kind === 'repo') fillCnt('repos', projectFilter(DB.repos, 'repo').length);
    else if (d.kind === 'pipe') fillCnt('cicd', projectFilter(DB.pipelines, 'cicd').length);
  };

  // REQ-2026-1719（设计 §3.1）：自动探查胶囊移出首帧关键路径——骨架构建后异步点火，成功原位补齐；
  // 失败 → 胶囊/面板宿主保持空 = 省略（与现状 catch 降级逐字一致，不弹 toast）
  // REQ-2026-1723 阶段一：探查状态经 SnapshotHub（同参并发合并+短 TTL；视图重建不重拉；
  // 15s pending 重拉保持直发=变更后重取，不缓存覆盖）
  SnapshotHub.load(SnapshotHub.scopeKey(['disc-status', proj.id]),
    () => API.discoveryStatus(proj.id), { ttlMs: 10000 })
    .then(r => r.value).then(disc => {
    if (staleFill(uiText('自动探查胶囊'))) return;
    const widget = discoveryToolbarWidget(disc, proj);
    capsuleHost.replaceChildren(widget.capsule);
    discPanelHost.replaceChildren(widget.panelHost);
    // pending 冷启动态（设计 §3.2）：一次性 15s 后重拉；仍 pending → 放弃（保持检测中直到下次进入）
    if (disc.items && disc.items.some(it => it.pending === true)) {
      setTimeout(() => {
        if (renderSeq !== viewSeq || state.projectId !== pid) return;
        API.discoveryStatus(proj.id).then(fresh => {
          if (renderSeq !== viewSeq || state.projectId !== pid) return;
          if (fresh.items && fresh.items.some(it => it.pending === true)) return; // 仍 pending：保持检测中
          const w2 = discoveryToolbarWidget(fresh, proj);
          capsuleHost.replaceChildren(w2.capsule);
          discPanelHost.replaceChildren(w2.panelHost);
        }).catch(() => undefined);
      }, 15000);
    }
  }).catch(() => { /* 状态拉取失败不影响页面渲染 */ });

  // 当前 TAB 内容：复用各模块列表视图，嵌入模式省略各自的页头
  // REQ-2026-1719（设计 §2.1.3）：首帧门 = 仅 await 当前 TAB 内容视图（分流逻辑逐字不变）；
  // 内容视图与页头 job 同时在途，首帧 ≈ max(内容视图关键路径, 最慢页头请求)，不再是串行求和
  const content = h('div', { class: 'line-content' });
  wrap.append(content);
  let body;
  try {
    // 工具栏由 reqList 渲染进 wrap 首部，
    // 胶囊与展开面板已由本宿主落位标题行/标题行正下方，reqList 不再消费。
    // REQ-2026-1503：reqList 签名收敛为 (filterStatus, embedOpts)，独立模式参数位删除
    // REQ-2026-1506：embedOpts 增可选 reqTabCntSpan（需求管理 TAB 徽标 span），供 reqList 原位回写
    // REQ-2026-1527（设计 §6.2）：第三参 filter 可选（旧调用零影响），仅需求管理 TAB 消费——
    // 无 filter 的 plain 进入恒为 all（fresh entry 语义）并把该项目筛选记忆重置为 all，不读记忆：
    // 「全部需求」等 plain 入口恒打开完整列表，绝不被非 all 记忆劫持；
    // 带 ?filter=X 深链按白名单取值（非法值归一 all，同 plain 语义）；「返回保留筛选」由 reqListPath 按记忆回带承载
    if (tab === 'requirements') {
      // REQ-2026-1682：个人视图深链 / 返回标记分流（additive）——
      // viewKey 命中：不写筛选记忆（个人视图不污染 1527 记忆），透传 viewKey/back 由 reqList 归一消费；
      // back=true 无 viewKey：按深链语义处理（filter 缺省 all，不重置记忆），透传 back；
      // 无 viewKey 无 back：下方 fresh entry 既有语义逐字不变（plain 恒全量 + 重置记忆），
      // 并 additive 清个人会话态与返回态（plain 入口恒全量，绝不被陈旧个人选中态劫持）
      if (viewKey != null) {
        body = await Views.reqList('all', { reqTabCntSpan, viewKey, back: back === true });
      } else if (back === true) {
        const reqFilter = filter == null ? 'all' : normalizeReqFilter(filter);
        body = await Views.reqList(reqFilter, { reqTabCntSpan, back: true });
      } else {
        const reqFilter = filter == null ? 'all' : normalizeReqFilter(filter);
        writeReqFilterMemory(proj.id, reqFilter);
        reqPersonalSel.delete(proj.id);
        clearReturnState(proj.id);
        body = await Views.reqList(reqFilter, { reqTabCntSpan });
      }
    } else if (tab === 'repos') body = await Views.repoList(true);
    else if (tab === 'agentcore') body = await Views.agentTeams(proj.id);
    else if (tab === 'cloud') body = await Views.cloudResources(proj.id);
    // REQ-2026-1764（设计 D7.2）：操作审计 TAB（manager 档；固定本项目过滤，视图内调
    // GET /api/projects/:id/audit-logs）；typeof 守卫——views-audit-logs.js 缺失时回落空态提示，不白屏（1708 A1 范式）
    else if (tab === 'audit') {
      body = typeof Views.projectAudit === 'function'
        ? await Views.projectAudit(proj)
        : emptyState(uiText('操作审计模块未加载（views-audit-logs.js 缺失）'));
    }
    else body = await Views.pipeList(true);
  } catch (e) {
    body = emptyState(uiText("加载失败：{0}", e.message));
  }
  content.append(body);
  return wrap;
};
