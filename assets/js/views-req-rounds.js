/* ============================================================
   视图：需求管理 · 多轮执行（自 views-requirements.js 物理拆分，2026-12-24）
   包含：轮次与证据
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

/* ==================== REQ-2026-1569：多轮执行——轮次时间线与待确认操作区（设计 §2.9.3/§2.9.4） ==================== */

// 轮次展开态页面级记忆（reqCapsuleOpenKeys 先例：模块级，终态整页重绘不重置；浏览器整页刷新恢复默认）。
// key = req.id + ':round:' + roundNo → 显式 boolean（用户切换过的状态）；未记录 → 默认值
// （REQ-2026-1603 D10：活跃轮 pending/running 优先展开；无活跃轮时最新轮 max round_no 展开，其余收起）。
// 用 Map 而非 Set：需记住「用户显式收起了活跃轮」，重绘不重开。
const reqRoundOpenState = new Map();

// REQ-2026-1604（D7，契约 §2.3）：选中轮页面级记忆（reqRoundOpenState 同款范式：模块级，
// 终态整页重绘不重置；浏览器整页刷新恢复默认最新轮）。key = req.id → roundNo；
// 默认选中 = 最新轮（max roundNo；活跃轮必为最新轮，G1 只绑最新轮，语义自然覆盖 1603 D10）；
// 防御：记忆的选中轮不存在 → 回落最新轮。
const reqRoundSelected = new Map();

// REQ-2026-1604（D5，契约 §2.3）：选中轮全量 RoundDto 按需缓存。key = req.id + ':' + roundNo → RoundDto。
// 切换命中缓存直接渲染；终态整页重绘（renderReqDetail 入口）清空该需求缓存——收敛数据可能已更新，
// 重绘后按需重拉。不再一次性拉全量 GET rounds（local.roundsFull 挂载点退役）。
const reqRoundDetailCache = new Map();

// REQ-2026-1604 R1（契约 §2.6/§2.8/§1.6）：选中历史 team 轮子任务数/参与人实时兜底缓存。
// key = req.id + ':' + roundNo → { subTaskCount, completedSubTaskCount, participants } | { failed:true }。
// 仅当摘要 subTaskCount=null（历史轮 refs 未持久化）且 taskId 非空时一次性 GET team-task?taskId= 兜底；
// 命中仅更新该轮头部子任务行与参与人展示并标注来源为实时；失败保持「暂无」不报错阻塞。
// 终态整页重绘（renderReqDetail 入口）随详情缓存一并清空；不进入 2.5s 轮询、零新增定时器。
const reqRoundLiveFallback = new Map();

// REQ-2026-1683（设计 §4.2，契约 §1）：选中轮交付证据 EvidenceDto 按需缓存。key = req.id + ':' + roundNo。
// 与 reqRoundDetailCache 并列：切换命中缓存直接渲染；终态整页重绘（renderReqDetail 入口）随详情缓存一并清空。
// 零新增定时器：进行中轮仅切轮/手动重试更新，不轮询。
const reqRoundEvidenceCache = new Map();

// REQ-2026-1770（E01）：选中轮团队配置快照列表按需缓存。key = req.id + ':' + roundNo → ConfigSnapshotDto[]。
// reqRoundEvidenceCache 同款范式：切换命中缓存直接渲染；终态整页重绘（renderReqDetail 入口）随详情缓存一并清空。
// 读路径只查快照端点（getRequirementRoundConfigSnapshots），失败/空集绝不回退当前配置（AC6）；
// 零新增定时器：仅切轮/手动重试更新，不轮询。仅 team 轮触发（solo 轮无团队配置快照语义，零请求）。
const reqRoundConfigSnapCache = new Map();

/** 轮次通道展示：团队 = 团队名（名称未知兜底，不造数）；单兵 = 单兵 · 执行人名
    （deliverableRefs.agentName 优先；REQ-2026-1604：摘要富化 participants 首位兜底——
    历史 solo 轮 refs 不在摘要 DTO 时仍可显执行人；再缺失回落最近单兵执行人既有链） */
function roundChannelText(round, req) {
  if (round.channel === 'team') return uiText("团队 · {0}", (round.teamName || uiText('名称未知')));
  const dr = round.deliverableRefs;
  const p = Array.isArray(round.participants) ? round.participants[0] : null;
  const agentName = (dr && dr.agentName) || (p && p.name) || (req.lastExecChannel === 'solo' ? req.lastExecAgentName : null);
  return uiText("单兵{0}", (agentName ? ' · ' + agentName : ''));
}

/** 轮次授权中文（双布尔独立展示；缺省防御 = 双未授予，不造数） */
function roundAuthText(auth) {
  const a = auth || {};
  return uiText("写入={0}；部署={1}", (a.write ? uiText('已授予') : uiText('未授予')), (a.deploy ? uiText('已授予') : uiText('未授予')));
}

/** 轮次起止时间（本地时区展示，fmtEvtTime 同款）：未派发 / 进行中 / 已终态三形态 */
function roundTimeRange(round) {
  if (!round.startedAt) return uiText('尚未派发');
  const start = fmtEvtTime(round.startedAt);
  if (round.finishedAt) return start + ' → ' + fmtEvtTime(round.finishedAt);
  return uiText("{0} 起 · {1}", start, (round.status === 'running' ? uiText('进行中') : uiText('未结束')));
}

/* ==================== REQ-2026-1604：轮次投入字段展示助手（实现契约 §2.2/§2.8，缺失口径冻结） ==================== */

/** 耗时毫秒 → 「N分N秒」（秒恒显示、分钟不设上限，跨小时/天不换单位；REQ-2026-1658 起列表 fmtReqDuration 满一小时改总小时口径，
    本助手为轮次详情有意保留分钟口径、行为零改动，两者不再逐字对齐）；
    null/非数值/负值（防御）→ 「—」。running/pending 的「进行中/尚未派发」语义由调用方区分，本助手仅格式化数值 */
function fmtDurationMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '—';
  const totalSec = Math.floor(ms / 1000);
  return uiText("{0}分{1}秒", Math.floor(totalSec / 60), (totalSec % 60));
}

/** 轮次头部修改内容摘要（AC1）：cm 轮取 supplement（修改意见）、legacy 轮取 resultSummary，主来源空时互为兜底；
    首行 trim 截 ≤60 字 + 「…」（全文在详情输入/输出段）；两者皆空 → 「（无修改摘要）」 */
function roundHeaderText(round) {
  const isCm = round.origin === 'continue-modify';
  const primary = isCm ? round.supplement : round.resultSummary;
  const fallback = isCm ? round.resultSummary : round.supplement;
  const text = String(primary || fallback || '').trim();
  if (!text) return uiText('（无修改摘要）');
  const firstLine = text.split(/\r?\n/)[0].trim();
  const cut = firstLine.length > 60 ? firstLine.slice(0, 60) : firstLine;
  return cut + (cut.length < text.length ? '…' : '');
}

/** 轮次头部执行耗时（AC1）：durationMs 非 null → fmtDurationMs；
    null + running/pending → 「进行中」/「尚未派发」；其余 null → 「—」（不造数） */
function roundDurationText(round) {
  if (round.durationMs != null) return fmtDurationMs(round.durationMs);
  if (round.status === 'running') return uiText('进行中');
  if (round.status === 'pending') return uiText('尚未派发');
  return '—';
}

/** 轮次头部子任务完成情况（AC1/§2.8）：solo → 「单兵 · 无子任务」（领域事实非缺失）；
    team 计数非 null → 「完成/总数」（完成数缺失显「—」）；team null（历史轮未持久化）→ 「暂无」 */
function roundSubTaskText(round) {
  if (round.channel !== 'team') return uiText('单兵 · 无子任务');
  if (round.subTaskCount == null) return uiText('暂无');
  return (round.completedSubTaskCount != null ? round.completedSubTaskCount : '—') + '/' + round.subTaskCount;
}

/** 轮次头部 Token 节点（AC1/§2.8）：tokenTotal 非 null → mono 数值，tokenComplete=false 追加琥珀「统计不完整」
    （title 悬浮冻结口径）；null → 「—（暂无用量数据）」，绝不记 0 */
function roundTokenNode(round) {
  if (round.tokenTotal == null) return h('span', { class: 'dim' }, uiText('—（暂无用量数据）'));
  return h('span', { style: 'display:inline-flex;align-items:baseline;gap:5px' },
    h('span', { class: 'mono' }, String(round.tokenTotal)),
    round.tokenComplete === false ? h('span', {
      style: 'color:var(--amber);font-size:11px',
      title: uiText('统计不完整：部分轮次Token缺失，累计值为已知部分之和，缺失不记 0'),
    }, uiText('统计不完整')) : null);
}

/** REQ-2026-1724（D8）：轮级设计资料下载——既有 content 端点 additive ?roundNo（命中轮级集解析，
    归属校验 轮→需求→项目，viewer）；Blob → 临时 objectURL 触发下载，用毕即 revoke（无公开永久链接） */
function downloadRoundAsset(req, round, asset) {
  API.fetchDesignAssetContent(req.id, asset.assetId, { roundNo: round.roundNo, disposition: 'attachment' }).then(blob => {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: asset.fileName || asset.name || ('asset-' + asset.assetId) });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }).catch(e => toast(uiText("资料下载失败：{0}", (e.message || uiText('未知错误'))), 'red'));
}

/** 轮次展开四段（输入/输出/执行过程/交付物引用，设计 §2.9.3）：
    full = RoundDto 全量（inputSnapshot/deliverableRefs）；缺失时按加载态/失败态降级（可重试）。
    字段缺失 vs 空值语义按设计 §3.3：taskId=null 尚未派发；resultSummary=null 未收敛或摘要为空；
    deliverableRefs=null 未收敛；supplement='' 无补充要求（与 null 区分）。 */
function reqRoundExpandedBody(req, round, full, ctx) {
  if (!full) {
    if (ctx.loading) return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:8px 0' }, spinner(), uiText(' 轮次详情加载中…'))];
    return [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;padding:8px 0' },
      uiText("轮次详情加载失败：{0} ", (ctx.error || uiText('未知错误'))),
      h('button', { class: 'btn sm', type: 'button', onclick: () => ctx.retry() }, uiText('重试')))];
  }
  const snap = full.inputSnapshot || {};
  const dr = full.deliverableRefs;
  const sec = (title, ...nodes) => h('div', { style: 'padding:8px 0;border-top:1px dashed var(--line)' },
    h('div', { style: 'font-weight:600;font-size:12.5px;color:var(--ink2);margin-bottom:6px' }, title), ...nodes);
  const pre = (text, emptyText) => (text == null || text === '')
    ? h('div', { class: 'dim', style: 'font-size:12.5px' }, emptyText)
    : h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;max-height:180px;overflow:auto' }, String(text));
  const dimLine = text => h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7' }, text);

  /* ① 输入：快照 original 摘要 / 补充要求 / 范围 / 授权 / 已确认决策 / 历史轮次摘要 / 历史交付物引用 */
  const orig = snap.original || {};
  const decisions = Array.isArray(snap.confirmedDecisions) ? snap.confirmedDecisions : [];
  const history = Array.isArray(snap.history) ? snap.history : [];
  const snapRefs = Array.isArray(snap.deliverableRefs) ? snap.deliverableRefs : [];
  const DECISION_KIND = { round_result: uiText('结果摘要'), supplement: uiText('补充要求') };
  // REQ-2026-1603（设计 §2.8.3/§3.3）：继续修改轮识别——快照 additive 键 origin 为权威，
  // 摘要 DTO additive origin 键兜底（legacy 轮无此键 = dispatch/continue，输入段逐字不变）
  const isContinueModify = snap.origin === 'continue-modify' || round.origin === 'continue-modify';
  const inputNodes = [
    h('div', { style: 'font-size:12.5px;line-height:1.7;margin-bottom:6px' },
      h('span', { class: 'mono' }, orig.code || req.id), ' · ', orig.title || req.title,
      orig.priority ? h('span', { class: 'dim' }, ' · ' + orig.priority) : null),
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:2px' }, uiText('描述（纯文本摘录）')),
    pre(orig.description, uiText('（无描述）')),
    h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('验收标准（纯文本摘录）')),
    pre(orig.acceptance, uiText('（无验收标准）')),
    // REQ-2026-1603（设计 §2.8.3）：输入段按轮次来源渲染——继续修改轮 = 本轮修改意见（opinionHtml 富文本，
    // 内联截图可见，req-desc html 口径先例；缺失时纯文本降级）+ 可选补充验收标准 + 当前 main 基线引用；
    // legacy 轮 = 本轮补充要求（逐字不变）
    ...(isContinueModify ? [
      // REQ-2026-1724（D8）：统一编辑器续轮（快照 editorVersion===2）= 想法（文本 + ideaImageIds 参考图）+
      // 本轮确认块（标题/增量描述/实施建议/验收）+ 本轮设计资料清单（roundAssets）；
      // legacy cm 轮（无 editorVersion）渲染逐字不变（opinionHtml 内联 base64 原样）
      ...(snap.editorVersion === 2 ? [
        h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('本轮想法')),
        pre(snap.idea || snap.supplement, uiText('（无想法）')),
        ...((Array.isArray(snap.ideaImageIds) && snap.ideaImageIds.length) ? [
          h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText("想法参考图（{0} 张）", snap.ideaImageIds.length)),
          h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, snap.ideaImageIds.map(id =>
            h('img', { 'data-body-img': '1',
              'data-body-src': '/api/projects/' + req.projectId + '/requirement-body-images/' + id + '/content',
              src: '/api/projects/' + req.projectId + '/requirement-body-images/' + id + '/content',
              alt: uiText("想法参考图 {0}", id), class: 'req-img',
              style: 'max-width:160px;max-height:120px;border:1px solid var(--line);border-radius:6px;background:var(--bg2)' }))),
        ] : []),
        ...(snap.confirmed ? [
          h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('本轮确认内容')),
          snap.confirmed.title ? h('div', { style: 'font-size:12.5px;line-height:1.7' }, h('span', { class: 'dim' }, uiText('本轮标题：')), snap.confirmed.title) : null,
          snap.confirmed.descriptionHtml ? h('div', { class: 'req-desc', html: snap.confirmed.descriptionHtml }) : null,
          snap.confirmed.suggestions ? h('div', { style: 'font-size:12.5px;line-height:1.7;margin-top:4px' }, h('span', { class: 'dim' }, uiText('实施建议：')), snap.confirmed.suggestions) : null,
          snap.confirmed.acceptanceHtml ? h('div', { class: 'req-desc', html: snap.confirmed.acceptanceHtml }) : null,
        ].filter(Boolean) : []),
        ...(full.roundAssets && Array.isArray(full.roundAssets.items) && full.roundAssets.items.length ? [
          h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText("本轮设计资料（清单 v{0} · {1} 份）", full.roundAssets.version, full.roundAssets.items.length)),
          ...full.roundAssets.items.map(a => h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;margin-top:2px' },
            h('span', null, a.name + (a.purpose ? '（' + a.purpose + '）' : '')),
            h('span', { class: 'dim' }, a.size != null ? fmtAssetSize(a.size) : ''),
            h('button', { class: 'btn sm', type: 'button', onclick: () => downloadRoundAsset(req, round, a) }, uiText('下载')))),
        ] : []),
      ] : [
        h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('本轮修改意见')),
        snap.opinionHtml
          ? h('div', { class: 'req-desc', html: snap.opinionHtml })
          : pre(snap.supplement, uiText('（无修改意见）')),
        ...(snap.acceptanceSupplement ? [
          h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('本轮补充验收标准')),
          snap.acceptanceSupplementHtml
            ? h('div', { class: 'req-desc', html: snap.acceptanceSupplementHtml })
            : pre(snap.acceptanceSupplement, ''),
        ] : []),
      ]),
      ...(snap.baseline ? [
        h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('当前 main 基线')),
        ...((snap.baseline.repos || []).length
          ? snap.baseline.repos.map(b => dimLine((b.name || '—') + '：' + (b.branch || 'main') + ' @ ' + (b.commitSha || '—')
              + '（' + (b.source === 'live' ? uiText('实时获取') : uiText('索引兜底，可能滞后')) + '）'))
          : [dimLine(snap.baseline.note || uiText('基线引用获取失败（不影响下发）：执行时请以远端默认分支最新 HEAD 为准'))]),
      ] : []),
    ] : [
      h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('本轮补充要求')),
      pre(snap.supplement, uiText('（无补充要求）')),
    ]),
    dimLine(uiText("执行范围：{0} · 本轮授权：{1}", ((ROUND_SCOPE_META[snap.scope || round.scope] || {}).label || snap.scope || round.scope || '—'), roundAuthText(snap.authorization || round.authorization))),
    h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('已确认决策')),
    decisions.length
      ? h('div', null, decisions.map(d => dimLine(uiText("第 {0} 轮{1}：{2}", d.roundNo, (DECISION_KIND[d.kind] || d.kind), (d.text || '')))))
      : dimLine(uiText('（无）')),
    h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('历史轮次摘要')),
    history.length
      ? h('div', null, history.map(x => dimLine(uiText("第 {0} 轮（{1} · {2} · {3}）：{4}", x.roundNo, (x.channel === 'team' ? uiText('团队') : uiText('单兵')), ((ROUND_STATUS_META[x.status] || {}).label || x.status), roundTimeRange(x), (x.summary || uiText('（无摘要）'))))))
      : dimLine(uiText('（首轮，无历史轮次）')),
    h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, uiText('历史交付物引用')),
    snapRefs.length
      ? h('div', null, snapRefs.map(x => dimLine((x.channel === 'team' ? uiText('团队') : uiText('单兵')) + ' taskId=' + (x.taskId || '—')
          + (x.assetManifestId != null ? uiText(" · 资料清单 v{0}", x.assetManifestId) : ''))))
      : dimLine(uiText('（无）')),
  ];

  /* ② 输出：结果摘要 + 任务标识 + 快照版本引用 + 单兵对比/用量 */
  const outputNodes = [
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:2px' }, uiText('结果摘要')),
    pre(full.resultSummary, uiText('（暂无结果摘要：未收敛或摘要为空，交付正文见附件引用/结果文本）')),
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-size:12.5px' },
      h('span', { class: 'dim', style: 'flex:none' }, uiText('任务 ID')),
      round.taskId ? copyChip(round.channel === 'solo' ? '#' + round.taskId : round.taskId) : h('span', { class: 'dim' }, uiText('尚未派发')),
      h('span', { class: 'dim' }, roundChannelText(round, req)),
      Number(round.attempt) > 0 ? h('span', { class: 'dim' }, uiText("派发尝试 {0} 次", round.attempt)) : null),
  ];
  if (dr && dr.channel === 'team') {
    const verLine = [
      dr.assetManifestId != null ? uiText("资料清单 v{0}", dr.assetManifestId) : null,
      dr.designSystemVersionId != null ? uiText("规范版本 v{0}", dr.designSystemVersionId) : null,
      dr.digestVersionId != null ? uiText("摘要版本 v{0}", dr.digestVersionId) : null,
    ].filter(Boolean).join(' · ');
    if (verLine) outputNodes.push(dimLine(verLine));
    if (dr.acInstance || dr.workspaceId || dr.region) {
      outputNodes.push(dimLine(uiText("执行环境：{0}", [dr.acInstance, dr.workspaceId ? maskWsId(dr.workspaceId) : null, dr.region].filter(Boolean).join(' · '))));
    }
  }
  if (dr && dr.channel === 'solo') {
    const sum = sumExecUsage(dr.usage);
    outputNodes.push(dimLine(uiText("Token 消耗：{0}", (sum ? String(sum.total) : uiText('—（暂无用量数据，不造数）')))));
    outputNodes.push(dr.comparison ? comparisonBlock(dr.comparison) : comparisonPlaceholder());
  }

  /* ③ 执行过程：req.events 按 payload.roundNo === N 或 payload.taskId === round.taskId 匹配，时间升序；
     REQ-2026-1604（契约 §2.7，AC3）：additive OR 条件 attemptTaskIds——覆盖早期 attempt 的未打 roundNo 事件
     （agent_team_task_failed/created 等 payload 仅带 taskId），消除跨轮遗漏；
     仍无匹配的事件保留在下方「操作记录」全量时间线可见（设计 §2.9.3 成文口径不变） */
  const evs = (req.events || [])
    .filter(ev => ev.payload && (ev.payload.roundNo === round.roundNo
      || (round.taskId && ev.payload.taskId === round.taskId)
      || (ev.payload.taskId && (round.attemptTaskIds || []).includes(ev.payload.taskId))))
    .slice()
    .sort((a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0));
  const processNodes = [evs.length
    ? h('div', { class: 'tl' }, evs.map(ev =>
        h('div', { class: 'tl-item' }, h('span', { class: 't' }, ev.time.split(' ')[1] || ev.time),
          h('span', null, h('span', { class: 'dim' }, ev.time.split(' ')[0] + '　'), ev.text))))
    : dimLine(uiText('（暂无本轮过程事件；未打标事件见下方「操作记录」全量时间线）'))];

  /* ④ 交付物引用：team = resultFileRefs（复制引用后经任务文件接口读取）；solo = 结果正文经既有任务块查看 */
  let refsNodes;
  if (!dr) {
    refsNodes = [dimLine(uiText('（交付物引用尚未收敛）'))];
  } else if (dr.channel === 'team') {
    const refs = Array.isArray(dr.resultFileRefs) ? dr.resultFileRefs : [];
    refsNodes = refs.length
      ? [h('div', { style: 'display:flex;flex-direction:column;gap:4px' }, refs.map(ref => copyChip(ref))),
        dimLine(uiText('复制引用后可经任务文件接口读取附件内容（完整输入快照见上方输入段）'))]
      : [dimLine(uiText('（本轮无结果附件引用）'))];
  } else {
    refsNodes = [dimLine(uiText("单兵结果正文即结果文本：见上方「任务 #{0}」块（输出段含对比与用量）", (round.taskId || '—')))];
  }

  return [
    sec(uiText('输入'), ...inputNodes),
    sec(uiText('输出'), ...outputNodes),
    // REQ-2026-1604（契约 §2.4，AC4）：第五段「相对上一轮」——输出段之后；
    // 数据全部来自两轮摘要/详情 + 一次性对比请求，零新增定时器
    sec(uiText('相对上一轮'), ...reqRoundPrevNodes(req, round, full)),
    sec(uiText('执行过程'), ...processNodes),
    sec(uiText('交付物引用'), ...refsNodes),
    // REQ-2026-1683（设计 §4.1）：第六段「交付证据」汇总卡——随选中轮隔离（data-evidence-card 带轮号），切轮随轮更新
    sec(uiText('交付证据'), h('div', { 'data-evidence-card': String(round.roundNo), style: 'display:flex;flex-direction:column;gap:2px' },
      ...reqEvidenceCardNodes(req, round, full, ctx))),
    // REQ-2026-1770（E01）：第七段「配置快照」——仅 team 轮（solo 无团队配置快照语义，零请求零段）；
    // 数据按选中轮隔离（缓存键 req.id:roundNo），两轮切换配置各轮展示各自快照不互染（AC4）
    ...(round.channel === 'team' ? [sec(uiText('配置快照'), h('div', { 'data-config-snap-section': String(round.roundNo), style: 'display:flex;flex-direction:column;gap:2px' },
      ...reqConfigSnapshotNodes(req, round, ctx)))] : []),
  ];
}

/* ==================== REQ-2026-1683：「交付证据」汇总卡（设计 §4.4/§4.5，契约 §2/§6） ==================== */

/** 证据卡短 SHA 展示：前 7 位（title 全值由调用方补充）；null → 「—」，不造数 */
function evShortSha(sha) { return sha ? String(sha).slice(0, 7) : '—'; }

/** 证据附件下钻：comparison.json/文本引用 → 既有 task-comparison 对比视图（modal 复用 1047 组件，零新路由） */
function openEvidenceComparison(req, round) {
  API.getRequirementTaskComparison(req.id, round.taskId).then(r => {
    const m = modal({
      title: [icon('hd-compare', 16), uiText("改前/改后对比 · 第 {0} 轮", round.roundNo)], width: 1100,
      body: [r.comparison ? comparisonBlock(r.comparison) : comparisonPlaceholder()],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, uiText('关闭'))],
    });
  }).catch(e => toast(uiText("对比获取失败：{0}", e.message), 'red'));
}

/** 「交付证据」卡内容（设计 §4.4 八块 + §4.5 下钻）：
    版本条置顶（不一致红色警示条展示两侧版本值 / 一致无误报 / 未知灰显不默认一致）；
    结论逐字消费后端 conclusion.text（FE 绝不自行计算「通过」）；缺失列缺失项 chips；
    提交/MR/构建/测试结论/验收缺口逐段渲染，降级段显式 degradedNote；
    窗口归属标「窗口匹配」、近似时刻标「近似」、文本推断标「未结构化」——诚实标注不冒充权威；
    附件下钻：图片→既有 task-comparison/image 代理+放大；comparison.json/文本→既有对比视图；其余→copyChip。
    零新增定时器/监听器；重绘清理由 drawBody revokeComparisonImages + replaceChildren 承接。 */
function reqEvidenceCardNodes(req, round, full, ctx) {
  const dimLine = text => h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7' }, text);
  const noteLine = text => h('div', { style: 'color:var(--amber);font-size:12px;line-height:1.7;margin-top:2px' }, text);
  const subHead = text => h('div', { style: 'font-weight:600;font-size:12px;color:var(--ink2);margin:10px 0 4px' }, text);
  const extLink = (href, label) => h('a', { href, target: '_blank', rel: 'noopener', style: 'color:var(--blue);font-size:12px;flex:none' }, label);
  // null 时刻 → 「—」（fmtEvtTime(null) 会落到 epoch，契约 null=缺失不得显示为 1970）
  const evTime = iso => iso ? fmtEvtTime(iso) : '—';

  /* 加载/错误态（设计 §4.3）：403 无重试+联系管理员；404/400 重选轮次；500/网络可重试（单飞防重复） */
  const ev = ctx.evidence;
  if (!ev) {
    if (ctx.evidenceError) {
      const st = ctx.evidenceError.status || 0;
      let text, retryable = true;
      if (st === 403) { text = uiText('无权限查看该需求证据（请联系管理员开通项目权限）'); retryable = false; }
      else if (st === 404) { text = uiText('该轮次不存在（请重新选择轮次）'); retryable = false; }
      else if (st === 400) { text = uiText('轮次参数无效（请重新选择轮次）'); retryable = false; }
      else if (st >= 500) { text = uiText('证据聚合失败，请重试'); }
      else { text = ctx.evidenceError.message || uiText('证据加载失败'); }
      return [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;padding:4px 0' }, text,
        retryable ? h('button', {
          class: 'btn sm', type: 'button', style: 'margin-left:8px',
          disabled: ctx.evidenceLoading ? '' : null,
          title: ctx.evidenceLoading ? uiText('正在加载') : uiText('重新加载本轮证据'),
          onclick: () => ctx.evidenceRetry(),
        }, uiText('重试')) : null)];
    }
    return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, spinner(), uiText(' 证据加载中…'))];
  }

  const nodes = [];
  const vc = ev.versionConsistency || {};
  const delivered = vc.delivered || {};
  const venv = vc.verificationEnv || {};
  const vb = vc.visualBatch || null;

  /* 1) 版本一致性条（置顶）：inconsistent → 红色警示条（复用 visualAnomalyBanner 样式）展示两侧版本值；
        consistent → 绿色中性确认（无误报）；unknown → 灰色「未知」+note（绝不默认一致） */
  if (vc.state === 'inconsistent') {
    let text = uiText("版本不匹配：本轮交付 {0}（{1}），验证环境 {2}（{3}）", evShortSha(delivered.commitSha), (delivered.label || uiText('来源未知')), evShortSha(venv.commitSha), (venv.env || 'verification'));
    if (vb && vb.mismatch === true) text += uiText("；视觉入库批次：期望 {0}，实测 {1}", evShortSha(vb.expectedCommitSha), evShortSha(vb.observedCommitSha));
    const banner = visualAnomalyBanner(text);
    banner.setAttribute('data-evidence-version', 'inconsistent');
    banner.title = uiText("交付全值：{0}\n验证环境全值：{1}{2}", (delivered.commitSha || uiText('缺失')), (venv.commitSha || uiText('缺失')), (vb && vb.mismatch === true ? uiText("\n视觉批次期望：{0}\n视觉批次实测：{1}", (vb.expectedCommitSha || uiText('未设定')), (vb.observedCommitSha || uiText('缺失'))) : ''));
    nodes.push(banner);
  } else if (vc.state === 'consistent') {
    nodes.push(h('div', {
      'data-evidence-version': 'consistent',
      style: 'display:flex;align-items:center;gap:6px;color:var(--green);font-size:12.5px;line-height:1.7;padding:6px 10px;border:1px solid rgba(76,175,120,.35);border-radius:8px;background:rgba(76,175,120,.07)',
      title: uiText("交付全值：{0}\n验证环境全值：{1}", (delivered.commitSha || ''), (venv.commitSha || '')),
    }, icon('hd-success', 14), uiText("版本一致：交付 {0} = 验证环境 {1}", evShortSha(delivered.commitSha), evShortSha(venv.commitSha))));
  } else {
    nodes.push(h('div', { class: 'dim', 'data-evidence-version': 'unknown', style: 'display:flex;align-items:center;gap:6px;font-size:12.5px;line-height:1.7;padding:6px 10px;border:1px dashed var(--line);border-radius:8px' },
      icon('hd-info', 14), uiText("版本一致性未知：{0}", (vc.note || uiText('缺失判定所需版本信息')))));
  }

  /* 2) 结论行：逐字消费 conclusion.text；insufficient → 红色加粗 + 缺失项 chips（固定顺序由后端保证） */
  const concl = ev.conclusion || {};
  const insufficient = concl.verdict === 'insufficient-evidence';
  nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px' },
    h('span', { 'data-evidence-conclusion': concl.verdict || 'unknown', style: 'font-weight:600;font-size:13px;color:' + (insufficient ? 'var(--red)' : 'var(--ink)') }, concl.text || uiText('证据不足，不可判通过')),
    (Array.isArray(concl.missing) ? concl.missing : []).map(m => badge(uiText("缺失：{0}", m), 'red'))));

  /* 2.5) REQ-2026-1780 v2：环境发布核验段（环境实测口径）——纯消费既有 EvidenceDto，零新增请求。
     硬约束：不以申请值/全项目最新成功 run/当前 HEAD 冒充实测；窗口匹配/参照显式降级；证据不全显式「待核实」；
     包含性三维（构建含本单/环境归属/功能验收）消费服务端判定，FE 不做祖先/包含计算（复用 1685，不重复实现）；
     主线前移仅信息性说明，无任何复跑 CTA。设计 docs/design/2026-12-28-req-2026-1780-v2-paw-verify-fe.md §1。
     对齐面：BE v2 若提供 run 级实测 SHA（commitSha/actualCommitSha）、digest 留存、containsRequirement 显式判定，
     下方防御分支自动消费；缺失一律待核实/未提供，不虚构。 */
  const v2Nodes = [];
  const v2Line = (...kids) => h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:3px' }, ...kids);
  const v2Label = text => h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, text);
  const pendingBadge = tip => { const b = badge(uiText('待核实'), 'amber'); if (tip) b.title = tip; return b; };
  // 申请 SHA（本单交付锚点）：权威 MR 合入 / 窗口匹配降级 / 缺失待核实
  const srcBadge = delivered.source === 'mr-merged' ? badge(uiText('权威 · MR 合入'), 'green')
    : delivered.source === 'push-event' ? badge(uiText('窗口匹配 · 非权威'), 'amber')
    : pendingBadge(uiText('交付锚点来源未提供，不拿其他值冒充'));
  v2Nodes.push(v2Line(v2Label(uiText('申请 SHA（本单交付）')),
    delivered.commitSha ? copyChip(delivered.commitSha) : h('span', { class: 'dim' }, uiText('未提供')),
    srcBadge,
    delivered.label ? h('span', { class: 'dim', style: 'font-size:11.5px' }, delivered.label) : null,
    delivered.commitSha ? null : pendingBadge(uiText('申请 SHA 缺失'))));
  // 验证环境 /version 实测（集成环境实测见部署工位 v2 panel，1685 口径，本卡不虚构）
  const venvReach = venv.reachable === true ? badge(uiText('实测可达'), 'green')
    : venv.reachable === false ? badge(uiText('不可达 · 待核实'), 'amber') : pendingBadge(uiText('环境可达性未提供'));
  v2Nodes.push(v2Line(v2Label(uiText('验证环境 /version 实测')),
    venv.commitSha ? copyChip(venv.commitSha) : h('span', { class: 'dim' }, uiText('未提供')),
    venvReach,
    venv.env ? h('span', { class: 'dim mono', style: 'font-size:11px' }, venv.env) : null,
    venv.detail ? h('span', { class: 'dim', style: 'font-size:11.5px;word-break:break-all' }, venv.detail) : null,
    venv.commitSha ? null : pendingBadge(uiText('验证环境实测 SHA 未提供'))));
  // 指定 run 实际构建 SHA：1683 构建为窗口匹配且无 run 级 SHA → 显式待核实；BE v2 提供 run 级字段即消费
  const v2Builds = Array.isArray(ev.builds && ev.builds.items) ? ev.builds.items : [];
  if (!v2Builds.length) {
    v2Nodes.push(v2Line(v2Label(uiText('指定 run 实际构建 SHA')), h('span', { class: 'dim' }, (ev.builds && ev.builds.degradedNote) || uiText('本轮时间窗内无构建证据')), pendingBadge(uiText('无构建证据，run 实测 SHA 不可判'))));
  } else {
    v2Builds.forEach(b => {
      const runSha = b.commitSha || b.actualCommitSha || null;   // 对齐面：BE v2 run 级实测 SHA
      v2Nodes.push(v2Line(v2Label(uiText('指定 run 实际构建 SHA')),
        h('span', { class: 'mono dim', style: 'font-size:11px;flex:none' }, '#' + (b.pipelineRunId != null ? b.pipelineRunId : '—')),
        runSha ? copyChip(runSha) : h('span', { class: 'dim' }, uiText('未提供')),
        runSha ? badge(uiText('run 实测'), 'green') : pendingBadge(uiText('构建证据为窗口匹配，无 run 级 commit SHA；不拿申请值或项目最新成功 run 冒充')),
        badge(uiText('窗口匹配'), 'cyan'),
        h('span', { class: 'dim mono', style: 'font-size:11px;flex:none' }, evTime(b.startTime) + ' → ' + (b.endTime ? evTime(b.endTime) : uiText('进行中')))));
    });
  }
  // QA 证据（功能验收）：结构化/文本推断/未结构化诚实标注
  const v2tc = ev.testConclusion || {};
  const V2_VERDICT = { pass: [uiText('QA 通过'), 'green'], fail: [uiText('QA 不通过'), 'red'], blocked: [uiText('QA 受阻'), 'amber'], 'needs-change': [uiText('QA 需修改'), 'amber'], unknown: [uiText('QA 未知'), 'gray'] };
  const v2vm = V2_VERDICT[v2tc.verdict] || null;
  v2Nodes.push(v2Line(v2Label(uiText('QA 证据')),
    v2vm ? badge(v2vm[0], v2vm[1]) : pendingBadge(uiText('测试结论缺失，功能验收待核实')),
    v2tc.testedCommitSha ? copyChip(v2tc.testedCommitSha) : null,
    v2tc.kind ? badge(v2tc.kind === 'structured' ? uiText('结构化') : v2tc.kind === 'text-inferred' ? uiText('文本推断（未结构化）') : uiText('未结构化'), v2tc.kind === 'structured' ? 'green' : 'gray') : null,
    v2tc.source ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("来源：{0}", v2tc.source)) : null));
  // 已有 digest 留存：当前 EvidenceDto 无 digest → 未提供·待核实；BE v2 提供即留存展示（对齐面）
  const v2Digests = (ev.artifactDigests || ev.digests || (vc.digest ? [vc.digest] : null) || []);
  const v2DigestList = Array.isArray(v2Digests) ? v2Digests.filter(d => d) : [];
  v2Nodes.push(v2Line(v2Label(uiText('已有 digest 留存')),
    v2DigestList.length ? v2DigestList.map(d => copyChip(typeof d === 'string' ? d : (d.digest || d.imageDigest || ''))) : h('span', { class: 'dim' }, uiText('未提供')),
    v2DigestList.length ? badge(uiText('已留存'), 'green') : pendingBadge(uiText('v2 要求留存已有 digest；当前证据聚合未提供 digest 字段，不以其他值冒充'))));
  // 包含性三维状态（服务端判定优先；FE 不计算包含/祖先）
  const v2BuildContains = v2Builds.some(b => b.containsRequirement === true) ? badge(uiText('构建含本单'), 'green')
    : v2Builds.some(b => b.containsRequirement === false) ? badge(uiText('构建不含本单'), 'red')
    : v2Builds.length ? pendingBadge(uiText('构建归属为窗口匹配（启发式），是否含本单待服务端实证判定'))
    : pendingBadge(uiText('无构建证据，构建含本单待核实'));
  const v2EnvAttr = vc.state === 'consistent' ? badge(uiText('环境归属一致'), 'green')
    : vc.state === 'inconsistent' ? badge(uiText('环境归属不一致'), 'red')
    : pendingBadge(uiText('环境归属判定所需版本信息不全'));
  const v2Gap = Array.isArray(ev.acceptanceGaps && ev.acceptanceGaps.entries) && ev.acceptanceGaps.entries.some(en => en.status === 'gap');
  const v2Func = v2tc.verdict === 'pass' ? badge(uiText('功能验收通过'), 'green')
    : (v2tc.verdict === 'fail' || v2tc.verdict === 'needs-change') ? badge(uiText('功能验收未通过'), 'red')
    : pendingBadge(uiText('功能验收结论缺失或未知'));
  v2Nodes.push(v2Line(v2Label(uiText('包含性判定')), v2BuildContains, v2EnvAttr, v2Func, v2Gap ? badge(uiText('验收缺口'), 'red') : null));
  // 主线前移说明：静态信息行，无复跑 CTA（v2 AC2：不因前移复跑已验证环境）
  v2Nodes.push(h('div', { class: 'dim', 'data-v2-no-rerun': '1', style: 'font-size:11.5px;line-height:1.7;margin-top:4px' },
    uiText('主线正常前移不要求复跑已验证环境；是否继续以实证包含与 QA 结论为准（服务端判定）。')));
  nodes.push(subHead(uiText('环境发布核验（v2 实测口径）')), ...v2Nodes);

  /* 3) 提交：基线（参照，不参与一致性/存在性）+ 权威合并提交 + 窗口 push 事件（诚实标注） */
  const cm = ev.commits || {};
  const commitNodes = [];
  if (cm.baseline) {
    commitNodes.push(h('div', { style: 'font-size:12px;color:var(--ink2)' }, uiText("轮基线（参照）· 采集于 {0}", evTime(cm.baseline.capturedAt))));
    (Array.isArray(cm.baseline.repos) ? cm.baseline.repos : []).forEach(r => commitNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:2px' },
      h('span', { class: 'mono', style: 'font-size:11.5px' }, (r.name || '—') + '@' + (r.branch || 'main')),
      h('span', { class: 'mono', style: 'font-size:11.5px', title: r.commitSha || '' }, evShortSha(r.commitSha)),
      badge(r.source === 'live' ? uiText('实时获取') : uiText('索引兜底，可能滞后'), r.source === 'live' ? 'green' : 'amber'))));
    if (cm.baseline.note) commitNodes.push(dimLine(cm.baseline.note));
  }
  (Array.isArray(cm.merged) ? cm.merged : []).forEach(m => commitNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:2px' },
    copyChip(m.commitSha), badge(uiText('权威 · MR 合并'), 'green'),
    m.title ? h('span', { style: 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px', title: m.title }, m.title) : null,
    m.webUrl ? extLink(m.webUrl, uiText('查看提交')) : null)));
  (Array.isArray(cm.pushEvents) ? cm.pushEvents : []).forEach(p => commitNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:2px' },
    h('span', { class: 'mono', style: 'font-size:11.5px;flex:none', title: p.commitSha || '' }, p.shortId || evShortSha(p.commitSha)),
    h('span', { style: 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px', title: p.title || '' }, p.title || '—'),
    h('span', { class: 'dim', style: 'font-size:11.5px;flex:none' }, (p.author || '—') + ' · ' + evTime(p.committedDate)),
    badge(uiText('窗口匹配'), 'cyan'),
    p.webUrl ? extLink(p.webUrl, uiText('提交')) : null)));
  if (!(cm.merged || []).length && !(cm.pushEvents || []).length) commitNodes.push(noteLine(cm.degradedNote || uiText('本轮时间窗内无提交证据')));
  nodes.push(subHead(uiText('提交')), ...commitNodes);

  /* 4) MR：状态徽标 + 分支 + mergedRevision + 近似合并时刻 + 外链详情；empty/unavailable/error → degradedNote */
  const mr = ev.mergeRequests || {};
  const mrNodes = [];
  const MR_STATE = { merged: [uiText('已合并'), 'green'], opened: [uiText('进行中'), 'cyan'], closed: [uiText('已关闭'), 'gray'] };
  (Array.isArray(mr.items) ? mr.items : []).forEach(m => {
    const st = MR_STATE[m.state] || [m.state || '—', 'gray'];
    mrNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:2px' },
      h('span', { class: 'mono', style: 'font-size:11.5px;flex:none' }, '#' + m.localId),
      badge(st[0], st[1]),
      h('span', { style: 'min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:220px', title: m.title || '' }, m.title || '—'),
      h('span', { class: 'dim mono', style: 'font-size:11px' }, (m.sourceBranch || '—') + ' → ' + (m.targetBranch || '—')),
      m.mergedRevision ? copyChip(m.mergedRevision) : null,
      m.mergeTimeApprox ? h('span', { class: 'dim', style: 'font-size:11.5px;flex:none' }, uiText("合并时刻（近似）：{0}", evTime(m.mergeTimeApprox))) : null,
      m.authorName ? h('span', { class: 'dim', style: 'font-size:11.5px;flex:none' }, m.authorName) : null,
      m.detailUrl ? extLink(m.detailUrl, uiText('查看 MR')) : null));
  });
  if (!mrNodes.length) mrNodes.push(noteLine(mr.degradedNote || uiText('本轮时间窗内未找到匹配 MR')));
  if (Number(mr.outOfWindowMergedCount) > 0) mrNodes.push(dimLine(uiText("窗外已合并 MR：{0} 个（仅计数，不归属本轮）", mr.outOfWindowMergedCount)));
  nodes.push(subHead(uiText('合并请求（MR）')), ...mrNodes);

  /* 5) 构建：状态徽标 + 起止 + 窗口匹配 + postMerge 近似标注；下钻 → 既有流水线页（项目级 cicd 路由） */
  const bd = ev.builds || {};
  const buildNodes = [];
  (Array.isArray(bd.items) ? bd.items : []).forEach(b => {
    const rs = RUN_STATUS[b.status] || { label: b.status || '—', tone: 'gray' };
    buildNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:2px' },
      h('span', { style: 'font-size:12px' }, b.pipelineName || '—'),
      h('span', { class: 'mono dim', style: 'font-size:11px;flex:none' }, '#' + b.pipelineRunId),
      badge(rs.label, rs.tone),
      h('span', { class: 'dim mono', style: 'font-size:11px;flex:none' }, evTime(b.startTime) + ' → ' + (b.endTime ? evTime(b.endTime) : uiText('进行中'))),
      badge(uiText('窗口匹配'), 'cyan'),
      b.postMerge ? badge(uiText('合并后构建（近似）'), 'purple') : null,
      req.projectId ? h('a', { href: '#/projects/' + req.projectId + '/cicd', style: 'color:var(--blue);font-size:12px;flex:none' }, uiText('构建详情')) : null));
  });
  if (!buildNodes.length) buildNodes.push(noteLine(bd.degradedNote || uiText('本轮时间窗内无构建事件')));
  nodes.push(subHead(uiText('构建')), ...buildNodes);

  /* 6) 测试结论：kind/verdict 徽标 + 原文 + markers + 被测 SHA；absent → degradedNote（不冒充结构化） */
  const tc = ev.testConclusion || {};
  const testNodes = [];
  const KIND_LABEL = { structured: uiText('结构化'), 'text-inferred': uiText('文本推断（未结构化）'), absent: uiText('未结构化') };
  const VERDICT_META = { pass: [uiText('通过'), 'green'], fail: [uiText('不通过'), 'red'], blocked: [uiText('受阻'), 'amber'], 'needs-change': [uiText('需修改'), 'amber'], unknown: [uiText('未知'), 'gray'] };
  const vm = VERDICT_META[tc.verdict] || null;
  testNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px' },
    badge(KIND_LABEL[tc.kind] || tc.kind || '—', tc.kind === 'structured' ? 'green' : 'gray'),
    vm ? badge(vm[0], vm[1]) : null,
    tc.source ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("来源：{0}", tc.source)) : null,
    tc.testedCommitSha ? copyChip(tc.testedCommitSha) : null));
  if (tc.text) testNodes.push(h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.7;max-height:120px;overflow:auto;margin-top:4px' }, tc.text));
  if (Array.isArray(tc.markers) && tc.markers.length) testNodes.push(h('div', { style: 'display:flex;gap:4px;flex-wrap:wrap;margin-top:4px' }, tc.markers.map(mk => badge(mk, 'blue'))));
  if (tc.degradedNote) testNodes.push(tc.kind === 'absent' ? noteLine(tc.degradedNote) : dimLine(tc.degradedNote));
  nodes.push(subHead(uiText('测试结论')), ...testNodes);

  /* 7) 验收缺口：启发式切分标注 + 条目覆盖三态 + required 未通过独立缺口 + 视觉摘要徽标；「仅供参考」 */
  const ag = ev.acceptanceGaps || {};
  const gapNodes = [];
  const PARSING_LABEL = { 'heuristic-lines': uiText('启发式切分'), 'single-block': uiText('整段（未切分）'), empty: uiText('空') };
  const COVER_META = { covered: [uiText('已覆盖'), 'green'], gap: [uiText('缺口'), 'red'], unknown: [uiText('未知'), 'gray'] };
  gapNodes.push(h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px' },
    badge(PARSING_LABEL[ag.parsing] || ag.parsing || '—', 'gray'),
    ag.visualSummary ? badge(uiText("视觉批次 #{0} · {1}", ag.visualSummary.latestBatchNo, (ag.visualSummary.summaryStatus || '—')), 'blue') : badge(uiText('无视觉验收场景'), 'gray'),
    h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText('覆盖为启发式匹配，仅供参考'))));
  (Array.isArray(ag.entries) ? ag.entries : []).forEach(en => {
    const cv = COVER_META[en.status] || [uiText('未知'), 'gray'];
    gapNodes.push(h('div', { style: 'display:flex;align-items:baseline;gap:6px;flex-wrap:wrap;font-size:12px;margin-top:3px' },
      h('span', { class: 'dim mono', style: 'font-size:11px;flex:none' }, en.index + '.'),
      h('span', { style: 'min-width:0;word-break:break-word' }, en.text || '—'),
      badge(cv[0], cv[1]),
      (Array.isArray(en.coveredBy) ? en.coveredBy : []).map(c => badge((c.kind === 'visual' ? uiText('视觉 · ') : uiText('测试 · ')) + (c.label || c.ref || ''), c.kind === 'visual' ? 'purple' : 'blue'))));
  });
  // required && judgment!=='pass' → FE 独立列缺口（设计 §4.4-7，不依赖后端 entries 覆盖判定）
  (Array.isArray(ag.requiredScenes) ? ag.requiredScenes : []).forEach(sc => {
    if (sc.required && sc.judgment !== 'pass') {
      gapNodes.push(h('div', { style: 'color:var(--red);font-size:12px;line-height:1.7;margin-top:3px' },
        uiText("视觉场景「{0}」未通过{1}", (sc.name || sc.sceneKey || '—'), (sc.judgment === 'needs_change' ? uiText('（需修改）') : sc.judgment ? '（' + sc.judgment + '）' : uiText('（未判定）')))));
    }
  });
  if (ag.degradedNote) gapNodes.push(dimLine(ag.degradedNote));
  // 视觉下钻：复用本页既有视觉验收面板（宿主恒在，仅面板有内容才给入口，点击滚动定位；不新建面板）
  const visualHost = document.getElementById('req-visual-card');
  if (visualHost && visualHost.children.length) {
    gapNodes.push(h('button', { class: 'btn sm', type: 'button', style: 'margin-top:4px', title: uiText('跳转到本需求视觉验收面板'), onclick: () => { const t = document.getElementById('req-visual-card'); if (t) t.scrollIntoView({ block: 'start', behavior: 'smooth' }); } }, uiText('查看视觉验收面板')));
  }
  nodes.push(subHead(uiText('验收缺口')), ...gapNodes);

  /* 8) 结果附件下钻（设计 §4.5）：图片→既有 image 代理+放大；comparison.json/文本→既有对比视图；其余→copyChip */
  const dr = full && full.deliverableRefs;
  const refNodes = [];
  if (dr && dr.channel === 'team' && Array.isArray(dr.resultFileRefs) && dr.resultFileRefs.length) {
    dr.resultFileRefs.forEach(ref => {
      const lower = String(ref).toLowerCase();
      if (/\.(png|jpe?g|webp)$/.test(lower)) {
        // 图片缩略图：loadComparisonImage 走既有 fetchComparisonImage 代理（objectURL 由 drawBody 重绘撤销）
        const img = h('img', {
          alt: uiText("结果附件 {0}", ref), tabindex: '0', role: 'button', 'aria-label': uiText("放大查看结果附件 {0}", ref),
          style: 'width:120px;max-height:80px;object-fit:contain;cursor:zoom-in;border:1px solid var(--line);border-radius:6px;background:var(--bg2)',
          onclick: () => openComparisonLightbox({ image: img.src, caption: ref }, uiText('结果附件')),
          onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openComparisonLightbox({ image: img.src, caption: ref }, uiText('结果附件')); } },
          onerror: () => comparisonImageFail(img),
        });
        loadComparisonImage(img, '/api/requirements/' + encodeURIComponent(req.id) + '/task-comparison/image?ref=' + encodeURIComponent(ref) + (round.taskId ? '&taskId=' + encodeURIComponent(round.taskId) : ''));
        refNodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px' },
          img, h('span', { class: 'mono dim', style: 'font-size:11px;word-break:break-all;min-width:0' }, ref)));
      } else if (/comparison\.json$/.test(lower) || /\.(txt|md)$/.test(lower)) {
        refNodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:4px' },
          copyChip(ref),
          h('button', { class: 'btn sm', type: 'button', onclick: () => openEvidenceComparison(req, round) }, uiText('查看改前/改后对比'))));
      } else {
        refNodes.push(h('div', { style: 'margin-top:4px' }, copyChip(ref)));
      }
    });
    refNodes.push(dimLine(uiText('复制引用后可经任务文件接口读取附件内容')));
  } else if (dr && dr.channel !== 'team') {
    refNodes.push(dimLine(uiText('单兵轮：无团队结果附件（resultFileRefs），测试结论取自单兵结果文本')));
  } else {
    refNodes.push(dimLine(uiText('交付物引用尚未收敛')));
  }
  nodes.push(subHead(uiText('结果附件下钻')), ...refNodes);

  /* 9) 降级标签脚注 + 生成时刻/归属窗口（只读聚合，不改变需求状态） */
  if (Array.isArray(ev.degraded) && ev.degraded.length) {
    nodes.push(h('div', { style: 'display:flex;gap:4px;flex-wrap:wrap;margin-top:10px;padding-top:6px;border-top:1px dashed var(--line)' },
      ev.degraded.map(d => badge(d, 'gray'))));
  }
  nodes.push(h('div', { class: 'dim', style: 'font-size:11px;margin-top:6px;line-height:1.7' },
    uiText("证据生成于 {0}{1} · 只读聚合，不改变需求状态", evTime(ev.generatedAt), (ev.window ? uiText(" · 归属窗口 {0} → {1}", evTime(ev.window.from), (ev.window.toIsNow ? uiText('现在') : evTime(ev.window.to))) : ''))));
  return nodes;
}

/* ==================== REQ-2026-1770（E01）：轮级团队配置快照只读段 ==================== */

/** 「配置快照」段内容：加载态 / 错误态（403 无重试 / 404·400 重选轮次 / 5xx 可重试）/ 空集 / 快照卡列表。
    数据仅来自快照端点缓存（reqRoundConfigSnapCache），失败/空集绝不回退当前配置（AC6）；
    每条快照独立成卡（尝试 × 来源，两类来源并存可辨），versionMix===true 显「混合」（AC5），缺失字段显「未知」。 */
function reqConfigSnapshotNodes(req, round, ctx) {
  const dimLine = text => h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7' }, text);
  const snaps = ctx.configSnaps;
  if (!snaps) {
    if (ctx.configSnapsError) {
      const st = ctx.configSnapsError.status || 0;
      let text, retryable = true;
      if (st === 403) { text = uiText('无权限查看该需求配置快照（请联系管理员开通项目权限）'); retryable = false; }
      else if (st === 404) { text = uiText('该轮次不存在（请重新选择轮次）'); retryable = false; }
      else if (st === 400) { text = uiText('轮次参数无效（请重新选择轮次）'); retryable = false; }
      else if (st >= 500) { text = uiText('配置快照加载失败，请重试'); }
      else { text = ctx.configSnapsError.message || uiText('配置快照加载失败'); }
      return [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;padding:4px 0' }, text,
        retryable ? h('button', {
          class: 'btn sm', type: 'button', style: 'margin-left:8px',
          disabled: ctx.configSnapsLoading ? '' : null,
          title: ctx.configSnapsLoading ? uiText('正在加载') : uiText('重新加载本轮配置快照'),
          onclick: () => ctx.configSnapsRetry(),
        }, uiText('重试')) : null)];
    }
    return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, spinner(), uiText(' 配置快照加载中…'))];
  }
  if (!snaps.length) return [dimLine(uiText('（本轮暂无配置快照记录：历史执行未留存快照，不回退当前配置）'))];
  return [
    h('div', { style: 'display:flex;flex-direction:column;gap:8px' },
      ...snaps.map(s => configSnapshotCard(s, {}))),
    dimLine(uiText('快照为执行开始时点的留存记录（只读），不随当前配置变化；缺失字段显示「未知」。')),
  ];
}

/* ==================== REQ-2026-1604：「相对上一轮」对比视图（实现契约 §2.4，复用 1047 对比组件） ==================== */

/** 上一轮摘要定位：req.rounds 中 roundNo 小于本轮的最大轮（轮次连续递增，防御取最近前轮）；无 → null */
function reqPrevRoundSummary(req, round) {
  let prev = null;
  for (const r of (req.rounds || [])) {
    if (Number(r.roundNo) < Number(round.roundNo) && (!prev || Number(r.roundNo) > Number(prev.roundNo))) prev = r;
  }
  return prev;
}

/** 结果摘要文本栏（复用 comparisonSide 文本栏样式：.log sm + max-height 滚动完整阅读，不截断语义）；
    null/空 → 「暂无结果摘要」（§2.8 冻结口径） */
function prevSummarySide(label, text) {
  return h('div', { style: 'flex:1;min-width:0' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, label),
    (text == null || text === '')
      ? h('div', { class: 'dim', style: 'font-size:12.5px;padding:16px 0' }, uiText('暂无结果摘要'))
      : h('div', { class: 'log sm', style: 'height:auto;max-height:320px;overflow:auto;white-space:pre-wrap' }, String(text)));
}

/** 「相对上一轮」段内容（AC4）：本轮修改要求 / 实际功能变化摘要（两轮 resultSummary 对照）/
    前后截图对比（复用 comparisonBlock：team 终态轮一次性 task-comparison?taskId=，solo 直出 refs.comparison）/
    MR/提交引用（refs 透传键含则展示）+ 快照基线代码版本锚点 / 验收结果与遗留事项；
    首轮整段「首轮，无上一轮」（冻结文案）。对比请求失败段内琥珀错误 + 重试，不影响其余四段 */
function reqRoundPrevNodes(req, round, full) {
  const prev = reqPrevRoundSummary(req, round);
  if (!prev || Number(round.roundNo) <= 1) return [h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('首轮，无上一轮'))];
  const snap = full.inputSnapshot || {};
  const dr = full.deliverableRefs;
  const isCm = snap.origin === 'continue-modify' || round.origin === 'continue-modify';
  const dimLine = text => h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7' }, text);
  const label = text => h('div', { class: 'dim', style: 'font-size:12px;margin:6px 0 2px' }, text);
  const nodes = [];

  /* ① 本轮修改要求：cm = opinionHtml 富文本（req-desc html 口径，缺失纯文本降级）；legacy = supplement */
  nodes.push(label(uiText('本轮修改要求')));
  if (isCm) {
    nodes.push(snap.opinionHtml
      ? h('div', { class: 'req-desc', html: snap.opinionHtml })
      : h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7' }, snap.supplement || uiText('（无补充要求）')));
  } else {
    nodes.push(h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7' }, snap.supplement || uiText('（无补充要求）')));
  }

  /* ② 实际功能变化摘要：本轮与上一轮 resultSummary 两栏文本对照（摘要 DTO 已含，无需拉上一轮全量） */
  nodes.push(label(uiText('实际功能变化摘要（结果摘要对照）')));
  nodes.push(h('div', { style: 'display:flex;gap:12px' },
    prevSummarySide(uiText("上一轮（第 {0} 轮）", prev.roundNo), prev.resultSummary),
    prevSummarySide(uiText("本轮（第 {0} 轮）", round.roundNo), full.resultSummary != null ? full.resultSummary : round.resultSummary)));

  /* ③ 前后截图/功能对比：复用 1047 comparisonBlock（零改动）——
     team 终态轮经 task-comparison?taskId= 一次性拉取（processing 轮不请求，1047 纪律）；solo 直出 refs.comparison */
  nodes.push(label(uiText('改前/改后对比（本轮任务）')));
  const cmpHost = h('div', null);
  nodes.push(cmpHost);
  if (round.channel === 'team') {
    const terminal = round.status !== 'pending' && round.status !== 'running';
    if (!terminal) {
      cmpHost.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('本轮执行中，终态后展示改前/改后对比')));
    } else if (!round.taskId) {
      cmpHost.append(comparisonPlaceholder());
    } else {
      fillRoundComparison(req, round, cmpHost);
    }
  } else {
    cmpHost.append(dr && dr.comparison ? comparisonBlock(dr.comparison) : comparisonPlaceholder());
  }

  /* ④ MR/提交引用（refs 宽松透传可选键，含则展示、无则「暂无」）+ 快照基线代码版本锚点 */
  nodes.push(label(uiText('MR/提交引用')));
  const mrRefs = dr && Array.isArray(dr.mrRefs) ? dr.mrRefs : [];
  const commitSha = dr && dr.commitSha;
  if (mrRefs.length || commitSha) {
    mrRefs.forEach(m => {
      if (!m || typeof m !== 'object') return;
      nodes.push(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;line-height:1.9' },
        m.url ? h('a', { href: m.url, target: '_blank', rel: 'noopener', style: 'color:var(--blue)' }, m.title || m.url) : null,
        m.commitSha ? copyChip(m.commitSha) : null));
    });
    if (commitSha) nodes.push(h('div', { style: 'font-size:12.5px;line-height:1.9' }, copyChip(commitSha)));
  } else {
    nodes.push(dimLine(uiText('暂无 MR/提交引用')));
  }
  const baseline = snap.baseline;
  if (baseline && Array.isArray(baseline.repos) && baseline.repos.length) {
    nodes.push(label(uiText('当前代码版本引用（输入快照基线）')));
    baseline.repos.forEach(b => nodes.push(dimLine((b.name || '—') + '：' + (b.branch || 'main') + ' @ ' + (b.commitSha || '—')
      + '（' + (b.source === 'live' ? uiText('实时获取') : uiText('索引兜底，可能滞后')) + '）')));
  } else {
    nodes.push(dimLine(uiText('暂无代码版本引用')));
  }

  /* ⑤ 验收结果与遗留事项：本轮 resultSummary 全文（滚动）+ cm 轮补充验收；无结构化验收字段，不造数 */
  nodes.push(label(uiText('验收结果与遗留事项')));
  const summaryText = full.resultSummary != null ? full.resultSummary : round.resultSummary;
  nodes.push(summaryText
    ? h('div', { class: 'log sm', style: 'height:auto;max-height:320px;overflow:auto;white-space:pre-wrap' }, String(summaryText))
    : dimLine(uiText('暂无验收结果记录')));
  if (isCm && snap.acceptanceSupplement) {
    nodes.push(label(uiText('本轮补充验收标准')));
    nodes.push(snap.acceptanceSupplementHtml
      ? h('div', { class: 'req-desc', html: snap.acceptanceSupplementHtml })
      : h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7' }, snap.acceptanceSupplement));
  }
  return nodes;
}

/** 团队历史轮对比一次性填充（fillTeamComparison 同款范式，additive taskId 参数）：
    仅终态轮调用；写入前检查 host.isConnected + 选中轮未变（快速切换不串轮）；
    重绘前 revokeComparisonImages 防 objectURL 泄漏；失败段内琥珀错误 + 重试（不影响其余段） */
async function fillRoundComparison(req, round, host) {
  if (!host) return;
  revokeComparisonImages(host);
  host.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 对比加载中…')));
  try {
    const r = await API.getRequirementTaskComparison(req.id, round.taskId);
    if (!host.isConnected || reqRoundSelected.get(req.id) !== round.roundNo) return;
    revokeComparisonImages(host);
    host.replaceChildren(r.comparison ? comparisonBlock(r.comparison) : comparisonPlaceholder());
  } catch (e) {
    if (!host.isConnected || reqRoundSelected.get(req.id) !== round.roundNo) return;
    revokeComparisonImages(host);
    host.replaceChildren(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
      uiText("对比获取失败：{0} ", e.message),
      h('button', { class: 'btn sm', type: 'button', onclick: () => fillRoundComparison(req, round, host) }, uiText('重试'))));
  }
}

/** 轮次时间线区块（1569 设计 §2.9.3 → 1603 设计 §2.8.3 → REQ-2026-1604 契约 §2.2/§2.3/§2.6）：
    有轮次行（或 legacy multi）的需求在「Agent 执行记录」panel 内当前执行宿主之后追加。
    范式升级（D7）：顶部横向胶囊切换器（role=tablist，默认选中最新轮，≥10 轮滚动/翻页可读，键盘可达）+
    仅渲染选中轮一个详情块（两行头部 + 可折叠展开体），其余轮不渲染详情 DOM（AC2）。
    数据流（D5/AC10）：详情 rounds 富化摘要 → 首屏立即画切换器 + 选中轮头部（零等待）→
    异步 GET rounds/:roundNo 拉选中轮全量（缓存命中跳过；单飞 + isConnected/选中态过期丢弃，快速切换不串轮）→
    填展开体四段 + 相对上一轮段。不再一次性拉全量 GET rounds（local.roundsFull 退役）。
    展开/收起记忆沿用 reqRoundOpenState（key 不变；选中轮默认展开，用户显式收起不重开）；
    选中态模块级记忆 reqRoundSelected（终态整页重绘不重置）；详情缓存 reqRoundDetailCache 终态重绘清空。
    活跃轮实时进度仍由既有 teamTaskHost/taskList 轮询承载——本区块零新增定时器。 */
function reqRoundsSection(req, local, teamTask, ctx) {
  // REQ-2026-1680（设计契约 §7.2/§9 M4）：本 epoch 上下文——兜底写入前叠加 epoch+路径复核；
  // 初始 tt 非阻塞化后，活跃轮兜底共享初始 ttP（零额外请求）
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  const detailPath = ctx ? ctx.detailPath : currentPath();
  const liveSignal = ctx ? ctx.signal : (reqDetailAbort ? reqDetailAbort.signal : undefined);
  const initialTtP = ctx ? ctx.ttP : null;
  const liveFresh = () => reqDetailFresh(epoch, detailPath);
  const host = h('div', { id: 'req-rounds', style: 'margin-top:12px' });
  const summary = Array.isArray(req.rounds) ? req.rounds : [];
  // REQ-2026-1760（设计 §6.4）：整页重绘清空该需求对照缓存（reqRoundDetailCache 同款范式，重绘后按需重拉）；
  // 选中轮对/展开态/「仅看变化」模块级记忆保留不重置
  for (const k of Array.from(reqRoundCompareCache.keys())) {
    if (k.indexOf(req.id + ':') === 0) reqRoundCompareCache.delete(k);
  }
  const maxNo = summary.reduce((m, r) => Math.max(m, Number(r.roundNo) || 0), 0);
  // 默认选中 = 最新轮（max roundNo）；记忆的选中轮不存在 → 回落最新轮（防御）
  let selectedNo = reqRoundSelected.has(req.id) ? reqRoundSelected.get(req.id) : maxNo;
  if (!summary.some(r => Number(r.roundNo) === Number(selectedNo))) selectedNo = maxNo;
  reqRoundSelected.set(req.id, selectedNo);

  const detailLoading = new Set();  // 每轮单飞旗标（防重复请求）
  const detailErrors = new Map();   // roundNo → 错误消息（展开体错误态 + 重试）
  const evidenceLoading = new Set();  // REQ-2026-1683：每轮证据单飞旗标（防重复请求）
  const evidenceErrors = new Map();   // REQ-2026-1683：roundNo → { message, status }（证据卡错误态 + 重试）
  const configSnapLoading = new Set();  // REQ-2026-1770（E01）：每轮配置快照单飞旗标（防重复请求）
  const configSnapErrors = new Map();   // REQ-2026-1770（E01）：roundNo → { message, status }（快照段错误态 + 重试）
  const detailHost = h('div', { id: 'req-round-detail', role: 'tabpanel' });
  let tablist = null, prevBtn = null, nextBtn = null;

  const selectedRound = () => summary.find(r => Number(r.roundNo) === Number(reqRoundSelected.get(req.id))) || null;

  /* ---------- REQ-2026-1604 R1：选中历史 team 轮子任务数/参与人实时兜底（契约 §2.6/§2.8/§1.6） ---------- */
  const liveLoading = new Set();  // 每轮兜底单飞旗标（防重复请求；不进入 2.5s 轮询、零新增定时器）

  /** 从 TeamTaskProgressDto 派生参与人（契约 §1.1 冻结口径的 DTO 侧映射）：
      subTasks[].assigneeName（=assignedTo.displayName）去重；DTO 无 userId → agentId 恒 null（仅名条目按名去重）；
      空名跳过，不造数。子任务数直接取 DTO subTaskCount/completedSubTaskCount。 */
  function deriveLiveFromTeamTask(tt) {
    if (!tt || typeof tt !== 'object') return null;
    const subs = Array.isArray(tt.subTasks) ? tt.subTasks : [];
    const seen = new Set(); const participants = [];
    for (const s of subs) {
      const name = String((s && s.assigneeName) || '').trim();
      if (!name || seen.has(name)) continue;
      seen.add(name); participants.push({ name, agentId: null });
    }
    return {
      subTaskCount: typeof tt.subTaskCount === 'number' ? tt.subTaskCount : subs.length,
      completedSubTaskCount: typeof tt.completedSubTaskCount === 'number' ? tt.completedSubTaskCount : null,
      participants: participants.length ? participants : null,
    };
  }

  /** 一次性实时兜底：仅 team 轮 + 摘要 subTaskCount=null + taskId 非空触发。
      round.taskId===req.teamTaskId 时直接复用既有初始 tt（零额外请求）；否则一次性 GET team-task?taskId=。
      命中/失败均写缓存（失败 {failed:true} 保持「暂无」不报错）；写入前 isConnected + 选中态过期丢弃；
      解析后回调 cb() 原地更新该轮头部子任务行与参与人展示（不整块重绘、不重拉详情/对比）。 */
  function ensureLiveFallback(round, cb) {
    if (round.channel !== 'team' || round.subTaskCount != null || !round.taskId) return;
    const cacheKey = req.id + ':' + round.roundNo;
    if (reqRoundLiveFallback.has(cacheKey)) { cb(); return; }  // 已解析（含失败标记）：直接渲染缓存态
    if (liveLoading.has(round.roundNo)) return;
    // 复用既有初始 tt：选中轮即当前团队任务时零额外请求
    if (round.taskId === req.teamTaskId && teamTask) {
      const d = deriveLiveFromTeamTask(teamTask);
      reqRoundLiveFallback.set(cacheKey, d || { failed: true });
      cb(); return;
    }
    // REQ-2026-1680（设计契约 §9 M4）：初始 tt 非阻塞化后首绘 teamTask=null——活跃轮兜底共享初始 ttP
    //（或其结果），tt 尚在途 → await 同一 Promise 而非另发请求（修复非阻塞化引入的潜在重复请求）
    if (round.taskId === req.teamTaskId && initialTtP) {
      liveLoading.add(round.roundNo);
      initialTtP.then(r => {
        if (!liveFresh() || !host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(round.roundNo)) return;
        const tt = r && !r.__ttError ? (r.teamTask || null) : null;
        const d = deriveLiveFromTeamTask(tt);
        reqRoundLiveFallback.set(cacheKey, d || { failed: true });
        cb();
      }).catch(() => {
        if (!liveFresh() || !host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(round.roundNo)) return;
        reqRoundLiveFallback.set(cacheKey, { failed: true });
        cb();
      }).finally(() => { liveLoading.delete(round.roundNo); });
      return;
    }
    liveLoading.add(round.roundNo);
    API.getRequirementTeamTask(req.id, round.taskId, { signal: liveSignal }).then(r => {
      if (!liveFresh() || !host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(round.roundNo)) return;
      const d = deriveLiveFromTeamTask(r && r.teamTask);
      reqRoundLiveFallback.set(cacheKey, d || { failed: true });
      cb();
    }).catch(e => {
      if (e && e.aborted) return; // REQ-2026-1680：主动取消静默丢弃（不写失败缓存）
      if (!liveFresh() || !host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(round.roundNo)) return;
      reqRoundLiveFallback.set(cacheKey, { failed: true });  // 失败保持「暂无」，不报错不阻塞
      cb();
    }).finally(() => { liveLoading.delete(round.roundNo); });
  }

  /** 头部子任务行有效值：摘要持久化优先（roundSubTaskText 既有口径）；历史 team 轮 null → 实时兜底缓存
      （命中标注来源为实时）；皆无 → 「暂无」。返回 { text, live, title? }，live=true 时调用方追加「（实时）」小字。 */
  function effectiveSubTask(round) {
    if (round.channel === 'team' && round.subTaskCount == null) {
      const d = reqRoundLiveFallback.get(req.id + ':' + round.roundNo);
      if (d && !d.failed && d.subTaskCount != null) {
        return { text: (d.completedSubTaskCount != null ? d.completedSubTaskCount : '—') + '/' + d.subTaskCount, live: true,
          title: uiText('数据来源：实时接口兜底（历史轮未持久化子任务数，非收敛快照）') };
      }
    }
    return { text: roundSubTaskText(round), live: false };
  }

  /** 头部参与人有效值（team 轮）：摘要 refs.participants 优先；历史轮 null → 实时兜底缓存参与人（标注实时）。 */
  function effectiveParticipants(round) {
    if (round.channel !== 'team') return null;
    if (Array.isArray(round.participants) && round.participants.length) return { list: round.participants, live: false };
    const d = reqRoundLiveFallback.get(req.id + ':' + round.roundNo);
    if (d && !d.failed && Array.isArray(d.participants) && d.participants.length) return { list: d.participants, live: true };
    return null;
  }

  /** 按传入 span 引用填充子任务行/参与人有效值（纯渲染，无 DOM 查询）——
      初绘期（块尚未 append 到 detailHost）用本实例捕获的 span 调用；异步兜底命中后经 refreshLiveHeader 重查当前 span 调用。
      replaceChildren 为原生 DOM 方法，不跳过 null（区别于 h()）——仅传入有效节点，避免渲染 "null" 文本。 */
  function paintLiveSpans(subSpan, ppSpan, round) {
    const eff = effectiveSubTask(round);
    const subKids = [uiText("子任务：{0}", eff.text)];
    if (eff.live) subKids.push(h('span', { style: 'color:var(--ink2);font-size:11px', title: eff.title || uiText('数据来源：实时接口兜底') }, uiText('（实时）')));
    subSpan.replaceChildren(...subKids);
    if (eff.title) subSpan.setAttribute('title', eff.title); else subSpan.removeAttribute('title');
    const pp = effectiveParticipants(round);
    if (pp) {
      ppSpan.style.display = '';
      const ppKids = [uiText("参与：{0}", pp.list.map(p => p.name).join(HDLocale.listSeparator))];
      if (pp.live) ppKids.push(h('span', { style: 'color:var(--ink2);font-size:11px', title: uiText('数据来源：实时接口兜底（历史轮未持久化参与人）') }, uiText('（实时）')));
      ppSpan.replaceChildren(...ppKids);
    } else {
      ppSpan.style.display = 'none';
      ppSpan.replaceChildren();
    }
  }

  /** BUG-1604-01 修复：异步兜底命中后头部原地刷新——按轮号在「当前连接的详情宿主」内重查 span，
      而非刷新发起兜底请求时 roundBlock 实例捕获的 head/span 引用。
      根因：loadDetail 预绘制与 await 后无条件 drawDetail() 会在兜底响应返回前重建详情宿主（替换 head），
      旧实例 head 已脱离文档，若以 head.isConnected 守卫则原地刷新被跳过（首次选中命中后保持「暂无」）。
      改为每次刷新都 querySelector 当前宿主内 [data-round-sub]/[data-round-participants]（仅一个选中轮详情块），
      以当前选中轮为准重读有效值——天然消除初始加载竞态下相邻轮刷新错配；选中态过期/宿主脱离则跳过。
      零新增定时器；失败仍显「暂无」（effectiveSubTask 兜底缓存 failed → roundSubTaskText「暂无」）。 */
  function refreshLiveHeader(round) {
    if (!host.isConnected) return;
    if (Number(reqRoundSelected.get(req.id)) !== Number(round.roundNo)) return;
    const subSpan = detailHost.querySelector('[data-round-sub]');
    const ppSpan = detailHost.querySelector('[data-round-participants]');
    if (!subSpan || !ppSpan) return;
    paintLiveSpans(subSpan, ppSpan, round);
  }

  /* ---------- 切换器胶囊样式（选中态描边/底色用既有 CSS 变量，深浅主题自适应） ---------- */
  function capsuleStyle(selected) {
    return 'display:inline-flex;align-items:center;gap:6px;flex:none;padding:4px 12px;border-radius:999px;cursor:pointer;'
      + 'border:1px solid ' + (selected ? 'var(--blue)' : 'var(--line)') + ';'
      + 'background:' + (selected ? 'var(--subtle-2)' : 'transparent') + ';'
      + 'color:' + (selected ? 'var(--ink)' : 'var(--ink2)') + ';font-size:12.5px;scroll-snap-align:start';
  }
  function updateCapsules() {
    if (!tablist) return;
    tablist.querySelectorAll('[role="tab"]').forEach(c => {
      const sel = Number(c.dataset.roundNo) === Number(reqRoundSelected.get(req.id));
      c.setAttribute('aria-selected', String(sel));
      c.setAttribute('tabindex', sel ? '0' : '-1');
      c.style.cssText = capsuleStyle(sel);
    });
  }
  /** 翻页按钮可见性/可用性：可滚动时两端显示 «/»；滚动到边禁用对应按钮（不改变选中） */
  function updatePager() {
    if (!tablist || !host.isConnected) return;
    const scrollable = tablist.scrollWidth > tablist.clientWidth + 1;
    prevBtn.style.display = scrollable ? '' : 'none';
    nextBtn.style.display = scrollable ? '' : 'none';
    if (scrollable) {
      prevBtn.disabled = tablist.scrollLeft <= 0;
      nextBtn.disabled = tablist.scrollLeft >= tablist.scrollWidth - tablist.clientWidth - 1;
    }
  }
  // 窗口尺寸变化时重算翻页可见性；宿主脱离文档（离开详情/整页重绘）即自摘监听，不泄漏
  const onResize = () => {
    if (!host.isConnected) { window.removeEventListener('resize', onResize); return; }
    updatePager();
  };
  window.addEventListener('resize', onResize);

  /** 选中轮切换：更新胶囊选中态（切换器 DOM 常驻保焦点）+ 仅重建详情宿主 + 选中胶囊滚入可视区 */
  function selectRound(no, focusTab) {
    const changed = Number(reqRoundSelected.get(req.id)) !== Number(no);
    reqRoundSelected.set(req.id, no);
    updateCapsules();
    if (changed) drawDetail();
    // REQ-2026-1708（设计 §4.3 A2）：切轮联动「交付产物」面板（展开重拉新轮/收起仅失效徽标缓存）；typeof 守卫纯插入
    if (changed && typeof reqDeliverablesOnRoundChange === 'function') reqDeliverablesOnRoundChange(req.id, no);
    // REQ-2026-1760（设计 §6.3）：切轮联动「两轮对照」默认轮对（1708 同款 typeof 守卫纯插入；用户显式选定的轮对不被覆盖）
    if (changed && typeof reqRoundCompareOnRoundChange === 'function') reqRoundCompareOnRoundChange(req.id, no);
    const cap = tablist && tablist.querySelector('[data-round-no="' + no + '"]');
    if (cap) {
      cap.scrollIntoView({ inline: 'nearest', block: 'nearest' });
      if (focusTab) cap.focus();
    }
  }

  /* ---------- REQ-2026-1770（E01）：胶囊「混合」标记（AC5） ----------
     该轮快照缓存存在 versionMix===true → 胶囊尾部追加琥珀「混合」小徽标；
     单版本/无快照/未加载 → 不出现。整页重绘清缓存后标记随数据新鲜度消失，切轮命中缓存即恢复。 */
  function capsuleMixMark(roundNo) {
    const snaps = reqRoundConfigSnapCache.get(req.id + ':' + roundNo);
    return Array.isArray(snaps) && snaps.some(s => s && s.versionMix === true);
  }
  function mixMiniBadge() {
    const b = badge(uiText('混合'), 'amber');
    b.setAttribute('data-cfg-mix', 'true');
    b.style.fontSize = '10px';
    b.style.padding = '0 5px';
    b.title = uiText('本轮配置快照存在多版本混合（version_mix=true）');
    return b;
  }
  /** 快照加载命中后就地刷新对应胶囊标记（不整块重绘、不重拉详情） */
  function refreshCapsuleMix(roundNo) {
    if (!tablist) return;
    const cap = tablist.querySelector('[data-round-no="' + roundNo + '"]');
    if (!cap) return;
    const existing = cap.querySelector('[data-cfg-mix]');
    if (capsuleMixMark(roundNo) && !existing) cap.append(mixMiniBadge());
    else if (!capsuleMixMark(roundNo) && existing) existing.remove();
  }

  function drawSwitcher() {
    tablist = h('div', {
      role: 'tablist', 'aria-label': uiText('轮次切换'),
      style: 'display:flex;gap:6px;overflow-x:auto;white-space:nowrap;scroll-snap-type:x proximity;flex:1;min-width:0;padding:2px;scrollbar-width:thin',
      onkeydown: e => {
        const caps = Array.from(tablist.querySelectorAll('[role="tab"]'));
        const idx = caps.findIndex(c => Number(c.dataset.roundNo) === Number(reqRoundSelected.get(req.id)));
        let target = null;
        if (e.key === 'ArrowRight') target = caps[Math.min(idx + 1, caps.length - 1)];
        else if (e.key === 'ArrowLeft') target = caps[Math.max(idx - 1, 0)];
        else if (e.key === 'Home') target = caps[0];
        else if (e.key === 'End') target = caps[caps.length - 1];
        else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          if (caps[idx]) selectRound(Number(caps[idx].dataset.roundNo), true);
          return;
        }
        if (target) { e.preventDefault(); selectRound(Number(target.dataset.roundNo), true); }
      },
    });
    tablist.addEventListener('scroll', updatePager);
    summary.forEach(round => {
      const st = ROUND_STATUS_META[round.status] || { label: round.status, tone: 'gray' };
      const sel = Number(round.roundNo) === Number(reqRoundSelected.get(req.id));
      const cap = h('div', {
        role: 'tab', 'aria-selected': String(sel), 'aria-controls': 'req-round-detail',
        'data-round-no': round.roundNo, tabindex: sel ? '0' : '-1',
        title: uiText("第 {0} 轮 · {1}", round.roundNo, st.label),
        style: capsuleStyle(sel),
        onclick: () => selectRound(round.roundNo, false),
      }, dot(st.tone), uiText("第 {0} 轮", round.roundNo));
      // REQ-2026-1770（E01）：缓存命中该轮存在多版本混合 → 胶囊「混合」标记（单版本不出现）
      if (capsuleMixMark(round.roundNo)) cap.append(mixMiniBadge());
      tablist.append(cap);
    });
    // ≥10 轮可读：两端翻页按钮（scrollBy ±240px，不改变选中）；不可滚动时隐藏
    prevBtn = h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': uiText('上一批'), title: uiText('上一批轮次'),
      style: 'flex:none;display:none', onclick: () => tablist.scrollBy({ left: -240, behavior: 'smooth' }) }, '«');
    nextBtn = h('button', { class: 'btn sm ghost', type: 'button', 'aria-label': uiText('下一批'), title: uiText('下一批轮次'),
      style: 'flex:none;display:none', onclick: () => tablist.scrollBy({ left: 240, behavior: 'smooth' }) }, '»');
    host.append(h('div', { style: 'display:flex;align-items:center;gap:6px;margin-top:8px' }, prevBtn, tablist, nextBtn));
  }

  /** 选中轮详情块：两行头部（行 1 既有键保留；行 2 摘要/耗时/Token/子任务，全部来自富化摘要，首屏即现）+
      可折叠展开体（role=button/tabindex=0/aria-expanded/Enter+Space 范式逐字保留） */
  function roundBlock(round) {
    const key = req.id + ':round:' + round.roundNo;
    const fullRound = reqRoundDetailCache.get(req.id + ':' + round.roundNo) || null;
    const st = ROUND_STATUS_META[round.status] || { label: round.status, tone: 'gray' };
    // 选中轮默认展开；reqRoundOpenState 显式记忆语义保留（用户显式收起不重开、终态重绘不重置）
    const isOpen = () => reqRoundOpenState.has(key) ? reqRoundOpenState.get(key) : true;
    const bodyHost = h('div', { style: 'padding:0 10px 8px' });
    let chev = icon(isOpen() ? 'hd-chevron-up' : 'hd-chevron', 16);
    function drawBody() {
      revokeComparisonImages(bodyHost);
      revokeBodyImages(bodyHost); // REQ-2026-1724（D8）：重绘前撤销正文参考图 objectURL 防泄漏
      bodyHost.replaceChildren();
      bodyHost.style.display = isOpen() ? '' : 'none';
      if (isOpen()) bodyHost.append(...reqRoundExpandedBody(req, round, fullRound, {
        loading: detailLoading.has(round.roundNo),
        error: detailErrors.get(round.roundNo) || null,
        retry: () => { detailErrors.delete(round.roundNo); loadDetail(round.roundNo); },
        // REQ-2026-1683（设计 §4.2）：证据卡状态随选中轮隔离传入（缓存/单飞/错误/重试）
        evidence: reqRoundEvidenceCache.get(req.id + ':' + round.roundNo) || null,
        evidenceLoading: evidenceLoading.has(round.roundNo),
        evidenceError: evidenceErrors.get(round.roundNo) || null,
        evidenceRetry: () => { evidenceErrors.delete(round.roundNo); loadEvidence(round.roundNo); },
        // REQ-2026-1770（E01）：配置快照状态随选中轮隔离传入（缓存/单飞/错误/重试，证据卡同款范式）
        configSnaps: reqRoundConfigSnapCache.get(req.id + ':' + round.roundNo) || null,
        configSnapsLoading: configSnapLoading.has(round.roundNo),
        configSnapsError: configSnapErrors.get(round.roundNo) || null,
        configSnapsRetry: () => { configSnapErrors.delete(round.roundNo); loadConfigSnapshots(round.roundNo); },
      }));
      // REQ-2026-1724（D8）：展开后水合本轮正文/想法参考图（逻辑路径→Bearer blob）；legacy data: 内联不受影响
      if (isOpen()) hydrateBodyImages(bodyHost);
    }
    function toggle() {
      reqRoundOpenState.set(key, !isOpen());
      head.setAttribute('aria-expanded', String(isOpen()));
      const fresh = icon(isOpen() ? 'hd-chevron-up' : 'hd-chevron', 16);
      chev.replaceWith(fresh); chev = fresh;
      drawBody();
    }
    // R1：子任务行/参与人展示 span 常驻引用（兜底命中后原地更新，见 refreshLiveHeader）
    // R1/BUG-1604-01：子任务行/参与人 span 带 data 标记，供 section 级 refreshLiveHeader 按轮号在当前宿主内重查
    // （兜底响应返回前详情宿主可能已被 loadDetail 重绘替换，故不依赖本实例捕获的 span/head 引用）
    const subTaskSpan = h('span', { style: 'flex:none', 'data-round-sub': String(round.roundNo) });
    const participantsSpan = h('span', { style: 'flex:none;display:none', 'data-round-participants': String(round.roundNo) });
    // 头元素常驻（展开/收起仅重建展开宿主，键盘焦点不丢失——reqCapsuleBlock 同款范式）
    const head = h('div', {
      role: 'button', tabindex: '0', 'aria-expanded': String(isOpen()),
      title: uiText("展开/收起第 {0} 轮", round.roundNo),
      style: 'display:flex;flex-direction:column;gap:4px;padding:8px 10px;cursor:pointer',
      onclick: toggle,
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
    },
      // 行 1：既有键保留（折叠箭头/轮号/状态/范围/通道执行人/起止区间/重试次数）
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        chev,
        h('span', { style: 'font-weight:600;font-size:13px' }, uiText("第 {0} 轮", round.roundNo)),
        badge(st.label, st.tone),
        h('span', { class: 'dim', style: 'font-size:12px' }, (ROUND_SCOPE_META[round.scope] || {}).label || round.scope || '—'),
        h('span', { class: 'dim', style: 'font-size:12px' }, roundChannelText(round, req)),
        h('span', { class: 'dim mono', style: 'font-size:11.5px' }, roundTimeRange(round)),
        Number(round.attempt) > 1 ? h('span', { class: 'dim', style: 'font-size:11.5px' }, uiText("重试 ×{0}", (round.attempt - 1))) : null),
      // 行 2（REQ-2026-1604 AC1）：修改内容摘要/执行耗时/Token/子任务——富化摘要首屏即渲染，不等单轮详情。
      // R1：子任务行与参与人展示用「摘要持久化优先 + 历史轮实时兜底」有效值；兜底命中后原地更新这两个 span。
      h('div', { style: 'display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;font-size:12px;color:var(--ink2)' },
        h('span', { style: 'min-width:0' }, uiText("摘要：{0}", roundHeaderText(round))),
        h('span', { style: 'flex:none' }, uiText("耗时：{0}", roundDurationText(round))),
        h('span', { style: 'display:inline-flex;align-items:baseline;gap:4px;flex:none' }, 'Token：', roundTokenNode(round)),
        subTaskSpan,
        participantsSpan));
    // 选中历史 team 轮（摘要 subTaskCount=null）一次性实时兜底：复用分支同步写缓存、网络分支异步；
    // 命中/失败回调经 section 级 refreshLiveHeader 按轮号重查当前宿主 span 原地刷新（修复 BUG-1604-01：
    // 兜底响应返回前详情宿主被 loadDetail 重绘替换 head 后，仍刷新当前连接的该轮头部，不依赖本实例 head 引用）。
    ensureLiveFallback(round, () => refreshLiveHeader(round));
    // 初绘：块尚未 append 到 detailHost（querySelector 查不到），用本实例捕获的 span 引用直接填充；
    // 复用/缓存命中已同步写缓存，此处即读到实时真值；网络兜底未返回时显「暂无」，返回后由回调重查当前 span 刷新。
    paintLiveSpans(subTaskSpan, participantsSpan, round);
    drawBody();
    return h('div', { style: 'border:1px solid var(--line);border-radius:8px;margin-top:8px;background:var(--bg1)' }, head, bodyHost);
  }

  /** 仅重建选中轮详情宿主（切换器常驻、焦点不丢失）；随后按需拉取该轮全量（缓存命中跳过） */
  function drawDetail() {
    revokeComparisonImages(detailHost);
    detailHost.replaceChildren();
    const round = selectedRound();
    if (!round) return;
    detailHost.setAttribute('aria-label', uiText("第 {0} 轮详情", round.roundNo));
    detailHost.append(roundBlock(round));
    loadDetail(round.roundNo);
    loadEvidence(round.roundNo);   // REQ-2026-1683：证据与详情并行按需拉取（各自单飞，互不阻塞）
    loadConfigSnapshots(round.roundNo);   // REQ-2026-1770（E01）：配置快照并行按需拉取（team 轮单飞，互不阻塞）
  }

  /** 单轮全量按需拉取：单飞 + 过期丢弃（host.isConnected && 选中轮未变才写缓存/重绘）；
      404 轮次不存在 → 回落最新轮 + toast（契约 §1.9）；失败 → 展开体错误态 + 重试 */
  async function loadDetail(roundNo) {
    const cacheKey = req.id + ':' + roundNo;
    if (reqRoundDetailCache.has(cacheKey) || detailLoading.has(roundNo)) return;
    detailLoading.add(roundNo);
    detailErrors.delete(roundNo);
    if (Number(reqRoundSelected.get(req.id)) === Number(roundNo)) drawDetail();
    try {
      const r = await API.getRequirementRound(req.id, roundNo);
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      reqRoundDetailCache.set(cacheKey, r.round);
    } catch (e) {
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      detailErrors.set(roundNo, e.message);
      if (e.status === 404) {
        toast(uiText("第 {0} 轮不存在，已回到最新轮", roundNo), 'amber');
        reqRoundSelected.set(req.id, maxNo);
      }
    } finally {
      detailLoading.delete(roundNo);
    }
    if (host.isConnected) { drawDetail(); updatePager(); }
  }

  /** REQ-2026-1683（设计 §4.2/§4.3）：单轮交付证据按需拉取——单飞 + 过期丢弃（守卫与 loadDetail 同款：
      host.isConnected && 选中轮未变才写缓存/重绘）；失败 → 证据卡内错误态 + 重试（403 无重试）；
      零新增定时器，进行中轮仅切轮/手动重试更新，不轮询 */
  async function loadEvidence(roundNo) {
    const cacheKey = req.id + ':' + roundNo;
    // 错误态也挡重入：失败后 drawDetail 会再次调用本函数，无此守卫将循环重拉；重试入口先清错误再调用
    if (reqRoundEvidenceCache.has(cacheKey) || evidenceLoading.has(roundNo) || evidenceErrors.has(roundNo)) return;
    evidenceLoading.add(roundNo);
    evidenceErrors.delete(roundNo);
    if (Number(reqRoundSelected.get(req.id)) === Number(roundNo)) drawDetail();
    try {
      const r = await API.getRequirementRoundEvidence(req.id, roundNo);
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      reqRoundEvidenceCache.set(cacheKey, r.evidence);
    } catch (e) {
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      evidenceErrors.set(roundNo, { message: e.message, status: e.status || 0 });
    } finally {
      evidenceLoading.delete(roundNo);
    }
    if (host.isConnected) drawDetail();
  }

  /** REQ-2026-1770（E01）：轮级团队配置快照按需拉取——单飞 + 过期丢弃（守卫与 loadEvidence 同款：
      host.isConnected && 选中轮未变才写缓存/重绘）；仅 team 轮触发（solo 零请求）；
      失败 → 段内错误态 + 重试（403 无重试）；空集正常入缓存（诚实「暂无记录」）；
      读路径只查快照端点，失败/空集绝不回退当前配置（AC6）；零新增定时器，不轮询。
      命中后就地刷新胶囊「混合」标记（refreshCapsuleMix，不整块重绘）。 */
  async function loadConfigSnapshots(roundNo) {
    const round = summary.find(r => Number(r.roundNo) === Number(roundNo));
    if (!round || round.channel !== 'team') return;
    const cacheKey = req.id + ':' + roundNo;
    // 错误态也挡重入（loadEvidence 同款）：失败后 drawDetail 会再次调用本函数，无此守卫将循环重拉；重试入口先清错误再调用
    if (reqRoundConfigSnapCache.has(cacheKey) || configSnapLoading.has(roundNo) || configSnapErrors.has(roundNo)) return;
    configSnapLoading.add(roundNo);
    configSnapErrors.delete(roundNo);
    if (Number(reqRoundSelected.get(req.id)) === Number(roundNo)) drawDetail();
    try {
      const r = await API.getRequirementRoundConfigSnapshots(req.id, roundNo, { signal: liveSignal });
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      reqRoundConfigSnapCache.set(cacheKey, Array.isArray(r.snapshots) ? r.snapshots : []);
      refreshCapsuleMix(roundNo);
    } catch (e) {
      if (e && e.aborted) return; // 主动取消静默丢弃（不写失败缓存、不触发重绘重拉）
      if (!host.isConnected || Number(reqRoundSelected.get(req.id)) !== Number(roundNo)) return;
      configSnapErrors.set(roundNo, { message: e.message, status: e.status || 0 });
    } finally {
      configSnapLoading.delete(roundNo);
    }
    if (host.isConnected) drawDetail();
  }

  function draw() {
    revokeComparisonImages(host);
    host.replaceChildren();
    host.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      h('span', { style: 'font-weight:600;font-size:13px' }, uiText('轮次时间线')),
      summary.length ? h('span', { class: 'dim', style: 'font-size:12px' }, uiText("共 {0} 轮 · 历史只增不覆盖 · 默认选中最新轮", summary.length)) : null));
    if (!summary.length) {
      // single 无轮次行 / legacy multi 存量：显式暂无（不渲染切换器，AC11）
      host.append(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:6px' }, uiText('（暂无轮次记录：下发执行后创建首轮）')));
      return;
    }
    drawSwitcher();
    host.append(detailHost);
    drawDetail();
    // REQ-2026-1760（设计 §6.2/§9）：「两轮对照」区块 additive 挂载于 detailHost 之后——
    // 单挂载行可独立关闭（回退路径）；与「相对上一轮」段/交付成果面板零耦合，零 POST/PUT
    host.append(reqRoundCompareSection(req, summary, { signal: liveSignal, liveFresh }));
    // 首帧布局测量（一次性 rAF，非定时器）：宿主插入 DOM 后计算翻页按钮可见性
    requestAnimationFrame(updatePager);
  }

  draw();   // 首屏：摘要头部 + 切换器立即渲染，不阻塞；单轮详情异步按需
  return host;
}

/* ==================== REQ-2026-1604：累计研发投入统计区块（实现契约 §2.5，AC5/AC6/AC7） ==================== */

/** 执行历史 outcome 中文（明细表 Token 单元格悬浮各 attempt 消耗用） */
const ROUND_ATTEMPT_OUTCOME_TEXT = { running: uiText('执行中'), success: uiText('成功'), failed: uiText('失败'), cancelled: uiText('已取消') };

/** 累计统计区块：胶囊行之后（REQ-2026-1707：胶囊行置顶为左列首模块）、「Agent 执行记录」panel 之前，
    仅有轮次行时渲染（调用方门禁，AC11）。
    数据流（REQ-2026-1680 §9 M1）：首屏优先消费详情 ?include=roundStats 嵌入（零独立请求）；
    嵌入 null/失败回落一次性 GET round-stats（不阻塞首屏）；初始 spinner；
    失败琥珀错误 + 重试（重拉本端点，不影响其余面板）；终态整页重绘自然重拉。零新增定时器。
    展示口径（§2.8 冻结）：缺失「—/暂无」，部分缺失「统计不完整」，绝不以 0 冒充未知；
    明细表与累计同源（round-stats.rounds[]），合计行必然一致（AC5）；失败/取消轮状态徽标标注（AC6）。 */
function reqRoundStatsPanel(req, embedded, ctx) {
  // REQ-2026-1680（设计契约 §9 M1/§7.2）：embedded = 详情 ?include=roundStats 嵌入数据（可空）；
  // 命中 → 首绘即渲染零独立请求；null/缺失 → 回落独立 GET（既有重试通道保留）；await 后叠加 epoch+路径复核
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  const detailPath = ctx ? ctx.detailPath : currentPath();
  const statsSignal = ctx ? ctx.signal : (reqDetailAbort ? reqDetailAbort.signal : undefined);
  const statsFresh = () => reqDetailFresh(epoch, detailPath);
  const host = h('div', { id: 'req-round-stats' });
  const panelEl = panel({ title: [icon('chart', 16), uiText('累计研发投入统计')], sub: uiText('只读聚合 · 与各轮明细同源'), body: [host] });
  let data = null, error = null, loading = false;

  /** 不完整注记（按旗标拼装，文案冻结 §1.5）；全部完整 → null */
  function incompleteNote(d) {
    const missing = [];
    if (!d.durationComplete) missing.push(uiText('耗时'));
    if (!d.tokensComplete) missing.push('Token');
    if (!d.subTasksComplete) missing.push(uiText('子任务数'));
    if (!d.participantsComplete) missing.push(uiText('参与人'));
    if (!missing.length) return null;
    return uiText("统计不完整：部分轮次{0}缺失，累计值为已知部分之和，缺失不记 0", missing.join(HDLocale.listSeparator));
  }
  const incompleteTag = title => h('span', { style: 'color:var(--amber);font-size:11px;margin-left:5px', title: title || uiText('统计不完整：缺失值为已知部分之和，缺失不记 0') }, uiText('统计不完整'));

  function draw() {
    host.replaceChildren();
    if (loading) {
      host.append(h('div', { class: 'dim', style: 'font-size:13px' }, spinner(), uiText(' 累计统计加载中…')));
      return;
    }
    if (error) {
      host.append(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
        uiText("累计统计加载失败：{0} ", error),
        h('button', { class: 'btn sm', type: 'button', onclick: () => load() }, uiText('重试'))));
      return;
    }
    if (!data) return;
    // 零值结构（无轮次行）→ 不渲染统计区块（AC11；调用方已按 rounds 存在性门禁，此处防御）
    if (!data.roundCount) { panelEl.remove(); return; }
    const sc = data.statusCounts || {};
    const activeCount = (Number(sc.running) || 0) + (Number(sc.pending) || 0);
    const note = incompleteNote(data);

    host.append(kvGrid([
      [uiText('累计轮次'), h('span', null, h('span', { class: 'mono' }, String(data.roundCount)),
        h('span', { class: 'dim', style: 'font-size:12px' },
          uiText("（成功 {0} · 失败 {1} · 已取消 {2} · 执行中/待派发 {3}）", (Number(sc.completed) || 0), (Number(sc.failed) || 0), (Number(sc.cancelled) || 0), activeCount)))],
      [uiText('累计派发尝试'), h('span', { title: uiText('重试 attempt 不重复计轮次；失败尝试计入派发尝试') },
        h('span', { class: 'mono' }, String(data.attemptTotal != null ? data.attemptTotal : '—')), uiText(' 次'))],
      [uiText('累计研发执行耗时'), h('span', { title: uiText('执行耗时≠自然周期，用户两次修改间的等待间隔不计入') },
        h('span', { class: 'mono' }, data.totalDurationMs != null ? fmtDurationMs(data.totalDurationMs) : '—'),
        !data.durationComplete ? incompleteTag(uiText('统计不完整：部分轮次耗时缺失，累计值为已知部分之和，缺失不记 0')) : null)],
      [uiText('累计 Token'), h('span', null,
        data.totalTokens != null ? h('span', { class: 'mono' }, String(data.totalTokens)) : h('span', { class: 'dim' }, uiText('—（暂无用量数据）')),
        !data.tokensComplete ? incompleteTag(uiText('统计不完整：部分轮次Token缺失，累计值为已知部分之和，缺失不记 0')) : null)],
      [uiText('累计子任务数'), h('span', null,
        data.totalSubTasks != null ? h('span', { class: 'mono' }, String(data.totalSubTasks)) : h('span', { class: 'dim' }, uiText('暂无')),
        !data.subTasksComplete ? incompleteTag(uiText('统计不完整：部分轮次子任务数缺失，累计值为已知部分之和，缺失不记 0')) : null)],
      [uiText('参与团队'), (data.teams || []).length
        ? h('span', { style: 'display:inline-flex;gap:6px;flex-wrap:wrap' }, data.teams.map(t => badge(t, 'cyan')))
        : h('span', { class: 'dim' }, uiText('暂无'))],
      [uiText('参与 Agent'), h('span', null,
        (data.agents || []).length
          ? h('span', { style: 'display:inline-flex;gap:6px;flex-wrap:wrap' }, data.agents.map(a => badge(a.name || a.agentId || '—', 'purple')))
          : h('span', { class: 'dim' }, uiText('暂无')),
        !data.participantsComplete ? h('span', { class: 'dim', style: 'font-size:11.5px;margin-left:5px' }, uiText('部分历史轮次缺少参与人记录')) : null)],
    ]));

    // 口径小字（冻结）：执行耗时≠自然周期
    host.append(h('div', { class: 'dim', style: 'font-size:11.5px;line-height:1.7;margin-top:6px' },
      uiText('执行耗时≠自然周期，用户两次修改间的等待间隔不计入；重试 attempt 不重复计轮次，失败/返工轮次的实际消耗计入累计。')));
    if (note) host.append(h('div', { style: 'color:var(--amber);font-size:12px;line-height:1.7;margin-top:4px' }, note));
    if (Number(data.unattributedExecCount) > 0) {
      host.append(h('div', { style: 'color:var(--amber);font-size:12px;line-height:1.7;margin-top:4px' },
        uiText("存在轮次机制之前的历史执行 {0} 次，未计入轮次统计", data.unattributedExecCount)));
    }

    // 各轮投入明细表（details 收起不占首屏；原生 table 复用既有 .tbl 样式与 CSS 变量；横向滚动容器适配窄屏）
    const rows = (data.rounds || []).slice();
    const totalRow = { __total: true };
    const tbl = table({
      cols: [
        { label: uiText('轮次') }, { label: uiText('通道') }, { label: uiText('状态') }, { label: uiText('尝试次数') },
        { label: uiText('开始') }, { label: uiText('结束') }, { label: uiText('耗时') }, { label: 'Token' }, { label: uiText('子任务') },
      ],
      rows: rows.concat([totalRow]),
      empty: uiText('暂无轮次明细'),
      render: r => {
        if (r.__total) {
          return [
            h('span', { style: 'font-weight:600' }, uiText('合计')), '—', '—',
            h('span', { class: 'mono' }, String(data.attemptTotal != null ? data.attemptTotal : '—')),
            '—', '—',
            h('span', { class: 'mono' }, data.totalDurationMs != null ? fmtDurationMs(data.totalDurationMs) : '—'),
            h('span', { class: 'mono' }, data.totalTokens != null ? String(data.totalTokens) : '—'),
            h('span', { class: 'mono' }, data.totalSubTasks != null ? String(data.totalSubTasks) : uiText('暂无')),
          ];
        }
        const st = ROUND_STATUS_META[r.status] || { label: r.status, tone: 'gray' };
        const attemptsTitle = (r.attempts || []).map(a =>
          uiText("尝试 {0}（{1}）：{2}", a.attempt, (ROUND_ATTEMPT_OUTCOME_TEXT[a.outcome] || a.outcome || '—'), (a.tokenTotal != null ? a.tokenTotal : '—'))).join('\n');
        return [
          uiText("第 {0} 轮", r.roundNo),
          r.channel === 'team' ? uiText('团队') : uiText('单兵'),
          badge(st.label, st.tone),
          h('span', { class: 'mono' }, String(r.attempt != null ? r.attempt : '—')),
          h('span', { class: 'mono', style: 'font-size:11.5px' }, r.startedAt ? fmtEvtTime(r.startedAt) : '—'),
          h('span', { class: 'mono', style: 'font-size:11.5px' }, r.finishedAt ? fmtEvtTime(r.finishedAt) : '—'),
          h('span', { class: 'mono' }, r.durationMs != null ? fmtDurationMs(r.durationMs) : '—'),
          h('span', { class: 'mono', title: attemptsTitle || null }, r.tokenTotal != null ? String(r.tokenTotal) : '—'),
          r.channel === 'team'
            ? (r.subTaskCount != null ? (r.completedSubTaskCount != null ? r.completedSubTaskCount : '—') + '/' + r.subTaskCount : uiText('暂无'))
            : '0',
        ];
      },
    });
    host.append(h('details', { style: 'margin-top:10px' },
      h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12.5px' }, uiText('各轮投入明细')),
      // 表格最小宽度 + 外层横向滚动：窄屏整表滚动而非列内竖排换行（契约 §2.9 窄屏走查）
      h('div', { style: 'overflow-x:auto;margin-top:8px' }, h('div', { style: 'min-width:760px' }, tbl)),
      h('div', { class: 'dim', style: 'font-size:11.5px;line-height:1.7;margin-top:6px' },
        uiText('失败轮消耗已计入；缺失不记 0。Token 单元格悬浮可见各 attempt 消耗（失败 attempt 标注状态）。'))));

    // 服务端冻结口径注记（原样展示）
    if (Array.isArray(data.notes) && data.notes.length) {
      host.append(h('div', { class: 'dim', style: 'font-size:11.5px;line-height:1.8;margin-top:8px' },
        data.notes.map(n => h('div', null, '· ' + n))));
    }
  }

  async function load() {
    if (loading) return;
    loading = true; error = null;
    draw();
    try {
      const r = await API.getRequirementRoundStats(req.id, { signal: statsSignal });
      if (!statsFresh() || !host.isConnected) return; // 已离开详情页/切换需求/整页重绘：丢弃过期响应
      data = r;
    } catch (e) {
      if (e && e.aborted) return; // REQ-2026-1680：主动取消静默丢弃（不渲染错误态）
      if (!statsFresh() || !host.isConnected) return;
      error = e.message;
    } finally {
      loading = false;
    }
    if (statsFresh() && host.isConnected) draw();
  }

  // REQ-2026-1680（设计契约 §9 M1）：嵌入命中 → 零独立请求首绘即渲染（展示口径与独立端点同构）；
  // 嵌入 null/失败 → 回落独立拉取（首屏 spinner 占位，不阻塞其余面板；零新增定时器，终态整页重绘自然重拉）
  if (embedded && typeof embedded === 'object') {
    data = embedded;
    draw();
  } else {
    draw();
    load();
  }
  return panelEl;
}


/* ==================== REQ-2026-1760：任意两轮范围变更对照（设计契约 §6，AC1-AC5/AC8-AC12） ====================
   只读对照区块：基准轮/目标轮双下拉（默认目标=当前选中轮、基准=前一轮，可跨轮任选）→
   仅在选定两轮后 GET rounds/compare（单飞防重 + reqDetailFresh/宿主连接/轮对未变复核，过期响应静默丢弃）→
   五分区双栏逐条渲染 kind 标记（≤768px CSS 回落单栏堆叠）；未变段默认折叠可展开、「仅看变化」开关
   同一次详情会话内保持；展开态/过滤/轮对记忆均为模块级 Map（reqRoundOpenState 同款范式，既有 key 语义零破坏）。
   脱敏以后端为最终权威：FE 只消费已掩码 DTO，复制逐字透传 maskedSummaryText，绝不反掩码。
   零新增定时器/轮询；零 POST/PUT（不触发续轮/继续修改）；与「相对上一轮」段/交付成果面板零耦合。 */

// 对照结果按需缓存（reqRoundDetailCache 同款范式）：key = req.id + ':' + base + ':' + target → RoundCompareDto。
// 整页重绘（reqRoundsSection 入口）随详情缓存清空；轮对切换命中缓存直接渲染，零二次请求。
const reqRoundCompareCache = new Map();

// 未变段展开态记忆（reqRoundOpenState 同款模块级 Map 范式，不破坏其既有 key 语义）：
// key = req.id + ':cmp:' + partitionKey → 显式 boolean；未记录 → 默认收起（未变段默认折叠，AC4）。
// 终态整页重绘不重置；浏览器整页刷新恢复默认。
const reqRoundCompareOpenState = new Map();

// 「仅看变化」开关记忆：key = req.id → boolean；同一次详情会话内保持（终态重绘不重置，整页刷新恢复默认关）。
const reqRoundCompareFilter = new Map();

// 选定轮对记忆：key = req.id → { base, target, custom }。custom=true = 用户经下拉显式选定，
// 切轮联动不再覆盖；未记录/记忆轮对失效 → 重算默认（目标=当前选中轮，基准=前一轮，设计 §6.3）。
const reqRoundCompareSel = new Map();

// 活跃对照区块控制器登记：key = req.id → { onRoundChange }。整页重绘新实例覆盖旧实例；
// 旧实例回调前复核 host.isConnected，过期实例自然跳过（详情页宿主实例引用同款范式）。
const reqRoundCompareCtl = new Map();

// 五分区固定顺序（后端 ComparePartitionKey 镜像；渲染顺序以 DTO 为准，本表仅防御排序兜底）
const REQ_CMP_PARTITION_ORDER = ['supplement', 'enhancedBody', 'acceptance', 'scope', 'authorization'];

// kind 五值中文徽标（与 DTO kind 一一对应，AC3）；分区级扩展值 unknown 单独渲染「未知（历史缺失）」
const REQ_CMP_KIND_META = {
  added:     { label: uiText('新增'),     tone: 'green' },
  removed:   { label: uiText('删除'),     tone: 'red' },
  modified:  { label: uiText('修改'),     tone: 'amber' },
  unchanged: { label: uiText('未变'),     tone: 'gray' },
  reordered: { label: uiText('顺序变化'), tone: 'blue' },
};

// semantics 三值中文标签（AC5：本轮追加 / 累计快照 / 未知）
const REQ_CMP_SEMANTICS_LABEL = { increment: uiText('本轮追加'), cumulative: uiText('累计快照'), unknown: uiText('未知') };

// 文本分区空值文案（'' present 与键缺失严格区分，设计 §3.4.6；缺失渲染「未知（历史缺失）」不走本表）
const REQ_CMP_EMPTY_TEXT = { supplement: uiText('（无补充要求）'), enhancedBody: uiText('（无AI增强正文）'), acceptance: uiText('（无验收标准）') };

// 降级原因中文（null=未降级；阈值与分块规则由后端冻结，FE 只消费标记）
const REQ_CMP_DEGRADED_LABEL = {
  'line-limit': uiText('超行级对照上限，按块降级对照'),
  'item-limit': uiText('超条目级对照上限，按块降级对照'),
  'response-budget': uiText('超响应预算，未变段已省略'),
};

/** 默认对照轮对（设计 §6.3）：目标=当前选中轮（不存在回落最新轮）；基准=max{roundNo<target}，
    无前者时回落 min{roundNo>target}；单轮 → base=null（入口禁用态由调用方渲染） */
function reqCompareDefaultPair(summary, targetNo) {
  const nos = (summary || []).map(r => Number(r.roundNo)).filter(n => Number.isFinite(n)).sort((a, b) => a - b);
  if (!nos.length) return { base: null, target: null };
  const target = nos.includes(Number(targetNo)) ? Number(targetNo) : nos[nos.length - 1];
  let base = null;
  for (const n of nos) { if (n < target) base = n; }
  if (base == null) { for (const n of nos) { if (n > target) { base = n; break; } } }
  return { base, target };
}

/** 切轮联动入口（selectRound 经 typeof 守卫调用，1708 同款范式）：
    仅未显式定制轮对（custom=false）时跟随选中轮重算默认轮对；用户自选轮对不被覆盖 */
function reqRoundCompareOnRoundChange(reqId, roundNo) {
  const ctl = reqRoundCompareCtl.get(reqId);
  if (ctl && typeof ctl.onRoundChange === 'function') ctl.onRoundChange(roundNo);
}

/** 条目位置/分组注记（行号/条目序 0-based → 展示 +1；value 分区按维权重命名） */
function reqCompareEntryPosText(p, entry) {
  if (p.mode === 'value') {
    if (entry.key === 'write') return uiText('写入权限');
    if (entry.key === 'deploy') return uiText('部署权限');
    return '';
  }
  const b = entry.base && entry.base.position != null ? entry.base.position : null;
  const t = entry.target && entry.target.position != null ? entry.target.position : null;
  if (p.mode === 'items') {
    const group = String(entry.source || '').indexOf('acceptanceSupplement') >= 0 ? uiText('增量组') : uiText('基线组');
    if (entry.kind === 'reordered' && b != null && t != null) return uiText("{0} 第 {1} 条 → 第 {2} 条", group, (b + 1), (t + 1));
    if (b != null && t != null) return uiText("{0} 第 {1} 条", group, (t + 1));
    if (b != null) return uiText("{0} 基准第 {1} 条", group, (b + 1));
    if (t != null) return uiText("{0} 目标第 {1} 条", group, (t + 1));
    return group;
  }
  if (entry.kind === 'unchanged') return '';
  if (b != null && t != null) return uiText("行 {0} → {1}", (b + 1), (t + 1));
  if (b != null) return uiText("基准行 {0}", (b + 1));
  if (t != null) return uiText("目标行 {0}", (t + 1));
  return '';
}

/** 单侧值单元格（设计 §3.1 CompareSideValue）：
    缺失 → 灰显「未知（历史缺失）」，绝不显示对方轮值（AC6 禁止倒填的渲染侧纪律）；
    '' present → 分区空值文案；value 分区 → 中文标签（scope 用 ROUND_SCOPE_META 镜像，授权 已授予/未授予）；
    截断长文本 → 分块懒渲染（首块 + 「展开剩余 N 块」按钮逐块 append，数据已在 DTO，零二次请求零定时器） */
function reqCompareSideCell(p, side) {
  const cell = h('div', { class: 'req-cmp-cell' });
  if (!side || !side.present) {
    cell.append(h('div', { class: 'dim req-cmp-unknown' }, uiText('未知（历史缺失）')));
    return cell;
  }
  if (p.mode === 'value') {
    let text;
    if (p.key === 'scope') {
      // 执行范围中文标签：前端 ROUND_SCOPE_META 镜像优先（与后端 ROUND_SCOPE_LABEL/DTO label 逐字一致，AC7）
      text = (ROUND_SCOPE_META[side.value] || {}).label || side.label || String(side.value == null ? '—' : side.value);
    } else {
      text = side.label || (side.value ? uiText('已授予') : uiText('未授予'));
    }
    cell.append(h('div', { style: 'font-size:12.5px;font-weight:600' }, text));
    return cell;
  }
  const text = side.value == null ? '' : String(side.value);
  if (text === '') {
    cell.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, REQ_CMP_EMPTY_TEXT[p.key] || uiText('（空）')));
    return cell;
  }
  if (side.truncated && Array.isArray(side.chunks) && side.chunks.length) {
    const box = h('div', null);
    box.append(h('div', { class: 'req-cmp-pre' }, side.chunks[0]));
    let shown = 1;
    const more = h('button', { class: 'btn sm ghost', type: 'button', style: 'margin-top:4px' });
    const paintMore = () => {
      const rest = side.chunks.length - shown;
      if (rest <= 0) { more.remove(); return; }
      more.textContent = uiText("展开剩余 {0} 块", rest);
    };
    more.addEventListener('click', () => {
      if (shown >= side.chunks.length) return;
      box.insertBefore(h('div', { class: 'req-cmp-pre' }, side.chunks[shown]), more);
      shown += 1;
      paintMore();
    });
    paintMore();
    box.append(more);
    box.append(h('div', { class: 'dim', style: 'font-size:11px;margin-top:2px' },
      uiText("原文 {0} 字符 · 已截断，完整快照见轮次详情", (side.fullLength != null ? side.fullLength : '—'))));
    cell.append(box);
    return cell;
  }
  cell.append(h('div', { class: 'req-cmp-pre' }, text));
  return cell;
}

/** 差异条目节点：kind 徽标行 + 注记 + 双栏两侧值；collapsed 汇总条目 → 原生 details 折叠（默认收起可展开） */
function reqCompareEntryNode(req, dto, p, entry) {
  const cells = [reqCompareSideCell(p, entry.base), reqCompareSideCell(p, entry.target)];
  if (entry.collapsed) {
    return h('div', { class: 'req-cmp-entry' },
      h('details', { class: 'req-cmp-collapsed' },
        h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' },
          uiText("… {0} 行未变（展开查看）", (entry.lineCount != null ? entry.lineCount : 0))),
        h('div', { class: 'req-cmp-grid', style: 'margin-top:4px' }, ...cells)));
  }
  const km = REQ_CMP_KIND_META[entry.kind] || { label: entry.kind || '—', tone: 'gray' };
  const headKids = [badge(km.label, km.tone)];
  // 缺失侧限定（设计 §3.4.5）：added/removed 但任一侧缺失 → 徽标旁「未知（历史缺失）」，不呈现为确认新增/删除
  if (entry.semantics === 'unknown' && (entry.kind === 'added' || entry.kind === 'removed')) {
    headKids.push(h('span', { class: 'dim', style: 'font-size:11px' }, uiText('未知（历史缺失）')));
  }
  headKids.push(h('span', { class: 'dim', style: 'font-size:11px' }, REQ_CMP_SEMANTICS_LABEL[entry.semantics] || entry.semantics || uiText('未知')));
  const posText = reqCompareEntryPosText(p, entry);
  if (posText) headKids.push(h('span', { class: 'dim mono', style: 'font-size:11px' }, posText));
  return h('div', { class: 'req-cmp-entry' },
    h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' }, ...headKids),
    entry.note ? h('div', { class: 'dim', style: 'font-size:11.5px;margin-top:2px' }, entry.note) : null,
    h('div', { class: 'req-cmp-grid', style: 'margin-top:4px' }, ...cells));
}

/** 分区节点：标题行（标签+聚合 kind+语义标签+五类计数）+ 来源行（字段路径+语义+缺失标注）+
    未变段折叠开关（reqRoundCompareOpenState 记忆）+ 条目双栏列表；两侧全缺 → 整区「未知（历史缺失）」 */
function reqComparePartitionNode(req, dto, p) {
  const openKey = req.id + ':cmp:' + p.key;
  const filterOnly = reqRoundCompareFilter.get(req.id) === true;
  const isOpen = () => reqRoundCompareOpenState.has(openKey) ? reqRoundCompareOpenState.get(openKey) : false;
  const counts = p.counts || {};
  const cnt = k => Number(counts[k]) || 0;
  const unknownAll = p.kind === 'unknown';
  const km = REQ_CMP_KIND_META[p.kind] || { label: uiText('未知'), tone: 'gray' };

  // 分区语义标签：源声明语义聚合（acceptance 双组 → 「累计快照 + 本轮追加」）；两侧全缺 → 未知
  const semSet = [];
  (p.sources || []).forEach(s => { if (s && s.semantics && !semSet.includes(s.semantics)) semSet.push(s.semantics); });
  const semLabel = unknownAll ? uiText('未知') : semSet.map(s => REQ_CMP_SEMANTICS_LABEL[s] || s).join(' + ');

  const wrap = h('div', { class: 'req-cmp-partition', style: 'border-top:1px dashed var(--line);padding:8px 0' });
  wrap.append(h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
    h('span', { style: 'font-weight:600;font-size:12.5px' }, p.label || p.key),
    unknownAll ? badge(uiText('未知（历史缺失）'), 'gray') : badge(km.label, km.tone),
    badge(semLabel, 'gray'),
    unknownAll ? null : h('span', { class: 'dim', style: 'font-size:11.5px' },
      uiText("新增 {0} · 删除 {1} · 修改 {2} · 顺序变化 {3} · 未变 {4}", cnt('added'), cnt('removed'), cnt('modified'), cnt('reordered'), cnt('unchanged')))));

  // 来源行：字段路径（mono）+ 组别（acceptance 基线组/增量组）+ 语义 + 缺失侧标注（AC5/AC6）
  const srcKids = [];
  (p.sources || []).forEach(s => {
    if (!s) return;
    const roleText = p.key === 'acceptance' ? (s.role === 'baseline' ? uiText('基线组 · ') : uiText('增量组 · ')) : '';
    const missing = [];
    if (!s.basePresent) missing.push(uiText('基准轮缺失'));
    if (!s.targetPresent) missing.push(uiText('目标轮缺失'));
    srcKids.push(h('span', { style: 'display:inline-flex;align-items:center;gap:4px;flex-wrap:wrap' },
      h('span', { class: 'mono', style: 'font-size:11px' }, s.path),
      h('span', null, roleText + (REQ_CMP_SEMANTICS_LABEL[s.semantics] || s.semantics || '')),
      missing.length ? h('span', { style: 'color:var(--amber)' }, missing.join(HDLocale.listSeparator)) : null));
  });
  if (srcKids.length) {
    wrap.append(h('div', { class: 'dim', style: 'display:flex;gap:10px;flex-wrap:wrap;font-size:11.5px;margin-top:3px' },
      h('span', { style: 'flex:none' }, uiText('来源：')), ...srcKids));
  }
  if (p.key === 'supplement' || p.key === 'enhancedBody' || p.key === 'acceptance') {
    wrap.append(h('div', { class: 'dim', style: 'font-size:11px;margin-top:2px' }, uiText('富文本原文见轮次详情')));
  }
  if (p.degraded) {
    wrap.append(h('div', { style: 'color:var(--amber);font-size:11.5px;margin-top:2px' }, REQ_CMP_DEGRADED_LABEL[p.degraded] || p.degraded));
  }
  if (p.truncated) {
    wrap.append(h('div', { class: 'dim', style: 'font-size:11px;margin-top:2px' }, uiText('含截断长文本（完整快照见轮次详情）')));
  }

  const body = h('div', { style: 'margin-top:6px;display:flex;flex-direction:column;gap:6px' });
  if (unknownAll) {
    body.append(h('div', { class: 'dim req-cmp-unknown', style: 'padding:4px 0' }, uiText('未知（历史缺失）')));
    wrap.append(body);
    return wrap;
  }

  // 未变段折叠开关（默认收起；「仅看变化」开启时不渲染未变条目与开关）
  let toggle = null;
  const paintUnchanged = () => {
    const open = isOpen() && !filterOnly;
    body.querySelectorAll('.req-cmp-unchanged').forEach(el => { el.style.display = open ? '' : 'none'; });
    if (toggle) {
      toggle.setAttribute('aria-expanded', String(open));
      toggle.replaceChildren(icon(open ? 'hd-chevron-up' : 'hd-chevron', 14),
        uiText("未变 {0} 段 · {1}", cnt('unchanged'), (open ? uiText('收起') : uiText('展开'))));
    }
  };
  if (cnt('unchanged') > 0 && !filterOnly) {
    toggle = h('button', {
      class: 'btn sm ghost', type: 'button', 'aria-expanded': String(isOpen()),
      style: 'align-self:flex-start;margin-top:4px',
      onclick: () => { reqRoundCompareOpenState.set(openKey, !isOpen()); paintUnchanged(); },
    });
    wrap.append(toggle);
  }

  // 双栏列头（≤768px 单栏堆叠时仍按 基准→目标 顺序阅读）
  body.append(h('div', { class: 'req-cmp-grid req-cmp-colhead' },
    h('div', null, uiText("基准轮 · 第 {0} 轮", dto.baseRoundNo)),
    h('div', null, uiText("目标轮 · 第 {0} 轮", dto.targetRoundNo))));
  (p.entries || []).forEach(entry => {
    if (filterOnly && entry.kind === 'unchanged') return;
    const node = reqCompareEntryNode(req, dto, p, entry);
    if (entry.kind === 'unchanged') {
      node.classList.add('req-cmp-unchanged');
      node.style.display = isOpen() ? '' : 'none';
    }
    body.append(node);
  });
  wrap.append(body);
  paintUnchanged();
  return wrap;
}

/** 「两轮对照」区块（挂载于 reqRoundsSection host 内 detailHost 之后，设计 §6.2）：
    选择控件 + 单飞按需加载 + 五分区渲染 + 复制脱敏摘要。单轮 → 入口禁用 + 「单轮无对照」（AC2）。
    opts = { signal, liveFresh }：signal 复用详情页 AbortController；liveFresh = reqDetailFresh(epoch, detailPath) */
function reqRoundCompareSection(req, summary, opts) {
  const liveFresh = (opts && opts.liveFresh) || (() => true);
  const signal = opts && opts.signal;
  const single = summary.length < 2;
  const host = h('div', {
    id: 'req-round-compare',
    style: 'margin-top:12px;border:1px solid var(--line);border-radius:8px;background:var(--bg1);padding:10px',
  });

  /* ---------- 轮对选择（记忆优先，失效回落默认；默认目标=当前选中轮、基准=前一轮） ---------- */
  const maxNo = summary.reduce((m, r) => Math.max(m, Number(r.roundNo) || 0), 0);
  const selectedNo = reqRoundSelected.has(req.id) ? reqRoundSelected.get(req.id) : maxNo;
  let pair = reqCompareDefaultPair(summary, selectedNo);
  const saved = reqRoundCompareSel.get(req.id);
  if (saved && saved.base != null && saved.target != null
    && summary.some(r => Number(r.roundNo) === Number(saved.base))
    && summary.some(r => Number(r.roundNo) === Number(saved.target))) {
    pair = { base: Number(saved.base), target: Number(saved.target) };
  }
  const sel = { base: pair.base, target: pair.target, custom: !!(saved && saved.custom) };
  const persistSel = () => reqRoundCompareSel.set(req.id, { base: sel.base, target: sel.target, custom: sel.custom });
  persistSel();

  let loading = false;          // 单飞旗标（防重复请求，AC10）
  let pendingReload = false;    // 在途期间轮对变更 →  settle 后按当前轮对补发一次
  let error = null;             // { message, status }
  const cacheKey = () => req.id + ':' + sel.base + ':' + sel.target;
  let data = single ? null : (reqRoundCompareCache.get(cacheKey()) || null);

  /* ---------- 控件 ---------- */
  const baseSel = h('select', { class: 'ti', 'aria-label': uiText('基准轮'), style: 'width:110px', disabled: single ? '' : null });
  const targetSel = h('select', { class: 'ti', 'aria-label': uiText('目标轮'), style: 'width:110px', disabled: single ? '' : null });
  summary.forEach(r => {
    baseSel.append(h('option', { value: String(r.roundNo) }, uiText("第 {0} 轮", r.roundNo)));
    targetSel.append(h('option', { value: String(r.roundNo) }, uiText("第 {0} 轮", r.roundNo)));
  });
  const syncSelects = () => {
    if (sel.base != null) baseSel.value = String(sel.base);
    if (sel.target != null) targetSel.value = String(sel.target);
  };
  syncSelects();
  const onSelChange = () => {
    sel.base = Number(baseSel.value);
    sel.target = Number(targetSel.value);
    sel.custom = true;   // 用户显式选定：切轮联动不再覆盖
    persistSel();
    error = null;
    data = reqRoundCompareCache.get(cacheKey()) || null;
    drawBody();
    loadData();
  };
  baseSel.addEventListener('change', onSelChange);
  targetSel.addEventListener('change', onSelChange);

  const filterChk = h('input', { type: 'checkbox', role: 'switch', 'aria-label': uiText('仅看变化'), disabled: single ? '' : null });
  filterChk.checked = reqRoundCompareFilter.get(req.id) === true;
  filterChk.addEventListener('change', () => {
    reqRoundCompareFilter.set(req.id, filterChk.checked);
    drawBody();
  });

  const copyBtn = h('button', {
    class: 'btn sm', type: 'button', disabled: '',
    title: uiText('复制后端生成的脱敏纯文本摘要（含两轮轮次号与逐分区变更）'),
  }, icon('hd-copy', 14), uiText('复制脱敏变更摘要'));
  copyBtn.addEventListener('click', async () => {
    if (!data || !data.maskedSummaryText) return;
    const ok = await copyText(data.maskedSummaryText);
    if (ok) { toast(uiText('已复制脱敏变更摘要'), 'green'); return; }
    // 剪贴板不可用：中文兜底提示 + 可选中文本弹窗（不静默失败，AC8）
    toast(uiText('复制失败：剪贴板不可用，请在弹窗中手动选择复制'), 'amber');
    const ta = h('textarea', {
      class: 'ti', readonly: '', 'aria-label': uiText('脱敏变更摘要（手动复制）'),
      style: 'width:100%;min-height:220px;font-size:12px;line-height:1.6',
    });
    ta.value = data.maskedSummaryText;
    const m = modal({
      title: uiText('脱敏变更摘要（手动复制）'), width: 640,
      body: [h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, uiText('当前环境剪贴板不可用，请全选下方文本后手动复制。')), ta],
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => m.close() }, uiText('关闭'))],
    });
    ta.focus(); ta.select();
  });

  const hint = h('span', { class: 'dim', style: 'font-size:12px' });
  const controls = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:8px' },
    h('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:12.5px' }, uiText('基准轮'), baseSel),
    h('span', { class: 'dim', 'aria-hidden': 'true' }, '→'),
    h('label', { style: 'display:inline-flex;align-items:center;gap:4px;font-size:12.5px' }, uiText('目标轮'), targetSel),
    h('label', { style: 'display:inline-flex;align-items:center;gap:5px;font-size:12.5px;cursor:pointer;margin-left:6px' }, filterChk, uiText('仅看变化')),
    copyBtn, hint);

  const bodyHost = h('div', { style: 'margin-top:8px' });

  /* ---------- 按需加载（单飞 + 过期丢弃，AC10；零新增定时器） ---------- */
  async function loadData() {
    if (single) return;
    if (sel.base == null || sel.target == null || sel.base === sel.target) { drawBody(); return; }
    const key = cacheKey();
    const cached = reqRoundCompareCache.get(key);
    if (cached) { data = cached; error = null; drawBody(); return; }
    if (loading) { pendingReload = true; return; }
    loading = true; error = null; drawBody();
    const reqBase = sel.base, reqTarget = sel.target;
    try {
      const r = await API.getRequirementRoundCompare(req.id, reqBase, reqTarget, { signal });
      // 写入前复核：epoch/路径 + 宿主连接 + 选定轮对未变 —— 过期响应静默丢弃
      if (!liveFresh() || !host.isConnected || sel.base !== reqBase || sel.target !== reqTarget) return;
      reqRoundCompareCache.set(key, r.compare);
      data = r.compare;
    } catch (e) {
      if (e && e.aborted) return;   // 主动取消静默丢弃（不渲染错误态）
      if (!liveFresh() || !host.isConnected || sel.base !== reqBase || sel.target !== reqTarget) return;
      error = { message: e.message, status: e.status || 0 };
    } finally {
      loading = false;
      if (pendingReload) { pendingReload = false; loadData(); return; }
    }
    if (liveFresh() && host.isConnected) drawBody();
  }

  /* ---------- 渲染 ---------- */
  function drawBody() {
    copyBtn.disabled = !data;
    hint.textContent = single ? uiText('单轮无对照') : (sel.base === sel.target ? uiText('基准轮与目标轮不能相同') : '');
    bodyHost.replaceChildren();
    if (single) {
      bodyHost.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('单轮无对照：至少两轮后可任选基准轮与目标轮进行范围变更对照。')));
      return;
    }
    if (sel.base == null || sel.target == null || sel.base === sel.target) {
      bodyHost.append(h('div', { style: 'color:var(--amber);font-size:12.5px' }, uiText('基准轮与目标轮不能相同，请重新选择。')));
      return;
    }
    if (loading) {
      bodyHost.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 对照加载中…')));
      return;
    }
    if (error) {
      // 错误态镜像证据卡先例：403 无重试+联系管理员；404/400 重选轮次；5xx/网络可重试（单飞）
      const st = error.status;
      let text, retryable = true;
      if (st === 403) { text = uiText('无权限查看该需求对照（请联系管理员开通项目权限）'); retryable = false; }
      else if (st === 404) { text = uiText('轮次不存在（请重新选择轮次）'); retryable = false; }
      else if (st === 400) { text = uiText('轮次参数无效（请重新选择轮次）'); retryable = false; }
      else if (st >= 500) { text = uiText('对照聚合失败，请重试'); }
      else { text = error.message || uiText('对照加载失败'); }
      bodyHost.append(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' }, text,
        retryable ? h('button', {
          class: 'btn sm', type: 'button', style: 'margin-left:8px',
          onclick: () => { error = null; loadData(); },
        }, uiText('重试')) : null));
      return;
    }
    if (!data) return;

    // 头部元信息：轮对方向 + 变化总数 + 截断/降级标注 + 生成时刻
    bodyHost.append(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:11.5px;margin-bottom:4px' },
      h('span', null, uiText("第 {0} 轮 → 第 {1} 轮", data.baseRoundNo, data.targetRoundNo)),
      badge(uiText("变化 {0} 处", (Number(data.changedTotal) || 0)), (Number(data.changedTotal) || 0) > 0 ? 'amber' : 'green'),
      data.truncated ? badge(uiText('含截断'), 'gray') : null,
      data.degraded ? badge(REQ_CMP_DEGRADED_LABEL[data.degraded] || data.degraded, 'amber') : null,
      h('span', null, uiText("生成于 {0}", (data.generatedAt ? fmtEvtTime(data.generatedAt) : '—')))));

    const parts = (data.partitions || []).slice().sort((a, b) =>
      REQ_CMP_PARTITION_ORDER.indexOf(a.key) - REQ_CMP_PARTITION_ORDER.indexOf(b.key));
    parts.forEach(p => bodyHost.append(reqComparePartitionNode(req, data, p)));

    bodyHost.append(h('div', { class: 'dim', style: 'font-size:11px;margin-top:6px;line-height:1.7' },
      uiText('敏感信息已由后端掩码；缺失历史显示为未知，未倒填。对照为只读聚合，不触发续轮或继续修改。')));
  }

  /* ---------- 切轮联动（未显式定制时跟随选中轮；1708 同款控制器范式） ---------- */
  reqRoundCompareCtl.set(req.id, {
    onRoundChange: no => {
      if (!host.isConnected || sel.custom || single) return;
      const next = reqCompareDefaultPair(summary, no);
      if (next.base == null || (next.base === sel.base && next.target === sel.target)) return;
      sel.base = next.base; sel.target = next.target;
      persistSel();
      syncSelects();
      error = null;
      data = reqRoundCompareCache.get(cacheKey()) || null;
      drawBody();
      loadData();
    },
  });

  host.append(
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      icon('hd-compare', 16),
      h('span', { style: 'font-weight:600;font-size:13px' }, uiText('两轮对照')),
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('只读对照 · 基准 → 目标 · 不触发续轮'))),
    controls, bodyHost);
  drawBody();
  loadData();   // 默认选定即触发一次（仅选定两轮后发起；单轮/同轮不请求）
  return host;
}
