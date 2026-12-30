"""黑灯产线部署入口。仅使用 Python 标准库。"""
import argparse
import errno
import http.client
import fcntl
import ipaddress
import json
import shlex
import zipimport
import os
from pathlib import Path
import re
import secrets
import socket
import subprocess
import sys
import tempfile
from urllib.parse import urlsplit

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent


# 同一份部署逻辑用于源码与发布的 Python 单文件安装器。
def resource(name):
    if isinstance(__loader__, zipimport.zipimporter):
        return __loader__.get_data(name).decode("utf-8")
    return (HERE / name).read_text(encoding="utf-8")


RELEASE = json.loads(resource("release.json")) if isinstance(__loader__, zipimport.zipimporter) else None
CLI = "python3 -I " + shlex.quote(str(Path(sys.argv[0]).resolve())) if RELEASE else "bash deploy.sh"
STATE = Path.home() / ".local/share/lightout" if RELEASE else ROOT / ".lightout"
REGISTRY = "public.ecr.aws/docker/library"
DEFAULT_PG = REGISTRY + "/postgres:16-alpine"
DEFAULT_APP = "lightout-dashboard:source"
SMOKE = resource("smoke.cjs")
APP = "lightout"


def require(ok, message):
    if not ok:
        raise SystemExit(message)


def run(*cmd, capture=False, data=None, **kwargs):
    return subprocess.run(cmd, stdout=subprocess.PIPE if capture else None,
                          universal_newlines=True, input=data, check=True, **kwargs).stdout


def credentials():
    return dict(ADMIN_PASSWORD=secrets.token_hex(16), SECRET_MASTER_KEY=secrets.token_hex(32),
                HD_INSTALLATION_ID=secrets.token_hex(16))


def private_file(path):
    require(path.is_file() and not path.is_symlink(), f"缺少普通文件 {path}")
    require(not path.stat().st_mode & 0o077, f"请先限制文件权限 chmod 600 {path}")
    result = {}
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        key, sep, value = line.partition("=")
        require(sep and key not in result and re.fullmatch("[A-Z_]+", key), "配置文件格式错误或有重复键")
        result[key] = value
    return result


def save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def image_name(name):
    require(re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9./_:@-]+", name), "镜像地址格式不正确")
    return name


def build(image, platform, push=False):
    require(not RELEASE, "发布安装器仅支持预构建镜像")
    args = ["docker", "build", "--platform", platform, "-t", image]
    for key in ("NODE_IMAGE", "NPM_REGISTRY", "COMMIT_SHA", "APT_MIRROR"):
        if os.getenv(key):
            args.extend(["--build-arg", key])
    if not os.getenv("APT_MIRROR"):
        args.extend(["--build-arg", "APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn"])
    run(*args, str(ROOT))
    if push:
        run("docker", "push", image)


def port_busy(bind, port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind((bind, port))
        except OSError as error:
            if error.errno == errno.EADDRINUSE:
                return True
            raise
    return False


def compose_up(*cmd, **kwargs):
    # 保留 Compose 的实时进度，只截取最后几行用于识别 Docker 分配端口时的冲突。
    tail = ""
    with subprocess.Popen(cmd, stderr=subprocess.PIPE, universal_newlines=True, **kwargs) as proc:
        for line in proc.stderr:
            sys.stderr.write(line)
            tail = (tail + line)[-4096:]
        if proc.wait():
            raise subprocess.CalledProcessError(proc.returncode, cmd, stderr=tail)


def start_ecs(compose, settings, path, automatic):
    preferred = int(settings["HD_PORT"])
    ports = [preferred]
    if automatic:
        ports.extend(port for port in range(8080, 8100) if port != preferred)
    bind = settings["HD_BIND"]
    current = None
    for port in ports:
        address = f"{bind}:{port}"
        if bind in ("0.0.0.0", "127.0.0.1") and port_busy(bind, port):
            # 重跑时，本项目已运行的 app 自己占用的端口可继续使用。
            if current is None:
                current = ""
                if path.exists():
                    try:
                        current = compose("port", "app", "8080", capture=True, stderr=subprocess.DEVNULL).strip()
                    except subprocess.CalledProcessError:
                        pass  # 新建或启动失败的 app 尚未发布端口。
            # 同一实例从回环地址切换到全部网卡（或反向切换）时可以保留原端口。
            if not any(mapping.endswith(f":{port}") for mapping in current.splitlines()):
                require(automatic, f"{address} 已被占用，请用 ecs up --port 指定其他端口")
                continue
        if port != preferred:
            print(f"原端口 {preferred} 已占用，尝试 {address}", flush=True)
        settings["HD_PORT"] = str(port)
        # 创建卷之前持久化密钥。重试仅更新端口，不重新生成凭据。
        save(path, "".join(k+"="+v+"\n" for k,v in settings.items()))
        try:
            compose("up","-d","--no-build","--wait","--wait-timeout","240")
            return
        except subprocess.CalledProcessError as error:
            # 处理检查与启动之间的竞争，以及未启用 userland-proxy 的 Docker。
            lines = (error.stderr or "").lower().splitlines()
            if not automatic or not any(
                re.search(re.escape(address)+r"(?!\d)", line)
                and ("port is already allocated" in line or "address already in use" in line)
                for line in lines
            ):
                raise
    raise SystemExit("本机 8080–8099 端口均不可用，请指定其他空闲端口或释放端口后重试。")


def ecs_public_ip():
    """仅在阿里云 ECS 上尝试读取主网卡的公网 IPv4，元数据不可用不影响部署。"""
    hardware = Path("/sys/class/dmi/id")
    if not any((hardware/key).is_file() and b"alibaba" in (hardware/key).read_bytes().lower()
               for key in ("sys_vendor", "product_name")):
        return None

    def request(method, path, headers):
        # 固定的实例本地地址，不走代理、不跟随重定向、不访问外部 IP 查询服务。
        conn = http.client.HTTPConnection("100.100.100.200", timeout=1)
        try:
            conn.request(method, path, headers=headers)
            response = conn.getresponse()
            if response.status == 200:
                return response.read(1024).decode("ascii").strip()
        finally:
            conn.close()

    token = request("PUT", "/latest/api/token", {"X-aliyun-ecs-metadata-token-ttl-seconds":"30"})
    if not token:
        return None
    for field in ("eipv4", "public-ipv4"):
        value = request("GET", "/latest/meta-data/"+field, {"X-aliyun-ecs-metadata-token":token})
        if value:
            address = ipaddress.IPv4Address(value)
            if address.is_global and not address.is_multicast:
                return str(address)


def show_access(settings, suffix):
    bind, port = settings["HD_BIND"], settings["HD_PORT"]
    if bind == "0.0.0.0":
        try:
            public = ecs_public_ip()
        except (OSError, ValueError, http.client.HTTPException):
            public = None
        if not public:
            print("请将 <ECS公网IP> 替换为控制台中的公网 IPv4 或 EIP")
        print(f"浏览器访问 http://{public or '<ECS公网IP>'}:{port}/")
        print(f"请在 ECS 安全组入方向仅允许可信来源访问 TCP {port}。HTTP 为明文，生产环境请配置 HTTPS。")
    else:
        print(f"访问 http://{bind}:{port}/")
        if bind == "127.0.0.1":
            print(f"在本地电脑建立 SSH 隧道  ssh -N -L 18080:127.0.0.1:{port} 用户名@ECS地址")
    print(f"管理员 admin   查看密码 {CLI} ecs password{suffix}")


def ecs(opts):
    action = opts.action
    project = opts.project
    require(re.fullmatch("[a-z][a-z0-9-]{0,39}", project), "项目名仅支持小写字母、数字和短横线")
    suffix = "" if project == APP else " --project " + project
    state = STATE if project == APP else STATE / "instances" / project
    compose_file = state / "compose.yaml" if RELEASE else HERE / "compose.yaml"
    if opts.install_docker:
        require(action == "up","只有安装时才能指定 --install-docker")
        run("bash","-s",data=resource("install-docker.sh"))
    if action != "password":
        run("docker", "compose", "version", capture=True)
        run("docker", "info", "--format", "{{.ServerVersion}}", capture=True)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not state.is_symlink(), "部署配置目录不能是符号链接")
    lock = (state / "lock").open("a")
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if RELEASE and action != "password":
        save(compose_file,resource("compose.yaml"))
    path = state / "ecs.env"
    require(not path.is_symlink(), "部署配置文件不能是符号链接")
    fresh = not path.exists()
    if fresh:
        require(action == "up", f"请先运行 {CLI} ecs{suffix}")
        volumes = run("docker", "volume", "ls", "--format", "{{.Name}}", capture=True)
        require(project+"_pgdata" not in volumes.splitlines(),
                f"检测到原数据卷，请先将原 ecs.env 恢复到 {path}，不会重新生成密钥")
        cfg = dict(credentials(), DB_PASSWORD=secrets.token_hex(24))
    else:
        cfg = private_file(path)
    for name, size in (("ADMIN_PASSWORD",32), ("DB_PASSWORD",48), ("HD_INSTALLATION_ID",32), ("SECRET_MASTER_KEY",64)):
        require(re.fullmatch("[a-f0-9]{%d}" % size, cfg.get(name, "")), "配置缺失或格式错误，请恢复原 " + name)
    if action == "password":
        print(cfg["ADMIN_PASSWORD"])
        return
    require(action == "up" or not any((opts.port,opts.bind,opts.platform,opts.image,opts.pg_image,opts.public_url)),
            "变更部署参数请使用 ecs up")
    require(not opts.external_pg or action == "up", "修改外部数据库请使用 ecs config-db")
    require(not opts.internal_pg or action == "config-db", "切回内置库请使用 ecs config-db --internal-pg")
    require(cfg.get("HD_DB_MODE", "internal") in ("internal", "external"), "数据库模式无效")
    was_external = cfg.get("HD_DB_MODE") == "external"
    require(was_external or not any(k.startswith("EXTERNAL_") for k in cfg), "数据库模式缺失，请恢复原配置")
    changing = action == "config-db" or (opts.external_pg and not was_external)
    if changing or was_external:
        require(not RELEASE and (HERE / "compose-external.yaml").is_file(),
                "请使用 README 的单台 ECS 预编译安装入口更新部署工具")
        import ecs_pg
        require(not opts.pg_image, "外部数据库无需指定 --pg-image")
        require(action != "backup", "当前使用外部 PostgreSQL，请使用云数据库备份或对外部库执行 pg_dump。")
    if RELEASE and action == "up":
        opts.image = opts.image or RELEASE["image"]
        require(opts.image != DEFAULT_APP and not opts.image.endswith(":latest"), "请使用已发布的版本镜像")
    cfg.update(HD_PORT=str(opts.port if opts.port is not None else cfg.get("HD_PORT", "8080")),
               HD_BIND=opts.bind or cfg.get("HD_BIND","0.0.0.0" if fresh else "127.0.0.1"),
               HD_PLATFORM=opts.platform or cfg.get("HD_PLATFORM","linux/amd64"),
               APP_IMAGE=image_name(opts.image or cfg.get("APP_IMAGE",DEFAULT_APP)),
               PG_IMAGE=image_name(opts.pg_image or cfg.get("PG_IMAGE",DEFAULT_PG)),
               HD_PUBLIC_URL=opts.public_url if opts.public_url is not None else cfg.get("HD_PUBLIC_URL",""))
    ipaddress.IPv4Address(cfg["HD_BIND"])
    require(1 <= int(cfg["HD_PORT"]) <= 65535, "端口范围为 1–65535")
    require(cfg["HD_PLATFORM"] in ("linux/amd64","linux/arm64"), "无效的容器架构")
    settings = {key:value for key,value in cfg.items() if key in (
        "HD_PORT","HD_BIND","HD_PLATFORM","APP_IMAGE","PG_IMAGE","HD_PUBLIC_URL",
        "ADMIN_PASSWORD","DB_PASSWORD","HD_INSTALLATION_ID","SECRET_MASTER_KEY")}
    # 旧版在首次启动失败前也会写入默认 8080；保留其余已指定的端口。
    automatic = (opts.port is None and settings["HD_BIND"] in ("0.0.0.0","127.0.0.1")
                 and not settings["HD_PUBLIC_URL"]
                 and cfg.get("HD_PORT_MODE", "auto" if settings["HD_PORT"] == "8080" else "fixed") == "auto")
    settings["HD_PORT_MODE"] = "auto" if automatic else "fixed"
    if RELEASE:
        require(cfg["HD_PLATFORM"]=="linux/amd64","本版本预构建镜像仅支持 linux/amd64")
    if was_external:
        settings["HD_DB_MODE"] = "external"
        settings.update({key: cfg[key] for key in ecs_pg.KEYS if key in cfg})
    previous = settings.copy()
    if changing:
        if opts.internal_pg:
            require(was_external, "当前已经使用内置 PostgreSQL")
            volumes = run("docker", "volume", "ls", "--format", "{{.Name}}", capture=True)
            require(project+"_pgdata" in volumes.splitlines(), "没有原内置库数据卷，已取消切换")
            for key in ecs_pg.KEYS + ("HD_DB_MODE",):
                settings.pop(key, None)
        else:
            settings["HD_DB_MODE"] = "external"
            settings.update(ecs_pg.prompt(state, previous))

    def compose(*args, selected=None, **kw):
        active = selected if selected is not None else settings
        file = compose_file
        env = dict(os.environ, **active)
        if active.get("HD_DB_MODE") == "external":
            file = HERE / "compose-external.yaml"
            env.update(ecs_pg.environment(state, active))
            # 外接库时保留原 pg 容器和数据卷，直到明确切回。
            env.update(COMPOSE_IGNORE_ORPHANS="true", COMPOSE_REMOVE_ORPHANS="false")
        runner = compose_up if args[0] == "up" else run
        return runner("docker", "compose", "--env-file", "/dev/null", "-p", project, "-f", str(file),
                      *args, env=env, **kw)
    external = settings.get("HD_DB_MODE") == "external"
    if action == "status":
        print("数据库", "外部 PostgreSQL" if external else "内置 PostgreSQL", flush=True)
        return compose("ps", "-a")
    if action == "logs":
        return compose("logs", "--tail", "100")
    if action == "stop":
        return compose("stop")
    if action == "backup":
        from datetime import datetime
        dst = state / datetime.now().strftime("heideng-%Y%m%d-%H%M%S.dump")
        with dst.with_suffix(".partial").open("xb") as out:
            subprocess.run(["docker","compose","--env-file","/dev/null","-p",project,"-f",str(compose_file),
                            "exec","-T","pg","pg_dump","-U","heideng","-Fc","heideng"],
                           env={**os.environ,**settings}, stdout=out, check=True)
        dst.with_suffix(".partial").rename(dst)
        print("已备份", dst, "请将原 ecs.env 与备份分别加密保存")
        return
    if action in ("up", "config-db"):
        if settings["HD_BIND"] == "0.0.0.0":
            print("Dashboard 将监听全部 IPv4 网卡，请确认安全组只放行可信来源。",flush=True)
        compose("config", "--quiet")
        if RELEASE:
            print("部署", RELEASE["tag"], settings["APP_IMAGE"],flush=True)
            # 先拉取缺少的镜像。拉取失败时保留原实例和原配置。
            compose("pull","--policy","missing")
        elif settings["APP_IMAGE"] == DEFAULT_APP:
            if (ROOT / "images.tar").is_file() and not (ROOT / "Dockerfile").exists():
                from package import digest
                require(cfg["HD_PLATFORM"]=="linux/amd64" and cfg["PG_IMAGE"]==DEFAULT_PG,
                        "离线包仅支持内置的 x86_64 镜像")
                require(digest(ROOT/"images.tar")== (ROOT/"images.sha256").read_text().strip(),
                        "离线包校验失败，请重新获取")
                run("docker","image","load","-i",str(ROOT/"images.tar"))
            else:
                require((ROOT / "Dockerfile").is_file(),"缺少 Dockerfile 或离线镜像")
                build(DEFAULT_APP, cfg["HD_PLATFORM"])
        if external:
            target = ecs_pg.preflight(compose, resource("check-pg.cjs"))
        if changing and not fresh:
            ecs_pg.confirm(target if external else "internal")
            ecs_pg.switch(compose, previous, settings, path, save)
        else:
            start_ecs(compose,settings,path,automatic)
    if not changing or fresh:
        compose("exec","-T","app","node","-e",SMOKE)
    show_access(settings,suffix)
    print("配置文件", path, "请保管好主密钥，并单独备份数据库")

def parse():
    p = argparse.ArgumentParser(prog=CLI,formatter_class=argparse.RawDescriptionHelpFormatter,description="黑灯产线 Dashboard 一键部署")
    if RELEASE:
        p.add_argument("--version",action="version",version=RELEASE["tag"]+"\n"+RELEASE["image"])
    subs = p.add_subparsers(dest="target")
    subs.required = True
    e = subs.add_parser("ecs",help="单机 Docker Compose")
    e.add_argument("action", nargs="?", default="up", choices=["up","status","logs","verify","password","stop","backup","config-db"])
    e.add_argument("--external-pg", action="store_true", help="单台 ECS 新装时使用外部 PostgreSQL")
    e.add_argument("--internal-pg", action="store_true", help="config-db 切回原内置 PostgreSQL")
    e.add_argument("--install-docker",action="store_true",help="Alibaba Cloud Linux 3 或 Ubuntu 首次安装 Docker 与 Compose")
    e.add_argument("--project", default=APP, help="隔离同一主机上的多套实例")
    e.add_argument("--port",type=int)
    e.add_argument("--bind", help="新实例默认 0.0.0.0，指定 127.0.0.1 可限制为本机访问")
    e.add_argument("--image",help="指定预构建镜像地址")
    e.add_argument("--pg-image")
    e.add_argument("--public-url", help="外部 Webhook 基地址")
    e.add_argument("--platform",choices=["linux/amd64","linux/arm64"])
    if not RELEASE:
        b = subs.add_parser("image", help="构建镜像，显式加 --push 才推送")
        b.add_argument("--image", required=True)
        b.add_argument("--push", action="store_true")
        b.add_argument("--platform",choices=["linux/amd64","linux/arm64"])
    for name in ("ack","acs"):
        k = subs.add_parser(name, help="部署到已有的 "+name.upper()+" 集群")
        k.add_argument("action", nargs="?", default="up", choices=["up","render","status","verify","password","forward"])
        k.add_argument("--image",default=RELEASE["image"] if RELEASE else None, help="已推送的应用镜像，含版本标签")
        k.set_defaults(build_push=False, cli=CLI)
        if not RELEASE:
            k.add_argument("--build-push",action="store_true",help="部署前构建并推送指定 ACR 标签")
        k.add_argument("--context",help="明确指定 kubectl 上下文")
        k.add_argument("-n","--namespace",default="lightout")
        k.add_argument("--db",choices=["internal","external"],default="internal")
        k.add_argument("--db-file",type=Path,help="外部 PG 连接文件")
        k.add_argument("--ca",type=Path,help="外部 PG 根证书 PEM")
        k.add_argument("--pg-image",default=DEFAULT_PG)
        k.add_argument("--storage-class",default="alicloud-disk-topology-alltype" if name=="acs" else None)
        k.add_argument("--pull-secret")
        k.add_argument("--public-url")
        k.add_argument("--port",type=int,default=8080,help="本地转发端口")
    return p.parse_args()


def main():
    require(sys.version_info >= (3,6), "请安装 Python 3.6+")
    os.umask(0o077)
    opts = parse()
    if getattr(opts,"public_url",None):
        u = urlsplit(opts.public_url)
        require(u.scheme in ("http","https") and u.hostname and not u.username and not u.password and
                re.fullmatch(r"https?://[A-Za-z0-9.-]+(:[0-9]+)?", opts.public_url),
                "外部地址请使用 http(s)://域名，可带端口，无尾斜杠")
    if opts.target == "ecs":
        ecs(opts)
    elif opts.target == "image":
        build(image_name(opts.image), opts.platform or "linux/amd64", opts.push)
    else:
        from cluster import cluster
        cluster(opts,run,require,image_name,private_file,credentials,SMOKE,build)


def entry():
    try:
        main()
    except KeyboardInterrupt:
        sys.exit("操作已取消")
    except subprocess.CalledProcessError as err:
        sys.exit(f"{err.cmd[0]} 执行失败，退出码 {err.returncode}。请检查上方提示和服务日志")
    except (OSError,ValueError) as err:
        sys.exit("部署失败 · "+str(err))


if __name__ == "__main__":
    entry()
