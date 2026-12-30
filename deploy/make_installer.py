"""将部署 CLI 与固定的发布镜像地址封装为可复现的 Python zipapp。"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import zipfile

HERE = Path(__file__).resolve().parent
FILES = ("main.py", "cluster.py", "compose.yaml", "smoke.cjs", "install-docker.sh")
TAG = r"lightout-v[0-9]+\.[0-9]+\.[0-9]+"
IMAGE = r"[a-z0-9][a-z0-9._:/-]+@sha256:[a-f0-9]{64}"


def generate(output, tag, image):
    if not re.fullmatch(TAG,tag) or not re.fullmatch(IMAGE,image):
        raise ValueError("需要 lightout-vX.Y.Z 和完整的镜像 @sha256 摘要")
    output.mkdir(parents=True,exist_ok=True)
    target = output / "lightout.pyz"
    metadata = {"image":image,"tag":tag}
    with zipfile.ZipFile(target,"w") as archive:
        def add(filename, content):
            info = zipfile.ZipInfo(filename)
            info.external_attr = 0o100644 << 16
            archive.writestr(info,content,compress_type=zipfile.ZIP_DEFLATED)
        add("__main__.py","from main import entry\nentry()\n")
        add("release.json",json.dumps(metadata,sort_keys=True))
        for name in FILES:
            add(name,(HERE/name).read_bytes())
    digest = hashlib.sha256(target.read_bytes()).hexdigest()
    (output/"lightout.pyz.sha256").write_text(digest+"  lightout.pyz\n")
    return target


if __name__=="__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--tag",required=True)
    parser.add_argument("--image",required=True)
    parser.add_argument("--output",type=Path,required=True)
    args=parser.parse_args()
    print(generate(args.output,args.tag,args.image))
