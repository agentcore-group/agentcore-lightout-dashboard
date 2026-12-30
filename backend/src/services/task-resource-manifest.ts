import type { TeamTaskResult } from '../adapters/agentteams-task';

/**
 * 任务结果资源清单（方案 A · 治本）：团队 MCP 建完代码库/流水线后，把资源 id 写进任务结果，
 * 验收时确定性并入归属项目，不再依赖「资源名含需求/项目编码」的命名启发式。
 * 契约详见 docs/design/2026-12-07-task-resource-manifest.md。
 * 本模块为纯函数（无 DB/网络依赖），便于探针单测。
 */

export interface ResourceManifest {
  /** 前端 id 形态：'cd-<codeupRepoId>' */
  repo: string[];
  /** 前端 id 形态：'flow-<pipelineId>' */
  cicd: string[];
}

/** 清单识别标记：TL 提示词/交付报告含此标记即视为已带纳管契约（幂等判据） */
export const RESOURCE_MANIFEST_MARKER = 'heideng-resources';

/** 纳管契约条款（注入 Agent TL 提示词的单一来源）：要求最终交付报告附 heideng-resources 资源清单块 */
export const RESOURCE_MANIFEST_CLAUSE = [
  '- **附机器可读资源清单（黑灯产线自动纳管契约）**：最终交付报告末尾必须附一个语言标记为 `heideng-resources` 的围栏 JSON 块，',
  '列出本需求**新建**的代码库与流水线 id，供黑灯产线 dashboard 验收时确定性纳入归属项目（不再依赖资源名含需求编号）。示例：',
  '  ```heideng-resources',
  '  { "repo": [7767091], "cicd": [123456] }',
  '  ```',
  '  `repo` = 本需求经 create-repo MCP 新建的 Codeup `repositoryId`（数字，可多个）；`cicd` = 经 create-flow MCP 新建的 Flow `pipelineId`（数字，可多个）。',
  '复用已有库/流水线（未新建）不列入；无某类则省略该键或给空数组。块内只含 id，严禁含任何凭证。',
].join('\n');

/** 归一化单个资源 id：接受裸数字 id、数字字符串，或已带前缀（cd-/flow-）的形态 */
function normId(kind: 'repo' | 'cicd', v: unknown): string | null {
  const prefix = kind === 'repo' ? 'cd-' : 'flow-';
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) return prefix + Math.trunc(v);
  if (typeof v === 'string') {
    const s = v.trim();
    if (!s) return null;
    if (s.startsWith(prefix)) return s;
    if (/^\d+$/.test(s)) return prefix + s;
  }
  return null;
}

function collect(kind: 'repo' | 'cicd', arr: unknown, out: string[]): void {
  if (!Array.isArray(arr)) return;
  for (const v of arr) {
    const id = normId(kind, v);
    if (id && !out.includes(id)) out.push(id);
  }
}

/** 从结构化对象（{repo:[...], cicd:[...]}）提取清单；兼容常见别名 */
function fromObject(obj: unknown): ResourceManifest | null {
  if (!obj || typeof obj !== 'object') return null;
  const o = obj as Record<string, unknown>;
  const repo: string[] = [];
  const cicd: string[] = [];
  collect('repo', o.repo ?? o.repos ?? o.codeup, repo);
  collect('cicd', o.cicd ?? o.pipelines ?? o.flow, cicd);
  if (!repo.length && !cicd.length) return null;
  return { repo, cicd };
}

function parseManifestJson(raw: string): ResourceManifest | null {
  let obj: unknown;
  try { obj = JSON.parse(raw.trim()); } catch { return null; }
  return fromObject(obj);
}

/** 从一段文本里抽取 ```heideng-resources …``` 围栏 JSON 块并解析 */
function parseFenced(text: string): ResourceManifest | null {
  const m = text.match(/```heideng-resources\s*([\s\S]*?)```/);
  if (!m) return null;
  return parseManifestJson(m[1]);
}

/** 解析任务结果集中的资源清单（纯函数）。
 *  优先结构化 raw.resources；其次各文本字段里的 heideng-resources 围栏块；跨结果合并去重。 */
export function parseResourceManifest(results: TeamTaskResult[]): ResourceManifest {
  const repo: string[] = [];
  const cicd: string[] = [];
  const merge = (m: ResourceManifest | null) => {
    if (!m) return;
    for (const id of m.repo) if (!repo.includes(id)) repo.push(id);
    for (const id of m.cicd) if (!cicd.includes(id)) cicd.push(id);
  };
  for (const r of results) {
    const raw = (r.raw ?? {}) as Record<string, unknown>;
    // 1) 结构化字段（若 AgentTeams 结果提供）
    merge(fromObject(raw.resources));
    // 2) 文本围栏块：summary 及常见正文字段
    const texts = [r.summary, raw.content, raw.detail, raw.text, raw.description]
      .filter((t): t is string => typeof t === 'string' && t.length > 0);
    for (const t of texts) merge(parseFenced(t));
  }
  return { repo, cicd };
}

export function isEmptyManifest(m: ResourceManifest): boolean {
  return !m.repo.length && !m.cicd.length;
}