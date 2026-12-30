-- ============================================================
-- REQ-2026-1724：统一需求编辑器——续轮起草与轮次隔离（设计 docs/design/2026-12-25-req-2026-1724-continue-editor-reuse.md §4）
-- 全部 additive + IF NOT EXISTS / DROP IF EXISTS，可重启幂等重放；UTC；无 ON UPDATE 触发器，UPDATE 显式 updated_at。
-- ① 轮次幂等键 client_token（部分唯一索引；旧轮/legacy 轮 NULL 不受约束）
-- ② 正文图片按轮绑定 round_id（创建/编辑绑定恒 NULL，语义不变）
-- ③ 设计资料集/清单按轮绑定 round_id；需求级唯一索引改部分索引（round_id IS NULL），
--    轮级每轮一份集/清单（uniq_das_round / uniq_dam_round）。
-- 实现期勘误（设计 §4 意图不变）：
--   a) uniq_dam 原为表级 UNIQUE 约束（非裸索引），DROP INDEX 无法移除 → 用 DROP CONSTRAINT IF EXISTS；
--   b) design_asset_set.state 原 VARCHAR(8) 容不下 'round_bound'（11 字符）→ 扩宽 VARCHAR(16)（加宽幂等）。
-- 回滚缓解（设计 §4 披露）：旧镜像重建全量 uniq_das_req/uniq_dam 前须先清理轮级数据
--   （DELETE FROM design_asset_set WHERE round_id IS NOT NULL 及对应 manifest，正文图 round_id 置空），或 forward-fix。
-- ============================================================
ALTER TABLE requirement_execution_round ADD COLUMN IF NOT EXISTS client_token VARCHAR(64) NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_rer_client_token
  ON requirement_execution_round (requirement_id, client_token) WHERE client_token IS NOT NULL;
ALTER TABLE requirement_body_image ADD COLUMN IF NOT EXISTS round_id BIGINT NULL
  REFERENCES requirement_execution_round(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_rbi_round ON requirement_body_image (round_id);
ALTER TABLE design_asset_set ADD COLUMN IF NOT EXISTS round_id BIGINT NULL
  REFERENCES requirement_execution_round(id) ON DELETE CASCADE;
ALTER TABLE design_asset_set ALTER COLUMN state TYPE VARCHAR(16);
DROP INDEX IF EXISTS uniq_das_req;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_das_req
  ON design_asset_set (requirement_id) WHERE requirement_id IS NOT NULL AND round_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_das_round
  ON design_asset_set (round_id) WHERE round_id IS NOT NULL;
ALTER TABLE design_asset_manifest ADD COLUMN IF NOT EXISTS round_id BIGINT NULL
  REFERENCES requirement_execution_round(id) ON DELETE CASCADE;
ALTER TABLE design_asset_manifest DROP CONSTRAINT IF EXISTS uniq_dam;
DROP INDEX IF EXISTS uniq_dam;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_dam
  ON design_asset_manifest (requirement_id, version) WHERE round_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uniq_dam_round
  ON design_asset_manifest (round_id) WHERE round_id IS NOT NULL;

-- ============================================================
-- REQ-2026-1733：流程编排 workflow orchestration（设计 docs/design/2026-12-25-workflow-orchestration.md §4）
-- 全部 additive：CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS / DROP+ADD CONSTRAINT，
-- 可重启幂等重放；不改既有表/列语义；UTC；无 ON UPDATE 触发器，UPDATE 显式 updated_at。
-- ① workflow_definition：项目级流程定义（一产线多条流程，唯一约束仅 project_id+name；
--    枚举合法性由路由 zod 保证，DDL 不加 CHECK；graph 为当前版本图，每次保存 version+1）
-- ② workflow_instance：流程实例（REQ-2026-1741 A2b：入队时创建 status='queued' 并拷贝 graph_snapshot+
--    definition_version，派发置 running；定义后续编辑/停用/删除不影响已入队/在途实例；一需求至多一个活跃实例，
--    部分唯一索引含 queued/running/waiting_human，与 uniq_rq_req 同构；历史只增不删）
-- ③ workflow_node_run：节点运行记录（走到才建行；seq 实例内执行序号从 1；decision 存人工决策留痕；
--    REQ-2026-1741 §6 additive 列 reminded_at/escalated_at/retry_count）
-- ④ requirement_queue 增 2 列：workflow_definition_id 入队即落（与 team_id 同构）、
--    workflow_instance_id 入队时回写（REQ-2026-1741 A2b，原派发时回写前移）；普通条目两列 NULL 行为逐字不变
-- ⑤ requirement_execution additive（Q8 已决 A）：channel 值域增 'workflow'（一实例一行执行历史，
--    task_id=实例 id 文本）+ workflow_instance_id 列；DROP+ADD CONSTRAINT 幂等扩值域（先例 ck_req_execution_mode）
-- ============================================================

CREATE TABLE IF NOT EXISTS workflow_definition (
  id            BIGSERIAL PRIMARY KEY,
  project_id    BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name          VARCHAR(128) NOT NULL,
  description   TEXT,
  enabled       BOOLEAN NOT NULL DEFAULT TRUE,
  version       INT NOT NULL DEFAULT 1,
  graph         JSONB NOT NULL,
  created_by    BIGINT REFERENCES app_user(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_wf_def_name UNIQUE (project_id, name)
);

CREATE TABLE IF NOT EXISTS workflow_instance (
  id                 BIGSERIAL PRIMARY KEY,
  project_id         BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id     BIGINT NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  queue_entry_id     BIGINT REFERENCES requirement_queue(id),
  definition_id      BIGINT NOT NULL REFERENCES workflow_definition(id),
  definition_version INT NOT NULL,
  graph_snapshot     JSONB NOT NULL,
  status             VARCHAR(16) NOT NULL DEFAULT 'running', -- queued(入队,A2b) | running | waiting_human | completed | failed | aborted
  current_node_id    VARCHAR(64),
  context            JSONB NOT NULL DEFAULT '{}'::jsonb,
  error              TEXT,
  started_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at        TIMESTAMPTZ,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- REQ-2026-1741 A2b（设计 §2.2）：实例与快照改入队时创建（status='queued'），一需求一活跃实例约束
-- 部分条件扩为含 queued——DROP + CREATE 幂等重建（先例 ck_req_execution_mode / ck_req_exec_channel）。
DROP INDEX IF EXISTS uniq_wf_instance_active_req;
CREATE UNIQUE INDEX uniq_wf_instance_active_req
  ON workflow_instance (requirement_id) WHERE status IN ('queued','running','waiting_human');
CREATE INDEX IF NOT EXISTS idx_wf_instance_project ON workflow_instance (project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_wf_instance_req ON workflow_instance (requirement_id, id DESC);

CREATE TABLE IF NOT EXISTS workflow_node_run (
  id            BIGSERIAL PRIMARY KEY,
  instance_id   BIGINT NOT NULL REFERENCES workflow_instance(id) ON DELETE CASCADE,
  node_id       VARCHAR(64) NOT NULL,
  node_type     VARCHAR(16) NOT NULL,
  seq           INT NOT NULL,
  status        VARCHAR(16) NOT NULL DEFAULT 'pending',
  team_task_id  VARCHAR(128),
  agent_task_id BIGINT,
  result_text   TEXT,
  conclusion    JSONB,
  decision      JSONB,
  error         TEXT,
  started_at    TIMESTAMPTZ,
  finished_at   TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_wf_node_run UNIQUE (instance_id, seq)
);

-- REQ-2026-1741 §6 数据模型增量（设计 §6，additive 幂等 ALTER；存量行取缺省值无需回填，§1.3）：
-- reminded_at/escalated_at：C 组三级升级链 T1/T2 一次性触达时刻（守卫 UPDATE 写入，本需求仅落列）；
-- retry_count：D 组重试率数据源（失败续跑重置节点时 +1，本需求仅落列缺省 0）。
ALTER TABLE workflow_node_run ADD COLUMN IF NOT EXISTS reminded_at TIMESTAMPTZ;
ALTER TABLE workflow_node_run ADD COLUMN IF NOT EXISTS escalated_at TIMESTAMPTZ;
ALTER TABLE workflow_node_run ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
-- 事件类型 additive（设计 §6）：workflow_decision_reminded / workflow_decision_escalated。
-- requirement_event.event_type 为自由 VARCHAR(32)（无 CHECK/枚举约束），新值无需 DDL，由 C 组升级链写入。

ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS workflow_definition_id BIGINT;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS workflow_instance_id BIGINT;

ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS workflow_instance_id BIGINT;
ALTER TABLE requirement_execution DROP CONSTRAINT IF EXISTS ck_req_exec_channel;
ALTER TABLE requirement_execution ADD CONSTRAINT ck_req_exec_channel CHECK (channel IN ('team','solo','workflow'));

-- 需求分流规则（设计 docs/design/2026-12-26-requirement-routing-rules.md §5）：
-- Webhook 自动入队为「按分流规则入队」时，需求首次入库按规则匹配并加入目标流程的队列（未命中回落默认团队）。
-- conditions = [{field, op, value}]（行间 AND；field ∈ owner|priority|title|source，由服务层 zod 校验，不加 DB CHECK）；
-- priority 数值小者先匹配，同值按 id 升序；目标流程外键 RESTRICT + 服务层删除保护（规则引用中的流程不可删除）。
CREATE TABLE IF NOT EXISTS requirement_routing_rule (
  id                     BIGSERIAL PRIMARY KEY,
  project_id             BIGINT NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  name                   VARCHAR(64) NOT NULL,
  priority               INT NOT NULL DEFAULT 100,
  enabled                BOOLEAN NOT NULL DEFAULT TRUE,
  conditions             JSONB NOT NULL,
  workflow_definition_id BIGINT NOT NULL REFERENCES workflow_definition(id) ON DELETE RESTRICT,
  created_by             BIGINT REFERENCES app_user(id),
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_rrr_name UNIQUE (project_id, name)
);
CREATE INDEX IF NOT EXISTS idx_rrr_project ON requirement_routing_rule (project_id, priority, id);

-- Agent 只读授权。主动绑定，存量团队没有授权。绑定被删时同步清除。
CREATE TABLE IF NOT EXISTS agent_read_grant (
  binding_id BIGINT PRIMARY KEY REFERENCES project_agent_team(id) ON DELETE CASCADE,
  project_id INT NOT NULL,
  team_id VARCHAR(64) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL,
  instance VARCHAR(32) NOT NULL,
  digest CHAR(64) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Separate, expiring release capabilities. Never re-use the read grant.
CREATE TABLE IF NOT EXISTS agent_lease_grant (
  binding_id BIGINT NOT NULL REFERENCES project_agent_team(id) ON DELETE CASCADE,
  project_id INT NOT NULL, team_id VARCHAR(64) NOT NULL,
  workspace_id VARCHAR(64) NOT NULL, instance VARCHAR(32) NOT NULL,
  purpose VARCHAR(8) NOT NULL CHECK(purpose IN ('deploy','verify')),
  digest CHAR(64) UNIQUE NOT NULL, expires_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY(binding_id,purpose)
);

-- At most one Flow trigger attempt per deploy lease, including uncertain outcomes.
CREATE TABLE IF NOT EXISTS agent_flow_claim (
 lease_id BIGINT PRIMARY KEY REFERENCES deploy_lease(id) ON DELETE CASCADE,
 claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============================================================
-- REQ-2026-1768：项目级发布协调（一次登记、一次触发）——台账向后兼容最小扩展。
-- 旧行/旧读取方不受影响：新列全部可空（updated_at 带缺省），legacy 行 state=NULL 按「仅登记」处理。
-- state 值域由服务层约束：registered=已登记待触发 / triggered=已确认运行 / unknown=触发结果未知 / rejected=明确拒绝。
-- ============================================================
ALTER TABLE agent_flow_claim ADD COLUMN IF NOT EXISTS pipeline_id BIGINT;
ALTER TABLE agent_flow_claim ADD COLUMN IF NOT EXISTS run_id BIGINT;
ALTER TABLE agent_flow_claim ADD COLUMN IF NOT EXISTS commit_sha VARCHAR(40);
ALTER TABLE agent_flow_claim ADD COLUMN IF NOT EXISTS state VARCHAR(16);
ALTER TABLE agent_flow_claim ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- ============================================================
-- REQ-2026-1764：操作审计统一落库（append-only，设计 docs/design/2026-12-27-req-2026-1764-operation-audit.md §5）
-- 一行 = 一次可审计操作；全仓仅 INSERT，无 UPDATE/DELETE 路径，无清理任务。
-- 业务对象删除后审计保留：user_id/project_id 外键 ON DELETE SET NULL（严禁 CASCADE）；
-- resource_id 多态文本无外键；username 为操作时刻快照。无 updated_at 列（永不改写）。
-- actor_kind/result 值域由服务层常量约束（project_role VARCHAR 无 CHECK 先例同口径）。
-- ============================================================
CREATE TABLE IF NOT EXISTS audit_log (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id       INT          NULL,
  username      VARCHAR(64)  NOT NULL DEFAULT '',
  actor_kind    VARCHAR(16)  NOT NULL DEFAULT 'user',
  action        VARCHAR(64)  NOT NULL,
  resource_type VARCHAR(32)  NOT NULL DEFAULT '',
  resource_id   VARCHAR(64)  NOT NULL DEFAULT '',
  project_id    INT          NULL,
  detail        JSONB        NOT NULL DEFAULT '{}'::jsonb,
  ip            VARCHAR(64)  NOT NULL DEFAULT '',
  ua            VARCHAR(512) NOT NULL DEFAULT '',
  result        VARCHAR(16)  NOT NULL DEFAULT 'success',
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_audit_user    FOREIGN KEY (user_id)    REFERENCES app_user(id) ON DELETE SET NULL,
  CONSTRAINT fk_audit_project FOREIGN KEY (project_id) REFERENCES project(id)  ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_project  ON audit_log (project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_user     ON audit_log (user_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action   ON audit_log (action, id DESC);
CREATE INDEX IF NOT EXISTS idx_audit_resource ON audit_log (resource_type, resource_id);

-- REQ-2026-1764：登出改 revoked_at 标记不删行（幂等加列；存量行 NULL=未撤销，语义不变）。
-- getUserByToken 追加 revoked_at IS NULL 过滤；deleteSession 改守卫 UPDATE；
-- 过期清理循环逐字不动（登录/登出历史永久事实在 audit_log）。
ALTER TABLE user_session ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ NULL;

-- ============================================================
-- REQ-2026-1735（多副本安全 R2）：在途工作行归属与心跳。
-- owner_pod = 受理进程身份（Pod 名#boot-id，services/process-identity.ts）；
-- heartbeat_at = 执行期心跳最近一次落库时刻（UTC）。
-- 旧行/旧版本写入行缺省 NULL = 历史遗留，recover* 按升级兼容分支收敛（设计 §5）。
-- 幂等加列（IF NOT EXISTS），无 ON UPDATE 触发器；心跳/收敛 UPDATE 显式置 updated_at。
-- 终态行保留 owner_pod/heartbeat_at（历史归属可审计）；收敛判定以状态列过滤。
-- ============================================================
ALTER TABLE agent_task           ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE agent_task           ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;
ALTER TABLE agent_review         ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE agent_review         ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;
ALTER TABLE requirement_forward  ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE requirement_forward  ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;
ALTER TABLE agent_team_provision ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE agent_team_provision ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;
ALTER TABLE kb_sync_job          ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE kb_sync_job          ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;
ALTER TABLE refactor_plan        ADD COLUMN IF NOT EXISTS owner_pod    VARCHAR(160) NULL;
ALTER TABLE refactor_plan        ADD COLUMN IF NOT EXISTS heartbeat_at TIMESTAMPTZ  NULL;

-- 收敛扫描 partial index（只覆盖在途态，小索引；幂等）
CREATE INDEX IF NOT EXISTS idx_agent_task_stale_owner   ON agent_task (owner_pod, heartbeat_at)           WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_agent_review_stale_owner ON agent_review (owner_pod, heartbeat_at)         WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_req_forward_stale_owner  ON requirement_forward (owner_pod, heartbeat_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_atp_stale_owner          ON agent_team_provision (owner_pod, heartbeat_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_kbsync_job_stale_owner   ON kb_sync_job (owner_pod, heartbeat_at)          WHERE state  = 'running';
CREATE INDEX IF NOT EXISTS idx_refactor_stale_owner     ON refactor_plan (owner_pod, heartbeat_at)        WHERE status = 'analyzing';

-- ============================================================
-- REQ-2026-1770（产线观测 E01）：团队配置快照。
-- 下发/续轮/重试三类「绑定实际团队任务」事件发生时留存当时生效的配置证据；
-- 读路径只查本表，禁止回退当前配置（无证据字段 NULL，展示层渲染「未知」）。
-- binding_event_key = <dispatch|continue|retry>:<config_declared|runtime_observed>：
-- 同一绑定两类来源并存两条、以键后缀可辨；五元组唯一约束逐字按需求口径。
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；UTC；无触发器。
-- ============================================================
CREATE TABLE IF NOT EXISTS team_config_snapshot (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id        BIGINT       NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id    BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  round_no          INT          NOT NULL,
  attempt_no        INT          NOT NULL,
  team_task_id      VARCHAR(64)  NOT NULL,
  binding_event_key VARCHAR(96)  NOT NULL,
  binding_event     VARCHAR(16)  NOT NULL,
  team_id           VARCHAR(64)  NULL,
  team_name         VARCHAR(128) NULL,
  members           JSONB        NULL,
  model             JSONB        NULL,
  prompt_refs       JSONB        NULL,
  skill_refs        JSONB        NULL,
  permission_digest VARCHAR(512) NULL,
  source            VARCHAR(24)  NOT NULL,
  version_mix       BOOLEAN      NOT NULL DEFAULT FALSE,
  version_conflicts JSONB        NULL,
  captured_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_tcs_source CHECK (source IN ('config_declared','runtime_observed')),
  CONSTRAINT ck_tcs_event CHECK (binding_event IN ('dispatch','continue','retry')),
  CONSTRAINT uniq_tcs_binding UNIQUE (requirement_id, round_no, attempt_no, team_task_id, binding_event_key)
);
CREATE INDEX IF NOT EXISTS idx_tcs_project_req ON team_config_snapshot (project_id, requirement_id, round_no);

-- ============================================================
-- REQ-2026-1771（产线观测 E02）：执行尝试统计事实层（全部 additive）。
-- 任务结束后异步归集：任务事件流（listTaskEventsPaged 游标分页拉全量）+ 子任务指派分段 +
-- 执行行 usage（REQ-2026-1546 采集器独占写入面，Token 单一来源）按 attempt 对齐落库。
-- 幂等键 (attempt_id, compute_version)：同版本重复归集不新增行；attempt_id = 团队任务 ULID
-- （每次派发尝试创建独立团队任务，执行行 uniq_req_exec 保证一 attempt 一行）。
-- 汇总查询只读本节预计算表；请求路径零 SLS 逐单调用（SLS 仅经既有 1546 离线补采间接供数）。
-- 三态独立状态字段：events_state（截断/无权限/未采集）、token_state、coverage_state（覆盖缺失不推断等待）。
-- 失败重试留痕：retry_count / last_error / next_retry_at（退避）；历史回填作业表带进度与结果统计。
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；UTC；无触发器，UPDATE/UPSERT 显式 updated_at。
-- ============================================================
CREATE TABLE IF NOT EXISTS execution_attempt_stats (
  id                    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id            INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id        BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  requirement_code      VARCHAR(32)  NOT NULL,
  task_id               VARCHAR(64)  NOT NULL,
  attempt_id            VARCHAR(64)  NOT NULL,
  attempt_no            INT          NOT NULL DEFAULT 1,
  compute_version       VARCHAR(16)  NOT NULL,
  outcome               VARCHAR(16)  NOT NULL,
  window_start          TIMESTAMPTZ  NULL,
  window_end            TIMESTAMPTZ  NULL,
  source                VARCHAR(64)  NOT NULL,
  missing_reason        TEXT         NULL,
  input_digest          VARCHAR(64)  NOT NULL,
  collect_state         VARCHAR(16)  NOT NULL DEFAULT 'collected',
  events_state          VARCHAR(16)  NOT NULL DEFAULT 'ok',
  events_detail         TEXT         NULL,
  token_state           VARCHAR(16)  NOT NULL DEFAULT 'uncollected',
  token_detail          TEXT         NULL,
  token_total           BIGINT       NULL,
  coverage_state        VARCHAR(16)  NOT NULL DEFAULT 'ok',
  coverage_missing_ms   BIGINT       NULL,
  coverage_reason       TEXT         NULL,
  active_ms             BIGINT       NULL,
  event_count           INT          NOT NULL DEFAULT 0,
  subtask_count         INT          NULL,
  completed_subtask_count INT        NULL,
  role_stats            JSONB        NOT NULL DEFAULT '[]'::jsonb,
  retry_count           INT          NOT NULL DEFAULT 0,
  last_error            TEXT         NULL,
  next_retry_at         TIMESTAMPTZ  NULL,
  collected_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_eas_collect  CHECK (collect_state IN ('collected','failed')),
  CONSTRAINT ck_eas_events   CHECK (events_state IN ('ok','truncated','forbidden','uncollected')),
  CONSTRAINT ck_eas_token    CHECK (token_state IN ('ok','uncollected','forbidden','truncated')),
  CONSTRAINT ck_eas_coverage CHECK (coverage_state IN ('ok','missing','unknown')),
  CONSTRAINT uniq_eas_attempt_version UNIQUE (attempt_id, compute_version)
);
CREATE INDEX IF NOT EXISTS idx_eas_req          ON execution_attempt_stats (requirement_id, attempt_no);
CREATE INDEX IF NOT EXISTS idx_eas_project_code ON execution_attempt_stats (project_id, requirement_code);
CREATE INDEX IF NOT EXISTS idx_eas_task         ON execution_attempt_stats (task_id);
CREATE INDEX IF NOT EXISTS idx_eas_retry        ON execution_attempt_stats (next_retry_at) WHERE collect_state = 'failed';

-- 子任务对齐明细（AC1：按 requirementCode/taskId/subtaskId/attemptId 只读 SQL 可查）。
-- 同一 attempt 的事实层行数恒 1（上表）；本表为 attempt 内子任务维度明细，键 (attempt_id, subtask_id, compute_version)。
CREATE TABLE IF NOT EXISTS execution_attempt_subtask_stats (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id   BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  requirement_code VARCHAR(32)  NOT NULL,
  task_id          VARCHAR(64)  NOT NULL,
  attempt_id       VARCHAR(64)  NOT NULL,
  subtask_id       VARCHAR(64)  NOT NULL,
  compute_version  VARCHAR(16)  NOT NULL,
  window_start     TIMESTAMPTZ  NULL,
  window_end       TIMESTAMPTZ  NULL,
  source           VARCHAR(64)  NOT NULL,
  missing_reason   TEXT         NULL,
  role_label       VARCHAR(64)  NULL,
  agent_id         VARCHAR(64)  NULL,
  active_ms        BIGINT       NULL,
  event_count      INT          NOT NULL DEFAULT 0,
  segment_count    INT          NOT NULL DEFAULT 0,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_eass_attempt_sub_version UNIQUE (attempt_id, subtask_id, compute_version)
);
CREATE INDEX IF NOT EXISTS idx_eass_req     ON execution_attempt_subtask_stats (requirement_id, attempt_id);
CREATE INDEX IF NOT EXISTS idx_eass_subtask ON execution_attempt_subtask_stats (subtask_id);

-- 历史回填作业（时间窗 + 需求范围；进度与结果统计可查；多副本经守卫 UPDATE 单活认领）。
CREATE TABLE IF NOT EXISTS execution_stats_backfill_job (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  window_start TIMESTAMPTZ  NULL,
  window_end   TIMESTAMPTZ  NULL,
  scope        JSONB        NOT NULL DEFAULT '{}'::jsonb,
  state        VARCHAR(16)  NOT NULL DEFAULT 'pending',
  owner_pod    VARCHAR(160) NULL,
  total        INT          NOT NULL DEFAULT 0,
  processed    INT          NOT NULL DEFAULT 0,
  collected    INT          NOT NULL DEFAULT 0,
  failed       INT          NOT NULL DEFAULT 0,
  skipped      INT          NOT NULL DEFAULT 0,
  last_error   TEXT         NULL,
  created_by   VARCHAR(64)  NOT NULL DEFAULT '',
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  finished_at  TIMESTAMPTZ  NULL,
  CONSTRAINT ck_esbj_state CHECK (state IN ('pending','running','completed','failed'))
);
CREATE INDEX IF NOT EXISTS idx_esbj_project ON execution_stats_backfill_job (project_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_esbj_state   ON execution_stats_backfill_job (state, updated_at);
-- REQ-2026-1774（产线观测 E05）：TL 职责基线与行为差异识别。
-- 职责基线按「项目×团队」版本递增维护（八类含「未知」，带规则版本）；
-- 行为事件=确定性事件流中 TL 本人行为（eventId 去重，唯一键幂等）；
-- 提示=行为职责∉基线应然职责（唯一键 execution_id+event_id，重复归集保留人工标注）。
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；UTC；无触发器，UPDATE/UPSERT 显式 updated_at。
-- ============================================================
CREATE TABLE IF NOT EXISTS tl_duty_baseline (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id   INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  team_id      VARCHAR(128) NOT NULL,
  version      INT          NOT NULL,
  rule_version VARCHAR(32)  NOT NULL,
  duties       JSONB        NOT NULL,
  note         TEXT         NULL,
  created_by   VARCHAR(128) NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_tl_duty_baseline UNIQUE (project_id, team_id, version)
);

CREATE TABLE IF NOT EXISTS tl_behavior_event (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  execution_id   BIGINT       NOT NULL REFERENCES requirement_execution(id) ON DELETE CASCADE,
  team_task_id   VARCHAR(64)  NOT NULL,
  team_id        VARCHAR(128) NULL,
  event_id       VARCHAR(64)  NOT NULL,
  event_type     VARCHAR(64)  NOT NULL,
  sub_task_id    VARCHAR(64)  NULL,
  actor_id       VARCHAR(128) NULL,
  actor_type     VARCHAR(16)  NULL,
  occurred_at    TIMESTAMPTZ  NULL,
  behavior       VARCHAR(32)  NOT NULL,
  duty           VARCHAR(16)  NOT NULL,
  evidence       JSONB        NOT NULL DEFAULT '{}',
  semantic_state VARCHAR(16)  NOT NULL DEFAULT 'none',
  semantic_duty  VARCHAR(16)  NULL,
  semantic_note  TEXT         NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_tl_behavior_event UNIQUE (team_task_id, event_id),
  CONSTRAINT ck_tl_behavior_duty CHECK (duty IN ('intent','dispatch','code_reading','tech_review','compile_test','env_debug','delivery_summary','unknown')),
  CONSTRAINT ck_tl_behavior_sem CHECK (semantic_state IN ('none','pending','done','failed','unavailable')),
  CONSTRAINT ck_tl_behavior_sem_duty CHECK (semantic_duty IS NULL OR semantic_duty IN ('intent','dispatch','code_reading','tech_review','compile_test','env_debug','delivery_summary','unknown'))
);
CREATE INDEX IF NOT EXISTS idx_tl_behavior_exec ON tl_behavior_event (execution_id);
CREATE INDEX IF NOT EXISTS idx_tl_behavior_req ON tl_behavior_event (requirement_id);

CREATE TABLE IF NOT EXISTS tl_duty_hint (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id   BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  execution_id     BIGINT       NOT NULL REFERENCES requirement_execution(id) ON DELETE CASCADE,
  team_task_id     VARCHAR(64)  NOT NULL,
  team_id          VARCHAR(128) NOT NULL,
  baseline_version INT          NOT NULL,
  rule_version     VARCHAR(32)  NOT NULL,
  event_id         VARCHAR(64)  NOT NULL,
  sub_task_id      VARCHAR(64)  NULL,
  actor_id         VARCHAR(128) NOT NULL,
  actor_role       VARCHAR(32)  NOT NULL,
  behavior         VARCHAR(32)  NOT NULL,
  duty             VARCHAR(16)  NOT NULL,
  occurred_at      TIMESTAMPTZ  NULL,
  explanation      TEXT         NOT NULL,
  evidence         JSONB        NOT NULL DEFAULT '{}',
  annotation       VARCHAR(24)  NULL,
  annotated_by     VARCHAR(128) NULL,
  annotated_at     TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_tl_duty_hint UNIQUE (execution_id, event_id),
  CONSTRAINT ck_tl_duty_hint_annotation CHECK (annotation IS NULL OR annotation IN ('reasonable_fallback','deviation','misjudgment'))
);
CREATE INDEX IF NOT EXISTS idx_tl_duty_hint_req ON tl_duty_hint (requirement_id);

-- ============================================================
-- REQ-2026-1777（产线观测 E08）：评审-修复证据链（意见↔缺陷↔提交↔复验关联存储）
-- 设计契约：docs/design/2026-12-28-req-2026-1777-e08-review-fix-evidence.md
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；UTC；无触发器，UPDATE/UPSERT 显式 updated_at。
-- 去重：同一缺陷多人报告只计一次（uniq_rfd_project_key），首报保留（report seq=1，首报字段恒不覆盖）；
-- 已验证修复 = 修复提交 + 复验证据（pass）同时具备（读侧派生，不落状态列）；
-- requirement_id NULL = 无法关联需求 → 读侧显式「未知」单列，不计入任何通过率分母。
-- ============================================================

CREATE TABLE IF NOT EXISTS review_opinion (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id  BIGINT       NULL REFERENCES requirement(id) ON DELETE CASCADE,
  source          VARCHAR(32)  NOT NULL,
  source_key      VARCHAR(200) NOT NULL,
  repo_id         INT          NULL,
  mr_local_id     INT          NULL,
  opinion         VARCHAR(16)  NOT NULL,
  comment         TEXT         NOT NULL DEFAULT '',
  reviewer_role   VARCHAR(64)  NULL,
  reviewer_id     VARCHAR(128) NULL,
  reviewer_name   VARCHAR(128) NULL,
  opinion_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_ro_opinion CHECK (opinion IN ('PASS','NOT_PASS','COMMENT')),
  CONSTRAINT uniq_ro_source UNIQUE (project_id, source, source_key)
);
CREATE INDEX IF NOT EXISTS idx_ro_project_time ON review_opinion (project_id, opinion_at DESC);
CREATE INDEX IF NOT EXISTS idx_ro_req ON review_opinion (requirement_id);

CREATE TABLE IF NOT EXISTS review_defect (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id          INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id      BIGINT       NULL REFERENCES requirement(id) ON DELETE CASCADE,
  defect_key          VARCHAR(200) NOT NULL,
  title               VARCHAR(300) NOT NULL,
  detail              TEXT         NOT NULL DEFAULT '',
  severity            VARCHAR(16)  NULL,
  first_reporter_role VARCHAR(64)  NULL,
  first_reporter_id   VARCHAR(128) NULL,
  first_reporter_name VARCHAR(128) NULL,
  first_reported_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  report_count        INT          NOT NULL DEFAULT 1,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_rfd_project_key UNIQUE (project_id, defect_key)
);
CREATE INDEX IF NOT EXISTS idx_rfd_project_time ON review_defect (project_id, first_reported_at DESC);
CREATE INDEX IF NOT EXISTS idx_rfd_req ON review_defect (requirement_id);

CREATE TABLE IF NOT EXISTS review_defect_report (
  id            BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  defect_id     BIGINT       NOT NULL REFERENCES review_defect(id) ON DELETE CASCADE,
  project_id    INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  seq           INT          NOT NULL,
  kind          VARCHAR(16)  NOT NULL DEFAULT 'report',
  opinion_id    BIGINT       NULL REFERENCES review_opinion(id) ON DELETE SET NULL,
  reporter_role VARCHAR(64)  NULL,
  reporter_id   VARCHAR(128) NULL,
  reporter_name VARCHAR(128) NULL,
  note          TEXT         NOT NULL DEFAULT '',
  source_key    VARCHAR(200) NOT NULL,
  reported_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at    TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_rdr_kind CHECK (kind IN ('report','reverify')),
  CONSTRAINT uniq_rdr_defect_source UNIQUE (defect_id, source_key),
  CONSTRAINT uniq_rdr_defect_seq UNIQUE (defect_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_rdr_defect ON review_defect_report (defect_id, seq);

CREATE TABLE IF NOT EXISTS review_fix_link (
  id                  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id          INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  defect_id           BIGINT       NOT NULL REFERENCES review_defect(id) ON DELETE CASCADE,
  fix_seq             INT          NOT NULL DEFAULT 1,
  opinion_id          BIGINT       NULL REFERENCES review_opinion(id) ON DELETE SET NULL,
  commit_sha          VARCHAR(64)  NULL,
  repo_id             INT          NULL,
  mr_local_id         INT          NULL,
  commit_ref          VARCHAR(300) NULL,
  commit_at           TIMESTAMPTZ  NULL,
  reverify_kind       VARCHAR(32)  NULL,
  reverify_ref        VARCHAR(300) NULL,
  reverify_verdict    VARCHAR(16)  NULL,
  reverify_at         TIMESTAMPTZ  NULL,
  reverify_commit_sha VARCHAR(64)  NULL,
  created_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_rfl_verdict CHECK (reverify_verdict IS NULL OR reverify_verdict IN ('pass','fail','blocked','unknown')),
  CONSTRAINT uniq_rfl_defect_seq UNIQUE (defect_id, fix_seq)
);
CREATE INDEX IF NOT EXISTS idx_rfl_project ON review_fix_link (project_id);
CREATE INDEX IF NOT EXISTS idx_rfl_defect ON review_fix_link (defect_id, fix_seq);

-- ============================================================
-- REQ-2026-1781：单兵任务 AG-UI 过程事件（原始 SSE 落库；init.sql 前文为复盘预留的 agent_task_event）。
-- 由 runPreparedAgentTask 在事件到达时采集：增量类事件（TEXT_MESSAGE_CONTENT / THINKING_TEXT / TOOL_CALL_ARGS）
-- 按到达顺序合并成行，其余事件一条一行；seq = 任务内到达序号。
-- payload 为落库前脱敏后的原始事件；单条超限只留 { type, hdTruncated:true, preview }；
-- 行数超限丢弃并补一行 HD_OVERFLOW（event_type 列即该值，payload 携 dropped/limit）。
-- 查询按 (task_id, seq)；保留期清理按 received_at。幂等：CREATE TABLE/INDEX IF NOT EXISTS；UTC；无触发器。
-- ============================================================
-- ============================================================
CREATE TABLE IF NOT EXISTS agent_task_event (
  id          BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  task_id     BIGINT       NOT NULL REFERENCES agent_task(id) ON DELETE CASCADE,
  seq         INT          NOT NULL,
  event_type  VARCHAR(64)  NOT NULL,
  payload     JSONB        NOT NULL,
  received_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_agent_task_event_seq ON agent_task_event (task_id, seq);
CREATE INDEX IF NOT EXISTS idx_agent_task_event_received ON agent_task_event (received_at);

-- ============================================================
-- REQ-2026-1778（产线观测 E09）：配置与行为证据优化建议（人工确认生效）
-- 设计契约：docs/design/2026-12-28-req-2026-1778-e09-optimization-suggestions.md
-- 三态 configured/loaded/invoked 由确定性规则生成；人工决定（manual_*）粘性，refresh 不覆盖
-- （requirement-dependency-service manualStrength 同范式）；除本表人工决定落库与 audit_log 外全程只读。
-- 幂等：CREATE TABLE IF NOT EXISTS / CREATE INDEX IF NOT EXISTS；UTC；无触发器，UPDATE/UPSERT 显式 updated_at。
-- ============================================================
CREATE TABLE IF NOT EXISTS optimization_suggestion (
  id                     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id             INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id         BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  requirement_code       VARCHAR(32)  NOT NULL,
  suggestion_key         VARCHAR(300) NOT NULL,
  kind                   VARCHAR(24)  NOT NULL,
  team_task_id           VARCHAR(64)  NULL,
  team_id                VARCHAR(128) NULL,
  team_name              VARCHAR(128) NULL,
  agent_id               VARCHAR(64)  NULL,
  skill_name             VARCHAR(128) NULL,
  state                  VARCHAR(16)  NOT NULL,
  title                  TEXT         NOT NULL,
  reason                 TEXT         NOT NULL,
  counter_example        TEXT         NULL,
  suggested_adjustment   TEXT         NOT NULL,
  verification_metric    TEXT         NOT NULL,
  evidence               JSONB        NOT NULL DEFAULT '{}'::jsonb,
  batch_compare          JSONB        NULL,
  input_digest           VARCHAR(64)  NOT NULL,
  rule_version           VARCHAR(32)  NOT NULL,
  manual_decision        VARCHAR(16)  NULL,
  manual_by              VARCHAR(128) NULL,
  manual_at              TIMESTAMPTZ  NULL,
  manual_note            TEXT         NULL,
  stale                  BOOLEAN      NOT NULL DEFAULT FALSE,
  generated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at             TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_os_state CHECK (state IN ('configured','loaded','invoked')),
  CONSTRAINT ck_os_kind CHECK (kind IN ('skill_state','version_mix')),
  CONSTRAINT ck_os_manual CHECK (manual_decision IS NULL OR manual_decision IN ('confirmed','rejected')),
  CONSTRAINT uniq_os_key UNIQUE (requirement_id, suggestion_key)
);
CREATE INDEX IF NOT EXISTS idx_os_project_req ON optimization_suggestion (project_id, requirement_id);
CREATE INDEX IF NOT EXISTS idx_os_req_state ON optimization_suggestion (requirement_id, state);

-- ============================================================
-- REQ-2026-1736（多副本安全 R3）：三类「POST 落内存 → GET 轮询」异步状态外置到 DB。
-- 设计 docs/design/2026-12-27-req-2026-1736-async-state-db.md §5（三流程表结构草案）。
-- 受理 Pod 执行 + DB 权威状态：任意副本可受理/轮询/取消；执行记录零污染（不写 agent_task/event_log/requirement_event）。
-- 纪律：幂等（IF NOT EXISTS）、全链路 UTC（会话 timezone=UTC）、UPDATE 显式 updated_at、无 ON UPDATE 触发器；
-- 状态枚举不加 CHECK（agent_team_provision 先例同口径，服务层守卫枚举）；owner_pod/heartbeat_at 复用 R2 范式。
-- HD_ASYNC_STATE_DB=off 回退档：三服务走纯内存路径，零 DB 读写，三新表恒空（心跳/收敛/purge 对其 no-op）。
-- ============================================================

-- ① AI 帮写草稿（requirement-draft-service.ts drafts Map 外置）
CREATE TABLE IF NOT EXISTS requirement_draft (
  id                BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  draft_id          VARCHAR(64)  NOT NULL,
  project_id        INT          NOT NULL,
  user_id           INT          NOT NULL,
  mode              VARCHAR(16)  NOT NULL DEFAULT 'create',   -- create | continue
  requirement_id    INT          NULL,                        -- mode=continue 非空
  idea              TEXT         NOT NULL DEFAULT '',         -- 用户想法文本（非密钥，DTO 本就回显）
  status            VARCHAR(16)  NOT NULL DEFAULT 'running',  -- running | success | error | cancelled
  phase             VARCHAR(32)  NULL,
  phases            JSONB        NOT NULL DEFAULT '[]',       -- DraftPhaseStat[4]
  draft             JSONB        NULL,                        -- DraftPayload（success 终态四字段 + overlap/suggestion/suggestions）
  error             JSONB        NULL,                        -- {code,detail}
  run_id            VARCHAR(128) NULL,
  thread_id         VARCHAR(128) NULL,
  duration_ms       BIGINT       NULL,
  trace_id          VARCHAR(64)  NOT NULL,
  partial_recovered BOOLEAN      NOT NULL DEFAULT FALSE,
  cancelled_at      TIMESTAMPTZ  NULL,                        -- 跨 Pod 取消标记（设计 §7）
  owner_pod         VARCHAR(160) NULL,
  heartbeat_at      TIMESTAMPTZ  NULL,
  created_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_req_draft_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT fk_req_draft_req     FOREIGN KEY (requirement_id) REFERENCES requirement(id) ON DELETE SET NULL,
  CONSTRAINT uniq_req_draft_id UNIQUE (draft_id)
);
-- 跨 Pod 单飞：同 user×project 至多一个 running（部分唯一索引，终态/取消即释放唯一位）
CREATE UNIQUE INDEX IF NOT EXISTS uniq_req_draft_running_user ON requirement_draft (project_id, user_id) WHERE status = 'running';
-- R2 收敛扫描 partial index（只覆盖在途态）
CREATE INDEX IF NOT EXISTS idx_req_draft_stale_owner ON requirement_draft (owner_pod, heartbeat_at) WHERE status = 'running';
-- TTL 清扫 partial index（终态行）
CREATE INDEX IF NOT EXISTS idx_req_draft_sweep ON requirement_draft (updated_at) WHERE status <> 'running';

-- ② drafter 一键创建编排（drafter-provision-service.ts provisions/runningByWs Map 外置）
CREATE TABLE IF NOT EXISTS drafter_provision (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  provision_id     VARCHAR(64)  NOT NULL,
  project_id       INT          NOT NULL,
  instance         VARCHAR(32)  NOT NULL,
  region           VARCHAR(24)  NOT NULL,
  workspace_id     VARCHAR(64)  NOT NULL,
  ws_key           VARCHAR(160) NOT NULL,                     -- instance/region/workspaceId（单飞键）
  status           VARCHAR(16)  NOT NULL DEFAULT 'running',   -- running | success | error（三态枚举不变，前端兼容）
  depth            VARCHAR(8)   NULL,                         -- full | lite
  adopted          BOOLEAN      NOT NULL DEFAULT FALSE,
  agent_id         VARCHAR(64)  NULL,
  agent_name       VARCHAR(64)  NOT NULL DEFAULT 'hd-drafter',
  model            JSONB        NULL,                         -- {connectionId,modelName}
  degraded_reasons JSONB        NOT NULL DEFAULT '[]',
  notices          JSONB        NOT NULL DEFAULT '[]',
  steps            JSONB        NOT NULL DEFAULT '[]',        -- ProvisionStep[8]
  error            JSONB        NULL,                         -- {code,detail}
  duration_ms      BIGINT       NULL,
  owner_pod        VARCHAR(160) NULL,
  heartbeat_at     TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_drafter_prov_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT uniq_drafter_prov_id UNIQUE (provision_id)
);
-- 跨 Pod 单飞：同 workspace 至多一个 running（跨项目同 ws 互斥——云资源按 ws 唯一）
CREATE UNIQUE INDEX IF NOT EXISTS uniq_drafter_prov_running_ws ON drafter_provision (ws_key) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_drafter_prov_stale_owner ON drafter_provision (owner_pod, heartbeat_at) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS idx_drafter_prov_sweep ON drafter_provision (updated_at) WHERE status <> 'running';

-- failedReported 外置：ws 级 Failed 实例标记（首次报错登记，重试自动清理重建锚点，契约 §6.3/§6.4 语义保持）
CREATE TABLE IF NOT EXISTS drafter_provision_failed (
  ws_key     VARCHAR(160) PRIMARY KEY,
  agent_id   VARCHAR(64)  NOT NULL,
  updated_at TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);

-- ③ assist 对话式创建会话（agent-team-assist-service.ts sessions Map 外置）
-- config 存脱敏骨架（无口令/apiKey 明文）；口令/apiKey 以 secret-box 信封密文存 secrets 列（设计 §10）；DTO 仅掩码。
-- 会话跨重启保留（messages/config 落库）；仅在途轮（running=true）收敛为可重试中断。
CREATE TABLE IF NOT EXISTS team_assist_session (
  id           BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id   VARCHAR(64)  NOT NULL,
  project_id   INT          NOT NULL,
  user_id      INT          NOT NULL,
  phase        VARCHAR(16)  NOT NULL DEFAULT 'intake',        -- intake | propose | confirm
  running      BOOLEAN      NOT NULL DEFAULT FALSE,           -- 一轮 LLM 是否在途
  messages     JSONB        NOT NULL DEFAULT '[]',            -- AssistMessage[]
  config       JSONB        NOT NULL DEFAULT '{}',            -- AssistConfig 脱敏骨架（无 password/apiKey 明文）
  secrets      JSONB        NOT NULL DEFAULT '{}',            -- {adminPassword?:CipherEnvelope, modelApiKey?:CipherEnvelope}（密文）
  error        JSONB        NULL,                             -- {code,detail}
  repo         JSONB        NULL,                             -- {url,label,commit,block,truncated}（仓库上下文，非密钥）
  owner_pod    VARCHAR(160) NULL,                             -- 当前轮执行 Pod（每轮 postAssistMessage 更新）
  heartbeat_at TIMESTAMPTZ  NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT fk_assist_session_project FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE,
  CONSTRAINT uniq_assist_session_id UNIQUE (session_id),
  CONSTRAINT uniq_assist_session_user UNIQUE (project_id, user_id)   -- 同 user×project 至多一个存活会话（过期行由 sweep 删除释放唯一位）
);
CREATE INDEX IF NOT EXISTS idx_assist_session_stale_owner ON team_assist_session (owner_pod, heartbeat_at) WHERE running = TRUE;
CREATE INDEX IF NOT EXISTS idx_assist_session_sweep ON team_assist_session (updated_at) WHERE running = FALSE;
-- REQ-2026-1780 v2：项目1 Paw 并行发布真实交付核验（用户 2026-12-28 12:30 v2 决议）。
-- 全部 additive：新表 IF NOT EXISTS；旧表/旧读取方零改动；开关存 app_setting（paw_delivery:p<id>，无 DDL）。
-- v1 废止项（固定SHA构建/一次构建/同digest晋级/切换流水线）不建表；1768 发布协调与 HEAD 检查逐字保留。
-- 评审登记 paw_release_review：独立评审 attest（candidate_sha + mr_local_id + review_ref 评审记录引用）。
-- 交付核验快照 paw_delivery_record：追加式历史（保留重新关联），按环境关联申请SHA/指定run实测构建SHA/
--   /version 实测SHA/时间/QA证据/已有digest留存；inclusion_state 由服务层约束（pending_verification/
--   build_not_containing/env_contains/verified/env_behind/diverged）；证据不全标待核实，不臆造实测。
-- 无 ON UPDATE 触发器；UPDATE 显式 updated_at；UTC。
-- ============================================================
CREATE TABLE IF NOT EXISTS paw_release_review (
  id             BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id     INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  task_id        VARCHAR(64)  NOT NULL,
  repo_id        VARCHAR(32)  NOT NULL,
  candidate_sha  VARCHAR(40)  NOT NULL,
  mr_local_id    BIGINT       NOT NULL,
  review_ref     VARCHAR(256) NOT NULL,
  reviewed_by    VARCHAR(64)  NOT NULL,
  created_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT uniq_paw_review UNIQUE (requirement_id, task_id, candidate_sha)
);
CREATE INDEX IF NOT EXISTS idx_paw_review_req ON paw_release_review (requirement_id, id DESC);
CREATE TABLE IF NOT EXISTS paw_delivery_record (
  id              BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id      INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id  BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  task_id         VARCHAR(64)  NOT NULL,
  env             VARCHAR(24)  NOT NULL,
  mainline_sha    VARCHAR(40)  NOT NULL,
  requested_sha   VARCHAR(40)  NULL,
  pipeline_id     BIGINT       NULL,
  run_id          BIGINT       NULL,
  build_sha       VARCHAR(40)  NULL,
  run_status      VARCHAR(16)  NULL,
  env_sha         VARCHAR(40)  NULL,
  env_reachable   BOOLEAN      NOT NULL DEFAULT FALSE,
  image_digest    VARCHAR(128) NULL,
  qa_evidence_ref VARCHAR(256) NULL,
  qa_verdict      VARCHAR(16)  NULL,
  build_contains  BOOLEAN      NULL,
  env_contains    BOOLEAN      NULL,
  inclusion_state VARCHAR(24)  NOT NULL DEFAULT 'pending_verification',
  detail          JSONB        NOT NULL DEFAULT '{}'::jsonb,
  observed_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ  NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_paw_delivery_task ON paw_delivery_record (requirement_id, task_id, env, id DESC);

-- ============================================================
-- REQ-2026-1767：复盘重启中断恢复（threadId 持久化 + 同会话找回 + 自动重跑兜底，
-- 设计 docs/design/2026-12-27-req-2026-1767-review-restart-recovery.md §2.2）。
-- thread_id = 复盘 AG-UI 会话键（startReview 预生成，claim 即落库；旧行 NULL = 升级前历史，不可恢复）。
-- recover_state：NULL=未在恢复 | querying=恢复查询在途（running 行）| superseded=已收敛让位自动重跑 | exhausted=重试超限终态。
--   error 行残留 querying = 上次恢复周期自身被中断（排水/崩溃收敛只写 status/error/updated_at，本列残留）——可再领取。
-- recover_attempts：本行恢复查询尝试次数（claim 原子 +1；重跑新行重置 0）——防查询段崩溃循环。
-- auto_reruns：复盘 lineage 自动重跑次数（重跑新行继承 +1；人工新行 0）——防重跑链无限延伸。
-- recover_log：恢复留痕数组 [{at, phase, outcome, detail, fromReviewId?, newReviewId?}]（只增不删，jsonb 拼接追加）。
-- 公开 status 枚举 running|success|error 不变（前端零改动）；恢复期行回 running，心跳/排水天然覆盖。
-- 幂等加列（每次启动重放）；无 ON UPDATE 触发器，所有 UPDATE 显式 updated_at；UTC。
-- ============================================================
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS thread_id        VARCHAR(64)  NULL;
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS recover_state    VARCHAR(16)  NULL;
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS recover_attempts INT          NOT NULL DEFAULT 0;
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS auto_reruns      INT          NOT NULL DEFAULT 0;
ALTER TABLE agent_review ADD COLUMN IF NOT EXISTS recover_log      JSONB        NULL;

-- 恢复领取扫描 partial index（只覆盖可领取 error 行：recover_state NULL 或 querying 残留；小索引；幂等）
CREATE INDEX IF NOT EXISTS idx_agent_review_recover_pickup
  ON agent_review (id) WHERE status = 'error' AND thread_id IS NOT NULL
  AND (recover_state IS NULL OR recover_state = 'querying');

-- ============================================================
-- REQ-2026-1737（多副本安全 R4 契约 1/2）：观测边沿去重共享事实 + 条目级监控领取
-- 设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §4.1/§5.1/§10。
-- HD_CROSS_POD_GUARDS=off 回退档：新表恒空、新列恒 NULL（additive 无害，无需 DROP）。
-- 幂等（IF NOT EXISTS，每次启动重放）；无 ON UPDATE 触发器，所有 UPDATE 显式 updated_at；UTC。
-- ============================================================

-- 契约 1：团队任务观测事实（一行一任务；镜像 teamTaskObserved + teamTaskExecutor + 诊断事实投影）。
-- status NULL = 无先验观测（首见 bootstrap）；边沿去重 = 条件 UPDATE 状态翻转领取 + 同事务事件。
CREATE TABLE IF NOT EXISTS team_task_observation (
  task_id               VARCHAR(64) PRIMARY KEY,
  requirement_id        BIGINT      NOT NULL,
  queue_entry_id        BIGINT      NULL,
  status                VARCHAR(32) NULL,
  blocked_reason        VARCHAR(200) NULL,
  blocked_at            TIMESTAMPTZ NULL,
  stalled_count         INT         NOT NULL DEFAULT 0,
  stalled_at            TIMESTAMPTZ NULL,
  executor_agent_id     VARCHAR(160) NULL,
  executor_display_name VARCHAR(160) NULL,
  executor_subtask_status VARCHAR(32) NULL,
  diagnosis             JSONB       NULL,
  observed_at           TIMESTAMPTZ NULL,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tto_req ON team_task_observation (requirement_id);

-- 契约 1：监控降级签名（一行一条目，键=条目 id 与进程内 monitorDegradedSig 一致；恢复即删）。
CREATE TABLE IF NOT EXISTS queue_monitor_degraded (
  entry_id   BIGINT PRIMARY KEY REFERENCES requirement_queue(id) ON DELETE CASCADE,
  sig        VARCHAR(200) NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 契约 2：条目级监控领取（owner_pod + 心跳；TTL 缺省 90s 超龄可他 Pod 重领，崩溃自愈无死锁）。
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS monitor_owner_pod    VARCHAR(160) NULL;
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS monitor_heartbeat_at TIMESTAMPTZ  NULL;

-- ============================================================
-- REQ-2026-1737（R4）采集簇：契约 4/5 领取列 + 索引进度共享事实
-- （设计 docs/design/2026-12-28-req-2026-1737-multi-replica-r4.md §7/§8/§10；
--  HD_CROSS_POD_GUARDS=off 回退档新列恒 NULL、零写入；契约 3 零 DDL——
--  Jira 基线复用 sync_snapshot/event_log/app_setting 既有表与 uniq_event 约束）
-- dep_claim_at：依赖分析领取令牌（stale TTL 15min；终态写带令牌归属守卫，败者回滚不污染胜者）
-- usage_claim_at：用量采集行级领取（stale TTL 10min；usage_collect_at 6h 退避锚点语义不动）
-- refresh_owner_pod / refresh_boot_id / refresh_heartbeat_at：索引刷新领取归属 + 心跳（TTL 3min，
--   owner_pod 宽度 160 与 R2 DDL 范式对齐；boot_id = getProcessIdentity().bootId UUID 36 字符 ≤64）
-- progress：索引进度共享事实 {phase,current,total,observedAt}（冷 Pod 查询读同一行；终态写即清 NULL）
-- 幂等加列（每次启动重放）；无 ON UPDATE 触发器，所有 UPDATE 显式 updated_at；全链路 UTC。
-- ============================================================
ALTER TABLE requirement_queue ADD COLUMN IF NOT EXISTS dep_claim_at TIMESTAMPTZ NULL;
ALTER TABLE requirement_execution ADD COLUMN IF NOT EXISTS usage_claim_at TIMESTAMPTZ NULL;
ALTER TABLE project_code_index ADD COLUMN IF NOT EXISTS refresh_owner_pod VARCHAR(160) NULL;
ALTER TABLE project_code_index ADD COLUMN IF NOT EXISTS refresh_boot_id VARCHAR(64) NULL;
ALTER TABLE project_code_index ADD COLUMN IF NOT EXISTS refresh_heartbeat_at TIMESTAMPTZ NULL;
ALTER TABLE project_code_index ADD COLUMN IF NOT EXISTS progress JSONB NULL;

-- ============================================================
-- REQ-2026-1785（产线效能 be-al）：AgentLoop 异步评估运行事实层（全部 additive）。
-- 程序侧由 be-data 聚合产出脱敏白名单样本 → 经已授权评估智能体 AG-UI 真实下发 → 结果落库。
-- 幂等去重：fingerprint = sha256(scope + sample_digest)；partial unique 仅约束 running/success，
--   同 scope 同样本已有成功结果直接复用（reused），失败/缺失才重派（重试新行，retry_count 留痕）。
-- 异步零队列写、零研发派单触发；无授权/缺配置/评估智能体缺失 → 显式降级（不伪造成功）。
-- 脱敏纪律：sample 仅白名单字段（时间/阶段/步骤/状态/错误码/等待区间），绝不存提示词/命令全文/密钥/工具原文/消息正文。
-- 幂等：CREATE TABLE/INDEX IF NOT EXISTS；UTC；无触发器，UPDATE 显式 updated_at。
-- ============================================================
CREATE TABLE IF NOT EXISTS efficiency_al_run (
  id               BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id       INT          NOT NULL REFERENCES project(id) ON DELETE CASCADE,
  requirement_id   BIGINT       NOT NULL REFERENCES requirement(id) ON DELETE CASCADE,
  requirement_code VARCHAR(32)  NOT NULL,
  scope_g          VARCHAR(8)   NOT NULL,
  round_no         INT          NULL,
  attempt_no       INT          NULL,
  team_task_id     VARCHAR(64)  NULL,
  fingerprint      VARCHAR(64)  NOT NULL,
  sample_digest    VARCHAR(64)  NOT NULL,
  status           VARCHAR(16)  NOT NULL DEFAULT 'running',
  run_id           VARCHAR(64)  NULL,
  agent_task_id    BIGINT       NULL,
  thread_id        VARCHAR(96)  NULL,
  instance         VARCHAR(32)  NULL,
  agent_id         VARCHAR(64)  NULL,
  agent_name       VARCHAR(128) NULL,
  explanation      TEXT         NULL,
  suggestions      JSONB        NOT NULL DEFAULT '[]'::jsonb,
  step_notes       JSONB        NOT NULL DEFAULT '[]'::jsonb,
  evidence_refs    JSONB        NOT NULL DEFAULT '[]'::jsonb,
  sample           JSONB        NULL,
  error            TEXT         NULL,
  retry_count      INT          NOT NULL DEFAULT 0,
  evaluated_at     TIMESTAMPTZ  NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  CONSTRAINT ck_al_run_status CHECK (status IN ('running','success','failed')),
  CONSTRAINT ck_al_run_g CHECK (scope_g IN ('round','task'))
);
-- 同 scope 同样本仅一条活跃/成功（并发重复触发兜底；失败行不约束，允许重试新行）
CREATE UNIQUE INDEX IF NOT EXISTS uniq_al_run_active
  ON efficiency_al_run (fingerprint) WHERE status IN ('running','success');
CREATE INDEX IF NOT EXISTS idx_al_run_req ON efficiency_al_run (requirement_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_al_run_scope ON efficiency_al_run (project_id, requirement_id, team_task_id);
