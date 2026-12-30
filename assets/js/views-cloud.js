/* ============================================================
   视图：云资源（项目详情 · 云资源 TAB）
   导入向导：类型 → 连接方式（私网/公网，仅 ECS/RDS/ACK/ACR）→ 地域 → 实例/集群
             → [ECS/RDS 用户名+口令 | ACK kubeconfig] 认证 → 归属项目
   凭证统一走平台级共享阿里云 AK/SK；ECS SSH / RDS 数据库 / ACK kubeconfig 均按所选连接方式真实认证后导入；
   ACR 按所选连接方式记录连接地址后直接导入；无影云手机为列表直接导入（无连接方式语义）
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 类型元信息 ---------- */
const CLOUD_TYPE_META = {
  acr: { label: 'ACR',      desc: uiText('容器镜像'), tone: 'green'  },
  ecs: { label: 'ECS',      desc: uiText('云服务器'), tone: 'cyan'   },
  rds: { label: 'RDS',      desc: uiText('云数据库'), tone: 'purple' },
  ack: { label: 'K8S(ACK)', desc: uiText('托管集群'), tone: 'amber'  },
  vpc: { label: 'VPC',      desc: uiText('AgentCore 专有网络'), tone: 'cyan' },
  cloudphone: { label: uiText('云手机'), desc: uiText('无影云手机'), tone: 'pink' },
};

/** ICON-01（REQ-2026-1532 I177–I182）：云资源类型图形（芯片/圆柱/分层镜像/蜂窝/设备/网络），
    与运行实例 hd-instance 区分；键与 CLOUD_TYPE_META 一致 */
const CLOUD_TYPE_ICON = { ecs: 'hd-server', rds: 'hd-database', acr: 'hd-registry', ack: 'hd-cluster', cloudphone: 'hd-phone', vpc: 'hd-network' };
const CLOUD_TYPE_OPTIONS = [
  { value: 'ecs', label: uiText('ECS · 云服务器') },
  { value: 'rds', label: uiText('RDS · 云数据库') },
  { value: 'acr', label: uiText('ACR · 容器镜像') },
  { value: 'ack', label: uiText('K8S(ACK) · 托管集群') },
  { value: 'cloudphone', label: uiText('云手机 · 无影云手机') },
];

/* ---------- 连接方式（私网/公网）----------
   仅 ECS/RDS/ACK/ACR 四类有直连公私网语义；云手机走无影流式网关、VPC 为网络载体，均不展示连接方式。
   缺省公网（与后端 connection_type DEFAULT 'public' 及存量兼容语义一致）。 */
const CONN_TYPES = ['ecs', 'rds', 'acr', 'ack'];
const hasConnType = t => CONN_TYPES.includes(t);
const CONN_OPTIONS = [
  { value: 'private', label: uiText('私网连接') },
  { value: 'public', label: uiText('公网连接') },
];
function connLabel(v) { return v === 'private' ? uiText('私网连接（VPC）') : uiText('公网连接'); }
/* 分类型 × 连接方式提示文案（设计契约 §5.2） */
const CONN_HINTS = {
  ecs: {
    private: uiText('用 VPC 私网 IP 做 SSH 认证（平台与实例需同 VPC 或已打通对等连接）'),
    public: uiText('用公网 IP 做 SSH 认证'),
  },
  rds: {
    private: uiText('用内网连接串做数据库认证（未开外网的实例请选此项）'),
    public: uiText('用外网连接串做数据库认证（需实例已开通外网访问）'),
  },
  ack: {
    private: uiText('经 OpenAPI 获取内网 kubeconfig 并直连核验'),
    public: uiText('经 OpenAPI 获取公网 kubeconfig 并直连核验'),
  },
  acr: {
    private: uiText('记录 VPC 域名作为连接地址'),
    public: uiText('记录公网域名作为连接地址'),
  },
};

/* ---------- 地域标签（常见地域，其余回落地域 ID） ---------- */
const CLOUD_REGION_LABELS = {
  'cn-hangzhou': uiText('华东1（杭州）'), 'cn-shanghai': uiText('华东2（上海）'), 'cn-beijing': uiText('华北2（北京）'),
  'cn-shenzhen': uiText('华南1（深圳）'), 'cn-chengdu': uiText('西南1（成都）'), 'cn-qingdao': uiText('华北1（青岛）'),
  'cn-zhangjiakou': uiText('华北3（张家口）'), 'cn-huhehaote': uiText('华北5（呼和浩特）'), 'cn-wulanchabu': uiText('华北6（乌兰察布）'),
  'cn-heyuan': uiText('华南2（河源）'), 'cn-guangzhou': uiText('华南3（广州）'), 'cn-nanjing': uiText('华东5（南京）'),
  'cn-hongkong': uiText('香港'), 'ap-southeast-1': uiText('新加坡'), 'ap-northeast-1': uiText('东京'),
  'us-west-1': uiText('美西（硅谷）'), 'eu-central-1': uiText('德国（法兰克福）'),
};
function regionLabel(id) { return CLOUD_REGION_LABELS[id] || id; }

/* ---------- 已导入资源列表（含缓存，供项目详情子 TAB 计数复用） ---------- */
let CLOUD_CACHE = { projectId: null, resources: null };

/** 云资源缓存失效（增删资源 / 删除 Agent 团队连带清理 VPC 后调用） */
function invalidateCloudCache() { CLOUD_CACHE = { projectId: null, resources: null }; }

async function loadProjectCloudResources(projectId) {
  // REQ-2026-1723 阶段一：云资源拉取经 SnapshotHub（同参并发合并+短 TTL；登出/401 全清替代
  // 裸 CLOUD_CACHE 会话残留；空数据 10s 后允许重拉，与旧「空不缓存」行为折中）
  const list = (await SnapshotHub.load(
    SnapshotHub.scopeKey(['cloud-res', projectId]),
    async () => ((await API.listCloudResources(projectId)).resources || []),
    { ttlMs: 10000 })).value;
  CLOUD_CACHE = { projectId, resources: list };
  DB.cloudResources = list;
  return list;
}

/* ---------- 认证徽标（列表行与详情弹窗复用） ---------- */
function cloudAuthBadge(r) {
  return r.resourceType === 'vpc' ? badge(uiText('团队自动导入'), 'purple')
    : r.credential ? badge(uiText('已认证'), 'green') : badge(uiText('直接导入'), 'gray');
}

/* ---------- 连接方式徽标（仅四类直连资源；connectionType 缺省视为公网，兼容存量） ---------- */
function cloudConnBadge(r) {
  if (!hasConnType(r.resourceType)) return null;
  return r.connectionType === 'private' ? badge(uiText('私网'), 'cyan') : badge(uiText('公网'), 'gray');
}

/* ---------- 资源详情弹窗 ---------- */
function openCloudResourceDetail(res) {
  const meta = CLOUD_TYPE_META[res.resourceType] || { label: res.resourceType, desc: '' };
  // 空值留空展示（"—"），非空则渲染为可点击复制芯片
  const val = (t, empty) => t ? copyChip(t) : h('span', { class: 'dim' }, empty || '—');
  modal({
    title: uiText("资源详情 · {0}", (res.name || res.instanceId)),
    width: 580,
    body: [
      h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:16px' },
        badge(meta.label + ' · ' + meta.desc, meta.tone),
        cloudAuthBadge(res),
        cloudConnBadge(res)),
      kvGrid([
        [uiText('名字'), res.name || '—'],
        [uiText('实例 ID'), val(res.instanceId)],
        [uiText('类型'), meta.label],
        [uiText('规格'), res.spec || '—'],
        [uiText('地域'), res.region ? regionLabel(res.region) : '—'],
        [uiText('公网 IP'), val(res.publicIp, uiText('（无公网 IP）'))],
        [uiText('私网 IP'), val(res.privateIp, uiText('（无私网 IP）'))],
        [uiText('所属 VPC'), val(res.vpcId || (res.resourceType === 'vpc' ? res.instanceId : ''), uiText('（未关联 VPC）'))],
        // 连接方式行仅四类直连资源展示；云手机/VPC 的 public 为占位默认，无连接语义
        ...(hasConnType(res.resourceType) ? [[uiText('连接方式'), connLabel(res.connectionType)]] : []),
        [uiText('连接地址'), res.endpoint ? copyChip(res.endpoint) : '—'],
        [uiText('导入时间'), timeAgo(res.createdAt)],
      ]),
    ],
    footer: [h('button', { class: 'btn primary', onclick: () => closeAllModals() }, uiText('关闭'))],
  });
}

/* ---------- 移除资源 ---------- */
function removeCloudResource(res, projectId) {
  confirmDlg({
    title: uiText('移除资源'), danger: true, okText: uiText('确认移除'),
    text: uiText("将从当前产线移除 {0} 资源「{1}」，不影响阿里云上的资源本身。", (CLOUD_TYPE_META[res.resourceType]?.label || res.resourceType), (res.name || res.instanceId)),
    onOk: () => {
      API.removeCloudResource(projectId, res.id)
        .then(() => { toast(uiText("已移除资源「{0}」", (res.name || res.instanceId))); invalidateCloudCache(); render(); })
        .catch(e => toast(uiText("移除失败：{0}", e.message), 'red'));
    },
  });
}

/* ---------- 列表行 ---------- */
function cloudResourceRow(projectId) {
  // REQ-2026-1489（设计 §5.4）：移除属 manager 级（原无门禁→补门禁），开发者/浏览者隐藏；详情只读保留
  const canManage = canManageProject(DB.projects.find(p => p.id === projectId));
  return r => {
    const meta = CLOUD_TYPE_META[r.resourceType] || { label: r.resourceType, tone: 'gray' };
    return [
      h('div', null,
        h('div', { class: 'cell-main' }, r.name || r.instanceId),
        (r.endpoint || r.secretHint) && h('div', { class: 'cell-sub mono' }, r.secretHint ? (uiText("凭证 {0}", r.secretHint)) : r.endpoint)),
      h('span', { style: 'display:inline-flex;align-items:center;gap:6px' },
        CLOUD_TYPE_ICON[r.resourceType] ? icon(CLOUD_TYPE_ICON[r.resourceType], 16) : null,
        badge(meta.label + ' · ' + meta.desc, meta.tone)),
      h('span', { class: 'mono' }, r.region ? regionLabel(r.region) : '—'),
      h('span', null, copyChip(r.instanceId)),
      h('span', { style: 'display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap' },
        cloudAuthBadge(r), cloudConnBadge(r)),
      h('span', { class: 'dim', style: 'font-size:12px' }, timeAgo(r.createdAt)),
      h('span', { style: 'white-space:nowrap' },
        h('button', { class: 'btn sm ghost', onclick: () => openCloudResourceDetail(r) }, icon('hd-chevron-right', 16), uiText('详情')),
        canManage ? h('button', { class: 'btn sm ghost danger', onclick: () => removeCloudResource(r, projectId) }, icon('hd-unlink', 16), uiText('移除')) : null),
    ];
  };
}

/* ---------- 云资源视图 ---------- */
Views.cloudResources = async function (projectId) {
  const wrap = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px;padding:10px 0' }, spinner(), uiText(' 加载云资源…')));
  let resources = [];
  let error = null;
  try {
    resources = await loadProjectCloudResources(projectId);
  } catch (e) { error = e.message; }
  // REQ-2026-1489（设计 §5.4）：导入属 manager 级（原无门禁→补门禁），开发者/浏览者隐藏入口
  const proj = DB.projects.find(p => p.id === projectId);
  const canManage = canManageProject(proj);
  wrap.innerHTML = '';
  wrap.append(panel({
    class: 'cloud-list record-list', title: uiText('已导入资源'),
    sub: error ? null : uiText("共 {0} 项", resources.length),
    actions: canManage
      ? [h('button', { class: 'btn primary sm', onclick: () => openImportCloudResourceWizard(projectId) }, icon('hd-import', 16), uiText('导入资源'))]
      : null,
    flush: true,
    body: [table({
      cols: [
        { label: uiText('资源') }, { label: uiText('类型'), w: '140px' }, { label: uiText('地域'), w: '150px' },
        { label: uiText('实例 / 集群 ID'), w: '210px', cls: 'mono' }, { label: uiText('认证 / 连接'), w: '150px' },
        { label: uiText('导入时间'), w: '110px' }, { label: '', w: '150px' },
      ],
      rows: resources,
      render: cloudResourceRow(projectId),
      empty: error ? uiText("加载失败：{0}", error)
        : canManage
          ? uiText('暂无云资源。点「导入资源」选择实例并完成认证。导入 Agent 团队时会自动添加所在的 VPC。')
          : uiText('尚未导入云资源。导入与移除仅限管理员或产线负责人，如需调整请联系他们。'),
    })],
  }));
  return wrap;
};

/* ---------- 导入向导 ---------- */
function busyCloudSelect(label) {
  return select({ options: [{ value: '', label: label }], value: '', disabled: true });
}

function openImportCloudResourceWizard(projectId) {
  const typeSel = select({ options: CLOUD_TYPE_OPTIONS, value: 'ecs', onChange: () => onTypeChanged() });
  const regionBox = h('span', { style: 'display:block' });
  const instBox = h('span', { style: 'display:block' });
  const authBox = h('div', null);

  // ECS / RDS 用户名 + 口令
  const userName = input({ placeholder: uiText('用户名（如 root）') });
  const pwd = input({ type: 'password', placeholder: uiText('口令') });
  let pwdShown = false;
  const pwdEye = h('button', {
    type: 'button', class: 'pwd-eye', title: uiText('显示/隐藏口令'), 'aria-label': uiText('显示口令'),
    onmousedown: e => e.preventDefault(),
    onclick: () => {
      pwdShown = !pwdShown;
      pwd.type = pwdShown ? 'text' : 'password';
      pwdEye.replaceChildren(icon(pwdShown ? 'hd-eye-off' : 'hd-eye', 16));
      pwdEye.setAttribute('aria-label', pwdShown ? uiText('隐藏口令') : uiText('显示口令'));
    },
  }, icon('hd-eye', 16));
  const pwdWrap = h('div', { class: 'pwd-wrap' }, pwd, pwdEye);

  // ACK kubeconfig
  const kubeTa = textarea({ rows: 6, placeholder: uiText('粘贴 kubeconfig 内容（YAML）；导入时服务端将直连 API Server 校验凭证是否合法') });

  // ACR 个人版可选连接地址覆盖（新个人版 crpi- 独立域名无法经 OpenAPI 获取，需按控制台手工填写）
  const acrEndpoint = input({ placeholder: uiText('如 crpi-xxxx.cn-beijing.personal.cr.aliyuncs.com') });

  // ACK 导入方式切换
  let kubeMode = false;
  const modeSeg = h('div', { class: 'seg', style: 'margin-bottom:4px' },
    h('button', { class: 'on', onclick: () => setKubeMode(false) }, uiText('从集群列表选择')),
    h('button', { onclick: () => setKubeMode(true) }, uiText('用 kubeconfig')));

  // 连接方式（私网/公网）：默认公网；仅 ECS/RDS/ACK/ACR 显示，云手机隐藏；ACK 粘贴模式下同样显示并生效
  let connType = 'public';
  const connSeg = h('div', { class: 'seg', role: 'group', 'aria-label': uiText('连接方式') },
    h('button', { type: 'button', 'aria-pressed': 'false', onclick: () => setConnType('private') }, uiText('私网连接')),
    h('button', { type: 'button', class: 'on', 'aria-pressed': 'true', onclick: () => setConnType('public') }, uiText('公网连接')));
  const connHintEl = h('span', { class: 'hint', style: 'display:block' });
  // 用 div 而非 field()（label 包裹）：seg 内是 button，label 点击会误触发首个按钮
  const connField = h('div', { class: 'f' },
    h('span', { class: 'fl' }, uiText('连接方式')),
    connSeg,
    connHintEl);

  function setConnType(v) {
    connType = v;
    connSeg.querySelectorAll('button').forEach((b, i) => {
      const on = CONN_OPTIONS[i].value === v;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    renderConnHint();
  }

  // 提示文案随类型 × 连接方式联动；ACK 粘贴模式改为「按所选记录」提示（不做 server 地址自动判别）
  function renderConnHint() {
    const t = type();
    let text = '';
    if (t === 'ack' && kubeMode) text = uiText('连接方式按所选记录，请确保 kubeconfig 的 server 地址与所选方式一致');
    else if (CONN_HINTS[t]) text = CONN_HINTS[t][connType];
    connHintEl.textContent = text;
  }

  let regions = [];
  let seq = 0;
  const type = () => typeSel.value;
  const region = () => (regionBox.firstChild && regionBox.firstChild.value) || '';
  const instanceId = () => (instBox.firstChild && instBox.firstChild.value) || '';
  const listHidden = () => type() === 'ack' && kubeMode;

  const regionField = field({ label: uiText('地域'), required: true, control: regionBox });
  const instField = field({ label: uiText('实例 / 集群'), required: true, control: instBox });

  async function loadRegions() {
    regionBox.replaceChildren(busyCloudSelect(uiText('正在拉取地域…')));
    try {
      const r = await API.cloudWizardRegions(projectId);
      regions = r.regions || [];
      regionBox.replaceChildren();
      regionBox.append(select({
        options: regions.length
          ? regions.map(id => ({ value: id, label: regionLabel(id) }))
          : [{ value: '', label: uiText('未发现可用地域') }],
        value: regions.length ? (regions.includes('cn-hangzhou') ? 'cn-hangzhou' : regions[0]) : '',
        onChange: () => onRegion(),
      }));
      if (regions.length && !listHidden()) onRegion();
    } catch (e) {
      regionBox.replaceChildren(select({ options: [{ value: '', label: (uiText("拉取失败：{0}", (e.message || uiText('未知错误')))).slice(0, 52) }], value: '' }));
    }
  }

  async function onRegion() {
    if (listHidden()) return;
    if (!region()) { instBox.replaceChildren(busyCloudSelect(uiText('请先选择地域'))); renderAuth(); return; }
    const my = ++seq;
    instBox.replaceChildren(busyCloudSelect(uiText('正在拉取实例…')));
    renderAuth();
    try {
      const r = await API.cloudWizardInstances(projectId, type(), region());
      if (my !== seq) return;
      instBox.replaceChildren();
      instBox.append(select({
        options: r.instances.length
          ? r.instances.map(i => ({ value: i.instanceId, label: i.name + ' · ' + i.instanceId + (i.status ? '（' + i.status + '）' : '') }))
          : [{ value: '', label: uiText('该地域未发现实例，请切换地域') }],
        value: r.instances.length ? r.instances[0].instanceId : '',
        // 切换实例时重渲染认证区（ACR 个人版覆盖输入随所选实例显隐）
        onChange: () => renderAuth(),
      }));
      renderAuth();
    } catch (e) {
      if (my !== seq) return;
      instBox.replaceChildren(select({ options: [{ value: '', label: (uiText("拉取失败：{0}", (e.message || uiText('未知错误')))).slice(0, 52) }], value: '' }));
      renderAuth();
    }
  }

  function renderAuth() {
    authBox.replaceChildren();
    const t = type();
    if (t === 'ecs' || t === 'rds') {
      authBox.append(
        field({ label: uiText('用户名'), required: true, control: userName }),
        field({ label: uiText('口令'), required: true, control: pwdWrap, hint: t === 'ecs' ? uiText('SSH 登录口令，仅用于本次认证，不落日志') : uiText('数据库登录口令，仅用于本次认证，不落日志') }),
      );
    } else if (t === 'ack') {
      authBox.append(
        h('div', { class: 'hint', style: 'margin-bottom:8px' }, uiText('K8S 即阿里云 ACK 托管集群：可从列表直接导入，或粘贴 kubeconfig 校验后导入。')),
        modeSeg,
      );
      if (kubeMode) authBox.append(field({ label: 'kubeconfig', required: true, control: kubeTa }));
    } else if (t === 'cloudphone') {
      authBox.append(h('div', { class: 'hint' }, uiText('无影云手机实例将从当前地域列表直接导入，无需额外认证。')));
    } else {
      authBox.append(h('div', { class: 'hint' }, uiText('ACR 容器镜像实例将从当前地域列表直接导入，无需额外认证。')));
      // 选中个人版虚拟候选（acr-personal-*）时追加可选连接地址覆盖输入
      if (instanceId().startsWith('acr-personal-')) {
        authBox.append(field({
          label: uiText('连接地址（可选）'), control: acrEndpoint,
          hint: uiText('新个人版实例（crpi- 独立域名）请按所选连接方式填写控制台所示域名；留空则按地域默认域名记录'),
        }));
      }
    }
  }

  function setKubeMode(on) {
    kubeMode = on;
    modeSeg.querySelectorAll('button').forEach((b, i) => b.classList.toggle('on', (i === 0) !== on));
    regionField.style.display = listHidden() ? 'none' : '';
    instField.style.display = listHidden() ? 'none' : '';
    authBox.replaceChildren();
    renderAuth();
    renderConnHint();
    if (!listHidden() && region() && !instanceId()) onRegion();
  }

  function onTypeChanged() {
    authBox.replaceChildren();
    renderAuth();
    // 连接方式仅四类直连资源显示；云手机隐藏（无直连公私网语义）
    connField.style.display = hasConnType(type()) ? '' : 'none';
    renderConnHint();
    regionField.style.display = listHidden() ? 'none' : '';
    instField.style.display = listHidden() ? 'none' : '';
    instBox.replaceChildren(busyCloudSelect(uiText('请先选择地域')));
    if (region() && !listHidden()) onRegion();
  }

  const m = modal({
    title: uiText('增加云资源'), width: 620,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:12px' },
        uiText('向导：类型 → 连接方式 → 地域 → 实例/集群；ECS 经 SSH、RDS 经数据库、ACK 经 kubeconfig 按所选连接方式真实认证通过后归入当前产线；ACR 按所选方式记录连接地址后直接导入，无影云手机直接导入。')),
      field({ label: uiText('资源类型'), required: true, control: typeSel }),
      connField,
      regionField,
      instField,
      authBox,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => doImport(e.currentTarget) }, icon('hd-import', 16), uiText('认证并导入')),
    ],
  });

  function doImport(btn) {
    const t = type();
    const payload = { type: t };
    if (t === 'ack' && kubeMode) {
      if (!kubeTa.value.trim()) { toast(uiText('请粘贴 kubeconfig'), 'amber'); return; }
      payload.kubeconfig = kubeTa.value;
    } else {
      if (!region()) { toast(uiText('请先选择地域'), 'amber'); return; }
      const id = instanceId();
      if (!id) { toast(uiText('请选择实例 / 集群'), 'amber'); return; }
      payload.region = region();
      payload.instanceId = id;
    }
    // 连接方式：四类直连资源均携带（含 ACK 粘贴模式）；云手机不带（后端忽略）
    if (hasConnType(t)) {
      payload.connectionType = connType;
      // ACR 个人版且覆盖输入非空时追加 endpoint（其余类型/企业版不传，后端误用会 422）
      if (t === 'acr' && instanceId().startsWith('acr-personal-') && acrEndpoint.value.trim()) {
        payload.endpoint = acrEndpoint.value.trim();
      }
    }
    if (t === 'ecs' || t === 'rds') {
      if (!userName.value.trim()) { toast(uiText('请输入用户名'), 'amber'); return; }
      if (!pwd.value) { toast(uiText('请输入口令'), 'amber'); return; }
      payload.userName = userName.value.trim();
      payload.password = pwd.value;
    }
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    btn.append(spinner(), uiText(' 认证中…'));
    API.importCloudResource(projectId, payload)
      .then(r => {
        toast(uiText("已导入 {0}「{1}」", (CLOUD_TYPE_META[t]?.label || t), (r.resource.name || r.resource.instanceId)), 'green');
        CLOUD_CACHE = { projectId: null, resources: null };
        m.close();
        render();
      })
      .catch(e => { toast(uiText("导入失败：{0}", e.message), 'red'); btn.disabled = false; btn.innerHTML = original; });
  }

  renderAuth();
  renderConnHint();
  loadRegions();
  setTimeout(() => typeSel.focus(), 60);
}
