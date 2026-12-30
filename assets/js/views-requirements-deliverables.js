/* ============================================================
   REQ-2026-1744 · 需求详情页「交付成果」面板（三期：Apple 风格与信息层级重构）
   契约唯一来源：REQ-2026-1744 派发描述 + arch-spec 视觉规范对照表（子任务
     01MAPYJMV88175DTZWCB2G75T2 Result）+ be-data 数据契约（子任务
     01MAPYJMTF5FWMB1M52TKWTF5Q Result §2）；视觉基准 1723-delivery.html（清单 10 v1）。
   1728 保留条款（契约 docs/design/2026-12-25-req-2026-1728-deliverables-phase2.md）：
     P2-F 筛选语义/缓存键/请求参数、P2-M2 主任务集合、P2-G1/G2/G4/G7 分组与归属、
     P2-R 数据范围（FE 零新增去重）、P2-N 计数空态、P2-C5 历史折叠、P2-C6 打包面。
   契约取代（TL 裁定 2026-12-26 批准，三项）：
     ① 1728 P2-C2「组默认展开」→ 1744 AC4「子任务/仓库/待核实组默认收起」（实例级记忆保留）；
     ② 1728 P2-C3 表格形态 → 纵向紧凑行（勾选/名称/大小/时间/操作数据语义逐项保留）；
     ③ 1725 预览宽 1100px → 原型 780px（渲染器 dlvMarkdownV2 零改动）。
   前身：REQ-2026-1728 双下拉×任务归属分组 / REQ-2026-1725 聚合面板
     （一期契约 contracts/req-2026-1725-deliverables-aggregate.md）
     + REQ-2026-1708/1711 页签与聚合链路（既有端点零改动，CMP-1/2）
   - 数据源 GET /deliverables/aggregate（元数据 only）+ additive envelope taskData
     （每覆盖轮 mainTask/subTasks/finalResult）；阶段选项来自任务数据归一阶段并集
     （只增不减），不按文件名/Agent/文件类型推断（P2-F4）
   - 首屏信息层级（AC4/AC7）：hero=状态 eyebrow+本轮标题+精简结论+可追溯指标+风险提示；
     指标/风险为 summary 原文的确定性纯函数推导（be-data §2.6 M1/M2/M3/R1，无 AI/无随机），
     无可靠数据 → facts 区整块隐藏、原文入口仍在；阈值不可得 → 只呈现实测值与原文口径，
     不自算达标徽标；「交付完成」不得呈现为「全部通过」
   - TL 裁定：仓库交付文件独立组（子任务组后、待核实组前）；选择模式退出即清空勾选；
     字体模块内 -apple-system 栈；主题消费 html[data-theme]（tokens.css --dlv-* 令牌组）
   - 一期纪律逐字保留：按需加载（收起零请求）/单飞旗标/epoch 路径过期丢弃/展开态页面级记忆/
     缓存 Map/A2 切轮锚点/预览/下载/重试通道与 SIZE/ZIP 上限/dlvMarkdownV2 安全渲染/
     footer 来源标注文案（UI-12，三期改为默认折叠呈现）
   - 只读：零 DB 写、不推进队列、不改 requirement.status；零新增定时器/轮询；零新增 AI/模型调用
   - REQ-2026-1731：胶囊头并入详情页顶部胶囊行末位（capHost 接收，结构与挂载分流零改动，AC17）
   ============================================================ */

/* ---------- 上限常量（契约 §3.4 前后端镜像，冻结数值；后端为最终权威） ---------- */
const DLV_TEXT_PREVIEW_MAX = 2 * 1024 * 1024;   // 文本在线预览 2MiB（md/txt/log/json/yaml/yml）
const DLV_IMAGE_PREVIEW_MAX = 8 * 1024 * 1024;  // 图片内联 8MiB（png/jpeg/webp 魔数嗅底）
const DLV_DOWNLOAD_MAX = 20 * 1024 * 1024;      // 单文件下载 20MiB
const DLV_ZIP_MAX_COUNT = 500;                  // 打包数量上限 500 份（物理去重后计数，ZIP-1）
const DLV_ZIP_MAX_BYTES = 200 * 1024 * 1024;    // 打包总大小上限 200MiB（解压后；size=null 不计入预检）
const DLV_AGG_MAX_ITEMS = 2000;                 // 聚合总条数上限（truncated 提示用）

/* ---------- 模块级状态（reqCapsuleOpenKeys / reqRoundDetailCache 同款范式：
   终态整页重绘不重置；浏览器整页刷新恢复默认） ---------- */
// 展开态页面级记忆：key = req.id（默认收起；用户显式展开后终态重绘保持）
const reqDlvOpenKeys = new Set();
// 聚合 DTO 按需缓存：key = req.id + ':' + roundSel + ':' + 轮次段（P2-F3：current 跟随选中轮，
// 显式轮号/全部轮次值本身含轮次语义恒 ''）→ { epoch, dto }。epoch 标签 = 创建面板时的 reqDetailEpoch；
// 整页重绘 epoch 递增自然失效重拉（无需额外清缓存锚点）
const reqDlvCache = new Map();
// 当前详情页面板实例登记：req.id → { host, onRoundChange }（A2 切轮回调查找入口；
// 重绘新实例覆盖旧登记，旧实例宿主脱离文档后 isConnected 守卫天然失效）
const reqDlvActive = new Map();
// REQ-2026-1728（P2-F4）：阶段选项需求级并集记忆 reqId → Map<stage, stageLabel>（只增不减；
// 切轮/切轮次模式永不移除已出现阶段选项，已选阶段值永不因选项消失被迫重置；整页刷新清空）
const reqDlvStageUnion = new Map();

/* ---------- 展示助手 ---------- */

/** 字节数 → 人类可读（SIZE-6：null=未知显「—」，0 显「0B」，二者语义不同不造数） */
function fmtDlvBytes(n) {
  if (n == null) return '—';
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '—';
  if (v === 0) return '0B';
  if (v >= 1024 * 1024) return (v / (1024 * 1024)).toFixed(1) + 'MiB';
  if (v >= 1024) return (v / 1024).toFixed(1) + 'KiB';
  return Math.round(v) + 'B';
}

/** kind → 既有 hd-* 图标键（类型图标；svg 恒 other，不内联渲染） */
function dlvKindIcon(kind) {
  if (kind === 'markdown') return 'hd-report';
  if (kind === 'image') return 'hd-image';
  if (kind === 'json' || kind === 'yaml') return 'hd-code';
  return 'hd-file';
}

/** stageSource → 中文来源说明（组卡悬浮提示，可复算证据） */
function dlvStageSourceLabel(src) {
  return { role: uiText('岗位角色匹配'), title: uiText('标题正则'), 'main-task': uiText('主任务交付（固定合入/TL）'), none: uiText('未分类') }[src] || src || '';
}

/** 生成时间：null → 「—」（fmtEvtTime(null) 会落到 epoch，契约 null=缺失不得显示为 1970） */
function dlvTime(iso) { return iso ? fmtEvtTime(iso) : '—'; }

/** 来源类型 → 中文短标签（紧凑列表来源迷你徽标：结果/附件/仓库） */
function dlvSourceLabel(t) {
  return { 'agent-result': uiText('结果'), 'task-attachment': uiText('附件'), 'repo-commit': uiText('仓库') }[t] || t || '—';
}

/** 来源状态五态 → 中文徽标（UI-8；文案逐条来自服务端 availabilityReason） */
function dlvAvailMeta(a) {
  return {
    missing: { label: uiText('缺失'), tone: 'red' },
    unverified: { label: uiText('未核实'), tone: 'amber' },
    forbidden: { label: uiText('无权限'), tone: 'red' },
    unavailable: { label: uiText('不可用'), tone: 'amber' },
  }[a] || { label: a || uiText('未知'), tone: 'gray' };
}

/** 覆盖警示横幅文案（UI-9 / VER-3，纯函数可 vm 单测）：overwrittenBy≠null →
    「该历史版本引用的文件已被 vN 覆盖，当前展示为最新字节（历史字节不可恢复）」；否则 null。
    诚实表达上游同 path 重传=覆盖语义——不假装能恢复历史字节。 */
function dlvOverwriteBanner(it) {
  if (!it || it.overwrittenBy == null) return null;
  return uiText("该历史版本引用的文件已被 v{0} 覆盖，当前展示为最新字节（历史字节不可恢复）", it.overwrittenBy);
}

/* ---------- REQ-2026-1728 纯函数（P2 规则，vm 可单测；加载期零依赖） ---------- */

/** 阶段字典序镜像（STAGE_PIPELINE：clarify→develop→test→review→merge；unclassified 恒最后，P2-F4） */
const DLV_STAGE_ORDER = ['clarify', 'develop', 'test', 'review', 'merge'];

/** fileRef 前缀结构性解析（镜像 BE parseOwner / SEC-3；P2-G7 判定不依赖文案） */
function dlvParseOwner(fileRef) {
  const t = /^shared\/tasks\/([^/]+)\//.exec(String(fileRef || ''));
  if (t) return { ownerSpace: 'task', ownerId: t[1] };
  const s = /^shared\/subtasks\/([^/]+)\//.exec(String(fileRef || ''));
  if (s) return { ownerSpace: 'subtask', ownerId: s[1] };
  return null;
}

/** 主任务状态徽标色调（P2-M1：completed green / running cyan / pending_review amber /
    blocked·failed red / paused·pending·assigned·cancelled·未知 gray） */
function dlvMainStatusTone(status) {
  return { completed: 'green', running: 'cyan', pending_review: 'amber', blocked: 'red', failed: 'red' }[status] || 'gray';
}

/** 子任务状态徽标色调（P2-C1：completed green / in_progress cyan / pending_review amber /
    blocked red / assigned·cancelled·未知 gray） */
function dlvSubStatusTone(status) {
  return { completed: 'green', in_progress: 'cyan', pending_review: 'amber', blocked: 'red' }[status] || 'gray';
}

/** 轮次分区键（legacy roundNo=null → 'legacy'） */
function dlvRoundKey(td) { return td && td.roundNo != null ? String(td.roundNo) : 'legacy'; }

/** 取某轮任务数据明细（current 恰 1 条；all 按 roundNo 匹配；legacy null） */
function dlvRoundTaskData(dto, roundNo) {
  const list = dto && Array.isArray(dto.taskData) ? dto.taskData : [];
  const no = roundNo == null ? null : roundNo;
  return list.find(td => (td.roundNo == null ? null : td.roundNo) === no) || null;
}

/** 视图分区集合 = taskData（current 恰 1 条；all 与 roundsCovered 同序新→旧，legacy 恒最后由 BE 保证） */
function dlvViewPartitions(dto) {
  return dto && Array.isArray(dto.taskData) ? dto.taskData.slice() : [];
}

/** P2-G7 归属不明判定（纯结构性，镜像 BE SEC-3）：agent-result 且
    ①前缀解析失败 ②task 空间 ownerId≠本轮 taskId ③subtask 空间 ownerId∉本轮 subTasks 集合。
    repo-commit/task-attachment 由 BE 构造性归属恒已知；td 缺失（防御）不判定。 */
function dlvIsUnattributed(it, td) {
  if (!it || it.sourceType !== 'agent-result' || !td) return false;
  const owner = dlvParseOwner(it.sourceRef);
  if (!owner) return true;
  if (owner.ownerSpace === 'task') return owner.ownerId !== td.taskId;
  return !(td.subTasks || []).some(s => s.subTaskId === owner.ownerId);
}

/** P2-M2 主任务直接提交文件：ownerSpace='task' 且 sourceRef 前缀=本轮 taskId（结构性校验）；
    availability 任意（ok→紧凑行，≠ok→状态行）；不含 subtask/repo（D3：repo 仅全部阶段主任务组） */
function dlvMainItems(items, td) {
  if (!td || !td.taskId) return [];
  const prefix = 'shared/tasks/' + td.taskId + '/';
  return (items || []).filter(it => it.ownerSpace === 'task' && String(it.sourceRef || '').indexOf(prefix) === 0);
}

/** P2-G4 子任务组条目：ownerSpace='subtask' 且归属该子任务（e.subTaskId===S.subTaskId，
    一期 deriveAttribution 构造保证等价前缀解析）；归属不明条目除外（P2-G7 隔离）；
    归属跟随产出者不跟随引用者（顶层 Result 引用子任务空间文件仍归该子任务组，1711 口径） */
function dlvSubItems(items, subId, td) {
  return (items || []).filter(it => it.ownerSpace === 'subtask' && it.subTaskId === subId && !dlvIsUnattributed(it, td));
}

/** P2-G7 待核实条目集合 */
function dlvUnattributedItems(items, td) {
  return (items || []).filter(it => dlvIsUnattributed(it, td));
}

/** P2-G2 子任务组排序：createdAt 升序（UTC ISO 字符串比较；null 最后；同刻 subTaskId 升序稳定兜底） */
function dlvSortSubTasks(subs) {
  return (subs || []).slice().sort((a, b) => {
    const ca = a.createdAt || '';
    const cb = b.createdAt || '';
    if (ca !== cb) {
      if (!ca) return 1;
      if (!cb) return -1;
      return ca < cb ? -1 : 1;
    }
    return a.subTaskId < b.subTaskId ? -1 : a.subTaskId > b.subTaskId ? 1 : 0;
  });
}

/** P2-N1 组文件数：ok 且非 superseded 条目数（attachment/repo versionState=null 计当前版本；
    历史版本/状态异常不计入） */
function dlvGroupCount(items) {
  return (items || []).filter(it => it.availability === 'ok' && it.versionState !== 'superseded').length;
}

/** P2-C3 组内排序：ok 当前版本按 lastModified 降序（null 最后）→ sourceRef 升序 */
function dlvSortGroupRows(rows) {
  return (rows || []).slice().sort((a, b) => {
    const ta = a.lastModified || '';
    const tb = b.lastModified || '';
    if (ta !== tb) {
      if (!ta) return 1;
      if (!tb) return -1;
      return tb < ta ? -1 : 1;
    }
    return a.sourceRef < b.sourceRef ? -1 : a.sourceRef > b.sourceRef ? 1 : 0;
  });
}

/** P2-F5 阶段范围 × 单轮条目（交集的前端归属维度；轮次范围已由请求/分区限定）：
    main→M2 集合；all→本轮全部条目（主任务组∪子任务组∪repo∪待核实）；具体阶段→仅该阶段子任务组条目 */
function dlvRoundViewItems(items, td, stageSel) {
  if (!td) return [];
  if (stageSel === 'main') return dlvMainItems(items, td);
  if (stageSel === 'all') return (items || []).slice();
  const out = [];
  for (const s of (td.subTasks || [])) {
    if (s.stage === stageSel) out.push(...dlvSubItems(items, s.subTaskId, td));
  }
  return out;
}

/** 视图分区内条目（按条目 roundNo 归入对应轮分区；legacy null） */
function dlvItemsOfRound(dto, td) {
  const items = dto && Array.isArray(dto.items) ? dto.items : [];
  const no = td.roundNo == null ? null : td.roundNo;
  return items.filter(it => (it.roundNo == null ? null : it.roundNo) === no);
}

/** P2-N1 胶囊徽标/视图文件数 = 各分区组文件数之和（纯内存计算，与折叠态无关，P2-N2） */
function dlvViewCount(dto, stageSel) {
  let n = 0;
  for (const td of dlvViewPartitions(dto)) {
    n += dlvGroupCount(dlvRoundViewItems(dlvItemsOfRound(dto, td), td, stageSel));
  }
  return n;
}

/** P2-C6 全部打包面 = 当前筛选视图内全部 ok && downloadable 条目（含历史版本条目） */
function dlvZipViewItems(dto, stageSel) {
  const out = [];
  for (const td of dlvViewPartitions(dto)) {
    for (const it of dlvRoundViewItems(dlvItemsOfRound(dto, td), td, stageSel)) {
      if (it.availability === 'ok' && it.downloadable) out.push(it);
    }
  }
  return out;
}

/** P2-F4 阶段并集并入（只增不减）：taskData 全部 subTasks 的归一阶段（任务数据事实，
    含 role/title/none 全部归一结果；不从 items 文件名/Agent/类型推断） */
function dlvMergeStageUnion(union, taskData) {
  for (const td of (Array.isArray(taskData) ? taskData : [])) {
    for (const s of (td && Array.isArray(td.subTasks) ? td.subTasks : [])) {
      if (s && s.stage && !union.has(s.stage)) union.set(s.stage, HDLocale.label(s.stageLabel) || s.stage);
    }
  }
  return union;
}

/** P2-F4 阶段下拉选项：固定 main/all + 并集动态阶段（字典序；unclassified 恒最后，仅当存在时提供） */
function dlvStageOptions(union) {
  const opts = [
    { value: 'main', label: uiText('主任务交付') },
    { value: 'all', label: uiText('全部阶段') },
  ];
  const dyn = [];
  for (const [stage, label] of union.entries()) {
    if (stage === 'unclassified') continue;
    dyn.push({ value: stage, label: label || stage });
  }
  dyn.sort((a, b) => {
    const ia = DLV_STAGE_ORDER.indexOf(a.value);
    const ib = DLV_STAGE_ORDER.indexOf(b.value);
    return (ia < 0 ? DLV_STAGE_ORDER.length : ia) - (ib < 0 ? DLV_STAGE_ORDER.length : ib);
  });
  opts.push(...dyn);
  if (union.has('unclassified')) opts.push({ value: 'unclassified', label: union.get('unclassified') || uiText('未分类') });
  return opts;
}

/** P2-F2 轮次下拉选项：current（legacy 别名「当前轮 · 历史执行」）+ 各轮降序（含当前选中轮，
    solo 追加「 · 单兵」）+ all（无轮次行不提供）；来源 req.rounds 摘要零新增请求 */
function dlvRoundOptions(rounds) {
  const list = Array.isArray(rounds) ? rounds : [];
  const opts = [{ value: 'current', label: list.length ? uiText('当前轮') : uiText('当前轮 · 历史执行') }];
  const sorted = list.slice().sort((a, b) => (Number(b.roundNo) || 0) - (Number(a.roundNo) || 0));
  for (const r of sorted) {
    opts.push({ value: String(r.roundNo), label: uiText("第 {0} 轮{1}", r.roundNo, (r.channel === 'solo' ? uiText(' · 单兵') : '')) });
  }
  if (list.length) opts.push({ value: 'all', label: uiText('全部轮次') });
  return opts;
}

/** ZIP-1 物理去重镜像：同 (sourceType,sourceRef) 字节相同只打包一份，保留最高版本条目；
    repo 条目携带 repoId/commit/path 选择子（一期 zipItemsFromSelection 同款，泛化为显式列表） */
function dlvZipItemsFromList(list) {
  const physical = new Map();
  for (const it of (list || [])) {
    const key = it.sourceType + '|' + it.sourceRef;
    const prev = physical.get(key);
    if (!prev || (it.version || 0) > (prev.version || 0)) physical.set(key, it);
  }
  return Array.from(physical.values()).map(it => it.sourceType === 'repo-commit'
    ? { sourceType: 'repo-commit', repoId: it.repo.repoId, commit: it.repo.commitSha, path: it.repo.path }
    : { sourceType: it.sourceType, fileRef: it.sourceRef });
}

/* ---------- REQ-2026-1744 纯函数（展示层确定性推导，be-data 契约 §2.6；
   无 AI/无随机/无当前时间；输入仅 summary 原文与 DTO 元数据，不写回任何接口） ---------- */

/** 指标上限（be-data §2.6 护栏③：设计稿 3 列网格，上限 4 容纳 1723 类四指标轮；
    超出截断不展示，完整原文入口兜底） */
const DLV_FACT_MAX = 4;
/** 精简结论截断长度（be-data §2.5：summary 首句纯截取不虚构，超长截断加「…」） */
const DLV_LEAD_MAX = 120;
/** M3 中文数字小映射（一…十；确定性，无 NLP） */
const DLV_CN_NUM = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };

/** be-data §2.6 指标/风险确定性抽取（M1/M2/M3/R1 + 可靠性护栏）：
    M1 前后实测对「主体 前值→后值 单位 [降幅%]」；M2 全通过分数「主体 N/N」（仅 N==N；
    ≥3 元素斜杠数字枚举先行掩码，防 AC 编号枚举误报）；M3 中文数字+量词+名词短语；
    R1 风险句=按 。；\n 切句取含「未达标/未通过」的首句原文引用。
    护栏：命中区间掩码防跨规则重复抽取；主体+值+单位完整才成指标；(value,unit) 首见去重；
    上限 DLV_FACT_MAX。零命中 → facts=[]（FE 整块隐藏判定数据源，AC7）。 */
function dlvExtractMetrics(summary) {
  const text = String(summary || '');
  const out = { facts: [], risks: [] };
  if (!text) return out;
  // R1：风险句原文引用（先于掩码，保证引用逐字）
  for (const sent of text.split(/[。；\n]/)) {
    if (/未达标|未通过/.test(sent)) { out.risks.push(sent.trim()); break; }
  }
  // 枚举掩码：≥3 元素斜杠数字串（如验收 AC 编号枚举）不是分数
  const masked = text.replace(/\d+(?:\s*\/\s*\d+){2,}/g, m => '□'.repeat(m.length));
  const consumed = [];
  const mark = (s, e) => consumed.push([s, e]);
  const isConsumed = (s, e) => consumed.some(([cs, ce]) => s < ce && e > cs);
  let m;
  // M1：治理前→治理后实测对（主体=紧邻字母/数字/下划线词，可含 P50/P95 后缀）
  const m1 = /([A-Za-z][A-Za-z0-9_-]*(?:\s+P\d{2})?)\s*(\d+(?:\.\d+)?)\s*→\s*(\d+(?:\.\d+)?)\s*(ms|s|B|KB|MB|MiB|%)((?:\s*-?\d+(?:\.\d+)?%)?)/g;
  while ((m = m1.exec(masked))) {
    if (isConsumed(m.index, m.index + m[0].length)) continue;
    mark(m.index, m.index + m[0].length);
    const delta = (m[5] || '').trim();
    out.facts.push({ kind: 'before-after', label: m[1].trim(), value: m[3], unit: m[4],
      note: uiText("原 {0} {1}{2}", m[2], m[4], (delta ? '，' + delta : '')) });
  }
  // M2：全通过分数（仅 N==N 直接成指标；N≠M 不单独成指标，避免部分通过/枚举误报为全通过）
  const m2 = /([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9]{0,11})\s*(\d+)\s*\/\s*(\d+)/g;
  while ((m = m2.exec(masked))) {
    if (m[2] !== m[3]) continue;
    if (isConsumed(m.index, m.index + m[0].length)) continue;
    mark(m.index, m.index + m[0].length);
    out.facts.push({ kind: 'fraction', label: m[1].trim(), value: m[2] + '/' + m[3], unit: '', note: uiText('通过（原文口径）') });
  }
  // M3：中文数字+量词（份/项/条）+名词短语（主体取量词后名词；尾部空白/数字修剪）
  const m3 = /([一二两三四五六七八九十])\s*(份|项|条)\s*([\u4e00-\u9fffA-Za-z][\u4e00-\u9fffA-Za-z0-9 ]{0,11})/g;
  while ((m = m3.exec(masked))) {
    if (isConsumed(m.index, m.index + m[0].length)) continue;
    const label = m[3].trim().replace(/[\s\d]+$/, '');
    if (!label) continue;
    mark(m.index, m.index + m[0].length);
    out.facts.push({ kind: 'count', label, value: String(DLV_CN_NUM[m[1]]), unit: m[2], note: uiText('已交付（原文口径）') });
  }
  // 护栏：(value,unit) 首见去重（文本序）+ 上限截断
  const seen = new Set();
  const facts = [];
  for (const f of out.facts) {
    const k = f.value + '|' + f.unit;
    if (seen.has(k)) continue;
    seen.add(k);
    facts.push(f);
    if (facts.length >= DLV_FACT_MAX) break;
  }
  out.facts = facts;
  return out;
}

/** be-data §2.5 精简结论：summary 首句（至首个「。」含句号）纯截取不虚构；
    超 DLV_LEAD_MAX 截断加「…」；空串 → ''（FE 整行隐藏）。完整原文在折叠区。 */
function dlvLeadSentence(summary) {
  const text = String(summary || '').trim();
  if (!text) return '';
  const i = text.indexOf('。');
  let s = i >= 0 ? text.slice(0, i + 1) : text;
  if (s.length > DLV_LEAD_MAX) s = s.slice(0, DLV_LEAD_MAX) + '…';
  return s;
}

/** AC6 tile 色映射：一律用 DTO kind 元数据（禁文件名正则，arch §2.5/§2.8）：
    json/yaml→code 紫；image→image 绿；markdown/text/other→doc 蓝 */
function dlvTileClass(kind) {
  if (kind === 'json' || kind === 'yaml') return 'code';
  if (kind === 'image') return 'image';
  return 'doc';
}

/** AC3 本轮标题优先：req.rounds 对应轮 title（若摘要 DTO 携带）→ 缺省回落 mt.title
    （主任务标题=派发时需求标题）→ mt.taskId 兜底。零新增请求（K8 纪律）；
    轮次固化标题另有既有 GET /rounds/:roundNo 按需端点，首屏不新增同步请求。 */
function dlvHeroTitle(req, td, mt) {
  const rounds = req && Array.isArray(req.rounds) ? req.rounds : [];
  const no = td ? td.roundNo : null;
  const r = no == null ? null : rounds.find(x => Number(x.roundNo) === Number(no));
  const t = r && typeof r.title === 'string' && r.title.trim() ? r.title.trim() : '';
  return t || (mt && (mt.title || mt.taskId)) || '';
}

/** 单轮分区渲染分组（TL 裁定④：仓库独立组，子任务组后、待核实组前）：
    main=M2 集合（P2-M2 不变）；subs=全部子任务 createdAt 升序（含 0 文件，P2-G2）；
    repo=ownerSpace='repo' 独立集合；unattributed=P2-G7 待核实（恒最后）。
    纯结构性划分，计数/打包面仍由 dlvViewCount/dlvZipViewItems 全视图口径保证（P2-N1/C6）。 */
function dlvPartitionGroups(items, td) {
  const subs = dlvSortSubTasks((td && td.subTasks) || []).map(sub => ({ sub, items: dlvSubItems(items, sub.subTaskId, td) }));
  return {
    main: dlvMainItems(items, td),
    subs,
    repo: (items || []).filter(it => it.ownerSpace === 'repo'),
    unattributed: dlvUnattributedItems(items, td),
  };
}

/* ---------- 面板主函数（A1 锚点 typeof 守卫调用；外部快照需求返回 null） ---------- */

/** 「交付成果」可折叠面板：左列 reqRoundStatsPanel 之后、「Agent 执行记录」panel 之前
    （REQ-2026-1725 UI-1 挂点零改动）。胶囊头交互与展开态记忆一期逐字保留。
    ctx = renderReqDetail 本 epoch 渲染上下文（epoch/detailPath）；缺省回落当前全局（防御）。
    REQ-2026-1731：可选第三参 capHost = 顶部胶囊行尾部宿主（reqCapsuleBlock 经 renderReqDetail 传入，
    display:contents）——非空时胶囊头挂入宿主并入胶囊行末位（「复盘查看」之后同排），本函数返回的
    #req-deliverables 宿主仅含展开体 bodyHost（挂点不变）；缺省 null 时回落独立 flex 行（改前形态，防御）。
    胶囊交互/按需加载/切轮联动/搜索焦点保持等 1725 行为与挂载位置无关，逐字保留。 */
function reqDeliverablesPanel(req, ctx, capHost) {
  // 仅本地需求渲染：外部快照需求无 AC 任务，面板返回 null（详情页零变化）
  if (!req || !req.localId) return null;
  const epoch = ctx ? ctx.epoch : reqDetailEpoch;
  const detailPath = ctx ? ctx.detailPath : currentPath();
  // 写入前复核：epoch 未过期 + 路径仍为本详情页 + 宿主仍连接（过期响应静默丢弃）
  const fresh = () => reqDetailFresh(epoch, detailPath) && host.isConnected;

  /* 实例级状态（闭包）：dto/错误/单飞旗标/双下拉筛选/勾选/重试/折叠；
     终态整页重绘（epoch 递增）新建实例 → 筛选恢复默认（P2-F7，一期 mode/search 同款范式） */
  let dto = null;                 // 聚合响应包络（含 additive taskData）
  let error = null;               // { message, status }（HTTP 错误态 + 重试）
  let loading = false;            // 聚合单飞旗标（防重复请求）
  let zipBusy = false;            // 打包请求进行中（批量/全部按钮禁用防重复）
  let roundSel = 'current';       // 轮次下拉（P2-F3：'current' 跟随轮次区 / 'N' 显式轮号 / 'all' 全部轮次）
  let stageSel = 'main';          // 任务阶段下拉（P2-F4/F7：'main' 主任务交付 / 'all' 全部阶段 / 阶段 key）
  const selected = new Set();     // 勾选批量下载 itemKey 集合（仅 availability=ok 且 downloadable 可勾选）
  const retryBusy = new Set();    // 单项重试在途 itemKey 集合（UI-8 在途禁用按钮）
  let selectMode = false;         // REQ-2026-1744（AC6）：选择模式（默认关；勾选框仅进入后出现；退出即清空勾选，TL 裁定⑤）
  const collapsed = new Set();    // 轮分区折叠态（键 = roundKey:partition；默认展开；实例级记忆）
  const expandedGroups = new Set(); // REQ-2026-1744（AC4，取代 1728 P2-C2）：组默认收起——仅用户显式展开的组键登记于此（实例级记忆，筛选切换保留，整页重绘重置）
  const historyOpen = new Set();  // 组内「历史版本」折叠组展开态（键 = roundKey:组键；默认收起，P2-C5）
  let tlOpen = false;             // hero「查看 TL 总结原文」折叠态（AC4 默认收起；实例级记忆）
  let noteOpen = false;           // 「来源说明」折叠态（AC4 默认收起；UI-12 文案逐字保留）
  const viewGroupKeys = [];       // 当前视图全部组键（全部展开/收起作用域，每次 draw 重建；不含轮分区）
  const expandBtns = [];          // 全部展开/收起按钮登记（{ btn, rk }，按轮分区作用域；每次 draw 重建）
  let actionsPlaced = false;      // 选择/打包/全部打包按钮仅首个文件节头放置一次（打包面=全视图单一口径，P2-C6 不变）

  /* ---------- REQ-2026-1757（四期 additive）：阅读态状态机 + 实例级正文缓存 ----------
     typeof 守卫（A1 范式）：dlv-reading.js 缺失/加载失败 → readCache=null、viewMode 恒 'list'，
     两处阅读入口不注入，面板行为与 1744 逐字一致（防御回落，外部快照需求零变化）。
     实例级闭包变量（与 dto/error 同级）：终态整页重绘 epoch 递增新建实例 → 阅读态/缓存自然消失
     → 恢复默认列表态（P2-F7 纪律，AC9 后半句）；不写 localStorage。 */
  let viewMode = 'list';          // 'list'（1744 形态）| 'read'（四期阅读态），互斥
  let readState = null;           // dlvReading.createReadState 形状（实例级唯一事实源）
  const readCache = (typeof dlvReading !== 'undefined' && dlvReading && typeof dlvReading.createCache === 'function')
    ? dlvReading.createCache({
      fetchBytes: (it, disposition) => fetchItemBytes(it, disposition),
      fresh: () => fresh(),
      max: DLV_READ_CACHE_MAX,
      textMax: DLV_TEXT_PREVIEW_MAX,
      imageMax: DLV_IMAGE_PREVIEW_MAX,
      renderMarkdown: text => (typeof dlvMarkdownV2 === 'function' ? dlvMarkdownV2(text) : null),
      createObjectURL: blob => URL.createObjectURL(blob),
      revokeObjectURL: url => URL.revokeObjectURL(url),
    })
    : null;

  /** 当前 pane 引用保护集（LRU 逐出不逐出正在展示的条目） */
  function readProtectedKeys() {
    if (!readState) return new Set();
    return new Set([readState.panes.A.itemKey, readState.panes.B.itemKey].filter(Boolean));
  }

  /** 阅读区依赖注入（每次 draw 组装；视图工厂仅消费这些助手，不直接引用全局 DOM） */
  function readDeps() {
    return {
      dto, roundSel, stageSel, readState, cache: readCache, bodyHost,
      h, icon, badge, select, toast, copyText, spinner,
      markdown: typeof dlvMarkdownV2 === 'function' ? dlvMarkdownV2 : null,
      tocMax: typeof DLV_MD_TOC_MAX !== 'undefined' ? DLV_MD_TOC_MAX : 200,
      textMax: DLV_TEXT_PREVIEW_MAX, imageMax: DLV_IMAGE_PREVIEW_MAX, downloadMax: DLV_DOWNLOAD_MAX,
      fmtBytes: fmtDlvBytes, fmtTime: dlvTime, sourceLabel: dlvSourceLabel, kindIcon: dlvKindIcon,
      availMeta: dlvAvailMeta, overwriteBanner: dlvOverwriteBanner, tileClass: dlvTileClass,
      partitions: dlvViewPartitions, itemsOfRound: dlvItemsOfRound, roundViewItems: dlvRoundViewItems,
      roundTaskData: dlvRoundTaskData, partitionGroups: dlvPartitionGroups, sortGroupRows: dlvSortGroupRows,
      groupCount: dlvGroupCount, roundKey: dlvRoundKey,
      fetchItemBytes, downloadOne, retryItem, retryBusy,
      fresh, activeKey, draw,
      itemByKey: key => ((dto && Array.isArray(dto.items) ? dto.items : []).find(it => it.itemKey === key) || null),
      rowTitle,
      isAllMode: !!(dto && dto.roundsMode === 'all'),
      enterReading, exitReading,
      openItem: (paneKey, it) => dlvReading.openItem(readDeps(), paneKey, it),
      loadPane: (paneKey, it) => dlvReading.loadPane(readDeps(), paneKey, it),
      protectedKeys: readProtectedKeys,
      setFocus: readSetFocus,
      setNarrowTab: readSetNarrowTab,
      anchorTo: readAnchorTo,
    };
  }

  /** 进入阅读态：it 非空→该文件入 activePane；it=null→默认本轮最终报告（已有阅读状态则恢复，AC9）。 */
  function enterReading(it) {
    if (typeof dlvReading === 'undefined' || !readCache) return;
    if (!dto || dto.state !== 'ok' || loading || error) return;
    if (!readState) {
      readState = dlvReading.createReadState(activeKey());
      const ws = document.getElementById('workspace');
      readState.listScrollTop = ws ? ws.scrollTop : 0;
    }
    viewMode = 'read';
    if (it) {
      dlvReading.openItem(readDeps(), readState.activePane || 'A', it);
      return;
    }
    if (!readState.panes.A.itemKey && !readState.panes.B.itemKey && !readState.compare) {
      const pick = dlvReading.pickFinalReport(dto, roundSel);
      readState.finalPick = pick;
      if (pick.item) { dlvReading.openItem(readDeps(), 'A', pick.item); return; }
    }
    draw();
  }

  /** 返回列表态：保留 readState（再进入恢复）；恢复列表滚动位置 + 高亮最后阅读文件行（AC9）。 */
  function exitReading() {
    if (typeof dlvReading === 'undefined') { viewMode = 'list'; draw(); return; }
    viewMode = 'list';
    if (readState) readState.focus = false;
    dlvReading.cleanupFocus();
    draw();
    const ws = document.getElementById('workspace');
    if (ws && readState) ws.scrollTop = readState.listScrollTop || 0;
    if (readState) dlvReading.markLastRead(bodyHost, readState.lastItemKey);
  }

  /** 专注模式开关（设计 §8；AC4 快照→关闭 100% 恢复布局与滚动位置）。 */
  function readSetFocus(on) {
    if (!readState) return;
    const ws = document.getElementById('workspace');
    if (on) {
      readState.focusSnapshot = { ws: ws ? ws.scrollTop : 0 };
      readState.focus = true;
      document.body.setAttribute('data-dlv-focus', '1');
      draw();
      if (ws && readState.focusSnapshot) ws.scrollTop = readState.focusSnapshot.ws;
    } else {
      const snap = readState.focusSnapshot;
      readState.focus = false;
      document.body.removeAttribute('data-dlv-focus');
      draw();
      if (ws && snap) ws.scrollTop = snap.ws;
    }
  }

  /** 窄屏 A/B 切换（设计 §9.3；先存当前可见 pane 实时 scrollTop→切换→afterDraw 从 state 恢复）。 */
  function readSetNarrowTab(tab) {
    if (!readState || readState.narrowTab === tab) return;
    const cur = dlvReading.walk(bodyHost, el => el.getAttribute && el.getAttribute('data-dlv-pane-content') === readState.narrowTab)[0];
    if (cur) readState.panes[readState.narrowTab].scrollTop = cur.scrollTop;
    readState.narrowTab = tab;
    draw();
  }

  /** 标题定位（pane 容器内锚点滚动，F16 范式；afterDraw 执行增量滚动）。 */
  function readAnchorTo(paneKey, anchorId) {
    if (!readState) return;
    readState.panes[paneKey].pendingAnchor = anchorId;
    draw();
  }

  // REQ-2026-1731：12px 顶距两种挂载模式均保留——胶囊头并入胶囊行后，该间距自「胶囊头上方」
  // 平移为「展开体上方」；收起态空宿主零高度仅余 12px 节奏（原间距口径，不新增额外空白），
  // 展开态与内层 panel 的 .mt（20px）外边距合并取大者，避免双份顶距
  const host = h('div', { id: 'req-deliverables', style: 'margin-top:12px' });
  const bodyHost = h('div');      // 展开宿主：收起时为空不占位
  const badgeHost = h('span', { style: 'display:inline-flex;line-height:0' });
  const isOpen = () => reqDlvOpenKeys.has(req.id);

  /** 当前选中轮号：有轮次行 → reqRoundSelected 选中态（reqRoundsSection 维护，默认最新轮）；
      无轮次行（legacy 存量）→ null（不传 roundNo，后端回落最近 team 任务）——一期逐字沿用 */
  function currentRoundNo() {
    const summary = Array.isArray(req.rounds) ? req.rounds : [];
    if (!summary.length) return null;
    const sel = reqRoundSelected.get(req.id);
    if (sel != null && summary.some(r => Number(r.roundNo) === Number(sel))) return Number(sel);
    return summary.reduce((m, r) => Math.max(m, Number(r.roundNo) || 0), 0);
  }
  /** 缓存键（P2-F3）：current 轮次段=选中轮号（legacy ''）；显式轮号/全部轮次值本身含轮次语义恒 '' */
  const cacheKey = sel => req.id + ':' + sel + ':' + (sel === 'current' ? (currentRoundNo() == null ? '' : currentRoundNo()) : '');
  const activeKey = () => cacheKey(roundSel);
  /** 请求参数映射（P2-F3） */
  function requestParams(sel) {
    if (sel === 'all') return { rounds: 'all' };
    if (sel === 'current') { const no = currentRoundNo(); return { roundNo: no == null ? undefined : no }; }
    return { roundNo: Number(sel) };
  }
  /** 阶段并集（需求级模块记忆，只增不减） */
  function stageUnion() {
    let u = reqDlvStageUnion.get(req.id);
    if (!u) { u = new Map(); reqDlvStageUnion.set(req.id, u); }
    return u;
  }

  /** 数量徽标（P2-N1）：首次加载前占位「…」；加载成功 = 当前视图组文件数之和（与折叠无关） */
  function updateBadge() {
    const hit = reqDlvCache.get(activeKey());
    if (hit && hit.epoch === epoch && hit.dto) {
      badgeHost.replaceChildren(badge(uiText("{0} 份", dlvViewCount(hit.dto, stageSel)), 'blue'));
      badgeHost.title = uiText('当前筛选视图交付成果数量（展开面板查看明细）');
    } else {
      badgeHost.replaceChildren(h('span', { class: 'dim', style: 'font-size:11px' }, '…'));
      badgeHost.title = uiText('展开后加载产物数量');
    }
  }

  /** 上下文行：当前轮号 / 全部轮次 · 覆盖 N 轮 / 历史执行（无轮次记录）/ 第 N 轮 · 单兵 */
  function contextText() {
    if (dto) {
      const fin = dto.finalResult ? uiText(" · 最终结果 v{0}", dto.finalResult.version) : '';
      if (dto.roundsMode === 'all') {
        const n = Array.isArray(dto.roundsCovered) ? dto.roundsCovered.length : 0;
        return uiText("全部轮次 · 覆盖 {0} 轮{1}{2}", n, (dto.legacy ? uiText('（含历史执行）') : ''), fin);
      }
      if (dto.legacy) return uiText("历史执行（无轮次记录）{0}", fin);
      if (dto.channel === 'solo') return uiText("第 {0} 轮 · 单兵", dto.roundNo);
      return uiText("第 {0} 轮{1}", dto.roundNo, fin);
    }
    if (roundSel === 'all') return uiText('全部轮次');
    if (roundSel !== 'current') {
      const r = (req.rounds || []).find(x => String(x.roundNo) === roundSel);
      return uiText("第 {0} 轮{1}", roundSel, (r && r.channel === 'solo' ? uiText(' · 单兵') : ''));
    }
    const no = currentRoundNo();
    if (no == null) return uiText('历史执行（无轮次记录）');
    const r = (req.rounds || []).find(x => Number(x.roundNo) === no);
    return uiText("第 {0} 轮{1}", no, (r && r.channel === 'solo' ? uiText(' · 单兵') : ''));
  }

  /* ---------- 聚合按需拉取（单飞 + 过期丢弃；缓存命中且 epoch 一致直接渲染） ---------- */
  function ensureLoaded(force) {
    if (!isOpen()) return;
    const m = roundSel;
    const no = m === 'current' ? currentRoundNo() : null;
    const key = cacheKey(m);
    const hit = reqDlvCache.get(key);
    if (!force && hit && hit.epoch === epoch) {
      dto = hit.dto; error = null; selected.clear();
      dlvMergeStageUnion(stageUnion(), dto.taskData);
      draw();
      return;
    }
    if (loading) return; // 单飞：在途请求不重复发起；切轮/切模式在途时由 finally 链式补拉
    loading = true; error = null;
    draw();
    API.getRequirementDeliverablesAggregate(req.id, requestParams(m)).then(r => {
      // await 后复核：epoch/路径/宿主/轮次选择/选中轮未变才写缓存（快速切轮不串轮）
      if (!fresh() || roundSel !== m || (m === 'current' && currentRoundNo() !== no)) return;
      reqDlvCache.set(key, { epoch, dto: r });
      dto = r; error = null;
      selected.clear();
      // P2-F4 阶段并集只增不减；P2-F6：stageSel 原样保留——一期「筛选收敛回落」逻辑显式移除，
      // 新轮次下无匹配 → 明确空态（P2-N3），绝不回退全部阶段/全部文件
      dlvMergeStageUnion(stageUnion(), r.taskData);
    }).catch(e => {
      if (e && e.aborted) return; // 主动取消静默丢弃（不写错误态）
      if (!fresh() || roundSel !== m || (m === 'current' && currentRoundNo() !== no)) return;
      error = { message: e.message, status: e.status || 0 };
    }).finally(() => {
      loading = false;
      if (!fresh()) return;
      draw();
      // 在途期间切轮/切模式：旧响应已丢弃，链式补拉（缓存命中直接渲染，否则单飞发起）
      if (isOpen() && (roundSel !== m || (roundSel === 'current' && currentRoundNo() !== no))) ensureLoaded();
    });
  }

  /* ---------- A2 切轮回调（P2-F3：current 一期行为逐字保留；显式轮号/全部轮次仅重绘选项不发请求） ---------- */
  function onRoundChange() {
    if (!host.isConnected) return;
    if (roundSel !== 'current') {
      // 「当前轮」别名指向变化：仅重绘轮次选项列表，不改选择、不发请求（显式轮号不跟随轮次区）
      if (isOpen()) draw();
      return;
    }
    selected.clear();
    if (isOpen()) {
      error = null;
      ensureLoaded();
    } else {
      for (const k of Array.from(reqDlvCache.keys())) {
        if (k.indexOf(req.id + ':') === 0) reqDlvCache.delete(k);
      }
      dto = null; error = null;
      updateBadge();
    }
  }
  reqDlvActive.set(req.id, { host, onRoundChange });

  /* ---------- 下载 / 预览 / 打包 / 重试（全部走 BFF Bearer 通道，无公开永久链接；一期通道零改动） ---------- */

  /** Blob → 临时 <a download> 触发保存（design-assets 先例；用毕 revoke） */
  function dlvSaveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  /** 内容/打包 404（白名单未命中/文件失效）→ 中文 detail toast + 刷新列表（契约 §10 恢复路径） */
  function dlvContentError(e, prefix) {
    toast(prefix + e.message, 'red');
    if (e.status === 404 && isOpen()) ensureLoaded(true);
  }

  /** 条目自身轮次参数（全部轮次模式条目携带各自 roundNo；legacy null → 缺省回落） */
  function itemRoundParam(it) {
    const no = it && it.roundNo != null ? it.roundNo : (dto && dto.roundNo != null ? dto.roundNo : currentRoundNo());
    return no == null ? undefined : no;
  }

  /** 条目字节读取通道：repo 条目 → /repo-content；任务空间条目 → 既有 /content（CMP-2 零改动） */
  function fetchItemBytes(it, disposition) {
    if (it.sourceType === 'repo-commit') {
      return API.fetchDeliverableRepoContent(req.id, {
        repoId: it.repo.repoId, commit: it.repo.commitSha, path: it.repo.path,
        roundNo: itemRoundParam(it), disposition,
      });
    }
    return API.fetchDeliverableContent(req.id, it.sourceRef, { roundNo: itemRoundParam(it), disposition });
  }

  /** 单文件下载（disposition=attachment，任意类型 ≤20MiB；文件名取 DTO name） */
  async function downloadOne(it) {
    try {
      const blob = await fetchItemBytes(it, 'attachment');
      dlvSaveBlob(blob, it.name || 'deliverable');
    } catch (e) { dlvContentError(e, uiText('下载失败：')); }
  }

  /** 大文件提示模态（UI-10 / SIZE-1..3）：不内联渲染，给下载入口（≤20MiB 时） */
  function largeFileModal(it, reason) {
    const mm = modal({
      title: [icon('hd-file', 16), uiText("大文件 · {0}", it.name)], width: 480,
      body: [h('div', { style: 'font-size:13px;line-height:1.8;color:var(--ink2)' },
        h('div', { style: 'color:var(--amber);margin-bottom:6px' }, reason || uiText('大文件，请下载')),
        h('div', null, uiText("大小：{0}{1}", fmtDlvBytes(it.size), (it.size == null ? uiText('（列表期未知，读取期实测）') : ''))))],
      footer: [
        it.downloadable ? h('button', { class: 'btn primary', type: 'button', onclick: () => { mm.close(); downloadOne(it); } }, icon('hd-download', 16), uiText('下载')) : null,
        h('button', { class: 'btn', type: 'button', onclick: () => mm.close() }, uiText('关闭')),
      ],
    });
  }

  /** REQ-2026-1744：预览弹层换肤钩子（契约取代③：1725 1100px→原型 780px dialog 外观）——
      仅登记 [data-dlv-*] 作用域属性供 dlv-phase3.css 消费；modal() 结构与渲染器零改动 */
  function dlvSkinModal(mm) {
    mm.overlay.setAttribute('data-dlv-overlay', '1');
    const modalEl = mm.overlay.querySelector('.modal');
    if (modalEl) modalEl.setAttribute('data-dlv-modal', '1');
    return modalEl;
  }

  /** Markdown 阅读模态（UI-10 / MD-7）：三期按原型 min(780px,94vw)（契约取代③），「宽屏」切换 96vw（原地调样式不重拉）；
      左侧 h1-h3 目录 sticky，点击在正文容器内滚动跳转（不发生外部导航）；表格/代码块渲染；
      代码块「展开全部」委托绑定；覆盖警示横幅置顶（UI-9）。渲染器 dlvMarkdownV2 零改动。 */
  function openMarkdownModal(it, text) {
    const rendered = dlvMarkdownV2(text);
    const contentHost = h('div', {
      class: 'req-desc',
      style: 'white-space:normal;flex:1;min-width:0;overflow:auto;max-height:68vh;padding-right:6px',
      html: rendered.html,
    });
    // 代码块限高切换（渲染器纯函数输出钩子，交互在此委托绑定）
    contentHost.addEventListener('click', e => {
      const btn = e.target.closest ? e.target.closest('.dlv-md-code-toggle') : null;
      if (!btn) return;
      const block = btn.closest('.dlv-md-code');
      const pre = block && block.querySelector('pre');
      if (!pre) return;
      const expanded = pre.style.maxHeight === 'none';
      pre.style.maxHeight = expanded ? '360px' : 'none';
      btn.textContent = expanded ? uiText('展开全部') : uiText('收起');
    });
    // 目录侧栏（h1-h3；点击容器内锚点跳转——scrollTop 增量计算，不触发外部导航/页面滚动）
    const tocNodes = [];
    if (rendered.toc.length) {
      for (const t of rendered.toc) {
        tocNodes.push(h('button', {
          type: 'button', class: 'btn sm ghost dlv-toc-item', 'data-target-id': t.id,
          style: 'display:block;width:100%;text-align:left;height:auto;min-height:26px;padding:3px 8px;font-size:12px;line-height:1.5;white-space:normal;word-break:break-all;padding-left:' + (8 + (t.level - 1) * 12) + 'px',
          title: t.text,
          onclick: () => {
            const target = contentHost.querySelector('#' + (window.CSS && CSS.escape ? CSS.escape(t.id) : t.id));
            if (!target) return;
            const hr = contentHost.getBoundingClientRect();
            const tr = target.getBoundingClientRect();
            contentHost.scrollTop += tr.top - hr.top - 4;
          },
        }, t.text));
      }
      if (rendered.tocTruncated) {
        tocNodes.push(h('div', { class: 'hint', style: 'padding:4px 8px' }, uiText("目录过长，仅显示前 {0} 项", DLV_MD_TOC_MAX)));
      }
    }
    const tocNav = rendered.toc.length
      ? h('nav', { 'aria-label': uiText('文档目录'), style: 'flex:none;width:210px;max-height:68vh;overflow:auto;position:sticky;top:0;border-right:1px dashed var(--border);padding-right:8px' },
        h('div', { style: 'font-weight:600;font-size:12px;color:var(--ink2);padding:2px 8px 6px' }, uiText('目录')), ...tocNodes)
      : null;
    const bannerText = dlvOverwriteBanner(it);
    const banner = bannerText
      ? h('div', { style: 'display:flex;align-items:flex-start;gap:6px;color:var(--amber);font-size:12.5px;line-height:1.7;border:1px solid var(--amber);border-radius:8px;padding:6px 10px;margin-bottom:10px;background:var(--bg1)' },
        h('span', { style: 'display:inline-flex;line-height:0;flex:none;margin-top:2px' }, icon('hd-warning', 14)), bannerText)
      : null;
    let wide = false;
    const wideBtn = h('button', { class: 'btn', type: 'button', title: uiText('切换宽屏阅读（96vw）/标准宽度（780px）') }, icon('hd-eye', 16), uiText('宽屏'));
    const mm = modal({
      title: [icon('hd-report', 16), uiText("阅读 · {0}", it.name)], width: 780,
      body: [banner, h('div', { style: 'display:flex;gap:14px;align-items:flex-start;min-height:0' }, tocNav, contentHost)].filter(Boolean),
      footer: [
        wideBtn,
        it.downloadable ? h('button', { class: 'btn', type: 'button', onclick: () => downloadOne(it) }, icon('hd-download', 16), uiText('下载')) : null,
        h('button', { class: 'btn', type: 'button', onclick: () => mm.close() }, uiText('关闭')),
      ],
    });
    const modalEl = dlvSkinModal(mm);
    wideBtn.addEventListener('click', () => {
      wide = !wide;
      if (modalEl) modalEl.style.width = wide ? '96vw' : 'min(780px,94vw)';
      wideBtn.replaceChildren(icon('hd-eye', 16), wide ? uiText('标准宽度') : uiText('宽屏'));
    });
  }

  /** 在线预览：图片 → objectURL + 既有放大灯箱；markdown → dlvMarkdownV2 宽屏模态；
      txt/log → pre-wrap 纯文本；json → 美化 pre（解析失败原样）；yaml → pre 纯文本。
      svg/other 无预览入口（previewable=false，后端 inline 亦 422 拒绝）。
      大文件（SIZE）不内联渲染 → 下载提示模态；repo 条目 size=null 读取期服务端强制上限。一期逐字保留。 */
  async function openPreview(it) {
    if (it.availability !== 'ok') return;
    let blob;
    try {
      blob = await fetchItemBytes(it, 'inline');
    } catch (e) {
      // 读取期实测超限（repo size=null 场景）→ 大文件提示 + 下载入口；其余错误原样 toast
      if (e.status === 422 && /上限|请下载/.test(e.message || '') && it.downloadable) { largeFileModal(it, e.message); return; }
      dlvContentError(e, uiText('预览失败：'));
      return;
    }
    if (it.kind === 'image') {
      if (blob.size > DLV_IMAGE_PREVIEW_MAX) { largeFileModal(it, uiText('图片超过 8MiB 上限，请下载')); return; }
      const url = URL.createObjectURL(blob);
      // 复用既有放大灯箱（views-comparison.js）；本 objectURL 为灯箱独有，
      // 关闭/视图切换移除时统一撤销（MutationObserver 兜底，design-assets 同款纪律）
      const m = openComparisonLightbox({ image: url, caption: it.name }, uiText('交付成果图片'));
      const ob = new MutationObserver(() => {
        if (!m.overlay.isConnected) { try { URL.revokeObjectURL(url); } catch (_) { /* 撤销失败忽略 */ } ob.disconnect(); }
      });
      ob.observe(document.getElementById('modal-root'), { childList: true });
      return;
    }
    if (blob.size > DLV_TEXT_PREVIEW_MAX) { largeFileModal(it, uiText('文件超过 2MiB 在线预览上限，请下载')); return; }
    const text = await blob.text();
    if (it.kind === 'markdown') { openMarkdownModal(it, text); return; }
    let bodyNode;
    if (it.kind === 'json') {
      let pretty = text;
      try { pretty = JSON.stringify(JSON.parse(text), null, 2); } catch (_) { /* 解析失败原样展示 */ }
      bodyNode = h('pre', { class: 'log', style: 'height:auto;max-height:60vh;overflow:auto' }, pretty);
    } else {
      bodyNode = h('pre', { class: 'log', style: 'height:auto;max-height:60vh;overflow:auto' }, text);
    }
    const bannerText = dlvOverwriteBanner(it);
    const mm = modal({
      title: [icon('hd-eye', 16), uiText("预览 · {0}", it.name)], width: 780,
      body: [
        bannerText ? h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;margin-bottom:8px' }, bannerText) : null,
        bodyNode,
      ].filter(Boolean),
      footer: [h('button', { class: 'btn', type: 'button', onclick: () => mm.close() }, uiText('关闭'))],
    });
    dlvSkinModal(mm);
  }

  /** 勾选条目 → aggregate-zip 显式 items（一期机制保留） */
  function zipItemsFromSelection() {
    const items = (dto && Array.isArray(dto.items) ? dto.items : [])
      .filter(it => selected.has(it.itemKey) && it.availability === 'ok' && it.downloadable);
    return dlvZipItemsFromList(items);
  }

  /** 打包下载（P2-C6 / D6）：勾选批量 = 勾选条目；全部打包 = 当前筛选视图（轮次×阶段交集）内
      全部 ok && downloadable 条目（含历史版本条目）。FE 恒发显式 items；ZIP-1 物理去重镜像与
      前端预检（500 份/200MiB，size=null 不计 Σ）逐字保留；后端 /aggregate-zip 零改动（最终权威）。 */
  async function downloadZip(useSelection) {
    if (zipBusy) return;
    const list = useSelection
      ? (dto && Array.isArray(dto.items) ? dto.items : []).filter(it => selected.has(it.itemKey) && it.availability === 'ok' && it.downloadable)
      : dlvZipViewItems(dto, stageSel);
    if (!list.length) { toast(uiText('当前筛选视图暂无可打包的结果产物'), 'amber'); return; }
    // ZIP-1 物理去重后预检计数
    const physicalKeys = new Set(list.map(it => it.sourceType + '|' + it.sourceRef));
    if (physicalKeys.size > DLV_ZIP_MAX_COUNT) { toast(uiText('超出打包数量上限 500 份，请分批勾选'), 'red'); return; }
    const totalBytes = list.reduce((s, it) => s + (it.size == null ? 0 : Number(it.size) || 0), 0);
    if (totalBytes > DLV_ZIP_MAX_BYTES) { toast(uiText('超出打包总大小上限 200MiB，请分批勾选'), 'red'); return; }
    zipBusy = true; draw();
    try {
      const body = { rounds: roundSel === 'all' ? 'all' : 'current' };
      if (roundSel !== 'all' && dto && dto.roundNo != null) body.roundNo = dto.roundNo;
      body.items = useSelection ? zipItemsFromSelection() : dlvZipItemsFromList(list);
      const blob = await API.fetchDeliverablesAggregateZip(req.id, body);
      // 文件名与后端 Content-Disposition 约定同构（<CODE>-round-N/-all-rounds/-legacy-aggregate.zip）
      const seg = dto && dto.legacy ? '-legacy' : (roundSel === 'all' ? '-all-rounds' : '-round-' + (dto ? dto.roundNo : currentRoundNo()));
      dlvSaveBlob(blob, req.id + seg + '-aggregate.zip');
    } catch (e) { dlvContentError(e, uiText('打包失败：')); }
    finally { zipBusy = false; if (fresh()) draw(); }
  }

  /** 单项重试（UI-8 / AV-2）：item-status 重算单条目，本地更新 DTO 不整面重拉；
      在途禁用按钮；成功→按新鲜 availability 归位（P2-G8）；引用消失→missing 留痕；失败→更新原因 + toast */
  async function retryItem(it) {
    if (retryBusy.has(it.itemKey)) return;
    retryBusy.add(it.itemKey);
    draw();
    try {
      const r = await API.getDeliverableItemStatus(req.id, it.itemKey);
      if (!fresh()) return;
      const items = dto && Array.isArray(dto.items) ? dto.items : [];
      const idx = items.findIndex(x => x.itemKey === it.itemKey);
      if (r && r.found && r.item) {
        if (idx >= 0) items[idx] = r.item; else items.push(r.item);
        toast(uiText("已恢复：{0}", (r.item.name || it.name)), 'green');
      } else if (idx >= 0) {
        items[idx] = Object.assign({}, items[idx], {
          availability: (r && r.availability) || 'missing',
          availabilityReason: (r && r.availabilityReason) || uiText('该引用已不在来源中（文件可能已删除或移动）'),
          retryable: r ? r.retryable !== false : true,
        });
      }
    } catch (e) {
      if (fresh()) toast(uiText("重试失败：{0}", e.message), 'red');
    } finally {
      retryBusy.delete(it.itemKey);
      if (fresh()) draw();
    }
  }

  /* ---------- 紧凑列表 / 分组 / 主任务卡（P2-C / P2-G / P2-M） ---------- */

  const isSuperseded = it => it.versionState === 'superseded';

  let batchBtn = null;    // 批量打包按钮（勾选数变化原地更新；首个文件节头放置）
  let selectBtn = null;   // 选择模式切换按钮（选择↔取消；AC6 勾选框后现）
  const masterCbs = [];   // 各组节头全选框（redraw 时重建登记；仅选择模式出现）

  /** 批量按钮标签/可用性原地更新（不重建节头；选择模式下文案「下载选中」，原型 L81） */
  function updateBatchBtn() {
    if (!batchBtn) return;
    batchBtn.replaceChildren(icon('hd-download', 16), zipBusy ? uiText('打包中…') : (selectMode ? uiText("下载选中（{0}）", selected.size) : uiText("打包下载（已选 {0}）", selected.size)));
    batchBtn.disabled = zipBusy || selected.size === 0 ? true : null;
    batchBtn.title = selected.size ? uiText("勾选的 {0} 份产物打包为 ZIP（轮次/任务/仓库目录结构，同路径多版本物理去重）", selected.size) : uiText('先勾选需要打包的产物');
  }

  /** 各组全选框状态同步（仅统计各自组当前可勾选条目，一期 updateMasterCbs 口径） */
  function updateMasterCbs() {
    for (const m of masterCbs) {
      if (!m.cb || !m.cb.isConnected) continue;
      const rows = m.rows().filter(it => it.downloadable);
      const selCount = rows.filter(it => selected.has(it.itemKey)).length;
      m.cb.checked = rows.length > 0 && selCount === rows.length;
      m.cb.indeterminate = selCount > 0 && selCount < rows.length;
      m.cb.disabled = rows.length === 0 ? true : null;
    }
  }

  /** 行徽标序列（P2-C3 nameCell 语义逐项保留）：vN + 被取代/覆盖 badge + 来源迷你徽标 */
  function rowBadges(it) {
    const badges = [];
    if (it.sourceType === 'agent-result' && it.version != null) badges.push(badge('v' + it.version, isSuperseded(it) ? 'gray' : 'blue'));
    if (isSuperseded(it)) badges.push(badge(uiText('被取代'), 'gray'));
    if (it.overwrittenBy != null) badges.push(badge(uiText("字节已被 v{0} 覆盖", it.overwrittenBy), 'amber'));
    badges.push(badge(dlvSourceLabel(it.sourceType), it.sourceType === 'repo-commit' ? 'green' : it.sourceType === 'task-attachment' ? 'cyan' : 'blue'));
    return badges;
  }

  /** 行 tooltip（sourceRef + 子任务/仓库信息，一期 nameCell/sourceCell 口径） */
  function rowTitle(it) {
    return it.sourceRef + (it.sourceType === 'repo-commit' && it.repo
      ? uiText("\n仓库：{0}\n提交：{1}\n路径：{2}{3}", it.repo.repoName, it.repo.commitSha, it.repo.path, (it.repo.mrLocalId ? '\nMR：#' + it.repo.mrLocalId : ''))
      : it.subTaskTitle ? uiText("\n子任务：{0}", it.subTaskTitle) : uiText('\n主任务交付'));
  }

  /** 纵向紧凑文件行（AC6，取代 1728 P2-C3 表格形态；勾选/名称/大小/时间/操作数据语义逐项保留）：
      [勾选框仅选择模式] + tile（DTO kind→渐变，禁文件名正则）+ text（fname+徽标 / 大小·时间）
      + 预览胶囊（previewable）+ 下载图标按钮（downloadable）；长名 overflow-wrap:anywhere（AC9） */
  function fileRow(it) {
    const nodes = [];
    if (selectMode) {
      nodes.push(h('input', {
        type: 'checkbox', class: 'dlv3-pick', 'data-dlv-pick': it.itemKey,
        checked: selected.has(it.itemKey) ? '' : null,
        disabled: it.downloadable ? null : true,
        title: it.downloadable ? uiText('勾选加入批量打包') : uiText('超过 20MiB 单份上限，不可勾选（打包时将跳过）'),
        'aria-label': uiText('选择文件'),
        onchange: e => {
          if (e.target.checked) selected.add(it.itemKey); else selected.delete(it.itemKey);
          updateBatchBtn(); updateMasterCbs();
        },
      }));
    }
    nodes.push(h('span', { class: 'dlv3-tile ' + dlvTileClass(it.kind), 'aria-hidden': 'true' }, icon(dlvKindIcon(it.kind), 22)));
    const fname = it.previewable
      ? h('button', { type: 'button', class: 'dlv3-fname', title: rowTitle(it), onclick: () => openPreview(it) }, it.name || '—')
      : h('span', { class: 'dlv3-fname', title: rowTitle(it) }, it.name || '—');
    nodes.push(h('div', { class: 'dlv3-text' },
      h('div', { class: 'dlv3-nameline' }, fname, ...rowBadges(it)),
      h('div', { class: 'dlv3-sub' }, fmtDlvBytes(it.size) + '　·　' + dlvTime(it.lastModified))));
    const acts = [];
    if (it.previewable) {
      acts.push(h('button', { type: 'button', class: 'dlv3-preview', title: uiText('在线预览（Markdown 宽屏/文本/图片）'), onclick: () => openPreview(it) }, uiText('预览')));
    } else if (it.downloadable) {
      acts.push(h('span', { class: 'dlv3-bigfile', title: uiText('超过在线预览上限（文本 2MiB / 图片 8MiB），不内联渲染') }, uiText('大文件，请下载')));
    }
    if (it.downloadable) {
      acts.push(h('button', { type: 'button', class: 'dlv3-dl', title: uiText('单文件下载（attachment）'), 'aria-label': uiText("下载 {0}", (it.name || '')), onclick: () => downloadOne(it) }, icon('hd-download', 16)));
    } else {
      acts.push(badge(uiText('超 20MiB 上限'), 'red'));
    }
    nodes.push(h('span', { class: 'dlv3-actions' }, ...acts));
    return h('div', { class: 'dlv3-file', 'data-dlv-file': it.itemKey }, ...nodes);
  }

  /** 状态行（P2-C3 / UI-8）：availability≠ok → 徽标 + 中文原因 + [重试]（retryable，在途禁用）；
      无勾选/预览/下载；归属已知状态异常留本组（P2-G8），归属不明入待核实组（P2-G7） */
  function statusRow(it) {
    const meta = dlvAvailMeta(it.availability);
    const busy = retryBusy.has(it.itemKey);
    return h('div', { class: 'dlv3-statusrow' },
      h('span', { style: 'display:inline-flex;line-height:0;color:var(--ink-2);flex:none;margin-top:2px' }, icon(dlvKindIcon(it.kind), 16)),
      h('div', { style: 'flex:1;min-width:200px' },
        h('div', { style: 'display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
          h('span', { style: 'font-size:12.5px;word-break:break-all', title: it.sourceRef }, it.name || '—'),
          badge(meta.label, meta.tone),
          badge(dlvSourceLabel(it.sourceType), 'gray'),
          it.version != null ? badge('v' + it.version, 'gray') : null),
        h('div', { style: 'font-size:12px;color:var(--ink-2);line-height:1.6;margin-top:2px' }, it.availabilityReason || uiText('来源状态异常'))),
      it.retryable
        ? h('button', {
          class: 'btn sm', type: 'button', disabled: busy ? true : null,
          title: busy ? uiText('正在重试') : uiText('重新核验该条目来源（不影响其他条目）'),
          onclick: () => retryItem(it),
        }, busy ? spinner() : icon('hd-refresh', 14), busy ? uiText('重试中…') : uiText('重试'))
        : h('span', { class: 'dim', style: 'font-size:11.5px;flex:none;margin-top:4px' }, uiText('不可重试')));
  }

  /** ok 行组内排序（dlvSortGroupRows 保留）+ 状态行列于 ok 行之后；无表格/无横向滚动（AC9） */
  function fileRows(okRows, statusRows) {
    const nodes = dlvSortGroupRows(okRows).map(fileRow);
    for (const it of statusRows) nodes.push(statusRow(it));
    return nodes;
  }

  /** 组全选框（仅选择模式出现；条件 = 本组 ok && downloadable，一期口径）；
      host = 行容器（勾选态原地同步行框，保焦点） */
  function masterCb(rows, host) {
    if (!selectMode) return null;
    const cb = h('input', {
      type: 'checkbox', class: 'dlv3-pick', title: uiText('全选本组当前可下载的产物'), 'aria-label': uiText('全选本组'),
      onchange: e => {
        const downloadable = rows().filter(it => it.downloadable);
        if (e.target.checked) downloadable.forEach(it => selected.add(it.itemKey));
        else downloadable.forEach(it => selected.delete(it.itemKey));
        updateBatchBtn(); updateMasterCbs();
        if (host && host.isConnected) {
          host.querySelectorAll('input[data-dlv-pick]').forEach(c => {
            if (c === cb) return;
            c.checked = selected.has(c.getAttribute('data-dlv-pick'));
          });
        }
      },
    });
    masterCbs.push({ cb, host, rows });
    return cb;
  }

  /** 组内历史版本折叠（P2-C5）：superseded 条目（含状态异常者）默认收起；展开后同纵向行格式 */
  function historyFold(rk, groupKey, items) {
    if (!items.length) return null;
    const key = rk + ':' + groupKey;
    const open = historyOpen.has(key);
    const head = h('button', {
      type: 'button', class: 'btn sm ghost dlv3-history',
      'aria-expanded': String(open),
      style: 'margin:6px 0 2px;font-size:12px',
      onclick: () => {
        if (historyOpen.has(key)) historyOpen.delete(key); else historyOpen.add(key);
        draw();
      },
    }, icon(open ? 'hd-chevron-up' : 'hd-chevron', 14), uiText("历史版本（{0}）", items.length));
    if (!open) return h('div', null, head);
    const okRows = items.filter(it => it.availability === 'ok');
    const statusRows = items.filter(it => it.availability !== 'ok');
    return h('div', null, head, ...fileRows(okRows, statusRows));
  }

  /** 节头动作（选择/打包下载/全部打包）：仅首个文件节头放置一次（actionsPlaced）——
      勾选集合与打包面为全视图单一口径（P2-C6 不变），避免多分区重复按钮语义歧义 */
  function sectionActions() {
    if (actionsPlaced) return [];
    actionsPlaced = true;
    selectBtn = h('button', {
      type: 'button',
      title: selectMode ? uiText('退出选择模式（清空勾选）') : uiText('进入选择模式（勾选框出现）'),
      onclick: () => {
        selectMode = !selectMode;
        if (!selectMode) selected.clear();   // TL 裁定⑤：退出即清空勾选（与切轮清勾选纪律一致）
        draw();
      },
    }, selectMode ? uiText('取消') : uiText('选择'));
    batchBtn = h('button', { type: 'button', onclick: () => downloadZip(true) }, icon('hd-download', 16), uiText('打包下载（已选 0）'));
    const viewZipCount = dlvZipViewItems(dto, stageSel).length;
    const allBtn = h('button', {
      type: 'button', disabled: zipBusy || viewZipCount === 0 ? true : null,
      title: uiText('当前筛选视图（轮次×任务阶段）全部可用产物打包为 ZIP（含历史版本，服务端流式打包，同路径多版本物理去重）'),
      onclick: () => downloadZip(false),
    }, icon('hd-folder', 16), zipBusy ? uiText('打包中…') : uiText('全部打包'));
    return [selectBtn, batchBtn, allBtn];
  }

  /** 主任务文件节（AC4 常显，原型 .files 非 details；P2-M2/M3 语义保留）：
      节头（标题+计数+首置动作）+ 纵向行 + 历史版本折叠；空态不虚构不补位 */
  function mainFilesSection(td, items, rk) {
    const current = items.filter(it => !isSuperseded(it));
    const okRows = current.filter(it => it.availability === 'ok');
    const statusRows = current.filter(it => it.availability !== 'ok');
    const history = items.filter(isSuperseded);
    const bodyHost = h('div', null);
    const headKids = [];
    const mcb = masterCb(() => okRows, bodyHost);
    if (mcb) headKids.push(mcb);
    headKids.push(
      h('h3', null, uiText('交付文件')),
      h('span', { class: 'dlv3-count' }, uiText("{0} 份", dlvGroupCount(items))),
      h('span', { class: 'dlv3-push' }),
      h('span', { class: 'dlv3-actions' }, ...sectionActions()));
    const head = h('div', { class: 'dlv3-sectionhead' }, ...headKids);
    if (okRows.length || statusRows.length) bodyHost.append(...fileRows(okRows, statusRows));
    else bodyHost.append(h('div', { class: 'dlv3-empty' }, mainEmptyText(td)));
    const hist = historyFold(rk, 'main', history);
    if (hist) bodyHost.append(hist);
    return h('section', { class: 'dlv3-card dlv3-files', 'data-dlv-files': 'main' }, head, bodyHost);
  }

  /** 组卡（AC4 默认收起，取代 1728 P2-C2「默认展开」）：组头恒可见，折叠仅作用文件列表；
      实例级记忆 expandedGroups（用户显式展开登记；筛选切换保留，整页重绘重置）；
      折叠不影响计数（P2-N2）；单组展开/收起经 chevron，全部展开/收起经 groupsHead */
  function groupCard(key, headKids, bodyNodes, headAttrs) {
    viewGroupKeys.push(key);
    const open = expandedGroups.has(key);
    const chev = h('button', {
      type: 'button', class: 'dlv3-chev', 'aria-expanded': String(open),
      title: open ? uiText('收起本组文件列表') : uiText('展开本组文件列表'),
      onclick: () => {
        if (expandedGroups.has(key)) expandedGroups.delete(key); else expandedGroups.add(key);
        draw();
      },
    }, icon('hd-chevron', 15));
    const head = h('div', Object.assign({ class: 'dlv3-grouphead' }, headAttrs || {}), chev, ...headKids);
    const card = h('div', { class: 'dlv3-card dlv3-group' + (open ? ' open' : ''), 'data-dlv-group-key': key }, head);
    if (open) card.append(h('div', { class: 'dlv3-groupbody' }, ...bodyNodes));
    return card;
  }

  /** 组节头（标题+计数+全部展开/收起，作用域=本轮分区组键；AC4）；
      具体阶段视图无文件节时在此首置选择/打包动作 */
  function groupsHead(label, count, rk) {
    const btn = h('button', {
      type: 'button', title: uiText('展开/收起本轮全部组文件列表（不影响文件数）'),
      onclick: () => {
        const keys = viewGroupKeys.filter(k => k.indexOf(rk + ':') === 0);
        const anyCollapsed = keys.some(k => !expandedGroups.has(k));
        for (const k of keys) {
          if (anyCollapsed) expandedGroups.add(k); else expandedGroups.delete(k);
        }
        draw();
      },
    }, icon('hd-chevron', 16), uiText('全部展开'));
    expandBtns.push({ btn, rk });
    return h('div', { class: 'dlv3-sectionhead' },
      h('h3', null, label),
      h('span', { class: 'dlv3-count' }, uiText("{0} 份", count)),
      h('span', { class: 'dlv3-push' }),
      h('span', { class: 'dlv3-actions' }, ...sectionActions(), btn));
  }

  /** hero（AC4 信息层级，取代二期 mainCard 工程化卡片；data-dlv-main-card 钩子与 P2-M 语义保留）：
      eyebrow 状态+主任务+提交者/时间 → h2 本轮标题（AC3 优先）→ lead 精简结论（首句纯截取）
      → facts 指标（be-data §2.6 确定性推导，无可靠数据整块隐藏 AC7）→ warn 风险（R1 未达标句
      优先，其次 issues；无风险不渲染）→「查看 TL 总结原文」默认折叠 pre-wrap 全文。
      状态词沿用 statusLabel——「交付完成」不得呈现为「全部通过」（AC7）；零虚构零硬编码。 */
  function heroCard(td, fileCount) {
    const mt = td.mainTask;
    const r = mt.result;
    const summary = r ? String(r.summary || '') : '';
    const mx = dlvExtractMetrics(summary);
    const lead = dlvLeadSentence(summary);
    const title = dlvHeroTitle(req, td, mt);
    const kids = [];
    kids.push(h('div', { class: 'dlv3-eyebrow' },
      h('span', { class: 'dlv3-status tone-' + dlvMainStatusTone(mt.status) }, HDLocale.label(mt.statusLabel) || mt.status || uiText('未知')),
      h('span', null, uiText('主任务')),
      r ? badge('v' + r.version, 'blue') : null,
      badge(uiText("{0} 份", fileCount), 'blue'),
      h('span', { class: 'dlv3-push' },
        (mt.assigneeName || uiText('未知')) + (mt.assigneeRole ? '（' + mt.assigneeRole + '）' : '') +
        (r ? uiText(" 提交于 {0}", dlvTime(r.submittedAt)) : ''))));
    kids.push(h('h2', { class: 'dlv3-h2', title: title || mt.taskId }, title || uiText('主任务交付')));
    if (!r) {
      // P2-M1：主任务尚未提交顶层 Result（不虚构总结/指标/原文入口）
      kids.push(h('div', { class: 'dlv3-lead' }, uiText('主任务尚未提交交付结果')));
      return h('div', { 'data-dlv-main-card': '1', class: 'dlv3-card dlv3-hero' }, ...kids);
    }
    if (lead) kids.push(h('p', { class: 'dlv3-lead' }, lead));
    if (mx.facts.length) {
      kids.push(h('div', { class: 'dlv3-facts', 'data-dlv-facts': '1' }, ...mx.facts.map(f =>
        h('div', { class: 'dlv3-fact' },
          h('small', null, f.label),
          h('div', { class: 'dlv3-figure' }, f.value, f.unit ? h('em', null, f.unit) : null,
            f.note ? h('span', { class: 'dlv3-delta' }, f.note) : null)))));
    }
    const risk = mx.risks[0] || (r.issues ? String(r.issues) : null);
    if (risk) {
      kids.push(h('div', { class: 'dlv3-warn', 'data-dlv-warn': '1' },
        icon('hd-warning', 16), h('span', null, h('b', null, uiText('风险提示：')), risk)));
    }
    const tlBtn = h('button', {
      type: 'button', class: 'dlv3-summary', 'aria-expanded': String(tlOpen),
      onclick: () => { tlOpen = !tlOpen; draw(); },
    }, icon('hd-chevron', 15), uiText('查看 TL 总结原文'));
    kids.push(h('div', { class: 'dlv3-details' }, tlBtn,
      tlOpen ? h('div', { class: 'dlv3-full' }, summary || uiText('交付总结为空')) : null));
    return h('div', { 'data-dlv-main-card': '1', class: 'dlv3-card dlv3-hero' }, ...kids);
  }

  /** 主任务组空态文案（P2-M3 两种，不虚构不补位） */
  function mainEmptyText(td) {
    return td.mainTask && td.mainTask.result ? uiText('主任务交付未附带文件') : uiText('主任务暂无直接提交文件');
  }

  /** 子任务组（P2-C1 卡头：原标题/Agent/状态/文件数 + tooltip 可复算证据；卡头恒可见；
      AC4 默认收起，取代 P2-C2；组键=任务归属 ID，禁止名称/Agent 合并 P2-G1） */
  function subGroup(sub, items, rk) {
    const key = rk + ':sub:' + sub.subTaskId;
    const current = items.filter(it => !isSuperseded(it));
    const okRows = current.filter(it => it.availability === 'ok');
    const statusRows = current.filter(it => it.availability !== 'ok');
    const history = items.filter(isSuperseded);
    const bodyHost = h('div', null);
    const headKids = [];
    const mcb = masterCb(() => okRows, bodyHost);
    if (mcb) headKids.push(mcb);
    headKids.push(
      h('strong', { title: uiText("{0}\n阶段：{1}\n阶段来源：{2}", sub.subTaskId, (HDLocale.label(sub.stageLabel) || sub.stage), dlvStageSourceLabel(sub.stageSource)) }, sub.title || sub.subTaskId),
      badge(HDLocale.label(sub.statusLabel) || sub.status || uiText('未知'), dlvSubStatusTone(sub.status)),
      h('span', { class: 'dlv3-compact' }, 'Agent：' + (sub.assigneeName || uiText('未知'))),
      h('span', { class: 'dlv3-count' }, uiText("{0} 份", dlvGroupCount(items))));
    if (okRows.length || statusRows.length) bodyHost.append(...fileRows(okRows, statusRows));
    else bodyHost.append(h('div', { class: 'dlv3-empty' }, uiText('暂无交付文件')));
    const hist = historyFold(rk, 'sub:' + sub.subTaskId, history);
    if (hist) bodyHost.append(hist);
    return groupCard(key, headKids, [bodyHost], { 'data-dlv-sub-group': sub.subTaskId });
  }

  /** 仓库交付文件组（TL 裁定④：独立组，位置=子任务组之后、待核实组之前；
      预览/下载走 /repo-content 通道不变；repo tooltip 证据保留；未核实信息不作确定结论） */
  function repoGroup(items, rk) {
    const key = rk + ':repo';
    const okRows = items.filter(it => it.availability === 'ok');
    const statusRows = items.filter(it => it.availability !== 'ok');
    const bodyHost = h('div', null);
    const headKids = [];
    const mcb = masterCb(() => okRows, bodyHost);
    if (mcb) headKids.push(mcb);
    headKids.push(
      h('strong', null, uiText('仓库交付文件')),
      badge(uiText('仓库'), 'green'),
      h('span', { class: 'dlv3-count' }, uiText("{0} 份", dlvGroupCount(items))));
    if (okRows.length || statusRows.length) bodyHost.append(...fileRows(okRows, statusRows));
    else bodyHost.append(h('div', { class: 'dlv3-empty' }, uiText('暂无仓库交付文件')));
    return groupCard(key, headKids, [bodyHost], { 'data-dlv-repo-group': '1' });
  }

  /** 待核实组（P2-G7）：仅「全部阶段」视图恒最后（仓库组之后）；amber 徽标按条目数（区别于文件数口径）；
      逐条保留一期状态行（徽标+原因+retryable 重试）；AC4 默认收起 */
  function unattributedGroup(items, rk) {
    const key = rk + ':unattributed';
    const headKids = [
      h('strong', null, uiText('待核实')),
      badge(uiText("{0} 份待核实", items.length), 'amber'),
      h('span', { class: 'dlv3-compact' }, uiText('文件引用指向本轮任务之外的文件空间，无法确认归属'))];
    return groupCard(key, headKids, items.map(statusRow), { 'data-dlv-unattributed-group': '1' });
  }

  /** 非 ok 轮分区降级文案（P2-N4：一期文案逐字保留，移除关联跳转按钮） */
  function roundStateText(td) {
    return {
      solo: uiText('单兵轮无任务附件空间：结果正文与截图见「Agent 执行记录」'),
      'no-task': uiText('本轮尚未派发，暂无产物'),
      'no-final-result': uiText('本轮尚未提交任何结果，暂无产物；执行进度见「Agent 执行记录」'),
      empty: uiText('本轮结果未附带产物'),
      unavailable: uiText('产物暂不可用（上游服务异常）'),
    }[td.state] || uiText('产物暂不可用（上游服务异常）');
  }

  /** 单轮分区内容（按 stageSel 应用 M4/G2/G5；组结构来自 taskData，items 为空也渲染组级空态）：
      main=hero+M2 文件节（P2-M4 不变）；all=hero+M2 文件节+子任务组+仓库独立组+待核实恒最后
      （TL 裁定④，取代 1725「repo 并入主任务组」渲染形态；计数/打包面全视图口径不变）；
      具体阶段=仅该阶段子任务组（P2-G5 不变） */
  function partitionContent(td, isAllMode) {
    if (td.state !== 'ok') {
      return [h('div', { class: 'dlv3-stateline' }, roundStateText(td))];
    }
    const rk = dlvRoundKey(td);
    const roundItems = dlvItemsOfRound(dto, td);
    const g = dlvPartitionGroups(roundItems, td);
    if (stageSel === 'main') {
      // P2-M4 默认视图：仅 hero + M2 文件列表（无子任务组/待核实/仓库）
      if (!td.mainTask) return [];
      return [heroCard(td, dlvGroupCount(g.main)), mainFilesSection(td, g.main, rk)];
    }
    if (stageSel === 'all') {
      const nodes = [];
      if (td.mainTask) nodes.push(heroCard(td, dlvGroupCount(g.main)));
      nodes.push(mainFilesSection(td, g.main, rk));
      if (g.subs.length || g.repo.length || g.unattributed.length) {
        const groupCount = g.subs.reduce((n, s) => n + dlvGroupCount(s.items), 0) + dlvGroupCount(g.repo);
        nodes.push(groupsHead(uiText('子任务与仓库文件'), groupCount, rk));
        // P2-G2 子任务组：全部子任务（含 0 文件），createdAt 升序；同名/同 Agent 按 ID 分别成组（P2-G1）
        for (const { sub, items } of g.subs) nodes.push(subGroup(sub, items, rk));
        // TL 裁定④：仓库独立组（子任务组后）→ 待核实恒最后（P2-G7）
        if (g.repo.length) nodes.push(repoGroup(g.repo, rk));
        if (g.unattributed.length) nodes.push(unattributedGroup(g.unattributed, rk));
      }
      return nodes;
    }
    // P2-G5 具体子任务阶段：仅该阶段子任务组（不渲染主任务组/repo/待核实）
    const subs = g.subs.filter(x => x.sub.stage === stageSel);
    if (!subs.length) {
      const label = stageUnion().get(stageSel) || stageSel;
      const where = isAllMode ? (td.roundNo == null ? uiText('历史执行（无轮次记录）') : uiText("第 {0} 轮", td.roundNo)) : uiText('当前轮');
      return [h('div', { class: 'dlv3-stateline' }, uiText("{0}没有「{1}」阶段的子任务", where, label))];
    }
    const label = stageUnion().get(stageSel) || stageSel;
    const count = subs.reduce((n, x) => n + dlvGroupCount(x.items), 0);
    return [groupsHead(uiText("{0}阶段", label), count, rk)].concat(subs.map(x => subGroup(x.sub, x.items, rk)));
  }

  /** 工具条 + 分区（state:'ok' 时渲染；筛选纯前端内存计算，P2-F5 交集）：
      三期按原型换肤——h1 交付成果 + 双下拉 label 胶囊（复用 ui.js select()，
      语义/缓存键/请求参数零改动）；选择/打包动作移入首个文件节头（sectionActions） */
  function okAreaNodes() {
    const union = stageUnion();
    const roundSelect = select({
      id: 'dlv-round-select', value: roundSel, options: dlvRoundOptions(req.rounds),
      onChange: v => {
        if (roundSel === v) return;
        roundSel = v;
        selected.clear();   // 切轮清空勾选（一期纪律）
        error = null;
        ensureLoaded();
        draw();
      },
    });
    roundSelect.setAttribute('aria-label', uiText('按轮次筛选'));
    const stageSelect = select({
      id: 'dlv-stage-select', value: stageSel, options: dlvStageOptions(union),
      onChange: v => { stageSel = v; draw(); },   // 切阶段不改轮次选择、不清勾选（P2-F5）
    });
    stageSelect.setAttribute('aria-label', uiText('按任务阶段筛选'));
    const toolbar = h('div', { class: 'dlv3-toolbar' },
      h('h1', { class: 'dlv3-title' }, uiText('交付成果')),
      h('div', { class: 'dlv3-filters' },
        h('label', { class: 'dlv3-filter' }, h('span', { class: 'dlv3-filter-label' }, uiText('轮次')), roundSelect, icon('hd-chevron', 14)),
        h('label', { class: 'dlv3-filter' }, h('span', { class: 'dlv3-filter-label' }, uiText('任务阶段')), stageSelect, icon('hd-chevron', 14))));
    // 降级标注（degraded 逐条 amber）+ 截断提示（一期保留）
    const notes = [];
    for (const d of (Array.isArray(dto.degraded) ? dto.degraded : [])) {
      notes.push(h('div', { class: 'dlv3-degraded' },
        h('span', { style: 'display:inline-flex;line-height:0;flex:none;margin-top:2px' }, icon('hd-warning', 14)), d));
    }
    if (dto.truncated) {
      notes.push(h('div', { class: 'dlv3-degraded' }, uiText("产物过多，仅展示前 {0} 份", DLV_AGG_MAX_ITEMS)));
    }
    masterCbs.length = 0;
    viewGroupKeys.length = 0;
    expandBtns.length = 0;
    actionsPlaced = false;
    batchBtn = null; selectBtn = null;
    const partitions = dlvViewPartitions(dto);
    const isAllMode = dto.roundsMode === 'all';
    const sections = [];
    if (isAllMode && partitions.length) {
      // P2-G6 全部轮次分区（新→旧，与 roundsCovered 同序；legacy 恒最后由 BE 保证）；
      // 具体阶段 × 全部轮次：所有分区均无该阶段子任务 → 全局空态文案（P2-N3）
      const stageLabel = stageUnion().get(stageSel) || stageSel;
      const noneEverywhere = stageSel !== 'main' && stageSel !== 'all' &&
        partitions.every(td => !(td.subTasks || []).some(s => s.stage === stageSel));
      if (noneEverywhere) {
        sections.push(h('div', { class: 'dlv3-stateline' },
          uiText("没有匹配的交付成果：各轮次均没有「{0}」阶段的子任务", stageLabel)));
      } else {
        for (const td of partitions) {
          const rk = dlvRoundKey(td);
          const pKey = rk + ':partition';
          const pCollapsed = collapsed.has(pKey);
          const r = (req.rounds || []).find(x => Number(x.roundNo) === Number(td.roundNo));
          const title = td.roundNo == null ? uiText('历史执行（无轮次记录）') : uiText("第 {0} 轮{1}", td.roundNo, ((r && r.channel === 'solo') || td.channel === 'solo' ? uiText(' · 单兵') : ''));
          const pCount = dlvGroupCount(dlvRoundViewItems(dlvItemsOfRound(dto, td), td, stageSel));
          const head = h('div', { class: 'dlv3-roundlabel' },
            h('button', {
              type: 'button', class: 'dlv3-chev', 'aria-expanded': String(!pCollapsed),
              title: pCollapsed ? uiText('展开本轮分区') : uiText('收起本轮分区'),
              onclick: () => {
                if (collapsed.has(pKey)) collapsed.delete(pKey); else collapsed.add(pKey);
                draw();
              },
            }, icon('hd-chevron', 15)),
            h('span', null, title),
            badge(uiText("{0} 份", pCount), 'blue'));
          if (pCollapsed) { sections.push(head); continue; }
          sections.push(h('div', null, head, ...partitionContent(td, true)));
        }
      }
    } else if (partitions.length) {
      sections.push(...partitionContent(partitions[0], false));
    }
    if (!sections.length) {
      // P2-N3 防御兜底：state=ok 但视图无可渲染组（保持筛选选择，不回退全量）
      sections.push(h('div', { class: 'dlv3-stateline' }, uiText('没有匹配的交付成果（调整轮次或任务阶段）')));
    }
    return [toolbar, h('div', { class: 'dlv3-context' }, contextText())].concat(notes, sections);
  }

  /** 非 ok 状态 / 加载 / 错误态（镜像 1683/1708 状态机：403 无重试；404/400 重选轮次；500/网络可重试；
      降级文案一期逐字保留，关联跳转按钮移除 P2-C7） */
  function stateNodes() {
    if (loading) {
      return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, spinner(), uiText(' 产物加载中…'))];
    }
    if (error) {
      const st = error.status || 0;
      let text, retryable = true;
      if (st === 403) { text = uiText('无权限查看该需求交付产物（请联系管理员开通项目权限）'); retryable = false; }
      else if (st === 404) { text = uiText('需求或轮次不存在（请重新选择轮次）'); retryable = false; }
      else if (st === 400) { text = uiText('轮次参数无效（请重新选择轮次）'); retryable = false; }
      else if (st >= 500) { text = uiText('产物聚合失败，请重试'); }
      else { text = error.message || uiText('产物加载失败'); }
      return [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;padding:4px 0' }, text,
        retryable ? h('button', {
          class: 'btn sm', type: 'button', style: 'margin-left:8px',
          disabled: loading ? '' : null, title: uiText('重新加载产物'),
          onclick: () => { error = null; ensureLoaded(true); },
        }, uiText('重试')) : null)];
    }
    if (!dto) return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, spinner(), uiText(' 产物加载中…'))];
    const degraded = Array.isArray(dto.degraded) ? dto.degraded : [];
    if (dto.state === 'ok') return okAreaNodes();
    if (dto.state === 'solo') {
      return [h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7;padding:4px 0' },
        degraded[0] || uiText('单兵轮无任务附件空间：结果正文与截图见「Agent 执行记录」'))];
    }
    if (dto.state === 'no-final-result') {
      return [h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7;padding:4px 0' },
        degraded[0] || uiText('本轮尚未提交任何结果，暂无产物；执行进度见「Agent 执行记录」'))];
    }
    if (dto.state === 'no-task') {
      return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, degraded[0] || uiText('本轮尚未派发，暂无产物'))];
    }
    if (dto.state === 'empty') {
      return [h('div', { class: 'dim', style: 'font-size:12.5px;padding:4px 0' }, degraded[0] || uiText('本轮结果未附带产物'))];
    }
    // unavailable：上游可预期失败段内降级（恒 200）→ 错误态 + 重试
    return [h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.7;padding:4px 0' },
      degraded.join('；') || uiText('产物暂不可用（上游服务异常）'),
      h('button', {
        class: 'btn sm', type: 'button', style: 'margin-left:8px',
        disabled: loading ? '' : null, title: uiText('重新加载产物'),
        onclick: () => ensureLoaded(true),
      }, uiText('重试')))];
  }

  /* ---------- 胶囊头 + 展开体绘制（切换仅区块内局部重绘，不调 app.js render()、不重启轮询） ---------- */

  const nameEl = h('span', { style: 'font-weight:600' }, uiText('交付成果'));
  let chev = icon('hd-chevron', 16);
  const cap = h('span', {
    // REQ-2026-1731：胶囊头稳定 id（并入胶囊行后供测试/深链定位；additive，不影响交互）
    id: 'req-deliverables-capsule', style: 'white-space:nowrap',
    role: 'button', tabindex: '0', 'aria-expanded': 'false', title: uiText('展开/收起交付成果'),
    onclick: toggle,
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
  }, icon('hd-folder', 16), nameEl, badgeHost, chev);

  function toggle() {
    if (reqDlvOpenKeys.has(req.id)) reqDlvOpenKeys.delete(req.id);
    else reqDlvOpenKeys.add(req.id);
    draw();
    if (isOpen()) ensureLoaded(); // 首次展开才发起产物请求（按需加载，AC7）
  }

  /** 来源说明（UI-12 文案逐字保留；AC4 默认折叠可展开；与用户上传需求附件明确区分） */
  function sourceNote() {
    const btn = h('button', {
      type: 'button', class: 'dlv3-summary', 'aria-expanded': String(noteOpen),
      onclick: () => { noteOpen = !noteOpen; draw(); },
    }, icon('hd-chevron', 15), uiText('来源说明'));
    return h('div', { class: 'dlv3-note' }, btn,
      noteOpen ? h('p', null, uiText('任务结果=AC 主/子任务 Result 引用（含历史版本）；任务附件=任务空间 attachments/；仓库提交=本需求 MR 合入提交中的交付文档。用户上传的需求附件见「设计资料」卡片')) : null);
  }

  function draw() {
    const open = isOpen();
    cap.setAttribute('aria-expanded', String(open));
    const freshChev = icon(open ? 'hd-chevron-up' : 'hd-chevron', 16);
    chev.replaceWith(freshChev); chev = freshChev;
    updateBadge();
    if (!open) { bodyHost.replaceChildren(); batchBtn = null; selectBtn = null; masterCbs.length = 0; viewGroupKeys.length = 0; expandBtns.length = 0; return; }
    // REQ-2026-1757（四期 additive）：阅读态分支——typeof 守卫，dlv-reading.js 缺失时恒列表态（1744 逐字）。
    // 非 ok/加载/错误/切轮（roundKey≠activeKey）→ 复位列表态（AC9）；toolbar 经 okAreaNodes()[0] 原节点复用，
    // 双下拉语义/切轮清勾选构造性逐字一致（AC1）。阅读态专用宽度 dlv4-wrap min(1440px,96%)（列表态 996px 不动）。
    if (typeof dlvReading !== 'undefined' && viewMode === 'read') {
      if (!readState || !dto || dto.state !== 'ok' || loading || error || readState.roundKey !== activeKey()) {
        viewMode = 'list'; readState = null; dlvReading.cleanupFocus();
      } else {
        const area = dlvReading.buildArea(readDeps());
        bodyHost.replaceChildren(h('div', { class: 'dlv3-root' },
          h('div', { class: 'dlv4-wrap' }, okAreaNodes()[0], ...area.nodes)));
        area.afterDraw();
        return;
      }
    }
    // 三期展开体：dlv3-root（模块字体栈）> dlv3-wrap（min(996px,92%) 内容宽度，原型 L7）；
    // 胶囊行与宿主挂点不动（AC2/AC17）
    bodyHost.replaceChildren(h('div', { class: 'dlv3-root' },
      h('div', { class: 'dlv3-wrap' }, ...stateNodes(), sourceNote())));
    if (dto && dto.state === 'ok' && !loading && !error) {
      updateBatchBtn(); updateMasterCbs();
      // 全部展开/收起按钮标签（AC4：任一组收起 → 「全部展开」；全部展开 → 「全部收起」；按轮分区作用域）
      for (const { btn, rk } of expandBtns) {
        const keys = viewGroupKeys.filter(k => k.indexOf(rk + ':') === 0);
        const anyCollapsed = keys.some(k => !expandedGroups.has(k));
        btn.disabled = keys.length === 0 ? true : null;
        btn.replaceChildren(icon(anyCollapsed ? 'hd-chevron' : 'hd-chevron-up', 16), anyCollapsed ? uiText('全部展开') : uiText('全部收起'));
      }
      // REQ-2026-1757（四期 additive）：列表态两处阅读入口注入（文件行「阅读」+ 工具条「阅读区」）；
      // 既有 DOM 与次序逐字节不变（仅 insertBefore/append 新节点，TL 裁定④）；typeof 守卫缺失时零注入。
      if (typeof dlvReading !== 'undefined' && readCache) dlvReading.injectListEntries(bodyHost, readDeps());
    }
  }

  // REQ-2026-1731：胶囊头挂载分流——capHost 非空 → 挂入顶部胶囊行尾部宿主（并入胶囊行末位，
  // 不再自建独立 flex 行），#req-deliverables 宿主仅含展开体 bodyHost（挂点不变）；
  // capHost 缺省 → 改前独立行形态逐字保留（防御回落）。draw()/toggle()/徽标/切轮联动均
  // 经闭包引用 cap/bodyHost，与挂载位置无关，1725 行为零回退
  if (capHost) {
    capHost.append(cap);
    host.append(bodyHost);
  } else {
    host.append(h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap' }, cap), bodyHost);
  }
  draw();
  // 展开态记忆恢复（终态整页重绘后保持展开）：缓存已随 epoch 失效，按需重拉（非首屏新增同步请求——
  // 仅用户此前显式展开过的需求才发生；首次访问默认收起，零请求）
  if (isOpen()) ensureLoaded();
  return host;
}

/** A2 锚点回调：轮次切换联动（views-req-rounds.js selectRound typeof 守卫调用，签名零改动）。
    current：展开中 → 切轮即重拉新轮（单飞 + 过期丢弃）；收起中 → 仅失效徽标缓存，不请求。
    显式轮号/全部轮次：仅重绘轮次选项列表（「当前轮」别名指向变化），不改选择、不发请求（P2-F3）。 */
function reqDeliverablesOnRoundChange(reqId, roundNo) {
  const inst = reqDlvActive.get(reqId);
  if (!inst || !inst.host.isConnected) return;
  inst.onRoundChange(roundNo);
}
