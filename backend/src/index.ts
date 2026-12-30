import agentLeaseRoutes from "./routes/agent-lease";
import { agentRoutes } from './routes/agent-read';
import agentGrantRoutes from './routes/agent-grants';
import { query as agentQuery } from './db/pool';
import { searchProjectCode as agentSearch } from './services/code-graph-service';
import { resolve, relative } from 'node:path';
import Fastify from 'fastify';
import type { FastifyRequest, RegisterOptions } from 'fastify';
import fastifyStatic from '@fastify/static';
import type { FastifyStaticOptions } from '@fastify/static';
import compress from '@fastify/compress'; // REQ-2026-1721（D）：响应压缩（gzip/deflate，阈值 1024；二进制端点 compress:false opt-out）
import { ZodError } from 'zod';
import { config } from './config';
import { bootstrapDatabase } from './db/bootstrap';
import { migrate } from './db/migrate';
import { query } from './db/pool';
import { AdapterError, AuthError } from './domain/ports';
import integrationRoutes from './routes/integrations';
import settingsRoutes from './routes/settings';
import syncRoutes from './routes/sync';
import eventRoutes from './routes/events';
import statsRoutes from './routes/stats';
import envVersionRoutes from './routes/env-versions'; // REQ-2026-1528：双环境版本核验（自身 /version 同源 + 对端 best-effort）
import releaseConsistencyRoutes from './routes/release-consistency'; // REQ-2026-1685：项目级发布一致性（只读三方比对）
import projectRoutes from './routes/projects';
import observationCapabilityRoutes from './routes/observation-capabilities'; // REQ-2026-1769：产线观测页签可见性能力位（团队效能，E04 未交付缺省隐藏）
import tlDutyRoutes from './routes/tl-duty'; // REQ-2026-1774：产线观测 E05 TL 职责基线与行为差异识别（基线/归集/分析/语义分类/提示标注）
import agentTaskRoutes from './routes/agent-tasks';
import agentTeamRoutes from './routes/agent-teams';
import agentTeamTemplateRoutes from './routes/agent-team-templates'; // REQ-2026-1598：Agent 团队模板库（平台级资产浏览/详情/资产/删除）
import platformMcpTokenRoutes from './routes/platform-mcp-tokens'; // REQ-2026-1693：内置 MCP 安装令牌登记（admin 写/登录读就绪态）
import cloudResourceRoutes from './routes/cloud-resources';
import appAccessRoutes from './routes/app-access'; // REQ-2026-1601：产线应用访问信息（掩码读/登记编辑/明文查看/清除/审计回读）
import userRoutes from './routes/users';
import auditLogRoutes from './routes/audit-logs'; // REQ-2026-1764：操作审计读端点（平台 admin / 项目 manager 分档）
import { clientIp, clientUa, takeAuditAnnotation, writeAuditBestEffort } from './services/audit-service'; // REQ-2026-1764：写请求审计钩子
import requirementRoutes from './routes/requirements';
import teamConfigSnapshotRoutes from './routes/team-config-snapshots'; // REQ-2026-1770（E01）：团队配置快照只读查询（强制 projectId）
import executionStatsRoutes from './routes/execution-stats'; // REQ-2026-1771（E02）：执行尝试统计（只读汇总 + 补算/重试/回填）
import reviewFixEvidenceRoutes from './routes/review-fix-evidence'; // REQ-2026-1777（E08）：评审-修复证据链（关联记录 + 只读聚合）
import collabAttributionRoutes from './routes/collab-attribution'; // REQ-2026-1776（E07）：协作等待/重复操作/工具失败归因（全只读）
import optimizationSuggestionRoutes from './routes/optimization-suggestions'; // REQ-2026-1778（E09）：配置与行为证据优化建议（三态/人工确认粘性/全程只读上游）
import efficiencyRoutes from './routes/efficiency'; // REQ-2026-1785（产线效能 be-data）：效能聚合只读数据层（列表汇总 + 统一分析双粒度端点）
import agentReviewRoutes from './routes/agent-reviews';
import requirementQueueRoutes from './routes/requirement-queue';
import discoveryRoutes from './routes/discovery';
import agentMcpRoutes from './routes/agent-mcp';
import agentcoreDrafterRoutes from './routes/agentcore-drafter';
import requirementWebhookRoutes from './routes/requirement-webhooks';
import customWebhookRoutes from './routes/custom-webhooks'; // REQ-2026-1750：自定义协议 Webhook 公开接收端点
import webhookChannelRoutes from './routes/webhook-channels'; // REQ-2026-1750：通道 CRUD/映射预览/投递查询（登录态）
import requirementForwardRoutes from './routes/requirement-forward';
import requirementBatchCompareRoutes from './routes/requirement-batch-compare'; // REQ-2026-1759：执行批次 A/B 对比（只读聚合 + 脱敏 CSV）
import deployLeaseRoutes from './routes/deploy-leases';
import verifyEnvRoutes from './routes/verify-envs'; // 验证环境池（方案A）：槽位注册/分配/亲和
import pawDeliveryRoutes from './routes/paw-delivery'; // REQ-2026-1780 v2：Paw 并行发布真实交付核验（开关/评审/核验/对账/QA证据/只读快照）
import codeIndexRoutes from './routes/code-index';
import repoSettingsRoutes from './routes/repo-settings'; // REQ-2026-1701：仓库分支全量列表/设置默认分支（设计契约 v1.1 §3）
import codeGraphRoutes from './routes/code-graph';
import kbSyncRoutes from './routes/kb-sync'; // REQ-2026-1657：代码知识库增量同步（状态/触发/重试/开关/样本检索）
import projectProfileRoutes from './routes/project-profile'; // 项目上下文包 P2：项目档案查询/重建
import projectKnowledgeRoutes from './routes/project-knowledge'; // 项目上下文包 P3：知识人工入账/列表
import designAssetRoutes from './routes/design-assets';
import requirementBodyImageRoutes from './routes/requirement-body-images'; // REQ-2026-1721（B）：需求正文图片上传/内容（等价通道）
import designSystemRoutes from './routes/design-system';
import designDigestRoutes from './routes/design-digest'; // REQ-2026-1514：设计摘要重新解析/入口/继续/标注/版本/产物
import visualAcceptanceRoutes from './routes/visual-acceptance'; // REQ-2026-1515：视觉验收查询/采集请求/判定/截图字节
import installAuthorizationRoutes from './routes/install-authorization'; // REQ-2026-1547：安装授权（权限体检 + 策略展示）
import hotspotRefactorRoutes from './routes/hotspot-refactor'; // 周期优化：热点文件独占拆分（配置/扫描/审批/中止）
import workflowRoutes from './routes/workflows'; // REQ-2026-1733：流程编排（定义 CRUD/实例查询/人工决策/中止；无新定时器）
import mcpHostRoutes from './routes/mcp-host'; // MCP 宿主：系统配置页的启停与配置（《mcp-host-in-dashboard》§8）
import mcpEndpointRoutes from './routes/mcp-endpoints'; // MCP 宿主：协议端点 {BASE_PATH}/<服务名>/mcp
import { cancelMcpHostRestoreRetries, restoreMcpHostsOnBoot } from './services/mcp-host-service'; // MCP 宿主：启动恢复 / 停机取消重试
import { closeAgentReviewHostResources } from './mcp/agent-review/host'; // agent-review 的只读数据库连接池随进程关闭
import { startPoller, startQueuePoller, stopPoller, stopQueuePoller } from './services/poller-service';
import { recoverStaleTasks } from './services/agent-task-service';
import { recoverStaleReviews, recoverInterruptedReviews } from './services/agent-review-service';
import { recoverStaleForwards } from './services/requirement-forward-service';
import { rebuildTeamTaskObservations, hydrateObservationCaches } from './services/queue-observation';
import { resumePendingAnalyses } from './services/queue-advance';
// REQ-2026-1653（D4/§4.1）：租约等待启动补偿 + 队列行读取器注入（防 lease-wait→queue-store 模块环）
import { recoverLeaseWaits, registerLeaseWaitRowsLoader } from './services/lease-wait-service';
import { loadActiveQueueRows } from './services/queue-store';
import { resumePendingParses } from './services/design-digest-service'; // REQ-2026-1514：启动补跑中断解析（纯计算安全）
import { purgeExpiredDraftSets } from './services/design-asset-service';
import { purgeOrphanBodyImages } from './services/requirement-body-image-service'; // REQ-2026-1721（B）：孤儿暂存正文图片清理
import { startCodeIndexPoller, stopCodeIndexPoller } from './services/code-index-service'; // REQ-2026-1734：补导出 stop（失主停表/优雅停机）
import { recoverKbSync, startKbSyncPoller, stopKbSyncPoller } from './services/kb-sync-service'; // REQ-2026-1657：知识库同步重启核对恢复 + poller
import { startUsageCollector, stopUsageCollector } from './services/requirement-usage-service'; // REQ-2026-1546：团队用量延迟补采（独立 timer，best-effort）
import { startExecutionStatsCollector, stopExecutionStatsCollector } from './services/execution-attempt-stats-service'; // REQ-2026-1771（E02）：执行尝试统计归集（leader 单活 + 幂等键）
import { codegraph, cleanupStaleCodegraphLocks } from './adapters/codegraph'; // REQ-2026-1588：启动清理残留索引锁
import { beginDrain, waitInflight } from './services/runtime-state';
import { recoverStaleProvisions } from './services/agent-team-provision-service';
import { ensurePresetDevTeamTemplate } from './services/agent-team-package-service'; // REQ-2026-1693：install 预置 dev-team 模板种子（零云调用）
import { recoverStaleRefactorPlans } from './services/hotspot-refactor-service'; // 周期优化：启动收敛中断的瓶颈分析
import { recoverStaleDependencyAnalysis } from './services/requirement-dependency-service'; // 依赖分析：启动收敛孤儿 analyzing 排队条目
import { ensureDefaultProject } from './services/project-service';
import { ensureDefaultUser, getUserByToken, startSessionCleanupLoop, UserDto } from './services/user-service';
import { ensureDefaultYunxiaoWebhookSecret } from './services/webhook-service';
import { readSelfVersion } from './services/env-version-service'; // REQ-2026-1528：/version 与 /api/env-versions self 同源共享读取
import { getPlatformStatus, PlatformStatus } from './services/platform-status-service'; // REQ-2026-1692：/api/health platforms 全局上游平台三态聚合（只读不探活）
// REQ-2026-1734（多副本安全 R1）：后台作业 PostgreSQL 选主单活（设计 docs/design/2026-12-27-req-2026-1734-leader-election.md）
import { createBackgroundGate } from './services/background-gate'; // 启动项归类门（off 逐字回落 / on 获主后启动、失主停表）
import { startLeaderElection, stopLeaderElection } from './services/leader-election'; // 选主状态机（专用 PG 连接，不占请求池）
import leaderElectionRoutes from './routes/leader-election'; // 只读选主状态诊断端点 GET /api/leader-election
// REQ-2026-1735（多副本安全 R2）：恢复链 Pod 化（owner_pod + 心跳）与 codegraph 锁持有者校验
//（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md）
import { getProcessIdentity } from './services/process-identity'; // 进程身份（Pod 名#boot-id）
import { startExecutionHeartbeat, stopExecutionHeartbeat, registerHeartbeatWatcher } from './services/execution-heartbeat'; // 执行期心跳（非 gated，全副本）
import { convergeOwnLeftovers, purgeExpiredAsyncState, registerAsyncStateRecovery } from './services/recovery-sweep'; // 排水末尾本 Pod 遗留行自收敛（Recreate 等价）
// REQ-2026-1736（R3）：三类异步状态外置——启动收敛补偿 + 跨 Pod 取消感知 watcher + 收敛/清扫钩子注册（设计 §8.2/§7.2/§9.2）
import { recoverStaleDrafts, sweepDraftsDb, watchDraftCancels } from './services/requirement-draft-service';
import { recoverStaleDrafterProvisions, sweepProvisionsDb } from './services/drafter-provision-service';
import { recoverStaleAssistTurns, sweepAssistDb } from './services/agent-team-assist-service';
import recoveryStatusRoutes from './routes/recovery-status'; // 只读恢复链状态诊断端点 GET /api/recovery-status

async function main(): Promise<void> {
  // bodyLimit 调大：创建 Agent 团队第 3 页允许上传 Skill zip（base64 内嵌请求体，AgentCore 上限 30MB≈40MB base64），
  // 默认 1MB 会直接 413；48MB 留足余量。其余端点体积远小于此，不受影响。
  const app = Fastify({
    logger: { serializers: { req(req) {
      if (req.url?.includes('/hd-auth-return/')) return { method: req.method, url: '/hd-auth-return/[redacted]' };
      return { method: req.method, url: req.url, host: req.hostname, remoteAddress: req.ip, remotePort: req.socket?.remotePort };
    } } },
    bodyLimit: 48 * 1024 * 1024,
  });

  // 部署前缀（REQ-2026-1519）：'' = 根路径（行为与改前逐字节一致）；'/heideng' 等 = 子路径部署。
  // 规范化契约见 config.ts resolveBasePath（非法值模块加载即抛，启动失败）。
  const basePath = config.basePath;
  // 空前缀时注册选项为 {}，Fastify 等价无前缀——路由表与现状完全一致。
  // 显式标注 RegisterOptions（prefix?: string）：避免三元联合类型在 register 泛型推断下不可赋值
  const routeOpts: RegisterOptions = basePath ? { prefix: basePath } : {};

  // 全局错误翻译：zod → 400，AdapterError → 422，其余 500
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof ZodError) {
      return reply.code(400).send({ ok: false, detail: '参数校验失败：' + err.issues.map(i => i.message).join('; ') });
    }
    if (err instanceof AuthError) {
      return reply.code(401).send({ ok: false, detail: err.message });
    }
    if (err instanceof AdapterError) {
      return reply.code(422).send({ ok: false, detail: err.message });
    }
    // Fastify 自身的 4xx（如请求体超限 413）按原状态码透出，避免统一成 500 掩盖原因
    const statusCode = (err as { statusCode?: number }).statusCode;
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({
        ok: false,
        detail: statusCode === 413 ? '请求内容过大：图片过多或单次提交超出大小限制' : (err as Error).message,
      });
    }
    app.log.error(err);
    return reply.code(500).send({ ok: false, detail: '服务器内部错误' });
  });

  // 全局鉴权：除公开端点外，所有 /api/* 需携带有效 Bearer 会话令牌（会话用户挂到 req.user 供处理器使用）
  const PUBLIC_API = new Set([
    '/api/health',            // 健康检查
    '/api/auth/login',        // 登录
    '/api/auth/logout',       // 登出（幂等，可无令牌）
    '/api/webhooks/gitlab',   // 外部系统回调（以 X-Gitlab-Token 自行验签）
    '/api/webhooks/jenkins',  // 外部系统回调（以 X-Jenkins-Token 自行验签）
    '/healthz',               // K8s 存活/就绪探针（根级公共端点，显式白名单防御未来钩子改为全路径拦截）
    '/version',               // 版本信息（根级公共端点，同上）
    '/api/webhooks/yunxiao',  // 云效 Projex 需求创建回调（X-Yunxiao-Token / ?token= 自行验签）
    '/api/webhooks/jira',     // Jira 需求创建回调（X-Jira-Token / ?token= 自行验签）
    '/api/webhooks/tapd',     // TAPD 需求创建回调（?token= / X-Webhook-Token / payload.secret 自行验签）
  ]);
  // REQ-2026-1750：自定义 Webhook 动态路径白名单——仅匹配「单段、严格通道名字符集」的路径，
  // 与 webhook_channel.name 的 zod 校验（CHANNEL_NAME）完全一致。PUBLIC_API Set 逐字不变；
  // 既有 5 端点路径不含 /custom/ 段恒不命中；穿越/百分号编码/大写/多段/尾斜杠恒不命中 → 仍走 Bearer 鉴权。
  const PUBLIC_API_CUSTOM_WEBHOOK = /^\/api\/webhooks\/custom\/[a-z0-9][a-z0-9-]{0,31}$/;
  app.addHook('preHandler', async (req) => {
    const raw = (req.url || '').split('?')[0];
    // REQ-2026-1519：先剥部署前缀再走原白名单匹配（PUBLIC_API 集合逐字不变）。
    // 空前缀短路，path 与改前一致；仅命中「前缀 + /」才剥离——/heideng//api/… 剥后为 //api/…，
    // 不以 /api/ 开头且无路由命中（404），不存在剥前缀绕过鉴权的路径。
    const path = basePath && raw.startsWith(basePath + '/') ? raw.slice(basePath.length) : raw;
    if (!path.startsWith('/api/') || PUBLIC_API.has(path) || PUBLIC_API_CUSTOM_WEBHOOK.test(path)) return;
    const m = /^Bearer\s+(.+)$/.exec(req.headers.authorization || '');
    const user = m ? await getUserByToken(m[1].trim()) : null;
    if (!user) throw new AuthError('未登录或登录已过期，请重新登录');
    (req as FastifyRequest & { user?: UserDto }).user = user;
  });

  // REQ-2026-1764（设计 D2）：写请求审计全局钩子——每个认证写请求恰一条 audit_log（append-only）。
  // 传输层事实（user/method/route/status/ip/ua）由钩子采集；业务语义字段由路由层 annotateAudit 显式标注，
  // 未标注回落 http.write + 路由模式（无 query 无 body）。绝不读取 req.body（D3 敏感值红线）。
  // 公开端点（login/logout/webhook）跳过——由各自显式埋点唯一覆盖，无双写；
  // 401（req.user 缺失）不记录（v1 边界：未认证写尝试不入审计，nginx 日志仍在）。
  // best-effort：响应后写入，失败仅 warn，不影响已发送的响应；不新增定时器。
  app.addHook('onResponse', async (req, reply) => {
    try {
      const rawUrl = (req.url || '').split('?')[0];
      const auditPath = basePath && rawUrl.startsWith(basePath + '/') ? rawUrl.slice(basePath.length) : rawUrl;
      if (!auditPath.startsWith('/api/')) return;
      if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) return;
      if (PUBLIC_API.has(auditPath) || PUBLIC_API_CUSTOM_WEBHOOK.test(auditPath)) return;
      const user = (req as FastifyRequest & { user?: UserDto }).user;
      if (!user) return;
      const ann = takeAuditAnnotation(req);
      await writeAuditBestEffort({
        userId: user.id, username: user.username, actorKind: 'user',
        action: ann?.action ?? 'http.write',
        resourceType: ann?.resourceType ?? '',
        resourceId: ann?.resourceId ?? '',
        projectId: ann?.projectId ?? null,
        detail: ann?.detail ?? { method: req.method, route: req.routeOptions?.url ?? auditPath },
        ip: clientIp(req), ua: clientUa(req),
        result: reply.statusCode < 400 ? 'success' : 'failure',
      });
    } catch (e) {
      console.warn('[audit] 审计钩子异常（不影响响应）：' + String((e as Error)?.message ?? e).slice(0, 200));
    }
  });

  // REQ-2026-1721（D，设计 §2.D/§3.6）：响应压缩——全局注册（fastify-plugin），先于全部路由。
  // threshold 1024 字节（小响应不压缩）；encodings gzip/deflate（AC7 gzip；不启 brotli 约束 CPU）。
  // 无 Accept-Encoding 客户端协商回落 identity（行为不变）；二进制字节端点经路由 compress:false opt-out。
  // 透明传输层：不改响应包络/状态码/鉴权/错误映射；BASE_PATH 前缀化路由自动覆盖。
  await app.register(compress, { threshold: 1024, encodings: ['gzip', 'deflate'] });

  // 健康检查 + 版本信息（REQ-2026-1519）：随 BASE_PATH 前缀化（TL 定案 /version 前缀化；空 = 仍根级现状）。
  // 处理器逻辑原样搬移，响应体契约不变；前缀模式下根级 /version 为 404。
  await app.register(async (scope) => {
    // 健康检查（DB 不可达不阻断服务，前端可继续跑 mock 模式）
    // REQ-2026-1692：ok/db 逐字兼容；新增 platforms 三态（全局上游平台配置/有效性聚合，只读不探活）。
    // db=down → 跳过聚合 platforms=null；聚合意外错误 → 降级 platforms=null，不影响 ok/db 与 200。
    scope.get('/hd-auth-return/:state', { logLevel: 'silent' }, async (_req, reply) => {
      return reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'; frame-ancestors 'none'")
        .type('text/html; charset=utf-8').send(`<!doctype html><meta charset="utf-8"><title>黑灯授权</title>
          <p>请返回黑灯查看团队导入结果。</p><script>
          const ticket = new URLSearchParams(location.search).get('loginToken');
          const state = location.pathname.split('/').pop();
          history.replaceState(null, '', location.pathname);
          if (/^[a-f0-9]{64}$/.test(state)) {
            const channel = new BroadcastChannel('hd-auth-' + state);
            channel.postMessage(ticket);
            channel.close();
            setTimeout(() => window.close(), 400);
          }
          </script>`);
    });
    scope.get('/api/health', async () => {
      let db = 'up';
      try { await query('SELECT 1'); } catch { db = 'down'; }
      let platforms: PlatformStatus | null = null;
      if (db === 'up') {
        try {
          platforms = await getPlatformStatus();
        } catch {
          // 意外基础设施错误兜底：仅通用中文日志，不含凭证/密文/堆栈细节
          console.warn('[health] 平台状态聚合失败，已降级为 platforms=null');
        }
      }
      return { ok: true, db, platforms };
    });

    // 公共端点：版本信息。COMMIT_SHA 由流水线 --build-arg → Dockerfile ARG→ENV 注入；本地未注入时返回 unknown
    // env/region（REQ-2026-1493）：读 manifests 注入的 DEPLOY_ENV/DEPLOY_REGION，trim 后非空原样透传，
    // 缺省均回落 unknown（本地开发/旧清单未注入时如实显示「未知」，由前端映射兜底，绝不猜测环境名）
    // REQ-2026-1528：读取逻辑抽取为 readSelfVersion 共享函数（/api/env-versions self 同源同口径），响应体契约逐字不变
    scope.get('/version', async () => ({ ok: true, ...(await readSelfVersion()) }));
  }, routeOpts);

  // 公共端点：K8s 存活/就绪探针（进程存活语义，不查 DB——DB 抖动不应触发 Pod 重启；DB 可达性仍由 /api/health 暴露）
  // REQ-2026-1519 TL 定案：保留根级，探针不随前缀迁移（两环境 manifests 探针路径不动）
  app.get('/healthz', async () => ({ ok: true, status: 'healthy' }));

  await app.register(agentRoutes(agentQuery,agentSearch), routeOpts);
  await app.register(agentLeaseRoutes, routeOpts);
  await app.register(agentGrantRoutes, routeOpts);
  await app.register(integrationRoutes, routeOpts);
  await app.register(settingsRoutes, routeOpts);
  await app.register(syncRoutes, routeOpts);
  await app.register(eventRoutes, routeOpts);
  await app.register(statsRoutes, routeOpts);
  await app.register(leaderElectionRoutes, routeOpts); // REQ-2026-1734：只读选主状态诊断（Bearer 鉴权，随 BASE_PATH 前缀化）
  await app.register(recoveryStatusRoutes, routeOpts); // REQ-2026-1735：只读恢复链状态诊断（Bearer 鉴权，随 BASE_PATH 前缀化）
  await app.register(envVersionRoutes, routeOpts); // REQ-2026-1528：双环境版本核验（随 BASE_PATH 前缀化）
  await app.register(releaseConsistencyRoutes, routeOpts); // REQ-2026-1685：发布一致性（设计 §3，viewer 门禁 + 恒 200 降级）
  await app.register(pawDeliveryRoutes, routeOpts); // REQ-2026-1780 v2：Paw 交付核验（读登录/写 admin，随 BASE_PATH 前缀化）
  await app.register(projectRoutes, routeOpts);
  await app.register(observationCapabilityRoutes, routeOpts); // REQ-2026-1769：能力位读（viewer）/写（manager），随 BASE_PATH 前缀化
  await app.register(tlDutyRoutes, routeOpts); // REQ-2026-1774：E05 职责基线（manager 写）/归集/分类/标注（developer）/分析（viewer），随 BASE_PATH 前缀化
  await app.register(agentTaskRoutes, routeOpts);
  await app.register(agentTeamRoutes, routeOpts);
  await app.register(agentTeamTemplateRoutes, routeOpts); // REQ-2026-1598：团队模板库（登录即可浏览；删除仅 admin）
  await app.register(platformMcpTokenRoutes, routeOpts); // REQ-2026-1693：内置 MCP 安装令牌（PUT 仅 admin；GET 登录读就绪态）
  await app.register(cloudResourceRoutes, routeOpts);
  await app.register(appAccessRoutes, routeOpts); // REQ-2026-1601：产线应用访问信息（设计 §3.3）
  await app.register(userRoutes, routeOpts);
  await app.register(auditLogRoutes, routeOpts); // REQ-2026-1764：审计读端点（随 BASE_PATH 前缀化）
  await app.register(requirementRoutes, routeOpts);
  await app.register(teamConfigSnapshotRoutes, routeOpts); // REQ-2026-1770（E01）：团队配置快照只读查询
  await app.register(executionStatsRoutes, routeOpts); // REQ-2026-1771（E02）：执行尝试统计（随 BASE_PATH 前缀化）
  await app.register(reviewFixEvidenceRoutes, routeOpts); // REQ-2026-1777（E08）：评审-修复证据链（随 BASE_PATH 前缀化）
  await app.register(collabAttributionRoutes, routeOpts); // REQ-2026-1776（E07）：协作等待/重复操作/工具失败归因（随 BASE_PATH 前缀化）
  await app.register(optimizationSuggestionRoutes, routeOpts); // REQ-2026-1778（E09）：优化建议清单/生成/人工决定（随 BASE_PATH 前缀化）
  await app.register(efficiencyRoutes, routeOpts); // REQ-2026-1785（产线效能 be-data）：效能聚合只读端点（随 BASE_PATH 前缀化）
  await app.register(agentReviewRoutes, routeOpts);
  await app.register(requirementQueueRoutes, routeOpts);
  await app.register(discoveryRoutes, routeOpts);
  await app.register(agentMcpRoutes, routeOpts);
  await app.register(agentcoreDrafterRoutes, routeOpts);
  await app.register(requirementWebhookRoutes, routeOpts);
  await app.register(customWebhookRoutes, routeOpts); // REQ-2026-1750：自定义协议公开接收（独立插件，不碰既有需求 Webhook）
  await app.register(webhookChannelRoutes, routeOpts); // REQ-2026-1750：通道 CRUD/预览/投递查询
  await app.register(requirementForwardRoutes, routeOpts);
  await app.register(requirementBatchCompareRoutes, routeOpts); // REQ-2026-1759：批次对比（随 BASE_PATH 前缀化）
  await app.register(deployLeaseRoutes, routeOpts);
  await app.register(verifyEnvRoutes, routeOpts);
  await app.register(codeIndexRoutes, routeOpts);
  await app.register(repoSettingsRoutes, routeOpts); // REQ-2026-1701：分支全量列表/设置默认分支（manager 级，随 BASE_PATH 前缀化）
  await app.register(codeGraphRoutes, routeOpts);
  await app.register(kbSyncRoutes, routeOpts); // REQ-2026-1657：知识库增量同步（设计 §6）
  await app.register(projectProfileRoutes, routeOpts); // 项目上下文包 P2：项目档案查询/重建
  await app.register(projectKnowledgeRoutes, routeOpts); // 项目上下文包 P3：知识人工入账/列表
  await app.register(designAssetRoutes, routeOpts); // REQ-2026-1512：设计资料上传/用途/删除/下载预览
  await app.register(requirementBodyImageRoutes, routeOpts); // REQ-2026-1721（B）：需求正文图片上传/内容（等价通道，独立于设计资料）
  await app.register(designSystemRoutes, routeOpts); // REQ-2026-1513：项目级设计规范上传/版本/默认/停用/下载/审计
  await app.register(designDigestRoutes, routeOpts); // REQ-2026-1514：设计摘要（DTC-03）
  await app.register(visualAcceptanceRoutes, routeOpts); // REQ-2026-1515：视觉验收（DTC-04）
  await app.register(installAuthorizationRoutes, routeOpts); // REQ-2026-1547：安装授权（第一阶段只读）
  await app.register(hotspotRefactorRoutes, routeOpts); // 周期优化：热点文件独占拆分
  await app.register(workflowRoutes, routeOpts); // REQ-2026-1733：流程编排（对账挂既有 30s 队列轮询，无新定时器）
  // MCP 宿主：管理接口与协议端点。协议端点须先于下方的静态资源通配注册，{BASE_PATH}/<服务名>/mcp 才不会被静态资源处理
  await app.register(mcpHostRoutes, routeOpts);
  await app.register(mcpEndpointRoutes, routeOpts);

  // 裸前缀（无尾斜杠）显式重定向到「前缀 + /」（REQ-2026-1519）：
  // - 302 而非 301，避免浏览器永久缓存干扰回滚；
  // - 保留 query string（/heideng?x=1 → /heideng/?x=1）：外部入口链接可能携带查询参数，丢弃会改变访问语义；
  // - 空前缀不注册（根路径现状无此重定向）。
  // TL 定案：前缀模式下根级 / 不重定向、返回 404——共享域名子路径部署时应用不得抢占同 Host 其他根路径应用的入口。
  if (basePath) {
    app.get(basePath, async (req, reply) => {
      const q = req.url.indexOf('?');
      const query = q >= 0 ? req.url.slice(q) : '';
      return reply.redirect(basePath + '/' + query, 302);
    });
  }

  // 同源托管前端静态资源（仓库根），免 CORS。
  // REQ-2026-1519：挂前缀下（空 = '/' 即 @fastify/static 缺省值）；redirect 仅前缀模式开启（目录尾斜杠重定向），
  // 空值保持缺省 false = 现状选项等价。业务路由 /heideng/api/* 优先于静态通配（find-my-way 静态路由优先）。
  // prefix 显式带尾斜杠：@fastify/static 在 redirect:true 且传入 prefix 无尾斜杠时会自行注册裸前缀 GET 路由（301），
  // 与上方显式 302 路由冲突（FST_ERR_DUPLICATED_ROUTE）；带尾斜杠后裸前缀统一由上方 302 路由处理（保留 query、避免永久缓存）。
  // REQ-2026-1747（BE-1，设计 docs/design/2026-12-26-req-2026-1747/design.md §6）静态缓存契约：
  // - assets/*（js/css/icons/图片等）→ Cache-Control: public, max-age=31536000, immutable。
  //   配合 FE 内容哈希 ?v= URL（query 对静态解析不透明，BE 不校验哈希）：内容变→哈希变→URL 变→旧 immutable 条目自然作废；
  //   内容不变的跨发布文件哈希不变→浏览器缓存跨版本复用。
  // - 其余（index.html、visual-lab/* 等）→ Cache-Control: no-cache（保留 ETag/Last-Modified 协商，304 语义不变）：
  //   入口每次导航重验证，部署后首次导航即取新清单/新资源引用——更新失效不依赖 purge。
  // 实现要点（@fastify/static v8 实证）：setHeaders 收到 reply.raw 与文件绝对路径，且缺省 cacheControl:true 时
  // send 的缺省 Cache-Control 会在流式发送阶段覆盖 setHeaders 所设值——必须 cacheControl:false 关闭缺省头，
  // 由 setHeaders 统一设置；assets/ 判定用相对 root 的路径，与 BASE_PATH 前缀无关（子路径部署同契约）。
  // HD_STATIC_CACHE_MODE=legacy → 注册选项与改前完全一致（缺省 public, max-age=0 协商），L1 配置级回退档。
  // gzip（@fastify/compress）/鉴权/错误映射/静态 root 布局零改动；immutable 不改变 304 能力。
  const staticRoot = resolve(__dirname, '../..');
  const staticOpts: FastifyStaticOptions = {
    root: staticRoot,
    prefix: basePath ? basePath + '/' : '/',
    redirect: !!basePath,
  };
  if (config.staticCacheMode === 'immutable') {
    staticOpts.cacheControl = false;
    staticOpts.setHeaders = (res, filePath) => {
      const rel = relative(staticRoot, filePath).split('\\').join('/');
      const isAsset = rel === 'assets' || rel.startsWith('assets/');
      res.setHeader('Cache-Control', isAsset ? 'public, max-age=31536000, immutable' : 'no-cache');
    };
  }
  await app.register(fastifyStatic, staticOpts);

  // REQ-2026-1734（多副本安全 R1，设计 §3/§5.2/§5.4）：启动项归类门——
  // off（LEADER_ELECTION=off）= 透明包装，gated 项原位立即执行（逐字回落「无条件启动」现状）；
  // on = gated 项仅登记，获主后按登记顺序执行/启动，失主立即停表；非 gated 项（bootstrap/migrate/
  // 幂等种子/读取器注入/会话清理 loop/exit 钩子/MCP 宿主恢复）仍在下方原位无条件执行（理由见设计 §3.1）。
  const backgroundGate = createBackgroundGate({ immediate: config.leaderElection === 'off' });

  // 幂等引导：目标库不存在时连 postgres 维护库建库（权限不足等错误原样上抛，启动失败如实暴露），随后重放 init.sql
  await bootstrapDatabase();
  await migrate();
  // REQ-2026-1737（R4 契约 1）：启动观测共享事实水合——只读 DB → 进程内缓存，非 gated（全副本 DTO
  // 都需要；非后台作业/补偿，不改 R1 gated 边界；HD_CROSS_POD_GUARDS=off 内部 no-op；失败不阻塞启动）。
  await hydrateObservationCaches().catch(() => undefined);
  // REQ-2026-1512：启动清理过期未绑定暂存资料集（best-effort；运行期由队列轮询每小时节流清理）
  await backgroundGate.compensate('purgeExpiredDraftSets', () => purgeExpiredDraftSets().catch(() => undefined));
  // REQ-2026-1721（B）：启动清理过期未绑定暂存正文图片（best-effort；运行期由队列轮询每小时节流清理）
  await backgroundGate.compensate('purgeOrphanBodyImages', () => purgeOrphanBodyImages().catch(() => undefined));
  // REQ-2026-1736（R3）：启动清扫三类异步状态过期终态行（运行期由队列轮询每小时节流清理；off 内部 no-op）
  await backgroundGate.compensate('purgeExpiredAsyncState', () => purgeExpiredAsyncState().catch(() => undefined));
  await ensureDefaultProject(); // 项目化（M4）一次性迁移：有遗留需求快照时归入默认项目，允许项目列表为空
  await ensureDefaultUser(); // 用户/登录（M6）：app_user 为空时播种管理员账号
  // REQ-2026-1693：install 预置 dev-team 模板种子（路径 A：离线、零云调用；同名存在零触碰；素材缺失显式告警跳过）
  await ensurePresetDevTeamTemplate().catch(e => console.warn('[team-package] dev-team 预置失败（不阻断启动）：', e instanceof Error ? e.message : e));
  await ensureDefaultYunxiaoWebhookSecret();
  await backgroundGate.compensate('recoverStaleTasks', () => recoverStaleTasks()); // 需求下发：重启后把遗留 running 任务标记为中断，避免永远转圈
  await backgroundGate.compensate('recoverStaleReviews', () => recoverStaleReviews()); // 需求复盘：重启后把遗留 running 复盘标记为中断（与 recoverStaleTasks 互补）
  // REQ-2026-1767：复盘重启恢复——stale 收敛后领取中断复盘（快 DB 段 + void trackInflight 异步周期，不阻塞启动；设计 §2.6）
  await backgroundGate.compensate('recoverInterruptedReviews', () => recoverInterruptedReviews().catch(() => undefined));
  await backgroundGate.compensate('recoverStaleForwards', () => recoverStaleForwards()); // 需求转发：重启后把中断的转发（pending）标记为失败，详情页可重试
  await backgroundGate.compensate('rebuildTeamTaskObservations', () => rebuildTeamTaskObservations().catch(() => undefined)); // 部署协调 P1：重启后重建团队任务 blocked 观测缓存（best-effort）
  // REQ-2026-1653（D4/§4.1）：租约等待启动补偿——注册队列行读取器（防模块环）+ 活跃行全量重检
  //（waiting 重验冲突/失效；notified 续回读不重发；崩溃窗口回查/补发送）+ 立即登记补偿扫描（best-effort）
  registerLeaseWaitRowsLoader(loadActiveQueueRows);
  await backgroundGate.compensate('recoverLeaseWaits', () => recoverLeaseWaits().catch(() => undefined));
  await backgroundGate.compensate('recoverStaleProvisions', () => recoverStaleProvisions()); // 创建 Agent 团队：重启后把遗留 running 编排标记中断（内存密钥已失效，引导重试）
  await backgroundGate.compensate('recoverStaleRefactorPlans', () => recoverStaleRefactorPlans()); // 热点拆分：重启后把遗留 analyzing 计划收敛 failed（独占态由 DB 对账续做）
  await backgroundGate.compensate('recoverStaleDependencyAnalysis', () => recoverStaleDependencyAnalysis()); // 依赖分析：重启后把遗留 analyzing 排队条目收敛 failed（内存 inflight 已失效，防永久「依赖分析中…」）
  // REQ-2026-1736（R3）：三类异步状态重启收敛补偿（HD_ASYNC_STATE_DB=off 时各 recover* 内部 no-op；设计 §8.2）
  await backgroundGate.compensate('recoverStaleDrafts', () => recoverStaleDrafts()); // AI 帮写草稿：遗留 running 收敛 error 可重试中断
  await backgroundGate.compensate('recoverStaleDrafterProvisions', () => recoverStaleDrafterProvisions()); // drafter 一键创建：遗留 running 收敛 error（重试收编不重复创建）
  await backgroundGate.compensate('recoverStaleAssistTurns', () => recoverStaleAssistTurns()); // assist：遗留 running 轮收敛（会话保留，重发即可）
  // REQ-2026-1588 自愈核心 / REQ-2026-1735（R2）Pod 化持有者校验：worker 拉起前清理残留 codegraph 索引锁（早于全部触发面）。
  // on 模式：清理只删「可判定为残留」的锁——sidecar 持有者 boot-id 非本进程且 touch 超时，或无 sidecar 且锁 mtime 超时
  //（pre-R2 遗留）；活锁（touch 新鲜）永不删除。安全性不再依赖单副本 + Recreate（设计
  // docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §6；1588 设计 §3.1.3 第 6 条已修订）。
  // off 回退档：不传 opts，逐字现状无条件删除（安全性依赖单副本 + Recreate 不变量）。
  // REQ-2026-1734：gated 后同一时刻仅 leader 一个清理者；周期残留自愈另挂 30s 队列轮询（recovery-sweep）。
  await backgroundGate.compensate('cleanupStaleCodegraphLocks', async () => {
    const lockCleanup = cleanupStaleCodegraphLocks(
      config.codegraphWorkspaceDir,
      config.recoveryPodAware
        ? { ownerPod: getProcessIdentity().ownerPod, staleMs: config.codegraphLockStaleMs }
        : undefined);
    if (lockCleanup.removed.length) app.log.warn(`[codegraph] 清理残留索引锁 ${lockCleanup.removed.length} 个（持有者心跳超时/历史遗留）：${lockCleanup.removed.join('、')}`);
    if (lockCleanup.skippedLive.length) app.log.info(`[codegraph] 活锁跳过 ${lockCleanup.skippedLive.length} 个（持有者 touch 新鲜，不删除）`);
    if (lockCleanup.failed.length) app.log.warn(`[codegraph] 残留锁清理失败 ${lockCleanup.failed.length} 个：${lockCleanup.failed.map(f => f.path + '（' + f.message + '）').join('、')}`);
  });
  backgroundGate.timer('poller', startPoller, stopPoller); // M3 实时事件轮询（Jenkins 构建 + GitLab 提交）
  backgroundGate.timer('queue-poller', startQueuePoller, stopQueuePoller); // 需求管理队列：监控 Agent 团队任务状态，依赖就绪的条目自动派发
  // REQ-2026-1743 P1-B：过期会话清理移出每请求路径（鉴权 expires_at>NOW() 判定不变）——低频后台循环
  //（HD_SESSION_CLEANUP_INTERVAL_MS 缺省 5min，=0 关闭；unref 不阻塞退出；幂等 DELETE 多进程安全）
  startSessionCleanupLoop();
  // REQ-2026-1735（R2）：执行期心跳——非 gated（在途工作由受理 Pod 执行，follower 也必须心跳，设计 §4.1/§8.1）。
  // migrate 之后立即启动；off 模式 no-op。排水期不停（防误杀），排水收敛完成后由 gracefulShutdown 停止。
  startExecutionHeartbeat();
  // REQ-2026-1736（R3）：跨 Pod 取消感知 watcher 挂心跳 tick（设计 §7.2；HD_ASYNC_STATE_DB=off 内部 no-op）。
  // 执行 Pod 把本进程在途草稿与 DB 状态对账，被其他 Pod 取消/收敛即 abort 本地 AbortController。
  registerHeartbeatWatcher(watchDraftCancels);
  // REQ-2026-1737（R4 契约 1）：观测缓存周期水合挂心跳 tick（全副本 ≤15s，无新定时器；off 内部 no-op）——
  // 冷 Pod/ follower 的同步读取器缓存与 DB 共享事实对账（设计 §4.4；observed_at 守卫防覆盖本 Pod 新值）。
  registerHeartbeatWatcher(() => hydrateObservationCaches());
  // REQ-2026-1736（R3）：注册三新表收敛/清扫钩子（注册模式解模块环；各函数内部按 HD_ASYNC_STATE_DB no-op）。
  // 周期收敛/排水自收敛挂 recovery-sweep（leader-only），TTL 清扫挂 queue-advance 小时级节流（设计 §8.2/§9.2）。
  registerAsyncStateRecovery({
    recoverStale: async () =>
      (await recoverStaleDrafts().catch(() => 0)) +
      (await recoverStaleDrafterProvisions().catch(() => 0)) +
      (await recoverStaleAssistTurns().catch(() => 0)),
    recoverOwn: async () =>
      (await recoverStaleDrafts('own').catch(() => 0)) +
      (await recoverStaleDrafterProvisions('own').catch(() => 0)) +
      (await recoverStaleAssistTurns('own').catch(() => 0)),
    purge: async () => {
      await sweepDraftsDb().catch(() => undefined);
      await sweepProvisionsDb().catch(() => undefined);
      await sweepAssistDb().catch(() => undefined);
    },
  });
  if (config.recoveryPodAware) {
    const id = getProcessIdentity();
    app.log.info(`[recovery] 进程身份 ownerPod=${id.ownerPod}（Pod 化恢复=on，心跳周期 ${config.heartbeatIntervalMs}ms，超时阈值 ${config.heartbeatTimeoutMs}ms）`);
  }
  await backgroundGate.compensate('resumePendingAnalyses', () => resumePendingAnalyses().catch(() => undefined)); // 补跑停机时中断 / 升级前未做的依赖分析
  await backgroundGate.compensate('resumePendingParses', () => resumePendingParses().catch(() => undefined)); // REQ-2026-1514：补跑停机时中断的设计摘要解析（纯计算，安全补跑）
  backgroundGate.timer('code-index', startCodeIndexPoller, stopCodeIndexPoller); // 代码索引：定期拉取代码库新提交并增量更新（依赖分析的数据基础）
  // REQ-2026-1657：知识库同步重启恢复（running 作业收敛 failed + 启用仓库入队核对校准，只补缺失不重复发布）
  await backgroundGate.compensate('recoverKbSync', () => recoverKbSync().catch(() => undefined));
  backgroundGate.timer('kb-sync', startKbSyncPoller, stopKbSyncPoller); // 知识库增量同步：按仓库串行执行 queued 作业 + 到期重试 + 每日低峰校准（缺省 15s tick）
  backgroundGate.timer('usage', startUsageCollector, stopUsageCollector); // REQ-2026-1546：团队用量延迟补采（启动一次性回填 + 5min 稳态；失败不阻塞收敛，既有节奏零改动）
  backgroundGate.timer('execution-stats', startExecutionStatsCollector, stopExecutionStatsCollector); // REQ-2026-1771（E02）：执行尝试统计归集（终态异步归集 + 失败退避重试 + 回填作业；leader 单活，既有节奏零改动）
  // 进程退出时结束 codegraph 工作进程（子进程在 IPC 断开时也会自行退出）
  process.on('exit', () => codegraph.killSync()); // REQ-2026-1588：exit 钩子同步兜底（正常路径已优雅关闭；异常路径锁残留由启动清理自愈）
  // MCP 宿主：恢复管理员上次启用的服务（异步——失败只记事件并按退避重试，绝不阻塞启动与请求链路）
  void restoreMcpHostsOnBoot().catch(e => app.log.warn('[mcp-host] 启动恢复失败：' + (e instanceof Error ? e.message : String(e))));
  // REQ-2026-1734：选主启动点——全部 gated 项登记完成后、listen 之前（设计 §5.4）。
  // on 模式：首次获主异步执行启动补偿 + 启动后台 timer；follower 不等获主即 listen（HTTP 平面不受选主影响）。
  // off 模式：gate 为透明包装（上方序列已原位执行），选主模块不被调用、专用连接不建立（逐字现状）。
  if (config.leaderElection === 'on') {
    startLeaderElection({ onAcquire: () => backgroundGate.onAcquire(), onLose: () => backgroundGate.onLose() });
  }
  await app.listen({ port: config.port, host: '0.0.0.0' });

  // 优雅停机（部署协调 P1 / REQ-2026-1735 R2）：SIGTERM/SIGINT → 停止轮询与新下发，等待在途 AG-UI 任务收尾落库；
  // 排水预算耗尽的遗留行由本 Pod 主动收敛（owner_pod=本进程，单实例 Recreate 等价，设计 §7.2）；
  // 崩溃（不排水）遗留行由其他副本/下次启动按心跳超时收敛。排水期心跳不停（防其他 Pod 误杀，设计 §7.1）。
  // 排水预算（缺省 100s）须小于 K8s terminationGracePeriodSeconds（manifests 设 120s）。
  let shuttingDown = false;
  async function gracefulShutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    beginDrain();
    cancelMcpHostRestoreRetries(); // MCP 宿主：排水期间协议端点拒绝新请求，也不再重试恢复
    stopPoller();
    stopQueuePoller();
    stopUsageCollector(); // REQ-2026-1546：停止用量补采 timer（在途行自然收敛，排水预算语义不变）
    stopExecutionStatsCollector(); // REQ-2026-1771（E02）：停止执行统计归集 timer（在途行自然收敛；失败留痕由下次启动退避续试）
    stopKbSyncPoller(); // REQ-2026-1657：停止知识库同步 tick（在途作业自然收敛，遗留 running 由下次启动 recoverKbSync 核对恢复）
    stopCodeIndexPoller(); // REQ-2026-1734：停止代码索引 poller（周期 + 待触发一次性刷新 timer；在途刷新自然收敛）
    await stopLeaderElection(); // REQ-2026-1734：释放选主专用连接（咨询锁随会话结束自动释放，加速接管）；off 模式 no-op
    app.log.info(`[shutdown] 收到 ${signal}：已停止轮询与新下发，等待在途任务收尾（最长 ${Math.round(config.shutdownDrainMs / 1000)}s）`);
    const remaining = await waitInflight(config.shutdownDrainMs);
    if (remaining > 0) {
      app.log.warn(`[shutdown] 仍有 ${remaining} 个在途任务未收尾，排水末尾主动收敛本进程遗留行`);
      // REQ-2026-1735（R2，设计 §7.2）：主动收敛本进程名下仍在途的行（事件恰 1 次），
      // 保持单实例 Recreate 等价——正常发布后新 Pod 启动时不再有待收敛遗留行。off 模式 no-op（遗留行由下次启动全局收敛）。
      await convergeOwnLeftovers().catch(e => app.log.warn('[shutdown] 排水自收敛失败（不阻断退出）：' + (e instanceof Error ? e.message : String(e))));
    }
    stopExecutionHeartbeat(); // REQ-2026-1735：先收敛后停表（顺序不可颠倒）；off 模式 no-op
    await closeAgentReviewHostResources().catch(() => undefined); // MCP 宿主：关闭只读数据库连接池
    // REQ-2026-1588：分级关闭 codegraph worker（IPC≤5s→SIGTERM≤5s→SIGKILL+1s，最坏 11s），writer 释放索引锁后再退出。
    // 停机预算约束：SHUTDOWN_DRAIN_MS + 14s ≤ terminationGracePeriodSeconds(120)；缺省 100+11+3=114s 满足。
    await codegraph.shutdown();
    // 关闭 HTTP 服务（在途任务已收尾，剩余请求应为短请求）；3s 兜底防悬挂
    await Promise.race([app.close(), new Promise<void>(r => setTimeout(r, 3000))]);
    process.exit(0);
  }
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
}

main().catch(err => {
  console.error('启动失败：', err);
  process.exit(1);
});
