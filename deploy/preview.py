"""开发机预演。只读取自己刚构建的单个 OCI 镜像，在回环地址分发。"""
import json
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path
from make_installer import generate

def preview(image, tag, output):
    output.mkdir(parents=True, exist_ok=True)
    blobs = output / "blobs"
    blobs.mkdir(exist_ok=False)
    with tempfile.TemporaryDirectory() as tmp:
        archive = Path(tmp) / "image.tar"
        subprocess.run(["docker","image","save","-o",str(archive),image],check=True)
        with tarfile.open(archive) as tar:
            if "index.json" not in tar.getnames():
                raise SystemExit("请使用支持 OCI 导出的 Docker 引擎")
            index = json.load(tar.extractfile("index.json"))
            for entry in tar:
                if entry.isfile() and re.fullmatch(r"blobs/sha256/[a-f0-9]{64}",entry.name):
                    with (blobs / Path(entry.name).name).open("wb") as dest:
                        shutil.copyfileobj(tar.extractfile(entry),dest)
    manifests = index["manifests"]
    if len(manifests) != 1:
        raise SystemExit("需要单个镜像或单个多架构镜像索引")
    digest = manifests[0]["digest"]
    generate(output,tag,"localhost:18591/lightout/preview@"+digest)
    server = Path(__file__).resolve().with_name("preview.cjs")
    subprocess.run(["docker","run","-d","--rm","--name","lightout-codeup-preview",
        "--read-only","--platform","linux/amd64","--pull","never","-p","127.0.0.1:18591:5000",
        "-v",str(blobs.resolve())+":/blobs:ro","-v",str(server)+":/preview.cjs:ro",
        "-v",str((output/"lightout.pyz").resolve())+":/lightout.pyz:ro",
        "-v",str((output/"lightout.pyz.sha256").resolve())+":/lightout.pyz.sha256:ro",
        image,"node","/preview.cjs"],check=True)
    print("本机预演地址 http://127.0.0.1:18591/lightout.pyz")
    print("停止分发服务 docker stop lightout-codeup-preview")

if __name__ == "__main__":
    preview(sys.argv[1],sys.argv[2],Path(sys.argv[3]))
