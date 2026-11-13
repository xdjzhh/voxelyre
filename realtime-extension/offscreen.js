// 方案B：offscreen 陪播（不拉全量）—— PCM16 直出版
// 原理：webRequest 抓到直链后，offscreen <audio> 以正常播放方式加载
//      （浏览器按需拉流，与真实观看一致）-> AudioContext 采集该元素
//      -> PCM16 经 port 发后台 -> 后台 WS 直连 ASR
// 注意：静音陪播、1.0x 速率；绝不做后台 Range 全量下载

let actx = null, srcNode = null, procNode = null, port = null;
let playing = false;
let targetTabId = null;

function log(msg) {
  chrome.runtime.sendMessage({ type: "B_LOG", msg: msg, tabId: targetTabId });
}

function floatTo16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 32768 : s * 32767;
  }
  return out;
}

// Int16 PCM -> base64（chrome port 消息只支持 JSON 序列化）
function i16ToB64(i16) {
  const u8 = new Uint8Array(i16.buffer);
  let s = "";
  const CH = 0x8000;
  for (let i = 0; i < u8.length; i += CH) {
    s += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
  }
  return btoa(s);
}

// 维持 offscreen 存活：真实音频活动（静音 oscillator）使 AUDIO_PLAYBACK reason 成立。
// 没有它 Chrome 会在 SW 被回收时连带关闭 offscreen（reason 失效即清理），
// 导致内置方案每 ~30s 静默死亡。
try {
  const keepAliveCtx = new AudioContext();
  const keepAliveOsc = keepAliveCtx.createOscillator();
  const keepAliveGain = keepAliveCtx.createGain();
  keepAliveGain.gain.value = 0; // 静音输出，仅产生活跃音频图
  keepAliveOsc.connect(keepAliveGain).connect(keepAliveCtx.destination);
  keepAliveOsc.start();
} catch (_e) {}

// 注意：必须同步返回 false。async listener 返回 Promise 会干扰
// chrome.runtime.sendMessage 的响应通道（其他消息的 sendResponse 被丢弃）。
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "OFFSCREEN_PING") {
    // 就绪握手：证明本文档脚本（含 host.js 的 pcm-local onConnect）已执行，
    // 消除 createDocument resolve 与脚本执行之间的竞态
    sendResponse({ ok: true });
  } else if (msg.type === "B_PLAY") void startB(msg.url, msg.tabId);
  else if (msg.type === "B_STOP") stopB();
  return false;
});

async function startB(url, tabId) {
  if (playing) { log("已在陪播中，忽略新 URL"); return; }
  targetTabId = Number.isInteger(tabId) ? tabId : null;
  const audio = document.getElementById("player");
  audio.src = url;
  audio.muted = true;           // 静音陪播，用户无感
  audio.playbackRate = 1.0;     // 正常速率（风控视角=正常观看）

  try {
    await audio.play();
  } catch (err) {
    log("offscreen 播放失败: " + err.message);
    return;
  }
  playing = true;
  log("开始陪播（静音, 1.0x）: " + url.slice(0, 80) + "...");

  // 对陪播元素本身采集 PCM（offscreen 文档无跨页 taint 问题）
  const stream = audio.captureStream();
  const audioTracks = stream.getAudioTracks();
  if (!audioTracks.length) { log("陪播流无音轨"); return; }

  try {
    actx = new AudioContext({ sampleRate: 16000 });
  } catch (e) {
    actx = new AudioContext();
    log("AudioContext 降级采样率 " + actx.sampleRate);
  }
  srcNode = actx.createMediaStreamSource(new MediaStream(audioTracks));
  procNode = actx.createScriptProcessor(4096, 1, 1);
  procNode.onaudioprocess = (e) => {
    if (!playing || !port) return;
    const i16 = floatTo16(e.inputBuffer.getChannelData(0));
    port.postMessage({ type: "pcm", b64: i16ToB64(i16), n: i16.length });
  };
  srcNode.connect(procNode);
  procNode.connect(actx.destination);

  port = chrome.runtime.connect({ name: "pcm-B" });
  port.postMessage({ type: "SESSION_START", scheme: "B", sampleRate: actx.sampleRate });
  log("方案B开始：PCM16@" + actx.sampleRate + "Hz 直推 ASR");

  audio.onended = () => { log("陪播结束（视频播完）"); stopB(); };
}

function stopB() {
  if (!playing) return;
  playing = false;
  if (port) { try { port.postMessage({ type: "SESSION_STOP" }); port.disconnect(); } catch (e) {} port = null; }
  if (procNode) { try { procNode.disconnect(); } catch (e) {} procNode = null; }
  if (srcNode) { try { srcNode.disconnect(); } catch (e) {} srcNode = null; }
  if (actx) { try { actx.close(); } catch (e) {} actx = null; }
  const audio = document.getElementById("player");
  audio.pause(); audio.src = "";
  log("方案B停止");
  targetTabId = null;
}
