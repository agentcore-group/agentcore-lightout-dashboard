/* ============================================================
   视图：需求管理 · 继续修改（自 views-requirements.js 物理拆分，2026-12-24）
   包含：继续修改与遗留
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */


/* ==================== REQ-2026-1724：已完成需求「继续修改」统一编辑器（设计契约 §2 D1/D2/D3/D4/D5/D6） ====================
   契约：docs/design/2026-12-25-req-2026-1724-continue-editor-reuse.md
   与新建需求共用同一套编辑组件与 AI 帮写调用路径（reqDraftAssistant mode:'continue' + reqFootprintLocator +
   reqBodyImageUploader 正文图通道 + designAssetsZone create 模式 draft 集），无第二份编辑器/上传/AI 起草实现（AC1）。
   能力（AC2）：一句话修改想法（想法富文本，必填纯文本非空 E-RND-33）/ 粘贴上传图片并由 AI 理解 /
   帮写四阶段进度·取消·重试 / 设计资料与附件 / 代码图谱分析与仓库范围识别 / 本轮确认区可编辑 / 跳过 AI 直提。
   顶部显示编号 + 原始标题 + 「第 N 轮」徽章（N=maxRoundNo+1，按实际轮号）；主按钮「发起第 N 轮修改」。
   历史轮次与上轮交付摘要可折叠、按需拉取（D4/AC4，绝不预拉全量日志/产物）。
   团队/优先级/环境默认继承，优先级可按 developer 权限调整（D5，TL 裁定①）；更改执行目标缺省不传 = 后端继承链权威。
   按轮隔离 + 幂等（D3/AC5）：想法图经正文通道上传绑轮（ideaImages），确认区参考图 bodyImageIds，
   设计资料 assetSetId 提交时绑轮；clientToken 每次打开生成一个、网络重试复用（命中既有轮 replayed:true）。
   取消/关闭零副作用：提交前无任何创建轮次/派单写调用（资料/正文图暂存弃用 TTL 清理，AI 帮写纯内存）；
   关闭释放 File 引用/objectURL（onClose + _hdOnRemove + MutationObserver 三路径，对齐创建弹窗）。
   防重复提交：提交即 disabled + spinner + submitting 守卫 + clientToken 幂等；失败恢复按钮、保留已填内容。
   legacy 四函数（1654 存量通道）零触碰。 */
async function openContinueModifyReq(req, local) {
  const projectId = req.projectId || (currentProject() || {}).id;
  const rounds = req.rounds || [];
  const maxNo = rounds.reduce((m, r) => Math.max(m, Number(r.roundNo) || 0), 0);
  const nextNo = maxNo + 1; // 按实际轮号递增，不硬编码 2（D6）
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  // 继承展示口径（1603 §2.5/§2.8.2）：通道 = 最新轮 channel ?? 最近执行通道 ?? team；名称仅展示，权威解析在后端
  const channel = (last && last.channel) || req.lastExecChannel || 'team';
  const inheritTeamName = (last && last.channel === 'team' && last.teamName) || req.lastExecTeamName || req.queueTeamName || null;
  const lastFull = last ? reqRoundDetailCache.get(req.id + ':' + last.roundNo) : null;
  const inheritAgentName = (last && last.channel === 'solo' && lastFull && lastFull.deliverableRefs && lastFull.deliverableRefs.agentName)
    || req.lastExecAgentName || null;
  const inheritName = channel === 'team' ? inheritTeamName : inheritAgentName;

  // 幂等键（D3）：每次打开弹窗生成一个 token，首次提交携带，网络重试复用同 token（服务端命中既有轮返回 replayed）
  const clientToken = 'cm-' + (window.crypto && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random().toString(36).slice(2));

  /* ---------- 本轮确认区（AI 回填后可编辑 / 手工填写 / 跳过 AI 缺省，D6/AC3） ---------- */
  const titleIn = input({ placeholder: uiText('本轮标题（缺省沿用原标题）'), value: req.title || '' });
  titleIn.setAttribute('aria-label', uiText('本轮标题（缺省沿用原标题）'));
  const descIn = richText({ placeholder: uiText('本轮增量描述…（可直接粘贴图片）'), uploadImage: reqBodyImageUploader(projectId) });
  descIn.setAttribute('aria-label', uiText('本轮增量描述（可粘贴图片）'));
  const suggestionsIn = textarea({ rows: 3, placeholder: uiText('实施建议（可选）…') });
  suggestionsIn.setAttribute('aria-label', uiText('实施建议（可选）'));
  // 优先级（默认继承需求优先级，developer 可调，仅对本轮生效，D5/TL 裁定①）
  const priSel = select({ options: [
    { value: 'P0', label: uiText('P0 · 紧急') }, { value: 'P1', label: uiText('P1 · 高') }, { value: 'P2', label: uiText('P2 · 中') }], value: req.priority || 'P2' });
  // 开发环境描述与本轮验收标准（与创建弹窗同款富文本 + 正文图通道；环境基线共享 reqEnvBaseline）
  const acceptIn = richText({ placeholder: '', uploadImage: reqBodyImageUploader(projectId) });
  acceptIn.setAttribute('aria-label', uiText('开发环境描述与本轮验收标准'));

  // 环境描述基线（共享助手，与创建弹窗同一实现）；首帧基线 + AI 回填/代码图谱收窄复用，绝不二次富化
  const env = await reqEnvBaseline();
  acceptIn.textContent = env.envDesc + env.pipeDesc;
  let acceptEnvBaseline = env.envDesc + env.pipeDesc;

  /* ---------- 代码图谱定位（共享工厂，与创建弹窗同一实例化代码，AC1/AC2⑤） ---------- */
  const locator = reqFootprintLocator({
    projectId,
    footprintInput: () => ({ title: titleIn.value.trim(), description: descIn.textContent }),
    repos: () => env.envRepoList,
    hasBoundRepos: () => env.hasBoundRepos,
    acceptEl: acceptIn,
    envDesc: env.envDesc,
    pipeDesc: env.pipeDesc,
    alive: () => m.overlay.isConnected,
    onEnvBaseline: t => { acceptEnvBaseline = t; },
  });

  /* ---------- AI 帮写（共享工厂 mode:'continue'，同端点同调用路径，additive mode/requirementId，D2/AC1） ----------
     onSuccess 回填本轮确认区（标题/增量描述/实施建议/验收标准/优先级，全部可编辑）；续轮不做重合检测（showOverlap:false）。 */
  const assistant = reqDraftAssistant({
    projectId,
    mode: 'continue',
    requirementId: req.localId,
    alive: () => m.overlay.isConnected,
    ideaPlaceholder: uiText('一句话描述本轮修改想法，可粘贴/插入图片（最多 4 张）…'),
    ideaId: 'cmreq-idea',
    showOverlap: false,
    hintText: uiText('起草 Agent 将结合原始目标、历史轮次、上一轮交付、测试遗留与当前代码，生成本轮标题/增量描述/实施建议/验收标准草稿；回填后需人工确认发起，不会自动提交。'),
    fillText: uiText("草稿已回填，请核对编辑后点「发起第 {0} 轮修改」；也可修改想法再次帮写（验收标准块会重建，不累积）。", nextNo),
    fillToast: uiText('AI 草稿已回填，请核对后发起本轮'),
    onSuccess: d => {
      // 回填整体重建确认区（textContent 覆盖）——先撤销既有正文参考图 objectURL 防泄漏
      revokeBodyImages(descIn);
      revokeBodyImages(acceptIn);
      titleIn.value = d.title || req.title || '';
      descIn.textContent = d.description || '';
      suggestionsIn.value = d.suggestions || '';
      // 幂等回填：基于环境基线重建验收标准域，再追加【验收标准】块（逐条编号），重复起草不累积
      const items = String(d.acceptance || '').split('\n').map(s => s.trim()).filter(Boolean)
        .map((s, i) => (i + 1) + '. ' + s).join('\n');
      acceptIn.textContent = acceptEnvBaseline + (items ? uiText("\n\n【验收标准】\n{0}", items) : '');
      if (d.priority) priSel.value = d.priority;
    },
    onFootprintRefill: () => locator.run(false),
  });
  titleIn.addEventListener('input', locator.schedule);
  descIn.addEventListener('input', locator.schedule);

  /* ---------- 设计资料与附件（REQ-2026-1512 create 模式 draft 集语义，提交时绑轮，D3/AC2④） ----------
     惰性建集 + 逐份串行上传（draft 集 owner 可写、不过 requirementEditLock，done 合法；REQ-2026-1740：online 并入 done）；
     取消/关闭弃用 draft 集（TTL 清理），不创建轮次。solo 通道维持团队-only 派发边界，快照仅记录供展示（TL 裁定②）。 */
  const assetZone = designAssetsZone({ mode: 'create', projectId });

  /* ---------- 继承展示（只读 dim 行）：所属项目恒继承；执行通道与团队/执行人默认继承上一轮 ---------- */
  const inheritBlock = h('div', { class: 'f' },
    h('span', { class: 'fl' }, uiText('继承信息（自动带入，无需重复填写）')),
    h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.8' },
      h('div', null, uiText('所属项目：'), req.project || '—'),
      h('div', null, uiText('执行通道：'), channel === 'team' ? uiText('团队') : uiText('单兵')),
      h('div', null, (channel === 'team' ? uiText('执行团队：') : uiText('执行人：'))
        + (inheritName || uiText('名称未知（按服务端继承解析）'))
        + (inheritName ? uiText('（默认继承上一轮）') : ''))));

  /* ---------- 更改执行目标（可选）：异步只读拉取已导入团队构建下拉；加载中/失败降级不阻塞提交 ---------- */
  const targetHost = h('div', { class: 'f' },
    h('span', { class: 'fl' }, uiText('更改执行目标（可选）')),
    h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 执行目标列表加载中…（缺省按默认继承下发）')));
  let targetSel = null;
  function degradeTarget() {
    targetHost.replaceChildren(
      h('span', { class: 'fl' }, uiText('更改执行目标（可选）')),
      h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.7' }, uiText('目标列表加载失败，将按默认继承下发（服务端权威解析）')));
  }

  /* ---------- 历史轮次 / 上轮交付摘要折叠区（D4/AC4：按需拉取，绝不预拉全量日志/产物） ---------- */
  /** 通用折叠块：首次展开才触发 onFirstExpand（懒加载）；aria-expanded + chevron 方向反馈 */
  function collapsible(labelText, onFirstExpand) {
    const bodyHost = h('div', { style: 'display:none;margin-top:8px' });
    let loaded = false;
    let chev = icon('hd-chevron', 14);
    const btn = h('button', { class: 'btn sm ghost', type: 'button', 'aria-expanded': 'false',
      style: 'display:flex;align-items:center;gap:6px;width:100%;justify-content:flex-start',
      onclick: () => {
        const open = bodyHost.style.display === 'none';
        bodyHost.style.display = open ? '' : 'none';
        btn.setAttribute('aria-expanded', String(open));
        const fresh = icon(open ? 'hd-chevron-up' : 'hd-chevron', 14);
        chev.replaceWith(fresh); chev = fresh;
        if (open && !loaded) { loaded = true; onFirstExpand(bodyHost); }
      } }, chev, labelText);
    return h('div', { class: 'f' }, btn, bodyHost);
  }

  /** 单轮详情按需拉取（复用 reqRoundDetailCache 缓存范式）：命中缓存直接渲染，否则 GET rounds/:roundNo */
  function loadRoundDetail(r, host) {
    const cacheKey = req.id + ':' + r.roundNo;
    const cached = reqRoundDetailCache.get(cacheKey);
    if (cached) { paintRoundDetail(cached, host); return; }
    host.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 轮次详情加载中…')));
    API.getRequirementRound(req.id, r.roundNo).then(res => {
      if (!host.isConnected) return;
      reqRoundDetailCache.set(cacheKey, res.round);
      paintRoundDetail(res.round, host);
    }).catch(e => {
      if (!host.isConnected) return;
      host.replaceChildren(h('div', { style: 'color:var(--amber);font-size:12.5px' }, uiText("轮次详情加载失败：{0}", (e.message || uiText('未知错误')))));
    });
  }
  /** 单轮详情轻量渲染：统一编辑器轮（editorVersion2）= 想法 + 确认块；legacy cm 轮 = 修改意见 + 补充验收（逐字口径） */
  function paintRoundDetail(full, host) {
    const snap = full.inputSnapshot || {};
    const nodes = [];
    const pre = text => h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7' }, text);
    if (snap.editorVersion === 2) {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('本轮想法')));
      nodes.push(pre(snap.idea || snap.supplement || uiText('（无）')));
      const c = snap.confirmed || {};
      if (c.title) nodes.push(h('div', { style: 'font-size:12.5px;margin-top:4px' }, h('span', { class: 'dim' }, uiText('本轮标题：')), c.title));
      if (c.descriptionHtml) { const d = h('div', { class: 'req-desc', html: c.descriptionHtml }); nodes.push(d); hydrateBodyImages(d); }
      if (c.suggestions) nodes.push(h('div', { style: 'font-size:12.5px;margin-top:4px' }, h('span', { class: 'dim' }, uiText('实施建议：')), c.suggestions));
      if (c.acceptanceHtml) { const a = h('div', { class: 'req-desc', html: c.acceptanceHtml }); nodes.push(a); hydrateBodyImages(a); }
    } else {
      nodes.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText('本轮修改意见')));
      nodes.push(snap.opinionHtml ? h('div', { class: 'req-desc', html: snap.opinionHtml }) : pre(snap.supplement || uiText('（无）')));
      if (snap.acceptanceSupplement) {
        nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-top:4px' }, uiText('本轮补充验收标准')));
        nodes.push(snap.acceptanceSupplementHtml ? h('div', { class: 'req-desc', html: snap.acceptanceSupplementHtml }) : pre(snap.acceptanceSupplement));
      }
    }
    host.replaceChildren(...nodes);
  }
  /** 历史轮次列表（数据源 = 详情 DTO rounds 摘要，零额外请求）；每轮「详情」按钮展开才按需拉单轮全量 */
  function renderHistory(bodyHost) {
    if (!rounds.length) { bodyHost.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无历史轮次（本次将是第 1 轮）'))); return; }
    rounds.forEach(r => {
      const st = ROUND_STATUS_META[r.status] || { label: r.status, tone: 'gray' };
      const detailHost = h('div', { style: 'display:none;margin-top:6px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg2)' });
      let detailLoaded = false;
      const toggleBtn = h('button', { class: 'btn sm ghost', type: 'button', onclick: () => {
        const open = detailHost.style.display === 'none';
        detailHost.style.display = open ? '' : 'none';
        if (open && !detailLoaded) { detailLoaded = true; loadRoundDetail(r, detailHost); }
      } }, uiText('详情'));
      bodyHost.append(h('div', { style: 'padding:6px 0;border-top:1px dashed var(--line);font-size:12.5px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          h('strong', null, uiText("第 {0} 轮", r.roundNo)), miniBadge(st.label, st.tone),
          h('span', { class: 'dim' }, roundChannelText(r, req) + ' · ' + roundTimeRange(r)), toggleBtn),
        h('div', { class: 'dim', style: 'margin-top:2px' }, roundHeaderText(r)),
        detailHost));
    });
  }
  /** 上轮交付摘要（展开才 GET deliverables?roundNo=N + reviews；仅文件名/元信息/报告摘录，不读内容字节） */
  function renderPrevDelivery(bodyHost) {
    if (!last) { bodyHost.append(h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无上一轮交付（本次将是第 1 轮）'))); return; }
    bodyHost.replaceChildren(h('div', { class: 'dim', style: 'font-size:12.5px' }, spinner(), uiText(' 上一轮交付摘要加载中…')));
    Promise.all([
      API.getRequirementDeliverables(req.id, last.roundNo).catch(() => null),
      API.listRequirementReviews(req.id).catch(() => null),
    ]).then(([del, rev]) => {
      if (!bodyHost.isConnected) return;
      const nodes = [];
      nodes.push(h('div', { class: 'dim', style: 'font-size:12px' }, uiText("第 {0} 轮结果摘要", last.roundNo)));
      nodes.push(h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;max-height:160px;overflow:auto' }, last.resultSummary || uiText('（无摘要）')));
      if (del && Array.isArray(del.items)) {
        nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px' }, uiText("交付产物（{0} 份，仅列文件名，不加载内容）", del.items.length)));
        del.items.slice(0, 10).forEach(it => nodes.push(h('div', { class: 'mono', style: 'font-size:11.5px;word-break:break-all' }, it.name)));
        if (del.finalResult) nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-top:4px' }, uiText("最终 Result：v{0} · {1}", del.finalResult.version, del.finalResult.status)));
      }
      const reviews = (rev && Array.isArray(rev.items)) ? rev.items : [];
      const latest = reviews.find(x => x && (x.status === 'success' || x.status === 'error')) || reviews[0];
      if (latest && latest.reportMd) {
        nodes.push(h('div', { class: 'dim', style: 'font-size:12px;margin-top:6px' }, uiText('测试复盘摘录')));
        nodes.push(h('div', { style: 'white-space:pre-wrap;word-break:break-word;font-size:12.5px;line-height:1.7;max-height:160px;overflow:auto' }, String(latest.reportMd).slice(0, 1500)));
      }
      bodyHost.replaceChildren(...nodes);
    });
  }
  const historySection = collapsible(uiText("历史轮次（{0}）", rounds.length), renderHistory);
  const prevDeliverySection = collapsible(uiText('上一轮交付摘要'), renderPrevDelivery);

  /* ---------- 提交（防重复 + clientToken 幂等 + 202 三形态 toast 镜像 dispatch/continue 先例） ---------- */
  let submitting = false;
  const submitLabel = uiText("发起第 {0} 轮修改", nextNo);
  const submitBtn = h('button', { class: 'btn primary', onclick: onSubmit }, icon('hd-dispatch', 16), submitLabel);
  function resetSubmit() {
    submitBtn.disabled = false;
    submitBtn.innerHTML = '';
    submitBtn.append(icon('hd-dispatch', 16), submitLabel);
  }
  async function onSubmit() {
    if (submitting) return; // 防重复点击守卫
    // 预检镜像后端 E-RND-33（想法纯文本非空）与 zod ≤2000；违反 → toast 拦截，不提交
    const ideaText = assistant.idea.text().trim();
    if (!ideaText) { toast(uiText('修改想法不能为空（请输入一句话修改想法，可附图片）'), 'red'); return; }
    if (ideaText.length > 2000) { toast(uiText('想法过长（最多 2000 字），请精简后重试'), 'red'); return; }
    // 设计资料创建守卫：存在待上传/上传中/失败行 → 拦截
    if (assetZone.hasPending()) { toast(uiText('设计资料仍有未完成或失败的上传，请重试或删除后再发起'), 'red'); return; }
    submitting = true;
    submitBtn.disabled = true; submitBtn.innerHTML = ''; submitBtn.append(spinner(), uiText(' 发起中…'));
    try {
      // 代码图谱定位兜底（与创建弹窗同款）：当前文本尚无定位结果时先等一次定位（≤4s）
      if (env.hasBoundRepos && projectId) {
        if (locator.state() === 'indexing') locator.apply({ narrowed: false, reason: uiText('代码索引正在建立或更新，尚未完成') }, false);
        else if (locator.state() !== 'done' || locator.currentText() !== locator.lastText()) await locator.flush();
      }
      // 想法图经正文通道上传（同一 reqBodyImageUploader，无第二份上传实现）→ ideaImageIds 绑轮（D3）
      const ideaImageIds = [];
      const uploader = reqBodyImageUploader(projectId);
      for (const im of assistant.idea.imageFiles()) {
        const r = await uploader(im.file);
        if (r && r.imageId) ideaImageIds.push(r.imageId);
      }
      // 确认区正文参考图按 DOM 收集去重（desc/accept 粘贴图已经同一通道上传）
      const bodyImageIds = Array.from(new Set([...bodyImageIdsOf(descIn), ...bodyImageIdsOf(acceptIn)]));
      // 本轮确认内容（全部可编辑；缺省键省略 = 服务端缺省继承/原标题/想法文本，D3/D6）
      const confirmed = {};
      const t = titleIn.value.trim(); if (t) confirmed.title = t;
      const dHtml = rtValForSave(descIn); if (dHtml) confirmed.descriptionHtml = dHtml;
      const sugg = suggestionsIn.value.trim(); if (sugg) confirmed.suggestions = sugg;
      // 验收标准：剥离环境描述前缀（环境信息由后端基线/团队快照承载，不重复入补充验收）；
      // 跳过 AI 仅填想法 → 验收域仍为环境基线 → 剥离后为空 → 省略 acceptanceHtml（acceptance='' 缺省，保持一句话轻量提交，D6）
      let aHtml = rtValForSave(acceptIn);
      const envPrefix = escapeHtmlText(acceptEnvBaseline);
      if (aHtml.startsWith(envPrefix)) aHtml = aHtml.slice(envPrefix.length).replace(/^\s+/, '');
      if (aHtml) confirmed.acceptanceHtml = aHtml;
      if (priSel.value && priSel.value !== (req.priority || 'P2')) confirmed.priority = priSel.value;
      const body = {
        opinion: escapeHtmlText(ideaText), // 转义纯文本 HTML（不再内联 MB 级 base64，想法图经 ideaImageIds 单独渲染，D3）
        clientToken,
      };
      if (ideaImageIds.length) body.ideaImages = ideaImageIds;
      if (Object.keys(confirmed).length) body.confirmed = confirmed;
      if (bodyImageIds.length) body.bodyImageIds = bodyImageIds;
      if (assetZone.assetSetId()) body.assetSetId = assetZone.assetSetId();
      // 仅显式更改时传目标键（缺省不传 = 后端继承链权威解析，1603 §2.5）
      const target = targetSel ? targetSel.value : '';
      if (target) { if (channel === 'team') body.teamId = target; else body.agentId = target; }
      const r = await API.continueModifyRequirement(req.localId, body);
      m.close();
      const no = (r.round && r.round.roundNo) || nextNo;
      if (r.replayed) {
        // clientToken 命中既有轮：幂等返回该轮，不新建（D3/AC5）
        toast(uiText("已发起第 {0} 轮修改（重复提交已幂等合并至该轮）", no), 'green');
      } else if (r.mode === 'team') {
        const e = r.entry || {};
        const rankClause = (e.status === 'pending' && e.pendingRank) ? uiText("（第 {0} 位）", e.pendingRank) : '';
        if (e.status === 'sent' || r.forwarded) {
          toast(r.taskId ? uiText("已发起第 {0} 轮修改：团队任务已创建（taskId={1}）", no, r.taskId)
            : uiText("已发起第 {0} 轮修改：已发送至团队 TL", no), 'green');
        } else if (e.status === 'failed') {
          toast(uiText("第 {0} 轮修改已入队，但创建团队任务失败：{1}", no, (e.error || uiText('未知错误'))), 'red');
          render();
          queueErrorDialog(projectId, e.error || uiText('未知错误'));
          return;
        } else {
          toast(uiText("已发起第 {0} 轮修改：已加入需求队列{1}，依赖满足后自动发送给团队", no, rankClause), 'green');
        }
      } else {
        toast(uiText("已发起第 {0} 轮修改：任务 #{1}（后台执行中）", no, r.taskId), 'cyan');
      }
      render();
    } catch (e) {
      submitting = false;
      resetSubmit(); // 失败恢复按钮、保留已填内容
      // 未导入团队：弹导入引导（dispatch/sendReqToAgent 同款处理范式）
      if (/请先配置 Agent 团队/.test(e.message)) { noAgentTeamDialog(projectId); return; }
      toast(uiText("继续修改失败：{0}", e.message), 'red');
      // 422（活跃轮次/活跃队列/状态漂移/并发冲突等）：刷新详情收敛最新状态（1603 §3.5 恢复路径）
      if (e.status === 422) render();
    }
  }

  const statusMeta = formatReqStatus(req.status);
  const m = modal({
    title: uiText("继续修改 · {0}", req.id), width: 560,
    body: [
      // 顶部：编号 + 原始标题 + 「第 N 轮」徽章 + 原需求状态（D6）
      h('div', { style: 'font-size:13px;color:var(--ink2);line-height:1.7;margin-bottom:12px' },
        h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
          h('span', { class: 'mono', style: 'font-weight:600' }, req.id),
          badge(uiText("第 {0} 轮", nextNo), 'cyan'),
          statusBadge(statusMeta)),
        h('div', { style: 'margin-top:4px' }, req.title),
        h('div', { class: 'dim', style: 'font-size:12px;margin-top:2px' },
          uiText('发起后沿用原需求编号，轮次编号自动递增；原始目标、历史轮次与当前代码基线自动带入，历史轮次内容与附件按轮隔离不覆盖。'))),
      // AI 帮写复合块（共享工厂；一句话想法 + 图片 + 进度/取消/重试）
      assistant.el,
      // 本轮确认区（可编辑 / 跳过 AI 直提）
      field({ label: uiText('本轮标题'), control: titleIn, hint: uiText('缺省沿用原标题；AI 帮写回填后可编辑') }),
      field({ label: uiText('本轮增量描述'), control: descIn, hint: uiText('可直接粘贴图片（走正文参考图通道）；跳过 AI 时缺省以想法文本为增量描述') }),
      field({ label: uiText('实施建议（可选）'), control: suggestionsIn }),
      field({ label: uiText('开发环境描述与本轮验收标准'), control: acceptIn, hint: uiText('环境描述由系统按项目代码库/流水线状态生成，代码图谱分析可收窄为本轮涉及的代码库；「AI 帮写」成功后追加【验收标准】草稿。均可编辑；仅填想法即可直接发起（验收缺省为空）') }),
      locator.el,
      // 设计资料与附件
      assetZone.el,
      // 历史轮次 / 上轮交付摘要（可折叠、按需拉取）
      historySection,
      prevDeliverySection,
      // 继承与调整
      inheritBlock,
      field({ label: uiText('优先级（默认继承）'), control: priSel, hint: uiText('默认继承需求优先级，可调整（developer 权限），仅对本轮生效') }),
      targetHost,
      h('div', { class: 'hint' },
        uiText('提交前帮写、编辑、取消不创建轮次、不派单；重复点击经幂等键合并，恰一轮生效。')),
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      submitBtn,
    ],
    // 取消/关闭零副作用：停轮询 + 取消本轮 running 草稿 + 弃用 draft 资料集 + 释放正文图 objectURL（提交前无创建轮次/派单写调用）
    onClose: () => { assistant.destroy(); locator.stop(); assetZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); },
  });
  // 视图切换 closeAllModals 不触发 onClose——经 _hdOnRemove 钩子同口径处理（对齐创建弹窗）
  m.overlay._hdOnRemove = () => { assistant.destroy(); locator.stop(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); };
  // 弹窗移除即释放想法框内联图 objectURL + 弃用资料集 + 撤销正文图（MutationObserver 覆盖两条关闭路径，清理后自断开）
  const imageCleanupObserver = new MutationObserver(() => {
    if (!m.overlay.isConnected) { assistant.idea.destroy(); assetZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); imageCleanupObserver.disconnect(); }
  });
  imageCleanupObserver.observe(document.getElementById('modal-root'), { childList: true });

  // 目标下拉异步构建（只读，不阻塞弹窗）：team 通道列含 LEADER 的已导入团队；solo 通道列各团队全部成员；
  // 首项「默认继承（X）」value=''；加载失败降级只读继承展示，不阻塞提交（逐字沿用 1603 先例）
  if (!projectId) { degradeTarget(); }
  else {
    API.listProjectAgentTeams(projectId).then(tr => {
      if (!m.overlay.isConnected) return; // 弹窗已关闭：丢弃过期响应
      const teams = (tr.teams || []).map(t => {
        const agents = ((t.members && t.members.agents) || []).filter(a => a.agentId);
        const leader = agents.find(a => a.teamRole === 'LEADER') || null;
        return { teamId: t.teamId, teamName: t.teamName || '', leader, workers: agents.filter(a => a !== leader) };
      });
      const options = [{ value: '', label: uiText("默认继承{0}", (inheritName ? '（' + inheritName + '）' : '')) }];
      if (channel === 'team') {
        teams.filter(t => t.leader).forEach(t => options.push({ value: t.teamId, label: t.teamName || t.teamId }));
      } else {
        teams.forEach(t => [t.leader, ...t.workers].filter(Boolean).forEach(a =>
          options.push({ value: a.agentId, label: (a.name || a.agentId) + ' · ' + a.agentId })));
      }
      targetSel = select({ options, value: '' });
      targetHost.replaceChildren(
        h('span', { class: 'fl' }, uiText('更改执行目标（可选）')),
        targetSel,
        h('span', { class: 'hint' }, channel === 'team'
          ? uiText('缺省沿用上一轮执行团队（服务端权威解析）；仅可更改为已导入团队')
          : uiText('缺省沿用上一轮执行人（服务端权威解析）；仅可更改为项目已导入团队成员')));
    }).catch(() => {
      if (!m.overlay.isConnected) return;
      degradeTarget();
    });
  }
}

/* ==================== REQ-2026-1654：遗留待确认操作区（legacy confirm/continue 前端入口恢复） ==================== */
/* 实现契约：docs/design/2026-12-20-req-2026-1654-legacy-awaiting-panel.md §3/§4。
   仅 legacy multi 待确认且无在途执行的记录渲染（renderReqDetail 内 legacyAwaiting 条件镜像后端门禁）；
   复用冻结 legacy 端点 API.confirmRequirementRounds / API.continueRequirementRound（api.js 零改动）；
   与 done「继续修改」（openContinueModifyReq，1603 契约⑥）完全独立，不共享状态、零触碰其函数体。
   后端冻结零改动；新需求恒 single 无 awaiting，本区块恒不渲染。 */

/** 422/网络类失败统一恢复（设计 §4.2，两弹窗同款）：状态不明先回查，避免重复派单（AC5）。
    只读回查 GET requirement（零写入）：仍待确认且无活跃轮 → 恢复提交按钮可重试；
    已收敛（awaiting 清除或出现活跃轮）→ 关弹窗 + render() 展示最新态，不盲目重提交；
    回查自身失败 → 弹窗保留、提交按钮保持 disabled，dim 提示 + 「重新回查」按钮（仅重复只读回查）。
    失败路径不得直接调 render()——其首行 closeAllModals() 会清空弹层丢失已填内容。 */
function legacyAwaitingRecheck(req, m, submitBtn, resetSubmit, hintHost) {
  submitBtn.disabled = true; submitBtn.innerHTML = ''; submitBtn.append(spinner(), uiText(' 状态回查中…'));
  hintHost.style.display = 'none';
  hintHost.replaceChildren();
  API.getRequirement(req.localId).then(d => {
    if (!m.overlay.isConnected) return; // 弹窗已关闭：丢弃过期响应
    const r = (d && d.requirement) || null;
    const stillAwaiting = !!(r && r.awaitingConfirm === true)
      && !((r.rounds || []).some(x => x.status === 'pending' || x.status === 'running'));
    if (stillAwaiting) { resetSubmit(false); return; } // 状态仍待确认：允许重试
    m.close();
    render();
  }).catch(() => {
    if (!m.overlay.isConnected) return;
    resetSubmit(true); // 提交按钮保持 disabled（原标签），仅开放只读重新回查
    hintHost.style.display = '';
    hintHost.replaceChildren(
      h('div', null, uiText('状态回查失败，请重试回查或手动刷新页面后再操作')),
      h('div', { style: 'margin-top:6px' },
        h('button', { class: 'btn sm', type: 'button',
          onclick: () => legacyAwaitingRecheck(req, m, submitBtn, resetSubmit, hintHost) }, uiText('重新回查'))));
  });
}

/** 遗留待确认操作区面板（设计 §3.2）：最近一轮结果/授权/数据驱动未完成事项/不触发部署明示；
    developer 及以上双入口按钮，viewer 信息区照常渲染但无触发按钮（AC1）。
    数据源 = 详情 DTO rounds 摘要（最新轮应为 completed，渲染条件已保证无 pending/running）；
    防御缺失显占位文案，不造数；resultSummary 纯文本 pre-wrap 渲染，绝不走 html 注入。 */
function reqConfirmActionPanel(req, local, canDevelop) {
  const rounds = req.rounds || [];
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  const body = [];
  // 最近一轮结果
  if (last) {
    const st = ROUND_STATUS_META[last.status] || { label: last.status, tone: 'gray' };
    body.push(h('div', { class: 'dim', style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px' },
      h('span', null, uiText("第 {0} 轮已完成（{1} · {2}）", last.roundNo, roundChannelText(last, req), roundTimeRange(last))),
      miniBadge(st.label, st.tone)));
    body.push(h('div', { style: 'font-size:13px;line-height:1.7;white-space:pre-wrap;margin-top:6px' },
      last.resultSummary || uiText('（无摘要）')));
  } else {
    body.push(h('div', { class: 'dim', style: 'font-size:13px' }, uiText('（暂无轮次摘要）')));
  }
  // 本轮授权（双布尔独立展示；缺省防御双未授予，不造数）
  body.push(h('div', { class: 'dim', style: 'font-size:13px;margin-top:8px' },
    uiText("本轮授权：{0}", roundAuthText(last ? last.authorization : null))));
  // 未完成事项：数据驱动的收敛状态提示，不虚构逐条清单（待确认起算时间已在 sub 承载）
  body.push(h('div', { class: 'dim', style: 'font-size:13px;line-height:1.8;margin-top:8px' },
    h('div', null, uiText("主状态：{0}（未完结，确认完成后置为「已完成」）", formatReqStatus(req.status).label)),
    req.queueStatus === 'round_done'
      ? h('div', null, uiText('队列：本轮完成待确认（确认完成后收敛为「已完成」）'))
      : null));
  // 不触发部署明示
  body.push(h('div', { style: 'font-size:13px;color:var(--amber);margin-top:8px' },
    uiText('确认完成仅收敛需求状态与队列，不会触发任何部署。')));
  // 按钮行：主次沿用 1569 旧面板范式（续轮 primary、确认默认）；viewer 只读提示无触发按钮
  if (canDevelop) {
    body.push(h('div', { style: 'display:flex;gap:8px;margin-top:12px' },
      h('button', { class: 'btn primary', onclick: () => openLegacyContinueReq(req, local) },
        icon('hd-dispatch', 16), uiText('继续修改')),
      h('button', { class: 'btn', onclick: () => openLegacyConfirmDoneReq(req, local) },
        icon('hd-done', 16), uiText('确认需求完成'))));
  } else {
    body.push(h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:12px' },
      uiText('当前角色为只读，无法确认或继续修改；如需操作请联系开发者及以上角色。')));
  }
  return panel({
    title: [icon('hd-done', 16), uiText('本轮已完成，请确认下一步')],
    sub: req.awaitingConfirmSince ? uiText("待确认自 {0}", fmtReqTime(req.awaitingConfirmSince)) : null,
    body,
  });
}

/** 「确认需求完成」弹窗（设计 §3.3）：堆叠 modal 仅关自身（不用 confirmDlg——其会 closeAllModals）。
    note 可空 ≤500（镜像后端 zod）；提交即 disabled + spinner 防重复点击（AC4）；
    成功 200 → 关弹窗 + toast + render() 收敛（status=done/awaitingConfirm=false，操作区随条件消失）；
    失败走 §4.2 统一恢复（弹窗不关闭、note 保留；422/网络类先回查）。取消/关闭零副作用。 */
function openLegacyConfirmDoneReq(req, local) {
  const noteIn = textarea({ rows: 3, placeholder: uiText('确认决策说明（可空，最多 500 字）') });
  noteIn.setAttribute('maxlength', '500');
  noteIn.setAttribute('aria-label', uiText('确认决策说明（可空，最多 500 字）'));
  const recheckHint = h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px;display:none' });
  const submitBtn = h('button', { class: 'btn primary', onclick: onSubmit }, icon('hd-done', 16), uiText('确认完成'));
  function resetSubmit(disabled) {
    submitBtn.disabled = disabled;
    submitBtn.innerHTML = '';
    submitBtn.append(icon('hd-done', 16), uiText('确认完成'));
  }
  async function onSubmit() {
    const note = noteIn.value.trim();
    if (note.length > 500) { toast(uiText('确认决策说明最多 500 字，请精简后重试'), 'red'); return; }
    submitBtn.disabled = true; submitBtn.innerHTML = ''; submitBtn.append(spinner(), uiText(' 确认中…'));
    try {
      await API.confirmRequirementRounds(req.localId, note ? { note } : {});
      mm.close();
      toast(uiText("需求 {0} 已确认完成", req.id), 'green');
      render();
    } catch (e) {
      // 弹窗不关闭、note 保留；失败路径不得直接 render()（会清空弹层丢失已填内容）
      toast(uiText("确认完成失败：{0}", e.message), 'red');
      // 422/网络类（无 status 的传输错误）：状态不明先回查（AC5）
      if (e.status === 422 || e.status == null) { legacyAwaitingRecheck(req, mm, submitBtn, resetSubmit, recheckHint); return; }
      // 400/403（参数/权限类，与状态无关）及其余状态码：恢复按钮可点，toast 透传，不回查
      resetSubmit(false);
    }
  }
  const mm = modal({
    title: uiText('确认需求完成'), width: 480,
    body: [
      h('div', { style: 'font-size:13px;color:var(--amber);line-height:1.7' },
        uiText('确认后需求置为已完成，放行下游依赖并触发代码索引刷新与自动复盘，不可撤销。')),
      h('div', { style: 'font-size:13px;line-height:1.7;margin-top:6px' }, uiText('确认完成不会触发部署。')),
      h('div', { class: 'dim', style: 'font-size:13px;line-height:1.7;margin-top:6px' },
        uiText('如还需补充实施或验证，请改用「继续修改」。')),
      field({ label: uiText('确认决策说明（可空）'), control: noteIn }),
      recheckHint,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
      submitBtn,
    ],
  });
}

/** 「继续修改」弹窗（legacy 通道，设计 §3.4）：与 done 通道 openContinueModifyReq 完全独立。
    修改意见必填纯文本 + 补充验收条件可选（提交合成 supplement ≤2000，先 trim 后计量镜像 zod）；
    继承信息只读展示（不提供更改执行目标控件、不传 teamId，缺省 = 后端继承链权威解析）；
    执行范围四值必选默认 implement；授权双 checkbox 默认不勾（不自动授予部署，AC3）。
    202 三形态 toast 镜像 dispatch/continue 先例；失败走 §4.2 统一恢复（已填内容全部保留）；
    /请先配置 Agent 团队/ 命中时追加 noAgentTeamDialog 堆叠导入引导（弹窗保留）。取消/关闭零副作用。 */
function openLegacyContinueReq(req, local) {
  const projectId = req.projectId || (currentProject() || {}).id;
  const rounds = req.rounds || [];
  const last = rounds.length ? rounds[rounds.length - 1] : null;
  // 继承展示口径（镜像 1603 先例防御链）：通道 = 最新轮 channel ?? 最近执行通道 ?? team；
  // 团队名/执行人名仅展示用，权威解析在后端继承链（同名不猜纪律）
  const channel = (last && last.channel) || req.lastExecChannel || 'team';
  const lastFull = last ? reqRoundDetailCache.get(req.id + ':' + last.roundNo) : null;
  const inheritName = channel === 'team'
    ? ((last && last.teamName) || req.queueTeamName || null)
    : ((lastFull && lastFull.deliverableRefs && lastFull.deliverableRefs.agentName) || req.lastExecAgentName || null);

  // 修改意见（必填，纯文本）
  const opinionIn = textarea({ rows: 4, placeholder: uiText('输入修改意见…（必填）') });
  opinionIn.setAttribute('aria-label', uiText('修改意见（必填）'));
  // 补充验收条件（可选，纯文本，仅对本轮生效）
  const acceptIn = textarea({ rows: 3, placeholder: uiText('补充验收条件（可选，仅对本轮生效）…') });
  acceptIn.setAttribute('aria-label', uiText('补充验收条件（可选，仅对本轮生效）'));
  // 执行范围（必填恒传，默认 implement；中文标签前后端镜像 ROUND_SCOPE_META）
  const scopeSel = select({
    options: Object.keys(ROUND_SCOPE_META).map(k => ({ value: k, label: ROUND_SCOPE_META[k].label })),
    value: 'implement',
  });
  scopeSel.setAttribute('aria-label', uiText('执行范围'));
  // 本轮授权：双 checkbox 默认不勾（缺省双 false 语义由默认不勾承载；提交恒显式传两键）
  const cbStyle = 'width:15px;height:15px;margin:0;vertical-align:middle;accent-color:var(--cyan)';
  const writeCb = h('input', { type: 'checkbox', style: cbStyle });
  const deployCb = h('input', { type: 'checkbox', style: cbStyle });

  const recheckHint = h('div', { class: 'dim', style: 'font-size:12.5px;margin-top:8px;display:none' });
  let busy = false; // 防重复点击守卫（旧 doContinue 范式）：提交即 disabled + spinner + busy 标志
  const submitBtn = h('button', { class: 'btn primary', onclick: onSubmit }, icon('hd-dispatch', 16), uiText('发起继续修改'));
  function resetSubmit(disabled) {
    submitBtn.disabled = disabled;
    submitBtn.innerHTML = '';
    submitBtn.append(icon('hd-dispatch', 16), uiText('发起继续修改'));
  }
  async function onSubmit() {
    if (busy) return;
    const opinionText = opinionIn.value.trim();
    const acceptText = acceptIn.value.trim();
    if (!opinionText) { toast(uiText('修改意见不能为空'), 'red'); return; } // 意见必填拦截不提交（AC3）
    const supplement = acceptText ? uiText("{0}\n\n补充验收条件：\n{1}", opinionText, acceptText) : opinionText;
    // 上限口径镜像 zod .trim().max(2000)：先 trim 后计量；服务端仍是权威
    if (supplement.length > 2000) { toast(uiText('内容过长（修改意见与补充验收条件合计最多 2000 字），请精简后重试'), 'red'); return; }
    busy = true;
    submitBtn.disabled = true; submitBtn.innerHTML = ''; submitBtn.append(spinner(), uiText(' 提交中…'));
    try {
      // authorization 恒显式传两键（zod 显式对象须两键齐全）；不传 teamId（后端继承链权威解析）
      const r = await API.continueRequirementRound(req.localId, {
        supplement, scope: scopeSel.value,
        authorization: { write: writeCb.checked, deploy: deployCb.checked },
      });
      m.close();
      const no = (r.round && r.round.roundNo) || '?';
      // 权威分流以响应 mode 为准（202 三形态，镜像 dispatch/continue 先例）
      if (r.mode === 'team') {
        const e = r.entry || {};
        // 位次子句仅 pending 且 pendingRank 有效时渲染，缺失省略（1589 口径）
        const rankClause = (e.status === 'pending' && e.pendingRank) ? uiText("（第 {0} 位）", e.pendingRank) : '';
        if (e.status === 'sent' || r.forwarded) {
          // 派发窗口（sent 但任务号未回写）省略任务号子句
          toast(r.taskId ? uiText("已发起第 {0} 轮：团队任务已创建（taskId={1}）", no, r.taskId)
            : uiText("已发起第 {0} 轮：已发送至团队 TL", no), 'green');
        } else if (e.status === 'failed') {
          // 成功响应内的入队失败：轮次已创建、队列行 failed 承载原因，非「状态不明」，不适用回查
          toast(uiText("第 {0} 轮已入队，但创建团队任务失败：{1}", no, (e.error || uiText('未知错误'))), 'red');
          render();
          queueErrorDialog(projectId, e.error || uiText('未知错误'));
          return;
        } else {
          toast(uiText("已发起第 {0} 轮：已加入需求队列{1}，依赖满足后自动发送给团队", no, rankClause), 'green');
        }
      } else {
        toast(uiText("已发起第 {0} 轮：任务 #{1}（后台执行中）", no, r.taskId), 'cyan');
      }
      render();
    } catch (e) {
      busy = false;
      // 弹窗不关闭、意见/补充验收/范围/授权全部保留；失败路径不得直接 render()
      toast(uiText("继续修改失败：{0}", e.message), 'red');
      // 未导入团队：追加堆叠导入引导（1603 同款处理范式，弹窗保留）
      if (/请先配置 Agent 团队/.test(e.message)) noAgentTeamDialog(projectId);
      // 422/网络类（无 status 的传输错误）：状态不明先回查（AC5）
      if (e.status === 422 || e.status == null) { legacyAwaitingRecheck(req, m, submitBtn, resetSubmit, recheckHint); return; }
      // 400/403（参数/权限类，与状态无关）及其余状态码：恢复按钮可点，toast 透传，不回查
      resetSubmit(false);
    }
  }
  const m = modal({
    title: uiText("继续修改 · {0}", req.id), width: 560,
    body: [
      field({ label: uiText('修改意见'), required: true, control: opinionIn }),
      field({ label: uiText('补充验收条件（可选）'), control: acceptIn, hint: uiText('仅对本轮生效，不改写需求原验收标准') }),
      // 继承信息（只读 dim 行）：所属项目 / 执行通道 / 执行团队或执行人；不提供更改执行目标控件
      h('div', { class: 'f' },
        h('span', { class: 'fl' }, uiText('继承信息（自动带入，无需重复填写）')),
        h('div', { class: 'dim', style: 'font-size:12.5px;line-height:1.8' },
          h('div', null, uiText('所属项目：'), req.project || '—'),
          h('div', null, uiText('执行通道：'), channel === 'team' ? uiText('团队') : uiText('单兵')),
          h('div', null, (channel === 'team' ? uiText('执行团队：') : uiText('执行人：'))
            + (inheritName || uiText('名称未知（按服务端继承解析）'))))),
      field({ label: uiText('执行范围'), required: true, control: scopeSel }),
      h('div', { class: 'f', role: 'group', 'aria-label': uiText('本轮授权') },
        h('span', { class: 'fl' }, uiText('本轮授权')),
        h('label', { style: 'display:flex;align-items:center;gap:6px;font-size:13px' }, writeCb, uiText('写入授权')),
        h('label', { style: 'display:flex;align-items:center;gap:6px;font-size:13px;margin-top:6px' }, deployCb, uiText('部署授权')),
        h('span', { class: 'hint' }, uiText('授权仅对本轮生效，不延续上一轮'))),
      recheckHint,
    ],
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      submitBtn,
    ],
  });
}

