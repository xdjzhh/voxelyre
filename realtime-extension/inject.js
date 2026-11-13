// MAIN world 注入脚本（参照沉浸式翻译 inject.js 的思路，只做"劫持获取"，不做翻译/塞回响应）：
// - 钩 XMLHttpRequest.prototype.open / window.fetch，捕获播放器自己发出的字幕请求 URL
//   （YouTube timedtext、B站 aisubtitle.hdslb.com/bfs、通用 .vtt/.srt）
// - YouTube 额外提供主动探测：从 ytInitialPlayerResponse / movie_player.getPlayerResponse()
//   读取 captionTracks，即使用户没开站内 CC 也能拿到字幕轨道
// - 与 content script（ISOLATED world）通过 window.postMessage 桥接
(() => {
  const SOURCE = "rt-subtitle-inject";

  if (window.__rtSubtitleInjected) return;
  window.__rtSubtitleInjected = true;

  // 字幕 URL 识别规则（与沉浸式翻译 subtitleUrlRegExp 同源，按我们支持的平台收敛）
  const SUBTITLE_URL_RE = /timedtext|aisubtitle\.hdslb\.com\/bfs|\.vtt(\?|$)|\.srt(\?|$)/;

  const seen = new Set();

  function normalizeUrl(url) {
    if (!url) return null;
    try {
      let u = String(url);
      if (u.startsWith("//")) u = location.protocol + u;
      else if (u.startsWith("/")) u = location.protocol + "//" + location.host + u;
      return new URL(u).toString();
    } catch (_e) {
      return null;
    }
  }

  function reportSubtitleUrl(rawUrl) {
    const url = normalizeUrl(rawUrl);
    if (!url || seen.has(url)) return;
    seen.add(url);
    if (seen.size > 32) {
      // 防止 SPA 长时间驻留后无限增长；保留最新的
      const it = seen.values().next();
      seen.delete(it.value);
    }
    window.postMessage({ source: SOURCE, type: "rt-subtitle-found", url }, "*");
  }

  // ---------- 钩 XHR ----------
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      if (typeof url === "string" && SUBTITLE_URL_RE.test(url)) {
        reportSubtitleUrl(url);
      }
    } catch (_e) {}
    return origOpen.call(this, method, url, ...rest);
  };

  // ---------- 钩 fetch ----------
  const origFetch = window.fetch;
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      try {
        const url = typeof input === "string" ? input : (input && input.url) || null;
        if (url && SUBTITLE_URL_RE.test(url)) reportSubtitleUrl(url);
      } catch (_e) {}
      return origFetch.call(this, input, init);
    };
  }

  // ---------- YouTube captionTracks 主动探测 ----------
  function getYouTubeCaptionTracks() {
    let playerResponse = null;
    try {
      const player = document.getElementById("movie_player");
      if (player && typeof player.getPlayerResponse === "function") {
        playerResponse = player.getPlayerResponse();
      }
    } catch (_e) {}
    if (!playerResponse || !playerResponse.captions) {
      playerResponse = window.ytInitialPlayerResponse || null;
    }
    const tracks =
      playerResponse?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
    if (!Array.isArray(tracks) || !tracks.length) return [];
    return tracks.map((t) => ({
      baseUrl: t.baseUrl,
      lang: t.languageCode || "",
      name:
        t.name?.simpleText ||
        (Array.isArray(t.name?.runs) && t.name.runs[0]?.text) ||
        t.languageCode ||
        "",
      kind: t.kind || "", // "asr" = 自动生成
    }));
  }

  // ---------- 桥接：响应 content script 的探测请求 ----------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "rt-subtitle-content" || !data.type) return;

    if (data.type === "rt-subtitle-probe") {
      // 只在 YouTube 上有主动探测能力；B站依赖播放器自己请求 AI 字幕被钩子捕获
      const tracks = /(^|\.)youtube\.com$/.test(location.hostname)
        ? getYouTubeCaptionTracks()
        : [];
      window.postMessage(
        { source: SOURCE, type: "rt-subtitle-tracks", tracks, requestId: data.requestId || null },
        "*"
      );
    }
  });
})();
