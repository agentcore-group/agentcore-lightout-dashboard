/* ============================================================
   SnapshotHub · 统一只读快照缓存与同参并发合并（REQ-2026-1723 阶段一）
   ------------------------------------------------------------
   设计契约（docs/design/2026-12-25-req-2026-1723-round2/06-progressive-roadmap.md 阶段一）：
   1. 缓存按「用户 × 产线 × 视图 × 参数」隔离（key 规范见 scopeKey）；登出/401 全清（会话代次）。
   2. 仅承载等价只读请求：同 key 并发调用共享同一在途 Promise（外呼恰 1 次，其余复用同结果）。
   3. TTL 内直接命中缓存（cached:true）；过期或失效后重新发起。
   4. 写后主动失效：invalidate(exact|prefix) —— 模块写路径（创建/更新/删除）成功后调用，
      使对应前缀的缓存与在途结果一并作废（在途等待者仍拿本次结果，但结果不落缓存）。
   5. 防迟到响应覆盖：每个 key 维护代次 gen（invalidate 递增）+ 全局会话代次 sessionGen；
      迟到完成时代次不匹配 → 不写缓存、不覆盖新值。
   6. 观测钩子 window.__hubStats（FE 用例/采集脚本只读）：per-key 的 hit/miss/inflightShare/outbound。
   依赖：仅 data.js 的 state（同文件序在 data.js 后、ui.js 前）；零 DOM、零定时器。
   ============================================================ */

const SnapshotHub = (function () {
  /** 条目：{ gen, at, promise, settled, value, error }；at=0 表示无 fresh 值（仅 in-flight 挂载） */
  const store = new Map();          // key -> entry
  const gens = new Map();           // key -> 当前有效代次（invalidate 递增）
  let sessionGen = 0;               // 会话代次：登出/401 全清递增，迟到响应全部作废
  let stats = null;                 // 观测统计（惰性建，仅测试/采集可读）

  const DEFAULT_TTL_MS = 15000;     // 快照默认保鲜窗口（视图重复进入的复用窗口）

  function ensureStats() {
    if (!stats) {
      stats = { sessionGen: 0, keys: Object.create(null) };
      try { Object.defineProperty(window, '__hubStats', { get: () => stats, configurable: true }); } catch (e) { /* 无 window（隔离环境）时跳过 */ }
    }
    return stats;
  }
  function stat(key, field) {
    const s = ensureStats();
    if (!s.keys[key]) s.keys[key] = { hit: 0, miss: 0, inflightShare: 0, outbound: 0, invalidated: 0 };
    s.keys[key][field]++;
  }

  /** 稳定 scopeKey：数组/对象按 JSON 稳定序列化（键序排序），前缀自动带会话用户维度（不同用户不串缓存） */
  function scopeKey(parts) {
    const uid = (typeof state !== 'undefined' && state.currentUser && state.currentUser.id) || 'anon';
    const norm = (v) => {
      if (v == null) return '';
      if (typeof v !== 'object') return String(v);
      const keys = Object.keys(v).sort();
      return keys.map(k => k + '=' + norm(v[k])).join('&');
    };
    const body = (Array.isArray(parts) ? parts : [parts]).map(norm).join('|');
    return 'u' + uid + '|' + body;
  }

  function entryOf(key) {
    let e = store.get(key);
    if (!e) { e = { gen: gens.get(key) || 0, at: 0, promise: null, settled: false, value: undefined, error: undefined }; store.set(key, e); }
    return e;
  }

  /** 核心：等价只读快照读取。
   *  load(key, loader, { ttlMs }) → Promise<{ value, cached }>|reject(原始错误)
   *  - fresh 命中 → { value, cached:true }（不发外呼）
   *  - 同代在途 → 共享同一 Promise（inflightShare，外呼仍为 1）
   *  - miss → 调 loader()（外呼 +1），完成落地受 gen/sessionGen 守卫 */
  function load(key, loader, opts) {
    const ttl = (opts && opts.ttlMs != null) ? opts.ttlMs : DEFAULT_TTL_MS;
    const e = entryOf(key);
    const now = Date.now();
    // 1) fresh 命中
    if (e.settled && e.at > 0 && (ttl < 0 || now - e.at <= ttl)) {
      stat(key, 'hit');
      if (e.error !== undefined) return Promise.reject(e.error);
      return Promise.resolve({ value: e.value, cached: true });
    }
    // 2) 同代在途 → 共享（防同参并发多发外呼）；已完成的旧 promise 不共享（过期须重新外呼）
    if (e.promise && !e.settled && e.gen === (gens.get(key) || 0)) {
      stat(key, 'inflightShare');
      return e.promise;
    }
    // 3) 发起（外呼）
    stat(key, 'miss'); stat(key, 'outbound');
    const gen = e.gen = gens.get(key) || 0;
    const sess = sessionGen;
    e.settled = false; e.at = 0;
    e.promise = (async () => {
      try {
        const value = await loader();
        // 迟到守卫：仅当代次与会话代次均未变才落地缓存（防旧响应覆盖失效后的新语义）
        if (gen === (gens.get(key) || 0) && sess === sessionGen) { e.value = value; e.error = undefined; e.at = Date.now(); }
        e.settled = true;
        return { value, cached: false };
      } catch (err) {
        // 失败不落缓存（错误不缓存；下一次调用重新发起）——失败退避由 PollHub 承担；
        // 失败的 promise 不保留供共享：重试语义 = 重新外呼（防同错误被窗口内反复复用掩盖真实状态）
        if (gen === (gens.get(key) || 0) && sess === sessionGen) { e.error = undefined; }
        e.settled = true; e.at = 0;
        e.promise = null;
        throw err;
      } finally {
        if (e.gen === gen && e.promise) { /* 保留 promise 供极短窗口的并发共享，下次 load 按代次判定 */ }
      }
    })();
    return e.promise;
  }

  /** 写后主动失效：exact（整键）或 prefix:true（前缀匹配的所有键）。
   *  在途请求不中断（等待者拿本次结果），但其结果不落缓存（代次已递增）。
   *  REQ-2026-1743 P0 修正：prefix 命中的已落地缓存一并作废（at=0/promise 置空）——
   *  与本函数文档语义「缓存与在途结果一并作废」一致；round3 实现仅保护在途（已落地条目
   *  存活至 TTL），写后短窗内读路径返回改前旧值。在途等待者仍持原 promise 拿本次结果，
   *  迟到落地由代次守卫拦截（不变）。 */
  function invalidate(key, opts) {
    const prefix = !!(opts && opts.prefix);
    const bumped = [];
    if (prefix) {
      for (const k of Array.from(store.keys())) {
        if (k.indexOf(key) === 0) {
          gens.set(k, (gens.get(k) || 0) + 1); bumped.push(k);
          const e = store.get(k);
          if (e) { e.at = 0; e.promise = null; }
        }
      }
      if (stats) { for (const k of bumped) { stat(k, 'invalidated'); } }
    } else {
      gens.set(key, (gens.get(key) || 0) + 1);
      const e = store.get(key);
      if (e) { e.at = 0; e.promise = null; }
      stat(key, 'invalidated');
    }
    return bumped.length || 1;
  }

  /** 登出/401 全清：会话代次 +1 → 全部在途/缓存作废 */
  function clearAll() {
    sessionGen++;
    store.clear(); gens.clear();
    if (stats) { stats.sessionGen = sessionGen; stats.keys = Object.create(null); }
  }

  /** 直读当前 fresh 值（同步，无外呼；过期/缺失返回 undefined）——供侧栏徽标等被动消费 */
  function peek(key, opts) {
    const ttl = (opts && opts.ttlMs != null) ? opts.ttlMs : DEFAULT_TTL_MS;
    const e = store.get(key);
    if (!e || !e.settled || e.at <= 0 || e.error !== undefined) return undefined;
    if (ttl >= 0 && Date.now() - e.at > ttl) return undefined;
    return e.value;
  }

  return { scopeKey, load, invalidate, peek, clearAll, DEFAULT_TTL_MS };
})();
