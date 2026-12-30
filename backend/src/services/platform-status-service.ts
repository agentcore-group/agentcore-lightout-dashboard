import { CipherEnvelope, openSecret } from '../crypto/secret-box';
import { query } from '../db/pool';
import { AliyunCredentialDto, getAliyunCredential, openAliyunCredential } from './aliyun-credential-service';
import { IntegrationDto, listIntegrations, openStoredSecrets } from './integration-service';
import { listYunxiaoInstances, openYunxiaoCredential, YUNXIAO_DEFAULT, YunxiaoInstanceDto } from './yunxiao-credential-service';

/* ---------- 全局上游平台接入状态聚合（REQ-2026-1692） ----------
 * 唯一契约：docs/design/2026-12-21-req-2026-1692-sidebar-conn-platform-status.md（§2 /api/health 扩展、§3 判定表、§4 掩码注册表）。
 * 判定语义镜像 REQ-2026-1037（source-health-service），粒度为全局实例级（侧栏连接卡消费）。
 * 只读、无副作用：不探活、不写库、零外部网络调用、无定时器；有效性新鲜度由既有
 * connect / ping / 测试并保存 / 清除凭证 / 重新导入团队动作刷新，本服务只读其结果。
 * 凭证红线：解密产物（PAT/AK/SK/accessToken）仅存在于判定函数内存局部，绝不进入返回值、日志、错误消息；
 * 对外仅暴露 { configured, valid, reason } 三态与固定注册表的中文掩码 reason（不透传 last_error 原文）。
 * 单实例/单域凭证问题一律收敛为 valid/reason，绝不上抛 AdapterError；
 * 意外基础设施错误允许上抛，由 /api/health 路由层 catch 降级 platforms=null（不影响 ok/db）。
 */

/** 全局平台接入三态：configured=任一域已配置；valid=true 绿 / false 红 / null 灰（未配置）；reason 恒非空中文掩码 */
export interface PlatformStatus {
  configured: boolean;
  valid: boolean | null;
  reason: string;
}

/** reason 固定注册表（设计 §4）：新增文案须先回设计，实现不得自由发挥。
 *  实例名插值除外（实例名为公开标识，1037 §2.4 同口径）；凭证值/密文/secretHint/last_error 原文一律不得出现。 */
const REASON_UNCONFIGURED = '尚未接入任何上游平台（云效 / AgentCore / AgentTeams 等）'; // R0（TL 定案④）
const REASON_AGENT_MISSING = 'AgentCore 凭证缺失：请先在「系统配置」接入 AgentCore 实例，或配置阿里云共享 AK/SK'; // B2b/B3（1037 逐字）
const REASON_SHARED_UNDECRYPTABLE = '阿里云共享凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 阿里云凭证」重新保存'; // B2a（1037 逐字）
const REASON_SHARED_OK = '阿里云共享 AK/SK 已配置且有效'; // G2（本需求设计新增注册）
const REASON_TEAM_OK = 'Agent 团队登录凭证已配置且有效'; // G5（本需求设计新增注册）
const REASON_TEAM_UNDECRYPTABLE = 'Agent 团队登录凭证无法解密：请重新导入团队'; // B5a（运行时 buildTeamSendContext 逐字）
const REASON_TEAM_TOKEN_EMPTY = 'Agent 团队登录凭证缺失：请重新导入团队'; // B5b（运行时 buildTeamSendContext 逐字）

/** 云效实例展示名（reason 插值用）：默认实例用专称，命名实例带实例名（公开标识，非敏感；1037 同口径） */
function yunxiaoLabel(org: string): string {
  return org === YUNXIAO_DEFAULT ? '云效默认实例' : `云效实例「${org}」`;
}

/** 单域判定结果：configured=域内任一实例已配置；valid=域内任一实例有效；
 *  reason=有效时首个有效实例的绿色掩码 / configured 且无效时首个无效实例的红色掩码 / 未配置时 null */
interface DomainStatus { configured: boolean; valid: boolean; reason: string | null }
const NOT_CONFIGURED: DomainStatus = { configured: false, valid: false, reason: null };

type SharedResult = { ok: true } | { ok: false; reason: string };

/** D1 云效实例（app_setting yunxiao_credentials 全 org，含 default；旧单凭证格式由既有 readStored 归一为 default）。
 *  configured=任一实例有密文；valid=任一 configured 实例可解密（镜像 1037 Y2/Y3/Y4，Y1 竞态兜底）。
 *  遍历顺序 = listYunxiaoInstances 排序（default 优先）：绿 reason 取首个有效实例，红 reason 取首个无效实例。 */
async function yunxiaoDomain(
  instances: YunxiaoInstanceDto[],
  yxOpen: (org: string) => Promise<'ok' | 'undecryptable' | 'gone'>,
): Promise<DomainStatus> {
  const configuredInsts = instances.filter(i => i.configured);
  if (!configuredInsts.length) return NOT_CONFIGURED;
  let firstRed: string | null = null;
  for (const inst of configuredInsts) {
    const opened = await yxOpen(inst.name);
    if (opened === 'ok') {
      // Y3：configured 且可解密 → 绿
      return {
        configured: true, valid: true,
        reason: inst.name === YUNXIAO_DEFAULT ? '云效默认实例凭证已配置' : `云效实例「${inst.name}」凭证已配置`,
      };
    }
    if (!firstRed) {
      firstRed = opened === 'gone'
        // Y1：列表与解密之间凭证被清除（竞态兜底）
        ? `${yunxiaoLabel(inst.name)}不存在或凭证已清除`
        // Y4：密文存在但不可解密（SECRET_MASTER_KEY 变更）→ 不得亮绿
        : `云效实例「${inst.name}」凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请到「系统配置 → 数据源接入 → 云效」重新保存`;
    }
  }
  return { configured: true, valid: false, reason: firstRed! };
}

/** D2 阿里云共享凭证（app_setting aliyun_credentials）：configured=有密文（免解密）；
 *  valid=可解密且 AK/SK 完整（镜像 1037 sharedHealth A2/A3/A4，含「可解密但缺 AK/SK→按缺失收敛」防御兜底）。
 *  共享判定每请求至多一次（memoized，D3 回落复用同一结果）。 */
async function aliyunDomain(
  dto: AliyunCredentialDto,
  sharedHealth: () => Promise<SharedResult>,
): Promise<DomainStatus> {
  if (!dto.configured) return NOT_CONFIGURED;
  const shared = await sharedHealth();
  return shared.ok
    ? { configured: true, valid: true, reason: REASON_SHARED_OK }
    : { configured: true, valid: false, reason: shared.reason };
}

/** D3 AgentCore 实例（integration key='agentcore' 全部行，ORDER BY id）：行存在即 configured（行仅由 connect 成功创建）。
 *  逐行镜像 1037 agentcoreHealth（HD-WS-004）：status=connected 且自有 AK/SK 可解密且完整→绿（自有）；
 *  否则（含 idle/error/自有密文不可解密/缺字段）回落 D2 共享判定，共享 ok→绿；不按 status 单独判红。 */
async function agentcoreDomain(
  integrations: IntegrationDto[],
  sharedHealth: () => Promise<SharedResult>,
): Promise<DomainStatus> {
  const rows = integrations.filter(x => x.key === 'agentcore');
  if (!rows.length) return NOT_CONFIGURED;
  let firstRed: string | null = null;
  for (const it of rows) {
    if (it.status === 'connected') {
      try {
        const secrets = await openStoredSecrets(it.name);
        if (secrets?.accessKeyId && secrets?.accessKeySecret) {
          // A1：实例自有凭证可用
          return { configured: true, valid: true, reason: `AgentCore 实例「${it.name}」自有凭证可用` };
        }
      } catch { /* 实例密文不可解密：静默跳过走共享回落（与运行时一致），不单独亮红 */ }
    }
    const shared = await sharedHealth();
    if (shared.ok) {
      // A2：共享回落可用
      return { configured: true, valid: true, reason: '使用平台共享阿里云 AK/SK' };
    }
    // A3（共享不可解密）/ A4（两者皆无）：取共享判定 reason
    if (!firstRed) firstRed = shared.reason;
  }
  return { configured: true, valid: false, reason: firstRed! };
}

/** D4 其余 integration 行（key≠'agentcore'，含命名实例；如存在 yunxiao/codeup/flow 键行亦按本域口径参与，设计 §3.2 注）：
 *  行存在即 configured；status=connected→valid（N1）、error→invalid（N2）、idle/未知→不 valid（N3/N5 掩码，
 *  全局汇聚时若无人有效则收敛红）。 */
function otherIntegrationsDomain(integrations: IntegrationDto[]): DomainStatus {
  const rows = integrations.filter(x => x.key !== 'agentcore');
  if (!rows.length) return NOT_CONFIGURED;
  let firstRed: string | null = null;
  for (const it of rows) {
    if (it.status === 'connected') {
      // N1
      return { configured: true, valid: true, reason: '实例已连接（最近探活通过）' };
    }
    if (!firstRed) {
      firstRed = it.status === 'error'
        // N2：固定掩码，不透传 last_error 原文
        ? '最近探活失败：请到「系统配置」检查凭证与网络后重试连接'
        : it.status === 'idle'
          // N3：从未配置/从未探活（含历史遗留 idle 行）
          ? '实例未连接（未配置凭证或从未探活）'
          // N5：未知状态
          : '实例状态未知';
    }
  }
  return { configured: true, valid: false, reason: firstRed! };
}

/** D5 AgentTeams（project_agent_team.access_token_cipher 非空行，ORDER BY id；只读该列，不取其他敏感列）：
 *  非空 cipher 行存在即 configured；任一行 token 可解密（openSecret + JSON.parse）且 accessToken 非空→valid；
 *  解密产物 accessToken 为空按无效收敛（镜像运行时 buildTeamSendContext 同口径）。逐行至多解密一次。 */
async function agentTeamsDomain(rows: Array<{ access_token_cipher: CipherEnvelope }>): Promise<DomainStatus> {
  if (!rows.length) return NOT_CONFIGURED;
  let firstRed: string | null = null;
  for (const row of rows) {
    try {
      const auth = JSON.parse(openSecret(row.access_token_cipher)) as { accessToken?: string };
      if (String(auth.accessToken ?? '')) {
        return { configured: true, valid: true, reason: REASON_TEAM_OK };
      }
      if (!firstRed) firstRed = REASON_TEAM_TOKEN_EMPTY;
    } catch {
      if (!firstRed) firstRed = REASON_TEAM_UNDECRYPTABLE;
    }
  }
  return { configured: true, valid: false, reason: firstRed! };
}

/** 全局平台接入状态聚合（/api/health platforms 字段唯一来源）。
 *  共享上下文每请求各装载一次；共享 AK/SK 判定每请求至多一次（D2/D3 复用同一 memoized Promise）；
 *  云效每 org、AgentCore 每实例、AgentTeams 每行解密尝试各至多一次（镜像 1037 §3.5 预算）。
 *  汇聚（设计 §3.3，D1→D5 固定判定顺序）：未配置→灰 R0；任一域有效→绿（首个有效域掩码）；
 *  configured 且无人有效→红（首个「configured 且无效」域掩码）。 */
export async function getPlatformStatus(): Promise<PlatformStatus> {
  // 共享上下文每请求各装载一次（设计 §3.3）；AgentTeams 只读 cipher 列
  const [integrations, yxInstances, aliyunDto, teamRows] = await Promise.all([
    listIntegrations(),
    listYunxiaoInstances(),
    getAliyunCredential(),
    query<{ access_token_cipher: CipherEnvelope }>(
      'SELECT access_token_cipher FROM project_agent_team WHERE access_token_cipher IS NOT NULL ORDER BY id'),
  ]);

  // 共享阿里云 AK/SK 判定（A2/A3/A4）：每请求至多一次，D2/D3 复用
  let sharedPromise: Promise<SharedResult> | null = null;
  const sharedHealth = (): Promise<SharedResult> => {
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

  // D1→D5 固定判定顺序（reason 选取确定性）
  const domains: DomainStatus[] = [
    await yunxiaoDomain(yxInstances, yxOpen),
    await aliyunDomain(aliyunDto, sharedHealth),
    await agentcoreDomain(integrations, sharedHealth),
    otherIntegrationsDomain(integrations),
    await agentTeamsDomain(teamRows),
  ];

  const configured = domains.some(d => d.configured);
  if (!configured) return { configured: false, valid: null, reason: REASON_UNCONFIGURED };
  const firstValid = domains.find(d => d.configured && d.valid);
  if (firstValid) return { configured: true, valid: true, reason: firstValid.reason! };
  const firstInvalid = domains.find(d => d.configured);
  return { configured: true, valid: false, reason: firstInvalid!.reason! };
}
