import { AdapterError } from '../../domain/ports';
import {
  beginAssetUpload, putAssetBinary, completeAssetUpload, getAsset, listAssets, deleteAsset, searchKnowledgeBase,
  type AgentcoreKbCtx, type KbAssetDetail,
} from '../../adapters/agentcore-kb';
import { sha256Hex } from './paw14';
import type { KnowledgePublisher, KbDocument, KbAssetInfo, KbSearchHit } from './publisher';

/**
 * REQ-2026-1657：AgentCore KB 正式通道（设计 §5.2）。【未真实联调】
 * 按公开 OpenAPI 契约实现（Begin → OSS PUT → Complete → GetAsset 轮询），未与真实平台联调；
 * 正式库写入默认禁用，须平台管理员显式配置 channel=agentcore+kbId 后才可启用（路由 §6.4 门禁）。
 * 凭证仅内存：ctxProvider 每次调用即时解析（实例自有 → 平台共享回落）；uploadUrl/签名 headers 绝不落日志/进错误文案。
 */

/** 单文件发布总预算（Begin+PUT+Complete+轮询；设计值，联调后校准） */
const PUBLISH_BUDGET_MS = 90_000;
/** GetAsset 轮询间隔 */
const POLL_INTERVAL_MS = 2_000;
/** list 分页保护上限（超限抛出 → 调用方禁止退役） */
const MAX_LIST_PAGES = 100;

function toInfo(a: KbAssetDetail): KbAssetInfo {
  return {
    assetId: a.assetId,
    fileName: a.fileName,
    status: a.status,
    published: a.publishedResultAvailable,
    sourceETag: a.sourceETag,
    lastError: a.lastError,
  };
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export class AgentcoreKbPublisher implements KnowledgePublisher {
  constructor(
    private readonly ctxProvider: () => Promise<AgentcoreKbCtx>,
    private readonly kbId: string,
  ) {}

  /** 发布（新增或覆盖）。resolve = GetAsset COMPLETED 且 publishedResultAvailable=true。【未真实联调】 */
  async publish(doc: KbDocument, opts: { clientToken: string }): Promise<{ assetId: string }> {
    const ctx = await this.ctxProvider();
    const deadline = Date.now() + PUBLISH_BUDGET_MS;
    const body = {
      assetId: doc.assetId,
      overwrite: true,
      fileName: doc.fileName,
      contentType: doc.contentType,
      sourceETag: doc.contentSha,
      clientToken: opts.clientToken,
      sourceUri: doc.sourceUri,
    };
    let begin;
    try {
      begin = await beginAssetUpload(ctx, this.kbId, body);
    } catch (e) {
      // 409（clientToken 参数冲突）→ 以新 token 重新 Begin 一次（禁止无 token 盲目重试 POST）
      if (e instanceof AdapterError && /返回 409/.test(e.message)) {
        begin = await beginAssetUpload(ctx, this.kbId, { ...body, clientToken: sha256Hex(opts.clientToken + ':retry') });
      } else {
        throw e;
      }
    }
    if (begin.status === 'UPLOADING') {
      if (!begin.uploadUrl) throw new AdapterError('知识库上传会话缺少上传地址，请对账后再试');
      await putAssetBinary(begin.uploadUrl, begin.headers, Buffer.from(doc.content, 'utf8'));
      if (!begin.uploadId) throw new AdapterError('知识库上传会话缺少 uploadId，请对账后再试');
      await completeAssetUpload(ctx, this.kbId, doc.assetId, begin.uploadId);
    } else if (begin.status === 'FAILED') {
      throw new AdapterError('知识库资料处理失败（平台返回 FAILED），请重试');
    }
    // PENDING/PROCESSING（含来源去重命中）→ 轮询；COMPLETED → 立即收敛
    if (begin.status !== 'COMPLETED') {
      await this.pollUntilPublished(ctx, doc.assetId, deadline);
    } else {
      const detail = await getAsset(ctx, this.kbId, doc.assetId);
      if (!detail || !detail.publishedResultAvailable) await this.pollUntilPublished(ctx, doc.assetId, deadline);
    }
    return { assetId: doc.assetId };
  }

  private async pollUntilPublished(ctx: AgentcoreKbCtx, assetId: string, deadline: number): Promise<void> {
    for (;;) {
      const detail = await getAsset(ctx, this.kbId, assetId);
      if (detail && detail.status === 'COMPLETED' && detail.publishedResultAvailable) return;
      if (detail && detail.status === 'FAILED') {
        throw new AdapterError('知识库资料处理失败：' + (detail.lastError ?? '平台返回 FAILED'));
      }
      if (detail && (detail.status === 'DELETED' || detail.status === 'DELETING')) {
        throw new AdapterError('知识库资料已被退役，发布终止');
      }
      if (Date.now() >= deadline) throw new AdapterError('知识库资料发布轮询超时（单文件预算 90s），待重试');
      await sleep(POLL_INTERVAL_MS);
    }
  }

  /** 按前缀分页全量列出未删除资产（nextToken 为空才终止；≤100 页保护，超限抛出 → 禁止退役）。【未真实联调】 */
  async list(fileNamePrefix: string): Promise<KbAssetInfo[]> {
    const ctx = await this.ctxProvider();
    const out: KbAssetInfo[] = [];
    let nextToken: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const r = await listAssets(ctx, this.kbId, { fileNamePrefix, maxResults: 100, nextToken });
      out.push(...r.items.map(toInfo));
      if (!r.nextToken) return out;
      nextToken = r.nextToken;
    }
    throw new AdapterError('知识库资产清单分页超过保护上限（100 页），本轮禁止退役');
  }

  async get(assetId: string): Promise<KbAssetInfo | null> {
    const ctx = await this.ctxProvider();
    const detail = await getAsset(ctx, this.kbId, assetId);
    return detail ? toInfo(detail) : null;
  }

  /** 退役（墓碑，幂等；DELETING/DELETED/404 视为成功）。【未真实联调】 */
  async retire(assetId: string): Promise<void> {
    const ctx = await this.ctxProvider();
    await deleteAsset(ctx, this.kbId, assetId);
  }

  /** 只读检索（SearchKnowledgeBase，与 MCP 网关同 API）。【未真实联调】 */
  async search(query: string, topK = 10): Promise<KbSearchHit[]> {
    const ctx = await this.ctxProvider();
    return searchKnowledgeBase(ctx, this.kbId, { query, topK });
  }
}