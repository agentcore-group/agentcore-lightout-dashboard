/**
 * Agent 岗位角色分析（M7 增强）：从智能体「名称 + 提示词」提取岗位角色（开发/测试/需求分析/部署…）。
 *
 * 注意与 teamRole 的区别：
 *  - teamRole = AgentCore 团队身份（LEADER / WORKER / ADMIN），来自 GetTeam；
 *  - 岗位角色 = 该智能体在团队里的分工，由本模块从名称/提示词判断。
 *
 * 判定策略（信号强度由强到弱，避免"看到词就断定角色"的误判）：
 *  0) teamRole=LEADER → 领队（REQ-2026-1041 D3：平台团队身份为最强信号，优先于名称/提示词）；
 *  1) 名称 token 精确匹配（DEV-1 → DEV、deployer → DEPLOYER、ra → RA）—— 最可靠；
 *  2) 名称子串匹配（中文名 / 长英文词，如「需求分析助手」）；
 *  3) 提示词「角色定位段」匹配 —— 只取开头 300 字 + 所有「你是…/You are…」定位句，
 *     不做全文扫描，防止「部署前端应用」这类上下文词把 deployer 误判成前端开发。
 * 全部未命中返回空角色（宁可空、不可错）。
 * 手动修改（roleSource:'manual'）优先级最高，由 agent-team-service 在合并时保留，不经本模块。
 *
 * 预留 LLM 兜底扩展点：返回空时调用方可将定位段交给 LLM 并写回 source:'llm'，结构不变。
 */

export interface AgentRoleHint {
  /** 岗位角色中文名；未识别为空串 */
  role: string;
  /** 命中来源：teamRole（平台团队身份强信号）| name（智能体名）| prompt（提示词） */
  source: 'name' | 'prompt' | 'teamRole';
}

interface RoleRule {
  role: string;
  /** 名称 token 精确匹配（大小写不敏感，去掉尾部编号，如 DEV-1 → DEV） */
  tokens: string[];
  /** 名称子串关键词（中文词 / 足够长的英文词） */
  substrs: string[];
  /** 提示词「定位段」关键词（弱信号，选职责专有词，避免「开发/前端/设计」等会作为工作对象出现的泛词） */
  prompt: string[];
}

/**
 * 岗位角色规则表，顺序即优先级：
 * 更具体/语义更强的角色在前，避免「需求分析」被「产品」（需求）抢、「部署」被「前端开发」（前端）抢。
 */
const ROLE_RULES: RoleRule[] = [
  {
    // 领队（REQ-2026-1041 D1/D3）：预置名统一「领队」；「队长」仅作识别别名，产出恒为「领队」。
    // 置表首保证优先于其余 14 类；teamRole=LEADER 强信号在 analyzeAgentRole 入口先行判定。
    role: '领队',
    tokens: ['TL', 'LEADER', 'TEAMLEADER', 'TECHLEAD'],
    substrs: ['领队', '队长', 'leader', 'team-lead', 'tech-lead'],
    prompt: ['领队', '队长', '团队负责人', '技术负责人', 'team leader', 'tech lead'],
  },
  {
    role: '需求分析',
    tokens: ['RA', 'BA', 'REQUIREMENT', 'REQUIREMENTS'],
    substrs: ['需求分析', '需求分析师', '业务分析', '需求'],
    prompt: ['需求分析', '需求分析师', '业务分析师', '商业分析'],
  },
  {
    role: '部署',
    tokens: ['DEPLOY', 'DEPLOYER', 'DEPLOYMENT', 'PUBLISH', 'RELEASE', 'DELIVERY'],
    substrs: ['部署', '发布', '上线', '交付'],
    prompt: ['部署', '发布', '上线', '交付'],
  },
  { role: '前端开发', tokens: ['FE', 'FRONTEND'], substrs: ['前端', 'frontend'], prompt: ['前端'] },
  { role: '后端开发', tokens: ['BE', 'BACKEND'], substrs: ['后端', 'backend'], prompt: ['后端', '服务端'] },
  { role: '架构师', tokens: ['ARCH', 'ARCHITECT', 'ARCHITECTURE'], substrs: ['架构', '架构师', 'architect'], prompt: ['架构', '架构设计'] },
  { role: '设计师', tokens: ['DESIGN', 'DESIGNER', 'UI', 'UX'], substrs: ['设计', '视觉', '交互', 'designer'], prompt: ['视觉设计', '交互设计', '界面设计', '设计师'] },
  { role: '测试', tokens: ['QA', 'QC', 'TEST', 'TESTER'], substrs: ['测试', '用例', '质量保障', 'tester'], prompt: ['测试', '测试用例', '质量保障', '质量保证'] },
  { role: '开发', tokens: ['DEV', 'DEVELOPER', 'DEVELOPMENT', 'CODER', 'CODE', 'ENGINEER', 'PROGRAMMER'], substrs: ['开发', '研发', '编码', '写代码', 'programmer'], prompt: ['开发', '研发', '编码'] },
  { role: '运维', tokens: ['OPS', 'DEVOPS', 'SRE'], substrs: ['运维', 'devops'], prompt: ['运维'] },
  { role: '产品', tokens: ['PM', 'PO', 'PRODUCT'], substrs: ['产品', '产品经理', '售前'], prompt: ['产品经理', '产品'] },
  { role: '数据', tokens: ['DATA', 'DBA'], substrs: ['数据', '数据库', '数据分析'], prompt: ['数据分析', '数据工程', '数仓'] },
  { role: '算法', tokens: ['ALG', 'ALGORITHM', 'ML'], substrs: ['算法', '机器学习'], prompt: ['算法', '机器学习', '深度学习', '模型训练'] },
  { role: '安全', tokens: ['SEC', 'SECURITY'], substrs: ['安全'], prompt: ['安全', '渗透', '漏洞'] },
  { role: '文档', tokens: ['DOC', 'WRITER'], substrs: ['文档', '写作'], prompt: ['文档', '技术写作', '写作'] },
];

/** 预置岗位角色清单（REQ-2026-1041 §2.4）：单一事实源 = ROLE_RULES（14 类 + 领队，共 15 项）。
 *  经 GET /api/projects/:id/agent-teams 的 roleOptions 透出，前端下拉不硬编码。 */
export const PRESET_AGENT_ROLES: readonly string[] = ROLE_RULES.map(r => r.role);

/** 按非字母/数字/汉字切分名称 token，并去掉尾部编号（DEV-1、QA_2 → DEV、QA） */
function nameTokens(name: string): string[] {
  return String(name || '')
    .replace(/(\d+)$/, '')
    .split(/[^A-Za-z0-9\u4e00-\u9fa5]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

/** 取提示词「角色定位段」：开头 300 字 + 所有「你是…/You are…」定位句；
 *  角色定位通常写在开头或定位句里，全文关键词（如「部署前端应用」）属工作对象而非角色，故排除在外。 */
function introOf(instruction: string): string {
  const head = instruction.slice(0, 300);
  const roles: string[] = [];
  const re = /(?:你是|你是一名|你是一位|你的角色是|You are a|You are an|You are|Your role is)[^\n。；;]{0,80}/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(instruction))) roles.push(m[0]);
  return (head + ' ' + roles.join(' ')).toLowerCase();
}

/**
 * 分析岗位角色。优先级：名称 token → 名称子串 → 提示词定位段。
 * 未命中返回 { role: '', source: 'prompt' }。
 */
export function analyzeAgentRole(name: string, instruction?: string, teamRole?: string): AgentRoleHint {
  // 0) teamRole=LEADER 为最强信号（REQ-2026-1041 D3）：直接判「领队」，先于名称/提示词判定
  if (teamRole === 'LEADER') return { role: '领队', source: 'teamRole' };
  // 1) 名称 token 精确匹配（DEV、QA、RA、DEPLOYER 等）
  const tokens = nameTokens(name).map(t => t.toUpperCase());
  for (const rule of ROLE_RULES) {
    if (rule.tokens.some(t => tokens.includes(t))) {
      return { role: rule.role, source: 'name' };
    }
  }

  // 2) 名称子串匹配（中文名、长英文词）
  const lowerName = name.toLowerCase();
  for (const rule of ROLE_RULES) {
    if (rule.substrs.some(s => name.includes(s) || lowerName.includes(s.toLowerCase()))) {
      return { role: rule.role, source: 'name' };
    }
  }

  // 3) 提示词角色定位段匹配（弱信号兜底）
  if (instruction) {
    const intro = introOf(instruction);
    for (const rule of ROLE_RULES) {
      if (rule.prompt.some(s => intro.includes(s.toLowerCase()))) {
        return { role: rule.role, source: 'prompt' };
      }
    }
  }

  return { role: '', source: 'prompt' };
}