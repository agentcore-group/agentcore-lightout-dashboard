/* ============================================================
   统一 API 封装：始终直连本地 BFF
   ============================================================ */

const API = (function () {
  /** 部署前缀（REQ-2026-1519）：根路径 = ''；子路径 = '/lightout' 等。
   *  页面恒以 BASE+'/' 或 BASE+'/index.html' 服务（后端尾斜杠重定向保障），
   *  hash 路由不改变 pathname，故 api.js 加载时从 location.pathname 一次性截取即可。 */
  const BASE = (() => {
    let p = location.pathname || '/';
    if (p.endsWith('/index.html')) p = p.slice(0, -'index.html'.length);
    if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p === '/' ? '' : p;
  })();

  // 登录会话令牌（登录后写入，随请求带 Authorization: Bearer）
  let authToken = localStorage.getItem('hd-token') || '';

  // REQ-2026-1723 阶段一：全局 401 单点回调（auth.js 经 setOnUnauthorized 注册；缺省 null 不触发）
  let onUnauthorized = null;

  /** REQ-2026-1680（设计契约 §7.3）：第四参 opts 可选 additive——{ signal?: AbortSignal, timeoutMs?: number }。
   *  既有调用（≤3 参）零改动：无 opts 时不创建 AbortController、fetch 不带 signal，行为与改前逐字节一致。
   *  组合信号：外部 signal（详情页 AbortController）与请求级超时（AbortSignal.timeout，请求作用域、
   *  随请求结束消亡，零新增定时器）任一 abort 即取消本请求。错误语义：
   *  - 外部 signal 已 abort（主动取消）→ err.name='AbortError'、err.aborted=true（调用方静默丢弃）；
   *  - 超时 abort → err.timeout=true、message='请求超时（<ms>ms）'（观测慢段据此收敛 unreachable 文案）；
   *  - 其余网络错误 → 既有「无法连接本地 BFF…」文案逐字；HTTP 错误 err.message/err.status/err.body 逐字不变 */
  async function req(method, path, body, opts) {
    const o = opts || {};
    let ctrl = null;
    let timedOut = false;
    if (o.signal || o.timeoutMs) {
      ctrl = new AbortController();
      if (o.signal) {
        if (o.signal.aborted) ctrl.abort();
        else o.signal.addEventListener('abort', () => ctrl.abort(), { once: true });
      }
      if (o.timeoutMs) {
        // AbortSignal.timeout 为浏览器内置请求作用域截止信号（与后端 sls.ts 同款口径，非新增定时器）
        AbortSignal.timeout(o.timeoutMs).addEventListener('abort', () => { timedOut = true; ctrl.abort(); }, { once: true });
      }
    }
    const abortErr = () => {
      const err = new Error(uiText('请求已取消'));
      err.name = 'AbortError';
      err.aborted = true;
      return err;
    };
    let res;
    try {
      res = await fetch(BASE + '/api' + path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch (e) {
      if (o.signal && o.signal.aborted) throw abortErr();
      if (timedOut) {
        const err = new Error(uiText("请求超时（{0}ms）", o.timeoutMs));
        err.timeout = true;
        throw err;
      }
      throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
    }
    const data = await res.json().catch(() => ({}));
    // 响应体读取期间被取消/超时：同样按取消/超时语义抛出，不返回空壳成功
    if (o.signal && o.signal.aborted) throw abortErr();
    if (timedOut) {
      const err = new Error(uiText("请求超时（{0}ms）", o.timeoutMs));
      err.timeout = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("请求失败（{0}）", res.status)));
      err.status = res.status;
      // 透传完整响应体（REQ-2026-1016）：DRAFTER_MISSING 等结构化错误经 err.body.error.code 识别；
      // 既有 err.status / err.message 语义不变，向后兼容
      err.body = data;
      // REQ-2026-1723 阶段一：全局 401 单点治理——会话失效（含登出/改密/过期）时触发注册回调
      // （auth.js：清会话+停全部轮询+清快照缓存+回登录屏）。白名单：登录接口自身 401（凭据错误）
      // 不触发全局登出（语义与既有 Auth.restore 的 401 分支一致）；回调异常不吞原 401 错误。
      if (res.status === 401 && typeof onUnauthorized === 'function'
          && path !== '/auth/login' && path !== '/auth/logout') {
        try { onUnauthorized(); } catch (e) { /* 回调失败不影响原错误语义 */ }
      }
      throw err;
    }
    // REQ-2026-1723 阶段一：需求域写后主动失效——任意 /requirements 写（POST/PUT/DELETE：创建/
    // 更新/删除/派发/轮次/继续修改等）成功即失效前端只读快照（列表双通道+总览通道），
    // 防止写后导航命中 TTL 内旧缓存（写后重取必须看到新数据）；写失败不清；GET 不清。
    // 失效失败静默（不阻断业务返回值语义）。
    if (method !== 'GET' && typeof SnapshotHub !== 'undefined') {
      try {
        if (path.indexOf('/requirements') === 0) {
          SnapshotHub.invalidate(SnapshotHub.scopeKey(['reqlist']), { prefix: true });
          SnapshotHub.invalidate(SnapshotHub.scopeKey(['reqlist-full']), { prefix: true });
          SnapshotHub.invalidate(SnapshotHub.scopeKey(['ov']), { prefix: true });
        }
        // REQ-2026-1723 阶段一：团队域写（创建/删除/导入团队）失效团队选项与团队列表相关快照
        if (path.indexOf('/agent-teams') === 0 || path.indexOf('/requirement-teams') === 0
            || path.indexOf('/projects/') !== -1) {
          SnapshotHub.invalidate(SnapshotHub.scopeKey(['req-teams']), { prefix: true });
        }
      } catch (e) { /* 静默 */ }
    }
    return data;
  }

  /** REQ-2026-1743 P1-A：队列三读端点 ETag 条件请求（GET 专用，与 req() 同构鉴权/401 治理/错误语义）。
   *  etag 非空 → 携带 If-None-Match；命中 → { notModified:true, data:null, etag }（304 空正文，
   *  调用方复用本地数据零重渲染）；未命中/无 etag → { notModified:false, data, etag:响应头 ETag }。
   *  旧 BE 无 ETag 头 → etag=null（后续拍不带条件恒 200，行为与改前逐字等价）。 */
  async function reqConditional(method, path, etag) {
    let res;
    try {
      res = await fetch(BASE + '/api' + path, {
        method,
        headers: {
          ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
          ...(etag ? { 'If-None-Match': etag } : {}),
        },
      });
    } catch (e) {
      throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
    }
    if (res.status === 304) return { notModified: true, data: null, etag: etag || null };
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("请求失败（{0}）", res.status)));
      err.status = res.status;
      err.body = data;
      if (res.status === 401 && typeof onUnauthorized === 'function'
          && path !== '/auth/login' && path !== '/auth/logout') {
        try { onUnauthorized(); } catch (e) { /* 回调失败不影响原错误语义 */ }
      }
      throw err;
    }
    return { notModified: false, data, etag: res.headers.get('ETag') || null };
  }

  /** REQ-2026-1693（设计 §4.1）：二进制下载原语（模板包导出 export-package，additive）。
   *  返回 { blob, filename }（filename 取自 Content-Disposition，缺省空串由调用方兜底）；
   *  错误语义与 req 同口径：非 2xx 解析 JSON detail（后端中文文案用户可见）、网络失败既有文案。
   *  包字节仅内存流转（blob），绝不落 localStorage；既有 req() 与全部存量调用零改动。 */
  async function reqBlob(method, path, body) {
    let res;
    try {
      res = await fetch(BASE + '/api' + path, {
        method,
        headers: {
          ...(body ? { 'Content-Type': 'application/json' } : {}),
          ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
    }
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("请求失败（{0}）", res.status)));
      err.status = res.status;
      err.body = data;
      throw err;
    }
    const cd = res.headers.get('Content-Disposition') || '';
    const fm = /filename="?([^";]+)"?/.exec(cd);
    return { blob: await res.blob(), filename: fm ? fm[1] : '' };
  }

  /** 拼接 query（跳过空值）；多实例端点用 ?instance= 指定集成实例（缺省 = 各系统默认实例） */
  function qs(extra) {
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(extra)) if (v != null && v !== '') p.set(k, String(v));
    const s = p.toString();
    return s ? '?' + s : '';
  }

  /* REQ-2026-1770（E01）集成对齐（candidate）：BE 实际端点/DTO → FE ConfigSnapshotDto
     （tests/api/req-2026-1770/IMPLEMENTATION.md §1 渲染层契约）。BE 实际契约：
     GET /requirements/:idOrCode/team-config-snapshots?roundNo= 与 GET /projects/:pid/team-config-snapshots
     → { ok, items: TeamConfigSnapshotDto[] }；members[{id,name,role,kind}] 与 model[{agentId,modelName}] /
     promptRefs[{agentId,ref}] / skillRefs[{agentId,skill,ref}] 三数组按 agentId 联接为 FE 成员行；
     versionConflicts[{skill,refs[]}] 摊平为冲突版本引用字符串集合（保序去重）。
     无证据字段保持 null（渲染「未知」，绝不回退当前配置）；requirementCode/postRole BE 快照无证据 → null；
     role 归一为团队域 LEADER/WORKER 词汇（leader/worker → 大写，其余原样）。渲染层零改动。 */
  function cfgSnapshotToFE(r) {
    const s = r || {};
    const modelBy = {}, promptBy = {}, skillsBy = {};
    (Array.isArray(s.model) ? s.model : []).forEach(m => { if (m && m.agentId != null) modelBy[m.agentId] = m.modelName; });
    (Array.isArray(s.promptRefs) ? s.promptRefs : []).forEach(p => { if (p && p.agentId != null) promptBy[p.agentId] = p.ref; });
    (Array.isArray(s.skillRefs) ? s.skillRefs : []).forEach(x => {
      if (x && x.agentId != null && typeof x.ref === 'string' && x.ref !== '') (skillsBy[x.agentId] = skillsBy[x.agentId] || []).push(x.ref);
    });
    const members = Array.isArray(s.members) ? s.members.map(m => {
      const x = m || {};
      const role = x.role === 'leader' ? 'LEADER' : x.role === 'worker' ? 'WORKER' : (x.role != null ? x.role : null);
      return {
        agentId: x.id != null ? x.id : null, name: x.name != null ? x.name : null, role,
        postRole: null, // BE 快照未存岗位角色证据 → null（渲染仅显角色，不造数）
        model: modelBy[x.id] != null ? modelBy[x.id] : null,
        promptVersionRef: promptBy[x.id] != null ? promptBy[x.id] : null,
        skillVersionRefs: skillsBy[x.id] && skillsBy[x.id].length ? skillsBy[x.id] : null,
      };
    }) : null;
    let conflicts = null;
    if (s.versionMix === true && Array.isArray(s.versionConflicts)) {
      const seen = [];
      s.versionConflicts.forEach(c => ((c && Array.isArray(c.refs)) ? c.refs : []).forEach(v => {
        if (typeof v === 'string' && v !== '' && seen.indexOf(v) < 0) seen.push(v);
      }));
      conflicts = seen.length ? seen : null;
    }
    return {
      id: s.id, projectId: s.projectId, requirementId: s.requirementId, requirementCode: null,
      roundNo: s.roundNo, attemptNo: s.attemptNo, teamTaskId: s.teamTaskId != null ? s.teamTaskId : null,
      teamId: s.teamId != null ? s.teamId : null, teamName: s.teamName != null ? s.teamName : null,
      members, permissionDigest: s.permissionDigest != null ? s.permissionDigest : null,
      source: s.source, capturedAt: s.capturedAt != null ? s.capturedAt : null,
      versionMix: s.versionMix === true, versionConflicts: conflicts,
    };
  }
  function cfgSnapshotsToFE(items) { return (Array.isArray(items) ? items : []).map(cfgSnapshotToFE); }

  /* REQ-2026-1773（E04）集成对齐（candidate，E01 cfgSnapshotToFE 同范式）：BE 实际 DTO → FE 渲染层契约。
     BE 实际契约（docs/design/2026-12-28-req-2026-1773-team-efficiency.md）：
     GET /stats/team-efficiency → { ok, projectId, since, until, generatedAt, team, teams:TeamRef[],
       cards:[{key,label,unit,better,value,sample,numerator?,definition}]（key=p90/once/median/trace，
       p90 分钟 / once 0..1 / median 万 Token / trace 0..1）, roles:[{role,participatedExecutions,
       participatedRequirements,activeMedianMin,activeSample,modelCalls,tokens,unavailableReason,evidenceRefs}], meta }；
     GET /stats/team-efficiency/samples → { ok, ..., metric, role, page, pageSize, total,
       items:[{requirementId,code,title,teamKey,teamName,sentAt,completedAt,durationMin,attemptCount,
       roundCount,onceSuccess,completeUsage,totalTokens,traceAttributable,roleKeys,rounds[],winning}] }。
     映射纪律：null 保持 null（渲染「—」绝不造数）；median 万→整数 token（×10000 四舍五入，中位数至多 .5 token，
     万位 4 位小数内无损）；activeMedianMin 分钟→毫秒（×60000）；winning 缺失 → roundNo/attempt/channel/taskId null。 */
  function teamEfficiencyToFE(projectId, sample, agg, smp) {
    const a = agg || {};
    const cardByKey = {};
    (Array.isArray(a.cards) ? a.cards : []).forEach(c => { if (c && c.key) cardByKey[c.key] = c; });
    const cardOf = c => c ? { value: c.value != null ? c.value : null, sample: c.sample != null ? c.sample : 0, definition: c.definition || '' } : { value: null, sample: 0, definition: '' };
    const med = cardByKey.median;
    const cards = {
      p90: cardOf(cardByKey.p90),
      firstPass: cardOf(cardByKey.once),
      medianTokens: med ? { value: med.value == null ? null : Math.round(med.value * 10000), sample: med.sample != null ? med.sample : 0, definition: med.definition || '' } : { value: null, sample: 0, definition: '' },
      traceCoverage: cardOf(cardByKey.trace),
    };
    const roles = (Array.isArray(a.roles) ? a.roles : []).map(r => ({
      role: r.role != null ? r.role : null,
      executions: r.participatedExecutions != null ? r.participatedExecutions : null,
      activeMedianMs: r.activeMedianMin == null ? null : Math.round(r.activeMedianMin * 60000),
      modelCalls: r.modelCalls != null ? r.modelCalls : null,
      tokens: r.tokens != null ? r.tokens : null,
      unavailableReason: r.unavailableReason != null ? r.unavailableReason : null,
    }));
    const teams = (Array.isArray(a.teams) ? a.teams : [])
      .map(t => (typeof t === 'string' ? { value: t, label: t }
        : (t && t.teamKey != null ? { value: t.teamKey, label: t.teamName != null ? t.teamName : t.teamKey } : null)))
      .filter(o => o != null);
    const s = smp || {};
    const items = (Array.isArray(s.items) ? s.items : []).map(it => {
      const w = it.winning || null;
      return {
        reqCode: it.code != null ? it.code : null,
        title: it.title != null ? it.title : null,
        roundNo: w && w.roundNo != null ? w.roundNo : null,
        attempt: w && w.attempt != null ? w.attempt : null,
        channel: w && w.channel != null ? w.channel : null,
        teamName: it.teamName != null ? it.teamName : null,
        taskId: w && w.taskId != null ? w.taskId : null,
        completedAt: it.completedAt != null ? it.completedAt : null,
        tokens: it.totalTokens != null ? it.totalTokens : null,
      };
    });
    return {
      ok: true, projectId,
      since: a.since, until: a.until,
      team: a.team != null ? a.team : null,
      sample, generatedAt: a.generatedAt,
      teams, cards, roles,
      samples: {
        total: s.total != null ? s.total : items.length,
        page: s.page != null ? s.page : 1,
        pageSize: s.pageSize != null ? s.pageSize : 20,
        items,
      },
      meta: a.meta != null ? a.meta : null,
    };
  }

  /* REQ-2026-1777（E08）集成对齐（candidate，E01 cfgSnapshotToFE / E04 teamEfficiencyToFE 同范式）：
     BE 实际 DTO → FE 渲染层契约（docs/design/2026-12-28-req-2026-1777-e08-fe-review-fix.md §2）。
     BE 实际契约（docs/design/2026-12-28-req-2026-1777-e08-review-fix-evidence.md）：
     GET /projects/:pid/review-fix-evidence/stats → { ok, projectId, since, until, generatedAt,
       types:[{reqType, review:{opinionCount,reviewedRequirementCount}, findings:{independentCount,reportCount,
       multiReportCount}, fixes:{adoptedCount,verifiedCount,reworkCount,adoptedRate,verifiedRate},
       firstPass:{value,sample,numerator}}], unknown:{opinionCount,defectCount,reportCount,adoptedCount,
       verifiedCount,reworkCount}, totals:{opinionCount,independentCount,reportCount,adoptedCount,verifiedCount,
       reworkCount,completedSample,firstPass:{value,sample,numerator}}, zeroFindings, notes[] }；
     GET /projects/:pid/review-fix-evidence/defects?reqType=&state=&page=&pageSize= → { ok, projectId, total,
       page, pageSize, items:[DefectDto（含 reqType/reworkCount/内联 evidence）], unknown:{total,items[]} }。
     映射纪律：null 保持 null（渲染「—」绝不造数）；首次通过 = E04 once 口径（AC4 权威，
     firstPassCount=numerator 首轮首次执行成功完成需求数 / firstPassRate=value 占比，分母=完成需求样本）；
     返修次数 = fix_seq>1 追加修复轮数（AC1 多人报告去重口径）；unknown 桶 → 单列行（通过率恒 null）；
     缺陷 state open/fixing/rework/verified → FE awaiting_fix/awaiting_reverify/rework/verified；
     reports 含首报（seq=1）→ FE reports 仅后续记录（首报单独 firstReport 槽位）。 */
  const RFE_CALIBER_SOURCES = [
    { key: 'E02', requirement: 'REQ-2026-1771', note: uiText('同一事实去重只计一次、未知单列对账、缺失不记 0') },
    { key: 'E04', requirement: 'REQ-2026-1773', note: uiText('首次通过=首次完成率（首轮首次执行 outcome=success 的完成需求占比；分母去重，无分母显「—」）') },
    { key: 'E06', requirement: 'REQ-2026-1775', note: uiText('需求类型=requirement.source 列（基线无独立类型列）') },
  ];
  const RFE_STATE_TO_FE = { verified: 'verified', rework: 'rework', fixing: 'awaiting_reverify', open: 'awaiting_fix' };
  const RFE_STATUS_TO_STATE = { verified: 'verified', awaiting_fix: 'open', awaiting_reverify: 'fixing', rework: 'rework' };
  function rfeSummaryToFE(projectId, be) {
    const b = be || {};
    const uk = b.unknown || {};
    const byType = (Array.isArray(b.types) ? b.types : []).map(t => {
      const fp = (t && t.firstPass) || {};
      return {
        reqType: t.reqType != null ? t.reqType : 'unknown',
        reviewInvestment: t.review && t.review.opinionCount != null ? t.review.opinionCount : null,
        independentFindings: t.findings && t.findings.independentCount != null ? t.findings.independentCount : null,
        adoptedFixes: t.fixes && t.fixes.adoptedCount != null ? t.fixes.adoptedCount : null,
        reworkCount: t.fixes && t.fixes.reworkCount != null ? t.fixes.reworkCount : null,
        firstPassCount: fp.numerator != null ? fp.numerator : null,
        verifiedCount: t.fixes && t.fixes.verifiedCount != null ? t.fixes.verifiedCount : null,
        firstPassRate: fp.value != null ? fp.value : null,
      };
    });
    // 未知桶单列行（AC3）：有未关联记录才渲染；通过率恒 null（渲染层另强制 null）
    const ukHas = ['opinionCount', 'defectCount', 'reportCount', 'adoptedCount', 'verifiedCount', 'reworkCount']
      .some(k => Number(uk[k]) > 0);
    if (ukHas) {
      byType.push({
        reqType: 'unknown',
        reviewInvestment: uk.opinionCount != null ? uk.opinionCount : null,
        independentFindings: uk.defectCount != null ? uk.defectCount : null,
        adoptedFixes: uk.adoptedCount != null ? uk.adoptedCount : null,
        reworkCount: uk.reworkCount != null ? uk.reworkCount : null,
        firstPassCount: null,
        verifiedCount: uk.verifiedCount != null ? uk.verifiedCount : null,
        firstPassRate: null,
      });
    }
    const tt = b.totals || {};
    const tfp = tt.firstPass || {};
    return {
      ok: true, projectId,
      generatedAt: b.generatedAt != null ? b.generatedAt : null,
      byType,
      unknown: {
        recordCount: (Number(uk.opinionCount) || 0) + (Number(uk.defectCount) || 0),
        note: uiText('无法关联记录单列对账，不计入任何通过率分母'),
      },
      totals: {
        reviewInvestment: tt.opinionCount != null ? tt.opinionCount : null,
        independentFindings: tt.independentCount != null ? tt.independentCount : null,
        adoptedFixes: tt.adoptedCount != null ? tt.adoptedCount : null,
        reworkCount: tt.reworkCount != null ? tt.reworkCount : null,
        firstPassCount: tfp.numerator != null ? tfp.numerator : null,
        verifiedCount: tt.verifiedCount != null ? tt.verifiedCount : null,
        firstPassRate: tfp.value != null ? tfp.value : null,
      },
      caliber: { sources: RFE_CALIBER_SOURCES },
      zeroFindings: b.zeroFindings === true,
    };
  }
  function rfeReportToFE(r) {
    if (!r) return null;
    return {
      reporter: r.reporterName || r.reporterId || null,
      role: r.reporterRole || null,
      at: r.reportedAt || null,
      kind: r.kind === 'reverify' ? 'reverify' : 'report',
      summary: r.note || null,
    };
  }
  function rfeDefectToFE(x) {
    const d = x || {};
    const ev = d.evidence || {};
    const op = ev.opinion; const cm = ev.commit; const rv = ev.reverify;
    return {
      defectKey: d.defectKey != null ? d.defectKey : null,
      title: d.title != null ? d.title : null,
      reqCode: d.requirementCode != null ? d.requirementCode : null,
      reqTitle: null,   // BE 列表不提供需求标题 → 渲染「暂无」（不造数）
      reqType: d.reqType != null ? d.reqType : null,
      status: RFE_STATE_TO_FE[d.state] || 'awaiting_fix',
      reportCount: d.reportCount != null ? d.reportCount : null,
      reworkCount: d.reworkCount != null ? d.reworkCount : null,
      firstReport: rfeReportToFE(d.firstReport),
      reports: (Array.isArray(d.reports) ? d.reports : []).filter(r => Number(r.seq) > 1).map(rfeReportToFE),
      evidence: {
        opinion: op ? {
          id: op.opinionId, reviewer: op.reviewerName || op.reviewerId || null, at: op.at || null,
          content: (op.opinion ? '[' + op.opinion + '] ' : '') + (op.comment || ''),
          mrRef: op.mrLocalId != null ? 'MR !' + op.mrLocalId : null,
        } : null,
        commit: cm ? { sha: cm.commitSha, repo: cm.repoId != null ? String(cm.repoId) : null, author: null, at: cm.at || null, message: null } : null,
        reverify: rv ? { result: rv.verdict, verifier: null, at: rv.at || null, note: (rv.kind ? rv.kind + ' · ' : '') + (rv.ref || '') } : null,
      },
    };
  }
  function rfeDefectsToFE(projectId, be) {
    const b = be || {};
    const items = (Array.isArray(b.items) ? b.items : []).map(rfeDefectToFE);
    return {
      ok: true, projectId,
      total: b.total != null ? b.total : items.length,
      page: b.page != null ? b.page : 1,
      pageSize: b.pageSize != null ? b.pageSize : 20,
      items,
      unknown: b.unknown || { total: 0, items: [] },
    };
  }

  return {
    /** 部署前缀（REQ-2026-1519）：只读字符串原语（'' = 根路径；'/lightout' 等 = 子路径）。
     *  供 views-settings.js 回调地址 origin 回落拼前缀消费；已配置基地址绝不二次叠加（防双前缀） */
    basePath: BASE,
    /** 会话令牌读写（登录后写入、登出清空） */
    setToken: t => { authToken = t || ''; if (t) localStorage.setItem('hd-token', t); else localStorage.removeItem('hd-token'); },
    getToken: () => authToken,
    /** REQ-2026-1723 阶段一：全局 401 单点回调注册（auth.js 消费：清会话+停轮询+清缓存+回登录屏）。
     *  req() 任何非白名单路径收到 401 即调用一次；回调需自幂等（并发 401 不重复触发由回调方判定） */
    setOnUnauthorized: fn => { onUnauthorized = typeof fn === 'function' ? fn : null; },

    /* ---------- 认证 / 用户 ---------- */
    /** 登录：返回 { ok, user, token }（注册已取消，账号由管理员在「用户管理」创建） */
    login: (username, password) => req('POST', '/auth/login', { username, password }),
    logout: () => req('POST', '/auth/logout'),
    me: () => req('GET', '/auth/me'),
    listUsers: () => req('GET', '/users'),
    createUser: payload => req('POST', '/users', payload),
    updateUser: (id, payload) => req('PUT', '/users/' + id, payload),
    deleteUser: id => req('DELETE', '/users/' + id),
    /** 用户 ↔ 项目管理授权：读取/覆盖某用户被授权的项目（仅管理员）。
     *  REQ-2026-1489：入参升级为对象体 { projects:[{projectId, projectRole:'developer'|'viewer'}] }（新形态）；
     *  兼容旧数组形态（纯 id 列表 → 转旧契约 {projectIds}，后端一律按 developer 落库） */
    getUserProjects: id => req('GET', '/users/' + id + '/projects'),
    setUserProjects: (id, payload) => req('PUT', '/users/' + id + '/projects',
      Array.isArray(payload) ? { projectIds: payload } : payload),
    /** 全量成员授权关系（仅管理员；用于用户管理页展示） */
    listProjectMembers: () => req('GET', '/projects/members'),

    /* ---------- REQ-2026-1764：操作审计（设计 docs/design/2026-12-27-req-2026-1764-operation-audit.md §4） ---------- */
    /** 平台级审计日志（仅 admin，非 admin 403）：query 见设计 §4.1
     *  （page/pageSize/userId/username/action/resourceType/resourceId/projectId/actorKind/result/from/to）；
     *  返回 { ok, items, total, page, pageSize }，排序恒 id DESC（时间倒序） */
    getAuditLogs: query => req('GET', '/audit-logs' + qs(query || {})),
    /** 项目级审计日志（manager 档：admin/项目负责人/产线管理员；developer/viewer 403）：
     *  项目过滤恒 = 路径 id（后端 zod 剥离 query.projectId）；响应包络与平台端点逐字同形 */
    getProjectAuditLogs: (id, query) => req('GET', '/projects/' + encodeURIComponent(id) + '/audit-logs' + qs(query || {})),

    health: () => req('GET', '/health'),
    /** 版本/环境信息（REQ-2026-1493）：公共端点 /version（子路径部署时随 BASE 前缀化，REQ-2026-1519），
     *  不在 /api 下，无需鉴权，返回 { ok, service, version, commitSha, env, region }；网络错误由 fetch 自然抛出 */
    version: async () => {
      const res = await fetch(BASE + '/version');
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok !== true) throw new Error(HDLocale.errorDetail(data.detail) || (uiText("请求失败（{0}）", res.status)));
      return data;
    },
    listIntegrations: () => req('GET', '/integrations'),
    /** payload: { name?, category, displayName, config, secrets }；name 为实例名（缺省 = 系统类型默认实例） */
    connectIntegration: (key, payload) => req('POST', '/integrations/' + key + '/connect', payload),
    testIntegration: (key, payload) => req('POST', '/integrations/' + key + '/test', payload),
    /** 直接保存实例配置（不探活；payload.secrets 缺省 = 保留已存凭证，用于编辑非敏感字段/状态映射） */
    saveIntegration: (key, payload) => req('PUT', '/integrations/' + key, payload),
    /** 删除实例（返回 { boundProjects: [...] }；非空 = 仍被项目绑定引用，未删除） */
    removeIntegration: name => req('DELETE', '/integrations/' + encodeURIComponent(name)),
    /** 用已存凭证探活（返回 { ok, latencyMs, detail }，顺带刷新实例状态） */
    pingIntegration: name => req('POST', '/integrations/' + encodeURIComponent(name) + '/ping'),
    getProviders: () => req('GET', '/providers'),
    setProviders: p => req('PUT', '/providers', p),
    /** 阿里云平台级共享 AK/SK：读取状态（掩码）/ 保存 / 清除 / 探活（后续阿里云 OpenAPI 统一复用） */
    getAliyunCredential: () => req('GET', '/aliyun-credential'),
    saveAliyunCredential: payload => req('PUT', '/aliyun-credential', payload),
    clearAliyunCredential: () => req('DELETE', '/aliyun-credential'),
    testAliyunCredential: payload => req('POST', '/aliyun-credential/test', payload),
    /** 安装授权（REQ-2026-1547）：返回当前凭证权限体检（granted/missing/…）+ 需挂载策略清单与自定义策略 JSON（只读） */
    getInstallAuthorization: () => req('GET', '/install-authorization'),
    /** 云效实例凭证（Region 版：实例域名+用户名+PAT；中心版：用户名+PAT+组织标识；mode/orgId 随 payload 通用透传）：读取状态（掩码）/ 保存 / 清除 / 探活（Projex/Codeup/Flow 统一复用） */
    discoveryStatus: projectId => req('GET', '/discovery/status?projectId=' + projectId),
    getYunxiaoCredential: () => req('GET', '/yunxiao-credential'),
    saveYunxiaoCredential: payload => req('PUT', '/yunxiao-credential', payload),
    previewYunxiaoChange: payload => req('POST', '/yunxiao-credential/preview-change', payload),
    clearYunxiaoCredential: name => req('DELETE', '/yunxiao-credential' + qs({ name })),
    testYunxiaoCredential: payload => req('POST', '/yunxiao-credential/test', payload),
    /** 需求 Webhook 配置：全量自动派发开关（{autoEnqueue:{instance:bool}}）/ 单实例读取/保存（secret 留空保留） */
    getWebhookConfig: () => req('GET', '/webhook-config'),
    getInstanceWebhookConfig: instance => req('GET', '/webhook-config/' + encodeURIComponent(instance)),
    saveWebhookConfig: (instance, payload) => req('PUT', '/webhook-config/' + encodeURIComponent(instance), payload),
    /* ---------- 自定义协议 Webhook 通道（REQ-2026-1750，设计 §4.2–4.4 / §9.3 命名契约） ---------- */
    /** 通道列表：传 projectId = 该项目视角（viewer 档）；缺省 = 全部（仅 admin）；返回 { ok, items:[ChannelDto] } */
    listCustomChannels: projectId => req('GET', '/webhook-custom-channels' + qs({ projectId })),
    /** 创建通道（绑定项目 manager 档）：body = CHANNEL_CREATE；返回 { ok, channel } */
    createCustomChannel: body => req('POST', '/webhook-custom-channels', body),
    /** 通道详情（viewer 档）：返回 { ok, channel }；不存在 404 */
    getCustomChannel: name => req('GET', '/webhook-custom-channels/' + encodeURIComponent(name)),
    /** 更新通道（manager 档）：body = CHANNEL_UPDATE（name/projectId 不可变；secret 留空保留原值） */
    updateCustomChannel: (name, body) => req('PUT', '/webhook-custom-channels/' + encodeURIComponent(name), body),
    /** 删除通道（manager 档）：已入库需求与投递记录保留；联动清理 autoEnqueue 键 */
    deleteCustomChannel: name => req('DELETE', '/webhook-custom-channels/' + encodeURIComponent(name)),
    /** 映射预览 dry-run（manager 档，零写入）：body = { payload, mapping? }；mapping 缺省用通道已存映射 */
    previewCustomChannel: (name, body) => req('POST', '/webhook-custom-channels/' + encodeURIComponent(name) + '/preview', body),
    /** 投递记录分页查询（仅 admin）：query = { source, instance, handleStatus, projectId, externalId, limit, before }；
     *  返回 { ok, items, nextBefore }（id 游标，nextBefore 原样回传翻下一页） */
    listWebhookDeliveries: query => req('GET', '/webhook-deliveries' + qs(query || {})),
    /** 投递记录单条详情（仅 admin）：返回 { ok, delivery }；不存在 404 */
    getWebhookDelivery: id => req('GET', '/webhook-deliveries/' + encodeURIComponent(id)),
    /* release/baseline-trim（2026-12-28）：部署租约/验证环境池前端封装删除（系统配置面板裁剪）；
       后端 /api/deploy-leases、/api/verify-envs 保留——hd-deployer/hd-qa 部署协调经接口消费 */
    /** 云效：按地域+AK/SK 拉取企业实例列表（返回 { orgs: [{orgId, name, alias}] }） */
    listYunxiaoOrgs: payload => req('POST', '/integrations/yunxiao/orgs', payload),
    /** 云效标准版：按实例域名+PAT 识别身份与组织（返回 { user:{name,username}, orgId }；标准版无组织列表 API） */
    discoverYunxiaoRegion: payload => req('POST', '/integrations/yunxiao/region-discover', payload),
    /** AgentCore：按地域+AK/SK 拉取工作空间列表（返回 { workspaces: [{wsId, name}] }） */
    listAgentcoreWorkspaces: payload => req('POST', '/integrations/agentcore/workspaces', payload),
    /** M2 只读同步：GitLab 仓库快照（返回 { items|null, syncedAt, lastError }；sync 返回 { items, syncedAt, itemCount }） */
    getRepos: instance => req('GET', '/repos' + qs({ instance })),
    syncRepos: instance => req('POST', '/repos/sync' + qs({ instance })),
    /** 创建代码库（云效 Codeup / GitLab）：payload = { source, instance?, name, path?, description?, visibility } */
    createRepo: payload => req('POST', '/repos/create', payload),
    /** M2 只读同步：AgentCore 智能体快照（items = { workspaces, agents, endpoints, warnings? } 或 null；工作空间/地域由已导入团队推导） */
    getAgents: instance => req('GET', '/agents' + qs({ instance })),
    syncAgents: instance => req('POST', '/agents/sync' + qs({ instance })),
    /* release/baseline-trim：M5 一对一下发与全局任务记录封装
       随「运行实例」页删除；需求下发走 dispatchRequirement，单任务查询/回放走 getAgentTask/getAgentTaskEvents */
    /** M3 实时事件：Jenkins 流水线快照（items = { jobs } 或 null；sync 立即轮询一轮） */
    getPipelines: instance => req('GET', '/pipelines' + qs({ instance })),
    syncPipelines: instance => req('POST', '/pipelines/sync' + qs({ instance })),
    /** M3 实时事件：某 Job 最近构建记录（返回 { items: [{number,result,building,timestamp,duration}] }） */
    getPipelineRuns: (job, instance) => req('GET', '/pipelines/' + encodeURIComponent(job) + '/runs' + qs({ instance })),
    /** M3 实时事件：某 Job 的参数定义（参数化 Job 立即运行弹窗预填：{ items: [{name,type,description,defaultValue,choices}] }） */
    getPipelineParams: (job, instance) => req('GET', '/pipelines/' + encodeURIComponent(job) + '/params' + qs({ instance })),
    /** M3 实时事件：真实触发 Jenkins 构建（参数化 Job 走 /buildWithParameters；params 可选 { 参数名: 值 }） */
    triggerPipeline: (job, instance, params) => req('POST', '/pipelines/' + encodeURIComponent(job) + '/trigger' + qs({ instance }), params ? { params } : undefined),
    /** M3 实时事件：事件流（返回 { items: [{source,type,title,status,occurredAt,...}] }） */
    getEvents: (limit = 50) => req('GET', '/events?limit=' + limit),
    /** 首页/流水线统计：服务端按项目 cicd 绑定聚合 event_log（去 50 条窗口；since=本地今日 00:00 ISO）
        返回 { buildToday, deployToday, running, lastRuns, sourceKind, refKeyCount, since, projectId } */
    getStatsOverview: (projectId, since) => req('GET', '/stats/overview' + qs({ projectId, since })),
    /** REQ-2026-1472：总览统计图表（周交付/任务完成度/周提交 + 统计卡数据；weeks 缺省 12） */
    getStatsCharts: (projectId, weeks) => req('GET', '/stats/charts' + qs({ projectId, weeks })),
    /** REQ-2026-1557：Token 消耗总览（projectId 缺省=全部项目，与 charts 同语义；since/until ISO datetime，
     *  窗口 [since,until)；设计 docs/design/2026-12-17-req-2026-1557-token-overview.md §2） */
    getTokenOverview: (projectId, since, until) => req('GET', '/stats/token-overview' + qs({ projectId, since, until })),
    /** REQ-2026-1661：交付概览（六指标 + 目标/健康/异常建议 + 六页签团队×指标矩阵）。
     *  纯 DB 只读聚合端点；projectId 必填 + viewer 门禁；team 过滤（'solo'=单兵通道）；
     *  契约 docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md §2.2 */
    getDeliveryOverview: (projectId, since, until, team) => req('GET', '/stats/delivery-overview' + qs({ projectId, since, until, team })),
    /** REQ-2026-1661：Token 概览（四卡 + 按团队日趋势 + 构成 + 按产线比较 + 任务 Top10）。
     *  rankBy 四排序（total/fresh/out/retry）；day 仅作用 topTasks/concentration（趋势选中日）；
     *  契约 docs/design/2026-12-20-req-2026-1661-delivery-token-overview.md §2.3 */
    getTokenInsight: (projectId, since, until, team, rankBy, day) => req('GET', '/stats/token-insight' + qs({ projectId, since, until, team, rankBy, day })),
    /** REQ-2026-1528：今日运行清单（构建/部署工位视角唯一数据源，设计 §4.2）：
        (ref_key,build_no) 去重、项目 cicd 绑定 refKey 集合与 overview 同口径；since=前端显式传浏览器本地自然日 00:00 ISO；
        status=all 全状态（构建视角）/ success 仅成功（部署视角）；返回 { ok, projectId, since, status, sourceKind, refKeyCount, total, runs } */
    getStatsRuns: (projectId, since, status) => req('GET', '/stats/runs' + qs({ projectId, since, status })),
    /** REQ-2026-1528：双环境版本核验（设计 §4.3）：self=/version 同源数据；peer=对端环境集群内 best-effort 拉取，
        恒 200 包络 { ok, self:{service,version,commitSha,env,region}, peer:{env,reachable,version|null,detail} } */
    getEnvVersions: () => req('GET', '/env-versions'),
    /** 发布一致性（REQ-2026-1685）：按仓库比对目标提交（main HEAD）× 最近成功运行制品提交 ×
     *  集成/验证环境实际 commitSha；恒 200 降级包络（unknown 是正常态而非错误）；
     *  refresh='1' 绕服务端 30s 缓存立即重采（qs 跳空值，缺省 URL 无查询串）；viewer 可读，门禁权威在后端 */
    getReleaseConsistency: (projectId, refresh) => req('GET', '/projects/' + projectId + '/release-consistency' + qs({ refresh })),
    /** REQ-2026-1780 v2：Paw 启用状态读取（部署工位 v2 环境实测 panel 门禁，AC7 未启用零变化）。
     *  集成对齐（BE v2 实际端点）：GET /projects/:id/paw-delivery/config → { ok, config:{ enabled, teamId } }；
     *  panel 只消费 enabled 严格布尔（兼容 config.enabled 与顶层 enabled 双形状）；
     *  404（旧 BE/未实现）/未启用/读取失败 → FE 整节隐藏。设计 §2/§3。 */
    getPawReleaseConfig: projectId => req('GET', '/projects/' + projectId + '/paw-delivery/config'),
    /* ---------- UI-01（REQ-2026-1521）首页聚合端点 G1~G4（设计文档 §4.3~§4.6，只读） ---------- */
    /** G1 项目 Agent 在线状态/当前任务聚合：{ ok, projectId, generatedAt, teams:[{teamId,teamName,
        onlineCount,totalCount,errorCount,stale,members:[{agentId,name,role,roleSource,online,status,rawStatus,currentTask}]}] } */
    getProjectAgentStatus: projectId => req('GET', '/projects/' + projectId + '/agent-status'),
    /** G2 产线动态时间轴聚合：opts { limit(1..100 缺省20), before(ISO 游标) }；
        返回 { ok, items:[{id,kind,actor,title,description,ref,occurredAt}], nextBefore } */
    getProjectFeed: (projectId, opts) => req('GET', '/projects/' + projectId + '/feed' + qs(opts || {})),
    /** G3 需求跟踪三分类：opts { tab:dispatched|review|reviewed, page, pageSize(1..20 缺省5) }；
        返回 { ok, counts:{dispatched,review,reviewed,active}, tab, total, page, pageSize, items } */
    getRequirementTracking: (projectId, opts) => req('GET', '/projects/' + projectId + '/requirement-tracking' + qs(opts || {})),
    /** G4 周明细：weekStart 必填 YYYY-MM-DD（周一）；kind=delivery|commits；projectId 可选（缺省全部项目） */
    getWeeklyDetail: (projectId, weekStart, kind) => req('GET', '/stats/weekly-detail' + qs({ projectId, weekStart, kind })),
    /** 需求实体：本地需求落库（编号服务端生成）/ 详情 / 更新 / 状态流转 / 下发 / 删除（外部需求仅经 Webhook 接收入库） */
    /** 需求列表：opts 可选 { page, pageSize, status, q, team, limit }（REQ-2026-1036 设计 §4.1；
        REQ-2026-1568 设计 §2.4：team = 执行团队筛选——''/缺省 = 全部团队，'unassigned' = 未分配团队，
        其余 = 历史团队名精确匹配；qs 跳过空值，缺省 URL 与现状逐字节一致）；
        不传 opts 时 URL 与现状逐字节一致（兼容模式，总览预载等既有调用零影响）；
        page/pageSize 任一出现即服务端分页模式，响应含 items/total/page/pageSize/statusCounts */
    listRequirements: (projectId, opts) => req('GET', '/projects/' + projectId + '/requirements' + qs(opts || {})),
    /** REQ-2026-1769（产线观测 E00）：项目级观测页签可见性能力位（只读，viewer 级门禁，项目隔离由后端保证）。
        返回 { ok, projectId, capabilities:{ teamEfficiency:{ visible, reason } } }；E04 未交付缺省 visible=false；
        401/403/422 走既有 { ok:false, detail } 包络；端点不可用/异常时调用方优雅降级为隐藏+兜底提示（AC2/AC9） */
    getObservationCapabilities: (projectId, opts) => req('GET', '/projects/' + projectId + '/observation-capabilities', undefined, opts),
    /** REQ-2026-1771（产线观测 E02）：执行统计聚合查询——角色 × 实例（只读预计算落库，请求路径零 SLS 逐单）。
        返回 { ok, requirementCode, computeVersion, collectedAt, window, totals, roles, collection }；
        三态独立（AC10）：无权限 403 / 截断 collection.truncated=true / 未采集 collection.state='not_collected'；
        collection.retryCount/lastError = 归集失败自动重试留痕（AC11）。产线权限与项目隔离由后端门禁保证（AC15），
        前端不本地预判存在性/权限。FE 消费契约：docs/design/2026-12-28-req-2026-1771-e02-fe-stats.md */
    getExecutionStats: (projectId, requirementCode, opts) => req('GET', '/projects/' + projectId + '/execution-stats' + qs({ requirementCode }), undefined, opts),
    /** E02 按需求补算入口（显式受控写入，确认漏斗）：幂等键 (attemptId, computeVersion) 由后端保证，
        重复补算不新增事实行、不重复计数；202 { ok, state:'running' }（同步完成可 200）；403/404 既有包络 */
    recomputeExecutionStats: (projectId, requirementCode, opts) => req('POST', '/projects/' + projectId + '/execution-stats/recompute', { requirementCode }, opts),
    /** E02 历史回填（需求/时间窗批量离线归集）：body { requirementCode?, since?, until? }（ISO UTC 可省略）
        → 202 { ok, backfillId }；进度经 getExecutionStatsBackfill 轮询（返回进度与结果统计，AC11） */
    backfillExecutionStats: (projectId, body, opts) => req('POST', '/projects/' + projectId + '/execution-stats/backfill', body || {}, opts),
    /** E02 历史回填进度：{ ok, state:'running'|'completed'|'failed', processed, total, succeeded, failed, lastError } */
    getExecutionStatsBackfill: (projectId, backfillId, opts) => req('GET', '/projects/' + projectId + '/execution-stats/backfill/' + encodeURIComponent(backfillId), undefined, opts),
    /** REQ-2026-1777（产线观测 E08）：评审-修复证据链——按需求类型聚合（只读预计算，FE 零重算）。
        返回 { ok, projectId, generatedAt, byType:[{ reqType, reviewInvestment, independentFindings,
        adoptedFixes, reworkCount, firstPassCount, verifiedCount, firstPassRate }], unknown:{recordCount,note},
        totals, caliber:{sources:[{key,requirement,note}]} }。reqType=requirement.source（E06 同口径），
        null/'unknown' 单列不计入分母；计数 null → FE 显「—」绝不显 0；firstPassRate 0..1|null。
        已验证修复=修复提交+复验通过（AC2/任务口径；缺提交或缺复验不计已验证，意见缺失显式未知）。
        首次通过=E04 once 口径（AC4：首轮首次执行 outcome=success 的完成需求占比；分母=完成需求样本）。
        权限与项目隔离由后端门禁保证（viewer 级只读）；401/403/404 走既有包络（err.status 透传）。
        REQ-2026-1777 集成对齐（candidate，E01/E04 同范式）：BE 实际端点为
        GET /projects/:pid/review-fix-evidence/stats，本封装经 rfeSummaryToFE 映射为上述渲染层契约
        （渲染层零改动）；FE 消费契约：docs/design/2026-12-28-req-2026-1777-e08-fe-review-fix.md */
    getReviewFixEvidenceSummary: async (projectId, opts) => {
      const be = await req('GET', '/projects/' + projectId + '/review-fix-evidence/stats', undefined, opts);
      return rfeSummaryToFE(projectId, be);
    },
    /** E08 缺陷去重列表 + 无法关联单列（分页只读）：params = { reqType?, status?, page?, pageSize? }。
        返回 { ok, projectId, total, page, pageSize, items:[Defect], unknown:{total,items:[UnknownRecord]} }。
        Defect 含 firstReport（首报保留）/reports（后续报告与复验记录）/evidence{opinion,commit,reverify}；
        status 按证据齐备性推导，FE 展示侧另防御性复核（rfeStatusOf）。unknown 记录显式「未知」单列，
        不计入任何通过率分母。集成对齐（candidate）：BE 实际端点 GET …/defects（state 词表
        open/fixing/rework/verified），本封装经 RFE_STATUS_TO_STATE 映射筛选词表并经 rfeDefectsToFE
        映射行形状（内联 evidence 由 BE 列表直供，抽屉免 N+1）。契约同上设计文档。 */
    getReviewFixEvidenceDefects: async (projectId, params, opts) => {
      const p = params || {};
      const q = { page: p.page || 1, pageSize: p.pageSize || 20 };
      if (p.reqType) q.reqType = p.reqType;
      if (p.status) q.state = RFE_STATUS_TO_STATE[p.status] || p.status;
      const be = await req('GET', '/projects/' + projectId + '/review-fix-evidence/defects' + qs(q), undefined, opts);
      return rfeDefectsToFE(projectId, be);
    },
    /** REQ-2026-1776（产线观测 E07）：协作归因查询（只读，零写操作）——契约对齐 BE 任务室公布稿
        （shared/subtasks/01MAWSTXVEJVB0AB27R9NA8JPX/result/api-contract.md）。
        params = { taskId?, exclude? }：taskId 缺省=需求活跃团队任务；exclude=independent-qa,post-revision-retest
        子集（读时排除过滤器，零持久化，排除后不计入重复次数）。返回 { ok, requirementId, requirementCode,
        taskId, window, waits:{state,detail,truncated,items,stats}, duplicates:{state,detail,truncated,exclude,
        groups,totals}, toolFailures:{state,detail,truncated,byClass,total,items}, notes }。
        findRequirement 404 优先 + requireProjectRole(viewer) 403（项目隔离与角色权限沿用现有门禁，
        跨项目/越权无数据）；FE 不本地预判存在性/权限。 */
    getCollabAttribution: (idOrCode, params, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/collab-attribution' + qs(params || {}), undefined, opts),
    /** E07 工具失败单 span 下钻（只读）：命中 → { ok, event: ToolFailure }（脱敏白名单投影）；
        未命中 404；通道不可用 422 五状态文案。spanId 字符集守卫由后端保证。 */
    getCollabAttributionToolEvent: (idOrCode, spanId, params, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/collab-attribution/tool-events/' + encodeURIComponent(spanId) + qs(params || {}), undefined, opts),
    /** REQ-2026-1774（产线观测 E05）：TL 职责基线与行为差异——契约对齐 BE 任务室公布稿
        （api-contract-and-design.md §6，基线 712dfdd4）。全局 Bearer + 项目隔离由后端保证；
        读 viewer 级；基线写 manager 级；归集/语义分类/标注 developer 级。错误走既有 { ok:false, detail } 包络。
        职责八类键：intent/dispatch/code_reading/tech_review/compile_test/env_debug/delivery_summary/unknown；
        标注键：reasonable_fallback/deviation/misjudgment/null。opts additive { signal, timeoutMs }。 */
    getTlDutyBaseline: (projectId, teamId, opts) => req('GET', '/projects/' + projectId + '/tl-duty-baseline' + qs({ teamId }), undefined, opts),
    listTlDutyBaselineVersions: (projectId, teamId, opts) => req('GET', '/projects/' + projectId + '/tl-duty-baseline/versions' + qs({ teamId }), undefined, opts),
    saveTlDutyBaseline: (projectId, payload, opts) => req('PUT', '/projects/' + projectId + '/tl-duty-baseline', payload, opts),
    getTlDutyAnalysis: (idOrCode, taskId, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-duty-analysis' + qs({ taskId }), undefined, opts),
    aggregateTlDuty: (idOrCode, payload, opts) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-duty-aggregate', payload, opts),
    classifyTlDuty: (idOrCode, payload, opts) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-duty-classify', payload, opts),
    annotateTlDutyHint: (hintId, payload, opts) => req('PATCH', '/tl-duty-hints/' + encodeURIComponent(hintId), payload, opts),
    /** REQ-2026-1778（产线观测 E09）：配置与行为证据优化建议——契约对齐 BE 任务室公布稿
        （shared/subtasks/01MAX8YFD7NSHB1BCTW7JP35R1/result/api-contract.md，基线 e84f63d7）。
        GET 清单（viewer，纯 DB 只读零上游）：params = { taskId?, state?, decision? }（state ∈
        configured|loaded|invoked；decision ∈ confirmed|rejected|pending）。返回 { ok, requirementId,
        requirementCode, ruleVersion, items:[SuggestionDto], summary:{total,configured,loaded,invoked,
        confirmed,rejected,pending,stale}, notes }。SuggestionDto 含三态 state/stateLabel、可能原因
        reason（缺历史版本快照时固定占位「无法归因到提示词版本」）、counterExample/suggestedAdjustment/
        verificationMetric、evidence 样本引用（snapshots/attempts/subtasks/events/promptRefs/
        skillDeclaration/eventsState/eventsDetail）、batchCompare{a,b,team}（E06 一键带入载荷）、
        manualDecision/manualBy/manualAt/manualNote（粘性，refresh 不覆盖）、stale。
        需求不存在 404 优先；跨项目/越权 403 无数据泄露（requireProjectRole 门禁权威，FE 不本地预判）。 */
    getOptimizationSuggestions: (idOrCode, params, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/optimization-suggestions' + qs(params || {}), undefined, opts),
    /** E09 显式生成/刷新建议（developer）：body { taskId? }（ULID 可选，归属校验同 E05）。
        幂等键 UNIQUE(requirement_id, suggestion_key)；同指纹 unchanged 零写入；refresh 只刷新自动字段，
        人工决定永不覆盖（manualStrength 粘性范式）；上游 best-effort 诚实缺省；全程只读上游
        （零配置写、零单兵直发）；审计 annotateAudit → audit_log（REQ-2026-1764 范式）。
        返回 { ok, created, updated, unchanged, staleMarked, items, errors, notes }。 */
    generateOptimizationSuggestions: (idOrCode, payload, opts) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/optimization-suggestions/generate', payload || {}, opts),
    /** E09 人工确认/驳回/撤销（developer，E05 PATCH /tl-duty-hints/:hintId 同写法）：
        body { decision: 'confirmed'|'rejected'|null, note? }（null=撤销决定）。先查行（不存在 404）
        → requireProjectRole(row.project_id, developer) → 更新人工决定 → annotateAudit 审计。
        仅落库建议表，不触发任何配置写或任务下发。返回 { ok, suggestion: SuggestionDto }。 */
    decideOptimizationSuggestion: (suggestionId, payload, opts) => req('PATCH', '/optimization-suggestions/' + encodeURIComponent(suggestionId), payload, opts),
    /** REQ-2026-1773（产线观测 E04）：项目级团队效能聚合（只读，viewer 级门禁，SQL 层项目隔离）。
        params = { team?, since?, until?, sample?, page?, pageSize? }（半开窗 [since,until)；team 精确匹配，
        保留值 'solo'=单兵；sample 样本口径缺省 'completed'=按完成需求含全部尝试）。
        返回 { ok, projectId, since, until, team, sample, generatedAt, teams:[{value,label}], cards:{ p90, firstPass,
        medianTokens, traceCoverage }, roles:[{ role, executions, activeMedianMs, modelCalls, tokens }],
        samples:{ total, page, pageSize, items:[{ reqCode, title, roundNo, attempt, channel, teamName,
        taskId, completedAt, tokens }] }, meta }。cards.* = { value|null, sample, definition }；
        null=不可得/无分母 → 前端显「—」不造数；越权样本服务端过滤不入列表与聚合。
        401/403/404/422 走既有包络（req 抛错，err.status 透传）。
        REQ-2026-1773 集成对齐（candidate，E01 cfgSnapshotToFE 同范式）：BE 实际端点为
        GET /api/stats/team-efficiency（聚合）+ GET /api/stats/team-efficiency/samples（样本分页），
        本封装并发两请求并经 teamEfficiencyToFE 映射为上述渲染层契约（渲染层零改动）：
        cards 数组→对象（once→firstPass / median→medianTokens 万→整数 token / trace→traceCoverage）；
        roles participatedExecutions→executions、activeMedianMin→activeMedianMs（×60000）；
        teams TeamRef[]→{value:teamKey,label:teamName}[]（B1 返修：筛选值保留归属键 solo，
        label 用显示名「单兵」，views-delivery-overview.js:155 同范式；命名团队 value===label 不变）；
        样本行 winning 投影→roundNo/attempt/channel/taskId。
        契约详见 views-team-efficiency.js 头注与 docs/design/2026-12-28-req-2026-1773-team-efficiency.md。 */
    getTeamEfficiency: async (projectId, params, opts) => {
      const p = params || {};
      const base = { projectId };
      if (p.team != null && p.team !== '') base.team = p.team;
      if (p.since) base.since = p.since;
      if (p.until) base.until = p.until;
      const sample = p.sample || 'completed';
      const [agg, smp] = await Promise.all([
        req('GET', '/stats/team-efficiency' + qs(base), undefined, opts),
        req('GET', '/stats/team-efficiency/samples' + qs(Object.assign({}, base, {
          metric: sample, page: p.page || 1, pageSize: p.pageSize || 20,
        })), undefined, opts),
      ]);
      return teamEfficiencyToFE(projectId, sample, agg, smp);
    },
    /** REQ-2026-1540：需求看板只读聚合——opts = { q?, limit? }；返回 { ok, items, total, statusCounts, truncated }；
        items 与列表行同构（mapLocalReq 直接消费）；400/401/403/500 走 { ok:false, detail } 既有包络 */
    requirementsKanban: (projectId, opts) => req('GET', '/projects/' + projectId + '/requirements/kanban' + qs(opts || {})),
    /** REQ-2026-1568（设计 §2.4/§3.5）：执行团队筛选下拉选项——历史团队名（exec∪queue DISTINCT、排序、去重）；
        返回 { ok:true, teams:string[] }；viewer 门控 + project_id 隔离由后端保证；每次构建下拉重拉，不做客户端缓存 */
    listRequirementTeams: projectId => req('GET', '/projects/' + projectId + '/requirement-teams'),
      /** REQ-2026-1682：账号×项目个人视图偏好——GET 读当前登录账号在本项目的偏好文档
          （无行/损坏/非法值后端白名单回落默认文档，绝不 500 阻断列表）；
          PUT 全量替换（保存/重命名/删除/阈值调整统一走 PUT，幂等 last-write-wins）；
          身份恒取会话（路径/查询/body 不接受 userId），构造性账号×项目隔离；viewer 及以上可读写本人偏好 */
      getRequirementViewPrefs: projectId => req('GET', '/projects/' + projectId + '/requirement-view-prefs'),
      putRequirementViewPrefs: (projectId, prefs) => req('PUT', '/projects/' + projectId + '/requirement-view-prefs', prefs),
    /** 创建需求：body = { title, description, acceptance, priority, owner, forward?, assetSetId?, designSystemVersionId? }，201 返回 { ok, requirement, forward? }；
         forward = 转发目标 { type, instance, targetId, targetName? }（创建成功后转发到外部需求平台，失败不影响创建）；
         REQ-2026-1513：designSystemVersionId = 显式锁定的规范版本 ID（缺省/null = 不使用；后端永不自行代入默认，D8）；
         REQ-2026-1603（契约①）：executionMode 键退役——新需求后端 INSERT 恒写 'single'（字段保留做历史兼容），
         旧客户端传键被 zod 剥离静默忽略；后续修改经 rounds/continue-modify 发起，不再创建时预选单/多轮 */
    createRequirement: (projectId, body) => req('POST', '/projects/' + projectId + '/requirements', body),
    /** AI 帮写（HD-DRAFT-009）：发起起草，异步 202 返回 { ok, draftId, status:'running' }；
        草稿为后端内存态（不落需求库、不写执行记录）；预检失败 400/401/422 走 { ok:false, detail }
        REQ-2026-1030：第三参 images = [{data:裸base64, mimeType}]（≤4 张、单图 data ≤4MiB 字符、
        png/jpeg/webp，设计 §3.1/§8.1）；无图时省略 images 键——纯文本请求体与现状逐字节一致；
        图片校验违反 → 400 + error.code=DRAFT_IMAGE_INVALID（detail 中文，经 err.body 透传） */
    draftRequirement: (projectId, idea, images, opts) => {
      // REQ-2026-1724（D2）：additive 第四参 opts——mode:'continue' 时追加 mode/requirementId 键（同端点同调用路径）；
      // 缺省（create）请求体逐字节不变（无 mode 键 = 后端缺省 create），旧调用零感知
      const body = images && images.length ? { projectId, idea, images } : { projectId, idea };
      if (opts && opts.mode === 'continue') { body.mode = 'continue'; body.requirementId = opts.requirementId; }
      return req('POST', '/requirements/draft', body);
    },
    /** AI 帮写：轮询草稿进度；返回 { ok, draft:{ status:'running'|'success'|'error'|'cancelled',
        draft:{title,description,acceptance,priority}|null, error:{code,detail}|null, … } }；
        404 = 草稿不存在或已过期（服务可能已重启），前端提示重试；
        REQ-2026-1605 additive：traceId/phase/phases[]/timeoutMs/partialRecovered（阶段进度与上限对齐），
        cancelled 为独立终态（error 恒 null，前端不做红色失败渲染） */
    getRequirementDraft: draftId => req('GET', '/requirements/draft/' + encodeURIComponent(draftId)),
    /** AI 帮写：取消草稿（REQ-2026-1605 §2/§6.5）：幂等 200 { ok, draftId, status, cancelled }——
        running → cancelled:true 并中断 AG-UI、释放单飞占用（同用户可立即重新发起得 202）；
        已终态 → cancelled:false 无操作；404 = 草稿不存在/已过期；403 = 非发起人且非管理员；无请求体 */
    cancelRequirementDraft: draftId => req('POST', '/requirements/draft/' + encodeURIComponent(draftId) + '/cancel'),
    /** 一键创建起草 Agent（REQ-2026-1016，仅 admin）：异步 202 返回 { ok, provisionId, status:'running', reused }；
        reused:true = 同工作空间已有创建进行中（单飞守卫），续轮询同一 provisionId 即可；
        预检失败 400/401/403/422 走 { ok:false, detail }（403 = 非 admin；422 = 项目不存在/未导入团队） */
    provisionDrafter: projectId => req('POST', '/agentcore/drafter/provision', { projectId }),
    /** 一键创建：轮询创建进度；返回 { ok, provision:{ status:'running'|'success'|'error',
        depth:'full'|'lite'|null, adopted, agentId, steps:[{key,label,status}], degradedReasons:[{code,detail}],
        error:{code,detail}|null, … } }；404 = 创建记录不存在或已过期（服务可能已重启），前端提示重新发起一键创建 */
    getDrafterProvision: provisionId => req('GET', '/agentcore/drafter/provision/' + encodeURIComponent(provisionId)),
    /** REQ-2026-1680（设计契约 §3.1/§7.3）：opts 可选 additive——{ signal?, timeoutMs?, include? }；
     *  include='obsFast,roundStats' 时详情路由层并行嵌入观测快段与累计统计（additive 键 obsFast/roundStats）；
     *  缺省不传 include = 现状逐字（不嵌入、零额外计算，n%12 轮询刷新同口径）；未知 token 后端 400 */
    getRequirement: (idOrCode, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + qs({ include: opts && opts.include }), undefined, opts),
    /** 编辑需求：PATCH 五字段 + 可选 additive 字段；REQ-2026-1513 designSystemVersionId 三态：
        缺省 = 保持当前锁定；null = 显式不使用（解锁）；数值 = （重）锁定（保存即重写快照，设计 §5.4）；
        REQ-2026-1603（契约①）：executionMode 键退役（模式切换门禁移除，E-RND-20 退役；旧客户端传键被 zod 剥离） */
    updateRequirement: (id, body) => req('PATCH', '/requirements/' + id, body),
    /** 下发执行：202 返回 { ok, mode:'team'|'agent', taskId, entry, forwarded, requirement }。
        team=AgentTeams 任务队列链路（taskId 为字符串，仅入队未转发时 null，entry 为队列条目）；
        agent=AG-UI 单兵后台执行（taskId 为数字，详情页轮询 getAgentTask）。
        REQ-2026-1603（契约①）：executionMode/scope/authorization 三键退役——轮次声明缺省 implement/双 false
        由后端 resolveRoundForDispatch 缺省承载（语义不变）；旧客户端传键被 zod 剥离静默忽略 */
    dispatchRequirement: (id, body) => req('POST', '/requirements/' + id + '/dispatch', body || {}),
    /** REQ-2026-1603（契约③，设计 §3.1）：已完成需求继续修改（developer）。
        REQ-2026-1740（甲案仲裁冻结）：online 并入 done 后允许集合收敛空集——新请求恒 E-RND-31 422 拒绝
        （轮次机制代码保留；历史 clientToken 重放仍 202 零写入，1724 契约不回退）。
        body = { opinion(必填，富文本 HTML 可含内联 base64 截图，≤MAX_RICH_TEXT；纯文本非空服务层校验 E-RND-33),
        acceptanceSupplement?(可选富文本，仅对本轮生效), teamId?(仅 team 通道显式更改，须已导入),
        agentId?(仅 solo 通道显式更改，须为项目已导入团队成员) }——目标键缺省不传 = 后端继承链权威解析（设计 §2.5）。
        202 与 dispatch 同构：team 返回 { ok, mode:'team', round, taskId, entry, forwarded, requirement }
        （三形态：立即转发/排队/转发失败；主 status 保持 done 至实际派发，D8）；
        solo 返回 { ok, mode:'agent', round, taskId(number), requirement(status='dev') }。
        round_no=max+1 沿用原需求编号；上下文自动组装（原始目标+修改意见+历史交付摘要+当前 main 基线，契约④）。
        422：E-RND-30 外部需求 / E-RND-31 状态不允许（含 cancelled）/ E-RND-32 活跃队列 / E-RND-33 意见为空 /
        E-RND-01 活跃轮次 / E-RND-06 团队未导入 / E-RND-07 并发冲突 / E-RND-08 solo 继承失败（中文 detail 经 err.message 透传）；
        无幂等重放语义——重复点击/超时重试由活跃轮/活跃队列拦截，恰一轮生效（AC-08）。
        REQ-2026-1724（D3，统一编辑器续轮 v2）：body additive 可选键 ideaImages:number[]（想法图经正文通道上传绑轮）、
        confirmed:{title?,descriptionHtml?,suggestions?,acceptanceHtml?,priority?}（本轮确认内容）、assetSetId:number（本轮设计资料集）、
        bodyImageIds:number[]（确认区正文参考图）、clientToken:string≤64（幂等键，命中既有轮返回 replayed:true）；
        任一 additive 键存在 → 服务端快照 editorVersion:2；全缺省 = 1603 快照格式逐字（旧客户端兼容）。本函数透传 body，零改动 */
    continueModifyRequirement: (id, body) => req('POST', '/requirements/' + id + '/rounds/continue-modify', body || {}),
    /* ---------- REQ-2026-1569：需求多轮次执行（续轮 / 确认完成 / 轮次全量；契约设计 §3.1） ---------- */
    /** 续轮（developer）：202 与 dispatch 同构。body = { supplement?(≤2000), scope(必填 4 值),
        authorization?{write,deploy}(缺省双 false，显式对象须两键齐全), teamId?(仅 team 通道，缺省沿用上轮团队) }。
        team 返回 { ok, mode:'team', round, taskId, entry, forwarded, requirement }（三形态：立即转发/排队/转发失败）；
        solo 返回 { ok, mode:'agent', round, taskId(number), requirement }。
        活跃轮次/非待确认/终态/并发冲突等 422（E-RND-*，中文 detail 经 err.message 透传）。
        REQ-2026-1603（D4）：legacy 存量兼容通道（deprecated）——仅存量 multi 待确认数据可触发，
        前端管理入口已移除；新语义走 continueModifyRequirement，本函数逐字保留 */
    continueRequirementRound: (id, body) => req('POST', '/requirements/' + id + '/rounds/continue', body || {}),
    /** 确认需求完成（developer）：200 { ok, requirement }（status='done'、completedAt、awaitingConfirm=false）。
        body = { note?(≤500，确认决策内容，写 requirement_confirmed 事件) }。
        仅 multi && 待确认 && 无活跃轮次 && 进行中五态可确认；否则 422（E-RND-10~14）；非幂等重放（重复确认 422）。
        REQ-2026-1603（D4）：legacy 存量兼容通道（deprecated）——新数据不再产生 awaiting_confirm，
        前端管理入口已移除；本函数逐字保留供存量数据 API 级收敛 */
    confirmRequirementRounds: (id, body) => req('POST', '/requirements/' + id + '/rounds/confirm', body || {}),
    /** 轮次列表（viewer，只读）：200 { ok, items }（round_no 升序；single 需求 items=[]）；
        idOrCode = 需求 id 或 code；需求不存在 404（读类先例）。
        REQ-2026-1604（契约 §1.4）：additive 可选 view——'summary' 返回瘦身列表（富化摘要 + deliverableRefs，
        不含 inputSnapshot）；缺省不传 = full 全量 RoundDto（旧客户端响应逐字不变，qs 跳过空值 URL 零变化） */
    listRequirementRounds: (idOrCode, view) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/rounds' + qs({ view })),
    /** REQ-2026-1604（契约 §1.4）：单轮全量按需拉取（viewer，只读，纯 SELECT）：200 { ok, round: RoundDto }
        （富化摘要键 + inputSnapshot + deliverableRefs + createdAt/updatedAt）；
        roundNo 非法 400、轮次不存在 404「第 N 轮不存在」（中文 detail 经 req() 原样透传） */
    getRequirementRound: (idOrCode, roundNo) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/rounds/' + roundNo),
    /** REQ-2026-1683（契约 §1）：轮级交付证据聚合（viewer，只读，零写）：200 { ok, evidence: EvidenceDto }
        （版本一致性三态 / 提交 / MR / 构建 / 测试结论 / 验收缺口 / 结论 / 降级标签）；
        roundNo 非法 400、轮次不存在 404、无权限 403（中文 detail 经 req() 原样透传）；
        上游可预期失败 → 段内降级恒 200（degradedNote），仅非预期内部异常 500 */
    getRequirementRoundEvidence: (idOrCode, roundNo) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/rounds/' + roundNo + '/evidence'),
    /** REQ-2026-1770（E01）：轮级团队配置快照列表（viewer，只读，零写）：200 { ok, snapshots: ConfigSnapshotDto[] }
        （attemptNo 升序、同尝试 config_declared 先于 runtime_observed；无快照 = 空数组，绝不回退当前配置）。
        集成对齐：实际消费 BE 端点 GET /requirements/:idOrCode/team-config-snapshots?roundNo=（{ ok, items }），
        经 cfgSnapshotToFE 联接为 FE 成员行形状（IMPLEMENTATION.md §1）；requirementCode/postRole 无证据 → null。
        快照字段：roundNo/attemptNo/teamTaskId/teamId/teamName/members[{agentId,name,role,postRole,model,
        promptVersionRef,skillVersionRefs[]}]/permissionDigest/source/capturedAt/versionMix/versionConflicts；
        无证据字段为 null（前端渲染「未知」）；roundNo 非法 400、无权限 403（中文 detail 经 req() 原样透传） */
    getRequirementRoundConfigSnapshots: (idOrCode, roundNo, opts) =>
      req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/team-config-snapshots' + qs({ roundNo }), undefined, opts)
        .then(r => ({ ok: r.ok, snapshots: cfgSnapshotsToFE(r.items).sort((a, b) =>
          (a.attemptNo - b.attemptNo) || ((a.source === 'config_declared' ? 0 : 1) - (b.source === 'config_declared' ? 0 : 1))) })),
    /** REQ-2026-1760（设计契约 §2.1/§6.1）：任意两轮范围变更对照（viewer，只读 GET，零写入零副作用）：
        200 { ok, compare: RoundCompareDto }——五分区 supplement/enhancedBody/acceptance/scope/authorization，
        条目 kind 五值 added/removed/modified/unchanged/reordered，semantics increment/cumulative/unknown，
        缺历史 value=null+unknown 禁止倒填，长文本分块+TRUNCATION_MARKER，maskedSummaryText 后端脱敏摘要；
        baseRoundNo/targetRoundNo 必填正整数且不得相等（400）、轮次不存在 404、无权限 403（中文 detail 经 req() 原样透传） */
    getRequirementRoundCompare: (idOrCode, baseRoundNo, targetRoundNo, opts) =>
      req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/rounds/compare' + qs({ baseRoundNo, targetRoundNo }), undefined, opts),
    /** REQ-2026-1604（契约 §1.5）：累计研发投入统计聚合（viewer，纯 DB 只读，零上游调用）：
        返回 { ok, roundCount, statusCounts, attemptTotal, totalDurationMs, durationComplete, totalTokens,
        tokensComplete, totalSubTasks, subTasksComplete, teams, agents, participantsComplete,
        unattributedExecCount, rounds:[各轮投入明细含 attempts], notes:[冻结口径文案] }；
        无轮次行（single/存量）→ 零值结构（roundCount:0），前端据此不渲染统计区块 */
    getRequirementRoundStats: (idOrCode, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/round-stats', undefined, opts),
    /** 团队任务进度（只读透传，供详情页轮询；不推进队列）：
        返回 { ok, teamTask:{ taskId, status, statusLabel, processing, subTaskCount, completedSubTaskCount } }
        REQ-2026-1604（契约 §1.6）：additive 可选 taskId——历史轮实时兜底/参与人展示（归属校验，
        未命中 422「任务不属于该需求，不能查询其团队进度」）；缺省不传 = 现状（活跃 team_task_id）逐字不变 */
    getRequirementTeamTask: (idOrCode, taskId, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/team-task' + qs({ taskId }), undefined, opts),
    /** REQ-2026-1558：任务执行观测（只读，按任务绑定查询原环境；设计 docs/design/2026-12-17-req-2026-1558-workspace-binding.md §4）：
        taskId 可选（缺省由后端按绑定解析：活跃 team_task_id ?? 最近 team 执行行）；不接受 instance 参数（绑定权威，杜绝替换实例 ID 越权面）。
        返回 { ok, taskId, requirementId, binding|null, window:{from,to}, usage, logs, trace }——
        三段各为 ObservationSection { state:'ok'|'expired'|'empty'|'unconfigured'|'forbidden'|'unreachable', detail, data }；
        usage.data=null 前端显「—」不记 0；401/403/422（W1/W4/W5 中文 detail）经既有 req() 错误处理原样透传，前端不覆盖后端 message */
    /** REQ-2026-1680（设计契约 §3.2/§7.3）：section 可选 additive——'fast'|'slow'|'logs'|'trace'；
     *  缺省不传 = full（旧客户端 DTO 逐字不变）；opts = { signal?, timeoutMs? }（取消/超时，§7.3）。
     *  分段响应 additive 带 section 键；慢段请求一律携带快段返回 taskId 钉住同一次执行身份 */
    getExecObservation: (idOrCode, taskId, section, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/exec-observation' + qs({ taskId, section }), undefined, opts),
    /** REQ-2026-1772（E03）消费契约：E02（REQ-2026-1771）执行尝试归集统计（viewer 只读）。
        E02 未含于冻结基线——端点不存在 404 → FE 按 missing 明确降级（真实既有来源回落，不造数）；
        E02 交付后如端点/形状不同仅需适配本方法与 views-agent-analysis.js 形状守卫。
        期望 200 { ok, stats: { computeVersion, source, window:{from,to}, missingReasons:[],
        roles:[{role,userId,instance,activeMs,modelCalls,inputTokens,outputTokens,totalTokens,toolCalls,failedToolCalls}],
        totals:{activeMs,modelCalls,totalTokens,toolCalls,failedToolCalls} } }；
        活跃时间为 E02 区间并集口径（前端不二次计算）；null/非有限数 FE 显「未知」，真实 0 显「0」 */
    /* candidate-fix（REQ-2026-1771 集成）：原与 E02 项目级 getExecutionStats 同名扁平键遮蔽，
       按 E03 契约预留适配空间重命名为 getRequirementExecutionStats（端点/形状守卫/降级行为逐字不变） */
    getRequirementExecutionStats: (idOrCode, taskId, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/execution-stats' + qs({ taskId }), undefined, opts),
    /** REQ-2026-1758：子任务指派回放（viewer，只读，零写；懒加载分页——抽屉打开才请求，不进入轮询）：
        taskId 可选（缺省由后端按绑定解析：活跃 team_task_id ?? 最近 team 执行行）；subTaskId 可选（指定时恒返回该 1 项）；
        page 缺省 1、pageSize 缺省 10（1..50，按子任务分页，每项含其全部指派分段）。
        返回 { ok, taskId, requirementId, page, pageSize, total, subtasks:[SubtaskReplayDto], degradedNote }——
        分段等待/执行时长可复算、两类心跳分列、缺证据 null（前端显「未知」不造数）、事件 content 白名单脱敏；
        404 需求不存在 / 403 无项目权限 / 422 中文 detail（含停用『子任务指派回放已停用』）经既有 req() 原样透传 */
    getSubtaskReplay: (idOrCode, taskId, subTaskId, page, pageSize, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/subtask-replay' + qs({ taskId, subTaskId, page, pageSize }), undefined, opts),
    /** 阻塞详情（REQ-2026-1473，只读，不推进队列）：阻塞原因全文/摘要 + blockedAt + taskId/roomId + 任务室最近消息（best-effort）；
        返回 { ok, taskId, requirementCode, status, statusLabel, blocked, blockedReason, blockedReasonFull, blockedAt,
        roomId, tlUserId, tlDisplayName, messages:{ events, nextCursor, error } }
        REQ-2026-1653 additive（设计 §8.2，端点/方法不变）：路由层合并 leaseWait|null——
        与诊断 leaseWaits item 同构（分类/状态 Label + timeline）另加 assistHint（manual 时非 null，引导既有协助入口）；
        best-effort：无等待行/组装失败 → null；旧 BE 缺键 → FE 整块不渲染（legacy 回落不报错），既有字段逐字不变。
        REQ-2026-1763 additive（设计 §8.3/§10.2，端点/方法不变）：leaseWait 块同构携带 source/sourceLabel
        （申请时登记/阻塞登记）+ holderSnapshot/expiresAtSnapshot/holderUpdatedAt（占用者快照，仅更新占用者不重置首等时间）；
        旧 BE 缺新字段 → 来源徽标显「—」、占用者行不渲染（防御归一回落 legacy 不报错），既有字段逐字不变 */
    getRequirementBlockedDetail: idOrCode => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/blocked-detail'),
    /** 提交补充信息（REQ-2026-1473）：向任务室发消息并可见 @TL 唤醒 + 写一条需求时间线事件（不改任务/队列状态、不代 resume）；
        message trim 后 1–2000 字（与后端 zod 同口径）；成功返回 { ok, taskId, eventId, roomId }；非 blocked/终态/无团队任务 422 */
    submitRequirementBlockedAssist: (idOrCode, message) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/blocked-assist', { message }),
    /** REQ-2026-1646：TL 沟通候选任务（viewer，只读，不推进队列）：主任务/关联任务分组 + 绑定上下文 + 最近对话；
        返回 { ok, requirementId, requirementCode, projectId, activeTaskId, note, candidates[] }——
        candidate.readOnly=true（非活跃任务）历史只读；历史实时增强 best-effort（失败 status=null/liveError 中文，不阻塞列表）；
        404 需求不存在 / 403 无项目权限 / 422 活跃任务实时查询失败（中文 detail 经 req() 原样透传） */
    getTlCandidates: idOrCode => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-candidates'),
    /** REQ-2026-1646：向 TL 发送询问/补充指令（developer）：仅活跃主任务且 running/blocked 可发送；
        body = { taskId(完整 ULID), type:'question'|'instruction', message(trim 后 1–2000 字，与后端 zod 同口径) }；
        消息仅进选定 taskId 的任务室并可见 @TL（mentionUserIds 仅该 TL），每次新 txnId；成功返回 { ok, taskId, eventId, roomId }；
        历史只读/终态/状态不符/roomId 缺失 → 422 中文 detail；不改任务/队列状态、不代 resume */
    sendTlMessage: (idOrCode, taskId, type, message) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-message', { taskId, type, message }),
    /** REQ-2026-1646：显式恢复 blocked 任务（manager）：仅活跃主任务且 blocked 可恢复，reason 必填（trim 后 1–2000 字）；
        幂等键 resume:{taskId} 由后端/AC 兜底（同键重试去重、409 复核）；成功返回 { ok, taskId, resumed, status, statusLabel, roomId, idempotentReplay }——
        仅 resumed:true（getTeamTask 回读离开 blocked）才是真实恢复；resumed:false 仅受理，FE 不得提示成功；
        非 blocked/终态/roomId 缺失 → 422、越权 → 403（中文 detail） */
    resumeTlTask: (idOrCode, taskId, reason) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/tl-resume', { taskId, reason }),
    /** 团队任务改前/改后对比（REQ-2026-1047）：终态后一次性只读查询（不进入 2.5s 轮询、不推进队列、不触发验收）：
        返回 { ok, taskId, status, comparison: { type:'ui'|'feature', title, before, after }|null }
        REQ-2026-1604（契约 §1.6）：additive 可选 taskId——历史轮对比（归属校验，未命中 422
        「任务不属于该需求，不能查询其对比数据」）；缺省不传 = 现状逐字不变；
        截图代理路径含 taskId 时经 fetchComparisonImage 既有 /api/ 咽喉叠加 BASE，零改动 */
    getRequirementTaskComparison: (idOrCode, taskId) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/task-comparison' + qs({ taskId })),
    /** 对比截图代理读取（REQ-2026-1047）：<img src> 无法携带 Authorization 头，代理图统一走 Bearer blob 通道。
        path = DTO 给出的同源绝对逻辑路径（/api/requirements/…/task-comparison/image?ref=…，不含部署前缀）；
        REQ-2026-1519：/api/ 开头的逻辑路径在此唯一咽喉统一叠加 BASE（data-uri 等其它形态原样透传）；
        成功返回 objectURL（调用方经 revokeComparisonImages 撤销）；失败抛带中文 detail 的 Error */
    fetchComparisonImage: async path => {
      let res;
      try {
        res = await fetch(path.startsWith('/api/') ? BASE + path : path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("截图读取失败（{0}）", res.status)));
        err.status = res.status;
        throw err;
      }
      return URL.createObjectURL(await res.blob());
    },
    /* ---------- REQ-2026-1721（B）：需求正文粘贴图片通道（契约 docs/design/2026-12-24-req-2026-1721-req-list-dto-slim.md §3.4） ---------- */
    /** 正文图片上传（developer，项目维度，创建前/后一致）：payload = { contentBase64(裸 base64), sha256?(64 位小写 hex 交叉校验) }；
        201 { ok, image:{ imageId, mime, size, sha256, url(逻辑路径，不含部署前缀) } }；
        400 结构化 { ok:false, detail, error:{ code:'BODY_IMAGE_INVALID', reason } }（detail 中文经 err.message 透传）；
        独立于 1512 design-asset-sets（不污染设计资料清单/额度），requirement_id 创建前暂存、创建时 bodyImageIds 绑定 */
    uploadBodyImage: (projectId, payload) => req('POST', '/projects/' + projectId + '/requirement-body-images', payload),
    /** 正文图片读取（viewer）：<img src> 无法携带 Authorization 头，参考图统一走 Bearer blob 通道（镜像 fetchComparisonImage）。
        path = 正文引用的同源绝对逻辑路径（/api/projects/<pid>/requirement-body-images/<imageId>/content，不含部署前缀）；
        REQ-2026-1519：/api/ 开头的逻辑路径在此唯一咽喉统一叠加 BASE；
        成功返回 objectURL（调用方经 revokeBodyImages 撤销）；失败抛带中文 detail 的 Error */
    fetchBodyImage: async path => {
      let res;
      try {
        res = await fetch(path.startsWith('/api/') ? BASE + path : path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("图片读取失败（{0}）", res.status)));
        err.status = res.status;
        throw err;
      }
      return URL.createObjectURL(await res.blob());
    },
    /** Agent 复盘（REQ-2026-1046）：触发复盘，异步 202 返回 { ok, reviewId }；
        前置失败 422 走 { ok:false, detail }（无团队任务 / 重复 running 复盘 / reviewer 未同步，detail 为可操作中文） */
    triggerRequirementReview: id => req('POST', '/requirements/' + encodeURIComponent(id) + '/review'),
    /** 复盘轮询：返回 { ok, review:{ id, status:'running'|'success'|'error', reportMd, error, createdAt, updatedAt } } */
    getAgentReview: id => req('GET', '/agent-reviews/' + encodeURIComponent(id)),
    /** 需求历史复盘列表（最新在前）：返回 { ok, reviews:[{ id, status, createdAt, … }] } */
    listRequirementReviews: idOrCode => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/reviews'),
    /** REQ-2026-1686：复盘「Skill 与知识库使用证据」查询（契约 §4：GET /agent-reviews/:id/evidence，
        session 鉴权 + 项目 developer 门禁，只读零副作用；返回 { ok, ...ReviewEvidenceDto }。
        仅证据区展开时调用，失败/超时在证据区内降级，不影响复盘主报告 success 态与时间线渲染） */
    getReviewEvidence: id => req('GET', '/agent-reviews/' + encodeURIComponent(id) + '/evidence'),
    /** 发送给项目 Agent 团队的 TL（需求队列：入队并做依赖分析，依赖满足时立即创建任务） */
    sendRequirementToTeam: id => req('POST', '/requirements/' + id + '/send-team'),
    listRequirementTasks: id => req('GET', '/requirements/' + id + '/tasks'),
    transitionRequirement: (id, to, note) => req('POST', '/requirements/' + id + '/transition', { to, note }),
    /** 单条 Agent 任务（需求详情轮询） */
    // REQ-2026-1779（AC6）：第二参 opts 可选 additive——{ signal?, timeoutMs? }（与 req 第四参同口径）。
    // 既有单参调用零改动（无 opts 时行为逐字不变）；详情页单兵轮询传入 signal，切页/卸载即取消在途请求
    getAgentTask: (id, opts) => req('GET', '/agent-tasks/' + id, undefined, opts),
    /** REQ-2026-1781：单兵任务过程事件（交互回放弹窗）——{ ok, taskId, taskStatus, events:[{ seq, type, payload, truncated, receivedAt }], lastSeq, truncated }
     *  opts.after = 只取 seq 大于该值的事件（运行中增量拉取）；opts.signal 切页/关窗取消在途请求（与 getAgentTask 同口径） */
    getAgentTaskEvents: (id, opts) => req('GET', '/agent-tasks/' + id + '/events' + qs({ after: opts && opts.after }), undefined, opts),
    /** 删除需求（级联删除时间线，任务记录保留；外部需求删除后写入本项目排除清单，重复推送不再入库） */
    deleteRequirement: id => req('DELETE', '/requirements/' + id),
    /* ---------- 需求设计资料（REQ-2026-1512，契约 docs/design/2026-12-14-req-2026-1512-design-assets.md §5/§6.4） ---------- */
    /** 创建暂存资料集（创建弹窗首个文件选择时惰性调用）：201 { ok, set:{ id, state:'draft', projectId } }；
        绑定仅走创建需求时 assetSetId（设计 §5.4）；编辑无资料需求不支持首次添加（前端禁用并明示） */
    createDesignAssetSet: projectId => req('POST', '/projects/' + projectId + '/design-asset-sets', {}),
    /** 单份上传：payload = { name, purpose, contentBase64(裸 base64), sha256?(64 位小写 hex 交叉校验) }；
        201 { ok, asset:{ id,name,purpose,version,fileName,mime,size,sha256,uploadedBy,uploadedAt }, replaced, deduped, set:{ id,count,totalBytes } }；
        400 结构化 { ok:false, detail, error:{ code, name?, reason } }（ASSET_* 错误码经 err.body 透传，detail 中文） */
    uploadDesignAsset: (setId, payload) => req('POST', '/design-asset-sets/' + setId + '/files', payload),
    /** 改用途标记（staged，保存时随清单固定）：purpose ∈ prototype|design|style|bundle */
    patchDesignAssetPurpose: (setId, assetId, purpose) =>
      req('PATCH', '/design-asset-sets/' + setId + '/assets/' + assetId, { purpose }),
    /** 删除资产：draft 集硬删（释放额度）；bound 集 tombstone（当前清单不变，保存后剔除） */
    deleteDesignAsset: (setId, assetId) => req('DELETE', '/design-asset-sets/' + setId + '/assets/' + assetId),
    /** 下载/预览字节（二进制包络例外，先例 fetchComparisonImage）：opts = { version?, disposition:'attachment'|'inline' }；
        inline 仅已验证位图（其余类型服务端 422）；成功返回 Blob（调用方 createObjectURL，用毕 revoke）；
        每次请求过会话+项目门禁，无公开永久链接 */
    fetchDesignAssetContent: async (idOrCode, assetId, opts) => {
      const path = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/design-assets/' + assetId + '/content' + qs(opts || {});
      let res;
      try {
        res = await fetch(path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("文件读取失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /* ---------- 需求交付产物（REQ-2026-1708，契约 docs/design/2026-12-23-req-2026-1708-deliverables-tab.md §3） ---------- */
    /** 交付产物聚合（viewer，只读，零写）：200 { ok, roundNo, legacy, channel, taskId, state, items, total,
        truncated, degraded, generatedAt }；roundNo 可选正整数（缺省 = 最新轮；legacy 无轮次行回落最近 team 任务）；
        state ∈ ok|empty|no-task|solo|unavailable；上游可预期失败段内降级恒 200（degraded 中文原因），
        仅非预期内部异常 500；roundNo 非法 400、轮次不存在 404（中文 detail 经 req() 原样透传） */
    getRequirementDeliverables: (idOrCode, roundNo) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/deliverables' + qs({ roundNo })),
    /** 交付产物内容代理（预览 + 单文件下载合一；二进制包络例外，fetchDesignAssetContent 同款 Bearer blob 通道）：
        opts = { roundNo?, disposition:'inline'|'attachment' }；成功返回 Blob（调用方 createObjectURL，用毕 revoke）；
        白名单未命中 404「附件不存在或不属于本需求本轮产物」、svg/other 内联或超限 422（err.status/err.body 透传）；
        每次请求过会话+项目门禁+需求→轮→任务归属校验，无公开永久链接 */
    fetchDeliverableContent: async (idOrCode, ref, opts) => {
      const path = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/content' + qs(Object.assign({ ref }, opts || {}));
      let res;
      try {
        res = await fetch(path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("文件读取失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /** 交付产物打包（勾选批量 refs / 缺省 = 全部打包；POST 语义仍为只读查询，服务端流式 ZIP）：
        body = { roundNo?, refs? }（refs ≤500 条）；成功返回 Blob（调用方 createObjectURL 触发保存，用毕 revoke）；
        预检超限 422（数量 500 份 / 总大小 200MiB）、白名单未命中 404（中文 detail 经 err.status/err.body 透传）；
        zip 保留轮次/任务目录结构（同名不覆盖），根目录附 _manifest.json */
    fetchDeliverablesZip: async (idOrCode, body) => {
      const path = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/zip';
      let res;
      try {
        res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) },
          body: JSON.stringify(body || {}),
        });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("打包失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /* ---------- 需求交付成果聚合（REQ-2026-1725 additive；契约 contracts/req-2026-1725-deliverables-aggregate.md §4）
       既有 1708/1711 三端点（/deliverables、/content、/zip）逐字节零改动（CMP-1）；本组纯新增 4 封装 ---------- */
    /** 交付成果聚合列表（viewer，只读，元数据 only 正文零读取）：opts = { roundNo?, rounds?:'current'|'all' }；
        200 { ok, roundNo, roundsMode, roundsCovered, legacy, channel, taskId, state, items:[AggregateItem],
        total, truncated, degraded, generatedAt, finalResult, sources }；rounds=all 时不得携带 roundNo（400）；
        state ∈ ok|empty|no-task|solo|no-final-result|unavailable；可预期上游失败恒 200 段内降级 */
    getRequirementDeliverablesAggregate: (idOrCode, opts) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/aggregate' + qs(opts || {})),
    /** 单项重试（viewer，只读重算单条目来源，不影响其他条目）：itemKey 为聚合面不透明稳定键；
        200 { ok, found:true, item } 或 { ok, found:false, item:null, availability, availabilityReason, retryable }；
        itemKey 结构非法 400「产物标识无效」、解码轮次未命中 404；重试端点自身上游失败恒 200 unavailable */
    getDeliverableItemStatus: (idOrCode, itemKey) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/item-status' + qs({ itemKey })),
    /** 仓库文档内容代理（repo-commit 条目预览 + 单文件下载；二进制包络例外，fetchDeliverableContent 同款 Bearer blob 通道）：
        opts = { repoId, commit(40hex), path, roundNo?, disposition:'inline'|'attachment' }；成功返回 Blob；
        选择器对服务端重算白名单校验（归属提交集 ∩ 候选路径集），未命中统一 404 不泄露存在性；
        类型/超限/NUL 422（err.status/err.body 透传）；任务空间条目仍走既有 /content（CMP-2） */
    fetchDeliverableRepoContent: async (idOrCode, opts) => {
      const path = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/repo-content' + qs(opts || {});
      let res;
      try {
        res = await fetch(path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("文件读取失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /** 跨来源聚合打包（勾选/全部；POST 语义只读零副作用，服务端流式 ZIP）：
        body = { roundNo?, rounds?:'current'|'all', items?:[{sourceType,fileRef}|{sourceType:'repo-commit',repoId,commit,path}] }；
        items 缺省/空 = 聚合面全部 availability=ok 且 downloadable 条目；同 (sourceType,sourceRef) 物理去重（ZIP-1）；
        预检超限 422（500 份 / 200MiB）、不可用项 422、白名单未命中 404；根目录 _manifest.json 含来源溯源字段 */
    fetchDeliverablesAggregateZip: async (idOrCode, body) => {
      const path = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/deliverables/aggregate-zip';
      let res;
      try {
        res = await fetch(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) },
          body: JSON.stringify(body || {}),
        });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("打包失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /* ---------- 项目级设计规范（REQ-2026-1513，契约 docs/design/2026-12-14-req-2026-1513-design-system.md §5/§8.6） ---------- */
    /** 规范概要（viewer）：{ ok, system: null | { id,name,description,state,defaultVersionId,defaultVersionLabel,versionCount,… } }；
        未配置 → system:null（普通需求零影响，设计 §10.1） */
    getDesignSystem: projectId => req('GET', '/projects/' + projectId + '/design-system'),
    /** 管理动作合一（manager）：{ name?, description?, state?:'active'|'disabled', defaultVersionId? }（≥1 键）；
        设默认/切换/停用/启用/改信息；只影响后续新选择，已锁定需求零触碰（设计 D8） */
    patchDesignSystem: (projectId, body) => req('PATCH', '/projects/' + projectId + '/design-system', body),
    /** 上传规范 ZIP（manager，JSON+裸 base64）：payload = { versionLabel, name?(首次必填), description?, contentBase64, sha256? }；
        201 { ok, version:{…,inventory}, system, validation }；同步校验失败 400 结构化
        { ok:false, detail, error:{ code, entries?:[{path,reason}], entryTotal? } }（经 err.body 透传）；
        重复版本号/停用/首次缺名称 422（DS_VERSION_DUPLICATE / DS_SYSTEM_DISABLED / DS_NAME_REQUIRED） */
    uploadDesignSystemVersion: (projectId, payload) => req('POST', '/projects/' + projectId + '/design-system/versions', payload),
    /** 版本历史（viewer，id DESC，不含字节）：{ ok, versions:[{ id,versionLabel,description,zipName,zipSize,zipSha256,
        fileCount,ignoredCount,totalExpandedBytes,isDefault,uploadedBy,uploadedAt }] } */
    listDesignSystemVersions: projectId => req('GET', '/projects/' + projectId + '/design-system/versions'),
    /** 版本详情 + 完整校验结果（viewer）：{ ok, version:{…,inventory:{files,ignored,stats}} }；跨项目/不存在 404 */
    getDesignSystemVersion: (projectId, versionId) => req('GET', '/projects/' + projectId + '/design-system/versions/' + versionId),
    /** 变更审计（viewer，id DESC ≤100）：{ ok, events:[{ id,kind,actorName,versionId,versionLabel,detail,createdAt }] } */
    listDesignSystemEvents: projectId => req('GET', '/projects/' + projectId + '/design-system/events'),
    /** 下载原始 ZIP（二进制包络例外，先例 fetchDesignAssetContent）：永远 attachment + nosniff + no-store；
        成功返回 Blob（调用方 createObjectURL，用毕 revoke）；每次请求过会话+项目门禁，无公开永久链接 */
    fetchDesignSystemZip: async (projectId, versionId) => {
      const path = BASE + '/api/projects/' + projectId + '/design-system/versions/' + versionId + '/content';
      let res;
      try {
        res = await fetch(path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("规范包下载失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /** 下载/预览单个可用文件（内存重提取，sha256 与 inventory 比对）：opts = { path, disposition:'attachment'|'inline' }；
        inline 仅已验证位图 png/jpeg/webp（其余类型服务端 422）；path 未命中可用文件 404；成功返回 Blob */
    fetchDesignSystemFile: async (projectId, versionId, opts) => {
      const path = BASE + '/api/projects/' + projectId + '/design-system/versions/' + versionId + '/files/content' + qs(opts || {});
      let res;
      try {
        res = await fetch(path, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("规范文件读取失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /* ---------- 需求设计摘要（REQ-2026-1514，契约 docs/design/2026-12-14-req-2026-1514-design-digest.md §6/§9.4） ---------- */
    /** 重新解析（developer；原地重试/刷新）：202 { ok, parseStatus:'parsing' } 后台解析；
        守卫 = 本地需求 + 队列条目非 sent（已派发 422 中文 detail 经 err.message 透传） */
    reparseDigest: idOrCode => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/reparse'),
    /** ZIP 入口选择（developer + editLock）：{ path } 必须命中候选（否则 422）；
        failed 且原因=多入口未选时后端自动触发重新解析 */
    setDigestEntry: (idOrCode, path) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/entry', { path }),
    /** 按原始资料继续（developer；仅 parseStatus='failed'）：body { confirm:true }（zod literal）；
        置 bypassed + 审计事件；非 failed 422 */
    continueDigestOriginal: idOrCode => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/continue-original', { confirm: true }),
    /** 图片补充标注（developer + editLock）：{ assetName, theme?, viewport?, scale?, state? }（≥1 标注键）；
        assetName 必须命中资料清单图片（否则 422）；标注在重新解析后生效于派发 */
    patchDigestAnnotations: (idOrCode, body) => req('PATCH', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/annotations', body),
    /** 解析版本历史（viewer，id DESC，不含 result 全文）：
        { ok, versions:[{ id,version,status,parserVersion,summary,warningCount,entryPath,createdBy,createdAt }] } */
    listDigestVersions: idOrCode => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/versions'),
    /** 版本详情（viewer）：完整 result + sources + files；跨需求/不存在 404 不泄露存在性 */
    getDigestVersion: (idOrCode, versionId) => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/digest/versions/' + versionId),
    /** 下载产物文件（二进制包络例外，先例 fetchDesignSystemFile）：path ∈ DIGEST_FILES（否则 404）；
        永远 attachment + nosniff + private,no-store（无 inline 选项，请求 inline 服务端 422）；
        成功返回 Blob（调用方 createObjectURL，用毕 revoke）；每次请求过会话+项目门禁，无公开永久链接 */
    fetchDigestFile: async (idOrCode, versionId, path) => {
      const url = BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/digest/versions/' + versionId
        + '/files/content' + qs({ path });
      let res;
      try {
        res = await fetch(url, { headers: { ...(authToken ? { Authorization: 'Bearer ' + authToken } : {}) } });
      } catch (e) {
        throw new Error(uiText('无法连接本地 BFF（请先启动 backend：npm run dev）'));
      }
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        const err = new Error(HDLocale.errorDetail(data.detail) || (uiText("摘要产物下载失败（{0}）", res.status)));
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return res.blob();
    },
    /* ---------- 需求视觉验收（REQ-2026-1515，契约 docs/design/2026-12-14-req-2026-1515-visual-acceptance.md §8/§9.4） ---------- */
    /** 视觉验收查询（viewer）：{ ok, visualAcceptance: null | { plan, batches, summary, canJudge, canRequestCapture, leaseWarning } }；
        无 plan / 空清单墓碑 → null（无场景需求详情页零变化）；DTO 绝不携带字节/base64/凭证 */
    getVisualAcceptance: idOrCode => req('GET', '/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance'),
    /** 请求采集/重采（developer）：201 { ok, batch, leaseWarning? }；只登记批次 + 请求件 + 房消息 + 时间线事件，
        绝不创建/触发任何开发任务（D5 硬边界）；无场景/无团队任务通道 422 */
    requestVisualCapture: (idOrCode, body) => req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance/capture-requests', body || {}),
    /** 人工判定签署（developer；浏览者 403）：body = { sceneKey, verdict:'pass'|'needs_change', reason? }；
        needs_change 必填原因；仅最新批次可签署；pass 前置服务端硬拦截 422；返回 { ok, judgment, summary } */
    judgeVisualScene: (idOrCode, batchId, body) =>
      req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance/batches/' + batchId + '/judgments', body),
    /** 实现图字节路径（同源绝对路径拼法仿 comparison image 先例 F11）：<img> 无法携带 Authorization 头，
        实际读取走既有 Bearer blob 通道（fetchComparisonImage，零改动复用）；viewer 门禁 + 批次归属校验。
        REQ-2026-1519：返回值统一叠加 BASE（已含前缀的路径经 fetchComparisonImage 时原样透传，不二次叠加） */
    visualShotUrl: (idOrCode, batchId, sceneKey) =>
      BASE + '/api/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance/batches/' + batchId
      + '/shots/' + encodeURIComponent(sceneKey) + '/content',
    /** 上传前校验（viewer，REQ-2026-1526 §6.1）：body = { capture:<capture.json对象>, batchNo? }；
        200 { ok, valid, errors:[{field,reason,fix}], contract, ingestOnlyChecks }——valid=false 仍是 200（校验结论非请求错误）；
        与入库共用同一套纯函数规则（结构+场景对齐+就绪证据+时间窗），零 DB 写、零上游字节读取；
        无 plan/墓碑 422；指定 batchNo 跨需求 404 */
    validateVisualReport: (idOrCode, body) =>
      req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance/validate-report', body || {}),
    /** 场景补建（developer，REQ-2026-1526 §6.2）：body = { scenes:[...] }（1–10，空数组=墓碑清除）；
        不走 requirementEditLock 状态白名单（done 需求亦可补建；REQ-2026-1740：online 并入 done），仅活跃队列拦截 422；
        200 { ok, plan } 冻结新 plan 版本（MAX+1 不可变不覆盖历史）；不创建批次、不写需求业务字段（D5） */
    supplementVisualScenes: (idOrCode, body) =>
      req('POST', '/requirements/' + encodeURIComponent(idOrCode) + '/visual-acceptance/scenes', body || {}),
    /* ---------- 需求转发（本地需求 → 外部需求平台的目标项目；目标地址 = 平台类型 + 实例 + 目标项目） ---------- */
    /** 可用的转发目标平台及其已配置实例：{ ok, kinds:[{ type, label, instances:[{ name, label }] }] } */
    listForwardKinds: () => req('GET', '/requirement-forward/kinds'),
    /** 某平台某实例下可选的目标地址（云效 = 项目列表，实时拉取）：{ ok, targets:[{ id, name }] } */
    listForwardTargets: (type, instance) => req('GET', '/requirement-forward/targets' + qs({ type, instance })),
    /** 转发已有需求：payload = { type, instance, targetId, targetName? }，成功 { ok, forward }；
        转发失败 422（detail 为失败原因，body.forward 为最新转发记录） */
    forwardRequirement: (id, payload) => req('POST', '/requirements/' + id + '/forward', payload),
    getCodeupRepos: instance => req('GET', '/codeup/repos' + qs({ instance })),
    syncCodeupRepos: instance => req('POST', '/codeup/repos/sync' + qs({ instance })),
    /** 华为 CodeArts：代码库快照（字段与 GitLab/Codeup 快照同构） */
    getCodeArtsRepos: instance => req('GET', '/codearts/repos' + qs({ instance })),
    syncCodeArtsRepos: instance => req('POST', '/codearts/repos/sync' + qs({ instance })),
    /** REQ-2026-1729：Gitea/Forgejo 代码库快照（字段与 GitLab/Codeup/CodeArts 快照同构；
     *  instance = 实例名，缺省 = 系统类型默认实例；未同步 items:null，前端据此触发首次同步） */
    getGiteaRepos: instance => req('GET', '/gitea/repos' + qs({ instance })),
    syncGiteaRepos: instance => req('POST', '/gitea/repos/sync' + qs({ instance })),
    getForgejoRepos: instance => req('GET', '/forgejo/repos' + qs({ instance })),
    syncForgejoRepos: instance => req('POST', '/forgejo/repos/sync' + qs({ instance })),
    /** 华为 CodeArts：流水线 + 构建任务快照（items 数组，元素带 kind = pipeline | build） */
    getCodeArtsPipelines: instance => req('GET', '/codearts/pipelines' + qs({ instance })),
    syncCodeArtsPipelines: instance => req('POST', '/codearts/pipelines/sync' + qs({ instance })),
    /** 华为 CodeArts：某流水线/构建任务的运行记录（id = ca-p-* / ca-b-*） */
    getCodeArtsResourceRuns: (id, instance) =>
      req('GET', '/codearts/resources/' + encodeURIComponent(id) + '/runs' + qs({ instance })),
    getFlowPipelines: instance => req('GET', '/flow/pipelines' + qs({ instance })),
    syncFlowPipelines: instance => req('POST', '/flow/pipelines/sync' + qs({ instance })),
    /** 云效 Flow：某流水线的运行记录（返回 { items: [{pipelineRunId,status,startTime,endTime,triggerMode,creatorAccountId}] }；instance 指定实例） */
    getFlowPipelineRuns: (id, instance) => req('GET', '/flow/pipelines/' + id + '/runs' + qs({ instance })),
    /** 云效 Flow：失败运行的失败日志（REQ-2026-1550 只读端点；仅 failed 运行可拉取，非 FAIL 由后端守卫 422。
        返回 { ok, pipelineId, runId, runStatus, job:{id,name,status}|null, failedJobCount, log, truncated, upstreamMore, degraded, fetchedAt }；
        instance 指定实例；jobId 可选指定失败任务，缺省自动定位首个失败任务） */
    getFlowPipelineRunLog: (id, runId, instance, jobId) =>
      req('GET', '/flow/pipelines/' + id + '/runs/' + runId + '/log' + qs({ instance, jobId })),
    /** 云效 Flow：立即运行（POST /runs 创建新运行；返回 { ok, pipelineRunId, detail }） */
    runFlowPipeline: (id, instance) => req('POST', '/flow/pipelines/' + id + '/run' + qs({ instance })),
    /** M4 项目化：项目列表（items 含 sources 绑定）/ 创建 / 更新 / 删除 / 更新某类源绑定 */
    listProjects: () => req('GET', '/projects'),
    /** 数据源有效性聚合（REQ-2026-1037）：{ ok, health:[{ projectId, sources:{ kind:{provider,valid,reason} } }] }
        valid 三态：true 绿 / false 红 / null 灰；reason 为中文掩码原因（永不携带凭证） */
    listSourceHealth: () => req('GET', '/projects/source-health'),
    createProject: (payload) => req('POST', '/projects', payload),
    updateProject: (id, payload) => req('PUT', '/projects/' + id, payload),
    deleteProject: id => req('DELETE', '/projects/' + id),
    /** 项目上下文包 P2（设计 docs/design/2026-12-19-project-context-pack.md §3.6）：产线档案查询（viewer 级）
     *  与重建触发（developer 级，fire-and-forget：返回 {rebuilding:true}，轮询 GET 观察 generatedAt 变化） */
    getProjectProfile: id => req('GET', '/projects/' + id + '/profile'),
    rebuildProjectProfile: id => req('POST', '/projects/' + id + '/profile/rebuild'),
    putProfileSettings: (id, body) => req('PUT', '/projects/' + id + '/profile/settings', body),
    /** 项目上下文包 P3（设计 §4.3）：知识人工入账（developer 级，origin=review）与列表（viewer 级） */
    addProjectKnowledge: (id, body) => req('POST', '/projects/' + id + '/knowledge', body),
    listProjectKnowledge: id => req('GET', '/projects/' + id + '/knowledge'),
    /** REQ-2026-1555（设计 §4.1/§4.3）：产线暂停/启动（manager 级门禁，无请求体）。
     *  pause 成功 { ok, pauseState:'pausing'|'paused' }（sent=0 即时直落 paused）；
     *  resume 成功 { ok, pauseState:'running' }（对 pausing/paused 均可用）；
     *  重入/归档等 422 中文 detail 经 req() 统一透传为 err.message */
    pauseProject: id => req('POST', '/projects/' + id + '/pause'),
    resumeProject: id => req('POST', '/projects/' + id + '/resume'),
    updateProjectSource: (id, kind, body) => req('PUT', '/projects/' + id + '/sources/' + kind, body),
    /** 云效 Projex 项目列表（配置数据源 → 云效项目下拉；provider = 实例名，缺省默认实例） */
    listYunxiaoProjects: (id, provider) => req('POST', '/projects/' + id + '/sources/yunxiao-projects', { provider }),
    /* ---------- Agent 团队导入（M7） ---------- */
    listProjectAgentTeams: projectId => req('GET', '/projects/' + projectId + '/agent-teams'),
    /** REQ-2026-1538：团队成员快照刷新（契约见 docs/design/2026-12-16-req-2026-1538-team-member-sync-refresh.md §3）；
        无请求体；单团队失败不是请求级失败（200 + failed>0 + results[].error 随响应返回） */
    syncProjectAgentTeams: projectId => req('POST', '/projects/' + projectId + '/agent-teams/sync'),
    /** 成员配置详情（REQ-2026-1544）：GET …/agents/:agentId/config，只读实时聚合（提示词/Skill/MCP）；
        成功返回 { ok, config }（契约见 docs/design/2026-12-16-req-2026-1544-agent-config-detail.md §4）；
        按需拉取——仅配置详情抽屉打开时调用，团队列表首屏与「立即同步」零新增远程调用 */
    agentTeamAgentConfig: (projectId, teamId, agentId) =>
      req('GET', '/projects/' + projectId + '/agent-teams/' + encodeURIComponent(teamId) + '/agents/' + encodeURIComponent(agentId) + '/config'),
    /** REQ-2026-1770（E01）：团队/成员维度执行配置快照列表（viewer，只读，零写，强制 projectId 隔离）：
        集成对齐：实际消费 BE 端点 GET /projects/:pid/team-config-snapshots（{ ok, items }，项目级），
        团队归属（teamId 或 teamName 匹配，含 runtime_observed 行 teamId=null 按 teamName 归队）与
        agentId（含该成员的快照）过滤在本方法内完成；capturedAt 降序；无快照 = 空数组。
        读路径只查快照表，禁止回退当前配置；抽屉打开才调用，团队列表首屏零新增远程调用。
        第五参 teamName 可选（抽屉传 t.teamName，用于 runtime_observed 行归队） */
    agentTeamConfigSnapshots: (projectId, teamId, agentId, opts, teamName) =>
      req('GET', '/projects/' + projectId + '/team-config-snapshots', undefined, opts)
        .then(r => ({ ok: r.ok, snapshots: cfgSnapshotsToFE(r.items)
          .filter(s => (s.teamId != null && s.teamId === teamId) || (teamName != null && teamName !== '' && s.teamName === teamName))
          .filter(s => !agentId || (Array.isArray(s.members) && s.members.some(m => m.agentId === agentId)))
          .sort((a, b) => String(b.capturedAt || '').localeCompare(String(a.capturedAt || ''))) })),
    /** REQ-2026-1775（E06）：项目级团队配置快照原始列表（viewer，只读，零写，强制 projectId 隔离）：
        消费既有 BE 端点 GET /projects/:pid/team-config-snapshots（{ ok, items: TeamConfigSnapshotDto[] }），
        不做团队/成员过滤（批次对比选样弹窗按 requirementId 归组推导版本/团队元数据：
        versionMix / skillRefs 版本引用组合 / teamName）。无快照 = 空数组；读路径只查快照表，
        绝不回退当前配置（E01 纪律）。按需拉取——选样弹窗打开才调用，视图首屏零新增远程调用。 */
    listProjectTeamConfigSnapshots: (projectId, opts) =>
      req('GET', '/projects/' + projectId + '/team-config-snapshots', undefined, opts),
    /** REQ-2026-1726：系统提示词写回（全量替换）。PUT …/agents/:agentId/prompt，
        body { instruction, baselineHash }（baselineHash = 最近一次 GET config.instructionHash 基线，必填）；
        manager 门禁；基线冲突 409、custom 拒写 422（detail 中文原样透传 err.message/err.status）；
        契约见 docs/design/2026-12-25-req-2026-1726-agent-prompt-edit.md §4 */
    agentTeamAgentPromptUpdate: (projectId, teamId, agentId, payload) =>
      req('PUT', '/projects/' + projectId + '/agent-teams/' + encodeURIComponent(teamId) + '/agents/' + encodeURIComponent(agentId) + '/prompt', payload),
    /* 导入和模板创建共用产线绑定的 AgentCore 工作空间。 */
    agentTeamWizardWorkspaces: (projectId, region) => req('POST', '/projects/' + projectId + '/agent-teams/wizard/workspaces', { region }),
    agentTeamWizardTeams: (projectId, region, workspaceId) => req('POST', '/projects/' + projectId + '/agent-teams/wizard/teams', { region, workspaceId }),
    agentTeamWizardTeam: (projectId, region, workspaceId, teamId) => req('POST', '/projects/' + projectId + '/agent-teams/wizard/team', { region, workspaceId, teamId }),
    importAgentTeam: (projectId, payload) => req('POST', '/projects/' + projectId + '/agent-teams/import', payload),
    injectTeamContract: (projectId, teamId) => req('POST', '/projects/' + projectId + '/agent-teams/' + teamId + '/inject-contract'),
    removeProjectAgentTeam: (projectId, teamId) => req('DELETE', '/projects/' + projectId + '/agent-teams/' + encodeURIComponent(teamId)),
    /* ---------- 成员岗位角色手动修改（REQ-2026-1041） ---------- */
    /** 修改岗位角色：PATCH …/agents/:agentId/role，body { role }（trim 后 1–16 字符）；
        成功返回 { ok, team }（整团队 DTO，前端就地刷新卡片）；权限 = admin 或项目管理者 */
    setProjectAgentRole: (projectId, teamId, agentId, role) =>
      req('PATCH', '/projects/' + projectId + '/agent-teams/' + encodeURIComponent(teamId) + '/agents/' + encodeURIComponent(agentId) + '/role', { role }),
    /** 恢复自动打标：DELETE 同一 role 子资源 = 删除手动覆盖，服务端立即按名称+提示词规则重新分析；
        成功返回 { ok, team }；LEADER 成员经 teamRole 强信号识别为「领队」 */
    restoreProjectAgentAutoRole: (projectId, teamId, agentId) =>
      req('DELETE', '/projects/' + projectId + '/agent-teams/' + encodeURIComponent(teamId) + '/agents/' + encodeURIComponent(agentId) + '/role'),
    listAgentTeamTemplates: () => req('GET', '/agent-team-templates'),
    getAgentTeamTemplate: id => req('GET', '/agent-team-templates/' + encodeURIComponent(id)),
    agentTeamModelConnections: (projectId, region, workspaceId) => req('POST', '/projects/' + projectId + '/agent-teams/wizard/model-connections', { region, workspaceId }),
    preflightAgentTeam: (projectId, body) => req('POST', '/projects/' + projectId + '/agent-teams/preflight', body),
    createAgentTeam: (projectId, body) => req('POST', '/projects/' + projectId + '/agent-teams/create', body),
    getTeamProvision: (projectId, id) => req('GET', '/projects/' + projectId + '/agent-teams/create/' + encodeURIComponent(id)),
    /* ---------- MCP 宿主（《mcp-host-in-dashboard》§8）：系统配置「数据源接入」内 MCP 服务分区 ---------- */
    /** MCP 服务列表（登录可读）：{ ok, hosts:[{ name, kind, title, state, enabled, error, path, hasToken, tokenHint, ready, probe }] } */
    listMcpHosts: () => req('GET', '/mcp-hosts'),
    /** 启动（仅 admin）：就绪解析失败时返回 422 与可读原因 */
    startMcpHost: name => req('POST', '/mcp-hosts/' + encodeURIComponent(name) + '/start'),
    stopMcpHost: name => req('POST', '/mcp-hosts/' + encodeURIComponent(name) + '/stop'),
    restartMcpHost: name => req('POST', '/mcp-hosts/' + encodeURIComponent(name) + '/restart'),
    /** 专有配置与密钥掩码（仅 admin）：{ ok, name, config, secrets:[{ key, hint, configured }], ready } */
    getMcpHostConfig: name => req('GET', '/mcp-hosts/' + encodeURIComponent(name) + '/config'),
    /** 保存配置（仅 admin）：config 与已存配置合并后规范化；secrets 留空保留、传 null 清除 */
    saveMcpHostConfig: (name, payload) => req('PUT', '/mcp-hosts/' + encodeURIComponent(name) + '/config', payload),
    /** 轮换安装令牌（仅 admin）：{ ok, name, token（仅此一次返回明文）, hint } */
    rotateMcpHostToken: name => req('POST', '/mcp-hosts/' + encodeURIComponent(name) + '/token/rotate'),
    /** 重跑就绪检查（仅 admin）：{ ok, at, report } */
    probeMcpHost: name => req('GET', '/mcp-hosts/' + encodeURIComponent(name) + '/probe'),
    /** 工具清单（仅 admin）：{ ok, tools:[名称] } */
    listMcpHostTools: name => req('GET', '/mcp-hosts/' + encodeURIComponent(name) + '/tools'),
    /** 已导入的工作空间，以及各自的专属令牌与 AgentCore 注册状态（仅 admin）：{ ok, workspaces:[…], publicBaseUrl } */
    listMcpHostWorkspaces: name => req('GET', '/mcp-hosts/' + encodeURIComponent(name) + '/workspaces'),
    /** 为某个工作空间签发专属令牌并注册到该工作空间的 AgentCore（仅 admin）：{ ok, workspace, address, mcp, token?, hint? } */
    registerMcpHostWorkspace: (name, instance, workspaceId, payload) => req('POST',
      '/mcp-hosts/' + encodeURIComponent(name) + '/workspaces/' + encodeURIComponent(instance) + '/' + encodeURIComponent(workspaceId) + '/register', payload || {}),
    /** 注销某个工作空间的专属令牌（仅 admin）：{ ok, revoked } */
    revokeMcpHostWorkspaceToken: (name, instance, workspaceId) => req('POST',
      '/mcp-hosts/' + encodeURIComponent(name) + '/workspaces/' + encodeURIComponent(instance) + '/' + encodeURIComponent(workspaceId) + '/revoke'),
    /* ---------- Agent 云效 MCP 能力校验与一键配置 ---------- */
    /** 下发前校验：目标 Agent 是否挂载云效/Codeup MCP（agentId 缺省 = 自动解析下发目标） */
    checkAgentMcp: (projectId, agentId) => req('GET', '/projects/' + projectId + '/agent-mcp/check' + qs({ agentId })),
    /** 一键挂载云效 MCP：创建/复用工作空间 MCP 服务并挂到目标 Agent（触发重新部署，可能耗时数分钟） */
    setupAgentMcp: (projectId, agentId) => req('POST', '/projects/' + projectId + '/agent-mcp/setup', { agentId }),
    /* ---------- 需求管理队列（一个项目一个队列） ---------- */
    listRequirementQueue: projectId => req('GET', '/projects/' + projectId + '/requirement-queue'),
    /** REQ-2026-1596：队列并发诊断（只读端点，viewer 级与列表同权限；与队列 10s 轮询同批并行发起，失败互不影响）
        REQ-2026-1653 additive（设计 §8.1，端点/方法不变）：overview 新增 occupiedCount/leaseWaitingCount/
        leaseNotifiedCount/leaseManualCount/leaseWaitExcludedCount，slots 改按占用口径（后端算好，FE 不重算）；
        新增 leaseWaits:{total,truncated,items[]}（≤50，item 含分类/状态 Label 与排队/恢复 timeline）。
        回落口径：旧 BE 缺 occupiedCount → 不渲染占用胶囊（既有 sentCount 渲染逐字保留）；
        缺 leaseWaits → 租约等待小节不渲染；leaseWaits 组装失败后端降级空集，FE 显空态「当前无租约等待」。
        REQ-2026-1763 additive（设计 §8.2/§10.3，端点/方法不变）：overview 新增 responseWindowMs（响应窗口，
        小节标题行 dim 文本「响应窗口 Ns」）/leaseWaitAcquireCount（申请来源活跃行计数，>0 时占用胶囊改条件文案）；
        leaseWaits item 新增 source/sourceLabel/holderSnapshot/expiresAtSnapshot/holderUpdatedAt（来源徽标+占用者行）。
        回落口径：旧 BE 缺 responseWindowMs → 不渲染窗口文本；缺 leaseWaitAcquireCount → 占用胶囊一期文本逐字；
        item 缺来源/占用者字段 → 来源徽标显「—」、占用者行不渲染（防御归一不报错）。窗口配置端点
        （PUT lease-wait-settings，§8.4）本期 FE 不消费（配置经 API/CLI，FE 只读展示），零新方法 */
    queueDiagnostics: projectId => req('GET', '/projects/' + projectId + '/requirement-queue/diagnostics'),
    /** REQ-2026-1688：依赖影响图概览层（只读 viewer 级；按需请求，不入队列 10s 轮询批，设计 §3.3） */
    depGraphOverview: projectId => req('GET', '/projects/' + projectId + '/requirement-queue/dependency-graph'),
    /** REQ-2026-1688：节点邻域子图（点击节点按需拉取；requirementId=图节点需求 id，设计 §3.4） */
    depGraphNeighborhood: (projectId, requirementId) =>
      req('GET', '/projects/' + projectId + '/requirement-queue/dependency-graph/neighborhood' + qs({ requirementId })),
    /** REQ-2026-1679（设计 §2.2）：队列等待时长分布与饥饿预警（只读观测端点，viewer 级与列表/诊断同权限；
        与队列 10s 轮询同批并行发起，失败互不影响）。additive：旧 BE 无端点 404 → FE 不渲染等待分布小节，
        既有诊断行为逐字不变；响应 { ok, projectId, generatedAt, pauseState, thresholdHours, range,
        current{pendingCount,leaseActiveCount,totalWaiting,starvedCount,…,cells[],items[]}, history{…,cells[],caliberNote} } */
    queueWaitStats: projectId => req('GET', '/projects/' + projectId + '/requirement-queue/wait-stats'),
    /* REQ-2026-1743 P1-A：队列三读端点条件请求变体（ETag/If-None-Match 协商，openQueueModal 10s 轮询批
       消费；既有无条件 wrapper 保留零改动，其他调用方行为不变）。写后无需前端清 etag——服务端 ETag 内容
       寻址，写后协商自然 200 返回新数据（双保险不依赖前端清理）。 */
    listRequirementQueueConditional: (projectId, etag) =>
      reqConditional('GET', '/projects/' + projectId + '/requirement-queue', etag),
    queueDiagnosticsConditional: (projectId, etag) =>
      reqConditional('GET', '/projects/' + projectId + '/requirement-queue/diagnostics', etag),
    queueWaitStatsConditional: (projectId, etag) =>
      reqConditional('GET', '/projects/' + projectId + '/requirement-queue/wait-stats', etag),
    /** REQ-2026-1743 P1-A：依赖依据下钻（slim 列表态按需取数，viewer 级只读）——
        GET /projects/:id/requirement-queue/entries/:entryId/dependency-evidence?depId= →
        { ok, evidence, footprint }（全量；条目/依赖不存在或跨项目 422、非法 depId 400、越权 403
        与既有队列端点同口径，经 req() 统一错误语义透传） */
    queueDependencyEvidence: (projectId, entryId, depId) =>
      req('GET', '/projects/' + projectId + '/requirement-queue/entries/' + entryId
        + '/dependency-evidence' + qs({ depId })),
    moveQueueEntry: (projectId, entryId, toPosition) => req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/move', { toPosition }),
    removeQueueEntry: (projectId, entryId) => req('DELETE', '/projects/' + projectId + '/requirement-queue/' + entryId),
    retryQueueEntry: (projectId, entryId) => req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/retry'),
    /** 立即派发：pending 条目直接发送团队 TL（越过排队顺序与未满足的依赖；非 pending 后端返回 422） */
    dispatchQueueEntry: (projectId, entryId) => req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/dispatch'),
    /** 取消任务（REQ-2026-1468）：直接取消 sent 条目对应的 AgentCore 团队任务（不可逆），
        队列收敛为 cancelled 历史、需求回退待评审；reason 可选（≤200 字，本期前端不传，契约预留）；
        成功返回 { ok, entry, taskId, idempotentReplay }（entry 为收敛后最新状态） */
    cancelQueueEntry: (projectId, entryId, reason) =>
      req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/cancel', reason ? { reason } : {}),
    /* ---------- 需求依赖分析（基于代码图谱）：重新分析 / 添加依赖 / 解除依赖，均返回最新队列 items ---------- */
    analyzeQueueEntry: (projectId, entryId) => req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/analyze'),
    addQueueDependency: (projectId, entryId, dependsOnRequirementId) =>
      req('POST', '/projects/' + projectId + '/requirement-queue/' + entryId + '/dependencies', { dependsOnRequirementId }),
    removeQueueDependency: (projectId, depId) => req('DELETE', '/projects/' + projectId + '/requirement-queue/dependencies/' + depId),
    /** REQ-2026-1614：人工升级/降级依赖强度（developer 级，与添加/解除依赖同权限口径）；
        body { strength:'strong'|'weak', note?（≤200 字）}；成功 { ok, items } 整表刷新；
        边不存在/已解除/升级成环 → 422 中文 detail 经 req 抛 Error 透传（设计 §3.1/§5.4） */
    adjustQueueDependency: (projectId, depId, body) =>
      req('PATCH', '/projects/' + projectId + '/requirement-queue/dependencies/' + depId, body),
    /** 并行上限：一个项目同时执行（已发送）的团队任务数，1–10 */
    setQueueParallel: (projectId, maxParallel) =>
      req('PUT', '/projects/' + projectId + '/requirement-queue/queue-settings', { maxParallel }),
    /** REQ-2026-1498：项目级自动复盘开关（任务完成收敛后自动触发一次复盘）；developer 级，
        缺省开启；读经队列 GET 响应 autoReviewEnabled，写成功 { ok, autoReviewEnabled }（设计 §2.6） */
    setAutoReview: (projectId, enabled) =>
      req('PUT', '/projects/' + projectId + '/requirement-queue/auto-review-settings', { enabled }),
    /* ---------- 周期优化：依赖图谱保鲜 + 热点文件拆分（2026-12-17 两设计文档） ---------- */
    /** 依赖保鲜配置（默认关闭 opt-in；保存即生效无需重启）；手动触发不受开关影响 */
    getDepRefreshSettings: projectId => req('GET', '/projects/' + projectId + '/dep-refresh-settings'),
    setDepRefreshSettings: (projectId, body) => req('PUT', '/projects/' + projectId + '/dep-refresh-settings', body),
    triggerDepRefresh: projectId => req('POST', '/projects/' + projectId + '/dep-refresh'),
    /** 热点拆分：配置 / 手动扫描 / 计划列表与详情 / 批准（独占执行）/ 驳回 / 中止并恢复 */
    getRefactorSettings: projectId => req('GET', '/projects/' + projectId + '/refactor-settings'),
    setRefactorSettings: (projectId, body) => req('PUT', '/projects/' + projectId + '/refactor-settings', body),
    triggerRefactorScan: projectId => req('POST', '/projects/' + projectId + '/refactor-scan'),
    listRefactorPlans: projectId => req('GET', '/projects/' + projectId + '/refactor-plans'),
    getRefactorPlan: planId => req('GET', '/refactor-plans/' + planId),
    approveRefactorPlan: (planId, teamId) => req('POST', '/refactor-plans/' + planId + '/approve', teamId ? { teamId } : {}),
    rejectRefactorPlan: (planId, note) => req('POST', '/refactor-plans/' + planId + '/reject', note ? { note } : {}),
    abortRefactorPlan: (planId, reason) => req('POST', '/refactor-plans/' + planId + '/abort', reason ? { reason } : {}),
    /* ---------- 项目代码索引（依赖分析的数据基础） ---------- */
    /** 状态：{ available, state: empty|syncing|ready|error, indexedAt, fileCount, nodeCount, repos:[…], progress } */
    getCodeIndex: projectId => req('GET', '/projects/' + projectId + '/code-index'),
    /** 立即更新：202 异步返回，进度经 getCodeIndex 轮询 */
    syncCodeIndex: projectId => req('POST', '/projects/' + projectId + '/code-index/sync'),
    /** 分析范围：repos = [{ provider, repoId, enabled?, branch? }]（branch 为空 = 跟随平台默认分支） */
    setCodeIndexRepos: (projectId, repos) => req('PUT', '/projects/' + projectId + '/code-index/repos', { repos }),
    /** 需求涉及的代码库定位（创建需求弹窗环境描述用）：body = { title, description, refresh? }（纯文本）；
     *  返回 { available, indexing, narrowed, allInvolved, reason, indexedAt, stale, termCount, totalRepoCount,
     *  repos:[{provider,repoId,name,webUrl,tier,score,fileCount,topFiles}], excluded:[{name}] }；
     *  opts 透传 { signal, timeoutMs }（定位失败不以 HTTP 错误表达） */
    analyzeRepoFootprint: (projectId, body, opts) => req('POST', '/projects/' + projectId + '/code-index/repo-footprint', body, opts),
    /* ---------- REQ-2026-1701：仓库默认分支（设计 §3.1/§3.2，与后端 routes/repo-settings.ts 同名契约） ---------- */
    /** 分支全量列表（实时分页拉满，manager）：{ ok, branches:[{name,commit,msg}], truncated }；
     *  provider = 实例名，repoId 带系统前缀（cd-/gl-/ca-，与列表 r.id 同口径）；truncated=true 表示达 1000 条上限 */
    getRepoBranches: (projectId, provider, repoId) => req('GET', '/projects/' + projectId + '/repos/branches' + qs({ provider, repoId })),
    /** 设置默认分支（真实修改源平台，manager）：payload = { provider, repoId, branch }；
     *  成功 { ok, defaultBranch, repo, syncError }——repo 为刷新后快照条目（可能 null），
     *  syncError 非空 = 快照全量刷新失败（已定向校正，新值不回退） */
    setRepoDefaultBranch: (projectId, payload) => req('PUT', '/projects/' + projectId + '/repos/default-branch', payload),
    /* ---------- REQ-2026-1657：代码知识库增量同步（设计 §6/§7，与后端 routes/kb-sync.ts 同名契约） ---------- */
    /** 状态（viewer）：{ ok, projectId, enabled, channel, targetKb:{kind,kbId,name}, repos:[{provider,repoId,name,
     *  state,targetSha,lastSuccessSha,lastSuccessAt,lastAttemptAt,counts,lastError,attempts,nextRetryAt,disabledReason}], updatedAt } */
    getKbSync: projectId => req('GET', '/projects/' + projectId + '/kb-sync'),
    /** 立即同步（developer）：202 异步返回 + 同构 DTO，进度经 getKbSync 轮询；无可同步仓库 → 422 */
    triggerKbSync: projectId => req('POST', '/projects/' + projectId + '/kb-sync/trigger'),
    /** 失败重试（developer）：仅对 failed 仓库重置 attempts 并入队，202 + DTO；无失败任务 → 422 */
    retryKbSync: projectId => req('POST', '/projects/' + projectId + '/kb-sync/retry'),
    /** 开关与通道（manager；channel=agentcore 或携带 kbId 额外要求平台管理员）：{ enabled?, channel?, kbId? }；
     *  关闭 = 停止后续同步，已发布资料全部保留（不退役/不删除） */
    setKbSyncSettings: (projectId, body) => req('PUT', '/projects/' + projectId + '/kb-sync/settings', body),
    /** 隔离样本检索（viewer，QA 验证用）：{ query, topK? } → { ok, hits:[{assetId,assetName,content,score}], total }；
     *  仅 channel=sample 可用，否则 422 */
    searchKbSyncSample: (projectId, body) => req('POST', '/projects/' + projectId + '/kb-sync/sample-search', body),
    /* ---------- 代码图谱（一个代码库一张图谱；repoId = 代码库 id，如 cd-123） ---------- */
    /** 文件依赖图的某一层：dir 为代码库内目录（空 = 根目录），返回 children / edges / external */
    codeGraphFiles: (projectId, repoId, dir) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/file-graph' + qs({ dir })),
    /** 某文件内的符号（函数、类、接口等） */
    codeGraphSymbols: (projectId, repoId, path) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/file-symbols' + qs({ path })),
    /** 调用关系图：node 为符号 id，depth 1–3，direction = both | callers | callees */
    codeGraphCalls: (projectId, repoId, nodeId, depth, direction) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/call-graph' + qs({ node: nodeId, depth, direction })),
    /** 类关系图：继承与实现 */
    codeGraphTypes: (projectId, repoId, nodeId) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/type-graph' + qs({ node: nodeId })),
    /** 在本代码库内按名称搜索符号 */
    codeGraphSearch: (projectId, repoId, q) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/search' + qs({ q })),
    /** 符号源码（过长时截断） */
    codeGraphNodeSource: (projectId, repoId, nodeId) =>
      req('GET', '/projects/' + projectId + '/code-graph/repos/' + encodeURIComponent(repoId) + '/nodes/' + encodeURIComponent(nodeId) + '/source'),
    /* ---------- 云资源导入（项目详情 · 云资源 TAB） ---------- */
    listCloudResources: projectId => req('GET', '/projects/' + projectId + '/cloud-resources'),
    cloudWizardRegions: projectId => req('POST', '/projects/' + projectId + '/cloud-resources/wizard/regions'),
    cloudWizardInstances: (projectId, type, region) => req('POST', '/projects/' + projectId + '/cloud-resources/wizard/instances', { type, region }),
    importCloudResource: (projectId, payload) => req('POST', '/projects/' + projectId + '/cloud-resources/import', payload),
    removeCloudResource: (projectId, resourceId) => req('DELETE', '/projects/' + projectId + '/cloud-resources/' + encodeURIComponent(resourceId)),
    /* release/baseline-trim（2026-12-28）：访问信息（app-access）与流程编排（workflow-definitions/
       routing-rules/workflow-solo-agents/workflow-instances/workflow-decisions/workflow-metrics）
       前端封装随功能基线裁剪删除；后端接口保留（存量数据与内部链路兼容） */
    /** 批量下发单次编排提交（REQ-2026-1733 替代浏览器逐条循环）：
        POST /projects/:pid/requirements/batch-send，body = { requirementIds:[…] }（≤50，前端同口径预检）；
        服务端事务性入队 + 幂等（同批次不产生重复队列条目）；返回 { ok, batchId?, results:[{ requirementId,
        status:'sent'|'queued'|'queueFailed'|'duplicate'|'failure', detail?, entry? }] }（逐条原因聚合展示） */
    batchSendRequirements: (projectId, body) => req('POST', '/projects/' + projectId + '/requirements/batch-send', body),
    /** REQ-2026-1761：批量下发「确认前」只读就绪预检（零副作用，设计 docs/design/2026-12-27-req-2026-1761/design.md §2）：
        POST /projects/:pid/requirements/batch-precheck，body = { requirementIds:[…]（≤50）, teamId? }（与 batch-send 同口径）；
        opts 透传 { timeoutMs }（FE 8s 超时降级「信息不足」，不阻断原确认流程）。
        返回 { ok, projectId, requestTeamId, teamId, teamName, teamResolution, snapshotAt, queue, summary, reasons, items }
        （四类分类 + 六项检查 + 原因码 + 前置链接 + 队列快照时间）。预检结果不作为放行凭证——提交仍由服务端逐条复核。
        路径以 /projects 开头，不命中上方 /requirements 前缀写后失效钩子（只读语义，不作废列表快照） */
    batchPrecheck: (projectId, body, opts) => req('POST', '/projects/' + projectId + '/requirements/batch-precheck', body, opts),
    /* ---------- REQ-2026-1759：执行批次对比（契约 docs/design/2026-12-27-req-2026-1759-batch-compare.md §4.1/§5.6） ---------- */
    /** 批量聚合（POST 仅为承载大 code 数组，服务端零写入）：body { a, b, team?, since?, until? }
        → { ok, generatedAt, filters, smallSampleThreshold, groups:{a,b}, notes }；
        越权/不存在需求服务端静默过滤，仅回传 filteredCount；429 限流/400 参数错中文 detail 经 req 透传 */
    batchCompare: body => req('POST', '/requirements/batch-compare', body),
    /** 脱敏 CSV 导出（请求体与聚合完全相同，同源计算产物）：{ blob, filename }——reqBlob 既有 Bearer
        二进制通道（REQ-2026-1693 先例）；公式注入转义/BOM/CRLF 全部服务端完成，前端仅触发保存 */
    batchCompareExport: body => reqBlob('POST', '/requirements/batch-compare/export', body),
    /* release/baseline-trim：产线效能（efficiency summaries/analysis/evaluate）前端封装随功能删除 */
  };
})();
