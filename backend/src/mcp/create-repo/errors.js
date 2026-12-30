export class YunxiaoApiError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'YunxiaoApiError';
    this.code = options.code || 'YUNXIAO_API_ERROR';
    this.statusCode = options.statusCode;
    this.requestId = options.requestId;
    if (options.body !== undefined) {
      this.body = options.body;
    }
  }
}

export class RepositoryArgumentError extends Error {
  constructor(message, code = 'INVALID_ARGUMENT', details) {
    super(message);
    this.name = 'RepositoryArgumentError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

function asObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickMessage(payload, fallback) {
  if (!asObject(payload)) {
    return fallback;
  }
  return (
    payload.errorDescription ||
    payload.errorMessage ||
    payload.message ||
    payload.msg ||
    payload.error ||
    fallback
  );
}

function isConflict(error) {
  return (
    error.statusCode === 409 ||
    error.code === 'SYSTEM_CONFLICT_ERROR' ||
    /已存在同名代码库/.test(error.message || '')
  );
}

export function toMcpError(error) {
  if (error?.name === 'RepositoryArgumentError') {
    const result = {
      success: false,
      code: error.code,
      message: error.message,
    };
    if (error.details !== undefined) {
      result.details = error.details;
    }
    return result;
  }

  if (error?.name === 'YunxiaoApiError') {
    const result = {
      success: false,
      code: error.code,
      message: error.message,
    };
    if (error.statusCode) {
      result.statusCode = error.statusCode;
    }
    if (error.requestId) {
      result.requestId = error.requestId;
    }

    if (
      error.statusCode === 403 &&
      /组管控|空间下直接创建/.test(error.message || '')
    ) {
      result.hint =
        '企业已开启代码组管控，不能直接在组织空间下创建代码库。请指定 namespacePath，或配置 YUNXIAO_DEFAULT_NAMESPACE_PATH；可调用 list_codeup_groups 查看可用代码组。';
    } else if (error.statusCode === 401 || error.statusCode === 403) {
      result.hint =
        '云效访问凭证无效、已过期或权限不足，请检查 AgentCore 凭证 GIT_PAT 是否具备 Codeup 代码库创建权限。';
    } else if (isConflict(error)) {
      result.hint =
        '企业内已存在同名代码库（可能包括无权限查看的私有库）。请更换 name 或 path，或先确认已有代码库。';
    } else if (error.statusCode === 404) {
      result.hint =
        '云效组织、代码组或代码库不存在，请检查 organizationId / namespaceId / repositoryId。';
    } else if (error.statusCode === 400) {
      result.hint =
        '请求参数未被云效接受，请根据 message 检查 name、path、visibility 与代码组。';
    } else if (error.code === 'YUNXIAO_TIMEOUT') {
      result.hint = '云效 API 请求超时，请稍后重试或增大 YUNXIAO_API_TIMEOUT_MS。';
    } else if (error.code === 'YUNXIAO_NETWORK_ERROR') {
      result.hint = '无法连接云效 OpenAPI，请检查部署环境到 openapi-rdc.aliyuncs.com 的网络。';
    }
    return result;
  }

  return {
    success: false,
    code: error?.code || error?.name || 'UNKNOWN_ERROR',
    message: error instanceof Error ? error.message : String(error),
  };
}

export { asObject, pickMessage };