# realtime-talk

`realtime-talk` 是 Lingo Overlay 的 Qwen Realtime WebRTC 信令代理。当前版本只代理 SDP，不转发媒体流。

## 连接拓扑

当前实现不是“前端到后端再到千问的一条 WebRTC”。实际拓扑是：

```text
Chrome 悬浮窗 ──HTTP(SDP Offer)──> realtime-talk ──HTTP(SDP Offer)──> Qwen
Chrome 悬浮窗 <─HTTP(SDP Answer)── realtime-talk <─HTTP(SDP Answer)── Qwen

完成 SDP 交换后：

Chrome 浏览器 <════════ WebRTC RTP 音频 + DataChannel 事件 ════════> Qwen
                         （realtime-talk 不在媒体路径中）
```

后端只负责：

1. 保存 Qwen API Key；
2. 接收浏览器生成的 SDP Offer；
3. 使用工作空间绑定的 Qwen WebRTC 地址转发 Offer；
4. 把 Qwen 的 SDP Answer 返回浏览器。

这样做的好处是低延迟，并且不需要后端承载音频流。若要求音频必须经过后端，则需要后端分别建立两条 WebRTC 连接：浏览器↔后端、后端↔Qwen，再使用 `aiortc`、Pion 等实现 RTP/音频和 DataChannel 桥接；那是两个独立的 WebRTC 会话，不是一条连接。

## Qwen WebRTC 生命周期

1. 悬浮窗调用 `navigator.mediaDevices.getUserMedia({audio: true})`，取得麦克风轨道。
2. 创建 `RTCPeerConnection`，添加音频轨道。
3. 创建 DataChannel，用来发送 `session.update` 和接收模型事件。
4. 调用 `createOffer()`，得到浏览器 SDP Offer。
5. 将 Offer 原文以 `Content-Type: application/sdp` POST 到：

   ```text
   http://127.0.0.1:8780/api/webrtc/offer
   ```

6. `realtime-talk` 使用服务端 API Key 调用 Qwen：

   ```text
   https://{WorkspaceId}.cn-beijing.maas.aliyuncs.com/api/v1/webrtc/realtime?model=qwen3.8-omni-flash-realtime
   ```

7. 后端返回 Qwen 的 SDP Answer，浏览器调用 `setRemoteDescription()`。
8. 连接建立后，浏览器通过 RTP 持续发送麦克风音频；Qwen 的语音回复通过远端音频轨道返回。
9. DataChannel 中发送会话配置：输出模态、音色、语义 VAD、场景概要，以及可选的输入音频转写配置。
10. 监听 `input_audio_buffer.speech_started`、`input_audio_buffer.speech_stopped`、`response.audio_transcript.delta`、`response.done` 等事件。
11. 对话结束时停止本地媒体轨道并关闭 `RTCPeerConnection`。

WebRTC 模式使用服务端 VAD，不需要浏览器手动发送 `input_audio_buffer.append`、`commit` 或 `response.create`。如果需要“按住说话、松开提交”的手动模式，应改用 WebSocket。

## 启动

PowerShell 示例：

```powershell
cd D:\VideoDownload\realtime-talk
$env:DASHSCOPE_API_KEY = "sk-..."
$env:QWEN_WORKSPACE_ID = "..."
$env:QWEN_REALTIME_REGION = "cn-beijing"
python server.py
```

检查：

```text
GET http://127.0.0.1:8780/health
```

## 与官方文档的对应关系

- Qwen WebRTC 地址和 SDP 交换：
  https://help.aliyun.com/en/model-studio/best-practice-webrtc-omni-realtime
- Qwen 实时协议与事件：
  https://help.aliyun.com/zh/model-studio/realtime
- 客户端 `session.update` 和音频/VAD 参数：
  https://help.aliyun.com/zh/model-studio/client-events
