import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { AdapterError } from '../../domain/ports';
import type { KnowledgePublisher, KbDocument, KbAssetInfo, KbSearchHit, KbAssetStatus } from './publisher';

/**
 * REQ-2026-1657：隔离样本通道（设计 §1.4/§5.3，本轮默认验证通道）。
 * 本地目录模拟 AgentCore KB 的「发布 → 可检索 → 退役」完整语义：
 * - 每资产一文件 <baseDir>/assets/<assetId>.json，临时文件 + rename 原子替换（旧发布版本在替换前持续可读）；
 * - sourceETag 相同 → 直接返回已发布（来源去重模拟）；
 * - 检索 = 进程内 KEYWORD（查询分词对 chunk 小写包含匹配，score = 命中词数/查询词数）；
 * - retire → 墓碑 DELETED（保留元数据供审计，内容置空），检索立即不命中，重复 retire 幂等；
 * - 落盘即持久：重启后新实例从磁盘读取即恢复（懒加载，无内存状态）；
 * - 无网络、无凭据、无外部副作用；错误仅中文文案 + errno 类别，不含绝对路径。
 */

interface SampleAssetFile {
  assetId: string;
  fileName: string;
  content: string;
  contentType: string;
  sourceETag: string;
  sourceUri: string;
  status: KbAssetStatus;
  enabled: boolean;
  published: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 检索切块上限（模拟平台 maxChunkSize=1000） */
const CHUNK_SIZE = 1000;

function fsError(action: string, e: unknown): AdapterError {
  const code = (e as NodeJS.ErrnoException)?.code ?? '';
  const kind = code === 'ENOENT' ? '目录不存在'
    : code === 'EACCES' || code === 'EPERM' ? '目录不可写'
      : code === 'ENOSPC' ? '磁盘空间不足' : 'IO 异常';
  return new AdapterError(`隔离样本库${action}失败（${kind}）`);
}

export class SampleKbPublisher implements KnowledgePublisher {
  constructor(private readonly baseDir: string) {}

  private assetsDir(): string {
    return join(this.baseDir, 'assets');
  }

  private fileOf(assetId: string): string {
    return join(this.assetsDir(), assetId + '.json');
  }

  private readAsset(assetId: string): SampleAssetFile | null {
    const file = this.fileOf(assetId);
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, 'utf8')) as SampleAssetFile;
    } catch (e) {
      throw fsError('读取', e);
    }
  }

  /** 原子写入：临时文件 + rename（替换前旧发布版本持续可读） */
  private writeAsset(asset: SampleAssetFile): void {
    const dir = this.assetsDir();
    const tmp = join(dir, asset.assetId + '.json.tmp-' + randomBytes(6).toString('hex'));
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(tmp, JSON.stringify(asset), 'utf8');
      renameSync(tmp, this.fileOf(asset.assetId));
    } catch (e) {
      throw fsError('写入', e);
    }
  }

  private listFiles(): SampleAssetFile[] {
    const dir = this.assetsDir();
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw fsError('读取', e);
    }
    const out: SampleAssetFile[] = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      try {
        out.push(JSON.parse(readFileSync(join(dir, name), 'utf8')) as SampleAssetFile);
      } catch (e) {
        throw fsError('读取', e);
      }
    }
    return out;
  }

  async publish(doc: KbDocument, _opts: { clientToken: string }): Promise<{ assetId: string }> {
    const existing = this.readAsset(doc.assetId);
    // 来源版本去重模拟：同 assetId 且 sourceETag 未变 → 直接返回已发布（零副作用）
    if (existing && existing.status === 'COMPLETED' && existing.enabled && existing.sourceETag === doc.contentSha) {
      return { assetId: doc.assetId };
    }
    const nowIso = new Date().toISOString();
    // 同步「加工」：样本通道切块在检索时即时计算；落盘 COMPLETED 即已发布可检索（原子替换旧版本）
    const asset: SampleAssetFile = {
      assetId: doc.assetId,
      fileName: doc.fileName,
      content: doc.content,
      contentType: doc.contentType,
      sourceETag: doc.contentSha,
      sourceUri: doc.sourceUri,
      status: 'COMPLETED',
      enabled: true,
      published: true,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    this.writeAsset(asset);
    return { assetId: doc.assetId };
  }

  async list(fileNamePrefix: string): Promise<KbAssetInfo[]> {
    return this.listFiles()
      .filter(a => a.status !== 'DELETED' && a.status !== 'DELETING' && a.fileName.startsWith(fileNamePrefix))
      .map(a => this.toInfo(a));
  }

  async get(assetId: string): Promise<KbAssetInfo | null> {
    const a = this.readAsset(assetId);
    return a ? this.toInfo(a) : null;
  }

  async retire(assetId: string): Promise<void> {
    const a = this.readAsset(assetId);
    if (!a || a.status === 'DELETED') return; // 不存在/已退役 → 幂等
    this.writeAsset({
      ...a,
      content: '',
      status: 'DELETED',
      enabled: false,
      published: false,
      updatedAt: new Date().toISOString(),
    });
  }

  async search(query: string, topK = 10): Promise<KbSearchHit[]> {
    const terms = tokenize(query);
    if (!terms.length) return [];
    const hits: KbSearchHit[] = [];
    for (const a of this.listFiles()) {
      if (!a.enabled || a.status !== 'COMPLETED' || !a.published) continue;
      let best: { chunk: string; score: number } | null = null;
      for (const chunk of chunkText(a.content)) {
        const lower = chunk.toLowerCase();
        const matched = terms.filter(t => lower.includes(t)).length;
        const score = matched / terms.length;
        if (score > 0 && (!best || score > best.score)) best = { chunk, score };
      }
      if (best) hits.push({ assetId: a.assetId, assetName: a.fileName, content: best.chunk, score: best.score });
    }
    hits.sort((x, y) => y.score - x.score || (x.assetId < y.assetId ? -1 : 1));
    return hits.slice(0, Math.max(1, topK));
  }

  private toInfo(a: SampleAssetFile): KbAssetInfo {
    return {
      assetId: a.assetId,
      fileName: a.fileName,
      status: a.status,
      published: a.published && a.status === 'COMPLETED',
      sourceETag: a.sourceETag || null,
      lastError: null,
    };
  }
}

/** 查询分词：空格/标点切分，小写归一（KEYWORD 模拟） */
function tokenize(query: string): string[] {
  return [...new Set(
    query.toLowerCase().split(/[\s,.;:!?，。；：！？、()（）[\]{}"'`/\\|]+/).filter(Boolean),
  )];
}

/** ≤1000 字符单 chunk，否则按 1000 字符滑窗切块 */
function chunkText(content: string): string[] {
  if (content.length <= CHUNK_SIZE) return [content];
  const out: string[] = [];
  for (let i = 0; i < content.length; i += CHUNK_SIZE) out.push(content.slice(i, i + CHUNK_SIZE));
  return out;
}