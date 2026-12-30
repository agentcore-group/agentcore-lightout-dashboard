/* ============================================================
   视图：用户管理（查看 / 新建 / 编辑个人资料与密码 / 删除）
   ============================================================ */

const USER_ROLES = { admin: { label: uiText('管理员'), tone: 'purple' }, member: { label: uiText('成员'), tone: 'gray' } };
const USER_STATUSES = { active: { label: uiText('正常'), tone: 'green' }, disabled: { label: uiText('禁用'), tone: 'gray' } };

Views.users = async function () {
  const me = Auth.currentUser();
  const isAdmin = me && me.role === 'admin';
  let users = [];
  let bffError = null;
  const projectCounts = new Map(); // userId -> 被授权项目数量（旧字段 projectIds 计数，契约保留）
  const projectRolesMap = new Map(); // userId -> [{projectId, projectRole}]（REQ-2026-1489 角色徽标数据源）
  const projectNames = new Map(); // projectId -> 项目名（徽标展示用）
  try {
    const { users: list } = await API.listUsers();
    users = list || [];
    DB.users = users;
    if (isAdmin) {
      // memberships.projects 为 additive 新字段；项目名失败不阻断列表（徽标回落「项目 N」）
      const [memRes, projRes] = await Promise.all([
        API.listProjectMembers(),
        API.listProjects().catch(() => ({ projects: [] })),
      ]);
      (projRes.projects || []).forEach(p => projectNames.set(p.id, p.name));
      (memRes.memberships || []).forEach(m => {
        projectCounts.set(m.userId, (m.projectIds || []).length);
        // 旧后端无 projects 字段时回落 projectIds 一律 developer（与后端兼容口径一致）
        const entries = Array.isArray(m.projects)
          ? m.projects
          : (m.projectIds || []).map(id => ({ projectId: id, projectRole: 'developer' }));
        projectRolesMap.set(m.userId, entries.map(x => ({
          projectId: Number(x.projectId),
          // REQ-2026-1727 三值归一化（与后端 normalizeProjectRole 同构）：viewer/line_admin 存续，未知回落 developer
          projectRole: x.projectRole === 'viewer' ? 'viewer' : x.projectRole === 'line_admin' ? 'line_admin' : 'developer',
        })));
      });
    }
  } catch (e) { bffError = e.message; }

  /* 「授权项目」列单元格（REQ-2026-1489 设计 §5.2）：计数保留（旧字段口径），
     悬停/键盘聚焦展开各项目角色徽标（数据源 memberships.projects）；零授权纯数字。
     展开徽标复用 badge()，零新增 CSS；tabindex 保证键盘可达（焦点态由全局 :focus-visible 提供）。 */
  function authorizedProjectsCell(userId) {
    const count = projectCounts.get(userId) || 0;
    const entries = projectRolesMap.get(userId) || [];
    if (!count || !entries.length) {
      return h('span', { class: 'num', style: 'color:var(--ink3)' }, String(count));
    }
    const badgeBox = h('span', { style: 'display:none;flex-wrap:wrap;gap:4px;margin-top:4px;max-width:200px' },
      entries.map(x => {
        const meta = PROJECT_ROLES[x.projectRole] || PROJECT_ROLES.developer;
        const name = projectNames.get(x.projectId) || (uiText("产线 {0}", x.projectId));
        return badge(name + ' · ' + meta.label, meta.tone);
      }));
    const cell = h('span', { tabindex: '0', style: 'display:inline-block',
      title: uiText('悬停或聚焦查看各产线角色'), 'aria-label': uiText("已授权 {0} 条产线，聚焦查看各产线角色", count) },
      h('span', { class: 'num', style: 'color:var(--ink3)' }, String(count)), badgeBox);
    const show = () => { badgeBox.style.display = 'flex'; };
    const hide = () => { badgeBox.style.display = 'none'; };
    cell.addEventListener('mouseenter', show);
    cell.addEventListener('mouseleave', hide);
    cell.addEventListener('focus', show);
    cell.addEventListener('blur', hide);
    return cell;
  }

  /* 角色列数据源（REQ-2026-1504 设计 §4.1）：单一事实源 = GET /api/users additive 字段 u.projects，
     管理员与非管理员两视角同数据同渲染。回滚窗口（旧后端无 projects 字段）：
     admin 视角落回既有 memberships 数据源；非 admin 返回 null，走旧平台徽标降级。 */
  function roleEntriesOf(u) {
    if (Array.isArray(u.projects)) {
      return u.projects.map(x => ({
        projectId: Number(x.projectId),
        // REQ-2026-1727 三值归一化：viewer/line_admin 存续，未知回落 developer
        projectRole: x.projectRole === 'viewer' ? 'viewer' : x.projectRole === 'line_admin' ? 'line_admin' : 'developer',
      }));
    }
    return isAdmin ? (projectRolesMap.get(u.id) || []) : null;
  }

  /* 明细盒项目名：admin 用本视图已加载的 projectNames；非 admin 用启动时已加载的 DB.projects
     （仅含本人可见项目），取不到回落「项目 N」（与 authorizedProjectsCell 既有口径一致，不新增 API 调用） */
  function projectNameOf(pid) {
    return projectNames.get(pid)
      || ((DB.projects || []).find(p => p.id === pid) || {}).name
      || (uiText("产线 {0}", pid));
  }

  /* 角色列单元格（REQ-2026-1504 设计 §4.2）：admin=紫「管理员」（不消费 projects）；
     非 admin 按项目授权角色去重徽标（REQ-2026-1727 扩三档：line_admin 粉「产线管理员」/
     developer 蓝「开发者」/ viewer 灰「浏览者」，权限降序固定序并列）；
     零授权=灰「未授权」；回滚窗口非 admin 回落旧平台徽标。
     entries 非空一律提供悬停/键盘聚焦各项目明细（复用 authorizedProjectsCell 交互范式，零新增 CSS）。 */
  function roleCell(u) {
    if (u.role === 'admin') return badge(USER_ROLES.admin.label, USER_ROLES.admin.tone);
    const entries = roleEntriesOf(u);
    if (entries === null) return badge(USER_ROLES[u.role].label, USER_ROLES[u.role].tone);
    if (!entries.length) {
      return h('span', { title: uiText('该账号未被授权任何产线') }, badge(uiText('未授权'), 'gray'));
    }
    // 去重 + 固定序（REQ-2026-1727 权限降序）：line_admin 在前、developer 次之、viewer 在后，不随授权项目顺序漂移
    const roles = ['line_admin', 'developer', 'viewer'].filter(r => entries.some(e => e.projectRole === r));
    const detailBox = h('span', { style: 'display:none;flex-wrap:wrap;gap:4px;margin-top:4px;max-width:200px;flex-basis:100%' },
      entries.map(x => {
        const meta = PROJECT_ROLES[x.projectRole] || PROJECT_ROLES.developer;
        return badge(projectNameOf(x.projectId) + ' · ' + meta.label, meta.tone);
      }));
    const cell = h('span', { tabindex: '0', style: 'display:inline-flex;flex-wrap:wrap;gap:4px',
      title: uiText('悬停或聚焦查看各产线角色'),
      'aria-label': uiText("角色：{0}，已授权 {1} 条产线，聚焦查看各产线角色", roles.map(r => PROJECT_ROLES[r].label).join(HDLocale.listSeparator), entries.length) },
      roles.map(r => badge(PROJECT_ROLES[r].label, PROJECT_ROLES[r].tone)), detailBox);
    const show = () => { detailBox.style.display = 'flex'; };
    const hide = () => { detailBox.style.display = 'none'; };
    cell.addEventListener('mouseenter', show);
    cell.addEventListener('mouseleave', hide);
    cell.addEventListener('focus', show);
    cell.addEventListener('blur', hide);
    return cell;
  }

  const wrap = h('div', null);
  if (bffError) wrap.append(h('div', { class: 'hint', style: 'margin-bottom:12px' },
    uiText("⚠ 用户数据加载失败（{0}）。", bffError)));
  const cols = [
    // 角色列 90px→150px：容纳「开发者」「浏览者」双徽标并列（REQ-2026-1504 设计 §4.2，明细盒向下展开不占列宽）
    { label: uiText('用户') }, { label: uiText('邮箱') }, { label: uiText('角色'), w: '150px' },
    { label: uiText('状态'), w: '80px' },
  ];
  if (isAdmin) cols.push({ label: uiText('产线'), w: '90px' });
  cols.push({ label: uiText('创建时间'), w: '110px' }, { label: '', w: isAdmin ? '220px' : '150px' });

  wrap.append(panel({
    class: 'user-list record-list', title: uiText('账号列表'), sub: uiText("共 {0} 个账号", users.length),
    actions: isAdmin ? [h('button', { class: 'btn primary', onclick: () => openUserForm(null) }, icon('hd-new-task', 16), uiText('新建用户'))] : [],
    flush: true,
    body: [table({
      cols,
      rows: users,
      render: u => {
        const self = me && me.id === u.id;
        const canEdit = isAdmin || self;
        const ops = [];
        if (canEdit) ops.push(h('button', { class: 'btn sm', onclick: () => openUserForm(u) }, icon('hd-edit', 16), uiText('编辑')));
        if (isAdmin && !self) {
          ops.push(h('button', { class: 'btn sm', onclick: () => openManageProjects(u) }, icon('hd-access', 16), uiText('产线权限')));
          ops.push(h('button', { class: 'btn sm ghost', onclick: () => removeUser(u) }, icon('hd-trash', 16), uiText('删除')));
        }
        const row = [
          h('div', null,
            h('div', { class: 'cell-main', style: 'display:flex;align-items:center;gap:9px' },
              h('span', { class: 'avatar sm', style: 'width:26px;height:26px;font-size:12px' }, avatarText(u)),
              h('span', null, u.displayName || u.username),
              self ? h('span', { style: 'margin-left:2px' }, badge(uiText('当前'), 'cyan')) : null),
            h('div', { class: 'cell-sub' }, '@' + u.username)),
          h('span', { style: 'font-size:12.5px' }, u.email || '—'),
          roleCell(u),
          u.status === 'disabled'
            ? h('span', { style: 'display:inline-flex;align-items:center;gap:4px' }, icon('hd-blocked', 16), badge(USER_STATUSES[u.status].label, USER_STATUSES[u.status].tone))
            : badge(USER_STATUSES[u.status].label, USER_STATUSES[u.status].tone),
        ];
        if (isAdmin) row.push(u.role === 'admin'
          ? h('span', { class: 'num', style: 'color:var(--ink3)' }, uiText('全部'))
          : authorizedProjectsCell(u.id));
        row.push(
          h('span', { class: 'num', style: 'color:var(--ink3)' }, String(u.createdAt || '').slice(0, 10)),
          h('span', { class: 'account-actions' }, ops),
        );
        return row;
      },
    })],
  }));

  // 底部说明：无管理权限时仅能维护本人资料
  if (!isAdmin) wrap.append(h('p', { class: 'hint', style: 'margin-top:12px' },
    uiText('你当前为普通账号，仅可编辑自己的资料与密码。如需管理其它账号，请联系管理员。')));

  return wrap;
};

function avatarText(u) {
  return (u.displayName || u.username || '?').charAt(0).toUpperCase();
}

/* ---------- 新建 / 编辑用户 ---------- */
function openUserForm(u) {
  const isEdit = !!u;
  const me = Auth.currentUser();
  const isAdmin = me && me.role === 'admin';
  const self = isEdit && u.id === me.id;

  const usernameIn = input({ value: isEdit ? u.username : '', placeholder: uiText('如：zhangsan'), disabled: isEdit || null });
  const nameIn = input({ value: isEdit ? (u.displayName || '') : '', placeholder: uiText('如：陈曦') });
  const emailIn = input({ value: isEdit ? (u.email || '') : '', placeholder: uiText('如：chenxi@lightout.tech') });
  // 下拉 value 仍为 member/admin（平台角色保存契约不变，REQ-2026-1504 设计 §4.4）；仅文案不再以「成员」作角色名
  const roleSel = select({ options: [{ value: 'member', label: uiText('普通账号') }, { value: 'admin', label: uiText('管理员') }], value: u ? u.role : 'member' });
  const statusSel = select({ options: [{ value: 'active', label: uiText('正常') }, { value: 'disabled', label: uiText('禁用') }], value: u ? u.status : 'active' });
  const passIn = input({ type: 'password', placeholder: isEdit ? uiText('留空则不修改密码') : uiText('至少 6 位'), value: '' });
  const confirmIn = input({ type: 'password', placeholder: uiText('再次输入新密码') });

  const roleField = field({ label: uiText('角色'), control: roleSel, hint: uiText('管理员可管理全部账号。普通账号的角色在「产线权限」中设置。') });
  const statusField = field({ label: uiText('状态'), control: statusSel });
  const body = [];
  body.push(h('div', { class: 'f-row' },
    field({ label: uiText('用户名'), required: !isEdit, control: usernameIn }),
    field({ label: uiText('姓名 / 昵称'), control: nameIn })));
  body.push(field({ label: uiText('邮箱'), control: emailIn }));
  if (isAdmin) body.push(h('div', { class: 'f-row' }, roleField, statusField));
  const passField = field({ label: isEdit ? uiText('重置密码') : uiText('密码'), required: !isEdit, control: passIn,
    hint: isEdit ? uiText('修改本人密码或为他人重置密码；留空则保持原密码') : uiText('登录密码，至少 6 位') });
  body.push(passField);
  body.push(field({ label: uiText('确认新密码'), required: !isEdit, control: confirmIn }));

  const dlg = modal({
    title: isEdit ? uiText("编辑用户 · @{0}", u.username) : uiText('新建用户'), width: 500,
    body,
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const pass = passIn.value;
        const confirm = confirmIn.value;
        if (!isEdit) {
          const uname = usernameIn.value.trim();
          if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(uname)) { toast(uiText('用户名需 3-32 个字符，仅含字母/数字/下划线/点/连字符'), 'red'); return; }
          if (!pass || pass.length < 6) { toast(uiText('密码至少 6 位'), 'red'); return; }
          if (pass !== confirm) { toast(uiText('两次输入的密码不一致'), 'red'); return; }
        } else if (pass) {
          if (pass.length < 6) { toast(uiText('密码至少 6 位'), 'red'); return; }
          if (pass !== confirm) { toast(uiText('两次输入的密码不一致'), 'red'); return; }
        }

        const payload = { displayName: nameIn.value.trim(), email: emailIn.value.trim() };
        if (pass) payload.password = pass;
        if (isAdmin) { payload.role = roleSel.value; payload.status = statusSel.value; }
        const finish = () => { dlg.close(); render(); toast(isEdit ? uiText('用户已更新') : uiText('用户已创建')); };

        const call = isEdit
          ? API.updateUser(u.id, payload)
          : API.createUser({ username: usernameIn.value.trim(), password: pass, ...payload });
        call.then(() => API.listUsers())
          .then(({ users }) => { DB.users = users; finish(); })
          .catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, isEdit ? uiText('保存') : uiText('创建')),
    ],
  });
  setTimeout(() => nameIn.focus(), 50);
}

/* ---------- 产线权限（管理员：勾选授权 + 产线角色选择，REQ-2026-1489 设计 §5.2；
   REQ-2026-1727 扩三档：产线管理员/开发者/浏览者） ----------
   每项目一行：勾选框 + 项目名 + 角色下拉（产线管理员/开发者/浏览者，权限降序）+ 角色徽标；
   勾选即授权（新勾选默认开发者——最小权限默认，不默认放管理档），取消勾选即收回；角色下拉仅勾选态可用。
   保存走新契约 { projects:[{projectId, projectRole}] }（全量重置，仅管理员）。 */
function openManageProjects(u) {
  let allProjects = [];
  const current = new Map(); // projectId → projectRole（line_admin | developer | viewer）

  const listBox = h('div', { class: 'pick-list', style: 'max-height:300px;overflow:auto' });
  const renderList = () => {
    listBox.innerHTML = '';
    if (!allProjects.length) {
      listBox.append(h('div', { class: 'hint' }, uiText('当前没有可授权的产线，请先在「产线管理」中创建产线。')));
      return;
    }
    allProjects.forEach(p => {
      const cb = h('input', { type: 'checkbox', 'aria-label': uiText("授权产线 {0}", (p.name || p.id)) });
      cb.checked = current.has(p.id);
      const badgeHost = h('span', { style: 'flex:none;display:inline-flex' });
      const paintBadge = () => {
        badgeHost.innerHTML = '';
        if (current.has(p.id)) {
          const meta = PROJECT_ROLES[current.get(p.id)] || PROJECT_ROLES.developer;
          badgeHost.append(badge(meta.label, meta.tone));
        }
      };
      const roleSel = select({
        // REQ-2026-1727：三选项按权限降序；line_admin 与后端 zod enum 值域一致
        options: [{ value: 'line_admin', label: uiText('产线管理员') }, { value: 'developer', label: uiText('开发者') }, { value: 'viewer', label: uiText('浏览者') }],
        value: current.get(p.id) || 'developer',
        disabled: !cb.checked,
        // 三值归一化（与后端 normalizeProjectRole 同构）：viewer/line_admin 存续，未知回落 developer
        onChange: v => { current.set(p.id, v === 'viewer' ? 'viewer' : v === 'line_admin' ? 'line_admin' : 'developer'); paintBadge(); },
      });
      roleSel.style.width = '120px'; // REQ-2026-1727：104→120px，容纳五字 label「产线管理员」
      roleSel.style.flex = 'none';
      roleSel.setAttribute('aria-label', uiText("{0} 的产线角色", (p.name || p.id)));
      cb.addEventListener('change', () => {
        if (cb.checked) { if (!current.has(p.id)) current.set(p.id, 'developer'); }
        else current.delete(p.id);
        roleSel.disabled = !cb.checked;
        paintBadge();
      });
      paintBadge();
      // 行容器用 div：label 仅包裹勾选框+项目名，避免点击角色下拉误触勾选
      listBox.append(h('div', { class: 'pick-item' },
        h('label', { style: 'display:flex;align-items:center;gap:8px;flex:1;min-width:0;cursor:pointer' },
          cb, h('span', { style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, p.name || p.id)),
        roleSel, badgeHost));
    });
  };

  const dlg = modal({
    title: uiText("产线权限 · @{0}", u.username), width: 520,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:10px' },
        uiText("为「{0}」勾选产线并分配角色。产线管理员可配置 Agent 团队、代码库、流水线和云资源。开发者可提需求、下发任务和管理队列。浏览者只能查看。取消勾选会收回该产线的访问权限。", (u.displayName || u.username))),
      listBox,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const projects = [...current.entries()]
          .map(([projectId, projectRole]) => ({ projectId, projectRole }))
          .sort((a, b) => a.projectId - b.projectId);
        const finish = () => { dlg.close(); render(); toast(uiText('产线授权已更新')); };
        API.setUserProjects(u.id, { projects }).then(finish).catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, uiText('保存')),
    ],
  });

  Promise.all([API.listProjects(), API.getUserProjects(u.id)])
    .then(([{ projects }, res]) => {
      allProjects = projects || [];
      // projects 为 additive 新字段；旧后端无该字段时回落 projectIds 一律 developer（兼容口径）
      const entries = Array.isArray(res.projects)
        ? res.projects
        : (res.projectIds || []).map(id => ({ projectId: id, projectRole: 'developer' }));
      // REQ-2026-1727 三值归一化：既有 line_admin 授权回显不降档；未知回落 developer
      entries.forEach(x => current.set(Number(x.projectId), x.projectRole === 'viewer' ? 'viewer' : x.projectRole === 'line_admin' ? 'line_admin' : 'developer'));
      renderList();
    })
    .catch(e => { listBox.innerHTML = ''; listBox.append(h('div', { class: 'hint' }, uiText("加载失败：{0}", e.message))); });
}

function removeUser(u) {
  confirmDlg({
    title: uiText('删除用户'), danger: true, okText: uiText('确认删除'),
    text: uiText("将删除账号「{0}（@{1}）」，该账号将无法再登录。此操作不可撤销。", (u.displayName || u.username), u.username),
    onOk: () => {
      const finish = () => { render(); toast(uiText('用户已删除')); };
      API.deleteUser(u.id)
        .then(() => API.listUsers())
        .then(({ users }) => { DB.users = users; finish(); })
        .catch(e => toast(uiText("删除失败：{0}", e.message), 'red'));
    },
  });
}
