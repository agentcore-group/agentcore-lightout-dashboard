/**
 * 项目上下文包 P2（docs/design/2026-12-19-project-context-pack.md §3.3）：Repo Wiki 解析纯函数。
 * 移植 wiki-scope/code2llm ingest/wiki_parser.py 口径（章节树 + 源文件引用 + mermaid 边 + 表格 + 成熟度评分）。
 * 零 import、零 IO、零副作用——单测直接 require dist；磁盘读取在 project-profile-service。
 * Qoder 方言收敛在 WIKI_DIALECT：真实样例到手后只改这里（设计 §9-2）。
 */

export interface SourceRef {
  file: string;
  lineStart: number | null;
  lineEnd: number | null;
}

export interface MermaidEdge { src: string; dst: string; label: string }

export interface WikiChunk {
  page: string;
  /** 标题路径，如 "架构概览 > 下单链路" */
  headingPath: string;
  content: string;
  sourceRefs: SourceRef[];
  tables: string[][][];
  mermaidEdges: MermaidEdge[];
}

export interface WikiDoc {
  chunks: WikiChunk[];
  maturity: number;
}

/** Qoder Repo Wiki 方言（code2llm WikiDialect 同款；扩展名含 js/jsx——本仓库前端即真实样例，
 *  生成式 wiki 的 .js 源引用需可解析；其余待客户真实样例校准，只改这里） */
export const WIKI_DIALECT = {
  refPatterns: [
    /`([\w./\-]+\.(?:py|java|go|ts|tsx|js|jsx))`\s*\(L(\d+)(?:-L?(\d+))?\)/g,
    /\b([\w./\-]+\.(?:py|java|go|ts|tsx|js|jsx)):(\d+)(?:-(\d+))?\b/g,
  ],
  dataModelHeadings: ['数据模型', 'data model', 'schema', '领域模型'],
};

const HEADING_RE = /^(#{1,6})\s+(.*?)\s*#*$/;
const MERMAID_BLOCK_RE = /```mermaid\s*([\s\S]*?)```/g;
const MERMAID_EDGE_RE = /(\w[\w]*)\s*(?:\[[^\]]*\])?\s*-->\s*(?:\|([^|]*)\|\s*)?(\w[\w]*)\s*(?:\[[^\]]*\])?/g;
const TABLE_ROW_RE = /^\|(.+)\|\s*$/;

function extractRefs(content: string): SourceRef[] {
  const refs: SourceRef[] = [];
  const seen = new Set<string>();
  for (const rx of WIKI_DIALECT.refPatterns) {
    rx.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = rx.exec(content)) !== null) {
      const file = m[1];
      const ls = m[2] ? parseInt(m[2], 10) : null;
      const le = m[3] ? parseInt(m[3], 10) : ls;
      const key = file + ':' + ls + ':' + le;
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({ file, lineStart: ls, lineEnd: le });
    }
  }
  return refs;
}

function extractTables(content: string): string[][][] {
  const tables: string[][][] = [];
  let cur: string[][] = [];
  for (const line of content.split('\n')) {
    const m = TABLE_ROW_RE.exec(line.trim());
    if (m) {
      const cells = m[1].split('|').map(c => c.trim());
      if (cells.every(c => /^[-: ]*$/.test(c))) continue; // 分隔行 |---|---|
      cur.push(cells);
    } else if (cur.length) {
      tables.push(cur);
      cur = [];
    }
  }
  if (cur.length) tables.push(cur);
  return tables;
}

function extractMermaid(content: string): MermaidEdge[] {
  const edges: MermaidEdge[] = [];
  MERMAID_BLOCK_RE.lastIndex = 0;
  let block: RegExpExecArray | null;
  while ((block = MERMAID_BLOCK_RE.exec(content)) !== null) {
    MERMAID_EDGE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MERMAID_EDGE_RE.exec(block[1])) !== null) {
      edges.push({ src: m[1], dst: m[3], label: (m[2] || '').trim() });
    }
  }
  return edges;
}

/** 单页解析：按标题切块，heading_path 用栈维护（code2llm _parse_page 同款） */
export function parseWikiPage(page: string, text: string): WikiChunk[] {
  const chunks: WikiChunk[] = [];
  const stack: Array<{ level: number; title: string }> = [];
  let buf: string[] = [];
  let curPath = page;

  const flush = () => {
    const content = buf.join('\n').trim();
    buf = [];
    if (!content) return;
    chunks.push({
      page, headingPath: curPath, content,
      sourceRefs: extractRefs(content),
      tables: extractTables(content),
      mermaidEdges: extractMermaid(content),
    });
  };

  for (const line of text.split('\n')) {
    const m = HEADING_RE.exec(line);
    if (m) {
      flush();
      const level = m[1].length;
      const title = m[2].trim();
      while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, title });
      curPath = stack.map(s => s.title).join(' > ');
    } else {
      buf.push(line);
    }
  }
  flush();
  return chunks;
}

/** 成熟度（code2llm _score 逐字同款）：0.4×章节覆盖 + 0.4×引用密度 + 0.2×数据模型章节；
 *  章节 ≥4 覆盖良好；平均每 chunk ≥0.5 个源引用良好 */
export function maturityScore(chunks: WikiChunk[]): number {
  if (!chunks.length) return 0;
  const nRefs = chunks.reduce((n, c) => n + c.sourceRefs.length, 0);
  const hasDataModel = chunks.some(c =>
    WIKI_DIALECT.dataModelHeadings.some(kw => c.headingPath.toLowerCase().includes(kw.toLowerCase())));
  const cov = Math.min(chunks.length / 4, 1);
  const refDensity = Math.min(nRefs / chunks.length / 0.5, 1);
  const dm = hasDataModel ? 1 : 0;
  return Math.round((0.4 * cov + 0.4 * refDensity + 0.2 * dm) * 1000) / 1000;
}

/** 多页解析入口（服务层读盘后传入；页序 = 传入序） */
export function parseWikiPages(pages: Array<{ page: string; text: string }>): WikiDoc {
  const chunks = pages.flatMap(p => parseWikiPage(p.page, p.text));
  return { chunks, maturity: maturityScore(chunks) };
}
