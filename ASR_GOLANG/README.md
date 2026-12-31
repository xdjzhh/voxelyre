# ASR_GOLANG

ASR 网关服务壳：当前仅提供健康检查（`/health`），ASR 功能与模型请求接口为后续
扩展点，路由经 nginx `/asr/` 与 frp asr 隧道接入本服务。

原来的 `/ws` 字幕识别 WebSocket 全链路（会话管理、zipformer/moonshine 模型车道、
PCM 流、字幕事件、心跳保活）与 `/asr/stop` 已下线；浏览器侧字幕改由扩展端承担
（浏览器内 TinyASR + 网站字幕）。部署侧（nginx `/asr/` upstream、frp asr 隧道、
docker 容器）保留不动，作为后续 ASR 功能与模型请求的统一入口。

## 保留面

- HTTP 服务生命周期：监听、信号驱动的优雅退出（SIGINT/SIGTERM，5 秒排空）。
- 配置加载：`config.yaml`（路径可用 `ASR_CONFIG_FILE` 覆盖，文件不存在则跳过）
  叠加环境变量；仅保留 `gateway.addr` 与 `logging.file` 两个字段。
- 日志框架：stdout + 文件双路输出（`ASR_LOG_FILE`，默认 `logs/asr-golang.log`）。
- `/health`：返回 `{"ok":true}`，供 docker-compose healthcheck 与 nginx 探活。
- `internal/wire`：Gateway <-> ASR worker 的 framed TCP 帧协议。当前网关无调用方，
  作为后续 ASR/模型请求接入的协议基座保留，自带编解码往返测试。

## 启动

需要 Go 1.22+：

```powershell
cd ASR_GOLANG
go run .\cmd\gateway
```

默认监听 `127.0.0.1:8765`，可用 `ASR_GOLANG_ADDR` 覆盖；容器内由 `.env` 注入
`0.0.0.0:8765`。Docker 构建/运行方式不变（入口仍是 `cmd/gateway`）：

```powershell
docker compose up --build
```

## 环境变量

- `ASR_GOLANG_ADDR`：Gateway 监听地址，默认 `127.0.0.1:8765`。
- `ASR_LOG_FILE`：日志文件路径，默认 `logs/asr-golang.log`。
- `ASR_CONFIG_FILE`：config.yaml 路径，默认工作目录下的 `config.yaml`（不存在则忽略）。

## 后续扩展点

- ASR 功能与模型请求接口：服务壳已保留 HTTP 生命周期、配置加载、日志与优雅退出，
  新能力在 `cmd/gateway/main.go` 的 `newMux` 路由表中登记即可。
- Gateway <-> worker 传输协议：见 `internal/wire/wire.go`（framed TCP 帧）。
- 部署入口：nginx `/asr/` upstream 与 frp asr 隧道维持原拓扑与端口。
