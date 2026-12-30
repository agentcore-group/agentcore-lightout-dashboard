import { AdapterError } from '../../domain/ports';
import { generatePaw14, deriveAssetId, buildSourceUri, sha256Hex } from './paw14';
import {
  emptyCounts, emptySemanticCounts, diffKbManifest, retireGuard, retryBackoffMs, shouldAdvanceSuccess, sanitizeKbError,
  type KbCounts, type CurrentEntry,
} from './rules';
import {
  SEM_RELATIONS_BATCH, deriveSemTopics, fuseSemTopics, deriveMembers, reverseClosure, affectedTopics,
  semInputDigest, deriveSemAssetId, generateSemantic, buildKbStaleSnapshot, parentDirOf,
  type SemKind, type SemScanCache, type SemRelations, type SemRelationsMap, type SemTopic,
} from './semantic';
import type { KnowledgePublisher, KbDocument } from './publisher';
import {
  defaultRepoRow, kindOf,
  type KbSyncStore, type KbJobRow, type KbRepoRow, type KbRepoKey, type KbJobTrigger,
  type KbManifestRow, type KbScanStats,
} from './store';

/**
 * REQ-2026-1657：增量同步引擎（设计 §3/§4.1）——与持久化/发布通道/检出源解耦，
 * 生产由 kb-sync-service 注入 PG store + 通道 + 真实检出；单测注入内存 store + 隔离样本通道 + 模拟检出。
 * 不变量：
 * - 按仓库串行（claim 原子领取 + DB 部分唯一索引兜底）；同提交幂等（last_success_sha 命中零调用）；
 * - 差分只认当前检出（触发 SHA 仅提示）→ 乱序事件不回滚；last_success 标记仅 seq 前进时推进；
 * - 新资料发布成功后才退役对应旧项；清单/索引不全禁止任何退役（只增不删，作业失败待重试）；
 * - 逐文件失败不中断整批；重试清单驱动只补失败/未发布项。
 *
 * REQ-2026-1684 扩展（设计 docs/design/2026-12-21-req-2026-1684-kb-semantic-sync.md §4.5）：
 * paw14 路径逐字保留；检出源提供 fileRelations 端口时追加语义阶段——
 * contentSha 差分识别变更集 → dependents 反向闭包 → 仅重算受影响主题（闭包外零生成零发布）；
 * 守卫全复用（先发布后退役/仅管自产/同 SHA 幂等/退避重试），作业末写 stats/stale 快照。
 * 一期模拟检出（无 fileRelations 端口）→ 语义阶段不启用，行为与一期完全一致（零回归）。
 */

/** 检出源端口（生产 = 索引浅克隆目录 + codegraph fileSymbols/fileRelations） */
export interface KbCheckoutSource {
  /** 该项目索引更新是否在途（在途 → 延后重入队，不并发读写同一检出） */
  isIndexSyncing(): boolean;
  /** codegraph 引擎可用性（不可用 → 本轮失败，禁止退役） */
  engineAvailable(): Promise<boolean>;
  /** 当前检出 40 位 SHA */
  headSha(): Promise<string>;
  /** 候选文件清单（tracked + §2.3 选择规则，仓库相对路径） */
  listCandidateFiles(): Promise<string[]>;
  /** 源文件字节 SHA256 */
  contentSha(path: string): Promise<string>;
  /** 文件符号（fileSymbols 口径，startLine 升序；REQ-2026-1684 additive：kind 投影，paw14 生成忽略） */
  fileSymbols(path: string): Promise<Array<{ name: string; startLine: number; kind?: string }>>;
  /** REQ-2026-1684 additive：文件依赖关系（dependents=依赖该文件的文件；仓库相对路径，剥索引目录前缀）。
   *  可选端口：提供即启用语义阶段；一期模拟检出无此端口 → paw14 行为零回归。 */
  fileRelations?(paths: string[]): Promise<Array<{ path: string; dependents: string[]; dependencies: string[] }>>;
}

export interface KbSyncEngineOptions {
  store: KbSyncStore;
  publisher: KnowledgePublisher;
  source: KbCheckoutSource;
  repoNumericId: string;
  /** REQ-2026-1729：溯源 scheme（缺省 'codeup'，存量行为逐字不变；gt-/fj- 传 gitea/forgejo，设计 §7.3） */
  sourceScheme?: string;
  job: KbJobRow;
  now?: () => Date;
  maxAttempts?: number;
  backoffBaseMs?: number;
  backoffCapMs?: number;
  /** 单文件发布预算（毫秒；真实通道 = Begin+PUT+Complete+轮询总预算） */
  fileBudgetMs?: number;
}

export interface KbSyncJobResult {
  state: 'done' | 'failed' | 'superseded';
  counts: KbCounts;
  error: string | null;
}

/** 入队（合并语义）：维护仓库状态行 + queued 作业（同仓库已有 queued 只更新 target_sha 提示） */
export async function enqueueKbSync(
  store: KbSyncStore, key: KbRepoKey, trigger: KbJobTrigger, targetSha = '',
): Promise<{ jobId: number; merged: boolean }> {
  const existing = await store.getRepo(key);
  const row: KbRepoRow = existing
    ? { ...existing, targetSha: targetSha || existing.targetSha, state: existing.state === 'running' ? 'running' : 'pending' }
    : defaultRepoRow(key, targetSha);
  await store.saveRepo(row);
  return store.enqueueJob(key, trigger, targetSha);
}

/** 重启恢复（设计 §4.1）：遗留 running 作业 → failed；随后对启用仓库入队 restart 校准作业（核对已完成写入后只补缺失）。
 *  REQ-2026-1735（R2）：opts 可选（Pod 归属 + 心跳超时收敛，设计 §5.4）——缺省 = 旧全局语义，
 *  既有两参调用（含假 store 单测）逐字兼容；opts 提供时透传 filter 给 store.failRunningJobs。 */
export async function recoverKbSyncJobs(
  store: KbSyncStore, enabledKeys: KbRepoKey[], opts?: { ownerPod: string; timeoutSec: number },
): Promise<{ interrupted: number; enqueued: number }> {
  const interrupted = await store.failRunningJobs('重启中断，待核对恢复', opts ? { ...opts, scope: 'stale' } : undefined);
  for (const key of enabledKeys) await enqueueKbSync(store, key, 'restart', '');
  return { interrupted, enqueued: enabledKeys.length };
}

function withBudget<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AdapterError(`${label}超时（单文件预算 ${ms}ms）`)), ms);
    p.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

/** 执行一个已领取（running）的作业；返回终态。任何异常都收敛为 failed（脱敏），不向调度器抛出。 */
export async function executeKbSyncJob(opts: KbSyncEngineOptions): Promise<KbSyncJobResult> {
  const { store, publisher, source, job, repoNumericId } = opts;
  const sourceScheme = opts.sourceScheme ?? 'codeup';
  // REQ-2026-1684：检出源提供 fileRelations 端口即启用语义阶段（一期模拟检出无此端口 → 行为零回归）
  const semanticEnabled = typeof source.fileRelations === 'function';
  const key: KbRepoKey = { projectId: job.projectId, provider: job.provider, repoId: job.repoId };
  const now = opts.now ?? (() => new Date());
  const maxAttempts = opts.maxAttempts ?? 5;
  const backoffBaseMs = opts.backoffBaseMs ?? 30_000;
  const backoffCapMs = opts.backoffCapMs ?? 30 * 60_000;
  const fileBudgetMs = opts.fileBudgetMs ?? 90_000;
  const counts = emptyCounts();
  let repo = (await store.getRepo(key)) ?? defaultRepoRow(key, job.targetSha);
  repo = { ...repo, state: 'running', lastAttemptAt: now().toISOString() };
  await store.saveRepo(repo);

  const succeed = async (sha: string): Promise<KbSyncJobResult> => {
    repo = {
      ...repo, state: 'success', targetSha: sha, counts, attempts: 0, lastError: null, nextRetryAt: null,
    };
    // SHA 单调守卫：仅 seq 前进才推进成功标记（乱序晚到的旧作业不回滚 last_success）
    if (shouldAdvanceSuccess(job.id, repo.lastSuccessSeq)) {
      repo = { ...repo, lastSuccessSha: sha, lastSuccessSeq: job.id, lastSuccessAt: now().toISOString() };
    }
    await store.saveRepo(repo);
    await store.finishJob(job.id, 'done', counts, null);
    return { state: 'done', counts, error: null };
  };

  const fail = async (rawError: unknown): Promise<KbSyncJobResult> => {
    const error = sanitizeKbError(rawError);
    const attempts = repo.attempts + 1;
    repo = {
      ...repo, state: 'failed', counts, attempts, lastError: error,
      // 持续失败（≥ maxAttempts）→ 停止自动重试，页面告警等待人工「重试」
      nextRetryAt: attempts < maxAttempts
        ? new Date(now().getTime() + retryBackoffMs(attempts, backoffBaseMs, backoffCapMs)).toISOString()
        : null,
    };
    await store.saveRepo(repo);
    await store.finishJob(job.id, 'failed', counts, error);
    return { state: 'failed', counts, error };
  };

  const requeue = async (reason: string, targetSha: string): Promise<KbSyncJobResult> => {
    await store.finishJob(job.id, 'superseded', null, reason);
    repo = { ...repo, state: 'pending' };
    await store.saveRepo(repo);
    await enqueueKbSync(store, key, job.trigger, targetSha);
    return { state: 'superseded', counts, error: null };
  };

  try {
    // 一致性守卫：索引刷新在途 → 延后（不并发读写同一检出）
    if (source.isIndexSyncing()) return await requeue('索引更新中，延后重入队', job.targetSha);

    const sha = await source.headSha();
    if (!/^[0-9a-f]{40}$/.test(sha)) return await fail('检出提交号读取失败：源码目录不可用或不是 Git 检出');
    repo = { ...repo, targetSha: sha };

    const manifest = await store.listManifest(key);
    const paw14Manifest = manifest.filter(r => kindOf(r) === 'paw14');
    // 同提交幂等：成功 SHA 命中且全 kind 清单无 pending/failed → 直接 done（零发布调用）
    const manifestClean = manifest.every(r => r.state === 'published' || r.state === 'retired');
    if (repo.lastSuccessSha === sha && manifestClean) {
      counts.unchanged = paw14Manifest.filter(r => r.state === 'published').length;
      if (semanticEnabled) {
        counts.semantic = { ...emptySemanticCounts(), unchanged: manifest.filter(r => kindOf(r) !== 'paw14' && r.state === 'published').length };
      }
      return await succeed(sha);
    }

    if (!(await source.engineAvailable())) {
      return await fail('codegraph 引擎不可用：无法生成符号导航，本轮不发布不退役，待重试');
    }

    // 当前检出全量候选 → 逐文件摘要 + 符号 → paw14 文档（零符号文件不生成资料）
    // REQ-2026-1684：扫描结果缓存为作业内符号/摘要缓存（语义推导全部在其上纯计算）
    const files = await source.listCandidateFiles();
    const current = new Map<string, { fileSha: string; symbols: Array<{ name: string; kind: string; startLine: number }>; doc: KbDocument }>();
    for (const path of files) {
      const symbols = await source.fileSymbols(path);
      if (!symbols.length) continue;
      const fileSha = await source.contentSha(path);
      const gen = generatePaw14(repoNumericId, path, sha, symbols);
      current.set(path, {
        fileSha,
        symbols: symbols.map(s => ({ name: s.name, kind: s.kind ?? '', startLine: s.startLine })),
        doc: {
          assetId: deriveAssetId(repoNumericId, path),
          fileName: gen.fileName,
          content: gen.content,
          contentType: 'text/plain',
          contentSha: gen.contentSha,
          sourceSha: sha,
          sourceUri: buildSourceUri(repoNumericId, path, sha, sourceScheme),
        },
      });
    }

    // 扫描前后 SHA 一致性：不一致（索引刷新正在改写检出）→ 放弃本次，按新 SHA 重入队
    const shaAfter = await source.headSha();
    if (shaAfter !== sha) return await requeue('扫描期间检出前进，按最新提交重新入队', shaAfter);

    // 通道存量核对（先核对存量，不清库）：list 失败 → 本轮禁止任何退役，只增不删，作业记失败
    // REQ-2026-1684：语义启用时两前缀分别核对（paw14- / pawsem-），任一失败 → diffComplete=false
    let listOk = true;
    try {
      await publisher.list('paw14-');
      if (semanticEnabled) await publisher.list('pawsem-');
    } catch {
      listOk = false;
    }

    const currentEntries: CurrentEntry[] = [...current.entries()].map(([path, v]) => ({ path, contentSha: v.fileSha }));
    const diff = diffKbManifest(currentEntries, paw14Manifest);
    counts.unchanged = diff.unchanged.length;

    // 发布 added + updated（含改名目标；作业内串行逐文件，单文件预算封顶）
    const publishedNow = new Set<string>();
    let firstError: string | null = null;
    for (const path of [...diff.added, ...diff.updated]) {
      const entry = current.get(path)!;
      const clientToken = sha256Hex(`${job.id}:${entry.doc.assetId}:${entry.doc.contentSha}`).slice(0, 64);
      try {
        await withBudget(publisher.publish(entry.doc, { clientToken }), fileBudgetMs, '资料发布');
        // 先发布成功 → 再记清单 published（崩溃窗口最坏「已发布未记账」→ 下轮 sourceETag 去重命中，零副作用）
        await store.saveManifest(key, {
          path, assetId: entry.doc.assetId, fileName: entry.doc.fileName,
          contentSha: entry.fileSha, sourceSha: sha, state: 'published', lastError: null,
          kind: 'paw14', members: [], anchorPath: path, failPhase: null, updatedAt: now().toISOString(),
        });
        publishedNow.add(path);
        if (diff.added.includes(path)) counts.added++; else counts.updated++;
      } catch (e) {
        counts.failed++;
        const msg = sanitizeKbError(e);
        if (!firstError) firstError = msg;
        await store.saveManifest(key, {
          path, assetId: entry.doc.assetId, fileName: entry.doc.fileName,
          contentSha: entry.fileSha, sourceSha: sha, state: 'failed', lastError: msg,
          kind: 'paw14', members: [], anchorPath: path, failPhase: 'publish', updatedAt: now().toISOString(),
        });
      }
    }

    // 退役（四条守卫全满足才执行；改名场景新路径发布成功后才退役旧路径）
    const diffComplete = listOk; // SHA 前后一致与引擎可用已在上文保证
    const manifestByPath = new Map(paw14Manifest.map(r => [r.path, r]));
    const candidates: Array<{ path: string; renameTo: string | null }> = [
      ...diff.removed.map(p => ({ path: p, renameTo: null })),
      ...diff.renamed.map(r => ({ path: r.from, renameTo: r.to })),
    ];
    for (const c of candidates) {
      const row = manifestByPath.get(c.path);
      const guard = retireGuard({
        manifestRow: row,
        expectedAssetId: deriveAssetId(repoNumericId, c.path),
        diffComplete,
        renameNewPublished: c.renameTo ? publishedNow.has(c.renameTo) : true,
      });
      if (!guard.ok || !row) {
        counts.skippedRetire++;
        continue;
      }
      try {
        await publisher.retire(row.assetId);
        await store.saveManifest(key, { ...row, state: 'retired', lastError: null, updatedAt: now().toISOString() });
        counts.retired++;
      } catch (e) {
        counts.skippedRetire++;
        if (!firstError) firstError = sanitizeKbError(e);
      }
    }

    // --- REQ-2026-1684 语义阶段（paw14 之后；设计 §4.5） ---
    const cache: SemScanCache = {};
    for (const [path, v] of current) cache[path] = { fileSha: v.fileSha, symbols: v.symbols };
    const changed = new Set<string>([
      ...diff.added, ...diff.updated, ...diff.removed,
      ...diff.renamed.flatMap(r => [r.from, r.to]),
    ]);
    let closure = new Set<string>();
    let skeletons: SemTopic[] = [];
    let topicsTruncated = false;
    const affectedByKind: Record<SemKind, number> = { flow: 0, module: 0, state: 0, rel: 0 };
    const totalByKind: Record<SemKind, number> = { flow: 0, module: 0, state: 0, rel: 0 };
    let firstSemError: string | null = null;

    if (semanticEnabled) {
      const semCounts = emptySemanticCounts();
      counts.semantic = semCounts;
      const symbolFiles = new Set(Object.keys(cache));

      // 关系查询作业内记忆化 + 批量分片 ≤50（设计 §3.0/§3.6；只读关系元数据，不生成资料）
      const relCache = new Map<string, SemRelations>();
      const relationsOf = async (paths: string[]): Promise<SemRelationsMap> => {
        const missing = [...new Set(paths)].filter(p => !relCache.has(p));
        for (let i = 0; i < missing.length; i += SEM_RELATIONS_BATCH) {
          const batch = missing.slice(i, i + SEM_RELATIONS_BATCH);
          const rels = await source.fileRelations!(batch);
          const byPath = new Map(rels.map(r => [r.path, r]));
          for (const p of batch) {
            const r = byPath.get(p);
            relCache.set(p, r ? { dependents: [...r.dependents], dependencies: [...r.dependencies] } : { dependents: [], dependencies: [] });
          }
        }
        const out: SemRelationsMap = {};
        for (const p of paths) out[p] = relCache.get(p) ?? { dependents: [], dependencies: [] };
        return out;
      };

      closure = await reverseClosure([...changed], relationsOf, symbolFiles);
      const fused = fuseSemTopics(deriveSemTopics(cache));
      skeletons = fused.topics;
      topicsTruncated = fused.truncated;
      for (const t of skeletons) totalByKind[t.kind]++;

      // state 成员候选扩张判定：全部 state 定义文件批量取一次 1 跳 dependents（设计 §4.3）
      const stateDependents = new Map<string, string[]>();
      const stateDefPaths = skeletons.filter(t => t.kind === 'state').map(t => t.anchorPath);
      if (stateDefPaths.length) {
        const rels = await relationsOf(stateDefPaths);
        for (const p of stateDefPaths) {
          stateDependents.set(p, (rels[p]?.dependents ?? []).filter(d => symbolFiles.has(d)));
        }
      }

      const semManifest = manifest.filter(r => kindOf(r) !== 'paw14');
      const semByKey = new Map<string, KbManifestRow>(semManifest.map(r => [kindOf(r) + '|' + r.path, r]));
      const decisions = affectedTopics(skeletons, semByKey, closure, stateDependents);
      const affected = decisions.filter(d => d.affected)
        .sort((a, b) => (a.topic.kind === b.topic.kind
          ? (a.topic.topicKey < b.topic.topicKey ? -1 : a.topic.topicKey > b.topic.topicKey ? 1 : 0)
          : a.topic.kind < b.topic.kind ? -1 : 1));
      for (const d of affected) affectedByKind[d.topic.kind]++;

      // 退役候选：骨架消失（入口/定义文件被删、目录不再满足门槛）的已发布主题；改名配对复用 paw14 diff.renamed
      const skeletonKeys = new Set(skeletons.map(t => t.kind + '|' + t.topicKey));
      const retireCandidates = semManifest
        .filter(r => r.state === 'published' && !skeletonKeys.has(kindOf(r) + '|' + r.path))
        .sort((a, b) => (kindOf(a) === kindOf(b) ? (a.path < b.path ? -1 : a.path > b.path ? 1 : 0) : kindOf(a) < kindOf(b) ? -1 : 1));
      const retireKeys = new Set(retireCandidates.map(r => kindOf(r) + '|' + r.path));
      // 闭包外未受影响已发布主题（AC2「闭包外 unchanged」证据；退役候选另计）
      semCounts.unchanged = semManifest.filter(r => {
        const k = kindOf(r) + '|' + r.path;
        return r.state === 'published' && !retireKeys.has(k) && !affected.some(d => d.topic.kind + '|' + d.topic.topicKey === k);
      }).length;

      // affected 串行处理：成员推导 → inputDigest 去重前置 → 生成 → 发布 → 记账（逐主题失败不中断整批）
      const semPublishedNow = new Set<string>();
      for (const { topic } of affected) {
        const rowKey = topic.kind + '|' + topic.topicKey;
        const oldRow = semByKey.get(rowKey);
        const assetId = deriveSemAssetId(repoNumericId, topic.kind, topic.topicKey);
        let members: string[] = [];
        let digest = oldRow?.contentSha ?? '';
        let doc: KbDocument;
        try {
          members = await deriveMembers(topic, cache, relationsOf, symbolFiles);
          digest = semInputDigest(topic.kind, topic.topicKey, members, p => cache[p]?.fileSha ?? '');
          // 骨架存在但输入未变且已 published → 零发布（sourceETag 去重前置判断，省调用）
          if (oldRow?.state === 'published' && oldRow.contentSha === digest) {
            semCounts.unchanged++;
            continue;
          }
          const gen = generateSemantic(repoNumericId, topic, sha, cache, members, Object.fromEntries(relCache));
          doc = {
            assetId, fileName: gen.fileName, content: gen.content, contentType: 'text/plain',
            contentSha: gen.contentSha, sourceSha: sha, sourceUri: buildSourceUri(repoNumericId, topic.anchorPath, sha, sourceScheme),
          };
        } catch (e) {
          semCounts.failed++;
          const msg = sanitizeKbError(e);
          if (!firstSemError) firstSemError = msg;
          const failedRow: KbManifestRow = {
            kind: topic.kind, path: topic.topicKey, assetId, fileName: oldRow?.fileName ?? '',
            contentSha: digest, sourceSha: sha, state: 'failed', lastError: msg,
            members, anchorPath: topic.anchorPath, failPhase: 'generate', updatedAt: now().toISOString(),
          };
          await store.saveManifest(key, failedRow);
          semByKey.set(rowKey, failedRow);
          continue;
        }
        const clientToken = sha256Hex(`${job.id}:${assetId}:${doc.contentSha}`).slice(0, 64);
        try {
          await withBudget(publisher.publish(doc, { clientToken }), fileBudgetMs, '语义资料发布');
          // 先发布成功 → 再记清单 published（崩溃窗口下轮 inputDigest/sourceETag 去重收敛，零副作用）
          const newRow: KbManifestRow = {
            kind: topic.kind, path: topic.topicKey, assetId, fileName: doc.fileName,
            contentSha: digest, sourceSha: sha, state: 'published', lastError: null,
            members, anchorPath: topic.anchorPath, failPhase: null, updatedAt: now().toISOString(),
          };
          await store.saveManifest(key, newRow);
          semByKey.set(rowKey, newRow);
          semPublishedNow.add(topic.topicKey);
          if (oldRow?.state === 'published') semCounts.updated++; else semCounts.added++;
        } catch (e) {
          semCounts.failed++;
          const msg = sanitizeKbError(e);
          if (!firstSemError) firstSemError = msg;
          const failedRow: KbManifestRow = {
            kind: topic.kind, path: topic.topicKey, assetId, fileName: doc.fileName,
            contentSha: digest, sourceSha: sha, state: 'failed', lastError: msg,
            members, anchorPath: topic.anchorPath, failPhase: 'publish', updatedAt: now().toISOString(),
          };
          await store.saveManifest(key, failedRow);
          semByKey.set(rowKey, failedRow);
        }
      }

      // 语义退役（四守卫复用；改名新主题发布成功后才退役旧主题；foreign 异 scheme 一律拒绝）
      for (const row of retireCandidates) {
        const kind = kindOf(row) as SemKind;
        const topicKey = row.path;
        // 改名配对：flow/state 锚点文件改名直接复用 paw14 renamed；module/rel 目录改名 = renamed 对映射旧目录→新目录且新骨架存在
        let renameTo: string | null = null;
        if (kind === 'flow' || kind === 'state') {
          const oldPath = topicKey.slice(kind.length + 1);
          const pair = diff.renamed.find(r => r.from === oldPath);
          if (pair && skeletonKeys.has(`${kind}|${kind}:${pair.to}`)) renameTo = `${kind}:${pair.to}`;
        } else {
          const oldDir = topicKey.slice(kind.length + 1);
          const pair = diff.renamed.find(r => parentDirOf(r.from) === oldDir && skeletonKeys.has(`${kind}|${kind}:${parentDirOf(r.to)}`));
          if (pair) renameTo = `${kind}:${parentDirOf(pair.to)}`;
        }
        const newPublished = renameTo
          ? (semPublishedNow.has(renameTo) || semByKey.get(kind + '|' + renameTo)?.state === 'published')
          : true;
        const guard = retireGuard({
          manifestRow: row,
          expectedAssetId: deriveSemAssetId(repoNumericId, kind, topicKey),
          diffComplete,
          renameNewPublished: newPublished,
        });
        if (!guard.ok) {
          semCounts.skippedRetire++;
          continue;
        }
        try {
          await publisher.retire(row.assetId);
          const retiredRow: KbManifestRow = { ...row, state: 'retired', lastError: null, failPhase: null, updatedAt: now().toISOString() };
          await store.saveManifest(key, retiredRow);
          semByKey.set(kind + '|' + topicKey, retiredRow);
          semCounts.retired++;
        } catch (e) {
          semCounts.skippedRetire++;
          if (!firstSemError) firstSemError = sanitizeKbError(e);
        }
      }

      // 作业日志（AC2 可核验证据）：变更集 / 闭包 / 受影响主题
      console.log(`[kb-sync] repo=${job.repoId} sha=${sha.slice(0, 12)} changedFiles=${changed.size} closureFiles=${closure.size} affectedTopics=${affected.length} semAdded=${semCounts.added} semUpdated=${semCounts.updated} semRetired=${semCounts.retired} semUnchanged=${semCounts.unchanged} semFailed=${semCounts.failed}`);
    }

    // 作业末快照（设计 §8.3/§8.4）：stats + stale（含 failed 作业——失败轮也要暴露陈旧）
    const stats: KbScanStats = {
      candidateFiles: files.length,
      symbolFiles: current.size,
      changedFiles: changed.size,
      closureFiles: closure.size,
      topics: {
        flow: { total: totalByKind.flow, affected: affectedByKind.flow },
        module: { total: totalByKind.module, affected: affectedByKind.module },
        state: { total: totalByKind.state, affected: affectedByKind.state },
        rel: { total: totalByKind.rel, affected: affectedByKind.rel },
      },
      topicsTruncated,
    };
    const finalManifest = await store.listManifest(key);
    repo = { ...repo, stats, stale: buildKbStaleSnapshot(finalManifest, cache) };

    const semFailed = counts.semantic?.failed ?? 0;
    if (counts.failed > 0 || semFailed > 0 || !listOk) {
      const parts: string[] = [];
      if (counts.failed > 0 && firstError) parts.push(`${counts.failed} 个文件发布失败：${firstError}`);
      if (semFailed > 0 && firstSemError) parts.push(`${semFailed} 份语义资料处理失败：${firstSemError}`);
      if (!parts.length) parts.push(listOk ? '同步失败' : '通道存量核对失败：本轮禁止退役（只增不删），待重试');
      return await fail(parts.join('；'));
    }
    return await succeed(sha);
  } catch (e) {
    return await fail(e);
  }
}