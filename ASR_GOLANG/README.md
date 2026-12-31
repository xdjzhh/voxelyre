# ASR_GOLANG

ASR 网关服务壳：提供健康检查（`/health`）与语言包分发（`/packs`、`/packs/install`），
路由经 nginx `/asr/` 与 frp asr 隧道接入本服务。

原来的 `/ws` 字幕识别 WebSocket 全链路（会话管理、zipformer/moonshine 模型车道、
PCM 流、字幕事件、心跳保活）与 `/asr/stop` 已下线；浏览器侧字幕改由扩展端承担
（浏览器内 TinyASR + 网站字幕）。部署侧（nginx `/asr/` upstream、frp asr 隧道、
docker 容器）保留不动，作为后续 ASR 功能与模型请求的统一入口。

## 保留面

- HTTP 服务生命周期：监听、信号驱动的优雅退出（SIGINT/SIGTERM，5 秒排空）。
- 配置加载：仅环境变量（docker 部署经 `.env` + compose `environment` 注入），不再支持 config.yaml。
- 日志框架：stdout + 文件双路输出（`ASR_LOG_FILE`，默认 `logs/asr-golang.log`）。
- `/health`：返回 `{"ok":true}`，供 docker-compose healthcheck 与 nginx 探活。
- `/packs`、`/packs/install`：列出 `packs/tinyasr/` 内的语言包 / 把 `.tzf.gz` 安装到扩展
  目录，供扩展按需开通语言。语言包是本服务的关键分发资产：Git LFS 入库、构建时打进镜像
  （`/packs-src`）；安装目标目录来自 `ASR_PACKS_DEST_DIR`（compose 挂载扩展目录）。
  未配置或不可用时仅告警并跳过该路由。
- `internal/wire`：Gateway <-> ASR worker 的 framed TCP 帧协议。当前网关无调用方，
  作为后续 ASR/模型请求接入的协议基座保留，自带编解码往返测试。
- `workers/cpp`：C++ sherpa-onnx worker 源码。当前镜像不含 GPU 阶段、不编译它；
  `/ws` 回归时在 Dockerfile 里按需加回。

## 构建与运行（仅 docker）

```powershell
cd ASR_GOLANG
docker compose up -d --build
```

镜像 `asr-golang:2.0`：多阶段构建，运行层 = alpine + Go 二进制 + 语言包（`/packs-src`，约 1.3GB），
不执行 apk。
基底镜像 `golang:1.22-alpine`、`alpine:3.20` 从本机镜像仓库取，不从网上拉（本机 Go
镜像带 `docker.1ms.run` 前缀时 `--build-arg GO_IMAGE=...` 覆盖）；依赖模块走 BuildKit
缓存，`docker compose build --build-arg GOPROXY=off` 可验证离线可构建。
监听地址由 `.env` 注入 `0.0.0.0:8765`，端口映射到宿主 8765。
语言包 `packs/tinyasr/`（Git LFS）在构建时 `COPY` 进镜像；运行时 compose 只挂载安装
目标（扩展目录 → `/packs-dest`），源目录不再依赖宿主路径。

## 离线分发

构建产物按项目惯例保存到仓库根 `dist/images/`（含语言包，约 1.3GB），服务器端 `docker load`，不从 registry 拉：

```powershell
docker save asr-golang:2.0 -o ..\dist\images\asr-golang-2.0.tar
# 校验值登记到 ..\dist\SHA256SUMS（格式：<sha256> *./images/<文件>）
"$(Get-FileHash ..\dist\images\asr-golang-2.0.tar -Algorithm SHA256 | % Hash.ToLower()) *./images/asr-golang-2.0.tar"
```

## 环境变量

- `ASR_GOLANG_ADDR`：Gateway 监听地址，默认 `127.0.0.1:8765`。
- `ASR_LOG_FILE`：日志文件路径，默认 `logs/asr-golang.log`。
- `ASR_PACKS_SOURCE_DIR` / `ASR_PACKS_DEST_DIR`：语言包目录（镜像内默认 `/packs-src`）/ 安装目标目录（均必填才启用 /packs）。

## 后续扩展点

- ASR 功能与模型请求接口：服务壳已保留 HTTP 生命周期、配置加载、日志与优雅退出，
  新能力在 `cmd/gateway/main.go` 的 `newMux` 路由表中登记即可。
- Gateway <-> worker 传输协议：见 `internal/wire/wire.go`（framed TCP 帧）。
- 部署入口：nginx `/asr/` upstream 与 frp asr 隧道维持原拓扑与端口。
