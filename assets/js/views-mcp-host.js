/* ============================================================
   MCP 服务（系统配置页签）——《mcp-host-in-dashboard》§10
   自建 MCP 随 dashboard 进程提供：这里逐个启停、查看注册地址与安装令牌、配置服务、运行就绪检查。
   复用 ui.js 既有原语（panel / badge / field / modal / toast），交互模式沿用 views-settings.js。
   ============================================================ */
window.McpHostView = (function () {
  const STATE_META = {
    stopped: { label: uiText('未启动'), tone: 'gray' },
    starting: { label: uiText('启动中'), tone: 'blue' },
    running: { label: uiText('运行中'), tone: 'cyan' },
    stopping: { label: uiText('停止中'), tone: 'blue' },
    error: { label: uiText('异常'), tone: 'amber' },
  };
  const KIND_LABEL = { builtin: uiText('内置'), governed: uiText('治理类') };

  /* 配置项与密钥的表单说明：按字段名查表；未登记的字段按文本输入处理 */
  const FIELD_SPECS = {
    region: { label: uiText('SLS 地域'), hint: uiText('例如 cn-beijing') },
    agentcoreRegion: { label: uiText('AgentCore 地域'), hint: uiText('留空则与 SLS 地域相同') },
    logSource: {
      label: uiText('复盘日志来源'), type: 'select',
      options: [{ value: 'sls', label: uiText('SLS（默认）') }, { value: 'local', label: uiText('本地容器日志（单机栈没有 SLS 时使用）') }],
    },
    localLogDir: { label: uiText('本地容器日志目录'), hint: uiText('需要把该目录以只读方式挂载进 dashboard 容器') },
    httpTimeoutSeconds: { label: uiText('上游请求超时（秒）'), type: 'number' },
    slsNetwork: {
      label: uiText('SLS 接入网络'), type: 'select',
      options: [{ value: '', label: uiText('沿用系统设置（默认内网）') }, { value: 'intranet', label: uiText('内网') }, { value: 'public', label: uiText('公网') }],
    },
    matrixHomeserver: { label: uiText('Matrix 服务地址'), hint: uiText('留空则使用已导入团队的地址') },
    matrixUsername: { label: uiText('Matrix 登录用户名'), hint: uiText('用于在已导入的团队中挑选账号；与登录口令一起填写时自动登录') },
    /* 以下为迁入的 Node MCP 的专有配置（《mcp-host-in-dashboard》§4） */
    maxRows: { label: uiText('单次查询返回行数上限'), hint: uiText('query_db 工具的服务端硬上限，默认 200'), type: 'number' },
    statementTimeoutMs: { label: uiText('查询超时（毫秒）'), hint: uiText('超过该时长的只读查询将被中止，默认 15000'), type: 'number' },
    workspaceAdminUsername: { label: uiText('workspace 登录用户名'), hint: uiText('刷新团队令牌时，工具入参未指定用户名且团队没有记录导入人时使用') },
    yunxiaoInstance: { label: uiText('云效凭证实例'), hint: uiText('填写「数据源接入」中的云效实例名，留空使用默认实例') },
    defaultNamespacePath: { label: uiText('默认代码组路径'), hint: uiText('新建代码库默认放入的代码组；留空为组织根') },
    region: { label: uiText('ACR 所在地域'), hint: uiText('例如 cn-beijing') },
    instanceId: { label: uiText('ACR 企业版实例 ID'), hint: uiText('在容器镜像服务控制台的实例详情里查看') },
    namespace: { label: uiText('镜像命名空间'), hint: uiText('新建镜像仓库所在的命名空间') },
    defaultRepoType: {
      label: uiText('新建镜像仓库的默认类型'), type: 'select',
      options: [{ value: '', label: uiText('私有（默认）') }, { value: 'PRIVATE', label: uiText('私有') }, { value: 'PUBLIC', label: uiText('公开') }],
    },
    codeupServiceConnectionId: { label: uiText('代码库服务连接 ID'), hint: uiText('云效 Flow「服务连接」里代码库类型连接的 ID，写入流水线模板变量') },
    acrServiceConnectionId: { label: uiText('镜像仓库服务连接 ID'), hint: uiText('云效 Flow「服务连接」里镜像仓库类型连接的 ID') },
    ackServiceConnectionId: { label: uiText('集群服务连接 ID'), hint: uiText('云效 Flow「服务连接」里 Kubernetes 类型连接的 ID') },
    acrInstanceName: { label: uiText('镜像仓库实例名'), hint: uiText('写入流水线模板变量 build.acrInstance') },
    acrNamespace: { label: uiText('镜像命名空间'), hint: uiText('写入流水线模板变量 build.namespace') },
    k8sIngressIp: { label: uiText('集群入口 IP'), hint: uiText('写入流水线模板变量 deploy.edgeIp') },
    k8sIngressHostSuffix: { label: uiText('访问域名后缀'), hint: uiText('用于拼接服务的访问域名，例如 .example.com') },
    variableGroupIngressIpName: { label: uiText('入口 IP 变量组名'), hint: uiText('流水线默认挂载的变量组') },
    variableGroupRdsPgPasswordName: { label: uiText('数据库口令变量组名'), hint: uiText('流水线默认挂载的变量组') },
    templatePipelineId: { label: uiText('模板流水线 ID'), hint: uiText('新建流水线以它为模板') },
  };
  const SECRET_SPECS = {
    matrixAccessToken: { label: uiText('Matrix 访问令牌') },
    matrixPassword: { label: uiText('Matrix 登录口令') },
  };

  const timeFmt = new Intl.DateTimeFormat(HDLocale.tag, { dateStyle: 'short', timeStyle: 'medium' });
  const fmtTime = iso => (iso ? timeFmt.format(new Date(iso)) : '—');

  function stateBadge(state) {
    const meta = STATE_META[state] || { label: state, tone: 'gray' };
    return badge(meta.label, meta.tone);
  }

  function fieldControl(key, value, spec) {
    if (spec && spec.type === 'select') {
      return select({ options: spec.options, value: value === undefined || value === null ? '' : String(value) });
    }
    if (spec && spec.type === 'number') {
      return input({ type: 'number', value: value === undefined || value === null ? '' : String(value), placeholder: '15' });
    }
    return input({ value: value === undefined || value === null ? '' : String(value), autocomplete: 'off', spellcheck: false });
  }

  /** 折叠区块：原生 details/summary，键盘与读屏可用 */
  function detailsBlock(title, body) {
    return h('details', { style: 'margin-top:10px' },
      h('summary', { style: 'cursor:pointer;color:var(--ink2);font-size:12.5px' }, title), body);
  }

  function probeBlock(probe) {
    if (!probe || !probe.report) return null;
    const report = probe.report;
    const items = (report.items || []).map(it => h('li', { style: 'display:flex;gap:8px;align-items:baseline' },
      h('span', { 'aria-hidden': 'true', style: 'color:var(--' + (it.ok ? 'completed' : 'failed-fg') + ')' }, it.ok ? '✓' : '✗'),
      h('span', { class: 'mono', translate: 'no' }, it.key),
      h('span', { class: 'dim', style: 'min-width:0;overflow-wrap:anywhere' }, String(it.value ?? ''))));
    const warnings = (report.warnings || []).map(w => h('li', null, w));
    return h('div', null,
      h('div', { class: 'dim', style: 'margin-bottom:6px' }, uiText("检查于 {0}", fmtTime(probe.at))),
      items.length ? h('ul', { style: 'margin:0 0 6px;padding-left:18px;line-height:1.8' }, ...items) : null,
      warnings.length ? h('ul', { class: 'hint', style: 'margin:0;padding-left:18px;line-height:1.8' }, ...warnings) : null);
  }

  function readyBlock(ready) {
    if (!ready) return null;
    return kvGrid(Object.keys(ready).map(k => [k, String(ready[k])]));
  }

  /** 一次性明文（安装令牌）：关闭后不再显示，只留掩码 */
  function showOneTimeToken(title, token, hint, onDone) {
    modal({
      title, width: 520,
      body: h('div', null,
        h('p', { style: 'margin:0 0 10px;font-size:13px;line-height:1.7' },
          uiText('请立即复制并妥善保存。关闭此窗口后不再显示完整令牌，之后只能看到掩码 '),
          h('span', { class: 'mono', translate: 'no' }, hint), '。'),
        h('div', { class: 'mono', translate: 'no', style: 'padding:10px 12px;border:1px solid var(--line);border-radius:6px;overflow-wrap:anywhere' }, token)),
      footer: [h('button', { class: 'btn primary', onclick: () => copyText(token).then(ok => toast(ok ? uiText('已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')) }, uiText('复制令牌')),
        h('button', { class: 'btn', onclick: () => { closeAllModals(); if (onDone) onDone(); } }, uiText('我已保存'))],
    });
  }

  /**
   * 工作空间：为已导入的工作空间签发专属令牌并注册到该工作空间的 AgentCore。
   * 注册后，该工作空间的 Agent 通过专属令牌调用，调用自动归属到这个工作空间。
   */
  function workspacesModal(host) {
    const body = h('div');
    let baseUrlInput = null;

    async function load() {
      body.innerHTML = '';
      const loading = h('div', { class: 'dim' }, uiText('加载中…'));
      body.append(loading);
      let data;
      try {
        data = await API.listMcpHostWorkspaces(host.name);
      } catch (e) {
        loading.remove();
        body.append(h('div', { class: 'red', role: 'alert' }, uiText("加载失败：{0}", (e.message || uiText('未知原因')))));
        return;
      }
      loading.remove();
      baseUrlInput = input({ type: 'url', value: data.publicBaseUrl || location.origin, placeholder: 'https://…', autocomplete: 'off', spellcheck: false });
      body.append(
        h('p', { class: 'dim', style: 'margin:0 0 12px;font-size:12.5px;line-height:1.7' },
          uiText('为工作空间签发专属令牌并注册后，该工作空间的 Agent 用专属令牌调用，调用会自动归属到这个工作空间，地域、AgentCore 实例、Matrix 账号与 SLS 日志都按该工作空间解析。注册只在该工作空间里创建 MCP 条目，不会自动挂载到 Agent，挂载请在 AgentCore 中操作。')),
        field({ label: uiText('dashboard 对外访问地址'), hint: uiText('AgentCore 能访问到的地址，用来拼接 MCP 注册地址；保存后下次沿用'), control: baseUrlInput }),
      );
      const list = (data.workspaces || []);
      if (!list.length) {
        body.append(h('div', { class: 'dim' }, uiText('还没有导入任何工作空间的团队。请先在「Agent 团队」中导入团队。')));
        return;
      }
      list.forEach(ws => body.append(workspaceRow(ws)));
    }

    async function register(ws, rotate) {
      try {
        const r = await API.registerMcpHostWorkspace(host.name, ws.instance, ws.workspaceId, { publicBaseUrl: baseUrlInput ? baseUrlInput.value.trim() : '', rotate: !!rotate });
        toast((rotate ? uiText('已轮换并更新 ') : uiText('已注册到 ')) + ws.workspaceId + '（' + (r.mcp ? r.mcp.status : '') + '）');
        await load();
        if (r.token) showOneTimeToken(rotate ? uiText('新的工作空间令牌') : uiText('工作空间专属令牌'), r.token, r.hint || '');
      } catch (e) {
        toast(e.message || uiText('注册失败'), 'red');
      }
    }

    function workspaceRow(ws) {
      const actions = [
        ws.token
          ? h('button', { type: 'button', class: 'btn sm ghost', onclick: () => register(ws, false) }, ws.token.registeredMcpId ? uiText('更新注册') : uiText('注册到 AgentCore'))
          : h('button', { type: 'button', class: 'btn sm primary', onclick: () => register(ws, false) }, uiText('签发令牌并注册')),
      ];
      if (ws.token) {
        actions.push(h('button', { type: 'button', class: 'btn sm ghost', onclick: () => {
          confirmDlg({
            title: uiText('轮换工作空间令牌'), danger: true, okText: uiText('确认轮换'),
            text: uiText("轮换后「{0}」当前的工作空间令牌会立即失效，AgentCore 中该 MCP 的认证配置会同步更新。", ws.workspaceId),
            onOk: () => register(ws, true),
          });
        } }, uiText('轮换令牌')));
        actions.push(h('button', { type: 'button', class: 'btn sm ghost', onclick: () => {
          confirmDlg({
            title: uiText('注销工作空间令牌'), danger: true, okText: uiText('确认注销'),
            text: uiText("注销后，「{0}」的 Agent 将无法再用该令牌调用「{1}」。AgentCore 中的 MCP 条目不会被删除。", ws.workspaceId, host.name),
            onOk: async () => {
              try { await API.revokeMcpHostWorkspaceToken(host.name, ws.instance, ws.workspaceId); toast(uiText("已注销 {0} 的令牌", ws.workspaceId)); await load(); }
              catch (e) { toast(e.message || uiText('注销失败'), 'red'); }
            },
          });
        } }, uiText('注销令牌')));
      }
      return h('div', { style: 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:11px 2px;border-bottom:1px dashed var(--line)' },
        h('span', { class: 'mono', translate: 'no', style: 'min-width:0;overflow-wrap:anywhere' }, ws.workspaceId),
        badge(ws.region, 'blue'),
        h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText("{0} · {1} 个团队", ws.instance, ws.teams)),
        ws.token
          ? h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('令牌 '), h('span', { class: 'mono', translate: 'no' }, ws.token.hint))
          : h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('未签发令牌')),
        h('span', { class: 'dim', style: 'font-size:12.5px' }, ws.token && ws.token.registeredMcpId ? uiText('已注册到 AgentCore') : uiText('未注册到 AgentCore')),
        h('div', { style: 'margin-left:auto;display:flex;gap:8px;flex-wrap:wrap' }, ...actions));
    }

    modal({
      title: uiText("工作空间 · {0}", host.name), width: 820, body,
      footer: [h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('关闭'))],
    });
    void load();
  }

  /* ---------- 服务对象二级子 TAB（REQ-2026-1781，设计 §4） ----------
     分组依据只有后端下发的 serviceTarget 字段（与 kind 来源徽标正交共存），禁止按 title 文案匹配。
     前端防御归一化与后端 normalizeServiceTarget 同规则：缺失/空串/未知值一律落「其他」。 */
  const SERVICE_TARGET_ORDER = ['yunxiao', 'jenkins', 'code-hosting', 'dashboard', 'other'];
  const SERVICE_TARGET_LABEL = { yunxiao: uiText('云效'), jenkins: 'Jenkins', 'code-hosting': uiText('代码托管'), dashboard: uiText('dashboard 内置'), other: uiText('其他') };
  const SUBTAB_STORE_KEY = 'hd-mcp-service-subtab';
  function targetOf(host) {
    return SERVICE_TARGET_ORDER.includes(host.serviceTarget) ? host.serviceTarget : 'other';
  }
  /* 会话级选中记忆：读写均防御，sessionStorage 不可用时退化为无记忆，不阻塞视图 */
  function readSubtabMemory() {
    try { return sessionStorage.getItem(SUBTAB_STORE_KEY) || ''; } catch (e) { return ''; }
  }
  function writeSubtabMemory(target) {
    try { sessionStorage.setItem(SUBTAB_STORE_KEY, target); } catch (e) { /* 忽略：记忆失败不影响切换 */ }
  }

  function hostPanel() {
    const status = h('div', { class: 'dim', role: 'status', 'aria-live': 'polite', style: 'font-size:12.5px;margin-bottom:8px', hidden: true });
    const subtabBar = h('div'); // 二级子 TAB 条宿主：位于面板标题区之下、分组卡片之上；无 host 时不渲染 tablist
    const list = h('div');

    async function refresh() {
      // 面板级一次拉全量（恰一次 GET /api/mcp-hosts），随后本地按 serviceTarget 分组重建
      const hosts = (await API.listMcpHosts()).hosts || [];
      subtabBar.innerHTML = '';
      list.innerHTML = '';
      if (!hosts.length) {
        list.append(h('div', { class: 'dim' }, uiText('当前没有可托管的 MCP 服务。')));
        return;
      }
      const groups = {};
      hosts.forEach(host => {
        const target = targetOf(host);
        (groups[target] = groups[target] || []).push(host); // 组内保持接口返回顺序
      });
      // 只渲染非空分组，固定优先级 yunxiao > jenkins > code-hosting > dashboard > other，不设「全部」
      const targets = SERVICE_TARGET_ORDER.filter(t => groups[t] && groups[t].length);
      // 记忆恢复：记忆值对应分组非空则恢复选中；否则回落第一个非空分组并回写
      let active = readSubtabMemory();
      if (!targets.includes(active)) active = targets[0];

      const buttons = {};
      const panes = {};
      let activeTarget = '';
      // 鼠标/键盘统一激活入口：纯 DOM 显隐切换，不发请求、不整页重建（keep-alive 保留卡片局部状态）
      function activateSub(target, opts) {
        opts = opts || {};
        if (target === activeTarget) return;
        activeTarget = target;
        targets.forEach(k => {
          const on = k === target;
          buttons[k].classList.toggle('on', on);
          buttons[k].setAttribute('aria-selected', String(on));
          buttons[k].tabIndex = on ? 0 : -1;
          panes[k].hidden = !on;
        });
        writeSubtabMemory(target);
        if (opts.focus) {
          buttons[target].focus();
          buttons[target].scrollIntoView({ inline: 'nearest', block: 'nearest' });
        }
      }
      // ARIA + roving tabindex 沿用 views-settings.js 一级 Tab 成熟范式（.tabs 选中态同款绿色高亮）
      const tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': uiText('MCP 服务对象分组'),
        onkeydown: e => {
          const idx = targets.indexOf(activeTarget);
          let target = null;
          if (e.key === 'ArrowRight') target = targets[Math.min(idx + 1, targets.length - 1)];
          else if (e.key === 'ArrowLeft') target = targets[Math.max(idx - 1, 0)];
          else if (e.key === 'Home') target = targets[0];
          else if (e.key === 'End') target = targets[targets.length - 1];
          else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            const focused = tablist.querySelector('[role="tab"]:focus');
            const t = focused ? focused.dataset.target : activeTarget;
            if (t) activateSub(t, { focus: true });
            return;
          }
          if (target) { e.preventDefault(); activateSub(target, { focus: true }); }
        } });
      targets.forEach(t => {
        const btn = h('button', { type: 'button', role: 'tab', id: 'mcp-subtab-' + t,
          'aria-selected': 'false', 'aria-controls': 'mcp-subpanel-' + t, tabindex: '-1',
          dataset: { target: t }, onclick: () => activateSub(t) },
          SERVICE_TARGET_LABEL[t], h('span', { class: 'cnt' }, String(groups[t].length)));
        buttons[t] = btn;
        tablist.append(btn);
        const pane = h('div', { role: 'tabpanel', id: 'mcp-subpanel-' + t, 'aria-labelledby': 'mcp-subtab-' + t, hidden: true });
        groups[t].forEach(host => pane.append(hostCard(host)));
        panes[t] = pane;
        list.append(pane);
      });
      subtabBar.append(tablist);
      activateSub(active);
    }

    async function act(fn, okText) {
      status.hidden = false;
      status.textContent = uiText('处理中…');
      try {
        await fn();
        toast(okText);
      } catch (e) {
        toast(e.message || uiText('操作失败'), 'red');
      } finally {
        await refresh().catch(e => { status.textContent = uiText("刷新失败：{0}", e.message); });
        status.hidden = true;
      }
    }

    /** 令牌轮换会让旧令牌立即失效，Agent 侧的认证配置需要同步更新：先确认，再把新令牌展示一次 */
    function rotateToken(host) {
      confirmDlg({
        title: uiText('轮换安装令牌'),
        text: uiText("轮换后「{0}」当前使用的安装令牌会立即失效，使用旧令牌的 Agent 将无法调用。请轮换后把新令牌更新到 AgentCore 侧该 MCP 的认证配置里。", host.name),
        okText: uiText('确认轮换'), danger: true,
        onOk: async () => {
          try {
            const r = await API.rotateMcpHostToken(host.name);
            modal({
              title: uiText('新的安装令牌'), width: 520,
              body: h('div', null,
                h('p', { style: 'margin:0 0 10px;font-size:13px;line-height:1.7' },
                  uiText('请立即复制并妥善保存。出于安全考虑，关闭此窗口后不再显示完整令牌，之后只能看到掩码 '),
                  h('span', { class: 'mono', translate: 'no' }, r.hint), '。'),
                h('div', { class: 'mono', translate: 'no', style: 'padding:10px 12px;border:1px solid var(--line);border-radius:6px;overflow-wrap:anywhere' },
                  r.token)),
              footer: [h('button', { class: 'btn primary', onclick: () => { copyText(r.token).then(ok => toast(ok ? uiText('已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')); } }, uiText('复制令牌')),
                h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('我已保存'))],
            });
            await refresh();
          } catch (e) {
            toast(e.message || uiText('轮换失败'), 'red');
          }
        },
      });
    }

    function configModal(host) {
      Promise.all([API.getMcpHostConfig(host.name)]).then(([cfg]) => {
        const config = cfg.config || {};
        const inputs = {};
        const controls = Object.keys(config).map(key => {
          const spec = FIELD_SPECS[key];
          const control = fieldControl(key, config[key], spec);
          inputs[key] = { el: control, type: spec && spec.type === 'number' ? 'number' : 'text' };
          return field({ label: (spec && spec.label) || key, hint: spec && spec.hint, control });
        });
        const secretInputs = {};
        (cfg.secrets || []).forEach(s => {
          const spec = SECRET_SPECS[s.key];
          const control = input({ type: 'password', placeholder: s.configured ? uiText('已保存，留空表示不修改…') : uiText('尚未填写…'), autocomplete: 'new-password', spellcheck: false });
          secretInputs[s.key] = control;
          controls.push(field({
            label: (spec && spec.label) || s.key,
            hint: s.configured ? uiText("已保存（{0}）。留空保持不变；要删除请点「清除」后保存。", (s.hint || uiText('掩码'))) : uiText('尚未填写'),
            control: h('div', { style: 'display:flex;gap:8px;align-items:center' }, control,
              s.configured ? h('button', { type: 'button', class: 'btn sm ghost', onclick: () => { control.value = ''; control.dataset.clear = '1'; control.placeholder = uiText('保存后清除…'); } }, uiText('清除')) : null),
          }));
        });
        modal({
          title: uiText("配置 {0}", host.name), width: 620,
          body: h('div', null,
            h('p', { class: 'dim', style: 'margin:0 0 12px;font-size:12.5px' }, uiText('保存后从下一次调用开始生效，不需要重启服务。凭证类引用（如平台阿里云凭证）在「阿里云凭证」里配置，这里不重复填写。')),
            h('div', { class: 'fgrid', style: 'display:grid;grid-template-columns:1fr 1fr;gap:12px' }, ...controls),
            h('div', { style: 'margin-top:14px;padding-top:12px;border-top:1px solid var(--line)' },
              kvGrid([[uiText('安装令牌'), host.hasToken ? h('span', { class: 'mono', translate: 'no' }, host.tokenHint) : uiText('首次启动时自动生成')]])),
          ),
          footer: [
            h('button', { class: 'btn', onclick: () => closeAllModals() }, uiText('取消')),
            h('button', { class: 'btn primary', onclick: async () => {
              const config = {};
              Object.keys(inputs).forEach(key => {
                const { el, type } = inputs[key];
                config[key] = type === 'number' ? Number(el.value) : el.value;
              });
              const secrets = {};
              Object.keys(secretInputs).forEach(key => {
                const el = secretInputs[key];
                if (el.dataset.clear === '1' && el.value === '') secrets[key] = null;
                else if (el.value) secrets[key] = el.value;
              });
              try {
                await API.saveMcpHostConfig(host.name, { config, secrets });
                closeAllModals();
                toast(uiText('配置已保存'));
                await refresh();
              } catch (e) {
                toast(e.message || uiText('保存失败'), 'red');
              }
            } }, uiText('保存配置')),
          ],
        });
      }).catch(e => toast(e.message || uiText('读取配置失败'), 'red'));
    }

    function hostCard(host) {
      const isAdmin = Auth.isAdmin();
      const busy = host.state === 'starting' || host.state === 'stopping';
      const actions = [];
      if (isAdmin) {
        if (host.state === 'running') {
          actions.push(h('button', { class: 'btn sm ghost', disabled: busy ? '' : null, onclick: () => act(() => API.stopMcpHost(host.name), uiText("已停止 {0}", host.name)) }, uiText('停止')));
        } else {
          actions.push(h('button', { class: 'btn sm primary', disabled: busy ? '' : null, onclick: () => act(() => API.startMcpHost(host.name), uiText("已启动 {0}", host.name)) }, host.state === 'error' ? uiText('重试启动') : uiText('启动')));
        }
        if (host.state === 'running' || host.state === 'error') {
          actions.push(h('button', { class: 'btn sm ghost', disabled: busy ? '' : null, onclick: () => act(() => API.restartMcpHost(host.name), uiText("已重启 {0}", host.name)) }, uiText('重启')));
        }
        actions.push(h('button', { class: 'btn sm ghost', onclick: () => configModal(host) }, uiText('配置')));
        actions.push(h('button', { class: 'btn sm ghost', onclick: () => workspacesModal(host) }, uiText('工作空间')));
      }
      const address = location.origin + host.path;
      const tokenArea = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
        host.hasToken ? h('span', { class: 'mono', translate: 'no' }, host.tokenHint) : h('span', { class: 'dim' }, uiText('尚未生成，首次启动时自动生成')));
      if (isAdmin) {
        tokenArea.append(h('button', { class: 'btn sm ghost', onclick: () => rotateToken(host) }, uiText('轮换令牌')));
      }
      const toolsBtn = h('button', { class: 'btn sm ghost', onclick: async () => {
        toolsBtn.disabled = true;
        try {
          const r = await API.listMcpHostTools(host.name);
          const names = r.tools || [];
          toolsOut.innerHTML = '';
          toolsOut.append(names.length
            ? h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, ...names.map(n => h('span', { class: 'mono', translate: 'no', style: 'padding:2px 8px;border:1px solid var(--line);border-radius:6px;font-size:12px' }, n)))
            : h('span', { class: 'dim' }, uiText('没有工具')));
        } catch (e) {
          toast(e.message || uiText('读取工具清单失败'), 'red');
        } finally {
          toolsBtn.disabled = false;
        }
      } }, uiText('读取工具清单'));
      const toolsOut = h('div', { style: 'margin-top:8px' });
      return panel({
        title: host.name,
        sub: HDLocale.label(host.title),
        actions,
        body: [
          h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
            stateBadge(host.state),
            badge(KIND_LABEL[host.kind] || host.kind, 'blue'),
            host.enabled ? h('span', { title: uiText('管理员已启用该服务；dashboard 重启后会自动尝试启动它'), style: 'display:inline-flex' },
              badge(uiText('已启用'), 'cyan')) : null,
            host.state === 'running' && host.startedAt ? h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText("启动于 {0}", fmtTime(host.startedAt))) : null,
            busy ? h('span', { class: 'dim', style: 'display:inline-flex;align-items:center;gap:6px;font-size:12.5px' }, spinner(), busyLabel(host.state)) : null),
          h('div', { style: 'margin-top:10px' },
            kvGrid([
              [uiText('注册地址'), h('span', { style: 'display:inline-flex;align-items:center;gap:10px;flex-wrap:wrap' },
                // 完整显示（需要原样填入 AgentCore 的 MCP 地址），不使用会截断的复制组件
                h('span', { class: 'mono', translate: 'no', style: 'overflow-wrap:anywhere' }, address),
                h('button', { type: 'button', class: 'btn sm ghost', onclick: () => copyText(address).then(ok => toast(ok ? uiText('已复制注册地址') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')) }, uiText('复制地址')))],
              [uiText('安装令牌'), tokenArea],
            ])),
          host.error ? h('div', { class: 'red', role: 'alert', style: 'margin-top:10px;overflow-wrap:anywhere' }, uiText("启动失败：{0}", host.error)) : null,
          detailsBlock(uiText('就绪摘要'), readyBlock(host.ready) || h('span', { class: 'dim' }, uiText('启动后显示'))),
          detailsBlock(uiText('就绪检查报告'), probeBlock(host.probe) || h('span', { class: 'dim' }, uiText('尚未检查。启动时会自动检查一次，也可点击「重新检查」。'))),
          h('div', { style: 'display:flex;gap:8px;margin-top:10px' },
            isAdmin ? h('button', { class: 'btn sm ghost', onclick: async () => {
              try { await API.probeMcpHost(host.name); await refresh(); } catch (e) { toast(e.message || uiText('检查失败'), 'red'); }
            } }, uiText('重新检查')) : null,
            host.state === 'running' ? toolsBtn : null),
          toolsOut,
        ],
      });
    }

    function busyLabel(state) { return state === 'starting' ? uiText('正在启动…') : uiText('正在停止…'); }

    const el = h('div', null);
    el.append(panel({
      title: uiText('MCP 服务'),
      sub: uiText('重启后自动恢复已启用的服务。'),
      actions: [h('button', { class: 'btn sm ghost', onclick: () => refresh().catch(e => { status.hidden = false; status.textContent = uiText("刷新失败：{0}", e.message); }) }, uiText('刷新'))],
      body: [status, subtabBar, list],
    }));
    refresh().catch(e => { status.hidden = false; status.textContent = uiText("加载失败：{0}", e.message); });
    return el;
  }

  return { panel: hostPanel };
})();
