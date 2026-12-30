/* ============================================================
   visual-lab 确定性数据夹具（UI-01 设计 §5.2）
   mulberry32(seed) 生成与基准图同构的首页数据；注入 window.API 只读桩
   （桩返回夹具 Promise，零 fetch/XHR）；日期由种子推导，不读真实时钟。
   本文件仅在 /visual-lab/ 隔离页加载，主应用永不引用（主应用恒走真实 BFF）。
   ============================================================ */
(function () {
  const params = new URLSearchParams(location.search);
  const seed = Number(params.get('seed') || 42) >>> 0;
  const state = ['default', 'empty', 'error', 'slow', 'login-expired'].includes(params.get('state')) ? params.get('state') : 'default';
  const theme = params.get('theme') === 'light' ? 'light' : 'dark'; // 场景参数覆盖本地偏好（不读 hd-theme）
  const inject = params.get('inject') === 'button-offset' ? 'button-offset' : 'none';

  /* mulberry32：同 seed 逐像素可复现 */
  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  const rnd = mulberry32(seed || 42);
  const pick = arr => arr[Math.floor(rnd() * arr.length)];

  /* 周锚点由种子推导（UTC 周一）：基准 2026-12-14 为周一，按 seed 平移 0~3 周 */
  const baseMonday = Date.UTC(2026, 11, 14);
  const lastMonday = baseMonday - (seed % 4) * 7 * 86400000;
  const weekStarts = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(lastMonday - i * 7 * 86400000);
    weekStarts.push(d.toISOString().slice(0, 10));
  }
  /* 动态时刻锚点（UTC）：种子推导当日 02:26~02:56 区间 */
  const feedAnchor = lastMonday + 86400000 + (2 * 3600 + 26 * 60) * 1000;

  const project = { id: 2, name: '黑灯dashboard', code: 'HD', owner: '陈默', status: 'active', sources: {} };

  /* 六成员（与基准图同构）：岗位/字形/色调走 data.js 稳定映射 */
  const memberDefs = [
    { agentId: 'a-1', name: 'Team Leader', role: '领队', teamRole: 'LEADER', stage: 'sent', reqIdx: 3 },
    { agentId: 'a-2', name: 'Product Manager', role: '产品', teamRole: 'MEMBER', stage: null, reqIdx: null },
    { agentId: 'a-3', name: 'UI Designer', role: '设计', teamRole: 'MEMBER', stage: 'designing', reqIdx: 4 },
    { agentId: 'a-4', name: 'Frontend', role: '前端', teamRole: 'MEMBER', stage: 'dev', reqIdx: 0 },
    { agentId: 'a-5', name: 'Backend', role: '后端', teamRole: 'MEMBER', stage: 'deploy', reqIdx: 2 },
    { agentId: 'a-6', name: 'QA Engineer', role: 'QA', teamRole: 'MEMBER', stage: 'test', reqIdx: 1 },
  ];
  const reqTitles = [
    '支持在复盘报告中对比两次执行结果',
    '新增流水线失败时的重试入口',
    '更新项目数据源的授权提示',
    '支持批量导入云资源',
    '重构 Agent 团队成员卡片',
  ];
  const reqStatuses = ['dev', 'test', 'deploy', 'sent', 'designing'];
  const requirements = [];
  for (let i = 0; i < 5; i++) {
    requirements.push({
      id: 1519 - i, code: 'REQ-2026-' + (1519 - i), title: reqTitles[i], status: reqStatuses[i],
      projectId: 2, priority: 'P2', owner: '陈默', source: 'local',
    });
  }
  for (let i = 0; i < 4; i++) {
    requirements.push({
      id: 1514 - i, code: 'REQ-2026-' + (1514 - i), title: '待评审需求 ' + (i + 1) + ' · ' + pick(['优化队列依赖分析', '补充云资源导入校验', '完善成员岗位打标', '增强复盘报告对比']),
      status: 'review', projectId: 2, priority: 'P2', owner: '陈默', source: 'local',
    });
  }

  const members = memberDefs.map(m => ({
    agentId: m.agentId, name: m.name, role: m.role, roleSource: 'auto',
    online: true, status: 'running', rawStatus: 'RUNNING',
    currentTask: m.stage ? {
      kind: m.teamRole === 'LEADER' ? 'team' : 'solo',
      taskId: 'tt-' + m.agentId, requirementId: requirements[m.reqIdx].id,
      requirementCode: requirements[m.reqIdx].code, title: requirements[m.reqIdx].title, stage: m.stage,
    } : null,
  }));
  const team = {
    teamId: 't-demo', teamName: 'AgentCore 研发团队', projectId: 2,
    onlineCount: 6, totalCount: 6, errorCount: 0, stale: false, members,
  };

  const deliveryCounts = [2, 4, 3, 5, 4, 6, 8, 5, 7, 9, 12, 8];
  const commitCounts = [6, 9, 7, 11, 8, 14, 12, 10, 16, 18, 22, 24];
  const charts = {
    ok: true, weeks: 12, weekStarts, generatedAt: new Date(feedAnchor + 3600000).toISOString(),
    delivery: {
      buckets: weekStarts.map((w, i) => ({ weekStart: w, count: deliveryCounts[i] })),
      total: deliveryCounts.reduce((a, b) => a + b, 0), thisWeek: 8, deliveredAllTime: 73,
    },
    taskCompletion: { success: 71, failed: 2, cancelled: 0, running: 3, total: 76, successRate: 0.973 },
    commits: {
      buckets: weekStarts.map((w, i) => ({ weekStart: w, count: commitCounts[i] })),
      total: commitCounts.reduce((a, b) => a + b, 0), thisWeek: 24, refKeyCount: 1, bySource: {},
    },
  };
  const stats = { ok: true, buildToday: 6, deployToday: 6, running: 0, lastRuns: [], refKeyCount: 2, sourceKind: 'flow', projectId: 2 };
  const agentStatus = { ok: true, projectId: 2, generatedAt: new Date(feedAnchor + 3600000).toISOString(), teams: [team] };

  const trackingItems = {
    dispatched: requirements.slice(0, 5).map((r, i) => ({
      id: r.id, code: r.code, title: r.title, status: r.status,
      agent: { agentId: memberDefs[[3, 5, 4, 0, 2][i]].agentId, name: memberDefs[[3, 5, 4, 0, 2][i]].name, role: memberDefs[[3, 5, 4, 0, 2][i]].role },
      review: null, updatedAt: new Date(feedAnchor - i * 600000).toISOString(),
    })),
    review: requirements.slice(5).map((r, i) => ({
      id: r.id, code: r.code, title: r.title, status: 'review', agent: null, review: null,
      updatedAt: new Date(feedAnchor - (i + 5) * 600000).toISOString(),
    })),
    reviewed: [0, 1, 2, 3, 4].map(i => ({
      id: 1511 - i, code: 'REQ-2026-' + (1511 - i), title: '已复盘需求 ' + (i + 1) + ' · ' + pick(['视觉验收场景冻结', '设计摘要回执契约', '租约协调发布', '需求编辑状态锁', '队列并行派发']),
      status: 'done', agent: { agentId: memberDefs[i % 6].agentId, name: memberDefs[i % 6].name, role: memberDefs[i % 6].role },
      review: { reviewId: 54 - i, status: 'success' }, updatedAt: new Date(feedAnchor - (i + 9) * 600000).toISOString(),
    })),
  };
  const trackingCounts = { dispatched: 5, review: 4, reviewed: 28, active: 3 };

  const feedItems = [
    { kind: 'task_started', actor: members[3], title: 'Frontend · 开始开发复盘对比功能', description: 'REQ-2026-1519 · 开发节点已指派', ref: { type: 'requirement', id: 1519, code: 'REQ-2026-1519' }, min: 30 },
    { kind: 'task_started', actor: members[5], title: 'QA Engineer · 开始回归测试', description: 'REQ-2026-1518 · 验证流水线失败后重试', ref: { type: 'requirement', id: 1518, code: 'REQ-2026-1518' }, min: 17 },
    { kind: 'stage_changed', actor: members[4], title: 'Backend · 进入部署阶段', description: 'REQ-2026-1517 · 等待目标环境核验', ref: { type: 'requirement', id: 1517, code: 'REQ-2026-1517' }, min: 9 },
    { kind: 'requirement_dispatched', actor: members[0], title: 'Team Leader · 接收团队任务', description: 'REQ-2026-1516 · 待分配给 Worker', ref: { type: 'requirement', id: 1516, code: 'REQ-2026-1516' }, min: 6 },
    { kind: 'review_generated', actor: { type: 'system', name: '系统' }, title: '已生成复盘报告 #54', description: 'REQ-2026-1511 · 5 个节点全部完成', ref: { type: 'review', id: 54, requirementCode: 'REQ-2026-1511' }, min: 0 },
  ].map((e, i) => ({
    id: 'ev-' + i, kind: e.kind,
    actor: e.actor.type === 'system' ? e.actor : { type: 'agent', agentId: e.actor.agentId, name: e.actor.name, role: e.actor.role },
    title: e.title, description: e.description, ref: e.ref,
    occurredAt: new Date(feedAnchor + e.min * 60000).toISOString(),
  }));

  /* ---------- 状态变体 ---------- */
  const emptyCharts = {
    ok: true, weeks: 12, weekStarts, generatedAt: charts.generatedAt,
    delivery: { buckets: weekStarts.map(w => ({ weekStart: w, count: 0 })), total: 0, thisWeek: 0, deliveredAllTime: 0 },
    taskCompletion: { success: 0, failed: 0, cancelled: 0, running: 0, total: 0, successRate: null },
    commits: { buckets: weekStarts.map(w => ({ weekStart: w, count: 0 })), total: 0, thisWeek: 0, refKeyCount: 0, bySource: {} },
  };
  const emptyTeam = { ok: true, projectId: 2, generatedAt: agentStatus.generatedAt, teams: [] };
  const emptyTracking = { ok: true, counts: { dispatched: 0, review: 0, reviewed: 0, active: 0 }, tab: 'dispatched', total: 0, page: 1, pageSize: 5, items: [] };
  const emptyFeed = { ok: true, items: [], nextBefore: null };
  const emptyStats = { ok: true, buildToday: 0, deployToday: 0, running: 0, lastRuns: [], refKeyCount: 0, sourceKind: 'flow', projectId: 2 };

  function resolve(value) {
    if (state === 'error') return Promise.reject(new Error('模拟区域错误（state=error 夹具）'));
    const delay = state === 'slow' ? 30000 : 0;
    return new Promise(res => setTimeout(() => res(value), delay));
  }

  /* ---------- 只读 API 桩（零 fetch/XHR） ---------- */
  window.API = {
    basePath: '',
    getToken: () => '',
    setToken: () => {},
    health: () => resolve({ ok: true, db: 'up' }),
    version: () => resolve({ ok: true, service: 'lightout-dashboard', version: '1.1.0', commitSha: 'lab' + String(seed).padStart(4, '0'), env: 'verification', region: 'cn-beijing' }),
    listProjects: () => resolve({ ok: true, projects: [project] }),
    getProviders: () => resolve({ ok: true, providers: {} }),
    listUsers: () => resolve({ ok: true, users: [] }),
    getStatsOverview: () => resolve(state === 'empty' ? emptyStats : stats),
    getStatsCharts: () => resolve(state === 'empty' ? emptyCharts : charts),
    getProjectAgentStatus: () => resolve(state === 'empty' ? emptyTeam : agentStatus),
    getRequirementTracking: (pid, opts) => {
      if (state === 'empty') return resolve(emptyTracking);
      const tab = (opts && opts.tab) || 'dispatched';
      return resolve({ ok: true, counts: trackingCounts, tab, total: trackingItems[tab].length, page: 1, pageSize: 5, items: trackingItems[tab] });
    },
    getProjectFeed: (pid, opts) => {
      if (state === 'empty') return resolve(emptyFeed);
      const limit = (opts && opts.limit) || 20;
      return resolve({ ok: true, items: feedItems.slice(0, limit), nextBefore: null });
    },
    getWeeklyDetail: (pid, weekStart, kind) => {
      if (state === 'empty') return resolve({ ok: true, kind, weekStart, items: [] });
      if (kind === 'delivery') {
        return resolve({ ok: true, kind, weekStart, items: requirements.slice(0, 3).map(r => ({ id: r.id, code: r.code, title: r.title, completedAt: new Date(feedAnchor).toISOString(), agentName: 'Frontend' })) });
      }
      return resolve({ ok: true, kind, weekStart, items: [0, 1, 2].map(i => ({ refKey: 'cd-1', repoName: 'nba/lightout-dashboard', title: 'feat: 夹具提交 ' + (i + 1), hash: 'abc' + i, author: 'Frontend', occurredAt: new Date(feedAnchor - i * 3600000).toISOString() })) });
    },
    listRequirements: () => resolve({ ok: true, items: state === 'empty' ? [] : requirements, total: state === 'empty' ? 0 : requirements.length }),
    listProjectAgentTeams: () => resolve({ ok: true, teams: state === 'empty' ? [] : [{ teamId: team.teamId, teamName: team.teamName, members: { agents: members } }] }),
  };

  /* 模块加载器桩（preloadDashboardData 消费；快照通道在隔离页无网络） */
  window.loadRepoSnapshot = () => Promise.resolve();
  window.loadPipelineSnapshot = () => Promise.resolve();
  window.loadAgentcoreSnapshot = () => Promise.resolve({ agents: [], epMap: {} });
  /* 交互桩：隔离页不真实跳转/不下发/不拉复盘 */
  window.navigate = () => {};
  window.render = () => {};
  window.openDispatchReq = () => toast('隔离测试页：下发交互不可用');
  window.openReviewDrawer = () => toast('隔离测试页：复盘抽屉不可用');

  /* 固定测试身份（管理员预建口径的夹具替身） */
  const labUser = { id: 1, username: 'visual-lab', displayName: '视觉验收', role: 'admin' };
  window.Auth = { currentUser: () => labUser, restore: () => Promise.resolve(true), logout: () => Promise.resolve(), renderAuthScreen: () => {} };
  state.currentUser = labUser;

  /* DB 填充（data.js 的真实 DB 对象；夹具只读语义：渲染期不再写入） */
  DB.projects = [project];
  DB.requirements = state === 'empty' ? [] : requirements.map(r => Object.assign({ localId: r.id }, r, { id: r.code }));
  DB.repos = [];
  DB.pipelines = [];
  DB.instances = [];
  state.projectId = 2;

  window.LAB = { params, seed, state, theme, inject, project, team, members, feedItems, labUser };
})();