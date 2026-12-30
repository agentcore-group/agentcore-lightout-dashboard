import { z } from 'zod';

/**
 * 对话式创建助手（HD-TEAMGEN-002）纯逻辑域模块：
 * 配置补丁 schema / LLM 输出解析 / 合并 / 脱敏 / 缺项清单。零 IO，供 service 与单测复用。
 * 命名规则与 createTeamBody 单一事实源：provision-service 从这里 import。
 */

export const TEAM_NAME_RULE = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;   // 参考 AgentCore checkTeamName
export const USER_NAME_RULE = /^[a-z0-9][a-z0-9._-]{0,31}$/;        // AgentCore 用户名

/** 助手可选地域（与前端 AGENTCORE_REGIONS 对齐） */
export const ASSIST_REGIONS = [
  { id: 'cn-hangzhou', label: '华东1（杭州）' },
  { id: 'cn-shanghai', label: '华东2（上海）' },
  { id: 'cn-beijing', label: '华北2（北京）' },
];

/** 会话配置草稿（createTeamBody 的渐进填充形态；密码/apiKey 仅内存） */
export interface AssistConfig {
  region?: string;
  workspaceId?: string;
  teamName?: string;
  admin: { userName?: string; password?: string; displayName?: string; email?: string };
  model: { connectionId?: string; name?: string; providerType?: string; endpoint?: string; protocol?: 'openai' | 'anthropic'; apiKey?: string; modelName?: string };
  leader?: { name: string; instruction: string };
  workers?: Array<{ name: string; instruction?: string }>;
}

export function emptyConfig(): AssistConfig { return { admin: {}, model: {} }; }

/** LLM 每轮允许提交的配置补丁：全部可选，约束与 createTeamBody 一致 */
export const configPatchSchema = z.object({
  region: z.string().min(1).max(24).optional(),
  workspaceId: z.string().min(1).max(64).optional(),
  teamName: z.string().min(1).max(63).regex(TEAM_NAME_RULE, '团队名仅支持小写字母、数字和连字符，字母或数字开头结尾').optional(),
  admin: z.object({
    userName: z.string().min(1).max(32).regex(USER_NAME_RULE, '管理员用户名仅支持小写字母/数字/-/_/.，字母数字开头').optional(),
    password: z.string().min(8).max(128).optional(),
    displayName: z.string().max(64).optional(),
    email: z.string().max(128).optional(),
  }).optional(),
  model: z.object({
    connectionId: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(64).optional(),
    providerType: z.string().min(1).max(32).optional(),
    endpoint: z.string().min(1).max(512).optional(),
    protocol: z.enum(['openai', 'anthropic']).optional(),
    apiKey: z.string().min(1).max(512).optional(),
    modelName: z.string().min(1).max(128).optional(),
  }).optional(),
  leader: z.object({ name: z.string().min(1).max(64), instruction: z.string().min(1).max(20000) }).optional(),
  workers: z.array(z.object({ name: z.string().min(1).max(64), instruction: z.string().max(20000).optional() })).max(20).optional(),
});
export type ConfigPatch = z.infer<typeof configPatchSchema>;

/** LLM 单轮输出契约：围栏 JSON */
export const llmOutputSchema = z.object({
  reply: z.string().min(1).max(8000),
  configPatch: configPatchSchema.optional(),
  options: z.array(z.object({ label: z.string().min(1).max(60), value: z.string().min(1).max(200) })).max(6).optional(),
  phase: z.enum(['intake', 'propose', 'confirm']),
});
export type LlmOutput = z.infer<typeof llmOutputSchema>;

/** 围栏 JSON 提取（对齐草稿服务 parseDraft 风格）：```json 围栏优先，回落首个 { 到末个 } */
export function extractJson(text: string): unknown {
  const fences = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map(m => m[1].trim()).filter(s => s.startsWith('{'));
  const raw = fences[0] || text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
  if (!raw || !raw.startsWith('{')) throw new Error('回复中没有 JSON 对象');
  return JSON.parse(raw);
}

/** 补丁合并：admin/model 深合并（undefined 不覆盖），leader/workers 整体替换 */
export function mergeConfig(base: AssistConfig, patch: ConfigPatch): AssistConfig {
  const next: AssistConfig = { ...base, admin: { ...base.admin }, model: { ...base.model } };
  if (patch.region !== undefined) next.region = patch.region;
  if (patch.workspaceId !== undefined) next.workspaceId = patch.workspaceId;
  if (patch.teamName !== undefined) next.teamName = patch.teamName;
  if (patch.admin) for (const [k, v] of Object.entries(patch.admin)) if (v !== undefined) (next.admin as Record<string, unknown>)[k] = v;
  if (patch.model) {
    // 复用连接与新建字段互斥：切到复用时清空新建字段，反之亦然
    if (patch.model.connectionId !== undefined) next.model = { connectionId: patch.model.connectionId, modelName: patch.model.modelName ?? next.model.modelName };
    else {
      if (Object.values(patch.model).some(v => v !== undefined)) next.model.connectionId = undefined;
      for (const [k, v] of Object.entries(patch.model)) if (v !== undefined) (next.model as Record<string, unknown>)[k] = v;
    }
  }
  if (patch.leader !== undefined) next.leader = patch.leader;
  if (patch.workers !== undefined) next.workers = patch.workers;
  return next;
}

/** 回显脱敏：密码/apiKey 不出 DTO，只回「已设置」标记 */
export function redactConfig(cfg: AssistConfig): Record<string, unknown> {
  const { password, ...admin } = cfg.admin;
  const { apiKey, ...model } = cfg.model;
  return { ...cfg, admin, model, passwordSet: !!password, apiKeySet: !!apiKey };
}

/** 缺项清单（中文标签，供配置卡「待补充」与 finalize 400 明细） */
export function missingFields(cfg: AssistConfig): string[] {
  const miss: string[] = [];
  if (!cfg.region) miss.push('地域');
  if (!cfg.workspaceId) miss.push('工作空间');
  if (!cfg.teamName) miss.push('团队名');
  if (!cfg.admin.userName) miss.push('管理员用户名');
  if (!cfg.model.connectionId) {
    if (!cfg.model.name) miss.push('模型连接名');
    if (!cfg.model.providerType) miss.push('模型供应商');
    if (!cfg.model.endpoint) miss.push('模型端点');
    if (!cfg.model.protocol) miss.push('模型协议');
    if (!cfg.model.apiKey) miss.push('模型 API Key');
  }
  if (!cfg.model.modelName) miss.push('模型名');
  if (!cfg.leader?.name || !cfg.leader?.instruction) miss.push('Leader 名称与指令');
  return miss;
}
