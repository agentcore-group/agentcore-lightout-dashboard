/* ============================================================
   视图：单兵任务交互回放弹窗（REQ-2026-1781）
   唯一契约：docs/design/2026-12-28-req-2026-1781-solo-agent-transcript.md §2.8–§2.10
   - 数据源：GET /api/agent-tasks/:id（请求 prompt / 回复 resultText）+ GET /api/agent-tasks/:id/events（AG-UI 过程事件）；
     历史任务无过程事件时仅展示请求与回复（显式空态，不造数）
   - 三段按信息真实流向排列：① 请求（dashboard → 智能体）② 执行过程（智能体 ↔ 工具/MCP）③ 回复（智能体 → dashboard）
   - 事件 → 条目归并由纯函数 atTranscriptItems 完成（零 DOM 依赖，node:test + vm 可测）；
     未知事件类型一律降级为「其它事件」行，不因 AgentCore 事件子集差异而报错
   - 运行中实时查看：PollHub 2.5s 增量轮询（?after=seq，view 作用域）+ ReqSeq 判序 + AbortController 取消；
     任务终态即停；弹窗关闭与 closeAllModals() 两条路径均清理（_hdOnRemove + onClose 双清）
   - 加载序：登记于 reqDetail / agent / dashboard / workflow bundle（scripts/hash-assets.mjs）；
     入口处以 typeof 守卫调用（1708 A1 范式），脚本缺失时入口按钮不渲染
   - 本文件内部函数一律 at 前缀，避免与其它视图文件的全局同名碰撞（views-agent.js 已有 taskStatusBadge）
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 纯函数：事件 → 条目 ---------- */

const AT_FILTERS = [
  { key: 'all', label: uiText('全部') },
  { key: 'text', label: uiText('文本') },
  { key: 'tool', label: uiText('工具调用') },
  { key: 'thinking', label: uiText('思考') },
  { key: 'other', label: uiText('其它') },
];

/** 单条事件的增量文本（已合并行取 delta；单条截断行取 preview） */
function atEventText(e) {
  const p = (e && e.payload) || {};
  if (p.hdTruncated === true) return String(p.preview || '');
  return typeof p.delta === 'string' ? p.delta : '';
}

/** 工具返回文本：AG-UI content 数组（text part 取 text，其余 JSON 化）/ 字符串 content / result / error 依次回落 */
function atContentText(p) {
  const c = p.content;
  if (Array.isArray(c)) {
    return c.map(x => {
      if (typeof x === 'string') return x;
      if (x && typeof x.text === 'string') return x.text;
      return x == null ? '' : JSON.stringify(x);
    }).join('\n');
  }
  if (typeof c === 'string') return c;
  if (p.result != null) return JSON.stringify(p.result);
  return p.error ? String(p.error) : '';
}

/** 工具调用是否失败：事件显式错误标记，或返回体为含错误语义的 JSON（{ok:false} / {isError:true} / error / success:false） */
function atToolFailed(payload, resultText) {
  if (!payload) return false;
  if (payload.isError === true || payload.error) return true;
  const t = String(resultText || '').trim();
  if (!(t[0] === '{' || t[0] === '[')) return false;
  try {
    const j = JSON.parse(t);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return false;
    return j.ok === false || j.isError === true || j.success === false || !!j.error;
  } catch (e) { return false; }
}

/** AG-UI 过程事件 → 回放条目（按到达顺序）。kind：run / step / text / thinking / tool / raw / overflow */
function atTranscriptItems(events) {
  const items = [];
  let n = 0;
  const nextKey = p => p + '-' + (++n);
  let text = null;
  let think = null;
  let lastTool = null;
  const tools = new Map();
  const payloadOf = e => (e && e.payload && typeof e.payload === 'object') ? e.payload : {};

  (Array.isArray(events) ? events : []).forEach(e => {
    const t = String((e && e.type) || '');
    const p = payloadOf(e);
    const truncated = !!(e && e.truncated);

    if (t === 'HD_OVERFLOW') {
      items.push({ kind: 'overflow', key: nextKey('ovf'), dropped: Number(p.dropped) || 0 });
      return;
    }
    if (t === 'RUN_STARTED') {
      items.push({ kind: 'run', key: nextKey('run'), phase: 'start', runId: p.runId || null, threadId: p.threadId || null, at: e.receivedAt || null });
      return;
    }
    if (t === 'RUN_FINISHED' || t === 'RUN_ERROR') {
      items.push({
        kind: 'run', key: nextKey('run'), phase: 'end', ok: t === 'RUN_FINISHED',
        outcome: (p.outcome && p.outcome.type) || (t === 'RUN_FINISHED' ? 'success' : 'error'),
        message: p.message || p.error || null, usage: p.usage || null, at: e.receivedAt || null,
      });
      return;
    }
    if (t === 'STEP_STARTED' || t === 'STEP_FINISHED') {
      items.push({ kind: 'step', key: nextKey('step'), phase: t === 'STEP_STARTED' ? 'start' : 'end', name: p.stepName || '' });
      return;
    }
    if (t.indexOf('TEXT_MESSAGE_') === 0) {
      const sameId = text && text.src != null && p.messageId != null && text.src === p.messageId;
      // 新一段：START 到达 / 无当前段 / 上一段已结束 / 消息 id 变化（缺 START 的 harness 按到达顺序合成）
      if (t === 'TEXT_MESSAGE_START' || !text || text.done || (p.messageId != null && !sameId)) {
        text = { kind: 'text', key: nextKey('text'), src: p.messageId ?? null, text: '', done: false, truncated: false };
        items.push(text);
      }
      if (t === 'TEXT_MESSAGE_CONTENT') {
        text.text += atEventText(e);
        if (truncated) text.truncated = true;
      } else if (t === 'TEXT_MESSAGE_END') {
        text.done = true;
      }
      return;
    }
    if (t.indexOf('THINKING_') === 0) {
      if (t === 'THINKING_START' || !think || think.done) {
        think = { kind: 'thinking', key: nextKey('think'), text: '', done: false, truncated: false };
        items.push(think);
      }
      if (t === 'THINKING_TEXT') {
        think.text += atEventText(e);
        if (truncated) think.truncated = true;
      } else if (t === 'THINKING_END') {
        think.done = true;
      }
      return;
    }
    if (t.indexOf('TOOL_CALL_') === 0) {
      let tool = p.toolCallId ? tools.get(p.toolCallId) : lastTool;
      if (!tool || (p.toolCallId && tool.id !== p.toolCallId)) {
        tool = {
          kind: 'tool', key: nextKey('tool'), id: p.toolCallId || null, name: '', args: '', argsInit: '', argsTruncated: false,
          result: null, resultTruncated: false, failed: false, state: 'start', at: e.receivedAt || null,
        };
        if (p.toolCallId) tools.set(p.toolCallId, tool);
        lastTool = tool;
        items.push(tool);
      }
      // 参数两来源：流式增量（TOOL_CALL_ARGS，权威）与 START/END 自带的 args 对象（部分 harness 不发增量）；
      // 二者并存时以增量为准（直接拼接会得到两份 JSON 的无效文本），展示时经 atToolArgs 取用
      const argsText = p.args == null ? '' : (typeof p.args === 'string' ? p.args : JSON.stringify(p.args));
      const argsInit = argsText && argsText !== '{}' ? argsText : '';
      if (t === 'TOOL_CALL_START') {
        tool.name = String(p.toolCallName || p.name || '');
        tool.argsInit = argsInit;
        if (!tool.at) tool.at = e.receivedAt || null;
      } else if (t === 'TOOL_CALL_ARGS') {
        tool.args += atEventText(e);
        if (truncated) tool.argsTruncated = true;
      } else if (t === 'TOOL_CALL_END') {
        tool.state = 'end';
        if (argsInit) tool.argsInit = argsInit;
      } else {
        tool.result = atContentText(p);
        tool.resultTruncated = truncated;
        tool.failed = atToolFailed(p, tool.result);
        tool.state = 'result';
      }
      return;
    }
    items.push({ kind: 'raw', key: nextKey('raw'), type: t || 'UNKNOWN', payload: p, truncated: truncated });
  });
  return items;
}

/** 条目归属的筛选项（与 AT_FILTERS.key 对应；run/step/overflow 归「其它」） */function atItemFilter(item) {
  if (item.kind === 'text') return 'text';
  if (item.kind === 'tool') return 'tool';
  if (item.kind === 'thinking') return 'thinking';
  return 'other';
}

/** 各筛选项计数（筛选按钮角标用） */
function atFilterCounts(items) {
  const out = { all: items.length, text: 0, tool: 0, thinking: 0, other: 0 };
  (Array.isArray(items) ? items : []).forEach(it => { out[atItemFilter(it)]++; });
  return out;
}

/* ---------- 渲染助手 ---------- */

/** 时间：MM-DD HH:mm:ss（服务端 UTC ISO → 本地时区；Intl 缺失/非法值回落「—」） */
const AT_TIME_FMT = typeof Intl !== 'undefined'
  ? new Intl.DateTimeFormat(HDLocale.tag, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
  : null;
function atFmtTime(iso) {
  if (!iso || !AT_TIME_FMT) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return AT_TIME_FMT.format(d).replace(/\//g, '-');
}

/** Markdown 渲染（dlvMarkdownV2 优先；缺失/异常降级 pre-wrap 纯文本，绝不 html 注入原文） */
function atMarkdown(text) {
  const src = String(text == null ? '' : text);
  if (typeof dlvMarkdownV2 === 'function') {
    try {
      return h('div', { class: 'dlv-md', html: dlvMarkdownV2(src).html, style: 'font-size:13px;line-height:1.7;min-width:0' });
    } catch (e) { /* 渲染器异常降级纯文本 */ }
  }
  return h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:13px;line-height:1.7;min-width:0' }, src);
}

const AT_SECTION_STYLE = 'display:flex;align-items:center;gap:8px;margin:16px 0 8px;flex-wrap:wrap;min-width:0';
const AT_PRE_STYLE = 'white-space:pre-wrap;word-break:break-word;font-size:12px;line-height:1.65;max-height:280px;overflow-y:auto;margin:0';

/** 可折叠块（原生 details）：展开态按 key 记入 openState，重绘后恢复，轮询刷新不打断用户正在看的内容 */
function atDetails(openState, key, summaryText, bodyNode, tone) {
  const el = h('details', { style: 'margin:4px 0' + (tone === 'red' ? ';border-left:2px solid var(--red);padding-left:8px' : '') },
    h('summary', { style: 'cursor:pointer;font-size:12.5px;color:var(--ink2)' }, summaryText),
    h('div', { style: 'margin-top:6px' }, bodyNode));
  if (openState && openState.has(key)) el.open = true;
  if (openState) el.addEventListener('toggle', () => { if (el.open) openState.add(key); else openState.delete(key); });
  return el;
}

/** 尝试把参数/返回文本格式化为 JSON（失败原样返回） */
function atPretty(text) {
  const s = String(text || '').trim();
  if (!(s[0] === '{' || s[0] === '[')) return String(text || '');
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch (e) { return String(text || ''); }
}

function atPre(txt) {
  return h('pre', { class: 'log', style: AT_PRE_STYLE + ';height:auto' }, txt || uiText('（空）'));
}

/** 工具参数展示文本：流式增量优先，缺省回落 START/END 自带的 args 对象 */
function atToolArgs(it) {
  return it.args || it.argsInit || '';
}

/** 单个条目 → 节点 */
function atItemNode(it, openState) {
  if (it.kind === 'run') {
    if (it.phase === 'start') {
      return h('div', { style: 'display:flex;gap:6px;align-items:center;font-size:12px;color:var(--ink2);padding:4px 0' },
        icon('hd-play', 13), uiText('运行开始'), it.at ? h('span', { class: 'num' }, atFmtTime(it.at)) : null);
    }
    return h('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;font-size:12px;padding:6px 0;color:' + (it.ok ? 'var(--ink2)' : 'var(--red)') },
      icon(it.ok ? 'hd-done' : 'hd-failure', 13),
      it.ok ? uiText('运行结束') : uiText('运行结束 · 失败'),
      it.at ? h('span', { class: 'num' }, atFmtTime(it.at)) : null,
      it.message ? h('span', { style: 'word-break:break-word' }, it.message) : null);
  }
  if (it.kind === 'step') {
    return h('div', { style: 'display:flex;gap:6px;align-items:center;font-size:12px;color:var(--ink2);padding:2px 0' },
      icon('hd-arrow', 12), uiText("步骤{0}{1}", (it.name ? '「' + it.name + '」' : ''), (it.phase === 'start' ? uiText('开始') : uiText('结束'))));
  }
  if (it.kind === 'text') {
    return h('div', { style: 'display:flex;gap:8px;align-items:flex-start;padding:6px 0;min-width:0' },
      h('span', { style: 'flex:none;color:var(--cyan);margin-top:3px' }, icon('hd-chat', 14)),
      h('div', { style: 'flex:1;min-width:0' },
        !it.text
          ? h('span', { class: 'dim', style: 'font-size:12.5px' }, it.done ? uiText('（空消息）') : uiText('生成中…'))
          : atMarkdown(it.text + (!it.done ? ' …' : '')),
        it.truncated ? h('div', { class: 'hint', style: 'margin-top:2px' }, uiText('该段内容超出单条记录上限，已截断')) : null));
  }
  if (it.kind === 'thinking') {
    return atDetails(openState, it.key, uiText("思考过程{0}", (it.text ? uiText("（{0} 字）", it.text.length) : '')),
      h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;color:var(--ink2);max-height:260px;overflow-y:auto' },
        it.text || uiText('（空）')));
  }
  if (it.kind === 'tool') {
    const args = atToolArgs(it);
    const stateBadge = it.failed
      ? badge(uiText('失败'), 'red')
      : it.state === 'result' ? badge(uiText('完成'), 'gray')
        : h('span', { class: 'dim', style: 'display:inline-flex;gap:5px;align-items:center;font-size:12px' }, spinner(), uiText('执行中'));
    return h('div', { style: 'border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin:6px 0' + (it.failed ? ';border-color:var(--red)' : '') },
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
        h('span', { style: 'color:var(--ink2)' }, icon('hd-inspect', 14)),
        h('span', { class: 'mono', style: 'font-weight:600;font-size:12.5px;word-break:break-all' }, it.name || uiText('调用工具')),
        stateBadge,
        it.at ? h('span', { class: 'dim num', style: 'font-size:11.5px' }, atFmtTime(it.at)) : null),
      args
        ? atDetails(openState, it.key + ':args', uiText("参数（{0} 字{1}）", args.length, (it.argsTruncated ? uiText('，已截断') : '')), atPre(atPretty(args)))
        : h('div', { class: 'dim', style: 'font-size:12px;margin-top:2px' }, uiText('无参数')),
      it.result != null
        ? atDetails(openState, it.key + ':result', uiText("{0}（{1} 字{2}）", (it.failed ? uiText('返回（失败）') : uiText('返回')), it.result.length, (it.resultTruncated ? uiText('，已截断') : '')),
            atPre(it.result), it.failed ? 'red' : null)
        : null);
  }
  if (it.kind === 'overflow') {
    return h('div', { class: 'hint', style: 'color:var(--amber);padding:4px 0' }, uiText("另有 {0} 条事件超出单任务记录上限，未记录", it.dropped));
  }
  return atDetails(openState, it.key, uiText("其它事件 · {0}", it.type), atPre(atPretty(JSON.stringify(it.payload))));
}

/** 任务状态徽标（弹窗自持：agent/dashboard 路由不一定加载 views-agent.js，不复用其全局） */
function atStatusBadge(status) {
  const map = { running: [uiText('运行中'), 'amber'], success: [uiText('成功'), 'green'], error: [uiText('失败'), 'red'] };
  const hit = map[status];
  return badge(hit ? hit[0] : String(status || '—'), hit ? hit[1] : 'gray');
}

/* ---------- 弹窗 ---------- */

/** 单兵任务交互回放弹窗。taskId = agent_task.id；opts.task 可传入已持有的任务 DTO，opts.title 为标题补充（如流程节点名） */
function openAgentTaskTranscriptModal(taskId, opts) {
  const o = opts || {};
  const ctrl = new AbortController();
  const pollName = 'agent-transcript:' + taskId;
  const seqGuard = typeof ReqSeq !== 'undefined' ? ReqSeq.create(pollName) : null;
  const openState = new Set();
  let task = o.task || null;
  let events = [];
  let lastSeq = 0;
  let taskStatus = task ? task.status : null;
  let filter = 'all';
  let closed = false;
  let cleaned = false;

  const metaHost = h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;font-size:12.5px;min-width:0' });
  const requestHost = h('div', null);
  const filterHost = h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap;margin:6px 0', role: 'group', 'aria-label': uiText('执行过程筛选') });
  const listHost = h('div', {
    role: 'region', 'aria-label': uiText('执行过程'), tabindex: '-1',
    style: 'max-height:44vh;overflow-y:auto;overscroll-behavior:contain;padding-right:4px',
  }, h('div', { class: 'dim', style: 'font-size:12.5px;padding:6px 0' }, spinner(), uiText(' 加载执行过程…')));
  const replyHost = h('div', null);
  const statusLine = h('div', { 'aria-live': 'polite', class: 'dim', style: 'font-size:12px;margin-top:12px;min-height:18px' });

  function stopPoll() { if (typeof PollHub !== 'undefined') PollHub.unregister(pollName); }
  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    closed = true;
    stopPoll();
    if (seqGuard) seqGuard.cancel();
    ctrl.abort();
  }

  function renderMeta() {
    if (!task) { metaHost.replaceChildren(); return; }
    const usage = Array.isArray(task.usage) && task.usage[0] ? task.usage[0] : null;
    metaHost.replaceChildren(
      h('span', { style: 'font-weight:600' }, task.agentName || uiText('智能体')),
      atStatusBadge(task.status),
      task.durationMs != null ? h('span', { class: 'dim mono', style: 'font-size:12px' }, (task.durationMs / 1000).toFixed(1) + 's') : null,
      usage && usage.totalTokens != null ? h('span', { class: 'dim mono', style: 'font-size:12px' }, 'tokens ' + usage.totalTokens) : null,
      task.runId ? copyChip(task.runId) : null,
      task.threadId ? copyChip(task.threadId) : null,
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText("任务 #{0} · {1}", task.id, atFmtTime(task.createdAt))));
  }

  function renderRequest() {
    if (!task) { requestHost.replaceChildren(); return; }
    const prompt = String(task.prompt || '');
    requestHost.replaceChildren(atDetails(openState, 'request',
      h('span', { style: 'font-weight:600;font-size:13px' },
        uiText('① 请求 · dashboard → 智能体'),
        h('span', { class: 'dim', style: 'font-weight:400;font-size:12px' }, uiText("　{0} 字", prompt.length.toLocaleString(HDLocale.tag)))),
      h('div', null,
        h('button', {
          class: 'btn sm ghost', style: 'margin-bottom:6px',
          onclick: () => copyText(prompt).then(ok => toast(ok ? uiText('已复制请求全文') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')),
        }, icon('hd-copy', 14), uiText('复制全文')),
        h('pre', { class: 'log', style: AT_PRE_STYLE + ';height:auto;font-size:12.5px;line-height:1.7' }, prompt || uiText('（空）')))));
  }

  function renderReply() {
    if (!task) { replyHost.replaceChildren(); return; }
    let node;
    if (task.status === 'running') {
      node = h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 智能体执行中，回复尚未返回…'));
    } else if (task.error) {
      node = h('div', { style: 'color:var(--red);font-size:12.5px;line-height:1.7;white-space:pre-wrap;word-break:break-word' }, task.error);
    } else {
      node = task.resultText ? atMarkdown(task.resultText) : h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('（无文本回复）'));
    }
    replyHost.replaceChildren(
      h('div', { style: AT_SECTION_STYLE },
        h('span', { style: 'font-weight:600;font-size:13px' }, uiText('③ 回复 · 智能体 → dashboard')),
        task.status !== 'running' && task.resultText
          ? h('span', { class: 'dim', style: 'font-size:12px' }, uiText("{0} 字", String(task.resultText).length.toLocaleString(HDLocale.tag)))
          : null),
      node);
  }

  function renderFilters(items) {
    const counts = atFilterCounts(items);
    filterHost.replaceChildren(...AT_FILTERS.map(f => {
      const on = filter === f.key;
      return h('button', {
        class: 'btn sm' + (on ? ' primary' : ''), 'aria-pressed': on ? 'true' : 'false',
        onclick: () => { filter = f.key; renderFilters(items); renderList(); },
      }, f.label + ' ' + (f.key === 'all' ? items.length : counts[f.key]));
    }));
  }

  function emptyList(text) {
    listHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px;padding:6px 0' }, text));
  }

  function renderList() {
    if (!task && !events.length) return;   // 首屏未加载完成
    const items = atTranscriptItems(events);
    renderFilters(items);
    const keepScroll = listHost.scrollTop;
    const follow = listHost.dataset.pinned !== '1';
    if (!events.length) {
      emptyList(taskStatus === 'running'
        ? uiText('执行过程事件尚未到达，等待智能体开始…')
        : uiText('该任务没有录到执行过程：任务早于本功能上线，或采集已关闭。请求与回复仍可查看。'));
      return;
    }
    const shown = filter === 'all' ? items : items.filter(it => atItemFilter(it) === filter);
    if (!shown.length) { emptyList(uiText('当前筛选下没有条目')); return; }
    listHost.replaceChildren(h('div', { style: 'display:flex;flex-direction:column' },
      shown.map(it => h('div', { style: 'content-visibility:auto;contain-intrinsic-size:auto 48px' }, atItemNode(it, openState)))));
    listHost.scrollTop = follow ? listHost.scrollHeight : keepScroll;
  }

  // 用户向上滚动后停止自动跟随底部，滚回底部恢复（data-pinned 1 = 不跟随）
  listHost.addEventListener('scroll', () => {
    const atBottom = listHost.scrollTop + listHost.clientHeight >= listHost.scrollHeight - 40;
    listHost.dataset.pinned = atBottom ? '0' : '1';
  }, { passive: true });

  function fetchEvents(after) {
    return API.getAgentTaskEvents(taskId, { after, signal: ctrl.signal });
  }
  function isAbort(e) { return !!(e && (e.aborted || e.name === 'AbortError')); }

  function renderAll() {
    renderMeta();
    renderRequest();
    renderReply();
    renderList();
  }

  async function loadAll() {
    const seqNo = seqGuard ? seqGuard.next() : 0;
    statusLine.textContent = '';
    try {
      const [tr, er] = await Promise.all([
        task ? Promise.resolve({ task }) : API.getAgentTask(taskId, { signal: ctrl.signal }),
        fetchEvents(undefined),
      ]);
      if (closed) return;
      if (seqGuard && !seqGuard.accept(seqNo)) return;
      task = (tr && tr.task) || task;
      events = (er && er.events) || [];
      lastSeq = (er && er.lastSeq) || 0;
      taskStatus = (er && er.taskStatus) || (task && task.status) || null;
      renderAll();
      if (taskStatus === 'running') startPoll();
    } catch (e) {
      if (closed || isAbort(e)) return;
      emptyList(uiText("交互记录加载失败：{0}", (e && e.message ? e.message : uiText('未知错误'))));
      replyHost.replaceChildren(h('button', {
        class: 'btn sm', style: 'margin-top:8px',
        onclick: () => { listHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px;padding:6px 0' }, spinner(), uiText(' 加载中…'))); void loadAll(); },
      }, icon('hd-refresh', 13), uiText('重试')));
    }
  }

  async function tick() {
    if (closed || !listHost.isConnected) { stopPoll(); return; }
    const seqNo = seqGuard ? seqGuard.next() : 0;
    let r;
    try {
      r = await fetchEvents(lastSeq);
    } catch (e) {
      if (closed || isAbort(e)) return;   // 主动取消静默；其余错误上抛交给 PollHub 退避
      throw e;
    }
    if (closed || !listHost.isConnected) return;
    if (seqGuard && !seqGuard.accept(seqNo)) return;
    taskStatus = r.taskStatus || taskStatus;
    if (r.events && r.events.length) {
      events = events.concat(r.events);
      lastSeq = r.lastSeq;
    }
    if (taskStatus !== 'running') {
      stopPoll();
      try {
        const tr = await API.getAgentTask(taskId, { signal: ctrl.signal });
        if (!closed && tr && tr.task) task = tr.task;
      } catch (e) { /* 任务 DTO 刷新失败：保留已展示内容，不阻塞 */ }
      if (closed) return;
      renderAll();
      statusLine.textContent = uiText('任务已结束，以上为完整执行过程。');
      return;
    }
    renderList();
    renderMeta();
  }

  function startPoll() {
    if (typeof PollHub === 'undefined') return;
    PollHub.register(pollName, { fn: tick, intervalMs: 2500, immediate: false });
    statusLine.textContent = uiText('任务执行中，每 2.5 秒自动刷新。');
  }

  const refreshBtn = h('button', {
    class: 'btn',
    onclick: () => {
      stopPoll();
      events = []; lastSeq = 0; task = null;   // 刷新 = 任务与事件均重新全量拉取
      listHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px;padding:6px 0' }, spinner(), uiText(' 刷新中…')));
      void loadAll();
    },
  }, icon('hd-refresh', 14), uiText('刷新'));
  const closeBtn = h('button', { class: 'btn primary', onclick: () => m.close() }, uiText('关闭'));

  const body = h('div', { style: 'min-width:0' },
    metaHost,
    requestHost,
    h('div', { style: AT_SECTION_STYLE }, h('span', { style: 'font-weight:600;font-size:13px' }, uiText('② 执行过程 · 智能体 ↔ 工具/MCP'))),
    filterHost,
    listHost,
    replyHost,
    statusLine);
  const m = modal({
    title: uiText("交互回放 · 任务 #{0}{1}", taskId, (o.title ? ' · ' + o.title : '')),
    width: 920,
    body,
    footer: [refreshBtn, closeBtn],
    onClose: cleanup,
  });
  m.overlay._hdOnRemove = cleanup;   // closeAllModals() 不触发 onClose 的路径同样清理轮询与在途请求

  void loadAll();
  return m;
}
