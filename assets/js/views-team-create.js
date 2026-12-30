/* SDLC preset only. The existing AgentCore service owns provisioning and line binding.
 * Import links an existing team. Creation requires a manager and explicit confirmation. */
function sdlcAgents(manifest, prefix) {
  const roles = ['hd-tl', 'hd-frontend', 'hd-backend', 'hd-dev', 'hd-qa'];
  const agents = [manifest.leader, ...manifest.workers];
  if (agents.length !== roles.length || agents.some((a, i) => a.name !== roles[i] || !a.instruction)) {
    throw new Error(uiText('预置团队角色不完整，请联系管理员检查模板。'));
  }
  // Keep assignments in the prompts consistent with the workspace names.
  const rename = text => text.replace(/\bhd-(tl|frontend|backend|dev|qa)\b/g, (_, role) => prefix + '-' + role);
  return agents.map(a => ({ name: rename(a.name), instruction: rename(a.instruction) }));
}

function sdlcRequestId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const value = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
  return value.replace(/^(........)(....)(....)(....)(.*)$/, '$1-$2-$3-$4-$5');
}

function openSdlcTeamWizard(projectId) {
  const cacheKey = 'lightout-provision-' + Auth.currentUser().id + '-' + projectId;
  let sequence = 0, timer, preset, provisionId, started = false;
  const region = select({ value: 'cn-hangzhou', options: AGENTCORE_REGIONS.map(r => ({ value: r.id, label: r.label })), onChange: loadWorkspaces });
  const workspace = select({ options: [], onChange: loadConnections });
  const connection = select({ options: [] });
  const team = input({ id: 'at-team', value: 'sdlc-team' });
  const user = input({ id: 'at-admin', placeholder: 'team-admin' });
  const model = input({ id: 'at-model', placeholder: uiText('填入连接中的模型名称') });
  const password = input({ id: 'at-password', type: 'password' });
  password.autocomplete = 'new-password';
  const row = (a, b) => h('div', { class: 'f-row' }, a, b);
  const entry = (label, control, hint) => field({ label, control, required: true, hint });
  const intro = h('div', { class: 'sdlc-intro' },
    h('strong', null, uiText('通用 SDLC 团队')),
    h('p', { class: 'hint' }, uiText('1 名技术负责人和 4 名成员，分别负责前端、后端、全栈和测试。')));
  const roles = h('details', { class: 'sdlc-roles' });
  const config = h('div', null,
    row(entry(uiText('地域'), region), entry(uiText('工作空间'), workspace)),
    row(entry(uiText('团队名称'), team, uiText('小写字母、数字和连字符，最多 55 位')),
      entry(uiText('团队管理员用户名'), user, uiText('可使用已有用户或新建用户'))),
    row(entry(uiText('模型连接'), connection), entry(uiText('模型名称'), model)),
    roles, h('p', { class: 'hint' }, uiText('预检只读取 AgentCore 配置。确认创建后才会建立团队并绑定当前产线，可能产生云资源费用。')));
  const result = h('div', { class: 'sdlc-result' });
  const message = h('div', { class: 'red', role: 'alert' });
  const cancel = h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消'));
  const back = h('button', { class: 'btn', hidden: true, onclick: configure }, uiText('上一步'));
  const action = h('button', { class: 'btn primary', disabled: true }, uiText('预检'));
  const body = h('div', { class: 'sdlc-create' }, intro, config, result, message);
  const m = modal({ title: uiText('创建 Agent 团队'), width: 680, body, footer: [cancel, back, action], onClose: dispose });
  m.overlay._hdOnRemove = dispose;
  function dispose() {
    ++sequence;
    password.value = '';
    clearTimeout(timer);
  }
  function alive() { return m.overlay.isConnected; }
  function showError(e) { message.textContent = e.message || uiText('未知错误'); }
  function options(el, choices, empty) {
    el.disabled = !choices.length;
    el.replaceChildren(...(choices.length ? choices : [['', empty]]).map(([value, text]) => h('option', { value }, text)));
  }
  function renderRoles() {
    if (!preset) return;
    const agents = sdlcAgents(preset, team.value.trim() || 'sdlc-team');
    roles.replaceChildren(h('summary', null, uiText('查看 5 个 Agent 的名称和提示词')),
      ...agents.map(a => h('details', null, h('summary', null, a.name), h('pre', null, a.instruction))));
  }
  team.addEventListener('change', renderRoles);
  function configure() {
    config.hidden = back.disabled = action.hidden = false;
    back.hidden = true;
    password.value = '';
    message.textContent = '';
    result.replaceChildren();
    action.disabled = !preset || !connection.value;
    action.textContent = uiText('预检');
    action.onclick = preflight;
  }
  async function loadPreset() {
    try {
      const { templates } = await API.listAgentTeamTemplates();
      const ref = templates.find(t => t.name === 'dev-team-1.0.0' && t.hasPackage && t.createdBy === null);
      if (!ref) throw new Error(uiText('未找到内置 SDLC 团队，请联系管理员检查预置包。'));
      const { template } = await API.getAgentTeamTemplate(ref.id);
      if (!alive()) return;
      if (template.createdBy !== null || template.name !== ref.name) throw new Error(uiText('模板已变更，请重新打开。'));
      sdlcAgents(template.manifest, 'sdlc-team');
      preset = template.manifest;
      renderRoles();
      await loadWorkspaces();
    } catch (e) { if (alive()) showError(e); }
  }
  async function loadWorkspaces() {
    const seq = ++sequence;
    action.disabled = true;
    message.textContent = '';
    options(workspace, [], uiText('正在拉取工作空间…'));
    options(connection, [], uiText('请选择工作空间'));
    try {
      const { workspaces } = await API.agentTeamWizardWorkspaces(projectId, region.value);
      if (seq !== sequence) return;
      options(workspace, workspaces.map(w => [w.wsId, w.name + ' · ' + w.wsId]), uiText('该地域未发现工作空间，请切换地域'));
      if (workspace.value) await loadConnections();
    } catch (e) {
      if (seq === sequence) { options(workspace, [], uiText('加载失败')); showError(e); }
    }
  }
  async function loadConnections() {
    const seq = ++sequence;
    action.disabled = true;
    message.textContent = model.value = '';
    options(connection, [], uiText('正在读取模型连接…'));
    try {
      const { connections } = await API.agentTeamModelConnections(projectId, region.value, workspace.value);
      if (seq !== sequence) return;
      const choices = connections.filter(c => c.connectionId && !c.connectionId.startsWith('mc-platform-'));
      options(connection, choices.map(c => [c.connectionId, c.name + ' · ' + c.status]), uiText('没有可用的模型连接'));
      if (!choices.length) throw new Error(uiText('请先在此 AgentCore 工作空间配置自有模型连接。'));
      action.disabled = !preset;
    } catch (e) {
      if (seq === sequence) { options(connection, [], uiText('没有可用的模型连接')); showError(e); }
    }
  }
  async function preflight() {
    const name = team.value.trim(), account = user.value.trim(), modelName = model.value.trim();
    if (!/^[a-z0-9]([a-z0-9-]{0,53}[a-z0-9])?$/.test(name)) {
      message.textContent = uiText('团队名须以小写字母或数字开头和结尾，最多 55 位。');
      return team.focus();
    }
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/.test(account)) {
      message.textContent = uiText('请填写有效的管理员用户名，最多 32 位，使用小写字母、数字、点、下划线或连字符。');
      return user.focus();
    }
    if (!modelName || modelName.length > 128) {
      message.textContent = uiText('请填写连接中的模型名称，最多 128 位。');
      return model.focus();
    }
    const [leader, ...workers] = sdlcAgents(preset, name);
    // Role-only creation. Never apply credentials, tools or overwrite shared skills from a template.
    const body = {
      region: region.value, workspaceId: workspace.value, teamName: name, requireNewTeam: true,
      admin: { userName: account }, model: { connectionId: connection.value, modelName },
      leader, workers, idempotencyKey: sdlcRequestId(),
    };
    config.hidden = action.disabled = true;
    message.textContent = '';
    action.textContent = uiText('正在预检…');
    try {
      // Preflight shares the create schema, but does not need a real password.
      const check = await API.preflightAgentTeam(projectId, { ...body, admin: { ...body.admin, password: sdlcRequestId() } });
      if (!alive()) return;
      const { items, summary } = check;
      const admin = items.find(item => item.key === 'name-user-' + account);
      const teamCheck = items.find(item => item.key === 'name-team');
      const blocked = summary.conflict || summary.missing || !admin || teamCheck?.status !== 'create';
      const notices = items.filter(item => ['conflict', 'missing', 'warn'].includes(item.status));
      const reuse = admin?.status === 'reuse';
      result.replaceChildren(
        h('strong', null, name + ' · ' + body.workspaceId),
        h('p', { class: 'hint' }, uiText('新建 {0} 项，复用 {1} 项，提醒 {2} 项', summary.create, summary.reuse, summary.warn)),
        ...notices.map(item => h('p', { class: item.status === 'warn' ? 'hint' : 'red' }, sdlcNotice(item))),
      );
      back.hidden = false;
      if (blocked) {
        action.hidden = true;
        message.textContent = uiText('预检未通过，请先解决以上问题。');
        return;
      }
      password.autocomplete = reuse ? 'current-password' : 'new-password';
      result.append(
        h('p', null, reuse ? uiText('将复用用户 {0}，不会重置密码。', account) : uiText('将在工作空间新建管理员 {0}。', account)),
        entry(reuse ? uiText('该用户的当前密码') : uiText('新用户的初始密码'), password, uiText('8–128 位，密码仅用于本次创建和绑定。')),
        h('p', { class: 'hint' }, uiText('确认后将调用阿里云 AgentCore，按模板创建团队并绑定当前产线。已有同名 Agent 仅在归属匹配时复用，凭证和工具需另行配置。')));
      action.disabled = false;
      action.textContent = uiText('确认创建');
      action.onclick = () => submit(body);
    } catch (e) { if (alive()) { configure(); showError(e); } }
  }

  async function submit(body) {
    if (started) return;
    if (password.value.length < 8 || password.value.length > 128) {
      message.textContent = uiText('密码长度需为 8–128 位。');
      return password.focus();
    }
    message.textContent = '';
    started = action.disabled = back.disabled = cancel.disabled = true;
    try {
      const response = await API.createAgentTeam(projectId, { ...body, admin: { ...body.admin, password: password.value } });
      if (!response.provisionId) throw new Error(uiText('未收到创建任务编号，请先在 AgentCore 核对结果。'));
      provisionId = response.provisionId;
      try { sessionStorage.setItem(cacheKey, provisionId); } catch (_) {}
      if (alive()) progress();
    } catch (e) {
      started = action.disabled = back.disabled = false;
      if (alive()) showError(e);
    } finally { password.value = ''; cancel.disabled = false; }
  }
  async function progress() {
    config.hidden = action.hidden = back.hidden = true;
    cancel.textContent = uiText('关闭');
    message.textContent = '';
    result.replaceChildren(h('p', null, uiText('正在读取创建进度…')));
    try {
      const { provision } = await API.getTeamProvision(projectId, provisionId);
      if (!alive()) return;
      if (provision.status === 'running') {
        const done = provision.steps.filter(s => s.status === 'done').length;
        result.replaceChildren(h('strong', null, uiText('已完成 {0} 个步骤', done)),
          h('p', { class: 'hint' }, uiText('关闭窗口不会中断创建。再次点击创建按钮可查看本次进度。')),
          h('code', null, provisionId));
        timer = setTimeout(progress, 3000);
        return;
      }
      try { sessionStorage.removeItem(cacheKey); } catch (_) {}
      if (provision.status === 'succeeded') {
        invalidateTeamListCache();
        m.close();
        render();
        toast(uiText('Agent 团队已创建并绑定当前产线'), 'green');
      } else {
        result.replaceChildren(h('strong', null, uiText('创建未完成，请先核对 AgentCore 中已有的资源。')), h('code', null, provisionId));
        message.textContent = HDLocale.errorDetail(provision.error || '');
      }
    } catch (e) {
      if (!alive()) return;
      result.replaceChildren(h('code', null, provisionId));
      showError(e);
      action.hidden = action.disabled = false;
      action.textContent = uiText('重试');
      action.onclick = progress;
      if (e.status === 404) {
        try { sessionStorage.removeItem(cacheKey); } catch (_) {}
      }
    }
  }
  try { provisionId = sessionStorage.getItem(cacheKey); } catch (_) {}
  if (provisionId) progress();
  else { configure(); loadPreset(); }
}

// Preflight is structured. Keep external text and resource names intact.
function sdlcNotice(item) {
  if (!HDLocale.en) return item.detail;
  if (item.key === 'name-team') return uiText('工作空间内已有同名团队，请更换名称或导入已有团队');
  if (item.key.startsWith('name-agent-')) return uiText('Agent {0} 名称冲突，请更换团队名称。', item.key.slice(11));
  if (item.key === 'quota-agents') return uiText('无法读取工作空间配额上限，请确认可容纳 5 个 Agent。');
  if (item.key === 'model-names') return uiText('无法确认模型可用，请核对所选连接和模型名称。');
  if (item.key === 'model-conn') return uiText('请核对模型连接是否存在并处于 Active 状态。');
  if (item.key === 'net-vpc') return uiText('请核对目标工作空间、地域和访问权限。');
  if (item.key === 'perm-ram') return uiText('请检查 AgentCore 读取权限和网络连接。') + ' ' + (item.detail.match(/agentcore:\w+/g) || []).join(', ');
  return HDLocale.errorDetail(item.detail);
}
