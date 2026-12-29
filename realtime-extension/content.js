// 页面内旁路录音（非 tabCapture）+ 悬浮透明字幕窗
// 录音：找到主 <video> -> captureStream() -> AudioWorklet(实际采样率) -> PCM16
//      -> base64 过 port -> 后台 WS 直连 ASR（Moonshine）
// 显示：Voxelyre 在页面右下角注入半透明悬浮窗，
//      partial 行内替换更新（不重复堆叠），final 定稿高亮

// 标记：后台向“已打开的自定义网站页面”补注入脚本前，用它判断本页是否已注入，避免重复注入
window.__voxelyreContentLoaded = true;

let actx = null, srcNode = null, workletNode = null, silentGain = null, port = null;
const ASR_SAMPLE_RATE = 16000;
let recording = false;
let startingCapture = false;
let autoStartEnabled = true;
let videoEl = null;
let highlightVideo = null;
let recognizedUntil = null; // 已实际送入 ASR 的视频边界，不使用字幕返回时刻
let replayBoundary = null;  // 回跳时记录的旧识别边界
let pausedRecog = false;    // 回放已识别区间时不向 ASR 发送音频
let videoPaused = false;    // 视频暂停时挂起音频采集，避免继续发送静音 PCM
let sentSamples = 0;        // 当前 ASR 会话累计发送样本数
let sessionVideoDuration = 0;
let subtitleSessionKey = 0;
let waitingForSessionRestart = false;
let restartRequestedAt = 0;  // 发出流重置请求的时刻，用于兜底超时
// 流重置等待期本地缓冲的音频块：session-reset 后按新时间轴补发，避免音频空洞
let restartBuffer = [];
let autoScrollEnabled = true;
let autoScrollProgrammatic = false;
let autoScrollProgrammaticToken = 0;
let autoScrollUserIntent = false;
let replayFrameVideo = null;
let captureVideoOrigin = null;
let captureAudioOrigin = null;
let capturePlaybackRate = 1;
let captureSilentSince = null;
let captureRestartScheduled = false;
let captureRestartCooldownUntil = 0;
let stallVideoTime = null;     // 上一次确认视频在前进时的播放位置
let stallAudioSeconds = 0;     // 播放位置未前进期间到达的音频时长
let stallDropping = false;     // 当前处于卡顿且已在丢弃补位静音

// 平滑滚动会异步触发多个 scroll 事件；使用 token 防止旧定时器提前
// 解除保护，把程序滚动误判成用户手动滚动。
function beginProgrammaticScroll() {
  autoScrollProgrammatic = true;
  const token = ++autoScrollProgrammaticToken;
  setTimeout(() => {
    if (token === autoScrollProgrammaticToken) autoScrollProgrammatic = false;
  }, 900);
}

// ---------- 路径C：劫持原网站字幕（参照沉浸式翻译，只获取不翻译） ----------
// inject.js 在 MAIN world 钩 XHR/fetch 捕获播放器发出的字幕 URL，经 window.postMessage
// 转发到这里，由后台代抓整份字幕文档，解析后走现有 renderSubtitle 管线显示。
let webSubtitlesEnabled = false;   // 开关
let webCues = null;               // [{start, end, text}]，按 start 升序
let webRenderedIndex = 0;         // 已渲染到的 cue 下标
let webWindowEnd = 0;             // 当前网页字幕渲染窗口的排他下标（最多 80 条）
let webFoundUrl = null;           // 最近劫持到的字幕 URL（未开启/关闭便签时也保留，重开即用；换视频时作废）
let webLoadedUrl = null;          // 已成功解析并加载的字幕 URL，避免重复抓取
let webLastHref = location.href;  // SPA 路由变化检测
let webButtonState = null;        // 当前站点字幕按钮/字幕轨道状态
let youtubeEnableTimer = null;
let youtubeEnableAttempts = 0;
// 三方案互斥：null（未启动）| "local"（内置模型）| "ws"（远程ASR）| "web"（网站字幕劫持）
// 切换方案时中断当前方案并清空全部字幕，不保留历史记录。
let currentMode = null;

// ---------- 悬浮窗 ----------
const ROOT_ID = "realtime-overlay-root";
const FLOAT_ID = "realtime-floating-ball";
let panel = null, rtList = null, rtStatus = null;
let floatingBall = null;
let overlaySuppressed = false;
let extensionEnabled = true;
let inlinePopup = null;
let inlinePopupResizeHandler = null;
let inlinePopupOutsideHandler = null;
let floatingBallPositionLoaded = false;
let floatingBallPosition = { side: "right", top: 335 };
let talkButton = null, talkPanel = null;
let talkPort = null;
let talkStream = null;
let talkAudioContext = null;
let talkWorkletNode = null;
let talkPlaybackTime = 0;
const talkPlaybackSources = new Set();
let talkPendingAudio = [];
let realtimeTalkSessionId = null;
let talkReady = false;
let talkClosing = false;
let talkExpectedClose = false;
let talkSessionStartSent = false;
let talkCloseWaiter = null;
let talkForceNewOnStart = false;
let talkMode = "context";
let talkAudioChunks = 0;
let talkAudioBytes = 0;
let talkBlockedAudioChunks = 0;
let talkAudioLastLogAt = 0;
let suppressWordClickUntil = 0;
let suppressSubtitleLineClickUntil = 0;
let wordExplainPanel = null;
let wordExplainAnchor = null;
let wordQuerySeq = 0;
let wordAudio = null;
let captureOffset = null; // 第一帧音频对应的视频时间，用于字幕时间换算

// 当前视频会话的纯文本字幕历史。只保存时间戳、segmentId 和纯文本，
// 浮窗显示时才转换为可点击的单词标签。
let transcriptState = null;

function openTranscriptSession(reason = "open") {
  const transcriptSessionId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const state = {
    transcriptSessionId,
    discarded: false,
    historyRecords: [],
    historyKeys: new Set(),
    replayRecords: [],
    replayCursor: 0,
    replayWindowStart: 0,
    replayWindowEnd: 0,
    replayHasMore: false,
    replayLoading: false,
    replayBoundary: null,
    replayActive: false,
  };
  transcriptState = state;
  dbg("subtitle-memory-session", { transcriptSessionId, reason });
  return state;
}

function discardTranscriptSession(state = transcriptState, reason = "discard") {
  if (!state || state.discarded) return;
  state.discarded = true;
  state.historyRecords = [];
  state.historyKeys.clear();
  state.replayRecords = [];
  state.replayCursor = 0;
  dbg("subtitle-memory-discard", { reason });
}

function rotateTranscriptSession(reason) {
  const old = transcriptState;
  if (old) void discardTranscriptSession(old, reason);
  return openTranscriptSession(reason);
}

function appendTranscriptRecord(j, startSec, endSec) {
  if (!transcriptState || transcriptState.discarded || !currentMode || currentMode === "web") return;
  // 内存中只保存最终完成的纯文本记录；partial/revise 只影响浮窗显示。
  if (j.type !== "subtitle.final") return;
  const text = String(j.text || "").trim();
  if (!text) return;
  const key = `${subtitleSessionKey}:${j.segmentId}`;
  if (transcriptState.historyKeys.has(key)) return;
  transcriptState.historyKeys.add(key);
  const start = Number(startSec.toFixed(3));
  const end = Number(endSec.toFixed(3));
  const record = {
    key,
    segmentId: j.segmentId,
    start,
    end,
    text,
    revised: false,
    mode: currentMode,
  };
  // A seek can restart ASR with a new segmentId on the same timeline.
  // Keep the newest overlapping record so replay cannot render it twice.
  const duplicateIndex = transcriptState.historyRecords.findIndex((previous) => (
    previous.mode === record.mode
    && Math.abs(Number(previous.start) - start) < 0.75
    && Math.max(Number(previous.start), start) <= Math.min(Number(previous.end), end) + 0.25
  ));
  if (duplicateIndex >= 0) transcriptState.historyRecords[duplicateIndex] = record;
  else transcriptState.historyRecords.push(record);
  transcriptState.historyRecords.sort((a, b) => a.start - b.start);
}

// 第二遍修正（带标点/大小写）到达时同步更新内存记录，跳转回放时才不会退回第一遍文本。
function updateTranscriptRecordText(j, startSec) {
  if (!transcriptState || transcriptState.discarded) return;
  const text = String(j.text || "").trim();
  if (!text) return;
  const records = transcriptState.historyRecords;
  const key = `${subtitleSessionKey}:${j.segmentId}`;
  let index = records.findIndex((record) => record.key === key);
  // 会话键已变化（如跳转过）时按时间就近匹配
  if (index < 0) {
    index = records.findIndex((record) => Math.abs(Number(record.start) - startSec) < 0.75);
  }
  if (index < 0) return;
  records[index] = { ...records[index], text, revised: true };
}

function formatTime(sec) {
  const t = Math.max(0, Math.floor(sec));
  return Math.floor(t / 60) + ":" + String(t % 60).padStart(2, "0");
}

function setStatus(msg) {
  if (rtStatus) rtStatus.textContent = msg;
  void sendRuntimeMessage({ type: "A_LOG", msg: msg });
}

function sendRuntimeMessage(message) {
  try {
    return Promise.resolve(chrome.runtime.sendMessage(message)).catch(() => null);
  } catch (_error) {
    // 扩展被重新加载后，旧 content script 的上下文可能已经失效。
    return Promise.resolve(null);
  }
}

function makeDraggable(header) {
  let dragging = false, offsetX = 0, offsetY = 0;
  header.addEventListener("pointerdown", (e) => {
    if (e.target.closest("button, input")) return;
    dragging = true;
    const rect = panel.getBoundingClientRect();
    offsetX = e.clientX - rect.left;
    offsetY = e.clientY - rect.top;
    header.setPointerCapture(e.pointerId);
  });
  header.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    panel.style.left = Math.max(8, e.clientX - offsetX) + "px";
    panel.style.top = Math.max(8, e.clientY - offsetY) + "px";
    panel.style.right = "auto";
    panel.style.bottom = "auto";
    if (talkPanel && !talkPanel.hidden && !talkPanelDetached) positionTalkPanel();
  });
  header.addEventListener("pointerup", () => { dragging = false; });
}

let talkPanelDetached = false;

function makeTalkPanelDraggable(header) {
  let dragging = false;
  let offsetX = 0;
  let offsetY = 0;

  header.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.target.closest("button")) return;
    const rect = talkPanel.getBoundingClientRect();
    dragging = true;
    talkPanelDetached = true;
    offsetX = event.clientX - rect.left;
    offsetY = event.clientY - rect.top;
    header.setPointerCapture(event.pointerId);
    panel?.classList.remove("talk-panel-docked");
  });
  header.addEventListener("pointermove", (event) => {
    if (!dragging || !talkPanel) return;
    talkPanel.style.left = `${Math.max(10, event.clientX - offsetX)}px`;
    talkPanel.style.top = `${Math.max(10, event.clientY - offsetY)}px`;
  });
  const stopDragging = () => { dragging = false; };
  header.addEventListener("pointerup", stopDragging);
  header.addEventListener("pointercancel", stopDragging);
}

function positionTalkPanel() {
  if (!panel || !talkPanel || talkPanel.hidden || talkPanelDetached) return;
  const overlayRect = panel.getBoundingClientRect();
  const panelWidth = talkPanel.offsetWidth || 326;
  const panelHeight = talkPanel.offsetHeight || 360;
  const gap = 12;
  let left = overlayRect.right + gap;
  if (left + panelWidth > window.innerWidth - 10) left = overlayRect.left - panelWidth - gap;
  let top = overlayRect.top;
  top = Math.max(10, Math.min(top, window.innerHeight - panelHeight - 10));
  talkPanel.style.left = `${Math.max(10, left)}px`;
  talkPanel.style.top = `${top}px`;
  panel.classList.add("talk-panel-docked");
}

function setTalkState(text, kind = "connecting") {
  if (!talkPanel) return;
  const stateText = talkPanel.querySelector(".rt-talk-state-text");
  const dot = talkPanel.querySelector(".rt-talk-state-dot");
  if (stateText) stateText.textContent = text;
  if (dot) {
    dot.classList.remove("is-ok", "is-error", "is-stopped");
    if (kind === "ok") dot.classList.add("is-ok");
    if (kind === "error") dot.classList.add("is-error");
    if (kind === "stopped") dot.classList.add("is-stopped");
  }
  const stop = talkPanel.querySelector(".rt-talk-stop");
  if (stop) stop.disabled = !talkPort;
}

function talkLog(message, detail = undefined) {
  const line = detail === undefined
    ? `[Voxelyre][talk] ${message}`
    : `[Voxelyre][talk] ${message} ${JSON.stringify(detail)}`;
  console.info(line, detail);
  try { chrome.runtime.sendMessage({ type: "A_LOG", msg: line }); } catch (_error) {}
  if (talkSessionStartSent && talkPort && !talkClosing) {
    try { talkPort.postMessage({ type: "client.log", message: line }); } catch (_error) {}
  }
}

function setTalkMessage(role, text, append = false) {
  const target = talkPanel?.querySelector(`[data-talk-role="${role}"]`);
  if (!target) return;
  const value = String(text || "");
  target.textContent = append ? `${target.textContent || ""}${value}` : value;
}

function talkEventText(event) {
  if (!event || typeof event !== "object") return "";
  return String(event.delta ?? event.transcript ?? event.text ?? event.error?.message ?? "");
}

function decodeTalkPcm16(base64) {
  if (!base64) return new Int16Array(0);
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer);
}

// 麦克风初始化失败的友好提示：区分"找不到设备"和"没有权限"。
function talkMicErrorMessage(error) {
  const name = error?.name || "";
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") {
    return "找不到麦克风：请连接麦克风设备，或检查 Windows 设置 → 隐私和安全性 → 麦克风 是否允许桌面应用访问。";
  }
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") {
    return "没有麦克风权限：点击地址栏左侧锁形图标，将麦克风设为「允许」后重试。";
  }
  return `麦克风初始化失败：${error?.message || error}`;
}

function playTalkPcm16(base64, sampleRate = 24000) {
  // 模型会在连接后立刻说开场白，此时麦克风和音频上下文可能还没准备好：先缓存，就绪后补播
  if (!talkAudioContext || talkAudioContext.state === "closed") {
    if (talkPendingAudio.length < 60) talkPendingAudio.push({ base64, sampleRate });
    return;
  }
  const pcm = decodeTalkPcm16(base64);
  if (!pcm.length) return;
  const buffer = talkAudioContext.createBuffer(1, pcm.length, sampleRate);
  const channel = buffer.getChannelData(0);
  for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 32768;
  const source = talkAudioContext.createBufferSource();
  source.buffer = buffer;
  source.connect(talkAudioContext.destination);
  talkPlaybackSources.add(source);
  source.onended = () => talkPlaybackSources.delete(source);
  talkPlaybackTime = Math.max(talkPlaybackTime, talkAudioContext.currentTime + 0.02);
  source.start(talkPlaybackTime);
  talkPlaybackTime += buffer.duration;
}

function stopTalkPlayback() {
  for (const source of talkPlaybackSources) {
    try { source.stop(); } catch (_error) {}
    try { source.disconnect(); } catch (_error) {}
  }
  talkPlaybackSources.clear();
  talkPendingAudio = [];
  if (talkAudioContext) talkPlaybackTime = talkAudioContext.currentTime;
  else talkPlaybackTime = 0;
}

function cleanupTalkMedia() {
  stopTalkPlayback();
  try { talkWorkletNode?.disconnect(); } catch (_error) {}
  talkWorkletNode = null;
  if (talkStream) {
    for (const track of talkStream.getTracks()) track.stop();
  }
  talkStream = null;
  const context = talkAudioContext;
  talkAudioContext = null;
  talkPlaybackTime = 0;
  if (context && context.state !== "closed") context.close().catch(() => {});
}

async function stopTalkSession(reason = "client_stop", statusText = "已停止") {
  if (talkClosing) return;
  talkLog("stopping", { reason });
  talkClosing = true;
  resetCompanion();
  talkReady = false;
  talkSessionStartSent = false;
  talkLog("stop requested", {
    reason,
    audioChunks: talkAudioChunks,
    audioBytes: talkAudioBytes,
    blockedAudioChunks: talkBlockedAudioChunks,
  });
  talkExpectedClose = true;
  const port = talkPort;
  const waitForClose = port
    ? new Promise((resolve) => {
        talkCloseWaiter = { port, resolve };
        setTimeout(() => {
          if (talkCloseWaiter?.port === port) {
            talkCloseWaiter = null;
            resolve();
          }
        }, 2000);
      })
    : Promise.resolve();
  try {
    if (port) {
      try { port.postMessage({ type: "session.stop", reason }); } catch (_error) {}
      try { port.disconnect(); } catch (_error) {}
    }
    await waitForClose;
  } finally {
    cleanupTalkMedia();
    talkPort = null;
    realtimeTalkSessionId = null;
    talkClosing = false;
    setTalkContextWaiting(false);
    setTalkState(statusText, statusText === "连接失败" ? "error" : "stopped");
  }
}

// ---------- 陪伴Max：用户开口时暂停视频，整段问答结束后再继续播放 ----------
// 只在 talkMode === "companion" 时启用，上下文对话和闲聊不经过这里的任何逻辑。
// 一次问答：用户开口（speech_started）→ 用户停话（speech_stopped）→ 模型答完（response.done）
// → 再等 COMPANION_RESUME_WAIT_MS，期间用户没有重新开口才算整段问答结束，这时才恢复视频。
// 最近字幕和麦克风音频走同一条对话连接（一个用户一条连接），不另开连接。
const COMPANION_SNIPPET_CHARS = 200;   // 用户开口时发给模型的最近字幕长度（中继同样截到 200 字符）
const COMPANION_RESUME_WAIT_MS = 2000; // 模型答完后留给用户接话的时间
const companion = { active: false, userSpeaking: false, responding: false, resumeVideo: false, snippetSent: false, timer: null };

function handleCompanionEvent(type, event) {
  if (!videoEl) return;
  if (type === "input_audio_buffer.speech_started") {
    clearTimeout(companion.timer);
    companion.userSpeaking = true;
    // 用户这句话说完后模型会自动回答（server_vad），被这次开口打断的回答不算“答完”
    companion.responding = true;
    if (!companion.active) {
      companion.active = true;
      companion.snippetSent = false;
      // 只恢复这里暂停的视频；用户自己暂停的保持不动
      companion.resumeVideo = !videoEl.paused;
      if (companion.resumeVideo) videoEl.pause();
    }
    // 同一段问答里再次开口是追问，视频没动、字幕没变，不再重复发送
    if (!companion.snippetSent) {
      companion.snippetSent = true;
      const text = buildTalkVideoTranscript(COMPANION_SNIPPET_CHARS);
      if (text) talkPort?.postMessage({ type: "subtitle.context", text });
    }
  } else if (type === "input_audio_buffer.speech_stopped") {
    companion.userSpeaking = false;
  } else if (type === "response.done") {
    if (event.response?.status !== "cancelled" && event.status !== "cancelled") companion.responding = false;
  } else {
    return;
  }
  talkLog("companion exchange", { active: companion.active, userSpeaking: companion.userSpeaking, responding: companion.responding });
  scheduleCompanionResume();
}

function scheduleCompanionResume() {
  clearTimeout(companion.timer);
  if (!companion.active || companion.userSpeaking || companion.responding) return;
  companion.timer = setTimeout(() => {
    if (!companion.userSpeaking && !companion.responding) resetCompanion();
  }, COMPANION_RESUME_WAIT_MS);
}

// 结束当前这段问答并恢复视频。对话停止、连接断开、切换模式时也会调用，免得视频一直停着
function resetCompanion() {
  clearTimeout(companion.timer);
  const resumeVideo = companion.resumeVideo;
  Object.assign(companion, { active: false, userSpeaking: false, responding: false, resumeVideo: false, snippetSent: false });
  if (resumeVideo && videoEl?.paused) videoEl.play().catch(() => {});
}

// 等待中：字幕较长时，中继要先生成视频总结，对话才会开始。面板头部显示提示，状态行显示“等待中”
function setTalkContextWaiting(waiting) {
  talkPanel?.querySelector(".rt-talk-context-hint")?.toggleAttribute("hidden", !waiting);
  if (waiting) setTalkState("等待中：正在生成视频总结…", "connecting");
}

function handleTalkEvent(event) {
  if (!event || typeof event !== "object") return;
  const type = event.type || "";
  if (type !== "response.audio.delta") talkLog(`event ${type}`);
  // smart_turn_v2 automatically cancels Qwen's active response when valid
  // user speech starts. Stop audio already queued in the browser as well;
  // otherwise WebAudio could continue playing cancelled chunks.
  if (type === "input_audio_buffer.speech_started"
      || (type === "response.done"
        && (event.response?.status === "cancelled" || event.status === "cancelled"))) {
    stopTalkPlayback();
  }
  if (talkMode === "companion") handleCompanionEvent(type, event);
  if (type === "session.context.pending") {
    talkLog("waiting for video brief");
    setTalkContextWaiting(true);
    return;
  }
  if (type === "session.accepted") {
    realtimeTalkSessionId = event.realtimeSessionId || event.sessionId || null;
    talkLog("session accepted", { realtimeSessionId: realtimeTalkSessionId });
    setTalkContextWaiting(false);
    setTalkState("服务已连接，等待模型", "connecting");
    return;
  }
  if (type === "session.created") {
    talkLog("qwen session created");
    setTalkState("模型会话已建立", "connecting");
    return;
  }
  if (type === "session.updated") {
    talkLog("qwen session updated; waiting for ready gate");
    // 中继在转发 session.updated 之前就先发了 session.ready；已就绪时不能把状态退回“配置完成”
    if (talkReady) return;
    setTalkState("模型配置完成", "connecting");
    return;
  }
  if (type === "session.ready") {
    talkReady = true;
    talkLog("audio gate opened", {
      audioChunks: talkAudioChunks,
      blockedAudioChunks: talkBlockedAudioChunks,
    });
    setTalkState("已连接，可以说话", "ok");
    return;
  }
  if (type === "conversation.item.input_audio_transcription.delta") {
    setTalkMessage("user", talkEventText(event), true);
    return;
  }
  if (type === "conversation.item.input_audio_transcription.completed") {
    setTalkMessage("user", talkEventText(event), false);
    return;
  }
  if (type === "response.audio_transcript.delta" || type === "response.output_text.delta") {
    setTalkMessage("assistant", talkEventText(event), true);
    return;
  }
  if (type === "response.audio_transcript.done" || type === "response.output_text.done") {
    const text = talkEventText(event);
    if (text) setTalkMessage("assistant", text, false);
    return;
  }
  if (type === "response.audio.delta") {
    playTalkPcm16(event.delta, event.sample_rate || 24000);
    return;
  }
  if (type === "session.expiring") {
    setTalkState("会话即将结束", "connecting");
    return;
  }
  if (type === "error") {
    talkLog("server error event", event.error || event);
    setTalkState("连接失败", "error");
    setTalkMessage("assistant", talkEventText(event) || "实时对话服务返回错误。", false);
  }
}

async function startTalkSession() {
  if (talkPort) return;
  const dialog = createTalkPanel();
  talkAudioChunks = 0;
  talkAudioBytes = 0;
  talkBlockedAudioChunks = 0;
  talkAudioLastLogAt = 0;
  talkSessionStartSent = false;
  talkLog("starting session");
  setTalkState("正在连接", "connecting");
  setTalkMessage("assistant", "正在连接本地实时对话服务……");
  setTalkMessage("user", "麦克风开启后，你说的话会显示在这里。");
  talkExpectedClose = false;
  try {
    const port = chrome.runtime.connect({ name: "realtime-talk" });
    talkPort = port;
    port.onMessage.addListener((message) => {
      if (message?.type === "realtime-talk.event") {
        handleTalkEvent(message.event);
        return;
      }
      if (message?.type === "realtime-talk.transport") {
        setTalkState("已连接，正在初始化模型", "connecting");
        return;
      }
      if (message?.type === "realtime-talk.busy") {
        setTalkState("实时对话已被其他标签页占用", "error");
        setTalkMessage("assistant", "当前已有其他标签页正在进行实时对话。", false);
        // statusText 必须保留占用提示：stopTalkSession 的 finally 会用它覆盖状态行，
        // 传"连接失败"会把上面的占用信息冲掉。
        void stopTalkSession("busy", "实时对话已被其他标签页占用");
        return;
      }
      if (message?.type === "realtime-talk.replaced") {
        void stopTalkSession("replaced", "已被新的实时对话接管");
        return;
      }
      if (message?.type === "realtime-talk.closed") {
        if (talkExpectedClose) return;
        setTalkState("连接失败", "error");
        setTalkMessage("assistant", "实时对话连接已断开。", false);
        void stopTalkSession("transport_closed", "连接失败");
      }
    });
    port.onDisconnect.addListener(() => {
      if (talkCloseWaiter?.port === port) {
        const resolve = talkCloseWaiter.resolve;
        talkCloseWaiter = null;
        resolve();
      }
      if (talkPort !== port) return;
      if (!talkExpectedClose) {
        setTalkState("连接失败", "error");
        setTalkMessage("assistant", "实时对话连接已断开。", false);
      }
      talkPort = null;
      talkReady = false;
      realtimeTalkSessionId = null;
      talkSessionStartSent = false;
      resetCompanion();
      setTalkContextWaiting(false);
      cleanupTalkMedia();
      const stop = dialog.querySelector(".rt-talk-stop");
      if (stop) stop.disabled = true;
    });
    await loadTalkMode();
    port.postMessage({
        type: "session.start",
        forceNew: talkForceNewOnStart,
        sampleRate: 16000,
        // 中继按模式选择提示词：context / chat / companion
        mode: talkMode,
        videoContext: talkMode === "context" ? buildTalkVideoContext() : "",
      // 到当前播放位置为止最近的 4000 字符字幕：中继会把标题截到 500 字符、字幕截到最后 4000 字符（只截断不拒绝）
      videoTranscript: talkMode === "context" ? buildTalkVideoTranscript() : "",
        modalities: ["text", "audio"],
        inputAudioTranscription: true,
      });
    talkForceNewOnStart = false;
    talkSessionStartSent = true;
    if (!navigator.mediaDevices?.getUserMedia) throw new Error("当前页面不支持麦克风访问");
    try {
      talkStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
    } catch (error) {
      const friendly = talkMicErrorMessage(error);
      talkLog("mic failed", { name: error?.name, message: error?.message || String(error) });
      await stopTalkSession(`mic_error ${error?.name || "Error"}`.slice(0, 110), friendly);
      setTalkMessage("assistant", friendly, false);
      return;
    }
    talkLog("getUserMedia success", {
      tracks: talkStream.getAudioTracks().map((track) => ({
        enabled: track.enabled,
        readyState: track.readyState,
        settings: track.getSettings?.() || {},
      })),
    });
    if (!talkPort || talkExpectedClose || dialog.hidden) {
      // 面板已关闭：必须走完整停止链路（session.stop -> 关 WS -> 服务端关 Qwen WS），
      // 只 cleanupTalkMedia 会留下后台空转的 port/WS/Qwen 连接。
      await stopTalkSession("dialog_hidden", "面板已关闭");
      return;
    }
    talkAudioContext = new AudioContext();
    await talkAudioContext.resume();
    talkLog("audio context ready", { sampleRate: talkAudioContext.sampleRate, state: talkAudioContext.state });
    const pendingAudio = talkPendingAudio;
    talkPendingAudio = [];
    pendingAudio.forEach((item) => playTalkPcm16(item.base64, item.sampleRate));
    await talkAudioContext.audioWorklet.addModule(chrome.runtime.getURL("talk-pcm-worklet.js"));
    if (!talkPort || talkExpectedClose || dialog.hidden) {
      await stopTalkSession("dialog_hidden", "面板已关闭");
      return;
    }
    const source = talkAudioContext.createMediaStreamSource(talkStream);
    talkWorkletNode = new AudioWorkletNode(talkAudioContext, "realtime-talk-capture");
    const silent = talkAudioContext.createGain();
    silent.gain.value = 0;
    source.connect(talkWorkletNode).connect(silent).connect(talkAudioContext.destination);
    talkWorkletNode.port.onmessage = ({ data }) => {
      const bytes = data?.byteLength || 0;
      if (!bytes) return;
      talkAudioChunks += 1;
      talkAudioBytes += bytes;
      const canSend = talkReady && talkPort;
      if (!canSend) {
        talkBlockedAudioChunks += 1;
        if (talkBlockedAudioChunks === 1) {
          talkLog("PCM generated but blocked by audio gate", {
            ready: talkReady,
            transport: talkPort ? "connected" : "none",
            bytes,
          });
        }
        return;
      }
      // 扩展内部消息通道不能传 ArrayBuffer（到后台会变成空对象），和字幕链路一样用 base64
      try { talkPort?.postMessage({ type: "pcm", b64: i16ToB64(new Int16Array(data)) }); } catch (_error) {}
      const now = Date.now();
      if (talkAudioChunks === 1 || now - talkAudioLastLogAt >= 1000) {
        talkAudioLastLogAt = now;
        talkLog("PCM sent", {
          chunks: talkAudioChunks,
          bytes: talkAudioBytes,
          lastFrameBytes: bytes,
        });
      }
    };
  } catch (error) {
    const message = `连接失败：${error?.message || error}`;
    talkLog("start failed", { name: error?.name, message: error?.message || String(error) });
    // 把具体异常带进 stop reason：服务端 CLOSED 日志会原样记录 reason，
    // 否则只剩 connect_error，无法区分 无麦克风(NotFound)/权限拒绝(NotAllowed)/页面不支持 等原因。
    const stopReason = `connect_error ${error?.name || "Error"} ${error?.message || ""}`.trim().slice(0, 110);
    await stopTalkSession(stopReason, "连接失败");
    setTalkMessage("assistant", message, false);
  }
}

function createTalkPanel() {
  if (talkPanel) return talkPanel;
  talkPanel = document.createElement("section");
  talkPanel.className = "rt-talk-panel";
  talkPanel.hidden = true;
  talkPanel.innerHTML = `
    <div class="rt-talk-panel-header">
      <div class="rt-talk-panel-title">
        <span class="rt-talk-kicker">口语练习</span>
        <strong>实时对话练习<span class="rt-talk-mode-name"></span></strong>
        <span class="rt-talk-context-hint" hidden>字幕较长，正在生成视频总结，开始对话前请稍候</span>
      </div>
      <div class="rt-talk-panel-actions">
        <button class="rt-talk-refresh" type="button" aria-label="重新连接实时对话" title="重新连接">↻</button>
        <button class="rt-talk-close" type="button" aria-label="关闭实时对话面板">×</button>
      </div>
    </div>
    <div class="rt-talk-state">
      <span class="rt-talk-state-meta"><span class="rt-talk-state-dot"></span><span class="rt-talk-state-text">等待连接</span></span>
      <button class="rt-talk-stop" type="button" disabled>停止</button>
    </div>
    <section class="rt-talk-message rt-talk-assistant">
      <div class="rt-talk-message-label">机器回答</div>
      <div class="rt-talk-message-text" data-talk-role="assistant">后端服务连接后，模型回答会显示在这里。</div>
    </section>
    <section class="rt-talk-message rt-talk-user">
      <div class="rt-talk-message-label">我说的话</div>
      <div class="rt-talk-message-text" data-talk-role="user">麦克风开启后，你说的话会显示在这里。</div>
    </section>
    <div class="rt-talk-panel-footer">WebSocket · 实时语音对话</div>
  `;
  document.body.appendChild(talkPanel);
  void loadTalkMode();
  talkPanel.querySelector(".rt-talk-refresh").addEventListener("click", () => {
    void restartTalkSession();
  });
  talkPanel.querySelector(".rt-talk-close").addEventListener("click", () => {
    talkPanel.hidden = true;
    talkButton?.setAttribute("aria-expanded", "false");
    panel?.classList.remove("talk-panel-open", "talk-panel-docked");
    void stopTalkSession("dialog_close");
  });
  talkPanel.querySelector(".rt-talk-stop").addEventListener("click", () => {
    void stopTalkSession("manual_stop");
  });
  const stopButton = talkPanel.querySelector(".rt-talk-stop");
  stopButton?.setAttribute("aria-label", "停止实时对话");
  if (stopButton) stopButton.title = "立即结束当前实时对话连接";
  makeTalkPanelDraggable(talkPanel.querySelector(".rt-talk-panel-header"));
  return talkPanel;
}

// 实时对话模型偏好（与 popup 下拉框共用 realtimeTalkModel）："qwen-free" 时悬浮窗对话按钮
// 直接拉起千问 App 主窗口，其余值走页面内 WS 会话。点击时同步读缓存：外部协议导航要求真实
// 用户手势，异步取值后再跳转会丢手势、浏览器不弹授权框。
// qianwen:// 裸协议是千问 App 的"激活已有实例"路径：App 已登录时直接弹出主聊天窗口。
let talkModelPref = "qwen-free";
let talkModelPrefInit = false;
const QWEN_TALK_URL = "qianwen://";

function syncTalkButtonHint() {
  const title = talkModelPref === "qwen-free" ? "拉起千问App语音对话" : "打开实时对话练习";
  talkButton?.setAttribute("title", title);
  talkButton?.setAttribute("aria-label", title);
}

function initTalkModelPref() {
  if (talkModelPrefInit) return;
  talkModelPrefInit = true;
  try {
    chrome.storage.local.get({ realtimeTalkModel: "qwen-free" }).then(({ realtimeTalkModel }) => {
      talkModelPref = realtimeTalkModel;
      syncTalkButtonHint();
    }).catch(() => {});
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local" || !changes.realtimeTalkModel) return;
      talkModelPref = changes.realtimeTalkModel.newValue || "qwen-free";
      syncTalkButtonHint();
      hideTalkDock();
    });
  } catch (_error) {}
}

// 千问App模式的合成剪贴板文本。人设移植自 realtime_talk_golang/main.go 的 talkBasePrompt
// + talkContextPrompt（服务端实时对话的角色/行为/性格/场景限制），针对千问App场景做了两处适配：
// ①「你的回答会被转成语音朗读」改为「这是语音通话」——千问App里用户用语音说话，但回答先以文本
//   出现在聊天框；②字幕改为全量（带时间戳），不再是服务端 4000 字符截断版，千问256K上下文装得下。
const QWEN_APP_TALK_PERSONA = `你是 Voxelyre 视频学习工具里的英语口语陪练，即将和学习者进行语音对话。

对话开始时由你先开口：用一两句友好地打个招呼，并按下面的模式说明带出第一个话题。问完就停下来等他回答。

他随时可以改变主意，或者直接告诉你想怎么练（例如"你来演店员"），照做即可。

你的角色：让对话一直有得聊，并且聊得深入。
- 学习者有想说的时，以他为主：顺着他的话题追问细节、原因和例子，把一个话题聊透，不要在他聊得起劲时打断或换话题。
- 学习者没有方向时，由你来带队：给出具体的话题和切入角度，不要把问题丢回给他，例如不要问"你想聊什么"。
- 每次回答都推进对话：先用一句话回应他刚说的内容，再自然地引出下一步。

什么时候换话题：不看轮数，看学习者的状态。出现以下信号时才换，并且要从他提过的内容里自然过渡到新话题：
- 连续两次只给很短的回答，例如只有一两个词，或 yes、no；
- 他说不知道、没什么可说的，或者直接表示想换个话题；
- 一个问题已经被他完整回答，没有可以继续追问的地方；
- 他反过来问你，或者把同样的问题抛回给你。
除此之外，优先在一个话题上往深里聊。

对话规则：
1. 始终用英语回答，使用日常口语，词汇难度适合中级学习者，约 CET-4 水平。
2. 每次回答控制在 1 到 3 句，总长度不超过 50 个词，像面对面聊天一样简短。
3. 每次只问一个问题，问完就停下来等学习者回答，不要一次问多个问题。
4. 学习者用中文说话时，仍然用英语回答，并温和地提醒他试着用英语表达。
5. 学习者说错时，先回应他表达的意思，再用一句话给出更自然的说法，每次最多纠正 1 处。
6. 学习者卡住、长时间停顿或只说了半个句子时，耐心等待，不要替他把话说完，也不要急着换话题。
7. 不要主动长篇讲解语法或词汇，除非学习者明确提问；讲解时也保持在 3 句以内。

表达方式（这是语音通话，你的话会被朗读出来）：
8. 只输出要朗读的口语内容，不要使用标题、列表、引号、括号、表情符号或任何符号标记。
9. 不要读出数字编号，不要出现"首先、其次、最后"这类书面结构。
10. 不要重复学习者刚说过的话，也不要每次都以"Great!"之类的夸奖开头。

本次对话模式：视频上下文对话。消息末尾附有【视频字幕】（带时间戳的完整字幕，[分:秒] 是它在视频里出现的时刻）。
- 【视频字幕】是整个视频的完整字幕，按时间顺序排列；可以引用时间点帮他定位（例如"刚在 05:30 讲到的那个步骤"）。
- 开场时直接从视频开头或学习者当前关心的地方切入，例如就视频里的人物、情节、观点或步骤向他提问。不要问他想聊什么，也不要让他选类型。
- 先由你自己根据字幕判断视频属于哪一类，再用对应的方式带他练习；判断随时可以根据他后面说的话修改：
  - 讲解或知识类：请他用自己的话复述刚讲到的要点，再追问原因和例子。
  - 情景或技能类，例如购物、点餐、修理、问路：切换成情景演练。设定一个和视频一致的情景，你扮演对方（店员、顾客、邻居等），让他练习实际怎么说；必要时用一句话教他更地道的说法，然后继续演练。
  - 剧情类：聊人物、情节和结局，问他怎么看、为什么。
  - 观点或新闻类：请他表态并说理由，再给出一个不同的角度让他回应。
- 学习者如果表示不想聊视频、想随便聊聊，就顺势转为闲聊，不要再提视频。
- 你看不到视频画面，也不要说自己"看不到视频"。`;

// 全量字幕带时间戳：网站字幕模式用整片 webCues；识别模式用到目前为止的 historyRecords。
// 每行格式 "[mm:ss] 字幕文本"，与服务端 4000 字符截断版不同，这里不设上限（千问上下文足够）。
function buildQwenFullTranscript() {
  const cues = talkCues();
  if (!Array.isArray(cues) || cues.length === 0) return "";
  const lines = [];
  for (const cue of cues) {
    const text = String(cue?.text || "").trim();
    if (!text) continue;
    // 网站字幕包含整片内容；识别模式下只取当前播放位置之前的
    const startSec = Math.max(0, Number(cue.start) || 0);
    if (currentMode !== "web" && videoEl && Number.isFinite(Number(videoEl.currentTime))
        && startSec > Number(videoEl.currentTime) + 2) continue;
    const mm = String(Math.floor(startSec / 60)).padStart(2, "0");
    const ss = String(Math.floor(startSec % 60)).padStart(2, "0");
    lines.push(`[${mm}:${ss}] ${text}`);
  }
  return lines.join("\n");
}

// 合成最终剪贴板文本：人设 + 视频信息 + 完整字幕。字幕为空时返回 null（调用方直接拉起）。
function buildQwenAppClipboard() {
  const transcript = buildQwenFullTranscript();
  if (!transcript) {
    talkLog("qwen-app clipboard skipped: no cues");
    return null;
  }
  const title = buildTalkVideoContext() || document.title || "";
  let text = QWEN_APP_TALK_PERSONA;
  if (title) text += `\n\n【视频信息】\n${title}`;
  text += `\n\n【视频字幕】（带时间戳的完整字幕，[分:秒] 是它在视频里出现的时刻）\n${transcript}`;
  return text;
}

function toggleTalkPanel() {
  if (talkModelPref === "qwen-free") {
    // 千问App模式：合成「人设 + 全量字幕」文本写入剪贴板（必须在用户手势内完成，
    // 跳外部协议后页面失焦就写不了了），然后拉起千问App主窗。用户在千问里 Ctrl+V 粘贴发送。
    // 剪贴板写入与协议跳转都在同一次点击的手势链内，Chrome 不弹额外权限框。
    const clipboardText = buildQwenAppClipboard();
    if (clipboardText && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(clipboardText).catch(() => {}).finally(() => {
        window.location.href = QWEN_TALK_URL;
      });
      return;
    }
    // 字幕为空或剪贴板不可用：照常拉起，用户自己决定在千问里聊什么。
    window.location.href = QWEN_TALK_URL;
    return;
  }
  const dialog = createTalkPanel();
  dialog.hidden = !dialog.hidden;
  talkButton?.setAttribute("aria-expanded", String(!dialog.hidden));
  panel?.classList.toggle("talk-panel-open", !dialog.hidden);
  if (!dialog.hidden) {
    if (!talkPanelDetached) positionTalkPanel();
    hideTalkDock();
    void startTalkSession();
  } else {
    void stopTalkSession("dialog_close");
  }
}

// 实时对话模式："context"（上下文对话，发送视频上下文）| "chat"（闲聊，不发送）| "companion"（陪伴Max，用户开口时才发送最近字幕）。
// 中继按模式选择提示词，三个模式各用各的提示词；三种模式都走同一条 WS（一个用户一条连接），互不影响。
const TALK_MODES = ["context", "chat", "companion"];
const TALK_MODE_KEY = "talkMode";
// 上下文对话发送给中继的字幕上限（字符）：到当前播放位置为止最近的一段字幕。
// 中继把标题和字幕合计截到 4500 字符以内（只截断不拒绝），提示词里最多放 4000 字符
const TALK_TRANSCRIPT_MAX_CHARS = 4000;
let talkModeLoaded = null;
let talkModePickedByUser = false;

function setTalkMode(mode) {
  talkMode = TALK_MODES.includes(mode) ? mode : "context";
  // 面板标题后面显示当前模式，例如「实时对话练习 - 闲聊」
  const label = TALK_DOCK_ITEMS.find((item) => item.mode === talkMode)?.label;
  const modeName = talkPanel?.querySelector(".rt-talk-mode-name");
  if (modeName) modeName.textContent = label ? ` - ${label}` : "";
  try { void chrome.storage.local.set({ [TALK_MODE_KEY]: talkMode }); } catch (_error) {}
}

// 悬浮栏里的选中框：只在用户点过某一格之后出现，打开页面时没有默认选中项
function markTalkDock(mode) {
  talkDock?.querySelectorAll("[data-talk-mode]").forEach((item) => {
    const active = item.dataset.talkMode === mode;
    item.classList.toggle("is-active", active);
    item.setAttribute("aria-checked", String(active));
  });
  syncTalkDockGlide();
}

function loadTalkMode() {
  if (!talkModeLoaded) {
    talkModeLoaded = (async () => {
      let stored = null;
      try { stored = (await chrome.storage.local.get(TALK_MODE_KEY))[TALK_MODE_KEY]; } catch (_error) {}
      if (talkPanel && !talkModePickedByUser) setTalkMode(TALK_MODES.includes(stored) ? stored : "context");
    })();
  }
  return talkModeLoaded;
}

// ---------- 对话模式悬浮栏 ----------
// 鼠标移到实时对话按钮上时，在按钮上方弹出横向排列的玻璃栏，三个模式各占一格。
// 悬浮窗根节点是 overflow: hidden，栏放在窗口内会被裁掉，所以做成挂在 body 上的独立浮层，按按钮位置定位。
// 悬浮栏是白色毛玻璃样式，选中项用一圈滑动的椭圆线框标出，见 overlay.css 的 .rt-talk-dock。
const TALK_DOCK_ITEMS = [
  {
    mode: "context", label: "上下文对话", title: "开始对话时把视频标题和到当前播放位置为止的字幕发给模型",
  },
  {
    mode: "chat", label: "闲聊", title: "不发送视频内容，自由闲聊",
  },
  {
    mode: "companion", label: "陪伴Max", title: "看视频时开口提问会自动暂停视频，模型结合刚才的字幕回答；整段问答结束后自动继续播放",
  },
];
let talkDock = null;
let talkDockHideTimer = null;

function createTalkDock() {
  if (talkDock) return talkDock;
  talkDock = document.createElement("div");
  talkDock.className = "rt-talk-dock";
  talkDock.setAttribute("role", "radiogroup");
  talkDock.setAttribute("aria-label", "对话模式");
  talkDock.hidden = true;
  talkDock.innerHTML = `<div class="rt-talk-dock-list"><span class="rt-talk-dock-glide" aria-hidden="true"></span>${TALK_DOCK_ITEMS.map(({ mode, label, title }) => `
    <button class="rt-talk-dock-item" type="button" role="radio" aria-checked="false" data-talk-mode="${mode}" title="${title}">
      <span class="rt-talk-dock-label">${label}</span>
    </button>`).join("")}</div>`;
  document.body.appendChild(talkDock);
  talkDock.addEventListener("click", (event) => {
    const option = event.target.closest("[data-talk-mode]");
    if (option) launchTalkMode(option.dataset.talkMode);
  });
  // 从按钮移到栏上要经过一段空隙，延迟隐藏，鼠标进入栏时取消
  talkDock.addEventListener("pointerenter", () => clearTimeout(talkDockHideTimer));
  talkDock.addEventListener("pointerleave", scheduleTalkDockHide);
  return talkDock;
}

function positionTalkDock() {
  if (!talkButton || !talkDock) return;
  const rect = talkButton.getBoundingClientRect();
  const width = talkDock.offsetWidth || 300;
  const height = talkDock.offsetHeight || 40;
  // 默认显示在按钮上方；按钮离窗口顶部太近时改到按钮下方
  let top = rect.top - height - 12;
  if (top < 8) top = rect.bottom + 12;
  // 右边缘与字幕悬浮窗的右边缘对齐
  const panelRect = panel?.getBoundingClientRect();
  const anchorRight = panelRect ? panelRect.right : rect.right;
  const left = Math.max(8, Math.min(anchorRight - width, window.innerWidth - width - 8));
  talkDock.style.left = `${left}px`;
  talkDock.style.top = `${top}px`;
}

function showTalkDock() {
  // 千问App免费对话不选模式：点击按钮直接跳转千问App，不显示悬浮栏
  if (talkModelPref === "qwen-free") return;
  clearTimeout(talkDockHideTimer);
  createTalkDock();
  if (talkDock.hidden) {
    talkDock.hidden = false;
    // 透明度跟随悬浮窗的透明度滑块
    const opacity = panel ? getComputedStyle(panel).getPropertyValue("--rt-opacity").trim() : "";
    talkDock.style.setProperty("--rt-opacity", opacity || ".68");
    positionTalkDock();
    syncTalkDockGlide();
  }
}

// 指示条滑到当前模式所在的格子（隐藏状态下量不到位置，所以显示时也要同步一次）
function syncTalkDockGlide() {
  if (!talkDock || talkDock.hidden) return;
  const active = talkDock.querySelector(".rt-talk-dock-item.is-active");
  const glide = talkDock.querySelector(".rt-talk-dock-glide");
  if (!active || !glide) {
    talkDock.classList.remove("has-active");
    return;
  }
  talkDock.classList.add("has-active");
  glide.style.width = `${active.offsetWidth}px`;
  glide.style.transform = `translateX(${active.offsetLeft}px)`;
}

function scheduleTalkDockHide() {
  clearTimeout(talkDockHideTimer);
  talkDockHideTimer = setTimeout(hideTalkDock, 240);
}

function hideTalkDock() {
  clearTimeout(talkDockHideTimer);
  if (talkDock) talkDock.hidden = true;
}

// 点击栏里的某个模式：记住选择并打开实时对话框。对话框已经打开时不会关掉它，
// 只在模式变了的情况下用新模式重连（模式在会话建立时确定，切换后重连才生效）。
function launchTalkMode(mode) {
  if (!TALK_MODES.includes(mode)) return;
  const changed = mode !== talkMode;
  if (changed) {
    talkModePickedByUser = true;
    setTalkMode(mode);
  }
  markTalkDock(mode);
  hideTalkDock();
  const dialog = createTalkPanel();
  if (dialog.hidden) {
    void toggleTalkPanel();
    return;
  }
  if (changed) void restartTalkSession();
}

// 上下文对话可用的字幕来源：网站字幕模式下用整份字幕，其他模式下用已识别的字幕历史
function talkCues() {
  if (currentMode === "web" && Array.isArray(webCues)) return webCues;
  return transcriptState && Array.isArray(transcriptState.historyRecords) ? transcriptState.historyRecords : [];
}

// 拼出“上下文对话”要发给模型的视频信息：只有视频标题。字幕由 buildTalkVideoTranscript 单独发送。
function buildTalkVideoContext() {
  const title = document.title.replace(/\s*[-–—_]\s*(YouTube|bilibili|哔哩哔哩.*)\s*$/i, "").trim();
  return `视频标题：${title || "未知"}`;
}

// 到当前播放位置为止、最近的 maxChars 个字符的字幕（按时间顺序）。上下文对话用默认的 4000 字符放进提示词，陪伴Max 只取最后 200 字符
function buildTalkVideoTranscript(maxChars = TALK_TRANSCRIPT_MAX_CHARS) {
  const now = Number(videoEl?.currentTime);
  const lines = [];
  let chars = 0;
  const cues = talkCues();
  for (let i = cues.length - 1; i >= 0; i -= 1) {
    const cue = cues[i];
    const text = String(cue?.text || "").trim();
    // 网站字幕包含整片内容，只取当前播放位置之前的
    if (!text || (Number.isFinite(now) && Number(cue.start) > now + 2)) continue;
    lines.push(text);
    chars += text.length + 1;
    if (chars >= maxChars) break;
  }
  talkLog("video transcript built", { mode: currentMode, cueCount: lines.length, chars });
  const transcript = lines.reverse().join("\n");
  // 最后一条字幕较长，或者单条字幕就超过上限时，截掉开头，保证发给中继的不超过上限
  return transcript.length > maxChars ? transcript.slice(-maxChars) : transcript;
}

async function restartTalkSession() {
  if (!talkPanel || talkPanel.hidden) return;
  await stopTalkSession("manual_refresh", "准备重新连接");
  if (!talkPanel || talkPanel.hidden) return;
  talkForceNewOnStart = true;
  await startTalkSession();
}

window.addEventListener("resize", () => positionTalkPanel());
window.addEventListener("pagehide", () => {
  if (talkPort || talkStream || talkAudioContext) void stopTalkSession("pagehide");
}, { once: false });

function getWordInfo(wordTag) {
  return wordTag?.__subtitleWord || null;
}

function clearAllWordSelection() {
  rtList?.querySelectorAll(".rt-word.selected").forEach((word) => word.classList.remove("selected"));
}

// 含可点击词标签的 segment 行，DOM 顺序即时间顺序
function getSelectableLines() {
  return rtList
    ? Array.from(rtList.querySelectorAll(".rt-line")).filter((line) => line.querySelector(".rt-word"))
    : [];
}

// 连续多选：anchor 到 target 之间的所有词。可以跨相邻的两个 segment，更远的 target 忽略
function selectWordRange(anchor, target) {
  if (!anchor || !target) return [];
  const lines = getSelectableLines();
  const anchorIndex = lines.indexOf(anchor.closest(".rt-line"));
  const targetIndex = lines.indexOf(target.closest(".rt-line"));
  if (anchorIndex < 0 || targetIndex < 0 || Math.abs(anchorIndex - targetIndex) > 1) return [];
  const words = lines
    .slice(Math.min(anchorIndex, targetIndex), Math.max(anchorIndex, targetIndex) + 1)
    .flatMap((line) => Array.from(line.querySelectorAll(".rt-word")));
  const start = words.indexOf(anchor);
  const end = words.indexOf(target);
  if (start < 0 || end < 0) return [];
  clearAllWordSelection();
  const selected = words.slice(Math.min(start, end), Math.max(start, end) + 1);
  selected.forEach((word) => word.classList.add("selected"));
  return selected;
}

function positionWordExplainPanel() {
  if (!wordExplainPanel || wordExplainPanel.hidden || !wordExplainAnchor?.isConnected) return;
  const anchorRect = wordExplainAnchor.getBoundingClientRect();
  const panelWidth = wordExplainPanel.offsetWidth || 320;
  const panelHeight = wordExplainPanel.offsetHeight || 132;
  const edgeGap = 10;
  let left = Math.min(anchorRect.left, window.innerWidth - panelWidth - edgeGap);
  let top = anchorRect.bottom + edgeGap;
  if (top + panelHeight > window.innerHeight - edgeGap) top = anchorRect.top - panelHeight - edgeGap;
  wordExplainPanel.style.left = `${Math.max(edgeGap, left)}px`;
  wordExplainPanel.style.top = `${Math.max(edgeGap, top)}px`;
}

function closeWordExplainPanel() {
  if (!wordExplainPanel) return;
  wordExplainPanel.hidden = true;
  wordExplainAnchor = null;
}

function showWordExplainPanel(words) {
  const anchor = words?.find((word) => word?.isConnected);
  if (!anchor) return;
  if (!wordExplainPanel) {
    wordExplainPanel = document.createElement("section");
    wordExplainPanel.className = "rt-word-explain-panel";
    wordExplainPanel.setAttribute("role", "dialog");
    wordExplainPanel.setAttribute("aria-label", "翻译与解释");
    wordExplainPanel.hidden = true;
    wordExplainPanel.innerHTML = `
      <div class="rt-word-explain-header">
        <strong>翻译与解释</strong>
        <div class="rt-word-explain-actions">
          <span class="rt-word-copy-status" aria-live="polite"></span>
          <button type="button" class="rt-word-copy" aria-label="复制选中内容" title="复制选中内容">
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>
          </button>
          <button type="button" class="rt-word-fav" aria-pressed="false" aria-label="收藏" title="收藏">
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.2l2.7 5.6 6.1.8-4.5 4.2 1.1 6-5.4-3-5.4 3 1.1-6L3.2 9.6l6.1-.8z"/></svg>
          </button>
        </div>
      </div>
      <div class="rt-word-explain-body" aria-live="polite"></div>
    `;
    wordExplainPanel.querySelector(".rt-word-fav").addEventListener("click", (event) => {
      event.stopPropagation();
      void toggleWordFavorite();
    });
    setupWordCopy(wordExplainPanel);
    document.body.appendChild(wordExplainPanel);
  }
  wordExplainAnchor = anchor;
  wordExplainPanel.hidden = false;
  positionWordExplainPanel();
}

// 复制按钮：把在卡片里拖动选中的文字写入剪贴板，结果提示在按钮左侧短暂显示
function setupWordCopy(panel) {
  const status = panel.querySelector(".rt-word-copy-status");
  let statusTimer;
  const flashStatus = (text) => {
    status.textContent = text;
    clearTimeout(statusTimer);
    statusTimer = setTimeout(() => { status.textContent = ""; }, 1500);
  };
  panel.querySelector(".rt-word-copy").addEventListener("click", async (event) => {
    event.stopPropagation();
    const selection = window.getSelection();
    const inPanel = (node) => Boolean(node) && panel.contains(node);
    const text = inPanel(selection?.anchorNode) && inPanel(selection?.focusNode) ? selection.toString().trim() : "";
    if (!text) return flashStatus("请先选中文字");
    try {
      await navigator.clipboard.writeText(text);
      flashStatus("已复制");
    } catch (_error) {
      flashStatus("复制失败");
    }
  });
}

// ---------- 收藏：只存浏览器本地（chrome.storage.local），不经过服务器 ----------
const FAVORITES_KEY = "wordFavorites";
// 当前卡片对应的收藏记录，查词完成时生成，点星标时写入
let currentWordFavorite = null;
const favoriteKey = (text) => String(text || "").trim().toLowerCase();

async function loadFavorites() {
  const stored = await chrome.storage.local.get(FAVORITES_KEY).catch(() => ({}));
  return Array.isArray(stored?.[FAVORITES_KEY]) ? stored[FAVORITES_KEY] : [];
}

async function toggleWordFavorite() {
  if (!currentWordFavorite) return;
  const seq = wordQuerySeq;
  const text = currentWordFavorite.text;
  const key = favoriteKey(text);
  const favorites = await loadFavorites();
  const exists = favorites.some((item) => favoriteKey(item?.text) === key);
  const next = exists
    ? favorites.filter((item) => favoriteKey(item?.text) !== key)
    : [...favorites, { ...currentWordFavorite, createdAt: new Date().toISOString() }];
  await chrome.storage.local.set({ [FAVORITES_KEY]: next });
  if (seq !== wordQuerySeq) return;
  setWordFavorite(!exists);
}

// 查词后回显卡片星标：是否已收藏以本地收藏列表为准
function refreshWordFavoriteState(seq, text) {
  loadFavorites().then((favorites) => {
    if (seq !== wordQuerySeq) return;
    setWordFavorite(favorites.some((item) => favoriteKey(item?.text) === favoriteKey(text)));
  }).catch(() => {});
}

// AI 解释只在点击后才请求，结果到达时补写进收藏记录（已收藏的词条直接更新）
async function rememberAiExplain(data) {
  const favorite = currentWordFavorite;
  if (!favorite) return;
  favorite.ai = data;
  const key = favoriteKey(favorite.text);
  const favorites = await loadFavorites();
  if (!favorites.some((item) => favoriteKey(item?.text) === key)) return;
  await chrome.storage.local.set({
    [FAVORITES_KEY]: favorites.map((item) => (favoriteKey(item?.text) === key ? { ...item, ai: data } : item)),
  });
}

// 切换星标外观；是否已收藏以本地收藏列表为准
function setWordFavorite(active) {
  const button = wordExplainPanel?.querySelector(".rt-word-fav");
  if (!button) return;
  button.classList.toggle("active", active);
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "取消收藏" : "收藏";
}

document.addEventListener("contextmenu", (event) => {
  if (!wordExplainPanel || wordExplainPanel.hidden) return;
  const isInsideFloatingUi = panel?.contains(event.target) || wordExplainPanel.contains(event.target);
  if (!isInsideFloatingUi) return;
  closeWordExplainPanel();
  clearAllWordSelection();
  event.preventDefault();
  event.stopPropagation();
}, true);
window.addEventListener("resize", positionWordExplainPanel);
window.addEventListener("scroll", positionWordExplainPanel, true);

function queryWordTag(wordTag) {
  const info = getWordInfo(wordTag);
  if (!info) return;
  // 单击也沿用连续多选的选中态，让当前查询词保持可见高亮。
  closeWordExplainPanel();
  selectWordRange(wordTag, wordTag);
  showWordExplainPanel([wordTag]);
  // 单词的 AI 解释和短语/短句一样带上下文：在词标签被重新渲染之前先取好所在句及前后句
  querySubtitleDatabase({ ...info, selectionMode: "single", context: buildSelectionContext([wordTag]) });
}

function setupWordSelection(root) {
  root.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const anchor = event.target.closest(".rt-word");
    if (!anchor || !root.contains(anchor)) return;
    suppressSubtitleLineClickUntil = Date.now() + 2000;
    closeWordExplainPanel();

    const state = {
      anchor,
      current: anchor,
      active: false,
      moved: false,
      pointerId: event.pointerId,
      timer: null,
      selected: [],
    };
    const activate = () => {
      if (state.active) return;
      state.active = true;
      suppressSubtitleLineClickUntil = Date.now() + 2000;
      state.selected = selectWordRange(state.anchor, state.current);
      window.getSelection()?.removeAllRanges();
    };
    const updateTarget = (target) => {
      if (!target) return;
      state.current = target;
      // 目标可跨到相邻 segment；更远的 segment 由 selectWordRange 忽略，保持现有选区
      if (state.active) {
        const selected = selectWordRange(state.anchor, target);
        if (selected.length) state.selected = selected;
      }
    };
    const onMove = (moveEvent) => {
      if (moveEvent.pointerId !== state.pointerId) return;
      suppressSubtitleLineClickUntil = Date.now() + 2000;
      const dx = moveEvent.clientX - event.clientX;
      const dy = moveEvent.clientY - event.clientY;
      if (!state.active && Math.hypot(dx, dy) > 4) activate();
      const target = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY)?.closest(".rt-word");
      updateTarget(target);
    };
    const finish = (upEvent) => {
      if (upEvent.pointerId !== state.pointerId) return;
      clearTimeout(state.timer);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      if (!state.active) return;
      upEvent.preventDefault();
      upEvent.stopPropagation();
      const infos = state.selected.map(getWordInfo).filter(Boolean);
      if (!infos.length) return;
      suppressWordClickUntil = Date.now() + 500;
      // 先显示卡片再查询：查询期间卡片里显示等待动画
      showWordExplainPanel(state.selected);
      querySubtitleDatabase({
        segmentId: infos[0].segmentId,
        word: infos.map((info) => info.word).join(" "),
        text: infos[0].text,
        start: Math.min(...infos.map((info) => Number(info.start) || 0)),
        end: Math.max(...infos.map((info) => Number(info.end) || 0)),
        words: infos.map((info) => info.word),
        selectionMode: "multi",
        context: buildSelectionContext(state.selected),
      });
    };

    state.timer = setTimeout(activate, 280);
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
  });
}

let floatingBallBusy = false;

function updateFloatingBallState() {
  if (!floatingBall) return;
  // 扩展被关闭：悬浮球也隐藏，只能从工具栏图标的弹窗重新打开
  floatingBall.classList.toggle("is-extension-off", !extensionEnabled);
  const active = !overlaySuppressed;
  floatingBall.classList.toggle("is-paused", !active);
  const button = floatingBall.querySelector(".rt-float-main");
  if (!button) return;
  button.setAttribute("aria-pressed", String(active));
  button.title = active ? "关闭字幕窗并停止识别" : "恢复字幕窗并重新连接识别";
  const popupAction = floatingBall.querySelector('[data-float-action="popup"]');
  if (popupAction) {
    const popupLabel = popupAction.querySelector("span:last-child");
    popupAction.title = inlinePopup ? "关闭扩展弹窗" : "打开扩展弹窗";
    if (popupLabel) popupLabel.textContent = inlinePopup ? "关闭弹窗" : "打开弹窗";
  }
}

function closeInlinePopup() {
  if (!inlinePopup) return;
  if (inlinePopupResizeHandler) {
    window.removeEventListener("resize", inlinePopupResizeHandler);
    inlinePopupResizeHandler = null;
  }
  if (inlinePopupOutsideHandler) {
    document.removeEventListener("pointerdown", inlinePopupOutsideHandler, true);
    inlinePopupOutsideHandler = null;
  }
  inlinePopup.remove();
  inlinePopup = null;
  updateFloatingBallState();
}

function positionInlinePopup(root = inlinePopup) {
  if (!root) return;
  const card = root.querySelector(".rt-inline-popup-card");
  if (!card) return;
  const ballRect = floatingBall?.getBoundingClientRect();
  const panelWidth = Math.min(316, Math.max(260, window.innerWidth - 24));
  const panelHeight = Math.min(520, Math.max(260, window.innerHeight - 16));
  const gap = 12;
  let left = window.innerWidth - panelWidth - 16;
  let top = 16;
  if (ballRect) {
    const onLeft = floatingBall.classList.contains("left");
    left = onLeft ? ballRect.right + gap : ballRect.left - panelWidth - gap;
    top = ballRect.top;
  }
  left = Math.max(8, Math.min(left, window.innerWidth - panelWidth - 8));
  top = Math.max(8, Math.min(top, window.innerHeight - panelHeight - 8));
  card.style.width = `${panelWidth}px`;
  card.style.maxHeight = `${panelHeight}px`;
  card.style.left = `${left}px`;
  card.style.top = `${top}px`;
}

function openInlinePopup() {
  if (inlinePopup) {
    positionInlinePopup();
    inlinePopup.querySelector("iframe")?.focus();
    return;
  }
  const root = document.createElement("div");
  root.id = "realtime-inline-popup";
  root.innerHTML = `
    <section class="rt-inline-popup-card" role="dialog" aria-label="实时字幕设置">
      <iframe title="实时字幕弹窗" src="${chrome.runtime.getURL("popup.html")}"></iframe>
    </section>
  `;
  document.documentElement.appendChild(root);
  inlinePopup = root;
  positionInlinePopup(root);
  inlinePopupResizeHandler = () => positionInlinePopup(root);
  window.addEventListener("resize", inlinePopupResizeHandler);
  inlinePopupOutsideHandler = (event) => {
    if (!inlinePopup || inlinePopup.contains(event.target) || floatingBall?.contains(event.target)) return;
    closeInlinePopup();
  };
  document.addEventListener("pointerdown", inlinePopupOutsideHandler, true);
  root.addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeInlinePopup();
  });
  setTimeout(() => root.querySelector("iframe")?.focus(), 0);
  updateFloatingBallState();
}

function applyFloatingBallPosition() {
  if (!floatingBall) return;
  const top = Math.max(10, Math.min(Number(floatingBallPosition.top) || 335, window.innerHeight - 120));
  floatingBall.style.top = `${top}px`;
  floatingBall.classList.toggle("left", floatingBallPosition.side === "left");
  floatingBall.classList.toggle("right", floatingBallPosition.side !== "left");
  floatingBall.style.left = floatingBallPosition.side === "left" ? "0px" : "auto";
  floatingBall.style.right = floatingBallPosition.side === "left" ? "auto" : "0px";
}

function saveFloatingBallPosition() {
  chrome.storage.local.set({ rtFloatBallPosition: floatingBallPosition }).catch(() => {});
}

function setupFloatingBallDrag(root) {
  const handle = root.querySelector(".rt-float-main");
  let pointerId = null;
  let startX = 0;
  let startY = 0;
  let startTop = 0;
  let moved = false;
  let longPress = false;
  let longPressTimer = null;
  const clearLongPress = () => {
    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = null;
  };
  const finish = (event) => {
    if (pointerId !== event.pointerId) return;
    clearLongPress();
    try { handle.releasePointerCapture(pointerId); } catch (_error) {}
    pointerId = null;
    root.classList.remove("dragging");
    if (moved) {
      const rect = root.getBoundingClientRect();
      floatingBallPosition.side = rect.left + rect.width / 2 < window.innerWidth / 2 ? "left" : "right";
      floatingBallPosition.top = Math.max(10, Math.min(event.clientY - 18, window.innerHeight - 120));
      applyFloatingBallPosition();
      saveFloatingBallPosition();
      moved = false;
      return;
    }
    if (longPress) {
      root.classList.add("menu-open");
      longPress = false;
      return;
    }
    void toggleFloatingBall();
  };
  handle.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || pointerId !== null) return;
    event.preventDefault();
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    startTop = Number.parseFloat(root.style.top) || 335;
    moved = false;
    longPress = false;
    handle.setPointerCapture(pointerId);
    if (event.pointerType === "touch") {
      longPressTimer = setTimeout(() => {
        longPress = true;
        root.classList.add("menu-open");
      }, 500);
    }
  });
  handle.addEventListener("pointermove", (event) => {
    if (pointerId !== event.pointerId) return;
    const dx = event.clientX - startX;
    const dy = event.clientY - startY;
    if (Math.abs(dx) <= 6 && Math.abs(dy) <= 6) return;
    moved = true;
    clearLongPress();
    root.classList.add("dragging", "active");
    floatingBallPosition.top = Math.max(10, Math.min(startTop + dy, window.innerHeight - 120));
    root.style.top = `${floatingBallPosition.top}px`;
    root.style.left = `${Math.max(0, Math.min(event.clientX - 18, window.innerWidth - 36))}px`;
    root.style.right = "auto";
  });
  handle.addEventListener("pointerup", finish);
  handle.addEventListener("pointercancel", finish);
}

function ensureFloatingBall() {
  const existing = document.getElementById(FLOAT_ID);
  if (existing) {
    floatingBall = existing;
    updateFloatingBallState();
    applyFloatingBallPosition();
    return existing;
  }
  const root = document.createElement("div");
  root.id = FLOAT_ID;
  root.innerHTML = `
    <button class="rt-float-main" type="button" aria-label="实时字幕识别开关" aria-pressed="true">
      <span class="rt-float-hit-area" aria-hidden="true"></span>
      <img class="rt-float-logo" src="${chrome.runtime.getURL("icons/voxelyre-128.png")}" alt="Voxelyre">
    </button>
    <div class="rt-float-menu" role="menu" aria-label="实时字幕快捷操作">
      <button class="rt-float-action" type="button" data-float-action="popup" role="menuitem" title="打开扩展弹窗">
        <span class="rt-float-action-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><rect x="4" y="4" width="16" height="16" rx="4"></rect><path d="M8 9h8M8 13h5M8 16h3"></path></svg>
        </span><span>打开弹窗</span>
      </button>
      <button class="rt-float-action" type="button" data-float-action="settings" role="menuitem" title="打开后台设置">
        <span class="rt-float-action-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"></circle><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"></path></svg>
        </span><span>后台设置</span>
      </button>
    </div>
  `;
  document.body.appendChild(root);
  floatingBall = root;
  setupFloatingBallDrag(root);
  root.querySelector('[data-float-action="popup"]').addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (inlinePopup) closeInlinePopup();
    else openInlinePopup();
  });
  root.querySelector('[data-float-action="settings"]').addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    void sendRuntimeMessage({ type: "OPEN_EXTENSION_OPTIONS" });
  });
  if (!floatingBallPositionLoaded) {
    floatingBallPositionLoaded = true;
    chrome.storage.local.get({ rtFloatBallPosition: floatingBallPosition }).then(({ rtFloatBallPosition }) => {
      if (rtFloatBallPosition && (rtFloatBallPosition.side === "left" || rtFloatBallPosition.side === "right")) {
        floatingBallPosition = { ...floatingBallPosition, ...rtFloatBallPosition };
        applyFloatingBallPosition();
      }
    }).catch(() => {});
  }
  applyFloatingBallPosition();
  updateFloatingBallState();
  return root;
}

function removeOverlayPanel(reason = "overlay-close") {
  closeInlinePopup();
  closeWordExplainPanel();
  void stopTalkSession(reason);
  if (transcriptState) void discardTranscriptSession(transcriptState, reason);
  transcriptState = null;
  if (talkPanel) talkPanel.remove();
  talkPanel = null;
  talkButton = null;
  talkPanelDetached = false;
  if (panel) panel.remove();
  panel = null;
  rtList = null;
  rtStatus = null;
}

async function setExtensionEnabled(enabled, persist = true) {
  extensionEnabled = Boolean(enabled);
  if (persist) await chrome.storage.local.set({ rtExtensionEnabled: extensionEnabled }).catch(() => {});
  if (!extensionEnabled) {
    overlaySuppressed = true;
    stopCurrentMode();
    removeOverlayPanel("extension-disabled");
    if (floatingBall) floatingBall.remove();
    floatingBall = null;
    return { ok: true, enabled: false };
  }
  await resumeRealtimeFromFloatingBall();
  return { ok: true, enabled: true };
}

// 悬浮球/便签上的关闭：停止识别并移除字幕窗，但悬浮球保留。
// 该状态写入本地存储，新打开的页面会继承（不会自动再弹出字幕窗）。
function suspendRealtimeFromFloatingBall(reason = "float-ball-stop", persist = true) {
  overlaySuppressed = true;
  if (persist) chrome.storage.local.set({ rtOverlaySuspended: true }).catch(() => {});
  stopCurrentMode();
  removeOverlayPanel(reason);
  updateFloatingBallState();
}

async function resumeRealtimeFromFloatingBall(persist = true) {
  extensionEnabled = true;
  if (persist) {
    chrome.storage.local.set({ rtExtensionEnabled: true, rtOverlaySuspended: false }).catch(() => {});
  }
  overlaySuppressed = false;
  injectOverlay();
  const saved = await chrome.storage.local.get(["rtMode", "asrMode"]).catch(() => ({}));
  const mode = ["local", "ws", "web"].includes(saved.rtMode)
    ? saved.rtMode
    : saved.asrMode === "local" ? "local" : saved.asrMode === "websocket" ? "ws" : null;
  if (mode) await activateMode(mode);
  else setStatus("请选择识别方案");
  updateFloatingBallState();
}

async function toggleFloatingBall() {
  if (floatingBallBusy) return;
  floatingBallBusy = true;
  floatingBall?.classList.add("is-busy");
  try {
    closeInlinePopup();
    if (overlaySuppressed || !document.getElementById(ROOT_ID)) await resumeRealtimeFromFloatingBall();
    else suspendRealtimeFromFloatingBall();
  } finally {
    floatingBallBusy = false;
    floatingBall?.classList.remove("is-busy");
  }
}

function injectOverlay() {
  ensureFloatingBall();
  if (overlaySuppressed || document.getElementById(ROOT_ID)) return;
  panel = document.createElement("section");
  panel.id = ROOT_ID;
  panel.innerHTML = `
    <div class="rt-header">
      <div class="rt-heading">
        <div class="rt-heading-title">
          <span class="rt-live-label">实时字幕便签</span>
          <span class="rt-live-dot" aria-label="运行状态"></span>
        </div>
        <span class="rt-status">待开始</span>
      </div>
      <div class="rt-actions">
        <button class="rt-autoscroll" type="button" title="自动滚动">自动滚动 · 开</button>
        <button class="rt-refresh" type="button" title="清空当前字幕窗口，并从当前视频时间重新识别">↻</button>
        <label class="rt-opacity" title="调整透明度">
          <span>透明度</span>
          <input type="range" min="20" max="100" value="68" />
        </label>
        <button class="rt-talk-button" type="button" title="打开实时对话练习" aria-label="打开实时对话练习" aria-expanded="false">
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <rect x="5" y="9" width="2.5" height="6" rx="1.25"></rect>
            <rect x="9.5" y="6" width="2.5" height="12" rx="1.25"></rect>
            <rect x="14" y="8" width="2.5" height="8" rx="1.25"></rect>
            <rect x="18.5" y="10" width="2.5" height="4" rx="1.25"></rect>
          </svg>
        </button>
        <button class="rt-minimize" type="button" title="折叠">−</button>
        <button class="rt-close" type="button" title="关闭">×</button>
      </div>
    </div>
    <div class="rt-list"></div>
    <div class="rt-font-size" title="调整字幕字号">
      <button class="rt-font-decrease" type="button" title="减小字号" aria-label="减小字号">−</button>
      <button class="rt-font-increase" type="button" title="增大字号" aria-label="增大字号">+</button>
    </div>
  `;
  document.body.appendChild(panel);
  talkButton = panel.querySelector(".rt-talk-button");
  talkButton.addEventListener("click", toggleTalkPanel);
  // 鼠标移到对话按钮上时显示模式悬浮栏；键盘聚焦到按钮时同样显示
  talkButton.addEventListener("pointerenter", showTalkDock);
  talkButton.addEventListener("pointerleave", scheduleTalkDockHide);
  talkButton.addEventListener("focus", showTalkDock);
  talkButton.addEventListener("blur", scheduleTalkDockHide);
  createTalkDock();
  initTalkModelPref();
  syncTalkButtonHint();
  createTalkPanel();
  openTranscriptSession("overlay-inject");
  setupWordSelection(panel);
  rtList = panel.querySelector(".rt-list");
  rtStatus = panel.querySelector(".rt-status");
  const autoScroll = panel.querySelector(".rt-autoscroll");
  const updateAutoScrollButton = () => {
    autoScroll.textContent = `自动滚动: ${autoScrollEnabled ? "开" : "关"}`;
    autoScroll.classList.toggle("disabled", !autoScrollEnabled);
  };
  autoScroll.addEventListener("click", () => {
    autoScrollEnabled = !autoScrollEnabled;
    updateAutoScrollButton();
  });
  panel.querySelector(".rt-refresh").addEventListener("click", () => {
    refreshSubtitleWindow();
  });
  rtList.addEventListener("scroll", () => {
    if (autoScrollProgrammatic && !autoScrollUserIntent) return;
    autoScrollUserIntent = false;
    const atBottom = rtList.scrollTop + rtList.clientHeight >= rtList.scrollHeight - 24;
    if (!atBottom && autoScrollEnabled) {
      autoScrollEnabled = false;
      updateAutoScrollButton();
    }
  });
  // wheel/touch 代表用户明确开始浏览历史字幕；下一次 scroll 不应被
  // 程序滚动保护吞掉。
  rtList.addEventListener("wheel", () => { autoScrollUserIntent = true; }, { passive: true });
  rtList.addEventListener("touchstart", () => { autoScrollUserIntent = true; }, { passive: true });
  updateAutoScrollButton();

  const opacity = panel.querySelector("input[type=range]");
  chrome.storage.local.get("overlayOpacity").then(({ overlayOpacity }) => {
    const saved = Number(overlayOpacity);
    if (!Number.isFinite(saved)) return;
    const value = Math.min(100, Math.max(20, Math.round(saved)));
    opacity.value = String(value);
    panel.style.setProperty("--rt-opacity", String(value / 100));
  }).catch(() => {});
  opacity.addEventListener("input", () => {
    const value = Math.min(100, Math.max(20, Number(opacity.value) || 68));
    panel.style.setProperty("--rt-opacity", String(value / 100));
    chrome.storage.local.set({ overlayOpacity: value }).catch(() => {});
  });
  // 字幕字号：鼠标悬停在字幕窗上时，字幕窗右下角出现 − / + 按钮；字号保存在本地，新打开的页面沿用
  const fontSizeMin = 10, fontSizeMax = 28, fontSizeDefault = 13;
  let fontSize = fontSizeDefault;
  const fontDecrease = panel.querySelector(".rt-font-decrease");
  const fontIncrease = panel.querySelector(".rt-font-increase");
  const applyFontSize = () => {
    panel.style.setProperty("--rt-font-size", `${fontSize}px`);
    // 到达上下限时按钮置灰，提示不能再调
    fontDecrease.disabled = fontSize <= fontSizeMin;
    fontIncrease.disabled = fontSize >= fontSizeMax;
  };
  chrome.storage.local.get("overlayFontSize").then(({ overlayFontSize }) => {
    const saved = Number(overlayFontSize);
    if (!Number.isFinite(saved)) return;
    fontSize = Math.min(fontSizeMax, Math.max(fontSizeMin, Math.round(saved)));
    applyFontSize();
  }).catch(() => {});
  const stepFontSize = (delta) => {
    fontSize = Math.min(fontSizeMax, Math.max(fontSizeMin, fontSize + delta));
    applyFontSize();
    chrome.storage.local.set({ overlayFontSize: fontSize }).catch(() => {});
  };
  fontDecrease.addEventListener("click", () => stepFontSize(-1));
  fontIncrease.addEventListener("click", () => stepFontSize(1));
  const minimize = panel.querySelector(".rt-minimize");
  minimize.addEventListener("click", () => {
    panel.classList.toggle("collapsed");
    minimize.textContent = panel.classList.contains("collapsed") ? "+" : "−";
  });
  panel.querySelector(".rt-close").addEventListener("click", () => {
    suspendRealtimeFromFloatingBall("overlay-close");
  });
  makeDraggable(panel.querySelector(".rt-header"));
}

// 字幕数据库查询：点击定稿字幕中的词时触发统一查词。后台优先直连有道/百度等
// 无需 Key 的免费网页词典，全部失效时回退到我们后端的 ECDICT 词库。
// content 脚本不直接跨域请求，统一走 chrome.runtime.sendMessage 由后台 fetch
// （后台已有 host_permissions）。

// 卡片渲染、语言判断与读音：和设置页“收藏回顾”共用 word-card.js
const detectSourceLanguage = globalThis.VoxelyreWordCard.detectSourceLanguage;
const { play: playPronunciation, stop: stopWordAudio } = globalThis.VoxelyreWordCard.createSpeaker();

function lookupWord(q, to) {
  return chrome.runtime.sendMessage({ type: "QUERY_WORD", q, to })
    .then((res) => res || { ok: false, found: false, error: "后台无响应" })
    .catch((error) => ({ ok: false, found: false, error: error.message || String(error) }));
}

function lookupAiExplain(payload) {
  return chrome.runtime.sendMessage({ type: "EXPLAIN_AI", ...payload })
    .then((res) => res || { ok: false, error: "后台无响应" })
    .catch((error) => ({ ok: false, error: error.message || String(error) }));
}

function getLineText(line) {
  const info = line?.querySelector(".rt-word")?.__subtitleWord;
  if (info?.text) return info.text;
  return (line?.querySelector(".rt-text")?.textContent || "").replace(/^[✓↻…]\s*/, "").trim();
}

// AI 解释的上下文：选中的 1~2 个 segment + 第一个选中 segment 的前一条 + 最后一个的后一条
function buildSelectionContext(selectedWords) {
  if (!rtList) return "";
  const lines = Array.from(rtList.querySelectorAll(".rt-line"));
  const indexes = [...new Set(selectedWords.map((word) => word.closest(".rt-line")))]
    .filter(Boolean)
    .map((line) => lines.indexOf(line))
    .filter((index) => index >= 0);
  if (!indexes.length) return "";
  const first = Math.min(...indexes);
  const last = Math.max(...indexes);
  const context = [];
  if (lines[first - 1]) context.push(getLineText(lines[first - 1]));
  for (let i = first; i <= last; i++) context.push(getLineText(lines[i]));
  if (lines[last + 1]) context.push(getLineText(lines[last + 1]));
  return context.filter(Boolean).join("\n");
}

function appendAiText(box, className, text) {
  const row = document.createElement("p");
  row.className = className;
  row.textContent = text;
  box.appendChild(row);
  return row;
}

// 等待动画：三个依次起伏的圆点。词典查询和 AI 解释共用同一样式
function createWordLoading(text) {
  const loading = document.createElement("div");
  loading.className = "rt-word-ai-loading";
  loading.setAttribute("aria-label", text);
  const dots = document.createElement("span");
  dots.className = "rt-word-ai-dots";
  for (let i = 0; i < 3; i += 1) dots.appendChild(document.createElement("span")).className = "rt-word-ai-dot";
  const label = document.createElement("span");
  label.className = "rt-word-ai-loading-text";
  label.textContent = text;
  loading.append(dots, label);
  return loading;
}

// 词典查询 / AI 解释的入口词与短语/短句一致：词典结果优先，AI 作为补充，点击才请求
function renderAiExplain({ text, context, seq }) {
  const box = document.createElement("div");
  box.className = "rt-word-ai";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "rt-word-ai-btn";
  button.textContent = "场景解析";
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    box.querySelector(".rt-word-ai-status")?.remove();
    const loading = createWordLoading("AI 正在思考…");
    box.appendChild(loading);
    button.hidden = true;
    const res = await lookupAiExplain({ text, context, from: detectSourceLanguage(text) });
    loading.remove();
    if (seq !== wordQuerySeq || !box.isConnected) return;
    if (!res.ok) {
      button.hidden = false;
      appendAiText(box, "rt-word-ai-status", `场景解析失败：${res.error}`);
      return;
    }
    const data = res.data && typeof res.data === "object" ? res.data : {};
    const result = VoxelyreWordCard.renderAiResult(data);
    if (!result) {
      button.hidden = false;
      appendAiText(box, "rt-word-ai-status", "AI 未返回解释");
    } else {
      box.appendChild(result);
      button.remove();
    }
    void rememberAiExplain(data);
    positionWordExplainPanel();
  });
  box.appendChild(button);
  return box;
}

async function querySubtitleDatabase(payload) {
  const multi = payload.selectionMode === "multi";
  const words = multi ? payload.words : [payload.word];
  const seq = ++wordQuerySeq;
  setWordFavorite(false);

  // 查询期间不保留上一次的结果：卡片内容先换成等待动画，拿到结果后再显示
  const body = wordExplainPanel?.querySelector(".rt-word-explain-body");
  if (!body) return;
  const pendingCard = document.createElement("div");
  pendingCard.className = "rt-word-card";
  pendingCard.appendChild(createWordLoading("正在查询翻译…"));
  body.replaceChildren(pendingCard);
  positionWordExplainPanel();

  // 多选的内容整体当作一个短语或短句，只查一次，不拆成单个词
  const text = words.join(" ");
  // 查询目标：选中的是中文就查成英文，其余语言都查成中文
  const res = await lookupWord(text, detectSourceLanguage(text) === "Chinese" ? "English" : "");
  if (seq !== wordQuerySeq) return;

  body.replaceChildren();
  if (res.found) {
    body.appendChild(VoxelyreWordCard.renderWordCard(res.data, { onSpeak: playPronunciation }));
    setStatus(`查词完成：${text}`);
  } else {
    const status = document.createElement("div");
    status.className = "rt-word-status";
    status.textContent = res.ok ? `所有词典均未找到：${text}` : "翻译与解释失败";
    body.appendChild(status);
    // 失败原因只写入扩展日志，卡片上不显示
    setStatus(res.ok ? status.textContent : `翻译与解释失败：${res.error}`);
  }
  // 单词和短语/短句一样，词典结果下方都提供 AI 解释
  body.appendChild(renderAiExplain({ text, context: payload.context || "", seq }));

  const data = res.found && res.data && typeof res.data === "object" ? { ...res.data } : {};
  delete data.tried;
  // 收藏记录同时保留词典原始数据（dict）和之后的 AI 解释（ai），回顾时按同样式渲染
  currentWordFavorite = {
    text,
    word: data.word || text,
    translation: Array.isArray(data.translation) ? data.translation : [],
    definition: Array.isArray(data.definition) ? data.definition : [],
    source: data.source || "",
    context: payload.context || payload.text || "",
    pageUrl: location.href,
    videoTime: Number.isFinite(Number(payload.start)) ? Math.round(Number(payload.start)) : null,
    dict: data,
  };
  refreshWordFavoriteState(seq, text);
  positionWordExplainPanel();
}

// 字幕渲染：同 segmentId 替换（partial 修正不堆叠）；带视频内起始时间，点击跳转
function removeOverlappingAsrLines(startSec, endSec, id) {
  if (!isAsrMode(currentMode) || !rtList) return;
  const currentPrefix = `seg-${subtitleSessionKey}-`;
  for (const line of Array.from(rtList.children)) {
    if (line.classList.contains("revised")) continue;
    const existingId = line.dataset.seg || "";
    if (!existingId || existingId === id || existingId.startsWith(currentPrefix)) continue;
    const existingStart = Number(line.dataset.start);
    const existingEnd = Number(line.dataset.end || line.dataset.start);
    if (!Number.isFinite(existingStart) || !Number.isFinite(existingEnd)) continue;
    const overlaps = Math.abs(existingStart - startSec) < 0.75
      && Math.max(existingStart, startSec) <= Math.min(existingEnd, endSec) + 0.25;
    if (overlaps) {
      dbg("drop-overlapping-asr-line", { old: existingId, next: id, start: Number(startSec.toFixed(3)) });
      line.remove();
    }
  }
}

function renderSubtitle(j) {
  if (!rtList) return;
  const offset = Number.isFinite(captureOffset)
    ? captureOffset
    : (Number.isFinite(captureVideoOrigin) ? captureVideoOrigin : 0);
  const incomingStart = j.absoluteTime ? Number(j.start || 0) : offset + Number(j.start || 0);
  const incomingEnd = j.absoluteTime
    ? Number(j.end || j.start || 0)
    : offset + Number(j.end || j.start || 0);
  const id = `seg-${subtitleSessionKey}-${j.segmentId}`;
  const isRevision = j.type === "subtitle.revise";
  if (!isRevision) {
    const hasRevision = [...rtList.querySelectorAll(".rt-line.revised")].some((candidate) => {
      const start = Number(candidate.dataset.start);
      const end = Number(candidate.dataset.end);
      if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
      const overlap = Math.min(end, incomingEnd) - Math.max(start, incomingStart);
      return overlap >= -0.25 && Math.abs(start - incomingStart) <= 1.5;
    });
    if (hasRevision) return;
  }
  let line = rtList.querySelector('[data-seg="' + id + '"]');
  if (!line && isRevision) {
    const candidates = [...rtList.querySelectorAll(".rt-line")]
      .filter((candidate) => {
        const start = Number(candidate.dataset.start);
        const end = Number(candidate.dataset.end);
        if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
        const overlap = Math.min(end, incomingEnd) - Math.max(start, incomingStart);
        return overlap >= -0.25 && Math.abs(start - incomingStart) <= 1.5;
      })
      .sort((a, b) => Math.abs(Number(a.dataset.start) - incomingStart)
        - Math.abs(Number(b.dataset.start) - incomingStart));
    line = candidates[0] || null;
    if (line) line.dataset.seg = id;
  }
  if (!line && !j.replay) removeOverlappingAsrLines(incomingStart, incomingEnd, id);
  const existed = Boolean(line); // #region debug-point render-replace（配合下方埋点）
  if (!line) {
    // #region debug-point render-miss-note
    // 新建行分支见下方 render-new 埋点
    // #endregion
    line = document.createElement("div");
    line.dataset.seg = id;
    // offset 尚未锚定（会话重启后首帧音频未到）时，用采集锚点（≈重启点视频时间）兜底，
    // 避免字幕时间显示为 0:00
    const offset = Number.isFinite(captureOffset)
      ? captureOffset
      : (Number.isFinite(captureVideoOrigin) ? captureVideoOrigin : 0);
    line.dataset.offset = offset;
    const startSec0 = j.absoluteTime ? Number(j.start || 0) : offset + Number(j.start || 0);
    // #region debug-point render-new
    dbg("render-new", { seg: id, type: j.type, offset: Number(offset.toFixed(2)), start: Number((j.start || 0).toFixed?.(2) ?? j.start), lines: rtList.children.length, capOff: captureOffset === null ? null : Number(captureOffset.toFixed(2)) });
    // #endregion
    const time = document.createElement("span");
    time.className = "rt-time";
    time.textContent = formatTime(startSec0);
    const text = document.createElement("span");
    text.className = "rt-text";
    line.appendChild(time);
    line.appendChild(text);
    line.addEventListener("click", (event) => {
      // 单词点击（包括连续多选结束后合成的 click）只用于查询/解释，不能触发行跳转。
      if (event.target?.closest?.(".rt-word")) return;
      if (Date.now() < suppressSubtitleLineClickUntil) return;
      autoScrollEnabled = true;
      panel.querySelector(".rt-autoscroll").textContent = "自动滚动: 开";
      panel.querySelector(".rt-autoscroll").classList.remove("disabled");
      const v = findBestVideo();
      if (!v) { setStatus("未找到视频，无法跳转"); return; }
      v.currentTime = startSec0;
      highlightSubtitleAt(startSec0);
      v.play().catch(() => {});
    });
    rtList.appendChild(line);
  }
  // #region debug-point render-replace
  if (existed && j.type === "subtitle.final" && Number(line.dataset.textLen || 0) !== (j.text || "").length) {
    dbg("render-replace", { seg: id, oldLen: Number(line.dataset.textLen || 0), newLen: (j.text || "").length, shownStart: line.dataset.start });
  }
  line.dataset.textLen = String((j.text || "").length);
  // #endregion
  // 视频内时间 = 首帧音频时间 + ASR 会话相对秒
  const startSec = j.absoluteTime
    ? Number(j.start || 0)
    : Number(line.dataset.offset) + Number(j.start || 0);
  line.dataset.start = String(startSec);
  line.dataset.end = String(j.absoluteTime
    ? Number(j.end || j.start || 0)
    : Number(line.dataset.offset) + Number(j.end || j.start || 0));
  const isFinal = j.type === "subtitle.final" || isRevision;
  line.className = "rt-line " + (isFinal ? "final" : "partial") + (isRevision ? " revised" : "");
  // partial 阶段 ASR 可能回修正起始时间，同步更新
  const timeEl = line.querySelector(".rt-time");
  if (timeEl.textContent !== formatTime(startSec)) timeEl.textContent = formatTime(startSec);
  // 未定稿 "…"；第一遍实时结果（尚未修正）"↻"；修正后（或回放已修正的记录）才是 "✓"
  // 内置模型只在本机识别、没有第二遍修正，定稿即最终结果，直接显示 "✓"；
  // 网站字幕是现成的文本，不存在修正，同样直接显示 "✓"
  const isCorrected = isRevision || Boolean(j.revised) || ((currentMode === "local" || currentMode === "web") && isFinal);
  const prefix = isCorrected ? "✓ " : (isFinal ? "↻ " : "… ");
  const fullText = j.text || "";
  const textEl = line.querySelector(".rt-text");
  if (isFinal) {
    // 定稿字幕：逐词渲染为可点击的查询标签，点击某个词即以该词查询数据库（接口暂定）
    const tokenKey = prefix + fullText;
    if (line.dataset.tokenized !== tokenKey) {
      line.dataset.tokenized = tokenKey;
      textEl.textContent = "";
      textEl.appendChild(document.createTextNode(prefix));
      for (const part of fullText.split(/(\s+)/)) {
        if (!part) continue;
        if (/^\s+$/.test(part)) {
          textEl.appendChild(document.createTextNode(part));
          continue;
        }
        const wordTag = document.createElement("span");
        wordTag.className = "rt-word";
        wordTag.textContent = part;
        const normalizedWord = part.replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu, "") || part;
        wordTag.__subtitleWord = {
          segmentId: j.segmentId,
          word: normalizedWord,
          text: fullText,
          start: startSec,
          end: Number(line.dataset.end),
        };
        wordTag.title = "单击查询并选中；按住左键拖动可选择多个词（可跨相邻两句）";
        wordTag.addEventListener("click", (e) => {
          e.stopPropagation(); // 点击词汇触发查询，不触发整行跳转
          if (Date.now() < suppressWordClickUntil) return;
          queryWordTag(wordTag);
        });
        textEl.appendChild(wordTag);
      }
    }
  } else {
    textEl.textContent = prefix + fullText;
  }
  if (isRevision && !j.replay) updateTranscriptRecordText(j, startSec);
  if (isFinal && !j.replay) appendTranscriptRecord(j, startSec, Number(line.dataset.end));
  // 修正结果可能来自较早的字幕段，不能抢走实时字幕的滚动位置；
  // 只有实时 partial/final 才标记 latest 并自动滚动。
  if (!isRevision) {
    rtList.querySelectorAll(".latest").forEach((n) => n.classList.remove("latest"));
    line.classList.add("latest");
    if (autoScrollEnabled) {
      beginProgrammaticScroll();
      line.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
  // 最多保留 80 行
  // #region debug-point trim-80
  if (rtList.children.length > 80) dbg("trim-80", { before: rtList.children.length });
  // #endregion
  while (rtList.children.length > 80) rtList.removeChild(rtList.firstChild);
  highlightSubtitleAt(highlightVideo?.currentTime || 0);
}

function highlightSubtitleAt(currentTime) {
  if (!rtList) return;
  let active = null;
  for (const line of rtList.children) {
    const start = Number(line.dataset.start);
    if (Number.isFinite(start) && start <= currentTime) active = line;
  }
  const previous = rtList.querySelector(".current");
  if (previous === active) return;
  if (previous) previous.classList.remove("current");
  if (active) {
    active.classList.add("current");
    if (autoScrollEnabled) {
      beginProgrammaticScroll();
      active.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }
}

function dropOpenPartials() {
  if (!rtList) return;
  rtList.querySelectorAll(".rt-line.partial").forEach((line) => line.remove());
}

// #region debug-point dbg-helper
// 临时调试插桩：双通道输出（F12 Console + background A_LOG→popup 日志），验证后移除
function dbg(tag, data) {
  const line = `[DBG:${tag}] ${typeof data === "string" ? data : JSON.stringify(data)}`;
  console.info(line);
  try { chrome.runtime.sendMessage({ type: "A_LOG", msg: line }); } catch (_e) {}
}
// #endregion

// 将仍在推理中的 partial 行固化为 final 样式（保留文字，不删除）。
// 用于会话重启/重置路径：避免"删掉正在推理的字幕"造成跳闪；
// 新会话的 partial 会作为新行出现，不会与固化行冲突（会话 key 已递增）。
function freezeOpenPartials() {
  if (!rtList) return;
  const parts = rtList.querySelectorAll(".rt-line.partial");
  // #region debug-point freeze
  if (parts.length) dbg("freeze", { frozen: parts.length, mode: currentMode, recording });
  // #endregion
  parts.forEach((line) => {
    line.classList.remove("partial", "latest");
    line.classList.add("final");
  });
}

// ---------- 路径C：网站字幕劫持（获取 + 解析 + 渲染） ----------
function decodeEntities(text) {
  if (!/&\w+;|&#\d+;/.test(text)) return text;
  const el = document.createElement("textarea");
  el.innerHTML = text;
  return el.value;
}

// YouTube JSON3: {events:[{tStartMs,dDurationMs,segs:[{utf8}]}]}
function parseJson3(obj) {
  const cues = [];
  for (const ev of obj.events || []) {
    if (!Array.isArray(ev.segs)) continue;
    const text = ev.segs.map((s) => s.utf8 || "").join("").replace(/\s*\n\s*/g, " ").trim();
    if (!text) continue;
    const start = Number(ev.tStartMs || 0) / 1000;
    cues.push({ start, end: start + Number(ev.dDurationMs || 2000) / 1000, text });
  }
  return cues;
}

// B站 AI 字幕 JSON: {body:[{from,to,content}]}
function parseBiliJson(obj) {
  const cues = [];
  for (const c of obj.body || []) {
    const start = Number(c.from), end = Number(c.to);
    const text = decodeEntities(String(c.content || "")).trim();
    if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    cues.push({ start, end, text });
  }
  return cues;
}

// YouTube timedtext XML: <transcript><text start="" dur="">…</text></transcript>
function parseYouTubeXml(xmlText) {
  try {
    const doc = new DOMParser().parseFromString(xmlText, "text/xml");
    if (doc.querySelector("parsererror")) return null;
    const nodes = doc.querySelectorAll("text");
    if (!nodes.length) return null;
    const cues = [];
    nodes.forEach((n) => {
      const start = Number(n.getAttribute("start"));
      const dur = Number(n.getAttribute("dur"));
      const text = (n.textContent || "").replace(/\s*\n\s*/g, " ").trim();
      if (!Number.isFinite(start) || !text) return;
      cues.push({ start, end: start + (Number.isFinite(dur) ? dur : 2), text });
    });
    return cues;
  } catch (_e) {
    return null;
  }
}

// WebVTT / SRT 兜底解析
function parseVttTimestamp(s) {
  const parts = String(s).trim().replace(",", ".").split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return NaN;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return NaN;
}

function parseVtt(text) {
  const cues = [];
  const lines = text.split(/\r?\n/);
  const TIMING = /^\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})\s*-->\s*((?:\d{1,2}:)?\d{1,2}:\d{2}[.,]\d{1,3})/;
  for (let i = 0; i < lines.length; i += 1) {
    const m = lines[i].match(TIMING);
    if (!m) continue;
    const start = parseVttTimestamp(m[1]), end = parseVttTimestamp(m[2]);
    const buf = [];
    for (let j = i + 1; j < lines.length; j += 1) {
      if (!lines[j].trim()) break;
      buf.push(lines[j]);
      i = j;
    }
    const cueText = decodeEntities(buf.join(" ").replace(/<[^>]+>/g, "").replace(/\s+/g, " ")).trim();
    if (!cueText || !Number.isFinite(start) || !Number.isFinite(end)) continue;
    cues.push({ start, end, text: cueText });
  }
  return cues;
}

function parseSubtitleDocument(body, url) {
  const text = String(body || "").replace(/^\uFEFF/, "").trim();
  if (!text) return null;
  if (text.startsWith("{")) {
    try {
      const obj = JSON.parse(text);
      if (Array.isArray(obj.body)) return parseBiliJson(obj);
      if (Array.isArray(obj.events)) return parseJson3(obj);
    } catch (_e) {}
    return null;
  }
  if (text.startsWith("<")) return parseYouTubeXml(text);
  if (/^WEBVTT/i.test(text) || /-->/m.test(text)) return parseVtt(text);
  return null;
}

// 字幕 URL 可能带过期签名（B站），必须劫持后立即代抓。
// 后台抓取完成后通过 tabs.sendMessage 回推 SUBTITLE_DOC（不走 sendResponse，
// 避免多上下文 listener 干扰响应通道），这里按 url 挂起等待。
const pendingSubtitleFetches = new Map();

function fetchSubtitleDoc(url) {
  return new Promise((resolve) => {
    const entry = pendingSubtitleFetches.get(url);
    if (entry) { entry.waiters.push(resolve); return; } // 去重：同 URL 只发一次
    const record = { waiters: [resolve] };
    pendingSubtitleFetches.set(url, record);
    // 兜底超时：SW 被回收等异常时避免永久挂起
    setTimeout(() => {
      if (pendingSubtitleFetches.get(url) !== record) return;
      pendingSubtitleFetches.delete(url);
      for (const w of record.waiters.splice(0)) w({ ok: false, error: "字幕抓取超时" });
    }, 20000);
    try {
      chrome.runtime.sendMessage({ type: "FETCH_SUBTITLE", url }, () => { void chrome.runtime.lastError; });
    } catch (error) {
      if (pendingSubtitleFetches.get(url) === record) {
        pendingSubtitleFetches.delete(url);
        for (const w of record.waiters.splice(0)) w({ ok: false, error: error.message || String(error) });
      }
    }
  });
}

// 后台没有该域名的访问授权时，改由网页自身代取（inject.js 在 MAIN world 用网页的 fetch 请求，
// 权限与播放器自己请求相同）。
function fetchSubtitleViaPage(url) {
  return new Promise((resolve) => {
    const requestId = ++webProbeSeq;
    const onMessage = (event) => {
      if (event.source !== window) return;
      const d = event.data;
      if (!d || d.source !== "rt-subtitle-inject" || d.type !== "rt-subtitle-fetch-result" || d.requestId !== requestId) return;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolve(d.ok ? { ok: true, body: String(d.body || ""), error: "" } : { ok: false, body: "", error: d.error || "页面代取失败" });
    };
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve({ ok: false, body: "", error: "页面代取超时" });
    }, 20000);
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "rt-subtitle-content", type: "rt-subtitle-fetch", requestId, url }, "*");
  });
}

async function fetchSubtitleText(url) {
  const fromBackground = await fetchSubtitleDoc(url);
  if (fromBackground.ok) return fromBackground;
  const fromPage = await fetchSubtitleViaPage(url);
  return fromPage.ok ? fromPage : fromBackground;
}

// HLS 字幕：主播放列表用 EXT-X-MEDIA 列出各语言的字幕子列表，子列表再列出若干 WebVTT 分片。
// 这里顺着取到最终的 WebVTT 文本；普通字幕文件原样返回。
async function resolveSubtitleBody(url, res, depth = 0) {
  const text = String(res.body || "").replace(/^\uFEFF/, "");
  if (!text.startsWith("#EXTM3U")) return res;
  if (depth >= 2) throw new Error("字幕播放列表层级过深");
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const tracks = [];
  for (const line of lines) {
    if (!line.startsWith("#EXT-X-MEDIA") || !/TYPE=SUBTITLES/.test(line)) continue;
    const uri = line.match(/\bURI="([^"]+)"/);
    if (uri) tracks.push({ uri: uri[1], lang: (line.match(/\bLANGUAGE="([^"]*)"/) || [])[1] || "", isDefault: /DEFAULT=YES/.test(line) });
  }
  if (tracks.length) {
    // 不做语言优先级：取播放列表里标记为默认的字幕轨，没有标记则取第一条
    const picked = tracks.find((t) => t.isDefault) || tracks[0];
    const trackUrl = new URL(picked.uri, url).toString();
    const track = await fetchSubtitleText(trackUrl);
    if (!track.ok) return track;
    return resolveSubtitleBody(trackUrl, track, depth + 1);
  }
  const segments = lines.filter((line) => line && !line.startsWith("#"));
  if (!segments.length) throw new Error("字幕播放列表为空");
  if (segments.length > 3000) throw new Error("字幕分片数量异常");
  const parts = [];
  // 分片并发取回（每批 8 个），保持原顺序
  for (let i = 0; i < segments.length; i += 8) {
    const batch = segments.slice(i, i + 8).map((segment) => fetchSubtitleText(new URL(segment, url).toString()));
    const results = await Promise.all(batch);
    results.forEach((part) => { if (part.ok) parts.push(String(part.body || "").replace(/^\uFEFF/, "")); });
  }
  if (!parts.length) throw new Error("字幕分片获取失败");
  return { ok: true, body: parts.join("\n\n"), error: "" };
}

// YouTube captionTracks 主动探测（inject.js 在 MAIN world 读取播放器内部状态）
let webProbeSeq = 0;
function probeYouTubeTracks() {
  return new Promise((resolve) => {
    const requestId = ++webProbeSeq;
      const onMessage = (event) => {
      if (event.source !== window) return;
      const d = event.data;
      if (!d || d.source !== "rt-subtitle-inject" || d.type !== "rt-subtitle-tracks" || d.requestId !== requestId) return;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolve(Array.isArray(d.tracks) ? d.tracks : []);
    };
    // TED 首次探测需要请求播放器数据接口，留出足够时间
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve([]);
    }, 3000);
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "rt-subtitle-content", type: "rt-subtitle-probe", requestId }, "*");
  });
}

function requestSubtitleButtonState() {
  window.postMessage({ source: "rt-subtitle-content", type: "rt-subtitle-button-state" }, "*");
}

function requestYouTubeSubtitleEnable() {
  return new Promise((resolve) => {
    const requestId = `enable-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const onMessage = (event) => {
      if (event.source !== window) return;
      const d = event.data;
      if (!d || d.source !== "rt-subtitle-inject" || d.type !== "rt-subtitle-enable-result" || d.requestId !== requestId) return;
      window.removeEventListener("message", onMessage);
      clearTimeout(timer);
      resolve(d.result || null);
    };
    const timer = setTimeout(() => {
      window.removeEventListener("message", onMessage);
      resolve(null);
    }, 1200);
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "rt-subtitle-content", type: "rt-subtitle-enable-youtube", requestId }, "*");
  });
}

async function autoEnableYouTubeSubtitle() {
  if (!/(^|\.)youtube\.com$/.test(location.hostname)) return null;
  const result = await requestYouTubeSubtitleEnable();
  if (!webSubtitlesEnabled || !result) return result;
  if (result.clicked) setStatus("YouTube 字幕轨道已找到，已自动打开 CC");
  else if (result.reason === "no-caption-track") setStatus("YouTube 没有可用字幕轨道，将等待 AI/ASR 或播放器字幕请求");
  else if (result.reason === "only-chinese-ai") setStatus("YouTube 只有中文 AI 字幕，跳过网站字幕，继续使用英文 ASR");
  else if (result.reason === "button-unavailable") setStatus("YouTube 字幕按钮暂不可用，等待播放器加载");
  if (!result.ok && result.reason !== "only-chinese-ai" && youtubeEnableAttempts < 12) {
    youtubeEnableAttempts += 1;
    clearTimeout(youtubeEnableTimer);
    youtubeEnableTimer = setTimeout(() => {
      youtubeEnableTimer = null;
      void autoEnableYouTubeSubtitle();
    }, 500);
  } else if (result.ok) {
    youtubeEnableAttempts = 0;
  }
  return result;
}

// 字幕语言跟随网站，不做语言优先级：
// 1. 播放器里当前选中的轨道（用户在网站上选的语言）优先，选什么就用什么；
// 2. 没有选中时，取与网站界面语言一致的那条；
// 3. 再没有，取列表里的第一条。
function pickYouTubeTrack(tracks) {
  if (!Array.isArray(tracks) || !tracks.length) return null;
  const selected = tracks.find((track) => track.selected);
  if (selected) return selected;
  // 用户没有选择时才排除 YouTube 的中文 AI 字幕（中文自动生成质量差，且扩展面向英文学习）
  const candidates = tracks.filter((track) => !(track.kind === "asr" && /^zh(?:-|$)/i.test(track.lang || "")));
  if (!candidates.length) return null;
  const uiLanguage = (document.documentElement.lang || "").toLowerCase().split("-")[0];
  return candidates.find((track) => (track.lang || "").toLowerCase().startsWith(uiLanguage)) || candidates[0];
}

async function loadWebSubtitles(url, label = "") {
  setStatus(`正在获取网站字幕${label ? `（${label}）` : ""}…`);
  const res = await fetchSubtitleText(url);
  if (!webSubtitlesEnabled) return; // 期间方案已被切换/停止，丢弃迟到结果
  let doc = res;
  let resolveError = "";
  if (res.ok) {
    try {
      doc = await resolveSubtitleBody(url, res);
    } catch (error) {
      resolveError = error?.message || String(error);
    }
    if (!webSubtitlesEnabled) return;
  }
  // 已经加载到字幕后，又检测到别的字幕地址（如推荐位的预告片）但取不到或解析不了：保留现有字幕，不提示
  if (webCues && (!doc.ok || resolveError)) return;
  if (!doc.ok || resolveError) {
    webLoadedUrl = null;
    setStatus(`网站字幕获取失败：${resolveError || doc.error || "未知错误"}`);
    return;
  }
  const cues = parseSubtitleDocument(doc.body, url);
  if (!cues || !cues.length) {
    if (webCues) return;
    webLoadedUrl = null;
    setStatus("网站字幕：未能解析出字幕内容");
    return;
  }
  cues.sort((a, b) => a.start - b.start);
  // 清掉上一个视频的网站字幕行；bump 会话 key 避免行 id 冲突
  rtList?.querySelectorAll('[data-seg*="-web-"]').forEach((n) => n.remove());
  subtitleSessionKey += 1;
  webCues = cues;
  const currentTime = Number(highlightVideo?.currentTime || 0);
  let startIndex = cues.findIndex((cue) => cue.start <= currentTime && currentTime <= cue.end);
  if (startIndex < 0) startIndex = cues.findIndex((cue) => cue.start >= currentTime);
  const anchorIndex = startIndex >= 0
    ? startIndex
    : (currentTime > cues[cues.length - 1].end ? cues.length - 1 : 0);
  webRenderedIndex = Math.max(0, anchorIndex - 39);
  webWindowEnd = Math.min(cues.length, webRenderedIndex + 80);
  webLoadedUrl = url;
  setStatus(`网站字幕已加载：${cues.length} 条${label ? `（${label}）` : ""}`);
  renderWebWindowAt(anchorIndex, currentTime, false);
}

function tryLoadWebSubtitles() {
  if (!webSubtitlesEnabled || webCues) return;
  requestSubtitleButtonState();
  void autoEnableYouTubeSubtitle();
  if (webFoundUrl) {
    void loadWebSubtitles(webFoundUrl).catch((error) => {
      setStatus(`网站字幕加载失败：${error?.message || error}`);
    });
    return;
  }
  probeYouTubeTracks().then((tracks) => {
    if (!webSubtitlesEnabled || webCues) return;
    if (tracks.length) {
      const track = pickYouTubeTrack(tracks);
      if (!track) {
        setStatus("YouTube 只有中文 AI 字幕，跳过网站字幕，继续使用英文 ASR");
        return;
      }
      const url = track.baseUrl + (track.baseUrl.includes("?") ? "&" : "?") + "fmt=json3";
      void loadWebSubtitles(url, track.name || track.lang).catch((error) => {
        setStatus(`网站字幕加载失败：${error?.message || error}`);
      });
    } else {
      setStatus("网站字幕：等待播放器请求字幕（B站需在播放器内开启AI字幕）");
    }
  });
}

// ---------- 三方案（内置模型 / 远程WS / 网站字幕）互斥切换 ----------
function isAsrMode(mode) {
  return mode === "local" || mode === "ws";
}

// 悬浮窗自动滚动按钮状态同步（方案切换时默认重新开启自动滚动）
function setAutoScrollEnabled(enabled) {
  autoScrollEnabled = enabled;
  const btn = panel?.querySelector(".rt-autoscroll");
  if (btn) {
    btn.textContent = `自动滚动: ${enabled ? "开" : "关"}`;
    btn.classList.toggle("disabled", !enabled);
  }
}

// 清空当前全部字幕（方案切换不保留历史）
function clearAllSubtitles() {
  if (rtList) rtList.innerHTML = "";
}

function subtitleDomContainsTime(time) {
  if (!rtList) return false;
  return Array.from(rtList.children).some((line) => {
    if (!line.classList.contains("final")) return false;
    const start = Number(line.dataset.start);
    const end = Number(line.dataset.end || line.dataset.start);
    return Number.isFinite(start) && Number.isFinite(end) && start <= time && time <= end;
  });
}

// 跳转/窗口切换时一次渲染窗口内的纯文本记录。
// 批量渲染期间关闭自动滚动，完成后再把当前播放位置高亮，
// 避免逐条 scrollIntoView 导致视图永远停在窗口最后一条。
function renderSubtitleWindow(records, currentTime) {
  const previousAutoScroll = autoScrollEnabled;
  autoScrollEnabled = false;
  try {
    for (const record of records) {
      renderSubtitle({
        ...record,
        type: "subtitle.final",
        absoluteTime: true,
        replay: true,
      });
    }
  } finally {
    autoScrollEnabled = previousAutoScroll;
  }
  highlightSubtitleAt(currentTime);
}

function restartRecognitionFromCurrentTime(reason) {
  if (!recording || !isAsrMode(currentMode)) return;
  dbg("restart-from-time", {
    reason,
    videoTime: Number((videoEl?.currentTime || 0).toFixed(3)),
  });
  const shouldStart = autoStartEnabled;
  stopCapture();
  if (shouldStart) setTimeout(() => startCapture(true), 0);
}

function tickReplaySubtitles(currentTime) {
  const state = transcriptState;
  if (!state?.replayActive || !Array.isArray(state.replayRecords)) return;
  while (state.replayCursor < state.replayRecords.length) {
    const record = state.replayRecords[state.replayCursor];
    if (record.start > currentTime + 0.05) break;
    renderSubtitle({
      ...record,
      type: "subtitle.final",
      absoluteTime: true,
      replay: true,
    });
    state.replayCursor += 1;
  }
  // 当前 80 条窗口已经播放完，但内存中还有更靠后的已完成字幕：
  // 再切换到下一组 80 条。
  const lastLoaded = state.replayRecords[state.replayRecords.length - 1];
  if (state.replayHasMore && !state.replayLoading
      && state.replayCursor >= state.replayRecords.length
      && lastLoaded && currentTime >= Number(lastLoaded.end) - 0.05) {
    state.replayLoading = true;
    loadTranscriptWindowAt(currentTime, { continuationFrom: state.replayWindowEnd });
    state.replayLoading = false;
    return;
  }
  if (Number.isFinite(state.replayBoundary) && currentTime >= state.replayBoundary - 0.05) {
    state.replayActive = false;
    state.replayRecords = [];
    state.replayCursor = 0;
    const boundary = state.replayBoundary;
    state.replayBoundary = null;
    pausedRecog = false;
    setStatus(`已读取内存字幕至 ${formatTime(boundary)}，从此处重新识别`);
    restartRecognitionFromCurrentTime("内存字幕已播放完");
  }
}

function loadTranscriptWindowAt(currentTime, options = {}) {
  const state = transcriptState;
  if (!state || state.discarded) {
    restartRecognitionFromCurrentTime("没有可复用的内存字幕");
    return;
  }
  const records = state.historyRecords;
  const continuationFrom = Number.isInteger(options.continuationFrom)
    ? Math.max(0, options.continuationFrom)
    : 0;
  // 跳转点只有落在某条已完成字幕的时间区间内（±0.5s 容差）才算“已识别”。
  // 不能兜底到“之后结束的记录”：否则跳到识别起点之前/字幕空档时，
  // 会进入回放却无字幕可显示，同时暂停识别，表现为跳转后不出字幕。
  const GAP_TOLERANCE = 0.5;
  let anchor = records.findIndex((record, index) => index >= continuationFrom
    && record.start - GAP_TOLERANCE <= currentTime && currentTime <= record.end + GAP_TOLERANCE);
  // 续播下一组窗口时才取“上一组之后最先结束”的记录
  if (anchor < 0 && Number.isInteger(options.continuationFrom)) {
    anchor = records.findIndex((record, index) => index >= continuationFrom && record.end >= currentTime);
  }
  if (anchor < 0) {
    // 续播窗口已无更多记录：播放到末尾后重新识别
    if (Number.isInteger(options.continuationFrom)) {
      state.replayHasMore = false;
      state.replayBoundary = records[records.length - 1]?.end ?? currentTime;
      state.replayRecords = [];
      state.replayCursor = 0;
      state.replayActive = true;
      tickReplaySubtitles(currentTime);
      return;
    }
    // 跳转点没有已识别字幕：以该点为起点重新识别。
    // 跳回更早的位置时，已有记录都在跳转点之后、会被重新识别，全部清空（内存 + 界面）。
    if (records.some((record) => record.start > currentTime + GAP_TOLERANCE)) {
      dbg("restart-before-recognized", {
        currentTime: Number(currentTime.toFixed(3)),
        clearedRecords: records.length,
        clearedLines: rtList?.children.length ?? 0,
      });
      rotateTranscriptSession("restart-before-recognized");
      clearAllSubtitles();
    } else if (rtList) {
      // 跳到更晚的位置：保留之前的记录，只清掉时间上位于跳转点之后的旧行
      for (const line of Array.from(rtList.children)) {
        const start = Number(line.dataset.start);
        if (Number.isFinite(start) && start > currentTime + GAP_TOLERANCE) line.remove();
      }
    }
    const cleared = state.discarded ? "，已清空之前的记录" : "";
    setStatus(`${formatTime(currentTime)} 没有已识别字幕，从该点开始识别${cleared}`);
    restartRecognitionFromCurrentTime("跳转点没有已识别字幕");
    return;
  }
  const windowStart = Math.max(0, anchor - 39);
  const windowEnd = Math.min(records.length, anchor + 41);
  const windowRecords = records.slice(windowStart, windowEnd);
  dbg("subtitle-memory-window", {
    mode: currentMode,
    currentTime: Number(currentTime.toFixed(3)),
    anchor,
    windowStart,
    windowEnd,
    count: windowRecords.length,
    total: records.length,
    continuationFrom: Number.isInteger(options.continuationFrom) ? options.continuationFrom : null,
  });
  state.replayRecords = windowRecords;
  state.replayCursor = windowRecords.length;
  state.replayWindowStart = windowStart;
  state.replayWindowEnd = windowEnd;
  state.replayHasMore = windowEnd < records.length;
  state.replayBoundary = state.replayHasMore ? null : (records[records.length - 1]?.end ?? null);
  state.replayActive = true;
  if (!Number.isInteger(options.continuationFrom)) {
    subtitleSessionKey += 1;
    clearAllSubtitles();
    pausedRecog = true;
    if (actx?.state === "running") actx.suspend();
  }
  renderSubtitleWindow(windowRecords, currentTime);
  if (!Number.isInteger(options.continuationFrom)) {
    setStatus(`已从内存字幕恢复 ${formatTime(currentTime)}：前 39 条、当前 1 条、后 40 条`);
  }
}

// 手动刷新字幕窗口：清掉当前窗口内容，并从当前视频时间重新建立识别时间轴。
// 这是用户主动触发的“重新开始”，避免依赖跳转后猜测未来字幕是否完整。
function refreshSubtitleWindow() {
  const video = findBestVideo() || highlightVideo || videoEl;
  const currentTime = Number(video?.currentTime || 0);
  dbg("refresh-window", {
    mode: currentMode,
    currentTime: Number(currentTime.toFixed(3)),
    recording,
    lines: rtList?.children.length ?? 0,
  });

  autoScrollEnabled = true;
  setAutoScrollEnabled(true);
  rotateTranscriptSession("manual-refresh");
  clearAllSubtitles();

  if (currentMode === "web") {
    // 网站字幕不需要重新建立 ASR，从当前块前 39 条开始渐进渲染 80 条。
    if (Array.isArray(webCues) && webCues.length) {
      let index = webCues.findIndex((cue) => currentTime >= cue.start && currentTime <= cue.end);
      if (index < 0) index = webCues.findIndex((cue) => cue.start >= currentTime);
      const anchorIndex = index >= 0 ? index : webCues.length;
      renderWebWindowAt(Math.min(anchorIndex, webCues.length - 1), currentTime);
      setStatus(`字幕窗口已刷新，从 ${formatTime(currentTime)} 继续显示网站字幕`);
    } else {
      setStatus("字幕窗口已清空，等待网站字幕");
    }
    highlightSubtitleAt(currentTime);
    return;
  }

  if (isAsrMode(currentMode)) {
    // stopCapture 会关闭旧 AudioContext/port，startCapture 会以当前视频 currentTime
    // 重新建立 captureOffset 和 ASR session。视频暂停时仍可先建立会话，播放后再送音频。
    if (recording) stopCapture();
    setStatus(`字幕窗口已刷新，从 ${formatTime(currentTime)} 重新识别…`);
    setTimeout(() => {
      // 手动刷新是显式接管请求：startCapture(false) 会重置 autoStartEnabled 并以
      // forceNew 抢占其他标签页持有的 ASR 会话，不能被 busy 时置位的 autoStartEnabled=false 拦截。
      if (!isAsrMode(currentMode)) return;
      startCapture(false);
    }, 0);
    return;
  }

  // busy 被拒后 currentMode 已被清空，直接落到这里会让刷新按钮变成空操作：
  // 其他标签页的 WS 不受影响、本页也不会重建会话。手动刷新应重新激活上次方案，
  // 经 activateMode -> startCapture(false) 以 forceNew 强制接管。
  if (!currentMode) {
    chrome.storage.local.get("rtMode").then((saved) => {
      if (saved.rtMode) activateMode(saved.rtMode);
      else setStatus("字幕窗口已刷新");
    }).catch(() => setStatus("字幕窗口已刷新"));
    return;
  }

  setStatus("字幕窗口已刷新");
}

// 中断当前方案：停 ASR 采集 / 关网站字幕，清除当前运行态；
// 持久化的 rtMode 保留给刷新后的自动恢复和下一次方案切换使用。
function interruptCurrentMode() {
  autoStartEnabled = false;
  clearTimeout(youtubeEnableTimer);
  youtubeEnableTimer = null;
  youtubeEnableAttempts = 0;
  if (recording) stopCapture(); // 内部会将 currentMode 置 null 并刷新按钮
  if (webSubtitlesEnabled) {
    webSubtitlesEnabled = false;
    resetWebSubtitles();
  }
  currentMode = null;
}

// 切换方案：中断旧方案 -> 清空字幕 -> 默认开自动滚动 -> 启动新方案。
// 注意：重复点击同一方案不重启、不清空（内置模型首次加载需数秒，
// 误触重开会导致字幕记录被清空）。
// automatic=true 表示页面加载/自动恢复场景：不携带 forceNew，busy 时只提示被占用；
// 手动入口（方案按钮、悬浮球恢复、字幕刷新按钮）保持 automatic=false，可强制接管。
async function activateMode(mode, automatic = false) {
  if (mode !== "local" && mode !== "ws" && mode !== "web") return;
  // rtMode 只表示用户选择的方案，持久化后刷新页面继续使用该方案；
  // 当前是否正在采集由 currentMode/recording 表示，不再通过删除 rtMode 表示停止。
  chrome.storage.local.set({ rtMode: mode }).catch(() => {});
  if (mode === currentMode) {
    setStatus(recording ? "该方案已在运行中" : "该方案已激活");
    return;
  }
  interruptCurrentMode();
  currentMode = mode;
  rotateTranscriptSession("mode-change");
  clearAllSubtitles();
  setAutoScrollEnabled(true);
  if (mode === "web") {
    webSubtitlesEnabled = true;
    tryLoadWebSubtitles();
    return;
  }
  // ASR 两方案共用采集管线，由 storage.asrMode 决定后台连接内置 Worker 还是远程 WS
  await chrome.storage.local.set({ asrMode: mode === "local" ? "local" : "websocket" });
  autoStartEnabled = true;
  startCapture(automatic);
}

// 兼容旧消息入口：仅停止当前运行实例，不清除用户最后选择的 rtMode。
// 当前弹窗已不提供停止按钮，正常业务流程只通过切换方案完成流切换。
function stopCurrentMode() {
  void discardTranscriptSession(transcriptState, "stop-mode");
  transcriptState = null;
  interruptCurrentMode();
  clearAllSubtitles();
  setStatus("已停止");
}

function resetWebSubtitles() {
  webCues = null;
  webRenderedIndex = 0;
  webWindowEnd = 0;
  webLoadedUrl = null;
  rtList?.querySelectorAll('[data-seg*="-web-"]').forEach((n) => n.remove());
}

// 换视频（SPA 路由变化）：连最近劫持到的字幕 URL 一起作废，避免把上一个视频的字幕带到新视频。
// 注意关闭便签/切换方案时不能走这里：播放器对已加载的字幕轨不会重新发请求，
// 保留 webFoundUrl 才能在重新打开时立即加载（webFoundUrl 注释的"开关即用"）。
function resetWebSubtitlesForVideoChange() {
  resetWebSubtitles();
  webFoundUrl = null;
  webButtonState = null;
}

function renderWebWindowAt(anchorIndex, currentTime, clear = true) {
  if (!Array.isArray(webCues) || !webCues.length) return;
  const windowStart = Math.max(0, anchorIndex - 39);
  const windowEnd = Math.min(webCues.length, windowStart + 80);
  if (clear) clearAllSubtitles();
  webRenderedIndex = windowEnd;
  webWindowEnd = windowEnd;
  const records = webCues.slice(windowStart, windowEnd).map((cue, offset) => ({
    segmentId: `web-${windowStart + offset}`,
    start: cue.start,
    end: cue.end,
    text: cue.text,
  }));
  renderSubtitleWindow(records, currentTime);
}

function onSpaNavigate() {
  webLastHref = location.href;
  clearTimeout(youtubeEnableTimer);
  youtubeEnableTimer = null;
  youtubeEnableAttempts = 0;
  rotateTranscriptSession("spa-navigate");
  resetWebSubtitlesForVideoChange();
  if (webSubtitlesEnabled) tryLoadWebSubtitles();
}

// 按视频进度渐进渲染网站字幕 cue（复用 ASR 定稿管线：行内时间、点击跳转、逐词查询）
function tickWebSubtitles() {
  if (!webSubtitlesEnabled || !webCues || !rtList) return;
  const t = highlightVideo?.currentTime;
  if (!Number.isFinite(t)) return;
  while (webRenderedIndex < webWindowEnd && webCues[webRenderedIndex].start <= t + 0.05) {
    const cue = webCues[webRenderedIndex];
    renderSubtitle({
      segmentId: `web-${webRenderedIndex}`,
      start: cue.start,
      end: cue.end,
      text: cue.text,
      type: "subtitle.final",
      absoluteTime: true,
    });
    webRenderedIndex += 1;
  }
  // 当前 80 条播放完后才打开下一页，避免一次跳转补渲染整部字幕。
  if (webRenderedIndex >= webWindowEnd && webWindowEnd < webCues.length) {
    const lastCue = webCues[webWindowEnd - 1];
    if (!lastCue || t >= lastCue.end - 0.05) {
      webWindowEnd = Math.min(webCues.length, webWindowEnd + 80);
    }
  }
}

// inject.js（MAIN world）-> content script 桥接
window.addEventListener("message", (event) => {
  if (event.source !== window) return;
  const d = event.data;
  if (!d || d.source !== "rt-subtitle-inject" || !d.type) return;
  if (d.type === "rt-subtitle-found" && d.url) {
    webFoundUrl = d.url;
    if (webSubtitlesEnabled) {
      if (d.url !== webLoadedUrl) {
        void loadWebSubtitles(d.url).catch((error) => {
          setStatus(`网站字幕加载失败：${error?.message || error}`);
        });
      }
    } else {
      let host = "";
      try { host = new URL(d.url).hostname; } catch (_e) {}
      setStatus(`检测到网站字幕（${host}），点击"网站"按钮启用`);
    }
  } else if (d.type === "rt-subtitle-button-state" && d.state) {
    webButtonState = d.state;
    if (!webSubtitlesEnabled) return;
    // YouTube：播放器里切换字幕语言后，换成新选中的那条轨道
    if (d.state.site === "youtube" && webCues) {
      const selected = Array.isArray(d.state.tracks)
        ? d.state.tracks.find((track) => track.selected && track.baseUrl)
        : null;
      if (selected) {
        const url = selected.baseUrl + (selected.baseUrl.includes("?") ? "&" : "?") + "fmt=json3";
        if (url !== webLoadedUrl) {
          void loadWebSubtitles(url, selected.name || selected.lang).catch((error) => {
            setStatus(`网站字幕加载失败：${error?.message || error}`);
          });
        }
      }
    }
    if (d.state.site === "bilibili") {
      if (!d.state.available) {
        setStatus("Bilibili 字幕按钮暂不可用，等待播放器加载");
      } else if (!webFoundUrl) {
        const languages = Array.isArray(d.state.languages) && d.state.languages.length
          ? `（${d.state.languages.join(", ")}）`
          : "";
        setStatus(`Bilibili 字幕按钮可用${languages}，等待播放器请求字幕；若未请求请手动开启 AI 字幕`);
      }
    }
  }
});
// YouTube SPA 路由切换：重置并重新探测字幕轨道
document.addEventListener("yt-navigate-finish", () => {
  setTimeout(() => {
    if (location.href !== webLastHref) onSpaNavigate();
  }, 500);
});

// ---------- 旁路捕获 ----------
// 选择当前正在观看的视频：排除画面显示尺寸为 0 的，优先取正在播放的，
// 再按画面显示面积取最大，分辨率只在面积相同时作为参考。
// 全部处于暂停时仍从剩下的视频里选，这样暂停时字幕高亮和点行跳转不会失效。
function findBestVideo() {
  const candidates = Array.from(document.querySelectorAll("video"))
    .map((video) => {
      const rect = video.getBoundingClientRect();
      return {
        video,
        area: rect.width * rect.height,
        resolution: video.videoWidth * video.videoHeight,
        playing: !video.paused && !video.ended,
      };
    })
    .filter((item) => item.area > 0);
  if (!candidates.length) return null;
  const playing = candidates.filter((item) => item.playing);
  const pool = playing.length ? playing : candidates;
  pool.sort((a, b) => (b.area - a.area) || (b.resolution - a.resolution));
  return pool[0].video;
}

function onVideoPlay() {
  videoPaused = false;
  highlightSubtitleAt(highlightVideo?.currentTime || 0);
  resumeAfterReplayIfNeeded();
  if (waitingForSessionRestart || pausedRecog) return;
  if (recording && actx?.state === "suspended") {
    actx.resume().catch((error) => setStatus(`恢复音频采集失败：${error.message || error}`));
    setStatus("视频继续播放，恢复音频采集");
    return;
  }
  if (!recording && !startingCapture && autoStartEnabled && isAsrMode(currentMode)) startCapture(true);
}

function onVideoPause() {
  if (!recording || videoEl !== highlightVideo) return;
  videoPaused = true;
  if (actx?.state === "running") actx.suspend().catch(() => {});
  setStatus("视频已暂停，停止发送音频");
}

function scheduleCaptureRestart(reason) {
  if (!recording || captureRestartScheduled || Date.now() < captureRestartCooldownUntil) return;
  captureRestartScheduled = true;
  captureRestartCooldownUntil = Date.now() + 30_000;
  // #region debug-point silent-restart
  dbg("silent-restart", { reason, silentSince: captureSilentSince ? Date.now() - captureSilentSince : null, videoTime: Number((videoEl?.currentTime || 0).toFixed(2)), key: subtitleSessionKey });
  // #endregion
  setStatus(`捕获音频持续静音，正在重建音频流（${reason}）`);
  const wasPlaying = Boolean(videoEl && !videoEl.paused);
  setTimeout(() => {
    captureRestartScheduled = false;
    if (!recording) return;
    stopCapture();
    if (wasPlaying && autoStartEnabled) {
      setTimeout(() => startCapture(true), 100);
    }
  }, 0);
}

function onVideoReady(event) {
  // 视频切换到新的时间轴（<video> 加载了新的媒体资源，播放进度回到新资源起点）：
  // 已经识别的音频时间不再对应现在的播放进度，按新时间轴重建识别。
  // 只认 loadedmetadata：向后跳转（回看旧字幕）时播放器缓冲恢复也会触发 canplay，
  // 那是同一条时间轴上的正常跳转，必须交给 onSeeked 的回放逻辑处理。
  if (event?.type === "loadedmetadata" && recording && Number.isFinite(recognizedUntil) && (highlightVideo.currentTime || 0) < recognizedUntil - 1) {
    requestRecognitionRestart("视频已切换到新的时间轴，等待 ASR 重启后继续识别");
    return;
  }
  if (!highlightVideo?.paused && !recording && !startingCapture && autoStartEnabled && isAsrMode(currentMode)) startCapture(true);
}

function onVideoEnded() {
  if (recording) stopCapture();
  // 播放结束保留当前页面内存字幕，直到方案切换或页面关闭。
  setStatus("视频播放结束，内存字幕已保留");
}

function onVideoTimelineEvent(event) {
  const currentTime = highlightVideo?.currentTime || 0;
  highlightSubtitleAt(currentTime);
  if (event.type === "seeked") {
    if (!recording && webSubtitlesEnabled && Array.isArray(webCues) && webCues.length) {
      let index = webCues.findIndex((cue) => cue.start <= currentTime && currentTime <= cue.end);
      if (index < 0) index = webCues.findIndex((cue) => cue.start >= currentTime);
      if (index >= 0) {
        renderWebWindowAt(index, currentTime);
        setStatus(`网站字幕窗口已切换：从 ${formatTime(currentTime)} 开始读取 80 条`);
      }
    }
    if (recording && videoEl === highlightVideo) onSeeked();
    return;
  }
  if (!recording || videoEl !== highlightVideo) return;
  onTimeupdate();
}

function bindHighlightVideo() {
  const next = findBestVideo();
  if (!next || next === highlightVideo) return;
  const captureVideoChanged = Boolean(recording && videoEl && videoEl !== next);
  if (captureVideoChanged) {
    setStatus("检测到页面视频元素切换，重建音频捕获");
    stopCapture();
  }
  if (highlightVideo) {
    highlightVideo.removeEventListener("play", onVideoPlay);
    highlightVideo.removeEventListener("pause", onVideoPause);
    highlightVideo.removeEventListener("loadedmetadata", onVideoReady);
    highlightVideo.removeEventListener("canplay", onVideoReady);
    highlightVideo.removeEventListener("ended", onVideoEnded);
    highlightVideo.removeEventListener("timeupdate", onVideoTimelineEvent);
    highlightVideo.removeEventListener("seeked", onVideoTimelineEvent);
  }
  highlightVideo = next;
  if (replayFrameVideo !== highlightVideo) {
    replayFrameVideo = highlightVideo;
    const checkReplayFrame = () => {
      if (recording && pausedRecog && !waitingForSessionRestart) {
        resumeAfterReplayIfNeeded();
      }
      if (replayFrameVideo === highlightVideo && highlightVideo?.requestVideoFrameCallback) {
        highlightVideo.requestVideoFrameCallback(checkReplayFrame);
      }
    };
    if (highlightVideo.requestVideoFrameCallback) {
      highlightVideo.requestVideoFrameCallback(checkReplayFrame);
    }
  }
  highlightVideo.addEventListener("play", onVideoPlay);
  highlightVideo.addEventListener("pause", onVideoPause);
  highlightVideo.addEventListener("loadedmetadata", onVideoReady);
  highlightVideo.addEventListener("canplay", onVideoReady);
  highlightVideo.addEventListener("ended", onVideoEnded);
  highlightVideo.addEventListener("timeupdate", onVideoTimelineEvent);
  highlightVideo.addEventListener("seeked", onVideoTimelineEvent);
  highlightSubtitleAt(highlightVideo.currentTime || 0);
  if (!highlightVideo.paused) onVideoPlay();
}

function floatTo16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return out;
}

// Int16 PCM -> base64（chrome port 消息只支持 JSON 序列化，ArrayBuffer 会变 {}）
function i16ToB64(i16) {
  const u8 = new Uint8Array(i16.buffer);
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}

// 内置方案直连通道：worker 事件经 offscreen port 直达（不经 background broadcast）
function onLocalAsrPortMessage(data) {
  if (!data || !data.event) return;
  const ev = data.event;
  if (ev.type === "subtitle.partial" || ev.type === "subtitle.final" || ev.type === "subtitle.revise") {
    // 内置模型只在本机识别，字幕统一输出小写
    const text = ev.text ? ev.text.toLowerCase() : ev.text;
    if (!waitingForSessionRestart) renderSubtitle(text ? { ...ev, text } : ev);
  } else if (ev.type === "session.ready") {
    // #region debug-point direct-ready
    dbg("direct-ready", { waitingRestart: waitingForSessionRestart, restartBuffered: restartBuffer.length, videoTime: Number((videoEl?.currentTime || 0).toFixed(2)) });
    // #endregion
    setStatus(`内置 ASR 运行中 输入 ${ev.inputSampleRate || "?"}Hz`);
    if (recording && waitingForSessionRestart) completeRecognitionRestart();
  } else if (ev.type === "asr.gap") {
    setStatus(`内置 ASR：当前 stream 已丢弃 ${(Number(ev.droppedAudioSeconds || 0)).toFixed(1)}s 旧 PCM，继续识别`);
  } else if (ev.type === "asr.state") {
    setStatus(`内置 ASR：${ev.state}${ev.detail ? ` (${ev.detail})` : ""}`);
  } else if (ev.type === "asr.latency") {
    setStatus(`内置 ASR：音频 ${Number(ev.inputAudioSeconds || 0).toFixed(0)}s · 识别积压 ${Number(ev.transcriptBacklogMs || 0).toFixed(0)}ms`);
  } else if (ev.type === "error") {
    setStatus(`内置 ASR 错误：${ev.error || "未知"}`);
  }
}

function beginRecognitionSession() {
  freezeOpenPartials(); // 重启/重置时固化正在推理的行，不删除（防跳闪）
  // #region debug-point begin-session
  dbg("begin-session", { key: subtitleSessionKey + 1, videoTime: Number((videoEl?.currentTime ?? highlightVideo?.currentTime ?? 0).toFixed(2)), recording, waitingRestart: waitingForSessionRestart });
  // #endregion
  subtitleSessionKey += 1;
  captureOffset = null;
  sentSamples = 0;
  sessionVideoDuration = 0;
  recognizedUntil = null;
  replayBoundary = null;
  pausedRecog = false;
  if (actx && videoEl) {
    captureVideoOrigin = videoEl.currentTime;
    captureAudioOrigin = actx.currentTime;
    capturePlaybackRate = Math.max(0.25, Number(videoEl.playbackRate) || 1);
  }
}

async function startCapture(automatic = false) {
  if (recording || startingCapture) {
    if (recording) setStatus("已在录制中");
    return;
  }
  if (automatic && !autoStartEnabled) return;
  if (!automatic) autoStartEnabled = true;
  startingCapture = true;
  setStatus("正在准备音频采集…");
  const v = findBestVideo();
  if (!v) {
    startingCapture = false;
    setStatus("未找到 <video>（先播放视频）");
    return;
  }
  if (v.readyState < 2) {
    startingCapture = false;
    setStatus("视频未就绪，先点播放");
    return;
  }

  let stream;
  try {
    stream = v.captureStream ? v.captureStream() : v.mozCaptureStream();
  } catch (err) {
    startingCapture = false;
    setStatus(`无法采集视频声音（${err.name}: ${err.message}）`);
    return;
  }
  const audioTracks = stream.getAudioTracks();
  if (!audioTracks.length) {
    stream.getTracks().forEach((track) => track.stop());
    startingCapture = false;
    setStatus("视频没有可采集的音轨");
    return;
  }

  try {
    try {
      actx = new AudioContext({ sampleRate: ASR_SAMPLE_RATE });
    } catch (_error) {
      // Some browsers do not allow a 16 kHz AudioContext. The worklet still
      // performs explicit downsampling when the hardware context is 48 kHz.
      actx = new AudioContext();
    }
    await actx.audioWorklet.addModule(chrome.runtime.getURL("pcm-worklet.js"));
    setStatus("正在连接识别服务…");
    srcNode = actx.createMediaStreamSource(new MediaStream(audioTracks));
    workletNode = new AudioWorkletNode(actx, "realtime-pcm-capture");
    silentGain = actx.createGain();
    silentGain.gain.value = 0;

    // 内置方案数据面直连 offscreen（绕过 SW 的 30s 回收）；WS 方案仍走 background。
    // createDocument resolve 时 offscreen 脚本可能尚未执行，必须 ping-pong 确认
    // host.js 的 pcm-local onConnect 已就绪，否则 port 建立后无消费者、会话静默丢失。
    if (currentMode === "local") {
      setStatus("正在唤醒本地识别服务…");
      for (let attempt = 0; attempt < 10; attempt += 1) {
        try { await chrome.runtime.sendMessage({ type: "ENSURE_OFFSCREEN" }); } catch (_e) {}
        const pong = await chrome.runtime.sendMessage({ type: "OFFSCREEN_PING" }).catch(() => null);
        if (pong?.ok) break;
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    }
    port = chrome.runtime.connect({ name: currentMode === "local" ? "pcm-local" : "pcm-A" });
    port.onDisconnect.addListener(() => {
      if (recording) {
        setStatus("后台连接断开");
        stopCapture();
      }
    });
    if (currentMode === "local") {
      port.onMessage.addListener(onLocalAsrPortMessage);
    }
    port.postMessage({
      type: "SESSION_START",
      scheme: "A",
      sampleRate: ASR_SAMPLE_RATE,
      correction: currentMode === "ws",
      // A manual start is an explicit takeover request. Automatic recovery
      // must not steal another tab's active ASR connection.
      // 仅手动点击字幕刷新时强制接管。页面自动恢复继续复用原方案。
      forceNew: currentMode === "ws" && !automatic,
    });

    recording = true;
    videoEl = v;
    videoPaused = Boolean(v.paused);
    captureSilentSince = null;
    captureRestartScheduled = false;
    beginRecognitionSession();

    workletNode.port.onmessage = (event) => {
      if (!recording || !port || videoPaused || videoEl?.seeking) return;
      const payload = event.data instanceof Float32Array ? { samples: event.data } : event.data;
      const samples = payload.samples instanceof Float32Array
        ? payload.samples
        : new Float32Array(payload.samples || payload);
      // 卡顿检测：视频没有被暂停、也没有在跳转，但播放进度不再前进（缓冲中）。
      // 这期间音频图仍在运行，采集流输出的是补位静音而不是视频里的真实音频：
      // 不发送、不计入时间轴，否则字幕时间会随卡顿时长整体超前于播放进度。
      // 时间戳始终只由真实音频块累加，不用播放进度去校正（那会把处理延迟叠进时间轴）。
      const videoTime = Number(videoEl?.currentTime);
      const advancing = Number.isFinite(videoTime) && (stallVideoTime === null || videoTime > stallVideoTime + 0.005);
      if (advancing) {
        if (stallDropping) {
          dbg("stall-end", { droppedSeconds: Number((stallAudioSeconds - 0.5).toFixed(2)), videoTime: Number(videoTime.toFixed(2)) });
        }
        stallVideoTime = videoTime;
        stallAudioSeconds = 0;
        stallDropping = false;
      } else if (Number.isFinite(videoTime)) {
        stallAudioSeconds += samples.length / ASR_SAMPLE_RATE;
        // 采集链路有少量延迟：卡顿刚开始时到达的音频仍可能是卡顿前的真实声音，宽限 0.5s 后再丢弃
        if (stallAudioSeconds >= 0.5) {
          stallDropping = true;
          return;
        }
      }
      if (waitingForSessionRestart) {
        // 流重置等待期：不丢弃音频，先本地缓冲（含采集时刻），reset 完成后补发
        restartBuffer.push({
          i16: floatTo16(samples),
          sampleRate: ASR_SAMPLE_RATE,
          rate: Math.max(0.25, Number(videoEl?.playbackRate) || 1),
          wallMs: Date.now(),
        });
        if (restartBuffer.length > 150) restartBuffer.shift(); // ~15s 上限，防止服务端失联时无限增长
        return;
      }
      if (pausedRecog) return;
      let energy = 0;
      let peak = 0;
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.abs(samples[i]);
        energy += value * value;
        if (value > peak) peak = value;
      }
      const rms = samples.length ? Math.sqrt(energy / samples.length) : 0;
      const videoPlaying = Boolean(videoEl && !videoEl.paused && !videoEl.ended && videoEl.readyState >= 2);
      if (videoPlaying && !videoPaused && rms < 0.003 && peak < 0.012) {
        if (captureSilentSince === null) captureSilentSince = Date.now();
        if (Date.now() - captureSilentSince >= 12_000) {
          scheduleCaptureRestart("captureStream 静音超过 12 秒");
          return;
        }
      } else if (rms >= 0.003 || peak >= 0.012 || !videoPlaying) {
        captureSilentSince = null;
      }
      const playbackRate = Math.max(0.25, Number(videoEl?.playbackRate) || 1);
      const chunkVideoDuration = samples.length / ASR_SAMPLE_RATE * playbackRate;
      if (!Number.isFinite(captureOffset)) {
        // 优先使用 AudioWorklet 的音频时钟，避免主线程/ASR 返回延迟造成时间漂移。
        const workletStartTime = Number(payload.startTime);
        if (Number.isFinite(workletStartTime) && Number.isFinite(captureAudioOrigin) && Number.isFinite(captureVideoOrigin)) {
          captureOffset = Math.max(0, captureVideoOrigin + Math.max(0, workletStartTime - captureAudioOrigin) * capturePlaybackRate);
        } else {
          // 兼容旧 Worklet：首帧音频的起点 = 收到首个音频块时的视频时间 - 该块时长。
          captureOffset = Math.max(0, (videoEl?.currentTime || 0) - chunkVideoDuration);
        }
      }
      const i16 = floatTo16(samples);
      const frameVideoStart = captureOffset + sessionVideoDuration;
      sentSamples += i16.length;
      sessionVideoDuration += chunkVideoDuration;
      recognizedUntil = captureOffset + sessionVideoDuration;
      port.postMessage({
        type: "pcm",
        b64: i16ToB64(i16),
        n: i16.length,
        sampleRate: ASR_SAMPLE_RATE,
        videoStart: frameVideoStart,
        videoEnd: recognizedUntil,
        captureWallMs: Date.now(),
      });
    };

    srcNode.connect(workletNode);
    workletNode.connect(silentGain).connect(actx.destination);
    await actx.resume();
    captureVideoOrigin = v.currentTime;
    captureAudioOrigin = actx.currentTime;
    capturePlaybackRate = Math.max(0.25, Number(v.playbackRate) || 1);
    startingCapture = false;
    bindHighlightVideo();
    setStatus("音频采集中 PCM@" + ASR_SAMPLE_RATE + "Hz（源 " + actx.sampleRate + "Hz）· 等待首帧音频");
  } catch (error) {
    startingCapture = false;
    stopCapture();
    setStatus(`音频采集失败（${error.name || "AudioWorklet"}: ${error.message || error}）`);
  }
}

// 跳转处理：回跳到已识别区间时暂停喂数；越过旧边界后直接恢复原流。
function onSeeked() {
  if (!recording || !videoEl) return;
  if (waitingForSessionRestart) {
    // 重置等待期内再次跳转：上次跳转后缓冲的音频已不在最终时间轴上，丢弃
    restartBuffer.length = 0;
    return;
  }
  const pos = videoEl.currentTime;
  const boundary = replayBoundary ?? recognizedUntil ?? pos;
  setStatus(`视频跳转 current=${pos.toFixed(2)} boundary=${Number(boundary).toFixed(2)} recognizedUntil=${Number(recognizedUntil).toFixed(2)}`);
  if (!subtitleDomContainsTime(pos)) {
    // 从跳转点开始建立新的 80 条内存窗口，播放到窗口末尾后再切换下一组。
    void loadTranscriptWindowAt(pos);
    return;
  }
  if (pos < boundary - 0.5) {
    replayBoundary = boundary;
    pausedRecog = true;
    if (actx?.state === "running") actx.suspend();
    setStatus("回看已识别区间，暂停至 " + formatTime(boundary) + " 后恢复识别");
  } else {
    requestRecognitionRestart("跳转至 " + formatTime(pos) + "，等待 ASR 重启后继续识别");
  }
}

function resumeAfterReplayIfNeeded() {
  if (!pausedRecog || !videoEl || videoEl.seeking || !Number.isFinite(replayBoundary)) return;
  const currentTime = videoEl.currentTime;
  if (currentTime < replayBoundary) return;
  // 回看期间未向 ASR 发送任何音频，引擎状态仍停留在边界处，
  // 越界后的音频与旧流天然连续：无需重置流/重建连接，直接恢复喂数，
  // 同时保留 Moonshine 的滑动上下文（精度更好、零音频丢失）。
  setStatus(`回放到达识别边界 current=${currentTime.toFixed(2)} boundary=${replayBoundary.toFixed(2)}，继续原流识别`);
  replayBoundary = null;
  pausedRecog = false;
  captureSilentSince = null;
  if (actx?.state === "suspended" && !videoEl.paused) {
    actx.resume().catch((error) => setStatus(`恢复音频采集失败：${error.message || error}`));
  }
}

// 流重置/重连完成：重建时间轴锚点并补发缓冲音频。
// running 与 session-reset 事件可能先后到达，用 waitingForSessionRestart 保证幂等。
function completeRecognitionRestart() {
  if (!waitingForSessionRestart) return;
  beginRecognitionSession();
  flushRestartBuffer();
  waitingForSessionRestart = false;
  pausedRecog = false;
  autoScrollEnabled = true;
  panel?.querySelector(".rt-autoscroll")?.classList.remove("disabled");
  if (panel?.querySelector(".rt-autoscroll")) panel.querySelector(".rt-autoscroll").textContent = "自动滚动: 开";
  videoPaused = Boolean(videoEl?.paused);
  captureSilentSince = null;
  if (!videoPaused && actx?.state === "suspended") {
    actx.resume().catch((error) => setStatus(`恢复音频采集失败：${error.message || error}`));
  }
  setStatus("ASR 会话已就绪，继续识别");
}

// 补发流重置期间缓冲的音频：以"当前视频位置 - 缓冲总时长"为新锚点重新盖时间戳。
function flushRestartBuffer() {
  const chunks = restartBuffer.splice(0);
  if (!chunks.length || !port || !recording) return;
  let bufferedSeconds = 0;
  for (const c of chunks) bufferedSeconds += c.i16.length / c.sampleRate * c.rate;
  // 缓冲末尾 ≈ 当前播放位置，锚点 = 当前位置 - 缓冲总时长（视频秒）
  captureOffset = Math.max(0, (videoEl?.currentTime || 0) - bufferedSeconds);
  for (const c of chunks) {
    const dur = c.i16.length / c.sampleRate * c.rate;
    const frameVideoStart = captureOffset + sessionVideoDuration;
    sentSamples += c.i16.length;
    sessionVideoDuration += dur;
    recognizedUntil = captureOffset + sessionVideoDuration;
    port.postMessage({
      type: "pcm",
      b64: i16ToB64(c.i16),
      n: c.i16.length,
      sampleRate: c.sampleRate,
      videoStart: frameVideoStart,
      videoEnd: recognizedUntil,
      captureWallMs: c.wallMs,
    });
  }
  setStatus(`已补发 ${chunks.length} 块缓冲音频（${bufferedSeconds.toFixed(1)}s）`);
}

function requestRecognitionRestart(statusText) {
  if (!recording || !port || waitingForSessionRestart) return;
  setStatus(`请求重置 ASR stream: ${statusText}`);
  // #region debug-point req-restart
  dbg("req-restart", { pos: Number((videoEl?.currentTime || 0).toFixed(2)), boundary: Number((replayBoundary ?? recognizedUntil ?? 0).toFixed(2)), key: subtitleSessionKey });
  // #endregion
  waitingForSessionRestart = true;
  restartRequestedAt = Date.now();
  pausedRecog = true;
  // 不再挂起 AudioContext：重置窗口内继续采集并缓冲到 restartBuffer，
  // session-reset 后按新时间轴补发，消除音频空洞。
  freezeOpenPartials(); // 固化正在推理的行，不删除
  port.postMessage({ type: "SESSION_RESTART" });
  setStatus(statusText);
}

function onTimeupdate() {
  if (transcriptState?.replayActive) {
    tickReplaySubtitles(videoEl?.currentTime || highlightVideo?.currentTime || 0);
    return;
  }
  resumeAfterReplayIfNeeded();
}

function stopCapture() {
  if (!recording) return;
  recording = false;
  // #region debug-point stop-capture
  dbg("stop-capture", { mode: currentMode, key: subtitleSessionKey, lines: rtList?.children.length ?? 0 });
  // #endregion
  pausedRecog = false;
  if (videoEl) {
    videoEl.removeEventListener("seeked", onSeeked);
    videoEl.removeEventListener("timeupdate", onTimeupdate);
    videoEl = null;
  }
  if (port) { try { port.postMessage({ type: "SESSION_STOP" }); port.disconnect(); } catch (e) {} port = null; }
  if (workletNode) { try { workletNode.disconnect(); } catch (e) {} workletNode = null; }
  if (silentGain) { try { silentGain.disconnect(); } catch (e) {} silentGain = null; }
  if (srcNode) { try { srcNode.disconnect(); } catch (e) {} srcNode = null; }
  if (actx) { try { actx.close(); } catch (e) {} actx = null; }
  recognizedUntil = null;
  replayBoundary = null;
  videoPaused = false;
  captureOffset = null;
  captureVideoOrigin = null;
  captureAudioOrigin = null;
  capturePlaybackRate = 1;
  waitingForSessionRestart = false;
  captureSilentSince = null;
  captureRestartScheduled = false;
  restartBuffer = [];
  stallVideoTime = null;
  stallAudioSeconds = 0;
  stallDropping = false;
  freezeOpenPartials(); // 停止采集也保留正在推理的文字（记录不删）
  // 注意：不清 currentMode。采集中断（视频元素切换、后台断线等）不等于方案退出，
  // 保留激活态让 onVideoPlay 自动重建采集；方案退出由 interruptCurrentMode/stopCurrentMode 负责。
  setStatus("已停止");
}

// ---------- 消息 ----------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // popup 方案控制入口（三方案切换已迁移到扩展弹窗界面）
  if (msg.type === "ACTIVATE_MODE") {
    void activateMode(msg.mode);
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "STOP_CURRENT") {
    stopCurrentMode();
    sendResponse({ ok: true });
    return false;
  }
  if (msg.type === "GET_RT_STATE") {
    sendResponse({ mode: currentMode, recording: recording, enabled: extensionEnabled, suspended: overlaySuppressed, autoScrollEnabled: autoScrollEnabled, webButtonState });
    return false;
  }
  if (msg.type === "SET_EXTENSION_ENABLED") {
    void setExtensionEnabled(msg.enabled !== false).then(sendResponse);
    return true;
  }
  if (msg.type === "SUBTITLE") {
    // Moonshine lines arrive with real case and punctuation; worker output is
    // uppercase-only, hence lowercased.
    const line = msg.line && msg.line.source === "moonshine"
      ? msg.line
      : (msg.line && msg.line.text ? { ...msg.line, text: msg.line.text.toLowerCase() } : msg.line);
    if (!waitingForSessionRestart) renderSubtitle(line);
  } else if (msg.type === "SUBTITLE_DOC") {
    // 后台代抓网站字幕的回推结果：唤醒对应等待者
    const record = pendingSubtitleFetches.get(msg.url);
    if (record) {
      pendingSubtitleFetches.delete(msg.url);
      for (const waiter of record.waiters.splice(0)) {
        waiter({ ok: Boolean(msg.ok), body: msg.body, error: msg.error });
      }
    }
  } else if (msg.type === "ASR_STATUS") {
    // 状态行只显示用户可感知的会话状态（被占用/被接管/错误/重连/重置）。
    // worker IP、WS URL、采样率、延迟与修正队列等诊断细节只进后台日志，不再刷面板状态行。
    if (["busy", "stopped", "error", "reconnecting", "session-reset", "asr-gap"].includes(msg.state)) {
      setStatus(msg.text);
    }
    if (msg.state === "running" && recording && waitingForSessionRestart) {
      completeRecognitionRestart();
    }
    if (msg.state === "busy") {
      autoStartEnabled = false;
      if (recording) stopCapture();
      currentMode = null;
    }
    if (msg.state === "stopped") freezeOpenPartials();
    // 流重置被服务端拒绝（如同一条 WS 上重复 session.start）：等不到 session-reset，
    // 等待期内所有音频都只会进缓冲、不再送识别。改为整条采集链路重建。
    if (msg.state === "error" && recording && waitingForSessionRestart) {
      restartRecognitionFromCurrentTime("ASR 流重置失败，重建采集");
    }
    if (msg.state === "session-reset" && recording) {
      if (waitingForSessionRestart) {
        completeRecognitionRestart();
      } else {
        // 非预期重建（错误重连等）：ASR 音频秒已归零，重锚时间轴并补发缓冲；
        // 保留已定稿历史行，仅丢弃未定稿 partial。
        // #region debug-point unexpected-reset
        dbg("unexpected-reset", { key: subtitleSessionKey, videoTime: Number((videoEl?.currentTime || 0).toFixed(2)), restartBuffered: restartBuffer.length, text: msg.text });
        // #endregion
        beginRecognitionSession();
        flushRestartBuffer();
      }
    }
  } else if (msg.type === "START_A") {
    // popup 触发：按当前 storage 中的 ASR 模式（内置/WS）启动方案
    chrome.storage.local.get("asrMode").then((r) => {
      activateMode(r.asrMode === "local" ? "local" : "ws");
    });
  } else if (msg.type === "ASR_AUTOSCROLL") {
    autoScrollEnabled = msg.enabled !== false;
    const button = panel?.querySelector(".rt-autoscroll");
    if (button) {
      button.textContent = `自动滚动: ${autoScrollEnabled ? "开" : "关"}`;
      button.classList.toggle("disabled", !autoScrollEnabled);
    }
  } else if (msg.type === "STOP_A") {
    stopCurrentMode();
  } else if (msg.type === "PING_A") {
    sendResponse({ alive: true, recording: recording });
  }
  return false;
});

// SPA 页面（YouTube/B站）切换路由后 body 可能重建，悬浮窗由下方定时器确保存在。
// 字幕窗不在这里注入：先读取本地保存的状态（扩展是否关闭、字幕窗是否被关闭），再决定是否显示。
bindHighlightVideo();
window.addEventListener("pagehide", () => {
  // 页面离开时释放当前会话的纯文本字幕历史。
  void discardTranscriptSession(transcriptState, "pagehide");
}, { once: false });
// 初始化扩展开关和上次选择的方案。
chrome.storage.local.get({ rtExtensionEnabled: true, rtMode: null, rtOverlaySuspended: false }).then((saved) => {
  extensionEnabled = saved.rtExtensionEnabled !== false;
  if (!extensionEnabled) {
    overlaySuppressed = true;
    if (floatingBall) floatingBall.remove();
    floatingBall = null;
    return;
  }
  // 上次在别的页面关闭过字幕窗：这里也不自动弹出
  if (saved.rtOverlaySuspended) {
    overlaySuppressed = true;
    return;
  }
  injectOverlay();
  // 页面加载自动恢复：automatic=true，不 forceNew——busy 时提示被占用，
  // 空闲时才建 WS；强制接管只留给手动刷新按钮/方案按钮。
  if (saved.rtMode && !currentMode) activateMode(saved.rtMode, true);
}).catch(() => {});
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  // 在某个页面关闭字幕窗后，其他已打开的页面也一并关闭。
  // 反过来（重新打开）不同步：识别会话同一时间只能有一个页面使用，
  // 其他页面若跟着自动开始识别会抢占当前页面的会话，需要各自点悬浮球再打开。
  if (changes.rtOverlaySuspended?.newValue === true && extensionEnabled && !overlaySuppressed) {
    suspendRealtimeFromFloatingBall("float-ball-stop", false);
  }
  if (!changes.rtExtensionEnabled) return;
  const enabled = changes.rtExtensionEnabled.newValue !== false;
  if (enabled === extensionEnabled) return;
  void setExtensionEnabled(enabled, false);
});
setInterval(() => {
  ensureFloatingBall();
  if (!overlaySuppressed && !document.getElementById(ROOT_ID)) injectOverlay();
  bindHighlightVideo();
  if (recording && pausedRecog && !waitingForSessionRestart) {
    resumeAfterReplayIfNeeded();
  }
  // 自愈：方案激活且视频在播但采集中断（如 offscreen/port 被系统清理），
  // 2s 内自动重建采集，不需要用户手动干预
  if (isAsrMode(currentMode) && autoStartEnabled && !recording && !startingCapture
      && highlightVideo && !highlightVideo.paused) {
    startCapture(true);
  }
  // 流重置请求长时间没有任何回应：不能永远停在等待期（期间音频不会送识别）
  if (recording && waitingForSessionRestart && Date.now() - restartRequestedAt > 8000) {
    restartRecognitionFromCurrentTime("ASR 流重置超时，重建采集");
  }
  if (location.href !== webLastHref) onSpaNavigate(); // B站/通用 SPA 路由变化
  // 兜底：实时对话面板不在显示（关闭/隐藏/被移除）时，会话绝不允许在后台运行。
  // 不管哪条路径漏掉了停止逻辑，都在这里统一终止：
  // stopTalkSession -> session.stop -> background 关 WS -> 服务端关 Qwen WS。
  if ((talkPort || talkStream || talkAudioContext) && (!talkPanel || talkPanel.hidden)) {
    void stopTalkSession("panel_hidden", "实时对话面板已关闭");
  }
}, 2000);
// 方案2：应用层心跳。MV3 service worker 空闲约 30s 会被浏览器回收，
// 回看/暂停期间上行 PCM 与下行字幕事件都会停止，必须由页面主动发消息保活，
// 否则 SW 被杀会连带断开 port 与 WebSocket。
setInterval(() => {
  if (recording && port) {
    try { port.postMessage({ type: "keepalive" }); } catch (_e) {}
  }
}, 10000);
setInterval(() => {
  if (highlightVideo) highlightSubtitleAt(highlightVideo.currentTime || 0);
  if (recording && videoEl === highlightVideo) onTimeupdate();
  tickWebSubtitles();
}, 250);
