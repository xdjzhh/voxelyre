// Browser-side reference client for the server-controlled WebSocket relay.
// The browser sends binary PCM frames to realtime-talk. The server owns the
// Qwen WebSocket and forwards model events back as JSON text frames.

const CAPTURE_WORKLET = `
class RealtimeTalkCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.targetRate = 16000;
    this.ratio = sampleRate / this.targetRate;
    this.input = [];
    this.readIndex = 0;
    this.output = [];
    this.chunkSize = 320;
  }
  process(inputs) {
    const input = inputs[0] && inputs[0][0];
    if (!input || input.length === 0) return true;
    for (let i = 0; i < input.length; i++) this.input.push(input[i]);
    while (this.input.length - this.readIndex >= 2) {
      const index = Math.floor(this.readIndex);
      const fraction = this.readIndex - index;
      const sample = this.input[index] * (1 - fraction) + this.input[index + 1] * fraction;
      this.output.push(sample);
      this.readIndex += this.ratio;
      if (this.output.length >= this.chunkSize) {
        const pcm = new Int16Array(this.chunkSize);
        for (let i = 0; i < this.chunkSize; i++) {
          const value = Math.max(-1, Math.min(1, this.output[i]));
          pcm[i] = value < 0 ? value * 32768 : value * 32767;
        }
        this.output.splice(0, this.chunkSize);
        this.port.postMessage(pcm.buffer, [pcm.buffer]);
      }
    }
    const consumed = Math.floor(this.readIndex);
    if (consumed > 0) {
      this.input.splice(0, consumed);
      this.readIndex -= consumed;
    }
    return true;
  }
}
registerProcessor("realtime-talk-capture", RealtimeTalkCapture);
`;

function decodeBase64Pcm16(value) {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

export async function connectRealtimeTalk({
  wsUrl = "ws://127.0.0.1:8780/ws",
  sharedToken = "",
  adminToken = "",
  instructions = "你是英语口语练习助手。请围绕当前视频场景和用户进行自然对话。",
  vadType = "semantic_vad",
  silenceDurationMs = 600,
  onEvent = () => {},
} = {}) {
  const localStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const audioContext = new AudioContext();
  await audioContext.resume();

  const workletUrl = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
  await audioContext.audioWorklet.addModule(workletUrl);
  URL.revokeObjectURL(workletUrl);

  const source = audioContext.createMediaStreamSource(localStream);
  const captureNode = new AudioWorkletNode(audioContext, "realtime-talk-capture");
  const silentGain = audioContext.createGain();
  silentGain.gain.value = 0;
  source.connect(captureNode).connect(silentGain).connect(audioContext.destination);

  const websocket = new WebSocket(wsUrl);
  websocket.binaryType = "arraybuffer";
  let sessionId = null;
  let closed = false;
  let ready = false;
  let nextPlaybackTime = audioContext.currentTime;
  let readyResolve;
  let readyReject;
  const readyPromise = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });

  function dispatch(event) {
    try {
      onEvent(event);
    } catch (error) {
      console.error("[realtime-talk] event handler failed", error);
    }
  }

  function playPcm16(delta, sampleRate = 24000) {
    if (!delta || closed) return;
    const pcm = decodeBase64Pcm16(delta);
    if (!pcm.length) return;
    const buffer = audioContext.createBuffer(1, pcm.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
    const sourceNode = audioContext.createBufferSource();
    sourceNode.buffer = buffer;
    sourceNode.connect(audioContext.destination);
    nextPlaybackTime = Math.max(nextPlaybackTime, audioContext.currentTime + 0.02);
    sourceNode.start(nextPlaybackTime);
    nextPlaybackTime += buffer.duration;
  }

  websocket.onopen = () => {
    websocket.send(JSON.stringify({
      type: "session.start",
      token: sharedToken || undefined,
      sampleRate: 16000,
      instructions,
      vadType,
      silenceDurationMs,
      modalities: ["text", "audio"],
      inputAudioTranscription: true,
    }));
  };

  websocket.onmessage = ({ data }) => {
    if (typeof data !== "string") return;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    dispatch(event);
    if (event.type === "session.accepted") sessionId = event.sessionId;
    if (event.type === "session.ready") {
      ready = true;
      readyResolve();
    }
    if (event.type === "response.audio.delta") {
      playPcm16(event.delta, event.sample_rate || 24000);
    }
    if (event.type === "error" && !ready) {
      readyReject(new Error(event.error?.message || "realtime-talk session failed"));
    }
  };

  websocket.onerror = () => {
    if (!ready) readyReject(new Error("realtime-talk WebSocket failed"));
  };

  websocket.onclose = (event) => {
    if (!ready && !closed) {
      readyReject(new Error(`realtime-talk WebSocket closed (${event.code})`));
    }
    dispatch({
      type: "session.closed",
      code: event.code,
      reason: event.reason,
    });
  };

  captureNode.port.onmessage = ({ data }) => {
    if (!closed && ready && websocket.readyState === WebSocket.OPEN) {
      websocket.send(data);
    }
  };

  await readyPromise;

  return {
    websocket,
    sessionId,
    localStream,
    audioContext,
    async close() {
      if (closed) return;
      closed = true;
      ready = false;
      captureNode.disconnect();
      source.disconnect();
      silentGain.disconnect();
      localStream.getTracks().forEach((track) => track.stop());
      try {
        if (sessionId) {
          const closeUrl = new URL(wsUrl);
          closeUrl.protocol = closeUrl.protocol === "wss:" ? "https:" : "http:";
          closeUrl.pathname = `/api/ws/sessions/${encodeURIComponent(sessionId)}`;
          closeUrl.search = "";
          const headers = adminToken ? { "X-Realtime-Talk-Admin-Token": adminToken } : {};
          await fetch(closeUrl, { method: "DELETE", headers });
        }
      } finally {
        websocket.close(1000, "client_close");
        await audioContext.close();
      }
    },
  };
}
