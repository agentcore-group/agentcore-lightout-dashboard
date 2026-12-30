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

function asObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function pickMessage(payload, fallback) {
  if (!asObject(payload)) {
    return fallback;
  }
  return (
    payload.errorMessage ||
    payload.message ||
    payload.msg ||
    payload.error ||
    fallback
  );
}

export function toMcpError(error) {
  if (error?.name === 'TemplateError') {
    const result = {
      success: false,
      code: error.code || 'INVALID_TEMPLATE_VARIABLE',
      message: error.message,
    };
    if (error.details) {
      result.details = error.details;
    }
    if (error.code === 'TEMPLATE_VARIABLE_MISSING') {
      result.hint =
        'Provide the missing variables listed in details.missing via the `variables` argument. When appYaml is omitted the server built-in default template is used, so only app-level variables are required.';
    } else if (error.code === 'TEMPLATE_VARIABLE_UNKNOWN') {
      result.hint =
        'variables contains names not declared in the template (see details.unknown); check spelling or remove them.';
    }
    return result;
  }

  if (error?.name === 'AppYamlError') {
    const result = {
      success: false,
      code: error.code,
      message: error.message,
    };
    if (error.details) {
      result.details = error.details;
    }
    return result;
  }

  if (error?.name === 'K8sError') {
    const result = {
      success: false,
      code: error.code,
      message: error.message,
    };
    if (error.details) {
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
    if (error.body !== undefined) {
      result.details = error.body;
    }
    if (error.statusCode === 401 || error.statusCode === 403) {
      result.hint =
        '云效访问令牌无效、已过期或缺少流水线创建权限，请检查 YUNXIAO_ACCESS_TOKEN。';
    } else if (error.statusCode === 404) {
      result.hint = '云效组织或流水线不存在，请检查 organizationId / pipelineId。';
    } else if (error.statusCode === 400) {
      result.hint = '请求参数或 Flow YAML 未被云效接受，请根据 message 修正后重试。';
    }
    if (error.code === 'YUNXIAO_NETWORK_ERROR' || error.code === 'YUNXIAO_TIMEOUT') {
      result.hint =
        'Yunxiao API is unreachable or timed out. The MCP server may be rolling out or the network is down; retry shortly. This is not a tool-argument problem.';
    }
    return result;
  }

  const fallback = {
    success: false,
    code: error?.code || error?.name || 'UNKNOWN_ERROR',
    message: error instanceof Error ? error.message : String(error),
  };
  if (fallback.code === 'MISSING_YUNXIAO_TOKEN' || fallback.code === 'MISSING_ORGANIZATION_ID') {
    fallback.hint =
      'Server-side configuration is missing (Yunxiao token or organization). Tool arguments cannot fix this; report it to the platform admin.';
  } else if (fallback.code === 'UNKNOWN_ERROR') {
    fallback.hint =
      'Unclassified error. Check the message and the tool inputSchema; if it persists, report it with the full message to the platform admin.';
  }
  return fallback;
}

export { asObject, pickMessage };
