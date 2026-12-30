import {
  KubeConfig,
  CoreV1Api,
  AppsV1Api,
  NetworkingV1Api,
  RbacAuthorizationV1Api,
} from '@kubernetes/client-node';

export class K8sError extends Error {
  constructor(message, code = 'K8S_ERROR', details = undefined) {
    super(message);
    this.name = 'K8sError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export const TEMP_LABEL_KEY = 'agentcore.io/temp';
export const TEMP_LABEL_VALUE = 'true';
const TEMP_SELECTOR_REQUIREMENT = `${TEMP_LABEL_KEY}=${TEMP_LABEL_VALUE}`;

const PROTECTED_NAMESPACES = new Set([
  'kube-system',
  'kube-public',
  'kube-node-lease',
  'default',
  'nba-mcp',
]);

const MAX_LOG_PODS = 3;
const MAX_LOG_BYTES = 60000;
const MAX_EVENTS = 20;

const KIND_OPS = {
  pods: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.core.listNamespacedPod({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.core.deleteNamespacedPod({ name, namespace }),
  },
  deployments: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.apps.listNamespacedDeployment({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.apps.deleteNamespacedDeployment({ name, namespace }),
  },
  services: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.core.listNamespacedService({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.core.deleteNamespacedService({ name, namespace }),
  },
  ingresses: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.networking.listNamespacedIngress({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.networking.deleteNamespacedIngress({ name, namespace }),
  },
  configmaps: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.core.listNamespacedConfigMap({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.core.deleteNamespacedConfigMap({ name, namespace }),
  },
  serviceaccounts: {
    cluster: false,
    list: (api, namespace, labelSelector) =>
      api.core.listNamespacedServiceAccount({ namespace, labelSelector }),
    remove: (api, namespace, name) =>
      api.core.deleteNamespacedServiceAccount({ name, namespace }),
  },
  clusterroles: {
    cluster: true,
    list: (api, _namespace, labelSelector) =>
      api.rbac.listClusterRole({ labelSelector }),
    remove: (api, _namespace, name) => api.rbac.deleteClusterRole({ name }),
  },
  clusterrolebindings: {
    cluster: true,
    list: (api, _namespace, labelSelector) =>
      api.rbac.listClusterRoleBinding({ labelSelector }),
    remove: (api, _namespace, name) =>
      api.rbac.deleteClusterRoleBinding({ name }),
  },
};

export const TEMP_NAMESPACED_KINDS = Object.keys(KIND_OPS).filter(
  (kind) => !KIND_OPS[kind].cluster
);
export const TEMP_CLUSTER_KINDS = Object.keys(KIND_OPS).filter(
  (kind) => KIND_OPS[kind].cluster
);

const DELETE_ORDER = [
  'deployments',
  'pods',
  'services',
  'ingresses',
  'configmaps',
  'serviceaccounts',
  'clusterroles',
  'clusterrolebindings',
];

let cachedApi = null;

export function buildK8sApi() {
  if (!process.env.KUBERNETES_SERVICE_HOST) {
    throw new Error('缺少 KUBERNETES_SERVICE_HOST，当前进程不在 K8s 集群内');
  }
  const kubeConfig = new KubeConfig();
  kubeConfig.loadFromCluster();
  return {
    core: kubeConfig.makeApiClient(CoreV1Api),
    apps: kubeConfig.makeApiClient(AppsV1Api),
    networking: kubeConfig.makeApiClient(NetworkingV1Api),
    rbac: kubeConfig.makeApiClient(RbacAuthorizationV1Api),
  };
}

function resolveApi(options = {}) {
  if (options.api) {
    return options.api;
  }
  if (!cachedApi) {
    try {
      cachedApi = buildK8sApi();
    } catch (error) {
      throw new K8sError(
        `无法加载集群内 ServiceAccount 凭据：${error?.message || error}。K8s 工具仅在部署于目标集群内（deploy/k8s.yaml）时可用。`,
        'K8S_NOT_IN_CLUSTER'
      );
    }
  }
  return cachedApi;
}

function assertNamespace(namespace) {
  const value = String(namespace ?? '').trim();
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(value) || value.length > 63) {
    throw new K8sError(`namespace 格式无效: ${namespace}`, 'INVALID_NAMESPACE');
  }
  if (PROTECTED_NAMESPACES.has(value)) {
    throw new K8sError(
      `namespace "${value}" 属于受保护的系统/平台命名空间，禁止操作。`,
      'NAMESPACE_PROTECTED'
    );
  }
  return value;
}

function assertTempSelector(labelSelector) {
  const value = String(labelSelector ?? '').trim();
  const requirements = value.split(',').map((item) => item.trim());
  if (!requirements.includes(TEMP_SELECTOR_REQUIREMENT)) {
    throw new K8sError(
      `labelSelector 必须包含 ${TEMP_SELECTOR_REQUIREMENT}；只有带该标签的临时资源才允许清理。`,
      'TEMP_LABEL_REQUIRED'
    );
  }
  return value;
}

function hasTempLabel(item) {
  return item?.metadata?.labels?.[TEMP_LABEL_KEY] === TEMP_LABEL_VALUE;
}

function wrapApiError(error, action) {
  if (error instanceof K8sError) {
    return error;
  }
  const statusCode = error?.code || error?.statusCode;
  return new K8sError(
    `K8s API ${action} 失败：${error?.body?.message || error?.message || error}`,
    'K8S_API_ERROR',
    statusCode ? { statusCode } : undefined
  );
}

function compactPod(pod) {
  const statuses = pod?.status?.containerStatuses || [];
  const waiting = statuses.find((item) => item.state?.waiting);
  const terminated = statuses.find((item) => item.state?.terminated);
  const readyCondition = (pod?.status?.conditions || []).find(
    (item) => item.type === 'Ready'
  );
  return {
    name: pod?.metadata?.name,
    phase: pod?.status?.phase,
    ready: readyCondition?.status === 'True',
    restarts: statuses.reduce((sum, item) => sum + (item.restartCount || 0), 0),
    waitingReason: waiting?.state?.waiting?.reason || null,
    waitingMessage: waiting?.state?.waiting?.message || null,
    terminatedReason: terminated?.state?.terminated?.reason || null,
    terminatedExitCode: terminated?.state?.terminated?.exitCode ?? null,
  };
}

function selectorFromMatchLabels(matchLabels) {
  const entries = Object.entries(matchLabels || {});
  if (entries.length === 0) {
    return null;
  }
  return entries.map(([key, value]) => `${key}=${value}`).join(',');
}

function compactEvent(event) {
  return {
    type: event?.type,
    reason: event?.reason,
    message: event?.message,
    count: event?.count ?? event?.series?.count ?? 1,
    object: event?.involvedObject
      ? `${event.involvedObject.kind}/${event.involvedObject.name}`
      : null,
    lastTimestamp:
      event?.lastTimestamp || event?.eventTime || event?.metadata?.creationTimestamp,
  };
}

export async function getK8sPodLogs(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const api = resolveApi(options);
  const tailLines = args.tailLines ?? 200;
  const previous = args.previous === true;
  const warnings = [];

  let podNames = [];
  if (args.podName) {
    podNames = [String(args.podName).trim()];
  } else if (args.labelSelector) {
    let listed;
    try {
      listed = await api.core.listNamespacedPod({
        namespace,
        labelSelector: String(args.labelSelector).trim(),
      });
    } catch (error) {
      throw wrapApiError(error, 'listNamespacedPod');
    }
    const items = listed?.items || [];
    podNames = items.map((item) => item.metadata?.name).filter(Boolean);
    if (podNames.length > MAX_LOG_PODS) {
      warnings.push(
        `匹配到 ${podNames.length} 个 Pod，仅返回前 ${MAX_LOG_PODS} 个的日志；可用 podName 指定其他 Pod。`
      );
      podNames = podNames.slice(0, MAX_LOG_PODS);
    }
  } else {
    throw new K8sError(
      '必须提供 podName 或 labelSelector 之一来定位 Pod。',
      'POD_TARGET_REQUIRED'
    );
  }

  const pods = [];
  for (const podName of podNames) {
    const entry = {
      pod: podName,
      container: args.container || null,
      previous,
      logTail: null,
      logBytes: 0,
      logTruncated: false,
      error: null,
    };
    try {
      const pod = await api.core.readNamespacedPod({ name: podName, namespace });
      Object.assign(entry, compactPod(pod));
      const log = await api.core.readNamespacedPodLog({
        name: podName,
        namespace,
        container: args.container || undefined,
        tailLines,
        previous,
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

  return {
    success: true,
    namespace,
    tailLines,
    previous,
    pods,
    warnings,
  };
}

export async function getK8sWorkloadStatus(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const name = String(args.name ?? '').trim();
  if (!name) {
    throw new K8sError('name 不能为空。', 'INVALID_ARGUMENT');
  }
  const api = resolveApi(options);
  const warnings = [];

  let deployment;
  try {
    deployment = await api.apps.readNamespacedDeployment({ name, namespace });
  } catch (error) {
    throw wrapApiError(error, 'readNamespacedDeployment');
  }

  const selector = selectorFromMatchLabels(
    deployment?.spec?.selector?.matchLabels
  );
  let podItems = [];
  if (selector) {
    try {
      const listed = await api.core.listNamespacedPod({
        namespace,
        labelSelector: selector,
      });
      podItems = listed?.items || [];
    } catch (error) {
      warnings.push(`读取 Pod 列表失败：${wrapApiError(error, 'listNamespacedPod').message}`);
    }
  } else {
    warnings.push('Deployment 缺少 spec.selector.matchLabels，无法定位 Pod。');
  }
  const pods = podItems.map(compactPod);

  let events = [];
  try {
    const listed = await api.core.listNamespacedEvent({ namespace, limit: 200 });
    const podNames = new Set(pods.map((pod) => pod.name));
    events = (listed?.items || [])
      .filter((event) => {
        const objectName = event?.involvedObject?.name;
        return objectName === name || podNames.has(objectName);
      })
      .map(compactEvent)
      .sort((a, b) =>
        String(b.lastTimestamp || '').localeCompare(String(a.lastTimestamp || ''))
      )
      .slice(0, MAX_EVENTS);
  } catch (error) {
    warnings.push(`读取 Events 失败：${wrapApiError(error, 'listNamespacedEvent').message}`);
  }

  let ingress = null;
  if (args.includeIngress) {
    try {
      const item = await api.networking.readNamespacedIngress({ name, namespace });
      ingress = {
        name: item?.metadata?.name,
        hosts: (item?.spec?.rules || []).map((rule) => rule.host),
        loadBalancer: item?.status?.loadBalancer?.ingress || [],
      };
    } catch (error) {
      const wrapped = wrapApiError(error, 'readNamespacedIngress');
      if (wrapped.details?.statusCode === 404) {
        warnings.push(`未找到同名 Ingress "${name}"。`);
      } else {
        warnings.push(`读取 Ingress 失败：${wrapped.message}`);
      }
    }
  }

  return {
    success: true,
    namespace,
    deployment: {
      name: deployment?.metadata?.name,
      replicas: deployment?.spec?.replicas ?? null,
      readyReplicas: deployment?.status?.readyReplicas ?? 0,
      availableReplicas: deployment?.status?.availableReplicas ?? 0,
      updatedReplicas: deployment?.status?.updatedReplicas ?? 0,
      unavailableReplicas: deployment?.status?.unavailableReplicas ?? 0,
      conditions: (deployment?.status?.conditions || []).map((item) => ({
        type: item.type,
        status: item.status,
        reason: item.reason || null,
        message: item.message || null,
      })),
    },
    pods,
    events,
    ingress,
    warnings,
  };
}

function compactSecretEntry(secret) {
  const data = secret?.data || {};
  const stringData = secret?.stringData || {};
  const allKeys = [...new Set([...Object.keys(data), ...Object.keys(stringData)])].sort();
  return allKeys.map((key) => {
    const source = Object.prototype.hasOwnProperty.call(data, key)
      ? 'data'
      : 'stringData';
    let empty = false;
    let valueBytes = 0;
    if (source === 'data') {
      const value = data[key];
      const text = typeof value === 'string' ? value : '';
      // 仅解码长度用于判断是否为空，绝不把明文内容返回给调用方。
      valueBytes = Buffer.from(text, 'base64').length;
      empty = valueBytes === 0;
    } else {
      const value = stringData[key];
      const text = typeof value === 'string' ? value : String(value ?? '');
      valueBytes = Buffer.byteLength(text, 'utf8');
      empty = valueBytes === 0;
    }
    return { key, present: true, empty, valueBytes, source };
  });
}

export async function getK8sSecretKeys(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const api = resolveApi(options);
  const name = String(args.name ?? '').trim();
  const keysFilter = Array.isArray(args.keys) && args.keys.length > 0
    ? args.keys.map((key) => String(key).trim()).filter(Boolean)
    : [];

  const secrets = [];
  if (name) {
    let secret;
    try {
      secret = await api.core.readNamespacedSecret({ name, namespace });
    } catch (error) {
      throw wrapApiError(error, 'readNamespacedSecret');
    }
    secrets.push(secret);
  } else {
    try {
      const listed = await api.core.listNamespacedSecret({ namespace });
      secrets.push(...(listed?.items || []));
    } catch (error) {
      throw wrapApiError(error, 'listNamespacedSecret');
    }
  }

  const summarySecrets = [];
  const warnings = [];
  for (const secret of secrets) {
    const secretName = secret?.metadata?.name;
    const type = secret?.type || 'Opaque';
    const allKeys = compactSecretEntry(secret);
    const keys = keysFilter.length > 0
      ? allKeys.filter((entry) => keysFilter.includes(entry.key))
      : allKeys;
    const emptyKeys = keys
      .filter((entry) => entry.empty)
      .map((entry) => entry.key);
    const missingKeys = keysFilter.length > 0
      ? keysFilter.filter((key) => !allKeys.some((entry) => entry.key === key))
      : [];
    if (keysFilter.length > 0 && missingKeys.length > 0) {
      warnings.push(`Secret "${secretName}" 缺少请求的键: ${missingKeys.join(', ')}`);
    }
    summarySecrets.push({
      name: secretName,
      type,
      keys,
      emptyKeys,
      missingKeys,
      keyCount: keys.length,
    });
  }

  const audit = {
    action: 'get_k8s_secret_keys',
    namespace,
    name: name || null,
    requestedKeys: keysFilter,
    readCount: summarySecrets.length,
    at: new Date().toISOString(),
  };

  return {
    success: true,
    namespace,
    name: name || null,
    result: name ? 'single' : 'all',
    secrets: summarySecrets,
    filteredKeys: keysFilter,
    hasEmptyValues: summarySecrets.some((item) => item.emptyKeys.length > 0),
    warnings,
    audit,
  };
}

export async function restartK8sDeployment(args, options = {}) {
  const namespace = assertNamespace(args.namespace);
  const name = String(args.name ?? '').trim();
  if (!name) {
    throw new K8sError('name 不能为空。', 'INVALID_ARGUMENT');
  }
  const api = resolveApi(options);
  const restartedAt = new Date().toISOString();
  const dryRun = args.dryRun === true;

  let current;
  try {
    current = await api.apps.readNamespacedDeployment({ name, namespace });
  } catch (error) {
    throw wrapApiError(error, 'readNamespacedDeployment');
  }

  const audit = {
    action: 'restart_k8s_deployment',
    namespace,
    name,
    dryRun,
    restartedAt,
    at: new Date().toISOString(),
  };

  if (dryRun) {
    return {
      success: true,
      dryRun: true,
      namespace,
      name,
      restartedAt,
      audit,
    };
  }

  try {
    await api.apps.patchNamespacedDeployment(
      name,
      namespace,
      {
        spec: {
          template: {
            metadata: {
              annotations: {
                'kubectl.kubernetes.io/restartedAt': restartedAt,
              },
            },
          },
        },
      },
      undefined,
      undefined,
      undefined,
      undefined,
      false
    );
  } catch (error) {
    throw wrapApiError(error, 'patchNamespacedDeployment');
  }

  const previousGeneration = current?.metadata?.generation ?? null;
  const previousReadyReplicas = current?.status?.readyReplicas ?? 0;
  let refreshed = null;
  try {
    const latest = await api.apps.readNamespacedDeployment({ name, namespace });
    refreshed = {
      generation: latest?.metadata?.generation ?? null,
      observedGeneration: latest?.status?.observedGeneration ?? null,
      readyReplicas: latest?.status?.readyReplicas ?? 0,
      updatedReplicas: latest?.status?.updatedReplicas ?? 0,
      unavailableReplicas: latest?.status?.unavailableReplicas ?? 0,
    };
  } catch (error) {
    // 重启已发出，回读失败不影响成功结果，用 warning 呈现。
  }

  return {
    success: true,
    dryRun: false,
    namespace,
    name,
    restartedAt,
    previousGeneration,
    previousReadyReplicas,
    statusAfterPatch: refreshed,
    warning: refreshed ? undefined : '重启 PATCH 已发出，但回读 Deployment 状态失败。',
    audit,
  };
}


export async function deleteK8sTempResources(args, options = {}) {
  // 宿主内（《mcp-host-in-dashboard》D9）：dashboard 是对外服务，不因托管 MCP 而获得集群删除权限，
  // 宿主不绑定临时资源清理角色，并通过 HD_K8S_TEMP_CLEANER_DISABLED=1 明确告知；独立部署形态不受影响。
  if (String(options.env?.HD_K8S_TEMP_CLEANER_DISABLED || '') === '1') {
    throw new K8sError(
      '宿主模式下不支持清理临时资源：dashboard 未被授予集群删除权限。请在 AgentCore 控制台或集群侧清理带 agentcore.io/temp=true 标签的资源。',
      'K8S_TEMP_CLEANER_DISABLED',
    );
  }
  const namespace = assertNamespace(args.namespace);
  const labelSelector = assertTempSelector(args.labelSelector);
  const api = resolveApi(options);
  const dryRun = args.dryRun === true;
  const includeClusterScoped = args.includeClusterScoped === true;
  const warnings = [];

  const requestedKinds = Array.isArray(args.kinds) && args.kinds.length > 0
    ? args.kinds
    : TEMP_NAMESPACED_KINDS;
  const kinds = [...new Set(requestedKinds)];
  for (const kind of kinds) {
    if (!KIND_OPS[kind] || KIND_OPS[kind].cluster) {
      throw new K8sError(
        `kinds 含不支持的类型 "${kind}"；可选：${TEMP_NAMESPACED_KINDS.join(', ')}。`,
        'INVALID_KIND'
      );
    }
  }
  const targetKinds = includeClusterScoped
    ? [...kinds, ...TEMP_CLUSTER_KINDS]
    : kinds;
  const orderedKinds = DELETE_ORDER.filter((kind) => targetKinds.includes(kind));

  const planned = [];
  const skipped = [];
  for (const kind of orderedKinds) {
    const ops = KIND_OPS[kind];
    let items = [];
    try {
      const listed = await ops.list(api, namespace, labelSelector);
      items = listed?.items || [];
    } catch (error) {
      warnings.push(`列出 ${kind} 失败：${wrapApiError(error, `list ${kind}`).message}`);
      continue;
    }
    for (const item of items) {
      const itemName = item?.metadata?.name;
      if (!itemName) {
        continue;
      }
      if (ops.cluster && !itemName.startsWith(`${namespace}-debug`)) {
        skipped.push({
          kind,
          name: itemName,
          reason: `集群级资源名称必须以 ${namespace}-debug 开头`,
        });
        continue;
      }
      if (!hasTempLabel(item)) {
        skipped.push({
          kind,
          name: itemName,
          reason: `缺少 ${TEMP_SELECTOR_REQUIREMENT} 标签，拒绝删除`,
        });
        continue;
      }
      planned.push({
        kind,
        name: itemName,
        namespace: ops.cluster ? null : namespace,
        uid: item?.metadata?.uid || null,
      });
    }
  }

  const deleted = [];
  const failed = [];
  if (!dryRun) {
    for (const target of planned) {
      try {
        await KIND_OPS[target.kind].remove(api, namespace, target.name);
        deleted.push(target);
      } catch (error) {
        failed.push({
          ...target,
          error: wrapApiError(error, `delete ${target.kind}`).message,
        });
      }
    }
  }

  return {
    success: failed.length === 0,
    dryRun,
    namespace,
    labelSelector,
    includeClusterScoped,
    planned,
    deleted: dryRun ? [] : deleted,
    skipped,
    failed,
    audit: {
      action: 'delete_k8s_temp_resources',
      namespace,
      labelSelector,
      dryRun,
      plannedCount: planned.length,
      deletedCount: dryRun ? 0 : deleted.length,
      at: new Date().toISOString(),
    },
    warnings,
  };
}
