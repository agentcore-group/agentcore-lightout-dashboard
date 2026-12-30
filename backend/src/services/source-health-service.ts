import { getAliyunCredential, openAliyunCredential } from './aliyun-credential-service';
import { IntegrationDto, listIntegrations, openStoredSecrets } from './integration-service';
import { listVisibleProjects, ProjectSource, SourceKind } from './project-service';
import { listYunxiaoInstances, openYunxiaoCredential, yunxiaoOrgOf, YUNXIAO_DEFAULT, YunxiaoInstanceDto } from './yunxiao-credential-service';

/* ---------- 项目数据源有效性聚合（REQ-2026-1037） ----------
 * 唯一契约：docs/design/2026-12-11-req-2026-1037-source-health.md（§2 决策表 / §3 接口）。
 * 只读、无副作用：不探活、不写库、零外部网络调用；有效性新鲜度由既有
 * connect / ping / 测试并保存 / 清除凭证动作刷新，本服务只读其结果。
 * 凭证红线：解密产物（PAT/AK/SK）仅存在于判定函数内存局部，绝不进入返回值、日志、错误消息；
 * 对外仅暴露 valid 三态布尔与固定注册表的中文掩码 reason（不透传 last_error 原文）。
 */

/** 单绑定健康：true=绿（真实且有效）/ false=红（无效）/ null=灰（未配置或未知） */
export interface SourceHealth {
  provider: string;
  valid: boolean | null;
  reason: string;
}

/** 每项目一条；sources 仅含已绑定 kind（未绑定的 kind 不出现） */
export interface ProjectSourceHealth {
  projectId: number;
  sources: Partial<Record<SourceKind, SourceHealth>>;
}

/** reason 固定注册表（设计 §2）：新增文案须先回 TL 改设计，实现不得自由发挥 */
const REASON_AGENT_MISSING = 'AgentCore 凭证缺失：请先在「系统配置」接入 AgentCore 实例，或配置阿里云共享 AK/SK';
const REASON_SHARED_UNDECRYPTABLE = '阿里云共享凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 阿里云凭证」重新保存';

/** 云效系 provider 前缀（与 yunxiaoOrgOf / 前端 YUNXIAO_SYSTEM_KEYS 同口径）：精确匹配或 '-' 前缀 */
const YUNXIAO_PROVIDER_KEYS = ['yunxiao', 'codeup', 'flow'];

function isYunxiaoProvider(provider: string): boolean {
  return YUNXIAO_PROVIDER_KEYS.some(k => provider === k || provider.startsWith(k + '-'));
}

/** 云效实例展示名（reason 插值用）：默认实例用专称，命名实例带实例名（公开标识，非敏感） */
function yunxiaoLabel(org: string): string {
  return org === YUNXIAO_DEFAULT ? '云效默认实例' : `云效实例「${org}」`;
}

/* §2.1 云效系：按云效实例 configured 判定（旧单凭证格式由既有 readStored 归一为 default）。
 * 实例名归一直接复用 yunxiaoOrgOf，不复制归一逻辑。 */
async function yunxiaoHealth(
  provider: string,
  instances: YunxiaoInstanceDto[],
  yxOpen: (org: string) => Promise<'ok' | 'undecryptable' | 'gone'>,
): Promise<SourceHealth> {
  const org = yunxiaoOrgOf(provider);
  const inst = instances.find(i => i.name === org);
  if (!inst) {
    // Y1：实例不存在（清除凭证即整条移除）→ 红
    return { provider, valid: false, reason: `${yunxiaoLabel(org)}不存在或凭证已清除` };
  }
  if (!inst.configured) {
    // Y2：实例存在但未存密文 → 未配置（灰）
    return { provider, valid: null, reason: `云效实例「${org}」未配置凭证` };
  }
  const opened = await yxOpen(org);
  if (opened === 'ok') {
    // Y3：configured 且可解密 → 绿
    return { provider, valid: true, reason: org === YUNXIAO_DEFAULT ? '云效默认实例凭证已配置' : `云效实例「${org}」凭证已配置` };
  }
  if (opened === 'gone') {
    // 列表与解密之间凭证被清除（竞态兜底）：按 Y1 口径收敛
    return { provider, valid: false, reason: `${yunxiaoLabel(org)}不存在或凭证已清除` };
  }
  // Y4：密文存在但不可解密（SECRET_MASTER_KEY 变更）→ 不得亮绿；与数据面 422 提示口径一致
  return { provider, valid: false, reason: `云效实例「${org}」凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 数据源接入 → 云效」重新保存` };
}

/* §2.2 非云效系：integration.status 为唯一权威判据（由既有 connect/ping 路径刷新，不附加解密检查） */
function integrationHealth(provider: string, integrations: IntegrationDto[]): SourceHealth {
  const it = integrations.find(x => x.name === provider);
  if (!it) {
    // N4：绑定实例行不存在（被删除或从未接入）→ 红
    return { provider, valid: false, reason: `绑定实例「${provider}」不存在（可能已被删除）` };
  }
  switch (it.status) {
    case 'connected':
      // N1
      return { provider, valid: true, reason: '实例已连接（最近探活通过）' };
    case 'error':
      // N2：固定掩码文案，不透传 last_error 原文（避免内部细节铺到列表 hover）
      return { provider, valid: false, reason: '最近探活失败：请到「系统配置」检查凭证与网络后重试连接' };
    case 'idle':
      // N3：从未配置/从未探活 → 灰（与 error 严格区分）
      return { provider, valid: null, reason: '实例未连接（未配置凭证或从未探活）' };
    default:
      // N5：未知状态 → 灰
      return { provider, valid: null, reason: '实例状态未知' };
  }
}

/* §2.3 agentcore（HD-WS-004）：镜像 requireAgentcoreCreds 运行时语义——
 * 实例 connected 且自有 AK/SK 可解密 → 绿（自有）；否则回落平台共享阿里云 AK/SK。
 * 不按 status 单独判红（idle/error/实例行缺失都走回落判定，实例接入非使用前提）；
 * 已导入团队是同步/下发的功能前提，不纳入本健康判定（设计边界声明）。 */
async function agentcoreHealth(
  provider: string,
  integrations: IntegrationDto[],
  sharedHealth: () => Promise<{ ok: true } | { ok: false; reason: string }>,
): Promise<SourceHealth> {
  const it = integrations.find(x => x.key === 'agentcore' && x.name === provider);
  if (it && it.status === 'connected') {
    try {
      const secrets = await openStoredSecrets(provider);
      if (secrets?.accessKeyId && secrets?.accessKeySecret) {
        // A1：实例自有凭证可用
        return { provider, valid: true, reason: `AgentCore 实例「${provider}」自有凭证可用` };
      }
    } catch { /* 实例密文不可解密：静默跳过走共享回落（与运行时一致），不单独亮红 */ }
  }
  const shared = await sharedHealth();
  if (shared.ok) {
    // A2：共享回落可用
    return { provider, valid: true, reason: '使用平台共享阿里云 AK/SK' };
  }
  // A3（共享不可解密）/ A4（两者皆无）
  return { provider, valid: false, reason: shared.reason };
}

/** 数据源有效性聚合：可见范围与 GET /api/projects 一致（复用 listVisibleProjects）。
 *  每请求一次性装载共享上下文；同 provider（同规则类）跨项目缓存复用；
 *  共享 AK/SK 判定每请求至多一次；云效实例解密校验每 org 每请求至多一次。
 *  单实例凭证问题一律收敛为 valid/reason，绝不上抛 AdapterError（无 422 业务路径）。 */
export async function listSourceHealth(user: { id: number; role: string }): Promise<ProjectSourceHealth[]> {
  const projects = await listVisibleProjects(user);
  if (!projects.length) return [];

  // 共享上下文每请求各装载一次（设计 §3.5）
  const [integrations, yxInstances, aliyunDto] = await Promise.all([
    listIntegrations(),
    listYunxiaoInstances(),
    getAliyunCredential(),
  ]);

  // 共享阿里云 AK/SK 判定（A2/A3/A4）：每请求至多一次
  let sharedPromise: Promise<{ ok: true } | { ok: false; reason: string }> | null = null;
  const sharedHealth = (): Promise<{ ok: true } | { ok: false; reason: string }> => {
    if (!sharedPromise) {
      sharedPromise = (async () => {
        if (!aliyunDto.configured) return { ok: false as const, reason: REASON_AGENT_MISSING };
        try {
          const cred = await openAliyunCredential();
          if (cred?.accessKeyId && cred?.accessKeySecret) return { ok: true as const };
          // configured 但解出缺 AK/SK（防御兜底）：按缺失收敛
          return { ok: false as const, reason: REASON_AGENT_MISSING };
        } catch {
          // 共享密文不可解密（SECRET_MASTER_KEY 变更）：A3 红，不上抛
          return { ok: false as const, reason: REASON_SHARED_UNDECRYPTABLE };
        }
      })();
    }
    return sharedPromise;
  };

  // 云效实例解密校验（Y3/Y4）：每 org 每请求至多一次
  const yxOpenCache = new Map<string, Promise<'ok' | 'undecryptable' | 'gone'>>();
  const yxOpen = (org: string): Promise<'ok' | 'undecryptable' | 'gone'> => {
    let p = yxOpenCache.get(org);
    if (!p) {
      p = (async () => {
        try {
          const cred = await openYunxiaoCredential(org);
          return cred ? ('ok' as const) : ('gone' as const);
        } catch {
          return 'undecryptable' as const;
        }
      })();
      yxOpenCache.set(org, p);
    }
    return p;
  };

  // 归类顺序（设计 §3.3）：kind='agent' → agentcore 回落；云效前缀 → 云效实例；其余 → integration.status
  const cache = new Map<string, Promise<SourceHealth>>();
  const healthOf = (kind: SourceKind, provider: string): Promise<SourceHealth> => {
    const key = (kind === 'agent' ? 'agent:' : 'sys:') + provider;
    let p = cache.get(key);
    if (!p) {
      p = kind === 'agent'
        ? agentcoreHealth(provider, integrations, sharedHealth)
        : isYunxiaoProvider(provider)
          ? yunxiaoHealth(provider, yxInstances, yxOpen)
          : Promise.resolve(integrationHealth(provider, integrations));
      cache.set(key, p);
    }
    return p;
  };

  return Promise.all(projects.map(async p => {
    const entries = await Promise.all(
      (Object.entries(p.sources) as Array<[SourceKind, ProjectSource]>).map(
        async ([kind, s]) => [kind, await healthOf(kind, s.provider)] as const),
    );
    return { projectId: p.id, sources: Object.fromEntries(entries) };
  }));
}
