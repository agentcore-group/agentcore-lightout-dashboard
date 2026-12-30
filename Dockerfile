# 黑灯产线 dashboard 单镜像：BFF（tsc 构建）+ 仓库根静态前端
# 基础镜像默认使用 ECR Public；不使用 # syntax= 指令行
# 契约见 docs/design/2026-12-08-hd-ready-001-k8s-deploy.md §2

ARG BASE_REGISTRY=public.ecr.aws
ARG NODE_IMAGE=${BASE_REGISTRY}/docker/library/node:22-slim
FROM ${NODE_IMAGE} AS build
WORKDIR /build/backend
COPY backend/package.json backend/package-lock.json ./
# tsc 构建不需要 codegraph（codegraph-worker 仅运行时 require，无类型导入，已实测缺包编译通过）：
# 省略 optionalDependencies，避免构建阶段下载 ~300MB 平台二进制包，缩短流水线构建时长
ARG NPM_REGISTRY=https://registry.npmjs.org
ENV npm_config_registry=${NPM_REGISTRY} npm_config_replace_registry_host=always
RUN npm ci --omit=optional --no-audit --no-fund
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    TZ=UTC \
    PORT=8080
# 源码同步（项目代码库浅克隆/增量拉取）依赖 git 命令，slim 基础镜像默认不带；
# SSH 接入方式（CodeArts Git 私钥克隆）另需 openssh-client 提供 ssh；
# ca-certificates 提供系统信任库（/etc/ssl/certs/ca-certificates.crt），slim 镜像默认没有：
# git 经 HTTPS 克隆/拉取时由 libcurl 用它校验服务端证书，缺失会报
# 「server certificate verification failed. CAfile: none」（2026-12-23 切换 slim 后集成环境索引刷新全部失败）
ARG APT_MIRROR=http://deb.debian.org
RUN sed -i "s|http://deb.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
    && apt-get -o Acquire::Retries=2 update \
    && apt-get install -y --no-install-recommends git openssh-client ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY backend/package.json backend/package-lock.json ./backend/
# --omit=dev 默认包含 optionalDependencies：@colbymchenry/codegraph@1.6.7 进入运行镜像。
# 其 linux-x64 平台包约 300MB（slim 为 glibc，codegraph 原生内核可用）；
# 拉取失败不阻断构建，队列回退串行
ARG NPM_REGISTRY=https://registry.npmjs.org
RUN cd backend && npm ci --registry="${NPM_REGISTRY}" --replace-registry-host=always --omit=dev --no-audit --no-fund && npm cache clean --force
RUN mkdir -p /app/backend/data/codegraph && chown -R node:node /app/backend/data
COPY --from=build /build/backend/dist ./backend/dist
COPY backend/postgres ./backend/postgres
COPY backend/presets/dev-team-1.0.0.zip ./backend/presets/
COPY index.html ./index.html
COPY assets ./assets
# REQ-2026-1515 / DEF-1515-01：隔离测试页显式打包——运行阶段为选择性 COPY，
# 设计 §11「随仓库根静态目录自然进镜像」假设不成立，缺此行两环境 /visual-lab/ 404
COPY visual-lab ./visual-lab
# 仅最终元数据依赖提交号，复用 apt 和 npm 缓存。
ARG COMMIT_SHA=unknown
ENV COMMIT_SHA=${COMMIT_SHA}
EXPOSE 8080
USER node
# CMD 全路径：不依赖 PATH、不经过 npm/shell 包装；容器 env 由 K8s manifest 注入，镜像不带 .env
CMD ["/usr/local/bin/node", "/app/backend/dist/index.js"]
