function collectErrorText(error) {
  const parts = [error?.code, error?.message, error?.name];
  if (error?.data) {
    try {
      parts.push(JSON.stringify(error.data));
    } catch {
      // ignore non-serializable error payloads
    }
  }
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function isNotFoundText(text) {
  return (
    text.includes('not found') ||
    text.includes('notfound') ||
    text.includes('not exist') ||
    text.includes('notexist') ||
    text.includes('not_exist') ||
    text.includes('does not exist')
  );
}

export function isAlreadyExistsError(error) {
  const text = collectErrorText(error);
  if (isNotFoundText(text)) {
    return false;
  }
  const compact = text.replace(/[\s_-]+/g, '');
  return (
    compact.includes('alreadyexist') ||
    compact.includes('duplicate') ||
    compact.includes('conflict')
  );
}

export function isNamespaceNotFoundError(error) {
  const compact = collectErrorText(error).replace(/[\s_-]+/g, '');
  return compact.includes('namespace') && isNotFoundText(compact);
}

export function toAcrError(error, options = {}) {
  const { autoCreateNamespace = false } = options;
  const message =
    error instanceof Error && error.message ? error.message : String(error);
  const code = error?.code || error?.name || 'AcrApiError';
  const result = {
    success: false,
    code,
    message,
  };

  const requestId =
    error?.requestId ||
    error?.data?.RequestId ||
    error?.data?.requestId ||
    undefined;
  if (requestId) {
    result.requestId = requestId;
  }
  if (error?.statusCode) {
    result.statusCode = error.statusCode;
  }

  if (!autoCreateNamespace && isNamespaceNotFoundError(error)) {
    result.hint =
      '命名空间不存在。请确认 namespace 是否正确，或调用时传入 autoCreateNamespace=true 自动创建。';
  }

  const lowerCode = String(code).toLowerCase();
  const compactCode = String(code).toUpperCase().replace(/[\s_-]+/g, '');

  if (
    compactCode.includes('INSTANCENOTEXIST') ||
    compactCode.includes('INSTANCENOTFOUND')
  ) {
    result.hint =
      result.hint ||
      'ACR 实例 ID 不存在，或实例所在地域与 region 不匹配。';
  }

  if (
    compactCode.includes('AUTHENTICATIONFAILED') ||
    compactCode.includes('INVALIDACCESSKEYID') ||
    compactCode.includes('SIGNATUREDOESNOTMATCH')
  ) {
    result.hint =
      result.hint ||
      '阿里云凭证无效或已过期。请检查 AK/SK、STS Token，或 ACK RRSA 的 RAM 角色与 ServiceAccount 配置。';
  }

  if (
    error?.statusCode === 403 ||
    lowerCode.includes('forbidden') ||
    lowerCode.includes('accessdenied') ||
    compactCode.includes('NOPERMISSION')
  ) {
    result.hint =
      result.hint ||
      '当前 RAM 凭证缺少 ACR 权限，请确认已授予 cr:CreateRepository（自动创建命名空间时还需 cr:CreateNamespace）；修改可见级别还需 cr:GetRepository 与 cr:UpdateRepository。';
  }

  if (
    compactCode.includes('REPONOTEXIST') ||
    compactCode.includes('REPONOTFOUND')
  ) {
    result.hint =
      result.hint ||
      '镜像仓库不存在。请确认 repoName 是否正确（ACR 实例与命名空间由 MCP 环境变量固定）；如需新建，请调用 create_acr_repository。';
  }

  if (compactCode.includes('REPOALREADYEXIST')) {
    result.hint = result.hint || '同名镜像仓库已存在，无需重复创建。';
  }

  return result;
}