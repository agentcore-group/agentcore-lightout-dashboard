import crypto from 'node:crypto';
import { YunxiaoApiError } from './errors.js';

const DEFAULT_ENDPOINT = 'https://devops.cn-hangzhou.aliyuncs.com';
const API_VERSION = '2021-06-25';
const ENCODE_EXTRA = /[!'()*]/g;

export function percentEncode(value) {
  return encodeURIComponent(String(value)).replace(
    ENCODE_EXTRA,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

export function canonicalizedResource(path, query = {}) {
  const keys = Object.keys(query)
    .filter((key) => query[key] !== undefined && query[key] !== null)
    .sort();
  if (keys.length === 0) {
    return path;
  }
  const pairs = keys.map(
    (key) => `${percentEncode(key)}=${percentEncode(query[key])}`
  );
  return `${path}?${pairs.join('&')}`;
}

export function canonicalizedHeaders(headers = {}) {
  return Object.keys(headers)
    .filter((key) => key.toLowerCase().startsWith('x-acs-'))
    .map((key) => [key.toLowerCase(), String(headers[key]).trim()])
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([key, value]) => `${key}:${value}\n`)
    .join('');
}

export function stringToSignForRoa({ method, path, query, headers }) {
  const lines = [
    String(method || 'GET').toUpperCase(),
    headers.Accept || '',
    headers['Content-MD5'] || '',
    headers['Content-Type'] || '',
    headers.Date || '',
  ].join('\n');
  return `${lines}\n${canonicalizedHeaders(headers)}${canonicalizedResource(
    path,
    query
  )}`;
}

export function signRoaRequest({ method, path, query, headers, accessKeySecret }) {
  const canonical = stringToSignForRoa({ method, path, query, headers });
  return crypto
    .createHmac('sha1', accessKeySecret)
    .update(canonical, 'utf8')
    .digest('base64');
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

function normalizeRelObjectIds(relObjectIds) {
  const list = Array.isArray(relObjectIds) ? relObjectIds : [relObjectIds];
  const ids = list
    .map((id) => String(id ?? '').trim())
    .filter((id) => id.length > 0);
  if (ids.length === 0) {
    throw new YunxiaoApiError('缺少 relObjectIds。', {
      code: 'INVALID_ARGUMENT',
      statusCode: 400,
    });
  }
  return ids;
}

/**
 * 云效/Aliyun DevOps 2021-06-25 的 ROA 签名客户端。
 *
 * 云效个人访问令牌（pt-）只在 openapi-rdc.aliyuncs.com 的 Flow 接口上有效，
 * 没有暴露流水线关联（pipelineRelations）相关接口；给流水线挂变量组必须走
 * AK 签名的 devops.aliyuncs.com。
 */
export class DevopsClient {
  constructor(config, options = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl || globalThis.fetch;
    this.endpoint = String(config.endpoint || DEFAULT_ENDPOINT).replace(/\/+$/, '');
    this.timeoutMs = config.timeoutMs || 30000;
  }

  buildHeaders(action) {
    const headers = {
      Accept: 'application/json',
      Date: new Date().toUTCString(),
      'x-acs-action': action,
      'x-acs-version': API_VERSION,
      'x-acs-signature-method': 'HMAC-SHA1',
      'x-acs-signature-version': '1.0',
      'x-acs-signature-nonce': crypto.randomUUID(),
    };
    if (this.config.securityToken) {
      headers['x-acs-security-token'] = this.config.securityToken;
    }
    return headers;
  }

  async request({ action, method = 'GET', path, query = {} }) {
    if (typeof this.fetchImpl !== 'function') {
      throw new YunxiaoApiError('当前 Node.js 环境不支持 fetch。', {
        code: 'FETCH_UNAVAILABLE',
      });
    }

    const headers = this.buildHeaders(action);
    const signature = signRoaRequest({
      method,
      path,
      query,
      headers,
      accessKeySecret: this.config.accessKeySecret,
    });
    headers.Authorization = `acs ${this.config.accessKeyId}:${signature}`;

    const search = canonicalizedResource('', query).replace(/^\?/, '');
    const url = `${this.endpoint}${path}${search ? `?${search}` : ''}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response;
    try {
      response = await this.fetchImpl(url, {
        method,
        headers,
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new YunxiaoApiError(
          `云效 DevOps API 请求超时（${this.timeoutMs} ms）。`,
          { code: 'DEVOPS_TIMEOUT' }
        );
      }
      throw new YunxiaoApiError(
        `云效 DevOps API 请求失败: ${error?.message || error}`,
        { code: 'DEVOPS_NETWORK_ERROR' }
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
      const message =
        payload?.errorMessage ||
        payload?.Message ||
        payload?.message ||
        `云效 DevOps API 返回 HTTP ${response.status}`;
      throw new YunxiaoApiError(message, {
        statusCode: response.status,
        code: payload?.errorCode || payload?.Code || `HTTP_${response.status}`,
        requestId:
          payload?.requestId ||
          payload?.RequestId ||
          response.headers?.get?.('x-acs-request-id') ||
          null,
        body: payload,
      });
    }

    return { payload, statusCode: response.status };
  }

  async addPipelineRelations({
    organizationId,
    pipelineId,
    relObjectIds,
    relObjectType = 'VARIABLE_GROUP',
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const ids = normalizeRelObjectIds(relObjectIds);
    const { payload, statusCode } = await this.request({
      action: 'AddPipelineRelations',
      method: 'POST',
      path: `/organization/${org}/${id}/pipelineRelations`,
      query: { relObjectIds: ids.join(','), relObjectType },
    });
    return { relObjectIds: ids, relObjectType, statusCode, response: payload };
  }

  async listPipelineRelations({
    organizationId,
    pipelineId,
    relObjectType = 'VARIABLE_GROUP',
  }) {
    const org = encodeId(organizationId, 'organizationId');
    const id = encodeId(pipelineId, 'pipelineId');
    const { payload, statusCode } = await this.request({
      action: 'ListPipelineRelations',
      method: 'GET',
      path: `/organization/${org}/${id}/pipelineRelations`,
      query: { relObjectType },
    });
    const raw =
      payload?.pipelineRelations ??
      payload?.PipelineRelations ??
      payload?.data ??
      [];
    const relations = (Array.isArray(raw) ? raw : []).map((item) => ({
      id: String(item.refObjectId ?? item.RefObjectId ?? item.id ?? ''),
      type:
        item.relObjectType ??
        item.RelObjectType ??
        relObjectType,
    }));
    return { relations, statusCode, response: payload };
  }
}

export function createDevopsClient(config, options = {}) {
  return new DevopsClient(config, options);
}