# 发布 Dashboard

单台 ECS 使用预编译应用包和运行时镜像。ACK 和 ACS 使用同一个 Linux amd64 应用镜像，配套提供两份 Kubernetes 清单。

## ECS 预编译应用

在干净的工作目录使用 Node.js 22 和 Python 3，先更新 `backend/package.json`、锁文件和 `release/install.py` 的版本号。安装程序按版本目录复用已安装的应用。应用内容变化时需使用新版本号。

```bash
node scripts/hash-assets.mjs
(cd backend && npm ci && npm run build)
python3 -B release/package_app.py
python3 -B -m unittest discover -s release
```

将 `release/app.tar.xz`、安装脚本和同版本源码一起提交。应用包只含编译后的后端、数据库脚本、静态资源和依赖清单。安装程序会校验应用包摘要，再按锁文件安装依赖。

## ACK 和 ACS 应用镜像

[Publish Dashboard to GHCR](../.github/workflows/publish-ghcr.yml) 只在本仓库的 `main` 分支运行。修改 `release/ghcr-tag` 或发布工作流会触发构建。也可以在 [Actions](https://github.com/agentcore-group/agentcore-lightout-dashboard/actions/workflows/publish-ghcr.yml) 中选择 `Run workflow`，分支选 `main`。发布镜像不会部署到用户的集群，也不会改变包的可见性。

1. 将 `release/ghcr-tag` 更新为新版本，例如 `v0.1.2`。版本号须与 `backend/package.json` 一致，标签不可重复使用。该文件与单台 ECS 的 `release/ecs-tag` 分开管理。
2. 工作流读取触发提交，核对版本、静态资源和 README 中的 YAML，再从 Dockerfile 构建 Linux amd64 镜像。临时 PostgreSQL 16 就绪后，运行 `deploy/smoke.cjs` 检查首页、静态资源、数据库、登录、产线列表和退出。
3. 测试通过后，工作流通过内置 `GITHUB_TOKEN` 推送 `ghcr.io/agentcore-group/agentcore-lightout-dashboard:vX.Y.Z`，回拉标签与摘要，核对镜像 ID 和架构。查看工作流摘要，找到已验证的 `sha256:…`。不要使用构建过程中的本地镜像 ID 或层摘要。
4. 将已验证的摘要传给以下命令，检查两份清单及 README 的修改并一起提交。未通过回拉验证时保留上一版清单。

```bash
python3 deploy/sync_readme.py --ghcr-digest "sha256:${DIGEST_HEX:?请填写工作流输出的 64 位十六进制摘要}"
python3 deploy/sync_readme.py --check
```

如果 GHCR 拒绝发布，先检查 Actions 日志的 `Packages: write`，再检查组织的包创建策略。已有同名包时，确认包设置中 `Manage Actions access` 为当前仓库授予写权限。发布后请在未登录 GHCR 的环境按摘要拉取镜像，确认集群可匿名访问。详见 [GitHub 容器仓库说明](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry)。

集群部署和升级见[集群指南](kubernetes/README.md)。首次安装时 `init`、`app`、`wait-db` 使用同一摘要。已有集群只需更新 Deployment，保留初始化 Job、配置和 PVC。

## 更新 ECS 一键安装入口

单台 ECS 的安装命令通过 GitHub API 读取默认分支上的 [install.sh](../install.sh)。安装地址使用组织名和仓库名，`Accept` 请求头让 API 直接返回脚本文本。脚本按内部固定的提交号从 GitHub 源码归档中提取安装文件，逐个核对 SHA-256。归档服务不可用时尝试 GitHub API。

合入 `main` 后，新安装会立即使用更新后的脚本。请先验证脚本引用的提交可公开下载。[入口检查](../.github/workflows/check-ecs-entry.yml)会匿名下载脚本，并与提交中的文件逐字节比较。版本更新无需修改 README 命令。

GitHub Releases 继续提供 `ecs.sh` 和内嵌应用的 `install.sh`，以兼容旧命令。[install.py](../install.py) 保留旧版单机安装入口。

1. 提交同一版本的应用包、部署文件和源码。将 `install.py` 的 `REVISION` 和 `install.sh` 的 `ref` 更新为该提交的 40 位提交号。
2. 更新 `install.py` 中的 `release/install.py` 摘要，以及 `install.sh` 中 `checksums` 所列文件的 SHA-256。若安装文件有增减，同时更新 `deploy/build_ecs_release.py` 的文件清单和测试。
3. 将 `release/ecs-tag` 改为与应用版本一致且从未发布过的标签（如 `v0.1.2`）。运行 `python3 -B -m unittest discover -s deploy -p 'test_bootstrap.py'`。可运行 `python3 -B deploy/build_ecs_release.py /tmp/lightout-release` 在空目录预演打包。
4. 将上述更改一起合入 `main`。[发布工作流](https://github.com/agentcore-group/agentcore-lightout-dashboard/actions/workflows/ecs-release.yml)仅在标签文件变更或手动触发时运行。它会测试并发布 `ecs.sh`、`install.sh` 和 `SHA256SUMS`，将新版本标记为最新发行版。不要覆盖已有标签。
5. 在目标地域的全新 ECS 上按 README 的命令验证归档下载、安装和重复安装。另行核对 Release 附件的 SHA-256（v0.1.1 的引导脚本校验文件为 `ecs.sh.sha256`）。保留历史版本的同名附件，以便旧命令能继续使用。
