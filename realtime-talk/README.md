# realtime-talk

`realtime-talk` is a server-controlled WebSocket relay for Qwen Omni Realtime.
The browser never connects to Qwen directly; the backend owns the Qwen
WebSocket and can close it through an authenticated HTTP endpoint.

## Topology

```text
Browser extension -- WebSocket --> realtime-talk -- WebSocket --> Qwen
        binary PCM + JSON                 API key stays here
```

The browser sends binary mono PCM16 frames at 16 kHz upstream. The backend
converts each frame to Qwen's `input_audio_buffer.append` event and forwards
Qwen JSON events back to the browser. Model audio deltas are forwarded as JSON;
the reference client plays the PCM16 deltas in an AudioContext.

## Endpoints

### Browser WebSocket

```text
ws://127.0.0.1:8780/ws
```

The first browser message must be:

```json
{
  "type": "session.start",
  "token": "optional-shared-token",
  "sampleRate": 16000,
  "instructions": "你是当前视频场景下的口语练习助手。",
  "vadType": "semantic_vad",
  "silenceDurationMs": 600,
  "modalities": ["text", "audio"],
  "inputAudioTranscription": true
}
```

The server returns `session.accepted` with a server-generated `sessionId`,
then forwards Qwen's `session.created` and `session.updated` events. After the
custom `session.ready` event arrives, send binary PCM16 frames. Control frames
are JSON; supported client events are `session.stop`, `session.ping`,
`response.cancel`, `response.create`, and `conversation.item.create`.

### Force-close endpoint

```text
DELETE http://127.0.0.1:8780/api/ws/sessions/{sessionId}
```

The endpoint requires the server-only admin token as:

```text
X-Realtime-Talk-Admin-Token: <admin-token>
```

This endpoint closes both the server-owned Qwen WebSocket and the browser
WebSocket. It is a real server-side close, not a browser advisory signal.
Never put the admin token in the open-source extension.

Every accepted browser connection prints a dedicated `sessionId` in the
server terminal. The log includes the force-close URL, so an abandoned
session can be removed from PowerShell without reconnecting the extension:

```powershell
$sessionId = "paste-the-sessionId-from-the-server-log"
$adminToken = "the-REALTIME_TALK_ADMIN_TOKEN-value-from-.env"
Invoke-RestMethod `
  -Method Delete `
  -Uri "http://127.0.0.1:8780/api/ws/sessions/$sessionId" `
  -Headers @{ "X-Realtime-Talk-Admin-Token" = $adminToken }
```

The response contains `serverClosedQwenConnection: true` when the server
closed both the Qwen WebSocket and the browser WebSocket.

### Health

```text
GET http://127.0.0.1:8780/health
```

## Configuration

The server automatically loads `realtime-talk/.env` at startup. Existing
process environment variables take precedence. `.env.example` is only a
template and is never loaded automatically.

```powershell
cd D:\VideoDownload\realtime-talk
Copy-Item .env.example .env

# Edit .env and fill in the credentials before starting the service.
# The .env file is ignored by Git.

# Process variables, when set, override values from .env.
# For example: $env:REALTIME_TALK_MAX_SESSION_SECONDS = "60"

python server.py
```

Set `REALTIME_TALK_MAX_SESSION_SECONDS=0` to disable the application timeout.
Set it to `60` for a one-minute server-controlled session limit.

## Install

```powershell
pip install -r requirements.txt
```

`browser-client.example.js` is a reference client. It captures microphone
audio through AudioWorklet, sends binary PCM over WebSocket, and calls the
force-close endpoint when its `close()` method is used.

## Official Qwen references

- [Qwen Omni Realtime WebSocket](https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access)
- [Qwen Realtime client events](https://help.aliyun.com/zh/model-studio/client-events)
- [Qwen Realtime model overview](https://help.aliyun.com/zh/model-studio/realtime)
