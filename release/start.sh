#!/bin/bash
set -euo pipefail
# 仅首次创建容器时安装仓库同步所需的系统工具。APT 校验 Debian 仓库签名。
if ! command -v git >/dev/null || ! command -v ssh >/dev/null || [[ ! -s /etc/ssl/certs/ca-certificates.crt ]]; then
  sources=/etc/apt/sources.list.d/debian.sources
  cp "$sources" /tmp/debian.original
  install_tools() {
    apt-get -o Acquire::Retries=1 -o Acquire::http::Timeout=15 update -qq &&
    DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends git openssh-client ca-certificates
  }
  sed -i 's|http://deb.debian.org|http://mirrors.tuna.tsinghua.edu.cn|g' "$sources"
  if ! install_tools; then
    cp /tmp/debian.original "$sources"
    install_tools
  fi
fi
install -d -m 0750 -o node -g node /app/backend/data/codegraph
chown node:node /app/backend/data
export HOME=/home/node
exec setpriv --reuid=node --regid=node --init-groups --no-new-privs /usr/local/bin/node /app/backend/dist/index.js
