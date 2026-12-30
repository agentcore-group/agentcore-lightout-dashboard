#!/usr/bin/env bash
# 单台 ECS，完整读取入口后再开始安装。
set -eo pipefail

install_lightout() {
  if (( $# )); then
    echo '单台 ECS 安装无需参数，请使用 README 中的命令。' >&2
    exit 1
  fi
  if [[ $(uname -sm) != "Linux x86_64" ]]; then
    echo '请在 Linux x86_64 ECS 上执行安装命令。' >&2
    exit 1
  fi
  local elevate=()
  if [[ $(id -u) != 0 ]]; then
    command -v sudo >/dev/null || { echo '请使用 root 或有 sudo 权限的账号安装。' >&2; exit 1; }
    elevate=(sudo --)
  fi

  "${elevate[@]}" bash -seuo pipefail <<'ROOT'
runtime_ready() {
  python3 -I -c 'import sys, ssl, lzma; sys.exit(sys.version_info < (3, 6))' 2>/dev/null
}

if ! runtime_ready; then
  echo '正在通过系统软件源安装运行依赖…'
  if command -v apt-get >/dev/null; then
    apt-get update </dev/null
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove python3 ca-certificates </dev/null
  elif command -v dnf >/dev/null; then
    dnf install -y python3 ca-certificates </dev/null
  elif command -v yum >/dev/null; then
    yum install -y python3 ca-certificates </dev/null
  else
    echo '未找到可用的软件包管理器，请使用支持 apt、dnf 或 yum 的系统。' >&2
    exit 1
  fi
  runtime_ready || { echo '运行环境不可用，请检查系统软件源及 python3 版本（至少 3.6）。' >&2; exit 1; }
fi

exec python3 -I - <<'PY'
import hashlib
import http.client
import os
import tarfile
import urllib.request

ref = "a8a85285cb41e847d0c7e25fdd059912e867b32b"
repo = "agentcore-group/agentcore-lightout-dashboard"
checksums = {
    "release/install.py": "e378e803a6766ec95e7ea2600eb072e236b7a7235799297898de80afa86a7d65",
    "release/app.tar.xz": "07b6db0eb6d58bc933e61ed048df17115041e00962fc77fb5cc0aeeee989f703",
    "release/compose.yaml": "e788afd2ba98986cb9133a26f115f29aa52329a148db3a796e6d95bde484a356",
    "release/start.sh": "c1cda0668fbd9ecfee769e5e731f419ebd5f1fb7e319c26b8d13753967c73c6e",
    "release/entry.py": "9c462f49a7e5935885b021bacc143d9acb88e530662cbbb4371243bb6b8366c6",
    "deploy/cluster.py": "210bcb0a97dbf8801d7f643952744bb1d82fa00daf0e9470a38f26d580e356ab",
    "deploy/main.py": "5f312b45e7250804d2ee84b7a1809991c1588d88096c8dbb9e8f4f990500e1df",
    "deploy/smoke.cjs": "1f31780523bc371d8cbcb21541f282e9612d02565650465547ed16659e5d901d",
    "deploy/install-docker.sh": "24e0797d5b75d2a22d5f84c3e2848f7d7bad88680737a060d7b29a4f134a7be2",
}
# BEGIN DOWNLOAD
network_errors = (OSError, http.client.HTTPException)


def archive_files():
    url = "https://codeload.github.com/" + repo + "/tar.gz/" + ref
    prefix = repo.split("/")[1] + "-" + ref + "/"
    files = {}
    with urllib.request.urlopen(url, timeout=90) as response:
        with tarfile.open(fileobj=response, mode="r|gz") as archive:
            for item in archive:
                if not item.name.startswith(prefix):
                    continue
                name = item.name[len(prefix):]
                if name not in checksums:
                    continue
                if not item.isfile() or name in files or item.size > 16 * 1024 * 1024:
                    raise SystemExit("发行归档包含无效文件：" + name)
                files[name] = archive.extractfile(item).read()
    if files.keys() != checksums.keys():
        raise tarfile.ReadError("发行归档缺少安装文件")
    return files


def api_files():
    base = "https://api.github.com/repos/" + repo + "/contents/"
    files = {}
    for name in checksums:
        request = urllib.request.Request(base + name + "?ref=" + ref,
                                         headers={"Accept": "application/vnd.github.raw+json"})
        with urllib.request.urlopen(request, timeout=90) as response:
            files[name] = response.read(16 * 1024 * 1024 + 1)
    return files


def load_files():
    print("正在下载 Dashboard 安装文件…", flush=True)
    try:
        return archive_files()
    except network_errors + (tarfile.TarError, EOFError) as exc:
        print("GitHub 归档下载失败，改用 GitHub API。", exc, flush=True)
        try:
            return api_files()
        except network_errors as error:
            raise SystemExit("无法下载，请检查 codeload.github.com 和 api.github.com 的 HTTPS 连通性及 API 配额。{}".format(error))

# END DOWNLOAD


def start():
    files = load_files()
    for name, expected in checksums.items():
        if hashlib.sha256(files[name]).hexdigest() != expected:
            raise SystemExit(name + " 校验失败，已停止安装。")

    # 直接向发行版传入已校验的文件，避免调用旧版 Raw 下载器。
    entry = "release/install.py"
    namespace = {"__name__": "lightout_install", "ref": ref}
    exec(compile(files[entry], entry, "exec"), namespace)
    os.environ["LIGHTOUT_REVISION"] = ref
    namespace["main"](files.__getitem__)


start()
PY
ROOT
}

install_lightout "$@"
