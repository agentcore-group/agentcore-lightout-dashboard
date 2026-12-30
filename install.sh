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
import urllib.request

ref = "a8a85285cb41e847d0c7e25fdd059912e867b32b"
expected = "e378e803a6766ec95e7ea2600eb072e236b7a7235799297898de80afa86a7d65"
base = "https://raw.githubusercontent.com/agentcore-group/agentcore-lightout-dashboard"
try:
    with urllib.request.urlopen(base + "/" + ref + "/release/install.py", timeout=90) as response:
        source = response.read()
except (OSError, http.client.HTTPException) as exc:
    raise SystemExit("无法下载安装程序，请检查网络后重试。{}".format(exc))
if hashlib.sha256(source).hexdigest() != expected:
    raise SystemExit("安装程序校验失败，已停止安装。")
exec(compile(source, "release/install.py", "exec"), {"__name__": "__main__", "ref": ref})
PY
ROOT
}

install_lightout "$@"
