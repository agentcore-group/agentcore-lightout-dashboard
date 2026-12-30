/**
 * 需求文本词项共享模块（REQ-2026-1520 方案 E，契约 = docs/design/2026-12-15-req-2026-1520-draft-code-context-and-overlap-prefilter.md §4）：
 * 自 requirement-dependency-service.ts 纯移动（逐字不改逻辑，行为零变化）——
 * 中文 n-gram + 英文标识符分段的检索词提取（extractTerms）、概念片段（conceptGrams）、
 * 中文连续段（hanRuns）与文本归一（plainText），供依赖分析与起草上下文（代码现状检索/重合粗筛）同口径复用。
 * 零依赖纯文本函数；噪声词表与分词 helper 保持模块私有。
 */

/** 套话与泛化词：其中的片段不作为「新概念」依据（避免「支持xx功能」之类被当成共用的新功能） */
const GENERIC_TERMS = [
  '支持', '功能', '实现', '进行', '可以', '需要', '如果', '以及', '通过', '方式', '情况', '问题', '相关', '所有',
  '之后', '之前', '目前', '应该', '必须', '使用', '提供', '增加', '新增', '优化', '完善', '处理', '时候', '现在',
  '其中', '一个', '这个', '那个', '同时', '并且', '或者', '不要', '无法', '错误', '失败', '成功', '状态', '数据',
  '信息', '内容', '页面', '显示', '界面', '用户', '系统', '平台', '服务', '管理', '操作', '结果', '需求', '项目', '开发',
  '能够', '其它', '其他', '已经', '设置', '允许', '不再', '仍然', '直接', '自动', '手动', '正确', '合理',
  '场景', '流程', '逻辑', '规则', '文档', '说明', '测试', '验证', '确保', '保证', '符合', '保持', '一致',
];
/** 定位代码时没有区分度的动词 / 通用词：不参与代码检索（概念判断仍会用到其中的具体名词组合） */
const TERM_NOISE = GENERIC_TERMS.concat([
  '分析', '展示', '展示', '判断', '计算', '获取', '读取', '保存', '修改', '调整', '变更', '升级', '更新', '修复', '缺陷',
  '引入', '补充', '收敛', '透传', '对齐', '优化', '支持', '入口', '提示', '文案', '样式', '交互', '能力',
]);
const ENGLISH_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'into', 'will', 'are', 'was', 'not', 'you', 'your', 'can', 'use',
]);
const TRIVIAL_TOKENS = /^(req|http|https|api|com|www|html|json|true|false|null|undefined|the)$/;

export function plainText(s: unknown): string {
  return String(s ?? '').replace(/<[^>]+>/g, ' ').replace(/&[a-z#0-9]+;/gi, ' ').replace(/\s+/g, ' ').trim().slice(0, 6000);
}

export function hanRuns(text: string): string[] {
  return text.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
}

function grams(run: string, sizes: number[]): string[] {
  const out: string[] = [];
  for (const n of sizes) {
    for (let i = 0; i + n <= run.length; i++) out.push(run.slice(i, i + n));
  }
  return out;
}

function containsAny(term: string, words: string[]): boolean {
  return words.some(w => term.includes(w));
}

/** 需求文本 → 代码检索词项：中文 2–4 元片段 + 英文单词 / 标识符分段（剔除没有区分度的通用词） */
export function extractTerms(text: string): string[] {
  const out = new Set<string>();
  for (const run of hanRuns(text)) {
    for (const g of grams(run, [2, 3, 4])) if (!containsAny(g, TERM_NOISE)) out.add(g);
  }
  for (const m of text.matchAll(/[A-Za-z_][A-Za-z0-9_\-\/:.]{2,}/g)) {
    const token = m[0].replace(/[.:\/\-]+$/, '').toLowerCase();
    if (!token || ENGLISH_STOP.has(token)) continue;
    out.add(token);
    for (const seg of token.split(/[-_\/:.]+/)) {
      if (seg.length >= 3 && !ENGLISH_STOP.has(seg) && !TRIVIAL_TOKENS.test(seg)) out.add(seg);
    }
  }
  return [...out];
}

/** 可能表示「新功能」的概念片段：3–4 元中文片段，不含套话 */
export function conceptGrams(text: string): string[] {
  const out = new Set<string>();
  for (const run of hanRuns(text)) {
    for (const g of grams(run, [3, 4])) if (!containsAny(g, GENERIC_TERMS)) out.add(g);
  }
  return [...out];
}