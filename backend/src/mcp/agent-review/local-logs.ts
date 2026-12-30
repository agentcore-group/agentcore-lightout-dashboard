import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseDockerTime, sanitize } from './sanitize';

/**
 * ECS 本地容器日志（docker json-file 轮转存储）只读采集。
 * 对应 Python 版 mcp/agent-review-mcp/server.py 的 _local_service_map / local_log_entries，行为逐字对齐：
 *   - 容器目录 → compose 服务名：读各目录下 config.v2.json 的 Config.Labels["com.docker.compose.service"]；
 *   - 每个容器目录下匹配 *-json.log* 的文件按文件名升序逐行读取，非 JSON 行、无 time 字段或时间无法解析的行跳过；
 *   - 保留 [start, end] 窗口内（闭区间）且包含关键词（不区分大小写）的行，log 字段去掉末尾换行并脱敏到 2000 字符；
 *   - 按原始 time 字段文本倒序（最新在前），截取前 limit 条。
 */

export interface LocalLogEntry {
  time: string;
  service: string;
  stream: unknown;
  log: unknown;
}

/** 容器目录 → compose 服务名（读 config.v2.json 标签）；目录不可读、标签缺失或文件损坏的条目跳过 */
export async function localServiceMap(logDir: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  let entries;
  try {
    entries = await readdir(logDir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    let labels: Record<string, unknown> | undefined;
    try {
      const cfg = JSON.parse(await readFile(join(logDir, entry.name, 'config.v2.json'), 'utf8')) as { Config?: { Labels?: Record<string, unknown> } } | null;
      labels = cfg?.Config?.Labels;
    } catch {
      continue;
    }
    const service = labels?.['com.docker.compose.service'];
    if (typeof service === 'string' && service) out.set(entry.name, service);
  }
  return out;
}

export async function localLogEntries(opts: {
  logDir: string;
  /** compose 服务名；'all' 表示全部服务 */
  service: string;
  /** Unix 秒，闭区间 */
  start: number;
  end: number;
  /** 关键词过滤（不区分大小写），空值表示不过滤 */
  keyword?: string | null;
  limit: number;
}): Promise<LocalLogEntry[]> {
  const entries: LocalLogEntry[] = [];
  const needle = opts.keyword ? opts.keyword.toLowerCase() : '';
  for (const [containerId, service] of await localServiceMap(opts.logDir)) {
    if (opts.service !== 'all' && service !== opts.service) continue;
    const dir = join(opts.logDir, containerId);
    let files: string[];
    try {
      files = (await readdir(dir)).filter(name => name.includes('-json.log')).sort();
    } catch {
      continue;
    }
    for (const file of files) {
      let content: string;
      try {
        content = await readFile(join(dir, file), 'utf8');
      } catch {
        continue;
      }
      for (const line of content.split('\n')) {
        let record: Record<string, unknown> | null = null;
        try {
          const parsed: unknown = JSON.parse(line);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
        } catch {
          // 非 JSON 行跳过
        }
        if (!record) continue;
        const rawTime = record.time ? String(record.time) : '';
        let at: number;
        try {
          at = parseDockerTime(rawTime);
        } catch {
          continue;
        }
        if (at < opts.start || at > opts.end) continue;
        const log = (record.log ? String(record.log) : '').replace(/\n+$/, '');
        if (needle && !log.toLowerCase().includes(needle)) continue;
        entries.push({ time: rawTime, service, stream: record.stream ?? null, log: sanitize(log, 2000) });
      }
    }
  }
  // 稳定排序：time 文本相同的条目保持出现顺序（Python sort(reverse=True) 同为稳定排序）
  entries.sort((a, b) => (a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
  return entries.slice(0, opts.limit);
}
