import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { AdapterError } from '../domain/ports';

/**
 * 代码库源码同步（git）：把项目绑定的代码库以浅克隆拉取到代码图谱工作区，之后按远端最新提交增量更新。
 * 凭证只经 GIT_ASKPASS（HTTPS）或临时私钥文件 + SSH_ASKPASS（SSH）从内存读取——
 * 令牌/私钥不出现在命令行参数、克隆地址与错误信息里。
 */

/** kind 缺省 https（存量 GitLab/Codeup 行为逐字不变）；ssh 时使用 privateKey/passphrase */
export interface GitAuth {
  kind?: 'https' | 'ssh';
  username?: string;
  password?: string;
  privateKey?: string;
  passphrase?: string;
}

interface RunOptions {
  cwd: string; auth?: GitAuth; askpass?: string; timeoutMs: number;
  /** REQ-2026-1705（additive，仅诊断/验证路径）：置 GIT_TRACE_PACKET=1 并从报文判定实际 Git 协议版本；
   *  trace 原文解析后即丢弃（不进用户消息、不落常规日志），业务克隆不开 trace */
  tracePacket?: boolean;
}

const MAX_DETAIL = 400;

/** REQ-2026-1705：最近一次 tracePacket 诊断调用判定出的 Git 协议版本（2/1；未判定为 null）。
 *  仅在 tracePacket:true 的调用后更新，供验证路径读取（AC5）。 */
let lastTraceProtocol: number | null = null;
export function lastGitProtocolVersion(): number | null {
  return lastTraceProtocol;
}

/** 在工作区根目录生成 git 凭证辅助脚本（位于各项目索引目录之外，不进入代码索引） */
export function ensureAskpassScript(workspaceDir: string): string {
  const file = resolve(workspaceDir, '.askpass.sh');
  if (!existsSync(file)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '#!/bin/sh\ncase "$1" in *sername*) echo "$HD_GIT_USER";; *) echo "$HD_GIT_PASSWORD";; esac\n', { mode: 0o700 });
  }
  return file;
}

/** REQ-2026-1705：git 错误分类（设计契约 §7.3）。既有已映射中文文案逐字保留；
 *  新增 GIT_SSL/GIT_DNS/GIT_TIMEOUT_NET 类；兜底不再拼接 stderr 原文（改前原文外泄点），
 *  原始 stderr 经脱敏后仅入后台日志。返回 {code, message}：code 入 AdapterError.code 与日志。
 *  导出仅供测试直接断言分类结果（stderr 样本来自线上日志，不依赖本机 git 的报错措辞）。 */
export function classifyGitError(err: Error & { stderr?: string; killed?: boolean }, action: string): { code: string; message: string } {
  const stderr = String(err.stderr || '');
  if (err.killed) return { code: 'GIT_TIMEOUT', message: `${action}超时` };
  if (/Permission denied \(publickey|no supported authentication methods/i.test(stderr)) {
    return { code: 'GIT_SSH_AUTH', message: `${action}失败：SSH 密钥认证失败（请确认私钥正确且对应公钥已添加到代码平台）` };
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(stderr)) {
    return { code: 'GIT_SSH_HOSTKEY', message: `${action}失败：SSH 主机密钥校验不通过（请确认代码平台主机未被篡改）` };
  }
  if (/Enter passphrase|Load key .*bad permissions/i.test(stderr)) return { code: 'GIT_SSH_PASSPHRASE', message: `${action}失败：SSH 私钥不可用（请检查私钥口令/格式）` };
  if (/401|Authentication failed|could not read Username/i.test(stderr)) return { code: 'GIT_AUTH', message: `${action}失败：认证失败（请检查代码平台令牌是否有效）` };
  if (/403|forbidden/i.test(stderr)) return { code: 'GIT_FORBIDDEN', message: `${action}失败：无权限访问该代码库` };
  if (/not found|does not exist|couldn't find remote ref/i.test(stderr)) return { code: 'GIT_NOT_FOUND', message: `${action}失败：代码库或分支不存在，或无权访问` };
  // 「server certificate verification failed. CAfile: none」：运行环境没有系统信任库时 git 的报错（Debian slim 镜像未装 ca-certificates）
  if (/SSL routines|certificate verify failed|SSL certificate problem|server certificate verification failed|unable to get local issuer certificate/i.test(stderr)) {
    return { code: 'GIT_SSL', message: `${action}失败：HTTPS 证书校验不通过（服务端证书不受信任或已过期）。请在代码平台配置受信任证书，或将企业根证书导入部署环境信任库；若后台日志显示 CAfile: none，说明运行镜像缺少系统 CA 证书，需在镜像中安装` };
  }
  if (/Could not resolve host|Name or service not known/i.test(stderr)) {
    return { code: 'GIT_DNS', message: `${action}失败：域名解析失败，请核对仓库地址与部署环境 DNS` };
  }
  if (/Connection timed out|Failed to connect|Network is unreachable/i.test(stderr)) {
    return { code: 'GIT_TIMEOUT_NET', message: `${action}失败：网络不可达或连接超时，请检查地址端口与白名单` };
  }
  return { code: 'GIT_UNKNOWN', message: `${action}失败：请检查仓库地址、凭证与网络后重试（错误码与脱敏详情见后台日志）` };
}

/** 脱敏（与 gitlab-http.sanitizeGlText 同规则，模块边界独立）：精确替换凭证值、去 URL userinfo、
 *  去凭证头值、截断 MAX_DETAIL 字符 */
function sanitizeGitText(text: string, secrets: string[]): string {
  let out = String(text ?? '');
  for (const s of secrets) {
    if (s) out = out.split(s).join('[REDACTED]');
  }
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1');
  out = out.replace(/(PRIVATE-TOKEN|Authorization)\s*[:=]\s*[^\r\n,;"']+/gi, '$1: [REDACTED]');
  return out.slice(0, MAX_DETAIL);
}

/** 脱敏 git 操作日志：code/phase/origin/脱敏 stderr（仅失败时打，成功路径零噪声） */
function logGitOp(code: string, sub: string, args: string[], opts: RunOptions, stderr: string): void {
  const secrets = [opts.auth?.password, opts.auth?.passphrase].filter((s): s is string => Boolean(s));
  let origin: string | null = null;
  for (const a of args) {
    if (/^https?:\/\//i.test(a)) {
      try { origin = new URL(a).origin; } catch { /* 非法 URL 不记 origin */ }
      break;
    }
  }
  console.error('[git-op] ' + JSON.stringify({
    at: new Date().toISOString(),
    code,
    phase: 'git-' + sub,
    origin,
    stderr: sanitizeGitText(stderr, secrets),
  }));
}

/** 单引号包裹 shell 参数（路径含空格/引号也可安全拼进 GIT_SSH_COMMAND） */
function shellQuote(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

function git(args: string[], opts: RunOptions): Promise<string> {
  const sub = args[0];   // 子命令（协议参数前置后仍按原子命令命名动作/阶段）
  // 不继承宿主的 git 配置与 GIT_* 变量（凭证助手、地址改写等），保证服务端克隆行为可预期
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !/^GIT_/i.test(k)) env[k] = v;
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', LC_ALL: 'C' });
  // REQ-2026-1705（AC5）：仅诊断/验证路径开启报文追踪；trace 原文解析后即丢弃
  if (opts.tracePacket) env.GIT_TRACE_PACKET = '1';
  let sshKeyDir = '';
  if (opts.auth && opts.askpass) {
    if (opts.auth.kind === 'ssh') {
      if (!opts.auth.privateKey) throw new AdapterError('git 源码同步失败：未配置 SSH 私钥');
      // 私钥只落进程内临时目录（0700/0600），命令结束即删；known_hosts 用 accept-new（TOFU）独立存放
      sshKeyDir = mkdtempSync(join(tmpdir(), 'hd-git-ssh-'));
      const keyFile = join(sshKeyDir, 'id_key');
      writeFileSync(keyFile, opts.auth.privateKey.trim() + '\n', { mode: 0o600 });
      const knownHosts = resolve(dirname(opts.askpass), '.ssh-known_hosts');
      env.GIT_SSH_COMMAND = 'ssh -i ' + shellQuote(keyFile)
        + ' -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new'
        + ' -o UserKnownHostsFile=' + shellQuote(knownHosts);
      env.SSH_ASKPASS = opts.askpass;
      env.SSH_ASKPASS_REQUIRE = 'force';
      env.DISPLAY = env.DISPLAY || ':0';
      env.HD_GIT_PASSWORD = opts.auth.passphrase || '';
    } else if (opts.auth.username && opts.auth.password) {
      env.GIT_ASKPASS = opts.askpass;
      env.HD_GIT_USER = opts.auth.username;
      env.HD_GIT_PASSWORD = opts.auth.password;
    }
  }
  const cleanup = () => {
    if (sshKeyDir) rmSync(sshKeyDir, { recursive: true, force: true });
  };
  return new Promise((ok, fail) => {
    // REQ-2026-1705（AC5）：显式钉住 Git Protocol v2 偏好（全部子命令统一前置；对本地命令无副作用）。
    // 旧服务端不支持 v2 时 git 自动协商回落 v0/v1，拉取照常成功；GIT_ASKPASS 凭证机制逐字不变。
    execFile('git', ['-c', 'protocol.version=2', ...args], { cwd: opts.cwd, env, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024, killSignal: 'SIGKILL' },
      (err, stdout, stderr) => {
        cleanup();
        const stderrText = String(stderr || '');
        if (opts.tracePacket) {
          // 从报文首段判定实际协议版本；判定后 trace 原文即丢弃（不进用户消息、不落常规日志）。
          // 仅确有报文行时更新（本地子命令 reset/clean 等无协议报文，不覆盖最近一次网络操作的判定）
          if (/packet:/.test(stderrText)) {
            lastTraceProtocol = /version 2/.test(stderrText) ? 2 : /version 1/.test(stderrText) ? 1 : null;
          }
        }
        if (err) {
          const e = err as Error & { stderr?: string; killed?: boolean };
          e.stderr = stderrText;
          const c = classifyGitError(e, 'git ' + sub);
          logGitOp(c.code, sub, args, opts, stderrText);
          fail(new AdapterError(c.message, c.code));
          return;
        }
        ok(String(stdout));
      });
  });
}

/** 当前提交（空仓库返回空串） */
export async function headSha(cwd: string): Promise<string> {
  const out = await git(['rev-parse', 'HEAD'], { cwd, timeoutMs: 15_000 });
  return out.trim();
}

/** REQ-2026-1603（D6，additive）：轻量远端 HEAD 查询（ls-remote，无需本地克隆）。
 *  复用 git() 封装（GIT_ASKPASS 凭证仅内存、不继承宿主 GIT_* 配置、超时/错误中文归一）；
 *  空输出（分支不存在）或非法提交号抛 AdapterError。 */
export async function lsRemoteHead(url: string, branch: string, opts: RunOptions): Promise<string> {
  const out = await git(['ls-remote', '--heads', url, 'refs/heads/' + branch], opts);
  const sha = (out.split('\n').map(l => l.trim()).filter(Boolean)[0] ?? '').split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new AdapterError(`git ls-remote失败：分支 ${branch} 不存在或未返回有效提交号`);
  }
  return sha;
}

/** 受版本管理的文件数（用于界面展示各仓库规模） */
export async function trackedFileCount(cwd: string): Promise<number> {
  const out = await git(['ls-files'], { cwd, timeoutMs: 60_000 });
  return out.split('\n').filter(Boolean).length;
}

/** REQ-2026-1657（additive）：受版本管理的文件清单（仓库相对路径）。
 *  git ls-files -z：NUL 分隔，避免路径含空格/换行/引号时的歧义；沿用 git() 封装（超时/错误中文归一）。 */
export async function listTrackedFiles(cwd: string): Promise<string[]> {
  const out = await git(['ls-files', '-z'], { cwd, timeoutMs: 60_000 });
  return out.split('\0').filter(Boolean);
}

export function isGitRepo(dir: string): boolean {
  return existsSync(resolve(dir, '.git'));
}

/** 浅克隆（单分支）；branch 为空 = 远端默认分支 */
export async function cloneShallow(url: string, dir: string, branch: string, opts: RunOptions): Promise<void> {
  await mkdirSync(dirname(dir), { recursive: true });
  await git(['clone', '--quiet', '--depth', '1', '--single-branch', '--no-tags',
    ...(branch ? ['--branch', branch] : []), '--', url, dir], opts);
}

/** 拉取远端最新提交并把工作区对齐到该提交；返回对齐后的提交号 */
export async function fetchLatest(dir: string, branch: string, opts: RunOptions): Promise<string> {
  const inRepo: RunOptions = { ...opts, cwd: dir };
  await git(['fetch', '--quiet', '--depth', '1', 'origin', ...(branch ? [branch] : ['HEAD'])], inRepo);
  await git(['reset', '--quiet', '--hard', 'FETCH_HEAD'], inRepo);
  await git(['clean', '-fdxq'], inRepo);
  return await headSha(dir);
}

/** 远端 / 网络 / 凭证类失败（git 错误分类码）：重新克隆也会以同样原因失败，不属于本地仓库损坏的自愈范围 */
const REMOTE_FAILURE_CODES = new Set([
  'GIT_TIMEOUT', 'GIT_TIMEOUT_NET', 'GIT_DNS', 'GIT_SSL', 'GIT_AUTH', 'GIT_FORBIDDEN', 'GIT_NOT_FOUND',
  'GIT_SSH_AUTH', 'GIT_SSH_HOSTKEY', 'GIT_SSH_PASSPHRASE',
]);

/** 重新克隆过程的临时目录与被替换目录的后缀（与目标目录同级，同一文件系统内整体改名） */
const RECLONE_TMP_SUFFIX = '.reclone-tmp';
const RECLONE_OLD_SUFFIX = '.reclone-old';

/** BUG-1602-01 自愈：fetch 失败（浅克隆中断残留 .git/shallow.lock 等本地仓库损坏）时转全新浅克隆。
 *  远端 / 网络 / 凭证类失败不重新克隆（重新克隆必然以同样原因失败），直接抛出并保留现有工作区——
 *  既避免白白丢失工作区，也避免多余的克隆超时等待拖长索引刷新。
 *  重新克隆先落到同级临时目录，成功后再整体替换目标目录；克隆失败时原工作区保持不变。
 *  一次重试、幂等；调用方须保证同目录无并发 git 操作（项目级 inflight 守卫）。
 *  重克隆仍失败则原样抛出（错误中文归一口径不变），由上层记录并等待下轮同步。 */
export async function fetchLatestOrReclone(url: string, dir: string, branch: string, opts: RunOptions, cloneTimeoutMs: number): Promise<string> {
  try {
    return await fetchLatest(dir, branch, opts);
  } catch (e) {
    if (e instanceof AdapterError && REMOTE_FAILURE_CODES.has(String(e.code))) throw e;
    const tmp = dir + RECLONE_TMP_SUFFIX;
    const old = dir + RECLONE_OLD_SUFFIX;
    rmSync(tmp, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    try {
      await cloneShallow(url, tmp, branch, { ...opts, timeoutMs: cloneTimeoutMs });
      const sha = await headSha(tmp);
      // 整体替换：原目录先让出目标路径，新克隆移入；移入失败则把原目录移回
      const movedAside = existsSync(dir);
      if (movedAside) renameSync(dir, old);
      try {
        renameSync(tmp, dir);
      } catch (swapErr) {
        if (movedAside) renameSync(old, dir);
        throw swapErr;
      }
      if (movedAside) rmSync(old, { recursive: true, force: true });
      return sha;
    } catch (cloneErr) {
      rmSync(tmp, { recursive: true, force: true });
      throw cloneErr;
    }
  }
}
