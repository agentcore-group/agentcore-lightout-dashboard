"""校验自建镜像占位符，将两份 Kubernetes 清单同步到首页。"""
import argparse
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
BLOCK = re.compile(r'(?m)^(<!-- manifest: (deploy/[\w/-]+\.yaml) -->\n```yaml\n).*?^(```\n)', re.S)
FILES = ('deploy/kubernetes/lightout.yaml', 'deploy/kubernetes/lightout-with-postgres.yaml')
IMAGE = 'registry.example.com/your-team/lightout-dashboard:v0.1.1'
APP = re.compile(r'(?m)^        - name: (init|app|wait-db)\n          image: (\S+)$')


def load_manifests():
    manifests = {}
    expected = [(container, IMAGE) for container in ('app', 'init', 'wait-db')]
    for name in FILES:
        path = ROOT / name
        if path.is_symlink():
            raise ValueError('拒绝读取清单符号链接：' + name)
        body = path.read_text(encoding='utf-8')
        if not body.endswith('\n') or '\n```' in body:
            raise ValueError('检查清单换行与代码块：' + name)
        if sorted(APP.findall(body)) != expected or body.count(IMAGE) != len(expected):
            raise ValueError('请核对 init、app 和 wait-db 的 3 处示例镜像地址：' + name)
        manifests[name] = body
    return manifests


def render(source):
    manifests = load_manifests()
    used = set()

    def replace(match):
        name = match[2]
        if name not in manifests or name in used:
            raise ValueError('未知或重复的清单：' + name)
        used.add(name)
        return match[1] + manifests[name] + match[3]

    result = BLOCK.sub(replace, source)
    if used != manifests.keys():
        raise ValueError('README 缺少部署清单：' + ', '.join(sorted(manifests.keys() - used)))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    args = parser.parse_args()
    path = ROOT / 'README.md'
    original = path.read_text(encoding='utf-8')
    updated = render(original)
    if original != updated:
        if args.check:
            raise SystemExit('部署清单已变化，请运行 python3 deploy/sync_readme.py')
        path.write_text(updated, encoding='utf-8')
