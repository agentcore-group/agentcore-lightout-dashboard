"""以白名单打包，排除台账、历史环境配置、开发库及凭证。"""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile

from main import ROOT, DEFAULT_APP, DEFAULT_PG


def digest(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def pack():
    args = argparse.ArgumentParser()
    args.add_argument("out",type=Path)
    mode = args.add_mutually_exclusive_group()
    mode.add_argument("--directory",action="store_true",help="将可部署的源码导出到新的空目录")
    mode.add_argument("--offline",action="store_true",help="包含已构建的本地 amd64 镜像")
    opts = args.parse_args()
    files = ["README.md","deploy/README.md","deploy/RELEASE.md","deploy.sh","deploy/main.py","deploy/cluster.py","deploy/smoke.cjs",
             "deploy/compose.yaml","deploy/package.py","deploy/external.env.example","deploy/install-docker.sh"]
    files.extend(["deploy/kubernetes/README.md",
                  "deploy/kubernetes/lightout.yaml","deploy/kubernetes/lightout-with-postgres.yaml"])
    with tempfile.TemporaryDirectory() as tmp:
        if opts.offline:
            images = Path(tmp)/"images.tar"
            for tag in (DEFAULT_APP, DEFAULT_PG):
                arch = subprocess.check_output(["docker","image","inspect",tag,"--format","{{.Os}}/{{.Architecture}}"],universal_newlines=True)
                if arch.strip()!="linux/amd64":
                    raise SystemExit("离线包仅支持 linux/amd64")
            subprocess.run(["docker","image","save","-o",str(images),DEFAULT_APP,DEFAULT_PG], check=True)
            checksum = Path(tmp)/"images.sha256"
            checksum.write_text(digest(images)+"\n")
        else:
            files.extend(["install.sh","install.py","deploy/test_bootstrap.py","deploy/build_ecs_release.py","Dockerfile",".dockerignore",".gitignore","backend/.gitignore","backend/package.json",
                          "backend/package-lock.json","backend/tsconfig.json","backend/postgres/init.sql",
                          "index.html","scripts/hash-assets.mjs","deploy/test_deploy.py",
                          "deploy/sync_readme.py","deploy/ecs_pg.py","deploy/check-pg.cjs","deploy/test_ecs_pg.py","deploy/test_ports.py","deploy/test_installer.py","deploy/test_engine.py","deploy/make_installer.py",
                          "deploy/release.sh","deploy/preview.py","deploy/preview.cjs",
                          "backend/postgres/design-and-delivery.sql","backend/postgres/workflow-and-observation.sql"])
            for folder in ["assets","visual-lab","backend/src","release"]:
                for f in sorted((ROOT/folder).rglob("*")):
                    if "__pycache__" in f.parts or f.is_symlink() or f.name.startswith(".") or f.suffix in (".pem",".key",".env"):
                        continue
                    if f.is_file():
                        files.append(str(f.relative_to(ROOT)))
        for f in files:
            if not (ROOT/f).is_file() or (ROOT/f).is_symlink():
                raise SystemExit("缺少可发布的普通文件 "+f)
        if opts.directory:
            opts.out.mkdir(parents=True,exist_ok=False)
            for f in files:
                dest = opts.out/f
                dest.parent.mkdir(parents=True,exist_ok=True)
                shutil.copy2((ROOT/f),dest)
            print("已导出",len(files),"个文件到",opts.out)
            return
        opts.out.parent.mkdir(parents=True,exist_ok=True)
        with tarfile.open(opts.out,"w:gz",compresslevel=3) as out:
            if opts.offline:
                out.add(images,"lightout/images.tar")
                out.add(checksum,"lightout/images.sha256")
            for f in files:
                out.add((ROOT/f),"lightout/"+f,recursive=False)
        print(digest(opts.out),opts.out.name)


if __name__=="__main__":
    pack()
