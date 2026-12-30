import { existsSync } from 'node:fs';
import { query, queryOne } from '../db/pool';
import { config } from '../config';
import { codegraph } from '../adapters/codegraph';
import {
  isIndexSyncing, projectCodeRoot, refreshProjectIndex, repoDirName, resolveBoundRepos, type BoundRepo,
} from './code-index-service';
import { conceptGrams, extractTerms, plainText } from './text-terms';
import {
  decideRepoScope, rankReposByEvidence, type RepoEvidence, type RepoTier,
} from '../domain/repo-footprint';

/**
 * 需求 → 涉及的代码库（设计 docs/design/2026-12-23-create-req-repo-footprint.md §6）：
 * 用需求标题与描述检索项目代码索引，把命中按仓库目录汇总成仓库证据，判断本需求预计要改哪些仓库，
 * 供创建需求弹窗的环境描述与下发提示词只列出涉及的代码库。
 * - 只读：除「索引未建立或未覆盖仓库」时按调用方要求触发一次索引更新外，不写任何业务表
 * - 证据不足、有仓库无法分析、取数超时时不收窄，返回原因由调用方写明后列出全部代码库
 */

/** 取数总预算：超时按「定位超时」处理，调用方回退为列出全部代码库 */
export const FOOTPRINT_BUDGET_MS = 3_000;
/** 检索词上限：长文本的检索词可达数千个，超出后按词长降序保留区分度高的词 */
const MAX_TERMS = 200;
/** 逐词检索命中上限（与依赖分析 SEARCH_LIMIT 同值） */
const SEARCH_LIMIT = 40;
/** 写入文案的原因长度上限（索引错误信息可能很长） */
const REASON_CLIP = 100;

interface RepoRow {
  provider: string;
  repo_id: string;
  name: string;
  dir: string;
  enabled: boolean;
  last_error: string | null;
}

export interface RepoFootprintRepoDto {
  provider: string;
  repoId: string;
  name: string;
  webUrl: string;
  tier: RepoTier;
  /** 最强单词证据（0–5 左右） */
  score: number;
  fileCount: number;
  topFiles: Array<{ path: string; score: number }>;
}

export interface RepoFootprintDto {
  /** 是否完成了检索分析；false 时看 indexing 与 reason */
  available: boolean;
  /** 已触发（或正在进行）索引建立 / 更新，调用方轮询索引状态后重试 */
  indexing: boolean;
  /** true = 可以只列涉及的仓库 */
  narrowed: boolean;
  /** 已纳入分析的仓库全部涉及 */
  allInvolved: boolean;
  /** 未收窄的中文原因（直接写入文案）；未做分析时为 null */
  reason: string | null;
  indexedAt: string | null;
  /** 索引时间超过 2 个刷新间隔 */
  stale: boolean;
  termCount: number;
  /** 项目绑定仓库总数 */
  totalRepoCount: number;
  repos: RepoFootprintRepoDto[];
  /** 未纳入代码分析、未参与定位的仓库 */
  excluded: Array<{ name: string }>;
}

const clip = (s: string, max: number): string => (s.length > max ? s.slice(0, max) + '…' : s);

/** 检索词提取与截断（口径同依赖分析：中英文词项 + 概念片段，去重；超限按词长降序、同长保持提取序） */
function searchTerms(text: string): string[] {
  let terms = [...new Set([...extractTerms(text), ...conceptGrams(text)])];
  if (terms.length > MAX_TERMS) {
    terms = terms.map((t, i) => ({ t, i }))
      .sort((a, b) => b.t.length - a.t.length || a.i - b.i)
      .slice(0, MAX_TERMS).map(x => x.t);
  }
  return terms;
}

/**
 * 定位一条需求文本涉及的代码库。
 * opts.refresh=true：索引未建立、或某个已纳入分析的仓库没有同步记录 / 上次同步失败时，触发一次索引建立或更新
 * （同项目单飞，不等待）并返回 indexing=true；缺省只读，上述情况直接返回原因。
 */
export async function analyzeRepoFootprint(
  projectId: number, title: string, description: string, opts: { refresh?: boolean } = {},
): Promise<RepoFootprintDto> {
  const base: RepoFootprintDto = {
    available: false, indexing: false, narrowed: false, allInvolved: false, reason: null,
    indexedAt: null, stale: false, termCount: 0, totalRepoCount: 0, repos: [], excluded: [],
  };
  const text = plainText(String(title ?? '') + '\n' + String(description ?? ''));
  if (!text) return base;

  const ping = await codegraph.ping();
  if (!ping.available) return { ...base, reason: '代码图谱引擎不可用' };
  if (isIndexSyncing(projectId)) return { ...base, indexing: true };

  const idx = await queryOne<{ indexed_at: Date | string | null; last_error: string | null }>(
    'SELECT indexed_at, last_error FROM project_code_index WHERE project_id = $1', [projectId]);
  const rows = await query<RepoRow>(
    'SELECT provider, repo_id, name, dir, enabled, last_error FROM project_code_repo WHERE project_id = $1', [projectId]);
  const bound = await resolveBoundRepos(projectId, { syncIfMissing: false }).catch(() => [] as BoundRepo[]);
  const rowOf = new Map(rows.map(r => [r.provider + '|' + r.repo_id, r]));
  const keyOf = (r: BoundRepo): string => r.provider + '|' + r.repoId;
  const analyzed = bound.filter(r => rowOf.get(keyOf(r))?.enabled !== false);
  const excluded = bound.filter(r => rowOf.get(keyOf(r))?.enabled === false).map(r => ({ name: r.name }));
  const missing = analyzed.filter(r => { const row = rowOf.get(keyOf(r)); return !row || !row.dir; });
  const failed = analyzed.filter(r => { const row = rowOf.get(keyOf(r)); return !!row?.last_error; });
  const indexedAt = idx?.indexed_at ? new Date(idx.indexed_at).toISOString() : null;
  const withMeta = (patch: Partial<RepoFootprintDto>): RepoFootprintDto => ({
    ...base, indexedAt, totalRepoCount: bound.length, excluded, ...patch,
  });
  const startRefresh = (): RepoFootprintDto => {
    void refreshProjectIndex(projectId, 'analyze').catch(() => undefined);
    return { ...base, indexing: true, totalRepoCount: bound.length, excluded };
  };

  if (!idx?.indexed_at || missing.length) {
    if (opts.refresh) return startRefresh();
    return withMeta({
      reason: !idx?.indexed_at
        ? (idx?.last_error ? '代码索引建立失败：' + clip(idx.last_error, REASON_CLIP) : '代码索引尚未建立')
        : '代码索引尚未覆盖项目全部代码库',
    });
  }
  if (failed.length) {
    if (opts.refresh) return startRefresh();
    return withMeta({ reason: `代码库「${failed[0].name}」源码同步失败，未能参与定位` });
  }

  const root = projectCodeRoot(projectId);
  if (!existsSync(root)) return withMeta({ reason: '代码索引尚未建立' });

  // 检索与预算定时器竞速：work 落败后仍可能 reject，挂 no-op catch 防未处理拒绝
  let timer: NodeJS.Timeout | undefined;
  const work = (async (): Promise<{ ranked: RepoEvidence[]; termCount: number } | null> => {
    const terms = searchTerms(text);
    const [status, search] = await Promise.all([codegraph.status(root), codegraph.search(root, terms, SEARCH_LIMIT)]);
    if (!status.initialized || status.fileCount <= 0) return null;
    return {
      ranked: rankReposByEvidence(search, analyzed.map(r => ({
        key: keyOf(r), name: r.name, dir: rowOf.get(keyOf(r))!.dir || repoDirName(r),
      })), status.fileCount),
      termCount: terms.length,
    };
  })();
  work.catch(() => undefined);
  const budget = new Promise<undefined>(resolve => {
    timer = setTimeout(() => resolve(undefined), FOOTPRINT_BUDGET_MS);
    timer.unref?.();
  });
  const result = await Promise.race([work, budget]).catch(() => undefined);
  if (timer) clearTimeout(timer);
  const stale = !!indexedAt && Date.now() - new Date(indexedAt).getTime() > config.codeIndexRefreshIntervalMs * 2;
  // null = 磁盘上的索引不存在（记录为已建立但目录丢失）；undefined = 超时或检索异常
  if (result === null) return withMeta({ reason: '代码索引尚未建立', stale });
  if (!result) return withMeta({ reason: '代码图谱定位超时，请稍后重试', stale });
  const available: Partial<RepoFootprintDto> = { available: true, stale, termCount: result.termCount };

  const decision = decideRepoScope(result.ranked, analyzed.length);
  if (!decision.narrowed) return withMeta({ ...available, reason: decision.reason });
  const repos: RepoFootprintRepoDto[] = decision.involved.map(e => {
    const repo = analyzed.find(r => keyOf(r) === e.key)!;
    return {
      provider: repo.provider, repoId: repo.repoId, name: repo.name, webUrl: repo.webUrl,
      tier: e.tier, score: e.best, fileCount: e.fileCount, topFiles: e.topFiles,
    };
  });
  return withMeta({ ...available, narrowed: true, allInvolved: decision.allInvolved, repos });
}
