/* ============================================================
   视图：代码库管理（云效 Codeup / GitLab）
   ============================================================ */

// ISO 时间 → 相对时间（如 "12 分钟前"）
function timeAgo(iso) {
  if (!iso) return '—';
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (isNaN(s)) return String(iso);
  if (s < 60) return uiText('刚刚');
  if (s < 3600) return uiText("{0} 分钟前", Math.floor(s / 60));
  if (s < 86400) return uiText("{0} 小时前", Math.floor(s / 3600));
  if (s < 86400 * 30) return uiText("{0} 天前", Math.floor(s / 86400));
  return new Date(iso).toLocaleDateString();
}

function repoVisibilityLabel(value) {
  switch (value) {
    case 'private': return uiText('私有');
    case 'internal': return uiText('内部公开');
    case 'public': return uiText('公开');
    default: return value || '—';
  }
}

// 云效 Codeup / GitLab 项目 → 平台仓库同构数据（后端已按 GitLab 结构映射，同步进 DB.repos 供列表/详情复用）
function mapGitlabRepo(p, source, prefix) {
  source = source || 'gitlab';
  prefix = prefix || 'gl-';
  const commits = Array.isArray(p.commits) ? p.commits : [];
  const last = commits[0];
  return {
    id: prefix + p.id, name: p.name, lang: p.language || '—', branch: p.defaultBranch,
    source, webhook: source === 'gitlab', visibility: p.visibility,
    webUrl: String(p.webPageUrl || p.webUrl || p.web_url || p.http_url || ''),
    lastCommit: last
      ? { hash: last.hash, msg: last.msg, author: last.author, time: timeAgo(last.time) }
      : { hash: '—', msg: uiText('（空仓库，暂无提交）'), author: '—', time: '—' },
    branches: (p.branches || []).map(b => ({ name: b.name, protect: b.protected === true, commit: b.commit, msg: b.msg })),
    commits: commits.map(c => ({ hash: c.hash, msg: c.msg, author: c.author, time: timeAgo(c.time) })),
    reqId: p.reqId || null,
  };
}

/* 构造某数据源/实例的快照接口对（codeup → 云效实例；gitea/forgejo → 自建实例；其余 → GitLab）；
 * mode = 云效实例版本类型（REQ-2026-1697：仅中心版在选项文案加版本标识，Region 逐字不变） */
function repoPairFor(source, inst, mode) {
  const kind = srcKindOf(inst || source);
  const isCodeArts = source === 'codearts' || kind === 'codearts';
  const isCodeup = source === 'codeup' || kind === 'codeup';
  // REQ-2026-1729：Gitea/Forgejo 只读导入源（与 codearts 判定同层；前缀 gt-/fj- 与后端 repoId 契约一致）
  const isGitea = source === 'gitea' || kind === 'gitea';
  const isForgejo = source === 'forgejo' || kind === 'forgejo';
  const suffix = inst && inst !== srcKindOf(inst) ? ' · ' + inst : '';
  if (isCodeArts) {
    return { inst: inst || '', get: () => API.getCodeArtsRepos(inst), sync: () => API.syncCodeArtsRepos(inst),
      source: 'codearts', prefix: 'ca-', label: uiText("华为 CodeArts{0}", suffix) };
  }
  if (isGitea) {
    return { inst: inst || '', get: () => API.getGiteaRepos(inst), sync: () => API.syncGiteaRepos(inst),
      source: 'gitea', prefix: 'gt-', label: 'Gitea' + suffix };
  }
  if (isForgejo) {
    return { inst: inst || '', get: () => API.getForgejoRepos(inst), sync: () => API.syncForgejoRepos(inst),
      source: 'forgejo', prefix: 'fj-', label: 'Forgejo' + suffix };
  }
  return isCodeup
    ? { inst: inst || '', get: () => API.getCodeupRepos(inst), sync: () => API.syncCodeupRepos(inst), source: 'codeup', prefix: 'cd-', label: 'Codeup' + suffix,
        mode: mode === 'central' ? 'central' : 'region' }
    : { inst: inst || '', get: () => API.getRepos(inst), sync: () => API.syncRepos(inst), source: 'gitlab', prefix: 'gl-', label: 'GitLab' + suffix };
}

/* 按数据源选择快照接口对：实例取当前项目 repo 绑定（多实例），无绑定时回落全局激活源（系统默认实例） */
function repoApiPair() {
  const inst = projectInstance('repo') || state.provider.repo;
  const kind = srcKindOf(inst);
  return repoPairFor(kind === 'codeup' ? 'codeup' : kind === 'codearts' ? 'codearts' : kind === 'gitea' ? 'gitea' : kind === 'forgejo' ? 'forgejo' : 'gitlab', inst);
}

/* 数据源选择器选项文案：系统类型 + 实例名（+ 中心版版本标识，REQ-2026-1697；Region 逐字不变） */
function repoSourceLabel(p) {
  const base = SRC_META[p.source]?.name || p.source;
  if (p.source === 'codeup') return resourceSourceName(resourceInstance(p)) + (p.mode === 'central' ? uiText('（中心版）') : '');
  const ver = p.mode === 'central' ? uiText('·中心版') : '';
  return p.inst ? base + '（' + p.inst + ver + '）' : base;
}

function availableRepoSystems(status) {
  return availableResourceSystems('repo', repoPairFor, status);
}

/* REQ-2026-1632：仓库网页地址安全判定——默认拒绝，只读不改写 webUrl。
   missing=空串；unsafe=非 https/userinfo/查询或片段携带凭据/解析失败/无法确认安全。
   REQ-2026-1729：additive 可选参 opts.allowHttp（缺省 false，存量 https-only 逐字不变）——
   仅 Gitea/Forgejo 行传 true（内网测试环境为 http 地址）；放宽的只是「协议必须 https」一条，
   userinfo/凭据查询参数/片段凭据检查全部保留（http 同样拒绝携带凭据的地址）。 */
const REPO_CRED_KEYS = new Set([
  'token', 'private_token', 'access_token', 'refresh_token', 'job_token', 'deploy_token',
  'password', 'passwd', 'pwd', 'secret', 'client_secret',
  'api_key', 'apikey', 'authorization', 'auth', 'credential', 'credentials',
]);
const repoNormKey = k => String(k).toLowerCase().replace(/-/g, '_');
const REPO_USERINFO_RE = /[a-z][a-z0-9+.-]*:\/\/[^\s/@]+:[^\s/@]+@/i;
function repoWebUrlState(webUrl, opts) {
  const allowHttp = !!(opts && opts.allowHttp);
  const unsafe = { state: 'unsafe', reason: uiText('地址不安全，已禁用复制') };
  if (typeof webUrl !== 'string' || webUrl === '') return { state: 'missing', reason: uiText('该仓库暂无网页地址') };
  let u;
  try { u = new URL(webUrl); } catch (e) { return unsafe; }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) return unsafe;
  if (u.username !== '' || u.password !== '') return unsafe;
  for (const k of u.searchParams.keys()) if (REPO_CRED_KEYS.has(repoNormKey(k))) return unsafe;
  for (const v of u.searchParams.values()) if (REPO_USERINFO_RE.test(v)) return unsafe;
  const frag = u.hash.slice(1);
  const fragQ = frag.includes('?') ? frag.slice(frag.indexOf('?') + 1) : '';
  for (const part of [frag, fragQ]) {
    for (const k of new URLSearchParams(part).keys()) if (REPO_CRED_KEYS.has(repoNormKey(k))) return unsafe;
  }
  if (REPO_USERINFO_RE.test(frag)) return unsafe;
  return { state: 'safe', reason: '' };
}

/* REQ-2026-1632：「复制网页地址」行入口——全角色可见（不受 canManage 门禁）。
   禁用走 aria-disabled：保 Tab 焦点与 title 悬停原因（style.css 既有禁用视觉）；
   click/keydown 均 stopPropagation，隔离整行 onRow 跳转（REQ-2026-1566 先例）。
   REQ-2026-1729：additive 可选参 opts 透传 repoWebUrlState（仅 Gitea/Forgejo 行传 {allowHttp:true}）。 */
function repoCopyUrlBtn(r, opts) {
  const st = repoWebUrlState(r.webUrl, opts);
  const disabled = st.state !== 'safe';
  const btn = h('button', {
    type: 'button',
    class: 'btn sm ghost',
    title: disabled ? st.reason : uiText('复制网页地址'),
    'aria-label': disabled ? uiText("复制网页地址：{0}", st.reason) : uiText('复制网页地址'),
    'aria-disabled': disabled ? 'true' : null,
    onclick: async e => {
      e.stopPropagation();
      if (btn.getAttribute('aria-disabled') === 'true') return;
      const ok = await copyText(r.webUrl);
      toast(ok ? uiText('已复制仓库网页地址') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
    },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation(); },
  }, icon('hd-copy', 16), uiText('复制网页地址'));
  return btn;
}

/* REQ-2026-1701：「默认分支」单元格下拉（契约 docs/design/2026-12-23-req-2026-1701-repo-default-branch.md §3.4）。
   渲染条件 = canManage && 非 CodeArts && 当前项目已绑定 repo 源（projectInstance('repo') 非空；
   未绑定的全局浏览态保持只读文本，后端 422「当前项目尚未绑定代码库数据源」保留为兜底守卫）；
   不满足条件时保持只读文本逐字不变（与删除按钮同门禁）。
   初始值 = 快照当前默认分支；首次 focus/click 经 BFF 实时拉全量分支（加载态 + 失败兜底，
   按 provider|repoId 缓存，「立即同步」后失效）；truncated=true 追加禁用提示项并保障当前默认分支可见。
   选择其他分支真实修改源平台默认分支：成功更新快照行并重绘，失败 toast 且回弹原值（不写脏数据）。
   click/keydown/change 均 stopPropagation，隔离整行 onRow 跳转（repoCopyUrlBtn 先例）。 */
function repoBranchCell(r, pair, canManage, branchCache, onSaved) {
  if (!(canManage && r.source !== 'codearts' && projectInstance('repo'))) {
    return h('span', { class: 'mono' }, r.branch);
  }
  const provider = String(pair.inst || pair.source);
  const cacheKey = provider + '|' + r.id;
  const original = r.branch || '';
  let busy = false;
  let loaded = branchCache.has(cacheKey);

  const sel = select({
    options: branchCache.get(cacheKey) || [{ value: original, label: original }],
    value: original,
    onChange: v => save(v),
  });
  sel.title = uiText("当前默认分支 {0}，展开可列出全部并修改", original);
  sel.setAttribute('aria-label', uiText("修改仓库 {0} 的默认分支", r.name));
  // 表格密度紧凑尺寸（.cg-controls .ti 先例：28px/12.5px），110px 列宽下完整显示常见分支名
  sel.style.height = '28px';
  sel.style.fontSize = '12.5px';
  sel.style.padding = '0 6px';
  // 事件隔离：下拉的点击/键盘/变更不触发整行 onRow 跳转
  sel.addEventListener('click', e => e.stopPropagation());
  sel.addEventListener('keydown', e => e.stopPropagation());
  sel.addEventListener('change', e => e.stopPropagation());
  sel.addEventListener('focus', () => loadBranches());
  sel.addEventListener('click', () => loadBranches());

  /* 重建 options 并保持选中值（加载/保存占位、全量回填、失败回弹共用） */
  function fillOptions(opts, value) {
    sel.innerHTML = '';
    opts.forEach(o => sel.append(h('option', {
      value: o.value, selected: o.value === value ? '' : null, disabled: o.disabled ? '' : null,
    }, o.label)));
    sel.value = value;
  }

  /* 首次展开：实时拉全量分支（分页拉满，非 5 条快照）；失败 toast 且回落快照原值 */
  async function loadBranches() {
    if (loaded || busy) return;
    busy = true;
    sel.disabled = true;
    const keep = sel.value || original;
    fillOptions([{ value: keep, label: uiText('加载中…') }], keep);
    try {
      const resp = await API.getRepoBranches(currentProject().id, provider, r.id);
      const names = (resp.branches || []).map(b => b.name);
      // 截断场景当前默认分支可能落在 1000 条之外：补入 option 并保持选中（任何情况下可见）
      if (!names.includes(original)) names.unshift(original);
      const opts = names.map(n => ({ value: n, label: n }));
      if (resp.truncated) opts.push({ value: uiText('分支较多，仅显示前 1000 条'), label: uiText('分支较多，仅显示前 1000 条'), disabled: true });
      branchCache.set(cacheKey, opts);
      loaded = true;
      fillOptions(opts, original);
    } catch (e) {
      toast(uiText("分支列表拉取失败：{0}", e.message), 'red');
      fillOptions([{ value: original, label: original }], original); // 保持原值，不写脏数据
    }
    busy = false;
    sel.disabled = false;
  }

  /* 选择其他分支：经 BFF 真实修改源平台默认分支；与原值相同不发请求 */
  async function save(branch) {
    if (busy || branch === original) return;
    busy = true;
    sel.disabled = true;
    fillOptions([{ value: branch, label: uiText('保存中…') }], branch);
    try {
      const resp = await API.setRepoDefaultBranch(currentProject().id, { provider, repoId: r.id, branch });
      r.branch = resp.defaultBranch;
      // resp.repo 非空：经 mapGitlabRepo 更新 DB.repos 对应行（最近提交等列随快照刷新）
      if (resp.repo) {
        const i = DB.repos.findIndex(x => x.id === r.id);
        if (i >= 0) DB.repos[i] = mapGitlabRepo(resp.repo, pair.source, pair.prefix);
      }
      toast(uiText("默认分支已修改为 {0}", resp.defaultBranch), 'green');
      if (resp.syncError) toast(uiText("默认分支已修改，但快照刷新失败：{0}", resp.syncError), 'amber');
      onSaved();
    } catch (e) {
      toast(uiText("修改默认分支失败：{0}", e.message), 'red');
      // 回弹原值：不写 DB.repos/快照
      fillOptions(branchCache.get(cacheKey) || [{ value: original, label: original }], original);
      busy = false;
      sel.disabled = false;
    }
  }

  return sel;
}

/* 创建代码库成功后：严格归属项目（locator.mode='pick'）需要把新仓库登记进项目挑选清单，否则本项目看不到自己建的库 */
function attributeRepoToProject(pair, repoId) {
  const proj = currentProject();
  if (!proj) return Promise.resolve();
  const s = (proj.sources && proj.sources.repo) || {};
  if ((s.locator && s.locator.mode) !== 'pick') return Promise.resolve(); // 宽松模式无需登记
  if (repoId == null) return Promise.resolve();
  const id = pair.prefix + String(repoId);
  // 在其他平台建仓不能覆盖产线来源。需要切换时由「选择代码库」显式确认。
  if (resourceInstance(pair) !== resourceInstance(repoApiPair())) {
    toast(uiText('仓库已在其他实例创建，可在「选择代码库」中切换来源。'));
    return Promise.resolve();
  }
  const selected = Array.isArray(s.selected) ? s.selected : [];
  if (selected.includes(id)) return Promise.resolve();
  const locator = Object.assign({}, s.locator || {}, { mode: 'pick' });
  return API.updateProjectSource(proj.id, 'repo', {
    provider: String(pair.inst || pair.source),
    locator,
    selected: [...selected, id],
  }).then(() => API.listProjects())
    .then(({ projects }) => { DB.projects = projects; })
    .catch(() => undefined);
}

/* 创建代码库弹窗：Codeup 仅支持私有/企业内部公开，GitLab 额外支持公开。
 * 顶部「数据源」仅当已接入多个系统（sources 长度 > 1）时出现，只列出已接入的系统。 */
function openCreateRepoModal(pair, sources, onCreated) {
  // CodeArts 只读导入：创建代码库仍去 CodeArts 控制台；创建弹窗的数据源里不提供 CodeArts
  // REQ-2026-1729：Gitea/Forgejo 同为只读导入源（只读红线），创建候选一并排除
  const candidates = (sources && sources.length > 1 ? sources : [pair]).filter(p => !['codearts', 'gitea', 'forgejo'].includes(p.source));
  const list = candidates.length ? candidates : [pair];
  let cur = list.find(p => p.source === (pair.source || 'gitlab') && p.inst === (pair.inst || pair.source)) || list[0];
  if (cur.source === 'codearts') {
    toast(uiText('CodeArts 代码库请在 CodeArts 控制台创建后同步导入（本平台只读导入）'), 'amber');
    return;
  }
  if (cur.source === 'gitea' || cur.source === 'forgejo') {
    toast(uiText("{0} 代码库请在源端实例创建后同步导入（本平台只读导入）", (cur.source === 'gitea' ? 'Gitea' : 'Forgejo')), 'amber');
    return;
  }

  const nameIn = input({ placeholder: uiText('如 lightout-dashboard') });
  const pathIn = input({ placeholder: uiText('可选，缺省由名称生成（仅字母/数字/-/_.）') });
  const descIn = textarea({ rows: 3, placeholder: uiText('可选：代码库用途说明') });

  function visOptions(source) {
    return source === 'codeup'
      ? [{ value: 'private', label: uiText('私有') }, { value: 'internal', label: uiText('企业内部公开') }]
      : [{ value: 'private', label: uiText('私有') }, { value: 'internal', label: uiText('内部公开') }, { value: 'public', label: uiText('公开') }];
  }

  const titleSpan = h('span', null, uiText("创建代码库 · {0}", cur.label));
  const pathHint = h('span', null, cur.source === 'codeup' ? uiText('缺省由名称生成；路径即仓库 URL 片段') : uiText('缺省由名称生成'));
  const visSel = select({ options: visOptions(cur.source), value: 'private' });

  const srcField = list.length > 1 ? field({
    label: uiText('数据源'),
    control: select({
      options: list.map(p => ({ value: p.source + '|' + (p.inst || ''), label: repoSourceLabel(p) })),
      value: cur.source + '|' + (cur.inst || ''),
      onChange: v => {
        const [source, inst] = v.split('|');
        cur = list.find(p => p.source === source && p.inst === inst) || list[0];
        titleSpan.textContent = uiText("创建代码库 · {0}", cur.label);
        pathHint.textContent = cur.source === 'codeup' ? uiText('缺省由名称生成；路径即仓库 URL 片段') : uiText('缺省由名称生成');
        const prev = visSel.value;
        visSel.innerHTML = '';
        visOptions(cur.source).forEach(o => {
          visSel.append(h('option', { value: o.value, selected: o.value === prev ? '' : null }, o.label));
        });
      },
    }),
  }) : null;

  const m = modal({
    title: titleSpan,
    width: 520,
    body: [
      srcField,
      field({ label: uiText('代码库名称'), required: true, control: nameIn }),
      field({ label: uiText('代码库路径'), control: pathIn, hint: pathHint }),
      field({ label: uiText('描述'), control: descIn }),
      field({ label: uiText('可见性'), control: visSel }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: e => submit(e.currentTarget) }, icon('check', 14), uiText('创建')),
    ],
  });

  function submit(btn) {
    const name = nameIn.value.trim();
    if (!name) { toast(uiText('请输入代码库名称'), 'amber'); nameIn.focus(); return; }
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '';
    btn.append(spinner(), uiText(' 创建中…'));
    API.createRepo({
      source: cur.source,
      instance: cur.inst || undefined,
      name,
      path: pathIn.value.trim() || undefined,
      description: descIn.value.trim() || undefined,
      visibility: visSel.value,
    }).then(r => {
      m.close();
      toast(uiText("代码库「{0}」已创建", name), 'green');
      if (r.syncError) toast(uiText("已创建，但列表同步失败：{0}", r.syncError), 'amber');
      return attributeRepoToProject(cur, r.repo && r.repo.id).then(() => { if (onCreated) onCreated(); });
    }).catch(e => {
      toast(uiText("创建失败：{0}", e.message), 'red');
      btn.disabled = false;
      btn.innerHTML = original;
    });
  }
}

/* REQ-2026-1729：Gitea/Forgejo 分批渲染常量（仅新源生效；既有源全量渲染逐字不变） */
const IMPORT_PAGE_SIZE = 50;   // 导入弹窗：首批 50 行，「加载更多」每次追加 50 行
const LIST_PAGE_SIZE = 100;    // 主列表：首批 100 行，「加载更多」每次追加 100 行

/* 资源选择只写当前产线，保留既有的严格挑选和全部仓库两种归属方式。 */
function openImportRepoModal(pair, sources, onImported) {
  const project = currentProject();
  if (!project) { toast(uiText('请先选择产线'), 'amber'); return; }
  const source = project.sources?.repo || {};
  const rich = p => ['gitea', 'forgejo'].includes(p.source);
  openResourcePicker({
    project, kind: 'repo', pair, sources, initialItems: DB.repos,
    selected: new Set(projectFilter(DB.repos, 'repo').map(r => r.id)),
    optionLabel: repoSourceLabel,
    loadItems: (p, snap) => {
      // 选择器刚刚读取了新快照，保存后不能再用旧缓存回填列表。
      invalidateRepoSnapCache();
      return (snap.items || []).map(x => mapGitlabRepo(x, p.source, p.prefix));
    },
    pageSize: p => rich(p) ? IMPORT_PAGE_SIZE : Infinity,
    row: (p, r, cb) => rich(p)
      ? h('div', { class: 'pick-item' },
          h('label', { class: 'row grow' }, cb,
            h('span', { class: 'grow' },
              h('span', { class: 'mono truncate', title: r.name }, r.name),
              h('small', null, uiText("默认分支 {0} · {1}", (r.branch || '—'), repoVisibilityLabel(r.visibility))),
              h('small', { class: 'truncate', title: r.webUrl }, r.webUrl || uiText('暂无网页地址')))),
          repoCopyUrlBtn(r, { allowHttp: true }))
      : h('label', { class: 'pick-item' }, cb, h('span', { class: 'grow' }, r.name), h('small', null, repoVisibilityLabel(r.visibility))),
    save: async (p, picked, repos, same) => {
      const locator = same ? { ...source.locator, excluded: [] } : { mode: 'pick', excluded: [] };
      let selected = picked;
      if (locator.mode !== 'pick') {
        if (picked.length === repos.length) selected = [];
        else if (!picked.length) locator.excluded = repos.map(x => x.id);
      }
      await API.updateProjectSource(project.id, 'repo', { provider: resourceInstance(p), locator, selected });
      toast(uiText("已更新「{0}」的代码库选择", project.name), 'green');
      if (onImported) Promise.resolve(onImported()).catch(e => toast(uiText("刷新列表失败，{0}", e.message), 'red'));
    },
  });
}

/* REQ-2026-1719（设计 §5.1）：仓库快照短 TTL 缓存 + in-flight 共享——宿主计数预载与 repoList 内容视图
   同一次进入共享同一请求（同端点至多一次）；写路径显式失效，「立即同步」直发 sync 绕过。
   result = { pair, syncInfo, syncError }；首次同步场景 additive firstSync/syncPromise（供 repoDetail 冷启动守卫） */
/* REQ-2026-1743 P1-C：仓库快照缓存接入 SnapshotHub（统一缓存机制——替代模块级
   REPO_SNAP_CACHE/INFLIGHT 双变量；TTL 5s/同参并发恰 1 次/写后失效/登出全清语义等价迁移；
   键含用户×项目×实例维度（跨项目/实例/用户天然隔离；原 stale 守卫由键隔离结构性承接——
   项目切换后旧键结果不污染新键；stale 结果仍经 loader 返回值语义不变） */
const REPO_SNAP_TTL_MS = 5000;
/** 仓库快照缓存失效（立即同步/导入/删除引用/创建代码库等写路径成功后调用）——前缀失效覆盖全部键 */
function invalidateRepoSnapCache() {
  try { SnapshotHub.invalidate(SnapshotHub.scopeKey(['repo-snap']), { prefix: true }); } catch (e) { /* 静默 */ }
}

/* REQ-2026-1719（设计 §4.1）：空快照首次同步后台单飞——宿主与内容视图并发触发只发一次；
   完成写 DB.repos + 原位更新缓存 + 广播 hd-snapshot-synced（消费方原位回填，不再重拉）。
   失败语义与现状内联失败逐字一致：DB.repos 空 + syncError 供 repoList 空态「同步失败：…」（不弹 toast） */
let REPO_BG_SYNC = null; // { pid, inst, promise }
function startRepoBackgroundSync(pair, pid) {
  const inst = pair.inst || pair.source;
  if (REPO_BG_SYNC && REPO_BG_SYNC.pid === pid && REPO_BG_SYNC.inst === inst) return REPO_BG_SYNC.promise;
  const promise = (async () => {
    let result;
    try {
      const r = await pair.sync();
      // 竞态守卫（REQ-2026-1525）：项目已切换 → 丢弃过期同步结果，不写 DB/缓存/广播
      if (state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期仓库后台同步：项目已切换'), pid, '→', state.projectId);
        return;
      }
      DB.repos = (r.items || []).map(p => mapGitlabRepo(p, pair.source, pair.prefix));
      result = { pair, syncInfo: r.syncedAt ? uiText("最近同步 {0} · ", timeAgo(r.syncedAt)) : uiText('最近同步 刚刚 · '), syncError: r.lastError || null };
    } catch (e) {
      if (state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期仓库后台同步失败：项目已切换'), pid, '→', state.projectId);
        return;
      }
      DB.repos = [];
      result = { pair, syncInfo: '', syncError: e.message };
    }
    // REQ-2026-1743 P1-C：原位更新缓存经 SnapshotHub 写穿（宿主/内容视图共享最新结果，无需重拉）；
    // 事件明细 additive 携带 syncInfo/syncError（消费方不再读模块级缓存变量）
    try {
      SnapshotHub.load(SnapshotHub.scopeKey(['repo-snap', pid, inst]), () => result, { ttlMs: REPO_SNAP_TTL_MS })
        .catch(() => { /* 写穿失败静默：TTL 过期自然重取 */ });
    } catch (e) { /* 静默 */ }
    window.dispatchEvent(new CustomEvent('hd-snapshot-synced', { detail: { kind: 'repo', projectId: pid, syncInfo: result.syncInfo, syncError: result.syncError } }));
  })();
  REPO_BG_SYNC = { pid, inst, promise };
  promise.finally(() => { if (REPO_BG_SYNC && REPO_BG_SYNC.promise === promise) REPO_BG_SYNC = null; });
  return promise;
}

/* 实际拉取仓库快照（内部助手，入口去重见 loadRepoSnapshot）：非空快照路径逐字不变；
   REQ-2026-1719（设计 §4.1）：从未同步的空快照不再内联 await 全量同步——先以空列表返回（页面先可见），
   后台点火同步（单飞），完成后经 hd-snapshot-synced 事件原位回填 */
async function fetchRepoSnapshot(pair, pid) {
  let syncInfo = '';
  let syncError = null;
  try {
    const snap = await pair.get();
    if (snap.items === null && !snap.lastError) {
      // 写缓存前校验项目未切换：旧项目慢响应丢弃并记录，不得覆盖当前项目数据
      if (state.projectId !== pid) {
        console.info(uiText('[竞态守卫] 丢弃过期仓库快照：项目已切换'), pid, '→', state.projectId);
        return { pair, syncInfo: '', syncError: null, stale: true };
      }
      DB.repos = [];
      const syncPromise = startRepoBackgroundSync(pair, pid);
      return { pair, syncInfo: uiText('首次同步中…'), syncError: null, firstSync: true, syncPromise };
    }
    if (snap.lastError) syncError = snap.lastError;
    if (state.projectId !== pid) {
      console.info(uiText('[竞态守卫] 丢弃过期仓库快照：项目已切换'), pid, '→', state.projectId);
      return { pair, syncInfo: '', syncError: null, stale: true };
    }
    DB.repos = (snap.items || []).map(p => mapGitlabRepo(p, pair.source, pair.prefix));
    if (snap.syncedAt) syncInfo = uiText("最近同步 {0} · ", timeAgo(snap.syncedAt));
  } catch (e) {
    syncError = e.message;
    // 失败清空同样受守卫约束：旧项目的失败不得清掉当前项目的仓库缓存
    if (state.projectId !== pid) {
      console.info(uiText('[竞态守卫] 丢弃过期仓库失败结果：项目已切换'), pid, '→', state.projectId);
      return { pair, syncInfo: '', syncError: null, stale: true };
    }
    DB.repos = [];
  }
  return { pair, syncInfo, syncError };
}

/* 读当前项目数据源的仓库同步快照，写入 DB.repos；供列表/详情复用，也供项目详情 TAB 计数预加载。
   REQ-2026-1719（设计 §5.1）：同项目+同实例 5s TTL 缓存 + in-flight 共享（宿主与 repoList 同一次进入至多一次请求）；
   空快照首次同步后台化（设计 §4.1），不再内联阻塞进入 */
async function loadRepoSnapshot() {
  const pair = repoApiPair();
  const pid = state.projectId; // 竞态守卫（REQ-2026-1525）：拉取前捕获当前项目
  const inst = pair.inst || pair.source;
  const r = await SnapshotHub.load(
    SnapshotHub.scopeKey(['repo-snap', pid, inst]),
    () => fetchRepoSnapshot(pair, pid),
    { ttlMs: REPO_SNAP_TTL_MS });
  return r.value;
}

/* REQ-2026-1719（设计 §4.1）：hd-snapshot-synced 仓库事件消费槽——模块级单监听（视图卸载不累积监听器）：
   同一时刻至多一个 repoList 活跃，新视图注册覆盖旧槽；renderSeq 与 app.js paint 守卫同源，
   seq 变化 = 视图已被取代 → 清槽。首帧 paint 前（seq 未变）合法新节点不误判过期 */
let repoSnapSyncHandler = null;
window.addEventListener('hd-snapshot-synced', ev => {
  const d = ev.detail || {};
  if (d.kind === 'repo' && repoSnapSyncHandler) repoSnapSyncHandler(ev);
});

/* ---------- 代码分析（需求依赖分析的数据基础）：项目代码库的代码图谱状态与更新入口 ---------- */

const CODE_INDEX_STATE_META = {
  empty:   { label: uiText('尚未建立索引'), tone: 'gray'  },
  syncing: { label: uiText('索引更新中'),   tone: 'cyan'  },
  ready:   { label: uiText('索引已就绪'),   tone: 'green' },
  error:   { label: uiText('索引不可用'),   tone: 'red'   },
};
const CODE_INDEX_PHASE_LABEL = {
  scanning: uiText('扫描文件'), parsing: uiText('解析代码'), storing: uiText('写入索引'), resolving: uiText('解析引用'), linking: uiText('关联调用'),
};

/** 单个仓库的源码同步状态：已同步 / 同步失败 / 未纳入分析 */
function codeRepoChip(r) {
  const tone = !r.enabled ? 'gray' : r.error ? 'red' : r.syncedAt ? 'green' : 'gray';
  const label = r.name + (r.headSha ? ' · ' + (r.branch || uiText('默认分支')) + '@' + r.headSha.slice(0, 7) : '');
  const tip = !r.enabled ? uiText('未纳入代码分析')
    : r.error ? uiText("同步失败：{0}", r.error)
      : r.syncedAt ? uiText("已同步 · {0} · {1} 个文件", timeAgo(r.syncedAt), r.fileCount)
        : uiText('尚未同步');
  return h('span', { class: 'bdg t-' + tone, title: tip, style: 'max-width:100%' },
    h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, label));
}

/** 分析范围设置：哪些代码库纳入索引、是否人工指定索引分支（留空 = 平台默认分支） */
function openCodeIndexScope(projectId, status, onSaved) {
  const rows = (status.repos || []).map(r => {
    const cb = h('input', { type: 'checkbox' });
    cb.checked = !!r.enabled;
    const branchIn = input({
      placeholder: uiText("跟随平台默认分支{0}", (r.defaultBranch ? '（' + r.defaultBranch + '）' : '')),
      value: r.branch || '',
    });
    branchIn.style.maxWidth = '220px';
    const row = h('div', { class: 'pick-item', style: 'padding:6px 0;gap:12px' },
      cb,
      h('span', { style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: r.name }, r.name),
      branchIn);
    return { r, cb, branchIn, row };
  });
  const m = modal({
    title: uiText("代码分析范围 · {0}", (currentProject() || {}).name),
    width: 640,
    body: [
      h('p', { class: 'hint', style: 'margin-bottom:8px;line-height:1.7' },
        uiText('勾选的代码库会以浅克隆方式拉取到平台并建立代码图谱，用于需求依赖分析。代码库较多或较大时，建议只勾选与本产线需求相关的仓库；'),
        h('br'),
        uiText('「索引分支」留空表示跟随平台默认分支；若默认分支不是开发主线（如应为 main），可在此指定。')),
      ...rows.map(x => x.row),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', {
        class: 'btn primary', onclick: async ev => {
          const btn = ev.currentTarget;
          btn.disabled = true;
          try {
            await API.setCodeIndexRepos(projectId, rows.map(x => ({
              provider: x.r.provider, repoId: x.r.repoId, enabled: x.cb.checked, branch: x.branchIn.value.trim() || null,
            })));
            m.close();
            toast(uiText('分析范围已保存，正在更新索引'), 'green');
            if (onSaved) onSaved();
          } catch (e) {
            toast(uiText("保存失败：{0}", e.message), 'red');
            btn.disabled = false;
          }
        },
      }, icon('check', 14), uiText('保存并更新')),
    ],
  });
}

// 引擎未安装时 Node 的错误含本机绝对路径和 require 依赖栈。仅展示面向用户的故障原因。
function codeGraphUnavailableReason(reason) {
  const first = String(reason || '').split(/[\r\n]/, 1)[0].trim();
  if (/Cannot find (?:module|package) ['"]@colbymchenry\/codegraph['"]/i.test(first)) {
    return uiText('服务端缺少可选的 CodeGraph 组件，请联系管理员安装后重启服务');
  }
  if (!first || /Cannot find (module|package)|Require stack:|(?:^|[\s'"（：])(?:[a-z]:[\\/]|\/)/i.test(first)) {
    return uiText('引擎启动失败，请联系管理员检查组件安装和服务日志');
  }
  return first;
}

/** 代码分析面板：索引状态、各仓库同步情况、更新索引 / 分析范围入口（更新中每 5s 自动刷新）；
 *  REQ-2026-1657：host 内「代码分析」panel 之后追加「知识库同步」panel（kbSyncPanel，自持独立定时器）；
 *  索引面板的 DOM 输出与既有轮询行为零改动（仅渲染容器由 host 细化为 indexHost 子容器） */
function codeIndexPanel(projectId) {
  // REQ-2026-1489（设计 §3.2.5 D2 定稿 / §5.4）：「更新索引」属 developer 级（浏览者隐藏）；
  // 「分析范围」决定哪些库/分支纳入索引，属项目配置类 manager 级（开发者/浏览者隐藏）
  const proj = DB.projects.find(p => p.id === projectId);
  const canDevelop = canDevelopProject(proj);
  const canManage = canManageProject(proj);
  const host = h('div', null);
  const indexHost = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px;padding:10px 0' }, spinner(), uiText(' 加载代码分析状态…')));
  host.append(indexHost);
  let timer = null;

  async function refresh(silent) {
    // 视图切换守卫（HD-BUG-1448-03，与队列弹框同口径）：host 脱离文档即停止轮询与渲染。
    // 首次 refresh(false) 在面板挂载前执行，故仅拦截静默刷新（定时器/更新按钮触发）
    if (silent && !host.isConnected) {
      if (timer) { clearTimeout(timer); timer = null; }
      return;
    }
    let st = null;
    let err = null;
    try { st = await API.getCodeIndex(projectId); } catch (e) { err = e.message; }
    if (timer) { clearTimeout(timer); timer = null; }
    indexHost.innerHTML = '';
    if (!st) {
      indexHost.append(panel({ title: uiText('代码分析'), sub: uiText('用于分析需求依赖'), body: [h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText("代码分析状态加载失败：{0}", err))] }));
      return;
    }
    const meta = CODE_INDEX_STATE_META[st.state] || { label: st.state, tone: 'gray' };
    const progress = st.progress;
    const detail = st.state === 'syncing'
      ? uiText("正在{0}{1}…", (CODE_INDEX_PHASE_LABEL[progress && progress.phase] || uiText('更新')), (progress && progress.total ? ' ' + progress.current + '/' + progress.total : ''))
      : st.state === 'ready'
        ? uiText("共 {0} 个文件 · {1} 个符号 · {2} 个代码库 · 更新于 {3}", st.fileCount, st.nodeCount, st.repos.filter(r => r.enabled).length, (st.indexedAt ? timeAgo(st.indexedAt) : '—'))
        : !st.available ? uiText('暂时无法建立代码索引')
        : st.state === 'error' ? (st.lastError || uiText('建立索引失败'))
          : canDevelop ? uiText('尚未建立：需求入队时自动建立，也可点「更新索引」') : uiText('尚未建立：需求入队时自动建立');
    const syncBtn = h('button', {
      class: 'btn sm ghost', disabled: st.state === 'syncing' || !st.available ? '' : null,
      title: !st.available ? uiText('代码图谱引擎恢复后可更新索引') : null, onclick: async ev => {
        const btn = ev.currentTarget;
        btn.disabled = true;
        try { await API.syncCodeIndex(projectId); toast(uiText('已开始更新代码索引'), 'green'); } catch (e) { toast(uiText("更新失败：{0}", e.message), 'red'); }
        refresh(true);
      },
    }, icon('hd-sync', 16), st.state === 'syncing' ? uiText('更新中…') : uiText('更新索引'));
    indexHost.append(panel({
      title: uiText('代码分析'),
      sub: uiText('用于分析需求依赖'),
      actions: [canDevelop ? syncBtn : null, canManage && st.repos.length ? h('button', { class: 'btn sm ghost', onclick: () => openCodeIndexScope(projectId, st, refresh) }, icon('hd-filter', 16), uiText('分析范围')) : null].filter(Boolean),
      body: [
        h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px' },
          st.state === 'syncing' ? spinner() : null,
          badge(meta.label, meta.tone),
          h('span', { class: st.state === 'error' ? '' : 'dim', style: st.state === 'error' ? 'color:var(--red)' : '' }, detail)),
        !st.available
          ? h('div', { style: 'margin-top:8px;font-size:12.5px;color:var(--amber)' },
            uiText("{0}。引擎恢复前，需求按排队顺序派发。", codeGraphUnavailableReason(st.unavailableReason)))
          : null,
        st.state === 'ready' && st.lastError
          ? h('div', { style: 'margin-top:8px;font-size:12.5px;color:var(--amber)' }, uiText("最近一次更新失败（当前沿用之前的索引）：{0}", st.lastError))
          : null,
        !st.available ? null : st.repos.length
          ? h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:10px' }, ...st.repos.map(codeRepoChip))
          : h('div', { class: 'dim', style: 'margin-top:8px;font-size:12.5px' }, uiText('本产线尚未选择代码库。')),
      ],
    }));
    if (st.state === 'syncing') timer = setTimeout(() => refresh(true), 5000);
  }

  refresh(false);
  // REQ-2026-1657：「知识库同步」panel 置于「代码分析」panel 之后（同一 host 内；独立刷新与定时器）
  host.append(kbSyncPanel(projectId));
  return host;
}

/* ---------- REQ-2026-1657：知识库同步（代码导航资料增量维护 · Paw 1.4） ----------
   契约：docs/design/2026-12-20-req-2026-1657-kb-incremental-sync.md §6/§7（DTO 字段与展示一一对应）。
   仅 PRJ-001 默认启用；其他项目默认关闭不渲染本面板（显式启用后按 enabled 展示，开关语义保留）。
   错误展示仅用 DTO lastError（后端已脱敏，前端不再拼接原始错误）；通道切换本轮不做前端入口。
   REQ-2026-1684 扩展（契约：docs/design/2026-12-21-req-2026-1684-kb-semantic-sync.md §8/§9）：
   kbSyncRepoRow 计数行之后追加覆盖率行（五 kind chip）与陈旧项折叠清单；均为只读状态，浏览者可见。
   kbSyncPanel 结构/定时器/门禁/操作按钮零改动；索引面板 DOM 与轮询零改动；api.js/index.html 零改动。 */

const KB_SYNC_STATE_META = {
  idle:     { label: uiText('未同步'),   tone: 'gray'  },
  pending:  { label: uiText('排队中'),   tone: 'cyan'  },
  running:  { label: uiText('同步中'),   tone: 'cyan'  },
  success:  { label: uiText('已同步'),   tone: 'green' },
  failed:   { label: uiText('同步失败'), tone: 'red'   },
  disabled: { label: uiText('未启用'),   tone: 'gray'  },
};

/** SHA 展示：前 7 位 mono + title 全 40 位；空串 → —（设计 §7.2） */
function kbShaLabel(prefix, sha) {
  if (!sha) return h('span', { class: 'dim' }, '—');
  return h('span', { class: 'mono', title: sha }, prefix + ' ' + sha.slice(0, 7));
}

/** 变更计数：+added ~updated −retired；title 未变/失败/跳过退役全量；从未同步（null）→ — */
function kbCountsLabel(c) {
  if (!c) return h('span', { class: 'dim' }, '—');
  const n = k => Number(c[k]) || 0;
  return h('span', {
    class: 'mono',
    title: uiText("未变 {0} · 失败 {1} · 跳过退役 {2}", n('unchanged'), n('failed'), n('skippedRetire')),
  }, '+' + n('added') + ' ~' + n('updated') + ' −' + n('retired'));
}

/** 下次自动重试时刻（本地时区 HH:mm，与 feedTimeLabel 同口径）；非法时间 → — */
function kbRetryClock(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return p(d.getHours()) + ':' + p(d.getMinutes());
}

/* ---------- REQ-2026-1684：覆盖率与陈旧项（设计 §8 DTO 冻结 / §9 展示契约） ---------- */

/** 五 kind 中文标签与覆盖率口径悬停文案（分母口径见设计 §8.5：paw14=候选符号文件，语义=本轮候选主题） */
const KB_KIND_META = {
  paw14:  { label: uiText('导航'),   tip: uiText('已发布文件导航 / 本轮候选符号文件') },
  flow:   { label: uiText('流程'),   tip: uiText('已发布主题 / 本轮候选主题') },
  module: { label: uiText('职责'),   tip: uiText('已发布主题 / 本轮候选主题') },
  state:  { label: uiText('状态'),   tip: uiText('已发布主题 / 本轮候选主题') },
  rel:    { label: uiText('上下游'), tip: uiText('已发布主题 / 本轮候选主题') },
};
const KB_KIND_ORDER = ['paw14', 'flow', 'module', 'state', 'rel'];

/** 陈旧原因标签（设计 §8.3 冻结：source-changed→源已变更 amber / generate-failed→生成失败 red / publish-failed→发布失败 red） */
const KB_STALE_REASON_META = {
  'source-changed':  { label: uiText('源已变更'), tone: 'amber' },
  'generate-failed': { label: uiText('生成失败'), tone: 'red'   },
  'publish-failed':  { label: uiText('发布失败'), tone: 'red'   },
};

/** 覆盖率行：五个只读 chip（导航/流程/职责/状态/上下游），每 chip covered/candidates · pct%；
 *  ratio=null（candidates=0）→ —；coverage=null（从未同步）→ 整行 —。
 *  旧 BE 滚动窗口缺 coverage 键视同 null（1595 D14 防御范式，不白屏） */
function kbCoverageRow(coverage) {
  if (!coverage || typeof coverage !== 'object') {
    return h('div', { class: 'dim', style: 'margin-top:6px;font-size:12px', title: uiText('从未同步，暂无覆盖率数据') }, '—');
  }
  return h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin-top:6px' },
    ...KB_KIND_ORDER.map(kind => {
      const meta = KB_KIND_META[kind];
      const c = (coverage[kind] && typeof coverage[kind] === 'object') ? coverage[kind] : {};
      const covered = Number(c.covered) || 0;
      const candidates = Number(c.candidates) || 0;
      const ratio = (typeof c.ratio === 'number' && Number.isFinite(c.ratio)) ? c.ratio : null;
      // ratio 后端已四舍五入 4 位小数；百分比最多 2 位小数（0.6667 → 66.67%）
      const pct = ratio === null ? '—' : (Math.round(ratio * 10000) / 100) + '%';
      return h('span', { class: 'bdg t-gray', title: meta.tip },
        meta.label,
        h('span', { class: 'mono' }, covered + '/' + candidates + ' · ' + pct));
    }));
}

/** 陈旧项行（设计 §9）：stale=null → 不渲染；total=0 → 灰字「无陈旧项」；
 *  total>0 → 折叠按钮「陈旧 N 项」（aria-expanded/aria-controls），展开清单每项：
 *  kind 中文徽标 + topic（mono 超长 ellipsis + title 全值）+ reason 标签 + detail 原样（后端已脱敏 ≤300 字符，
 *  前端不再拼接）+ timeAgo(updatedAt)；items 截断时尾行「共 N 项（显示前 50）」。
 *  展开状态经 openSet（repoKey 集合）在轮询重绘间保持，与 busyAction 同先例 */
function kbStaleRow(stale, repoKey, openSet) {
  if (!stale || typeof stale !== 'object') return null; // null=从未同步不渲染；旧 BE 缺键同口径
  const total = Number(stale.total) || 0;
  if (total === 0) return h('div', { class: 'dim', style: 'margin-top:6px;font-size:12px' }, uiText('无陈旧项'));
  const items = Array.isArray(stale.items) ? stale.items : [];
  const open = openSet.has(repoKey);
  const listId = 'kb-stale-' + Math.random().toString(36).slice(2, 10);
  const list = h('div', { id: listId, style: open ? '' : 'display:none' },
    ...items.map(raw => {
      const it = (raw && typeof raw === 'object') ? raw : {};
      const kindMeta = KB_KIND_META[it.kind] || { label: String(it.kind || '—'), tip: '' };
      const reasonMeta = KB_STALE_REASON_META[it.reason] || { label: String(it.reason || '—'), tone: 'gray' };
      return h('div', { style: 'padding:5px 0;border-top:1px dashed var(--line)' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12px' },
          badge(kindMeta.label, 'gray'),
          h('span', { class: 'mono', title: it.topic || '', style: 'flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, it.topic || '—'),
          badge(reasonMeta.label, reasonMeta.tone),
          h('span', {
            class: 'dim',
            title: it.updatedAt ? new Date(it.updatedAt).toLocaleString(HDLocale.tag, { hour12: false }) : '',
          }, timeAgo(it.updatedAt))),
        it.detail
          ? h('div', { class: 'dim', style: 'margin-top:2px;font-size:12px;word-break:break-all' }, it.detail)
          : null);
    }),
    total > items.length
      ? h('div', { class: 'dim', style: 'padding-top:5px;font-size:12px' }, uiText("共 {0} 项（显示前 {1}）", total, items.length))
      : null);
  const chev = icon('chevDown', 14);
  chev.style.transition = 'transform .15s';
  if (open) chev.style.transform = 'rotate(180deg)';
  const btn = h('button', {
    class: 'btn sm ghost',
    'aria-controls': listId,
    'aria-expanded': open ? 'true' : 'false',
    'aria-label': uiText("展开或收起陈旧项清单（共 {0} 项）", total),
    onclick: () => {
      const next = !openSet.has(repoKey);
      if (next) openSet.add(repoKey); else openSet.delete(repoKey);
      btn.setAttribute('aria-expanded', next ? 'true' : 'false');
      list.style.display = next ? '' : 'none';
      chev.style.transform = next ? 'rotate(180deg)' : '';
    },
  }, chev, uiText("陈旧 {0} 项", total));
  return h('div', { style: 'margin-top:6px' }, btn, list);
}

/** 单个仓库的同步状态行：名称 chips（codeRepoChip 风格）+ 状态徽标 + 目标/成功 SHA + 时间 + 变更计数
 *  + 覆盖率行 + 陈旧项行（REQ-2026-1684，只读状态浏览者可见）+ 脱敏错误 + 重试信息；
 *  「重试」仅 developer 且 failed 行显示（项目级接口，补发全部失败项） */
function kbSyncRepoRow(r, projectId, canDevelop, onChanged, first, staleOpen) {
  const meta = KB_SYNC_STATE_META[r.state] || { label: r.state, tone: 'gray' };
  const active = r.state === 'pending' || r.state === 'running';
  const stateBdg = badge(meta.label, meta.tone);
  if (r.state === 'disabled' && r.disabledReason) stateBdg.title = r.disabledReason;
  const retryBtn = canDevelop && r.state === 'failed' ? h('button', {
    class: 'btn sm ghost',
    'aria-label': uiText("重试知识库同步：{0}", r.name),
    onclick: async ev => {
      const btn = ev.currentTarget;
      btn.disabled = true;
      try { await API.retryKbSync(projectId); toast(uiText('已重新入队，将补发失败项'), 'green'); }
      catch (e) { toast(uiText("重试失败：{0}", e.message), 'red'); }
      onChanged();
    },
  }, icon('hd-refresh', 16), uiText('重试')) : null;
  return h('div', { style: (first ? '' : 'border-top:1px solid var(--line);') + 'padding:8px 0' },
    h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px' },
      h('span', { class: 'bdg t-gray', title: r.provider + ' · ' + r.repoId, style: 'max-width:100%' },
        h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, r.name)),
      active ? spinner() : null,
      stateBdg,
      kbShaLabel(uiText('目标'), r.targetSha),
      kbShaLabel(uiText('成功'), r.lastSuccessSha),
      h('span', {
        class: 'dim',
        title: r.lastSuccessAt ? uiText("最近成功：{0}", new Date(r.lastSuccessAt).toLocaleString(HDLocale.tag, { hour12: false })) : uiText('尚未成功同步'),
      }, timeAgo(r.lastSuccessAt)),
      kbCountsLabel(r.counts),
      retryBtn),
    // REQ-2026-1684（设计 §9）：既有计数行之后追加覆盖率行与陈旧项行（只读状态，浏览者可见）
    kbCoverageRow(r.coverage),
    kbStaleRow(r.stale, r.provider + ':' + r.repoId, staleOpen),
    r.state === 'failed' && r.lastError
      ? h('div', { style: 'margin-top:6px;font-size:12.5px;color:var(--red);word-break:break-all' }, r.lastError)
      : null,
    r.state === 'success' && r.lastError
      ? h('div', { style: 'margin-top:6px;font-size:12.5px;color:var(--amber)' }, uiText("最近一次失败（已恢复）：{0}", r.lastError))
      : null,
    r.state === 'failed'
      ? h('div', { class: 'dim', style: 'margin-top:4px;font-size:12px' },
        uiText("已重试 {0} 次 · {1}", (r.attempts || 0), (r.nextRetryAt ? uiText("下次 {0}", kbRetryClock(r.nextRetryAt)) : uiText('等待手动重试'))))
      : null);
}

/** 知识库同步面板：目标库徽标 + 项目开关状态 + 各仓库同步状态；
 *  「立即同步」developer 级（pending/running 时 aria-disabled 保焦点）、「关闭/启用」manager 级（关闭保留资料）、
 *  浏览者只见状态。自持 5s 定时器（与代码分析面板 timer 同构、相互独立，同 host.isConnected 守卫）：
 *  任一仓库 pending/running 时续约刷新，静止态不轮询，操作后立即 refresh(true)。 */
function kbSyncPanel(projectId) {
  const proj = DB.projects.find(p => p.id === projectId);
  const canDevelop = canDevelopProject(proj);
  const canManage = canManageProject(proj);
  const host = h('div', null);
  let timer = null;
  let busyAction = false; // 操作请求在途防重复提交（轮询重绘后的新按钮同样受此守卫）
  // REQ-2026-1684：陈旧项展开状态跨重绘保持（repoKey=provider:repoId 集合，与 busyAction 同先例；
  // 仅新增组件内局部状态，面板结构/定时器/门禁/操作按钮零改动）
  const staleOpen = new Set();

  async function refresh(silent) {
    // 视图切换守卫（与 codeIndexPanel 同口径）：host 脱离文档即停止轮询与渲染
    if (silent && !host.isConnected) {
      if (timer) { clearTimeout(timer); timer = null; }
      return;
    }
    let st = null;
    let err = null;
    try { st = await API.getKbSync(projectId); } catch (e) { err = e.message; }
    if (timer) { clearTimeout(timer); timer = null; }
    host.innerHTML = '';
    if (!st) {
      // 其他项目默认关闭不展示：加载失败保持静默；PRJ-001 如实展示失败原因（后端 403 为最终权威防线）
      if (proj && proj.code === 'PRJ-001') {
        host.append(panel({
          title: uiText('知识库同步'), sub: uiText('代码导航资料增量维护 · Paw 1.4'),
          body: [h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText("知识库同步状态加载失败：{0}", err))],
        }));
      }
      return;
    }
    // 其他项目默认关闭不展示同步面板；显式启用（enabled=true）后按开关语义展示
    if (!st.enabled && !(proj && proj.code === 'PRJ-001')) return;

    const repos = st.repos || [];
    const active = repos.some(r => r.state === 'pending' || r.state === 'running');
    const kb = st.targetKb || {};
    const isAgentcore = kb.kind === 'agentcore';

    // 目标库徽标（只读展示；通道切换由管理员经 API 配置，避免误触正式库，设计 §7.1）
    const kbLine = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12.5px' },
      isAgentcore ? badge(uiText('正式库'), 'amber') : badge(uiText('隔离样本'), 'cyan'),
      isAgentcore
        ? h('span', { class: 'mono', title: kb.kbId || '' }, kb.kbId || '—')
        : h('span', { class: 'dim' }, kb.name || uiText('隔离样本库（本地）')));

    // 「立即同步」developer 级；关闭态不展示（无可同步仓库）；pending/running 时禁用（aria-disabled 保焦点）
    const triggerBtn = canDevelop && st.enabled ? h('button', {
      class: 'btn sm ghost',
      title: active ? uiText('同步进行中') : uiText('立即同步代码导航资料到目标知识库'),
      'aria-label': uiText('立即同步知识库资料'),
      'aria-disabled': (active || busyAction) ? 'true' : null,
      onclick: async ev => {
        const btn = ev.currentTarget;
        if (btn.getAttribute('aria-disabled') === 'true') return;
        busyAction = true;
        btn.setAttribute('aria-disabled', 'true');
        try { await API.triggerKbSync(projectId); toast(uiText('已开始同步知识库资料'), 'green'); }
        catch (e) { toast(uiText("同步失败：{0}", e.message), 'red'); }
        busyAction = false;
        refresh(true);
      },
    }, icon('hd-sync', 16), uiText('立即同步')) : null;

    // 「关闭/启用」manager 级：关闭 = 停止后续同步，已发布资料全部保留（confirmDlg danger，文案冻结 §7.3）
    const toggleBtn = canManage ? h('button', {
      class: 'btn sm ghost' + (st.enabled ? ' danger' : ''),
      'aria-label': st.enabled ? uiText('关闭知识库同步（资料保留）') : uiText('启用知识库同步'),
      onclick: () => {
        if (st.enabled) {
          confirmDlg({
            title: uiText('关闭知识库同步'), danger: true, okText: uiText('确认关闭'),
            text: [uiText('关闭后不再自动同步代码导航资料；'), h('b', null, uiText('已发布的资料全部保留')), uiText('，不会被删除。可随时重新启用。')],
            onOk: async () => {
              try { await API.setKbSyncSettings(projectId, { enabled: false }); toast(uiText('已关闭知识库同步（资料保留）'), 'green'); }
              catch (e) { toast(uiText("关闭失败：{0}", e.message), 'red'); }
              refresh(true);
            },
          });
        } else {
          API.setKbSyncSettings(projectId, { enabled: true })
            .then(() => toast(uiText('已启用知识库同步'), 'green'))
            .catch(e => toast(uiText("启用失败：{0}", e.message), 'red'))
            .finally(() => refresh(true));
        }
      },
    }, icon(st.enabled ? 'hd-stop' : 'hd-play', 16), st.enabled ? uiText('关闭') : uiText('启用')) : null;

    const body = [kbLine];
    if (!st.enabled) {
      body.push(h('div', { style: 'margin-top:8px;font-size:12.5px;color:var(--ink-3)' }, uiText('已关闭（资料保留）')));
    }
    if (repos.length) {
      body.push(h('div', { style: 'margin-top:6px' },
        ...repos.map((r, i) => kbSyncRepoRow(r, projectId, canDevelop, () => refresh(true), i === 0, staleOpen))));
    } else {
      body.push(h('div', { class: 'dim', style: 'margin-top:8px;font-size:12.5px' },
        uiText('当前产线没有可同步的代码库（需纳入代码分析且跟随 main）。')));
    }
    host.append(panel({
      title: uiText('知识库同步'),
      sub: uiText('代码导航资料增量维护 · Paw 1.4'),
      actions: [triggerBtn, toggleBtn].filter(Boolean),
      body,
    }));
    if (active) timer = setTimeout(() => refresh(true), 5000);
  }

  refresh(false);
  return host;
}

Views.repoList = async function (embedded) {
  const wrap = h('div', null);
  const cur = currentProject();
  if (!cur) return emptyState(uiText('请先选择产线'), h('button', { class: 'btn', onclick: () => navigate('/projects') }, uiText('产线管理')));
  // REQ-2026-1489：导入代码库 / 删除引用均写项目数据源绑定（PUT sources，manager 级），
  // 开发者/浏览者隐藏；「创建代码库」为平台级建仓（D3 定稿本次不动）、「立即同步」为只读快照刷新，保留
  const canManage = canManageProject(cur);
  const searchInput = input({ placeholder: uiText('搜索仓库名称…'), id: 'repo-search' });
  searchInput.setAttribute('aria-label', uiText('搜索仓库名称'));
  searchInput.style.paddingLeft = '32px'; // ICON-01（I144）：框内左侧放大镜让位
  const host = h('div', { class: 'repo-list-table record-list' });
  // REQ-2026-1701：分支全量按仓库缓存（key = provider|repoId），「立即同步」重建快照后失效
  const branchCache = new Map();
  // REQ-2026-1729：Gitea/Forgejo 主列表分批渲染（仅新源；既有源全量渲染不变）；
  // 搜索/重新同步/保存后重拉时重置回首批
  let listShown = LIST_PAGE_SIZE;

  // 先拉可用数据源清单（同时登记实例名 → 系统类型），再按项目绑定解析快照接口：
  // 实例名可自定义（如 CodeArts 实例 c1），不能仅靠命名约定反推
  // REQ-2026-1719（设计 §5.5）：启动期登记已完成（app.js startApp 已 await ensureIntegrationKinds）→
  // available* 与快照加载并行点火（实例名→类型登记已就绪，pair 解析安全）；
  // 未登记（启动拉取失败）回落现状串行，保证自定义实例名解析正确
  const repoListSeq = renderSeq;
  let repoSources, loaded;
  const sourceStatus = {};
  if (integrationKindsLoaded) {
    [repoSources, loaded] = await Promise.all([availableRepoSystems(sourceStatus), loadRepoSnapshot()]);
  } else {
    repoSources = await availableRepoSystems(sourceStatus);
    loaded = await loadRepoSnapshot();
  }
  // REQ-2026-1720（设计决策①）：pair const→let——共享 reload 助手重赋值后，全部闭包（创建/导入弹窗入参、
  // draw 内分支单元格与空态来源名）在调用时读同一新绑定，无需逐处改造
  let pair = loaded.pair;
  let syncInfo = loaded.syncInfo, syncError = loaded.syncError;

  const controls = h('div', null);
  const statSpan = h('span', { class: 'resource-stats' });
  const search = h('div', { class: 'resource-search' }, icon('hd-search', 16), searchInput);
  function drawControls() {
    const readOnly = ['codearts', 'gitea', 'forgejo'].includes(pair.source);
    const create = readOnly ? null : h('button', { class: 'btn sm',
      onclick: () => openCreateRepoModal(pair, repoSources, async () => {
        try { await reloadReposAndDraw(true); }
        catch (e) { toast(uiText("刷新列表失败，{0}", e.message), 'red'); }
      }) }, uiText('创建代码库'));
    controls.innerHTML = '';
    controls.append(resourceToolbar({
      project: cur, kind: 'repo', pair, systems: repoSources, items: DB.repos, status: sourceStatus,
      search, stats: statSpan, sync: syncBtn, create,
      choose: options => openImportRepoModal(pair, options, refreshProjects),
    }));
  }

  // REQ-2026-1720（设计决策①②⑤）：保存路径共享 reload 助手——DB.projects 更新后 await loadRepoSnapshot()
  // 按新绑定重拉快照，同步视图局部 pair/syncInfo/syncError 后再 draw()，修复跨源保存后列表 0 条（F5 才恢复）。
  // forceInvalidate=false：引用写（导入/删除）条件化失效——仅 provider/instance 变化才失效，
  //   跨源恰好一次新源重拉、同源 ≤5s TTL 命中零额外快照请求（AC6，与 1719 §5.1 偏差已在设计登记）；
  // forceInvalidate=true ：快照内容写（创建代码库）无条件失效（1719 §5.1 语义保留，设计决策⑥）
  const instKeyOf = p => p.inst || p.source; // 与 loadRepoSnapshot 缓存 inst 键同口径
  const reloadReposAndDraw = async (forceInvalidate) => {
    const pid = state.projectId;               // 竞态守卫（REQ-2026-1525）：拉取前捕获
    const prevInst = instKeyOf(repoApiPair()); // 写前旧 inst（此刻 DB.projects 尚未刷新）
    const { projects } = await API.listProjects();
    DB.projects = projects;                    // 全局事实更新，不受视图守卫门控（现状语义）
    const nextInst = instKeyOf(repoApiPair()); // 按新绑定重解析（projectInstance 读新 DB.projects）
    if (forceInvalidate || nextInst !== prevInst) invalidateRepoSnapCache();
    const reloaded = await loadRepoSnapshot(); // 跨源：恰好一次新源重拉；同源：TTL 命中/in-flight 共享
    // 守卫（1525/1719 staleFill 同式）：项目已切换或视图已被取代 → 丢弃过期结果，不做视图局部回填
    if (state.projectId !== pid || renderSeq !== repoListSeq || reloaded.stale) {
      console.info(uiText('[竞态守卫] 丢弃过期仓库列表刷新：视图已取代或项目已切换'), pid, '→', state.projectId);
      return;
    }
    pair = reloaded.pair;                      // let 重赋值 → 全部闭包读同一绑定
    syncInfo = reloaded.syncInfo;
    syncError = reloaded.syncError;
    listShown = LIST_PAGE_SIZE;                // REQ-2026-1729：重拉后分批渲染重置回首批（跨源保存场景）
    if (nextInst !== prevInst) branchCache.clear();
    drawControls();
    draw();
    // 宿主的计数和分析范围也要跟随本次选择。
    if (embedded) window.dispatchEvent(new CustomEvent('hd-snapshot-synced', {
      detail: { kind: 'repo', projectId: pid },
    }));
    analysis.innerHTML = '';
    analysis.append(codeIndexPanel(pid));
  };

  const refreshProjects = () => reloadReposAndDraw(false); // 导入/删除引用调用点零改动

  function removeRepo(r) {
    const cur = currentProject();
    if (!cur) { toast(uiText('请先创建并选择产线'), 'amber'); return; }
    const label = SRC_META[r.source]?.name || r.source;
    confirmDlg({
      title: uiText('从产线移除代码库'), okText: uiText('移除'),
      text: uiText("从「{0}」移除「{1}」？{2} 上的仓库、分支和提交都会保留。", cur.name, r.name, label),
      onOk: () => {
        const proj = currentProject();
        if (!proj) { toast(uiText('请先创建并选择产线'), 'amber'); return; }
        const s = (proj.sources && proj.sources.repo) || {};
        const current = Array.isArray(s.selected) ? s.selected : [];
        const locator = Object.assign({}, s.locator || {});
        let selected = current;
        if (locator.mode === 'pick') {
          // 严格归属：直接从未显式清单移除（可为空 = 不展示任何仓库）；排除清单与严格模式无关，清空避免切回「全部」时误隐藏
          selected = current.filter(id => id !== r.id);
          locator.excluded = [];
        } else if (!current.length) {
          // 「全部」模式：目标仓库记入 locator.excluded 持久化排除（空清单无法表达“少一个”）
          const excluded = new Set(Array.isArray(locator.excluded) ? locator.excluded : []);
          excluded.add(r.id);
          locator.excluded = [...excluded];
        } else {
          const rest = current.filter(id => id !== r.id);
          if (rest.length) {
            // 显式挑选清单：直接移除，同时清理历史排除项避免叠加
            selected = rest;
            const excluded = new Set(Array.isArray(locator.excluded) ? locator.excluded : []);
            if (excluded.has(r.id)) { excluded.delete(r.id); locator.excluded = [...excluded]; }
          } else {
            // 移除清单最后一项：转为「全部 + 排除全部可见」以表示空集
            selected = [];
            locator.excluded = (DB.repos || []).map(x => x.id);
          }
        }
        API.updateProjectSource(proj.id, 'repo', { provider: String(s.provider || r.source), locator, selected })
          .then(() => {
            toast(uiText("已从产线移除「{0}」", r.name), 'green');
            return refreshProjects();
          })
          .catch(e => toast(uiText("移除失败，{0}", e.message), 'red'));
      },
    });
  }

  function draw() {
    const kw = (searchInput.value || '').trim().toLowerCase();
    const scoped = projectFilter(DB.repos, 'repo');
    const rows = kw ? scoped.filter(r => r.name.toLowerCase().includes(kw)) : scoped;
    // REQ-2026-1729：Gitea/Forgejo 分批渲染（首批 LIST_PAGE_SIZE，超出显示「加载更多」）；既有源全量渲染不变
    const isGt = pair.source === 'gitea' || pair.source === 'forgejo';
    const visibleRows = isGt ? rows.slice(0, listShown) : rows;
    const count = uiText("{0} 个代码库", (kw ? uiText("匹配 {0} / ", rows.length) : uiText('共 ')) + scoped.length);
    statSpan.textContent = count + (syncInfo ? '　' + syncInfo.replace(/ · $/, '') : '');
    const connected = repoSources.some(p => resourceInstance(p) === resourceInstance(pair));
    host.innerHTML = '';
    host.append(panel({ flush: true, body: [table({
      cols: [
        { label: uiText('仓库') }, { label: uiText('语言'), w: '90px', cls: scoped.some(r => r.lang && r.lang !== '—') ? 'lang-set' : '' }, { label: uiText('默认分支'), w: '110px' },
        { label: uiText('最近提交') }, { label: 'Webhook', w: '112px' }, { label: uiText('操作'), w: '178px' },
      ],
      rows: visibleRows,
      render: r => [
        h('div', null,
          h('div', { class: 'cell-main' }, r.name),
          h('div', { class: 'cell-sub' }, repoVisibilityLabel(r.visibility) + (r.reqId ? uiText(" · 关联需求 {0}", r.reqId) : ''))),
        r.lang,
        repoBranchCell(r, pair, canManage && connected, branchCache, draw),
        h('div', null,
          h('div', { class: 'cell-main' }, r.lastCommit.msg),
          h('div', { class: 'cell-sub mono' }, r.lastCommit.hash + ' · ' + r.lastCommit.author + ' · ' + r.lastCommit.time)),
        r.webhook ? badge(uiText('已推送'), 'green') : badge(['codearts', 'gitea', 'forgejo'].includes(r.source) ? uiText('只读导入') : uiText('未配置'), ['codearts', 'gitea', 'forgejo'].includes(r.source) ? 'cyan' : 'gray'),
        h('span', { class: 'resource-row-tools' },
          repoCopyUrlBtn(r, isGt ? { allowHttp: true } : undefined),
          canManage ? h('button', {
            class: 'btn sm ghost', 'aria-label': uiText("从产线移除 {0}", r.name),
            onclick: e => { e.stopPropagation(); removeRepo(r); },
          }, uiText('移除')) : null),
      ],
      onRow: r => navigate('/repos/' + r.id),
      empty: kw && scoped.length ? uiText('没有匹配的仓库')
        : connected && syncError ? uiText("同步失败，{0}", syncError)
          : connected && !DB.repos.length ? uiText('当前实例没有可用仓库，请检查访问权限或重新同步。')
            : resourceEmptyText('repo', repoSources, sourceStatus, canManage, DB.repos.length),
    })] }));
    // REQ-2026-1729：Gitea/Forgejo 超出首批时追加「加载更多」（既有源不渲染）
    if (isGt && rows.length > visibleRows.length) {
      host.append(h('button', {
        class: 'btn sm ghost', style: 'margin-top:8px',
        onclick: () => { listShown += LIST_PAGE_SIZE; draw(); },
      }, uiText("加载更多（已显示 {0} / 共 {1}）", visibleRows.length, rows.length)));
    }
  }
  searchInput.addEventListener('input', () => { listShown = LIST_PAGE_SIZE; draw(); });

  const syncBtn = h('button', { class: 'btn sm ghost', onclick: async ev => {
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = uiText('同步中…');
    const p = repoApiPair();
    try {
      const r = await p.sync();
      if (renderSeq !== repoListSeq || state.projectId !== cur.id || instKeyOf(repoApiPair()) !== instKeyOf(p)) return;
      DB.repos = (r.items || []).map(x => mapGitlabRepo(x, p.source, p.prefix));
      syncInfo = uiText('最近同步 刚刚 · ');
      syncError = null;
      invalidateRepoSnapCache(); // REQ-2026-1719（设计 §5.1）：立即同步重建快照，TTL 缓存失效（force 直发 sync 绕过）
      toast(uiText("已同步 {0} 个仓库", r.itemCount), 'green');
    } catch (e) {
      toast(uiText("同步失败：{0}", e.message), 'red');
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = uiText('立即同步');
    }
    branchCache.clear(); // REQ-2026-1701：快照已重建，分支全量缓存失效
    listShown = LIST_PAGE_SIZE; // REQ-2026-1729：快照重建，分批渲染重置回首批
    draw();
  } }, uiText('立即同步'));

  if (!embedded) wrap.append(pageHead({
    crumb: [{ label: cur.name, path: '/projects/' + cur.id }],
    sub: ['codearts', 'gitea', 'forgejo'].includes(pair.source) ? uiText("{0} 只读导入", SRC_META[pair.source].name) : null,
    actions: [h('a', { class: 'btn sm ghost', href: '#/projects/' + cur.id }, uiText('返回产线'))],
  }));
  const analysis = h('div', { class: 'mt resource-extra' }, codeIndexPanel(cur.id));
  drawControls();
  wrap.append(controls, host, analysis);
  if (embedded && canManage) openResourceChoice(wrap, cur, 'repo');
  // REQ-2026-1719（设计 §4.1）：首次后台同步完成 → 列表与统计行原位回填（读缓存最新结果，不重拉）；
  // renderSeq 守卫：视图已被取代（切项目/切 TAB/重渲染）→ 清槽；首帧 paint 前合法新节点不误判
  repoSnapSyncHandler = ev => {
    if (renderSeq !== repoListSeq) { repoSnapSyncHandler = null; return; }
    const d = ev.detail || {};
    if (String(d.projectId) !== String(cur.id)) return;
    // REQ-2026-1743 P1-C：经事件明细消费（背景同步写穿后同源；缺省保持当前值与原缓存缺省语义一致）
    if (d.syncInfo != null) syncInfo = d.syncInfo;
    if (d.syncError != null) syncError = d.syncError;
    if (d.syncInfo != null) drawControls();
    draw();
  };
  draw();
  return wrap;
};

// 仓库快照没有独立的需求关系表。只把分支和提交里的完整编号当作候选，再与当前产线核对。
function repoRequirementCodes(repo) {
  const codes = new Set();
  if (repo.reqId) codes.add(String(repo.reqId).toUpperCase());
  const collect = text => {
    for (const m of String(text || '').matchAll(/(?:^|[^a-z0-9])(REQ-\d{4}-\d+)(?![a-z0-9])/gi)) {
      codes.add(m[1].toUpperCase());
    }
  };
  for (const c of repo.commits) collect(c.msg);
  for (const b of repo.branches) { collect(b.name); collect(b.msg); }
  return codes;
}

function repoRequirementsView(repo, projectId) {
  const codes = repoRequirementCodes(repo);
  if (!projectId || !codes.size) return emptyState(uiText('该仓库暂未关联需求'));
  const host = h('div', null);
  const rows = h('div', null);
  const footer = h('div', { 'aria-live': 'polite' });
  host.append(rows, footer);
  const seen = new Set();
  // 用户按需翻页，避免为每个候选编号分别调用需求详情或一次搬回整条产线的历史需求。
  async function loadPage(page) {
    footer.replaceChildren(Loading(uiText('正在核对当前产线的需求…')));
    try {
      const q = { page, pageSize: 50 };
      const { value } = await SnapshotHub.load(SnapshotHub.scopeKey(['reqlist', projectId, q]),
        () => API.listRequirements(projectId, q), { ttlMs: 10000 });
      if (currentProject()?.id !== projectId) return;
      for (const item of value.items) {
        if (item.projectId !== projectId || !codes.has(item.code) || seen.has(item.code)) continue;
        const req = mapLocalReq(item);
        seen.add(req.id);
        rows.append(h('div', { style: 'display:flex;align-items:center;gap:12px;flex-wrap:wrap;padding:8px 2px' },
          h('span', { class: 'mono' }, req.id),
          h('div', { style: 'flex:1 1 220px;min-width:0;overflow-wrap:anywhere' },
            h('div', null, req.title),
            h('div', { class: 'dim', style: 'font-size:12px' }, uiText("负责人 {0}", req.ownerDisplayName))),
          statusBadge(formatReqStatus(req.status)),
          h('a', { class: 'btn sm', href: '#' + reqDetailPath(req), 'aria-label': uiText("查看需求 {0}", req.id) }, uiText('查看需求'))));
      }
      footer.replaceChildren();
      const more = seen.size < codes.size && page * q.pageSize < value.total;
      if (more) footer.append(h('button', { class: 'btn sm', type: 'button', onclick: () => loadPage(page + 1) },
        uiText('继续查找更早的需求')));
      else if (!seen.size) footer.append(emptyState(uiText('当前产线没有与分支或提交编号匹配的需求')));
    } catch (e) {
      footer.replaceChildren(ErrorState({ title: uiText('关联需求读取失败'), detail: e.message, onRetry: () => loadPage(page) }));
    }
  }
  loadPage(1);
  return host;
}

/* 详情页标签的冷启动记忆（HD-BUG-1450-01）：页面冷启动（直刷/深链）后的渲染恢复上次所在标签；
   站内导航（hashchange，如从列表进入）一律回到默认「分支」，既有路径不变。
   记忆只存 sessionStorage（会话级、按仓库 id 区分）；图谱标签恢复后 Views.codeGraph 全新初始化，
   自然回到文件依赖图根目录——不记忆逐层进入的目录。 */
let repoDetailColdLoad = true;
window.addEventListener('hashchange', () => { repoDetailColdLoad = false; });

Views.repoDetail = async function (id) {
  const projectId = currentProject()?.id;
  const listPath = projectId ? '/projects/' + projectId + '/repos' : '/repos';
  let repo = repoById(id);
  if (!repo) {
    // DB 初始为空、视图从 BFF 快照填充：直刷/深链进入时 DB.repos 尚未回填，
    // 守卫命中先按需加载仓库快照再判定，避免把「尚未加载」误报成「仓库不存在」（HD-BUG-1450-01）
    const loaded = await loadRepoSnapshot();
    repo = repoById(id);
    // REQ-2026-1719（设计 §4.1/§5.1）：首次同步已后台化——深链冷启动恰逢从未同步的空快照时，
    // 等后台同步完成再判定，保住 HD-BUG-1450-01 语义（非空快照/缓存命中路径零改动）
    if (!repo && loaded && loaded.firstSync && loaded.syncPromise) {
      await loaded.syncPromise.catch(() => undefined);
      repo = repoById(id);
    }
  }
  if (!repo) return emptyState(uiText('仓库不存在'), h('button', { class: 'btn', onclick: () => navigate(listPath) }, uiText('返回代码库')));

  const tabDefs = [
    ['branches', uiText('分支')], ['commits', uiText('提交记录')], ['graph', uiText('代码图谱')], ['linked', uiText('关联需求')],
  ];
  const tabStoreKey = 'hd-repo-tab:' + id;
  let tab = 'branches';
  if (repoDetailColdLoad) {
    // 项目上下文就绪才恢复标签：启动早期的过渡渲染（DB.projects 尚空）不读不写记忆，
    // 随后 refreshRemoteState 会带着项目上下文重新渲染
    if (currentProject()) {
      const saved = sessionStorage.getItem(tabStoreKey);
      if (saved && tabDefs.some(d => d[0] === saved)) tab = saved;
    }
  } else {
    sessionStorage.setItem(tabStoreKey, tab);
  }

  const wrap = h('div', { class: 'repo-detail' });
  wrap.append(pageHead({
    title: repo.name,
    actions: [
      h('button', { class: 'btn ghost', onclick: () => navigate(listPath) }, icon('hd-back', 18), uiText('返回代码库列表')),
      repo.webhook ? badge(uiText('Webhook 已推送'), 'green')
        : repo.source === 'codearts' ? badge(uiText('CodeArts 只读导入'), 'cyan')
        : (repo.source === 'gitea' || repo.source === 'forgejo') ? badge(uiText('只读导入'), 'cyan')
        : badge(uiText('Webhook 未配置'), 'gray'),
      srcTag(repo.source),
    ],
  }));

  const tabs = h('div', { class: 'tabs', role: 'tablist', 'aria-label': uiText('代码库详情'),
    onkeydown: e => navigateTabStrip(e) });
  const content = h('div', { id: 'repo-tab-content', role: 'tabpanel' });
  // ICON-01（I150/I152/I153/I154）：分支/提交记录/代码图谱/关联需求页签图形
  const TAB_ICON = { branches: 'hd-branch', commits: 'hd-commit', graph: 'hd-graph', linked: 'hd-dependency' };
  tabDefs.forEach(([key, label]) => {
    tabs.append(h('button', { type: 'button', role: 'tab', id: 'repo-tab-' + key, 'aria-controls': 'repo-tab-content', onclick: () => { tab = key; sessionStorage.setItem(tabStoreKey, key); refreshTabs(); } }, TAB_ICON[key] ? icon(TAB_ICON[key], 16) : null, label,
      key === 'branches' ? h('span', { class: 'cnt' }, String(repo.branches.length)) :
      key === 'commits' ? h('span', { class: 'cnt' }, String(repo.commits.length)) : null));
  });

  function refreshTabs() {
    [...tabs.children].forEach((b, i) => {
      const active = tabDefs[i][0] === tab;
      b.classList.toggle('on', active);
      b.setAttribute('aria-selected', String(active));
      b.tabIndex = active ? 0 : -1;
    });
    content.setAttribute('aria-labelledby', 'repo-tab-' + tab);
    content.innerHTML = '';
    if (tab === 'branches') {
      content.append(panel({ class: 'repo-history record-list', flush: true, body: [table({
        cols: [{ label: uiText('分支') }, { label: uiText('最近提交') }, { label: uiText('保护分支'), w: '110px' }],
        rows: repo.branches,
        empty: uiText('暂无分支记录'),
        render: b => [
          h('span', { class: 'cell-main mono' }, b.name || '—'),
          h('span', null, b.commit ? h('span', { class: 'mono' }, b.commit, ' ') : null, b.msg || (b.commit ? '' : '—')),
          b.protect ? h('span', { style: 'display:inline-flex;align-items:center;gap:4px' }, icon('hd-lock', 16), badge(uiText('受保护'), 'cyan')) : badge('—', 'gray'),
        ],
      })] }));
    } else if (tab === 'commits') {
      content.append(panel({ class: 'repo-history record-list', flush: true, body: [table({
        cols: [{ label: uiText('提交'), w: '110px', cls: 'mono' }, { label: uiText('说明') }, { label: uiText('作者'), w: '90px' }, { label: uiText('时间'), w: '120px' }],
        rows: repo.commits,
        empty: uiText('暂无提交记录'),
        render: c => [
          h('span', { class: 'cell-main mono' }, c.hash || '—'),
          h('span', null, c.msg || '—'),
          h('span', null, c.author || '—'),
          h('span', { class: 'num' }, c.time || '—'),
        ],
      })] }));
    } else if (tab === 'graph') {
      // 一个代码库一张图谱：文件依赖、调用关系、类关系（Views.codeGraph，见 views-code-graph.js）
      content.append(panel({
        title: uiText('代码图谱'), sub: uiText('读取本产线的代码索引'), flush: true, class: 'cg-panel',
        body: [Views.codeGraph(repo)],
      }));
    } else {
      content.append(panel({ title: uiText('关联需求'), sub: uiText('按当前产线的分支和提交中提及的编号匹配'),
        body: [repoRequirementsView(repo, projectId)] }));
    }
  }

  wrap.append(tabs, content);
  refreshTabs();
  return wrap;
};
