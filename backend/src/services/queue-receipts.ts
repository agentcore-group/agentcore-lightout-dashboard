// M6 资源绑定与设计回执（结果资源清单并入、资料/规范回执事件主通道与结果兜底通道、脱敏日志）。
// REQ-2026-2897 热点拆分自 requirement-queue-service.ts（逐字搬移，行为零变化）；唯一设计契约：docs/design/2026-12-20-requirement-queue-service-split.md §2.2/§3。

import { readTaskFile, type TeamTaskEvent, type TeamTaskResult } from '../adapters/agentteams-task';
import { mergeIntoSelected } from './project-service';
import { isEmptyManifest, parseResourceManifest } from './task-resource-manifest';
import { loadManifestItems, upsertAssetReads } from './design-asset-service';
import { entriesFromEvents, parseAssetReadFromText } from './asset-read-receipt';
import { loadVersionItems, upsertDsReads } from './design-system-service';
import { dsEntriesFromEvents, parseDsReadFromText } from './design-system-receipt';
import { addRequirementEvent } from './requirement-service';
import type { QueueRow } from './queue-store';

/** 方案 A：验收时把任务结果携带的资源清单确定性并入归属项目（不靠名字）。
 *  绑定失败不阻塞任务完成；无清单则静默跳过（回退到命名自动探查）。 */
export async function bindResourcesFromResults(
  entry: QueueRow, results: TeamTaskResult[], baseUrl: string, accessToken: string, taskId: string,
): Promise<void> {
  try {
    // 交付正文（含资源清单）常承载于结果附件文件（fileRefs，如 final-report.md），而非内联 summary；
    // 逐个读取附件内容，作为伪结果并入解析集，复用同一解析器。读取失败不阻塞。
    const augmented: TeamTaskResult[] = [...results];
    for (const r of results) {
      for (const ref of r.fileRefs || []) {
        const text = await readTaskFile({ baseUrl, accessToken, taskId, fileRef: ref }).catch(() => '');
        if (text) augmented.push({ resultId: r.resultId, status: r.status, version: r.version, summary: text, subTaskId: null, raw: {}, fileRefs: [] });
      }
    }
    const manifest = parseResourceManifest(augmented);
    if (isEmptyManifest(manifest)) return;
    const bound: string[] = [];
    for (const id of manifest.repo) {
      if (await mergeIntoSelected(entry.project_id, 'repo', id)) bound.push(id);
    }
    for (const id of manifest.cicd) {
      if (await mergeIntoSelected(entry.project_id, 'cicd', id)) bound.push(id);
    }
    if (bound.length) {
      await addRequirementEvent(entry.requirement_id, 'agent_resource_bound', null,
        `已按任务结果自动纳入 ${bound.length} 个资源：${bound.join('、')}`,
        { projectId: entry.project_id, resources: bound });
    }
  } catch (e) {
    // 资源绑定是加分项，失败不影响任务验收；仅记录时间线
    await addRequirementEvent(entry.requirement_id, 'agent_resource_bind_failed', null,
      `任务结果资源自动纳入失败：${(e as Error).message}`, {}).catch(() => undefined);
  }
}

/** REQ-2026-1512：读取回执主通道（设计 §8.2/§8.4）——30s poller 顺带读取 TL 回执事件，
 *  按 createdAt 升序 last-wins upsert（failed→read 重试覆盖）；回执集合有变化才写一条边沿时间线事件
 *  （仿 observeTeamTask 边沿纪律，禁止 30s 刷屏）。仅处理绑定了清单的条目；best-effort 不阻塞收敛。
 *  读取失败绝不触发新派发：重试由 TL 在原任务内重读后再次回传（契约条款约束）。
 *  REQ-2026-1513：事件由 monitorHead 统一拉取后传入（与规范回执共用同一次 listTaskEvents，
 *  本地双过滤，零新增 API 调用，设计 §7.6）；解析/upsert 语义逐字不变。 */
export async function collectAssetReadEvents(entry: QueueRow, taskId: string, events: TeamTaskEvent[]): Promise<void> {
  if (entry.asset_manifest_id == null) return;
  const m = await loadManifestItems(Number(entry.asset_manifest_id));
  if (!m) return; // 清单极端删除：跳过（执行历史 SET NULL 已兜底大部分）
  // DEF-05：不传服务端 type 过滤（天然兼容过滤参数/包络差异），拉取后本地按 type 过滤
  // + createdAt 升序 + 解析（entriesFromEvents 纯函数管线，混杂非回执事件天然跳过）。
  // R5 根因：at-cli --content receipt='<JSON>' 实际落库为对象形态，旧解析仅认字符串形态 → 恒 null；
  // 现三形态兼容（对象/字符串/直挂，见 receiptFromEventContent）。
  const entries = entriesFromEvents(events, m.id, m.items);
  if (!entries.length) return;
  // 条目按时间序展开，upsert 顺序处理即 last-wins（与逐事件 upsert 终态等价）
  const r = await upsertAssetReads({
    requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id),
    taskId, manifestId: m.id, items: m.items, entries, source: 'event',
  });
  if (r.changed) {
    await addRequirementEvent(entry.requirement_id, 'assets_read_updated', null,
      `设计资料读取状态更新（taskId=${taskId}）：已读取 ${r.read}/${m.items.length}，失败 ${r.failed}，未读取 ${r.unread}`,
      { taskId, manifestId: m.id, read: r.read, failed: r.failed, unread: r.unread }).catch(() => undefined);
  }
}

/** REQ-2026-1513：设计规范回执主通道（设计 §7.5）——与资料回执共用同一次事件拉取，
 *  本地按 design_system_read_reported 过滤（dsEntriesFromEvents 纯函数管线）；
 *  last-wins upsert + 边沿事件纪律与 DTC-01 完全同构；独立事件类型/表，两类回执互不串单。 */
export async function collectDsReadEvents(entry: QueueRow, taskId: string, events: TeamTaskEvent[]): Promise<void> {
  if (entry.design_system_version_id == null) return;
  const v = await loadVersionItems(Number(entry.design_system_version_id));
  if (!v) return; // 版本极端删除：跳过（执行历史 SET NULL 已兜底大部分）
  const entries = dsEntriesFromEvents(events, v.id, v.items);
  if (!entries.length) return;
  const r = await upsertDsReads({
    requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id),
    taskId, versionId: v.id, items: v.items, entries, source: 'event',
  });
  if (r.changed) {
    await addRequirementEvent(entry.requirement_id, 'design_system_read_updated', null,
      `设计规范读取状态更新（taskId=${taskId}）：已读取 ${r.read}/${v.items.length}，失败 ${r.failed}，未读取 ${r.unread}`,
      { taskId, versionId: v.id, read: r.read, failed: r.failed, unread: r.unread }).catch(() => undefined);
  }
}

/** DEF-05：回执通道失败脱敏日志（观测前提，替代静默吞异常）——含 scope/taskId/entryId/错误消息片段（≤200 字符），
 *  Bearer 令牌形态一律替换，绝不记录令牌。导出供探针断言。 */
export function logAssetReadError(scope: string, taskId: string, entryId: number, e: unknown): void {
  const raw = e instanceof Error ? e.message : String(e);
  const msg = raw.replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, 'Bearer [REDACTED]').slice(0, 200);
  console.error(`[queue-poller] ${scope}失败（taskId=${taskId}, entryId=${entryId}）：${msg}`);
}

/** REQ-2026-1512：回执兜底通道（设计 §8.2/§8.4）——验收/完成时解析结果 summary 与文本附件的
 *  heideng-assets-read 围栏块（同 bindResourcesFromResults 附件增广手法），只补缺（ON CONFLICT DO NOTHING），
 *  已有事件回执绝不被结果块覆盖（结果块可能滞后）。最新结果优先，命中即停。 */
export async function fillAssetReadsFromResults(
  entry: QueueRow, results: TeamTaskResult[], baseUrl: string, token: string, taskId: string,
): Promise<void> {
  if (entry.asset_manifest_id == null || !results.length) return;
  const m = await loadManifestItems(Number(entry.asset_manifest_id));
  if (!m) return;
  const readText = (fileRef: string) => readTaskFile({ baseUrl, accessToken: token, taskId, fileRef }).catch(() => '');
  for (const r of results) {
    const texts: string[] = [r.summary];
    let reads = 0;
    for (const ref of r.fileRefs) {
      if (reads >= 8) break;
      if (!/\.(md|txt)$/i.test(ref)) continue;
      reads++;
      const text = await readText(ref);
      if (text && text.length <= 1_000_000) texts.push(text);
    }
    for (const t of texts) {
      const entries = parseAssetReadFromText(t, m.id, m.items);
      if (!entries?.length) continue;
      const up = await upsertAssetReads({
        requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id),
        taskId, manifestId: m.id, items: m.items, entries, source: 'result',
      });
      if (up.changed) {
        await addRequirementEvent(entry.requirement_id, 'assets_read_updated', null,
          `设计资料读取回执已补缺（taskId=${taskId}，结果围栏块）：已读取 ${up.read}/${m.items.length}，失败 ${up.failed}，未读取 ${up.unread}`,
          { taskId, manifestId: m.id, source: 'result', read: up.read, failed: up.failed, unread: up.unread }).catch(() => undefined);
      }
      return; // 命中即停（最新结果优先）
    }
  }
}

/** REQ-2026-1513：设计规范回执兜底通道（设计 §7.5）——验收/完成时解析结果 summary 与文本附件的
 *  heideng-design-system-read 围栏块（同 fillAssetReadsFromResults 附件增广手法），只补缺不覆盖；
 *  与 DTC-01 资料围栏块完全独立（不同语言标记/事件类型/表），互不干扰。 */
export async function fillDsReadsFromResults(
  entry: QueueRow, results: TeamTaskResult[], baseUrl: string, token: string, taskId: string,
): Promise<void> {
  if (entry.design_system_version_id == null || !results.length) return;
  const v = await loadVersionItems(Number(entry.design_system_version_id));
  if (!v) return;
  const readText = (fileRef: string) => readTaskFile({ baseUrl, accessToken: token, taskId, fileRef }).catch(() => '');
  for (const r of results) {
    const texts: string[] = [r.summary];
    let reads = 0;
    for (const ref of r.fileRefs) {
      if (reads >= 8) break;
      if (!/\.(md|txt)$/i.test(ref)) continue;
      reads++;
      const text = await readText(ref);
      if (text && text.length <= 1_000_000) texts.push(text);
    }
    for (const t of texts) {
      const entries = parseDsReadFromText(t, v.id, v.items);
      if (!entries?.length) continue;
      const up = await upsertDsReads({
        requirementId: Number(entry.requirement_id), projectId: Number(entry.project_id),
        taskId, versionId: v.id, items: v.items, entries, source: 'result',
      });
      if (up.changed) {
        await addRequirementEvent(entry.requirement_id, 'design_system_read_updated', null,
          `设计规范读取回执已补缺（taskId=${taskId}，结果围栏块）：已读取 ${up.read}/${v.items.length}，失败 ${up.failed}，未读取 ${up.unread}`,
          { taskId, versionId: v.id, source: 'result', read: up.read, failed: up.failed, unread: up.unread }).catch(() => undefined);
      }
      return; // 命中即停（最新结果优先）
    }
  }
}
