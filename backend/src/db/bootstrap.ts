import pg from 'pg';
import { config } from '../config';

/**
 * 数据库幂等引导（HD-READY-001 契约 D）：目标库（如 RDS 上的 heideng）可能尚未预建。
 * 流程：先直连目标库探测 → 库不存在（3D000）时连 postgres 维护库 CREATE DATABASE
 * → 并发竞态（42P04）视为已存在。CREATE DATABASE 不能在事务块内执行，用独立 Client 单语句 autocommit。
 * 权限不足（42501）或其他错误原样上抛：启动失败并打印可诊断日志，由执行者如实上报阻塞，不得吞错继续。
 */
export async function bootstrapDatabase(): Promise<void> {
  // 1) 直连目标库探测：可达即库已存在，跳过建库（此路径不需要 CREATEDB 权限）
  const probe = new pg.Client({ ...config.db, connectionTimeoutMillis: 10_000 });
  try {
    await probe.connect();
    await probe.query('SELECT 1');
    // 新部署入口必须绑定专库，防止指错库后执行迁移或重置其他实例的管理员。
    const installId = process.env.HD_INSTALLATION_ID;
    if (installId) await bindInstallation(probe, installId);
    return;
  } catch (e) {
    const code = (e as { code?: string }).code;
    // 仅「库不存在」继续走建库；密码错（28P01）/网络不可达等一律原样上抛
    if (code !== '3D000' || process.env.HD_INSTALLATION_ID) throw e;
  } finally {
    await probe.end().catch(() => undefined);
  }

  // 2) 库不存在：以同一连接参数连 postgres 维护库幂等建库
  const client = new pg.Client({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    database: 'postgres', // 维护库（RDS 默认存在）
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    // 库名取自配置（env DB_NAME），标识符双引号转义防注入；不带 TEMPLATE/ENCODING 参数（继承维护库默认，RDS 兼容）
    await client.query(`CREATE DATABASE "${config.db.database.replace(/"/g, '""')}"`);
    console.log(`[bootstrap] 目标数据库 ${config.db.database} 不存在，已经由维护库 postgres 创建`);
  } catch (e) {
    const code = (e as { code?: string }).code;
    if (code === '42P04') {
      // duplicate_database：并发部署/重启竞态下已被他人创建，视为成功
      console.log(`[bootstrap] 目标数据库 ${config.db.database} 已存在（并发创建竞态），继续启动`);
      return;
    }
    if (code === '42501') {
      console.error(`[bootstrap] 账号 ${config.db.user} 缺少 CREATEDB 权限（42501），无法创建数据库 ${config.db.database}：请人工在 RDS 预建该库后重试，或为账号授予 CREATEDB`);
    }
    throw e;
  } finally {
    await client.end().catch(() => undefined);
  }
}
// 并行启动时串行检查归属。首次只接收空库，重试与恢复要求保留原安装标识。
async function bindInstallation(client: pg.Client, id: string): Promise<void> {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('HD_INSTALLATION_ID 格式错误');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('lightout.installation'))");
    const { rows } = await client.query(`SELECT to_regclass('public.hd_installation') AS marker,
      EXISTS(SELECT 1 FROM pg_tables WHERE schemaname NOT IN ('information_schema','pg_catalog')
        AND schemaname NOT LIKE 'pg_%') AS occupied`);
    if (!rows[0].marker) {
      if (rows[0].occupied) throw new Error('目标库包含未绑定的表。请使用专用空库，勿覆盖既有部署');
      await client.query('CREATE TABLE public.hd_installation (id text PRIMARY KEY)');
      await client.query('INSERT INTO public.hd_installation(id) VALUES ($1)', [id]);
    } else {
      const result = await client.query('SELECT id FROM public.hd_installation');
      if (result.rows.length !== 1 || result.rows[0].id !== id)
        throw new Error('安装标识与数据库不匹配，请恢复原安装配置和主密钥');
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw e;
  }
}
