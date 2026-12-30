// 把迁入的 Node MCP 里随源码存放的非脚本资源（如 create-flow 的内置流水线模板 nba_app.yaml）拷贝到编译产物目录。
// tsc 只编译脚本，不拷贝其他文件；Dockerfile 的构建阶段只复制 backend/src，所以本脚本放在 src 下随源码进入镜像。
// 由 `npm run build` / `npm run dev` 在 tsc 之后调用；没有资源文件时静默通过。
import { cp, mkdir, readdir, stat } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');              // backend/src
const out = resolve(here, '..', '..', 'dist');  // backend/dist

async function walk(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full);
      continue;
    }
    if (/\.(ts|js|cjs|mjs)$/.test(entry.name)) continue;
    const target = join(out, relative(root, full));
    await mkdir(dirname(target), { recursive: true });
    await cp(full, target);
  }
}

await walk(join(root, 'mcp'));
