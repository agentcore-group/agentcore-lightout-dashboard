#!/usr/bin/env node
/* ============================================================
   黑灯产线 · 静态资产内容哈希 / 版本化 / 资产清单生成（REQ-2026-1747 FE-4）
   设计依据：docs/design/2026-12-26-req-2026-1747/design.md §4.1/§5/§6
   形态：Node ≥22、零依赖（node:fs/node:path/node:crypto），与 scripts/check-icons.mjs 同性质——
   提交前开发脚本，产物入库（Dockerfile COPY 自然进镜像，运行时/镜像构建零新增步骤）。

   职责：
   1. 计算 assets/js/*.js、assets/css/*.css、assets/icons/hd-icons.css 的 sha256→10hex；
   2. 重写 index.html 核心脚本 / 首屏 CSS 的 ?v=（幂等）；
   3. 生成/更新内嵌清单 <script type="application/json" id="hd-asset-manifest">
      （files 哈希表 + bundles 有序清单 + css 映射，HDLoader 消费）；
   4. --check：重算哈希与 index.html/清单比对，不一致 exit 1（供 P3 门禁 REQ-2026-1748 与 MR 自检）。

   更新失效契约（design §6）：内容变→哈希变→URL 变→旧 immutable 条目自然作废；
   index.html no-cache→部署后首次导航即取新清单/新引用。BE 视 ?v= 为不透明（不校验哈希）。
   ============================================================ */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHECK = process.argv.includes('--check');

/* ---------- 核心链（同步登记，不走加载器；design §3.1 加载序） ---------- */
const CORE = [
  'i18n-en.js', 'i18n.js', 'api.js', 'data.js', 'snapshot-hub.js', 'poll-lifecycle.js', 'ui.js',
  'icons-blacklight.js', 'components.js', 'hd-loader.js', 'auth.js', 'app.js',
];

/* ---------- Bundle 清单（文件序 = 注入序；design §4.1；共享文件按文件级去重只下载一次） ---------- */
// REQ-2026-1781：views-agent-transcript.js（单兵任务交互回放弹窗）——入口在 views-agent.js（任务块），
// 按「路由附带 callee」范式随其全部宿主 bundle 登记：agent / dashboard / reqDetail；
// 加载期仅函数声明、零 DOM 副作用，入口处 typeof 守卫调用；文件级去重只下载一次。
// release/baseline-trim（2026-12-28）：流程编排（workflow bundle：views-workflow.js / views-workflow-inbox.js /
// views-req-workflow.js）、产线效能（efficiency bundle）、团队模板（views-team-templates.js）、
// 访问信息（views-app-access.js）基线裁剪删除，见 docs/design/2026-12-28-release-baseline-trim.md。
const BUNDLES = {
  dashboard: ['views-charts.js', 'views-overview.js', 'views-repos.js', 'views-cicd.js', 'views-agent.js', 'views-delivery-overview.js', 'views-token-insight.js', 'views-agent-transcript.js'],
  reqList: ['views-requirements.js', 'views-req-personal.js', 'views-req-kanban.js'],
  reqDetail: ['views-req-detail.js', 'views-req-rounds.js', 'views-req-observation.js', 'views-stage-pipeline.js', 'views-req-team-task.js', 'views-req-subtask-replay.js', 'dlv-markdown.js', 'dlv-reading.js', 'views-requirements-deliverables.js', 'views-design-digest.js', 'views-design-system.js', 'views-visual-acceptance.js', 'views-comparison.js', 'views-agent-transcript.js'],
  reqActions: ['views-req-editor.js', 'views-req-create.js', 'views-req-continue-modify.js', 'views-req-edit.js', 'views-req-dispatch.js', 'views-design-assets.js', 'views-tl-comm.js', 'views-requirement-forward.js'],
  queue: ['views-queue.js', 'views-code-graph.js', 'views-dep-graph.js'],
  projectHost: ['views-projects.js', 'views-cloud.js', 'views-repos.js', 'views-cicd.js', 'views-mcp-host.js'],
  agentTeams: ['views-agent-teams.js', 'views-team-create.js'],
  repos: ['views-repos.js', 'views-code-graph.js'],
  cicd: ['views-cicd.js', 'views-stage-pipeline.js'],
  // REQ-2026-1772（E03）：review bundle 追加 views-req-observation.js（汇总入口亦需观测段渲染助手，
  // 文件级去重只下载一次）+ views-agent-analysis.js（共享「Agent 分析」区块，置于 views-agent-review.js 之前）
  review: ['views-review-report.js', 'views-review-evidence.js', 'views-req-observation.js', 'views-agent-analysis.js', 'views-agent-review.js'],
  users: ['views-users.js'],
  // REQ-2026-1764：操作审计（平台「审计日志」页 + 项目「操作审计」TAB 共享单文件，自包含零跨 bundle 消费）
  audit: ['views-audit-logs.js'],
  settings: ['views-mcp-host.js', 'views-settings.js'],
  profile: ['views-profile.js'],
  agent: ['views-agent.js', 'views-agent-transcript.js'],
  // REQ-2026-1759：执行批次对比视图（views-comparison.js 双栏视觉范式复用；文件级去重只下载一次）
  batchCompare: ['views-batch-compare.js', 'views-comparison.js'],
  // REQ-2026-1769（E00）：产线观测 Tab 工作区——新视图 + 复用观测（obsTraceTable）/子任务回放/复盘报告/批次对比渲染文件。
  // 各文件均为既有 lazy bundle 成员（reqDetail/review/batchCompare），加载期零跨文件副作用；文件级去重只下载一次。
  // reqList 共享全局（formatReqStatus/fmtReqTime/mapLocalReq 等）由 routeBundles 附带，不在本 bundle 重复登记。
  // REQ-2026-1773（E04）：团队效能页签 views-team-efficiency.js（新文件）+ 复用 views-token-insight.js 的 fmtTokens
  // （dashboard bundle 成员，加载期仅函数/常量声明、零 DOM 副作用；tokenInsightSection 渲染期才消费 HD_DLV_TOK，
  // 本 bundle 仅取 fmtTokens 纯函数，不调用 tokenInsightSection）；文件级去重只下载一次。
  // r2 重放合并：保留 main 侧 E03 views-agent-analysis.js 与 E05 views-tl-duty.js 登记。
  prodObs: ['views-token-insight.js', 'views-team-efficiency.js', 'views-production-observation.js', 'views-req-observation.js', 'views-req-subtask-replay.js', 'views-stage-pipeline.js', 'views-review-report.js', 'views-review-evidence.js', 'views-agent-analysis.js', 'views-agent-review.js', 'views-batch-compare.js', 'views-comparison.js', 'views-tl-duty.js',
    // REQ-2026-1771（E02）：执行统计视图（角色×实例聚合 + 按需求补算 + 历史回填）——
    // 复用 spFmtDur/bcFmtTokens/subtaskReplayBoundaryLabel（本 bundle 同载），加载期零跨文件副作用。
    'views-prod-obs-stats.js',
    // REQ-2026-1777（E08）：评审-修复证据链视图（按需求类型聚合 + 缺陷去重列表 + 三项证据抽屉 + 未知单列）——
    // 复用 capsuleStyle 范式/panel/Drawer 既有组件与 SRC_META/srcKindOf/sourceLabel 核心全局，加载期零跨文件副作用。
    'views-review-fix-evidence.js',
    // REQ-2026-1776（E07）：协作归因视图（协作等待/重复操作/工具失败）——
    // 复用 spFmtDur（本 bundle 同载）/fmtEvtTime（reqList 附带）与既有组件，加载期零跨文件副作用。
    'views-prod-obs-attribution.js',
    // REQ-2026-1778（E09）：优化建议清单视图（三态标记/证据回查/带入 E06 批次对比/人工确认驳回）——
    // 复用 spFmtDur/fmtEvtTime（本 bundle 同载/reqList 附带）与既有组件（Drawer/capsuleStyle 范式），
    // 加载期零跨文件副作用；带入 E06 经宿主 batch 页签分享链接参数还原，不重复开发。
    'views-prod-obs-suggestions.js'],
};

/* ---------- CSS bundle 映射（design §5；随 bundle 注入 <link>，href 去重） ---------- */
const CSS = {
  reqDetail: ['assets/css/dlv-phase3.css', 'assets/css/dlv-phase4.css'],
  dashboard: ['assets/css/views-delivery-token.css'],
};

/* ---------- 首屏 CSS（阻塞 + preload，design §5.1） ---------- */
const FIRST_SCREEN_CSS = ['assets/css/tokens.css', 'assets/css/style.css', 'assets/icons/hd-icons.css'];

const js = f => 'assets/js/' + f;
const failures = [];
const fail = m => failures.push(m);

/* ---------- 哈希：sha256 前 10 位十六进制 ---------- */
function hashFile(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) { fail('资产缺失：' + rel); return '0000000000'; }
  return crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex').slice(0, 10);
}

/* ---------- 收集全部需哈希资产（js + css + hd-icons.css） ---------- */
const jsFiles = fs.readdirSync(path.join(ROOT, 'assets/js')).filter(f => f.endsWith('.js')).sort();
const cssFiles = [
  ...fs.readdirSync(path.join(ROOT, 'assets/css')).filter(f => f.endsWith('.css')).map(f => 'assets/css/' + f),
  'assets/icons/hd-icons.css',
].sort();
const files = {};
for (const f of jsFiles) files[js(f)] = hashFile(js(f));
for (const c of cssFiles) files[c] = hashFile(c);

/* ---------- 覆盖核对：56 个既有 js 全部落入 core 或某 bundle（新增 hd-loader 除外） ---------- */
const covered = new Set([...CORE.map(js), ...Object.values(BUNDLES).flat().map(js)]);
for (const f of jsFiles) {
  if (!covered.has(js(f))) fail('覆盖缺口：assets/js/' + f + ' 未落入 core 或任何 bundle');
}
for (const [name, list] of Object.entries(BUNDLES)) {
  for (const f of list) if (!fs.existsSync(path.join(ROOT, js(f)))) fail(`bundle ${name} 引用缺失文件：${f}`);
}
for (const [name, list] of Object.entries(CSS)) {
  for (const c of list) if (!fs.existsSync(path.join(ROOT, c))) fail(`css 映射 ${name} 引用缺失：${c}`);
}

const manifest = { files, bundles: BUNDLES, css: CSS };
const manifestJson = JSON.stringify(manifest);

/* ---------- index.html 重写（幂等） ---------- */
const indexPath = path.join(ROOT, 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');

function rewrite(src) {
  // 核心脚本 ?v=
  src = src.replace(/<script src="(assets\/js\/[A-Za-z0-9._-]+\.js)(?:\?v=[0-9a-f]+)?"><\/script>/g,
    (m, p) => `<script src="${p}?v=${files[p] || hashFile(p)}"></script>`);
  // 首屏 CSS（stylesheet / preload）?v=
  src = src.replace(/(<link\b[^>]*\bhref=")(assets\/(?:css|icons)\/[A-Za-z0-9._-]+\.css)(?:\?v=[0-9a-f]+)?("[^>]*>)/g,
    (m, pre, p, post) => `${pre}${p}?v=${files[p] || hashFile(p)}${post}`);
  // 内嵌清单
  src = src.replace(/(<script type="application\/json" id="hd-asset-manifest">)[\s\S]*?(<\/script>)/,
    (m, a, b) => a + manifestJson + b);
  return src;
}

if (CHECK) {
  // --check：重算哈希与 index.html/清单比对，不一致 exit 1（不改文件）
  const expected = rewrite(html);
  if (expected !== html) fail('index.html 与重算哈希/清单不一致（?v= 或 manifest 漂移）——请运行 node scripts/hash-assets.mjs');
  // 清单内容核对
  const m = html.match(/<script type="application\/json" id="hd-asset-manifest">([\s\S]*?)<\/script>/);
  if (!m) fail('index.html 缺少 hd-asset-manifest');
  else {
    try {
      const cur = JSON.parse(m[1]);
      if (JSON.stringify(cur.bundles) !== JSON.stringify(BUNDLES)) fail('manifest.bundles 与定义不一致');
      if (JSON.stringify(cur.css) !== JSON.stringify(CSS)) fail('manifest.css 与定义不一致');
      for (const [p, h] of Object.entries(files)) {
        if (cur.files && cur.files[p] !== h) fail(`manifest.files 哈希漂移：${p}（清单 ${cur.files && cur.files[p]} ≠ 重算 ${h}）`);
      }
    } catch (e) { fail('manifest JSON 解析失败：' + e.message); }
  }
  // 首屏 CSS 必须都在 index.html 登记（阻塞）
  for (const c of FIRST_SCREEN_CSS) {
    if (!html.includes(`href="${c}?v=`)) fail('首屏 CSS 未登记或缺 ?v=：' + c);
  }
  if (failures.length) {
    console.error('✖ hash-assets --check 失败：\n  - ' + failures.join('\n  - '));
    process.exit(1);
  }
  console.log(`✔ hash-assets --check 通过：${jsFiles.length} js + ${cssFiles.length} css 哈希一致，覆盖完整，清单同步`);
  process.exit(0);
}

// 生成模式：写回 index.html
const out = rewrite(html);
if (failures.length) {
  console.error('✖ hash-assets 失败：\n  - ' + failures.join('\n  - '));
  process.exit(1);
}
fs.writeFileSync(indexPath, out);
const coreBytes = CORE.reduce((s, f) => s + fs.statSync(path.join(ROOT, js(f))).size, 0);
const allBytes = jsFiles.reduce((s, f) => s + fs.statSync(path.join(ROOT, js(f))).size, 0);
console.log(`✔ hash-assets 生成完成：${jsFiles.length} js + ${cssFiles.length} css；核心链 ${CORE.length} 文件 ≈${coreBytes}B / 全量 ${allBytes}B`);
console.log(`  index.html 已更新 ?v= 与 hd-asset-manifest（bundles ${Object.keys(BUNDLES).length} 个）`);
