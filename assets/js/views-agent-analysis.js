/* ============================================================
   REQ-2026-1772（产线观测 E03）：共享「Agent 分析」区块 —— 一次拉取两处渲染
   设计：docs/design/2026-12-28-req-2026-1772-agent-analysis-shared.md
   消费方：views-agent-review.js reviewReportBlock success 分支（复盘抽屉）与
   观测页复盘页签（views-production-observation.js 经同一 reviewReportBlock 入口）——
   同一执行同一渲染组件同一份数据，无字段/样式分叉（AC1）。

   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式；加载期零 DOM 副作用。
   登记：review / prodObs bundle 均置于 views-agent-review.js 之前（scripts/hash-assets.mjs）；
   review bundle 附带 views-req-observation.js（汇总入口亦需观测段渲染助手，文件级去重）。

   数据层（§3）：模块级 aaSegments 键控缓存 + 同 key 单飞；ok/missing 终态命中零请求，
   error 保留现场仅显式重试重建（局部重试不影响其他段与原报告，AC5）；
   证据按 reviewId 键控——抽屉展开一次，观测页再展开同一复盘直接复用（一次拉取两处渲染）。

   E02 消费契约（§4，REQ-2026-1771 未含于基线）：GET execution-stats?taskId=，
   形状严格校验；404 → missing 明确降级提示 + 真实既有来源回落（timeline 累计执行时长 /
   观测 usage Token 合计 / 证据角色调用），未知显「未知」绝不造数（AC2）。

   执行匹配（§5，AC4）：teamTaskId 与 round-stats attempts 精确相等锁定轮次/尝试；
   失配 → 提示 + 轮次/尝试选择器等待显式选择，绝不静默跳最新轮次。
   无 teamTaskId 旧复盘：仅返回报告正文节点，与基线逐字节一致（零新增 DOM）。
   ============================================================ */

/* ---------- 执行级数据层：缓存 / 单飞 / 局部重试 ---------- */

/* key → { state:'loading'|'ok'|'missing'|'error', data, error, promise }；
   promise 恒 settle（失败写 state/error 后 resolve undefined），消费方读 state 不 catch。
   404 → missing（E02 未交付/无记录、轮次不存在等稳定缺失语义）；其余失败 → error（可重试）。 */
const aaSegments = new Map();
const AA_SEG_MAX = 60; // 上限剪除：仅剪已终态条目，在途不剪（防无界增长）

function aaSeg(key) { return aaSegments.get(key) || null; }

function aaPrune() {
  if (aaSegments.size <= AA_SEG_MAX) return;
  for (const [k, ent] of aaSegments) {
    if (aaSegments.size <= AA_SEG_MAX) break;
    if (ent.state !== 'loading') aaSegments.delete(k);
  }
}

/** 加载（或命中）一个数据段：同 key 并发共享同一 Promise；已终态直接返回既有段。
    loader 抛错且 status===404 → missing，其余 → error。 */
function aaLoad(key, loader) {
  let ent = aaSegments.get(key);
  if (ent) return ent;
  ent = { state: 'loading', data: null, error: null, promise: null };
  aaSegments.set(key, ent);
  ent.promise = Promise.resolve().then(loader).then(data => {
    ent.state = 'ok'; ent.data = data;
  }).catch(err => {
    ent.state = (err && err.status === 404) ? 'missing' : 'error';
    ent.error = err || new Error(uiText('未知错误'));
  });
  aaPrune();
  return ent;
}

/** 显式重试/刷新：删除既有段后重新加载（error 现场不被自动重试覆盖） */
function aaReload(key, loader) {
  aaSegments.delete(key);
  return aaLoad(key, loader);
}

/** 显式刷新失效：观测页复盘页签「刷新」/抽屉刷新调用——失效该执行的观测/E02/配置/轮次键
    （reviewId 非空时连同证据键），随后重拉；缓存命中路径不受影响 */
function aaInvalidateExecution(reqCode, taskId, reviewId) {
  const code = String(reqCode || '');
  const tid = String(taskId || '');
  for (const k of Array.from(aaSegments.keys())) {
    if (k === 'rounds:' + code || k === 'obs:' + code + ':' + tid || k === 'e02:' + code + ':' + tid
      || k.indexOf('cfg:' + code + ':') === 0 || (reviewId != null && k === 'ev:' + reviewId)) {
      const ent = aaSegments.get(k);
      if (ent && ent.state === 'loading') continue; // 在途不剪
      aaSegments.delete(k);
    }
  }
}

/* ---------- 纯函数：执行匹配 / E02 形状守卫 / 配置差异（node:test 可测） ---------- */

/** round-stats attempts 精确匹配 taskId（AC4）：命中 → { roundNo, attempt, channel, round, attemptRow }；
    失配/无轮次行 → null（调用方区分 roundCount=0 需求级与失配提示选择） */
function aaMatchExecution(stats, taskId) {
  if (!stats || !Array.isArray(stats.rounds) || taskId == null || taskId === '') return null;
  const tid = String(taskId);
  for (const r of stats.rounds) {
    for (const a of (Array.isArray(r.attempts) ? r.attempts : [])) {
      if (a && a.taskId != null && String(a.taskId) === tid) {
        return { roundNo: r.roundNo, attempt: a.attempt, channel: r.channel, round: r, attemptRow: a };
      }
    }
  }
  return null;
}

/** E02 归集结果形状严格守卫：stats 为对象且 roles 为数组才消费；其余一律按缺失降级（不造数） */
function aaValidE02(stats) {
  return !!(stats && typeof stats === 'object' && Array.isArray(stats.roles));
}

// 旧接口直接给出 stats。当前接口返回需求的多次执行，只取 taskId 唯一匹配的一次。
// 保留真实的 0，缺失的调用次数保持未知。跨次汇总和事件条数都不能替代本次执行的用量。
function aaExecutionStats(result, taskId) {
  if (!result || !taskId) return null;
  if (aaValidE02(result.stats)) return result.stats.taskId && result.stats.taskId !== taskId ? null : result.stats;
  if (!Array.isArray(result.attempts)) return null;
  const matches = result.attempts.filter(a => a && a.taskId === taskId);
  if (matches.length !== 1) return null;
  const a = matches[0];
  const roles = Array.isArray(a.roleStats) ? a.roleStats.filter(Boolean) : [];
  if (!roles.length && !Number.isFinite(a.activeMs) && !Number.isFinite(a.tokenTotal)) return null;
  return {
    roles: roles.map(r => ({ role: r.roleLabel || r.role, instance: r.displayName || r.instance, activeMs: r.activeMs })),
    totals: { activeMs: a.activeMs, totalTokens: a.tokenTotal },
    source: a.source, computeVersion: a.computeVersion || result.computeVersion,
    window: a.windowStart && a.windowEnd ? { from: a.windowStart, to: a.windowEnd } : null,
    missingReasons: [a.missingReason, a.coverageReason],
  };
}

/** E02 数值展示：null/非有限数 → 「未知」；真实 0 → 「0」（rveNum 同口径） */
function aaNum(v) { return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : uiText('未知'); }

/** 配置快照成员级差异（纯函数，configSnapshotDisplay 展示模型）：
    按 agentId 对齐两侧成员，逐字段 model/promptVersionRef/skillVersionRefs 对照；
    仅返回有差异的行（含单侧缺失成员）；「未知」与「未知」不报差异；不虚构缺失值。
    返回 [{ agentId, name, field, left, right }] */
function aaConfigDiff(snapsA, snapsB) {
  const pick = snaps => {
    const s = (Array.isArray(snaps) ? snaps : []).find(x => x && x.source === 'config_declared')
      || (Array.isArray(snaps) ? snaps : [])[0] || null;
    return s ? configSnapshotDisplay(s) : null;
  };
  const da = pick(snapsA), db = pick(snapsB);
  if (!da || !db) return [];
  const ma = new Map(), mb = new Map();
  (da.members || []).forEach(m => { if (m.agentId) ma.set(m.agentId, m); });
  (db.members || []).forEach(m => { if (m.agentId) mb.set(m.agentId, m); });
  const ids = Array.from(new Set([...ma.keys(), ...mb.keys()]));
  const out = [];
  const fields = [['model', uiText('模型')], ['promptVersionRef', uiText('Prompt 版本')], ['skillVersionRefs', uiText('Skill 版本引用')]];
  ids.forEach(id => {
    const a = ma.get(id), b = mb.get(id);
    const name = (a && a.name !== uiText('未知') ? a.name : null) || (b && b.name !== uiText('未知') ? b.name : null) || id;
    if (!a || !b) {
      out.push({ agentId: id, name, field: uiText('成员'), left: a ? uiText('存在') : uiText('缺失'), right: b ? uiText('存在') : uiText('缺失') });
      return;
    }
    fields.forEach(([key, label]) => {
      const va = key === 'skillVersionRefs' ? (a[key] ? a[key].join(HDLocale.listSeparator) : uiText('未知')) : a[key];
      const vb = key === 'skillVersionRefs' ? (b[key] ? b[key].join(HDLocale.listSeparator) : uiText('未知')) : b[key];
      if (va !== vb) out.push({ agentId: id, name, field: label, left: va, right: vb });
    });
  });
  return out;
}

/* ---------- 共享请求助手 ---------- */

/** round-stats（需求级缓存）：执行匹配/选择器/历史标注共用同一份数据 */
function aaRounds(reqCode) {
  return aaLoad('rounds:' + reqCode, () => API.getRequirementRoundStats(reqCode));
}

/** 项目归属兜底（req.projectId 缺失时一次只读 GET 反查；失败 → null，链接诚实降级） */
function aaProjectId(req) {
  if (req && req.projectId != null) return Promise.resolve(req.projectId);
  const ent = aaLoad('proj:' + req.id, () => API.getRequirement(req.id).then(d => {
    const pid = d && d.requirement && d.requirement.projectId;
    if (pid == null) throw new Error(uiText('需求详情未返回项目归属'));
    return pid;
  }));
  return ent.promise.then(() => (ent.state === 'ok' ? ent.data : null));
}

/** 观测页深链（只读 navigate）：tab=task/replay + req/round/attempt（+sub 子任务定位） */
function aaObsLink(projectId, reqCode, identity, tab, subTaskId) {
  const parts = ['tab=' + tab, 'req=' + encodeURIComponent(reqCode)];
  if (identity && identity.roundNo != null) parts.push('round=' + identity.roundNo);
  if (identity && identity.attempt != null) parts.push('attempt=' + identity.attempt);
  if (subTaskId) parts.push('sub=' + encodeURIComponent(subTaskId));
  return '/projects/' + projectId + '/observation?' + parts.join('&');
}

/* ---------- REQ-2026-1686 证据请求层（自 views-agent-review.js 迁入，升级为执行级缓存） ---------- */

/** FE 侧超时守卫：BE 端点总预算 30s（契约 §4.1），留 5s 余量；超时按失败降级，不阻断主报告 */
const RVE_TIMEOUT_MS = 35000;

/** 证据查询失败态（HTTP 失败/超时，非 DTO 五状态）：中文 detail + 手动「重试」按钮。
    403 显权限不足文案；无自动重试轰炸（手动单次 + 在途防重入）；
    后端中文 detail（422/404 等）原样透传，前端不覆盖后端 message */
function rveFailureNode(e, timedOut, retry) {
  const status = e && e.status;
  let text;
  if (timedOut) {
    text = uiText('证据查询超时：原环境观测通道 35 秒内未响应，请稍后重试（不影响复盘主报告与时间线）');
  } else if (status === 401) {
    text = uiText('未登录或会话已失效：请重新登录后再查询使用证据');
  } else if (status === 403) {
    text = uiText("权限不足：需要项目 developer 及以上角色查看使用证据{0}", (e.message ? '（' + e.message + '）' : ''));
  } else {
    text = uiText("证据查询失败：{0}", ((e && e.message) || uiText('未知错误，请稍后重试')));
  }
  return h('div', null,
    h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;word-break:break-all' }, text),
    h('div', { style: 'margin-top:8px' },
      h('button', { class: 'btn sm', type: 'button', onclick: () => retry() },
        icon('hd-refresh', 16), uiText('重试'))));
}

/** 证据加载器（超时先决；迟到成功丢弃——段已 error，重试才重建） */
function aaEvidenceLoader(reviewId) {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      reject(Object.assign(new Error(uiText('证据查询超时')), { timedOut: true }));
    }, RVE_TIMEOUT_MS);
    API.getReviewEvidence(reviewId).then(dto => {
      clearTimeout(timer);
      if (!timedOut) resolve(dto);
    }).catch(e => {
      clearTimeout(timer);
      if (!timedOut) reject(e);
    });
  });
}

/** 证据区入口：原生 details/summary 默认收起（键盘 Enter/Space 原生可达）；
    首次展开才发 GET /agent-reviews/:id/evidence——执行级缓存（reviewId 键控）：
    同一复盘在抽屉与观测页两处展开仅首次发请求，再展开命中缓存零请求；
    失败渲染中文 detail + 手动重试（重试成功同样入账缓存）。
    迟到响应防护：超时先决后底层 fetch 晚到结果被丢弃；宿主脱离（抽屉关闭）后响应一律丢弃。
    onEvidence(rows)：证据到达回调（调用方用于 worker 汇总三列挂接与执行统计/角色定位更新）。 */
function reviewEvidenceSection(rv, onEvidence) {
  const bodyHost = h('div', null);
  const details = h('details', { class: 'review-evidence', style: 'margin-top:14px;border:1px solid var(--border);border-radius:10px;padding:10px 14px;background:var(--subtle)' },
    h('summary', { style: 'cursor:pointer;font-size:13px;font-weight:600;display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      icon('hd-inspect', 16),
      h('span', null, uiText('Skill 与知识库使用证据')),
      h('span', { class: 'dim', style: 'font-size:11.5px;font-weight:400' }, uiText('展开按需查询 · 只读'))),
    h('div', { style: 'margin-top:10px' }, bodyHost));
  let loading = false; // 在途防重入（快速连点仅一个在途请求）
  const key = 'ev:' + rv.id;
  const spinNode = () => h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px;padding:6px 0' },
    spinner(), uiText('使用证据查询中…'));

  function paintOk(dto) {
    bodyHost.replaceChildren(renderReviewEvidence(dto));
    if (typeof onEvidence === 'function') {
      onEvidence(Array.isArray(dto && dto.roles) ? dto.roles : null);
    }
  }
  function paintFailure(ent) {
    const e = ent && ent.error;
    bodyHost.replaceChildren(rveFailureNode(e, !!(e && e.timedOut), () => { void load(); }));
  }

  async function load() {
    if (loading) return;
    let ent = aaSeg(key);
    if (ent && ent.state === 'ok') { paintOk(ent.data); return; } // 缓存命中：零请求
    loading = true;
    bodyHost.replaceChildren(spinNode());
    if (!ent || ent.state === 'error' || ent.state === 'missing') {
      ent = aaReload(key, () => aaEvidenceLoader(rv.id));
    }
    await ent.promise; // 在途共享同一 Promise（两处展开不重复请求）
    loading = false;
    if (!bodyHost.isConnected) return; // 抽屉已关闭：丢弃过期响应
    // 消费捕获段自身的终态（期间若被显式刷新替换，旧段结果仍为该复盘的有效证据，不串段）
    if (ent.state === 'ok') paintOk(ent.data);
    else paintFailure(ent);
  }

  details.addEventListener('toggle', () => { if (details.open) void load(); });
  return details;
}

/* ---------- 报告正文（单一实现：结构化 timeline / pre-wrap 回落，基线语义逐字保留） ---------- */

// 仅识别分节和段落。旧报告、代码和用户输入均作为文本节点，保留原始换行。
function aaReportText(md) {
  const text = String(md);
  if (!/^#{1,4} +\S/m.test(text)) {
    return h('div', { class: 'review-report' }, text);
  }
  const parts = [];
  let lines = [], fence = '';
  function flush() {
    if (lines.length) parts.push(h(fence ? 'pre' : 'p', null, lines.join('\n')));
    lines = [];
  }
  for (const line of text.split(/\r?\n/)) {
    if (fence) {
      if (line.trim() === fence) { flush(); fence = ''; }
      else lines.push(line);
      continue;
    }
    const block = line.match(/^ *(`{3,}|~{3,})/);
    const section = line.match(/^(#{1,4}) +(.+)$/);
    if (block) { flush(); fence = block[1]; }
    else if (section) { flush(); parts.push(h(section[1].length === 1 ? 'h3' : 'h4', null, section[2])); }
    else if (!line.trim()) flush();
    else lines.push(line);
  }
  flush();
  return h('div', { class: 'review-report review-sections' }, parts);
}

/** 时间线可用时附上结构化统计，保留供证据更新的挂载点。 */
function aaReportBody(rv) {
  const md = rv.reportMd || '';
  const tl = (rv.timeline && typeof rv.timeline === 'object' && rv.timeline.version === 1
    && rv.timeline.meta && Array.isArray(rv.timeline.nodes)) ? rv.timeline : null;
  const tlNode = tl ? renderReviewTimeline(tl) : null;
  const node = tl
    ? h('div', null,
        tlNode,
        md ? h('div', { style: 'margin-top:14px' },
          rvSecTitle(uiText('诊断报告（agent-reviewer）'), 'hd-bulb'),
          aaReportText(md)) : null)
    : (md
      ? aaReportText(md)
      : h('div', { class: 'dim', style: 'font-size:13px' }, uiText('（报告内容为空）')));
  return { node, tl, tlNode };
}

/* ---------- 执行身份 / 选择器（AC4） ---------- */

const AA_OUTCOME_META = {
  success: { label: uiText('成功'), tone: 'green' }, failed: { label: uiText('失败'), tone: 'red' },
  running: { label: uiText('执行中'), tone: 'cyan' }, cancelled: { label: uiText('已取消'), tone: 'gray' },
};

/** 执行身份行：轮次/尝试/通道/taskId/起止/耗时/结果（round-stats 真实行）+ 范围标注 */
function aaIdentityNode(identity, taskId, picked) {
  if (!identity) {
    return h('div', { class: 'hint', style: 'font-size:12px;line-height:1.6' },
      uiText('数据来源为需求级（无轮次记录）· 任务 '), copyChip(String(taskId)));
  }
  const om = AA_OUTCOME_META[identity.attemptRow && identity.attemptRow.outcome] || null;
  const r = identity.round || {};
  return h('div', { 'data-aa-identity': '1', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
    h('b', null, uiText("第 {0} 轮 · 第 {1} 次尝试", identity.roundNo, identity.attempt)),
    badge(identity.channel === 'team' ? uiText('团队') : identity.channel === 'solo' ? uiText('单兵') : '—', 'purple'),
    om ? badge(om.label, om.tone) : null,
    picked ? badge(uiText('手动选定'), 'cyan') : null,
    copyChip(String(taskId)),
    h('span', { class: 'dim', style: 'font-size:12px' },
      uiText("开始 {0} · 结束 {1} · 耗时 {2}", fmtEvtTime(r.startedAt), fmtEvtTime(r.finishedAt), rvFmtDur(r.durationMs))),
    h('span', { class: 'hint', style: 'font-size:11.5px;width:100%' },
      picked ? uiText('执行级 · 手动选定执行（复盘记录原团队任务未匹配，报告正文仍属该复盘记录）')
        : uiText('执行级 · 按复盘记录 teamTaskId 匹配原团队任务（不漂移最新轮次）')));
}

/** 轮次/尝试选择器（失配提示选择，AC4）：复用观测页 select() 范式；
    选定轮次后尝试默认该轮最后一次（与观测页 onChange 同语义，显式选择非静默漂移）；
    onPick({ roundNo, attempt, taskId, channel, round, attemptRow }) */
function aaExecutionPicker(stats, onPick) {
  const rounds = (stats && stats.rounds) || [];
  const host = h('div', { class: 'stack', style: 'gap:6px;margin-top:8px' });
  let attemptSel = null;
  const roundSel = select({
    options: [{ value: '', label: uiText('请选择轮次') }].concat(rounds.map(r => ({ value: r.roundNo, label: uiText("第 {0} 轮", r.roundNo) }))),
    value: '',
    onChange: v => {
      const r = rounds.find(x => String(x.roundNo) === String(v));
      if (!r) return;
      const ats = r.attempts || [];
      if (attemptSel) attemptSel.remove();
      attemptSel = select({
        options: ats.length ? ats.map(a => ({ value: a.attempt, label: uiText("第 {0} 次尝试", a.attempt) }))
          : [{ value: '', label: uiText('尚未派发') }],
        value: ats.length ? ats[ats.length - 1].attempt : '',
        disabled: !ats.length,
        onChange: av => {
          const a = ats.find(x => String(x.attempt) === String(av));
          if (!a) return;
          onPick({ roundNo: r.roundNo, attempt: a.attempt, taskId: a.taskId, channel: r.channel, round: r, attemptRow: a });
        },
      });
      attemptSel.setAttribute('aria-label', uiText('选择尝试'));
      host.append(h('div', { class: 'row', style: 'gap:6px;align-items:center' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('尝试')), attemptSel));
      const last = ats[ats.length - 1];
      if (last) onPick({ roundNo: r.roundNo, attempt: last.attempt, taskId: last.taskId, channel: r.channel, round: r, attemptRow: last });
    },
  });
  roundSel.setAttribute('aria-label', uiText('选择轮次'));
  host.append(h('div', { class: 'row', style: 'gap:6px;align-items:center' },
    h('span', { class: 'hint', style: 'flex:none' }, uiText('轮次')), roundSel));
  return host;
}

/* ---------- 数据覆盖（AC2：逐源可用性 + 缺失原因，不造数） ---------- */

function aaCoverageBadge(label, state, detail) {
  const b = badge(label, state.tone);
  if (detail) b.title = detail;
  return b;
}

/** 数据覆盖行：E02 / 观测三段（OBS_STATE_META 五态）/ 配置快照 / timeline / 使用证据 */
function aaCoverageNode(ctx) {
  const badges = [];
  const e02 = ctx.e02;
  if (!e02 || e02.state === 'loading') badges.push(aaCoverageBadge(uiText('正在读取执行统计'), { tone: 'gray' }));
  else if (e02.state === 'ok' && aaValidE02(e02.data)) badges.push(aaCoverageBadge(uiText('执行统计'), { tone: 'green' }, uiText("计算版本：{0}", ((e02.data && e02.data.computeVersion) || uiText('未知')))));
  else if (e02.state === 'ok') badges.push(aaCoverageBadge(uiText('执行统计未汇总'), { tone: 'gray' }));
  else if (e02.state === 'missing') badges.push(aaCoverageBadge(uiText('E02 统计缺失'), { tone: 'amber' }, uiText('REQ-2026-1771 未交付或该执行无归集记录（降级展示既有真实来源）')));
  else badges.push(aaCoverageBadge(uiText('E02 查询失败'), { tone: 'red' }, (e02.error && e02.error.message) || ''));
  const obs = ctx.obs;
  if (!obs || obs.state === 'loading') badges.push(aaCoverageBadge(uiText('观测查询中'), { tone: 'gray' }));
  else if (obs.state === 'ok' && obs.data) {
    [['usage', uiText('Token 用量')], ['logs', uiText('日志')], ['trace', 'Trace']].forEach(([k, label]) => {
      const sec = obs.data[k];
      const meta = OBS_STATE_META[(sec && sec.state) || 'unreachable'] || OBS_STATE_META.unreachable;
      badges.push(aaCoverageBadge(label + '·' + meta.label, meta, (sec && sec.detail) || meta.text));
    });
  } else if (obs.state === 'missing') badges.push(aaCoverageBadge(uiText('观测无记录'), { tone: 'gray' }, uiText('该执行未找到观测记录')));
  else badges.push(aaCoverageBadge(uiText('观测查询失败'), { tone: 'red' }, (obs && obs.error && obs.error.message) || ''));
  const cfg = ctx.cfg;
  if (!ctx.identity || ctx.identity.roundNo == null) badges.push(aaCoverageBadge(uiText('配置快照·无轮次记录'), { tone: 'gray' }, uiText('需求级来源，无法定位轮级配置快照（E01）')));
  else if (!cfg || cfg.state === 'loading') badges.push(aaCoverageBadge(uiText('配置快照查询中'), { tone: 'gray' }));
  else if (cfg.state === 'ok') {
    const n = ctx.cfgSnaps ? ctx.cfgSnaps.length : 0;
    badges.push(n ? aaCoverageBadge(uiText("配置快照·{0} 条", n), { tone: 'green' }, uiText('E01 执行开始留存快照（只读）'))
      : aaCoverageBadge(uiText('配置快照·无记录'), { tone: 'gray' }, uiText('该执行未留存配置快照，不回退当前配置')));
  } else if (cfg.state === 'missing') badges.push(aaCoverageBadge(uiText('配置快照·轮次不存在'), { tone: 'amber' }));
  else badges.push(aaCoverageBadge(uiText('配置快照查询失败'), { tone: 'red' }, (cfg.error && cfg.error.message) || ''));
  badges.push(ctx.tl
    ? (ctx.tl.degraded ? aaCoverageBadge(uiText('时间线·部分推导'), { tone: 'amber' }, uiText('部分时间数据由任务时间戳推导（事件证据缺失）'))
      : aaCoverageBadge(uiText('结构化时间线'), { tone: 'green' }))
    : aaCoverageBadge(uiText('纯文本报告'), { tone: 'gray' }, uiText('无结构化 timeline（旧版复盘文本原样保留）')));
  const ev = ctx.ev;
  if (!ev || ev.state === 'loading') badges.push(aaCoverageBadge(uiText('使用证据·未查询'), { tone: 'gray' }, uiText('展开「Skill 与知识库使用证据」按需查询')));
  else if (ev.state === 'ok') {
    const meta = RVE_STATE_META[(ev.data && ev.data.state) || 'unreachable'] || RVE_STATE_META.unreachable;
    badges.push(aaCoverageBadge(uiText("使用证据·{0}", meta.label), meta, (ev.data && ev.data.detail) || meta.text));
  } else badges.push(aaCoverageBadge(uiText('使用证据查询失败'), { tone: 'red' }, (ev.error && ev.error.message) || ''));
  return h('div', { 'data-aa-coverage': '1', style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:8px' },
    h('span', { class: 'dim', style: 'font-size:12px;flex:none' }, uiText('数据覆盖')), ...badges);
}

/* ---------- 执行统计（AC2：E02 优先 + 缺失降级 + 真实回落） ---------- */

/** E02 ok：角色 × 实例聚合表（活跃时间=区间并集口径直出，前端不二次计算）+ 合计 + 元信息 */
function aaE02StatsNode(stats) {
  const rows = stats.roles.filter(x => x && typeof x === 'object');
  const totals = (stats.totals && typeof stats.totals === 'object') ? stats.totals : {};
  const body = rows.map(r => [
    h('div', null,
      h('div', null, r.role || uiText('未知')),
      r.userId ? h('div', { class: 'mono', style: 'font-size:10.5px;color:var(--ink-3);word-break:break-all' }, r.userId) : null),
    h('span', { class: 'mono', style: 'font-size:11.5px' }, r.instance || '—'),
    h('span', { class: 'mono' }, rveDur(r.activeMs)),
    h('span', { class: 'mono' }, aaNum(r.modelCalls)),
    h('span', { class: 'mono' }, aaNum(r.totalTokens)),
    h('span', { class: 'mono' }, aaNum(r.toolCalls)),
    h('span', { class: 'mono' }, aaNum(r.failedToolCalls)),
  ]);
  body.push([
    h('span', { style: 'font-weight:600' }, uiText('合计')), h('span', { class: 'dim' }, '—'),
    h('span', { class: 'mono' }, rveDur(totals.activeMs)),
    h('span', { class: 'mono' }, aaNum(totals.modelCalls)),
    h('span', { class: 'mono' }, aaNum(totals.totalTokens)),
    h('span', { class: 'mono' }, aaNum(totals.toolCalls)),
    h('span', { class: 'mono' }, aaNum(totals.failedToolCalls)),
  ]);
  const nodes = [rveTable(['22%', '12%', '13%', '11%', '12%', '11%', '9%'],
    [uiText('角色'), uiText('实例'), uiText('活跃时间(并集)'), uiText('模型调用'), uiText('Token 总量'), uiText('工具调用'), uiText('失败')], body)];
  const metaBits = [uiText("计算版本：{0}", (stats.computeVersion || uiText('未知'))), uiText("来源：{0}", (stats.source || uiText('未知')))];
  if (stats.window) metaBits.push(uiText("归集窗口：{0} ~ {1}", fmtEvtTime(stats.window.from), fmtEvtTime(stats.window.to)));
  nodes.push(h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:6px;line-height:1.7' }, metaBits.join(' · ')));
  const reasons = (Array.isArray(stats.missingReasons) ? stats.missingReasons : []).filter(x => typeof x === 'string' && x);
  if (reasons.length) {
    nodes.push(h('div', { style: 'font-size:11.5px;color:var(--amber);margin-top:4px;line-height:1.7' },
      uiText("缺失说明：{0}", reasons.join('；'))));
  }
  return h('div', { 'data-aa-e02': 'ok' }, nodes);
}

/** 降级回落表（真实既有来源，绝不造数）：
    角色行 = timeline workers（累计执行时长口径）∪ 证据 roles（调用/失败/mcporter），同键合并；
    Token 合计 = 观测 usage sumExecUsage（既有口径，不叠加第二路）；无来源格显「未知」。 */
function aaFallbackStatsNode(ctx) {
  const workers = (ctx.tl && Array.isArray(ctx.tl.workers)) ? ctx.tl.workers : [];
  const evRows = (ctx.ev && ctx.ev.state === 'ok' && ctx.ev.data && Array.isArray(ctx.ev.data.roles)) ? ctx.ev.data.roles : [];
  const evByUser = new Map(), evByRole = new Map();
  evRows.forEach(r => {
    if (!r || typeof r !== 'object') return;
    if (r.userId) evByUser.set(String(r.userId), r);
    if (r.role) evByRole.set(String(r.role), r);
  });
  const merged = [];
  const seen = new Set();
  workers.forEach(w => {
    if (!w || typeof w !== 'object') return;
    const ev = evByUser.get(String(w.userId)) || evByRole.get(String(w.role)) || null;
    merged.push({ role: w.role, userId: w.userId, executeMs: w.executeMs, ev });
    seen.add(String(w.userId || '') + '|' + String(w.role || ''));
  });
  evRows.forEach(r => {
    const k = String(r.userId || '') + '|' + String(r.role || '');
    if (!seen.has(k)) merged.push({ role: r.role, userId: r.userId, executeMs: null, ev: r });
  });
  const nodes = [];
  if (merged.length) {
    const body = merged.map(m => [
      h('div', null,
        h('div', null, m.role || uiText('其它')),
        m.userId ? h('div', { class: 'mono', style: 'font-size:10.5px;color:var(--ink-3);word-break:break-all' }, m.userId) : null),
      h('span', { class: 'mono', title: uiText('复盘 timeline 累计执行时长口径（非 E02 区间并集）') }, rvFmtDur(m.executeMs)),
      h('span', { class: 'mono' }, rveNum(m.ev && m.ev.mcporterCalls)),
      h('span', { class: 'mono' }, rveNum(m.ev && m.ev.failedCalls)),
      h('span', { class: 'mono dim' }, uiText('未知')),
      h('span', { class: 'mono dim' }, uiText('未知')),
    ]);
    nodes.push(rveTable(['24%', '16%', '15%', '12%', '13%', '10%'],
      [uiText('角色'), uiText('活跃时间¹'), uiText('工具调用²'), uiText('失败²'), 'Token', uiText('模型调用')], body));
  } else {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无分角色统计。')));
  }
  const usage = (ctx.obs && ctx.obs.state === 'ok' && ctx.obs.data && ctx.obs.data.usage
    && ctx.obs.data.usage.state === 'ok' && Array.isArray(ctx.obs.data.usage.data))
    ? sumExecUsage(ctx.obs.data.usage.data) : null;
  nodes.push(h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:6px;line-height:1.7' },
    uiText("Token 合计（观测口径）：{0}", (usage
      ? uiText("总 {0} · 输入 {1} · 输出 {2} · 缓存命中 {3}", usage.total, usage.input, usage.output, usage.cached)
      : uiText('未知（观测用量缺失）')))));
  if (merged.length) nodes.push(h('div', { class: 'hint', style: 'margin-top:6px' },
    uiText('¹ 复盘时间线中的累计时长。² 展开使用证据后可查看工具调用次数。')));
  return h('div', { 'data-aa-e02': 'fallback' }, nodes);
}

/** 执行统计段：E02 优先；missing → 明确降级提示 + 真实回落；error → 中文 detail + 局部重试 */
function aaStatsNode(ctx, retryE02) {
  const e02 = ctx.e02;
  if (e02 && e02.state === 'ok' && aaValidE02(e02.data)) return aaE02StatsNode(e02.data);
  const nodes = [];
  if (e02 && e02.state === 'error') {
    nodes.push(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
      uiText("E02 执行统计查询失败：{0} ", ((e02.error && e02.error.message) || uiText('未知错误'))),
      h('button', { class: 'btn sm', type: 'button', onclick: () => retryE02() }, icon('hd-refresh', 14), uiText('重试'))));
  } else {
    nodes.push(h('details', { 'data-aa-degraded': '1', class: 'review-stat-note' },
      h('summary', null, uiText('暂未汇总，以下数据来自实时观测和复盘记录。')),
      h('p', null, uiText('E02 执行统计不可用。未找到与本次执行唯一匹配的统计记录（REQ-2026-1771）。'))));
  }
  nodes.push(aaFallbackStatsNode(ctx));
  return h('div', null, nodes);
}

/* ---------- 观测详情（复用既有观测段组件，无字段/样式分叉） ---------- */

/** 日志异常摘要（纯渲染，无保态副作用——不注册 obsLogsActiveArea，避免抽屉/详情页双日志区互相覆盖）：
    span 错误层（obsErrGroups）优先，空则回落层（obsFallbackEntries）；≤3 条去重条目；
    双空且 ok → 「无异常」；全量日志经只读深链直达任务观测页签 */
function aaLogsSummary(rows, req, taskId, obsLink) {
  let groups = [], fallback = [];
  try {
    groups = obsErrGroups(rows);
    if (!groups.length) fallback = obsFallbackEntries(req, taskId);
  } catch (e) { groups = []; fallback = []; }
  const useSpan = groups.length > 0;
  const entries = useSpan
    ? groups.slice(0, 3).map(g => ({ kind: g.kind, count: g.count, time: g.lastTime, msg: g.firstRow.errorMessage }))
    : fallback.slice(0, 3).map(f => ({ kind: OBS_ERR_KIND_LABEL[f.kind] || f.kind, count: 1, time: f.time, msg: f.message }));
  const nodes = [];
  if (entries.length) {
    entries.forEach(e => {
      const msg = e.msg == null ? uiText('（无错误消息）') : String(e.msg);
      nodes.push(h('div', { style: 'display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;padding:4px 0;border-bottom:1px dashed var(--line);font-size:12px' },
        badge(e.kind, 'red'),
        h('span', { class: 'mono', style: 'flex:none' }, uiText("发生 {0} 次", e.count)),
        h('span', { class: 'dim', style: 'flex:none' }, uiText("最近 {0}", fmtReqTime(e.time))),
        h('span', { style: 'flex:1;min-width:0;word-break:break-all;color:var(--ink2)', title: msg.slice(0, 2000) },
          msg.length > 200 ? msg.slice(0, 200) + '…' : msg)));
    });
  } else {
    nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;padding:6px 0' }, badge(uiText('无异常'), 'green')));
  }
  if (obsLink) {
    nodes.push(h('div', { style: 'margin-top:6px' },
      h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读直达任务观测页签（全量日志/事件/Trace）'),
        onclick: () => navigate(obsLink) }, icon('hd-inspect', 14), uiText('查看全量日志与事件'))));
  }
  return h('div', null, nodes);
}

/** 观测详情段：快段（binding/window/Token 用量）+ 日志摘要 + Trace 胶囊——全部既有组件复用 */
function aaObservationNode(dto, req, taskId, obsLink) {
  const logsSec = dto && dto.logs;
  return h('div', null,
    ...renderExecObservationFast(dto),
    obsSectionBlock(uiText('日志'), logsSec,
      data => aaLogsSummary(data, req, taskId, obsLink), null,
      (logsSec && logsSec.state !== 'ok') ? h('div', null, obsProgressNode(req, taskId)) : null),
    obsTraceSectionBlock(dto && dto.trace, taskId));
}

/* ---------- 配置快照（E01）与版本对比入口（AC6） ---------- */

/** 配置版本对比只读弹层：左=当前执行快照；右=显式选择对比执行（轮次/尝试）后加载快照卡并排 +
    成员级差异清单（aaConfigDiff 纯函数）。全程 GET，零写请求；无自动选择（不静默跳最新） */
function aaOpenConfigCompare(req, identity, currentSnaps) {
  const rightHost = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('请选择对比执行（轮次/尝试）')));
  const diffHost = h('div', null);
  const leftCol = h('div', { style: 'flex:1;min-width:260px' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' },
      uiText("当前执行：第 {0} 轮 · 第 {1} 次尝试", identity.roundNo, identity.attempt)),
    ...currentSnaps.map(s => configSnapshotCard(s, {})));
  const rightCol = h('div', { style: 'flex:1;min-width:260px' }, rightHost);
  const dlg = modal({
    title: uiText('配置版本对比（只读）'), width: 1080,
    body: [
      h('div', { class: 'hint', style: 'font-size:12px;margin-bottom:8px' },
        uiText('对比两次执行的团队配置快照（E01 留存记录）；缺失字段显「未知」，不回退当前配置，不发起任何写请求。')),
      h('div', { style: 'display:flex;gap:12px;flex-wrap:wrap;align-items:flex-start' }, leftCol, rightCol),
      diffHost,
    ],
    footer: [h('button', { class: 'btn', type: 'button', onclick: () => dlg.close() }, uiText('关闭'))],
  });
  const roundsEnt = aaSeg('rounds:' + req.id);
  const stats = roundsEnt && roundsEnt.state === 'ok' ? roundsEnt.data : null;
  const rounds = (stats && stats.rounds) || [];
  if (!rounds.length) {
    rightHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无轮次记录，无法选择对比执行')));
    return;
  }
  const picker = aaExecutionPicker(stats, picked => {
    rightHost.replaceChildren(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px' },
      spinner(), uiText('配置快照加载中…')));
    diffHost.replaceChildren();
    const ent = aaLoad('cfg:' + req.id + ':' + picked.roundNo,
      () => API.getRequirementRoundConfigSnapshots(req.id, picked.roundNo));
    ent.promise.then(() => {
      if (!rightHost.isConnected) return;
      const cur = aaSeg('cfg:' + req.id + ':' + picked.roundNo);
      if (!cur || cur.state !== 'ok') {
        rightHost.replaceChildren(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("对比执行配置快照加载失败：{0}", ((cur && cur.error && cur.error.message) || uiText('未知错误')))));
        return;
      }
      const snaps = (cur.data.snapshots || []).filter(s => s && String(s.teamTaskId) === String(picked.taskId));
      rightHost.replaceChildren(
        h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' },
          uiText("对比执行：第 {0} 轮 · 第 {1} 次尝试", picked.roundNo, picked.attempt)),
        ...(snaps.length ? snaps.map(s => configSnapshotCard(s, {}))
          : [h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('该执行无配置快照记录（历史执行未留存快照）'))]));
      const diffs = aaConfigDiff(currentSnaps, snaps);
      diffHost.replaceChildren(h('div', { style: 'margin-top:12px' },
        rvSecTitle(uiText('成员级差异（配置声明优先）'), 'hd-compare'),
        diffs.length
          ? rveTable(['22%', '18%', '30%', '30%'], [uiText('成员'), uiText('字段'), uiText('当前执行'), uiText('对比执行')],
              diffs.map(d => [h('span', null, d.name), h('span', null, d.field),
                h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, d.left),
                h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, d.right)]))
          : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('两侧配置无成员级差异（或无成员证据，不虚构）'))));
    });
  });
  rightHost.replaceChildren(
    h('div', { class: 'dim', style: 'font-size:12.5px;margin-bottom:6px' }, uiText('请选择对比执行（轮次/尝试），不会自动选择最新轮次')),
    picker);
}

/* ---------- 角色定位（AC3：子任务 / 观测记录 / Skill 证据，只读直达） ---------- */

/** 角色行集合：timeline workers ∪ 证据 roles（同键去重）；节点按 role 归属（timeline nodes） */
function aaRoleRows(ctx) {
  const out = [];
  const seen = new Set();
  const push = (role, userId) => {
    const k = String(userId || '') + '|' + String(role || '');
    if (!role || seen.has(k)) return;
    seen.add(k);
    out.push({ role, userId });
  };
  ((ctx.tl && ctx.tl.workers) || []).forEach(w => push(w && w.role, w && w.userId));
  const evRows = (ctx.ev && ctx.ev.state === 'ok' && ctx.ev.data && ctx.ev.data.roles) || [];
  evRows.forEach(r => push(r && r.role, r && r.userId));
  return out;
}

function aaRoleLinksNode(ctx, projectId, evidenceDetails) {
  const rows = aaRoleRows(ctx);
  if (!rows.length) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无角色数据（复盘时间线与使用证据均缺失）'));
  }
  if (projectId == null) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('项目归属未知，无法生成只读定位链接（不虚构路径）'));
  }
  const nodes = (ctx.tl && Array.isArray(ctx.tl.nodes)) ? ctx.tl.nodes : [];
  const list = h('div', { class: 'stack', style: 'gap:6px' });
  rows.forEach(({ role, userId }) => {
    const subNodes = nodes.filter(n => n && n.role === role && n.subTaskId).slice(0, 3);
    const links = [];
    subNodes.forEach(n => {
      links.push(h('button', { class: 'btn sm ghost', type: 'button',
        title: uiText("只读直达子任务回放：{0}", (n.title || n.subTaskId)),
        onclick: () => navigate(aaObsLink(projectId, ctx.reqCode, ctx.identity, 'replay', n.subTaskId)) },
        icon('hd-inspect', 13), uiText("子任务·{0}", (n.title || n.subTaskId))));
    });
    if (!subNodes.length) {
      links.push(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读直达该执行的子任务回放'),
        onclick: () => navigate(aaObsLink(projectId, ctx.reqCode, ctx.identity, 'replay')) },
        icon('hd-inspect', 13), uiText('子任务回放')));
    }
    links.push(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('只读直达该执行的任务观测（用量/日志/Trace/事件）'),
      onclick: () => navigate(aaObsLink(projectId, ctx.reqCode, ctx.identity, 'task')) },
      icon('hd-chart', 13), uiText('观测记录')));
    links.push(h('button', { class: 'btn sm ghost', type: 'button', title: uiText('展开本页 Skill 与知识库使用证据区（只读）'),
      onclick: () => {
        if (evidenceDetails && evidenceDetails.isConnected) {
          evidenceDetails.open = true;
          evidenceDetails.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
      } }, icon('book', 13), uiText('Skill 证据')));
    list.append(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
      badge(role, 'gray'),
      userId ? h('span', { class: 'mono dim', style: 'font-size:10.5px;word-break:break-all' }, userId) : null,
      ...links));
  });
  return list;
}

/* ---------- 共享「Agent 分析」区块入口 ---------- */

/** success 复盘共享区块（reviewReportBlock success 分支唯一委托入口）：
    - 无 teamTaskId 旧复盘：仅报告正文节点（与基线逐字节一致，零新增 DOM）；
    - 有 teamTaskId：报告正文 + 执行分析扩展区（身份/覆盖/统计/观测/配置/角色定位/版本对比）+ 证据区。
    报告正文立即渲染（不等网络）；各分析段独立懒加载、失败隔离 + 局部重试（AC5）；
    全链路只读 GET，无任何写请求、无任何复盘触发按钮。 */
function agentAnalysisBlock(rv, req, opts) {
  const report = aaReportBody(rv);
  if (!rv.teamTaskId) return report.node; // 旧复盘零新增 DOM（基线语义）

  const reqCode = req.id;
  const reviewTaskId = String(rv.teamTaskId);
  let tlNode = report.tlNode;
  const tl = report.tl;

  const root = h('div', { 'data-agent-analysis': '1', 'data-aa-task': reviewTaskId });
  const identityHost = h('div', { 'data-aa-identity-host': '1' });
  const coverageHost = h('div', null);
  const statsHost = h('div', null);
  const obsHost = h('div', null);
  const configHost = h('div', null);
  const roleHost = h('div', null);
  const analysisHost = h('div', { 'data-aa-analysis': '1', style: 'margin-top:14px;border-top:1px dashed var(--line);padding-top:10px' },
    rvSecTitle(uiText('Agent 分析 · 单次执行'), 'hd-inspect'),
    identityHost, coverageHost,
    h('div', { style: 'margin-top:10px' }, statsHost),
    h('div', { style: 'margin-top:10px' }, obsHost),
    h('div', { style: 'margin-top:10px' }, configHost),
    h('div', { style: 'margin-top:10px' }, roleHost));

  /* 执行级上下文：identity 匹配/选定后确定 analysisTaskId；失配等待显式选择（AC4） */
  let identity = null;          // { roundNo, attempt, channel, round, attemptRow } | null（需求级）
  let analysisTaskId = reviewTaskId;
  let picked = false;
  let identityResolved = false;
  let cfgSnaps = null;          // 当前执行（尝试级过滤后）快照
  let projectId = req.projectId != null ? req.projectId : null;
  let evidenceRows = null;

  const segKey = {
    obs: () => 'obs:' + reqCode + ':' + analysisTaskId,
    e02: () => 'e02:' + reqCode + ':' + analysisTaskId,
    cfg: () => 'cfg:' + reqCode + ':' + (identity ? identity.roundNo : ''),
  };
  const e02Loader = () => API.getRequirementExecutionStats(reqCode, analysisTaskId)
    .then(result => aaExecutionStats(result, analysisTaskId));
  const ctx = () => ({
    reqCode, identity, tl, tlNode,
    obs: aaSeg(segKey.obs()), e02: aaSeg(segKey.e02()), cfg: identity ? aaSeg(segKey.cfg()) : null,
    cfgSnaps, ev: aaSeg('ev:' + rv.id),
  });

  function paintCoverage() { coverageHost.replaceChildren(aaCoverageNode(ctx())); }
  function paintStats() {
    statsHost.replaceChildren(h('div', null,
      rvSecTitle(uiText('执行统计'), 'hd-chart'),
      aaStatsNode(ctx(), () => {
        const ent = aaReload(segKey.e02(), e02Loader);
        ent.promise.then(() => { if (root.isConnected) { paintStats(); paintCoverage(); } });
      })));
  }
  function paintObs() {
    const ent = aaSeg(segKey.obs());
    if (!ent || ent.state === 'loading') {
      obsHost.replaceChildren(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px' },
        spinner(), uiText('观测数据加载中…')));
      return;
    }
    if (ent.state !== 'ok') {
      obsHost.replaceChildren(h('div', null,
        rvSecTitle(uiText('观测详情'), 'hd-inspect'),
        h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("观测查询失败：{0} ", ((ent.error && ent.error.message) || uiText('未知错误'))),
          h('button', { class: 'btn sm', type: 'button', onclick: () => loadObs(true) }, icon('hd-refresh', 14), uiText('重试')))));
      return;
    }
    aaProjectId(req).then(pid => {
      if (!root.isConnected) return;
      projectId = pid;
      const link = pid != null ? aaObsLink(pid, reqCode, identity, 'task') : null;
      obsHost.replaceChildren(h('div', null,
        rvSecTitle(uiText('观测详情'), 'hd-inspect'),
        aaObservationNode(ent.data, req, analysisTaskId, link)));
      paintRoles();
    });
  }
  function paintConfig() {
    const ent = identity ? aaSeg(segKey.cfg()) : null;
    const nodes = [rvSecTitle(uiText('配置快照（E01）'), 'hd-capture')];
    if (!identity || identity.roundNo == null) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无轮次记录，无法定位轮级配置快照（E01）；不回退当前配置')));
      configHost.replaceChildren(h('div', null, nodes));
      return;
    }
    if (!ent || ent.state === 'loading') {
      nodes.push(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px' },
        spinner(), uiText('配置快照加载中…')));
      configHost.replaceChildren(h('div', null, nodes));
      return;
    }
    if (ent.state !== 'ok') {
      const st = ent.error && ent.error.status;
      const retryable = !(st === 403 || st === 404 || st === 400);
      nodes.push(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
        (st === 403 ? uiText('无权限查看该需求配置快照（请联系管理员开通项目权限）')
          : st === 404 ? uiText('该轮次不存在（请重新选择执行）')
          : uiText("配置快照加载失败：{0}", ((ent.error && ent.error.message) || uiText('未知错误')))),
        retryable ? h('button', { class: 'btn sm', type: 'button', style: 'margin-left:8px', onclick: () => loadConfig(true) }, uiText('重试')) : null));
      configHost.replaceChildren(h('div', null, nodes));
      return;
    }
    cfgSnaps = (ent.data.snapshots || []).filter(s => s && String(s.teamTaskId) === String(analysisTaskId));
    if (!cfgSnaps.length) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px' },
        uiText('该执行暂无配置快照记录（历史执行未留存快照，不回退当前配置）')));
    } else {
      nodes.push(h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
        ...cfgSnaps.map(s => configSnapshotCard(s, {}))));
      // AC6：版本对比入口仅在当前执行存在 E01 快照时渲染（缺 E01 → 隐藏，无死链）
      nodes.push(h('div', { style: 'margin-top:8px' },
        h('button', { class: 'btn sm', type: 'button', 'data-aa-config-compare': '1',
          title: uiText('只读对比另一执行的团队配置快照（E01）'),
          onclick: () => aaOpenConfigCompare(req, identity, cfgSnaps) },
          icon('hd-compare', 14), uiText('配置版本对比'))));
    }
    nodes.push(h('div', { class: 'hint', style: 'font-size:11px;margin-top:6px' },
      uiText('快照为执行开始时点的留存记录（只读），不随当前配置变化；缺失字段显示「未知」。')));
    configHost.replaceChildren(h('div', null, nodes));
    paintCoverage();
  }
  function paintRoles() {
    roleHost.replaceChildren(h('div', null,
      rvSecTitle(uiText('角色定位（只读直达）'), 'tasks'),
      aaRoleLinksNode(ctx(), projectId, evidenceDetails)));
  }
  function paintIdentity() {
    if (!identityResolved) {
      identityHost.replaceChildren(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;font-size:13px' },
        spinner(), uiText('执行身份匹配中…')));
      return;
    }
    if (identity === null && aaSeg('rounds:' + reqCode) && aaSeg('rounds:' + reqCode).state === 'ok'
      && aaSeg('rounds:' + reqCode).data.roundCount > 0) {
      // 失配（AC4）：提示 + 选择器，等待显式选择；分析段不加载、不静默跳最新轮次
      const stats = aaSeg('rounds:' + reqCode).data;
      identityHost.replaceChildren(h('div', { 'data-aa-unmatched': '1' },
        h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("未匹配到原团队任务执行：复盘记录 teamTaskId（{0}）在该需求轮次记录中无对应尝试。请选择要分析的执行（不会自动跳转到最新轮次）；上方报告正文仍属本复盘记录。", reviewTaskId)),
        aaExecutionPicker(stats, p => {
          identity = p; analysisTaskId = String(p.taskId); picked = true;
          root.setAttribute('data-aa-task', analysisTaskId);
          paintIdentity(); loadAnalysisSegs();
        })));
      statsHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('选定执行后加载执行统计')));
      obsHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('选定执行后加载观测详情')));
      configHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('选定执行后加载配置快照')));
      roleHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('选定执行后加载角色定位')));
      coverageHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12px;margin-top:8px' }, uiText('数据覆盖：选定执行后展示各来源可用性')));
      return;
    }
    identityHost.replaceChildren(aaIdentityNode(identity, analysisTaskId, picked));
  }

  function loadObs(retry) {
    const loader = () => API.getExecObservation(reqCode, analysisTaskId, undefined, { timeoutMs: 35000 });
    const ent = retry ? aaReload(segKey.obs(), loader) : aaLoad(segKey.obs(), loader);
    paintObs();
    ent.promise.then(() => { if (root.isConnected) { paintObs(); paintStats(); paintCoverage(); } });
  }
  function loadConfig(retry) {
    if (!identity || identity.roundNo == null) { paintConfig(); return; }
    const loader = () => API.getRequirementRoundConfigSnapshots(reqCode, identity.roundNo);
    const ent = retry ? aaReload(segKey.cfg(), loader) : aaLoad(segKey.cfg(), loader);
    paintConfig();
    ent.promise.then(() => { if (root.isConnected) { paintConfig(); paintCoverage(); } });
  }
  function loadE02(retry) {
    const ent = retry ? aaReload(segKey.e02(), e02Loader) : aaLoad(segKey.e02(), e02Loader);
    paintStats();
    ent.promise.then(() => { if (root.isConnected) { paintStats(); paintCoverage(); } });
  }
  function loadAnalysisSegs() {
    paintIdentity(); paintCoverage();
    loadObs(false); loadE02(false); loadConfig(false); paintRoles();
  }

  /* 证据区（执行级缓存）：到达后 tlNode 原位替换 + 统计/角色/覆盖更新（基线挂接语义保留） */
  const evidenceDetails = reviewEvidenceSection(rv, rows => {
    evidenceRows = rows;
    if (tlNode && tlNode.isConnected && Array.isArray(rows)) {
      const next = renderReviewTimeline(tl, rows);
      tlNode.replaceWith(next);
      tlNode = next;
    }
    if (root.isConnected) { paintStats(); paintRoles(); paintCoverage(); }
  });

  root.append(report.node, analysisHost, evidenceDetails);

  /* 身份解析：round-stats 匹配 teamTaskId（AC4）；需求级（roundCount=0）直接执行级分析 */
  paintIdentity();
  coverageHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12px;margin-top:8px' }, uiText('数据覆盖：执行身份匹配中…')));
  const roundsEnt = aaRounds(reqCode);
  roundsEnt.promise.then(() => {
    if (!root.isConnected) return;
    const cur = aaSeg('rounds:' + reqCode);
    if (!cur || cur.state !== 'ok') {
      identityHost.replaceChildren(h('div', null,
        h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("轮次数据加载失败：{0} ", ((cur && cur.error && cur.error.message) || uiText('未知错误'))),
          h('button', { class: 'btn sm', type: 'button', onclick: () => {
            const e2 = aaReload('rounds:' + reqCode, () => API.getRequirementRoundStats(reqCode));
            paintIdentity();
            e2.promise.then(() => { if (root.isConnected) resolveIdentity(); });
          } }, uiText('重试'))),
        h('div', { class: 'hint', style: 'font-size:12px;margin-top:4px' }, uiText("任务 {0}（报告正文不受影响）", reviewTaskId))));
      return;
    }
    resolveIdentity();
  });
  function resolveIdentity() {
    const cur = aaSeg('rounds:' + reqCode);
    const stats = cur && cur.state === 'ok' ? cur.data : null;
    identityResolved = true;
    if (!stats || !stats.roundCount) {
      identity = null; // 需求级（无轮次行）：taskId 取自复盘记录
      paintIdentity(); loadAnalysisSegs();
      return;
    }
    const m = aaMatchExecution(stats, reviewTaskId);
    if (m) {
      identity = m; analysisTaskId = reviewTaskId; picked = false;
      paintIdentity(); loadAnalysisSegs();
    } else {
      identity = null;
      paintIdentity(); // 失配 → 提示选择（AC4），分析段等待显式选择
    }
  }
  /* 项目归属兜底（链接深链需要；req.projectId 缺失时一次只读反查） */
  if (projectId == null) {
    aaProjectId(req).then(pid => { if (root.isConnected) { projectId = pid; paintRoles(); } });
  }
  return root;
}
