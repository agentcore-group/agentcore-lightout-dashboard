/* ============================================================
   视图：需求管理 · 执行观测（自 views-requirements.js 物理拆分，2026-12-24）
   包含：观测面板
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

/* ==================== REQ-2026-1558：任务执行观测面板（设计 §4/§6） ==================== */

/** 观测五状态徽标 + fallback 文案（设计 §6.1 逐字锁定；后端 detail 优先展示，缺失时前端 fallback 与之逐字一致）。
    仅 state=expired 才显示「已过期」（后端判定权威，前端绝不自行按时间推断）；ok 数据直出无提示。
    色调：正常绿 / 已过期·暂无记录灰（中性历史态）/ 未配置·连接异常琥珀（可恢复）/ 权限不足红（需管理员介入） */
const OBS_STATE_META = {
  ok:           { label: uiText('正常'),     tone: 'green', text: '' },
  expired:      { label: uiText('已过期'),   tone: 'gray',  text: uiText('日志已过期：原环境日志已超出 SLS 保留期被自然清理；已保存的结果与用量仍可查看') },
  empty:        { label: uiText('暂无记录'), tone: 'gray',  text: uiText('暂无记录：原环境中未找到该任务的日志或用量（采集尽力而为，在途/刚结束任务请稍后查看）') },
  unconfigured: { label: uiText('未配置'),   tone: 'amber', text: uiText('未配置：原工作空间观测未配置或凭证缺失，请联系管理员配置共享凭证或导入原团队') },
  forbidden:    { label: uiText('权限不足'), tone: 'red',   text: uiText('权限不足：当前凭证缺少原环境日志读取权限，请联系管理员授予 SLS 读权限') },
  unreachable:  { label: uiText('连接异常'), tone: 'amber', text: uiText('连接异常：无法连接原环境观测服务，请稍后重试（不会自动改查当前环境）') },
};

/** 用量未知 tooltip：逐字沿用列表 tokens 行既有文案（REQ-2026-1509/1546 口径），不另造一套 */
const OBS_USAGE_NULL_TIP = uiText('暂无用量数据：该执行未采集到 token 用量（采集尽力而为，失败或超出日志可查窗口时不造数）；单兵执行无用量记录时同样显 —');

/** 观测数值展示：仅有限数字直出，其余一律「—」（U+2014）——未知用量绝不硬编码 0（AC5） */
function obsNum(v) { return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : '—'; }

/** usage 段数据表（ExecUsageItem 六字段，1509/1546 拆分口径不变）：合计行 + 逐模型明细；
    cached 为 input 的缓存命中子集，仅拆分展示不重复计入总量（与 teamTaskBlock 同口径） */
function obsUsageTable(items) {
  const rows = (items || []).filter(u => u && typeof u === 'object');
  const sum = sumExecUsage(rows);
  return h('div', { class: 'obs-usage record-list' },
    sum && h('div', { style: 'display:flex;gap:8px;align-items:baseline;flex-wrap:wrap;margin-bottom:6px;font-size:12.5px' },
      h('span', { class: 'dim' }, uiText('合计')),
      h('span', { class: 'mono' }, String(sum.total)),
      h('span', { class: 'dim', style: 'font-size:11.5px' },
        uiText("输入 {0} / 输出 {1} / 缓存命中 {2}", String(sum.input), String(sum.output), String(sum.cached)))),
    table({
      cols: [
        { label: uiText('模型') }, { label: uiText('提供商') },
        { label: uiText('输入'), w: '80px', cls: 'mono' }, { label: uiText('输出'), w: '80px', cls: 'mono' },
        { label: uiText('缓存命中'), w: '80px', cls: 'mono' }, { label: uiText('总量'), w: '80px', cls: 'mono' },
      ],
      rows,
      render: u => [u.model || '—', u.provider || '—',
        obsNum(u.inputTokens), obsNum(u.outputTokens), obsNum(u.cachedInputTokens), obsNum(u.totalTokens)],
      empty: uiText('暂无用量记录'),
    }));
}

/* ==================== REQ-2026-1678：日志区异常摘要与按需展开（设计 §1.6/§3/§4/§5） ====================
   唯一契约：docs/design/2026-12-21-req-2026-1678-observation-error-summary.md。
   错误数据源 = ObservationLogItem additive 五可选字段（isError/errorKind/errorMessage/errorStage/rawAttributes，
   后端 §1.4 契约）；缺失/null 一律按「无该信息」渲染，绝不造错、绝不抛错（旧后端缺键视同非错误）。 */

/** 日志区保态宿主（设计 §5.1 冻结）：模块级内存态，taskId 键控（spFilter / reqCapsuleOpenKeys 先例）；
    不落 localStorage/URL（1591 L9 不持久化口径保留）；浏览器整页刷新即重置。
    view='summary'|'full'；page/pageSize 为全量视图分页态（默认值即 1591 口径）；
    expanded 键：摘要=错误签名，全量=行标识 time|service|spanName。 */
let obsLogsViewState = { taskId: null, view: 'summary', page: 1, pageSize: 10, expanded: new Set() };

/** 模块级 tt 缓存（设计 §4.7）：写入点仅两处既有拉取——Views.reqDetail 初始 teamTask 成功与
    scheduleTeamTaskPoll 每拍成功（顺带赋值，零新增请求；失败路径不写，保留上一拍已知值）。
    读取守卫：仅 taskId 与当前 obsTaskId 一致才消费（绝不拿别的任务进度冒充）。
    D3 返修（QA round2）：两处写入点成功后调 obsNotifyTtCacheWritten，对「缓存未知时首绘」的
    同 taskId 摘要做一次性纠偏重渲染（首绘竞态兜底；已知首绘不触发，轮询不逐拍更新摘要）。 */
let obsTtCache = { taskId: null, tt: null };

/** D3 返修：当前已绘日志区（摘要/非 ok 回落块）渲染入口登记——obsLogsDataArea/obsLogsNonOkBlock
    构建时记录 {taskId, host, render, cacheKnownAtDraw}（首绘时 tt 缓存是否已知）。
    同一时刻仅一个日志区在绘（ok 双视图宿主 XOR 非 ok 回落块），单槽登记即可。 */
let obsLogsActiveArea = null;

/** D3 一次性纠偏（仅两处既有 tt 缓存写入点成功后调用，零新增请求/定时器）：
    当前摘要「首绘时缓存未知」＋taskId 匹配＋宿主仍在页 → 复用其 render 闭包局部重渲染一次，
    随后置 cacheKnownAtDraw=true（一次性：后续轮询拍不再重渲染——§4.7 进展快照语义不变，
    轮询不逐拍更新摘要；保态宿主不变——render 读模块级 obsLogsViewState，page/pageSize/展开态保持）。
    已知首绘（含刷新/重试/终态重绘）不触发；taskId 不匹配/宿主已卸载 → no-op。 */
function obsNotifyTtCacheWritten() {
  const a = obsLogsActiveArea;
  if (!a || a.cacheKnownAtDraw) return;
  if (a.taskId !== obsTtCache.taskId) return;
  if (!a.host || !a.host.isConnected) return;
  a.cacheKnownAtDraw = true;
  a.render();
}

/** 保态读写入口（设计 §5.1 重置规则）：taskId 与当前观测任务不一致 → 整体重置为默认并写入新 taskId；
    同 taskId 的任何面板重建（刷新成功/失败/重试/终态重绘/重进详情）不重置 */
function obsLogsStateFor(taskId) {
  if (obsLogsViewState.taskId !== taskId) {
    obsLogsViewState = { taskId, view: 'summary', page: 1, pageSize: 10, expanded: new Set() };
  }
  return obsLogsViewState;
}

/** 行标识（设计 §4.3）：time|service|spanName，跨刷新稳定；全量视图错误行展开态键与阅读锚点共用 */
function obsRowKey(x) {
  return String((x && x.time) || '') + '|' + String((x && x.service) || '') + '|' + String((x && x.spanName) || '');
}

/** 错误消息归一化（设计 §1.6 冻结口径，确定性、纯前端）：trim＋连续空白折叠 → ULID 掩码 → UUID 掩码
    → ISO 时间掩码 → ≥4 位长数字掩码（短数字如 403/500 保留——错误分类语义） */
function obsErrNorm(s) {
  return String(s || '').trim().replace(/\s+/g, ' ')
    .replace(/\b[0-9A-HJKMNP-TV-Z]{26}\b/g, '<id>')
    .replace(/\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g, '<id>')
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g, '<time>')
    .replace(/\b\d{4,}\b/g, '<n>');
}

/** 去重签名（设计 §1.6）：errorKind + 归一化 errorMessage；回落条目同构（kind + 归一化消息） */
function obsErrSig(x) { return ((x && x.errorKind) || 'unknown') + '|' + obsErrNorm((x && x.errorMessage) || ''); }

/** 回落条目 kind → 中文徽标标签（设计 §4.2：阻塞/子任务异常/任务失败/执行错误） */
const OBS_ERR_KIND_LABEL = { blocked: uiText('阻塞'), stalled: uiText('子任务异常'), failed: uiText('任务失败'), agent_error: uiText('执行错误') };

/** span 错误行按签名分组（设计 §1.6）：仅 isError===true 入组（缺失/false 一律非错误，绝不造错）；
    count=组内行数（当前返回日志窗 ≤200 条口径，非全历史总量）；lastTime=组内最大 time（Date.parse 防御无效值）；
    firstRow=组内最新行（rows 最新在前，即组内首行，用于原始文本/上下文展开）。
    排序：lastTime 倒序 → count 倒序 → 签名字典序（确定性 tie-break） */
function obsErrGroups(rows) {
  const map = new Map();
  (rows || []).forEach(x => {
    if (!x || x.isError !== true) return;
    const sig = obsErrSig(x);
    let g = map.get(sig);
    if (!g) {
      g = { sig, kind: x.errorKind || 'unknown', count: 0, lastTime: null, lastTs: -Infinity, firstRow: x };
      map.set(sig, g);
    }
    g.count += 1;
    const ts = Date.parse(x.time);
    if (Number.isFinite(ts) && ts > g.lastTs) { g.lastTs = ts; g.lastTime = x.time; }
  });
  const list = Array.from(map.values());
  list.sort((a, b) => (b.lastTs - a.lastTs) || (b.count - a.count) || (a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0));
  return list;
}

/** 回落链（设计 §3，错误属性缺失/非 ok 时承接；逐项可得性已经设计核实）：
    ① tt.status='blocked' → kind=blocked，message=blockedReason（null 回落默认文案，与 teamTaskBlock 既有口径逐字同源），
       time=blockedAt，stage=最新 updatedAt 的 blocked 子任务 stage；
    ② tt.stalledSubtasks 逐条 → kind=stalled，message=reason（空回落「执行异常」，与既有预警口径同源），
       time=referenceAt，stage=按 subTaskId 匹配子任务 stage；
    ③ tt.status='failed' → kind=failed，message=「团队任务执行失败」（不虚构细节），time=null（DTO 无失败时刻，显「—」不冒充）；
    ④ 时间线 agent_error 仅 payload.taskId===obsTaskId 精确匹配才采用（不可归属即不造错；单兵 agent_task.error 不采用——通道不匹配）。
    tt 缓存缺失/taskId 不匹配 → 跳过 tt 信号；req.events 缺失 → 跳过事件信号。
    同签名去重后按 time 倒序（null 排最后）→ kind 字典序 → 签名字典序排序；返回全量列表（调用方截取 ≤3）。
    绝不造错、绝不抛错：任何异常由调用方 try/catch 降级为空，不得影响用量/Trace 段与面板外壳。 */
function obsFallbackEntries(req, taskId) {
  const out = [];
  const tt = (obsTtCache.taskId === taskId) ? obsTtCache.tt : null;
  const subTasks = (tt && Array.isArray(tt.subTasks)) ? tt.subTasks : [];
  if (tt && typeof tt === 'object') {
    if (tt.status === 'blocked') {
      let stage = null, bestTs = -Infinity;
      subTasks.forEach(s => {
        if (!s || s.status !== 'blocked') return;
        const ts = Date.parse(s.updatedAt);
        if (Number.isFinite(ts) && ts > bestTs) { bestTs = ts; stage = s.stage || null; }
      });
      out.push({ kind: 'blocked', message: tt.blockedReason || uiText('团队任务等待人工介入'), time: tt.blockedAt || null, stage, source: 'tt' });
    }
    (Array.isArray(tt.stalledSubtasks) ? tt.stalledSubtasks : []).forEach(s => {
      if (!s || typeof s !== 'object') return;
      const match = subTasks.find(x => x && x.subTaskId === s.subTaskId);
      out.push({ kind: 'stalled', message: s.reason || uiText('执行异常'), time: s.referenceAt || null, stage: (match && match.stage) || null, source: 'tt' });
    });
    if (tt.status === 'failed') {
      out.push({ kind: 'failed', message: uiText('团队任务执行失败'), time: null, stage: null, source: 'tt' });
    }
  }
  ((req && req.events) || []).forEach(ev => {
    if (!ev || ev.type !== 'agent_error') return;
    if (!ev.payload || ev.payload.taskId !== taskId) return; // 精确匹配：无 taskId/不匹配一律不采用
    out.push({ kind: 'agent_error', message: ev.text || '', time: ev.at || null, stage: null, source: 'event' });
  });
  const seen = new Map();
  out.forEach(e => {
    const sig = (e.kind || 'unknown') + '|' + obsErrNorm(e.message || '');
    if (!seen.has(sig)) seen.set(sig, Object.assign({ sig, count: 1 }, e)); // 回落信号恒 1 次，不虚构累计
  });
  const list = Array.from(seen.values());
  list.sort((a, b) => {
    const ta = Date.parse(a.time), tb = Date.parse(b.time);
    const va = Number.isFinite(ta), vb = Number.isFinite(tb);
    if (va && vb && ta !== tb) return tb - ta;
    if (va !== vb) return va ? -1 : 1; // null 时间排最后
    if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
    return a.sig < b.sig ? -1 : a.sig > b.sig ? 1 : 0;
  });
  return list;
}

/** 最近进展选取（设计 §4.7 确定性口径）：P1=tt.subTasks 中 max(updatedAt ?? completedAt ?? assignedAt ?? createdAt)
    的子任务 →「子任务「title」statusLabel」；P2=req.events[0]（最新时间线事件）→ 事件 message（展示截取前 200 字符＋「…」，
    title 全文前 2000）。取 Date.parse 较新者（无效时间候选剔除；同刻优先 P1）；皆无 →「暂无进展记录」＋「—」。
    快照语义：观测加载/刷新时刻的快照，不随 2.5s 轮询每拍更新（零新增定时器） */
function obsRecentProgress(req, taskId) {
  let p1 = null;
  const tt = (obsTtCache.taskId === taskId) ? obsTtCache.tt : null;
  if (tt && Array.isArray(tt.subTasks)) {
    let best = null, bestTs = -Infinity;
    tt.subTasks.forEach(s => {
      if (!s || typeof s !== 'object') return;
      const iso = s.updatedAt || s.completedAt || s.assignedAt || s.createdAt || null;
      const ts = Date.parse(iso);
      if (Number.isFinite(ts) && ts > bestTs) { bestTs = ts; best = { s, ts, iso }; }
    });
    if (best) {
      const text = uiText("子任务「{0}」{1}", (best.s.title || best.s.subTaskId || ''), (best.HDLocale.label(s.statusLabel) || best.s.status || ''));
      p1 = { text, time: best.iso, title: text };
    }
  }
  let p2 = null;
  const ev = ((req && req.events) || [])[0];
  if (ev) {
    const ts = Date.parse(ev.at);
    if (Number.isFinite(ts)) {
      const raw = String(ev.text || '');
      p2 = { text: raw.length > 200 ? raw.slice(0, 200) + '…' : raw, time: ev.at, title: raw.slice(0, 2000) };
    }
  }
  const pick = (p1 && p2) ? (Date.parse(p2.time) > Date.parse(p1.time) ? p2 : p1) : (p1 || p2);
  return pick || { text: uiText('暂无进展记录'), time: null, title: null };
}

/** 展开态剪除（设计 §4.3）：当前数据中不存在的展开键（行标识/签名）渲染时从 Set 剪除，防无界增长；
    行键与签名键共存——视图切换不重置另一视图的展开态 */
function obsPruneExpanded(rows, sigs) {
  const valid = new Set(sigs || []);
  (rows || []).forEach(x => valid.add(obsRowKey(x)));
  Array.from(obsLogsViewState.expanded).forEach(k => { if (!valid.has(k)) obsLogsViewState.expanded.delete(k); });
}

/** 限高文本容器（设计 §4.6 冻结）：max-height 260px 内部滚动＋word-break，页面高度不随文本增长、无横向溢出；
    全部 h() 内联样式，不新增 CSS */
function obsTextBlock(text, dim) {
  return h('div', {
    class: dim ? 'dim' : null,
    style: 'max-height:260px;overflow-y:auto;overflow-x:hidden;white-space:pre-wrap;word-break:break-all;' +
      'font-size:12px;line-height:1.6;margin-top:4px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg2)',
  }, String(text));
}

/** 前后相邻条目上下文（设计 §4.4）：只读、不可跳转、不再嵌套展开（一层为限）；相邻=返回数组相邻（时间倒序语义）。
    六字段信息＋其 rawAttributes（非错误行恒 null → 如实标注「非错误行无原始文本」，不造假） */
function obsCtxBlock(r, label) {
  return h('div', { style: 'margin-top:6px' },
    h('div', { class: 'dim', style: 'font-size:11.5px;margin-bottom:2px' }, label),
    h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;font-size:12px;align-items:baseline' },
      h('span', { class: 'mono' }, fmtReqTime(r.time)),
      h('span', null, r.service || '—'),
      h('span', null, r.spanName || '—'),
      h('span', { class: 'dim' }, uiText("模型 {0}", (r.model || '—'))),
      h('span', { class: 'mono dim' }, uiText("输入 {0} / 输出 {1}", obsNum(r.inputTokens), obsNum(r.outputTokens)))),
    (r.rawAttributes != null && r.rawAttributes !== '')
      ? obsTextBlock(r.rawAttributes)
      : h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:2px' },
          r.isError === true ? uiText('（该行无原始文本）') : uiText('非错误行无原始文本')));
}

/** 错误详情内容（设计 §4.2/§4.4，摘要条目与全量错误行展开共用）：完整 errorMessage（服务端已 ≤8000 截断，
    前端不二次截断语义）＋原始日志文本（rawAttributes；null →「（该行无原始文本）」dim；触达 20000 上限才标注截取说明）
    ＋前后相邻条目上下文（rows[i-1] 更新/rows[i+1] 更旧，边界缺失不渲染） */
function obsErrDetailContent(row, rows) {
  const i = (rows || []).indexOf(row);
  const nodes = [];
  nodes.push(h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:6px' }, uiText('错误消息')));
  nodes.push(obsTextBlock(row.errorMessage != null ? row.errorMessage : uiText('（无错误消息）'), row.errorMessage == null));
  nodes.push(h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:6px' }, uiText('原始日志文本')));
  const raw = row.rawAttributes;
  if (raw != null && raw !== '') {
    if (String(raw).length >= 20000) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:11.5px' }, uiText('原文超长已截取前 20000 字符')));
    }
    nodes.push(obsTextBlock(raw));
  } else {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('（该行无原始文本）')));
  }
  if (i > 0) nodes.push(obsCtxBlock(rows[i - 1], uiText('上一条（更新）')));
  if (i >= 0 && i + 1 < rows.length) nodes.push(obsCtxBlock(rows[i + 1], uiText('下一条（更旧）')));
  return h('div', null, ...nodes);
}

/** 阶段入口按钮（设计 §4.5）：errorStage 非空且流水线宿主存在且 taskId 匹配（spFilter.taskId===taskId，
    即 renderStagePipeline 已以同 taskId 渲染；tt 缓存含 stages/subTasks）才渲染；任一不满足隐藏入口（不造入口）。
    点击经 additive helper spSetStageFilter 触发既有点击过滤（语义不变，零请求零定时器） */
function obsStageEntryBtn(taskId, stage) {
  if (!stage) return null;
  const tt = (obsTtCache.taskId === taskId) ? obsTtCache.tt : null;
  const hostReady = typeof spSetStageFilter === 'function' && typeof spFilter !== 'undefined'
    && spFilter.taskId === taskId && tt && Array.isArray(tt.stages) && Array.isArray(tt.subTasks);
  if (!hostReady) return null;
  const label = uiText("{0}阶段", ((tt.stages.find(s => s && s.key === stage) || {}).label || stage));
  return h('button', {
    class: 'btn sm ghost', style: 'border:1px solid var(--line2)',
    title: uiText('跳转到阶段流水线并过滤该阶段（与点击阶段段同语义）'),
    onclick: () => spSetStageFilter(taskId, stage),
  }, label);
}

/** 单条错误条目（设计 §4.2）：行头（分类徽标 red＋发生 N 次＋最近时间＋来源标签＋阶段入口＋详情 toggle）
    ＋消息预览（≤200 字符单行 ellipsis，title 全文前 2000；null →「（无错误消息）」dim）
    ＋展开区（span 条目=完整消息+原始文本+相邻上下文；回落条目=完整消息——非日志行无原始文本/上下文，不造假）。
    展开态键=签名（摘要）；toggle 纯本地重渲染（零请求零定时器） */
function obsErrEntryNode(e, rows, taskId, st, rerender) {
  const expanded = st.expanded.has(e.sig);
  const msg = e.message;
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
    badge(HDLocale.label(e.kindLabel), 'red'),
    h('span', { class: 'mono', style: 'font-size:12px',
      title: e.row ? uiText('次数口径：当前返回日志窗（≤200 条）') : null }, uiText("发生 {0} 次", e.count)),
    h('span', { class: 'dim', style: 'font-size:12px' }, uiText("最近 {0}", fmtReqTime(e.time))),
    e.sourceLabel && h('span', { class: 'dim', style: 'font-size:11.5px' }, HDLocale.label(e.sourceLabel)),
    obsStageEntryBtn(taskId, e.stage),
    h('button', {
      class: 'btn sm ghost', 'aria-expanded': expanded ? 'true' : 'false',
      onclick: () => { if (expanded) st.expanded.delete(e.sig); else st.expanded.add(e.sig); rerender(); },
    }, expanded ? uiText('收起') : uiText('详情')));
  const preview = h('div', {
    class: msg == null ? 'dim' : null,
    style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px;margin-top:4px' +
      (msg != null ? ';color:var(--ink2)' : ''),
    title: msg != null ? String(msg).slice(0, 2000) : null,
  }, msg != null ? (String(msg).length > 200 ? String(msg).slice(0, 200) + '…' : String(msg)) : uiText('（无错误消息）'));
  const nodes = [head, preview];
  if (expanded) {
    if (e.row) nodes.push(obsErrDetailContent(e.row, rows));
    else nodes.push(obsTextBlock(msg != null ? String(msg) : uiText('（无错误消息）'), msg == null));
  }
  return h('div', { 'data-obs-sig': e.sig, style: 'padding:8px 0;border-bottom:1px dashed var(--line)' }, ...nodes);
}

/** 最近进展行（设计 §4.2 恒渲染）：「最近进展：<文本> · <fmtReqTime(time)>」；无进展数据 →「暂无进展记录」＋「—」 */
function obsProgressNode(req, taskId) {
  const p = obsRecentProgress(req, taskId);
  return h('div', { style: 'display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;font-size:12.5px;margin-top:8px;color:var(--ink2)' },
    h('span', { style: 'flex:none;font-weight:600' }, uiText('最近进展：')),
    h('span', { style: 'min-width:0;word-break:break-all', title: p.title || null }, p.text),
    h('span', { class: 'mono', style: 'flex:none;font-size:11.5px' }, '· ' + fmtReqTime(p.time)));
}

/** 异常摘要视图节点（设计 §4.2，默认视图）：工具行（「异常摘要」13px 600＋「N 类错误」计数徽标，N=去重后组数可 >3；
    右侧「展开全量日志」btn sm ghost 仅 ok 且 N>0 渲染）＋≤3 条去重错误条目（span 错误层非空只显 span 层，
    空则回落层；选取=lastTime 倒序→count 倒序→签名字典序）＋最近进展行；
    双空（span 组=0 且回落=0）→ 绿色「无异常」＋最近进展（绝不造错，也绝不假阴性宣称） */
function obsLogsSummaryNodes(req, taskId, sec, rows, st, rerender) {
  let groups = [], fallbackAll = [];
  try {
    groups = obsErrGroups(rows);
    if (!groups.length) fallbackAll = obsFallbackEntries(req, taskId); // 回落层与 span 层不混排
  } catch (e) { groups = []; fallbackAll = []; } // 回落计算异常降级为空，绝不抛错、不影响其他段
  const useSpan = groups.length > 0;
  const entries = useSpan
    ? groups.slice(0, 3).map(g => ({
        sig: g.sig, kindLabel: g.kind, count: g.count, time: g.lastTime,
        message: g.firstRow.errorMessage != null ? g.firstRow.errorMessage : null,
        stage: g.firstRow.errorStage || null, sourceLabel: '', row: g.firstRow,
      }))
    : fallbackAll.slice(0, 3).map(f => ({
        sig: f.sig, kindLabel: OBS_ERR_KIND_LABEL[f.kind] || f.kind, count: 1, time: f.time,
        message: f.message || null, stage: f.stage || null,
        sourceLabel: f.source === 'event' ? uiText('来自操作记录') : uiText('来自任务进度'), row: null,
      }));
  const totalKinds = useSpan ? groups.length : fallbackAll.length;
  const ok = !!(sec && sec.state === 'ok');
  const nodes = [
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px' },
      h('span', { style: 'font-weight:600;font-size:13px' }, uiText('异常摘要')),
      totalKinds > 0 && badge(uiText("{0} 类错误", totalKinds), 'red'),
      h('span', { class: 'spacer' }),
      ok && rows.length > 0 && h('button', {
        class: 'btn sm ghost', onclick: () => { st.view = 'full'; rerender(); },
      }, uiText('展开全量日志'))),
  ];
  if (entries.length) {
    entries.forEach(e => nodes.push(obsErrEntryNode(e, rows, taskId, st, rerender)));
  } else {
    nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;padding:6px 0' }, badge(uiText('无异常'), 'green')));
  }
  nodes.push(obsProgressNode(req, taskId));
  return nodes;
}

/** 非 ok 裁决块（设计 §4.1）：五状态徽标+中文 detail 逐字不变（obsSectionBlock 既有分支），其下追加
    回落层摘要＋最近进展；无信号则仅最近进展——日志不可用时不得宣称「无异常」（不假阴性）；
    不渲染全量入口/obsLogsTable/obsLogsPager（1591 §2.2 继续有效，回落摘要不是表格/分页条） */
function obsLogsNonOkBlock(req, taskId) {
  const st = obsLogsStateFor(taskId);
  const host = h('div', { 'data-obs-logs': '1' });
  function render() {
    let fallback = [];
    try { fallback = obsFallbackEntries(req, taskId); } catch (e) { fallback = []; }
    obsPruneExpanded([], fallback.map(f => f.sig));
    const nodes = fallback.slice(0, 3).map(f => obsErrEntryNode({
      sig: f.sig, kindLabel: OBS_ERR_KIND_LABEL[f.kind] || f.kind, count: 1, time: f.time,
      message: f.message || null, stage: f.stage || null,
      sourceLabel: f.source === 'event' ? uiText('来自操作记录') : uiText('来自任务进度'), row: null,
    }, [], taskId, st, render));
    nodes.push(obsProgressNode(req, taskId));
    host.replaceChildren(...nodes);
  }
  // D3 返修：登记当前非 ok 回落块渲染入口（首绘时缓存是否已知），供缓存写入点一次性纠偏
  obsLogsActiveArea = { taskId, host, render, cacheKnownAtDraw: obsTtCache.taskId === taskId };
  render();
  return host;
}

/** 日志段数据区双视图宿主（设计 §4.1）：默认「异常摘要」；「展开全量日志」→ 1591 分页表（错误行可展开）；
    全量视图「返回异常摘要」。视图模式存模块级保态；切换纯本地重渲染（零请求零定时器不调全局 render()），
    不重置 page/pageSize/展开态。ok 且 N=0：摘要视图（无全量入口）；全量视图保留 1591 空态表格口径 */
function obsLogsDataArea(req, taskId, sec) {
  const st = obsLogsStateFor(taskId);
  const rows = (((sec && sec.data) || [])).filter(x => x && typeof x === 'object'); // 既有有效行过滤口径不变
  const host = h('div', { 'data-obs-logs': '1' });
  function render() {
    // 展开态剪除（设计 §4.3，两视图共用单点）：当前数据中不存在的键（行标识/签名）渲染时剪除；
    // 行键与签名键共存——视图切换不重置另一视图的展开态
    let sigs = [];
    try {
      const groups = obsErrGroups(rows);
      sigs = (groups.length ? groups : obsFallbackEntries(req, taskId)).map(x => x.sig);
    } catch (e) { sigs = []; } // 剪除计算异常降级，绝不抛错
    obsPruneExpanded(rows, sigs);
    if (st.view === 'full') {
      host.replaceChildren(obsLogsTable(rows, taskId, () => { st.view = 'summary'; render(); }));
    } else {
      host.replaceChildren(...obsLogsSummaryNodes(req, taskId, sec, rows, st, render));
    }
  }
  // D3 返修：登记当前日志区渲染入口（首绘时缓存是否已知），供缓存写入点一次性纠偏；
  // render 读模块级保态——纠偏重渲染不重置 page/pageSize/视图/展开态
  obsLogsActiveArea = { taskId, host, render, cacheKnownAtDraw: obsTtCache.taskId === taskId };
  render();
  return host;
}

/** logs 段数据表 + 局部分页（REQ-2026-1591，设计 §1/§2；字段口径沿用 REQ-2026-1558 §4.2：
    time/service/spanName/model/inputTokens/outputTokens；时间为 UTC ISO，本地时区展示）。
    纯前端切片：默认 10 条/页、可选 10/20/50；列定义/单元格格式/最新在前顺序不变；末页不足一页不补空行；
    翻页/页码/切换每页条数只走内部 render() 原位重渲染，零 API 请求、零新增定时器、不调用全局 render()。
    REQ-2026-1678（设计 §5.1/§5.4）显式修订 1591 §1.5「刷新即重置」冻结口径：page/pageSize 由函数闭包
    提升为模块级保态宿主 obsLogsViewState（taskId 键控，spFilter 先例）——刷新成功/重试成功/终态整页重绘/
    同 taskId 重进详情保留页码/每页条数/展开态/视图模式（越界钳制 L7 仍生效）；taskId 变更/浏览器整页刷新重置；
    不落 localStorage/URL（L9 不变）。唯一有效修订记录见
    docs/design/2026-12-21-req-2026-1678-observation-error-summary.md §5.4（1591 历史契约存档不改写）。
    additive（设计 §4.3）：错误行点击展开原始日志与上下文——onRow 仅当前页含 isError 行时传入，
    非错误行点击 no-op；展开详情块渲染于表格下方、分页条上方（不插入表格行、不增列，ui.js 零改动）；
    单元格 render 表达式逐字不改，操作提示放全量视图工具行。 */
function obsLogsTable(items, taskId, onBack) {
  const rows = (items || []).filter(x => x && typeof x === 'object'); // 既有有效行过滤口径不变
  const st = obsLogsStateFor(taskId); // 保态宿主（1678 §5.1；默认值即 1591 口径 page=1/pageSize=10）
  const host = h('div', null);
  function render() {
    const totalPages = Math.max(1, Math.ceil(rows.length / st.pageSize));
    st.page = Math.min(Math.max(1, st.page), totalPages); // 钳制：越界回退最后合法页（设计 L7）
    const pageRows = rows.slice((st.page - 1) * st.pageSize, st.page * st.pageSize);
    const errRows = pageRows.filter(x => x.isError === true);
    const tbl = table({
      cols: [
        { label: uiText('时间'), w: '150px', cls: 'mono' }, { label: uiText('服务') }, { label: 'Span' },
        { label: uiText('模型') }, { label: uiText('输入'), w: '80px', cls: 'mono' }, { label: uiText('输出'), w: '80px', cls: 'mono' },
      ],
      rows: pageRows,
      render: x => [fmtReqTime(x.time), x.service || '—', x.spanName || '—', x.model || '—',
        obsNum(x.inputTokens), obsNum(x.outputTokens)],
      empty: uiText('暂无日志记录'),
      // 1678 additive：仅当前页含错误行时传 onRow（tr 经 table() 既有机制自带 class 'click'+tabindex+Enter）；
      // 非错误行点击/Enter no-op；展开态键=行标识，toggle 后原位重渲染（零请求零定时器）
      onRow: errRows.length ? (x => {
        if (!x || x.isError !== true) return;
        const k = obsRowKey(x);
        if (st.expanded.has(k)) st.expanded.delete(k); else st.expanded.add(k);
        render();
      }) : null,
    });
    // 行标识写入 tr dataset（阅读锚点定位用，设计 §5.3；不改单元格内容）
    const trs = tbl.querySelectorAll('tbody tr');
    pageRows.forEach((x, i) => { if (trs[i]) trs[i].dataset.rowkey = obsRowKey(x); });
    const nodes = [];
    // 全量视图工具行（表格上方）：「返回异常摘要」＋错误行操作提示（仅当前页含错误行时渲染）
    if (onBack) {
      nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' },
        h('button', { class: 'btn sm ghost', onclick: onBack }, uiText('返回异常摘要')),
        errRows.length > 0 && h('span', { class: 'dim', style: 'font-size:12px' },
          uiText("点击错误行可展开原始日志与上下文（本页 {0} 条错误）", errRows.length))));
    }
    nodes.push(tbl);
    // 展开详情块：表格下方、分页条上方（每展开行一块，含行标识 time/service/spanName；不插入表格行、不增列）
    pageRows.forEach(x => {
      if (x.isError !== true || !st.expanded.has(obsRowKey(x))) return;
      nodes.push(h('div', { style: 'margin-top:8px;padding:8px 10px;border:1px solid var(--line);border-radius:6px' },
        h('div', { class: 'dim', style: 'font-size:11.5px' },
          uiText("展开行：{0} · {1} · {2}", fmtReqTime(x.time), (x.service || '—'), (x.spanName || '—'))),
        obsErrDetailContent(x, rows)));
    });
    // 仅 ok 且有数据渲染分页条（非 ok 不会进入本函数；N=0 只渲染空态表格，设计 §2.2）
    if (rows.length) {
      nodes.push(obsLogsPager(rows.length, st.page, totalPages, st.pageSize, {
        onPage: p => { st.page = p; render(); },                   // 翻页零请求（设计 L5）
        onPageSize: v => { st.pageSize = v; st.page = 1; render(); }, // 切换每页条数回第 1 页（设计 L4）
      }));
    }
    host.replaceChildren(...nodes);
  }
  render();
  return host;
}

/** 日志分页条（REQ-2026-1591 新增，同文件 helper）：DOM/aria/样式口径复用需求列表分页条
    （:842-895 先例），整条重建模式（同队列弹框 1445/1488）；信息文本 --ink2（≥7:1），
    省略号为 aria-hidden 纯装饰；全部 h() 内联样式，不新增 CSS。单页也渲染（禁用式，设计决策⑤）。 */
function obsLogsPager(total, page, totalPages, pageSize, cb) {
  const go = p => { if (p >= 1 && p <= totalPages && p !== page) cb.onPage(p); }; // 边界守卫双保险
  const nums = h('span', { style: 'display:inline-flex;align-items:center;gap:4px' });
  const list = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) list.push(i);
  } else {
    list.push(1);
    const lo = Math.max(2, page - 2), hi = Math.min(totalPages - 1, page + 2);
    if (lo > 2) list.push('…');
    for (let i = lo; i <= hi; i++) list.push(i);
    if (hi < totalPages - 1) list.push('…');
    list.push(totalPages);
  }
  list.forEach(n => {
    if (n === '…') {
      nums.append(h('span', { class: 'dim', 'aria-hidden': 'true', style: 'padding:0 2px;user-select:none' }, '…'));
      return;
    }
    nums.append(h('button', {
      class: 'btn sm ' + (n === page ? 'primary' : 'ghost'),
      'aria-label': uiText("第 {0} 页", n),
      'aria-current': n === page ? 'page' : null,
      onclick: () => go(n),
    }, String(n)));
  });
  const sizeSel = select({
    options: [{ value: 10, label: uiText('10 条/页') }, { value: 20, label: uiText('20 条/页') }, { value: 50, label: uiText('50 条/页') }],
    value: pageSize, // select() 严格相等判定选中（数值）；onChange 回传字符串须 Number()
    onChange: v => cb.onPageSize(Number(v)),
  });
  sizeSel.setAttribute('aria-label', uiText('每页条数')); // select() 不透传 aria，先例 :853 补法
  return h('div', { role: 'navigation', 'aria-label': uiText('日志分页'),
    style: 'display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap' },
    h('span', { style: 'font-size:12.5px;color:var(--ink2)' }, uiText("共 {0} 条", total)),
    h('div', { style: 'flex:1' }),
    h('button', { class: 'btn sm ghost', disabled: page <= 1 ? true : null,
      onclick: () => go(page - 1) }, icon('hd-previous', 16), uiText('上一页')),
    nums,
    h('button', { class: 'btn sm ghost', disabled: page >= totalPages ? true : null,
      onclick: () => go(page + 1) }, icon('hd-chevron-right', 16), uiText('下一页')),
    h('div', { style: 'width:110px;flex:none' }, sizeSel));
}

/** trace 段数据表（设计 §4.2：traceId/startTime/endTime/spanCount） */
function obsTraceTable(items) {
  return table({
    cols: [
      { label: 'Trace ID', cls: 'mono' }, { label: uiText('开始时间'), w: '150px', cls: 'mono' },
      { label: uiText('结束时间'), w: '150px', cls: 'mono' }, { label: uiText('Span 数'), w: '80px', cls: 'mono' },
    ],
    rows: (items || []).filter(x => x && typeof x === 'object'),
    render: x => [h('span', { style: 'word-break:break-all' }, x.traceId || '—'),
      fmtReqTime(x.startTime), fmtReqTime(x.endTime), obsNum(x.spanCount)],
    empty: uiText('暂无 Trace 记录'),
  });
}

/** 单段观测块（用量/日志/Trace 共用外壳）：标题 + 状态徽标 + detail（后端优先，fallback 逐字）+ 数据表。
    段级独立渲染：单段不可用（非 ok）仅影响本段展示，不影响其他段（设计 §4.3 裁决纪律）；
    nullNode 仅用量段传入（data=null → 「—」+ tooltip，绝不记 0）。
    REQ-2026-1678 additive（设计 §4.1 裁决）：可选 nonOkExtra——仅日志段传入，非 ok 时在 detail 之下
    追加回落层摘要＋最近进展；徽标/detail 渲染分支与文案零改动，用量/Trace 段不传该参数行为与基线逐字一致。
    REQ-2026-1699：Trace ok 态改经 obsTraceSectionBlock 胶囊包装（本外壳代码零改动）；
    用量/日志段与 Trace 非 ok 态仍走本外壳，行为与基线逐字一致 */
function obsSectionBlock(title, sec, renderData, nullNode, nonOkExtra) {
  const state = (sec && sec.state) || 'unreachable';
  const meta = OBS_STATE_META[state] || OBS_STATE_META.unreachable;
  const detail = HDLocale.label(sec && sec.detail) || meta.text;
  const nodes = [
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
      h('span', { style: 'font-weight:600;font-size:13px' }, title),
      badge(meta.label, meta.tone)),
  ];
  if (state !== 'ok' && detail) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7;margin-bottom:6px;word-break:break-all' }, detail));
  }
  // REQ-2026-1678（设计 §4.1）：非 ok 追加回落层（不改徽标/detail 一字；无信号时仅最近进展，不显「无异常」）
  if (state !== 'ok' && nonOkExtra) nodes.push(nonOkExtra);
  if (state === 'ok' && sec && Array.isArray(sec.data)) nodes.push(renderData(sec.data));
  else if (nullNode) nodes.push(nullNode);
  return h('div', { style: 'padding:10px 0;border-bottom:1px dashed var(--line)' }, ...nodes);
}

/* ==================== REQ-2026-1699：Trace 区默认收起胶囊摘要 ====================
   用户原话：「trace布局太难看了，占了大量版面，但没有有效信息，改成胶囊，默认收缩」。
   范式复用 reqCapsuleBlock（REQ-2026-1507）：胶囊恒定渲染、默认收起、胶囊元素常驻保焦点、
   展开态模块级 Set 记忆、切换仅区块内局部重绘（不调 render()、不重启轮询、不重置滚动、零请求）。
   additive 纪律（obsSectionBlock nonOkExtra 先例）：Trace 专用包装，共用外壳 obsSectionBlock
   代码零改动——Token 用量/日志段行为逐字不变；Trace 非 ok 态委托原外壳路径，徽标/detail/回落文案逐字不变。
   请求时序零改动：首屏 ?section=slow 并行与 ?section=trace 分段重试仍由 execObservationPanel 既有链路驱动，
   本包装仅渲染层收缩，展开/收起不发起任何请求。 */

// Trace 胶囊展开态页面会话记忆（reqCapsuleOpenKeys 先例提升为模块级——终态整页重绘会重建渲染闭包，
// 闭包级 Set 会被重置，不满足「终态重绘不重置」）。key = 观测 taskId（obsLogsViewState 同款键控，
// 执行身份全局唯一）；2.5s 轮询原地刷新与终态整页重绘不重置；仅同一浏览器页面会话内记忆
//（含路由离开再进入），浏览器整页刷新恢复默认收起（不持久化，1507 设计 §2.2/§3.7 同口径）。
const obsTraceOpenKeys = new Set();

/** Trace 段块（REQ-2026-1699）：state=ok 且 data 为数组 → 单行胶囊摘要（状态徽标语义不变＋聚合信息），
    点击/Enter/Space 展开现有 obsTraceTable 全量表、再点收起；其余状态（非 ok，及 ok 但 data 非数组的
    防御分支）委托 obsSectionBlock 原路径，渲染与基线逐字一致。
    聚合口径（仅聚合现有 DTO 字段，零新增后端字段/接口）：条数 = 与 obsTraceTable 同款过滤后的行数；
    Span 合计 = Σ 有限 spanCount（无任何有限值 → 「—」，绝不造 0；0 条时不渲染 Span 段）。
    taskId = 观测执行身份（full DTO 兼容路径传 renderExecObservation taskId；分段路径传 slowTaskId 钉住值）。 */
function obsTraceSectionBlock(sec, taskId) {
  const state = (sec && sec.state) || 'unreachable';
  if (state !== 'ok' || !sec || !Array.isArray(sec.data)) return obsSectionBlock('Trace', sec, obsTraceTable, null);
  const rows = sec.data.filter(x => x && typeof x === 'object');
  let spanSum = 0, spanKnown = false;
  for (const x of rows) {
    if (typeof x.spanCount === 'number' && Number.isFinite(x.spanCount)) { spanSum += x.spanCount; spanKnown = true; }
  }
  const meta = OBS_STATE_META[state] || OBS_STATE_META.unreachable;
  const agg = uiText("{0} 条 trace{1}", rows.length, (rows.length ? uiText(" · Span 合计 {0}", (spanKnown ? String(spanSum) : '—')) : ''));
  const key = String(taskId || '');
  const host = h('div', null); // 展开宿主：收起时为空不占位
  const nameEl = h('span', { style: 'font-weight:600' }, 'Trace');
  let chev = icon('hd-chevron', 16);
  const toggle = () => {
    if (obsTraceOpenKeys.has(key)) obsTraceOpenKeys.delete(key);
    else obsTraceOpenKeys.add(key);
    draw();
  };
  // 胶囊元素常驻（切换不重建，键盘焦点不丢失）；展开态边框/文字提亮青色系，收起态中性色（1507 同款）
  const cap = h('span', {
    role: 'button', tabindex: '0', 'aria-expanded': 'false', title: uiText('展开/收起 Trace 全量表'),
    'data-obs-trace': '1',
    style: 'display:inline-flex;align-items:center;gap:8px;height:34px;padding:0 14px;border:1px solid var(--line);border-radius:999px;background:var(--bg1);font-size:12px;cursor:pointer;white-space:nowrap',
    onclick: toggle,
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
  }, nameEl, badge(meta.label, meta.tone), h('span', { class: 'dim', style: 'font-size:11px' }, agg), chev);
  function draw() {
    const open = obsTraceOpenKeys.has(key);
    cap.setAttribute('aria-expanded', String(open));
    cap.style.borderColor = open ? 'rgba(63,198,234,.45)' : 'var(--line)';
    nameEl.style.color = open ? 'var(--cyan)' : 'var(--ink2)';
    // ICON-01（I088/I089）：折叠 hd-chevron / 展开 hd-chevron-up 成对
    const freshChev = icon(open ? 'hd-chevron-up' : 'hd-chevron', 16);
    chev.replaceWith(freshChev); chev = freshChev;
    host.replaceChildren();
    host.style.marginTop = open ? '8px' : '0';
    if (open) host.append(obsTraceTable(sec.data));
  }
  draw();
  // 外壳 padding/虚线分隔与 obsSectionBlock 逐字同款，邻段节奏不变
  return h('div', { style: 'padding:10px 0;border-bottom:1px dashed var(--line)' }, cap, host);
}

/** 观测快段内容（REQ-2026-1680 设计契约 §6.1）：legacy 待核对提示（binding.source=legacy-*）+ 绑定环境/
    时间窗元信息 + Token 用量段——自 renderExecObservation 快段部分逐字提取，供嵌入快段首绘与独立
    ?section=fast 共用。绑定信息只读展示（无环境切换/重新执行/轮次切换入口，AC2）；不自动改查当前环境（绑定权威） */
function renderExecObservationFast(dto) {
  const nodes = [];
  const b = dto && dto.binding;
  if (b && String(b.source || '').startsWith('legacy-')) {
    nodes.push(h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
      uiText('历史数据未绑定环境，正按项目当前环境查询（待核对）')));
  }
  if (b) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px;line-height:1.7;margin-bottom:4px;word-break:break-all' },
      uiText("原环境：实例 {0} · 工作空间 {1} · 团队 {2}", (b.acInstance || '—'), (b.workspaceId || '—'), (b.teamName || '—'))));
  }
  if (dto && dto.window) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' },
      uiText("观测窗口：{0} ~ {1}", fmtReqTime(dto.window.from), fmtReqTime(dto.window.to))));
  }
  const usageNull = h('span', { class: 'dim', style: 'font-size:13px', title: OBS_USAGE_NULL_TIP }, '—');
  nodes.push(obsSectionBlock(uiText('Token 用量'), dto && dto.usage, obsUsageTable, usageNull));
  return nodes;
}

/* ---- REQ-2026-1678 阅读锚点助手（设计 §5.3） ---- */

/** 最近可滚动祖先：应用壳 #workspace 为内滚容器（style.css overflow:auto），window.scrollBy 不能移动其
    滚动位置——按实际滚动容器恢复锚点（无可滚祖先时回落 window），observable 目标与设计 §5.3「回到原视口位置」一致 */
function obsScrollParent(el) {
  let p = el && el.parentElement;
  while (p && p !== document.body) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && p.scrollHeight > p.clientHeight) return p;
    p = p.parentElement;
  }
  return null;
}

/** 重建前锚点记录（设计 §5.3）：全量视图=首行 tr 行标识；摘要视图=首个可见错误条目签名；＋视口 top 偏移。
    无内容/无锚点 → null（重建后不强制滚动） */
function obsCaptureAnchor(bodyHost, taskId) {
  const area = bodyHost.querySelector('[data-obs-logs]');
  if (!area) return null;
  const full = obsLogsViewState.taskId === taskId && obsLogsViewState.view === 'full';
  const el = full ? area.querySelector('tbody tr[data-rowkey]') : area.querySelector('[data-obs-sig]');
  if (!el) return null;
  return { full, key: full ? el.dataset.rowkey : el.dataset.obsSig, top: el.getBoundingClientRect().top };
}

/** 重建后锚点恢复（设计 §5.3）：保态恢复后在新 DOM 按锚点键定位；命中 → 滚动差值回原视口位置；
    未命中（数据变化致锚点消失）→ 不强制滚动、不报错、不白屏，保留页码与钳制结果。
    展开区内部 scrollTop 不跨重建保持（显式边界：保态承诺到「展开态＋页面级阅读位置」粒度） */
function obsRestoreAnchor(bodyHost, anchor) {
  if (!anchor) return;
  const area = bodyHost.querySelector('[data-obs-logs]');
  if (!area) return;
  const cands = anchor.full ? area.querySelectorAll('tbody tr[data-rowkey]') : area.querySelectorAll('[data-obs-sig]');
  let el = null;
  for (const c of cands) {
    if ((anchor.full ? c.dataset.rowkey : c.dataset.obsSig) === anchor.key) { el = c; break; }
  }
  if (!el) return;
  const delta = el.getBoundingClientRect().top - anchor.top;
  if (!delta) return;
  const sp = obsScrollParent(el);
  if (sp) sp.scrollTop += delta; else window.scrollBy(0, delta);
}

/** 观测 DTO → 面板内容（full 模式，旧形态兼容）：快段 + 日志/Trace 三段独立渲染。
    REQ-2026-1680 起面板走分段渲染（execObservationPanel），本函数保留供 full DTO 整体渲染兼容。
    REQ-2026-1678：additive 透传 req/taskId 供日志段双视图消费（回落链 req.events/保态 taskId 键控/最近进展）；
    用量段渲染与外壳文案零改动。
    REQ-2026-1699：Trace 段改经 obsTraceSectionBlock 胶囊包装（ok 默认收起单行胶囊摘要，展开态模块级
    Set 记忆，taskId 键控与分段路径一致）；非 ok 委托原外壳逐字不变，日志/用量段零改动 */
function renderExecObservation(dto, req, taskId) {
  // REQ-2026-1678（设计 §4.1）：日志段双视图——ok 渲染异常摘要/全量分页表（模块级保态宿主）；
  // 非 ok 徽标+detail 逐字不变，其下追加回落层摘要＋最近进展（不渲染全量入口/表格/分页条）
  const logsSec = dto && dto.logs;
  return [
    ...renderExecObservationFast(dto),
    obsSectionBlock(uiText('日志'), logsSec,
      () => obsLogsDataArea(req, taskId, logsSec), null,
      (logsSec && logsSec.state !== 'ok') ? obsLogsNonOkBlock(req, taskId) : null),
    // REQ-2026-1699：Trace 专用胶囊包装（双路径之一：full DTO 兼容路径）
    obsTraceSectionBlock(dto && dto.trace, taskId),
  ];
}

/** REQ-2026-1558 → REQ-2026-1680（设计契约 §6）× REQ-2026-1678（错误摘要设计 §4.1/§5.3/§5.5）融合：
    需求详情「观测」面板——分段渲染。
    快段（binding/window/usage）优先消费详情 ?include=obsFast 嵌入数据（首绘即渲染，零请求）；
    嵌入缺失/失败/taskId 不一致回落独立 ?section=fast（超时 10s）。慢段一次 ?section=slow（后端 logs∥trace
    并行，超时 35s），logs/trace 两宿主各自独立 spinner/五状态降级；分段重试仅 ?section=logs|trace 重拉本段。
    日志段承载 1678 双视图：ok → 异常摘要（默认≤3 去重错误）/全量分页表（1591 口径 + 错误行展开 + 阶段跳转），
    非 ok → 徽标/detail 逐字 + 回落层摘要＋最近进展（obsLogsNonOkBlock）；视图/页码/每页条数/展开态模块级
    保态（obsLogsViewState，taskId 键控），重建前后阅读锚点记录/恢复（1678 §5.3）。
    REQ-2026-1699：Trace 段 ok 默认收起单行胶囊摘要（obsTraceSectionBlock，状态徽标＋条数/Span 合计聚合），
    点击/Enter/Space 展开原全量表；展开态模块级 Set（obsTraceOpenKeys，taskId 键控）跨轮询/终态重绘保持，
    切换仅区块内局部重绘、零请求；请求时序（首屏 slow 并行/分段重试）零改动。
    失败分支按是否已有内容分流（1678 §5.5 × 1680 §6.2.3 融合裁决）：
    - 初次加载失败（无内容）：各宿主独立琥珀错误/unreachable 逐字 + 分段重试（1680 口径，1558 原语义分段化）；
    - 已有内容的刷新/重试失败：顶部非破坏性错误横幅单例（重复失败更新同一条不堆叠）＋重试入口，
      不清空已展示内容；成功后移除横幅。超时收敛 unreachable 文案逐字（有内容时横幅承载）。
    手动刷新重拉 fast+slow 全量；任一加载在途刷新禁用（fastLoading/logsLoading/traceLoading 三旗标，
    慢段合并请求期间两旗标同置）。打开按需拉取 + 手动刷新（零新增定时器，不进入 2.5s 进度轮询）；
    D3 返修（QA round2）：logs 首绘（无内容）前 await 既有初始 ttP 落定（缓存写入先于摘要首绘，
    消除回落层首开竞态假阴性）；初始 tt 失败→轮询恢复路径由缓存写入点一次性纠偏重渲染承接；
    所有请求携带详情页 AbortController signal，await 后复核 epoch+路径+bodyHost.isConnected 才写入，
    AbortError 静默丢弃（不渲染错误、不 toast）。
    taskId = 活跃 teamTaskId 或最近一次 team 执行 taskId（取消后仍可查该次执行的观测）；
    慢段请求一律携带快段 taskId 钉住同一次执行身份（§2.2） */
function execObservationPanel(req, taskId, obsFast, ctx) {
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  const detailPath = ctx ? ctx.detailPath : currentPath();
  const obsSignal = ctx ? ctx.signal : (reqDetailAbort ? reqDetailAbort.signal : undefined);
  const fastHost = h('div', { id: 'req-obs-fast' });
  const logsHost = h('div', { id: 'req-obs-logs' });
  const traceHost = h('div', { id: 'req-obs-trace' });
  const bodyHost = h('div', null, fastHost, logsHost, traceHost);
  // 写入前复核（§6.2.6）：epoch + 路径 + bodyHost.isConnected（既有守卫保留）三重
  const alive = () => reqDetailFresh(epoch, detailPath) && bodyHost.isConnected;
  let fastLoading = false, logsLoading = false, traceLoading = false;
  let slowTaskId = null; // 快段 taskId 钉住：嵌入即得；独立 fast 返回后更新
  // 1678 §5.5：是否已有展示内容（初次加载失败 vs 刷新/重试失败分支判定）；成功渲染（含非 ok 降级）即置位
  let fastHasContent = false, logsHasContent = false, traceHasContent = false;
  let failBanner = null; // 1678 §5.5：刷新失败横幅单例（重复失败更新同一条；成功后移除）
  const refreshBtn = h('button', {
    class: 'btn sm', type: 'button', title: uiText('按任务绑定重新查询用量/日志/Trace（只读，不推进队列）'),
    onclick: () => { if (!fastLoading && !logsLoading && !traceLoading) loadFast(); },
  }, icon('hd-refresh', 16), uiText('刷新'));
  const syncRefresh = () => { refreshBtn.disabled = fastLoading || logsLoading || traceLoading; };
  const spinText = t => h('div', { class: 'dim', style: 'font-size:13px' }, spinner(), ' ' + t);
  const slowSpinners = () => {
    logsHost.replaceChildren(spinText(uiText('日志加载中…')));
    traceHost.replaceChildren(spinText(uiText('Trace 加载中…')));
  };

  /** 非破坏性失败横幅（1678 §5.5）：bodyHost 顶部单例，重复失败更新同一条不堆叠；retryFn 记住失败操作
      （fast/slow 刷新 → 全量刷新链；分段重试 → 仅本段），成功后移除 */
  function showFailBanner(msg, retryFn) {
    if (!failBanner || !failBanner.isConnected) {
      failBanner = h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;margin-bottom:8px' });
      bodyHost.prepend(failBanner);
    }
    failBanner.replaceChildren(msg + ' ',
      h('button', { class: 'btn sm', type: 'button', onclick: retryFn }, uiText('重试')));
  }
  function clearFailBanner() { if (failBanner) { failBanner.remove(); failBanner = null; } }

  /** 分段重试按钮（非 ok/错误段内，§6.2.4）：仅重拉本段；重试期间本段旗标置位防重入 */
  function retryBtn(key) {
    return h('button', { class: 'btn sm', type: 'button', style: 'margin-top:6px', onclick: () => retrySection(key) }, uiText('重试'));
  }
  /** 单慢段渲染：五状态徽标 + detail（后端优先 fallback 逐字）+ 数据区；非 ok 段内追加分段重试。
      日志段承载 1678 双视图（ok → obsLogsDataArea 摘要/全量保态；非 ok → obsLogsNonOkBlock 回落层）；
      重建前后阅读锚点记录/恢复（1678 §5.3，模块级保态 taskId 键控自动跨重建保持）。
      REQ-2026-1699：Trace 段改经 obsTraceSectionBlock 胶囊包装（ok 默认收起，展开态模块级 Set
      跨轮询/终态重绘保持，tid 键控与日志段保态同源）；非 ok 徽标/detail/分段重试逐字不变 */
  function paintSection(host, key, sec) {
    const tid = slowTaskId || taskId;
    const anchor = key === 'logs' ? obsCaptureAnchor(host, tid) : null;
    const block = key === 'logs'
      ? obsSectionBlock(uiText('日志'), sec,
          () => obsLogsDataArea(req, tid, sec), null,
          (sec && sec.state !== 'ok') ? obsLogsNonOkBlock(req, tid) : null)
      // REQ-2026-1699：Trace 专用胶囊包装（双路径之二：分段路径 paintSection）
      : obsTraceSectionBlock(sec, tid);
    if (!sec || sec.state !== 'ok') block.append(retryBtn(key));
    host.replaceChildren(block);
    if (key === 'logs') { obsRestoreAnchor(host, anchor); logsHasContent = true; }
    else traceHasContent = true;
  }
  /** 请求级失败（无内容，§6.2.3）：琥珀错误 + 分段重试（422 等后端 detail 原样透传，前端不覆盖后端 message） */
  function paintSectionError(host, key, msg) {
    host.replaceChildren(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
      uiText("观测查询失败：{0} ", msg), retryBtn(key)));
  }
  /** 超时收敛（无内容，§6.2.3）：unreachable 文案逐字（OBS_STATE_META fallback）+ 分段重试 */
  function paintSectionTimeout(host, key) {
    paintSection(host, key, { state: 'unreachable', detail: null, data: null });
  }

  /** D3 返修（QA round2）：logs 首绘（无内容）前 await 初始 tt 落定——ctx.ttP 为详情 t0 既有并行请求
      （零新增请求/定时器）；其 .then 缓存写入注册先于本 continuation（Promise FIFO），故摘要首绘前
      缓存必已写入，消除「logs 慢段（观测缓存命中）先于 tt 缓存写入到达 → 双空假阴性『无异常』」竞态。
      ttP 创建时已 .catch 包装（__ttError）永不 reject；失败不写缓存，按设计缺失数据语义继续首绘，
      轮询恢复后由 obsNotifyTtCacheWritten 一次性纠偏。有内容的刷新/分段重试不 await（快照语义不变）。
      await 期间 epoch/路径/宿主变化 → 返回 false（调用方静默丢弃，1680 纪律）。 */
  async function initialTtSettled() {
    if (!logsHasContent && ctx && ctx.ttP) {
      await ctx.ttP;
      return alive();
    }
    return true;
  }

  /** 快段独立拉取（嵌入回落/手动刷新）：超时 10s；成功后立即发起慢段（taskId 钉住）。
      有内容的刷新失败 → 非破坏性横幅（1678 §5.5），不清空快段已展示内容 */
  async function loadFast() {
    if (fastLoading) return;
    fastLoading = true; syncRefresh();
    if (!fastHasContent) fastHost.replaceChildren(spinText(uiText('观测数据加载中…')));
    try {
      const dto = await API.getExecObservation(req.id, taskId, 'fast', { signal: obsSignal, timeoutMs: 10000 });
      if (!alive()) return;
      clearFailBanner();
      slowTaskId = dto.taskId || taskId;
      fastHost.replaceChildren(...renderExecObservationFast(dto));
      fastHasContent = true;
      loadSlow();
    } catch (e) {
      if (e && e.aborted) return; // 主动取消静默丢弃
      if (!alive()) return;
      if (fastHasContent) {
        showFailBanner(e && e.timeout ? OBS_STATE_META.unreachable.text : uiText("观测查询失败：{0}", e.message), () => loadFast());
      } else if (e && e.timeout) {
        // 快段超时：unreachable 文案逐字 + 本段重试
        fastHost.replaceChildren(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          OBS_STATE_META.unreachable.text + ' ',
          h('button', { class: 'btn sm', type: 'button', onclick: () => loadFast() }, uiText('重试'))));
      } else {
        // 错误随面板展示和卸载，避免跳到其他页面后仍收到相同的弹出提示。
        fastHost.replaceChildren(h('div', { role: 'alert', style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("观测查询失败：{0} ", e.message),
          h('button', { class: 'btn sm', type: 'button', onclick: () => loadFast() }, uiText('重试'))));
      }
      // 快慢两段共享登录、权限与任务归属校验。共同前提失败时只提供一次重试，保留已展示的数据。
      if ([401, 403, 404, 422].includes(e.status)) {
        if (!logsHasContent) logsHost.replaceChildren();
        if (!traceHasContent) traceHost.replaceChildren();
        return;
      }
      // 超时或临时故障时仍尝试慢段，避免用量故障影响日志和 Trace。
      slowTaskId = slowTaskId || taskId;
      loadSlow();
    } finally {
      fastLoading = false; syncRefresh();
    }
  }

  /** 慢段合并拉取（首屏一次 ?section=slow，后端 logs∥trace）：两宿主独立五状态渲染。
      无内容失败 → 两宿主各自降级 + 分段重试；超时收敛 unreachable 逐字；
      有内容的刷新失败 → 非破坏性横幅单例（1678 §5.5），不清空已展示内容 */
  async function loadSlow() {
    if (logsLoading || traceLoading) return;
    logsLoading = true; traceLoading = true; syncRefresh();
    // 初次（无内容）独立 spinner；有内容的刷新保留已展示内容至成功重建（1678 非破坏口径）
    if (!logsHasContent) logsHost.replaceChildren(spinText(uiText('日志加载中…')));
    if (!traceHasContent) traceHost.replaceChildren(spinText(uiText('Trace 加载中…')));
    try {
      const dto = await API.getExecObservation(req.id, slowTaskId || taskId, 'slow', { signal: obsSignal, timeoutMs: 35000 });
      if (!alive()) return;
      if (!(await initialTtSettled())) return; // D3：首绘前初始 tt 落定（缓存写入先于摘要首绘）
      clearFailBanner();
      paintSection(logsHost, 'logs', dto.logs);
      paintSection(traceHost, 'trace', dto.trace);
    } catch (e) {
      if (e && e.aborted) return;
      if (!alive()) return;
      if (logsHasContent || traceHasContent) {
        showFailBanner(e && e.timeout ? OBS_STATE_META.unreachable.text : uiText("观测查询失败：{0}", e.message), () => loadSlow());
      } else if (e && e.timeout) {
        paintSectionTimeout(logsHost, 'logs');
        paintSectionTimeout(traceHost, 'trace');
      } else {
        paintSectionError(logsHost, 'logs', e.message);
        paintSectionError(traceHost, 'trace', e.message);
      }
    } finally {
      logsLoading = false; traceLoading = false; syncRefresh();
    }
  }

  /** 分段重试（§6.2.4）：仅 GET ?section=logs|trace 重拉本段，只重建本段宿主；重试期间本段旗标防重入。
      无内容 → spinner + 失败独立降级；有内容 → 保留内容，失败走非破坏性横幅（1678 §5.5） */
  async function retrySection(key) {
    if (key === 'logs' ? logsLoading : traceLoading) return;
    if (key === 'logs') logsLoading = true; else traceLoading = true;
    syncRefresh();
    const host = key === 'logs' ? logsHost : traceHost;
    const hasContent = key === 'logs' ? logsHasContent : traceHasContent;
    if (!hasContent) host.replaceChildren(spinText(key === 'logs' ? uiText('日志加载中…') : uiText('Trace 加载中…')));
    try {
      const dto = await API.getExecObservation(req.id, slowTaskId || taskId, key, { signal: obsSignal, timeoutMs: 35000 });
      if (!alive()) return;
      if (key === 'logs' && !(await initialTtSettled())) return; // D3：logs 首绘（无内容）同口径
      clearFailBanner();
      paintSection(host, key, key === 'logs' ? dto.logs : dto.trace);
    } catch (e) {
      if (e && e.aborted) return;
      if (!alive()) return;
      if (hasContent) {
        showFailBanner(e && e.timeout ? OBS_STATE_META.unreachable.text : uiText("观测查询失败：{0}", e.message), () => retrySection(key));
      } else if (e && e.timeout) paintSectionTimeout(host, key);
      else paintSectionError(host, key, e.message);
    } finally {
      if (key === 'logs') logsLoading = false; else traceLoading = false;
      syncRefresh();
    }
  }

  // 首绘（§6.2）：嵌入快段命中（taskId 一致）→ 快段零请求即渲染 + 慢段立即发起；
  // 嵌入缺失/失败/taskId 不一致 → fast 宿主既有 spinner 文案 + 独立 ?section=fast 回落
  if (obsFast && obsFast.taskId === taskId) {
    slowTaskId = obsFast.taskId;
    fastHost.replaceChildren(...renderExecObservationFast(obsFast));
    fastHasContent = true;
    slowSpinners();
    loadSlow();
  } else {
    fastHost.replaceChildren(spinText(uiText('观测数据加载中…')));
    slowSpinners();
    loadFast();
  }
  return panel({
    title: [icon('hd-inspect', 16), uiText('观测')], class: 'mt',
    sub: uiText('按任务绑定查询原环境 · 用量 / 日志 / Trace 各自独立'),
    actions: [refreshBtn],
    body: [bodyHost],
  });
}

