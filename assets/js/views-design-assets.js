/* ============================================================
   视图：需求设计资料（REQ-2026-1512 / DTC-01）
   创建/编辑需求弹窗的可选「设计资料」区 + 需求详情「设计资料」卡片。
   契约：docs/design/2026-12-14-req-2026-1512-design-assets.md §3.3/§5/§6
   —— 限额与类型常量逐字镜像后端（单一事实源在后端，服务端校验为权威）；
   仅已验证位图（png/jpeg/webp）可预览，SVG/HTML/CSS/MD/ZIP 为受控资料：
   永远 attachment 下载，不内联渲染、不执行、不 iframe。
   与既有「想法」贴图（REQ-2026-1441/1507）/AI 帮写（REQ-2026-1030）完全独立：
   不共享控件、不共享粘贴分流、不共享 bodyLimit（设计 §10 零改动声明）。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 限额与类型常量（镜像设计 §3.3，与后端逐字一致） ---------- */
const ASSET_MAX_COUNT = 10;                      // 每清单份数（按资产名计，同名替换不新增份数）
const ASSET_MAX_FILE_BYTES = 20 * 1024 * 1024;   // 单份 20MiB（解码后字节）
const ASSET_MAX_TOTAL_BYTES = 50 * 1024 * 1024;  // 合计 50MiB（各资产当前版本字节之和）
// 扩展名 → 归一 MIME（大小写不敏感；服务端嗅探后落库值为权威，前端仅预检）
const ASSET_EXT_MIME = {
  html: 'text/html', htm: 'text/html', css: 'text/css',
  md: 'text/markdown',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  webp: 'image/webp', svg: 'image/svg+xml', zip: 'application/zip',
};
// 可内联预览 MIME（仅上传时已验证的位图；其余类型永远 attachment 下载）
const ASSET_PREVIEW_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
// 用途标记枚举（缺省 design；.zip 前端默认选「资源包」）
const ASSET_PURPOSES = [
  { value: 'prototype', label: uiText('原型') },
  { value: 'design', label: uiText('设计稿') },
  { value: 'style', label: uiText('样式') },
  { value: 'bundle', label: uiText('资源包') },
];
const ASSET_ACCEPT = '.html,.htm,.css,.md,.png,.jpg,.jpeg,.webp,.svg,.zip';
const ASSET_HINT = uiText('最多 10 份 · 单份 ≤20MiB · 合计 ≤50MiB · 支持 HTML/CSS/MD/PNG/JPEG/WebP/SVG/ZIP');

/** 文件名 → 小写扩展名（无扩展名返回空串） */
function assetExt(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1).toLowerCase() : '';
}
/** 用途枚举值 → 中文标签（未知值防御回落原值） */
function assetPurposeLabel(p) {
  const m = ASSET_PURPOSES.find(x => x.value === p);
  return m ? m.label : String(p || 'design');
}
/** 字节数 → 人类可读（KiB/MiB，一位小数；0 显 0B） */
function fmtAssetSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + 'MiB';
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KiB';
  return n + 'B';
}
/** 文件读成裸 base64（FileReader dataURL 剥前缀，与 AI 帮写 readDraftImages 同范式但完全独立） */
function assetReadBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result || '');
      const data = s.slice(s.indexOf(',') + 1);
      if (!data) reject(new Error(uiText("「{0}」读取失败，请重试", file.name)));
      else resolve(data);
    };
    reader.onerror = () => reject(new Error(uiText("「{0}」读取失败，请重试", file.name)));
    reader.readAsDataURL(file);
  });
}
/** 文件 SHA-256（安全上下文 crypto.subtle 可用时计算，作上传交叉校验；不可用返回 null 省略该键） */
async function assetSha256(file) {
  try {
    if (!(window.crypto && crypto.subtle && window.isSecureContext)) return null;
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return null; }
}

/* ==================== 弹窗「设计资料」区组件（创建/编辑复用，设计 §6.1/§6.2） ==================== */

/** 可选「设计资料」区。
 *  opts: {
 *    mode: 'create'|'edit',
 *    projectId,                       当前项目 id
 *    requirementId,                   edit 模式：需求 localId（绑定/拉取详情用）
 *    assets,                          edit 模式详情 DTO 的 assets：对象=已有 bound 集（预填 current）；
 *                                     null=无资料；undefined=调用方未携带（组件自行拉详情补齐）
 *    disabled: { reason }|null        edit 锁定（reqEditLock 不可编辑）时整区禁用并展示原因
 *  }
 *  返回 { el, hasPending, assetSetId, uploadedCount, stagedChanged, boundEstablished, destroy }：
 *    hasPending()      存在待上传/上传中/失败行（创建/保存守卫）
 *    assetSetId()      有已上传资产时返回 setId，否则 null（0 份不传 assetSetId）
 *    uploadedCount()   已上传（done）行数
 *    stagedChanged()   edit 模式：打开时 staged.changed 或本次会话发生过变更（保存后提示固定版本用）
 *    doneAssets()      已上传（done）行快照 [{assetId,name,purpose,version,mime,size}]（只读加法，
 *                      REQ-2026-1515 验收场景基准选择器数据源；既有调用方零感知）
 *    destroy()         释放 File 引用与内部状态（弹窗关闭/移除时调用，幂等）
 *  行为：惰性建集（首个文件选择时 POST design-asset-sets）→ 逐份串行上传；
 *  前端预检镜像后端限额/类型口径（toast 中文同口径），服务端仍是权威；
 *  同名替换=重传新版本；失败行原位重试（服务端同 SHA 去重，不重复关联）；
 *  取消/关闭弹窗弃用 draft set（不调删除、不创建需求），服务端 TTL 清理。 */
function designAssetsZone(opts) {
  opts = opts || {};
  const mode = opts.mode === 'edit' ? 'edit' : 'create';
  const projectId = opts.projectId;
  const requirementId = opts.requirementId || null;
  const disabled = opts.disabled || null;

  let setId = null;            // 资料集 id（惰性创建或 edit 预填 bound 集）
  let boundSet = false;        // edit 模式：集已绑定需求（bound 集上传/删除走服务端 editLock/tombstone 语义）
  let editNoSet = false;       // edit 模式：需求无 bound 集——后端绑定仅走创建时 assetSetId（设计 §5.4），
                               // 编辑不支持首次添加：禁用选择并明示原因（与后端已实现契约对齐，见 MR 说明）
  let rows = [];               // 文件行（DOM 之外唯一状态源；渲染整体重建）
  let rowSeq = 0;
  let queueRunning = false;    // 串行上传队列运行中
  let destroyed = false;
  let staged = false;          // edit 模式本次会话是否发生过变更
  let loadHint = '';           // edit 预填拉取失败提示

  /* ---------- DOM 骨架（div.f[role=group]，不用 label.f 包裹——避免 REQ-2026-1441 记载的隐式控件误触） ---------- */
  const fileInput = h('input', { type: 'file', accept: ASSET_ACCEPT, multiple: '',
    tabindex: '-1', 'aria-hidden': 'true', style: 'display:none' });
  const pickBtn = h('button', { class: 'btn sm', type: 'button', disabled: disabled ? true : null },
    icon('hd-folder', 16), uiText('选择文件'));
  const usage = h('span', { class: 'hint', style: 'flex:none' }, uiText("0/{0} 份", ASSET_MAX_COUNT));
  const rowsHost = h('div', { 'aria-live': 'polite' });
  const lockHint = disabled
    ? h('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' }, disabled.reason)
    : null;
  const el = h('div', { class: 'f', role: 'group', 'aria-label': uiText('设计资料') },
    h('span', { class: 'fl' }, uiText('设计资料（可选）')),
    h('div', { style: 'display:flex;gap:8px;align-items:center' }, pickBtn, usage),
    h('div', { class: 'hint', style: 'margin-top:5px' }, ASSET_HINT),
    rowsHost,
    fileInput,
    lockHint);

  const liveRows = () => rows.filter(r => !r.removed);
  /** 行字节数：已上传取服务端落库 size；未上传取本地 File.size（预检/用量同口径） */
  const rowBytes = r => (r.status === 'done' ? (r.size || 0) : (r.file ? r.file.size : 0));

  /* ---------- 渲染 ---------- */
  function statusChip(r) {
    if (r.status === 'uploading') return h('span', { style: 'display:inline-flex;align-items:center;gap:5px' }, spinner(), badge(uiText('上传中'), 'cyan'));
    if (r.status === 'done') return badge(uiText("已上传 v{0}", r.version), 'green');
    if (r.status === 'failed') {
      const b = badge(uiText('失败'), 'red');
      b.title = r.error || uiText('上传失败');
      return b;
    }
    return badge(uiText('待上传'), 'gray');
  }
  function renderRows() {
    const list = liveRows();
    const doneBytes = list.filter(r => r.status === 'done').reduce((s, r) => s + (r.size || 0), 0);
    usage.textContent = uiText("{0}/{1} 份 · 已上传 {2}/50MiB", list.length, ASSET_MAX_COUNT, fmtAssetSize(doneBytes));
    pickBtn.disabled = !!disabled || destroyed || editNoSet || list.length >= ASSET_MAX_COUNT;
    pickBtn.title = editNoSet ? uiText('该需求创建时未上传设计资料，编辑暂不支持首次添加')
      : list.length >= ASSET_MAX_COUNT ? uiText('已达 10 份上限，删除后可继续添加') : uiText('选择本地文件（可多选）');
    rowsHost.replaceChildren();
    if (editNoSet) rowsHost.append(h('div', { class: 'hint', style: 'margin-top:6px' },
      uiText('该需求创建时未上传设计资料；设计资料在创建需求时绑定，编辑暂不支持首次添加。')));
    if (loadHint) rowsHost.append(h('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' }, loadHint));
    list.forEach(r => {
      const purposeSel = select({
        options: ASSET_PURPOSES, value: r.purpose,
        disabled: disabled ? true : null,
        onChange: v => changePurpose(r, v),
      });
      purposeSel.setAttribute('aria-label', uiText("「{0}」的用途标记", r.name));
      const delBtn = h('button', { class: 'btn sm', type: 'button', title: uiText('删除该文件'),
        disabled: disabled ? true : null, onclick: () => removeRow(r) }, icon('hd-trash', 16), uiText('删除'));
      rowsHost.append(h('div', { class: 'da-row' },
        h('span', { class: 'da-name', title: r.name }, r.name),
        h('span', { class: 'da-size mono' }, fmtAssetSize(rowBytes(r))),
        purposeSel,
        statusChip(r),
        r.status === 'failed' && h('button', { class: 'btn sm', type: 'button', title: uiText('重试上传该文件（同内容重传服务端去重，不重复关联）'),
          onclick: () => { r.status = 'pending'; r.error = null; renderRows(); enqueueUpload(); } }, icon('refresh', 13), uiText('重试')),
        delBtn,
        r.status === 'failed' && r.error ? h('span', { class: 'da-err', title: r.error }, r.error) : null));
    });
  }

  /* ---------- 文件选择与前端预检（镜像后端 §5.2 校验口径，服务端仍是权威） ---------- */
  function addFiles(files) {
    if (destroyed || disabled || editNoSet || !files.length) return;
    // 逐份模拟份数/合计增量（同名替换不新增份数、合计按差额重算），违反即中文 toast 且不入选
    let simCount = liveRows().length;
    let simTotal = liveRows().reduce((s, r) => s + rowBytes(r), 0);
    let added = false;
    for (const file of files) {
      const name = file.name;
      if (!ASSET_EXT_MIME[assetExt(name)]) {
        toast(uiText("「{0}」类型不支持（仅 HTML/CSS/MD/PNG/JPEG/WebP/SVG/ZIP）", name), 'red'); continue;
      }
      if (!file.size) { toast(uiText("「{0}」为空文件，不能上传", name), 'red'); continue; }
      if (file.size > ASSET_MAX_FILE_BYTES) {
        toast(uiText("「{0}」超出单份大小限制（单份 ≤20MiB，实际 {1}）", name, fmtAssetSize(file.size)), 'red'); continue;
      }
      const existing = liveRows().find(r => r.name === name);
      if (!existing && simCount + 1 > ASSET_MAX_COUNT) {
        toast(uiText("设计资料最多 10 份（当前已选 {0} 份），请先删除后再添加", simCount), 'red'); continue;
      }
      const newTotal = simTotal - (existing ? rowBytes(existing) : 0) + file.size;
      if (newTotal > ASSET_MAX_TOTAL_BYTES) {
        toast(uiText("「{0}」超出合计大小限制（合计 ≤50MiB，加入后将达 {1}）", name, fmtAssetSize(newTotal)), 'red'); continue;
      }
      if (existing) {
        // 同名替换：原位重传为新版本（保留行位置；上传成功后行刷新 vN）
        existing.file = file; existing.status = 'pending'; existing.error = null;
      } else {
        simCount += 1;
        rows.push({ key: ++rowSeq, name, purpose: assetExt(name) === 'zip' ? 'bundle' : 'design',
          file, status: 'pending', assetId: null, version: 0, size: 0, sha256: null, mime: null, error: null, removed: false });
      }
      simTotal = newTotal;
      added = true;
    }
    if (added) { renderRows(); enqueueUpload(); }
  }
  fileInput.addEventListener('change', () => {
    addFiles(Array.from(fileInput.files || []));
    fileInput.value = ''; // 复位：允许再次选择同一文件（同名替换/失败重选）
  });
  pickBtn.addEventListener('click', () => fileInput.click());

  /* ---------- 串行上传队列（内存友好：逐份读 base64 → 上传 → 下一份） ---------- */
  function enqueueUpload() {
    if (queueRunning || destroyed) return;
    const next = liveRows().find(r => r.status === 'pending');
    if (!next) return;
    queueRunning = true;
    uploadRow(next).then(() => {
      queueRunning = false;
      if (!destroyed) { renderRows(); enqueueUpload(); }
    });
  }
  async function uploadRow(row) {
    row.status = 'uploading'; row.error = null;
    renderRows();
    try {
      if (!setId) {
        // 惰性建集（设计 §5.1）：draft 集，创建需求时随 assetSetId 一次性绑定（§5.4）；
        // edit 模式仅在已有 bound 集时上传（editNoSet 已禁用首次添加），不会走到建集分支
        const r = await API.createDesignAssetSet(projectId);
        setId = r.set.id;
        if (r.set.state === 'bound') boundSet = true;
        if (destroyed || row.removed) return;
      }
      const contentBase64 = await assetReadBase64(row.file);
      const sha256 = await assetSha256(row.file); // 安全上下文可用时交叉校验；不可用省略（服务端始终自算）
      const r = await API.uploadDesignAsset(setId, {
        name: row.name, purpose: row.purpose, contentBase64,
        ...(sha256 ? { sha256 } : {}),
      });
      if (destroyed || row.removed) {
        // 上传在途时行已被删除：best-effort 清理服务端刚落的资产，不留孤儿
        if (r.asset && r.asset.id) API.deleteDesignAsset(setId, r.asset.id).catch(() => {});
        return;
      }
      row.status = 'done';
      row.assetId = r.asset.id; row.version = r.asset.version;
      row.size = r.asset.size; row.sha256 = r.asset.sha256; row.mime = r.asset.mime;
      staged = true;
      if (r.replaced) toast(uiText("「{0}」已同名替换为新版本 v{1}", row.name, r.asset.version), 'green');
    } catch (e) {
      if (destroyed || row.removed) return;
      row.status = 'failed';
      row.error = e.message || uiText('上传失败');
      // 建集失败：其余待上传行一并标记失败（同一原因），避免逐份重复撞同一错误
      if (!setId) {
        liveRows().forEach(r => {
          if (r.status === 'pending') { r.status = 'failed'; r.error = e.message || uiText('上传失败'); }
        });
      }
    }
    renderRows();
  }

  /* ---------- 用途标记 / 删除 ---------- */
  async function changePurpose(row, value) {
    const old = row.purpose;
    row.purpose = value;
    if (row.status === 'done' && row.assetId && setId) {
      try {
        await API.patchDesignAssetPurpose(setId, row.assetId, value);
        staged = true;
      } catch (e) {
        row.purpose = old; // 失败回滚选择态
        toast(uiText("用途标记修改失败：{0}", e.message), 'red');
      }
    }
    renderRows();
  }
  async function removeRow(row) {
    if (disabled || destroyed) return;
    if (row.status === 'uploading') {
      // 在途行：本地移除并标记，上传回调负责 best-effort 清理服务端资产
      row.removed = true;
      rows = rows.filter(r => r !== row);
      renderRows();
      return;
    }
    if (row.status === 'done' && row.assetId && setId) {
      try {
        await API.deleteDesignAsset(setId, row.assetId); // draft 硬删 / bound tombstone（服务端语义）
        staged = true;
      } catch (e) {
        toast(uiText("删除失败：{0}", e.message), 'red');
        return; // 删除失败保留行，不造成本地/服务端不一致
      }
    }
    rows = rows.filter(r => r !== row);
    renderRows();
  }

  /* ---------- edit 模式预填（assets.current 未删除行；未携带时自行拉详情） ---------- */
  function prefill(assets) {
    if (destroyed) return;
    if (assets && assets.setId) {
      setId = assets.setId;
      boundSet = true;
      staged = !!(assets.staged && assets.staged.changed);
      rows = (assets.current || []).filter(a => !a.deleted).map(a => ({
        key: ++rowSeq, name: a.name, purpose: a.purpose || 'design', file: null,
        status: 'done', assetId: a.assetId, version: a.version, size: a.size,
        sha256: a.sha256 || null, mime: null, error: null, removed: false,
      }));
    } else if (mode === 'edit') {
      editNoSet = true; // 无 bound 集：编辑不支持首次添加（后端绑定仅走创建，设计 §5.4）
    }
    renderRows();
  }
  if (mode === 'edit') {
    if (opts.assets === undefined && requirementId) {
      // 列表「修改」入口未携带详情 DTO：自行拉取补齐（失败仅提示，不阻塞五字段编辑）
      API.getRequirement(requirementId)
        .then(d => { if (!destroyed) { loadHint = ''; prefill(d && d.assets); } })
        .catch(() => { if (!destroyed) { loadHint = uiText('设计资料预填加载失败，可关闭弹窗后重试'); renderRows(); } });
    } else {
      prefill(opts.assets || null);
    }
  }
  renderRows();

  return {
    el,
    hasPending: () => liveRows().some(r => r.status !== 'done'),
    assetSetId: () => (setId && liveRows().some(r => r.status === 'done')) ? setId : null,
    uploadedCount: () => liveRows().filter(r => r.status === 'done').length,
    stagedChanged: () => staged,
    // REQ-2026-1515（设计 §9.4）：只读加法——验收场景基准选择器需列「bound 集内位图及版本」，
    // 创建时资料集尚未绑定且无集内资产列举端点，已上传行是唯一前端数据源；返回快照副本，既有行为零变化
    doneAssets: () => liveRows().filter(r => r.status === 'done' && r.assetId)
      .map(r => ({ assetId: r.assetId, name: r.name, purpose: r.purpose, version: r.version, mime: r.mime, size: r.size })),
    destroy() {
      if (destroyed) return;
      destroyed = true;
      rows.forEach(r => { r.file = null; }); // 释放本地 File 引用（base64 不持久、不落盘）
      rows = [];
    },
  };
}

/* ==================== 需求详情「设计资料」卡片（设计 §6.3） ==================== */

/** SHA-256 芯片：展示前 12 位，点击复制全值（copyChip 展示全值不符合「前 12 位」规格，故定制） */
function assetShaChip(sha) {
  const full = String(sha || '');
  return h('span', {
    class: 'mono', title: uiText("点击复制完整 SHA-256：{0}", full),
    style: 'display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--ink2);font-size:12px',
    onclick: () => copyText(full).then(ok => toast(ok ? uiText('已复制完整 SHA-256') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')),
  }, full.slice(0, 12) + '…', icon('copy', 13));
}

/** 下载（全部类型，永远 attachment；fetch Bearer → blob → 临时 <a download>，无公开永久链接） */
async function downloadDesignAsset(req, item) {
  try {
    const blob = await API.fetchDesignAssetContent(req.id, item.assetId, { version: item.version, disposition: 'attachment' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: item.fileName || item.name });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  } catch (e) { toast(uiText("下载失败：{0}", e.message), 'red'); }
}

/** 预览（仅已验证位图 png/jpeg/webp；fetch Bearer → blob → objectURL → <img>，关闭即 revoke）。
    SVG/HTML/CSS/ZIP 无预览入口——受控资料永远 attachment 下载，不内联渲染/执行（设计 D6/§9.4） */
async function openDesignAssetPreview(req, item) {
  let url;
  try {
    const blob = await API.fetchDesignAssetContent(req.id, item.assetId, { version: item.version, disposition: 'inline' });
    url = URL.createObjectURL(blob);
  } catch (e) { toast(uiText("预览失败：{0}", e.message), 'red'); return; }
  const mm = modal({
    title: uiText("预览 · {0}（v{1}）", item.name, item.version), width: 720,
    body: h('div', { style: 'text-align:center' },
      h('img', { src: url, alt: uiText("{0} 预览", item.name), style: 'max-width:100%;max-height:60vh;border-radius:8px' })),
    footer: [h('button', { class: 'btn', onclick: () => mm.close() }, uiText('关闭'))],
    onClose: () => URL.revokeObjectURL(url),
  });
  // 视图切换走 closeAllModals 不触发 onClose：观察弹窗移除兜底 revoke（同创建弹窗 imageCleanupObserver 范式）
  const ob = new MutationObserver(() => {
    if (!mm.overlay.isConnected) { URL.revokeObjectURL(url); ob.disconnect(); }
  });
  ob.observe(document.getElementById('modal-root'), { childList: true });
}

/** 单文件读取状态徽标（unread/read/failed + 服务端复算的哈希/版本校验标记） */
function assetReadBadge(it) {
  if (it.status === 'failed') {
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      badge(uiText('读取失败'), 'red'),
      it.reason ? h('span', { class: 'da-err', style: 'flex-basis:auto;max-width:340px', title: it.reason }, it.reason) : null);
  }
  if (it.status === 'read') {
    const marks = [];
    if (it.sha256Match === false) {
      marks.push(h('span', { style: 'color:var(--red);font-size:12px', title: uiText('服务端复算：实际内容哈希与清单 SHA-256 不符') }, uiText('哈希不符 ✗')));
    }
    if (it.versionMatch === false) {
      marks.push(h('span', { style: 'color:var(--amber);font-size:12px', title: uiText('TL 回传版本与清单版本不符') }, uiText('版本不符')));
    }
    if (it.sha256Match !== false && it.versionMatch !== false) {
      marks.push(h('span', { style: 'color:var(--green);font-size:12px' }, uiText('校验一致 ✓')));
    }
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      badge(uiText("已读取 · {0}", fmtReqTime(it.readAt)), 'green'), ...marks);
  }
  return badge(uiText('未读取'), 'gray');
}

/** 实际读取情况渲染（按团队执行逐块；初始渲染与轮询原地刷新共用，纯文本渲染禁 innerHTML） */
function renderAssetReads(assets) {
  const reads = (assets && assets.reads) || [];
  if (!reads.length) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无团队派发记录；派发后此处展示各文件的实际读取情况。'));
  }
  return h('div', null,
    h('div', { class: 'hint', style: 'margin-bottom:6px' }, uiText('发送成功 ≠ 读取成功；读取状态以 TL 实际读取回传为准。')),
    reads.map(rd => h('div', { class: 'da-read-block' },
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px' },
        badge(uiText('团队执行'), 'purple'),
        copyChip(rd.taskId),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("第 {0} 次", rd.attempt)),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("发送于 {0}", fmtReqTime(rd.sentAt))),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("清单 v{0}", rd.manifestVersion))),
      (rd.items || []).map(it => h('div', { class: 'da-read-row' },
        h('span', { class: 'da-name', title: it.name }, it.name),
        h('span', { class: 'dim mono', style: 'font-size:11.5px;flex:none' }, 'v' + it.version),
        assetReadBadge(it),
        it.evidence
          ? h('details', { style: 'flex-basis:100%' },
              h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' }, uiText('读取证据')),
              h('div', { class: 'da-evidence' }, it.evidence))
          : null)))));
}

/** 需求详情「设计资料」面板：仅 assets != null 时渲染（无资料需求详情页零变化，设计 §10.1）。
    已保存资料以 manifest.items 为准；未保存变更提示（review 且 staged.changed）；
    读取情况宿主 #req-asset-reads 由既有 team-task 轮询节奏原地刷新（不新增定时器）。 */
function designAssetsDetailPanel(req, assets) {
  if (!assets) return null;
  const mf = assets.manifest || {};
  const items = assets.items || [];
  const staged = assets.staged;
  const stagedBar = (staged && staged.changed && req.status === 'review')
    ? h('div', { style: 'color:var(--amber);font-size:12.5px;line-height:1.6;padding:8px 10px;border:1px solid rgba(233,181,76,.28);border-radius:8px;background:rgba(233,181,76,.09);margin-bottom:10px' },
        uiText("有未保存的资料变更（新增 {0} / 替换 {1} / 删除 {2}），保存需求后固定为新清单版本", ((staged.added || []).join(HDLocale.listSeparator) || uiText('无')), ((staged.replaced || []).join(HDLocale.listSeparator) || uiText('无')), ((staged.removed || []).join(HDLocale.listSeparator) || uiText('无'))))
    : null;
  return panel({
    title: uiText('设计资料'), class: 'mt',
    sub: uiText("清单 v{0} · {1} 份 · 合计 {2} · 固定于 {3} by {4}", (mf.version || 1), items.length, fmtAssetSize(mf.totalBytes), fmtReqTime(mf.pinnedAt), (mf.pinnedBy || '—')),
    body: [
      stagedBar,
      table({
        cols: [
          { label: uiText('名称') }, { label: uiText('用途'), w: '64px' }, { label: uiText('版本'), w: '52px' },
          { label: uiText('大小'), w: '76px' }, { label: 'SHA-256', w: '120px' },
          { label: uiText('上传人'), w: '80px' }, { label: uiText('上传时间'), w: '128px' }, { label: uiText('操作'), w: '110px' },
        ],
        rows: items,
        empty: uiText('清单为空'),
        render: it => [
          h('span', { class: 'da-name', style: 'max-width:180px', title: it.fileName || it.name }, it.name),
          badge(assetPurposeLabel(it.purpose), it.purpose === 'prototype' ? 'cyan' : it.purpose === 'bundle' ? 'purple' : 'gray'),
          h('span', { class: 'mono', style: 'font-size:12px' }, 'v' + it.version),
          h('span', { class: 'mono', style: 'font-size:12px' }, fmtAssetSize(it.size)),
          assetShaChip(it.sha256),
          h('span', { style: 'font-size:12.5px' }, it.uploadedBy || '—'),
          h('span', { class: 'mono', style: 'font-size:11.5px' }, fmtReqTime(it.uploadedAt)),
          h('span', { style: 'display:inline-flex;gap:6px' },
            h('button', { class: 'btn sm', type: 'button', title: uiText('下载该版本文件（受控资料，attachment）'),
              onclick: () => downloadDesignAsset(req, it) }, icon('hd-download', 16), uiText('下载')),
            ASSET_PREVIEW_MIMES.indexOf(it.mime) >= 0
              ? h('button', { class: 'btn sm', type: 'button', title: uiText('预览已验证位图'),
                  onclick: () => openDesignAssetPreview(req, it) }, icon('hd-eye', 16), uiText('预览'))
              : null),
        ],
      }),
      h('div', { class: 'hint', style: 'margin-top:8px' },
        uiText('SVG/HTML/CSS/ZIP 为受控资料，仅下载，不内联渲染；预览仅限已验证位图（PNG/JPEG/WebP）。')),
      h('div', { style: 'margin-top:12px;font-size:13px;color:var(--ink2);font-weight:500' }, uiText('实际读取情况')),
      h('div', { id: 'req-asset-reads' }, renderAssetReads(assets)),
    ],
  });
}