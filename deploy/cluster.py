"""ACK / ACS 共用标准 Kubernetes 资源。预览只输出 Secret 引用。"""
import base64
import getpass
import json
import sys
import re
import secrets
import shlex
import subprocess

MANAGER = "lightout-cli"
LABEL = "app.kubernetes.io/managed-by"
SECRET = "lightout-config"


def resources(o):
    def obj(kind, name, spec):
        api = "apps/v1" if kind in ("Deployment","StatefulSet") else "v1"
        return dict(apiVersion=api,kind=kind,metadata=dict(name=name, namespace=o.namespace,
                    labels={LABEL:MANAGER}),spec=spec)

    def service(name, port, headless=False):
        spec = dict(selector={"app":name},ports=[dict(name="tcp",port=port,targetPort=port)])
        if headless:
            spec["clusterIP"] = "None"
        return obj("Service",name,spec)

    def env(key, name=None):
        return dict(name=name or key,valueFrom={"secretKeyRef":dict(name=SECRET,key=key)})

    def pod(name, uid, container, volumes):
        spec = dict(automountServiceAccountToken=False,terminationGracePeriodSeconds=120,
                    securityContext=dict(runAsNonRoot=True,runAsUser=uid,runAsGroup=uid,fsGroup=uid,
                                         fsGroupChangePolicy="OnRootMismatch",seccompProfile={"type":"RuntimeDefault"}),
                    containers=[container],volumes=volumes)
        if o.pull_secret:
            spec["imagePullSecrets"] = [dict(name=o.pull_secret)]
        container.update(securityContext=dict(allowPrivilegeEscalation=False,capabilities={"drop":["ALL"]}),
                         imagePullPolicy="IfNotPresent")
        return dict(replicas=1,selector={"matchLabels":{"app":name}},
                    template=dict(metadata={"labels":{"app":name}},spec=spec))

    result = []
    if o.db == "internal":
        pvc = dict(accessModes=["ReadWriteOnce"],resources={"requests":{"storage":"40Gi"}})
        if o.storage_class:
            pvc["storageClassName"] = o.storage_class
        result += [obj("PersistentVolumeClaim","lightout-pgdata",pvc),service("lightout-pg",5432,True)]
        path = "/var/lib/postgresql/data"
        pg = dict(name="pg",image=o.pg_image,ports=[dict(containerPort=5432)],
                  env=[env("DB_USER","POSTGRES_USER"),env("DB_NAME","POSTGRES_DB"),env("DB_PASSWORD","POSTGRES_PASSWORD"),
                       dict(name="PGDATA",value=path+"/pgdata"),dict(name="TZ",value="UTC")],
                  resources=dict(requests=dict(cpu="500m",memory="1Gi"),limits=dict(cpu="1",memory="2Gi")),
                  readinessProbe={"exec":{"command":["pg_isready","-h","127.0.0.1","-U","heideng","-d","heideng"]},
                                  "timeoutSeconds":4,"periodSeconds":5},
                  volumeMounts=[dict(name="data",mountPath=path)])
        spec = pod("lightout-pg",70,pg,[dict(name="data",persistentVolumeClaim={"claimName":"lightout-pgdata"})])
        spec.update(serviceName="lightout-pg")
        result.append(obj("StatefulSet","lightout-pg",spec))

    variables = [env(key) for key in ("DB_HOST","DB_PORT","DB_USER","DB_NAME","DB_PASSWORD",
                 "PGSSLMODE","SECRET_MASTER_KEY","ADMIN_PASSWORD","HD_INSTALLATION_ID")]
    variables += [dict(name="ADMIN_USERNAME",value="admin"),dict(name="CODEGRAPH_WORKSPACE_DIR",value="/work/codegraph")]
    if o.public_url:
        variables.append(dict(name="WEBHOOK_PUBLIC_BASE_URL",value=o.public_url))
    mounts = [dict(name="work",mountPath="/work")]
    volumes = [dict(name="work",emptyDir={})]
    if o.ca:
        variables.append(dict(name="NODE_EXTRA_CA_CERTS",value="/db-ca/ca.pem"))
        mounts.append(dict(name="ca",mountPath="/db-ca",readOnly=True))
        volumes.append(dict(name="ca",secret=dict(secretName=SECRET,items=[dict(key="ca.pem",path="ca.pem")])))
    live = dict(httpGet=dict(port=8080,path="/healthz"),timeoutSeconds=4,periodSeconds=10)
    ready = "fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(x=>process.exit(x.db==='up'?0:1)).catch(()=>process.exit(1))"
    app = dict(name="app",image=o.image,ports=[dict(containerPort=8080)],env=variables,
               resources=dict(requests=dict(cpu="1",memory="2Gi"),limits=dict(cpu="2",memory="4Gi")),
               volumeMounts=mounts,startupProbe=dict(live,failureThreshold=36),livenessProbe=live,
               readinessProbe={"exec":{"command":["node","-e",ready]},"periodSeconds":10,"timeoutSeconds":6})
    spec = pod("lightout",1000,app,volumes)
    spec.update(strategy={"type":"Recreate"})
    return result+[service("lightout",8080),obj("Deployment","lightout",spec)]


def cluster(o, run, require, image_name, private_file, credentials, smoke, build):
    def dns(name):
        return len(name)<=63 and re.fullmatch(r"[a-z0-9]([-a-z0-9]*[a-z0-9])?",name)
    require(dns(o.namespace) and not o.namespace.startswith("kube-"),"请使用独立的合法命名空间")
    require(1 <= o.port <= 65535,"端口范围为 1–65535")
    if o.action in ("render","up"):
        require(o.image and ":" in o.image.split("/")[-1] and not o.image.endswith(":latest"),
                "请使用 --image 指定已推送的版本镜像，避免 latest")
        image_name(o.image)
        image_name(o.pg_image)
        require(o.db=="external" or not (o.ca or o.db_file),"外部数据库请显式指定 --db external")
        if o.pull_secret:
            require(all(dns(s) for s in o.pull_secret.split(".")),"镜像 Secret 名称不合法")
        items = resources(o)
        if o.action == "render":
            print(json.dumps(dict(apiVersion="v1",kind="List",items=items),indent=2))
            return
    require(o.context and not o.context.startswith("-"),"请显式给出 --context 集群上下文")
    cmd = ["kubectl","--context",o.context,"-n",o.namespace]
    def k(*args,**kw):
        return run(*cmd,*args,**kw)

    def get(kind,name):
        s = k("get",kind,name,"--ignore-not-found","-o","json",capture=True)
        return json.loads(s) if s.strip() else None

    def verify():
        k("exec","deployment/lightout","-c","app","--","node","-e",smoke)

    if o.action == "status":
        return k("get","deployment,sts,pod,svc,pvc","-o","wide")
    if o.action == "password":
        value = k("get","secret",SECRET,"-o","jsonpath={.data.ADMIN_PASSWORD}",capture=True)
        print(base64.b64decode(value).decode())
        return
    if o.action == "verify":
        return verify()
    if o.action == "forward":
        return k("port-forward","--address","127.0.0.1","svc/lightout",str(o.port)+":8080")

    def external():
        if o.db_file:
            d = private_file(o.db_file)
        else:
            require(sys.stdin.isatty(), "非交互环境首次连接外部 PG 请传 --db-file")
            print("请使用专用空库，默认 TLS 严格验证。私有 CA 需加 --ca 文件路径。")
            d = {"DB_HOST":input("数据库地址 > ").strip(),
                 "DB_PORT":input("端口 [5432] > ").strip() or "5432",
                 "DB_NAME":input("数据库名称 [heideng] > ").strip() or "heideng",
                 "DB_USER":input("数据库用户 > ").strip(),
                 "DB_PASSWORD":getpass.getpass("数据库密码（不回显） > ")}
        keys = {"DB_HOST","DB_PORT","DB_NAME","DB_USER","DB_PASSWORD"}
        require(keys<=d.keys()<=keys|{"PGSSLMODE"} and all(d.values()), "请检查外部 PG 配置项")
        require(d["DB_PORT"].isdigit() and 1<=int(d["DB_PORT"])<=65535, "无效的 PG 端口")
        require(d["DB_NAME"] not in ("postgres","template0","template1"),"请预建专用空库")
        require(d.setdefault("PGSSLMODE","verify-full") in ("verify-full","disable"),"请使用 verify-full 或明确指定 disable")
        if o.ca:
            d["ca.pem"]=o.ca.read_text()
            require(d["PGSSLMODE"]=="verify-full" and "BEGIN CERTIFICATE" in d["ca.pem"] and "PRIVATE KEY" not in d["ca.pem"],"请提供 PEM 格式 CA 公共证书")
        return d

    print("部署目标",o.context,o.namespace,o.db,o.image,flush=True)
    db = external() if o.db_file else None
    if o.storage_class and o.db=="internal":
        k("get","storageclass",o.storage_class,"-o","name")
    namespace = get("namespace",o.namespace)
    old = get("secret",SECRET) if namespace else None
    if o.db=="external" and not old and not db:
        db = external()
    if o.build_push:
        require(o.image.count("/")>=2 and "." in o.image.split("/")[0],"请明确指定目标镜像仓库")
        build(o.image,"linux/amd64",True)
    if not namespace:
        require(not o.pull_secret,"请先在目标命名空间创建镜像拉取 Secret")
        k("create","namespace",o.namespace)
    if o.pull_secret:
        require(get("secret",o.pull_secret),"未找到镜像拉取 Secret")
    def owned(resource):
        return resource["metadata"].get("labels",{}).get(LABEL)==MANAGER

    existing = {}
    for obj in items:
        kind, name = obj["kind"],obj["metadata"]["name"]
        prev = get(kind,name)
        if prev:
            require(owned(prev), f"{kind}/{name} 已存在，不覆盖其他应用")
            existing[kind] = prev
    if old:
        require(owned(old) and old["metadata"]["labels"].get("lightout-db")==o.db,
                "原 Secret 归属或数据库模式不一致，禁止原地切换")
        saved = {a:base64.b64decode(b).decode() for a,b in old["data"].items()}
        if db:
            require(all(saved.get(a)==b for a,b in db.items()),"数据库参数与原 Secret 不符。请核对部署目标，凭证轮换需单独操作")
        if o.ca:
            require(saved.get("ca.pem")==o.ca.read_text(),"CA 与原 Secret 不一致")
        o.ca = "ca.pem" in saved
        items = resources(o)
        if o.db=="internal" and "StatefulSet" in existing:
            require("PersistentVolumeClaim" in existing, "原 PG 数据卷丢失，停止创建空库")
    else:
        require(not existing,"原 Secret 丢失，请恢复原配置")
        if o.db=="internal":
            db = dict(DB_HOST="lightout-pg",DB_PORT="5432",DB_USER="heideng",DB_NAME="heideng",
                      DB_PASSWORD=secrets.token_hex(24),PGSSLMODE="disable")
        require(db,"外部 PG 首次部署需要 --db-file")
        secret = dict(apiVersion="v1",kind="Secret",type="Opaque",stringData={**credentials(),**db},
                      metadata=dict(name=SECRET,namespace=o.namespace,labels={LABEL:MANAGER,"lightout-db":o.db}))
        # create 避免凭据被复制到 last-applied 注解；错误不回显请求体。
        try:
            k("create","-f","-",data=json.dumps(secret),stderr=subprocess.PIPE)
        except subprocess.CalledProcessError:
            raise SystemExit("创建 Secret 失败，请检查命名空间权限和并发安装")
    for obj in items:
        kind = obj["kind"]
        if kind=="PersistentVolumeClaim" and kind in existing:
            if o.storage_class:
                require(existing[kind]["spec"].get("storageClassName")==o.storage_class,"已有卷的 StorageClass 不同")
            continue
        k("apply","-f","-",data=json.dumps(obj))
        if kind in ("StatefulSet","Deployment"):
            k("rollout","status",kind.lower()+"/"+obj["metadata"]["name"],"--timeout=420s")
    verify()
    prefix = o.cli+" "+o.target+" {action} --context "+shlex.quote(o.context)+" -n "+o.namespace
    print("访问前执行",prefix.replace("{action}","forward"))
    print("查看 admin 初始密码",prefix.replace("{action}","password"))
