// 在应用镜像里用相同的驱动、网络和 TLS 配置检查。探测 DDL 始终回滚。
const { Client } = require('/app/backend/node_modules/pg');
const { randomBytes } = require('node:crypto');
const env = process.env;
const client = new Client({
  host: env.DB_HOST, port: Number(env.DB_PORT), database: env.DB_NAME,
  user: env.DB_USER, password: env.DB_PASSWORD,
  connectionTimeoutMillis: 10000, statement_timeout: 10000, query_timeout: 15000,
});

async function probe() {
  await client.connect();
  try {
    await client.query('BEGIN');
    const { rows: [info] } = await client.query(`
      SELECT current_schema() AS schema, to_regclass('public.hd_installation') AS marker,
        EXISTS(SELECT 1 FROM pg_tables WHERE schemaname NOT IN ('information_schema','pg_catalog')
          AND schemaname NOT LIKE 'pg_%') AS occupied`);
    if (info.schema !== 'public') throw Error('schema');
    if (info.marker) {
      const { rows } = await client.query('SELECT id FROM public.hd_installation');
      if (rows.length !== 1 || rows[0].id !== env.HD_INSTALLATION_ID) throw Error('foreign');
    } else if (info.occupied) {
      throw Error('foreign');
    }
    const table = 'public.lightout_check_' + randomBytes(12).toString('hex');
    await client.query('CREATE TABLE ' + table + ' (id serial PRIMARY KEY)');
    await client.query('INSERT INTO ' + table + ' DEFAULT VALUES');
    await client.query('ROLLBACK');
    console.log(info.marker ? 'bound' : 'empty');
  } finally {
    await client.end();
  }
}

probe().catch(err => {
  const code = err.code || '';
  let reason = '请检查内网地址、端口、白名单和网络连通性';
  if (err.message === 'foreign') reason = '目标库有其他数据或安装标识不匹配，请使用专用空库或本实例的完整备份';
  else if (err.message === 'schema' || code === '42501') reason = '请检查 public 默认模式和账号的建表、建索引与读写权限';
  else if (code === '3D000') reason = '请预先创建指定数据库';
  else if (code === '28P01') reason = '账号或密码错误';
  else if (code === '28000') reason = '请检查数据库账号、白名单和 SSL 要求';
  else if (/CERT|TLS|SSL|SELF_SIGNED|ISSUER/i.test(code + err.message)) reason = '请检查 SSL 是否开启、CA 证书和证书对应的域名';
  console.error('外部 PostgreSQL 检查失败，' + reason);
  process.exitCode = 1;
});
