# 通用 SDLC 团队模板

[English](README.en.md) · [图解创建流程](../../docs/guide/zh-CN.md#create-team) · [返回 Dashboard](../../README.md)

适合从需求拆解、设计评审到编码、测试和验收的产研团队。**创建和导入都由阿里云 AgentCore 提供云端能力**。安装 Dashboard 只在本地模板库中登记预置包，不会在云端创建资源，也不会覆盖同名模板或改写已部署 Agent。

## 从 Dashboard 创建

1. 在目标产线接入 AgentCore。准备有管理权限的账号、可用工作空间和自有模型连接。
2. 进入 **Agent 团队 → 创建 Agent 团队**。选择地域、工作空间和模型连接，填写模型名、团队名和管理员用户名。团队名最多 55 位，以小写字母或数字开头和结尾，可含连字符。
3. 展开提示词预览并预检。系统会把模板里的 `hd-` 替换成团队名前缀，同时更新提示词中的成员引用。已有同名团队请直接导入。已有同名 Agent 仅在归属匹配时复用，复用不会刷新提示词。
4. 检查配额、重名和模型提示，填入工作空间用户的密码，点击 **确认创建**。系统在 AgentCore 中处理管理员、5 个 Agent 和 1 个 Agent Team，随后绑定产线。可能产生费用。绑定失败时先核对云上状态，避免重复创建。

| 角色 | 源提示词 | 以 `store` 命名时的成员 | 保留的职责 |
| --- | --- | --- | --- |
| 技术负责人 | [hd-tl](templates/hd-tl.md) | `store-tl` | 拆解、先审设计、评审变更、授权合并与验收 |
| 前端 | [hd-frontend](templates/hd-frontend.md) | `store-frontend` | 页面交互、组件、可访问性和浏览器验证 |
| 后端 | [hd-backend](templates/hd-backend.md) | `store-backend` | 接口契约、数据迁移、权限和异常处理 |
| 全栈 | [hd-dev](templates/hd-dev.md) | `store-dev` | 独立小需求与跨端交付、联调自测 |
| 测试 | [hd-qa](templates/hd-qa.md) | `store-qa` | 独立验证、缺陷回报与回归证据 |

[需求起草](templates/hd-drafter.md)与[任务复盘](templates/agent-reviewer.md)是两份独立的只读参考模板，不会加入执行团队。起草助手保留需求重合度检查和 JSON 字段，运行时根据项目配置使用[完整版或基础版提示词](../../backend/src/services/drafter-templates.ts)。复盘助手要求每条结论都有证据。

## 权限与工具

快捷创建使用内置角色提示词、已有模型连接和默认交互规格，不会上传或覆盖共享技能，不会授予代码库写入或发布权限。创建后在 AgentCore 按项目配置网络、工具和凭证。绑定时由 Dashboard 尝试追加资源清单契约，协议标识沿用已有解析器。

## 维护预置包

[随安装包提供的 ZIP](../../backend/presets/dev-team-1.0.0.zip) 使用 Dashboard 团队模板格式，包含 5 份提示词和一份[交付检查清单](skills/sdlc-delivery/SKILL.md)。没有固定云账号、工作空间或密钥。无需向 AgentCore 控制台上传该 ZIP。

修改模板后从仓库根目录执行下列命令。日常使用无需构建。

```bash
(cd backend && npm ci && npm run build)
node scripts/build-dev-team-package.mjs
node scripts/build-dev-team-package.mjs --check
node --test scripts/test-team-template.mjs
```

校验会检查包与源文件、成员引用、只读边界和模拟创建流程。已安装实例保留同名模板。要更新现有 Agent，请先核对配置差异，经授权后在配置详情中逐项更新。
