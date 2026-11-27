# C++ ASR Worker Protocol

Go Gateway 与 C++ worker 使用 TCP 长度前缀帧，默认端口为 `9101`、`9102`、`9103`。

每个 frame 的格式：

```text
uint32  body_length          // big endian，包含 body
uint8   kind
uint16  session_id_length    // big endian
bytes   session_id
bytes   payload
```

`body_length` 不能超过 4 MiB。

## Gateway -> Worker

| kind | 含义 | payload |
|---:|---|---|
| 1 | hello | UTF-8 JSON，例如 `{"protocol":1,"role":"gateway"}` |
| 2 | start | UTF-8 JSON：`{"sampleRate":48000,"model":"..."}` |
| 3 | config | UTF-8 JSON：`{"sampleRate":48000}` |
| 4 | audio | `flags(1) + videoStart(8 LE) + videoEnd(8 LE) + captureWallMs(8 LE) + PCM16LE` |
| 5 | stop | UTF-8 reason |
| 6 | ping | 空 |

audio 的 `flags & 1` 表示 metadata 有效。三个 double 使用 IEEE-754 little-endian。
PCM 仍然是浏览器上传的原始采样率；worker 负责重采样到 16 kHz。

## Worker -> Gateway

| kind | 含义 | payload |
|---:|---|---|
| 101 | ready | JSON，例如 `{"model":"sherpa-onnx:..."}` |
| 102 | result | 浏览器可直接消费的 JSON，例如 `{"type":"subtitle.partial",...}` |
| 103 | state | JSON，例如 `{"type":"asr.state","state":"stopped"}` |
| 104 | error | JSON，例如 `{"type":"error","error":"..."}` |
| 105 | pong | 空 |

## C++ worker 的生命周期

1. 监听 TCP 并接受 Gateway 连接。
2. 收到 `hello` 后返回可选的 `pong` 或等待第一个 `start`。
3. `start(sessionId)` 时从对应的 model pool 选择/绑定一个 model instance，创建独立 stream；
   同一个 session 在已有 active stream 时再次 start 应返回错误，不能静默销毁旧 stream。
4. 每个 `audio(sessionId)` 只能写入该 session 的 stream。
5. endpoint 产生最终段时发送 `subtitle.final`；中间结果发送 `subtitle.partial`。
6. `stop(sessionId)` 时 flush stream，发送剩余 final 段，再发送 `asr.state=stopped`。
7. session 结束后释放 stream，但不要频繁销毁 model instance。

C++ worker 可以将同一个 model instance 的 session 操作串行化；如果确认底层
recognizer 支持并发，再增加 instance 内部并行度。不要共享同一个 stream。

当前 sherpa-onnx C++ wrapper 提供 `CreateStream`、`IsReady`、`Decode`、
`GetResult` 和 `Reset`，并且提供多 stream 的 `Decode` 重载，因此后续可以先用
“一个 model instance + 多个独立 stream”，再根据压测决定是否增加 model
instance 或 batch decode。参考官方 `cxx-api.h`。

## Native engine integration

worker 内部建议维护两层对象：

```text
ModelPool<model_key>
  -> ModelInstance { OnlineRecognizer recognizer; mutex; sessions }
       -> SessionState { OnlineStream stream; resampler; audio_clock }
```

`ModelInstance` 在 worker 启动时加载并长期复用；`SessionState` 在 `start` 创建，
在 `stop`/断开时 flush 后释放。不要在每个 audio frame 上创建 recognizer，也不要
把一个 `OnlineStream` 交给多个 session。

`real_worker.cpp` 已提供基于 sherpa-onnx C API 的真实 worker 实现，使用一个
`OnlineRecognizer` model instance，并为每个 session 创建独立
`SherpaOnnxOnlineStream`。`build.ps1` 会将 `sherpa-onnx-core` 的 headers、import
library 和运行时 DLL 准备到本地目录，再使用 Visual Studio x64 编译。

默认构建脚本使用 `sherpa-onnx-core==2.0.1`，避免复用 Python 环境中版本不匹配的
native DLL；这不会修改现有 Python ASR 环境，而是安装到 `ASR_GOLANG/.worker-deps`。

