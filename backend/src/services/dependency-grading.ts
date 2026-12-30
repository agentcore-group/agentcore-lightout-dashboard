// REQ-2026-1614（设计 docs/design/2026-12-20-req-2026-1614-dependency-strength-grading.md §1/§2，D1-D6/D14）：
// 依赖强度分级纯函数模块——文本作用域解析 + 封闭前置语法（G1–G9）判强 + 弱关联原因码 + 读时强度解析。
// 2026-12-22 增补 G7–G9（设计 docs/design/2026-12-22-dependency-grading-prerequisite-recall.md）：
// 覆盖「X 是（本需求的）下游延伸」「前置：按 X 接入…后」等显式前置表述；作用域纪律不变（仍只消费 intent + 非套话 acceptance）。
// 无 IO、无副作用、无运行期跨模块依赖（仅 text-terms 纯函数）；分析链路、调度消费点、离线回放脚本与单测共用同一口径。
// 实现纪律（D2/D3，验收标准 6）：判强仅两条通道——用户意图作用域命中 G 模板 / 人工决定；
// 普通编号引用、同文件、同轮次符号、调用相邻、排除范围、同源重复证据一律弱关联带原因，评分永不升强；
// 无逐对模型调用、无针对具体需求编号/符号名/短语的硬编码特判（候选编号以参数传入 alternation 批量扫描）。
import { plainText } from './text-terms';

export type EdgeStrength = 'strong' | 'weak';
export type ResolvedStrength = EdgeStrength | 'legacy';
export type TextScope = 'intent' | 'ai-context' | 'suggestion' | 'reference' | 'excluded' | 'acceptance' | 'boilerplate';

/** 弱关联原因（服务端给中文 label，前端直接渲染；code 为封闭枚举，设计 §1.3） */
export interface WeakReason { code: string; label: string; detail?: string }

/** 需求文本作用域解析结果（设计 §1.1） */
export interface ScopedText {
  segments: Array<{ scope: TextScope; text: string }>;
  /** 判强可用文本 = intent 段 + 非套话 acceptance 段拼接 */
  intentText: string;
  /** 排除范围句中出现的文件路径（按后缀匹配证据文件）与需求编号 */
  excludedFiles: Set<string>;
  excludedCodes: Set<string>;
  /** 各作用域字符数（诊断/回放报告用） */
  scopeStats: Record<TextScope, number>;
}

/** evaluateDependency 证据的结构子集（与 DepEvidence 兼容；本地定义保持模块零运行期跨模块依赖） */
export interface GradingEvidence {
  confidence?: 'high' | 'medium';
  files?: Array<{ path: string; selfScore?: number; otherScore?: number }>;
  symbols?: Array<{ name: string; filePath: string }>;
  adjacency?: Array<{ from: string; to: string }>;
  concepts?: string[];
  note?: string;
}

export interface GradePairInput {
  self: ScopedText;
  /** 候选方 ScopedText（回放/分析可选传入；分级只消费 self 的作用域与排除集，证据已由 evaluateDependency 产出） */
  other?: ScopedText | null;
  otherCode: string;
  /** evaluateDependency 输出（逐字复用）；null = 无代码/概念证据 */
  hit: { kind: string; evidence: GradingEvidence } | null;
  /** G 模板命中（强通道，唯一自动判强入口） */
  prerequisite?: { ruleId: string; sentence: string } | null;
  /** 编号提及出现的作用域（boilerplate 除外）；空/缺省 = 无提及 */
  mentionScopes?: TextScope[];
}

export interface GradePairResult {
  strength: EdgeStrength;
  weakReasons: WeakReason[];
  ruleId?: string;
  matchedSentence?: string;
  weakScore: number;
  /** 证据来源作用域统计（evidence.scopes additive 键） */
  scopes: Record<string, number>;
}

/* ---------- 文本作用域解析（D4，结构类别规则，批量执行，无逐案特判） ---------- */

/** 句级排除语法（封闭集合，设计 §1.1 规则 2） */
const EXCLUDED_SYNTAX = /(零改动|零触碰|零\s*diff|不改|不修改|不动|不得破坏|不新增|排除|不在本需求范围|无需改动|禁止改动)/i;
/** 句级参考语法（封闭集合，设计 §1.1 规则 3）：引用/参考/见/先例/类似/借鉴 + 需求编号 */
const REFERENCE_SYNTAX = /(引用|参考|见|先例|类似|借鉴)\s*(需求\s*)?[A-Za-z]+-\d{4}-\d+/;
/** 验收套话模板类（封闭集合，设计 §1.1 规则 4）：平台注入的代码库/流水线声明 + 交付流程模板段 */
const BOILERPLATE_SYNTAX = /(当前项目已经有代码库|已绑定流水线|构建\/部署请使用这些流水线|MR\s*经评审合入|发布后\s*\/version|复用项目既有云效\s*Flow\s*发布流水线)/;
/** 文件路径提取（排除句内；相对/仓库前缀均可，消费侧按后缀匹配） */
const FILE_PATH_SYNTAX = /[\w\-/.]+\.(?:ts|js|sql|css|html|json|md)(?![\w])/g;
/** 需求编号形态（通用字母前缀-年份-序号，非逐案硬编码） */
const REQ_CODE_SYNTAX = /[A-Za-z]+-\d{4}-\d+/g;

const ALL_SCOPES: TextScope[] = ['intent', 'ai-context', 'suggestion', 'reference', 'excluded', 'acceptance', 'boilerplate'];

/** 小节标题归类（封闭类别表，设计 §1.1 规则 1）；返回 null = 段内逐句分类（约束/限制/范围类） */
function classifyHeading(heading: string): TextScope | null {
  if (/现状|根因|核实|代码分析/.test(heading)) return 'ai-context';
  if (/建议|方向|方案/.test(heading)) return 'suggestion';
  if (/参考|附录/.test(heading)) return 'reference';
  if (/约束|限制|范围/.test(heading)) return null;
  // 含「描述/背景/现象/目标/意图」或未知标题 → intent（保守默认；判强另有前置语法硬门槛）
  return 'intent';
}

/** 按句切分（。；！？!? 边界），保留偏移供命中句定位 */
function splitSentences(text: string): Array<{ text: string; start: number }> {
  const out: Array<{ text: string; start: number }> = [];
  let start = 0;
  const re = /[。；！？!?]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const piece = text.slice(start, m.index + 1);
    if (piece.trim()) out.push({ text: piece, start });
    start = m.index + 1;
  }
  const tail = text.slice(start);
  if (tail.trim()) out.push({ text: tail, start });
  return out;
}

/** 需求文本 → 七作用域分段（title/description/acceptance 分别归一后切分；plainText 口径沿用 text-terms） */
export function parseTextScopes(title: string, description: string, acceptance: string): ScopedText {
  const segments: Array<{ scope: TextScope; text: string }> = [];
  const excludedFiles = new Set<string>();
  const excludedCodes = new Set<string>();
  const scopeStats = Object.fromEntries(ALL_SCOPES.map(s => [s, 0])) as Record<TextScope, number>;

  const push = (scope: TextScope, text: string): void => {
    if (!text.trim()) return;
    segments.push({ scope, text });
    scopeStats[scope] += text.length;
  };
  /** 句级规则：排除句 → excluded（提取文件/编号进排除集）；参考句 → reference；其余保持段基础作用域 */
  const pushSentences = (body: string, base: TextScope): void => {
    for (const s of splitSentences(body)) {
      if (EXCLUDED_SYNTAX.test(s.text)) {
        push('excluded', s.text);
        for (const f of s.text.match(FILE_PATH_SYNTAX) ?? []) excludedFiles.add(f.replace(/^\.\//, ''));
        for (const c of s.text.match(REQ_CODE_SYNTAX) ?? []) excludedCodes.add(c.toUpperCase());
      } else if (REFERENCE_SYNTAX.test(s.text)) {
        push('reference', s.text);
      } else {
        push(base, s.text);
      }
    }
  };

  // 标题：用户意图
  pushSentences(plainText(title), 'intent');

  // 描述：按【…】小节切段（无标题散文本整段按 intent）
  const desc = plainText(description);
  const headingRe = /【([^】]*)】/g;
  const sections: Array<{ heading: string | null; body: string }> = [];
  let last = 0;
  let heading: string | null = null;
  let m: RegExpExecArray | null;
  while ((m = headingRe.exec(desc)) !== null) {
    const body = desc.slice(last, m.index);
    if (body.trim() || heading !== null) sections.push({ heading, body });
    heading = m[1];
    last = m.index + m[0].length;
  }
  sections.push({ heading, body: desc.slice(last) });
  for (const sec of sections) {
    const base = sec.heading === null ? 'intent' : (classifyHeading(sec.heading) ?? 'intent');
    pushSentences(sec.body, base);
  }

  // 验收：按【…】标题与编号条目切块；套话模板段整段过滤，其余按 acceptance（句级排除/参考规则同样生效）
  const acc = plainText(acceptance);
  for (const chunk of acc.split(/(?=【[^】]*】)|(?=\d+[.、)]\s)/)) {
    if (!chunk.trim()) continue;
    if (BOILERPLATE_SYNTAX.test(chunk)) push('boilerplate', chunk);
    else pushSentences(chunk, 'acceptance');
  }

  const intentText = segments.filter(s => s.scope === 'intent' || s.scope === 'acceptance').map(s => s.text).join(' ');
  return { segments, intentText, excludedFiles, excludedCodes, scopeStats };
}

/** 编号提及出现的作用域（boilerplate 除外；大小写不敏感），供弱关联原因与评分 */
export function mentionScopes(scoped: ScopedText, code: string): TextScope[] {
  if (!code) return [];
  const upper = code.toUpperCase();
  const out = new Set<TextScope>();
  for (const s of scoped.segments) {
    if (s.scope === 'boilerplate') continue;
    if (s.text.toUpperCase().includes(upper)) out.add(s.scope);
  }
  return [...out];
}

/* ---------- 判强规则（D2，封闭前置语法模板集 G1–G9；一次 alternation 批量扫描，非逐对调用） ---------- */

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** 模板集（槽位 CODE = 候选需求编号 alternation；封闭集合，新增须改设计，禁止实现期逐案堆关键词） */
function prerequisiteRules(codeAlternation: string): Array<{ id: string; re: RegExp }> {
  const alt = codeAlternation;
  return [
    // G1 明确时序前置：「在/待/等 X（需求）完成/上线/合入/交付/验收/发布（之）后」
    { id: 'G1', re: new RegExp(`(?:在|待|等)\\s*(${alt})\\s*(?:需求)?\\s*(?:完成|上线|合入|交付|验收|发布)\\s*(?:之后|后)`, 'gi') },
    // G2 明确前置声明：「前置需求/前置/先决条件[:：] X」或「X 是/为（本需求的）前置」
    { id: 'G2', re: new RegExp(`(?:前置需求|前置|先决条件)\\s*[:：]?\\s*(${alt})|(${alt})\\s*(?:是|为)\\s*(?:本需求的?)?\\s*前置`, 'gi') },
    // G3 明确依赖声明：「（本需求/该需求/本条）依赖（需求）X」
    { id: 'G3', re: new RegExp(`(?:本需求|该需求|本条)?\\s*依赖\\s*(?:需求)?\\s*(${alt})`, 'gi') },
    // G4 明确必须等待：「（必须/需要/须）等待 X」
    { id: 'G4', re: new RegExp(`(?:必须|需要|须)?\\s*等待\\s*(${alt})`, 'gi') },
    // G5 接口/数据迁移等真实先后关系：「X（的）接口/数据迁移/迁移/表结构/schema 完成/就绪/上线/合入（之）后」
    { id: 'G5', re: new RegExp(`(${alt})\\s*(?:的)?\\s*(?:接口|数据迁移|迁移|表结构|schema)\\s*(?:完成|就绪|上线|合入)\\s*(?:后|之后)`, 'gi') },
    // G6 依赖前序交付物：「基于/依赖 X 合入/交付/完成 的 代码/接口/产物」
    { id: 'G6', re: new RegExp(`(?:基于|依赖)\\s*(${alt})\\s*(?:合入|交付|完成)\\s*的\\s*(?:代码|接口|产物)`, 'gi') },
    // G7 上下游显式声明：「本需求/该需求/本条 是/为 X（可带括注）的下游/后续/延伸」或「X 是/为本需求（的）上游/前置」
    { id: 'G7', re: new RegExp(`(?:本需求|该需求|本条)\\s*(?:是|为)\\s*(${alt})[^。；！？\\n]{0,80}?(?:的)?\\s*(?:下游|后续|延伸)|(${alt})\\s*(?:是|为)\\s*(?:本需求|该需求)\\s*(?:的)?\\s*(?:上游|前置需求|前置|先决条件)`, 'gi') },
    // G8 前置声明 + 指引动词：「前置需求/前置条件/前置/先决条件[:：] 按/参照/依据/基于/依赖 X」
    { id: 'G8', re: new RegExp(`(?:前置需求|前置条件|前置|先决条件)\\s*[:：]\\s*(?:按|参照|依据|基于|依赖)?\\s*(${alt})`, 'gi') },
    // G9 按 X 实施/接入/…后 的时序前置：「按/参照/依据/基于 X 接入/实施/建设/完成/交付/合入/上线/发布（…）后」
    { id: 'G9', re: new RegExp(`(?:按|参照|依据|基于)\\s*(${alt})\\s*(?:接入|实施|建设|完成|交付|合入|上线|发布)[^。；！？\\n]{0,60}?(?:后|之后)`, 'gi') },
  ];
}

/** 对 intentText 做一次批量前置语法扫描（每规则一次 matchAll，候选编号集拼成一个 alternation）。
 *  命中返回 { code, ruleId, sentence }；同一 (code, ruleId) 只计首次。判强只消费 intent + 非套话 acceptance。 */
export function detectExplicitPrerequisites(
  scoped: ScopedText, candidateCodes: string[],
): Array<{ code: string; ruleId: string; sentence: string }> {
  const codes = [...new Set(candidateCodes.filter(Boolean))];
  if (!codes.length || !scoped.intentText) return [];
  const byUpper = new Map(codes.map(c => [c.toUpperCase(), c]));
  const alt = `(?:${codes.map(escapeRe).join('|')})`;
  const sentences = splitSentences(scoped.intentText);
  const sentenceAt = (idx: number): string => {
    for (let i = sentences.length - 1; i >= 0; i--) {
      if (sentences[i].start <= idx) return sentences[i].text.trim();
    }
    return scoped.intentText;
  };
  const out: Array<{ code: string; ruleId: string; sentence: string }> = [];
  const seen = new Set<string>();
  for (const rule of prerequisiteRules(alt)) {
    for (const m of scoped.intentText.matchAll(rule.re)) {
      const raw = m.slice(1).find(g => g && byUpper.has(g.toUpperCase()));
      if (!raw) continue;
      const code = byUpper.get(raw.toUpperCase())!;
      const key = code + '|' + rule.id;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ code, ruleId: rule.id, sentence: sentenceAt(m.index ?? 0) });
    }
  }
  return out;
}

/* ---------- 弱关联分级（D2/D3：评分仅用于展示排序与把握度，永不决定强度） ---------- */

const SCOPE_WEIGHT: Record<TextScope, number> = {
  intent: 1.0, acceptance: 0.8, 'ai-context': 0.5, suggestion: 0.5, reference: 0.3, excluded: 0.2, boilerplate: 0,
};
const BACKGROUND_SCOPES = new Set<TextScope>(['ai-context', 'suggestion', 'reference']);

/** 证据词项在 self 文本中出现的作用域（文件按全路径与 basename 双口径查找） */
function termScopes(scoped: ScopedText, term: string): TextScope[] {
  const lower = term.toLowerCase();
  const base = lower.includes('/') ? lower.slice(lower.lastIndexOf('/') + 1) : lower;
  const out = new Set<TextScope>();
  for (const s of scoped.segments) {
    const t = s.text.toLowerCase();
    if (t.includes(lower) || (base !== lower && t.includes(base))) out.add(s.scope);
  }
  return [...out];
}

/** 词项来源作用域权重：取出现作用域的最大权重；文本未直接出现（检索归一词）保守按 intent 计 */
function termWeight(scoped: ScopedText, term: string): { weight: number; scope: TextScope } {
  const scopes = termScopes(scoped, term);
  if (!scopes.length) return { weight: SCOPE_WEIGHT.intent, scope: 'intent' };
  let best: TextScope = scopes[0];
  for (const s of scopes) if (SCOPE_WEIGHT[s] > SCOPE_WEIGHT[best]) best = s;
  return { weight: SCOPE_WEIGHT[best], scope: best };
}

/** 排除集后缀匹配（跨仓库前缀差异容忍；同名异路径误匹配后果仅为弱原因标注，不影响派发） */
function matchesExcluded(path: string, excludedFiles: Set<string>): boolean {
  const p = path.replace(/^\.\//, '');
  for (const ex of excludedFiles) {
    if (p.endsWith(ex) || ex.endsWith(p)) return true;
  }
  return false;
}

/** 概念片段去重：被更长片段包含者只计长者（沿用 sharedConcepts 口径） */
function dedupeConcepts(concepts: string[]): string[] {
  const sorted = [...new Set(concepts)].sort((a, b) => b.length - a.length);
  return sorted.filter(g => !sorted.some(longer => longer.length > g.length && longer.includes(g)));
}

/** 单对分级：强通道（G 模板命中）优先；其余证据一律弱关联带原因；无证据且无提及 → null（无关，不落边）。
 *  纯函数，供分析链路与回放脚本共用。强度分支与评分分支物理隔离——任何证据组合/分值都不得升强。 */
export function gradePair(input: GradePairInput): GradePairResult | null {
  const { self, otherCode, hit, prerequisite } = input;
  // 强通道：用户意图中明确前置（唯一自动判强入口；人工决定走 manual_strength，不经过本函数）
  if (prerequisite) {
    return { strength: 'strong', weakReasons: [], ruleId: prerequisite.ruleId, matchedSentence: prerequisite.sentence, weakScore: 0, scopes: {} };
  }

  const reasons: WeakReason[] = [];
  const scopes: Record<string, number> = {};
  let score = 0;
  const addScope = (s: TextScope): void => { scopes[s] = (scopes[s] ?? 0) + 1; };

  // ① 编号提及（未命中 G 模板）→ 普通编号引用，弱
  const mentionSc = input.mentionScopes ?? [];
  if (mentionSc.length) {
    let best: TextScope = mentionSc[0];
    for (const s of mentionSc) if (SCOPE_WEIGHT[s] > SCOPE_WEIGHT[best]) best = s;
    score += 1 * SCOPE_WEIGHT[best];
    addScope(best);
    reasons.push({ code: 'mention-reference', label: '普通编号引用（无前置语义）', detail: '提及作用域：' + mentionSc.join('、') });
  }

  const ev = hit?.evidence ?? {};
  const excludedHits: string[] = [];
  const evidenceTerms: string[] = [];

  // ② 核心文件重合（同源去重：同一路径只计一次）
  const seenFiles = new Set<string>();
  for (const f of ev.files ?? []) {
    if (seenFiles.has(f.path)) continue;
    seenFiles.add(f.path);
    const { weight, scope } = termWeight(self, f.path);
    score += 3 * weight;
    addScope(scope);
    evidenceTerms.push(f.path);
    const excluded = matchesExcluded(f.path, self.excludedFiles);
    if (excluded) excludedHits.push(f.path);
    reasons.push({ code: 'code-file', label: '核心代码文件重合', detail: f.path + (excluded ? '（排除范围文件）' : '') });
  }

  // ③ 相同重点符号（同轮次符号自然落入此类，无特判；同一符号只计一次）
  const countedSymbols = new Set<string>();
  const seenSymbols = new Set<string>();
  for (const n of ev.symbols ?? []) {
    const key = n.name + '|' + n.filePath;
    if (seenSymbols.has(key)) continue;
    seenSymbols.add(key);
    const { weight, scope } = termWeight(self, n.name);
    score += 3 * weight;
    addScope(scope);
    evidenceTerms.push(n.name);
    countedSymbols.add(n.name);
    const excluded = matchesExcluded(n.filePath, self.excludedFiles);
    if (excluded) excludedHits.push(n.filePath);
    reasons.push({ code: 'code-symbol', label: '涉及相同重点符号', detail: `${n.name}（${n.filePath}）` + (excluded ? '（排除范围文件）' : '') });
  }

  // ④ 调用相邻（同源去重：两端符号均已按符号证据计过分的相邻对不再重复计分）
  const seenPairs = new Set<string>();
  const pairs: string[] = [];
  for (const a of ev.adjacency ?? []) {
    const key = [a.from, a.to].sort().join('|');
    if (seenPairs.has(key)) continue;
    seenPairs.add(key);
    pairs.push(`${a.from}→${a.to}`);
    if (!countedSymbols.has(a.from) || !countedSymbols.has(a.to)) {
      const { weight, scope } = termWeight(self, a.from);
      score += 2 * weight;
      addScope(scope);
    }
    countedSymbols.add(a.from);
    countedSymbols.add(a.to);
  }
  if (pairs.length) reasons.push({ code: 'code-adjacency', label: '调用关系相邻', detail: pairs.join('、') });

  // ⑤ 共用尚未实现的概念（套话过滤后的残余通用短语由本层兜底为弱，不再逐词特判）
  const concepts = dedupeConcepts(ev.concepts ?? []);
  if (concepts.length) {
    for (const g of concepts) {
      const { weight, scope } = termWeight(self, g);
      score += 2 * weight;
      addScope(scope);
      evidenceTerms.push(g);
    }
    reasons.push({ code: 'concept-shared', label: '共用尚未实现的概念', detail: concepts.join('、') });
  }

  // ⑥ 排除范围：证据文件/编号命中排除集 → 弱关联带 excluded-scope 原因（重合证据逐项标注）
  if (otherCode && self.excludedCodes.has(otherCode.toUpperCase())) excludedHits.push(otherCode);
  if (excludedHits.length) {
    reasons.push({ code: 'excluded-scope', label: '重合仅来自排除范围', detail: '排除范围命中：' + [...new Set(excludedHits)].join('、') });
  }

  // ⑦ 证据词项只出现在背景/建议/参考段 → context-only 标注
  let found = 0;
  let backgroundOnly = 0;
  for (const term of evidenceTerms) {
    const sc = termScopes(self, term);
    if (!sc.length) continue;
    found++;
    if (sc.every(s => BACKGROUND_SCOPES.has(s))) backgroundOnly++;
  }
  if (found > 0 && backgroundOnly === found) {
    reasons.push({ code: 'context-only', label: '证据仅来自背景/建议/参考', detail: '证据词项仅出现在 AI 背景/建议修改/参考段' });
  }

  if (!reasons.length) return null; // 无关：不落边
  return { strength: 'weak', weakReasons: reasons, weakScore: Number(score.toFixed(2)), scopes };
}

/* ---------- 读时强度解析（D6，单一口径：列表/调度/诊断/回放共用） ---------- */

/** manual_strength ?? strength ?? 'legacy'；blocking = 解析结果 !== 'weak'（legacy 旧边按强阻塞，行为与现状一致） */
export function resolveEdgeStrength(row: { strength?: string | null; manual_strength?: string | null }):
  { strength: ResolvedStrength; blocking: boolean; strengthOrigin: 'auto' | 'manual' | null } {
  const manual = row.manual_strength === 'strong' || row.manual_strength === 'weak' ? row.manual_strength : null;
  const auto = row.strength === 'strong' || row.strength === 'weak' ? row.strength : null;
  const strength: ResolvedStrength = manual ?? auto ?? 'legacy';
  return { strength, blocking: strength !== 'weak', strengthOrigin: manual ? 'manual' : auto ? 'auto' : null };
}