// offscreen 文档：运行 TinyASR 本地识别 Worker（local-asr/host.js）

// 维持 offscreen 存活：真实音频活动（静音 oscillator）使 AUDIO_PLAYBACK reason 成立。
// 没有它 Chrome 会在 SW 被回收时连带关闭 offscreen（reason 失效即清理），
// 导致 TinyASR 每 ~30s 静默死亡。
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
  }
  return false;
});
