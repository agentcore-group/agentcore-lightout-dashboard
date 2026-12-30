// REQ-2026-1769（产线观测 E00）：「团队效能」页签可见性能力位（项目级配置/能力开关）。
// app_setting 键 observation_capabilities:p<id> = {"teamEfficiencyVisible":bool}；
// 缺省隐藏（E04 未交付）：无行 / teamEfficiencyVisible 非 boolean → false（读时回落，不在 init.sql 播种，零 DDL）。
// 独立新键：与 queue_settings:p<id> / auto_review:p<id> 等既有键物理隔离，写路径结构性不覆盖既有键值。
// 本服务只承载能力位读写，不触碰既有任务/事件/复盘/批次对比接口的数据口径。
import { exec, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';

/** 能力位 DTO：visible 供前端隐藏页签；reason 为中文用户可见文案（URL 直达兜底提示） */
export interface ObservationCapabilities {
  teamEfficiency: { visible: boolean; reason: string };
}

export const TEAM_EFFICIENCY_HIDDEN_REASON = 'E04 未交付，团队效能页签暂不可见';
export const TEAM_EFFICIENCY_VISIBLE_REASON = '团队效能页签已开放';

/** 读时回落：仅 boolean true 才可见，其余（缺行/非法值/false）一律隐藏（E04 未交付语义） */
export async function getTeamEfficiencyVisible(projectId: number): Promise<boolean> {
  const row = await queryOne<{ value: { teamEfficiencyVisible?: boolean } }>(
    'SELECT value FROM app_setting WHERE "key" = $1', ['observation_capabilities:p' + projectId]);
  return row?.value?.teamEfficiencyVisible === true;
}

export async function getObservationCapabilities(projectId: number): Promise<ObservationCapabilities> {
  const visible = await getTeamEfficiencyVisible(projectId);
  return {
    teamEfficiency: { visible, reason: visible ? TEAM_EFFICIENCY_VISIBLE_REASON : TEAM_EFFICIENCY_HIDDEN_REASON },
  };
}

/** UPSERT 显式 updated_at（仓库纪律：无 ON UPDATE 触发器）；仅写本项目独立键 */
export async function setTeamEfficiencyVisible(projectId: number, visible: boolean): Promise<void> {
  if (typeof visible !== 'boolean') throw new AdapterError('团队效能可见性开关须为布尔值');
  await exec(
    'INSERT INTO app_setting ("key", value, updated_at) VALUES ($1, $2::jsonb, NOW()) ' +
    'ON CONFLICT ("key") DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()',
    ['observation_capabilities:p' + projectId, JSON.stringify({ teamEfficiencyVisible: visible })]);
}