let localWorker;
let nextSession = 0;
const localPorts = new Map();
// Local 20M remains the first-pass renderer.  This map contains only the
// optional correction connection for the same browser session; it never
// shares PCM or stream state with another session.
const correctionSessions = new Map();

function correctionWsUrl() {
  return String(globalThis.VOXELYRE_ASR_WS || "ws://127.0.0.1/asr/ws");
}

function postCorrectionState(state, event) {
  const port = localPorts.get(state.session);
  if (!port) return;
  try { port.postMessage({ session: state.session, event }); } catch (_e) {}
}

function closeCorrection(session, reason = "closed") {
  const state = correctionSessions.get(session);
  if (!state) return;
  correctionSessions.delete(session);
  state.ready = false;
  try {
    if (state.socket.readyState === WebSocket.OPEN) {
      state.socket.send(JSON.stringify({ type: "session.stop", reason }));
    }
    state.socket.close();
  } catch (_e) {}
}

function forwardCorrectionEvent(state, event) {
  if (!event || typeof event !== "object") return;
  if ((event.type === "subtitle.partial" || event.type === "subtitle.final" || event.type === "subtitle.revise")
      && Number.isFinite(state.videoOrigin) && !event.absoluteTime) {
    event = {
      ...event,
      // The correction stream intentionally starts at the first frame seen
      // after WS readiness. Convert its relative timestamps back to the
      // video's timeline so it can replace the local 20M line correctly.
      start: Number(event.start || 0) + state.videoOrigin,
      end: Number(event.end || event.start || 0) + state.videoOrigin,
      absoluteTime: true,
    };
  }
  // The C++ branch emits subtitle.revise in correction mode. Moonshine emits
  // partial/final lines, so normalize both branches to the replacement event
  // consumed by the existing subtitle renderer. This avoids duplicate lines
  // while keeping the local 20M line visible until correction arrives.
  if (event.type === "subtitle.partial" || event.type === "subtitle.final") {
    event = {
      ...event,
      type: "subtitle.revise",
      complete: event.complete === true || event.type === "subtitle.final",
    };
  }
  if (event.type === "subtitle.revise" || event.type === "asr.state" || event.type === "error") {
    postCorrectionState(state, event);
  }
}

function openCorrection(session, message, port) {
  closeCorrection(session, "restart");
  let socket;
  try {
    socket = new WebSocket(correctionWsUrl());
  } catch (error) {
    postCorrectionState({ session }, { type: "asr.state", state: "correction-unavailable", detail: error.message || String(error) });
    return;
  }
  socket.binaryType = "arraybuffer";
  const state = { session, socket, port, ready: false, videoOrigin: null };
  correctionSessions.set(session, state);
  socket.onopen = () => {
    if (correctionSessions.get(session) !== state) return;
    state.ready = true;
    socket.send(JSON.stringify({
      type: "session.start",
      engine: "zipformer",
      language: "en",
      encoding: "pcm_s16le",
      sampleRate: Number(message.sampleRate) || 16000,
      correction: true,
    }));
    postCorrectionState(state, { type: "asr.state", state: "correction-ready" });
  };
  socket.onmessage = ({ data }) => {
    if (typeof data !== "string") return;
    try { forwardCorrectionEvent(state, JSON.parse(data)); } catch (_e) {}
  };
  socket.onerror = () => {
    if (correctionSessions.get(session) !== state) return;
    state.ready = false;
    postCorrectionState(state, { type: "asr.state", state: "correction-unavailable" });
  };
  socket.onclose = () => {
    if (correctionSessions.get(session) !== state) return;
    correctionSessions.delete(session);
    state.ready = false;
    postCorrectionState(state, { type: "asr.state", state: "correction-closed" });
  };
}

function sendCorrectionPcm(session, message, buffer) {
  const state = correctionSessions.get(session);
  // Deliberately do not queue audio while the correction WS is connecting or
  // unavailable. The next frame after OPEN starts a fresh correction stream.
  if (!state || !state.ready || state.socket.readyState !== WebSocket.OPEN) return;
  try {
    if (state.videoOrigin === null && Number.isFinite(Number(message.videoStart))) {
      state.videoOrigin = Number(message.videoStart);
    }
    if (Number.isFinite(Number(message.videoEnd))) {
      state.socket.send(JSON.stringify({
        type: "audio.meta",
        videoStart: Number(message.videoStart),
        videoEnd: Number(message.videoEnd),
        captureWallMs: Number(message.captureWallMs),
        sampleRate: Number(message.sampleRate) || 16000,
      }));
    }
    state.socket.send(buffer);
  } catch (_e) {
    state.ready = false;
  }
}

// 确保 Worker 存在并返回它；错误时通知所有挂载的 port（content / SW transport）
function ensureLocalWorker() {
  if (localWorker) return localWorker;
  const worker = new Worker(chrome.runtime.getURL("local-asr/worker.js"), { type: "module" });
  localWorker = worker;
  worker.onmessage = ({ data }) => localPorts.get(data.session)?.postMessage(data);
  worker.onerror = (error) => {
    for (const client of localPorts.values()) {
      client.postMessage({ event: { type: "error", error: error.message || "内置 ASR Worker 启动失败" } });
      client.disconnect();
    }
    for (const session of correctionSessions.keys()) closeCorrection(session, "worker-error");
    localPorts.clear();
    worker.terminate();
    localWorker = null;
  };
  return worker;
}

// ---------- 内置方案直连通道（content -> offscreen，绕过 SW） ----------
// 根因修复：MV3 SW 有 30s 空闲回收，视频暂停期 PCM 停流时 SW 被杀导致
// local-asr port 断开（1006 循环重连）。offscreen document 生命周期独立，
// PCM 数据面与 worker 事件直连 content 后不再受 SW 回收影响。
// SW 仅承担控制面（创建 offscreen、popup 状态）。
function b64ToBuf(base64) {
  const value = atob(base64);
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) bytes[i] = value.charCodeAt(i);
  return bytes.buffer;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "local-asr") {
    // （遗留路径）background LocalAsrTransport 桥
    const worker = ensureLocalWorker();
    const session = ++nextSession;
    localPorts.set(session, port);
    port.onMessage.addListener((message) => {
      const pcm = message.pcm ? Int16Array.from(message.pcm).buffer : null;
      worker.postMessage({ session, control: message.control, pcm }, pcm ? [pcm] : []);
    });
    port.onDisconnect.addListener(() => {
      localPorts.delete(session);
      worker.postMessage({ session, disconnect: true });
    });
    return;
  }

  if (port.name !== "pcm-local") return;
  const worker = ensureLocalWorker();
  const session = ++nextSession;
  localPorts.set(session, port);

  const log = (msg) => {
    try { chrome.runtime.sendMessage({ type: "A_LOG", msg: `[OFFSCREEN] ${msg}` }); } catch (_e) {}
  };
  log(`内置直连会话 #${session} 建立`);

  const startControl = (message) => ({
    type: "session.start",
    engine: "zipformer",
    language: "en",
    encoding: "pcm_s16le",
    sampleRate: Number(message.sampleRate) || 16000,
  });

  port.onMessage.addListener((message) => {
    if (!message || !message.type) return;

    // 应用层心跳：offscreen 持有 port 无需保活，忽略即可
    if (message.type === "keepalive") return;

    if (message.type === "SESSION_START") {
      worker.postMessage({ session, control: startControl(message) });
      openCorrection(session, message, port);
      return;
    }
    if (message.type === "SESSION_RESTART") {
      // 原地重置：同 session 重发 session.start，worker 释放旧流重建（模型缓存不重载）
      worker.postMessage({ session, control: startControl(message) });
      openCorrection(session, message, port);
      return;
    }
    if (message.type === "SESSION_STOP") {
      worker.postMessage({ session, control: { type: "session.stop" } });
      closeCorrection(session, "client-stop");
      return;
    }
    if (message.type === "pcm") {
      const buffer = b64ToBuf(String(message.b64 || ""));
      if (!buffer.byteLength) return;
      // control（audio.meta）与 pcm 必须拆成两条消息：worker 的 handle 是
      // if/else 链，合并发送会走 audio.meta 分支导致 PCM 被整条丢弃
      // （与 WS 方案语义一致：meta 是独立 JSON 帧，pcm 是独立二进制帧）。
      if (Number.isFinite(Number(message.videoEnd))) {
        worker.postMessage({
          session,
          control: {
            type: "audio.meta",
            videoStart: Number(message.videoStart),
            videoEnd: Number(message.videoEnd),
            captureWallMs: Number(message.captureWallMs),
            sampleRate: Number(message.sampleRate),
          },
        });
      }
      const correctionBuffer = buffer.slice(0);
      worker.postMessage({ session, pcm: buffer }, [buffer]);
      sendCorrectionPcm(session, message, correctionBuffer);
      return;
    }
  });

  port.onDisconnect.addListener(() => {
    localPorts.delete(session);
    closeCorrection(session, "port-disconnect");
    worker.postMessage({ session, disconnect: true });
    log(`内置直连会话 #${session} 断开`);
  });
});
