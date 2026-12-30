/* ============================================================
   REQ-2026-1757 · 交付成果四期「阅读区」纯函数 + 视图工厂（dlvReading）
   设计唯一来源：docs/design/2026-12-27-req-2026-1757-deliverables-phase4-reading.md
     （feat/REQ-2026-1757@9b19dc9，TL 已评审 2026-12-27，§18 四项裁定已落地）
   纪律（与 dlv-markdown.js 同款）：
   - 零依赖、零构建步骤、无 ES modules；加载期不触碰 DOM/BOM，可 node:test + vm 单测。
   - 视图工厂仅在调用期消费注入的 DOM 助手（h/icon/badge/select/toast/copyText/spinner），
     不直接引用 document/window 全局（专注模式 body 属性经注入的 focusHost 操作）。
   - 纯前端 additive：零新增端点/网络通道；正文仅走面板注入的 fetchItemBytes（既有 /content
     与 /repo-content）；上限常量（DLV_TEXT_PREVIEW_MAX 等）由面板注入，本文件不重定义冻结值。
   TL 裁定①（AC11 真截断）：文本类超限且 downloadable（≤20MiB）→ 经 attachment 通道一次性
     拉取后按 textMax 真截断（dlvTruncateUtf8 字符边界安全切片），缓存仅存截断文本+元数据，
     不持有整块 blob；下载走面板既有 downloadOne 重拉。图片 >8MiB / >20MiB 不可下载 → 提示态。
   ============================================================ */

/* ---------- 四期新增 FE 常量（缓存条目护栏/断点/长名阈值；非契约上限，冻结常量零改动） ---------- */
var DLV_READ_CACHE_MAX = 24;          // 实例级正文缓存条目数护栏（≈24×2MiB 内存上界）
var DLV_READ_BREAK_COMPARE = 1100;    // 并排核对降级断点（>1100 双 pane；≤1100 A/B 切换）
var DLV_READ_BREAK_DRAWER = 740;      // 目录抽屉断点（≤740 抽屉；与三期同值）
var DLV_READ_BREAK_COMPACT = 410;     // 紧凑内边距断点（≤410；与三期同值）
var DLV_READ_NAME_MAX = 48;           // 长文件名中段省略阈值
var DLV_READ_NAME_TAIL = 12;          // 中段省略保留尾部字符数（扩展名区）

/** 文本类判定（markdown/text/json/yaml；log 扩展名归 kind=text，后端 kindOfExt 同款） */
function dlvIsTextKind(kind) {
  return kind === 'markdown' || kind === 'text' || kind === 'json' || kind === 'yaml';
}

/* ---------- 默认「本轮最终报告」确定性判定（设计 §6；AC3，TL 裁定③严格 isFinal 权威） ---------- */

/** 目标轮解析（与面板请求参数映射同口径）：current→dto.roundNo（legacy null）；
    'N'→N；all→roundsCovered[0]（新→旧首元素），缺失回落 items 最大 roundNo，全 legacy→null。 */
function dlvReadTargetRound(dto, roundSel) {
  if (!dto) return null;
  if (roundSel === 'current') return dto.roundNo == null ? null : dto.roundNo;
  if (roundSel === 'all') {
    const covered = Array.isArray(dto.roundsCovered) ? dto.roundsCovered : [];
    if (covered.length) return covered[0] == null ? null : covered[0];
    let max = null;
    for (const it of (Array.isArray(dto.items) ? dto.items : [])) {
      if (it.roundNo != null && (max == null || it.roundNo > max)) max = it.roundNo;
    }
    return max;
  }
  const n = Number(roundSel);
  return Number.isFinite(n) ? n : null;
}

/** 取某轮任务数据明细（镜像面板 dlvRoundTaskData 语义；本文件自包含以便 vm 单独加载单测） */
function dlvReadRoundTaskData(dto, roundNo) {
  const list = dto && Array.isArray(dto.taskData) ? dto.taskData : [];
  const no = roundNo == null ? null : roundNo;
  return list.find(td => (td.roundNo == null ? null : td.roundNo) === no) || null;
}

/** 多 isFinal 间确定性 tie-break（设计 §6.1 第 4 步）：
    kind 优先级 markdown0<text1<json2<yaml3<image4<other5 → lastModified 降序（null 最后）
    → version 降序（null 最后）→ sourceRef 升序。 */
const DLV_READ_KIND_RANK = { markdown: 0, text: 1, json: 2, yaml: 3, image: 4, other: 5 };
function dlvCmpFinalTieBreak(a, b) {
  const ka = DLV_READ_KIND_RANK[a.kind] == null ? 5 : DLV_READ_KIND_RANK[a.kind];
  const kb = DLV_READ_KIND_RANK[b.kind] == null ? 5 : DLV_READ_KIND_RANK[b.kind];
  if (ka !== kb) return ka - kb;
  const ta = a.lastModified ? Date.parse(a.lastModified) : null;
  const tb = b.lastModified ? Date.parse(b.lastModified) : null;
  if (ta === null && tb !== null) return 1;
  if (tb === null && ta !== null) return -1;
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  const va = a.version == null ? null : a.version;
  const vb = b.version == null ? null : b.version;
  if (va === null && vb !== null) return 1;
  if (vb === null && va !== null) return -1;
  if (va !== null && vb !== null && va !== vb) return vb - va;
  return a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
}

/** 聚合稳定全序镜像（F24 cmpAggItems）：isFinal 降序 → roundNo 降序（null 最后）→
    current 优先（superseded 最后）→ lastModified 降序（null 最后）→ sourceRef 升序。
    缺失态候选列表排序用。 */
function dlvCmpAggItemsMirror(a, b) {
  if (a.isFinal !== b.isFinal) return a.isFinal ? -1 : 1;
  if (a.roundNo !== b.roundNo) {
    if (a.roundNo === null) return 1;
    if (b.roundNo === null) return -1;
    return b.roundNo - a.roundNo;
  }
  const sa = a.versionState === 'superseded' ? 1 : 0;
  const sb = b.versionState === 'superseded' ? 1 : 0;
  if (sa !== sb) return sa - sb;
  const ta = a.lastModified ? Date.parse(a.lastModified) : null;
  const tb = b.lastModified ? Date.parse(b.lastModified) : null;
  if (ta === null && tb !== null) return 1;
  if (tb === null && ta !== null) return -1;
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  return a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
}

/** 默认最终报告判定（唯一确定、可单测）：
    候选池=目标轮 availability=ok 且 previewable=true；finals=池内 isFinal===true（服务端权威）。
    finals 非空→tie-break 取首，reason='final'；空→不虚构不抬升，reason 二分
    （no-final-result / final-not-previewable），candidates=池按 F24 全序。 */
function dlvPickFinalReport(dto, roundSel) {
  const roundNo = dlvReadTargetRound(dto, roundSel);
  const items = dto && Array.isArray(dto.items) ? dto.items : [];
  const pool = items.filter(it =>
    (it.roundNo == null ? null : it.roundNo) === roundNo &&
    it.availability === 'ok' && it.previewable === true);
  const finals = pool.filter(it => it.isFinal === true);
  const td = dlvReadRoundTaskData(dto, roundNo);
  const fr = td && td.finalResult ? td.finalResult : null;
  const basis = { roundNo, legacy: roundNo == null, finalResult: fr };
  if (finals.length) {
    const sorted = finals.slice().sort(dlvCmpFinalTieBreak);
    return { item: sorted[0], reason: 'final', candidates: sorted, basis };
  }
  return {
    item: null,
    reason: fr ? 'final-not-previewable' : 'no-final-result',
    candidates: pool.slice().sort(dlvCmpAggItemsMirror),
    basis,
  };
}

/** 缺失态文案（设计 §6.2 逐字定案；fmtTime 注入，默认原样）。
    返回 { title, basisLine, ruleLine, emptyLine }。 */
function dlvFinalMissingTexts(pick, fmtTime) {
  const fmt = typeof fmtTime === 'function' ? fmtTime : (x => (x == null ? '—' : String(x)));
  const b = (pick && pick.basis) || {};
  const roundLabel = b.legacy ? uiText('历史执行（无轮次记录）') : uiText("第 {0} 轮", b.roundNo);
  let basisLine;
  if (pick && pick.reason === 'final-not-previewable' && b.finalResult) {
    const fr = b.finalResult;
    basisLine = uiText("判定依据：{0}主任务最新顶层 Result v{1}（{2}，提交于 {3}）引用的文件均不可在线预览（未登记/超上限/无权限）。", roundLabel, fr.version, (fr.status || uiText('未知')), fmt(fr.submittedAt));
  } else {
    basisLine = uiText("判定依据：{0}主任务尚未提交顶层 Result，无最终报告标记。", roundLabel);
  }
  return {
    title: uiText('未找到本轮最终报告'),
    basisLine,
    ruleLine: uiText('判定规则：仅本轮主任务最新顶层 Result 引用的文件（isFinal 标记）作为最终报告；多份时 Markdown 优先、修改时间最新优先。未标记文件不会被推测为最终报告。'),
    emptyLine: uiText('本轮暂无可在线阅读的文件（可调整轮次/阶段筛选，或从目录选择历史文件）'),
  };
}

/* ---------- 长文件名中段省略（设计 §12.2；AC10） ---------- */

/** ≥max 字符 → head（前缀，DOM 内 ellipsis）+ tail（尾部 12 字符扩展名区，flex:none）+ full（title 全称）；
    ≤max → short 单段原样。确定性纯函数。 */
function dlvMidEllipsis(name, max) {
  const limit = max || DLV_READ_NAME_MAX;
  const s = String(name == null ? '' : name);
  if (s.length <= limit) return { short: true, head: s, tail: '', full: s };
  const tail = s.slice(s.length - DLV_READ_NAME_TAIL);
  const head = s.slice(0, s.length - DLV_READ_NAME_TAIL);
  return { short: false, head, tail, full: s };
}

/* ---------- 围栏代码源原文抽取（设计 §7.3；AC6 逐字节复制，CRLF 保真） ---------- */

/** 从原始 markdown 文本按 MD-6 同款围栏扫描抽取各围栏内容（保留原始行尾，CRLF 不归一）。
    开栏 /^```(.*)$/、闭栏 /^```\s*$/、未闭合跑到文末；语言标签行不计入内容。
    返回数组，索引与渲染器 .dlv-md-code 顺序一致。渲染器入口 CRLF 归一只影响显示不影响复制。 */
function dlvReadFenceSources(rawText) {
  const src = String(rawText == null ? '' : rawText);
  // split 捕获分隔符 → [line0, sep0, line1, sep1, …, lineN]（与渲染器 split('\n') 行数一致）
  const parts = src.split(/(\r\n|\r|\n)/);
  const n = Math.ceil(parts.length / 2);
  const lineText = k => parts[2 * k];
  const lineEnd = k => (parts[2 * k + 1] || '');
  const out = [];
  let i = 0;
  while (i < n) {
    if (/^```(.*)$/.test(lineText(i))) {
      const buf = [];
      i++;
      while (i < n && !/^```\s*$/.test(lineText(i))) { buf.push(lineText(i) + lineEnd(i)); i++; }
      i++; // 跳过闭栏（或越界文末）
      out.push(buf.join(''));
      continue;
    }
    i++;
  }
  return out;
}

/* ---------- 目录内搜索（设计 §5.2；AC2/AC13，未缓存条目零探测） ---------- */

/** query 空 → 完整目录（active=false）；非空 → 文件名大小写不敏感子串命中（全部条目）
    + 文内标题命中（仅 cache state=ok 的 markdown 条目 toc，h1-h3）。
    返回 { query, active, files:[item], headings:[{itemKey,name,anchorId,text,level}] }。 */
function dlvCatalogSearch(query, viewItems, cache) {
  const items = Array.isArray(viewItems) ? viewItems : [];
  const q = String(query == null ? '' : query).trim().toLowerCase();
  if (!q) return { query: '', active: false, files: items.slice(), headings: [] };
  const files = items.filter(it => String(it.name || '').toLowerCase().includes(q));
  const headings = [];
  for (const it of items) {
    if (it.kind !== 'markdown') continue;
    const entry = cache && typeof cache.get === 'function' ? cache.get(it.itemKey) : null;
    if (!entry || entry.state !== 'ok' || !Array.isArray(entry.toc)) continue;
    for (const t of entry.toc) {
      if (String(t.text || '').toLowerCase().includes(q)) {
        headings.push({ itemKey: it.itemKey, name: it.name, anchorId: t.id, text: t.text, level: t.level });
      }
    }
  }
  return { query: q, active: true, files, headings };
}

/* ---------- 布局模式纯函数（设计 §4.2；AC8 断点 1100/740/410） ---------- */

/** 视口宽度 → { catalogMode:'static'|'drawer', catalogWidth, compareLayout:'side-by-side'|'ab-tabs', compact } */
function dlvReadLayoutMode(width) {
  const w = Number(width) || 0;
  return {
    catalogMode: w <= DLV_READ_BREAK_DRAWER ? 'drawer' : 'static',
    catalogWidth: w <= DLV_READ_BREAK_DRAWER ? 0 : (w <= DLV_READ_BREAK_COMPARE ? 220 : 260),
    compareLayout: w <= DLV_READ_BREAK_COMPARE ? 'ab-tabs' : 'side-by-side',
    compact: w <= DLV_READ_BREAK_COMPACT,
  };
}

/* ---------- UTF-8 字节上限真截断（TL 裁定①；字符边界安全切片） ---------- */

/** 按 UTF-8 字节上限截取文本，不在多字节字符中间切断（代理对按完整码点计）。
    返回 { text, bytes, truncated }。确定性纯函数，可单测（中文/CRLF/emoji）。 */
function dlvTruncateUtf8(text, maxBytes) {
  const s = String(text == null ? '' : text);
  const limit = Number(maxBytes) || 0;
  let bytes = 0;
  let end = 0;
  let i = 0;
  while (i < s.length) {
    const cp = s.codePointAt(i);
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (bytes + size > limit) break;
    bytes += size;
    i += cp > 0xffff ? 2 : 1;
    end = i;
  }
  return { text: s.slice(0, end), bytes, truncated: end < s.length };
}

/* ---------- pane / readState 状态助手（设计 §3.3/§9；AC7/AC8/AC9/AC11） ---------- */

/** 新建实例级 readState（roundKey=进入时 activeKey 快照，切轮复位锚点）。 */
function dlvCreateReadState(roundKey) {
  return {
    roundKey,
    compare: false,
    activePane: 'A',
    narrowTab: 'A',
    focus: false,
    catalogQuery: '',
    drawerOpen: false,
    panes: {
      A: { itemKey: null, scrollTop: 0, anchorId: null, token: 0, pendingAnchor: null },
      B: { itemKey: null, scrollTop: 0, anchorId: null, token: 0, pendingAnchor: null },
    },
    lastItemKey: null,
    listScrollTop: 0,
    finalPick: null,
    focusSnapshot: null,
  };
}

/** pane 内换文件复位（token++ 防串文；scrollTop=0；anchorId/pendingAnchor 清空）。返回 pane。 */
function dlvPaneOpenFile(pane, itemKey) {
  pane.itemKey = itemKey;
  pane.token++;
  pane.scrollTop = 0;
  pane.anchorId = null;
  pane.pendingAnchor = null;
  return pane;
}

/** 切轮复位判定：readState.roundKey ≠ activeKey → 应复位（返回 true）。 */
function dlvReadStateRoundMismatch(readState, activeKey) {
  return !readState || readState.roundKey !== activeKey;
}

/* ---------- 实例级 itemKey 正文缓存（设计 §10；AC13 单飞/LRU/fresh 守卫） ---------- */

/** 缓存工厂（注入 fetchBytes/fresh/上限/渲染器，零 DOM，可单测 fake API 计数）。
    entry = { state:'loading'|'ok'|'error', text, blob, url, size, empty, over, unsupported,
              truncated:{shown,total}|null, toc, tocTruncated, error:{message,status}, waiters:[], lastUse }
    - 键=itemKey（跨轮同名天然隔离）；同 key 在途单飞（waiters 统一 resolve）。
    - await 后 fresh() 复核才写缓存；过期响应丢弃且不写缓存（resolve null）。
    - LRU 逐出非当前 pane 引用条目（>max）；image objectURL 逐出即 revoke。
    - load=inline 通道（previewable 条目）；loadTruncated=attachment 通道真截断（TL 裁定①）。 */
function dlvCreateReadCache(opts) {
  const map = new Map();
  const max = opts.max || DLV_READ_CACHE_MAX;
  const textMax = opts.textMax;
  const imageMax = opts.imageMax;
  const renderMarkdown = typeof opts.renderMarkdown === 'function' ? opts.renderMarkdown : null;
  const createURL = typeof opts.createObjectURL === 'function' ? opts.createObjectURL : null;
  const revokeURL = typeof opts.revokeObjectURL === 'function' ? opts.revokeObjectURL : null;
  let clock = 0;

  function protectedSet(protectedKeys) {
    return protectedKeys instanceof Set ? protectedKeys : new Set(protectedKeys || []);
  }
  function evict(protectedKeys) {
    if (map.size <= max) return;
    const keep = protectedSet(protectedKeys);
    const candidates = Array.from(map.entries())
      .filter(([k, e]) => !keep.has(k) && e.state !== 'loading')
      .sort((a, b) => a[1].lastUse - b[1].lastUse);
    while (map.size > max && candidates.length) {
      const [k, e] = candidates.shift();
      if (e.url && revokeURL) { try { revokeURL(e.url); } catch (_) { /* 撤销失败忽略 */ } }
      map.delete(k);
    }
  }
  function resolveWaiters(entry, value) {
    const ws = entry.waiters.splice(0);
    for (const w of ws) { try { w(value); } catch (_) { /* waiter 异常忽略 */ } }
  }
  function attachMarkdown(entry, text) {
    if (entry.kind === 'markdown' && renderMarkdown) {
      try {
        const r = renderMarkdown(text);
        if (r && Array.isArray(r.toc)) { entry.toc = r.toc; entry.tocTruncated = !!r.tocTruncated; }
      } catch (_) { entry.toc = null; entry.tocTruncated = false; }
    }
  }
  function begin(it) {
    const key = it.itemKey;
    const hit = map.get(key);
    if (hit) {
      hit.lastUse = ++clock;
      if (hit.state === 'loading') return { entry: hit, promise: new Promise(res => hit.waiters.push(res)) };
      return { entry: hit, promise: Promise.resolve(hit) };
    }
    const entry = {
      state: 'loading', kind: it.kind, text: null, blob: null, url: null, size: null,
      empty: false, over: null, unsupported: false, truncated: null,
      toc: null, tocTruncated: false, error: null, waiters: [], lastUse: ++clock,
    };
    map.set(key, entry);
    return { entry, promise: null };
  }
  function finishOk(entry, fields, protectedKeys) {
    if (!opts.fresh()) { map.delete(entry.key); resolveWaiters(entry, null); return null; }
    Object.assign(entry, fields, { state: 'ok' });
    evict(protectedKeys);
    resolveWaiters(entry, entry);
    return entry;
  }
  function finishErr(entry, e, protectedKeys) {
    if (!opts.fresh()) { map.delete(entry.key); resolveWaiters(entry, null); return null; }
    entry.state = 'error';
    entry.error = { message: (e && e.message) || uiText('文件读取失败'), status: (e && e.status) || 0 };
    evict(protectedKeys);
    resolveWaiters(entry, entry);
    return entry;
  }

  /** inline 通道（previewable 条目）：image→objectURL；text→decode（markdown 附 toc）；空→empty。 */
  function load(it, protectedKeys) {
    const { entry, promise } = begin(it);
    if (promise) return promise;
    entry.key = it.itemKey;
    const p = opts.fetchBytes(it, 'inline').then(async blob => {
      if (!opts.fresh()) { map.delete(it.itemKey); resolveWaiters(entry, null); return null; }
      const size = blob && blob.size != null ? blob.size : null;
      if (size === 0) return finishOk(entry, { size: 0, empty: true }, protectedKeys);
      if (it.kind === 'image') {
        if (size != null && size > imageMax) return finishOk(entry, { size, over: 'image' }, protectedKeys);
        const url = createURL ? createURL(blob) : null;
        return finishOk(entry, { size, blob, url }, protectedKeys);
      }
      if (dlvIsTextKind(it.kind)) {
        let text = '';
        try { text = await blob.text(); } catch (_) { text = ''; }
        if (size != null && size > textMax) {
          const t = dlvTruncateUtf8(text, textMax);
          const fields = { size, text: t.text, truncated: { shown: t.bytes, total: size } };
          attachMarkdown(entry, t.text);
          return finishOk(entry, fields, protectedKeys);
        }
        attachMarkdown(entry, text);
        return finishOk(entry, { size, text }, protectedKeys);
      }
      return finishOk(entry, { size, unsupported: true }, protectedKeys);
    }).catch(e => finishErr(entry, e, protectedKeys));
    return p;
  }

  /** attachment 通道真截断（TL 裁定①）：超限文本一次性拉取（≤20MiB）→按 textMax 字符边界截断；
      缓存仅存截断文本+元数据，不持有整块 blob（下载走面板 downloadOne 重拉）。 */
  function loadTruncated(it, protectedKeys) {
    const { entry, promise } = begin(it);
    if (promise) return promise;
    entry.key = it.itemKey;
    const p = opts.fetchBytes(it, 'attachment').then(async blob => {
      if (!opts.fresh()) { map.delete(it.itemKey); resolveWaiters(entry, null); return null; }
      const total = blob && blob.size != null ? blob.size : null;
      let text = '';
      try { text = await blob.text(); } catch (_) { text = ''; }
      const t = dlvTruncateUtf8(text, textMax);
      attachMarkdown(entry, t.text);
      return finishOk(entry, {
        size: total, text: t.text, truncated: { shown: t.bytes, total: total == null ? t.bytes : total },
      }, protectedKeys);
    }).catch(e => finishErr(entry, e, protectedKeys));
    return p;
  }

  return {
    map,
    get: key => map.get(key) || null,
    delete: key => { const e = map.get(key); if (e && e.url && revokeURL) { try { revokeURL(e.url); } catch (_) {} } map.delete(key); },
    clear: () => { for (const e of map.values()) if (e.url && revokeURL) { try { revokeURL(e.url); } catch (_) {} } map.clear(); },
    evict,
    load,
    loadTruncated,
    get size() { return map.size; },
  };
}

/* ============================================================
   视图工厂（调用期消费注入 DOM 助手；加载期零 DOM）
   ============================================================ */

/** 长文件名 DOM（head ellipsis + tail flex:none + title 全称；短名 head 单段省略，恒单行不挤压布局）。 */
function dlvReadingNameNode(D, name, cls) {
  const e = dlvMidEllipsis(name);
  return D.h('span', { class: cls || 'dlv4-name', title: e.full },
    D.h('span', { class: 'dlv4-name-head' }, e.head),
    e.tail ? D.h('span', { class: 'dlv4-name-tail' }, e.tail) : null);
}

/** 目录数据源（当前筛选视图，与列表态同口径；非 superseded 当前版本+状态条目）。
    返回 [{ td, rk, groups:{main,subs,repo,unattributed}, items:[扁平] }]。 */
function dlvReadingCatalogData(D) {
  const out = [];
  for (const td of D.partitions(D.dto)) {
    const roundItems = D.itemsOfRound(D.dto, td);
    const viewItems = D.roundViewItems(roundItems, td, D.stageSel);
    const g = D.partitionGroups(viewItems, td);
    const flat = [];
    const pushCurrent = list => { for (const it of list) if (it.versionState !== 'superseded') flat.push(it); };
    pushCurrent(g.main);
    for (const s of g.subs) pushCurrent(s.items);
    pushCurrent(g.repo);
    pushCurrent(g.unattributed);
    out.push({ td, rk: D.roundKey(td), groups: g, items: flat });
  }
  return out;
}

/** 阅读区构建（设计 §3-§9）。返回 { nodes:[topbar, readGrid], afterDraw, refreshCatalog, setActivePane }。
    D = 面板注入依赖（见 views-requirements-deliverables.js readDeps）。 */
function dlvReadingBuildArea(D) {
  const rs = D.readState;
  const h = D.h;

  /* ---------- 阅读顶栏 ---------- */
  const backBtn = h('button', {
    type: 'button', class: 'dlv4-topbtn', title: uiText('返回文件列表（保留最后阅读文件与滚动位置）'),
    onclick: () => D.exitReading(),
  }, D.icon('hd-back', 15), uiText('返回列表'));
  const compareBtn = h('button', {
    type: 'button', class: 'dlv4-topbtn dlv4-compare-btn', 'aria-pressed': String(rs.compare),
    title: rs.compare ? uiText('关闭并排核对') : uiText('开启并排核对（任选两报告左右对照）'),
    onclick: () => { rs.compare = !rs.compare; if (rs.compare && !rs.panes.B.itemKey) rs.activePane = rs.activePane || 'A'; D.draw(); },
  }, D.icon('hd-compare', 15), rs.compare ? uiText('退出并排') : uiText('并排核对'));
  const focusBtn = h('button', {
    type: 'button', class: 'dlv4-topbtn dlv4-focus-btn', 'aria-pressed': String(rs.focus),
    title: rs.focus ? uiText('退出专注模式') : uiText('专注阅读（弱化周边，仅留正文）'),
    onclick: () => D.setFocus(!rs.focus),
  }, D.icon('hd-eye', 15), rs.focus ? uiText('退出专注') : uiText('专注'));
  const exitFocusBtn = h('button', {
    type: 'button', class: 'dlv4-topbtn dlv4-exitfocus-btn', title: uiText('退出专注模式（恢复布局与滚动位置）'),
    onclick: () => D.setFocus(false),
  }, D.icon('hd-eye-off', 15), uiText('退出专注'));
  const drawerBtn = h('button', {
    type: 'button', class: 'dlv4-topbtn dlv4-drawer-btn', 'aria-expanded': String(rs.drawerOpen),
    title: uiText('开合目录抽屉'), onclick: () => { rs.drawerOpen = !rs.drawerOpen; D.draw(); },
  }, D.icon('hd-menu', 15), uiText('目录'));
  const topbar = h('div', { class: 'dlv4-topbar' }, backBtn, compareBtn, focusBtn, exitFocusBtn, drawerBtn);

  /* ---------- 左紧凑分组目录 ---------- */
  const catalogData = dlvReadingCatalogData(D);
  const allFlat = [];
  for (const sec of catalogData) for (const it of sec.items) allFlat.push(it);
  // 默认最终报告置顶（即使被阶段筛选排除，§6.3）
  const finalItem = rs.finalPick && rs.finalPick.item ? rs.finalPick.item : null;
  const finalInView = finalItem && allFlat.some(it => it.itemKey === finalItem.itemKey);

  const searchInput = h('input', {
    type: 'text', class: 'dlv4-search', placeholder: uiText('搜索文件名 / 文内标题'),
    value: rs.catalogQuery, 'aria-label': uiText('目录内搜索'),
  });
  const searchHint = h('div', { class: 'dlv4-search-hint' }, uiText('文内标题命中仅覆盖已打开过的文件'));
  const catalogList = h('div', { class: 'dlv4-cat-list' });

  function catRow(it, opts) {
    const o = opts || {};
    const active = rs.panes.A.itemKey === it.itemKey || (rs.compare && rs.panes.B.itemKey === it.itemKey);
    const kids = [];
    kids.push(h('span', { class: 'dlv4-cat-ico', 'aria-hidden': 'true' }, D.icon(D.kindIcon(it.kind), 14)));
    if (it.categoryLabel) kids.push(h('span', { class: 'dlv4-cat-cat' }, it.categoryLabel));
    kids.push(dlvReadingNameNode(D, it.name || '—', 'dlv4-name dlv4-cat-name'));
    if (o.finalBadge) kids.push(D.badge(uiText('本轮最终报告'), 'green'));
    if (it.availability !== 'ok') {
      const meta = D.availMeta(it.availability);
      kids.push(D.badge(meta.label, meta.tone));
    }
    kids.push(D.badge(D.sourceLabel(it.sourceType), it.sourceType === 'repo-commit' ? 'green' : it.sourceType === 'task-attachment' ? 'cyan' : 'blue'));
    if (D.isAllMode) kids.push(D.badge(it.roundNo == null ? uiText('历史执行') : uiText("第 {0} 轮", it.roundNo), 'gray'));
    const title = (it.name || '') + '\n' + D.rowTitle(it) + (it.availability !== 'ok' && it.availabilityReason ? '\n' + it.availabilityReason : '');
    return h('button', {
      type: 'button', class: 'dlv4-cat-item', 'data-dlv-cat-item': it.itemKey,
      'aria-current': active ? 'true' : 'false', title,
      onclick: () => { D.openItem(rs.activePane || 'A', it); rs.drawerOpen = false; D.draw(); },
    }, ...kids);
  }

  function renderCatalogList() {
    const res = dlvCatalogSearch(rs.catalogQuery, allFlat, D.cache);
    const nodes = [];
    if (finalItem && !finalInView && !res.active) nodes.push(catRow(finalItem, { finalBadge: true }));
    if (res.active) {
      nodes.push(h('div', { class: 'dlv4-cat-group' }, uiText("文件（{0}）", res.files.length)));
      if (res.files.length) for (const it of res.files) nodes.push(catRow(it, { finalBadge: finalItem && it.itemKey === finalItem.itemKey }));
      else nodes.push(h('div', { class: 'dlv4-cat-empty' }, uiText('没有匹配的文件')));
      nodes.push(h('div', { class: 'dlv4-cat-group' }, uiText("文内标题（{0}）", res.headings.length)));
      if (res.headings.length) {
        for (const hd of res.headings) {
          nodes.push(h('button', {
            type: 'button', class: 'dlv4-cat-item dlv4-cat-heading', title: hd.name + ' · ' + hd.text,
            style: 'padding-left:' + (6 + (hd.level - 1) * 12) + 'px',
            onclick: () => {
              const it = D.itemByKey(hd.itemKey);
              if (!it) return;
              const paneKey = rs.activePane || 'A';
              D.openItem(paneKey, it);
              rs.panes[paneKey].pendingAnchor = hd.anchorId;
              rs.drawerOpen = false;
              D.draw();
            },
          }, D.icon('hd-report', 13), h('span', { class: 'dlv4-cat-hname' }, hd.name), h('span', { class: 'dlv4-cat-htext' }, hd.text)));
        }
      } else nodes.push(h('div', { class: 'dlv4-cat-empty' }, uiText('没有匹配的标题（仅已打开文件）')));
      if (!res.files.length && !res.headings.length) nodes.push(h('div', { class: 'dlv4-cat-empty' }, uiText('没有匹配的文件或标题')));
    } else {
      for (const sec of catalogData) {
        const roundTitle = sec.td.roundNo == null ? uiText('历史执行（无轮次记录）') : uiText("第 {0} 轮", sec.td.roundNo);
        if (D.isAllMode) nodes.push(h('div', { class: 'dlv4-cat-round' }, roundTitle));
        const g = sec.groups;
        const emitGroup = (label, list) => {
          const cur = list.filter(it => it.versionState !== 'superseded');
          if (!cur.length) return;
          nodes.push(h('div', { class: 'dlv4-cat-group' }, label + '（' + cur.length + '）'));
          for (const it of D.sortGroupRows(cur)) nodes.push(catRow(it, { finalBadge: finalItem && it.itemKey === finalItem.itemKey }));
        };
        emitGroup(uiText('主任务交付'), g.main);
        for (const s of g.subs) emitGroup(s.sub.title || s.sub.subTaskId, s.items);
        emitGroup(uiText('仓库交付文件'), g.repo);
        emitGroup(uiText('待核实'), g.unattributed);
      }
      if (!nodes.length) nodes.push(h('div', { class: 'dlv4-cat-empty' }, uiText('当前筛选视图暂无文件')));
    }
    catalogList.replaceChildren(...nodes);
  }
  searchInput.addEventListener('input', e => { rs.catalogQuery = e.target.value; renderCatalogList(); });
  renderCatalogList();

  const catalog = h('div', { class: 'dlv4-catalog' }, searchInput, searchHint, catalogList);

  /* ---------- 右正文 pane 区 ---------- */
  const paneRefs = {};

  function paneHead(key, it) {
    const kids = [];
    kids.push(h('span', { class: 'dlv4-pane-tag' }, key));
    if (it) {
      kids.push(h('span', { class: 'dlv4-cat-ico', 'aria-hidden': 'true' }, D.icon(D.kindIcon(it.kind), 15)));
      kids.push(dlvReadingNameNode(D, it.name || '—', 'dlv4-name dlv4-pane-name'));
      kids.push(D.badge(D.sourceLabel(it.sourceType), 'gray'));
      if (D.isAllMode || it.roundNo != null) kids.push(D.badge(it.roundNo == null ? uiText('历史执行') : uiText("第 {0} 轮", it.roundNo), 'gray'));
      if (it.isFinal) kids.push(D.badge(uiText("本轮最终报告{0}", (it.version != null ? ' · v' + it.version : '')), 'green'));
    } else {
      kids.push(h('span', { class: 'dlv4-pane-empty-name' }, key === 'B' ? uiText('选择对照文件') : uiText('未选择文件')));
    }
    const push = h('span', { class: 'dlv4-push' });
    kids.push(push);
    // 标题定位下拉（toc 非空时）
    const entry = it ? D.cache.get(it.itemKey) : null;
    if (entry && entry.state === 'ok' && Array.isArray(entry.toc) && entry.toc.length) {
      const opts = [{ value: '', label: uiText('标题定位…') }].concat(entry.toc.map(t => ({ value: t.id, label: '　'.repeat(t.level - 1) + t.text })));
      const sel = D.select({ id: 'dlv4-toc-' + key, value: '', options: opts, onChange: v => { if (v) D.anchorTo(key, v); } });
      sel.setAttribute('aria-label', uiText('标题定位'));
      sel.className = 'dlv4-toc-select';
      kids.push(sel);
      if (entry.tocTruncated) kids.push(h('span', { class: 'dlv4-toc-trunc', title: uiText("目录过长，仅显示前 {0} 项", D.tocMax) }, uiText("目录过长，仅显示前 {0} 项", D.tocMax)));
    }
    if (it && it.downloadable) {
      kids.push(h('button', { type: 'button', class: 'dlv4-iconbtn', title: uiText('下载完整文件（attachment）'), 'aria-label': uiText("下载 {0}", (it.name || '')), onclick: () => D.downloadOne(it) }, D.icon('hd-download', 15)));
    }
    if (key === 'B' && rs.compare) {
      kids.push(h('button', { type: 'button', class: 'dlv4-iconbtn', title: uiText('关闭对照 pane'), 'aria-label': uiText('关闭对照 pane'), onclick: () => { dlvPaneOpenFile(rs.panes.B, null); D.draw(); } }, D.icon('hd-close', 15)));
    }
    return h('div', { class: 'dlv4-pane-head' }, ...kids);
  }

  function stateBox(cls, kids) { return h('div', { class: 'dlv4-state ' + (cls || '') }, ...kids); }

  function retryBtn(it, entry) {
    const busy = D.retryBusy.has(it.itemKey);
    return h('button', {
      type: 'button', class: 'dlv4-retry', disabled: busy ? true : null,
      title: uiText('重新读取该文件（不影响另一 pane）'),
      onclick: () => { D.cache.delete(it.itemKey); D.loadPane(rs.activePane === 'B' && rs.panes.B.itemKey === it.itemKey ? 'B' : 'A', it); },
    }, busy ? D.spinner() : D.icon('hd-refresh', 14), busy ? uiText('重试中…') : uiText('重试'));
  }

  function renderContent(key, it) {
    const pane = rs.panes[key];
    const content = h('div', { class: 'dlv4-pane-content', 'data-dlv-pane-content': key, tabindex: '0' });
    paneRefs[key] = { content };
    // 滚动 → state（rAF 节流，仅内存写）
    let raf = false;
    content.addEventListener('scroll', () => {
      if (raf) return;
      raf = true;
      const run = () => { raf = false; pane.scrollTop = content.scrollTop; };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run); else run();
    });
    // pane 激活（点击任意区域）
    content.addEventListener('mousedown', () => setActivePane(key));

    if (!it) {
      if (key === 'A' && rs.finalPick && !rs.finalPick.item) {
        // 缺失最终报告态（设计 §6.2 逐字文案；候选可点击切入 pane，不虚构不空白）
        const texts = dlvFinalMissingTexts(rs.finalPick, D.fmtTime);
        const cands = rs.finalPick.candidates || [];
        const candNodes = cands.length
          ? cands.map(x => h('button', {
            type: 'button', class: 'dlv4-cat-item', title: D.rowTitle(x),
            onclick: () => { D.openItem('A', x); D.draw(); },
          },
            h('span', { class: 'dlv4-cat-ico', 'aria-hidden': 'true' }, D.icon(D.kindIcon(x.kind), 14)),
            dlvReadingNameNode(D, x.name || '—', 'dlv4-name'),
            D.badge(D.sourceLabel(x.sourceType), 'gray'),
            D.badge(x.roundNo == null ? uiText('历史执行') : uiText("第 {0} 轮", x.roundNo), 'gray'),
            h('span', { class: 'dlv4-cat-htext' }, D.fmtTime(x.lastModified))))
          : [h('div', { class: 'dlv4-state-sub' }, texts.emptyLine)];
        content.append(h('div', { class: 'dlv4-missing' },
          h('div', { class: 'dlv4-missing-title' }, texts.title),
          h('div', { class: 'dlv4-missing-basis' }, texts.basisLine),
          h('div', { class: 'dlv4-missing-rule' }, texts.ruleLine),
          h('div', { class: 'dlv4-missing-cands' }, ...candNodes)));
        return content;
      }
      if (key === 'B' && rs.compare) {
        const list = allFlat.filter(x => x.availability === 'ok' && x.previewable && x.itemKey !== rs.panes.A.itemKey);
        content.append(stateBox('dlv4-choose', [
          h('div', { class: 'dlv4-state-title' }, uiText('选择对照文件')),
          h('div', { class: 'dlv4-state-sub' }, uiText('从下方任选一份与左侧并排核对（各自独立滚动）')),
          h('div', { class: 'dlv4-choose-list' }, ...list.map(x => h('button', {
            type: 'button', class: 'dlv4-cat-item', title: x.name,
            onclick: () => { D.openItem('B', x); D.draw(); },
          }, D.icon(D.kindIcon(x.kind), 14), dlvReadingNameNode(D, x.name || '—', 'dlv4-name')))),
        ]));
      } else {
        content.append(stateBox('', [h('div', { class: 'dlv4-state-sub' }, uiText('从左侧目录选择文件开始阅读'))]));
      }
      return content;
    }

    // 覆盖警示横幅（UI-9 沿用）
    const bannerText = D.overwriteBanner(it);
    if (bannerText) content.append(h('div', { class: 'dlv4-banner' }, D.icon('hd-warning', 14), h('span', null, bannerText)));

    // 来源状态异常（availability≠ok）：错误态 + retryItem（item-status 通道）
    if (it.availability !== 'ok') {
      const meta = D.availMeta(it.availability);
      const kids = [
        h('div', { class: 'dlv4-state-title' }, D.badge(meta.label, meta.tone), ' ' + (it.name || '—')),
        h('div', { class: 'dlv4-state-sub' }, it.availabilityReason || uiText('来源状态异常')),
      ];
      if (it.retryable) {
        const busy = D.retryBusy.has(it.itemKey);
        kids.push(h('button', { type: 'button', class: 'dlv4-retry', disabled: busy ? true : null, onclick: () => D.retryItem(it) }, busy ? D.spinner() : D.icon('hd-refresh', 14), busy ? uiText('重试中…') : uiText('重试')));
      } else {
        kids.push(h('div', { class: 'dlv4-state-sub' }, uiText('不可重试')));
      }
      content.append(stateBox('dlv4-err', kids));
      return content;
    }

    const entry = D.cache.get(it.itemKey);

    // 超限/不可预览提示态（零请求；TL 裁定①图片>8MiB / >20MiB / svg-other）
    if (!it.previewable && !(entry && entry.state === 'ok' && entry.truncated)) {
      const overText = it.kind === 'image'
        ? uiText('图片超过 8MiB 在线预览上限，无法语义截断，请下载查看')
        : (dlvIsTextKind(it.kind) ? uiText('文件超过在线预览上限（文本 2MiB）') : uiText('该类型不支持在线预览，请下载查看'));
      const kids = [
        h('div', { class: 'dlv4-state-title' }, D.icon('hd-file', 16), uiText(" 大文件 · {0}", (it.name || '—'))),
        h('div', { class: 'dlv4-state-sub' }, overText),
        h('div', { class: 'dlv4-state-sub' }, uiText("大小：{0}{1}", D.fmtBytes(it.size), (it.size == null ? uiText('（列表期未知，读取期实测）') : ''))),
      ];
      if (it.downloadable) {
        kids.push(h('button', { type: 'button', class: 'dlv4-retry', onclick: () => D.downloadOne(it) }, D.icon('hd-download', 14), uiText('下载完整文件')));
      } else {
        kids.push(h('div', { class: 'dlv4-state-sub' }, uiText('超过 20MiB 下载上限，请从任务文件空间/仓库提交源查看')));
      }
      content.append(stateBox('dlv4-big', kids));
      return content;
    }

    if (!entry || entry.state === 'loading') {
      content.append(stateBox('', [D.spinner(), h('span', null, uiText(' 正文加载中…'))]));
      return content;
    }
    if (entry.state === 'error') {
      const st = entry.error.status || 0;
      let text = entry.error.message || uiText('文件读取失败');
      let canRetry = true;
      if (st === 403) { text = uiText('无权限读取该文件（请联系管理员开通项目权限）'); canRetry = false; }
      const kids = [
        h('div', { class: 'dlv4-state-title' }, D.badge(uiText("读取失败{0}", (st ? ' · ' + st : '')), 'red')),
        h('div', { class: 'dlv4-state-sub' }, text),
      ];
      if (canRetry) kids.push(retryBtn(it, entry));
      content.append(stateBox('dlv4-err', kids));
      return content;
    }

    // ok
    if (entry.empty) {
      content.append(stateBox('dlv4-empty', [
        h('div', { class: 'dlv4-state-title' }, uiText('空文件（0B），无正文内容')),
        h('div', { class: 'dlv4-state-sub' }, (it.name || '—') + ' · ' + D.sourceLabel(it.sourceType) + ' · ' + D.fmtTime(it.lastModified)),
      ]));
      return content;
    }
    if (entry.over === 'image') {
      content.append(stateBox('dlv4-big', [
        h('div', { class: 'dlv4-state-title' }, uiText('图片超过 8MiB 上限，请下载')),
        h('div', { class: 'dlv4-state-sub' }, uiText("大小：{0}", D.fmtBytes(entry.size))),
        it.downloadable ? h('button', { type: 'button', class: 'dlv4-retry', onclick: () => D.downloadOne(it) }, D.icon('hd-download', 14), uiText('下载完整文件')) : null,
      ]));
      return content;
    }
    if (entry.unsupported) {
      content.append(stateBox('dlv4-big', [
        h('div', { class: 'dlv4-state-title' }, uiText('该类型不支持在线预览，请下载查看')),
        it.downloadable ? h('button', { type: 'button', class: 'dlv4-retry', onclick: () => D.downloadOne(it) }, D.icon('hd-download', 14), uiText('下载完整文件')) : null,
      ]));
      return content;
    }
    if (it.kind === 'image' && entry.url) {
      content.append(h('img', { class: 'dlv4-img', src: entry.url, alt: it.name || uiText('图片') }));
      return content;
    }

    // 文本类（含真截断）
    const text = entry.text == null ? '' : entry.text;
    if (entry.truncated) {
      content.append(h('div', { class: 'dlv4-truncnote' },
        D.icon('hd-warning', 14),
        h('span', null, uiText("已按在线阅读上限截断（显示 {0} 字节 / 全文 {1} 字节）", entry.truncated.shown, entry.truncated.total)),
        it.downloadable ? h('button', { type: 'button', class: 'dlv4-trunc-dl', onclick: () => D.downloadOne(it) }, D.icon('hd-download', 13), uiText('下载完整文件')) : null));
    }
    if (it.kind === 'markdown') {
      let rendered = null;
      if (D.markdown) { try { rendered = D.markdown(text); } catch (_) { rendered = null; } }
      if (rendered && typeof rendered.html === 'string') {
        const md = h('div', { class: 'dlv4-md', html: rendered.html });
        injectCopyButtons(md, entry);
        content.append(md);
      } else {
        content.append(h('pre', { class: 'dlv4-plain' }, text));
      }
    } else if (it.kind === 'json') {
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch (_) { /* 解析失败原样 */ }
      content.append(h('pre', { class: 'dlv4-plain' }, pretty));
    } else {
      content.append(h('pre', { class: 'dlv4-plain' }, text));
    }

    // 复制/折叠委托（单一 click 委托；复制源=缓存原文，非 DOM 文本）
    content.addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      const copyBtn = t.closest('.dlv-md-code-copy');
      if (copyBtn) {
        e.preventDefault();
        const idx = Number(copyBtn.getAttribute('data-dlv-code-idx'));
        const sources = dlvReadFenceSources(entry.text == null ? '' : entry.text);
        const src = sources[idx] == null ? '' : sources[idx];
        Promise.resolve(D.copyText(src)).then(ok => {
          D.toast(ok ? uiText("已复制代码（{0} 字符）", src.length) : uiText('复制失败，请手动复制'), ok ? 'green' : 'red');
        });
        return;
      }
      const toggle = t.closest('.dlv-md-code-toggle');
      if (toggle) {
        const block = toggle.closest('.dlv-md-code');
        const pre = block && block.querySelector('pre');
        if (!pre) return;
        const expanded = pre.style.maxHeight === 'none';
        pre.style.maxHeight = expanded ? '360px' : 'none';
        toggle.textContent = expanded ? uiText('展开全部') : uiText('收起');
      }
    });
    return content;
  }

  /** 渲染完成后向每个 .dlv-md-code 头栏 additive 追加复制按钮（渲染器纯函数输出零改写）。 */
  function injectCopyButtons(mdHost, entry) {
    const blocks = mdHost.querySelectorAll('.dlv-md-code');
    let i = 0;
    for (const block of blocks) {
      const headRow = block.children && block.children[0];
      const btn = h('button', { type: 'button', class: 'dlv-md-code-copy', 'data-dlv-code-idx': String(i), title: uiText('复制代码原文（含缩进/引号/中文，逐字节）') }, uiText('复制'));
      if (headRow && headRow.append) headRow.append(btn);
      else block.append(btn);
      i++;
    }
  }

  function buildPane(key) {
    const pane = rs.panes[key];
    const it = pane.itemKey ? D.itemByKey(pane.itemKey) : null;
    const head = paneHead(key, it);
    const content = renderContent(key, it);
    head.addEventListener('mousedown', () => setActivePane(key));
    const paneEl = h('div', { class: 'dlv4-pane' + (rs.activePane === key ? ' dlv4-pane-active' : ''), 'data-dlv-pane': key }, head, content);
    return paneEl;
  }

  const paneA = buildPane('A');
  const paneB = rs.compare ? buildPane('B') : null;
  const abTabs = rs.compare ? h('div', { class: 'dlv4-abtabs' },
    h('button', { type: 'button', class: 'dlv4-abtab' + (rs.narrowTab === 'A' ? ' active' : ''), 'aria-pressed': String(rs.narrowTab === 'A'), onclick: () => D.setNarrowTab('A') }, 'A · ' + ((rs.panes.A.itemKey && D.itemByKey(rs.panes.A.itemKey) || {}).name || uiText('未选择'))),
    h('button', { type: 'button', class: 'dlv4-abtab' + (rs.narrowTab === 'B' ? ' active' : ''), 'aria-pressed': String(rs.narrowTab === 'B'), onclick: () => D.setNarrowTab('B') }, 'B · ' + ((rs.panes.B.itemKey && D.itemByKey(rs.panes.B.itemKey) || {}).name || uiText('未选择'))),
  ) : null;
  const panes = h('div', {
    class: 'dlv4-panes', 'data-compare': rs.compare ? '1' : '0', 'data-narrow-tab': rs.narrowTab,
  }, abTabs, paneA, paneB);

  const readGrid = h('div', { class: 'dlv4-read', 'data-drawer': rs.drawerOpen ? '1' : '0' }, catalog, panes);

  /* ---------- pane 激活（细焦点环 + 目录 aria-current，原地更新不重绘保滚动） ---------- */
  function setActivePane(key) {
    if (rs.activePane === key) return;
    rs.activePane = key;
    for (const k of ['A', 'B']) {
      const el = readGrid.querySelector('[data-dlv-pane="' + k + '"]');
      if (el) el.className = 'dlv4-pane' + (k === key ? ' dlv4-pane-active' : '');
    }
    refreshCatalogActive();
  }
  function refreshCatalogActive() {
    const items = catalogList.querySelectorAll('[data-dlv-cat-item]');
    for (const el of items) {
      const k = el.getAttribute('data-dlv-cat-item');
      const active = rs.panes.A.itemKey === k || (rs.compare && rs.panes.B.itemKey === k);
      el.setAttribute('aria-current', active ? 'true' : 'false');
    }
  }

  /* ---------- 绘制后滚动恢复 / 锚点定位（afterDraw） ---------- */
  function afterDraw() {
    for (const key of ['A', 'B']) {
      const ref = paneRefs[key];
      if (!ref || !ref.content) continue;
      const pane = rs.panes[key];
      const content = ref.content;
      if (pane.pendingAnchor) {
        const id = pane.pendingAnchor;
        pane.pendingAnchor = null;
        const target = content.querySelector('#' + (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id));
        if (target && content.getBoundingClientRect) {
          const hr = content.getBoundingClientRect();
          const tr = target.getBoundingClientRect();
          content.scrollTop += tr.top - hr.top - 4;
        }
        pane.anchorId = id;
        pane.scrollTop = content.scrollTop;
      } else {
        content.scrollTop = pane.scrollTop || 0;
      }
    }
  }

  return { nodes: [topbar, readGrid], afterDraw, refreshCatalog: renderCatalogList, setActivePane };
}

/* ---------- pane 加载编排（设计 §3.4/§10/§11；fresh+token+roundKey 三重守卫） ---------- */

/** 打开文件入 pane（token++ 复位；按 previewable/超限分流；缓存命中零请求）。 */
function dlvReadingOpenItem(D, paneKey, it) {
  const rs = D.readState;
  const pane = rs.panes[paneKey];
  dlvPaneOpenFile(pane, it.itemKey);
  rs.lastItemKey = it.itemKey;
  rs.activePane = paneKey;
  if (it.availability !== 'ok') { D.draw(); return; }
  if (!it.previewable) {
    // 文本类已知超限且 downloadable → attachment 真截断（TL 裁定①）；其余提示态零请求
    if (dlvIsTextKind(it.kind) && it.downloadable && it.size != null && it.size > D.textMax) {
      dlvReadingLoadPane(D, paneKey, it);
    } else {
      D.draw();
    }
    return;
  }
  dlvReadingLoadPane(D, paneKey, it);
}

/** pane 正文加载（单飞缓存 + 过期丢弃；inline 422 超限文本→attachment 真截断）。 */
function dlvReadingLoadPane(D, paneKey, it) {
  const rs = D.readState;
  const pane = rs.panes[paneKey];
  const token = pane.token;
  const guard = () => D.fresh() && rs === D.readState && rs.roundKey === D.activeKey() &&
    rs.panes[paneKey] === pane && pane.token === token && pane.itemKey === it.itemKey;
  const hit = D.cache.get(it.itemKey);
  if (hit && (hit.state === 'ok' || hit.state === 'error')) { D.draw(); return; }
  const knownOver = !it.previewable && dlvIsTextKind(it.kind) && it.downloadable && it.size != null && it.size > D.textMax;
  const p = knownOver ? D.cache.loadTruncated(it, D.protectedKeys()) : D.cache.load(it, D.protectedKeys());
  D.draw();
  p.then(entry => {
    if (!guard() || !entry) return;
    if (entry.state === 'error' && entry.error && entry.error.status === 422 &&
      /上限|请下载/.test(entry.error.message || '') && dlvIsTextKind(it.kind) && it.downloadable) {
      D.cache.delete(it.itemKey);
      const p2 = D.cache.loadTruncated(it, D.protectedKeys());
      D.draw();
      p2.then(e2 => { if (guard() && e2) D.draw(); });
      return;
    }
    D.draw();
  });
}

/* ---------- 列表态两处 additive 阅读入口（设计 §3.2；AC1 冻结面外唯一增量，TL 裁定④） ---------- */

/** 列表态绘制后注入：① 文件行操作簇首位「阅读」按钮（previewable）；② 工具条筛选后「阅读区」按钮。
    既有 DOM 与次序逐字节不变（仅 insertBefore/append 新节点）；幂等（已注入跳过）。 */
function dlvReadingInjectListEntries(bodyHost, D) {
  if (!bodyHost) return;
  // ① 文件行「阅读」
  const rows = dlvReadingWalk(bodyHost, el => el.getAttribute && el.getAttribute('data-dlv-file') != null);
  for (const row of rows) {
    const key = row.getAttribute('data-dlv-file');
    const it = D.itemByKey(key);
    if (!it || !it.previewable) continue;
    const actions = dlvReadingWalk(row, el => dlvClassOf(el).split(/\s+/).includes('dlv3-actions'))[0];
    if (!actions) continue;
    if (dlvReadingWalk(actions, el => dlvClassOf(el).split(/\s+/).includes('dlv3-read')).length) continue;
    const btn = D.h('button', {
      type: 'button', class: 'dlv3-read', 'data-dlv-read': key, title: uiText('进入阅读区阅读该文件'),
      onclick: () => D.enterReading(it),
    }, uiText('阅读'));
    if (actions.insertBefore) actions.insertBefore(btn, actions.firstChild || null);
    else actions.append(btn);
  }
  // ② 工具条「阅读区」
  const toolbar = dlvReadingWalk(bodyHost, el => dlvClassOf(el).split(/\s+/).includes('dlv3-toolbar'))[0];
  if (toolbar && !dlvReadingWalk(toolbar, el => dlvClassOf(el).split(/\s+/).includes('dlv4-enter')).length) {
    const enter = D.h('button', {
      type: 'button', class: 'dlv4-enter', title: uiText('进入双栏阅读区（默认本轮最终报告）'),
      onclick: () => D.enterReading(null),
    }, D.icon('hd-eye', 15), uiText('阅读区'));
    const filters = dlvReadingWalk(toolbar, el => dlvClassOf(el).split(/\s+/).includes('dlv3-filters'))[0];
    const parent = filters && (filters.parentNode || filters.parent);
    if (filters && parent && typeof parent.insertBefore === 'function') {
      // 精确插入到 filters 之后：真实 DOM 用 nextSibling（null=末位，insertBefore(null) 即追加）；
      // 迷你 DOM 替身用 children 数组索引。
      let next = null;
      if (filters.nextSibling !== undefined) next = filters.nextSibling;
      else if (parent.children && Array.isArray(parent.children)) next = parent.children[parent.children.indexOf(filters) + 1] || null;
      parent.insertBefore(enter, next);
    } else {
      toolbar.append(enter);
    }
  }
}

/** 类名读取（真实 DOM SVG 的 className 为 SVGAnimatedString 对象，统一经 getAttribute('class') 读取；
    迷你 DOM 替身 getAttribute('class') 同口径）。 */
function dlvClassOf(el) {
  if (!el) return '';
  if (typeof el.getAttribute === 'function') return el.getAttribute('class') || '';
  return typeof el.className === 'string' ? el.className : '';
}

/** 轻量树遍历（不依赖 querySelector，迷你 DOM 替身可用）。 */
function dlvReadingWalk(root, pred) {
  const out = [];
  const visit = el => {
    if (!el || typeof el === 'string' || typeof el === 'number' || el.nodeType === 3) return;
    if (pred(el)) out.push(el);
    for (const c of (el.children || [])) visit(c);
  };
  visit(root);
  return out;
}

/** 返回列表后高亮最后阅读文件行（细描边 data-dlv-last-read，不改行结构）+ scrollIntoView nearest。 */
function dlvReadingMarkLastRead(bodyHost, lastItemKey) {
  if (!bodyHost || !lastItemKey) return;
  const rows = dlvReadingWalk(bodyHost, el => el.getAttribute && el.getAttribute('data-dlv-file') === lastItemKey);
  for (const row of rows) {
    row.setAttribute('data-dlv-last-read', '1');
    if (typeof row.scrollIntoView === 'function') { try { row.scrollIntoView({ block: 'nearest' }); } catch (_) { row.scrollIntoView(); } }
  }
}

/** 专注模式 body 属性清理（退出阅读态/切轮复位时调用；focusHost 注入，默认 document.body）。 */
function dlvReadingCleanupFocus(focusHost) {
  const host = focusHost || (typeof document !== 'undefined' ? document.body : null);
  if (host && host.removeAttribute) host.removeAttribute('data-dlv-focus');
}

/* ---------- 命名空间（面板 typeof 守卫锚点；缺失时面板恒列表态，1744 逐字） ---------- */
var dlvReading = {
  // 纯函数
  isTextKind: dlvIsTextKind,
  targetRound: dlvReadTargetRound,
  pickFinalReport: dlvPickFinalReport,
  finalMissingTexts: dlvFinalMissingTexts,
  midEllipsis: dlvMidEllipsis,
  fenceSources: dlvReadFenceSources,
  catalogSearch: dlvCatalogSearch,
  layoutMode: dlvReadLayoutMode,
  truncateUtf8: dlvTruncateUtf8,
  createReadState: dlvCreateReadState,
  paneOpenFile: dlvPaneOpenFile,
  roundMismatch: dlvReadStateRoundMismatch,
  createCache: dlvCreateReadCache,
  cmpFinalTieBreak: dlvCmpFinalTieBreak,
  cmpAggItemsMirror: dlvCmpAggItemsMirror,
  // 视图工厂 / 编排
  buildArea: dlvReadingBuildArea,
  openItem: dlvReadingOpenItem,
  loadPane: dlvReadingLoadPane,
  injectListEntries: dlvReadingInjectListEntries,
  markLastRead: dlvReadingMarkLastRead,
  cleanupFocus: dlvReadingCleanupFocus,
  nameNode: dlvReadingNameNode,
  catalogData: dlvReadingCatalogData,
  walk: dlvReadingWalk,
  // 常量
  CACHE_MAX: DLV_READ_CACHE_MAX,
  BREAK_COMPARE: DLV_READ_BREAK_COMPARE,
  BREAK_DRAWER: DLV_READ_BREAK_DRAWER,
  BREAK_COMPACT: DLV_READ_BREAK_COMPACT,
};