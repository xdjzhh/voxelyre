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

  function getSite() {
    if (/(^|\.)youtube\.com$/.test(location.hostname)) return "youtube";
    if (/(^|\.)bilibili\.com$/.test(location.hostname)) return "bilibili";
    return "unknown";
  }

  function findSubtitleButton(site = getSite()) {
    if (site === "youtube") {
      return document.querySelector(
        ".html5-video-player .ytp-subtitles-button, #movie_player .ytp-subtitles-button"
      );
    }
    if (site === "bilibili") {
      return document.querySelector(".bpx-player-ctrl-subtitle");
    }
    return null;
  }

  function isUsableButton(button) {
    if (!button) return false;
    const style = window.getComputedStyle(button);
    return style.display !== "none" && style.visibility !== "hidden" &&
      !button.disabled && button.getAttribute("aria-disabled") !== "true";
  }

  function getButtonEnabled(button) {
    if (!button) return null;
    const pressed = button.getAttribute("aria-pressed");
    if (pressed != null) return pressed === "true";
    const stateText = `${button.className || ""} ${button.getAttribute("aria-label") || ""} ${button.getAttribute("title") || ""}`;
    if (/(active|selected|enabled|open|关闭字幕|隐藏字幕|hide captions)/i.test(stateText)) return true;
    if (/(disabled|off|开启字幕|显示字幕|show captions)/i.test(stateText)) return false;
    return null;
  }

  function getSubtitleButtonState() {
    const site = getSite();
    const button = findSubtitleButton(site);
    const tracks = site === "youtube" ? getYouTubeCaptionTracks() : [];
    const languages = [...new Set(tracks.map((track) => track.lang).filter(Boolean))];
    const usableTracks = tracks.filter((track) => !(track.kind === "asr" && /^zh(?:-|$)/i.test(track.lang || "")));
    return {
      site,
      available: isUsableButton(button),
      enabled: getButtonEnabled(button),
      trackCount: tracks.length,
      usableTrackCount: usableTracks.length,
      languages,
      tracks: tracks.map((track) => ({ lang: track.lang, name: track.name, kind: track.kind })),
    };
  }

  let lastButtonState = "";
  let buttonObserver = null;
  let buttonAttributeObserver = null;
  let buttonReportTimer = null;

  function reportSubtitleButtonState() {
    const state = getSubtitleButtonState();
    const serialized = JSON.stringify(state);
    if (serialized === lastButtonState) return;
    lastButtonState = serialized;
    window.postMessage({ source: SOURCE, type: "rt-subtitle-button-state", state }, "*");
  }

  function scheduleSubtitleButtonStateReport() {
    if (buttonReportTimer) return;
    buttonReportTimer = setTimeout(() => {
      buttonReportTimer = null;
      const button = findSubtitleButton();
      buttonAttributeObserver?.disconnect();
      if (button) {
        buttonAttributeObserver = new MutationObserver(reportSubtitleButtonState);
        buttonAttributeObserver.observe(button, {
          attributes: true,
          attributeFilter: ["class", "style", "disabled", "aria-disabled", "aria-pressed", "aria-label", "title"],
        });
      }
      reportSubtitleButtonState();
    }, 80);
  }

  function startSubtitleButtonWatcher() {
    if (buttonObserver) return;
    const root = document.documentElement || document;
    buttonObserver = new MutationObserver(scheduleSubtitleButtonStateReport);
    buttonObserver.observe(root, { childList: true, subtree: true });
    scheduleSubtitleButtonStateReport();
  }

  function enableYouTubeSubtitle() {
    const state = getSubtitleButtonState();
    if (state.site !== "youtube") return { ok: false, reason: "not-youtube", state };
    if (!state.trackCount) return { ok: false, reason: "no-caption-track", state };
    if (!state.usableTrackCount) return { ok: false, reason: "only-chinese-ai", state };
    const button = findSubtitleButton("youtube");
    if (!isUsableButton(button)) return { ok: false, reason: "button-unavailable", state };
    if (state.enabled === true) return { ok: true, clicked: false, state };
    button.click();
    scheduleSubtitleButtonStateReport();
    return { ok: true, clicked: true, state };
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
    } else if (data.type === "rt-subtitle-button-state") {
      window.postMessage(
        { source: SOURCE, type: "rt-subtitle-button-state", state: getSubtitleButtonState() },
        "*"
      );
    } else if (data.type === "rt-subtitle-enable-youtube") {
      const result = enableYouTubeSubtitle();
      window.postMessage(
        { source: SOURCE, type: "rt-subtitle-enable-result", result, requestId: data.requestId || null },
        "*"
      );
    }
  });

  startSubtitleButtonWatcher();
})();
