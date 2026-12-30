/**
 * REQ-2026-1774（产线观测 E05）：按需异步语义分类服务（设计 §4）。
 *
 * 先确定性、再按需异步：仅对 duty=unknown（或指定 eventIds）的行为事件做语义细化；
 * 只写 semantic_* 列（semantic_state/semantic_duty/semantic_note），绝不触碰确定性 behavior/duty/evidence，
 * 分类失败/模型未配置不损确定性数据与既有提示（AC4）。
 *
 * 模型链路复用平台生成模型配置（generation-model-service）+ 既有 chatCompletion 适配器；
 * 每执行单飞防重入；fire-and-forget 后台执行，接口立即返回 queued/state。
 * 提示词仅注入白名单证据（事件类型/标题/时间），不注入自由文本正文；凭证仅内存流转绝不落日志。
 * 失败仅记错误码/脱敏短文案（AdapterError.message 已脱敏，截断 200 字），不落上游响应正文。
 */
import { z } from 'zod';
import { query, exec } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { openGenerationModel } from './generation-model-service';
import { chatCompletion } from '../adapters/model-chat';
import { DUTY_CATEGORIES } from './tl-duty-baseline-service';
import { listSemanticCandidates, type BehaviorRow } from './tl-duty-behavior-service';

const BATCH_SIZE = 20;
const CALL_TIMEOUT_MS = 60_000;
const NOTE_LIMIT = 500;

/** 每执行单飞（防重复触发并发分类同一执行） */
const inflight = new Set<number>();

const semanticOutputSchema = z.array(z.object({
  eventId: z.string().min(1).max(64),
  duty: z.enum(DUTY_CATEGORIES),
  explanation: z.string().max(2000).optional(),
}));

/** 提取模型输出中的 JSON 数组（容忍 ```json 围栏与前后缀文本；team-assist extractJson 同思路） */
export function extractJsonArray(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf('[');
  const end = body.lastIndexOf(']');
  if (start < 0 || end <= start) throw new AdapterError('语义分类输出不是合法 JSON 数组');
  return JSON.parse(body.slice(start, end + 1));
}

function buildPrompt(batch: BehaviorRow[]): string {
  const items = batch.map(r => ({
    eventId: r.event_id,
    eventType: r.event_type,
    occurredAt: r.occurred_at instanceof Date ? r.occurred_at.toISOString() : null,
    title: typeof r.evidence?.title === 'string' ? r.evidence.title.slice(0, 200) : null,
  }));
  return [
    '你是研发团队协作行为分类器。以下是一个团队 TL（leader）的确定性行为事件（白名单证据，无自由文本正文）。',
    '请把每个事件归入八类职责之一：intent(意图理解)/dispatch(派单协调)/code_reading(代码阅读)/tech_review(技术评审)/compile_test(编译测试)/env_debug(环境排障)/delivery_summary(交付总结)/unknown(未知)。',
    '仅凭工具名或 Shell 次数不能判定职责越界；证据不足时归 unknown。',
    '只输出 JSON 数组：[{"eventId":"…","duty":"…","explanation":"简短中文理由"}]，不要输出其他文本。',
    '事件列表：' + JSON.stringify(items),
  ].join('\n');
}

async function markState(ids: number[], state: string, note: string | null, duty: string | null): Promise<void> {
  if (ids.length === 0) return;
  const ph = ids.map((_, i) => '$' + (i + 4)).join(', ');
  await exec(
    `UPDATE tl_behavior_event SET semantic_state = $1, semantic_note = $2, semantic_duty = $3, updated_at = NOW() WHERE id IN (${ph})`,
    [state, note, duty, ...ids]);
}

/** 后台分类单执行（调用方已置 pending；本函数只更新 semantic_* 列） */
async function classifyExecution(executionId: number, rows: BehaviorRow[]): Promise<void> {
  const cfg = await openGenerationModel();
  if (!cfg) {
    await markState(rows.map(r => Number(r.id)), 'unavailable', '生成模型未配置，语义分类不可用（确定性数据不受影响）', null);
    return;
  }
  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);
    const ids = batch.map(r => Number(r.id));
    try {
      const text = await chatCompletion(cfg, [
        { role: 'system', content: '你是严谨的 JSON 输出分类器。' },
        { role: 'user', content: buildPrompt(batch) },
      ], { timeoutMs: CALL_TIMEOUT_MS, maxTokens: 2048 });
      const parsed = semanticOutputSchema.parse(extractJsonArray(text));
      const byId = new Map(parsed.map(p => [p.eventId, p]));
      for (const r of batch) {
        const p = byId.get(r.event_id);
        if (!p) {
          await markState([Number(r.id)], 'failed', '语义分类输出缺少该事件（确定性数据不受影响）', null);
          continue;
        }
        await markState([Number(r.id)], 'done', (p.explanation ?? '').slice(0, NOTE_LIMIT) || null, p.duty);
      }
    } catch (e) {
      // 失败仅记脱敏短文案/错误名；确定性列零改动
      const note = e instanceof AdapterError ? e.message.slice(0, 200)
        : e instanceof z.ZodError ? '语义分类输出未通过结构校验'
        : '语义分类失败（' + String((e as Error)?.name ?? 'Error').slice(0, 64) + '）';
      await markState(ids, 'failed', note + '（确定性数据不受影响）', null);
    }
  }
}

export interface ClassifyInput {
  projectId: number;
  requirementId: number;
  executionIds: number[];
  eventIds?: string[];
}

/** 触发按需异步语义分类：置 pending 后立即返回；后台 fire-and-forget（每执行单飞）。 */
export async function startSemanticClassification(input: ClassifyInput): Promise<{
  queued: number; state: 'started' | 'nothing' | 'unavailable';
}> {
  const candidates = await listSemanticCandidates(input.executionIds, input.eventIds);
  const eligible = candidates.filter(r => ['none', 'failed', 'unavailable'].includes(r.semantic_state));
  if (eligible.length === 0) return { queued: 0, state: 'nothing' };

  // 模型未配置：如实置 unavailable（不启动后台任务；确定性数据不受影响）
  const cfg = await openGenerationModel();
  if (!cfg) {
    await markState(eligible.map(r => Number(r.id)), 'unavailable', '生成模型未配置，语义分类不可用（确定性数据不受影响）', null);
    return { queued: 0, state: 'unavailable' };
  }

  const byExec = new Map<number, BehaviorRow[]>();
  for (const r of eligible) {
    const arr = byExec.get(Number(r.execution_id)) ?? [];
    arr.push(r);
    byExec.set(Number(r.execution_id), arr);
  }
  let queued = 0;
  for (const [executionId, rows] of byExec) {
    if (inflight.has(executionId)) continue; // 单飞：已在分类的执行不重复排队
    inflight.add(executionId);
    queued += rows.length;
    await markState(rows.map(r => Number(r.id)), 'pending', null, null);
    // fire-and-forget：后台执行，失败只写 semantic_* 列；进程重启遗留 pending 由再次触发覆盖
    void classifyExecution(executionId, rows)
      .catch(() => { /* classifyExecution 内部已逐批落 failed；此处兜底防未处理拒绝 */ })
      .finally(() => { inflight.delete(executionId); });
  }
  return { queued, state: queued > 0 ? 'started' : 'nothing' };
}

/** 测试辅助：清空单飞集合（仅测试用） */
export function resetSemanticInflight(): void { inflight.clear(); }

/** 供归集/分析读取语义状态分布（纯 DB） */
export async function semanticStateCounts(executionId: number): Promise<Record<string, number>> {
  const rows = await query<{ semantic_state: string; n: number }>(
    'SELECT semantic_state, COUNT(*)::int AS n FROM tl_behavior_event WHERE execution_id = $1 GROUP BY semantic_state',
    [executionId]);
  const out: Record<string, number> = {};
  for (const r of rows) out[r.semantic_state] = Number(r.n);
  return out;
}