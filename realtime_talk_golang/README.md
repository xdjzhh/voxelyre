# realtime_talk_golang

Go implementation of the `realtime-talk` relay. It keeps the browser-facing
protocol compatible with the extension on `ws://127.0.0.1:8780/ws`, while
using one isolated `Session` and one upstream Qwen WebSocket per browser
connection. Audio frames are never routed through another realtime connection.
Each browser WebSocket gets its own generated `realtimeSessionID`, matching the
connection-level isolation used by `ASR_GOLANG`: a second browser connection
gets a second isolated Qwen WebSocket. User-level ownership is intentionally
not enforced yet; a future `authSessionID` owner index can be added later.
Keep `REALTIME_TALK_SHARED_TOKEN` enabled when the endpoint is exposed beyond
the local extension.
The generated realtime session ID is returned in the existing wire fields
`sessionId` and `streamId` for protocol compatibility; internally it is always
named `realtimeSessionID`.

The default model is `qwen-audio-3.1-realtime-flash`. The service reads only
`realtime_talk_golang/.env` (or `.env` beside the compiled binary); process
environment variables override values from the file. The old Python
`realtime-talk` directory is not a runtime dependency.

```powershell
cd realtime_talk_golang
go mod download
go run .
```

The browser start event does not require a user identity. The server creates
the connection-scoped ID when the WebSocket is accepted:

```json
{"type":"session.start","sampleRate":16000}
```

`sessionId` in server events and `/api/ws/sessions/{sessionId}` is the
realtime connection handle, not a login ID and not Qwen's internal session ID.

The Go relay does not infer browser tabs, extension profiles, or active-port
ownership. It keeps each accepted browser WebSocket isolated and creates one
Qwen WebSocket for it. If a future client needs a tab/profile singleton, that
connection-control decision must be made by the client-side connection owner;
the server can then close a known `realtimeSessionID` through the authenticated
DELETE endpoint. A future `authSessionID` may add user-level ownership later,
but it is deliberately not part of the current protocol.

The current extension is that connection owner. Its background context keeps a
separate `realtimeTalkActivePort`, `realtimeTalkActiveTabId`, and
`realtimeTalkSessionId`. Opening a second tab reports the existing connection as
busy. Clicking the realtime-talk refresh button sends `forceNew`, closes the old
browser/Qwen WebSocket through the background context, and only then creates the
new connection. A browser page reload keeps the existing reconnect behavior.

For a lower-memory deployment:

```powershell
go build -trimpath -ldflags='-s -w' -o realtime_talk_golang.exe .
.\realtime_talk_golang.exe
```

Useful settings are `QWEN_REALTIME_MODEL`, `QWEN_REALTIME_REGION`,
`QWEN_WORKSPACE_ID`, `DASHSCOPE_API_KEY`, `REALTIME_TALK_MAX_SESSIONS`,
`REALTIME_TALK_MAX_SESSION_SECONDS`, and
`REALTIME_TALK_MAX_AUDIO_FRAME_BYTES`.

In context mode the browser also sends the video title as `videoContext`
and `videoTranscript` (the subtitles up to the current position). Once at
session start the relay adds the last 4000 characters of the transcript to
the instructions as `【视频字幕】`. When `videoContext` and `videoTranscript`
add up to more than 4500 characters, the relay truncates them before use: the
title keeps its first 500 characters and the transcript keeps its last 4000,
independently of each other. The size of the message
itself is capped by the 4 MB WebSocket read limit. The `brief` summary chain in `ai-chains.json` (`【视频概要】`,
`session.context.pending`) is currently disabled; its code is kept in
`brief.go`.

`GET /health` reports active isolated sessions. The authenticated
`DELETE /api/ws/sessions/{sessionId}` endpoint closes both the browser and
Qwen connections, matching the Python relay's operational interface.
