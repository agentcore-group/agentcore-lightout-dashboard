/* ============================================================
   视图：需求管理 · 下发与流转（自 views-requirements.js 物理拆分，2026-12-24）
   包含：下发与状态流转
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

/** 状态流转（真实调用服务端状态机） */
async function transitionReq(req, to, label) {
  if (!req.localId) return;
  try {
    await API.transitionRequirement(req.localId, to);
    toast(uiText("需求已流转为「{0}」", label), 'green');
    render();
  } catch (e) { toast(uiText("流转失败：{0}", e.message), 'red'); }
}

/** 删除需求：确认后调用后端删除（任务记录保留，时间线级联删除）；afterDelete 缺省回落需求列表 */
function deleteReq(req, afterDelete) {
  confirmDlg({
    title: uiText('删除需求'), danger: true, okText: uiText('确认删除'),
    text: uiText("将删除需求「{0}」及其操作记录（Agent 任务历史保留）。{1}{2} 此操作不可恢复。", req.id, (req.source !== 'local' && req.externalId ? uiText('该需求来自外部需求平台，删除后加入本产线排除清单，后续重复推送不再入库；不影响源系统。') : ''), ((req.forwards || []).length ? uiText('该需求已转发到外部需求平台，删除本地需求不会影响外部平台中已创建的工作项。') : '')),
    onOk: async () => {
      try {
        await API.deleteRequirement(req.localId);
        toast(uiText("需求 {0} 已删除", req.id), 'green');
        if (afterDelete) afterDelete(); else navigate(reqListPath(req));
      } catch (e) { toast(uiText("删除失败：{0}", e.message), 'red'); }
    },
  });
}

/** 未配置 Agent 团队的提示弹框 */
function noAgentTeamDialog(projectId) {
  modal({
    title: uiText('请先配置 Agent 团队'), width: 440,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
      uiText('当前产线尚未导入 Agent 团队，无法发送需求。请先在「Agent 团队」中导入团队并完成账号验证。')),
    footer: [
      h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('取消')),
      projectId
        ? h('button', { class: 'btn primary', onclick: () => { closeAllModals(); navigate('/projects/' + projectId + '/agentcore'); } },
          icon('core', 14), uiText('去配置'))
        : null,
    ].filter(Boolean),
  });
}

/** 发送当前需求：进入项目需求队列并做依赖分析；无未完成的前序依赖（或依赖已满足）时立即发送给团队 TL */
async function sendReqToAgent(req, btn) {
  const projectId = req.projectId || (currentProject() || {}).id;
  if (!projectId) { toast(uiText('请先选择产线'), 'amber'); return; }
  if (!req.localId) { toast(uiText('该需求尚未入库，无法发送'), 'amber'); return; }
  const restore = () => {
    btn.disabled = false;
    btn.innerHTML = '';
    btn.append(icon('hd-dispatch', 16), uiText('发送需求队列'));
  };
  btn.disabled = true;
  btn.innerHTML = '';
  btn.append(spinner(), uiText(' 入队中…'));
  try {
    const tr = await API.listProjectAgentTeams(projectId);
    if (!(tr.teams || []).length) { restore(); noAgentTeamDialog(projectId); return; }
    const r = await API.sendRequirementToTeam(req.localId);
    const entry = r.entry || {};
    const waiting = (entry.deps || []).filter(d => d.state === 'pending' && !d.satisfied);
    // REQ-2026-1589（设计 §3.2）：status-first 分流（sent > failed > 排队）；位次子句仅 pending 且
    // pendingRank 有效时渲染，缺失整句省略（不再回落 '?'）；位次口径不含已完成历史（REQ-2026-1444）
    const rankClause = (entry.status === 'pending' && entry.pendingRank) ? uiText("（第 {0} 位）", entry.pendingRank) : '';
    if (entry.status === 'sent' || r.forwarded) {
      // 派发窗口（sent 但任务号未回写）省略任务号子句，不得出现 taskId=undefined
      toast(r.taskId ? uiText("已加入队列并已发送至团队 TL（taskId={0}）", r.taskId) : uiText('已加入队列并已发送至团队 TL'), 'green');
    } else if (entry.status === 'failed' || r.error) {
      const err = entry.error || r.error || uiText('未知错误');
      toast(uiText("已加入队列，但发送失败：{0}", err), 'red');
      queueErrorDialog(projectId, err);
    } else if (entry.depStatus === 'analyzing') {
      // 首次建索引等耗时场景：分析在后台继续，结果见「需求队列」弹框
      toast(uiText("已加入需求队列{0}，正在分析对前序需求的依赖…", rankClause), 'green');
    } else if (waiting.length) {
      toast(uiText("已加入需求队列{0}：等待 {1} 个前序需求完成后自动派发", rankClause, waiting.length), 'amber');
    } else {
      toast(uiText("已加入需求队列{0}，满足派发条件后自动发送给团队", rankClause), 'green');
    }
    render();
  } catch (e) {
    restore();
    if (/请先配置 Agent 团队/.test(e.message)) { noAgentTeamDialog(projectId); return; }
    if (/已在需求队列/.test(e.message)) { toast(e.message, 'amber'); return; }
    toast(uiText("入队失败：{0}", e.message), 'red');
  }
}

/** 条目发送失败：弹窗给出原因并提供查看队列入口 */
function queueErrorDialog(projectId, error) {
  modal({
    title: uiText('需求已入队，但发送失败'), width: 480,
    body: [
      h('div', { class: 'hint', style: 'line-height:1.7;font-size:13px' },
        uiText('该需求已加入队列，但发送给 Agent 团队失败，条目已标记为失败（不影响其它已满足条件的条目）。原因：')),
      h('div', { class: 'log sm', style: 'margin-top:8px;white-space:pre-wrap' }, error || uiText('未知错误')),
      h('div', { class: 'dim', style: 'margin-top:12px;font-size:12.5px' },
        uiText('请点「查看实时需求队列」按钮查看队列详情、跳转 AgentCore 控制台或移除/重试后，队列将自动推进。')),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('关闭')),
      h('button', { class: 'btn primary', onclick: () => { closeAllModals(); openQueueModal(); } },
        icon('hd-queue', 16), uiText('查看实时需求队列')),
    ],
  });
}

/** 下发目标选择 → 请求体（纯函数，vm 单测可加载）。
    前端经同一 radio 组天然单选 + 本函数显式校验双保险防误。
    auto 不传目标键（后端 resolveAgent 权威解析）；团队模式不传 timeoutMs（现状保留）。
    release/baseline-trim：流程执行选项随流程编排基线裁剪删除。 */
function dispatchSelectionBody(sel, inst, timeoutMs) {
  if (!sel || typeof sel !== 'object') throw new Error(uiText('请选择下发目标'));
  const body = { instance: inst };
  if (sel.kind === 'team') {
    if (!sel.teamId) throw new Error(uiText('请选择团队'));
    body.teamId = sel.teamId;
  } else if (sel.kind === 'agent') {
    if (!sel.agentId) throw new Error(uiText('请选择智能体'));
    body.agentId = sel.agentId;
    body.timeoutMs = timeoutMs;
  }
  return body;
}

/** 下发执行弹窗（HD-BUG-005 双模式 + REQ-2026-1495 成员收窄 + REQ-2026-1545 团队分组）：
    目标选择 = 团队分组面板（自动选择 + 分区 A 全部团队 TL 整组选择 + 分区 B 按团队分组的普通成员），
    替代平铺下拉；成员资格完全由导入快照 members.agents 决定（不按端点 READY 过滤）。
    目标 = 任一已导入团队 LEADER（含整组选择与自动选择默认命中）→ 团队执行模式：走需求队列创建 AgentTeams 任务，
    隐藏执行超时与 MCP 前置校验；目标 = 普通成员 → 单兵模式：AG-UI 后台执行，现状保留。
    前端预判仅用于控件展示，权威 mode 以 /dispatch 响应为准 */
function openDispatchReq(req) {
  const cur = currentProject();
  const projectId = req.projectId || (cur || {}).id;
  const inst = (cur && cur.sources && cur.sources.agent && cur.sources.agent.provider) || 'agentcore';
  const hintEl = h('span', { class: 'hint' }, uiText('正在加载项目已导入团队成员…'));
  const timeoutSel = select({
    options: [
      { value: '120000', label: uiText('2 分钟') },
      { value: '300000', label: uiText('5 分钟') },
      { value: '600000', label: uiText('10 分钟') },
    ], value: '600000',
  });

  /* REQ-2026-1545：全部已导入团队（后端已按 id 序），每团队 { teamId, teamName, workspaceId, leader, workers[] }；
     leader = members.agents 中 teamRole==='LEADER' 首个，workers = 其余成员（数组序）。
     不再对多团队同 agentId 做「保留首个」去重——分组面板天然按团队消歧，同一 agentId 可在多个团队组内各出现一次。
     REQ-2026-1563（D4）：映射保留 workspaceId（后端 DTO 恒有该键，防御归一 null），团队行/组头行内脱敏标识消歧跨 ws 同名团队；
     选择提交仍只传 teamId，路由与 TL 解析零改动 */
  let teams = [];
  let importedTeams = 0;
  let teamLoadError = null;
  const boundSel = (cur && cur.sources && cur.sources.agent && cur.sources.agent.selected) || [];
  let boundAgentId = null;
  for (const item of boundSel) {
    const id = typeof item === 'string' ? item.trim()
      : (item && typeof item === 'object' ? String(item.agentId ?? item.id ?? item.name ?? '').trim() : '');
    if (id) { boundAgentId = id; break; }
  }
  const teamsReady = projectId
    ? API.listProjectAgentTeams(projectId).then(tr => {
      teams = (tr.teams || []).map(t => {
        const agents = ((t.members && t.members.agents) || []).filter(a => a.agentId);
        const leader = agents.find(a => a.teamRole === 'LEADER') || null;
        return { teamId: t.teamId, teamName: t.teamName || '', workspaceId: t.workspaceId || null,
                 leader, workers: agents.filter(a => a !== leader) };
      });
      importedTeams = teams.length;
    }).catch(e => { /* 团队加载失败按空集降级（REQ-2026-1495）：不列工作空间智能体、禁用下发，hintEl 给出失败原因 */ teamLoadError = e; })
    : Promise.resolve();

  /** 成员资格判定（全部团队成员并集，与后端 memberSet 门禁同口径） */
  function isTeamMember(agentId) {
    return teams.some(t => (t.leader && t.leader.agentId === agentId) || t.workers.some(w => w.agentId === agentId));
  }
  /** 按 agent 的 LEADER 身份裁决归属团队（镜像后端设计 §4.2：按 id 序扫描，首个 LEADER 命中 wins） */
  function leaderTeamOf(agentId) {
    return agentId ? (teams.find(t => t.leader && t.leader.agentId === agentId) || null) : null;
  }

  /* 选择状态（设计 §3.2）：auto = 后端权威解析；team = 整组选择（下发只传 teamId）；agent = 单兵普通成员 */
  let sel = { kind: 'auto' };

  /** 当前选择是否命中团队 LEADER（与后端 resolveAgent 同优先级：显式选择 > 项目绑定 > 首团队 TL） */
  function isTeamTarget() {
    if (sel.kind === 'team') return true;
    if (sel.kind === 'agent') return false;
    if (boundAgentId) return !!leaderTeamOf(boundAgentId);
    return !!(teams[0] && teams[0].leader);
  }
  /** 当前选中/预判命中的目标团队（teamHintEl 文案用；auto 镜像后端绑定优先 → 首团队 TL 回落） */
  function targetTeam() {
    if (sel.kind === 'team') return teams.find(t => t.teamId === sel.teamId) || null;
    if (sel.kind === 'agent') return null;
    if (boundAgentId) return leaderTeamOf(boundAgentId);
    return (teams[0] && teams[0].leader) ? teams[0] : null;
  }

  /* 云效 MCP 能力前置校验（只读，仅单兵模式）：缺失时黄字提示 + 一键配置入口；失败不阻塞下发 */
  const mcpHintEl = h('div', { class: 'hint', style: 'margin-top:6px;line-height:1.8' }, '');
  let mcpSeq = 0;
  async function refreshMcpCheck() {
    if (!projectId || isTeamTarget()) return;
    // 空集守卫（REQ-2026-1495）：未导入团队/加载失败时不发起 MCP 校验（后端此时会以 E1 拒绝）
    if (!importedTeams) { mcpHintEl.innerHTML = ''; return; }
    const seq = ++mcpSeq;
    mcpHintEl.innerHTML = '';
    mcpHintEl.append(spinner(), uiText(' 正在校验 Agent 的 Codeup 访问能力…'));
    try {
      const c = await API.checkAgentMcp(projectId, sel.kind === 'agent' ? sel.agentId : undefined);
      if (seq !== mcpSeq) return; // 已有更新的选择，丢弃过期结果
      mcpHintEl.innerHTML = '';
      if (c.hasMcp) {
        mcpHintEl.append(h('span', { style: 'color:var(--green)' }, '✓ ' + c.detail));
      } else {
        mcpHintEl.append(h('span', { style: 'color:var(--amber)' }, '⚠ ' + c.detail));
        if (c.canAutoSetup) {
          mcpHintEl.append(h('button', {
            class: 'btn sm', style: 'margin-left:8px;vertical-align:middle',
            onclick: () => openMcpSetupModal(c),
          }, uiText('一键配置')));
        }
      }
    } catch (e) {
      if (seq !== mcpSeq) return;
      mcpHintEl.innerHTML = '';
      mcpHintEl.append(h('span', null, uiText("Codeup 能力校验失败：{0}（不阻塞下发）", e.message)));
    }
  }
  /* 模式相关控件：团队模式隐藏执行超时与 MCP 校验，展示入队语义说明；单兵模式维持现状 */
  const timeoutField = field({ label: [icon('hd-schedule', 16), uiText('执行超时')], control: timeoutSel, hint: uiText('后台执行，HTTP 会立即返回；超时后任务标记失败') });
  const teamHintEl = h('div', { class: 'hint', style: 'display:none;margin-top:6px;line-height:1.9' });
  const agentHintEl = h('div', { class: 'hint' }, uiText('下发会自动把需求状态置为「研发中」，并把 Agent 回复与耗时写入操作记录。'));

  function applyDispatchMode() {
    const team = isTeamTarget();
    timeoutField.style.display = team ? 'none' : '';
    mcpHintEl.style.display = team ? 'none' : '';
    teamHintEl.style.display = team ? '' : 'none';
    agentHintEl.style.display = team ? 'none' : '';
    if (team) {
      // 团队名取当前选中/预判命中的目标团队（REQ-2026-1545：不再恒首团队）
      const t = targetTeam();
      const tName = (t && t.teamName) || '';
      teamHintEl.innerHTML = '';
      teamHintEl.append(
        h('div', null, uiText("将创建 Agent 团队任务{0}，经需求队列按依赖关系派发：", (tName ? uiText("（团队「{0}」）", tName) : ''))),
        h('div', null, uiText('· 不依赖未完成的前序需求 → 立即转发（可与其它需求并行），需求置为「已发送」，详情页实时展示团队任务进度；')),
        h('div', null, uiText('· 依赖未完成的前序需求 → 先入队等待，所依赖的需求全部完成后自动转发（每 30s 推进队列）。')),
        h('div', { class: 'dim' }, uiText('团队任务无执行超时概念，Codeup MCP 前置校验不适用。')));
    } else {
      refreshMcpCheck();
    }
  }

  /** 一键配置确认弹窗：明示凭证去向与重新部署影响，确认后才执行 */
  function openMcpSetupModal(check) {
    const mm = modal({
      title: uiText('一键配置 · 云效 MCP'), width: 520,
      body: [
        h('div', { style: 'font-size:13px;color:var(--ink2);line-height:1.8' },
          h('div', null, uiText('将执行以下动作：')),
          h('ol', { style: 'margin:6px 0 0 18px;padding:0' },
            h('li', null, check.workspaceMcp
              ? uiText("复用工作空间云效 MCP 服务「{0}」（如 PAT 已变化会刷新其认证）", check.workspaceMcp.name)
              : uiText('在工作空间创建 MCP 服务「yunxiao-devops」（云效官方托管地址，仅暴露代码管理工具集）')),
            h('li', null, uiText('把当前全局云效 PAT 写入该 MCP 服务的认证配置（存于 AgentCore 平台侧，不进任务 prompt）')),
            h('li', null, uiText("将该 MCP 挂载到 Agent「{0}」并触发重新部署", check.agentName))),
          h('div', { class: 'hint', style: 'margin-top:10px;color:var(--amber)' },
            uiText('⚠ 重新部署会中断该 Agent 正在执行的任务；全程可能耗时 1~3 分钟，期间请勿关闭页面。'))),
      ],
      footer: [
        h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
        h('button', { class: 'btn primary', onclick: async ev => {
          const btn = ev.currentTarget;
          btn.disabled = true; btn.innerHTML = ''; btn.append(spinner(), uiText(' 配置中…'));
          try {
            const r = await API.setupAgentMcp(projectId, check.agentId);
            mm.close();
            toast(uiText("云效 MCP 配置完成：{0}", r.detail), 'green');
            refreshMcpCheck();
          } catch (e) {
            toast(uiText("配置失败：{0}", e.message), 'red');
            btn.disabled = false; btn.innerHTML = ''; btn.append(uiText('确认配置'));
          }
        } }, uiText('确认配置')),
      ],
    });
  }

  /* ---- 团队分组面板（设计 §3.2，替代平铺下拉；复用 pick-list/pick-item 既有样式，无新文件/新依赖） ---- */
  openDispatchReq._seq = (openDispatchReq._seq || 0) + 1;
  const radioGroupName = 'dispatch-target-' + openDispatchReq._seq;
  const targetRows = []; // { el, radio }：选中态外观同步
  const targetPanel = h('div', {
    class: 'pick-list', role: 'radiogroup', 'aria-label': uiText('目标智能体'),
    style: 'max-height:300px;gap:5px',
  });
  function syncTargetRows() {
    targetRows.forEach(({ el, radio }) => {
      el.style.background = radio.checked ? 'var(--selected-bg)' : '';
    });
  }
  function makeTargetRow(rowSel, labelNodes, checked, badgeEl, indent) {
    const radio = h('input', { type: 'radio', name: radioGroupName, checked: checked ? '' : null });
    const el = h('label', {
      class: 'pick-item',
      style: 'padding:4px 6px;border-radius:6px' + (indent ? ';margin-left:14px' : ''),
    }, radio, h('span', { style: 'flex:1;min-width:0;word-break:break-all' }, ...labelNodes), badgeEl || null);
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      sel = rowSel;
      syncTargetRows();
      applyDispatchMode();
    });
    // 键盘导航可见焦点态：复用全局焦点 ring 令牌（仅 :focus-visible，鼠标点击不显示）
    radio.addEventListener('focus', () => { if (radio.matches(':focus-visible')) el.style.boxShadow = 'var(--ring)'; });
    radio.addEventListener('blur', () => { el.style.boxShadow = ''; });
    targetRows.push({ el, radio });
    return el;
  }
  function panelSectionHead(text, first) {
    return h('div', { style: 'font-size:11.5px;font-weight:600;color:var(--ink-3);margin:' + (first ? '2px' : '8px') + ' 0 0' }, text);
  }
  // 初始态（团队信息加载中）：仅一条自动选择行，与原下拉初始项语义一致
  targetPanel.append(makeTargetRow({ kind: 'auto' }, [uiText('自动选择')], true));

  // 团队信息就绪后构建分组面板（REQ-2026-1495 空集降级逐字保留）：
  // 分区 A = 全部团队 TL 整组选择（团队执行，整体置顶于普通成员之前）；分区 B = 普通成员按团队分组（单兵可选，不重复 TL）
  teamsReady.then(() => {
    // 绑定口径收窄：指向非团队成员的绑定视同无绑定，与后端 resolveAgent 的预判一致
    if (boundAgentId && !isTeamMember(boundAgentId)) boundAgentId = null;
    targetPanel.innerHTML = '';
    targetRows.length = 0;
    sel = { kind: 'auto' };
    if (!importedTeams) {
      // 未导入团队/加载失败：空集降级，不列任何工作空间智能体；禁用下发并给「Agent 团队」导入引导
      const radio = h('input', { type: 'radio', name: radioGroupName, checked: '', disabled: '' });
      targetPanel.append(h('label', { class: 'pick-item', style: 'padding:4px 6px;opacity:.65;cursor:not-allowed' },
        radio, teamLoadError ? uiText('自动选择（团队加载失败）') : uiText('自动选择（需先导入团队）')));
      hintEl.textContent = teamLoadError
        ? uiText("团队列表加载失败：{0}。请刷新重试，或到「Agent 团队」检查。", teamLoadError.message)
        : uiText('本产线尚未导入 Agent 团队，请先到「Agent 团队」导入团队后再下发。');
      timeoutField.style.display = 'none';
      teamHintEl.style.display = 'none';
      agentHintEl.style.display = 'none';
      mcpHintEl.innerHTML = '';
      mcpHintEl.style.display = 'none';
      dispatchBtn.disabled = true;
      if (projectId) {
        const footerEl = m.overlay.querySelector('.modal-f');
        if (footerEl) footerEl.append(h('button', {
          class: 'btn primary',
          onclick: () => { closeAllModals(); navigate('/projects/' + projectId + '/agentcore'); },
        }, icon('core', 14), uiText('去导入')));
      }
      return;
    }
    // 自动选择 label（设计 §3.4：项目绑定优先语义保留）
    const boundTeam = leaderTeamOf(boundAgentId);
    const autoLabel = boundTeam ? uiText('自动选择（项目绑定 TL · 团队执行）')
      : boundAgentId ? uiText('自动选择（项目绑定 · 单兵执行）')
        : (teams[0] && teams[0].leader) ? uiText('自动选择（默认团队 TL · 团队执行）')
          : uiText('自动选择（项目绑定 / 团队内唯一可调用）');
    targetPanel.append(makeTargetRow({ kind: 'auto' }, [autoLabel], true));
    // 分区 A：组头整组选择 = 该团队 TL·团队执行（下发只传 teamId，后端取该团队 TL）；无 LEADER 的团队不渲染
    const leaderTeams = teams.filter(t => t.leader);
    if (leaderTeams.length) {
      targetPanel.append(panelSectionHead(uiText('团队执行（整组选择）'), true));
      leaderTeams.forEach(t => {
        const row = makeTargetRow({ kind: 'team', teamId: t.teamId }, [
          h('span', { style: 'color:var(--ink);font-weight:550' }, t.teamName || t.teamId),
          h('span', { style: 'color:var(--ink-2)' }, ' · ' + (t.leader.name || t.leader.agentId)),
          // REQ-2026-1563（D4）：ws 非空时第三节点行内脱敏标识（dim mono，与成员行 agentId 后缀同款），
          // 跨 ws 同名团队可区分；无 ws 回落现状纯团队名 + TL 名
          t.workspaceId ? h('span', { class: 'mono', style: 'color:var(--ink-3)' }, ' · ' + maskWsId(t.workspaceId)) : null,
        ], false, badge(uiText('团队执行'), 'purple'));
        // REQ-2026-1563（D4）：title 追加完整 ws（既有整组选择说明前缀逐字保留）
        row.title = uiText("整组选择：由该团队 TL {0} 团队执行{1}", t.leader.agentId, (t.workspaceId ? ' · ' + t.workspaceId : ''));
        targetPanel.append(row);
      });
    }
    // 分区 B：普通成员按团队分组（团队按 id 序、组内按成员数组序），单兵可选；多团队同 agentId 各带所属团队上下文
    const workerTeams = teams.filter(t => t.workers.length);
    if (workerTeams.length) {
      targetPanel.append(panelSectionHead(uiText('单兵执行（选择团队成员）'), !leaderTeams.length));
      workerTeams.forEach(t => {
        // REQ-2026-1563（D4）：组头文本追加行内脱敏 ws 标识，title 挂「团队名 · 完整 ws」；无 ws 回落现状纯团队名
        targetPanel.append(h('div', {
          style: 'font-size:12px;font-weight:550;color:var(--ink-2);margin:4px 0 0',
          title: t.workspaceId ? (t.teamName || t.teamId) + ' · ' + t.workspaceId : null,
        }, (t.teamName || t.teamId) + (t.workspaceId ? ' · ' + maskWsId(t.workspaceId) : '')));
        t.workers.forEach(w => {
          targetPanel.append(makeTargetRow({ kind: 'agent', agentId: w.agentId }, [
            h('span', { style: 'color:var(--ink)' }, w.name || w.agentId),
            h('span', { class: 'mono', style: 'color:var(--ink-3);font-size:12px' }, ' · ' + w.agentId),
          ], false, null, true));
        });
      });
    }
    // 计数口径（设计 §3.6）：M = 各团队成员数之和（同 agentId 跨团队按条目分别计，与面板行数一致）
    const totalMembers = teams.reduce((n, t) => n + (t.leader ? 1 : 0) + t.workers.length, 0);
    hintEl.textContent = uiText("本产线已导入 {0} 个 Agent 团队，共 {1} 名成员智能体可选（含团队 TL）。", importedTeams, totalMembers);
    syncTargetRows();
    applyDispatchMode();
  });

  // 主按钮提取为具名引用：未导入团队/加载失败的空态需禁用下发（REQ-2026-1495）
  const dispatchBtn = h('button', { class: 'btn primary', onclick: async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = uiText('下发中…');
    try {
      // 设计 §3.6：整组选择只传 teamId（后端取该团队 TL，团队模式不传 timeoutMs）；
      // 普通成员传 agentId + timeoutMs（单兵现状保留）；auto 不传 agentId/teamId，由后端 resolveAgent 权威解析
      // 请求体组装收敛为纯函数 dispatchSelectionBody（auto/team/agent 请求体与改前逐字节一致）
      const body = dispatchSelectionBody(sel, inst, Number(timeoutSel.value));
      // REQ-2026-1603（契约①，设计 §2.2.1）：executionMode/scope/authorization 三键退役不再提交——
      // 轮次声明缺省 implement/双不授予由后端 resolveRoundForDispatch 缺省承载（语义不变）；
      // 请求体恢复 1569 之前形态（旧键被后端 zod 剥离静默忽略，成文兼容口径）
      const r = await API.dispatchRequirement(req.localId, body);
      m.close();
      // 权威分流以响应 mode 为准（team 三形态：立即转发 / 排队 / 转发失败走 entry.error）
      if (r.mode === 'team') {
        const e = r.entry || {};
        // REQ-2026-1589（设计 §3.2）：status-first 分流；位次子句仅 pending 且 pendingRank 有效时渲染，缺失省略（不再回落 '?'）
        const rankClause = (e.status === 'pending' && e.pendingRank) ? uiText("（第 {0} 位）", e.pendingRank) : '';
        if (e.status === 'sent' || r.forwarded) {
          // 派发窗口（sent 但任务号未回写）省略任务号子句
          toast(r.taskId ? uiText("已创建团队任务（taskId={0}），需求已置「已发送」", r.taskId) : uiText('已发送至团队 TL，需求已置「已发送」'), 'green');
          render();
        } else if (e.status === 'failed') {
          toast(uiText("已入队，但创建团队任务失败：{0}", (e.error || uiText('未知错误'))), 'red');
          render();
          queueErrorDialog(projectId, e.error || uiText('未知错误'));
        } else {
          toast(uiText("已加入需求队列{0}，依赖满足后自动发送给团队", rankClause), 'green');
          render();
        }
      } else {
        toast(uiText("已下发：任务 #{0}（后台执行中）", r.taskId), 'cyan');
        render();
      }
    } catch (e) {
      btn.disabled = false;
      btn.textContent = uiText('下发执行');
      btn.prepend(icon('hd-dispatch', 16));
      // E1（未导入团队）与 sendReqToAgent 同一处理范式：弹导入引导而非仅 toast（REQ-2026-1495）
      if (/请先配置 Agent 团队/.test(e.message)) { noAgentTeamDialog(projectId); return; }
      toast(uiText("下发失败：{0}", e.message), 'red');
    }
  } }, icon('hd-dispatch', 16), uiText('下发执行'));

  // REQ-2026-1603（契约①，设计 §2.2.1）：下发弹窗执行模式切换区（含 multi 只读徽标分支与范围/授权子区）
  // 整体移除——下发不再预选/切换单多轮，弹窗 DOM 恢复 1569 之前形态（目标智能体面板/超时/MCP 校验逐字保留）；
  // 已完成需求的后续修改经详情页「继续修改」入口发起（openContinueModifyReq）

  const m = modal({
    title: uiText("下发执行 · {0}", req.id), width: 560,
    body: [
      h('div', { style: 'font-size:13px;color:var(--ink2);line-height:1.7;margin-bottom:12px' },
        h('div', null, h('span', { class: 'dim' }, uiText('需求：')), req.title),
        h('div', null, h('span', { class: 'dim' }, uiText('验收：')), req.accept || uiText('（未填写）'))),
      // 用 div 而非 label 包裹面板：避免外层 label 关联首个 radio，点提示文字误改选择
      h('div', { class: 'f' },
        h('span', { class: 'fl' }, uiText('目标智能体')),
        targetPanel,
        h('span', { class: 'hint' }, hintEl)),
      mcpHintEl,
      teamHintEl,
      timeoutField,
      agentHintEl,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      dispatchBtn,
    ],
  });
}

function targetLabel(t) {
  return (t.type === 'k8s' ? 'K8s · ' : t.type === 'codearts' ? 'CodeArts · ' : 'ECS · ') + t.name;
}
