// 只读 MCP 和项目 API 共用同一组统计口径。调用方负责解析已授权的项目。
type Row = Record<string, unknown>;
type Reader = (args: { sql: string; maxRows?: number }) => Promise<{ rows: Row[] }>;
export async function projectOverview(project: Row, read: Reader) {
  const pid = Number(project.id);
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('项目编号无效');
  const [profile, inflight, deps, recent] = await Promise.all([
    read({
      sql: `SELECT summary_md, llm_status, wiki_maturity, wiki_generated, generated_at FROM project_profile WHERE project_id = ${pid}`,
      maxRows: 1,
    }),
    read({
      sql: `SELECT code, title, status FROM requirement WHERE project_id = ${pid} AND status IN ('review','sent','designing','dev','test','deploy') ORDER BY id DESC LIMIT 20`,
    }),
    read({
      sql: `SELECT er.code AS req_code, dr.code AS dep_code, d.reason_kind, d.state FROM requirement_dependency_edge d JOIN requirement er ON er.id = d.requirement_id JOIN requirement dr ON dr.id = d.depends_on_requirement_id WHERE er.project_id = d.project_id AND dr.project_id = d.project_id AND d.project_id = ${pid} ORDER BY d.id DESC LIMIT 50`,
    }),
    read({
      sql: `SELECT req_code, title, origin, outcome, created_at FROM project_knowledge WHERE project_id = ${pid} ORDER BY id DESC LIMIT 10`,
    }),
  ]);
  const p = profile.rows[0];
  return {
    success: true,
    project: {
      name: project.name,
      code: project.code,
      owner: project.owner,
      description: project.description,
      businessContext: project.business_context,
    },
    profile: p
      ? {
          summary: p.summary_md,
          llmStatus: p.llm_status,
          wikiMaturity: p.wiki_maturity,
          wikiGenerated: p.wiki_generated,
          generatedAt: p.generated_at,
        }
      : null,
    inflightRequirements: inflight.rows,
    dependencyEdges: deps.rows,
    recentDeliveries: recent.rows,
  };
}
