import { AdapterError } from '../domain/ports';
import { assumeRole } from '../adapters/aliyun-sts';
import { AliyunCredentials, normalizeAliyunCredentials } from '../adapters/aliyun-common';
import { openAliyunCredential, registerAliyunCredChangeHook } from './aliyun-credential-service';

/**
 * 统一凭证上下文服务（REQ-2026-1535，设计 §6）：全站唯一的「平台共享阿里云凭证 → 可用凭证上下文」解析入口。
 * - ak 模式：解密直通（本地 AES 运算，无网络调用），securityToken 缺省 → 签名行为与现状一致；
 * - ramRole 模式：AssumeRole 换 STS 临时三元组，内存缓存 + 单飞（single-flight）+ 到期前 ≥300s 刷新；
 * - save/clear 成功后经 invalidateAliyunCredContext() 立即失效（代际守卫防在途旧结果写回）。
 * 单飞覆盖整条冷路径（含凭证读取）：缓存击穿时并发调用共享同一 Promise，至多一次 AssumeRole。
 * 凭证纪律：ctx（含临时三元组）仅内存流转，绝不日志、绝不进 DTO/事件/任务记录。
 * source-health 只读判定不走本服务（避免 AssumeRole 探活副作用，设计 §8）。
 */

/** 可用凭证上下文：ak 模式 securityToken 缺省；ramRole 模式为 STS 临时三元组 */
export interface AliyunCredContext { ak: string; sk: string; securityToken?: string; }

const REFRESH_AHEAD_MS = 300_000;   // 到期前 ≥300s（5 分钟）刷新 —— 验收 4 提前量
let generation = 0;                 // 代际守卫：invalidate 自增
let cached: { ctx: AliyunCredContext; expiresAt: number } | null = null;
let inflight: Promise<AliyunCredContext | null> | null = null;   // single-flight（覆盖整条冷路径）

/** save/clear 成功后必须调用：立即失效缓存（在途 inflight 不强断，由代际守卫保证不写回） */
export function invalidateAliyunCredContext(): void {
  generation++;
  cached = null;
}

// REQ-2026-1743 P1-C：模块加载即向凭证服务注册失效钩子（断反向 import 环；注册前无缓存可失效）
registerAliyunCredChangeHook(invalidateAliyunCredContext);

/** 冷路径：读凭证 → ak 直通 / ramRole AssumeRole；完成时仅当代际未变才写缓存
 *  （防 save/clear 后旧凭证的在途结果覆盖新凭证缓存）。失败不缓存、不写负缓存。 */
async function resolveCold(gen: number): Promise<AliyunCredContext | null> {
  const stored = await openAliyunCredential();
  if (!stored) return null;
  const cred = normalizeAliyunCredentials(stored);
  if (cred.credentialType !== 'ramRole') return { ak: cred.accessKeyId, sk: cred.accessKeySecret };
  const tmp = await assumeRole({
    accessKeyId: cred.accessKeyId,
    accessKeySecret: cred.accessKeySecret,
    roleArn: cred.roleArn,
    sessionName: cred.sessionName,
    durationSeconds: cred.durationSeconds,
  });
  const expiresAt = Date.parse(tmp.expiration);
  if (Number.isNaN(expiresAt)) {
    throw new AdapterError('AssumeRole 返回的到期时间无法解析：请重试');
  }
  const ctx: AliyunCredContext = { ak: tmp.accessKeyId, sk: tmp.accessKeySecret, securityToken: tmp.securityToken };
  if (gen === generation) cached = { ctx, expiresAt };
  return ctx;
}

/**
 * 解析平台共享凭证上下文：
 * - 未配置 → null（消费点自行抛既有「凭证缺失」422 文案，语义不变）
 * - 密文不可解密 → AdapterError（openAliyunCredential 既有 422 文案透传，杜绝 500）
 * - AssumeRole 失败 → AdapterError（aliyun-sts 映射文案；同一错误传播给全部并发等待者，下次调用重新尝试）
 */
export async function resolveAliyunCredContext(): Promise<AliyunCredContext | null> {
  // 热路径：缓存未到期（含 ≥300s 提前量）直接返回，零网络零 DB
  if (cached && Date.now() < cached.expiresAt - REFRESH_AHEAD_MS) return cached.ctx;
  if (!inflight) {
    const gen = generation;
    inflight = resolveCold(gen).finally(() => { inflight = null; });
  }
  return inflight;
}