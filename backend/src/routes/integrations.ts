import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { listWorkspaces } from '../adapters/agentcore';
import { discoverIdentity, listOrganizations } from '../adapters/yunxiao';
import { connectIntegration, listIntegrations, pingIntegration, removeIntegration, saveIntegration, testIntegration } from '../services/integration-service';
// REQ-2026-1764（设计 D2/D3）：集成配置写审计——detail 只留实例名与 passwordSet 布尔，凭证值一律不落
import { annotateAudit } from '../services/audit-service';

const KEY_SCHEMA = z.enum(['yunxiao', 'codeup', 'flow', 'jira', 'tapd', 'gitlab', 'jenkins', 'codearts', 'gitea', 'forgejo', 'feishu', 'agentcore']);
const CATEGORY_SCHEMA = z.enum(['req', 'repo', 'cicd', 'platform']);
/** 实例名：小写字母开头，小写字母/数字/连字符（如 gitlab、gitlab-b）；缺省 = 系统类型（默认实例） */
const NAME_SCHEMA = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).optional();
const NAME_PARAM = z.string().regex(/^[a-z][a-z0-9-]{0,31}$/);

const connectBodySchema = z.object({
  name: NAME_SCHEMA,
  category: CATEGORY_SCHEMA,
  displayName: z.string().min(1).max(64),
  config: z.record(z.unknown()),
  secrets: z.record(z.string()),
});

const saveBodySchema = connectBodySchema.extend({
  secrets: z.record(z.string()).optional(),
});

/** 向导联动用的凭证+地域参数（不落库，仅签名调用） */
const aliyunListSchema = z.object({
  config: z.object({ region: z.string().min(1), network: z.string().optional() }).passthrough(),
  secrets: z.object({ accessKeyId: z.string().min(1), accessKeySecret: z.string().min(1) }),
});

export default async function integrationRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/integrations', async () => ({ integrations: await listIntegrations() }));

  /** 云效：真实拉取企业实例列表（向导"地域 → 实例"联动，AK/SK 仅内存使用） */
  app.post('/api/integrations/yunxiao/orgs', async req => {
    const body = aliyunListSchema.parse(req.body);
    const orgs = await listOrganizations(
      body.config.region,
      body.config.network === 'vpc' ? 'vpc' : 'public',
      body.secrets.accessKeyId,
      body.secrets.accessKeySecret);
    return { orgs };
  });

  /** 云效标准版实例：PAT 身份与组织识别（向导填域名+PAT 后自动调用；标准版无组织列表 API，users/current.lastOrganization 即实例组织） */
  app.post('/api/integrations/yunxiao/region-discover', async req => {
    const body = z.object({
      config: z.object({ apiBaseUrl: z.string().min(1) }).passthrough(),
      secrets: z.object({ pat: z.string().min(1) }),
    }).parse(req.body);
    // Region 向导链路：无 orgId 的 conn → users/current 逐字不变（REQ-2026-1696 身份发现统一为 discoverIdentity）
    return await discoverIdentity({ base: body.config.apiBaseUrl.trim().replace(/\/+$/, ''), pat: body.secrets.pat });
  });

  /** AgentCore：真实拉取工作空间列表（向导"地域 → Workspace"联动） */
  app.post('/api/integrations/agentcore/workspaces', async req => {
    const body = aliyunListSchema.parse(req.body);
    const workspaces = await listWorkspaces(
      body.config.region,
      body.secrets.accessKeyId,
      body.secrets.accessKeySecret);
    return { workspaces };
  });

  /** 仅测试（不落库） */
  app.post('/api/integrations/:key/test', async req => {
    const { key } = req.params as { key: string };
    KEY_SCHEMA.parse(key);
    const body = connectBodySchema.parse(req.body);
    return testIntegration(key, body.config, body.secrets);
  });

  /** 测试并接入（探活通过后加密落库；body.name 指定实例名，缺省 = 系统类型默认实例） */
  app.post('/api/integrations/:key/connect', async req => {
    const { key } = req.params as { key: string };
    KEY_SCHEMA.parse(key);
    const body = connectBodySchema.parse(req.body);
    const r = await connectIntegration(key, body.name, body.category, body.displayName, body.config, body.secrets);
    annotateAudit(req, { action: 'integration.update', resourceType: 'integration', resourceId: body.name ?? key, detail: { instance: body.name ?? key, passwordSet: Object.keys(body.secrets ?? {}).length > 0 } });
    return r;
  });

  /** 直接保存（不探活；用于编辑配置） */
  app.put('/api/integrations/:key', async req => {
    const { key } = req.params as { key: string };
    KEY_SCHEMA.parse(key);
    const body = saveBodySchema.parse(req.body);
    await saveIntegration(key, body.name, body.category, body.displayName, body.config, body.secrets);
    // REQ-2026-1764：secrets 缺省 = 保留已存凭证（AGENTS.md 约定）——passwordSet 仅反映本次是否提交新凭证
    annotateAudit(req, { action: 'integration.update', resourceType: 'integration', resourceId: body.name ?? key, detail: { instance: body.name ?? key, passwordSet: Object.keys(body.secrets ?? {}).length > 0 } });
    return { ok: true };
  });

  /** 删除实例（默认实例不可删；被项目绑定时返回 boundProjects，未删除） */
  app.delete('/api/integrations/:name', async req => {
    const { name } = req.params as { name: string };
    NAME_PARAM.parse(name);
    return removeIntegration(name);
  });

  /** 用已存凭证探活（编辑面板「测试连接」；顺带刷新实例状态） */
  app.post('/api/integrations/:name/ping', async req => {
    const { name } = req.params as { name: string };
    NAME_PARAM.parse(name);
    return pingIntegration(name);
  });
}
