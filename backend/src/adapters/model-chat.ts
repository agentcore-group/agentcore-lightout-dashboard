import { AdapterError } from '../domain/ports';
import type { GenerationModelConfig } from '../services/generation-model-service';

/**
 * LLM 直连适配器（HD-TEAMGEN-002）：OpenAI 兼容 chat/completions 与 Anthropic messages 两种协议。
 * 单轮请求-响应、非流式；超时缺省 5 分钟；响应体上限 1MiB；错误信息脱敏（剔除 apiKey 子串）。
 */

export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }

const RESP_LIMIT = 1024 * 1024;

function sanitize(msg: string, apiKey: string): string {
  return (apiKey.length >= 4 ? msg.split(apiKey).join('***') : msg).slice(0, 512);
}

async function readCapped(res: Response): Promise<string> {
  if (!res.body) throw new AdapterError('生成模型返回空响应');
  const chunks: Uint8Array[] = []; let size = 0;
  for await (const chunk of res.body) { size += chunk.length; if (size > RESP_LIMIT) throw new AdapterError('生成模型响应超过 1MiB 上限'); chunks.push(chunk as Uint8Array); }
  return Buffer.concat(chunks).toString('utf8');
}

export async function chatCompletion(cfg: GenerationModelConfig, messages: ChatMessage[], opts?: { timeoutMs?: number; maxTokens?: number }): Promise<string> {
  const base = cfg.endpoint.replace(/\/$/, '');
  const maxTokens = opts?.maxTokens ?? 4096;
  let url: string, headers: Record<string, string>, body: unknown;
  if (cfg.protocol === 'anthropic') {
    url = base + '/v1/messages';
    headers = { 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json' };
    body = {
      model: cfg.modelName, max_tokens: maxTokens,
      system: messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n') || undefined,
      messages: messages.filter(m => m.role !== 'system').map(m => ({ role: m.role, content: m.content })),
    };
  } else {
    url = base + '/chat/completions';
    headers = { Authorization: 'Bearer ' + cfg.apiKey, 'Content-Type': 'application/json' };
    body = { model: cfg.modelName, messages, max_tokens: maxTokens, temperature: 0.4 };
  }
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(opts?.timeoutMs ?? 300000), redirect: 'error' });
  } catch (e) {
    const msg = e instanceof Error && e.name === 'TimeoutError' ? '生成模型调用超时（5 分钟）未完成' : '生成模型网络请求失败：' + (e instanceof Error ? e.message : String(e));
    throw new AdapterError(sanitize(msg, cfg.apiKey));
  }
  const text = await readCapped(res);
  if (!res.ok) throw new AdapterError(sanitize('生成模型返回 ' + res.status + '：' + text, cfg.apiKey));
  let data: { choices?: Array<{ message?: { content?: string } }>; content?: Array<{ type?: string; text?: string }> };
  try { data = JSON.parse(text); } catch { throw new AdapterError('生成模型响应不是合法 JSON'); }
  const out = cfg.protocol === 'anthropic'
    ? (data.content || []).filter(c => c.type === 'text').map(c => c.text || '').join('')
    : data.choices?.[0]?.message?.content || '';
  if (!out.trim()) throw new AdapterError('生成模型返回空内容');
  return out;
}
