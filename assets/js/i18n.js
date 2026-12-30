/* Localize only UI messages and known system labels. Keep IDs, stored data,
   user content, logs and API enum values intact. */
const HDLocale = (() => {
  const key = 'hd-language';
  let en = false;
  try { en = localStorage.getItem(key) === 'en' && typeof HD_EN !== 'undefined'; }
  catch { /* Default to Chinese if browser storage is unavailable. */ }
  const tag = en ? 'en-US' : 'zh-CN';
  const compactFormat = new Intl.NumberFormat('en-US', {
    notation: 'compact', maximumFractionDigits: 2,
  });
  function label(message) {
    return en && typeof message === 'string' && Object.prototype.hasOwnProperty.call(HD_EN, message)
      ? HD_EN[message] : message;
  }
  // Dynamic errors from our API have a small set of stable forms. Preserve
  // arguments exactly and let external provider details pass through unchanged.
  const errorPatterns = [
    [/^云效实例「(.+)」凭证未配置：请先在「系统配置 → 数据源接入 → 云效」中配置实例域名、用户名与 PAT$/, '云效实例「{0}」凭证未配置：请先在「系统配置 → 数据源接入 → 云效」中配置实例域名、用户名与 PAT'],
    [/^用户不存在：(.+)$/, '用户不存在：{0}'],
    [/^用户名「(.+)」已被使用$/, '用户名「{0}」已被使用'],
    [/^项目编码「(.+)」已被使用$/, '项目编码「{0}」已被使用'],
    [/^项目不存在：(.+)$/, '项目不存在：{0}'],
    [/^需求 (\S+) 不存在$/, '需求 {0} 不存在'],
    [/^项目 (\S+) 不存在$/, '项目 {0} 不存在'],
    [/^参数校验失败：(.+)$/, '参数校验失败：{0}'],
  ];
  function errorDetail(detail) {
    if (!en || typeof detail !== 'string') return detail;
    for (const [pattern, message] of errorPatterns) {
      const match = pattern.exec(detail);
      if (match) return uiText(message, ...match.slice(1));
    }
    return label(detail);
  }
  function tenThousands(value) {
    // Delivery API token metrics are expressed in units of ten thousand.
    return en ? compactFormat.format(Number(value) * 10000)
      : Number(value).toLocaleString(tag, { maximumFractionDigits: 2 }) + ' 万';
  }
  function criteriaIndex(text) {
    return text.search(/【验收标准】|\[Acceptance criteria\]/);
  }
  // Only interpret server-generated metric labels. The objects stay in the
  // view layer. Never rewrite names, requirement titles, unit codes or IDs.
  const metricFields = new Set(['label','definition','source','hint','unavailableReason',
    'observationNote','backfillNote','text','detail']);
  const numericMessages = [
    [/^无人干预交付率 ([\d.]+)%，低于参考目标 80%$/, '无人干预交付率 {0}%，低于参考目标 80%'],
    [/^等待占比 ([\d.]+)%，超过目标 20%$/, '等待占比 {0}%，超过目标 20%'],
    [/^交付耗时 P90 ([\d.]+) 分钟，超过目标 3h$/, '交付耗时 P90 {0} 分钟，超过目标 3h'],
    [/^用量不完整 (\d+) 项$/, '用量不完整 {0} 项'],
    [/^历史执行 · 重试 (\d+)$/, '历史执行 · 重试 {0}'],
    [/^第 (\d+) 轮 · 首次执行$/, '第 {0} 轮 · 首次执行'],
    [/^第 (\d+) 轮 · 重试 (\d+)$/, '第 {0} 轮 · 重试 {1}'],
  ];
  function metricLabel(value) {
    const exact = label(value);
    if (exact !== value || !/[\u3400-\u9fff]/.test(value)) return exact;
    for (const [pattern, message] of numericMessages) {
      const match = pattern.exec(value);
      if (match) return uiText(message, ...match.slice(1));
    }
    return value.replace(/ · 等待人工介入 · /, ' · Waiting for intervention · ')
      .replace(/ · (\d+) 分钟$/, ' · $1 min');
  }
  function metrics(data) {
    if (!en || !data || typeof data !== 'object') return data;
    if (Array.isArray(data)) return data.map(metrics);
    const view = { ...data };
    for (const [field, value] of Object.entries(data)) {
      if (value && typeof value === 'object') view[field] = metrics(value);
      else if (typeof value === 'string' && metricFields.has(field)) view[field] = metricLabel(value);
    }
    if (data.teamKey === 'solo' || data.teamKey === 'unattributed') view.teamName = label(data.teamName);
    if (typeof data.scopeLabel === 'string') view.scopeLabel = data.scopeLabel
      .replace(/^全部团队 · /, 'All teams · ').replace(/^单兵 · /, 'Solo · ').replace(/ · 空时间范围$/, ' · Empty time window');
    return view;
  }
  function change() {
    const changed = document.querySelector('[data-unsaved-language-input]');
    if (changed && !window.confirm(label('切换语言会刷新页面，尚未保存的输入将丢失。继续吗？'))) return;
    try { localStorage.setItem(key, en ? 'zh-CN' : 'en'); }
    catch {
      window.alert(label('语言偏好保存失败，请允许浏览器存储后重试。'));
      return;
    }
    // Preserve route, session and theme. Rebuild the lazy page modules in the new language.
    window.location.reload();
  }
  document.documentElement.lang = en ? 'en' : 'zh-CN';
  document.title = label(document.title);
  document.getElementById('sidebar')?.setAttribute('aria-label', label('主导航'));
  document.addEventListener('input', event => {
    const field = event.target;
    if (!field.matches?.('input:not([type=search]), textarea, [contenteditable=true], select')) return;
    if (field.closest('#auth-root, [role=dialog], form, #main .f, #main .profile-info') || field.isContentEditable) {
      field.toggleAttribute('data-unsaved-language-input',
        field.isContentEditable || (field.tagName === 'SELECT'
          ? [...field.options].some(option => option.selected !== option.defaultSelected)
          : field.type === 'checkbox' || field.type === 'radio'
            ? field.checked !== field.defaultChecked : field.value !== field.defaultValue));
    }
  });
  return Object.freeze({ tag, en, label, errorDetail, change, metrics, listSeparator: en ? ', ' : '、', compact: compactFormat.format, tenThousands, criteriaIndex });
})();

function uiText(message, ...values) {
  const template = HDLocale.label(message);
  // Substitute once so placeholder-looking text in a user value stays literal.
  return values.length ? template.replace(/\{(\d+)\}/g, (_, i) => String(values[i])) : template;
}

function languageSwitch(login) {
  const toChinese = HDLocale.en;
  const title = toChinese ? uiText('切换到中文') : uiText('切换到英文');
  const name = toChinese ? '中文' : login ? 'English' : 'EN';
  return h('button', {
    class: 'language-switch', type: 'button', title,
    'aria-label': title, onclick: HDLocale.change,
  }, h('span', { lang: toChinese ? 'zh-CN' : 'en' }, name));
}
