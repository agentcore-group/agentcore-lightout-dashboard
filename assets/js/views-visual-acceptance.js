/* ============================================================
   视图：需求视觉验收（REQ-2026-1515 / DTC-04）
   需求详情「视觉验收」面板（左基准右实现并排 + 批次切换 + 三种显示模式
   + 元数据标注 + 六类异常红色横幅 + 重采入口 + 逐场景人工判定）
   + 创建/编辑需求弹窗「验收场景」可折叠区（visualScenes 提交体）。
   契约：docs/design/2026-12-14-req-2026-1515-visual-acceptance.md §3.3/§4/§8/§9/§10
   REQ-2026-1526 返修（docs/design/2026-12-15-req-2026-1526-visual-capture-rework.md §5）：
   页面选择器（真实首页默认 + 测试页样例专用标注）+ 最终路径预览（§5.1）、
   证据四阶段 + 字段级错误 + 修复入口（validate-report 自检/同批次重传/新批次重试，§5.2）、
   元数据行增项目与路由类别（§5.3）、已完成需求场景补建入口（§5.5）、api.js 新端点封装（§5.6）。
   —— 限额与类型常量逐字镜像后端（单一事实源在后端，服务端校验为权威）；
   仅详情 DTO visualAcceptance != null 时渲染面板（无场景需求详情页零变化，F15 先例）；
   不新增定时器：随既有详情刷新节奏原地更新（#req-visual-card 宿主），
   面板提供手动「刷新」按钮；批次切换/签署/重采后即时重拉本端点。
   判定硬边界（D5）：签署/重采/补建只产生本域行 + 时间线事件，不创建任何开发任务；
   前端禁用只是第一道提示，后端 422 为最终权威（防 API 直调绕过，F19 双层口径）。
   与 DTC-01/02/03 资料/规范/摘要卡片完全独立：既有控件零改动。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 常量（镜像设计 §3.3，与后端逐字一致） ---------- */
const VISUAL_MAX_SCENES = 10;                    // 场景/需求上限
// REQ-2026-1526（§4.7 镜像）：路由白名单 = 真实首页 /#/dashboard + 隔离测试页 /visual-lab/（服务端校验为权威）
const VISUAL_ROUTE_ALLOWLIST = ['/visual-lab/', '/#/dashboard'];
/* 路由类别（REQ-2026-1526 §4.7 镜像）：/visual-lab/ = 样例验证专用，不得充当业务页面证据；其余 = 业务页面 */
const VISUAL_ROUTE_CATEGORY_LABEL = { business: uiText('业务页面'), sample: uiText('样例验证专用') };
function visualRouteCategory(route) {
  return String(route || '').startsWith('/visual-lab/') ? 'sample' : 'business';
}
const VISUAL_VIEWPORT_MIN_W = 320, VISUAL_VIEWPORT_MAX_W = 3840;
const VISUAL_VIEWPORT_MIN_H = 240, VISUAL_VIEWPORT_MAX_H = 2160;
const VISUAL_SCALE_MIN = 0.5, VISUAL_SCALE_MAX = 3, VISUAL_SCALE_STEP = 0.5;
const VISUAL_READY_TIMEOUT_MIN = 1000, VISUAL_READY_TIMEOUT_MAX = 60000, VISUAL_READY_TIMEOUT_DEFAULT = 15000;
const VISUAL_SCENE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VISUAL_SCENE_NAME_MAX = 100;
const VISUAL_REASON_MAX = 1000;                  // 需修改原因上限（必填 1–1000 字）
const VISUAL_NOTE_MAX = 500;                     // 重采备注上限
const VISUAL_BITMAP_MIMES = ['image/png', 'image/jpeg', 'image/webp']; // 基准仅限已验证位图（F20）
const VISUAL_BASELINE_PURPOSES = ['design', 'prototype']; // 基准资产用途口径（设计 §4.1）
const VISUAL_PAGE_STATES = ['default', 'empty', 'error', 'slow', 'login-expired'];

/* 证据四阶段徽标（REQ-2026-1526 §5.2，镜像后端 evidenceStage §4.4(b)；取代旧 VISUAL_BATCH_META
   批次状态徽标——awaiting_capture 不再一律显示「等待采集」）：
   采集 → 上传 → 入库 → 人工评审；纠正「报告已回传但校验失败仍显示等待采集」的阶段失真 */
const VISUAL_EVIDENCE_STAGE_META = {
  awaiting:         { label: uiText('等待采集'),          tone: 'gray' },
  returned_invalid: { label: uiText('已回传·校验未通过'), tone: 'red' },
  ingested:         { label: uiText('已入库'),            tone: 'green' },
  pending_review:   { label: uiText('人工评审待验收'),    tone: 'amber' },
};
/** 批次证据阶段：优先后端推导 evidenceStage；旧后端缺字段时按同规则镜像兜底推导（§4.4(b)）：
    awaiting_capture × lastError → awaiting/returned_invalid；已入库 × 最新批次 × summary pending → pending_review/ingested */
function visualEvidenceStage(batch, isLatest, summaryStatus) {
  if (!batch) return 'awaiting';
  if (batch.evidenceStage && VISUAL_EVIDENCE_STAGE_META[batch.evidenceStage]) return batch.evidenceStage;
  if (batch.status === 'awaiting_capture') return batch.lastError ? 'returned_invalid' : 'awaiting';
  return isLatest && summaryStatus === 'pending' ? 'pending_review' : 'ingested';
}
/* 汇总状态 → 中文徽标（纯推导 §10.2，不落库不驱动自动动作） */
const VISUAL_SUMMARY_META = {
  pending:           { label: uiText('待验收'),   tone: 'gray' },
  passed:            { label: uiText('视觉通过'), tone: 'green' },
  changes_requested: { label: uiText('需修改'),   tone: 'red' },
};
/* 异常码 → 中文短标签（未知码防御回落原值） */
const VISUAL_ANOMALY_LABEL = {
  route_mismatch: uiText('错页'), login_redirect: uiText('登录失效'), lease_occupied: uiText('租约占用'),
  capture_failed: uiText('截图失败'), timeout: uiText('截图超时'), viewport_mismatch: uiText('尺寸不符'),
  version_mismatch: uiText('版本不匹配'), baseline_reuse: uiText('基准冒充'),
};

/** 异常 → 面板明示文案（设计 §10.3 逐异常中文口径；ctx 提供实测/期望等上下文） */
function visualAnomalyText(code, ctx) {
  ctx = ctx || {};
  switch (code) {
    case 'lease_occupied':
      return uiText("验证环境正在部署{0}，采集未执行", (ctx.holder ? uiText("（持有者 {0}）", ctx.holder) : ''));
    case 'login_redirect':
      return uiText('登录失效：页面跳转到登录页');
    case 'version_mismatch':
      return uiText("版本不匹配：实测 {0}，期望 {1}", (ctx.observed || '—'), (ctx.expected || '—'));
    case 'timeout':
      return uiText("截图超时：就绪条件未在 {0}ms 内满足", (ctx.timeoutMs || VISUAL_READY_TIMEOUT_DEFAULT));
    case 'viewport_mismatch':
      return uiText("尺寸不符：实测 {0}，期望 {1}", (ctx.actual || '—'), (ctx.expectedSize || '—'));
    case 'route_mismatch':
      return uiText('错页：实际采集路由与场景定义不符');
    case 'capture_failed':
      return uiText("截图失败{0}", (ctx.reason ? '：' + ctx.reason : ''));
    case 'baseline_reuse':
      return uiText('基准冒充：实现图与基准图哈希相同，涉嫌直接复用基准图');
    default:
      return uiText("异常：{0}{1}", code, (ctx.reason ? '（' + ctx.reason + '）' : ''));
  }
}

/** 红色异常横幅（role=alert；六类异常与附加异常统一明示，均不可自动通过） */
function visualAnomalyBanner(text) {
  return h('div', {
    role: 'alert',
    style: 'display:flex;align-items:flex-start;gap:8px;color:var(--red);font-size:12.5px;line-height:1.7;'
      + 'padding:8px 12px;border:1px solid rgba(237,106,111,.4);border-radius:8px;background:rgba(237,106,111,.09);margin-top:10px',
  }, icon('hd-warning', 16), h('span', { style: 'word-break:break-all' }, text));
}

/** pass 前置阻断原因（镜像设计 §8.4 第 4 步顺序；返回 null = 可判过。
    前端禁用为第一道提示，服务端 422 为最终权威） */
function visualPassBlockReason(scene, shot, batch) {
  if (!shot || shot.status !== 'captured') return uiText('该场景尚未采集成功，不能判为通过');
  if (shot.anomaly) {
    return uiText("{0}，不能判为通过", visualAnomalyText(shot.anomaly, visualShotAnomalyCtx(shot, scene, batch)));
  }
  if (!scene.baseline) return uiText('该场景缺基准图，只能留证，不能判为通过');
  if (batch.anomaly) {
    return uiText("{0}，不能判为通过", visualAnomalyText(batch.anomaly, visualBatchAnomalyCtx(batch)));
  }
  return null;
}
/** shot 异常文案上下文（实测尺寸/就绪超时等取自 shot 快照与场景定义） */
function visualShotAnomalyCtx(shot, scene, batch) {
  const vw = shot.viewportWidth || (scene.viewport && scene.viewport.width) || 0;
  const vh = shot.viewportHeight || (scene.viewport && scene.viewport.height) || 0;
  const scale = Number(shot.scale != null ? shot.scale : (scene.scale || 1));
  return {
    reason: shot.reason || null,
    timeoutMs: scene.ready && scene.ready.timeoutMs,
    actual: shot.width && shot.height ? shot.width + '×' + shot.height : null,
    expectedSize: vw && vh ? Math.round(vw * scale) + '×' + Math.round(vh * scale) : null,
    observed: batch.observedCommitSha, expected: batch.expectedCommitSha,
  };
}
/** 批次级异常文案上下文（租约持有者/版本双字段） */
function visualBatchAnomalyCtx(batch) {
  return { holder: batch.leaseHolder, observed: batch.observedCommitSha, expected: batch.expectedCommitSha };
}

/* ==================== 图片通道（Bearer blob，先例 F11/F20） ==================== */

/** 重绘宿主前撤销其中视觉验收图片的 objectURL，防内存泄漏（同 revokeComparisonImages 范式） */
function revokeVisualImages(host) {
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('img[data-visual-url]').forEach(img => {
    try { URL.revokeObjectURL(img.dataset.visualUrl); } catch (e) { /* 撤销失败忽略 */ }
    delete img.dataset.visualUrl;
  });
}

/** 按显示模式设置单图尺寸：fit 等比适配 / natural 原尺寸 / sync 同步缩放（共享 zoom%）。
    模式与倍率挂在卡片宿主 data-vis-mode/data-vis-zoom，切换模式不重新拉图 */
function sizeVisualImage(img) {
  const host = img.closest('[data-vis-mode]');
  const mode = host ? host.dataset.visMode : 'fit';
  const zoom = host ? Number(host.dataset.visZoom || 100) : 100;
  const nw = Number(img.dataset.nw || 0);
  if (mode === 'natural' && nw) img.style.width = nw + 'px';
  else if (mode === 'sync' && nw) img.style.width = Math.round(nw * zoom / 100) + 'px';
  else img.style.width = '100%';
  img.style.height = 'auto';
}
function applyVisualSizing(host) {
  if (!host) return;
  host.querySelectorAll('img[data-visual-img]').forEach(sizeVisualImage);
}

/** 通用图片加载：fetchPromise 产出 objectURL；宿主已重绘（img 脱离文档）→ 撤销并放弃；
    失败 → 中文占位（不抛未捕获错误）；加载成功后记录自然尺寸并按当前模式适配 */
async function loadVisualImage(img, fetchPromise) {
  try {
    const url = await fetchPromise;
    if (!img.isConnected) { URL.revokeObjectURL(url); return; }
    img.dataset.visualUrl = url;
    img.addEventListener('load', () => {
      img.dataset.nw = String(img.naturalWidth || 0);
      img.dataset.nh = String(img.naturalHeight || 0);
      sizeVisualImage(img);
    });
    // 解码失败兜底（字节损坏等极端情形）：中文占位，不抛未捕获错误
    img.addEventListener('error', () => {
      if (!img.isConnected) return;
      try { URL.revokeObjectURL(url); } catch (e) { /* 撤销失败忽略 */ }
      img.replaceWith(h('div', { class: 'dim', style: 'font-size:12.5px;padding:18px 10px;line-height:1.7' }, uiText('图片加载失败')));
    });
    img.src = url;
  } catch (e) {
    if (!img.isConnected) return;
    img.replaceWith(h('div', { class: 'dim', style: 'font-size:12.5px;padding:18px 10px;line-height:1.7' },
      uiText("图片加载失败：{0}", e.message)));
  }
}
/** 基准图：既有 design-assets content 端点（冻结版本 inline，零改动复用） */
function fetchVisualBaseline(req, baseline) {
  return API.fetchDesignAssetContent(req.id, baseline.assetId, { version: baseline.assetVersion, disposition: 'inline' })
    .then(blob => URL.createObjectURL(blob));
}
/** 实现图：DTO contentPath 优先（同源绝对路径），回落 visualShotUrl 拼法；
    走既有 Bearer blob 通道（<img> 无法携带 Authorization 头，F11 先例，零改动复用） */
function fetchVisualShot(req, batch, shot) {
  const path = shot.contentPath || API.visualShotUrl(req.id, batch.id, shot.sceneKey);
  return API.fetchComparisonImage(path);
}

/* ==================== 需求详情「视觉验收」面板（设计 §9.1–§9.3） ==================== */

/* 面板视图状态（批次选择/显示模式/缩放）按需求 id 记忆：
   既有轮询节奏原地重绘时恢复用户选择，不被重置 */
const visualViewState = {};

/** 批次内场景列表：最新批次按当前 plan.items（含未采集场景）；
    旧批次按 shot 快照展示（DTO 不含旧 plan 全文，元数据取 shot 抄录值，
    基准按 sceneKey 匹配当前 plan——匹配不到显示缺基准占位，如实不造数） */
function visualBatchScenes(va, batch) {
  const items = (va.plan && va.plan.items) || [];
  const latestNo = va.summary && va.summary.latestBatchNo;
  const isLatest = latestNo == null || batch.batchNo === latestNo;
  const shotOf = key => (batch.shots || []).find(s => s.sceneKey === key) || null;
  if (isLatest || !(batch.shots || []).length) {
    return items.map(it => ({ scene: it, shot: shotOf(it.sceneKey) }));
  }
  return (batch.shots || []).map(s => {
    const matched = items.find(it => it.sceneKey === s.sceneKey) || null;
    const scene = {
      sceneKey: s.sceneKey,
      name: matched ? matched.name : s.sceneKey,
      baseline: matched ? matched.baseline : null,
      route: s.route, theme: s.theme, pageState: s.pageState,
      viewport: { width: s.viewportWidth, height: s.viewportHeight },
      scale: Number(s.scale), ready: matched ? matched.ready : null,
      required: matched ? matched.required : true,
    };
    return { scene, shot: s };
  });
}

/** 元数据标注行（两图下方，中文标签；数值取 shot/batch 入库快照，不依赖后续编辑；
    batch=null（尚未派发/登记批次）时批次级字段显「—」，场景级字段取 plan 定义） */
function visualMetaRow(req, batch, scene, shot) {
  const b = batch || {};
  const vw = shot ? shot.viewportWidth : (scene.viewport && scene.viewport.width);
  const vh = shot ? shot.viewportHeight : (scene.viewport && scene.viewport.height);
  const scale = shot ? Number(shot.scale) : Number(scene.scale);
  const route = shot ? shot.route : scene.route;
  const theme = shot ? shot.theme : scene.theme;
  const pageState = shot ? shot.pageState : scene.pageState;
  const commitText = b.observedCommitSha
    ? b.observedCommitSha + (b.expectedCommitSha ? uiText("（期望 {0}）", b.expectedCommitSha) : '')
    : (b.expectedCommitSha ? uiText("未采集（期望 {0}）", b.expectedCommitSha) : '—');
  // REQ-2026-1526（§5.3）：路由类别优先取后端 DTO（shot/scene.routeCategoryLabel），
  // 旧后端缺字段时按 route 镜像推导；sample 琥珀标注 + title「不得充当业务页面证据」
  const routeCategory = (shot && shot.routeCategory) || (scene && scene.routeCategory) || visualRouteCategory(route);
  const routeCategoryLabel = (shot && shot.routeCategoryLabel) || (scene && scene.routeCategoryLabel)
    || VISUAL_ROUTE_CATEGORY_LABEL[routeCategory];
  const pairs = [
    [uiText('需求编号'), req.id],
    // REQ-2026-1526（§5.3）：新增项目名（详情视图模型 project / batch DTO projectName，additive）
    [uiText('项目'), req.projectName || req.project || b.projectName || '—'],
    [uiText('任务'), b.taskId || '—'],
    [uiText('提交号'), commitText],
    [uiText('环境'), b.envHost || '—'],
    [uiText('路由'), route || '—'],
    // REQ-2026-1526（§5.3）：新增路由类别（业务页面 / 样例验证专用）
    [uiText('路由类别'), routeCategory === 'sample'
      ? h('span', { style: 'color:var(--amber)', title: uiText('样例验证专用，不得充当业务页面证据') }, routeCategoryLabel)
      : routeCategoryLabel],
    [uiText('主题'), theme === 'dark' ? uiText('深色') : theme === 'light' ? uiText('浅色') : (theme || '—')],
    [uiText('页面状态'), pageState || '—'],
    [uiText('视口'), vw && vh ? vw + '×' + vh : '—'],
    [uiText('倍率'), scale ? '×' + scale : '—'],
    [uiText('采集时间'), shot && shot.capturedAt ? fmtReqTime(shot.capturedAt) : '—'],
    [uiText('入库时间'), b.ingestedAt ? fmtReqTime(b.ingestedAt) : '—'],
  ];
  return h('div', { style: 'display:flex;flex-wrap:wrap;gap:5px 16px;margin-top:10px;font-size:12px;color:var(--ink2)' },
    pairs.map(([k, v]) => h('span', { style: 'display:inline-flex;gap:5px;min-width:0' },
      h('span', { class: 'dim', style: 'flex:none' }, k),
      h('span', { class: 'mono', style: 'word-break:break-all' }, v && v.nodeType ? v : String(v)))));
}

/** 单侧图栏：标签 + 图盒（等比/原寸/同步缩放由宿主模式统一驱动） */
function visualImageCol(label, imgFactory, placeholder) {
  const box = h('div', {
    style: 'border:1px solid var(--line);border-radius:8px;background:var(--bg0);overflow:auto;max-height:620px;min-height:120px',
  });
  if (placeholder) box.append(placeholder);
  else box.append(imgFactory());
  return h('div', { style: 'flex:1;min-width:0' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, label),
    box);
}

/** 判定区：结论徽标 + 签署人/时间/原因；developer+ 且最新批次才显示签署按钮（浏览者/旧批次只读） */
function visualJudgmentArea(req, va, batch, scene, shot, isLatest) {
  const j = batch ? ((batch.judgments || []).find(x => x.sceneKey === scene.sceneKey) || null) : null;
  const canSign = !!va.canJudge && !!batch && isLatest;
  const row = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-top:12px;padding-top:10px;border-top:1px dashed var(--line)' });
  if (j) {
    row.append(
      badge(j.verdict === 'pass' ? uiText('通过') : uiText('需修改'), j.verdict === 'pass' ? 'green' : 'red'),
      h('span', { style: 'font-size:12.5px;color:var(--ink2)' }, uiText("签署人 {0}", (j.actorName || '—'))),
      h('span', { class: 'mono', style: 'font-size:12px;color:var(--ink3)' }, fmtReqTime(j.judgedAt)));
  } else {
    row.append(h('span', { class: 'dim', style: 'font-size:12.5px;display:inline-flex;align-items:center;gap:5px' },
      icon('hd-review', 16),
      batch ? (canSign ? uiText('未判定') : uiText('未判定（只读）')) : uiText('未判定——等待采集')));
  }
  if (j && j.verdict === 'needs_change' && j.reason) {
    row.append(h('span', { style: 'flex-basis:100%;font-size:12.5px;color:var(--ink2);line-height:1.7;word-break:break-all' },
      h('span', { class: 'dim' }, uiText('原因：')), j.reason));
  }
  if (canSign) {
    const block = visualPassBlockReason(scene, shot, batch);
    row.append(h('span', { class: 'spacer' }));
    row.append(h('button', {
      class: 'btn sm', disabled: block ? true : null,
      title: block || uiText('签署「通过」（仅最新批次可签署；服务端复核为最终权威）'),
      onclick: () => signVisualJudgment(req, batch, scene, 'pass', null),
    }, icon('hd-done', 16), uiText('通过')));
    row.append(h('button', {
      class: 'btn sm', title: uiText('签署「需修改」（必填原因；异常/缺基准场景允许判需修改）'),
      onclick: () => openVisualNeedsChangeModal(req, batch, scene),
    }, icon('hd-edit', 16), uiText('需修改')));
  } else if (batch && !isLatest) {
    row.append(h('span', { class: 'dim', style: 'font-size:12px' }, uiText('历史批次只读——判定请在最新批次上进行')));
  }
  return row;
}

/** 签署提交（pass 直发；needs_change 经弹窗必填原因）；成功后即时重拉面板。
    失败（403 浏览者/422 判过被阻/非最新批次等）中文 detail 原样透传 toast */
async function signVisualJudgment(req, batch, scene, verdict, reason) {
  try {
    const body = { sceneKey: scene.sceneKey, verdict };
    if (verdict === 'needs_change') body.reason = reason;
    await API.judgeVisualScene(req.id, batch.id, body);
    toast(uiText("已签署「{0}」：{1}", (verdict === 'pass' ? uiText('通过') : uiText('需修改')), scene.name), 'green');
    refreshVisualAcceptancePanel(req);
  } catch (e) {
    toast(uiText("签署失败：{0}", e.message), 'red');
  }
}

/** 「需修改」弹窗：原因必填（1–1000 字），未填禁止提交 */
function openVisualNeedsChangeModal(req, batch, scene) {
  const reasonIn = textarea({ placeholder: uiText('请说明需修改的具体问题（必填，≤1000 字）'), rows: 4 });
  const counter = h('span', { class: 'hint' }, '0/' + VISUAL_REASON_MAX);
  reasonIn.addEventListener('input', () => {
    counter.textContent = reasonIn.value.length + '/' + VISUAL_REASON_MAX;
  });
  const mm = modal({
    title: uiText("签署「需修改」· {0}", scene.name), width: 520,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:8px' },
        uiText("批次 b{0} · 场景键 {1}。签署仅记录结论，不触发任何返工或任务下发。", batch.batchNo, scene.sceneKey)),
      field({ label: uiText('修改原因'), required: true, control: reasonIn, hint: counter }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: () => {
        const reason = reasonIn.value.trim();
        if (!reason) { toast(uiText('「需修改」必须填写原因'), 'red'); return; }
        if (reason.length > VISUAL_REASON_MAX) { toast(uiText("原因不能超过 {0} 字", VISUAL_REASON_MAX), 'red'); return; }
        mm.close();
        signVisualJudgment(req, batch, scene, 'needs_change', reason);
      } }, uiText('提交签署')),
    ],
  });
  setTimeout(() => reasonIn.focus(), 50);
}

/** 请求采集/重采确认弹窗：期望提交号（40 位小写 hex，可空）+ 备注（≤500 字）。
    成功 → 「已登记批次 b<N>，等待 QA 采集」；leaseWarning 前置提示不阻断登记 */
function openVisualCaptureModal(req, va) {
  const shaIn = input({ placeholder: uiText('期望提交号（40 位小写十六进制，可空 = 不指定期望）') });
  shaIn.classList.add('mono');
  const noteIn = textarea({ placeholder: uiText('备注（可空，≤500 字），例如：修复按钮偏移后重采'), rows: 3 });
  const hasBatches = (va.batches || []).length > 0;
  const mm = modal({
    title: hasBatches ? uiText('重采（登记新批次）') : uiText('请求采集'), width: 520,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:8px;line-height:1.7' },
        hasBatches
          ? uiText('重采将登记新批次并重置本批结论；旧批次证据与判定原样保留可查。不会创建或触发任何开发任务。')
          : uiText('登记采集批次后由 QA 在验证环境租约保护下采集真实页面截图。不会创建或触发任何开发任务。')),
      field({ label: uiText('期望提交号'), control: shaIn, hint: uiText('填写后实测版本与期望不符将标注「版本不匹配」，不能判为通过') }),
      field({ label: uiText('备注'), control: noteIn }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: async ev => {
        const sha = shaIn.value.trim();
        if (sha && !/^[0-9a-f]{40}$/.test(sha)) { toast(uiText('期望提交号须为 40 位小写十六进制'), 'red'); return; }
        const note = noteIn.value.trim();
        if (note.length > VISUAL_NOTE_MAX) { toast(uiText("备注不能超过 {0} 字", VISUAL_NOTE_MAX), 'red'); return; }
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = uiText('登记中…');
        try {
          const r = await API.requestVisualCapture(req.id, { ...(sha ? { expectedCommitSha: sha } : {}), note });
          mm.close();
          toast(uiText("已登记批次 b{0}，等待 QA 采集", (r.batch && r.batch.batchNo != null ? r.batch.batchNo : '?')), 'green');
          if (r.leaseWarning) toast(r.leaseWarning, 'amber');
          refreshVisualAcceptancePanel(req);
        } catch (e) {
          toast(uiText("采集请求失败：{0}", e.message), 'red');
          btn.disabled = false; btn.textContent = uiText('确认登记');
        }
      } }, uiText('确认登记')),
    ],
  });
}

/* ==================== 字段级错误与修复入口（REQ-2026-1526 §5.2） ==================== */

/** 单条字段级错误卡：字段 {field}｜原因 {reason}｜修复 {fix}（中文，等宽字段路径）；
    面板 returned_invalid 批次与 validate-report 自检结果共用同一渲染 */
function visualFieldErrorCard(e) {
  return h('div', { style: 'border:1px solid rgba(237,106,111,.35);background:rgba(237,106,111,.06);border-radius:8px;padding:7px 10px;font-size:12.5px;line-height:1.7' },
    h('div', null, h('span', { class: 'dim' }, uiText('字段 ')), h('span', { class: 'mono', style: 'word-break:break-all' }, e.field)),
    h('div', null, h('span', { class: 'dim' }, uiText('原因 ')), h('span', { style: 'word-break:break-all' }, e.reason)),
    e.fix ? h('div', null, h('span', { class: 'dim' }, uiText('修复 ')), h('span', { style: 'word-break:break-all' }, e.fix)) : null);
}

/** capture.json 契约摘要（面板内置镜像，与后端 scenes.json contract / validate-report 响应 contract 同源文案，§4.8）：
    必填字段/类型/上限/嵌套形态（shot 嵌套、maskedRegions 平铺、readyEvidence 字符串） */
function visualContractSummary() {
  const li = (k, v) => h('div', { style: 'display:flex;gap:6px;font-size:12px;line-height:1.8' },
    h('span', { class: 'mono', style: 'flex:none;color:var(--ink2)' }, k),
    h('span', { style: 'word-break:break-all' }, v));
  return h('div', { style: 'margin-top:6px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg0)' },
    li('marker', uiText('使用 scenes.json 中的 contract.captureMarker 原值')),
    li('requirementCode / taskId / batchNo', uiText('string 1–64 / string 1–64 / 正整数（与批次一致）')),
    li('env.host', uiText('string 1–255：验证环境主机名（不含协议/前缀，勿用 entry/basePath 别名）')),
    li('env.commitSha', uiText('40 位小写十六进制（/version 实读，禁止倒填旧版本）')),
    li('identity.username / capturedAt', 'string 1–64 / ISO8601'),
    li('scenes[].sceneKey / status', uiText('string 1–32（∈ scenes.json 快照）/ captured|failed 必填')),
    li('scenes[].route / theme / pageState', uiText('与场景快照逐项一致（含 theme 查询参数）/ dark|light / string 1–64')),
    li('scenes[].viewport / scale', '{width:int>0,height:int>0} / number>0'),
    li('scenes[].maskedRegions[]', uiText('平铺 {x,y,w,h,label?}（x/y/w/h 为 number 必填；勿用 box 嵌套；≤20 条）')),
    li(uiText('scenes[].shot（captured 必填）'), uiText('嵌套 {fileRef,fileName,sha256,sizeBytes,width,height}（勿平铺 file/sha256/pixels）')),
    li(uiText('scenes[].readyEvidence（captured 必填）'), uiText('≤200 字符就绪证据字符串（勿写整个 ready 对象）')),
    li(uiText('scenes[].reason（failed 必填）'), 'string ≤500'),
    li(uiText('限额'), uiText('场景 ≤10；capture.json ≤64KiB')),
    li(uiText('入库时校验项'), uiText('fileRef 同批次白名单 / 字节 ≤8MiB / sha256 复算 / PNG 魔数 / IHDR 宽高==视口×倍率 / 基准 SHA 碰撞（上传前校验不读字节）')));
}

/** 修复入口（错误卡下方动作区，§5.2）：① 契约参考（可展开）② validate-report 用法 + 粘贴报告自检（developer+）
    ③ 同批次修正重传提示（既有指纹机制，无需新端点）④ 登记新批次重试（既有重采入口，旧批次证据保留）。
    浏览者（viewer）只见只读说明，无自检/重试按钮（canRequestCapture 门禁既有） */
function visualFixEntry(req, va, batch) {
  const canDevelop = !!va.canRequestCapture;
  const host = h('div', { style: 'margin-top:10px;border:1px dashed var(--line);border-radius:8px;padding:10px 12px' });
  host.append(h('div', { style: 'font-weight:600;font-size:12.5px;margin-bottom:6px' }, uiText('修复入口')));
  // ① 契约参考
  host.append(h('details', { style: 'margin:6px 0' },
    h('summary', { style: 'cursor:pointer;font-size:12.5px;color:var(--cyan)' }, uiText('capture.json 契约摘要（必填字段/类型/上限/嵌套形态）')),
    visualContractSummary()));
  // ② validate-report 用法 + 粘贴报告自检
  host.append(h('div', { class: 'hint', style: 'line-height:1.8;margin:6px 0;word-break:break-all' },
    uiText('上传前自检：'), h('span', { class: 'mono' }, 'POST /api/requirements/' + req.id + '/visual-acceptance/validate-report'),
    '，body ', h('span', { class: 'mono' }, uiText("{capture:<capture.json对象>,batchNo:{0}}", batch.batchNo)),
    uiText('；响应 errors[{field,reason,fix}] 即修复入口——先自检通过再回传。')));
  if (canDevelop) {
    host.append(h('button', { class: 'btn sm', type: 'button',
      title: uiText('粘贴 capture.json 按与入库同一套规则自检（零写入、不读截图字节）'),
      onclick: () => openVisualValidateModal(req, va, batch) }, icon('hd-review', 16), uiText('粘贴报告自检')));
  }
  // ③ 同批次修正重传（既有指纹门机制：文件变化触发重新校验入库）
  host.append(h('div', { class: 'hint', style: 'line-height:1.8;margin-top:6px;word-break:break-all' },
    uiText('同批次修正重传：QA 在本批次目录 '),
    h('span', { class: 'mono' }, 'attachments/visual-acceptance/batches/b' + batch.batchNo + '/'),
    uiText(' 覆盖修正后的 capture.json 与 png——文件指纹变化后服务端自动重新校验入库（无需新端点）。')));
  // ④ 登记新批次重试（旧批次证据与失败记录原样保留；新批次绑定当前 plan）
  if (canDevelop) {
    host.append(h('div', { style: 'margin-top:8px;display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
      h('button', { class: 'btn sm', type: 'button',
        title: uiText('登记新批次重新采集（旧批次证据保留；不创建任何开发任务）'),
        onclick: () => openVisualCaptureModal(req, va) }, icon('hd-capture', 16), uiText('登记新批次重试')),
      h('span', { class: 'hint' }, uiText('旧批次证据与失败记录原样保留；新批次绑定当前场景快照。'))));
  }
  return host;
}

/** 「已回传·校验未通过」块（§5.2）：红色横幅明示未入库 + 校验摘要 + 逐字段错误卡 + 修复入口。
    b1 经后端校验器版本键重算后 errorFields 即根因明细，QA/TL 可直接据此修正 */
function visualReturnedInvalidBlock(req, va, batch) {
  const host = h('div', { style: 'margin-top:10px' });
  host.append(visualAnomalyBanner(uiText("报告已回传但校验未通过，未入库——批次 b{0} 的 capture.json 未通过服务端契约校验，请按下列字段明细修正后重传。", batch.batchNo)));
  if (batch.lastError) {
    host.append(h('div', { class: 'hint', style: 'margin-top:8px;color:var(--ink2);word-break:break-all;line-height:1.7' },
      h('span', { class: 'dim' }, uiText('校验摘要：')), batch.lastError));
  }
  const errs = Array.isArray(batch.errorFields) ? batch.errorFields : [];
  if (errs.length) {
    const list = h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:8px' });
    errs.forEach(e => list.append(visualFieldErrorCard(e)));
    host.append(list);
  }
  host.append(visualFixEntry(req, va, batch));
  return host;
}

/** 粘贴报告自检弹窗（§5.2 修复入口②，developer+）：textarea 粘贴 capture.json →
    API.validateVisualReport（viewer 门禁、零写）→ 原地展示 valid/errors（复用错误卡渲染）。
    valid=false 仍是成功响应（校验结论非请求错误）；请求失败（422 无 plan 等）中文 detail 明示 */
function openVisualValidateModal(req, va, batch) {
  const ta = textarea({ placeholder: uiText('粘贴 capture.json 全文（JSON 对象，≤64KiB）'), rows: 10 });
  ta.classList.add('mono');
  const resultHost = h('div', { 'aria-live': 'polite' });
  const runBtn = h('button', { class: 'btn primary', type: 'button' }, uiText('开始自检'));
  const mm = modal({
    title: uiText("上传前自检 · 批次 b{0}", (batch && batch.batchNo != null ? batch.batchNo : '—')), width: 640,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:8px;line-height:1.7;word-break:break-all' },
        uiText('按与入库同一套规则校验（结构+场景对齐+就绪证据+时间窗），零写入、不读截图字节；端点 '),
        h('span', { class: 'mono' }, 'POST /api/requirements/' + req.id + '/visual-acceptance/validate-report'),
        uiText('。先自检通过再回传。')),
      field({ label: uiText('capture.json 内容'), required: true, control: ta }),
      resultHost,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('关闭')),
      runBtn,
    ],
  });
  runBtn.addEventListener('click', async () => {
    let capture;
    try { capture = JSON.parse(ta.value); }
    catch (e) { resultHost.replaceChildren(visualAnomalyBanner(uiText("JSON 解析失败：{0}", e.message))); return; }
    if (!capture || typeof capture !== 'object' || Array.isArray(capture)) {
      resultHost.replaceChildren(visualAnomalyBanner(uiText('capture.json 须为 JSON 对象'))); return;
    }
    runBtn.disabled = true; runBtn.textContent = uiText('校验中…');
    resultHost.replaceChildren(h('div', { class: 'hint', style: 'margin-top:8px' }, spinner(), uiText(' 校验中…')));
    try {
      const body = { capture };
      if (batch && batch.batchNo != null) body.batchNo = batch.batchNo;
      const r = await API.validateVisualReport(req.id, body);
      const box = h('div', { style: 'margin-top:10px' });
      box.append(r.valid
        ? badge(uiText('自检通过（结构+对齐+就绪+时间窗）'), 'green')
        : badge(uiText("自检未通过 · {0} 处字段错误", ((r.errors || []).length)), 'red'));
      if (!r.valid && (r.errors || []).length) {
        const list = h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:8px' });
        (r.errors || []).forEach(e => list.append(visualFieldErrorCard(e)));
        box.append(list);
      }
      if (r.valid) {
        box.append(h('div', { class: 'hint', style: 'margin-top:6px;line-height:1.7' },
          uiText('可回传本批次目录；入库时仍会复算字节级项（sha256/PNG 尺寸/白名单/基准碰撞）。')));
      }
      if (Array.isArray(r.ingestOnlyChecks) && r.ingestOnlyChecks.length) {
        box.append(h('div', { class: 'hint', style: 'margin-top:6px;line-height:1.7' },
          uiText("入库时校验项（本自检不读字节）：{0}", r.ingestOnlyChecks.join('；'))));
      }
      resultHost.replaceChildren(box);
    } catch (e) {
      resultHost.replaceChildren(visualAnomalyBanner(uiText("自检请求失败：{0}", e.message)));
    } finally {
      runBtn.disabled = false; runBtn.textContent = uiText('开始自检');
    }
  });
  setTimeout(() => ta.focus(), 50);
}

/* ==================== 已完成需求场景补建入口（REQ-2026-1526 §5.5） ==================== */

/** 补建/调整场景弹窗：独立于编辑弹窗（不受 editLock 状态白名单限制，done 亦可补建；REQ-2026-1740：online 并入 done），
    复用 visualScenesZone（mode:'edit'、disabled:null）预填当前 plan.items；
    保存调 POST scenes 冻结新 plan 版本（不覆盖历史），不写需求业务字段、不创建开发任务（D5）。
    活跃队列拦截由后端 422 权威（前端镜像 ACTIVE_QUEUE_STATUSES 预检提示）；
    基准候选自详情 DTO assets 拉取（避免补建保存丢失既有基准） */
async function openVisualSupplementModal(req, va) {
  let assets = null;
  try {
    const d = await API.getRequirement(req.localId || req.id);
    assets = (d && d.assets) || null;
  } catch (e) {
    toast(uiText("场景补建初始化失败（基准候选拉取失败）：{0}", e.message), 'red');
    return;
  }
  const zone = visualScenesZone({
    mode: 'edit',
    projectId: req.projectId,
    requirementId: req.localId || req.id,
    visualAcceptance: va,          // 携带全量 plan → 直接预填（含 verifyBaseUrl 预览）
    assets,
    disabled: null,                // 补建通道不受 editLock 限制（§4.5 不走状态白名单）
    verifyBaseUrl: va.verifyBaseUrl || null,
  });
  const queueBlocked = ACTIVE_QUEUE_STATUSES.includes(req.queueStatus);
  const mm = modal({
    title: uiText('补建/调整验收场景'), width: 620,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:8px;line-height:1.7' },
        uiText('保存将冻结新的场景快照版本（不覆盖历史版本）；不修改需求业务字段、不创建开发任务。'),
        uiText('已完成的需求也可补建；补建后请点「重采」登记新批次绑定新快照。')),
      queueBlocked ? h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
        uiText("需求当前在队列中（{0}），退出队列后才能补建验收场景（服务端 422 为最终权威）。", req.queueStatus)) : null,
      zone.el,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: async ev => {
        const err = zone.validate();
        if (err) { toast(err, 'red'); return; }
        if (zone.isLoading()) { toast(uiText('验收场景加载中，请稍候再试'), 'red'); return; }
        const btn = ev.currentTarget;
        btn.disabled = true; btn.textContent = uiText('冻结中…');
        try {
          const r = await API.supplementVisualScenes(req.localId || req.id, { scenes: zone.value() });
          mm.close();
          toast(uiText("已冻结场景快照 v{0}，请登记新批次采集", (r.plan && r.plan.version != null ? r.plan.version : '?')), 'green');
          refreshVisualAcceptancePanel(req);
        } catch (e) {
          toast(uiText("场景补建失败：{0}", e.message), 'red');
          btn.disabled = false; btn.textContent = uiText('冻结新快照');
        }
      } }, uiText('冻结新快照')),
    ],
    onClose: () => zone.destroy(),
  });
}

/** 场景卡（左基准右实现 + 异常横幅 + 元数据标注 + 判定区） */
function visualSceneCard(req, va, batch, scene, shot, isLatest) {
  const anomaly = shot && shot.anomaly;
  const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
    h('span', { style: 'font-weight:600;font-size:13.5px' }, scene.name),
    h('span', { class: 'mono dim', style: 'font-size:11.5px' }, scene.sceneKey),
    badge(scene.required ? uiText('必验') : uiText('选验'), scene.required ? 'blue' : 'gray'),
    badge(scene.theme === 'dark' ? uiText('深色') : uiText('浅色'), scene.theme === 'dark' ? 'purple' : 'cyan'),
    h('span', { class: 'spacer' }),
    anomaly ? badge(uiText('异常'), 'red') : null);

  // 左：基准图（冻结版本）；缺基准 → 「只能留证不能判过」占位
  const baseline = scene.baseline;
  const leftCol = baseline
    ? visualImageCol(uiText("设计基准 · {0}（v{1}）", (baseline.assetName || uiText("资产 {0}", baseline.assetId)), baseline.assetVersion),
        () => {
          const img = h('img', { alt: uiText("设计基准图：{0}", scene.name), 'data-visual-img': '1',
            style: 'display:block;width:100%;height:auto' });
          loadVisualImage(img, fetchVisualBaseline(req, baseline));
          return img;
        })
    : visualImageCol(uiText('设计基准'), null,
        h('div', { class: 'dim', style: 'font-size:12.5px;padding:26px 14px;line-height:1.8;text-align:center' },
          uiText('无基准图——只能留证，不能判为通过')));

  // 右：本批实现图；等待采集/失败 → 中文占位（失败附原因）；无批次 → 等待首批采集占位
  const batchLabel = batch ? uiText("本次实现 · 批次 b{0}", batch.batchNo) : uiText('本次实现');
  let rightCol;
  if (shot && shot.status === 'captured') {
    rightCol = visualImageCol(batchLabel + (shot.width && shot.height ? '（' + shot.width + '×' + shot.height + '）' : ''),
      () => {
        const img = h('img', { alt: uiText("实现截图：{0}", scene.name), 'data-visual-img': '1',
          style: 'display:block;width:100%;height:auto' });
        loadVisualImage(img, fetchVisualShot(req, batch, shot));
        return img;
      });
  } else if (shot && shot.status === 'failed') {
    rightCol = visualImageCol(batchLabel, null,
      h('div', { style: 'color:var(--red);font-size:12.5px;padding:22px 14px;line-height:1.8;text-align:center' },
        uiText("截图失败{0}", (shot.reason ? '：' + shot.reason : ''))));
  } else {
    rightCol = visualImageCol(batchLabel, null,
      h('div', { class: 'dim', style: 'font-size:12.5px;padding:26px 14px;line-height:1.8;text-align:center' },
        h('span', { style: 'display:inline-flex;vertical-align:middle;margin-right:5px;line-height:0' }, icon('hd-clock', 16)),
        batch
          ? uiText("等待采集{0}", (batch.requestedBy ? uiText("（请求人 {0} · {1}）", batch.requestedBy, fmtReqTime(batch.createdAt)) : ''))
          : uiText('等待采集——派发团队任务后自动创建首批采集，或点「请求采集」登记')));
  }

  const card = h('div', {
    style: 'border:1px solid var(--line);border-radius:10px;padding:14px 16px;margin-top:12px;background:var(--bg1)',
  },
    head,
    anomaly ? visualAnomalyBanner(visualAnomalyText(anomaly, visualShotAnomalyCtx(shot, scene, batch))) : null,
    h('div', { style: 'display:flex;gap:14px;margin-top:10px' }, leftCol, rightCol),
    visualMetaRow(req, batch, scene, shot),
    visualJudgmentArea(req, va, batch, scene, shot, isLatest));
  return card;
}

/** 需求详情「视觉验收」面板：仅 va != null 时渲染（无场景需求详情页零变化）。
    工具栏（批次选择/显示模式/同步缩放/汇总/刷新/重采）+ 场景卡列表。
    不新增定时器：宿主 #req-visual-card 由既有详情刷新节奏原地更新 */
function visualAcceptanceDetailPanel(req, va) {
  if (!va) return null;
  // 详情 DTO 的 visualAcceptance 为摘要桩（planVersion/sceneCount/latestBatchNo/summaryStatus，
  // 后端 requirement-service 加法）：非 null 即有视觉验收，全量数据按需经本域端点拉取后原地重渲染
  if (!va.plan) {
    setTimeout(() => refreshVisualAcceptancePanel(req), 0);
    return panel({
      title: uiText('视觉验收'), class: 'mt',
      sub: uiText("计划 v{0} · {1} 场景 · 结论独立于任务状态，仅人工判定", (va.planVersion || 1), (va.sceneCount || 0)),
      body: [h('div', { class: 'dim', style: 'font-size:13px' }, spinner(), uiText(' 视觉验收加载中…'))],
    });
  }
  const st = visualViewState[req.id] || (visualViewState[req.id] = { batchId: null, mode: 'fit', zoom: 100 });
  const batches = va.batches || [];
  const plan = va.plan || {};
  const items = plan.items || [];
  const summary = va.summary || {};
  const sumMeta = VISUAL_SUMMARY_META[summary.status] || VISUAL_SUMMARY_META.pending;

  // 当前批次：记忆选择优先，回落最新批次。
  // REQ-2026-1526 走查发现既有隐患：后端按 batch_no DESC 返回（最新在前），旧兜底取数组末位
  // 会落到最旧批次——改为按批号取最新（单批次行为不变；多批次默认聚焦最新批次，
  // 与 evidenceStage「pending_review 仅最新批次」语义及本函数「回落最新批次」注释意图一致）
  const latestNo = summary.latestBatchNo != null ? summary.latestBatchNo
    : (batches.length ? Math.max(...batches.map(b => b.batchNo)) : null);
  let batch = batches.find(b => b.id === st.batchId) || batches.find(b => b.batchNo === latestNo) || batches[0] || null;
  if (batch) st.batchId = batch.id;
  const isLatest = !!batch && (latestNo == null || batch.batchNo === latestNo);

  /* ---------- 工具栏 ---------- */
  // REQ-2026-1526（§5.2）：批次选项/徽标改用证据四阶段（后端 evidenceStage 优先，前端镜像兜底推导），
  // 纠正「awaiting_capture 无论有无 lastError 均显示等待采集」的阶段失真
  const batchSel = batches.length ? select({
    options: batches.map(b => {
      const bLatest = latestNo == null || b.batchNo === latestNo;
      const sm = VISUAL_EVIDENCE_STAGE_META[visualEvidenceStage(b, bLatest, summary.status)];
      return { value: String(b.id), label: 'b' + b.batchNo + ' · ' + sm.label + (b.capturedAt ? ' · ' + fmtReqTime(b.capturedAt) : '') };
    }),
    value: batch ? String(batch.id) : '',
    onChange: v => {
      st.batchId = Number(v);
      renderCards();
    },
  }) : null;
  if (batchSel) batchSel.setAttribute('aria-label', uiText('选择采集批次'));
  // 当前批次状态徽标（选择器旁，随批次切换更新；原生 option 无法承载徽标，故外置）
  const batchBadgeHost = h('span', { style: 'display:inline-flex' });

  // 显示模式三态按钮（等比适配默认 / 原尺寸 / 同步缩放 25%–200%）
  const cardsHost = h('div', { 'data-vis-mode': st.mode, 'data-vis-zoom': String(st.zoom) });
  const zoomLabel = h('span', { class: 'mono', style: 'font-size:12px;color:var(--ink2);width:44px' }, st.zoom + '%');
  const zoomSlider = h('input', {
    type: 'range', min: '25', max: '200', step: '5', value: String(st.zoom),
    'aria-label': uiText('同步缩放倍率（25%–200%）'),
    style: 'width:140px;accent-color:var(--cyan)' + (st.mode === 'sync' ? '' : ';display:none'),
  });
  zoomSlider.addEventListener('input', () => {
    st.zoom = Number(zoomSlider.value);
    zoomLabel.textContent = st.zoom + '%';
    cardsHost.dataset.visZoom = String(st.zoom);
    applyVisualSizing(cardsHost);
  });
  const MODES = [['fit', uiText('等比适配')], ['natural', uiText('原尺寸')], ['sync', uiText('同步缩放')]];
  // ICON-01（I111/I113）：等比适配 hd-fit / 同步缩放 hd-dependency；原尺寸（I112）保留文字不加图
  const MODE_ICON = { fit: 'hd-fit', sync: 'hd-dependency' };
  const modeBtns = MODES.map(([key, label]) => h('button', {
    class: 'btn sm', type: 'button', 'aria-pressed': String(st.mode === key),
    style: st.mode === key ? 'border-color:var(--cyan);color:var(--cyan)' : '',
    onclick: () => {
      st.mode = key;
      cardsHost.dataset.visMode = key;
      zoomSlider.style.display = key === 'sync' ? '' : 'none';
      modeBtns.forEach((b, i) => {
        const active = MODES[i][0] === key;
        b.setAttribute('aria-pressed', String(active));
        b.style.borderColor = active ? 'var(--cyan)' : '';
        b.style.color = active ? 'var(--cyan)' : '';
      });
      applyVisualSizing(cardsHost);
    },
  }, MODE_ICON[key] ? icon(MODE_ICON[key], 16) : null, label));

  const toolbar = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap' },
    batchSel,
    batchBadgeHost,
    h('span', { style: 'display:inline-flex;gap:6px;align-items:center' }, ...modeBtns),
    zoomSlider, zoomLabel,
    h('span', { class: 'spacer' }),
    badge(sumMeta.label, sumMeta.tone),
    h('span', { class: 'dim', style: 'font-size:12px' },
      uiText("必验 {0}/{1} 通过", (summary.requiredPassed || 0), (summary.requiredTotal || 0))),
    h('button', { class: 'btn sm', type: 'button', title: uiText('重新拉取视觉验收数据（采集入库后查看）'),
      onclick: () => refreshVisualAcceptancePanel(req, { manual: true }) }, icon('hd-refresh', 16), uiText('刷新')),
    // REQ-2026-1526（§5.5）：补建/调整场景入口（developer+；done 需求亦显示，REQ-2026-1740：online 并入 done——
    // 补建端点不走 editLock 状态白名单，仅活跃队列拦截，后端 422 为最终权威）
    va.canRequestCapture ? h('button', {
      class: 'btn sm', type: 'button',
      title: uiText('冻结新的场景快照版本（已完成需求亦可补建；不修改需求业务字段、不创建开发任务）'),
      onclick: () => openVisualSupplementModal(req, va),
    }, icon('hd-edit', 16), uiText('补建/调整场景')) : null,
    va.canRequestCapture ? h('button', {
      class: 'btn sm primary', type: 'button',
      title: uiText('登记采集批次，由 QA 在验证环境采集真实截图（不创建任何开发任务）'),
      onclick: () => openVisualCaptureModal(req, va),
    }, icon('hd-capture', 16), batches.length ? uiText('重采') : uiText('请求采集')) : null);

  /* ---------- 场景卡列表（批次切换原地重建；先撤销旧图 objectURL） ---------- */
  function renderCards() {
    batch = batches.find(b => b.id === st.batchId) || batches.find(b => b.batchNo === latestNo) || batches[0] || null;
    const curLatest = latestNo == null || (batch && batch.batchNo === latestNo);
    // 批次证据阶段徽标随选择更新（REQ-2026-1526 §5.2：等待采集/已回传·校验未通过/已入库/人工评审待验收）
    batchBadgeHost.replaceChildren();
    if (batch) {
      const sm = VISUAL_EVIDENCE_STAGE_META[visualEvidenceStage(batch, curLatest, summary.status)];
      batchBadgeHost.append(badge(sm.label, sm.tone));
    }
    revokeVisualImages(cardsHost);
    cardsHost.replaceChildren();
    if (!batch) {
      cardsHost.append(h('div', { class: 'dim', style: 'font-size:13px;padding:14px 0 0' },
        uiText('暂无采集批次。派发团队任务后自动创建首批采集，或点击右上角「请求采集」登记。')));
      // 场景定义仍逐卡展示（左基准右等待占位），便于派发前核对场景配置
      items.forEach(scene => cardsHost.append(visualSceneCard(req, va, null, scene, null, false)));
      return;
    }
    // 批次级异常（租约占用/版本不匹配）红色横幅明示
    if (batch.anomaly) {
      cardsHost.append(visualAnomalyBanner(visualAnomalyText(batch.anomaly, visualBatchAnomalyCtx(batch))));
    }
    if (!curLatest) {
      cardsHost.append(h('div', { class: 'hint', style: 'margin-top:10px;color:var(--amber)' },
        uiText("历史批次 b{0}（只读）——已存在更新批次 b{1}，判定请在最新批次上进行；旧结论原样保留可查。", batch.batchNo, latestNo)));
    }
    // REQ-2026-1526（§5.2）：按证据四阶段区分展示——returned_invalid 红色横幅 + 字段级错误 + 修复入口；
    // awaiting 等待采集提示；pending_review 明示人工判定前维持待验收（0/2 语义，任务完成不改结论）
    const stage = visualEvidenceStage(batch, curLatest, summary.status);
    if (stage === 'returned_invalid') {
      cardsHost.append(visualReturnedInvalidBlock(req, va, batch));
    } else if (stage === 'awaiting') {
      cardsHost.append(h('div', { class: 'hint', style: 'margin-top:10px' },
        uiText("批次 b{0} 等待 QA 采集（请求人 {1} · {2}）。采集入库后点「刷新」查看。", batch.batchNo, (batch.requestedBy || '—'), fmtReqTime(batch.createdAt))));
    } else if (stage === 'pending_review') {
      cardsHost.append(h('div', { class: 'hint', style: 'margin-top:10px' },
        uiText("批次 b{0} 已入库，等待人工评审——必验场景全部通过前维持待验收；任务完成不改变视觉结论。", batch.batchNo)));
    }
    const scenes = visualBatchScenes(va, batch);
    if (!scenes.length) {
      cardsHost.append(h('div', { class: 'dim', style: 'font-size:13px;padding:14px 0' }, uiText('本批次暂无场景记录。')));
      return;
    }
    scenes.forEach(({ scene, shot }) => cardsHost.append(visualSceneCard(req, va, batch, scene, shot, curLatest)));
  }
  renderCards();

  /* 四阶段说明条（REQ-2026-1526 §5.2）：采集 → 上传 → 入库 → 人工评审，结论独立于任务状态 */
  const stageArrow = () => h('span', { class: 'dim', 'aria-hidden': 'true' }, '→');
  const stageStrip = h('div', { class: 'hint', style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:10px;line-height:1.8' },
    h('span', null, uiText('证据四阶段：')),
    badge(VISUAL_EVIDENCE_STAGE_META.awaiting.label, 'gray'), stageArrow(),
    badge(VISUAL_EVIDENCE_STAGE_META.returned_invalid.label, 'red'), stageArrow(),
    badge(VISUAL_EVIDENCE_STAGE_META.ingested.label, 'green'), stageArrow(),
    badge(VISUAL_EVIDENCE_STAGE_META.pending_review.label, 'amber'),
    h('span', { class: 'dim' }, uiText('（采集→上传→入库→人工评审；任务完成不改变视觉结论）')));

  return panel({
    title: uiText('视觉验收'), class: 'mt',
    sub: uiText("计划 v{0} · {1} 场景 · {2} 批次 · 结论独立于任务状态，仅人工判定", (plan.version || 1), items.length, batches.length),
    body: [
      stageStrip,
      toolbar,
      va.leaseWarning ? h('div', { class: 'hint', style: 'margin-top:8px;color:var(--amber)' }, va.leaseWarning) : null,
      cardsHost,
    ],
  });
}

/** 原地刷新面板（手动刷新/签署/重采后/既有轮询节奏共用）：
    重拉 GET visual-acceptance → 撤销旧图 → 重建宿主内容；
    manual=true 时失败 toast 提示，轮询驱动失败静默（下一周期重试） */
async function refreshVisualAcceptancePanel(req, opts) {
  const host = document.getElementById('req-visual-card');
  if (!host || !host.isConnected) return;
  try {
    const r = await API.getVisualAcceptance(req.id);
    if (!host.isConnected) return;
    revokeVisualImages(host);
    host.replaceChildren();
    const p = visualAcceptanceDetailPanel(req, r.visualAcceptance);
    if (p) host.append(p);
  } catch (e) {
    if (opts && opts.manual) { toast(uiText("视觉验收刷新失败：{0}", e.message), 'red'); return; }
    // 初次加载失败（占位 spinner 态）：明示可重试错误，不留死 spinner；已有完整面板时静默（下一周期重试）
    if (host.isConnected && host.querySelector('.panel-b .spin')) {
      revokeVisualImages(host);
      host.replaceChildren(panel({
        title: uiText('视觉验收'), class: 'mt',
        body: [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7' },
          uiText("视觉验收加载失败：{0} ", e.message),
          h('button', { class: 'btn sm', type: 'button', onclick: () => refreshVisualAcceptancePanel(req, { manual: true }) }, uiText('重试')))],
      }));
    }
  }
}

/* ==================== 创建/编辑弹窗「验收场景」可折叠区（设计 §8.2/§9.4） ==================== */

/** 自动路由合成（theme/state/inject/seed → /visual-lab/ 查询参数；手动改路由后不再自动覆盖） */
function visualAutoRoute(theme, pageState, inject, seed) {
  return '/visual-lab/?theme=' + theme + '&state=' + pageState + '&inject=' + inject + '&seed=' + seed;
}
/** 真实首页业务路由合成（REQ-2026-1526 §5.1）：/#/dashboard?theme=dark|light——
    capture-only 主题覆盖参数区分深/浅两场景（主应用 render() 消费，不写 localStorage）；
    前缀仍匹配白名单 /#/dashboard，场景对齐按完整 route 精确比对 */
function visualBusinessRoute(theme) {
  return '/#/dashboard?theme=' + theme;
}
/** 从 DTO assets（bound 集清单）提取可选基准位图（purpose=design/prototype 且已验证位图） */
function visualBitmapOptionsFromAssets(assets) {
  const items = (assets && assets.items) || [];
  return items
    .filter(it => VISUAL_BITMAP_MIMES.indexOf(it.mime) >= 0 && VISUAL_BASELINE_PURPOSES.indexOf(it.purpose) >= 0)
    .map(it => ({ assetId: it.assetId, name: it.name, version: it.version }));
}

/** 可选「验收场景」区（创建/编辑复用）。
 *  opts: {
 *    mode: 'create'|'edit',
 *    projectId, requirementId,
 *    assetZone,                 create 模式：设计资料区引用（基准选择器列其已上传位图）
 *    visualAcceptance,          edit 模式详情 DTO 字段：对象=已有 plan（预填）；null=无；undefined=组件自行拉详情
 *    assets,                    edit 模式详情 DTO assets（基准选择器数据源）
 *    disabled: { reason }|null  edit 锁定（reqEditLock）时整区禁用并展示原因
 *  }
 *  返回 { el, validate, value, patchValue, isLoading, destroy }：
 *    validate()    前端预检（镜像后端 zod 口径，服务端仍是权威）；通过返回 null，否则中文错误
 *    value()       场景提交体数组（§4.1 形态；空数组 = 无场景）
 *    patchValue()  edit 三态：undefined=缺省保持 / 数组=全量替换 / []=清除（仅用户动过才提交）
 *    isLoading()   edit 预填拉取中（提交守卫）
 *    destroy()     释放内部状态（幂等） */
function visualScenesZone(opts) {
  opts = opts || {};
  const mode = opts.mode === 'edit' ? 'edit' : 'create';
  const disabled = opts.disabled || null;
  const requirementId = opts.requirementId || null;

  let rows = [];               // 场景行（DOM 之外唯一状态源）
  let rowSeq = 0;
  let destroyed = false;
  let touched = false;         // 本次会话是否发生过编辑（edit 三态判定）
  let initialHasPlan = false;  // 打开时是否已有 plan（区分「清除」与「从未配置」）
  let loading = false;
  let loadHint = '';
  let expanded = false;
  let bitmapAssets = [];       // 基准候选（bound 集内位图及版本）
  // REQ-2026-1526（§5.1）：验证环境入口（含部署前缀，来自详情 DTO verifyBaseUrl）——最终路径预览用；
  // 未配置/创建模式无 DTO → null，预览降级为「以验证环境实测为准」提示，不造值
  let verifyBaseUrl = opts.verifyBaseUrl || null;

  /* ---------- DOM 骨架（div.f[role=group]，同资料区范式；默认收起） ---------- */
  const chev = icon('chevron', 15);
  chev.style.cssText = 'transition:transform .18s';
  const toggleLabel = h('span', null, uiText('展开'));
  const toggleBtn = h('button', { class: 'btn sm', type: 'button', 'aria-expanded': 'false',
    onclick: () => setExpanded(!expanded) }, chev, toggleLabel);
  const countBadge = badge(uiText('0 场景'), 'gray');
  const addBtn = h('button', { class: 'btn sm', type: 'button', disabled: disabled ? true : null },
    icon('hd-new-task', 16), uiText('添加场景'));
  addBtn.addEventListener('click', () => addScene());
  const rowsHost = h('div', { 'aria-live': 'polite' });
  const body = h('div', { style: 'display:none;margin-top:10px' }, rowsHost);
  const lockHint = disabled
    ? h('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' }, disabled.reason)
    : null;
  const el = h('div', { class: 'f', role: 'group', 'aria-label': uiText('验收场景') },
    h('span', { class: 'fl' }, uiText('验收场景（可选）')),
    h('div', { style: 'display:flex;gap:8px;align-items:center' },
      toggleBtn, countBadge, h('span', { class: 'spacer' }), addBtn),
    h('div', { class: 'hint', style: 'margin-top:5px' },
      uiText("为位图资料配置验收场景（最多 {0} 个），保存即冻结快照；缺基准图的场景只能留证，不能判为通过。业务场景默认选择真实首页（产线总览）；测试页仅限样例验证，不得充当业务页面证据。", VISUAL_MAX_SCENES)),
    body,
    lockHint);

  function setExpanded(v) {
    expanded = v;
    body.style.display = v ? '' : 'none';
    toggleBtn.setAttribute('aria-expanded', String(v));
    chev.style.transform = v ? 'rotate(180deg)' : '';
    toggleLabel.textContent = v ? uiText('收起') : uiText('展开');
    if (v) { refreshBitmapAssets(); renderRows(); }
  }

  /* ---------- 基准候选刷新（create：资料区已上传位图；edit：bound 集清单） ---------- */
  function refreshBitmapAssets() {
    if (mode === 'create') {
      const done = (opts.assetZone && typeof opts.assetZone.doneAssets === 'function') ? opts.assetZone.doneAssets() : [];
      bitmapAssets = done
        .filter(a => VISUAL_BITMAP_MIMES.indexOf(a.mime) >= 0 && VISUAL_BASELINE_PURPOSES.indexOf(a.purpose) >= 0)
        .map(a => ({ assetId: a.assetId, name: a.name, version: a.version }));
    }
    // edit 模式候选在 prefill 时从 DTO assets 提取，此处不覆盖
  }

  /* ---------- 场景行 ---------- */
  function newRow() {
    const n = rows.length + 1;
    return {
      key: ++rowSeq, sceneKey: 'scene-' + n, name: '',
      baselineAssetId: null, baselineVersion: null,
      // REQ-2026-1526（§5.1）：页面选择器默认「产线总览首页（业务页面）」——纠正旧默认测试路由；
      // 测试页（page:'sample'）保留但明确标注样例验证专用
      page: 'business',
      theme: 'dark', pageState: 'default', inject: 'none', seed: 42,
      route: visualBusinessRoute('dark'), routeTouched: false,
      width: 1440, height: 1050, scale: 2,
      readyKind: 'selector', readyTarget: '[data-visual-ready="true"]', readyTimeout: VISUAL_READY_TIMEOUT_DEFAULT,
      required: true,
    };
  }
  function addScene() {
    if (destroyed || disabled || rows.length >= VISUAL_MAX_SCENES) return;
    rows.push(newRow());
    touched = true;
    if (!expanded) setExpanded(true);
    renderRows();
  }
  function removeScene(r) {
    rows = rows.filter(x => x !== r);
    touched = true;
    renderRows();
  }
  function markTouched() { touched = true; }

  /** 紧凑表单格（label + 控件；网格布局内使用） */
  function cell(label, control, span2) {
    return h('label', { class: 'f', style: 'margin:0' + (span2 ? ';grid-column:span 2' : '') },
      h('span', { class: 'fl', style: 'font-size:12px' }, label), control);
  }

  /** 单场景编辑器（输入直接写回行模型，不整表重绘，避免焦点丢失） */
  function sceneEditor(r, idx) {
    const nameIn = input({ placeholder: uiText('例如：深色主题·默认数据'), value: r.name, disabled: disabled ? true : null });
    nameIn.addEventListener('input', () => { r.name = nameIn.value; markTouched(); });
    const keyIn = input({ placeholder: uiText('scene-key（小写字母/数字/短横线）'), value: r.sceneKey, disabled: disabled ? true : null });
    keyIn.classList.add('mono');
    keyIn.addEventListener('input', () => { r.sceneKey = keyIn.value.trim(); markTouched(); });

    // 基准选择器：只列 bound 集内位图及版本；聚焦时刷新候选（资料区可能刚完成上传）
    const baselineSel = select({
      options: baselineOptions(), value: r.baselineAssetId ? String(r.baselineAssetId) : '',
      disabled: disabled ? true : null,
      onChange: v => {
        const a = bitmapAssets.find(x => String(x.assetId) === v) || null;
        r.baselineAssetId = a ? a.assetId : null;
        r.baselineVersion = a ? a.version : null;
        markTouched();
      },
    });
    baselineSel.setAttribute('aria-label', uiText("场景「{0}」的基准图", (r.name || r.sceneKey)));
    baselineSel.addEventListener('focus', () => {
      refreshBitmapAssets();
      const cur = baselineSel.value;
      baselineSel.replaceChildren(...baselineOptions().map(o =>
        h('option', { value: o.value, selected: o.value === cur ? '' : null }, o.label)));
    });

    // REQ-2026-1526（§5.1）：页面选择器——业务页面（真实首页 /#/dashboard）为默认；
    // 测试页（/visual-lab/）保留但明确标注「样例验证专用，不得充当业务页面证据」
    const pageSel = select({
      options: [
        { value: 'business', label: uiText('产线总览首页（业务页面）') },
        { value: 'sample', label: uiText('视觉验收测试页（样例验证专用）') },
      ],
      value: r.page, disabled: disabled ? true : null,
      onChange: v => {
        r.page = v;
        if (v === 'business') r.pageState = 'default'; // 业务页面无 state 参数，固定 default
        applyPageVisibility();
        syncRoute();
        markTouched();
      },
    });
    pageSel.setAttribute('aria-label', uiText("场景「{0}」的页面", (r.name || r.sceneKey)));
    const sampleHint = h('div', { class: 'hint', style: 'grid-column:span 2;color:var(--amber);line-height:1.7' },
      uiText('测试页·样例验证专用，不得充当业务页面证据（业务场景请选择「产线总览首页」）。'));

    const themeSel = select({ options: [{ value: 'dark', label: uiText('深色') }, { value: 'light', label: uiText('浅色') }],
      value: r.theme, disabled: disabled ? true : null,
      onChange: v => { r.theme = v; syncRoute(); markTouched(); } });
    const stateSel = select({ options: VISUAL_PAGE_STATES.map(s => ({ value: s, label: s })),
      value: r.pageState, disabled: disabled ? true : null,
      onChange: v => { r.pageState = v; syncRoute(); markTouched(); } });
    const injectSel = select({ options: [{ value: 'none', label: uiText('无注入') }, { value: 'button-offset', label: uiText('按钮偏移缺陷') }],
      value: r.inject, disabled: disabled ? true : null,
      onChange: v => { r.inject = v; syncRoute(); markTouched(); } });
    const seedIn = input({ type: 'number', value: String(r.seed), disabled: disabled ? true : null });
    seedIn.addEventListener('input', () => { r.seed = parseInt(seedIn.value, 10) || 0; syncRoute(); markTouched(); });
    // 页面状态/缺陷注入/数据种子仅测试页有意义：业务页面隐藏（§5.1）
    const stateCell = cell(uiText('页面状态'), stateSel);
    const injectCell = cell(uiText('缺陷注入（仅测试页）'), injectSel);
    const seedCell = cell(uiText('数据种子'), seedIn);
    function applyPageVisibility() {
      const sample = r.page === 'sample';
      stateCell.style.display = sample ? '' : 'none';
      injectCell.style.display = sample ? '' : 'none';
      seedCell.style.display = sample ? '' : 'none';
      sampleHint.style.display = sample ? '' : 'none';
    }

    const routeIn = input({ placeholder: uiText('/#/dashboard?theme=dark 或 /visual-lab/?theme=dark&state=default&inject=none&seed=42'), value: r.route, disabled: disabled ? true : null });
    routeIn.classList.add('mono');
    routeIn.addEventListener('input', () => { r.route = routeIn.value.trim(); r.routeTouched = true; updatePreview(); markTouched(); });
    function syncRoute() {
      if (!r.routeTouched) {
        r.route = r.page === 'sample'
          ? visualAutoRoute(r.theme, r.pageState, r.inject, r.seed)
          : visualBusinessRoute(r.theme);
        routeIn.value = r.route;
      }
      updatePreview();
    }

    // REQ-2026-1526（§5.1）：最终路径预览 = 验证环境入口（已含部署前缀 /lightout）+ 路由，直接拼接不重复加前缀；
    // 入口未配置 → 降级提示，不造值；注明以验证环境实测为准
    const previewRow = h('div', { class: 'hint', style: 'grid-column:span 2;line-height:1.7;word-break:break-all' });
    function updatePreview() {
      previewRow.replaceChildren();
      if (verifyBaseUrl) {
        previewRow.append(uiText('最终路径（以验证环境实测为准）：'), h('span', { class: 'mono' }, verifyBaseUrl + r.route));
        previewRow.title = uiText('验证环境入口 + 部署前缀（/lightout）+ 路由；入口已含前缀，避免重复拼接');
      } else {
        previewRow.append(uiText('验证入口未配置，最终以验证环境实测为准（入口+部署前缀+路由）'));
      }
    }
    applyPageVisibility();
    updatePreview();

    const widthIn = input({ type: 'number', value: String(r.width), disabled: disabled ? true : null });
    widthIn.addEventListener('input', () => { r.width = parseInt(widthIn.value, 10) || 0; markTouched(); });
    const heightIn = input({ type: 'number', value: String(r.height), disabled: disabled ? true : null });
    heightIn.addEventListener('input', () => { r.height = parseInt(heightIn.value, 10) || 0; markTouched(); });
    const scaleOpts = [];
    for (let s = VISUAL_SCALE_MIN; s <= VISUAL_SCALE_MAX + 1e-9; s += VISUAL_SCALE_STEP) {
      scaleOpts.push({ value: String(s), label: '×' + s });
    }
    const scaleSel = select({ options: scaleOpts, value: String(r.scale), disabled: disabled ? true : null,
      onChange: v => { r.scale = Number(v); markTouched(); } });
    const readyKindSel = select({ options: [{ value: 'selector', label: uiText('等待选择器') }, { value: 'flag', label: uiText('window 标志位') }],
      value: r.readyKind, disabled: disabled ? true : null,
      onChange: v => { r.readyKind = v; markTouched(); } });
    const readyTargetIn = input({ value: r.readyTarget, disabled: disabled ? true : null });
    readyTargetIn.classList.add('mono');
    readyTargetIn.addEventListener('input', () => { r.readyTarget = readyTargetIn.value; markTouched(); });
    const timeoutIn = input({ type: 'number', value: String(r.readyTimeout), disabled: disabled ? true : null });
    timeoutIn.addEventListener('input', () => { r.readyTimeout = parseInt(timeoutIn.value, 10) || 0; markTouched(); });

    const reqCheck = h('input', { type: 'checkbox', disabled: disabled ? true : null });
    reqCheck.checked = !!r.required;
    reqCheck.addEventListener('change', () => { r.required = reqCheck.checked; markTouched(); });

    const delBtn = h('button', { class: 'btn sm', type: 'button', title: uiText('删除该场景'),
      disabled: disabled ? true : null, onclick: () => removeScene(r) }, icon('hd-trash', 16), uiText('删除'));

    return h('div', { style: 'border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-top:10px;background:var(--bg1)' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:8px' },
        h('span', { style: 'font-weight:600;font-size:13px' }, uiText("场景 {0}", (idx + 1))),
        h('span', { class: 'spacer' }), delBtn),
      h('div', { style: 'display:grid;grid-template-columns:1fr 1fr;gap:8px 12px' },
        cell(uiText('场景名称'), nameIn),
        cell(uiText('场景键（保存后不可改）'), keyIn),
        cell(uiText('基准图（可选）'), baselineSel),
        cell(uiText('页面'), pageSel),
        cell(uiText('主题'), themeSel),
        sampleHint,
        stateCell,
        injectCell,
        seedCell,
        cell(uiText('就绪超时（ms）'), timeoutIn),
        cell(uiText('验证环境内相对路由（手动修改后不再自动合成）'), routeIn, true),
        previewRow,
        cell(uiText('视口宽（320–3840）'), widthIn),
        cell(uiText('视口高（240–2160）'), heightIn),
        cell(uiText('像素倍率'), scaleSel),
        cell(uiText('就绪方式'), readyKindSel),
        cell(uiText('就绪目标（选择器 / 标志位名）'), readyTargetIn, true),
        h('label', { style: 'grid-column:span 2;display:inline-flex;align-items:center;gap:7px;font-size:12.5px;color:var(--ink2);cursor:pointer' },
          reqCheck, uiText('必验场景（全部必验场景通过，视觉汇总才通过）'))));
  }

  function baselineOptions() {
    return [{ value: '', label: uiText('无基准（只能留证，不能判为通过）') }]
      .concat(bitmapAssets.map(a => ({ value: String(a.assetId), label: a.name + '（v' + a.version + '）' })));
  }

  function renderRows() {
    if (destroyed) return;
    countBadge.textContent = uiText("{0} 场景", rows.length);
    addBtn.disabled = !!disabled || destroyed || rows.length >= VISUAL_MAX_SCENES;
    addBtn.title = rows.length >= VISUAL_MAX_SCENES ? uiText("已达 {0} 个场景上限", VISUAL_MAX_SCENES) : uiText('添加验收场景');
    rowsHost.replaceChildren();
    if (loading) rowsHost.append(h('div', { class: 'hint', style: 'margin-top:6px' }, spinner(), uiText(' 验收场景加载中…')));
    if (loadHint) rowsHost.append(h('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' }, loadHint));
    if (!rows.length && !loading) {
      rowsHost.append(h('div', { class: 'hint', style: 'margin-top:6px' },
        mode === 'edit' && initialHasPlan
          ? uiText('当前无场景——保存后将清除视觉验收（历史批次与判定保留可查）。')
          : uiText('尚未配置场景。添加场景后随需求保存冻结为验收计划；不配置则需求无视觉验收（行为与现状一致）。')));
    }
    if (!bitmapAssets.length && rows.length) {
      rowsHost.append(h('div', { class: 'hint', style: 'margin-top:6px' },
        uiText('暂无可选基准位图：请先在上方「设计资料」区上传 PNG/JPEG/WebP（用途为设计稿/原型）。')));
    }
    rows.forEach((r, i) => rowsHost.append(sceneEditor(r, i)));
  }

  /* ---------- edit 预填（plan.items → 行模型；未携带 DTO 时自行拉取） ---------- */
  function rowFromItem(it) {
    const r = newRow();
    r.sceneKey = it.sceneKey; r.name = it.name || '';
    r.baselineAssetId = it.baseline ? it.baseline.assetId : null;
    r.baselineVersion = it.baseline ? it.baseline.assetVersion : null;
    r.theme = it.theme === 'light' ? 'light' : 'dark';
    r.pageState = it.pageState || 'default';
    r.route = it.route || '';
    r.width = it.viewport ? it.viewport.width : 1440;
    r.height = it.viewport ? it.viewport.height : 1050;
    r.scale = Number(it.scale) || 2;
    r.readyKind = it.ready && it.ready.kind === 'flag' ? 'flag' : 'selector';
    r.readyTarget = (it.ready && it.ready.target) || '[data-visual-ready="true"]';
    r.readyTimeout = (it.ready && it.ready.timeoutMs) || VISUAL_READY_TIMEOUT_DEFAULT;
    r.required = it.required !== false;
    // 从路由查询参数还原注入/种子控件；路由与自动合成不一致视为手动路由（不再自动覆盖）
    try {
      const q = new URLSearchParams(String(r.route).split('?')[1] || '');
      r.inject = q.get('inject') === 'button-offset' ? 'button-offset' : 'none';
      const sd = parseInt(q.get('seed'), 10);
      r.seed = Number.isFinite(sd) ? sd : 42;
    } catch (e) { r.inject = 'none'; r.seed = 42; }
    // REQ-2026-1526（§5.1）：由路由还原页面类别；业务路由按 theme 合成比对、测试路由按全参数合成比对，
    // 其余（手动路由）routeTouched=true 不再自动覆盖
    r.page = String(r.route).startsWith('/visual-lab/') ? 'sample' : 'business';
    const autoRoute = r.page === 'sample'
      ? visualAutoRoute(r.theme, r.pageState, r.inject, r.seed)
      : visualBusinessRoute(r.theme);
    r.routeTouched = r.route !== autoRoute;
    return r;
  }
  function prefill(va, assets) {
    if (destroyed) return;
    const items = (va && va.plan && va.plan.items) || [];
    initialHasPlan = items.length > 0;
    rows = items.map(rowFromItem);
    bitmapAssets = visualBitmapOptionsFromAssets(assets);
    // REQ-2026-1526（§5.1）：详情 DTO 携带验证入口时更新预览基地址（自拉全量 plan 路径同样生效）
    if (va && va.verifyBaseUrl) verifyBaseUrl = va.verifyBaseUrl;
    renderRows();
  }
  if (mode === 'edit') {
    if (opts.visualAcceptance === null) {
      // 详情 DTO 明确无视觉验收（null）：无需拉取，基准候选取调用方携带的 assets
      prefill(null, opts.assets || null);
    } else if ((opts.visualAcceptance && opts.visualAcceptance.plan) || !requirementId) {
      // 调用方携带全量 plan（夹具/未来 DTO 扩展）直接使用
      prefill(opts.visualAcceptance || null, opts.assets || null);
    } else {
      // 详情 DTO 为摘要桩（planVersion/sceneCount）或未携带：自拉全量 plan + bound 清单
      // （列表「修改」入口 local=null 同路径；失败仅提示，不阻塞五字段编辑）
      loading = true;
      renderRows();
      Promise.all([API.getRequirement(requirementId), API.getVisualAcceptance(requirementId)])
        .then(([d, v]) => { if (!destroyed) { loading = false; loadHint = ''; prefill(v && v.visualAcceptance, d && d.assets); } })
        .catch(() => { if (!destroyed) { loading = false; loadHint = uiText('验收场景预填加载失败，可关闭弹窗后重试'); renderRows(); } });
    }
  }
  renderRows();

  /* ---------- 提交体与预检 ---------- */
  function value() {
    return rows.map(r => ({
      sceneKey: r.sceneKey,
      name: String(r.name || '').trim(),
      baseline: r.baselineAssetId ? { assetId: r.baselineAssetId, assetVersion: r.baselineVersion } : null,
      route: r.route,
      theme: r.theme,
      pageState: r.pageState,
      viewport: { width: Number(r.width), height: Number(r.height) },
      scale: Number(r.scale),
      ready: { kind: r.readyKind, target: r.readyTarget, timeoutMs: Number(r.readyTimeout) },
      required: !!r.required,
    }));
  }
  function validate() {
    if (loading) return uiText('验收场景加载中，请稍候再试');
    if (!rows.length) return null;
    if (rows.length > VISUAL_MAX_SCENES) return uiText("验收场景最多 {0} 个", VISUAL_MAX_SCENES);
    const keys = new Set();
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const tag = uiText("场景 {0}{1}", (i + 1), (String(r.name || '').trim() ? '（' + String(r.name).trim() + '）' : ''));
      if (!VISUAL_SCENE_KEY_RE.test(r.sceneKey)) return uiText("{0}：场景键须为小写字母/数字/短横线（≤32 字符，首位为字母或数字）", tag);
      if (keys.has(r.sceneKey)) return uiText("{0}：场景键「{1}」重复", tag, r.sceneKey);
      keys.add(r.sceneKey);
      const name = String(r.name || '').trim();
      if (!name) return uiText("{0}：场景名称不能为空", tag);
      if (name.length > VISUAL_SCENE_NAME_MAX) return uiText("{0}：场景名称不能超过 {1} 字符", tag, VISUAL_SCENE_NAME_MAX);
      const route = String(r.route || '');
      if (!route || !route.startsWith('/') || route.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(route)) {
        return uiText("{0}：路由必须是验证环境内相对路径", tag);
      }
      if (!VISUAL_ROUTE_ALLOWLIST.some(p => route.startsWith(p))) {
        return uiText("{0}：仅允许白名单路由：真实首页 /#/dashboard 或隔离测试页 /visual-lab/", tag);
      }
      if (!Number.isInteger(Number(r.width)) || r.width < VISUAL_VIEWPORT_MIN_W || r.width > VISUAL_VIEWPORT_MAX_W) {
        return uiText("{0}：视口宽须为 {1}–{2} 的整数", tag, VISUAL_VIEWPORT_MIN_W, VISUAL_VIEWPORT_MAX_W);
      }
      if (!Number.isInteger(Number(r.height)) || r.height < VISUAL_VIEWPORT_MIN_H || r.height > VISUAL_VIEWPORT_MAX_H) {
        return uiText("{0}：视口高须为 {1}–{2} 的整数", tag, VISUAL_VIEWPORT_MIN_H, VISUAL_VIEWPORT_MAX_H);
      }
      const scale = Number(r.scale);
      if (!(scale >= VISUAL_SCALE_MIN && scale <= VISUAL_SCALE_MAX) || Math.abs(scale / VISUAL_SCALE_STEP - Math.round(scale / VISUAL_SCALE_STEP)) > 1e-9) {
        return uiText("{0}：像素倍率须为 {1}–{2}（步长 {3}）", tag, VISUAL_SCALE_MIN, VISUAL_SCALE_MAX, VISUAL_SCALE_STEP);
      }
      const target = String(r.readyTarget || '');
      if (!target || target.length > 200) return uiText("{0}：就绪目标不能为空且不超过 200 字符", tag);
      if (!Number.isInteger(Number(r.readyTimeout)) || r.readyTimeout < VISUAL_READY_TIMEOUT_MIN || r.readyTimeout > VISUAL_READY_TIMEOUT_MAX) {
        return uiText("{0}：就绪超时须为 {1}–{2}ms 的整数", tag, VISUAL_READY_TIMEOUT_MIN, VISUAL_READY_TIMEOUT_MAX);
      }
    }
    return null;
  }

  return {
    el,
    validate,
    value,
    /** edit 三态（设计 §8.2）：锁定/加载中/未动过 → undefined（缺省保持）；
        动过 → 全量数组（空数组 = 清除视觉验收，冻结空清单墓碑版本） */
    patchValue() {
      if (disabled || loading || !touched) return undefined;
      return value();
    },
    isLoading: () => loading,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      rows = [];
    },
  };
}