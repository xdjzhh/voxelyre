# ASR_GOLANG GPU image: Go gateway + C++ sherpa-onnx CUDA worker.
# Build context: ASR_GOLANG root (see .dockerignore whitelist; build via `docker compose build`).
# 多阶段构建（同 LanguageResources 的 Dockerfile）：第一阶段在 Go 镜像里编译网关，
# 之后的阶段编译 C++ worker 并组装运行环境。改完代码执行 docker compose up --build 即可，
# 不需要在宿主机交叉编译。

# ---------- Build stage: Go gateway ----------
FROM golang:1.22-alpine AS gateway-build
# 国内网络：依赖模块从 goproxy.cn 下载（可用 --build-arg GOPROXY=... 覆盖）
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY}
WORKDIR /workspace

COPY go.mod go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod go mod download
COPY cmd/ cmd/
COPY internal/ internal/
# 模块缓存和编译缓存放在 BuildKit 缓存里，源码变化时不用重新下载依赖
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -trimpath -o /out/asr-gateway ./cmd/gateway


# ---------- Runtime image ----------
FROM ubuntu:24.04

ARG PIP_INDEX=https://pypi.tuna.tsinghua.edu.cn/simple
ARG APT_MIRROR=mirrors.tuna.tsinghua.edu.cn
ARG CUDA_REPO=https://developer.download.nvidia.com/compute/cuda/repos/ubuntu2404/x86_64

ENV DEBIAN_FRONTEND=noninteractive

# Toolchain + runtime deps (apt via China mirror for speed).
RUN sed -i "s@//archive.ubuntu.com@//${APT_MIRROR}@g; s@//security.ubuntu.com@//${APT_MIRROR}@g" /etc/apt/sources.list.d/ubuntu.sources \
    && apt-get update \
    && apt-get install -y --no-install-recommends g++ wget bzip2 ca-certificates python3-minimal python3-pip libgomp1 \
    && rm -rf /var/lib/apt/lists/*

# cuDNN 9 (CUDA 13 build) from the NVIDIA PyPI wheel.
RUN pip3 install --break-system-packages --no-cache-dir --no-deps \
        --index-url ${PIP_INDEX} --target /opt/nvidia-libs \
        nvidia-cudnn-cu13==9.28.1.4

# CUDA 13 runtime libs (cudart / nvrtc / cublas) from NVIDIA repo debs.
RUN mkdir -p /tmp/debs /tmp/extract \
    && cd /tmp/debs \
    && wget -q ${CUDA_REPO}/cuda-cudart-13-2_13.2.86-1_amd64.deb \
                ${CUDA_REPO}/cuda-nvrtc-13-2_13.2.86-1_amd64.deb \
                ${CUDA_REPO}/libcublas-13-2_13.3.0.5-1_amd64.deb \
                ${CUDA_REPO}/libcurand-13-2_10.4.2.66-1_amd64.deb \
    && for deb in *.deb; do dpkg-deb -x "$deb" /tmp/extract; done \
    && mkdir -p /opt/cuda-libs \
    && find /tmp/extract -name "*.so*" -exec cp -L {} /opt/cuda-libs/ \; \
    && rm -rf /tmp/debs /tmp/extract

# sherpa-onnx CUDA runtime + C API (GitHub release tarball, predownloaded via docker/download_parts.ps1).
COPY docker/sherpa-cuda-linux.tar.bz2 /tmp/
RUN mkdir -p /opt/sherpa \
    && tar -xjf /tmp/sherpa-cuda-linux.tar.bz2 --strip-components=1 -C /opt/sherpa \
    && rm /tmp/sherpa-cuda-linux.tar.bz2

# Framed-TCP C++ worker linked against the CUDA C API.
COPY workers/cpp/real_worker.cpp workers/cpp/worker_protocol.hpp /tmp/
RUN mkdir -p /opt/worker \
    && g++ -std=c++17 -O2 -I/opt/sherpa/include -I/tmp /tmp/real_worker.cpp -o /opt/worker/sherpa_worker \
        -L/opt/sherpa/lib -lsherpa-onnx-c-api -Wl,-rpath,/opt/sherpa/lib \
    && rm /tmp/real_worker.cpp /tmp/worker_protocol.hpp

# Go gateway, compiled in the gateway-build stage above.
COPY --from=gateway-build /out/asr-gateway /app/asr-gateway

ENV LD_LIBRARY_PATH=/opt/sherpa/lib:/opt/cuda-libs:/opt/nvidia-libs/nvidia/cudnn/lib
ENV ASR_GOLANG_ADDR=0.0.0.0:8765 \
    ASR_WORKER_BINARY=/opt/worker/sherpa_worker \
    ASR_MODEL_DIR=/models/asr \
    ASR_PUNCT_MODEL_DIR=/models/punct \
    ASR_AUTO_START_WORKERS=1 \
    ASR_LOG_FILE=/app/logs/asr-golang.log

WORKDIR /app
EXPOSE 8765
CMD ["/app/asr-gateway"]
