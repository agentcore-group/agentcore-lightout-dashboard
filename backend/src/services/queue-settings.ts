// M8 队列设置（并行上限、自动复盘开关读写；叶子模块零循环）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { exec, queryOne } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';

/** 每个项目的并行上限（同时处于 sent 的条目数），存于 app_setting，缺省取配置 */
export async function getQueueMaxParallel(projectId: number): Promise<number> {
  const row = await queryOne<{ value: { maxParallel?: number } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['queue_settings:p' + projectId]);
  const n = Number(row?.value?.maxParallel);
  return Number.isInteger(n) && n >= 1 && n <= 10 ? n : config.queueMaxParallelDefault;
}

export async function setQueueMaxParallel(projectId: number, maxParallel: number): Promise<void> {
  if (!Number.isInteger(maxParallel) || maxParallel < 1 || maxParallel > 10) {
    throw new AdapterError('并行上限须为 1–10 的整数');
  }
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['queue_settings:p' + projectId, JSON.stringify({ maxParallel })]);
}

/** REQ-2026-1498 项目级自动复盘开关（设计 §2.6）：app_setting 键 auto_review:p<id> = {"enabled":bool}。
 *  缺省开启：无行 / enabled 非 boolean → true（读时回落，不在 init.sql 播种，零 DDL）。
 *  独立新键：与 queue_settings:p<id> 等既有键物理隔离，写路径结构性不覆盖既有键值。 */
export async function getAutoReviewEnabled(projectId: number): Promise<boolean> {
  const row = await queryOne<{ value: { enabled?: boolean } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['auto_review:p' + projectId]);
  return typeof row?.value?.enabled === 'boolean' ? row.value.enabled : true;
}

export async function setAutoReviewEnabled(projectId: number, enabled: boolean): Promise<void> {
  if (typeof enabled !== 'boolean') throw new AdapterError('自动复盘开关须为布尔值');
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['auto_review:p' + projectId, JSON.stringify({ enabled })]);
}

/** REQ-2026-1763（D9，设计 docs/design/2026-12-27-req-2026-1763-lease-wait-acquire-registration.md §6.1）：
 *  租约等待响应窗口——notified 行自 notice_sent_at 起超过窗口无恢复证据即回收名额推进下一候选。
 *  app_setting 键 lease_wait_settings:p<id> = {"responseWindowMs":number}；独立新键物理隔离既有键。
 *  缺省 120000（2 分钟）；合法 [30000,1800000] 整数毫秒；非法/缺失读时回落缺省（不在 init.sql 播种，零 DDL）。
 *  sweep 单轮内按项目缓存消费（零新定时器，配置随轮次实时读，切换即生效）。 */
export const DEFAULT_RESPONSE_WINDOW_MS = 120_000;
export const RESPONSE_WINDOW_MIN_MS = 30_000;
export const RESPONSE_WINDOW_MAX_MS = 1_800_000;

export async function getLeaseWaitResponseWindowMs(projectId: number): Promise<number> {
  const row = await queryOne<{ value: { responseWindowMs?: number } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['lease_wait_settings:p' + projectId]);
  const n = Number(row?.value?.responseWindowMs);
  return Number.isInteger(n) && n >= RESPONSE_WINDOW_MIN_MS && n <= RESPONSE_WINDOW_MAX_MS ? n : DEFAULT_RESPONSE_WINDOW_MS;
}

export async function setLeaseWaitResponseWindowMs(projectId: number, responseWindowMs: number): Promise<void> {
  if (!Number.isInteger(responseWindowMs) || responseWindowMs < RESPONSE_WINDOW_MIN_MS || responseWindowMs > RESPONSE_WINDOW_MAX_MS) {
    throw new AdapterError('响应窗口须为 30000–1800000 的整数毫秒');
  }
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['lease_wait_settings:p' + projectId, JSON.stringify({ responseWindowMs })]);
}
