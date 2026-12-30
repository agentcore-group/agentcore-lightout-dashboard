/* ============================================================
   REQ-2026-1757 · 四期阅读区视觉验收隔离夹具（visual-lab 范式，1515 同款）
   共享真实实现文件；mulberry32(seed) 确定性夹具；只读 API 桩（零 fetch/XHR）；
   日期由种子推导不读真实时钟；不写 localStorage。主应用永不引用本文件。
   覆盖：3 轮×多类型、isFinal、跨轮同名对、空文件(0B)、超大文件(>2MiB/>20MiB)、
     失效文件(404)、被取代版本、宽表格(12列)+围栏代码(缩进/引号/中文/CRLF)+注入夹具。
   ============================================================ */
(function () {
  const params = new URLSearchParams(location.search);
  const seed = Number(params.get('seed') || 42) >>> 0;
  const theme = params.get('theme') === 'dark' ? 'dark' : 'light';
  const view = params.get('view') || 'list';
  const round = params.get('round') || 'current';

  function mulberry32(a) {
    return function () {
      a |= 0; a = a + 0x6D2B79F5 | 0;
      let t = Math.imul(a ^ a >>> 15, 1 | a);
      t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
      return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
  }
  const rnd = mulberry32(seed || 42);
  const base = Date.UTC(2026, 11, 20) + (seed % 5) * 86400000;
  const iso = off => new Date(base + off * 3600000).toISOString();

  const TASK3 = '01LABTASK30000000000000001';
  const TASK2 = '01LABTASK20000000000000001';
  const TASK1 = '01LABTASK10000000000000001';
  const SUB3 = '01LABSUB300000000000000001';
  const tref = (t, rel) => 'shared/tasks/' + t + '/' + rel;
  const sref = (s, rel) => 'shared/subtasks/' + s + '/' + rel;
  // itemKey：base64url(JSON{r,t,s,v}) 无 padding（与服务端 encodeItemKey 同构）
  function key(r, t, s, v) {
    return btoa(JSON.stringify({ r, t, s, v })).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function item(o) {
    return Object.assign({
      version: 1, resultId: 'R1', resultStatus: 'accepted', versionState: 'current', overwrittenBy: null,
      isFinal: false, isCore: false, taskId: TASK3, subTaskId: null, subTaskTitle: null,
      ownerSpace: 'task', stage: 'merge', stageLabel: '合入', stageSource: 'main-task',
      agent: 'sdd-paw-tl', agentRole: '领队', repo: null, size: 1200,
      lastModified: iso(2), kind: 'markdown', ext: 'md', category: 'summary', categoryLabel: '摘要报告',
      availability: 'ok', availabilityReason: null, retryable: false, previewable: true, downloadable: true,
    }, o);
  }

  /* ---------- 正文夹具（确定性字符串） ---------- */
  const wideTable = '| 指标 | 基线 | 改后 | 降幅 | 样本 | 环境 | 轮次 | 来源 | 状态 | 备注 | 阈值 | 结论 |\n'
    + '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |\n'
    + '| P50 | 180.2ms | 42.7ms | -76.3% | 1200 | verify | 3 | team-task | pass | 治理后 | 50ms | 达标 |\n'
    + '| P95 | 420.0ms | 96.4ms | -77.0% | 1200 | verify | 3 | team-task | pass | 治理后 | 120ms | 达标 |\n'
    + '| 错误率 | 2.1% | 0.2% | -90.5% | 1200 | verify | 3 | detail | pass | 治理后 | 0.5% | 达标 |\n';
  const fenceCrlf = '```js\r\n// 中文注释：复制保真\r\nconst msg = "你好，世界";\r\n  function run() {\r\n    return msg;\r\n  }\r\n```\r\n';
  const injection = '\n\n<script>window.__pwned=1</script>\n\n<img src=x onerror="window.__pwned=2">\n\n';
  const reportMd = '# 本轮最终报告\n\n## 结论\n\n本轮交付完成，故障矩阵 12/12 通过。AC2 未达标如实披露。\n\n'
    + '## 性能实测\n\n' + wideTable + '\n## 复现代码\n\n' + fenceCrlf + '\n## 安全渲染夹具\n\n' + injection
    + '\n## 附录\n\n长段落正文用于滚动定位测试。'.repeat(1) + '\n\n' + ('补充证据段落，含中文与标点。\n\n'.repeat(40));
  const designMd = '# 设计规格\n\n## 视图结构\n\n阅读区两态状态机。\n\n## 断点\n\n1100/740/410。\n\n' + ('设计细节段落。\n\n'.repeat(30));
  const qaMd = '# 独立验证报告\n\n## 验证矩阵\n\n19 条 AC 逐条实测。\n\n' + ('验证记录段落。\n\n'.repeat(30));
  const crossMd2 = '# 第二轮报告\n\n第二轮同名文件正文（与第三轮区分）。\n\n' + ('第二轮段落。\n\n'.repeat(20));
  const crossMd3 = '# 第三轮报告\n\n第三轮同名文件正文（与第二轮区分）。\n\n' + ('第三轮段落。\n\n'.repeat(20));
  const repoMd = '# 仓库交付文档\n\n仓库提交中的设计文档正文。\n\n' + ('仓库文档段落。\n\n'.repeat(20));
  const jsonData = JSON.stringify({ metrics: { p50: 42.7, p95: 96.4 }, samples: 1200, env: 'verify' }, null, 2);
  const bigText = '# 超大文本\n\n' + ('超大文件正文行，用于真截断演示。\n'.repeat(120000)); // >2MiB
  const CONTENT = {};
  function put(ref, text) { CONTENT[ref] = text; }
  put(tref(TASK3, 'result/tl-report.md'), reportMd);
  put(tref(TASK3, 'result/design.md'), designMd);
  put(sref(SUB3, 'result/qa.md'), qaMd);
  put(tref(TASK3, 'result/report.md'), crossMd3);
  put(tref(TASK2, 'result/report.md'), crossMd2);
  put(tref(TASK3, 'result/data.json'), jsonData);
  put(tref(TASK3, 'result/empty.md'), '');
  put(tref(TASK3, 'result/big.md'), bigText);
  put('codeup:4990484@labsha:docs/design/repo-doc.md', repoMd);

  /* ---------- 条目 ---------- */
  const items = [
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/tl-report.md'), 'R3'), sourceRef: tref(TASK3, 'result/tl-report.md'), name: 'tl-report.md', roundNo: 3, isFinal: true, version: 3, resultId: 'R3', lastModified: iso(6), category: 'summary', categoryLabel: '摘要报告' }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/design.md'), 'R3'), sourceRef: tref(TASK3, 'result/design.md'), name: 'design.md', roundNo: 3, version: 3, resultId: 'R3', lastModified: iso(4), category: 'design', categoryLabel: '设计' }),
    item({ itemKey: key(3, 'agent-result', sref(SUB3, 'result/qa.md'), 'R3'), sourceRef: sref(SUB3, 'result/qa.md'), name: 'qa.md', roundNo: 3, ownerSpace: 'subtask', subTaskId: SUB3, subTaskTitle: '独立验证', stage: 'test', stageLabel: '测试', stageSource: 'role', version: 3, resultId: 'R3', lastModified: iso(5), category: 'qa', categoryLabel: 'QA' }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/report.md'), 'R3'), sourceRef: tref(TASK3, 'result/report.md'), name: 'report.md', roundNo: 3, version: 3, resultId: 'R3', lastModified: iso(3), category: 'review', categoryLabel: '评审' }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/data.json'), 'R3'), sourceRef: tref(TASK3, 'result/data.json'), name: 'data.json', roundNo: 3, kind: 'json', ext: 'json', version: 3, resultId: 'R3', lastModified: iso(2), category: 'data', categoryLabel: '数据' }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/empty.md'), 'R3'), sourceRef: tref(TASK3, 'result/empty.md'), name: 'empty.md', roundNo: 3, size: 0, version: 3, resultId: 'R3', lastModified: iso(1) }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/big.md'), 'R3'), sourceRef: tref(TASK3, 'result/big.md'), name: 'big.md', roundNo: 3, size: 3 * 1024 * 1024, previewable: false, downloadable: true, version: 3, resultId: 'R3', lastModified: iso(1) }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/huge.md'), 'R3'), sourceRef: tref(TASK3, 'result/huge.md'), name: 'huge.md', roundNo: 3, size: 25 * 1024 * 1024, previewable: false, downloadable: false, version: 3, resultId: 'R3', lastModified: iso(1) }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/gone.md'), 'R3'), sourceRef: tref(TASK3, 'result/gone.md'), name: 'gone.md', roundNo: 3, version: 3, resultId: 'R3', lastModified: iso(1) }),
    item({ itemKey: key(3, 'agent-result', tref(TASK3, 'result/tl-report.md'), 'R2'), sourceRef: tref(TASK3, 'result/tl-report.md'), name: 'tl-report.md', roundNo: 3, version: 2, resultId: 'R2', versionState: 'superseded', overwrittenBy: 3, lastModified: iso(0) }),
    item({ itemKey: key(3, 'repo-commit', 'codeup:4990484@labsha:docs/design/repo-doc.md', null), sourceType: 'repo-commit', sourceRef: 'codeup:4990484@labsha:docs/design/repo-doc.md', name: 'repo-doc.md', roundNo: 3, ownerSpace: 'repo', version: null, resultId: null, versionState: null, size: null, repo: { repoId: '4990484', repoName: 'nba/lightout-dashboard', commitSha: 'labsha', path: 'docs/design/repo-doc.md', mrLocalId: 700 }, category: 'design', categoryLabel: '设计' }),
    item({ itemKey: key(2, 'agent-result', tref(TASK2, 'result/report.md'), 'R2'), sourceRef: tref(TASK2, 'result/report.md'), name: 'report.md', roundNo: 2, taskId: TASK2, version: 2, resultId: 'R2', lastModified: iso(-20), category: 'review', categoryLabel: '评审' }),
    item({ itemKey: key(2, 'agent-result', tref(TASK2, 'result/tl-report.md'), 'R2'), sourceRef: tref(TASK2, 'result/tl-report.md'), name: 'tl-report.md', roundNo: 2, taskId: TASK2, isFinal: true, version: 2, resultId: 'R2', lastModified: iso(-18) }),
    item({ itemKey: key(1, 'agent-result', tref(TASK1, 'result/old.md'), 'R1'), sourceRef: tref(TASK1, 'result/old.md'), name: 'old.md', roundNo: 1, taskId: TASK1, version: 1, resultId: 'R1', lastModified: iso(-40) }),
  ];
  put(tref(TASK2, 'result/tl-report.md'), '# 第二轮最终报告\n\n第二轮结论。\n\n' + ('第二轮段落。\n\n'.repeat(20)));
  put(tref(TASK1, 'result/old.md'), '# 第一轮报告\n\n第一轮正文。\n\n' + ('第一轮段落。\n\n'.repeat(20)));

  function mt(taskId, roundNo, result) {
    return { taskId, title: '第 ' + roundNo + ' 轮主任务', status: 'completed', statusLabel: '已完成', assigneeName: 'sdd-paw-tl', assigneeRole: '领队', result };
  }
  const fr3 = { resultId: 'R3', version: 3, status: 'accepted', submittedAt: iso(6) };
  const fr2 = { resultId: 'R2', version: 2, status: 'accepted', submittedAt: iso(-18) };
  const taskData = [
    { roundNo: 3, taskId: TASK3, channel: 'team', state: 'ok', mainTask: mt(TASK3, 3, { resultId: 'R3', version: 3, status: 'accepted', submittedAt: iso(6), summary: '本轮交付完成。故障矩阵 12/12。AC2 未达标如实披露。', issues: null, fileRefCount: 8 }), subTasks: [{ subTaskId: SUB3, title: '独立验证', status: 'completed', statusLabel: '已完成', stage: 'test', stageLabel: '测试', stageSource: 'role', assigneeName: 'sdd-paw-qa', createdAt: iso(1) }], finalResult: fr3 },
    { roundNo: 2, taskId: TASK2, channel: 'team', state: 'ok', mainTask: mt(TASK2, 2, { resultId: 'R2', version: 2, status: 'accepted', submittedAt: iso(-18), summary: '第二轮交付完成。', issues: null, fileRefCount: 2 }), subTasks: [], finalResult: fr2 },
    { roundNo: 1, taskId: TASK1, channel: 'team', state: 'ok', mainTask: mt(TASK1, 1, null), subTasks: [], finalResult: null },
  ];
  const DTO = {
    ok: true, roundNo: 3, roundsMode: 'current', roundsCovered: [3], legacy: false, channel: 'team',
    taskId: TASK3, state: 'ok', items, total: items.length, truncated: false, degraded: [],
    generatedAt: iso(7), finalResult: fr3, sources: {}, taskData,
  };
  // all 模式包络
  const DTO_ALL = Object.assign({}, DTO, { roundsMode: 'all', roundsCovered: [3, 2, 1], taskData });

  const REQ = { id: 'REQ-LAB-1757', localId: 9001, code: 'REQ-LAB-1757', title: '四期阅读区视觉验收夹具需求', rounds: [{ roundNo: 3, channel: 'team', title: '第三轮' }, { roundNo: 2, channel: 'team', title: '第二轮' }, { roundNo: 1, channel: 'team', title: '第一轮' }] };

  /* ---------- 只读 API 桩（零 fetch/XHR） ---------- */
  function blobOf(text) {
    const bytes = new TextEncoder().encode(String(text));
    return new Blob([bytes], { type: 'text/plain' });
  }
  const reqLog = [];
  window.API = {
    basePath: '', getToken: () => '', setToken: () => {},
    getRequirementDeliverablesAggregate: (id, opts) => {
      reqLog.push({ ep: 'aggregate', opts });
      const all = opts && opts.rounds === 'all';
      let dto = all ? DTO_ALL : DTO;
      if (opts && opts.roundNo != null && !all) {
        const no = Number(opts.roundNo);
        dto = Object.assign({}, DTO, { roundNo: no, roundsCovered: [no], taskData: taskData.filter(td => td.roundNo === no), finalResult: (taskData.find(td => td.roundNo === no) || {}).finalResult || null, items: items.filter(it => it.roundNo === no) });
      }
      return Promise.resolve(dto);
    },
    fetchDeliverableContent: (id, ref, opts) => {
      reqLog.push({ ep: 'content', ref, disposition: opts && opts.disposition });
      if (ref.includes('gone.md')) return Promise.reject(Object.assign(new Error('附件不存在或不属于本需求本轮产物'), { status: 404 }));
      if (Object.prototype.hasOwnProperty.call(CONTENT, ref)) return Promise.resolve(blobOf(CONTENT[ref]));
      return Promise.resolve(blobOf('# 夹具正文\n\n' + ref));
    },
    fetchDeliverableRepoContent: (id, opts) => {
      reqLog.push({ ep: 'repo-content', path: opts.path, disposition: opts && opts.disposition });
      const k = 'codeup:4990484@labsha:' + opts.path;
      return Promise.resolve(blobOf(CONTENT[k] || repoMd));
    },
    getDeliverableItemStatus: (id, itemKey) => Promise.resolve({ ok: true, found: false, item: null, availability: 'missing', availabilityReason: '该引用已不在来源中', retryable: true }),
    fetchDeliverablesAggregateZip: () => Promise.resolve(blobOf('zip')),
  };

  /* ---------- 跨文件全局最小只读桩（零网络） ---------- */
  window.reqDetailEpoch = 1;
  window.reqDetailFresh = () => true;
  window.currentPath = () => '#/p/1/requirements/REQ-LAB-1757';
  window.reqRoundSelected = new Map();
  window.fmtEvtTime = x => (x ? String(x).replace('T', ' ').slice(0, 16) : '—');
  window.openComparisonLightbox = () => ({ overlay: document.createElement('div') });
  window.navigate = () => {};
  window.render = () => {};
  window.DB = window.DB || { projects: [], requirements: [], repos: [], pipelines: [], instances: [] };
  window.state = window.state || { projectId: 1 };
  window.Auth = { currentUser: () => ({ id: 1, username: 'visual-lab', displayName: '视觉验收', role: 'admin' }) };

  window.LAB = { params, seed, theme, view, round, REQ, DTO, DTO_ALL, items, taskData, CONTENT, reqLog, ctx: { epoch: 1, detailPath: '#/p/1/requirements/REQ-LAB-1757' } };
})();