import { query } from '../db/pool';
import { getDiscoveryStatus, getLocalDiscoveryStatus, type DiscoveryStatus } from './discovery-status-service';

/**
 * REQ-2026-1719（设计 §3.2）：GET /api/discovery/status 只读缓存层。
 * - 内存缓存 Map<projectId, {status, computedAt}> + 每项目 single-flight（并发 miss 共享同一计算 Promise，
 *   先例：aliyun-cred-context.ts 单飞）；纯内存态，重启即清，无持久化、无 DB 写入。
 * - 命中 → 直接返回缓存 status + additive computedAt/stale（纯内存读，零远程调用）。
 * - miss（冷启动/新项目/失效后）→ 同步只算本地项（DB + 凭证解密，零 AgentCore 远程调用），
 *   第 5 项 team-contract 返回 pending 占位，同时 fire-and-forget 触发后台全量计算（single-flight）。
 * - 60s 轮询器全量刷新兜底（poller-service refreshDiscoveryStatusCache）；
 *   inject-contract 成功同步重算（recomputeDiscoveryCache）；providers 切换/团队增删同步失效（invalidateDiscoveryCache）。
 * - 代际守卫（仿 aliyun-cred-context）：失效后在途旧计算结果不写回缓存，防注入后旧值覆盖新值。
 * - 计算失败不使 GET 变 500：miss 路径本地项照常返回 + pending；后台失败保留旧缓存并记日志。
 */

/** GET 响应 additive 视图：既有字段逐字不变，仅追加 computedAt/stale（设计 §7.1） */
export interface DiscoveryStatusView extends DiscoveryStatus {
  /** ISO-8601 UTC，缓存计算时刻（miss 实时计算 = 当前时刻） */
  computedAt?: string;
  /** 缓存年龄 > 120s（两个轮询周期，含轮询失败保留旧缓存场景）为 true；观测用，前端可忽略 */
  stale?: boolean;
}

/** stale 阈值：两个轮询周期（60s × 2） */
const STALE_AFTER_MS = 120_000;

const cache = new Map<number, { status: DiscoveryStatus; computedAt: number }>();
/** 在途计算登记（含发起时代际）：同代并发共享同一 Promise；失效后旧代在途不被共享（重新发起） */
const inflight = new Map<number, { gen: number; p: Promise<DiscoveryStatus> }>();
/** 每项目代际计数：invalidate 自增；在途计算完成时仅当代际未变才写缓存 */
const generations = new Map<number, number>();

function bumpGeneration(projectId: number): void {
  generations.set(projectId, (generations.get(projectId) ?? 0) + 1);
}

/** 缓存失效：projectId 缺省 = 清空全部项目（providers 切换）；否则仅清该项目（团队导入/删除/同步）。
 *  在途 inflight 不强断，由代际守卫保证旧结果不写回。 */
export function invalidateDiscoveryCache(projectId?: number): void {
  if (projectId === undefined) {
    for (const pid of new Set([...cache.keys(), ...inflight.keys()])) bumpGeneration(pid);
    cache.clear();
  } else {
    bumpGeneration(projectId);
    cache.delete(projectId);
  }
}

/** 全量计算 + 写缓存（每项目 single-flight，代际感知）：后台轮询 / miss 补算 / inject 重算共用。
 *  同代并发共享同一 Promise；失效（代际自增）后旧代在途不被共享——重新发起新计算，
 *  旧代结果由代际守卫丢弃（防注入/团队变更后旧值覆盖）。失败不缓存、不写负缓存，错误传播给调用方处置。 */
function computeAndCache(projectId: number): Promise<DiscoveryStatus> {
  const gen = generations.get(projectId) ?? 0;
  const existing = inflight.get(projectId);
  if (existing && existing.gen === gen) return existing.p;
  const p = getDiscoveryStatus(projectId)
    .then(status => {
      if ((generations.get(projectId) ?? 0) === gen) {
        cache.set(projectId, { status, computedAt: Date.now() });
      }
      return status;
    })
    .finally(() => {
      const cur = inflight.get(projectId);
      if (cur && cur.p === p) inflight.delete(projectId); // 仅清理自身登记，不误删新一代在途
    });
  inflight.set(projectId, { gen, p });
  return p;
}

/** GET 读路径（routes/discovery.ts 唯一入口）：命中纯内存读；miss 本地项 + pending + 后台补算。
 *  请求路径内零 AgentCore 远程调用（本地项 = DB 查询 + 凭证解密 + 共享 STS 内存缓存/单飞）。 */
export async function readDiscoveryStatus(projectId: number): Promise<DiscoveryStatusView> {
  const hit = cache.get(projectId);
  if (hit) {
    return {
      ...hit.status,
      computedAt: new Date(hit.computedAt).toISOString(),
      stale: Date.now() - hit.computedAt > STALE_AFTER_MS,
    };
  }
  // miss：fire-and-forget 后台全量计算（single-flight；失败保留旧缓存语义 = 此处无旧缓存，下次 GET/轮询重试）
  void computeAndCache(projectId).catch(err => {
    console.warn('[discovery-cache] 项目 ' + projectId + ' 后台计算失败（GET 降级本地项 + pending）：',
      err instanceof Error ? err.message : err);
  });
  const local = await getLocalDiscoveryStatus(projectId);
  return { ...local, computedAt: new Date().toISOString() };
}

/** inject-contract 成功后的同步重算（低频 manager 写路径，保证前端注入后重拉即见新值）。
 *  best-effort 副作用：先失效再重算，重算失败不使注入请求失败（下次 GET 走 miss 路径 + 轮询兜底）。 */
export async function recomputeDiscoveryCache(projectId: number): Promise<void> {
  invalidateDiscoveryCache(projectId);
  try {
    await computeAndCache(projectId);
  } catch (err) {
    console.warn('[discovery-cache] 项目 ' + projectId + ' 注入后重算失败（保留 miss 降级，轮询兜底）：',
      err instanceof Error ? err.message : err);
  }
}

/** 60s 轮询器后台全量刷新（poller-service 追加任务）：遍历非归档项目逐个计算并写缓存；
 *  单项目失败 catch 保留旧缓存并记日志，不阻断其它项目。串行控 QPS（契约检查内部亦逐团队串行）。 */
export async function refreshDiscoveryStatusCache(): Promise<void> {
  const rows = await query<{ id: number }>(
    "SELECT id FROM project WHERE status <> 'archived' ORDER BY id");
  for (const r of rows) {
    const pid = Number(r.id);
    try {
      await computeAndCache(pid);
    } catch (err) {
      console.warn('[discovery-cache] 项目 ' + pid + ' 轮询计算失败（保留旧缓存）：',
        err instanceof Error ? err.message : err);
    }
  }
}