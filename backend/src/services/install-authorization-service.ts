import { AdapterError } from '../domain/ports';
import { resolveAliyunCredContext, AliyunCredContext } from './aliyun-cred-context';
import { describeRegions } from '../adapters/aliyun-common';
import { listRdsInstances, listAcrInstances, listAckClusters, listCloudPhones } from '../adapters/aliyun-resource';
import { listOrganizations } from '../adapters/yunxiao';
import { listWorkspaces } from '../adapters/agentcore';
import { slsListProjects } from '../adapters/sls';
import {
  AGENTCORE_FULL_POLICY_NAME,
  AGENTCORE_READONLY_POLICY_NAME,
  INSTALL_DEFAULT_SCOPE,
  INSTALL_POLICY_ATTACHMENTS,
  INSTALL_POLICY_DOCUMENT,
  INSTALL_POLICY_NAME,
  PolicyAttachment,
  PolicyDocument,
} from './install-policy';

/**
 * 安装授权 · 权限体检服务（REQ-2026-1547，设计 §5/§6）：
 * 用平台共享阿里云凭证逐能力真实调用只读探针，判定 granted / missing / error / unconfigured。
 * - 复用既有只读 adapter（describeRegions / list* / slsListProjects / listWorkspaces / listOrganizations），零新签名实现；
 * - 缺失判定走封闭错误码清单 + 文案关键词兜底，杜绝把网络/地域/接口变更误判为「缺权限」；
 * - 纯读、即时计算、不落库；凭证三元组仅内存流转，绝不进 DTO/日志。
 */

/** 能力状态 */
export interface CapabilityStatus {
  key: string;
  label: string;
  hint: string;
  required: boolean;
  state: 'granted' | 'missing' | 'unconfigured' | 'error';
  detail?: string;
}

/** 体检状态 DTO */
export interface InstallAuthorizationStatus {
  credentialConfigured: boolean;
  capabilities: CapabilityStatus[];
  scope: 'full' | 'readonly';
  /** 当前粒度挂载清单（系统策略 + 自定义策略），供前端展示 */
  attachments: PolicyAttachment[];
  /** AgentCore 两种粒度的系统策略名（展示用） */
  agentcoreSystemPolicyFull: string;
  agentcoreSystemPolicyReadonly: string;
  customPolicyName: string;
  customPolicyDocument: PolicyDocument;
}

/** 封闭「缺权限」错误码清单（ACS3 / SLS / 各服务，避免误报） */
const MISSING_CODES = new Set([
  'Forbidden', 'Forbidden.RAM', 'NoPermission', 'AccessDenied', 'AccessDenied.AccessKey',
  'Unauthorized', 'AuthFailure', 'InvalidAccessKeyId', 'InvalidAccessKeyId.NotFound',
  'InvalidAccessKeyId.Deleted', 'InvalidAccessKey', 'EntityNotFound.AccessKey', 'InvalidAccessKeyId.Inactive',
]);

/** 兜底：错误文案命中权限关键词也判 missing（部分服务 code 未捕获） */
const MISSING_MSG_RE = /权限|无权限|Forbidden|NoPermission|AccessDenied|Unauthorized|denied|explicit deny|InvalidAccessKey|not authorized|无操作权限/i;

/** 分类一个探针异常：missing（确实缺权限）| error（网络/地域/接口变更等，不判缺失） */
function classify(err: unknown): 'missing' | 'error' {
  const code = err instanceof AdapterError && err.code ? String(err.code) : '';
  if (code && MISSING_CODES.has(code)) return 'missing';
  const msg = err instanceof Error ? err.message : String(err ?? '');
  if (MISSING_MSG_RE.test(msg)) return 'missing';
  return 'error';
}

interface Capability {
  key: string;
  label: string;
  hint: string;
  required: boolean;
  probe: (ctx: AliyunCredContext, region: string) => Promise<unknown>;
}

/** 能力目录（探针与权限体检表格一一对应） */
const CAPABILITIES: Capability[] = [
  { key: 'ecs', label: 'ECS（云主机）', hint: '云资源导入与地域发现的基础只读', required: false,
    probe: (ctx) => describeRegions({ accessKeyId: ctx.ak, accessKeySecret: ctx.sk }, ctx.securityToken) },
  { key: 'rds', label: 'RDS（数据库）', hint: '云资源导入读取数据库实例', required: false,
    probe: (ctx, region) => listRdsInstances(region, ctx.ak, ctx.sk, ctx.securityToken) },
  { key: 'acr', label: 'ACR（容器镜像）', hint: '云资源导入读取镜像实例', required: false,
    probe: (ctx, region) => listAcrInstances(region, ctx.ak, ctx.sk, ctx.securityToken) },
  { key: 'ack', label: 'ACK（容器集群）', hint: '云资源导入读取 K8s 集群', required: false,
    probe: (ctx, region) => listAckClusters(region, ctx.ak, ctx.sk, ctx.securityToken) },
  { key: 'cloudphone', label: '云手机', hint: '云资源导入读取云手机实例（可禁用）', required: false,
    probe: (ctx, region) => listCloudPhones(region, ctx.ak, ctx.sk, ctx.securityToken) },
  { key: 'devops', label: '云效', hint: '识别该 AK 名下云效企业', required: true,
    probe: (ctx) => listOrganizations('cn-hangzhou', 'public', ctx.ak, ctx.sk) },
  { key: 'sls', label: 'SLS（日志）', hint: '团队用量复盘只读追溯', required: true,
    probe: (ctx, region) => slsListProjects(region, { ak: ctx.ak, sk: ctx.sk, securityToken: ctx.securityToken }, 'public') },
  { key: 'agentcore', label: 'AgentCore', hint: '智能体工作空间 / 托管智能体读写', required: true,
    probe: (ctx) => listWorkspaces(AGENTCORE_PROBE_REGION, ctx.ak, ctx.sk, ctx.securityToken) },
];

/** 地域种子：云资源/AgentCore/SLS 探针需要地域；缺省回落杭州（中心接入点） */
const FALLBACK_REGION = 'cn-hangzhou';

/** AgentCore 探针地域：AgentCore 仅部分地域有接入点（cn-hangzhou 等），与 ECS 所在地域解耦以真实测授权而非网络 */
const AGENTCORE_PROBE_REGION = 'cn-hangzhou';

/** 未配置凭证时的能力清单（state 统一 unconfigured，不发起任何网络调用） */
function unconfiguredCapabilities(): CapabilityStatus[] {
  return CAPABILITIES.map(c => ({ key: c.key, label: c.label, hint: c.hint, required: c.required, state: 'unconfigured' as const }));
}

/** 单能力探活：成功（含合法空列表）= granted；异常按 classify 定 missing/error */
async function runProbe(c: Capability, ctx: AliyunCredContext, region: string): Promise<CapabilityStatus> {
  try {
    await c.probe(ctx, region);
    return { key: c.key, label: c.label, hint: c.hint, required: c.required, state: 'granted' };
  } catch (e) {
    const state = classify(e);
    const detail = (e instanceof Error ? e.message : String(e)).slice(0, 300) || undefined;
    return { key: c.key, label: c.label, hint: c.hint, required: c.required, state, detail };
  }
}

/**
 * 权限体检入口：返回 InstallAuthorizationStatus。
 * - 未配置共享凭证 → credencialConfigured=false，全部 unconfigured（零网络调用）；
 * - 已配置 → 先 describeRegions 取地域种子（同时即 ecs 探针），其余探针并行执行，总耗时 ≈ 最长单次超时。
 */
export async function getInstallAuthorizationStatus(): Promise<InstallAuthorizationStatus> {
  const attachments = INSTALL_POLICY_ATTACHMENTS[INSTALL_DEFAULT_SCOPE];
  const base = {
    scope: INSTALL_DEFAULT_SCOPE,
    attachments,
    agentcoreSystemPolicyFull: AGENTCORE_FULL_POLICY_NAME,
    agentcoreSystemPolicyReadonly: AGENTCORE_READONLY_POLICY_NAME,
    customPolicyName: INSTALL_POLICY_NAME,
    customPolicyDocument: INSTALL_POLICY_DOCUMENT,
  };

  const ctx = await resolveAliyunCredContext();
  if (!ctx) return { credentialConfigured: false, capabilities: unconfiguredCapabilities(), ...base };

  // ecs 探针兼作地域种子：describeRegions 返回可见地域做其余 region 相关探针的地域
  const ecs = CAPABILITIES.find(c => c.key === 'ecs')!;
  let region = FALLBACK_REGION;
  let ecsStatus: CapabilityStatus;
  try {
    const regions = await describeRegions({ accessKeyId: ctx.ak, accessKeySecret: ctx.sk }, ctx.securityToken) as string[];
    ecsStatus = { key: ecs.key, label: ecs.label, hint: ecs.hint, required: ecs.required, state: 'granted' };
    if (regions && regions.length) region = regions[0];
  } catch (e) {
    const state = classify(e);
    ecsStatus = {
      key: ecs.key, label: ecs.label, hint: ecs.hint, required: ecs.required, state,
      detail: (e instanceof Error ? e.message : String(e)).slice(0, 300) || undefined,
    };
  }

  const rest = CAPABILITIES.filter(c => c.key !== 'ecs');
  const settled = await Promise.allSettled(rest.map(c => runProbe(c, ctx, region)));
  const restStatus = settled.map(s =>
    s.status === 'fulfilled' ? s.value : {
      key: 'unknown', label: '', hint: '', required: false as boolean, state: 'error' as const,
      detail: (s.reason instanceof Error ? (s.reason.message || '') : String(s.reason)).slice(0, 300),
    });

  return { credentialConfigured: true, capabilities: [ecsStatus, ...restStatus], ...base };
}