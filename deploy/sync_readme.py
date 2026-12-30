"""校验自建镜像占位符，将外接 PostgreSQL 的 Kubernetes 清单同步到首页。"""
import argparse
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
BLOCK = re.compile(r'(?m)^(<!-- manifest: (deploy/[\w/-]+\.yaml) -->\n```yaml\n).*?^(```\n)', re.S)
MANIFEST = 'deploy/kubernetes/lightout.yaml'
IMAGE = 'registry.example.com/your-team/lightout-dashboard:v0.1.2'
APP = re.compile(r'(?m)^        - name: (init|app|wait-db)\n          image: (\S+)$')


def load_manifest():
    path = ROOT / MANIFEST
    if path.is_symlink():
        raise ValueError('拒绝读取清单符号链接：' + MANIFEST)
    body = path.read_text(encoding='utf-8')
    if not body.endswith('\n') or '\n```' in body:
        raise ValueError('检查清单换行与代码块：' + MANIFEST)
    expected = [(container, IMAGE) for container in ('app', 'init', 'wait-db')]
    if sorted(APP.findall(body)) != expected or body.count(IMAGE) != len(expected):
        raise ValueError('请核对 init、app 和 wait-db 的 3 处示例镜像地址：' + MANIFEST)
    return body


def render(source, english=False):
    blocks = list(BLOCK.finditer(source))
    if len(blocks) != 1 or blocks[0][2] != MANIFEST:
        raise ValueError('README 必须且只能引用一份部署清单：' + MANIFEST)
    block = blocks[0]
    body = load_manifest()
    if english:
        # The English setup instructions cover the three introductory comments.
        body = re.sub(r'(?m)^# .*\n', '', body)
    return source[:block.end(1)] + body + source[block.start(3):]


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    for name in ('README.md', 'README.en.md'):
        path = ROOT / name
        original = path.read_text(encoding='utf-8')
        updated = render(original, english=name == 'README.en.md')
        if original != updated:
            if args.check:
                raise SystemExit(name + ' 部署清单已变化，请运行 python3 deploy/sync_readme.py')
            path.write_text(updated, encoding='utf-8')
