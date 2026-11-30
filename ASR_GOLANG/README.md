# ASR_GOLANG

这是新的 ASR Gateway。它保持现有浏览器端协议不变，并可以在启动时自动拉起
本机的 C++ sherpa-onnx worker：

```text
Browser -- WebSocket /ws --> Go Gateway -- framed TCP --> C++ ASR workers
```

Gateway 只负责连接、session、音频顺序和 worker 路由；模型加载、采样率转换、
stream 状态和推理由 worker 负责。每个 session 在整个生命周期内固定到一个
worker，并由 worker 为它创建独立的 streaming stream。

扩展后台负责浏览器侧的连接单例。它维护 ASR 的 active Port、active Tab 和
Gateway 返回的 `sessionId`。手动点击字幕刷新时，扩展发送 `forceNew`，先关闭旧
WebSocket，再创建新的 WebSocket。浏览器页面自动刷新仍按原有宽限期逻辑恢复连接。

## 当前状态

- 已实现 Go WebSocket Gateway。
- 暂不包含鉴权；`CheckOrigin` 当前允许所有来源，后续应在 Gateway middleware 增加鉴权。
- worker 使用本项目定义的 framed TCP 协议，避免 PCM 音频经过 base64。
- 当前提交包含真实 sherpa-onnx C++ worker、协议头和构建脚本；协议见 `workers/cpp/README.md`。
- 未连接 worker 时 Gateway 仍可启动，但 `/health` 会报告 worker 不可用，`session.start` 会返回错误。
- `ASR_AUTO_START_WORKERS=1`（默认）时，Gateway 会按 `ASR_WORKERS` 自动启动本地 worker；
  Gateway 退出时只回收自己启动的子进程。

## 启动

需要安装 Go 1.22+，首次执行会下载 `github.com/gorilla/websocket`。先构建一次真实
C++ worker：

```powershell
cd ASR_GOLANG
& .\workers\cpp\build.ps1
```

```powershell
cd ASR_GOLANG
$env:ASR_GOLANG_ADDR = "127.0.0.1:8765"
$env:ASR_WORKERS = "127.0.0.1:9101,127.0.0.1:9102,127.0.0.1:9103"
$env:ASR_MODEL_DIR = "<sherpa-onnx 模型目录，如 sherpa-onnx-streaming-zipformer-en-2023-06-26>"
go mod tidy
go run .\cmd\gateway
```

上面只需要启动 Gateway；它会自动拉起 9101/9102/9103 三个 C++ worker。

浏览器协议仍然是：

```json
{"type":"session.start","sampleRate":48000}
```

随后发送 PCM16LE binary 帧，并支持已有的 `session.config`、`audio.config`、
`audio.meta`、`session.stop`、`session.ping` 和 `client.log`。

## Stream 隔离验证

仓库提供了不依赖 sherpa-onnx SDK 的协议测试 worker。它会为每个 session 返回
不同的 `streamId`，并在每个结果中回显对应的帧序号：

```powershell
# Terminal 1
python .\workers\mock_worker.py --port 9101

# Terminal 2
$env:ASR_GOLANG_ADDR = "127.0.0.1:8766"
$env:ASR_WORKERS = "127.0.0.1:9101"
go run .\cmd\gateway

# Terminal 3
python .\tests\stream_isolation.py
```

看到 `STREAM_ISOLATION_OK` 表示 Gateway 层已经验证：每个 session 获得独立
stream，连续音频帧不会串到另一个 session；同一个 WebSocket 的重复 `session.start`
会被拒绝，`session.stop` 后再次 start 才会获得新的 stream。真实 C++ worker 仍必须
遵循同样的 `start(sessionId) -> create one stream` 约束。

## 真实 sherpa-onnx C++ worker

如果机器上没有 C++ SDK，可以使用仓库中的脚本从 `sherpa-onnx-core` 安装包准备
headers/import libraries，然后用 Visual Studio x64 编译：

```powershell
cd ASR_GOLANG
& .\workers\cpp\build.ps1
```

启动真实 worker：

```powershell
$env:ASR_MODEL_DIR = "<sherpa-onnx 模型目录，如 sherpa-onnx-streaming-zipformer-en-2023-06-26>"
$env:ASR_PROVIDER = "cpu"
$env:ASR_NUM_THREADS = "2"
& .\workers\cpp\bin\sherpa_worker.exe 9101
```

另一个终端启动 Gateway：

```powershell
cd ASR_GOLANG
$env:ASR_GOLANG_ADDR = "127.0.0.1:8766"
$env:ASR_WORKERS = "127.0.0.1:9101"
go run .\cmd\gateway
```

然后运行真实模型隔离测试：

```powershell
python .\tests\real_worker_stream_isolation.py
```

测试会读取模型包中的真实语音，创建两个并发 session，检查两个 native stream
互不复用、重复 start 被拒绝、stop 后再次 start 创建新 stream，并验证返回的识别
结果带有正确的 stream id。

## 环境变量

- `ASR_GOLANG_ADDR`：Gateway 监听地址，默认 `127.0.0.1:8765`。
- `ASR_WORKERS`：逗号分隔的 worker TCP 地址，默认 `127.0.0.1:9101,127.0.0.1:9102,127.0.0.1:9103`。
- `ASR_MODEL`：传给 worker 的默认模型标识，可由 `session.start.model` 覆盖。
- `ASR_AUTO_START_WORKERS`：是否自动启动本机 worker，默认 `1`；设为 `0` 时只连接外部 worker。
- `ASR_WORKER_BINARY`：worker 可执行文件路径；默认 `workers/cpp/bin/sherpa_worker.exe`。
- `ASR_MODEL_DIR`：传给自动启动 worker 的模型目录。
- `ASR_PUNCT_MODEL_DIR`：英文在线标点与大小写模型目录；未加载离线模型时，correction session 的 `subtitle.revise` 只加标点（词不变）。
- `ASR_LANES`：车道列表，顺序即优先级，默认 `workers`。每个会话在 `session.start` 时绑定第一条有余量的车道，直到结束都不跨车道，所以车道之间不会串字幕。全部车道满载时不排队：握手阶段返回 HTTP 503，已连接的会话以 1013 关闭。
  - `workers`：C++ sherpa-onnx worker 池（`ASR_WORKERS`，池内按 provider 分层）。
  - 外部模型接入时实现 `cmd/gateway/main.go` 里的 `lane` 接口并在这里登记即可。
- `ASR_CORRECTION_MODEL_DIR`：two-pass 第二遍的离线模型目录（sherpa-onnx Moonshine，含 `preprocess.onnx`、`encode*.onnx`、`uncached_decode*.onnx`、`cached_decode*.onnx`、`tokens.txt`）。默认空 = 不加载。
  非空时，`correction:true` 的会话由第一遍按 endpoint 定段，整段 PCM 交给离线模型重新识别，结果按同一个 `segmentId` 发 `subtitle.revise`（`source:"offline"`）覆盖第一遍的行。
- `ASR_CORRECTION_PROVIDER` / `ASR_CORRECTION_THREADS`：第二遍的设备和线程数；设备留空则跟随 worker 自己的 provider（线程默认 `1`）。离线识别器在进程内由单个后台线程串行调用（CUDA 下并发解码会崩溃）。
- `ASR_PROVIDER`：worker provider，默认 `cpu`。
- `ASR_NUM_THREADS`：每个 worker 的 ONNX Runtime 线程数，默认 `2`。

当前 Gateway 假设 `ASR_WORKERS` 中的 worker 属于同一个 model pool；如果后续同时
部署多种语言或模型版本，需要把 worker capability 加入 hello 握手，再按 model key
分别路由，不能让不同模型的 worker 混在同一个池中。

## 设计约束

1. session 只能绑定一个 worker，不能在 stream 中途迁移。
2. worker 必须为每个 session 创建独立 stream/context。
3. model instance 可以服务多个 stream，但必须遵循 worker 自己的线程安全策略。
4. Gateway 不会无限缓存音频；worker 连接断开时发送错误，客户端需要重连。
5. 同一个 WebSocket 在一个 ASR 推理 active 时再次发送 `session.start` 会收到错误；
   Gateway 不会主动销毁或替换当前推理。必须先发送 `session.stop`，停止完成后才允许
   下一次 `session.start` 创建新的 stream。

