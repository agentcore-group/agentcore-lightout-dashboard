"""Lightout ECS 一键安装入口。发布流程见 deploy/RELEASE.md。"""
import hashlib
import http.client
import sys
import urllib.request

BASE = "https://raw.githubusercontent.com/agentcore-group/agentcore-lightout-dashboard"
REVISION = "a533e507689a9bf3109c3d781805bf04fcbdd8bc"
INSTALLER = ("release/install.py", "790d24659a6cf7618f5e3aee6fc39b228559a9257a556fe11a1619e43563cfb1")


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
