/* ============================================================
   视图：需求管理 · 新建需求（自 views-requirements.js 物理拆分，2026-12-24）
   包含：弹窗
   拆分设计：docs/design/2026-12-24-req-2026-1716-split-views-requirements.md
   REQ-2026-1724：编辑器内核（正文图助手 / AI 帮写 / 代码图谱定位 / 环境基线）抽取至
   views-req-editor.js 共享工厂；本弹窗消费 reqDraftAssistant(mode:'create') + reqFootprintLocator，
   行为零变化（DOM/文案/API/时序逐字一致）。契约 docs/design/2026-12-25-req-2026-1724-continue-editor-reuse.md §2 D1。
   ============================================================ */

/** 创建需求：真实 POST 落库（编号服务端生成），创建后跳转详情页可下发执行 */
async function openCreateReq() {
  const cur = currentProject();
  const titleIn = input({ placeholder: uiText('例如：客服 Agent 支持语音质检'), id: 'nreq-title' });
  // REQ-2026-1721（B，设计 §2.B.5）：desc/accept 两域粘贴图走正文图片上传通道（opt-in uploadImage），
  // 上传后正文存逻辑路径引用不内联 base64；超限/失败中文 toast 不插入；纯文本粘贴行为不变
  const descIn = richText({ placeholder: uiText('补充需求背景与目标…（可直接粘贴图片）'), uploadImage: reqBodyImageUploader(cur && cur.id) });
  const acceptIn = richText({ placeholder: '', uploadImage: reqBodyImageUploader(cur && cur.id) });
  const defOwner = ((Auth.currentUser() || {}).username) || 'admin';
  const ownerIn = input({ placeholder: uiText('负责人'), value: defOwner });
  const priSel = select({ options: [
    { value: 'P0', label: uiText('P0 · 紧急') }, { value: 'P1', label: uiText('P1 · 高') }, { value: 'P2', label: uiText('P2 · 中') }], value: 'P2' });

  // 系统生成「开发环境描述」基线（共享助手 reqEnvBaseline：代码库/流水线绑定状态 + REQ-2026-1715 平台访问地址句）
  const env = await reqEnvBaseline();
  acceptIn.textContent = env.envDesc + env.pipeDesc;
  // 环境描述基线文本（弹窗打开时生成）：「AI 帮写」每次回填都基于它重建验收标准域，
  // 保证重复起草幂等——【验收标准】块不累积（TL 评审补充要求①）
  // 按代码图谱定位后基线会更新（locator.onEnvBaseline），故为 let
  let acceptEnvBaseline = env.envDesc + env.pipeDesc;

  /* ---------- 代码图谱定位（共享工厂 reqFootprintLocator，设计 docs/design/2026-12-23-create-req-repo-footprint.md §8）：
     标题 / 描述变化后按代码图谱分析本需求涉及的代码库，环境描述只列涉及的仓库，其余只写数量；
     索引未建立或未覆盖仓库时先触发索引更新并等待完成后自动重新定位；
     无法确定时保留全量清单并写明原因。只替换字段开头仍与系统生成内容一致的环境段，用户改过则只提示不覆盖 ---------- */
  const locator = reqFootprintLocator({
    projectId: cur && cur.id,
    footprintInput: () => ({ title: titleIn.value.trim(), description: descIn.textContent }),
    repos: () => env.envRepoList,
    hasBoundRepos: () => env.hasBoundRepos,
    acceptEl: acceptIn,
    envDesc: env.envDesc,
    pipeDesc: env.pipeDesc,
    alive: () => m.overlay.isConnected,
    onEnvBaseline: t => { acceptEnvBaseline = t; },
  });

  /* ---------- AI 帮写（共享工厂 reqDraftAssistant，mode:'create'）：一句话想法 → 起草 Agent 结构化草稿 → 回填四字段 ----------
     契约：docs/design/2026-12-09-hd-draft-009-requirement-draft.md §4 及 1605/1030/1441/1440/1717/1016 全部机制
     （202+轮询/退避/单飞对齐/取消/重试/图片降尺寸/仅图发起/重合提示/一键创建）封装于工厂；
     onSuccess 回填创建四字段（全部可编辑、不自动提交/下发），onFootprintRefill 回填后重定位。 */
  const assistant = reqDraftAssistant({
    projectId: cur && cur.id,
    mode: 'create',
    alive: () => m.overlay.isConnected,
    onSuccess: d => {
      // REQ-2026-1721（B）：回填整体重建两域（textContent 覆盖）——先撤销既有正文参考图 objectURL 防泄漏
      revokeBodyImages(descIn);
      revokeBodyImages(acceptIn);
      titleIn.value = d.title;
      descIn.textContent = d.description;
      priSel.value = d.priority;
      // 幂等回填：基于弹窗打开时的环境描述基线重建，再追加【验收标准】块（逐条「1. 2. …」编号），重复起草不累积
      // 编号仅施加于本次起草返回的 d.acceptance（REQ-2026-1035 契约③）：按换行拆分、trim、丢弃空行后从 1 连续编号
      const items = String(d.acceptance || '').split('\n').map(s => s.trim()).filter(Boolean)
        .map((s, i) => (i + 1) + '. ' + s).join('\n');
      acceptIn.textContent = uiText("{0}\n\n【验收标准】\n{1}", acceptEnvBaseline, items);
    },
    onFootprintRefill: () => locator.run(false),
  });
  titleIn.addEventListener('input', locator.schedule);
  descIn.addEventListener('input', locator.schedule);

  /* ---------- 转发到外部需求平台（可选）：目标平台 + 目标项目，缺省不转发 ----------
     目标项目列表与「配置产线」弹窗的云效项目下拉同一数据源；选择后随创建请求一并提交 */
  const picker = forwardTargetPicker({ project: cur });

  /* ---------- 设计资料（REQ-2026-1512，可选）：独立 group，与想法贴图/AI 帮写零共享 ----------
     契约 docs/design/2026-12-14-req-2026-1512-design-assets.md §6.1：惰性建集 + 逐份串行上传；
     前端预检镜像后端限额/类型口径（服务端仍是权威）；创建守卫拦截未完成/失败行；
     0 份不传 assetSetId（无附件路径与现状逐字节一致，设计 §10.1）；
     取消/关闭弃用 draft set（服务端 TTL 清理，不留有效关联） */
  const assetZone = designAssetsZone({ mode: 'create', projectId: cur && cur.id });

  /* ---------- 使用设计规范（REQ-2026-1513，可选）：独立 group，与 DTC-01 资料区并列 ----------
     契约 docs/design/2026-12-14-req-2026-1513-design-system.md §8.2/§8.3：
     有已上传资料且项目有 active 默认版本 → 开关默认开并预选默认（S1，资料数变化自动联动）；
     无资料默认关，可手动开启单独选规范；提交前默认漂移守卫（保留/切换/取消，绝不静默替换）；
     关闭 → 不传 designSystemVersionId（无规范路径与现状逐字节一致，设计 §10.1） */
  const dsZone = designSystemZone({ mode: 'create', projectId: cur && cur.id, assetZone });

  /* ---------- 验收场景（REQ-2026-1515，可选）：独立可折叠区，位于资料/规范区之后 ----------
     契约 docs/design/2026-12-14-req-2026-1515-visual-acceptance.md §8.2/§9.4：
     基准选择器只列资料区已上传位图（bound 集口径）；配置场景随创建提交 visualScenes（保存即冻结 plan v1）；
     不配置不传（无视觉验收路径与现状逐字节一致）；前端预检镜像后端 zod，服务端仍是权威 */
  const visualZone = visualScenesZone({ mode: 'create', projectId: cur && cur.id, assetZone });

  // REQ-2026-1603（契约①，设计 §2.2.1）：创建向导执行模式（单轮/多轮）预选控件整体移除——
  // 新需求 execution_mode 由后端统一写 'single'（字段保留做历史兼容）；创建弹窗 DOM 恢复 1569 之前形态。
  // 已完成需求的后续修改经详情页「继续修改」入口发起（openContinueModifyReq），不再创建时预选。

  const body = [
    // REQ-2026-1441：AI 帮写为复合块（富文本框+按钮+图片行），不用 label.f 包裹——
    // label 的隐式控件会落到首个可标记后代（draftBtn），点击想法框/空白处将被浏览器合成为
    // 「AI 帮写」点击而误触发起草（冒烟实测缺陷）；改用 div.f[role=group] + aria-label 保持分组语义，
    // 想法框自身已有 aria-label 可访问名（复合块 DOM 由 reqDraftAssistant.el 提供，逐字一致）
    assistant.el,
    field({ label: uiText('需求标题'), required: true, control: titleIn }),
    field({ label: uiText('需求描述'), control: descIn }),
    field({ label: uiText('开发环境描述与验收标准'), control: acceptIn, hint: uiText('环境描述由系统根据项目代码库/流水线状态自动生成；填写标题与描述后，代码库清单会按代码图谱分析收窄为本需求涉及的代码库。「AI 帮写」成功后在其后追加【验收标准】草稿。两部分均可编辑，随需求下发给执行 Agent') }),
    locator.el,
    h('div', { class: 'f-row' },
      field({ label: uiText('负责人'), control: ownerIn }),
      field({ label: uiText('优先级'), control: priSel })),
    picker.el,
    // REQ-2026-1512：设计资料区位于转发 picker 之后、底部 hint 之前（设计 §6.1 位置规格）
    assetZone.el,
    // REQ-2026-1513：「使用设计规范」区位于 DTC-01 资料区之后、底部 hint 之前（设计 §8.2 位置规格）
    dsZone.el,
    // REQ-2026-1515：「验收场景」可折叠区位于资料/规范区之后、底部 hint 之前（设计 §9.4 位置规格）
    visualZone.el,
    h('div', { class: 'hint' },
      uiText('需求将保存到本地需求库（编号由服务端生成），创建后可在详情页选择 AgentCore 智能体下发执行。')),
  ];

  const m = modal({
    title: uiText('创建需求'), width: 560,
    body,
    // 弹窗关闭即停止轮询并作废本轮异步回调；REQ-2026-1605（§6.5）：本轮草稿仍在 running 时
    // fire-and-forget 取消（释放后端单飞占用，重新发起不再撞 422）；一键创建仍在后端跑完（TTL 内无副作用）；
    // 视图切换走 closeAllModals 不触发 onClose，由下方 m.overlay._hdOnRemove 钩子同口径处理；
    // REQ-2026-1512：关闭同时弃用设计资料 draft set（释放 File 引用，不调删除、不创建需求，服务端 TTL 清理）
    onClose: () => { assistant.destroy(); locator.stop(); assetZone.destroy(); dsZone.destroy(); visualZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); },
    footer: [
      h('button', { class: 'btn', onclick: () => m.close() }, uiText('取消')),
      h('button', { class: 'btn primary', onclick: async ev => {
        const title = titleIn.value.trim();
        if (!title) { toast(uiText('请填写需求标题'), 'red'); return; }
        if (!cur) { toast(uiText('请先创建项目'), 'red'); return; }
        if (picker.incomplete()) { toast(uiText('已选择转发，请先选择目标项目（或改为「不转发」）'), 'red'); return; }
        // REQ-2026-1512 创建守卫（设计 §6.1.5）：存在待上传/上传中/失败行 → 拦截，不发创建请求
        if (assetZone.hasPending()) { toast(uiText('设计资料仍有未完成或失败的上传，请重试或删除后再创建'), 'red'); return; }
        // REQ-2026-1513 创建守卫（设计 §8.2.4）：规范版本加载中 → 拦截提交
        if (dsZone.isLoading()) { toast(uiText('设计规范加载中，请稍候再试'), 'red'); return; }
        // REQ-2026-1515 场景预检（设计 §8.2 镜像后端 zod 口径）：违反 → 中文 toast 拦截，不发创建请求
        const visualErr = visualZone.validate();
        if (visualErr) { toast(visualErr, 'red'); return; }
        const target = picker.value();
        const btn = ev.target;
        btn.disabled = true;
        btn.textContent = uiText('创建中…');
        // REQ-2026-1513 默认漂移守卫（设计 §8.3）：提交前重拉默认比对，漂移 → 确认框（保留/切换/取消），绝不静默替换
        const dsDrift = await dsZone.guardDrift();
        if (dsDrift.cancel) {
          btn.disabled = false;
          btn.textContent = uiText('创建需求');
          btn.prepend(icon('check', 14));
          return;
        }
        // 代码图谱定位兜底：当前文本尚无定位结果时先等一次定位（≤4s）；索引仍在建立则不等待，文案写明原因
        if (env.hasBoundRepos && cur) {
          if (locator.state() === 'indexing') locator.apply({ narrowed: false, reason: uiText('代码索引正在建立或更新，尚未完成') }, false);
          else if (locator.state() !== 'done' || locator.currentText() !== locator.lastText()) await locator.flush();
        }
        try {
          // REQ-2026-1721（B，设计 §2.B.5/§3.4）：正文参考图按 DOM 收集去重，随创建提交 bodyImageIds
          // 由服务端事务内绑定（0 张不传，无正文图路径与现状逐字一致）；保存取值用 rtValForSave
          // 还原逻辑路径（绝不回写 blob:/预览 objectURL）
          const bodyImageIds = Array.from(new Set([...bodyImageIdsOf(descIn), ...bodyImageIdsOf(acceptIn)]));
          const r = await API.createRequirement(cur.id, {
            title, description: rtValForSave(descIn), acceptance: rtValForSave(acceptIn),
            priority: priSel.value, owner: ownerIn.value.trim() || defOwner,
            idea: assistant.idea.text().trim(), // REQ-2026-1507：想法原文纯文本（text() 跳过 <img>，图片不落库，REQ-2026-1030 契约维持）
            // REQ-2026-1603（契约①）：executionMode 键退役不再提交（后端 INSERT 恒写 'single'，旧键被 zod 剥离）
            ...(target ? { forward: target } : {}),
            // REQ-2026-1512：有已上传设计资料时随创建绑定资料集（服务端固定清单 v1）；0 份不传，无附件路径零变化
            ...(assetZone.assetSetId() ? { assetSetId: assetZone.assetSetId() } : {}),
            // REQ-2026-1513：开关开 → 锁定显式选择的版本 ID（保存即锁定快照）；关 → 不传（无规范路径零变化）
            ...(dsDrift.versionId != null ? { designSystemVersionId: dsDrift.versionId } : {}),
            // REQ-2026-1515：配置了场景随创建提交 visualScenes（保存即冻结 plan v1）；未配置不传（无视觉验收路径零变化）
            ...(visualZone.value().length ? { visualScenes: visualZone.value() } : {}),
            // REQ-2026-1721（B）：有正文参考图随创建绑定（服务端事务内 bindBodyImages）；0 张不传，路径零变化
            ...(bodyImageIds.length ? { bodyImageIds } : {}),
          });
          m.close();
          const code = r.requirement.code;
          if (target && r.forward && r.forward.status !== 'success') {
            // 需求已创建，转发失败不影响需求本身：详情页「转发记录」可见原因并可重试
            toast(uiText("需求 {0} 已创建，但转发失败：{1}（可在详情页重试）", code, (r.forward.error || uiText('未知错误'))), 'amber');
          } else if (target && r.forward) {
            toast(uiText("需求 {0} 已创建，{1}", code, forwardDoneText(r.forward)), 'green');
          } else {
            toast(uiText("需求 {0} 已创建", code), 'green');
          }
          // REQ-2026-1503：创建成功跳所属项目详情规范深链（cur 即 POST 项目，pid 确定）
          navigate('/projects/' + cur.id + '/requirements/' + code);
        } catch (e) {
          toast(uiText("创建失败：{0}", e.message), 'red');
          btn.disabled = false;
          btn.textContent = uiText('创建需求');
          btn.prepend(icon('check', 14));
        }
      } }, icon('check', 14), uiText('创建需求')),
    ],
  });
  // REQ-2026-1605（§6.5/F14）：视图切换 closeAllModals 不触发 onClose——经弹层 _hdOnRemove 钩子
  //（ui.js closeAllModals 清空前逐个调用，REQ-2026-1530 ④ 先例）同口径处理草稿取消与轮询清理：
  // 本轮草稿仍 running 时 fire-and-forget 取消（释放后端占用），作废本轮异步回调并停轮询/一键创建轮询。
  // m.close 路径走 onClose（上方），两条关闭路径均覆盖；isConnected 守卫仍作异步回调兜底。
  m.overlay._hdOnRemove = () => { assistant.destroy(); locator.stop(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); };
  // REQ-2026-1441：原弹窗级粘贴分流（onDraftPaste）整体移除——图片粘贴入口收敛为想法框控件级 paste
  //（ui.js ideaRichText 内同口径预校验后光标处内联）；需求描述/验收标准两域走 richText paste——
  // REQ-2026-1721（B）起为 opt-in 上传模式（uploadImage 注入，粘贴图走正文图片通道存引用）；纯文本粘贴不变
  // 弹窗移除即释放全部内联图 objectURL（设计 §7 P6）：MutationObserver 同时覆盖 m.close（onClose 路径）
  // 与视图切换 closeAllModals（不触发 onClose，与 draftAlive/provAlive 的 isConnected 守卫同因）；
  // 清理后自断开，观察器不泄漏
  const imageCleanupObserver = new MutationObserver(() => {
    if (!m.overlay.isConnected) { assistant.idea.destroy(); assetZone.destroy(); dsZone.destroy(); visualZone.destroy(); revokeBodyImages(descIn); revokeBodyImages(acceptIn); imageCleanupObserver.disconnect(); }
  });
  imageCleanupObserver.observe(document.getElementById('modal-root'), { childList: true });
  setTimeout(() => titleIn.focus(), 50);
}