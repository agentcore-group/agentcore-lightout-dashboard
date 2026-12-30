"""生成 ECS 归档下载入口与内嵌应用的兼容安装脚本。"""
import ast
import base64
import hashlib
from pathlib import Path
import re
import sys

ROOT = Path(__file__).resolve().parents[1]
FILES = (
    "release/install.py", "release/app.tar.xz", "release/compose.yaml",
    "release/compose-external.yaml", "deploy/ecs_pg.py", "deploy/check-pg.cjs",
    "release/start.sh", "release/entry.py", "deploy/cluster.py",
    "deploy/main.py", "deploy/smoke.cjs", "deploy/install-docker.sh",
)


def build(root=ROOT):
    source = (root / "install.sh").read_text(encoding="utf-8")
    before, rest = source.split("# BEGIN DOWNLOAD\n")
    _, after = rest.split("# END DOWNLOAD\n")
    checksums = ast.literal_eval(before.split("checksums = ", 1)[1])
    if set(checksums) != set(FILES):
        raise ValueError("请核对安装文件清单")
    loader = ["import base64", "", "def load_files():", "    return {"]
    for name in FILES:
        path = root / name
        if path.is_symlink() or not path.is_file():
            raise ValueError("缺少普通文件 " + name)
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != checksums[name]:
            raise ValueError("发行文件摘要不一致 " + name)
        encoded = base64.encodebytes(data).decode("ascii")
        loader.append('        "' + name + '": base64.b64decode(b"""\n' + encoded + '"""),')
    loader.append("    }\n")
    return before + "\n".join(loader) + after


def write_assets(out):
    bundled = build().encode("utf-8")
    out.mkdir(parents=True, exist_ok=True)
    with (out / "ecs.sh").open("xb") as stream:
        stream.write((ROOT / "install.sh").read_bytes())
    with (out / "install.sh").open("xb") as stream:
        stream.write(bundled)


if __name__ == "__main__":
    tag = (ROOT / "release/ecs-tag").read_text().strip()
    if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+", tag):
        raise SystemExit("请使用 vX.Y.Z 格式的发行标签")
    if "VERSION = '" + tag[1:] + "'" not in (ROOT / "release/install.py").read_text():
        raise SystemExit("发行标签与安装版本不符")
    write_assets(Path(sys.argv[1]))
    print(tag)
