#!/usr/bin/env bash
# 仅在客户显式使用 --install-docker 时执行。已运行的 Docker/Moby 不重启、不更换。
set -euo pipefail

die() { echo "安装检查失败：$*" >&2; exit 1; }
need_root() { [[ $(id -u) == 0 ]] || die '请使用 sudo 重新运行安装命令。'; }
need_command() { command -v "$1" >/dev/null || die "未找到 $1，请确认系统软件源和服务管理工具。"; }

detect_system() {
  kernel=$(uname -s)
  arch=$(uname -m)
  ID=unknown
  VERSION_ID=
  if [[ -r /etc/os-release ]]; then
    . /etc/os-release
  elif [[ -r /usr/lib/os-release ]]; then
    . /usr/lib/os-release
  fi
  major=${VERSION_ID%%.*}
  echo "系统：${PRETTY_NAME:-$ID $VERSION_ID} ($kernel/$arch)"
}

rpm_engine() {
  # 临时软件源，不改宿主系统 repo 文件或全局 releasever。
  local family=$1 release=$2
  need_command dnf
  local base="https://mirrors.aliyun.com/docker-ce/linux/$family"
  dnf -y --repofrompath="lightout-docker-ce,$base/$release/$arch/stable" \
      --setopt=lightout-docker-ce.gpgcheck=1 --setopt="lightout-docker-ce.gpgkey=$base/gpg" \
      install docker-ce docker-ce-cli containerd.io docker-buildx-plugin
}

install_engine() {
  case "$ID:$major" in
    ubuntu:*|debian:*)
      need_command apt-get
      apt-get update
      DEBIAN_FRONTEND=noninteractive apt-get install -y --no-remove docker.io
      ;;
    alinux:4|alinux4:4) need_command dnf; dnf -y install moby ;;
    alinux:3|alinux3:3) rpm_engine centos 8 ;;
    centos:[89]|centos:10|rocky:[89]|rocky:10|almalinux:[89]|almalinux:10|anolis:[89])
      rpm_engine centos "$major" ;;
    rhel:[89]|rhel:10) rpm_engine rhel "$major" ;;
    fedora:*) need_command dnf; dnf -y install moby-engine ;;
    amzn:2023) need_command dnf; dnf -y install docker ;;
    *) die "当前系统 $ID $VERSION_ID 无自动安装规则。请先安装并启动 Docker Engine，再重试。" ;;
  esac
  need_command docker
  systemctl enable --now docker || die '启动 Docker 失败，请查看 systemctl status docker --no-pager。'
}

install_plugin() {
  # Docker 官方分发的 Linux amd64 插件。只取校验过的单个二进制，不安装 deb 或替换 Moby。
  python3 -I - <<'PY'
import hashlib, http.client, io, os, shutil, subprocess, tarfile, tempfile, time, urllib.request
from pathlib import Path

target = Path('/usr/local/lib/docker/cli-plugins/docker-compose')
if os.path.lexists(str(target)):
    raise SystemExit('已有 Compose 插件不可用，未覆盖 '+str(target)+'。请检查 docker compose version 的报错。')
filename = 'linux/debian/dists/bookworm/pool/stable/amd64/docker-compose-plugin_2.40.3-1~debian.12~bookworm_amd64.deb'
expected = '8e631e31b602ee93eed88d7df477781e43bb8d78a8ad3429531f594029034c2c'
for host in ('mirrors.aliyun.com/docker-ce', 'mirrors.tuna.tsinghua.edu.cn/docker-ce', 'download.docker.com'):
    print('下载 Docker Compose v2.40.3 · '+host, flush=True)
    try:
        deadline = time.monotonic() + 90
        package = bytearray()
        with urllib.request.urlopen('https://'+host+'/'+filename, timeout=20) as response:
            while len(package) < 16 * 1024 * 1024:
                block = response.read1(256 * 1024)
                if not block:
                    break
                package.extend(block)
                if time.monotonic() > deadline:
                    raise TimeoutError('镜像源下载超时')
        if hashlib.sha256(package).hexdigest()!=expected:
            raise ValueError('软件包 SHA-256 不匹配')
        break
    except (OSError, ValueError, http.client.HTTPException) as error:
        print('下载失败：'+str(error),flush=True)
else:
    raise SystemExit('无法取得经校验的 Compose 插件，请检查软件源网络后重试。现有 Docker 未更改。')

# deb 是 ar 封装。只有固定摘要的包能到达这里。
offset = 8
while offset + 60 <= len(package):
    header = package[offset:offset+60]
    size = int(header[48:58])
    offset += 60
    if header.startswith(b'data.tar'):
        break
    offset += size + size % 2
else:
    raise SystemExit('Compose 包缺少数据归档')
target.parent.mkdir(parents=True, exist_ok=True)
with tarfile.open(fileobj=io.BytesIO(package[offset:offset+size])) as arc, tempfile.TemporaryDirectory(dir=str(target.parent)) as work:
    plugin = Path(work)/'docker-compose'
    entry = next(f for f in arc if f.isfile() and f.name.endswith('/cli-plugins/docker-compose'))
    with plugin.open('xb') as out:
        shutil.copyfileobj(arc.extractfile(entry),out)
    plugin.chmod(0o755)
    subprocess.run([str(plugin),'version'],check=True)
    os.link(str(plugin),str(target))
PY
}

detect_system
if ! command -v docker >/dev/null; then
  need_root
  [[ $kernel == Linux && $arch == x86_64 ]] || die '此发行包支持 Linux x86_64。'
  echo '未检测到 Docker，安装引擎。'
  need_command systemctl
  install_engine
fi
docker --version
if ! docker info >/dev/null 2>&1; then
  need_root
  if [[ -z ${DOCKER_HOST:-} && -z ${DOCKER_CONTEXT:-} ]] && command -v systemctl >/dev/null && ! systemctl is-active --quiet docker; then
    echo 'Docker 服务未运行，尝试启动。'
    systemctl start docker || die '启动 Docker 失败，请查看 systemctl status docker --no-pager。'
  fi
  docker info >/dev/null || die '无法连接 Docker 服务，请检查服务状态、访问权限和 Docker 上下文。'
fi
if ! docker compose version >/dev/null 2>&1; then
  need_root
  [[ $kernel == Linux && $arch == x86_64 ]] || die '此平台需预装 Docker Compose 插件。'
  echo 'Docker 服务正常，单独安装 Compose 插件。'
  install_plugin
fi
docker compose version || die 'CLI 无法加载 Compose 插件，请检查 docker info 中的插件路径。'
help_text=$(docker compose up --help) || die '无法读取 Compose 功能列表。'
[[ "$help_text" == *--wait-timeout* ]] || die '现有 Compose 缺少 up --wait-timeout，请升级 Compose 插件。'
