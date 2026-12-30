import { createHash } from 'node:crypto';
import { projectOverview } from './project-overview-service';
import type { searchProjectCode } from './code-graph-service';

type Row = Record<string, unknown>;
export type ReadDb = (sql: string, params?: unknown[]) => Promise<Row[]>;
export interface ProjectContext {
  projectId: number;
  teamId: string;
  bindingId: string;
  requestId: string;
}

// 工作空间内同一 Team 有多项目归属时，拒绝使用静态凭证。
const exclusive = `NOT EXISTS (SELECT 1 FROM project_agent_team other
  WHERE other.workspace_id=t.workspace_id AND other.team_id=t.team_id
    AND other.project_id<>t.project_id)`;

export function digest(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

// 由凭证分发端传入摘要，轮换原子替换；不持久化明文。
export async function rotate(db: ReadDb, bindingId: string, hash: string, ttl: number) {
  if (!/^[a-f0-9]{64}$/.test(hash) || !Number.isInteger(ttl) || ttl < 1 || ttl > 604800)
    throw new Error('授权参数无效');
  const rows = await db(
    `INSERT INTO agent_read_grant
    (binding_id,project_id,team_id,workspace_id,instance,digest,expires_at)
    SELECT t.id,t.project_id,t.team_id,t.workspace_id,t.instance,$2,now()+$3::int*interval '1 second'
    FROM project_agent_team t WHERE t.id=$1 AND ${exclusive}
    ON CONFLICT(binding_id) DO UPDATE SET digest=excluded.digest,expires_at=excluded.expires_at,
    project_id=excluded.project_id,team_id=excluded.team_id,workspace_id=excluded.workspace_id,
    instance=excluded.instance,updated_at=now() RETURNING expires_at`,
    [bindingId, hash, ttl],
  );
  if (!rows.length) throw new Error('绑定不存在或团队跨项目');
  return rows[0];
}

export async function revoke(db: ReadDb, bindingId: string) {
  await db('DELETE FROM agent_read_grant WHERE binding_id=$1', [bindingId]);
}

export async function authenticate(
  db: ReadDb,
  auth: string,
  requestId: string,
): Promise<ProjectContext | null> {
  const match = /^Bearer ([A-Za-z0-9_-]{43,128})$/.exec(auth);
  if (!match) return null;
  const [row] = await db(
    `SELECT t.id,t.project_id,t.team_id FROM agent_read_grant g
    JOIN project_agent_team t ON g.binding_id=t.id AND g.project_id=t.project_id
    AND g.team_id=t.team_id AND g.workspace_id=t.workspace_id AND g.instance=t.instance
    WHERE g.digest=$1 AND g.expires_at>now() AND ${exclusive}`,
    [digest(match[1])],
  );
  return row
    ? { projectId: Number(row.project_id), teamId: String(row.team_id), bindingId: String(row.id), requestId }
    : null;
}

export const actions = [
  'project/overview',
  'project/resources',
  'task/list',
  'task/get',
  'task/context',
  'task/history',
  'knowledge/search',
  'delivery/status',
  'observe/review',
  'task/inflight',
  'task/executions',
  'task/search',
  'project/teams',
  'project/access',
  'code/search',
] as const;
export type Action = (typeof actions)[number];

export async function readProject(
  db: ReadDb,
  search: typeof searchProjectCode,
  ctx: ProjectContext,
  action: Action,
  q: string,
  limit: number,
) {
  const id = ctx.projectId;
  const list = (sql: string, params: unknown[] = []) => db(sql, [id, ...params]);
  switch (action) {
    case 'project/overview': {
      const [project] = await list(
        'SELECT id,code,name,owner,description,business_context FROM project WHERE id=$1',
      );
      if (!project) return null;
      const data = await projectOverview(project, async ({ sql }) => ({ rows: await db(sql) }));
      return data;
    }
    case 'project/access': {
      const [access] = await list(
        `SELECT p.code,t.team_name,g.expires_at FROM agent_read_grant g
        JOIN project_agent_team t ON t.id=g.binding_id JOIN project p ON p.id=t.project_id
        WHERE t.project_id=$1 AND t.id=$2 AND g.expires_at>now()`,
        [ctx.bindingId],
      );
      return access ?? null;
    }
    case 'project/teams':
      return list(
        'SELECT team_name,verified_at FROM project_agent_team WHERE project_id=$1 ORDER BY id LIMIT $2',
        [limit],
      );
    case 'task/inflight':
    case 'task/search': {
      // 同一次查询返回总量和有界列表，空集单独处理。
      const rows =
        action === 'task/inflight'
          ? await list(
              `SELECT code,title,status,count(*) OVER()::int AS total FROM requirement
          WHERE project_id=$1 AND status IN ('review','sent','designing','dev','test','deploy')
          ORDER BY id DESC LIMIT $2`,
              [limit],
            )
          : await list(
              `SELECT code,title,status,count(*) OVER()::int AS total FROM requirement
          WHERE project_id=$1 AND strpos(lower(code||' '||title),lower($2))>0
          ORDER BY id DESC LIMIT $3`,
              [q, limit],
            );
      const total = Number(rows[0]?.total ?? 0);
      return {
        total,
        truncated: total > rows.length,
        items: rows.map(({ code, title, status }) => ({ code, title, status })),
      };
    }
    case 'project/resources':
      return list('SELECT kind,provider FROM project_source WHERE project_id=$1 ORDER BY kind');
    case 'task/list':
      return list(
        'SELECT code,title,status,priority FROM requirement WHERE project_id=$1 ORDER BY id DESC LIMIT $2',
        [limit],
      );
    case 'knowledge/search':
      return list(
        `SELECT req_code,title,origin,outcome FROM project_knowledge WHERE project_id=$1
        AND strpos(lower(title||' '||outcome),lower($2))>0 ORDER BY id DESC LIMIT $3`,
        [q, limit],
      );
    case 'delivery/status':
      return list(
        `SELECT req_code,title,outcome,created_at FROM project_knowledge
        WHERE project_id=$1 AND origin='delivery' ORDER BY id DESC LIMIT $2`,
        [limit],
      );
    case 'code/search': {
      const result = await search(id, q, limit);
      return result.available ? result : { available: false };
    }
  }
  const [task] = await list(
    `SELECT id,code,title,status,priority,description,acceptance FROM requirement
    WHERE project_id=$1 AND code=$2`,
    [q],
  );
  if (!task) return null;
  const { id: taskId, ...details } = task;
  if (action === 'task/get') return details;
  if (action === 'task/executions') {
    const rows = await list(
      `SELECT channel,team_name,attempt,sent_at,finished_at,outcome,count(*) OVER()::int AS total
      FROM requirement_execution WHERE project_id=$1 AND requirement_id=$2 ORDER BY id DESC LIMIT $3`,
      [taskId, limit],
    );
    const total = Number(rows[0]?.total ?? 0);
    return { total, truncated: total > rows.length, items: rows.map(({ total: _, ...item }) => item) };
  }
  if (action === 'observe/review')
    return list(
      `SELECT status,created_at,updated_at,jsonb_array_length(findings) AS findings_count
      FROM agent_review WHERE project_id=$1 AND requirement_id=$2 ORDER BY id DESC LIMIT $3`,
      [taskId, limit],
    );
  const history = await list(
    `SELECT round_no,channel,status,scope,started_at,finished_at FROM requirement_execution_round
    WHERE project_id=$1 AND requirement_id=$2 ORDER BY round_no DESC LIMIT $3`,
    [taskId, limit],
  );
  if (action === 'task/history') return history;
  const knowledge = await list(
    `SELECT title,outcome FROM project_knowledge WHERE project_id=$1 AND req_code=$2 ORDER BY id DESC LIMIT $3`,
    [q, limit],
  );
  return { task: details, history, knowledge };
}
