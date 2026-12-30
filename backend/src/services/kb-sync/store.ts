import type { KbCounts } from './rules';

/**
 * REQ-2026-1657：知识库增量同步持久化端口（设计 §4）。
 * 生产实现 = PG（kb-sync-service.ts PgKbSyncStore，表 kb_sync_repo / kb_sync_job / kb_sync_manifest）；
 * 单测用内存实现驱动同一套引擎逻辑（无本地 DB，遵守基础设施治理）。
 * 约定：UTC；所有写入显式 updated_at；BIGINT seq 单调。
 */

export type KbRepoState = 'idle' | 'pending' | 'running' | 'success' | 'failed' | 'disabled';
export type KbJobState = 'queued' | 'running' | 'done' | 'failed' | 'superseded';
export type KbJobTrigger = 'index-ready' | 'manual' | 'retry' | 'calibration' | 'restart';
export type KbManifestState = 'pending' | 'published' | 'failed' | 'retired';
export type KbChannel = 'sample' | 'agentcore';

/** REQ-2026-1684：清单资料种类（paw14 文件级导航 + 四类语义资料，设计 §2.1/§5） */
export type KbAssetKind = 'paw14' | 'flow' | 'module' | 'state' | 'rel';

/** REQ-2026-1684：单 kind 覆盖率（设计 §8.2/§8.5；candidates=0 → ratio=null） */
export interface KbKindCoverage {
  covered: number;
  candidates: number;
  ratio: number | null;
}

/** REQ-2026-1684：陈旧项（设计 §8.3；reason 枚举冻结） */
export interface KbStaleItem {
  kind: KbAssetKind;
  /** 清单 path（paw14=文件路径；语义=topicKey） */
  topic: string;
  assetId: string;
  reason: 'source-changed' | 'generate-failed' | 'publish-failed';
  /** 最近发布 SHA（40 位；从未成功为空串） */
  sourceSha: string;
  /** ≤300 字符脱敏文案；source-changed 固定文案 */
  detail: string | null;
  /** ISO（清单行 updated_at） */
  updatedAt: string;
}

export interface KbStaleSummary {
  /** 陈旧项全量数（可 > items.length） */
  total: number;
  /** ≤50 条，(kind 字典序, topic 字典序) 稳定排序 */
  items: KbStaleItem[];
}

/** REQ-2026-1684：作业末扫描统计快照（设计 §8.4，kb_sync_repo.stats） */
export interface KbScanStats {
  candidateFiles: number;
  symbolFiles: number;
  changedFiles: number;
  closureFiles: number;
  topics: Record<'flow' | 'module' | 'state' | 'rel', { total: number; affected: number }>;
  topicsTruncated: boolean;
}

export interface KbRepoKey {
  projectId: number;
  provider: string;
  repoId: string;
}

/** 仓库级同步状态（页面可见，设计 §4.2/§6.1） */
export interface KbRepoRow extends KbRepoKey {
  state: KbRepoState;
  /** 目标 SHA（触发提示/最近作业检出；40 位，可空串） */
  targetSha: string;
  /** 成功 SHA（不因失败清零；只前进） */
  lastSuccessSha: string;
  /** SHA 单调守卫：成功收敛仅当 job.seq > lastSuccessSeq 才推进（乱序不回滚） */
  lastSuccessSeq: number;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  /** 最近一次作业差分计数；从未同步为 null */
  counts: KbCounts | null;
  /** 脱敏后错误（≤300 字符） */
  lastError: string | null;
  attempts: number;
  nextRetryAt: string | null;
  /** 每日校准去重（UTC 日期 YYYY-MM-DD） */
  calibratedOn: string | null;
  /** REQ-2026-1684 additive：作业末扫描统计快照；null/缺省 = 从未同步（一期存量行兼容） */
  stats?: KbScanStats | null;
  /** REQ-2026-1684 additive：作业末陈旧快照；null/缺省 = 从未同步 */
  stale?: KbStaleSummary | null;
}

/** 作业（id 即 BIGINT 单调 seq） */
export interface KbJobRow extends KbRepoKey {
  id: number;
  trigger: KbJobTrigger;
  targetSha: string;
  state: KbJobState;
}

/** 已发布清单行：认领与退役全部以清单为据（仅凭文件名不足以认领，设计 §3.5） */
export interface KbManifestRow {
  /** REQ-2026-1684 语义泛化：paw14=文件路径；语义=topicKey（kind 前缀，值域不碰撞） */
  path: string;
  assetId: string;
  fileName: string;
  /** paw14=源文件字节 SHA256；语义=inputDigest（差分依据，设计 §4.4） */
  contentSha: string;
  sourceSha: string;
  state: KbManifestState;
  lastError: string | null;
  /** REQ-2026-1684 additive：资料种类；缺省按 'paw14'（一期存量行/单测夹具兼容） */
  kind?: KbAssetKind;
  /** REQ-2026-1684 additive：语义成员路径升序全集（不截断）；paw14 恒 [] */
  members?: string[];
  /** REQ-2026-1684 additive：sourceUri 锚点文件（设计 §6.3）；paw14=path */
  anchorPath?: string;
  /** REQ-2026-1684 additive：失败阶段（paw14 failed 恒 'publish' 或 null） */
  failPhase?: 'generate' | 'publish' | null;
  /** REQ-2026-1684 additive：最近发布成功时间（PG published_at；stale sourceSha 口径用） */
  publishedAt?: string | null;
  /** REQ-2026-1684 additive：清单行更新时间（ISO；stale updatedAt 口径用） */
  updatedAt?: string;
}

/** 清单行 kind 归一（一期存量行缺省 paw14） */
export function kindOf(row: KbManifestRow): KbAssetKind {
  return row.kind ?? 'paw14';
}

/** 项目开关（app_setting key kb_sync:p<projectId>；缺省 enabled = project.code === 'PRJ-001'，channel 缺省 sample） */
export interface KbSyncSettings {
  enabled: boolean;
  channel: KbChannel;
  /** channel=agentcore 时必填（正式库写入授权开关，默认禁用） */
  kbId: string | null;
}

/** 可同步仓库（code-index 范围内 enabled 且有效分支为 main） */
export interface SyncableRepo extends KbRepoKey {
  name: string;
  repoNumericId: string;
  /** 仓库在索引根目录下的目录名（repoDirName 口径） */
  dir: string;
}

/** REQ-2026-1735（R2）：running 作业收敛过滤器（设计 §5.4；可选参数形态保证既有调用签名兼容） */
export interface StaleJobFilter {
  /** 本进程归属标识（podName#bootId） */
  ownerPod: string;
  /** 心跳超时阈值（秒） */
  timeoutSec: number;
  /** stale=他进程超时行 + NULL 历史遗留；own=排水自收敛（只命中本进程名下在途行） */
  scope: 'stale' | 'own';
}

export interface KbSyncStore {
  getSettings(projectId: number): Promise<KbSyncSettings>;
  listSyncableRepos(projectId: number): Promise<SyncableRepo[]>;
  getRepo(key: KbRepoKey): Promise<KbRepoRow | null>;
  /** 全行 UPSERT（显式 updated_at） */
  saveRepo(row: KbRepoRow): Promise<void>;
  /** 入队：同仓库已有 queued 作业则合并（只更新 target_sha 提示），不堆叠；DB 部分唯一索引强制 */
  enqueueJob(key: KbRepoKey, trigger: KbJobTrigger, targetSha: string): Promise<{ jobId: number; merged: boolean }>;
  /** 取最老 queued 作业原子置 running（同仓库已有 running 则跳过 → 按仓库串行）；无可领取返回 null */
  claimNextJob(): Promise<KbJobRow | null>;
  finishJob(jobId: number, state: 'done' | 'failed' | 'superseded', counts: KbCounts | null, error: string | null): Promise<void>;
  /** 重启恢复：遗留 running 作业 → failed；仓库 running 态 → failed（待校准核对恢复）；返回收敛作业数。
   *  REQ-2026-1735（R2）：filter 可选——缺省 = 旧全局语义（off 回退档与既有假 store 单测逐字兼容）；
   *  提供时按 Pod 归属 + 心跳超时收敛，kb_sync_repo 仅随被收敛作业联动 failed（设计 §5.4）。 */
  failRunningJobs(error: string, filter?: StaleJobFilter): Promise<number>;
  /** 退避到期且未达最大重试次数的失败仓库 */
  listDueRetries(now: Date, maxAttempts: number): Promise<KbRepoRow[]>;
  /** 全 kind 清单行（引擎按 kind 分流；REQ-2026-1684） */
  listManifest(key: KbRepoKey): Promise<KbManifestRow[]>;
  /** 清单 UPSERT（REQ-2026-1684：按 project+provider+repo+kind+path 唯一） */
  saveManifest(key: KbRepoKey, row: KbManifestRow): Promise<void>;
}

/** 新仓库缺省状态行（首次入队时创建） */
export function defaultRepoRow(key: KbRepoKey, targetSha = ''): KbRepoRow {
  return {
    ...key,
    state: 'pending',
    targetSha,
    lastSuccessSha: '',
    lastSuccessSeq: 0,
    lastSuccessAt: null,
    lastAttemptAt: null,
    counts: null,
    lastError: null,
    attempts: 0,
    nextRetryAt: null,
    calibratedOn: null,
    stats: null,
    stale: null,
  };
}

export function repoKeyOf(r: KbRepoKey): string {
  return r.projectId + '|' + r.provider + '|' + r.repoId;
}