/**
 * 项目上下文包 横切 · 评测闭环（docs/design/2026-12-19-project-context-pack.md §5，D12）。
 * 方法论移植 wiki-scope/code2llm eval/git_dataset.py + run_eval.py：
 *   非 merge commit 的 message 作需求输入、diff-tree 改动文件作 ground truth（"开发者写 commit message
 *   时天然在描述改了什么和为什么"）；足迹 top5/top10 作 pred；file recall/precision/@5/@10，
 *   **recall 为裁判**（跨需求重合导致 precision 偏低是正常的）。
 * 手动运行（非后台任务，零业务表写入）：
 *   node dist/scripts/eval-context.js --repo <本地仓库路径> [--limit 100] [--deps 标注.json] [--keep]
 *   node dist/scripts/eval-context.js --project <id> [--limit 100] [--deepen 200] [--deps 标注.json]
 * --repo：本地全量克隆到 backend/data/eval-<ts>/（gitignored）建临时索引评测；临时目录正常/异常退出均清理（--keep 保留）；
 * --project：用项目代码索引工作区（须索引 ready），浅克隆 best-effort `git fetch --deepen`（无凭证则用现有历史）。
 * 参数语义：--deepen 0 = 显式不 deepen；--limit 钳制最小 1；非数值回落缺省（100/200）。
 * 样本采集分页直至收集满 limit 或历史耗尽（无 4× 窗口漏采）；报告含 scannedCommits（实际检查提交数）。
 * 产物：仓库根 .tmp-eval-<ts>.json（gitignored）+ 控制台摘要；基线记录于设计附录 A，调参前后各跑一轮对比。
 * --deps 标注格式：[{a: 需求文本|{title,description,acceptance}, b: 同, expected: boolean, note?}]，
 *   复用 evaluateDependency 判定「a 依赖 b」，输出准确率与 tp/fp/fn/tn。
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { codegraph } from '../adapters/codegraph';
import { projectCodeRoot } from '../services/code-index-service';
import { computeFootprints, evaluateDependency, hubFilesOf } from '../services/requirement-dependency-service';
import { query } from '../db/pool';

/* ---------- 参数（code2llm 同值，设计 §5 冻结） ---------- */
const MSG_MIN_LEN = 8;
const FILES_MIN = 1;
const FILES_MAX = 40;
const FILE_SUFFIX_RE = /\.(ts|js|py|go|java|yml|yaml)$/;
const MIN_REPO_COMMITS = 5;
const NOISE_PREFIX_RE = /^(chore|style|format|bump|release|revert|ci|merge)([(:/!\s]|$)/i;
const NOISE_CN_RE = /^(更新|update|typo|wip)/i;
const VERSION_RE = /^v?\d+\.\d+/;
const PURE_HASH_RE = /^[0-9a-f]{7,40}$/i;

interface Args { mode: 'repo' | 'project'; target: string; limit: number; deepen: number; deps?: string; keep: boolean }

function parseArgs(argv: string[]): Args {
  const get = (k: string): string | undefined => {
    const i = argv.indexOf(k);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const repo = get('--repo');
  const project = get('--project');
  if (!repo && !project) {
    console.error('用法：node dist/scripts/eval-context.js --repo <路径> | --project <id> [--limit 100] [--deepen 200] [--deps 标注.json] [--keep]');
    process.exit(1);
  }
  // 显式数值解析（QA 修复 3）：0 是合法值——--deepen 0 = 不 deepen；--limit 钳制最小 1；非数值回落缺省
  const num = (k: string, def: number): number => {
    const v = get(k);
    if (v === undefined) return def;
    const n = Number(v);
    return Number.isFinite(n) ? n : def;
  };
  return {
    mode: repo ? 'repo' : 'project',
    target: repo ?? project!,
    limit: Math.max(1, Math.floor(num('--limit', 100))),
    deepen: Math.max(0, Math.floor(num('--deepen', 200))),
    deps: get('--deps'),
    keep: argv.includes('--keep'),
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

interface CommitCase { sha: string; message: string; gold: string[] }

/** 采集评测样本（code2llm git_dataset 过滤口径）：非 merge、message≥8、噪声前缀/版本号/纯 hash 剔除、
 *  改动文件（限定后缀）1–40；仓库 commit<5 跳过。
 *  分页扫描直至收集满 limit 或历史耗尽（QA 修复 2：旧 limit×4 窗口在噪声占比>75% 时漏采有效样本；
 *  --skip 按 --no-merges 过滤后的流计数）；scanned = 实际检查过的提交数（报告透明化）。 */
function collectCases(repoDir: string, limit: number): { cases: CommitCase[]; skipped: Record<string, number>; totalCommits: number; scanned: number } {
  const skipped: Record<string, number> = { noise: 0, short: 0, files: 0 };
  const totalCommits = Number(git(repoDir, ['rev-list', '--count', 'HEAD']).trim());
  const cases: CommitCase[] = [];
  let scanned = 0;
  if (totalCommits < MIN_REPO_COMMITS) return { cases, skipped, totalCommits, scanned };
  const PAGE = Math.max(limit * 4, 200);
  let skip = 0;
  for (;;) {
    const raw = git(repoDir, ['log', '--no-merges', '--format=%H%x1f%B%x1e', '--skip=' + skip, '-n', String(PAGE)]);
    const records = raw.split('\x1e').map(r => r.replace(/^\n+/, '')).filter(r => r.trim());
    if (!records.length) break;
    for (const trimmed of records) {
      if (cases.length >= limit) break;
      scanned++; // QA 修复：只计实际处理的记录（自增在提前退出判断之后，避免多计触发 break 的未处理记录）
      const sep = trimmed.indexOf('\x1f');
      if (sep < 0) continue;
      const sha = trimmed.slice(0, sep).trim();
      const message = trimmed.slice(sep + 1).trim();
      const subject = message.split('\n')[0].trim();
      if (message.length < MSG_MIN_LEN) { skipped.short++; continue; }
      if (NOISE_PREFIX_RE.test(subject) || NOISE_CN_RE.test(subject) || VERSION_RE.test(subject) || PURE_HASH_RE.test(subject)) {
        skipped.noise++; continue;
      }
      let files: string[];
      try {
        files = git(repoDir, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', sha])
          .split('\n').map(s => s.trim()).filter(Boolean);
      } catch { skipped.files++; continue; }
      const gold = files.filter(f => FILE_SUFFIX_RE.test(f));
      if (gold.length < FILES_MIN || gold.length > FILES_MAX) { skipped.files++; continue; }
      cases.push({ sha, message, gold });
    }
    if (cases.length >= limit || records.length < PAGE) break;
    skip += records.length;
  }
  return { cases, skipped, totalCommits, scanned };
}

interface CaseResult extends CommitCase {
  pred5: string[]; pred10: string[];
  recall: number; precision: number; recallAt5: number;
}

function intersection(a: string[], b: string[]): number {
  const set = new Set(b);
  return a.filter(x => set.has(x)).length;
}

async function evalRepo(root: string, repoDir: string, dirPrefix: string, limit: number): Promise<{
  repo: string; totalCommits: number; scannedCommits: number; skipped: Record<string, number>; metrics: Record<string, number>; cases: CaseResult[];
}> {
  const { cases, skipped, totalCommits, scanned } = collectCases(repoDir, limit);
  const results: CaseResult[] = [];
  for (const c of cases) {
    const [fp] = await computeFootprints(root, [c.message]);
    const norm = (p: string): string => (dirPrefix && p.startsWith(dirPrefix + '/') ? p.slice(dirPrefix.length + 1) : p);
    const pred10 = fp.files.slice(0, 10).map(f => norm(f.path));
    const pred5 = pred10.slice(0, 5);
    const hit10 = intersection(c.gold, pred10);
    const hit5 = intersection(c.gold, pred5);
    results.push({
      ...c, pred5, pred10,
      recall: hit10 / c.gold.length,
      precision: pred10.length ? hit10 / pred10.length : 0,
      recallAt5: hit5 / c.gold.length,
    });
  }
  const avg = (f: (r: CaseResult) => number): number => (results.length ? results.reduce((s, r) => s + f(r), 0) / results.length : 0);
  return {
    repo: dirPrefix || basename(repoDir), totalCommits, scannedCommits: scanned, skipped,
    metrics: {
      cases: results.length,
      file_recall: Number(avg(r => r.recall).toFixed(4)),
      file_precision: Number(avg(r => r.precision).toFixed(4)),
      recall_at_5: Number(avg(r => r.recallAt5).toFixed(4)),
      recall_at_10: Number(avg(r => r.recall).toFixed(4)),
      avg_pred_files: Number(avg(r => r.pred10.length).toFixed(2)),
      avg_gold_files: Number(avg(r => r.gold.length).toFixed(2)),
    },
    cases: results,
  };
}

/** 依赖判定标注评测（设计 §5：人工标注小样本对照）：复用 evaluateDependency（self=a 依赖 other=b） */
async function evalDeps(root: string, file: string): Promise<{ metrics: Record<string, number>; cases: Array<Record<string, unknown>> }> {
  const annotations = JSON.parse(readFileSync(file, 'utf8')) as Array<{
    a: string | { title: string; description?: string; acceptance?: string };
    b: string | { title: string; description?: string; acceptance?: string };
    expected: boolean; note?: string;
  }>;
  const textOf = (x: string | { title: string; description?: string; acceptance?: string }): string =>
    typeof x === 'string' ? x : [x.title, x.description ?? '', x.acceptance ?? ''].join(' ');
  let tp = 0, fp = 0, fn = 0, tn = 0;
  const cases: Array<Record<string, unknown>> = [];
  for (const an of annotations) {
    const fps = await computeFootprints(root, [textOf(an.a), textOf(an.b)]);
    const dep = evaluateDependency(fps[0], fps[1], hubFilesOf(fps));
    const predicted = dep != null;
    if (predicted && an.expected) tp++;
    else if (predicted && !an.expected) fp++;
    else if (!predicted && an.expected) fn++;
    else tn++;
    cases.push({ note: an.note ?? '', expected: an.expected, predicted, kind: dep?.kind ?? null, correct: predicted === an.expected });
  }
  const n = annotations.length;
  return {
    metrics: { cases: n, accuracy: n ? Number(((tp + tn) / n).toFixed(4)) : 0, tp, fp, fn, tn },
    cases,
  };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const ping = await codegraph.ping();
  if (!ping.available) {
    console.error('codegraph 引擎不可用，无法评测：' + (ping.error || '未知原因'));
    process.exit(1);
  }
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  let root: string;
  let repos: Array<{ dir: string; abs: string }>;
  let tempDir: string | null = null;
  const deepenNotes: string[] = [];

  // QA 修复 1：正常/异常路径统一清理临时目录（try/finally；--keep 保留）
  try {
  if (args.mode === 'repo') {
    const src = resolve(args.target);
    if (!existsSync(join(src, '.git'))) { console.error('--repo 路径不是 git 仓库：' + src); process.exit(1); }
    tempDir = resolve(__dirname, '../../data/eval-' + ts);
    mkdirSync(tempDir, { recursive: true });
    const cloneDir = join(tempDir, basename(src));
    console.log('克隆本地仓库（保留全量历史）→ ' + cloneDir);
    execFileSync('git', ['clone', '--quiet', src, cloneDir], { stdio: 'pipe' });
    root = cloneDir; // 索引根 = 仓库根 → 足迹路径即仓内相对路径，与 gold 同基
    repos = [{ dir: '', abs: cloneDir }];
  } else {
    const projectId = Number(args.target);
    const idx = await query<{ indexed_at: Date | string | null }>(
      'SELECT indexed_at FROM project_code_index WHERE project_id = $1', [projectId]);
    if (!idx.length || !idx[0].indexed_at) { console.error('项目索引未建立：请先在代码库页更新索引'); process.exit(1); }
    root = projectCodeRoot(projectId);
    const rows = await query<{ dir: string }>(
      'SELECT dir FROM project_code_repo WHERE project_id = $1 AND enabled = true ORDER BY id', [projectId]);
    repos = rows.map(r => ({ dir: r.dir, abs: join(root, r.dir) }));
    for (const r of repos) {
      try {
        if (git(r.abs, ['rev-parse', '--is-shallow-repository']).trim() === 'true' && args.deepen > 0) {
          git(r.abs, ['fetch', '--deepen=' + args.deepen]);
        }
      } catch (e) {
        deepenNotes.push(r.dir + ': deepen 失败（' + (e instanceof Error ? e.message : String(e)).slice(0, 120) + '），用现有历史');
      }
    }
  }

  console.log('建索引/确认索引…');
  await codegraph.ensureIndex(root);
  const repoResults = [];
  for (const r of repos) {
    console.log('评测仓库 ' + (r.dir || basename(r.abs)) + '（limit=' + args.limit + '）…');
    repoResults.push(await evalRepo(root, r.abs, r.dir, args.limit));
  }
  const depsResult = args.deps ? await evalDeps(root, resolve(args.deps)) : null;

  const all = repoResults.flatMap(r => r.cases);
  const avg = (f: (r: CaseResult) => number): number => (all.length ? Number((all.reduce((s, r) => s + f(r), 0) / all.length).toFixed(4)) : 0);
  const report = {
    meta: {
      generatedAt: new Date().toISOString(), mode: args.mode, target: args.target,
      engineVersion: ping.version, limit: args.limit, deepen: args.deepen, deepenNotes,
      methodology: 'commit message→需求输入，diff-tree 改动文件→gold；足迹 top5/10→pred；recall 为裁判（code2llm eval 口径）',
    },
    overall: {
      cases: all.length,
      file_recall: avg(r => r.recall), file_precision: avg(r => r.precision),
      recall_at_5: avg(r => r.recallAt5), recall_at_10: avg(r => r.recall),
    },
    repos: repoResults.map(({ cases, ...rest }) => rest),
    deps: depsResult,
    worstCases: [...all].sort((a, b) => a.recall - b.recall).slice(0, 10)
      .map(r => ({ sha: r.sha.slice(0, 7), subject: r.message.split('\n')[0].slice(0, 80), recall: r.recall, gold: r.gold.length, pred: r.pred10.length })),
    cases: all,
  };
  const outFile = resolve(__dirname, '../../../.tmp-eval-' + ts + '.json');
  writeFileSync(outFile, JSON.stringify(report, null, 2), 'utf8');

  console.log('\n========== 评测摘要 ==========');
  for (const r of repoResults) {
    console.log(`仓库 ${r.repo}: cases=${r.metrics.cases} recall=${r.metrics.file_recall} precision=${r.metrics.file_precision} recall@5=${r.metrics.recall_at_5} (总commit=${r.totalCommits}, 已扫描=${r.scannedCommits}, 跳过=${JSON.stringify(r.skipped)})`);
  }
  console.log(`总体: cases=${report.overall.cases} file_recall=${report.overall.file_recall} file_precision=${report.overall.file_precision} recall@5=${report.overall.recall_at_5}`);
  if (depsResult) console.log('依赖判定: ' + JSON.stringify(depsResult.metrics));
  console.log('最差 10 例:');
  for (const w of report.worstCases) console.log(`  ${w.sha} recall=${w.recall.toFixed(2)} gold=${w.gold} pred=${w.pred} | ${w.subject}`);
  console.log('报告: ' + outFile);
  console.log('口径提醒: 跨需求重合导致 precision 偏低是正常的，重点看 recall；调参前后各跑一轮对比基线（设计附录 A）。');

  } finally {
    // QA 修复 1：异常退出同样清理（旧 catch 只关 codegraph，残留整份克隆）；清理失败不掩盖原始错误
    await codegraph.shutdown().catch(() => undefined);
    if (tempDir && !args.keep) {
      try { rmSync(tempDir, { recursive: true, force: true }); }
      catch { console.error('临时目录清理失败（需手动删除）：' + tempDir); }
    }
  }
}

main().then(() => process.exit(0)).catch(e => {
  console.error('评测失败：' + (e instanceof Error ? e.stack || e.message : String(e)));
  process.exit(1);
});
