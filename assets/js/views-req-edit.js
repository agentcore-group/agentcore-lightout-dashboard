/* ============================================================
   视图：需求管理 · 编辑需求（自 views-requirements.js 物理拆分，2026-12-24）
   包含：弹窗
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   全局函数名不变，供其余 views-req-*.js 及各功能视图运行时消费。
   ============================================================ */

/* ==================== 编辑需求（REQ-2026-1500） ==================== */

/** 编辑需求弹窗：复用创建弹窗五字段控件形态（标题/描述/验收标准/优先级/负责人），
    预填充详情 DTO 原值，提交 PATCH /api/requirements/:id（api.js 既有 updateRequirement 首次接线，零改动）。
    不复用创建专属能力（AI 帮写 / 转发 picker / 开发环境描述自动生成），编辑只改五字段。
    在队门禁：详情页入口禁用为第一道提示；保存时后端实时查库裁决（在队 422 中文 detail 原样透传 toast）。
    REQ-2026-1501：列表操作列「修改」入口复用本弹窗（openEditReqModal(r, null) 走映射值回落分支）；
    可编辑性收紧为共享口径 reqEditLock（本地 + 仅 review + 不在队），状态锁/本地性锁由后端 PATCH 422 兜底。
    REQ-2026-1721：A 编辑回填守卫（瘦身行先取详情全文再预填，防截断回写覆盖全文，设计 §2.A.5）
    + B 粘贴图走正文图片上传通道（uploadImage opt-in，保存 rtValForSave 还原逻辑路径，设计 §2.B.5）。
    契约：docs/design/2026-12-13-req-2026-1500-queue-active-view-exit-edit-gate.md §1.6/§2.2
    + docs/design/2026-12-13-req-2026-1501-req-edit-status-lock.md §1.4
    + docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.A.5/§2.B.5。 */
function openEditReqModal(req, local) {
  // 预填充优先取详情 DTO 原值；local 缺失（详情接口失败回落 DB 快照）时用映射值回落，
  // 其中 desc==='（暂无描述）' 为 mapLocalReq 兜底文案，还原为空串防污染编辑框。
  // REQ-2026-1721（A 守卫，设计 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.A.5）：
  // 列表/看板 DTO 投影瘦身后，「修改」入口回落值可能是占位/截断值——瘦身行（descriptionSlimmed/
  // acceptanceSlimmed=true，含详情降级回落的瘦身快照）必须先取详情全文 DTO 再预填正文，杜绝瘦身正文
  // 随 PATCH 回写覆盖 DB 全文；正常行（未瘦身）保持现状零额外请求。
  const src = (local && local.requirement) || {};
  const hasFullSrc = !!(local && local.requirement);
  // 守卫判定（设计 §2.A.5 规则 1/2/3）：详情 DTO 恒全文直接用；列表回落仅瘦身行需拉详情——
  // 未瘦身行 desc/accept 即全文，零额外请求（规则 2）；详情降级回落（reqById 快照）的瘦身行
  // 同样经标记识别（快照与列表同口径投影），故标记判定已覆盖该场景
  const needsFullFetch = !hasFullSrc && (req.descriptionSlimmed === true || req.acceptanceSlimmed === true);
  let bodyFullLoaded = !needsFullFetch; // 正文全文就绪旗标（保存提交守卫；正常路径恒 true）
  const rawTitle = src.title ?? req.title ?? '';
  const rawDesc = needsFullFetch ? '' : (src.description ?? (req.desc === uiText('（暂无描述）') ? '' : (req.desc || '')));
  const rawAccept = needsFullFetch ? '' : (src.acceptance ?? (req.accept || ''));
  const rawOwner = src.owner || (req.owner === '—' ? '' : (req.owner || ''));
  const titleIn = input({ placeholder: uiText('例如：客服 Agent 支持语音质检'), value: rawTitle });
  // REQ-2026-1721（B，设计 §2.B.5）：desc/accept 两域粘贴图走正文图片上传通道（与创建弹窗同口径）
  const descIn = richText({ placeholder: uiText('补充需求背景与目标…（可直接粘贴图片）'), uploadImage: reqBodyImageUploader(req.projectId) });
  const acceptIn = richText({ placeholder: '', uploadImage: reqBodyImageUploader(req.projectId) });
  // 富文本预填充与详情页 html 渲染同源同口径（外部纯文本换行显示与详情页一致，不做额外转换）
  descIn.innerHTML = rawDesc || '';
  acceptIn.innerHTML = rawAccept || '';
  // 正文参考图水合（Bearer blob；历史内联 data: 图原样）；needsFullFetch 时预填为空，全文到达后再水合
  hydrateBodyImages(descIn);
  hydrateBodyImages(acceptIn);
  const ownerIn = input({ placeholder: uiText('负责人'), value: rawOwner });
  const priSel = select({ options: [
    { value: 'P0', label: uiText('P0 · 紧急') }, { value: 'P1', label: uiText('P1 · 高') }, { value: 'P2', label: uiText('P2 · 中') }],
    value: src.priority || req.priority || 'P2' });

  /* REQ-2026-1721（A 守卫）：正文加载/失败提示宿主——置于 field(label) 之外（label 隐式控件会关联
     首个可标记后代，重试按钮若入 label 会被空白点击误触发，创建弹窗 AI 帮写同款先例）；
     仅 needsFullFetch 时显示，正常行零额外 DOM 展示 */
  const descField = field({ label: uiText('需求描述'), control: descIn });
  const acceptField = field({ label: uiText('开发环境描述与验收标准'), control: acceptIn });
  const descBodyHint = h('div', { class: 'hint', role: 'status', 'aria-live': 'polite', style: 'display:none;margin:-10px 0 15px' });
  const acceptBodyHint = h('div', { class: 'hint', role: 'status', 'aria-live': 'polite', style: 'display:none;margin:-10px 0 15px' });
  const descWrap = h('div', null, descField, descBodyHint);
  const acceptWrap = h('div', null, acceptField, acceptBodyHint);

  /* ---------- 设计资料（REQ-2026-1512，设计 §6.2）：复用创建弹窗组件，预填 assets.current ----------
     新增/替换/删除/改用途均为 staged（服务端版本已落，保存时固定清单）；
     requirementEditLock 锁定 → 整区随五字段禁用并展示锁定原因（入口禁用为第一道提示，后端 422 兜底）；
     列表「修改」入口 local=null 未携带详情 DTO → 组件自行拉取预填（失败仅提示，不阻塞五字段编辑） */
  const editLock = reqEditLock(req);
  const assetZone = designAssetsZone({
    mode: 'edit',
    projectId: req.projectId,
    requirementId: req.localId,
    assets: local ? (local.assets || null) : undefined,
    disabled: editLock.editable ? null : { reason: editLock.reason },
  });

  /* ---------- 使用设计规范（REQ-2026-1513，设计 §8.4）：复用创建弹窗组件（mode:'edit'） ----------
     预填 DTO designSystem（锁定版本 → 开关开 + 选中该版本，即使非当前默认/规范已停用）；
     editLock 锁定 → 整区随五字段禁用并展示锁定原因；保存三态：保持原锁定也显式传原 ID /
     显式不使用传 null / 加载失败或锁定态缺省 = 保持（不误解锁）；默认漂移守卫与创建共用（§8.3） */
  const dsZone = designSystemZone({
    mode: 'edit',
    projectId: req.projectId,
    requirementId: req.localId,
    designSystem: local ? (local.designSystem || null) : undefined,
    disabled: editLock.editable ? null : { reason: editLock.reason },
  });

  /* ---------- 验收场景（REQ-2026-1515，设计 §8.2/§9.4）：复用创建弹窗组件（mode:'edit'） ----------
     预填 DTO visualAcceptance.plan.items；editLock 锁定 → 整区禁用并展示锁定原因；
     保存三态：未动过缺省保持 / 全量替换冻结新 plan 版本 / 清空提交 []（墓碑版本，面板消失历史保留）；
     列表「修改」入口 local=null 未携带 DTO → 组件自行拉取预填（失败仅提示，不阻塞五字段编辑） */
  const visualZone = visualScenesZone({
    mode: 'edit',
    projectId: req.projectId,
    requirementId: req.localId,
    visualAcceptance: local ? (local.visualAcceptance || null) : undefined,
    assets: local ? (local.assets || null) : undefined,
    disabled: editLock.editable ? null : { reason: editLock.reason },
  });

  /* REQ-2026-1721（A 守卫）：保存按钮提取为实例引用——正文全文加载中/失败时禁用，
     就绪后启用；正常行（needsFullFetch=false）初始即可用，行为与现状逐字一致 */
  const saveBtn = h('button', { class: 'btn primary', disabled: needsFullFetch ? true : null, onclick: async ev => {
    const title = titleIn.value.trim();
    if (!title) { toast(uiText('请填写需求标题'), 'red'); return; }
    // REQ-2026-1721（A 守卫）：正文全文未就绪（加载中/失败）→ 拦截提交，杜绝瘦身/空正文覆盖全文
    if (!bodyFullLoaded) { toast(uiText('需求正文尚未加载完成，请稍候再试'), 'red'); return; }
    // REQ-2026-1512 保存守卫：与创建守卫同口径（设计 §6.1.5 复用于编辑弹窗）
    if (assetZone.hasPending()) { toast(uiText('设计资料仍有未完成或失败的上传，请重试或删除后再保存'), 'red'); return; }
    // REQ-2026-1513 保存守卫（设计 §8.2.4）：规范版本加载中 → 拦截提交
    if (dsZone.isLoading()) { toast(uiText('设计规范加载中，请稍候再试'), 'red'); return; }
    // REQ-2026-1515 场景预检（设计 §8.2 镜像后端 zod 口径）：违反 → 中文 toast 拦截，不发保存请求
    const visualErr = visualZone.validate();
    if (visualErr) { toast(visualErr, 'red'); return; }
    const btn = ev.currentTarget;
    btn.disabled = true;
    btn.textContent = uiText('保存中…');
    // REQ-2026-1513 默认漂移守卫（设计 §8.3，创建/编辑共用）：漂移 → 确认框（保留/切换/取消）
    const dsDrift = await dsZone.guardDrift();
    if (dsDrift.cancel) {
      btn.disabled = false;
      btn.textContent = uiText('保存');
      return;
    }
    try {
      // 五字段全量提交（与创建弹窗提交体同构）；owner 空回落原值而非当前用户名，避免误改负责人
      // REQ-2026-1512：清单固定由服务端保存时自动执行（设计 §5.4）
      // REQ-2026-1513：designSystemVersionId 三态（§5.4）——数值=（重）锁定（保持原锁定也显式传原 ID）；
      // null=显式不使用；undefined=缺省保持（加载失败/editLock 锁定态，不误解锁）
      // REQ-2026-1721（B，设计 §2.B.5）：正文取值用 rtValForSave 还原逻辑路径（绝不回写 blob:）；
      // 正文新引用的未绑定 imageId 由后端 PATCH 自动绑定（幂等，§3.4），提交体五字段不变
      await API.updateRequirement(req.localId, {
        title, description: rtValForSave(descIn), acceptance: rtValForSave(acceptIn),
        priority: priSel.value, owner: ownerIn.value.trim() || rawOwner,
        ...(dsDrift.versionId !== undefined ? { designSystemVersionId: dsDrift.versionId } : {}),
        // REQ-2026-1515 三态（设计 §8.2）：undefined=缺省保持当前 plan；数组=全量替换冻结新版本；
        // []=清除视觉验收（墓碑版本，详情 DTO 回 null 面板消失，历史批次/判定保留）
        ...(visualZone.patchValue() !== undefined ? { visualScenes: visualZone.patchValue() } : {}),
      });
      // REQ-2026-1512（设计 §6.2）：资料曾有 staged 变更 → 拉新 DTO 确认固定版本并追加提示
      let assetNote = null;
      if (assetZone.stagedChanged()) {
        try {
          const d = await API.getRequirement(req.id);
          const assets = d && d.assets;
          if (assets && assets.manifest) {
            assetNote = { text: uiText("设计资料清单已固定为 v{0}", assets.manifest.version), tone: 'cyan' };
          }
        } catch (e) { /* DTO 拉取失败不阻塞保存成功提示，整页重绘会再拉新数据 */ }
      }
      m.close();
      toast(uiText('需求已更新'), 'green');
      if (assetNote) toast(assetNote.text, assetNote.tone);
      // REQ-2026-1513（设计 §8.4）：锁定较打开时变化 → 追加提示（锁定为 vN / 停止使用）
      if (dsDrift.versionId !== undefined && dsDrift.versionId !== dsZone.initialLockId()) {
        toast(dsDrift.versionId == null ? uiText('已停止使用设计规范') : uiText("设计规范已锁定为 {0}", dsZone.versionLabelOf(dsDrift.versionId)), 'cyan');
      }
      render(); // 整页重绘重新拉列表/详情 → queueStatus/字段/时间线编辑事件同步（REQ-2026-1501）
    } catch (e) {
      // 在队 422 时后端中文 detail 原样透传（「需求在队列中，退出队列后才能修改」）
      toast(uiText("保存失败：{0}", e.message), 'red');
      // REQ-2026-1721（B）：rtValForSave 已撤销预览 objectURL——保存失败重新水合恢复参考图显示
      hydrateBodyImages(descIn);
      hydrateBodyImages(acceptIn);
      btn.disabled = false;
      btn.textContent = uiText('保存');
    }
  } }, uiText('保存'));

  const m = modal({
    title: uiText('编辑需求'), width: 560,
    body: [
      field({ label: uiText('需求标题'), required: true, control: titleIn }),
      descWrap,
      acceptWrap,
      h('div', { class: 'f-row' },
        field({ label: uiText('负责人'), control: ownerIn }),
        field({ label: uiText('优先级'), control: priSel })),
      assetZone.el,
      // REQ-2026-1513：「使用设计规范」区位于 DTC-01 资料区之后（设计 §8.4 复用 §8.2 组件）
      dsZone.el,
      // REQ-2026-1515：「验收场景」可折叠区位于资料/规范区之后（设计 §9.4 编辑弹窗同款）
      visualZone.el,
    ],
    // REQ-2026-1512：关闭不保存 → staged 版本保留在 bound 集（下次保存再固定），已固定清单与在途任务不受影响；
    // 仅释放本地 File 引用（destroy 幂等，视图切换 closeAllModals 路径由下方观察器兜底）
    // REQ-2026-1721（B）：关闭同时撤销正文参考图 objectURL（防内存泄漏）
    onClose: () => { assetZone.destroy(); dsZone.destroy(); visualZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); },
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      saveBtn,
    ],
  });

  /* REQ-2026-1721（A 守卫，设计 §2.A.5）：瘦身行/详情降级回落 → 先取详情全文 DTO 再预填正文。
     加载期间正文两域只读 + 保存禁用（标题/负责人/优先级等轻字段可先编辑）；
     成功 → 详情全文预填并水合参考图；失败 → 保持只读、禁用保存、中文提示 + 重试，
     绝不用瘦身值预填或允许保存正文。弹窗已关闭 → 过期响应静默丢弃。 */
  function setBodyReady(ready) {
    [descIn, acceptIn].forEach(el => {
      el.contentEditable = ready ? 'true' : 'false';
      if (ready) { el.removeAttribute('aria-disabled'); el.style.opacity = ''; el.style.cursor = ''; }
      else { el.setAttribute('aria-disabled', 'true'); el.style.opacity = '.6'; el.style.cursor = 'not-allowed'; }
    });
    saveBtn.disabled = !ready;
  }
  const bodyRetryBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => { void loadFullBody(); } }, uiText('重试'));
  async function loadFullBody() {
    setBodyReady(false);
    descBodyHint.replaceChildren(spinner(), uiText(' 正文加载中…'));
    acceptBodyHint.replaceChildren(spinner(), uiText(' 正文加载中…'));
    descBodyHint.style.display = '';
    acceptBodyHint.style.display = '';
    try {
      const d = await API.getRequirement(req.id);
      if (!m.overlay.isConnected) return; // 弹窗已关闭：丢弃过期响应
      const full = (d && d.requirement) || {};
      descIn.innerHTML = full.description || '';
      acceptIn.innerHTML = full.acceptance || '';
      hydrateBodyImages(descIn);
      hydrateBodyImages(acceptIn);
      bodyFullLoaded = true;
      setBodyReady(true);
      descBodyHint.style.display = 'none';
      acceptBodyHint.style.display = 'none';
    } catch (e) {
      if (!m.overlay.isConnected) return;
      bodyFullLoaded = false;
      setBodyReady(false);
      descBodyHint.replaceChildren(h('span', { style: 'color:var(--red)' }, uiText('正文加载失败，请重试后再编辑，以免覆盖完整内容。')), bodyRetryBtn);
      acceptBodyHint.replaceChildren(h('span', { style: 'color:var(--red)' }, uiText('正文加载失败，请重试后再编辑，以免覆盖完整内容')));
      toast(uiText('需求正文加载失败，请重试后再编辑，以免覆盖完整内容'), 'red');
    }
  }
  if (needsFullFetch) void loadFullBody();

  // 视图切换走 closeAllModals 不触发 onClose：观察弹窗移除兜底释放 File 引用（同创建弹窗范式）
  const editAssetCleanup = new MutationObserver(() => {
    if (!m.overlay.isConnected) { assetZone.destroy(); dsZone.destroy(); visualZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); editAssetCleanup.disconnect(); }
  });
  editAssetCleanup.observe(document.getElementById('modal-root'), { childList: true });
  setTimeout(() => titleIn.focus(), 50);
}

