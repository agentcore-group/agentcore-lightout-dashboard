/* ============================================================
   REQ-2026-1686：复盘报告「Skill 与知识库使用证据」区 —— 纯渲染
   契约：evidence-design §2（四级证据 DTO）/§5（五状态中文语义）/§6（按角色聚合）/§8（FE 契约）
   （设计文档 2026-12-21-req-2026-1686-review-skill-kb-evidence.md，归档于任务文件）
   本文件纯渲染：不发请求、不写状态、不渲染任何复盘触发按钮（与 views-review-report.js 同边界）。
   请求发起/展开缓存/失败降级归 views-agent-review.js（请求层）；本文件只消费 ReviewEvidenceDto。
   加载序：views-review-report.js 之后、views-agent-review.js 之前（index.html 登记）。
   复用 ui.js h()/badge()/icon()/copyChip()、views-review-report.js rvFmtDur/rvSecTitle、
   views-requirements.js fmtReqTime（加载序先例，与 views-review-report.js 相同）。
   ============================================================ */

/** 证据段五状态徽标 + fallback 文案：与观测服务（requirement-observation-service.ts:64-68）及
    views-requirements.js OBS_STATE_META（REQ-2026-1558 §6.1）逐字同源。
    复制原因：REQ-2026-1680/1678 在途共享文件零改动（契约 §5/§7），不 import 其私有面；
    QA 以字符串相等断言防漂移。后端 detail 优先展示，缺失时 fallback 与之逐字一致。
    色调沿用观测口径：正常绿 / 已过期·暂无记录灰（中性历史态）/ 未配置·连接异常琥珀（可恢复）/ 权限不足红 */
const RVE_STATE_META = {
  ok:           { label: uiText('正常'),     tone: 'green', text: '' },
  expired:      { label: uiText('已过期'),   tone: 'gray',  text: uiText('日志已过期：原环境日志已超出 SLS 保留期被自然清理；已保存的结果与用量仍可查看') },
  empty:        { label: uiText('暂无记录'), tone: 'gray',  text: uiText('暂无记录：原环境中未找到该任务的日志或用量（采集尽力而为，在途/刚结束任务请稍后查看）') },
  unconfigured: { label: uiText('未配置'),   tone: 'amber', text: uiText('未配置：原工作空间观测未配置或凭证缺失，请联系管理员配置共享凭证或导入原团队') },
  forbidden:    { label: uiText('权限不足'), tone: 'red',   text: uiText('权限不足：当前凭证缺少原环境日志读取权限，请联系管理员授予 SLS 读权限') },
  unreachable:  { label: uiText('连接异常'), tone: 'amber', text: uiText('连接异常：无法连接原环境观测服务，请稍后重试（不会自动改查当前环境）') },
};

/** 四级三态徽标（契约 §2.1/§8.2）：yes=实证存在 / no=实证缺席（查询成功零命中且已过冲洗延迟窗）/
    unknown=证据不足（显式「未知」，绝不记 0、不虚构）。no 是实证否定，与 unknown 语义严格区分——
    AC1 据此区分「挂载未调用」（L1 yes + L2/L3 no）与「调用未命中」（L3 yes + L4 命中 no） */
const RVE_LEVEL_META = {
  yes:     { label: uiText('是'),   tone: 'green', tip: uiText('实证存在：证据命中（见来源时间戳/ID）') },
  no:      { label: uiText('否'),   tone: 'gray',  tip: uiText('实证缺席：查询成功且零证据，并已过 SLS 冲洗延迟窗（不是「未知」）') },
  unknown: { label: uiText('未知'), tone: 'amber', tip: uiText('证据不足：通道不可得/字段未锁定/冲洗延迟窗内；不记 0、不虚构') },
};

/** 证据来源类型中文标签（EvidenceRef.kind，契约 §2.2；未知 kind 原样透传） */
const RVE_REF_KIND = {
  'span': 'span',
  'tool-event': uiText('工具事件'),
  'trajectory': uiText('轨迹'),
  'agentcore-spec': uiText('配置投影'),
  'kb-config': uiText('知识库配置'),
  'result-text': uiText('结果文本'),
  'shell-output': uiText('shell 输出'),
};

/** mcporter 调用成败徽标（契约 §2.2 McporterCallItem.outcome） */
function rveOutcomeBadge(outcome) {
  if (outcome === 'success') return badge(uiText('成功'), 'green');
  if (outcome === 'failed') return badge(uiText('失败'), 'red');
  return badge(uiText('未知'), 'amber');
}

/** 五状态徽标（行级可用性/总体裁决共用；非法值按 unreachable 兜底，渲染不抛错） */
function rveStateBadge(state) {
  const m = RVE_STATE_META[state] || RVE_STATE_META.unreachable;
  return badge(m.label, m.tone);
}

/** 四级三态徽标（非法/缺失值按 unknown 兜底——证据不足绝不冒充 yes/no） */
function rveLevelBadge(state) {
  const m = RVE_LEVEL_META[state] || RVE_LEVEL_META.unknown;
  const b = badge(m.label, m.tone);
  b.title = m.tip;
  return b;
}

/** 证据计数展示（契约 §8.2）：null/非有限数 → 「未知」（绝不记 0）；真实 0 → 「0」。
    与观测 obsNum 的「—」口径不同：证据级未知用中文「未知」（占位符口径契约锁定） */
function rveNum(v) { return (typeof v === 'number' && Number.isFinite(v)) ? String(v) : uiText('未知'); }

/** 证据时长展示：null/非有限数 → 「未知」；亚秒级保留 ms 精度（367ms，避免 rvFmtDur 抹成 0s 误读为零）；
    ≥1s → rvFmtDur 口径（0 → 0s，真实零时长） */
function rveDur(v) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return uiText('未知');
  if (v >= 0 && v < 1000) return Math.round(v) + 'ms';
  return rvFmtDur(v);
}

/** 三态合法化（仅 yes/no 透传，其余一律 unknown） */
function rveLevelState(v) { return (v === 'yes' || v === 'no') ? v : 'unknown'; }

/* ---------- 证据来源 refs（每级 ≤5 条由 BFF 保证，契约 §2.2） ---------- */

/** 单条 ref 行：类型 + 时间戳（fmtReqTime 本地展示，UTC ISO 源）+ 可复制 ID 芯片 + 归属成员 + 中文置信说明；
    traceId 进整行 title（span 类可复核锚点）。缺失字段不渲染，绝不虚构 */
function rveRefLine(r) {
  const chip = r.id ? copyChip(String(r.id)) : null;
  if (chip) chip.style.fontSize = '11px';
  const title = r.traceId ? 'traceId: ' + r.traceId : null;
  return h('div', { title, style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:3px' },
    h('span', { style: 'font-size:10.5px;color:var(--ink-3);border:1px solid var(--border);border-radius:4px;padding:0 4px;flex:none' },
      RVE_REF_KIND[r.kind] || r.kind || uiText('来源')),
    r.at ? h('span', { class: 'mono', style: 'font-size:11px;color:var(--ink-3)' }, fmtReqTime(r.at)) : null,
    chip,
    r.agentId ? h('span', { class: 'mono', style: 'font-size:10.5px;color:var(--ink-3);word-break:break-all' }, r.agentId) : null,
    r.note ? h('span', { style: 'font-size:11px;color:var(--ink-3);line-height:1.5' }, r.note) : null);
}

function rveRefs(refs) {
  const list = (Array.isArray(refs) ? refs : []).filter(r => r && typeof r === 'object');
  if (!list.length) return null;
  return h('div', null, list.map(rveRefLine));
}

/* ---------- 证据表壳（抽屉 620px 宽约束：复用 .rv-workers 密集布局，百分比列宽） ---------- */

/** .rv-workers 为 table-layout:fixed + 6px 8px 密集 padding（worker 汇总同款，适配抽屉窄宽）；
    其 td 默认 nowrap+ellipsis，证据单元格需多行换行——inline white-space:normal 逐格覆盖，
    vertical-align:top 保证多行单元格顶对齐。零 CSS 文件改动（契约附录 B 改动面） */
function rveTable(widths, heads, rows) {
  return h('table', { class: 'rv-workers' },
    h('colgroup', null, widths.map(w => h('col', { style: 'width:' + w }))),
    h('thead', null, h('tr', null, heads.map(t => h('th', null, t)))),
    h('tbody', null, rows.map(cells => h('tr', null, cells.map(c =>
      h('td', { style: 'white-space:normal;word-break:break-word;vertical-align:top' }, c))))));
}

/* ---------- 四级状态表（skills/kbs 共用行渲染） ---------- */

/** 单级行：级名 + 三态徽标 + detail（no/unknown 的中文依据，后端必填）+ refs 来源列表 */
function rveLevelRow(label, lv) {
  const level = (lv && typeof lv === 'object') ? lv : {};
  const cell = [];
  if (level.detail) cell.push(h('div', { style: 'font-size:12px;color:var(--ink-3);line-height:1.6;word-break:break-all' }, level.detail));
  const refs = rveRefs(level.refs);
  if (refs) cell.push(refs);
  if (!cell.length) cell.push(h('span', { class: 'dim' }, '—'));
  return [h('span', { style: 'font-size:12.5px' }, label), rveLevelBadge(level.state), h('div', null, cell)];
}

/** Skill L1 挂载行（契约 §2.2 mounted 特殊形状）：聚合三态 + 按成员展开
    （agentId/岗位/三态/版本选择器/来源类型/ref；不同成员挂载不同） */
function rveMountedRow(mounted) {
  const m = (mounted && typeof mounted === 'object') ? mounted : {};
  const members = (Array.isArray(m.members) ? m.members : []).filter(x => x && typeof x === 'object');
  const cell = [];
  members.forEach(mem => {
    const v = mem.versionSelector;
    const bits = [
      h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, mem.agentId || '—'),
      mem.role ? h('span', { style: 'font-size:11px;color:var(--ink-3)' }, mem.role) : null,
      rveLevelBadge(mem.state),
      (v && v.type) ? h('span', { style: 'font-size:11px;color:var(--ink-3)', title: uiText('版本选择器（1544 投影形状）') }, v.type + (v.value ? ' ' + v.value : '')) : null,
      mem.sourceType ? h('span', { style: 'font-size:11px;color:var(--ink-3)' }, mem.sourceType) : null,
    ];
    cell.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-top:2px' }, bits));
    const refs = rveRefs(mem.ref ? [mem.ref] : []);
    if (refs) cell.push(refs);
  });
  if (!cell.length) cell.push(h('span', { class: 'dim' }, '—'));
  return [h('span', { style: 'font-size:12.5px' }, uiText('L1 挂载')), rveLevelBadge(m.state), h('div', null, cell)];
}

const RVE_LEVEL_WIDTHS = ['16%', '12%', '72%'];
const RVE_LEVEL_HEADS = [uiText('级别'), uiText('状态'), uiText('证据与说明')];

/** Skill 证据卡：名称 + 归因调用次数（null=未知）+ 四级状态表（挂载/加载/真实调用/引用） */
function rveSkillCard(item) {
  const it = (item && typeof item === 'object') ? item : {};
  const rows = [
    rveMountedRow(it.mounted),
    rveLevelRow(uiText('L2 加载'), it.loaded),
    rveLevelRow(uiText('L3 真实调用'), it.invoked),
    rveLevelRow(uiText('L4 引用'), it.cited),
  ];
  return h('div', { style: 'margin-bottom:12px' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
      h('span', { class: 'mono', style: 'font-weight:600;font-size:13px;word-break:break-all' }, it.name || uiText('（未命名）')),
      badge('Skill', 'gray'),
      h('span', { style: 'font-size:12px;color:var(--ink-3)' }, uiText("调用次数：{0}", rveNum(it.calls)))),
    rveTable(RVE_LEVEL_WIDTHS, RVE_LEVEL_HEADS, rows));
}

/** 知识库证据卡：名称/kbId + 检索次数/命中 chunk 数（null=未知）+ 五级状态表（挂载/加载/真实调用/命中/引用） */
function rveKbCard(item) {
  const it = (item && typeof item === 'object') ? item : {};
  const rows = [
    rveLevelRow(uiText('L1 挂载'), it.mounted),
    rveLevelRow(uiText('L2 加载'), it.loaded),
    rveLevelRow(uiText('L3 真实调用'), it.invoked),
    rveLevelRow(uiText('L4 命中'), it.hit),
    rveLevelRow(uiText('L4 引用'), it.cited),
  ];
  const idChip = it.kbId ? copyChip(String(it.kbId)) : null;
  if (idChip) idChip.style.fontSize = '11px';
  return h('div', { style: 'margin-bottom:12px' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
      h('span', { style: 'font-weight:600;font-size:13px;word-break:break-all' }, it.name || uiText('（未命名知识库）')),
      badge(uiText('知识库'), 'gray'),
      idChip,
      h('span', { style: 'font-size:12px;color:var(--ink-3)' },
        uiText("检索次数：{0} · 命中 chunk 数：{1}", rveNum(it.searches), rveNum(it.hits)))),
    rveTable(RVE_LEVEL_WIDTHS, RVE_LEVEL_HEADS, rows));
}

/* ---------- mcporter 间接调用归因清单（契约 §3/§8.2：server/tool/时间/耗时/成败） ---------- */

function rveMcporterTable(items) {
  const rows = (Array.isArray(items) ? items : []).filter(x => x && typeof x === 'object');
  if (!rows.length) return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无 mcporter 间接调用归因记录'));
  return rveTable(
    ['26%', '17%', '13%', '21%', '11%', '12%'],
    ['server / tool', uiText('归因挂载'), uiText('成员'), uiText('时间'), uiText('耗时'), uiText('成败')],
    rows.map(c => {
      const refTitle = c.ref ? ('spanId: ' + (c.ref.id || '—') + (c.ref.traceId ? ' · traceId: ' + c.ref.traceId : '')) : null;
      return [
        h('span', { class: 'mono', style: 'font-size:12px', title: refTitle },
          (c.server || '—') + ' / ' + (c.tool || '—')),
        c.matchedServer
          ? h('span', { class: 'mono', style: 'font-size:11px' }, c.matchedServer)
          : h('span', { class: 'dim', title: uiText('未匹配到挂载 MCP 清单（保留解析名，不虚构归属，详见查询说明）') }, uiText('未匹配')),
        h('span', { class: 'mono', style: 'font-size:11px' }, c.agentId || '—'),
        h('span', { class: 'mono', style: 'font-size:11.5px' }, c.at ? fmtReqTime(c.at) : '—'),
        h('span', { class: 'mono' }, rveDur(c.durationMs)),
        rveOutcomeBadge(c.outcome),
      ];
    }));
}

/* ---------- 按角色聚合（契约 §6：与 TimelineWorker 同键，指标分列不混算） ---------- */

function rveRolesTable(dto) {
  const rows = (Array.isArray(dto.roles) ? dto.roles : []).filter(x => x && typeof x === 'object');
  const totals = (dto.roleTotals && typeof dto.roleTotals === 'object') ? dto.roleTotals : {};
  if (!rows.length && !totals.leader && !totals.worker) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无按角色聚合数据'));
  }
  const num = v => h('span', { class: 'mono' }, rveNum(v));
  const dur = v => h('span', { class: 'mono' }, rveDur(v));
  const body = rows.map(r => [
    h('div', null,
      h('div', null, r.role || uiText('其它')),
      h('div', { class: 'mono', style: 'font-size:10.5px;color:var(--ink-3);word-break:break-all' }, r.userId || '—')),
    r.teamRole === 'leader' ? badge('TL', 'cyan') : r.teamRole === 'worker' ? badge('worker', 'gray') : h('span', { class: 'dim' }, '—'),
    num(r.calls),
    dur(r.totalDurationMs),
    num(r.failedCalls),
    num(r.mcporterCalls),
    rveStateBadge(r.state),
  ]);
  /* TL/worker 小计（roleTotals）：null 语义同成员行——未知不记 0 */
  [['leader', uiText('TL 小计')], ['worker', uiText('worker 小计')]].forEach(pair => {
    const t = totals[pair[0]];
    body.push([
      h('span', { style: 'font-weight:600' }, pair[1]),
      h('span', { class: 'dim' }, '—'),
      num(t && t.calls),
      dur(t && t.totalDurationMs),
      num(t && t.failedCalls),
      num(t && t.mcporterCalls),
      h('span', { class: 'dim' }, '—'),
    ]);
  });
  return rveTable(
    ['23%', '11%', '12%', '14%', '10%', '12%', '18%'],
    [uiText('角色'), uiText('团队角色'), uiText('调用次数'), uiText('调用耗时'), uiText('失败数'), 'mcporter', uiText('可用性')],
    body);
}

/* ---------- 证据块入口（views-agent-review.js 请求成功后调用） ---------- */

/** ReviewEvidenceDto → 证据内容 DOM（纯渲染，逐字段防御，渲染不抛错）：
    元信息（绑定/窗口/查询时间）→ 五状态横幅（state≠ok，detail 后端优先、fallback 逐字同源）→
    降级提示 → Skill 四级状态表 → 知识库五级状态表 → mcporter 归因清单 → 按角色聚合（含 TL/worker 小计）→
    查询说明折叠区（notes）。未知显「未知」（null），真实 0 显「0」；绝不虚构命中/调用 */
function renderReviewEvidence(dto) {
  const d = (dto && typeof dto === 'object') ? dto : {};
  const nodes = [];
  const b = d.binding;
  if (b) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px;line-height:1.7;margin-bottom:4px;word-break:break-all' },
      uiText("原环境：实例 {0} · 工作空间 {1} · 团队 {2}", (b.acInstance || '—'), (b.workspaceId || '—'), (b.teamName || '—'))));
  }
  if (d.window) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' },
      uiText("证据窗口：{0} ~ {1}", fmtReqTime(d.window.from), fmtReqTime(d.window.to))));
  }
  if (d.generatedAt) {
    nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:8px' }, uiText("查询时间：{0}", fmtReqTime(d.generatedAt))));
  }
  const state = d.state || 'unreachable';
  const meta = RVE_STATE_META[state] || RVE_STATE_META.unreachable;
  if (state !== 'ok') {
    nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px' },
      badge(meta.label, meta.tone),
      h('span', { style: 'font-size:12.5px;line-height:1.7;word-break:break-all' }, d.detail || meta.text)));
  }
  if (d.degraded) {
    nodes.push(h('div', { style: 'font-size:12px;color:var(--ink-3);margin-bottom:8px' },
      uiText('部分证据通道降级或失败，结果可能不完整（详见查询说明）')));
  }
  const skills = (Array.isArray(d.skills) ? d.skills : []).filter(x => x && typeof x === 'object');
  const kbs = (Array.isArray(d.kbs) ? d.kbs : []).filter(x => x && typeof x === 'object');
  nodes.push(h('section', { style: 'margin-top:10px' },
    rvSecTitle(uiText("Skill 使用证据（{0} 项）", skills.length), 'book'),
    skills.length ? h('div', null, skills.map(rveSkillCard))
      : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无 Skill 证据项'))));
  nodes.push(h('section', { style: 'margin-top:10px' },
    rvSecTitle(uiText("知识库使用证据（{0} 项）", kbs.length), 'hd-bulb'),
    kbs.length ? h('div', null, kbs.map(rveKbCard))
      : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('无知识库证据项'))));
  const mc = Array.isArray(d.mcporterCalls) ? d.mcporterCalls : [];
  nodes.push(h('section', { style: 'margin-top:10px' },
    rvSecTitle(uiText("mcporter 间接调用归因（{0} 次）", mc.length), 'server'),
    rveMcporterTable(mc)));
  nodes.push(h('section', { style: 'margin-top:10px' },
    rvSecTitle(uiText('按角色聚合（与 Worker 汇总同键）'), 'tasks'),
    rveRolesTable(d)));
  const notes = (Array.isArray(d.notes) ? d.notes : []).filter(n => typeof n === 'string' && n);
  if (notes.length) {
    nodes.push(h('details', { style: 'margin-top:10px' },
      h('summary', { style: 'cursor:pointer;font-size:12px;color:var(--ink-3)' }, uiText("查询说明（{0} 条）", notes.length)),
      h('ul', { style: 'margin:6px 0 0;padding-left:18px;font-size:12px;color:var(--ink-3);line-height:1.7' },
        notes.map(n => h('li', { style: 'word-break:break-all' }, n)))));
  }
  return h('div', null, nodes);
}