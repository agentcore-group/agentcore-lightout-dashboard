import type { ExecUsageItem } from './requirement-service';
import type { AssetManifestItem } from './asset-read-receipt';
import type { BaselineRef } from './code-index-service';

export type RoundChannel = 'team' | 'solo';
export type RoundStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';
export type RoundScope = 'analysis' | 'design' | 'implement' | 'verify';
export interface RoundAuthorization { write: boolean; deploy: boolean }

/** 轮次行（requirement_execution_round；BIGINT 经 node-postgres 运行时为 string，消费点 Number() 收敛） */
export interface RoundRow {
  id: number;
  requirement_id: number;
  project_id: number;
  round_no: number;
  channel: RoundChannel;
  task_id: string | null;
  team_name: string | null;
  status: RoundStatus;
  scope: RoundScope;
  authorization: RoundAuthorization;
  input_snapshot: RoundInputSnapshot;
  result_summary: string | null;
  deliverable_refs: DeliverableRefs | null;
  attempt: number;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

/** 交付物引用（§2.6.1 双形态；聚合失败落最小形态 {channel,taskId}，故除两必填键外宽松透传） */
export type DeliverableRefs = { channel: RoundChannel; taskId: string } & Record<string, unknown>;

/** 输入快照历史轮次项（§2.6.3） */
export interface RoundSnapshotHistoryItem {
  roundNo: number;
  channel: RoundChannel;
  taskId: string | null;
  status: RoundStatus;
  scope: RoundScope;
  authorization: RoundAuthorization;
  summary: string | null;
  startedAt: string | null;
  finishedAt: string | null;
}
/** 已确认决策派生项（§2.6.2：历史轮次结果摘要 + 人工补充要求，无新存储） */
export interface RoundConfirmedDecision { roundNo: number; kind: 'round_result' | 'supplement'; text: string }

/** 输入快照（§2.6.3 结构冻结；创建即固化，永不修改）。
 *  REQ-2026-1603（§2.6.2）：additive 可选键仅继续修改轮写入（legacy 轮/首轮快照无这些键，旧消费者忽略）。 */
export interface RoundInputSnapshot {
  version: 1;
  original: { code: string; title: string; priority: string; description: string; acceptance: string };
  history: RoundSnapshotHistoryItem[];
  confirmedDecisions: RoundConfirmedDecision[];
  deliverableRefs: DeliverableRefs[];
  supplement: string;
  scope: RoundScope;
  authorization: RoundAuthorization;
  /** 体量守卫标记（序列化 >64KB 时 history 仅保留最近 20 轮；防御性条款） */
  truncated?: boolean;
  /** REQ-2026-1603：轮次来源标记（无此键 = dispatch/continue legacy 轮） */
  origin?: 'continue-modify';
  /** REQ-2026-1603：发起前需求终态（审计/展示） */
  resumeFrom?: 'done'; // REQ-2026-1740：online 并入 done（历史快照 'online' 值原样保留，仅类型收敛）
  /** REQ-2026-1603：修改意见富文本原样（含内联 base64 截图，≤MAX_RICH_TEXT；时间线渲染权威） */
  opinionHtml?: string;
  /** REQ-2026-1603：补充验收标准纯文本摘录 ≤4000（可空串） */
  acceptanceSupplement?: string;
  /** REQ-2026-1603：补充验收标准富文本原样（可空串） */
  acceptanceSupplementHtml?: string;
  /** REQ-2026-1603：创建时捕获的 main 基线引用（D6；获取失败 repos=[] + note） */
  baseline?: RoundBaseline;
  /** REQ-2026-1724（D3）：统一编辑器续轮标记（仅 continue-modify v2 写入；legacy 轮/首轮无此键，旧消费者忽略） */
  editorVersion?: number;
  /** REQ-2026-1724（D3）：本轮一句话修改想法（纯文本 ≤2000） */
  idea?: string;
  /** REQ-2026-1724（D3）：想法框图片经正文通道上传后绑轮的 imageId */
  ideaImageIds?: number[];
  /** REQ-2026-1724（D3）：确认版内容（AI 回填后可编辑 / 手工填写 / 跳过 AI 缺省） */
  confirmed?: RoundConfirmedContent;
  /** REQ-2026-1724（D3）：confirmed 富文本参考图（服务端 extractBodyImageIds 提取为权威并入客户端清单） */
  bodyImageIds?: number[];
  /** REQ-2026-1724（D3）：本轮设计资料清单 id（无资料 null；solo 仅记录供展示，不派发字节） */
  assetManifestId?: number | null;
}

/** REQ-2026-1724（D3）：本轮确认版内容（创建即固化，永不修改） */
export interface RoundConfirmedContent {
  /** 本轮标题 ≤200（缺省继承原标题） */
  title: string;
  /** 增量描述富文本（逻辑路径参考图；缺省 = 想法转义文本） */
  descriptionHtml: string;
  /** htmlToText 摘录 ≤4000 */
  descriptionText: string;
  /** 实施建议纯文本 ≤4000（可空串） */
  suggestions: string;
  /** 本轮验收标准富文本（可空串） */
  acceptanceHtml: string;
  /** 摘录 ≤4000（可空串） */
  acceptanceText: string;
  /** P0|P1|P2（缺省继承 requirement.priority） */
  priority: string;
}

/** REQ-2026-1603（§2.6.2/§3.3）：基线引用快照结构（只含公开 commit 引用，绝不携带凭证） */
export interface RoundBaseline {
  capturedAt: string;
  repos: BaselineRef[];
  note: string | null;
}

/** REQ-2026-1603（§2.6.2）：继续修改轮快照附加键（仅 continueModifyRequirement 传入；创建即固化）。
 *  REQ-2026-1724（D3）：v2 additive 可选键仅统一编辑器续轮写入（全缺省 = 1603 快照格式逐字）。 */
export interface RoundOriginExtra {
  origin: 'continue-modify';
  resumeFrom: 'done'; // REQ-2026-1740：online 并入 done
  opinionHtml: string;
  acceptanceSupplement: string;
  acceptanceSupplementHtml: string;
  baseline: RoundBaseline;
  editorVersion?: number;
  idea?: string;
  ideaImageIds?: number[];
  confirmed?: RoundConfirmedContent;
  bodyImageIds?: number[];
  assetManifestId?: number | null;
}

/** 轮次摘要基础 DTO（既有键逐字不变；dispatch/continue 响应保持基础形态，旧客户端零感知） */
export interface RoundSummaryBaseDto {
  roundNo: number;
  channel: RoundChannel;
  status: RoundStatus;
  scope: RoundScope;
  authorization: RoundAuthorization;
  taskId: string | null;
  teamName: string | null;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  resultSummary: string | null;
  supplement: string;
  /** REQ-2026-1603（§3.3 additive）：轮次来源（派生自 input_snapshot.origin；legacy 轮恒 dispatch） */
  origin: 'dispatch' | 'continue-modify';
}

/** REQ-2026-1604（§1.1 additive）：轮次参与人（去重键：agentId 非空按 agentId，否则按 name；同名不同 id 不合并） */
export interface RoundParticipant { name: string; agentId: string | null }

/** REQ-2026-1604（§1.1 additive）：轮次投入富化键（详情 rounds / GET rounds 两视图共用；缺失 null，绝不记 0） */
export interface RoundInvestmentDto {
  /** 派生 = finishedAt − startedAt（≥0）；running/未结束/时间缺失/负值（防御）→ null */
  durationMs: number | null;
  /** Σ 归属本轮全部执行历史行 usage 的 totalTokens（单项 totalTokens ?? input+output，与前端 sumExecUsage 同口径）；无任何可用 usage → null */
  tokenTotal: number | null;
  /** 归属执行行 usage 数组按 attempt 升序拼接（供拆分展示）；无数据 → null */
  tokenUsage: ExecUsageItem[] | null;
  /** 归属执行行全部 usage 非 NULL → true；任一行 NULL → false；无归属执行行（未派发）→ true（空集完整） */
  tokenComplete: boolean;
  /** team：refs.subTaskCount（历史轮无键 → null）；solo：结构恒 0（单兵轮无子任务，领域事实非缺失） */
  subTaskCount: number | null;
  completedSubTaskCount: number | null;
  /** team：refs.participants（历史轮无键 → null）；solo：归属 taskId 的 agent_task 行；无行 → null */
  participants: RoundParticipant[] | null;
  /** 本轮全部 attempt 的 taskId（round_dispatched 事件映射 ∪ round.task_id，升序去重）；未派发 → [] */
  attemptTaskIds: string[];
}

/** 轮次摘要 DTO（详情顶层 rounds；契约 §3.3 + REQ-2026-1604 §1.1 富化） */
export interface RoundSummaryDto extends RoundSummaryBaseDto, RoundInvestmentDto {}
/** REQ-2026-1724（D8）：轮级设计资料清单 DTO（由 snapshot.assetManifestId 派生，纯只读；无资料 null） */
export interface RoundAssetsDto {
  manifestId: number;
  version: number;
  items: AssetManifestItem[];
  totalBytes: number;
}

/** 轮次全量 DTO（GET rounds；契约 §3.3） */
export interface RoundDto extends RoundSummaryDto {
  inputSnapshot: RoundInputSnapshot;
  deliverableRefs: DeliverableRefs | null;
  createdAt: string;
  updatedAt: string;
  /** REQ-2026-1724（D8 additive）：仅单轮详情端点（GET rounds/:roundNo）填充；列表视图零改动 */
  roundAssets?: RoundAssetsDto | null;
}
/** REQ-2026-1604（§1.4①）：轮次列表瘦身条目（view=summary；富化摘要 + 交付引用 + 时间戳，不含 inputSnapshot） */
export interface RoundListEntryDto extends RoundSummaryDto {
  deliverableRefs: DeliverableRefs | null;
  createdAt: string;
  updatedAt: string;
}
