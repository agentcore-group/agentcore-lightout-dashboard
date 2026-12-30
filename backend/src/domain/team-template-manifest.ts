import { z } from 'zod';

/**
 * Agent 团队模板 manifest v1（REQ-2026-1598 冻结契约；REQ-2026-1693 抽取至 domain 层为纯模块，
 * 供模板服务与离线包构建脚本共享，零 DB/config 依赖）。形状与既有逐字一致，additive 零改动。
 */

export const TEAM_TEMPLATE_SCHEMA_VERSION = 1;

const tplHarness = z.object({
  type: z.enum(['qwenpaw', 'qodercli', 'codex', 'pi', 'hermes', 'deepseek-harness']).default('qwenpaw'),
  connectorServiceAccountName: z.string().max(128).optional(),   // 绝无 Key 字段
});
const tplHpa = z.object({
  minSandboxCount: z.number().int().min(0).max(100).default(1),
  maxSandboxCount: z.number().int().min(0).max(100).default(10),
  maxConcurrentSessionsPerSandbox: z.number().int().min(1).max(100).default(5),
  sessionTtlSeconds: z.number().int().min(20).max(86400).default(600),
}).default({});
/** 模型定义：团队默认与逐 Agent 覆盖共用同一形状（按名引用 + 完整定义，零密钥、零运行时 ID） */
const tplModel = z.object({
  connectionName: z.string().max(64).optional(),
  name: z.string().min(1).max(64),
  providerType: z.string().min(1).max(32),
  endpoint: z.string().min(1).max(512),
  protocol: z.enum(['openai', 'anthropic']),
  modelName: z.string().min(1).max(128),
});
const tplAgentBase = {
  name: z.string().min(1).max(64),
  harness: tplHarness.optional(),
  spec: z.enum(['INTERACTIVE', 'STANDARD', 'HEAVY']).default('INTERACTIVE'),
  hpa: tplHpa,
  // REQ-2026-1598 设计 delta：仅当成员有效模型 ≠ 顶层 model 时写入（§3.1 规范化）
  model: tplModel.optional(),
};
export const teamTemplateManifest = z.object({
  teamName: z.string().min(1).max(63),
  region: z.string().min(1).max(24).optional(),        // 增补 A（§2.5.3）：预置种子可缺省；路径 B/C 恒带
  workspaceId: z.string().min(1).max(64).optional(),   // 增补 A（§2.5.3）：预置种子可缺省；路径 B/C 恒带
  admin: z.object({ userName: z.string().min(1).max(32), displayName: z.string().max(64).default('') }),
  members: z.array(z.object({ userName: z.string().min(1).max(32), displayName: z.string().max(64).default('') })).max(20).default([]),
  existingUserNames: z.array(z.string().min(1).max(32)).max(20).default([]),
  model: tplModel,
  leader: z.object({ ...tplAgentBase, instruction: z.string().min(1).max(20000) }),
  workers: z.array(z.object({ ...tplAgentBase, instruction: z.string().max(20000).default('') })).max(20).default([]),
  skills: z.array(z.object({
    source: z.enum(['upload', 'existing', 'market']),
    name: z.string().min(1).max(64),
    fileName: z.string().max(256).optional(),
    targetVersion: z.string().regex(/^\d+\.\d+\.\d+$/).optional(),
    zipAsset: z.object({ sha256: z.string().length(64), sizeBytes: z.number().int().positive() }).nullable().default(null),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
  mcps: z.array(z.object({
    source: z.enum(['new', 'existing']),
    name: z.string().min(1).max(64),
    type: z.enum(['DIRECT_PROXY', 'HTTP_TO_MCP']).default('DIRECT_PROXY'),
    address: z.string().max(512).default(''),
    protocol: z.enum(['SSE', 'StreamableHTTP']).optional(),
    description: z.string().max(256).default(''),
    authEnabled: z.boolean().default(false),
    headerName: z.string().max(64).default(''),
    authType: z.enum(['apiKey', 'bearer', 'basic']).optional(),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
  credentials: z.array(z.object({
    name: z.string().min(1).max(99),
    credentialType: z.enum(['apiKey']).default('apiKey'),
    description: z.string().max(256).default(''),
    bindTo: z.array(z.string().min(1)).min(1).max(20),
  })).max(20).default([]),
}).superRefine((v, ctx) => {
  // 与 createTeamBody 同口径的引用完整性（冻结）：
  const names = [v.leader.name, ...v.workers.map(w => w.name)];
  if (new Set(names).size !== names.length) ctx.addIssue({ code: 'custom', message: 'Leader/Worker 名称不得重复' });
  const nameSet = new Set(names);
  for (const arr of [v.skills, v.mcps, v.credentials]) {
    arr.forEach((r, i) => r.bindTo.forEach(b => {
      if (!nameSet.has(b)) ctx.addIssue({ code: 'custom', message: `第 ${i + 1} 项资源绑定了不存在的 Agent「${b}」` });
    }));
  }
  if (v.leader.hpa.minSandboxCount > v.leader.hpa.maxSandboxCount) ctx.addIssue({ code: 'custom', message: '最小实例数不得大于最大实例数' });
  v.workers.forEach(w => { if (w.hpa.minSandboxCount > w.hpa.maxSandboxCount) ctx.addIssue({ code: 'custom', message: `Worker「${w.name}」最小实例数不得大于最大实例数` }); });
});
export type TeamTemplateManifest = z.infer<typeof teamTemplateManifest>;
