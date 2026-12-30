import { KubeConfig, CoreV1Api, AppsV1Api } from '@kubernetes/client-node';
import { InspectError } from './errors.js';

const PROTECTED_NAMESPACES = new Set([
  'kube-system', 'kube-public', 'kube-node-lease', 'default', 'nba-mcp',
]);
const MAX_LOG_PODS = 3;
const MAX_LOG_BYTES = 60000;
const MAX_EVENTS = 20;

let cachedApi = null;

export function buildK8sApi() {
  if (!process.env.KUBERNETES_SERVICE_HOST) {
    throw new InspectError('缺少 KUBERNETES_SERVICE_HOST，当前进程不在 K8s 集群内。', 'K8S_NOT_IN_CLUSTER');
  }
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromCluster();
  return {
    core: kubeConfig.makeApiClient(CoreV1Api),
    apps: kubeConfig.makeApiClient(AppsV1Api),
  };
}

function resolveApi(options = {}) {
  if (options.api) return options.api;
  if (!cachedApi) {
    try {
      cachedApi = buildK8sApi();
    } catch (error) {
      if (error instanceof InspectError) throw error;
      throw new InspectError(`无法加载集群内 ServiceAccount 凭据：${error?.message || error}`, 'K8S_NOT_IN_CLUSTER');
    }
  }
  return cachedApi;
}

export function assertNamespace(namespace) {
  const value = String(namespace ?? '').trim();
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(value) || value.length > 63) {
    throw new InspectError(`namespace 格式无效: ${namespace}`, 'INVALID_NAMESPACE');
  }
  if (PROTECTED_NAMESPACES.has(value)) {
    throw new InspectError(`namespace "${value}" 属于受保护的系统/平台命名空间，禁止操作。`, 'NAMESPACE_PROTECTED');
  }
  return value;
}

function wrapApiError(error, action) {
  if (error instanceof InspectError) return error;
  const statusCode = error?.code || error?.statusCode;
  return new InspectError(`${action} 失败（${statusCode || '未知'}）：${error?.message || error}`, 'K8S_API_ERROR');
}

/** 只读：按 podName 或 labelSelector 读取 Pod 日志尾部与状态摘要。 */
export async function getPodLogs(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const api = resolveApi(options);
  const tailLines = Math.min(Math.max(Number.parseInt(String(args.tailLines ?? '200'), 10) || 200, 1), 2000);
  const previous = Boolean(args.previous);
  const podName = String(args.podName ?? '').trim();
  const labelSelector = String(args.labelSelector ?? '').trim();
  if (!podName && !labelSelector) {
    throw new InspectError('需提供 podName 或 labelSelector 之一。', 'POD_SELECTOR_REQUIRED');
  }

  let names = [];
  if (podName) {
    names = [podName];
  } else {
    try {
      const list = await api.core.listNamespacedPod({ namespace, labelSelector });
      names = (list.items || []).map((p) => p.metadata?.name).filter(Boolean).slice(0, MAX_LOG_PODS);
    } catch (error) {
      throw wrapApiError(error, 'listNamespacedPod');
    }
  }
  if (!names.length) {
    return { success: true, namespace, pods: [], warnings: ['未匹配到 Pod。'] };
  }

  const pods = [];
  for (const name of names) {
    const entry = { podName: name };
    try {
      const log = await api.core.readNamespacedPodLog({
        name, namespace, container: args.container || undefined, tailLines, previous,
      });
      const text = typeof log === 'string' ? log : String(log ?? '');
      entry.logBytes = text.length;
      entry.logTruncated = text.length > MAX_LOG_BYTES;
      entry.logTail = entry.logTruncated ? text.slice(-MAX_LOG_BYTES) : text;
    } catch (error) {
      entry.error = wrapApiError(error, 'readNamespacedPodLog').message;
    }
    pods.push(entry);
  }
  return { success: true, namespace, tailLines, previous, pods };
}

/** 只读：Deployment 副本/conditions + 所属 Pod 状态 + 关联 Events。 */
export async function getWorkloadStatus(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const name = String(args.name ?? '').trim();
  if (!name) throw new InspectError('需提供 Deployment 名称 name。', 'WORKLOAD_NAME_REQUIRED');
  const api = resolveApi(options);

  let deployment;
  try {
    deployment = await api.apps.readNamespacedDeployment({ name, namespace });
  } catch (error) {
    throw wrapApiError(error, 'readNamespacedDeployment');
  }
  const spec = deployment.spec || {};
  const status = deployment.status || {};
  const selector = spec.selector?.matchLabels || {};
  const labelSelector = Object.entries(selector).map(([k, v]) => `${k}=${v}`).join(',');

  let pods = [];
  let events = [];
  try {
    const podList = await api.core.listNamespacedPod({ namespace, labelSelector });
    pods = (podList.items || []).map((p) => ({
      name: p.metadata?.name,
      phase: p.status?.phase,
      ready: (p.status?.conditions || []).find((c) => c.type === 'Ready')?.status,
      restarts: (p.status?.containerStatuses || []).reduce((s, c) => s + (c.restartCount || 0), 0),
      reason: p.status?.reason,
    }));
  } catch (error) {
    pods = [{ error: wrapApiError(error, 'listNamespacedPod').message }];
  }
  try {
    const evList = await api.core.listNamespacedEvent({ namespace });
    events = (evList.items || [])
      .filter((e) => e.involvedObject?.name === name || (labelSelector && e.involvedObject?.name?.startsWith(name)))
      .slice(-MAX_EVENTS)
      .map((e) => ({ type: e.type, reason: e.reason, message: e.message, count: e.count }));
  } catch { /* events 非关键 */ }

  return {
    success: true,
    namespace,
    name,
    replicas: { desired: spec.replicas, ready: status.readyReplicas, available: status.availableReplicas, updated: status.updatedReplicas },
    conditions: (status.conditions || []).map((c) => ({ type: c.type, status: c.status, reason: c.reason })),
    pods,
    events,
  };
}