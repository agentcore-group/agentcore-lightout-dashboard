import { RepositoryArgumentError } from './errors.js';

const VISIBILITIES = new Set(['private', 'internal']);
const README_TYPES = new Set(['EMPTY', 'USER_GUIDE']);
const PATH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export function deriveRepositoryPath(name) {
  const text = String(name ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  return text
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/[._-]{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '')
    .slice(0, 100);
}

export function resolveRepositoryPath(name, explicitPath) {
  const path = String(explicitPath ?? '').trim() || deriveRepositoryPath(name);
  if (!path) {
    throw new RepositoryArgumentError(
      `无法从名称 "${name}" 推导出合法的代码库路径，请显式传入 path。`,
      'INVALID_REPOSITORY_PATH'
    );
  }
  if (!PATH_PATTERN.test(path)) {
    throw new RepositoryArgumentError(
      `代码库路径 "${path}" 不合法。path 只允许字母、数字、点、下划线和短横线，且必须以字母或数字开头，最长 100 个字符。`,
      'INVALID_REPOSITORY_PATH'
    );
  }
  return path;
}

export function validateVisibility(value) {
  const visibility = String(value ?? 'private').trim();
  if (!VISIBILITIES.has(visibility)) {
    throw new RepositoryArgumentError(
      `visibility 仅支持 private 或 internal，收到 "${value}"。`,
      'INVALID_VISIBILITY'
    );
  }
  return visibility;
}

export function validateReadMeType(value) {
  if (value === undefined || value === null || value === '') {
    return undefined;
  }
  const readMeType = String(value).trim().toUpperCase();
  if (!README_TYPES.has(readMeType)) {
    throw new RepositoryArgumentError(
      `readMeType 仅支持 EMPTY 或 USER_GUIDE，收到 "${value}"。`,
      'INVALID_README_TYPE'
    );
  }
  return readMeType;
}

export function buildCreateRepositoryBody(args, path) {
  const body = {
    name: String(args.name).trim(),
    path,
    visibility: validateVisibility(args.visibility),
  };

  if (args.description !== undefined) {
    body.description = String(args.description);
  }
  if (args.namespaceId !== undefined && args.namespaceId !== null) {
    const namespaceId = Number.parseInt(String(args.namespaceId), 10);
    if (!Number.isInteger(namespaceId) || namespaceId <= 0) {
      throw new RepositoryArgumentError(
        `namespaceId 必须是正整数，收到 "${args.namespaceId}"。`,
        'INVALID_NAMESPACE_ID'
      );
    }
    body.namespaceId = namespaceId;
  }
  const readMeType = validateReadMeType(args.readMeType);
  if (readMeType) {
    body.readMeType = readMeType;
  }
  if (Array.isArray(args.repositoryTags) && args.repositoryTags.length > 0) {
    const tags = args.repositoryTags
      .map((tag) => String(tag).trim())
      .filter(Boolean);
    if (tags.length > 20) {
      throw new RepositoryArgumentError(
        'repositoryTags 最多支持 20 个标签。',
        'INVALID_REPOSITORY_TAGS'
      );
    }
    if (tags.some((tag) => tag.length > 50)) {
      throw new RepositoryArgumentError(
        '每个 repositoryTag 最长 50 个字符。',
        'INVALID_REPOSITORY_TAGS'
      );
    }
    if (tags.length > 0) {
      body.repositoryTags = tags;
    }
  }
  if (args.templateProject) {
    body.templateProject = args.templateProject;
  }

  return body;
}

export function buildAuthenticatedCloneUrl(httpUrlToRepo, gitUser) {
  if (!httpUrlToRepo || !gitUser) {
    return null;
  }
  const url = new URL(httpUrlToRepo);
  url.username = gitUser;
  return url.toString().replace(/\/$/, '');
}

export function summarizeRepository(repository, options = {}) {
  if (!repository || typeof repository !== 'object') {
    return null;
  }
  const httpUrlToRepo = repository.httpUrlToRepo || null;
  return {
    repositoryId: repository.id ?? null,
    name: repository.name ?? null,
    path: repository.path ?? null,
    pathWithNamespace: repository.pathWithNamespace ?? null,
    nameWithNamespace: repository.nameWithNamespace ?? null,
    namespaceId: repository.namespaceId ?? null,
    visibility: repository.visibility ?? null,
    description: repository.description ?? null,
    defaultBranch: repository.defaultBranch ?? null,
    archived: repository.archived ?? null,
    createdAt: repository.createdAt ?? null,
    updatedAt: repository.updatedAt ?? null,
    webUrl: repository.webUrl ?? null,
    httpUrlToRepo,
    sshUrlToRepo: repository.sshUrlToRepo ?? null,
    authenticatedCloneUrl: buildAuthenticatedCloneUrl(
      httpUrlToRepo,
      options.gitUser
    ),
    organizationId: options.organizationId || null,
  };
}

export function summarizeNamespace(namespace) {
  if (!namespace || typeof namespace !== 'object') {
    return null;
  }
  return {
    namespaceId: namespace.id ?? null,
    name: namespace.name ?? null,
    path: namespace.path ?? null,
    fullPath: namespace.fullPath ?? null,
    pathWithNamespace: namespace.pathWithNamespace ?? null,
    parentId: namespace.parentId ?? null,
    kind: namespace.kind ?? null,
    visibility: namespace.visibility ?? null,
    webUrl: namespace.webUrl ?? null,
  };
}