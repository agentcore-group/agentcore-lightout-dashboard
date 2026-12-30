/**
 * REQ-2026-1657：KnowledgePublisher 发布通道契约（设计 §5.1，两实现共用）。
 * - SampleKbPublisher（隔离样本，本轮默认）：本地目录 + 进程内检索，发布→可检索→退役完整语义，落盘可恢复；
 * - AgentcoreKbPublisher（正式通道，默认禁用）：ACS ROA AgentCore KB 资产 API，未真实联调。
 * resolve 语义对齐：publish 的 Promise 仅在「新结果已发布且可检索」后 resolve。
 */

export interface KbDocument {
  assetId: string;
  fileName: string;
  /** UTF-8 全文（仅导航元数据，红线 §8.1） */
  content: string;
  contentType: 'text/plain';
  /** 资料全文 SHA256（= sourceETag 来源版本去重标记） */
  contentSha: string;
  /** 40 位来源提交 */
  sourceSha: string;
  /** codeup://<仓库数字id>/<path>@<sha>（溯源声明，不含凭据） */
  sourceUri: string;
}

export type KbAssetStatus =
  | 'UPLOADING' | 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'DELETING' | 'DELETED';

export interface KbAssetInfo {
  assetId: string;
  fileName: string;
  status: KbAssetStatus;
  /** 已发布结果可读（publishedResultAvailable） */
  published: boolean;
  sourceETag: string | null;
  /** 平台脱敏错误 */
  lastError: string | null;
}

export interface KbSearchHit {
  assetId: string;
  assetName: string;
  content: string;
  score: number;
}

export interface KnowledgePublisher {
  /** 发布（新增或覆盖）。resolve = 新结果已发布且可检索；失败抛 AdapterError（脱敏文案）。
   *  幂等：同内容（sourceETag）重复调用零副作用。clientToken 仅真实通道使用（会话幂等）。 */
  publish(doc: KbDocument, opts: { clientToken: string }): Promise<{ assetId: string }>;
  /** 按文件名前缀分页全量列出未删除资产（内部收敛 nextToken；失败抛出 → 调用方禁止退役） */
  list(fileNamePrefix: string): Promise<KbAssetInfo[]>;
  /** 单资产核对（不存在返回 null） */
  get(assetId: string): Promise<KbAssetInfo | null>;
  /** 退役（墓碑，幂等；仅设计 §3.5 守卫全满足时调用） */
  retire(assetId: string): Promise<void>;
  /** 检索（样本通道 = 本地 KEYWORD；agentcore 通道 = SearchKnowledgeBase 只读） */
  search(query: string, topK?: number): Promise<KbSearchHit[]>;
}