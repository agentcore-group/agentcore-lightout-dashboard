/**
 * REQ-2026-1723 阶段二（B2 常量下沉）：需求状态集纯常量——零 DB/服务依赖。
 * 原定义在 services/requirement-service.ts；domain/requirement-view-filter.ts 反向 import
 * services 构成 domain→services 反向边（round2 02 耦合清单）。下沉至 domain 后：
 * - requirement-service 原样 re-export（全部既有消费点与导出面零改动）；
 * - domain 内消费改引本文件，反向边断开。
 * 口径不变：与前端 data.js INFLIGHT_STATUSES 逐字镜像；统计/筛选唯一口径，消费点禁止另写字面量。
 */

/** REQ-2026-1527：在途需求状态集（产品定义：待评审+已发送+设计中+开发中+测试中+部署中）。 */
export const INFLIGHT_STATUSES = ['review', 'sent', 'designing', 'dev', 'test', 'deploy'];

/** REQ-2026-1746：「继续修改」状态允许集合（恢复 done 续轮：['done']）。
 *  兑现 REQ-2026-1732/1740 源注释预埋的「未来允许 done 重开只改本常量」路径，恢复 REQ-2026-1603 原意：
 *  done 表示「本轮已交付」，有项目 developer 权限的用户可在原需求编号下反复追加修改轮次。
 *  历史：1732 将允许集合收敛为仅 online；1740 甲案 online 并入 done（九态降八态）后冻结为空集（任意状态拒绝）；
 *  1746 精准修正 1732/1740 禁止 done 续轮的规则，将允许集合改为 ['done']。
 *  仅 done 放行；cancelled 与非终态（review/sent/designing/dev/test/deploy）及 legacy online 仍拒绝。
 *  E-RND-31 门禁与 draft continue 预检的唯一判定口径（判定结构与文案模板不变）；
 *  与前端 data.js CONTINUE_MODIFY_ALLOWED_STATUSES 逐字镜像，消费点禁止另写字面量
 *  （设计 docs/design/2026-12-26-req-2026-1746-done-continue-modify-restore.md；
 *   沿革 docs/design/2026-12-25-req-2026-1740-online-merge-into-done.md §2.4/§3.4）。
 *  未来若产品再调整允许集合，只改本常量（前后端镜像同步），不改判定结构与文案。 */
export const CONTINUE_MODIFY_ALLOWED_STATUSES: string[] = ['done'];