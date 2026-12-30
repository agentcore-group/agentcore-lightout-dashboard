import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';

/**
 * REQ-2026-1735（多副本安全 R2）：进程身份 = Pod 名 + 进程 boot 实例 id
 *（设计 docs/design/2026-12-27-req-2026-1735-recovery-pod-awareness.md §2）。
 *
 * - podName：env HD_OWNER_POD 覆盖（trim 后非空且 ≤120 字符生效），否则 os.hostname()
 *   （K8s 内 hostname 即 Pod 名，无需 downward API → manifests 零改动）；
 * - bootId：进程 boot 实例 id。BFF 进程 = crypto.randomUUID()（模块加载后首次调用定型，重启即新值）；
 *   codegraph worker 由 BFF fork 时经 env HD_PROCESS_BOOT_ID 注入同一 bootId（同一 boot 的父子进程），
 *   保证 sidecar 持有者标识与 BFF 完全一致（设计 §2.3）；
 * - ownerPod = `${podName}#${bootId}`（≤160 字符，与 DDL VARCHAR(160) 对齐）。
 *
 * 为什么是二元组：Pod 名区分副本；bootId 区分同名进程的重启（本地开发 hostname 不变 / Pod 名重建复用），
 * 使崩溃重启后的新进程不会把上一代遗留行误认为「本进程在途行」而拒绝收敛（设计 §2.2）。
 *
 * 本模块为纯模块（node:os + node:crypto），不 import config/DB——codegraph worker 可安全复用。
 * 身份只含 Pod 名与随机 UUID，不含任何凭证，日志/DTO 可安全回显。
 */

export interface ProcessIdentity {
  /** Pod 名（HD_OWNER_POD 覆盖或 hostname） */
  podName: string;
  /** 进程 boot 实例 id（UUID；重启即新值） */
  bootId: string;
  /** 归属标识 = podName#bootId（落库 owner_pod 列的唯一值） */
  ownerPod: string;
}

/** Pod 名解析（纯函数，供单测）：HD_OWNER_POD trim 后非空且 ≤120 字符生效；非法回落 hostname + 中文 warn */
export function resolvePodName(env: NodeJS.ProcessEnv = process.env): string {
  const raw = (env.HD_OWNER_POD ?? '').trim();
  if (raw && raw.length <= 120) return raw;
  if (raw) console.warn('[recovery] HD_OWNER_POD 非法（超过 120 字符），回落 hostname');
  // hostname 理论上可能超长，防御性截断保证 ownerPod ≤160（120 + '#' + 36 = 157）
  return hostname().slice(0, 120);
}

let identity: ProcessIdentity | null = null;

/** 进程身份单例：首次调用定型，进程生命周期不变（改 env 需重启生效，与既有 env 同口径） */
export function getProcessIdentity(): ProcessIdentity {
  if (!identity) {
    const podName = resolvePodName();
    // HD_PROCESS_BOOT_ID 仅 BFF→worker fork 内部注入（设计 §2.3）；BFF 自身正常未设置 → randomUUID
    const injected = (process.env.HD_PROCESS_BOOT_ID ?? '').trim();
    const bootId = injected || randomUUID();
    identity = { podName, bootId, ownerPod: `${podName}#${bootId}` };
  }
  return identity;
}