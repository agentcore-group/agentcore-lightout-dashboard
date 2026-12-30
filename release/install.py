"""GitHub 发行版。入口按不可变提交号下载本文件并传入同一版本的读取函数。"""
import http.client
import hashlib
import io
import os
import platform
import re
import subprocess
import sys
import tarfile
import tempfile
import time
import fcntl
from pathlib import Path

# Docker Official Images 的 linux/amd64 平台清单。换源时始终校验同一份内容。
IMAGES = {
    'node': 'd20a7b8b4184bf74fe77499b5460a3d69e582bc733d50287e40c3fe791764851',  # 22.23.5-bookworm-slim
    'postgres': 'a21b89cba8b1d2fde2c32d6bf5b50d540ab370ac05e93dfc63ad36a8893341ae',  # 16.16-alpine3.25
}
SOURCES = ('public.ecr.aws/docker/library', 'docker.m.daocloud.io/library',
           'docker.1ms.run/library', 'docker.io/library')
APP_SHA = '07b6db0eb6d58bc933e61ed048df17115041e00962fc77fb5cc0aeeee989f703'
VERSION = '0.1.1'
MAIN_SHA = '34fbbc6023581da9560df39ce7c639d3cff8b1f43464704bf330b05095fc92ff'
ENTRY_SHA = '9c462f49a7e5935885b021bacc143d9acb88e530662cbbb4371243bb6b8366c6'
FILES = ('deploy/cluster.py', 'deploy/smoke.cjs', 'deploy/install-docker.sh')
PG_FILES = {
    'deploy/ecs_pg.py': 'cfe7b4b676ca6689075894445034de9e481e2e3a74d31c18c7eeaf71e542bcb9',
    'deploy/check-pg.cjs': '419cb4fcacdad07bc21ee9cf10bfe89832be6a098ce73c6d6e7a29546970190d',
    'release/compose-external.yaml': 'c49facb840f441a6cd7954878cb5b0debca8d3861365fa551653f1f0fbe8fdb0',
}

def run(*args):
    subprocess.run([str(arg) for arg in args], check=True)

def unpack(raw, dest):
    if hashlib.sha256(raw).hexdigest() != APP_SHA:
        raise SystemExit('应用包 SHA-256 校验失败，已停止安装')
    with tarfile.open(fileobj=io.BytesIO(raw),mode='r:xz') as archive:
        for member in archive:
            path = Path(member.name)
            if not member.isfile() or '..' in path.parts or path.parts[0] != 'app':
                raise SystemExit('应用包包含无效路径')
            out = dest/path
            out.parent.mkdir(parents=True,exist_ok=True)
            with out.open('xb') as f:
                f.write(archive.extractfile(member).read())

def cached(image):
    result = subprocess.run(['docker','image','inspect','--format','{{.Os}}/{{.Architecture}}',image],
                            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    return result.returncode == 0 and result.stdout.strip() == b'linux/amd64'

def resolve_image(name):
    refs = [source+'/'+name+'@sha256:'+IMAGES[name] for source in SOURCES]
    for image in refs:
        if cached(image):
            print('复用本地镜像', name, image.split('/')[0], flush=True)
            return image
    for i,image in enumerate(refs,1):
        host = image.split('/')[0]
        print('拉取 {} 镜像（{}/{}）· {}'.format(name,i,len(refs),host), flush=True)
        try:
            # Docker 自行处理连接和请求头超时。整次拉取需给低带宽 ECS 留够传输时间。
            subprocess.run(['docker','pull','--platform','linux/amd64',image],check=True,timeout=1800)
        except subprocess.TimeoutExpired:
            print(host, '拉取超时', flush=True)
        except subprocess.CalledProcessError:
            print(host, '拉取失败', flush=True)
        else:
            if cached(image):
                return image
            print(host, '本地未找到匹配的 linux/amd64 镜像', flush=True)
    raise SystemExit(name+' 镜像拉取失败，未启动应用。请检查 Docker 服务的出站 HTTPS、代理和磁盘空间，再重试安装。')

def runtime(external_pg=False):
    if external_pg:
        print('3/4 检查 Node 运行镜像，跳过内置 PostgreSQL', flush=True)
        return resolve_image('node'), None
    print('3/4 检查 Node 和 PostgreSQL 运行镜像',flush=True)
    return resolve_image('node'), resolve_image('postgres')

def prepare(dest, node):
    backend = dest/'app/backend'
    (backend/'data').mkdir(exist_ok=True)
    modules = backend/'node_modules'
    modules.mkdir()
    if os.geteuid() == 0:
        os.chown(modules, 1000, 1000)
    # 依赖安装进独立目录，容器看不到宿主机部署密钥。
    for registry in ('https://registry.npmmirror.com', 'https://registry.npmjs.org'):
        print('按锁文件安装 npm 依赖 · '+registry,flush=True)
        result = subprocess.run(['docker','run','--rm','--pull=never','--platform','linux/amd64','--user','node',
                '-v',str(backend)+':/app/backend:ro','-v',str(modules)+':/app/backend/node_modules',
                '-w','/app/backend',node,'npm','ci','--omit=dev','--ignore-scripts','--no-audit',
                '--no-fund','--fetch-retries=1','--fetch-retry-mintimeout=3000','--fetch-timeout=90000',
                '--registry='+registry,'--replace-registry-host=always'],stderr=subprocess.PIPE)
        error = result.stderr.decode('utf-8','replace')
        if error:
            print(error, file=sys.stderr, flush=True)
        if result.returncode == 0:
            return
        if result.returncode in (125,126,127):
            raise SystemExit('Docker 无法启动依赖安装容器或执行 npm，请检查上方 Docker 错误。')
        retryable = re.search(r'\b(?:ETIMEDOUT|ECONN\w+|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|'
                              r'FETCH_ERROR|ERR_SOCKET_TIMEOUT|EINTEGRITY|E403|E404|E429|E5\d\d)\b',error)
        if registry.endswith('npmjs.org') or not retryable:
            raise SystemExit('npm 依赖安装失败，请查看上方错误。')
        print('npm 镜像下载失败，使用 npm 官方源重试',flush=True)

def check_directory(path):
    if (path.is_symlink() or not path.is_dir() or path.stat().st_uid != os.geteuid()
            or path.stat().st_mode & 0o022):
        raise SystemExit('需要当前用户持有且其他用户不可写的真实目录：'+str(path))

def write_file(path, data):
    if path.is_symlink() or (path.exists() and not path.is_file()):
        raise SystemExit('拒绝覆盖非普通文件：'+str(path))
    if path.exists() and path.read_bytes() == data:
        return
    with tempfile.NamedTemporaryFile(dir=str(path.parent),delete=False) as f:
        f.write(data)
    os.replace(f.name,str(path))

def check_state(root, dest):
    state = root/'.lightout'
    if not os.path.lexists(str(state)):
        state.mkdir(mode=0o700)
    check_directory(state)
    # 只识别旧安装器创建的绝对路径链接。未知布局不能静默改用新配置。
    legacy = dest/'.lightout'
    if os.path.lexists(str(legacy)):
        if not legacy.is_symlink() or os.readlink(str(legacy)) != str(state):
            raise SystemExit('检测到未识别的旧配置目录，请核对并保留原有配置：'+str(legacy))

def install_entry(fetch, dest):
    # 只升级已发布的部署逻辑。避免在重试时覆盖现场定制的脚本。
    cli = dest/'deploy/main.py'
    if cli.is_symlink():
        raise SystemExit('拒绝使用符号链接：'+str(cli))
    current = hashlib.sha256(cli.read_bytes()).hexdigest() if cli.exists() else None
    if current != MAIN_SHA:
        if current not in (None,
                'bd50839d1736556f52b12e6105e395ecfc70ffe95a0de58ac8d31c3433b18e3c',
                '5f312b45e7250804d2ee84b7a1809991c1588d88096c8dbb9e8f4f990500e1df',
                '3f16e5c913ff4c0006c680a6336244bb02696a1f22998e2f012562e86fbc8c6d',
                'b9d575cc6914bea0bda7a9e89893a369085afd21c4263ff220fc920bf8fde754',
                '516507ff7c35694ff94c597dcd65e3153a2236b6142a5214d00c9d2141e4cc41',
                '8a762cc784c4a1a7d6fec751a2cc0cd82701eab749afe9f6caaa3106fae56fea'):
            raise SystemExit('部署脚本有本地修改，已保留原文件，请核对 '+str(cli))
        data = fetch('deploy/main.py')
        if hashlib.sha256(data).hexdigest() != MAIN_SHA:
            raise SystemExit('部署脚本 SHA-256 校验失败')
        write_file(cli,data)
    entry = dest/'deploy/entry.py'
    if entry.is_symlink():
        raise SystemExit('拒绝使用符号链接：'+str(entry))
    if not entry.exists() or hashlib.sha256(entry.read_bytes()).hexdigest() != ENTRY_SHA:
        data = fetch('release/entry.py')
        if hashlib.sha256(data).hexdigest() != ENTRY_SHA:
            raise SystemExit('部署入口 SHA-256 校验失败')
        write_file(entry,data)
    for name, expected in PG_FILES.items():
        target = dest/'deploy'/Path(name).name
        if target.is_symlink():
            raise SystemExit('拒绝使用符号链接：'+str(target))
        if target.is_file() and hashlib.sha256(target.read_bytes()).hexdigest() == expected:
            continue
        data = fetch(name)
        if hashlib.sha256(data).hexdigest() != expected:
            raise SystemExit(name + ' SHA-256 校验失败')
        write_file(target, data)
    write_file(dest/'deploy.sh', b'#!/bin/bash\nset -eu\numask 077\nexec python3 -IB "$(dirname "$0")/deploy/entry.py" "$@"\n')

def install(fetch, root, project='lightout', port=None, external_pg=False):
    os.umask(0o022)  # 只读的应用文件需要对容器内的非特权用户可读
    root = root.absolute()
    root.mkdir(mode=0o700,parents=True,exist_ok=True)
    check_directory(root)
    with (root/'.install.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        install_locked(fetch,root,project,port,external_pg)

def install_locked(fetch,root,project,port,external_pg):
    dest = root/('v'+VERSION)
    if os.path.lexists(str(dest)):
        check_directory(dest)
        check_directory(dest/'deploy')
    check_state(root,dest)
    state = root/'.lightout'
    if project != 'lightout':
        state = state/'instances'/project
    config = state/'ecs.env'
    if config.is_symlink():
        raise SystemExit('部署配置文件不能是符号链接')
    saved_external = config.is_file() and 'HD_DB_MODE=external' in config.read_text().splitlines()
    use_external = external_pg or saved_external
    if not dest.exists():
        with tempfile.TemporaryDirectory(dir=str(root)) as d:
            stage=Path(d)/'bundle'
            (stage/'deploy').mkdir(parents=True)
            print('1/4 下载预编译 Dashboard 并校验完整性',flush=True)
            unpack(fetch('release/app.tar.xz'),stage)
            for name in FILES:
                (stage/name).write_bytes(fetch(name))
            install_entry(fetch,stage)
            (stage/'app/start.sh').write_bytes(fetch('release/start.sh'))
            (stage/'deploy/compose.yaml').write_bytes(fetch('release/compose.yaml'))
            print('2/4 检查 Docker 和 Compose',flush=True)
            run('bash',stage/'deploy/install-docker.sh')
            node, pg = runtime(use_external)
            prepare(stage,node)
            stage.rename(dest)
    else:
        print('1/4 复用已下载的 Dashboard，检查部署入口',flush=True)
        install_entry(fetch,dest)
        print('2/4 检查 Docker 和 Compose',flush=True)
        # 旧版本地目录可能保留旧的检查逻辑。按本次固定的发行提交校验更新。
        check = dest/'deploy/install-docker.sh'
        if hashlib.sha256(check.read_bytes()).hexdigest() != '24e0797d5b75d2a22d5f84c3e2848f7d7bad88680737a060d7b29a4f134a7be2':
            write_file(check,fetch('deploy/install-docker.sh'))
        run('bash',check)
        node, pg = runtime(use_external)
    legacy = dest/'.lightout'
    if legacy.is_symlink():
        check_state(root,dest)
        legacy.unlink()  # 只移除旧链接，保留根目录下的配置、密钥和备份。
        print('已修复旧版配置路径，继续使用',root/'.lightout',flush=True)
    print('4/4 启动 Dashboard，等待健康检查',flush=True)
    args = ['bash',dest/'deploy.sh','ecs','--image',node,'--project',project]
    if use_external:
        args.append('--external-pg')
    else:
        args.extend(['--pg-image',pg])
    if port is not None:
        args.extend(['--port',port])
    run(*args)
    wrapper = '#!/bin/bash\nexec bash "$(dirname "$0")/v'+VERSION+'/deploy.sh" "$@"\n'
    write_file(root/'deploy.sh',wrapper.encode())

def main(fetch, external_pg=False):
    if sys.platform!='linux' or platform.machine()!='x86_64' or os.geteuid()!=0:
        raise SystemExit('请在 Linux x86_64 ECS 上使用 sudo 执行安装命令')
    try:
        install(fetch,Path('/opt/lightout'), external_pg=external_pg)
    except subprocess.CalledProcessError as e:
        raise SystemExit('安装未完成，请根据上面的错误提示处理后重新执行同一条安装命令。')
    except OSError as e:
        raise SystemExit('部署未完成，请检查上方日志并重试。'+str(e))
    print('查看管理员密码  sudo bash /opt/lightout/deploy.sh ecs password')

def download(name):
    if not re.fullmatch('[0-9a-f]{40}', ref):
        raise SystemExit('请使用固定的 GitHub 提交号')
    for delay in (1, 2, 0):
        conn = http.client.HTTPSConnection('raw.githubusercontent.com', timeout=90)
        try:
            conn.request('GET', '/agentcore-group/agentcore-lightout-dashboard/' + ref + '/' + name)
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


if __name__=='__main__':
    os.environ['LIGHTOUT_REVISION'] = ref
    main(download)
