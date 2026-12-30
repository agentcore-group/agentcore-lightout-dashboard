# AgentTeams Dashboard · 黑灯产线

黑灯产线是 AgentTeams 的研发协作与交付管理界面。你可以把需求分派给 Agent 团队，跟踪执行进度，查看关联代码、流水线运行记录和交付指标。

## 快速开始

| 部署方式 | 适用场景 | 数据库 |
| --- | --- | --- |
| [单台 ECS](#单台-ecs) | 下载预编译应用，在 ECS 上安装运行依赖 | 内置 PostgreSQL 16、RDS 或自建 PostgreSQL |
| [ECS 预构建镜像](#ecs-预构建镜像) | 直接拉取 Dashboard 镜像，跳过 npm 安装 | 随应用安装 PostgreSQL 16 |
| [ACK 或 ACS](#ack-或-acs) | 在已有 Kubernetes 集群中运行 | RDS PostgreSQL、自建 PostgreSQL 或集群内 PostgreSQL |

## 单台 ECS

在一台 Linux x86_64 服务器上安装 Dashboard。可使用内置或外部 PostgreSQL。支持 **Alibaba Cloud Linux 3 / 4、Ubuntu、Debian** 等发行版，至少 2 核、4 GB 内存和 40 GB 可用磁盘。

### 配置 ECS 安全组

新安装的 Dashboard 默认监听所有 IPv4 网卡（`0.0.0.0`）。实例需要有公网 IPv4 地址或已绑定的弹性公网 IP（EIP）。安装程序不会修改云上的安全组。

1. 在 [ECS 控制台](https://ecs.console.aliyun.com/) 选择实例所在地域，打开 **实例**，找到目标 ECS，记下公网 IP。
2. 打开该实例关联的**安全组**，进入安全组详情，选择 **入方向 → 增加规则**。
3. 按下表填写并保存。检查实例关联的其他安全组和现有规则，避免已有的宽泛规则允许任意来源访问管理界面。

| 字段 | 填写内容 |
| --- | --- |
| 授权策略 | 允许 |
| 协议类型 | 自定义 TCP |
| 端口范围（目的） | 单个端口 `8080`。如果界面要求填写范围，填 `8080/8080` |
| 授权对象（来源） | 访问者电脑所在网络的公网出口 IPv4 加 `/32`，例如 `203.0.113.8/32`，请换成实际地址。团队可使用可信办公网的出口网段 |
| 描述 | Dashboard 管理页面 |

只放行实际使用的端口。不要将来源设为 `0.0.0.0/0`，也无需开放 PostgreSQL 的 `5432`。详见[阿里云安全组操作指南](https://help.aliyun.com/zh/ecs/user-guide/start-using-security-groups)。

> 直接通过 HTTP 访问时，密码和会话信息没有传输加密。正式使用请配置 HTTPS，并限制访问来源。

### 一键安装

通过 SSH 登录 ECS，用 root 或有 sudo 权限的账号执行下面两条命令中的一条。无需私有镜像仓库账号。

**方式一 · 使用内置 PostgreSQL 16**

```bash
curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh -H 'Accept:application/vnd.github.raw' | bash
```

**方式二 · 使用 RDS 或自建 PostgreSQL**

```bash
curl -f https://api.github.com/repos/agentcore-group/agentcore-lightout-dashboard/contents/install.sh -H 'Accept:application/vnd.github.raw' | bash -s -- --external-pg
```

外接模式只启动 Dashboard，跳过 PostgreSQL 镜像和容器。请先准备好数据库，然后在交互式 SSH 终端按提示填写连接信息。密码隐藏输入，无需放进命令。

1. 创建专用空库和账号。账号需要在 `public` 下建表、建索引、执行迁移和读写数据。建议使用 PostgreSQL 16。
2. 使用阿里云 RDS 时，优先选择同一 VPC 的内网连接地址，将 ECS 私网 IP 加入 [RDS 白名单](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/configure-an-ip-address-whitelist-for-an-apsaradb-rds-for-postgresql-instance-1)。数据库主机只填域名，端口单独填写，默认 `5432`。
3. 填写数据库名、用户名和密码。SSL 模式默认 `verify-full`，会校验证书和域名。确保 [RDS 证书](https://help.aliyun.com/zh/rds/apsaradb-rds-for-postgresql/configure-ssl-encryption-for-an-apsaradb-rds-for-postgresql-instance)覆盖所填域名。使用私有 CA 时，输入 ECS 上 CA 公共证书的 PEM 文件路径。系统已信任该证书时直接回车。仅在可信隔离网络且数据库未启用 TLS 时考虑 `disable`，该模式会明文传输业务数据。

两种方式都通过 GitHub API 获取[安装脚本](install.sh)，从 `codeload.github.com` 下载固定版本的归档并校验安装文件，按需安装 Docker、Compose 和应用依赖。外接模式会先检查连接、数据库归属和建表权限。看到「验证通过」后即可登录。

安装目录为 `/opt/lightout`。重复执行安装命令会沿用已配置的外接库，不会切回内置库。修改连接信息请使用下方的 `config-db` 命令。

### 登录 Dashboard

1. 看安装输出的「浏览器访问」一行。默认端口为 `8080`。若端口冲突，安装程序会从 `8081–8099` 中选择可用端口并保存。例如选中 `8081` 时，请将刚添加的安全组规则改为 TCP `8081`，无需开放整段端口。
2. 在自己的电脑上打开 `http://<ECS公网IP>:<实际端口>/`。若终端未识别出公网地址，请用控制台里的公网 IPv4 或 EIP 替换占位符。例如 `http://203.0.113.42:8080/`。
3. 在 ECS 上执行下方命令获取初始密码，用账号 `admin` 登录。

```bash
sudo bash /opt/lightout/deploy.sh ecs password
```

<details>
<summary>已有实例如何切换到公网访问或仅本机访问</summary>

重复安装会保留已有监听地址。旧版只允许本机访问的实例，请先按上文限制安全组来源，再在 ECS 上执行以下命令。应用容器会短暂重启，继续使用原有端口、数据库和密钥。

```bash
sudo bash /opt/lightout/deploy.sh ecs up --bind 0.0.0.0
```

执行 `sudo bash /opt/lightout/deploy.sh ecs status` 查看实际端口映射。若显示 `0.0.0.0:8080->8080/tcp`，请通过 ECS 公网 IP 和端口 `8080` 访问。部分旧版安装器仍会打印本机地址，请以端口映射为准。

如需恢复仅本机访问，执行以下命令，并移除不再需要的安全组放行规则。

```bash
sudo bash /opt/lightout/deploy.sh ecs up --bind 127.0.0.1
```

</details>

### 安装后修改 PostgreSQL 配置

适用于上面的单台 ECS 安装方式。旧版若没有 `config-db`，先在原 ECS 上重跑一次默认安装命令更新部署工具。

**切换到外部库，或修改地址、账号、密码、证书**

```bash
sudo bash /opt/lightout/deploy.sh ecs config-db
```

按回车沿用方括号内的值，密码每次都要重新输入。连接检查通过后，输入 `YES` 确认切换。应用会短暂重启。取消或预检失败会保留原配置。新应用未通过健康检查时，程序会尝试用原配置恢复服务，请根据终端提示核对结果。

**切换连接不会迁移数据。** 选择空库会初始化新的 Dashboard。需要保留原业务数据时，请先暂停写入，将原库完整备份恢复到专用空库，再执行切换。请保留 `public.hd_installation` 表和原 ECS 的安装标识、主密钥。其他实例的数据库会被拒绝。切换前后的新增数据不会自动同步。

如果此前使用过内置库，切出后原 PostgreSQL 容器会停止，原数据卷保留。确认无需同步外部库的新数据后，可切回原内置库。

```bash
sudo bash /opt/lightout/deploy.sh ecs config-db --internal-pg
```

### 升级单机服务

在原 ECS 上重新执行上面的一键安装命令即可升级，外接库无需重新输入连接信息。命令始终读取默认分支的安装脚本，部署版本由脚本指定。应用容器会短暂重启，沿用现有数据库、密钥、端口和监听地址。首次登录后可在「个人设置」中修改默认邮箱 `admin@lightout.tech`。已自行设置的邮箱会保留。

### 管理单机服务

配置保存在版本目录外的 `/opt/lightout/.lightout/ecs.env`（权限 `600`），其中包含数据库密码、安装标识和主密钥。自定义 CA 副本位于同级 `db-ca/` 目录。请加密保管配置和数据库备份，不要将凭据提交到代码库。

查看数据库模式和容器状态、验证服务。

```bash
sudo bash /opt/lightout/deploy.sh ecs status
sudo bash /opt/lightout/deploy.sh ecs verify
```

以下备份命令仅适用于内置库。外部库请使用 RDS 备份或对实际数据库执行 `pg_dump`。

```bash
sudo bash /opt/lightout/deploy.sh ecs backup
```

<details>
<summary>安装遇到问题</summary>

- 公网无法访问时，在 ECS 运行 `sudo bash /opt/lightout/deploy.sh ecs status`。确认应用健康、宿主机映射为 `0.0.0.0` 和实际端口，再核对公网 IP、入方向端口、访问者公网出口 IP 及系统防火墙。可用[安全组规则检测](https://help.aliyun.com/zh/ecs/user-guide/safety-set-of-rules-to-detect)核对来源与端口。安装时的健康检查仅验证服务器内部服务。
- 如果入口脚本下载超时或连接重置，请检查 ECS 到 `api.github.com` 的出站 HTTPS（TCP 443）。若返回 403 或 429，可能是共享公网出口的匿名 API 请求额度已耗尽，请稍后重试。
- 如果卡在「正在下载 Dashboard 安装文件」，请检查 `codeload.github.com` 的 HTTPS 连通性。归档下载失败时会自动尝试 `api.github.com`。如果文件校验失败，安装会停止。
- 首次安装还需要能访问系统软件源、npm 软件源和至少一个容器镜像源。
- 已运行的 Docker 或 Moby 会直接复用。只有缺少 Compose 时才单独下载安装插件，不会重装引擎。若插件下载失败，请检查软件源网络。详见[支持的系统与安装方式](deploy/README.md#单机快速开始)。
- 安装程序优先复用本地镜像。缺少 Node 或 PostgreSQL 时，按 Amazon ECR Public（`public.ecr.aws`）、DaoCloud（`docker.m.daocloud.io`）、1ms（`docker.1ms.run`）、Docker Hub 的顺序分别尝试，使用固定的 Linux x86_64 镜像摘要。无需配置 Docker 加速器。若所有源均失败，请检查 Docker 服务的出站网络和磁盘空间。
- 镜像就绪后才会安装 npm 依赖。默认使用 `registry.npmmirror.com`，下载异常时重试 `registry.npmjs.org`。
- 如果下载中断，恢复网络后重新执行安装命令。若容器启动失败，可运行 `sudo bash /opt/lightout/v0.1.1/deploy.sh ecs logs` 查看日志。

</details>

## ECS 预构建镜像

适用于有 Dashboard 镜像读取权限的 Linux x86_64 ECS。与上面的安装方式二选一。请先[配置安全组](#配置-ecs-安全组)。脚本会检查并按需安装 Docker 和 Compose，直接拉取应用镜像 `registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1`（Dashboard v0.1.1）和 PostgreSQL 16，无需在 ECS 上构建镜像或运行 npm。

在 ECS 终端执行下面的镜像版安装命令。安装程序以 root 运行，可复用这台 ECS 上 root 的 Docker 登录。若私有镜像需要鉴权，按提示输入 ACR 用户名和访问密码。临时登录仅供本次拉取，不写入应用配置。

```bash
curl -fsSL https://raw.githubusercontent.com/agentcore-group/agentcore-lightout-dashboard/main/install.py | sudo python3 -I - image
```

访问安装输出中的 `http://<ECS公网IP>:<实际端口>/`。用户为 `admin`，用第一条命令获取初始密码。

```bash
sudo bash /opt/lightout-image/deploy.sh ecs password
sudo bash /opt/lightout-image/deploy.sh ecs status
sudo bash /opt/lightout-image/deploy.sh ecs verify
```

镜像版项目为 `lightout-image`，配置文件为 `/opt/lightout-image/.lightout/ecs.env`，数据卷为 `lightout-image_pgdata`。重复执行镜像版命令会复用该实例。原安装方式的用户请沿用原命令升级，在同一机器上改用此入口会创建独立空实例。

### Docker Compose 配置

ECS 一键命令会自动使用以下配置并注入镜像地址、端口、数据库密码和密钥。使用 ACK 或 ACS 请跳到[集群部署](#ack-或-acs)。

<!-- manifest: deploy/compose.yaml -->
```yaml
name: lightout
x-logs: &logs
  driver: json-file
  options: {max-size: "20m", max-file: "3"}
services:
  pg:
    image: ${PG_IMAGE:?}
    platform: ${HD_PLATFORM:?}
    restart: unless-stopped
    logging: *logs
    environment:
      POSTGRES_DB: heideng
      POSTGRES_USER: heideng
      POSTGRES_PASSWORD: ${DB_PASSWORD:?}
      TZ: UTC
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-h", "127.0.0.1", "-U", "heideng", "-d", "heideng"]
      interval: 5s
      timeout: 4s
      retries: 24
  app:
    image: ${APP_IMAGE:?}
    platform: ${HD_PLATFORM:?}
    restart: unless-stopped
    logging: *logs
    depends_on:
      pg: {condition: service_healthy}
    ports:
      - "${HD_BIND:?}:${HD_PORT:?}:8080"
    environment:
      DB_HOST: pg
      DB_PORT: "5432"
      DB_USER: heideng
      DB_NAME: heideng
      DB_PASSWORD: ${DB_PASSWORD:?}
      SECRET_MASTER_KEY: ${SECRET_MASTER_KEY:?}
      ADMIN_USERNAME: admin
      ADMIN_PASSWORD: ${ADMIN_PASSWORD:?}
      CODEGRAPH_WORKSPACE_DIR: /app/backend/data/codegraph
      WEBHOOK_PUBLIC_BASE_URL: ${HD_PUBLIC_URL:-}
      HD_INSTALLATION_ID: ${HD_INSTALLATION_ID:?}
    volumes:
      - codegraph:/app/backend/data
    stop_grace_period: 120s
    healthcheck:
      test: ["CMD", "node", "-e", "fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(x=>process.exit(x.db==='up'?0:1)).catch(()=>process.exit(1))"]
      interval: 10s
      timeout: 5s
      start_period: 30s
      retries: 12
volumes:
  pgdata: {}
  codegraph: {}
```

## ACK 或 ACS

[准备命名空间](#准备命名空间) · [外接 RDS 或自建 PostgreSQL](#外接-rds-或自建-postgresql) · [集群内 PostgreSQL](#集群内-postgresql) · [检查服务并登录](#检查服务并登录)

### 准备命名空间

两份清单都使用 `lightout` 命名空间，第一段 YAML 会创建它。按部署方式选择操作。

| 部署方式 | 如何处理命名空间 |
| --- | --- |
| 使用 `kubectl`，有命名空间管理权限 | 无需提前创建。提交完整清单即可，已有的 `lightout` 会复用。 |
| 控制台要求先选择命名空间 | 在目标集群创建或选中 `lightout`，然后从第一条 `---` **之后**的 `apiVersion: v1` 开始复制，保留后续所有分隔符。 |
| 只有命名空间内的权限 | 请集群管理员先创建 `lightout` 并授权。提交时同样跳过第一段 `kind: Namespace`，避免修改集群级资源。 |

需要提前创建时，打开 [ACK 命名空间管理](https://help.aliyun.com/zh/ack/ack-managed-and-ack-dedicated/user-guide/manage-namespaces-and-resource-quotas-1) 或 [ACS 命名空间与配额](https://help.aliyun.com/zh/cs/user-guide/manage-namespaces-and-quotas)，也可以在确认目标集群后运行 `kubectl create namespace lightout`。已存在时跳过此命令。

集群需支持 Linux amd64，且能拉取私有镜像 `registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1`（Dashboard v0.1.1）。请确认 [ACK](https://help.aliyun.com/zh/ack/product-overview/aliyun-acr-credential-helper) 或 [ACS](https://help.aliyun.com/zh/cs/user-guide/exempting-the-miracular-acr-image) 免密组件覆盖 `lightout` 中的 `default` 和 `lightout-init` 两个服务账号。若配置免密组件或导入数据库 CA 时需选择命名空间，请先创建它。

### 选择数据库并部署

**两份数据库清单只选一份。** 按上表确定复制范围，在控制台 YAML 编辑器里粘贴并修改参数后提交。不要在同一命名空间交替应用两份清单。

也可以在终端用 `kubectl config current-context` 核对目标集群，再运行以下命令。粘贴配置好的 YAML，按回车后在空行按 Ctrl+D 提交。

```bash
kubectl apply --server-side -f -
```

#### 外接 RDS 或自建 PostgreSQL

准备集群可访问的专用空库。在 YAML 顶部填写 `lightout-db` 中的主机、端口、用户名、库名和密码。默认校验 TLS 证书及主机名。请勿把包含真实密码的清单提交到仓库。使用私有 CA 时，请先按[集群部署指南](deploy/kubernetes/README.md)配置证书。

<!-- manifest: deploy/kubernetes/lightout.yaml -->
```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: lightout
---
apiVersion: v1
kind: Secret
metadata:
  name: lightout-db
  namespace: lightout
type: Opaque
# 在本地副本填写专用空库的连接参数。请勿提交或分享含密码的文件。
stringData:
  DB_HOST: pg.example.invalid
  DB_PORT: "5432"
  DB_USER: lightout
  DB_NAME: lightout
  DB_PASSWORD: REPLACE_ME
  PGSSLMODE: verify-full
---
apiVersion: v1
# 保留已有密钥。仅在首次安装时由 Job 填充 data。
kind: Secret
metadata:
  name: lightout-config
  namespace: lightout
type: Opaque
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: lightout-init
  namespace: lightout
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: lightout-init
  namespace: lightout
rules:
  - apiGroups:
      - ""
    resources:
      - secrets
    resourceNames:
      - lightout-config
    verbs:
      - get
      - patch
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: lightout-init
  namespace: lightout
subjects:
  - kind: ServiceAccount
    name: lightout-init
    namespace: lightout
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: lightout-init
---
apiVersion: batch/v1
kind: Job
metadata:
  name: lightout-init
  namespace: lightout
spec:
  backoffLimit: 6
  template:
    spec:
      serviceAccountName: lightout-init
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: init
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          command:
            - node
            - -e
            - |
              const fs = require('node:fs'), https = require('node:https');
              const dir = '/var/run/secrets/kubernetes.io/serviceaccount/';
              const read = name => fs.readFileSync(dir + name, 'utf8');
              const path = '/api/v1/namespaces/' + read('namespace').trim() + '/secrets/lightout-config';
              function api(method, body) {
                return new Promise((resolve, reject) => {
                  const req = https.request({
                    hostname: 'kubernetes.default.svc', path, method, ca: read('ca.crt'),
                    headers: {Authorization: 'Bearer ' + read('token'), 'Content-Type': 'application/json-patch+json'}
                  }, res => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                      if (res.statusCode !== 200) return reject(Error('Secret API HTTP ' + res.statusCode));
                      try { resolve(JSON.parse(data)); } catch { reject(Error('Secret API response invalid')); }
                    });
                  });
                  req.setTimeout(15000, () => req.destroy(Error('Secret API timeout')));
                  req.on('error', reject);
                  req.end(body && JSON.stringify(body));
                });
              }
              async function init() {
                const s = await api('GET');
                const sizes = {ADMIN_PASSWORD:16, SECRET_MASTER_KEY:32, HD_INSTALLATION_ID:16};
                if (Object.keys(s.data || {}).length) {
                  for (const [key,n] of Object.entries(sizes)) {
                    const value = Buffer.from(s.data[key] || '', 'base64').toString();
                    if (value.length !== 2*n || !/^[a-f0-9]+$/.test(value)) throw Error('Restore lightout-config');
                  }
                  return;
                }
                const data = {};
                for (const [key,n] of Object.entries(sizes)) {
                  data[key] = Buffer.from(require('node:crypto').randomBytes(n).toString('hex')).toString('base64');
                }
                await api('PATCH', [
                  {op:'test', path:'/metadata/resourceVersion', value:s.metadata.resourceVersion},
                  {op:'add', path:'/data', value:data}
                ]);
              }
              init().catch(err => { console.error(err.message); process.exitCode = 1; });
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
---
apiVersion: v1
kind: Service
metadata:
  name: lightout
  namespace: lightout
spec:
  selector:
    app: lightout
  ports:
    - name: tcp
      port: 8080
      targetPort: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: lightout
  namespace: lightout
spec:
  replicas: 1
  selector:
    matchLabels:
      app: lightout
  template:
    metadata:
      labels:
        app: lightout
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 120
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          ports:
            - containerPort: 8080
          env:
            - name: DB_HOST
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_HOST
            - name: DB_PORT
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PORT
            - name: DB_USER
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_USER
            - name: DB_NAME
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_NAME
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PASSWORD
            - name: PGSSLMODE
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: PGSSLMODE
            - name: SECRET_MASTER_KEY
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: SECRET_MASTER_KEY
            - name: ADMIN_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: ADMIN_PASSWORD
            - name: HD_INSTALLATION_ID
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: HD_INSTALLATION_ID
            - name: ADMIN_USERNAME
              value: admin
            - name: CODEGRAPH_WORKSPACE_DIR
              value: /work/codegraph
            - name: NODE_EXTRA_CA_CERTS
              value: /etc/lightout/ca/ca.pem
          resources:
            requests:
              cpu: "1"
              memory: 2Gi
            limits:
              cpu: "2"
              memory: 4Gi
          volumeMounts:
            - name: work
              mountPath: /work
            - name: db-ca
              mountPath: /etc/lightout/ca
              readOnly: true
          startupProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
            failureThreshold: 36
          livenessProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
          readinessProbe:
            exec:
              command:
                - node
                - -e
                - fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(x=>process.exit(x.db==='up'?0:1)).catch(()=>process.exit(1))
            periodSeconds: 10
            timeoutSeconds: 6
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          imagePullPolicy: IfNotPresent
      volumes:
        - name: work
          emptyDir: {}
        - name: db-ca
          configMap:
            name: lightout-db-ca
            optional: true
      initContainers:
        - name: wait-db
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          command:
            - node
            - -e
            - |
              const fail = () => process.exit(1);
              const env = process.env;
              if (!env.DB_PASSWORD || env.DB_PASSWORD === 'REPLACE_ME' || env.DB_HOST === 'pg.example.invalid') {
                console.error('Check lightout-db'); fail();
              }
              const socket = require('node:net').connect(Number(env.DB_PORT),env.DB_HOST);
              socket.setTimeout(5000,fail).on('error',fail).on('connect',()=>socket.end());
          env:
            - name: DB_HOST
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_HOST
            - name: DB_PORT
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PORT
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-db
                  key: DB_PASSWORD
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
  strategy:
    type: Recreate
```

#### 集群内 PostgreSQL

适用于快速体验。清单会创建单实例 PostgreSQL 16 和 40 GiB 持久卷，可能产生云盘费用。用 `kubectl get storageclass` 确认集群支持 `alicloud-disk-topology-alltype`，否则先修改 `storageClassName`。集群还需能拉取清单中的 PostgreSQL 镜像。

<!-- manifest: deploy/kubernetes/lightout-with-postgres.yaml -->
```yaml
apiVersion: v1
kind: Namespace
metadata:
  name: lightout
---
apiVersion: v1
# 保留已有密钥。仅在首次安装时由 Job 填充 data。
kind: Secret
metadata:
  name: lightout-config
  namespace: lightout
type: Opaque
---
apiVersion: v1
kind: ServiceAccount
metadata:
  name: lightout-init
  namespace: lightout
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata:
  name: lightout-init
  namespace: lightout
rules:
  - apiGroups:
      - ""
    resources:
      - secrets
    resourceNames:
      - lightout-config
    verbs:
      - get
      - patch
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata:
  name: lightout-init
  namespace: lightout
subjects:
  - kind: ServiceAccount
    name: lightout-init
    namespace: lightout
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: Role
  name: lightout-init
---
apiVersion: batch/v1
kind: Job
metadata:
  name: lightout-init
  namespace: lightout
spec:
  backoffLimit: 6
  template:
    spec:
      serviceAccountName: lightout-init
      restartPolicy: Never
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: init
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          command:
            - node
            - -e
            - |
              const fs = require('node:fs'), https = require('node:https');
              const dir = '/var/run/secrets/kubernetes.io/serviceaccount/';
              const read = name => fs.readFileSync(dir + name, 'utf8');
              const path = '/api/v1/namespaces/' + read('namespace').trim() + '/secrets/lightout-config';
              function api(method, body) {
                return new Promise((resolve, reject) => {
                  const req = https.request({
                    hostname: 'kubernetes.default.svc', path, method, ca: read('ca.crt'),
                    headers: {Authorization: 'Bearer ' + read('token'), 'Content-Type': 'application/json-patch+json'}
                  }, res => {
                    let data = '';
                    res.on('data', chunk => data += chunk);
                    res.on('end', () => {
                      if (res.statusCode !== 200) return reject(Error('Secret API HTTP ' + res.statusCode));
                      try { resolve(JSON.parse(data)); } catch { reject(Error('Secret API response invalid')); }
                    });
                  });
                  req.setTimeout(15000, () => req.destroy(Error('Secret API timeout')));
                  req.on('error', reject);
                  req.end(body && JSON.stringify(body));
                });
              }
              async function init() {
                const s = await api('GET');
                const sizes = {ADMIN_PASSWORD:16, SECRET_MASTER_KEY:32, HD_INSTALLATION_ID:16, DB_PASSWORD:24};
                if (Object.keys(s.data || {}).length) {
                  for (const [key,n] of Object.entries(sizes)) {
                    const value = Buffer.from(s.data[key] || '', 'base64').toString();
                    if (value.length !== 2*n || !/^[a-f0-9]+$/.test(value)) throw Error('Restore lightout-config');
                  }
                  return;
                }
                const data = {};
                for (const [key,n] of Object.entries(sizes)) {
                  data[key] = Buffer.from(require('node:crypto').randomBytes(n).toString('hex')).toString('base64');
                }
                await api('PATCH', [
                  {op:'test', path:'/metadata/resourceVersion', value:s.metadata.resourceVersion},
                  {op:'add', path:'/data', value:data}
                ]);
              }
              init().catch(err => { console.error(err.message); process.exitCode = 1; });
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: lightout-pgdata
  namespace: lightout
spec:
  accessModes:
    - ReadWriteOnce
  resources:
    requests:
      storage: 40Gi
  storageClassName: alicloud-disk-topology-alltype
---
apiVersion: v1
kind: Service
metadata:
  name: lightout-pg
  namespace: lightout
spec:
  selector:
    app: lightout-pg
  ports:
    - name: tcp
      port: 5432
      targetPort: 5432
  clusterIP: None
---
apiVersion: apps/v1
kind: StatefulSet
metadata:
  name: lightout-pg
  namespace: lightout
spec:
  replicas: 1
  selector:
    matchLabels:
      app: lightout-pg
  template:
    metadata:
      labels:
        app: lightout-pg
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 120
      securityContext:
        runAsNonRoot: true
        runAsUser: 70
        runAsGroup: 70
        fsGroup: 70
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: pg
          image: public.ecr.aws/docker/library/postgres@sha256:a21b89cba8b1d2fde2c32d6bf5b50d540ab370ac05e93dfc63ad36a8893341ae
          ports:
            - containerPort: 5432
          env:
            - name: POSTGRES_USER
              value: lightout
            - name: POSTGRES_DB
              value: lightout
            - name: POSTGRES_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: DB_PASSWORD
            - name: PGDATA
              value: /var/lib/postgresql/data/pgdata
            - name: TZ
              value: UTC
          resources:
            requests:
              cpu: 500m
              memory: 1Gi
            limits:
              cpu: "1"
              memory: 2Gi
          readinessProbe:
            exec:
              command:
                - pg_isready
                - -h
                - 127.0.0.1
                - -U
                - lightout
                - -d
                - lightout
            timeoutSeconds: 4
            periodSeconds: 5
          volumeMounts:
            - name: data
              mountPath: /var/lib/postgresql/data
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          imagePullPolicy: IfNotPresent
      volumes:
        - name: data
          persistentVolumeClaim:
            claimName: lightout-pgdata
  serviceName: lightout-pg
---
apiVersion: v1
kind: Service
metadata:
  name: lightout
  namespace: lightout
spec:
  selector:
    app: lightout
  ports:
    - name: tcp
      port: 8080
      targetPort: 8080
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: lightout
  namespace: lightout
spec:
  replicas: 1
  selector:
    matchLabels:
      app: lightout
  template:
    metadata:
      labels:
        app: lightout
    spec:
      automountServiceAccountToken: false
      terminationGracePeriodSeconds: 120
      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        fsGroup: 1000
        fsGroupChangePolicy: OnRootMismatch
        seccompProfile:
          type: RuntimeDefault
      containers:
        - name: app
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          ports:
            - containerPort: 8080
          env:
            - name: DB_HOST
              value: lightout-pg
            - name: DB_PORT
              value: "5432"
            - name: DB_USER
              value: lightout
            - name: DB_NAME
              value: lightout
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: DB_PASSWORD
            - name: PGSSLMODE
              value: disable
            - name: SECRET_MASTER_KEY
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: SECRET_MASTER_KEY
            - name: ADMIN_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: ADMIN_PASSWORD
            - name: HD_INSTALLATION_ID
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: HD_INSTALLATION_ID
            - name: ADMIN_USERNAME
              value: admin
            - name: CODEGRAPH_WORKSPACE_DIR
              value: /work/codegraph
          resources:
            requests:
              cpu: "1"
              memory: 2Gi
            limits:
              cpu: "2"
              memory: 4Gi
          volumeMounts:
            - name: work
              mountPath: /work
          startupProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
            failureThreshold: 36
          livenessProbe:
            httpGet:
              port: 8080
              path: /healthz
            timeoutSeconds: 4
            periodSeconds: 10
          readinessProbe:
            exec:
              command:
                - node
                - -e
                - fetch('http://127.0.0.1:8080/api/health').then(r=>r.json()).then(x=>process.exit(x.db==='up'?0:1)).catch(()=>process.exit(1))
            periodSeconds: 10
            timeoutSeconds: 6
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          imagePullPolicy: IfNotPresent
      volumes:
        - name: work
          emptyDir: {}
      initContainers:
        - name: wait-db
          image: registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:v1
          command:
            - node
            - -e
            - |
              const fail = () => process.exit(1);
              const env = process.env;
              if (!env.DB_PASSWORD || env.DB_PASSWORD === 'REPLACE_ME' || env.DB_HOST === 'pg.example.invalid') {
                console.error('Check lightout-db'); fail();
              }
              const socket = require('node:net').connect(Number(env.DB_PORT),env.DB_HOST);
              socket.setTimeout(5000,fail).on('error',fail).on('connect',()=>socket.end());
          env:
            - name: DB_HOST
              value: lightout-pg
            - name: DB_PORT
              value: "5432"
            - name: DB_PASSWORD
              valueFrom:
                secretKeyRef:
                  name: lightout-config
                  key: DB_PASSWORD
          securityContext:
            allowPrivilegeEscalation: false
            capabilities:
              drop:
                - ALL
          resources:
            requests:
              cpu: 250m
              memory: 512Mi
            limits:
              cpu: 250m
              memory: 512Mi
  strategy:
    type: Recreate
```

### 检查服务并登录

首次安装的 Job 自动生成管理员密码和主密钥。以下命令依次等待初始化、检查应用、显示管理员密码并打开本地访问端口。请在私人终端查看密码。

```bash
kubectl -n lightout wait --for=condition=complete job/lightout-init --timeout=5m
kubectl -n lightout rollout status deployment/lightout --timeout=10m
kubectl -n lightout get secret lightout-config -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d && echo
kubectl -n lightout port-forward svc/lightout 18080:8080
```

保持终端运行，在本机打开 [Dashboard](http://127.0.0.1:18080/)，使用 `admin` 和上一步的密码登录。

## 创建第一条产线

1. 在「产线管理」中创建产线，并切换到该产线。
2. 在「系统配置 → 数据源接入」中配置服务连接。在「代码库」和「流水线」中选择这条产线使用的资源。
3. 在「Agent 团队」中导入团队，确认成员与岗位。
4. 在「需求管理」中新建需求并分派，回到「产线总览」查看执行进度。

更多安装选项、备份恢复和故障排查见[部署与运维指南](deploy/README.md)。
