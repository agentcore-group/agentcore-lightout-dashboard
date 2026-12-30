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

function normalizeVariableGroup(raw) {
  const data = asObject(raw) ? raw : {};
  const variables = Array.isArray(data.variables) ? data.variables : [];
  const relatedPipelines = Array.isArray(data.relatedPipelines)
    ? data.relatedPipelines
    : [];
  return {
    id: data.id ?? null,
    name: data.name ?? null,
    description: data.description ?? null,
    updateTime: data.updateTime ?? null,
    variables: variables.map((item) => ({
      name: item?.name ?? null,
      isEncrypted: Boolean(item?.isEncrypted),
    })),
    relatedPipelines: relatedPipelines.map((item) => ({
      id: item?.id ?? null,
      name: item?.name ?? null,
    })),
  };
}

function extractVariableGroupId(payload) {
  if (typeof payload === 'number') {
    return payload;
  }
  if (typeof payload === 'string' && /^[0-9]+$/.test(payload.trim())) {
    return Number(payload.trim());
  }
  const data = asObject(payload?.data) ? payload.data : payload;
  const value = data?.id ?? data?.variableGroupId ?? null;
  return typeof value === 'string' && /^[0-9]+$/.test(value) ? Number(value) : value;
}

function normalizeJob(job) {
  const data = asObject(job) ? job : {};
  return {
    id: data.id ?? null,
    name: data.name ?? null,
    status: data.status ?? null,
    startTime: data.startTime ?? null,
    endTime: data.endTime ?? null,
    jobSign: data.jobSign ?? null,
  };
}

function normalizeStage(stage) {
  const data = asObject(stage) ? stage : {};
  const info = asObject(data.stageInfo) ? data.stageInfo : data;
  const jobs = Array.isArray(info.jobs) ? info.jobs : [];
  return {
    name: info.name ?? data.name ?? null,
    status: info.status ?? null,
    startTime: info.startTime ?? null,
    endTime: info.endTime ?? null,
    jobs: jobs.map(normalizeJob),
  };
}

function extractSourceCommit(data) {
  const candidates = [data?.params];
  for (const stage of Array.isArray(data?.stages) ? data.stages : []) {
    const info = asObject(stage?.stageInfo) ? stage.stageInfo : stage;
    for (const job of Array.isArray(info?.jobs) ? info.jobs : []) {
      candidates.push(job?.params);
    }
  }
  for (const candidate of candidates) {
    if (!candidate) {
      continue;
    }
    let parsed = candidate;
    if (typeof candidate === 'string') {
      try {
        parsed = JSON.parse(candidate);
      } catch {
        continue;
      }
    }
    if (!asObject(parsed)) {
      continue;
    }
    for (const key of [
      'CI_COMMIT_SHA',
      'CI_COMMIT_SHA_1',
      'CI_COMMIT_ID',
      'CI_COMMIT_ID_1',
    ]) {
      if (parsed[key]) {
        return String(parsed[key]);
      }
    }
  }
  return null;
}

function normalizePipelineRun(payload) {
  const data = asObject(payload?.data) ? payload.data : payload;
  const stages = Array.isArray(data?.stages) ? data.stages : [];
  return {
    pipelineId: data?.pipelineId ?? null,
    pipelineRunId: data?.pipelineRunId ?? data?.id ?? null,
    status: data?.status ?? null,
    triggerMode: data?.triggerMode ?? null,
    sourceCommit: extractSourceCommit(data),
    createTime: data?.createTime ?? null,
    updateTime: data?.updateTime ?? null,
    stages: stages.map(normalizeStage),
  };
}

function toNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  const text = String(value ?? '').trim();
  if (/^[0-9]+$/.test(text)) {
    return Number(text);
  }
  return null;
}

export class YunxiaoClient {
  constructor(config, options = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.baseUrl = normalizeBaseUrl(
      options.baseUrl || config.baseUrl || 'https://openapi-rdc.aliyuncs.com'
    );
    // Region 版（标准版）用组织专属域名，路径里不能带 /organizations/{org}（会 404）；
    // 统一在 request() 收口重写，调用点保持中心版写法不变。
    this.apiStyle = options.apiStyle || config.apiStyle || resolveApiStyle(this.baseUrl);
    this.token = config.token;
    this.timeoutMs = config.timeoutMs || 30000;
  }

  async request(method, path, body, options = {}) {
    if (typeof this.fetchImpl !== 'function') {
      throw new YunxiaoApiError('当前 Node.js 环境不支持 fetch。', {
        code: 'FETCH_UNAVAILABLE',
      });
    }

    const requestPath = applyApiStyle(path, this.apiStyle);
    const url = `${this.baseUrl}${requestPath}`;
    const headers = {
      'x-yunxiao-token': this.token,
      accept: 'application/json',
    };
    let payloadBody;
    if (body !== undefined) {
      if (options.contentType === 'application/x-www-form-urlencoded') {
        headers['content-type'] = 'application/x-www-form-urlencoded';
        payloadBody = body instanceof URLSearchParams ? body.toString() : String(body);
      } else {
        headers['content-type'] = 'application/json';
        payloadBody = JSON.stringify(body);
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        body: payloadBody,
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
        pickMessage(
          errorPayload,
          `云效 API 返回 HTTP ${response.status}`
        ),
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
      throw new YunxiaoApiError(
        pickMessage(payload, '云效 API 返回错误。'),
        {
          statusCode: response.status,
          code: payload.errorCode,
          requestId: payload.requestId || payload.requestid,
          body: payload,
        }
      );
    }

    if (asObject(payload) && payload.success === false) {
      throw new YunxiaoApiError(
        pickMessage(payload, '云效 API 调用失败。'),
        {
          statusCode: response.status,
          code: payload.code || payload.errorCode || 'YUNXIAO_API_FAILED',
          requestId: payload.requestId || payload.requestid,
          body: payload,
        }
      );
    }

    return { payload, statusCode: response.status };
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

  // 服务连接列表（只读）。Flow YAML 三个关联字段用的是 uuid，不是数字 id。
  async listServiceConnections({ organizationId, serviceConnectionType }) {
    const org = encodeId(organizationId, 'organizationId');
    const query = new URLSearchParams({ serviceConnectionType });
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/serviceConnections?${query.toString()}`
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
    return {
      serviceConnections: list.map((item) => ({
        id: item?.id ?? null,
        uuid: String(item?.uuid ?? item?.serviceConnectionId ?? '').trim(),
        name: item?.name ?? item?.serviceConnectionName ?? null,
        type: item?.serviceConnectionType ?? serviceConnectionType,
      })),
      statusCode,
    };
  }

  async createPipeline({ organizationId, name, content }) {
    const org = encodeId(organizationId, 'organizationId');
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/flow/organizations/${org}/pipelines`,
      { content, name }
    );
    const data = asObject(payload?.data) ? payload.data : payload;
    let pipelineId = null;
    if (
      typeof payload === 'number' ||
      (typeof payload === 'string' && /^[0-9]+$/.test(payload.trim()))
    ) {
      pipelineId = Number(payload);
    } else {
      pipelineId =
        data?.pipelineId ??
        data?.id ??
        payload?.pipelineId ??
        payload?.id ??
        null;
    }
    return {
      pipelineId,
      name: data?.name ?? payload?.name ?? name,
      organizationId,
      statusCode,
      response: payload,
    };
  }

  /**
   * 给流水线关联变量组。
   * 官方 oapi：POST /oapi/v1/flow[/organizations/{org}]/pipelines/{id}/pipelineObjRel/add
   * 中心版与 Region 版都支持，因此不再依赖 AK 签名的 devops.aliyuncs.com。
   */
  async addPipelineRelations({
    organizationId,
    pipelineId,
    relObjectIds,
    relObjectType = 'VARIABLE_GROUP',
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const ids = (Array.isArray(relObjectIds) ? relObjectIds : [relObjectIds])
      .map((value) => String(value ?? '').trim())
      .filter((value) => value.length > 0);
    if (ids.length === 0) {
      throw new YunxiaoApiError('缺少要关联的资源 id（relObjectIds）。', {
        code: 'INVALID_ARGUMENT',
        statusCode: 400,
      });
    }
    const query = new URLSearchParams({
      relObjectType,
      relObjectIds: ids.join(','),
    });
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/pipelineObjRel/add?${query.toString()}`,
      undefined
    );
    return { relObjectIds: ids, relObjectType, statusCode, response: payload };
  }

  /** 回查流水线已关联的变量组：GET .../pipelines/{id}/pipelineObjRel/VARIABLE_GROUP/list */
  async listPipelineRelations({
    organizationId,
    pipelineId,
    relObjectType = 'VARIABLE_GROUP',
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const type = encodeId(relObjectType, 'relObjectType');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/pipelineObjRel/${type}/list`,
      undefined
    );
    const raw = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : Array.isArray(payload?.relations)
          ? payload.relations
          : [];
    const relations = raw
      .map((item) => ({
        id: String(
          item?.relObjectId ??
            item?.refObjectId ??
            item?.variableGroupId ??
            item?.id ??
            ''
        ),
        type: item?.relObjectType ?? relObjectType,
      }))
      .filter((relation) => relation.id.length > 0);
    return { relations, statusCode, response: payload };
  }

  async listVariableGroups({ organizationId }) {
    const org = encodeId(organizationId, 'organizationId');
    const { payload } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/variableGroups`
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
    return list.map(normalizeVariableGroup);
  }

  async getVariableGroup({ organizationId, variableGroupId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(variableGroupId, 'variableGroupId');
    const { payload } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/variableGroups/${id}`
    );
    return normalizeVariableGroup(asObject(payload?.data) ? payload.data : payload);
  }

  async createVariableGroup({ organizationId, name, description, variables }) {
    const org = encodeId(organizationId, 'organizationId');
    const body = new URLSearchParams();
    body.set('name', name);
    if (description) {
      body.set('description', description);
    }
    body.set('variables', JSON.stringify(variables));
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/flow/organizations/${org}/variableGroups`,
      body,
      { contentType: 'application/x-www-form-urlencoded' }
    );
    return {
      variableGroupId: extractVariableGroupId(payload),
      statusCode,
      response: payload,
    };
  }

  async updateVariableGroup({ organizationId, variableGroupId, name, description, variables }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(variableGroupId, 'variableGroupId');
    const body = new URLSearchParams();
    body.set('name', name);
    if (description) {
      body.set('description', description);
    }
    body.set('variables', JSON.stringify(variables));
    const { payload, statusCode } = await this.request(
      'PUT',
      `/oapi/v1/flow/organizations/${org}/variableGroups/${id}`,
      body,
      { contentType: 'application/x-www-form-urlencoded' }
    );
    return { variableGroupId, statusCode, response: payload };
  }

  async getPipeline({ organizationId, pipelineId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}`
    );
    const data = asObject(payload?.data) ? payload.data : payload;
    return {
      pipelineId: data?.id ?? data?.pipelineId ?? pipelineId,
      name: data?.name ?? null,
      type: data?.type ?? null,
      createTime: data?.createTime ?? null,
      updateTime: data?.updateTime ?? null,
      pipelineConfigId: data?.pipelineConfigId ?? null,
      statusCode,
      response: payload,
    };
  }

  async updatePipeline({ organizationId, pipelineId, name, content }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const { payload, statusCode } = await this.request(
      'PUT',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}`,
      { content, name }
    );
    const data = asObject(payload?.data) ? payload.data : payload;
    return {
      pipelineId: data?.pipelineId ?? data?.id ?? pipelineId,
      name: data?.name ?? payload?.name ?? name,
      organizationId,
      statusCode,
      updated: payload === true || (statusCode >= 200 && statusCode < 300),
      response: payload,
    };
  }


  async listPipelines({ organizationId, page = 1, perPage = 20, name }) {
    const org = encodeId(organizationId, 'organizationId');
    const query = new URLSearchParams({
      page: String(page),
      perPage: String(perPage),
    });
    if (name) {
      query.set('pipelineName', name);
    }
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines?${query.toString()}`
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.items)
        ? payload.items
        : Array.isArray(payload?.data)
          ? payload.data
          : [];
    return {
      items: list.map((item) => ({
        pipelineId: item?.pipelineId ?? item?.id ?? null,
        name: item?.pipelineName ?? item?.name ?? null,
        createTime: item?.createTime ?? null,
        createAccountId: item?.createAccountId ?? item?.creatorAccountId ?? null,
      })),
      statusCode,
    };
  }

  async deletePipeline({ organizationId, pipelineId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const { payload, statusCode } = await this.request(
      'DELETE',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}`
    );
    return { pipelineId, deleted: payload !== false, statusCode };
  }

  async createPipelineRun({ organizationId, pipelineId, params }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    let body = {};
    if (params !== undefined && params !== null) {
      const serialized =
        typeof params === 'string' ? params : JSON.stringify(params);
      body = { params: serialized };
    }
    const { payload, statusCode } = await this.request(
      'POST',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/runs`,
      body
    );
    const data = asObject(payload?.data) ? payload.data : payload;
    const runId =
      toNumber(payload) ??
      toNumber(data?.pipelineRunId) ??
      toNumber(data?.runId) ??
      toNumber(data?.id);
    return { runId, pipelineId, organizationId, statusCode, response: payload };
  }

  async getPipelineRun({ organizationId, pipelineId, pipelineRunId }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const runId = encodeId(pipelineRunId, 'pipelineRunId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/runs/${runId}`
    );
    return {
      ...normalizePipelineRun(payload),
      organizationId,
      statusCode,
      response: payload,
    };
  }

  async listPipelineRuns({
    organizationId,
    pipelineId,
    page,
    perPage,
    status,
    startTime,
    endTime,
    triggerMode,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries({
      page,
      perPage,
      status,
      startTime,
      endTime,
      triggerMode,
    })) {
      if (value !== undefined && value !== null && value !== '') {
        query.set(key, String(value));
      }
    }
    const suffix = query.toString() ? `?${query.toString()}` : '';
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/runs${suffix}`
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.items)
        ? payload.items
        : Array.isArray(payload?.data)
          ? payload.data
          : [];
    return {
      items: list.map((item) => ({
        pipelineRunId: item?.pipelineRunId ?? item?.id ?? null,
        status: item?.status ?? null,
        triggerMode: item?.triggerMode ?? null,
        startTime: item?.startTime ?? item?.createTime ?? null,
        endTime: item?.endTime ?? item?.updateTime ?? null,
        creatorAccountId: item?.creatorAccountId ?? null,
      })),
      statusCode,
      response: payload,
    };
  }

  async getPipelineJobSteps({
    organizationId,
    pipelineId,
    pipelineRunId,
    jobId,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const runId = encodeId(pipelineRunId, 'pipelineRunId');
    const job = encodeId(jobId, 'jobId');
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/pipelineRuns/${runId}/jobs/${job}/steps`
    );
    const list = Array.isArray(payload)
      ? payload
      : Array.isArray(payload?.data)
        ? payload.data
        : [];
    return {
      builds: list.map((build) => ({
        jobId: build?.jobId ?? build?.buildId ?? null,
        buildId: build?.buildId ?? build?.jobId ?? null,
        actionCode: build?.actionCode ?? null,
        actionName: build?.actionName ?? null,
        startTime: build?.startTime ?? null,
        steps: (Array.isArray(build?.buildProcessNodes)
          ? build.buildProcessNodes
          : []
        ).map((node) => ({
          stepIndex: node?.stepIndex ?? null,
          nodeName: node?.nodeName ?? node?.stepName ?? null,
          status: node?.status ?? null,
        })),
      })),
      statusCode,
      response: payload,
    };
  }

  async getPipelineJobStepLog({
    organizationId,
    pipelineId,
    pipelineRunId,
    jobId,
    stepIndex,
    offset = 0,
    limit = 20000,
    buildId,
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const runId = encodeId(pipelineRunId, 'pipelineRunId');
    const job = encodeId(jobId, 'jobId');
    const query = new URLSearchParams({
      stepIndex: String(stepIndex),
      offset: String(offset),
      limit: String(limit),
      buildId: String(buildId),
    });
    const { payload, statusCode } = await this.request(
      'GET',
      `/oapi/v1/flow/organizations/${org}/pipelines/${id}/pipelineRuns/${runId}/jobs/${job}/step/log?${query.toString()}`
    );
    const data = asObject(payload?.data) ? payload.data : payload;
    return {
      logs: typeof data?.logs === 'string' ? data.logs : '',
      last: data?.last ?? -1,
      more: Boolean(data?.more),
      statusCode,
      response: payload,
    };
  }
}

export function createYunxiaoClient(config, options = {}) {
  return new YunxiaoClient(config, options);
}
