# Dashboard 部署与运维

[返回快速开始](../README.md)

## 选择安装方式

[单台 ECS](../README.md#单台-ecs) 使用预编译应用一键安装，默认安装 PostgreSQL 16，或通过 `--external-pg` 连接 RDS 或自建 PostgreSQL。安装后可用 [config-db](../README.md#安装后修改-postgresql-配置) 更改连接。安装目录为 `/opt/lightout`。

[ACK 和 ACS](kubernetes/README.md) 使用仓库根目录的 Dockerfile [构建并推送镜像](../README.md#构建并推送镜像)。[准备命名空间](kubernetes/README.md#准备命名空间)后，在[部署 YAML](../README.md#外接-rds-或自建-postgresql) 中替换 3 处 Dashboard 镜像地址，填写 RDS 或自建 PostgreSQL 的连接信息。

## 源码及离线部署

以下章节供源码维护者和使用离线包的客户参考。

所有命令都在包含 `deploy.sh` 的 Dashboard 目录执行。使用仓库源码时可以直接从源码构建。若维护者另行提供了离线包，可在核对发布方提供的 SHA-256 后解压，进入包内的 `lightout` 目录执行相同命令。

## 单机快速开始

单机环境默认使用 x86_64 Linux。首次安装会发布 Dashboard 到全部 IPv4 网卡，请先[配置安全组](../README.md#配置-ecs-安全组)。只需本机访问时，在安装命令后加 `--bind 127.0.0.1`。需要 Bash、Python 3.6 以上（建议 3.10 以上）、Docker Engine 和包含 up --wait 的 Docker Compose v2。建议验证环境从 2 核 4 GB、40 GB 可用磁盘起步，运行代码图谱或较大仓库时建议 4 核 8 GB 起。容量请按业务压测调整。

```bash
bash deploy.sh ecs
```

有 Docker 的服务器直接执行上面一行。部署到 Linux x86_64 时，可以用 --install-docker 自动识别系统并补齐缺少的组件。安装器不重装已有 Docker 或 Moby。服务未启动时尝试启动，只有 Compose 不可用时才下载并验证独立插件。使用 sudo 安装后，后续也用 sudo 管理这套实例。系统差异请参考[阿里云 ECS 安装 Docker](https://help.aliyun.com/zh/ecs/user-guide/install-and-use-docker)。

```bash
sudo bash deploy.sh ecs --install-docker
```

| 系统 | 未安装引擎时的选择 |
| --- | --- |
| Alibaba Cloud Linux 3 / 4 | 3 使用 Docker CE，4 使用系统源的 Moby |
| Ubuntu、Debian | 使用 APT 安装 docker.io |
| RHEL、Rocky Linux、AlmaLinux、CentOS 8–10，Anolis OS 8–9 | 按发行版和主版本选择 Docker CE 软件源 |
| Fedora、Amazon Linux 2023 | 使用 DNF 安装 moby-engine 或 docker |
| 其他发行版 | 复用已启动的 Docker，缺少引擎时提示手动安装 |

上述路径要求系统软件源仍可用。自动安装引擎需要 systemd。已运行的 Docker 服务不会被重启。安装 Compose 时从阿里云镜像、清华镜像或 Docker 官方源下载经 SHA-256 校验的软件包，仅提取 Linux x86_64 静态插件至 `/usr/local/lib/docker/cli-plugins/docker-compose`。不覆盖该位置已有文件。如检测到旧版 Compose 缺少 `--wait-timeout`，请先升级插件。

- 离线包内含 amd64 应用和 PG 镜像，先校验镜像文件，再载入启动。预装好 Docker 的机器无需下载 npm 依赖。
- 从仓库安装时会在 Docker 内构建当前版本，无需在主机安装 Node。默认基础镜像来自 ECR Public，Debian 包走清华镜像，npm 走官方源。可用 NODE_IMAGE、APT_MIRROR、NPM_REGISTRY 和 --pg-image 指定可访问的可信源。NODE_IMAGE 需兼容 Node 22 Debian slim，APT_MIRROR 填镜像站根地址。构建参数中勿填写口令。
- 浏览器打开 `http://<ECS公网IP>:<实际端口>/`。默认端口为 `8080`，若安装时自动改用其他端口，请同步调整安全组。PG 仅在容器网络内可见。正式使用请配置 HTTPS。
- 使用下方命令查看账号 `admin` 的初始密码。旧实例切换监听地址时，用 `bash deploy.sh ecs up --bind 0.0.0.0` 开启 IPv4 直连，或用 `bash deploy.sh ecs up --bind 127.0.0.1` 恢复仅本机访问。

```bash
bash deploy.sh ecs password
```

已有内网反向代理时，可指定 ECS 私网 IP、端口和 HTTPS 外部地址。只向代理放行应用端口，根路径转发给 Dashboard，不要公开 PG。外部回调须另外配置 HTTPS 和随机 Webhook 密钥。

```bash
bash deploy.sh ecs --bind 10.0.0.8 --port 8080 --public-url https://dashboard.example.com
```

## 单机运维与恢复

```bash
bash deploy.sh ecs status
bash deploy.sh ecs logs
bash deploy.sh ecs verify
bash deploy.sh ecs backup
bash deploy.sh ecs stop
bash deploy.sh ecs
```

- 同一 Docker 主机默认单套实例。端口、绑定地址、管理员密码、库密码、安装标识和主密钥保存在 .lightout/ecs.env，权限 600。用同一目录重复部署，升级时先备份，保留 .lightout 再更新文件。不要用新目录覆盖旧密钥。
- 数据卷为 lightout_pgdata。backup 导出 PostgreSQL 自定义格式 dump 到 .lightout。将 dump 和 ecs.env 分别加密保管并转存到主机之外。管理员密码会在启动时按配置对齐，只在界面修改会被重置。要轮换请修改 ADMIN_PASSWORD 为新的 32 位随机十六进制串再部署。SECRET_MASTER_KEY 不可随意更换，否则旧凭据无法解密。
- 恢复演练请用另一台干净主机。恢复原版本文件、镜像及原 ecs.env，先只启动 PG，等待就绪后把原备份恢复到空库，再启动完整应用。下面的恢复命令只适用于单机内置 PG，目标库已有数据时先停下核对，勿使用覆盖参数。

```bash
docker compose --env-file .lightout/ecs.env -p lightout -f deploy/compose.yaml up -d --wait pg
docker compose --env-file .lightout/ecs.env -p lightout -f deploy/compose.yaml exec -T pg pg_restore --exit-on-error --single-transaction -U heideng -d heideng < backup.dump
bash deploy.sh ecs
```

- 所有新部署在数据库写入安装标识，未绑定的非空库以及其他实例的数据库会被拒绝。旧测试环境请使用独立空库验证，已有实例的迁移需单独规划。新环境不再初始化固定云效或 GitLab Webhook 口令，存量测试库中的旧值请手动轮换。
- 命令行负责 Dashboard 和数据库，不再提供图形安装、远程云资源开通、示例仓库或团队自动供给。云平台凭据、Agent 团队、仓库和流水线通过 Dashboard 配置。

## 维护者检查

发布一行安装命令请参考[维护者发布指南](RELEASE.md)。

在源码目录运行以下检查。离线包包含第三方镜像，分发前应核对来源、许可和安全更新，随包提供可信的 SHA-256 校验值。制作前先在可信构建机执行单机部署，并确认本地镜像标签对应本次版本。

```bash
python3 -B -m unittest discover -s deploy -p 'test_*.py'
node scripts/hash-assets.mjs --check
python3 -B deploy/package.py --directory ../lightout-export
python3 -B deploy/package.py lightout-source.tgz
python3 -B deploy/package.py --offline lightout-linux-amd64.tgz
```

导出目录必须是不存在的新路径。可将其中的文件作为 Dashboard 子目录合入目标仓库。发布前请复核仓库许可证、依赖许可、敏感信息和目标项目的贡献要求。无需将导出的目录重复放在本项目下。
