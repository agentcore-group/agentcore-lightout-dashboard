/**
 * REQ-2026-1734（多副本安全 R1）：启动项归类门（设计 docs/design/2026-12-27-req-2026-1734-leader-election.md §5.2）。
 *
 * 把 index.ts 启动序列的 gated 项（5 个后台 timer + 13 项启动补偿，边界清单见设计 §3.1）落成
 * **保序、可单测**的门控抽象，避免 off/on 双份启动序列（漂移风险）：
 *
 * - immediate=true（LEADER_ELECTION=off）：compensate/timer 是「原位立即执行」的透明包装——
 *   调用顺序、await 语义、错误传播（无 catch 的 recover 失败仍启动失败）与现状逐字一致；
 * - immediate=false（on）：compensate/timer 仅登记 thunk（非 gated 项仍在 index.ts 原位执行）；
 *   首次获主（onAcquire）按登记顺序执行全部补偿**一次**（每进程一次，防锁抖动重复触发重启语义，
 *   设计 §3.2）再启动全部 timer；失主（onLose）立即停全部 timer；再次获主仅重启 timer。
 *
 * on 模式补偿失败语义：进程已 listen，单项失败中文 error 日志后继续其余项（与既有 best-effort
 * `.catch(() => undefined)` 项同口径），timer 仍照常启动；off 模式错误原样上抛（逐字现状）。
 */

/** 登记项种类：compensation=启动补偿（每进程首次获主一次）；timer=后台定时器（获主启动/失主停表） */
export type BackgroundJobKind = 'compensation' | 'timer';

export interface BackgroundGate {
  /** 启动补偿登记：immediate(off)=原位 await 立即执行（错误原样上抛）；on=登记，首次获主按序执行一次 */
  compensate(name: string, fn: () => Promise<unknown>): Promise<void>;
  /** 后台 timer 登记：immediate(off)=原位立即 start；on=获主 start、失主 stop（start/stop 均幂等） */
  timer(name: string, start: () => void, stop: () => void): void;
  /** on 模式获主回调：首次=按序执行全部补偿（单项失败日志+继续）→ 启动全部 timer；再次=仅启动 timer */
  onAcquire(): Promise<void>;
  /** on 模式失主回调：立即停全部 timer（单项 stop 异常不阻断其余项） */
  onLose(): void;
  /** 诊断/单测：登记表（登记顺序），冻结边界清单的可执行断言面（设计 §8.1 G1） */
  registry(): ReadonlyArray<{ name: string; kind: BackgroundJobKind }>;
}

interface Entry {
  name: string;
  kind: BackgroundJobKind;
  fn?: () => Promise<unknown>;
  start?: () => void;
  stop?: () => void;
}

export function createBackgroundGate(opts: { immediate: boolean }): BackgroundGate {
  const entries: Entry[] = [];
  let compensationsDone = false;

  async function compensate(name: string, fn: () => Promise<unknown>): Promise<void> {
    if (opts.immediate) {
      await fn(); // off：原位立即执行，错误原样上抛（逐字现状）
      return;
    }
    entries.push({ name, kind: 'compensation', fn });
  }

  function timer(name: string, start: () => void, stop: () => void): void {
    if (opts.immediate) {
      start(); // off：原位立即启动（逐字现状）
      return;
    }
    entries.push({ name, kind: 'timer', start, stop });
  }

  async function onAcquire(): Promise<void> {
    if (!compensationsDone) {
      compensationsDone = true; // 先置位：每进程仅首次获主执行一次（防重入/锁抖动重复触发重启语义）
      const comps = entries.filter(e => e.kind === 'compensation');
      let failed = 0;
      for (const c of comps) {
        try {
          await c.fn?.();
        } catch (e) {
          failed++;
          console.error(`[leader-election] 启动补偿 ${c.name} 失败（不阻断其余项）：`, e instanceof Error ? e.message : e);
        }
      }
      console.log(`[leader-election] 首次获主启动补偿执行完成（${comps.length} 项，失败 ${failed} 项）`);
    }
    for (const t of entries) {
      if (t.kind !== 'timer') continue;
      try {
        t.start?.();
      } catch (e) {
        console.error(`[leader-election] 后台定时器 ${t.name} 启动失败：`, e instanceof Error ? e.message : e);
      }
    }
  }

  function onLose(): void {
    for (const t of entries) {
      if (t.kind !== 'timer') continue;
      try {
        t.stop?.();
      } catch (e) {
        console.error(`[leader-election] 后台定时器 ${t.name} 停止失败：`, e instanceof Error ? e.message : e);
      }
    }
  }

  function registry(): ReadonlyArray<{ name: string; kind: BackgroundJobKind }> {
    return entries.map(e => ({ name: e.name, kind: e.kind }));
  }

  return { compensate, timer, onAcquire, onLose, registry };
}