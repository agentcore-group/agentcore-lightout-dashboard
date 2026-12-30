/* ============================================================
   视图：Agent 团队导入（M7：地域 → 工作空间 → 团队 → 成员 → 密码验证 → 归属项目）
   ============================================================ */

window.Views = window.Views || {};

/* Agent 资源规格词表（REQ-2026-1571 设计 §2.2）：与 AgentCore CreateManagedAgent runtime.compute.computeClass
 * 枚举一一对应。 */
const AT_SPEC_OPTIONS = [
  { value: 'INTERACTIVE', label: uiText('1核2G（交互规格）') },
  { value: 'STANDARD',    label: uiText('2核4G（标准规格）') },
  { value: 'HEAVY',       label: uiText('4核8G（高配规格）') },
];
const AT_SPEC_LABEL = Object.fromEntries(AT_SPEC_OPTIONS.map(o => [o.value, o.label]));


function teamMemberIdentity(member, human) {
  const role = member.teamRole || (human ? 'ADMIN' : 'WORKER');
  const label = { LEADER: uiText('负责人'), ADMIN: uiText('管理员'), WORKER: uiText('成员') }[role] || role;
  return h('div', { class: 'team-member' },
    AgentAvatar({ kind: human ? 'human' : 'agent', name: member.name, agentId: member.agentId, role: member.role, size: 30 }),
    h('div', null, h('strong', { class: 'cell-main' }, member.name),
      h('small', { title: role }, human ? uiText("用户 · {0}", label) : label)));
}

/* ---------- 岗位角色徽标（开发/测试/架构…，自动打标 + 手动修改，REQ-2026-1041） ---------- */
function postRoleTag(role) {
  return badge(HDLocale.label(role), 'green');
}

/* 岗位角色徽标（团队卡片成员行）：
   - canManage（admin/项目管理者）时可点击打开编辑浮层；空角色显示灰色「未识别」徽标（修复漏打无入口）
   - roleSource='manual' 加「手动」角标与 title 标注（重导入保留手工值，便于识别）
   - 非管理者保持纯展示（空角色不显示徽标，与既有行为一致） */
function agentPostRoleBadge(a, t, projectId, ctx) {
  const manual = a.roleSource === 'manual';
  if (!ctx.canManage) {
    if (!a.role) return null;
    const b = postRoleTag(a.role);
    if (manual) b.title = uiText('手动修改（重新导入时保留）');
    return b;
  }
  const label = HDLocale.label(a.role) || uiText('未识别');
  const b = badge(label, a.role ? 'green' : 'gray');
  b.title = uiText("{0}点击修改岗位角色", (manual ? uiText('手动修改（重新导入时保留）· ') : ''));
  b.style.cursor = 'pointer';
  // 键盘可达：徽标作为按钮语义，Enter/空格 打开编辑（焦点态由全局 :focus-visible 提供）
  b.setAttribute('role', 'button');
  b.setAttribute('tabindex', '0');
  b.setAttribute('aria-label', uiText("修改 {0} 的岗位角色（当前：{1}）", a.name, label));
  const open = () => openAgentRoleEditor(a, t, projectId, ctx);
  b.addEventListener('click', open);
  b.addEventListener('keydown', e => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
  });
  if (manual) b.append(h('span', { style: 'font-size:10px;opacity:.75' }, uiText('手动')));
  b.append(icon('hd-chevron', 16)); // 下拉 affordance：提示可点击编辑（I134 统一 hd-chevron）
  return b;
}

/* ---------- 岗位角色编辑浮层（REQ-2026-1041 设计契约 §5） ----------
   预置下拉（选项 = 列表响应 roleOptions，前端不硬编码清单）+ 自定义短文本（trim 后 1–16 字符，
   与后端 zod 校验同口径即时提示）+「保存」「取消」；manual 成员额外提供「恢复自动打标」（DELETE）。
   保存/恢复成功后用响应 team 经 ctx.onTeamChanged 就地更新本地快照并重渲染卡片（徽标即时更新）。 */
function openAgentRoleEditor(a, t, projectId, ctx) {
  const presets = ctx.roleOptions || [];
  const CUSTOM = '__custom__';                       // 下拉哨兵值：切换到自定义输入
  const hasPreset = !!a.role && presets.indexOf(a.role) !== -1;
  const isCustom = !!a.role && !hasPreset;           // 既有手工/自动值不在预置清单 → 自定义回显
  // LEADER 成员默认推荐「领队」（不推进需求阶段，设计 §4.4）
  const leaderDefault = a.teamRole === 'LEADER' && presets.indexOf('领队') !== -1 ? '领队' : '';
  const initial = hasPreset ? a.role : (isCustom ? CUSTOM : leaderDefault);

  // 与后端 zod 校验同口径：trim → 非空 → ≤16 字符 → 无控制字符/换行
  function roleError(v) {
    if (!v) return uiText('角色不能为空');
    if (v.length > 16) return uiText('角色长度不能超过 16 个字符');
    if (/[\u0000-\u001f\u007f]/.test(v)) return uiText('角色不能包含换行或控制字符');
    return '';
  }
  const currentValue = () => (sel.value === CUSTOM ? customInput.value : sel.value).trim();

  const customInput = input({ type: 'text', placeholder: uiText('输入自定义角色（1–16 个字符）'), value: isCustom ? a.role : '' });
  customInput.setAttribute('maxlength', '16');
  customInput.setAttribute('aria-label', uiText('自定义岗位角色'));
  customInput.setAttribute('name', 'custom-post-role');
  customInput.setAttribute('autocomplete', 'off');
  const customHint = h('span', { class: 'hint', style: 'display:block;margin-top:5px', 'aria-live': 'polite' }, '');
  const customWrap = h('div', { style: 'display:none;margin-top:10px' },
    field({ label: uiText('自定义角色'), required: true, control: customInput }),
    customHint);

  const sel = select({
    options: [{ value: '', label: uiText('选择预置角色…') }]
      .concat(presets.map(r => ({ value: r, label: HDLocale.label(r) })))
      .concat([{ value: CUSTOM, label: uiText('自定义角色…') }]),
    value: initial,
    onChange: () => refreshState(),
  });
  customInput.addEventListener('input', () => refreshState());

  const saveBtn = h('button', { class: 'btn primary', onclick: e => doSave(e.currentTarget) }, icon('check', 14), uiText('保存'));

  // 即时校验：空/超长/控制字符即时提示，非法时禁用保存
  function refreshState() {
    const custom = sel.value === CUSTOM;
    customWrap.style.display = custom ? '' : 'none';
    const v = currentValue();
    const err = roleError(v);
    saveBtn.disabled = !!err;
    if (custom) {
      customHint.textContent = err || (uiText("已输入 {0}/16 个字符", v.length));
      customHint.style.color = err ? 'var(--red)' : '';
    }
  }

  function doSave(btn) {
    const v = currentValue();
    const err = roleError(v);
    if (err) { toast(err, 'amber'); return; }
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    btn.append(spinner(), uiText(' 保存中…'));
    API.setProjectAgentRole(projectId, t.teamId, a.agentId, v)
      .then(r => {
        toast(uiText("已将「{0}」的岗位角色改为「{1}」", a.name, v), 'green');
        m.close();
        ctx.onTeamChanged(r.team); // 用响应 team 就地刷新卡片，徽标即时更新
      })
      .catch(e => { toast(uiText("保存失败：{0}", e.message), 'red'); btn.disabled = false; btn.innerHTML = original; });
  }

  // 恢复自动打标：仅 manual 成员可见（设计 §5.2）；服务端立即重新分析并落库
  const restoreBtn = h('button', { class: 'btn ghost', onclick: e => doRestore(e.currentTarget) }, icon('refresh', 14), uiText('恢复自动打标'));
  function doRestore(btn) {
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    btn.append(spinner(), uiText(' 恢复中…'));
    API.restoreProjectAgentAutoRole(projectId, t.teamId, a.agentId)
      .then(r => {
        const na = ((r.team.members && r.team.members.agents) || []).find(x => x.agentId === a.agentId);
        toast(uiText("已恢复「{0}」的自动打标：{1}", a.name, (na && na.role ? '「' + na.role + '」' : uiText('「未识别」'))), 'green');
        m.close();
        ctx.onTeamChanged(r.team);
      })
      .catch(e => { toast(uiText("恢复失败：{0}", e.message), 'red'); btn.disabled = false; btn.innerHTML = original; });
  }

  const m = modal({
    title: uiText("修改岗位角色 · {0}", a.name), width: 480,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:12px' },
        uiText('重新导入团队时会保留你的选择。需要重新识别时，点“恢复自动打标”。')),
      a.teamRole === 'LEADER' && h('div', { class: 'hint', style: 'margin-bottom:12px;color:var(--cyan)' },
        uiText('团队负责人可选“领队”。该岗位处理任务时不改变需求阶段。')),
      field({ label: uiText('岗位'), control: sel }),
      customWrap,
      a.roleSource === 'manual' && h('div', { style: 'margin-top:14px;padding-top:12px;border-top:1px solid var(--line)' },
        h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
          restoreBtn,
          h('span', { class: 'hint', style: 'font-size:11.5px' }, uiText('当前为手动修改；恢复后立即按「名称 + 提示词」规则重新分析')))),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      saveBtn,
    ],
  });
  refreshState();
  setTimeout(() => sel.focus(), 60);
}

/* ---------- 成员配置详情抽屉（REQ-2026-1544，契约唯一来源：
   docs/design/2026-12-16-req-2026-1544-agent-config-detail.md §3/§4；
   REQ-2026-1726 additive 编辑态：docs/design/2026-12-25-req-2026-1726-agent-prompt-edit.md §3/§4） ----------
   三区：系统提示词（全文只读/可滚动/可复制；manager 且 canEdit 时「编辑」切换 textarea 写回，
   custom 禁用编辑并展示后端同款中文说明）· 已配 Skill（名称+版本引用，state 四态降级）·
   已配 MCP（managed/external=tools 中 MCP 项；custom=DSH_CONFIG_JSON.mcp_servers 名称+URL）。
   按需实时拉取：打开抽屉才请求（每次打开都重新拉取，不做前端缓存、不写 DB/members 快照）；
   抽屉内 Loading → 成功渲染三区 / 失败 ErrorState 可重试；不阻断团队列表与「立即同步」。
   Skill/MCP 两区保持只读（1544 契约不回退）；编辑态仅提示词区子树切换，头部 kv/注脚不动。 */
const AGENT_CONFIG_KIND_LABEL = { managed: uiText('托管'), external: uiText('外部'), custom: uiText('自定义') };

/* Skill 版本引用显示（设计 §4.5，依官方元数据语义，不臆造）：
   1. versionSelector 非空 → name@{value}；2. 仅旧版 version 非空 → name@{version}；
   3. STATIC → 仅 name（官方：STATIC 不提供选择器）；4. REFERENCE 且两者皆缺 → name@latest
   （官方元数据明示「省略时为 LABEL/latest」，属平台 documented 缺省语义而非造数） */
function skillVersionLabel(s) {
  if (s.versionSelector && s.versionSelector.value) return s.name + '@' + s.versionSelector.value;
  if (s.version) return s.name + '@' + s.version;
  if (s.sourceType === 'STATIC') return s.name;
  return s.name + '@latest';
}

/* 三区小节标题行：标题 + 可选右侧操作（如「复制」按钮） */
function configSectionHead(title, action) {
  return h('div', { style: 'display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px' },
    h('h3', { style: 'font-size:13.5px;margin:0;color:var(--ink)' }, title),
    action || null);
}

/* 小节容器：与上一区以分隔线区隔（沿用既有 --line token） */
function configSection(head, content) {
  return h('div', { style: 'padding-top:14px;border-top:1px solid var(--line)' }, head, content);
}

function openAgentConfigDrawer(projectId, t, a, canManage) {
  // REQ-2026-1726 additive 第四参：manager 门禁（与岗位角色编辑同档 ctx.canManage）；
  // 缺省 false —— 旧调用（不传）语义不变，只读体验与现状逐字一致，后端 403 为权威门禁
  canManage = !!canManage;
  const body = h('div', { class: 'stack', style: 'gap:14px' });
  let drawer = null;
  let seq = 0; // 竞态保护：重试/关闭后旧响应不落渲染

  /* REQ-2026-1726 编辑态闭包状态（仅抽屉生命周期内存在，关闭即弃，不做跨抽屉草稿持久化）：
     snapshot/baselineHash = 最近一次 GET config 全文与写回基线（instructionHash，单一事实源）；
     editing/draftEl/conflictBox/editBtns/editRefresh = 提示词区编辑态；saving = PUT 在途防重入；
     pendingVersionHint = 保存成功重读后 latestVersionStatus 非 succeeded 时提示「已提交，平台生效中」 */
  let snapshot = null;
  let baselineHash = '';
  let editing = false;
  let draftEl = null;
  let conflictBox = null;
  let editBtns = null;
  let editRefresh = null;
  let saving = false;
  let pendingVersionHint = false;
  let promptActions = null; // 提示词区标题行右侧操作容器（只读/编辑态切换仅换子树）
  let promptBox = null;     // 提示词区内容容器（同上；头部 kv/Skill/MCP/注脚不动）

  // 提示词上限（与后端 zod max 同档，设计 §4.1；字数 = UTF-16 码元，与 el.value.length 同口径）
  const PROMPT_MAX = 20000;
  // custom 拒写文案（与后端 replaceAgentInstruction 的 AdapterError 逐字一致，设计 §4.6，防文案漂移）
  const CUSTOM_NO_EDIT_HINT = uiText('custom agent 的提示词在镜像环境变量（DSH_CONFIG_JSON），暂不支持自动替换，请手工配置');
  // 只读全文块样式（只读 pre 与 409 冲突比对 pre 同口径）
  const PROMPT_PRE_STYLE = 'white-space:pre-wrap;word-break:break-word;max-height:320px;overflow:auto;margin:0;'
    + 'background:var(--subtle);border:1px solid var(--border);border-radius:10px;'
    + 'padding:12px 14px;font-size:12px;line-height:1.7;color:var(--ink-2)';

  /* REQ-2026-1770（E01）第四区：执行配置快照（只读）——数据来自执行开始时留存的快照表，非实时配置；
     独立加载/错误/重试（snapSeq 竞态保护），不阻塞三区实时配置；失败/空集绝不回退当前配置（AC6）；
     打开即拉取（与三区实时读取同款按需范式，不做跨抽屉缓存）；仅渲染含本成员的快照（agentId 过滤由后端执行） */
  let snapSeq = 0;
  const snapBox = h('div', null);
  const snapshotSection = configSection(configSectionHead(uiText('执行配置快照（只读）')), snapBox);

  function loadSnapshots() {
    const my = ++snapSeq;
    snapBox.replaceChildren(Loading(uiText('正在读取执行配置快照…')));
    API.agentTeamConfigSnapshots(projectId, t.teamId, a.agentId, undefined, t.teamName)
      .then(r => {
        if (my !== snapSeq || !drawer || !drawer.overlay.isConnected) return;
        renderSnapshots(Array.isArray(r.snapshots) ? r.snapshots : []);
      })
      .catch(e => {
        if (my !== snapSeq || !drawer || !drawer.overlay.isConnected) return;
        snapBox.replaceChildren(ErrorState({ title: uiText('配置快照读取失败'), detail: e.message, onRetry: () => loadSnapshots() }));
      });
  }

  function renderSnapshots(list) {
    if (!list.length) {
      snapBox.replaceChildren(h('span', { class: 'dim' }, uiText('（该成员暂无执行配置快照记录）')));
      return;
    }
    snapBox.replaceChildren(
      h('div', { style: 'display:flex;flex-direction:column;gap:10px' },
        ...list.map(s => configSnapshotCard(s, { focusAgentId: a.agentId, showRequirement: true }))),
      h('div', { class: 'hint', style: 'font-size:11.5px;margin-top:8px' },
        uiText('快照为执行开始时点的留存记录（只读），不随当前配置变化；缺失字段显示「未知」，不回退实时配置。')));
  }

  /* 打开即拉取（设计 §3.3）：Loading → 成功三区 / 失败 ErrorState（detail 原样展示后端中文文案，
     422 凭证/平台错误、404 归属错误均可读）；重试重新走完整拉取（重新 loading）。
     REQ-2026-1726 additive keepEdit：409 后自动重读专用——不重渲整抽屉，仅刷新基线哈希与
     冲突提示区（远端最新全文），保留编辑态与草稿（设计 §3.2 步骤 4） */
  function load(keepEdit) {
    const my = ++seq;
    if (!keepEdit) body.replaceChildren(Loading(uiText('正在从 AgentCore 读取配置…')));
    API.agentTeamAgentConfig(projectId, t.teamId, a.agentId)
      .then(r => {
        if (my !== seq || !drawer || !drawer.overlay.isConnected) return;
        if (keepEdit && editing && draftEl) {
          snapshot = r.config;
          baselineHash = String(r.config.instructionHash || '');
          renderConflictHint();
          return;
        }
        renderConfig(r.config);
      })
      .catch(e => {
        if (my !== seq || !drawer || !drawer.overlay.isConnected) return;
        if (keepEdit && editing) { toast(uiText("重新加载失败：{0}", e.message), 'red'); return; }
        body.replaceChildren(ErrorState({ title: uiText('配置读取失败'), detail: e.message, onRetry: () => load() }));
      });
  }

  function renderConfig(c) {
    // 最近一次 GET config 快照 = 只读还原与写回基线的单一事实源（REQ-2026-1726 设计 §3.2）；
    // 整抽屉重渲染即退出编辑态（保存成功重读 / 打开 / 重试路径）
    snapshot = c;
    baselineHash = String(c.instructionHash || '');
    editing = false; draftEl = null; conflictBox = null; editBtns = null; editRefresh = null;
    const st = c.status ? normalizeAgentStatus(c.status) : null;
    const skills = c.skills || { state: 'not_returned', items: [] };
    const mcp = c.mcp || { state: 'empty', tools: [], customServers: [] };

    /* 头部 kv（复刻总览页成员抽屉 dl.kv 形态，仅参考不增强总览抽屉） */
    const headKv = h('dl', { class: 'kv' },
      h('dt', null, 'Agent ID'), h('dd', null, copyChip(c.agentId)),
      h('dt', null, uiText('类型')), h('dd', null, badge(AGENT_CONFIG_KIND_LABEL[c.kind] || c.kind, c.kind === 'custom' ? 'amber' : 'cyan')),
      h('dt', null, uiText('运行状态')), h('dd', null, st
        ? h('span', { style: 'display:inline-flex;align-items:center;gap:7px' },
            dot(INST_STATUS[st].dot.split(' ')[0], INST_STATUS[st].dot.includes('pulse')),
            INST_STATUS[st].label)
        : '—'),
      h('dt', null, uiText('所属团队')), h('dd', null, t.teamName),
      h('dt', null, uiText('岗位角色')), h('dd', null, HDLocale.label(a.role) || '—'),
      h('dt', null, uiText('规格')), h('dd', null, c.computeClass
        ? (AT_SPEC_LABEL[c.computeClass] || c.computeClass)
        : h('span', { title: uiText('平台未返回规格字段') }, '—')));

    /* 区一：系统提示词——全文只读、可滚动、可复制；空态「—」+ hint（不造数）。
       custom 的 instruction 已由 BFF 按 DSH_CONFIG_JSON.system_prompt 口径解析返回。
       REQ-2026-1726：内容/操作收进 promptBox/promptActions 容器，只读↔编辑态仅切换该区子树 */
    promptActions = h('span', { style: 'display:inline-flex;align-items:center;gap:6px' });
    promptBox = h('div', null);
    const promptSection = configSection(configSectionHead(uiText('系统提示词'), promptActions), promptBox);
    renderPromptReadonly();
    /* 保存成功重读后：latestVersionStatus 非 succeeded → 提示词区上方 hint + toast
       「已提交，平台生效中」（PATCH 触发异步重新部署，配置面读回即时、运行时滚动生效滞后，
       口径与 updateManagedAgentModel 注释一致；平台未返回状态时不提示，不造数） */
    if (pendingVersionHint) {
      pendingVersionHint = false;
      if (c.latestVersionStatus && c.latestVersionStatus !== 'succeeded') {
        promptBox.prepend(h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
          uiText("已提交，平台生效中（版本状态：{0}）", c.latestVersionStatus)));
        toast(uiText('已提交，平台生效中'), 'amber');
      }
    }

    /* 区二：已配 Skill——state 四态（设计 §4.5）：ok 逐项 name@版本引用 + sourceType 徽标；
       empty「未配置 Skill」；not_returned「平台未返回」；not_applicable custom 降级文案 */
    let skillContent;
    if (skills.state === 'ok' && (skills.items || []).length) {
      skillContent = h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
        ...skills.items.map(s => h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'font-size:12.5px' }, skillVersionLabel(s)),
          s.sourceType === 'REFERENCE' ? badge(uiText('引用'), 'cyan')
            : s.sourceType === 'STATIC' ? badge(uiText('随包'), 'gray') : null)));
    } else if (skills.state === 'empty') {
      skillContent = h('span', { class: 'dim' }, uiText('未配置 Skill'));
    } else if (skills.state === 'not_applicable') {
      skillContent = h('div', { class: 'hint' }, uiText('custom 类型 Agent 的 Skill 随镜像提供，平台接口不返回该字段'));
    } else {
      // not_returned（含未知 state 防御兜底）：明确降级，不造数
      skillContent = h('div', null,
        h('span', { class: 'dim' }, uiText('平台未返回')),
        h('div', { class: 'hint', style: 'margin-top:4px' }, uiText('AgentCore 接口未返回该 Agent 的 Skill 配置字段')));
    }
    const skillSection = configSection(configSectionHead(uiText('已配 Skill')), skillContent);

    /* 区三：已配 MCP（设计 §4.6）——managed/external 列 tools 中 type=MCP 项（名称+类型徽标）；
       custom 列 mcp_servers（名称+URL，URL 点击复制，copyChip 既有能力）；空态「未配置 MCP」 */
    const mcpItems = c.kind === 'custom' ? (mcp.customServers || []) : (mcp.tools || []);
    let mcpContent;
    if (mcp.state === 'ok' && mcpItems.length) {
      mcpContent = h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
        ...mcpItems.map(item => h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'font-size:12.5px' }, item.name),
          c.kind === 'custom' ? copyChip(item.url || '') : badge(item.type || 'MCP', 'purple'))));
    } else {
      mcpContent = h('span', { class: 'dim' }, uiText('未配置 MCP'));
    }
    const mcpSection = configSection(configSectionHead(uiText('已配 MCP')), mcpContent);

    body.replaceChildren(
      headKv,
      promptSection,
      skillSection,
      mcpSection,
      h('div', { class: 'hint', style: 'font-size:11.5px' },
        uiText("数据实时取自 AgentCore · 读取于 {0}（本地时区）", fmtReqTime(c.fetchedAt))),
      // REQ-2026-1770（E01）：第四区追加于实时三区与注脚之后（既有四子树逐字不变）；
      // 重渲染保留快照区节点（snapBox 内容不受实时配置重读影响——历史快照不随当前配置变化）
      snapshotSection);
  }

  /* 只读态渲染（现状保留）：pre.mono 全文 + 「复制」；空态「—」+ hint。
     REQ-2026-1726 additive：manager 且 canEdit=true 时「复制」旁增「编辑」；
     custom（canEdit=false）不渲染编辑入口，区下方 hint 逐字展示后端拒写文案（AC4）；
     旧后端未返回 canEdit 时按不可编辑降级（只读体验与现状一致，安全侧） */
  function renderPromptReadonly() {
    const c = snapshot || {};
    const instruction = String(c.instruction || '');
    const canEditPrompt = canManage && c.canEdit === true;
    const customNoEdit = c.kind === 'custom' || c.canEdit === false;
    promptActions.replaceChildren();
    if (instruction) {
      promptActions.append(h('button', {
        class: 'btn sm ghost', title: uiText('复制系统提示词全文'),
        onclick: () => copyText(instruction).then(ok =>
          toast(ok ? uiText('已复制系统提示词') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')),
      }, icon('hd-copy', 14), uiText('复制')));
    }
    if (canEditPrompt) {
      promptActions.append(h('button', {
        class: 'btn sm ghost', title: uiText('编辑系统提示词（全量替换，写回 AgentCore）'),
        'aria-label': uiText("编辑 {0} 的系统提示词", a.name),
        onclick: enterPromptEdit,
      }, icon('hd-edit', 14), uiText('编辑')));
    }
    promptBox.replaceChildren(instruction
      ? h('pre', {
          class: 'mono', tabindex: '0', 'aria-label': uiText('系统提示词全文（只读）'),
          style: PROMPT_PRE_STYLE,
        }, instruction)
      : h('div', null,
          h('span', { class: 'dim' }, '—'),
          h('div', { class: 'hint', style: 'margin-top:4px' }, uiText('该 Agent 未配置系统提示词'))));
    if (customNoEdit) {
      promptBox.append(h('div', { class: 'hint', style: 'margin-top:6px' }, CUSTOM_NO_EDIT_HINT));
    }
  }

  /* 编辑态（REQ-2026-1726 设计 §3.2）：textarea 预填当前全文（复用创建向导 textarea() 组件，
     mono 等宽与只读 pre 同口径）+ 字数 hint（n/20000，超限红字）+「取消」「更新提示词」；
     仅提示词区子树重渲染，头部 kv/Skill/MCP/注脚不动 */
  function enterPromptEdit() {
    if (editing || !snapshot) return;
    editing = true;
    promptActions.replaceChildren(); // 编辑态收起头部「复制/编辑」，操作移至区底操作行
    const ta = textarea({ rows: 12, placeholder: uiText('系统提示词全文（全量替换，保存后覆盖远端当前内容）') });
    ta.value = String(snapshot.instruction || '');
    ta.classList.add('mono');
    ta.setAttribute('aria-label', uiText('系统提示词全文（可编辑）'));
    ta.style.maxHeight = '320px';
    ta.style.overflow = 'auto';
    ta.style.fontSize = '12px';
    ta.style.lineHeight = '1.7';
    draftEl = ta;
    conflictBox = h('div', null); // 409 冲突提示区（仅基线冲突后渲染内容）
    const countHint = h('div', { class: 'hint', style: 'margin-top:6px' });
    const cancelBtn = h('button', { class: 'btn', type: 'button', onclick: cancelPromptEdit }, uiText('取消'));
    const updateBtn = h('button', { class: 'btn primary', type: 'button', onclick: savePrompt }, uiText('更新提示词'));
    editBtns = { cancel: cancelBtn, update: updateBtn };
    editRefresh = function () {
      const n = ta.value.length;
      const over = n > PROMPT_MAX;
      countHint.textContent = uiText("{0} / {1} 字符{2}", n, PROMPT_MAX, (over ? uiText('（超出上限，无法提交）') : ''));
      countHint.style.color = over ? 'var(--red)' : '';
      // trim 后为空禁用（设计 §3.2）；超限同禁（与后端 zod 400 同口径，前置拦截）
      updateBtn.disabled = saving || !ta.value.trim() || over;
    };
    ta.addEventListener('input', editRefresh);
    promptBox.replaceChildren(
      conflictBox, ta, countHint,
      h('div', { style: 'display:flex;justify-content:flex-end;gap:8px;margin-top:10px' }, cancelBtn, updateBtn));
    editRefresh();
    ta.focus();
  }

  /* 取消编辑：纯本地还原——用最近一次 GET config 快照重渲染提示词区，
     零远程调用（无 PUT/PATCH 发出，AC1）；草稿即弃 */
  function cancelPromptEdit() {
    editing = false; draftEl = null; conflictBox = null; editBtns = null; editRefresh = null;
    renderPromptReadonly();
  }

  /* 409 冲突提示区（设计 §3.2 步骤 4）：中文说明 + <details> 展开远端最新全文（只读 pre.mono）供比对；
     基线已随 load(true) 刷新——再次点击「更新提示词」= 以最新基线显式确认覆盖远端 */
  function renderConflictHint() {
    if (!conflictBox) return;
    const remote = String((snapshot && snapshot.instruction) || '');
    conflictBox.replaceChildren(
      h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
        uiText('远端提示词已变更，基线已刷新为最新内容。请核对后再次点击「更新提示词」确认覆盖，或点「取消」放弃草稿。')),
      h('details', { style: 'margin-bottom:8px' },
        h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--ink-2)' }, uiText('查看远端最新全文')),
        h('pre', {
          class: 'mono', tabindex: '0', 'aria-label': uiText('远端最新系统提示词全文（只读）'),
          style: PROMPT_PRE_STYLE + ';margin-top:6px',
        }, remote || uiText('（远端当前提示词为空）'))));
  }

  /* 保存流程（设计 §3.2）：点击即置灰「更新中…」防重入（AC5）；
     成功 → toast + 重调 GET config 刷新全文/时间戳/基线（AC2）；
     失败 → toast 中文 err.message，保留编辑态与草稿不清空（AC2/AC6）；
     409 → 阻止盲写（后端零写入），自动重读刷新基线 + 冲突提示区，草稿保留（AC5） */
  function savePrompt() {
    if (saving || !draftEl || !editBtns) return;
    const value = draftEl.value;
    if (!value.trim() || value.length > PROMPT_MAX) return; // 与后端 zod 同口径双保险
    saving = true;
    editBtns.update.disabled = true;
    editBtns.update.textContent = uiText('更新中…');
    editBtns.cancel.disabled = true; // 在途禁止取消，避免响应落点与只读态错乱
    const my = seq; // 竞态保护：关闭/重读后落后响应不落渲染
    API.agentTeamAgentPromptUpdate(projectId, t.teamId, a.agentId, { instruction: value, baselineHash })
      .then(r => {
        if (my !== seq || !drawer || !drawer.overlay.isConnected) return;
        saving = false;
        toast(r.changed ? uiText('提示词已更新') : uiText('提示词与远端一致，无需更新'));
        pendingVersionHint = true;
        load(); // 成功后必重读 GET config（复用既有 load()）：全文、「读取于」时间戳与基线哈希刷新
      })
      .catch(e => {
        if (my !== seq || !drawer || !drawer.overlay.isConnected) return;
        saving = false;
        if (editBtns) {
          editBtns.cancel.disabled = false;
          editBtns.update.textContent = uiText('更新提示词');
          if (editRefresh) editRefresh(); // 按当前草稿有效性恢复提交按钮
        }
        if (e.status === 409) {
          toast(e.message, 'amber'); // 后端中文 detail：提示词已被他人或平台修改…请重新加载…
          load(true); // 自动重读刷新基线哈希与冲突提示区，保留编辑态与草稿
        } else {
          toast(e.message, 'red'); // 403/404/422/400/500：中文原因原样展示，不显示成功态
        }
      });
  }

  drawer = Drawer({ title: uiText("配置详情 · {0}", a.name), width: 640, body });
  load();
  loadSnapshots();   // REQ-2026-1770（E01）：快照区与实时三区并行按需拉取（各自竞态保护，互不阻塞）
}

/* ---------- 删除团队 ---------- */
function removeAgentTeam(t, projectId) {
  confirmDlg({
    title: uiText('删除本团队'), danger: true, okText: uiText('确认删除'),
    text: uiText("将从当前产线删除 Agent 团队「{0}」，并解除其下智能体成员在本产线的引用（不影响 AgentCore 平台上的团队与智能体本身）。", t.teamName),
    onOk: () => {
      API.removeProjectAgentTeam(projectId, t.teamId)
        .then(() => {
          toast(uiText("已删除团队「{0}」", t.teamName));
          invalidateCloudCache(); // 团队导入时自动补录的 VPC 已由服务端一并清理
          invalidateTeamListCache(); // REQ-2026-1719（设计 §5.3）：删除写路径成功，团队列表缓存失效
          render();
        })
        .catch(e => toast(uiText("删除失败：{0}", e.message), 'red'));
    },
  });
}

/* ---------- 单个团队 block（REQ-2026-1475：可折叠头行 + 八列成员明细表） ----------
   ctx：{ canManage, canDevelop（REQ-2026-1497 导入 developer 档）, roleOptions, onTeamChanged（REQ-2026-1041）,
         snapMap, epMap（实例同步快照 join，REQ-2026-1475 §4）,
         isCollapsed, setCollapsed（页面级折叠记忆，不持久化，§1.3） }
   头行：折叠箭头 + 团队名 + workspace/region 徽标 +「智能体 N · 人类 N」+ 状态胶囊
        + 验证人/导入时间 + 垃圾桶删除入口；折叠仅保留头行，默认全展开。
   状态口径：每成员先算归一状态 st（同步快照优先、团队快照兜底，normalizeAgentStatus），
   胶囊「X/N 运行中」由同一批 st 聚合 —— 与成员表状态列天然同源一致（§2.2/§4.2）。 */
function agentTeamCard(t, projectId, ctx) {
  const agents = (t.members && t.members.agents) || [];
  const users = (t.members && t.members.users) || [];
  const canManage = ctx.canManage;
  const snapMap = ctx.snapMap;
  const epMap = ctx.epMap || {};

  // 每成员归一状态：实例同步快照命中取实时态，未命中兜底团队快照（可能滞后）
  const memberRows = agents.map(a => {
    const sa = snapMap ? snapMap.get(a.agentId) : null;
    return { a, sa, st: normalizeAgentStatus(sa ? sa.status : a.status) };
  });
  const total = memberRows.length;
  const running = memberRows.filter(r => r.st === 'running').length;
  const nonRunning = memberRows.filter(r => r.st !== 'running');
  const hasError = memberRows.some(r => r.st === 'error');

  // 团队状态胶囊：全运行绿 / 非运行琥珀（含 error 红）/ 零智能体灰（§2.2）
  let pillTone, pillPulse, pillText;
  if (total === 0) { pillTone = 'gray'; pillPulse = false; pillText = uiText('无智能体'); }
  else if (running === total) { pillTone = 'green'; pillPulse = true; pillText = uiText("{0}/{1} 运行中", total, total); }
  else {
    pillTone = hasError ? 'red' : 'amber';
    pillPulse = hasError;
    pillText = uiText("{0}/{1} 运行中 · {2} 非运行", running, total, (total - running));
  }
  const pill = h('span', { class: 'bdg t-' + pillTone },
    dot(pillTone, pillPulse), h('span', null, pillText));
  if (nonRunning.length) {
    pill.title = uiText("非运行成员：{0}", nonRunning.map(r => r.a.name + '（' + INST_STATUS[r.st].label + '）').join(HDLocale.listSeparator));
  }

  // 同一张表内分开团队身份和可编辑岗位，只有智能体能进入配置。
  const rows = memberRows.map(r => ({ kind: 'agent', a: r.a, sa: r.sa, st: r.st }))
    .concat(users.map(u => ({ kind: 'user', u })));
  const memberTable = table({
    cols: [
      { label: uiText('成员') }, { label: uiText('岗位') }, { label: 'Agent ID' },
      { label: uiText('状态') }, { label: uiText('部署目标') }, { label: uiText('操作'), cls: 'member-actions' },
    ],
    rows,
    render: r => {
      if (r.kind === 'user') return [teamMemberIdentity(r.u, true), null, null, null, null, null];
      const { a, sa, st } = r;
      const ep = epMap[a.agentId];
      const status = INST_STATUS[st];
      return [
        teamMemberIdentity(a, false),
        agentPostRoleBadge(a, t, projectId, ctx),
        copyChip(a.agentId),
        h('div', { class: 'team-status' },
          h('span', null, dot(status.dot.split(' ')[0], status.dot.includes('pulse')), status.label),
          ep ? h('small', { title: ep.status }, ep.status === 'READY' ? uiText('端点就绪') : uiText("端点 {0}", ep.status)) : null),
        sa ? h('div', { class: 'team-runtime' }, sa.runtime, h('small', null, sa.deployType)) : '—',
        h('button', {
          class: 'btn sm ghost', type: 'button', title: uiText('查看系统提示词 / Skill / MCP（实时取自 AgentCore）'),
          'aria-label': uiText("查看 {0} 的配置详情（系统提示词 / Skill / MCP）", a.name),
          onclick: e => { e.stopPropagation(); openAgentConfigDrawer(projectId, t, a, canManage); },
        }, uiText('配置详情'), icon('hd-chevron-right', 14)),
      ];
    },
    empty: uiText('该团队暂无成员'),
  });

  // 展开区 + 头行（折叠交互复刻 panel() collapsible 先例：chevron 旋转 + body display 切换）
  const body = h('div', { class: 'team-block-b record-list', id: 'team-block-b-' + t.id }, memberTable);
  const chev = icon('hd-chevron', 16);
  chev.style.transition = 'transform .18s';
  let collapsed = ctx.isCollapsed(t.id);
  const toggleBtn = h('button', {
    class: 'btn sm ghost', 'aria-controls': 'team-block-b-' + t.id,
    onclick: e => { e.stopPropagation(); toggle(); },
  }, chev);
  function applyState() {
    body.style.display = collapsed ? 'none' : '';
    chev.style.transform = collapsed ? 'rotate(-90deg)' : '';
    toggleBtn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    toggleBtn.setAttribute('aria-label', (collapsed ? uiText('展开团队 ') : uiText('折叠团队 ')) + t.teamName);
  }
  function toggle() {
    // REQ-2026-1630：翻转前读页面级 Set（批量写入后本地镜像可能过期）；
    // 逐个路径下 Set 与本地恒同步，既有行为逐字不变（AC2 交替一致性所需）
    collapsed = !ctx.isCollapsed(t.id);
    ctx.setCollapsed(t.id, collapsed);
    applyState();
  }
  const head = h('div', { class: 'team-block-h' },
    toggleBtn,
    h('div', { class: 'team-summary' },
      h('div', { class: 'team-identity' }, h('h3', null, t.teamName), pill),
      h('div', { class: 'team-meta' },
        h('span', null, uiText("Agent {0} · 用户 {1}", agents.length, users.length)),
        h('span', null, t.workspaceId), h('span', null, t.region),
        h('span', null, uiText("验证人 {0} · 导入于 {1}", t.verifiedBy, timeAgo(t.createdAt))))),
    h('span', { class: 'team-actions' },
      // REQ-2026-1773（E04）：团队效能快捷入口——预选本团队直达产线观测「团队效能」页签并带入团队筛选。
      // 与产线观测页签共用可见性，未开放时隐藏直接进入团队效能的入口。
      h('button', {
        class: 'btn sm ghost team-efficiency-link', hidden: !ctx.teamEfficiencyVisible,
        title: uiText("查看团队 {0} 的效能聚合（交付P90/首次通过率/角色表/样本列表）", t.teamName),
        'aria-label': uiText("查看团队 {0} 的团队效能", t.teamName),
        onclick: e => { e.stopPropagation(); navigate('/projects/' + projectId + '/observation?tab=team&team=' + encodeURIComponent(t.teamName)); },
      }, icon('hd-chart', 14), uiText('团队效能')),
      // 删除入口：垃圾桶图标按钮（confirmDlg 文案逐字不变，§6.1）；stopPropagation 防触发头行折叠
      canManage && h('button', {
        class: 'btn sm ghost danger', title: uiText('删除本团队'), 'aria-label': uiText('删除本团队'),
        onclick: e => { e.stopPropagation(); removeAgentTeam(t, projectId); },
      }, icon('hd-trash', 16))));
  // 点击头行任意非交互区域切换折叠；按钮/徽标按钮/链接豁免（§1.2）
  head.addEventListener('click', e => {
    if (e.target.closest('button, [role="button"], a')) return;
    toggle();
  });
  applyState();

  return h('div', { class: 'form-card' }, head, body);
}

/* REQ-2026-1538：团队刷新失败明细（契约 §4.4）：团队名（error），最多列 2 条，超出追加「等 X 个团队」。
   error 取后端 AdapterError.message 原样，前端不二次翻译；防御兜底：results 缺失时仅报失败数。 */
function teamRefreshFailDetail(r) {
  const failedItems = (r.results || []).filter(x => !x.ok);
  if (!failedItems.length) return uiText("{0} 个团队刷新失败", r.failed);
  const shown = failedItems.slice(0, 2).map(x => x.teamName + '（' + (x.error || uiText('未知错误')) + '）').join(HDLocale.listSeparator);
  return failedItems.length > 2 ? uiText("{0} 等 {1} 个团队", shown, r.failed) : shown;
}

/* ---------- 已导入团队列表视图（项目详情 · Agent 管理 TAB 内嵌） ----------
   REQ-2026-1475：每团队一个可折叠 block（默认全展开）；团队快照 × 实例同步快照 join
   补部署目标/端点；block 上方轻量工具行「最近同步 X 前」+「立即同步」（真实 POST /agents/sync，就地刷新）。
   REQ-2026-1538：「立即同步」在实例快照同步后追加团队成员刷新 + 团队列表重拉（契约 §4.2 固定顺序）。 */

/* REQ-2026-1719（设计 §5.3）：团队列表短 TTL 缓存 + in-flight 共享——宿主计数（views-projects.js）与
   Views.agentTeams 同一次进入共享同一 GET /projects/:id/agent-teams（至多一次）；
   payload = 完整响应 {teams, roleOptions}（宿主计数只用 members，视图需要 roleOptions，必须缓存全量）；
   写路径（导入/删除/立即同步/角色编辑）显式失效，「立即同步」内重拉 force 绕过 */
/* REQ-2026-1743 P1-C：团队列表缓存接入 SnapshotHub（统一缓存机制——替代模块级
   TEAM_LIST_CACHE/INFLIGHT 双变量；TTL 5s/同参并发恰 1 次/写后失效/登出全清语义等价迁移；
   force 直发 = 先失效再取（立即同步语义保留）；错误不缓存（各调用方独立 catch 降级语义不变）；
   键含用户×项目维度（跨项目/跨用户天然隔离，原 stale 守卫由键隔离结构性承接） */
const TEAM_LIST_TTL_MS = 5000;
/** 团队列表缓存失效（团队导入/删除/立即同步/角色编辑成功后调用）——前缀失效覆盖全部项目键 */
function invalidateTeamListCache() {
  try { SnapshotHub.invalidate(SnapshotHub.scopeKey(['team-list']), { prefix: true }); } catch (e) { /* 静默 */ }
}
/** 团队列表共享包装：宿主计数与 Views.agentTeams 同经此入口；失败不写缓存，各调用方独立 catch（降级语义现状） */
async function listProjectAgentTeamsCached(projectId, force) {
  const key = SnapshotHub.scopeKey(['team-list', projectId]);
  if (force) { try { SnapshotHub.invalidate(key); } catch (e) { /* 静默 */ } }
  const r = await SnapshotHub.load(key, () => API.listProjectAgentTeams(projectId), { ttlMs: TEAM_LIST_TTL_MS });
  return r.value;
}

Views.agentTeams = async function (projectId) {
  const wrap = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px;padding:10px 0' }, spinner(), uiText(' 加载 Agent 团队…')));
  let teams = [];
  let roleOptions = []; // 预置角色清单（REQ-2026-1041：列表响应 additive 字段，前端不硬编码）
  let error = null;
  let snapshot = null;  // 实例同步快照（join 数据源；加载失败降级 null，不阻断团队 block 渲染）
  let snapMap = new Map(); // agentId → 同步快照智能体（部署目标/实时状态）
  let epMap = {};          // agentId → 端点（READY 判定）

  function applySnapshot(c) {
    snapshot = c;
    snapMap = new Map(((c && c.agents) || []).map(a => [a.agentId, a]));
    epMap = (c && c.epMap) || {};
  }

  // 折叠状态页面级记忆：仅存视图闭包 Set，不持久化；重新进入视图闭包重建 → 恢复全展开（§1.3）
  const collapsedKeys = new Set();

  const proj = DB.projects.find(p => p.id === projectId);
  const ctx = {
    canManage: Auth.isAdmin() || !!(proj && canManageProject(proj)),
    // REQ-2026-1497：导入链路门禁放宽至 developer 档（canDevelopProject），
    // 与后端 wizard/import 的 requireProjectRole(…,'developer') 对齐；删除/角色编辑/注入仍走 canManage
    canDevelop: Auth.isAdmin() || !!(proj && canDevelopProject(proj)),
    // 预置角色清单同样经 getter 读取（D1 修复）：ctx 在 await Promise.all 之前创建，
    // 简写属性会固化初始空数组引用，团队列表返回后的重新绑定不回写 ctx → 编辑浮层预置下拉丢失
    get roleOptions() { return roleOptions; },
    // join 数据源经 getter 读取：立即同步成功后 applySnapshot 更新闭包变量，repaint 即取最新
    get snapMap() { return snapMap; },
    get epMap() { return epMap; },
    isCollapsed: key => collapsedKeys.has(key),
    setCollapsed: (key, c) => { if (c) collapsedKeys.add(key); else collapsedKeys.delete(key); },
    // 保存/恢复成功后用响应 team 就地替换本地快照并重渲染卡片（徽标即时更新；
    // 持久化在服务端 JSONB，刷新页面经 GET 重新拉取仍保持）
    onTeamChanged(newTeam) {
      invalidateTeamListCache(); // REQ-2026-1719（设计 §5.3）：角色编辑/保存/恢复写路径成功，团队列表缓存失效
      const i = teams.findIndex(x => x.id === newTeam.id
        || (x.teamId === newTeam.teamId && x.instance === newTeam.instance));
      if (i >= 0) teams[i] = newTeam;
      repaint();
    },
  };

  // 团队列表与实例快照并行拉取、各自 catch：快照失败仅 join 列降级（§4.1/§4.3）
  // REQ-2026-1719（设计 §5.3）：团队列表经共享缓存包装（与宿主计数同一次进入至多一次请求）
  // 读取能力不阻塞成员列表。若页面已切换，响应只会更新原视图的节点。
  API.getObservationCapabilities(projectId).then(result => {
    ctx.teamEfficiencyVisible = result?.capabilities?.teamEfficiency?.visible === true;
    wrap.querySelectorAll('.team-efficiency-link').forEach(button => {
      button.hidden = !ctx.teamEfficiencyVisible;
    });
  }).catch(() => { /* 能力读取失败时只保留产线观测入口。 */ });

  await Promise.all([
    listProjectAgentTeamsCached(projectId)
      .then(r => { teams = r.teams || []; roleOptions = r.roleOptions || []; })
      .catch(e => { error = e.message; }),
    loadAgentcoreSnapshot() // 非 force：优先命中 AC_CACHE（与独立 /agentcore 页、首页总览共享），从未同步自动兜底首次同步
      .then(c => applySnapshot(c))
      .catch(() => { /* snapshot 保持 null：部署目标/端点全列「—」降级 */ }),
  ]);

  /* 面板头右上：同步信息文案 +「立即同步」+「导入 Agent 团队」（§5.1）。
     同步信息：有 syncedAt→「最近同步 X 前」；快照在但从未同步→「尚未同步」；
     快照不可用→降级提示；lastError/warnings→琥珀提示（与实例工具栏同语义，§4.3）。 */
  function syncActions() {
    const status = [];
    const nodes = [];
    let info;
    if (snapshot && snapshot.syncedAt) info = uiText("最近同步 {0}", timeAgo(snapshot.syncedAt));
    else if (snapshot) info = uiText('尚未同步');
    else info = uiText('实例快照不可用：部署目标/端点以 — 展示');
    status.push(h('span', { class: 'dim', style: 'font-size:12px;white-space:nowrap' }, info));
    if (snapshot && snapshot.lastError) {
      status.push(h('span', { style: 'font-size:12px;color:var(--amber)' }, uiText("上次同步失败：{0}", snapshot.lastError)));
    }
    if (snapshot && snapshot.warnings && snapshot.warnings.length) {
      status.push(h('span', { style: 'font-size:12px;color:var(--amber)' }, uiText("部分工作空间同步失败：{0}", snapshot.warnings.join('；'))));
    }
    // 「立即同步」：复用实例工具栏模式（AC_CACHE 失效 + force POST /agents/sync，§5.2）
    nodes.push(h('button', { class: 'btn ghost sm', onclick: async ev => {
      const btn = ev.currentTarget;
      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '';
      btn.append(spinner(), uiText(' 同步中…'));
      try {
        AC_CACHE = null;
        const c = await loadAgentcoreSnapshot(true); // 强制真实同步（POST /api/agents/sync）
        applySnapshot(c);
        // REQ-2026-1538（契约 §4.2 步骤 4/5）：实例快照成功后追加「团队刷新 → 重拉团队列表」。
        // 两步各自独立 try/catch：失败不回滚已成功的实例快照、不清空旧 members，末尾仍 repaint
        //（按钮经工具行重建恢复可用）；实例快照失败走外层 catch 现状逐字语义（不 repaint）。
        let r = null, refreshErr = null, listErr = null;
        try {
          r = await API.syncProjectAgentTeams(projectId); // POST /projects/:id/agent-teams/sync（无请求体）
        } catch (e) { refreshErr = e; }
        // 仅当刷新有成功写入（failed=0 或 refreshed>0）才重拉；请求级失败/全失败保留旧 teams
        if (r && (r.failed === 0 || r.refreshed > 0)) {
          try {
            invalidateTeamListCache(); // REQ-2026-1719（设计 §5.3）：成员已刷新，旧缓存失效
            const tr = await listProjectAgentTeamsCached(projectId, true); // force 绕过 TTL，与初始拉取同形
            teams = tr.teams || []; roleOptions = tr.roleOptions || []; error = null;
          } catch (e) { listErr = e; }
        }
        repaint();                    // 胶囊/成员表/同步时间就地刷新；折叠态经 collapsedKeys 保留
        // toast 矩阵（契约 §4.4）：N=实例快照智能体数；失败明细=团队名（error）最多 2 条
        const N = c.agents.length;
        if (refreshErr) {
          toast(uiText("团队成员刷新失败：{0}", refreshErr.message), 'red');
        } else if (listErr) {
          toast(uiText("团队列表刷新失败：{0}", listErr.message), 'red');
        } else if (r.failed > 0 && r.refreshed === 0) {
          toast(uiText("团队成员刷新失败：{0}", teamRefreshFailDetail(r)), 'red');
        } else if (r.failed > 0) {
          toast(uiText("已同步 {0} 个智能体；{1} 个团队刷新失败：{2}", N, r.failed, teamRefreshFailDetail(r)), 'amber');
        } else if (teams.length) {
          toast(uiText("已同步 {0} 个智能体 · {1} 个团队成员已更新", N, r.refreshed), 'green');
        } else {
          toast(uiText("已同步 {0} 个智能体", N), 'green'); // 无已导入团队：现状文案逐字保留
        }
      } catch (e) {
        // 实例同步失败：红色 toast，不 repaint、不清空 teams，页面保持原样（旧快照继续展示）
        toast(uiText("同步失败：{0}", e.message), 'red');
        btn.disabled = false;
        btn.innerHTML = original;
      }
    } }, icon('hd-sync', 16), uiText('立即同步')));
    // REQ-2026-1497（放宽 REQ-2026-1489 设计 §5.4）：导入属 developer 级，浏览者隐藏；
    // 「立即同步」为快照刷新，全角色保留（REQ-2026-1538 D1：含团队成员刷新，写面由后端白名单严格限制）
    if (ctx.canManage) {
      nodes.push(h('button', { class: 'btn sm', onclick: () => openSdlcTeamWizard(projectId) }, icon('plus', 16), uiText('创建 Agent 团队')));
    }
    if (ctx.canDevelop) {
      nodes.push(h('button', { class: 'btn primary sm', onclick: () => openImportAgentTeamWizard(projectId) }, icon('hd-import', 16), uiText('导入 Agent 团队')));
    }
    return { status, buttons: nodes };
  }

  /* ---------- 工具行「全部折叠/全部展开」（REQ-2026-1630：一键批量切换，纯前端） ----------
     三角色均可见可用（纯视图态，无 canManage/canDevelop 门）；teams 为空（空态/错误态）时禁用。
     批量经唯一入口 ctx.setCollapsed 写同一 collapsedKeys（键与逐个 toggle 的 t.id 同口径），
     再按既有 aria-controls/id 契约就地更新卡片 DOM —— 不 repaint（不重建工具行、不打断同步态、
     不丢焦点）；视觉三件套与 applyState 逐字一致，并同步头行按钮 aria-label（设计契约 §5）。
     repaint 重建卡片经 ctx.isCollapsed 读 Set 保态；离开重进重建闭包恢复全展开；零网络、零持久化。 */
  function setAllCollapsed(c) {
    for (const t of teams) {
      ctx.setCollapsed(t.id, c);
      const btn = wrap.querySelector('button[aria-controls="team-block-b-' + t.id + '"]');
      if (!btn) continue;
      const body = btn.closest('.form-card').querySelector('.team-block-b');
      btn.setAttribute('aria-expanded', c ? 'false' : 'true');
      btn.setAttribute('aria-label', (c ? uiText('展开团队 ') : uiText('折叠团队 ')) + t.teamName);
      btn.firstChild.style.transform = c ? 'rotate(-90deg)' : '';
      if (body) body.style.display = c ? 'none' : '';
    }
  }
  function batchActions() {
    const empty = teams.length === 0;
    const batchBtn = (label, aria, iconName, c) => h('button', {
      class: 'btn ghost sm', disabled: empty ? '' : null,
      'aria-label': aria, title: empty ? uiText('暂无团队') : aria,
      onclick: () => setAllCollapsed(c),
      // 键盘 Enter/Space 等价点击（preventDefault 阻断原生重复激活与空格滚页）
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setAllCollapsed(c); } },
    }, icon(iconName, 16), label);
    return [
      batchBtn(uiText('全部折叠'), uiText('全部折叠所有团队'), 'hd-chevron-up', true),
      batchBtn(uiText('全部展开'), uiText('全部展开所有团队'), 'hd-chevron', false),
    ];
  }

  /* REQ-2026-1490：不再经 panel() 包裹——删「Agent 团队」标题/副文案与 section.panel 外框；
     同步/导入入口保留为 block 上方右对齐轻量工具行（syncActions() 节点/行为/门禁原样）；
     团队 block（agentTeamCard，REQ-2026-1475）直接平铺，默认全展开；错误/空态文案逐字保留。 */
  function repaint() {
    wrap.innerHTML = '';
    const { status, buttons } = syncActions();
    wrap.append(h('div', { class: 'teams-toolbar' },
      h('div', { class: 'team-identity' }, !error && h('h2', null, uiText("{0} 个团队", teams.length)), ...status,
        h('a', { class: 'resource-settings', href: '#/projects/' + projectId + '/observation' }, uiText('产线观测'))),
      h('div', { class: 'resource-buttons' }, ...batchActions(), ...buttons)));
    if (error) {
      wrap.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText("团队加载失败：{0}", error)));
    } else if (teams.length) {
      wrap.append(...teams.map(t => agentTeamCard(t, projectId, ctx)));
    } else {
      // REQ-2026-1497：浏览者无导入入口，空态文案不引导点击已隐藏的按钮；developer 及以上见导入引导
      wrap.append(h('div', { class: 'hint', style: 'font-size:12.5px' }, ctx.canDevelop
        ? uiText('尚未导入 Agent 团队：点击右上角「导入 Agent 团队」，按向导选择地域 → 工作空间 → 团队 → 成员并完成验证。')
        : uiText('尚未导入 Agent 团队。导入需管理员、产线负责人或开发者权限，如需导入请联系他们。')));
    }
  }
  repaint();
  return wrap;
};

/* ---------- 导入向导 ---------- */
function busySelect(label) {
  return select({ options: [{ value: '', label: label }], value: '', disabled: true });
}

function openImportAgentTeamWizard(projectId) {
  const regionSel = select({
    options: AGENTCORE_REGIONS.map(r => ({ value: r.id, label: r.label })),
    value: 'cn-hangzhou',
    onChange: onRegion,
  });
  const wsBox = h('span', { style: 'display:block' });
  const teamBox = h('span', { style: 'display:block' });
  const userBox = h('span', { style: 'display:block' });
  const preview = h('div', null);
  const pwd = input({ type: 'password', placeholder: uiText('输入所选用户的密码') });
  let pwdShown = false;                          // 密码明文/密文切换
  const pwdEye = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('显示/隐藏密码'), 'aria-label': uiText('显示密码'),
    onmousedown: e => e.preventDefault(),        // 保持焦点在输入框
    onclick: () => {
      pwdShown = !pwdShown;
      pwd.type = pwdShown ? 'text' : 'password';
      pwdEye.replaceChildren(icon(pwdShown ? 'hd-eye-off' : 'hd-eye', 16));
      pwdEye.setAttribute('aria-label', pwdShown ? uiText('隐藏密码') : uiText('显示密码'));
    },
  }, icon('hd-eye', 16));
  const pwdWrap = h('div', { class: 'pwd-wrap' }, pwd, pwdEye);
  const injectChk = h('input', { type: 'checkbox', checked: true });

  let seq = 0;                       // 竞态保护
  const region = () => regionSel.value;
  const wsId = () => (wsBox.firstChild && wsBox.firstChild.value) || '';
  const teamId = () => (teamBox.firstChild && teamBox.firstChild.value) || '';

  async function onRegion() {
    const my = ++seq;
    resetLower();
    wsBox.replaceChildren(busySelect(uiText('正在拉取工作空间…')));
    try {
      const r = await API.agentTeamWizardWorkspaces(projectId, region());
      if (my !== seq) return;
      wsBox.replaceChildren();
      wsBox.append(select({
        options: r.workspaces.length
          ? r.workspaces.map(w => ({ value: w.wsId, label: w.name + ' · ' + w.wsId }))
          : [{ value: '', label: uiText('该地域未发现工作空间，请切换地域') }],
        value: r.workspaces.length ? r.workspaces[0].wsId : '',
        onChange: onWorkspace,
      }));
      if (r.workspaces.length) onWorkspace(); // 自动加载首个工作空间的团队
    } catch (e) {
      if (my !== seq) return;
      wsBox.replaceChildren(select({ options: [{ value: '', label: (uiText("拉取失败：{0}", (e.message || uiText('未知错误')))).slice(0, 52) }], value: '' }));
    }
  }

  async function onWorkspace() {
    if (!wsId()) { resetLower(); return; }
    const my = ++seq;
    teamBox.replaceChildren(busySelect(uiText('正在拉取团队…')));
    userBox.replaceChildren(busySelect(uiText('请先选择团队')));
    preview.replaceChildren();
    pwd.value = '';
    try {
      const r = await API.agentTeamWizardTeams(projectId, region(), wsId());
      if (my !== seq) return;
      teamBox.replaceChildren();
      teamBox.append(select({
        options: r.teams.length
          ? r.teams.map(t => ({ value: t.teamId, label: t.name + ' · ' + t.teamId }))
          : [{ value: '', label: uiText('该工作空间未发现团队') }],
        value: r.teams.length ? r.teams[0].teamId : '',
        onChange: onTeam,
      }));
      if (r.teams.length) onTeam(); // 自动加载首个团队的成员
    } catch (e) {
      if (my !== seq) return;
      teamBox.replaceChildren(select({ options: [{ value: '', label: (uiText("拉取失败：{0}", (e.message || uiText('未知错误')))).slice(0, 52) }], value: '' }));
    }
  }

  async function onTeam() {
    if (!wsId() || !teamId()) { resetMembers(); return; }
    const my = ++seq;
    userBox.replaceChildren(busySelect(uiText('正在拉取团队成员…')));
    preview.replaceChildren();
    pwd.value = '';
    try {
      const r = await API.agentTeamWizardTeam(projectId, region(), wsId(), teamId());
      if (my !== seq) return;
      const users = r.team.users || [];
      const agents = r.team.agents || [];
      userBox.replaceChildren();
      userBox.append(select({
        options: users.length
          ? users.map(u => ({ value: u.name, label: uiText('{0}（{1}）', u.name, (u.teamRole || 'ADMIN')) }))
          : [{ value: '', label: uiText('该团队无人类成员（无法完成密码验证）') }],
        value: users.length ? users[0].name : '',
      }));
      preview.replaceChildren();
      const leaders = agents.filter(a => a.teamRole === 'LEADER').length;
      preview.append(h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3);margin-top:4px' },
        uiText("团队构成：{0} 个智能体（{1} Leader / {2} Worker）{3}", agents.length, leaders, (agents.length - leaders), (agents.length ? ' · ' + agents.map(a => a.name).join(HDLocale.listSeparator) : ''))));
    } catch (e) {
      if (my !== seq) return;
      userBox.replaceChildren(select({ options: [{ value: '', label: (uiText("拉取失败：{0}", (e.message || uiText('未知错误')))).slice(0, 52) }], value: '' }));
    }
  }

  function resetLower() { teamBox.replaceChildren(busySelect(uiText('请先选择工作空间'))); resetMembers(); }
  function resetMembers() { userBox.replaceChildren(busySelect(uiText('请先选择团队'))); preview.replaceChildren(); pwd.value = ''; }

  const m = modal({
    title: uiText('导入 Agent 团队'), width: 620,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:12px' },
        uiText('选择成员后，点「浏览器授权」在本机登录。若工作空间仅开放私网，本机也需能访问 Team 私网入口。')),
      field({ label: uiText('地域'), required: true, control: regionSel }),
      field({ label: uiText('工作空间'), required: true, control: wsBox }),
      field({ label: uiText('团队'), required: true, control: teamBox }),
      field({ label: uiText('团队成员（选择用户名）'), required: true, control: userBox }),
      field({ label: uiText('密码登录（可选）'), control: pwdWrap, hint: uiText('仅使用密码导入时填写。浏览器授权无需在此输入密码。') }),
      h('label', { style: 'display:flex;align-items:center;gap:8px;margin:2px 0 4px;font-size:12.5px;color:var(--ink2)' },
        injectChk, h('span', null, uiText('导入后自动向 TL 提示词注入「资源清单纳管契约」（推荐）'))),
      h('div', { class: 'hint', style: 'font-size:11px;margin-bottom:8px' },
        uiText('契约要求 TL 在交付报告中附上机器可读的资源清单，使新建代码库/流水线被自动纳管；只追加条款、不改原有提示词红线，可重复注入（幂等）。')),
      preview,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn', onclick: e => doImport(e.currentTarget, false) }, uiText('密码导入')),
      h('button', { class: 'btn primary', onclick: e => doImport(e.currentTarget, true) }, icon('hd-import', 16), uiText('浏览器授权')),
    ],
  });

  let importing = false;
  function doImport(btn, browser) {
    if (importing) return;
    const w = wsId(), tm = teamId(), un = (userBox.firstChild && userBox.firstChild.value) || '';
    if (!w || !tm) { toast(uiText('请依次选择工作空间与团队'), 'amber'); return; }
    if (!un) { toast(uiText('该团队无人类成员，无法完成密码验证'), 'amber'); return; }
    if (!browser && !pwd.value) { toast(uiText('请输入该用户的密码'), 'amber'); return; }
    importing = true;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    btn.append(spinner(), uiText(' 验证中…'));
    const payload = { region: region(), workspaceId: w, teamId: tm, userName: un, injectContract: injectChk.checked };
    async function authorize() {
      if (!window.isSecureContext || !window.BroadcastChannel)
        throw Error(uiText('请使用支持授权的新版本浏览器和 HTTPS 访问控制台'));
      const popup = window.open('about:blank', '_blank', 'width=640,height=760');
      if (!popup) throw Error(uiText('请允许本站弹出登录窗口'));
      popup.opener = null;
      let channel, timer;
      try {
        const {
          team: { state, url },
        } = await API.importAgentTeam(projectId, { ...payload, browser: 'start' });
        const back = new URL(API.basePath + '/hd-auth-return', location.origin);
        back.pathname += '/' + state;
        channel = new BroadcastChannel('hd-auth-' + state);
        const ticket = await new Promise((resolve, reject) => {
          const until = Date.now() + 300000;
          channel.onmessage = (e) => (e.data ? resolve(e.data) : reject(Error(uiText('未收到授权，请重试'))));
          let closedAt;
          timer = setInterval(() => {
            if (popup.closed && !closedAt) closedAt = Date.now();
            if (closedAt && Date.now() - closedAt > 1500) reject(Error(uiText('登录窗口已关闭，请重新授权')));
            if (!btn.isConnected || Date.now() > until)
              reject(Error(uiText('授权超时或取消，请确认本机能访问 Team 登录入口和 AgentIdentity')));
          }, 500);
          popup.location.href = url + '?redirectUrl=' + encodeURIComponent(back.href);
        });
        if (
          !btn.isConnected ||
          w !== wsId() ||
          tm !== teamId() ||
          un !== userBox.firstChild.value ||
          payload.region !== region() ||
          payload.injectContract !== injectChk.checked
        )
          throw Error(uiText('选择已变化，请重新导入'));
        return API.importAgentTeam(projectId, { ...payload, browser: 'finish', state, ticket });
      } finally {
        clearInterval(timer);
        channel?.close();
        popup.close();
      }
    }
    (browser ? authorize() : API.importAgentTeam(projectId, { ...payload, password: pwd.value }))
      .then(r => {
        toast(uiText("团队「{0}」已导入", r.team.teamName), 'green');
        invalidateTeamListCache(); // REQ-2026-1719（设计 §5.3）：导入写路径成功，团队列表缓存失效
        m.close();
        render();
      })
      .catch(e => { toast(uiText("导入失败：{0}", e.message), 'red'); btn.disabled = false; btn.innerHTML = original; })
      .finally(() => { importing = false; });
  }

  onRegion();
  setTimeout(() => regionSel.focus(), 60);
}
