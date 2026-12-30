/* ============================================================
   REQ-2026-1747（FE-1）：路由级模块延迟加载器 HDLoader + 视图销毁注册表 HDTeardown
   设计：docs/design/2026-12-26-req-2026-1747/design.md §3/§4/§8
   形态：vanilla JS 经典 <script>（非 ES module），全局共享范式不变；零 DOM 加载期依赖。
   登记于 index.html 核心链（components.js 之后、auth.js/app.js 之前）。

   机制（design §4.4）：
   - ensureBundle(name)：bundle 级 Map + 文件级 Map 双层同 key in-flight 去重；
     bundle 内按清单序逐个 <script> await onload（保依赖序）；失败不缓存（重试=真实重新外呼）。
   - forRoute(bundles)：Promise.all 并行各 bundle；allLoaded(bundles) 同步判定（暖态零 Loading 闪烁）。
   - 失败仅降级该视图：render 的 bundle await 失败 → 视图级错误态 + 重试；壳层/其他路由零影响。
   - 观测：window.__loaderStats（bundle/file 级 attempts/loaded/failed/inflightShare/lastMs，采集只读）。

   跨 bundle 消费（design §4.3）：渲染期共享辅助函数（formatReqStatus/fmtReqTime/reqDetailPath 等）
   定义于 views-requirements.js（reqList bundle），被 dashboard/reqDetail/queue/review 等广泛渲染期消费，
   且既有 FE 单测依赖其留在该文件——故路由映射对消费方附带 reqList（保证 callee 已加载），不搬移函数。
   入口点击一律 ensure-then-call：下方入口桩函数先 ensure 对应 bundle 再调真实全局（bundle 加载后
   顶层函数声明覆盖桩），失败中文 toast 不抛错；全量加载（L2 回退）下真实声明恒覆盖桩，语义不变。
   ============================================================ */

const HDLoader = (function () {
  // 内嵌资产清单（hash-assets.mjs 生成，index.html no-cache 保证部署后首次导航即取新清单）
  let manifest = { files: {}, bundles: {}, css: {} };
  try {
    const el = document.getElementById('hd-asset-manifest');
    if (el && el.textContent) manifest = JSON.parse(el.textContent);
  } catch (e) { /* 清单缺失/损坏：bundle 视为空，render 回落 core 渲染（不白屏） */ }

  const fileState = new Map();   // url -> {status:'loading'|'loaded'|'failed', promise}
  const bundleState = new Map(); // name -> Promise（in-flight/成功共享；失败即删）
  const cssLoaded = new Set();   // href 级去重
  const stats = { bundles: {}, files: {} };
  const FILE_TIMEOUT_MS = 15000; // 单文件超时（大于 1723 探针慢用例预算，避免误杀弱网）

  function statBucket(kind, key) {
    const b = stats[kind][key] || (stats[kind][key] = { attempts: 0, loaded: 0, failed: 0, inflightShare: 0, lastMs: 0 });
    return b;
  }
  function hashOf(url) {
    const h = manifest.files && manifest.files[url];
    return h ? url + '?v=' + h : url;
  }
  // bundle 清单文件名为裸名（views-x.js）时归一为 assets/js/ 全路径（与 files 哈希键一致）
  function normFile(f) { return f.indexOf('/') >= 0 ? f : 'assets/js/' + f; }

  // 经典 <script src> 注入：onload/onerror/超时；成功 fileState=loaded，失败/超时移除节点并 reject
  function injectScript(url) {
    const st = fileState.get(url);
    if (st && st.status === 'loaded') return Promise.resolve();
    if (st && st.status === 'loading') { statBucket('files', url).inflightShare++; return st.promise; }
    const fb = statBucket('files', url);
    fb.attempts++;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const p = new Promise((resolve, reject) => {
      const node = document.createElement('script');
      node.src = hashOf(url);
      node.async = false; // 保序（顺序注入本身已 await，双保险）
      let done = false;
      const timer = setTimeout(() => {
        if (done) return; done = true;
        node.remove();
        fileState.set(url, { status: 'failed', promise: null });
        fb.failed++;
        reject(new Error(uiText("模块加载超时：{0}", url)));
      }, FILE_TIMEOUT_MS);
      node.onload = () => {
        if (done) return; done = true;
        clearTimeout(timer);
        fileState.set(url, { status: 'loaded', promise: null });
        fb.loaded++;
        fb.lastMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
        resolve();
      };
      node.onerror = () => {
        if (done) return; done = true;
        clearTimeout(timer);
        node.remove();
        fileState.set(url, { status: 'failed', promise: null });
        fb.failed++;
        reject(new Error(uiText("模块加载失败：{0}", url)));
      };
      document.head.append(node);
    });
    fileState.set(url, { status: 'loading', promise: p });
    return p;
  }

  // <link rel=stylesheet> 注入：href 去重；onerror 降级留痕不阻塞 bundle（样式降级）
  function injectCss(href) {
    if (cssLoaded.has(href)) return;
    cssLoaded.add(href);
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = hashOf(href);
    link.onerror = () => { try { link.remove(); } catch (e) {} cssLoaded.delete(href); };
    document.head.append(link);
  }

  function ensureBundle(name) {
    if (bundleState.has(name)) { statBucket('bundles', name).inflightShare++; return bundleState.get(name); }
    const files = (manifest.bundles && manifest.bundles[name]) || [];
    const bb = statBucket('bundles', name);
    bb.attempts++;
    const t0 = (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
    const p = (async () => {
      // REQ-2026-1747 R3（R3-4 G4 旅程退化收敛）：bundle 内并行注入。lazy bundle 各文件均为独立函数声明，
      // 加载期零跨文件依赖（design §4.4 唯一加载期副作用 detail hashchange 钩子已迁移 HDTeardown），
      // 并行消除逐文件串行网络往返（req_list/switch、agent_exec/cold、queue_diag/cold fv 退化主因）。
      // 文件级去重仍生效（跨 bundle 共享文件只载一次）；核心链（index.html 同步登记）不受影响仍保序。
      // REQ-2026-1747 R4（R4-③）：CSS 与 JS 并行注入（原 CSS 等待全部 JS onload 后才注入，延迟样式就绪）；
      // 样式 href 去重不变，onerror 降级不阻塞，消除 CSS 串行残留对冷进入内容可见的拖累。
      ((manifest.css && manifest.css[name]) || []).forEach(injectCss);
      await Promise.all(files.map(raw => {
        const f = normFile(raw);
        const st = fileState.get(f);
        if (st && st.status === 'loaded') return Promise.resolve(); // 已载短路
        return injectScript(f);
      }));
      bb.loaded++;
      bb.lastMs = ((typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now()) - t0;
    })();
    bundleState.set(name, p);
    p.catch(() => { bundleState.delete(name); bb.failed++; }); // 失败不缓存 → 重试重新外呼
    return p;
  }

  function forRoute(bundles) { return Promise.all((bundles || []).map(ensureBundle)); }

  // 同步判定：全部 bundle 的全部文件已 loaded（暖态/重入零静态外呼、零 Loading 闪烁）
  function allLoaded(bundles) {
    for (const name of (bundles || [])) {
      const files = (manifest.bundles && manifest.bundles[name]) || [];
      for (const raw of files) {
        const st = fileState.get(normFile(raw));
        if (!st || st.status !== 'loaded') return false;
      }
    }
    return true;
  }

  // 测试/采集注入口（vm 单测以替身清单驱动；运行时不调用）
  function _setManifest(m) { manifest = m || { files: {}, bundles: {}, css: {} }; }
  function _reset() { fileState.clear(); bundleState.clear(); cssLoaded.clear(); }

  // REQ-2026-1747 R3（R3-4）：空闲预取 / 旅程感知预热——首屏渲染完成后延迟 + idle 双门控预载非核心 bundle，
  // 后续 switch/reenter 旅程 allLoaded 短路零外呼（fv 收敛）。延迟避开 W0 冷首屏静态窗；预取失败静默
  // （ensureBundle 失败不缓存、不影响主流程，真实点击重试重新外呼）。已载 bundle 短路零开销。
  function prefetch(bundles, delayMs) {
    const run = () => (bundles || []).forEach(b => { ensureBundle(b).catch(() => {}); });
    setTimeout(() => {
      if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 3000 });
      else setTimeout(run, 200);
    }, delayMs || 0);
  }

  return { ensureBundle, forRoute, allLoaded, prefetch, stats, _setManifest, _reset,
    get manifest() { return manifest; } };
})();

/* ---------- HDTeardown：视图销毁统一注册表（design §8.2，AC2 内存机制） ----------
   与 registerViewRefresh 同范式（el=视图根 wrap）；render() 在 PollHub.stopViewScoped() 之后、
   main.innerHTML='' 之前遍历执行全部视图级 disposer（幂等、try/catch 隔离——单个 disposer 异常
   不阻断渲染）。不重做 PollHub（周期轮询已治理）；此处收口残余自清理（一次性监听/区块定时器等）。 */
const HDTeardown = (function () {
  const registry = new Map(); // el -> Set<fn>
  function registerViewTeardown(el, fn) {
    if (!el || typeof fn !== 'function') return;
    // 注册时机会式清理已脱离 DOM 的失效条目，防注册表膨胀
    registry.forEach((v, k) => { if (!k.isConnected) registry.delete(k); });
    let set = registry.get(el);
    if (!set) { set = new Set(); registry.set(el, set); }
    set.add(fn);
  }
  function runViewTeardowns() {
    const entries = Array.from(registry.entries());
    registry.clear();
    for (const [el, set] of entries) {
      for (const fn of set) {
        try { fn(el); } catch (e) { /* 单个 disposer 异常不阻断渲染（pageerror 计数留痕由采集器负责） */ }
      }
    }
  }
  function size() { return registry.size; }
  return { registerViewTeardown, runViewTeardowns, size };
})();
// 全局别名（视图文件以裸名 registerViewTeardown 调用，与 registerViewRefresh 同范式）
function registerViewTeardown(el, fn) { HDTeardown.registerViewTeardown(el, fn); }

/* ---------- 入口桩：ensure-then-call（design §4.3「入口点击一律 ensure-then-call」） ----------
   bundle 加载后其顶层函数声明覆盖同名桩 → 真实函数生效；未加载时点击经桩 ensure 后再调真实全局。
   失败中文 toast、不抛错、不打开表单（可重点=重试真实重新外呼）。全量加载（L2 回退）下桩恒被覆盖。 */
function hdEntry(bundle, name, args) {
  const bundles = Array.isArray(bundle) ? bundle : [bundle]; // R3：支持多 bundle 入口（如 openProjectSourcesModal 需 settings+reqDetail）
  return HDLoader.forRoute(bundles).then(() => {
    const fn = window[name];
    if (typeof fn !== 'function' || fn.__hdStub) throw new Error(uiText("模块函数缺失：{0}", name));
    return fn.apply(null, args);
  }).catch(err => {
    try { toast(uiText("模块加载失败：{0}", ((err && err.message) || uiText('请重试'))), 'red'); } catch (e) { /* toast 不可用时静默 */ }
  });
}
function openCreateReq() { return hdEntry('reqActions', 'openCreateReq', arguments); }
function openEditReqModal() { return hdEntry('reqActions', 'openEditReqModal', arguments); }
function openContinueModifyReq() { return hdEntry('reqActions', 'openContinueModifyReq', arguments); }
function openDispatchReq() { return hdEntry('reqActions', 'openDispatchReq', arguments); }
function openTlCommDialog() { return hdEntry('reqActions', 'openTlCommDialog', arguments); }
function openForwardReqModal() { return hdEntry('reqActions', 'openForwardReqModal', arguments); }
// 需求列表「垃圾筒」入口：deleteReq 定义于 views-req-dispatch.js（reqActions），列表路由仅载 projectHost+reqList，
// 缺桩时点击直调未定义全局 → ReferenceError 静默无效（REQ-2026-1747 遗漏，补齐与 openDispatchReq 同范式）
function deleteReq() { return hdEntry('reqActions', 'deleteReq', arguments); }
function openQueueModal() { return hdEntry('queue', 'openQueueModal', arguments); }
function openDepGraphModal() { return hdEntry('queue', 'openDepGraphModal', arguments); }
function openReviewDrawer() { return hdEntry('review', 'openReviewDrawer', arguments); }
function openRequirementReviewHistory() { return hdEntry('review', 'openRequirementReviewHistory', arguments); }
// REQ-2026-1747 R2（P1-10）：阻塞详情弹窗入口桩——queue bundle 函数，reqDetail/stage-pipeline 跨 bundle 点击消费
function openBlockedDetailDialog() { return hdEntry('queue', 'openBlockedDetailDialog', arguments); }
// REQ-2026-1747 R3（R3-3）：settings 恢复独立 bundle 后，项目卡片/团队表单/需求列表的 settings 入口经桩 ensure。
// openProjectSourcesModal 的「设计规范」TAB 渲染 designSystemSettingsPanel（reqDetail）→ 附带 reqDetail。
function openProjectForm() { return hdEntry('settings', 'openProjectForm', arguments); }
function removeProject() { return hdEntry('settings', 'removeProject', arguments); }
function openProjectSourcesModal() { return hdEntry(['settings', 'reqDetail'], 'openProjectSourcesModal', arguments); }
function openAliyunCredential() { return hdEntry('settings', 'openAliyunCredential', arguments); }
function openYunxiaoCredential() { return hdEntry('settings', 'openYunxiaoCredential', arguments); }
function wizardSubmit() { return hdEntry('settings', 'wizardSubmit', arguments); }
// REQ-2026-1747 R3（R3-2）：队列摘要动作（reqDetail bundle）跨 bundle 点击消费——digestParseBadge 已下沉 core（渲染期），
// 此二动作为点击期，经桩 ensure reqDetail。
function digestReparseAction() { return hdEntry('reqDetail', 'digestReparseAction', arguments); }
function digestContinueOriginalAction() { return hdEntry('reqDetail', 'digestContinueOriginalAction', arguments); }
// 桩标记防递归：bundle 加载后若 window[name] 仍为桩（函数缺失/清单异常）→ hdEntry 抛错走 toast，不自调。
// 真实 bundle 顶层函数声明覆盖桩后无此标记。全量加载（L2 回退）下桩恒被覆盖，语义不变。
[openCreateReq, openEditReqModal, openContinueModifyReq, openDispatchReq, openTlCommDialog,
  openForwardReqModal, deleteReq, openQueueModal, openDepGraphModal, openReviewDrawer, openRequirementReviewHistory,
  openBlockedDetailDialog, openProjectForm, removeProject, openProjectSourcesModal, openAliyunCredential,
  openYunxiaoCredential, wizardSubmit, digestReparseAction, digestContinueOriginalAction]
  .forEach(fn => { fn.__hdStub = true; });
