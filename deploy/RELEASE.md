# 发布 Dashboard

ECS 镜像版和 ACK/ACS 使用同一个 Linux amd64 镜像。原 ECS 入口继续使用已校验的应用包和运行时镜像，两个入口分别发布。

当前已发布的标签为 `v1`，对应 Dashboard `v0.1.1`，linux/amd64 清单摘要为 `sha256:8f9cfe035db818d2f47eaaf7baeb31e91047a9456f2b19add2089e96d39601f3`。请为后续版本使用新标签。

## ECS 预编译应用

在干净的工作目录使用 Node.js 22 和 Python 3，先更新 `backend/package.json`、锁文件和 `release/install.py` 的版本号。安装程序按版本目录复用已安装的应用。应用内容变化时需使用新版本号。

```bash
node scripts/hash-assets.mjs
(cd backend && npm ci && npm run build)
python3 -B release/package_app.py
python3 -B -m unittest discover -s release
```

将 `release/app.tar.xz`、安装脚本和同版本源码一起提交。应用包只含编译后的后端、数据库脚本、静态资源和依赖清单。安装程序会校验应用包摘要，再按锁文件安装依赖。

## ECS 镜像版和 Kubernetes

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
4. 将同一完整版本地址填入 `deploy/image.py` 和两份部署 YAML。新装时 Job、wait-db 和 app 使用同一镜像。修改清单后运行 `python3 deploy/sync_readme.py` 更新首页的完整 YAML 示例。不要覆盖已发布的旧标签。旧集群仅更新 Deployment 的 app、wait-db。
5. 提交部署文件后，按下节更新统一安装入口。使用全新 ECS 验证安装和重复运行，在 ACK、ACS 验证免密组件、云盘、数据库 TLS 及入口控制。确认仓库可以拉取后再发布可用的客户入口。

旧版安装器脚本保留供兼容性测试。现行 Kubernetes 交付物为 [YAML 清单](kubernetes/README.md)。

## 更新 ECS 一键安装入口

单台 ECS 使用 [install.sh](../install.sh)。预构建镜像和旧版单台 ECS 命令继续使用 [install.py](../install.py)。先提交并确认两个安装脚本及其依赖均可从 GitHub 下载，再单独更新入口。README 中的命令保持不变。

1. 将 `install.py` 的 `REVISION` 和 `install.sh` 的 `ref` 设为上述提交的完整 40 位提交号。
2. 在该提交对应的目录运行 `shasum -a 256 release/install.py deploy/image.py`，将两个摘要分别填入 `install.py` 中 `INSTALLERS` 的 `default` 和 `image`。核对 `install.sh` 中 `checksums` 所列安装文件，在同一提交下重新计算并更新变更文件的 SHA-256。安装入口只读取此清单中的文件。
3. 运行 `python3 -B -m unittest discover -s deploy -p 'test_bootstrap.py'`，确认版本、校验和安装参数正确，再提交入口文件。
