import { AdapterError } from '../domain/ports';
import { acsGet } from './acs-signature';

/**
 * 阿里云基础设施资源（云资源 TAB）管理面适配器：
 * ECS / RDS / ACR / K8S(ACK) 的只读列表与公网/私网端点解析，均走平台级共享 AK/SK（ACS3 签名）。
 * 各产品使用地域化接入点：{product}.{region}.aliyuncs.com。
 * 连接方式契约见 docs/design/2026-12-09-req-2026-1011-connection-type.md：
 * 按所选网络类型取地址，失败抛可展示中文错误，绝不跨网回落。
 */

/** vpc 由 Agent 团队导入时自动补录，不提供手工导入向导 */
export type CloudResourceType = 'ecs' | 'rds' | 'acr' | 'ack' | 'vpc' | 'cloudphone';

export const CLOUD_RESOURCE_TYPES: CloudResourceType[] = ['acr', 'ecs', 'rds', 'ack', 'cloudphone'];

/** 列表候选：向导第二步展示的实例/集群条目 */
export interface CloudResourceCandidate {
  instanceId: string;
  name: string;
  status: string;
  /** 附加信息：ECS 公网 IP / RDS 引擎·端口·外网连接串 / ACK 集群类型 / ACR 版本（enterprise|personal） */
  extra: Record<string, string>;
}

const productHost = (product: string, region: string) => `${product}.${region}.aliyuncs.com`;

/** 通用 RPC 只读接口（Action/Version 进 query，RegionId 等业务参数一并签名） */
function rpcGet<T = Record<string, unknown>>(
  host: string, action: string, version: string,
  query: Record<string, string>, ak: string, sk: string, securityToken?: string,
): Promise<T> {
  return acsGet<T>({ host, action, version, query, accessKeyId: ak, accessKeySecret: sk, securityToken });
}

/* ==================== ECS ==================== */

interface EcsInstance { InstanceId?: string; InstanceName?: string; Status?: string; InstanceType?: string;
  PublicIpAddress?: { IpAddress?: string[] }; EipAddress?: { IpAddress?: string };
  VpcAttributes?: { VpcId?: string; VSwitchId?: string; PrivateIpAddress?: { IpAddress?: string[] } };
  InnerIpAddress?: { IpAddress?: string[] } }

export async function listEcsInstances(region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  const json = await rpcGet<{ Instances?: { Instance?: EcsInstance[] } }>(
    productHost('ecs', region), 'DescribeInstances', '2014-05-26',
    { RegionId: region, PageSize: '100' }, ak, sk, securityToken);
  return (json.Instances?.Instance ?? []).map(i => {
    const pub = i.PublicIpAddress?.IpAddress;
    const ip = (pub && pub[0]) || i.EipAddress?.IpAddress || '';
    return {
      instanceId: String(i.InstanceId ?? ''),
      name: String(i.InstanceName ?? i.InstanceId ?? ''),
      status: String(i.Status ?? ''),
      extra: { ip },
    };
  }).filter(x => x.instanceId);
}

/** 作者itative 取某 ECS 实例公网 IP（导入 SSH 认证用；无公网 IP 时抛可展示错误） */
export async function getEcsPublicIp(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<string> {
  const json = await rpcGet<{ Instances?: { Instance?: EcsInstance[] } }>(
    productHost('ecs', region), 'DescribeInstances', '2014-05-26',
    { RegionId: region, InstanceIds: JSON.stringify([instanceId]) }, ak, sk, securityToken);
  const inst = (json.Instances?.Instance ?? []).find(x => String(x.InstanceId ?? '') === instanceId) ?? (json.Instances?.Instance ?? [])[0];
  if (!inst) throw new AdapterError('未找到 ECS 实例：' + instanceId);
  const pub = inst.PublicIpAddress?.IpAddress;
  const ip = (pub && pub[0]) || inst.EipAddress?.IpAddress || '';
  if (!ip) throw new AdapterError('该 ECS 实例无公网 IP，无法进行 SSH 认证（请为实例绑定弹性公网 IP）');
  return ip;
}

/** 取某 ECS 实例 VPC 私网 IP（私网连接 SSH 认证用；只取 VpcAttributes，经典网络 InnerIpAddress 在 VPC 内不可达，不做回落） */
export async function getEcsPrivateIp(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<string> {
  const json = await rpcGet<{ Instances?: { Instance?: EcsInstance[] } }>(
    productHost('ecs', region), 'DescribeInstances', '2014-05-26',
    { RegionId: region, InstanceIds: JSON.stringify([instanceId]) }, ak, sk, securityToken);
  const inst = (json.Instances?.Instance ?? []).find(x => String(x.InstanceId ?? '') === instanceId) ?? (json.Instances?.Instance ?? [])[0];
  if (!inst) throw new AdapterError('未找到 ECS 实例：' + instanceId);
  const prv = inst.VpcAttributes?.PrivateIpAddress?.IpAddress;
  const ip = (prv && prv[0]) || '';
  if (!ip) throw new AdapterError('该 ECS 实例无 VPC 私网 IP，无法通过私网连接进行 SSH 认证（请改选公网连接）');
  return ip;
}

/* ==================== RDS ==================== */

interface RdsInstance { DBInstanceId?: string; DBInstanceDescription?: string; DBInstanceStatus?: string;
  Engine?: string; EngineVersion?: string; ConnectionString?: string; Port?: unknown; DBInstanceClass?: string }

export async function listRdsInstances(region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  const json = await rpcGet<{ Items?: { DBInstance?: RdsInstance[] } }>(
    productHost('rds', region), 'DescribeDBInstances', '2014-08-15',
    { RegionId: region, PageSize: '100' }, ak, sk, securityToken);
  return (json.Items?.DBInstance ?? []).map(i => ({
    instanceId: String(i.DBInstanceId ?? ''),
    name: String(i.DBInstanceDescription ?? i.DBInstanceId ?? ''),
    status: String(i.DBInstanceStatus ?? ''),
    extra: {
      engine: String(i.Engine ?? ''),
      engineVersion: String(i.EngineVersion ?? ''),
      host: String(i.ConnectionString ?? ''),
      port: String(i.Port ?? ''),
    },
  })).filter(x => x.instanceId);
}

/** RDS 连接地址条目（DescribeDBInstanceNetInfo 返回；IPType：VPC=Private/Public，经典网络=Inner/Public） */
interface RdsNetInfo { IPType?: string; ConnectionString?: string; Port?: unknown; ConnectionStringType?: string }

async function describeRdsNetInfos(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<RdsNetInfo[]> {
  const json = await rpcGet<{ DBInstanceNetInfos?: { DBInstanceNetInfo?: RdsNetInfo[] } }>(
    productHost('rds', region), 'DescribeDBInstanceNetInfo', '2014-08-15',
    { RegionId: region, DBInstanceId: instanceId }, ak, sk, securityToken);
  return json.DBInstanceNetInfos?.DBInstanceNetInfo ?? [];
}

/** RDS 外网连接串 + 端口（导入数据库认证用；未开通外网访问时提示可改选私网，不再一刀切拒绝） */
export async function getRdsPublicEndpoint(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<{ host: string; port: number }> {
  const nets = await describeRdsNetInfos(region, instanceId, ak, sk, securityToken);
  const pub = nets.find(n => String(n.IPType ?? '').toLowerCase() === 'public');
  if (!pub || !pub.ConnectionString) {
    throw new AdapterError('该 RDS 实例未开通外网访问：请改选「私网连接」重试，或在 RDS 控制台为实例申请外网地址');
  }
  return { host: String(pub.ConnectionString), port: Number(pub.Port) || 3306 };
}

/** RDS 内网连接串 + 端口（私网连接数据库认证用：IPType=Private 回落 Inner，多条时优先 ConnectionStringType=Normal） */
export async function getRdsPrivateEndpoint(
  region: string, instanceId: string, ak: string, sk: string, engine?: string, securityToken?: string,
): Promise<{ host: string; port: number }> {
  const nets = await describeRdsNetInfos(region, instanceId, ak, sk, securityToken);
  const matches = nets.filter(n => String(n.IPType ?? '').toLowerCase() === 'private');
  const pool = matches.length ? matches : nets.filter(n => String(n.IPType ?? '').toLowerCase() === 'inner');
  const prv = pool.find(n => String(n.ConnectionStringType ?? 'Normal').toLowerCase() === 'normal') ?? pool[0];
  if (!prv || !prv.ConnectionString) {
    throw new AdapterError('该 RDS 实例无内网连接地址，无法通过私网连接进行数据库认证（请改选公网连接）');
  }
  const fallbackPort = String(engine ?? '').toLowerCase().includes('postgres') ? 5432 : 3306;
  return { host: String(prv.ConnectionString), port: Number(prv.Port) || fallbackPort };
}

/* ==================== ACR（容器镜像服务：企业版 + 个人版默认实例） ==================== */

interface AcrInstance { InstanceId?: string; InstanceName?: string; InstanceStatus?: string; Status?: string }

/** ACR 个人版（默认实例）虚拟候选 id 前缀：个人版无实例管理 OpenAPI，派生 id 同 ack-kube- 哲学 */
export const ACR_PERSONAL_PREFIX = 'acr-personal-';

/** 个人版旧版地域默认域名（新个人版为 crpi- 独立域名，无法推导，由用户手工覆盖连接地址） */
export function acrPersonalEndpoint(region: string, network: 'private' | 'public'): string {
  return network === 'private' ? `registry-vpc.${region}.aliyuncs.com` : `registry.${region}.aliyuncs.com`;
}

export async function listAcrInstances(region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  const json = await rpcGet<{ Instances?: AcrInstance[] }>(
    productHost('cr', region), 'ListInstance', '2018-12-01',
    { RegionId: region }, ak, sk, securityToken);
  // ListInstance 只返回企业版实例；个人版不在其中，追加虚拟候选（每地域至多一条）
  const out: CloudResourceCandidate[] = (json.Instances ?? []).map(i => ({
    instanceId: String(i.InstanceId ?? ''),
    name: String(i.InstanceName ?? i.InstanceId ?? ''),
    status: String(i.InstanceStatus ?? i.Status ?? ''),
    // instanceName = 原始 InstanceName（缺失留空）：VPC 域名约定推导专用，不用 InstanceId 兜底名误导推导
    extra: { edition: 'enterprise', instanceName: String(i.InstanceName ?? '') },
  })).filter(x => x.instanceId);
  if (region) {
    out.push({ instanceId: ACR_PERSONAL_PREFIX + region, name: '个人版（默认实例）', status: '', extra: { edition: 'personal' } });
  }
  return out;
}

/** ACR 企业版公网域名（GetInstanceEndpoint：EndpointType 只支持 internet；SYSTEM 域名优先） */
export async function getAcrPublicEndpoint(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<string> {
  let json: { Enable?: boolean; Domains?: Array<{ Domain?: string; Type?: string }> };
  try {
    json = await rpcGet<{ Enable?: boolean; Domains?: Array<{ Domain?: string; Type?: string }> }>(
      productHost('cr', region), 'GetInstanceEndpoint', '2018-12-01',
      { RegionId: region, InstanceId: instanceId, EndpointType: 'internet', ModuleName: 'Registry' }, ak, sk, securityToken);
  } catch (e) {
    throw new AdapterError('获取 ACR 实例访问入口失败（GetInstanceEndpoint）：' + (e instanceof Error ? e.message : String(e)));
  }
  if (json.Enable === false) {
    throw new AdapterError('该 ACR 实例未开启公网访问入口，无法记录公网连接地址（请改选私网连接，或在 ACR 控制台开启公网访问入口）');
  }
  const domains = (json.Domains ?? []).filter(d => d.Domain);
  const pick = domains.find(d => String(d.Type ?? '').toUpperCase() === 'SYSTEM') ?? domains[0];
  if (!pick?.Domain) {
    throw new AdapterError('获取 ACR 实例访问入口失败（GetInstanceEndpoint）：未返回公网域名');
  }
  return String(pick.Domain);
}

/** ACR 企业版 VPC 端点判定（DEF-01 二次修订，TL 决策 2026-12-09，三级）：
 *  ① Domains 非空 → 取首个非空域名（OpenAPI 返回值优先）；
 *  ② Domains 缺失/空但 LinkedVpcs 含 Status=RUNNING → 按企业版公开约定推导
 *     <instanceName>-registry-vpc.<region>.cr.aliyuncs.com（实测该 API 对部分实例不返回 Domains；
 *     推导域名已被 DNS 解析/Registry 401 存活/部署免密拉取三重证据支持；instanceName 取自 ListInstance 候选 InstanceName）；
 *  ③ 皆无 → 422 并日志记录原始响应 JSON（域名/VPC/状态元数据，非凭证）供取证。
 *  不校验 LinkedVpcs.VpcId 与平台 VPC 一致（域名是实例级、同地域各 VPC 解析各自端点 IP，强绑平台 VPC 会误拒跨 VPC 用户）；
 *  Ip/VpcId 降级日志信息；不用 LinkedVpcs[].Ip 作 endpoint（docker 客户端证书绑定域名且 IP 可变）。
 *  抽为纯函数便于以原始响应夹具做判定探针。 */
export function resolveAcrVpcEndpoint(
  json: { Domains?: string[]; LinkedVpcs?: Array<{ VpcId?: string; Status?: string; Ip?: string }> },
  instanceName: string,
  region: string,
  log: (msg: string) => void = m => console.warn(m),
): string {
  const domain = (json.Domains ?? []).find(d => d);
  if (domain) return String(domain);
  const running = (json.LinkedVpcs ?? []).some(v => String(v.Status ?? '').toUpperCase() === 'RUNNING');
  if (running && instanceName && region) {
    const derived = instanceName + '-registry-vpc.' + region + '.cr.aliyuncs.com';
    log('[acr-vpc] GetInstanceVpcEndpoint 原始响应（无 Domains，LinkedVpcs 含 RUNNING，按企业版约定推导 VPC 域名）：' + JSON.stringify(json) + ' → 推导域名 ' + derived);
    return derived;
  }
  log('[acr-vpc] GetInstanceVpcEndpoint 原始响应（无 Domains 且无 RUNNING 关联 VPC，拒绝私网导入）：' + JSON.stringify(json));
  throw new AdapterError('该 ACR 实例无可用 VPC 访问端点（未返回 VPC 域名且无 RUNNING 关联 VPC），无法记录私网连接地址（请在 ACR 控制台检查实例 VPC 访问入口，或改选公网连接）');
}

/** ACR 企业版 VPC 域名（GetInstanceVpcEndpoint；三级判定见 resolveAcrVpcEndpoint，instanceName 取自候选 InstanceName） */
export async function getAcrVpcEndpoint(region: string, instanceId: string, ak: string, sk: string, instanceName: string, securityToken?: string): Promise<string> {
  let json: { Domains?: string[]; LinkedVpcs?: Array<{ VpcId?: string; Status?: string; Ip?: string }> };
  try {
    json = await rpcGet<{ Domains?: string[]; LinkedVpcs?: Array<{ VpcId?: string; Status?: string; Ip?: string }> }>(
      productHost('cr', region), 'GetInstanceVpcEndpoint', '2018-12-01',
      { RegionId: region, InstanceId: instanceId, ModuleName: 'Registry' }, ak, sk, securityToken);
  } catch (e) {
    throw new AdapterError('获取 ACR 实例访问入口失败（GetInstanceVpcEndpoint）：' + (e instanceof Error ? e.message : String(e)));
  }
  return resolveAcrVpcEndpoint(json, instanceName, region);
}

/* ==================== K8S（ACK / 托管集群） ==================== */

interface AckCluster { cluster_id?: string; name?: string; state?: string; cluster_type?: string; region_id?: string }

export async function listAckClusters(region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  // ACK 仅提供 ROA 风格接口（路径 /clusters + x-acs-action 头）；
  // 走 RPC 风格（Action 进 query）会得到 404 InvalidAction.NotFound
  const json = await acsGet<unknown>({
    host: productHost('cs', region),
    style: 'roa',
    path: '/clusters',
    action: 'DescribeClusters',
    version: '2015-12-15',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  // 返回顶层 JSON 数组（或 {clusters:[...]}，兼容两态）；ROA 接口不按地域过滤，按集群自身 region_id 过滤
  const list: AckCluster[] = Array.isArray(json)
    ? (json as AckCluster[])
    : (((json as { clusters?: AckCluster[] }).clusters) ?? []);
  return list.map(c => ({
    instanceId: String(c.cluster_id ?? ''),
    name: String(c.name ?? c.cluster_id ?? ''),
    status: String(c.state ?? ''),
    extra: { clusterType: String(c.cluster_type ?? ''), regionId: String(c.region_id ?? '') },
  })).filter(x => x.instanceId && (!x.extra.regionId || x.extra.regionId === region));
}

/** 按连接方式获取集群 kubeconfig（DescribeClusterUserKubeconfig，ROA GET /k8s/{ClusterId}/user_config）：
 *  privateIp=true 传 PrivateIpAddress=true 取内网连接配置；false 不传该参数（默认公网）。
 *  不传 TemporaryDurationMinutes（系统长期限，与粘贴导入口径一致）；返回 config 原文 + expiration。 */
export async function getAckKubeconfig(
  region: string, clusterId: string, ak: string, sk: string, privateIp: boolean, securityToken?: string,
): Promise<{ config: string; expiration: string }> {
  let json: { config?: string; expiration?: string };
  try {
    json = await acsGet<{ config?: string; expiration?: string }>({
      host: productHost('cs', region),
      style: 'roa',
      path: '/k8s/' + encodeURIComponent(clusterId) + '/user_config',
      action: 'DescribeClusterUserKubeconfig',
      version: '2015-12-15',
      query: privateIp ? { PrivateIpAddress: 'true' } : {},
      accessKeyId: ak,
      accessKeySecret: sk,
      securityToken,
    });
  } catch (e) {
    throw new AdapterError('获取集群 kubeconfig 失败（DescribeClusterUserKubeconfig）：' + (e instanceof Error ? e.message : String(e))
      + '——请确认平台 AK 具备 cs:DescribeClusterUserKubeconfig 权限；也可改用「用 kubeconfig」粘贴模式');
  }
  if (!json.config) {
    throw new AdapterError('获取集群 kubeconfig 失败（DescribeClusterUserKubeconfig）：返回内容为空');
  }
  return { config: String(json.config), expiration: String(json.expiration ?? '') };
}

/* ==================== 无影云手机（eds-aic） ==================== */

interface CloudPhoneInstance {
  AndroidInstanceId?: string;
  AndroidInstanceName?: string;
  AndroidInstanceStatus?: string;
  InstanceType?: string;
  NetworkInterfaceIp?: string;
  PublicIpAddress?: string;
}

/** 无影云手机管理面接入点固定为华东2（上海），实例地域经 BizRegionId 参数指定（eds-aic 仅 cn-shanghai / ap-southeast-1 两个接入点） */
const CLOUD_PHONE_HOST = 'eds-aic.cn-shanghai.aliyuncs.com';

/** 无影云手机列表/详情共用 DescribeAndroidInstances（RPC；固定接入点） */
function cloudPhoneGet<T = Record<string, unknown>>(
  query: Record<string, string>, ak: string, sk: string, securityToken?: string,
): Promise<T> {
  return rpcGet<T>(CLOUD_PHONE_HOST, 'DescribeAndroidInstances', '2023-09-30', query, ak, sk, securityToken);
}

export async function listCloudPhones(region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  const json = await cloudPhoneGet<{ InstanceModel?: CloudPhoneInstance[] }>(
    { BizRegionId: region, InstanceVersion: 'basic', MaxResults: '100' }, ak, sk, securityToken);
  return (json.InstanceModel ?? []).map(i => ({
    instanceId: String(i.AndroidInstanceId ?? ''),
    name: String(i.AndroidInstanceName ?? i.AndroidInstanceId ?? ''),
    status: String(i.AndroidInstanceStatus ?? ''),
    extra: {},
  })).filter(x => x.instanceId);
}

/* ==================== 分发 ==================== */

export async function listCandidates(type: CloudResourceType, region: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceCandidate[]> {
  switch (type) {
    case 'ecs': return listEcsInstances(region, ak, sk, securityToken);
    case 'rds': return listRdsInstances(region, ak, sk, securityToken);
    case 'acr': return listAcrInstances(region, ak, sk, securityToken);
    case 'ack': return listAckClusters(region, ak, sk, securityToken);
    case 'cloudphone': return listCloudPhones(region, ak, sk, securityToken);
    default: throw new AdapterError('不支持的资源类型：' + type);
  }
}

/* ==================== 实例详情（规格 / 公网IP / 私网IP / 所属VPC） ==================== */

/** 实例详情：导入时抓取并在「详情」弹窗展示 */
export interface CloudResourceDetail {
  /** 规格：ECS InstanceType / RDS DBInstanceClass / ACK cluster_type；无对应概念时为空 */
  spec: string;
  /** 公网 IP（或外网连接串）；无则留空 */
  publicIp: string;
  /** 私网 IP（或内网连接串）；无则留空 */
  privateIp: string;
  /** 所属 VPC ID；无则留空 */
  vpcId: string;
}

const emptyDetail = (): CloudResourceDetail => ({ spec: '', publicIp: '', privateIp: '', vpcId: '' });

async function describeEcsDetail(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceDetail> {
  const json = await rpcGet<{ Instances?: { Instance?: EcsInstance[] } }>(
    productHost('ecs', region), 'DescribeInstances', '2014-05-26',
    { RegionId: region, InstanceIds: JSON.stringify([instanceId]) }, ak, sk, securityToken);
  const inst = (json.Instances?.Instance ?? []).find(x => String(x.InstanceId ?? '') === instanceId)
    ?? (json.Instances?.Instance ?? [])[0];
  if (!inst) return emptyDetail();
  const pub = inst.PublicIpAddress?.IpAddress;
  const prv = inst.VpcAttributes?.PrivateIpAddress?.IpAddress;
  const legacy = inst.InnerIpAddress?.IpAddress;
  return {
    spec: String(inst.InstanceType ?? ''),
    publicIp: (pub && pub[0]) || String(inst.EipAddress?.IpAddress ?? ''),
    privateIp: (prv && prv[0]) || (legacy && legacy[0]) || '',
    vpcId: String(inst.VpcAttributes?.VpcId ?? ''),
  };
}

async function describeRdsDetail(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceDetail> {
  const detail = emptyDetail();
  const listJson = await rpcGet<{ Items?: { DBInstance?: RdsInstance[] } }>(
    productHost('rds', region), 'DescribeDBInstances', '2014-08-15',
    { RegionId: region, DBInstanceId: instanceId }, ak, sk, securityToken);
  const inst = (listJson.Items?.DBInstance ?? []).find(x => String(x.DBInstanceId ?? '') === instanceId)
    ?? (listJson.Items?.DBInstance ?? [])[0];
  if (inst) detail.spec = String(inst.DBInstanceClass ?? '');

  const netJson = await rpcGet<{ DBInstanceNetInfos?: { DBInstanceNetInfo?: Array<{ IPType?: string; ConnectionString?: string; VPCId?: string }> } }>(
    productHost('rds', region), 'DescribeDBInstanceNetInfo', '2014-08-15',
    { RegionId: region, DBInstanceId: instanceId }, ak, sk, securityToken);
  const nets = netJson.DBInstanceNetInfos?.DBInstanceNetInfo ?? [];
  const pub = nets.find(n => String(n.IPType ?? '').toLowerCase() === 'public');
  const prv = nets.find(n => String(n.IPType ?? '').toLowerCase() === 'private')
    ?? nets.find(n => String(n.IPType ?? '').toLowerCase() === 'inner');
  if (pub) detail.publicIp = String(pub.ConnectionString ?? '');
  if (prv) {
    detail.privateIp = String(prv.ConnectionString ?? '');
    detail.vpcId = String(prv.VPCId ?? '');
  }
  return detail;
}

async function describeAckDetail(region: string, clusterId: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceDetail> {
  const json = await acsGet<{ cluster_type?: string; vpc_id?: string; name?: string }>({
    host: productHost('cs', region),
    style: 'roa',
    path: '/clusters/' + encodeURIComponent(clusterId),
    action: 'DescribeClusterDetail',
    version: '2015-12-15',
    accessKeyId: ak,
    accessKeySecret: sk,
    securityToken,
  });
  return {
    spec: String(json.cluster_type ?? ''),
    publicIp: '',
    privateIp: '',
    vpcId: String(json.vpc_id ?? ''),
  };
}

async function describeCloudPhoneDetail(region: string, instanceId: string, ak: string, sk: string, securityToken?: string): Promise<CloudResourceDetail> {
  const json = await cloudPhoneGet<{ InstanceModel?: CloudPhoneInstance[] }>(
    { BizRegionId: region, AndroidInstanceIds: JSON.stringify([instanceId]) }, ak, sk, securityToken);
  const inst = (json.InstanceModel ?? []).find(x => String(x.AndroidInstanceId ?? '') === instanceId)
    ?? (json.InstanceModel ?? [])[0];
  if (!inst) return emptyDetail();
  return {
    spec: String(inst.InstanceType ?? ''),
    publicIp: String(inst.PublicIpAddress ?? ''),
    privateIp: String(inst.NetworkInterfaceIp ?? ''),
    vpcId: '', // 无影云手机无传统 VPC 概念，留空（有 VSwitchId 但不展示为 VPC）
  };
}

/** 按类型抓取实例详情（ACR 无对应详情；VPC 以自身为 vpcId）；失败时返回空详情 */
export async function describeResourceDetail(
  type: CloudResourceType, region: string, instanceId: string, ak: string, sk: string, securityToken?: string,
): Promise<CloudResourceDetail> {
  if (!instanceId) return emptyDetail();
  switch (type) {
    case 'ecs': return describeEcsDetail(region, instanceId, ak, sk, securityToken);
    case 'rds': return describeRdsDetail(region, instanceId, ak, sk, securityToken);
    case 'ack': return describeAckDetail(region, instanceId, ak, sk, securityToken);
    case 'cloudphone': return describeCloudPhoneDetail(region, instanceId, ak, sk, securityToken);
    case 'acr': return emptyDetail();
    case 'vpc': return { spec: '', publicIp: '', privateIp: '', vpcId: instanceId };
    default: return emptyDetail();
  }
}