/* ============================================================
   视图：需求管理 · 共享编辑器内核（REQ-2026-1724，自 views-req-create.js 纯搬移 + 参数化）
   契约：docs/design/2026-12-25-req-2026-1724-continue-editor-reuse.md §2 D1/D2
   创建（openCreateReq）与续轮（openContinueModifyReq）消费同一套工厂实例化代码：
     · reqDraftAssistant(opts)   —— AI 帮写复合块（想法富文本 + 图片降尺寸 + 四阶段进度/取消/重试 +
                                    重合提示 + 起草 Agent 一键创建），mode='create'|'continue' 仅改
                                    POST 体 additive 键与回填语义，状态机逐字搬移；
     · reqFootprintLocator(opts) —— 代码图谱定位（防抖/索引等待/收窄/回落/应用），逐字搬移；
     · replaceEnvSegment         —— 环境段前缀替换 + 正文参考图 objectURL 卫生（通用 DOM 助手）；
     · reqEnvBaseline            —— 开发环境描述基线生成（代码库/流水线/平台访问地址句），创建/续轮共用；
     · 正文图片助手 rtVal/rtValForSave/readBodyImageBase64/reqBodyImageUploader/bodyImageIdsOf 纯搬移。
   无第二份编辑器/上传/AI 起草实现（AC1）；create 路径 DOM/文案/API/时序逐字不变。
   装载序：views-requirements.js 之后、views-req-create.js 之前（index.html 登记）。
   ============================================================ */

/* ==================== 需求详情 ==================== */

/** richText 富文本取值：去掉纯空残留，返回 HTML（含图片则为内联 base64 img） */
function rtVal(el) {
  const html = el.innerHTML || '';
  if (!/<img\b/i.test(html) && !el.textContent.trim()) return '';
  return html;
}

/* ==================== REQ-2026-1721（B）：需求正文粘贴图上传通道 ====================
   契约：docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B/§3.4
   粘贴图走项目维度正文图片通道（独立于 1512 设计资料）：上传返回逻辑路径，正文存
   <img data-body-img data-body-src> 引用不内联 base64；显示经 Bearer blob 水合（ui.js hydrateBodyImages），
   保存经 rtValForSave 还原逻辑路径（绝不回写 blob:/objectURL）。创建/编辑弹窗共用。 */

/** rtVal 的保存变体（设计 §2.B.5）：克隆 el，对每个 img[data-body-src] 把 src 还原为逻辑路径，
    撤销水合/预览 objectURL 后返回 innerHTML——落库正文恒逻辑路径，绝不回写 blob:；
    历史内联 base64 img（无 data-body-src）原样保留（交后端内联上限 grandfather 判定，§2.B.6） */
function rtValForSave(el) {
  const clone = el.cloneNode(true);
  const liveImgs = el.querySelectorAll('img[data-body-src]');
  clone.querySelectorAll('img[data-body-src]').forEach((img, i) => {
    const logical = img.getAttribute('data-body-src');
    if (logical) img.setAttribute('src', logical);
    // 水合/预览登记（data-object-url）是内存态属性，绝不随正文落库——
    // 残留会致后续水合误判「已水合」跳过加载（blob 已失效 → 图 broken）
    img.removeAttribute('data-object-url');
    // 撤销活体 img 的水合/预览 objectURL 并清除登记（保存失败时调用方重新水合恢复预览）
    const live = liveImgs[i];
    if (live && live.dataset.objectUrl) {
      try { URL.revokeObjectURL(live.dataset.objectUrl); } catch (e) { /* 撤销失败忽略 */ }
      delete live.dataset.objectUrl;
    }
  });
  const html = clone.innerHTML || '';
  if (!/<img\b/i.test(html) && !clone.textContent.trim()) return '';
  return html;
}

/** File → 裸 base64（FileReader dataURL 剥离前缀；与 1512 uploadDesignAsset payload 同范式） */
function readBodyImageBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const i = s.indexOf(',');
      resolve(i >= 0 ? s.slice(i + 1) : '');
    };
    reader.onerror = () => reject(new Error(uiText('图片读取失败，请重试')));
    reader.readAsDataURL(file);
  });
}

/** richText opts.uploadImage 实现（设计 §2.B.5）：绑定当前项目调 API.uploadBodyImage，
    成功返回 { url: 逻辑路径, imageId }（richText 据 url 插入引用 img）；
    失败抛带中文 detail 的 Error（richText toast 且不插入，绝不静默内联兜底） */
function reqBodyImageUploader(projectId) {
  return async file => {
    if (!projectId) throw new Error(uiText('请先创建项目'));
    const contentBase64 = await readBodyImageBase64(file);
    if (!contentBase64) throw new Error(uiText('图片数据无效，请重试'));
    const r = await API.uploadBodyImage(projectId, { contentBase64 });
    const image = r && r.image;
    if (!image || !image.url) throw new Error(uiText('上传响应异常，请重试'));
    return { url: image.url, imageId: image.imageId };
  };
}

/** 按 DOM 遍历收集正文参考图 imageId（解析逻辑路径尾段；调用方去重）——
    创建随 bodyImageIds 提交由服务端绑定；编辑保存由后端对正文新引用自动绑定（幂等）；
    框内已删除的图自然不在 DOM，不被收集 */
function bodyImageIdsOf(el) {
  const ids = [];
  el.querySelectorAll('img[data-body-img][data-body-src]').forEach(img => {
    const m = /\/requirement-body-images\/(\d+)\/content$/.exec(img.getAttribute('data-body-src') || '');
    if (m) ids.push(Number(m[1]));
  });
  return ids;
}

/* ==================== 通用 DOM 助手 ==================== */

/** HTML 转义（离屏 div textContent→innerHTML，与创建弹窗 escapeHtml 同口径） */
function escapeHtmlText(s) {
  const t = document.createElement('div');
  t.textContent = s == null ? '' : String(s);
  return t.innerHTML;
}

/** 环境段前缀替换（自 applyFootprint 抽取，REQ-2026-1721 B objectURL 卫生逐字保留）：
    force=false 仅当环境段未被手动修改（当前 innerHTML 仍以 envHtml 为前缀）时原位替换，返回 false 表示用户改过不覆盖；
    force=true 主动应用：替换到【验收标准】标记为止（无标记则整段），替换前撤销旧 objectURL、替换后清除失效登记再水合幸存图。
    返回是否发生替换。baselineHtml 为已转义的环境段序列化 HTML。 */
function replaceEnvSegment(acceptEl, envHtml, baselineHtml, force) {
  const cur = acceptEl.innerHTML;
  if (!force && !cur.startsWith(envHtml)) return false;
  if (force) {
    revokeBodyImages(acceptEl);
    const idx = HDLocale.criteriaIndex(cur);
    acceptEl.innerHTML = idx >= 0 ? baselineHtml + '\n\n' + cur.slice(idx) : baselineHtml;
    acceptEl.querySelectorAll('img[data-body-img]').forEach(img => { delete img.dataset.objectUrl; });
  } else {
    acceptEl.innerHTML = baselineHtml + cur.slice(envHtml.length);
  }
  hydrateBodyImages(acceptEl);
  return true;
}

/* ==================== REQ-2026-1715：流水线平台访问地址（仅非密） ====================
   契约：docs/design/2026-12-24-req-2026-1715-pipeline-console-url.md
   创建弹窗打开时读取一次实例配置，在流水线段条目文案之后追加聚合访问地址句；
   URL 句是 pipeDesc 的组成部分，随基线被 AI 帮写回填 / 代码图谱收窄原样复用，绝不二次富化。 */

/** 去尾斜杠归一（防存量脏数据；不剥离路径段——Jenkins 可能部署在上下文路径下） */
function pipeUrlTrimBase(u) {
  return String(u == null ? '' : u).trim().replace(/\/+$/, '');
}

/** 非密地址校验：仅放行 http(s):// 绝对地址，防输出半截/相对地址 */
function pipeUrlIsHttp(u) {
  return typeof u === 'string' && /^https?:\/\//.test(u);
}

/** 云效 provider 实例名 → 云效实例名（flow→default、flow-<org>→<org>；views-settings yunxiaoProviderOf 的逆映射） */
function pipeFlowInstName(inst) {
  if (inst === 'flow') return 'default';
  return String(inst || '').replace(/^flow-/, '');
}

/** 流水线条目 → Flow id（与条目文案同款口径：realPipeline.pipelineId 优先，缺失回落去 'flow-' 前缀） */
function pipeFlowIdOf(p) {
  return String((p.realPipeline && p.realPipeline.pipelineId) || String(p.id || '').replace(/^flow-/, ''));
}

/** 生成流水线段聚合访问地址句（无可输出分组时返回 ''，pipeDesc 与现文案逐字一致）。
 *  分组键 = source + 实例名（保持首次出现顺序）；组内仅 1 条且深链可确认 → 深链，
 *  多条或深链不可确认 → 实例级聚合入口（一次，不逐条重复）。
 *  只读非密白名单字段：云效展示位 apiBaseUrl/mode/orgId/configured、集成 config.baseUrl/config.region、
 *  快照 realJob.url / realCodeArts.webUrl；不读取、不拼接任何凭证/密文字段。 */
async function pipelineAccessUrlSentence(pipes) {
  // 两个现成非密端点并行拉取、各自独立回落：单端点失败只影响对应平台分组，另一端点正常分组照常输出
  const [integRes, yxRes] = await Promise.all([
    API.listIntegrations().catch(() => null),
    API.getYunxiaoCredential().catch(() => null),
  ]);
  const integByName = new Map();
  (((integRes || {}).integrations) || []).forEach(d => { if (d && d.name) integByName.set(d.name, d); });
  const yxByName = new Map();
  const yxInsts = (yxRes && Array.isArray(yxRes.instances)) ? yxRes.instances : [];
  yxInsts.forEach(i => { if (i && i.name) yxByName.set(i.name, i); });

  // 按实例分组（跨平台天然隔离；条目文案与顺序不受影响）
  const groups = [];
  const byKey = new Map();
  (pipes || []).forEach(p => {
    if (!p || !p.source) return;
    const key = p.source + '|' + (p.inst || '');
    let g = byKey.get(key);
    if (!g) { g = { source: p.source, inst: p.inst || '', items: [] }; byKey.set(key, g); groups.push(g); }
    g.items.push(p);
  });

  const parts = [];
  groups.forEach(g => {
    const one = g.items.length === 1 ? g.items[0] : null;
    let label = '';
    let url = '';
    if (g.source === 'flow') {
      const instName = pipeFlowInstName(g.inst);
      const yi = yxByName.get(instName);
      if (!yi || !yi.configured) return; // 实例查不到 / 未配置：保守回落，不输出 URL
      if (yi.mode === 'central') {
        // 中心版：控制台 host 恒为 flow.aliyun.com；实例 apiBaseUrl 是 OpenAPI 接入点，严禁当控制台地址。
        // orgId 查询参数是否被控制台消费未验证 → 文案写明组织 ID，执行者可按 ID 手动切换组织兜底
        const orgId = String(yi.orgId == null ? '' : yi.orgId).trim();
        if (!orgId) return; // 缺 orgId = 配置不完整，保守回落
        const fid = one ? pipeFlowIdOf(one) : '';
        url = fid
          ? 'https://flow.aliyun.com/pipelines/' + encodeURIComponent(fid) + '/current?orgId=' + encodeURIComponent(orgId)
          : 'https://flow.aliyun.com/pipelines?orgId=' + encodeURIComponent(orgId);
        label = uiText("云效 Flow 中心版（实例 {0}，组织 {1}）", instName, orgId);
      } else {
        // Region 版：按实例 apiBaseUrl 推导，必须带 /flow 前缀（裸 /pipelines 形态为 notfound）
        const base = pipeUrlTrimBase(yi.apiBaseUrl);
        if (!pipeUrlIsHttp(base)) return;
        const fid = one ? pipeFlowIdOf(one) : '';
        url = fid ? base + '/flow/pipelines/' + encodeURIComponent(fid) + '/current' : base + '/flow/pipelines';
        label = uiText("云效 Flow（实例 {0}）", instName);
      }
    } else if (g.source === 'jenkins') {
      const dto = integByName.get(g.inst);
      if (!dto) return; // 实例查不到（含 integrations 端点失败）：保守回落，不输出 URL
      const base = pipeUrlTrimBase(dto.config ? dto.config.baseUrl : '');
      if (one) {
        // 首选 Jenkins 上报的绝对 Job 地址（天然适配文件夹 Job 与自定义上下文路径，原样使用）
        const jobUrl = one.realJob ? one.realJob.url : '';
        if (pipeUrlIsHttp(jobUrl)) {
          url = jobUrl;
        } else if (pipeUrlIsHttp(base)) {
          // url 缺失时推导回落：官方 Remote Access API 标准 Job URL 形态；文件夹嵌套不臆造 /job/ 段
          const jobName = String((one.realJob && one.realJob.name) || one.name || '');
          if (!jobName) return;
          url = base + '/job/' + encodeURIComponent(jobName) + '/';
        } else return; // baseUrl 缺失 / idle 占位：不输出 URL
      } else {
        if (!pipeUrlIsHttp(base)) return;
        url = base; // 多 Job：实例根地址聚合一次
      }
      label = uiText("Jenkins（实例 {0}）", g.inst);
    } else if (g.source === 'codearts') {
      const dto = integByName.get(g.inst);
      const region = dto && dto.config ? String(dto.config.region == null ? '' : dto.config.region).trim() : '';
      if (!region) return; // 缺 region = 未配置，保守回落
      // 统一控制台实例级入口（旧服务入口 codeartspipeline/codeartsbuild 已废弃回落统一根，不采用）；
      // projectId 深链未核实，本期不参与 URL 构造，任务/流水线 ID 已保留在条目文案供控制台内定位
      const instUrl = 'https://console.huaweicloud.com/codearts/?region=' + encodeURIComponent(region);
      const f = one ? (one.realCodeArts || {}) : null;
      // 仅流水线用平台返回的 webUrl（detail_url/modify_url）；构建任务 webUrl 是源码库地址，
      // 严禁当构建控制台地址；构建任务深链未核实 → 回落实例级地址 + 任务 ID
      if (f && f.kind !== 'build' && pipeUrlIsHttp(f.webUrl)) url = f.webUrl;
      else url = instUrl;
      label = uiText("华为 CodeArts（实例 {0}）", g.inst);
    } else {
      return; // 未知来源：不输出 URL
    }
    if (!pipeUrlIsHttp(url)) return; // 末道防御：不输出半截地址
    parts.push(label + '：' + url);
  });
  if (!parts.length) return '';
  return uiText("流水线平台访问地址：{0}。", parts.join('；'));
}

/* ==================== 开发环境描述基线生成（创建/续轮共用，自 openCreateReq 纯搬移） ==================== */

/** 按当前项目代码库/流水线绑定状态生成环境描述基线（无代码库→提示自建；有→附仓库地址；流水线追加其后 +
    REQ-2026-1715 平台访问地址句）。返回 { envDesc, pipeDesc, hasBoundRepos, envRepoList }。
    调用方以 envDesc+pipeDesc 作为验收标准域首帧基线；代码图谱收窄/AI 回填复用同一基线，绝不二次富化。 */
async function reqEnvBaseline() {
  // 系统生成「开发环境描述」：按当前项目代码库/流水线绑定状态生成
  // （无代码库 → 提示 Agent 自建；有 → 附仓库地址。流水线信息追加在代码库文案之后）
  let envDesc = uiText('当前项目没有创建代码库，请Agent自行创建代码库。');
  let hasBoundRepos = false;
  let envRepoList = [];
  try {
    await loadRepoSnapshot();
    const repos = projectFilter(DB.repos, 'repo');
    if (repos.length) {
      const urls = repos.map(r => String(r.webUrl || r.name || '')).filter(Boolean).join('；');
      envDesc = uiText("当前项目已经有代码库，源码请写入代码库：{0}", (urls || uiText('（暂无地址）')));
      hasBoundRepos = true;
      envRepoList = repos;
    }
  } catch (e) { /* 快照读取失败时保守回落「未创建代码库」文案 */ }

  // 流水线部分：与代码库快照各自独立 try/catch，读取失败保守回落「未绑定流水线」文案，不阻塞弹窗
  let pipeDesc = uiText('当前项目没有绑定流水线，如需构建/部署请Agent自行创建流水线。');
  try {
    await loadPipelineSnapshot();
    const pipes = projectFilter(DB.pipelines, 'cicd');
    if (pipes.length) {
      // 条目格式：Flow 流水线显示「名称（Flow id=<id>）」，Jenkins 流水线只显示 Job 名；多条用「；」连接
      const entries = pipes.map(p => {
        if (p.source === 'flow') {
          // Flow id 优先取 realPipeline.pipelineId，缺失时回落去掉 id 的 'flow-' 前缀
          const fid = (p.realPipeline && p.realPipeline.pipelineId) || String(p.id || '').replace(/^flow-/, '');
          return p.name + '（Flow id=' + fid + '）';
        }
        if (p.source === 'codearts') {
          const f = p.realCodeArts || {};
          const cid = String(p.id || '').replace(/^ca-[pb]-/, '');
          return p.name + '（CodeArts ' + (f.kind === 'build' ? uiText('构建任务') : uiText('流水线')) + ' id=' + cid + '）';
        }
        return p.name;
      }).join('；');
      pipeDesc = uiText("；已绑定流水线：{0}，构建/部署请使用这些流水线，不要新建。", entries);
      // REQ-2026-1715：条目拼接之后追加平台访问地址句（仅非密、按实例聚合一次）。
      // 内层独立 try/catch：富化任何异常只丢弃 URL 句，保留已拼好的现有文案，不阻塞弹窗；
      // 必须先于下方 acceptIn.textContent / acceptEnvBaseline 完成——首帧基线即含 URL 句，
      // AI 帮写回填与代码图谱收窄复用同一 pipeDesc，任何路径不得二次追加/重算 URL
      try {
        pipeDesc += await pipelineAccessUrlSentence(pipes);
      } catch (e) { /* 配置读取/推导异常：回落现有名称+ID 文案 */ }
    }
  } catch (e) { /* 快照读取失败时保守回落「未绑定流水线」文案 */ }
  return { envDesc, pipeDesc, hasBoundRepos, envRepoList };
}

/* ==================== 代码图谱定位工厂（自 openCreateReq 纯搬移 + 参数化） ==================== */

/** reqFootprintLocator(opts) → { el, schedule, flush, stop, run, apply, applyForce, lastResult, state, lastText, currentText, envHtml }
    opts: { projectId, footprintInput():{title,description}, repos():Array, hasBoundRepos():boolean,
            acceptEl, envDesc, pipeDesc, alive():boolean, onEnvBaseline?(text) }
    el = fpStatus/fpDetail/重新定位/应用/查看依据；防抖/索引轮询/收窄/回落与基线逐字一致。 */
function reqFootprintLocator(opts) {
  /* 参数化别名：将搬移块内的自由变量映射到 opts（函数体逐字不变） */
  const cur = opts.projectId ? { id: opts.projectId } : null;
  const acceptIn = opts.acceptEl;
  const envDesc = opts.envDesc;
  const pipeDesc = opts.pipeDesc;
  const envRepoList = opts.repos();
  const hasBoundRepos = opts.hasBoundRepos();
  let acceptEnvBaseline = opts.envDesc + opts.pipeDesc;
  const titleIn = { get value() { return opts.footprintInput().title; } };
  const descIn = { get textContent() { return opts.footprintInput().description; } };
  const m = { overlay: { get isConnected() { return opts.alive(); } } };
  /* ---------- 代码图谱定位（设计 docs/design/2026-12-23-create-req-repo-footprint.md §8）：
     标题 / 描述变化后按代码图谱分析本需求涉及的代码库，环境描述只列涉及的仓库，其余只写数量；
     索引未建立或未覆盖仓库时先触发索引更新并等待完成后自动重新定位；
     无法确定时保留全量清单并写明原因。只替换字段开头仍与系统生成内容一致的环境段，用户改过则只提示不覆盖 ---------- */
  const FP_DEBOUNCE_MS = 700;        // 输入防抖
  const FP_MIN_TEXT = 6;             // 触发定位的最短文本（纯字符数）
  const FP_POLL_MS = 5000;           // 索引建立等待的轮询间隔
  const FP_POLL_MAX = 60;            // 最多轮询 60 次（5 分钟），超时写明原因并停止等待
  const FP_TIMEOUT_MS = 8000;        // 单次定位请求前端超时（后端预算 3s）
  const FP_FLUSH_MS = 4000;          // 提交前等待定位的上限
  // 字段开头环境段的序列化 HTML：前缀仍一致 = 用户未改动环境段，可原位替换
  let envHtml = acceptIn.innerHTML;
  let fpSeq = 0;                     // 定位轮序号：新一轮 / 关闭弹窗后旧回调失效（同 draftSeq 范式）
  let fpCtrl = null;                 // 在途定位请求
  let fpInflight = null;             // 在途定位请求的 Promise（提交前等待用）
  let fpTimer = null;                // 防抖定时器
  let fpPollTimer = null;            // 索引建立等待轮询定时器
  let fpState = 'idle';              // idle | scheduled | running | indexing | done | error
  let fpLastText = '';               // 最近一次完成定位的文本
  let fpRefreshUsed = false;         // 本次弹窗是否已用过「触发索引更新」：自动分析只用一次，避免同步持续失败时反复触发
  let fpResult = null;               // 最近一次定位结果（查看依据 / 应用用）
  const fpStatus = h('div', { class: 'hint', role: 'status', 'aria-live': 'polite', style: 'display:none;margin-top:-4px' });
  const fpDetail = h('div', { style: 'display:none;font-size:12px;line-height:1.7;white-space:pre-wrap;word-break:break-word' });
  const fpRetryBtn = h('button', { class: 'btn sm', type: 'button',
    onclick: () => { fpLastText = ''; void runFootprint(true); } }, icon('refresh', 14), uiText('重新定位'));
  const fpApplyBtn = h('button', { class: 'btn sm', type: 'button',
    onclick: () => applyFootprint(fpResult, true) }, uiText('应用系统定位结果'));
  const fpDetailBtn = h('button', { class: 'btn sm', type: 'button', onclick: () => {
    fpDetail.style.display = fpDetail.style.display === 'none' ? '' : 'none';
  } }, uiText('查看依据'));
  const fpArea = h('div', null, fpStatus, fpDetail);

  function setFpStatus() {
    fpStatus.replaceChildren(...Array.from(arguments));
    fpStatus.style.display = arguments.length ? '' : 'none';
  }
  /** 当前待定位文本：标题 + 描述纯文本（图片不参与；与后端 plainText 口径一致） */
  function footprintText() {
    return (titleIn.value.trim() + ' ' + descIn.textContent).replace(/\s+/g, ' ').trim();
  }
  function escapeHtml(s) {
    const t = document.createElement('div');
    t.textContent = s;
    return t.innerHTML;
  }
  function indexTime(iso) {
    return iso ? String(iso).slice(0, 16).replace('T', ' ') : '';
  }
  /** 收窄后的环境描述：只列涉及的仓库（名称与地址取项目代码库列表，与全量文案一致），其余只写数量 */
  function renderNarrowedEnv(res) {
    const label = r => {
      const local = envRepoList.find(x => x.id === r.repoId);
      const name = (local && local.name) || r.name;
      const url = (local && local.webUrl) || r.webUrl;
      return url ? name + '（' + url + '）' : name;
    };
    const core = res.repos.filter(r => r.tier === 'core');
    const related = res.repos.filter(r => r.tier === 'related');
    const head = uiText("当前项目已经有代码库。根据代码图谱分析（索引时间 {0} UTC{1}），", indexTime(res.indexedAt), (res.stale ? uiText('，可能滞后') : ''));
    // 各段之间以「；」分隔；流水线段由调用方拼接（pipeDesc 自带开头的「；」）
    const parts = [];
    if (res.allInvolved) {
      parts.push(uiText("本需求预计涉及{0}全部 {1} 个代码库，源码请写入对应代码库：{2}", (res.excluded && res.excluded.length ? uiText('已纳入代码分析的') : uiText('项目')), res.repos.length, res.repos.map(r => label(r)).join(HDLocale.listSeparator)));
    } else {
      parts.push(uiText("本需求预计涉及 {0} 个代码库，源码请写入对应代码库：{1}", res.repos.length, core.concat(related).map(r => label(r) + (r.tier === 'core' ? uiText('，预计需要修改') : uiText('，可能涉及，按需修改'))).join(HDLocale.listSeparator)));
      parts.push(uiText("项目其余 {0} 个代码库本需求预计无需改动，如确需改动请先在需求中说明", (res.totalRepoCount - res.repos.length)));
    }
    if (res.excluded && res.excluded.length) {
      parts.push(uiText("另有 {0} 个代码库（{1}）未纳入代码分析，未参与定位，请自行判断是否需要改动", res.excluded.length, res.excluded.map(x => x.name).join(HDLocale.listSeparator)));
    }
    return head + parts.join('；');
  }
  /** 未能确定时的环境描述：现状全量文案 + 原因（原因由服务端给出；索引建立超时由前端给出） */
  function renderFallbackEnv(reason) {
    return uiText("{0}（创建需求时未能按代码图谱定位本需求涉及的代码库：{1}，故列出全部代码库）{2}", envDesc, reason, pipeDesc);
  }
  /** 把定位结果写入环境描述。force=false 只在环境段未被改动时替换；force=true 为用户主动应用 */
  function applyFootprint(res, force) {
    if (!hasBoundRepos || !res) return;
    const baseline = res.narrowed ? renderNarrowedEnv(res) + pipeDesc
      : res.reason ? renderFallbackEnv(res.reason) : '';
    if (!baseline) return; // 未做分析（文本为空）：不动文案
    const text = footprintText();
    const esc = escapeHtml(baseline);
    fpState = 'done';
    fpLastText = text;
    fpResult = res;
    // REQ-2026-1721（B）：环境段替换 + 参考图 objectURL 卫生经通用助手 replaceEnvSegment（创建/续轮共用）；
    // 返回 false = 环境段已被手动修改（前缀不匹配），只提示不覆盖
    if (!replaceEnvSegment(acceptIn, envHtml, esc, force)) {
      setFpStatus(h('span', null, uiText('已按代码图谱定位本需求涉及的代码库，但环境描述已被手动修改。')), fpApplyBtn, fpRetryBtn);
      return;
    }
    envHtml = esc;
    acceptEnvBaseline = baseline;
    if (opts.onEnvBaseline) opts.onEnvBaseline(baseline);
    if (res.narrowed) {
      const names = res.repos.map(r => (envRepoList.find(x => x.id === r.repoId) || r).name);
      fpDetail.replaceChildren(
        h('div', { class: 'dim' }, uiText("索引时间 {0} UTC{1}", indexTime(res.indexedAt), (res.stale ? uiText('（可能滞后）') : ''))),
        ...res.repos.map(r => h('div', null,
          h('div', null, uiText("{0}（命中 {1} 个文件）", (r.tier === 'core' ? uiText('预计需要修改 · ') : uiText('可能涉及 · ')) + ((envRepoList.find(x => x.id === r.repoId) || r).name), r.fileCount)),
          ...(r.topFiles || []).map(f => h('div', { class: 'dim', style: 'padding-left:12px' }, uiText("{0}（相关度 {1}）", f.path, f.score))))),
      );
      fpDetail.style.display = 'none';
      setFpStatus(h('span', null, uiText("已按代码图谱定位：本需求预计涉及 {0}{1}。", names.join(HDLocale.listSeparator), (res.allInvolved ? '' : uiText("，其余 {0} 个代码库预计无需改动", (res.totalRepoCount - res.repos.length))))),
      fpDetailBtn, fpRetryBtn);
    } else {
      fpDetail.style.display = 'none';
      setFpStatus(h('span', null, uiText("未能按代码图谱定位本需求涉及的代码库（{0}），已列出全部代码库。", res.reason)), fpRetryBtn);
    }
  }
  /** 索引建立 / 更新期间轮询索引状态，结束后按当前文本自动重新定位一次 */
  function waitForIndex(seq) {
    let polls = 0;
    setFpStatus(spinner(), h('span', null, uiText('正在建立或更新代码索引以覆盖项目全部代码库，完成后将自动定位本需求涉及的代码库（首次建立可能需要几分钟）…')));
    const poll = async () => {
      if (seq !== fpSeq || !m.overlay.isConnected) return;
      let st = null;
      try { st = await API.getCodeIndex(cur.id); } catch (e) { /* 查询失败下一轮再试 */ }
      if (seq !== fpSeq || !m.overlay.isConnected) return;
      polls++;
      if (!st || st.state === 'syncing') {
        if (polls >= FP_POLL_MAX) {
          applyFootprint({ narrowed: false, reason: uiText('代码索引正在建立或更新，尚未完成') }, false);
          return;
        }
        fpPollTimer = setTimeout(poll, FP_POLL_MS);
        return;
      }
      void runFootprint(false);
    };
    fpPollTimer = setTimeout(poll, FP_POLL_MS);
  }
  /** 发起一次定位。refresh=true 允许服务端触发一次索引建立 / 更新（弹窗内首次分析与手动「重新定位」使用） */
  async function runFootprint(refresh) {
    const text = footprintText();
    if (text.length < FP_MIN_TEXT) { fpState = 'idle'; return; }
    if (!refresh && text === fpLastText) { fpState = 'done'; return; }
    const seq = ++fpSeq;
    if (refresh) fpRefreshUsed = true;
    if (fpPollTimer) { clearTimeout(fpPollTimer); fpPollTimer = null; }
    if (fpCtrl) fpCtrl.abort();
    const ctrl = new AbortController();
    fpCtrl = ctrl;
    fpState = 'running';
    setFpStatus(spinner(), h('span', null, uiText('正在按代码图谱定位本需求涉及的代码库…')));
    let res;
    try {
      res = await API.analyzeRepoFootprint(cur.id, {
        title: titleIn.value.trim(), description: descIn.textContent, ...(refresh ? { refresh: true } : {}),
      }, { signal: ctrl.signal, timeoutMs: FP_TIMEOUT_MS });
    } catch (e) {
      if (seq !== fpSeq) return;
      fpState = 'error';
      if (!e.aborted) setFpStatus(h('span', null, uiText("代码图谱定位未完成：{0}，已保留当前代码库清单。", (e.message || uiText('网络错误')))), fpRetryBtn);
      return;
    }
    if (seq !== fpSeq || !m.overlay.isConnected) return;
    if (res.indexing) { fpState = 'indexing'; waitForIndex(seq); return; }
    applyFootprint(res, false);
  }
  function scheduleFootprint() {
    if (!hasBoundRepos || !cur) return;
    if (fpTimer) clearTimeout(fpTimer);
    fpState = 'scheduled';
    fpTimer = setTimeout(() => { fpTimer = null; fpInflight = runFootprint(!fpRefreshUsed); }, FP_DEBOUNCE_MS);
  }
  /** 提交前兜底：当前文本还没有定位结果时等待一次定位（有上限），避免把全量清单直接保存 */
  async function flushFootprint() {
    if (fpTimer) { clearTimeout(fpTimer); fpTimer = null; }
    const wait = (fpState === 'running' && fpInflight) ? fpInflight : runFootprint(!fpRefreshUsed);
    await Promise.race([wait, new Promise(resolve => setTimeout(resolve, FP_FLUSH_MS))]);
  }
  function stopFootprint() {
    fpSeq++;
    if (fpCtrl) fpCtrl.abort();
    if (fpTimer) clearTimeout(fpTimer);
    if (fpPollTimer) clearTimeout(fpPollTimer);
    fpTimer = null;
    fpPollTimer = null;
  }
  return {
    el: fpArea,
    schedule: scheduleFootprint,
    flush: flushFootprint,
    stop: stopFootprint,
    run: runFootprint,
    apply: applyFootprint,
    applyForce: res => applyFootprint(res, true),
    lastResult: () => fpResult,
    state: () => fpState,
    lastText: () => fpLastText,
    currentText: footprintText,
    envHtml: () => envHtml,
  };
}

/* ==================== AI 帮写工厂（自 openCreateReq 纯搬移 + 参数化） ==================== */

/** reqDraftAssistant(opts) → { el, destroy, reset, idea }
    opts: { projectId, mode:'create'|'continue', requirementId?(continue 必填), alive():boolean,
            onSuccess(draft), onFootprintRefill?(), hintText?, fillText?, fillToast?,
            ideaPlaceholder?, ideaId?, showOverlap? }
    el = AI 帮写复合块；内部封装 1605/1030/1441/1440/1717/1016 全部机制（202+轮询/退避/单飞对齐/取消/重试/
    图片降尺寸/仅图发起/重合提示/一键创建）。mode='continue' 仅改 POST 体 additive 键与 onSuccess 语义。 */
function reqDraftAssistant(opts) {
  /* 参数化别名：将搬移块内的自由变量映射到 opts（状态机逐字不变） */
  const cur = opts.projectId ? { id: opts.projectId } : null;
  const m = { overlay: { get isConnected() { return opts.alive(); } } };
  /* ---------- AI 帮写（HD-DRAFT-009）：一句话想法 → 起草 Agent 结构化草稿 → 回填表单 ----------
     契约：docs/design/2026-12-09-hd-draft-009-requirement-draft.md §4
     异步 202+draftId，每 3s 轮询；成功回填四字段（全部可编辑、不自动提交/下发）；
     失败 toast 且已填字段不清空、可重试（重新 POST 新 draftId）；弹窗关闭停止轮询
     REQ-2026-1605：docs/design/2026-12-20-req-2026-1605-ai-draft-chain-contract.md §6 ——
     点击 1s 内同步按钮态反馈 + 1s 预检提示守卫（冷路径无反馈窗口兜底）；
     四执行阶段实时渲染（DTO phases：预检/上下文取数/智能体推理/解析回填）；
     「取消起草」按钮 + 关闭弹窗即取消（幂等取消端点，取消后同用户可立即重新发起）；
     轮询网络错误退避重试（3→6→12s，连续 5 次收敛失败，不终止本轮）；404 明确提示 + 一键重试；
     轮询上限 = 后端 timeoutMs + 30s 余量（删除 6 分钟硬编码，DTO 透出自动对齐）
     图片输入（REQ-2026-1030）：docs/design/2026-12-10-req-2026-1030-draft-image-input.md §8 ——
     想法 + ≤4 张图片（png/jpeg/webp，单图 base64 ≤4MiB 字符）；仅图可发起；纯文字路径行为不变
     想法富文本（REQ-2026-1441）：docs/design/2026-12-11-req-2026-1441-idea-rich-input.md ——
     想法输入升级为最简富文本框（文字+内联图片同框混排，ideaRichText 控件），独立缩略图附件区收敛移除；
     「选择图片」入口保留（插入目标为想法框光标处）；DOM 顺序即后端「图 N」指代序
     重合度提示（REQ-2026-1440）：docs/design/2026-12-11-req-2026-1440-draft-overlap.md §4 ——
     帮写成功展示重合提示区（编号+百分比+状态+理由）与建议写法；仅提示不阻断、不自动提交/下发；
     重复帮写整体重建不累积；无重合/旧格式草稿明示「未发现相似需求」 */
  const DRAFT_POLL_MS = 3000;                  // 轮询间隔 3s（不变）
  // REQ-2026-1605（§6.4）：删除 6 分钟硬编码上限——上限 = 后端 timeoutMs（DTO 透出）+ 30s 余量，
  // 后端调整时前端自动对齐；旧后端 DTO 无 timeoutMs 时回落 300000（与后端 DRAFT_TIMEOUT_MS 一致）
  const DRAFT_TIMEOUT_DEFAULT_MS = 5 * 60 * 1000;
  const DRAFT_POLL_GRACE_MS = 30 * 1000;       // 轮询上限余量 30s（后端超时先于前端上限收敛）
  const DRAFT_POLL_BACKOFF_MAX_MS = 12000;     // 网络错误退避上限 12s（3s→6s→12s→12s…）
  const DRAFT_POLL_MAX_ERRORS = 5;             // 连续网络错误 ≥5 次收敛失败（成功一次即清零）
  // REQ-2026-1605（§4.1/§6.3）：执行阶段固定四段（顺序即执行序）；标签优先服务端 DTO label，本表兜底
  const DRAFT_PHASE_ORDER = ['precheck', 'context_fetch', 'agent_run', 'parse_fill'];
  const DRAFT_PHASE_LABEL = { precheck: uiText('预检'), context_fetch: uiText('上下文取数'), agent_run: uiText('智能体推理'), parse_fill: uiText('解析回填') };
  // REQ-2026-1441：想法输入为 ideaRichText 富文本控件（下方「想法富文本输入」节创建，口径常量经 opts 注入）
  const draftBtn = h('button', { class: 'btn', type: 'button' }, icon('hd-ai-write', 16), uiText('AI 帮写'));
  const draftHint = h('span', { class: 'hint', style: 'display:block', 'aria-live': 'polite' },
    opts.hintText || uiText('起草 Agent 将核实代码现状，生成标题/描述/验收标准/优先级草稿；回填后需人工确认创建，不会自动提交。'));
  // REQ-2026-1605（§6.5）：「取消起草」按钮——running（202 后）期间显示于 AI 帮写按钮旁，终态隐藏
  const draftCancelBtn = h('button', { class: 'btn sm', type: 'button', style: 'display:none',
    title: uiText('取消本次 AI 起草（取消后可立即重新发起）') }, icon('stop', 14), uiText('取消起草'));
  // REQ-2026-1605（§6.3）：四阶段迷你进度条——done=✓+耗时 / running=spinner / pending=灰 /
  // failed=✕ / cancelled=⊘ / skipped=–；detail 仅作 title 提示（服务端已脱敏）
  const draftPhasesEl = h('div', { 'aria-live': 'polite', 'aria-label': uiText('AI 起草执行阶段'),
    style: 'display:none;margin-top:6px;gap:12px;flex-wrap:wrap;align-items:center;font-size:12px' });
  // REQ-2026-1605（§6.4）：一键重试区——404（重启/过期）或轮询超上限时显示；点击 = 以当前想法/图片重新发起
  const draftRetryBtn = h('button', { class: 'btn sm', type: 'button' }, icon('refresh', 14), uiText('重新发起 AI 帮写'));
  const draftRetryArea = h('div', { style: 'display:none;margin-top:6px' }, draftRetryBtn);
  // REQ-2026-1440（方案D §4.1）：重合提示区容器——帮写成功时整体重建（幂等不累积），仅提示不阻断创建；
  // 位置：AI 帮写 label 块末尾（drafterGuide 之后）、需求标题字段之前
  const overlapArea = h('div', { style: 'display:none;margin-top:8px', 'aria-live': 'polite' });
  let draftPollTimer = null;  // 轮询定时器（含退避延迟）：草稿终态 / 弹窗关闭时清理
  let draftSeq = 0;           // 起草轮程序号：重试 / 关闭弹窗后使旧一轮的异步回调失效
  let draftStartedAt = 0;     // 本轮起草开始时间（轮询上限与已等待时长提示用）
  // REQ-2026-1605：本轮取消上下文与容错状态
  let draftCurrentId = null;  // 本轮 draftId（202 后置位；取消按钮 / 关闭弹窗取消用）
  let draftLastStatus = null; // 最近已知草稿状态（running/success/error/cancelled；关闭取消仅在 running 时触发）
  let draftTimeoutMs = DRAFT_TIMEOUT_DEFAULT_MS; // 最近已知后端超时（每轮轮询经 DTO timeoutMs 更新，上限对齐）
  let draftConsecErrors = 0;  // 连续网络错误计数（成功一次清零；退避 3→6→12s，≥5 次收敛失败）
  let draftPrecheckTimer = null; // 1s 预检提示守卫（一次性；202/失败即 clear，stopDraftPoll 统一清理）
  let draftCancelBusy = false;  // 取消请求在途：防重复点击

  function stopDraftPoll() {
    if (draftPollTimer) { clearTimeout(draftPollTimer); draftPollTimer = null; }
    if (draftPrecheckTimer) { clearTimeout(draftPrecheckTimer); draftPrecheckTimer = null; }
  }
  /** 本轮起草是否仍有效：轮程序号一致且弹窗仍在文档中（覆盖 m.close 与 closeAllModals 两条关闭路径） */
  function draftAlive(seq) {
    return seq === draftSeq && m.overlay.isConnected;
  }
  /** 恢复按钮可点（成功/失败/取消共用）；已填字段一律不清空；想法文字与图片保留可重试（REQ-2026-1030/1441）；
      REQ-2026-1605：取消按钮/阶段进度/一键重试区随终态统一复位（重试区由 draftGone/超限路径随后重新显示） */
  function draftBtnIdle() {
    draftBtn.disabled = false;
    draftBtn.innerHTML = '';
    draftBtn.append(icon('hd-ai-write', 16), uiText('AI 帮写'));
    idea.setBusy(false); // contenteditable 恢复可编辑（REQ-2026-1441 等价禁用手段）
    setImageBusy(false); // 恢复图片增删控件（起草/读图期间禁用，见 startDraft）
    draftCancelBtn.style.display = 'none';
    draftCancelBtn.disabled = false;
    draftCancelBusy = false;
    draftPhasesEl.style.display = 'none';
    draftRetryArea.style.display = 'none';
  }
  /** 起草失败（error 终态 / 预检 4xx / 鉴权 / 网络错误收敛 / 轮询超限）：toast 提示 + 保留已填内容 + 可重试；
      REQ-2026-1605：404 改走 draftGone（明确提示 + 一键重试，不红色 toast） */
  function draftFail(detail) {
    stopDraftPoll();
    draftBtnIdle();
    draftHint.textContent = uiText('起草未完成，已填内容已保留；可调整想法后重试（将重新发起起草）。');
    toast(uiText("AI 帮写失败：{0}", detail), 'red');
  }
  /** REQ-2026-1605（§6.3）：渲染四阶段迷你进度——数据源 DTO phases（固定四项按序）；
      旧后端无 phases 时隐藏进度条（主提示回落旧文案）；detail 仅作 title 提示（服务端已脱敏） */
  function renderDraftPhases(rec) {
    const stats = Array.isArray(rec && rec.phases) ? rec.phases : null;
    if (!stats || !stats.length) { draftPhasesEl.style.display = 'none'; return; }
    draftPhasesEl.replaceChildren();
    DRAFT_PHASE_ORDER.forEach(key => {
      const st = stats.find(s => s && s.phase === key) || {};
      const label = st.label || DRAFT_PHASE_LABEL[key];
      const status = st.status || 'pending';
      let mark, color;
      if (status === 'done') {
        mark = '✓'; color = 'var(--green)';
        if (typeof st.durationMs === 'number') mark += ' ' + (st.durationMs / 1000).toFixed(1) + 's';
      } else if (status === 'running') { mark = null; color = 'var(--cyan)'; } // spinner 占位
      else if (status === 'failed') { mark = '✕'; color = 'var(--red)'; }
      else if (status === 'cancelled') { mark = '⊘'; color = 'var(--amber)'; }
      else if (status === 'skipped') { mark = '–'; color = 'var(--ink3)'; }
      else { mark = '·'; color = 'var(--ink3)'; } // pending
      draftPhasesEl.append(h('span', { style: 'display:inline-flex;align-items:center;gap:4px;color:' + color,
        title: st.detail || label },
        status === 'running' ? spinner() : h('span', { 'aria-hidden': 'true' }, mark),
        h('span', null, label)));
    });
    draftPhasesEl.style.display = 'flex';
  }
  /** REQ-2026-1605（§6.3）：当前 running 阶段标签（phases 优先；回落 DTO phase 字段；均无返回 null） */
  function draftPhaseLabel(rec) {
    const stats = Array.isArray(rec && rec.phases) ? rec.phases : [];
    const running = stats.find(s => s && s.status === 'running');
    if (running) return running.label || DRAFT_PHASE_LABEL[running.phase] || null;
    if (rec && rec.phase && DRAFT_PHASE_LABEL[rec.phase]) return DRAFT_PHASE_LABEL[rec.phase];
    return null;
  }
  /** REQ-2026-1605（§6.3/§6.5）：cancelled 终态——按钮恢复 + 中文提示，不红色 toast（取消不是失败）；
      draftSeq++ 作废本轮在途异步回调（防在途 GET/取消回调回写提示） */
  function draftCancelledView(text) {
    stopDraftPoll();
    draftSeq++;
    draftCurrentId = null;
    draftLastStatus = 'cancelled';
    draftBtnIdle();
    draftHint.textContent = text;
  }
  /** REQ-2026-1605（§6.4）：404（重启/过期）——明确中文提示 + 一键重试，不进退避、不红色 toast */
  function draftGone(detail) {
    stopDraftPoll();
    draftSeq++;
    draftCurrentId = null;
    draftLastStatus = null;
    draftBtnIdle();
    draftHint.textContent = detail || uiText('草稿不存在或已过期（服务可能已重启），请重新发起 AI 帮写');
    draftRetryArea.style.display = '';
  }
  /** REQ-2026-1605（§6.4/§6.5）：best-effort 取消——fire-and-forget、失败静默（取消端点幂等；
      用于轮询超限释放占用 / 关闭弹窗取消 / POST 在途关闭后的迟到 202） */
  function cancelDraftSilent(draftId) {
    if (draftId) API.cancelRequirementDraft(draftId).catch(() => {});
  }
  /** REQ-2026-1605（§6.5）：关闭弹窗触发取消——覆盖 m.close（onClose）与 closeAllModals（_hdOnRemove）
      两条关闭路径；仅本轮 draftId 存在且最近已知 status=running 时触发；不阻塞关闭、不 toast */
  function cancelDraftOnClose() {
    if (draftCurrentId && draftLastStatus === 'running') cancelDraftSilent(draftCurrentId);
  }
  /** 起草成功：经 opts.onSuccess 回填（create 填四字段；continue 填本轮确认区），全部可编辑、不自动提交/下发 */
  function draftFill(d) {
    stopDraftPoll();
    drafterGuide.style.display = 'none'; // 起草成功：drafter 已可用，隐藏缺失引导块（REQ-2026-1016）
    opts.onSuccess(d);
    // REQ-2026-1440：重合提示区与建议写法（整体重建幂等不累积，仅提示不阻断）；
    // 续轮不做既有需求重合检测（showOverlap=false 跳过，overlapArea 保持隐藏）
    if (opts.showOverlap !== false) renderOverlap(d);
    // 标题 / 描述已由草稿回填：按新文本重新定位涉及的代码库（环境段基于最新基线重建，前缀仍可替换）
    if (opts.onFootprintRefill) opts.onFootprintRefill();
    draftBtnIdle();
    draftHint.textContent = opts.fillText || uiText('草稿已回填，请核对编辑后点「创建需求」；也可修改想法再次帮写（验收标准块会重建，不累积）。');
    toast(opts.fillToast || uiText('AI 草稿已回填，请核对后创建'), 'green');
  }
  /** REQ-2026-1440（方案D §4，契约 docs/design/2026-12-11-req-2026-1440-draft-overlap.md）：
   *  渲染重合提示区与建议写法——仅提示不阻断、不自动提交/下发、不自动写入描述/验收。
   *  每次帮写成功先 replaceChildren 再整体重建：重复帮写幂等不累积（与验收块 acceptEnvBaseline 同范式）；
   *  无重合 / 旧格式草稿（overlap 缺失、非数组或空数组）明示「未发现相似需求」，不报错、不 toast 红色。
   *  可编辑口径（§4.2）：reason 与 suggestion 文本域可编辑；code/百分比/状态为只读事实标识。
   *  失败/发起路径（draftFail/startDraft）不触碰本区：上一轮提示保留至下一次成功回填整体重建。 */
  function renderOverlap(d) {
    overlapArea.replaceChildren();
    overlapArea.style.display = '';
    const list = Array.isArray(d.overlap) ? d.overlap : [];
    if (list.length > 0) {
      overlapArea.append(h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.6' },
        uiText("发现 {0} 条可能重合的既有需求（仅提示，不阻断创建；请确认差异化或合并后再创建）", list.length)));
      list.forEach(o => {
        const st = formatReqStatus(o.status);
        const reasonIn = textarea({ rows: 2, placeholder: uiText('重合点说明（可编辑）') });
        reasonIn.value = String(o.reason == null ? '' : o.reason);
        reasonIn.setAttribute('aria-label', uiText("重合需求 {0} 的理由（可编辑）", o.code));
        overlapArea.append(h('div', { style: 'margin-top:8px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg2)' },
          h('div', { style: 'display:flex;gap:6px;align-items:center;flex-wrap:wrap;margin-bottom:6px' },
            h('strong', { style: 'font-family:var(--mono);font-size:12.5px' }, String(o.code == null ? '' : o.code)),
            badge(uiText("重合 {0}%", o.overlap), 'amber'),
            badge(st.label, st.tone)),
          reasonIn));
      });
    } else {
      overlapArea.append(h('div', { class: 'hint' }, uiText('未发现相似需求')));
    }
    // 建议写法：非空才展示（无重合分支也防御式保留，§4.1）；可编辑、仅供参考，不自动写入描述/验收
    if (String(d.suggestion || '').trim()) {
      const suggIn = textarea({ rows: 3, placeholder: uiText('建议的需求写法（可编辑，仅供参考）') });
      suggIn.value = String(d.suggestion);
      suggIn.setAttribute('aria-label', uiText('建议写法（可编辑，仅供参考，不会自动写入描述）'));
      overlapArea.append(h('div', { style: 'margin-top:8px' },
        h('span', { style: 'display:block;font-size:12.5px;color:var(--ink2);margin-bottom:6px' },
          uiText('建议写法（可编辑，仅供参考，不会自动写入描述）')),
        suggIn));
    }
  }
  /** 轮询草稿进度（REQ-2026-1605 §6.3/§6.4 重写）：success 回填 / error 失败提示 / cancelled 恢复 /
      running 渲染阶段进度 + 3s 后下一轮；网络错误/5xx 退避重试不终止本轮（3→6→12s，连续 5 次收敛）；
      404 明确提示 + 一键重试；401/403 立即失败；上限 = timeoutMs + 30s（超限 best-effort 取消释放占用） */
  async function pollDraft(seq, draftId) {
    if (!draftAlive(seq)) { stopDraftPoll(); return; }
    if (Date.now() - draftStartedAt > draftTimeoutMs + DRAFT_POLL_GRACE_MS) {
      // 上限与后端超时对齐：best-effort 取消释放后端单飞占用，再收敛失败 + 一键重试
      cancelDraftSilent(draftId);
      draftFail(uiText('等待超过上限，请重试'));
      draftRetryArea.style.display = '';
      return;
    }
    let rec;
    try {
      rec = (await API.getRequirementDraft(draftId)).draft;
    } catch (e) {
      if (!draftAlive(seq)) return;
      // DRAFTER_MISSING（REQ-2026-1016 结构化错误）：不走普通 draftFail，改渲染一键创建引导块
      if (isDrafterMissing(e)) { showDrafterGuide(e.body.error); return; }
      // 404（重启/过期）：终态，明确中文提示 + 一键重试，不进退避
      if (e.status === 404) { draftGone(e.message); return; }
      // 鉴权类不可重试恢复：立即收敛
      if (e.status === 401 || e.status === 403) { draftFail(e.message); return; }
      // 网络错误（err.status 缺失）或 5xx：退避重试不终止本轮；成功一次即清零恢复 3s
      if (e.status == null || e.status >= 500) {
        draftConsecErrors++;
        if (draftConsecErrors >= DRAFT_POLL_MAX_ERRORS) {
          draftFail(uiText('网络多次重试失败，请检查连接后重试'));
          return;
        }
        const delay = Math.min(DRAFT_POLL_MS * Math.pow(2, draftConsecErrors - 1), DRAFT_POLL_BACKOFF_MAX_MS);
        draftHint.textContent = uiText("网络波动，正在重试（第 {0} 次）…", draftConsecErrors);
        draftPollTimer = setTimeout(() => pollDraft(seq, draftId), delay);
        return;
      }
      // 其余 4xx（400/422 等）：维持既有失败透传（中文 detail）
      draftFail(e.message);
      return;
    }
    if (!draftAlive(seq)) return;
    if (!rec) { draftFail(uiText('草稿状态响应异常，请重试')); return; }
    draftConsecErrors = 0; // 成功一次即清零退避计数
    if (typeof rec.timeoutMs === 'number' && rec.timeoutMs > 0) draftTimeoutMs = rec.timeoutMs;
    draftLastStatus = rec.status;
    if (rec.status === 'success' && rec.draft) { draftFill(rec.draft); return; }
    if (rec.status === 'error') { draftFail((rec.error && rec.error.detail) || uiText('起草失败，请重试')); return; }
    if (rec.status === 'cancelled') { draftCancelledView(uiText('本次起草已取消，可修改想法后重新发起')); return; }
    // running：阶段进度 + 主提示（旧后端无 phases 时回落旧文案），3s 后下一轮
    renderDraftPhases(rec);
    const label = draftPhaseLabel(rec);
    const waited = Math.round((Date.now() - draftStartedAt) / 1000);
    draftHint.textContent = label
      ? uiText("AI 起草中…当前阶段：{0}（已等待 {1} 秒）", label, waited)
      : uiText("AI 起草中…已等待 {0} 秒（预计 1–3 分钟），期间可继续编辑其他字段。", waited);
    draftPollTimer = setTimeout(() => pollDraft(seq, draftId), DRAFT_POLL_MS);
  }
  /** 点「AI 帮写」：校验想法或图片 → POST 发起（202+draftId）→ 每 3s 轮询；重试 = 重新 POST 新 draftId */
  async function startDraft() {
    // REQ-2026-1441：想法取富文本框纯文本（确定性 DOM 遍历器提取 + trim，单行场景与原 input.value.trim() 逐字符相同）
    const ideaText = idea.text().trim();
    // REQ-2026-1030：想法非空校验放宽为「想法或图片至少其一」（仅图可发起；文案与后端 EMPTY_INPUT 口径一致）
    if (!ideaText && !idea.count()) { toast(uiText('想法与图片不能同时为空：请输入想法或至少上传一张图片'), 'red'); return; }
    // REQ-2026-1441：≤2000 字预校验前移（口径 = 后端 zod .trim().max(2000)），超限中文 toast 拦截不发 POST
    if (ideaText.length > 2000) { toast(uiText('想法过长（最多 2000 字），请精简后重试'), 'red'); return; }
    if (!cur) { toast(uiText('请先创建项目'), 'red'); return; }
    stopDraftPoll();
    const seq = ++draftSeq;
    draftStartedAt = Date.now();
    // REQ-2026-1605：本轮状态复位（退避计数 / 超时对齐回落 / 取消上下文 / 一键重试区）
    draftConsecErrors = 0;
    draftTimeoutMs = DRAFT_TIMEOUT_DEFAULT_MS;
    draftCurrentId = null;
    draftLastStatus = null;
    draftRetryArea.style.display = 'none';
    draftBtn.disabled = true;
    draftBtn.innerHTML = '';
    draftBtn.append(spinner(), uiText(' AI 起草中…'));
    idea.setBusy(true); // 起草中/读图期间想法框不可编辑（contenteditable=false 等价禁用）
    setImageBusy(true); // 上传中/起草中禁止增删图片（draftBtnIdle 统一恢复）
    draftHint.textContent = uiText('AI 起草中…（预计 1–3 分钟），期间可继续编辑其他字段。');
    // REQ-2026-1605（§6.2/§6.3）：点击 1s 内同步反馈 = 上方按钮态 + 本提示（与 POST 时延无关）；
    // 阶段条先乐观展示「预检」running，202 后首轮轮询以 DTO phases 校正（旧后端无 phases 则隐藏）
    renderDraftPhases({ phases: DRAFT_PHASE_ORDER.map((p, i) => ({ phase: p, status: i === 0 ? 'running' : 'pending' })) });
    let draftId;
    try {
      // 有图：按内联 DOM 顺序把文件读成裸 base64 组装 images[]（base64 仅存在于此刻，设计 §7 P6）；
      // 无图：空数组 → api.js 省略 images 键，纯文本请求体与现状逐字节一致
      const images = idea.count() ? await readDraftImages(idea.imageFiles()) : [];
      if (!draftAlive(seq)) return; // 读图期间弹窗已关闭：不再发起起草（draftSeq 守卫）
      // REQ-2026-1605（§6.2）：1s 守卫——POST 仍未返回（冷路径预检）时追加明确提示，
      // 覆盖无反馈长等待窗口；一次性定时器，202/失败即 clear（关闭时 stopDraftPoll 统一清理）
      draftPrecheckTimer = setTimeout(() => {
        draftPrecheckTimer = null;
        if (draftAlive(seq)) draftHint.textContent = uiText('AI 起草中…正在预检起草服务就绪状态…');
      }, 1000);
      draftId = (await API.draftRequirement(cur.id, ideaText, images,
        opts.mode === 'continue' ? { mode: 'continue', requirementId: opts.requirementId } : undefined)).draftId;
    } catch (e) {
      // 预检类失败（400/401/422 等）无 draftId；重试 = 重新 POST；
      // DRAFT_IMAGE_INVALID 400 / 413 的中文 detail 经 e.message 由 draftFail 透传提示（兜底，设计 §8.3）
      if (!draftAlive(seq)) return;
      // DRAFTER_MISSING（REQ-2026-1016 结构化错误）：不走普通 draftFail，改渲染一键创建引导块
      if (isDrafterMissing(e)) { showDrafterGuide(e.body.error); return; }
      draftFail(e.message);
      return;
    } finally {
      if (draftPrecheckTimer) { clearTimeout(draftPrecheckTimer); draftPrecheckTimer = null; }
    }
    if (!draftAlive(seq)) {
      // REQ-2026-1605（§6.5）：POST 在途期间弹窗已关闭——迟到 202 立即 best-effort 取消，
      // 不再后台空跑导致重新发起撞 422（取消幂等、失败静默）
      cancelDraftSilent(draftId);
      return;
    }
    // 202：记录取消上下文并显示「取消起草」（此时预检已 done，首轮轮询拾取 DTO phases）
    draftCurrentId = draftId;
    draftLastStatus = 'running';
    draftCancelBtn.style.display = '';
    draftHint.textContent = uiText('AI 起草中…（预计 1–3 分钟），期间可继续编辑其他字段。');
    draftPollTimer = setTimeout(() => pollDraft(seq, draftId), DRAFT_POLL_MS);
  }
  draftBtn.addEventListener('click', startDraft);
  // REQ-2026-1605（§6.5）：「取消起草」——调幂等取消端点；200 后按钮恢复 + 中文提示（不红色 toast），
  // 后端单飞占用同步释放，同用户可立即重新发起得 202；失败 toast 中文 detail，轮询继续（本轮不受影响）
  draftCancelBtn.addEventListener('click', async () => {
    const id = draftCurrentId;
    if (!id || draftCancelBusy || draftLastStatus !== 'running') return;
    const seq = draftSeq;
    draftCancelBusy = true;
    draftCancelBtn.disabled = true;
    try {
      await API.cancelRequirementDraft(id);
      if (seq !== draftSeq || !m.overlay.isConnected) return;
      draftCancelledView(uiText('已取消本次起草，可重新发起'));
    } catch (e) {
      if (seq !== draftSeq || !m.overlay.isConnected) return;
      toast(uiText("取消失败：{0}", (e.message || uiText('请稍后重试'))), 'red');
    } finally {
      draftCancelBusy = false;
      draftCancelBtn.disabled = false;
    }
  });
  // REQ-2026-1605（§6.4）：一键重试 = 以当前想法/图片重新发起（等价重新 POST 新 draftId）
  draftRetryBtn.addEventListener('click', startDraft);

  /* ---------- AI 帮写想法富文本输入（REQ-2026-1441）：文字 + 内联图片同框混排 ----------
     契约：docs/design/2026-12-11-req-2026-1441-idea-rich-input.md §1（控件 ideaRichText 见 ui.js）——
     预校验口径沿用 REQ-2026-1030 §3.1/§8（与后端 validateDraftImages 逐条一致：≤4 张、
     单图 base64 ≤4MiB 字符、mime 白名单 png/jpeg/webp），常量经 opts 注入控件；
     REQ-2026-1717：插入大小门后移为原始文件 ≤20MiB（maxFileBytes 注入），长边超限图发起时
     canvas 等比降尺寸（契约 docs/design/2026-12-24-req-2026-1717-draft-image-downscale.md）；
     预览用 objectURL（框内删除/弹窗移除即释放）；File 引用仅控件内 WeakMap 内存态，
     base64 只在发起 POST 时读取组装（设计 §7 P6：不落盘、不写 localStorage、不打印 console）；
     DOM 顺序为唯一事实源（即后端「图 N」指代序），独立缩略图附件区已收敛移除；纯文字路径零变化 */
  const DRAFT_IMAGE_MAX_COUNT = 4;                    // 张数上限（后端 TOO_MANY_IMAGES 同口径）
  const DRAFT_IMAGE_MAX_B64 = 4 * 1024 * 1024;        // 单图 base64 字符上限 4MiB（≈3MB 二进制）
  const DRAFT_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp']; // mime 白名单（归一后小写精确匹配）
  // REQ-2026-1717（设计 §2.1）：上传前降尺寸常量，仅前端定义——服务端不做像素级校验，避免双事实源漂移
  const DRAFT_IMAGE_MAX_EDGE = 2048;                  // 长边上限（px）：超限等比降至此，未超限逐字节透传不放大
  const DRAFT_IMAGE_MAX_FILE_BYTES = 20 * 1024 * 1024; // 原始文件大小上限 20MiB（插入时门，仅前端 UX 层）
  const DRAFT_IMAGE_JPEG_QUALITY = 0.85;              // JPEG/WebP 有损重编码质量
  let imageBusy = false;   // 上传中/起草中：禁止增删图片，随 draftBtnIdle 恢复

  const imageInput = h('input', { type: 'file', accept: DRAFT_IMAGE_MIMES.join(','), multiple: '',
    tabindex: '-1', 'aria-hidden': 'true', style: 'display:none' });
  const addImageBtn = h('button', { class: 'btn sm', type: 'button' }, icon('hd-image', 16), uiText('添加图片'));
  const imageCount = h('span', { class: 'hint', style: 'flex:none' }, '0/' + DRAFT_IMAGE_MAX_COUNT);
  const IMAGE_TIP_DEFAULT = uiText('PNG/JPEG/WebP · 最多 4 张 · 长边超 2048px 自动等比降尺寸（长截图建议先裁剪关键区域）· 在想法框内直接粘贴截图，图片顺序即「图 N」指代序');
  const imageTip = h('span', { class: 'hint' }, IMAGE_TIP_DEFAULT);

  /** N/4 计数 + 「添加图片」禁用态与提示语（想法控件 onCount 回调：每次增删后刷新） */
  function updateImageControls(n) {
    imageCount.textContent = n + '/' + DRAFT_IMAGE_MAX_COUNT;
    const full = n >= DRAFT_IMAGE_MAX_COUNT;
    addImageBtn.disabled = imageBusy || full;
    addImageBtn.title = full ? uiText('最多上传 4 张图片，请先删除后再添加') : uiText('选择本地图片（PNG/JPEG/WebP，长边超 2048px 自动降尺寸）');
    // 达 4 张：禁用按钮 pointer-events:none 无法悬停 title，改用行内可见提示（沿用 REQ-2026-1030 §8.2 交互）
    imageTip.textContent = full ? uiText('已达 4 张上限，删除一张后可继续添加') : IMAGE_TIP_DEFAULT;
    imageTip.style.color = full ? 'var(--amber)' : '';
  }

  // 想法富文本控件（REQ-2026-1441）：文字+内联图片混排；「选择图片」入口保留，插入目标为想法框光标处
  const idea = ideaRichText({
    placeholder: opts.ideaPlaceholder || uiText('描述你的想法，可换行、可在文字间粘贴/插入图片（最多 4 张）…'),
    id: opts.ideaId || 'nreq-idea',
    maxCount: DRAFT_IMAGE_MAX_COUNT, mimes: DRAFT_IMAGE_MIMES, maxB64: DRAFT_IMAGE_MAX_B64,
    maxFileBytes: DRAFT_IMAGE_MAX_FILE_BYTES, // REQ-2026-1717（§2.3）：插入大小门后移为原始文件口径
    onCount: updateImageControls,
  });

  /** 上传中/起草中状态切换：禁用/恢复「添加图片」按钮（startDraft / draftBtnIdle 调用）；
      想法框内编辑与增删图由 idea.setBusy 等价禁用（contenteditable=false，REQ-2026-1441） */
  function setImageBusy(busy) {
    imageBusy = busy;
    addImageBtn.disabled = busy || idea.count() >= DRAFT_IMAGE_MAX_COUNT;
  }
  /** FileReader 读裸 base64（剥 data:<mime>;base64, 前缀）；读取失败沿用既有中文文案（不新增拒绝语义） */
  function readDraftFileBase64(file, no) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result || '');
        resolve(dataUrl.slice(dataUrl.indexOf(',') + 1));
      };
      reader.onerror = () => reject(new Error(uiText("第 {0} 张图片读取失败，请删除后重试", no)));
      reader.readAsDataURL(file);
    });
  }

  /** Image onload/onerror 的 Promise 包装（decode() 不可用/失败时的回落）；
      complete 先行判定：decode() 失败时加载可能已终结，避免永久等待不会再触发的事件 */
  function waitDraftImageLoad(img) {
    return new Promise((resolve, reject) => {
      if (img.complete) {
        if (img.naturalWidth) resolve();
        else reject(new Error(uiText('图片解码失败')));
        return;
      }
      img.onload = () => resolve();
      img.onerror = () => reject(new Error(uiText('图片解码失败')));
    });
  }

  /** 解码读原始宽高（REQ-2026-1717 设计 §2.2①）：主路径 createImageBitmap(from-image) 显式按 EXIF 方向解码，
      bitmap.width/height 即方向修正后宽高；降级路径 Image+objectURL（现代浏览器缺省 from-image 同样自动应用方向）。
      返回 {source,width,height,release}（source 供超限重绘，release 用毕释放）；两路径均失败 → 抛错由调用方兜底 */
  async function decodeDraftImage(file) {
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
        return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
      } catch (e) { /* 主路径失败（旧浏览器/损坏文件等）：落入 Image 降级路径 */ }
    }
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.src = url;
    try {
      if (typeof img.decode === 'function') {
        try { await img.decode(); } catch (e) { await waitDraftImageLoad(img); }
      } else {
        await waitDraftImageLoad(img);
      }
      if (!img.naturalWidth || !img.naturalHeight) throw new Error(uiText('图片解码失败'));
      return { source: img, width: img.naturalWidth, height: img.naturalHeight, release: () => URL.revokeObjectURL(url) };
    } catch (e) {
      URL.revokeObjectURL(url);
      throw e;
    }
  }

  /** canvas.toBlob 的 Promise 包装（回调式 API）：异常 → reject；null 结果原样 resolve 由调用方判定降级/兜底 */
  function draftCanvasToBlob(canvas, type, quality) {
    return new Promise((resolve, reject) => {
      try {
        canvas.toBlob(blob => resolve(blob), type, quality);
      } catch (e) { reject(e); }
    });
  }

  /** 超限图等比缩放 + canvas 重编码（设计 §2.2②③）：长边降至 DRAFT_IMAGE_MAX_EDGE（四舍五入，宽高比误差 ≤1px）；
      PNG 保 PNG 无损 / JPEG q0.85 / WebP q0.85 编码不支持降级 PNG；返回输出 Blob，编码失败 → null（调用方透传兜底）。
      canvas 产物天然无 EXIF（自然剥离），方向已在解码期按 from-image 修正（方向保持） */
  async function downscaleDraftImage(decoded, mimeType) {
    const scale = DRAFT_IMAGE_MAX_EDGE / Math.max(decoded.width, decoded.height);
    const tw = Math.max(1, Math.round(decoded.width * scale));
    const th = Math.max(1, Math.round(decoded.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = tw;
    canvas.height = th;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high'; // 不支持的浏览器忽略该属性，无害
      ctx.drawImage(decoded.source, 0, 0, tw, th);
      let blob;
      if (mimeType === 'image/jpeg') {
        blob = await draftCanvasToBlob(canvas, 'image/jpeg', DRAFT_IMAGE_JPEG_QUALITY);
      } else if (mimeType === 'image/webp') {
        blob = await draftCanvasToBlob(canvas, 'image/webp', DRAFT_IMAGE_JPEG_QUALITY);
        // 部分浏览器无 WebP 编码器（返回 null 或回落 PNG）：降级 PNG 无损，文字可读性优先于体积
        if (!blob || blob.type !== 'image/webp') blob = await draftCanvasToBlob(canvas, 'image/png');
      } else {
        blob = await draftCanvasToBlob(canvas, 'image/png'); // PNG 保 PNG：无损保住截图小字边缘
      }
      return blob && blob.type ? blob : null;
    } finally {
      canvas.width = 0; // 清零及时释放像素缓冲（红线 R6：瞬态内存，无文件中转）
      canvas.height = 0;
    }
  }

  /** 发起起草前把图片文件读成裸 base64（REQ-2026-1717 设计 §2.2 canvas 流水线，逐图串行）：
      解码读宽高 → 长边超限等比缩放重编码（PNG 保 PNG/JPEG q0.85/WebP q0.85 不支持降级 PNG）；
      未超限逐字节透传不重编码；解码/编码失败兜底透传原文件、省略 meta（不新增拒绝路径）。
      入参为想法框按内联 DOM 顺序提取的 [{file,mimeType}]（「图 N」指代序），
      返回 [{data,mimeType,meta?}]：mimeType 为实际输出字节归一小写值；meta={bytes,width,height}
      为处理前原图值（EXIF 方向修正后），纯观测用途（契约 §3.1），兜底透传项省略 */
  async function readDraftImages(list) {
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const im = list[i];
      const no = i + 1;
      // ① 解码读宽高：两路径均失败 = 解码失败 → 兜底透传（不带 meta）
      let decoded = null;
      try { decoded = await decodeDraftImage(im.file); } catch (e) { decoded = null; }
      try {
        let data = '';
        let mimeType = im.mimeType;
        let meta; // 原图（处理前）元数据：仅解码成功且未走兜底时组装（§2.2⑥）
        if (decoded && Math.max(decoded.width, decoded.height) > DRAFT_IMAGE_MAX_EDGE) {
          // ②③ 超限：等比缩放 + 重编码；失败回落透传（⑤，不新增拒绝、不静默丢图）
          try {
            const blob = await downscaleDraftImage(decoded, im.mimeType);
            if (blob) {
              data = await readDraftFileBase64(blob, no);
              mimeType = String(blob.type).trim().toLowerCase(); // 实际输出型（WebP 降级时随之变为 image/png）
              meta = { bytes: im.file.size, width: decoded.width, height: decoded.height };
            }
          } catch (e) { data = ''; }
        } else if (decoded) {
          // ④ 未超限：不放大、不重编码，逐字节透传 + 原图 meta（trace 呈 downscaled:false）
          meta = { bytes: im.file.size, width: decoded.width, height: decoded.height };
        }
        if (!data) {
          // ④⑤ 透传分支：FileReader 读原文件（不经 canvas），兜底项省略 meta
          data = await readDraftFileBase64(im.file, no);
          mimeType = im.mimeType;
        }
        if (!data) throw new Error(uiText("第 {0} 张图片数据无效（须为裸 base64，不含 data: 前缀）", no));
        // 处理后大小兜底复核（文案逐字不变）：超限走既有拒绝路径，不做无限降质/降尺寸循环
        if (data.length > DRAFT_IMAGE_MAX_B64) throw new Error(uiText("第 {0} 张图片超出大小限制（单图 base64 不超过 4MB）", no));
        out.push(meta ? { data, mimeType, meta } : { data, mimeType });
      } finally {
        if (decoded) decoded.release(); // bitmap.close() / revokeObjectURL 及时释放（红线 R6）
      }
    }
    return out;
  }
  imageInput.addEventListener('change', () => {
    idea.addFiles(Array.from(imageInput.files || []));
    imageInput.value = ''; // 复位：允许再次选择同一文件
  });
  addImageBtn.addEventListener('click', () => imageInput.click());
  updateImageControls(idea.count());

  /* ---------- 起草 Agent 一键创建（REQ-2026-1016）：DRAFTER_MISSING 引导 + admin 一键供给 ----------
     契约：docs/design/2026-12-10-req-2026-1016-drafter-workspace-provision.md §4/§8
     预检 422 且 error.code=DRAFTER_MISSING → 渲染引导块（admin 显示创建入口，非 admin 仅引导文案）；
     确认 → POST provision（202+provisionId，reused:true 续跟踪既有进度）→ 每 3s 轮询（上限 16 分钟，
     显示已等待时长与当前步骤）；成功后用保留的想法自动重试一次 AI 帮写（adopted 收编路径同样处理）；
     lite 降级必须明确告知能力差异（不得静默）；失败可重试（重新 POST，命名收编保证不重复创建），
     已填字段一律不清空；弹窗关闭/视图切换停止轮询（provision 后台继续跑完，TTL 内无副作用） */
  const PROVISION_POLL_MS = 3000;                  // 轮询间隔 3s
  const PROVISION_POLL_LIMIT_MS = 16 * 60 * 1000;  // 轮询上限 16 分钟（覆盖后端 10 分钟部署超时 + 3 分钟端点就绪等待 + 余量，REQ-2026-1560）
  let provPollTimer = null;  // 一键创建轮询定时器：终态 / 弹窗关闭时清理
  let provSeq = 0;           // 创建轮程序号：重试 / 关闭弹窗后使旧一轮的异步回调失效（同 draftSeq 范式）
  let provStartedAt = 0;     // 本轮创建开始时间（已等待时长提示用）
  let provBusy = false;      // 创建进行中（含 POST 在途）：防重复触发

  // 降级原因兜底文案（设计 §3.5 定稿；后端 degradedReasons[].detail 优先）
  const DEGRADE_TEXT = {
    MCP_UNAVAILABLE: uiText('目标工作空间缺少代码调查所需的 MCP 服务，自动创建失败'),
    MCP_CREATE_FAILED: uiText('代码调查 MCP 自动创建失败'),
    CREDENTIAL_UNAVAILABLE: uiText('缺少 GIT_PAT 凭证：平台未配置共享云效凭证或不可解密'),
    CREDENTIAL_CREATE_FAILED: uiText('GIT_PAT 凭证自动创建失败'),
  };

  const provisionBtn = h('button', { class: 'btn sm', type: 'button' }, icon('rocket', 14), uiText('一键创建起草 Agent'));
  const provHint = h('span', { class: 'hint', style: 'display:block;margin-top:6px;white-space:pre-line' });
  const drafterGuide = h('div', { class: 'hint', style: 'display:none;margin-top:8px;line-height:1.8', 'aria-live': 'polite' });

  function stopProvPoll() {
    if (provPollTimer) { clearTimeout(provPollTimer); provPollTimer = null; }
  }
  /** 本轮创建是否仍有效：轮程序号一致且弹窗仍在文档中（覆盖 m.close 与 closeAllModals 两条关闭路径） */
  function provAlive(seq) {
    return seq === provSeq && m.overlay.isConnected;
  }
  /** 判定 DRAFTER_MISSING 结构化错误（422 + error.code，设计 §4.1；其余 422 不带该 code，走既有 draftFail） */
  function isDrafterMissing(e) {
    return !!(e && e.status === 422 && e.body && e.body.error && e.body.error.code === 'DRAFTER_MISSING');
  }
  // REQ-2026-1563（D1）：maskWsId 已提升为文件顶层全局函数（执行列/队列列/下发面板共用），下方调用点不变
  /** 恢复创建按钮可点（成功/失败共用）；已填字段一律不清空 */
  function provisionBtnIdle() {
    provisionBtn.disabled = false;
    provisionBtn.innerHTML = '';
    provisionBtn.append(icon('rocket', 14), uiText('一键创建起草 Agent'));
  }
  /** DRAFTER_MISSING 引导块：admin 显示一键创建入口；非 admin 仅显示联系管理员引导（无按钮） */
  function showDrafterGuide(errorInfo) {
    stopDraftPoll();
    draftBtnIdle();
    draftHint.textContent = uiText('AI 帮写暂不可用：当前项目工作空间缺少起草 Agent（见下方引导），已填内容已保留。');
    drafterGuide.innerHTML = '';
    drafterGuide.style.display = '';
    drafterGuide.append(h('div', { style: 'color:var(--amber)' },
      uiText("⚠ 当前项目工作空间（{0}）尚无起草 Agent。", maskWsId(errorInfo && errorInfo.workspaceId))));
    if (Auth.isAdmin()) {
      // 创建进行中时保留按钮加载态与进度提示（重渲染只搬移持久元素，不重置状态）
      if (!provBusy) { provisionBtnIdle(); provHint.textContent = ''; }
      drafterGuide.append(h('div', { style: 'margin-top:6px' }, provisionBtn), provHint);
    } else {
      drafterGuide.append(h('div', { style: 'margin-top:6px' },
        uiText('请联系管理员在创建需求弹窗一键创建起草 Agent。')));
    }
  }
  /** 一键创建失败（error 终态 / 404 / 预检 4xx / 网络错误 / 轮询超限）：toast + 引导块保留可重试 */
  function provisionFail(detail) {
    stopProvPoll();
    provBusy = false;
    provisionBtnIdle();
    provHint.textContent = uiText('创建未完成，可重试（将收编既有实例，不会重复创建）；已填内容已保留。');
    toast(uiText("一键创建失败：{0}", detail), 'red');
  }
  /** 一键创建成功（含 adopted 收编）：full/lite 区分告知 + notices 降级提示 + 用保留的想法/图片自动重试一次 AI 帮写 */
  function provisionDone(rec) {
    stopProvPoll();
    provBusy = false;
    provisionBtnIdle();
    // REQ-2026-1030：自动重试条件随 startDraft 输入校验同步放宽——想法或图片至少其一（仅图也可重试）
    // REQ-2026-1441：取值适配富文本控件（纯文本遍历提取 + 内联图计数）
    const hasIdea = !!idea.text().trim() || idea.count() > 0;
    const lite = rec.depth === 'lite';
    // REQ-2026-1560：notices 为 additive 字段（旧后端无该字段 → 空数组，行为与旧版一致）；
    // 非空 = 端点就绪等待超时降级等非致命警告，必须明确告知（不得静默）
    const notices = Array.isArray(rec.notices) ? rec.notices.filter(n => typeof n === 'string' && n.trim()) : [];
    if (lite) {
      // 降级不得静默：toast + 引导块保留能力差异文案与逐条降级原因（自动重试期间持续可见）
      const capText = uiText('已创建基础起草 Agent（无代码调查能力）：草稿将基于想法文本生成，不包含代码现状核实（文件:行号）。');
      toast(capText, 'amber');
      const reasons = (rec.degradedReasons || []).map(r => '· ' + (r.detail || DEGRADE_TEXT[r.code] || r.code));
      drafterGuide.innerHTML = '';
      drafterGuide.style.display = '';
      drafterGuide.append(
        h('div', { style: 'color:var(--amber)' }, '⚠ ' + capText),
        reasons.length ? h('div', { style: 'margin-top:4px;white-space:pre-line' }, uiText("降级原因：\n{0}", reasons.join('\n'))) : null,
        h('div', { style: 'margin-top:4px' }, hasIdea ? uiText('正在自动重试 AI 帮写…') : uiText('请填写想法或添加图片后点「AI 帮写」重试。')));
    } else {
      toast(uiText('已创建完整起草 Agent（含代码调查能力）'), 'green');
      drafterGuide.style.display = 'none';
    }
    // REQ-2026-1560：notices 非空 → amber toast 提示首条 + 引导块逐条展示（与 lite 降级块可共存：追加其后；
    // full + notices 时不再隐藏引导块，清空旧引导内容后展示 notices 块）；
    // 自动重试逻辑不变——剩余端点时间差由起草预检自动同步重试兜底（设计 §3/§4）
    if (notices.length) {
      toast(notices[0], 'amber');
      if (!lite) { drafterGuide.innerHTML = ''; drafterGuide.style.display = ''; }
      drafterGuide.append(h('div', { style: 'margin-top:4px;color:var(--amber);white-space:pre-line' },
        notices.map(n => '⚠ ' + n).join('\n')));
    }
    // 设计定稿：创建闭环后自动重试一次，无需用户手工再点；自动重试失败仍走既有 draftFail（保留字段可重试）；
    // 想法与图片在等待期间均被清空时提示手工重试（REQ-2026-1030：仅图保留也可自动重试）
    if (hasIdea) startDraft();
    else toast(uiText('想法与图片均为空，请填写想法或添加图片后点「AI 帮写」重试'), 'amber');
  }
  /** 轮询创建进度：success 区分告知+自动重试 / error 与 404 失败提示 / running 显示已等待时长与当前步骤 */
  async function pollProvision(seq, provisionId) {
    if (!provAlive(seq)) { stopProvPoll(); return; }
    if (Date.now() - provStartedAt > PROVISION_POLL_LIMIT_MS) {
      provisionFail(uiText('轮询超过 16 分钟仍未完成，请稍后重试（系统将收编既有实例，不会重复创建）'));
      return;
    }
    let rec;
    try {
      rec = (await API.getDrafterProvision(provisionId)).provision;
    } catch (e) {
      // 含 404「创建记录不存在或已过期（服务可能已重启）」与网络错误
      if (provAlive(seq)) provisionFail(e.message);
      return;
    }
    if (!provAlive(seq)) return;
    if (!rec) { provisionFail(uiText('创建状态响应异常，请重试')); return; }
    if (rec.status === 'success') { provisionDone(rec); return; }
    if (rec.status === 'error') { provisionFail((rec.error && rec.error.detail) || uiText('创建失败，请重试')); return; }
    // running：已等待时长 + 当前步骤（steps 中 running 项的 label）
    const step = (rec.steps || []).find(s => s.status === 'running');
    provHint.textContent = uiText("创建中…已等待 {0} 秒{1}", Math.round((Date.now() - provStartedAt) / 1000), (step ? uiText(" · 当前步骤：{0}", step.label) : ''));
    provPollTimer = setTimeout(() => pollProvision(seq, provisionId), PROVISION_POLL_MS);
  }
  /** 点「一键创建起草 Agent」：确认框列资源清单 → POST（202+provisionId）→ 每 3s 轮询 */
  async function startProvision() {
    if (provBusy) return;
    if (!cur) { toast(uiText('请先创建项目'), 'red'); return; }
    const seq = ++provSeq;
    provBusy = true;
    provStartedAt = Date.now();
    provisionBtn.disabled = true;
    provisionBtn.innerHTML = '';
    provisionBtn.append(spinner(), uiText(' 创建中…'));
    provHint.textContent = uiText('正在提交创建请求…');
    let r;
    try {
      r = await API.provisionDrafter(cur.id);
    } catch (e) {
      // 预检类失败（400/401/403/422）无 provisionId；重试 = 重新 POST（收编语义保证安全）
      if (provAlive(seq)) provisionFail(e.message);
      return;
    }
    if (!provAlive(seq)) return; // 弹窗已关闭：创建后台继续跑完，前端不再轮询
    if (r.reused) provHint.textContent = uiText('已有创建进行中，继续跟踪进度…');
    provPollTimer = setTimeout(() => pollProvision(seq, r.provisionId), PROVISION_POLL_MS);
  }
  /** 一键创建确认框（设计 §8.3 定稿文案）：列出将创建/复用的资源清单 + 预告自动降级。
      不用 confirmDlg 直调：其取消/确认均 closeAllModals() 会把创建需求弹窗一并关闭、丢失已填字段
      （违反字段保留契约）；沿用 openMcpSetupModal 先例以 modal() 建堆叠确认框，仅关闭自身 */
  function openProvisionConfirm() {
    const mm = modal({
      title: uiText('一键创建起草 Agent'), width: 520,
      body: h('div', { style: 'font-size:13px;color:var(--ink2);line-height:1.8' },
        h('div', null, uiText('将在当前项目工作空间创建起草 Agent「hd-drafter」（qwenpaw / STANDARD / API_KEY 端点）。')),
        h('div', null, uiText('按需创建或复用：代码调查所需的仓库和环境检查 MCP 服务、GIT_PAT 凭证（复用平台已存云效凭证，不新增明文）。')),
        h('div', { style: 'color:var(--amber)' }, uiText('前置不齐时将自动降级为基础版（无代码调查能力），结果会明确告知。')),
        h('div', null, uiText('部署约需数分钟。确认创建？'))),
      footer: [
        h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
        h('button', { class: 'btn primary', onclick: () => { mm.close(); startProvision(); } },
          icon('rocket', 14), uiText('确认创建')),
      ],
    });
  }
  provisionBtn.addEventListener('click', openProvisionConfirm);
  /* AI 帮写复合块 DOM（自创建弹窗 body 首元素纯搬移；create 路径逐字一致） */
  const el =     // REQ-2026-1441：AI 帮写为复合块（富文本框+按钮+图片行），不用 label.f 包裹——
    // label 的隐式控件会落到首个可标记后代（draftBtn），点击想法框/空白处将被浏览器合成为
    // 「AI 帮写」点击而误触发起草（冒烟实测缺陷）；改用 div.f[role=group] + aria-label 保持分组语义，
    // 想法框自身已有 aria-label 可访问名
    h('div', { class: 'f', role: 'group', 'aria-label': uiText('AI 帮写') },
      h('span', { class: 'fl' }, uiText('AI 帮写')),
      // 想法富文本框（多行文字+内联图片混排）替代单行 input；按钮顶对齐适配多行形态
      // REQ-2026-1605（§6.5）：「取消起草」按钮位于 AI 帮写按钮旁（running 期间显示，终态隐藏）
      h('div', { style: 'display:flex;gap:8px;align-items:flex-start' },
        h('div', { style: 'flex:1;min-width:0' }, idea.el),
        draftBtn,
        draftCancelBtn),
      // REQ-2026-1605（§6.3）：四阶段迷你进度条（AI 帮写按钮下方；running 期间显示，终态隐藏）
      draftPhasesEl,
      // 「选择图片」入口保留（插入目标为想法框光标处）；独立缩略图附件区已收敛移除
      h('div', { style: 'display:flex;gap:8px;align-items:center;margin-top:8px' },
        addImageBtn, imageCount, imageTip),
      imageInput,
      draftHint,
      // REQ-2026-1605（§6.4）：一键重试区（404/轮询超限时显示）
      draftRetryArea,
      drafterGuide,
      overlapArea);
  /** 关闭清理（onClose / _hdOnRemove 同口径）：取消本轮 running 草稿 + 作废异步回调 + 停轮询/一键创建轮询。
      想法框 objectURL 释放由调用方 MutationObserver 经 idea.destroy() 承接（与基线分工一致）。 */
  function destroy() { cancelDraftOnClose(); draftSeq++; stopDraftPoll(); provSeq++; stopProvPoll(); }
  /** 复位按钮态（保留想法内容）：作废本轮异步回调 + 停轮询 + 恢复可点 */
  function reset() { draftSeq++; stopDraftPoll(); provSeq++; stopProvPoll(); draftBtnIdle(); }
  return { el, destroy, reset, idea };
}
