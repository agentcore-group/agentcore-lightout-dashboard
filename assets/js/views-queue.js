/* ============================================================
   视图：需求队列（一个项目一个队列；自「需求管理」右上角「查看实时需求队列」
   按钮以弹框打开，与需求列表分离展示；弹框内每 10s 自动刷新）
   「发送需求队列」先入队，随后由代码图谱分析它依赖哪些尚未完成的前序需求（见「依赖」列）：
   - 不依赖任何未完成的前序需求 → 可并行开发，自动发送给团队 TL；
   - 有依赖 → 等所依赖的需求全部完成后自动发送；
   - 分析中暂不发送；分析失败 / 未分析 → 按排队顺序（串行）发送。
   每条依赖都带判定依据（相同代码、调用关系、共用新概念），可人工忽略或手动添加。
   REQ-2026-1614：依赖分级——强依赖（含未分级旧边）阻塞自动派发，弱关联展示原因、不阻塞、不改变可派发性；
   依据弹窗提供人工升级/降级入口（developer 级，与后端 PATCH 同口径），人工决定保鲜重分析不覆盖；
   并发诊断概览与条目清单 additive 展示弱关联计数与原因；旧 DTO 无强度字段回落 legacy 渲染不报错。
   失败的条目只阻塞依赖它的需求，不阻塞整队；「立即派发」可越过顺序与依赖直接发送。
   团队任务 blocked（等待人工介入）时 sent 条目叠加「阻塞·等人工」徽标与原因摘要（REQ-2026-1025），
   条目本身保持「已发送」，阻塞解除后标识自然消失。
   blocked 的 sent 条目可「取消任务」（REQ-2026-1468）：堆叠二次确认后直接取消 AgentCore 团队任务，
   条目收敛为「已取消」历史（不阻塞队列推进；REQ-2026-1500 起终态历史不再展示于表格），需求回退「待评审」可重新「发送需求队列」；
   依赖已取消目标的需求不再被阻塞（REQ-2026-1492）：取消即自动解除等待边（满足口径亦视同满足兜底），
   徽标与详情弹框显示灰色「已取消·已解除」，其余依赖满足且并行额度可用时自动派发。
   blocked 的 sent 条目亦可「阻塞详情」（REQ-2026-1473）：堆叠对话框展示阻塞原因全文/阻塞时间/
   任务室最近消息（手动刷新），并可向团队 TL 提交补充信息（@ 唤醒助其解阻）；详情页进度块共用同一对话框。
   队列表格仅展示活跃条目（pending/sent/failed），已完成/已取消终态历史不再出现在表格（REQ-2026-1500）；
   展示副本按入队时间 enqueuedAt 降序（最近入队在前，同刻并列以 position 降序稳定化），每页固定 5 条
   （REQ-2026-1500 定稿，页大小不可调、不持久化）：分页仅为展示层切片，API 契约零变更；
   # 列为展示序号（跨页连续），pending 真实排队位次在队列状态列以「排队第 N 位」呈现（pendingRank 口径不变，REQ-2026-1444）；
   汇总计数 / 上移下移 / 添加依赖等全局口径一律按全量条目计算。
   旧 /queue 及 /projects/:id/queue 链接重定向至需求管理 TAB。
   ============================================================ */

window.Views = window.Views || {};

const QUEUE_META = {
  pending:   { label: uiText('排队中'),    tone: 'amber' },
  sent:      { label: uiText('已发送'),    tone: 'cyan'  },
  completed: { label: uiText('已完成'),    tone: 'green' },
  failed:    { label: uiText('失败'),      tone: 'red'   },
  // 已取消（REQ-2026-1468）：灰色历史态，区别于 failed 红 / completed 绿；视同 completed 不阻塞队列
  cancelled: { label: uiText('已取消'),    tone: 'gray'  },
  // REQ-2026-1569（设计 §2.7，additive）：多轮本轮完成·待确认——非占用非 completed，
  // 不在活跃视图展示（ACTIVE_QUEUE_STATUSES 不变），待确认管理入口在需求详情；
  // 本条目仅兜底依赖状态标签等透传点（依赖目标选择器可含 round_done 需求，等待其最终完成）
  round_done: { label: uiText('待确认'),   tone: 'amber' },
};

const DEP_REASON_LABEL = {
  code: uiText('涉及相同代码'), concept: uiText('共用尚未实现的功能'), mention: uiText('引用了该需求编号'), manual: uiText('人工添加'),
};

/* ---------- REQ-2026-1614：依赖强度分级（强依赖 / 弱关联 / 未分级旧边） ----------
   设计契约：docs/design/2026-12-20-req-2026-1614-dependency-strength-grading.md §5/§6（D6/D10/D11）。
   强度与阻塞口径只消费后端 DTO（strength/blocking/weakReasons），FE 不重算任何调度判定
   （isReadyForDispatch/classifyDispatchBlocker 单一事实源在后端）；
   旧 DTO 无 strength/blocking 字段时回落 legacy（按强依赖渲染，现状逐字），不报错、不改变可派发性展示。 */

/** 弱关联判定：strength='weak' 或 blocking=false（后端 DTO 两者等价）；缺字段 → legacy 非弱 */
function depIsWeak(d) {
  return d.strength === 'weak' || d.blocking === false;
}

/** 弱关联原因 label 拼接（服务端下发中文 label，FE 不维护原因码→文案映射表，单一事实源在后端） */
function depWeakReasonText(d) {
  return (d.weakReasons || []).map(r => r && r.label).filter(Boolean).join(HDLocale.listSeparator);
}

/** 依赖目标是否已取消（REQ-2026-1492）：优先消费后端 DTO 区分标记 targetCancelled；
 *  旧 DTO 无该字段时回落 reqStatus/entryStatus=cancelled 判定（兼容存量接口）。
 *  已删除目标（code==='（已删除）'）不属于取消，仍走红色死局展示。 */
function depTargetCancelled(d) {
  return d.targetCancelled === true || d.reqStatus === 'cancelled' || d.entryStatus === 'cancelled';
}

/** 依赖目标当前所处状态的中文说明 */
function depTargetLabel(d) {
  // 取消是更具体的终态说明，优先于 released「已忽略」与 satisfied「已完成」（REQ-2026-1492）
  if (depTargetCancelled(d)) return uiText('已取消·已解除');
  if (d.state === 'released') return uiText('已忽略');
  if (d.satisfied) return uiText('已完成');
  // 已删除目标保留原红标文案（REQ-2026-1492：取消目标已由上方分支承接，删除≠取消）
  if (d.code === '（已删除）') return uiText('目标已取消或删除');
  if (d.entryStatus === 'pending') return uiText('排队中');
  if (d.entryStatus === 'sent') return uiText('开发中');
  if (d.entryStatus === 'failed') return uiText('失败，待人工处理');
  if (['sent', 'designing', 'dev', 'test', 'deploy'].includes(d.reqStatus)) return uiText('进行中（不在队列）');
  return uiText('未在队列中，尚未开始');
}

/** 依赖目标已不可能自动满足：被删除，或已不在队列且不在进行中。
 *  已取消目标不再属于红色死局（REQ-2026-1492）：取消即自动解除等待（或口径视同满足），
 *  显式排除守卫防口径漂移；已删除 / 不在队列且未完成的判定保留不变。 */
function depUnsatisfiable(d) {
  return d.state === 'pending' && !d.satisfied && !depTargetCancelled(d)
    && (d.code === '（已删除）'
      || (!d.entryStatus && !['sent', 'designing', 'dev', 'test', 'deploy'].includes(d.reqStatus)));
}

/** 依赖徽标：点击查看判定依据；绿色 = 已满足，琥珀 = 等待中，红色 = 无法自动满足，
 *  灰色 = 已忽略或目标已取消·已解除（REQ-2026-1492）。
 *  REQ-2026-1616：悬停与 Tab 聚焦展示同一份自定义提示（明示可查看判定依据及点击/回车操作；
 *  developer 及以上且依赖仍在等待时追加「可单独忽略此依赖」）；aria-label 与提示同步，原生 title 移除。
 *  点击/回车打开依据弹窗、徽标配色与对勾图标口径不变。 */
function depChip(projectId, it, d, refresh) {
  // REQ-2026-1614（设计 §6.1）：弱关联徽标——cyan 中性色，永不琥珀/红（不阻塞、无死局语义）；
  // released / 目标已取消保留灰色状态语义；点击/Enter 仍进依据弹窗（强/legacy 徽标口径逐字不变）
  if (depIsWeak(d)) {
    const gray = depTargetCancelled(d) || d.state === 'released';
    const reasons = depWeakReasonText(d);
    const tip = uiText("弱关联 · 不阻塞派发{0}{1}。点击查看详情", (gray ? ' · ' + depTargetLabel(d) : ''), (reasons ? uiText(" · 原因：{0}", reasons) : ''));
    return h('span', {
      class: 'bdg t-' + (gray ? 'gray' : 'cyan'), role: 'button', tabindex: '0', title: tip,
      style: 'cursor:pointer;align-self:flex-start;font-family:var(--mono);font-size:11px',
      onclick: e => { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); },
      onkeydown: e => { if (e.key === 'Enter') { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); } },
    }, uiText("弱关联 · {0}", d.code));
  }
  // 判定优先级（设计契约 §2.3）：targetCancelled → released → satisfied → 无法自动满足 → 等待中
  const tone = depTargetCancelled(d) ? 'gray' : d.state === 'released' ? 'gray' : d.satisfied ? 'green' : depUnsatisfiable(d) ? 'red' : 'amber';
  // REQ-2026-1616 忽略字样条件：弹窗忽略按钮条件（pending && canDevelop）的子集，再排除已满足——
  // targetCancelled 恒 satisfied 自动排除；已忽略（released）/已满足/已取消解除/浏览者均不出现忽略字样
  const canIgnore = d.state === 'pending' && !d.satisfied
    && canDevelopProject(DB.projects.find(p => p.id === projectId));
  // 提示文案单一事实源：自定义提示盒与 aria-label 共用同一份（悬停与键盘聚焦一致）
  const tip = uiText("等待 {0} 完成（当前：{1}）· 判定依据：{2}。点击或按回车打开弹窗查看判定依据{3}", d.code, depTargetLabel(d), (DEP_REASON_LABEL[d.reasonKind] || d.reasonKind), (canIgnore ? uiText('；可单独忽略此依赖') : ''));
  const chip = h('span', {
    class: 'bdg t-' + tone, role: 'button', tabindex: '0', 'aria-label': tip,
    style: 'cursor:pointer;align-self:flex-start;font-family:var(--mono);font-size:11px',
    onclick: e => { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); },
    onkeydown: e => { if (e.key === 'Enter') { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); } },
    // 已取消目标不带绿色对勾（REQ-2026-1492）：灰色徽标 + 需求编号，提示经 depTargetLabel 自动含「已取消·已解除」
  }, d.satisfied && d.state !== 'released' && !depTargetCancelled(d) ? icon('check', 12) : null, d.code);
  // 自定义提示盒（REQ-2026-1616）：内联展开于徽标下方（views-users.js authorizedProjectsCell 交互先例），
  // 处于文档流内随单元格滚动，天然防表格/弹框裁剪；宽度收敛在「依赖」列内，不撑破表格布局；
  // 零新增 CSS（全部既有 token 内联样式），焦点环由全局 :focus-visible 提供，不新增焦点样式
  const tipBox = h('span', {
    style: 'display:none;margin-top:4px;max-width:200px;white-space:normal;text-align:left;font-size:11.5px;line-height:1.6;color:var(--ink2);background:var(--subtle);border:1px solid var(--border);border-radius:8px;padding:6px 8px',
  }, tip);
  const show = () => { tipBox.style.display = 'block'; };
  const hide = () => { tipBox.style.display = 'none'; };
  chip.addEventListener('mouseenter', show);
  chip.addEventListener('mouseleave', hide);
  chip.addEventListener('focus', show);
  chip.addEventListener('blur', hide);
  return h('span', { style: 'display:inline-block;max-width:100%' }, chip, tipBox);
}

/** 「依赖」列：排队中的条目展示分析状态与依赖清单；其它状态只做简要提示 */
function depCell(projectId, it, refresh) {
  if (it.status !== 'pending') {
    // REQ-2026-1614（设计 §6.1）：简要提示只计强边（含 legacy）；弱关联不计入「依赖 N 项」，避免误读为阻塞
    // REQ-2026-1743 P1-A 返修：slim v2 终态条目 deps 收敛为计数——depStrongCount 优先（BE 强边判定
    // 与 depIsWeak 逐字同口径）；字段缺失（旧 BE/full=1/开关回退/混合形态）回落 deps 数组计数，
    // 行为与改前逐字一致
    const strongCount = it.depStrongCount != null
      ? it.depStrongCount
      : (it.deps || []).filter(d => !depIsWeak(d)).length;
    return h('span', { class: 'dim', style: 'font-size:12px' },
      strongCount ? uiText("依赖 {0} 项", strongCount) : '—');
  }
  if (it.depStatus === 'analyzing') {
    return h('span', { class: 'dim', style: 'display:inline-flex;align-items:center;gap:6px;font-size:12px;white-space:nowrap' },
      spinner(), uiText('依赖分析中…'));
  }
  if (it.depStatus === 'failed') {
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      badge(uiText('分析失败 · 按排队顺序'), 'amber'),
      h('span', { class: 'cell-sub', style: 'white-space:normal', title: it.depError }, it.depError || ''));
  }
  if (it.depStatus === 'waiting') {
    // 等待代码索引更新（非失败）：索引刷新结束后自动重新分析，在此之前按排队顺序派发
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      badge(uiText('等待代码索引更新 · 按排队顺序'), 'gray'),
      h('span', { class: 'cell-sub', style: 'white-space:normal', title: it.depError }, it.depError || ''));
  }
  if (it.depStatus !== 'done') return h('span', { class: 'dim', style: 'font-size:12px' }, uiText('按排队顺序'));
  const deps = it.deps || [];
  // REQ-2026-1614（设计 §6.1）：强边（含 legacy）清单在上（现状形态）；弱关联行在下（dim 小字，逐项可点进依据弹窗）；
  // 无强边有弱边 → 绿徽标「无强依赖 · 可并行」；全空 → 现状「无依赖 · 可并行」逐字保留
  const strongDeps = deps.filter(d => !depIsWeak(d));
  const weakDeps = deps.filter(depIsWeak);
  const footprint = (it.footprint || []).map(f => f.path.split('/').pop());
  return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
    strongDeps.length ? strongDeps.map(d => depChip(projectId, it, d, refresh))
      : badge(weakDeps.length ? uiText('无强依赖 · 可并行') : uiText('无依赖 · 可并行'), 'green'),
    weakDeps.length
      ? h('span', { class: 'cell-sub', style: 'white-space:normal;display:inline-flex;flex-wrap:wrap;align-items:center;gap:2px' },
        uiText("弱关联 {0} 项（不阻塞）：", weakDeps.length),
        ...weakDeps.map((d, i) => h('span', {
          class: 'mono', role: 'button', tabindex: '0',
          title: uiText("弱关联 · 不阻塞派发{0}。点击查看详情", (depWeakReasonText(d) ? uiText(" · 原因：{0}", depWeakReasonText(d)) : '')),
          style: 'cursor:pointer;color:var(--running-fg);text-decoration:underline dotted',
          onclick: e => { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); },
          onkeydown: e => { if (e.key === 'Enter') { e.stopPropagation(); openDepEvidence(projectId, it, d, refresh); } },
        }, d.code + (i < weakDeps.length - 1 ? '、' : ''))))
      : null,
    footprint.length
      ? h('span', { class: 'cell-sub', style: 'white-space:normal', title: uiText('依赖分析预计涉及的代码文件') },
        uiText("涉及 {0}{1}", footprint.slice(0, 3).join(HDLocale.listSeparator), (footprint.length > 3 ? uiText(' 等') : '')))
      : null);
}

/** 依赖依据弹窗：说明为什么判定为依赖、目标当前状态，并提供「忽略此依赖」；
 *  REQ-2026-1614（设计 §6.2）：强度分级行 + 弱关联原因区 + 强前置句展示 + 人工升级/降级入口（developer）；
 *  REQ-2026-1743 P1-A：slim 列表态（后端缺省省略 deps[].evidence 键）→ 依据块经下钻端点
 *  loadDepEvidence 按需取数（缓存复用、失败不缓存可重试、列表 200 新纪元清空）；
 *  full=1 / HD_QUEUE_DTO_SLIM=0 / 旧 BE（evidence 键在场）→ 零请求同步渲染（与改前逐字等价）。 */
/* REQ-2026-1743 P1-A：依赖依据下钻缓存（模块级；键 entryId:depId）——成功缓存复用（弹窗重复
   打开/同依赖多处入口零重复请求），失败不缓存（下次打开自动重试），列表 200 拍整体清空
   （条目重新分析后依据可能变化，随列表新纪元重取）。 */
const depEvidenceCache = new Map();
function loadDepEvidence(projectId, it, d) {
  const key = it.id + ':' + d.id;
  if (!depEvidenceCache.has(key)) {
    depEvidenceCache.set(key, API.queueDependencyEvidence(projectId, it.id, d.id)
      .then(r => ({ evidence: (r && r.evidence) || {}, footprint: (r && r.footprint) || [] }))
      .catch(e => { depEvidenceCache.delete(key); throw e; }));
  }
  return depEvidenceCache.get(key);
}
function openDepEvidence(projectId, it, d, refresh) {
  const slimMode = d.evidence === undefined;
  let ev = d.evidence || {};
  const section = (title, items) => (!items || !items.length) ? null : h('div', { style: 'margin-top:14px' },
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:5px' }, title),
    ...items);
  const mono = { class: 'mono', style: 'font-size:12.5px;padding:2px 0;word-break:break-all' };
  // REQ-2026-1743 P1-A：ev 依赖块挂载点（confidence 后缀槽 / note 单块 / matchedSentence+四 section 连续块，
  // 位置与改前逐字一致）——full 模式同步等价渲染；slim 模式占位后按下钻结果异步填充
  const confSlot = h('span');
  const evNoteHost = h('span', { style: 'display:contents' });
  const evDetailHost = h('span', { style: 'display:contents' });
  const mountEv = () => {
    confSlot.textContent = ev.confidence === 'high' ? uiText('（把握较高）') : uiText('（推测，建议人工确认）');
    evNoteHost.replaceChildren(...(ev.note
      ? [h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:4px' }, ev.note)] : []));
    evDetailHost.replaceChildren(...[
      ev.matchedSentence ? h('div', { style: 'margin-top:14px' },
        h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:5px' }, uiText("用户意图中明确前置{0}", (ev.ruleId ? uiText("（前置语法 {0}）", ev.ruleId) : ''))),
        h('div', mono, ev.matchedSentence)) : null,
      section(uiText('涉及相同代码文件'), (ev.files || []).map(f => h('div', mono, f.path))),
      section(uiText('涉及相同符号'), (ev.symbols || []).map(s => h('div', mono, s.name + '　' + s.filePath))),
      section(uiText('调用关系相邻（一方的代码被另一方调用）'), (ev.adjacency || []).map(a => h('div', mono, a.from + ' → ' + a.to))),
      section(uiText('共用的、当前代码中尚不存在的概念'), (ev.concepts || []).map(c => h('span', { class: 'bdg t-purple', style: 'margin:0 6px 4px 0' }, c))),
    ].filter(Boolean));
  };
  if (slimMode) {
    // 占位：confSlot 空（判定依据行后缀位）；详情区加载提示；下钻完成后原位替换（DOM 结构与 full 态一致）
    evDetailHost.append(h('div', { class: 'dim', style: 'margin-top:14px;font-size:12.5px' },
      spinner(), uiText(' 依据详情加载中…')));
    loadDepEvidence(projectId, it, d)
      .then(r => { ev = r.evidence; mountEv(); })
      .catch(e => {
        ev = {};
        confSlot.textContent = '';
        evNoteHost.replaceChildren();
        evDetailHost.replaceChildren(h('div', { class: 'dim', style: 'margin-top:14px;font-size:12.5px' },
          uiText("依据详情加载失败：{0}", e.message), h('br'),
          h('button', {
            class: 'btn sm', style: 'margin-top:6px',
            // 失败不缓存：重试即重新发起下钻（loadDepEvidence 无失败缓存语义）
            onclick: () => { openDepEvidence(projectId, it, d, refresh); m && m.close(); },
          }, uiText('重试'))));
      });
  } else {
    mountEv();
  }
  const m = modal({
    title: uiText("依赖关系 · {0} 等待 {1}", it.requirementCode, d.code),
    width: 640,
    body: [
      h('div', { style: 'font-size:13.5px;line-height:1.7' },
        uiText("需求「{0} {1}」", d.code, d.title), h('br'),
        uiText('判定依据：'), h('strong', null, DEP_REASON_LABEL[d.reasonKind] || d.reasonKind),
        confSlot),
        // REQ-2026-1614（设计 §6.2）：强度分级行——强依赖/弱关联/未分级旧边；
        // 旧 DTO 缺 strength 字段时不渲染本行（现状逐字回落，D11），不报错
        d.strength ? h('div', { style: 'margin-top:8px;display:flex;align-items:center;gap:6px;flex-wrap:wrap' },
          badge(depIsWeak(d) ? uiText('弱关联（不阻塞，供团队参考）')
            : d.strength === 'strong' ? uiText('强依赖（阻塞自动派发）') : uiText('未分级旧边（按强依赖处理）'),
          depIsWeak(d) ? 'cyan' : d.strength === 'strong' ? 'amber' : 'gray'),
          d.strengthOrigin === 'manual' ? h('span', { class: 'dim', style: 'font-size:12px' },
            (d.reasonKind === 'manual' || d.origin === 'manual') ? uiText('人工添加 · 保鲜重分析不覆盖')
              : d.manualStrength === 'weak' ? uiText('人工降级决定 · 保鲜重分析不覆盖') : uiText('人工升级决定 · 保鲜重分析不覆盖')) : null) : null,
        d.reasonKind === 'manual' || d.origin === 'manual' ? h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:4px' }, uiText('人工添加的依赖')) : null,
        evNoteHost,
        // REQ-2026-1614（设计 §6.2）：弱关联原因区——逐条渲染服务端 weakReasons[].label（+detail 明细），
        // FE 不维护原因码→文案映射表（单一事实源在后端）
        depIsWeak(d) && (d.weakReasons || []).length ? h('div', { style: 'margin-top:14px' },
          h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:5px' }, uiText('弱关联原因（不阻塞派发，供团队参考）')),
          ...d.weakReasons.map(r => h('div', { style: 'font-size:12.5px;padding:2px 0;display:flex;align-items:baseline;gap:6px;flex-wrap:wrap' },
            badge(r.label, 'cyan'),
            r.detail ? h('span', { class: 'mono dim', style: 'font-size:12px;word-break:break-all' }, r.detail) : null))) : null,
        // REQ-2026-1614/1743：matchedSentence+四依据 section 连续块经 evDetailHost 挂载
        //（full 同步等价 / slim 下钻异步填充，位置与改前一致）
        evDetailHost,
        h('div', { style: 'margin-top:16px;padding-top:12px;border-top:1px dashed var(--line);font-size:13px' },
          uiText('当前状态：'),
          // 徽标判定优先级与 depChip 共用（REQ-2026-1492 设计契约 §2.3）：已取消目标不再红色「无法自动满足」
          // REQ-2026-1614：弱关联目标状态中性展示（不阻塞，无死局语义）；强/legacy 口径逐字不变
          depIsWeak(d) ? badge(depTargetLabel(d), depTargetCancelled(d) || d.state === 'released' ? 'gray' : d.satisfied ? 'green' : 'cyan')
            : depTargetCancelled(d) ? badge(uiText('已取消·已解除'), 'gray')
              : d.state === 'released' ? badge(uiText('已忽略'), 'gray')
                : d.satisfied ? badge(uiText('已满足'), 'green')
                  : depUnsatisfiable(d) ? badge(uiText('无法自动满足'), 'red') : badge(uiText("等待中 · {0}", depTargetLabel(d)), 'amber'),
          // 已取消目标灰色说明（REQ-2026-1492，文案按设计契约 §2.3 定死）
          depIsWeak(d)
            ? h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:6px' },
              uiText('弱关联不阻塞本需求自动派发，以上目标状态仅供参考。'))
            : depTargetCancelled(d)
              ? h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:6px' },
                uiText('被依赖的需求已取消，该等待已解除（或视同满足），本需求不再被其阻塞；其余依赖满足且并行额度可用时自动派发。'))
              : depUnsatisfiable(d)
                ? h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:6px' },
                  // 红色死局说明保留给已删除 / 不在队列且未完成目标（取消目标已由上方灰色分支承接）
                  uiText('被依赖的需求已不在队列中且未完成，本需求不会自动派发。可忽略此依赖，或退出队列。'))
                : null),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('关闭')),
      // REQ-2026-1614（设计 §6.2/§3.1）：人工升级/降级入口——developer 级（与后端 PATCH 权限同口径，浏览者隐藏）；
      // pending 强/legacy 边可降级、pending 弱边可升级；released 边无调整入口（重新添加走既有 POST）
      d.state === 'pending' && canDevelopProject(DB.projects.find(p => p.id === projectId))
        ? h('button', {
          class: 'btn', onclick: () => {
            m.close();
            openAdjustStrengthConfirm(projectId, it, d, refresh, depIsWeak(d) ? 'strong' : 'weak');
          },
        }, depIsWeak(d) ? uiText('升级为强依赖') : uiText('降级为弱关联'))
        : null,
      // REQ-2026-1489：忽略依赖属 developer 级写操作，浏览者隐藏（依据弹窗只读保留）
      d.state === 'pending' && canDevelopProject(DB.projects.find(p => p.id === projectId))
        ? h('button', {
          class: 'btn danger', onclick: () => {
            m.close();
            API.removeQueueDependency(projectId, d.id)
              .then(() => { toast(uiText("已忽略对 {0} 的依赖", d.code)); refresh(); })
              .catch(e => toast(uiText("操作失败：{0}", e.message), 'red'));
          },
        }, uiText('忽略此依赖'))
        : null,
    ].filter(Boolean),
  });
}

/* REQ-2026-1614（设计 §6.2/§3.1）：人工升级/降级依赖强度的二次确认。
   按 queueConfirmDlg 模式用 modal() 独立构建堆叠确认（标题/420 宽/正文样式/primary 按钮），
   确认/取消仅关自身，底层队列弹框保持打开；可选调整原因 ≤200 字前端拦截（与后端 zod 同口径）。
   升级为强由后端复用循环等待检测（成环 422 中文 detail 原文透传 toast）；
   成功 toast + 原位刷新；失败保留确认框可重试或取消；提交中禁用按钮防连点。 */
function openAdjustStrengthConfirm(projectId, it, d, refresh, target) {
  const upgrade = target === 'strong';
  const ta = textarea({ rows: 3, placeholder: uiText('调整原因（可选，≤200 字，将记入需求时间线）') });
  let sending = false;
  const okBtn = h('button', { class: 'btn primary' }, upgrade ? uiText('确认升级') : uiText('确认降级'));
  const mm = modal({
    title: upgrade ? uiText('升级为强依赖') : uiText('降级为弱关联'), width: 420,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
      h('p', { style: 'margin-bottom:10px' }, upgrade
        ? uiText("将把需求「{0}」对「{1}」的弱关联升级为强依赖：目标完成前本需求不再自动派发；若升级后形成循环等待将被拒绝。人工决定不会被保鲜重分析覆盖。", it.requirementCode, d.code)
        : uiText("将把需求「{0}」对「{1}」的强依赖降级为弱关联：不再阻塞本需求自动派发，仅展示原因供团队参考。人工决定不会被保鲜重分析覆盖。", it.requirementCode, d.code)),
      field({ label: uiText('调整原因（可选）'), control: ta })),
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      okBtn,
    ],
  });
  okBtn.addEventListener('click', () => {
    const note = ta.value.trim();
    if (note.length > 200) { toast(uiText('调整原因不能超过 200 字'), 'red'); return; }
    if (sending) return;
    sending = true; okBtn.disabled = true;
    API.adjustQueueDependency(projectId, d.id, note ? { strength: target, note } : { strength: target })
      .then(() => {
        mm.close();
        toast(upgrade ? uiText("已升级为强依赖 · {0}", d.code) : uiText("已降级为弱关联 · {0}", d.code));
        refresh();
      })
      .catch(e => {
        sending = false; okBtn.disabled = false;
        toast(uiText("操作失败：{0}", e.message), 'red');
      });
  });
}

/** 手动添加依赖：从队列中其它未完成的条目里选择一个，本条目等待它完成后才派发 */
function openAddDependency(projectId, it, allItems, refresh) {
  // 已依赖排除用「被依赖方」id（HD-BUG-1448-01：d.requirementId 是依赖方自身 id，此前排除失效）
  const existing = new Set((it.deps || []).map(d => d.dependsOnRequirementId));
  const options = allItems
    // cancelled 历史行不可再被添加为依赖目标（REQ-2026-1468，与 completed 同口径排除）
    .filter(x => x.id !== it.id && x.status !== 'completed' && x.status !== 'cancelled' && !existing.has(x.requirementId))
    .map(x => ({ value: String(x.requirementId), label: x.requirementCode + ' · ' + x.title + '（' + (QUEUE_META[x.status].label) + '）' }));
  if (!options.length) { toast(uiText('队列中没有其它未完成的需求可添加'), 'amber'); return; }
  const sel = select({ options, value: options[0].value });
  const m = modal({
    title: uiText("添加依赖 · {0}", it.requirementCode),
    width: 560,
    body: [
      h('p', { class: 'hint', style: 'margin-bottom:10px' },
        uiText('本需求将等待所选需求开发完成后才自动派发给团队。用于自动分析遗漏的依赖。')),
      field({ label: uiText('等待哪个需求完成'), control: sel }),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', {
        class: 'btn primary', onclick: () => {
          m.close();
          API.addQueueDependency(projectId, it.id, Number(sel.value))
            .then(() => { toast(uiText('已添加依赖')); refresh(); })
            .catch(e => toast(uiText("添加失败：{0}", e.message), 'red'));
        },
      }, icon('hd-dependency', 16), uiText('添加')),
    ],
  });
}

function reanalyzeEntry(projectId, it, refresh) {
  API.analyzeQueueEntry(projectId, it.id)
    .then(() => { toast(uiText('已重新分析依赖')); refresh(); })
    .catch(e => toast(uiText("分析失败：{0}", e.message), 'red'));
}

function queueStatusBadge(status) {
  const m = QUEUE_META[status] || { label: status, tone: 'gray' };
  return badge(m.label, m.tone);
}

/** REQ-2026-1500：活跃视图副本——仅保留 pending/sent/failed（在队条目），
    按 enqueuedAt 降序（最近入队在前），同刻并列以 position 降序稳定化（position 大 = 入队晚）。
    仅展示层：filter 产生新数组，不改全量 items、不改后端 position 调度序。
    completed/cancelled 视同终态历史一并隐藏（口径同 queueHead，REQ-2026-1468）。
    renderQueue（总数/钳制/分页条）与 queueTableBody（切片）共用，唯一过滤+排序事实源。
    REQ-2026-1501：过滤改用共享常量 ACTIVE_QUEUE_STATUSES（data.js，与可编辑性判定同口径），
    过滤结果与改前逐条等价（设计 §1.5）。 */
function activeQueueItems(items) {
  return items
    .filter(it => ACTIVE_QUEUE_STATUSES.includes(it.status))
    .sort((a, b) => {
      const t = Date.parse(b.enqueuedAt) - Date.parse(a.enqueuedAt);
      return t !== 0 ? t : b.position - a.position;
    });
}

/** 队列状态单元格（REQ-2026-1025）：sent 条目在团队任务 blocked 时叠加「阻塞·等人工」徽标。
 *  团队任务 blocked ≠ 队列 failed：条目仍保持「已发送」原位监控，阻塞解除后徽标自然消失。
 *  REQ-2026-1500：pending 真实排队位次从 # 列移入本列，徽标下小字「排队第 N 位」——
 *  N 优先取后端 pendingRank，缺失时用全量 pending 子序列索引+1 容错回落（口径同改前 # 列，REQ-2026-1444）；
 *  第 2 参 allItems 须传全量 items（回落口径按全量计算，不受过滤/分页影响）。 */
function queueStatusCell(it, allItems) {
  const base = queueStatusBadge(it.status);
  // REQ-2026-1514（设计 §9.2）：解析状态徽标（additive）——none/skipped/缺字段 → null，
  // 普通需求队列行零变化；failed 附 parseError 全文（title + 小字）；pendingRank/依赖徽标既有口径不变
  const parse = digestParseBadge(it.parseStatus, it.parseError);
  if (it.status === 'pending') {
    const rank = it.pendingRank ?? (pendingIndexOf(allItems, it) + 1);
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      base, parse, h('span', { style: 'font-size:12px;color:var(--ink2)' }, uiText("排队第 {0} 位", rank)));
  }
  if (it.status === 'sent' && it.teamTaskStatus === 'blocked') {
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      base, parse, badge(uiText('阻塞·等人工'), 'amber'));
  }
  // HD-BUG-xxx：sent 条目在子任务卡死/启动异常时叠加「子任务异常」徽标——底层顶层状态仍 running，
  // 列表状态徽标看不出问题；观测缓存清 0（异常解除）后徽标随列表刷新自然消失
  if (it.status === 'sent' && Number(it.teamTaskStalledCount) > 0) {
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' },
      base, parse, badge(uiText("子任务异常·{0}", it.teamTaskStalledCount), 'red'));
  }
  return parse
    ? h('div', { style: 'display:flex;flex-direction:column;gap:4px;align-items:flex-start' }, base, parse)
    : base;
}

function openAgentcore(it) {
  if (it.consoleUrl) window.open(it.consoleUrl, '_blank', 'noopener');
  else toast(uiText('未找到团队工作空间链接'), 'amber');
}

/* ---------- 单个条目操作（refresh = 操作完成后的刷新回调，弹框场景原位刷新不关闭弹框） ---------- */
function pendingIndexOf(items, it) {
  return items.filter(x => x.status === 'pending').findIndex(x => x.id === it.id);
}

function queueActions(projectId, it, allItems, refresh) {
  // REQ-2026-1489（设计 §5.4）：队列写操作（移动/派发/退出队列/重试/取消/重新分析/添加依赖）属 developer 级，
  // 浏览者隐藏全部写按钮；「打开控制台」「阻塞详情」为只读查看入口，全角色保留
  const proj = DB.projects.find(p => p.id === projectId);
  const canDevelop = canDevelopProject(proj);
  // REQ-2026-1555（设计 §6.3）：产线暂停态（pauseState 随队列响应回写 DB.projects，openQueueModal refresh）——
  // 「立即派发」保持可见但 disabled + title 提示（与后端 422 文案同口径）；其余队列操作不受影响。
  // 后端 422 仍是最终权威（并发窗口内前端态可能滞后，dispatchNowEntry 既有 catch 透传中文 detail）
  const linePaused = !!(proj && (proj.pauseState === 'pausing' || proj.pauseState === 'paused'));
  const readonly = () => h('span', { style: 'font-size:12px;color:var(--ink2)' }, uiText('只读'));
  const btn = (label, cls, fn, ic, opts) => h('button', {
    class: 'btn sm ' + (cls || 'ghost'),
    disabled: (opts && opts.disabled) || null,
    title: (opts && opts.title) || null,
    onclick: e => { e.stopPropagation(); fn(); },
  }, ic ? icon(ic, 16) : null, label);
  if (it.status === 'pending') {
    if (!canDevelop) return [readonly()];
    const pi = pendingIndexOf(allItems, it);
    const pendings = allItems.filter(x => x.status === 'pending').length;
    return [
      pi > 0 ? btn(uiText('上移'), 'ghost', () => moveEntry(projectId, it, pi - 1, refresh), 'hd-move-up') : null,
      pi < pendings - 1 ? btn(uiText('下移'), 'ghost', () => moveEntry(projectId, it, pi + 1, refresh), 'hd-move-down') : null,
      it.depStatus === 'failed' ? btn(uiText('重新分析'), 'ghost', () => reanalyzeEntry(projectId, it, refresh)) : null,
      // REQ-2026-1514（设计 §9.2/D6）：解析全部失败条目保持 pending + parseStatus='failed'，
      // 提供 [重新解析]（原地重试）/ [按原始资料继续]（显式确认 + 留痕）快捷入口——
      // 与详情卡片同契约同守卫（developer；后端实时裁决 422 中文透传）；堆叠确认不关闭队列弹框
      it.parseStatus === 'failed' ? btn(uiText('重新解析'), 'ghost', () => digestReparseAction(it.requirementCode, refresh)) : null,
      it.parseStatus === 'failed' ? btn(uiText('按原始资料继续'), 'ghost', () => digestContinueOriginalAction(it.requirementCode, refresh)) : null,
      btn(uiText('添加依赖'), 'ghost', () => openAddDependency(projectId, it, allItems, refresh), 'hd-dependency'),
      // REQ-2026-1555（设计 §6.3）：暂停态保持按钮可见但 disabled + title（后端 422 文案同口径）；
      // running 时第 5 参 null，按钮行为与改前逐字节一致
      btn(uiText('立即派发'), 'primary', () => dispatchNowEntry(projectId, it, refresh), 'hd-dispatch',
        linePaused ? { disabled: true, title: uiText('产线暂停中不能立即派发') } : null),
      btn(uiText('退出队列'), 'ghost danger', () => removeEntry(projectId, it, refresh), 'hd-leave-queue'),
    ].filter(Boolean);
  }
  if (it.status === 'failed') {
    return [
      canDevelop ? btn(uiText('重试'), 'primary', () => retryEntry(projectId, it, refresh)) : null,
      canDevelop ? btn(uiText('退出队列'), 'ghost danger', () => removeEntry(projectId, it, refresh), 'hd-leave-queue') : null,
      btn(uiText('打开控制台'), 'ghost', () => openAgentcore(it)),
    ].filter(Boolean);
  }
  if (it.status === 'cancelled') {
    // 已取消历史行（REQ-2026-1468）：可退出队列、可跳控制台核查旧任务/子任务实际状态；
    // 不提供「重试」——重新下发走需求列表「发送需求队列」（需求已回退待评审，复用行重新入队）
    // REQ-2026-1500：活跃视图过滤后本分支表格不可达，保留为防御态（文案同步退出队列口径）
    return [
      canDevelop ? btn(uiText('退出队列'), 'ghost danger', () => removeEntry(projectId, it, refresh), 'hd-leave-queue') : null,
      btn(uiText('打开控制台'), 'ghost', () => openAgentcore(it)),
    ].filter(Boolean);
  }
  if (it.status === 'sent') {
    // REQ-2026-1468：仅团队任务 blocked（阻塞·等人工）时展示「取消任务」（danger，与「打开控制台」并列）；
    // 非 blocked 的 sent 条目默认不展示（服务端不限 blocked，API 直调仍可取消）
    // REQ-2026-1473：blocked 行新增「阻塞详情」（primary，位于打开控制台与取消任务之间），
    // 打开共享对话框查看完整阻塞上下文并向 TL 提交补充信息；onclick 用 it.requirementCode，任意分页可用；
    // 操作列容器已 flex-wrap（queueTableBody），四按钮自然换行
    // REQ-2026-1489：取消任务属 developer 级，浏览者隐藏
    // REQ-2026-1698：sent 行（blocked 与非 blocked）新增「与 TL 沟通」，复用 1646 对话框；
    // 第二参预选 it.teamTaskId（首次加载命中非只读候选即自动选定，未命中/只读回落弹窗内手动选择）；
    // 只读入口全角色可见（1489，与打开控制台/阻塞详情同口径），动作区由弹窗内部门禁；
    // 位于阻塞详情之后、取消任务之前（danger 不可逆操作保持行尾）；操作列已 flex-wrap，自然换行不溢出
    // release/baseline-trim：流程 sent 条目的决策跳转/中止按钮随流程编排基线裁剪删除
    return it.teamTaskStatus === 'blocked'
      ? [
        btn(uiText('打开控制台'), 'ghost', () => openAgentcore(it)),
        btn(uiText('阻塞详情'), 'primary', () => openBlockedDetailDialog(it.requirementCode)),
        btn(uiText('与 TL 沟通'), 'ghost', () => openTlCommDialog(it.requirementCode, it.teamTaskId), 'hd-chat'),
        canDevelop ? btn(uiText('取消任务'), 'danger', () => cancelEntry(projectId, it, refresh)) : null,
      ].filter(Boolean)
      : [
        btn(uiText('打开控制台'), 'ghost', () => openAgentcore(it)),
        btn(uiText('与 TL 沟通'), 'ghost', () => openTlCommDialog(it.requirementCode, it.teamTaskId), 'hd-chat'),
      ];
  }
  // completed 兜底分支（REQ-2026-1500：活跃视图过滤后表格不可达，保留为防御态，文案同步退出队列口径）
  return canDevelop ? [btn(uiText('退出队列'), 'ghost danger', () => removeEntry(projectId, it, refresh), 'hd-leave-queue')] : [readonly()];
}

function moveEntry(projectId, it, toPosition, refresh) {
  API.moveQueueEntry(projectId, it.id, toPosition)
    .then(() => { toast(uiText('已调整顺序')); refresh(); })
    .catch(e => toast(uiText("调整失败：{0}", e.message), 'red'));
}

/* ---------- 队列专用堆叠确认框（REQ-2026-1048） ----------
   公共 confirmDlg 的「取消/确认」均调 closeAllModals()，会把底层的需求队列弹框一并关闭，
   导致无法连续退出队列多项需求。沿用 views-overview.js openProvisionConfirm 先例：
   直接用 modal() 建堆叠确认框，仅 mm.close() 关闭自身，取消或确认后队列弹框均保持打开。
   视觉与 confirmDlg 保持一致：标题 / 420 宽 / 正文样式 / danger|primary 按钮。
   不改 ui.js confirmDlg 本身，其它调用点的既有行为不受影响。 */
function queueConfirmDlg(opts) {
  const mm = modal({
    title: opts.title || uiText('确认操作'), width: 420,
    body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' }, opts.text),
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      h('button', { class: 'btn ' + (opts.danger ? 'danger' : 'primary'), onclick: () => { mm.close(); opts.onOk && opts.onOk(); } },
        opts.okText || uiText('确定')),
    ],
  });
  return mm;
}

/* 退出队列（REQ-2026-1500 文案定稿，原「移除」）：DELETE API 路径与语义零变更
   （sent 执行中仍须先「取消任务」）；函数名 removeEntry 与 API.removeQueueEntry 属内部标识不改名。
   REQ-2026-1501：确认框正文按「退出后可编辑性」分支（共享判定 reqEditLock，queueStatus=null 模拟退出后）——
   review 本地需求沿用 1500 文案逐字不变；非 review/外部需求改为锁定原因提示
   （退出队列不改需求状态，运行中需求退出后仍锁定，设计 §1.5）。后端 PATCH 实时查库为最终权威。 */
function removeEntry(projectId, it, refresh) {
  const afterExit = reqEditLock({ localId: it.requirementId, source: it.reqSource, status: it.reqStatus, queueStatus: null });
  queueConfirmDlg({
    title: uiText('退出队列'), danger: true, okText: uiText('确认退出'),
    text: uiText("将把需求「{0}」退出需求队列（不影响需求本身与已创建的 Agent 任务）。{1}", it.requirementCode, (afterExit.editable ? uiText('退出队列后需求可编辑。') : afterExit.reason + '。')),
    onOk: () => {
      API.removeQueueEntry(projectId, it.id)
        // 成功后静默原位刷新（REQ-2026-1048）：不显示加载态、不关闭弹框，可立即连续退出队列下一项；
        // 失败仅红色 toast，不刷新，弹框与列表保持原状
        .then(() => { toast(uiText("已退出队列「{0}」", it.requirementCode)); refresh(true); })
        .catch(e => toast(uiText("退出队列失败：{0}", e.message), 'red'));
    },
  });
}

/* 取消任务（REQ-2026-1468）：仅 blocked 的 sent 条目展示入口；直接取消 AgentCore 中的团队任务（不可逆），
   队列条目收敛为「已取消」历史行、需求回退「待评审」可重新「发送需求队列」。
   堆叠确认框（REQ-2026-1048 先例）：确认/取消均只关自身，队列弹框保持打开。 */
function cancelEntry(projectId, it, refresh) {
  queueConfirmDlg({
    title: uiText('取消任务'), danger: true, okText: uiText('确认取消'),
    text: uiText("将直接取消 AgentCore 中的团队任务（需求「{0}」，taskId={1}）。此操作不可逆：队列条目收敛为「已取消」，需求回退「待评审」，可重新「发送需求队列」。运行中的子任务不会被强制终止，其后续产出不再被本队列验收。", it.requirementCode, it.teamTaskId),
    onOk: () => {
      // 本期不采集原因（reason 契约字段预留，服务端用默认文案）
      API.cancelQueueEntry(projectId, it.id)
        .then(r => {
          if (r.entry && r.entry.status === 'cancelled') {
            // 成功：绿 toast + 静默原位刷新（removeEntry 先例：不显示加载态、不关闭弹框），
            // 条目收敛为「已取消」历史（REQ-2026-1500：终态历史不再展示于表格，行随刷新消失），
            // 「阻塞·等人工」徽标随 status 非 sent 自然消失
            toast(uiText("已取消任务「{0}」（taskId={1}）", it.requirementCode, r.taskId));
          } else {
            // 并发收敛（idempotentReplay）：条目已被 monitor/另一次点击处理为其它终态，按现状提示并刷新
            toast(uiText("该条目已被并发处理（当前状态：{0}），已刷新最新状态", (QUEUE_META[r.entry?.status]?.label || r.entry?.status)), 'amber');
          }
          refresh(true);
        })
        // 失败：仅红色 toast，不刷新，条目保持原状（sent + blocked 徽标不变）
        .catch(e => toast(uiText("取消失败：{0}", e.message), 'red'));
    },
  });
}

/* ---------- REQ-2026-1653：租约等待展示共用口径（设计 §10，D13） ----------
   契约：docs/design/2026-12-20-req-2026-1653-lease-wait-auto-recovery.md §8/§10。
   状态/分类/时间线 kind 的中文标签与色调映射：后端 Label 字段优先，缺失时回落本表
   （1595 D14 防御归一同范式：旧 BE 滚动发布窗口缺字段不白屏不报错）。
   阻塞详情弹窗（§10.1）与队列诊断租约等待小节（§10.2）共用；
   端点不变（零新 API 方法）、无新定时器（随既有 10s 轮询同批刷新）。 */
const LEASE_WAIT_STATUS_META = {
  waiting:    { label: uiText('等待租约释放'),  tone: 'amber' },
  notified:   { label: uiText('已通知·待回读'), tone: 'cyan'  },
  recovered:  { label: uiText('已恢复'),        tone: 'green' },
  manual:     { label: uiText('人工兜底'),      tone: 'red'   },
  superseded: { label: uiText('已失效'),        tone: 'gray'  },
};
const LEASE_WAIT_CONFLICT_LABEL = { 'deploy-busy': uiText('部署占用'), 'verify-freeze': uiText('验证冻结'), 'deploy-freeze': uiText('部署冻结') };
const LEASE_WAIT_KIND_LABEL = {
  registered: uiText('等待开始'), notice_sent: uiText('通知发送'), recovered: uiText('回读确认·恢复'), manual: uiText('人工兜底'), superseded: uiText('已失效'),
};
// REQ-2026-1763（设计 §10.1，D13）：等待来源标签映射——acquire=申请时登记（租约申请冲突即时登记，
// 不依赖任务阻塞）/ blocked=阻塞登记（一期阻塞边沿）。sourceLabel 优先，缺失回落本表，均缺显「—」。
const LEASE_WAIT_SOURCE_LABEL = { acquire: uiText('申请时登记'), blocked: uiText('阻塞登记') };

/** 状态徽标：statusLabel 优先，缺失回落状态映射表；均缺失显「—」（字段级 null 口径） */
function leaseWaitStatusBadge(it) {
  const meta = LEASE_WAIT_STATUS_META[it.status] || { label: null, tone: 'gray' };
  const label = (typeof it.statusLabel === 'string' && it.statusLabel.trim() !== '') ? HDLocale.label(it.statusLabel)
    : (meta.label || (typeof it.status === 'string' && it.status !== '' ? it.status : null));
  return label ? badge(label, meta.tone) : h('span', { class: 'dim' }, '—');
}
/** 分类徽标（amber）：conflictLabel 优先，缺失回落分类映射表；均缺失显「—」 */
function leaseWaitConflictBadge(it) {
  const label = (typeof it.conflictLabel === 'string' && it.conflictLabel.trim() !== '') ? HDLocale.label(it.conflictLabel)
    : (LEASE_WAIT_CONFLICT_LABEL[it.conflictType] || null);
  return label ? badge(label, 'amber') : h('span', { class: 'dim' }, '—');
}
/** REQ-2026-1763（设计 §10.1）：来源徽标（gray）——sourceLabel 优先，缺失回落来源映射表，均缺显「—」。
    acquire 行「申请时登记」语义由 title 承载（不另设 amber 徽标）；旧 BE 缺 source/sourceLabel → 「—」不报错。
    badge() 仅两参无 title，按 diagOverviewRow chip 范式以 h() 直构带 title。 */
function leaseWaitSourceBadge(it) {
  const label = (typeof it.sourceLabel === 'string' && it.sourceLabel.trim() !== '') ? HDLocale.label(it.sourceLabel)
    : (LEASE_WAIT_SOURCE_LABEL[it.source] || null);
  if (!label) return h('span', { class: 'dim' }, '—');
  const tip = it.source === 'acquire' ? uiText('申请时登记：租约申请冲突即时登记，不依赖任务阻塞')
    : it.source === 'blocked' ? uiText('阻塞登记：任务阻塞边沿登记（一期）') : null;
  return h('span', { class: 'bdg t-gray', title: tip }, label);
}
/** REQ-2026-1763（设计 §10.1）：占用者行（阻塞详情与诊断共用）——holderSnapshot 非空 → dim 行
    「占用者 {holderSnapshot} · 租约至 {expiresAtSnapshot 本地格式化 ?? '—'} · 更新于 {holderUpdatedAt 本地格式化}」；
    holderSnapshot 缺失/空串/旧 BE → 返回 null 整行不渲染（防御归一）。expiresAtSnapshot 可 null 显「—」。 */
function leaseWaitHolderLine(it) {
  const holder = (typeof it.holderSnapshot === 'string' && it.holderSnapshot.trim() !== '') ? it.holderSnapshot : null;
  if (!holder) return null;
  return h('div', { class: 'dim', style: 'font-size:12px;line-height:1.6;word-break:break-all' },
    uiText("占用者 {0} · 租约至 {1} · 更新于 {2}", holder, fmtQueueTime(it.expiresAtSnapshot), fmtQueueTime(it.holderUpdatedAt)));
}
/** 排队/恢复时间线（正序纵向列表，后端按 registered→notice_sent→终态 正序组装）：
    时间 fmtQueueTime（本地时间）+ kind 中文标签 + detail；非数组归一 []，空列表显空态「暂无时间线」 */
function leaseWaitTimelineList(timeline) {
  const list = Array.isArray(timeline) ? timeline.filter(x => x && typeof x === 'object') : [];
  const host = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
  if (!list.length) {
    host.append(h('div', { class: 'dim', role: 'status', style: 'font-size:12.5px' }, uiText('暂无时间线')));
    return host;
  }
  list.forEach(ev => {
    const kind = LEASE_WAIT_KIND_LABEL[ev.kind] || (typeof ev.kind === 'string' && ev.kind !== '' ? ev.kind : '—');
    const detail = (typeof ev.detail === 'string' && ev.detail.trim() !== '') ? ev.detail : '—';
    host.append(h('div', { style: 'display:flex;align-items:baseline;gap:8px;font-size:12.5px' },
      h('span', { class: 'mono', style: 'font-size:11.5px;color:var(--ink3);flex:none' }, fmtQueueTime(ev.at)),
      h('span', { style: 'font-weight:600;flex:none' }, kind),
      h('span', { style: 'flex:1;min-width:0;color:var(--ink2);line-height:1.6;word-break:break-all' }, detail)));
  });
  return host;
}

/* ---------- 阻塞详情与人工协助对话框（REQ-2026-1473） ----------
   队列弹框 sent+blocked 行与详情页进度块（views-overview.js teamTaskBlock）共用同一对话框；
   详情页经全局函数调用，点击发生在运行时（全部脚本已加载），与加载顺序无关。
   堆叠 modal（REQ-2026-1048 先例）：仅关自身，底层队列弹框/详情页保持打开，各自轮询互不干扰。
   内容（REQ-2026-1595 结构化诊断视图）：10 秒摘要三问 + 七要素分区卡片（未识别字段显式空态）
   + 阻塞时间/taskId/roomId + 任务室原始消息与技术轨迹（默认折叠，手动刷新，不自动轮询）
   + 补充信息提交区（trim 空/超 2000 字前端拦截，与后端 zod 同口径）。
   房间消息读取失败仅琥珀提示，不阻塞原因展示与信息提交；刷新后阻塞已解除则禁用提交区。
   契约：docs/design/2026-12-12-req-2026-1473-blocked-detail-dialog.md §1.9/§2.7。
   REQ-2026-1567 防丢失增强：关闭脏守卫（requestClose）、路由切换脏守卫（overlay._hdCloseGuard 注册）、
   解阻 readOnly 可复制；契约 docs/design/2026-12-18-req-2026-1567-blocked-detail-anti-loss.md。
   REQ-2026-1595 结构化诊断：顶部摘要直答三问 + 七分区卡片 + 原始消息/技术轨迹默认折叠 + 原因全文条件入口；
   提交/解阻链路、renderMessages 语义、1489 门禁与 1567 脏守卫零改动；
   契约 docs/design/2026-12-19-req-2026-1595-blocked-detail-structured-diagnosis.md。
   REQ-2026-1653（设计 §10.1）：诊断区之后、消息区之前 additive「租约等待·自动唤醒」区块
   （分类/状态徽标 + 排队/恢复时间线 + 等待说明行 + manual 琥珀 assistHint）；
   leaseWait 缺失/非对象/旧 BE → 整块不渲染（legacy 回落）；本区块无输入控件、不注册新守卫。 */
function openBlockedDetailDialog(idOrCode) {
  let detail = null;      // 最近一次 blocked-detail 响应（提交守卫用）
  let sending = false;    // 发送中：禁用按钮防连点
  let loading = false;    // 拉取中：刷新按钮禁用防并发
  // REQ-2026-1595 D9：折叠区展开态（每弹窗实例独立，重开默认折叠）；
  // load() 原位重绘后保持当前展开态（手动刷新/发送后自动刷新不重置）
  let messagesExpanded = false;
  // REQ-2026-1595 D11：原因全文内联展开态（同样随原位重绘保持）
  let reasonFullExpanded = false;
  // REQ-2026-1489（设计 §5.4）：补充信息提交属 developer 级写操作，浏览者隐藏提交区（详情只读保留）。
  // 需求经编号定位所属项目；缓存未命中（冷启动深链）回落当前项目上下文（详情页已同步项目 id）
  const reqRow = reqById(idOrCode);
  const canAssist = canDevelopProject(reqRow ? projectOfReq(reqRow) : currentProject());

  const loadingHost = h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载阻塞详情…'));
  const errorHost = h('div', { style: 'display:none' });
  const contentHost = h('div', { style: 'display:none' });
  const contextHost = h('div');
  // REQ-2026-1653（设计 §10.1）：租约等待区块容器——诊断区之后、消息区之前；旧 BE 缺 leaseWait 时保持空
  const leaseWaitHost = h('div');
  const messagesHost = h('div');
  const noticeHost = h('div', { role: 'status' });
  const refreshBtn = h('button', { class: 'btn sm ghost', onclick: () => load(false) }, icon('hd-refresh', 16), uiText('刷新'));
  // REQ-2026-1595 §2.3.3：折叠按钮（文案展开/收起随态切换，aria-expanded 同步）+ 包裹 messagesHost 的折叠容器
  // + 折叠态琥珀提示行（展开态由 renderMessages 内部既有提示行承载，净可见性与现状一致：始终可见）
  const messagesWrapId = 'hd-blocked-msgs-' + Math.random().toString(36).slice(2, 10);
  const messagesWrap = h('div', { id: messagesWrapId, style: 'display:none' }, messagesHost);
  const expandBtn = h('button', { class: 'btn sm ghost', 'aria-controls': messagesWrapId, 'aria-expanded': 'false',
    onclick: () => { messagesExpanded = !messagesExpanded; syncMessagesSection(detail); } }, uiText('展开'));
  const messagesErrorHost = h('div', { role: 'status', style: 'display:none;color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all;margin:0 0 8px' });
  // 提交区控件只创建一次：刷新/发送后原位重绘上下文与消息区，不清空用户已输入内容
  const ta = textarea({ rows: 4, placeholder: uiText('输入补充信息（决策结论、环境/凭证说明等），≤2000 字，将发送给团队 TL 并 @ 唤醒') });
  const countEl = h('span', { class: 'dim', style: 'font-size:12px' }, '0/2000');
  const sendBtn = h('button', { class: 'btn primary' }, icon('chat', 14), uiText('发送'));

  /** REQ-2026-1595 D14：diagnosis 防御归一——旧 BE 滚动发布窗口可能缺键/非对象，
      七字段统一归一为 string|null（空串/纯空白/非字符串一律视同 null），保证新 FE × 旧 BE 不白屏 */
  function normalizeDiagnosis(raw) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    const out = {};
    ['reason', 'impactScope', 'completedItems', 'attemptedActions', 'recommendedAction', 'responsibleRole', 'recoveryCondition']
      .forEach(k => { const v = src[k]; out[k] = (typeof v === 'string' && v.trim() !== '') ? v : null; });
    return out;
  }

  /** REQ-2026-1653（设计 §10.1）：租约等待防御归一——leaseWait 缺失/非对象/旧 BE → null
      （整块不渲染，legacy 回落不白屏不报错）；timeline 非数组归一 []；
      字符串字段空串/纯空白视同 null、数值字段非有限数视同 null（1595 D14 同范式） */
  function normalizeLeaseWait(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const str = k => (typeof raw[k] === 'string' && raw[k].trim() !== '') ? raw[k] : null;
    const num = k => (typeof raw[k] === 'number' && Number.isFinite(raw[k])) ? raw[k] : null;
    return {
      status: str('status'), statusLabel: str('statusLabel'),
      conflictType: str('conflictType'), conflictLabel: str('conflictLabel'),
      envLabel: str('envLabel'), purposeLabel: str('purposeLabel'),
      waitMinutes: num('waitMinutes'), sendAttempts: num('sendAttempts'),
      nextRetryAt: str('nextRetryAt'), assistHint: str('assistHint'),
      // REQ-2026-1763（设计 §10.2）：来源与占用者快照 additive 归一——旧 BE 缺字段 → null（徽标显「—」、占用者行不渲染）
      source: str('source'), sourceLabel: str('sourceLabel'),
      holderSnapshot: str('holderSnapshot'), expiresAtSnapshot: str('expiresAtSnapshot'), holderUpdatedAt: str('holderUpdatedAt'),
      timeline: Array.isArray(raw.timeline) ? raw.timeline : [],
    };
  }

  /** REQ-2026-1653（设计 §10.1）：「租约等待·自动唤醒」区块——分类徽标（amber）+ 状态徽标
      （waiting=amber/notified=cyan/recovered=green/manual=red/superseded=gray）+ 环境·用途文本
      + 时间线正序纵向列表 + waiting/notified 等待说明行（等待时长/下次重试/已通知次数，null 显「—」）
      + manual 琥珀 assistHint（role=status，引导既有补充信息提交区，零新写控件）。
      load() 原位重绘随刷新重建；1567 脏守卫与 1595 折叠展开态零改动 */
  function renderLeaseWait(d) {
    leaseWaitHost.innerHTML = '';
    const lw = normalizeLeaseWait(d && d.leaseWait);
    if (!lw) return;
    leaseWaitHost.append(
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 8px;padding-top:12px;border-top:1px dashed var(--line)' },
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText('租约等待·自动唤醒')),
        leaseWaitConflictBadge(lw),
        leaseWaitStatusBadge(lw),
        // REQ-2026-1763（设计 §10.2）：来源徽标 additive（gray，acquire 语义由 title 承载）；旧 BE 缺字段显「—」
        leaseWaitSourceBadge(lw),
        h('span', { class: 'dim', style: 'font-size:12px' }, (lw.envLabel || '—') + ' · ' + (lw.purposeLabel || '—'))));
    // REQ-2026-1763（设计 §10.2）：分类/状态徽标行之后 additive 占用者行（holderSnapshot 缺失/旧 BE 整行不渲染）
    const holderLine = leaseWaitHolderLine(lw);
    if (holderLine) leaseWaitHost.append(holderLine);
    leaseWaitHost.append(leaseWaitTimelineList(lw.timeline));
    if (lw.status === 'waiting' || lw.status === 'notified') {
      leaseWaitHost.append(h('div', { class: 'dim', style: 'font-size:12px;line-height:1.6;margin-top:6px' },
        uiText("已等待 {0} · 下次重试 {1} · 已通知 {2}", (lw.waitMinutes != null ? uiText("{0} 分钟", lw.waitMinutes) : '—'), (lw.nextRetryAt ? fmtQueueTime(lw.nextRetryAt) : '—'), (lw.sendAttempts != null ? uiText("{0} 次", lw.sendAttempts) : '—'))));
    }
    if (lw.assistHint != null) {
      leaseWaitHost.append(h('div', { role: 'status', style: 'color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all;margin-top:6px' }, lw.assistHint));
    }
  }

  /** REQ-2026-1595 结构化诊断区（设计 §2.3.1/§2.3.2）：状态徽标行（逐字保留）+ 10 秒摘要三问
      + 七分区卡片（原因卡通栏，未识别字段显式空态「未识别」）+ kvGrid 辅助信息（逐字保留）。
      原因卡 body：diagnosis.reason 优先，既有三级回落保留为第四级（AC-04 旧事件全文仍可见）；
      全文入口仅当 diagnosis.reason 非 null 且全文存在时显示（D11，避免 body 已是全文时重复展示）。 */
  function renderDiagnosis(d) {
    contextHost.innerHTML = '';
    const tone = (typeof TEAM_TASK_TONE !== 'undefined' && TEAM_TASK_TONE[d.status]) || (d.blocked ? 'red' : 'gray');
    const diag = normalizeDiagnosis(d.diagnosis);
    const reasonFullText = d.blockedReasonFull || d.blockedReason || null;
    const reasonBody = diag.reason || d.blockedReasonFull || d.blockedReason || uiText('团队任务等待人工介入');
    // 摘要答案截断口径（设计 §2.3.1）：超 100 字截断加省略号
    const trunc = s => (s.length > 100 ? s.slice(0, 100) + '…' : s);
    // Q1 走原因回落链（永不空）；Q2/Q3 null 时用静态流程引导文案（UI 文案非提取数据，卡片区仍显「未识别」）
    const summaryRows = [
      [uiText('为什么阻塞'), trunc(diag.reason ?? d.blockedReasonFull ?? d.blockedReason ?? uiText('团队任务等待人工介入'))],
      [uiText('需要做什么'), diag.recommendedAction != null ? trunc(diag.recommendedAction)
        : uiText('暂无推荐方案：可在下方向团队 TL 提交补充信息（决策结论、环境/凭证说明等）协助解阻')],
      [uiText('处理后如何继续'), diag.recoveryCondition != null ? trunc(diag.recoveryCondition)
        : uiText('解阻由团队 TL 在团队内完成；解除后任务自动继续执行，阻塞徽标随轮询自动消失')],
    ];
    const summaryHost = h('div', { style: 'background:var(--bg2);border:1px solid var(--line);border-radius:6px;padding:10px 12px;margin-bottom:10px' },
      h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:6px' }, uiText('10 秒摘要')),
      h('div', { style: 'display:flex;flex-direction:column;gap:4px' },
        summaryRows.map(([q, a]) => h('div', { style: 'display:flex;align-items:baseline;gap:6px' },
          h('span', { style: 'font-size:13px;font-weight:600;white-space:nowrap' }, q + '：'),
          h('span', { style: 'flex:1;min-width:0;font-size:13px;line-height:1.6;word-break:break-all;white-space:pre-wrap' }, a)))));

    // 七分区卡片：固定顺序、2 列网格、原因卡通栏；卡体限高内滚保证七分区首屏齐全（长文内滚阅读）
    const grid = h('div', { style: 'display:grid;grid-template-columns:repeat(2,1fr);gap:10px;margin-bottom:10px' });
    const reasonCard = h('div', { style: 'grid-column:1 / -1;border:1px solid var(--line);border-radius:6px;background:var(--bg1);padding:8px 10px' });
    const reasonTitleRow = h('div', { style: 'display:flex;align-items:center;gap:8px;margin-bottom:4px' },
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('阻塞原因')));
    reasonCard.append(reasonTitleRow,
      h('div', { style: 'font-size:13px;line-height:1.6;word-break:break-all;white-space:pre-wrap;max-height:140px;overflow:auto' }, reasonBody));
    if (diag.reason != null && reasonFullText != null) {
      const fullBlock = h('div', { style: 'display:none;margin-top:8px;padding:8px 10px;background:var(--bg2);border-radius:6px;font-size:12.5px;line-height:1.6;word-break:break-all;white-space:pre-wrap;max-height:240px;overflow:auto' }, reasonFullText);
      const fullBtn = h('button', { class: 'btn sm ghost', 'aria-expanded': 'false', onclick: () => {
        reasonFullExpanded = !reasonFullExpanded;
        fullBlock.style.display = reasonFullExpanded ? '' : 'none';
        fullBtn.textContent = reasonFullExpanded ? uiText('收起原因全文') : uiText('查看原因全文');
        fullBtn.setAttribute('aria-expanded', reasonFullExpanded ? 'true' : 'false');
      } }, uiText('查看原因全文'));
      // 原位重绘后按当前展开态恢复（reasonFullExpanded 跨刷新保持）
      if (reasonFullExpanded) {
        fullBlock.style.display = '';
        fullBtn.textContent = uiText('收起原因全文');
        fullBtn.setAttribute('aria-expanded', 'true');
      }
      reasonTitleRow.append(h('span', { class: 'spacer' }), fullBtn);
      reasonCard.append(fullBlock);
    }
    grid.append(reasonCard);
    [[uiText('影响范围'), diag.impactScope], [uiText('已完成事项'), diag.completedItems], [uiText('已尝试操作'), diag.attemptedActions],
      [uiText('推荐处理方案'), diag.recommendedAction], [uiText('责任角色'), diag.responsibleRole], [uiText('恢复条件'), diag.recoveryCondition]]
      .forEach(([title, val]) => {
        grid.append(h('div', { style: 'border:1px solid var(--line);border-radius:6px;background:var(--bg1);padding:8px 10px' },
          h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:4px' }, title),
          val != null
            ? h('div', { style: 'font-size:13px;line-height:1.6;word-break:break-all;white-space:pre-wrap;max-height:110px;overflow:auto' }, val)
            : h('div', { class: 'dim', role: 'status', style: 'font-size:12.5px' }, uiText('未识别'))));
      });

    contextHost.append(
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px' },
        badge(HDLocale.label(d.statusLabel) || d.status, tone),
        d.blocked ? badge(uiText('阻塞·等人工'), 'amber') : null),
      summaryHost,
      grid,
      kvGrid([
        [uiText('阻塞时间'), h('span', { class: 'mono' }, d.blockedAt ? fmtQueueTime(d.blockedAt) : '—')],
        [uiText('任务 ID'), d.taskId ? copyChip(d.taskId) : h('span', { class: 'dim' }, '—')],
        [uiText('任务室'), h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, d.roomId || '—')],
      ]));
  }

  /** 任务室最近消息区：API 返回 newest-first，反转为时间正序便于阅读；
      读取失败琥珀提示（不阻塞原因展示与提交）；空列表给空态文案 */
  function renderMessages(d) {
    messagesHost.innerHTML = '';
    const msgs = d.messages || {};
    const events = (msgs.events || []).slice().reverse();
    const list = h('div', { style: 'display:flex;flex-direction:column;gap:8px;max-height:280px;overflow:auto' });
    if (msgs.error) {
      list.append(h('div', { role: 'status', style: 'color:var(--amber);font-size:12.5px;line-height:1.6;word-break:break-all' },
        uiText("任务室消息读取失败：{0}（不影响阻塞原因展示与信息提交）", msgs.error)));
    }
    if (!events.length && !msgs.error) {
      list.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无任务室消息')));
    }
    events.forEach(ev => {
      list.append(h('div', { style: 'padding:6px 8px;background:var(--bg2);border:1px solid var(--line);border-radius:6px' },
        h('div', { style: 'display:flex;align-items:baseline;gap:8px;flex-wrap:wrap' },
          h('span', { style: 'font-size:12.5px;font-weight:600' }, ev.senderName || ev.sender),
          h('span', { class: 'mono', style: 'font-size:11.5px;color:var(--ink3)' }, fmtQueueTime(ev.ts))),
        h('div', { style: 'font-size:12.5px;line-height:1.6;color:var(--ink2);word-break:break-all;white-space:pre-wrap;margin-top:2px' }, ev.body || '')));
    });
    messagesHost.append(list);
  }

  /** REQ-2026-1595 D9：折叠区状态同步——容器 display/按钮文案与 aria-expanded/折叠态琥珀提示可见性。
      load() 原位重绘后调用，保持当前展开态（手动刷新/发送后自动刷新不重置）；
      琥珀提示文案与 renderMessages 内部既有提示行逐字一致：折叠态头部可见、展开态内部承载，净效果始终可见 */
  function syncMessagesSection(d) {
    messagesWrap.style.display = messagesExpanded ? '' : 'none';
    expandBtn.textContent = messagesExpanded ? uiText('收起') : uiText('展开');
    expandBtn.setAttribute('aria-expanded', messagesExpanded ? 'true' : 'false');
    const msgs = (d && d.messages) || {};
    const headError = !messagesExpanded && !!msgs.error;
    messagesErrorHost.style.display = headError ? '' : 'none';
    messagesErrorHost.textContent = headError ? uiText("任务室消息读取失败：{0}（不影响阻塞原因展示与信息提交）", msgs.error) : '';
  }

  /** 刷新后阻塞已解除：提示当前状态并禁用提交区（此时 submit 会 422）。
      提示置于 sticky 提交区内首行：提交区吸附滚动底边时不会遮罩本提示（首屏可见） */
  function renderNotice(d) {
    noticeHost.innerHTML = '';
    if (d.blocked === false) {
      noticeHost.append(h('div', { style: 'margin:0 0 8px;color:var(--green);font-size:12.5px;line-height:1.6' },
        uiText("阻塞已解除（当前：{0}），无需提交补充信息", (HDLocale.label(d.statusLabel) || d.status))));
    }
  }

  /** 字数计数 + 发送按钮/输入框禁用态同步（trim 口径与后端 zod 一致；超限不禁用——点击时红 toast 拦截） */
  function syncSendState() {
    const len = ta.value.trim().length;
    countEl.textContent = len + '/2000';
    countEl.style.color = len > 2000 ? 'var(--red)' : '';
    const unblocked = !!detail && detail.blocked === false;
    // REQ-2026-1567 U3（设计 D1）：解阻改 readOnly 替代 disabled——保留已输入内容的选中复制；
    // 发送中防编辑口径不变；发送按钮禁用与发送前守卫逐字不变
    ta.disabled = sending;
    ta.readOnly = unblocked;
    sendBtn.disabled = sending || unblocked || len === 0;
  }
  ta.addEventListener('input', syncSendState);

  /* ---------- REQ-2026-1567 N1：未发送内容关闭守卫（设计 §1.1） ----------
     dirty 与字数计数/发送拦截同口径（trim）；空/纯空白直接关，不弹确认。
     确认层按 queueConfirmDlg 模式用 modal() 独立构建（设计 D4：不改共享 queueConfirmDlg，
     其存量调用方零影响）：两按钮均仅关自身，底层队列弹框/详情页保留（REQ-2026-1048 堆叠先例）。 */
  let confirmPending = false; // 确认层已在途时不重复堆叠（路由拦截重入保护，设计 §1.2.2）
  function isDirty() { return ta.value.trim().length > 0; }
  function requestClose() {
    if (!isDirty()) { dlg.close(); return; }
    openDiscardConfirm('close', () => dlg.close());
  }
  /** 丢弃确认层：scene='close'（footer 关闭）| 'leave'（路由切换）；onDiscard 为放弃分支动作 */
  function openDiscardConfirm(scene, onDiscard) {
    if (confirmPending) return;
    confirmPending = true;
    // 弹确认前快照光标与滚动（textarea 失焦后 selectionStart/End 仍保留最后光标位置）
    const snap = { start: ta.selectionStart, end: ta.selectionEnd, scrollTop: ta.scrollTop };
    const mm = modal({
      title: uiText('未发送的补充信息'), width: 420,
      body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
        uiText("需求「{0}」存在未发送的补充信息，{1}后内容将丢弃且无法恢复。", idOrCode, (scene === 'leave' ? uiText('离开页面') : uiText('关闭')))),
      footer: [
        h('button', { class: 'btn', onclick: () => {
          mm.close(); confirmPending = false;
          // 继续编辑：仅关确认层；按快照恢复焦点/光标/滚动——preventScroll 防焦点滚动，
          // setSelectionRange 可能滚动光标入视口，故 scrollTop 最后显式恢复
          if (ta.isConnected) {
            ta.focus({ preventScroll: true });
            ta.setSelectionRange(snap.start, snap.end);
            ta.scrollTop = snap.scrollTop;
          }
        } }, uiText('继续编辑')),
        h('button', { class: 'btn danger', onclick: () => { mm.close(); confirmPending = false; onDiscard(); } }, uiText('放弃并关闭')),
      ],
    });
  }

  /** 拉取阻塞详情并原位重绘（不关对话框）。showLoading=true 仅首次打开用；
      手动刷新/发送后自动刷新走原位重绘，失败时已有内容保持并红 toast 提示 */
  async function load(showLoading) {
    if (loading) return;
    loading = true;
    refreshBtn.disabled = true;
    if (showLoading) {
      loadingHost.style.display = '';
      errorHost.style.display = 'none';
      contentHost.style.display = 'none';
    }
    try {
      const d = await API.getRequirementBlockedDetail(idOrCode);
      detail = d;
      renderDiagnosis(d);
      // REQ-2026-1653（设计 §10.1）：租约等待区块随原位重绘同批重建（旧 BE 缺 leaseWait 整块不渲染）
      renderLeaseWait(d);
      renderMessages(d);
      // REQ-2026-1595 D9 结构性挂载：原位重绘后恢复折叠区展开态与琥珀提示可见性（load 其余语义逐字不变）
      syncMessagesSection(d);
      renderNotice(d);
      loadingHost.style.display = 'none';
      errorHost.style.display = 'none';
      contentHost.style.display = '';
      syncSendState();
    } catch (e) {
      if (showLoading || !detail) {
        // 首次加载失败：对话框内展示错误与重试入口（footer 关闭始终可用）
        loadingHost.style.display = 'none';
        contentHost.style.display = 'none';
        errorHost.style.display = '';
        errorHost.innerHTML = '';
        errorHost.append(
          h('div', { style: 'color:var(--red);font-size:13px;line-height:1.7;word-break:break-all' }, uiText("阻塞详情加载失败：{0}", e.message)),
          h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: () => load(true) }, icon('refresh', 13), uiText('重试')));
      } else {
        toast(uiText("刷新失败：{0}", e.message), 'red');
      }
    } finally {
      loading = false;
      refreshBtn.disabled = false;
    }
  }

  sendBtn.addEventListener('click', async () => {
    if (sending) return;
    const msg = ta.value.trim();
    if (!msg) { toast(uiText('补充信息不能为空'), 'red'); return; }
    if (msg.length > 2000) { toast(uiText('补充信息不能超过 2000 字'), 'red'); return; }
    if (detail && detail.blocked === false) { toast(uiText('阻塞已解除，无需提交补充信息'), 'amber'); return; }
    sending = true;
    sendBtn.replaceChildren(spinner(), uiText('发送中…'));
    syncSendState();
    try {
      await API.submitRequirementBlockedAssist(idOrCode, msg);
      toast(uiText('补充信息已发送给团队 TL（已 @ 唤醒）'));
      ta.value = '';
      sending = false;
      sendBtn.replaceChildren(icon('chat', 14), uiText('发送'));
      syncSendState();
      // 自动刷新消息区：原位展示刚发送的消息（不关对话框）
      load(false);
    } catch (e) {
      sending = false;
      sendBtn.replaceChildren(icon('chat', 14), uiText('发送'));
      syncSendState();
      // 超时类失败上游可能已发送成功（契约 §1.6）：提示先刷新核查再重试，避免重复消息
      const hint = /超时/.test(e.message || '') ? uiText('（可能已发送，请刷新核查后再重试）') : '';
      toast(uiText("发送失败：{0}{1}", (e.message || uiText('未知错误')), hint), 'red');
    }
  });

  contentHost.append(
    contextHost,
    // REQ-2026-1653（设计 §10.1）：租约等待区块——诊断区之后、消息区之前（legacy 回落时为空节点）
    leaseWaitHost,
    // REQ-2026-1595 §2.3.3：头行常显（标题+说明+既有刷新按钮移入头行+折叠按钮）；
    // 原始消息与技术轨迹单一折叠区承载（D8：技术轨迹即房间消息内 agent 工具回显，无独立数据源，不按发送者拆分）
    h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 8px;padding-top:12px;border-top:1px dashed var(--line)' },
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('任务室原始消息与技术轨迹')),
      h('span', { class: 'dim', style: 'font-size:12px' }, uiText('含 agent 工具回显与执行轨迹')),
      h('span', { class: 'spacer' }),
      refreshBtn,
      expandBtn),
    messagesErrorHost,
    messagesWrap,
    // 提交区 sticky 吸附滚动底边：原因全文+消息列表较长时 body 出现滚动，
    // 保证「发送」主操作与字数计数首屏可见（不新增 CSS，仅内联 style；背景取 modal 同色 --bg1 遮罩下方内容）；
    // 解阻提示 noticeHost 置于区内首行，随提交区一同首屏可见
    // REQ-2026-1489：浏览者无提交能力，sticky 区改为只读提示（上下文/消息区照常只读展示）
    canAssist
      ? h('div', { style: 'position:sticky;bottom:0;margin-top:14px;padding:12px 0 14px;border-top:1px dashed var(--line);background:var(--bg1)' },
        noticeHost,
        field({ label: uiText('向团队 TL 提交补充信息'), control: ta,
          hint: uiText('发送后将在任务室 @ 团队 TL 并写入需求时间线；解阻仍由 TL 在团队内完成') }),
        h('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px' },
          countEl, h('span', { class: 'spacer' }), sendBtn))
      : h('div', { style: 'position:sticky;bottom:0;margin-top:14px;padding:12px 0 14px;border-top:1px dashed var(--line);background:var(--bg1)' },
        h('div', { class: 'hint' }, uiText('你是该项目的浏览者，仅可只读浏览阻塞详情，不能提交补充信息'))));

  const dlg = modal({
    title: uiText("阻塞详情 · 需求 {0}", idOrCode),
    width: 720,
    body: h('div', null, loadingHost, errorHost, contentHost),
    // 仅关自身（REQ-2026-1048 堆叠先例）：底层队列弹框/详情页保持打开；
    // REQ-2026-1567 C1：经统一关闭守卫 requestClose——dirty 堆叠确认，空/纯空白直接关
    footer: [h('button', { class: 'btn', onclick: () => requestClose() }, uiText('关闭'))],
  });
  // REQ-2026-1567 N2：路由切换脏守卫注册（设计 §2.1，仿 _hdOnRemove 钩子先例）：
  // 仅本弹窗注册；浏览者无提交区（ta 不挂载、值恒空）不注册（设计 D7）；
  // 属性随 overlay 移除自动退出 closeAllModals 扫描，无需显式注销；
  // 放弃后先关自身再重放 render() 完成导航（读最新 hash，守卫已失效，无死循环，设计 D5）
  if (canAssist) {
    dlg.overlay._hdCloseGuard = {
      isDirty,
      onIntercept: () => openDiscardConfirm('leave', () => { dlg.close(); render(); }),
    };
  }
  syncSendState();
  load(true);
  return dlg;
}

function retryEntry(projectId, it, refresh) {
  // 堆叠确认框（REQ-2026-1048）：仅关闭自身，重试后队列弹框保持打开
  queueConfirmDlg({
    title: uiText('重试发送'), danger: false, okText: uiText('确认重试'),
    text: uiText("将重新发送需求「{0}」给团队 TL（生成新的 task）。若该需求的依赖已全部满足（或按排队顺序轮到它），会立即自动发送。", it.requirementCode),
    onOk: () => {
      API.retryQueueEntry(projectId, it.id)
        .then(r => {
          toast(r.action === 'dispatched'
            ? uiText("已重试并发送（taskId={0}）", r.taskId)
            : r.action === 'failed' ? uiText("重试发送失败：{0}", (r.error || ''))
              : uiText("已重试：已重新入队{0}", (r.error ? uiText("，发送失败：{0}", r.error) : '')),
          r.action === 'failed' ? 'red' : 'green');
          refresh();
        })
        .catch(e => toast(uiText("重试失败：{0}", e.message), 'red'));
    },
  });
}

/** 立即派发：pending 条目直接发送团队 TL，与在途任务并行执行（其它排队需求的顺序/位置不受影响）；
 *  未满足的依赖会被越过并标记为已忽略 */
function dispatchNowEntry(projectId, it, refresh) {
  const waiting = (it.deps || []).filter(d => d.state === 'pending' && !d.satisfied);
  // 堆叠确认框（REQ-2026-1048）：仅关闭自身，派发后队列弹框保持打开
  queueConfirmDlg({
    title: uiText('立即派发'), danger: false, okText: uiText('确认派发'),
    text: uiText("将直接把需求「{0}」发送给团队 TL 创建 Task，与在途任务并行执行；其它排队需求的顺序与位置不受影响。{1}", it.requirementCode, (waiting.length
        ? uiText("注意：该需求还在等待 {0} 完成，立即派发将越过这些依赖（标记为已忽略）。", waiting.map(d => d.code).join(HDLocale.listSeparator))
        : '')),
    onOk: () => {
      API.dispatchQueueEntry(projectId, it.id)
        .then(r => {
          toast(r.action === 'dispatched'
            ? uiText("已立即派发（taskId={0}）", r.taskId)
            : uiText("派发失败：{0}", (r.error || '')),
          r.action === 'dispatched' ? 'green' : 'red');
          refresh();
        })
        .catch(e => { toast(uiText("立即派发失败：{0}", e.message), 'red'); refresh(); });
    },
  });
}

/* ---------- REQ-2026-1756：行内「复制排查信息」紧凑入口（REQ-2026-1784 迁移至需求列） ----------
   仅当 it.requirementCode && it.teamTaskId 同真才渲染（缺任一返回 null，完全不出现、不置灰、不占位），
   REQ-2026-1784 纯位置迁移：挂载点由「任务ID列既有 copyChip 之后」改为「需求列 requirementCode 文本之后」
   内联挂载（图标级，gap 4px 垂直居中；不新增列、不改列宽/行高/表格结构；
   函数体 onclick/复制 payload/tooltip/aria-label/键盘处理逐字不变，仅移动位置、不改语义）。
   点击一次 copyText 写入恰好两行纯文本：「需求编号：<requirementCode>」换行「任务 ID：<teamTaskId>」，
   无第三项、无末尾空行、长 ID 不截断；成功/失败沿用 copyText 返回值走既有 toast 通道（不引入新提示组件）。
   键盘可达与事件隔离照抄 copyChip 模式（REQ-2026-1566）：role=button/tabindex=0/aria-label、
   Enter/Space 触发、onclick/onkeydown stopPropagation，防冒泡至 table() 整行 onRow 跳转/误关弹框。
   闭包仅捕获渲染时本行 it 的两个字段值（拼好的文本常量）——不依赖行号/全局索引/渲染缓存，
   轮询刷新/翻页/排序后重渲重建，天然取当前行正确配对，无跨行串行。 */
function queueCopyPairBtn(it) {
  if (!(it && it.requirementCode && it.teamTaskId)) return null;
  // 渲染时固定本行两字段值：恰好两行、无末尾空行、完整不截断
  const text = uiText("需求编号：{0}\n任务 ID：{1}", it.requirementCode, it.teamTaskId);
  // 鼠标与键盘共用复制逻辑：成功 green 含「已复制」，失败 red 既有文案（同 copyChip 口径）
  const doCopy = () => copyText(text).then(ok => toast(ok ? uiText('已复制排查信息') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red'));
  return h('span', {
    role: 'button',
    tabindex: '0',
    title: uiText('复制排查信息（需求编号 + 任务 ID）'),
    'aria-label': uiText('复制排查信息（需求编号 + 任务 ID）'),
    style: 'display:inline-flex;align-items:center;flex:none;cursor:pointer;color:var(--ink2)',
    onclick: e => { e.stopPropagation(); doCopy(); },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); doCopy(); } },
  }, icon('hd-copy', 16));
}

/* ---------- 队列表格主体（弹框内共用；refresh 为操作/自动刷新回调） ----------
   REQ-2026-1445：items 参数语义保持全量；第 5 参 page 指定展示页（缺省按第 1 页）。
   REQ-2026-1500：函数内部先取活跃视图副本 activeQueueItems(items)（仅 pending/sent/failed，
   enqueuedAt 降序），再对副本做每页 QUEUE_PAGE_SIZE 条切片；全量 items 不被修改。
   render 回调内的全局口径消费点（queueActions 上移下移/添加依赖候选、队列状态列 pendingRank 回落）
   继续引用全量 items，跨页位次与操作语义不受过滤/分页影响。 */
function queueTableBody(items, error, projectId, refresh, page) {
  const p = Math.max(1, page || 1);
  const active = activeQueueItems(items);
  const pageItems = active.slice((p - 1) * QUEUE_PAGE_SIZE, p * QUEUE_PAGE_SIZE);
  const tbl = table({
    cols: [
      { label: '#', w: '40px' }, { label: uiText('需求'), w: '210px' }, { label: uiText('队列状态'), w: '104px' },
      // REQ-2026-1547：「执行团队」列置队列状态与依赖之间（ARCH 定稿 index 3，宽 120px）
      { label: uiText('执行团队'), w: '120px' },
      { label: uiText('依赖'), w: '230px' }, { label: uiText('Agent 任务'), w: '150px', cls: 'mono' }, { label: uiText('入队时间'), w: '92px' },
      { label: uiText('发送时间'), w: '92px' }, { label: uiText('完成 / 说明') }, { label: uiText('操作'), w: '230px' },
    ],
    rows: pageItems,
    render: it => [
      // # 列（REQ-2026-1500）：展示序号 = 活跃视图内索引+1（跨页连续，第 2 页第 1 行 = 6）；
      // 不再消费 pendingRank / position——pending 真实排队位次改在队列状态列「排队第 N 位」呈现
      h('span', { class: 'num' }, String(active.indexOf(it) + 1)),
      // REQ-2026-1784：「复制排查信息」入口自「Agent 任务」列迁移至需求编号右侧内联挂载（纯位置迁移）——
      // inline-flex + gap:4px + align-items:center 使按钮紧随编号文本且垂直居中；max-width:100% + min-width:0
      // 收口 210px 列内溢出，入口自身 flex:none 不被压缩，长编号自然换行时按钮仍紧随其后；
      // 标题 cell-sub 独立一行不受挤压，列宽定义/行高/表格结构不变；缺值时 queueCopyPairBtn 返回 null 不占位
      h('div', null,
        h('div', { class: 'cell-main mono', style: 'display:flex;align-items:center;gap:4px;white-space:nowrap' },
          it.requirementCode, queueCopyPairBtn(it)),
        h('div', { class: 'cell-sub' }, it.title)),
      queueStatusCell(it, items),
      // REQ-2026-1547：执行团队 = API items[].teamName 原样展示（排队行=入队绑定团队，已发送行=派发回写团队）；
      // falsy（null/undefined/''）→「—」+ title 兜底口径提示（旧数据入队未绑定、派发回落首团队），不编造团队名；
      // 长名沿用既有 .truncate 类 + inline-block min/max-width 约束（REQ-2026-1473 防竖排单字列模式），全文经 title 查看，零新增 CSS
      // REQ-2026-1563（D1）：workspaceId 非空时行内追加「 · maskWsId(ws)」脱敏标识（maskWsId 全局共用，
      // views-requirements.js 顶层定义、加载序在前），title 悬浮 = 团队名 · 完整 ws；
      // 无 ws → 仅团队名（现状）；无团队归属「—」兜底不单独展示 ws、不误标（后端 D2：绑定快照 ?? team_id 精确命中，未命中 null）
      it.teamName
        ? h('span', { class: 'truncate',
            title: it.workspaceId ? it.teamName + ' · ' + it.workspaceId : it.teamName,
            style: 'display:inline-block;min-width:64px;max-width:88px;vertical-align:middle' },
            it.workspaceId ? it.teamName + ' · ' + maskWsId(it.workspaceId) : it.teamName)
        : h('span', { class: 'dim',
            title: uiText('未记录团队归属：旧数据入队时未绑定团队，派发时回落项目首个已导入团队') }, '—'),
      depCell(projectId, it, refresh),
      // REQ-2026-1784：「复制排查信息」入口已迁移至需求列需求编号右侧（见上），本列仅保留单值 copyChip，
      // 恢复 REQ-2026-1756 之前的单芯片形态（无包裹容器）；缺 teamTaskId 时「—」兜底逐字不变（不置灰、不占位），
      // 列宽 150px/cls:mono/表格结构不变
      it.teamTaskId ? copyChip(it.teamTaskId) : h('span', { class: 'dim' }, '—'),
      h('span', { class: 'num' }, fmtQueueTime(it.enqueuedAt)),
      h('span', { class: 'num' }, it.sentAt ? fmtQueueTime(it.sentAt) : '—'),
      h('div', null,
        it.status === 'failed'
          ? h('span', { style: 'color:var(--red);font-size:12px;line-height:1.5' }, it.error || uiText('执行失败'))
          : it.status === 'cancelled'
            // 已取消终态说明（REQ-2026-1468）：灰色两行——取消时刻 + 原因摘要（error 列复用），
            // 样式参照 completed 弱化，不与 failed 红 / blocked 琥珀语义混淆
            ? h('div', { style: 'color:var(--ink2);font-size:12px;line-height:1.5;word-break:break-all' },
              h('div', { class: 'num' }, fmtQueueTime(it.completedAt)),
              h('div', null, it.error || uiText('任务已取消')))
            : (it.status === 'sent' && it.teamTaskStatus === 'blocked')
              // 阻塞原因摘要（REQ-2026-1025）：后端透传内存态缓存摘要，无摘要回落默认文案
              // REQ-2026-1473 布局修复：inline-block + min/max-width 约束单元格最小/最大内容宽——
              // 表格 auto 布局下纯 break-all  span 的 min-content 仅 1 字，会把本列挤成竖排单字列（改前基线即存在）；
              // 约束后摘要横向换行可读，全文另经「阻塞详情」对话框展示。不截断文本（回归断言取全文不受影响）
              ? h('span', { style: 'display:inline-block;min-width:180px;max-width:340px;color:var(--amber);font-size:12px;line-height:1.5;word-break:break-all' },
                  it.teamTaskBlockedReason || uiText('团队任务等待人工介入'))
              : (it.status === 'sent' && it.error)
                // REQ-2026-1558（设计 §3.3/§6.1）：sent 条目瞬态同步错误——error 文本原样展示为同步提示
                // （琥珀色，非 failed 红）；条目保持「已发送」，下一轮 30s 轮询自动重试，不渲染为失败态；
                // 布局约束沿用上方 blocked 摘要同款（防表格 auto 布局竖排单字列）
                ? h('span', { style: 'display:inline-block;min-width:180px;max-width:340px;color:var(--amber);font-size:12px;line-height:1.5;word-break:break-all',
                    title: uiText('同步提示：任务同步暂不可用，条目保持执行中，下一轮轮询自动重试') }, it.error)
                : h('span', { class: 'num' }, it.completedAt ? fmtQueueTime(it.completedAt) : '—')),
      h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' }, ...queueActions(projectId, it, items, refresh)),
    ],
    // REQ-2026-1503：队列行详情入口改规范深链（projectId 形参为队列所属项目，权威 pid）
    onRow: it => navigate('/projects/' + projectId + '/requirements/' + it.requirementCode),
    // 空态分两种（REQ-2026-1500）：全量为空 → 既有引导文案；
    // 全量非空但活跃为 0（全部终态历史）→ 历史不计入列表说明（汇总条仍显示全量历史计数）
    empty: error
      ? uiText("队列加载失败：{0}", error)
      : (items.length && !active.length)
        ? uiText('队列中没有在队条目（排队中/已发送/失败）；已完成/已取消历史不计入列表。')
        : uiText('队列为空：在「需求管理」列表点「发送需求队列」，需求即进入当前项目的队列；互不依赖的需求会并行发送给团队。'),
  });
  // REQ-2026-1500：终态行 opacity 弱化循环已删除——completed/cancelled 不再进入 pageItems，
  // 弱化逻辑失去作用对象（活跃视图过滤替代视觉弱化）
  return h('div', { class: 'panel-b flush' }, tbl);
}

/* ---------- 队列实时汇总条（REQ-2026-1444） ----------
   与表格同一份 items 按状态计数：排队中 = pending、已发送 = sent、已完成 = completed；
   failed 不计入三项（仍正常列在表格中）。置于表格上方，随既有刷新路径同批重渲染。 */
function queueSummaryBar(items, diagOverview) {
  const count = s => items.filter(x => x.status === s).length;
  const num = (tone, n) => h('span', { class: 'mono', style: 'color:var(--' + tone + ');font-weight:600' }, String(n));
  // REQ-2026-1653（设计 §10.3）：租约等待不占并发注记（additive，第二参可选）——
  // 诊断未加载/旧 BE 缺 leaseWaitExcludedCount → 不渲染（零回归）；已发送计数原义保留
  const excluded = diagOverview && typeof diagOverview.leaseWaitExcludedCount === 'number' && diagOverview.leaseWaitExcludedCount > 0
    ? diagOverview.leaseWaitExcludedCount : 0;
  return h('div', {
    style: 'display:flex;align-items:center;flex-wrap:wrap;gap:4px;padding:10px 16px;border-bottom:1px solid var(--line);font-size:12.5px;color:var(--ink2)',
  },
    uiText('排队中 '), num('amber', count('pending')),
    h('span', { class: 'dim', style: 'margin:0 4px' }, '·'),
    uiText('已发送 '), num('cyan', count('sent')),
    h('span', { class: 'dim', style: 'margin:0 4px' }, '·'),
    uiText('已完成 '), num('green', count('completed')),
    excluded > 0 ? h('span', { class: 'dim', style: 'margin:0 4px' }, '·') : null,
    excluded > 0 ? h('span', { class: 'dim' }, uiText("租约等待 {0} 不占并发", excluded)) : null);
}

/* ---------- 队列分页条（REQ-2026-1445；REQ-2026-1488 新增页码跳转下拉） ----------
   仅活跃条目（REQ-2026-1500 过滤后）N>5 且加载成功时由 renderQueue 渲染；每页固定 QUEUE_PAGE_SIZE 条，
   不做页码数字按钮窗口、不做每页条数选择器（REQ-2026-1488 对决策③的有意增量调整：
   只加「跳至第 N 页」下拉，选项完整覆盖 1..totalPages，默认选中当前页）。
   翻页/跳页均为纯展示层动作：走同一 go() 边界守卫后只改页码本地重渲染，不发请求、不显示加载态。
   totalPages 变化时分页条随 renderQueue 整条重建，下拉选项集与选中值自然收敛（含越界钳制回退）。
   样式复用既有 token：btn sm ghost 按钮、select .ti、12.5px var(--ink2) 文本（对比度 ≥7:1，
   不用 .dim/--ink3）、全部 h() 内联样式，不新增 CSS；下拉固定宽度包装防长页数撑破布局。 */
function queuePagerBar(total, page, totalPages, onPage) {
  // 点击回调内再做一次边界守卫：越界或同页点击无效（禁用态之外的双保险）；
  // REQ-2026-1488：跳页下拉 onChange 复用同一守卫，与上/下一页完全同路径
  const go = p => { if (p >= 1 && p <= totalPages && p !== page) onPage(p); };
  // 跳页下拉（REQ-2026-1488）：选项完整覆盖 1..totalPages（value 用字符串，select() 严格相等判定选中）；
  // select() 不透传 aria 属性，按 views-overview.js 每页条数下拉先例创建后 setAttribute 补 aria-label
  const jumpSel = select({
    options: Array.from({ length: totalPages }, (_, i) => ({ value: String(i + 1), label: uiText("第 {0} 页", (i + 1)) })),
    value: String(page),
    onChange: v => go(Number(v)),
  });
  jumpSel.setAttribute('aria-label', uiText('跳至第几页'));
  return h('div', {
    role: 'navigation', 'aria-label': uiText('需求队列分页'),
    style: 'display:flex;align-items:center;gap:8px;margin-top:10px;flex-wrap:wrap',
  },
    h('span', { style: 'font-size:12.5px;color:var(--ink2)' },
      uiText("共 {0} 条 · 第 {1}/{2} 页", total, page, totalPages)),
    h('div', { style: 'flex:1' }),
    h('button', { class: 'btn sm ghost', disabled: page <= 1 ? true : null,
      onclick: () => go(page - 1) }, uiText('上一页')),
    h('button', { class: 'btn sm ghost', disabled: page >= totalPages ? true : null,
      onclick: () => go(page + 1) }, uiText('下一页')),
    // 「跳至」前缀 + 固定宽度包装（width:110px;flex:none，同需求列表分页条先例）：长页数不撑破布局
    h('span', { style: 'font-size:12.5px;color:var(--ink2);flex:none' }, uiText('跳至')),
    h('div', { style: 'width:110px;flex:none' }, jumpSel));
}

/* ---------- 周期优化面板（2026-12-17 两设计文档：依赖图谱保鲜 + 热点文件独占拆分） ----------
   入口：队列弹框 footer「周期优化」按钮。两任务默认关闭（opt-in）、保存即生效；
   manager 可改配置/批准/驳回/中止，developer 可手动触发，viewer 只读。
   关闭只停新触发，不中止在途工作（统一契约）；独占暂停期间手动启动锁定，中止出口始终可用。 */
const PLAN_META = {
  analyzing:  { label: uiText('分析中'),     tone: 'cyan'  },
  reported:   { label: uiText('待审批'),     tone: 'amber' },
  approved:   { label: uiText('待派发'),     tone: 'cyan'  },
  dispatched: { label: uiText('独占执行中'), tone: 'cyan'  },
  finalizing: { label: uiText('更新依赖中'), tone: 'cyan'  },
  completed:  { label: uiText('已完成'),     tone: 'green' },
  failed:     { label: uiText('失败'),       tone: 'red'   },
  rejected:   { label: uiText('已驳回'),     tone: 'gray'  },
  aborted:    { label: uiText('已中止'),     tone: 'gray'  },
};

function planBadge(status) {
  const m = PLAN_META[status] || { label: status, tone: 'gray' };
  return badge(m.label, m.tone);
}

/** 批准（堆叠确认，明示独占语义）；done = 成功后回调（刷新面板/队列） */
function approveRefactorAction(planId, done) {
  queueConfirmDlg({
    title: uiText('批准独占拆分'), okText: uiText('确认批准'),
    text: uiText('批准后产线进入「重构独占暂停」：等待全部在途需求收敛 → 自动派发拆分任务 → 完成后自动更新代码索引与排队依赖并恢复产线。期间手动启动不可用（可随时中止）；拆分失败也会自动恢复。确认批准？'),
    onOk: () => {
      API.approveRefactorPlan(planId)
        .then(() => { toast(uiText('已批准：产线进入独占暂停保护')); done && done(); })
        .catch(e => toast(uiText("批准失败：{0}", e.message), 'red'));
    },
  });
}

function rejectRefactorAction(planId, done) {
  queueConfirmDlg({
    title: uiText('驳回报告'), okText: uiText('确认驳回'),
    text: uiText('驳回后该文件进入冷却期（期内不再自动立项）；冷却期满或手动扫描可重新分析。'),
    onOk: () => {
      API.rejectRefactorPlan(planId)
        .then(() => { toast(uiText('已驳回')); done && done(); })
        .catch(e => toast(uiText("驳回失败：{0}", e.message), 'red'));
    },
  });
}

function abortRefactorAction(planId, done) {
  queueConfirmDlg({
    title: uiText('中止拆分并恢复'), danger: true, okText: uiText('确认中止'),
    text: uiText('将中止当前热点拆分重构（在途则取消 AgentCore 团队任务），并立即恢复产线自动派发；指向拆分需求的等待边一并解除。此操作不可逆，冷却期满后可重新发起。'),
    onOk: () => {
      API.abortRefactorPlan(planId, uiText('用户中止拆分'))
        .then(() => { toast(uiText('已中止拆分，产线已恢复')); done && done(); })
        .catch(e => toast(uiText("中止失败：{0}", e.message), 'red'));
    },
  });
}

/** 报告弹框：Markdown 原文（pre-wrap）+ 跨项目警示 + 按状态显隐的操作 */
function openRefactorReport(projectId, planId, onChanged) {
  const host = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载报告…')));
  const dlg = modal({
    title: uiText("瓶颈分析报告 #{0}", planId), width: 760, body: host,
    footer: [h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('关闭'))],
  });
  (async () => {
    try {
      const r = await API.getRefactorPlan(planId);
      const p = r.plan; const ev = r.evidence || {};
      const canManage = canManageProject(DB.projects.find(x => x.id === projectId));
      const done = () => { dlg.close(); onChanged && onChanged(); };
      host.innerHTML = '';
      host.append(
        h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:10px' },
          planBadge(p.status),
          h('span', { class: 'mono', style: 'font-size:12.5px;word-break:break-all' }, p.filePath),
          h('span', { class: 'dim', style: 'font-size:12px' }, uiText("阻塞需求 {0} 个", p.blockedCount))),
        ev.crossProjects && ev.crossProjects.length
          ? h('div', { class: 'hint', style: 'color:var(--amber);margin-bottom:8px' },
            uiText("⚠ 跨项目共享仓库：{0} 也有未完成队列，独占是项目级的，请协调后再批准", ev.crossProjects.map(x => x.name).join(HDLocale.listSeparator)))
          : null,
        h('pre', { style: 'white-space:pre-wrap;word-break:break-all;font-size:12.5px;line-height:1.7;background:var(--bg2);border:1px solid var(--line);border-radius:8px;padding:12px;max-height:420px;overflow:auto;margin:0' },
          r.report || uiText('（无报告）')),
        p.error ? h('div', { style: 'color:var(--red);font-size:12.5px;margin-top:8px' }, p.error) : null);
      const actions = h('div', { style: 'display:flex;gap:8px;margin-top:12px;flex-wrap:wrap' });
      if (canManage && p.status === 'reported') {
        actions.append(
          h('button', { class: 'btn primary', onclick: () => approveRefactorAction(planId, done) }, uiText('批准并独占执行')),
          h('button', { class: 'btn', onclick: () => rejectRefactorAction(planId, done) }, uiText('驳回')));
      }
      if (canManage && (p.status === 'approved' || p.status === 'dispatched')) {
        actions.append(h('button', { class: 'btn danger', onclick: () => abortRefactorAction(planId, done) }, uiText('中止拆分并恢复')));
      }
      if (actions.childNodes.length) host.append(actions);
    } catch (e) {
      host.innerHTML = '';
      host.append(h('div', { style: 'color:var(--red);font-size:13px' }, uiText("报告加载失败：{0}", e.message)));
    }
  })();
}

/** 设置分组卡片（标题 + 说明 + 字段行 + 操作行） */
function optGroup(title, desc, fields, actions) {
  return h('div', { style: 'border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:12px' },
    h('div', { style: 'font-weight:600;font-size:13.5px;margin-bottom:2px' }, title),
    h('div', { class: 'dim', style: 'font-size:12px;margin-bottom:10px;line-height:1.6' }, desc),
    h('div', { style: 'display:flex;gap:10px;flex-wrap:wrap;align-items:flex-end' }, ...fields),
    h('div', { style: 'display:flex;gap:8px;margin-top:10px;flex-wrap:wrap' }, ...actions));
}

/** 周期优化面板：依赖保鲜设置 + 热点拆分设置 + 拆分计划列表 */
async function openPeriodicOptModal(projectId, onChanged) {
  const proj = DB.projects.find(p => p.id === projectId);
  const canManage = canManageProject(proj);
  const canDevelop = canDevelopProject(proj);
  const host = h('div', null);
  const dlg = modal({
    title: uiText("周期优化 · {0}", (proj ? proj.name : '')), width: 920, body: host,
    footer: [
      h('button', { class: 'btn sm ghost', onclick: () => load() }, icon('hd-refresh', 16), uiText('刷新')),
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('关闭')),
    ],
  });
  const afterChange = () => { load(); onChanged && onChanged(); };

  async function load() {
    host.innerHTML = '';
    host.append(h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载周期优化配置…')));
    try {
      const [depR, refR, plansR] = await Promise.all([
        API.getDepRefreshSettings(projectId), API.getRefactorSettings(projectId), API.listRefactorPlans(projectId),
      ]);
      const dep = depR.settings, ref = refR.settings, plans = plansR.items || [];
      host.innerHTML = '';
      host.append(h('div', { class: 'hint', style: 'margin-bottom:10px' },
        uiText('两个周期任务默认关闭；开启后按配置间隔运行，保存即生效无需重启。关闭只停新触发，不中止在途工作。')));

      /* —— 依赖图谱保鲜 —— */
      const depEnabled = select({ options: [{ value: 'on', label: uiText('开') }, { value: 'off', label: uiText('关') }], value: dep.enabled ? 'on' : 'off', disabled: !canManage });
      const depInterval = input({ type: 'number', value: String(dep.intervalMinutes), disabled: !canManage });
      const depAge = input({ type: 'number', value: String(dep.maxAgeHours), disabled: !canManage });
      const depCap = input({ type: 'number', value: String(dep.maxPerCycle), disabled: !canManage });
      [depInterval, depAge, depCap].forEach(el => { el.style.width = '90px'; });
      const depSave = h('button', { class: 'btn sm primary', disabled: !canManage ? true : null, onclick: () => {
        API.setDepRefreshSettings(projectId, {
          enabled: depEnabled.value === 'on', intervalMinutes: Number(depInterval.value),
          maxAgeHours: Number(depAge.value), maxPerCycle: Number(depCap.value),
        }).then(() => { toast(uiText('依赖保鲜设置已保存')); afterChange(); })
          .catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, uiText('保存'));
      const depTrigger = h('button', { class: 'btn sm ghost', disabled: !canDevelop ? true : null, onclick: () => {
        API.triggerDepRefresh(projectId)
          .then(r => {
            toast(uiText("保鲜完成：刷新 {0} 条{1}", r.refreshed, (r.reasons && r.reasons.length ? '（' + r.reasons.join('；') + '）' : '')));
            onChanged && onChanged();
          })
          .catch(e => toast(uiText("触发失败：{0}", e.message), 'red'));
      } }, uiText('立即刷新依赖'));
      host.append(optGroup(uiText('依赖图谱保鲜'),
        uiText('代码演进后周期性重算排队需求的依赖关系，防止过期依赖造成「假串行卡队列 / 假并行引冲突」；边集无变化时静默刷新，不刷时间线。'),
        [field({ label: uiText('开关'), control: depEnabled }), field({ label: uiText('检查间隔(分钟)'), control: depInterval }),
          field({ label: uiText('超龄兜底(小时)'), control: depAge }), field({ label: uiText('每轮上限(条)'), control: depCap })],
        [depSave, depTrigger]));

      /* —— 热点文件拆分 —— */
      const refEnabled = select({ options: [{ value: 'on', label: uiText('开') }, { value: 'off', label: uiText('关') }], value: ref.enabled ? 'on' : 'off', disabled: !canManage });
      const refInterval = input({ type: 'number', value: String(ref.intervalDays), disabled: !canManage });
      const refMinBlocked = input({ type: 'number', value: String(ref.minBlocked), disabled: !canManage });
      [refInterval, refMinBlocked].forEach(el => { el.style.width = '90px'; });
      const refSave = h('button', { class: 'btn sm primary', disabled: !canManage ? true : null, onclick: () => {
        // 高级字段（冷却/间隔/超期/drain/静默期）保留后端当前值，UI 只暴露三个主字段
        API.setRefactorSettings(projectId, Object.assign({}, ref, {
          enabled: refEnabled.value === 'on', intervalDays: Number(refInterval.value), minBlocked: Number(refMinBlocked.value),
        })).then(() => { toast(uiText('热点拆分设置已保存')); afterChange(); })
          .catch(e => toast(uiText("保存失败：{0}", e.message), 'red'));
      } }, uiText('保存'));
      const refTrigger = h('button', { class: 'btn sm ghost', disabled: !canDevelop ? true : null, onclick: () => {
        API.triggerRefactorScan(projectId)
          .then(r => {
            if (r.planId) toast(uiText("扫描完成：已生成瓶颈报告 #{0}，待审批", r.planId));
            else toast(uiText("扫描完成：无新瓶颈{0}", (r.reason ? '（' + r.reason + '）' : (r.candidates && r.candidates.length ? uiText("（候选 {0} 个，均低于阈值或在冷却期）", r.candidates.length) : ''))));
            afterChange();
          })
          .catch(e => toast(uiText("扫描失败：{0}", e.message), 'red'));
      } }, uiText('立即扫描'));
      host.append(optGroup(uiText('热点文件拆分（独占重构）'),
        uiText('周期性识别被大量排队需求共同争夺的瓶颈文件，产出拆分报告；人工批准后独占执行（产线自动暂停→拆分→更新索引与依赖→自动恢复）。'),
        [field({ label: uiText('开关'), control: refEnabled }), field({ label: uiText('扫描间隔(天)'), control: refInterval }),
          field({ label: uiText('阻塞阈值(个需求)'), control: refMinBlocked })],
        [refSave, refTrigger]));

      /* —— 拆分计划列表 —— */
      host.append(h('div', { style: 'font-weight:600;font-size:13.5px;margin:14px 0 8px' }, uiText('拆分计划')));
      host.append(table({
        cols: [{ label: uiText('文件') }, { label: uiText('阻塞'), w: '60px' }, { label: uiText('状态'), w: '110px' }, { label: uiText('创建时间'), w: '110px' }, { label: uiText('操作'), w: '240px' }],
        rows: plans,
        render: p => [
          h('span', { class: 'mono', style: 'font-size:12px;word-break:break-all' }, p.filePath),
          h('span', { class: 'num' }, String(p.blockedCount)),
          planBadge(p.status),
          h('span', { class: 'num' }, fmtQueueTime(p.createdAt)),
          h('div', { style: 'display:flex;gap:6px;flex-wrap:wrap' },
            h('button', { class: 'btn sm ghost', onclick: () => openRefactorReport(projectId, p.id, afterChange) }, uiText('报告')),
            canManage && p.status === 'reported'
              ? h('button', { class: 'btn sm primary', onclick: () => approveRefactorAction(p.id, afterChange) }, uiText('批准')) : null,
            canManage && p.status === 'reported'
              ? h('button', { class: 'btn sm ghost', onclick: () => rejectRefactorAction(p.id, afterChange) }, uiText('驳回')) : null,
            canManage && (p.status === 'approved' || p.status === 'dispatched')
              ? h('button', { class: 'btn sm danger', onclick: () => abortRefactorAction(p.id, afterChange) }, uiText('中止')) : null),
        ],
        empty: uiText('暂无拆分计划：开启热点拆分等待周期扫描，或点「立即扫描」。'),
      }));
    } catch (e) {
      host.innerHTML = '';
      host.append(
        h('div', { style: 'color:var(--red);font-size:13px;line-height:1.7' }, uiText("加载失败：{0}", e.message)),
        h('button', { class: 'btn sm', style: 'margin-top:8px', onclick: () => load() }, icon('refresh', 13), uiText('重试')));
    }
  }
  await load();
  return dlg;
}

/* ---------- REQ-2026-1596：并发诊断区展示助手（纯渲染，设计 §1.6） ----------
   前端只渲染后端诊断端点结果：计数/两口径/截断/循环标志全部来自响应，
   不重算任何调度判定（设计 D3）。以下状态映射为静态展示文案，不是调度规则。
   契约：docs/design/2026-12-19-req-2026-1596-queue-concurrency-diagnostics.md §2。 */

// 受影响条目状态中文映射（设计 §1.6.1 定稿）：诊断区描述「当前执行状态」，
// 与表格 QUEUE_META 口径独立（sent=开发中、round_done=本轮完成待确认）
const DIAG_QUEUE_STATUS_LABEL = {
  pending: uiText('排队中'), sent: uiText('开发中'), failed: uiText('失败'),
  completed: uiText('已完成'), cancelled: uiText('已取消'), round_done: uiText('本轮完成待确认'),
};
const DIAG_QUEUE_STATUS_TONE = {
  pending: 'amber', sent: 'cyan', failed: 'red',
  completed: 'green', cancelled: 'gray', round_done: 'amber',
};

/** 诊断区条目状态徽标；未知状态如实透传灰标（防御，不虚构文案） */
function diagQueueStatusBadge(status) {
  const label = DIAG_QUEUE_STATUS_LABEL[status];
  return label ? badge(label, DIAG_QUEUE_STATUS_TONE[status]) : badge(status || uiText('未知'), 'gray');
}

/** 前置目标状态徽标：复用既有展示助手 depTargetLabel/depUnsatisfiable（设计 §1.6.1，F14）。
 *  构造伪 dep 对象（state=pending、satisfied=false——前置候选即未满足目标），
 *  仅取展示标签与红/灰/琥珀语义，不参与任何调度判定（设计 D3 明示允许）。 */
function diagPrereqStatusBadge(p) {
  const pseudo = {
    code: p.code, reqStatus: p.reqStatus, entryStatus: p.entryStatus,
    state: 'pending', satisfied: false,
    targetCancelled: p.reqStatus === 'cancelled' || p.entryStatus === 'cancelled',
  };
  const tone = depTargetCancelled(pseudo) ? 'gray' : depUnsatisfiable(pseudo) ? 'red' : 'amber';
  return badge(depTargetLabel(pseudo), tone);
}

/** 诊断区需求编号链接：经 reqDetailPath 打开需求详情（id 为需求 code 字符串，F15；
 *  先 closeAllModals 再 navigate，views-overview.js:414 先例）。
 *  已删除目标无真实编号，如实展示不可点击（设计 R7：不虚构其可完成/可跳转）。 */
function diagCodeLink(code, projectId) {
  if (!code || code === '（已删除）') {
    return h('span', { class: 'mono', style: 'font-size:12px;color:var(--ink3);flex:none' }, code || '—');
  }
  const go = () => { closeAllModals(); navigate(reqDetailPath({ id: code, projectId })); };
  return h('span', {
    class: 'mono', role: 'button', tabindex: '0', title: uiText("打开需求详情 {0}", code),
    style: 'cursor:pointer;font-size:12px;font-weight:600;color:var(--cyan);text-decoration:underline dotted;flex:none',
    onclick: e => { e.stopPropagation(); go(); },
    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); go(); } },
  }, code);
}

/** Set 成员切换（原因胶囊/前置行展开态共用） */
function diagToggleSet(set, key) { if (set.has(key)) set.delete(key); else set.add(key); }

/* ---------- REQ-2026-1679：等待分布（team × 等待原因，纯观测；设计 §1.6/§2.2/§2.3） ---------- */
/** 原因固定序（设计 §2.3 枚举序；未知字面量防御排最后，标签仍用服务端 reasonLabel） */
const WAIT_REASON_ORDER = ['deps', 'parallel-limit', 'analyzing', 'parse-parsing', 'parse-failed',
  'serial-fallback', 'unknown', 'lease-deploy-busy', 'lease-verify-freeze', 'lease-deploy-freeze'];

/** 团队展示名：unassigned 字面量 → 「未分配团队」（后端归一兜底 D8；TEAM_FIXED_OPTS 文案先例） */
function waitTeamLabel(team) { return team === 'unassigned' ? uiText('未分配团队') : (team || uiText('未分配团队')); }

/** 等待时长展示（分钟 → 自适应单位，纯展示层换算不改契约值）：
    null/非有限 → 「—」（锚缺失不虚构）；lowerBound=true → 「≥」前缀（观测下界，D12）；
    <60 分钟显分钟、≥60 分钟显小时、≥48 小时显天（均 1 位小数，与后端精度一致） */
function fmtWaitMinutes(minutes, lowerBound) {
  if (typeof minutes !== 'number' || !Number.isFinite(minutes)) return '—';
  const pre = lowerBound ? '≥' : '';
  const v = Math.max(0, minutes);
  if (v < 60) return uiText("{0} 分钟", pre + (Math.round(v * 10) / 10));
  if (v < 2880) return uiText("{0} 小时", pre + (Math.round(v / 60 * 10) / 10));
  return uiText("{0} 天", pre + (Math.round(v / 1440 * 10) / 10));
}

/* ---------- 需求队列弹框（右上角「查看实时需求队列」按钮打开） ---------- */
const QUEUE_POLL_MS = 10000;
// 每页条数（REQ-2026-1500 定稿：固定 5，页大小不可调、不持久化；REQ-2026-1445 原 10 条决策调整）
const QUEUE_PAGE_SIZE = 5;
// 后端支持 1–10 连续整数，选项集须完整覆盖，否则 API 返回 7/9 时下拉显示为空（HD-BUG-1448-02）
const PARALLEL_OPTIONS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

/* ============================================================
   REQ-2026-1743 P1-C：openQueueModal 诊断渲染子模块（模块级工厂）——
   诊断重绘/概览行/阻塞原因/租约等待/等待分布/影响面（diagPayloadKey..diagImpactedList）
   自 openQueueModal 提取；共享状态经 L（diagState/waitStatsState 为 mutate-only 引用、
   diagHost/cur/host 为 let/const 引用、lastDiagKey 重赋值经 L.* 全路径）；
   按机制边界拆分，行为等价。模块测试见 tests/unit/req-2026-1743/p1c-queue-split.test.cjs。
   ============================================================ */
function queueDiagParts(L) {
  function diagPayloadKey() {
    const d = L.diagState.data;
    // REQ-2026-1653（设计 §10.2）：快照 additive 纳入 leaseWaits（overview 新字段随 overview 整体已覆盖）；
    // 旧 BE 缺 leaseWaits 时 JSON.stringify 自然省略该键，比对键与现状一致（零回归）
    const snap = d ? { overview: d.overview, reasons: d.reasons, impact: d.impact, truncated: d.truncated, pauseState: d.pauseState, leaseWaits: d.leaseWaits } : null;
    // REQ-2026-1679（设计 §1.6）：等待分布快照 additive 纳入比对键（generatedAt/projectId 同上排除）；
    // 旧 BE absent / 未加载时 data=null 自然省略，比对键与现状一致（零回归）
    const w = L.waitStatsState.data;
    const wsnap = w ? { pauseState: w.pauseState, thresholdHours: w.thresholdHours, range: w.range, current: w.current, history: w.history } : null;
    return L.diagState.status + '|' + (L.diagState.error ? L.diagState.error.status + ':' + L.diagState.error.message : '') + '|' + JSON.stringify(snap)
      + '|w:' + L.waitStatsState.status + '|' + (L.waitStatsState.error ? L.waitStatsState.error.status + ':' + L.waitStatsState.error.message : '') + '|' + JSON.stringify(wsnap);
  }

  /** 重渲染后按 data-diag-key 恢复焦点到触发控件（设计 §1.6.3） */
  function diagFocusKey(key) {
    if (!key || !L.diagHost) return;
    const el = L.diagHost.querySelector('[data-diag-key="' + key + '"]');
    if (el) el.focus({ preventScroll: true });
  }
  function diagRerender(focusKey) { renderDiag(); diagFocusKey(focusKey); }

  /** 轮询/异步回调入口：仅重渲染诊断子树（不触碰表格/分页/汇总条）；
      载荷不变跳过；变化时 best-effort 恢复当前聚焦控件（设计 §1.6.2/§1.6.3） */
  function renderDiagSafe() {
    if (!L.diagHost || !L.diagHost.isConnected) return;
    const key = diagPayloadKey();
    if (key === L.lastDiagKey) return;
    const active = document.activeElement;
    const activeKey = active && L.diagHost.contains(active) ? active.getAttribute('data-diag-key') : null;
    renderDiag();
    diagFocusKey(activeKey);
  }

  /** 诊断区唯一渲染入口：按 L.diagState 重建子树（renderQueue 重建 L.diagHost 后与用户交互后调用） */
  function renderDiag() {
    if (!L.diagHost) return;
    L.diagHost.innerHTML = '';
    L.lastDiagKey = diagPayloadKey();
    const wrap = h('div', {
      style: 'padding:10px 16px;border-bottom:1px solid var(--line);background:var(--bg2);display:flex;flex-direction:column;gap:8px',
    });
    L.diagHost.append(wrap);
    // 头部行：折叠/展开开关（role=button + tabindex + Enter/Space，depChip 先例扩展 Space）
    const toggle = h('span', {
      role: 'button', tabindex: '0', 'data-diag-key': 'diag-toggle',
      'aria-expanded': L.diagState.collapsed ? 'false' : 'true',
      title: L.diagState.collapsed ? uiText('展开并发诊断') : uiText('折叠并发诊断'),
      style: 'cursor:pointer;display:inline-flex;align-items:center;gap:4px;font-size:12.5px;font-weight:600;color:var(--ink);user-select:none',
      onclick: () => { L.diagState.collapsed = !L.diagState.collapsed; diagRerender('diag-toggle'); },
      onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); L.diagState.collapsed = !L.diagState.collapsed; diagRerender('diag-toggle'); } },
    },
      h('span', { style: 'display:inline-flex;line-height:0;transform:' + (L.diagState.collapsed ? 'rotate(-90deg)' : 'none') }, icon('chevron', 12)),
      uiText('并发诊断'));
    const headRow = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' }, toggle);
    wrap.append(headRow);
    if (L.diagState.collapsed) {
      // 折叠态：仅头部行 + 概览摘要一行（设计 §1.6.1）
      if (L.diagState.status === 'ok' && L.diagState.data) {
        const ov = L.diagState.data.overview || {};
        const n = (L.diagState.data.reasons || []).filter(r => r.code !== 'no-pending').length;
        headRow.append(h('span', { style: 'font-size:12px;color:var(--ink2)' },
          uiText("执行中 {0}/上限 {1} · 瓶颈 {2} 因", (ov.sentCount ?? 0), (ov.maxParallel ?? 0), n)));
      } else {
        headRow.append(h('span', { style: 'font-size:12px;color:var(--ink2)' },
          L.diagState.status === 'loading' ? uiText('诊断加载中…') : uiText('诊断加载失败')));
      }
      return;
    }
    if (L.diagState.status === 'loading') {
      wrap.append(h('div', { role: 'status', style: 'display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--ink2)' },
        spinner(), uiText('诊断加载中…')));
      return;
    }
    if (L.diagState.status === 'error') {
      // 失败兜底（设计 §1.6.4）：403 无权限 / 401 登录过期 / 其它琥珀提示；队列本体零影响
      const st = L.diagState.error && L.diagState.error.status;
      const msg = st === 403 ? uiText('无权限查看并发诊断')
        : st === 401 ? uiText('登录已过期，请重新登录后查看诊断')
        : uiText("诊断加载失败：{0}（不影响队列展示，将随下次刷新自动重试）", ((L.diagState.error && L.diagState.error.message) || uiText('未知错误')));
      wrap.append(h('div', { role: 'status', style: 'font-size:12.5px;line-height:1.6;word-break:break-all;color:' + (st === 403 || st === 401 ? 'var(--ink2)' : 'var(--amber)') }, msg));
      return;
    }
    const d = L.diagState.data || {};
    const ov = d.overview || {};
    if ((ov.activeCount || 0) === 0) {
      // 空队列空态（设计 §1.6.4，AC-07）：不报错
      wrap.append(h('div', { role: 'status', style: 'font-size:12.5px;color:var(--ink2)' }, uiText('队列为空，暂无并发诊断数据')));
      return;
    }
    // 全局截断 / 循环提示（设计 §1.6.4；循环文案用后端固定口径）
    if (d.truncated) {
      wrap.append(h('div', { role: 'status', style: 'font-size:12px;line-height:1.6;color:var(--amber)' },
        uiText('已达计算上限：部分清单仅显示已计算部分，详见各处截断标注')));
    }
    const impact = d.impact || {};
    if (impact.hasCycle) {
      wrap.append(h('div', { role: 'status', style: 'font-size:12px;line-height:1.6;color:var(--amber)' },
        impact.cycleNote || uiText('存在循环依赖，影响计算按去重口径截断')));
    }
    wrap.append(diagOverviewRow(ov));
    wrap.append(diagReasonSection(d.reasons || [], d.pauseState));
    // REQ-2026-1653（设计 §10.2）：租约等待小节——原因区之后、影响区之前；旧 BE 缺 leaseWaits 返回 null 不渲染
    const leaseSec = diagLeaseWaitSection(d);
    if (leaseSec) wrap.append(leaseSec);
    // REQ-2026-1679（设计 §1.6）：等待分布区——租约等待区之后、前置影响区之前；
    // 旧 BE 404（absent）→ 整节不渲染（additive，既有诊断逐字不变）
    const waitSec = diagWaitStatsSection();
    if (waitSec) wrap.append(waitSec);
    wrap.append(diagImpactSection(impact));
  }

  /** 概览胶囊行：计数直接渲染后端字段（设计 §2.2 中文标签映射），前端不重算 */
  function diagOverviewRow(ov) {
    const chip = (text, tone, tip) => h('span', { class: 'bdg t-' + tone, title: tip || null }, text);
    const num = (label, n, tone, tip) => chip(label + ' ' + n, tone, tip);
    const slots = ov.slots || 0;
    return h('div', { style: 'display:flex;align-items:center;flex-wrap:wrap;gap:6px' },
      h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText('并发概览')),
      num(uiText('执行中'), ov.sentCount || 0, 'cyan'),
      num(uiText('并行上限'), ov.maxParallel || 0, 'gray'),
      num(uiText('剩余名额'), slots, slots > 0 ? 'green' : 'amber'),
      num(uiText('等待前置依赖'), ov.waitingDepsCount || 0, 'amber'),
      slots === 0
        ? num(uiText('依赖已满足·等待名额'), ov.readyWaitingSlotCount || 0, 'amber', uiText('并行名额已满，依赖已满足的需求等待空出名额'))
        : num(uiText('依赖已满足·待自动派发'), ov.readyCount || 0, 'green', uiText('依赖已全部满足，等待 ≤30s 轮询自动派发')),
      num(uiText('依赖分析中'), ov.analyzingCount || 0, 'purple'),
      (ov.notAnalyzedCount || 0) > 0 ? chip(uiText("其中 {0} 条尚未开始依赖分析", ov.notAnalyzedCount), 'gray', uiText('尚未开始依赖分析，按排队顺序（串行）派发')) : null,
      num(uiText('解析中'), ov.parsingCount || 0, 'amber'),
      num(uiText('解析失败'), ov.parseFailedCount || 0, 'red'),
      num(uiText('依赖分析失败'), ov.depFailedCount || 0, 'red', uiText('依赖分析失败：按排队顺序（串行）派发，可在条目上重新分析')),
      num(uiText('串行回退'), ov.serialFallbackCount || 0, 'gray', uiText('无权威依赖边，按排队顺序（串行）派发')),
      // REQ-2026-1614（设计 §6.3）：弱关联计数胶囊（additive，中性色）；旧 DTO 缺字段不渲染（现状逐字，D11）
      ov.weakAssociationCount != null
        ? chip(uiText("弱关联 {0} 项", ov.weakAssociationCount), 'gray', uiText('弱关联不阻塞派发，仅供参考')) : null,
      // REQ-2026-1653（设计 §10.2）：占用口径胶囊（additive）——旧 DTO 缺 occupiedCount 回落既有渲染（legacy）；
      // slots 消费后端新口径（占用=执行中+已通知预留），FE 不重算
      ov.occupiedCount != null
        ? chip(uiText("占用 {0}/{1}", ov.occupiedCount, (ov.maxParallel || 0)), 'cyan', uiText('占用 = 执行中 + 已通知待回读的租约等待（原子预留名额），与派发共用并行上限')) : null,
      ov.occupiedCount != null
        ? (typeof ov.leaseWaitAcquireCount === 'number' && ov.leaseWaitAcquireCount > 0
          // REQ-2026-1763（设计 §10.3）：含申请登记来源时条件文案——申请来源等待随条目正常占用（不误释放研发并发）
          ? chip(uiText("租约等待 {0}（含申请登记 {1}）", (ov.leaseWaitingCount || 0), ov.leaseWaitAcquireCount), 'gray', uiText('阻塞来源等待不占研发并发；申请来源等待随条目正常占用，获租后即时收敛'))
          // 缺字段（旧 BE）或申请登记为 0 → 一期文本逐字
          : chip(uiText("租约等待 {0} 不占并发", (ov.leaseWaitingCount || 0)), 'gray', uiText('纯租约等待不占研发并发，租约释放后自动通知 TL 续接'))) : null);
  }

  /** 瓶颈原因胶囊行（多因并存，顺序由后端给定）：点击/Enter/Space 展开条目清单 */
  function diagReasonSection(reasons, pauseState) {
    const TONE = {
      'parallel-limit': 'amber', deps: 'amber', 'serial-fallback': 'gray', analyzing: 'purple',
      'parse-parsing': 'amber', 'parse-failed': 'red', unknown: 'red', 'no-pending': 'green',
    };
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    const row = h('div', { style: 'display:flex;align-items:center;flex-wrap:wrap;gap:6px' },
      h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText('瓶颈原因')));
    if (!reasons.length) {
      row.append(h('span', { style: 'font-size:12px;color:var(--ink2)' }, uiText('暂无瓶颈')));
      sec.append(row);
      return sec;
    }
    reasons.forEach(r => {
      // paused 色调与既有 banner 同口径：待暂停琥珀 / 已暂停灰（REQ-2026-1555）
      const tone = r.code === 'paused' ? (pauseState === 'pausing' ? 'amber' : 'gray') : (TONE[r.code] || 'gray');
      const entries = r.entries || [];
      const expandable = entries.length > 0;
      const open = L.diagState.openReasons.has(r.code);
      const key = 'reason-' + r.code;
      const label = r.label + (r.count > 0 ? ' ' + r.count : '');
      const toggle = () => { diagToggleSet(L.diagState.openReasons, r.code); diagRerender(key); };
      row.append(expandable
        ? h('span', {
            class: 'bdg t-' + tone, role: 'button', tabindex: '0', 'data-diag-key': key,
            'aria-expanded': open ? 'true' : 'false', title: uiText('点击展开条目清单'), style: 'cursor:pointer',
            onclick: toggle,
            onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
          }, label)
        : h('span', { class: 'bdg t-' + tone }, label));
    });
    sec.append(row);
    // 展开清单：按 reasons 顺序渲染在胶囊行下方（role=region + aria-label）
    reasons.forEach(r => {
      if (!L.diagState.openReasons.has(r.code) || !(r.entries || []).length) return;
      const region = h('div', {
        role: 'region', 'aria-label': uiText("{0}条目清单", r.label),
        style: 'display:flex;flex-direction:column;gap:4px;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)',
      });
      // serial-fallback 固定文案「受队内全部前序未完成条目影响」/ paused 说明：后端 note 原样渲染（设计 D7）
      if (r.note) region.append(h('div', { style: 'font-size:12px;line-height:1.6;color:var(--ink2)' }, r.note));
      (r.entries || []).forEach(en => region.append(diagReasonEntry(en, r.code)));
      if (r.entriesTruncated) {
        region.append(h('div', { style: 'font-size:11.5px;color:var(--amber)' },
          uiText("已达计算上限，仅显示前 {0} 条（共 {1} 条）", (r.entries || []).length, r.count)));
      }
      sec.append(region);
    });
    return sec;
  }

  /** 原因清单单条目：编号（跳详情）/标题/当前状态；串行回退条目单独标注（设计 D7，不混入边分析） */
  function diagReasonEntry(en, reasonCode) {
    const serial = reasonCode === 'serial-fallback';
    return h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
      diagCodeLink(en.code, L.cur.id),
      h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: en.title || '' }, en.title || '—'),
      diagQueueStatusBadge(en.queueStatus),
      serial && en.depStatus === 'none' ? badge(uiText('尚未开始依赖分析'), 'gray') : null,
      serial && en.depStatus === 'failed' ? badge(uiText('分析失败'), 'amber') : null,
      serial && en.depStatus === 'waiting' ? badge(uiText('等待代码索引更新'), 'gray') : null,
      serial ? (en.precedingUnfinishedCount === 0
        ? badge(uiText('队首 · 待自动派发'), 'green')
        : h('span', { style: 'font-size:11.5px;color:var(--ink2)' }, uiText("前序未完成 {0} 条", en.precedingUnfinishedCount))) : null,
      // REQ-2026-1614（设计 §6.3）：条目弱关联原因小字（additive；reasons 为服务端中文 label 数组，
      // 弱关联不构成瓶颈原因，仅展示供团队参考）；旧 DTO 缺 weakDeps 字段回落空，不报错
      ...(en.weakDeps || []).map(w => h('span', {
        class: 'dim', style: 'font-size:11.5px;line-height:1.5;word-break:break-all',
        title: uiText("{0} · 弱关联不阻塞派发，仅供参考", (w.title || '')),
      }, uiText("弱关联：{0}{1} · 不阻塞", w.code, ((w.reasons || []).length ? '（' + w.reasons.join(HDLocale.listSeparator) + '）' : '')))));
  }

  /** REQ-2026-1653（设计 §10.2）：租约等待小节——原因区之后、影响区之前。
      旧 BE 缺 leaseWaits → 整节不渲染（legacy 回落）；空态「当前无租约等待」；
      计数 chips（等待中/已通知/人工兜底，overview 全量口径不受 items 截断影响）
      + items 清单（编号链接/分类徽标/状态徽标/等待时长/时间线展开）；
      展开态 L.diagState.openLeaseWaits 随刷新保持（diagToggleSet/openReasons 同范式，data-diag-key 焦点恢复）；
      truncated 显 1596 同款截断文案（仅覆盖返回集，不提供加载更多）；
      manual 行附 manualReason 摘要与「去人工协助」入口（打开既有阻塞详情弹窗，零新写控件）；
      无独立定时器——随既有 QUEUE_POLL_MS 10s 轮询同批刷新（renderDiagSafe/L.host.isConnected 守卫复用） */
  function diagLeaseWaitSection(d) {
    const lw = d.leaseWaits;
    if (!lw || typeof lw !== 'object' || Array.isArray(lw)) return null;
    const ov = d.overview || {};
    const items = Array.isArray(lw.items) ? lw.items.filter(x => x && typeof x === 'object') : [];
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    const chip = (text, tone, tip) => h('span', { class: 'bdg t-' + tone, title: tip || null }, text);
    sec.append(h('div', { style: 'display:flex;align-items:center;flex-wrap:wrap;gap:6px' },
      h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText('租约等待')),
      chip(uiText("等待中 {0}", (ov.leaseWaitingCount || 0)), 'amber', uiText('纯租约等待不占研发并发，租约释放后自动在原任务室通知 TL 续接')),
      chip(uiText("已通知 {0}", (ov.leaseNotifiedCount || 0)), 'cyan', uiText('已通知 TL、等待回读确认恢复（原子预留名额）')),
      chip(uiText("人工兜底 {0}", (ov.leaseManualCount || 0)), 'red', uiText('自动唤醒重试超限，转人工协助')),
      // REQ-2026-1763（设计 §10.3）：响应窗口 additive dim 文本（overview.responseWindowMs 缺失/旧 BE → 不渲染）
      typeof ov.responseWindowMs === 'number' && Number.isFinite(ov.responseWindowMs)
        ? h('span', { class: 'dim', style: 'font-size:12px' }, uiText("响应窗口 {0}s", Math.round(ov.responseWindowMs / 1000))) : null));
    if (!items.length) {
      sec.append(h('div', { role: 'status', style: 'font-size:12px;color:var(--ink2)' }, uiText('当前无租约等待')));
      return sec;
    }
    if (lw.truncated) {
      sec.append(h('div', { role: 'status', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText("已达计算上限，仅显示前 {0} 条（共 {1} 条）", items.length, (lw.total ?? items.length))));
    }
    items.forEach(it => {
      const waitId = it.waitId;
      const key = 'leasewait-' + waitId;
      const open = L.diagState.openLeaseWaits.has(waitId);
      const toggle = () => { diagToggleSet(L.diagState.openLeaseWaits, waitId); diagRerender(key); };
      const row = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
        diagCodeLink(it.code, L.cur.id),
        h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: it.title || '' }, it.title || '—'),
        leaseWaitConflictBadge(it),
        leaseWaitStatusBadge(it),
        // REQ-2026-1763（设计 §10.3）：来源徽标 additive（sourceLabel 优先，旧 BE 缺字段显「—」）
        leaseWaitSourceBadge(it),
        h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' },
          uiText("已等待 {0}", (typeof it.waitMinutes === 'number' && Number.isFinite(it.waitMinutes) ? uiText("{0} 分钟", it.waitMinutes) : '—'))),
        h('span', {
          class: 'bdg t-gray', role: 'button', tabindex: '0', 'data-diag-key': key,
          'aria-expanded': open ? 'true' : 'false', title: uiText('点击展开排队/恢复时间线'), style: 'cursor:pointer',
          onclick: toggle,
          onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
        }, open ? uiText('收起时间线') : uiText('时间线')));
      if (it.status === 'manual') {
        const reason = (typeof it.manualReason === 'string' && it.manualReason.trim() !== '') ? it.manualReason : null;
        if (reason) row.append(h('span', { class: 'dim', style: 'font-size:11.5px;line-height:1.5;word-break:break-all', title: reason },
          reason.length > 60 ? reason.slice(0, 60) + '…' : reason));
        // 去人工协助：打开该需求既有阻塞详情弹窗（堆叠先例 1048），复用补充信息提交区，零新写端点
        row.append(h('span', {
          role: 'button', tabindex: '0', 'data-diag-key': key + '-assist',
          title: uiText('打开该需求的阻塞详情，提交人工协助'),
          style: 'cursor:pointer;font-size:12px;color:var(--cyan);text-decoration:underline dotted;flex:none',
          onclick: e => { e.stopPropagation(); openBlockedDetailDialog(it.code); },
          onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openBlockedDetailDialog(it.code); } },
        }, uiText('去人工协助')));
      }
      sec.append(row);
      if (open) {
        sec.append(h('div', {
          role: 'region', 'aria-label': uiText("{0} 租约等待时间线", (it.code || uiText('需求'))),
          style: 'display:flex;flex-direction:column;gap:4px;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)',
          // REQ-2026-1763（设计 §10.3）：展开时间线区域内 additive 占用者行（holderSnapshot 缺失/旧 BE → null 不渲染）
        }, leaseWaitHolderLine(it), leaseWaitTimelineList(it.timeline)));
      }
    });
    return sec;
  }

  /** REQ-2026-1679（设计 §1.6）：等待分布区——team × 等待原因百分位矩阵 + 饥饿预警 + 下钻（纯观测）。
      位置：租约等待区之后、前置影响区之前；旧 BE 无端点（404 → absent）整节不渲染（additive，既有诊断逐字不变）；
      双口径 tab：当前等待（now 快照，cell 可展开下钻）/ 历史区间（闭合段，caliberNote 原样渲染，无 items 不可展开）；
      饥饿 = 红徽标 + 汇总行 + 下钻清单（无通知/无调度影响，设计边界）；
      展开态 L.waitStatsState 闭包保持（刷新不丢，data-diag-key 焦点恢复，openReasons 同范式）；
      加载失败仅本小节行内提示（不置 lastError，不影响队列与其它诊断区，随下次刷新自动重试） */
  function diagWaitStatsSection() {
    if (L.waitStatsState.status === 'absent') return null;
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText('等待分布')));
    sec.append(head);
    if (L.waitStatsState.status === 'loading') {
      sec.append(h('div', { class: 'dim', style: 'font-size:12px' }, spinner(), uiText(' 等待分布加载中…')));
      return sec;
    }
    if (L.waitStatsState.status === 'error') {
      sec.append(h('div', { role: 'alert', style: 'font-size:12px;color:var(--red);line-height:1.6' },
        uiText("等待分布加载失败：{0}（不影响队列与其它诊断区，随下次刷新自动重试）", ((L.waitStatsState.error && L.waitStatsState.error.message) || uiText('未知错误')))));
      return sec;
    }
    const w = L.waitStatsState.data;
    const isHist = L.waitStatsState.tab === 'history';
    // 生效阈值展示（R12：本轮无配置 UI，小节头展示；PUT API developer 级已可用）
    head.append(h('span', {
      class: 'dim', style: 'font-size:11.5px;flex:none',
      title: uiText('等待时长超过该阈值即标记饥饿（仅红标与下钻，不影响派发/通知）'),
    }, uiText("饥饿阈值 {0}h", w.thresholdHours)));
    // 双口径 tab（aria-pressed 切换；键盘可达，data-diag-key 焦点恢复）
    const tabBtn = (tab, label) => {
      const active = L.waitStatsState.tab === tab;
      const key = 'wait-tab-' + tab;
      return h('button', {
        class: 'btn sm ' + (active ? 'primary' : 'ghost'), 'data-diag-key': key,
        'aria-pressed': active ? 'true' : 'false',
        onclick: () => { if (L.waitStatsState.tab !== tab) { L.waitStatsState.tab = tab; diagRerender(key); } },
      }, label);
    };
    head.append(
      tabBtn('current', uiText("当前等待 {0}", (w.current.totalWaiting || 0))),
      tabBtn('history', uiText("历史区间 {0}", (w.history.totalSamples || 0))));
    const note = (text, tone) => h('div', { role: 'status', style: 'font-size:11.5px;line-height:1.6;color:var(--' + (tone || 'ink3') + ')' }, text);
    if (!isHist) {
      const c = w.current;
      sec.append(h('div', { style: 'font-size:12px;color:var(--ink2);line-height:1.6' },
        uiText("当前等待 {0} 条（队列 {1} · 租约 {2}）", c.totalWaiting, c.pendingCount, c.leaseActiveCount)));
      // paused 闸门叠加（D11：count=全部活跃 pending，永不与主因相加，单独展示）
      if (c.pausedOverlay) {
        sec.append(note(uiText("{0}（{1} 条 pending，闸门叠加计数，不与主因相加）", c.pausedOverlay.note, c.pausedOverlay.count), 'amber'));
      }
      // 饥饿预警汇总行（红徽标 + 点击下钻；starvedCount=0 不渲染）
      // 边界口径 = 严格大于阈值（TL 仲裁 AC5「>阈值出现、≤阈值不出现」；判定在后端，前端仅渲染 starvedCount/starved 字段，文案同口径）
      if (c.starvedCount > 0) {
        const key = 'wait-starved';
        const open = L.waitStatsState.starvedOpen;
        const toggle = () => { L.waitStatsState.starvedOpen = !open; diagRerender(key); };
        sec.append(h('div', {
          role: 'button', tabindex: '0', 'data-diag-key': key,
          'aria-expanded': open ? 'true' : 'false',
          title: uiText("点击展开饥饿需求清单（等待超过 {0} 小时）", w.thresholdHours),
          style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)',
          onclick: toggle,
          onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
        },
          badge(uiText("饥饿 {0}", c.starvedCount), 'red'),
          h('span', { style: 'font-size:12.5px' }, uiText("等待超过 {0} 小时的需求", w.thresholdHours)),
          h('span', { class: 'dim', style: 'font-size:11.5px' }, open ? uiText('点击收起') : uiText('点击下钻查看'))));
        if (open) sec.append(waitStarvedList(c));
      }
      // 口径质量注记（D10/D12：如实计数，不静默）
      const notes = [];
      if (c.lowerBoundCount > 0) notes.push(uiText("{0} 条起点为首次观测时刻，时长为下界（≥）", c.lowerBoundCount));
      if (c.clampedCount > 0) notes.push(uiText("{0} 条负时长已钳制为 0", c.clampedCount));
      if (c.anchorMissingCount > 0) notes.push(uiText("{0} 条锚缺失，时长显「—」且不入百分位", c.anchorMissingCount));
      if (notes.length) sec.append(note(notes.join('；')));
      if (!c.cells.length && !(c.items || []).length) {
        sec.append(h('div', { role: 'status', style: 'font-size:12px;color:var(--ink2)' }, uiText('暂无等待样本')));
      } else {
        sec.append(waitCellsMatrix(c, 'current'));
        // 全锚缺失兜底：无 cell 但有样本时直接列样本（避免「空态」误导，时长显「—」）
        if (!c.cells.length && (c.items || []).length) {
          const region = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
          c.items.forEach(it => region.append(waitItemRow(it)));
          sec.append(region);
        }
      }
      if (c.cellsTruncated) sec.append(note(uiText("组合数已达上限，仅显示前 {0} 个组合", c.cells.length), 'amber'));
      if (c.itemsTruncated) sec.append(note(uiText("下钻清单已达上限（前 {0} 条），计数仍为全量口径", (c.items || []).length), 'amber'));
    } else {
      const hs = w.history;
      sec.append(h('div', { style: 'font-size:12px;color:var(--ink2);line-height:1.6;display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        h('span', null, uiText("区间 {0} → {1} · 样本 {2}（细口径 {3} · 粗口径 {4}）", fmtQueueTime(w.range.from), fmtQueueTime(w.range.to), hs.totalSamples, hs.fineCount, hs.coarseCount)),
        hs.coarseCount > 0 ? badge(uiText("粗口径 {0}", hs.coarseCount), 'amber') : null,
        hs.starvedCount > 0 ? badge(uiText("饥饿 {0}", hs.starvedCount), 'red') : null));
      // caliberNote 服务端固定文案原样渲染（粗口径回落 + 样本数标注，D6/R9）
      if (hs.caliberNote) sec.append(note(hs.caliberNote));
      const hnotes = [];
      if (hs.lowerBoundCount > 0) hnotes.push(uiText("{0} 段起点为观测下界（低估）", hs.lowerBoundCount));
      if (hs.upperBoundEndCount > 0) hnotes.push(uiText("{0} 段终点为观测上界（高估）", hs.upperBoundEndCount));
      if (hs.execEndCount > 0) hnotes.push(uiText("{0} 段终点取执行表 sent_at（秒级高估）", hs.execEndCount));
      if (hs.clampedCount > 0) hnotes.push(uiText("{0} 段负时长已钳制为 0", hs.clampedCount));
      if (hnotes.length) sec.append(note(hnotes.join('；')));
      if (!hs.cells.length) {
        sec.append(h('div', { role: 'status', style: 'font-size:12px;color:var(--ink2)' }, uiText('暂无等待样本')));
      } else {
        sec.append(waitCellsMatrix(hs, 'history'));
      }
      if (hs.cellsTruncated) sec.append(note(uiText("组合数已达上限，仅显示前 {0} 个组合", hs.cells.length), 'amber'));
    }
    return sec;
  }

  /** 饥饿下钻清单：current.items 过滤 starved，等待时长降序（null 最后）；编号 → 需求详情（diagCodeLink 先例） */
  function waitStarvedList(c) {
    const region = h('div', {
      role: 'region', 'aria-label': uiText('饥饿需求清单'),
      style: 'display:flex;flex-direction:column;gap:6px;padding:6px 10px;margin-left:14px;border-left:2px solid var(--line)',
    });
    const starved = (c.items || []).filter(it => it && it.starved)
      .sort((a, b) => (b.waitMinutes ?? -1) - (a.waitMinutes ?? -1));
    if (!starved.length) {
      region.append(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无等待样本')));
      return region;
    }
    starved.forEach(it => region.append(waitItemRow(it)));
    if (c.starvedCount > starved.length) {
      region.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText("清单受明细上限截断：饥饿样本共 {0} 条，仅显示前 {1} 条", c.starvedCount, starved.length)));
    }
    return region;
  }

  /** 下钻条目行（饥饿清单与 cell 展开共用）：编号链接 + 标题 + 团队/原因 + 时长（≥ 下界前缀）+ 尝试次数。
      waitMinutes=null → 「—」（锚缺失不虚构）；attempt>1 标注本次 attempt 口径（D4） */
  function waitItemRow(it) {
    return h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
      diagCodeLink(it.code, L.cur.id),
      h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: it.title || '' }, it.title || '—'),
      h('span', { class: 'dim', style: 'font-size:11.5px;flex:none' }, waitTeamLabel(it.team) + ' · ' + (it.reasonLabel || it.reasonCode || uiText('未知'))),
      it.starved ? badge(uiText('饥饿'), 'red') : null,
      h('span', {
        style: 'font-size:12px;color:var(--ink2);flex:none',
        title: it.waitMinutes == null ? uiText('锚缺失：时长未知，不入百分位')
          : (it.lowerBound ? uiText('起点为首次观测时刻（下界），实际等待可能更长') : null),
      }, uiText("已等待 {0}", fmtWaitMinutes(it.waitMinutes, it.lowerBound))),
      it.attempt > 1 ? h('span', { class: 'bdg t-gray', title: uiText("时长仅计本次 attempt（第 {0} 次尝试）", it.attempt) }, uiText("第 {0} 次", it.attempt)) : null);
  }

  /** team × reason 矩阵：按团队分组（zh 序，unassigned 最后），原因按 WAIT_REASON_ORDER 固定序；
      current 口径 cell 可点击展开下钻清单；history 无 items 不可展开（仅百分位） */
  function waitCellsMatrix(blk, tab) {
    const cells = (blk.cells || []).filter(c => c && typeof c === 'object');
    const wrap = h('div', { style: 'display:flex;flex-direction:column;gap:4px' });
    const teams = [...new Set(cells.map(c => c.team))].sort((a, b) =>
      ((a === 'unassigned') ? 1 : 0) - ((b === 'unassigned') ? 1 : 0) || String(a).localeCompare(String(b), 'zh-Hans-CN'));
    teams.forEach(team => {
      const tcells = cells.filter(c => c.team === team).sort((a, b) => {
        const ia = WAIT_REASON_ORDER.indexOf(a.reasonCode);
        const ib = WAIT_REASON_ORDER.indexOf(b.reasonCode);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      const teamTotal = tcells.reduce((s, c) => s + (c.count || 0), 0);
      wrap.append(h('div', { style: 'font-size:12px;color:var(--ink2);font-weight:600;margin-top:2px' },
        uiText("{0} · {1} 样本", waitTeamLabel(team), teamTotal)));
      tcells.forEach(c => wrap.append(waitCellRow(c, tab)));
    });
    return wrap;
  }

  /** 矩阵 cell 行：原因标签 + 样本数 + P50/P95/max（null → 「—」）+ 粗口径/饥饿徽标；
      current 口径点击/Enter/Space 展开该 team×reason 的下钻清单（items 过滤，时长降序） */
  function waitCellRow(c, tab) {
    const key = 'wait-cell-' + tab + '|' + c.team + '|' + c.reasonCode;
    const expandable = tab === 'current';
    const open = expandable && L.waitStatsState.openCells.has(key);
    const toggle = () => { diagToggleSet(L.waitStatsState.openCells, key); diagRerender(key); };
    const attrs = {
      style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)' + (expandable ? ';cursor:pointer' : ''),
    };
    if (expandable) {
      Object.assign(attrs, {
        role: 'button', tabindex: '0', 'data-diag-key': key,
        'aria-expanded': open ? 'true' : 'false',
        title: uiText('点击展开该团队×原因的等待样本下钻清单'),
        onclick: toggle,
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
      });
    }
    const row = h('div', attrs,
      h('span', { style: 'flex:none;min-width:96px' }, c.reasonLabel || c.reasonCode),
      h('span', { class: 'bdg t-gray', title: uiText('时长非空样本数（全量口径，不受清单截断影响）') }, uiText("样本 {0}", c.count)),
      h('span', { style: 'font-size:12px;color:var(--ink2)' },
        uiText("P50 {0} · P95 {1} · 最长 {2}", fmtWaitMinutes(c.p50Minutes), fmtWaitMinutes(c.p95Minutes), fmtWaitMinutes(c.maxMinutes))),
      c.coarseCount > 0 ? badge(uiText("粗口径 {0}", c.coarseCount), 'amber') : null,
      c.starvedCount > 0 ? badge(uiText("饥饿 {0}", c.starvedCount), 'red') : null);
    if (!open) return row;
    const items = ((L.waitStatsState.data.current.items) || [])
      .filter(it => it && it.team === c.team && it.reasonCode === c.reasonCode)
      .sort((a, b) => (b.waitMinutes ?? -1) - (a.waitMinutes ?? -1));
    const region = h('div', {
      role: 'region', 'aria-label': uiText("{0} {1} 等待样本", waitTeamLabel(c.team), (c.reasonLabel || c.reasonCode)),
      style: 'display:flex;flex-direction:column;gap:6px;padding:6px 10px;margin-left:14px;border-left:2px solid var(--line)',
    });
    if (!items.length) region.append(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('暂无等待样本')));
    items.forEach(it => region.append(waitItemRow(it)));
    if (c.count > items.length) {
      region.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText("清单受明细上限截断：样本共 {0} 条，仅显示前 {1} 条", c.count, items.length)));
    }
    return h('div', { style: 'display:flex;flex-direction:column;gap:4px' }, row, region);
  }

  /** 前置影响区：Top5 + 查看全部（服务端已按去重总影响数倒序）；点击前置行展开受影响清单与依赖链路 */
  function diagImpactSection(impact) {
    const prereqs = impact.prerequisites || [];
    const sec = h('div', { style: 'display:flex;flex-direction:column;gap:6px' });
    const head = h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
      h('span', { style: 'font-size:12px;color:var(--ink2)' }, L.diagState.showAll ? uiText('前置影响 · 全部') : uiText('前置影响 · Top5')));
    if (prereqs.length > 5) {
      head.append(h('button', {
        class: 'btn sm ghost', 'data-diag-key': 'impact-showall',
        onclick: () => { L.diagState.showAll = !L.diagState.showAll; diagRerender('impact-showall'); },
      }, L.diagState.showAll ? uiText('收起') : uiText("查看全部（{0}）", prereqs.length)));
    }
    // REQ-2026-1688：依赖影响图入口（additive；新文件未加载时 typeof 守卫隐藏，既有诊断区零影响）
    if (typeof openDepGraphModal === 'function') {
      head.append(h('button', {
        class: 'btn sm ghost', 'data-diag-key': 'impact-graph',
        title: uiText('打开需求依赖影响图（只读）'),
        onclick: () => openDepGraphModal(L.cur.id),
      }, icon('hd-dependency', 14), uiText('影响图')));
    }
    sec.append(head);
    if (impact.truncated) {
      sec.append(h('div', { role: 'status', style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText("已达计算上限，仅显示前 {0} 个前置需求（候选共 {1} 个，已扫描 {2} 个）", prereqs.length, (impact.totalPrerequisites ?? 0), (impact.scannedPrerequisites ?? 0))));
    }
    if (!prereqs.length) {
      sec.append(h('div', { style: 'font-size:12px;color:var(--ink2)' }, uiText('当前无未满足的前置依赖，暂无影响分析数据')));
      return sec;
    }
    // 两口径图例（设计 D6：「受该需求影响」与「该需求完成后即可派发」分开呈现不混淆）
    sec.append(h('div', { style: 'font-size:11.5px;color:var(--ink2);line-height:1.6' },
      uiText('口径：「受影响」=沿未满足依赖传递可达（按需求去重）；「完成后即可派发」=该前置是其唯一未满足依赖，完成后即可自动派发')));
    const shown = L.diagState.showAll ? prereqs : prereqs.slice(0, 5);
    shown.forEach(p => {
      const open = L.diagState.openPrereqs.has(p.requirementId);
      const key = 'prereq-' + p.requirementId;
      const toggle = () => { diagToggleSet(L.diagState.openPrereqs, p.requirementId); diagRerender(key); };
      sec.append(h('div', {
        role: 'button', tabindex: '0', 'data-diag-key': key,
        'aria-expanded': open ? 'true' : 'false',
        title: uiText('点击展开受影响需求列表与依赖链路'),
        style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;cursor:pointer;padding:4px 8px;border:1px solid var(--line);border-radius:6px;background:var(--bg1)',
        onclick: toggle,
        onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } },
      },
        h('span', { class: 'mono', style: 'font-size:12px;font-weight:600;flex:none' }, p.code),
        h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12.5px', title: p.title || '' }, p.title || '—'),
        diagPrereqStatusBadge(p),
        h('span', { style: 'font-size:12px;color:var(--ink2);flex:none' }, uiText("影响 {0} 个需求", p.impactedCount)),
        p.readyAfterCount > 0 ? badge(uiText("完成后即可派发 {0}", p.readyAfterCount), 'green') : null,
        p.cycle ? badge(uiText('循环'), 'red') : null,
        p.impactedTruncated ? badge(uiText('截断'), 'amber') : null));
      if (open) sec.append(diagImpactedList(p));
    });
    return sec;
  }

  /** 前置展开区：受影响需求清单（编号跳详情/标题/当前状态 + 两口径徽标）与最短依赖链路 */
  function diagImpactedList(p) {
    const region = h('div', {
      role: 'region', 'aria-label': uiText("受 {0} 影响的需求", p.code),
      style: 'display:flex;flex-direction:column;gap:6px;padding:6px 10px;margin-left:14px;border-left:2px solid var(--line)',
    });
    if (p.cycle) {
      region.append(h('div', { style: 'font-size:11.5px;line-height:1.6;color:var(--amber)' },
        uiText('存在循环依赖，影响计算按去重口径截断')));
    }
    (p.impacted || []).forEach(it => {
      region.append(h('div', { style: 'display:flex;flex-direction:column;gap:2px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:12.5px' },
          diagCodeLink(it.code, L.cur.id),
          h('span', { style: 'flex:1;min-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', title: it.title || '' }, it.title || '—'),
          diagQueueStatusBadge(it.queueStatus),
          // 两口径徽标分开呈现（设计 D6/AC-04）：green「完成后即可派发」/ gray「受影响」
          it.readyAfter
            ? badge(uiText('完成后即可派发'), 'green')
            : h('span', { class: 'bdg t-gray', title: it.direct ? uiText('直接依赖该前置，但仍有其它未满足依赖或阻塞') : uiText('经中间需求传递受影响') }, uiText('受影响'))),
        // 依赖链路（设计 §1.6.1：path codes 以 ' → ' 连接，dim 11px mono；pathTruncated 前置省略号）
        h('div', { class: 'dim mono', style: 'font-size:11px;line-height:1.5;word-break:break-all' },
          (it.pathTruncated ? '… → ' : '') + (it.path || []).map(n => n.code).join(' → '))));
    });
    if (p.impactedTruncated) {
      region.append(h('div', { style: 'font-size:11.5px;color:var(--amber)' },
        uiText("已达计算上限，仅显示前 {0} 条（去重总影响 {1} 个）", (p.impacted || []).length, p.impactedCount)));
    }
    return region;
  }

  /** 唯一渲染入口：先钳制页码，再同批渲染汇总条 + 表格（活跃视图切片）+ 分页条。
      钳制是唯一回退机制：10s 静默刷新/立即刷新/操作后刷新总数不变或增大时页码原样保持，
      总数收缩致当前页变空（queuePage > totalPages）时回退最后一个有效页，不报错、不白屏；
      加载失败不钳制、不改页码（失败不丢页码上下文），恢复成功后按新总数重新钳制。
      REQ-2026-1500：总数/页数/分页条基数改为过滤后活跃条目数；汇总条仍按全量计数。 */
  return { diagPayloadKey, diagFocusKey, diagRerender, renderDiagSafe, renderDiag };
}

async function openQueueModal() {
  const cur = currentProject();
  if (!cur) { toast(uiText('请先创建并选择项目'), 'amber'); return; }
  // REQ-2026-1489（设计 §5.4）：队列对浏览者只读开放——写操作按钮已在 queueActions 隐藏，
  // 并行上限设置属 developer 级（D1 定稿），浏览者以只读文本展示当前值
  const canDevelop = canDevelopProject(cur);
  const viewer = isViewerProject(cur);
  const canManage = canManageProject(cur);

  const host = h('div', null, h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载需求队列…')));
  // 并行上限下拉：取值随队列接口返回，调整后立即生效（上调可能触发自动派发）
  const parallelSel = select({
    options: PARALLEL_OPTIONS.map(n => ({ value: String(n), label: uiText("同时执行 {0} 个", n) })),
    value: '3',
    onChange: v => {
      API.setQueueParallel(cur.id, Number(v))
        .then(() => { toast(uiText("并行上限已调整为 {0}", v)); refresh(true); })
        .catch(e => toast(uiText("设置失败：{0}", e.message), 'red'));
    },
  });
  parallelSel.style.width = 'auto';
  parallelSel.style.maxWidth = '160px';
  // 浏览者只读文本（非控件）：随队列刷新同步当前并行上限
  const parallelText = h('span', { class: 'dim', style: 'font-size:12px;white-space:nowrap' }, uiText('并行上限 3'));

  // REQ-2026-1498（设计 §2.6）：项目级自动复盘开关，与并行上限并列于 footer。
  // developer 下拉控件：切换即写 PUT auto-review-settings（无 advanceProject 副作用），
  // 成功 toast + 静默刷新；失败 toast 后端 detail（与并行上限同款交互）。
  // 初始按缺省「开」显示，首次 refresh 后以 r.autoReviewEnabled 校准；浏览者只读文本随轮询同步
  const autoReviewSel = select({
    options: [{ value: 'on', label: uiText('自动复盘 开') }, { value: 'off', label: uiText('自动复盘 关') }],
    value: 'on',
    onChange: v => {
      API.setAutoReview(cur.id, v === 'on')
        .then(() => { toast(v === 'on' ? uiText('自动复盘已开启') : uiText('自动复盘已关闭')); refresh(true); })
        .catch(e => toast(uiText("设置失败：{0}", e.message), 'red'));
    },
  });
  autoReviewSel.style.width = 'auto';
  autoReviewSel.style.maxWidth = '160px';
  // 浏览者只读文本（非控件，与 parallelText 同款）：开关写端点 developer 级，浏览者不可改
  const autoReviewText = h('span', { class: 'dim', style: 'font-size:12px;white-space:nowrap' }, uiText('自动复盘 开'));

  /* ---------- 分页视图状态（REQ-2026-1445） ----------
     queuePage 每次打开弹框初始为 1，不跨弹框记忆、不做 localStorage 持久化；
     lastItems 保留最近一次刷新的全量条目（position 升序），翻页用它本地重渲染，零 API 请求；
     分页只是「给用户看哪 5 行（活跃视图，REQ-2026-1500）」的视图状态，不是数据状态——
     全量 items 始终留在闭包内（汇总计数/上移下移/添加依赖候选等全局口径消费）。 */
  let queuePage = 1;
  let lastItems = [];
  let lastError = null;
  // REQ-2026-1762：显式「已渲染有效列表」状态标记——替代 host.childElementCount>0 判据。
  // 手动刷新（refresh(false)）插入的加载占位也是子节点，旧判据把占位误判为已渲染列表，
  // 304/同内容 200 拍 lastListKey 不变 → renderQueue 短路返回 → 占位永久驻留。
  // 有效列表（含空态）渲染完成置 true；插入加载占位/渲染错误态置 false。
  let listRendered = false;
  // REQ-2026-1743 P1-A：队列三读端点 ETag 协商状态（本弹框闭包域；列表/诊断/等待分布各自独立标签；
  // 旧 BE 无 ETag 头 → null → 后续拍不带条件恒 200，行为与改前逐字等价）
  const queueEtags = { list: null, diag: null, wait: null };
  // REQ-2026-1555（设计 §6.3）：产线暂停态视图状态——随队列响应 pauseState 校准（白名单校验，缺省 running），
  // 并同步回写 DB.projects（列表/详情/队列三处单一事实源，10s 轮询即列表徽标的新鲜度上界）
  let lastPauseState = 'running';
  // 热点拆分（设计 §7.3）：独占暂停所有权与计划 id（随队列响应 additive 字段校准）——
  // banner 区分「重构独占暂停」与人工暂停；中止出口仅 manager 可见
  let lastPauseOwner = null;
  let lastRefactorPlanId = null;

  /** 独占暂停 banner 的「中止拆分并恢复」出口（D4：锁定必须配逃生出口） */
  function abortRefactorFromBanner() {
    if (!lastRefactorPlanId) { toast(uiText('未找到活跃的拆分计划'), 'amber'); return; }
    abortRefactorAction(lastRefactorPlanId, () => refresh(true));
  }

  /* ---------- REQ-2026-1596：并发诊断区状态与渲染（设计 §1.6，D12/D13） ----------
     diagState 为弹框实例闭包变量（不持久化）：折叠/展开、原因清单展开、Top5/查看全部、
     前置展开态刷新保持；项目切换新建弹框新闭包，旧响应被 host.isConnected 守卫丢弃（项目隔离）。
     诊断区无独立定时器/监听器——随 host 重建释放；轮询复用既有 10s 定时器（同批并行请求）。 */
  const diagState = {
    status: 'loading',        // loading | ok | error
    data: null,               // 最近一次成功诊断响应（后端全量口径，不受本地分页/搜索影响）
    error: null,              // { message, status }
    collapsed: false,         // 默认展开（设计 D12）
    openReasons: new Set(),   // 已展开条目清单的原因 code
    showAll: false,           // 前置影响 Top5 ↔ 查看全部
    openPrereqs: new Set(),   // 已展开受影响清单的前置 requirementId
    openLeaseWaits: new Set(), // REQ-2026-1653：已展开时间线的租约等待 waitId（刷新保持，openReasons 同范式）
  };
  /* ---------- REQ-2026-1679：等待分布区状态（设计 §1.6/D14，diagState 同范式） ----------
     弹框实例闭包变量（不持久化）：tab/cell 展开/饥饿清单展开随刷新保持；项目切换新建弹框新闭包，
     旧响应被 host.isConnected 守卫丢弃。无独立定时器——复用既有 10s 轮询（refresh 第三并行请求）。
     status: loading | ok | absent | error —— absent = 旧 BE 无端点（404），整节不渲染（additive） */
  const waitStatsState = {
    status: 'loading',
    data: null,                // 最近一次成功 wait-stats 响应
    error: null,               // { message, status }
    tab: 'current',            // current | history（双口径切换）
    openCells: new Set(),      // 已展开下钻的 cell 键：tab|team|reasonCode
    starvedOpen: false,        // 饥饿汇总行 → 下钻清单展开态
  };
  /* REQ-2026-1743 P1-C：诊断渲染子模块拆分（queueDiagParts 工厂）——diagState/
     waitStatsState 为 mutate-only 引用、L.diagHost/cur/host 引用装配、L.lastDiagKey 重赋值经 L.* 全路径 */
  const L = {};
  L.diagState = diagState; L.waitStatsState = waitStatsState; L.diagHost = null;
  L.cur = cur; L.host = host; L.lastDiagKey = null;
  const { diagPayloadKey, diagFocusKey, diagRerender, renderDiagSafe, renderDiag } = queueDiagParts(L);

  /** 渲染比对键：载荷不变跳过重渲染（防 10s 轮询抢焦点，设计 §1.6.2）。
      generatedAt 为组装时刻戳（每次请求必变）不参与展示，排除比对；projectId 弹框内恒定，同样排除。 */
  // REQ-2026-1747（FE-2，design §7.1）：列表载荷键——items 展示字段 + pauseState/pauseOwner/viewer/queuePage
  // 稳定序列化（diagPayloadKey 同范式）。汇总条注记消费 diagState.overview，故纳入其签名防注记滞后。
  // items 无 generatedAt 类时刻戳（诊断才有），整体序列化跨未变拍稳定。
  function listPayloadKey() {
    return JSON.stringify(lastItems) + '|' + lastPauseState + '|' + lastPauseOwner + '|' + (viewer ? 1 : 0)
      + '|' + queuePage + '|d:' + diagState.status + '|' + JSON.stringify(diagState.data ? diagState.data.overview : null);
  }

  function renderQueue() {
    // REQ-2026-1747（FE-2，design §7.1）：200 但载荷未变（手动刷新/旧 BE 无 ETag 回退档）→ 跳过整表重建
    // （诊断子树/焦点/滚动天然保持）；载荷变化才重建。首绘（L.lastListKey 未置）与错误态恒重建。
    // REQ-2026-1762：短路前提改为显式 listRendered 标记——「容器非空」不等于「已渲染有效列表」，
    // 手动刷新刚插入的加载占位不得作为短路依据（304/同内容 200 必须走重建替换占位）。
    const listKey = listPayloadKey();
    if (L.lastListKey === listKey && !lastError && listRendered) return;
    L.lastListKey = listKey;
    // REQ-2026-1596（设计 §1.6.2/§1.6.3，R5 焦点保护）：列表每轮刷新会重建 host——
    // 诊断载荷不变时保留诊断子树 DOM 节点（不重渲染，防轮询抢焦点/断选区）；
    // 重建前记录诊断区内当前聚焦控件的 data-diag-key，重建后 best-effort 恢复
    const ae = document.activeElement;
    const diagFocus = L.diagHost && ae && L.diagHost.contains(ae) ? ae.getAttribute('data-diag-key') : null;
    const keepDiag = L.diagHost && L.diagHost.isConnected && L.lastDiagKey === diagPayloadKey() ? L.diagHost : null;
    host.innerHTML = '';
    // 诊断容器随 host 重建——先置空（列表失败早退路径不渲染诊断区，设计 §1.6.2），
    // 成功路径在汇总条上方恢复（保留节点或按 diagState 重建）
    L.diagHost = null;
    if (lastError) {
      // 失败保持既有错误提示：不渲染汇总条与分页条，内部页码不动
      listRendered = false; // REQ-2026-1762：错误态非有效列表，随后一次成功刷新必须重建
      host.append(queueTableBody([], lastError, cur.id, refresh, queuePage));
      return;
    }
    const active = activeQueueItems(lastItems);
    const totalPages = Math.max(1, Math.ceil(active.length / QUEUE_PAGE_SIZE));
    queuePage = Math.min(Math.max(1, queuePage), totalPages);
    // REQ-2026-1489：浏览者只读提示（常驻队列弹框顶部）
    if (viewer) {
      host.append(h('div', { class: 'hint', style: 'padding:8px 16px 0' },
        uiText('你是该项目的浏览者，队列仅可只读浏览')));
    }
    // REQ-2026-1555（设计 §6.3）：产线暂停 banner——仅 pauseState!=='running' 渲染，
    // 随 10s 轮询/操作后刷新自然更新与消失；待暂停（amber）/已暂停（灰）文案区分，
    // 与后端 422 及列表徽标同口径。队列弹框不新增暂停/启动按钮（入口收敛在列表与详情页头，TL 决策 8）
    // 热点拆分（设计 §7.3）：owner=refactor 时区分「重构独占暂停」文案 + 中止出口（manager）；
    // 人工暂停文案逐字不变
    if (lastPauseState !== 'running' && lastPauseOwner === 'refactor') {
      host.append(h('div', { class: 'hint', style: 'padding:8px 16px 0;color:var(--amber);display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        h('span', null, lastPauseState === 'pausing'
          ? uiText('重构独占暂停：等待在途需求收敛后自动派发拆分任务；期间新需求可入队但不派发，手动启动不可用')
          : uiText('重构独占暂停：拆分任务执行中（或待派发），完成后自动更新代码索引与排队依赖并恢复产线；手动启动不可用')),
        canManage && lastRefactorPlanId
          ? h('button', { class: 'btn sm danger', onclick: () => abortRefactorFromBanner() }, uiText('中止拆分并恢复'))
          : null));
    } else if (lastPauseState === 'pausing') {
      host.append(h('div', { class: 'hint', style: 'padding:8px 16px 0;color:var(--amber)' },
        uiText('产线待暂停：已发送需求继续执行并收敛，排队需求暂停自动派发；全部已发送需求完成后自动转入「已暂停」')));
    } else if (lastPauseState === 'paused') {
      host.append(h('div', { class: 'hint', style: 'padding:8px 16px 0' },
        uiText('产线已暂停，排队需求将停止自动派发，也无法立即派发。在「产线管理」中启动产线即可恢复自动派发。')));
    }
    // REQ-2026-1596（设计 D12）：并发诊断区——产线暂停 banner 之后、汇总条上方；
    // 按 diagState 恢复渲染（折叠/展开态闭包保持，刷新不丢）；诊断与列表数据独立、失败互不传染，
    // 全量口径来自独立诊断端点，不受本地分页（每页 5 条）与搜索筛选影响（AC-07）
    if (keepDiag) {
      L.diagHost = keepDiag;               // 载荷不变：复用既有子树，不重渲染
      host.append(L.diagHost);
    } else {
      L.diagHost = h('div');
      host.append(L.diagHost);
      renderDiag();
    }
    if (diagFocus) diagFocusKey(diagFocus);   // 重建/移动后恢复诊断区焦点
    // 实时汇总（REQ-2026-1444）：按全量 items 计数（不是页内计数，也不随活跃过滤变化），不随翻页变化；
    // 与表格同源同批渲染，随 10s 轮询/「立即刷新」/操作后 refresh 自然更新
    // REQ-2026-1653（设计 §10.3）：汇总条注记消费诊断 overview（诊断未加载/失败传 null → 不渲染注记）
    host.append(queueSummaryBar(lastItems, diagState.status === 'ok' && diagState.data ? diagState.data.overview : null));
    host.append(queueTableBody(lastItems, null, cur.id, refresh, queuePage));
    // 活跃条目 N ≤ 5 单页展示、不渲染分页条（隐藏式满足「翻页按钮禁用或隐藏」验收口径）；
    // 空队列（N=0）与全历史（活跃 N=0）同样不渲染，保持对应空态文案
    if (active.length > QUEUE_PAGE_SIZE) {
      host.append(queuePagerBar(active.length, queuePage, totalPages, p => {
        // 翻页零请求：只改页码后本地重渲染，数据新鲜度由既有 10s 轮询保证
        queuePage = p;
        renderQueue();
      }));
    }
    // REQ-2026-1762：有效列表（含空态）渲染完成——此后内容未变拍才允许短路跳过重建
    listRendered = true;
  }

  /** silent=true 静默刷新（定时器），false 显示加载态（首次/手动）；
      只负责拉取并更新视图状态，渲染统一走 renderQueue（页码保持与钳制收敛在该入口） */
  async function refresh(silent) {
    if (!silent) {
      host.innerHTML = '';
      host.append(h('div', { class: 'dim', style: 'font-size:12.5px;padding:14px 0' }, spinner(), uiText(' 加载需求队列…')));
      // REQ-2026-1762：加载占位非有效列表——304/同内容 200 也必须走 renderQueue 替换占位
      listRendered = false;
    }
    // REQ-2026-1596（设计 D1/§1.6.2，TL 冻结）：诊断与列表同批并行——同一时刻发起两个独立请求，
    // 互不 await 阻塞；诊断失败不置 lastError、不影响队列渲染/分页/轮询，随下次刷新自动重试。
    // host.isConnected 守卫：弹框已关/项目已切则丢弃旧响应（项目隔离，AC-07）
    // REQ-2026-1743 P1-A：诊断改条件请求（携带上一拍 ETag）——304 未变拍跳过状态更新
    // （本地 diagState 即最新；finally 的原位重渲染为等幂小节刷新，语义与「或原位刷新计数」契约一致）
    API.queueDiagnosticsConditional(cur.id, queueEtags.diag)
      .then(cr => {
        if (!host.isConnected) return;
        if (cr.notModified) return; // 304：诊断未变，状态保持（etag 不更新——同内容同标签）
        queueEtags.diag = cr.etag;
        const d = cr.data;
        // 防御归一（设计 §1.6.4 旧 BE 滚动发布窗口）：缺必需字段按加载失败兜底，新 FE 不白屏
        if (!d || typeof d !== 'object' || !d.overview || !Array.isArray(d.reasons) || !d.impact) {
          diagState.status = 'error'; diagState.data = null;
          diagState.error = { message: uiText('诊断响应缺少必需字段（可能为旧版后端）'), status: null };
          return;
        }
        diagState.status = 'ok'; diagState.data = d; diagState.error = null;
      })
      .catch(e => {
        if (!host.isConnected) return;
        diagState.status = 'error'; diagState.data = null;
        diagState.error = { message: e.message, status: e.status };
      })
      .finally(() => { if (host.isConnected) renderDiagSafe(); });
    // REQ-2026-1679（设计 §1.6/D14）：wait-stats 第三并行请求——与列表/诊断独立，失败互不影响；
    // 404 = 旧 BE 无此端点 → absent，等待分布区不渲染（additive，既有行为逐字不变）；
    // 其它失败仅置本小节 error 态（行内提示），随下次刷新自动重试；host.isConnected 守卫同上（项目隔离）
    // REQ-2026-1743 P1-A：改条件请求（携带上一拍 ETag）——304 未变拍跳过状态更新（本地即最新）
    API.queueWaitStatsConditional(cur.id, queueEtags.wait)
      .then(cr => {
        if (!host.isConnected) return;
        if (cr.notModified) return;
        queueEtags.wait = cr.etag;
        const w = cr.data;
        // 防御归一（诊断 §1.6.4 同范式）：缺必需字段按加载失败兜底，新 FE 不白屏
        if (!w || typeof w !== 'object' || !w.current || !Array.isArray(w.current.cells)
          || !w.history || !Array.isArray(w.history.cells)) {
          waitStatsState.status = 'error'; waitStatsState.data = null;
          waitStatsState.error = { message: uiText('等待分布响应缺少必需字段（可能为旧版后端）'), status: null };
          return;
        }
        waitStatsState.status = 'ok'; waitStatsState.data = w; waitStatsState.error = null;
      })
      .catch(e => {
        if (!host.isConnected) return;
        if (e.status === 404) {
          waitStatsState.status = 'absent'; waitStatsState.data = null; waitStatsState.error = null;
          return;
        }
        waitStatsState.status = 'error'; waitStatsState.data = null;
        waitStatsState.error = { message: e.message, status: e.status };
      })
      .finally(() => { if (host.isConnected) renderDiagSafe(); });
    try {
      // REQ-2026-1743 P1-A：列表改条件请求（携带上一拍 ETag）——304 未变拍复用本地 lastItems/
      // pauseState/开关校准（即最新），静默拍跳过整表重渲染（DOM 零抖动）；首开/手动刷新（!silent）
      // 走 renderQueue 替换加载占位。旧 BE 无 ETag 头 → etag=null，后续拍不带条件恒 200（逐字回退）。
      // 队列域写路径（move/remove/retry/依赖增删）后 refresh 协商：服务端 ETag 内容寻址，写后自然 200 新数据。
      const cr = await API.listRequirementQueueConditional(cur.id, queueEtags.list);
      if (cr.notModified) {
        if (!silent) renderQueue();
        return;
      }
      queueEtags.list = cr.etag;
      depEvidenceCache.clear(); // 列表新纪元：下钻依据缓存随之失效（条目重新分析后依据可能变化）
      const r = cr.data;
      lastItems = r.items || [];
      lastError = null;
      // REQ-2026-1555（设计 §6.3）：pauseState 字符串白名单校验（缺省/非法回落 running，与后端读时回落同口径），
      // 同步回写 DB.projects 对应项目——列表徽标/详情页头/队列 banner 与「立即派发」disabled 判定单一事实源
      lastPauseState = (r.pauseState === 'pausing' || r.pauseState === 'paused') ? r.pauseState : 'running';
      lastPauseOwner = r.pauseOwner === 'refactor' ? 'refactor' : null;
      lastRefactorPlanId = r.refactorPlanId || null;
      const qp = DB.projects.find(x => x.id === cur.id);
      if (qp) qp.pauseState = lastPauseState;
      if (r.maxParallel) {
        parallelSel.value = String(r.maxParallel);
        parallelText.textContent = uiText("并行上限 {0}", r.maxParallel);
      }
      // REQ-2026-1498：开关状态随队列响应校准（严格 boolean 判断，false 同样生效；
      // 旧响应缺字段时保持缺省「开」显示，与后端读时回落一致）
      if (typeof r.autoReviewEnabled === 'boolean') {
        autoReviewSel.value = r.autoReviewEnabled ? 'on' : 'off';
        autoReviewText.textContent = uiText("自动复盘 {0}", (r.autoReviewEnabled ? uiText('开') : uiText('关')));
      }
    } catch (e) { lastItems = []; lastError = e.message; }
    renderQueue();
  }

  // REQ-2026-1723 阶段一：队列诊断 10s 轮询统一接入 PollHub——周期防重叠（上轮 refresh 在途跳过本拍）、
  // document.hidden 暂停（hidden 期间 0 次）+恢复可见立即刷新一次、连续失败退避（lastError 存在=失败信号，
  // 成功拍恢复 10s）、登出/401 停（auth teardown）。host.isConnected 自清守卫保留（closeAllModals 直接清 DOM
  // 不触发 onClose 的路径），PollHub.unregister 幂等双清。
  const diagPollName = 'queue-diag:' + cur.id;
  PollHub.register(diagPollName, {
    fn: async () => {
      if (!host.isConnected) { PollHub.unregister(diagPollName); return; }
      await refresh(true);
      // 连续失败信号（refresh 内部吞错写入 lastError 展示；抛给 PollHub 触发退避，成功拍自动恢复）
      if (lastError) throw new Error(lastError);
    },
    intervalMs: QUEUE_POLL_MS,
    immediate: false,
    scope: 'view',
  });
  // REQ-2026-1747（FE-3，design §8.2 迁移清单 4）：队列弹框 disposer 兜底——render 路径关模态时停轮询
  // （closeAllModals 已触发 _hdOnRemove/onClose、PollHub scope=view 已随 stopViewScoped 停；disposer 幂等兜底）。
  if (typeof registerViewTeardown === 'function') registerViewTeardown(host, () => { PollHub.unregister(diagPollName); });
  const dlg = modal({
    title: uiText("需求队列 · {0}", cur.name),
    width: 1280,
    body: host,
    footer: [
      h('span', { class: 'dim', style: 'font-size:12px;white-space:nowrap' }, icon('clock', 13), uiText(' 每 10s 自动刷新 ·')),
      canDevelop ? parallelSel : parallelText,
      // REQ-2026-1498：自动复盘开关并列并行上限（developer 控件 / 浏览者只读文本，设计 §2.6）
      canDevelop ? autoReviewSel : autoReviewText,
      // 周期优化面板入口（依赖保鲜 + 热点拆分设置/报告/审批；2026-12-17 两设计文档）
      h('button', { class: 'btn sm ghost', onclick: () => openPeriodicOptModal(cur.id, () => refresh(true)) },
        icon('hd-dependency', 16), uiText('周期优化')),
      h('div', { class: 'spacer' }),
      h('button', { class: 'btn sm ghost', onclick: () => refresh(false) }, icon('hd-refresh', 16), uiText('立即刷新')),
      h('button', { class: 'btn', onclick: () => dlg.close() }, uiText('关闭')),
    ],
    onClose: () => PollHub.unregister(diagPollName),
  });
  await refresh(false);
  return dlg;
}

function fmtQueueTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const p = n => String(n).padStart(2, '0');
  return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}
