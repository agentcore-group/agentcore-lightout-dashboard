// REQ-2026-1653：租约等待与自动恢复（设计 docs/design/2026-12-20-req-2026-1653-lease-wait-auto-recovery.md，唯一契约口径）。
// 职责：租约冲突阻塞的双证据登记（D2）→ 公平唤醒与原子名额预留（D5/D6/D7）→ 仅原任务室 @TL 通知（D9）
//       → 父+子双条件回读核验（D10）→ 退避重试与人工兜底（D11）→ 四类事件恰一条（D12）→ 诊断/阻塞详情只读展示（D13）。
// 硬边界：零 requirement_queue/requirement 状态写；不强制释放租约；不调 resumeTeamTask；不改团队配置与 Skill；
//         不新增定时器（挂既有 30s pollQueueOnce / release 监听 / 启动链 / 5min 节流扫描）；
//         requirement-team-service / requirement-tl-comm-service / claimHead 零改动。
// 防环（D14/R16）：队列行读取器经 registerLeaseWaitRowsLoader 注入（index.ts 启动注册 loadActiveQueueRows），
//         观测缓存经 requirement-service 既有读取器只读消费；本模块不顶层 import queue-store/queue-observation/queue-dispatch；
//         释放监听用 var 提升注册范式（requirement-service L464 先例）；QueueRow 仅类型 import（编译期擦除）。
// REQ-2026-1763（1653 二期，设计 docs/design/2026-12-27-req-2026-1763-lease-wait-acquire-registration.md）：
//         申请时登记（registerLeaseWaitFromAcquire，结构化冲突权威、不依赖 blocked/语料）→ 同前缀去重仅更新占用者 →
//         阻塞登记原位升级申请行 → 获租即时收敛 recovered(acquired) 停发 → acquire 行 sweep/通知判定不依赖父 blocked →
//         响应窗口可配置（lease_wait_settings:p<id>，缺省 120s）无响应推进下一候选 → 占用口径来源感知（D10）。
//         一期 blocked 口径与 claimHead/队列状态写零改动红线逐字不变。

import { randomBytes } from 'node:crypto';
import { exec, pool, query, queryOne, withTx } from '../db/pool';
import {
  listActiveLeases, registerLeaseReleaseListener, isVerificationEnv, envLabel, resolveHolderReqCode,
  type DeployLeaseDto, type LeaseEnv, type LeasePurpose, type LeaseConflictInfo, type LeaseConflictError,
} from './deploy-lease-service';
import { resolveBoundTaskContext, type BoundTaskContext } from './agent-team-service';
import { getTeamTask, listTaskEvents, listTaskResults } from '../adapters/agentteams-task';
import { readRoomMessages, sendRoomMessage } from '../adapters/matrix-room';
import { addRequirementEvent, readTeamTaskObservation } from './requirement-service';
import { countOccupied, type OccupiedWaitRow } from './queue-dispatch-rules';
import {
  getQueueMaxParallel, getLeaseWaitResponseWindowMs,
  DEFAULT_RESPONSE_WINDOW_MS, RESPONSE_WINDOW_MIN_MS, RESPONSE_WINDOW_MAX_MS,
} from './queue-settings';
import type { QueueRow } from './queue-store';

/* ---------- 常量（契约组成部分，导出供单测构造边界） ---------- */

/** 诊断 leaseWaits.items 上限（设计 §8.1；超出 truncated:true，total 真实计数） */
export const LEASE_WAIT_DIAG_MAX_ITEMS = 50;
/** 通知后无进展回读超时（设计 D11/§6.2：10 分钟）。
 *  @deprecated REQ-2026-1763（D9）：一期固定超时停止消费，由可配置响应窗口取代
 *  （queue-settings getLeaseWaitResponseWindowMs，缺省 120000ms）；常量保留导出仅为兼容，无消费方。 */
export const READBACK_TIMEOUT_MS = 600_000;
/** REQ-2026-1763（D9）：响应窗口常量唯一事实源在 queue-settings，此处转导出供单测/消费方就近引用 */
export { DEFAULT_RESPONSE_WINDOW_MS, RESPONSE_WINDOW_MIN_MS, RESPONSE_WINDOW_MAX_MS };
/** 退避序列定稿（设计 D11：第 n 次重试后 now+backoff[n-1]，30s sweep 粒度生效） */
export const BACKOFF_RETRY_MS: readonly number[] = [60_000, 120_000, 240_000];
/** 发送尝试上限（含首次共至多 4 次；send_attempts 计数发送尝试——含失败，保证持续失败场景超限转 manual，S3） */
export const MAX_SEND_ATTEMPTS = 4;
/** 登记补偿扫描节流（设计 §4.1：≥5 分钟；模块级时间戳重启清零 → 启动后首轮即扫） */
export const REG_SCAN_INTERVAL_MS = 300_000;
/** 公平选择老化步长（设计 D5：每 30 分钟提升一级，至多到 0） */
export const AGING_STEP_MS = 30 * 60_000;

export type ConflictType = 'deploy-busy' | 'verify-freeze' | 'deploy-freeze';
export type LeaseWaitStatus = 'waiting' | 'notified' | 'recovered' | 'manual' | 'superseded';

const PURPOSE_LABEL: Record<string, string> = { deploy: '部署', verify: '验证' };
const CONFLICT_LABEL: Record<string, string> = { 'deploy-busy': '部署占用', 'verify-freeze': '验证冻结', 'deploy-freeze': '部署冻结' };
const STATUS_LABEL: Record<string, string> = {
  waiting: '等待租约释放', notified: '已通知·待回读', recovered: '已恢复', manual: '人工兜底', superseded: '已失效',
};
/** REQ-2026-1763（D13/§8.2）：等待来源标签（acquire=申请时登记 / blocked=阻塞登记；旧行缺省回落 blocked） */
const SOURCE_LABEL: Record<string, string> = { acquire: '申请时登记', blocked: '阻塞登记' };
/** 子任务「实际进展」状态集（设计 §6.1：送达/回复/心跳一律不作证据，只消费状态与结果版本） */
const SUB_PROGRESS_STATES = new Set(['in_progress', 'pending_review', 'completed']);
const ACTIVE_STATUSES = ['waiting', 'notified', 'manual'];

/* ---------- 行模型（pg 运行期：BIGINT=字符串、TIMESTAMPTZ=Date、JSONB=对象；归一助手统一消费） ---------- */

export interface BlockedSubSnapshot { subTaskId: string; title: string }
export interface NoticeRecord { attempt: number; sentAt: string; eventId: string; outcome: 'sent' | 'delivered-recheck' }

export interface LeaseWaitRow {
  id: number | string;
  project_id: number;
  requirement_id: number | string;
  queue_entry_id: number | string;
  env: string;
  purpose: string;
  conflict_type: string;
  round_no: number | null;
  attempt: number;
  parent_task_id: string;
  sub_task_id: string | null;
  block_batch: string;
  status: string;
  priority: string;
  blocked_subtasks: BlockedSubSnapshot[];
  holder_snapshot: string;
  expires_at_snapshot: Date | string | null;
  reason_snapshot: string;
  registered_at: Date | string;
  notified_at: Date | string | null;
  notice_sent_at: Date | string | null;
  notices: NoticeRecord[];
  send_attempts: number;
  next_retry_at: Date | string | null;
  recovered_at: Date | string | null;
  recovery_kind: string | null;
  manual_at: Date | string | null;
  manual_reason: string | null;
  superseded_at: Date | string | null;
  superseded_reason: string | null;
  /** REQ-2026-1763（D4/D6）：等待来源 blocked=阻塞边沿登记（一期，存量缺省）| acquire=申请冲突登记（二期） */
  source: string;
  created_at: Date | string;
  updated_at: Date | string;
}

/** join 需求行后的等待行（登记失效检测需要 requirement.team_task_id 实时值；展示需要 code/title） */
export interface LeaseWaitJoinedRow extends LeaseWaitRow {
  requirement_code: string;
  requirement_title: string;
  req_team_task_id: string | null;
}

function ms(v: Date | string | null | undefined): number { return v ? new Date(v).getTime() : 0; }
function iso(v: Date | string | null | undefined): string | null { return v ? new Date(v).toISOString() : null; }

/* ---------- 纯函数：租约冲突分类器（D2，AC1；双证据 = 语料命中 + 实时核实，缺一不登记） ---------- */

export interface ParsedLeaseConflict {
  conflictType: ConflictType;
  env: LeaseEnv;
  purpose: LeasePurpose;
  holder: string;
  /** 语料中的到期文案（「YYYY-MM-DD HH:MM UTC」）；verify-freeze 无到期段 → null */
  expiresAtText: string | null;
}

// 三型模板正则：固定文案骨架逐字来自 acquireLease（deploy-lease-service），变量段捕获。
// ①与③共享前缀「验证环境正在部署」，以尾部子句区分；匹配顺序 ③→②→①（尾句锚定，确定性，设计 §2.1）。
// 验证环境池（2026-12-21 方案A D7）：可选槽位段「#N」→ env=verification-N；无槽位段 = legacy verification。
const RE_DEPLOY_FREEZE = /验证环境(?:#([0-9]{1,2}))?正在部署（持有者 (.+?)，租约至 (.+?)），请部署完成后再开始验证/;
const RE_VERIFY_FREEZE = /验证环境(?:#([0-9]{1,2}))?有 (\d+) 个验证任务占用（(.+?)），验证期间禁止部署；请等待验证完成释放租约/;
const RE_DEPLOY_BUSY = /(集成环境|验证环境(?:#([0-9]{1,2}))?)正在部署（持有者 (.+?)，租约至 (.+?)），请等待其释放或过期后再获取/;

/** 槽位捕获段 → LeaseEnv（正则已保证数字；legacy 无段 = verification） */
function slotEnvOf(capture: string | undefined): LeaseEnv {
  return capture ? (`verification-${capture}` as LeaseEnv) : 'verification';
}

/** 语料解析（纯函数）：全文任意位置匹配三型模板；无命中 → null（仅 422/关键词/人工确认/权限/执行异常不登记）。
 *  安全截断 8000 字；holder/到期解析失败不阻塞分类（快照可空，冲突在位以实时核实为准）。 */
export function parseLeaseConflict(reasonText: string): ParsedLeaseConflict | null {
  const text = String(reasonText ?? '').slice(0, 8000);
  if (!text) return null;
  let m = RE_DEPLOY_FREEZE.exec(text);
  if (m) return { conflictType: 'deploy-freeze', env: slotEnvOf(m[1]), purpose: 'verify', holder: m[2], expiresAtText: m[3] };
  m = RE_VERIFY_FREEZE.exec(text);
  if (m) return { conflictType: 'verify-freeze', env: slotEnvOf(m[1]), purpose: 'deploy', holder: m[3], expiresAtText: null };
  m = RE_DEPLOY_BUSY.exec(text);
  if (m) {
    return {
      conflictType: 'deploy-busy', env: m[1] === '集成环境' ? 'integration' : slotEnvOf(m[2]),
      purpose: 'deploy', holder: m[3], expiresAtText: m[4],
    };
  }
  return null;
}

export interface ActiveConflictInfo { conflictType: ConflictType; holder: string; expiresAt: string | null }
/** 租约最小结构子集（DeployLeaseDto 结构可赋值；脱库单测可构造） */
export interface LeaseLike { env: string; purpose: string; holder: string; expiresAt: string; releasedAt?: string | null }

/** 实时核实（纯函数，规则与 acquireLease 镜像，设计 §2.2）：
 *  deploy：同环境生效 deploy → deploy-busy（优先）；verification 族生效 verify → verify-freeze；
 *  verify（仅 verification 族，含池槽位）：生效 deploy → deploy-freeze；无冲突 → null（不登记/继续等待）。
 *  过期/已释放租约不算（生效判定以传入 nowMs 为准，与 DB 时钟权威口径一致）。 */
export function activeConflict(leases: LeaseLike[], env: LeaseEnv, purpose: LeasePurpose, nowMs: number): ActiveConflictInfo | null {
  const active = leases.filter(l => l.env === env && !l.releasedAt && Date.parse(l.expiresAt) > nowMs);
  const deploy = active.find(l => l.purpose === 'deploy');
  if (purpose === 'deploy') {
    if (deploy) return { conflictType: 'deploy-busy', holder: deploy.holder, expiresAt: new Date(deploy.expiresAt).toISOString() };
    if (isVerificationEnv(env)) {
      const verifies = active.filter(l => l.purpose === 'verify');
      if (verifies.length) {
        // 冻结至全部 verify 释放/过期：快照到期取最晚者（保守口径，展示 best-effort，权威以实时核实为准）
        const latest = verifies.reduce((a, b) => (Date.parse(a.expiresAt) >= Date.parse(b.expiresAt) ? a : b));
        return {
          conflictType: 'verify-freeze',
          holder: verifies.map(v => v.holder).join('、').slice(0, 64),
          expiresAt: new Date(latest.expiresAt).toISOString(),
        };
      }
    }
    return null;
  }
  if (!isVerificationEnv(env)) return null; // verify 租约仅适用于 verification 族（含池槽位）
  if (deploy) return { conflictType: 'deploy-freeze', holder: deploy.holder, expiresAt: new Date(deploy.expiresAt).toISOString() };
  return null;
}

/* ---------- 纯函数：公平选择（D5，AC2 防饥饿） ---------- */

/** 优先级基秩：P0=0/P1=1/P2=2/其它=3 */
function priorityRank(priority: string): number {
  return priority === 'P0' ? 0 : priority === 'P1' ? 1 : priority === 'P2' ? 2 : 3;
}

/** 有效秩 = max(0, priorityRank − floor(waitMinutes/30))；waitMinutes 自 registered_at 起算（跨重试累计）。
 *  老化每 30 分钟提升一级、至多到 0 → 任何行最长 60 分钟后必达最高优先级组（P2 基秩 2）。 */
export function effectivePriorityRank(priority: string, registeredAtMs: number, nowMs: number): number {
  const waitMinutes = Math.max(0, Math.floor((nowMs - registeredAtMs) / 60_000));
  return Math.max(0, priorityRank(priority) - Math.floor(waitMinutes / 30));
}

/** 确定性公平排序：effectiveRank 升序 → registered_at 升序（FIFO）→ id 升序（同输入同序，纯函数不改动入参） */
export function fairOrderWaits<T extends { id: number | string; priority: string; registered_at: Date | string }>(rows: T[], nowMs: number): T[] {
  return [...rows].sort((a, b) => {
    const ra = effectivePriorityRank(a.priority, ms(a.registered_at), nowMs);
    const rb = effectivePriorityRank(b.priority, ms(b.registered_at), nowMs);
    return ra - rb || ms(a.registered_at) - ms(b.registered_at) || Number(a.id) - Number(b.id);
  });
}

/* ---------- 纯函数：退避重试（D11，AC5） ---------- */

/** 失败后排期延迟：sendAttempts=已发送尝试次数（含本次失败）。1→60s/2→120s/3→240s；≥4 → null（超限转 manual）。
 *  sendAttempts≤0 防御回落首档（崩溃窗口未计数场景）。 */
export function retryBackoffMs(sendAttempts: number): number | null {
  if (sendAttempts >= MAX_SEND_ATTEMPTS) return null;
  const idx = Math.min(Math.max(sendAttempts - 1, 0), BACKOFF_RETRY_MS.length - 1);
  return BACKOFF_RETRY_MS[idx];
}

/* ---------- 纯函数：回读恢复判定（D10，AC4；只消费任务/子任务状态与结果版本，送达/回复/心跳不足为据） ---------- */

export interface SubTaskLike { subTaskId?: unknown; status?: unknown }
export interface RecoveryJudgment {
  recovered: boolean;
  /** 父 failed/cancelled → 不恢复且应失效（superseded） */
  superseded: boolean;
  /** 进展证据摘要（事件 payload subTaskProgress 用） */
  progress: Array<{ subTaskId: string; status: string }>;
}

/** 恢复判定（设计 §6.1）：
 *  - 父 completed → recovered（终态成功，子任务进展由父收敛蕴含）；
 *  - 父 failed/cancelled → superseded；父仍 blocked → 不恢复；
 *  - 父离开 blocked：快照非空 → ≥1 快照子任务进入 in_progress/pending_review/completed，或通知后新结果版本
 *    （hasNewResultAfterNotice 由 IO 层 best-effort listTaskResults 计算，仅状态证据不足时调用）；
 *    快照为空（顶层直接阻塞）→ 父进入 running/pending_review/completed 即实际进展；
 *  - 快照子任务全部仍 blocked → 不恢复（父已恢复但子仍阻塞：保留当前态只等剩余阻塞）。 */
export function judgeRecovery(
  parentStatus: string,
  subTasks: SubTaskLike[],
  blockedSubtasksSnapshot: Array<{ subTaskId: string }>,
  noticeSentAt: string | null,
  hasNewResultAfterNotice = false,
): RecoveryJudgment {
  const subs = (subTasks ?? []).map(s => ({ subTaskId: String(s.subTaskId ?? ''), status: String(s.status ?? '') }));
  if (parentStatus === 'completed') {
    return { recovered: true, superseded: false, progress: subs.filter(s => s.status === 'completed').slice(0, 20) };
  }
  if (parentStatus === 'failed' || parentStatus === 'cancelled') return { recovered: false, superseded: true, progress: [] };
  if (parentStatus === 'blocked') return { recovered: false, superseded: false, progress: [] };
  const snapshotIds = new Set((blockedSubtasksSnapshot ?? []).map(s => s.subTaskId));
  if (snapshotIds.size === 0) {
    // 空快照口径：状态迁移本身是进展证据（非心跳）；pending/paused 不算
    const ok = parentStatus === 'running' || parentStatus === 'pending_review' || parentStatus === 'completed';
    return { recovered: ok, superseded: false, progress: [] };
  }
  const matched = subs.filter(s => snapshotIds.has(s.subTaskId) && SUB_PROGRESS_STATES.has(s.status));
  if (matched.length > 0) return { recovered: true, superseded: false, progress: matched.slice(0, 20) };
  if (hasNewResultAfterNotice && noticeSentAt) {
    return { recovered: true, superseded: false, progress: subs.filter(s => snapshotIds.has(s.subTaskId)).slice(0, 20) };
  }
  return { recovered: false, superseded: false, progress: [] };
}

/* ---------- 纯函数：队列收敛判定（返修 I1，评审报告 §6；导出供单测） ---------- */

/** 队列条目是否已收敛（失效判定依据之一）。**读取器瞬态失败/未注册（qrows=null）一律不判失效**
 *  （返回 false，本轮跳过失效判定下轮自愈）——与「观测缓存缺失不判失效」同纪律，防止瞬态 DB 失败
 *  把活跃等待行（含 notified 预留行）静默 superseded，致同批次等待丢失（uniq_lease_wait_batch 覆盖
 *  终态行，同批次无法重登记）。读取成功时：条目缺失 / status≠sent / team_task_id 换绑 → 已收敛。 */
export function queueEntryGone(
  qrows: Array<{ id: number | string; status: string; team_task_id: string | null }> | null,
  entryId: number | string, parentTaskId: string,
): boolean {
  if (qrows === null) return false;
  const q = qrows.find(r => Number(r.id) === Number(entryId));
  return !q || q.status !== 'sent' || String(q.team_task_id ?? '') !== parentTaskId;
}

/* ---------- 纯函数：展示项组装（D13/§8.1，诊断与阻塞详情同构；时间线五 kind 固定枚举） ---------- */

export interface LeaseWaitTimelineEntry {
  kind: 'registered' | 'notice_sent' | 'recovered' | 'manual' | 'superseded';
  at: string;
  detail: string;
}

export interface LeaseWaitItemDto {
  waitId: number; requirementId: number; code: string; title: string; entryId: number;
  env: string; envLabel: string; purpose: string; purposeLabel: string;
  conflictType: string; conflictLabel: string; status: string; statusLabel: string;
  priority: string; roundNo: number | null; attempt: number;
  parentTaskId: string; subTaskId: string | null;
  registeredAt: string; waitMinutes: number;
  notifiedAt: string | null; noticeSentAt: string | null; sendAttempts: number; nextRetryAt: string | null;
  recoveredAt: string | null; recoveryKind: string | null; manualAt: string | null;
  manualReason: string | null; supersededReason: string | null;
  timeline: LeaseWaitTimelineEntry[];
  /** REQ-2026-1763（D13/§8.2，additive）：等待来源（旧行缺省回落 blocked）与中文标签 */
  source: string; sourceLabel: string;
  /** REQ-2026-1763（additive）：占用者快照（holder ≤64 字符）/占用租约到期 ISO UTC（可 null）/
   *  行最近占用者更新/状态迁移时刻（updated_at）；旧 BE 缺字段时 FE 防御归一回落 legacy */
  holderSnapshot: string; expiresAtSnapshot: string | null; holderUpdatedAt: string | null;
}

/** 等待行 → 展示项（纯函数：分类标签 + 排队/恢复时间线；时间一律 ISO UTC；不造数） */
export function buildLeaseWaitItem(row: LeaseWaitJoinedRow, nowMs: number): LeaseWaitItemDto {
  const timeline: LeaseWaitTimelineEntry[] = [];
  timeline.push({
    kind: 'registered', at: iso(row.registered_at) ?? '',
    detail: `登记等待：${(row.reason_snapshot || '').slice(0, 200)}`,
  });
  for (const n of Array.isArray(row.notices) ? row.notices : []) {
    timeline.push({
      kind: 'notice_sent', at: n.sentAt,
      detail: `第 ${n.attempt} 次通知${n.eventId ? `（${n.eventId}）` : ''}${n.outcome === 'delivered-recheck' ? '·回查确认送达' : ''}`,
    });
  }
  if (row.status === 'recovered' && row.recovered_at) {
    timeline.push({
      kind: 'recovered', at: iso(row.recovered_at) ?? '',
      // REQ-2026-1763（§9.3）：acquired 变体（获租成功即时收敛）；auto/manual 一期文案逐字不变
      detail: row.recovery_kind === 'acquired'
        ? '回读确认·恢复（获租成功·自行收敛）'
        : `回读确认·恢复（${row.recovery_kind === 'auto' ? '自动通知后恢复' : '人工先行恢复'}）`,
    });
  } else if (row.status === 'manual' && row.manual_at) {
    timeline.push({ kind: 'manual', at: iso(row.manual_at) ?? '', detail: row.manual_reason ?? '' });
  } else if (row.status === 'superseded' && row.superseded_at) {
    timeline.push({ kind: 'superseded', at: iso(row.superseded_at) ?? '', detail: row.superseded_reason ?? '' });
  }
  return {
    waitId: Number(row.id), requirementId: Number(row.requirement_id),
    code: row.requirement_code, title: row.requirement_title, entryId: Number(row.queue_entry_id),
    env: row.env, envLabel: envLabel(row.env),
    purpose: row.purpose, purposeLabel: PURPOSE_LABEL[row.purpose] ?? row.purpose,
    conflictType: row.conflict_type, conflictLabel: CONFLICT_LABEL[row.conflict_type] ?? row.conflict_type,
    status: row.status, statusLabel: STATUS_LABEL[row.status] ?? row.status,
    priority: row.priority, roundNo: row.round_no != null ? Number(row.round_no) : null, attempt: Number(row.attempt),
    parentTaskId: row.parent_task_id, subTaskId: row.sub_task_id,
    registeredAt: iso(row.registered_at) ?? '', waitMinutes: Math.max(0, Math.floor((nowMs - ms(row.registered_at)) / 60_000)),
    notifiedAt: iso(row.notified_at), noticeSentAt: iso(row.notice_sent_at),
    sendAttempts: Number(row.send_attempts), nextRetryAt: iso(row.next_retry_at),
    recoveredAt: iso(row.recovered_at), recoveryKind: row.recovery_kind, manualAt: iso(row.manual_at),
    manualReason: row.manual_reason, supersededReason: row.superseded_reason,
    timeline,
    // REQ-2026-1763（D13/§8.2，additive）：来源归一（缺省/未知回落 blocked）+ 占用者快照三字段
    source: row.source === 'acquire' ? 'acquire' : 'blocked',
    sourceLabel: SOURCE_LABEL[row.source === 'acquire' ? 'acquire' : 'blocked'],
    holderSnapshot: row.holder_snapshot ?? '',
    expiresAtSnapshot: iso(row.expires_at_snapshot),
    holderUpdatedAt: iso(row.updated_at),
  };
}

/* ---------- 只读查询（本表 SELECT；零写副作用） ---------- */

const SELECT_WAIT =
  'SELECT w.*, r.code AS requirement_code, r.title AS requirement_title, r.team_task_id AS req_team_task_id ' +
  'FROM requirement_lease_wait w JOIN requirement r ON r.id = w.requirement_id';

/** 占用计数输入（D8 单一事实源消费点：dispatchReadyEntries 与 computeQueueDiagnostics 同调 countOccupied）。
 *  REQ-2026-1763（D10）：additive source 列——acquire 来源 waiting/manual 行不排除占用（不误释放研发并发） */
export async function loadActiveWaits(projectId: number): Promise<OccupiedWaitRow[]> {
  return await query<OccupiedWaitRow>(
    "SELECT queue_entry_id, status, source FROM requirement_lease_wait WHERE project_id = $1 AND status IN ('waiting','notified','manual')",
    [projectId]);
}

/** 活跃等待行（join 需求实时 team_task_id/code/title），可按环境/项目过滤 */
async function loadActiveWaitRows(opts?: { env?: LeaseEnv; projectId?: number }): Promise<LeaseWaitJoinedRow[]> {
  const conds: string[] = ["w.status IN ('waiting','notified','manual')"];
  const params: unknown[] = [];
  if (opts?.env) { params.push(opts.env); conds.push(`w.env = $${params.length}`); }
  if (opts?.projectId != null) { params.push(opts.projectId); conds.push(`w.project_id = $${params.length}`); }
  return await query<LeaseWaitJoinedRow>(SELECT_WAIT + ' WHERE ' + conds.join(' AND ') + ' ORDER BY w.id', params);
}

/** 诊断输入（§8.1）：全部活跃行 + 最近终态行（updated_at DESC，上限 LEASE_WAIT_DIAG_MAX_ITEMS）+ 全量真实计数 */
export async function loadLeaseWaitDiagRows(projectId: number): Promise<{ rows: LeaseWaitJoinedRow[]; total: number }> {
  const [active, terminal, count] = await Promise.all([
    loadActiveWaitRows({ projectId }),
    query<LeaseWaitJoinedRow>(
      SELECT_WAIT + " WHERE w.project_id = $1 AND w.status IN ('recovered','superseded') ORDER BY w.updated_at DESC, w.id DESC LIMIT $2",
      [projectId, LEASE_WAIT_DIAG_MAX_ITEMS]),
    queryOne<{ n: number }>('SELECT COUNT(*)::int AS n FROM requirement_lease_wait WHERE project_id = $1', [projectId]),
  ]);
  return { rows: [...active, ...terminal], total: Number(count?.n ?? 0) };
}

/* ---------- REQ-2026-1681：等待段历史（只读，设计 §2.6/§4.2） ----------
 * 放本模块而非 deploy-lease-service：保持 lease-wait→deploy-lease 单向依赖，零模块环（T4）。 */

/** waits[] 行（设计 §2.6）：只含段与状态字段；不返回 notices/blocked_subtasks/reason_snapshot 等大字段。
 *  reqCode/reqProjectId 恒有（INNER JOIN requirement；requirement_id FK ON DELETE CASCADE，需求删除则等待行同删）。 */
export interface WaitHistoryRow {
  id: number;
  env: LeaseEnv;
  purpose: LeasePurpose;
  status: LeaseWaitStatus;
  reqCode: string;
  reqProjectId: number;
  conflictType: ConflictType;
  holderSnapshot: string;
  registeredAt: string;
  notifiedAt: string | null;
  recoveredAt: string | null;
  manualAt: string | null;
  supersededAt: string | null;
  updatedAt: string;
}

/** 等待段终点（设计 §2.6，FE 绘制与 BE 窗口过滤共用口径）：
 *  活跃三态 waiting/notified/manual → nowMs（同一 DB NOW() 快照，画到「现在」线）；
 *  recovered/superseded → 对应终态时间戳；null 防御性兜底 updated_at（不造数、不抛错）。 */
export function waitSegmentEnd(
  row: { status: string; recovered_at: Date | string | null; superseded_at: Date | string | null; updated_at: Date | string },
  nowMs: number,
): number {
  if (row.status === 'waiting' || row.status === 'notified' || row.status === 'manual') return nowMs;
  const terminal = row.status === 'recovered' ? row.recovered_at
    : row.status === 'superseded' ? row.superseded_at : null;
  return ms(terminal ?? row.updated_at);
}

/** 只读等待段历史（设计 §4.2）：复用 SELECT_WAIT join；窗口重叠 registered_at < to AND waitEnd > from
 *  （活跃三态 waitEnd=nowMs 以 SQL CASE 实现，与 waitSegmentEnd 纯函数同式，避免双口径）；
 *  ORDER BY registered_at DESC, w.id DESC + LIMIT limit+1 探测截断。仅 SELECT，零写。 */
export async function listLeaseWaitHistory(opts: {
  env?: LeaseEnv; fromMs: number; toMs: number; limit: number; nowMs: number;
}): Promise<{ waits: WaitHistoryRow[]; truncated: boolean }> {
  const { env, fromMs, toMs, limit, nowMs } = opts;
  const rows = await query<LeaseWaitJoinedRow>(
    SELECT_WAIT +
    ' WHERE ($1::text IS NULL OR w.env = $1)' +
    ' AND w.registered_at < $2::timestamptz' +
    " AND (CASE WHEN w.status IN ('waiting','notified','manual') THEN $3::timestamptz" +
    ' ELSE COALESCE(w.recovered_at, w.superseded_at, w.updated_at) END) > $4::timestamptz' +
    ' ORDER BY w.registered_at DESC, w.id DESC LIMIT $5',
    [env ?? null, new Date(toMs).toISOString(), new Date(nowMs).toISOString(), new Date(fromMs).toISOString(), limit + 1]);
  const truncated = rows.length > limit;
  const waits = rows.slice(0, limit).map(r => ({
    id: Number(r.id),
    env: r.env as LeaseEnv,
    purpose: r.purpose as LeasePurpose,
    status: r.status as LeaseWaitStatus,
    reqCode: r.requirement_code,
    reqProjectId: Number(r.project_id),
    conflictType: r.conflict_type as ConflictType,
    holderSnapshot: r.holder_snapshot,
    registeredAt: iso(r.registered_at) ?? '',
    notifiedAt: iso(r.notified_at),
    recoveredAt: iso(r.recovered_at),
    manualAt: iso(r.manual_at),
    supersededAt: iso(r.superseded_at),
    updatedAt: iso(r.updated_at) ?? '',
  }));
  return { waits, truncated };
}

/** 阻塞详情 leaseWait 块（§8.2，路由层合并消费）：该 (需求, 父任务) 最新一行（活跃优先，否则最近终态）；无行 → null */
export async function getLeaseWaitBlock(
  projectId: number, requirementId: number, taskId: string,
): Promise<(LeaseWaitItemDto & { assistHint: string | null }) | null> {
  const row = await queryOne<LeaseWaitJoinedRow>(
    SELECT_WAIT + " WHERE w.project_id = $1 AND w.requirement_id = $2 AND w.parent_task_id = $3 " +
    "ORDER BY (w.status IN ('waiting','notified','manual')) DESC, w.id DESC LIMIT 1",
    [projectId, requirementId, taskId]);
  if (!row) return null;
  const item = buildLeaseWaitItem(row, Date.now());
  const assistHint = row.status === 'manual'
    ? `自动唤醒重试已超限：${row.manual_reason ?? ''}。可使用下方补充信息向 TL 提交人工协助，或在需求详情「与 TL 沟通」干预。`
    : null;
  return { ...item, assistHint };
}

/* ---------- 状态迁移守卫（D3：全部经条件 UPDATE，0 行=并发已处理不重做；恰一方胜出写事件 D12） ---------- */

async function guardUpdate(id: number | string, fromStatuses: string[], setSql: string, params: unknown[]): Promise<boolean> {
  const row = await queryOne<{ id: string }>(
    `UPDATE requirement_lease_wait SET ${setSql}, updated_at = NOW() WHERE id = $1 AND status = ANY($2::text[]) RETURNING id`,
    [id, fromStatuses, ...params]);
  return !!row;
}

/** 失效（终态，静默无事件——设计 D12 定稿） */
async function supersede(row: LeaseWaitRow, reason: string): Promise<void> {
  await guardUpdate(row.id, ACTIVE_STATUSES, "status = 'superseded', superseded_at = NOW(), superseded_reason = $3", [reason]);
}

/** 恢复（终态）：胜者恰写一条 lease_wait_recovered 事件 */
async function markRecovered(
  row: LeaseWaitJoinedRow, kind: 'auto' | 'manual', parentStatus: string,
  progress: Array<{ subTaskId: string; status: string }>,
): Promise<void> {
  const won = await guardUpdate(row.id, ACTIVE_STATUSES, "status = 'recovered', recovered_at = NOW(), recovery_kind = $3", [kind]);
  if (!won) return;
  await addRequirementEvent(Number(row.requirement_id), 'lease_wait_recovered', null,
    `租约等待已恢复（需求 ${row.requirement_code}，taskId=${row.parent_task_id}）：父任务已离开阻塞且子任务有实际进展（${kind}）`,
    {
      waitId: Number(row.id), requirementCode: row.requirement_code, projectId: Number(row.project_id),
      taskId: row.parent_task_id, subTaskId: row.sub_task_id, recoveryKind: kind,
      parentStatus, subTaskProgress: progress, readbackAt: new Date().toISOString(),
    }).catch(() => undefined);
}

/** 人工兜底（终态，仍活跃展示）：胜者恰写一条 lease_wait_manual 事件（原因+协助指引） */
async function markManual(row: LeaseWaitJoinedRow, reasonCode: 'send-failed' | 'no-progress', manualReason: string): Promise<void> {
  const won = await guardUpdate(row.id, ['waiting', 'notified'], "status = 'manual', manual_at = NOW(), manual_reason = $3", [manualReason]);
  if (!won) return;
  await addRequirementEvent(Number(row.requirement_id), 'lease_wait_manual', null,
    `租约等待自动唤醒已超限，转人工兜底（需求 ${row.requirement_code}，taskId=${row.parent_task_id}）：${manualReason}；可在阻塞详情提交人工协助或与 TL 沟通`,
    {
      waitId: Number(row.id), requirementCode: row.requirement_code, projectId: Number(row.project_id),
      taskId: row.parent_task_id, subTaskId: row.sub_task_id, reason: reasonCode,
      sendAttempts: Number(row.send_attempts), manualReason, assist: 'blocked-assist/tl-comm',
    }).catch(() => undefined);
}

/** 回收名额（notified→waiting）：清 notified_at，保留 notice_sent_at/notices/send_attempts 历史，置退避排期；无事件 */
async function reclaimToWaiting(row: LeaseWaitRow, nextRetryAt: Date): Promise<void> {
  await guardUpdate(row.id, ['notified'], "status = 'waiting', notified_at = NULL, next_retry_at = $3", [nextRetryAt]);
}

/** 原子名额预留（waiting→notified，D7：容量锁内守卫 UPDATE，0 行=并发已处理跳过） */
async function reserve(row: LeaseWaitRow): Promise<boolean> {
  return await guardUpdate(row.id, ['waiting'], "status = 'notified', notified_at = NOW()", []);
}

/* ---------- 登记（D1/D2，AC1：双证据硬门禁 + 确定性唯一索引幂等 + 同前缀新批次替换） ---------- */

/** blocked 边沿/补偿扫描共用的登记入口（best-effort：任何失败不阻塞调用方既有逻辑，漏登记由补偿扫描兜底）。
 *  task 缺省时（补偿扫描）自取 getTeamTask 补 blocked_subtasks 快照；边沿挂点复用同一次响应零新增上游调用。 */
export async function registerLeaseWaitFromBlocked(
  entry: QueueRow, taskId: string, ctx: { baseUrl: string; accessToken: string },
  task?: Record<string, unknown>,
): Promise<void> {
  if (entry.status !== 'sent' || String(entry.team_task_id ?? '') !== taskId) return;
  // 1. 阻塞事件（顶层优先/最新，与 fetchBlockReason 同构）；无事件或无 reason → 不登记
  const events = await listTaskEvents({ ...ctx, taskId, type: 'blocked_reported', limit: 100 });
  const topLevel = events.filter(e => !e.subTaskId);
  const poolEvents = topLevel.length ? topLevel : events;
  let latest: (typeof poolEvents)[number] | undefined;
  for (const e of poolEvents) {
    if (!latest) { latest = e; continue; }
    if ((Date.parse(e.createdAt) || 0) >= (Date.parse(latest.createdAt) || 0)) latest = e;
  }
  if (!latest) return;
  const reason = String(latest.content.reason ?? '').trim().slice(0, 8000);
  if (!reason) return;
  // 2. 语料命中（仅 422/关键词/人工确认/权限/执行异常不命中 → 不登记）
  const parsed = parseLeaseConflict(reason);
  if (!parsed) return;
  // 3. 实时核实冲突此刻真实在位（冲突类型以实时值为权威；不一致取实时，reason_snapshot 保留原文）
  const leases = await listActiveLeases(parsed.env);
  const live = activeConflict(leases, parsed.env, parsed.purpose, Date.now());
  if (!live) return;
  // 4. 元数据：需求快照（code/priority/活跃绑定）+ 轮次（CANDIDATE_SQL 同款 join）+ 阻塞子任务快照
  const req = await queryOne<{ code: string; priority: string; team_task_id: string | null }>(
    'SELECT code, priority, team_task_id FROM requirement WHERE id = $1', [entry.requirement_id]);
  if (!req || String(req.team_task_id ?? '') !== taskId) return; // 绑定已变更 → 不登记
  const roundRow = await queryOne<{ round_no: number | null }>(
    'SELECT r.round_no FROM requirement_execution e ' +
    "LEFT JOIN requirement_execution_round r ON r.requirement_id = e.requirement_id AND r.task_id = e.task_id AND r.channel = 'team' " +
    "WHERE e.requirement_id = $1 AND e.channel = 'team' AND e.task_id = $2 ORDER BY e.id DESC LIMIT 1",
    [entry.requirement_id, taskId]);
  const taskResp = task ?? (await getTeamTask({ ...ctx, taskId })).task;
  const rawSubs = Array.isArray(taskResp.subTasks) ? (taskResp.subTasks as Array<Record<string, unknown>>) : [];
  const blockedSubtasks: BlockedSubSnapshot[] = rawSubs
    .filter(s => String(s.status ?? '') === 'blocked')
    .map(s => ({ subTaskId: String(s.subTaskId ?? ''), title: String(s.title ?? '') }));
  // 5. 同事务写入（REQ-2026-1763 D6 additive：同前缀 acquire 活跃行原位升级；blocked→blocked 一期语义逐字不变）：
  //    - 无活跃行 / 同批次重放 / blocked 新批次 → 一期「先 supersede 后 INSERT ON CONFLICT DO NOTHING」路径逐字；
  //    - 活跃行 source='acquire' 且批次不同 → 原位升级（保留 registered_at 与全部通知历史，零新行零新 registered 事件）；
  //      批次键已被占（NOT EXISTS 守卫 0 行）或撞 uniq_lease_wait_batch（23505，极窄竞态）→ 回落一期路径。
  //    撞 uniq_lease_wait_active_prefix（返修 I2：并发窗口同前缀已有活跃行）视为已登记：零新行零新事件；
  //    DB 级强制同前缀至多一个活跃行（AC1）
  const writeOnce = async (allowUpgrade: boolean) => withTx(async tx => {
    if (allowUpgrade) {
      const activeRow = await tx.queryOne<{ id: string; block_batch: string; source: string }>(
        'SELECT id, block_batch, source FROM requirement_lease_wait ' +
        'WHERE project_id = $1 AND env = $2 AND purpose = $3 AND requirement_id = $4 AND COALESCE(round_no, -1) = COALESCE($5, -1) ' +
        "AND attempt = $6 AND parent_task_id = $7 AND COALESCE(sub_task_id, '') = COALESCE($8, '') AND status IN ('waiting','notified','manual')",
        [entry.project_id, parsed.env, parsed.purpose, entry.requirement_id, roundRow?.round_no ?? null,
          Number(entry.attempt), taskId, latest.subTaskId]);
      if (activeRow && activeRow.source === 'acquire' && activeRow.block_batch !== latest.eventId) {
        // 原位升级申请行（D6）：仅改批次/子任务/来源/实时冲突快照；registered_at/版本/状态/通知历史保留。
        // NOT EXISTS 守卫：同前缀+同 eventId 行已存在（终态重放场景）→ 0 行回落一期路径（避免唯一索引冲突）
        const upgraded = await tx.queryOne<{ id: string }>(
          "UPDATE requirement_lease_wait SET block_batch = $2, sub_task_id = $3, blocked_subtasks = $4::jsonb, source = 'blocked', " +
          'conflict_type = $5, holder_snapshot = $6, expires_at_snapshot = $7, reason_snapshot = $8, updated_at = NOW() ' +
          "WHERE id = $1 AND status IN ('waiting','notified','manual') " +
          'AND NOT EXISTS (SELECT 1 FROM requirement_lease_wait x WHERE x.project_id = $9 AND x.env = $10 AND x.purpose = $11 ' +
          'AND x.requirement_id = $12 AND COALESCE(x.round_no, -1) = COALESCE($13, -1) AND x.attempt = $14 ' +
          "AND x.parent_task_id = $15 AND COALESCE(x.sub_task_id, '') = COALESCE($16, '') AND x.block_batch = $17 AND x.id <> $1) " +
          'RETURNING id',
          [activeRow.id, latest.eventId, latest.subTaskId, JSON.stringify(blockedSubtasks), live.conflictType,
            live.holder.slice(0, 64), live.expiresAt, reason.slice(0, 500),
            entry.project_id, parsed.env, parsed.purpose, entry.requirement_id, roundRow?.round_no ?? null,
            Number(entry.attempt), taskId, latest.subTaskId, latest.eventId]);
        if (upgraded) return { upgraded: true, inserted: null };
        // 0 行 = 并发已迁移或批次键已占 → 回落一期路径（继续下方 supersede+INSERT）
      }
    }
    await tx.exec(
      "UPDATE requirement_lease_wait SET status = 'superseded', superseded_at = NOW(), superseded_reason = '新阻塞批次替换', updated_at = NOW() " +
      'WHERE project_id = $1 AND env = $2 AND purpose = $3 AND requirement_id = $4 AND COALESCE(round_no, -1) = COALESCE($5, -1) ' +
      "AND attempt = $6 AND parent_task_id = $7 AND COALESCE(sub_task_id, '') = COALESCE($8, '') AND block_batch <> $9 " +
      "AND status IN ('waiting','notified','manual')",
      [entry.project_id, parsed.env, parsed.purpose, entry.requirement_id, roundRow?.round_no ?? null,
        Number(entry.attempt), taskId, latest.subTaskId, latest.eventId]);
    const inserted = await tx.queryOne<{ id: string }>(
      'INSERT INTO requirement_lease_wait ' +
      '(project_id, requirement_id, queue_entry_id, env, purpose, conflict_type, round_no, attempt, parent_task_id, sub_task_id, ' +
      'block_batch, status, priority, blocked_subtasks, holder_snapshot, expires_at_snapshot, reason_snapshot, source) ' +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'waiting',$12,$13::jsonb,$14,$15,$16,'blocked') " +
      'ON CONFLICT DO NOTHING RETURNING id',
      [entry.project_id, entry.requirement_id, entry.id, parsed.env, parsed.purpose, live.conflictType,
        roundRow?.round_no ?? null, Number(entry.attempt), taskId, latest.subTaskId, latest.eventId,
        req.priority || 'P2', JSON.stringify(blockedSubtasks), live.holder.slice(0, 64), live.expiresAt, reason.slice(0, 500)]);
    return { upgraded: false, inserted };
  });
  let outcome: { upgraded: boolean; inserted: { id: string } | null | undefined };
  try {
    outcome = await writeOnce(true);
  } catch (e) {
    // 极窄竞态：升级撞 uniq_lease_wait_batch（23505，同 eventId 终态行并发已提交）→ 一期路径重试一次
    if ((e as { code?: string }).code !== '23505') throw e;
    outcome = await writeOnce(false);
  }
  if (outcome.upgraded) return; // 原位升级 → 零新行零新事件（等待已登记，blocked 边沿事件由观测既有逻辑写入）
  const inserted = outcome.inserted;
  if (!inserted) return; // 同批次重放/并发已登记 → 零新事件
  // 6. 恰一条 lease_wait_registered 事件（best-effort，payload 零凭证）
  await addRequirementEvent(Number(entry.requirement_id), 'lease_wait_registered', null,
    `登记租约等待（需求 ${req.code}，taskId=${taskId}）：${envLabel(parsed.env)}${PURPOSE_LABEL[parsed.purpose]}被占用（${CONFLICT_LABEL[live.conflictType]}），等待释放后自动通知 TL`,
    {
      waitId: Number(inserted.id), requirementCode: req.code, projectId: Number(entry.project_id),
      queueEntryId: Number(entry.id), taskId, subTaskId: latest.subTaskId,
      env: parsed.env, purpose: parsed.purpose, conflictType: live.conflictType, blockBatch: latest.eventId,
      roundNo: roundRow?.round_no ?? null, attempt: Number(entry.attempt), priority: req.priority || 'P2',
      holderSnapshot: live.holder.slice(0, 64), expiresAtSnapshot: live.expiresAt,
      // REQ-2026-1763（§9.1，additive）：来源标记（blocked 行一期文案逐字不变）
      source: 'blocked',
    }).catch(() => undefined);
}

/* ---------- REQ-2026-1763（1653 二期）：申请时登记与获租即时收敛（D1/D4/D5/D7，AC1/AC2/AC3/AC5） ----------
 * 设计契约：docs/design/2026-12-27-req-2026-1763-lease-wait-acquire-registration.md §3/§4。
 * 申请登记以 acquireLease 抛出时刻的结构化冲突为权威（不解析语料、不要求阻塞事件、不要求父任务 blocked）；
 * 鉴权/参数/绑定前置由路由天然保证（登记代码位于 authorizedTask/requireAdmin 之后）；
 * 登记独立事务先提交——响应失败不回滚（AC1）；全程 best-effort，异常由调用方吞掉不影响响应主体。 */

/** 轮次解析（一期 CANDIDATE_SQL 同款 join；无轮次行 NULL，前缀哨兵 -1） */
const ROUND_NO_SQL =
  'SELECT r.round_no FROM requirement_execution e ' +
  "LEFT JOIN requirement_execution_round r ON r.requirement_id = e.requirement_id AND r.task_id = e.task_id AND r.channel = 'team' " +
  "WHERE e.requirement_id = $1 AND e.channel = 'team' AND e.task_id = $2 ORDER BY e.id DESC LIMIT 1";

/** 同前缀活跃行定位条件（与 uniq_lease_wait_active_prefix 部分唯一索引同口径；申请行 sub_task_id=NULL） */
const ACQUIRE_PREFIX_WHERE =
  'project_id = $1 AND env = $2 AND purpose = $3 AND requirement_id = $4 AND COALESCE(round_no, -1) = COALESCE($5, -1) ' +
  "AND attempt = $6 AND parent_task_id = $7 AND COALESCE(sub_task_id, '') = '' AND status IN ('waiting','notified','manual')";

/** REQ-2026-1763（D4）：申请登记批次键（纯函数）：'acquire:' + epochMs + ':' + 6位hex随机，
 *  每等待 Episode 唯一（≤128 字符，避免与终态行撞 uniq_lease_wait_batch）；
 *  申请幂等不依赖 batch 键，由「同前缀活跃行占用者更新 + 部分唯一索引」强制（D5）。 */
export function newAcquireBlockBatch(nowMs: number, randomHex: string): string {
  return `acquire:${nowMs}:${randomHex}`;
}

/** REQ-2026-1763（D5）：占用者更新列白名单（守卫 UPDATE 的 SET 列集合唯一事实源，单测锁定）——
 *  永不触碰 registered_at（首等时间）/round_no/attempt（版本）/status/notices/send_attempts/
 *  next_retry_at/block_batch/sub_task_id/blocked_subtasks/source/priority。 */
export const ACQUIRE_OCCUPANT_UPDATE_COLUMNS: readonly string[] = [
  'holder_snapshot', 'expires_at_snapshot', 'reason_snapshot', 'conflict_type', 'updated_at',
];

/** 申请登记绑定复核输入（只读快照；req=需求行，queue=队列行） */
export interface AcquireBindingSnapshot {
  req: { project_id: number | string; priority: string; team_task_id: string | null } | null | undefined;
  queue: { id: number | string; attempt: number | string; status: string; team_task_id: string | null } | null | undefined;
}

/** REQ-2026-1763（§3.1 步骤1-2，纯函数）：绑定新鲜复核——需求活跃绑定一致 + 队列行 sent 且同绑，
 *  任一不满足 → null（绑定已变更/不明不登记）；通过 → 登记所需项目/优先级/条目/尝试快照。 */
export function resolveAcquireRegistrationBinding(
  snap: AcquireBindingSnapshot, taskId: string,
): { projectId: number; priority: string; queueEntryId: number | string; attempt: number } | null {
  const { req, queue } = snap;
  if (!req || String(req.team_task_id ?? '') !== taskId) return null;
  if (!queue || queue.status !== 'sent' || String(queue.team_task_id ?? '') !== taskId) return null;
  return {
    projectId: Number(req.project_id), priority: req.priority || 'P2',
    queueEntryId: queue.id, attempt: Number(queue.attempt),
  };
}

export interface AcquireRegistrationInput {
  /** authorizedTask 返回的 r.id（legacy 经 holder→code 反查） */
  requirementId: number | string;
  /** agent API task 参数（=q.team_task_id）；legacy=requirement.team_task_id */
  taskId: string;
  env: LeaseEnv; purpose: LeasePurpose;
  /** 结构化冲突（acquireLease 抛出时刻权威） */
  conflict: LeaseConflictInfo;
  /** 冲突中文 message（reason_snapshot 原文保留，≤500 截断） */
  reasonText: string;
}
export interface AcquireRegistrationResult {
  waitId: number; created: boolean; source: string; status: string; registeredAt: string;
}

/** REQ-2026-1763（D1/D4/D5，AC1/AC2/AC3）：申请时登记入口。
 *  顺序即校验顺序，任一前置不满足 → null（不登记）：绑定新鲜复核 → 队列行复核 → 轮次解析 →
 *  同事务「同前缀活跃行仅更新占用者（D5 白名单）/ 无活跃行 INSERT(source='acquire') + 恰一条 registered 事件」。
 *  撞部分唯一索引（并发窗口已有活跃行）→ 重读返回 created:false（零新事件）。
 *  best-effort：任何异常由调用方 .catch(()=>null) 吞掉，不影响 409 响应主体；登记事务独立提交（AC1）。 */
export async function registerLeaseWaitFromAcquire(input: AcquireRegistrationInput): Promise<AcquireRegistrationResult | null> {
  // 1. 绑定新鲜复核（只读）：需求活跃绑定一致（含 code 供事件文案）
  const req = await queryOne<{ project_id: number; code: string; priority: string; team_task_id: string | null }>(
    'SELECT project_id, code, priority, team_task_id FROM requirement WHERE id = $1', [input.requirementId]);
  // 2. 队列行复核（只读）：uniq_rq_req 唯一（requirement_id + team_task_id）
  const queue = await queryOne<{ id: number | string; attempt: number | string; status: string; team_task_id: string | null }>(
    'SELECT id, attempt, status, team_task_id FROM requirement_queue WHERE requirement_id = $1 AND team_task_id = $2',
    [input.requirementId, input.taskId]);
  const binding = resolveAcquireRegistrationBinding({ req, queue }, input.taskId);
  if (!binding) return null; // 绑定已变更/队列非 sent/换绑 → 不登记
  // 3. 轮次解析（一期同款 join）
  const roundRow = await queryOne<{ round_no: number | null }>(ROUND_NO_SQL, [input.requirementId, input.taskId]);
  const roundNo = roundRow?.round_no ?? null;
  // 4. 实时冲突快照：以 input.conflict 为权威（抛出时刻真实冲突，强于语料解析；不要求阻塞事件/父任务 blocked）
  const conflictType = input.conflict.conflictType;
  const holder = input.conflict.holder.slice(0, 64);
  const expiresAt = input.conflict.expiresAt;
  const reason = String(input.reasonText ?? '').slice(0, 500);
  const prefixParams = [binding.projectId, input.env, input.purpose, input.requirementId, roundNo, binding.attempt, input.taskId];
  // 5. 同事务写入（登记先提交，响应失败不回滚——AC1）
  const outcome = await withTx(async tx => {
    // ① 同前缀活跃行守卫 UPDATE（任意来源；仅更新占用者白名单列，D5）——首等时间/版本/通知历史保留
    const updated = await tx.queryOne<{ id: string; status: string; source: string; registered_at: Date | string }>(
      'UPDATE requirement_lease_wait SET holder_snapshot = $8, expires_at_snapshot = $9, reason_snapshot = $10, ' +
      'conflict_type = $11, updated_at = NOW() ' +
      'WHERE ' + ACQUIRE_PREFIX_WHERE + ' RETURNING id, status, source, registered_at',
      [...prefixParams, holder, expiresAt, reason, conflictType]);
    if (updated) {
      return { created: false, waitId: Number(updated.id), source: updated.source, status: updated.status, registeredAt: iso(updated.registered_at) ?? '', batch: null as string | null };
    }
    // ② 无活跃行 → INSERT（source='acquire'、sub_task_id=NULL、blocked_subtasks='[]'）
    const batch = newAcquireBlockBatch(Date.now(), randomBytes(3).toString('hex'));
    const inserted = await tx.queryOne<{ id: string; registered_at: Date | string }>(
      'INSERT INTO requirement_lease_wait ' +
      '(project_id, requirement_id, queue_entry_id, env, purpose, conflict_type, round_no, attempt, parent_task_id, sub_task_id, ' +
      'block_batch, status, priority, blocked_subtasks, holder_snapshot, expires_at_snapshot, reason_snapshot, source) ' +
      "VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,NULL,$10,'waiting',$11,'[]'::jsonb,$12,$13,$14,'acquire') " +
      'ON CONFLICT DO NOTHING RETURNING id, registered_at',
      [binding.projectId, input.requirementId, binding.queueEntryId, input.env, input.purpose, conflictType,
        roundNo, binding.attempt, input.taskId, batch, binding.priority, holder, expiresAt, reason]);
    if (inserted) {
      return { created: true, waitId: Number(inserted.id), source: 'acquire', status: 'waiting', registeredAt: iso(inserted.registered_at) ?? '', batch };
    }
    // 撞 uniq_lease_wait_active_prefix（并发窗口已有活跃行）→ 视为已登记：重读同前缀活跃行（零新事件）
    const existing = await tx.queryOne<{ id: string; status: string; source: string; registered_at: Date | string }>(
      'SELECT id, status, source, registered_at FROM requirement_lease_wait WHERE ' + ACQUIRE_PREFIX_WHERE,
      prefixParams);
    if (!existing) return null;
    return { created: false, waitId: Number(existing.id), source: existing.source, status: existing.status, registeredAt: iso(existing.registered_at) ?? '', batch: null as string | null };
  });
  if (!outcome) return null;
  // 恰一条 lease_wait_registered 事件（仅 INSERT 胜者；占用者更新/并发撞索引 → 零新事件；§9.1 acquire 变体）
  if (outcome.created) {
    await addRequirementEvent(Number(input.requirementId), 'lease_wait_registered', null,
      `登记租约等待（需求 ${req!.code}，taskId=${input.taskId}）：${envLabel(input.env)}${PURPOSE_LABEL[input.purpose]}申请冲突（${CONFLICT_LABEL[conflictType]}），申请时即时登记，等待释放后自动通知 TL`,
      {
        waitId: outcome.waitId, requirementCode: req!.code, projectId: binding.projectId,
        queueEntryId: Number(binding.queueEntryId), taskId: input.taskId, subTaskId: null,
        env: input.env, purpose: input.purpose, conflictType, blockBatch: outcome.batch,
        roundNo, attempt: binding.attempt, priority: binding.priority,
        holderSnapshot: holder, expiresAtSnapshot: expiresAt, source: 'acquire',
      }).catch(() => undefined);
  }
  return { waitId: outcome.waitId, created: outcome.created, source: outcome.source, status: outcome.status, registeredAt: outcome.registeredAt };
}

/** REQ-2026-1763（D7，AC5）：获租即时收敛——acquire 成功（含同 holder 续期）后路由挂点 best-effort 调用。
 *  同前缀活跃行（blocked/acquire 来源一视同仁）守卫 UPDATE → recovered(acquired)，恰一条 recovered 事件；
 *  0 行 = 已收敛/无等待行（幂等 false）。绑定不明不收敛。终态行不再候选/预留/发送 → 旧通知停发（D11）。 */
export async function convergeLeaseWaitOnAcquire(input: {
  requirementId: number | string; taskId: string; env: LeaseEnv; purpose: LeasePurpose; leaseId: number;
}): Promise<boolean> {
  // 只读解析前缀：需求（project_id/code/活跃绑定）+ 队列行（sent 同绑）+ 轮次（同 §3.1）
  const req = await queryOne<{ project_id: number; code: string; team_task_id: string | null }>(
    'SELECT project_id, code, team_task_id FROM requirement WHERE id = $1', [input.requirementId]);
  if (!req || String(req.team_task_id ?? '') !== input.taskId) return false;
  const queue = await queryOne<{ id: number | string; attempt: number | string }>(
    "SELECT id, attempt FROM requirement_queue WHERE requirement_id = $1 AND team_task_id = $2 AND status = 'sent'",
    [input.requirementId, input.taskId]);
  if (!queue) return false;
  const roundRow = await queryOne<{ round_no: number | null }>(ROUND_NO_SQL, [input.requirementId, input.taskId]);
  // 守卫 UPDATE（恰一方胜出；与 reserve/reclaim 守卫互斥——前态不同）
  const won = await queryOne<{ id: string; requirement_id: string; project_id: number; parent_task_id: string; sub_task_id: string | null }>(
    "UPDATE requirement_lease_wait SET status = 'recovered', recovered_at = NOW(), recovery_kind = 'acquired', updated_at = NOW() " +
    'WHERE ' + ACQUIRE_PREFIX_WHERE + ' RETURNING id, requirement_id, project_id, parent_task_id, sub_task_id',
    [Number(req.project_id), input.env, input.purpose, input.requirementId, roundRow?.round_no ?? null,
      Number(queue.attempt), input.taskId]);
  if (!won) return false; // 已收敛/无等待行（幂等）
  // 胜者恰一条 lease_wait_recovered 事件（§9.3 acquired 变体；parentStatus/subTaskProgress 不可得则如实空值，不造数）
  await addRequirementEvent(Number(won.requirement_id), 'lease_wait_recovered', null,
    `租约等待已收敛（需求 ${req.code}，taskId=${input.taskId}）：绑定任务获租成功，等待结束（acquired）`,
    {
      waitId: Number(won.id), requirementCode: req.code, projectId: Number(won.project_id),
      taskId: won.parent_task_id, subTaskId: won.sub_task_id, recoveryKind: 'acquired', leaseId: input.leaseId,
      parentStatus: '', subTaskProgress: [], readbackAt: new Date().toISOString(),
    }).catch(() => undefined);
  return true;
}

/** legacy holder→需求反查（§3.3）：resolveHolderReqCode 剥离一层 -QA → requirement.code UNIQUE 精确命中；
 *  反查不到需求/无活跃 team_task_id → null（绑定不明天然前置，不登记/不收敛） */
async function resolveLegacyAcquireBinding(holder: string): Promise<{ requirementId: number | string; taskId: string } | null> {
  const req = await queryOne<{ id: number | string; team_task_id: string | null }>(
    'SELECT id, team_task_id FROM requirement WHERE code = $1', [resolveHolderReqCode(holder)]);
  if (!req || !req.team_task_id) return null;
  return { requirementId: req.id, taskId: req.team_task_id };
}

/** REQ-2026-1763（§3.3）：legacy acquire 冲突 best-effort 登记（响应逐字不变——调用方登记后原样重抛，
 *  全局 422 {ok:false,detail:中文 message} 不加任何字段）。任一步不命中静默跳过。 */
export async function registerLegacyAcquireWait(
  body: { env: LeaseEnv; purpose: LeasePurpose; holder: string }, e: LeaseConflictError,
): Promise<void> {
  const binding = await resolveLegacyAcquireBinding(body.holder);
  if (!binding) return;
  await registerLeaseWaitFromAcquire({
    requirementId: binding.requirementId, taskId: binding.taskId,
    env: body.env, purpose: body.purpose, conflict: e.conflict, reasonText: e.message,
  });
}

/** REQ-2026-1763（§3.3/D7）：legacy acquire 成功 best-effort 获租收敛（201 响应逐字不变） */
export async function convergeLegacyAcquireWait(
  body: { env: LeaseEnv; purpose: LeasePurpose; holder: string }, leaseId: number,
): Promise<void> {
  const binding = await resolveLegacyAcquireBinding(body.holder);
  if (!binding) return;
  await convergeLeaseWaitOnAcquire({
    requirementId: binding.requirementId, taskId: binding.taskId,
    env: body.env, purpose: body.purpose, leaseId,
  });
}

/* ---------- 容量咨询锁（D7，AC2/AC6：dispatch 与 sweep 预留共用，跨实例串行化一切名额决策） ---------- */

/** 项目级容量锁 queue-capacity:p<id>（会话级 pg_advisory_lock，专用连接，finally 保证 unlock+release）。
 *  fn 内只做 DB 读写（毫秒级），不做上游网络调用；锁是编排层，判定规则仍在 queue-dispatch-rules。 */
export async function withQueueCapacityLock<T>(projectId: number, fn: () => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('queue-capacity:p' || $1))", [projectId]);
    try {
      return await fn();
    } finally {
      // unlock 失败不抛出（连接异常时 release 后 pool 丢弃该会话，锁随会话结束自动释放）
      await client.query("SELECT pg_advisory_unlock(hashtext('queue-capacity:p' || $1))", [projectId]).catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

/* ---------- 队列行读取器注入（D14/R16：防 lease-wait→queue-store→queue-observation→lease-wait 模块环） ---------- */

var rowsLoader: ((projectId: number) => Promise<QueueRow[]>) | undefined;
/** index.ts 启动时注册 loadActiveQueueRows（var 提升，任意导入顺序安全；未注册时 sweep 跳过依赖队列行的阶段） */
export function registerLeaseWaitRowsLoader(fn: (projectId: number) => Promise<QueueRow[]>): void {
  rowsLoader = fn;
}

/* ---------- sweep 编排（D4/D5/D6/D7，AC2；进程内 coalesce 防 release 触发与 30s 周期叠加失控） ---------- */

let sweepRunning = false;
let sweepRerun = false;
/** 待补跑环境过滤：undefined=无待补跑；null=全量；值=仅该环境（release 触发） */
let pendingEnvFilter: LeaseEnv | null | undefined;
let lastRegScanAt = 0;

/** sweep 入口：已有 sweep 在跑则置 rerun 标记，当前轮结束后补跑一轮（advanceLocks 同款范式）。
 *  envFilter=release 触发的环境（兼作「租约已释放」解除原因提示）；startup=启动补偿（立即登记扫描）。 */
export async function sweepLeaseWaits(opts?: { envFilter?: LeaseEnv; startup?: boolean }): Promise<void> {
  if (sweepRunning) {
    sweepRerun = true;
    const f = opts?.envFilter ?? null;
    if (pendingEnvFilter === undefined) pendingEnvFilter = f;
    else if (f === null) pendingEnvFilter = null; // 全量触发覆盖环境过滤
    return;
  }
  sweepRunning = true;
  try {
    let envFilter = opts?.envFilter;
    let startup = opts?.startup ?? false;
    do {
      sweepRerun = false;
      await sweepOnce(envFilter, startup).catch(() => undefined);
      const pending = pendingEnvFilter;
      pendingEnvFilter = undefined;
      envFilter = pending == null ? undefined : pending;
      startup = false;
    } while (sweepRerun);
  } finally {
    sweepRunning = false;
  }
}

/** 启动补偿（index.ts 启动链，rebuildTeamTaskObservations 之后）：活跃行全量重检 + 立即登记补偿扫描。
 *  notified 续回读不重发；崩溃窗口（notice_sent_at=NULL）走回查/补发送路径。 */
export async function recoverLeaseWaits(): Promise<void> {
  await sweepLeaseWaits({ startup: true });
}

/** 任务响应子任务归一（只取判定所需字段） */
function subTasksOf(task: Record<string, unknown>): Array<{ subTaskId: string; status: string }> {
  const raw = Array.isArray(task.subTasks) ? (task.subTasks as Array<Record<string, unknown>>) : [];
  return raw.map(s => ({ subTaskId: String(s.subTaskId ?? ''), status: String(s.status ?? '') }));
}
function liveRoomId(task: Record<string, unknown>): string | null {
  return typeof task.roomId === 'string' && task.roomId ? task.roomId : null;
}
function assignedToOf(task: Record<string, unknown>): { userId: string; displayName: string } {
  const at = (task.assignedTo && typeof task.assignedTo === 'object' ? task.assignedTo : {}) as Record<string, unknown>;
  return {
    userId: typeof at.userId === 'string' ? at.userId : '',
    displayName: typeof at.displayName === 'string' && at.displayName ? at.displayName : 'TL',
  };
}

/** 单轮 sweep：失效/恢复检测 → notified 回读 → 登记补偿扫描（节流）→ 公平候选 → 锁内预留 → 锁外发送 */
async function sweepOnce(envFilter: LeaseEnv | undefined, startup: boolean): Promise<void> {
  const nowMs = Date.now();
  const active = await loadActiveWaitRows(envFilter ? { env: envFilter } : undefined);
  const scanDue = startup || nowMs - lastRegScanAt >= REG_SCAN_INTERVAL_MS;
  if (!active.length && !scanDue) return; // 零成本轮

  // 本轮共享缓存：绑定上下文 / 队列行 / 实时租约（只读，单轮内一致）
  const ctxCache = new Map<string, BoundTaskContext | null>();
  const getCtx = async (projectId: number, requirementId: number, taskId: string): Promise<BoundTaskContext | null> => {
    const key = `${projectId}:${requirementId}:${taskId}`;
    if (ctxCache.has(key)) return ctxCache.get(key)!;
    const ctx = await resolveBoundTaskContext(projectId, requirementId, { taskId }).catch(() => null);
    ctxCache.set(key, ctx);
    return ctx;
  };
  const queueRowsCache = new Map<number, QueueRow[] | null>();
  const getQueueRows = async (projectId: number): Promise<QueueRow[] | null> => {
    if (!rowsLoader) return null;
    if (queueRowsCache.has(projectId)) return queueRowsCache.get(projectId)!;
    const rows = await rowsLoader(projectId).catch(() => null);
    queueRowsCache.set(projectId, rows);
    return rows;
  };
  const leaseCache = new Map<LeaseEnv, DeployLeaseDto[]>();
  const getLeases = async (env: LeaseEnv): Promise<DeployLeaseDto[]> => {
    const hit = leaseCache.get(env);
    if (hit) return hit;
    const ls = await listActiveLeases(env);
    leaseCache.set(env, ls);
    return ls;
  };
  // REQ-2026-1763（D9/§6.1）：响应窗口单轮内按项目缓存（与 ctxCache/leaseCache 同范式；零新定时器，切换即生效）
  const windowCache = new Map<number, number>();
  const getWindowMs = async (projectId: number): Promise<number> => {
    const hit = windowCache.get(projectId);
    if (hit != null) return hit;
    const v = await getLeaseWaitResponseWindowMs(projectId).catch(() => DEFAULT_RESPONSE_WINDOW_MS);
    windowCache.set(projectId, v);
    return v;
  };
  const execRoomOf = async (requirementId: number | string, taskId: string): Promise<string | null> => {
    const r = await queryOne<{ room_id: string | null }>(
      "SELECT room_id FROM requirement_execution WHERE requirement_id = $1 AND channel = 'team' AND task_id = $2",
      [requirementId, taskId]);
    return r?.room_id ?? null;
  };

  /* ---- 阶段 1：逐行失效与恢复检测（§4.4）+ notified 回读（§6.2） ---- */
  const waitingCandidates: LeaseWaitJoinedRow[] = [];
  const crashWindow: LeaseWaitJoinedRow[] = [];
  for (const row of active) {
    try {
      // 活跃绑定：需求已换轮/重试替换 → superseded
      if (String(row.req_team_task_id ?? '') !== row.parent_task_id) {
        await supersede(row, '需求已换轮或重试替换');
        continue;
      }
      const qrows = await getQueueRows(Number(row.project_id));
      const q = qrows?.find(r => Number(r.id) === Number(row.queue_entry_id));
      // REQ-2026-1653 返修 I1：queueGone 仅在读取器成功（qrows !== null）时判定——瞬态失败（null）
      // 不构成失效依据（与「缓存缺失不判失效」同纪律），本轮跳过失效判定下轮自愈；恢复检测（回读）不受影响
      const queueGone = queueEntryGone(qrows, row.queue_entry_id, row.parent_task_id);
      const obs = readTeamTaskObservation(row.parent_task_id);
      // REQ-2026-1763（D8/§5.1）：acquire 来源行判定——不依赖父任务 blocked、不消费原因文本、
      // 不调用 judgeRecovery 空快照规则（父 running 不是恢复证据，R8）；恢复证据仅四类：
      // 获租成功（D7 即时）/父终态/队列收敛/换轮重试替换。送达/回复/心跳一律不足为据（一期 D10 纪律沿用）。
      if (row.source === 'acquire') {
        const obsTerminal = obs !== null && (obs.status === 'completed' || obs.status === 'failed' || obs.status === 'cancelled');
        // waiting 行 obs 缺失/running/blocked/pending/paused/pending_review → 零上游调用保持候选
        const needReadback = row.status === 'notified' || queueGone || obsTerminal;
        if (!needReadback) {
          if (row.status === 'waiting') waitingCandidates.push(row);
          continue;
        }
        if (queueGone && q && q.status === 'cancelled') { await supersede(row, '队列条目已收敛'); continue; }
        const ctx = await getCtx(Number(row.project_id), Number(row.requirement_id), row.parent_task_id);
        if (!ctx) {
          if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
          if (row.status === 'waiting') waitingCandidates.push(row); // 瞬态解析失败保持，下轮自愈
          continue;
        }
        let resp: { status: string; task: Record<string, unknown> } | null = null;
        try {
          resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: row.parent_task_id });
        } catch {
          if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
          if (row.status === 'waiting') waitingCandidates.push(row); // 上游瞬态失败不消耗重试，下轮自愈
          continue;
        }
        const parentStatus = resp.status;
        if (parentStatus === 'failed' || parentStatus === 'cancelled') { await supersede(row, '任务已终态'); continue; }
        if (parentStatus === 'completed') {
          const kind = row.status === 'notified' && row.notice_sent_at ? 'auto' : 'manual';
          await markRecovered(row, kind, parentStatus, subTasksOf(resp.task).filter(s => s.status === 'completed').slice(0, 20));
          continue;
        }
        // 其它任何非终态状态 → 保持当前态（waiting→候选；notified→窗口判定）
        if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
        if (row.status === 'notified') {
          if (!row.notice_sent_at) { crashWindow.push(row); continue; } // 发送结果不明（崩溃窗口）→ 阶段 3 回查
          const windowMs = await getWindowMs(Number(row.project_id));
          if (nowMs - ms(row.notice_sent_at) >= windowMs) {
            // 无响应：退避回收名额（同轮候选选择自然推进下一候选，D9/§6.3）；超限 → manual
            const delay = retryBackoffMs(Number(row.send_attempts));
            if (delay === null) {
              await markManual(row, 'no-progress', `通知后 ${windowMs / 60_000} 分钟未推进且重试已超限（${row.send_attempts} 次发送）`);
            } else {
              await reclaimToWaiting(row, new Date(nowMs + delay));
            }
            continue;
          }
        }
        if (row.status === 'waiting') waitingCandidates.push(row);
        continue;
      }
      // blocked 来源：一期判定逐字不变（waiting/manual 搭观测缓存便车；notified 每轮回读）
      const needReadback = row.status === 'notified' || (obs !== null && obs.status !== 'blocked') || queueGone;
      if (!needReadback) {
        if (row.status === 'waiting') waitingCandidates.push(row);
        continue;
      }
      // 队列 cancelled 收敛是 monitor 权威观测 → 直接失效
      if (queueGone && q && q.status === 'cancelled') { await supersede(row, '队列条目已收敛'); continue; }
      const ctx = await getCtx(Number(row.project_id), Number(row.requirement_id), row.parent_task_id);
      if (!ctx) {
        if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
        if (row.status === 'waiting') waitingCandidates.push(row); // 瞬态解析失败保持，下轮自愈
        continue;
      }
      let resp: { status: string; task: Record<string, unknown> } | null = null;
      try {
        resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: row.parent_task_id });
      } catch {
        if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
        if (row.status === 'waiting') waitingCandidates.push(row);
        continue;
      }
      const parentStatus = resp.status;
      if (parentStatus === 'failed' || parentStatus === 'cancelled') { await supersede(row, '任务已终态'); continue; }
      if (parentStatus === 'completed') {
        const kind = row.status === 'notified' && row.notice_sent_at ? 'auto' : 'manual';
        await markRecovered(row, kind, parentStatus, subTasksOf(resp.task).filter(s => s.status === 'completed').slice(0, 20));
        continue;
      }
      if (parentStatus !== 'blocked') {
        // 父离开 blocked → 父+子双条件判定（仅送达/回复/心跳不足为据）
        const subs = subTasksOf(resp.task);
        const snapshot = Array.isArray(row.blocked_subtasks) ? row.blocked_subtasks : [];
        let hasNewResult = false;
        const snapshotIds = new Set(snapshot.map(s => s.subTaskId));
        const stateEvidence = subs.some(s => snapshotIds.has(s.subTaskId) && SUB_PROGRESS_STATES.has(s.status));
        if (snapshot.length && row.notice_sent_at && !stateEvidence) {
          hasNewResult = await checkNewResultAfterNotice(ctx, row.parent_task_id, snapshotIds, ms(row.notice_sent_at)).catch(() => false);
        }
        const j = judgeRecovery(parentStatus, subs, snapshot, iso(row.notice_sent_at), hasNewResult);
        if (j.recovered) {
          const kind = row.status === 'notified' && row.notice_sent_at ? 'auto' : 'manual';
          await markRecovered(row, kind, parentStatus, j.progress);
          continue;
        }
        if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
        // 父已恢复但子仍阻塞：notified 保留只等剩余阻塞；waiting/manual 保持
        if (row.status === 'waiting') waitingCandidates.push(row);
        continue;
      }
      // 父仍 blocked
      if (queueGone) { await supersede(row, '队列条目已收敛'); continue; }
      if (row.status === 'notified') {
        if (!row.notice_sent_at) { crashWindow.push(row); continue; } // 发送结果不明（崩溃窗口）→ 阶段 3 回查
        // REQ-2026-1763（D9）：一期固定 READBACK_TIMEOUT_MS 停止消费，改可配置响应窗口（缺省 120s）
        const windowMs = await getWindowMs(Number(row.project_id));
        if (nowMs - ms(row.notice_sent_at) >= windowMs) {
          // 未推进：回读已确认仍 blocked → 按退避回收/超限转 manual（重试发送重新走候选选择+预留）
          const delay = retryBackoffMs(Number(row.send_attempts));
          if (delay === null) {
            await markManual(row, 'no-progress', `通知后 ${windowMs / 60_000} 分钟未推进且重试已超限（${row.send_attempts} 次发送）`);
          } else {
            await reclaimToWaiting(row, new Date(nowMs + delay));
          }
          continue;
        }
      }
      if (row.status === 'waiting') waitingCandidates.push(row);
    } catch { /* 单行失败不影响其它行，下轮自愈 */ }
  }

  /* ---- 阶段 2：登记补偿扫描（节流 ≥5 分钟；漏 blocked 边沿兜底，双证据不放宽） ---- */
  if (scanDue && rowsLoader) {
    lastRegScanAt = nowMs;
    try {
      const projects = await query<{ project_id: number }>('SELECT DISTINCT project_id FROM requirement_queue');
      for (const p of projects) {
        const projectId = Number(p.project_id);
        const rows = await getQueueRows(projectId);
        if (!rows) continue;
        const activeEntries = new Set(
          (await loadActiveWaits(projectId).catch(() => [] as OccupiedWaitRow[])).map(w => String(w.queue_entry_id)));
        for (const entry of rows) {
          if (entry.status !== 'sent' || !entry.team_task_id) continue;
          const taskId = String(entry.team_task_id);
          if (activeEntries.has(String(entry.id))) continue;
          if (readTeamTaskObservation(taskId)?.status !== 'blocked') continue;
          const ctx = await getCtx(projectId, Number(entry.requirement_id), taskId);
          if (!ctx) continue;
          await registerLeaseWaitFromBlocked(entry, taskId,
            { baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken }).catch(() => undefined);
        }
      }
    } catch { /* 扫描失败不阻塞 sweep 主体，下轮节流重试 */ }
  }

  /* ---- 阶段 3：崩溃窗口回查（notified 且 notice_sent_at=NULL：不盲重发，先回查再回收/补发送） ---- */
  for (const row of crashWindow) {
    try {
      const ctx = await getCtx(Number(row.project_id), Number(row.requirement_id), row.parent_task_id);
      if (!ctx) continue; // 瞬态失败保持，下轮自愈
      let resp: { status: string; task: Record<string, unknown> } | null = null;
      try {
        resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: row.parent_task_id });
      } catch { /* 回读失败继续房间回查 */ }
      if (resp) {
        if (resp.status === 'failed' || resp.status === 'cancelled') { await supersede(row, '任务已终态'); continue; }
        if (resp.status === 'completed') { await markRecovered(row, 'manual', resp.status, subTasksOf(resp.task).filter(s => s.status === 'completed').slice(0, 20)); continue; }
        // REQ-2026-1763（D8）：acquire 行不调用 judgeRecovery 空快照规则（父离开 blocked 不是恢复证据）→ 直接房间回查
        if (resp.status !== 'blocked' && row.source !== 'acquire') {
          const j = judgeRecovery(resp.status, subTasksOf(resp.task), Array.isArray(row.blocked_subtasks) ? row.blocked_subtasks : [], null, false);
          if (j.recovered) { await markRecovered(row, 'manual', resp.status, j.progress); continue; }
        }
      }
      // 房间消息批次标记回查（send_attempts>0 才可能有已发消息）
      const attempts = Number(row.send_attempts);
      if (attempts > 0) {
        const roomId = (resp ? liveRoomId(resp.task) : null) ?? await execRoomOf(row.requirement_id, row.parent_task_id);
        if (roomId) {
          const delivered = await findDeliveredNotice(ctx, roomId, Number(row.id), attempts).catch(() => null);
          if (delivered) {
            await exec(
              "UPDATE requirement_lease_wait SET notice_sent_at = NOW(), notices = notices || $2::jsonb, updated_at = NOW() WHERE id = $1 AND status = 'notified'",
              [row.id, JSON.stringify([{ attempt: attempts, sentAt: new Date().toISOString(), eventId: delivered, outcome: 'delivered-recheck' }])]);
            continue; // 视同已送达，转回读阶段，不重发、不写事件
          }
        }
      }
      // 未送达 → 回收排期（send_attempts=0 崩溃窗口立即可重试；>0 按退避）；超限 → manual
      const delay = retryBackoffMs(attempts);
      if (delay === null) {
        await markManual(row, 'send-failed', `通知发送结果不明且重试已超限（${attempts} 次发送）`);
      } else {
        await reclaimToWaiting(row, new Date(attempts === 0 ? nowMs : nowMs + delay));
      }
    } catch { /* 单行失败不影响其它行 */ }
  }

  /* ---- 阶段 4：waiting 候选选择（D5 公平排序 + 冲突实时解除 + 重试期到达） ---- */
  const due = waitingCandidates.filter(r => !r.next_retry_at || ms(r.next_retry_at) <= nowMs);
  const ready: LeaseWaitJoinedRow[] = [];
  for (const row of fairOrderWaits(due, nowMs)) {
    const leases = await getLeases(row.env as LeaseEnv);
    if (!activeConflict(leases, row.env as LeaseEnv, row.purpose as LeasePurpose, Date.now())) ready.push(row);
  }
  if (!ready.length) return;

  /* ---- 阶段 5：预留段（锁内，D7：新鲜读占用 + D6 互斥 + 守卫 UPDATE 原子预留；只做 DB 读写） ---- */
  const byProject = new Map<number, LeaseWaitJoinedRow[]>();
  for (const row of ready) {
    const list = byProject.get(Number(row.project_id)) ?? [];
    list.push(row);
    byProject.set(Number(row.project_id), list);
  }
  const reserved: LeaseWaitJoinedRow[] = [];
  for (const [projectId, list] of byProject) {
    await withQueueCapacityLock(projectId, async () => {
      // 锁内新鲜读（D7：不走轮内缓存——它实例可能刚在锁外完成派发，陈旧 sent 集会致超发）
      const qrows = rowsLoader ? await rowsLoader(projectId).catch(() => null) : null;
      if (!qrows) return;
      const sentRows = qrows.filter(r => r.status === 'sent');
      let occupied = countOccupied(sentRows, await loadActiveWaits(projectId));
      const maxParallel = await getQueueMaxParallel(projectId);
      // 预 acquiring 窗口互斥（§4.3）：活跃 notified 行镜像租约规则 + 本轮已预留追踪
      const freshActive = await loadActiveWaitRows({ projectId });
      const notifiedDeployEnvs = new Set(freshActive.filter(w => w.status === 'notified' && w.purpose === 'deploy').map(w => w.env));
      // 验证环境池（D7）：verify notified 互斥按 env 独立（槽位间互不影响；legacy verification 行为不变）
      const notifiedVerifyEnvs = new Set(freshActive.filter(w => w.status === 'notified' && w.purpose === 'verify' && isVerificationEnv(w.env)).map(w => w.env));
      const deployReservedThisRound = new Set<string>();
      const freshLeases = new Map<LeaseEnv, DeployLeaseDto[]>();
      for (const row of list) {
        // REQ-2026-1763（D10/§5.4）：acquire 来源候选预留占用中性（条目本已 sent 占用，预留是唤醒动作）——
        // 不受 occupied<maxParallel 闸门约束（满队列可唤醒，防死锁 R3）；blocked 候选一期闸门逐字
        //（break→continue：occupied 只增不减，纯 blocked 列表行为等价）；D6 环境互斥与新鲜冲突复核同享。
        const isAcquire = row.source === 'acquire';
        if (!isAcquire && occupied >= maxParallel) continue;
        // 队列行新鲜核对（收敛/换绑窗口防误预留）
        const q = qrows.find(r => Number(r.id) === Number(row.queue_entry_id));
        if (!q || q.status !== 'sent' || String(q.team_task_id ?? '') !== row.parent_task_id) continue;
        // 冲突新鲜复核（锁内 DB 时钟权威）
        const env = row.env as LeaseEnv;
        if (!freshLeases.has(env)) freshLeases.set(env, await listActiveLeases(env));
        if (activeConflict(freshLeases.get(env)!, env, row.purpose as LeasePurpose, Date.now())) continue;
        // D6 互斥：同环境 deploy 逐个唤醒；deploy/verify 交叉互斥；verify 按容量并行
        if (row.purpose === 'deploy') {
          if (deployReservedThisRound.has(env) || notifiedDeployEnvs.has(env)) continue;
          if (isVerificationEnv(env) && notifiedVerifyEnvs.has(env)) continue;
        } else if (notifiedDeployEnvs.has(env)) {
          continue;
        }
        if (!(await reserve(row))) continue; // 0 行=并发已处理（失效/人工恢复/它实例预留/获租收敛）
        if (!isAcquire) occupied++; // acquire 预留不消耗新名额（D10）
        if (row.purpose === 'deploy') { deployReservedThisRound.add(env); notifiedDeployEnvs.add(env); }
        else notifiedVerifyEnvs.add(env);
        reserved.push(row);
      }
    }).catch(() => undefined);
  }

  /* ---- 阶段 6：发送段（锁外，§5 五重复核 + 模板 + 失败先回查） ---- */
  for (const row of reserved) {
    await sendNotice(row, getCtx, execRoomOf, envFilter != null && row.env === envFilter).catch(() => undefined);
  }
}

/** 通知后新结果版本证据（best-effort，仅状态证据不足时调用；只消费结果版本时间，不消费送达/回复/心跳） */
async function checkNewResultAfterNotice(
  ctx: BoundTaskContext, taskId: string, snapshotIds: Set<string>, noticeSentMs: number,
): Promise<boolean> {
  const results = await listTaskResults({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId, includeSubTasks: true });
  return results.some(r => {
    if (!r.subTaskId || !snapshotIds.has(r.subTaskId)) return false;
    const raw = r.raw as Record<string, unknown>;
    const t = Date.parse(String(raw.createdAt ?? raw.submittedAt ?? raw.updatedAt ?? ''));
    return Number.isFinite(t) && t > noticeSentMs;
  });
}

/** 房间消息批次标记回查（§6.3：本团队账号发送 + body 含「等待批次 {waitId}」与「第 {attempt} 次通知」） */
async function findDeliveredNotice(ctx: BoundTaskContext, roomId: string, waitId: number, attempt: number): Promise<string | null> {
  const page = await readRoomMessages({ homeserver: ctx.homeserver, accessToken: ctx.team.accessToken, roomId, limit: 20 });
  const hit = page.events.find(m =>
    m.sender === ctx.team.matrixUserId && m.body.includes(`等待批次 ${waitId}`) && m.body.includes(`第 ${attempt} 次通知`));
  return hit ? hit.eventId : null;
}

/** 解除原因描述（§5.2 best-effort 如实：快照到期已过→自然过期；release 触发→已释放；其余→实时复核冲突已消失） */
function releaseDescOf(row: LeaseWaitRow, releaseHint: boolean, nowMs: number): string {
  const holder = row.holder_snapshot ? `（原占用者 ${row.holder_snapshot}）` : '';
  if (row.expires_at_snapshot && ms(row.expires_at_snapshot) <= nowMs) return `租约已自然过期${holder}`;
  if (releaseHint) return `租约已释放${holder}`;
  return '实时复核冲突已消失';
}

/** 已交付版本快照（§5.2 best-effort 不造数：最新轮 result_summary ≤200 字；取不到固定如实文案） */
async function versionSnapshotOf(requirementId: number | string): Promise<string> {
  const r = await queryOne<{ result_summary: string | null }>(
    "SELECT result_summary FROM requirement_execution_round WHERE requirement_id = $1 AND channel = 'team' " +
    "AND result_summary IS NOT NULL AND result_summary <> '' ORDER BY round_no DESC LIMIT 1",
    [requirementId]).catch(() => undefined);
  const summary = (r?.result_summary ?? '').trim();
  return summary ? summary.slice(0, 200) : '以任务室已交付记录为准（自动快照未取得）';
}

/** 发送前复核（§5.1 顺序即校验顺序，任一失败不发送）+ 通知发送 + 失败先回查（§6.3） */
async function sendNotice(
  row: LeaseWaitJoinedRow,
  getCtx: (projectId: number, requirementId: number, taskId: string) => Promise<BoundTaskContext | null>,
  execRoomOf: (requirementId: number | string, taskId: string) => Promise<string | null>,
  releaseHint: boolean,
): Promise<void> {
  // 1. 活跃绑定（发送时再核一次）
  const req = await queryOne<{ code: string; team_task_id: string | null }>(
    'SELECT code, team_task_id FROM requirement WHERE id = $1', [row.requirement_id]);
  if (!req || String(req.team_task_id ?? '') !== row.parent_task_id) { await supersede(row, '需求已换轮或重试替换'); return; }
  const q = await queryOne<{ status: string; team_task_id: string | null }>(
    'SELECT status, team_task_id FROM requirement_queue WHERE id = $1', [row.queue_entry_id]);
  if (!q || q.status !== 'sent' || String(q.team_task_id ?? '') !== row.parent_task_id) { await supersede(row, '队列条目已收敛'); return; }
  // 2. 绑定解析（权限/工作区/团队/原实例）
  const ctx = await getCtx(Number(row.project_id), Number(row.requirement_id), row.parent_task_id);
  if (!ctx) { await supersede(row, '绑定不明'); return; }
  // 3. 实时状态（仍 blocked 才发送；终态/已离开 blocked 转回读判定）
  let resp: { status: string; task: Record<string, unknown> };
  try {
    resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: row.parent_task_id });
  } catch {
    // 上游瞬态失败：未发生发送尝试，回收短期排期（不消耗重试次数），下轮重新候选
    await reclaimToWaiting(row, new Date(Date.now() + BACKOFF_RETRY_MS[0]));
    return;
  }
  if (resp.status === 'failed' || resp.status === 'cancelled') { await supersede(row, '任务已终态'); return; }
  if (resp.status === 'completed') {
    await markRecovered(row, 'manual', resp.status, subTasksOf(resp.task).filter(s => s.status === 'completed').slice(0, 20));
    return;
  }
  if (resp.status !== 'blocked') {
    // REQ-2026-1763（D8/§5.2）：acquire 行任何非终态状态（含 running/blocked/pending/paused/pending_review）
    // 继续发送——环境已可用，TL 应续接部署/验证（不要求父 blocked，不调用 judgeRecovery）
    if (row.source !== 'acquire') {
      const j = judgeRecovery(resp.status, subTasksOf(resp.task), Array.isArray(row.blocked_subtasks) ? row.blocked_subtasks : [], null, false);
      if (j.recovered) { await markRecovered(row, 'manual', resp.status, j.progress); return; }
      return; // 已离开 blocked 但无进展证据：不发送，保留 notified 续回读
    }
  }
  // 4. roomId（live 优先，缺失回落执行行；仍缺失不猜房间）
  const roomId = liveRoomId(resp.task) ?? await execRoomOf(row.requirement_id, row.parent_task_id);
  if (!roomId) { await supersede(row, '任务室缺失'); return; }
  // 5. tlUserId
  const tl = assignedToOf(resp.task);
  if (!tl.userId) { await supersede(row, '绑定不明'); return; }

  // 发送尝试计数（含失败——持续失败场景 ≤4 次尝试后转 manual；崩溃安全：先落库再发网络请求）
  const attemptRow = await queryOne<{ send_attempts: number }>(
    "UPDATE requirement_lease_wait SET send_attempts = send_attempts + 1, updated_at = NOW() WHERE id = $1 AND status = 'notified' RETURNING send_attempts",
    [row.id]);
  if (!attemptRow) return; // 并发已迁移（失效/人工恢复）→ 不发送
  const attempt = Number(attemptRow.send_attempts);
  const releaseDesc = releaseDescOf(row, releaseHint, Date.now());
  const versionSnapshot = await versionSnapshotOf(row.requirement_id);
  // REQ-2026-1763（§5.3）：acquire 行模板两处变体（等待来源行 + 子任务/下一步文案）；blocked 行一期模板逐字不变。
  // 批次标记（等待批次 {waitId} + 第 {attempt} 次通知）一期口径逐字（回查依赖标记）；仅原任务室 @TL。
  const isAcquire = row.source === 'acquire';
  const body = (
    `@${tl.displayName} 【租约等待唤醒·需求 ${req.code}】\n` +
    (isAcquire ? '等待来源：申请时登记（租约申请冲突）\n' : '') +
    `等待分类：${envLabel(row.env)}·${PURPOSE_LABEL[row.purpose] ?? row.purpose}·${CONFLICT_LABEL[row.conflict_type] ?? row.conflict_type}\n` +
    `父任务：${row.parent_task_id}\n` +
    (isAcquire
      ? `子任务：顶层任务（申请登记批次 ${row.block_batch}）\n`
      : `子任务：${row.sub_task_id ?? '顶层任务'}（阻塞批次 ${row.block_batch}）\n`) +
    `解除原因：${releaseDesc}\n` +
    `已交付版本：${versionSnapshot}\n` +
    (isAcquire
      ? '下一步：请在原任务室复核租约与部署/验证子任务状态 → 环境已可用，继续原部署/验证流程（仍需正常获取租约）→ 复用已合入代码与发布证据（不重复研发）。\n'
      : '下一步：请在原任务室复核最新任务状态与租约 → 恢复仍阻塞的父任务与原部署子任务 → 复用已合入代码、发布证据与兼容版本（不重复研发）→ 部署仍需正常获取租约。\n') +
    `（第 ${attempt} 次通知·等待批次 ${row.id}；黑灯自动编排仅通知，恢复动作由 TL 在原授权内完成）`
  ).slice(0, 2000);
  try {
    const { eventId } = await sendRoomMessage({
      homeserver: ctx.homeserver, accessToken: ctx.team.accessToken, roomId, body, mentionUserIds: [tl.userId],
    });
    // 发送成功：notice_sent_at + notices 追加（时间线数据源）+ 恰一条 lease_wait_notice_sent 事件
    await exec(
      "UPDATE requirement_lease_wait SET notice_sent_at = NOW(), notices = notices || $2::jsonb, updated_at = NOW() WHERE id = $1 AND status = 'notified'",
      [row.id, JSON.stringify([{ attempt, sentAt: new Date().toISOString(), eventId, outcome: 'sent' }])]);
    await addRequirementEvent(Number(row.requirement_id), 'lease_wait_notice_sent', null,
      `租约冲突已解除，已在原任务室通知 TL 续接执行（需求 ${req.code}，taskId=${row.parent_task_id}，第 ${attempt} 次通知）`,
      {
        waitId: Number(row.id), requirementCode: req.code, projectId: Number(row.project_id),
        taskId: row.parent_task_id, subTaskId: row.sub_task_id, roomId, env: row.env, purpose: row.purpose,
        attempt, eventId, releaseDesc,
      }).catch(() => undefined);
  } catch (e) {
    await handleSendFailure(row, ctx, roomId, attempt, (e as Error).message || '未知错误');
  }
}

/** 发送失败/超时先回查（§6.3）：①任务状态回读 ②房间消息批次标记 ③仍 blocked 且未送达 → 退避回收/超限 manual */
async function handleSendFailure(
  row: LeaseWaitJoinedRow, ctx: BoundTaskContext, roomId: string, attempt: number, errMsg: string,
): Promise<void> {
  // 1. 回读任务状态（已恢复 → recovered 不重试；父终态 → superseded）
  try {
    const resp = await getTeamTask({ baseUrl: ctx.taskApiBase, accessToken: ctx.team.accessToken, taskId: row.parent_task_id });
    if (resp.status === 'failed' || resp.status === 'cancelled') { await supersede(row, '任务已终态'); return; }
    if (resp.status === 'completed') {
      await markRecovered(row, 'auto', resp.status, subTasksOf(resp.task).filter(s => s.status === 'completed').slice(0, 20));
      return;
    }
    // REQ-2026-1763（D8）：acquire 行非终态非 blocked → 不走 judgeRecovery（父离开 blocked 不是恢复证据），继续房间回查
    if (resp.status !== 'blocked' && row.source !== 'acquire') {
      const j = judgeRecovery(resp.status, subTasksOf(resp.task), Array.isArray(row.blocked_subtasks) ? row.blocked_subtasks : [], iso(row.notice_sent_at), false);
      if (j.recovered) { await markRecovered(row, 'auto', resp.status, j.progress); return; }
    }
  } catch { /* 回读失败继续房间回查 */ }
  // 2. best-effort 房间消息批次标记（已送达 → 不重发，转回读；不写事件）
  try {
    const delivered = await findDeliveredNotice(ctx, roomId, Number(row.id), attempt);
    if (delivered) {
      await exec(
        "UPDATE requirement_lease_wait SET notice_sent_at = NOW(), notices = notices || $2::jsonb, updated_at = NOW() WHERE id = $1 AND status = 'notified'",
        [row.id, JSON.stringify([{ attempt, sentAt: new Date().toISOString(), eventId: delivered, outcome: 'delivered-recheck' }])]);
      return;
    }
  } catch { /* 回查失败按未送达处理 */ }
  // 3. 仍 blocked 且未送达：退避回收（重试重新走候选选择+预留）；超限 → manual + 恰一条事件 + 人工协助入口
  const delay = retryBackoffMs(attempt);
  if (delay === null) {
    await markManual(row, 'send-failed', `通知发送失败超限（${errMsg.slice(0, 200)}）`);
  } else {
    await reclaimToWaiting(row, new Date(Date.now() + delay));
  }
}

/* ---------- 释放监听注册（D4/§4.1：模块初始化时注册，var 提升防 TDZ；模块顶层零其它跨模块调用） ---------- */

registerLeaseReleaseListener(env => {
  void sweepLeaseWaits({ envFilter: env }).catch(() => undefined);
});