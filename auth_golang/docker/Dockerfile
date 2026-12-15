# voxelyre-auth：部署在 nginx 主机（A）上的账号与额度服务，纯 Go、无 CGO。
# 多阶段构建：第一阶段编译，第二阶段只放入二进制。运行镜像不执行 apk，
# 不依赖外网（时区数据已通过 time/tzdata 编进二进制）。

# ---------- Build ----------
# 本机镜像仓库里的 Go 镜像带 docker.1ms.run 前缀，可用 --build-arg GO_IMAGE=golang:1.22-alpine 覆盖
ARG GO_IMAGE=docker.1ms.run/library/golang:1.22-alpine
ARG RUNTIME_IMAGE=alpine:3.20
FROM ${GO_IMAGE} AS build
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY} GOTOOLCHAIN=local CGO_ENABLED=0
WORKDIR /workspace

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY *.go schema.sql ./
COPY static ./static
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    go build -trimpath -ldflags="-s -w" -o /out/voxelyre-auth .

# ---------- Runtime ----------
FROM ${RUNTIME_IMAGE}
RUN adduser -D -u 10001 app
COPY --from=build /out/voxelyre-auth /app/voxelyre-auth
USER app
EXPOSE 8090
ENTRYPOINT ["/app/voxelyre-auth"]
