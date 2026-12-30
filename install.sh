#!/usr/bin/env bash
# 单台 ECS，完整读取入口后再开始安装。
set -eo pipefail

install_lightout() {
  if (( $# > 1 )) || [[ $# == 1 && $1 != --external-pg ]]; then
    echo '单台 ECS 安装仅支持可选参数 --external-pg。' >&2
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

  "${elevate[@]}" bash -seuo pipefail -- "$@" <<'ROOT'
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

exec python3 -I - "$@" <<'PY'
import hashlib
import http.client
import os
import sys
import tarfile
import urllib.request

ref = "b80306375851f962e22baf790e0faf707b48d667"
repo = "agentcore-group/agentcore-lightout-dashboard"
checksums = {
    "release/install.py": "5ab83a12b962cc33b7b08d362d7e143f8b530fea7dbda5aecce136f01ed94339",
    "release/app.tar.xz": "07b6db0eb6d58bc933e61ed048df17115041e00962fc77fb5cc0aeeee989f703",
    "release/compose.yaml": "e788afd2ba98986cb9133a26f115f29aa52329a148db3a796e6d95bde484a356",
    "release/compose-external.yaml": "c49facb840f441a6cd7954878cb5b0debca8d3861365fa551653f1f0fbe8fdb0",
    "deploy/ecs_pg.py": "cfe7b4b676ca6689075894445034de9e481e2e3a74d31c18c7eeaf71e542bcb9",
    "deploy/check-pg.cjs": "419cb4fcacdad07bc21ee9cf10bfe89832be6a098ce73c6d6e7a29546970190d",
    "release/start.sh": "c1cda0668fbd9ecfee769e5e731f419ebd5f1fb7e319c26b8d13753967c73c6e",
    "release/entry.py": "9c462f49a7e5935885b021bacc143d9acb88e530662cbbb4371243bb6b8366c6",
    "deploy/cluster.py": "210bcb0a97dbf8801d7f643952744bb1d82fa00daf0e9470a38f26d580e356ab",
    "deploy/main.py": "bd50839d1736556f52b12e6105e395ecfc70ffe95a0de58ac8d31c3433b18e3c",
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
    namespace["main"](files.__getitem__, external_pg=sys.argv[1:] == ["--external-pg"])


start()
PY
ROOT
}

install_lightout "$@"
