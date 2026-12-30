/* ============================================================
   视图：项目级设计规范（REQ-2026-1513 / DTC-02）
   配置产线「设计规范」TAB + 创建/编辑需求「使用设计规范」区 + 需求详情「设计规范」卡片。
   契约：docs/design/2026-12-14-req-2026-1513-design-system.md §3.3/§5/§8
   —— 限额常量逐字镜像后端（单一事实源在后端，服务端校验为权威）；
   与 DTC-01 设计资料（views-design-assets.js）完全独立：控件/base64 读取/下载预览通道各自实现，
   既有想法贴图/AI 帮写/DTC-01 资料区零改动（设计 §10 零改动声明）。
   安全口径：忽略项原因/读取证据/回执摘录一律纯文本渲染（禁 innerHTML）；
   仅已验证位图（png/jpeg/webp）可内联预览，CSS/JSON/HTML/SVG/字体永远 attachment 下载。
   ============================================================ */

window.Views = window.Views || {};

/* ---------- 限额与类型常量（镜像设计 §3.3，与后端逐字一致） ---------- */
const DS_MAX_ZIP_BYTES = 20 * 1024 * 1024;        // 压缩包 20MiB（解码后字节；前端仅预检包大小）
const DS_MAX_FILE_COUNT = 200;                    // 包内文件条目上限（服务端权威）
const DS_MAX_EXPANDED_BYTES = 80 * 1024 * 1024;   // 展开后合计 80MiB（服务端权威）
const DS_VERSION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/; // 版本号形态（S4）
const DS_HINT = uiText('最多 200 个文件 · 展开后合计 ≤80MiB · 压缩包 ≤20MiB · 至少一份有效 CSS/JSON 令牌文件');
// 可用文件类型徽标（kind → 中文标签/色调；白名单外为忽略项，不入此表）
const DS_KIND_META = {
  style: { label: uiText('样式'), tone: 'cyan' },
  token: { label: uiText('令牌'), tone: 'purple' },
  doc:   { label: uiText('文档'), tone: 'blue' },
  icon:  { label: uiText('图标'), tone: 'green' },
  font:  { label: uiText('字体'), tone: 'amber' },
};
// 可内联预览扩展名（仅 kind=icon 的已验证位图；SVG/ICO 仅下载，设计 §5.6）
const DS_PREVIEW_EXTS = ['png', 'jpg', 'jpeg', 'webp'];
// 审计事件类型 → 中文标签
const DS_EVENT_KIND_LABEL = {
  created: uiText('创建规范'), version_uploaded: uiText('上传版本'), default_changed: uiText('设默认'),
  state_changed: uiText('状态变更'), meta_changed: uiText('改信息'),
};

/** 文件名 → 小写扩展名（无扩展名返回空串） */
function dsExt(name) {
  const s = String(name || '');
  const i = s.lastIndexOf('.');
  return i > 0 ? s.slice(i + 1).toLowerCase() : '';
}
/** 字节数 → 人类可读（KiB/MiB，一位小数；0 显 0B） */
function fmtDsSize(bytes) {
  const n = Number(bytes) || 0;
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + 'MiB';
  if (n >= 1024) return (n / 1024).toFixed(1) + 'KiB';
  return n + 'B';
}
/** 文件读成裸 base64（FileReader dataURL 剥前缀；与 DTC-01 assetReadBase64 同范式但完全独立） */
function dsReadBase64(file) {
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
async function dsSha256(file) {
  try {
    if (!(window.crypto && crypto.subtle && window.isSecureContext)) return null;
    const buf = await file.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', buf);
    return Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
  } catch (e) { return null; }
}
/** SHA-256 芯片：展示前 12 位，点击复制全值（同 DTC-01 assetShaChip 口径但独立实现） */
function dsShaChip(sha) {
  const full = String(sha || '');
  return h('span', {
    class: 'mono', title: uiText("点击复制完整 SHA-256：{0}", full),
    style: 'display:inline-flex;align-items:center;gap:5px;cursor:pointer;color:var(--ink2);font-size:12px',
    onclick: () => copyText(full).then(ok => toast(ok ? uiText('已复制完整 SHA-256') : uiText('复制失败，请手动复制'), ok ? 'green' : 'red')),
  }, full ? full.slice(0, 12) + '…' : '—', icon('copy', 13));
}
/** 可用文件类型徽标（未知 kind 防御回落原值） */
function dsKindBadge(kind) {
  const m = DS_KIND_META[kind];
  return badge(m ? m.label : String(kind || uiText('未知')), m ? m.tone : 'gray');
}
/** blob → 临时 <a download>（无公开永久链接；用毕 revoke） */
function dsSaveBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const a = h('a', { href: url, download: fileName });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/* ==================== 校验结果 / 上传错误展示（设计 §8.1） ==================== */

/** 校验结果面板：可用文件表 + 忽略项及原因（inventory 持久可回看；纯文本渲染禁 innerHTML） */
function dsValidationResult(inv, label) {
  inv = inv || {};
  const files = inv.files || [];
  const ignored = inv.ignored || [];
  const stats = inv.stats || {};
  return h('div', null,
    h('h4', { class: 'fm-sec' }, uiText("校验结果{0}", (label ? ' · ' + label : ''))),
    h('div', { class: 'hint', style: 'margin-bottom:6px' },
      uiText("可用文件 {0} 份 · 忽略项 {1} 项 · 展开合计 {2}", files.length, ignored.length, fmtDsSize(stats.totalExpandedBytes))),
    h('div', { class: 'ds-tbl-wrap ds-files' }, table({
      cols: [{ label: uiText('路径') }, { label: uiText('类型'), w: '56px' }, { label: uiText('大小'), w: '70px' }, { label: 'SHA-256', w: '110px' }],
      rows: files, empty: uiText('无可用文件'),
      render: f => [
        h('span', { class: 'da-name', style: 'max-width:200px', title: f.path }, f.path),
        dsKindBadge(f.kind),
        h('span', { class: 'mono', style: 'font-size:12px' }, fmtDsSize(f.size)),
        dsShaChip(f.sha256),
      ],
    })),
    ignored.length
      ? h('div', { style: 'margin-top:8px' },
          h('div', { class: 'hint', style: 'margin-bottom:4px' }, uiText('忽略项（不派发、不预览、永不执行）：')),
          h('div', { class: 'ds-tbl-wrap ds-files' }, table({
            cols: [{ label: uiText('路径') }, { label: uiText('原因') }],
            rows: ignored, empty: uiText('无'),
            render: it => [
              h('span', { class: 'da-name', style: 'max-width:180px', title: it.path }, it.path),
              h('span', { style: 'font-size:12px', title: it.reason }, it.reason),
            ],
          })))
      : h('div', { class: 'hint', style: 'margin-top:6px' }, uiText('无忽略项')));
}

/** 上传失败结构化展示（400 error.code/entries ≤20 条 + 总数；422 detail 直显；保留 File 可重试） */
function dsUploadErrorBlock(err) {
  const body = err && err.body;
  const e = body && body.error;
  const entries = (e && e.entries) || [];
  return h('div', {
    style: 'border:1px solid rgba(237,106,111,.35);background:rgba(237,106,111,.07);border-radius:8px;padding:10px 12px;margin-top:10px',
  },
    h('div', { style: 'color:var(--red);font-size:13px;font-weight:600' }, uiText("上传失败：{0}", ((err && err.message) || uiText('未知错误')))),
    e && e.code ? h('div', { class: 'hint mono', style: 'margin-top:2px' }, uiText("错误码：{0}", e.code)) : null,
    e && e.code === 'DS_VERSION_DUPLICATE'
      ? h('div', { class: 'hint', style: 'margin-top:4px' }, uiText('该版本号已上传成功，可在下方版本历史查看，或更换版本号后重新上传（已选文件保留，可直接重试）。'))
      : null,
    entries.length
      ? h('div', { class: 'ds-tbl-wrap', style: 'margin-top:6px' }, table({
          cols: [{ label: uiText('条目') }, { label: uiText('原因') }],
          rows: entries, empty: uiText('无'),
          render: it => [
            h('span', { class: 'da-name', style: 'max-width:180px', title: it.path }, it.path),
            h('span', { style: 'font-size:12px' }, it.reason),
          ],
        }))
      : null,
    e && Number(e.entryTotal) > entries.length
      ? h('div', { class: 'hint', style: 'margin-top:4px' }, uiText("共 {0} 处问题条目（以上展示前 {1} 条）", e.entryTotal, entries.length))
      : null);
}

/* ==================== 配置产线「设计规范」TAB（设计 §8.1） ==================== */

/** 配置产线弹窗第 5 TAB 内容。TAB 内操作即时生效（独立端点），不随弹窗 footer「保存」按钮
 *  （footer 仍只保存数据源绑定）。入口为 manager 级；非 manager 打开时本面板只读
 *  （上传/设默认/停用/改信息隐藏，后端 403 为最终权威）。
 *  返回 DOM 元素（异步加载自渲染；弹窗移除后异步回调经 isConnected 守卫自然作废）。 */
function designSystemSettingsPanel(proj) {
  const canManage = canManageProject(proj);
  const form = { name: '', sysDesc: '', label: '', verDesc: '' }; // 输入态（重渲染不丢已填值）
  let pickedFile = null;      // 已选 ZIP（失败保留可重试）
  let uploading = false;
  let loading = true;
  let loadError = '';
  let system = null;
  let versions = [];
  let events = [];
  let validation = null;      // 当前展示的校验结果 { label, inventory }（最近上传或点选历史版本）
  let uploadErr = null;       // 最近一次上传失败（结构化展示）

  const host = h('div', null);
  const root = h('div', null,
    h('div', { class: 'hint', style: 'margin-bottom:10px' },
      uiText('本页操作（上传 / 设默认 / 停用 / 改信息）立即生效，不随下方「保存」按钮；「保存」仍只保存数据源绑定。')),
    host);

  /* ---------- 数据加载（核心 system+versions 失败可重试；审计 events 失败不阻塞面板） ---------- */
  async function reload() {
    loading = true; render();
    try {
      const [sysR, verR] = await Promise.all([
        API.getDesignSystem(proj.id),
        API.listDesignSystemVersions(proj.id),
      ]);
      if (!root.isConnected) return;
      system = sysR.system || null;
      versions = verR.versions || [];
      loadError = '';
      try {
        const evR = await API.listDesignSystemEvents(proj.id);
        if (root.isConnected) events = evR.events || [];
      } catch (e) { if (root.isConnected) events = []; }
    } catch (e) {
      if (!root.isConnected) return;
      loadError = e.message || uiText('加载失败');
    }
    loading = false; uploading = false; render();
  }

  /* ---------- 管理动作（PATCH 即时生效 + 审计留痕；确认框用堆叠 modal，不用 confirmDlg——
     其 closeAllModals 会把配置产线弹窗一并关闭，同 openProvisionConfirm 先例） ---------- */
  async function patchAction(body, okText) {
    try {
      await API.patchDesignSystem(proj.id, body);
      toast(okText, 'green');
      await reload();
    } catch (e) { toast(uiText("操作失败：{0}", e.message), 'red'); }
  }
  function confirmSetDefault(v) {
    const mm = modal({
      title: uiText('设为默认版本'), width: 440,
      body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
        uiText("将 {0} 设为本项目设计规范默认版本？仅影响后续新需求选择，已锁定需求不变。", v.versionLabel)),
      footer: [
        h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
        h('button', { class: 'btn primary', onclick: () => { mm.close(); patchAction({ defaultVersionId: v.id }, uiText("默认版本已切换为 {0}（仅影响后续新需求）", v.versionLabel)); } }, uiText('确认设为默认')),
      ],
    });
  }
  function confirmToggleState() {
    const disabling = system.state === 'active';
    const mm = modal({
      title: disabling ? uiText('停用设计规范') : uiText('启用设计规范'), width: 440,
      body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
        disabling
          ? uiText('停用后新需求不能再选择该规范；已锁定需求不受影响，可随时重新启用。')
          : uiText("启用后新需求可重新选择该规范（默认版本 {0}）。", (system.defaultVersionLabel || '—'))),
      footer: [
        h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
        h('button', { class: 'btn ' + (disabling ? 'danger' : 'primary'), onclick: () => { mm.close(); patchAction({ state: disabling ? 'disabled' : 'active' }, disabling ? uiText('设计规范已停用（已锁定需求不受影响）') : uiText('设计规范已启用')); } },
          disabling ? uiText('确认停用') : uiText('确认启用')),
      ],
    });
  }
  function openMetaEdit() {
    const nameIn = input({ value: system.name, placeholder: uiText('规范名称（≤100 字符）') });
    nameIn.setAttribute('maxlength', '100');
    const descIn = input({ value: system.description || '', placeholder: uiText('规范说明（≤2000 字符）') });
    descIn.setAttribute('maxlength', '2000');
    const mm = modal({
      title: uiText('编辑规范信息'), width: 440,
      body: [
        field({ label: uiText('规范名称'), required: true, control: nameIn }),
        field({ label: uiText('说明'), control: descIn }),
      ],
      footer: [
        h('button', { class: 'btn', onclick: () => mm.close() }, uiText('取消')),
        h('button', { class: 'btn primary', onclick: () => {
          const name = nameIn.value.trim();
          if (!name) { toast(uiText('规范名称不能为空'), 'red'); return; }
          mm.close();
          patchAction({ name, description: descIn.value }, uiText('规范信息已更新'));
        } }, uiText('保存')),
      ],
    });
    setTimeout(() => nameIn.focus(), 50);
  }

  /* ---------- 下载 / 校验结果回看 ---------- */
  async function downloadZip(v) {
    try {
      const blob = await API.fetchDesignSystemZip(proj.id, v.id);
      dsSaveBlob(blob, v.zipName || 'design-system.zip');
    } catch (e) { toast(uiText("下载失败：{0}", e.message), 'red'); }
  }
  async function showVersionValidation(v) {
    try {
      const r = await API.getDesignSystemVersion(proj.id, v.id);
      if (!root.isConnected) return;
      validation = { label: r.version.versionLabel, inventory: r.version.inventory };
      uploadErr = null;
      render();
    } catch (e) { toast(uiText("校验结果加载失败：{0}", e.message), 'red'); }
  }

  /* ---------- 上传（前端预检镜像 §3.3：包 ≤20MiB 本地裁决；文件数/展开限额/令牌门槛以服务端为权威） ---------- */
  function onPickFile(files) {
    const f = (files || [])[0];
    if (!f) return;
    if (dsExt(f.name) !== 'zip') { toast(uiText('请选择 ZIP 规范包（.zip）'), 'red'); return; }
    if (!f.size) { toast(uiText("「{0}」为空文件，不能上传", f.name), 'red'); return; }
    if (f.size > DS_MAX_ZIP_BYTES) {
      toast(uiText("「{0}」超出规范包大小限制（包 ≤20MiB，实际 {1}）", f.name, fmtDsSize(f.size)), 'red'); return;
    }
    pickedFile = f; uploadErr = null; render();
  }
  async function doUpload() {
    if (uploading) return;
    const label = form.label.trim();
    if (!DS_VERSION_LABEL_RE.test(label)) { toast(uiText('版本号须为 1-32 位字母/数字/._-（如 v1、1.0.0）'), 'red'); return; }
    if (!system && !form.name.trim()) { toast(uiText('首次上传须填写规范名称'), 'red'); return; }
    if (form.name.trim().length > 100) { toast(uiText('规范名称不能超过 100 字符'), 'red'); return; }
    if (form.verDesc.length > 2000) { toast(uiText('说明不能超过 2000 字符'), 'red'); return; }
    if (!pickedFile) { toast(uiText('请先选择规范包 ZIP'), 'red'); return; }
    uploading = true; uploadErr = null; render();
    try {
      const contentBase64 = await dsReadBase64(pickedFile);
      const sha256 = await dsSha256(pickedFile); // 安全上下文可用时交叉校验；不可用省略（服务端始终自算）
      const isFirst = !system;
      const r = await API.uploadDesignSystemVersion(proj.id, {
        versionLabel: label,
        ...(isFirst ? { name: form.name.trim() } : {}),
        description: form.verDesc,
        contentBase64,
        ...(sha256 ? { sha256 } : {}),
      });
      if (!root.isConnected) return;
      // 首次上传且填写了规范说明：上传契约 description 为版本说明（§5.2 响应示例），
      // 规范主体说明经 PATCH 补写（失败仅提示，版本已落库不受影响）
      if (isFirst && form.sysDesc.trim()) {
        try { await API.patchDesignSystem(proj.id, { description: form.sysDesc.trim() }); }
        catch (e) { toast(uiText("规范已上传，但规范说明保存失败：{0}", e.message), 'amber'); }
      }
      toast(uiText("规范版本 {0} 已上传并通过校验", r.version.versionLabel), 'green');
      validation = { label: r.version.versionLabel, inventory: r.version.inventory };
      pickedFile = null; form.label = ''; form.verDesc = '';
      await reload();
    } catch (e) {
      if (!root.isConnected) return;
      uploadErr = e;
      uploading = false;
      // 重名 422：提示查看版本历史或换版本号（不盲目重试）；其余错误 detail 直显
      toast(uiText("上传失败：{0}", e.message), 'red');
      render(); // 保留 pickedFile 可重试
    }
  }

  /* ---------- 区块构建 ---------- */
  function uploadFormBlock(isFirst) {
    const blocks = [];
    if (isFirst) {
      const nameIn = input({ value: form.name, placeholder: uiText('例如：ACME 设计规范') });
      nameIn.setAttribute('maxlength', '100');
      nameIn.addEventListener('input', () => { form.name = nameIn.value; });
      const sysDescIn = input({ value: form.sysDesc, placeholder: uiText('规范说明（可选，≤2000 字符）') });
      sysDescIn.setAttribute('maxlength', '2000');
      sysDescIn.addEventListener('input', () => { form.sysDesc = sysDescIn.value; });
      blocks.push(
        field({ label: uiText('规范名称'), required: true, control: nameIn }),
        field({ label: uiText('说明'), control: sysDescIn }));
    }
    const labelIn = input({ value: form.label, placeholder: uiText('例如：v1、1.0.0') });
    labelIn.setAttribute('maxlength', '32');
    labelIn.addEventListener('input', () => { form.label = labelIn.value; });
    const verDescIn = input({ value: form.verDesc, placeholder: uiText('版本说明（可选，≤2000 字符）') });
    verDescIn.setAttribute('maxlength', '2000');
    verDescIn.addEventListener('input', () => { form.verDesc = verDescIn.value; });
    const fileInput = h('input', { type: 'file', accept: '.zip', tabindex: '-1', 'aria-hidden': 'true', style: 'display:none' });
    fileInput.addEventListener('change', () => { onPickFile(Array.from(fileInput.files || [])); fileInput.value = ''; });
    const pickBtn = h('button', { class: 'btn sm', type: 'button', disabled: uploading ? true : null, onclick: () => fileInput.click() },
      icon('hd-upload', 16), uiText('选择规范包 ZIP'));
    const uploadBtn = h('button', { class: 'btn primary sm', type: 'button', disabled: uploading ? true : null, onclick: doUpload },
      uploading ? [spinner(), uiText('上传并校验中…')] : [icon('hd-upload', 16), uiText('上传并校验')]);
    blocks.push(
      h('div', { class: 'f-row' },
        field({ label: uiText('版本号'), required: true, control: labelIn }),
        field({ label: uiText('版本说明'), control: verDescIn })),
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' },
        pickBtn,
        pickedFile ? h('span', { class: 'hint', title: pickedFile.name }, pickedFile.name + ' · ' + fmtDsSize(pickedFile.size)) : null,
        uploadBtn),
      h('div', { class: 'hint', style: 'margin-top:5px' }, DS_HINT),
      fileInput);
    return h('div', null, ...blocks);
  }

  function headerBlock() {
    const active = system.state === 'active';
    return h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
      h('div', { style: 'display:flex;align-items:center;gap:8px;flex-wrap:wrap' },
        h('strong', { style: 'font-size:14px' }, system.name),
        badge(active ? uiText('启用中') : uiText('已停用'), active ? 'green' : 'gray'),
        system.defaultVersionLabel ? badge(uiText("默认 {0}", system.defaultVersionLabel), 'cyan') : null),
      system.description ? h('div', { class: 'hint' }, system.description) : null,
      h('div', { class: 'hint' }, uiText("共 {0} 个版本 · 最近变更 {1} by {2}", (system.versionCount || versions.length), fmtReqTime(system.updatedAt), (system.updatedBy || system.createdBy || '—'))),
      canManage
        ? h('div', { style: 'display:flex;gap:8px;margin-top:2px' },
            h('button', { class: 'btn sm', type: 'button', onclick: openMetaEdit }, uiText('编辑信息')),
            h('button', { class: 'btn sm' + (active ? ' danger' : ''), type: 'button', onclick: confirmToggleState },
              active ? uiText('停用') : uiText('启用')))
        : h('div', { class: 'hint' }, uiText('当前为只读查看（规范管理需项目负责人权限）')));
  }

  function historyBlock() {
    return h('div', null,
      h('h4', { class: 'fm-sec' }, uiText('版本历史')),
      h('div', { class: 'ds-tbl-wrap' }, table({
        cols: [
          { label: uiText('版本') }, { label: uiText('包大小'), w: '70px' }, { label: uiText('文件（可用/忽略）'), w: '104px' },
          { label: 'SHA-256', w: '110px' }, { label: uiText('上传人'), w: '72px' }, { label: uiText('上传时间'), w: '128px' },
          { label: uiText('操作'), w: '170px' },
        ],
        rows: versions, empty: uiText('暂无版本'),
        render: v => [
          h('span', { style: 'display:inline-flex;align-items:center;gap:6px' },
            h('span', { class: 'mono', style: 'color:var(--ink)' }, v.versionLabel),
            v.isDefault ? badge(uiText('默认'), 'cyan') : null),
          h('span', { class: 'mono', style: 'font-size:12px' }, fmtDsSize(v.zipSize)),
          h('span', { class: 'mono', style: 'font-size:12px' }, v.fileCount + ' / ' + v.ignoredCount),
          dsShaChip(v.zipSha256),
          h('span', { style: 'font-size:12.5px' }, v.uploadedBy || '—'),
          h('span', { class: 'mono', style: 'font-size:11.5px' }, fmtReqTime(v.uploadedAt)),
          h('span', { style: 'display:inline-flex;gap:6px;flex-wrap:wrap' },
            canManage && system.state === 'active' && !v.isDefault
              ? h('button', { class: 'btn sm', type: 'button', title: uiText('仅影响后续新需求选择，已锁定需求不变'), onclick: () => confirmSetDefault(v) }, uiText('设为默认'))
              : null,
            h('button', { class: 'btn sm', type: 'button', title: uiText('下载原始规范包（attachment）'), onclick: () => downloadZip(v) }, icon('hd-download', 16), uiText('下载')),
            h('button', { class: 'btn sm', type: 'button', title: uiText('查看该版本完整校验结果（可用文件 + 忽略项）'), onclick: () => showVersionValidation(v) }, uiText('校验结果'))),
        ],
      })));
  }

  /** 审计详情（from→to 版本 / 状态；纯文本，未知形态防御回落空串） */
  function eventDetailText(ev) {
    const d = ev.detail || {};
    if (ev.kind === 'default_changed')
      return (d.fromLabel || d.fromVersionId || '—') + ' → ' + (d.toLabel || d.toVersionId || '—');
    if (ev.kind === 'state_changed') {
      const lab = s => s === 'active' ? uiText('启用') : s === 'disabled' ? uiText('停用') : (s || '—');
      return lab(d.from) + ' → ' + lab(d.to);
    }
    if (ev.kind === 'version_uploaded') return ev.versionLabel || (ev.versionId ? uiText("版本 {0}", ev.versionId) : '');
    if (ev.kind === 'meta_changed') return uiText('名称 / 说明已更新');
    return '';
  }
  function eventsBlock() {
    return panel({
      title: uiText('变更记录'), collapsible: true, collapsed: true, class: 'mt',
      body: [h('div', { class: 'ds-tbl-wrap' }, table({
        cols: [{ label: uiText('时间'), w: '128px' }, { label: uiText('操作人'), w: '72px' }, { label: uiText('类型'), w: '76px' }, { label: uiText('详情') }],
        rows: events, empty: uiText('暂无变更记录'),
        render: ev => [
          h('span', { class: 'mono', style: 'font-size:11.5px' }, fmtReqTime(ev.createdAt)),
          h('span', { style: 'font-size:12.5px' }, ev.actorName || '—'),
          badge(DS_EVENT_KIND_LABEL[ev.kind] || ev.kind, 'gray'),
          h('span', { style: 'font-size:12px' }, eventDetailText(ev)),
        ],
      }))],
    });
  }

  /* ---------- 渲染（整体重建；输入态经 form 对象保留） ---------- */
  function render() {
    host.replaceChildren();
    if (loading) {
      host.append(h('div', { class: 'hint', style: 'display:flex;gap:8px;align-items:center' }, spinner(), uiText('设计规范加载中…')));
      return;
    }
    if (loadError) {
      host.append(
        h('div', { class: 'hint', style: 'color:var(--amber)' }, uiText("设计规范加载失败：{0}", loadError)),
        h('button', { class: 'btn sm', type: 'button', style: 'margin-top:8px', onclick: reload }, icon('refresh', 13), uiText('重试')));
      return;
    }
    if (!system) {
      if (canManage) {
        host.append(
          h('div', { class: 'hint', style: 'margin-bottom:8px' }, uiText('本项目尚未配置设计规范。首次上传将自动创建规范并把该版本设为默认。')),
          uploadFormBlock(true));
      } else {
        host.append(emptyState(uiText('本项目尚未配置设计规范')));
      }
      if (uploadErr) host.append(dsUploadErrorBlock(uploadErr));
      return;
    }
    host.append(headerBlock());
    if (canManage) {
      if (system.state === 'active') {
        host.append(h('h4', { class: 'fm-sec' }, uiText('上传新版本')), uploadFormBlock(false));
      } else {
        host.append(h('div', { class: 'hint', style: 'color:var(--amber);margin-top:10px' },
          uiText('设计规范已停用，请先启用后再上传新版本（已锁定需求的排队 / 重试 / 下载不受影响）。')));
      }
    }
    if (uploadErr) host.append(dsUploadErrorBlock(uploadErr));
    if (validation) host.append(dsValidationResult(validation.inventory, validation.label));
    host.append(historyBlock());
    host.append(eventsBlock());
  }

  reload();
  return root;
}

/* ==================== 创建/编辑需求「使用设计规范」区（设计 §8.2/§8.3/§8.4） ==================== */

/** 「使用设计规范」区（创建/编辑复用）。
 *  opts: {
 *    mode: 'create'|'edit',
 *    projectId,
 *    assetZone,        create 模式：DTC-01 资料区组件（S1 联动：资料 0↔>0 自动开关，用户手动操作后不再联动）
 *    designSystem,     edit 模式：详情 DTO designSystem（对象=已锁定；null=未锁定；undefined=自行拉详情补齐）
 *    requirementId,    edit 模式：需求 localId（designSystem undefined 时拉详情用）
 *    disabled: { reason }|null   editLock 锁定 → 整区禁用并展示原因
 *  }
 *  返回 { el, isLoading, submitValue, guardDrift, initialLockId, versionLabelOf, destroy }：
 *    isLoading()     规范/版本加载中（创建/保存守卫拦截提交）
 *    submitValue()   number=锁定该版本；null=显式不使用（编辑三态）；undefined=缺省（创建关闭/编辑保持）
 *    guardDrift()    提交前默认漂移守卫（§8.3）：重拉默认比对，漂移 → 堆叠确认框（保留/切换/取消），
 *                    返回 { cancel, versionId }；后端契约只收显式 ID，结构性杜绝静默替换（D8）
 *    initialLockId() 编辑打开时的锁定版本 ID（保存后比对提示用）
 *    destroy()       断开资料区观察器（弹窗关闭/移除时调用，幂等） */
function designSystemZone(opts) {
  opts = opts || {};
  const mode = opts.mode === 'edit' ? 'edit' : 'create';
  const projectId = opts.projectId;
  const disabled = opts.disabled || null;
  const assetZone = opts.assetZone || null;

  let loading = true;
  let loadError = '';
  let prefillFailed = false;   // edit：锁定 DTO 拉取失败 → 提交缺省（保持当前锁定，不误解锁）
  let system = null;
  let versions = [];
  let defaultAtOpen = null;    // 弹窗打开时默认版本 ID（漂移比对基准）
  let lockedInfo = (mode === 'edit' && opts.designSystem !== undefined) ? (opts.designSystem || null) : null;
  let switchOn = false;
  let selectedId = null;
  let userTouched = false;     // 用户手动操作过开关/版本 → 停止 S1 自动联动；漂移守卫不再适用「未显式改过」豁免
  let destroyed = false;
  let lastAssetCount = assetZone ? assetZone.uploadedCount() : 0;
  let assetMo = null;

  /* ---------- DOM 骨架（div.f[role=group]，不用 label.f 包裹——避免隐式控件误触先例） ---------- */
  const swInput = h('input', { type: 'checkbox', role: 'switch', 'aria-label': uiText('使用设计规范') });
  const swText = h('span', { class: 'ds-sw-text' }, uiText('关'));
  const swLabel = h('label', { class: 'ds-switch' }, swInput,
    h('span', { class: 'ds-sw-track', 'aria-hidden': 'true' }, h('span', { class: 'ds-sw-thumb' })), swText);
  const selectHost = h('div', { style: 'margin-top:8px' });
  const hintHost = h('div', { class: 'hint', style: 'margin-top:5px;display:flex;flex-direction:column;gap:4px' });
  const lockHint = disabled
    ? h('div', { class: 'hint', style: 'color:var(--amber);margin-top:6px' }, disabled.reason)
    : null;
  const el = h('div', { class: 'f', role: 'group', 'aria-label': uiText('使用设计规范') },
    h('span', { class: 'fl' }, uiText('使用设计规范')),
    h('div', { style: 'display:flex;align-items:center;gap:10px' }, swLabel),
    selectHost, hintHost, lockHint);

  const hasLock = () => !!(lockedInfo && lockedInfo.versionId);
  const sysActive = () => !!(system && system.state === 'active');
  const avail = () => sysActive() && versions.length > 0;

  function versionLabelOf(id) {
    const v = versions.find(x => x.id === id);
    if (v) return v.versionLabel;
    if (lockedInfo && lockedInfo.versionId === id) return lockedInfo.versionLabel;
    return uiText("版本 {0}", id);
  }

  /* ---------- 渲染 ---------- */
  function buildSelect(selectDisabled) {
    const locked = hasLock() ? lockedInfo.versionId : null;
    const disabledSys = !!(system && system.state === 'disabled');
    const options = [{ value: '', label: uiText('不使用设计规范') }];
    versions.forEach(v => options.push({
      value: String(v.id),
      label: uiText("{0} · {1} 份文件", v.versionLabel + (v.isDefault ? uiText('（默认）') : ''), v.fileCount),
      // 停用期间仅保留原锁定可选（新选择被后端 422 拦截，前端同步禁用）
      disabled: (disabledSys && locked && v.id !== locked) || null,
    }));
    if (locked && !versions.some(v => v.id === locked)) {
      options.push({ value: String(locked), label: uiText("{0}（已锁定）", lockedInfo.versionLabel) });
    }
    const cur = selectedId == null ? '' : String(selectedId);
    const sel = h('select', { class: 'ti', 'aria-label': uiText('选择设计规范版本'), disabled: selectDisabled || null },
      options.map(o => h('option', { value: o.value, selected: o.value === cur ? '' : null, disabled: o.disabled }, o.label)));
    sel.addEventListener('change', () => {
      userTouched = true;
      if (!sel.value) { switchOn = false; selectedId = null; }
      else selectedId = Number(sel.value);
      render();
    });
    return sel;
  }
  function summaryRow() {
    const v = versions.find(x => x.id === selectedId);
    const info = v || (lockedInfo && lockedInfo.versionId === selectedId ? lockedInfo : null);
    if (!info) return null;
    return h('div', { style: 'display:flex;align-items:center;gap:8px;margin-top:6px;flex-wrap:wrap' },
      badge(v ? v.versionLabel : lockedInfo.versionLabel, 'cyan'),
      h('span', { class: 'hint' }, uiText("{0} 份可用文件", (v ? v.fileCount : lockedInfo.fileCount))),
      dsShaChip(v ? v.zipSha256 : lockedInfo.zipSha256));
  }
  function render() {
    const locked = hasLock();
    // 开关可用性：editLock/加载中/加载失败/预填失败 → 禁用；
    // create 需项目 active 规范；edit 停用但已锁定 → 仍可操作（保持原选择/显式不使用）
    let swDisabled = !!disabled || loading || !!loadError || prefillFailed;
    if (!swDisabled) swDisabled = mode === 'create' ? !avail() : (!avail() && !locked);
    swInput.disabled = swDisabled;
    swInput.checked = switchOn;
    swText.textContent = switchOn ? uiText('开') : uiText('关');
    swLabel.classList.toggle('is-disabled', swDisabled);
    selectHost.replaceChildren();
    if (switchOn && (avail() || locked)) {
      selectHost.append(buildSelect(swDisabled), summaryRow());
    }
    // 提示文案
    hintHost.replaceChildren();
    const push = n => hintHost.append(n);
    if (loading) { push(h('span', { style: 'display:inline-flex;gap:6px;align-items:center' }, spinner(), uiText('设计规范加载中…'))); return; }
    if (loadError) {
      push(h('span', { style: 'color:var(--amber)' }, uiText("设计规范加载失败：{0}{1}", loadError, (mode === 'create' ? uiText('（不影响需求创建，可关闭弹窗后重试）') : uiText('（保存将保持当前锁定）')))));
      return;
    }
    if (prefillFailed) { push(h('span', { style: 'color:var(--amber)' }, uiText('设计规范锁定信息加载失败，保存将保持当前锁定'))); return; }
    if (!system) { push(uiText('本项目未配置设计规范，可只使用设计稿')); return; }
    if (system.state === 'disabled') {
      if (mode === 'edit' && locked) {
        push(h('span', { style: 'display:inline-flex;gap:6px;align-items:center;flex-wrap:wrap' },
          badge(uiText('已停用 · 保留原锁定'), 'amber'),
          h('span', null, uiText('保持原选择可保存；切换其他版本需先启用规范'))));
      } else {
        push(uiText('本项目设计规范已停用，可只使用设计稿'));
      }
    } else if (!versions.length) {
      push(uiText('本项目设计规范暂无已发布版本'));
    } else if (!switchOn) {
      push(uiText('不使用设计规范（可只用设计稿）'));
    }
    // 编辑弹窗默认漂移常驻提示（DTO defaultChanged，§8.3）
    if (mode === 'edit' && locked && lockedInfo.defaultChanged) {
      push(h('span', { style: 'color:var(--amber)' },
        uiText("项目默认版本现为 {0}（本需求锁定 {1}）", (lockedInfo.currentDefaultVersionLabel || uiText('其他版本')), lockedInfo.versionLabel)));
    }
  }

  /* ---------- 开关交互 ---------- */
  swInput.addEventListener('change', () => {
    if (swInput.disabled) return;
    userTouched = true;
    switchOn = swInput.checked;
    if (switchOn) {
      if (system && system.state === 'disabled' && hasLock()) selectedId = lockedInfo.versionId;
      else selectedId = (sysActive() && system.defaultVersionId) || (versions[0] && versions[0].id) || null;
      if (!selectedId) switchOn = false; // 无可选版本 → 保持关
    } else {
      selectedId = null;
    }
    render();
  });

  /* ---------- S1 联动（仅 create）：资料区文件数 0↔>0 自动开关；用户手动操作后不再联动 ---------- */
  function observeAssets() {
    if (mode !== 'create' || !assetZone || destroyed) return;
    assetMo = new MutationObserver(() => {
      if (destroyed || userTouched || loading || loadError) return;
      const n = assetZone.uploadedCount();
      if (n === lastAssetCount) return;
      lastAssetCount = n;
      if (!avail() || !system.defaultVersionId) return;
      const shouldOn = n > 0;
      if (shouldOn !== switchOn) {
        switchOn = shouldOn;
        selectedId = shouldOn ? system.defaultVersionId : null;
        render();
      }
    });
    assetMo.observe(assetZone.el, { childList: true, subtree: true });
  }

  /* ---------- 加载与初始态 ---------- */
  async function load() {
    if (!projectId) { loading = false; render(); return; } // 无项目上下文：按未配置展示（创建守卫另有「请先创建项目」）
    try {
      const needPrefill = mode === 'edit' && opts.designSystem === undefined && opts.requirementId;
      const tasks = [API.getDesignSystem(projectId), API.listDesignSystemVersions(projectId)];
      if (needPrefill) tasks.push(API.getRequirement(opts.requirementId).catch(() => null));
      const [sysR, verR, reqR] = await Promise.all(tasks);
      if (destroyed) return;
      system = sysR.system || null;
      versions = verR.versions || [];
      defaultAtOpen = system ? (system.defaultVersionId || null) : null;
      if (needPrefill) {
        if (reqR && reqR.requirement) lockedInfo = reqR.designSystem || null;
        else prefillFailed = true;
      }
      if (mode === 'edit') {
        // 预填锁定版本（即使不是当前默认/规范已停用，§8.4）
        if (hasLock()) { switchOn = true; selectedId = lockedInfo.versionId; }
      } else {
        // S1：有已上传资料且项目 active 规范有默认版本 → 默认开并预选默认；无资料 → 默认关
        if (avail() && system.defaultVersionId && assetZone && assetZone.uploadedCount() > 0) {
          switchOn = true; selectedId = system.defaultVersionId;
        }
        lastAssetCount = assetZone ? assetZone.uploadedCount() : 0;
      }
      loading = false;
      render();
      observeAssets();
    } catch (e) {
      if (destroyed) return;
      loading = false;
      loadError = e.message || uiText('加载失败');
      render();
    }
  }

  /* ---------- 提交三态与默认漂移守卫 ---------- */
  function submitValue() {
    if (disabled || loading || loadError || prefillFailed) return undefined;
    if (mode === 'create') return (switchOn && selectedId) ? selectedId : undefined; // 关 → 不传（无规范路径零变化）
    return (switchOn && selectedId) ? selectedId : null; // 编辑：显式三态（保持原锁定也显式传原 ID）
  }
  /** 默认漂移守卫（§8.3）：选择仍为打开时默认且用户未显式改过 → 提交前重拉默认比对；
   *  漂移 → 堆叠确认框「保留原选择 / 切换为新默认 / 取消保存」，绝不静默替换。
   *  重拉失败不阻塞提交（后端契约只收显式 ID，D8 结构性兜底）。 */
  async function guardDrift() {
    const val = submitValue();
    if (typeof val !== 'number' || userTouched || !defaultAtOpen || val !== defaultAtOpen) {
      return { cancel: false, versionId: val };
    }
    let cur = null;
    try { cur = (await API.getDesignSystem(projectId)).system; }
    catch (e) { return { cancel: false, versionId: val }; }
    if (destroyed) return { cancel: true };
    const curDefault = cur && cur.state === 'active' ? (cur.defaultVersionId || null) : null;
    if (!curDefault || curDefault === defaultAtOpen) return { cancel: false, versionId: val };
    const oldLabel = versionLabelOf(defaultAtOpen);
    const newLabel = (cur && cur.defaultVersionLabel) || versionLabelOf(curDefault);
    return new Promise(resolve => {
      let settled = false;
      const done = r => { if (!settled) { settled = true; ob.disconnect(); resolve(r); } };
      const mm = modal({
        title: uiText('项目默认设计规范已变化'), width: 460,
        body: h('div', { style: 'font-size:13.5px;color:var(--ink2);line-height:1.7' },
          uiText("项目默认设计规范已从 {0} 切换为 {1}。保留原选择，还是切换为新默认？", oldLabel, newLabel)),
        footer: [
          h('button', { class: 'btn', onclick: () => { mm.close(); done({ cancel: true }); } }, uiText('取消保存')),
          h('button', { class: 'btn', onclick: () => { mm.close(); done({ cancel: false, versionId: defaultAtOpen }); } }, uiText("保留原选择 {0}", oldLabel)),
          h('button', { class: 'btn primary', onclick: () => { mm.close(); done({ cancel: false, versionId: curDefault }); } }, uiText("切换为 {0}", newLabel)),
        ],
      });
      // 视图切换 closeAllModals 会一并移除堆叠确认框：兜底 resolve cancel，防 Promise 悬挂
      const ob = new MutationObserver(() => { if (!mm.overlay.isConnected) done({ cancel: true }); });
      ob.observe(document.getElementById('modal-root'), { childList: true });
    });
  }

  load();
  return {
    el,
    isLoading: () => loading,
    submitValue,
    guardDrift,
    initialLockId: () => (lockedInfo && lockedInfo.versionId) || null,
    versionLabelOf,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (assetMo) assetMo.disconnect();
    },
  };
}

/* ==================== 需求详情「设计规范」卡片（设计 §8.5） ==================== */

/** 单文件读取状态徽标（unread/read/failed + 服务端复算的哈希校验标记） */
function dsReadBadge(it) {
  if (it.status === 'failed') {
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      badge(uiText('读取失败'), 'red'),
      it.reason ? h('span', { class: 'da-err', style: 'flex-basis:auto;max-width:340px', title: it.reason }, it.reason) : null);
  }
  if (it.status === 'read') {
    return h('span', { style: 'display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap' },
      badge(uiText("已读取 · {0}", fmtReqTime(it.readAt)), 'green'),
      it.sha256Match === false
        ? h('span', { style: 'color:var(--red);font-size:12px', title: uiText('服务端复算：实际内容哈希与清单 SHA-256 不符') }, uiText('哈希不符 ✗'))
        : h('span', { style: 'color:var(--green);font-size:12px' }, uiText('校验一致 ✓')));
  }
  return badge(uiText('未读取'), 'gray');
}

/** 实际读取情况渲染（按团队执行逐块；初始渲染与轮询原地刷新共用，纯文本渲染禁 innerHTML） */
function renderDsReads(ds) {
  const reads = (ds && ds.reads) || [];
  if (!reads.length) {
    return h('div', { class: 'dim', style: 'font-size:12.5px' }, uiText('暂无团队派发记录；派发后此处展示各规范文件的实际读取情况。'));
  }
  return h('div', null,
    h('div', { class: 'hint', style: 'margin-bottom:6px' }, uiText('发送成功 ≠ 读取成功；读取状态以 TL 实际读取回传为准。')),
    reads.map(rd => h('div', { class: 'da-read-block' },
      h('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-bottom:4px' },
        badge(uiText('团队执行'), 'purple'),
        copyChip(rd.taskId),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("第 {0} 次", rd.attempt)),
        h('span', { class: 'dim', style: 'font-size:12px' }, uiText("发送于 {0}", fmtReqTime(rd.sentAt))),
        badge(rd.versionLabel || (uiText("版本 {0}", rd.versionId)), 'cyan')),
      (rd.items || []).map(it => h('div', { class: 'da-read-row' },
        h('span', { class: 'da-name', title: it.path }, it.path),
        dsReadBadge(it),
        it.evidence
          ? h('details', { style: 'flex-basis:100%' },
              h('summary', { class: 'dim', style: 'cursor:pointer;font-size:12px' }, uiText('读取证据')),
              h('div', { class: 'da-evidence' }, it.evidence))
          : null)))));
}

/** 下载单个可用文件（全部类型永远 attachment；fetch Bearer → blob，无公开永久链接） */
async function dsDownloadFile(projectId, versionId, file) {
  try {
    const blob = await API.fetchDesignSystemFile(projectId, versionId, { path: file.path, disposition: 'attachment' });
    dsSaveBlob(blob, String(file.path || '').split('/').pop() || 'design-system-file');
  } catch (e) { toast(uiText("下载失败：{0}", e.message), 'red'); }
}

/** 预览（仅已验证位图 png/jpeg/webp；fetch Bearer → blob → objectURL → <img>，关闭即 revoke）。
    SVG/HTML/CSS/JSON/字体无预览入口——受控资料永远 attachment 下载，不内联渲染/执行（设计 §5.6/§9.3） */
async function dsPreviewFile(projectId, versionId, file) {
  let url;
  try {
    const blob = await API.fetchDesignSystemFile(projectId, versionId, { path: file.path, disposition: 'inline' });
    url = URL.createObjectURL(blob);
  } catch (e) { toast(uiText("预览失败：{0}", e.message), 'red'); return; }
  const mm = modal({
    title: uiText("预览 · {0}", file.path), width: 720,
    body: h('div', { style: 'text-align:center' },
      h('img', { src: url, alt: uiText("{0} 预览", file.path), style: 'max-width:100%;max-height:60vh;border-radius:8px' })),
    footer: [h('button', { class: 'btn', onclick: () => mm.close() }, uiText('关闭'))],
    onClose: () => URL.revokeObjectURL(url),
  });
  // 视图切换走 closeAllModals 不触发 onClose：观察弹窗移除兜底 revoke（同 DTC-01 预览范式）
  const ob = new MutationObserver(() => {
    if (!mm.overlay.isConnected) { URL.revokeObjectURL(url); ob.disconnect(); }
  });
  ob.observe(document.getElementById('modal-root'), { childList: true });
}

/** 需求详情「设计规范」面板：仅 designSystem != null 时渲染（无规范需求详情页零变化，设计 §10.1）。
    锁定版本 ID + 摘要快照（稳定，不随项目侧变化）+ 文件表 + 实际读取情况；
    读取情况宿主 #req-ds-reads 由既有 team-task 轮询节奏原地刷新（不新增定时器）。 */
function designSystemDetailPanel(req, ds) {
  if (!ds) return null;
  const projectId = req.projectId;
  const versionId = ds.versionId;
  const files = ds.files || [];
  const stateBar = [];
  if (ds.systemState === 'disabled') stateBar.push(badge(uiText('已停用 · 保留原锁定'), 'amber'));
  if (ds.defaultChanged) {
    stateBar.push(h('span', { style: 'color:var(--amber);font-size:12.5px' },
      uiText("项目默认版本现为 {0}（本需求锁定 {1}）", (ds.currentDefaultVersionLabel || uiText('其他版本')), ds.versionLabel)));
  }
  return panel({
    title: [icon('hd-design-system', 16), uiText('设计规范')], class: 'mt',
    sub: [icon('hd-lock', 16), uiText("{0} · {1} · {2} 份 · 锁定于 {3} by {4}", (ds.systemName || uiText('设计规范')), ds.versionLabel, (ds.fileCount || files.length), fmtReqTime(ds.lockedAt), (ds.lockedBy || '—'))],
    actions: [h('button', { class: 'btn sm', type: 'button', title: uiText('下载原始规范包 ZIP（受控资料，attachment）'),
      onclick: async () => {
        try {
          const blob = await API.fetchDesignSystemZip(projectId, versionId);
          dsSaveBlob(blob, 'design-system-' + (ds.versionLabel || versionId) + '.zip');
        } catch (e) { toast(uiText("下载失败：{0}", e.message), 'red'); }
      } }, icon('hd-download', 16), uiText('下载原始 ZIP'))],
    body: [
      h('div', { style: 'display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:8px' },
        h('span', { class: 'hint', style: 'flex:none' }, uiText('版本 ID')),
        copyChip(String(versionId)),
        h('span', { class: 'hint', style: 'flex:none' }, uiText('包摘要')),
        dsShaChip(ds.zipSha256),
        ...stateBar),
      table({
        cols: [{ label: uiText('路径') }, { label: uiText('类型'), w: '64px' }, { label: uiText('大小'), w: '76px' }, { label: 'SHA-256', w: '120px' }, { label: uiText('操作'), w: '110px' }],
        rows: files, empty: uiText('快照文件清单为空'),
        render: f => [
          h('span', { class: 'da-name', style: 'max-width:240px', title: f.path }, f.path),
          dsKindBadge(f.kind),
          h('span', { class: 'mono', style: 'font-size:12px' }, fmtDsSize(f.size)),
          dsShaChip(f.sha256),
          h('span', { style: 'display:inline-flex;gap:6px' },
            h('button', { class: 'btn sm', type: 'button', title: uiText('下载该文件（受控资料，attachment）'),
              onclick: () => dsDownloadFile(projectId, versionId, f) }, icon('hd-download', 16), uiText('下载')),
            f.kind === 'icon' && DS_PREVIEW_EXTS.indexOf(dsExt(f.path)) >= 0
              ? h('button', { class: 'btn sm', type: 'button', title: uiText('预览已验证位图'),
                  onclick: () => dsPreviewFile(projectId, versionId, f) }, icon('hd-eye', 16), uiText('预览'))
              : null),
        ],
      }),
      h('div', { class: 'hint', style: 'margin-top:8px' },
        uiText('CSS/JSON/HTML/SVG/字体为受控资料：仅下载，不内联渲染、不执行；预览仅限已验证位图（PNG/JPEG/WebP）。')),
      h('div', { style: 'margin-top:12px;font-size:13px;color:var(--ink2);font-weight:500' }, uiText('实际读取情况')),
      h('div', { id: 'req-ds-reads' }, renderDsReads(ds)),
    ],
  });
}