/**
 * 项目上下文包 P1（docs/design/2026-12-19-project-context-pack.md §2.2/§2.4）：纯函数层。
 * 段落渲染（项目概况/在途需求与依赖）+ 正文预算分配器。零 import、零副作用
 * （domain/repo-context.ts、domain/team-assist.ts 同先例），单测直接 require dist。
 * DB 取数与降级兜底在 services/project-context-service.ts。
 */

/* ---------- 常量（设计 §2.2 契约值，不开放请求参数） ---------- */

/** 合并段总预算（概况 + 在途） */
export const PROJECT_SECTION_MAX_CHARS = 3000;
/** 【项目概况】段预算 */
export const OVERVIEW_MAX_CHARS = 1500;
/** 【在途需求与依赖】段预算 */
export const INFLIGHT_MAX_CHARS = 1500;
/** 业务背景注入截断宽度 */
export const BUSINESS_CLIP = 1200;
/** 在途需求行数上限 */
export const INFLIGHT_REQS_MAX = 10;
/** 在途需求标题截断宽度 */
export const INFLIGHT_TITLE_CLIP = 40;
/** 本需求依赖边行数上限 */
export const DEP_EDGES_MAX = 5;
/** 足迹文件行上限（与库内 top5 同值） */
export const FOOTPRINT_FILES_MAX = 5;
/** 兄弟需求重合预警行上限 */
export const SIBLING_MAX = 3;
/** 兄弟足迹扫描条目上限（loadCandidates 同口径） */
export const SIBLING_SCAN_MAX = 60;

/** 单兵通道预算（设计 §2.3：概况 clip 800 / 在途 clip 800，合并 ≤1600） */
export const SOLO_SECTION_BUDGETS = { overviewMax: 800, inflightMax: 800, totalMax: 1600, businessClip: 700 };
/** drafter 通道预算（设计 §2.3：仅概况段 ≤800，无在途段——起草时需求尚未入队） */
export const DRAFTER_OVERVIEW_BUDGETS = { maxChars: 800, businessClip: 700 };

/** reason_kind → 中文（设计 §2.2 固定映射） */
export const DEP_REASON_LABEL: Record<string, string> = {
  mention: '编号引用', code: '代码重合', concept: '共享新概念', manual: '人工添加',
};

/** 可选段丢弃优先级（高→低；设计 §2.4：round > assets > ds > digest > visual > repoCtx >
 *  profileSection（P2 增补）> projectSection > pipeCtx > cloudCtx）。数值越大越优先保全。 */
export const SECTION_PRIORITY = {
  round: 100, assets: 90, ds: 80, digest: 70, visual: 60,
  repoCtx: 50, profileSection: 45, projectSection: 40, pipeCtx: 30, cloudCtx: 20,
} as const;

/* ---------- 渲染输入形状（服务层查询结果归一后传入，探针可注入合成数据） ---------- */

export interface OverviewInput {
  name: string;
  code?: string | null;
  owner?: string | null;
  businessContext?: string | null;
}

export interface InflightReqRow { code: string; title: string; statusLabel: string }
export interface DepEdgeRow { code: string; reasonKind: string; satisfied: boolean; evidenceFiles?: string[] }
export interface FootprintFile { path: string; score: number }
export interface SiblingRow { code: string; path: string }
export interface InflightInput {
  reqs: InflightReqRow[];
  deps: DepEdgeRow[];
  footprint: FootprintFile[];
  siblings: SiblingRow[];
}

function clip(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/** 单元预算累加（1520 §1.5 同款渲染：按序累加、放不下即停 + 截断注记；未截断不输出注记） */
function accumulate(units: string[], limit: number, truncNote: string): string {
  let out = '';
  let truncated = false;
  const reserve = truncNote.length + 1;
  for (const u of units) {
    if (!u) continue;
    if (out.length + (out ? 1 : 0) + u.length <= limit - reserve) out += (out ? '\n' : '') + u;
    else { truncated = true; break; }
  }
  if (truncated && out) out += '\n' + truncNote;
  return out;
}

/* ---------- 【项目概况】段（设计 §2.2） ---------- */

/** business_context 为空 → 空串（零注入）；超限 clip + 注记；末道硬上限防御 */
export function renderOverviewSection(p: OverviewInput, opts?: { maxChars?: number; businessClip?: number }): string {
  const biz = (p.businessContext ?? '').trim();
  if (!biz) return '';
  const max = opts?.maxChars ?? OVERVIEW_MAX_CHARS;
  const bclip = opts?.businessClip ?? BUSINESS_CLIP;
  const meta = ['项目：' + p.name, p.code ? '编码 ' + p.code : '', p.owner ? '负责人 ' + p.owner : '']
    .filter(Boolean).join(' ｜ ');
  const body = biz.length > bclip
    ? biz.slice(0, bclip) + '…（业务背景已截断，全文见项目管理页）'
    : biz;
  const text = '【项目概况】\n' + meta + '\n业务背景：\n' + body;
  return text.length > max ? text.slice(0, max) : text;
}

/* ---------- 【在途需求与依赖】段（设计 §2.2） ---------- */

/** 无在途需求且无依赖边且无足迹且无兄弟预警 → 空串（零注入）；
 *  entryId=null 时服务层不传 deps/footprint/siblings（单元自然跳过） */
export function renderInflightSection(input: InflightInput, opts?: { maxChars?: number }): string {
  const { reqs, deps, footprint, siblings } = input;
  if (!reqs.length && !deps.length && !footprint.length && !siblings.length) return '';
  const units: string[] = ['【在途需求与依赖】'];
  if (reqs.length) {
    units.push('在途需求（最近 ' + Math.min(reqs.length, INFLIGHT_REQS_MAX) + ' 条）：');
    for (const r of reqs.slice(0, INFLIGHT_REQS_MAX)) {
      units.push('- ' + r.code + ' ' + clip(r.title, INFLIGHT_TITLE_CLIP) + ' ｜ ' + r.statusLabel);
    }
  }
  if (deps.length) {
    units.push('本需求依赖：');
    for (const d of deps.slice(0, DEP_EDGES_MAX)) {
      const ev = (d.evidenceFiles ?? []).slice(0, 2);
      units.push('- 依赖 ' + d.code + '（原因：' + (DEP_REASON_LABEL[d.reasonKind] ?? d.reasonKind)
        + (ev.length ? '；证据：共享文件 ' + ev.join('、') : '')
        + '；' + (d.satisfied ? '已满足' : '未满足') + '）');
    }
  }
  if (footprint.length) {
    units.push('本需求代码足迹（词面启发式估计，供冲突预警参考，非精确改动清单）：');
    for (const f of footprint.slice(0, FOOTPRINT_FILES_MAX)) {
      units.push('- 预计触碰：' + f.path + '（相关度 ' + f.score.toFixed(2) + '）');
    }
  }
  if (siblings.length) {
    units.push('改动冲突预警：');
    for (const s of siblings.slice(0, SIBLING_MAX)) {
      units.push('- ' + s.code + ' 也涉及 ' + s.path + '，注意改动冲突');
    }
  }
  return accumulate(units, opts?.maxChars ?? INFLIGHT_MAX_CHARS, '（本段受字符预算限制，其余条目已截断。）');
}

/** 合并段（总预算兜底：概况优先保全，在途超预算截断 + 注记；P3 扩展最近交付单元，优先级最低） */
export function mergeProjectSections(overview: string, inflight: string, totalMax = PROJECT_SECTION_MAX_CHARS, recent = ''): string {
  const base = mergeOverviewInflight(overview, inflight, totalMax);
  if (!recent) return base;
  if (!base) return recent.length <= totalMax ? recent : recent.slice(0, totalMax);
  if (base.length + 1 + recent.length <= totalMax) return base + '\n' + recent;
  const note = '（最近交付受项目上下文段预算限制已截断。）';
  const room = totalMax - base.length - 1 - note.length - 1;
  if (room <= 0) return base;
  return base + '\n' + recent.slice(0, room) + '\n' + note;
}

function mergeOverviewInflight(overview: string, inflight: string, totalMax: number): string {
  if (!overview) return inflight.length <= totalMax ? inflight : inflight.slice(0, totalMax);
  if (!inflight) return overview;
  if (overview.length + 1 + inflight.length <= totalMax) return overview + '\n' + inflight;
  const note = '（项目上下文段超预算，在途条目已截断。）';
  const room = totalMax - overview.length - 1 - note.length - 1;
  if (room <= 0) return overview;
  return overview + '\n' + inflight.slice(0, room) + '\n' + note;
}

/* ---------- 【最近交付】单元（P3 设计 §4.2：台账回灌，空台账零注入） ---------- */

export const RECENT_DELIVERIES_MAX = 10;
export const RECENT_UNIT_MAX_CHARS = 800;
export const RECENT_TITLE_CLIP = 30;
export const RECENT_OUTCOME_CLIP = 60;

export interface RecentDeliveryRow { code: string; title: string; outcome: string }

/** 行格式 `- REQ-xxx 标题(≤30) → outcome(≤60)`；≤10 行、单元 ≤800 字符；空 → 空串 */
export function renderRecentDeliveriesUnit(rows: RecentDeliveryRow[], opts?: { maxChars?: number }): string {
  if (!rows.length) return '';
  const units: string[] = ['最近交付（最新 ' + Math.min(rows.length, RECENT_DELIVERIES_MAX) + ' 条已完成需求结论）：'];
  for (const r of rows.slice(0, RECENT_DELIVERIES_MAX)) {
    units.push('- ' + r.code + ' ' + clip(r.title, RECENT_TITLE_CLIP)
      + (r.outcome ? ' → ' + clip(r.outcome, RECENT_OUTCOME_CLIP) : ''));
  }
  return accumulate(units, opts?.maxChars ?? RECENT_UNIT_MAX_CHARS, '（最近交付受字符预算限制已截断。）');
}

/* ---------- 正文预算分配器（设计 §2.4，替换尾部盲截） ---------- */

export interface BudgetSection {
  key: string;
  text: string;
  /** 必保段（头行/描述/验收/约束/输出格式/对比契约/来源）；缺省 = 可选段 */
  required?: boolean;
  /** 可选段丢弃优先级（SECTION_PRIORITY；越大越优先保全） */
  priority?: number;
  /** 省略注记用中文名（缺省回退 key） */
  label?: string;
}

/** 确定性分配器（探针可断言）：
 *  1. 按传入顺序拼接，总长 ≤ limit → 原样返回（与旧 filter(Boolean).join('\n') 逐字节一致）；
 *  2. 超限：描述/验收 clip 至配额 + 截断注记；
 *  3. 仍超限：可选段按优先级从低到高整段丢弃，末尾追加省略注记；
 *  4. 必保段自身超 limit（理论极端）→ 尾部 slice(limit) 兜底（与现状一致）。 */
export function assembleWithBudget(
  sections: BudgetSection[],
  limit: number,
  clips: { description: number; acceptance: number },
): string {
  const present = sections.filter(s => s.text);
  const join = (list: BudgetSection[]) => list.map(s => s.text).join('\n');
  const out = join(present);
  if (out.length <= limit) return out;
  // 步骤 2：描述/验收 clip 至配额（被 clip 时各追加一行注记）
  const clipped = present.map(s => {
    const cap = s.key === 'description' ? clips.description
      : s.key === 'acceptance' ? clips.acceptance : null;
    if (cap == null || s.text.length <= cap) return s;
    return { ...s, text: s.text.slice(0, cap) + '\n（受正文预算限制已截断，全文见需求详情页）' };
  });
  if (join(clipped).length <= limit) return join(clipped);
  // 步骤 3：可选段按优先级从低到高整段丢弃，直至放得下
  const kept = [...clipped];
  const dropped: string[] = [];
  const droppable = kept.filter(s => !s.required)
    .sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
  for (const s of droppable) {
    if (join(kept).length <= limit) break;
    kept.splice(kept.indexOf(s), 1);
    dropped.push(s.label ?? s.key);
  }
  let result = join(kept);
  if (dropped.length) {
    result += '\n（正文超预算，已省略段落：' + dropped.join('、')
      + '；资料全文见任务文件，需求全文见详情页）';
  }
  // 步骤 4：必保段兜底（理论极端）
  return result.length > limit ? result.slice(0, limit) : result;
}
