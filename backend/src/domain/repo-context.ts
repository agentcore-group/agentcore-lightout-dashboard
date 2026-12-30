/**
 * 仓库上下文纯逻辑（HD-TEAMGEN-002 M2）：git URL 解析、仓库匹配、预算组装。零 IO，供 service 与单测复用。
 * 预算与截断声明对齐契约 001 §3.2：README≤20k / 清单合计≤30k(每个≤8k) / 树≤30k(深度≤4,≤500条) / 入口源码≤40k / 总≤120k。
 */

export const BUDGET = { readme: 20000, manifestEach: 8000, manifestTotal: 30000, tree: 30000, entry: 40000, total: 120000, treeDepth: 4, treeEntries: 500 };

/** 从消息文本提取 git 仓库地址候选：.git 结尾 / git@ / 常见代码托管 host 才视为仓库 URL（避免把普通链接当仓库） */
export function extractRepoUrl(text: string): string | null {
  const tokens = String(text || '').match(/(?:https?:\/\/|git@)[^\s'"<>）)]+/g) || [];
  for (const t of tokens) {
    const clean = t.replace(/[.,;，。；]+$/, '');
    const isRepo = /\.git$/i.test(clean) || /^git@/.test(clean) || /gitlab|codeup|github|gitee|devops\.aliyuncs/i.test(clean);
    if (isRepo && parseGitUrl(clean)) return clean;
  }
  return null;
}

/** 解析 git URL → {host, path}；支持 https/ssh/git@ 三种形态，剥 .git 后缀与首尾斜杠。非法返回 null */
export function parseGitUrl(raw: string): { host: string; path: string } | null {
  let s = String(raw || '').trim();
  if (!s) return null;
  let host = '', path = '';
  const ssh = s.match(/^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/);
  if (ssh) { host = ssh[1]; path = ssh[2]; }
  else {
    try {
      const u = new URL(s.includes('://') ? s : 'https://' + s);
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(u.protocol)) return null;
      host = u.hostname; path = u.pathname;
    } catch { return null; }
  }
  path = path.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  host = host.toLowerCase();
  if (!host || !path || !path.includes('/')) return null;   // 至少 group/repo 两段
  return { host, path };
}

/** 从已绑定仓库清单按 host+path 匹配（name=path_with_namespace，webUrl 含 host）；大小写不敏感 */
export function matchRepo(parsed: { host: string; path: string }, repos: Array<{ name: string; webUrl: string }>): { name: string; webUrl: string } | null {
  const want = parsed.path.toLowerCase();
  for (const r of repos) {
    if (String(r.name || '').toLowerCase() === want) return r;
    const wu = String(r.webUrl || '').toLowerCase().replace(/\.git$/i, '').replace(/\/+$/, '');
    if (wu && (wu.endsWith('://' + parsed.host + '/' + want) || wu.endsWith(parsed.host + '/' + want))) return r;
  }
  return null;
}

const IGNORE = /(^|\/)(node_modules|dist|build|\.git|\.next|coverage|vendor|__pycache__|\.venv|target)(\/|$)/;
const MANIFESTS = ['package.json', 'pom.xml', 'go.mod', 'requirements.txt', 'Cargo.toml', 'docker-compose.yml', 'docker-compose.yaml', 'build.gradle', 'pyproject.toml', 'composer.json'];

export interface TreeEntry { path: string; type: 'tree' | 'blob' }
export interface ContextParts {
  readme: { path: string; text: string } | null;
  manifests: Array<{ path: string; text: string }>;
  tree: TreeEntry[];
  entryFiles: Array<{ path: string; text: string }>;
  commit: string;
  repoLabel: string;
}

function clip(s: string, n: number): { text: string; truncated: boolean } {
  return s.length > n ? { text: s.slice(0, n), truncated: true } : { text: s, truncated: false };
}

/** 预算组装：按优先级裁剪并显式声明截断（不静默）。返回 prompt 块 + 统计 */
export function buildContextBlock(parts: ContextParts): { block: string; stats: { commit: string; truncated: string[]; treeEntries: number } } {
  const truncated: string[] = [];
  const seg: string[] = [`仓库：${parts.repoLabel}`, `HEAD commit：${parts.commit || '未知'}`];
  let used = 0;
  const push = (label: string, text: string, budget: number): void => {
    const c = clip(text, budget);
    if (c.truncated) truncated.push(label);
    if (used + c.text.length > BUDGET.total) { truncated.push(label + '(总预算)'); return; }
    seg.push(`\n## ${label}\n${c.text}`);
    used += c.text.length;
  };
  if (parts.readme) push('README（' + parts.readme.path + '）', parts.readme.text, BUDGET.readme);
  let mUsed = 0;
  for (const m of parts.manifests) {
    if (mUsed >= BUDGET.manifestTotal) { truncated.push('清单(合计预算)'); break; }
    const c = clip(m.text, Math.min(BUDGET.manifestEach, BUDGET.manifestTotal - mUsed));
    if (c.truncated) truncated.push(m.path);
    seg.push(`\n## 清单 ${m.path}\n${c.text}`);
    mUsed += c.text.length; used += c.text.length;
  }
  const filtered = parts.tree.filter(e => !IGNORE.test(e.path) && e.path.split('/').length <= BUDGET.treeDepth);
  const treeLines = filtered.slice(0, BUDGET.treeEntries).map(e => (e.type === 'tree' ? '📁 ' : '') + e.path);
  if (filtered.length > BUDGET.treeEntries) truncated.push('目录树(条目上限)');
  push('目录树（深度≤' + BUDGET.treeDepth + '）', treeLines.join('\n'), BUDGET.tree);
  let eUsed = 0;
  for (const f of parts.entryFiles) {
    if (eUsed >= BUDGET.entry) { truncated.push('入口源码(合计预算)'); break; }
    const c = clip(f.text, Math.min(BUDGET.entry - eUsed, 12000));
    if (c.truncated) truncated.push(f.path);
    seg.push(`\n## 源码 ${f.path}\n${c.text}`);
    eUsed += c.text.length; used += c.text.length;
  }
  seg.push('\n截断声明：' + (truncated.length ? '以下内容被截断 [' + truncated.join('、') + ']，分析时不得把截断当完整。' : '无截断，上下文完整。'));
  return { block: seg.join('\n'), stats: { commit: parts.commit, truncated, treeEntries: filtered.length } };
}

/** 从目录树挑 README / 清单 / 入口源码候选（入口：根级 main/index/app/server，≤5） */
export function pickContextFiles(tree: TreeEntry[]): { readme: string | null; manifests: string[]; entry: string[] } {
  const blobs = tree.filter(e => e.type === 'blob').map(e => e.path);
  const readme = blobs.find(p => /^readme(\.md|\.rst|\.txt)?$/i.test(p)) || null;
  const manifests = blobs.filter(p => MANIFESTS.includes(p.split('/').pop() || '') && p.split('/').length <= 2).slice(0, 6);
  const entry = blobs.filter(p => /^(main|index|app|server)\.(ts|js|py|go|java|rs)$/i.test(p)).slice(0, 5);
  return { readme, manifests, entry };
}
