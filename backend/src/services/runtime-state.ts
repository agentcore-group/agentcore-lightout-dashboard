import { AdapterError } from '../domain/ports';

/**
 * 运行态停机状态（部署协调 P1）：优雅停机旗标 + 在途 AG-UI 任务登记。
 * SIGTERM/SIGINT 触发 beginDrain 后：轮询停止、新下发/起草/复盘被拒绝（422 中文提示），
 * 已登记的在途任务在宽限预算内等待收尾落库；等不完的遗留 running 由下次启动
 * recoverStaleTasks / recoverStaleReviews 收敛为中断（不自动重跑有副作用的任务）。
 */

let draining = false;
const inflight = new Set<Promise<unknown>>();

/** 进入停机排水状态（幂等） */
export function beginDrain(): void {
  draining = true;
}

export function isDraining(): boolean {
  return draining;
}

/** 新工作入口守卫：停机中拒绝新的下发/起草/复盘/入队 */
export function assertNotDraining(): void {
  if (draining) throw new AdapterError('服务正在停机维护（部署/重启），请稍后重试');
}

/** 登记一个在途后台任务（AG-UI 执行 + 结果落库全程）；完成或失败后自动移除 */
export function trackInflight<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  // finally 链自身兜底，避免产生未处理的 rejection（原 promise 的错误仍由调用方处理）
  void p.finally(() => inflight.delete(p)).catch(() => undefined);
  return p;
}

export function inflightCount(): number {
  return inflight.size;
}

/** 等待在途任务收尾，最长 timeoutMs；返回超时后仍未收尾的数量 */
export async function waitInflight(timeoutMs: number): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  while (inflight.size > 0 && Date.now() < deadline) {
    await Promise.race([
      Promise.allSettled([...inflight]),
      new Promise<void>(r => setTimeout(r, Math.min(1000, Math.max(0, deadline - Date.now())))),
    ]);
  }
  return inflight.size;
}
