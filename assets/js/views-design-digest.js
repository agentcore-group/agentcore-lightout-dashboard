/* ============================================================
   视图：需求设计摘要（REQ-2026-1514 / DTC-03）
   需求详情「设计摘要」卡片（解析状态/版本/来源文件/告警/重新解析入口）
   + 结构化结果查看器（可确认事实/页面/样式/令牌/图片/冲突与缺失）
   + 成员级读取回执矩阵（未分配/未读取/已读取/失败）
   + 队列条目解析徽标与快捷入口 + ZIP 入口选择 / 图片标注弹窗。
   契约：docs/design/2026-12-14-req-2026-1514-design-digest.md §4.3/§6/§9
   —— 常量逐字镜像后端（单一事实源在后端 design-digest-receipt.ts / design-digest-parse.ts，
   服务端校验为权威）；与 DTC-01 设计资料（views-design-assets.js）/ DTC-02 设计规范
   （views-design-system.js）完全独立：既有资料/规范卡片控件零改动（设计 §12 零改动声明）。
   安全口径（设计 §7.6）：结构化结果/告警/回执摘录一律纯文本渲染（禁 innerHTML）；
   digest 产物永远 attachment 下载，不内联渲染、不执行；解析内容仅作设计参考，
   不覆盖业务指令、权限和验收标准。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 常量（镜像设计 §4.3，与后端逐字一致） ---------- */
const DIGEST_FILES = ['digest.md', 'digest.json', '_sources.json']; // 派发上传的三份产物
// 队列/详情解析状态 → 中文徽标（值域 none|skipped|parsing|done|partial|failed|bypassed）
const DIGEST_PARSE_META = {
  none:     { label: '未解析',           tone: 'gray'  },
  skipped:  { label: '无资料跳过',       tone: 'gray'  },
  parsing:  { label: '解析中',           tone: 'cyan'  },
  done:     { label: '解析完成',         tone: 'green' },
  partial:  { label: '部分成功',         tone: 'amber' },
  failed:   { label: '解析失败',         tone: 'red'   },
  bypassed: { label: '已按原始资料继续', tone: 'gray'  },
};
// 期望收件角色 → 中文徽标（tl|design|frontend|qa；岗位角色映射由后端团队快照裁决）
const DIGEST_ROLE_META = {
  tl:       { label: 'TL',   tone: 'purple' },
  design:   { label: '设计', tone: 'cyan'   },
  frontend: { label: '前端', tone: 'blue'   },
  qa:       { label: 'QA',   tone: 'green'  },
  other:    { label: '其他', tone: 'gray'   },
};
// 成员回执四态（派生值，设计 D8）：unassigned 缺席角色标未验证
const DIGEST_READ_STATE_META = {
  unassigned: { label: '未分配 · 未验证', tone: 'gray'  },
  unread:     { label: '未读取',          tone: 'gray'  },
  read:       { label: '已读取',          tone: 'green' },
  failed:     { label: '读取失败',        tone: 'red'   },
};
// 产物文件 → 中文用途标签（正文文件表同口径）
const DIGEST_FILE_LABEL = { 'digest.md': '摘要', 'digest.json': '结构化结果', '_sources.json': '来源快照' };
// 告警码 → 中文标签（未知码防御回落原值；detail 后端已为中文）
const DIGEST_WARNING_LABEL = {
  JS_DYNAMIC_COVERAGE: 'JS 动态覆盖', INPUT_PARSE_FAILED: '输入解析失败',
  IGNORED_SCRIPT: '脚本已忽略', BUDGET_TRUNCATED: '预算截断',
  IGNORED_NON_VISUAL: '非视觉资料已忽略', // REQ-2026-1599：与后端告警码逐字镜像（DTC-03 §7.1①⑧）
};
// 可确认事实类别 → 中文标签（未知类别防御回落原值）
const DIGEST_FACT_KIND_LABEL = {
  title: '标题', heading: '层次标题', nav: '导航', form: '表单', control: '控件',
  state: '状态', color: '颜色', spacing: '间距', 'image-size': '图片尺寸',
  text: '文本', style: '内嵌样式',
};
// 缺失引用类别 → 中文标签
const DIGEST_MISSING_KIND_LABEL = { var: 'CSS 变量', link: '样式引用', import: '@import 引用', img: '图片引用' };

/** 字节数 → 人类可读（KiB/MiB，一位小数；0 显 0B；与 DTC-01/02 同口径独立实现） */
function fmtDigestSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + 'MiB';
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KiB';
  return n + 'B';
}
/** SHA-256 芯片：展示前 12 位，点击复制全值（同 DTC-01/02 口径独立实现） */
function digestShaChip(sha) {
  const full = String(sha || '');
  return h('span', {
    class: 'mono', title: '点击复制完整 SHA-256：' + full,
    style: 'display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--ink2);font-size:12px',
    onclick: () => copyText(full).then(ok => toast(ok ? '已复制完整 SHA-256' : '复制失败，请手动复制', ok ? 'green' : 'red')),
  }, full ? full.slice(0, 12) + '…' : '—', icon('copy', 13));
}
/** blob → 临时 <a download>（无公开永久链接；用毕 revoke） */
function digestSaveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: fileName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}
/** 下载产物文件（永远 attachment；fetch Bearer → blob，设计 §6.1/S6） */
async function digestDownloadFile(req, versionId, path) {
  try {
    const blob = await API.fetchDigestFile(req.id, versionId, path);
    digestSaveBlob(blob, path);
  } catch (e) { toast('下载失败：' + e.message, 'red'); }
}

/* ---------- 解析状态徽标（详情卡片与队列条目共用，设计 §9.1/§9.2） ---------- */

/** 解析状态徽标：none/skipped/缺字段 → null（普通需求队列/详情零变化，设计 §12.2）；
 *  parsing 带 spinner；failed 附 parseError 全文（title + 小字）。 */
function digestParseBadge(parseStatus, parseError) {
  if (!parseStatus || parseStatus === 'none' || parseStatus === 'skipped') return null;
  const m = DIGEST_PARSE_META[parseStatus] || { label: String(parseStatus), tone: 'gray' };
  if (parseStatus === 'parsing') {
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap' },
      spinner(), badge(m.label, m.tone));
  }
  if (parseStatus === 'failed') {
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      badge(m.label, m.tone),
      parseError ? h('span', { class: 'cell-sub', style: 'white-space:normal;color:var(--red);max-width:220px', title: parseError }, parseError) : null);
  }
  return badge(m.label, m.tone);
}

/* ---------- 共享动作（详情卡片与队列快捷入口同契约同守卫，设计 §9.2） ---------- */

/** 堆叠确认框（仅关闭自身；queueConfirmDlg 先例——公共 confirmDlg 的 closeAllModals
 *  会把底层队列弹框一并关闭，故摘要动作统一用 modal() 堆叠确认） */
function digestConfirm(opts) {
  const mm = modal({
    title: opts.title || '确认操作', width: 440,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' }, opts.text),
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, '取消'),
      h('button', { class: 'btn ' + (opts.danger ? 'danger' : 'primary'), onclick: () => { mm.close(); opts.onOk && opts.onOk(); } },
        opts.okText || '确定'),
    ],
  });
}

/** 重新解析（原地重试/刷新；developer + 条目非 sent，后端实时裁决 422 中文透传） */
function digestReparseAction(idOrCode, after) {
  API.reparseDigest(idOrCode)
    .then(() => { toast('已发起重新解析，完成后自动更新', 'green'); if (after) after(); })
    .catch(e => toast('重新解析失败：' + e.message, 'red'));
}

/** 按原始资料继续（仅 failed；显式二次确认 + 后端审计留痕，设计 D6/S4） */
function digestContinueOriginalAction(idOrCode, after) {
  digestConfirm({
    title: '按原始资料继续', danger: true, okText: '确认继续',
    text: '将不携带设计摘要派发，原始资料照常下发；此操作留痕。确认继续？',
    onOk: () => {
      API.continueDigestOriginal(idOrCode)
        .then(() => { toast('已按原始资料继续（操作已留痕）', 'green'); if (after) after(); })
        .catch(e => toast('操作失败：' + e.message, 'red'));
    },
  });
}

/* ==================== ZIP 入口选择弹窗（设计 §9.3） ==================== */

/** 多入口候选单选 radio + 确定 → POST digest/entry；取消不写选择。
 *  候选来自最近解析 sources；无候选提示「资料中无 HTML 入口」。
 *  failed 且原因=入口未选时后端自动触发重新解析（§6.1）。 */
function openDigestEntryModal(req, digest, after) {
  const candidates = digest.entryCandidates || [];
  if (!candidates.length) { toast('资料中无 HTML 入口', 'amber'); return; }
  let picked = (digest.entryPath && candidates.indexOf(digest.entryPath) >= 0) ? digest.entryPath : candidates[0];
  const list = h('div', { role: 'radiogroup', 'aria-label': 'ZIP 入口候选', style: 'display:flex;flex-direction:column;gap:6px' },
    candidates.map(path => {
      const radio = h('input', { type: 'radio', name: 'digest-entry-pick', value: path, checked: path === picked ? '' : null });
      radio.addEventListener('change', () => { if (radio.checked) picked = path; });
      return h('label', {
        style: 'display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;cursor:pointer;font-size:13px',
      }, radio, h('span', { class: 'mono', style: 'word-break:break-all' }, path));
    }));
  const mm = modal({
    title: '选择 ZIP 入口 · ' + req.id, width: 520,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:10px' },
        '资料包含多个 HTML 入口，派发前需指定一个作为解析入口（包内相对路径）。'),
      list,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, '取消'),
      h('button', { class: 'btn primary', onclick: () => {
        mm.close();
        API.setDigestEntry(req.id, picked)
          .then(() => {
            toast('入口已选择为 ' + picked + (digest.parseStatus === 'failed' ? '，已自动触发重新解析' : '，重新解析后生效'), 'green');
            if (after) after();
          })
          .catch(e => toast('入口选择失败：' + e.message, 'red'));
      } }, icon('check', 14), '确定'),
    ],
  });
}

/* ==================== 图片标注编辑弹窗（设计 §9.1.4） ==================== */

/** 行内 [标注] → modal：主题/视口/倍率/状态 → PATCH annotations；
 *  预填 digest.annotations 同 assetName 行；提示「标注将在重新解析后生效于派发」。 */
function openDigestAnnotationModal(req, digest, img, after) {
  const cur = (digest.annotations || []).find(a => a.assetName === img.name) || {};
  const themeIn = input({ value: cur.theme || '', placeholder: '如 light / dark / 自定义标签' });
  const viewportIn = input({ value: cur.viewport || '', placeholder: '如 375x812 / desktop' });
  const scaleIn = input({ value: cur.scale || '', placeholder: '如 1x / 2x / 3x' });
  const stateIn = input({ value: cur.state || '', placeholder: '如 默认态 / 加载态 / 空态' });
  const mm = modal({
    title: '图片标注 · ' + img.name, width: 480,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:10px' },
        '补充该图片的主题/视口/倍率/状态（至少一项）。标注将在重新解析后生效于派发。'),
      field({ label: '主题', control: themeIn }),
      field({ label: '视口', control: viewportIn }),
      field({ label: '倍率', control: scaleIn }),
      field({ label: '状态', control: stateIn }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, '取消'),
      h('button', { class: 'btn primary', onclick: () => {
        const body = { assetName: img.name };
        const theme = themeIn.value.trim(), viewport = viewportIn.value.trim(),
          scale = scaleIn.value.trim(), state = stateIn.value.trim();
        if (theme) body.theme = theme;
        if (viewport) body.viewport = viewport;
        if (scale) body.scale = scale;
        if (state) body.state = state;
        if (Object.keys(body).length < 2) { toast('请至少填写一项标注', 'red'); return; }
        mm.close();
        API.patchDigestAnnotations(req.id, body)
          .then(() => { toast('标注已保存，重新解析后生效于派发', 'green'); if (after) after(); })
          .catch(e => toast('标注保存失败：' + e.message, 'red'));
      } }, '保存标注'),
    ],
  });
  setTimeout(() => themeIn.focus(), 50);
}

/* ==================== 成员级读取回执矩阵（设计 §9.1.5） ==================== */

/** 单成员行：角色徽标 + 成员名 + subTaskId + 四态徽标 + 哈希校验标记 + 读取时间 + 证据可展开。
 *  状态以各成员本人回传为准（服务端 sha256_match 复算，不信任自报）。 */
function digestMemberRow(m) {
  const role = DIGEST_ROLE_META[m.role] || { label: String(m.role || '其他'), tone: 'gray' };
  const st = DIGEST_READ_STATE_META[m.state] || { label: String(m.state || '未知'), tone: 'gray' };
  const marks = [];
  if (m.state === 'read') {
    if (m.sha256Match === false) {
      marks.push(h('span', { style: 'color:var(--red);font-size:12px;display:inline-flex;align-items:center;gap:4px', title: '服务端复算：实际内容哈希与 digest.json 基准不符' }, icon('hd-warning', 16), '哈希不符'));
    } else if (m.sha256Match === true) {
      marks.push(h('span', { style: 'color:var(--green);font-size:12px' }, '校验一致 ✓'));
    }
  }
  if (m.state === 'failed' && m.reason) {
    marks.push(h('span', { class: 'da-err', style: 'flex-basis:auto;max-width:340px', title: m.reason }, m.reason));
  }
  return h('div', { class: 'da-read-row' },
    badge(role.label, role.tone),
    h('span', { class: 'da-name', style: 'flex:none;max-width:160px', title: m.memberId || '' },
      m.memberName || (m.state === 'unassigned' ? '（缺席角色）' : '—')),
    m.subTaskId ? copyChip(m.subTaskId) : null,
    badge(st.label, st.tone),
    ...marks,
    m.readAt ? h('span', { class: 'dim mono', style: 'font-size:11.5px' }, fmtReqTime(m.readAt)) : null,
    m.evidence
      ? h('details', { style: 'flex-basis:100%' },
          h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' }, '读取证据'),
          h('div', { class: 'da-evidence' }, m.evidence))
      : null);
}

/** 成员读取情况渲染（按团队执行逐块；初始渲染与轮询原地刷新共用，纯文本渲染禁 innerHTML）。
 *  每块：taskId + attempt + 解析版本徽标；角色 × 成员矩阵行（期望收件角色表为基准左联）。 */
function renderDigestReads(digest) {
  const reads = (digest && digest.reads) || [];
  if (!reads.length) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' },
      '暂无携带设计摘要的团队派发记录；派发后此处展示 TL/设计/前端/QA 各成员的实际读取情况。');
  }
  return h('div', null,
    h('div', { class: 'hint', style: 'margin-bottom:6px;display:flex;align-items:center;gap:6px' },
      icon('hd-receipt', 16),
      '发送成功 ≠ 读取成功；TL 读取不替代成员回执；状态以各成员本人回传为准。'),
    reads.map(rd => h('div', { class: 'da-read-block' },
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px' },
        badge('团队执行', 'purple'),
        copyChip(rd.taskId),
        h('span', { class: 'dim', style: 'font-size:12px' }, '第 ' + rd.attempt + ' 次'),
        h('span', { class: 'dim', style: 'font-size:12px' }, '发送于 ' + fmtReqTime(rd.sentAt)),
        badge('解析版本 ID ' + rd.digestVersionId, 'cyan')),
      (rd.members || []).map(m => digestMemberRow(m)))));
}

/* ==================== 结构化结果查看器（设计 §9.1.3） ==================== */

/** 颜色值小色块（仅展示，纯 CSS 背景；非颜色值返回 null） */
function digestColorSwatch(value) {
  const s = String(value || '').trim();
  if (!/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(s)
    && !/^(rgb|rgba|hsl|hsla)\(/.test(s)) return null;
  return h('span', { 'aria-hidden': 'true', style: 'display:inline-block;width:12px;height:12px;border-radius:3px;border:1px solid var(--line2);background:' + s + ';flex:none' });
}
/** 令牌/变量值单元格：色块 + mono 文本（纯文本渲染） */
function digestValueCell(value) {
  return h('span', { style: 'display:inline-flex;align-items:center;gap:6px' },
    digestColorSwatch(value), h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, String(value ?? '—')));
}
/** 来源定位单元格：文件 + 行号/选择器/键路径（冲突两侧来源定位到文件，验收 1） */
function digestSourceLines(sources, extraKey) {
  return h('div', { style: 'display:flex;flex-direction:column;gap:3px' },
    (sources || []).map(s => h('span', { style: 'font-size:12px;line-height:1.5' },
      h('span', { class: 'mono', style: 'word-break:break-all' }, s.file || '—'),
      digestColorSwatch(s.value),
      h('span', { class: 'mono', style: 'margin-left:4px' }, String(s.value ?? '')),
      s[extraKey] ? h('span', { class: 'dim', style: 'margin-left:4px' }, '（' + s[extraKey] + '）') : null)));
}
/** 告警列表（code 中文标签 + file + detail，纯文本；详情卡片与查看器共用） */
function digestWarningList(warnings) {
  const list = warnings || [];
  if (!list.length) return h('div', { class: 'dim', style: 'font-size:12.5px' }, '无告警');
  return h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
    list.map(w => h('div', { style: 'display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap;font-size:12.5px;line-height:1.6' },
      h('span', { style: 'color:var(--amber);display:inline-flex;line-height:0;flex:none', title: '告警' }, icon('hd-warning', 16)),
      badge(DIGEST_WARNING_LABEL[w.code] || String(w.code || '告警'), 'amber'),
      w.file ? h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, w.file) : null,
      h('span', { style: 'color:var(--ink2);word-break:break-all' }, String(w.detail || '')))));
}

/** 内嵌样式声明渲染（decls 形态防御：数组 [{prop,value}] / 对象 / 字符串均纯文本展开） */
function digestDeclsText(decls) {
  if (Array.isArray(decls)) {
    return decls.map(d => (d && typeof d === 'object')
      ? String(d.prop || d.name || '') + ': ' + String(d.value ?? '') : String(d)).join('; ');
  }
  if (decls && typeof decls === 'object') {
    return Object.entries(decls).map(([k, v]) => k + ': ' + String(v)).join('; ');
  }
  return String(decls ?? '');
}

/** TAB 1：可确认事实（全部带来源文件；推断不作为事实，设计 D10） */
function digestFactsTab(result) {
  const facts = result.facts || [];
  return h('div', null,
    h('div', { class: 'hint', style: 'margin-bottom:8px' },
      '以下事实均来自静态解析并标注来源文件与行号；JS 动态生成的内容不在其中（见页面覆盖标注）。'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '类别', w: '90px' }, { label: '值' }, { label: '来源文件' }, { label: '行号', w: '56px' }],
      rows: facts, empty: '暂无可确认事实',
      render: f => [
        badge(DIGEST_FACT_KIND_LABEL[f.kind] || String(f.kind || '事实'), 'gray'),
        h('span', { style: 'font-size:12.5px;word-break:break-all' }, String(f.value ?? '')),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, f.file || '—'),
        h('span', { class: 'mono', style: 'font-size:12px' }, f.line != null ? String(f.line) : '—'),
      ],
    })));
}

/** TAB 2：页面（标题/层次/导航/表单/控件/状态/内嵌样式；coverage=js-dynamic 显 amber 告警） */
function digestPagesTab(result) {
  const pages = result.pages || [];
  if (!pages.length) return emptyState('未解析到 HTML 页面');
  return h('div', { style: 'display:flex;flex-direction:column;gap:10px' },
    pages.map((p, idx) => {
      const dynamic = p.coverage === 'js-dynamic';
      const sec = (title, items) => (!items || !items.length) ? null : h('div', { style: 'margin-top:10px' },
        h('div', { class: 'fm-sec', style: 'margin-top:0' }, title), ...items);
      return h('details', idx === 0 ? { open: '' } : null,
        h('summary', { style: 'cursor:pointer;display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px;padding:4px 0' },
          h('span', { class: 'mono', style: 'word-break:break-all' }, p.file || '—'),
          h('strong', null, String(p.title || '（无标题）')),
          dynamic ? badge('动态结构未覆盖', 'amber') : badge('静态解析', 'green')),
        h('div', { style: 'padding:6px 0 2px 14px' },
          dynamic ? h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.6;margin-bottom:6px' },
            '检测到运行时脚本（JS 动态页面）：静态解析覆盖不足，动态生成的结构未覆盖；原文件保留可下载，内嵌样式与可确认事实照常提取。') : null,
          sec('层次标题', (p.headings || []).map(x => h('div', { style: 'font-size:12.5px;padding:1px 0' },
            h('span', { class: 'mono dim', style: 'margin-right:6px' }, 'H' + x.level), String(x.text || ''),
            x.line != null ? h('span', { class: 'dim', style: 'margin-left:6px;font-size:11.5px' }, '第 ' + x.line + ' 行') : null))),
          sec('导航', (p.nav || []).map(n => h('span', { class: 'bdg t-gray', style: 'margin:0 6px 4px 0;font-size:11.5px' },
            String(n.text || '') + (n.href ? ' → ' + n.href : '') + (n.external ? '（外部）' : '')))),
          sec('表单与控件', (p.forms || []).map(f => h('div', { style: 'margin-bottom:8px' },
            h('div', { class: 'hint', style: 'margin-bottom:4px' }, 'action：' + String(f.action || '—') + ' · method：' + String(f.method || '—')),
            h('div', { class: 'ds-tbl-wrap' }, table({
              cols: [{ label: '标签', w: '70px' }, { label: '类型', w: '90px' }, { label: '名称' }, { label: '状态', w: '110px' }, { label: '行号', w: '56px' }],
              rows: f.controls || [], empty: '无控件',
              render: c => [
                h('span', { class: 'mono', style: 'font-size:12px' }, String(c.tag || '')),
                h('span', { style: 'font-size:12px' }, String(c.type || '—')),
                h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, String(c.name || '—')),
                c.state ? badge(String(c.state), 'amber') : h('span', { class: 'dim' }, '—'),
                h('span', { class: 'mono', style: 'font-size:12px' }, c.line != null ? String(c.line) : '—'),
              ],
            }))))),
          sec('可识别状态', (p.states || []).map(s => h('div', { style: 'font-size:12.5px;padding:1px 0' },
            h('span', { class: 'mono' }, String(s.selector || '')),
            h('span', { class: 'dim', style: 'margin:0 6px' }, s.kind === 'attr' ? '属性' : '类名提示'),
            String(s.value || ''),
            s.line != null ? h('span', { class: 'dim', style: 'margin-left:6px;font-size:11.5px' }, '第 ' + s.line + ' 行') : null))),
          sec('内嵌样式', (p.inlineStyles || []).map(s => h('div', { style: 'font-size:12.5px;padding:1px 0;word-break:break-all' },
            h('span', { class: 'mono' }, String(s.selector || '')),
            h('span', { style: 'margin-left:6px' }, digestDeclsText(s.decls)),
            s.line != null ? h('span', { class: 'dim', style: 'margin-left:6px;font-size:11.5px' }, '第 ' + s.line + ' 行') : null))),
          sec('页面图片引用', (p.images || []).map(im => h('div', { style: 'font-size:12.5px;padding:1px 0' },
            h('span', { class: 'mono', style: 'word-break:break-all' }, String(im.src || '')),
            im.width != null && im.height != null ? h('span', { class: 'mono', style: 'margin-left:6px' }, im.width + '×' + im.height) : null,
            im.alt ? h('span', { class: 'dim', style: 'margin-left:6px' }, 'alt：' + im.alt) : null))),
          (p.warnings || []).length ? sec('页面告警', [digestWarningList(p.warnings)]) : null));
    }));
}

/** TAB 3：样式（文件/变量/引用关系/明暗主题/媒体查询） */
function digestStylesTab(result) {
  const st = result.styles || {};
  const themes = st.themes || {};
  const themeTable = (label, rows) => h('div', { style: 'flex:1;min-width:240px' },
    h('div', { class: 'fm-sec' }, label),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '变量' }, { label: '值' }, { label: '来源文件' }],
      rows: rows || [], empty: '无',
      render: v => [
        h('span', { class: 'mono', style: 'font-size:12px' }, String(v.name || '')),
        digestValueCell(v.value),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, v.file || '—'),
      ],
    })));
  return h('div', null,
    h('div', { class: 'fm-sec' }, '样式文件'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '文件' }, { label: '规则数', w: '70px' }, { label: '声明数', w: '70px' }],
      rows: st.files || [], empty: '未解析到 CSS 文件',
      render: f => [
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, f.file || '—'),
        h('span', { class: 'mono', style: 'font-size:12px' }, String(f.ruleCount ?? '—')),
        h('span', { class: 'mono', style: 'font-size:12px' }, String(f.declCount ?? '—')),
      ],
    })),
    h('div', { class: 'fm-sec' }, 'CSS 变量'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '变量' }, { label: '值' }, { label: '来源文件' }, { label: '选择器', w: '110px' }, { label: '行号', w: '56px' }],
      rows: st.variables || [], empty: '未解析到 CSS 变量',
      render: v => [
        h('span', { class: 'mono', style: 'font-size:12px' }, String(v.name || '')),
        digestValueCell(v.value),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, v.file || '—'),
        h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, String(v.selector || '—')),
        h('span', { class: 'mono', style: 'font-size:12px' }, v.line != null ? String(v.line) : '—'),
      ],
    })),
    h('div', { class: 'fm-sec' }, '引用关系（var(--x)）'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '引用位置（文件 · 选择器）' }, { label: '目标变量' }, { label: '解析结果', w: '90px' }],
      rows: st.references || [], empty: '无 var() 引用',
      render: r => [
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' },
          ((r.from && r.from.file) || '—') + (r.from && r.from.selector ? ' · ' + r.from.selector : '')),
        h('span', { class: 'mono', style: 'font-size:12px' }, String(r.to || '')),
        r.resolved ? badge('已定义', 'green') : badge('未定义', 'red'),
      ],
    })),
    h('div', { class: 'fm-sec' }, '明暗主题'),
    h('div', { style: 'display:flex;gap:14px;flex-wrap:wrap' },
      themeTable('亮色（light）', themes.light),
      themeTable('暗色（dark）', themes.dark)),
    h('div', { class: 'fm-sec' }, '媒体查询'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '条件' }, { label: '来源文件' }, { label: '规则数', w: '70px' }],
      rows: st.mediaQueries || [], empty: '无媒体查询',
      render: mq => [
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, String(mq.condition || '')),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, mq.file || '—'),
        h('span', { class: 'mono', style: 'font-size:12px' }, String(mq.ruleCount ?? '—')),
      ],
    })));
}

/** TAB 4：令牌（页面侧 / 规范侧；冲突明细在「冲突与缺失」TAB） */
function digestTokensTab(result) {
  const tk = result.tokens || {};
  const tokenTable = (label, rows) => h('div', null,
    h('div', { class: 'fm-sec' }, label),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '令牌' }, { label: '值' }, { label: '来源文件' }],
      rows: rows || [], empty: '无',
      render: t => [
        h('span', { class: 'mono', style: 'font-size:12px' }, String(t.name || '')),
        digestValueCell(t.value),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, t.file || '—'),
      ],
    })));
  const conflicts = tk.conflicts || [];
  return h('div', null,
    conflicts.length
      ? h('div', { style: 'color:var(--amber);font-size:12.5px;margin-bottom:8px' },
          '同名令牌值冲突 ' + conflicts.length + ' 处——两侧来源详见「冲突与缺失」TAB。')
      : h('div', { class: 'hint', style: 'margin-bottom:8px' }, '未发现同名令牌值冲突。'),
    tokenTable('页面侧令牌（内嵌样式 + 本地/包内 CSS）', tk.page),
    tokenTable('规范侧令牌（设计规范 JSON 键 + CSS 变量）', tk.spec));
}

/** TAB 5：图片（宽高/用途/关联页面/标注 + 行内 [标注]）与 SVG 静态结构 */
function digestImagesTab(result, req, digest, after) {
  const images = result.images || [];
  const svgs = result.svg || [];
  const canDevelop = canDevelopProject(projectOfReq(req));
  const annoOf = name => {
    const a = (digest.annotations || []).find(x => x.assetName === name);
    return a || null;
  };
  const annoText = a => a
    ? [a.theme, a.viewport, a.scale, a.state].filter(Boolean).join(' · ')
    : '';
  return h('div', null,
    h('div', { class: 'fm-sec' }, '图片（尺寸来自文件头静态解析，不解码不渲染）'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '名称' }, { label: '宽高', w: '90px' }, { label: '用途', w: '70px' }, { label: '关联页面' }, { label: '标注' }, canDevelop ? { label: '操作', w: '70px' } : null].filter(Boolean),
      rows: images, empty: '未解析到图片',
      render: im => {
        const a = annoOf(im.name) || im.annotations || null;
        const cells = [
          h('span', { class: 'da-name', style: 'max-width:180px', title: im.name }, im.name),
          h('span', { class: 'mono', style: 'font-size:12px' }, (im.width != null && im.height != null) ? im.width + '×' + im.height : '—'),
          badge(assetPurposeLabel(im.purpose), 'gray'),
          h('span', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, (im.refs || []).join('、') || '—'),
          h('span', { style: 'font-size:12px', title: a ? ('标注人 ' + (a.updatedBy || '—') + ' · ' + fmtReqTime(a.updatedAt)) : '' },
            annoText(a) || h('span', { class: 'dim' }, '未标注')),
        ];
        if (canDevelop) {
          cells.push(h('button', { class: 'btn sm', type: 'button', title: '补充主题/视口/倍率/状态（重新解析后生效于派发）',
            onclick: () => openDigestAnnotationModal(req, digest, im, after) }, '标注'));
        }
        return cells;
      },
    })),
    h('div', { class: 'fm-sec' }, 'SVG 静态结构（只读，不渲染不执行）'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '文件' }, { label: '宽高', w: '90px' }, { label: 'viewBox', w: '120px' }, { label: '形状数', w: '64px' }, { label: '文本内容' }, { label: '色值' }],
      rows: svgs, empty: '未解析到 SVG',
      render: s => [
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, s.file || '—'),
        h('span', { class: 'mono', style: 'font-size:12px' }, (s.width != null && s.height != null) ? s.width + '×' + s.height : '—'),
        h('span', { class: 'mono', style: 'font-size:11.5px' }, String(s.viewBox || '—')),
        h('span', { class: 'mono', style: 'font-size:12px' }, String(s.shapeCount ?? '—')),
        h('span', { style: 'font-size:12px;word-break:break-all' }, (s.texts || []).join('、') || '—'),
        h('span', { style: 'display:inline-flex;gap:4px;flex-wrap:wrap;align-items:center' },
          (s.colors || []).map(c => h('span', { style: 'display:inline-flex;align-items:center;gap:3px' },
            digestColorSwatch(c), h('span', { class: 'mono', style: 'font-size:11px' }, String(c))))),
      ],
    })));
}

/** TAB 6：冲突与缺失（令牌冲突两侧来源定位到文件 + 缺失引用提示 + 告警，验收 1/2） */
function digestConflictsTab(result) {
  const conflicts = (result.tokens && result.tokens.conflicts) || [];
  const missing = result.missing || [];
  return h('div', null,
    h('div', { class: 'fm-sec' }, '同名令牌冲突（两侧来源均定位到文件）'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '令牌', w: '150px' }, { label: '页面来源（文件 · 值 · 选择器）' }, { label: '规范来源（文件 · 值 · 键路径）' }],
      rows: conflicts, empty: '未发现同名令牌冲突',
      render: c => [
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, String(c.name || '')),
        digestSourceLines(c.pageSources, 'selector'),
        digestSourceLines(c.specSources, 'keyPath'),
      ],
    })),
    h('div', { class: 'fm-sec' }, '缺失引用（var 未定义 / link / @import / img 包内缺失）'),
    h('div', { class: 'ds-tbl-wrap' }, table({
      cols: [{ label: '类别', w: '110px' }, { label: '名称' }, { label: '来源文件' }, { label: '行号', w: '56px' }],
      rows: missing, empty: '无缺失引用',
      render: m => [
        badge(DIGEST_MISSING_KIND_LABEL[m.kind] || String(m.kind || '引用'), 'amber'),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, String(m.name || '')),
        h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, m.fromFile || '—'),
        h('span', { class: 'mono', style: 'font-size:12px' }, m.line != null ? String(m.line) : '—'),
      ],
    })),
    h('div', { class: 'fm-sec' }, '告警'),
    digestWarningList(result.warnings));
}

/** 结构化结果查看器：拉 GET …/digest/versions/:id 一次，TAB 切换本地渲染（不重复请求）。
 *  一切纯文本渲染禁 innerHTML；产物下载永远 attachment（设计 §7.6/S6）。 */
function openDigestViewer(req, digest, after) {
  const v = digest.version;
  if (!v) { toast('暂无解析版本，解析完成后可查看结构化结果', 'amber'); return; }
  const TABS = [
    ['facts', '可确认事实'], ['pages', '页面'], ['styles', '样式'],
    ['tokens', '令牌'], ['images', '图片'], ['conflicts', '冲突与缺失'],
  ];
  let result = null;
  let loading = true;
  let loadError = '';
  let tab = 'facts';
  const summaryHost = h('div');
  const tabBar = h('div', { role: 'tablist', 'aria-label': '结构化结果分类', style: 'display:flex;gap:6px;flex-wrap:wrap;margin:10px 0' });
  const bodyHost = h('div');

  function renderAll() {
    summaryHost.replaceChildren();
    if (v.summary) {
      summaryHost.append(h('div', { style: 'font-size:13px;line-height:1.7;color:var(--ink2);white-space:pre-wrap;word-break:break-word;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg1)' }, v.summary));
    }
    tabBar.replaceChildren(...TABS.map(([key, label]) => {
      const active = key === tab;
      const counts = result ? {
        facts: (result.facts || []).length,
        pages: (result.pages || []).length,
        conflicts: ((result.tokens && result.tokens.conflicts) || []).length + (result.missing || []).length,
      } : {};
      const n = counts[key];
      return h('button', {
        class: 'btn sm' + (active ? ' primary' : ' ghost'), type: 'button', role: 'tab',
        'aria-selected': String(active), tabindex: active ? '0' : '-1',
        onclick: () => { tab = key; renderAll(); },
      }, label + (n != null ? '（' + n + '）' : ''));
    }));
    bodyHost.replaceChildren();
    if (loading) {
      bodyHost.append(h('div', { class: 'hint', style: 'display:flex;gap:8px;align-items:center;padding:14px 0' }, spinner(), '结构化结果加载中…'));
      return;
    }
    if (loadError) {
      bodyHost.append(
        h('div', { class: 'hint', style: 'color:var(--amber)' }, '结构化结果加载失败：' + loadError),
        h('button', { class: 'btn sm', type: 'button', style: 'margin-top:8px', onclick: load }, icon('refresh', 13), '重试'));
      return;
    }
    const r = result || {};
    if (tab === 'facts') bodyHost.append(digestFactsTab(r));
    else if (tab === 'pages') bodyHost.append(digestPagesTab(r));
    else if (tab === 'styles') bodyHost.append(digestStylesTab(r));
    else if (tab === 'tokens') bodyHost.append(digestTokensTab(r));
    else if (tab === 'images') bodyHost.append(digestImagesTab(r, req, digest, after));
    else bodyHost.append(digestConflictsTab(r));
  }
  function load() {
    loading = true; loadError = ''; renderAll();
    API.getDigestVersion(req.id, v.id)
      .then(r => {
        if (!mm.overlay.isConnected) return;
        const ver = (r && r.version) || r || {};
        result = ver.result || {};
        loading = false; renderAll();
      })
      .catch(e => {
        if (!mm.overlay.isConnected) return;
        loading = false; loadError = e.message || '加载失败'; renderAll();
      });
  }
  const mm = modal({
    title: '设计摘要 · 结构化结果（v' + v.version + ' · 版本 ID ' + v.id + ' · ' + (v.parserVersion || '—') + '）',
    width: 920,
    body: [summaryHost, tabBar, bodyHost],
    footer: [
      h('button', { class: 'btn sm', type: 'button', title: '下载摘要 Markdown（受控产物，attachment）',
        onclick: () => digestDownloadFile(req, v.id, 'digest.md') }, icon('hd-download', 16), '下载 digest.md'),
      h('button', { class: 'btn sm', type: 'button', title: '下载结构化结果 JSON（受控产物，attachment）',
        onclick: () => digestDownloadFile(req, v.id, 'digest.json') }, icon('hd-download', 16), '下载 digest.json'),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn', onclick: () => mm.close() }, '关闭'),
    ],
  });
  renderAll();
  load();
}

/* ==================== 需求详情「设计摘要」卡片（设计 §9.1） ==================== */

/** 仅 digest != null 时渲染（无资料/未解析需求详情页零变化，设计 §12.2）。
 *  挂载点：designSystemDetailPanel 之后（views-overview.js）；
 *  宿主 #req-digest-card 由既有 team-task 轮询节奏原地刷新（解析状态/回执随详情 DTO 推进，不新增定时器）。 */
function designDigestDetailPanel(req, digest) {
  if (!digest) return null;
  const canDevelop = canDevelopProject(projectOfReq(req));
  const v = digest.version || null;
  const st = digest.parseStatus || 'none';
  const meta = DIGEST_PARSE_META[st] || { label: String(st), tone: 'gray' };
  const counts = digest.counts || {};
  const warnings = digest.warnings || [];
  const sources = (v && v.sources) || {};
  const manifest = sources.manifest || null;
  const ds = sources.designSystem || null;

  /* ---------- 头部状态行 ---------- */
  const stateBar = h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px' },
    st === 'parsing'
      ? h('span', { style: 'display:inline-flex;align-items:center;gap:6px' }, spinner(), badge(meta.label, meta.tone))
      : badge(meta.label, meta.tone),
    v ? badge('v' + v.version + (v.status === 'partial' ? ' · 部分成功' : ''), v.status === 'partial' ? 'amber' : 'cyan') : null,
    v ? h('span', { class: 'hint', style: 'flex:none' }, '版本 ID') : null,
    v ? copyChip(String(v.id)) : null,
    v ? h('span', { class: 'mono dim', style: 'font-size:11.5px' }, '解析器 ' + (v.parserVersion || '—')) : null,
    v ? h('span', { class: 'dim', style: 'font-size:12px' }, fmtReqTime(v.createdAt) + ' by ' + (v.createdBy || '—')) : null,
    v && counts.pages != null
      ? h('span', { class: 'dim', style: 'font-size:12px' },
          '页面 ' + counts.pages + ' · 样式 ' + counts.styles + ' · 图片 ' + counts.images
          + ' · 冲突 ' + counts.conflicts + ' · 缺失 ' + counts.missing)
      : null);

  /* ---------- 失败/入口/跳过/继续 提示与动作 ---------- */
  const noticeBar = [];
  if (st === 'failed') {
    noticeBar.push(h('div', {
      style: 'border:1px solid rgba(237,106,111,.35);background:rgba(237,106,111,.07);border-radius:8px;padding:10px 12px;margin-bottom:10px',
    },
      h('div', { style: 'color:var(--red);font-size:13px;font-weight:600;margin-bottom:4px' }, '解析失败（原因保留，可恢复）'),
      h('div', { style: 'font-size:12.5px;line-height:1.6;word-break:break-all' }, digest.parseError || '未知原因'),
      h('div', { style: 'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap' },
        canDevelop && digest.canReparse
          ? h('button', { class: 'btn sm primary', type: 'button', title: '原地重试解析（输入未变时复用既有版本，不产生新版本）',
              onclick: () => digestReparseAction(req.id, () => render()) }, icon('hd-parse', 16), '重新解析')
          : null,
        canDevelop && digest.canContinueOriginal
          ? h('button', { class: 'btn sm danger', type: 'button', title: '显式确认后按原始资料继续派发（留痕）',
              onclick: () => digestContinueOriginalAction(req.id, () => render()) }, '按原始资料继续')
          : null)));
  }
  if (digest.entryRequired) {
    noticeBar.push(h('div', {
      style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;border:1px solid rgba(233,181,76,.28);background:rgba(233,181,76,.09);border-radius:8px;padding:10px 12px;margin-bottom:10px',
    },
      h('span', { style: 'color:var(--amber);font-size:12.5px' }, '资料包含多个 HTML 入口，需指定解析入口后才能继续。'),
      canDevelop
        ? h('button', { class: 'btn sm primary', type: 'button', onclick: () => openDigestEntryModal(req, digest, () => render()) }, '选择 ZIP 入口')
        : null));
  }
  if (st === 'bypassed') {
    noticeBar.push(h('div', { class: 'hint', style: 'margin-bottom:10px' },
      '已按原始资料继续：派发不携带设计摘要，原始资料照常下发（操作已留痕）。'));
  }
  if (st === 'skipped') {
    noticeBar.push(h('div', { class: 'hint', style: 'margin-bottom:10px' },
      '该需求无设计资料/规范，解析跳过；派发内容与现状一致。'));
  }
  if (st === 'parsing') {
    noticeBar.push(h('div', { class: 'hint', style: 'margin-bottom:10px' },
      '解析进行中：完成后自动固定版本再派发；本页随既有刷新节奏更新状态。'));
  }
  if (st === 'partial') {
    noticeBar.push(h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:10px' },
      '部分输入解析失败：可确认部分已固定版本，告警随派发正文下发（见下方告警面板）。'));
  }

  /* ---------- 来源文件表（version.sources：清单 items + 规范版本 + 入口路径） ---------- */
  const sourceBlock = v ? h('div', null,
    h('div', { class: 'fm-sec' }, '来源与版本'),
    h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:6px' },
      manifest ? badge('设计资料清单 ' + manifest.id + ' · v' + manifest.version, 'purple') : null,
      ds ? badge('设计规范 ' + (ds.versionLabel || '版本 ' + ds.versionId), 'cyan') : null,
      digest.entryPath
        ? h('span', { class: 'hint' }, 'ZIP 入口：', h('span', { class: 'mono' }, digest.entryPath))
        : null),
    manifest && (manifest.items || []).length
      ? h('div', { class: 'ds-tbl-wrap' }, table({
          cols: [{ label: '名称' }, { label: '用途', w: '70px' }, { label: '版本', w: '56px' }, { label: 'SHA-256', w: '120px' }],
          rows: manifest.items, empty: '清单为空',
          render: it => [
            h('span', { class: 'da-name', style: 'max-width:220px', title: it.fileName || it.name }, it.name),
            badge(assetPurposeLabel(it.purpose), 'gray'),
            h('span', { class: 'mono', style: 'font-size:12px' }, 'v' + it.version),
            digestShaChip(it.sha256),
          ],
        }))
      : null) : null;

  /* ---------- 告警面板（result.warnings 透传 ≤50 条，纯文本） ---------- */
  const warningBlock = warnings.length ? h('div', null,
    h('div', { class: 'fm-sec' }, '告警（' + warnings.length + '）'),
    digestWarningList(warnings)) : null;

  /* ---------- 摘要文本 ---------- */
  const summaryBlock = v && v.summary
    ? h('div', { style: 'font-size:13px;line-height:1.7;color:var(--ink2);white-space:pre-wrap;word-break:break-word;margin-top:8px' }, v.summary)
    : null;

  /* ---------- 头部动作（查看/重新解析入口守卫镜像，后端实时裁决为权威） ----------
     下载 digest.md/digest.json 收敛在查看器 footer（避免头部按钮过多挤压标题，P1 自查修复） */
  const actions = [];
  if (v) {
    actions.push(h('button', { class: 'btn sm', type: 'button', title: '查看结构化结果（页面/样式/令牌/图片/冲突与缺失）与下载产物',
      onclick: () => openDigestViewer(req, digest, () => render()) }, icon('hd-parse', 16), '查看结构化结果'));
  }
  if (canDevelop && digest.canReparse && st !== 'failed') {
    actions.push(h('button', { class: 'btn sm', type: 'button', title: '重新解析（原地刷新；已派发条目不可重新解析）',
      onclick: () => digestReparseAction(req.id, () => render()) }, icon('hd-parse', 16), '重新解析'));
  }

  return panel({
    // 标题 nowrap + flex:none 防头部 actions 挤压竖排（panel-h flex 布局，P1 自查修复）
    title: h('span', { style: 'white-space:nowrap;flex:none' }, '设计摘要'),
    class: 'mt',
    sub: '同版分发 · 成员回执',
    actions,
    body: [
      h('div', { class: 'hint', style: 'margin-bottom:8px' },
        '解析内容仅作设计参考，不覆盖业务指令、权限和验收标准；原始需求与 AI 增强需求保留不变。'),
      stateBar,
      ...noticeBar,
      sourceBlock,
      summaryBlock,
      warningBlock,
      h('div', { style: 'margin-top:12px;font-size:13px;color:var(--ink2);font-weight:500' }, '成员读取情况'),
      h('div', { id: 'req-digest-reads' }, renderDigestReads(digest)),
    ],
  });
}
