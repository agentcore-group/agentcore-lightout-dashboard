import { createHash } from 'node:crypto';
import { exec, query, queryOne } from '../db/pool';
import { AdapterError } from '../domain/ports';
import { getProject } from './project-service';
import { resolveAliyunCredContext } from './aliyun-cred-context';
import { CipherEnvelope, maskHint, sealSecret } from '../crypto/secret-box';
import { describeRegions } from '../adapters/aliyun-common';
import {
  CloudResourceCandidate, CloudResourceType, CLOUD_RESOURCE_TYPES,
  getEcsPublicIp, getEcsPrivateIp, getRdsPublicEndpoint, getRdsPrivateEndpoint,
  getAckKubeconfig, getAcrPublicEndpoint, getAcrVpcEndpoint, acrPersonalEndpoint, ACR_PERSONAL_PREFIX,
  listCandidates, describeResourceDetail,
} from '../adapters/aliyun-resource';
import { verifyEcsSsh, verifyKubeconfig, verifyRdsDb, ResourceNetwork } from '../adapters/resource-auth';

/**
 * 云资源导入（项目级）：ECS / RDS / ACR / K8S(ACK) / 无影云手机。
 * 凭证统一走平台级共享阿里云凭证上下文（resolveAliyunCredContext：ak 直通 / ramRole 换 STS 临时凭证）；
 * ECS/RDS 需用户名+口令真实认证（按所选连接方式取公网/私网地址），ACK 列表导入经 OpenAPI 取 kubeconfig 核验落库、
 * 粘贴导入解析核验，ACR 按连接方式记录公网/VPC 域名（个人版虚拟候选支持手工覆盖），云手机为列表直接导入。
 * 连接方式契约（REQ-2026-1011）：connectionType 缺省 public；私网失败直接报错，禁止静默回落公网。
 */

export interface CloudResourceDto {
  id: number;
  resourceType: CloudResourceType;
  region: string;
  instanceId: string;
  name: string;
  endpoint: string | null;
  /** 连接方式（存量与云手机/VPC 缺省 public；云手机/VPC 为占位默认，无连接语义） */
  connectionType: ResourceNetwork;
  credential: boolean;
  secretHint: string | null;
  spec: string;
  publicIp: string;
  privateIp: string;
  vpcId: string;
  createdAt: string;
}

interface ResourceRow {
  id: number;
  resource_type: string;
  region: string;
  instance_id: string;
  name: string;
  endpoint: string | null;
  connection_type: string | null;
  secret_cipher: CipherEnvelope | null;
  secret_hint: string | null;
  spec: string | null;
  public_ip: string | null;
  private_ip: string | null;
  vpc_id: string | null;
  created_at: string;
}

function toDto(r: ResourceRow): CloudResourceDto {
  return {
    id: Number(r.id),
    resourceType: r.resource_type as CloudResourceType,
    region: r.region,
    instanceId: r.instance_id,
    name: r.name,
    endpoint: r.endpoint,
    connectionType: r.connection_type === 'private' ? 'private' : 'public',
    credential: !!r.secret_cipher,
    secretHint: r.secret_hint,
    spec: r.spec ?? '',
    publicIp: r.public_ip ?? '',
    privateIp: r.private_ip ?? '',
    vpcId: r.vpc_id ?? '',
    createdAt: new Date(r.created_at).toISOString(),
  };
}

/** 云资源凭证仅来自平台级共享阿里云凭证（系统配置 → 阿里云凭证）；
 *  ramRole 模式经统一上下文换 STS 临时凭证（缓存单飞），securityToken 透传至适配器参与 ACS3 签名 */
async function requireCloudCtx(projectId: number): Promise<{ ak: string; sk: string; securityToken?: string }> {
  await getProject(projectId);
  const ctx = await resolveAliyunCredContext();
  if (!ctx?.ak || !ctx?.sk) {
    throw new AdapterError('阿里云凭证缺失：请先在「系统配置 → 阿里云凭证」配置共享 AK/SK');
  }
  return ctx;
}

/** 向导 Step 1：可用地域（复用 ECS DescribeRegions，阿里云各产品地域基本一致） */
export async function wizardRegions(projectId: number): Promise<string[]> {
  const { ak, sk, securityToken } = await requireCloudCtx(projectId);
  return describeRegions({ accessKeyId: ak, accessKeySecret: sk }, securityToken);
}

/** 向导 Step 2：按类型 + 地域列实例/集群 */
export async function wizardInstances(projectId: number, type: CloudResourceType, region: string): Promise<CloudResourceCandidate[]> {
  const { ak, sk, securityToken } = await requireCloudCtx(projectId);
  return listCandidates(type, region, ak, sk, securityToken);
}

export interface ImportResourceInput {
  type: CloudResourceType;
  region?: string;
  instanceId?: string;
  name?: string;
  userName?: string;
  password?: string;
  kubeconfig?: string;
  /** 连接方式：缺省 public（旧前端/脚本兼容）；云手机忽略该字段 */
  connectionType?: ResourceNetwork;
  /** 手工连接地址覆盖：仅 ACR 个人版虚拟候选可用（新个人版 crpi- 独立域名无法推导） */
  endpoint?: string;
}

export async function importResource(projectId: number, input: ImportResourceInput): Promise<CloudResourceDto> {
  if (!CLOUD_RESOURCE_TYPES.includes(input.type)) throw new AdapterError('不支持的资源类型：' + input.type);
  // 连接方式：缺省 public（存量语义兼容）；云手机无直连公私网语义，忽略该字段
  const connectionType: ResourceNetwork = input.type === 'cloudphone' ? 'public' : (input.connectionType ?? 'public');
  // 手工连接地址覆盖仅 ACR 个人版虚拟候选可用（空串视同未传）
  const endpointOverride = (input.endpoint ?? '').trim();
  if (endpointOverride && !(input.type === 'acr' && (input.instanceId ?? '').startsWith(ACR_PERSONAL_PREFIX))) {
    throw new AdapterError('自定义连接地址仅支持 ACR 个人版实例');
  }
  const { ak, sk, securityToken } = await requireCloudCtx(projectId);

  let region = input.region ?? '';
  let instanceId = '';
  let name = input.name ?? '';
  let endpoint: string | null = null;
  let secretCipher: CipherEnvelope | null = null;
  let secretHint: string | null = null;
  let spec = '';
  let publicIp = '';
  let privateIp = '';
  let vpcId = '';

  if (input.type === 'ack' && input.kubeconfig) {
    // —— K8S(ACK)：kubeconfig 粘贴导入（解析 + 直连 API Server 核验；连接方式按用户所选记录） ——
    const v = await verifyKubeconfig(input.kubeconfig, connectionType);
    if (!v.ok) throw new AdapterError('kubeconfig 校验失败：' + v.detail);
    const server = v.server || '';
    instanceId = 'ack-kube-' + createHash('sha256').update(server).digest('hex').slice(0, 8);
    name = input.name || v.name || server;
    region = '';
    endpoint = server;
    secretCipher = sealSecret(input.kubeconfig);
    secretHint = 'kubeconfig';
  } else {
    // —— 列表导入（ACR / ACK / ECS / RDS / 云手机）：先核验实例仍存在 ——
    if (!input.instanceId) throw new AdapterError('缺少实例 ID，请重新选择');
    instanceId = input.instanceId;
    const candidates = await listCandidates(input.type, region, ak, sk, securityToken);
    const c = candidates.find(x => x.instanceId === instanceId);
    if (!c) throw new AdapterError('所选实例不存在或不属于当前地域/账号，请重新选择');
    name = input.name || c.name;

    if (input.type === 'ecs') {
      if (!input.userName || !input.password) throw new AdapterError('ECS 需要用户名与口令');
      // 私网：authoritative 取 VPC 私网 IP（候选 extra.ip 是公网 IP，私网模式不用）；公网：维持现状
      const ip = connectionType === 'private'
        ? await getEcsPrivateIp(region, instanceId, ak, sk, securityToken)
        : (c.extra.ip || await getEcsPublicIp(region, instanceId, ak, sk, securityToken));
      const v = await verifyEcsSsh({ host: ip, userName: input.userName, password: input.password, network: connectionType });
      if (!v.ok) throw new AdapterError(v.detail);
      endpoint = ip;
      secretCipher = sealSecret(JSON.stringify({ userName: input.userName, password: input.password }));
      secretHint = 'user=' + maskHint(input.userName);
    } else if (input.type === 'rds') {
      if (!input.userName || !input.password) throw new AdapterError('RDS 需要用户名与口令');
      const { host, port } = connectionType === 'private'
        ? await getRdsPrivateEndpoint(region, instanceId, ak, sk, c.extra.engine || '', securityToken)
        : await getRdsPublicEndpoint(region, instanceId, ak, sk, securityToken);
      const v = await verifyRdsDb({ host, port, engine: c.extra.engine || '', userName: input.userName, password: input.password, network: connectionType });
      if (!v.ok) throw new AdapterError(v.detail);
      endpoint = host + ':' + port;
      secretCipher = sealSecret(JSON.stringify({ userName: input.userName, password: input.password }));
      secretHint = 'user=' + maskHint(input.userName);
    } else if (input.type === 'ack') {
      // —— ACK 列表导入：按连接方式经 OpenAPI 取 kubeconfig + 直连核验 + 加密落库（与粘贴模式统一口径） ——
      // 取 config 失败或核验失败 → 直接报错，不降级为「无端点直接导入」，禁止静默回落公网
      const kc = await getAckKubeconfig(region, instanceId, ak, sk, connectionType === 'private', securityToken);
      const v = await verifyKubeconfig(kc.config, connectionType);
      if (!v.ok) throw new AdapterError('kubeconfig 校验失败：' + v.detail);
      endpoint = v.server || '';
      secretCipher = sealSecret(kc.config);
      secretHint = 'kubeconfig';
    } else if (input.type === 'acr') {
      // —— ACR：按连接方式记录连接地址（无认证语义，不落凭证） ——
      if (instanceId.startsWith(ACR_PERSONAL_PREFIX)) {
        // 个人版：手工覆盖优先（新个人版 crpi- 独立域名），否则按旧版地域规则推导
        endpoint = endpointOverride || acrPersonalEndpoint(region, connectionType);
      } else {
        // 企业版：instanceName 取候选原始 InstanceName（extra.instanceName，缺失留空 → 无法约定推导时判定层 422）
        endpoint = connectionType === 'private'
          ? await getAcrVpcEndpoint(region, instanceId, ak, sk, c.extra.instanceName ?? '', securityToken)
          : await getAcrPublicEndpoint(region, instanceId, ak, sk, securityToken);
      }
    }
    // 云手机（列表）直接导入，不落凭证（连接走无影流式网关，无直连公私网语义）

    // —— 导入时顺带抓取实例详情（规格 / 公网IP / 私网IP / 所属VPC），失败不阻断导入 ——
    try {
      const d = await describeResourceDetail(input.type, region, instanceId, ak, sk, securityToken);
      spec = d.spec; publicIp = d.publicIp; privateIp = d.privateIp; vpcId = d.vpcId;
    } catch { /* 详情抓取失败时留空，不影响导入 */ }
  }

  const row = await queryOne<{ id: number }>(
    `INSERT INTO cloud_resource (project_id, resource_type, region, instance_id, name, endpoint, connection_type, secret_cipher, secret_hint, spec, public_ip, private_ip, vpc_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10,$11,$12,$13)
     ON CONFLICT (project_id, resource_type, instance_id) DO UPDATE SET
       region = EXCLUDED.region, name = EXCLUDED.name, endpoint = EXCLUDED.endpoint,
       connection_type = EXCLUDED.connection_type,
       secret_cipher = EXCLUDED.secret_cipher, secret_hint = EXCLUDED.secret_hint,
       spec = EXCLUDED.spec, public_ip = EXCLUDED.public_ip, private_ip = EXCLUDED.private_ip, vpc_id = EXCLUDED.vpc_id,
       updated_at = NOW()
     RETURNING id`,
    [projectId, input.type, region, instanceId, name, endpoint, connectionType, secretCipher ? JSON.stringify(secretCipher) : null, secretHint, spec, publicIp, privateIp, vpcId]);
  if (!row?.id) throw new AdapterError('资源导入失败');

  const saved = await queryOne<ResourceRow>('SELECT * FROM cloud_resource WHERE id = $1', [row.id]);
  return toDto(saved!);
}

export async function listProjectResources(projectId: number): Promise<CloudResourceDto[]> {
  const rows = await query<ResourceRow>(
    'SELECT * FROM cloud_resource WHERE project_id = $1 ORDER BY resource_type, id', [projectId]);
  return rows.map(toDto);
}

export async function removeProjectResource(projectId: number, resourceId: number): Promise<void> {
  await exec('DELETE FROM cloud_resource WHERE project_id = $1 AND id = $2', [projectId, resourceId]);
}