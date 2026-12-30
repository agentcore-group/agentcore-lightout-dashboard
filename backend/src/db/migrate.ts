import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { query } from './pool';

// 保持迁移的原始先后顺序，读齐所有脚本后再执行第一条语句。
export async function migrate(): Promise<void> {
  const dir = resolve(dirname(__filename), '../../postgres');
  const scripts = ['init.sql', 'design-and-delivery.sql', 'workflow-and-observation.sql'];
  const raw = (await Promise.all(scripts.map(name => readFile(resolve(dir, name), 'utf8')))).join('');
  // 逐条执行：剥离注释行后按分号切分
  const cleaned = raw.split('\n').filter(l => !l.trim().startsWith('--')).join('\n');
  for (const stmt of cleaned.split(/;\s*\n/)) {
    const trimmed = stmt.trim();
    if (trimmed) await query(trimmed);
  }
}
