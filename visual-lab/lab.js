/* ============================================================
   visual-lab 运行器（UI-01 设计 §5.2）
   解析场景参数 → 构建真实壳层（AppSidebar/AppTopbar）→ 渲染真实首页
   （Views.dashboard，消费夹具桩）→ 注入/状态变体 → 就绪信号。
   不写 localStorage；不发起任何网络请求。
   ============================================================ */
(function () {
  const L = window.LAB;
  const html = document.documentElement;
  html.dataset.theme = L.theme;      // 场景参数覆盖本地偏好
  html.dataset.state = L.state;
  html.dataset.inject = L.inject;

  /* ---------- 壳层（与主应用共享 components.js 真实构建器） ---------- */
  const groups = [
    { label: '产线空间', items: [
      { key: 'dashboard', label: '产线总览', icon: 'hd-overview' },
      { key: 'req', label: '需求管理', icon: 'hd-requirements', badge: L.state === 'empty' ? 0 : 4, badgeTitle: '待评审' },
      { key: 'queue', label: '需求队列', icon: 'hd-queue' },
      { key: 'team', label: 'Agent 团队', icon: 'hd-team' },
      { key: 'repos', label: '代码库', icon: 'hd-repository' },
      { key: 'flow', label: '流水线', icon: 'hd-pipeline' },
      { key: 'cloud', label: '云资源', icon: 'hd-cloud' },
    ] },
    { label: '平台管理', items: [
      { key: 'instances', label: '运行实例', icon: 'hd-instance' },
      { key: 'projects', label: '项目管理', icon: 'hd-projects' },
      { key: 'users', label: '用户管理', icon: 'hd-users' },
      { key: 'settings', label: '系统配置', icon: 'hd-preferences' },
    ] },
  ];
  const sidebar = AppSidebar({
    assetBase: '../assets/',
    projects: DB.projects,
    currentId: state.projectId,
    onPick: () => toast('隔离测试页：项目切换不可用'),
    groups,
    activeKey: 'dashboard',
    onNav: () => {},
    onFold: () => document.getElementById('app').classList.toggle('folded'), // 仅本地类，不写偏好
    onBrand: () => {},
    user: { name: L.labUser.displayName, roleHint: '平台管理员' },
    onUser: () => toast('隔离测试页：账号菜单不可用'),
    onEnv: () => {},
  });
  document.getElementById('sidebar').replaceChildren(...sidebar.childNodes);

  const topbar = AppTopbar({
    title: '产线总览',
    themePref: L.theme,
    onTheme: pref => { html.dataset.theme = pref === 'system' ? 'dark' : pref; }, // 隔离页不读 OS/偏好
    onRefresh: () => {},
    onCreate: () => toast('隔离测试页：创建需求不可用'),
    onMenu: () => document.getElementById('app').classList.toggle('menu-open'),
    onSyncClick: () => {},
  });
  document.getElementById('topbar').replaceChildren(...topbar.childNodes);
  const syncText = document.getElementById('sync-text');
  if (syncText) {
    const d = new Date(L.feedItems.length ? L.feedItems[0].occurredAt : Date.UTC(2026, 11, 15, 3, 36, 12));
    const p = n => String(n).padStart(2, '0');
    syncText.textContent = '已更新 ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes()) + ':' + p(d.getUTCSeconds());
  }
  // 环境行（夹具静态值，无探活轮询）
  const envEl = document.getElementById('sb-conn-env');
  const verEl = document.getElementById('sb-conn-ver');
  const dotEl = document.getElementById('sb-conn-dot');
  const txtEl = document.getElementById('sb-conn-text');
  if (envEl) envEl.textContent = '验证测试 · 华北 2';
  if (verEl) verEl.textContent = 'v1.1.0';
  if (dotEl) { dotEl.className = 'dot green'; }
  if (txtEl) txtEl.textContent = '平台连接正常';

  /* ---------- 注入变体：新建需求主按钮 +24px/+12px 偏移并如实标注 ---------- */
  function applyInject() {
    if (L.inject !== 'button-offset') return;
    const btn = document.querySelector('#topbar .top-actions .btn.primary');
    if (btn) btn.style.transform = 'translate(24px,12px)';
  }

  /* ---------- 登录失效遮罩（state=login-expired：1s 后显示） ---------- */
  function setupLoginMask() {
    if (L.state !== 'login-expired') return;
    setTimeout(() => {
      const mask = document.getElementById('lab-login-mask');
      if (!mask) return;
      mask.hidden = false;
      mask.append(h('div', { class: 'lab-login-card' },
        h('b', null, '会话已失效'),
        h('div', { class: 'hint' }, '登录态过期，请重新登录（隔离测试页模拟遮罩）')));
    }, 1000);
  }

  /* ---------- 就绪信号：渲染完成 + fonts.ready + 双 rAF（选择器契约零改动） ---------- */
  function markReady() {
    const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    fontsReady.then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        html.dataset.visualReady = 'true';
        window.__VISUAL_LAB_READY__ = true;
      }));
    });
  }

  /* ---------- 渲染真实首页 ---------- */
  const main = document.getElementById('main');
  Promise.resolve(Views.dashboard()).then(el => {
    main.innerHTML = '';
    main.append(el);
    applyInject();
    setupLoginMask();
    markReady();
  }).catch(err => {
    main.innerHTML = '';
    main.append(ErrorState({ title: '隔离页渲染失败', detail: err && err.message }));
    setupLoginMask();
    markReady();
  });
})();