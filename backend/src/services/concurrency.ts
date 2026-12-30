/**
 * REQ-2026-1743 P1-B：后台并发限流原语（零依赖，隔离可测）。
 * 背景（00-precheck §3）：poller 每 tick 顶层任务 Promise.allSettled 无并发上限；queue-monitor
 * 条目级在途守卫防重叠≠限并发——多触发源（advanceProject 链/周期扫描/decide 即时推进）可并发监控
 * 不同条目，外呼与 DB 池（max 8）竞争无隔离。本模块提供：
 * - createLimiter：计数信号量（达上限排队 FIFO，异常必释放）；limit 读时取值支持运行时开关；
 *   limit<=0 → 直通（逐字回退改前无上限行为）。
 * - allSettledWithConcurrency：Promise.allSettled 的限流等价（单任务失败隔离不阻塞其余，
 *   结果按入参顺序）；limit<=0 → 逐字等价 Promise.allSettled。
 * 口径：不改变任务语义/顺序保证（allSettled 结果序），仅约束同时在途数量。
 */

/** 并发上限读时取值（非法/缺省回落 default；0=直通回退档） */
export function concurrencyFromEnv(envName: string, fallback: number): number {
  const v = Number(process.env[envName]);
  return Number.isFinite(v) && v >= 0 ? Math.floor(v) : fallback;
}

export interface Limiter {
  run: <T>(fn: () => Promise<T>) => Promise<T>;
  stats: () => { inflight: number; queued: number; limit: number };
}

/** 计数信号量限流器。limit 可为数值或读时函数（env 开关无需重启）；<=0 直通。 */
export function createLimiter(limit: number | (() => number)): Limiter {
  const limitOf = typeof limit === 'function' ? limit : () => limit;
  let inflight = 0;
  const queue: Array<() => void> = [];
  const tryAcquire = (): boolean => {
    const lim = limitOf();
    if (lim <= 0 || inflight < lim) { inflight++; return true; }
    return false;
  };
  const release = () => {
    inflight--;
    const next = queue.shift();
    if (next) next();
  };
  return {
    run<T>(fn: () => Promise<T>): Promise<T> {
      if (tryAcquire()) {
        // 同步起跳（与改前直通时序一致）；异常必释放
        return (async () => { try { return await fn(); } finally { release(); } })();
      }
      return new Promise<T>((resolve, reject) => {
        queue.push(() => {
          inflight++;
          (async () => { try { resolve(await fn()); } catch (e) { reject(e); } finally { release(); } })();
        });
      });
    },
    stats: () => ({ inflight, queued: queue.length, limit: limitOf() }),
  };
}

/** Promise.allSettled 的限流等价：thunks 惰性起跳，同时在途 ≤ limit；结果按入参顺序，失败隔离。
 *  limit<=0 → 逐字等价 Promise.allSettled(thunks.map(f => f()))。 */
export async function allSettledWithConcurrency(
  thunks: Array<() => Promise<void>>, limit: number,
): Promise<PromiseSettledResult<void>[]> {
  if (limit <= 0) return Promise.allSettled(thunks.map(f => f()));
  const results: PromiseSettledResult<void>[] = new Array(thunks.length);
  let next = 0;
  const worker = async () => {
    while (true) {
      const i = next++;
      if (i >= thunks.length) return;
      try { await thunks[i](); results[i] = { status: 'fulfilled', value: undefined }; }
      catch (reason) { results[i] = { status: 'rejected', reason }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, thunks.length) }, () => worker()));
  return results;
}