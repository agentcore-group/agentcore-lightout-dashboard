import { Tester } from '../domain/ports';
import { testAgentcore } from './agentcore';
import { testCodeArts } from './codearts';
import { testGiteaFamily } from './gitea';
import { testGitLab } from './gitlab';
import { testJenkins } from './jenkins';
import { testJira } from './jira';
import { testTapd } from './tapd';
import { testYunxiao } from './yunxiao';

/**
 * Adapter 注册表：integration.key → Tester。
 * null 表示探活暂未实现（M1 仅保存配置，不阻塞接入流程）。
 */
export const testers: Record<string, Tester | null> = {
  yunxiao: testYunxiao,
  codeup: testYunxiao,
  flow: testYunxiao,
  agentcore: testAgentcore,
  jira: testJira,
  tapd: testTapd,
  gitlab: testGitLab,
  jenkins: testJenkins,
  codearts: testCodeArts,
  // REQ-2026-1729：Gitea/Forgejo 共享 Gitea-compatible client，差异收敛到 provider 定义表
  gitea: testGiteaFamily('gitea'),
  forgejo: testGiteaFamily('forgejo'),
  feishu: null,
};
