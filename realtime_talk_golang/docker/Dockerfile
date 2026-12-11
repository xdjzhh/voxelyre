# realtime-talk：纯 Go 的 DashScope/Qwen 实时对话代理，无 CGO、无 worker、无 GPU。
# 多阶段构建（同 LanguageResources 的 Dockerfile）：第一阶段在 Go 镜像里编译，
# 第二阶段只放入编译结果，并提供 ca-certificates（出站 WSS 到 DashScope 需要）。
# 改完代码执行 docker compose up --build 即可，不需要在宿主机交叉编译。

# ---------- Build ----------
FROM golang:1.22-alpine AS build
# 国内网络：依赖模块从 goproxy.cn 下载（可用 --build-arg GOPROXY=... 覆盖）
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY}
WORKDIR /workspace

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY *.go ./
# 模块缓存和编译缓存放在 BuildKit 缓存里，源码变化时不用重新下载依赖
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o /out/realtime-talk-golang .


# ---------- Runtime ----------
FROM alpine:3.20

# China mirror for apk speed
RUN sed -i 's/dl-cdn.alpinelinux.org/mirrors.ustc.edu.cn/g' /etc/apk/repositories \
    && apk add --no-cache ca-certificates tzdata

COPY --from=build /out/realtime-talk-golang /app/realtime-talk
ENTRYPOINT ["/app/realtime-talk"]
