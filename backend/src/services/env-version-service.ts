import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';

/** REQ-2026-1528：双环境版本核验（设计 docs/design/2026-12-15-req-2026-1528-cicd-run-locate-and-station-views.md §4.3）。
 *  部署视角「环境、版本核验入口」的数据源：自身环境 /version 同源数据 + 对端环境经集群内 Service DNS
 *  best-effort 拉取。恒降级不抛错（peer 失败不是错误，不阻断 self）；零写入；对端 /version 为公共端点，
 *  请求不携带任何凭证；响应仅版本/环境元数据。成功运行 ≠ 已上线：本端点只提供人工对照参照，不做自动关联判定。 */

export interface EnvVersionInfo {
  service: string;
  version: string;
  commitSha: string;
  env: string;
  region: string;
}

export interface EnvVersionsResult {
  self: EnvVersionInfo;
  peer: {
    /** 对端环境名（按自身 DEPLOY_ENV 推导）；自身环境未知时 null（本地开发，无对端） */
    env: 'integration' | 'verification' | null;
    reachable: boolean;
    version: EnvVersionInfo | null;
    /** 不可达/降级的中文原因；可达时 null */
    detail: string | null;
  };
}

/** 与 /version 共享的版本读取函数（同源同口径，/version 响应体契约逐字不变）：
 *  backend/package.json version + COMMIT_SHA（流水线 --build-arg 注入）+ manifests 注入的
 *  DEPLOY_ENV/DEPLOY_REGION，trim 缺省回落 unknown（绝不猜测环境名）。 */
export async function readSelfVersion(): Promise<EnvVersionInfo> {
  // dist/services/env-version-service.js 向上两级即 backend/package.json（镜像内同样存在），无需开启 resolveJsonModule
  const pkg = JSON.parse(await readFile(resolve(__dirname, '../../package.json'), 'utf8')) as { version?: string };
  return {
    service: 'lightout-dashboard',
    version: pkg.version ?? 'unknown',
    commitSha: process.env.COMMIT_SHA || 'unknown',
    env: process.env.DEPLOY_ENV?.trim() || 'unknown',
    region: process.env.DEPLOY_REGION?.trim() || 'unknown',
  };
}

/** 对端 URL 常量映射（两固定环境，AGENTS.md 部署协调约定）：Service 名 heideng-api、端口 8080、
 *  路径前缀 /heideng 均为两环境 manifests 字面量事实（manifests/service.yaml、manifests/verify/service.yaml、
 *  两侧 deployment BASE_PATH:"/heideng"）；前缀/服务名变更时须同步本表（设计 §8 风险注明）。
 *  服务端常量、无用户输入拼接，无 SSRF 面。 */
const PEER_OF: Record<string, { env: 'integration' | 'verification'; url: string }> = {
  integration: { env: 'verification', url: 'http://heideng-api.heideng-verify.svc.cluster.local:8080/heideng/version' },
  verification: { env: 'integration', url: 'http://heideng-api.heideng.svc.cluster.local:8080/heideng/version' },
};

/** 自身 + 对端环境版本（恒成功返回；peer best-effort：DNS 失败/超时/非 200/ok!==true/解析失败
 *  一律 reachable:false + version:null + 中文原因，不抛错、不阻断 self）。 */
export async function getEnvVersions(): Promise<EnvVersionsResult> {
  const self = await readSelfVersion();
  const peerDef = PEER_OF[self.env];
  if (!peerDef) {
    // 其它/unknown（本地开发）：不发请求，如实降级
    return { self, peer: { env: null, reachable: false, version: null, detail: '当前环境未知，无对端环境' } };
  }
  try {
    // 对端 /version 公共端点：不带 Authorization；4s 超时上限（设计 §4.3），不拖累页面
    const res = await fetch(peerDef.url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) {
      return { self, peer: { env: peerDef.env, reachable: false, version: null, detail: `对端环境返回 HTTP ${res.status}` } };
    }
    const body = await res.json() as { ok?: unknown; service?: unknown; version?: unknown; commitSha?: unknown; env?: unknown; region?: unknown } | null;
    if (!body || body.ok !== true || typeof body.version !== 'string') {
      return { self, peer: { env: peerDef.env, reachable: false, version: null, detail: '对端环境响应无效（ok!==true 或缺版本字段）' } };
    }
    return {
      self,
      peer: {
        env: peerDef.env,
        reachable: true,
        version: {
          service: typeof body.service === 'string' ? body.service : 'lightout-dashboard',
          version: body.version,
          commitSha: typeof body.commitSha === 'string' ? body.commitSha : 'unknown',
          env: typeof body.env === 'string' ? body.env : peerDef.env,
          region: typeof body.region === 'string' ? body.region : 'unknown',
        },
        detail: null,
      },
    };
  } catch (e) {
    const name = e instanceof Error ? e.name : '';
    const msg = e instanceof Error ? e.message : String(e);
    const detail = name === 'TimeoutError' || name === 'AbortError'
      ? '对端环境拉取超时（4s）'
      : `对端环境拉取失败：${msg}`;
    return { self, peer: { env: peerDef.env, reachable: false, version: null, detail } };
  }
}