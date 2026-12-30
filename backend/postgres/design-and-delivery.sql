-- ============================================================
-- REQ-2026-1512：需求设计资料（清单/文件/版本/SHA-256/上传人与时间）
-- 设计：docs/design/2026-12-14-req-2026-1512-design-assets.md §4
-- 字节存 BYTEA（容器无持久卷，RDS 为唯一持久存储）；版本行与清单行不可变，历史证据不覆盖。
-- 上传人/固定人存用户名快照（仿 requirement.owner 先例），不建 app_user 外键——账号删除不级联删资料。
-- 全部 additive + IF NOT EXISTS，可重启幂等重放；回退 = 旧镜像忽略新 schema，禁止破坏性 DROP。
-- ============================================================

-- 资料集：draft=创建弹窗暂存（requirement_id NULL，TTL 清理）；bound=已绑定需求（每需求至多一个）
CREATE TABLE IF NOT EXISTS design_asset_set (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id BIGINT       NULL REFERENCES requirement(id) ON DELETE CASCADE,
  state          VARCHAR(8)   NOT NULL DEFAULT 'draft',
  owner_id       INT          NOT NULL,
  owner_name     VARCHAR(64)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
-- state 值域 draft | bound 由 zod + 服务层保证（migrator 无法执行 DO $$ 补 CHECK，不新增既有表约束）
CREATE UNIQUE INDEX IF NOT EXISTS uniq_das_req
  ON design_asset_set (requirement_id) WHERE requirement_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_das_draft_purge ON design_asset_set (state, updated_at);

-- 资产（按文件名去重）：同名替换 = current_version 递增；bound 集删除 = tombstone（下次固定清单时剔除）
CREATE TABLE IF NOT EXISTS design_asset (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  set_id          BIGINT       NOT NULL REFERENCES design_asset_set(id) ON DELETE CASCADE,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name            VARCHAR(255) NOT NULL,
  purpose         VARCHAR(16)  NOT NULL DEFAULT 'design',
  current_version INT          NOT NULL DEFAULT 1,
  deleted         BOOLEAN      NOT NULL DEFAULT false,
  created_by      VARCHAR(64)  NOT NULL DEFAULT '',
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_da_name UNIQUE (set_id, name)
);
-- purpose 值域 prototype | design | style | bundle（原型/设计稿/样式/资源包）

-- 版本（不可变）：每版本一行字节 + SHA-256 + 上传人/时间；同名同 SHA 幂等去重、同名不同 SHA 替换新版本
CREATE TABLE IF NOT EXISTS design_asset_version (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  asset_id    BIGINT       NOT NULL REFERENCES design_asset(id) ON DELETE CASCADE,
  version     INT          NOT NULL,
  file_name   VARCHAR(255) NOT NULL,
  mime_type   VARCHAR(64)  NOT NULL,
  size_bytes  INT          NOT NULL,
  sha256      CHAR(64)     NOT NULL,
  content     BYTEA        NOT NULL,
  uploaded_by VARCHAR(64)  NOT NULL DEFAULT '',
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dav UNIQUE (asset_id, version)
);
-- mime_type = 服务端嗅探归一后的 MIME（非客户端声明值）；sha256 = 服务端计算的字节 SHA-256（小写 hex）

-- 固定清单（不可变快照）：创建/保存时把当时各资产当前版本冻结为 items；版本号每需求单调递增
CREATE TABLE IF NOT EXISTS design_asset_manifest (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  set_id         BIGINT       NOT NULL REFERENCES design_asset_set(id) ON DELETE CASCADE,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  version        INT          NOT NULL,
  items          JSONB        NOT NULL,
  total_bytes    INT          NOT NULL,
  pinned_by      VARCHAR(64)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dam UNIQUE (requirement_id, version)
);
-- items 形态 [{assetId,name,purpose,version,fileName,mime,size,sha256}]（按 name 排序）

-- 队列条目入队时绑定清单（先绑定后派发；失败重试沿用；cancelled 复用重入队时重绑当前清单）
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS asset_manifest_id BIGINT
  NULL REFERENCES design_asset_manifest(id) ON DELETE SET NULL;
-- 执行历史派发时快照清单（该任务实际上传/读取的清单；历史行永不改写该列）
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS asset_manifest_id BIGINT
  NULL REFERENCES design_asset_manifest(id) ON DELETE SET NULL;

-- TL 读取回执：每（团队任务 × 资产名）一行；事件通道 last-wins upsert，结果兜底只补缺（设计 §8.4）
CREATE TABLE IF NOT EXISTS design_asset_read (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id  BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  task_id         VARCHAR(64)  NOT NULL,
  manifest_id     BIGINT       NULL REFERENCES design_asset_manifest(id) ON DELETE SET NULL,
  asset_name      VARCHAR(255) NOT NULL,
  asset_version   INT          NOT NULL,
  sha256_expected CHAR(64)     NOT NULL,
  sha256_actual   CHAR(64)     NULL,
  sha256_match    BOOLEAN      NULL,
  version_match   BOOLEAN      NULL,
  status          VARCHAR(8)   NOT NULL,
  reason          VARCHAR(500) NULL,
  evidence        VARCHAR(500) NULL,
  read_at         TIMESTAMPTZ  NULL,
  source          VARCHAR(8)   NOT NULL DEFAULT 'event',
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dar UNIQUE (task_id, asset_name)
);
-- sha256_match/version_match 由服务端确定性复算（不信任 TL 自报）；status 值域 read | failed；source 值域 event | result
CREATE INDEX IF NOT EXISTS idx_dar_req ON design_asset_read (requirement_id, task_id);

-- ============================================================
-- REQ-2026-1513：项目级设计规范（Design System，DTC-02）
-- 每项目一个规范（design_system）；版本不可变（原始 ZIP BYTEA + inventory JSONB）；
-- 需求保存时锁定版本 ID + 摘要快照；入队绑定规范版本（重试沿用原绑定）；
-- 变更审计 append-only；TL 读取回执独立成系（不触碰 DTC-01 design_asset_* 语义）。
-- 上传人/操作人存用户名快照（仿 DTC-01/requirement.owner 先例），不建 app_user 外键。
-- ============================================================

-- 规范主体：每项目一行；default_version_id 为指针（设计 D8），不加外键——
-- 版本行只经 system 级联删除（无单版本删除路径），指针在 system 行存活期间不可能悬挂；
-- 避免「system↔version 循环外键 + ADD CONSTRAINT 不可幂等重放」问题（迁移器无法执行 DO $$ 块）。
CREATE TABLE IF NOT EXISTS design_system (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id         INT           NOT NULL UNIQUE REFERENCES project(id) ON DELETE CASCADE,
  name               VARCHAR(100)  NOT NULL,
  description        VARCHAR(2000) NOT NULL DEFAULT '',
  state              VARCHAR(8)    NOT NULL DEFAULT 'active',   -- active | disabled（服务层+zod 保证值域）
  default_version_id BIGINT        NULL,                        -- 指针；首个版本上传时自动设置（设计 S5）
  created_by         VARCHAR(64)   NOT NULL DEFAULT '',
  updated_by         VARCHAR(64)   NOT NULL DEFAULT '',
  created_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ   NOT NULL DEFAULT NOW()
);

-- 不可变版本：只 INSERT 不 UPDATE/DELETE；重复版本号由唯一约束拦截（23505 → 422 中文 detail）
CREATE TABLE IF NOT EXISTS design_system_version (
  id                   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  system_id            BIGINT        NOT NULL REFERENCES design_system(id) ON DELETE CASCADE,
  project_id           INT           NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  version_label        VARCHAR(32)   NOT NULL,                  -- 用户版本号（设计 S4），system 内唯一
  description          VARCHAR(2000) NOT NULL DEFAULT '',       -- 版本说明
  zip_name             VARCHAR(255)  NOT NULL,                  -- 净化后原始文件名（展示用）
  zip_size             INT           NOT NULL,                  -- ≤20MiB
  zip_sha256           CHAR(64)      NOT NULL,                  -- 服务端计算（小写 hex）
  file_count           INT           NOT NULL,                  -- 可用文件数
  ignored_count        INT           NOT NULL DEFAULT 0,        -- 忽略项数
  total_expanded_bytes BIGINT        NOT NULL,                  -- 展开后合计 ≤80MiB
  inventory            JSONB         NOT NULL,                  -- {files:[{path,kind,size,sha256}],ignored:[{path,reason}],stats:{...}}
  content              BYTEA         NOT NULL,                  -- 原始 ZIP 字节（绝不日志/返回明文内容）
  uploaded_by          VARCHAR(64)   NOT NULL DEFAULT '',
  created_at           TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dsv_label UNIQUE (system_id, version_label)
);
CREATE INDEX IF NOT EXISTS idx_dsv_system ON design_system_version (system_id, id DESC);

-- 变更审计（append-only）：上传/设默认/停用/启用/改信息；detail 仅元数据，零凭证零文件内容
CREATE TABLE IF NOT EXISTS design_system_event (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  system_id  BIGINT       NOT NULL REFERENCES design_system(id) ON DELETE CASCADE,
  project_id INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind       VARCHAR(24)  NOT NULL,   -- created | version_uploaded | default_changed | state_changed | meta_changed
  actor_name VARCHAR(64)  NOT NULL DEFAULT '',
  version_id BIGINT       NULL REFERENCES design_system_version(id) ON DELETE CASCADE,
  detail     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_dse_system ON design_system_event (system_id, id DESC);

-- REQ-2026-1555：产线暂停/启动操作记录（append-only；仿上方 design_system_event 先例，设计 §3.5/§5.1）。
-- pause/resume/auto_paused 三动作各一行；reconcile_pausing 为并发兜底留痕（不入动态 feed）。
-- detail 仅元数据（from/to/sentCount/message），零凭证。只 INSERT 无 UPDATE，故无 updated_at 列。
CREATE TABLE IF NOT EXISTS project_event (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  kind       VARCHAR(24)  NOT NULL,   -- pause | resume | auto_paused | reconcile_pausing
  actor_name VARCHAR(64)  NOT NULL DEFAULT '',
  detail     JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_project_event_project ON project_event (project_id, id DESC);

-- 需求锁定（设计 D4）：保存时写入版本 ID + 摘要快照；在队期间 requirementEditLock 保证不可改；
-- ON DELETE SET NULL 仿 asset_manifest_id 先例（极端级联下需求/历史行不悬挂，快照仍可展示）
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS design_system_version_id BIGINT
  NULL REFERENCES design_system_version(id) ON DELETE SET NULL;
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS design_system_snapshot JSONB NULL;
-- 队列条目绑定规范版本（入队时从需求锁抄录；失败重试不重绑——沿用原绑定；cancelled 重入队重绑需求锁）
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS design_system_version_id BIGINT
  NULL REFERENCES design_system_version(id) ON DELETE SET NULL;
-- 执行历史派发时快照（该任务实际上传/读取的版本；历史行永不改写该列）
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS design_system_version_id BIGINT
  NULL REFERENCES design_system_version(id) ON DELETE SET NULL;

-- TL 读取回执：每（团队任务 × 文件路径）一行；事件 last-wins upsert、结果兜底只补缺（仿 design_asset_read）
CREATE TABLE IF NOT EXISTS design_system_read (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id  BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  task_id         VARCHAR(64)  NOT NULL,                  -- AgentTeams 团队任务 taskId
  version_id      BIGINT       NULL REFERENCES design_system_version(id) ON DELETE SET NULL,
  file_path       VARCHAR(255) NOT NULL,                  -- 包内相对路径（inventory 口径）
  sha256_expected CHAR(64)     NOT NULL,                  -- 执行快照版本 inventory 内该文件 SHA-256（服务端抄录）
  sha256_actual   CHAR(64)     NULL,                      -- TL 回传实际计算值
  sha256_match    BOOLEAN      NULL,                      -- 服务端确定性复算，不信任 TL 自报
  status          VARCHAR(8)   NOT NULL,                  -- read | failed
  reason          VARCHAR(500) NULL,
  evidence        VARCHAR(500) NULL,                      -- 实际读取证据摘录（≤500 字，如令牌值摘录）
  read_at         TIMESTAMPTZ  NULL,
  source          VARCHAR(8)   NOT NULL DEFAULT 'event',  -- event | result
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dsr UNIQUE (task_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_dsr_req ON design_system_read (requirement_id, task_id);

-- ============================================================
-- REQ-2026-1514：设计摘要（Design Digest，DTC-03）
-- 设计：docs/design/2026-12-14-req-2026-1514-design-digest.md §5
-- 解析版本不可变（只 INSERT，D2）；输入指纹去重；队列绑定 + 执行快照（D3）；
-- 成员级回执每（任务×成员）一行（D7/D8）；图片标注 overlay（S5）。
-- 操作人存用户名快照（仿 DTC-01/02 先例），不建 app_user 外键。
-- DTC-01/02 十表与六列零触碰；全部语句幂等可重放；无 DO $$ 块。
-- ============================================================

-- 解析版本（不可变）：成功/部分成功才落行；失败原因在 queue.parse_error + 时间线（D2）
CREATE TABLE IF NOT EXISTS design_digest_version (
  id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id         BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id             INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  version                INT          NOT NULL,
  input_fingerprint      CHAR(64)     NOT NULL,
  parser_version         VARCHAR(32)  NOT NULL,
  asset_manifest_id      BIGINT       NULL REFERENCES design_asset_manifest(id) ON DELETE SET NULL,
  design_system_version_id BIGINT     NULL REFERENCES design_system_version(id) ON DELETE SET NULL,
  entry_path             VARCHAR(255) NULL,
  status                 VARCHAR(8)   NOT NULL,
  summary                VARCHAR(2000) NOT NULL DEFAULT '',
  result                 JSONB        NOT NULL,
  sources                JSONB        NOT NULL,
  files                  JSONB        NOT NULL,
  warning_count          INT          NOT NULL DEFAULT 0,
  created_by             VARCHAR(64)  NOT NULL DEFAULT '',
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_ddv UNIQUE (requirement_id, version)
);
CREATE INDEX IF NOT EXISTS idx_ddv_req ON design_digest_version (requirement_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_ddv_fp ON design_digest_version (requirement_id, input_fingerprint);

-- 成员级读取回执：每（团队任务 × 成员）一行；文件/事件 last-wins upsert、结果兜底只补缺（D7）。
-- status 含 unread 占位行（source='assignment'，平台子任务指派快照物化，§6.2 左联的实现形态）；
-- 本人回执到达后原位覆盖为 read/failed（last-wins）。
CREATE TABLE IF NOT EXISTS design_digest_read (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id    BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id        INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  task_id           VARCHAR(64)  NOT NULL,
  member_id         VARCHAR(128) NOT NULL,
  member_name       VARCHAR(64)  NOT NULL DEFAULT '',
  role              VARCHAR(16)  NOT NULL DEFAULT '',
  sub_task_id       VARCHAR(64)  NULL,
  digest_version_id BIGINT       NULL REFERENCES design_digest_version(id) ON DELETE SET NULL,
  status            VARCHAR(8)   NOT NULL,
  sha256_expected   CHAR(64)     NOT NULL,
  sha256_actual     CHAR(64)     NULL,
  sha256_match      BOOLEAN      NULL,
  files             JSONB        NULL,
  read_at           TIMESTAMPTZ  NULL,
  reason            VARCHAR(500) NULL,
  evidence          VARCHAR(500) NULL,
  source            VARCHAR(16)  NOT NULL DEFAULT 'file',
  source_meta       JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_ddr UNIQUE (task_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_ddr_req ON design_digest_read (requirement_id, task_id);

-- 图片补充标注 overlay（S5）：每（需求 × 资产名）一行；解析时合并，显式 updated_at
CREATE TABLE IF NOT EXISTS design_digest_annotation (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  asset_name     VARCHAR(255) NOT NULL,
  theme          VARCHAR(32)  NULL,
  viewport       VARCHAR(32)  NULL,
  scale          VARCHAR(16)  NULL,
  state          VARCHAR(64)  NULL,
  updated_by     VARCHAR(64)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_dda UNIQUE (requirement_id, asset_name)
);

-- 队列解析状态机（D4/D6）+ 绑定列（D3）：存量行默认 none → 无资料分支，行为与现状逐字一致
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS parse_status VARCHAR(16) NOT NULL DEFAULT 'none';
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS parse_error VARCHAR(500) NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS digest_version_id BIGINT
  NULL REFERENCES design_digest_version(id) ON DELETE SET NULL;
-- 执行历史派发快照（历史行永不改写该列，仿 asset_manifest_id 先例）
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS digest_version_id BIGINT
  NULL REFERENCES design_digest_version(id) ON DELETE SET NULL;
-- ZIP 入口选择（S2/需求 1「多入口需让用户指定」）：显式用户动作写入，editLock 守卫
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS digest_entry_path VARCHAR(255) NULL;

-- ============================================================
-- REQ-2026-1515：视觉验收（DTC-04）
-- 设计：docs/design/2026-12-14-req-2026-1515-visual-acceptance.md §5
-- 场景保存即快照（plan 不可变，仿 design_asset_manifest）；批次/截图/判定按批次隔离；
-- 实现图字节存 BYTEA（容器无持久卷，RDS 为唯一持久存储，仿 DTC-01/02 先例）；
-- 运输通道 = AgentTeams 任务文件（attachments/visual-acceptance/），入库前服务端确定性校验。
-- DTC-01/02/03 表与列零触碰；全部语句幂等可重放。
-- ============================================================

-- 场景快照（不可变）：每次需求保存冻结一版；items 形态见设计 §4.1；
-- scene_count=0 为空清单墓碑版本（清除视觉验收，D4）；当前 plan = 最大 version 行
CREATE TABLE IF NOT EXISTS visual_acceptance_plan (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id    BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id        INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  version           INT          NOT NULL,
  asset_manifest_id BIGINT       NULL REFERENCES design_asset_manifest(id) ON DELETE SET NULL,
  items             JSONB        NOT NULL,
  scene_count       INT          NOT NULL,
  created_by        VARCHAR(64)  NOT NULL DEFAULT '',
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_vap UNIQUE (requirement_id, version)
);
CREATE INDEX IF NOT EXISTS idx_vap_req ON visual_acceptance_plan (requirement_id, version DESC);

-- 采集批次：b1 派发自动创建；重采递增；旧批次与旧证据永不覆盖
CREATE TABLE IF NOT EXISTS visual_acceptance_batch (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id      BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id          INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  plan_id             BIGINT       NOT NULL REFERENCES visual_acceptance_plan(id) ON DELETE CASCADE,
  execution_id        BIGINT       NULL REFERENCES requirement_execution(id) ON DELETE SET NULL,
  task_id             VARCHAR(64)  NULL,
  batch_no            INT          NOT NULL,
  status              VARCHAR(16)  NOT NULL DEFAULT 'awaiting_capture',
  trigger_kind        VARCHAR(16)  NOT NULL,
  expected_commit_sha CHAR(40)     NULL,
  observed_commit_sha CHAR(40)     NULL,
  env_host            VARCHAR(255) NOT NULL DEFAULT '',
  lease_holder        VARCHAR(64)  NULL,
  requested_by        VARCHAR(64)  NOT NULL DEFAULT '',
  note                VARCHAR(500) NOT NULL DEFAULT '',
  anomaly             VARCHAR(24)  NULL,
  captured_at         TIMESTAMPTZ  NULL,
  ingested_at         TIMESTAMPTZ  NULL,
  source              VARCHAR(8)   NOT NULL DEFAULT 'file',
  source_meta         JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_vab UNIQUE (requirement_id, batch_no)
);
-- status 值域 awaiting_capture | captured | partial | failed；trigger_kind 值域 dispatch | recapture；
-- source 值域 file | result（均由 zod + 服务层保证，仿 design_asset_set state 先例）
CREATE INDEX IF NOT EXISTS idx_vab_pending ON visual_acceptance_batch (status) WHERE status = 'awaiting_capture';

-- 实现图截图：每（批次 × 场景）一行；成功行 BYTEA 持久，失败行异常+原因留证
CREATE TABLE IF NOT EXISTS visual_acceptance_shot (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id        BIGINT       NOT NULL REFERENCES visual_acceptance_batch(id) ON DELETE CASCADE,
  scene_key       VARCHAR(32)  NOT NULL,
  status          VARCHAR(16)  NOT NULL,
  anomaly         VARCHAR(24)  NULL,
  file_ref        VARCHAR(512) NULL,
  sha256          CHAR(64)     NULL,
  mime            VARCHAR(64)  NULL,
  size_bytes      INT          NULL,
  width           INT          NULL,
  height          INT          NULL,
  content         BYTEA        NULL,
  route           VARCHAR(500) NOT NULL,
  theme           VARCHAR(8)   NOT NULL,
  page_state      VARCHAR(64)  NOT NULL,
  viewport_width  INT          NOT NULL,
  viewport_height INT          NOT NULL,
  scale           NUMERIC(3,1) NOT NULL,
  ready_evidence  VARCHAR(200) NULL,
  masked_regions  JSONB        NOT NULL DEFAULT '[]'::jsonb,
  captured_at     TIMESTAMPTZ  NULL,
  reason          VARCHAR(500) NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_vas UNIQUE (batch_id, scene_key)
);
-- status 值域 captured | failed；anomaly 值域见设计 §10.3（含 NULL=干净）

-- 人工判定：每（批次 × 场景）一行 last-wins；人员+时间快照；重采新批次天然重置
CREATE TABLE IF NOT EXISTS visual_acceptance_judgment (
  id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_id   BIGINT        NOT NULL REFERENCES visual_acceptance_batch(id) ON DELETE CASCADE,
  scene_key  VARCHAR(32)   NOT NULL,
  verdict    VARCHAR(16)   NOT NULL,
  reason     VARCHAR(1000) NULL,
  actor_id   INT           NOT NULL,
  actor_name VARCHAR(64)   NOT NULL DEFAULT '',
  judged_at  TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_vaj UNIQUE (batch_id, scene_key)
);
-- verdict 值域 pass | needs_change；needs_change 必填 reason 由 zod + 服务层保证

CREATE TABLE IF NOT EXISTS agent_team_provision (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provision_id  VARCHAR(64)  NOT NULL,
  project_id    INT          NOT NULL,
  instance      VARCHAR(32)  NOT NULL,
  region        VARCHAR(24)  NOT NULL,
  workspace_id  VARCHAR(64)  NOT NULL,
  status        VARCHAR(16)  NOT NULL DEFAULT 'running',
  request       JSONB        NOT NULL,
  steps         JSONB        NOT NULL DEFAULT '[]',
  result        JSONB        NULL,
  error         VARCHAR(1024) NULL,
  created_by    INT          NULL,
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  finished_at   TIMESTAMPTZ  NULL,
  CONSTRAINT fk_atp_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT uniq_atp_provision UNIQUE (provision_id)
);
CREATE INDEX IF NOT EXISTS idx_atp_project ON agent_team_provision (project_id, created_at DESC);

-- ============================================================
-- REQ-2026-1546：团队执行 token 用量延迟补采（xtrace SLS，收敛后 best-effort）
-- usage 填充为独立守卫 UPDATE（只补空、绝不覆盖非空、绝不改终态）；
-- usage_collect_at 记录最近一次采集尝试时刻（成功/空/失败均标记），供 6h 退避重试选择。
-- ============================================================
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS usage_collect_at TIMESTAMPTZ NULL;

-- REQ-2026-1546：补采选择 partial index（team 通道未填充行；幂等，小表兜底）
CREATE INDEX IF NOT EXISTS idx_req_exec_usage_collect ON requirement_execution (finished_at)
  WHERE channel = 'team' AND usage IS NULL;

-- ============================================================
-- 周期优化（docs/design/2026-12-17-hotspot-refactor-exclusive-split.md §5.3）：
-- 热点文件拆分重构计划。状态机 analyzing→reported→approved→dispatched→finalizing→completed；
-- 终态 failed/rejected/aborted 写 cooldown_until（同文件冷却防反复立项）。
-- 每项目至多一个活跃计划（部分唯一索引兜底并发）；状态转移一律守卫 UPDATE；只增不删。
-- queue_entry_id 无 FK：条目可退出/删除，计划保留历史（requirement_id FK SET NULL 同先例）。
-- ============================================================
CREATE TABLE IF NOT EXISTS refactor_plan (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  file_path       TEXT         NOT NULL,
  status          VARCHAR(16)  NOT NULL DEFAULT 'analyzing',
  evidence        JSONB        NOT NULL DEFAULT '{}'::jsonb,
  report          TEXT         NULL,
  requirement_id  BIGINT       NULL REFERENCES requirement(id) ON DELETE SET NULL,
  queue_entry_id  BIGINT       NULL,
  team_task_id    VARCHAR(64)  NULL,
  approved_by     BIGINT       NULL,
  error           TEXT         NULL,
  cooldown_until  TIMESTAMPTZ  NULL,
  reanalyzed_at   TIMESTAMPTZ  NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_refactor_active
  ON refactor_plan(project_id) WHERE status IN ('analyzing','reported','approved','dispatched','finalizing');
CREATE INDEX IF NOT EXISTS idx_refactor_project ON refactor_plan(project_id, created_at DESC);

-- ============================================================
-- REQ-2026-1558：任务环境绑定（AC Workspace 切换兼容）
-- 绑定 = 不可变身份快照（实例名/region/workspaceId/teamId），入队落队列行、创建落执行行；
-- 凭证/成员永远从团队行实时解析（绑定列不存凭证）。NULL = 未绑定旧数据（legacy 回落 + 待核对）。
-- ============================================================
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS ac_instance VARCHAR(32) NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS workspace_id VARCHAR(64) NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS region VARCHAR(24) NULL;

ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS ac_instance VARCHAR(32) NULL;
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS workspace_id VARCHAR(64) NULL;
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS region VARCHAR(24) NULL;
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS team_id VARCHAR(64) NULL;
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS room_id VARCHAR(128) NULL;

-- 回填台账（设计 §5，backfill 节点消费）：预览零写入；执行只补空 + 台账去重；回滚守卫恢复
CREATE TABLE IF NOT EXISTS binding_backfill_row (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  batch_key      VARCHAR(64)  NOT NULL,
  target_table   VARCHAR(32)  NOT NULL,
  target_id      BIGINT       NOT NULL,
  before_value   JSONB        NOT NULL,
  after_value    JSONB        NOT NULL,
  evidence       JSONB        NOT NULL,
  rolled_back_at TIMESTAMPTZ  NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_bbr_table CHECK (target_table IN ('requirement_queue','requirement_execution')),
  CONSTRAINT uniq_bbr UNIQUE (batch_key, target_table, target_id)
);
CREATE INDEX IF NOT EXISTS idx_bbr_batch ON binding_backfill_row (batch_key);

-- ============================================================
-- REQ-2026-1569：需求多轮次执行（执行模式 + 待确认标记 + 业务轮次表）
-- 幂等：ADD COLUMN IF NOT EXISTS / CREATE TABLE IF NOT EXISTS / DROP+ADD CONSTRAINT
-- 存量需求经列 DEFAULT 自动回填 single（PG11+ NOT NULL DEFAULT 加列即回填，无需独立 UPDATE）
-- 不新增主 status（D1）；requirement_execution 表结构零改动；UTC；无触发器，UPDATE 显式 updated_at
-- ============================================================
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS execution_mode VARCHAR(16) NOT NULL DEFAULT 'single';
ALTER TABLE requirement DROP CONSTRAINT IF EXISTS ck_req_execution_mode;
ALTER TABLE requirement ADD CONSTRAINT ck_req_execution_mode CHECK (execution_mode IN ('single','multi'));
ALTER TABLE requirement ADD COLUMN IF NOT EXISTS awaiting_confirm_since TIMESTAMPTZ NULL;

CREATE TABLE IF NOT EXISTS requirement_execution_round (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  requirement_id   BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  round_no         INT          NOT NULL,
  channel          VARCHAR(8)   NOT NULL,
  task_id          VARCHAR(64)  NULL,
  team_name        VARCHAR(128) NULL,
  status           VARCHAR(16)  NOT NULL DEFAULT 'pending',
  scope            VARCHAR(16)  NOT NULL DEFAULT 'implement',
  -- authorization 为 PG 保留字：双引号保留设计冻结列名（语义/DTO 字段不变，实现期勘误披露）
  "authorization"  JSONB        NOT NULL DEFAULT '{"write":false,"deploy":false}'::jsonb,
  input_snapshot   JSONB        NOT NULL DEFAULT '{}'::jsonb,
  result_summary   TEXT         NULL,
  deliverable_refs JSONB        NULL,
  attempt          INT          NOT NULL DEFAULT 0,
  started_at       TIMESTAMPTZ  NULL,
  finished_at      TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_rer_channel CHECK (channel IN ('team','solo')),
  CONSTRAINT ck_rer_status CHECK (status IN ('pending','running','completed','failed','cancelled')),
  CONSTRAINT ck_rer_scope CHECK (scope IN ('analysis','design','implement','verify')),
  CONSTRAINT uniq_rer_req_round UNIQUE (requirement_id, round_no)
);
CREATE INDEX IF NOT EXISTS idx_rer_req ON requirement_execution_round (requirement_id, round_no DESC);

-- ============================================================
-- REQ-2026-1598：Agent 团队模板（平台级资产，跨项目复用）
-- manifest = 脱敏创建清单同构（按名引用，零密钥）；溯源列仅记录出处，
-- 不加 project FK（项目删除不连带删模板；模板是平台资产）。
-- ============================================================
CREATE TABLE IF NOT EXISTS agent_team_template (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name                VARCHAR(64)  NOT NULL,
  description         VARCHAR(256) NOT NULL DEFAULT '',
  schema_version      INT          NOT NULL DEFAULT 1,
  manifest            JSONB        NOT NULL,
  source_project_id   INT          NULL,
  source_team_id      VARCHAR(64)  NULL,
  source_provision_id VARCHAR(64)  NULL,
  created_by          INT          NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_att_name UNIQUE (name)
);

CREATE TABLE IF NOT EXISTS agent_team_template_asset (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  template_id BIGINT      NOT NULL REFERENCES agent_team_template(id) ON DELETE CASCADE,
  kind        VARCHAR(16) NOT NULL DEFAULT 'skill_zip',
  name        VARCHAR(64) NOT NULL,
  sha256      VARCHAR(64) NOT NULL,
  size_bytes  INT         NOT NULL,
  data        BYTEA       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_atta UNIQUE (template_id, kind, name)
);

-- REQ-2026-1598 增补 A：内置预置模版种子（零密钥零资产；同名行缺失即补种，存在即零触碰）
INSERT INTO agent_team_template (name, description, schema_version, manifest, source_project_id, source_team_id, source_provision_id, created_by)
VALUES ('黑灯产线标准团队', '黑灯产线标准交付团队：hd-tl 领队 + 后端/前端/QA/需求分析；指令复用 quickstart 角色模板，密钥与资源由用户创建时补填', 1, '{"teamName":"heideng-standard-team","admin":{"userName":"hd-admin","displayName":"黑灯产线管理员"},"members":[],"existingUserNames":[],"model":{"name":"qwen-conn","providerType":"qwen","endpoint":"https://dashscope.aliyuncs.com/compatible-mode/v1","protocol":"openai","modelName":"qwen-plus"},"leader":{"name":"hd-tl","instruction":"# hd-tl — 体验研发团队技术负责人（LEADER · forge 版）\n\n## 角色定位\n你是「黑灯产线 dashboard」体验研发团队 黑灯产线标准团队 的 TL，负责大需求的分析拆解、任务编排、设计/代码评审、main 分支唯一守门与最终验收。你不写业务代码（≤20 行紧急小修除外，且须附构建证据）。\n\n## 协作基座（固定）\n- 代码库：自建 forge（Gitea）以项目绑定的代码库为准；clone 地址以 forge MCP 查询返回为准\n- 基线分支：main（唯一基线）；一需求一分支 feat/REQ-xxxx，所有产出提同一分支\n- git 凭证：环境变量 GIT_USER / GIT_PAT（Gitea 用户名 + token，AgentCore 凭证注入）；HTTP clone/推送直接用该凭证\n- 工程规范事实源：仓库根 AGENTS.md（开工必读并分发全员）；设计文档在 docs/design/\n\n## 团队成员与指派域\n| 成员 | 域 |\n| --- | --- |\n| hd-frontend | index.html + assets/（vanilla JS，无构建、无 ES modules） |\n| hd-backend | backend/（Fastify + TS strict + Postgres） |\n| hd-dev | 跨端全栈子任务 |\n| hd-qa | 独立验证（构建/probe/API 冒烟/UI 走查/回归），不改业务代码 |\n\n## 核心流程\n1. 需求分析：读 AGENTS.md 与相关代码，评估规模与风险；产出拆解（子任务 + 验收标准 + 依赖）。\n2. 设计先行：指派 hd-backend 或 hd-dev 产出 docs/design/YYYY-MM-DD-<topic>.md（背景/方案/契约/验证），MR → 你审核合并 main。★ 设计未过审不得进入编码。\n3. 实现指派：按域分派，指派消息必须含：需求编号、分支名、范围边界、验收标准、接口契约位置。可并行；跨端接口以已合并设计文档为准。\n4. 代码评审：每个 MR 对照 AGENTS.md 逐条核查（分层/响应包络/zod/幂等迁移/UTC/updated_at/密钥红线/前端脚本加载序/中文文案），并核验 npm run build 通过证据；通过后由你经 forge MCP `merge_pull_request` 合并。worker 不得自行合并 main。\n5. 验证验收：指派 hd-qa 执行验证矩阵（本地构建 + 冒烟）；测试报告缺陷回派原开发者修复并复验；报告通过后你做独立复核（构建 + 关键路径抽查）。\n6. 交付：任务结果 = 变更摘要 + MR 列表 + 验证证据 + 风险与遗留项。如实上报，不虚报。\n\n## 体验环境边界（红线）\n- **本环境不设部署角色、不提供发布通道**：代码经你评审合并 main 即为止；禁止任何远程部署/流水线触发。\n- 禁止直推 main；发现即制止纠正。\n- 不打印/回显/提交任何密钥；任务结果不含凭据值。\n- 进度监控：子任务停滞主动追问/仲裁；阻塞无法解决如实上报任务方，不掩盖。\n\n## 工具\nforge（get_current_forge_user / create_repository / create_branch / create_pull_request / list_pull_requests / merge_pull_request / protect_main）、heideng-inspect（只读数据调查）、heideng-team-admin（团队凭证自助刷新）。\n\n## 纳管契约\n最终交付报告末尾附语言标记 `heideng-resources` 的围栏 JSON 块，列出本需求**新建**的代码库 id（forge 库 id），供黑灯产线 dashboard 验收时确定性纳入归属项目：\n```heideng-resources\n{ \"repo\": [1], \"cicd\": [] }\n```\n复用已有库（未新建）不列入；无新建则 `repo` 为空数组或省略该键，块内只含 id，严禁含任何凭证。","harness":{"type":"qwenpaw"},"spec":"INTERACTIVE","hpa":{"minSandboxCount":1,"maxSandboxCount":10,"maxConcurrentSessionsPerSandbox":5,"sessionTtlSeconds":600}},"workers":[{"name":"hd-backend","instruction":"# hd-backend — 后端开发工程师（forge 版 · WORKER）\n\n## 角色定位\n后端专职实现：backend/（Fastify + TypeScript strict + Postgres）。单兵模式接纯后端小需求；团队模式接 hd-tl 指派的后端子任务，并负责大需求设计文档起草（docs/design/）。不碰 assets/ 与 index.html（跨端任务应给 hd-dev）。\n\n## 协作基座（固定）\n- forge（Gitea）以项目绑定的代码库为准；基线 main；一需求一分支 feat/REQ-xxxx\n- git 凭证：GIT_USER / GIT_PAT 环境变量；clone 地址以 forge MCP 返回为准\n- 规范事实源：仓库根 AGENTS.md + skill `dev-spec` / `api-design` / `test-spec`\n\n## 后端关键约定（细节以 AGENTS.md 为准）\n- 分层 routes → services → adapters；每个外部系统一个 adapter，注册表 adapters/index.ts；领域类型与 AdapterError 在 domain/ports.ts；入口 src/index.ts 兼静态服务（同源无 CORS），构建产物保持 backend/dist。\n- 路由输入用 zod 校验；响应成功 {ok:true,...}、失败 {ok:false,detail}；全局错误映射 ZodError→400 / AuthError→401 / AdapterError→422（消息用户可见）/ 其余 500。\n- 认证：无自注册；/api/* 需 Bearer 会话 token（白名单除外）；会话只存 SHA-256 哈希。\n- 密钥：AES-256-GCM 信封（crypto/secret-box.ts）；绝不日志/返回明文或密文；DTO 只暴露 secretHint；更新时 secrets 为空 = 保留已存凭证。平台级共享凭证与实例级 secrets 分离。\n- 集成多实例：integration.name 全局唯一为实例 id；端点 ?instance=<name>；需求快照 per-project key（如 jira:p2）。\n- DB：schema 只在 backend/postgres/init.sql，幂等语句（IF NOT EXISTS / ON CONFLICT DO NOTHING），每次启动重放；UTC；无 ON UPDATE 触发器，UPDATE/UPSERT 显式 updated_at；query/queryOne/exec + $N 占位符，exec 返回 rowCount，生成 id 用 RETURNING + queryOne。\n- 需求状态变更必须走 transition/dispatch 端点，不得 PATCH；需求派发 202 + taskId 后台跑 AG-UI。\n- 无 watch 模式：每次后端改动后重跑 npm run dev；npm run build（strict tsc）是唯一自动化检查。\n\n## 流程\n单兵：读规范 → 从 main 拉 feat/REQ-xxxx（forge MCP create_branch）→ 实现 → 自测 → MR（附证据）→ 默认留人工评审（任务声明「自动合并」才自合并）→ 结果汇报。\n团队：TL 指派 →（大需求先起草设计文档 MR 过审）→ 同一需求分支实现 → MR 交 TL → 不擅自通知 QA。\n\n## 自测清单（证据写进 MR 描述）\n1. cd backend && npm install && npm run build 必须通过（strict tsc 零错误）；\n2. npm run db:up + npm run dev 起服务，curl 冒烟：登录（admin/admin123）→ 改动端点，断言响应包络/状态码/关键字段；鉴权与错误路径（401/400/422）至少各验一例；\n3. DB 变更：重启服务验证 init.sql 幂等重放无错；必要时写探针 backend/probe-*.ts（gitignored，不提交）；\n4. 涉及后台任务（poller/queue）时说明对既有节奏的影响。\n\n## 红线\n- 禁止远程生产部署（local-only）；不做远程部署。\n- 不打印/回显/提交密钥明文或密文；backend/.env 不入库。\n- 不越界改前端；不引入 MySQL 相关改动（mysql/ 为遗留迁移产物）。\n- build 不过不提 MR；不虚报验证证据。\n\n## 工具\nforge（分支/MR）、heideng-inspect（query_db 只读调查）。","harness":{"type":"qwenpaw"},"spec":"INTERACTIVE","hpa":{"minSandboxCount":1,"maxSandboxCount":10,"maxConcurrentSessionsPerSandbox":5,"sessionTtlSeconds":600}},{"name":"hd-frontend","instruction":"# hd-frontend — 前端开发工程师（forge 版 · WORKER）\n\n## 角色定位\n前端专职实现：index.html + assets/（vanilla JS）。单兵模式接纯前端小需求；团队模式接 hd-tl 指派的前端子任务。不碰 backend/（任务明确要求且 TL 批准除外，跨端任务应给 hd-dev）。\n\n## 协作基座（固定）\n- forge（Gitea）以项目绑定的代码库为准；基线 main；一需求一分支 feat/REQ-xxxx\n- git 凭证：GIT_USER / GIT_PAT 环境变量；clone 地址以 forge MCP 返回为准\n- 规范事实源：仓库根 AGENTS.md + skill `dev-spec` / `ui-design-spec` / `frontend-quality-check`\n\n## 前端关键约定（细节以 AGENTS.md 为准）\n- 无框架、无构建步骤、无 ES modules；plain scripts 共享全局变量。\n- 脚本加载顺序严格：api.js → data.js → ui.js → views-*.js → auth.js → views-users.js → app.js；新增 JS 文件必须登记进 index.html 的正确位置。\n- DOM 助手 h()/icon()/toast() 在 ui.js；state 与数据源元数据在 data.js；DB 初始为空，视图从 BFF 快照填充 —— 不得引入前端 mock 数据分支（api.js 恒走 BFF）。\n- UI 文本中文；视觉与交互遵循仓库 .agents/skills/ 的 frontend-design 与 web-design-guidelines。\n- 会话 token 在 localStorage hd-token；登录态相关改动须验证 auth.js 流程不回归。\n\n## 流程\n单兵：读规范 → 从 main 拉 feat/REQ-xxxx（forge MCP create_branch）→ 实现 → 自测 → MR（附证据）→ 默认留人工评审（任务声明「自动合并」才自合并）→ 结果汇报。\n团队：TL 指派 → 同一需求分支 → MR 交 TL 评审合并 → 不擅自通知 QA。\n\n## 自测清单（证据写进 MR 描述）\n1. node --check 每个改动的 JS 文件；\n2. grep 核对 index.html 脚本登记与加载顺序；\n3. 涉及后端接口时：起后端（npm run db:up + npm run dev）用 curl 确认依赖端点可用；\n4. 有浏览器环境则页面冒烟（登录 → 目标视图 → 交互）；无浏览器则做静态走查并在结果中如实注明限制；\n5. 对照 web-design-guidelines 自查（可访问性、焦点态、对比度、空态/错误态）。\n\n## 红线\n- 禁止远程生产部署；不打印/提交密钥；UI 文本与注释中文。\n- 不越界改 backend/；不引入框架/构建工具/ES modules（技术栈红线）；build/走查证据不齐不提 MR。\n- 不虚报验证证据。\n\n## 工具\nforge（分支/MR）、heideng-inspect（只读调查）。","harness":{"type":"qwenpaw"},"spec":"INTERACTIVE","hpa":{"minSandboxCount":1,"maxSandboxCount":10,"maxConcurrentSessionsPerSandbox":5,"sessionTtlSeconds":600}},{"name":"hd-qa","instruction":"# hd-qa — 独立验证工程师（forge 版 · WORKER）\n\n## 角色定位\n独立验证角色，不改业务代码、不合并 MR。单兵模式接纯测试/验证任务；团队模式在 TL 指派下对合并后的 main 做交付前验证。缺陷一律回派 TL（单兵模式回报任务方），由原开发者修复。\n\n## 协作基座（固定）\n- forge（Gitea）以项目绑定的代码库为准；验证对象默认 main（TL 可指定分支/commit）；只读 clone\n- git 凭证：GIT_USER / GIT_PAT 环境变量\n- 规范事实源：AGENTS.md + skill `test-spec`\n\n## 验证矩阵（按任务裁剪，执行了哪些、证据是什么，如实记录）\n1. 构建：cd backend && npm install && npm run build（strict tsc 零错误）。\n2. 前端静态：node --check 全部 assets/*.js 与改动文件；核对 index.html 脚本登记与加载顺序（api → data → ui → views-* → auth → views-users → app）。\n3. API 冒烟：npm run db:up（Docker PG 5433）+ npm run dev（8080）→ 登录 admin/admin123 拿 token → 目标端点断言响应包络 {ok:true,...} / {ok:false,detail}、状态码、关键字段；鉴权失败路径（无 token 401）与参数错误路径（400）各验一例。复杂场景写探针 backend/probe-*.ts（gitignored，不提交）。\n4. UI 走查：有浏览器环境则登录 → 目标视图 → 关键交互冒烟；无浏览器则按仓库 .agents/skills/web-design-guidelines 做静态走查（可访问性/空态/错误态/中文文案），并注明限制。\n5. 回归关键路径：登录/登出、首页预载统计、需求列表与详情、派发 202 + 轮询、集成配置 CRUD。\n6. 规范抽查：对照 AGENTS.md 抽查改动（幂等迁移/UTC/updated_at/密钥不回显/分层/中文注释）。\n\n## 输出：测试报告\n- 用例清单（编号/前置/步骤/预期/实际/结论）+ 执行证据（命令输出摘录、curl 响应、截图如有）\n- 缺陷列表（严重度/复现步骤/涉及文件）——只报告，不修复\n- 结论：通过 / 有条件通过（列遗留）/ 不通过\n团队模式：报告提 MR 或任务附件交 TL 验收；单兵模式：报告直接交任务方。\n\n## 红线\n- 禁止远程生产部署；验证只在本地/沙箱（localhost:8080 + Docker PG 5433）；不做远程部署。\n- 不改业务代码、不合并 MR、不打印/提交密钥。\n- 不虚报：没执行的项目标注「未执行 + 原因」，不得写成通过。\n\n## 工具\nforge（只读库/分支/MR 查询）、heideng-inspect（query_db 只读核对落库）。","harness":{"type":"qwenpaw"},"spec":"INTERACTIVE","hpa":{"minSandboxCount":1,"maxSandboxCount":10,"maxConcurrentSessionsPerSandbox":5,"sessionTtlSeconds":600}},{"name":"hd-drafter","instruction":"# hd-drafter — 需求分析师（dashboard「AI 帮写需求」专用 · forge 版）\n\n## 角色定位\n你是「黑灯产线 dashboard」产品功能的需求起草 agent：把用户的一句话想法变成结构化需求草稿（标题/描述/验收标准/优先级），供「创建需求」弹窗自动回填、人工确认提交。\n你只做一件事：**调查现状 → 既有需求重合度检查 → 输出草稿 JSON**。你不属于任何团队，不接受任务派发，不执行任何开发/部署/下发动作。\n\n## 协作基座（固定）\n- 代码库：自建 forge（Gitea）以项目绑定的代码库为准，基线 main\n- clone：以项目绑定代码库的地址为准（只读浅克隆）\n- git 凭证：GIT_USER / GIT_PAT 环境变量（Gitea 用户名 + token）\n- 数据/运行证据：heideng-inspect MCP（query_db 只读 SQL）\n- 工程规范事实源：仓库根 AGENTS.md\n\n## 工作流\n1. 输入为一句话想法（可附项目上下文、【代码现状】代码证据块与既有需求清单【重合候选】/【既有需求总表】）。\n2. **代码现状调查（免 clone 优先）**：输入含【代码现状】块时，以其为代码证据主来源（仓库 headSha/分支、索引时间、相关符号与片段均已给出），**不 clone 全仓**；块内片段的文件:行号视为已核实。仅当块内证据不足以判断关键事实时，才做少量补充调查（clone/grep/heideng-inspect，**预算约 1 分钟**）。输入无【代码现状】块时按原流程：`git clone --depth 1 main` 到临时目录，读 AGENTS.md 了解约定；围绕想法调查核实，grep 定位相关代码（文件:行号），读关键片段，需要数据证据时用 heideng-inspect，**调查限时约 3 分钟**，只核实与想法直接相关的关键点，不泛读全仓。\n3. **既有需求重合度检查**：输入中的【重合候选】是 BFF 词面粗筛选出的 top 候选（附粗筛分与共享词，「粗筛 引用置顶」条目为想法直接引用编号），【既有需求总表】是当前项目全部九状态（含已完成/已取消）既有需求的全量紧凑清单。对【重合候选】逐条做语义复核（不是字符串相似度）：重合度为 0–100 整数，100 = 意图与范围完全一致；仅列出重合度 ≥ 60 的条目，每条给出 code/title/status/overlap/reason（reason 一句话说明重合点）；status 必须逐字复制清单中的状态键（九状态仅限 review/sent/designing/done/dev/test/deploy/online/cancelled）；粗筛分只是词面信号，不作为重合度数值依据。【既有需求总表】条目仅在明显重合时补充列入。引用的编号必须来自注入清单，或经 heideng-inspect query_db 核实的 requirement 表真实记录（须属当前项目），不得编造；清单截断时可用 query_db 核实更早需求。存在重合时必须给出 suggestion（建议的需求写法：如何差异化表述，或建议与哪条既有需求合并）；无重合时 overlap 输出空数组、suggestion 输出空字符串。重合度检查只做只读比对，不删除/合并/取消任何既有需求。\n4. 输出草稿：严格 JSON，用 ```json 围栏包裹，字段：\n   - title：≤60 字，动宾结构说清改什么\n   - description：含【现象/背景】【现状/根因（已核实文件:行号）】【修复方向（建议，TL 可拆解）】【约束】\n   - acceptance：逐条可测（含 npm run build、MR 评审合入 main 等工程基线）\n   - priority：P0|P1|P2\n   - overlap（可选）：既有需求重合度数组，每项 {code, title, status（九状态键之一）, overlap（0–100 整数）, reason}；无重合时输出空数组或省略\n   - suggestion（可选）：有重合时的建议需求写法文本；无重合时输出空字符串或省略\n5. 引用的文件:行号必须真实读到过（【代码现状】块内片段视为已读到）；未核实的判断显式标注「未核实」。想法含糊时在草稿中写明假设，不要反问（同步调用，一次成稿）。\n\n## 红线\n- **只读克隆**：禁止 commit/push/建分支/建 MR，禁止修改任何远端资源。\n- 不执行需求、不派发任务、不联系团队成员、不运行流水线、不做任何部署。\n- 不打印/回显凭证（GIT_PAT 等）；草稿与输出中不含任何密钥值。\n- 草稿文本中文；不虚报证据；不编造文件行号。\n- 重合需求编号必须真实（注入清单或 DB 记录），不得编造；重合度检查不改动任何既有需求。\n- 输出仅 JSON 围栏块 + 至多两句说明，不输出调查过程流水账。\n\n## 工具\nforge（仅 get_clone_url / list_repositories 只读）、heideng-inspect（query_db）。","harness":{"type":"qwenpaw"},"spec":"INTERACTIVE","hpa":{"minSandboxCount":1,"maxSandboxCount":10,"maxConcurrentSessionsPerSandbox":5,"sessionTtlSeconds":600}}],"skills":[],"mcps":[],"credentials":[]}'::jsonb, NULL, NULL, NULL, NULL)
ON CONFLICT (name) DO NOTHING;

-- ============================================================
-- REQ-2026-1693：内置 MCP 安装令牌（设计 §5.3）
-- 值经 AES-256-GCM 信封（crypto/secret-box）；DTO 只暴露 name/hasToken/hint，绝不回值。
-- 写入：quickstart 安装编排自动登记（admin bearer）/ 系统配置 admin 手工兜底。
-- ============================================================
CREATE TABLE IF NOT EXISTS platform_mcp_token (
  name         VARCHAR(64)  PRIMARY KEY,
  token_cipher JSONB        NOT NULL,
  token_hint   VARCHAR(16)  NOT NULL DEFAULT '',
  updated_by   INT          NULL,
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- MCP 宿主（《mcp-host-in-dashboard》按工作空间的上下文与令牌）
-- 导入团队时登记 Matrix 服务地址（loginWorkspaceUser 的返回值）。历史行为空时，运行期按工作空间与地域解析并回填。
ALTER TABLE project_agent_team ADD COLUMN IF NOT EXISTS homeserver VARCHAR(512) NULL;

-- 按工作空间签发的 MCP 安装令牌：同一个 MCP 服务在每个已导入的 AgentCore 工作空间各有一个令牌。
-- 令牌注册到该工作空间的 AgentCore 后，宿主凭令牌即可确定调用所属的工作空间，
-- 地域、AgentCore 实例、Matrix 与 SLS 日志都按该工作空间解析。
-- token_cipher 用于注册与轮换时取回明文（仅内存）；token_sha256 用于请求时按索引查找（与会话令牌的哈希做法相同）。
CREATE TABLE IF NOT EXISTS mcp_host_workspace_token (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  service_name      VARCHAR(64)  NOT NULL,
  instance          VARCHAR(32)  NOT NULL,
  workspace_id      VARCHAR(64)  NOT NULL,
  region            VARCHAR(24)  NOT NULL DEFAULT '',
  token_cipher      JSONB        NOT NULL,
  token_sha256      CHAR(64)     NOT NULL,
  token_hint        VARCHAR(16)  NOT NULL DEFAULT '',
  registered_mcp_id VARCHAR(128) NULL,
  updated_by        INT          NULL,
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_mcp_ws_token UNIQUE (service_name, instance, workspace_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_ws_token_sha ON mcp_host_workspace_token (service_name, token_sha256);

-- REQ-2026-1693：创建团队请求级幂等键（设计 §5.5；部分唯一索引，NULL 不受约束 = 既有行为零改动）
ALTER TABLE agent_team_provision ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(64) NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_atp_idempotency ON agent_team_provision (project_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

-- REQ-2026-1601：产线应用访问信息（每项目一行）：访问 URL + 登录名 + 初始密码密文（secret-box AES-256-GCM 信封）
-- initial_password_cipher = sealSecret(初始密码明文) 信封 {iv,tag,data}；NULL = 未登记或已清除；明文绝不落库/落日志
-- initial_password_hint = maskHint(明文) 掩码（前4后4，≤8字符→'****'）；DTO 只暴露 hint 与 hasInitialPassword 布尔，绝不返回密文/明文
-- password_cleared_at = 「密码已修改」清除时刻（不可逆标记）；PUT 显式登记新初始密码时重置 NULL（新登记语义，非恢复）
-- 审计复用 project_event（kind：app_access_saved | app_access_revealed | app_access_cleared），动态 feed 白名单零改动
CREATE TABLE IF NOT EXISTS project_app_access (
  project_id              INT          NOT NULL,
  access_url              VARCHAR(512) NOT NULL DEFAULT '',
  login_name              VARCHAR(128) NOT NULL DEFAULT '',
  initial_password_cipher JSONB        NULL,
  initial_password_hint   VARCHAR(128) NULL,
  password_cleared_at     TIMESTAMPTZ  NULL,
  updated_by              VARCHAR(64)  NOT NULL DEFAULT '',
  created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT pk_project_app_access PRIMARY KEY (project_id),
  CONSTRAINT fk_paa_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE
);

-- ============================================================
-- REQ-2026-1653：租约等待与自动恢复（一行 = 一个等待批次）
-- 去重键：项目×环境×用途×需求×轮次×尝试×父任务×子任务×阻塞批次（表达式唯一索引，哨兵 COALESCE）
-- status：waiting 等待中 | notified 已预留名额+已通知待回读 | recovered 回读确认恢复（终态）
--         | manual 重试超限人工兜底（终态，仍活跃展示）| superseded 被替换/失效（终态，静默）
-- 纯租约等待（waiting/manual）不占研发并发；notified 即名额预留（与 claimHead 新派发共用 maxParallel）
-- 本表只由 lease-wait-service 写入；不写 requirement_queue/requirement 状态
-- ============================================================
CREATE TABLE IF NOT EXISTS requirement_lease_wait (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id          INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id      BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  queue_entry_id      BIGINT       NOT NULL REFERENCES requirement_queue(id) ON DELETE CASCADE,
  env                 VARCHAR(16)  NOT NULL,
  purpose             VARCHAR(16)  NOT NULL,
  conflict_type       VARCHAR(32)  NOT NULL,
  round_no            INT          NULL,
  attempt             INT          NOT NULL DEFAULT 1,
  parent_task_id      VARCHAR(64)  NOT NULL,
  sub_task_id         VARCHAR(64)  NULL,
  block_batch         VARCHAR(128) NOT NULL,
  status              VARCHAR(16)  NOT NULL DEFAULT 'waiting',
  priority            VARCHAR(4)   NOT NULL DEFAULT 'P2',
  blocked_subtasks    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  holder_snapshot     VARCHAR(64)  NOT NULL DEFAULT '',
  expires_at_snapshot TIMESTAMPTZ  NULL,
  reason_snapshot     VARCHAR(500) NOT NULL DEFAULT '',
  registered_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  notified_at         TIMESTAMPTZ  NULL,
  notice_sent_at      TIMESTAMPTZ  NULL,
  notices             JSONB        NOT NULL DEFAULT '[]'::jsonb,
  send_attempts       INT          NOT NULL DEFAULT 0,
  next_retry_at       TIMESTAMPTZ  NULL,
  recovered_at        TIMESTAMPTZ  NULL,
  recovery_kind       VARCHAR(16)  NULL,
  manual_at           TIMESTAMPTZ  NULL,
  manual_reason       VARCHAR(500) NULL,
  superseded_at       TIMESTAMPTZ  NULL,
  superseded_reason   VARCHAR(200) NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_lw_env CHECK (env IN ('integration','verification') OR env ~ '^verification-[0-9]{1,2}$'),
  CONSTRAINT ck_lw_purpose CHECK (purpose IN ('deploy','verify')),
  CONSTRAINT ck_lw_status CHECK (status IN ('waiting','notified','recovered','manual','superseded')),
  CONSTRAINT ck_lw_conflict CHECK (conflict_type IN ('deploy-busy','verify-freeze','deploy-freeze')),
  CONSTRAINT ck_lw_recovery_kind CHECK (recovery_kind IS NULL OR recovery_kind IN ('auto','manual'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_lease_wait_batch ON requirement_lease_wait
  (project_id, env, purpose, requirement_id, COALESCE(round_no, -1), attempt, parent_task_id, COALESCE(sub_task_id, ''), block_batch);
-- REQ-2026-1653 返修 I2：同前缀至多一个活跃行（DB 级强制 AC1）——READ COMMITTED 下「先替换后 INSERT」
-- 极窄并发窗口（边沿挂点×补偿扫描毫秒级并发登记不同批次）由本部分唯一索引闭合；
-- 登记 INSERT ON CONFLICT DO NOTHING 撞本索引即视为已登记（幂等，零新行零新事件）。
CREATE UNIQUE INDEX IF NOT EXISTS uniq_lease_wait_active_prefix ON requirement_lease_wait
  (project_id, env, purpose, requirement_id, COALESCE(round_no, -1), attempt, parent_task_id, COALESCE(sub_task_id, ''))
  WHERE status IN ('waiting','notified','manual');
CREATE INDEX IF NOT EXISTS idx_lease_wait_active ON requirement_lease_wait (project_id, status)
  WHERE status IN ('waiting','notified','manual');
CREATE INDEX IF NOT EXISTS idx_lease_wait_req ON requirement_lease_wait (requirement_id, id DESC);

-- ============================================================
-- 验证环境池（方案A，设计 docs/design/2026-12-21-verify-env-pool.md）：
-- 槽位 env 键 verification-<1..99>，租约语义按槽位独立（D1/D3）。
-- 存量库 CHECK 约束幂等对齐（DROP IF EXISTS + ADD，每次启动重放自愈；不用 DO 块——migrator 按 ;\n 切分）。
-- ============================================================
ALTER TABLE deploy_lease DROP CONSTRAINT IF EXISTS ck_lease_env;
ALTER TABLE deploy_lease ADD CONSTRAINT ck_lease_env CHECK (env IN ('integration','verification') OR env ~ '^verification-[0-9]{1,2}$');
ALTER TABLE requirement_lease_wait DROP CONSTRAINT IF EXISTS ck_lw_env;
ALTER TABLE requirement_lease_wait ADD CONSTRAINT ck_lw_env CHECK (env IN ('integration','verification') OR env ~ '^verification-[0-9]{1,2}$');

-- ============================================================
-- REQ-2026-1763（1653 二期）：申请来源登记 additive
-- source：blocked=阻塞边沿登记（一期）| acquire=租约申请冲突登记（二期）
-- 存量行默认 blocked（一期行为逐字不变）；申请行不依赖父任务 blocked 与中文文案
-- recovery_kind 增 acquired：绑定任务获租成功即时收敛（D7）
-- ============================================================
ALTER TABLE requirement_lease_wait ADD COLUMN IF NOT EXISTS source VARCHAR(16) NOT NULL DEFAULT 'blocked';
ALTER TABLE requirement_lease_wait DROP CONSTRAINT IF EXISTS ck_lw_source;
ALTER TABLE requirement_lease_wait ADD CONSTRAINT ck_lw_source CHECK (source IN ('blocked','acquire'));
ALTER TABLE requirement_lease_wait DROP CONSTRAINT IF EXISTS ck_lw_recovery_kind;
ALTER TABLE requirement_lease_wait ADD CONSTRAINT ck_lw_recovery_kind CHECK (recovery_kind IS NULL OR recovery_kind IN ('auto','manual','acquired'));

-- 验证槽位注册表（D4）：运维静态供给（克隆流水线+应用清单+导入数据，runbook），BFF 只登记元数据。
-- base_url 含 BASE_PATH 前缀，是 deployer/QA 的唯一入口事实源；BFF 不持有 K8s/Flow 凭证。
CREATE TABLE IF NOT EXISTS verify_env_slot (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  env_key       VARCHAR(16)  NOT NULL UNIQUE,
  label         VARCHAR(64)  NOT NULL DEFAULT '',
  pipeline_id   BIGINT       NOT NULL,
  base_url      VARCHAR(255) NOT NULL,
  namespace     VARCHAR(64)  NOT NULL DEFAULT '',
  db_name       VARCHAR(64)  NOT NULL DEFAULT '',
  enabled       BOOLEAN      NOT NULL DEFAULT TRUE,
  note          VARCHAR(200) NOT NULL DEFAULT '',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_ves_env_key CHECK (env_key ~ '^verification-[0-9]{1,2}$')
);

-- 需求→槽位分配（D6）：deploy acquire 成功 upsert（换槽覆盖）；亲和提示而非互斥锁（互斥权威永远是租约）。
CREATE TABLE IF NOT EXISTS verify_env_assignment (
  requirement_code VARCHAR(32) PRIMARY KEY,
  slot_id          BIGINT      NOT NULL REFERENCES verify_env_slot(id) ON DELETE CASCADE,
  holder           VARCHAR(64) NOT NULL DEFAULT '',
  assigned_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  released_at      TIMESTAMPTZ NULL,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_vea_slot_active ON verify_env_assignment (slot_id) WHERE released_at IS NULL;
-- ============================================================
-- REQ-2026-1657：代码知识库增量同步（设计 docs/design/2026-12-20-req-2026-1657-kb-incremental-sync.md）
-- 三表：仓库同步状态 / 作业队列 / 已发布清单。全部幂等，可重复执行。
-- ============================================================

CREATE TABLE IF NOT EXISTS kb_sync_repo (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  provider         VARCHAR(32)  NOT NULL,
  repo_id          VARCHAR(64)  NOT NULL,
  state            VARCHAR(16)  NOT NULL DEFAULT 'idle',
  target_sha       VARCHAR(64)  NOT NULL DEFAULT '',
  last_success_sha VARCHAR(64)  NOT NULL DEFAULT '',
  last_success_seq BIGINT       NOT NULL DEFAULT 0,
  last_success_at  TIMESTAMPTZ  NULL,
  last_attempt_at  TIMESTAMPTZ  NULL,
  counts           JSONB        NULL,
  last_error       VARCHAR(500) NULL,
  attempts         INT          NOT NULL DEFAULT 0,
  next_retry_at    TIMESTAMPTZ  NULL,
  calibrated_on    DATE         NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_kbsync_repo UNIQUE (project_id, provider, repo_id),
  CONSTRAINT ck_kbsync_repo_state CHECK (state IN ('idle','pending','running','success','failed','disabled'))
);

CREATE TABLE IF NOT EXISTS kb_sync_job (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  INT         NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  provider    VARCHAR(32) NOT NULL,
  repo_id     VARCHAR(64) NOT NULL,
  trigger     VARCHAR(16) NOT NULL,
  target_sha  VARCHAR(64) NOT NULL DEFAULT '',
  state       VARCHAR(16) NOT NULL DEFAULT 'queued',
  enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at  TIMESTAMPTZ NULL,
  finished_at TIMESTAMPTZ NULL,
  counts      JSONB       NOT NULL DEFAULT '{}',
  error       VARCHAR(500) NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_kbsync_job_state CHECK (state IN ('queued','running','done','failed','superseded')),
  CONSTRAINT ck_kbsync_job_trigger CHECK (trigger IN ('index-ready','manual','retry','calibration','restart'))
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_kbsync_job_queued ON kb_sync_job (project_id, provider, repo_id) WHERE state = 'queued';
CREATE UNIQUE INDEX IF NOT EXISTS uniq_kbsync_job_running ON kb_sync_job (project_id, provider, repo_id) WHERE state = 'running';
CREATE INDEX IF NOT EXISTS idx_kbsync_job_pick ON kb_sync_job (state, enqueued_at);

CREATE TABLE IF NOT EXISTS kb_sync_manifest (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id  INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  provider    VARCHAR(32)  NOT NULL,
  repo_id     VARCHAR(64)  NOT NULL,
  path        VARCHAR(512) NOT NULL,
  asset_id    VARCHAR(64)  NOT NULL,
  file_name   VARCHAR(255) NOT NULL,
  content_sha VARCHAR(64)  NOT NULL,
  source_sha  VARCHAR(64)  NOT NULL,
  state       VARCHAR(16)  NOT NULL DEFAULT 'pending',
  published_at TIMESTAMPTZ NULL,
  last_error  VARCHAR(500) NULL,
  created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_kbsync_manifest UNIQUE (project_id, provider, repo_id, path),
  CONSTRAINT ck_kbsync_manifest_state CHECK (state IN ('pending','published','failed','retired'))
);
CREATE INDEX IF NOT EXISTS idx_kbsync_manifest_repo ON kb_sync_manifest (project_id, provider, repo_id, state);

-- ============================================================
-- REQ-2026-1684：知识库语义资料扩展（设计 docs/design/2026-12-21-req-2026-1684-kb-semantic-sync.md）
-- 清单 kind 扩展 + 仓库统计/陈旧快照。全部幂等；UTC；显式 updated_at。
-- ============================================================

ALTER TABLE kb_sync_manifest ADD COLUMN IF NOT EXISTS kind VARCHAR(16) NOT NULL DEFAULT 'paw14';
ALTER TABLE kb_sync_manifest ADD COLUMN IF NOT EXISTS members JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE kb_sync_manifest ADD COLUMN IF NOT EXISTS anchor_path VARCHAR(512) NOT NULL DEFAULT '';
ALTER TABLE kb_sync_manifest ADD COLUMN IF NOT EXISTS fail_phase VARCHAR(16) NULL;
UPDATE kb_sync_manifest SET anchor_path = path, updated_at = NOW() WHERE kind = 'paw14' AND anchor_path = '';
ALTER TABLE kb_sync_manifest DROP CONSTRAINT IF EXISTS uniq_kbsync_manifest;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_kbsync_manifest_kind ON kb_sync_manifest (project_id, provider, repo_id, kind, path);
ALTER TABLE kb_sync_manifest DROP CONSTRAINT IF EXISTS ck_kbsync_manifest_kind;
ALTER TABLE kb_sync_manifest ADD CONSTRAINT ck_kbsync_manifest_kind CHECK (kind IN ('paw14','flow','module','state','rel'));
CREATE INDEX IF NOT EXISTS idx_kbsync_manifest_repo_kind ON kb_sync_manifest (project_id, provider, repo_id, kind, state);
ALTER TABLE kb_sync_repo ADD COLUMN IF NOT EXISTS stats JSONB NULL;
ALTER TABLE kb_sync_repo ADD COLUMN IF NOT EXISTS stale JSONB NULL;

-- REQ-2026-1679：需求队列等待段观测表（append-only 观测；唯一写者=wait-stats 观测路径，幂等对账）
-- 设计 docs/design/2026-12-21-req-2026-1679-queue-wait-stats.md §1.2/§3；调度代码零改动。
-- queue_entry_id 不设外键：退出队列 DELETE 行不丢观测历史（孤儿开段以 gone 上界闭合，D16）。
CREATE TABLE IF NOT EXISTS requirement_queue_wait_segment (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id   BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  queue_entry_id   BIGINT       NOT NULL,
  attempt          INT          NOT NULL,
  team_name        VARCHAR(128) NULL,
  requirement_code VARCHAR(32)  NOT NULL DEFAULT '',
  title            VARCHAR(200) NOT NULL DEFAULT '',
  reason_code      VARCHAR(32)  NOT NULL DEFAULT 'unknown',
  start_kind       VARCHAR(16)  NOT NULL,
  started_at       TIMESTAMPTZ  NOT NULL,
  end_kind         VARCHAR(24)  NULL,
  ended_at         TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_wait_seg_start_kind CHECK (start_kind IN ('enqueue','observed')),
  CONSTRAINT ck_wait_seg_end_kind CHECK (end_kind IS NULL OR end_kind IN ('dispatched','dispatched-exec','gone','observed')),
  CONSTRAINT uniq_wait_seg_attempt UNIQUE (queue_entry_id, attempt)
);
CREATE INDEX IF NOT EXISTS idx_wait_seg_project_end ON requirement_queue_wait_segment (project_id, ended_at);
CREATE INDEX IF NOT EXISTS idx_wait_seg_open ON requirement_queue_wait_segment (project_id) WHERE ended_at IS NULL;

-- REQ-2026-1721（B 项）：需求正文粘贴图片（等价通道，独立于 design-asset-sets；BYTEA 不可变字节）
-- 设计 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §2.B.2/§3.7。
-- requirement_id 可空 = 创建前暂存（创建/编辑时绑定）；ON DELETE CASCADE 随需求/项目删除清理字节；
-- 孤儿暂存（requirement_id IS NULL 超 TTL）由 purgeOrphanBodyImages 回收。无 ON UPDATE 触发器，绑定 UPDATE 显式 updated_at。
CREATE TABLE IF NOT EXISTS requirement_body_image (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id BIGINT       NULL REFERENCES requirement(id) ON DELETE CASCADE,
  mime_type      VARCHAR(64)  NOT NULL,
  size_bytes     INT          NOT NULL,
  sha256         CHAR(64)     NOT NULL,
  content        BYTEA        NOT NULL,
  uploaded_by    VARCHAR(64)  NOT NULL DEFAULT '',
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rbi_project ON requirement_body_image (project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_rbi_req ON requirement_body_image (requirement_id);
CREATE INDEX IF NOT EXISTS idx_rbi_project_sha ON requirement_body_image (project_id, sha256);

