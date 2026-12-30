/* ============================================================
   REQ-2026-1502 阶段流水线视图（D4 阶段条 + 子任务列表 + 点击过滤 + D5 时长展示）
   唯一契约：docs/design/2026-12-13-req-2026-1502-stage-pipeline-view.md §1.5/§2.1/§2.3/§2.6
   数据源 = GET /api/requirements/:idOrCode/team-task DTO additive 扩展 subTasks/stages
   （BFF 从 AC subTasks 按岗位角色→标题正则→未分类确定性归一，前端不复制归一逻辑）。
   本文件纯渲染：不发请求、不写状态、无写按钮（viewer 只读，REQ-2026-1489 口径）；
   沿用既有 2.5s 详情轮询通道（scheduleTeamTaskPoll 函数本体零改动），不新增轮询。
   加载序：views-overview.js（复用 fmtReqTime 与 h()/badge()）之后；
   调用方 teamTaskBlock 在运行时调用 renderStagePipeline，与加载序无关
   （openBlockedDetailDialog 跨文件运行时引用先例，views-overview.js 注释同款）。
   ============================================================ */

/** 子任务状态色调（TEAM_TASK_TONE 同纪律：blocked red / completed green / in_progress cyan /
    pending_review purple / assigned·cancelled gray；未知状态 gray 保守兜底） */
const SP_SUBTASK_TONE = {
  assigned: 'gray', in_progress: 'cyan', blocked: 'red',
  pending_review: 'purple', completed: 'green', cancelled: 'gray',
};

/** 阶段聚合执行态 → 中文标签（契约 §2.3 四态） */
const SP_STATE_LABEL = { not_started: uiText('未开始'), in_progress: uiText('进行中'), completed: uiText('已完成'), blocked: uiText('阻塞') };

/** 色标 → 既有 CSS token（阶段段边框色；全部复用 style.css :root 变量，无新色板） */
const SP_TONE_COLOR = {
  green: 'var(--green)', amber: 'var(--amber)', red: 'var(--red)', cyan: 'var(--cyan)',
  purple: 'var(--purple)', pink: 'var(--pink)', blue: 'var(--blue)', gray: 'var(--line2)',
};

/** ICON-01（REQ-2026-1532 I091–I095）：阶段图形按阶段键落位（澄清/开发/测试/评审/合入），
    保留阶段名称；未分类段无对应键不加图。键与后端 stage-pipeline.ts 阶段字典一致 */
const SP_STAGE_ICON = { clarify: 'hd-chat', develop: 'hd-code', test: 'hd-test', review: 'hd-review', merge: 'hd-merge' };

/** 取整规则 UI 明示文案（契约 §1.3 逐字，常驻提示行 + 时长值 title 悬浮共用） */
const SP_DURATION_HINT = uiText('阶段时长 = Σ(子任务 completedAt − assignedAt，assignedAt 缺失取 createdAt)，向下取整到秒；未闭合子任务不计入。');

/** 过滤态（模块级内存态，跨 2.5s 轮询原地重绘保持；taskId 变更即重置，离开详情页无副作用）。
    契约 §1.5 关键设计点：轮询重绘宿主 innerHTML=''，过滤态若存 DOM 会每 2.5s 丢失 */
let spFilter = { taskId: null, stageKey: null };

/** REQ-2026-1678（设计 §4.5，additive）：当前流水线 rebuild 登记——renderStagePipeline 每次渲染登记
    当前 taskId/rebuild/宿主，供 spSetStageFilter 外部触发；既有 spStageSeg/spBar/spList/spHint 函数体零改动 */
let spActivePipeline = null;

/** REQ-2026-1678（设计 §4.5，additive 全局 helper）：异常摘要错误条目的阶段入口外部触发。
    校验 spFilter.taskId===taskId（renderStagePipeline 已以同 taskId 渲染）→ 置 spFilter.stageKey →
    调用当前流水线 rebuild → 宿主 scrollIntoView({block:'nearest'})。
    与 spStageSeg 点击同一状态写入路径：过滤语义（spList/spHint 按 stageKey 过滤）、跨 2.5s 轮询保持
    （spFilter 模块级）、再点阶段段 toggle 取消——全部不变；零请求、零定时器；
    taskId 不匹配/无宿主/宿主已卸载 → no-op（无跳转目标不造入口） */
function spSetStageFilter(taskId, stageKey) {
  if (!spActivePipeline || spFilter.taskId !== taskId || spActivePipeline.taskId !== taskId) return;
  if (!spActivePipeline.box || !spActivePipeline.box.isConnected) return;
  spFilter.stageKey = stageKey;
  spActivePipeline.rebuild();
  spActivePipeline.box.scrollIntoView({ block: 'nearest' });
}

/** 时长格式化（契约 §1.3：1471 rvFmtDur 语义逐字——null/非数值 → '—'；向下取整到秒；
    h>0 → 1h24m22s；m>0 → 8m35s；否则 51s/0s）。sp 前缀防全局碰撞
    （全局 fmtDur 已被 views-cicd.js 占用、rvFmtDur 为复盘私有，1471 命名偏差先例） */
function spFmtDur(ms) {
  if (typeof ms !== 'number' || !isFinite(ms)) return '—';
  const t = Math.max(0, Math.floor(ms));
  const hh = Math.floor(t / 3600000);
  const mm = Math.floor((t % 3600000) / 60000);
  const ss = Math.floor((t % 60000) / 1000);
  if (hh > 0) return hh + 'h' + mm + 'm' + ss + 's';
  if (mm > 0) return mm + 'm' + ss + 's';
  return ss + 's';
}

/** 阶段段时长 title：取整文案 + 该阶段未闭合数（unclosedCount>0 时明示，契约 §1.3 UI 明示②） */
function spDurTitle(st) {
  return SP_DURATION_HINT + (st.unclosedCount > 0 ? uiText("（{0} 条未闭合不计入）", st.unclosedCount) : '');
}

/** 单个阶段段：可点击按钮（btn sm ghost 基族 + 内联边框色=该阶段 tone）。
    内容：中文标签 + 计数徽标 + 执行态中文徽标 + 时长（mono）；
    选中段边框加粗 + aria-pressed + 底色微亮；count=0 段降透明度但仍可点击；
    点击 toggle 过滤（再点同段=取消），原地重建容器子节点，不发请求 */
function spStageSeg(st, rebuild) {
  const selected = spFilter.stageKey === st.key;
  const color = SP_TONE_COLOR[st.tone] || 'var(--line2)';
  // 空组时长显「—」（契约 §2.3：空组 durationMs=0，UI count=0 时时长显 —）
  const durText = st.count > 0 ? spFmtDur(st.durationMs) : '—';
  return h('button', {
    class: 'btn sm ghost',
    style: 'border:' + (selected ? '2px' : '1px') + ' solid ' + color + ';gap:6px;' +
      (selected ? 'background:var(--bg2);' : '') + (st.count === 0 ? 'opacity:.55;' : ''),
    'aria-pressed': selected ? 'true' : 'false',
    title: uiText("{0}：{1} 条子任务（完成 {2} · 阻塞 {3}）", st.label, st.count, st.completedCount, st.blockedCount),
    onclick: () => { spFilter.stageKey = selected ? null : st.key; rebuild(); },
  },
    SP_STAGE_ICON[st.key] ? icon(SP_STAGE_ICON[st.key], 16) : null,
    h('span', { style: 'font-weight:600' }, st.label),
    badge(String(st.count), st.tone),
    badge(SP_STATE_LABEL[st.state] || st.state, st.tone),
    h('span', { class: 'mono', style: 'font-size:11.5px;color:var(--ink2)', title: spDurTitle(st) }, durText));
}

/** 横向阶段条：按 tt.stages DTO 顺序渲染（不硬编码阶段数，字典可扩展；未分类段后端恒列最后） */
function spBar(tt, rebuild) {
  return h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;align-items:center' },
    tt.stages.map(st => spStageSeg(st, rebuild)));
}

/** 过滤提示行 + 取整明示常驻行（契约 §1.5 渲染结构 2/4） */
function spHint(tt, rebuild) {
  const filtered = spFilter.stageKey
    ? tt.subTasks.filter(s => s.stage === spFilter.stageKey)
    : null;
  const stageLabel = filtered
    ? ((tt.stages.find(st => st.key === spFilter.stageKey) || {}).label || spFilter.stageKey)
    : '';
  return h('div', null,
    h('div', { style: 'display:flex;align-items:center;gap:8px;font-size:12.5px;margin-top:8px;flex-wrap:wrap' },
      filtered
        ? h('span', null, uiText("已过滤：{0}（{1} 条）", stageLabel, filtered.length))
        : h('span', { class: 'dim' }, uiText("子任务共 {0} 条", tt.subTasks.length)),
      filtered && h('button', {
        class: 'btn sm ghost', style: 'border:1px solid var(--line2)',
        onclick: () => { spFilter.stageKey = null; rebuild(); },
      }, uiText('显示全部'))),
    h('div', { style: 'font-size:12px;color:var(--ink3);margin-top:6px;line-height:1.6' }, SP_DURATION_HINT));
}

/** 子任务行：标题（省略 + title 全文）/ 状态徽标 / 阶段 chip / 指派（名 · 岗位角色）/
    时长（spFmtDur，未闭合 —）/ 时间戳（assignedAt/completedAt 经 fmtReqTime 本地时区）。只读无写按钮 */
function spRow(s, toneByKey) {
  const assignee = s.assigneeName
    ? s.assigneeName + (s.assigneeRole ? ' · ' + s.assigneeRole : '')
    : '—';
  return h('div', {
    style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;padding:6px 4px;' +
      'border-bottom:1px dashed var(--line);font-size:12.5px',
  },
    badge(HDLocale.label(s.statusLabel) || s.status, SP_SUBTASK_TONE[s.status] || 'gray'),
    h('span', {
      style: 'flex:1;min-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
      title: s.title || '',
    }, s.title || uiText('（无标题）')),
    badge(HDLocale.label(s.stageLabel) || s.stage, toneByKey[s.stage] || 'gray'),
    h('span', { class: 'dim', style: 'flex:none;font-size:12px' }, assignee),
    h('span', { class: 'mono', style: 'flex:none', title: SP_DURATION_HINT }, spFmtDur(s.durationMs)),
    h('span', { class: 'dim', style: 'flex:none;font-size:11.5px' },
      uiText("指派 {0} · 完成 {1}", fmtReqTime(s.assignedAt), fmtReqTime(s.completedAt))));
}

/** 子任务列表：默认全量（保持 AC subTasks 原序，不排序）；过滤态仅显示该阶段归一集合。
    空态：过滤空组显「该阶段暂无子任务」（count=0 段可点击的落点）；全空显「暂无子任务」 */
function spList(tt) {
  const toneByKey = {};
  tt.stages.forEach(st => { toneByKey[st.key] = st.tone; });
  const rows = spFilter.stageKey
    ? tt.subTasks.filter(s => s.stage === spFilter.stageKey)
    : tt.subTasks;
  if (rows.length === 0) {
    return h('div', { class: 'dim', style: 'font-size:12.5px;padding:8px 4px' },
      spFilter.stageKey ? uiText('该阶段暂无子任务') : uiText('暂无子任务'));
  }
  return h('div', { style: 'margin-top:6px;border-top:1px solid var(--line)' },
    rows.map(s => spRow(s, toneByKey)));
}

/** 唯一全局入口：返回阶段流水线 DOM；旧 DTO（无 subTasks/stages 数组）返回 null——
    滚动发布窗口后端未升级时阶段条不渲染，teamTaskBlock 计数进度条照旧（契约 §1.5 旧 DTO 防御）。
    过滤态跨轮询保持：同 taskId 保持 stageKey；切换需求/任务即重置 */
function renderStagePipeline(req, tt) {
  if (!tt || !Array.isArray(tt.subTasks) || !Array.isArray(tt.stages)) return null;
  if (spFilter.taskId !== tt.taskId) spFilter = { taskId: tt.taskId, stageKey: null };
  const box = h('div', { style: 'margin:8px 0' });
  const rebuild = () => {
    box.innerHTML = '';
    box.append(spBar(tt, rebuild), spHint(tt, rebuild), spList(tt));
  };
  rebuild();
  spActivePipeline = { taskId: tt.taskId, rebuild, box }; // REQ-2026-1678 additive：登记当前 rebuild（设计 §4.5，既有函数体其余零改动）
  return box;
}