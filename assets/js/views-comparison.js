/* ============================================================
   REQ-2026-1047 · 任务「改前/改后」对比区块（单兵 agent_task / 团队 AgentTeams 双链路）
   契约唯一来源：docs/design/2026-12-11-req-2026-1047-task-comparison.md
   - 仅消费后端归一化 ComparisonDto：{ type:'ui'|'feature', title, before, after }
   - ui 型：改前/改后截图左右并排，点击放大；缺失/加载失败显示中文占位
   - feature 型：改前/改后说明两栏对照，长文本滚动完整阅读（不截断语义）
   - 无对比数据（含历史存量任务）→ 中文占位，不影响既有状态/耗时/tokens/resultText 展示
   - 不新增任何定时器：团队对比仅在终态整页重绘后一次性拉取，不进入 2.5s 轮询循环
   ============================================================ */

/** 无对比数据统一占位（dim 13px；历史存量任务与未附对比载荷的任务均走此分支） */
function comparisonPlaceholder() {
  return h('div', { class: 'dim', style: 'font-size:13px;margin-top:10px' }, uiText('本次任务未提供改前/改后对比'));
}

/** 对比区块主体：追加在终态任务块最下方；c 非法/缺失时回落占位，绝不抛错 */
function comparisonBlock(c) {
  if (!c || (c.type !== 'ui' && c.type !== 'feature')) return comparisonPlaceholder();
  const isUi = c.type === 'ui';
  return h('div', { style: 'margin-top:12px;padding-top:10px;border-top:1px dashed var(--line)' },
    h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap' },
      icon('hd-compare', 16),
      badge(uiText('改前/改后对比'), 'blue'),
      badge(isUi ? uiText('UI 截图对比') : uiText('功能说明对比'), isUi ? 'cyan' : 'purple'),
      c.title && h('span', { class: 'dim', style: 'font-size:12px' }, c.title)),
    h('div', { style: 'display:flex;gap:12px' },
      comparisonSide(c.before, uiText('改前'), isUi),
      comparisonSide(c.after, uiText('改后'), isUi)));
}

/** 单个对比栏：ui → 截图（点击/回车放大）；feature → 说明文本（滚动完整阅读） */
function comparisonSide(side, label, isUi) {
  const col = h('div', { style: 'flex:1;min-width:0' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, label));
  if (isUi) {
    const image = side && side.kind === 'image' ? (side.image || '') : '';
    if (!image) {
      // 该侧截图缺失（契约允许 image:''）→ 中文占位，不判整个载荷无效
      col.append(h('div', { class: 'dim', style: 'font-size:12.5px;padding:16px 0' }, uiText("未提供{0}截图", label)));
    } else {
      const img = h('img', {
        alt: (side && side.caption) || uiText("{0}截图", label),
        tabindex: '0', role: 'button', 'aria-label': uiText("放大查看{0}截图", label),
        style: 'width:100%;max-height:260px;object-fit:contain;cursor:zoom-in;display:block;border:1px solid var(--line);border-radius:8px;background:var(--control-bg)',
        onclick: () => openComparisonLightbox({ image: img.src, caption: side && side.caption }, label),
        onkeydown: e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            openComparisonLightbox({ image: img.src, caption: side && side.caption }, label);
          }
        },
        onerror: () => comparisonImageFail(img),
      });
      col.append(img);
      loadComparisonImage(img, image);
    }
    if (side && side.caption) {
      col.append(h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px;line-height:1.6' }, side.caption));
    }
  } else {
    const text = side && side.kind === 'text' ? (side.text || '') : '';
    // 长文本不截断语义：height:auto + max-height:320px 滚动完整阅读（覆盖 .log.sm 固定高度）
    col.append(text
      ? h('div', { class: 'log sm', style: 'height:auto;max-height:320px;overflow:auto;white-space:pre-wrap' }, text)
      : h('div', { class: 'dim', style: 'font-size:12.5px;padding:16px 0' }, uiText("未提供{0}说明", label)));
  }
  return col;
}

/** 截图加载失败 → 该栏中文占位（不抛未捕获错误；已创建的 objectURL 一并撤销） */
function comparisonImageFail(img) {
  if (img.dataset.failed) return;
  img.dataset.failed = '1';
  if (img.dataset.objectUrl) {
    try { URL.revokeObjectURL(img.dataset.objectUrl); } catch (e) { /* 撤销失败忽略 */ }
    delete img.dataset.objectUrl;
  }
  img.replaceWith(h('div', { class: 'dim', style: 'font-size:12.5px;padding:16px 0' }, uiText('截图加载失败')));
}

/** 图片加载：data-uri 直接赋 src；/api/ 代理路径走 Bearer blob 通道（<img> 标签无法携带 Authorization 头）。
    失败 → 该栏「截图加载失败」占位；宿主已重绘（img 脱离文档）→ 撤销 objectURL 并放弃写入 */
async function loadComparisonImage(img, src) {
  try {
    if (src.startsWith('data:')) { img.src = src; return; }
    const url = await API.fetchComparisonImage(src);
    if (!img.isConnected) { URL.revokeObjectURL(url); return; }
    img.dataset.objectUrl = url;
    img.src = url;
  } catch (e) {
    comparisonImageFail(img);
  }
}

/** 点击放大灯箱：复用 modal()（footer 显式「关闭」按钮）；
    大图复用已加载的 objectURL/data-uri（side.image 为可显示 src），不重复请求；
    未新建 objectURL 副本，关闭时无需撤销（缩略图宿主重绘时统一撤销） */
function openComparisonLightbox(side, label) {
  const src = side && side.image;
  const m = modal({
    title: [icon('hd-expand', 16), uiText("{0}截图 · 放大查看", label)], width: 1100,
    body: [
      src
        ? h('img', { src, alt: (side && side.caption) || uiText("{0}截图", label), style: 'max-width:100%;max-height:78vh;object-fit:contain;display:block;margin:0 auto' })
        : h('div', { class: 'dim', style: 'font-size:13px;padding:20px 0;text-align:center' }, uiText('截图尚未加载完成，请稍候再试')),
      side && side.caption && h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:10px;text-align:center' }, side.caption),
    ],
    footer: [h('button', { class: 'btn', onclick: () => m.close() }, uiText('关闭'))],
  });
  return m;
}

/** 重绘宿主前撤销其中代理截图的 objectURL，防内存泄漏（data-uri 无需撤销） */
function revokeComparisonImages(host) {
  if (!host || !host.querySelectorAll) return;
  host.querySelectorAll('img[data-object-url]').forEach(img => {
    try { URL.revokeObjectURL(img.dataset.objectUrl); } catch (e) { /* 撤销失败忽略 */ }
    delete img.dataset.objectUrl;
  });
}

/** 团队对比一次性填充（唯一入口）：仅在终态整页重绘后调用（初始打开即终态 / 轮询探测终态 render() 后回到该路径）。
    processing 期间不调用、不渲染、不发请求；宿主 #req-team-comparison 外置于轮询宿主 #req-team-task
    （复盘按钮行同款隔离范式），2.5s 进度重绘不影响本区块。
    host 入参 = renderReqDetail 创建的宿主元素引用（调用时整页可能尚未插入 DOM，故直接传元素）；
    写入结果前检查 host.isConnected，防整页重绘后写入已脱离节点；全程 try/catch，控制台无未捕获错误 */
async function fillTeamComparison(req, host) {
  host = host || document.getElementById('req-team-comparison');
  if (!host) return;
  revokeComparisonImages(host);
  host.innerHTML = '';
  host.append(h('div', { class: 'dim', style: 'font-size:13px;margin-top:10px' }, spinner(), uiText(' 对比加载中…')));
  try {
    const r = await API.getRequirementTaskComparison(req.id);
    if (!host.isConnected) return;
    revokeComparisonImages(host);
    host.innerHTML = '';
    host.append(r.comparison ? comparisonBlock(r.comparison) : comparisonPlaceholder());
  } catch (e) {
    if (!host.isConnected) return;
    revokeComparisonImages(host);
    host.innerHTML = '';
    host.append(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;margin-top:10px' },
      uiText("对比获取失败：{0}（不影响任务结果展示）", e.message)));
  }
}