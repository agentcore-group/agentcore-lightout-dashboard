import { query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { listYunxiaoInstances, openYunxiaoCredential, yunxiaoOrgOf, YUNXIAO_DEFAULT } from './yunxiao-credential-service';
import { getProviders, listIntegrations } from './integration-service';
import { getProject } from './project-service';
import { getProjectTeamContractStatus, requireProjectAgentCtx } from './agent-team-service';

/**
 * 自动探查「启用引导」状态（方案一）：把散落的启用条件收敛成逐项 checklist，
 * 让客户端可见「缺哪环、去哪配」，而非静默不生效。
 * 覆盖：全局云效凭证 / 流水线探查开关(providers.cicd) / 项目 repo·cicd 源绑定 /
 *       AgentCore 凭证可用且已导入团队（HD-WS-004：ws 由团队推导）/ TL 纳管契约 / 轮询引擎与近期探查事件。
 *
 * REQ-2026-1522 源感知改造：云效专属四项（credential/providers/repo-source/cicd-source）
 * 只在项目对应源实际使用云效（codeup[-X] / flow[-X]，与 poller-service mergeIntoSelected 同口径）时才要求；
 * 不要求时标「不适用」（applicable=false、ok=true、action=null），不再把纯 GitLab/Jenkins 项目卡死。
 * credential 要求时按项目绑定实例逐个校验（消除「任意实例已配置」假绿）。
 * enabled=items.every(i=>i.ok) 公式不变；本状态纯展示/引导，不门禁任何实际功能。
 */

export interface DiscoveryItem {
  key: string;
  label: string;
  ok: boolean;
  detail: string;
  /** 缺失时的配置入口：credential/providers/sources/agentcore(去导入团队)/aliyun-credential/contract；ok 时为 null */
  action: 'credential' | 'providers' | 'sources' | 'agentcore' | 'aliyun-credential' | 'contract' | null;
  /** action=contract 时待注入的团队 id（幂等注入接口按团队执行） */
  teamIds?: string[];
  /** REQ-2026-1522（additive，缺省 true）：该项是否适用于本项目。
   *  false = 云效专属校验对本项目不适用：ok=true（不阻塞 enabled）、action=null，前端渲染灰色「不适用」 */
  applicable?: boolean;
  /** REQ-2026-1719（additive）：仅 team-contract 项冷启动占位时出现（ok:false、action:null）——
   *  契约检查已交后台轮询器计算，前端渲染中性「检测中」态；旧客户端忽略该字段时行为 = 现状红态 */
  pending?: boolean;
}

export interface DiscoveryStatus {
  enabled: boolean;
  items: DiscoveryItem[];
  poller: { running: boolean; intervalSec: number; recentDiscover: number };
}

function hostOf(base: string): string {
  try { return new URL(base.startsWith('http') ? base : 'https://' + base).hostname; } catch { return base; }
}

/** codeup 类源判定（与 poller-service isCodeupProvider / mergeIntoSelected 同口径）：codeup 或 codeup-* 多实例变体 */
function isCodeupProvider(provider: string): boolean {
  return provider === 'codeup' || provider.startsWith('codeup-');
}

/** flow 类源判定（与 poller-service isFlowProvider / mergeIntoSelected 同口径）：flow 或 flow-* 多实例变体 */
function isFlowProvider(provider: string): boolean {
  return provider === 'flow' || provider.startsWith('flow-');
}

/** 云效专属项「不适用」统一文案（REQ-2026-1522，TL 定稿口径） */
const NOT_APPLICABLE_DETAIL = '本项目代码库/流水线未使用云效：云效自动探查不适用（GitLab/Jenkins 事件轮询不受影响）';

/** 不适用项构造：ok=true（enabled 公式不变）、applicable=false、action=null（前端灰色渲染，无「去配置」入口） */
function notApplicable(key: string, label: string, detail: string = NOT_APPLICABLE_DETAIL): DiscoveryItem {
  return { key, label, ok: true, applicable: false, action: null, detail };
}

/** 云效实例展示名（detail 插值用，公开标识非敏感）：默认实例用专称，命名实例带实例名 */
function yunxiaoLabel(org: string): string {
  return org === YUNXIAO_DEFAULT ? '云效默认实例' : '云效实例「' + org + '」';
}

/** REQ-2026-1719：本地项计算（items 0-4 + 近期探查事件计数）——纯 DB 查询 + 凭证解密
 *  （共享 STS 上下文为内存缓存 + 单飞），零 AgentCore 远程调用；全量计算与冷启动 miss 路径共用，
 *  判定公式/detail 文案与原 getDiscoveryStatus 逐字一致。 */
async function computeLocalItems(projectId: number): Promise<{ items: DiscoveryItem[]; recentDiscover: number }> {
  const items: DiscoveryItem[] = [];

  // 0) 项目源绑定先行（REQ-2026-1522 源感知）：云效专属四项是否要求，取决于项目 repo/cicd 源是否指向云效
  const proj = await getProject(projectId);
  const repoProv = proj.sources?.repo?.provider || '';
  const cicdProv = proj.sources?.cicd?.provider || '';
  const repoUsesYunxiao = isCodeupProvider(repoProv);
  const cicdUsesYunxiao = isFlowProvider(cicdProv);

  // 1) 云效实例凭证：仅当 repo/cicd 任一源使用云效时要求；要求时按项目绑定实例逐个校验
  //    （repo → yunxiaoOrgOf(repoProv)、cicd → yunxiaoOrgOf(cicdProv)），消除「任意实例已配置」假绿
  if (!repoUsesYunxiao && !cicdUsesYunxiao) {
    items.push(notApplicable('credential', '云效实例凭证已配置',
      '本项目代码库/流水线未使用云效：无需配置云效实例凭证（GitLab/Jenkins 事件轮询不受影响）'));
  } else {
    const requiredOrgs = [...new Set([
      ...(repoUsesYunxiao ? [yunxiaoOrgOf(repoProv)] : []),
      ...(cicdUsesYunxiao ? [yunxiaoOrgOf(cicdProv)] : []),
    ])];
    const yxInsts = await listYunxiaoInstances();
    const okParts: string[] = [];
    const badParts: string[] = [];
    for (const org of requiredOrgs) {
      const inst = yxInsts.find(i => i.name === org);
      if (!inst?.configured) {
        badParts.push(yunxiaoLabel(org) + '未配置：自动探查需云效 PAT 拉取 Codeup/Flow 清单');
        continue;
      }
      try {
        const cred = await openYunxiaoCredential(org === YUNXIAO_DEFAULT ? undefined : org);
        if (cred?.apiBaseUrl && cred.pat) {
          okParts.push((org === YUNXIAO_DEFAULT ? '默认组织' : org) + ' → ' + hostOf(cred.apiBaseUrl));
        } else {
          badParts.push(yunxiaoLabel(org) + '凭证不完整（缺少域名或 PAT）：请重新保存');
        }
      } catch {
        badParts.push(yunxiaoLabel(org) + '凭证无法解密（SECRET_MASTER_KEY 可能已变更）：请重新保存');
      }
    }
    const credOk = badParts.length === 0;
    items.push({
      key: 'credential', label: '云效实例凭证已配置', ok: credOk,
      // 任一绑定实例不满足即 ✗，detail 逐一指向缺失实例名
      detail: credOk ? okParts.join('、') : badParts.join('；'),
      action: credOk ? null : 'credential',
    });
  }

  // 2) 流水线探查开关：仅当项目 cicd 源使用云效时要求（全局 providers.cicd 确实门禁流水线探查，判定保持 flow/flow-* 现状）
  const provs = await getProviders();
  if (!cicdUsesYunxiao) {
    items.push(notApplicable('providers', '流水线探查开关（CICD 数据源=云效 Flow）'));
  } else {
    const cicdFlow = provs.cicd === 'flow' || provs.cicd.startsWith('flow-');
    items.push({
      key: 'providers', label: '流水线探查开关（CICD 数据源=云效 Flow）', ok: cicdFlow,
      detail: cicdFlow ? 'providers.cicd=' + provs.cicd
        : 'providers.cicd=' + provs.cicd + '：非 Flow 时不自动探查流水线（代码库仍同步）',
      action: cicdFlow ? null : 'providers',
    });
  }

  // 3) 项目源绑定：repo-source 仅当 repo 源使用云效时要求、cicd-source 仅当 cicd 源使用云效时要求；
  //    判定为 codeup[-X]/flow[-X] 变体感知（与 mergeIntoSelected 同口径，绑定 codeup-X/flow-X 判 ✓）
  if (!repoUsesYunxiao) {
    items.push(notApplicable('repo-source', '项目代码库源=Codeup'));
  } else {
    items.push({
      key: 'repo-source', label: '项目代码库源=Codeup', ok: true,
      detail: '已绑定 ' + repoProv,
      action: null,
    });
  }
  if (!cicdUsesYunxiao) {
    items.push(notApplicable('cicd-source', '项目流水线源=Flow'));
  } else {
    items.push({
      key: 'cicd-source', label: '项目流水线源=Flow', ok: true,
      detail: '已绑定 ' + cicdProv,
      action: null,
    });
  }

  // 4) AgentCore 凭证可用（实例自有或共享）+ 已导入团队（HD-WS-004：ws 由团队推导，不再比对实例 config）
  const team = await queryOne<{ workspace_id: string; region: string }>(
    'SELECT workspace_id, region FROM project_agent_team WHERE project_id = $1 ORDER BY id LIMIT 1', [projectId]);
  let acOk = false;
  let acDetail: string;
  let acAction: DiscoveryItem['action'];
  if (!team) {
    // 不导入团队就不能用 agent：硬失败并引导导入（不再是「跳过 ok=true」）
    acDetail = '尚未导入 Agent 团队：AgentCore 同步/下发均依赖团队推导工作空间，请先导入团队';
    acAction = 'agentcore';
  } else {
    try {
      await requireProjectAgentCtx(projectId);
      acOk = true;
      acDetail = '凭证可用 · 团队工作空间 ' + team.workspace_id + '（' + team.region + '）';
      acAction = null;
    } catch (e) {
      // 凭证缺失/不可解密：透传可操作文案，引导配置阿里云共享 AK/SK
      acDetail = e instanceof Error ? e.message : String(e);
      acAction = 'aliyun-credential';
    }
  }
  items.push({ key: 'agentcore', label: 'AgentCore 凭证可用且已导入团队', ok: acOk, detail: acDetail, action: acAction });

  // 6) 轮询引擎 + 近 1h 探查事件
  const recent = await queryOne<{ n: string }>(
    "SELECT COUNT(*) AS n FROM event_log WHERE event_type = 'discover' AND occurred_at > NOW() - INTERVAL '1 hour'");

  return { items, recentDiscover: Number(recent?.n ?? 0) };
}

/** 状态组装：enabled = items.every(i=>i.ok) 公式逐字不变（pending 项 ok:false → enabled=false） */
function assembleStatus(items: DiscoveryItem[], recentDiscover: number): DiscoveryStatus {
  return {
    enabled: items.every(i => i.ok),
    items,
    poller: { running: true, intervalSec: 60, recentDiscover },
  };
}

/** 全量计算（含第 5 项 TL 契约远程检查）：仅供 discovery-cache-service 后台计算调用
 *  （60s 轮询 / miss 后台补算 / inject 后同步重算），GET 请求路径不再直接调用（REQ-2026-1719）。 */
export async function getDiscoveryStatus(projectId: number): Promise<DiscoveryStatus> {
  const { items, recentDiscover } = await computeLocalItems(projectId);

  // 5) 团队 TL 提示词已含资源清单纳管契约：任务验收可按 heideng-resources 清单确定性绑定资源
  const contracts = await getProjectTeamContractStatus(projectId).catch(() => null);
  let contractOk = true;
  let contractDetail = '未导入 Agent 团队（跳过）';
  let contractAction: DiscoveryItem['action'] = null;
  let contractTeamIds: string[] | undefined;
  if (contracts?.length) {
    const missing = contracts.filter(c => !c.injected);
    contractOk = missing.length === 0;
    contractTeamIds = missing.map(c => c.teamId);
    contractAction = contractOk ? null : 'contract';
    contractDetail = contractOk
      ? contracts.length + ' 个团队 TL 已包含 heideng-resources 契约，可自动上报新建代码库/流水线清单'
      : '未注入：' + missing.map(c => c.teamName + (c.error ? '（' + c.error + '）' : '')).join('、') + '；注入后任务交付报告会附资源清单';
  }
  items.push({ key: 'team-contract', label: '团队 TL 已注入资源清单纳管契约', ok: contractOk, detail: contractDetail, action: contractAction, teamIds: contractTeamIds });

  return assembleStatus(items, recentDiscover);
}

/** REQ-2026-1719 冷启动 miss 路径：同步只算本地项（零 AgentCore 远程调用），
 *  第 5 项 team-contract 返回 pending 占位（ok:false、action:null），后台 single-flight 补算由缓存层触发。
 *  enabled 公式不变（pending → false，前端渲染中性「检测中」态）。 */
export async function getLocalDiscoveryStatus(projectId: number): Promise<DiscoveryStatus> {
  const { items, recentDiscover } = await computeLocalItems(projectId);
  items.push({
    key: 'team-contract', label: '团队 TL 已注入资源清单纳管契约', ok: false,
    detail: '后台检测中，稍后自动刷新', action: null, pending: true,
  });
  return assembleStatus(items, recentDiscover);
}
