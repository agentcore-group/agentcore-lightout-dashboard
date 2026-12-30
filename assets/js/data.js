/* ============================================================
   黑灯产线 · 全局状态与领域元信息（数据一律来自后端 BFF）
   ============================================================ */

// 数据源提供方元信息
const SRC_META = {
  yunxiao:  { name: uiText('云效 Projex'), cls: 's-yunxiao' },
  jira:     { name: 'Jira',        cls: 's-jira' },
  tapd:     { name: 'TAPD',        cls: 's-tapd' },
  feishu:   { name: uiText('飞书项目'),    cls: 's-feishu' },
  codeup:   { name: uiText('云效 Codeup'), cls: 's-codeup' },
  codearts: { name: uiText('华为 CodeArts'), cls: 's-codearts' },
  gitlab:   { name: 'GitLab',      cls: 's-gitlab' },
  // REQ-2026-1729：自建 Gitea/Forgejo 只读导入源（实例名兜底命名约定 gitea-*/forgejo-* 亦命中）
  gitea:    { name: 'Gitea',       cls: 's-gitea' },
  forgejo:  { name: 'Forgejo',     cls: 's-forgejo' },
  flow:     { name: uiText('云效 Flow'),   cls: 's-flow' },
  jenkins:  { name: 'Jenkins',     cls: 's-jenkins' },
  // REQ-2026-1750：自定义协议 Webhook 通道（source='custom-<通道名>'，srcKindOf 命名约定兜底自然命中，逻辑零改动）
  custom:   { name: uiText('自定义协议'),  cls: 's-custom' },
  local:    { name: uiText('本地需求'),    cls: 's-codeup' },
};

/* 集成实例名 → 系统类型注册表：实例名可自由命名（如 CodeArts 实例叫 c1），不能只靠
   「<类型>-<实例名>」命名约定反推；由 BFF /api/integrations 列表登记，应用启动与系统配置页刷新 */
const INSTANCE_KIND_BY_NAME = Object.create(null);
let integrationKindsLoaded = false;
let integrationKindsPromise = null;

/** 用集成列表重建实例名 → 系统类型映射（key = 系统类型，name = 实例名） */
function registerInstanceKinds(dtos) {
  Object.keys(INSTANCE_KIND_BY_NAME).forEach(k => { delete INSTANCE_KIND_BY_NAME[k]; });
  (dtos || []).forEach(d => {
    if (d && d.key && d.name) INSTANCE_KIND_BY_NAME[d.name] = d.key;
  });
  integrationKindsLoaded = true;
}

/** 确保实例类型注册表已加载（首次渲染数据源视图前调用；失败静默，仍可按命名约定兜底） */
function ensureIntegrationKinds() {
  if (integrationKindsLoaded) return Promise.resolve();
  if (!integrationKindsPromise) {
    integrationKindsPromise = API.listIntegrations()
      .then(r => registerInstanceKinds((r && r.integrations) || []))
      .catch(() => undefined)
      .finally(() => { integrationKindsPromise = null; });
  }
  return integrationKindsPromise;
}

/** 实例名 → 系统类型（多实例：provider 存实例名如 'gitlab-b'，徽标/样式按类型 'gitlab' 取）；
 *  优先按集成登记的真实实例名匹配（实例名可自定义），再按命名约定兜底；未知名原样返回 */
function srcKindOf(name) {
  if (!name) return name;
  if (SRC_META[name]) return name;
  const registered = INSTANCE_KIND_BY_NAME[name];
  if (registered) return registered;
  const hit = Object.keys(SRC_META).find(k => name.startsWith(k + '-'));
  return hit || name;
}

/** 套件型集成的能力映射：一个实例可同时作为代码库源与流水线源（当前仅 CodeArts）。
 *  category 仍保留单值（后端登记语义不变）；REQ-2026-1714 起系统配置卡片按产品分组
 *  （见 DB.integrations），项目数据源下拉仍按能力展开。 */
const INTEGRATION_CAPABILITIES = { codearts: ['repo', 'cicd'] };
function integrationSupports(dto, kind) {
  if (!dto) return false;
  const category = kind === 'agent' ? 'platform' : kind;
  if (dto.category === category) return true;
  return (INTEGRATION_CAPABILITIES[dto.key] || []).includes(kind);
}

// 全局运行时数据（由各视图从 BFF 快照写入；初始为空）
const DB = {};

// 全局状态
const state = {
  provider: { req: 'yunxiao', repo: 'codeup', cicd: 'flow' },   // 各模块当前激活数据源
  projectId: null,       // 当前项目（数据按项目组织，见 DB.projects）
  activity: [],          // 本地操作事件流（最新的在前）
};

function logActivity(text, tone) {
  const now = new Date();
  const t = String(now.getHours()).padStart(2, '0') + ':' + String(now.getMinutes()).padStart(2, '0');
  state.activity.unshift({ time: t, text, tone: tone || 'gray' });
  if (state.activity.length > 30) state.activity.pop();
}

// 状态元信息（需求 / 实例 / 流水线共用色调体系）
// REQ-2026-1740：活状态八键（online 并入 done）；与后端 STATUS_LABEL 活键逐字镜像（键序一致，done 第 4 位展示序）
const REQ_STATUS = {
  review: { label: uiText('待评审'), tone: 'gray'  },
  sent:   { label: uiText('已发送'), tone: 'cyan'  },
  designing: { label: uiText('设计中'), tone: 'blue' },
  done:   { label: uiText('已完成'), tone: 'green' },
  dev:    { label: uiText('开发中'), tone: 'cyan' },
  test:   { label: uiText('测试中'), tone: 'purple' },
  deploy: { label: uiText('部署中'), tone: 'amber' },
  cancelled: { label: uiText('已取消'), tone: 'gray' },
};
// REQ-2026-1740：legacy 状态兜底映射（非活状态；与后端 LEGACY_STATUS_LABEL 逐字镜像）。
// stray 'online' 经此优雅渲染；活状态集合/枚举/计数键不含 online。
const LEGACY_REQ_STATUS = { online: { label: uiText('已上线'), tone: 'green' } };
// REQ-2026-1740：状态元信息查询单一入口（活键 → legacy → raw key 回落）
function reqStatusMeta(s) { return REQ_STATUS[s] || LEGACY_REQ_STATUS[s] || { label: s, tone: 'gray' }; }
/* REQ-2026-1447：列表任务徽标（服务端归一枚举 → 中文标签/色调）；未知值兜底 gray。
   口径 = 设计文档 §2.3（docs/design/2026-12-11-req-2026-1447-req-list-task-review-badges.md） */
const TASK_BADGE_META = {
  none:    { label: uiText('未下发'), tone: 'gray'  },
  queued:  { label: uiText('排队中'), tone: 'amber' },
  running: { label: uiText('执行中'), tone: 'cyan'  },
  blocked: { label: uiText('已阻塞'), tone: 'amber' },
  paused:  { label: uiText('已暂停'), tone: 'gray'  },
  success: { label: uiText('成功'),   tone: 'green' },
  error:   { label: uiText('失败'),   tone: 'red'   },
  // REQ-2026-1569（设计 §2.9.5，additive）：多轮本轮完成·待确认（仅 multi 需求产生；
  // 既有五态映射逐字不变，单轮列表徽标零变化）；待确认语义由本徽标承载，不另加 chip
  round_done: { label: uiText('轮次完成·待确认'), tone: 'amber' },
};
/* REQ-2026-1447：列表复盘徽标（四态）；none 不可点击。
   REQ-2026-1498：口径改优先（running>success>error，同级取最新），其余三态点击打开
   优先口径最新一次报告抽屉（hideTrigger，设计 §3.3/§3.4）；四态标签/色调零改动 */
const REVIEW_BADGE_META = {
  none:    { label: uiText('未复盘'),   tone: 'gray'  },
  running: { label: uiText('复盘中'),   tone: 'cyan'  },
  success: { label: uiText('已复盘'),   tone: 'green' },
  error:   { label: uiText('复盘失败'), tone: 'red'   },
};
/* REQ-2026-1447：团队任务原始状态 → tooltip 细粒度文案（与后端 TEAM_TASK_STATUS_LABEL 同口径） */
const TEAM_TASK_RAW_LABEL = {
  pending: uiText('待启动'), running: uiText('执行中'), paused: uiText('已暂停'), blocked: uiText('已阻塞'), pending_review: uiText('待验收'),
};
/* REQ-2026-1569：多轮执行元信息（设计 §2.8/§2.9，与后端枚举镜像；未知值由各消费点兜底）。
   ROUND_STATUS_META = 轮次五态；ROUND_SCOPE_META = 执行范围四值（中文标签前后端镜像）。
   REQ-2026-1603（契约①，设计 §2.2.1）：EXEC_MODE_META 随创建/下发执行模式控件移除——
   execution_mode 退化为历史兼容字段（新需求后端恒写 single），前端无消费点。
   注意：ACTIVE_QUEUE_STATUSES / INFLIGHT_STATUSES / reqEditLock 逐字不动（设计 §2.1/§2.7）——
   round_done 非活跃队列态；REQ-2026-1603 起不再产生新的 round_done/待确认数据，
   TASK_BADGE_META.round_done 与队列元信息保留做 legacy 存量展示（D4）。 */
const ROUND_STATUS_META = {
  pending:   { label: uiText('待派发'), tone: 'amber' },
  running:   { label: uiText('执行中'), tone: 'cyan'  },
  completed: { label: uiText('已完成'), tone: 'green' },
  failed:    { label: uiText('失败'),   tone: 'red'   },
  cancelled: { label: uiText('已取消'), tone: 'gray'  },
};
const ROUND_SCOPE_META = {
  analysis:  { label: uiText('只读分析') },
  design:    { label: uiText('方案设计') },
  implement: { label: uiText('代码实施') },
  verify:    { label: uiText('测试验证') },
};
const INST_STATUS = {
  running:   { label: uiText('运行中'), tone: 'green', dot: 'green pulse' },
  deploying: { label: uiText('部署中'), tone: 'amber', dot: 'amber pulse' },
  stopped:   { label: uiText('已停止'), tone: 'gray',  dot: 'gray' },
  error:     { label: uiText('异常'),   tone: 'red',   dot: 'red pulse' },
};
const RUN_STATUS = {
  success: { label: uiText('成功'), tone: 'green', dot: 'green' },
  running: { label: uiText('运行中'), tone: 'amber', dot: 'amber pulse' },
  failed:  { label: uiText('失败'), tone: 'red', dot: 'red' },
  idle:    { label: uiText('未构建'), tone: 'gray', dot: 'gray' },
};

/* ---------------- 运行时数据清单（全部由后端同步填充，初始为空） ---------------- */
DB.requirements = [];
DB.repos = [];
DB.instances = [];
DB.pipelines = [];
DB.projects = [];
DB.users = [];
DB.cloudResources = [];

/* ---------------- 系统配置结构（REQ-2026-1714：按对接产品分组，一产品一卡） ----------------
   每组 options 仅含自身产品 key；provKey = 组的主能力映射（供接入向导入口与深链锚点用）。
   CodeArts 双能力（代码库 + 流水线）由 INTEGRATION_CAPABILITIES 展开：实例仅在自身卡出现一次，
   项目绑定下拉仍同时列出（integrationSupports 语义不变）。
   feishu 占位不单独成卡（REQ-2026-1709：后端 DB 行与 providerOptions 占位语义保留，无添加入口）。 */
DB.integrations = [
  {
    id: 'jira', provKey: 'req', label: 'Jira', icon: 'tasks', desc: uiText('需求工单的同步与状态回写'),
    options: [
      { key: 'jira', name: 'Jira', status: 'idle', note: '' },
    ],
  },
  {
    id: 'tapd', provKey: 'req', label: 'TAPD', icon: 'tasks', desc: uiText('需求工单的同步与状态回写'),
    options: [
      { key: 'tapd', name: 'TAPD', status: 'idle', note: '' },
    ],
  },
  {
    id: 'gitlab', provKey: 'repo', label: 'GitLab', icon: 'branch', desc: uiText('仓库、分支与 Webhook 事件同步'),
    options: [
      { key: 'gitlab', name: 'GitLab', status: 'idle', note: '' },
    ],
  },
  /* REQ-2026-1729：Gitea/Forgejo 产品卡（repo 产品相邻分组；只读导入源，多实例增删改、
     保存前强制测试连接；repo 单能力，INTEGRATION_CAPABILITIES 无需扩展） */
  {
    id: 'gitea', provKey: 'repo', label: 'Gitea', icon: 'branch',
    desc: uiText('自建 Gitea 实例：仓库枚举、只读导入与索引（支持多实例）'),
    options: [
      { key: 'gitea', name: 'Gitea', status: 'idle', note: '' },
    ],
  },
  {
    id: 'forgejo', provKey: 'repo', label: 'Forgejo', icon: 'branch',
    desc: uiText('自建 Forgejo 实例（Gitea 兼容）：仓库枚举、只读导入与索引（支持多实例）'),
    options: [
      { key: 'forgejo', name: 'Forgejo', status: 'idle', note: '' },
    ],
  },
  {
    id: 'jenkins', provKey: 'cicd', label: 'Jenkins', icon: 'pipeline', desc: uiText('流水线编排与构建执行'),
    options: [
      { key: 'jenkins', name: 'Jenkins', status: 'idle', note: '' },
    ],
  },
  {
    id: 'codearts', provKey: 'repo', label: uiText('华为 CodeArts'), icon: 'branch', desc: uiText('代码库 + 流水线/构建（同一实例，按 CodeArts 项目接入）'),
    options: [
      { key: 'codearts', name: uiText('华为 CodeArts'), status: 'idle', note: uiText('代码库 + 流水线/构建（同一实例，按 CodeArts 项目接入）') },
    ],
  },
];

// 快捷查询
const reqById = (id) => DB.requirements.find(r => r.id === id);
const repoById = (id) => DB.repos.find(r => r.id === id);
const pipeById = (id) => DB.pipelines.find(p => p.id === id);

// 当前项目上下文：未加载/切换前回落第一个项目
function currentProject() {
  return DB.projects.find(p => p.id === state.projectId) || DB.projects[0] || null;
}

/** 当前项目某类源绑定的实例名（多实例：provider = integration.name）；无绑定返回 null（后端回落系统默认实例） */
function projectInstance(kind) {
  const p = currentProject();
  const s = p && p.sources && p.sources[kind];
  return s && s.provider ? String(s.provider) : null;
}

/** 产线可以引用平台实例。云效的三个接口各有前缀，界面只显示组织名。 */
function resourceSourceName(provider) {
  if (!provider) return uiText('未选择');
  const type = srcKindOf(provider);
  const product = SRC_META[type]?.name || provider;
  const cloud = ['codeup', 'flow', 'yunxiao'].includes(type);
  if (type === provider) return cloud ? uiText("{0} / 默认组织", product) : product;
  return product + ' / ' + (cloud ? provider.slice(type.length + 1) : provider);
}

function projectResourcePath(project, kind) {
  return '/projects/' + project.id + (kind === 'repo' ? '/repos' : '/cicd');
}

function resourceSettingsPath(project, kind) {
  return '/settings/sources?kind=' + kind + '&from=' + kind + '&project=' + project.id;
}

/** 只把有连接配置的实例放进选择器。区分接口失败、从未接入和仍有历史快照。 */
async function availableResourceSystems(kind, makePair, status = {}) {
  const [other, cloud] = await Promise.allSettled([API.listIntegrations(), API.getYunxiaoCredential()]);
  status.incomplete = other.status === 'rejected' || cloud.status === 'rejected';
  const integrations = other.value?.integrations || [];
  if (other.status === 'fulfilled') registerInstanceKinds(integrations);
  const type = kind === 'repo' ? 'codeup' : 'flow';
  const systems = integrations.filter(d => d.status === 'connected' && integrationSupports(d, kind))
    .map(d => makePair(d.key, d.name));
  for (const i of cloud.value?.instances || []) {
    if (!i.configured) continue;
    systems.push(makePair(type, i.name === 'default' ? type : type + '-' + i.name, i.mode));
  }
  return systems;
}

function resourceInstance(pair) { return pair.inst || pair.source; }

function resourceOptions(pair, systems, items) {
  const connected = systems.some(p => resourceInstance(p) === resourceInstance(pair));
  return !connected && items.length ? [{ ...pair, snapshotOnly: true }, ...systems] : systems;
}

/** 按当前项目绑定过滤资源清单（kind = repo | cicd | agent）
 *  selected 空 = 宽松「全部」模式（可配 locator.excluded 排除清单）；
 *  locator.mode='pick' = 严格归属：仅展示显式挑选（selected）与自动绑定的资源，未挑选一个都不展示 */
function projectFilter(items, kind) {
  const proj = currentProject();
  const src = proj && proj.sources && proj.sources[kind];
  if (!src) return items;
  const excluded = new Set((src.locator && src.locator.excluded) || []);
  const out = excluded.size ? items.filter(x => !excluded.has(x.id)) : items;
  const sel = src.selected || [];
  if (!sel.length) {
    if (src.locator && src.locator.mode === 'pick') return [];
    return out;
  }
  const set = new Set(sel);
  return out.filter(x => set.has(x.id));
}

/* REQ-2026-1489：项目级角色字典（与平台角色 USER_ROLES 分离；设计文档 §5.2/§5.3）。
   admin/manager 为管理档（徽标展示用）；REQ-2026-1727 新增 line_admin（产线管理员，
   与 manager 同档，严格按产线隔离），授权弹窗提供 line_admin/developer/viewer 三档。 */
const PROJECT_ROLES = {
  admin:     { label: uiText('管理员'), tone: 'purple' },
  manager:   { label: uiText('负责人'), tone: 'cyan'   },
  line_admin:{ label: uiText('产线管理员'), tone: 'pink'   },
  developer: { label: uiText('开发者'), tone: 'blue'   },
  viewer:    { label: uiText('浏览者'), tone: 'gray'   },
};

/** 当前用户在某项目的有效角色（REQ-2026-1489 设计 §5.1）：以后端 ProjectDto.myRole 为单一事实源；
 *  旧后端/缓存无 myRole 时回落既有推导（admin→admin；owner 匹配→manager；其余可见项目成员→developer，
 *  可见项目必被授权，存量授权行即 developer）。viewer/line_admin 只能由 myRole 识别
 *  （REQ-2026-1727：回滚窗口旧后端把 line_admin 归一为 developer，降权不升权）。未登录返回 null。 */
function projectRoleOf(p) {
  const me = state.currentUser;
  if (!me) return null;
  if (p && p.myRole) return p.myRole;
  if (me.role === 'admin') return 'admin';
  if (!p) return null;
  const owner = String(p.owner || '').trim().toLowerCase();
  if (owner && [me.displayName, me.username]
    .map(s => String(s || '').trim().toLowerCase())
    .filter(Boolean)
    .some(k => k === owner)) return 'manager';
  return 'developer';
}

/** 可管理（项目配置/删除/团队删除/云资源增删/分析范围类）：admin/项目负责人/产线管理员——
 *  与后端 requireProjectRole(…, 'manager') 完全对齐（REQ-2026-1489 验收标准 8：
 *  授权非负责人成员按角色渲染，不再显示管理类按钮；REQ-2026-1727：line_admin 与 manager 同档，
 *  跨产线隔离由后端授权行按 project_id 判定，前端不新增分散判断） */
function canManageProject(p) {
  return ['admin', 'manager', 'line_admin'].includes(projectRoleOf(p));
}

/** 可开发（需求创建/AI帮写/下发/流转/队列操作/索引立即更新/团队导入类）：admin/负责人/产线管理员/开发者——
 *  与后端 requireProjectRole(…, 'developer') 对齐；浏览者返回 false（REQ-2026-1727：管理档 ⊇ 开发档） */
function canDevelopProject(p) {
  return ['admin', 'manager', 'line_admin', 'developer'].includes(projectRoleOf(p));
}

/** 只读浏览者：仅可浏览，一切写入口隐藏（后端 403 为最终权威防线） */
function isViewerProject(p) {
  return projectRoleOf(p) === 'viewer';
}

/* release/baseline-trim（2026-12-28）：流程编排状态字典（WORKFLOW_*_META / wfBadgeMeta）随功能基线裁剪删除 */

/** REQ-2026-1501：活跃队列条目状态集（在队 = pending/sent/failed）——
    与后端 requirement-service.ts ACTIVE_QUEUE_STATUSES 同口径；
    可编辑性判定（reqEditLock）与队列活跃视图过滤（views-queue.js activeQueueItems）共用，
    杜绝 1500 遗留的三处字面量各写一套。 */
const ACTIVE_QUEUE_STATUSES = ['pending', 'sent', 'failed'];

/* REQ-2026-1527：在途/进行中状态集（与后端 requirement-service.ts 导出逐字镜像）。
   在途=待评审+已发送+设计中+开发中+测试中+部署中；进行中=开发中+测试中+部署中。
   需求列表聚合段计数与任何客户端派生一律消费本常量，杜绝字面量各写一套。
   契约：docs/design/2026-12-15-req-2026-1527-inflight-stats-executor.md §2.2 */
const INFLIGHT_STATUSES = ['review', 'sent', 'designing', 'dev', 'test', 'deploy'];
const ACTIVE_STATUSES = ['dev', 'test', 'deploy'];

/* REQ-2026-1732：「继续修改」状态允许集合（与后端 domain/requirement-status.ts
   CONTINUE_MODIFY_ALLOWED_STATUSES 逐字镜像）。
   REQ-2026-1740（需求方 2026-12-25 仲裁甲案冻结）：online 并入 done 后允许集合曾收敛为空集；
   REQ-2026-1746：恢复 done 续轮（1603 原意）——允许集合改为 ['done']，done 按钮恢复可点击，
   有项目 developer 权限用户可在原需求编号下追加修改轮次；非 done 状态仍拒绝（置灰禁用+提示，1732 UX 保留）。
   未来产品再调整允许集合时只改本常量一处（前后端镜像同步），判定结构/文案不动。
   views-req-detail.js 按钮可用态消费本常量，与后端 E-RND-31 门禁同一口径，无第二套字面量判定。
   契约：docs/design/2026-12-26-req-2026-1746-done-continue-modify-restore.md
   + docs/design/2026-12-25-req-2026-1732-continue-modify-done-guard.md §2.2/§3.1
   + docs/design/2026-12-25-req-2026-1740-online-merge-into-done.md §2.4/§3.4 */
const CONTINUE_MODIFY_ALLOWED_STATUSES = ['done'];
/** REQ-2026-1732：「继续修改」被阻提示文案（与后端 continueModifyBlockedDetail 模板逐字一致；
    label 动态经 reqStatusMeta 取中文标签（活键→legacy→raw key），reqEditLock 同款回落，禁止硬编码状态字面量）。
    done 实例 =「需求当前为「已完成」，已完成的需求不能修改」，供详情页禁用按钮 title 消费；
    legacy online 键同模板「已上线」动态标签（REQ-2026-1740：CHECK 后不可达，纯防御）。
    契约：同上 §3.2 */
function continueModifyBlockedHint(status) {
  const label = reqStatusMeta(status).label;
  return uiText("需求当前为「{0}」，{1}的需求不能修改", label, label);
}

/* REQ-2026-1527：需求列表按项目筛选记忆（设计 §6.3/§6.4）。
   键 = hd-req-filter:p<projectId>，值 = 白名单字符串（all/inflight/active/八态单值），按项目隔离。
   写入时机 = 段点击 / 合法 ?filter= 深链 / plain 进入重置 all（fresh entry 语义）；
   读取时机 = 仅 reqListPath 回带——plain 入口恒全量，绝不被非 all 记忆劫持。
   page/pageSize 不持久化（REQ-2026-1036 锁定决策延续）；搜索词随视图重建清空（现状延续）。 */
const REQ_FILTER_VALUES = ['all', 'inflight', 'active'].concat(Object.keys(REQ_STATUS));
function reqFilterMemoryKey(pid) { return 'hd-req-filter:p' + pid; }
/** 白名单归一：非法/缺失值一律 all（与 plain 全量入口同语义，不 404、不死循环） */
function normalizeReqFilter(v) { return REQ_FILTER_VALUES.includes(v) ? v : 'all'; }
/** 读取筛选记忆（白名单校验）；缺失/非法/存储不可用 → all（reqListPath 据此不带 query） */
function readReqFilterMemory(pid) {
  if (!pid) return 'all';
  try { return normalizeReqFilter(localStorage.getItem(reqFilterMemoryKey(pid))); }
  catch (e) { return 'all'; }
}
/** 写入筛选记忆（先归一再落存储）；存储不可用静默降级为无记忆，不阻塞视图 */
function writeReqFilterMemory(pid, v) {
  if (!pid) return;
  try { localStorage.setItem(reqFilterMemoryKey(pid), normalizeReqFilter(v)); }
  catch (e) { /* localStorage 不可用：回带退化为全量路径 */ }
}

/* REQ-2026-1540：需求视图偏好（列表/看板），按项目隔离。
   键 = hd-req-view:p<projectId>，值白名单 'list'|'kanban'；缺失/非法/存储不可用 → 'list'（默认列表，现状零变化）。
   独立于筛选记忆键 hd-req-filter:p<pid>（REQ-2026-1527）：视图切换绝不读写筛选记忆、绝不改 URL。
   写入时机 = 仅视图切换点击；读取时机 = Views.reqList 入口分流 / 看板切回列表。
   契约：docs/design/2026-12-15-req-2026-1540-req-kanban-view.md §2.4/§2.8 */
const REQ_VIEW_VALUES = ['list', 'kanban'];
function reqViewMemoryKey(pid) { return 'hd-req-view:p' + pid; }
/** 白名单归一：非法/缺失值一律 list（默认列表视图，不报错） */
function normalizeReqView(v) { return REQ_VIEW_VALUES.includes(v) ? v : 'list'; }
/** 读取视图偏好（白名单校验）；缺失/非法/存储不可用 → list */
function readReqViewPref(pid) {
  if (!pid) return 'list';
  try { return normalizeReqView(localStorage.getItem(reqViewMemoryKey(pid))); }
  catch (e) { return 'list'; }
}
/** 写入视图偏好（先归一再落存储）；存储不可用静默降级为无偏好（下次进入回落列表），不阻塞切换 */
function writeReqViewPref(pid, v) {
  if (!pid) return;
  try { localStorage.setItem(reqViewMemoryKey(pid), normalizeReqView(v)); }
  catch (e) { /* localStorage 不可用：偏好退化为默认列表 */ }
}

/** REQ-2026-1501：需求可编辑性唯一口径（前后端镜像；后端 requirementEditLock 为最终权威）。
    入参 = mapLocalReq 视图行（消费 localId/source/status/queueStatus 四键）。
    返回 { editable, reason }：editable=true 时 reason=null；
    锁定原因中文文案与后端 PATCH 422 detail 逐字一致（设计 §2.2），
    列表操作列 title / 详情页禁用提示 / 队列退出确认框三处消费点共用。
    判定顺序：本地需求 → 状态白名单（仅 review）→ 无活跃队列条目。
    契约：docs/design/2026-12-13-req-2026-1501-req-edit-status-lock.md §1.1/§2.2 */
function reqEditLock(r) {
  if (!r.localId || r.source !== 'local') return { editable: false, reason: uiText('外部需求不支持修改') };
  const label = reqStatusMeta(r.status).label;
  if (['sent', 'designing', 'dev', 'test', 'deploy'].includes(r.status))
    return { editable: false, reason: uiText("需求当前为「{0}」，运行中的需求不能修改", label) };
  // REQ-2026-1740：done/online 终态分支收敛 done（online 并入 done；判定顺序/文案模板零改动）
  if (r.status === 'done')
    return { editable: false, reason: uiText("需求当前为「{0}」，已完成的需求不能修改", label) };
  if (r.status === 'cancelled')
    return { editable: false, reason: uiText("需求当前为「{0}」，已取消的需求不能修改", label) };
  if (ACTIVE_QUEUE_STATUSES.includes(r.queueStatus))
    return { editable: false, reason: uiText('需求在队列中，退出队列后才能修改') };
  return { editable: true, reason: null };
}

/** 当前用户角色徽标（项目管理列表行 / 项目详情头，设计 §5.3）；未登录/无角色返回 null */
function projectRoleBadge(p) {
  const meta = PROJECT_ROLES[projectRoleOf(p)];
  if (!meta) return null;
  const b = badge(meta.label, meta.tone);
  b.title = uiText('我在该项目的角色');
  return b;
}

/** 某项目下的需求数量（取自后端项目列表返回的 requirementCount，避免依赖需求页才填充的内存态） */
function reqCountOfProject(projectId) {
  const p = DB.projects.find(x => x.id === projectId);
  return p ? (p.requirementCount || 0) : 0;
}

/** 需求所属项目（projectId 指向项目；无匹配回落默认项目） */
function projectOfReq(req) {
  return DB.projects.find(p => p.id === req.projectId) || DB.projects[0] || null;
}
/* ============================================================
   UI-01（REQ-2026-1521）：Design Tokens 消费映射与主题偏好工具
   契约：docs/design/2026-12-15-ui-01-agentcore-design-system-refactor.md §2.5/§3.4
   ============================================================ */

/* tone → 设计令牌集中映射（tone 语义不变，仅换色值来源）：
   存量 badge()/statusBadge() 的 .bdg t-* 类在 style.css 中与本表同口径令牌化；
   新组件 StatusPill 经 toneStyleVars() 直接消费本表。bg 为 null 时用 color-mix 派生浅底。 */
const TONE_TOKENS = {
  green:  { fg: '--completed-fg', bg: '--completed-bg', spot: '--completed' },
  red:    { fg: '--failed-fg',    bg: '--failed-bg',    spot: '--failed' },
  cyan:   { fg: '--running-fg',   bg: '--running-bg',   spot: '--running' },
  gray:   { fg: '--pending-fg',   bg: '--pending-bg',   spot: '--pending' },
  purple: { fg: '--a-purple',     bg: null,             spot: '--a-purple' },
  blue:   { fg: '--info',         bg: null,             spot: '--info' },
  amber:  { fg: '--warning',      bg: null,             spot: '--warning' },
  pink:   { fg: '--a-pink',       bg: null,             spot: '--a-pink' },
};

/** tone → .pill 局部变量（--fg/--tint/--spot）内联样式串；未知 tone 回落 gray */
function toneStyleVars(tone) {
  const t = TONE_TOKENS[tone] || TONE_TOKENS.gray;
  const tint = t.bg ? 'var(' + t.bg + ')' : 'color-mix(in srgb, var(' + t.spot + ') 14%, var(--surface))';
  return '--fg:var(' + t.fg + ');--tint:' + tint + ';--spot:var(' + t.spot + ')';
}

/* 需求 status → 原型 .pill 四态（在途各阶段=running；终态完成=completed；待评审/取消=pending）
   REQ-2026-1740：删 online 键（并入 done）；stray 回落 'pending' 为既有未知键防御，标签仍经 reqStatusMeta「已上线」 */
const REQ_PILL_STATE = {
  review: 'pending', sent: 'running', designing: 'running', dev: 'running',
  test: 'running', deploy: 'running', done: 'completed', cancelled: 'pending',
};

/* Agent 岗位 → 头像色调（--a-* 九色）与字形（--asset-glyph-*）稳定映射：
   同成员跨页面同色；未知岗位按 agentId 哈希取色/取字形（UI-01 设计 §3.4）。
   映射基准 = 设计稿六成员：领队 purple/lam、产品 orange/phi、设计 pink/R、
   前端 blue/Sig、后端 teal/rho、QA indigo/nab。 */
const AGENT_AC_PALETTE = ['--a-purple', '--a-indigo', '--a-blue', '--a-green', '--a-lime', '--a-pink', '--a-orange', '--a-gold', '--a-teal'];
const AGENT_GLYPH_PALETTE = ['--asset-glyph-lam', '--asset-glyph-phi', '--asset-glyph-R', '--asset-glyph-Sig', '--asset-glyph-rho', '--asset-glyph-nab', '--asset-glyph-bow', '--asset-glyph-curl', '--asset-glyph-ezh', '--asset-glyph-os'];

function agentRoleKey(role, teamRole) {
  const r = String(role || '');
  if (teamRole === 'LEADER' || /领队|团队负责|team\s*leader/i.test(r)) return 'leader';
  if (/产品|product/i.test(r)) return 'product';
  if (/设计|design/i.test(r)) return 'design';
  if (/前端|frontend/i.test(r)) return 'frontend';
  if (/后端|backend/i.test(r)) return 'backend';
  if (/QA|测试|质量/i.test(r)) return 'qa';
  if (/运维|部署|ops/i.test(r)) return 'ops';
  if (/文档|写作/i.test(r)) return 'doc';
  return null;
}
const AGENT_ROLE_AC = { leader: '--a-purple', product: '--a-orange', design: '--a-pink', frontend: '--a-blue', backend: '--a-teal', qa: '--a-indigo', ops: '--a-green', doc: '--a-gold' };
const AGENT_ROLE_GLYPH = { leader: '--asset-glyph-lam', product: '--asset-glyph-phi', design: '--asset-glyph-R', frontend: '--asset-glyph-Sig', backend: '--asset-glyph-rho', qa: '--asset-glyph-nab', ops: '--asset-glyph-os', doc: '--asset-glyph-bow' };

function hashStr(s) {
  let x = 0;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) x = (x * 31 + str.charCodeAt(i)) >>> 0;
  return x;
}
/** 岗位稳定映射；未知岗位按 agentId 哈希取九色之一 */
function agentAcOf(role, agentId, teamRole) {
  const key = agentRoleKey(role, teamRole);
  return key ? AGENT_ROLE_AC[key] : AGENT_AC_PALETTE[hashStr(agentId || role) % AGENT_AC_PALETTE.length];
}
/** 岗位稳定映射；未知岗位按 agentId 哈希取十字形之一 */
function agentGlyphOf(role, agentId, teamRole) {
  const key = agentRoleKey(role, teamRole);
  return key ? AGENT_ROLE_GLYPH[key] : AGENT_GLYPH_PALETTE[hashStr(agentId || role) % AGENT_GLYPH_PALETTE.length];
}

/* ---------- 主题偏好（三态 dark/light/system；首次跟随系统，之后尊重用户偏好） ---------- */
const HD_THEME_KEY = 'hd-theme';
const HD_NAV_FOLDED_KEY = 'hd-nav-folded';

let hdSessionTheme = null;
function getThemePref() {
  if (hdSessionTheme) return hdSessionTheme;
  try {
    const v = localStorage.getItem(HD_THEME_KEY);
    return v === 'light' || v === 'dark' ? v : 'system';
  } catch { return 'system'; }
}
/** system 态解析为 OS 偏好；dark/light 原样 */
function resolveTheme(pref) {
  if (pref !== 'system') return pref === 'light' ? 'light' : 'dark';
  return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
/** 应用主题：仅写 html[data-theme] + 广播 hd-theme-change（不重载、不重拉数据、不触碰 modal-root） */
function applyThemePref(pref) {
  const resolved = resolveTheme(pref);
  document.documentElement.dataset.theme = resolved;
  document.documentElement.dataset.themePref = pref;
  window.dispatchEvent(new CustomEvent('hd-theme-change', { detail: { pref, resolved } }));
  return resolved;
}
/** 折叠偏好读取（'1'=折叠）；启动时先于首帧由引导脚本恢复 */
function getNavFolded() { return localStorage.getItem(HD_NAV_FOLDED_KEY) === '1'; }
