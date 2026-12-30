import { readFileSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import YAML from 'yaml';
import { renderTemplate } from './template.js';

const MAX_YAML_BYTES = 1024 * 1024;
// 内置默认流水线模板：mcp/createFlow/nba_app.yaml 是唯一来源，迁入时原样复制到本目录（backend/src/mcp/create-flow/nba_app.yaml）。
// 宿主内按编译产物所在目录定位同目录的模板文件（构建时由 src/mcp/copy-assets.mjs 拷贝到 dist/mcp/create-flow/）。
const BUILTIN_TEMPLATE_PATH = path.join(__dirname, 'nba_app.yaml');
const BUILTIN_TEMPLATE_SOURCE = 'builtin-default-template';
const VARIABLE_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_.-]*\}|\$\[[^\]]+\]/g;
// ${NAME:?message} / ${NAME:?} 是 shell 的「变量必须存在」写法，
// 流水线里常用于引用必须由变量组提供的保密变量。
const REQUIRED_SECRET_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*):\?/g;

export class AppYamlError extends Error {
  constructor(message, code = 'INVALID_APP_YAML', details) {
    super(message);
    this.name = 'AppYamlError';
    this.code = code;
    if (details) {
      this.details = details;
    }
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function requireObject(value, label) {
  if (!isPlainObject(value)) {
    throw new AppYamlError(`${label} 必须是对象。`);
  }
}

function readFileContent(filePath) {
  let stat;
  try {
    stat = statSync(filePath);
  } catch {
    throw new AppYamlError(`无法读取文件: ${filePath}`, 'APP_YAML_NOT_FOUND');
  }
  if (!stat.isFile()) {
    throw new AppYamlError(`路径不是文件: ${filePath}`, 'APP_YAML_NOT_FOUND');
  }
  if (stat.size > MAX_YAML_BYTES) {
    throw new AppYamlError(
      `YAML 文件超过 1 MiB 限制: ${stat.size} bytes`,
      'APP_YAML_TOO_LARGE'
    );
  }
  return readFileSync(filePath, 'utf8');
}

let builtinTemplateCache = null;

/**
 * 加载打包进 MCP 的内置默认模板（nba_app.yaml），并计算内容指纹作为版本锚点。
 * 模板文件是唯一来源，改为任意一格内容都会改变 templateVersion，方便调用方自查骨架版本。
 */
function loadBuiltinTemplate() {
  if (builtinTemplateCache) {
    return builtinTemplateCache;
  }
  let content;
  try {
    content = readFileSync(BUILTIN_TEMPLATE_PATH, 'utf8');
  } catch (error) {
    throw new AppYamlError(
      `无法读取内置默认模板 ${BUILTIN_TEMPLATE_PATH}：${error?.message || String(error)}。请显式传入 appYaml 或 appYamlPath。`,
      'BUILTIN_TEMPLATE_MISSING'
    );
  }
  if (!content.trim()) {
    throw new AppYamlError(
      `内置默认模板 ${BUILTIN_TEMPLATE_PATH} 内容为空。请显式传入 appYaml 或 appYamlPath。`,
      'BUILTIN_TEMPLATE_MISSING'
    );
  }
  builtinTemplateCache = {
    content,
    source: BUILTIN_TEMPLATE_SOURCE,
    templateVersion: createHash('sha256')
      .update(content)
      .digest('hex')
      .slice(0, 12),
  };
  return builtinTemplateCache;
}

export function resolveAppYamlContent(input = {}, env = process.env) {
  const inline = typeof input.appYaml === 'string' ? input.appYaml : '';
  if (inline.trim()) {
    return { content: inline, source: 'inline' };
  }

  const filePath =
    typeof input.appYamlPath === 'string' ? input.appYamlPath.trim() : '';
  if (filePath) {
    const httpMode =
      (env.MCP_TRANSPORT || 'stdio').trim().toLowerCase() === 'http';
    const allowPath =
      (env.ALLOW_APP_YAML_PATH || '').trim().toLowerCase() === 'true';
    if (httpMode && !allowPath) {
      throw new AppYamlError(
        'HTTP 模式下默认禁止读取服务器本地路径。请改用 appYaml 传入内容，或显式设置 ALLOW_APP_YAML_PATH=true。',
        'APP_YAML_PATH_DISABLED'
      );
    }
    return { content: readFileContent(filePath), source: filePath };
  }

  // 未传 appYaml / appYamlPath：回退到内置默认模板（NBA 标准单镜像 + 共享 Ingress + 外部 RDS 形态）。
  return { ...loadBuiltinTemplate() };
}

function parseYaml(content) {
  let document;
  try {
    document = YAML.parseDocument(content, {
      uniqueKeys: true,
      prettyErrors: true,
      maxAliasCount: 100,
    });
  } catch (error) {
    throw new AppYamlError(`YAML 解析失败: ${error.message}`, 'INVALID_APP_YAML');
  }
  if (document.errors && document.errors.length > 0) {
    const message = document.errors.map((item) => item.message).join('; ');
    throw new AppYamlError(`YAML 解析失败: ${message}`, 'INVALID_APP_YAML');
  }
  const parsed = document.toJS();
  if (!isPlainObject(parsed)) {
    throw new AppYamlError('YAML 顶层必须是对象。', 'INVALID_APP_YAML');
  }
  return parsed;
}

function collectVariables(content) {
  const values = new Set();
  for (const match of content.matchAll(VARIABLE_PATTERN)) {
    values.add(match[0]);
  }
  return [...values].sort();
}

export function collectRequiredSecrets(content) {
  const names = new Set();
  for (const match of String(content || '').matchAll(REQUIRED_SECRET_PATTERN)) {
    names.add(match[1]);
  }
  return [...names].sort();
}

export function analyzeAppYaml(content) {
  if (typeof content !== 'string' || !content.trim()) {
    throw new AppYamlError('YAML 内容为空。', 'INVALID_APP_YAML');
  }

  const parsed = parseYaml(content);
  const warnings = [];

  if (!Object.prototype.hasOwnProperty.call(parsed, 'stages')) {
    if (Object.prototype.hasOwnProperty.call(parsed, 'app')) {
      throw new AppYamlError(
        '该 YAML 看起来是应用定义，不包含 Flow 流水线所需的 stages。',
        'NOT_FLOW_YAML'
      );
    }
    throw new AppYamlError(
      'Flow YAML 缺少顶层 stages。',
      'INVALID_APP_YAML'
    );
  }

  const sources = parsed.sources === undefined ? {} : parsed.sources;
  requireObject(sources, 'sources');
  requireObject(parsed.stages, 'stages');

  const sourceSummary = [];
  for (const [key, source] of Object.entries(sources)) {
    requireObject(source, `sources.${key}`);
    sourceSummary.push({
      key,
      type: typeof source.type === 'string' ? source.type : null,
      name: typeof source.name === 'string' ? source.name : null,
      branch: typeof source.branch === 'string' ? source.branch : null,
    });
  }
  if (sourceSummary.length === 0) {
    warnings.push('YAML 未定义 sources，流水线将没有代码源。');
  }

  const stageKeys = Object.keys(parsed.stages);
  if (stageKeys.length === 0) {
    throw new AppYamlError('stages 不能为空。', 'INVALID_APP_YAML');
  }

  const stageSummary = [];
  let jobCount = 0;
  let stepCount = 0;

  for (const [stageKey, stage] of Object.entries(parsed.stages)) {
    requireObject(stage, `stages.${stageKey}`);
    requireObject(stage.jobs, `stages.${stageKey}.jobs`);
    const jobKeys = Object.keys(stage.jobs);
    if (jobKeys.length === 0) {
      throw new AppYamlError(
        `stages.${stageKey}.jobs 不能为空。`,
        'INVALID_APP_YAML'
      );
    }

    const jobs = [];
    for (const [jobKey, job] of Object.entries(stage.jobs)) {
      jobCount += 1;
      requireObject(job, `stages.${stageKey}.jobs.${jobKey}`);
      if (job.runsOn !== undefined) {
        requireObject(
          job.runsOn,
          `stages.${stageKey}.jobs.${jobKey}.runsOn`
        );
      }
      requireObject(
        job.steps,
        `stages.${stageKey}.jobs.${jobKey}.steps`
      );
      const stepKeys = Object.keys(job.steps);
      if (stepKeys.length === 0) {
        throw new AppYamlError(
          `stages.${stageKey}.jobs.${jobKey}.steps 不能为空。`,
          'INVALID_APP_YAML'
        );
      }

      const steps = [];
      for (const [stepKey, step] of Object.entries(job.steps)) {
        stepCount += 1;
        requireObject(
          step,
          `stages.${stageKey}.jobs.${jobKey}.steps.${stepKey}`
        );
        if (typeof step.step !== 'string' || !step.step.trim()) {
          throw new AppYamlError(
            `stages.${stageKey}.jobs.${jobKey}.steps.${stepKey}.step 必须是非空字符串。`,
            'INVALID_APP_YAML'
          );
        }
        if (step.with !== undefined) {
          requireObject(
            step.with,
            `stages.${stageKey}.jobs.${jobKey}.steps.${stepKey}.with`
          );
        }
        steps.push({
          key: stepKey,
          step: step.step,
          name: typeof step.name === 'string' ? step.name : null,
          withKeys: isPlainObject(step.with) ? Object.keys(step.with) : [],
        });
      }

      jobs.push({
        key: jobKey,
        name: typeof job.name === 'string' ? job.name : null,
        stepCount: steps.length,
        steps,
      });
    }

    stageSummary.push({
      key: stageKey,
      name: typeof stage.name === 'string' ? stage.name : null,
      jobCount: jobs.length,
      jobs,
    });
  }

  const variables = collectVariables(content);
  if (variables.length > 0) {
    warnings.push(
      `YAML 中包含 ${variables.length} 个流水线变量引用，创建后由云效在运行时解析。`
    );
  }
  const requiredSecrets = collectRequiredSecrets(content);
  if (content.includes('RDS_PG_PASSWORD')) {
    warnings.push(
      '部署阶段读取流水线保密变量 RDS_PG_PASSWORD（外部 RDS for PostgreSQL 实例密码），创建成功后需在云效流水线的「变量与缓存」中配置该变量。'
    );
  }
  const otherSecrets = requiredSecrets.filter(
    (name) => name !== 'RDS_PG_PASSWORD'
  );
  if (otherSecrets.length > 0) {
    warnings.push(
      `部署脚本要求以下变量必须存在（\${NAME:?} 写法）：${otherSecrets.join(
        '、'
      )}；创建成功后需通过流水线变量或变量组提供。`
    );
  }

  return {
    valid: true,
    requiredSecrets,
    summary: {
      sourceCount: sourceSummary.length,
      stageCount: stageSummary.length,
      jobCount,
      stepCount,
      sources: sourceSummary,
      stages: stageSummary,
      variables,
    },
    warnings,
  };
}


/**
 * 首次部署防护：KubectlApply.useReplace=true 走 kubectl replace，
 * 目标 namespace / 资源不存在时必然 NotFound。统一降级为 apply（false），
 * 幂等且兼容首次部署；返回修正后的内容与告警。
 */
export function normalizeKubectlApplyUseReplace(content) {
  const doc = YAML.parseDocument(content, {
    uniqueKeys: true,
    prettyErrors: true,
    maxAliasCount: 100,
  });
  const warnings = [];
  let changed = false;
  const stages = doc.get('stages');
  if (stages && Array.isArray(stages.items)) {
    for (const stagePair of stages.items) {
      const jobs = stagePair.value?.get?.('jobs');
      if (!jobs || !Array.isArray(jobs.items)) continue;
      for (const jobPair of jobs.items) {
        const steps = jobPair.value?.get?.('steps');
        if (!steps || !Array.isArray(steps.items)) continue;
        for (const stepPair of steps.items) {
          const step = stepPair.value;
          if (step?.get?.('step') !== 'KubectlApply') continue;
          const withMap = step.get('with');
          if (withMap?.get?.('useReplace') === true) {
            withMap.set('useReplace', false);
            changed = true;
            warnings.push(
              `KubectlApply(${stepPair.key?.value ?? '?'}) 的 useReplace=true 已自动改为 false：replace 在首次部署（namespace / 资源不存在）时会 NotFound，apply 幂等且兼容首次部署。`
            );
          }
        }
      }
    }
  }
  return { content: changed ? doc.toString() : content, changed, warnings };
}

export function analyzeAppYamlInput(input, env = process.env) {
  const { content, source, templateVersion } = resolveAppYamlContent(input, env);
  const rendered = renderTemplate(content, input.variables);
  const normalized = normalizeKubectlApplyUseReplace(rendered.content);
  const result = analyzeAppYaml(normalized.content);
  if (normalized.warnings.length) {
    result.warnings = [...normalized.warnings, ...(result.warnings || [])];
  }
  if (rendered.ignoredVariables?.length) {
    result.warnings = [
      `以下模板变量已废弃并被忽略：${rendered.ignoredVariables.join(
        '、'
      )}。对外入口已改为共享 Ingress（Host 路由），流水线会自动生成 Ingress 清单，无需再传节点 IP 和 NodePort。`,
      ...result.warnings,
    ];
  }
  return {
    ...result,
    content: normalized.content,
    source,
    templateVersion,
    templateVariables: rendered.templateVariables,
    resolvedVariables: rendered.variables,
    ignoredVariables: rendered.ignoredVariables,
  };
}