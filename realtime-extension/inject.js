// MAIN world 注入脚本（参照沉浸式翻译 inject.js 的思路，只做"劫持获取"，不做翻译/塞回响应）：
// - 钩 XMLHttpRequest / window.fetch，捕获播放器自己发出的字幕请求 URL
//   （YouTube timedtext、B站 aisubtitle.hdslb.com/bfs、通用 .vtt/.srt、路径含 subtitles 的地址）
// - 很多网站（如 TED）不直接请求字幕文件，而是先取一份 JSON（接口返回或页面内嵌），里面有字幕地址：
//   这里会扫描文本类响应和页面内嵌脚本，把其中的字幕地址也报给 content script
// - YouTube 额外提供主动探测：从 ytInitialPlayerResponse / movie_player.getPlayerResponse()
//   读取 captionTracks，即使用户没开站内 CC 也能拿到字幕轨道
// - 与 content script（ISOLATED world）通过 window.postMessage 桥接
(() => {
  const SOURCE = "rt-subtitle-inject";

  if (window.__rtSubtitleInjected) return;
  window.__rtSubtitleInjected = true;

  const origFetch = window.fetch;
  const isM3u8 = (url) => /\.m3u8(\?|$)/i.test(url);
  // 字幕 URL 识别规则（前两项与沉浸式翻译 subtitleUrlRegExp 同源，后面是通用扩展）
  const SUBTITLE_URL_RE = /timedtext|aisubtitle\.hdslb\.com\/bfs|\.vtt(\?|$)|\.srt(\?|$)|\/subtitles?\/|\.m3u8(\?|$)/i;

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

  function announce(url) {
    seen.add(url);
    if (seen.size > 32) {
      // 防止 SPA 长时间驻留后无限增长；保留最新的
      const it = seen.values().next();
      seen.delete(it.value);
    }
    window.postMessage({ source: SOURCE, type: "rt-subtitle-found", url }, "*");
  }

  // 主播放列表（视频的 m3u8）不一定带字幕：取回来看一眼，只有列出字幕轨道才上报
  async function checkPlaylist(url) {
    seen.add(url);
    try {
      const response = await origFetch.call(window, url);
      const text = await response.text();
      if (/^#EXTM3U/.test(text.trim()) && /#EXT-X-MEDIA:[^\n]*TYPE=SUBTITLES/.test(text)) announce(url);
    } catch (_e) {}
  }

  // fromPlayer=true 表示是播放器自己发出的请求（经 fetch/XHR 钩子捕获）。
  // 播放器会反复请求同一个字幕文件（如字幕语言 A→B→A 切回 A 时），这类请求每次都要上报，
  // content script 据此换回对应语言的字幕；页面数据里扫到的地址只上报一次。
  function reportSubtitleUrl(rawUrl, fromPlayer = false) {
    const url = normalizeUrl(rawUrl);
    if (!url) return;
    if (!fromPlayer && seen.has(url)) return;
    // TED 走专门的字幕探测（见 getTedCaptionTracks）。播放器自己请求字幕文件时（用户选了某个语言）
    // 仍然上报该文件地址，content script 会优先使用它。
    if (SITE === "ted" && !/\.vtt(\?|$)|\/subtitles?\//i.test(url)) return;
    if (isM3u8(url) && !/\/subtitles?\//i.test(url)) {
      if (!seen.has(url)) void checkPlaylist(url);
      return;
    }
    announce(url);
  }

  // ---------- 从文本里找字幕地址 ----------
  // 绝对地址或 / 开头的地址，以 .vtt / .srt 结尾，或路径里有 subtitles
  const SUBTITLE_LINK_RE = /(?:https?:)?\/\/[^\s"'\\<>)]*?(?:\.vtt|\.srt|\/subtitles?\/)[^\s"'\\<>)]*|(?<![\w:/])\/[^\s"'\\<>)]*?\/subtitles?\/[^\s"'\\<>)]*/gi;
  const TEXT_LIKE_RE = /json|text|vtt|mpegurl|javascript|xml/i;
  const SCAN_LIMIT = 4_000_000;

  // 播放器的数据接口（如 TED 的 metadata.json）：字幕地址写在它返回的内容里
  const METADATA_URL_RE = /https?:\/\/[^\s"'\\<>)]*metadata\.json[^\s"'\\<>)]*/gi;
  const metadataSeen = new Set();

  async function loadMetadata(url) {
    if (metadataSeen.has(url)) return;
    metadataSeen.add(url);
    try {
      const response = await origFetch.call(window, url);
      scanSubtitleLinks(await response.text());
    } catch (_e) {}
  }

  function scanSubtitleLinks(text) {
    // TED 的全部语言都写在同一个数据接口里，逐条上报会让扩展并发加载多种语言、最终留下哪一种不确定；
    // TED 统一经 getTedCaptionTracks 返回完整轨道列表，由 content script 选定一条
    if (SITE === "ted") return;
    if (!text) return;
    const source = String(text).slice(0, SCAN_LIMIT);
    for (const match of source.matchAll(SUBTITLE_LINK_RE)) reportSubtitleUrl(match[0]);
    for (const match of source.matchAll(METADATA_URL_RE)) void loadMetadata(match[0]);
  }

  // 页面内嵌的数据（如 TED 的播放器数据）不是通过接口请求的，直接读内嵌脚本
  function scanPageScripts() {
    try {
      document.querySelectorAll("script:not([src])").forEach((node) => scanSubtitleLinks(node.textContent));
    } catch (_e) {}
  }
  document.addEventListener("DOMContentLoaded", scanPageScripts, { once: true });

  // ---------- 钩 XHR ----------
  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    try {
      if (typeof url === "string" && SUBTITLE_URL_RE.test(url)) {
        reportSubtitleUrl(url, true);
      }
    } catch (_e) {}
    return origOpen.call(this, method, url, ...rest);
  };

  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    try {
      this.addEventListener("load", () => {
        try {
          if (this.status !== 200 || (this.responseType && this.responseType !== "text")) return;
          if (!TEXT_LIKE_RE.test(this.getResponseHeader("content-type") || "")) return;
          scanSubtitleLinks(this.responseText);
        } catch (_e) {}
      });
    } catch (_e) {}
    return origSend.call(this, ...args);
  };

  // ---------- 钩 fetch ----------
  if (typeof origFetch === "function") {
    window.fetch = function (input, init) {
      try {
        const url = typeof input === "string" ? input : (input && input.url) || null;
        if (url && SUBTITLE_URL_RE.test(url)) reportSubtitleUrl(url, true);
      } catch (_e) {}
      return origFetch.call(this, input, init).then((response) => {
        try {
          if (response.ok && TEXT_LIKE_RE.test(response.headers.get("content-type") || "")) {
            response.clone().text().then(scanSubtitleLinks).catch(() => {});
          }
        } catch (_e) {}
        return response;
      });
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
    // 播放器里当前选中的字幕轨道（用户在网站上选的语言）
    let selected = null;
    try {
      const player = document.getElementById("movie_player");
      selected = typeof player?.getOption === "function" ? player.getOption("captions", "track") : null;
    } catch (_e) {}
    return tracks.map((t) => ({
      baseUrl: t.baseUrl,
      lang: t.languageCode || "",
      name:
        t.name?.simpleText ||
        (Array.isArray(t.name?.runs) && t.name.runs[0]?.text) ||
        t.languageCode ||
        "",
      kind: t.kind || "", // "asr" = 自动生成
      selected: Boolean(selected) && selected.languageCode === t.languageCode && (selected.kind || "") === (t.kind || ""),
    }));
  }

  function getSite() {
    if (/(^|\.)youtube\.com$/.test(location.hostname)) return "youtube";
    if (/(^|\.)bilibili\.com$/.test(location.hostname)) return "bilibili";
    if (/(^|\.)ted\.com$/.test(location.hostname)) return "ted";
    return "unknown";
  }
  const SITE = getSite();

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
      tracks: tracks.map((track) => ({ lang: track.lang, name: track.name, kind: track.kind, baseUrl: track.baseUrl, selected: track.selected })),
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

  let tedTracksCache = null;
  async function getTedCaptionTracks() {
    if (tedTracksCache) return tedTracksCache;
    const page = document.getElementById("__NEXT_DATA__");
    const metadataUrl = (page?.textContent || "").match(/https:\/\/hls\.ted\.com\/[^"\\\s]*metadata\.json[^"\\\s]*/);
    const tracks = [];
    if (metadataUrl) {
      try {
        const metadata = await (await origFetch.call(window, metadataUrl[0])).json();
        for (const item of Array.isArray(metadata.subtitles) ? metadata.subtitles : []) {
          if (!item?.webvtt) continue;
          tracks.push({ baseUrl: item.webvtt, lang: item.code || "", name: item.name || item.code || "", kind: "" });
        }
      } catch (_e) {
        return tracks; // 本次失败不缓存，下次探测重试
      }
    }
    tedTracksCache = tracks;
    return tracks;
  }
  if (SITE === "ted") document.addEventListener("DOMContentLoaded", () => { void getTedCaptionTracks(); }, { once: true });

  // TED 播放器把每种语言登记为 <video> 的文本轨道（language 与数据接口的 code 一致），
  // 网站当前显示的语言就是 mode 为 showing（或 hidden，由播放器自绘字幕）的那条轨道。
  function getTedChosenLanguage() {
    try {
      let hidden = null;
      let hiddenCount = 0;
      for (const video of document.querySelectorAll("video")) {
        const tracks = video.textTracks || [];
        for (const track of tracks) {
          if (track.kind !== "subtitles" || !track.language) continue;
          if (track.mode === "showing") return String(track.language).toLowerCase();
          if (track.mode === "hidden") { hidden = String(track.language).toLowerCase(); hiddenCount += 1; }
        }
      }
      return hiddenCount === 1 ? hidden : null;
    } catch (_e) {
      return null;
    }
  }

  // 在网站上切换字幕语言时，把扩展使用的字幕文件换成对应语言。
  // 优先看播放器当前显示的文本轨道；菜单里的选中项（单选项带 aria-checked="true"，
  // 文字与数据接口返回的语言名称按结尾匹配）作为兜底。
  let tedAnnouncedUrl = null;
  let tedSyncTimer = null;
  function syncTedSubtitleChoice() {
    if (tedTracksCache === null) return;
    let track = null;
    const lang = getTedChosenLanguage();
    if (lang) track = tedTracksCache.find((item) => String(item.lang || "").toLowerCase() === lang) || null;
    if (!track) {
      // 页面上可能有多个对话框（如 Cookie 横幅），只在文字能对上语言名称的单选项里找
      const checkedText = [...document.querySelectorAll('[role="dialog"] [role="radio"][aria-checked="true"]')]
        .map((radio) => (radio.textContent || "").trim().toLowerCase())
        .find((text) => text && !/disable/.test(text) && tedTracksCache.some((item) => text.endsWith(String(item.name).toLowerCase())));
      if (checkedText) track = tedTracksCache.find((item) => checkedText.endsWith(String(item.name).toLowerCase())) || null;
    }
    const url = track?.baseUrl ? normalizeUrl(track.baseUrl) : null;
    if (!url || url === tedAnnouncedUrl) return;
    tedAnnouncedUrl = url;
    announce(url);
  }
  if (SITE === "ted") {
    const root = document.documentElement || document;
    // 文本轨道的 mode 变化不会触发 MutationObserver，所以在每次页面变动后再补查一次
    new MutationObserver(() => {
      syncTedSubtitleChoice();
      if (tedSyncTimer) return;
      tedSyncTimer = setTimeout(() => { tedSyncTimer = null; syncTedSubtitleChoice(); }, 400);
    }).observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["aria-checked"] });
  }

  // ---------- 桥接：响应 content script 的探测请求 ----------
  window.addEventListener("message", (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== "rt-subtitle-content" || !data.type) return;

    if (data.type === "rt-subtitle-probe") {
      // YouTube：读取播放器内部的字幕轨道；TED：读取播放器数据接口。
      // B站和其他网站依赖播放器自己请求字幕被钩子捕获。
      const requestId = data.requestId || null;
      const reply = (tracks) => window.postMessage(
        { source: SOURCE, type: "rt-subtitle-tracks", tracks, requestId },
        "*"
      );
      if (SITE === "ted") {
        getTedCaptionTracks().then(reply);
        return;
      }
      // 其他网站：再扫一遍页面内嵌数据（content script 可能晚于页面数据加载才注入）
      scanPageScripts();
      reply(SITE === "youtube" ? getYouTubeCaptionTracks() : []);
    } else if (data.type === "rt-subtitle-fetch") {
      // 以网页自己的身份取字幕文件：后台没有该域名的访问授权时由 content script 请求这里代取。
      // 用的是网页原本的 fetch，权限与播放器自己请求完全相同。
      const requestId = data.requestId || null;
      const url = String(data.url || "");
      const reply = (payload) => window.postMessage({ source: SOURCE, type: "rt-subtitle-fetch-result", requestId, ...payload }, "*");
      if (!/^https?:\/\//i.test(url)) { reply({ ok: false, error: "invalid url" }); return; }
      origFetch.call(window, url)
        .then((response) => {
          if (!response.ok) throw new Error(`HTTP ${response.status}`);
          return response.text();
        })
        .then((body) => reply({ ok: true, body }))
        .catch((error) => reply({ ok: false, error: error.message || String(error) }));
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
