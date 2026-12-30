// 本机安装测试专用。仅允许读取安装器及按摘要寻址的镜像文件。
const fs = require('node:fs');
require('node:http').createServer((req, res) => {
  if (!['GET', 'HEAD'].includes(req.method)) return res.writeHead(405).end();
  if (req.url === '/v2/' || req.url === '/v2') {
    return res.writeHead(200, {'Docker-Distribution-Api-Version':'registry/2.0'}).end();
  }
  let path;
  const match = req.url.match(/^\/v2\/lightout\/preview\/(blobs|manifests)\/sha256:([0-9a-f]{64})$/);
  if (match) path = '/blobs/' + match[2];
  else if (['/lightout.pyz', '/lightout.pyz.sha256'].includes(req.url)) path = req.url;
  if (!path || !fs.existsSync(path)) return res.writeHead(404).end();
  const headers = {'Content-Type':'application/octet-stream', 'Content-Length':fs.statSync(path).size};
  if (match) {
    headers['Docker-Content-Digest'] = 'sha256:' + match[2];
    if (match[1] === 'manifests') {
      if (headers['Content-Length'] > 1048576) return res.writeHead(404).end();
      try { headers['Content-Type'] = JSON.parse(fs.readFileSync(path)).mediaType || 'application/json'; }
      catch { return res.writeHead(404).end(); }
    }
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(path).on('error', () => res.destroy()).pipe(res);
}).listen(5000);
