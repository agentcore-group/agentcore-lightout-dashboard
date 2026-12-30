// 验证环境池（方案A，设计 docs/design/2026-12-21-verify-env-pool.md，唯一契约口径）。
// 职责：槽位注册表 CRUD（D4）+ 槽位分配（D5：deploy 空闲选择/逐槽回落、verify 同槽亲和）+ 分配释放（D6）。
// 硬边界：不触碰 K8s/Flow（槽位由运维静态供给，runbook docs/guides/verify-env-pool.md）；
//         互斥权威 = deploy-lease-service（本服务只做候选选择与冲突回落，不自造锁）；
//         不新增定时器；零 requirement/requirement_queue 状态写；不持有云凭证。
// 分配是亲和提示而非互斥锁（D6）：过期分配无害——deploy 重新评估空闲，verify 实时核租约。

import { query, queryOne, exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import {
  acquireLease, listActiveLeases, envLabel, SLOT_ENV_KEY_RE,
  type DeployLeaseDto, type LeaseEnv,
} from './deploy-lease-service';

/* ---------- DTO ---------- */

export interface VerifyEnvSlotDto {
  id: number;
  envKey: string;
  label: string;
  pipelineId: number;
  baseUrl: string;
  namespace: string;
  dbName: string;
  enabled: boolean;
  note: string;
  createdAt: string;
  updatedAt: string;
}

export interface SlotAssignmentDto {
  requirementCode: string;
  holder: string;
  assignedAt: string;
}

export interface SlotWithStateDto extends VerifyEnvSlotDto {
  activeLeases: DeployLeaseDto[];
  assignment: SlotAssignmentDto | null;
}

interface SlotRow {
  id: number | string;
  env_key: string;
  label: string;
  pipeline_id: number | string;
  base_url: string;
  namespace: string;
  db_name: string;
  enabled: boolean;
  note: string;
  created_at: Date | string;
  updated_at: Date | string;
}

function toSlotDto(r: SlotRow): VerifyEnvSlotDto {
  return {
    id: Number(r.id),
    envKey: r.env_key,
    label: r.label,
    pipelineId: Number(r.pipeline_id),
    baseUrl: r.base_url,
    namespace: r.namespace,
    dbName: r.db_name,
    enabled: r.enabled === true,
    note: r.note,
    createdAt: new Date(r.created_at).toISOString(),
    updatedAt: new Date(r.updated_at).toISOString(),
  };
}

/** 与 acquireLease fmtTime 同口径（1653 expiresAtText 解析契约：YYYY-MM-DD HH:MM UTC） */
function fmtTime(v: Date | string): string {
  return new Date(v).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/* ---------- 纯函数（导出供脱库单测） ---------- */

/** 候选排序（D5）：仅 enabled；亲和槽位置顶；其余按 id 升序（确定性，同输入同序） */
export function orderSlotCandidates<T extends { id: number; enabled: boolean }>(slots: T[], affinitySlotId: number | null): T[] {
  return slots
    .filter(s => s.enabled)
    .sort((a, b) => {
      const aa = affinitySlotId != null && a.id === affinitySlotId ? 0 : 1;
      const bb = affinitySlotId != null && b.id === affinitySlotId ? 0 : 1;
      return aa - bb || a.id - b.id;
    });
}

/** 池耗尽 422 文案（D5）：最早到期阻塞租约所在槽位的标准冲突文案（1653 可登记）+ 池占用摘要。
 *  正则全文任意位置匹配（parseLeaseConflict），追加摘要不影响分类。纯函数：leases 为全部生效租约。 */
export function poolBusyDetail(leases: DeployLeaseDto[], slotEnvKeys: string[]): string {
  const keys = new Set(slotEnvKeys);
  const blocking = leases.filter(l => keys.has(l.env));
  const summary = `（验证环境池共 ${slotEnvKeys.length} 个槽位均被占用，等待释放后自动通知）`;
  if (!blocking.length) return `验证环境池槽位均被占用，请稍后重试${summary}`;
  const earliest = blocking.reduce((a, b) => (Date.parse(a.expiresAt) <= Date.parse(b.expiresAt) ? a : b));
  const env = earliest.env;
  const envLeases = blocking.filter(l => l.env === env);
  const deploy = envLeases.find(l => l.purpose === 'deploy');
  if (deploy) {
    return `${envLabel(env)}正在部署（持有者 ${deploy.holder}，租约至 ${fmtTime(deploy.expiresAt)}），请等待其释放或过期后再获取${summary}`;
  }
  const verifies = envLeases.filter(l => l.purpose === 'verify');
  const latest = verifies.reduce((a, b) => (Date.parse(a.expiresAt) >= Date.parse(b.expiresAt) ? a : b));
  return `${envLabel(env)}有 ${verifies.length} 个验证任务占用（${verifies.map(v => v.holder).join('、')}），验证期间禁止部署；请等待验证完成释放租约${summary}`;
}

/* ---------- 注册表 CRUD（D4） ---------- */

export async function listSlots(): Promise<VerifyEnvSlotDto[]> {
  const rows = await query<SlotRow>('SELECT * FROM verify_env_slot ORDER BY id');
  return rows.map(toSlotDto);
}

/** 槽位 + 活跃租约 + 活跃分配（设置页面板与 GET /api/verify-envs 消费） */
export async function listSlotsWithState(): Promise<SlotWithStateDto[]> {
  const slots = await listSlots();
  const leases = await listActiveLeases();
  // 同槽位可被多个需求先后亲和（历史分配不自动解除）：展示取最近一次（assigned_at 降序）
  const assigns = await query<{ requirement_code: string; slot_id: number | string; holder: string; assigned_at: Date | string }>(
    'SELECT requirement_code, slot_id, holder, assigned_at FROM verify_env_assignment WHERE released_at IS NULL ORDER BY assigned_at DESC, requirement_code');
  return slots.map(s => ({
    ...s,
    activeLeases: leases.filter(l => l.env === s.envKey),
    assignment: (() => {
      const a = assigns.find(x => Number(x.slot_id) === s.id);
      return a ? { requirementCode: a.requirement_code, holder: a.holder, assignedAt: new Date(a.assigned_at).toISOString() } : null;
    })(),
  }));
}

export interface RegisterSlotInput {
  envKey: string; label?: string; pipelineId: number; baseUrl: string;
  namespace?: string; dbName?: string; note?: string;
}

export async function registerSlot(input: RegisterSlotInput): Promise<VerifyEnvSlotDto> {
  if (!SLOT_ENV_KEY_RE.test(input.envKey)) {
    throw new AdapterError('槽位键须为 verification-N（N=1..99），如 verification-1');
  }
  const dup = await queryOne<{ id: string }>('SELECT id FROM verify_env_slot WHERE env_key = $1', [input.envKey]);
  if (dup) throw new AdapterError(`槽位 ${input.envKey} 已注册（id=${dup.id}）：如需修改请用编辑`);
  const rows = await query<SlotRow>(
    `INSERT INTO verify_env_slot (env_key, label, pipeline_id, base_url, namespace, db_name, note)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [input.envKey, (input.label ?? '').slice(0, 64), input.pipelineId, input.baseUrl.slice(0, 255),
     (input.namespace ?? '').slice(0, 64), (input.dbName ?? '').slice(0, 64), (input.note ?? '').slice(0, 200)]);
  return toSlotDto(rows[0]);
}

export interface UpdateSlotInput {
  label?: string; pipelineId?: number; baseUrl?: string; namespace?: string;
  dbName?: string; enabled?: boolean; note?: string;
}

/** 更新槽位；不存在返回 null（路由 404）。显式 updated_at（UTC 纪律）。 */
export async function updateSlot(id: number, patch: UpdateSlotInput): Promise<VerifyEnvSlotDto | null> {
  const sets: string[] = [];
  const vals: unknown[] = [];
  const push = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
  if (patch.label !== undefined) push('label', patch.label.slice(0, 64));
  if (patch.pipelineId !== undefined) push('pipeline_id', patch.pipelineId);
  if (patch.baseUrl !== undefined) push('base_url', patch.baseUrl.slice(0, 255));
  if (patch.namespace !== undefined) push('namespace', patch.namespace.slice(0, 64));
  if (patch.dbName !== undefined) push('db_name', patch.dbName.slice(0, 64));
  if (patch.enabled !== undefined) push('enabled', patch.enabled);
  if (patch.note !== undefined) push('note', patch.note.slice(0, 200));
  if (!sets.length) {
    const rows = await query<SlotRow>('SELECT * FROM verify_env_slot WHERE id = $1', [id]);
    return rows[0] ? toSlotDto(rows[0]) : null;
  }
  vals.push(id);
  const rows = await query<SlotRow>(
    `UPDATE verify_env_slot SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${vals.length} RETURNING *`, vals);
  return rows[0] ? toSlotDto(rows[0]) : null;
}

/** 删除槽位（守卫：活跃租约/活跃分配 → 422）；不存在返回 false（路由 404） */
export async function deleteSlot(id: number): Promise<boolean> {
  const rows = await query<SlotRow>('SELECT * FROM verify_env_slot WHERE id = $1', [id]);
  if (!rows[0]) return false;
  const slot = toSlotDto(rows[0]);
  const leases = await listActiveLeases(slot.envKey as LeaseEnv);
  if (leases.length) {
    throw new AdapterError(`槽位 ${slot.envKey} 有 ${leases.length} 个生效租约（${leases.map(l => l.holder).join('、')}），请先释放再删除`);
  }
  const n = await queryOne<{ cnt: string }>(
    'SELECT count(*)::text AS cnt FROM verify_env_assignment WHERE slot_id = $1 AND released_at IS NULL', [id]);
  if (Number(n?.cnt ?? 0) > 0) {
    throw new AdapterError(`槽位 ${slot.envKey} 有活跃需求分配，请先解除分配（POST /api/verify-envs/assignments/release）再删除`);
  }
  await exec('DELETE FROM verify_env_slot WHERE id = $1', [id]);
  return true;
}

/* ---------- 分配（D5/D6） ---------- */

async function getActiveAssignment(requirementCode: string): Promise<{ slotId: number; holder: string } | null> {
  const r = await queryOne<{ slot_id: number | string; holder: string }>(
    'SELECT slot_id, holder FROM verify_env_assignment WHERE requirement_code = $1 AND released_at IS NULL', [requirementCode]);
  return r ? { slotId: Number(r.slot_id), holder: r.holder } : null;
}

async function upsertAssignment(requirementCode: string, slotId: number, holder: string): Promise<void> {
  await exec(
    `INSERT INTO verify_env_assignment (requirement_code, slot_id, holder)
     VALUES ($1,$2,$3)
     ON CONFLICT (requirement_code) DO UPDATE
       SET slot_id = EXCLUDED.slot_id, holder = EXCLUDED.holder, released_at = NULL, assigned_at = NOW(), updated_at = NOW()`,
    [requirementCode, slotId, holder]);
}

export interface AcquireSlotInput {
  holder: string;
  requirementCode?: string;
  note?: string;
  ttlMs?: number;
}

export interface AcquireSlotResult { lease: DeployLeaseDto; slot: VerifyEnvSlotDto }

/** deploy 获取（D5）：同持有者已有槽位 deploy 租约 → 原位续期；否则亲和优先 + 逐槽回落；
 *  全占 → 422 标准冲突文案（poolBusyDetail，1653 可登记等待）。成功且带 requirementCode → upsert 分配。 */
export async function acquireSlotDeploy(input: AcquireSlotInput): Promise<AcquireSlotResult> {
  const holder = input.holder.trim();
  if (!holder) throw new AdapterError('租约持有者标识不能为空');
  const slots = await listSlots();
  const enabled = slots.filter(s => s.enabled);
  if (!enabled.length) {
    throw new AdapterError('验证环境池未注册任何启用的槽位：请先由管理员注册（设置页「验证环境池」面板或 POST /api/verify-envs/slots）');
  }
  const active = await listActiveLeases();

  // 续期路径：同持有者已持有某槽位 deploy 租约 → 原位续期（心跳语义与 acquireLease 一致）
  const mine = active.find(l => l.purpose === 'deploy' && l.holder === holder && SLOT_ENV_KEY_RE.test(l.env));
  if (mine) {
    const slot = slots.find(s => s.envKey === mine.env);
    if (slot) {
      const lease = await acquireLease({ env: mine.env as LeaseEnv, purpose: 'deploy', holder, note: input.note, ttlMs: input.ttlMs });
      if (input.requirementCode) await upsertAssignment(input.requirementCode, slot.id, holder);
      return { lease, slot };
    }
  }

  const affinity = input.requirementCode ? await getActiveAssignment(input.requirementCode) : null;
  const ordered = orderSlotCandidates(enabled, affinity?.slotId ?? null);
  for (const slot of ordered) {
    try {
      const lease = await acquireLease({ env: slot.envKey as LeaseEnv, purpose: 'deploy', holder, note: input.note, ttlMs: input.ttlMs });
      if (input.requirementCode) await upsertAssignment(input.requirementCode, slot.id, holder);
      return { lease, slot };
    } catch (e) {
      if (e instanceof AdapterError) continue; // 该槽冲突 → 试下一槽（acquireLease 咨询锁保证并发安全）
      throw e;
    }
  }
  throw new AdapterError(poolBusyDetail(active, enabled.map(s => s.envKey)));
}

/** verify 获取（D5）：显式 slotKey 优先，否则需求活跃分配（亲和）；无分配 422 指引先经 deploy。
 *  冲突文案由 acquireLease 原样抛出（deploy-freeze/续期语义镜像 verification）。verify 不创建分配。 */
export async function acquireSlotVerify(input: AcquireSlotInput & { slotKey?: string }): Promise<AcquireSlotResult> {
  const holder = input.holder.trim();
  if (!holder) throw new AdapterError('租约持有者标识不能为空');
  let slot: VerifyEnvSlotDto | undefined;
  if (input.slotKey) {
    if (!SLOT_ENV_KEY_RE.test(input.slotKey)) throw new AdapterError('槽位键须为 verification-N（N=1..99）');
    slot = (await listSlots()).find(s => s.envKey === input.slotKey);
    if (!slot) throw new AdapterError(`槽位 ${input.slotKey} 未注册`);
  } else {
    if (!input.requirementCode) throw new AdapterError('verify 获取需要 requirementCode（亲和分配）或显式 slotKey');
    const a = await getActiveAssignment(input.requirementCode);
    if (!a) throw new AdapterError(`需求 ${input.requirementCode} 未分配验证槽位：请先经部署获取（POST /api/verify-envs/acquire，purpose=deploy）`);
    slot = (await listSlots()).find(s => s.id === a.slotId);
    if (!slot) throw new AdapterError(`需求 ${input.requirementCode} 分配的槽位已不存在：请重新经部署获取`);
  }
  if (!slot.enabled) throw new AdapterError(`槽位 ${slot.envKey} 已停用：请联系管理员启用或改派`);
  const lease = await acquireLease({ env: slot.envKey as LeaseEnv, purpose: 'verify', holder, note: input.note, ttlMs: input.ttlMs });
  return { lease, slot };
}

/** 解除分配（D6）：置 released_at；无活跃分配 422。租约不受影响（互斥权威永远是租约）。 */
export async function releaseAssignment(requirementCode: string): Promise<void> {
  const n = await exec(
    'UPDATE verify_env_assignment SET released_at = NOW(), updated_at = NOW() WHERE requirement_code = $1 AND released_at IS NULL',
    [requirementCode]);
  if (!n) throw new AdapterError(`需求 ${requirementCode} 无活跃槽位分配`);
}
