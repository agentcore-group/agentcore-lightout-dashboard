/* ============================================================
   登录：会话管理与全屏登录界面
   依赖 api.js（API）、data.js（DB/state）、ui.js（h/icon/toast）
   ============================================================ */

const Auth = (function () {
  const USER_KEY = 'hd-user';

  function persistUser(user) { localStorage.setItem(USER_KEY, JSON.stringify(user)); }
  function clearPersist() { localStorage.removeItem(USER_KEY); API.setToken(null); }

  /** 去除敏感字段后的公开用户对象 */
  function publicUser(u) {
    if (!u) return null;
    return {
      id: u.id, username: u.username, displayName: u.displayName || '',
      email: u.email || '', role: u.role || 'member', status: u.status || 'active',
      createdAt: u.createdAt, updatedAt: u.updatedAt,
    };
  }

  function currentUser() { return state.currentUser || null; }
  function isAdmin() { const u = currentUser(); return !!u && u.role === 'admin'; }

  function applyUser(user) {
    state.currentUser = publicUser(user);
    persistUser(state.currentUser);
  }

  /** 启动时恢复会话：按令牌校验，返回是否已登录 */
  async function restore() {
    if (!API.getToken()) return false;
    try {
      const { user } = await API.me();
      applyUser(user);
      return true;
    } catch (e) {
      // 仅当会话失效（401）才清令牌；网络/服务异常保留令牌待下次恢复
      if (e.status === 401) clearPersist();
      state.currentUser = null;
      return false;
    }
  }

  async function logout() {
    if (API.getToken()) { try { await API.logout(); } catch { /* 忽略 */ } }
    teardownSession();
  }

  /* ---------- REQ-2026-1723 阶段一：会话终止统一清理（登出与 401 单点复用） ----------
     登出/会话失效 → 停全部轮询（含全局健康探活）+ 清全部只读快照缓存（会话代次递增，
     迟到响应不再落地）+ 清持久化 + 清内存用户。幂等：并发 401 只生效一次。
     导航由调用方处理（登出走既有导航；401 走 onUnauthorizedGlobal 回登录屏）。 */
  let sessionTearingDown = false;
  function teardownSession() {
    if (sessionTearingDown) return;
    sessionTearingDown = true;
    try {
      if (typeof PollHub !== 'undefined') PollHub.stopAll();          // 登出/401 后非必要请求 0 次
      // REQ-2026-1779（AC6）：判序守卫全作废——登出/401 后任何在途响应（含首查）不得回写；
      // 详情页在途请求随会话拆除主动取消（typeof 守卫 1708 A1 范式，与停轮询同源）
      if (typeof ReqSeq !== 'undefined') ReqSeq.stopAll();
      if (typeof reqDetailAbort !== 'undefined' && reqDetailAbort) { try { reqDetailAbort.abort(); } catch (e) { /* 幂等 */ } }
      if (typeof SnapshotHub !== 'undefined') SnapshotHub.clearAll(); // 快照缓存全清（不同用户不串）
      // REQ-2026-1743 P0：hop 复用槽随会话拆除清空（槽无用户维度；typeof 守卫 1708 A1 范式）
      if (typeof clearReqDetailStash === 'function') clearReqDetailStash();
    } finally {
      clearPersist();
      state.currentUser = null;
      sessionTearingDown = false;
    }
  }

  /** REQ-2026-1723 阶段一：api.js 401 单点回调——会话失效即停轮询/清缓存/清会话并回登录屏 */
  function onUnauthorizedGlobal() {
    if (!API.getToken() && !state.currentUser) return; // 未登录态（登录屏上的 401）不重复处理
    teardownSession();
    const main = document.getElementById('main');
    if (main) main.replaceChildren();                  // 清空工作区视图
    renderAuthScreen(startAppRef);
  }
  // startApp 引用注入（app.js 加载晚于 auth.js；运行时回填，避免加载序耦合）
  let startAppRef = () => {};
  function bindStartApp(fn) { startAppRef = typeof fn === 'function' ? fn : startAppRef; }
  // 模块加载即注册（幂等；api.js 已先于本文件加载）
  if (typeof API !== 'undefined' && API.setOnUnauthorized) API.setOnUnauthorized(onUnauthorizedGlobal);

  /* ---------- 登录界面（注册已取消：账号统一由管理员创建） ---------- */
  function renderAuthScreen(onSuccess) {
    const root = document.getElementById('auth-root');
    root.innerHTML = '';

    const overlay = h('div', { class: 'auth-overlay' });
    const card = h('div', { class: 'auth-card' });
    const form = h('div');

    const usernameIn = h('input', { class: 'ti auth-ti', type: 'text', 'aria-label': uiText('用户名'), placeholder: uiText('用户名'), autocomplete: 'username' });
    const passIn = h('input', { class: 'ti auth-ti', type: 'password', 'aria-label': uiText('密码'), placeholder: uiText('密码'), autocomplete: 'current-password' });
    // 密码明文/密文切换（红框小眼睛）
    let pwdShown = false;
    const pwdEye = h('button', {
      type: 'button', class: 'pwd-eye', title: uiText('显示/隐藏密码'), 'aria-label': uiText('显示密码'),
      onmousedown: e => e.preventDefault(),
      onclick: () => {
        pwdShown = !pwdShown;
        passIn.type = pwdShown ? 'text' : 'password';
        pwdEye.replaceChildren(icon(pwdShown ? 'eyeOff' : 'eye', 15));
        pwdEye.setAttribute('aria-label', pwdShown ? uiText('隐藏密码') : uiText('显示密码'));
      },
    }, icon('eye', 15));
    const passWrap = h('div', { class: 'pwd-wrap' }, passIn, pwdEye);

    const submitBtn = h('button', { class: 'btn primary auth-submit', type: 'button', onclick: () => submit() }, uiText('登录'));

    function submit() {
      if (submitBtn.disabled) return;
      const username = usernameIn.value.trim();
      const password = passIn.value;
      if (!username) { toast(uiText('请输入用户名'), 'red'); usernameIn.focus(); return; }
      if (!password) { toast(uiText('请输入密码'), 'red'); passIn.focus(); return; }
      doLogin(username, password, submitBtn);
    }

    function busy(btn, label) {
      btn.disabled = true;
      btn.innerHTML = '';
      btn.append(spinner(), label);
    }

    function doLogin(username, password, btn) {
      busy(btn, uiText('登录中…'));
      const done = () => { root.innerHTML = ''; onSuccess(); };
      API.login(username, password)
        .then(({ user, token }) => { API.setToken(token); applyUser(user); done(); })
        .catch(e => { toast(e.message, 'red'); btn.disabled = false; btn.innerHTML = uiText('登录'); });
    }

    form.append(h('div', { class: 'auth-fields' }, usernameIn, passWrap), submitBtn);

    // 回车提交
    [usernameIn, passIn].forEach(i => {
      i.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.repeat) submit();
      });
    });

    card.append(
      h('div', { class: 'auth-brand' },
        h('span', { class: 'lamp', 'aria-hidden': 'true' }),
        h('h1', null, uiText('黑灯产线'))),
      form,
    );
    card.append(languageSwitch(true));
    overlay.append(card);
    root.append(overlay);

    // 挂载后立即聚焦，避免延迟回调把已移到密码框的光标抢回用户名框。
    usernameIn.focus();
  }

  return { currentUser, isAdmin, restore, applyUser, logout, renderAuthScreen, bindStartApp, teardownSession };
})();
