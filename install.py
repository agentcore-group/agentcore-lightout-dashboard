"""Lightout ECS 一键安装入口。发布流程见 deploy/RELEASE.md。"""
import hashlib
import http.client
import sys
import urllib.request

BASE = "https://raw.githubusercontent.com/agentcore-group/agentcore-lightout-dashboard"
REVISION = "b80306375851f962e22baf790e0faf707b48d667"
INSTALLER = ("release/install.py", "5ab83a12b962cc33b7b08d362d7e143f8b530fea7dbda5aecce136f01ed94339")


def main(args):
    if args:
        raise SystemExit("此入口不接受参数。请使用 README 中的单台 ECS 安装命令。")
    path, expected = INSTALLER
    url = "/".join((BASE, REVISION, path))
    try:
        with urllib.request.urlopen(url, timeout=90) as response:
            source = response.read()
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit("无法下载 {}，请检查网络后重试。{}".format(path, exc))
    if hashlib.sha256(source).hexdigest() != expected:
        raise SystemExit("安装脚本校验失败，已停止安装。")

    exec(compile(source, path, "exec"), {"__name__": "__main__", "ref": REVISION})


if __name__ == "__main__":
    main(sys.argv[1:])
