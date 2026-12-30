"""ECS 镜像安装入口。只获取 Compose 和运维脚本，不下载应用包。"""
import fcntl
import http.client
import getpass
import os
from pathlib import Path
import platform
import re
import subprocess
import sys
import tempfile
import time

APP = 'registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1'
PG = '/postgres@sha256:a21b89cba8b1d2fde2c32d6bf5b50d540ab370ac05e93dfc63ad36a8893341ae'
SOURCES = ('public.ecr.aws/docker/library', 'docker.m.daocloud.io/library',
           'docker.1ms.run/library', 'docker.io/library')
FILES = ('main.py', 'compose.yaml', 'smoke.cjs', 'install-docker.sh')
ENTRY = '''import shlex, sys
from pathlib import Path
here = Path(__file__).resolve().parent
sys.path.insert(0, str(here))
import main
main.STATE = here.parent.parent / ".lightout"
main.CLI = "sudo bash " + shlex.quote(str(main.STATE.parent / "deploy.sh"))
main.APP = "lightout-image"
if sys.argv[1:2] != ["ecs"] or any(x.startswith("--proj") for x in sys.argv):
    raise SystemExit("请使用 deploy.sh ecs [status|verify|password|logs|backup|stop|up]")
sys.argv.extend(["--project", main.APP])
main.entry()
'''.encode()


def download(name):
    if not re.fullmatch('[0-9a-f]{40}', ref):
        raise SystemExit('请使用固定的 GitHub 提交号')
    for delay in (1, 2, 0):
        conn = http.client.HTTPSConnection('raw.githubusercontent.com', timeout=90)
        try:
            conn.request('GET', '/agentcore-group/agentcore-lightout-dashboard/' + ref + '/deploy/' + name)
            reply = conn.getresponse()
            if reply.status != 200:
                raise OSError('HTTP ' + str(reply.status))
            body = reply.read()
            if not body:
                raise OSError('下载文件为空')
            return body
        except (OSError, http.client.HTTPException) as exc:
            if not delay:
                raise SystemExit('无法下载 ' + name + '：' + str(exc))
            time.sleep(delay)
        finally:
            conn.close()


def login_and_pull(image):
    registry = APP.split('/')[0]
    if not sys.stdin.isatty():
        raise SystemExit('请先用 sudo docker login ' + registry + ' 登录私有仓库')
    print('镜像尚不可用。已登录时请检查仓库版本或网络，按回车退出。')
    username = input('ACR 用户名（仅本次拉取）: ').strip()
    if not username:
        raise SystemExit('未启动新容器')
    password = getpass.getpass('ACR 访问密码: ')
    with tempfile.TemporaryDirectory() as tmp:
        docker = ['docker', '--config', tmp]
        subprocess.run(docker + ['login', '--username', username, '--password-stdin', registry],
                       input=(password + '\n').encode(), check=True)
        subprocess.run(docker + ['pull', '--platform', 'linux/amd64', image], check=True, timeout=1800)
    return image


def resolve(images):
    for image in images:
        result = subprocess.run(['docker', 'image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image],
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if not result.returncode and result.stdout.strip() == b'linux/amd64':
            return image
    for image in images:
        try:
            subprocess.run(['docker', 'pull', '--platform', 'linux/amd64', image], check=True, timeout=1800)
            return image
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired):
            print('拉取失败', image.split('/')[0], flush=True)
    if images == [APP]:
        return login_and_pull(APP)
    raise SystemExit('请检查仓库拉取权限和网络。未启动新容器。')


def install(root, revision, fetch):
    if not re.fullmatch('[a-f0-9]{40}', revision):
        raise SystemExit('请使用固定提交')
    os.umask(0o077)
    for path in (root, root/'.lightout'):
        path.mkdir(mode=0o700, exist_ok=True)
        if path.is_symlink() or path.stat().st_uid != os.geteuid() or path.stat().st_mode & 0o077:
            raise SystemExit('部署目录须为当前用户独有的真实目录：' + str(path))
    with (root/'.install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        dest = root/revision
        if dest.is_symlink():
            raise SystemExit('部署目录不能是符号链接')
        if not dest.exists():
            print('1/4 获取部署文件', flush=True)
            with tempfile.TemporaryDirectory(dir=str(root)) as tmp:
                stage = Path(tmp)/'bundle'
                scripts = stage/'deploy'
                scripts.mkdir(parents=True)
                for name in FILES:
                    (scripts/name).write_bytes(fetch(name))
                (scripts/'entry.py').write_bytes(ENTRY)
                stage.rename(dest)
        print('2/4 检查 Docker 和 Compose', flush=True)
        subprocess.run(['bash', str(dest/'deploy/install-docker.sh')], check=True)
        print('3/4 检查 Dashboard 和 PostgreSQL 镜像', flush=True)
        image = resolve([APP])
        pg = resolve([host + PG for host in SOURCES])
        print('4/4 启动服务并验证', flush=True)
        subprocess.run(['python3', '-IB', str(dest/'deploy/entry.py'), 'ecs',
                        '--image', image, '--pg-image', pg], check=True)
        with tempfile.NamedTemporaryFile(dir=str(root), delete=False, mode='w') as out:
            out.write('#!/bin/bash\nexec python3 -IB "$(dirname "$0")/' + revision + '/deploy/entry.py" "$@"\n')
        os.replace(out.name, str(root/'deploy.sh'))


if __name__ == '__main__':
    if sys.platform != 'linux' or platform.machine() != 'x86_64' or os.geteuid():
        raise SystemExit('请在 Linux x86_64 ECS 上使用 sudo 执行安装命令')
    try:
        install(Path('/opt/lightout-image'), ref, download)
    except (OSError, subprocess.SubprocessError) as exc:
        raise SystemExit('安装未完成，请检查上方错误后重新执行。' + str(exc))
