#!/usr/bin/env bash
set -eu
umask 077
command -v python3 >/dev/null || { echo '请先安装 Python 3.6 或更高版本' >&2; exit 1; }
exec python3 -B "$(dirname "$0")/deploy/main.py" "$@"
