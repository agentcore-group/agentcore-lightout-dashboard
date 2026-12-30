# 在 ACK 或 ACS 上部署 Lightout

[返回快速开始](../../README.md)

[仓库首页](../../README.md#ack-或-acs)直接列出了完整 YAML。复制对应清单，粘贴到集群控制台，或在终端运行 `kubectl apply --server-side -f -` 后粘贴，在空行按 Ctrl+D 提交。清单使用独立的 `lightout` 命名空间、一个 Dashboard 副本和集群内的 8080 服务。应用镜像仅支持 Linux amd64。

## 准备命名空间

先用 `kubectl config current-context` 确认目标集群。完整清单会创建 `lightout` 命名空间。只有命名空间内权限时，请管理员预先创建并授权，提交清单时跳过第一段 Namespace。需要创建 Secret、ServiceAccount、Role、RoleBinding、Job、Service 和 Deployment 的权限。集群内 PostgreSQL 还需要 StatefulSet 和 PVC。

## 镜像与网络

Dashboard 从 [GitHub Container Registry](https://github.com/orgs/agentcore-group/packages/container/package/agentcore-lightout-dashboard) 拉取 Linux amd64 镜像。请确认集群能访问 `ghcr.io` 和镜像层下载地址。集群内 PostgreSQL 还需访问 `public.ecr.aws`。详见 [ACS 镜像网络要求](https://help.aliyun.com/zh/cs/user-guide/container-mirror)。

首次启动时，Job 在已有空 Secret `lightout-config` 中生成随机的管理员密码、主密钥和安装标识。内置数据库还会生成独立的数据库密码。Job 仅能读取和补写这一项 Secret。Dashboard 和 PostgreSQL 不挂载 Kubernetes API 令牌。请加密保管该 Secret 和数据库备份。

## 方案一 · 已有 RDS 或自建 PostgreSQL

复制[外接 PostgreSQL 清单](../../README.md#外接-rds-或自建-postgresql)，在顶部的 `lightout-db` 填写数据库主机、端口、用户名、库名、密码。密码含特殊字符时请加 YAML 引号。请勿把填写后的清单提交到仓库。使用同 VPC 可达的专用空库，允许 Pod 网段连接，授予建表、建索引、迁移权限。原有实例需要配套的安装标识和主密钥。

默认 `PGSSLMODE` 为 `verify-full`，使用证书对应的数据库域名。需要私有 CA 时，先确认 `lightout` 已创建，再执行以下命令。只提供 CA 公共证书。

```bash
kubectl -n lightout create configmap lightout-db-ca --from-file=ca.pem=./ca.pem
```

使用服务端应用，避免把密码复制到客户端的 last-applied 注解中。

## 方案二 · 集群内 PostgreSQL

复制[集群内 PostgreSQL 清单](../../README.md#集群内-postgresql)。这会申请一块 40 GiB 云盘，可能产生费用。先用 `kubectl get storageclass` 检查存储类。清单使用 [ACS 云盘存储类](https://help.aliyun.com/zh/cs/user-guide/use-cloud-disk-dynamic-storage-volumes) `alicloud-disk-topology-alltype`。若 ACK 集群中没有该类，首次应用前修改 `storageClassName`。单实例适合体验，生产环境建议使用已有高可用数据库。

## 检查与登录

```bash
kubectl -n lightout wait --for=condition=complete job/lightout-init --timeout=5m
kubectl -n lightout rollout status deployment/lightout --timeout=10m
kubectl -n lightout get secret lightout-config -o jsonpath='{.data.ADMIN_PASSWORD}' | base64 -d && echo
kubectl -n lightout port-forward svc/lightout 18080:8080
```

最后一条命令保持运行。在本机打开 [Dashboard](http://127.0.0.1:18080/)，使用 `admin` 和上一步输出的密码登录。请勿在共享终端显示密码。

- **启动失败** 使用 `kubectl -n lightout get pods,pvc` 和 `kubectl -n lightout get events --sort-by=.metadata.creationTimestamp`。镜像拉取失败时检查出站网络、镜像地址和节点架构，PVC 等待绑定检查存储类和可用区，数据库连接失败检查地址、白名单、密码及证书。修正数据库 Secret 后执行 `kubectl -n lightout rollout restart deployment/lightout`。

## 升级已有集群

先备份数据库和 `lightout-config`。从新清单的 `app` 复制完整镜像地址，保留标签和摘要。以下命令同时更新 Deployment 中的 `app` 和 `wait-db`，保留已完成的 Job、Secret 和 PVC。

```bash
(
  read -rp '新版本镜像地址（含摘要）：' IMAGE </dev/tty
  if [[ "$IMAGE" =~ ^ghcr\.io/agentcore-group/agentcore-lightout-dashboard:v[0-9]+\.[0-9]+\.[0-9]+@sha256:[a-f0-9]{64}$ ]]; then
    kubectl -n lightout set image deployment/lightout app="$IMAGE" wait-db="$IMAGE" &&
      kubectl -n lightout rollout status deployment/lightout --timeout=10m
  else
    echo '请核对镜像地址、版本和摘要' >&2
    exit 1
  fi
)
```

单副本更新期间会短暂中断。代码索引使用临时工作目录，Pod 重建后可重新同步。
