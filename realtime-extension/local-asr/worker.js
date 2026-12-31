// 内置 ASR Worker：TinyASR 引擎（Telegram 开源，WASM 本地流式识别）。
// 分句、端点检测、二遍修正全在库内完成；模型懒加载并常驻内存。
import * as tinyasr from "./tinyasr/engine.js?v=5";

const states = new Map();
const queues = new Map();
// 全局单调递增分段序号：跨会话/原地重置永不回卷，
// 保证 segmentId 全局唯一，避免 content 侧按 id 替换时覆盖历史字幕行。
let segmentSeq = 0;

function resetStreamForGap(state, droppedAudioSeconds) {
  if (!state) return;
  // 丢弃积压音频后重建会话（模型常驻不重载），时间轴前移
  tinyStop(state, false);
  state.tinySession = tinyasr.sessionNew(state.lang);
  state.seconds += Math.max(0, droppedAudioSeconds || 0);
  // 新引擎会话的词 start 从 0 重新计（会话内相对时间），必须以重建时的流时间为基点
  state.timeBase = state.seconds;
  state.segment = ++segmentSeq;
  state.segmentStart = state.seconds;
  state.segmentBegin = state.seconds;
  state.partialWords = [];
  state.lastCommittedSegment = null;
  emit(state.session, {
    type: "asr.gap",
    droppedAudioSeconds: Math.max(0, droppedAudioSeconds || 0),
    reason: "local PCM queue exceeded 20 seconds",
  });
}

// ---------- TinyASR 引擎会话 ----------
// push 直接吐事件：
//   partial  { open, tail }  当前未定稿句子的流式词（open 之后 tail 为更不稳定尾部）
//   commit   { words }       一段定稿（二遍修正后，带标点/大小写/词时间戳）
//   replace  { words }       替换最近一次 commit 的内容（二遍修正改写了已提交文本）
// 映射到 content 侧：partial → subtitle.partial；commit/replace → subtitle.final（同 segmentId 覆盖）
function tinyText(words) {
  let s = "";
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.text === "\n" || w.text === "\n\n") continue;
    if (i && !w.join) s += " ";
    s += w.text;
  }
  return s;
}
function tinyWords(words) {
  const out = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.text === "\n" || w.text === "\n\n") continue;
    out.push({ text: w.text, start: w.start, end: words[i + 1]?.start ?? w.start });
  }
  return out;
}
function tinyEmit(state, type, words, segmentId, start) {
  const text = tinyText(words);
  if (!text) return;
  emit(state.session, {
    type, segmentId, start, end: state.seconds,
    text, words: tinyWords(words), complete: type === "subtitle.final",
    // 排查用：worker 实际的 session/segment 值，与 segmentId 字符串对照
    dbgSess: state.session, dbgSeg: state.segment,
  });
  state.lastEventTime = performance.now();
  state.lastEventEnd = state.seconds;
  state.eventCount++;
}
// 引擎会话重建（gap/强制断句）后 word.start 归零（会话内相对时间），
// 统一加上重建时的流时间基点，使词时间戳在全流内单调连续
function shiftWords(state, ws) {
  const b = state.timeBase || 0;
  if (!b || !ws || !ws.length) return ws;
  return ws.map((w) => (typeof w.start === "number" ? { ...w, start: w.start + b } : w));
}
function tinyHandleEvents(state, events) {
  for (const e of events) {
    if (e.type === "partial") {
      const words = shiftWords(state, e.open.concat(e.tail || []));
      if (!words.length) continue;
      // 段起点以首个词为准（partial 阶段库可能回修正起点）
      state.segmentStart = words[0].start;
      if (!state.partialWords.length) state.segmentBegin = state.seconds; // open 段首次出现
      state.partialWords = words;
      tinyEmit(state, "subtitle.partial", words, `tiny-${state.session}-${state.segment}`, state.segmentStart);
    } else if (e.type === "commit") {
      const words = shiftWords(state, e.words);
      if (!words.length) continue;
      const first = words.find((w) => w.text !== "\n" && w.text !== "\n\n");
      if (first) state.segmentStart = first.start;
      const seg = state.segment;
      tinyEmit(state, "subtitle.final", words, `tiny-${state.session}-${seg}`, state.segmentStart);
      state.lastCommittedSegment = seg;   // 供随后的 replace 覆盖同一段
      state.lastCommitWords = words.length;
      state.segment = ++segmentSeq;
      state.segmentBegin = state.seconds; // 新 open 段起点（秒）
      state.partialWords = [];
    } else if (e.type === "replace") {
      // 二遍修正的「窗口级重写」：语义不可靠——内容可覆盖最近多个已提交段，
      // 且其词时间戳与内容不对齐（实测窗口起点晚于其首句真实时间）。
      // 任何渲染策略（按段覆盖/按时间范围删除）都会产生巨段或重复行。
      // commit 本身已是修正后的带标点文本，replace 只是二次润色——直接丢弃。
      continue;
    }
  }
}
async function tinyStart(session, control) {
  const lang = control.lang || "en";
  emit(session, { type: "asr.state", state: "starting", detail: `加载识别模型（${lang}）` });
  await tinyasr.ensureLoaded(lang, control.auth);
  const old = states.get(session);
  if (old?.tinySession) tinyasr.sessionFree(old.tinySession);
  states.delete(session);
  const state = {
    session, tinySession: tinyasr.sessionNew(lang), lang, rate: control.sampleRate,
    seconds: 0, segment: ++segmentSeq, segmentStart: 0, segmentBegin: 0, partialWords: [], lastCommittedSegment: null, lastCommitWords: 0, timeBase: 0,
    lastLatency: -1, lastPassMs: 0, passCount: 0, lastEventEnd: 0, lastEventTime: 0, eventCount: 0,
  };
  states.set(session, state);
  emit(session, { type: "session.ready", sampleRate: 16000, inputSampleRate: state.rate, build: "v4" });
}
// 把 f32 采样送入 TinyASR 会话并处理事件；返回 push 耗时
function tinyPush(state, samples) {
  const t0 = performance.now();
  const events = tinyasr.sessionPush(state.tinySession, samples);
  state.lastPassMs = performance.now() - t0;
  state.passCount++;
  tinyHandleEvents(state, events);
}
function tinyStop(state, finish) {
  if (!state?.tinySession) return;
  if (finish) {
    try { tinyHandleEvents(state, tinyasr.sessionFinish(state.tinySession)); } catch (_e) {}
  }
  try { tinyasr.sessionFree(state.tinySession); } catch (_e) {}
  state.tinySession = 0;
}

function emit(session, event) {
  postMessage({ session, event });
}

async function handle({ session, control, pcm, disconnect }) {
  if (control?.type === "session.start") {
    // #region debug-point worker-session-start
    console.info("[DBG:worker-session-start]", { session, prevSession: states.get(session)?.session ?? null, segmentSeq });
    // #endregion
    // 直接建立 TinyASR 会话（原地重置时释放旧会话重建，模型缓存不重载）
    await tinyStart(session, control);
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
        tinyStop(state, true);   // 正常停止：先 finish 拿到最后一段，再释放
        emit(session, { type: "asr.state", state: "stopped" });
      } else tinyStop(state, false);
    } finally {
      states.delete(session);
      // 断开或切换方案后释放模型与 wasm 内存（用户要求）；重开时 tinyStart→ensureLoaded 动态重载
      if (states.size === 0) tinyasr.unload();
      postMessage({ session, closed: true });
    }
  } else if (control?.type === "audio.meta") {
    state.meta = control;
  } else if (pcm) {
    const started = performance.now();
    const samples = Float32Array.from(new Int16Array(pcm), (sample) => sample / 32768);
    state.seconds += samples.length / state.rate;
    tinyPush(state, samples);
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
