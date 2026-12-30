/* ============================================================
   视图：系统配置（数据源切换 / 连接管理 / 接入向导）
   ============================================================ */

/* ---------- 地域元数据（接入向导下拉选项） ---------- */
const AGENTCORE_REGIONS = [
  { id: 'cn-hangzhou', label: uiText('华东1（杭州）') },
  { id: 'cn-shanghai', label: uiText('华东2（上海）') },
  { id: 'cn-beijing', label: uiText('华北2（北京）') },
];

const FS_NODES = [uiText('待处理（开始节点）'), uiText('研发中（开发节点）'), uiText('测试中（测试节点）'), uiText('待发布（发布节点）'), uiText('已发布（完成节点）')];
// REQ-2026-1740：第 5 键 online→done（online 并入 done；映射值不变，纯 UI 词表，后端不消费 statusMap）
const FS_DEFAULT_MAP = {
  review: uiText('待处理（开始节点）'),
  dev: uiText('研发中（开发节点）'),
  test: uiText('测试中（测试节点）'),
  deploy: uiText('待发布（发布节点）'),
  done: uiText('已发布（完成节点）'),
};
const JIRA_NODES = ['Backlog', 'In Progress', 'In Review', 'Testing', 'Blocked', 'Done'];
// REQ-2026-1740：第 5 键 online→done（online 并入 done；映射值不变）
const JIRA_DEFAULT_MAP = {
  review: 'Backlog',
  dev: 'In Progress',
  test: 'Testing',
  deploy: 'In Review',
  done: 'Done',
};

/* 产线统一五状态（状态映射向导共用）；REQ-2026-1740：第 5 项 online→done（online 并入 done） */
const PROD_STAGES = [['review', uiText('待评审')], ['dev', uiText('研发中')], ['test', uiText('测试中')], ['deploy', uiText('待部署')], ['done', uiText('已完成')]];

/* 已连接后支持「配置」按钮重新编辑凭证的数据源 */
const CAN_EDIT = ['jira', 'tapd', 'gitlab', 'jenkins', 'codearts', 'feishu', 'gitea', 'forgejo'];

/* 多实例：BFF 集成列表缓存（key=系统类型，dto.name=实例名），供项目绑定弹窗构建实例下拉 */
let INTEGRATION_DTOS = [];

/* 云效多实例：BFF 云效实例（一个组织 = 一个命名实例）缓存；默认实例名 'default' 映射为无后缀的系统类型 provider */
let YUNXIAO_INSTANCES = [];
const YUNXIAO_KIND_KEY = { req: 'yunxiao', repo: 'codeup', cicd: 'flow' };
const YUNXIAO_SYSTEM_KEYS = ['yunxiao', 'codeup', 'flow'];
/** 云效实例名 → 某数据源 provider（默认实例无后缀；非默认 = 类型-实例名） */
function yunxiaoProviderOf(kind, name) {
  return name === 'default' ? YUNXIAO_KIND_KEY[kind] : YUNXIAO_KIND_KEY[kind] + '-' + name;
}

/* 系统配置管理平台共享的连接，资源选择留在对应产线。 */
const SETTINGS_TABS = [
  ['sources', uiText('数据源接入')],
  ['aliyun', uiText('阿里云凭证')],
];

function normalizeSettingsTab(focus) {
  if (!focus || ['providers', 'yunxiao', 'mcp'].includes(focus)) return 'sources';
  return SETTINGS_TABS.some(([k]) => k === focus) ? focus : 'aliyun';
}

/** 列表提示只使用接口返回的掩码。 */
function realNote(dto) {
  return dto.status === 'connected' ? dto.secretHint || '' : dto.lastError || '';
}

/** 同一实例只展示一次，多能力平台共享连接。云效由独立凭证接口提供。 */
function sourceDirectoryRows(integrations, instances, unavailable) {
  const products = [
    { id: 'yunxiao', label: uiText('云效'), kinds: ['req', 'repo', 'cicd'], instances },
    ...DB.integrations.map(it => ({
      ...it, kinds: INTEGRATION_CAPABILITIES[it.id] || [it.provKey],
      instances: integrations.filter(d => d.key === it.id && ['connected', 'error'].includes(d.status)),
    })),
  ];
  return products.flatMap(product => {
    const cloud = product.id === 'yunxiao';
    const missing = unavailable[cloud ? 'yunxiao' : 'integrations'];
    const rows = product.instances.length ? product.instances : [null];
    return rows.map((inst, i) => {
      const configured = cloud ? inst?.configured : inst?.status === 'connected';
      const status = missing ? uiText('读取失败') : configured ? (cloud ? uiText('已配置') : uiText('已连接'))
        : inst?.status === 'error' ? uiText('连接失败') : uiText('未接入');
      return { product, inst, first: i === 0, cloud, missing, configured, status };
    });
  });
}

function sourceDirectory(rows, kind) {
  const action = (text, label, onclick) => h('button', { type: 'button', class: 'source-action' + ([uiText('清除'), uiText('删除')].includes(text) ? ' destructive' : ''), 'aria-label': label, onclick }, text);
  return table({
    cols: [{ label: uiText('平台') }, { label: uiText('可用功能') }, { label: uiText('实例') }, { label: uiText('状态') }, { label: uiText('操作') }],
    rows: rows.filter(r => !kind || r.product.kinds.includes(kind)),
    render: ({ product, inst, first, cloud, missing, configured, status }) => {
      const op = product.options?.[0];
      const label = inst && (cloud && inst.name === 'default' ? uiText('默认组织') : inst.name);
      const details = !inst ? '' : cloud
        ? (inst.mode === 'central' ? uiText('中心版') : uiText('Region 版'))
        : (inst.lastTestedAt ? uiText("测试于 {0}", String(inst.lastTestedAt).replace('T', ' ').slice(0, 16)) : '');
      const hint = cloud && inst
        ? [inst.mode === 'central' ? inst.orgId : inst.apiBaseUrl, inst.usernameHint, inst.updatedAt].filter(Boolean).join('  ')
        : inst && realNote(inst);
      const actions = [];
      if (inst && !missing) {
        actions.push(action(configured ? uiText('编辑') : uiText('配置'), uiText("配置{0}实例 {1}", product.label, label), () =>
          cloud ? openYunxiaoCredential(inst) : editOption(product, product.provKey, op, inst.name)));
        if ((cloud && configured) || (!cloud && inst.name !== op.key)) actions.push(action(cloud ? uiText('清除') : uiText('删除'), uiText("{0}实例 {1}", (cloud ? uiText('清除') : uiText('删除')) + product.label, label), () =>
          cloud ? clearYunxiaoCredentialLocal(inst) : removeInstance(op, inst.name)));
      }
      if (!missing && first && (cloud || CAN_EDIT.includes(product.id))) {
        actions.push(action(inst ? uiText('添加实例') : uiText('接入'), uiText("{0}实例", (inst ? uiText('添加') : uiText('接入')) + product.label), () =>
          cloud ? openYunxiaoCredential(null, true) : editOption(product, product.provKey, op, null, true)));
      }
      return [
        h('strong', { id: cloud && first ? 'sec-yunxiao' : product.id === 'jenkins' && first ? 'sec-cicd-panel' : null }, product.label),
        product.kinds.map(k => KIND_LABEL[k]).join(HDLocale.listSeparator),
        inst ? h('span', { title: hint || null }, label, details ? h('small', null, details) : null) : null,
        h('span', { class: 'source-status' + (configured ? ' ready' : missing || inst?.status === 'error' ? ' failed' : ''), title: hint || null }, status),
        h('div', { class: 'source-actions' }, actions),
      ];
    },
  });
}

Views.settings = function (focus) {
  const initialTab = normalizeSettingsTab(focus);
  const query = currentQuery();
  const from = query.get('from');
  const project = currentProject();
  const returnKind = project && ['repo', 'cicd'].includes(from) && String(project.id) === query.get('project') ? from : null;
  const filters = [['', uiText('全部')], ['req', uiText('需求')], ['repo', uiText('代码库')], ['cicd', uiText('流水线')]];
  let kind = focus === 'providers' ? 'cicd' : filters.find(([k]) => k === query.get('kind'))?.[0] || '';
  const wrap = h('div', { class: 'settings-page' });
  let pendingMcp = focus === 'mcp';

  // 保留从产线进入时的返回路径，切换筛选不重建接入表单。
  function syncUrl(key) {
    const params = new URLSearchParams();
    if (kind) params.set('kind', kind);
    if (returnKind) {
      params.set('from', returnKind);
      params.set('project', project.id);
    }
    history.replaceState(null, '', '#/settings/' + key + (params.size ? '?' + params : ''));
  }

  // 每 tab 缓存 {state: loading|ready|error, el}：生命周期 = 视图单次挂载（D3）；
  // 懒建——非当前 tab 宿主首次激活前不创建、不进 document（AC3）；已建宿主 hidden 隐藏 keep-alive（AC5）
  const cache = {};
  let activeKey = null;

  const withSec = (el, id) => { el.id = id; el.style.scrollMarginTop = '12px'; return el; };
  const loadingHint = text => h('div', { class: 'dim', style: 'font-size:12.5px;padding:10px 0' }, spinner(), ' ' + text);
  const errorHint = (msg, retry) => h('div', { class: 'hint', style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:8px' },
    uiText("加载失败：{0}", msg), h('button', { class: 'btn sm ghost', onclick: retry }, uiText('重试')));

  const builders = {
    aliyun: async host => {
      const { credential } = await API.getAliyunCredential();
      host.append(aliyunCredentialPanel(credential));
    },
    sources: async host => {
      // 独立显示各接口的失败状态，避免把暂时读不到的实例当成尚未接入。
      const [integrations, cloud, providers] = await Promise.allSettled([
        API.listIntegrations(), API.getYunxiaoCredential(), API.getProviders(),
      ]);
      const unavailable = { integrations: integrations.status === 'rejected', yunxiao: cloud.status === 'rejected' };
      if (providers.status === 'fulfilled') state.provider = { ...state.provider, ...providers.value.providers };
      INTEGRATION_DTOS = integrations.value?.integrations || [];
      YUNXIAO_INSTANCES = cloud.value?.instances || [];
      if (!unavailable.integrations) registerInstanceKinds(INTEGRATION_DTOS);
      const rows = sourceDirectoryRows(INTEGRATION_DTOS, YUNXIAO_INSTANCES, unavailable);
      const directory = h('div', { class: 'source-directory' });
      const group = h('div', { class: 'source-filters', role: 'group', 'aria-label': uiText('按功能筛选平台') });
      const more = h('div', { class: 'source-services' });
      const projectLinks = h('div', { class: 'source-project' });
      function resourceLink(k) {
        const provider = projectInstance(k);
        const candidates = rows.filter(r => r.configured && r.product.kinds.includes(k));
        const choose = canManageProject(project) && candidates.length > 0;
        const active = candidates.some(r =>
          (r.cloud ? yunxiaoProviderOf(k, r.inst.name) : r.inst.name) === provider);
        const missing = provider && !active && !unavailable.integrations && !unavailable.yunxiao;
        const label = resourceSourceName(provider) + (missing ? uiText('（未连接）') : '');
        return h('div', { class: 'source-resource' },
          h('span', null, icon(k === 'repo' ? 'hd-repository' : 'hd-pipeline', 16), KIND_LABEL[k]),
          h('span', null, label),
          h('a', { href: '#' + projectResourcePath(project, k) + (choose ? '?choose=1' : ''),
            'aria-label': (choose ? uiText('选择') : uiText('查看')) + KIND_LABEL[k] }, choose ? uiText('选择') : uiText('查看')));
      }
      function filter(next) {
        kind = next;
        Array.from(group.children).forEach((el, i) => el.setAttribute('aria-pressed', String(filters[i][0] === kind)));
        directory.replaceChildren(sourceDirectory(rows, kind));
        more.hidden = kind === 'repo' || kind === 'cicd';
        projectLinks.hidden = !project || kind === 'req';
        if (!projectLinks.hidden) {
          projectLinks.replaceChildren(h('span', null, uiText('当前产线 '), h('strong', null, project.name)),
            ...['repo', 'cicd'].filter(k => !kind || kind === k).map(resourceLink));
        }
      }
      filters.forEach(([k, label]) => group.append(h('button', { type: 'button',
        onclick: () => { filter(k); syncUrl('sources'); } }, label)));
      const sourcesSec = h('section', { class: 'source-section' },
        h('div', { class: 'source-heading' },
          h('div', null, h('h2', null, uiText('平台连接')), h('p', null, uiText('连接由所有产线共用。代码库和流水线在各产线内选择。'))),
          group));
      const errors = [unavailable.yunxiao && uiText('云效实例'), unavailable.integrations && uiText('其他平台实例'), providers.status === 'rejected' && uiText('默认数据源')].filter(Boolean);
      if (errors.length) sourcesSec.append(errorHint(errors.join(HDLocale.listSeparator), () => buildTab('sources')));
      sourcesSec.append(directory, projectLinks);
      host.append(withSec(sourcesSec, 'sec-sources'), more);
      filter(kind);
      // 自定义通道和 MCP 服务仍在数据源页管理。保留节点，筛选切换不丢输入。
      const channels = withSec(customChannelsPanel(), 'sec-custom-channels');
      const mcp = withSec(McpHostView.panel(), 'sec-mcp');
      more.append(channels, mcp);
      if (pendingMcp && activeKey === 'sources') {
        pendingMcp = false;
        mcp.scrollIntoView({ block: 'start' });
      }
    },
  };
  const LOAD_TEXT = { aliyun: uiText('加载阿里云凭证…'), sources: uiText('加载数据源…') };

  function buildTab(key) {
    const entry = cache[key];
    const host = entry.el;
    entry.state = 'loading';
    host.innerHTML = '';
    // 局部加载态：数据到达（或失败降级）后移除，不阻塞 tab 条与页头交互
    const loadEl = LOAD_TEXT[key] ? loadingHint(LOAD_TEXT[key]) : null;
    if (loadEl) host.append(loadEl);
    Promise.resolve(builders[key](host)).then(() => {
      if (loadEl) loadEl.remove();
      entry.state = 'ready';
    }).catch(e => {
      // 失败不缓存（D3）：局部提示 + 重试；重试或下次激活重新拉取
      if (loadEl) loadEl.remove();
      entry.state = 'error';
      host.append(errorHint(e.message, () => buildTab(key)));
    });
  }

  function ensureHost(key) {
    if (cache[key]) return cache[key].el;
    const host = h('div', { role: 'tabpanel', id: 'settings-panel-' + key, 'aria-labelledby': 'settings-tab-' + key, hidden: true });
    cache[key] = { state: 'new', el: host };
    panelHost.append(host);
    return host;
  }

  // tab 条：复用 .tabs（style.css 零改动）；ARIA + roving tabindex 按 views-req-rounds.js 成熟先例
  const tabButtons = {};
  const tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': uiText('系统配置功能区'),
    onkeydown: e => {
      const keys = SETTINGS_TABS.map(([k]) => k);
      const idx = keys.indexOf(activeKey);
      let target = null;
      if (e.key === 'ArrowRight') target = keys[Math.min(idx + 1, keys.length - 1)];
      else if (e.key === 'ArrowLeft') target = keys[Math.max(idx - 1, 0)];
      else if (e.key === 'Home') target = keys[0];
      else if (e.key === 'End') target = keys[keys.length - 1];
      else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const focused = tablist.querySelector('[role="tab"]:focus');
        const k = focused ? focused.dataset.tabKey : activeKey;
        if (k) activateTab(k, { focus: true });
        return;
      }
      if (target) { e.preventDefault(); activateTab(target, { focus: true }); }
    } });
  SETTINGS_TABS.forEach(([key, label]) => {
    const btn = h('button', { type: 'button', role: 'tab', id: 'settings-tab-' + key,
      'aria-selected': 'false', 'aria-controls': 'settings-panel-' + key, tabindex: '-1',
      dataset: { tabKey: key }, onclick: () => activateTab(key) }, label);
    tabButtons[key] = btn;
    tablist.append(btn);
  });
  wrap.append(h('div', { class: 'settings-nav' }, tablist,
    returnKind ? h('a', { class: 'source-return', href: '#' + projectResourcePath(project, returnKind) },
      icon('hd-back', 16), uiText("返回「{0}」{1}", project.name, KIND_LABEL[returnKind])) : null));
  const panelHost = h('div', null);
  wrap.append(panelHost);

  /* 鼠标/键盘统一激活入口：更新选中态 → 懒建/显示宿主 → replaceState 原位同步 URL。
     不走 navigate()（hashchange→render() 整页重建会摧毁 keep-alive 并重复拉数，违反 AC5）；
     replaceState 仅改地址栏（REQ-2026-1527 先例）：刷新/复制到新标签页落同一 tab（AC6），不产生历史条目 */
  function activateTab(key, opts) {
    opts = opts || {};
    if (key === activeKey) return;
    activeKey = key;
    SETTINGS_TABS.forEach(([k]) => {
      const on = k === key;
      tabButtons[k].classList.toggle('on', on);
      tabButtons[k].setAttribute('aria-selected', String(on));
      tabButtons[k].tabIndex = on ? 0 : -1;
    });
    // keep-alive：已建宿主 hidden 隐藏（保留数据/DOM/未保存输入）；当前宿主懒建或直接显示
    Object.keys(cache).forEach(k => { cache[k].el.hidden = k !== key; });
    const host = ensureHost(key);
    host.hidden = false;
    const entry = cache[key];
    if (entry.state === 'new' || entry.state === 'error') buildTab(key);
    if (opts.updateUrl !== false) syncUrl(key);
    if (opts.focus) {
      tabButtons[key].focus();
      tabButtons[key].scrollIntoView({ inline: 'nearest', block: 'nearest' });
    }
  }

  // 首次挂载：仅激活初始 tab（URL 已携带语义，不改写；providers 深链保留原路径）
  activateTab(initialTab, { updateUrl: false });
  return wrap;
};
/* ---------- 需求 Webhook 回调（云效 / Jira 创建需求 → 落库 + 可选自动派发） ---------- */
function webhookDisplayName(source, instance) {
  if (source === 'yunxiao') return instance === 'default' ? uiText('默认组织（default）') : instance;
  return instance === source ? uiText("默认实例（{0}）", source) : instance;
}

// 从回调 URL 中解析 ?token= 后的值；不含 ?token= 返回 null（不覆盖 Secret）
function tokenFromUrl(url) {
  const s = String(url || '').trim();
  const i = s.indexOf('?token=');
  if (i < 0) return null;
  const head = s.slice(i + '?token='.length);
  const cut = head.search(/[&#]/);
  return cut < 0 ? head : head.slice(0, cut);
}

/* ---------- 自定义协议 Webhook 通道（REQ-2026-1750，设计 docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §9） ----------
   同一面板函数两处挂载：
   - 系统配置「数据源接入」tab（数据源卡片之后，REQ-2026-1786 迁入；原 REQ-2026-1750 设计 §9.1）：admin 全量通道；非 admin 回落当前产线视角；
   - 「配置产线 → Webhook 接入」TAB（项目视角 ?projectId=）：本产线通道，写操作按 canManageProject 门禁。
   通道 CRUD / 启用与自动入队开关即时生效（独立端点，不随产线弹窗 footer「保存」）；投递记录抽屉仅 admin 可见。 */

/** 通道名语法（与后端 CHANNEL_NAME / 白名单正则字符集一致） */
const CUSTOM_CHANNEL_NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** 新建通道默认映射模板（设计 §12.2 冒烟样例同构，配置者按真实协议改写） */
const CUSTOM_MAPPING_TEMPLATE = {
  event: { paths: ['$.event'], equals: ['issue.created'] },
  fields: {
    externalId: { paths: ['$.issue.id'] },
    code: { paths: ['$.issue.key'] },
    title: { paths: ['$.issue.summary'] },
    description: { paths: ['$.issue.description'] },
    priority: { paths: ['$.issue.priority'] },
    owner: { paths: ['$.issue.assignee'] },
    status: { paths: ['$.issue.status'] },
    locator: { paths: ['$.issue.project'] },
  },
  priorityMap: HDLocale.en ? { Urgent: 'P0', High: 'P1' } : { '紧急': 'P0', '高': 'P1' },
  statusMap: { 'Open': 'review', 'In Progress': 'dev' },
};

/** 样例载荷默认值（与模板配套，供「预览映射」dry-run） */
const CUSTOM_PAYLOAD_SAMPLE = {
  event: 'issue.created',
  issue: { id: '10001', key: 'ACME-10001', summary: uiText('测试需求'), description: uiText('<p>描述</p>'), priority: uiText('高'), assignee: uiText('张三'), status: 'Open', project: 'ACME-PROJ' },
};

/** 回调完整 URL 前缀（设计 §9.2，与既有云效/Jira/TAPD 同规则）：手动基地址优先（绝不二次叠加部署前缀），
    未配置回落当前 origin + 运行时部署前缀 */
function customWebhookBase(cfg) {
  const manual = String((cfg && cfg.publicBaseUrl) || '').trim();
  return manual || location.origin + API.basePath;
}

/** 行内紧凑开关（沿用 webhookInstanceFields 的 select 开关范式）：变更即回调，失败由调用方 toast + 刷新还原 */
function customToggleSelect(value, disabled, onChange) {
  const s = select({
    value: value ? 'on' : 'off', disabled,
    options: [{ value: 'off', label: uiText('关闭') }, { value: 'on', label: uiText('开启') }],
  });
  s.style.width = '76px';
  s.addEventListener('change', () => onChange(s.value === 'on'));
  return s;
}

/* 自动入队三态（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：
   off = 仅入库人工下发；team = 派发到默认团队（原「开启」）；rules = 按产线分流规则入队（未命中回落默认团队）。
   集成实例（云效/Jira/TAPD）与自定义通道共用同一组选项文案。 */
const AUTO_ENQUEUE_MODES = ['off', 'team', 'rules'];
const AUTO_ENQUEUE_MODE_OPTIONS = [
  { value: 'off', label: uiText('关闭（仅保存，人工下发）') },
  { value: 'team', label: uiText('开启：派发到默认团队') },
  { value: 'rules', label: uiText('开启：按分流规则入队') },
];
const AUTO_ENQUEUE_MODE_SHORT = { off: uiText('关闭'), team: uiText('默认团队'), rules: uiText('分流规则') };

/** 自动入队模式下拉（通道列表行内 / 表单）：值非法时按 off 回显 */
function autoEnqueueModeSelect(mode, disabled, onChange, compact) {
  const value = AUTO_ENQUEUE_MODES.indexOf(mode) !== -1 ? mode : 'off';
  const s = select({
    value, disabled,
    options: AUTO_ENQUEUE_MODE_OPTIONS.map(o => compact ? { value: o.value, label: AUTO_ENQUEUE_MODE_SHORT[o.value] } : o),
  });
  if (compact) s.style.width = '104px';
  s.addEventListener('change', () => onChange(s.value));
  return s;
}

/** 通道 DTO → 模式（旧后端缺 autoEnqueueMode 键时按布尔开关回退：true = team） */
function channelAutoEnqueueMode(ch) {
  if (ch && AUTO_ENQUEUE_MODES.indexOf(ch.autoEnqueueMode) !== -1) return ch.autoEnqueueMode;
  return ch && ch.autoEnqueue ? 'team' : 'off';
}

/** 通道管理面板。opts.projectId + opts.proj = 项目视角（Webhook 接入 TAB）；缺省 = 系统配置全局视角 */
function customChannelsPanel(opts) {
  opts = opts || {};
  let proj = opts.proj || null;
  let projectId = opts.projectId ? Number(opts.projectId) : null;
  let globalMode = false;
  if (!projectId) {
    if (Auth.isAdmin()) globalMode = true;
    else {
      // 非 admin 无全量列表权限（后端 403）：回落当前产线视角；无产线上下文 → 指引文案
      proj = proj || (typeof currentProject === 'function' ? currentProject() : null);
      if (proj) projectId = Number(proj.id);
    }
  }
  const canWrite = globalMode ? Auth.isAdmin() : canManageProject(proj);
  const host = h('div', null);

  async function refresh() {
    host.innerHTML = '';
    if (!projectId && !globalMode) {
      host.append(h('div', { class: 'hint' }, uiText('平台管理员可在此查看全部通道。产线管理员可在「产线管理 → 需求与规范 → Webhook 接入」中管理本产线通道。')));
      return;
    }
    const loadEl = h('div', { class: 'dim', style: 'font-size:12.5px;padding:10px 0' }, spinner(), uiText(' 加载自定义通道…'));
    host.append(loadEl);
    let items = [], err = null;
    try {
      const r = await API.listCustomChannels(globalMode ? undefined : projectId);
      items = r.items || [];
    } catch (e) { err = e.message; }
    // 回调基地址 best-effort：读取失败回落 origin + 部署前缀（与「需求平台」webhook 块回落口径一致）
    let base = location.origin + API.basePath;
    try { base = customWebhookBase(await API.getWebhookConfig()); } catch { /* 静默回落 */ }
    loadEl.remove();
    if (err) {
      host.append(h('div', { class: 'hint', style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
        uiText("加载失败：{0}", err), h('button', { class: 'btn sm ghost', onclick: () => refresh() }, uiText('重试'))));
      return;
    }
    if (!items.length) {
      host.append(emptyState(uiText('暂无自定义通道'), canWrite
        ? h('button', { class: 'btn sm primary', onclick: () => customChannelFormModal(null, { projectId, proj, base }, refresh) }, uiText('+ 新建通道'))
        : null));
      return;
    }
    const cols = [
      { label: uiText('通道'), w: '20%' },
      ...(globalMode ? [{ label: uiText('绑定项目'), w: '13%' }] : []),
      { label: 'Secret', w: '11%' },
      { label: uiText('启用'), w: '86px' },
      { label: uiText('自动入队'), w: '116px' },
      { label: uiText('回调地址（点击复制）') },
      { label: uiText('操作'), w: globalMode ? '200px' : '170px' },
    ];
    const rows = items.map(ch => {
      const patch = (body, okMsg) => API.updateCustomChannel(ch.name, body)
        .then(() => { toast(okMsg); refresh(); })
        .catch(e => { toast(uiText("操作失败：{0}", e.message), 'red'); refresh(); });
      const ops = [];
      if (Auth.isAdmin())
        ops.push(h('button', { class: 'btn sm ghost', onclick: () => customChannelDeliveriesDrawer(ch) }, icon('hd-history', 14), uiText('投递记录')));
      if (canWrite) {
        ops.push(h('button', { class: 'btn sm ghost', onclick: () => customChannelFormModal(ch, { projectId, proj, base }, refresh) }, icon('hd-edit', 14), uiText('编辑')));
        // 堆叠 modal 确认（同设计规范面板先例）：confirmDlg 的 closeAllModals 会把「配置产线」父弹窗一并关闭
        ops.push(h('button', { class: 'btn sm ghost danger', onclick: () => {
          const mm = modal({
            title: uiText('删除自定义通道'), width: 440,
            body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
              uiText("将删除通道「{0}」及其密钥与映射配置。已入库需求与投递记录保留；同名重建将续用幂等键。", ch.name)),
            footer: [
              h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
              h('button', { class: 'btn danger', onclick: () => {
                mm.close();
                API.deleteCustomChannel(ch.name)
                  .then(() => { toast(uiText("已删除通道 {0}", ch.name)); refresh(); })
                  .catch(e => toast(uiText("删除失败：{0}", e.message), 'red'));
              } }, uiText('确认删除')),
            ],
          });
        } }, icon('hd-trash', 14), uiText('删除')));
      }
      return [
        h('div', null,
          h('div', { class: 'strong' }, ch.displayName || ch.name),
          h('div', { class: 'mono dim', style: 'font-size:11.5px' }, ch.name)),
        ...(globalMode ? [h('span', { style: 'font-size:12.5px' }, ch.projectName || (uiText("项目 #{0}", ch.projectId)))] : []),
        h('span', { class: 'mono dim', style: 'font-size:12px', title: uiText('Secret 掩码（明文不回显）') }, ch.secretHint || '****'),
        customToggleSelect(ch.enabled, !canWrite, v => patch({ enabled: v }, v ? uiText("已启用通道 {0}", ch.name) : uiText("已停用通道 {0}", ch.name))),
        autoEnqueueModeSelect(channelAutoEnqueueMode(ch), !canWrite, v => {
          const label = AUTO_ENQUEUE_MODE_SHORT[v];
          patch({ autoEnqueueMode: v }, v === 'off' ? uiText('已关闭自动入队（仅入库）') : uiText("已设置自动入队：{0}{1}", label, (v === 'rules' ? uiText('（按产线分流规则，未命中回落默认团队）') : uiText('（仅新建需求入队）'))));
        }, true),
        copyChip(base + ch.path),
        h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, ...ops),
      ];
    });
    host.append(table({ cols, rows, render: r => r, empty: uiText('暂无自定义通道') }));
    host.append(h('div', { class: 'dim', style: 'font-size:12px;margin-top:8px;line-height:1.6' },
      uiText('只接收创建需求事件。外部 ID 相同的推送会更新已有需求。')));
  }

  refresh();
  return panel({
    title: [icon('hd-webhook', 16), uiText('自定义 Webhook 通道')],
    sub: globalMode ? uiText('全部产线') : uiText('本产线'),
    actions: [
      ...(canWrite ? [h('button', { class: 'btn sm primary', onclick: () => customChannelFormModal(null, { projectId, proj }, refresh) }, uiText('新建通道'))] : []),
      h('button', { class: 'btn sm ghost', onclick: () => refresh() }, icon('hd-refresh', 14), uiText('刷新')),
    ],
    body: [host],
  });
}

/** 新建/编辑通道弹窗（字段 ↔ CHANNEL_CREATE / CHANNEL_UPDATE 一一对应，设计 §9.1） */
function customChannelFormModal(existing, ctx, onSaved) {
  const isNew = !existing;
  ctx = ctx || {};
  const projects = DB.projects || [];
  const fixedProjectId = ctx.projectId ? Number(ctx.projectId) : null;

  const nameIn = input({ value: existing ? existing.name : '', placeholder: uiText('如 acme-itsm'), disabled: !!existing });
  const displayIn = input({ value: existing ? existing.displayName : '', placeholder: uiText('展示名（可选，≤64 字符）') });
  const projOptions = projects.map(p => ({ value: String(p.id), label: p.name + '（' + p.id + '）' }));
  const initProjectId = existing ? existing.projectId : fixedProjectId;
  if (initProjectId && !projOptions.some(o => o.value === String(initProjectId)))
    projOptions.unshift({ value: String(initProjectId), label: ((ctx.proj && ctx.proj.name) || uiText('项目')) + '（' + initProjectId + '）' });
  const projSel = select({
    value: initProjectId ? String(initProjectId) : '',
    disabled: !!existing || !!fixedProjectId,
    options: [{ value: '', label: uiText('请选择绑定项目') }, ...projOptions],
  });

  // Secret：password 输入 + 显隐眼睛 + 客户端随机生成（32 位 hex，crypto.getRandomValues；服务端永不回显明文）
  const secretIn = input({ type: 'password', placeholder: isNew ? uiText('≥8 位；可点「随机生成」') : uiText('留空保留原值；填写则更新（≥8 位）') });
  let secretShown = false;
  const secretEye = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('显示/隐藏 Secret'), 'aria-label': uiText('显示 Secret'),
    onmousedown: e => e.preventDefault(),
    onclick: () => {
      secretShown = !secretShown;
      secretIn.type = secretShown ? 'text' : 'password';
      secretEye.replaceChildren(icon(secretShown ? 'hd-eye-off' : 'hd-eye', 16));
      secretEye.setAttribute('aria-label', secretShown ? uiText('隐藏 Secret') : uiText('显示 Secret'));
    },
  }, icon('hd-eye', 16));
  const genBtn = h('button', { type: 'button', class: 'btn sm ghost', onclick: () => {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    secretIn.value = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
    // 生成后明示明文便于复制到第三方系统（眼睛状态同步）
    secretShown = true; secretIn.type = 'text';
    secretEye.replaceChildren(icon('hd-eye-off', 16));
    secretEye.setAttribute('aria-label', uiText('隐藏 Secret'));
  } }, icon('hd-key', 14), uiText('随机生成'));
  const secretWrap = h('div', { style: 'display:flex;gap:8px;align-items:center' },
    h('div', { class: 'pwd-wrap', style: 'flex:1' }, secretIn, secretEye), genBtn);

  // 映射规则 JSON 编辑器 + 样例载荷 + 预览（dry-run）
  const mapIn = textarea({ rows: 12, placeholder: uiText('映射规则 JSON（MAPPING 契约）') });
  mapIn.value = JSON.stringify(existing ? existing.mapping : CUSTOM_MAPPING_TEMPLATE, null, 2);
  mapIn.style.fontFamily = 'var(--font-mono)';
  mapIn.style.fontSize = '12px';
  const payloadIn = textarea({ rows: 6, placeholder: uiText('样例载荷 JSON（第三方系统推送的原始报文）') });
  payloadIn.value = JSON.stringify(CUSTOM_PAYLOAD_SAMPLE, null, 2);
  payloadIn.style.fontFamily = 'var(--font-mono)';
  payloadIn.style.fontSize = '12px';
  const previewHost = h('div', null);
  const previewBtn = h('button', { type: 'button', class: 'btn sm', disabled: isNew, onclick: async () => {
    let payload, mapping;
    try { payload = JSON.parse(payloadIn.value); } catch (e) { toast(uiText('样例载荷不是合法 JSON'), 'red'); return; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { toast(uiText('样例载荷须为 JSON 对象'), 'red'); return; }
    try { mapping = JSON.parse(mapIn.value); } catch (e) { toast(uiText('映射规则不是合法 JSON，无法预览'), 'red'); return; }
    previewBtn.disabled = true;
    previewHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px;padding:6px 0' }, spinner(), uiText(' 预览中…')));
    try {
      // 编辑稿未保存时以当前 mapping 覆盖预览（设计 §9.1）；后端零写入
      const r = await API.previewCustomChannel(existing.name, { payload, mapping });
      previewHost.replaceChildren(customPreviewResult(r));
    } catch (e) {
      previewHost.replaceChildren();
      toast(uiText("预览失败：{0}", e.message), 'red');
    } finally { previewBtn.disabled = false; }
  } }, icon('hd-inspect', 14), uiText('预览映射'));

  const locatorIn = input({ value: existing ? (existing.locatorValue || '') : '', placeholder: uiText('期望 locator 值（可选）') });
  const aeSel = autoEnqueueModeSelect(existing ? channelAutoEnqueueMode(existing) : 'off', false, () => {});
  const enSel = select({
    value: !existing || existing.enabled ? 'on' : 'off',
    options: [{ value: 'on', label: uiText('启用（接收推送）') }, { value: 'off', label: uiText('停用（推送一律 401）') }],
  });

  const dlg = modal({
    title: isNew ? uiText('新建自定义通道') : uiText("编辑自定义通道 · {0}", existing.name), width: 660,
    body: h('div', { style: 'display:flex;flex-direction:column;gap:10px' },
      field({ label: uiText('通道名'), required: true, control: nameIn,
        hint: uiText('小写字母/数字/短横线，1–32 位且以字母或数字开头；创建后不可改（回调 URL 路径段 = 通道名）') }),
      field({ label: uiText('展示名'), control: displayIn }),
      field({ label: uiText('绑定项目'), required: true, control: projSel,
        hint: uiText('推送的需求落入该项目；创建后不可改绑（改绑 = 删除重建，避免已入库需求来源归属漂移）') }),
      field({ label: uiText('Secret（回调验签 token）'), required: isNew, control: secretWrap,
        hint: isNew ? uiText('第三方系统推送时以请求头 X-Webhook-Token 携带；服务端加密存储，绝不回显明文') : uiText('留空保留原值；填写则更新（≥8 位）') }),
      field({ label: uiText('映射规则（JSON）'), required: true, control: mapIn,
        hint: uiText('JSONPath-lite 路径：$.a.b、$[0]、$["a.b"]（不支持通配/过滤/递归）；event 须配 equals/contains 之一或 allowMissing=true；fields.externalId 必填；priorityMap 值 ∈ P0/P1/P2，statusMap 值 ∈ review/dev/test/deploy/done/cancelled') }),
      field({ label: uiText('样例载荷（JSON）'), control: payloadIn, hint: uiText('供「预览映射」dry-run 使用，不入库') }),
      h('div', { style: 'display:flex;align-items:center;gap:10px' },
        previewBtn,
        isNew ? h('span', { class: 'hint' }, uiText('通道保存后可预览映射（预览端点按通道名定位）')) : null),
      previewHost,
      field({ label: uiText('期望 locator 值'), control: locatorIn,
        hint: uiText('可选：配置后载荷提取的 locator 必须等于此值，否则跳过入库；留空 = 不校验（编辑时清空 = 清除校验）') }),
      field({ label: uiText('自动入队'), control: aeSel, hint: uiText("默认关闭：创建需求仅入库，由人工「发送需求队列」再下发；「按分流规则入队」按绑定项目既有的分流规则进入对应流程，未命中回落默认团队") }),
      field({ label: uiText('启用状态'), control: enSel })),
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: async e => {
        const btn = e.currentTarget;
        const name = nameIn.value.trim();
        if (isNew && !CUSTOM_CHANNEL_NAME_RE.test(name)) { toast(uiText('通道名仅允许小写字母、数字、短横线，1–32 位且以字母或数字开头'), 'red'); return; }
        const projectId = Number(projSel.value);
        if (isNew && (!Number.isInteger(projectId) || projectId <= 0)) { toast(uiText('请选择绑定项目'), 'red'); return; }
        const secret = secretIn.value.trim();
        if (isNew && secret.length < 8) { toast(uiText('Secret 至少 8 位（可点「随机生成」）'), 'red'); return; }
        if (!isNew && secret && secret.length < 8) { toast(uiText('新 Secret 至少 8 位；留空则保留原值'), 'red'); return; }
        let mapping;
        try { mapping = JSON.parse(mapIn.value); } catch (err) { toast(uiText('映射规则不是合法 JSON'), 'red'); return; }
        if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) { toast(uiText('映射规则须为 JSON 对象'), 'red'); return; }
        const locator = locatorIn.value.trim();
        btn.disabled = true;
        try {
          if (isNew) {
            const body = { name, projectId, secret, mapping, displayName: displayIn.value.trim(),
              autoEnqueueMode: aeSel.value, enabled: enSel.value === 'on' };
            if (locator) body.locatorValue = locator;
            await API.createCustomChannel(body);
          } else {
            // CHANNEL_UPDATE：name/projectId 不可变字段不携带；secret 留空 = 保留原值；locatorValue null = 清除校验
            const body = { displayName: displayIn.value.trim(), mapping, locatorValue: locator || null,
              autoEnqueueMode: aeSel.value, enabled: enSel.value === 'on' };
            if (secret) body.secret = secret;
            await API.updateCustomChannel(existing.name, body);
          }
          dlg.close(); toast(isNew ? uiText('通道已创建') : uiText('通道已更新')); onSaved && onSaved();
        } catch (err) { toast(uiText("保存失败：{0}", err.message), 'red'); }
        finally { btn.disabled = false; }
      } }, uiText('保存')),
    ],
  });
}

/** 映射预览结果渲染（设计 §4.3 响应：classification 徽标 / fields 表格 / wouldInsert / wouldEnqueue / skipReason） */
function customPreviewResult(r) {
  const CLS_META = {
    'create': [uiText('创建类'), 'green'],
    'non-create': [uiText('非创建事件'), 'gray'],
    'missing-event': [uiText('缺少事件类型'), 'amber'],
    'invalid': [uiText('提取失败'), 'red'],
  };
  const cls = CLS_META[r.classification] || [r.classification || uiText('未知'), 'gray'];
  const f = r.fields || {};
  const FIELD_LABELS = [
    ['externalId', uiText('外部 ID')], ['code', uiText('外部编号')], ['title', uiText('标题')], ['description', uiText('描述')],
    ['priority', uiText('优先级')], ['owner', uiText('负责人')], ['statusName', uiText('状态')], ['locator', uiText('项目定位')],
  ];
  return h('div', { style: 'border:1px dashed var(--border-strong);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      badge(cls[0], cls[1]),
      h('span', { class: 'mono dim', style: 'font-size:12px' }, uiText("事件值：{0}", (r.eventType || uiText('（缺失）')))),
      badge(r.wouldInsert ? uiText('将新建需求') : uiText('不新建'), r.wouldInsert ? 'green' : 'gray'),
      badge(r.wouldEnqueue ? uiText('将自动入队') : uiText('不入队'), r.wouldEnqueue ? 'blue' : 'gray')),
    r.existingRequirementId ? h('div', { class: 'hint' }, uiText("已存在需求 #{0}（同一外部 ID 重复推送将走更新，不重复入队）", r.existingRequirementId)) : null,
    r.skipReason ? h('div', { style: 'font-size:12.5px;color:var(--failed-fg)' }, r.skipReason) : null,
    h('table', { class: 'tbl', style: 'font-size:12px' },
      h('tbody', null, FIELD_LABELS.map(([k, label]) => h('tr', null,
        h('td', { style: 'width:80px;color:var(--ink-3);padding:5px 8px' }, label),
        h('td', { class: 'mono', style: 'padding:5px 8px;word-break:break-all', title: String(f[k] == null ? '' : f[k]) },
          f[k] == null || f[k] === '' ? '—' : String(f[k])))))));
}

/** 投递记录抽屉（仅 admin，设计 §9.1）：source=custom + instance=通道名；handleStatus 筛选 + rawPayload 展开 + nextBefore 翻页 */
function customChannelDeliveriesDrawer(ch) {
  const filterSel = select({
    value: '',
    options: [{ value: '', label: uiText('全部状态') }, { value: 'ok', label: uiText('ok（成功）') }, { value: 'skipped', label: uiText('skipped（跳过）') }, { value: 'error', label: uiText('error（失败）') }],
  });
  filterSel.style.width = '150px';
  const listHost = h('div', null);
  const moreBtn = h('button', { class: 'btn sm ghost', style: 'display:none', onclick: () => load(false) }, uiText('加载更多'));
  let nextBefore = null;
  let loading = false;

  function deliveryRow(d) {
    const STATUS_META = { ok: ['ok', 'green'], skipped: ['skipped', 'gray'], error: ['error', 'red'] };
    const st = STATUS_META[d.handleStatus] || [d.handleStatus, 'gray'];
    return h('div', { style: 'padding:10px 0;border-bottom:1px dashed var(--line)' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        h('span', { class: 'mono dim', style: 'font-size:12px' }, '#' + d.id),
        badge(st[0], st[1]),
        h('span', { class: 'mono', style: 'font-size:12.5px' }, d.eventType || '—'),
        h('span', { class: 'dim', style: 'font-size:12px' }, fmtQueueTime(d.createdAt)),
        h('div', { class: 'spacer' }),
        d.requirementId ? h('button', { class: 'btn sm ghost', onclick: () => {
          drawer.close();
          navigate(reqDetailPath({ id: d.requirementId, projectId: d.projectId }));
        } }, icon('hd-requirements', 14), uiText('查看需求')) : null),
      h('div', { style: 'font-size:12px;color:var(--ink-2);margin-top:4px;display:flex;gap:12px;flex-wrap:wrap' },
        h('span', null, uiText("外部 ID：{0}", (d.externalId || '—'))),
        h('span', null, uiText("来源地址：{0}", (d.senderAddr || '—'))),
        d.projectId ? h('span', null, uiText("项目 #{0}", d.projectId)) : null),
      d.error ? h('div', { style: 'font-size:12px;color:var(--failed-fg);margin-top:4px' }, d.error) : null,
      h('details', { style: 'margin-top:6px' },
        h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--ink-3)' }, uiText('原始载荷')),
        h('pre', { class: 'mono', style: 'max-height:260px;overflow:auto;background:var(--subtle);padding:8px;border-radius:8px;font-size:11.5px;margin:6px 0 0;white-space:pre-wrap;word-break:break-all' },
          JSON.stringify(d.rawPayload, null, 2))));
  }

  async function load(reset) {
    if (loading) return;
    loading = true;
    if (reset) { nextBefore = null; listHost.innerHTML = ''; }
    const loadEl = h('div', { class: 'dim', style: 'font-size:12.5px;padding:8px 0' }, spinner(), uiText(' 加载投递记录…'));
    listHost.append(loadEl);
    try {
      const q = { source: 'custom', instance: ch.name, limit: 20 };
      if (filterSel.value) q.handleStatus = filterSel.value;
      if (!reset && nextBefore) q.before = nextBefore;
      const r = await API.listWebhookDeliveries(q);
      loadEl.remove();
      (r.items || []).forEach(d => listHost.append(deliveryRow(d)));
      nextBefore = r.nextBefore;
      moreBtn.style.display = nextBefore ? '' : 'none';
      if (!listHost.children.length) listHost.append(emptyState(uiText('暂无投递记录')));
    } catch (e) {
      loadEl.remove();
      toast(uiText("投递记录加载失败：{0}", e.message), 'red');
    } finally { loading = false; }
  }
  filterSel.addEventListener('change', () => load(true));

  const drawer = Drawer({
    title: uiText("投递记录 · {0}", (ch.displayName || ch.name)), width: 640,
    body: [
      h('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:8px' },
        h('span', { class: 'hint' }, uiText('处理状态')), filterSel,
        h('span', { class: 'dim', style: 'font-size:12px' }, 'source=custom · instance=' + ch.name)),
      listHost,
      h('div', { style: 'padding:10px 0;text-align:center' }, moreBtn),
    ],
  });
  load(true);
  return drawer;
}

/* 「配置产线 → Webhook 接入」TAB 的自定义通道块（项目视角）：通道操作即时生效，
   不随弹窗 footer「保存」按钮（同设计规范 TAB 先例）；「保存」仅保存 Webhook 接入绑定 */
function customChannelsSection(proj) {
  return h('div', null,
    h('h4', { class: 'fm-sec' }, uiText('自定义 Webhook 通道')),
    h('div', { class: 'hint', style: 'margin-bottom:8px' }, uiText('通道的新建/编辑/开关/删除即时生效，不随下方「保存」按钮；「保存」仅保存上方需求平台绑定。')),
    customChannelsPanel({ projectId: proj.id, proj }));
}

function webhookInstanceFields(source, instance, autoEnqueue, initialSecret, onSecretInput) {
  const secret = input({ type: 'password', placeholder: uiText('留空保留已存 Secret；填写则更新'), value: initialSecret || '' });
  if (onSecretInput) onSecretInput(secret);
  let secretShown = false;
  const secretEye = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('显示/隐藏 Secret'), 'aria-label': uiText('显示 Secret'),
    onmousedown: e => e.preventDefault(),
    onclick: () => {
      secretShown = !secretShown;
      secret.type = secretShown ? 'text' : 'password';
      secretEye.replaceChildren(icon(secretShown ? 'hd-eye-off' : 'hd-eye', 16));
      secretEye.setAttribute('aria-label', secretShown ? uiText('隐藏 Secret') : uiText('显示 Secret'));
    },
  }, icon('hd-eye', 16));
  const secretWrap = h('div', { class: 'pwd-wrap' }, secret, secretEye);
  const toggle = select({
    value: AUTO_ENQUEUE_MODES.indexOf(autoEnqueue[instance]) !== -1 ? autoEnqueue[instance] : 'off',
    options: AUTO_ENQUEUE_MODE_OPTIONS,
  });

  // 改动追踪：仅当用户改过才回写，避免「配置数据源」保存时误覆盖全局配置
  let secretDirty = false;
  secret.addEventListener('input', () => { secretDirty = true; });
  let toggleDirty = false;
  toggle.addEventListener('change', () => { toggleDirty = true; });

  const row = h('div', { style: 'display:flex;flex-wrap:wrap;align-items:flex-start;gap:12px;padding:8px 0;border-bottom:1px dashed var(--line)' });
  row.append(
    h('div', { style: 'min-width:180px' },
      field({ label: uiText('实例 / 组织'), control: input({ value: webhookDisplayName(source, instance), disabled: true }) })),
    h('div', { style: 'min-width:240px;flex:1' },
      field({ label: 'Webhook Secret', control: secretWrap,
        hint: uiText("需与 {0} 端配置的 Secret 一致（仅校验，不显示明文）", ((SRC_META[source] || {}).name || source)) })),
    h('div', { style: 'min-width:260px' },
      field({ label: uiText('自动入队'), control: toggle,
        hint: uiText("关闭：需求只保存，由人工下发；默认团队：新需求自动派发到本产线第一个 Agent 团队；分流规则：新需求按产线既有分流规则进入对应流程，没有命中规则时派发到默认团队") })),
  );

  return {
    el: row,
    secretEl: secret,
    /** 外部（如回调 URL 的 ?token=）改动 Secret 后调用，将其纳入保存 */
    markSecretDirty: () => { secretDirty = true; },
    save: async () => {
      const payload = {};
      if (secretDirty && secret.value.trim()) payload.secret = secret.value.trim();
      if (toggleDirty) payload.autoEnqueueMode = toggle.value;
      if (!Object.keys(payload).length) return;
      await API.saveWebhookConfig(instance, payload);
    },
  };
}

/* 云效 Projex Webhook 字段块（Webhook 回调地址 + 实例/组织 + Webhook Secret + 自动派发）。
 * 已从系统配置迁移至「配置产线 → Webhook 接入」TAB；返回 { el, save }，el 为可嵌入 TAB 内容的容器，
 * save() 由弹窗 footer「保存」按钮统一调用（仅回写用户改过的字段，见 webhookInstanceFields）。
 * REQ-2026-1787：可选第三参 modeFilter（'region' | 'central' | 缺省）按 YunxiaoInstanceDto.mode 过滤实例行
 * （纯前端过滤，零后端改动）；缺省行为逐字不变（default + 全部实例）。中心版实例集不含 default
 * （存量无 mode 缺省按 region 解读，与后端一致），URL 只读 + 复制、无固定 token 联动。 */
function yunxiaoWebhookBlock(autoEnqueue, baseUrl, modeFilter) {
  const yxInsts = YUNXIAO_INSTANCES || [];
  const yxOrgs = modeFilter === 'central'
    ? yxInsts.filter(i => i.mode === 'central').map(i => i.name)
    : modeFilter === 'region'
      ? ['default', ...yxInsts.filter(i => i.mode !== 'central' && i.name !== 'default').map(i => i.name)]
      : ['default', ...yxInsts.map(i => i.name).filter(n => n !== 'default')];
  const isCentral = modeFilter === 'central';
  // REQ-2026-1519：前缀只追加在 origin 回落分支；已配置基地址（baseUrl）原样使用，绝不二次叠加
  // REQ-2026-1787 合并适配：旧全局公网基地址缓存项已被 REQ-2026-1786 删除，base 链与 main 侧一致
  const base = (baseUrl || location.origin + API.basePath).trim().replace(/\/+$/, '');
  let yxToken = '';
  let yxSecretInput = null;   // 默认组织的 Secret 输入框引用（URL token 变化时同步）

  // REQ-2026-1787：中心版 URL 只读（不带 ?token=）；Region/缺省路径可编辑 ?token= 逐字保留
  const hookUrl = input(isCentral
    ? { value: base + '/api/webhooks/yunxiao', disabled: true }
    : { value: base + '/api/webhooks/yunxiao?token=' + yxToken });
  const copyBtn = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('拷贝回调地址'), 'aria-label': uiText('拷贝回调地址'),
    onclick: async () => {
      const url = hookUrl.value.trim();
      if (!url) { toast(uiText('回调地址为空'), 'red'); return; }
      if (!isCentral && !tokenFromUrl(url)) { toast(uiText('请先在地址中填写 Webhook 密钥'), 'red'); return; }
      const ok = await copyText(url);
      toast(ok ? uiText('回调地址已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
  }, icon('hd-copy', 16));
  const hookWrap = h('div', { class: 'pwd-wrap' }, hookUrl, copyBtn);

  const fields = yxOrgs.map(name => {
    const isDefault = name === 'default';
    const f = webhookInstanceFields('yunxiao', name, autoEnqueue,
      isDefault ? yxToken : '',
      isDefault ? (el => { yxSecretInput = el; }) : null);
    return { isDefault, f };
  });
  // REQ-2026-1787：中心版不注册 token 联动（实例集不含 default，联动本无落点）；Region/缺省逐字保留
  if (!isCentral) hookUrl.addEventListener('input', () => {
    const t = tokenFromUrl(hookUrl.value);
    if (t === null) return;   // 无 ?token= 时不动 Secret
    yxToken = t;
    if (yxSecretInput) yxSecretInput.value = t;
    const def = fields.find(x => x.isDefault);
    if (def) def.f.markSecretDirty();   // 改动回调 URL 的 token → 默认组织 Secret 需落库
  });

  const box = h('div', null);
  box.append(
    field({ label: uiText('Webhook 回调地址'), control: hookWrap,
      hint: isCentral
        ? uiText('多实例共用同一 URL：在云效控制台配置时将所选实例的 Webhook Secret 填入 ?token=（或 X-Yunxiao-Token 头），后端凭 Secret 归属实例。')
        : uiText('在 ?token= 后填写随机密钥，保存后将完整地址配置到云效 Projex。已保存的密钥不回显，留空保留原值。') }),
    ...fields.map(x => x.f.el),
  );
  return { el: box, save: () => Promise.all(fields.map(x => x.f.save())) };
}

/* Jira Webhook 字段块（Webhook 回调地址 + 实例/组织 + Webhook Secret + 自动派发）。
 * 已从系统配置迁移至「配置产线 → Webhook 接入」TAB（REQ-2026-1690，仿 yunxiaoWebhookBlock）；
 * 返回 { el, save }，save() 由弹窗 footer「保存」按钮统一调用（仅回写用户改过的字段）。
 * Jira 无 URL token 联动：不解析 ?token=、无固定 token，Secret 由用户自行填写。 */
function jiraWebhookBlock(autoEnqueue, baseUrl) {
  const jiraInsts = INTEGRATION_DTOS.filter(d => d.key === 'jira').map(d => d.name);
  const insts = jiraInsts.length ? jiraInsts : ['jira'];   // 无接入实例回落默认实例单行
  // REQ-2026-1519：前缀只追加在 origin 回落分支；已配置基地址（baseUrl）原样使用，绝不二次叠加
  const base = (baseUrl || location.origin + API.basePath).trim().replace(/\/+$/, '');

  // 回调地址只读展示 + 复制（Jira 无 ?token= 编辑需求，区别于云效块的可编辑输入）
  const hookUrl = input({ value: base + '/api/webhooks/jira', disabled: true });
  const copyBtn = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('拷贝回调地址'), 'aria-label': uiText('拷贝回调地址'),
    onclick: async () => {
      const url = hookUrl.value.trim();
      if (!url) { toast(uiText('回调地址为空'), 'red'); return; }
      const ok = await copyText(url);
      toast(ok ? uiText('回调地址已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
  }, icon('hd-copy', 16));
  const hookWrap = h('div', { class: 'pwd-wrap' }, hookUrl, copyBtn);

  // 按实例逐行：initialSecret 恒 ''（Secret 不回显）；onSecretInput 恒 null（无 URL 联动）
  const fields = insts.map(name => webhookInstanceFields('jira', name, autoEnqueue, '', null));

  const box = h('div', null);
  box.append(
    // 图 1 标题旁说明原文（逐字，设计契约 §3）
    h('p', { class: 'hint', style: 'margin:0 0 8px' },
      uiText('Jira 创建 Issue 时推送（jira:issue_created，Bug 类不进入需求队列）；多实例共用同一 URL，凭 Secret 区分')),
    field({ label: uiText('Webhook 回调地址'), control: hookWrap,
      hint: uiText('在 Jira 控制台 → Webhook 中配置此 URL（POST）。') }),
    ...fields.map(f => f.el),
  );
  return { el: box, save: () => Promise.all(fields.map(f => f.save())) };
}

/* TAPD Webhook 字段块（Webhook 回调地址 + 实例/组织 + Webhook Secret + 自动派发）。
 * 已从系统配置迁移至「配置产线 → Webhook 接入」TAB（REQ-2026-1695，仿 jiraWebhookBlock）；
 * 返回 { el, save }，save() 由弹窗 footer「保存」按钮统一调用（仅回写用户改过的字段）。
 * TAPD 无 URL token 联动：验签为 ?token= / X-Webhook-Token 头 / 载荷 secret 三选一，无固定 token，Secret 由用户自行填写。 */
function tapdWebhookBlock(autoEnqueue, baseUrl) {
  const tapdInsts = INTEGRATION_DTOS.filter(d => d.key === 'tapd').map(d => d.name);
  const insts = tapdInsts.length ? tapdInsts : ['tapd'];   // 无接入实例回落默认实例单行
  // REQ-2026-1519：前缀只追加在 origin 回落分支；已配置基地址（baseUrl）原样使用，绝不二次叠加
  const base = (baseUrl || location.origin + API.basePath).trim().replace(/\/+$/, '');

  // 回调地址只读展示 + 复制（TAPD 无 ?token= 编辑需求，区别于云效块的可编辑输入）
  const hookUrl = input({ value: base + '/api/webhooks/tapd', disabled: true });
  const copyBtn = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('拷贝回调地址'), 'aria-label': uiText('拷贝回调地址'),
    onclick: async () => {
      const url = hookUrl.value.trim();
      if (!url) { toast(uiText('回调地址为空'), 'red'); return; }
      const ok = await copyText(url);
      toast(ok ? uiText('回调地址已复制') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
  }, icon('hd-copy', 16));
  const hookWrap = h('div', { class: 'pwd-wrap' }, hookUrl, copyBtn);

  // 按实例逐行：initialSecret 恒 ''（Secret 不回显）；onSecretInput 恒 null（无 URL 联动）
  const fields = insts.map(name => webhookInstanceFields('tapd', name, autoEnqueue, '', null));

  const box = h('div', null);
  box.append(
    // 图 1 标题旁说明原文（逐字，设计契约 §3）
    h('p', { class: 'hint', style: 'margin:0 0 8px' },
      uiText('TAPD 创建需求（story）时推送；凭 Secret 区分实例，收需求 ID 后回源取详情')),
    field({ label: uiText('Webhook 回调地址'), control: hookWrap,
      hint: uiText('在 TAPD 控制台 → Webhook 中配置此 URL（POST）。') }),
    ...fields.map(f => f.el),
  );
  return { el: box, save: () => Promise.all(fields.map(f => f.save())) };
}

/* ---------- 项目 CRUD + 数据源绑定（项目列表页复用） ---------- */
const PROV_NAME = {
  req:   { jira: 'Jira', tapd: 'TAPD', yunxiao: uiText('云效 Projex'), feishu: uiText('飞书项目') },
  repo:  { codeup: uiText('云效 Codeup'), gitlab: 'GitLab', codearts: uiText('华为 CodeArts'), gitea: 'Gitea', forgejo: 'Forgejo' },
  cicd:  { flow: uiText('云效 Flow'), jenkins: 'Jenkins', codearts: uiText('华为 CodeArts') },
  agent: { agentcore: 'AgentCore' },
};
const KIND_LABEL = { req: uiText('需求'), repo: uiText('代码库'), cicd: uiText('流水线'), agent: 'Agent' };

/* 项目绑定下拉的可选项：取该类别全部已接入实例（value=实例名）。
 * 云效多实例：codeup/flow/yunxiao 系统类型不在集成表中登记，按云效实例列表展开出 codeup[-org]/flow[-org]/yunxiao[-org]。
 * REQ-2026-1037：不再回落静态系统类型——无真实实例时返回空数组，由调用方展示空态指引；
 * agent 类别特例（HD-WS-004）：无任何 AgentCore 实例但平台共享阿里云 AK/SK 已配置时，
 * 提供唯一默认选项（此时默认绑定真实可用，健康判定 A2 绿，不得显示空态或「实例不存在」）。 */
function providerOptions(kind, opts) {
  // 套件型集成（CodeArts）按能力映射同时出现在代码库/流水线下拉；其余系统仍按 category 归类
  // REQ-2026-1709：req 下拉前端过滤 feishu 占位集成（DB 行与系统配置页入口保留，D4）
  const dtos = INTEGRATION_DTOS.filter(d => integrationSupports(d, kind) && !YUNXIAO_SYSTEM_KEYS.includes(d.key)
    && !(kind === 'req' && d.key === 'feishu'));
  const base = dtos.map(d => ({
    value: d.name,
    label: d.displayName + (d.name !== d.key ? ' · ' + d.name : '') + (d.status === 'connected' ? '' : uiText('（未连接）')),
  }));
  // REQ-2026-1709：无 tapd 实例时补「TAPD 项目（未连接）」占位（替换原飞书占位语义）；
  // 有真实实例时沿用上方 displayName 选项命名，不追加占位
  if (kind === 'req' && !dtos.some(d => d.key === 'tapd'))
    base.push({ value: 'tapd', label: uiText('TAPD 项目（未连接）') });
  const yxKind = YUNXIAO_KIND_KEY[kind];
  const yxOpts = yxKind ? (YUNXIAO_INSTANCES || []).map(i => ({
    value: yunxiaoProviderOf(kind, i.name),
    label: PROV_NAME[kind][yxKind] + (i.name === 'default' ? '' : ' · ' + i.name) + (i.configured ? '' : uiText('（未配置）')),
  })) : [];
  const merged = [...base, ...yxOpts];
  if (merged.length) return merged;
  if (kind === 'agent' && opts && opts.aliyunSharedConfigured)
    return [{ value: 'agentcore', label: uiText('AgentCore · 默认（平台共享凭证）') }];
  return [];
}

/** 项目行内的数据源显示（默认实例只显示系统名，多实例附实例名） */
function sourceLabel(kind, provider) {
  if (!provider) return '—';
  const kindMap = PROV_NAME[kind] || {};
  const label = kindMap[provider] || kindMap[srcKindOf(provider)];
  return label ? (provider in kindMap ? label : label + ' · ' + provider) : provider;
}

async function openProjectForm(proj) {
  const isEdit = !!proj;
  const me = Auth.currentUser();
  const nameIn = input({ value: isEdit ? proj.name : '', placeholder: uiText('如：客服 Agent 产线') });
  const codeIn = input({ value: isEdit ? (proj.code || '') : '', placeholder: uiText('如：PRJ-001') });
  // 负责人：编辑保持自由文本；创建时 admin 从「用户管理」人员中挑选，普通成员默认自己（只读）
  let ownerCtl;
  if (isEdit) {
    ownerCtl = input({ value: proj.owner || '', placeholder: uiText('如：陈曦') });
  } else if (me && me.role === 'admin') {
    let users = [];
    try { users = ((await API.listUsers()).users || []); } catch { users = []; }
    ownerCtl = select({ options: [
      { value: '', label: uiText('（未指定）') },
      ...users.map(u => ({ value: u.displayName || u.username, label: (u.displayName || u.username) + '（' + u.username + '）' })),
    ] });
  } else {
    const self = (me && (me.displayName || me.username)) || '';
    ownerCtl = select({ options: [{ value: self, label: uiText("{0}（当前用户）", self) }], disabled: true });
  }
  const statusSel = select({ options: [
    { value: 'active', label: uiText('进行中') }, { value: 'archived', label: uiText('已归档') }],
    value: isEdit ? (proj.status || 'active') : 'active' });
  const descIn = textarea({ rows: 3 });
  if (isEdit) descIn.value = proj.description || '';
  // 项目上下文包 P1（设计 docs/design/2026-12-19-project-context-pack.md §2.6）：业务背景长文本
  // （注入 Agent 任务上下文供理解项目业务全貌；≤8000 字，maxLength 原生约束 + 计数提示）
  const bizIn = textarea({ rows: 5, placeholder: uiText('项目业务全貌：业务域、核心流程、模块职责、关键术语等（将注入 Agent 任务上下文）') });
  bizIn.maxLength = 8000;
  if (isEdit) bizIn.value = proj.businessContext || '';
  const bizField = field({ label: uiText('业务背景'), control: bizIn, hint: uiText('供 Agent 理解项目业务全貌（可选）') });
  const bizHint = bizField.querySelector('.hint');
  const bizCount = () => { if (bizHint) bizHint.textContent = uiText("供 Agent 理解项目业务全貌（可选） · {0}/8000", bizIn.value.length); };
  bizIn.addEventListener('input', bizCount);
  bizCount();
  const hint = isEdit ? '' : (me && me.role === 'admin' ? uiText('负责人可选「用户管理」中的全部人员') : uiText('负责人默认为当前用户（创建后可在「用户管理」中调整授权）'));
  const dlg = modal({
    title: isEdit ? uiText('编辑产线') : uiText('新建产线'), width: 480,
    body: [
      h('div', { class: 'f-row' },
        field({ label: uiText('产线名称'), required: true, control: nameIn }),
        field({ label: uiText('产线编码'), control: codeIn, hint: uiText('唯一标识（可选）') })),
      h('div', { class: 'f-row' },
        field({ label: uiText('负责人'), control: ownerCtl, hint }),
        field({ label: uiText('状态'), control: statusSel })),
      field({ label: uiText('产线描述'), control: descIn, hint: uiText('一句话说明该产线的业务范围') }),
      bizField,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const name = nameIn.value.trim();
        const code = codeIn.value.trim().toUpperCase();
        const owner = ownerCtl.value.trim();
        const status = statusSel.value;
        const description = descIn.value.trim();
        const businessContext = bizIn.value.trim();
        if (!name) { toast(uiText('请填写产线名称'), 'red'); return; }
        const payload = { name, description, businessContext, code, owner, status };
        const finish = () => { dlg.close(); buildProjSwitch(); buildSidebar(); render(); toast(isEdit ? uiText('产线已更新') : uiText('产线已创建')); };
        const call = isEdit ? API.updateProject(proj.id, payload) : API.createProject(payload);
        call.then(() => API.listProjects())
          .then(({ projects }) => { DB.projects = projects; finish(); })
          .catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, isEdit ? uiText('保存') : uiText('创建')),
    ],
  });
  setTimeout(() => nameIn.focus(), 50);
}

function removeProject(proj) {
  // 允许删除到零个项目（不再强制保留一个）；删除项目时级联清空该项目下的需求与需求队列，数据源绑定随之解除
  confirmDlg({
    title: uiText('删除产线'), danger: true, okText: uiText('确认删除'),
    text: uiText("将删除产线「{0}」及其全部数据源绑定，并一并清空该产线下的需求与需求队列。代码库、流水线等外部系统数据不受影响，仅解除与本平台的关联。", proj.name),
    onOk: () => {
      const finish = () => {
        if (state.projectId === proj.id) state.projectId = null;
        buildProjSwitch(); buildSidebar(); render(); toast(uiText('产线已删除'));
      };
      API.deleteProject(proj.id).then(() => API.listProjects())
        .then(({ projects }) => { DB.projects = projects; finish(); })
        .catch(e => toast(uiText("删除失败：{0}", e.message), 'red'));
    },
  });
}

/* 绑定下拉空态指引（REQ-2026-1037）：无真实已接入实例时引导去系统配置接入，
 * 不再展示从未接入的静态系统类型选项 */
const PROVIDER_EMPTY_HINT = uiText('还没有可选实例。请先在「系统配置 → 数据源接入」连接平台。');

/* 云效项目单选下拉（搜索框过滤 + 原生 select）：value() 返回所选 spaceId（空串 = 不绑定）。
 *  setOptions(projects) 重建选项；setLoading / setError 处理异步拉取态；当前值不在列表时兜底保留原值。 */
function searchSelect(opts) {
  opts = opts || {};
  let projects = [];
  let current = opts.value || '';
  const search = input({ placeholder: opts.placeholder || uiText('搜索项目…') });
  search.style.cssText = 'display:none;width:100%;height:28px;font-size:12.5px';
  const sel = h('select', { class: 'ti' });
  const status = h('span', { class: 'hint', style: 'display:none;font-size:11.5px;color:var(--ink3)' });
  sel.addEventListener('change', () => { current = sel.value; });
  function build() {
    const kw = search.value.trim().toLowerCase();
    const list = [];
    if (opts.noneLabel !== false) list.push({ value: '', label: opts.noneLabel || uiText('不绑定项目') });
    // 当前值不在列表（项目被删 / 换实例 / 凭证未配拉不到）→ 兜底保留原值，避免一打开就丢绑定
    if (current && !projects.some(p => p.id === current))
      list.push({ value: current, label: uiText("{0}（项目不存在）", current) });
    for (const p of projects) {
      if (kw && !(String(p.name || '').toLowerCase().includes(kw) || String(p.id).includes(kw))) continue;
      list.push({ value: p.id, label: p.name + '（' + p.id + '）' });
    }
    sel.replaceChildren(...list.map(o => h('option', { value: o.value, selected: o.value === current ? '' : null }, o.label)));
  }
  function setStatus(text) { status.textContent = text || ''; status.style.display = text ? '' : 'none'; }
  search.addEventListener('input', build);
  return {
    el: h('div', { style: 'display:flex;flex-direction:column;gap:4px' }, search, sel, status),
    value: () => sel.value,
    /** 外部指定选中值（须在 setOptions 之后调用；值不在列表时按「项目不存在」兜底保留） */
    setValue: v => { current = v || ''; build(); },
    setOptions: list => {
      projects = list || [];
      sel.disabled = false;
      search.style.display = projects.length > 8 ? '' : 'none';
      build();
      setStatus(projects.length ? '' : uiText('该实例下暂无可选项目'));
    },
    setLoading: v => {
      sel.disabled = v;
      if (v) { setStatus(uiText('正在拉取云效项目…')); sel.replaceChildren(h('option', { value: '', selected: null }, uiText('加载中…'))); }
    },
    setError: msg => {
      sel.disabled = false;
      build();
      setStatus(uiText("拉取失败：{0}", (msg || uiText('未知错误'))));
    },
  };
}

async function openProjectSourcesModal(proj) {
  // REQ-2026-1713：弹窗仅保留「Webhook 接入 / 设计规范」两 TAB，repo/cicd/agent 挑选清单
  // 及其快照补载（DB.repos/DB.pipelines/DB.instances）与共享阿里云凭证判定一并移除。
  // REQ-2026-1037：实例下拉两缓存原先只在系统配置页渲染时赋值，这里按需补载，
  // 直达项目管理不再依赖先访问系统配置。
  // 补载失败（allSettled 吞错）时缓存保持为空 → 下拉走空态指引，不回落静态系统类型
  await Promise.allSettled([
    INTEGRATION_DTOS.length ? null : API.listIntegrations().then(r => {
      INTEGRATION_DTOS = (r && Array.isArray(r.integrations)) ? r.integrations : [];
    }),
    YUNXIAO_INSTANCES.length ? null : API.getYunxiaoCredential().then(r => {
      YUNXIAO_INSTANCES = (r && Array.isArray(r.instances)) ? r.instances : [];
    }),
  ].filter(Boolean));

  // Webhook 接入 TAB 内嵌云效/Jira/TAPD Webhook 块：读取全量自动入队模式 + 全局公网回调基地址。
  // 自动入队三态（设计 docs/design/2026-12-26-requirement-routing-rules.md §4）：后端返回布尔开关（兼容）+ 模式表；
  // 这里归一为「实例 → off | team | rules」映射，经 webhookInstanceFields 回显并以 autoEnqueueMode 保存
  let autoEnqueue = {};
  let yxBaseUrl = (location.origin + API.basePath).trim();
  try {
    const cfg = await API.getWebhookConfig();
    const flags = cfg.autoEnqueue || {};
    const modes = cfg.autoEnqueueMode || {};
    Object.keys(flags).forEach(k => { autoEnqueue[k] = modes[k] === 'rules' ? 'rules' : 'team'; });
    if ((cfg.publicBaseUrl || '').trim()) yxBaseUrl = cfg.publicBaseUrl.trim();
  } catch { /* 读取失败时回落当前访问地址（origin + 部署前缀） */ }

  // REQ-2026-1037：未绑定类别不再回落静态系统类型首项（provider 空 = 未绑定，保存时跳过该类别）
  const cur = kind => (proj.sources && proj.sources[kind]) || { provider: '', locator: {}, selected: [] };
  /** 当前绑定值不在可选实例中（实例被删等）时兜底展示原值 */
  const withCur = (options, value) =>
    value && !options.some(o => o.value === value) ? [{ value, label: uiText("{0}（实例不存在）", value) }, ...options] : options;
  const pkIn = input({ value: String((cur('req').locator || {}).projectKey || ''), placeholder: 'SCRUM' });
  // 云效项目改为下拉选择（按项目名选，落到 spaceId）：先建空壳，选中云效通道卡片时再异步拉项目列表
  const spacePick = searchSelect({
    value: String((cur('req').locator || {}).spaceId || ''),
    placeholder: uiText('搜索项目…'),
    noneLabel: uiText('不绑定项目'),
  });
  const tapdIn = input({ value: String((cur('req').locator || {}).workspaceId || ''), placeholder: uiText('19 位项目 ID') });
  const pkField = field({ label: uiText('Jira 项目 Key'), control: pkIn, hint: uiText('绑定型：该项目只展示此 Key 下的需求（如 SCRUM）') });
  const spaceField = field({ label: uiText('云效项目'), control: spacePick.el, hint: uiText('不选 = 不绑定任何项目（默认）；选择后该项目只展示所选云效项目的需求') });
  const tapdField = field({ label: uiText('TAPD 项目 ID'), control: tapdIn, hint: uiText('绑定型：该项目只展示此 TAPD 项目（workspace_id）的需求') });

  // —— REQ-2026-1787：并列通道卡片组（6 卡片单选：未绑定 / TAPD / 云效 Region 版 / 云效中心版 / Jira / 自定义 Webhook 通道） ——
  // 卡片选中 ≠ 绑定：pendingProvider 承载绑定意图，状态行恒显生效绑定；自定义通道/空态卡片选中为中性操作（设计 §4.1）。
  // 云效实例按 DTO.mode 纯前端过滤（Region 恒含 default；中心版不含 default），不再靠实例名推断版本（设计 §3.3/§4.3）。
  const p0 = cur('req').provider;
  let pendingProvider = p0;
  /** 需求源系统类型（pendingProvider → 类型）：决定保存时 locator 取值（Jira Key / 云效 spaceId / TAPD workspaceId） */
  const reqType = () => srcKindOf(pendingProvider);
  /** 拉取当前选中的云效实例下的项目列表（provider = 实例名；凭证未配时后端 422 并给出可操作提示） */
  let spaceReq = 0; // 请求序号：快速切换实例时丢弃过期响应，避免旧列表覆盖新实例的选项
  const loadSpaceProjects = provider => {
    const seq = ++spaceReq;
    spacePick.setLoading(true);
    API.listYunxiaoProjects(proj.id, provider)
      .then(r => { if (seq !== spaceReq) return; spacePick.setOptions(r.projects || []); })
      .catch(e => { if (seq !== spaceReq) return; spacePick.setError(e.message || uiText('加载失败')); });
  };
  // 云效 Region/中心版两个 Webhook 块（modeFilter 过滤实例行）+ Jira/TAPD 块；保存由 footer「保存」统一触发
  const yxRegionWh = yunxiaoWebhookBlock(autoEnqueue, yxBaseUrl, 'region');
  const yxCentralWh = yunxiaoWebhookBlock(autoEnqueue, yxBaseUrl, 'central');
  const jiraWh = jiraWebhookBlock(autoEnqueue, yxBaseUrl);
  const tapdWh = tapdWebhookBlock(autoEnqueue, yxBaseUrl);

  // 各卡片实例下拉选项：命名沿用 providerOptions 口径（默认组织无后缀 / 命名实例 ' · name' / 未配置后缀）
  const yxInsts = YUNXIAO_INSTANCES || [];
  const defaultInst = yxInsts.find(i => i.name === 'default');
  const yxLabel = i => uiText("云效 Projex{0}{1}", (i.name === 'default' ? '' : ' · ' + i.name), (i.configured ? '' : uiText('（未配置）')));
  const regionOpts = [
    { value: 'yunxiao', label: uiText("云效 Projex{0}", (defaultInst && !defaultInst.configured ? uiText('（未配置）') : '')) },
    ...yxInsts.filter(i => i.name !== 'default' && i.mode !== 'central').map(i => ({ value: yunxiaoProviderOf('req', i.name), label: yxLabel(i) })),
  ];
  const centralOpts = yxInsts.filter(i => i.mode === 'central')
    .map(i => ({ value: yunxiaoProviderOf('req', i.name), label: uiText("云效 Projex · {0}（中心版）{1}", i.name, (i.configured ? '' : uiText('（未配置）'))) }));
  const tapdDtos = INTEGRATION_DTOS.filter(d => d.key === 'tapd');
  const jiraDtos = INTEGRATION_DTOS.filter(d => d.key === 'jira');
  const dtoOpts = dtos => dtos.map(d => ({ value: d.name, label: d.displayName + (d.name !== d.key ? ' · ' + d.name : '') + (d.status === 'connected' ? '' : uiText('（未连接）')) }));
  const tapdOpts = tapdDtos.length ? dtoOpts(tapdDtos) : [{ value: 'tapd', label: uiText('TAPD 项目（未连接）') }]; // REQ-2026-1709 占位语义保留
  const jiraOpts = dtoOpts(jiraDtos);

  // 回显（设计 §4.3）：由存量 provider 推导初始卡片；云效按 DTO.mode 选卡，DTO 缺失缺省 Region（与后端解读一致）
  let initialCard = 'none';
  if (p0) {
    const t = srcKindOf(p0);
    if (t === 'tapd') initialCard = 'tapd';
    else if (t === 'jira') initialCard = 'jira';
    else if (t === 'yunxiao') {
      const dto = p0 === 'yunxiao' ? null : yxInsts.find(i => i.name === p0.slice('yunxiao-'.length));
      initialCard = dto && dto.mode === 'central' ? 'yx-central' : 'yx-region';
    }
  }

  const cards = [
    { key: 'none', title: uiText('未绑定'), desc: uiText('不接入任何需求平台：需求仅本地创建，或经自定义 Webhook 通道推送'), badge: p0 ? '' : uiText('当前状态') },
    { key: 'tapd', title: 'TAPD', desc: uiText('TAPD 创建需求（story）时推送，凭 Secret 区分实例'), badge: tapdDtos.length ? uiText("{0} 个实例", tapdDtos.length) : uiText('未连接'), opts: tapdOpts, whTitle: 'TAPD Webhook', wh: tapdWh },
    { key: 'yx-region', title: uiText('云效 Region 版'), desc: uiText('Region 版组织（含默认组织）：实例访问域名直连'), badge: uiText("{0} 个实例", regionOpts.length), opts: regionOpts, whTitle: uiText('云效 Projex Webhook'), wh: yxRegionWh },
    { key: 'yx-central', title: uiText('云效中心版'), desc: uiText('中心版组织：统一接入点，按组织标识区分'), badge: centralOpts.length ? uiText("{0} 个实例", centralOpts.length) : uiText('暂无实例'), opts: centralOpts, whTitle: uiText('云效 Projex Webhook'), wh: yxCentralWh },
    { key: 'jira', title: 'Jira', desc: uiText('Jira 创建 Issue 时推送（jira:issue_created）'), badge: jiraDtos.length ? uiText("{0} 个实例", jiraDtos.length) : uiText('暂无实例'), opts: jiraOpts, whTitle: 'Jira Webhook', wh: jiraWh },
    { key: 'custom', title: uiText('自定义 Webhook 通道'), desc: uiText('第三方系统按映射规则推送创建需求；管理即时生效'), badge: uiText('即时生效') },
  ];

  const statusRow = h('div', { class: 'hint', style: 'margin:0 0 8px' });
  const updateStatusRow = () => { statusRow.textContent = uiText("当前绑定：{0}", (pendingProvider ? sourceLabel('req', pendingProvider) : uiText('未绑定'))); };
  const cardGrid = h('div', { role: 'radiogroup', 'aria-label': uiText('Webhook 接入通道'),
    style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:10px' });
  const bodyHost = h('div', null);
  const cardByKey = {};
  let selectedCard = initialCard;

  cards.forEach(c => {
    const head = h('div', {
      role: 'radio', 'aria-checked': 'false', tabindex: '-1', dataset: { cardKey: c.key },
      style: 'background:var(--subtle);border:1px solid var(--line);border-radius:8px;padding:8px 10px;cursor:pointer;min-width:0',
      onclick: () => selectChannel(c.key),
    },
      h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
        h('span', { style: 'font-weight:600;font-size:13px' }, c.title),
        c.badge && h('span', { style: 'font-size:10.5px;color:var(--ink3);background:var(--subtle-2);border-radius:4px;padding:1px 6px;white-space:nowrap' }, c.badge)),
      h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:4px;line-height:1.5' }, c.desc));
    // 卡片体一次构建、节点复用：切换卡片只切 display，不重置输入与 dirty（沿用 whBox 既有纪律）
    const body = h('div', { style: 'display:none' });
    const rec = { head, body, instSel: null, whHeading: null };
    if (c.key === 'none') {
      body.append(h('div', { class: 'hint', style: 'margin-bottom:8px' }, uiText('不接入任何需求平台：需求仅本地创建，或经自定义 Webhook 通道推送。')));
      // D4：未绑定态显式化，但不新增解绑能力（后端 provider 非空契约）；已绑定产线选中为中性操作
      if (p0) body.append(h('div', { class: 'hint' }, uiText("当前产线已绑定 {0}。选择其他通道即可更换需求来源。", sourceLabel('req', p0))));
    } else if (c.key === 'custom') {
      body.append(h('div', { class: 'hint', style: 'margin-bottom:8px' }, uiText('通道管理独立于需求平台绑定；新建/编辑/开关/删除即时生效，不随下方「保存」按钮。')));
      body.append(customChannelsSection(proj));
    } else if (!c.opts.length) {
      // 空态卡片（无中心版实例 / 无 Jira 实例）：仅指引，选中不改绑定
      body.append(h('div', { class: 'hint' }, c.key === 'yx-central'
        ? uiText('请先在「系统配置 → 数据源接入 → 云效」接入中心版组织。')
        : PROVIDER_EMPTY_HINT));
    } else {
      const initVal = initialCard === c.key && p0 ? p0 : c.opts[0].value;
      const instSel = select({ value: initVal, options: withCur(c.opts, initVal) });
      instSel.addEventListener('change', () => {
        pendingProvider = instSel.value;
        updateStatusRow();
        if (c.key === 'yx-region' || c.key === 'yx-central') loadSpaceProjects(instSel.value);
      });
      rec.instSel = instSel;
      body.append(field({ label: uiText('实例'), control: instSel }));
      // 「项目绑定（可选）」与「通道接入」显式分块（任务书修复方向 1）
      body.append(h('h4', { class: 'fm-sec' }, uiText('项目绑定（可选）')));
      if (c.key === 'tapd') body.append(tapdField);
      if (c.key === 'jira') body.append(pkField);
      const whHeading = h('h4', { class: 'fm-sec' }, c.whTitle);
      rec.whHeading = whHeading;
      if (c.key === 'yx-region') body.append(spaceField); // 共享节点：选中云效卡片时 reparent 到该卡片体
      body.append(whHeading, c.wh.el);
    }
    cardByKey[c.key] = rec;
    cardGrid.append(head);
    bodyHost.append(body);
  });

  /** 卡片选择处理器（取代原 reqSel change + toggleReq）：更新选中态/aria、显隐卡片体、reparent spaceField、按需拉云效项目列表 */
  function selectChannel(key, opts) {
    opts = opts || {};
    selectedCard = key;
    const c = cardByKey[key];
    cards.forEach(x => {
      const on = x.key === key;
      const r = cardByKey[x.key];
      r.head.setAttribute('aria-checked', String(on));
      r.head.tabIndex = on ? 0 : -1;
      r.head.style.outline = on ? '2px solid var(--cyan)' : '';
      r.head.style.outlineOffset = '1px';
      r.body.style.display = on ? '' : 'none';
    });
    if (c.instSel) {
      pendingProvider = c.instSel.value;   // 平台卡片 = 表达绑定意图（实例下拉当前值）
    } else if (key === 'none' && !p0) {
      pendingProvider = '';                // 未绑定卡片仅对未绑定产线生效（可撤销浏览产生的待定绑定）
    }
    // 自定义通道 / 空态卡片 / 已绑定产线的未绑定卡片：中性操作，不改 pendingProvider
    if (key === 'yx-region' || key === 'yx-central') {
      c.body.insertBefore(spaceField, c.whHeading);
      loadSpaceProjects(pendingProvider);
    }
    updateStatusRow();
    if (opts.focus) c.head.focus();
  }
  // 键盘可达：roving tabindex + Arrow/Home/End 移动并选中，Enter/Space 选中（SETTINGS_TABS 同纪律）
  cardGrid.addEventListener('keydown', e => {
    const keys = cards.map(c => c.key);
    const idx = keys.indexOf(selectedCard);
    let target = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') target = keys[Math.min(idx + 1, keys.length - 1)];
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') target = keys[Math.max(idx - 1, 0)];
    else if (e.key === 'Home') target = keys[0];
    else if (e.key === 'End') target = keys[keys.length - 1];
    else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      const focused = cardGrid.querySelector('[role="radio"]:focus');
      const k = focused ? focused.dataset.cardKey : selectedCard;
      if (k) selectChannel(k, { focus: true });
      return;
    }
    if (target) { e.preventDefault(); selectChannel(target, { focus: true }); }
  });
  selectChannel(initialCard);

  // —— 2 个 TAB：Webhook 接入 / 设计规范（REQ-2026-1713 删除代码/CICD/Agent 三 TAB，其浏览内容由产线详情子 TAB 承载；REQ-2026-1787 页签改名） ——
  const tabDefs = [
    ['req', uiText('Webhook 接入')], ['design', uiText('设计规范')],
  ];
  let tab = 'req';
  const tabs = h('div', { class: 'tabs' });
  tabDefs.forEach(([key, label]) =>
    tabs.append(h('button', { type: 'button', class: key === tab ? 'on' : '', onclick: () => { tab = key; refreshTabs(); } }, label)));
  const content = h('div', null);
  function refreshTabs() {
    [...tabs.children].forEach((b, i) => b.classList.toggle('on', tabDefs[i][0] === tab));
    content.innerHTML = '';
    if (tab === 'req') {
      // REQ-2026-1787：当前绑定状态行 + 6 卡片单选组 + 选中卡片体（节点复用，切换不重置输入与 dirty）
      content.append(statusRow, cardGrid, bodyHost);
    } else if (tab === 'design') {
      // REQ-2026-1513（设计 §8.1）：设计规范 TAB 内操作即时生效（独立端点：上传/设默认/停用/改信息），
      // 不随 footer「保存」按钮（footer 仍只保存数据源绑定）；面板顶部 hint 明示。
      // 组件声明于 views-design-system.js（加载序在本文件之前，渲染发生在运行时）；非 manager 只读。
      content.append(designSystemSettingsPanel(proj));
    }
  }
  refreshTabs();

  const dlg = modal({
    title: uiText("需求接入与设计规范 · {0}", proj.name), width: 560,
    body: [
      tabs,
      content,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const reqLocator = {};
        if (reqType() === 'jira' && pkIn.value.trim()) reqLocator.projectKey = pkIn.value.trim().toUpperCase();
        if (reqType() === 'yunxiao' && spacePick.value().trim()) reqLocator.spaceId = spacePick.value().trim();
        if (reqType() === 'tapd' && tapdIn.value.trim()) reqLocator.workspaceId = tapdIn.value.trim();
        // REQ-2026-1713：仅保存 req 类别；repo/cicd/agent 不再经本弹窗写入（不调 updateProjectSource），
        // 存量绑定原样保留——不清空、不改写 selected/excluded/mode
        const sources = {
          req: { provider: pendingProvider, locator: reqLocator, selected: [] },
        };
        // 保存成功后 render() 重渲染当前视图：项目管理页会重新拉取健康快照，灯色随新绑定刷新
        const finish = () => { dlg.close(); buildProjSwitch(); buildSidebar(); render(); toast(uiText('已保存本产线的需求接入设置')); };
        Promise.all([
          // REQ-2026-1037：provider 为空的类别（未绑定且无真实实例）跳过保存——后端要求 provider 非空
          ...Object.entries(sources).filter(([, s]) => s.provider).map(([kind, s]) => API.updateProjectSource(proj.id, kind, s)),
          yxRegionWh.save(),
          yxCentralWh.save(),
          jiraWh.save(),
          tapdWh.save(),
        ])
          .then(() => API.listProjects())
          .then(({ projects }) => { DB.projects = projects; finish(); })
          .catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, uiText('保存')),
    ],
  });
}

// 从系统配置直接打开时，代码库模块可能还没有加载。
function refreshSettingsRepos(name, type, result) {
  if (typeof repoApiPair !== 'function') return;
  invalidateRepoSnapCache();
  const pair = repoApiPair();
  if (pair.source === type && resourceInstance(pair) === name) {
    DB.repos = (result.items || []).map(x => mapGitlabRepo(x, pair.source, pair.prefix));
  }
}

/* ---------- 已连接项的「配置」入口（重新编辑凭证）与「添加实例」入口 ---------- */
function editOption(integration, provKey, op, instance, isNew) {
  const wizard = CONNECT_WIZARDS[op.key];
  if (wizard) wizard(integration, provKey, op.key, instance, isNew);
}

/* ---------- 向导通用：实例名字段（留空 = 系统类型默认实例；填写即接入另一个实例） ---------- */
function instanceNameField(key, instance, isNew) {
  const editing = !isNew && !!findDto(key, instance);
  const needsName = isNew && !!findDto(key, key);
  const inp = input({
    value: editing ? instance || key : instance || '',
    placeholder: needsName ? uiText('为新实例取一个名称') : uiText("留空使用默认实例 {0}", key),
    disabled: editing,
  });
  return {
    field: field({
      label: uiText('实例名'), control: inp, required: needsName,
      hint: editing ? uiText('各产线通过此名称使用连接。') : uiText('使用小写字母、数字或连字符，以字母开头，最多 32 位。'),
    }),
    /** 留空或等于系统类型时返回 undefined（后端按默认实例落库） */
    value: () => {
      const v = inp.value.trim();
      return v && v !== key ? v : undefined;
    },
    /** 实例名即时校验（与后端 NAME_SCHEMA 一致；空值合法 = 默认实例） */
    validate: () => {
      const v = inp.value.trim();
      if (isNew && needsName && !v) return uiText('请填写新实例的名称');
      if (isNew && findDto(key, v)) return uiText('实例名已存在，请使用其他名称或编辑已有实例');
      if (!v || v === key) return null;
      return /^[a-z][a-z0-9-]{0,31}$/.test(v) ? null : uiText('实例名需小写字母开头，仅含小写字母/数字/连字符');
    },
  };
}

/* ---------- 编辑模式 helpers ---------- */
/** 取已存实例 DTO：用于向导预填 config 与判定「凭证留空 = 保留原值」；新实例返回 null */
function findDto(key, instance) {
  const name = instance && instance !== key ? instance : key;
  const dto = INTEGRATION_DTOS.find(d => d.name === name);
  return (dto && dto.status !== 'idle') ? dto : null;
}

/** 向导提交统一入口：编辑模式下凭证留空 = 保留已存凭证（走 save 不探活），否则 connect 探活落库 */
function submitWizard(key, instName, payload, secrets) {
  const keepSecrets = !secrets || !Object.keys(secrets).length;
  if (keepSecrets && findDto(key, instName)) {
    return API.saveIntegration(key, {
      name: instName, category: payload.category, displayName: payload.displayName, config: payload.config,
    }).then(() => ({ ok: true, detail: uiText('已保存配置（保留原凭证）') }));
  }
  return API.connectIntegration(key, { ...payload, secrets: secrets || {} });
}

/* ---------- 删除实例（默认实例不可删；被项目绑定引用时后端拒绝并列出项目名） ---------- */
function removeInstance(op, name) {
  confirmDlg({
    title: uiText("删除实例 {0}", name), danger: true, okText: uiText('确认删除'),
    text: uiText("将删除集成实例「{0}」及其加密凭证、同步快照与 Webhook 密钥配置，外部系统本身不受影响。如果仍有产线使用该实例，系统将列出产线名称并阻止删除。", name),
    onOk: () => {
      API.removeIntegration(name)
        .then(r => {
          if (r.boundProjects && r.boundProjects.length) {
            toast(uiText("无法删除：仍有项目绑定该实例（{0}），请先在项目列表改绑", r.boundProjects.join(HDLocale.listSeparator)), 'amber');
            return;
          }
          logActivity(uiText("{0} 实例 {1} 已删除", op.name, name), 'amber');
          toast(uiText("实例 {0} 已删除", name));
          render();
        })
        .catch(e => toast(uiText("删除失败：{0}", e.message), 'red'));
    },
  });
}

/* ---------- 接入向导注册表（key → 向导函数） ---------- */
const CONNECT_WIZARDS = {
  jira: openJiraConnect,
  tapd: openTapdConnect,
  gitlab: openGitLabConnect,
  jenkins: openJenkinsConnect,
  codearts: openCodeArtsConnect,
  feishu: openFeishuConnect,
  // REQ-2026-1729：Gitea/Forgejo 共享向导工厂生成（函数声明提升，注册表求值安全）
  gitea: openGiteaConnect,
  forgejo: openForgejoConnect,
};

/* ---------- 向导通用：提交按钮（校验 → 测试 → 落库；apply 可为异步，失败恢复按钮并保持弹窗） ----------
   REQ-2026-1705：additive 第 4 可选参 onFail(e)——调用方已在界面展示失败原因（如 GitLab 连接诊断面板）
   时返回 true 跳过重复 toast；不传或返回 false 保持原 toast 行为，其他向导逐字节不变 */
function wizardSubmit(btn, validate, apply, onFail) {
  const err = validate();
  if (err) { toast(err, 'red'); return; }
  const original = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = '';
  btn.append(spinner(), uiText(' 正在测试连接…'));
  Promise.resolve()
    .then(apply)
    .catch(e => {
      const handled = onFail && onFail(e);
      if (!handled) toast(e.message || uiText('连接失败'), 'red');
      btn.innerHTML = original;
    })
    .finally(() => { btn.disabled = false; });
}

/* ---------- 向导通用：状态映射（外部节点 → 产线五状态） ---------- */
function statusMapper(sourceNodes, defaults) {
  const sels = {};
  const el = h('div', null, PROD_STAGES.map(([key, label]) =>
    h('div', { style: 'display:grid;grid-template-columns:110px 18px 1fr;gap:10px;align-items:center;margin-bottom:10px' },
      h('span', { class: 'bdg t-' + REQ_STATUS[key].tone }, label),
      h('span', { class: 'dim', style: 'text-align:center;font-size:12px' }, '←'),
      sels[key] = select({ options: sourceNodes.map(n => ({ value: n, label: n })), value: defaults[key] }))));
  return { el, values: () => PROD_STAGES.map(([k]) => [k, sels[k].value]) };
}

/** 兼容历史 statusMap 形状：仅接受正向映射（key=产线状态）；旧反向格式（如 {Done:'done'}）返回 null 用默认值。
    REQ-2026-1740：additive legacy 键重映射——存量 config.statusMap 的 online 键 → done（值不变，
    保持已存配置回显正确；done 键已存在时不覆盖，仅删 online 键） */
function normalizeStatusMap(m) {
  if (!m || typeof m !== 'object') return null;
  if ('online' in m) {
    m = { ...m };
    if (m.done == null) m.done = m.online;
    delete m.online;
  }
  const keys = Object.keys(m);
  if (!keys.length) return null;
  const hits = keys.filter(k => REQ_STATUS[k]).length;
  return hits * 2 > keys.length ? { ...m } : null;
}

/* ---------- 接入 Jira（Cloud / Data Center 双形态 + 状态映射） ---------- */
function openJiraConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);
  const cfg = (dto && dto.config) || {};
  const editing = !!dto;
  let credEmail = null, credToken = null, credPat = null;
  let credUser = null, credPass = null, authSel = null;
  let dcCredBox = null;   // DC 凭证组独立容器：切换认证方式时整组替换（AC1：PAT 框隐藏）
  // 存量 dc 实例 config 无 authMethod → 视同 'pat'（兼容旧 secrets { pat }）
  const storedAuth = cfg.authMethod === 'basic' ? 'basic' : 'pat';
  const kindSel = select({
    options: [
      { value: 'cloud', label: uiText('Jira Cloud（Atlassian 托管）') },
      { value: 'dc', label: uiText('Data Center / Server（自建）') },
    ],
    value: cfg.kind === 'dc' ? 'dc' : 'cloud',
    onChange: renderCred,
  });
  const site = input({ value: cfg.site || '', placeholder: uiText('https://yourcompany.atlassian.net（自建填内网完整地址）') });
  const credBox = h('div');
  function renderCred(kind, dcAuth) {
    credBox.replaceChildren();
    if (kind === 'cloud') {
      credEmail = input({ placeholder: 'name@company.com' });
      credToken = input({ placeholder: uiText('输入 API Token'), type: 'password' });
      credPat = null;
      credBox.append(
        field({ label: uiText('登录邮箱'), required: true, control: credEmail }),
        field({ label: 'API Token', required: true, control: credToken,
          hint: uiText('id.atlassian.com → 安全 → 创建并管理 API 令牌；Cloud 上用户密码无法调用 REST API') }));
    } else {
      credEmail = credToken = null;
      const mode = dcAuth === 'basic' ? 'basic' : 'pat';   // kind 切换进来的 dcAuth 为 undefined → 默认 pat
      authSel = select({
        options: [
          { value: 'pat', label: uiText('Personal Access Token（推荐）') },
          { value: 'basic', label: uiText('用户名 + 口令（旧版 Jira，不推荐）') },
        ],
        value: mode,
        onChange: renderDcCred,
      });
      credBox.append(field({ label: uiText('认证方式'), control: authSel }));
      dcCredBox = h('div');
      credBox.append(dcCredBox);
      renderDcCred(mode);
      // DC 同步限制说明（dc 形态恒显，与认证方式无关；本期不修轮询缺口，见设计 §2.6）
      credBox.append(h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3);margin-top:6px' },
        uiText('同步限制：当前轮询同步仅支持 Jira Cloud，DC 实例暂不参与需求快照/状态轮询；如需状态回流请在 Jira 端配置 Webhook 回调（取决于站点 Webhook 能力）')));
    }
  }
  /* DC 凭证区按认证方式渲染：pat → PAT 单框；basic → 用户名 + 口令（掩码）成对。
   * 凭证组在独立容器 dcCredBox 内整组替换（先清空再渲染），切换时旧凭证框不残留（AC1）。 */
  function renderDcCred(mode) {
    credPat = credUser = credPass = null;
    dcCredBox.replaceChildren();
    if (mode === 'basic') {
      credUser = input({ placeholder: uiText('如 jira-admin') });
      credPass = input({ type: 'password', placeholder: editing ? uiText('留空保留已存口令；填写则更换') : uiText('输入口令') });
      dcCredBox.append(
        field({ label: uiText('用户名'), required: true, control: credUser }),
        field({ label: uiText('口令'), required: true, control: credPass,
          hint: uiText('旧版 Jira Server/DC 可用用户名+口令（Basic 认证，不推荐：口令权限等同账号本人，建议优先 PAT）') }));
    } else {
      credPat = input({ type: 'password', placeholder: editing ? uiText('留空保留已存 PAT；填写则更换') : uiText('输入 Personal Access Token') });
      dcCredBox.append(
        field({ label: 'Personal Access Token', required: true, control: credPat,
          hint: uiText('自建 DC 支持 Bearer PAT（个人资料 → 个人访问令牌）') }));
    }
  }
  renderCred(cfg.kind === 'dc' ? 'dc' : 'cloud', storedAuth);
  const projectKey = input({ value: cfg.projectKey || '', placeholder: uiText('如 LIGHTOUT') });
  const mapper = statusMapper(JIRA_NODES, normalizeStatusMap(cfg.statusMap) || JIRA_DEFAULT_MAP);

  const m = modal({
    title: (editing ? uiText('配置 ') : uiText('接入 ')) + 'Jira' + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 600,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('站点与凭证')),
        field({ label: uiText('部署形态'), control: kindSel }),
        inst.field,
        field({ label: uiText('站点 URL'), required: true, control: site }),
        credBox),
      h('div', { class: 'form-card' },
        h('h4', null, icon('tasks', 15), uiText('项目与状态映射'),
          h('span', { class: 'dim', style: 'font-weight:400;font-size:11.5px' }, uiText('Jira 状态为自定义，需映射到产线统一状态'))),
        field({ label: uiText('项目 Key'), required: true, control: projectKey }),
        mapper.el,
        h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3)' },
          uiText('同步按此映射转换，产线侧状态回写按映射逆向流转；真实接入时字段与状态经 Jira REST API 拉取。'))),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          if (!/^https?:\/\//.test(site.value.trim())) return uiText('请填写正确的站点 URL（含 http/https）');
          if (kindSel.value === 'cloud') {
            const ev = credEmail.value.trim(), tv = credToken.value.trim();
            if (!ev && !tv) { if (!editing) return uiText('请填写登录邮箱'); }
            else if (!ev) return uiText('请填写登录邮箱');
            else if (!tv) return uiText('请填写 API Token');
          } else {
            const mode = authSel.value;
            const switched = editing && mode !== storedAuth;   // 编辑中切换认证方式 = 更换凭证意图
            if (mode === 'basic') {
              const uv = credUser.value.trim(), pv = credPass.value.trim();
              if (!uv && !pv) {
                if (!editing) return uiText('请填写用户名');
                if (switched) return uiText('切换认证方式需填写新凭证（用户名与口令）');
              } else if (!uv) return uiText('请填写用户名');
              else if (!pv) return uiText('请填写口令');
            } else if (!credPat.value.trim()) {
              if (!editing) return uiText('请填写 Personal Access Token');
              if (switched) return uiText('切换认证方式需填写新的 Personal Access Token');
            }
          }
          if (!projectKey.value.trim()) return uiText('请填写项目 Key');
          return null;
        },
        async () => {
          const kind = kindSel.value;
          const secrets = kind === 'cloud'
            ? (credEmail.value.trim() && credToken.value.trim()
              ? { email: credEmail.value.trim(), apiToken: credToken.value.trim() } : null)
            : (authSel.value === 'basic'
                ? (credUser.value.trim() && credPass.value.trim()
                  ? { username: credUser.value.trim(), password: credPass.value.trim() } : null)
                : (credPat.value.trim() ? { pat: credPat.value.trim() } : null));
          const result = await submitWizard('jira', inst.value(), {
            name: inst.value(),
            category: 'req', displayName: 'Jira',
            config: { kind, site: site.value.trim(), projectKey: projectKey.value.trim().toUpperCase(),
              statusMap: Object.fromEntries(mapper.values()), ...(kind === 'dc' ? { authMethod: authSel.value } : {}) },
          }, secrets);
          if (!result.ok) throw new Error(result.detail);
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("Jira 接入成功，{0}", result.detail), 'cyan');
          m.close();
          toast(uiText('Jira 连接成功'));
          render();
        }) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });
  setTimeout(() => site.focus(), 60);
}

/* ---------- 接入 TAPD（开放平台 Basic Auth 纯凭证；项目 ID 与 Webhook 在「配置产线 → Webhook 接入」配置） ---------- */
function openTapdConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);
  const cfg = (dto && dto.config) || {};
  const editing = !!dto;
  const endpoint = input({ value: cfg.endpoint || 'api.tapd.cn', placeholder: 'api.tapd.cn' });
  const apiUser = input({ placeholder: uiText('TAPD API 账号') });
  const apiPassword = input({ type: 'password', placeholder: editing ? uiText('留空保留已存 API 口令') : uiText('TAPD API 口令') });

  const m = modal({
    title: (editing ? uiText('配置 ') : uiText('接入 ')) + 'TAPD' + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 600,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('实例与凭证')),
        inst.field,
        field({ label: uiText('API 端点'), required: true, control: endpoint, hint: uiText('TAPD 开放平台 API 域名，默认 api.tapd.cn（私有化部署填自己的域名）') }),
        field({ label: uiText('API 账号'), required: true, control: apiUser, hint: uiText('开放平台「API」账号，Basic Auth 用户名') }),
        field({ label: uiText('API 口令'), required: true, control: apiPassword, hint: uiText('开放平台「API」口令，Basic Auth 密码') })),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          if (!endpoint.value.trim()) return uiText('请填写 API 端点');
          const u = apiUser.value.trim(), p = apiPassword.value.trim();
          if (!u && !p) { if (!editing) return uiText('请填写 API 账号'); }
          else if (!u) return uiText('请填写 API 账号');
          else if (!p) return uiText('请填写 API 口令');
          return null;
        },
        async () => {
          const secrets = apiUser.value.trim() && apiPassword.value.trim()
            ? { apiUser: apiUser.value.trim(), apiPassword: apiPassword.value.trim() } : null;
          const result = await submitWizard('tapd', inst.value(), {
            name: inst.value(),
            category: 'req', displayName: 'TAPD',
            config: { ...cfg, endpoint: endpoint.value.trim() },
          }, secrets);
          if (!result.ok) throw new Error(result.detail);
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("TAPD 接入成功，{0}", result.detail), 'cyan');
          m.close();
          toast(uiText('TAPD 连接成功'));
          render();
        }) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });
  setTimeout(() => endpoint.focus(), 60);
}

/* ---------- 接入华为 CodeArts（区域 + CodeArts 项目 + AK/SK + Git HTTPS/SSH 凭证） ---------- */
function openCodeArtsConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);
  const cfg = (dto && dto.config) || {};
  const editing = !!dto;
  const region = input({ value: cfg.region || 'cn-north-4', placeholder: 'cn-north-4' });
  const projectId = input({ value: cfg.projectId || '', placeholder: uiText('CodeArts 项目 ID（32 位字母数字）') });
  const ak = input({ type: 'password', placeholder: editing ? uiText('留空保留已存 AK；填写则更换') : 'Access Key ID' });
  const sk = input({ type: 'password', placeholder: editing ? uiText('留空保留已存 SK；填写则更换') : 'Secret Access Key' });
  const prevAuthType = cfg.gitAuthType === 'ssh' ? 'ssh' : 'https';
  const gitAuthType = select({
    options: [
      { value: 'https', label: uiText('HTTPS（用户名 + 密码 / 访问令牌）') },
      { value: 'ssh', label: uiText('SSH（私钥）') },
    ],
    value: prevAuthType,
  });
  const gitUser = input({ placeholder: editing ? uiText('留空保留已存用户名（修改凭证需一并重填 AK/SK）') : uiText('HTTPS 克隆用户名（可选）') });
  const gitPass = input({ type: 'password', placeholder: editing ? uiText('留空保留已存密码') : uiText('HTTPS 密码 / 访问令牌（可选）') });
  const gitKey = textarea({ rows: 6, placeholder: editing ? uiText('留空保留已存 SSH 私钥（修改凭证需一并重填 AK/SK）') : '-----BEGIN OPENSSH PRIVATE KEY-----\n…\n-----END OPENSSH PRIVATE KEY-----' });
  const gitKeyPass = input({ type: 'password', placeholder: editing ? uiText('留空保留已存口令') : uiText('私钥口令（私钥未加密可留空）') });
  const httpsBox = h('div', null,
    field({ label: uiText('Git 用户名'), control: gitUser,
      hint: uiText('CodeArts 个人设置中的 HTTPS 克隆用户名；与下方密码成对填写') }),
    field({ label: uiText('HTTPS 密码 / 访问令牌'), control: gitPass,
      hint: uiText('仅用于服务端浅克隆源码（GIT_ASKPASS），不落快照/日志；未配置时仓库导入可用，但代码分析不可用') }));
  const sshBox = h('div', null,
    field({ label: uiText('SSH 私钥'), control: gitKey,
      hint: uiText('OpenSSH/PEM 私钥全文（对应公钥需添加到 CodeArts「个人设置 → SSH 密钥」）；仅加密落库，绝不回显') }),
    field({ label: uiText('私钥口令'), control: gitKeyPass,
      hint: uiText('私钥未加密可留空；加密私钥须填写口令（仅用于服务端 SSH_ASKPASS）') }));
  const toggleGitAuth = () => {
    httpsBox.style.display = gitAuthType.value === 'https' ? '' : 'none';
    sshBox.style.display = gitAuthType.value === 'ssh' ? '' : 'none';
  };
  gitAuthType.addEventListener('change', toggleGitAuth);
  toggleGitAuth();
  const kinds0 = Array.isArray(cfg.resourceKinds) ? cfg.resourceKinds : ['pipeline', 'build'];
  const pipeCb = h('input', { type: 'checkbox' });
  const buildCb = h('input', { type: 'checkbox' });
  pipeCb.checked = kinds0.includes('pipeline');
  buildCb.checked = kinds0.includes('build');
  const kindBox = h('div', { class: 'pick-list', style: 'max-height:none' },
    h('label', { class: 'pick-item' }, pipeCb, h('span', { style: 'flex:1' }, uiText('流水线（CodeArts Pipeline）'))),
    h('label', { class: 'pick-item' }, buildCb, h('span', { style: 'flex:1' }, uiText('构建任务（CodeArts Build）'))));

  const m = modal({
    title: (editing ? uiText('配置 ') : uiText('接入 ')) + option.name + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 640,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('实例与项目')),
        inst.field,
        field({ label: uiText('区域 Region'), required: true, control: region,
          hint: uiText('华为云区域（如 cn-north-4）；AK/SK 账号级全局，切区域无需换凭证') }),
        field({ label: uiText('CodeArts 项目 ID'), required: true, control: projectId,
          hint: uiText('CodeArts 项目 UUID（32 位字母数字）。一个实例对应一个 CodeArts 项目，多项目请添加多个实例') })),
      h('div', { class: 'form-card' },
        h('h4', null, icon('hd-key', 15), uiText('API 凭证（AK/SK）')),
        field({ label: 'Access Key ID', required: !editing, control: ak }),
        field({ label: 'Secret Access Key', required: !editing, control: sk,
          hint: uiText('用于调用 CodeArts Repo / Pipeline / Build OpenAPI；仅加密落库，绝不回显') })),
      h('div', { class: 'form-card' },
        h('h4', null, icon('branch', 15), uiText('Git 凭证（代码图谱 / 需求依赖）')),
        field({ label: uiText('接入方式'), required: true, control: gitAuthType,
          hint: uiText('SSH 方式请在 CodeArts「个人设置 → SSH 密钥」添加对应公钥；HTTPS 方式使用用户名 + 密码/访问令牌。修改任一凭证会整体替换已存凭据') }),
        httpsBox, sshBox),
      h('div', { class: 'form-card' },
        h('h4', null, icon('pipeline', 15), uiText('导入范围')),
        field({ label: uiText('资源类型'), required: true, control: kindBox,
          hint: uiText('同步时按所选类型导入；至少选择一类，后续可修改并重新同步') })),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          const rg = region.value.trim().toLowerCase(), pid = projectId.value.trim();
          if (!/^[a-z0-9-]+$/i.test(rg)) return uiText('请填写正确的区域（示例：cn-north-4）');
          if (!/^[A-Za-z0-9-]{8,64}$/.test(pid)) return uiText('请填写正确的 CodeArts 项目 ID（32 位字母数字）');
          const av = ak.value.trim(), sv = sk.value.trim();
          const auth = gitAuthType.value;
          const gu = gitUser.value.trim(), gp = gitPass.value.trim();
          const gk = gitKey.value.trim(), kp = gitKeyPass.value.trim();
          const anyGit = auth === 'https' ? !!(gu || gp) : !!(gk || kp);
          const anySecret = !!(av || sv || anyGit);
          if ((!editing || anySecret) && (!av || !sv)) return uiText('请填写 AK 与 SK（修改任一凭证需重新填写）');
          if (auth === 'https') {
            if (!!gu !== !!gp) return uiText('Git 用户名与 HTTPS 密码需成对填写');
            if (auth !== prevAuthType && (!gu || !gp)) return uiText('切换为 HTTPS 需填写 Git 用户名与密码');
          } else {
            if (kp && !gk) return uiText('填写私钥口令时需同时填写 SSH 私钥');
            if (!gk && (!editing || anySecret || auth !== prevAuthType)) return uiText('SSH 方式需填写私钥（修改任一凭证需一并重填）');
            if (gk && !/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(gk)) return uiText('SSH 私钥格式不正确（应为 -----BEGIN … PRIVATE KEY----- 文本）');
            if (gk && /ENCRYPTED/.test(gk) && !kp) return uiText('该 SSH 私钥已加密，请填写私钥口令');
          }
          if (!pipeCb.checked && !buildCb.checked) return uiText('请至少选择一种导入资源类型');
          return null;
        },
        async () => {
          const av = ak.value.trim(), sv = sk.value.trim();
          const auth = gitAuthType.value;
          const gu = gitUser.value.trim(), gp = gitPass.value.trim();
          const gk = gitKey.value.trim(), kp = gitKeyPass.value.trim();
          const secrets = {};
          if (av) secrets.ak = av;
          if (sv) secrets.sk = sv;
          if (auth === 'https') {
            if (gu) secrets.gitUsername = gu;
            if (gp) secrets.gitPassword = gp;
          } else {
            if (gk) secrets.gitSshPrivateKey = gk;
            if (kp) secrets.gitSshPassphrase = kp;
          }
          const resourceKinds = [];
          if (pipeCb.checked) resourceKinds.push('pipeline');
          if (buildCb.checked) resourceKinds.push('build');
          const result = await submitWizard('codearts', inst.value(), {
            name: inst.value(),
            category: 'repo', displayName: uiText('华为 CodeArts'),
            config: { region: region.value.trim().toLowerCase(), projectId: projectId.value.trim(), resourceKinds, gitAuthType: auth },
          }, Object.keys(secrets).length ? secrets : null);
          if (!result.ok) throw new Error(result.detail);
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("华为 CodeArts 接入成功，{0}", result.detail), 'cyan');
          m.close();
          toast(uiText('CodeArts 连接成功'));
          render();
        }) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });
  setTimeout(() => projectId.focus(), 60);
}

/* ---------- 接入 GitLab（实例 Base URL + PAT，Token 即身份无需用户名） ---------- */
function openGitLabConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);   // 编辑模式：预填已存 config，凭证可留空保留
  const cfg = (dto && dto.config) || {};
  const editing = !!dto;
  const site = input({ value: cfg.baseUrl || 'https://gitlab.example.com', placeholder: 'https://gitlab.example.com' });
  const pat = input({ placeholder: editing ? uiText('留空保留已存 Token；填写则更换') : uiText('输入 Personal Access Token'), type: 'password' });

  /* REQ-2026-1702 仓库同步范围单选：新增（isNew 或尚无已存实例）默认「全部可访问的项目」；
     编辑已存实例按 config.syncScope 回填，存量无 syncScope 字段视同 'membership'
     （与后端缺失字段保持 membership=true 的存量行为一致），可手动切换。
     控件复用既有 pick-list/pick-item 单选范式（目标智能体下发面板同款），不新增组件/样式 */
  const SCOPE_OPTIONS = [['all', uiText('全部可访问的项目（推荐）')], ['membership', uiText('仅我参与的项目')]];
  let syncScope = (editing && !isNew) ? (cfg.syncScope === 'all' ? 'all' : 'membership') : 'all';
  openGitLabConnect._seq = (openGitLabConnect._seq || 0) + 1;
  const scopeGroupName = 'gitlab-sync-scope-' + openGitLabConnect._seq;   // 唯一 name，避免与页面其他单选组串扰
  const scopeRows = [];
  const scopeBox = h('div', { class: 'pick-list', role: 'radiogroup', 'aria-label': uiText('仓库同步范围'), style: 'max-height:none' },
    SCOPE_OPTIONS.map(([v, label]) => {
      const radio = h('input', { type: 'radio', name: scopeGroupName, value: v, checked: v === syncScope ? '' : null });
      const el = h('label', { class: 'pick-item' }, radio, h('span', { style: 'flex:1' }, label));
      radio.addEventListener('change', () => { if (radio.checked) { syncScope = v; syncScopeRows(); } });
      scopeRows.push({ el, radio });
      return el;
    }));
  function syncScopeRows() { scopeRows.forEach(({ el, radio }) => { el.style.background = radio.checked ? 'var(--selected-bg)' : ''; }); }
  syncScopeRows();

  /* REQ-2026-1705 连接诊断面板：消费后端 TestResult.diagnostics.items（八项固定顺序，不重排），
     每项三态 ok=正常（绿）/ fail=异常（红）/ unknown=未获取（灰，不计为连接失败）；
     label/value/reason/advice/note 均为后端给出的中文文案，前端直显、不硬编码项名、不拼接底层原文。
     面板纯展示、无交互控件；无 diagnostics（旧后端 / 编辑保存路径）不渲染，向导行为不变 */
  let diagPanel = null;   // 本轮已挂载的面板（null = 未挂载；每次重新测试先复位，避免旧面板吞掉本轮提示）
  /** 说明列：ok → 结果值（note 有则附注）；fail → 中文原因 + 可操作建议；unknown → 后端补充说明（无则留空） */
  function diagItemDesc(it) {
    if (it.status === 'ok') {
      return h('div', null, it.value || '', it.note && h('div', { class: 'hint' }, it.note));
    }
    if (it.status === 'fail') {
      return h('div', null,
        h('div', null, it.reason || ''),
        it.advice && h('div', { class: 'hint', style: 'margin-top:2px' }, it.advice));
    }
    return it.note || '';
  }
  function buildDiagPanel(result) {
    const items = (result.diagnostics && result.diagnostics.items) || [];
    if (!items.length) return null;
    const ok = !!result.ok;
    return h('div', { class: 'form-card', role: 'region', 'aria-label': uiText('连接诊断'), tabindex: '-1' },
      h('h4', null, icon(ok ? 'check' : 'alert', 15), uiText('连接诊断')),
      h('p', { class: 'hint', style: 'margin:0 0 12px;line-height:1.7' + (ok ? '' : ';color:var(--failed-fg)') },
        ok ? uiText("连接正常 · {0}", result.detail) : result.detail),
      table({
        cols: [{ label: uiText('项目') }, { label: uiText('结果') }, { label: uiText('说明') }],
        rows: items,
        render: it => [
          h('span', { style: 'white-space:nowrap' }, it.label),   // 项名不折行：说明列长文案时保持列宽稳定
          h('span', { class: 'bdg ' + (it.status === 'ok' ? 't-green' : it.status === 'fail' ? 't-red' : 't-gray') },
            it.status === 'ok' ? uiText('正常') : it.status === 'fail' ? uiText('异常') : uiText('未获取')),
          diagItemDesc(it),
        ],
      }));
  }

  const m = modal({
    title: (editing ? uiText('配置 ') : uiText('接入 ')) + option.name + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 600,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('实例与凭证')),
        inst.field,
        field({ label: uiText('实例 Base URL'), required: true, control: site,
          hint: uiText('完整地址：协议 + 域名/IP + 端口（自建若挂在子路径需一并填写）') }),
        field({ label: 'Personal Access Token', required: true, control: pat,
          hint: uiText('Token 需勾选 api scope；无需另填用户名，Token 即代表身份') })),
      h('div', { class: 'form-card' },
        h('h4', null, icon('refresh', 15), uiText('同步范围')),
        field({ label: uiText('仓库同步范围'), required: true, control: scopeBox,
          hint: uiText('决定仓库同步的项目范围：「全部可访问」含 Token 有权访问的全部项目；「仅我参与」仅含 Token 账号为成员的项目。修改后需重新同步生效') })),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          if (!/^https?:\/\//.test(site.value.trim())) return uiText('请填写正确的实例 Base URL（含 http/https）');
          if (!pat.value.trim() && !editing) return uiText('请填写 Personal Access Token');
          return null;
        },
        async () => {
          // REQ-2026-1705：重新测试先复位上一轮面板（失败重测时旧面板随新结果整体重渲染）
          if (diagPanel) { diagPanel.remove(); diagPanel = null; }
          const result = await submitWizard('gitlab', inst.value(), {
            name: inst.value(),
            category: 'repo', displayName: 'GitLab',
            config: { baseUrl: site.value.trim(), syncScope },
          }, pat.value.trim() ? { pat: pat.value.trim() } : null);
          // REQ-2026-1705：无论成功失败，只要返回 diagnostics 即渲染面板；无 diagnostics 行为不变
          const panel = buildDiagPanel(result);
          if (!result.ok) {
            // 失败：面板置于表单上方（表单保持可编辑），焦点落到面板便于键盘用户感知结果；
            // 原因已在面板展示，onFail 返回 true 跳过重复 toast
            if (panel) {
              m.overlay.querySelector('.modal-b').prepend(panel);
              diagPanel = panel;
              panel.focus();
            }
            throw new Error(result.detail);
          }
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("GitLab 接入成功，{0}", result.detail), 'cyan');
          showSavedStep(panel);   // REQ-2026-1702：保存成功后提供「立即重新同步」入口，不立即关窗；REQ-2026-1705：面板置于「配置已保存」卡片上方
        },
        // REQ-2026-1705 onFail：诊断面板已展示失败原因时跳过 toast；无面板（旧后端/网络错误）保持原 toast
        () => !!diagPanel) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });

  /* REQ-2026-1702 保存成功步：弹窗就地切为「配置已保存」，提供「立即重新同步」（复用 POST /api/repos/sync?instance=）
     与「完成」两个显式出口；同步成功回写当前项目仓库缓存（与代码库页「立即同步」同口径）并关窗重绘，
     失败保留弹窗可重试或直接完成（配置本身已保存，重新同步可稍后在代码库页触发） */
  function showSavedStep(panel) {
    const savedName = inst.value() || option.key;   // 实际落库实例名（留空 = 系统类型默认实例）
    const scopeLabel = (SCOPE_OPTIONS.find(([v]) => v === syncScope) || [])[1] || '';
    const body = m.overlay.querySelector('.modal-b');
    const foot = m.overlay.querySelector('.modal-f');
    // REQ-2026-1705：有诊断面板时置于「配置已保存」卡片上方；无面板（编辑保存路径）DOM 与改前一致
    body.replaceChildren(...(panel ? [panel] : []),
      h('div', { class: 'form-card' },
        h('h4', null, icon('check', 15), uiText('配置已保存')),
        h('p', { class: 'hint', style: 'line-height:1.7;margin:0' },
          uiText("实例「{0}」的仓库同步范围为「{1}」。同步后，可在「代码库」为产线选择仓库。", savedName, scopeLabel))));
    const doneBtn = h('button', { class: 'btn', onclick: () => { m.close(); render(); } }, uiText('完成'));
    const syncBtn = h('button', { class: 'btn primary', onclick: () => doResync() }, icon('refresh', 16), uiText('立即重新同步'));
    async function doResync() {
      const original = syncBtn.innerHTML;
      syncBtn.disabled = true; doneBtn.disabled = true;
      syncBtn.replaceChildren(spinner(), uiText(' 正在同步…'));
      try {
        const r = await API.syncRepos(savedName);
        if (r.lastError) throw new Error(r.lastError);
        refreshSettingsRepos(savedName, 'gitlab', r);
        toast(uiText("已同步 {0} 个仓库", r.itemCount), 'green');
        m.close();
        render();
      } catch (e) {
        toast(uiText("同步失败：{0}", e.message), 'red');
        syncBtn.disabled = false; doneBtn.disabled = false;
        syncBtn.innerHTML = original;
      }
    }
    foot.replaceChildren(doneBtn, syncBtn);
    toast(uiText('GitLab 配置已保存'));
    setTimeout(() => syncBtn.focus(), 60);   // 原提交按钮已移除，焦点落到新的主操作
  }

  setTimeout(() => site.focus(), 60);
}

/* ---------- REQ-2026-1729：接入 Gitea/Forgejo（共享向导工厂，结构逐字仿 openGitLabConnect） ----------
   契约：docs/design/2026-12-25-req-2026-1729-gitea-forgejo-source.md §4/§5/§8.2。
   gitea/forgejo 共用一套向导：实例名 / Base URL / 访问令牌 / 可选 SSH 端口 / 同步范围（全部/参与/星标）；
   保存前强制测试连接（connect 探活失败不落 connected，AC1）；编辑凭证留空保留（submitWizard 既有语义）；
   诊断九项为通用 items 直显（label/value/reason/advice/note 均后端中文，零新组件，REQ-2026-1705 范式）；
   令牌不回显（password 框、编辑不预填）、不打印。 */
function openGiteaFamilyConnect(productKey) {
  const productName = productKey === 'forgejo' ? 'Forgejo' : 'Gitea';
  return function (integration, provKey, targetKey, instance, isNew) {
    const option = integration.options.find(o => o.key === targetKey);
    const inst = instanceNameField(option.key, instance, isNew);
    const dto = isNew ? null : findDto(option.key, instance);   // 编辑模式：预填已存 config，凭证可留空保留
    const cfg = (dto && dto.config) || {};
    const editing = !!dto;
    const site = input({ value: cfg.baseUrl || '', placeholder: 'http://gitea.example.com:3000' });
    const pat = input({ placeholder: editing ? uiText('留空保留已存令牌；填写则更换') : uiText('输入访问令牌'), type: 'password' });
    const sshPort = input({ value: cfg.sshPort != null ? String(cfg.sshPort) : '', placeholder: uiText('可选，如 2222'), type: 'number' });

    /* 同步范围单选（all/membership/starred）：新建默认 all；编辑按 config.syncScope 回填，缺失视同 all；
       控件复用既有 pick-list/pick-item 单选范式（GitLab 向导同款），唯一 name 避免与页面其他单选组串扰 */
    const SCOPE_OPTIONS = [['all', uiText('全部可访问的仓库（推荐）')], ['membership', uiText('仅我参与的仓库')], ['starred', uiText('仅星标的仓库')]];
    let syncScope = (editing && !isNew) ? (cfg.syncScope === 'membership' || cfg.syncScope === 'starred' ? cfg.syncScope : 'all') : 'all';
    openGiteaFamilyConnect._seq = (openGiteaFamilyConnect._seq || 0) + 1;
    const scopeGroupName = productKey + '-sync-scope-' + openGiteaFamilyConnect._seq;
    const scopeRows = [];
    const scopeBox = h('div', { class: 'pick-list', role: 'radiogroup', 'aria-label': uiText('仓库同步范围'), style: 'max-height:none' },
      SCOPE_OPTIONS.map(([v, label]) => {
        const radio = h('input', { type: 'radio', name: scopeGroupName, value: v, checked: v === syncScope ? '' : null });
        const el = h('label', { class: 'pick-item' }, radio, h('span', { style: 'flex:1' }, label));
        radio.addEventListener('change', () => { if (radio.checked) { syncScope = v; syncScopeRows(); } });
        scopeRows.push({ el, radio });
        return el;
      }));
    function syncScopeRows() { scopeRows.forEach(({ el, radio }) => { el.style.background = radio.checked ? 'var(--selected-bg)' : ''; }); }
    syncScopeRows();

    /* 连接诊断面板：消费后端 TestResult.diagnostics.items（九项固定顺序，不重排），
       每项三态 ok/fail/unknown；文案均后端中文给出，前端直显、不硬编码项名、不拼接底层原文（GitLab 八项同范式） */
    let diagPanel = null;   // 本轮已挂载的面板（null = 未挂载；每次重新测试先复位）
    function diagItemDesc(it) {
      if (it.status === 'ok') {
        return h('div', null, it.value || '', it.note && h('div', { class: 'hint' }, it.note));
      }
      if (it.status === 'fail') {
        return h('div', null,
          h('div', null, it.reason || ''),
          it.advice && h('div', { class: 'hint', style: 'margin-top:2px' }, it.advice));
      }
      return it.note || '';
    }
    function buildDiagPanel(result) {
      const items = (result.diagnostics && result.diagnostics.items) || [];
      if (!items.length) return null;
      const ok = !!result.ok;
      return h('div', { class: 'form-card', role: 'region', 'aria-label': uiText('连接诊断'), tabindex: '-1' },
        h('h4', null, icon(ok ? 'check' : 'alert', 15), uiText('连接诊断')),
        h('p', { class: 'hint', style: 'margin:0 0 12px;line-height:1.7' + (ok ? '' : ';color:var(--failed-fg)') },
          ok ? uiText("连接正常 · {0}", result.detail) : result.detail),
        table({
          cols: [{ label: uiText('项目') }, { label: uiText('结果') }, { label: uiText('说明') }],
          rows: items,
          render: it => [
            h('span', { style: 'white-space:nowrap' }, it.label),
            h('span', { class: 'bdg ' + (it.status === 'ok' ? 't-green' : it.status === 'fail' ? 't-red' : 't-gray') },
              it.status === 'ok' ? uiText('正常') : it.status === 'fail' ? uiText('异常') : uiText('未获取')),
            diagItemDesc(it),
          ],
        }));
    }

    const m = modal({
      title: (editing ? uiText('配置 ') : uiText('接入 ')) + option.name + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 600,
      body: [
        h('div', { class: 'form-card' },
          h('h4', null, icon('gear', 15), uiText('实例与凭证')),
          inst.field,
          field({ label: uiText('实例 Base URL'), required: true, control: site,
            hint: uiText('完整地址：协议 + IP/域名 + 端口，如 http://gitea.example.com:3000（自建若挂在子路径需一并填写）') }),
          field({ label: uiText('访问令牌'), required: !editing, control: pat,
            hint: uiText('源端「设置 → 应用 → 生成令牌」创建；仅加密落库，绝不回显') }),
          field({ label: uiText('SSH 端口'), control: sshPort,
            hint: uiText('源端 SSH 服务端口（如 2222/2223），仅用于连接诊断，不影响 HTTPS 拉取') })),
        h('div', { class: 'form-card' },
          h('h4', null, icon('refresh', 15), uiText('同步范围')),
          field({ label: uiText('仓库同步范围'), required: true, control: scopeBox,
            hint: uiText('决定仓库同步的范围：「全部可访问」含令牌有权访问的全部仓库；「仅我参与」仅含令牌账号拥有或参与的仓库；「仅星标」仅含令牌账号星标的仓库。修改后需重新同步生效') })),
      ],
      footer: [
        h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
        h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
          () => {
            const iv = inst.validate();
            if (iv) return iv;
            if (!/^https?:\/\//.test(site.value.trim())) return uiText('请填写正确的实例 Base URL（含 http/https）');
            if (!pat.value.trim() && !editing) return uiText('请填写访问令牌');
            const sp = sshPort.value.trim();
            if (sp && (!/^\d+$/.test(sp) || Number(sp) < 1 || Number(sp) > 65535)) return uiText('SSH 端口需为 1-65535 的整数');
            return null;
          },
          async () => {
            // 重新测试先复位上一轮面板（失败重测时旧面板随新结果整体重渲染）
            if (diagPanel) { diagPanel.remove(); diagPanel = null; }
            const config = { baseUrl: site.value.trim(), syncScope };
            const sp = sshPort.value.trim();
            if (sp) config.sshPort = Number(sp);
            const result = await submitWizard(productKey, inst.value(), {
              name: inst.value(),
              category: 'repo', displayName: productName,
              config,
            }, pat.value.trim() ? { pat: pat.value.trim() } : null);
            // 无论成功失败，只要返回 diagnostics 即渲染面板；无 diagnostics（编辑保存路径）行为不变
            const panel = buildDiagPanel(result);
            if (!result.ok) {
              // 失败：面板置于表单上方（表单保持可编辑），焦点落到面板；原因已在面板展示，onFail 跳过重复 toast
              if (panel) {
                m.overlay.querySelector('.modal-b').prepend(panel);
                diagPanel = panel;
                panel.focus();
              }
              throw new Error(result.detail);
            }
            option.status = 'connected';
            option.note = uiText("已连接 · {0}", result.detail);
            logActivity(uiText("{0} 接入成功，{1}", productName, result.detail), 'cyan');
            showSavedStep(panel);
          },
          // onFail：诊断面板已展示失败原因时跳过 toast；无面板（网络错误等）保持原 toast
          () => !!diagPanel) }, icon('hd-connector', 16), uiText('测试并接入')),
      ],
    });

    /* 保存成功步（GitLab 同构）：「立即重新同步」调对应快照同步 API；
       仅当同步实例 = 当前项目绑定 repo 源时回写 DB.repos（repoApiPair 同口径），其他实例不动当前项目缓存 */
    function showSavedStep(panel) {
      const savedName = inst.value() || option.key;   // 实际落库实例名（留空 = 系统类型默认实例）
      const scopeLabel = (SCOPE_OPTIONS.find(([v]) => v === syncScope) || [])[1] || '';
      const body = m.overlay.querySelector('.modal-b');
      const foot = m.overlay.querySelector('.modal-f');
      body.replaceChildren(...(panel ? [panel] : []),
        h('div', { class: 'form-card' },
          h('h4', null, icon('check', 15), uiText('配置已保存')),
          h('p', { class: 'hint', style: 'line-height:1.7;margin:0' },
            uiText("实例「{0}」的仓库同步范围为「{1}」。同步后，可在「代码库」为产线选择仓库。", savedName, scopeLabel))));
      const doneBtn = h('button', { class: 'btn', onclick: () => { m.close(); render(); } }, uiText('完成'));
      const syncBtn = h('button', { class: 'btn primary', onclick: () => doResync() }, icon('refresh', 16), uiText('立即重新同步'));
      async function doResync() {
        const original = syncBtn.innerHTML;
        syncBtn.disabled = true; doneBtn.disabled = true;
        syncBtn.replaceChildren(spinner(), uiText(' 正在同步…'));
        try {
          const r = await (productKey === 'forgejo' ? API.syncForgejoRepos(savedName) : API.syncGiteaRepos(savedName));
          if (r.lastError) throw new Error(r.lastError);
          refreshSettingsRepos(savedName, productKey, r);
          toast(uiText("已同步 {0} 个仓库", r.itemCount), 'green');
          m.close();
          render();
        } catch (e) {
          toast(uiText("同步失败：{0}", e.message), 'red');
          syncBtn.disabled = false; doneBtn.disabled = false;
          syncBtn.innerHTML = original;
        }
      }
      foot.replaceChildren(doneBtn, syncBtn);
      toast(uiText("{0} 配置已保存", productName));
      setTimeout(() => syncBtn.focus(), 60);   // 原提交按钮已移除，焦点落到新的主操作
    }

    setTimeout(() => site.focus(), 60);
  };
}

/* 函数声明提升：CONNECT_WIZARDS 注册表（本文件前部求值）引用安全 */
function openGiteaConnect(integration, provKey, targetKey, instance, isNew) {
  return openGiteaFamilyConnect('gitea')(integration, provKey, targetKey, instance, isNew);
}
function openForgejoConnect(integration, provKey, targetKey, instance, isNew) {
  return openGiteaFamilyConnect('forgejo')(integration, provKey, targetKey, instance, isNew);
}

/* ---------- 接入 Jenkins（URL + 用户名 + API Token + Job 约定） ---------- */
function openJenkinsConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);
  const cfg = (dto && dto.config) || {};
  const editing = !!dto;
  const site = input({ value: cfg.baseUrl || 'https://jenkins.example.com', placeholder: 'https://jenkins.example.com' });
  const user = input({ value: 'lightout-bot', placeholder: uiText('专用账号（最小权限）') });
  const token = input({ placeholder: editing ? uiText('留空保留已存凭证（用户名一并保留）') : uiText('输入 API Token'), type: 'password' });
  const jobPrefix = input({ value: cfg.jobPattern || 'lightout-*', placeholder: uiText('如 lightout-*') });
  // REQ-2026-1519：Jenkins 保持仅 origin 回落的现状语义（不读配置基地址），子路径部署时追加 API.basePath
  const hookUrl = input({ value: location.origin + API.basePath + '/api/webhooks/jenkins', disabled: true });

  const m = modal({
    title: (editing ? uiText('配置 ') : uiText('接入 ')) + option.name + (inst.value() ? uiText("（实例 {0}）", inst.value()) : ''), width: 600,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('实例与凭证')),
        inst.field,
        field({ label: 'Jenkins URL', required: true, control: site,
          hint: uiText('完整地址；若挂在反向代理子路径下需一并填写') }),
        field({ label: uiText('用户名'), required: true, control: user }),
        field({ label: 'API Token', required: true, control: token,
          hint: uiText('Jenkins → 用户 → 安全 → API Token；API Token 认证可豁免 CSRF crumb，请勿使用登录口令') })),
      h('div', { class: 'form-card' },
        h('h4', null, icon('tasks', 15), uiText('Job 约定与回调')),
        field({ label: uiText('Job 命名约定'), required: true, control: jobPrefix,
          hint: uiText('流水线模块按此约定发现 Job 与视图') }),
        field({ label: uiText('Webhook 回调地址'), control: hookUrl,
          hint: uiText('需在 Jenkins Job（Generic Webhook Trigger 等插件）或全局通知中配置。X-Jenkins-Token 需与平台 webhook_secrets 中该实例键（实例名，默认实例键=系统类型）的值一致；多实例共用此 URL，凭 Token 区分') })),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          if (!/^https?:\/\//.test(site.value.trim())) return uiText('请填写正确的 Jenkins URL（含 http/https）');
          const uv = user.value.trim(), tv = token.value.trim();
          if (!uv && !tv) { if (!editing) return uiText('请填写用户名'); }
          else if (!uv) return uiText('请填写用户名');
          else if (!tv) return uiText('请填写 API Token');
          if (!jobPrefix.value.trim()) return uiText('请填写 Job 命名约定');
          return null;
        },
        async () => {
          const creds = user.value.trim() && token.value.trim()
            ? { username: user.value.trim(), apiToken: token.value.trim() } : null;
          const result = await submitWizard('jenkins', inst.value(), {
            name: inst.value(),
            category: 'cicd', displayName: 'Jenkins',
            config: { baseUrl: site.value.trim(), jobPattern: jobPrefix.value.trim() },
          }, creds);
          if (!result.ok) throw new Error(result.detail);
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("Jenkins 接入成功，{0}", result.detail), 'cyan');
          m.close();
          toast(uiText('Jenkins 连接成功'));
          render();
        }) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });
  setTimeout(() => site.focus(), 60);
}

/* ---------- 接入飞书项目（凭证 + 状态映射向导） ---------- */
function openFeishuConnect(integration, provKey, targetKey, instance, isNew) {
  const option = integration.options.find(o => o.key === targetKey);
  const inst = instanceNameField(option.key, instance, isNew);
  const dto = isNew ? null : findDto(option.key, instance);
  const editing = !!dto;
  const appId = input({ placeholder: 'cli_a1xxxxxxxxxxxx', id: 'fs-appid' });
  const secret = input({ placeholder: editing ? uiText('留空保留已存凭证（App ID 一并保留）') : uiText('输入 App Secret'), id: 'fs-secret', type: 'password' });
  const mapper = statusMapper(FS_NODES, normalizeStatusMap((dto && dto.config && dto.config.statusMap)) || FS_DEFAULT_MAP);

  const m = modal({
    title: uiText("{0}飞书项目{1}", (editing ? uiText('配置 ') : uiText('接入 ')), (inst.value() ? uiText("（实例 {0}）", inst.value()) : '')), width: 600,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('gear', 15), uiText('应用凭证')),
        inst.field,
        field({ label: 'App ID', required: true, control: appId,
          hint: uiText('飞书开放平台 · 企业自建应用；需开通「飞书项目」权限包，通常需企业管理员审批') }),
        field({ label: 'App Secret', required: true, control: secret })),
      h('div', { class: 'form-card' },
        h('h4', null, icon('tasks', 15), uiText('状态映射'),
          h('span', { class: 'dim', style: 'font-weight:400;font-size:11.5px' }, uiText('飞书工作流节点为自定义，需映射到产线统一状态'))),
        mapper.el,
        h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3)' },
          uiText('真实接入时节点列表通过飞书项目 Open API 拉取；同步按此映射转换，产线侧状态回写按映射逆向流转。'))),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', id: 'fs-connect-btn', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const iv = inst.validate();
          if (iv) return iv;
          const av = appId.value.trim(), sv = secret.value.trim();
          if (!av && !sv) { if (!editing) return uiText('请填写 App ID'); }
          else if (!av) return uiText('请填写 App ID');
          else if (!sv) return uiText('请填写 App Secret');
          return null;
        },
        async () => {
          const secrets = appId.value.trim() && secret.value.trim()
            ? { appId: appId.value.trim(), appSecret: secret.value.trim() } : null;
          const result = await submitWizard('feishu', inst.value(), {
            name: inst.value(),
            category: 'req', displayName: uiText('飞书项目'),
            config: { statusMap: Object.fromEntries(mapper.values()) },
          }, secrets);
          if (!result.ok) throw new Error(result.detail);
          option.status = 'connected';
          option.note = uiText("已连接 · {0}", result.detail);
          logActivity(uiText("飞书项目已完成接入：应用 {0}…，状态映射配置生效", appId.value.trim().slice(0, 10)), 'cyan');
          m.close();
          toast(uiText('飞书项目连接成功'));
          render();
        }) }, icon('hd-connector', 16), uiText('测试并接入')),
    ],
  });
  setTimeout(() => appId.focus(), 60);
}

/* ---------- 阿里云平台级共享凭证（长期 AK/SK | RAM 角色）：后续阿里云 OpenAPI 统一复用 ---------- */
/* RoleArn / 会话名校验：与后端 aliyun-common.ts ROLE_ARN_PATTERN 及 STS RoleSessionName 规则同口径，
   改动须双侧同步（REQ-2026-1535 设计 §2.2/§2.3） */
const ALIYUN_ROLE_ARN_PATTERN = /^acs:ram::\d{5,}:role\/[\w.-]+$/;
const ALIYUN_SESSION_NAME_PATTERN = /^[a-zA-Z0-9.@_-]{2,64}$/;

function aliyunCredentialPanel(cred) {
  const configured = cred ? cred.configured : false;
  const hint = cred ? cred.accessKeyHint : null;
  const time = cred ? cred.updatedAt : null;
  // DTO 新字段（REQ-2026-1535）：旧 BFF 无 credentialType/roleArn → 回落 ak/null 兼容
  const credType = cred && cred.credentialType === 'ramRole' ? 'ramRole' : 'ak';
  const roleArn = cred && cred.roleArn ? cred.roleArn : null;
  return panel({
    title: [icon('hd-key', 16), uiText('共享凭证')], sub: uiText('供 AgentCore、ECS 等阿里云服务使用'),
    actions: [
      h('button', { class: 'btn sm primary', onclick: () => openAliyunCredential(cred) },
        configured ? uiText('配置') : uiText('配置凭证')),
      configured ? h('button', { class: 'btn sm ghost', onclick: () => clearAliyunCredentialLocal() }, uiText('清除')) : null,
      h('button', { class: 'btn sm ghost', onclick: () => openInstallAuthorizationModal() }, uiText('查看授权策略')),
    ],
    body: [
      h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
        configured ? badge(uiText('已配置'), 'green') : badge(uiText('未配置'), 'gray'),
        hint ? h('span', { class: 'mono', style: 'font-size:12.5px;color:var(--ink2)' }, hint) : null,
        configured ? h('span', { class: 'dim', style: 'font-size:12px' },
          uiText("凭证类型：{0}", (credType === 'ramRole' ? uiText('RAM 角色') : uiText('长期 AK/SK')))) : null,
        configured && credType === 'ramRole' && roleArn
          ? h('span', { class: 'mono', style: 'font-size:12.5px;color:var(--ink2)' }, 'RoleArn：' + roleArn) : null,
        time ? h('span', { class: 'dim', style: 'font-size:12px' }, uiText("更新于 {0}", String(time).replace('T', ' ').slice(0, 16))) : null),
      h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3);margin-top:8px' },
        uiText('建议使用 RAM 角色获取临时凭证。云效组织的访问令牌在「数据源接入」中管理。')),
    ],
  });
}

function clearAliyunCredentialLocal() {
  confirmDlg({
    title: uiText('清除阿里云凭证'), danger: true, okText: uiText('确认清除'),
    text: uiText('将删除平台级阿里云凭证（长期 AK/SK 或 RAM 角色配置，不影响各数据源已单独保存的凭证），后续依赖该共享凭证的阿里云 API 调用将失效。'),
    onOk: () => {
      API.clearAliyunCredential()
        .then(() => { toast(uiText('阿里云凭证已清除')); render(); })
        .catch(e => toast(uiText("清除失败：{0}", e.message), 'red'));
    },
  });
}

/* ============================================================
   安装授权（REQ-2026-1547，第一阶段）：查看授权策略弹窗
   —— 权限体检（granted/missing/…）+ 需挂载策略清单（系统策略名 + 自定义策略 JSON 拷贝）
   ============================================================ */

/** 能力状态 → 徽标 */
function installCapBadge(state) {
  const map = {
    granted: badge(uiText('已授权'), 'green'),
    missing: badge(uiText('缺权限'), 'red'),
    error: badge(uiText('未知'), 'gray'),
    unconfigured: badge(uiText('未配置'), 'gray'),
  };
  return map[state] || badge(state || uiText('未知'), 'gray');
}

/* 安装授权弹窗可选产品（REQ-2026-1565，设计 §3.1）：key→Sid 映射 + 底部说明短名。
   顺序即体检表 CAPABILITIES 顺序，也是底部覆盖说明的列举顺序。
   必选能力（agentcore/devops/sls）不在此表：无勾选框，对应 Statement 恒保留。
   勾选框渲染判据 = 本白名单（按 c.key 命中），不以 !c.required 驱动。 */
const INSTALL_OPTIONAL_PRODUCTS = [
  { key: 'ecs',        sid: 'EcsReadOnly',                short: 'ECS' },
  { key: 'rds',        sid: 'RdsReadOnly',                short: 'RDS' },
  { key: 'acr',        sid: 'AcrReadOnly',                short: 'ACR' },
  { key: 'ack',        sid: 'AckReadOnly',                short: 'ACK' },
  { key: 'cloudphone', sid: 'CloudPhoneReadOnlyOptional', short: uiText('云手机') },
];

/* 按勾选集合裁剪自定义策略文档（REQ-2026-1565，设计 §4.1）：纯函数，不改动入参 DTO。
   仅移除「未勾选可选产品」的 Sid；不在可选映射内的 Sid（必选三条及未来新增）恒保留；
   保留 Statement 相对顺序，Version 及其余顶层字段原样透传。 */
function buildSelectedPolicyDocument(fullDoc, selectedKeys) {
  const removedSids = new Set(
    INSTALL_OPTIONAL_PRODUCTS.filter(p => !selectedKeys.has(p.key)).map(p => p.sid));
  return { ...fullDoc, Statement: fullDoc.Statement.filter(s => !removedSids.has(s.Sid)) };
}

/** 渲染权限体检 + 授权策略（返回 DOM 数组，注入弹窗 body） */
function renderInstallAuthorization(status) {
  const nodes = [];
  // 勾选态：本次渲染的局部闭包变量，默认全选、不持久化（REQ-2026-1565 D4）；
  // 弹窗每次打开都重新拉取并重建渲染，天然回到全选。未配置凭证态无体检表即无勾选框，
  // selected 保持全选 → ② 输出全量策略，与现状逐字一致（设计 §5，D6）。
  const selected = new Set(INSTALL_OPTIONAL_PRODUCTS.map(p => p.key));
  const optionalKeys = new Set(INSTALL_OPTIONAL_PRODUCTS.map(p => p.key));

  // ② 策略展示与底部覆盖说明节点：先建引用，勾选 onchange 经 syncPolicy 原位同步（设计 §4.3），
  // 不重建体检表、不 replaceChildren 弹窗 body，保持状态徽标/滚动位置/焦点稳定。
  const policyPre = h('pre', { style: 'flex:1;max-height:200px;overflow:auto;margin:0;padding:10px;background:var(--bg1);border:1px solid var(--line);border-radius:8px;font-size:11px;line-height:1.5;color:var(--ink2);white-space:pre-wrap;word-break:break-all' });
  const coverageHint = h('span', { class: 'hint' });
  const syncPolicy = () => {
    const doc = buildSelectedPolicyDocument(status.customPolicyDocument, selected);
    policyPre.textContent = JSON.stringify(doc, null, 2);
    // 底部覆盖说明（设计 §4.2）：前缀 + 已勾选短名（按白名单顺序）+ 固定尾部；全部取消时无前导 ' / '
    const shorts = INSTALL_OPTIONAL_PRODUCTS.filter(p => selected.has(p.key)).map(p => p.short);
    const tail = uiText('云效 / SLS 只读 + STS AssumeRole。');
    coverageHint.textContent = uiText("策略名 {0}：覆盖 {1}", status.customPolicyName, (shorts.length ? shorts.join(' / ') + ' / ' + tail : tail));
  };

  // —— 权限体检 ——
  const credBadge = status.credentialConfigured ? badge(uiText('已配置'), 'green') : badge(uiText('未配置'), 'gray');
  nodes.push(h('div', { class: 'form-card' },
    h('h4', null, icon('hd-cloud-check', 15), uiText(' 权限体检'),
      h('span', { class: 'dim', style: 'font-weight:400;font-size:11.5px;margin-left:8px' }, uiText('用当前平台共享凭证实测各能力的授权情况'))),
    h('div', { style: 'display:flex;align-items:center;gap:10px;margin-bottom:10px' },
      h('span', { class: 'dim', style: 'font-size:12.5px' }, uiText('平台共享凭证')), credBadge),
    status.credentialConfigured
      ? h('div', { style: 'max-height:280px;overflow:auto;border:1px solid var(--line);border-radius:8px' },
          h('table', { class: 'tbl' },
            h('thead', null, h('tr', null, h('th', null, uiText('能力')), h('th', null, uiText('状态')), h('th', null, uiText('说明')))),
            h('tbody', null, (status.capabilities || []).map(c =>
              h('tr', null,
                // 可选行（key 命中白名单）：能力名前加勾选框，默认勾选；label 包裹使点击能力名同样切换。
                // 必选行保持纯文本 + required 星号逐字不动（REQ-2026-1565，设计 §3.3）。
                h('td', null, optionalKeys.has(c.key)
                  ? h('label', { style: 'display:inline-flex;align-items:center;gap:6px;cursor:pointer' },
                      h('input', {
                        type: 'checkbox', checked: true,
                        'aria-label': uiText("纳入自定义策略：{0}", c.label),
                        onchange: e => {
                          if (e.target.checked) selected.add(c.key); else selected.delete(c.key);
                          syncPolicy();
                        },
                      }),
                      h('span', null, c.label))
                  : c.label + (c.required ? ' *' : '')),
                h('td', null, installCapBadge(c.state)),
                h('td', { style: 'font-size:11.5px;color:var(--ink3)' },
                  c.state === 'missing' && c.detail ? c.detail : c.hint))))))
      : h('div', { class: 'hint', style: 'font-size:12px' },
          uiText('尚未配置平台共享阿里云凭证：请先点「配置凭证」完成后再回来看体检结果。下方仍可复制授权策略。')),
    // 勾选语义 legend（仅已配置态，设计 §3.4）：勾选只影响下方策略生成，体检状态列仍按实测展示（D5）
    status.credentialConfigured
      ? h('div', { class: 'hint', style: 'font-size:11.5px;margin-top:8px' },
          uiText('取消勾选产品可将对应授权从下方自定义策略中移除；带 * 的能力为必选，始终保留。'))
      : null));

  // —— 如何授权 ——
  nodes.push(h('div', { class: 'form-card' },
    h('h4', null, icon('hd-lock', 15), uiText(' 如何授权'),
      h('span', { class: 'dim', style: 'font-weight:400;font-size:11.5px;margin-left:8px' }, uiText('挂载到你的运行时主体（RAM 用户 / RAM 角色）'))),
    h('div', { class: 'hint', style: 'font-size:12px;margin-bottom:10px' },
      uiText('在 RAM 控制台（访问控制 → 身份管理 → 用户/角色 → 添加权限）按下方两条逐一挂载，即可一次满足本产品全部阿里云调用；AgentCore 为官方系统策略，控制台按名字搜索即可。')),

    h('label', { class: 'f' },
      h('span', { class: 'fl' }, uiText('① 系统策略（AgentCore）')),
      copyChip(status.agentcoreSystemPolicyFull),
      h('span', { class: 'hint' }, uiText('官方系统策略，内容为 agentcore:*：一次授予 AgentCore 全部 API，未来新增自动覆盖，无需维护。'))),

    h('label', { class: 'f' },
      h('span', { class: 'fl' }, uiText('② 自定义策略（其余服务 · JSON）')),
      h('div', { style: 'display:flex;gap:6px;align-items:flex-start' },
        policyPre,
        // 复制点击时读当前展示文本，保证「复制 == 当前勾选态展示」逐字一致（设计 §4.3）；toast 文案逐字不动
        h('button', { class: 'btn sm ghost', style: 'flex-shrink:0', onclick: () => copyText(policyPre.textContent).then(ok => toast(ok ? uiText('已复制自定义策略 JSON') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')) },
          icon('hd-copy', 13), uiText('复制'))),
      coverageHint)));

  syncPolicy(); // 初始化渲染后同步一次（默认全选态；未配置态等价全量，设计 §5）
  return nodes;
}

/** 「查看授权策略」按钮入口：打开弹窗（加载态），拉取体检与策略后渲染 */
function openInstallAuthorizationModal() {
  const body = h('div', { style: 'display:flex;align-items:center;gap:10px;color:var(--ink2);padding:6px 0' },
    spinner(), h('span', null, uiText('正在体检权限、准备授权策略…')));
  const m = modal({
    title: uiText('查看授权策略'), width: 680,
    body,
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, uiText('关闭'))],
  });
  const box = m.overlay.querySelector('.modal-b');
  API.getInstallAuthorization()
    .then(r => { box.replaceChildren(...renderInstallAuthorization(r.status)); })
    .catch(e => {
      box.replaceChildren(h('div', { class: 'hint', style: 'font-size:12.5px' },
        uiText("加载失败：{0}。请确认后端已启动后重试。", e.message)));
    });
}

function openAliyunCredential(cred) {
  const editing = !!(cred && cred.configured);
  // 编辑态按 DTO credentialType 预选（旧 BFF 无该字段 → 按 ak 兼容）
  const storedType = cred && cred.credentialType === 'ramRole' ? 'ramRole' : 'ak';
  const ak = input({ placeholder: editing ? uiText('留空保留已存凭证（更换需与 Secret 成对填写）') : uiText('LTAI5t…（建议使用 RAM 子账号）') });
  const sk = input({ placeholder: editing ? uiText('留空保留已存 Secret') : uiText('输入 AccessKey Secret'), type: 'password' });
  // RoleArn 为标识非密钥，DTO 明文回显 → 编辑态预填；会话名/有效期不回显，留空=保留已存/缺省
  const roleArn = input({ placeholder: uiText('acs:ram::1234567890123456:role/角色名'),
    value: editing && storedType === 'ramRole' && cred.roleArn ? cred.roleArn : '' });
  const sessionName = input({ placeholder: uiText('缺省 lightout-dashboard') });
  const duration = input({ placeholder: uiText('缺省 3600（900–43200）'), type: 'number' });
  duration.min = '900'; duration.max = '43200'; duration.step = '1';

  const typeSel = select({
    options: [{ value: 'ak', label: uiText('长期 AK/SK') }, { value: 'ramRole', label: uiText('RAM 角色') }],
    value: editing ? storedType : 'ak',
    onChange: () => applyType(),
  });

  const akField = field({ label: 'AccessKey ID', required: true, control: ak,
    hint: uiText('阿里云控制台 → AccessKey 管理；AK ID 以 LTAI 开头（标识，非密钥）') });
  const skField = field({ label: 'AccessKey Secret', required: true, control: sk,
    hint: uiText('密钥加密保存，之后不会显示。') });
  const ramBlock = h('div', null,
    field({ label: 'RoleArn', required: true, control: roleArn,
      hint: uiText('RAM 控制台 → 角色详情页可复制 ARN；格式 acs:ram::<账号ID>:role/<角色名>') }),
    field({ label: uiText('会话名（可选）'), control: sessionName,
      hint: uiText('操作审计中区分实际操作者；2–64 个字符，仅限字母/数字与 . @ - _') }),
    field({ label: uiText('有效期秒（可选）'), control: duration,
      hint: uiText('临时凭证有效期 900–43200 秒，且不能超过角色的最大会话时间 MaxSessionDuration') }));

  /* 更新 field() 的 label/hint 文案（结构：span.fl 首个文本节点 + span.hint） */
  const setFieldText = (el, label, hint) => {
    const fl = el.querySelector('.fl');
    if (fl && fl.firstChild) fl.firstChild.nodeValue = label;
    const hn = el.querySelector('.hint');
    if (hn && hint != null) hn.textContent = hint;
  };
  /* 切换凭证类型：即时显隐 RAM 角色字段，AK/SK 调整为「基础凭证（需 sts:AssumeRole 权限）」口径 */
  function applyType() {
    const ram = typeSel.value === 'ramRole';
    ramBlock.style.display = ram ? '' : 'none';
    setFieldText(akField, ram ? uiText('基础 AccessKey ID') : 'AccessKey ID',
      ram ? uiText('需具备 sts:AssumeRole 权限的 RAM 用户长期 AK；AK ID 以 LTAI 开头（标识，非密钥）')
        : uiText('阿里云控制台 → AccessKey 管理；AK ID 以 LTAI 开头（标识，非密钥）'));
    setFieldText(skField, ram ? uiText('基础 AccessKey Secret') : 'AccessKey Secret', null);
    if (!editing) ak.placeholder = ram ? uiText('LTAI5t…（需 sts:AssumeRole 权限）') : uiText('LTAI5t…（建议使用 RAM 子账号）');
  }

  const m = modal({
    title: uiText("{0}阿里云凭证", (editing ? uiText('更新 ') : uiText('配置 '))), width: 560,
    body: [
      h('div', { class: 'form-card' },
        h('h4', null, icon('tasks', 15), uiText('访问凭证'),
          h('span', { class: 'dim', style: 'font-weight:400;font-size:11.5px' }, uiText('一套凭证全站复用'))),
        field({ label: uiText('凭证类型'), control: typeSel,
          hint: uiText('RAM 角色：以基础 AK/SK 扮演角色，AssumeRole 换取自动过期的 STS 临时凭证（推荐，最小权限）') }),
        akField, skField, ramBlock),
      h('div', { class: 'hint', style: 'font-size:11.5px;color:var(--ink3)' },
        uiText('保存前会验证 ECS 地域查询权限。使用 RAM 角色时，还会检查能否获取临时凭证。')),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          const akv = ak.value.trim(), skv = sk.value.trim();
          if (!akv && !skv) { if (!editing) return uiText('请填写 AccessKey ID'); }
          else if (!akv || !skv) return uiText('更换凭证需同时填写 AccessKey ID 与 AccessKey Secret（成对）');
          if (typeSel.value === 'ramRole') {
            const arv = roleArn.value.trim();
            // 留空保留已存：编辑态已存 RoleArn 可由后端合并继承（设计 §4.3），否则必填拦截
            if (!arv && !(editing && storedType === 'ramRole' && cred.roleArn))
              return uiText('RAM 角色模式需填写 RoleArn（格式 acs:ram::<账号ID>:role/<角色名>，可在 RAM 控制台角色详情页查看）');
            if (arv && !ALIYUN_ROLE_ARN_PATTERN.test(arv))
              return uiText('RoleArn 格式不符：应为 acs:ram::<账号ID>:role/<角色名>（如 acs:ram::1234567890123456:role/hd-dashboard，可在 RAM 控制台角色详情页查看）');
            const snv = sessionName.value.trim();
            if (snv && !ALIYUN_SESSION_NAME_PATTERN.test(snv))
              return uiText('会话名需为 2–64 个字符，仅限字母/数字与 . @ - _');
            const dv = duration.value.trim();
            if (dv !== '') {
              const dn = Number(dv);
              if (!Number.isInteger(dn) || dn < 900 || dn > 43200)
                return uiText('有效期需为 900–43200 秒之间的整数（且不能超过角色的最大会话时间 MaxSessionDuration，可在 RAM 控制台角色详情页调整）');
            }
          }
          return null;
        },
        async () => {
          const akv = ak.value.trim(), skv = sk.value.trim();
          const type = typeSel.value;
          // 载荷恒显式带 credentialType（设计 §11）；仅传非空字段，留空=保留已存（后端合并规则 §4.3）
          const payload = { credentialType: type };
          if (akv && skv) { payload.accessKeyId = akv; payload.accessKeySecret = skv; }
          if (type === 'ramRole') {
            const arv = roleArn.value.trim(); if (arv) payload.roleArn = arv;
            const snv = sessionName.value.trim(); if (snv) payload.sessionName = snv;
            const dv = duration.value.trim(); if (dv !== '') payload.durationSeconds = Number(dv);
          }
          const typeChanged = editing && type !== storedType;
          if ((akv && skv) || type === 'ramRole' || typeChanged) {
            // 先 test 后 save，同一载荷；ramRole 失败 422 经 req() 抛 Error(detail)，
            // ak 探活失败 200+ok:false 走 probe.ok 分支——两条路径均展示可操作 detail
            const probe = await API.testAliyunCredential(payload);
            if (!probe.ok) throw new Error(probe.detail);
            await API.saveAliyunCredential(payload);
            toast(uiText('阿里云凭证已保存'));
          } else {
            toast(uiText('未改动（保留已存凭证）'));
          }
          logActivity(uiText("阿里云平台级凭证（{0}）已{1}", (type === 'ramRole' ? uiText('RAM 角色') : uiText('长期 AK/SK')), (editing ? uiText('更新') : uiText('配置'))), 'cyan');
          m.close();
          render();
        }) }, icon('hd-save', 16), uiText('测试并保存')),
    ],
  });
  applyType();
  setTimeout(() => ak.focus(), 60);
}

/* ---------- 云效实例（一个组织 = 一个实例：Region 版域名+用户名+PAT / 中心版用户名+PAT+组织标识）：Projex / Codeup / Flow 统一复用 ---------- */
function clearYunxiaoCredentialLocal(inst) {
  const name = inst ? inst.name : 'default';
  const label = name === 'default' ? uiText('默认组织') : name;
  confirmDlg({
    title: uiText('清除云效实例'), danger: true, okText: uiText('确认清除'),
    text: uiText("将删除云效实例「{0}」的凭证（{1}），该组织的云效需求 / 代码库 / 流水线同步将立即失效。", label, (inst && inst.mode === 'central' ? uiText('用户名 + PAT + 组织标识') : uiText('实例域名 + 用户名 + PAT'))),
    onOk: () => {
      API.clearYunxiaoCredential(name === 'default' ? undefined : name)
        .then(() => { toast(uiText('云效实例已清除')); render(); })
        .catch(e => toast(uiText("清除失败：{0}", e.message), 'red'));
    },
  });
}

/* 换账号/组织变更确认：返回 'clean' | 'keep' | 'cancel'（Promise） */
function confirmCredentialChange(pv) {
  return new Promise(resolve => {
    const im = pv.impacts;
    // 中心版参与对比时新旧两侧追加组织段（orgId 非密可展示）；纯 Region 对比文案逐字不变
    const centralSide = (pv.old && pv.old.mode === 'central') || pv.new.mode === 'central';
    const sideText = s => s.username + ' @ ' + s.host + (centralSide && s.orgId ? uiText("（组织 {0}）", s.orgId) : '');
    const m = modal({
      title: uiText('检测到凭证账号/组织变更'), width: 540,
      body: [
        h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
          uiText("新凭证与已存凭证不属于同一账号/组织：{0} → {1}。", (pv.old ? sideText(pv.old) : uiText('（无旧凭证）')), sideText(pv.new))),
        h('div', { style: 'font-size:12.5px;line-height:1.9' },
          h('div', { style: 'color:var(--ink)' }, uiText('保存后以下关联仍指向旧账号，将失效：')),
          h('div', null, uiText("· {0} 个项目仍挑选旧组织的代码库/流水线", im.projectsWithSelected)),
          h('div', null, uiText("· {0} 个云效同步快照（codeup/flow/需求）", im.snapshots)),
          h('div', null, uiText("· {0} 个已导入 Agent 团队（工作空间属旧账号，需重新导入）", im.teams))),
        h('div', { class: 'hint', style: 'margin-top:8px' },
          uiText('「清理」重置快照并清空旧挑选清单（之后需重新导入/重绑）；「仅保存」保留旧引用（视图可能为空直至手动处理）。')),
      ],
      footer: [
        h('button', { class: 'btn', onclick: () => { m.close(); resolve('cancel'); } }, uiText('取消')),
        h('button', { class: 'btn', onclick: () => { m.close(); resolve('keep'); } }, uiText('仅保存')),
        h('button', { class: 'btn primary', onclick: () => { m.close(); resolve('clean'); } }, uiText('清理失效引用并保存')),
      ],
    });
  });
}

function openYunxiaoCredential(inst, isNew) {
  inst = inst || null;
  const editing = !!(inst && inst.configured);
  const name = inst ? inst.name : 'default';
  const nameLabel = name === 'default' ? uiText('默认组织') : name;
  const reserved = ['default', 'yunxiao', 'codeup', 'flow'];
  // 存量实例 DTO 无 mode → 视同 'region'（与后端缺省解读一致，不迁移）
  const storedMode = inst && inst.mode === 'central' ? 'central' : 'region';
  let apiBase = null, user = null, pat = null, orgIdIn = null;
  let nameIn = null;
  const names = new Set(YUNXIAO_INSTANCES.map(i => i.name));
  const allowDefault = isNew && !names.has('default');
  // 已有产线引用而凭证尚未配置时，优先带出该组织名。用户可改名或清空使用默认组织。
  if (isNew) {
    const kind = currentQuery().get('from');
    const prefix = kind === 'repo' ? 'codeup-' : kind === 'cicd' ? 'flow-' : '';
    const provider = prefix && String(currentProject()?.id) === currentQuery().get('project') ? projectInstance(kind) : '';
    const suggested = provider?.startsWith(prefix) ? provider.slice(prefix.length) : '';
    nameIn = input({ value: suggested && !names.has(suggested) ? suggested : '',
      placeholder: allowDefault ? uiText('留空使用默认组织') : uiText('例如 team-shanghai') });
  }
  const credBox = h('div', { class: 'source-credentials' });
  // 切换版本销毁旧的认证输入，避免把同一令牌交给另一个地址。
  function renderCred(mode, initial) {
    const central = mode === 'central';
    const keep = editing && mode === storedMode;
    const initialValue = initial && keep ? inst : null;
    apiBase = orgIdIn = null;
    user = input({ placeholder: keep ? uiText('留空保留原用户名') : uiText('令牌所属账号的登录名') });
    pat = input({ type: 'password', placeholder: keep ? uiText('留空保留原令牌') : uiText('输入个人访问令牌') });
    pat.setAttribute('autocomplete', 'new-password');
    if (central) {
      orgIdIn = input({ value: initialValue?.orgId || '', placeholder: uiText('在组织管理的基本信息中查看') });
    } else {
      apiBase = input({ value: initialValue?.apiBaseUrl || '', placeholder: 'https://example-cn-beijing.devops.aliyuncs.com' });
    }
    const requirements = h('details', { class: 'source-permissions' },
      h('summary', null, uiText('令牌需要哪些权限？')),
      h('p', null, uiText('在云效个人设置中创建令牌，授予用户读取权限，并按需开放项目和工作项、代码库和分支、提交、流水线和运行记录的读取权限。')),
      h('p', null, uiText('创建仓库、触发构建或转发需求还需要对应的写入权限。')));
    credBox.replaceChildren(
      central ? field({ label: uiText('组织 ID'), required: true, control: orgIdIn })
        : field({ label: uiText('实例地址'), required: true, control: apiBase, hint: uiText('使用实例网络配置中的公网访问域名。') }),
      field({ label: uiText('用户名'), required: !keep, control: user }),
      field({ label: uiText('个人访问令牌（PAT）'), required: !keep, control: pat,
        hint: keep ? uiText('更换凭证时请同时填写用户名和令牌。') : null }),
      requirements);
  }
  const modeSel = select({
    options: [{ value: 'region', label: uiText('Region 版（标准版或专属版）') }, { value: 'central', label: uiText('中心版') }],
    value: storedMode, onChange: mode => renderCred(mode, false),
  });
  renderCred(storedMode, true);
  const bodyParts = [
    isNew ? field({ label: uiText('实例名'), required: !allowDefault, control: nameIn,
      hint: uiText('使用小写字母、数字或连字符，以字母开头，最多 32 位。') }) : null,
    field({ label: uiText('云效版本'), required: true, control: modeSel }),
    credBox,
  ];
  const m = modal({
    title: isNew ? uiText('接入云效实例') : uiText("{0}云效实例 · {1}", (editing ? uiText('编辑') : uiText('配置')), nameLabel), width: 500,
    body: bodyParts,
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => wizardSubmit(e.currentTarget,
        () => {
          if (isNew) {
            const nv = nameIn.value.trim();
            if (!nv && !allowDefault) return uiText('请填写实例名');
            if (names.has(nv)) return uiText('该实例名已存在，请改用其他名称或编辑已有实例');
            if (nv && !/^[a-z][a-z0-9-]{0,31}$/.test(nv)) return uiText('实例名需小写字母开头，仅含小写字母/数字/连字符');
            if (reserved.includes(nv)) return uiText("「{0}」是保留实例名，请换用其它名称", nv);
          }
          const mode = modeSel.value;
          const switched = editing && mode !== storedMode;   // 编辑中切换版本 = 更换凭证意图
          const bv = apiBase ? apiBase.value.trim() : '', uv = user.value.trim(), pv = pat.value.trim();
          const ov = orgIdIn ? orgIdIn.value.trim() : '';
          if (mode === 'central') {
            if (!uv && !pv) {                       // orgId 回显值不计入「已填写」判定
              if (!editing) return uiText('请填写用户名、PAT 与组织标识');
              if (switched) return uiText('切换版本类型需填写新凭证（用户名、PAT 与组织标识）');
              // 编辑态仅改组织标识（用户名/PAT 留空）= 更换组织意图，拦截提示成组填写（设计 v1.1，TL 评审补充项）
              if (ov && ov !== String(inst.orgId || '').trim()) return uiText('更换组织标识需成组填写用户名、PAT 与组织标识（三项）');
              return null;                          // 编辑同版本全留空 = no-op（保留已存凭证）
            }
            if (!uv || !pv || !ov) return uiText('更换凭证需成组填写用户名、PAT 与组织标识（三项）');
          } else {
            if (!uv && !pv && (!bv || bv === inst?.apiBaseUrl)) {
              if (!editing) return uiText('请填写实例访问域名、用户名与 PAT');
              if (switched) return uiText('切换版本类型需填写新凭证（实例访问域名、用户名与 PAT）');
              return null;                          // 编辑同版本全留空 = no-op（现状语义）
            }
            if (!bv || !uv || !pv) return uiText('更换凭证需成组填写实例访问域名、用户名与 PAT（三项）');
          }
          return null;
        },
        async () => {
          const mode = modeSel.value;
          const bv = apiBase ? apiBase.value.trim() : '', uv = user.value.trim(), pv = pat.value.trim();
          const ov = orgIdIn ? orgIdIn.value.trim() : '';
          const finalName = isNew ? nameIn.value.trim() || 'default' : name;
          // central 不传 apiBaseUrl（后端 withYunxiaoDefaults 强制接入点常量）；region 参数逐字现状 + mode
          const cred = mode === 'central'
            ? { mode: 'central', username: uv, pat: pv, orgId: ov }
            : { mode: 'region', apiBaseUrl: bv, username: uv, pat: pv };
          const filled = mode === 'central' ? (uv && pv && ov) : (bv && uv && pv);
          if (filled) {
            const probe = await API.testYunxiaoCredential(cred);
            if (!probe.ok) throw new Error(probe.detail);
            // 换账号/组织检测：变化则告警+处置选项（清理失效引用 / 仅保存 / 取消）
            let cleanup = false;
            const chg = await API.previewYunxiaoChange({ name: finalName, ...cred });
            if (chg.changed) {
              const choice = await confirmCredentialChange(chg);
              if (choice === 'cancel') return; // 保持弹窗、不保存
              cleanup = choice === 'clean';
            }
            const saved = await API.saveYunxiaoCredential({ name: finalName, ...cred, cleanup });
            toast(cleanup && saved.cleaned
              ? uiText("云效实例已保存，清理 {0} 个快照 / {1} 个项目挑选清单", saved.cleaned.snapshotsCleared, saved.cleaned.sourcesCleared)
              : uiText('云效实例已保存'));
          } else {
            toast(uiText('未改动（保留已存凭证）'));
          }
          logActivity(uiText("云效实例「{0}」{1}已{2}", (finalName === 'default' ? uiText('默认组织') : finalName), (mode === 'central' ? uiText('（用户名 + PAT + 组织标识）') : uiText('（实例域名 + 用户名 + PAT）')), (editing ? uiText('更新') : uiText('配置'))), 'cyan');
          m.close();
          render();
        }) }, icon('hd-save', 16), uiText('测试并保存')),
    ],
  });
  setTimeout(() => { const first = nameIn || apiBase || orgIdIn || user; first?.focus(); }, 60);
}
