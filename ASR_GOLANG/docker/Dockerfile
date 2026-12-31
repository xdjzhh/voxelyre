# ASR_GOLANG 镜像：纯 Go 网关（/health 探活、/packs 语言包分发），无 CGO、无 worker、无 GPU。
# 多阶段构建（同 auth_golang 的 Dockerfile）：第一阶段在 Go 镜像里编译，第二阶段只放入
# 二进制。运行镜像不执行 apk，不依赖外网。改完代码执行 docker compose up --build。
# 两个基底镜像都从本机镜像仓库取（不从网上拉）；本机 Go 镜像带 docker.1ms.run 前缀时，
# 可用 --build-arg GO_IMAGE=... 覆盖。

# ---------- Build ----------
ARG GO_IMAGE=golang:1.22-alpine
ARG RUNTIME_IMAGE=alpine:3.20
FROM ${GO_IMAGE} AS build
# 国内网络：依赖模块从 goproxy.cn 下载（可用 --build-arg GOPROXY=... 覆盖；已有缓存时可设 off 以证明离线可构建）
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY} GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /workspace

COPY go.mod ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd/ cmd/
COPY internal/ internal/
# 模块缓存和编译缓存放在 BuildKit 缓存里，源码变化时不用重新下载依赖
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    GOOS=linux GOARCH=amd64 go build -trimpath -ldflags="-s -w" -o /out/asr-gateway ./cmd/gateway

# ---------- Runtime ----------
FROM ${RUNTIME_IMAGE}
# 语言包是本服务的关键分发资产，随镜像走：源目录固定为 /packs-src，
# 安装目标（扩展目录）由 compose 挂到 /packs-dest
COPY packs/tinyasr/ /packs-src
COPY --from=build /out/asr-gateway /app/asr-gateway

# 容器内必须监听所有接口，端口由 compose 映射到宿主 8765；日志目录由 compose 挂载
ENV ASR_GOLANG_ADDR=0.0.0.0:8765 \
    ASR_LOG_FILE=/app/logs/asr-golang.log \
    ASR_PACKS_SOURCE_DIR=/packs-src
WORKDIR /app
EXPOSE 8765
# healthcheck 由 compose 定义（busybox wget 探 /health），无需额外安装
ENTRYPOINT ["/app/asr-gateway"]
