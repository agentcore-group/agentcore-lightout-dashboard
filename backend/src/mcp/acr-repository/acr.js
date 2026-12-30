import { resolveEndpoint, resolveRegion } from './config.js';
import { credentialFingerprint, getCredential } from './credentials.js';
import { isAlreadyExistsError } from './errors.js';

// 宿主内编译为 CommonJS，直接加载阿里云 SDK（独立部署形态经 createRequire 从 ESM 加载，见 mcp/createImageRepo/src/acr.js）
const crModule = require('@alicloud/cr20181201');
const CrClient = crModule.default || crModule;
const {
  CreateNamespaceRequest,
  CreateRepositoryRequest,
  GetRepoTagRequest,
  GetRepositoryRequest,
  ListRepoTagRequest,
  ListRepositoryRequest,
  UpdateRepositoryRequest,
} = crModule;

const clientCache = new Map();

export function getCrClient(region) {
  // 缓存键带上凭证指纹：宿主每次解析出的凭证可能已轮换或续期（角色模式的 STS 临时凭证），换凭证后新建客户端
  const cacheKey = `${region}|${credentialFingerprint()}`;
  if (clientCache.has(cacheKey)) {
    return clientCache.get(cacheKey);
  }
  const client = new CrClient({
    credential: getCredential(),
    endpoint: resolveEndpoint(region),
    regionId: region,
    protocol: 'HTTPS',
  });
  clientCache.set(cacheKey, client);
  return client;
}

function responseError(body, fallbackMessage) {
  const error = new Error(
    body?.code ? `${fallbackMessage}: ${body.code}` : fallbackMessage
  );
  if (body?.code) {
    error.code = body.code;
  }
  if (body?.requestId) {
    error.requestId = body.requestId;
  }
  return error;
}

function assertSuccess(body, fallbackMessage) {
  if (body?.isSuccess === true) {
    return;
  }
  throw responseError(body, fallbackMessage);
}

async function ensureNamespace(client, { instanceId, namespace, repoType }) {
  try {
    const response = await client.createNamespace(
      new CreateNamespaceRequest({
        instanceId,
        namespaceName: namespace,
        defaultRepoType: repoType,
      })
    );
    const body = response?.body || {};
    assertSuccess(body, '创建命名空间失败');
    return { created: true, requestId: body.requestId };
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      return { created: false, existed: true };
    }
    throw error;
  }
}

export async function createAcrRepository(input, deps = {}) {
  const region = resolveRegion(input.region);
  const client = deps.client || getCrClient(region);
  const instanceId = input.instanceId;
  const namespace = input.namespace;
  const repoName = input.repoName;
  const repoType = input.repoType || 'PRIVATE';
  const summary = input.summary || repoName;

  let namespaceResult = null;
  if (input.autoCreateNamespace) {
    namespaceResult = await ensureNamespace(client, {
      instanceId,
      namespace,
      repoType,
    });
  }

  const request = new CreateRepositoryRequest({
    instanceId,
    repoNamespaceName: namespace,
    repoName,
    repoType,
    summary,
  });
  if (input.detail !== undefined) {
    request.detail = input.detail;
  }
  if (input.tagImmutability !== undefined) {
    request.tagImmutability = input.tagImmutability;
  }

  let body = {};
  let existed = false;
  try {
    const response = await client.createRepository(request);
    body = response?.body || {};
    assertSuccess(body, '创建镜像仓库失败');
  } catch (error) {
    if (!isAlreadyExistsError(error)) {
      throw error;
    }
    // 幂等：同名仓库已存在视为成功，随后回读真实类型，避免调用方误以为是本次请求的类型
    existed = true;
  }

  const result = {
    success: true,
    created: !existed,
    existed,
    instanceId,
    region,
    endpoint: resolveEndpoint(region),
    namespace,
    repoName,
    repoType,
    summary,
    repository: `${namespace}/${repoName}`,
    repoId: body.repoId,
    requestId: body.requestId,
    namespaceCreated: namespaceResult?.created ?? false,
  };
  if (namespaceResult?.existed) {
    result.namespaceExisted = true;
  }
  if (input.tagImmutability !== undefined) {
    result.tagImmutability = input.tagImmutability;
  }
  if (existed) {
    const getResponse = await client.getRepository(
      new GetRepositoryRequest({
        instanceId,
        repoNamespaceName: namespace,
        repoName,
      })
    );
    const existing = getResponse?.body || {};
    result.repoId = existing.repoId ?? null;
    result.requestId = existing.requestId;
    result.repoType = existing.repoType || repoType;
    result.repoStatus = existing.repoStatus;
    if (existing.repoType && existing.repoType !== repoType) {
      result.warning = `仓库已存在且类型为 ${existing.repoType}，与本次请求的 ${repoType} 不一致；本工具不会修改既有仓库类型。如需 ${repoType}，请在 ACR 控制台调整或改用其他仓库名。`;
    }
  }
  return result;
}
async function getRepositoryOrThrow(client, { instanceId, namespace, repoName }) {
  const response = await client.getRepository(
    new GetRepositoryRequest({
      instanceId,
      repoNamespaceName: namespace,
      repoName,
    })
  );
  const body = response?.body || {};
  assertSuccess(body, '查询镜像仓库失败');
  return body;
}

export async function updateAcrRepositoryVisibility(input, deps = {}) {
  const region = resolveRegion(input.region);
  const client = deps.client || getCrClient(region);
  const instanceId = input.instanceId;
  const namespace = input.namespace;
  const repoName = input.repoName;
  const targetType = input.repoType;

  const existing = await getRepositoryOrThrow(client, {
    instanceId,
    namespace,
    repoName,
  });
  const currentType = existing.repoType;

  const result = {
    success: true,
    changed: false,
    instanceId,
    region,
    endpoint: resolveEndpoint(region),
    namespace,
    repoName,
    repository: `${namespace}/${repoName}`,
    repoId: existing.repoId ?? null,
    repoStatus: existing.repoStatus,
    previousRepoType: currentType,
    repoType: currentType,
  };

  if (currentType === targetType) {
    return result;
  }

  const request = new UpdateRepositoryRequest({
    instanceId,
    repoNamespaceName: namespace,
    repoName,
    repoType: targetType,
    summary: input.summary || existing.summary || repoName,
  });
  const detail = input.detail !== undefined ? input.detail : existing.detail;
  if (detail !== undefined) {
    request.detail = detail;
  }
  const tagImmutability =
    input.tagImmutability !== undefined
      ? input.tagImmutability
      : existing.tagImmutability;
  if (tagImmutability !== undefined) {
    request.tagImmutability = tagImmutability;
  }

  const response = await client.updateRepository(request);
  const body = response?.body || {};
  assertSuccess(body, '修改镜像仓库可见性失败');

  // UpdateRepository 返回成功不代表最终状态已生效；回读一次并保留告警，避免误报成功。
  let verifiedRepoType = targetType;
  let warning;
  try {
    const after = await getRepositoryOrThrow(client, {
      instanceId,
      namespace,
      repoName,
    });
    verifiedRepoType = after.repoType || targetType;
    if (verifiedRepoType !== targetType) {
      warning = `更新请求已成功，但回读 repoType=${verifiedRepoType}，与目标 ${targetType} 不一致，可能仍在生效中。`;
    }
  } catch (error) {
    warning = `更新请求已成功，但回读仓库类型失败：${error?.message || error}`;
  }

  return {
    ...result,
    changed: true,
    repoId: existing.repoId ?? body.repoId ?? null,
    requestId: body.requestId,
    repoType: verifiedRepoType,
    ...(warning ? { warning } : {}),
  };
}

function normalizePageArgs(input) {
  const pageNo =
    Number.isInteger(input.pageNo) && input.pageNo > 0 ? input.pageNo : 1;
  const pageSize =
    Number.isInteger(input.pageSize) &&
    input.pageSize > 0 &&
    input.pageSize <= 100
      ? input.pageSize
      : 30;
  return { pageNo, pageSize };
}

function compactRepository(item) {
  return {
    repoId: item?.repoId ?? null,
    repoName: item?.repoName ?? null,
    repoNamespaceName: item?.repoNamespaceName ?? null,
    repoType: item?.repoType ?? null,
    repoStatus: item?.repoStatus ?? null,
    summary: item?.summary ?? null,
    tagImmutability: item?.tagImmutability ?? null,
    instanceId: item?.instanceId ?? null,
    createTime: item?.createTime ?? null,
    modifiedTime: item?.modifiedTime ?? null,
  };
}

function compactTag(item) {
  return {
    tag: item?.tag ?? null,
    digest: item?.digest ?? null,
    imageId: item?.imageId ?? null,
    imageSize: item?.imageSize ?? null,
    status: item?.status ?? null,
    imageCreate: item?.imageCreate ?? null,
    imageUpdate: item?.imageUpdate ?? null,
  };
}

export async function listAcrRepositories(input, deps = {}) {
  const region = resolveRegion(input.region);
  const client = deps.client || getCrClient(region);
  const instanceId = input.instanceId;
  const namespace = String(input.namespace ?? '').trim() || undefined;
  const { pageNo, pageSize } = normalizePageArgs(input);

  const request = new ListRepositoryRequest({
    instanceId,
    pageNo,
    pageSize,
  });
  if (namespace) {
    request.repoNamespaceName = namespace;
  }
  if (String(input.repoName ?? '').trim()) {
    request.repoName = String(input.repoName).trim();
  }
  if (String(input.repoStatus ?? '').trim()) {
    request.repoStatus = String(input.repoStatus).trim();
  }

  const response = await client.listRepository(request);
  const body = response?.body || {};
  assertSuccess(body, '查询镜像仓库列表失败');

  const repositories = (body.repositories || []).map(compactRepository);
  return {
    success: true,
    instanceId,
    region,
    endpoint: resolveEndpoint(region),
    namespace: namespace || null,
    pageNo: body.pageNo ?? pageNo,
    pageSize: body.pageSize ?? pageSize,
    totalCount: body.totalCount ?? null,
    count: repositories.length,
    nextToken: body.nextToken ?? null,
    repositories,
    requestId: body.requestId,
  };
}

export async function listAcrTags(input, deps = {}) {
  const region = resolveRegion(input.region);
  const client = deps.client || getCrClient(region);
  const instanceId = input.instanceId;
  const namespace = input.namespace;
  const repoName = input.repoName;
  const { pageNo, pageSize } = normalizePageArgs(input);

  const repo = await getRepositoryOrThrow(client, {
    instanceId,
    namespace,
    repoName,
  });

  const request = new ListRepoTagRequest({
    instanceId,
    repoId: repo.repoId,
    pageNo,
    pageSize,
  });
  const response = await client.listRepoTag(request);
  const body = response?.body || {};
  assertSuccess(body, '查询镜像 Tag 列表失败');

  const tags = (body.images || []).map(compactTag);
  return {
    success: true,
    instanceId,
    region,
    endpoint: resolveEndpoint(region),
    namespace,
    repoName,
    repoId: repo.repoId,
    pageNo: body.pageNo ?? pageNo,
    pageSize: body.pageSize ?? pageSize,
    totalCount: body.totalCount ?? null,
    count: tags.length,
    nextToken: body.nextToken ?? null,
    tags,
    requestId: body.requestId,
  };
}

export async function getAcrTag(input, deps = {}) {
  const region = resolveRegion(input.region);
  const client = deps.client || getCrClient(region);
  const instanceId = input.instanceId;
  const namespace = input.namespace;
  const repoName = input.repoName;
  const tag = String(input.tag ?? '').trim();
  if (!tag) {
    throw new Error('缺少镜像 Tag。请传入 tag 参数，如 latest 或具体 commit SHA。');
  }

  const repo = await getRepositoryOrThrow(client, {
    instanceId,
    namespace,
    repoName,
  });

  const request = new GetRepoTagRequest({
    instanceId,
    repoId: repo.repoId,
    tag,
  });
  const response = await client.getRepoTag(request);
  const body = response?.body || {};
  assertSuccess(body, '查询镜像 Tag 信息失败');

  return {
    success: true,
    instanceId,
    region,
    endpoint: resolveEndpoint(region),
    namespace,
    repoName,
    repoId: repo.repoId,
    tag: body.tag ?? tag,
    digest: body.digest ?? null,
    imageId: body.imageId ?? null,
    imageSize: body.imageSize ?? null,
    status: body.status ?? null,
    imageCreate: body.imageCreate ?? null,
    imageUpdate: body.imageUpdate ?? null,
    requestId: body.requestId,
  };
}

