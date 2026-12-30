import { YunxiaoApiError, asObject, pickMessage } from './errors.js';
import { resolveApiStyle, applyApiStyle } from './config.js';

function normalizeBaseUrl(value) {
  return value.trim().replace(/\/+$/, '');
}

function encodeId(value, label) {
  const text = String(value ?? '').trim();
  if (!text) {
    throw new YunxiaoApiError(`缺少 ${label}。`, {
      code: 'INVALID_ARGUMENT',
      statusCode: 400,
    });
  }
  return encodeURIComponent(text);
}

function encodeIdOrPath(value, label) {
  const text = String(value ?? '').trim();
  if (!text) {
    throw new YunxiaoApiError(`缺少 ${label}。`, {
      code: 'INVALID_ARGUMENT',
      statusCode: 400,
    });
  }
  if (/^[0-9]+$/.test(text)) {
    return text;
  }
  return encodeURIComponent(text);
}

function buildQuery(query) {
  if (!query) {
    return '';
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') {
      params.set(key, String(value));
    }
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

function normalizeBranch(raw) {
  const data = asObject(raw) ? raw : {};
  const commit = asObject(data.commit) ? data.commit : null;
  return {
    name: data.name ?? data.branchName ?? null,
    defaultBranch: Boolean(data.defaultBranch ?? data.isDefault),
    commit: commit
      ? {
          id: commit.id ?? commit.commitId ?? null,
          shortId: commit.shortId ?? null,
          title: commit.title ?? commit.message ?? null,
          authorName: commit.authorName ?? commit.author?.name ?? null,
          committedDate: commit.committedDate ?? commit.createdAt ?? null,
        }
      : null,
  };
}

function normalizeChangeRequest(raw) {
  const data = asObject(raw) ? raw : {};
  const author = asObject(data.author) ? data.author : {};
  // additive（经验总结 2026-12-28）：保留合并门禁可观测字段，避免 405 排障盲区。
  // 既有键逐字不变；新增键缺省 null，仅在上游返回时填值。
  const checkList = asObject(data.checkList) ? data.checkList : null;
  const reviewers = Array.isArray(data.reviewers)
    ? data.reviewers.map((r) => {
        const o = asObject(r) ? r : {};
        return {
          userId: o.userId ?? null,
          username: o.username ?? null,
          name: o.name ?? o.displayName ?? null,
          reviewOpinionStatus: o.reviewOpinionStatus ?? null,
          hasReviewed: typeof o.hasReviewed === 'boolean' ? o.hasReviewed : null,
          hasCommented: typeof o.hasCommented === 'boolean' ? o.hasCommented : null,
          reviewTime: o.reviewTime ?? null,
        };
      })
    : null;
  return {
    localId: data.localId ?? data.id ?? null,
    title: data.title ?? null,
    state:
      typeof data.state === 'string' ? data.state.toLowerCase() : data.state ?? null,
    mergeStatus: data.mergeStatus ?? null,
    sourceBranch: data.sourceBranch ?? null,
    targetBranch: data.targetBranch ?? null,
    webUrl: data.webUrl ?? data.url ?? null,
    author: {
      id: author.id ?? data.authorId ?? null,
      name: author.name ?? data.authorName ?? null,
    },
    createdAt: data.createdAt ?? data.createTime ?? null,
    updatedAt: data.updatedAt ?? data.updateTime ?? null,
    // ---- additive：合并门禁/评论/评审可观测 ----
    status: data.status ?? null,
    mergedRevision: data.mergedRevision ?? data.mergedRevisionSha ?? data.mergeCommitSha ?? null,
    allRequirementsPass:
      typeof data.allRequirementsPass === 'boolean' ? data.allRequirementsPass : null,
    conflictCheckStatus: data.conflictCheckStatus ?? null,
    unResolvedCommentCount:
      typeof data.unResolvedCommentCount === 'number' ? data.unResolvedCommentCount : null,
    totalCommentCount:
      typeof data.totalCommentCount === 'number' ? data.totalCommentCount : null,
    ahead: typeof data.ahead === 'number' ? data.ahead : null,
    behind: typeof data.behind === 'number' ? data.behind : null,
    checkList: checkList
      ? {
          requirementRuleItems: Array.isArray(checkList.requirementRuleItems)
            ? checkList.requirementRuleItems.map((i) => {
                const o = asObject(i) ? i : {};
                return { itemType: o.itemType ?? null, pass: o.pass === true };
              })
            : [],
          needAttentionItems: Array.isArray(checkList.needAttentionItems)
            ? checkList.needAttentionItems
            : [],
        }
      : null,
    reviewers,
  };
}

function encodeBranchName(value) {
  const text = String(value ?? '').trim();
  if (!text) {
    throw new YunxiaoApiError('缺少 branchName。', {
      code: 'INVALID_ARGUMENT',
      statusCode: 400,
    });
  }
  return text.includes('/') ? encodeURIComponent(text) : text;
}

export class YunxiaoClient {
  constructor(config, options = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.baseUrl = normalizeBaseUrl(
      options.baseUrl || config.baseUrl || 'https://openapi-rdc.aliyuncs.com'
    );
    // Region 版（标准版）用组织专属域名，且不接受路径里的 /organizations/{org} 段，
    // 这里统一在 request() 收口重写，避免逐个调用点改动。
    this.apiStyle = options.apiStyle || config.apiStyle || resolveApiStyle(this.baseUrl);
    this.token = config.token;
    this.timeoutMs = config.timeoutMs || 30000;
  }

  async request(method, path, options = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new YunxiaoApiError('当前 Node.js 环境不支持 fetch。', {
        code: 'FETCH_UNAVAILABLE',
      });
    }

    const requestPath = applyApiStyle(path, this.apiStyle);
    const url = `${this.baseUrl}${requestPath}${buildQuery(options.query)}`;
    const headers = {
      'x-yunxiao-token': this.token,
      accept: 'application/json',
    };
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new YunxiaoApiError(
          `云效 API 请求超时（${this.timeoutMs} ms）。`,
          { code: 'YUNXIAO_TIMEOUT' }
        );
      }
      throw new YunxiaoApiError(
        `云效 API 请求失败: ${error?.message || error}`,
        { code: 'YUNXIAO_NETWORK_ERROR' }
      );
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      payload = { raw: text };
    }

    if (!response.ok) {
      const errorPayload = asObject(payload) ? payload : {};
      throw new YunxiaoApiError(
        pickMessage(errorPayload, `云效 API 返回 HTTP ${response.status}`),
        {
          statusCode: response.status,
          code:
            errorPayload.errorCode ||
            errorPayload.code ||
            `HTTP_${response.status}`,
          requestId: errorPayload.requestId || errorPayload.requestid,
          body: payload,
        }
      );
    }

    if (asObject(payload) && payload.errorCode) {
      throw new YunxiaoApiError(pickMessage(payload, '云效 API 返回错误。'), {
        statusCode: response.status,
        code: payload.errorCode,
        requestId: payload.requestId || payload.requestid,
        body: payload,
      });
    }

    if (asObject(payload) && payload.success === false) {
      throw new YunxiaoApiError(pickMessage(payload, '云效 API 调用失败。'), {
        statusCode: response.status,
        code: payload.code || payload.errorCode || 'YUNXIAO_API_FAILED',
        requestId: payload.requestId || payload.requestid,
        body: payload,
      });
    }

    return { payload, statusCode: response.status };
  }

  async createRepository({
    organizationId,
    body,
    createParentPath = false,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const query = createParentPath ? { createParentPath: true } : undefined;
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories`,
      { body, query }
    );
    return {
      repository: asObject(payload?.repository) ? payload.repository : payload,
      statusCode,
    };
  }

  async getRepository({ organizationId, repositoryId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeIdOrPath(repositoryId, 'repositoryId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/repositories/${id}`
    );
    return {
      repository: asObject(payload?.repository) ? payload.repository : payload,
      statusCode,
    };
  }

  async getNamespace({ organizationId, namespaceId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeIdOrPath(namespaceId, 'namespaceId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/namespaces/${id}`
    );
    return {
      namespace: asObject(payload?.namespace) ? payload.namespace : payload,
      statusCode,
    };
  }

  async getCurrentUser() {
    const { payload, statusCode } = await this.request(
      'GET',
      '/oapi/v1/platform/user'
    );
    return { user: payload, statusCode };
  }

  // 中心版列组织；Region 版无此路由（404），调用方需按 apiStyle 跳过。
  async listOrganizations() {
    const { payload, statusCode } = await this.request(
      'GET',
      '/oapi/v1/platform/organizations'
    );
    const organizations = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.organizations)
          ? payload.organizations
          : [];
    return { organizations, statusCode };
  }

  async listNamespaces({ organizationId, kind = 'group', page = 1, perPage = 100, search }) {
    const org = encodeId(organizationId, 'organizationId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/namespaces`,
      { query: { kind, page, perPage, search } }
    );
    const namespaces = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.namespaces)
          ? payload.namespaces
          : [];
    return { namespaces, statusCode };
  }

  async getHttpsCloneUsername({ organizationId, userId }) {
    const org = encodeId(organizationId, 'organizationId');
    const uid = encodeId(userId, 'userId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/users/${uid}/httpsCloneUsername`
    );
    return {
      httpsCloneUsername: payload?.httpsCloneUsername ?? null,
      statusCode,
    };
  }

  async resolveCloneUsername({ organizationId }) {
    const { user } = await this.getCurrentUser();
    if (!user?.id) {
      return null;
    }
    const { httpsCloneUsername } = await this.getHttpsCloneUsername({
      organizationId,
      userId: user.id,
    });
    return httpsCloneUsername || null;
  }

  async createBranch({ organizationId, repositoryId, branch, ref = 'main' }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/branches`,
      { query: { branch, ref } }
    );
    return { branch: normalizeBranch(payload), statusCode };
  }

  async getBranch({ organizationId, repositoryId, branchName }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const branch = encodeBranchName(branchName);
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/branches/${branch}`
    );
    return { branch: normalizeBranch(payload), statusCode };
  }

  // 创建保护分支（含评审设置）。Region 版经 applyApiStyle 自动去掉 org 前缀。
  // mergeRequestSetting.isAllowSelfApproval=true 是平台单账号团队的关键默认：
  // 作者与评审同为一人时允许自审，否则 MR 无法合并（死锁）。
  async createProtectedBranch({
    organizationId,
    repositoryId,
    branch,
    allowMergeRoles = [40],
    allowPushRoles = [],
    mergeRequestSetting,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const body = { branch, allowMergeRoles, allowPushRoles };
    if (mergeRequestSetting) {
      body.mergeRequestSetting = mergeRequestSetting;
    }
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/protectedBranches`,
      { body }
    );
    return {
      protectedBranch: asObject(payload) ? payload : null,
      statusCode,
    };
  }

  async listBranches({
    organizationId,
    repositoryId,
    page = 1,
    perPage = 100,
    sort,
    search,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/branches`,
      { query: { page, perPage, sort, search } }
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
    return { branches: list.map(normalizeBranch), statusCode };
  }

  async resolveRepositoryNumericId({ organizationId, repositoryId }) {
    const text = String(repositoryId ?? '').trim();
    if (/^[0-9]+$/.test(text)) {
      return text;
    }
    const { repository } = await this.getRepository({
      organizationId,
      repositoryId: text,
    });
    const id = repository?.id;
    if (!id) {
      throw new YunxiaoApiError(
        `无法从代码库 "${repositoryId}" 获取数字 ID，请直接传 repositoryId 数字。`,
        { code: 'MISSING_REPOSITORY_ID' }
      );
    }
    return String(id);
  }

  async createChangeRequest({
    organizationId,
    repositoryId,
    title,
    sourceBranch,
    targetBranch,
    description,
    sourceProjectId,
    targetProjectId,
    reviewerUserIds,
    workItemIds,
    triggerAIReviewRun = false,
    createFrom = 'WEB',
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    let sourceId = sourceProjectId;
    let targetId = targetProjectId;
    if (sourceId === undefined || targetId === undefined) {
      const numericId = await this.resolveRepositoryNumericId({
        organizationId,
        repositoryId,
      });
      if (sourceId === undefined) {
        sourceId = numericId;
      }
      if (targetId === undefined) {
        targetId = numericId;
      }
    }
    const payload = {
      title,
      sourceBranch,
      targetBranch,
      sourceProjectId: String(sourceId),
      targetProjectId: String(targetId),
      createFrom,
    };
    if (description !== undefined) {
      payload.description = description;
    }
    if (reviewerUserIds !== undefined) {
      payload.reviewerUserIds = reviewerUserIds;
    }
    if (workItemIds !== undefined) {
      payload.workItemIds = workItemIds;
    }
    if (triggerAIReviewRun !== undefined) {
      payload.triggerAIReviewRun = triggerAIReviewRun;
    }
    const { payload: responsePayload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/changeRequests`,
      { body: payload }
    );
    return {
      changeRequest: normalizeChangeRequest(responsePayload),
      statusCode,
    };
  }

  async getChangeRequest({ organizationId, repositoryId, localId }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const id = encodeId(localId, 'localId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/changeRequests/${id}`
    );
    return { changeRequest: normalizeChangeRequest(payload), statusCode };
  }

  async listChangeRequests({
    organizationId,
    repositoryId,
    page = 1,
    perPage = 20,
    state,
    search,
    orderBy,
    sort,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    let projectIds;
    if (repositoryId !== undefined && repositoryId !== null && repositoryId !== '') {
      projectIds = await this.resolveRepositoryNumericId({
        organizationId,
        repositoryId,
      });
    }
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/codeup/organizations/${org}/changeRequests`,
      {
        query: {
          page,
          perPage,
          projectIds,
          state,
          search,
          orderBy,
          sort,
        },
      }
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
    return {
      changeRequests: list.map(normalizeChangeRequest),
      statusCode,
    };
  }

  async mergeChangeRequest({
    organizationId,
    repositoryId,
    localId,
    mergeType = 'no-fast-forward',
    mergeMessage,
    removeSourceBranch = false,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const id = encodeId(localId, 'localId');
    const payload = { mergeType };
    if (mergeMessage !== undefined) {
      payload.mergeMessage = mergeMessage;
    }
    if (removeSourceBranch !== undefined) {
      payload.removeSourceBranch = removeSourceBranch;
    }
    const { payload: responsePayload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/changeRequests/${id}/merge`,
      { body: payload }
    );
    return {
      changeRequest: normalizeChangeRequest(responsePayload),
      statusCode,
    };
  }

  // 提交 MR 评审意见（PASS/NOT_PASS）。保护分支 minimumApproval>=1 时，
  // 合并前必须先有评审通过；平台单身份团队靠 isAllowSelfApproval=true 自审。
  async reviewChangeRequest({
    organizationId,
    repositoryId,
    localId,
    reviewOpinion,
    reviewComment,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const repo = encodeIdOrPath(repositoryId, 'repositoryId');
    const id = encodeId(localId, 'localId');
    const payload = { reviewOpinion };
    if (reviewComment !== undefined) {
      payload.reviewComment = reviewComment;
    }
    const { payload: responsePayload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/codeup/organizations/${org}/repositories/${repo}/changeRequests/${id}/review`,
      { body: payload }
    );
    return {
      result: asObject(responsePayload) ? responsePayload.result ?? responsePayload : responsePayload,
      statusCode,
    };
  }
}

export function createYunxiaoClient(config, options = {}) {
  return new YunxiaoClient(config, options);
}
