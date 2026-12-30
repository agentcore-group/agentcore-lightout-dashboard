# 发布 Dashboard

单台 ECS 使用预编译应用包和运行时镜像。ACK 和 ACS 使用同一个 Linux amd64 应用镜像，配套提供两份 Kubernetes 清单。

当前 ACK 和 ACS 使用的镜像标签为 `v1`，对应 Dashboard `v0.1.1`，linux/amd64 清单摘要为 `sha256:8f9cfe035db818d2f47eaaf7baeb31e91047a9456f2b19add2089e96d39601f3`。请为后续版本使用新标签。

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

1. 在已授权的构建机上使用审核通过的提交。核对目标仓库属性、镜像内容、依赖许可及发布权限。当前仅允许向指定的 **PRIVATE** 仓库发布。若无法确认属性、凭据无效或版本标签已存在，停止推送。
2. 运行测试和构建。CI_COMMIT_SHA 由流水线提供。根据网络情况指定可信的 NODE_IMAGE、APT_MIRROR、NPM_REGISTRY。不要把凭据作为构建参数。

```bash
python3 deploy/sync_readme.py --check
python3 -B -m unittest discover -s deploy -p 'test_*.py'
node scripts/hash-assets.mjs --check
IMAGE=registry.cn-beijing.aliyuncs.com/jiyuan_image/lightout-dashboard:${NEW_TAG:?请指定尚未发布的新标签}
docker build --platform linux/amd64 --build-arg COMMIT_SHA="${CI_COMMIT_SHA:?}" -t "$IMAGE" .
```

3. 在隔离环境检查服务启动、登录、数据库、静态资源和代码图谱依赖。使用已授权的 Docker 登录或流水线受保护凭据执行 `docker push "$IMAGE"`。记录镜像摘要，并从独立客户端检查拉取。确认匿名请求被拒绝。
4. 将同一完整版本地址填入 `deploy/kubernetes/` 的两份 YAML。新装时 Job、wait-db 和 app 使用同一镜像。修改清单后运行 `python3 deploy/sync_readme.py` 更新首页的完整 YAML 示例。不要覆盖已发布的旧标签。旧集群仅更新 Deployment 的 app、wait-db。
5. 将清单和 README 一起提交到 GitHub。在 ACK、ACS 验证免密组件、云盘、数据库 TLS 及入口控制。确认仓库可以拉取后再发布可用的客户入口。

旧版安装器脚本保留供兼容性测试。现行 Kubernetes 交付物为 [YAML 清单](kubernetes/README.md)。

## 更新 ECS 一键安装入口

单台 ECS 的安装命令通过 GitHub API 读取默认分支上的 [install.sh](../install.sh)。安装地址使用组织名和仓库名，`Accept` 请求头让 API 直接返回脚本文本。脚本按内部固定的提交号从 GitHub 源码归档中提取安装文件，逐个核对 SHA-256。归档服务不可用时尝试 GitHub API。

合入 `main` 后，新安装会立即使用更新后的脚本。请先验证脚本引用的提交可公开下载。[入口检查](../.github/workflows/check-ecs-entry.yml)会匿名下载脚本，并与提交中的文件逐字节比较。版本更新无需修改 README 命令。

GitHub Releases 继续提供 `ecs.sh` 和内嵌应用的 `install.sh`，以兼容旧命令。[install.py](../install.py) 保留旧版单机安装入口。

1. 提交同一版本的应用包、部署文件和源码。将 `install.py` 的 `REVISION` 和 `install.sh` 的 `ref` 更新为该提交的 40 位提交号。
2. 更新 `install.py` 中的 `release/install.py` 摘要，以及 `install.sh` 中 `checksums` 所列文件的 SHA-256。若安装文件有增减，同时更新 `deploy/build_ecs_release.py` 的文件清单和测试。
3. 将 `release/ecs-tag` 改为与应用版本一致且从未发布过的标签（如 `v0.1.2`）。运行 `python3 -B -m unittest discover -s deploy -p 'test_bootstrap.py'`。可运行 `python3 -B deploy/build_ecs_release.py /tmp/lightout-release` 在空目录预演打包。
4. 将上述更改一起合入 `main`。[发布工作流](https://github.com/agentcore-group/agentcore-lightout-dashboard/actions/workflows/ecs-release.yml)仅在标签文件变更或手动触发时运行。它会测试并发布 `ecs.sh`、`install.sh` 和 `SHA256SUMS`，将新版本标记为最新发行版。不要覆盖已有标签。
5. 在目标地域的全新 ECS 上按 README 的命令验证归档下载、安装和重复安装。另行核对 Release 附件的 SHA-256（v0.1.1 的引导脚本校验文件为 `ecs.sh.sha256`）。保留历史版本的同名附件，以便旧命令能继续使用。
