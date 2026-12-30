-- 黑灯产线 BFF 初始化（PostgreSQL 版，幂等：IF NOT EXISTS，可被启动时迁移器重复执行）
-- 说明：原 MySQL 版的 `ON UPDATE CURRENT_TIMESTAMP` 语义由各 UPSERT/UPDATE 语句显式维护时间列（见 sync/integration service）

CREATE TABLE IF NOT EXISTS integration (
  id INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  "key"        VARCHAR(32)  NOT NULL,
  name         VARCHAR(32)  NULL,
  category     VARCHAR(16)  NOT NULL,
  display_name VARCHAR(64)  NOT NULL,
  status       VARCHAR(16)  NOT NULL DEFAULT 'idle',
  config       JSONB        NOT NULL,
  secret_cipher JSONB       NULL,
  secret_hint  VARCHAR(128) NULL,
  last_tested_at TIMESTAMPTZ NULL,
  last_error   TEXT         NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- key 与前端数据源 key 对齐：yunxiao/codeup/flow/jira/gitlab/jenkins/feishu/agentcore（语义=系统类型）
-- name 为实例名（全局唯一）：多实例后每行是一个接入实例；name 缺省时视为 = key（默认实例，向后兼容）
-- category：req | repo | cicd | platform；status：idle | connected | error
-- config：非敏感配置（region、orgId、baseUrl、部署形态、状态映射…）
-- secret_cipher：加密后的凭证 {iv,tag,data}（AES-256-GCM，base64）；secret_hint：凭证掩码提示

-- 多实例化迁移（幂等）：老库补 name 列并回填 name=key，去掉 key 唯一约束，唯一性转移到 name
ALTER TABLE integration ADD COLUMN IF NOT EXISTS name VARCHAR(32);
UPDATE integration SET name = "key" WHERE name IS NULL OR name = '';
ALTER TABLE integration DROP CONSTRAINT IF EXISTS integration_key_key;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_integration_name ON integration (name);

-- 存量自愈：清理历史播种的 idle 默认实例占位行（播种已于 f8c4c2f 移除，存量库未清）。
-- 仅命中「idle + 默认实例名 + 无凭证 + 空 config」的纯占位行（接入/保存/探活过的行不满足条件）；
-- 幂等：重放零触碰。前端只渲染已连接/异常实例，占位行无实例语义。
DELETE FROM integration
WHERE status = 'idle' AND name = "key" AND secret_cipher IS NULL AND config = '{}'::jsonb;

-- HD-WS-004：agentcore 实例退化为纯凭证载体，剥离 config 的 workspaceId/region/workspaceName
-- （ws/region 单一事实源 = 已导入团队 project_agent_team）。幂等：仅命中含残留键的行，重放零触碰；显式 updated_at。
UPDATE integration
SET config = config - 'workspaceId' - 'region' - 'workspaceName', updated_at = NOW()
WHERE "key" = 'agentcore'
  AND (config ? 'workspaceId' OR config ? 'region' OR config ? 'workspaceName');

CREATE TABLE IF NOT EXISTS app_setting (
  "key"      VARCHAR(32)  NOT NULL PRIMARY KEY,
  value      JSONB        NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- 平台级设置（如数据源激活状态 providers、webhook 密钥、阿里云共享凭证 aliyun_credentials）

CREATE TABLE IF NOT EXISTS sync_snapshot (
  "key"       VARCHAR(64)  NOT NULL PRIMARY KEY,
  source      VARCHAR(32)  NOT NULL,
  data        JSONB        NOT NULL,
  item_count  INT          NOT NULL DEFAULT 0,
  last_error  TEXT         NULL,
  synced_at   TIMESTAMPTZ  DEFAULT NOW()
);
-- 同步失败时 synced_at 应为 NULL（表“从未成功同步”）；历史库可能带 NOT NULL，需放宽
ALTER TABLE sync_snapshot ALTER COLUMN synced_at DROP NOT NULL;
-- 外部系统只读同步快照（M2）；项目化后需求快照 key 形如 jira:p2（按项目隔离）

-- HD-WS-004：旧形状 agentcore 快照（顶层 {workspaceId,region}）一次性清除。
-- 幂等：新形状含 workspaces 键，重放零触碰；清除后 GET /api/agents 返回 items:null → 前端既有「首次加载自动同步」拉取新形状。
DELETE FROM sync_snapshot
WHERE source = 'agentcore' AND NOT (data ? 'workspaces');

CREATE TABLE IF NOT EXISTS event_log (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source      VARCHAR(16)  NOT NULL,
  event_type  VARCHAR(16)  NOT NULL,
  ref_key     VARCHAR(128) NOT NULL,
  title       VARCHAR(255) NOT NULL,
  status      VARCHAR(16)  NULL,
  build_no    INT          NULL,
  duration_ms INT          NULL,
  payload     JSONB        NOT NULL,
  occurred_at TIMESTAMPTZ  NOT NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_event UNIQUE (source, ref_key, event_type, build_no, occurred_at)
);
CREATE INDEX IF NOT EXISTS idx_occurred ON event_log (occurred_at);
-- 外部系统实时事件（M3：webhook 接收 + 轮询增量）
-- source：gitlab | jenkins | jira | agentcore | yunxiao | flow；event_type：push | build | issue_status | task | discover | mcp_setup

CREATE TABLE IF NOT EXISTS agent_task (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  instance    VARCHAR(32)  NOT NULL,
  agent_id    VARCHAR(64)  NOT NULL,
  agent_name  VARCHAR(64)  NOT NULL DEFAULT '',
  prompt      TEXT         NOT NULL,
  status      VARCHAR(16)  NOT NULL DEFAULT 'running',
  result_text TEXT         NULL,
  run_id      VARCHAR(64)  NULL,
  thread_id   VARCHAR(64)  NULL,
  duration_ms INT          NULL,
  usage       JSONB        NULL,
  error       TEXT         NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_agent_task_agent ON agent_task (instance, agent_id, id DESC);
-- Agent 任务下发记录（M5：BFF → AgentCore AG-UI 数据面）；status：running | success | error
-- 端点 API Key 仅内存流转，不落库；usage 存模型 token 用量
-- REQ-2026-1047：任务改前/改后对比载荷（归一化 ComparisonDto；NULL = 未提供，历史存量不回填）；幂等加列
ALTER TABLE agent_task ADD COLUMN IF NOT EXISTS comparison JSONB NULL;

CREATE TABLE IF NOT EXISTS project (
  id          INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        VARCHAR(64)  NOT NULL,
  description VARCHAR(255) NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- 研发项目：需求/代码库/Agent/流水线均挂在项目下

-- 项目扩展字段（项目管理）：编码唯一、负责人、状态、更新时间（幂等）
ALTER TABLE project ADD COLUMN IF NOT EXISTS code VARCHAR(32);
ALTER TABLE project ADD COLUMN IF NOT EXISTS owner VARCHAR(64) NOT NULL DEFAULT '';
ALTER TABLE project ADD COLUMN IF NOT EXISTS status VARCHAR(16) NOT NULL DEFAULT 'active';
ALTER TABLE project ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE UNIQUE INDEX IF NOT EXISTS uniq_project_code ON project (code) WHERE code IS NOT NULL AND code <> '';

-- 项目上下文包 P1（docs/design/2026-12-19-project-context-pack.md §2.1）：业务背景长文本，
-- 注入 Agent 任务上下文供理解项目业务全貌；description 保留作 ≤255 字短简介，语义不变
ALTER TABLE project ADD COLUMN IF NOT EXISTS business_context TEXT NOT NULL DEFAULT '';

-- 项目上下文包 P2（设计 §3.1）：项目档案（规则骨架 + 可选 LLM 富化；搭索引刷新便车重建，指纹缓存）
CREATE TABLE IF NOT EXISTS project_profile (
  project_id     INT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  skeleton       JSONB NOT NULL DEFAULT '{}',
  enrich         JSONB NULL,
  glossary       JSONB NOT NULL DEFAULT '[]',
  summary_md     TEXT NOT NULL DEFAULT '',
  map_md         TEXT NOT NULL DEFAULT '',
  fingerprint    VARCHAR(64) NOT NULL DEFAULT '',
  wiki_maturity  REAL NULL,
  wiki_generated BOOLEAN NOT NULL DEFAULT FALSE,
  llm_status     VARCHAR(16) NOT NULL DEFAULT 'none',
  llm_error      VARCHAR(500) NULL,
  generated_at   TIMESTAMPTZ NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- 存量表补外键（P2a 初版漏 FK；先清孤儿再幂等重建约束，重启可重复执行）
DELETE FROM project_profile WHERE project_id NOT IN (SELECT id FROM project);
ALTER TABLE project_profile DROP CONSTRAINT IF EXISTS project_profile_project_id_fkey;
ALTER TABLE project_profile ADD CONSTRAINT project_profile_project_id_fkey
  FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE;

-- 项目上下文包 P3（设计 §4.1）：交付知识台账（append-only；完成时确定性提取，复盘结论人工确认入账）
CREATE TABLE IF NOT EXISTS project_knowledge (
  id         INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id INT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  req_code   VARCHAR(32) NOT NULL DEFAULT '',
  title      VARCHAR(200) NOT NULL DEFAULT '',
  origin     VARCHAR(16) NOT NULL DEFAULT 'delivery',  -- delivery|review|manual
  files      JSONB NOT NULL DEFAULT '[]',
  outcome    VARCHAR(400) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_project_knowledge_project ON project_knowledge (project_id, id DESC);

CREATE TABLE IF NOT EXISTS project_source (
  project_id INT         NOT NULL,
  kind       VARCHAR(8)  NOT NULL,
  provider   VARCHAR(32) NOT NULL,
  locator    JSONB       NOT NULL,
  selected   JSONB       NOT NULL,
  PRIMARY KEY (project_id, kind),
  CONSTRAINT fk_ps_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
);
-- 项目数据源绑定（每项目每类源一行）
-- kind：req | repo | cicd | agent；provider 引用的集成 key
-- locator：绑定型源定位 {projectKey}(Jira) / {spaceId}(云效项目)；selected：挑选型源的选中清单
-- REQ-2026-1014：补更新时间列（幂等，先例见 project 表）；本表 UPDATE/UPSERT 须显式 set updated_at
ALTER TABLE project_source ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- REQ-2026-1014：存量 cicd 绑定「selected 空且非 pick」一律视为未绑定，回填为严格归属 pick。
-- 幂等：回填后 mode='pick'，重放 WHERE 不再命中（零触碰）；显式 updated_at；jsonb_set 保留 locator 其余键。
-- selected 为 JSONB NOT NULL：非数组（如 'null'）按空清单处理，与前端 Array.isArray 口径一致。
UPDATE project_source
SET locator = jsonb_set(locator, '{mode}', '"pick"'::jsonb), updated_at = NOW()
WHERE kind = 'cicd'
  AND (jsonb_typeof(selected) <> 'array' OR selected = '[]'::jsonb)
  AND COALESCE(locator->>'mode', '') <> 'pick';

-- 默认实例占位行（idle）不再预置：接入时留空实例名即按需创建默认实例（connectIntegration 的 INSERT ... ON CONFLICT DO UPDATE）。
-- 前端「数据源接入」只渲染已连接/异常实例，「添加 X 实例」为唯一入口；预置 idle 行会产生「未连接」幽灵行。
-- （历史：此处曾播种 9 条 idle 默认实例，已移除；存量库如需清理可执行 DELETE ... WHERE status='idle' AND name="key"）

INSERT INTO app_setting ("key", value) VALUES
  ('providers', '{"req":"yunxiao","repo":"codeup","cicd":"flow"}'::jsonb),
  ('webhook_secrets', '{"gitlab":"","jenkins":"","jira":"","tapd":""}'::jsonb),
  ('webhook_req_settings', '{"autoEnqueue":{}}'::jsonb)
ON CONFLICT ("key") DO NOTHING;

-- 存量库补齐需求 Webhook 密钥键（只补不覆盖，幂等）。
-- 说明：云效 Webhook 的 secret 键 = 云效组织名（默认组织 = 'default'，命名组织 = 组织名），
-- 由保存动作按需写入，无需预置；Jira/TAPD 键 = 集成实例名（默认实例 = 'jira' / 'tapd'）。
UPDATE app_setting SET value = value || '{"jira":""}'::jsonb WHERE "key" = 'webhook_secrets' AND NOT value ? 'jira';
UPDATE app_setting SET value = value || '{"tapd":""}'::jsonb WHERE "key" = 'webhook_secrets' AND NOT value ? 'tapd';

CREATE TABLE IF NOT EXISTS app_user (
  id            INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username      VARCHAR(32)  NOT NULL,
  display_name  VARCHAR(64)  NOT NULL DEFAULT '',
  email         VARCHAR(128) NOT NULL DEFAULT '',
  role          VARCHAR(16)  NOT NULL DEFAULT 'member',
  status        VARCHAR(16)  NOT NULL DEFAULT 'active',
  password_hash VARCHAR(255) NOT NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- 平台账号：用户名大小写不敏感唯一；password_hash 为 scrypt 哈希（scrypt:N:r:p:salt:hash）
-- role：admin | member；status：active | disabled

CREATE UNIQUE INDEX IF NOT EXISTS uniq_user_username ON app_user (LOWER(username));

CREATE TABLE IF NOT EXISTS user_session (
  token_hash VARCHAR(64) NOT NULL PRIMARY KEY,
  user_id    INT         NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_session_user FOREIGN KEY (user_id) REFERENCES app_user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_session_user ON user_session (user_id);
-- 登录会话：落库的是随机会话令牌的 SHA-256 摘要（防库泄露泄令牌），默认 7 天过期

CREATE TABLE IF NOT EXISTS project_member (
  project_id INT         NOT NULL,
  user_id    INT         NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (project_id, user_id),
  CONSTRAINT fk_pm_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_pm_user    FOREIGN KEY (user_id)    REFERENCES app_user(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_pm_user ON project_member (user_id);
-- 用户 ↔ 项目授权：行存在即该用户可见该项目（普通成员仅能看到被授权的项目，admin 可见全部）；
-- project_role 细分角色（REQ-2026-1489）：developer = 需求类写操作，viewer = 仅浏览；
-- 项目管理权归 admin 与项目负责人（owner 匹配），不再由授权行本身赋予
-- REQ-2026-1727：新增 line_admin = 产线管理员（rank 与 manager 同档，所辖产线内配置管理；
-- 跨产线隔离由授权行按 project_id 隔离天然保证）。VARCHAR(16) 容量足够、无 CHECK 约束，零 DDL 语句变更。
-- REQ-2026-1489：项目授权角色细分（developer | viewer）。
-- PG11+ 带 DEFAULT 的 ADD COLUMN 会瞬时为存量行填充默认值：存量授权行即回填 developer，
-- 保持其需求类操作能力（项目管理类操作按需求目标收回，见 docs/design/2026-12-12-req-2026-1489-project-member-roles.md §6）
ALTER TABLE project_member ADD COLUMN IF NOT EXISTS project_role VARCHAR(16) NOT NULL DEFAULT 'developer';
-- 补 updated_at 列（本表此前只有 created_at）；此后一切 UPDATE/UPSERT 显式刷新（AGENTS.md DB 规范）
ALTER TABLE project_member ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE TABLE IF NOT EXISTS project_agent_team (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   INT         NOT NULL,
  instance     VARCHAR(32) NOT NULL,
  region       VARCHAR(24) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL,
  team_id      VARCHAR(64) NOT NULL,
  team_name    VARCHAR(128) NOT NULL,
  members      JSONB       NOT NULL,
  verified_by  VARCHAR(64) NOT NULL,
  verified_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  access_token_cipher JSONB   NULL,
  matrix_user_id      VARCHAR(128) NULL,
  matrix_domain       VARCHAR(128) NULL,
  token_updated_at    TIMESTAMPTZ NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_pat_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT uniq_pat_team  UNIQUE (project_id, instance, team_id)
);
ALTER TABLE project_agent_team ADD COLUMN IF NOT EXISTS access_token_cipher JSONB NULL;
ALTER TABLE project_agent_team ADD COLUMN IF NOT EXISTS matrix_user_id VARCHAR(128) NULL;
ALTER TABLE project_agent_team ADD COLUMN IF NOT EXISTS matrix_domain VARCHAR(128) NULL;
ALTER TABLE project_agent_team ADD COLUMN IF NOT EXISTS token_updated_at TIMESTAMPTZ NULL;
-- 项目导入的 AgentCore 团队（M7）：members 为成员快照 {agents:[{agentId,name,teamRole,status,role?,roleSource?}], users:[{userId,name,teamRole}]}
-- role=岗位角色徽标（自动打标/手动修改）；roleSource='manual'|'auto'（REQ-2026-1041，存 JSONB 零 DDL；历史行缺省视同 auto）
-- instance = 项目 agent 源绑定的 agentcore 实例名；verified_by = 验证密码时选择的用户名
-- access_token_cipher = SSO 登录得到的 Matrix access_token（加密保存，禁止外传/落日志）；matrix_* = 调用 AgentTeams Task API 的身份

CREATE TABLE IF NOT EXISTS cloud_resource (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id    INT          NOT NULL,
  resource_type VARCHAR(16)  NOT NULL,
  region        VARCHAR(32)  NOT NULL DEFAULT '',
  instance_id   VARCHAR(192) NOT NULL,
  name          VARCHAR(192) NOT NULL DEFAULT '',
  endpoint      VARCHAR(255) NULL,
  secret_cipher JSONB        NULL,
  secret_hint   VARCHAR(128) NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_cr_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT uniq_cr_instance UNIQUE (project_id, resource_type, instance_id)
);
ALTER TABLE cloud_resource ADD COLUMN IF NOT EXISTS spec        VARCHAR(64)  NULL;
ALTER TABLE cloud_resource ADD COLUMN IF NOT EXISTS public_ip   VARCHAR(128) NULL;
ALTER TABLE cloud_resource ADD COLUMN IF NOT EXISTS private_ip  VARCHAR(128) NULL;
ALTER TABLE cloud_resource ADD COLUMN IF NOT EXISTS vpc_id      VARCHAR(64)  NULL;
ALTER TABLE cloud_resource ADD COLUMN IF NOT EXISTS connection_type VARCHAR(8) NOT NULL DEFAULT 'public';
-- 项目导入的阿里云基础设施资源（云资源 TAB）：ecs | rds | acr | ack(K8S 托管集群) | vpc(Agent 团队自动补录)
-- region = 阿里云地域（kubeconfig 导入的 ACK 为空）；instance_id = 实例/集群 ID（VPC 为 vpcId；kubeconfig 导入时为派生 id；ACR 个人版为 acr-personal-<region>）
-- endpoint = 所选连接方式（connection_type）对应的连接地址：private=私网/内网地址，public=公网地址（ECS IP / RDS 连接串:端口 / ACK API Server / ACR 域名 / VPC 的 vSwitch 列表）
-- connection_type = 连接方式 private|public（存量与云手机/VPC 缺省 public；云手机/VPC 为占位默认，无连接语义）；值域由路由 zod 枚举保证，不加 DB CHECK（migrator 按 ;\n 切分，无法安全执行 DO $$ 块）
-- secret_cipher = 加密凭证：ECS/RDS 存 {userName,password}，ACK（粘贴与列表导入）存 kubeconfig 原文；ACR、VPC、云手机为 NULL
-- spec/public_ip/private_ip/vpc_id = 实例详情（导入时抓取）：规格 / 公网IP / 私网IP / 所属VPC；无对应信息时留空

-- ============================================================
-- 需求实体（Phase 1）：本地创建的需求落库，可关联 AgentCore 下发任务并回写状态
-- 外部需求（云效/Jira）同步时也 upsert 进本表，共用同一状态机与下发链路
-- ============================================================

CREATE SEQUENCE IF NOT EXISTS requirement_code_seq START 1000;

CREATE TABLE IF NOT EXISTS requirement (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code           VARCHAR(32)  NOT NULL UNIQUE,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  title          VARCHAR(200) NOT NULL,
  description    TEXT         NOT NULL DEFAULT '',
  acceptance     TEXT         NOT NULL DEFAULT '',
  priority       VARCHAR(4)   NOT NULL DEFAULT 'P2',
  status         VARCHAR(16)  NOT NULL DEFAULT 'review',
  owner          VARCHAR(64)  NOT NULL DEFAULT '',
  source         VARCHAR(16)  NOT NULL DEFAULT 'local',
  external_id    VARCHAR(128) NULL,
  agent_id       VARCHAR(64)  NULL,
  agent_instance VARCHAR(32)  NULL,
  team_task_id   VARCHAR(64)  NULL,
  sent_at        TIMESTAMPTZ  NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_req_status CHECK (status IN ('review','sent','designing','done','dev','test','deploy','cancelled'))
);
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS team_task_id VARCHAR(64) NULL;
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS sent_at TIMESTAMPTZ NULL;
-- REQ-2026-1442：需求首次进入成功终态 done 的时刻；cancelled 不计；首次写入后不覆盖（REQ-2026-1740：online 并入 done）
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ NULL;
-- REQ-2026-1507：创建时用户想法原文（纯文本，仅创建写入；历史/外部需求为空串 → 前端显式占位）
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS idea TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_req_project_status ON requirement (project_id, status, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_req_external ON requirement (source, external_id) WHERE external_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS requirement_event (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id BIGINT      NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  event_type     VARCHAR(32) NOT NULL,
  status         VARCHAR(16) NULL,
  message        TEXT        NOT NULL DEFAULT '',
  payload        JSONB       NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE requirement_event ALTER COLUMN event_type TYPE VARCHAR(32);
CREATE INDEX IF NOT EXISTS idx_req_event ON requirement_event (requirement_id, id DESC);

-- REQ-2026-1740：online 并入 done——幂等迁移（守卫 UPDATE，重放 0 行）。
-- 重放顺序硬约束：必须先于 ck_req_status 八态重建（存量 online 行先转 done 再收紧 CHECK），
-- 且先于 1442/B1/B5 全部消费 status 的存量回填（回填读到的恒为 done）。completed_at 不动（COALESCE 首次语义保留）。
UPDATE requirement SET status = 'done', updated_at = NOW() WHERE status = 'online';
UPDATE requirement_event SET status = 'done' WHERE status = 'online';
ALTER TABLE requirement DROP CONSTRAINT IF EXISTS ck_req_status;
ALTER TABLE requirement ADD CONSTRAINT ck_req_status CHECK (status IN ('review','sent','designing','done','dev','test','deploy','cancelled'));

-- REQ-2026-1442 历史回填：取时间线中首次 done 事件时刻；只填 NULL 行，可重启重放；updated_at 显式保留原值（REQ-2026-1740：online 事件已迁移为 done）
UPDATE requirement r
SET completed_at = e.first_done_at, updated_at = r.updated_at
FROM (
  SELECT requirement_id, MIN(created_at) AS first_done_at
  FROM requirement_event
  WHERE status = 'done'
  GROUP BY requirement_id
) e
WHERE r.id = e.requirement_id AND r.completed_at IS NULL;

ALTER TABLE agent_task ADD COLUMN IF NOT EXISTS requirement_id BIGINT REFERENCES requirement(id) ON DELETE SET NULL;
ALTER TABLE agent_task ADD COLUMN IF NOT EXISTS project_id INT;
CREATE INDEX IF NOT EXISTS idx_agent_task_req ON agent_task (requirement_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_agent_task_running_req
  ON agent_task (requirement_id) WHERE requirement_id IS NOT NULL AND status = 'running';

-- REQ-2026-1474 历史回填：单兵已下发需求 sent_at 取最近一次 'dispatched' 时间线事件时刻（MAX，与「最近一次」口径统一）；
-- 无 dispatched 事件的行兜底取 MAX(agent_task.created_at)；只填 sent_at IS NULL 行，可重启重放；updated_at 显式保留原值
UPDATE requirement r
SET sent_at = e.last_dispatched_at, updated_at = r.updated_at
FROM (
  SELECT requirement_id, MAX(created_at) AS last_dispatched_at
  FROM requirement_event
  WHERE event_type = 'dispatched'
  GROUP BY requirement_id
) e
WHERE r.id = e.requirement_id AND r.sent_at IS NULL;

UPDATE requirement r
SET sent_at = t.last_task_at, updated_at = r.updated_at
FROM (
  SELECT requirement_id, MAX(created_at) AS last_task_at
  FROM agent_task
  WHERE requirement_id IS NOT NULL
  GROUP BY requirement_id
) t
WHERE r.id = t.requirement_id AND r.sent_at IS NULL;

-- ============================================================
-- 需求完成后 Agent 执行复盘（REQ-2026-1046 P0，设计 §7.1/§12）：
-- 分析引擎 = 独立只读复盘智能体 agent-reviewer（经其挂载的 agent-review MCP 采集证据），
-- BFF 只做触发/prompt 组装/AG-UI 下发/报告落库/展示。本单仅 agent_review 一张表
-- （agent_task_event 原始 SSE 落库、agent_review_suggestion 回写通道均为后续独立单，不在本单）。
-- status：running | success | error；findings/evidence 存 reviewer 报告的结构化摘要，可空。
-- 并发兜底：uniq_review_running_req 部分唯一索引保证同一需求至多一条 running 复盘。
-- ============================================================

CREATE TABLE IF NOT EXISTS agent_review (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id BIGINT NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id     INT    NULL,
  instance       VARCHAR(32) NOT NULL,
  team_id        VARCHAR(64) NULL,
  team_task_id   VARCHAR(64) NULL,
  status         VARCHAR(16) NOT NULL DEFAULT 'running',  -- running|success|error
  report_md      TEXT   NULL,
  findings       JSONB  NOT NULL DEFAULT '[]'::jsonb,     -- 规则命中+证据引用
  evidence       JSONB  NOT NULL DEFAULT '{}'::jsonb,     -- 采集摘要（聊天/span 统计，不存全量）
  error          TEXT   NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_review_running_req
  ON agent_review (requirement_id) WHERE status = 'running';

-- REQ-2026-1471：复盘结构化时间线（BFF 从 Task API 确定性组装，非 LLM 产出）；
-- NULL = 无结构化数据（旧复盘/组装失败），前端回落 pre-wrap 纯文本。
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS timeline JSONB NULL;

-- ============================================================
-- 需求管理队列：一个项目一个队列，「发送需求队列」先入队、串行派发给团队 TL
-- status：pending 排队中 | sent 已发送(执行中) | completed 已完成 | failed 失败(阻塞) | cancelled 已取消(历史，REQ-2026-1468)
-- ============================================================

CREATE TABLE IF NOT EXISTS requirement_queue (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  position       INT          NOT NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'pending',
  team_task_id   VARCHAR(64)  NULL,
  team_id        VARCHAR(64)  NULL,
  team_name      VARCHAR(128) NULL,
  attempt        INT          NOT NULL DEFAULT 1,
  error          VARCHAR(500) NULL,
  enqueued_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  sent_at        TIMESTAMPTZ  NULL,
  completed_at   TIMESTAMPTZ  NULL,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_rq_req UNIQUE (project_id, requirement_id)
);
CREATE INDEX IF NOT EXISTS idx_req_queue_project ON requirement_queue (project_id, position);

-- ============================================================
-- 外部需求排除清单（HD-BUG-010）：按项目排除外部需求，不影响源系统
-- 唯一键 (project_id, source, code)；external_id 可空，作为附加匹配键
-- （兼容本地行 code 被加来源后缀、而外部编号为原始编号的情形）
-- 生效范围：删除外部需求时自动写入；Webhook 接收入库前按本表跳过，已移除的需求不再入库
-- ============================================================

CREATE TABLE IF NOT EXISTS requirement_exclusion (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  source      VARCHAR(16)  NOT NULL,
  code        VARCHAR(32)  NOT NULL,
  external_id VARCHAR(128) NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_req_exclusion UNIQUE (project_id, source, code)
);
CREATE INDEX IF NOT EXISTS idx_req_exclusion_project ON requirement_exclusion (project_id, source);
CREATE INDEX IF NOT EXISTS idx_req_exclusion_ext ON requirement_exclusion (project_id, source, external_id) WHERE external_id IS NOT NULL;

-- ============================================================
-- 需求 Webhook 投递记录：外部系统（云效/Jira/TAPD）推送的原始载荷、发送者地址与回执预留。
-- 每收到一次推送落一条（含非「创建」事件），便于审计、去重排查与将来「向发送者回执」。
-- ============================================================
CREATE TABLE IF NOT EXISTS webhook_delivery (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source          VARCHAR(16)  NOT NULL,                     -- yunxiao | jira
  instance        VARCHAR(32)  NOT NULL,                     -- 实例名（云效=组织名，Jira=集成实例名）
  event_type      VARCHAR(64)  NOT NULL,                     -- 外部事件类型（如 jira:issue_created）
  external_id     VARCHAR(128) NULL,                         -- 归一化后的外部需求 ID
  project_id      INT          NULL REFERENCES project(id) ON DELETE SET NULL,
  requirement_id  BIGINT       NULL REFERENCES requirement(id) ON DELETE SET NULL,
  sender_addr     VARCHAR(64)  NULL,                         -- 发送者远端地址（IP，含代理转发）
  sender_meta     JSONB        NOT NULL DEFAULT '{}'::jsonb, -- 发送者标识（workspace/项目/触发用户等）
  receipt_to      VARCHAR(255) NULL,                         -- 回执目标（预留；源系统未提供时为 NULL）
  receipt_status  VARCHAR(16)  NOT NULL DEFAULT 'none',      -- none | pending | sent | failed
  handle_status   VARCHAR(16)  NOT NULL DEFAULT 'ok',        -- ok | skipped | error
  error           TEXT         NULL,
  raw_payload     JSONB        NOT NULL DEFAULT '{}'::jsonb, -- 原始 payload 全文（供排查）
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_whd_source_ext ON webhook_delivery (source, external_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whd_created ON webhook_delivery (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_whd_created ON webhook_delivery (created_at DESC);

-- ============================================================
-- REQ-2026-1750：自定义协议 Webhook 通道（一行一通道；secret 信封加密；映射规则纯数据）。
-- 设计契约：docs/design/2026-12-26-req-2026-1750-custom-webhook-protocol.md §6.1。
-- 通道名 = URL 路径段（/api/webhooks/custom/<name>）= requirement.source 后缀（custom-<name>）。
-- ============================================================
CREATE TABLE IF NOT EXISTS webhook_channel (
  id            INT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name          VARCHAR(32)  NOT NULL UNIQUE,
  display_name  VARCHAR(64)  NOT NULL DEFAULT '',
  project_id    INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,  -- 绑定项目（创建后不可变）
  secret_cipher JSONB        NOT NULL,                     -- AES-256-GCM 信封（sealSecret），绝不存明文
  secret_hint   VARCHAR(32)  NOT NULL DEFAULT '',          -- maskHint 掩码（DTO 展示）
  mapping       JSONB        NOT NULL,                     -- 映射规则（JSONPath-lite，zod 校验后落库）
  locator_value VARCHAR(128) NULL,                         -- 期望 locator 值（可选校验）
  enabled       BOOLEAN      NOT NULL DEFAULT TRUE,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- source 列宽放宽（VARCHAR(16)→VARCHAR(64)）：容纳 'custom-<channel>'（7+32=39）。
-- 幂等：重复执行为无操作；varchar 放宽不触发表重写、不失效 uniq_req_external 索引；
-- 既有值（local/yunxiao/jira*/tapd*，均 ≤16）逐字不变。先例：sync_snapshot ALTER COLUMN DROP NOT NULL。
ALTER TABLE requirement ALTER COLUMN source TYPE VARCHAR(64);
ALTER TABLE requirement_exclusion ALTER COLUMN source TYPE VARCHAR(64);

-- 投递记录按 (source, instance) 排查（自定义通道 = source='custom' + instance=通道名）
CREATE INDEX IF NOT EXISTS idx_whd_source_instance ON webhook_delivery (source, instance, id DESC);

-- ============================================================
-- 部署协调（P1）：环境部署/验证租约
-- env：integration 集成环境（随 main 自动部署，ns heideng）| verification 验证环境（稳定供 QA，ns heideng-verify）
-- purpose：deploy 部署 | verify 验证；生效 = released_at IS NULL AND expires_at > NOW()（以 DB 时间为准）
-- 规则：同环境至多一个生效 deploy 租约；verification 有 verify 占用时禁止 deploy；
--       deploy 期间禁止新 verify；verify 可多个并行且仅限 verification。
-- TTL 过期自动失效，无需清理任务；同持有者重复 acquire = 续期（心跳）。
-- ============================================================
CREATE TABLE IF NOT EXISTS deploy_lease (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  env         VARCHAR(16)  NOT NULL,
  purpose     VARCHAR(16)  NOT NULL,
  holder      VARCHAR(64)  NOT NULL,
  note        VARCHAR(200) NOT NULL DEFAULT '',
  acquired_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  expires_at  TIMESTAMPTZ  NOT NULL,
  released_at TIMESTAMPTZ  NULL,
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_lease_env CHECK (env IN ('integration','verification') OR env ~ '^verification-[0-9]{1,2}$'),
  CONSTRAINT ck_lease_purpose CHECK (purpose IN ('deploy','verify'))
);
CREATE INDEX IF NOT EXISTS idx_lease_active ON deploy_lease (env, expires_at) WHERE released_at IS NULL;

-- ============================================================
-- 需求转发记录：本地需求转发到外部需求平台（目标地址 = 平台类型 + 实例 + 目标项目）
-- target_type：yunxiao（云效 Projex 项目）；未来新增平台（jira 等）只加类型值，不改表结构
-- instance：目标平台实例名（云效 = 云效实例名，默认实例为 'default'）
-- target_id / target_name：目标地址键与显示名（云效 = 项目 spaceId / 项目名；Jira = projectKey / 项目名）
-- external_id / external_code：转发后在目标平台生成的工作项 ID 与编号（Webhook 回声识别 + 详情页展示）
-- status：pending 转发中 | success 已转发 | failed 转发失败（可在详情页重试，重试复用同一行）
-- 删除本地需求时级联删除转发记录，不影响目标平台中已创建的工作项
-- ============================================================

CREATE TABLE IF NOT EXISTS requirement_forward (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  target_type    VARCHAR(16)  NOT NULL,
  instance       VARCHAR(32)  NOT NULL,
  target_id      VARCHAR(64)  NOT NULL,
  target_name    VARCHAR(128) NOT NULL DEFAULT '',
  external_id    VARCHAR(128) NULL,
  external_code  VARCHAR(64)  NULL,
  status         VARCHAR(16)  NOT NULL DEFAULT 'pending',
  error          TEXT         NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- 同一需求对同一目标地址只保留一条转发记录
CREATE UNIQUE INDEX IF NOT EXISTS uniq_req_forward_target
  ON requirement_forward (requirement_id, target_type, instance, target_id);
-- Webhook 回声按（平台, 实例, 外部 ID）精确反查本地需求；一个外部工作项只能对应一条转发记录
CREATE UNIQUE INDEX IF NOT EXISTS uniq_req_forward_external
  ON requirement_forward (target_type, instance, external_id) WHERE external_id IS NOT NULL;

-- ============================================================
-- 需求依赖分析（基于 codegraph 代码图谱）：队列条目分析状态 + 依赖关系
-- dep_status：none 未分析（存量）| analyzing 分析中 | done 分析完成 | failed 分析失败
--              | waiting 等待代码索引更新（非失败，索引刷新结束后自动重新分析）
-- 分析失败 / 未分析 / 等待代码索引更新的条目按原串行规则派发（前面无未完成条目才派发），不会卡死队列
-- ============================================================

ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS dep_status VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS dep_analyzed_at TIMESTAMPTZ NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS dep_error VARCHAR(500) NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS footprint JSONB NULL;

-- 依赖边：entry_id（依赖方队列条目）等待 depends_on_requirement_id（被依赖需求）开发完成
-- reason_kind：code 代码足迹重叠/调用相邻 | concept 共用尚未出现在代码中的新概念 | mention 文本明确引用需求编号 | manual 人工添加
-- state：pending 生效中 | released 已解除（人工忽略 / 立即派发时越过）；是否满足按被依赖需求状态实时计算
CREATE TABLE IF NOT EXISTS requirement_dependency_edge (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id INT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  entry_id BIGINT NOT NULL REFERENCES requirement_queue(id) ON DELETE CASCADE,
  requirement_id BIGINT NOT NULL,
  depends_on_requirement_id BIGINT NOT NULL,
  reason_kind VARCHAR(16) NOT NULL,
  evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
  origin VARCHAR(8) NOT NULL DEFAULT 'auto',
  state VARCHAR(16) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_req_dep UNIQUE (entry_id, depends_on_requirement_id)
);
CREATE INDEX IF NOT EXISTS idx_req_dep_entry ON requirement_dependency_edge (entry_id);
CREATE INDEX IF NOT EXISTS idx_req_dep_target ON requirement_dependency_edge (depends_on_requirement_id);

-- REQ-2026-1614：依赖边强度分级（additive，零回填；NULL=未分级旧边，读取与派发按强依赖处理）
-- strength：auto 判定强度（strong/weak），仅分析 upsert 写（无人工标记时）
-- manual_strength：人工决定（strong/weak），粘性——refresh 永不覆盖；人工添加依赖写 strong
-- manual_by/manual_at：操作者与时刻（审计）；无 UPDATE 回填、无队列改写、无索引变更
ALTER TABLE requirement_dependency_edge ADD COLUMN IF NOT EXISTS strength VARCHAR(8) NULL;
ALTER TABLE requirement_dependency_edge ADD COLUMN IF NOT EXISTS manual_strength VARCHAR(8) NULL;
ALTER TABLE requirement_dependency_edge ADD COLUMN IF NOT EXISTS manual_by VARCHAR(64) NULL;
ALTER TABLE requirement_dependency_edge ADD COLUMN IF NOT EXISTS manual_at TIMESTAMPTZ NULL;

-- 项目代码索引状态：一个项目一个 codegraph 索引（根目录 = 工作区/<项目>，其下为各代码库目录）
-- state：empty 未建立 | syncing 同步中 | ready 可用 | error 失败
CREATE TABLE IF NOT EXISTS project_code_index (
  project_id INT PRIMARY KEY REFERENCES project(id) ON DELETE CASCADE,
  state VARCHAR(16) NOT NULL DEFAULT 'empty',
  indexed_at TIMESTAMPTZ NULL,
  file_count INT NOT NULL DEFAULT 0,
  node_count INT NOT NULL DEFAULT 0,
  edge_count INT NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  last_trigger VARCHAR(16) NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- REQ-2026-1703：索引失败分类（additive，零回填；NULL = 无失败/未分类/历史数据）
-- error_kind：permission 仓库权限不足 | connection 平台连接失败 | not_found 地址或分支不存在
--             timeout 拉取超时 | engine CodeGraph 组件异常 | disk 磁盘空间不足
-- last_error 存对应用户可读分类文案；底层错误原文仅留服务端日志
ALTER TABLE project_code_index ADD COLUMN IF NOT EXISTS error_kind VARCHAR(16) NULL;

-- 项目代码库同步状态：dir = 索引根下的目录名；branch 为空 = 跟随平台默认分支，branch_locked = 人工指定
CREATE TABLE IF NOT EXISTS project_code_repo (
  id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id INT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  provider VARCHAR(32) NOT NULL,
  repo_id VARCHAR(64) NOT NULL,
  name VARCHAR(255) NOT NULL DEFAULT '',
  dir VARCHAR(255) NOT NULL DEFAULT '',
  branch VARCHAR(128) NOT NULL DEFAULT '',
  branch_locked BOOLEAN NOT NULL DEFAULT false,
  head_sha VARCHAR(64) NOT NULL DEFAULT '',
  file_count INT NOT NULL DEFAULT 0,
  synced_at TIMESTAMPTZ NULL,
  last_error TEXT NULL,
  enabled BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_pcr UNIQUE (project_id, provider, repo_id)
);

-- ============================================================
-- REQ-2026-1508：需求执行历史（追加式，只增不删）
-- 每次派发追加一行 running；终态收敛只把 running 改为终态，绝不覆盖已有终态、绝不删行。
-- requirement.team_task_id 保持「当前活跃任务」语义不变（幂等守卫），本表专职历史记录与展示。
-- channel：team 团队任务（task_id=AgentTeams taskId）| solo 单兵任务（task_id=agent_task.id 文本）
-- outcome：running 执行中 | success 成功 | failed 失败（含重启中断/超时守护） | cancelled 已取消
-- 防重复唯一键 uniq_req_exec：挂钩重复调用/网络重试/回填重放全部经 ON CONFLICT DO NOTHING 去重
-- ============================================================
CREATE TABLE IF NOT EXISTS requirement_execution (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  channel        VARCHAR(8)   NOT NULL,
  task_id        VARCHAR(64)  NOT NULL,
  team_name      VARCHAR(128) NULL,
  attempt        INT          NOT NULL DEFAULT 1,
  sent_at        TIMESTAMPTZ  NULL,
  finished_at    TIMESTAMPTZ  NULL,
  outcome        VARCHAR(16)  NOT NULL DEFAULT 'running',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_req_exec_channel CHECK (channel IN ('team','solo')),
  CONSTRAINT ck_req_exec_outcome CHECK (outcome IN ('running','success','failed','cancelled')),
  CONSTRAINT uniq_req_exec UNIQUE (requirement_id, channel, task_id)
);
CREATE INDEX IF NOT EXISTS idx_req_exec_req ON requirement_execution (requirement_id, id DESC);

-- REQ-2026-1508 回填 B1：团队主路径/在途（需求行活跃字段 → 历史；done/在途需求启动即有历史）
-- attempt/team_name 取当前队列行尽力而为（重试后归属可能偏大，设计 §4 取舍 3）；重放撞唯一键 no-op
INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome)
SELECT r.id, r.project_id, 'team', r.team_task_id, q.team_name, COALESCE(q.attempt, 1), r.sent_at,
       CASE WHEN r.status IN ('done','cancelled') THEN COALESCE(r.completed_at, r.updated_at) ELSE NULL END,
       CASE WHEN r.status = 'done' THEN 'success' WHEN r.status = 'cancelled' THEN 'cancelled' ELSE 'running' END
FROM requirement r
LEFT JOIN requirement_queue q ON q.project_id = r.project_id AND q.requirement_id = r.id
WHERE r.team_task_id IS NOT NULL
ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING;

-- REQ-2026-1508 回填 B2：团队 cancelled（requirement_event.payload.taskId；覆盖 team_task_id 已被清空的需求）
-- 每条 agent_team_task_cancelled 事件回填一行；sent_at 取同 taskId 的 created 事件时刻（LATERAL 尽力而为）
INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome)
SELECT r.id, r.project_id, 'team', ev.task_id, NULL, COALESCE(q.attempt, 1), cr.created_at, ev.created_at, 'cancelled'
FROM (
  SELECT requirement_id, payload->>'taskId' AS task_id, created_at
  FROM requirement_event
  WHERE event_type = 'agent_team_task_cancelled' AND payload->>'taskId' IS NOT NULL AND payload->>'taskId' <> ''
) ev
JOIN requirement r ON r.id = ev.requirement_id
LEFT JOIN requirement_queue q ON q.project_id = r.project_id AND q.requirement_id = r.id
LEFT JOIN LATERAL (
  SELECT created_at FROM requirement_event
  WHERE requirement_id = ev.requirement_id AND event_type = 'agent_team_task_created' AND payload->>'taskId' = ev.task_id
  ORDER BY id DESC LIMIT 1
) cr ON TRUE
ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING;

-- REQ-2026-1508 回填 B3：单兵（agent_task 全量历史执行，不限 online）
-- task_id=行 id 文本（与挂钩写入口径逐字一致）；attempt=按 id 升序序号（重放稳定）；project_id 早期行回落需求行
INSERT INTO requirement_execution (requirement_id, project_id, channel, task_id, team_name, attempt, sent_at, finished_at, outcome)
SELECT t.requirement_id, COALESCE(t.project_id, r.project_id), 'solo', t.id::text, NULL,
       ROW_NUMBER() OVER (PARTITION BY t.requirement_id ORDER BY t.id),
       t.created_at,
       CASE WHEN t.status = 'running' THEN NULL ELSE t.updated_at END,
       CASE t.status WHEN 'success' THEN 'success' WHEN 'error' THEN 'failed' ELSE 'running' END
FROM agent_task t
JOIN requirement r ON r.id = t.requirement_id
WHERE t.requirement_id IS NOT NULL
ON CONFLICT ON CONSTRAINT uniq_req_exec DO NOTHING;

-- REQ-2026-1508 自愈 B4：取消事件已存在但历史仍 running → cancelled（兜底挂钩 best-effort 失败窗口）
UPDATE requirement_execution e
SET outcome = 'cancelled', finished_at = ev.last_cancelled_at, updated_at = NOW()
FROM (
  SELECT requirement_id, payload->>'taskId' AS task_id, MAX(created_at) AS last_cancelled_at
  FROM requirement_event
  WHERE event_type = 'agent_team_task_cancelled' AND payload->>'taskId' IS NOT NULL AND payload->>'taskId' <> ''
  GROUP BY requirement_id, payload->>'taskId'
) ev
WHERE e.channel = 'team' AND e.outcome = 'running'
  AND e.requirement_id = ev.requirement_id AND e.task_id = ev.task_id;

-- REQ-2026-1508 自愈 B5：需求已终态（done/cancelled）但团队历史仍 running → 按需求终态收敛（REQ-2026-1740：online 并入 done）
-- 安全性：终态下无合法在途执行（重新下发必经 review，状态机零改动）；只改 running，绝不覆盖终态
UPDATE requirement_execution e
SET outcome = CASE WHEN r.status = 'done' THEN 'success' ELSE 'cancelled' END,
    finished_at = COALESCE(r.completed_at, r.updated_at), updated_at = NOW()
FROM requirement r
WHERE e.requirement_id = r.id AND e.channel = 'team' AND e.outcome = 'running'
  AND r.status IN ('done','cancelled');

-- REQ-2026-1508 自愈 B6：agent_task 已终态但单兵历史仍 running（重启中断/超时守护/回写失败窗口）→ 按任务终态收敛
-- 数字守卫保证 ::bigint 转换永不抛错（solo task_id 写入源恒为数字 id，防御性兜底）
UPDATE requirement_execution e
SET outcome = CASE t.status WHEN 'success' THEN 'success' ELSE 'failed' END,
    finished_at = t.updated_at, updated_at = NOW()
FROM agent_task t
WHERE e.channel = 'solo' AND e.outcome = 'running' AND e.task_id ~ '^[0-9]+$'
  AND t.id = e.task_id::bigint AND t.status <> 'running';

-- ============================================================
-- REQ-2026-1509：需求执行 token 用量（usage JSONB，对齐 REQ-2026-1508 执行历史口径）
-- 单兵：终态收敛 finishExecution solo 分支抄写 agent_task.usage（只补空不覆盖）；
-- 团队：一期无上游 usage 来源（实测 Task API 三端点不携带 usage/token 字段），usage 恒 NULL，前端显「—」+中文口径说明，不造数。
-- 存量：B7 幂等回填（只补空、绝不覆盖已有 usage；显式 updated_at，UTC）。
-- ============================================================
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS usage JSONB NULL;

-- REQ-2026-1509 回填 B7：单兵存量 agent_task.usage 抄写入执行历史（只补空不覆盖；重放幂等）
-- 数字守卫保证 ::bigint 转换永不抛错（solo task_id 写入源恒为数字 id，防御性兜底，与 B6 同口径）
UPDATE requirement_execution e
SET usage = t.usage, updated_at = NOW()
FROM agent_task t
WHERE e.channel = 'solo' AND e.usage IS NULL AND t.usage IS NOT NULL
  AND e.task_id ~ '^[0-9]+$' AND t.id = e.task_id::bigint;

