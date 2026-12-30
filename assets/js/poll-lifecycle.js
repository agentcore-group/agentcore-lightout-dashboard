/* ============================================================
   PollLifecycle（PollHub）· 统一轮询生命周期（REQ-2026-1723 阶段一）
   ------------------------------------------------------------
   设计契约（06-progressive-roadmap 阶段一）：
   1. 视图/模态的周期轮询统一注册（register 幂等：同名重注册=刷新参数并重新调度，不叠加定时器）。
   2. 固定周期到点检查：本拍执行前即排下一拍；到点若上一轮仍在途 → 跳过本拍并计数
      （overlapsSkipped；周期重叠并发执行恒 0）。
   3. 失败退避：连续失败把已排的下一拍改期为 interval×2^n（上限 4×）；成功即恢复原周期。
   4. document.hidden：全部暂停（hidden 期间 tick 恒 0、定时器不排）；恢复可见立即刷新一次
      再由刷新拍重排周期。
   5. 卸载停：scope='view'（默认）的 job 随 render() 视图切换停止（app.js 调 stopViewScoped）；
      scope='global' 仅在登出/401（stopAll）时停止（如全局健康探活），重新登录由 startApp 重注册恢复。
   6. 观测钩子 window.__pollStats（FE 用例只读）：每 job 的 ticks/ticksHidden/overlapsSkipped/
      errors/lastTickAt/backoffMs/registered。
   依赖：零模块依赖（纯定时器治理）；app.js/auth.js 消费。
   ============================================================ */

const PollHub = (function () {
  const jobs = new Map();            // name -> job
  // GAP-1 修复（ARCH 核对）：初始化即读真实 document.hidden——后台标签页加载的页面
  // 自始处于 hidden 态（首个周期不 tick，恢复可见才刷新），隐藏语义无初始化窗口例外
  let hidden = (typeof document !== 'undefined' && document.hidden) === true;
  let stats = null;

  function ensureStats() {
    if (!stats) {
      stats = { jobs: Object.create(null), visibility: { hidden: hidden, changes: 0 } };
      try { Object.defineProperty(window, '__pollStats', { get: () => stats, configurable: true }); } catch (e) { /* 隔离环境无 window */ }
    }
    return stats;
  }
  function stat(name, field) {
    const s = ensureStats();
    if (!s.jobs[name]) s.jobs[name] = { ticks: 0, ticksHidden: 0, overlapsSkipped: 0, errors: 0, lastTickAt: 0, backoffMs: 0, registered: false };
    if (field === 'register') s.jobs[name].registered = true;
    else if (field === 'lastTickAt') s.jobs[name].lastTickAt = Date.now();
    else s.jobs[name][field]++;
  }
  function statBackoff(job) {
    const s = ensureStats();
    if (s.jobs[job.name]) s.jobs[job.name].backoffMs = job.backoffMs;
  }

  /** 调度下一拍：hidden 时不排（恢复可见由 visibilitychange 统一处理） */
  function schedule(job, waitMs) {
    if (job.timer != null) { clearTimeout(job.timer); job.timer = null; }
    if (job.stopped || hidden) return;
    const wait = waitMs != null ? waitMs : (job.backoffMs > 0 ? job.backoffMs : job.intervalMs);
    job.timer = setTimeout(() => { job.timer = null; tick(job); }, wait);
  }

  /** 单次到点执行：hidden 守卫 → 防重叠跳过 → 固定周期先排下一拍 → 执行 fn（失败退避改期） */
  function tick(job) {
    if (job.stopped) return;
    if (hidden) { stat(job.name, 'ticksHidden'); return; }
    if (job.inflight) { stat(job.name, 'overlapsSkipped'); schedule(job); return; }
    stat(job.name, 'ticks'); stat(job.name, 'lastTickAt');
    schedule(job);   // 固定周期：本拍即排下一拍（失败回调按退避改期，成功恢复）
    job.inflight = true;
    let p;
    try { p = job.fn(); } catch (e) { p = Promise.reject(e); }
    if (!p || typeof p.then !== 'function') p = Promise.resolve(p);
    p.then(
      () => {
        job.inflight = false;
        job.errStreak = 0;
        if (job.backoffMs) { job.backoffMs = 0; statBackoff(job); schedule(job); } // 退避期成功 → 恢复原周期
      },
      () => {
        job.inflight = false;
        job.errStreak = (job.errStreak || 0) + 1;
        stat(job.name, 'errors');
        // 退避：interval × 2^streak（封顶 4×），成功即恢复
        const factor = Math.min(Math.pow(2, Math.min(job.errStreak, 3)), 4);
        job.backoffMs = job.intervalMs * factor;
        statBackoff(job);
        schedule(job, job.backoffMs);
      }
    );
  }

  /** 注册（幂等）：同名重注册刷新 fn/interval 并立即重调度（视图重建场景天然去重，不叠加定时器）。
   *  opts: { fn, intervalMs, immediate=true, scope='view'|'global' } */
  function register(name, opts) {
    if (!name || !opts || typeof opts.fn !== 'function') return false;
    const intervalMs = Math.max(200, Number(opts.intervalMs) || 1000);
    const scope = opts.scope === 'global' ? 'global' : 'view';
    let job = jobs.get(name);
    if (job) {
      job.fn = opts.fn; job.intervalMs = intervalMs; job.scope = scope; job.stopped = false;
      job.errStreak = 0; job.backoffMs = 0; statBackoff(job);
    } else {
      job = { name, fn: opts.fn, intervalMs, scope, timer: null, inflight: false, errStreak: 0, backoffMs: 0, stopped: false };
      jobs.set(name, job);
    }
    stat(name, 'register');
    if (opts.immediate === false) schedule(job); else tick(job);
    return true;
  }

  /** 注销单个（模态 onClose / 视图自管） */
  function unregister(name) {
    const job = jobs.get(name);
    if (!job) return;
    job.stopped = true;
    if (job.timer != null) { clearTimeout(job.timer); job.timer = null; }
    jobs.delete(name);
    if (stats && stats.jobs[name]) stats.jobs[name].registered = false;
  }

  /** 视图卸载停（app.js render() 调用）：停全部 scope='view' 的 job；global 保留 */
  function stopViewScoped() {
    for (const job of Array.from(jobs.values())) {
      if (job.scope === 'view') unregister(job.name);
    }
  }

  /** 登出/401 停全部（auth.js 消费） */
  function stopAll() {
    for (const name of Array.from(jobs.keys())) unregister(name);
  }

  /** 可见性治理：hidden → 全部暂停（含 global；定时器全撤）；visible → 每 job 立即刷新一次
      （刷新拍自行重排周期；恢复后首拍=立即刷新恰好 1 次） */
  function onVisibilityChange() {
    hidden = typeof document !== 'undefined' && document.hidden;
    const s = ensureStats(); s.visibility.hidden = hidden; s.visibility.changes++;
    if (hidden) {
      for (const job of jobs.values()) {
        if (job.timer != null) { clearTimeout(job.timer); job.timer = null; }
      }
    } else {
      for (const job of Array.from(jobs.values())) {
        if (job.stopped) continue;
        tick(job);
      }
    }
  }
  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }

  return { register, unregister, stopViewScoped, stopAll, onVisibilityChange };
})();

/* ============================================================
   ReqSeq · 统一首查/轮询请求判序守卫（REQ-2026-1779 AC6）
   ------------------------------------------------------------
   PollHub 治理「何时发」（防重叠/退避/可见性/卸载停）；ReqSeq 治理「响应能否回写」：
   1. 发起请求时 next() 领取单调递增序号——首查与轮询共用同一守卫（同 key），
      统一判序，不区分请求来源；
   2. 回写前 accept(seq)：仅最新已发起序号放行——后发先至场景过期响应按序号丢弃，
      即使 epoch/路径仍新鲜（同页首查慢响应不得覆盖更新的轮询数据）；
   3. cancel()：作废全部在途回写（终态停止/切页/卸载）；create(key) 同 key 重建=新代际，
      旧代际自动作废（切换需求/终态重绘重入，旧代际迟到响应一律丢弃）；
   4. 跨任务隔离：守卫按 key 独立（req-team-task:<reqId> / req-task:<taskId>），
      A 任务的响应只能经 A 的守卫放行，写回宿主为各自视图实例引用，互不串写；
   5. stopViewScoped()/stopAll()：与 PollHub 同源挂点（app.js render / auth teardown），
      视图切换/登出即作废 view/global 作用域全部在途回写。
   观测钩子 window.__reqSeqStats（FE 用例只读）：每 key 的 issued/accepted/stale/cancelled。
   依赖：零模块依赖（纯序号治理）；views-req-detail.js / views-req-team-task.js 以
   typeof 守卫消费（1708 A1 范式：隔离单测无本文件时降级为既有 epoch/路径守卫语义）。
   ============================================================ */

const ReqSeq = (function () {
  const guards = new Map();          // key -> guard（同 key 仅保留最新代际）
  let stats = null;

  function ensureStats() {
    if (!stats) {
      stats = { keys: Object.create(null) };
      try { Object.defineProperty(window, '__reqSeqStats', { get: () => stats, configurable: true }); } catch (e) { /* 隔离环境无 window */ }
    }
    return stats;
  }
  function stat(key, field) {
    const s = ensureStats();
    if (!s.keys[key]) s.keys[key] = { issued: 0, accepted: 0, stale: 0, cancelled: 0 };
    s.keys[key][field]++;
  }

  /** 取/建 key 作用域判序器；同 key 重建=新代际（旧代际立即作废，其在途回写全部丢弃）。
   *  opts: { scope='view'|'global' }（与 PollHub 同口径，缺省 view） */
  function create(key, opts) {
    const scope = opts && opts.scope === 'global' ? 'global' : 'view';
    const prev = guards.get(key);
    if (prev && !prev.cancelled) { prev.cancelled = true; stat(key, 'cancelled'); }
    const g = {
      // 序号同 key 跨代际单调递增（继承旧代际计数）：旧代际序号恒小于新代际，
      // 即使迟到响应误经当前代际判定也必然过期丢弃
      key, scope, seq: prev ? prev.seq : 0, cancelled: false,
      /** 发起请求时领取序号（单调递增；作废后仍递增，accept 恒拒） */
      next() { g.seq += 1; stat(key, 'issued'); return g.seq; },
      /** 回写前判定：未作废且为最新已发起序号才放行；过期/已取消一律丢弃 */
      accept(seq) {
        if (g.cancelled || seq !== g.seq) { stat(key, 'stale'); return false; }
        stat(key, 'accepted');
        return true;
      },
      /** 作废全部在途（终态/切页/卸载）；幂等 */
      cancel() { if (!g.cancelled) { g.cancelled = true; stat(key, 'cancelled'); } },
    };
    guards.set(key, g);
    return g;
  }

  /** 作废指定 key 的当前代际（stopReqTeamPoll/stopReqPoll 与轮询注销同点位） */
  function cancel(key) { const g = guards.get(key); if (g) g.cancel(); }

  /** 视图卸载作废（app.js render() 与 PollHub.stopViewScoped 同点位）：view 作用域全作废，global 保留 */
  function stopViewScoped() {
    for (const g of guards.values()) if (g.scope === 'view') g.cancel();
  }

  /** 登出/401 全作废（auth.js 与 PollHub.stopAll 同点位） */
  function stopAll() {
    for (const g of guards.values()) g.cancel();
  }

  return { create, cancel, stopViewScoped, stopAll };
})();
