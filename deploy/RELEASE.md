# 发布 Dashboard

单台 ECS 使用预编译应用包和运行时镜像。ACK 和 ACS 用户使用根目录的 Dockerfile 自行构建镜像，使用 Kubernetes 清单连接已有的 RDS 或自建 PostgreSQL。

## ECS 预编译应用

在干净的工作目录使用 Node.js 22 和 Python 3，先更新 `backend/package.json`、锁文件和 `release/install.py` 的版本号。安装程序按版本目录复用已安装的应用。应用内容变化时需使用新版本号。

```bash
node scripts/hash-assets.mjs
(cd backend && npm ci && npm run build)
node scripts/build-dev-team-package.mjs --check
node --test scripts/test-i18n.mjs scripts/test-team-template.mjs
python3 -B release/package_app.py
python3 -B -m unittest discover -s release
```

将 `release/app.tar.xz`、安装脚本和同版本源码一起提交。应用包只含编译后的后端、数据库脚本、静态资源、团队预置包和依赖清单。安装程序会校验应用包摘要，再按锁文件安装依赖。

## 维护 ACK 和 ACS 清单

[构建和部署说明](../README.md#ack-或-acs)使用用户自己的镜像仓库。清单中的 `init`、`wait-db` 和 `app` 共用同一个示例地址。修改 `deploy/kubernetes/` 下的 YAML 后，用以下命令更新并核对首页中的完整清单，提交时一并包含 README。

```bash
python3 -B deploy/sync_readme.py
python3 -B deploy/sync_readme.py --check
```

[Publish Dashboard to GHCR](../.github/workflows/publish-ghcr.yml) 可供维护者独立验证和发布镜像。修改 `release/ghcr-tag` 或该工作流会触发发布，也可以在 `main` 分支手动运行。发布标签须与 `backend/package.json` 的版本匹配。该流程独立于用户的集群部署，保留清单里的示例地址即可。已有集群见[升级说明](kubernetes/README.md#升级已有集群)。

## 更新 ECS 一键安装入口

单台 ECS 的安装命令通过 GitHub API 读取默认分支上的 [install.sh](../install.sh)。安装地址使用组织名和仓库名，`Accept` 请求头让 API 直接返回脚本文本。脚本按内部固定的提交号从 GitHub 源码归档中提取安装文件，逐个核对 SHA-256。归档服务不可用时尝试 GitHub API。

合入 `main` 后，新安装会立即使用更新后的脚本。请先验证脚本引用的提交可公开下载。[入口检查](../.github/workflows/check-ecs-entry.yml)会匿名下载脚本，并与提交中的文件逐字节比较。版本更新无需修改 README 命令。

GitHub Releases 继续提供 `ecs.sh` 和内嵌应用的 `install.sh`，以兼容旧命令。[install.py](../install.py) 保留旧版单机安装入口。

1. 提交同一版本的应用包、部署文件和源码。将 `install.py` 的 `REVISION` 和 `install.sh` 的 `ref` 更新为该提交的 40 位提交号。
2. 更新 `install.py` 中的 `release/install.py` 摘要，以及 `install.sh` 中 `checksums` 所列文件的 SHA-256。若安装文件有增减，同时更新 `deploy/build_ecs_release.py` 的文件清单和测试。
3. 将 `release/ecs-tag` 改为与应用版本一致且从未发布过的标签（如 `v0.1.2`）。运行 `python3 -B -m unittest discover -s deploy -p 'test_bootstrap.py'`。可运行 `python3 -B deploy/build_ecs_release.py /tmp/lightout-release` 在空目录预演打包。
4. 将上述更改一起合入 `main`。[发布工作流](https://github.com/agentcore-group/agentcore-lightout-dashboard/actions/workflows/ecs-release.yml)仅在标签文件变更或手动触发时运行。它会测试并发布 `ecs.sh`、`install.sh` 和 `SHA256SUMS`，将新版本标记为最新发行版。不要覆盖已有标签。
5. 在目标地域的全新 ECS 上按 README 的命令验证归档下载、安装和重复安装。另行核对 Release 附件的 SHA-256（v0.1.1 的引导脚本校验文件为 `ecs.sh.sha256`）。保留历史版本的同名附件，以便旧命令能继续使用。
