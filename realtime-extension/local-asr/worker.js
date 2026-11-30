// 内置 ASR Worker：仅 Zipformer INT8（moonshine 为远程 WS 方案的服务端模型，与扩展无关）
import { createOnlineRecognizer, initASRModule } from "./vendor/package/dist/index.js";

let recognizerPromise;
const states = new Map();
const queues = new Map();
// 全局单调递增分段序号：跨会话/原地重置永不回卷，
// 保证 segmentId 全局唯一，避免 content 侧按 id 替换时覆盖历史字幕行。
let segmentSeq = 0;

function resetStreamForGap(state, droppedAudioSeconds) {
  if (!state) return;
  state.recognizer.reset(state.stream);
  state.seconds += Math.max(0, droppedAudioSeconds || 0);
  state.segment = ++segmentSeq;
  state.start = state.seconds;
  state.lastText = "";
  state.meta = null;
  emit(state.session, {
    type: "asr.gap",
    droppedAudioSeconds: Math.max(0, droppedAudioSeconds || 0),
    reason: "local PCM queue exceeded 20 seconds",
  });
}

async function loadRecognizer() {
  const module = await initASRModule();
  for (const name of ["encoder.onnx", "decoder.onnx", "joiner.onnx", "tokens.txt"]) {
    const response = await fetch(new URL(`./model/${name}`, import.meta.url));
    if (!response.ok) throw new Error(`无法加载内置模型文件 ${name}: ${response.status}`);
    module.FS_createDataFile("/", name, new Uint8Array(await response.arrayBuffer()), true, false, true);
  }
  // The bundled 20M model reports model_type=zipformer. Using zipformer2
  // makes sherpa-onnx abort while reading its encoder metadata.
  return createOnlineRecognizer(module, { modelConfig: { debug: 0, modelType: "zipformer" } });
}

function emit(session, event) {
  postMessage({ session, event });
}

function decode(state, final = false) {
  const { recognizer, stream } = state;
  while (recognizer.isReady(stream)) {
    const started = performance.now();
    recognizer.decode(stream);
    state.lastPassMs = performance.now() - started;
    state.passCount++;
  }
  const text = recognizer.getResult(stream).text.trim();
  const displayText = text.toLowerCase();
  const endpoint = !final && recognizer.isEndpoint(stream);
  const complete = final || endpoint;
  if (displayText && (complete || displayText !== state.lastText)) {
    emit(state.session, {
      type: complete ? "subtitle.final" : "subtitle.partial",
      segmentId: `local-${state.session}-${state.segment}`,
      start: state.start, end: state.seconds, text: displayText, complete,
    });
    state.lastText = displayText;
    state.lastEventTime = performance.now();
    state.lastEventEnd = state.seconds;
    state.eventCount++;
  }
  if (endpoint) {
    recognizer.reset(stream);
    state.segment = ++segmentSeq; // 全局取号：重启/重置后不回卷，id 不与历史行冲突
    state.start = state.seconds;
    state.lastText = "";
  }
}

async function handle({ session, control, pcm, disconnect }) {
  if (control?.type === "session.start") {
    // #region debug-point worker-session-start
    console.info("[DBG:worker-session-start]", { session, prevSession: states.get(session)?.session ?? null, segmentSeq });
    // #endregion
    states.get(session)?.stream.free();
    states.delete(session);
    emit(session, { type: "asr.state", state: "starting", detail: "加载内置 Zipformer INT8" });
    recognizerPromise ??= loadRecognizer().catch((error) => {
      recognizerPromise = null;
      throw error;
    });
    const recognizer = await recognizerPromise;
    const state = {
      session, recognizer, stream: recognizer.createStream(), rate: control.sampleRate,
      seconds: 0, start: 0, segment: ++segmentSeq, lastText: "", lastLatency: -1,
      lastPassMs: 0, passCount: 0, lastEventEnd: 0, lastEventTime: 0, eventCount: 0,
    };
    states.set(session, state);
    emit(session, { type: "session.ready", sampleRate: 16000, inputSampleRate: state.rate });
    return;
  }
  const state = states.get(session);
  if (!state) {
    if (control?.type === "session.stop") postMessage({ session, closed: true });
    return;
  }
  if (disconnect || control?.type === "session.stop") {
    try {
      if (!disconnect) {
        state.stream.inputFinished();
        decode(state, true);
        emit(session, { type: "asr.state", state: "stopped" });
      }
    } finally {
      state.stream.free();
      states.delete(session);
      postMessage({ session, closed: true });
    }
  } else if (control?.type === "session.config") {
    if (control.sampleRate !== state.rate) {
      state.stream.inputFinished();
      decode(state, true);
      state.stream.free();
      state.stream = state.recognizer.createStream();
      state.rate = control.sampleRate;
      state.segment = ++segmentSeq; // 全局取号，避免与历史行 id 冲突
      state.start = state.seconds;
      state.lastText = "";
    }
  } else if (control?.type === "audio.meta") {
    state.meta = control;
  } else if (pcm) {
    const started = performance.now();
    const input = new Int16Array(pcm);
    const samples = Float32Array.from(input, (sample) => sample / 32768);
    state.stream.acceptWaveform(state.rate, samples);
    state.seconds += samples.length / state.rate;
    decode(state);
    const meta = state.meta;
    state.meta = null;
    if (state.seconds - state.lastLatency >= 1) {
      state.lastLatency = state.seconds;
      emit(session, {
        type: "asr.latency", inputAudioSeconds: state.seconds,
        captureAgeMs: meta?.captureWallMs ? Math.max(0, Date.now() - meta.captureWallMs) : 0,
        pushMs: performance.now() - started, lastPassMs: state.lastPassMs, passCount: state.passCount,
        transcriptBacklogMs: (state.seconds - state.lastEventEnd) * 1000,
        transcriptEventAgeMs: state.lastEventTime ? performance.now() - state.lastEventTime : 0,
        transcriptEventCount: state.eventCount,
      });
    }
  }
}

async function drainSession(session) {
  const queue = queues.get(session);
  if (!queue || queue.processing) return;
  queue.processing = true;
  try {
    while (queue.items.length) {
      const item = queue.items.shift();
      queue.audioMs = Math.max(0, queue.audioMs - item.audioMs);
      await handle(item.data);
    }
  } catch (error) {
    emit(session, { type: "error", error: error.message || String(error) });
  } finally {
    queue.processing = false;
    if (!queue.items.length && !states.has(session)) queues.delete(session);
  }
}

self.onmessage = ({ data }) => {
  const session = data.session;
  let queue = queues.get(session);
  if (!queue) {
    queue = { items: [], audioMs: 0, processing: false };
    queues.set(session, queue);
  }
  if (data.control?.type === "session.start" || data.disconnect) {
    queue.items = [];
    queue.audioMs = 0;
  }
  const state = states.get(session);
  const audioMs = data.pcm ? ((data.pcm.byteLength / 2) / (state?.rate || 16000)) * 1000 : 0;
  queue.items.push({ data, audioMs });
  queue.audioMs += audioMs;
  if (queue.audioMs >= 20_000) {
    const droppedAudioSeconds = queue.audioMs / 1000;
    queue.items = [];
    queue.audioMs = 0;
    resetStreamForGap(states.get(session), droppedAudioSeconds);
  }
  void drainSession(session);
};
