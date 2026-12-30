"""同步两种集群清单和首页，固定使用已经验证的 GHCR 镜像。"""
import argparse
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[1]
BLOCK = re.compile(r'(?m)^(<!-- manifest: (deploy/[\w/-]+\.yaml) -->\n```yaml\n).*?^(```\n)', re.S)
FILES = ('deploy/kubernetes/lightout.yaml', 'deploy/kubernetes/lightout-with-postgres.yaml')
IMAGE = 'ghcr.io/agentcore-group/agentcore-lightout-dashboard'
APP = re.compile(r'(?m)^(        - name: (init|app|wait-db)\n          image: )(\S+)$')
VERSION = r'v[0-9]+\.[0-9]+\.[0-9]+'
DIGEST = r'sha256:[a-f0-9]{64}'


def load_manifests(digest=None):
    replacement = None
    if digest is not None:
        version = (ROOT / 'release/ghcr-tag').read_text().strip()
        if not re.fullmatch(VERSION, version) or not re.fullmatch(DIGEST, digest):
            raise ValueError('请核对 release/ghcr-tag 版本号与 GHCR 的 sha256 摘要')
        replacement = f'{IMAGE}:{version}@{digest}'
    manifests = {}
    images = set()
    for name in FILES:
        path = ROOT / name
        if path.is_symlink():
            raise ValueError('拒绝读取清单符号链接：' + name)
        body = path.read_text(encoding='utf-8')
        if not body.endswith('\n') or '\n```' in body:
            raise ValueError('检查清单换行与代码块：' + name)
        if sorted(match[2] for match in APP.finditer(body)) != ['app', 'init', 'wait-db']:
            raise ValueError('检查 init、app、wait-db 镜像字段：' + name)
        if replacement:
            body = APP.sub(lambda match: match[1] + replacement, body)
        images.update(match[3] for match in APP.finditer(body))
        manifests[name] = body
    if len(images) != 1 or not re.fullmatch(re.escape(IMAGE) + ':' + VERSION + '@' + DIGEST, images.pop()):
        raise ValueError('两份清单中的应用镜像必须使用同一 GHCR 版本与摘要')
    return manifests


def render(source, manifests=None):
    if manifests is None:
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
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--check', action='store_true')
    mode.add_argument('--ghcr-digest', help='用 release/ghcr-tag 版本和已回拉验证的 sha256:… 更新两份清单')
    args = parser.parse_args()
    path = ROOT / 'README.md'
    original = path.read_text(encoding='utf-8')
    manifests = load_manifests(args.ghcr_digest)
    updated = render(original, manifests)
    if args.ghcr_digest:
        for name, content in manifests.items():
            (ROOT / name).write_text(content, encoding='utf-8')
    if original != updated:
        if args.check:
            raise SystemExit('部署清单已变化，请运行 python3 deploy/sync_readme.py')
        path.write_text(updated, encoding='utf-8')
