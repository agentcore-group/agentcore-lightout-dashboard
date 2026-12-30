"""Lightout ECS 一键安装入口。发布流程见 deploy/RELEASE.md。"""
import getpass
import hashlib
import http.client
import sys
import urllib.request
import warnings

BASE = "https://raw.githubusercontent.com/agentcore-group/agentcore-lightout-dashboard"
REVISION = "b80306375851f962e22baf790e0faf707b48d667"
INSTALLERS = {
    "default": ("release/install.py", "5ab83a12b962cc33b7b08d362d7e143f8b530fea7dbda5aecce136f01ed94339"),
    "image": ("deploy/image.py", "f6b89ed19bf2a52af4688e222c5e82476baced2693ec213f0a2fbf7b7f8c6624"),
}


def main(args):
    if args and args != ["image"]:
        raise SystemExit("默认安装无需参数，使用预构建镜像请指定 image。")
    path, expected = INSTALLERS["image" if args else "default"]
    url = "/".join((BASE, REVISION, path))
    try:
        with urllib.request.urlopen(url, timeout=90) as response:
            source = response.read()
    except (OSError, http.client.HTTPException) as exc:
        raise SystemExit("无法下载 {}，请检查网络后重试。{}".format(path, exc))
    if hashlib.sha256(source).hexdigest() != expected:
        raise SystemExit("安装脚本校验失败，已停止安装。")

    # curl 管道占用了标准输入。镜像版可能需要读取 ACR 登录信息。
    if args and not sys.stdin.isatty():
        try:
            sys.stdin = open("/dev/tty", encoding="utf-8")
        except OSError:
            pass  # 无终端时仍可复用已有的 Docker 登录。
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            exec(compile(source, path, "exec"), {"__name__": "__main__", "ref": REVISION})
        except getpass.GetPassWarning:
            raise SystemExit("终端无法隐藏密码，请在交互式 SSH 终端重试。")


if __name__ == "__main__":
    main(sys.argv[1:])
