# 在 ACK 或 ACS 上部署 Lightout

[返回快速开始](../../README.md)

[仓库首页](../../README.md#ack-或-acs)列出了完整 YAML。先[构建并推送自己的镜像](../../README.md#构建并推送镜像)，再复制一份清单，替换镜像地址并配置数据库。把修改后的 YAML 粘贴到集群控制台，或在终端运行 `kubectl apply --server-side -f -` 后粘贴，在空行按 Ctrl+D 提交。清单使用独立的 `lightout` 命名空间、一个 Dashboard 副本和集群内的 8080 服务。以下示例使用 Linux amd64。

## 准备命名空间

先用 `kubectl config current-context` 确认目标集群。完整清单会创建 `lightout` 命名空间。只有命名空间内权限时，请管理员预先创建并授权，提交清单时跳过第一段 Namespace。需要创建 Secret、ServiceAccount、Role、RoleBinding、Job、Service 和 Deployment 的权限。集群内 PostgreSQL 还需要 StatefulSet 和 PVC。

## 镜像与网络

构建机需要访问 Node.js 22 基础镜像、npm 和 Debian 软件源。如果使用内网源，可在首页 `docker buildx build` 命令末尾的 `.` 前按需添加下列参数。仓库登录地址应与推送地址匹配。

| 构建参数 | 默认值 | 替换要求 |
| --- | --- | --- |
| `--build-arg NODE_IMAGE=…` | `public.ecr.aws/docker/library/node:22-slim` | 使用对应的 Linux amd64 Debian slim 镜像 |
| `--build-arg NPM_REGISTRY=…` | `https://registry.npmjs.org` | 使用能提供锁文件所列依赖的 npm 源 |
| `--build-arg APT_MIRROR=…` | `http://deb.debian.org` | 填写提供 `/debian` 和 `/debian-security` 的镜像站根地址 |

如果构建停在 `apt-get update` 或下载 Debian 软件包时超时，可以用清华镜像源重试。在源码根目录沿用已登录的仓库和上一步的 `IMAGE`，只需重新执行构建命令。

```bash
docker buildx build --platform linux/amd64 -f Dockerfile \
  --build-arg APT_MIRROR=http://mirrors.tuna.tsinghua.edu.cn \
  -t "${IMAGE:?请先设置完整镜像地址}" --push .
```

集群需要能拉取你推送的 Dashboard 镜像。使用私有仓库时，先确认集群已获得拉取权限。选择集群内 PostgreSQL 时，还需能拉取 `public.ecr.aws` 上的 PostgreSQL 16 镜像或它的内网副本。详见 [ACS 镜像网络要求](https://help.aliyun.com/zh/cs/user-guide/container-mirror)。

首次部署时，在选中的 YAML 里将 `registry.example.com/your-team/lightout-dashboard:v0.1.1` 全部替换为实际镜像地址，共 3 处。

### 自动替换镜像地址

在推送镜像的同一终端、源码根目录下执行以下命令，使用 `IMAGE` 生成本地副本。命令会保留同名旧文件，如需再次生成，请更换输出文件名。

```bash
# 集群内 PostgreSQL 改用 deploy/kubernetes/lightout-with-postgres.yaml
MANIFEST=deploy/kubernetes/lightout.yaml
(umask 077 && mkdir -p .lightout && set -C &&
  sed "s|registry\.example\.com/your-team/lightout-dashboard:v0\.1\.1|${IMAGE:?请先设置已推送的镜像地址}|g" "$MANIFEST" > .lightout/cluster.yaml)
```

## 初始化

首次启动时，Job 在已有空 Secret `lightout-config` 中生成随机的管理员密码、主密钥和安装标识。内置数据库还会生成独立的数据库密码。Job 仅能读取和补写这一项 Secret。Dashboard 和 PostgreSQL 不挂载 Kubernetes API 令牌。请加密保管该 Secret 和数据库备份。

## 外接 RDS 或自建 PostgreSQL

复制[外接 PostgreSQL 清单](../../README.md#外接-rds-或自建-postgresql)，在顶部的 `lightout-db` 填写数据库主机、端口、用户名、库名、密码。密码含特殊字符时请加 YAML 引号。请勿把填写后的清单提交到仓库。使用同 VPC 可达的专用空库，允许 Pod 网段连接，授予建表、建索引、迁移权限。原有实例需要配套的安装标识和主密钥。

默认 `PGSSLMODE` 为 `verify-full`，使用证书对应的数据库域名。需要私有 CA 时，先确认 `lightout` 已创建，再执行以下命令。只提供 CA 公共证书。

```bash
kubectl -n lightout create configmap lightout-db-ca --from-file=ca.pem=./ca.pem
```

## 集群内 PostgreSQL

复制[集群内 PostgreSQL 清单](../../README.md#集群内-postgresql)。这会申请一块 40 GiB 云盘，可能产生费用。先用 `kubectl get storageclass` 检查存储类。清单使用 [ACS 云盘存储类](https://help.aliyun.com/zh/cs/user-guide/use-cloud-disk-dynamic-storage-volumes) `alicloud-disk-topology-alltype`。若 ACK 集群中没有该类，首次应用前修改 `storageClassName`。单实例适合体验，生产环境建议使用已有高可用数据库。

## 检查与登录

如果上面生成了本地副本，请先在 `.lightout/cluster.yaml` 中修改对应的数据库或存储配置，核对目标集群后执行 `kubectl apply --server-side -f .lightout/cluster.yaml`。已在控制台提交的用户可直接检查服务。

```bash
kubectl -n lightout wait --for=condition=complete job/lightout-init --timeout=5m
kubectl -n lightout rollout status deployment/lightout --timeout=10m
kubectl -n lightout get secret lightout-config -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d && echo
kubectl -n lightout port-forward svc/lightout 18080:8080
```

最后一条命令保持运行。在本机打开 [Dashboard](http://127.0.0.1:18080/)，使用 `admin` 和上一步输出的密码登录。请勿在共享终端显示密码。

- **启动失败** 使用 `kubectl -n lightout get pods,pvc` 和 `kubectl -n lightout get events --sort-by=.metadata.creationTimestamp`。镜像拉取失败时检查出站网络、镜像地址和节点架构，PVC 等待绑定检查存储类和可用区，数据库连接失败检查地址、白名单、密码及证书。修正数据库 Secret 后执行 `kubectl -n lightout rollout restart deployment/lightout`。

## 升级已有集群

确认数据库和 `lightout-config` 有可恢复的备份。用新版本源码和新标签[构建并推送镜像](../../README.md#构建并推送镜像)。在同一终端确认 `IMAGE` 是刚推送的完整地址，并核对 `kubectl config current-context` 指向目标集群。

只更新 Deployment 中的 `app` 和 `wait-db`，保留已经完成的初始化 Job、Secret 和 PVC。

```bash
kubectl -n lightout set image deployment/lightout app="${IMAGE:?请先设置新版本镜像地址}" wait-db="$IMAGE" &&
  kubectl -n lightout rollout status deployment/lightout --timeout=10m
```

单副本更新期间会短暂中断。代码索引使用临时工作目录，Pod 重建后可重新同步。
