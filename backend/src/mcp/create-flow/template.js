import YAML from 'yaml';

const PLACEHOLDER_PATTERN = /\{\{\s*vars\.([A-Za-z0-9_.-]+)\s*\}\}/g;
const DEFAULT_VARIABLES = Object.freeze({
  'app.branch': 'main',
  'build.namespace': 'nba',
  'deploy.namespace': 'nba',
});
const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f]/;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const NAMESPACE_PATTERN = /^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
const IMAGE_NAME_PATTERN = /^[a-z0-9]+([._-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/;
const IMAGE_PLACEHOLDER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
const HOSTNAME_PATTERN =
  /^([a-z0-9]([-a-z0-9]*[a-z0-9])?\.)+[a-z0-9]([-a-z0-9]*[a-z0-9])?$/;
// 旧版模板用节点 IP + NodePort 作为外部入口；新模板改用共享 Ingress（Host 路由）。
// 仍然接受这两个变量名以避免老调用方直接报错，但不再参与渲染，只返回 ignoredVariables。
const LEGACY_VARIABLES = new Set([
  'deploy.externalIp',
  'deploy.externalPort',
]);

export class TemplateError extends Error {
  constructor(message, code = 'INVALID_TEMPLATE_VARIABLE', details) {
    super(message);
    this.name = 'TemplateError';
    this.code = code;
    if (details) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function normalizeVariables(variables) {
  if (variables === undefined || variables === null) {
    return {};
  }
  if (!isPlainObject(variables)) {
    throw new TemplateError(
      'variables 必须是对象。',
      'INVALID_TEMPLATE_VARIABLE'
    );
  }
  const normalized = {};
  for (const [key, value] of Object.entries(variables)) {
    if (typeof value === 'object' || value === null) {
      throw new TemplateError(
        `模板变量 ${key} 必须是字符串、数字或布尔值。`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: key }
      );
    }
    normalized[key] = String(value);
  }
  return normalized;
}

function validateEndpoint(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new TemplateError(
      `app.endpoint 不是合法的 Git 地址: ${value}`,
      'INVALID_TEMPLATE_VARIABLE',
      { variable: 'app.endpoint' }
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TemplateError(
      `app.endpoint 仅支持 http/https 协议: ${value}`,
      'INVALID_TEMPLATE_VARIABLE',
      { variable: 'app.endpoint' }
    );
  }
  if (url.username || url.password) {
    throw new TemplateError(
      'app.endpoint 不能包含用户名或密码。',
      'INVALID_TEMPLATE_VARIABLE',
      { variable: 'app.endpoint' }
    );
  }
}

function validateBranch(value) {
  const invalid =
    value.startsWith('/') ||
    value.endsWith('/') ||
    value.includes('..') ||
    value.includes('//') ||
    /[\s~^:?*[\\]/.test(value);
  if (!invalid) {
    return;
  }
  throw new TemplateError(
    `app.branch 不是合法的 Git 分支名: ${value}`,
    'INVALID_TEMPLATE_VARIABLE',
    { variable: 'app.branch' }
  );
}

function validateHostname(value) {
  const labels = value.split('.');
  const invalid =
    value.length > 253 ||
    !HOSTNAME_PATTERN.test(value) ||
    labels.some((label) => label.length === 0 || label.length > 63);
  if (!invalid) {
    return;
  }
  throw new TemplateError(
    `deploy.ingressHost 不是合法的域名（仅小写字母、数字、点和短横线，如 simple-ledger.example.com）: ${value}`,
    'INVALID_TEMPLATE_VARIABLE',
    { variable: 'deploy.ingressHost' }
  );
}

function validateVariable(name, value) {
  if (!value.trim()) {
    throw new TemplateError(
      `模板变量 ${name} 不能为空。`,
      'INVALID_TEMPLATE_VARIABLE',
      { variable: name }
    );
  }
  if (CONTROL_CHARACTER_PATTERN.test(value)) {
    throw new TemplateError(
      `模板变量 ${name} 不能包含控制字符或换行。`,
      'INVALID_TEMPLATE_VARIABLE',
      { variable: name }
    );
  }

  if (name === 'app.endpoint') {
    validateEndpoint(value);
  } else if (name === 'app.branch') {
    validateBranch(value);
  } else if (name === 'app.name') {
    if (!NAME_PATTERN.test(value)) {
      throw new TemplateError(
        `app.name 只允许字母、数字、点、下划线和短横线: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  } else if (name === 'deploy.namespace') {
    if (!NAMESPACE_PATTERN.test(value) || value.length > 63) {
      throw new TemplateError(
        `deploy.namespace 不是合法的 Kubernetes 命名空间: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  } else if (name === 'deploy.secretName' || name === 'deploy.serviceName') {
    if (!NAMESPACE_PATTERN.test(value) || value.length > 63) {
      throw new TemplateError(
        `${name} 不是合法的 Kubernetes 资源名称: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  } else if (name === 'deploy.imagePlaceholder') {
    if (!IMAGE_PLACEHOLDER_PATTERN.test(value) || value.length > 63) {
      throw new TemplateError(
        `deploy.imagePlaceholder 不是合法的镜像占位符（如 REPLACE_WITH_APP_IMAGE）: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  } else if (name === 'deploy.ingressHost') {
    validateHostname(value);
  } else if (name === 'build.namespace') {
    if (!NAMESPACE_PATTERN.test(value)) {
      throw new TemplateError(
        `build.namespace 不是合法的 ACR 命名空间: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  } else if (name === 'build.dockerRegistry') {
    if (!IMAGE_NAME_PATTERN.test(value)) {
      throw new TemplateError(
        `${name} 不是合法的镜像仓库名称: ${value}`,
        'INVALID_TEMPLATE_VARIABLE',
        { variable: name }
      );
    }
  }
}

export function collectTemplateVariables(content) {
  if (typeof content !== 'string') {
    return [];
  }
  const variables = new Set();
  for (const match of content.matchAll(PLACEHOLDER_PATTERN)) {
    variables.add(match[1]);
  }
  return [...variables].sort();
}

function replacePlaceholders(text, values) {
  return text.replace(PLACEHOLDER_PATTERN, (_match, name) => values[name]);
}

export function renderTemplate(content, variables) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new TemplateError('YAML 内容为空。', 'INVALID_TEMPLATE_YAML');
  }

  const templateVariables = collectTemplateVariables(content);
  const values = normalizeVariables(variables);
  const ignoredVariables = Object.keys(values)
    .filter(
      (name) => LEGACY_VARIABLES.has(name) && !templateVariables.includes(name)
    )
    .sort();
  const unknown = Object.keys(values)
    .filter(
      (name) => !templateVariables.includes(name) && !LEGACY_VARIABLES.has(name)
    )
    .sort();
  if (unknown.length > 0) {
    throw new TemplateError(
      `存在模板中未声明的变量: ${unknown.join(', ')}`,
      'TEMPLATE_VARIABLE_UNKNOWN',
      { unknown }
    );
  }

  if (templateVariables.length === 0) {
    return { content, templateVariables, variables: {}, ignoredVariables };
  }

  const defaults = Object.fromEntries(
    Object.entries(DEFAULT_VARIABLES).filter(([name]) =>
      templateVariables.includes(name)
    )
  );
  const resolvedValues = { ...defaults, ...values };

  // 应用默认用 <namespace>.example.com 作为共享 Ingress 的 Host：
  // 每个应用一个独立命名空间，天然唯一；只有显式传入时才覆盖。
  if (
    templateVariables.includes('deploy.ingressHost') &&
    !String(resolvedValues['deploy.ingressHost'] ?? '').trim()
  ) {
    const namespace = String(
      resolvedValues['deploy.namespace'] || 'nba'
    ).trim();
    resolvedValues['deploy.ingressHost'] = `${namespace}.example.com`;
  }
  const missing = templateVariables.filter(
    (name) =>
      resolvedValues[name] === undefined || !resolvedValues[name].trim()
  );
  if (missing.length > 0) {
    throw new TemplateError(
      `缺少模板变量: ${missing.join(', ')}`,
      'TEMPLATE_VARIABLE_MISSING',
      { missing }
    );
  }

  for (const name of templateVariables) {
    validateVariable(name, resolvedValues[name]);
  }

  let document;
  try {
    document = YAML.parseDocument(content, {
      uniqueKeys: true,
      prettyErrors: true,
      maxAliasCount: 100,
    });
  } catch (error) {
    throw new TemplateError(
      `模板 YAML 解析失败: ${error.message}`,
      'INVALID_TEMPLATE_YAML'
    );
  }
  if (document.errors && document.errors.length > 0) {
    throw new TemplateError(
      `模板 YAML 解析失败: ${document.errors
        .map((item) => item.message)
        .join('; ')}`,
      'INVALID_TEMPLATE_YAML'
    );
  }

  YAML.visit(document, {
    Scalar(_key, node) {
      if (typeof node.value === 'string' && node.value.includes('{{')) {
        node.value = replacePlaceholders(node.value, resolvedValues);
      }
    },
  });

  const rendered = document.toString();
  const unresolved = collectTemplateVariables(rendered);
  if (unresolved.length > 0) {
    throw new TemplateError(
      `存在未解析的模板变量: ${unresolved.join(', ')}`,
      'UNRESOLVED_TEMPLATE_VARIABLE',
      { unresolved }
    );
  }

  return {
    content: rendered,
    templateVariables,
    variables: Object.fromEntries(
      templateVariables.map((name) => [name, resolvedValues[name]])
    ),
    ignoredVariables,
  };
}