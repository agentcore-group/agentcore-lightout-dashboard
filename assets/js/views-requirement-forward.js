/* ============================================================
   视图：需求转发（本地需求 → 外部需求平台的目标项目）
   目标地址 = 目标平台（type）+ 平台实例（instance）+ 目标项目（targetId）。
   目前支持云效 Projex（在指定云效项目的需求列表中创建需求工作项）；
   新增平台（如 Jira）由后端注册表自动出现在「转发到」下拉，本文件无需改动。
   ============================================================ */

window.Views = window.Views || {};

/** 云效 provider（yunxiao / yunxiao-<实例名>）→ 云效实例名（默认实例为 default） */
function yunxiaoInstanceOf(provider) {
  return !provider || provider === 'yunxiao' ? 'default' : String(provider).replace(/^yunxiao-/, '');
}

/** 当前项目需求平台绑定的云效项目（最可能的转发目标，用于默认选中）；未绑定云效项目返回 null */
function boundYunxiaoTarget(project) {
  const src = project && project.sources && project.sources.req;
  if (!src || !src.provider || srcKindOf(src.provider) !== 'yunxiao') return null;
  const targetId = String((src.locator || {}).spaceId || '');
  return targetId ? { instance: yunxiaoInstanceOf(src.provider), targetId } : null;
}

/* 转发状态徽标 */
const FORWARD_STATUS = {
  pending: { label: uiText('转发中'), tone: 'cyan' },
  success: { label: uiText('已转发'), tone: 'green' },
  failed: { label: uiText('转发失败'), tone: 'red' },
};
function forwardStatusBadge(f) {
  const meta = FORWARD_STATUS[f.status] || { label: f.status, tone: 'gray' };
  return badge(meta.label, meta.tone);
}

/** 转发结果文案：已转发到云效 Projex「项目名」（编号） */
function forwardDoneText(f) {
  const code = f.externalCode || (f.externalId ? 'ID ' + f.externalId : '');
  return uiText("已转发到{0}「{1}」{2}", (f.typeLabel || f.type), (f.targetName || f.targetId), (code ? '（' + code + '）' : ''));
}

/* 转发目标选择器：目标平台下拉 + 平台相关的目标地址子项（云效 = 实例 + 项目）。
 * opts: { project }  当前项目（默认选中其需求平台绑定的云效项目）；
 *       { allowNone } 缺省 true：首项为「不转发」；false：默认选中首个可用平台（转发已有需求时用）；
 *       { preset } 预选目标 { type, instance, targetId }（转发失败重试时用）。
 * 返回 { el, value, incomplete }：
 *   value() → 未选择转发或目标项目未选时为 null，否则 { type, instance, targetId, targetName }；
 *   incomplete() → 已选择转发但目标项目未选（提交前校验）。
 * 可选平台与实例来自 GET /requirement-forward/kinds（只含已配置凭证的实例），
 * 目标项目列表按所选实例实时拉取（与「配置产线」弹窗的云效项目下拉同一数据源）。 */
function forwardTargetPicker(opts) {
  opts = opts || {};
  const bound = boundYunxiaoTarget(opts.project);
  const preset = opts.preset || null;
  let kinds = [];       // 可用的目标平台（仅含已配置实例的平台）
  let targets = [];     // 当前实例下已加载的目标项目
  let seq = 0;          // 项目列表请求序号：切换平台/实例时丢弃过期响应

  const kindSel = select({ options: [{ value: '', label: uiText('不转发') }], value: '' });
  const kindHint = h('span', { class: 'hint' }, '');
  const instSel = select({ options: [] });
  const projectPick = searchSelect({ placeholder: uiText('搜索项目…'), noneLabel: uiText('请选择要转发到的云效项目') });
  const instField = field({ label: uiText('云效实例'), control: instSel });
  const projField = field({ label: uiText('目标项目'), required: true, control: projectPick.el,
    hint: uiText('转发后在该云效项目的需求列表中生成一条需求工作项（标题 / 描述 / 验收标准同步，指派人为云效凭证所属账号）') });
  // 卡片内字段不再保留底部外边距，避免卡片下方留白过大
  instField.style.marginBottom = '0';
  projField.style.marginBottom = '0';
  const loadErr = h('div', { class: 'hint', style: 'display:none;color:var(--amber)' });
  const targetBox = h('div', { class: 'form-card', style: 'display:none' },
    instField, projField, loadErr);
  // 目标子项不放进「转发到」的 label 内：label 的隐式控件会落到首个可标记后代（平台下拉），
  // 点击子项空白处会被浏览器合成为平台下拉的点击
  const el = h('div', null, field({ label: [icon('hd-forward', 16), uiText('转发到外部需求平台')], control: kindSel, hint: kindHint }), targetBox);

  const selectedKind = () => kinds.find(k => k.type === kindSel.value) || null;

  /** 拉取所选实例下的目标项目；preferId 为需要默认选中的项目（绑定项目 / 重试预选）。
   *  每次加载前先清空已选项目：切换实例后上一实例选中的项目不得沿用（即使新列表里恰好有同 ID 的项目） */
  function loadTargets(kind, instance, preferId) {
    const my = ++seq;
    targets = [];
    loadErr.style.display = 'none';
    projectPick.setValue('');
    projectPick.setLoading(true);
    API.listForwardTargets(kind.type, instance)
      .then(r => {
        if (my !== seq) return;
        targets = r.targets || [];
        projectPick.setOptions(targets);
        if (preferId) projectPick.setValue(preferId);
      })
      .catch(e => {
        if (my !== seq) return;
        projectPick.setError(e.message || uiText('加载失败'));
        if (preferId) projectPick.setValue(preferId);
        loadErr.replaceChildren(uiText("目标项目列表加载失败：{0} ", e.message),
          h('a', { onclick: () => loadTargets(kind, instance, preferId) }, uiText('重试')));
        loadErr.style.display = '';
      });
  }

  /** 按所选平台重建实例下拉并加载目标项目；未选平台时收起目标子项。
   *  默认选中顺序：重试预选的实例 → 当前项目需求平台绑定的云效实例 → 首个实例 */
  function applyKind() {
    const kind = selectedKind();
    seq++; // 作废在途的项目列表请求
    targetBox.style.display = kind ? '' : 'none';
    if (!kind) return;
    const presetMatches = preset && preset.type === kind.type;
    const boundMatches = !!bound && (!presetMatches || preset.instance === bound.instance);
    const preferInstance = (presetMatches && preset.instance) || (boundMatches && bound.instance) || kind.instances[0].name;
    instSel.replaceChildren(...kind.instances.map(i =>
      h('option', { value: i.name, selected: i.name === preferInstance ? '' : null }, i.label)));
    // 只有一个实例时无需选择，隐藏实例下拉
    instField.style.display = kind.instances.length > 1 ? '' : 'none';
    const instance = instSel.value; // 预选实例不在可选范围时回落首个实例
    // 默认选中的目标项目：重试预选的项目，否则当前项目绑定的云效项目（须属于当前实例）
    const preferId = (presetMatches && preset.instance === instance && preset.targetId)
      || (bound && bound.instance === instance ? bound.targetId : '');
    loadTargets(kind, instance, preferId);
  }

  kindSel.addEventListener('change', applyKind);
  instSel.addEventListener('change', () => {
    const kind = selectedKind();
    // 切到当前项目绑定的云效实例时默认选中其绑定的项目，其余实例不预选
    if (kind) loadTargets(kind, instSel.value, bound && bound.instance === instSel.value ? bound.targetId : '');
  });

  (async () => {
    try {
      kinds = ((await API.listForwardKinds()).kinds || []).filter(k => (k.instances || []).length);
    } catch (e) {
      kindSel.disabled = true;
      kindHint.style.color = 'var(--amber)';
      kindHint.textContent = uiText("转发选项加载失败：{0}", e.message);
      return;
    }
    if (!kinds.length) {
      kindSel.disabled = true;
      kindHint.textContent = uiText('暂无转发目标。请先在「系统配置 → 数据源接入 → 云效」配置凭证。');
      return;
    }
    const initial = opts.allowNone === false
      ? ((preset && kinds.some(k => k.type === preset.type)) ? preset.type : kinds[0].type)
      : '';
    const options = [
      ...(opts.allowNone === false ? [] : [{ value: '', label: uiText('不转发') }]),
      ...kinds.map(k => ({ value: k.type, label: k.label })),
    ];
    kindSel.replaceChildren(...options.map(o =>
      h('option', { value: o.value, selected: o.value === initial ? '' : null }, o.label)));
    kindHint.textContent = opts.allowNone === false
      ? uiText('需求将同步到所选外部需求平台的目标项目；本地需求保持不变，可在「转发记录」中查看结果。')
      : uiText('可选：选择后，需求创建成功时会同步转发到所选外部需求平台的目标项目；不转发则只保存到本地需求库。');
    applyKind();
  })();

  const value = () => {
    const kind = selectedKind();
    const targetId = kind ? projectPick.value() : '';
    // 仅当所选项目在当前实例已加载的列表中才有效（加载失败 / 列表过期时视为未选择）
    const hit = targets.find(t => t.id === targetId);
    if (!kind || !hit) return null;
    return { type: kind.type, instance: instSel.value, targetId, targetName: hit.name };
  };

  return {
    el,
    value,
    incomplete: () => !!selectedKind() && !value(),
  };
}

/** 转发已有需求：选择目标地址后转发（创建时未转发 / 转发失败后重试 / 追加转发到其它目标）。
 *  preset = 某条转发记录（重试时预选其目标平台与项目） */
function openForwardReqModal(req, preset) {
  const picker = forwardTargetPicker({ project: projectOfReq(req), allowNone: false, preset });
  const m = modal({
    title: uiText("转发到外部需求平台 · {0}", req.id), width: 560,
    body: [
      h('div', { style: 'font-size:13px;color:var(--ink2);line-height:1.7;margin-bottom:12px' },
        h('span', { class: 'dim' }, uiText('需求：')), req.title),
      picker.el,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: async ev => {
        const target = picker.value();
        if (!target) { toast(uiText('请先选择要转发到的目标项目'), 'red'); return; }
        const btn = ev.currentTarget;
        btn.disabled = true;
        btn.innerHTML = '';
        btn.append(spinner(), uiText(' 转发中…'));
        try {
          const r = await API.forwardRequirement(req.localId, target);
          m.close();
          toast(forwardDoneText(r.forward), 'green');
          render();
        } catch (e) {
          // 转发失败已记录在需求时间线与转发记录中，关闭弹窗后重绘展示
          m.close();
          toast(e.message, 'red');
          render();
        }
      } }, icon('hd-forward', 16), uiText('确认转发')),
    ],
  });
}

/** 需求详情 · 转发记录面板：列出各目标地址的转发状态；未成功的条目展示原因并提供重试。
 *  REQ-2026-1489（设计 §3.2.7/§5.4）：转发重试属 developer 级写操作，浏览者隐藏「重试」，记录只读展示 */
function forwardPanel(req) {
  const canDevelop = canDevelopProject(projectOfReq(req));
  return panel({
    title: uiText('转发记录'), class: 'mt', sub: uiText('外部需求平台'),
    body: (req.forwards || []).map(f => h('div', { style: 'padding:9px 0;border-bottom:1px dashed var(--line)' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        badge(f.typeLabel, 'cyan'),
        h('span', null, '「' + (f.targetName || f.targetId) + '」'),
        f.externalCode && h('span', { class: 'mono', style: 'color:var(--ink2)' }, f.externalCode),
        h('span', { class: 'spacer' }),
        forwardStatusBadge(f),
        canDevelop && f.status !== 'success'
          ? h('button', { class: 'btn sm ghost', onclick: () => openForwardReqModal(req, f) }, icon('refresh', 13), uiText('重试'))
          : null),
      f.error && h('div', { class: 'hint', style: 'color:var(--amber);margin-top:4px;word-break:break-word' }, uiText("原因：{0}", f.error)))),
  });
}
