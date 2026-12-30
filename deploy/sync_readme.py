"""维护者工具：把部署清单原样同步到仓库首页，不依赖 YAML 库。"""
import argparse
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
BLOCK = re.compile(r'(?m)^(<!-- manifest: (deploy/[\w/-]+\.yaml) -->\n```yaml\n).*?^(```\n)', re.S)


def render(source):
    files = {name: ROOT/name for name in (
        'deploy/compose.yaml',
        'deploy/kubernetes/lightout.yaml',
        'deploy/kubernetes/lightout-with-postgres.yaml',
    )}
    used = set()

    def replace(match):
        name = match[2]
        if name not in files or name in used or files[name].is_symlink():
            raise ValueError('未知或重复的清单：' + name)
        used.add(name)
        body = files[name].read_text(encoding='utf-8')
        if not body.endswith('\n') or '\n```' in body:
            raise ValueError('检查清单换行与代码块：' + name)
        return match[1] + body + match[3]

    result = BLOCK.sub(replace, source)
    if used != files.keys():
        raise ValueError('README 缺少部署清单：' + ', '.join(sorted(files.keys() - used)))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    path = ROOT/'README.md'
    original = path.read_text(encoding='utf-8')
    updated = render(original)
    if original != updated:
        if args.check:
            raise SystemExit('部署清单已变化，请运行 python3 deploy/sync_readme.py')
        path.write_text(updated, encoding='utf-8')
