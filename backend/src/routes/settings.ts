import { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { getProviders, setProviders } from '../services/integration-service';
import {
  clearAliyunCredential,
  getAliyunCredential,
  mergeAliyunCredentialInput,
  saveAliyunCredential,
} from '../services/aliyun-credential-service';
import { testAliyunCredential } from '../adapters/aliyun-common';
import { AdapterError } from '../domain/ports';
import {
  cleanupAfterYunxiaoChange,
  clearYunxiaoCredential,
  listYunxiaoInstances,
  previewYunxiaoCredentialChange,
  saveYunxiaoCredential,
  YUNXIAO_DEFAULT,
  YUNXIAO_RESERVED_NAMES,
} from '../services/yunxiao-credential-service';
import { testYunxiaoCredential, withYunxiaoDefaults } from '../adapters/yunxiao';
import { getDrafterSetting, setDrafterAgentId } from '../services/requirement-draft-service';
import { getGenerationModel, saveGenerationModel, clearGenerationModel, openGenerationModel } from '../services/generation-model-service';
import { chatCompletion } from '../adapters/model-chat';
import { requestUser } from '../auth-context';
import { getInstanceWebhookConfig, readReqWebhookConfig, saveInstanceWebhookConfig, getWebhookPublicBaseUrl, setWebhookPublicBaseUrl } from '../services/webhook-service';

const providersSchema = z.object({
  req: z.enum(['yunxiao', 'jira', 'feishu', 'tapd']),
  repo: z.enum(['codeup', 'gitlab', 'codearts', 'gitea', 'forgejo']),
  cicd: z.enum(['flow', 'jenkins', 'codearts']),
});

/** 阿里云共享凭证载荷（REQ-2026-1535，设计 §4.4）：zod 仅形状层（→400）；
 *  语义校验（成对/LTAI/RoleArn 正则/会话名/有效期范围）统一在 validateAliyunCredentials（AdapterError→422）。
 *  credentialType 缺省 'ak'：旧载荷（无该字段）完全兼容（设计 §9 C12）。 */
const aliyunCredentialSchema = z.object({
  credentialType: z.enum(['ak', 'ramRole']).default('ak'),
  accessKeyId: z.string().max(128).optional(),
  accessKeySecret: z.string().max(128).optional(),
  roleArn: z.string().trim().max(256).optional(),
  sessionName: z.string().trim().max(64).optional(),
  durationSeconds: z.number().int().optional(),
});

const yunxiaoCredentialSchema = z.object({
  /** 实例名（缺省 = 默认实例 'default'）；多组织时每个组织一个命名实例 */
  name: z.string().trim().max(32).regex(/^[a-z][a-z0-9-]{0,31}$/, '实例名仅限小写字母/数字/连字符，字母开头').optional(),
  /** 版本类型（REQ-2026-1696）：缺省按 region 解读（存量兼容）；按 mode 的必填规则收敛在 adapter 校验（422 中文） */
  mode: z.enum(['region', 'central']).optional(),
  /** region 必填（adapter 校验 https）；central 忽略传入值，恒为中心版统一接入点 */
  apiBaseUrl: z.string().min(1).optional(),
  username: z.string().min(1),
  pat: z.string().min(1),
  /** 中心版组织标识（手填，组织管理后台 → 基本信息）；central 必填（adapter 校验），region 忽略 */
  orgId: z.string().trim().max(64).optional(),
  /** 换账号/组织时是否清理失效引用（重置快照+清空旧挑选清单） */
  cleanup: z.boolean().optional(),
});

export default async function settingsRoutes(app: FastifyInstance): Promise<void> {
  app.get('/api/providers', async () => ({ providers: await getProviders() }));

  app.put('/api/providers', async req => {
    const body = providersSchema.parse(req.body);
    await setProviders(body);
    return { ok: true, providers: body };
  });

  /* ---------- AI 帮写起草 agent 配置（HD-DRAFT-009）：app_setting 键 drafter_agent_id，零 DDL ---------- */

  /** 读配置：未 PUT 过时 source=default（缺省 hd-ra id 读时回落，不播种）；agentId 为公开标识符，非密钥 */
  app.get('/api/settings/drafter-agent', async () => ({ ok: true, ...(await getDrafterSetting()) }));

  /** 写配置：仅格式校验（trim 非空 ≤64），不做存在性探活——配错 id 在起草预检 locateEndpoint 处 422 明确报错；
   *  UPSERT 显式 updated_at；改配置即时生效（每次起草预检实时读取，无需重启） */
  app.put('/api/settings/drafter-agent', async req => {
    const body = z.object({ agentId: z.string().trim().min(1, 'agentId 不能为空').max(64) }).parse(req.body ?? {});
    await setDrafterAgentId(body.agentId);
    return { ok: true, agentId: body.agentId, source: 'custom' };
  });

  /* ---------- 阿里云平台级共享凭证（后续阿里云 OpenAPI 统一复用） ---------- */

  /** 读取凭证状态：仅掩码 + 更新时间 + 公开标识（credentialType/roleArn），不返回明文/密文 */
  app.get('/api/aliyun-credential', async () => ({ credential: await getAliyunCredential() }));

  /** 保存（加密落库，不探活；格式校验失败抛 422）。双空 AK/SK = 保留已存（合并规则，设计 §4.3） */
  app.put('/api/aliyun-credential', async req => {
    const body = aliyunCredentialSchema.parse(req.body);
    const merged = await mergeAliyunCredentialInput(body);
    await saveAliyunCredential(merged);
    return { ok: true, credential: await getAliyunCredential() };
  });

  /** 清除已保存凭证 */
  app.delete('/api/aliyun-credential', async () => {
    await clearAliyunCredential();
    return { ok: true };
  });

  /** 探活（不落库）：ak → ECS DescribeRegions（现状语义）；ramRole → 先 AssumeRole 再 DescribeRegions，
   *  失败 AdapterError 上抛 422 可操作文案（设计 §4.2）。双空 AK/SK = 用已存凭证探活 */
  app.post('/api/aliyun-credential/test', async req => {
    const body = aliyunCredentialSchema.parse(req.body);
    const bothEmpty = !(body.accessKeyId ?? '').trim() && !(body.accessKeySecret ?? '');
    if (bothEmpty && !(await getAliyunCredential()).configured) {
      throw new AdapterError('尚无已保存的阿里云凭证：请先填写凭证再测试');
    }
    const merged = await mergeAliyunCredentialInput(body);
    return testAliyunCredential(merged);
  });

  /* ---------- 生成模型（HD-TEAMGEN-002：对话式创建助手直连 LLM 的平台级凭证，仅 admin） ---------- */

  const generationModelSchema = z.object({
    endpoint: z.string().trim().min(1).max(512),
    protocol: z.enum(['openai', 'anthropic']),
    apiKey: z.string().max(512).optional(),
    modelName: z.string().trim().min(1).max(128),
  });
  const requireAdmin = (req: Parameters<typeof requestUser>[0]): void => {
    if (requestUser(req).role !== 'admin') throw new AdapterError('生成模型配置仅管理员可操作');
  };

  app.get('/api/generation-model-credential', async () => ({ ok: true, credential: await getGenerationModel() }));

  app.put('/api/generation-model-credential', async req => {
    requireAdmin(req);
    await saveGenerationModel(generationModelSchema.parse(req.body));
    return { ok: true, credential: await getGenerationModel() };
  });

  app.delete('/api/generation-model-credential', async req => {
    requireAdmin(req);
    await clearGenerationModel();
    return { ok: true };
  });

  // 探活：用请求体凭证发一条最小 chat（不落库）；超时 30s
  app.post('/api/generation-model-credential/test', async req => {
    requireAdmin(req);
    const body = generationModelSchema.parse(req.body);
    const stored = await openGenerationModel();
    const apiKey = body.apiKey?.trim() || stored?.apiKey;
    if (!apiKey) throw new AdapterError('请填写 API Key');
    const text = await chatCompletion(
      { endpoint: body.endpoint, protocol: body.protocol, apiKey, modelName: body.modelName },
      [{ role: 'user', content: '请只回复两个字：正常' }],
      { timeoutMs: 30000, maxTokens: 1024 });
    return { ok: true, detail: '模型响应：' + text.slice(0, 64) };
  });

  /* ---------- 云效平台级共享凭证（多实例：一个组织 = 一个命名实例，{域名 + 用户名 + PAT}） ---------- */

  /** 读取全部云效实例状态：仅实例名 + 域名 + 用户名掩码 + 更新时间，不返回明文/密文 */
  app.get('/api/yunxiao-credential', async () => ({ instances: await listYunxiaoInstances() }));

  /** 换账号/组织变更预览：探活新凭证比对某实例旧身份/组织，返回影响面（供前端告警+处置选项） */
  app.post('/api/yunxiao-credential/preview-change', async req => {
    const body = yunxiaoCredentialSchema.parse(req.body);
    assertYunxiaoInstanceName(body.name);
    // 归一补全（REQ-2026-1696）：mode 缺省 region；central 接入点强制常量
    const cred = withYunxiaoDefaults({ ...body, apiBaseUrl: body.apiBaseUrl ?? '' });
    return { ok: true, ...(await previewYunxiaoCredentialChange(body.name || YUNXIAO_DEFAULT, cred)) };
  });

  /** 保存（加密落库，不探活；格式校验失败抛 422）；cleanup=true 时清理换账号后的失效引用 */
  app.put('/api/yunxiao-credential', async req => {
    const body = yunxiaoCredentialSchema.parse(req.body);
    assertYunxiaoInstanceName(body.name);
    const cred = withYunxiaoDefaults({ ...body, apiBaseUrl: body.apiBaseUrl ?? '' });
    await saveYunxiaoCredential(body.name || YUNXIAO_DEFAULT, cred);
    const cleaned = body.cleanup ? await cleanupAfterYunxiaoChange(body.name || YUNXIAO_DEFAULT) : undefined;
    return { ok: true, instances: await listYunxiaoInstances(), ...(cleaned ? { cleaned } : {}) };
  });

  /** 清除某实例（?name= 缺省 = 默认实例） */
  app.delete('/api/yunxiao-credential', async req => {
    const name = (req.query as { name?: string }).name?.trim() || YUNXIAO_DEFAULT;
    await clearYunxiaoCredential(name);
    return { ok: true, instances: await listYunxiaoInstances() };
  });

  /** 探活：真实调用身份接口校验 PAT 身份（region=users/current，central=platform/user；不落库） */
  app.post('/api/yunxiao-credential/test', async req => {
    const body = yunxiaoCredentialSchema.parse(req.body);
    return testYunxiaoCredential(withYunxiaoDefaults({ ...body, apiBaseUrl: body.apiBaseUrl ?? '' }));
  });

  /* ---------- 需求 Webhook 配置（云效/Jira 创建需求回调：secret + 自动派发开关） ---------- */

  /** 全量读取：各实例 secret 是否已设置 + 自动派发开关与模式（不返回明文 secret）+ 全局公网回调基地址 */
  app.get('/api/webhook-config', async () => {
    const cfg = await readReqWebhookConfig();
    return { ok: true, autoEnqueue: cfg.autoEnqueue, autoEnqueueMode: cfg.autoEnqueueMode, publicBaseUrl: await getWebhookPublicBaseUrl() };
  });

  /** 单实例读取：secret 是否已设置 + 自动派发开关与模式 */
  app.get('/api/webhook-config/:instance', async req => {
    const { instance } = req.params as { instance: string };
    return { ok: true, ...(await getInstanceWebhookConfig(instance)) };
  });

  /** 保存单实例配置：secret 留空 = 保留原值；autoEnqueue / autoEnqueueMode 缺省 = 保留原设置
   *  （autoEnqueueMode：off 关闭 | team 派发到默认团队 | rules 按产线分流规则入队；与 autoEnqueue 同传时优先） */
  app.put('/api/webhook-config/:instance', async req => {
    const { instance } = req.params as { instance: string };
    const body = z.object({
      secret: z.string().max(128).optional(),
      autoEnqueue: z.boolean().optional(),
      autoEnqueueMode: z.enum(['off', 'team', 'rules']).optional(),
    }).parse(req.body ?? {});
    await saveInstanceWebhookConfig(instance, body);
    return { ok: true, ...(await getInstanceWebhookConfig(instance)) };
  });

  /** 保存全局公网回调基地址（云效/Jira/TAPD 从公网回调到本实例时使用） */
  app.put('/api/webhook-public-base-url', async req => {
    const body = z.object({ baseUrl: z.string().trim().max(256) }).parse(req.body);
    await setWebhookPublicBaseUrl(body.baseUrl);
    return { ok: true, publicBaseUrl: body.baseUrl };
  });
}

/** 云效实例名保留字校验（默认实例 'default' 允许；同系统类型冲突则拒） */
function assertYunxiaoInstanceName(name?: string): void {
  if (!name || name === YUNXIAO_DEFAULT) return;
  if (YUNXIAO_RESERVED_NAMES.includes(name)) {
    throw new z.ZodError([{
      code: 'custom', path: ['name'],
      message: `「${name}」是保留实例名，请换用其它名称`,
    }]);
  }
}
