/* ============================================================
   REQ-2026-1757 · 四期阅读区视觉验收运行器（visual-lab 范式）
   挂载真实 reqDeliverablesPanel（展开态预置）→ 经真实 DOM 点击驱动用户路径
   （阅读区/并排/专注/目录选择/轮次切换）→ 就绪信号。零网络、不写 localStorage。
   查询参数：theme=dark|light / seed / view=list|read|compare|focus|ab|error|empty|big|missing|preview
     / round=current|N|all。
   改前基线（main@7cdf1ba，无 dlvReading）：read/compare/focus 等入口不存在 → 自动回落 list/preview。
   ============================================================ */
(function () {
  const L = window.LAB;
  const html = document.documentElement;
  html.dataset.theme = L.theme;
  const flush = () => new Promise(r => setTimeout(r, 0));
  const settle = async () => { for (let i = 0; i < 6; i++) await flush(); };
  const q = sel => document.querySelector(sel);
  const qa = sel => Array.from(document.querySelectorAll(sel));
  const byClass = c => qa('.' + c);
  const click = el => { if (el) el.dispatchEvent(new MouseEvent('click', { bubbles: true })); };
  const clickText = (sel, text) => { const el = qa(sel).find(e => e.textContent.trim() === text || e.textContent.includes(text)); click(el); return el; };

  /* ---------- 壳层（#workspace > #main > grid g-2-1，供专注弱化选择器消费） ---------- */
  const main = document.getElementById('main');
  const grid = h('div', { class: 'grid g-2-1' });
  const left = h('div', { style: 'min-width:0' });
  const right = h('div', { style: 'min-width:0' }, h('div', { class: 'panel' }, h('div', { class: 'hint', style: 'padding:16px' }, '右列对照区（专注模式弱化演示）')));
  const capRow = h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;margin:0 0 10px' });
  const capHost = h('span', { style: 'display:contents' });
  capRow.append(capHost);
  left.append(capRow);
  grid.append(left, right);
  main.append(grid);

  // 展开态预置（reqDlvOpenKeys 为面板模块级全局）
  if (typeof reqDlvOpenKeys !== 'undefined') reqDlvOpenKeys.add(L.REQ.id);
  const host = reqDeliverablesPanel(L.REQ, L.ctx, capHost);
  left.append(host);

  function setRound(value) {
    const sel = q('#dlv-round-select');
    if (!sel) return;
    sel.value = value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
  }
  function openFileByName(name) {
    // 优先目录条目，其次文件行「阅读」按钮所在行
    const cat = byClass('dlv4-cat-item').find(e => e.textContent.includes(name));
    if (cat) { click(cat); return true; }
    const row = qa('[data-dlv-file]').find(e => e.textContent.includes(name));
    if (row) { const rb = row.querySelector('.dlv3-read'); if (rb) { click(rb); return true; } }
    return false;
  }

  async function applyView() {
    await settle();
    const v = L.view;
    const hasReading = typeof dlvReading !== 'undefined';
    if (L.round && L.round !== 'current') { setRound(L.round); await settle(); }

    if (v === 'preview') {
      // 改前/改后通用：打开第一份 markdown 的模态预览
      const pv = byClass('dlv3-preview')[0];
      click(pv); await settle();
      return;
    }
    if (!hasReading) return; // 基线无阅读区 → 停留 list

    if (v === 'list') return;

    if (v === 'missing') {
      setRound('1'); await settle();
      click(byClass('dlv4-enter')[0]); await settle();
      return;
    }
    // 进入阅读区
    click(byClass('dlv4-enter')[0]); await settle();

    if (v === 'read') return;
    if (v === 'error') { openFileByName('gone.md'); await settle(); return; }
    if (v === 'empty') { openFileByName('empty.md'); await settle(); return; }
    if (v === 'big') { openFileByName('big.md'); await settle(); return; }

    if (v === 'compare' || v === 'ab') {
      click(byClass('dlv4-compare-btn')[0]); await settle();
      // B 选择第一份对照文件
      const choose = byClass('dlv4-choose-list')[0];
      if (choose) { const first = choose.querySelector('.dlv4-cat-item'); click(first); await settle(); }
      // 制造独立滚动位置（A/B 各自）
      const ca = q('[data-dlv-pane-content="A"]'); if (ca) { ca.scrollTop = 180; ca.dispatchEvent(new Event('scroll')); }
      const cb = q('[data-dlv-pane-content="B"]'); if (cb) { cb.scrollTop = 90; cb.dispatchEvent(new Event('scroll')); }
      await settle();
      return;
    }
    if (v === 'focus') {
      click(byClass('dlv4-focus-btn')[0]); await settle();
      return;
    }
  }

  function markReady() {
    const fontsReady = document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve();
    fontsReady.then(() => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        html.dataset.visualReady = 'true';
        window.__VISUAL_LAB_READY__ = true;
        // 页面零横滚断言（AC5）+ 对比度采样出口
        window.__LAB_METRICS__ = {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          noHorizontalOverflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          contentRequests: L.reqLog.filter(r => r.ep === 'content' || r.ep === 'repo-content').length,
        };
      }));
    });
  }

  applyView().then(markReady).catch(err => {
    main.append(h('div', { class: 'hint' }, '夹具运行失败：' + (err && err.message)));
    markReady();
  });
})();