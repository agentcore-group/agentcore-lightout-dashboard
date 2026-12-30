import { exec, query, queryOne, withTx } from '../db/pool';
import { config } from '../config';
import { AdapterError } from '../domain/ports';
import { codegraph, type SearchHit, type TermHits } from '../adapters/codegraph';
import { ensureIndexForAnalysis, projectCodeRoot } from './code-index-service';
import { extractTerms, conceptGrams, hanRuns, plainText } from './text-terms';
// REQ-2026-1614（设计 §1.5/§1.6）：分级纯函数——作用域解析 + G 模板判强 + 弱原因 + 读时强度解析
import {
  parseTextScopes, detectExplicitPrerequisites, gradePair, resolveEdgeStrength, mentionScopes,
  type EdgeStrength, type ResolvedStrength, type WeakReason,
} from './dependency-grading';
import { addRequirementEvent } from './requirement-service';
import { advanceProject } from './queue-advance';

/**
 * 需求依赖分析：需求入队时，基于项目代码图谱判断它依赖哪些「尚未开发完成」的前序需求。
 *
 * 1. 代码足迹：把需求文本拆成词项（中文 n-gram + 英文标识符分段），逐项检索代码图谱，
 *    命中的文件 / 符号按「词的区分度 × 命中强度」加权，得到该需求预计涉及的代码范围。
 * 2. 比较对象：队列中排在该需求之前且未完成的条目，以及项目内进行中但不在队列的需求。
 * 3. 判定依据（任一成立即视为依赖，并保存依据供人工核对）：
 *    - mention：需求文本明确写有前序需求的需求编号；
 *    - code：两者的核心代码足迹重叠（相同符号、调用关系相邻、多个核心文件相同）；
 *    - concept：两者共用尚未出现在当前代码中的具体概念（前序需求要新建、本需求要使用）。
 * 4. 分析结果落库后交给队列调度（requirement-queue-service）：依赖全部完成才自动派发。
 *    分析失败不阻塞队列——条目按原串行规则（前面的需求都完成后）派发。
 */

export type DepReasonKind = 'code' | 'concept' | 'mention' | 'manual';

export interface DepEvidence {
  confidence?: 'high' | 'medium';
  files?: Array<{ path: string; selfScore: number; otherScore: number }>;
  symbols?: Array<{ name: string; filePath: string }>;
  adjacency?: Array<{ from: string; to: string }>;
  concepts?: string[];
  note?: string;
  /** REQ-2026-1614 additive：弱关联原因（strength='weak' 时持久化；旧 evidence 无此键读取回落空） */
  weakReasons?: WeakReason[];
  /** REQ-2026-1614 additive：证据来源作用域统计（如 {intent:2,excluded:1}） */
  scopes?: Record<string, number>;
  /** REQ-2026-1614 additive：强 mention 的 G 模板规则号与命中句（用户意图中明确前置） */
  ruleId?: string;
  matchedSentence?: string;
}

export interface DependencyStateDto {
  id: number;
  /** 依赖方自身的需求 id（边的 requirement_id 列）；注意不是被依赖方 */
  requirementId: number;
  /** 被依赖方（本条边等待的目标）需求 id（边的 depends_on_requirement_id 列）；
   *  循环等待检测与前端「已依赖排除」必须使用本字段（HD-BUG-1448-01） */
  dependsOnRequirementId: number;
  code: string;
  title: string;
  reqStatus: string;
  entryStatus: string | null;
  state: 'pending' | 'released';
  satisfied: boolean;
  /** REQ-2026-1492：目标已取消（需求级 cancelled 或队列条目级 cancelled）。
   *  为 true 时 satisfied 恒为 true（取消失效即满足）；前端据此渲染灰色「已取消·已解除」徽标与弹框文案 */
  targetCancelled: boolean;
  reasonKind: DepReasonKind;
  origin: 'auto' | 'manual';
  evidence: DepEvidence;
  /** REQ-2026-1614（设计 §5.1，additive）：解析后强度 strong 强依赖（阻塞）| weak 弱关联（不阻塞）| legacy 未分级旧边（按强处理） */
  strength: ResolvedStrength;
  /** 是否参与阻塞判定（= strength !== 'weak'）；调度/诊断/FE 共用 */
  blocking: boolean;
  /** 强度来源：manual（人工决定）| auto（分析判定）| null（legacy 无人工标记） */
  strengthOrigin: 'auto' | 'manual' | null;
  /** 人工决定原值（粘性，refresh 不覆盖）；无人工决定 null */
  manualStrength: 'strong' | 'weak' | null;
  /** 弱关联原因（strength='weak' 时非空；其余 []）；label 服务端中文，FE 直接渲染 */
  weakReasons: WeakReason[];
}

export interface ReqText {
  id: number;
  code: string;
  title: string;
  text: string;
  status: string;
  /** REQ-2026-1614：作用域解析需要原始 description/acceptance（text 仍为全文归一，检索口径不变） */
  description?: string;
  acceptance?: string;
}

interface ScoredFile { path: string; score: number }
interface ScoredNode { id: string; name: string; filePath: string; score: number }

/** 一个需求的代码足迹：检索命中的文件 / 符号（带权重）及其调用图邻居 */
export interface Footprint {
  files: ScoredFile[];
  /** 核心文件：得分不低于最高分的 CORE_FILE_RATIO */
  core: Set<string>;
  strongNodes: ScoredNode[];
  strongIds: Set<string>;
  names: Map<string, string>;
  adjacent: Map<string, Set<string>>;
  /** 文本中尚未出现在当前代码里的概念片段 */
  unknownConcepts: Set<string>;
  /** 调用图上的枢纽符号（同批次足迹共享），不作为相关性依据 */
  hubNodes: Set<string>;
  /** 足迹是否足够明确（最高文件分达到阈值）；不明确的足迹之间不做「代码重叠」判定 */
  strong: boolean;
}

const MAX_CANDIDATES = 60;
const SEARCH_LIMIT = 40;
const TOP_NODES = 12;
const CORE_FILE_RATIO = 0.3;
const STRONG_NODE_RATIO = 0.35;
const HUB_MIN_FOOTPRINTS = 5;
/** 调用图邻居数达到该值的符号视为枢纽符号 */
const HUB_NODE_DEGREE = 12;
const CONCEPT_THRESHOLD = 3;
/** 被多少个需求文本共同使用的概念片段视为模板套话 */
const BOILERPLATE_MIN_DOCS = 3;
/** 两个需求中逐字相同的长句达到该长度时，其中的概念片段视为套话 */
const SHARED_RUN_LENGTH = 6;
/** 足迹最低强度：需求文本只命中泛泛的词时得分很低，此时文件 / 调用关系上的「重合」多为噪声 */
const MIN_TOP_SCORE = 30;

/** 尚未出现在代码中的概念片段（在图谱中零命中） */
function unknownConcepts(text: string, hitsByTerm: Map<string, SearchHit[]>): Set<string> {
  return new Set(conceptGrams(text).filter(g => !(hitsByTerm.get(g)?.length)));
}

function buildFootprint(text: string, hitsByTerm: Map<string, SearchHit[]>, fileCount: number): Footprint {
  const fileScore = new Map<string, number>();
  const nodeScore = new Map<string, ScoredNode>();
  for (const term of extractTerms(text)) {
    const hits = hitsByTerm.get(term) ?? [];
    if (!hits.length) continue;
    const files = new Set(hits.map(h => h.filePath));
    // 词的区分度：命中文件越多越泛化；过于泛化的词（几乎处处出现）不参与定位
    const idf = Math.log(fileCount / (1 + files.size));
    if (idf < 0.6) continue;
    for (const h of hits) {
      const weight = idf * (1 + Math.min(h.score, 5) / 5) / Math.sqrt(files.size);
      fileScore.set(h.filePath, (fileScore.get(h.filePath) ?? 0) + weight);
      const prev = nodeScore.get(h.id);
      nodeScore.set(h.id, { id: h.id, name: h.name, filePath: h.filePath, score: (prev?.score ?? 0) + weight });
    }
  }
  const files: ScoredFile[] = [...fileScore.entries()].map(([path, score]) => ({ path, score })).sort((a, b) => b.score - a.score);
  const topFile = files[0]?.score ?? 0;
  const core = new Set(files.filter(f => f.score >= CORE_FILE_RATIO * topFile).slice(0, 6).map(f => f.path));
  const nodes = [...nodeScore.values()].sort((a, b) => b.score - a.score).slice(0, TOP_NODES);
  const topNode = nodes[0]?.score ?? 0;
  const strongNodes = nodes.filter(n => n.score >= STRONG_NODE_RATIO * topNode);
  const names = new Map<string, string>();
  for (const n of nodes) names.set(n.id, n.name);
  return {
    files, core, strongNodes, strongIds: new Set(strongNodes.map(n => n.id)), names,
    adjacent: new Map(), unknownConcepts: new Set(), hubNodes: new Set(), strong: topFile >= MIN_TOP_SCORE,
  };
}

/**
 * 批量计算需求文本的代码足迹（同一索引下一次性检索）。
 * 文件得分 = Σ(词的区分度 × 命中强度)，符号得分同理；并取每个强符号的一跳调用图邻居。
 */
export async function computeFootprints(root: string, texts: string[]): Promise<Footprint[]> {
  const terms = [...new Set(texts.flatMap(t => [...extractTerms(t), ...conceptGrams(t)]))];
  const [status, search] = await Promise.all([codegraph.status(root), codegraph.search(root, terms, SEARCH_LIMIT)]);
  const hitsByTerm = new Map<string, SearchHit[]>(search.map((t: TermHits) => [t.term, t.hits]));
  const fileCount = Math.max(status.fileCount, 1);
  const footprints = texts.map(t => {
    const fp = buildFootprint(t, hitsByTerm, fileCount);
    fp.unknownConcepts = unknownConcepts(t, hitsByTerm);
    return fp;
  });
  const nodeIds = [...new Set(footprints.flatMap(f => f.strongNodes.map(n => n.id)))];
  const neighbors = await codegraph.neighbors(root, nodeIds, 1);
  const adjacency = new Map(neighbors.map(n => [n.id, new Set(n.neighbors)]));
  // 枢纽符号：调用图上邻居极多的符号（通用工具函数、全局类型）与几乎所有代码「相邻」，不能作为相关性依据
  const hubNodes = new Set(neighbors.filter(n => n.neighbors.length >= HUB_NODE_DEGREE).map(n => n.id));
  for (const f of footprints) {
    f.hubNodes = hubNodes;
    for (const n of f.strongNodes) f.adjacent.set(n.id, adjacency.get(n.id) ?? new Set<string>());
  }
  return footprints;
}

function sharedConcepts(self: Footprint, other: Footprint): string[] {
  const four = [...self.unknownConcepts].filter(g => g.length === 4 && other.unknownConcepts.has(g));
  const three = [...self.unknownConcepts].filter(g => g.length === 3 && other.unknownConcepts.has(g)
    && !four.some(f => f.includes(g)));
  return [...new Set([...four, ...three])].sort((x, y) => y.length - x.length).slice(0, 8);
}

function conceptScore(shared: string[]): number {
  return shared.reduce((sum, g) => sum + (g.length >= 4 ? 2 : 1), 0);
}

/** 判定 self 是否依赖 other（两者足迹已算好）；不依赖返回 null。hubs = 多个需求共同命中的文件，不作为重合依据 */
export function evaluateDependency(
  self: Footprint, other: Footprint, hubs: Set<string>,
): { kind: DepReasonKind; evidence: DepEvidence } | null {
  const concepts = sharedConcepts(self, other);
  let symbols: ScoredNode[] = [];
  let adjacency: Array<{ from: string; to: string }> = [];
  let files: Array<{ path: string; selfScore: number; otherScore: number }> = [];
  // 仅当两个需求的代码足迹都足够明确时，才比较代码重合；泛泛的足迹之间「重合」没有意义
  if (self.strong && other.strong) {
    // 相同符号：对两者都是重点，且位于两者的核心文件中
    symbols = self.strongNodes.filter(n => other.strongIds.has(n.id) && !self.hubNodes.has(n.id)
      && self.core.has(n.filePath) && other.core.has(n.filePath));
    // 调用相邻：两端的符号都是重点且不是枢纽符号；同一对符号只计一次
    const seen = new Set<string>();
    const addPair = (from: ScoredNode, toId: string, toName: string) => {
      if (self.hubNodes.has(from.id) || self.hubNodes.has(toId)) return;
      const key = [from.id, toId].sort().join('|');
      if (seen.has(key)) return;
      seen.add(key);
      adjacency.push({ from: from.name, to: toName });
    };
    for (const n of self.strongNodes) {
      for (const nb of self.adjacent.get(n.id) ?? []) {
        if (other.strongIds.has(nb)) addPair(n, nb, other.names.get(nb) ?? nb);
      }
    }
    for (const n of other.strongNodes) {
      for (const nb of other.adjacent.get(n.id) ?? []) {
        const from = self.strongNodes.find(x => x.id === nb);
        if (from) addPair(from, n.id, n.name);
      }
    }
    const otherScore = new Map(other.files.map(f => [f.path, f.score]));
    files = [...self.core].filter(p => other.core.has(p) && !hubs.has(p))
      .map(p => ({ path: p, selfScore: Number((self.files.find(f => f.path === p)?.score ?? 0).toFixed(2)), otherScore: Number((otherScore.get(p) ?? 0).toFixed(2)) }));
  }
  const byCode = symbols.length > 0 || adjacency.length >= 2 || files.length >= 2;
  const byConcept = conceptScore(concepts) >= CONCEPT_THRESHOLD;
  if (!byCode && !byConcept) return null;
  const evidence: DepEvidence = {
    confidence: symbols.length + adjacency.length >= 2 || conceptScore(concepts) >= 5 ? 'high' : 'medium',
  };
  if (byCode) {
    if (symbols.length) evidence.symbols = symbols.slice(0, 6).map(n => ({ name: n.name, filePath: n.filePath }));
    if (adjacency.length) evidence.adjacency = adjacency.slice(0, 6);
    if (files.length) evidence.files = files;
  }
  if (concepts.length) evidence.concepts = concepts;
  return { kind: byCode ? 'code' : 'concept', evidence };
}

/** 代码重合判定中的「枢纽文件」：被足够多需求同时列为核心文件的文件（如公共工具、路由汇总），不代表需求相关 */
export function hubFilesOf(footprints: Footprint[]): Set<string> {
  const use = new Map<string, number>();
  for (const f of footprints) for (const p of f.core) use.set(p, (use.get(p) ?? 0) + 1);
  return new Set([...use.entries()].filter(([, n]) => n >= HUB_MIN_FOOTPRINTS).map(([p]) => p));
}

/** 去掉模板套话：多个需求文本共同使用的片段，或处在两个需求完全相同的长句（≥ 6 字）里的片段，
 *  只是统一的说明文字，不能说明两者共用一个尚未实现的功能 */
function dropBoilerplateConcepts(footprints: Footprint[], texts: string[]): void {
  const threshold = Math.max(BOILERPLATE_MIN_DOCS, Math.ceil(texts.length / 3));
  for (let i = 0; i < footprints.length; i++) {
    for (const gram of footprints[i].unknownConcepts) {
      if (texts.filter(t => t.includes(gram)).length >= threshold) {
        footprints[i].unknownConcepts.delete(gram);
        continue;
      }
      const inSharedRun = hanRuns(texts[i]).some(run => {
        for (let s = 0; s + SHARED_RUN_LENGTH <= run.length; s++) {
          const piece = run.slice(s, s + SHARED_RUN_LENGTH);
          if (piece.includes(gram) && texts.some((t, j) => j !== i && t.includes(piece))) return true;
        }
        return false;
      });
      if (inSharedRun) footprints[i].unknownConcepts.delete(gram);
    }
  }
}

async function loadCandidates(projectId: number, position: number): Promise<ReqText[]> {
  // 候选 = 前方未完成条目 + 不在队列的进行中需求；completed/cancelled 视同历史排除（REQ-2026-1468：
  // 已取消条目若仍作候选，其 entryStatus=cancelled 会令依赖方永远「无法自动满足」而卡死；目标重新入队后自然恢复候选）
  const select = 'SELECT r.id, r.code, r.title, r.description, r.acceptance, r.status';
  const preceding = await query<{ id: number | string; code: string; title: string; description: string; acceptance: string; status: string }>(
    select + ` FROM requirement_queue q JOIN requirement r ON r.id = q.requirement_id
     WHERE q.project_id = $1 AND q.position < $2 AND q.status NOT IN ('completed','cancelled') ORDER BY q.position LIMIT $3`,
    [projectId, position, MAX_CANDIDATES]);
  const inProgress = await query<typeof preceding[number]>(
    select + ` FROM requirement r
     WHERE r.project_id = $1 AND r.status IN ('sent','designing','dev','test','deploy')
       AND NOT EXISTS (SELECT 1 FROM requirement_queue q WHERE q.requirement_id = r.id)
     ORDER BY r.id DESC LIMIT $2`, [projectId, 20]);
  return [...preceding, ...inProgress].map(r => ({
    id: Number(r.id), code: r.code, title: r.title, status: r.status,
    text: plainText(r.title + ' ' + r.description + ' ' + r.acceptance),
    description: r.description, acceptance: r.acceptance,
  }));
}

interface AnalysisResult {
  deps: Array<{ requirement: ReqText; kind: DepReasonKind; evidence: DepEvidence; strength: EdgeStrength }>;
  footprint: Array<{ path: string; score: number }>;
}

/** 分析一个需求（位于队列 position 处）依赖哪些未完成的前序需求；只读，不落库、不推进队列 */
export async function analyzeDependencies(projectId: number, position: number, self: ReqText): Promise<AnalysisResult> {
  const ensured = await ensureIndexForAnalysis(projectId);
  if (!ensured.ok) {
    // 等待代码索引更新（索引刷新进行中，非分析失败）：携带错误码，由 analyzeQueueEntry 记为 waiting
    throw new AdapterError(ensured.reason, ensured.waiting ? 'INDEX_UPDATING' : undefined);
  }
  const root = projectCodeRoot(projectId);
  const candidates = await loadCandidates(projectId, position);
  const footprints = await computeFootprints(root, [self, ...candidates].map(t => t.text));
  const selfFp = footprints[0];
  const hubs = hubFilesOf(footprints);
  dropBoilerplateConcepts(footprints, [self, ...candidates].map(t => t.text));

  // REQ-2026-1614（设计 §1.6）：分级接入——检索形态不变（仍一次批量 codegraph 检索、词项来源全文，
  //  保证弱证据召回与现状一致）；作用域只影响分级。候选编号集一次 alternation 扫描 intentText → 强 mention 集
  // （替代原「全文子串命中即强」）；其余证据经 gradePair 一律弱关联带原因，评分永不升强。
  const scopedTexts = [self, ...candidates].map(t => parseTextScopes(t.title, t.description ?? '', t.acceptance ?? ''));
  const selfScoped = scopedTexts[0];
  const prereqByCode = new Map<string, { ruleId: string; sentence: string }>();
  for (const h of detectExplicitPrerequisites(selfScoped, candidates.map(c => c.code))) {
    if (!prereqByCode.has(h.code.toUpperCase())) prereqByCode.set(h.code.toUpperCase(), h);
  }
  const deps: AnalysisResult['deps'] = [];
  for (let i = 1; i < footprints.length; i++) {
    const other = candidates[i - 1];
    const hit = evaluateDependency(selfFp, footprints[i], hubs);
    const prerequisite = other.code ? prereqByCode.get(other.code.toUpperCase()) ?? null : null;
    const graded = gradePair({
      self: selfScoped, other: scopedTexts[i], otherCode: other.code, hit,
      prerequisite, mentionScopes: mentionScopes(selfScoped, other.code),
    });
    if (!graded) continue; // 无关：不落边
    if (graded.strength === 'strong') {
      deps.push({
        requirement: other, kind: 'mention', strength: 'strong',
        evidence: {
          confidence: 'high', ruleId: graded.ruleId, matchedSentence: graded.matchedSentence,
          note: '用户意图中明确前置：' + (graded.matchedSentence ?? ''),
        },
      });
    } else {
      const evidence: DepEvidence = {
        ...(hit?.evidence ?? {}),
        confidence: graded.weakScore >= 5 ? 'high' : 'medium',
        weakReasons: graded.weakReasons, scopes: graded.scopes,
      };
      if (!hit) evidence.note = '需求文本中引用了需求编号 ' + other.code;
      deps.push({ requirement: other, kind: hit?.kind ?? 'mention', strength: 'weak', evidence });
    }
  }
  return { deps, footprint: selfFp.files.slice(0, 5).map(f => ({ path: f.path, score: Number(f.score.toFixed(1)) })) };
}

const inflight = new Map<number, { promise: Promise<void>; startedAt: number }>();

/** 后台分析整体收敛超时：超时拒绝（AdapterError），由 analyzeQueueEntry 的 catch 收敛 failed，
 *  避免 analyzing 孤儿永久停留（ensureIndex 索引等待 180s + codegraph 查询 60s 均在此上限内）。 */
function withAnalysisTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new AdapterError(`依赖分析超时（${Math.round(ms / 1000)}s）未收敛，已自动收敛为失败`)), ms);
    p.then(v => { clearTimeout(timer); resolve(v); }, e => { clearTimeout(timer); reject(e); });
  });
}

/** 分析某队列条目的依赖并落库（仅排队中的条目；同一条目不并发）。
 *  trigger='refresh'（依赖保鲜/拆分后全量重分析）：事件按 edge-diff 纪律——auto 边集无变化静默刷新，
 *  有增删才写一条 dep_refreshed；入队路径（缺省 enqueue）文案与行为逐字不变。
 *  footprint 落库统一携带 base（各启用仓库 head_sha 基线），供保鲜漂移检测（零 DDL，additive）。 */
export function analyzeQueueEntry(entryId: number, opts?: { trigger?: 'enqueue' | 'refresh' }): Promise<void> {
  const running = inflight.get(entryId);
  // 去重：同一条目复用已在跑的 promise；但超过收敛上限仍未结算的视为孤儿，绕过重驱（旧 promise 由自身超时/启动恢复收敛）
  if (running && Date.now() - running.startedAt < config.dependencyAnalysisTimeoutMs + 30_000) return running.promise;
  const task = (async (): Promise<void> => {
    const entry = await queryOne<{ id: number; project_id: number; requirement_id: number; position: number; status: string }>(
      'SELECT id, project_id, requirement_id, position, status FROM requirement_queue WHERE id = $1', [entryId]);
    if (!entry || entry.status !== 'pending') return;
    const projectId = Number(entry.project_id);
    const requirementId = Number(entry.requirement_id);
    const trigger = opts?.trigger ?? 'enqueue';
    // refresh 路径：记录旧「生效强边集」（auto 非 released 且解析强度 ≠ weak；legacy 计强，D12），
    // 供 edge-diff 事件判定——弱边增删静默，不写时间线
    const oldTargets = trigger === 'refresh'
      ? new Set((await query<{ depends_on_requirement_id: number }>(
          `SELECT depends_on_requirement_id FROM requirement_dependency_edge
           WHERE entry_id = $1 AND origin = 'auto' AND state <> 'released'
             AND NOT (manual_strength = 'weak' OR (manual_strength IS NULL AND strength = 'weak'))`,
          [entryId])).map(r => Number(r.depends_on_requirement_id)))
      : null;
    // 分析基线：当前各启用仓库 head_sha（保鲜漂移检测用；随 footprint additive 落库）
    const repoRows = await query<{ provider: string; repo_id: string; head_sha: string }>(
      'SELECT provider, repo_id, head_sha FROM project_code_repo WHERE project_id = $1 AND enabled', [projectId]);
    const base: Record<string, string> = {};
    for (const r of repoRows) base[r.provider + '|' + r.repo_id] = r.head_sha;
    // REQ-2026-1737（R4 契约 4，设计 §7.1）：标记 UPDATE 升级为条件 UPDATE 领取（跨 Pod 行级互斥，R2 范式）。
    // 谓词覆盖全部合法触发态（none/done/failed/waiting 均 ≠'analyzing' → 可领）；新鲜 analyzing（他 Pod 在途）→ 0 行 → 跳过。
    // stale TTL 15min ≫ 分析上界（单条 1–2s、含索引等待 ≤180s）：崩溃残留 analyzing 超龄后可重领（自愈，无需独立收敛作业）。
    // 领取令牌以 dep_claim_at::text 回传（timestamptz 微秒精度；JS Date 仅毫秒精度，文本往返避免截断导致守卫误判）。
    let claimToken: string | null = null;
    if (config.crossPodGuards) {
      const claim = await queryOne<{ id: number; dep_claim_at: string }>(
        `UPDATE requirement_queue SET dep_status = 'analyzing', dep_error = NULL, dep_claim_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND status = 'pending'
           AND (dep_status <> 'analyzing' OR dep_claim_at < NOW() - ($2::double precision * INTERVAL '1 millisecond'))
         RETURNING id, dep_claim_at::text AS dep_claim_at`,
        [entryId, config.depClaimStaleMs]);
      if (!claim) return; // 他 Pod 正在分析：跳过（调用方派发闸门读 dep_status，analyzing 条目不会被派发，正确性不变）
      claimToken = claim.dep_claim_at;
    } else {
      // off 回退档：逐字现状标记（非抢占）
      await exec(
        "UPDATE requirement_queue SET dep_status = 'analyzing', dep_error = NULL, updated_at = NOW() WHERE id = $1 AND status = 'pending'",
        [entryId]);
    }
    try {
      const row = await queryOne<{ code: string; title: string; description: string; acceptance: string; status: string }>(
        'SELECT code, title, description, acceptance, status FROM requirement WHERE id = $1', [requirementId]);
      if (!row) throw new AdapterError('需求不存在');
      const self: ReqText = {
        id: requirementId, code: row.code, title: row.title, status: row.status,
        text: plainText(row.title + ' ' + row.description + ' ' + row.acceptance),
        description: row.description, acceptance: row.acceptance,
      };
      const result = await withAnalysisTimeout(analyzeDependencies(projectId, Number(entry.position), self), config.dependencyAnalysisTimeoutMs);
      await withTx(async tx => {
        const ids = result.deps.map(d => d.requirement.id);
        // REQ-2026-1614（D8）：清旧 auto 边排除人工标记行——人工升级过的 auto 边即使证据消失也不被删
        await tx.exec(
          `DELETE FROM requirement_dependency_edge WHERE entry_id = $1 AND origin = 'auto' AND state <> 'released'
             AND manual_strength IS NULL AND depends_on_requirement_id <> ALL($2::bigint[])`,
          [entryId, ids]);
        for (const d of result.deps) {
          // REQ-2026-1614（D5/D8）：INSERT 携带 auto 强度；upsert 永不写 manual_strength/manual_by/manual_at，
          // manual_strength 非空的边 auto 强度冻结（人工降级后命中前置语法仍弱、人工升级后证据消失仍强）；
          // released 保留 CASE 逐字不变
          await tx.exec(
            `INSERT INTO requirement_dependency_edge (project_id, entry_id, requirement_id, depends_on_requirement_id, reason_kind, evidence, origin, state, strength, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6::jsonb,'auto','pending',$7,NOW())
             ON CONFLICT (entry_id, depends_on_requirement_id) DO UPDATE SET reason_kind = EXCLUDED.reason_kind,
               evidence = EXCLUDED.evidence, project_id = EXCLUDED.project_id, requirement_id = EXCLUDED.requirement_id,
               strength = CASE WHEN requirement_dependency_edge.manual_strength IS NOT NULL THEN requirement_dependency_edge.strength ELSE EXCLUDED.strength END,
               state = CASE WHEN requirement_dependency_edge.state = 'released' THEN 'released' ELSE 'pending' END, updated_at = NOW()`,
            [projectId, entryId, requirementId, d.requirement.id, d.kind, JSON.stringify(d.evidence), d.strength]);
        }
        // R4 on：终态写追加领取令牌归属守卫——0 行 ⇒ 领取已失效（极端 stale 重领）⇒ 抛错回滚整个边事务
        // （DELETE+INSERT 一并撤销），败者不污染胜者结果（设计 §7.1）；off 逐字现状
        const doneRows = await tx.exec(
          "UPDATE requirement_queue SET dep_status = 'done', dep_analyzed_at = NOW(), dep_error = NULL, footprint = $2::jsonb, updated_at = NOW() WHERE id = $1"
          + (claimToken !== null ? " AND dep_status = 'analyzing' AND dep_claim_at = $3::timestamptz" : ''),
          claimToken !== null
            ? [entryId, JSON.stringify({ files: result.footprint, base }), claimToken]
            : [entryId, JSON.stringify({ files: result.footprint, base })]);
        if (claimToken !== null && doneRows === 0) {
          throw new Error('依赖分析领取已失效（他 Pod 已重领），丢弃本轮结果');
        }
      });
      if (trigger === 'refresh') {
        // edge-diff 纪律（仿 observeTeamTask 边沿先例）：按「生效强边集」判增删（D12）——
        // 强边集无变化 → 静默刷新，不写时间线；弱边增删静默
        const strongDeps = result.deps.filter(d => d.strength === 'strong');
        const newTargets = new Set(strongDeps.map(d => d.requirement.id));
        const added = strongDeps.filter(d => !oldTargets!.has(d.requirement.id));
        const removedIds = [...oldTargets!].filter(id => !newTargets.has(id));
        if (added.length || removedIds.length) {
          const removed = removedIds.length
            ? await query<{ id: number; code: string }>('SELECT id, code FROM requirement WHERE id = ANY($1::bigint[])', [removedIds])
            : [];
          const parts: string[] = [];
          if (added.length) parts.push('新增等待 ' + added.map(d => d.requirement.code).join('、'));
          if (removed.length) parts.push('解除对 ' + removed.map(r => r.code).join('、') + ' 的等待');
          await addRequirementEvent(requirementId, 'dep_refreshed', null,
            `依赖保鲜重分析（代码已演进）：${parts.join('；')}`,
            {
              added: added.map(d => ({ requirementId: d.requirement.id, code: d.requirement.code })),
              removed: removed.map(r => ({ requirementId: Number(r.id), code: r.code })),
              footprint: result.footprint,
            });
        }
      } else if (result.deps.length) {
        // REQ-2026-1614（D12）：入队文案区分强依赖等待与弱关联参考；全空路径文案逐字不变
        const strong = result.deps.filter(d => d.strength === 'strong');
        const weakCount = result.deps.length - strong.length;
        const weakNote = weakCount ? `；弱关联 ${weakCount} 项（不阻塞，供参考）` : '';
        const message = strong.length
          ? `依赖分析完成：等待 ${strong.length} 个强依赖完成后自动派发（${strong.map(d => d.requirement.code).join('、')}）${weakNote}`
          : `依赖分析完成：无强依赖，可并行派发${weakNote}`;
        await addRequirementEvent(requirementId, 'dep_analyzed', null, message,
          { deps: result.deps.map(d => ({ requirementId: d.requirement.id, code: d.requirement.code, reasonKind: d.kind, strength: d.strength })), footprint: result.footprint });
      } else {
        await addRequirementEvent(requirementId, 'dep_analyzed', null,
          '依赖分析完成：不依赖任何未完成的前序需求，可并行派发', { deps: [], footprint: result.footprint });
      }
    } catch (e) {
      const reason = (e instanceof Error ? e.message : String(e)).slice(0, 500);
      // R4 on：waiting/failed 终态写同款领取令牌守卫——0 行 ⇒ 领取已失效 ⇒ 跳过时间线（败者零留痕，设计 §7.1）
      const tokenGuard = claimToken !== null ? " AND dep_status = 'analyzing' AND dep_claim_at = $3::timestamptz" : '';
      const tokenParams = (params: unknown[]): unknown[] => claimToken !== null ? [...params, claimToken] : params;
      if (e instanceof AdapterError && e.code === 'INDEX_UPDATING') {
        // 等待代码索引更新（非失败）：条目仍按排队顺序派发，索引刷新结束后自动重新分析
        const n = await exec("UPDATE requirement_queue SET dep_status = 'waiting', dep_analyzed_at = NOW(), dep_error = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending'" + tokenGuard,
          tokenParams([entryId, reason]));
        if (claimToken === null || n > 0) {
          await addRequirementEvent(requirementId, 'dep_analysis_waiting', null,
            `依赖分析等待中：${reason}；索引更新完成后自动分析，在此之前按排队顺序派发（前面的需求完成后自动发送）`, {});
        }
      } else {
        const n = await exec("UPDATE requirement_queue SET dep_status = 'failed', dep_analyzed_at = NOW(), dep_error = $2, updated_at = NOW() WHERE id = $1" + tokenGuard,
          tokenParams([entryId, reason]));
        if (claimToken === null || n > 0) {
          await addRequirementEvent(requirementId, 'dep_analysis_failed', null,
            `依赖分析失败：${reason}；按排队顺序派发（前面的需求完成后自动发送）`, {});
        }
      }
    } finally {
      void advanceProject(projectId).catch(() => undefined);
    }
  })();
  const tracked = task.finally(() => { const cur = inflight.get(entryId); if (cur?.promise === tracked) inflight.delete(entryId); });
  inflight.set(entryId, { promise: tracked, startedAt: Date.now() });
  return tracked;
}

/** 代码索引建立或更新成功后：对之前分析失败的排队条目补做分析 */
export async function reanalyzeFailedEntries(projectId: number): Promise<void> {
  const rows = await query<{ id: number }>(
    "SELECT id FROM requirement_queue WHERE project_id = $1 AND status = 'pending' AND dep_status = 'failed'", [projectId]);
  for (const r of rows) await analyzeQueueEntry(Number(r.id));
}

/** 启动恢复（经验总结 2026-12-28）：重启后内存 inflight 失效，遗留 analyzing 的排队条目会永久孤儿。
 *  收敛为 failed（按排队顺序串行派发兜底；索引就绪后 reanalyzeFailedEntries 自动补分析）。返回收敛条数。
 *  与 recoverStaleTasks/recoverStaleRefactorPlans 同范式，经 backgroundGate.compensate 启动调用。 */
export async function recoverStaleDependencyAnalysis(): Promise<number> {
  const rows = await query<{ id: number; requirement_id: number }>(
    "SELECT id, requirement_id FROM requirement_queue WHERE status = 'pending' AND dep_status = 'analyzing'");
  if (!rows.length) return 0;
  const reason = '服务重启，依赖分析中断，已收敛为失败（按排队顺序派发，索引就绪后自动重新分析）';
  await exec(
    "UPDATE requirement_queue SET dep_status = 'failed', dep_analyzed_at = NOW(), dep_error = $1, updated_at = NOW() WHERE status = 'pending' AND dep_status = 'analyzing'",
    [reason]);
  for (const r of rows) {
    await addRequirementEvent(Number(r.requirement_id), 'dep_analysis_failed', null, `依赖分析失败：${reason}`, {}).catch(() => undefined);
  }
  return rows.length;
}

/** 周期收敛（队列 30s tick 调用）：analyzing 且 updated_at 早于「收敛上限 + 宽限」的排队条目 → failed。
 *  覆盖「后台 promise 孤儿化但进程未重启」的场景（与启动恢复互补）；正常在途分析由 withAnalysisTimeout 先行收敛，
 *  本函数是兜底。终态 UPDATE 带 dep_status='analyzing' 守卫，避免与后台任务的终态写入相互覆盖。返回收敛条数。 */
export async function sweepStaleDependencyAnalysis(): Promise<number> {
  const cutoff = new Date(Date.now() - config.dependencyAnalysisTimeoutMs - 30_000).toISOString();
  const rows = await query<{ id: number; requirement_id: number }>(
    "SELECT id, requirement_id FROM requirement_queue WHERE status = 'pending' AND dep_status = 'analyzing' AND updated_at < $1",
    [cutoff]);
  if (!rows.length) return 0;
  const reason = `依赖分析超时（>${Math.round(config.dependencyAnalysisTimeoutMs / 1000)}s）未收敛，已自动收敛为失败`;
  let n = 0;
  for (const r of rows) {
    const changed = await exec(
      "UPDATE requirement_queue SET dep_status = 'failed', dep_analyzed_at = NOW(), dep_error = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending' AND dep_status = 'analyzing'",
      [r.id, reason]);
    if (changed) {
      n += changed;
      await addRequirementEvent(Number(r.requirement_id), 'dep_analysis_failed', null, `依赖分析失败：${reason}；按排队顺序派发（前面的需求完成后自动发送）`, {}).catch(() => undefined);
    }
  }
  return n;
}

/** 代码索引刷新结束后：处理等待索引更新的排队条目（dep_status='waiting'）。
 *  indexError 为空表示索引可用 → 立即重新分析；不为空表示刷新后仍没有可用索引 → 记为分析失败并带上索引的失败原因，
 *  避免条目在没有任何自动重试来源的情况下一直停留在等待状态。 */
export async function reanalyzeWaitingEntries(projectId: number, indexError: string | null): Promise<void> {
  const rows = await query<{ id: number; requirement_id: number }>(
    "SELECT id, requirement_id FROM requirement_queue WHERE project_id = $1 AND status = 'pending' AND dep_status = 'waiting'", [projectId]);
  for (const r of rows) {
    if (indexError === null) {
      await analyzeQueueEntry(Number(r.id));
      continue;
    }
    const reason = indexError.slice(0, 500);
    await exec("UPDATE requirement_queue SET dep_status = 'failed', dep_analyzed_at = NOW(), dep_error = $2, updated_at = NOW() WHERE id = $1 AND status = 'pending' AND dep_status = 'waiting'",
      [r.id, reason]);
    await addRequirementEvent(Number(r.requirement_id), 'dep_analysis_failed', null,
      `依赖分析失败：${reason}；按排队顺序派发（前面的需求完成后自动发送）`, {});
  }
}

/** 全量重分析（依赖保鲜/热点拆分收敛共用）：对全部 pending 条目重算依赖（区别于只补 failed）。
 *  逐条复用 analyzeQueueEntry（trigger='refresh'：edge-diff 事件纪律、事务清旧 auto 边、released/manual 保留、
 *  inflight 去重）；串行执行成本有界（索引就绪时单条 1–2s）；单条失败不中断（failed 回退串行纪律兜底）。
 *  skipEntryId：热点拆分收敛时跳过重构条目自身。 */
export async function reanalyzeAllPending(projectId: number, opts?: { skipEntryId?: number }): Promise<void> {
  const rows = await query<{ id: number }>(
    "SELECT id FROM requirement_queue WHERE project_id = $1 AND status = 'pending' ORDER BY position", [projectId]);
  for (const r of rows) {
    if (opts?.skipEntryId != null && Number(r.id) === opts.skipEntryId) continue;
    await analyzeQueueEntry(Number(r.id), { trigger: 'refresh' }).catch(() => undefined);
  }
}

/** 项目全部依赖边及其当前满足情况（队列列表与调度共用同一口径） */
export async function loadDependencyStates(projectId: number): Promise<Map<number, DependencyStateDto[]>> {
  const rows = await query<{
    id: number; entry_id: number; requirement_id: number; depends_on_requirement_id: number;
    reason_kind: DepReasonKind; evidence: unknown; origin: 'auto' | 'manual'; state: 'pending' | 'released';
    strength: string | null; manual_strength: string | null;
    dep_code: string | null; dep_title: string | null; dep_req_status: string | null; dep_entry_status: string | null;
  }>(
    `SELECT d.id, d.entry_id, d.requirement_id, d.depends_on_requirement_id, d.reason_kind, d.evidence, d.origin, d.state,
       d.strength, d.manual_strength,
       r.code AS dep_code, r.title AS dep_title, r.status AS dep_req_status, q.status AS dep_entry_status
     FROM requirement_dependency_edge d
     LEFT JOIN requirement r ON r.id = d.depends_on_requirement_id
     LEFT JOIN requirement_queue q ON q.requirement_id = d.depends_on_requirement_id AND q.project_id = d.project_id
     WHERE d.project_id = $1`, [projectId]);
  const out = new Map<number, DependencyStateDto[]>();
  for (const r of rows) {
    const done = r.dep_req_status === 'done' || r.dep_entry_status === 'completed'; // REQ-2026-1740：online 并入 done
    // REQ-2026-1492：取消失效即满足——目标需求级 cancelled 或队列条目级 cancelled 视同满足，
    // 覆盖历史存量边与未走释放入口的路径（外部工作项首次入库即 cancelled、释放 best-effort 失败等）；
    // done 口径（done/completed，REQ-2026-1740 online 并入 done）一字不改，failed 不在其中（阻塞语义不变）
    const targetCancelled = r.dep_req_status === 'cancelled' || r.dep_entry_status === 'cancelled';
    // REQ-2026-1614（D6）：读时强度解析单一口径；satisfied 计算（released/done/targetCancelled）逐字不变
    const resolved = resolveEdgeStrength(r);
    const evidence = (r.evidence ?? {}) as DepEvidence;
    const dto: DependencyStateDto = {
      id: Number(r.id),
      requirementId: Number(r.requirement_id),
      dependsOnRequirementId: Number(r.depends_on_requirement_id),
      code: r.dep_code ?? '（已删除）',
      title: r.dep_title ?? '',
      reqStatus: r.dep_req_status ?? '',
      entryStatus: r.dep_entry_status,
      state: r.state,
      satisfied: r.state === 'released' || done || targetCancelled,
      targetCancelled,
      reasonKind: r.reason_kind,
      origin: r.origin,
      evidence,
      strength: resolved.strength,
      blocking: resolved.blocking,
      strengthOrigin: resolved.strengthOrigin,
      manualStrength: r.manual_strength === 'strong' || r.manual_strength === 'weak' ? r.manual_strength : null,
      weakReasons: resolved.strength === 'weak' ? (evidence.weakReasons ?? []) : [],
    };
    const list = out.get(Number(r.entry_id)) ?? [];
    list.push(dto);
    out.set(Number(r.entry_id), list);
  }
  return out;
}

/** 按 id 读取依赖关系（校验项目归属），不存在或不属于该项目返回 null */
export async function findDependency(projectId: number, depId: number): Promise<{ id: number } | null> {
  const row = await queryOne<{ id: number }>(
    'SELECT id FROM requirement_dependency_edge WHERE id = $1 AND project_id = $2', [depId, projectId]);
  return row ? { id: Number(row.id) } : null;
}

/** 解除一条依赖（人工忽略 / 立即派发时越过），并写需求时间线 */
export async function releaseDependency(depId: number, note: string): Promise<void> {
  const row = await queryOne<{ id: number; project_id: number; requirement_id: number; depends_on_requirement_id: number; state: string }>(
    'SELECT id, project_id, requirement_id, depends_on_requirement_id, state FROM requirement_dependency_edge WHERE id = $1', [depId]);
  if (!row) throw new AdapterError('依赖关系不存在');
  if (row.state !== 'released') {
    await exec("UPDATE requirement_dependency_edge SET state = 'released', updated_at = NOW() WHERE id = $1", [depId]);
    const dep = await queryOne<{ code: string }>('SELECT code FROM requirement WHERE id = $1', [row.depends_on_requirement_id]);
    await addRequirementEvent(Number(row.requirement_id), 'dep_released', null,
      `已解除对需求 ${dep?.code ?? row.depends_on_requirement_id} 的依赖${note ? '：' + note : ''}`, { dependsOnRequirementId: Number(row.depends_on_requirement_id) });
  }
}

/** 立即派发等人工越过场景：解除该条目全部未满足的「阻塞性」依赖（REQ-2026-1614 D13：
 *  SQL 口径 = resolveEdgeStrength ≠ weak，legacy 保留——对存量数据行为逐字一致；
 *  弱边本就不阻塞，不解除、不写事件，避免噪声） */
export async function releaseUnsatisfiedDependencies(entryId: number, note: string): Promise<number> {
  const rows = await query<{ id: number }>(
    `SELECT d.id FROM requirement_dependency_edge d
     LEFT JOIN requirement r ON r.id = d.depends_on_requirement_id
     LEFT JOIN requirement_queue q ON q.requirement_id = d.depends_on_requirement_id AND q.project_id = d.project_id
     WHERE d.entry_id = $1 AND d.state = 'pending'
       AND NOT (d.manual_strength = 'weak' OR (d.manual_strength IS NULL AND d.strength = 'weak'))
       AND COALESCE(r.status, '') NOT IN ('done') AND COALESCE(q.status, '') <> 'completed'`, [entryId]);
  for (const r of rows) await releaseDependency(Number(r.id), note);
  return rows.length;
}

/** REQ-2026-1492：目标需求被取消时，释放同项目所有指向它的 pending 依赖边。
 *  复用 releaseDependency（state='released' + 依赖方时间线 dep_released，note 注明目标已取消）；
 *  逐边 best-effort：单边失败不影响其它边，更不阻塞取消收敛 / transition 结果
 *  （漏释放的边由 loadDependencyStates 的 cancelled 视同满足口径兜底，调度不受影响）。
 *  只取 state='pending' 边（命中既有 idx_req_dep_target 索引）；已 released 边不重复处理、不产生重复事件。 */
export async function releaseDependenciesOnCancelledTarget(projectId: number, requirementId: number): Promise<number> {
  const rows = await query<{ id: number }>(
    "SELECT id FROM requirement_dependency_edge WHERE project_id = $1 AND depends_on_requirement_id = $2 AND state = 'pending'",
    [projectId, requirementId]);
  let released = 0;
  for (const r of rows) {
    try {
      await releaseDependency(Number(r.id), '目标需求已取消，自动解除等待');
      released++;
    } catch { /* best-effort：单边失败跳过，口径兜底保证不卡死 */ }
  }
  return released;
}

/** 人工添加依赖：entry 等待另一需求完成。禁止形成循环等待（目标不得直接或间接等待 entry） */
export async function addManualDependency(projectId: number, entryId: number, dependsOnRequirementId: number): Promise<void> {
  const entry = await queryOne<{ project_id: number; requirement_id: number; status: string }>(
    'SELECT project_id, requirement_id, status FROM requirement_queue WHERE id = $1 AND project_id = $2', [entryId, projectId]);
  if (!entry) throw new AdapterError('队列条目不存在');
  if (entry.status !== 'pending') throw new AdapterError('只有排队中的条目可以添加依赖');
  const target = await queryOne<{ id: number; project_id: number; status: string; code: string }>(
    'SELECT id, project_id, status, code FROM requirement WHERE id = $1', [dependsOnRequirementId]);
  if (!target || Number(target.project_id) !== projectId) throw new AdapterError('被依赖的需求不存在或不属于当前项目');
  if (Number(target.id) === Number(entry.requirement_id)) throw new AdapterError('不能依赖需求自身');
  if (target.status === 'done') throw new AdapterError(`需求 ${target.code} 已完成，无需等待`); // REQ-2026-1740：online 并入 done
  await assertNoWaitingCycle(projectId, Number(entry.requirement_id), Number(target.id), '添加');
  // REQ-2026-1614（D7）：人工添加依赖恒为强且粘性（manual_strength='strong'，refresh 不覆盖）
  await exec(
    `INSERT INTO requirement_dependency_edge (project_id, entry_id, requirement_id, depends_on_requirement_id, reason_kind, evidence, origin, state, strength, manual_strength, manual_at, updated_at)
     VALUES ($1,$2,$3,$4,'manual','{"note":"人工添加"}'::jsonb,'manual','pending','strong','strong',NOW(),NOW())
     ON CONFLICT (entry_id, depends_on_requirement_id) DO UPDATE SET state = 'pending', origin = 'manual', reason_kind = 'manual',
       manual_strength = 'strong', manual_at = NOW(), updated_at = NOW()`,
    [projectId, entryId, entry.requirement_id, dependsOnRequirementId]);
  await addRequirementEvent(Number(entry.requirement_id), 'dep_added', null,
    `已手动添加依赖：等待需求 ${target.code} 完成后自动派发`, { dependsOnRequirementId });
}

/** 循环等待检测（HD-BUG-1448-01 算法保留：waiting 图按 dependsOnRequirementId、seen+stack DFS）。
 *  REQ-2026-1614（§4.2）：waiting 图只收未满足「阻塞性」边（与派发同口径；legacy 保留）——
 *  对存量数据（无弱边）行为逐字一致。人工添加与人工升级为强共用本检测。 */
async function assertNoWaitingCycle(projectId: number, entryRequirementId: number, targetRequirementId: number, verb: '添加' | '升级'): Promise<void> {
  const states = await loadDependencyStates(projectId);
  const entries = await query<{ id: number; requirement_id: number }>(
    'SELECT id, requirement_id FROM requirement_queue WHERE project_id = $1', [projectId]);
  const waiting = new Map<number, number[]>();
  for (const e of entries) {
    // waiting 图：需求 → 它等待的「被依赖方」需求 id 列表（HD-BUG-1448-01：此前误用依赖方自身 id，全自环致循环检测失效）
    const unsatisfied = (states.get(Number(e.id)) ?? []).filter(d => !d.satisfied && d.blocking).map(d => d.dependsOnRequirementId);
    if (unsatisfied.length) waiting.set(Number(e.requirement_id), unsatisfied);
  }
  const seen = new Set<number>();
  const stack = [targetRequirementId];
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === entryRequirementId) throw new AdapterError(`${verb}后会形成循环等待，已拒绝`);
    if (seen.has(cur)) continue;
    seen.add(cur);
    stack.push(...(waiting.get(cur) ?? []));
  }
}

/** REQ-2026-1614（设计 §3.1，D7）：人工升级/降级一条依赖边的强度（粘性 manual_strength，refresh 不覆盖）。
 *  仅 pending 边可调整；升级为强复用循环等待检测；降级无需检测。strength 列（auto 历史值）不动。
 *  解除沿用既有 releaseDependency（DELETE 端点），本函数不处理 released 边。 */
export async function adjustDependencyStrength(
  projectId: number, depId: number, strength: EdgeStrength, note: string | undefined, operator: string,
): Promise<void> {
  const row = await queryOne<{
    id: number; requirement_id: number; depends_on_requirement_id: number; state: string;
    strength: string | null; manual_strength: string | null;
  }>(
    'SELECT id, requirement_id, depends_on_requirement_id, state, strength, manual_strength FROM requirement_dependency_edge WHERE id = $1 AND project_id = $2',
    [depId, projectId]);
  if (!row) throw new AdapterError('依赖关系不存在或不属于当前项目');
  if (row.state !== 'pending') throw new AdapterError('已解除的依赖请先重新添加');
  const from = resolveEdgeStrength(row).strength;
  if (strength === 'strong') {
    await assertNoWaitingCycle(projectId, Number(row.requirement_id), Number(row.depends_on_requirement_id), '升级');
  }
  await exec(
    'UPDATE requirement_dependency_edge SET manual_strength = $2, manual_by = $3, manual_at = NOW(), updated_at = NOW() WHERE id = $1',
    [depId, strength, operator.slice(0, 64)]);
  const dep = await queryOne<{ code: string }>('SELECT code FROM requirement WHERE id = $1', [row.depends_on_requirement_id]);
  const label = (s: ResolvedStrength): string => s === 'strong' ? '强依赖' : s === 'weak' ? '弱关联' : '未分级（按强依赖处理）';
  await addRequirementEvent(Number(row.requirement_id), 'dep_strength_adjusted', null,
    `已人工${strength === 'strong' ? '升级' : '降级'}对需求 ${dep?.code ?? row.depends_on_requirement_id} 的依赖：${label(from)}→${label(strength)}${note ? '：' + note : ''}`,
    { dependsOnRequirementId: Number(row.depends_on_requirement_id), from, to: strength, note: note ?? null });
  // 降级可能放行、升级可能新增阻塞：立即推进一次
  void advanceProject(projectId).catch(() => undefined);
}
