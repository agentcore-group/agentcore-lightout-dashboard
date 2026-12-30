/**
 * 安装授权策略单一事实源（REQ-2026-1547，设计 §3/§4）：
 * 定义运行时主体（共享凭证对应的 RAM 用户 / 角色）需要挂载的 RAM 策略清单，以及自定义策略文档。
 * 纯常量模块，无副作用。
 *
 * AgentCore 直接挂官方系统策略（阿里云维护，agentcore:* 通配天然覆盖未来新增 API，零维护）：
 *   full     = AliyunAgentCoreFullAccess（= agentcore:*）
 *   readonly = AliyunAgentCoreReadOnlyAccess（= agentcore:Get* + agentcore:List*）
 * 其余服务（ECS/RDS/ACR/ACK/云手机/云效/SLS/STS）收敛为一条自定义策略 heideng-dashboard-install，
 * 内容为精准只读枚举（与 docs/guides/aliyun-ecs-ram-policy.json 逐字节一致；改策略先改本文件再同步快照）。
 */

/** 授权粒度：full = AgentCore 全量（默认）；readonly = AgentCore 只读 */
export type InstallGrantScope = 'full' | 'readonly';

/** 一条要挂载到主体的策略引用 */
export interface PolicyAttachment {
  /** System = 官方系统策略（按名字挂载，无需 JSON 文档）；Custom = 自定义策略（内容见 INSTALL_POLICY_DOCUMENT） */
  policyType: 'System' | 'Custom';
  policyName: string;
}

/** RAM 自定义策略文档（JSON 结构） */
export interface PolicyDocument {
  Version: '1';
  Statement: Array<{
    Sid: string;
    Effect: 'Allow' | 'Deny';
    Action: string | string[];
    Resource: string | string[];
  }>;
}

/** 自定义策略名（非 AgentCore 服务 + STS） */
export const INSTALL_POLICY_NAME = 'heideng-dashboard-install';

/** AgentCore 官方系统策略名 */
export const AGENTCORE_FULL_POLICY_NAME = 'AliyunAgentCoreFullAccess';
export const AGENTCORE_READONLY_POLICY_NAME = 'AliyunAgentCoreReadOnlyAccess';

/** 各粒度下的挂载清单（一条记录 = 一个要挂的策略） */
export const INSTALL_POLICY_ATTACHMENTS: Record<InstallGrantScope, PolicyAttachment[]> = {
  full: [
    { policyType: 'System', policyName: AGENTCORE_FULL_POLICY_NAME },
    { policyType: 'Custom', policyName: INSTALL_POLICY_NAME },
  ],
  readonly: [
    { policyType: 'System', policyName: AGENTCORE_READONLY_POLICY_NAME },
    { policyType: 'Custom', policyName: INSTALL_POLICY_NAME },
  ],
};

/** 默认粒度 */
export const INSTALL_DEFAULT_SCOPE: InstallGrantScope = 'full';

/** 自定义策略文档（8 条 Statement：ECS/RDS/ACR/ACK/云手机/云效/SLS/STS；不含 AgentCore —— AgentCore 走系统策略） */
export const INSTALL_POLICY_DOCUMENT: PolicyDocument = {
  Version: '1',
  Statement: [
    {
      Sid: 'EcsReadOnly',
      Effect: 'Allow',
      Action: ['ecs:DescribeRegions', 'ecs:DescribeInstances'],
      Resource: '*',
    },
    {
      Sid: 'RdsReadOnly',
      Effect: 'Allow',
      Action: ['rds:DescribeDBInstances', 'rds:DescribeDBInstanceNetInfo'],
      Resource: '*',
    },
    {
      Sid: 'AcrReadOnly',
      Effect: 'Allow',
      Action: ['cr:ListInstance', 'cr:GetInstanceEndpoint', 'cr:GetInstanceVpcEndpoint'],
      Resource: '*',
    },
    {
      Sid: 'AckReadOnly',
      Effect: 'Allow',
      Action: ['cs:DescribeClusters', 'cs:DescribeClusterDetail', 'cs:DescribeClusterUserKubeconfig'],
      Resource: '*',
    },
    {
      Sid: 'CloudPhoneReadOnlyOptional',
      Effect: 'Allow',
      Action: ['eds-aic:DescribeAndroidInstances'],
      Resource: '*',
    },
    {
      Sid: 'YunxiaoCentralDiscover',
      Effect: 'Allow',
      Action: ['devops:ListOrganizations'],
      Resource: '*',
    },
    {
      Sid: 'SlsReadOnlyTrace',
      Effect: 'Allow',
      Action: ['log:ListProject', 'log:GetLogStoreLogs'],
      Resource: '*',
    },
    {
      Sid: 'StsAssumeRole',
      Effect: 'Allow',
      Action: ['sts:AssumeRole'],
      Resource: '*',
    },
  ],
};