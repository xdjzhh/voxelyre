// TinyASR 方案宿主：识别全部在本机 Worker 内完成，不连接任何服务器。
// 每个 content port 对应 Worker 里的一个会话。
let localWorker;
let nextSession = 0;
const localPorts = new Map();

// 确保 Worker 存在并返回它；错误时通知所有挂载的 port（content / SW transport）
function ensureLocalWorker() {
  if (localWorker) return localWorker;
  const worker = new Worker(chrome.runtime.getURL("local-asr/worker.js"), { type: "module" });
  localWorker = worker;
  worker.onmessage = ({ data }) => localPorts.get(data.session)?.postMessage(data);
  worker.onerror = (error) => {
    // module worker 在模块图加载/求值阶段失败时 ErrorEvent 往往没有 message，
    // 把 filename/lineno/error 一起带上，否则只会看到一句"启动失败"无法定位
    const detail = [
      error.message, error.filename && `${error.filename.split("/").pop()}:${error.lineno}:${error.colno}`,
      error.error && (error.error.stack || String(error.error)),
    ].filter(Boolean).join(" | ") || "内置 ASR Worker 启动失败";
    console.error("[local-asr] worker error", error);
    for (const client of localPorts.values()) {
      client.postMessage({ event: { type: "error", error: detail } });
      client.disconnect();
    }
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
  log(`TinyASR 直连会话 #${session} 建立`);

  // offscreen 只跑 TinyASR 引擎：engine 字段写死，仅与 worker 的 session.start 控制消息保持约定
  const startControl = (message) => ({
    type: "session.start",
    engine: "tinyasr",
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
      return;
    }
    if (message.type === "SESSION_RESTART") {
      // 原地重置：同 session 重发 session.start，worker 释放旧流重建（模型缓存不重载）
      worker.postMessage({ session, control: startControl(message) });
      return;
    }
    if (message.type === "SESSION_STOP") {
      worker.postMessage({ session, control: { type: "session.stop" } });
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
      worker.postMessage({ session, pcm: buffer }, [buffer]);
      return;
    }
  });

  port.onDisconnect.addListener(() => {
    localPorts.delete(session);
    worker.postMessage({ session, disconnect: true });
    log(`TinyASR 直连会话 #${session} 断开`);
  });
});
