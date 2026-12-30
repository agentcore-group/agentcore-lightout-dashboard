/* ============================================================
   视图：个人设置（REQ-2026-1593）
   侧栏用户菜单「个人设置」落点：只读展示用户名/角色，可编辑显示名/邮箱/密码。
   数据源 GET /api/auth/me；保存复用 PUT /api/users/:id isSelf 分支（零新增端点）。
   契约：docs/design/2026-12-18-req-2026-1593-profile-page.md
   依赖：api.js（API）、ui.js（h/icon/toast/pageHead/panel/field/input/badge/emptyState）、
         auth.js（Auth.applyUser/currentUser）、views-users.js（USER_ROLES）、
         app.js（buildSidebar/render，运行时调用）
   ============================================================ */

Views.profile = async function () {
  /* 加载：先拉最新本人数据并同步全局用户态（applyUser 为既有公开函数，
     不触碰 restore/login/logout 流程本体）；失败回落本地缓存并页首警告，不阻断页面 */
  let me = null;
  let loadWarning = null;
  try {
    const { user } = await API.me();
    Auth.applyUser(user);
    me = Auth.currentUser();
  } catch (e) {
    me = Auth.currentUser();
    if (me) loadWarning = e.message;
  }
  // 缓存也为空（理论不可达：未登录时 boot 守卫已拦）
  if (!me) return emptyState(uiText('请先登录'));

  /* 只读项：用户名 disabled input（与用户管理编辑态同范式）；角色徽标与用户管理页同口径。
     本页对任何角色（含管理员）都不渲染 role/status 编辑控件，payload 恒不含 role/status */
  const usernameIn = input({ value: me.username, disabled: true });
  const roleMeta = USER_ROLES[me.role];
  const nameIn = input({ value: me.displayName || '', placeholder: uiText('如：陈曦') });
  nameIn.maxLength = 64;
  const emailIn = input({ value: me.email || '', placeholder: uiText('如：chenxi@lightout.tech') });
  emailIn.maxLength = 128;
  const passIn = input({ type: 'password', placeholder: uiText('留空则保持原密码') });
  passIn.setAttribute('autocomplete', 'new-password');
  const confirmIn = input({ type: 'password', placeholder: uiText('再次输入新密码') });
  confirmIn.setAttribute('autocomplete', 'new-password');

  const saveBtn = h('button', { class: 'btn primary', onclick: () => save() }, icon('hd-save', 16), uiText('保存'));

  /* 保存（单按钮单请求）：前端校验先行，失败 red toast 不发请求；
     成功按契约固定序列 applyUser → buildSidebar → render → toast（页头/用户菜单即时刷新）；
     改密成功不强制退出、不清会话（后端现状，设计 R2） */
  function save() {
    const displayName = nameIn.value.trim();
    const email = emailIn.value.trim();
    const pass = passIn.value;
    if (displayName.length > 64) { toast(uiText('显示名不能超过 64 个字符'), 'red'); nameIn.focus(); return; }
    if (email.length > 128) { toast(uiText('邮箱不能超过 128 个字符'), 'red'); emailIn.focus(); return; }
    if (pass) {
      if (pass.length < 6) { toast(uiText('密码至少 6 位'), 'red'); passIn.focus(); return; }
      if (pass !== confirmIn.value) { toast(uiText('两次输入的密码不一致'), 'red'); confirmIn.focus(); return; }
    }
    const payload = { displayName, email };
    if (pass) payload.password = pass; // 空串 = 不修改密码（后端同口径）
    saveBtn.disabled = true;
    API.updateUser(me.id, payload).then(({ user }) => {
      Auth.applyUser(user);        // ① 同步 state.currentUser + localStorage hd-user
      buildSidebar();              // ② 重建侧栏：用户 chip 姓名即时刷新
      render();                    // ③ 重渲染本页：重新拉 me，输入框落最新值
      toast(uiText('个人资料已保存'));      // ④ 成功提示
    }).catch(e => {
      saveBtn.disabled = false;    // 失败：输入值逐字保留可重试（后端中文 detail 透传）
      toast(uiText("保存失败：{0}", e.message), 'red');
    });
  }

  const wrap = h('div', null);
  if (loadWarning) wrap.append(h('div', { class: 'hint', style: 'margin-bottom:12px' },
    uiText("⚠ 最新资料加载失败（{0}），当前展示本地缓存数据。", loadWarning)));
  wrap.append(panel({
    class: 'profile-info', title: uiText('账户信息'),
    body: [
      h('div', { class: 'f-row' },
        field({ label: uiText('用户名'), control: usernameIn, hint: uiText('只读，如需变更请联系管理员') }),
        field({ label: uiText('角色'), control: badge(roleMeta.label, roleMeta.tone), hint: uiText('只读，由管理员在「用户管理」调整') })),
      h('div', { class: 'f-row' },
        field({ label: uiText('显示名'), control: nameIn, hint: uiText('不超过 64 个字符') }),
        field({ label: uiText('邮箱'), control: emailIn, hint: uiText('不超过 128 个字符') })),
      field({ label: uiText('新密码'), control: passIn, hint: uiText('留空则保持原密码；修改时至少 6 位') }),
      field({ label: uiText('确认新密码'), control: confirmIn }),
      h('div', { style: 'display:flex;justify-content:flex-end;margin-top:16px' }, saveBtn),
    ],
  }));
  return wrap;
};
