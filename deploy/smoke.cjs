// 在应用容器内执行，口令和会话均不经过 CLI 参数或日志。
const base = 'http://127.0.0.1:8080';
async function request(path, opts = {}) {
  const r = await fetch(base + path, { ...opts, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw Error(path + ' HTTP ' + r.status);
  return r;
}
async function check() {
  const page = await (await request('/')).text();
  if (!page.includes('hd-asset-manifest')) throw Error('首页缺少资源清单');
  await request('/assets/js/app.js');
  await request('/healthz');
  if ((await (await request('/api/health')).json()).db !== 'up') throw Error('数据库未就绪');
  const { token } = await (await request('/api/auth/login', {
    method: 'POST', headers: {'content-type':'application/json'},
    body: JSON.stringify({username:'admin',password:process.env.ADMIN_PASSWORD})
  })).json();
  if (!token) throw Error('未获取会话');
  const headers = {authorization:'Bearer ' + token};
  try {
    const {user} = await (await request('/api/auth/me', {headers})).json();
    if (user?.username !== 'admin') throw Error('管理员身份验证失败');
    await request('/api/projects', {headers});
  } finally {
    await request('/api/auth/logout', {method:'POST',headers});
  }
  console.log('验证通过 · 首页、静态资源、数据库、管理员登录、产线列表、退出');
}
check().catch(e=>{ console.error('验证失败',e.message);process.exitCode=1; });
