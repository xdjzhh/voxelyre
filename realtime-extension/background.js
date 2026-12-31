// MV3 后台 service worker：
importScripts("gateway-config.js");

// 后台不再承载字幕 ASR 数据面：TinyASR 由 content 直连 offscreen 里的识别 Worker。
// 这里只保留口语练习（realtime talk）、账号认证、收藏、查词与网站字幕代抓等职责。

importScripts("favorites-sync.js");

const DEFAULT_REALTIME_TALK_WS = globalThis.VOXELYRE_REALTIME_TALK_WS;
const DICT_API_BASE = globalThis.VOXELYRE_DICT_API;
const DICTVOICE_URL = globalThis.VOXELYRE_DICTVOICE_URL;

// ---------- 账号认证 ----------
// 登录地址和 API 基地址来自 gateway-config.js 的环境开关（VOXELYRE_ENV），与网关同源。
const AUTH_LOGIN_URL = `${globalThis.VOXELYRE_AUTH_ORIGIN}/login`;
const AUTH_API_BASE = globalThis.VOXELYRE_AUTH_ORIGIN;
const AUTH_REFRESH_PATH = "/api/auth/refresh";
const AUTH_TOKEN_PATH = "/api/auth/token";
const AUTH_STORAGE_KEY = "realtimeAuthState";
const AUTH_PAGE_HOST = `${globalThis.VOXELYRE_AUTH_ORIGIN}/*`;
const AUTH_REFRESH_INTERVAL_MS = 8 * 60 * 1000;
// 弹窗每 1.5 秒拉一次状态，向服务端核对登录态最多 10 秒一次
const AUTH_VERIFY_INTERVAL_MS = 10 * 1000;
// 等待中的 PKCE 登录：challenge -> verifier，页面拿到 code 后按 challenge 找回 verifier；1 小时没用掉就清
const PKCE_STORAGE_KEY = "pkce_login_sessions";
const PKCE_SESSION_TTL_MS = 60 * 60 * 1000;
let authRefreshPromise = null;
let authVerifiedAt = 0;
let authSubmitChain = Promise.resolve();

function normalizeAuthState(value) {
  const source = value?.state && typeof value.state === "object" ? value.state : value;
  if (!source || typeof source !== "object") return null;
  const token = String(source.token || source.accessToken || "").trim();
  const refreshToken = String(source.refreshToken || "").trim();
  // The auth service may provide a login-session identifier. Keep it
  // separate from the realtime server's generated sessionId.
  const authSessionId = String(source.authSessionId || source.sessionId || source.loginSessionId || "").trim();
  if (!token && !refreshToken) return null;
  return {
    token,
    refreshToken,
    authSessionId,
    user: source.user && typeof source.user === "object" ? source.user : null,
    deviceId: String(source.deviceId || "").trim(),
    updatedAt: Number(source.updatedAt || 0) || 0,
    refreshedAt: Number(source.refreshedAt || 0) || 0,
  };
}

function publicAuthState(state) {
  const user = state?.user && typeof state.user === "object" ? state.user : null;
  return {
    loggedIn: Boolean(state?.token || state?.refreshToken),
    user: user ? {
      id: user.id ?? null,
      username: user.username || user.email || "",
      displayName: user.displayName || user.nickname || user.username || user.email || "",
      email: user.email || "",
      tier: user.tier || "free",
      vipExpiresAt: user.vipExpiresAt || null,
      quotas: user.quotas && typeof user.quotas === "object" ? user.quotas : null,
    } : null,
    refreshedAt: Number(state?.refreshedAt || 0) || 0,
  };
}

// 账号信息里会变的部分（昵称、邮箱、套餐、到期时间、额度）：/me 回来后与本地比对，没变就不写 storage
function accountFingerprint(user) {
  if (!user || typeof user !== "object") return "";
  return JSON.stringify([user.displayName, user.email, user.tier, user.vipExpiresAt, user.quotas]);
}

async function readAuthState() {
  const result = await chrome.storage.local.get(AUTH_STORAGE_KEY);
  return normalizeAuthState(result[AUTH_STORAGE_KEY]) || null;
}

// /asr/ /realtime/ /languageResource/ 经 nginx auth_request 校验登录态：
// fetch 用 Authorization 头；WebSocket 加不了头，用 ?access_token= 传（鉴权服务从 X-Original-URI 里取）。
// 受保护请求前确保拿到了登录态。登录态只来自登录页推送的一次性授权码（PKCE，见下方）：
// 推送由页面在登录后 / 带着登录态加载时主动发起，扩展不向页面索要；本地没有时本次请求按未登录处理
async function currentAuthState() {
  const state = await readAuthState();
  return state?.token ? state : null;
}

async function authBearerHeader() {
  const state = await currentAuthState();
  return state?.token ? { Authorization: `Bearer ${state.token}` } : {};
}

async function withAccessToken(url) {
  const state = await currentAuthState();
  if (!state?.token) return url;
  return `${url}${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(state.token)}`;
}

async function writeAuthState(next) {
  const normalized = normalizeAuthState(next);
  if (!normalized) return null;
  const state = {
    ...normalized,
    updatedAt: Date.now(),
    refreshedAt: Number(next.refreshedAt || 0) || Date.now(),
  };
  await chrome.storage.local.set({ [AUTH_STORAGE_KEY]: state });
  return state;
}

async function clearAuthState(reason = "clear") {
  await chrome.storage.local.remove(AUTH_STORAGE_KEY);
  addLog(`账号状态已清理: ${reason}`);
}

// ---------- 扩展登录：PKCE（与沉浸式翻译的浏览器扩展同一套流程） ----------
// 页面不把令牌交给扩展，只推送一次性授权码：
//   页面 --VOX_AUTH_GET_CHALLENGE--> 扩展生成 verifier，返回 challenge = base64url(SHA-256(verifier))
//   页面带自己的访问令牌调 POST /api/auth/pkce/authorize {challenge}，拿到 60 秒有效的 code
//   页面 --VOX_AUTH_SUBMIT_CODE {challenge, code}--> 扩展调 POST /api/auth/token {code, verifier}
//   服务端校验后给扩展签发独立会话（同用户、同设备），此后扩展只用自己的令牌（Authorization 头）。
//   刚登录/注册时，页面再 --VOX_AUTH_OPEN_OPTIONS--> 扩展打开设置页的“个人中心”并关掉登录页标签。
// 页面退出时服务端按设备把扩展会话一起吊销；页面也会经 VOX_AUTH_LOGOUT 通知扩展清掉本地状态。

function base64Url(bytes) {
  let text = "";
  for (const byte of bytes) text += String.fromCharCode(byte);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function readPkceSessions() {
  const result = await chrome.storage.local.get(PKCE_STORAGE_KEY);
  return result[PKCE_STORAGE_KEY] && typeof result[PKCE_STORAGE_KEY] === "object" ? result[PKCE_STORAGE_KEY] : {};
}

async function createPkceChallenge() {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const challenge = base64Url(digest);
  const sessions = await readPkceSessions();
  const now = Date.now();
  for (const key of Object.keys(sessions)) {
    if (!sessions[key] || now - sessions[key].createdAt > PKCE_SESSION_TTL_MS) delete sessions[key];
  }
  sessions[challenge] = { verifier, createdAt: now };
  await chrome.storage.local.set({ [PKCE_STORAGE_KEY]: sessions });
  return { challenge, expiresIn: 60 };
}

async function takePkceVerifier(challenge) {
  const sessions = await readPkceSessions();
  const item = sessions[challenge];
  delete sessions[challenge];
  await chrome.storage.local.set({ [PKCE_STORAGE_KEY]: sessions });
  if (!item || Date.now() - item.createdAt > PKCE_SESSION_TTL_MS) return null;
  return item.verifier;
}

// 用页面推送的一次性 code 兑换扩展自己的会话。多个页面同时推送时按顺序处理，避免乱序覆盖
async function exchangeCodeForSession(challenge, code) {
  const run = authSubmitChain.then(async () => {
    const verifier = await takePkceVerifier(challenge);
    if (!verifier) throw Object.assign(new Error("unknown or expired challenge"), { code: "unknown_challenge" });
    const response = await fetch(`${AUTH_API_BASE}${AUTH_TOKEN_PATH}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, verifier }),
    });
    if (!response.ok) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { code: `http_${response.status}`, status: response.status });
    }
    const payload = await response.json();
    const exchanged = normalizeAuthState({
      token: payload.token,
      refreshToken: payload.refreshToken,
      user: payload.user,
      deviceId: payload.deviceId,
      authSessionId: payload.authSessionId || payload.sessionId || payload.loginSessionId,
    });
    if (!exchanged?.token) throw new Error("token response missing token");
    await writeAuthState(exchanged);
    addLog(`账号登录状态已同步（扩展独立会话）${exchanged.user?.username ? `: ${exchanged.user.username}` : ""}`);
    return publicAuthState(exchanged);
  });
  // 链上任何一次失败都不影响之后的提交
  authSubmitChain = run.catch(() => {});
  return run;
}

async function refreshAuthState(force = false) {
  if (authRefreshPromise) return authRefreshPromise;
  const current = await readAuthState();
  if (!current?.refreshToken) return current;
  if (!force && current.refreshedAt && Date.now() - current.refreshedAt < AUTH_REFRESH_INTERVAL_MS) return current;
  authRefreshPromise = (async () => {
    try {
      // 会话的 device_id 以登录/兑换时为准，服务端不再按请求体改写
      const response = await fetch(`${AUTH_API_BASE}${AUTH_REFRESH_PATH}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      });
      if (response.status === 401 || response.status === 403) {
        await clearAuthState(`refresh-${response.status}`);
        return null;
      }
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      const next = normalizeAuthState({
        token: payload.token,
        refreshToken: payload.refreshToken || current.refreshToken,
        user: payload.user || current.user,
        deviceId: payload.deviceId || current.deviceId,
        authSessionId: payload.authSessionId || payload.sessionId || payload.loginSessionId || current.authSessionId,
      });
      if (!next) throw new Error("refresh response missing token");
      return await writeAuthState({ ...next, refreshedAt: Date.now() });
    } catch (error) {
      addLog(`账号 token 刷新失败: ${error.message || error}`);
      return current;
    } finally {
      authRefreshPromise = null;
    }
  })();
  return authRefreshPromise;
}

// 向服务端核对一次登录态：登录页点退出会调 /api/auth/logout 吊销会话并清掉页面 localStorage，
// 但登录页标签关掉后扩展读不到页面，只能问服务端。/api/auth/me 同时检查会话是否已吊销、账号是否被停用。
// 401 时先强制刷新一次（排除访问令牌过期），刷新也被拒才判定为已退出；403（停用）直接清理。
async function verifyAuthWithServer(state) {
  if (!state?.token || Date.now() - authVerifiedAt < AUTH_VERIFY_INTERVAL_MS) return state;
  authVerifiedAt = Date.now();
  let res;
  try {
    res = await fetch(`${AUTH_API_BASE}/api/auth/me`, { headers: { Authorization: `Bearer ${state.token}` } });
  } catch (_error) {
    return state; // 网络不通时沿用缓存，不下结论
  }
  if (res.status === 401) {
    const refreshed = await refreshAuthState(true);
    if (refreshed) return refreshed;
  }
  if (res.status === 401 || res.status === 403) {
    await clearAuthState(`verify-${res.status}`);
    return null;
  }
  // 200：顺带把服务端最新的账号信息（套餐、额度）写回本地，设置页“个人中心”据此显示；有变化才写，避免触发无谓的 storage 事件。
  // refreshedAt 原样保留，这次核对不算一次令牌刷新。
  if (res.status === 200) {
    let data = null;
    try { data = await res.json(); } catch (_error) { data = null; }
    const remote = data?.user;
    if (remote && typeof remote === "object" && accountFingerprint(remote) !== accountFingerprint(state.user)) {
      return writeAuthState({ ...state, user: { ...state.user, ...remote }, refreshedAt: state.refreshedAt });
    }
  }
  return state;
}

// 设置页点退出：先让服务端吊销本浏览器（同设备）的全部会话——网页端 + 扩展，再清本地状态；服务端不通时本地照清
async function logoutAuthState() {
  const state = await readAuthState();
  if (state?.token || state?.refreshToken) {
    try {
      await fetch(`${AUTH_API_BASE}/api/auth/logout`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}) },
        body: JSON.stringify({ refreshToken: state.refreshToken }),
        signal: AbortSignal.timeout(5000),
      });
    } catch (_error) {
      // 网络不通：服务端会话到期后自然失效
    }
  }
  await clearAuthState("logout");
}

// 打开设置页并定位到某张卡片：已有设置页标签就切过去（只改 hash，页面监听 hashchange 切卡片，不重载），否则新开一个
async function openOptionsPanel(panelId) {
  const optionsUrl = chrome.runtime.getURL("options.html");
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find((tab) => (tab.url || "").split("#")[0] === optionsUrl);
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { url: `${optionsUrl}#${panelId}`, active: true });
    if (existing.windowId != null) await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
    return;
  }
  await chrome.tabs.create({ url: `${optionsUrl}#${panelId}` });
}

async function getAuthStateForPopup() {
  const state = (await refreshAuthState(false)) || (await readAuthState());
  // /me 只在后台核对：popup 先按本地令牌立即返回，不等这次网络往返（service worker 被唤醒时几乎总要重新建连，一次要几百毫秒到几秒）；
  // 核对结果（刷新成功 / 401、403 后清理）写入 storage，由 popup 的下一次轮询带出。
  void verifyAuthWithServer(state);
  return publicAuthState(state);
}

async function openAuthLoginTab() {
  const tabs = await chrome.tabs.query({ url: [AUTH_PAGE_HOST] });
  const existing = tabs.find((tab) => /\/login(?:[/?#]|$)/i.test(tab.url || ""));
  if (existing?.id) {
    await chrome.tabs.update(existing.id, { active: true });
    return existing.id;
  }
  const tab = await chrome.tabs.create({ url: AUTH_LOGIN_URL });
  return tab?.id ?? null;
}

let logs = [];
let autoScrollEnabled = true;

// realtime-talk 使用与 ASR 相同的后台连接所有权模型。
let realtimeTalkWs = null;
let realtimeTalkActivePort = null;
let realtimeTalkActiveTabId = null;
let realtimeTalkSessionId = null;
let realtimeTalkReady = false;
let realtimeTalkExpectedClose = false;
let realtimeTalkOpChain = Promise.resolve();
// 诊断计数：转发的 PCM 帧数，以及是否已打印过丢帧原因
let realtimeTalkPcmForwarded = 0;
let realtimeTalkPcmDropLogged = false;

function serializeRealtimeTalkOp(task) {
  const run = realtimeTalkOpChain.then(task, task);
  realtimeTalkOpChain = run.then(() => {}, () => {});
  return run;
}

function sendRealtimeTalkPort(port, message) {
  try { port?.postMessage(message); } catch (_error) {}
}

async function closeRealtimeTalkWs(reason = "client_stop") {
  const socket = realtimeTalkWs;
  if (!socket) {
    realtimeTalkSessionId = null;
    realtimeTalkReady = false;
    return;
  }
  realtimeTalkExpectedClose = true;
  realtimeTalkReady = false;
  const waitForClose = new Promise((resolve) => {
    let settled = false;
    const finish = () => { if (!settled) { settled = true; resolve(); } };
    const timer = setTimeout(finish, 2000);
    socket.addEventListener("close", () => { clearTimeout(timer); finish(); }, { once: true });
  });
  try {
    if (socket.readyState === WebSocket.OPEN) {
      try { socket.send(JSON.stringify({ type: "session.stop", reason })); } catch (_error) {}
    }
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      try { socket.close(1000, String(reason).slice(0, 120)); } catch (_error) {}
    }
  } finally {
    await waitForClose;
    if (realtimeTalkWs === socket) {
      realtimeTalkWs = null;
      realtimeTalkSessionId = null;
      realtimeTalkExpectedClose = false;
    }
  }
}

async function ensureRealtimeTalkWs(startMessage) {
  if (realtimeTalkWs && (realtimeTalkWs.readyState === WebSocket.OPEN || realtimeTalkWs.readyState === WebSocket.CONNECTING)) return;
  const socket = new WebSocket(await withAccessToken(DEFAULT_REALTIME_TALK_WS));
  realtimeTalkWs = socket;
  realtimeTalkReady = false;
  realtimeTalkExpectedClose = false;
  realtimeTalkPcmForwarded = 0;
  realtimeTalkPcmDropLogged = false;
  socket.binaryType = "arraybuffer";
  socket.onopen = () => {
    if (realtimeTalkWs !== socket) return;
    sendRealtimeTalkPort(realtimeTalkActivePort, { type: "realtime-talk.transport", state: "connected" });
    socket.send(JSON.stringify({
      ...startMessage,
      type: "session.start",
      forceNew: undefined,
    }));
  };
  socket.onmessage = ({ data }) => {
    if (realtimeTalkWs !== socket || typeof data !== "string") return;
    let event;
    try { event = JSON.parse(data); } catch (_error) { return; }
    if (event.type === "session.accepted") realtimeTalkSessionId = event.realtimeSessionId || event.sessionId || null;
    if (event.type === "session.ready") realtimeTalkReady = true;
    sendRealtimeTalkPort(realtimeTalkActivePort, { type: "realtime-talk.event", event });
  };
  socket.onerror = () => {
    if (realtimeTalkWs !== socket) return;
    sendRealtimeTalkPort(realtimeTalkActivePort, { type: "realtime-talk.closed", reason: "connect_error" });
  };
  socket.onclose = (event) => {
    if (realtimeTalkWs !== socket) return;
    const expected = realtimeTalkExpectedClose;
    realtimeTalkWs = null;
    realtimeTalkSessionId = null;
    realtimeTalkReady = false;
    realtimeTalkExpectedClose = false;
    sendRealtimeTalkPort(realtimeTalkActivePort, {
      type: "realtime-talk.closed",
      code: event.code,
      expected,
    });
  };
}

async function handleRealtimeTalkPortMessage(port, message) {
  if (!message || !message.type) return;
  if (message.type === "session.start") {
    await serializeRealtimeTalkOp(async () => {
      const forceNew = message.forceNew === true;
      const oldPort = realtimeTalkActivePort;
      if (forceNew && (realtimeTalkWs || oldPort)) {
        sendRealtimeTalkPort(oldPort, { type: "realtime-talk.replaced", sessionId: realtimeTalkSessionId });
        realtimeTalkActivePort = null;
        realtimeTalkActiveTabId = null;
        await closeRealtimeTalkWs("force-new");
      } else if (oldPort && oldPort !== port) {
        sendRealtimeTalkPort(port, { type: "realtime-talk.busy", activeTabId: realtimeTalkActiveTabId, sessionId: realtimeTalkSessionId });
        return;
      }
      realtimeTalkActivePort = port;
      realtimeTalkActiveTabId = port.sender?.tab?.id ?? null;
      await ensureRealtimeTalkWs({ ...message, forceNew: undefined });
    });
    return;
  }
  if (message.type === "pcm") {
    // 诊断日志走同一条 WS 送到中继（中继会打印 client.log），每类只打一次，避免刷屏
    const diag = (text) => {
      try { realtimeTalkWs?.readyState === WebSocket.OPEN && realtimeTalkWs.send(JSON.stringify({ type: "client.log", message: `[Voxelyre][bg] ${text}` })); } catch (_error) {}
    };
    if (port !== realtimeTalkActivePort) { if (!realtimeTalkPcmDropLogged) { realtimeTalkPcmDropLogged = true; diag("pcm dropped: port is not the active talk port"); } return; }
    if (!realtimeTalkReady) { if (!realtimeTalkPcmDropLogged) { realtimeTalkPcmDropLogged = true; diag("pcm dropped: session.ready not received yet"); } return; }
    if (!realtimeTalkWs || realtimeTalkWs.readyState !== WebSocket.OPEN) { if (!realtimeTalkPcmDropLogged) { realtimeTalkPcmDropLogged = true; diag("pcm dropped: talk WebSocket is not open"); } return; }
    if (typeof message.b64 !== "string") { if (!realtimeTalkPcmDropLogged) { realtimeTalkPcmDropLogged = true; diag(`pcm dropped: payload is ${Object.prototype.toString.call(message.b64)}`); } return; }
    const frame = b64ToBuf(message.b64);
    realtimeTalkPcmForwarded += 1;
    if (realtimeTalkPcmForwarded === 1 || realtimeTalkPcmForwarded === 200) diag(`pcm forwarded #${realtimeTalkPcmForwarded} bytes=${frame.byteLength}`);
    realtimeTalkWs.send(frame);
    return;
  }
  if (message.type === "client.log") {
    if (port === realtimeTalkActivePort && realtimeTalkWs?.readyState === WebSocket.OPEN) realtimeTalkWs.send(JSON.stringify(message));
    return;
  }
  // 陪伴Max：用户开口时附上的最近字幕。只在当前活动端口的会话就绪后转发，仍走同一条 WS（一个用户一条连接）
  if (message.type === "subtitle.context") {
    if (port === realtimeTalkActivePort && realtimeTalkReady && realtimeTalkWs?.readyState === WebSocket.OPEN) realtimeTalkWs.send(JSON.stringify(message));
    return;
  }
  if (message.type === "session.stop" && port === realtimeTalkActivePort) {
    await serializeRealtimeTalkOp(async () => {
      realtimeTalkActivePort = null;
      realtimeTalkActiveTabId = null;
      await closeRealtimeTalkWs(message.reason || "client_stop");
    });
  }
}

function handleRealtimeTalkPortDisconnect(port) {
  if (realtimeTalkActivePort !== port) return;
  void serializeRealtimeTalkOp(async () => {
    if (realtimeTalkActivePort !== port) return;
    realtimeTalkActivePort = null;
    realtimeTalkActiveTabId = null;
    await closeRealtimeTalkWs("port-disconnect");
  });
}

function addLog(message) {
  const t = new Date().toTimeString().slice(0, 8);
  const line = `[EXT ${t}] ${message}`;
  logs.push(line);
  if (logs.length > 200) logs.shift();
}

function sendToTab(tabId, message) {
  if (!Number.isInteger(tabId)) return;
  chrome.tabs.sendMessage(tabId, message, () => {
    void chrome.runtime.lastError;
  });
}

function b64ToBuf(base64) {
  const value = atob(base64);
  const bytes = new Uint8Array(value.length);
  for (let i = 0; i < value.length; i += 1) bytes[i] = value.charCodeAt(i);
  return bytes.buffer;
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name === "realtime-talk") {
    port.onMessage.addListener((message) => {
      handleRealtimeTalkPortMessage(port, message).catch((error) => {
        sendRealtimeTalkPort(port, { type: "realtime-talk.closed", reason: error.message || String(error) });
      });
    });
    port.onDisconnect.addListener(() => handleRealtimeTalkPortDisconnect(port));
    return;
  }
});

// ---------- offscreen 文档（TinyASR 识别 Worker 运行在这里，由 content 经 ENSURE_OFFSCREEN 唤醒） ----------
let offscreenCreation;

async function ensureOffscreen() {
  if (!offscreenCreation) {
    offscreenCreation = createOffscreen().finally(() => { offscreenCreation = null; });
  }
  return offscreenCreation;
}

async function createOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [chrome.runtime.getURL("offscreen.html")],
  });
  if (contexts.length) return;
  await chrome.offscreen.createDocument({
    url: "offscreen.html",
    // BLOBS：worker 确实在处理 PCM ArrayBuffer（真实理由，无活跃性校验）；
    // AUDIO_PLAYBACK 由 offscreen 内静音 oscillator 维持真实性
    reasons: ["BLOBS", "AUDIO_PLAYBACK"],
    justification: "处理音频 PCM 二进制数据并运行本地流式识别 Worker（TinyASR 数据面）",
  });
}

// ---------- 生效网站（设置页“生效网站”里用户自己添加的网站） ----------
// 内置网站写在 manifest 的 content_scripts 里；用户添加的网站在这里动态注册同样的脚本。
const CUSTOM_SITES_KEY = "rtCustomSites";
const CUSTOM_SCRIPT_PREFIX = "voxelyre-custom-";

function customContentScripts(pattern) {
  // 脚本 id 只允许字母、数字、下划线和连字符
  const base = CUSTOM_SCRIPT_PREFIX + pattern.replace(/[^a-zA-Z0-9_-]/g, "-");
  return [
    { id: `${base}-page`, matches: [pattern], js: ["word-card.js", "content.js"], css: ["overlay.css", "word-card.css"], runAt: "document_idle" },
    { id: `${base}-main`, matches: [pattern], js: ["inject.js"], runAt: "document_start", world: "MAIN" },
  ];
}

// 让已注册的脚本与保存的网站列表保持一致（扩展重新加载后动态注册会被清空，所以启动时也要调用）
async function syncCustomSiteScripts() {
  const { [CUSTOM_SITES_KEY]: stored = [] } = await chrome.storage.local.get(CUSTOM_SITES_KEY);
  // 已成为内置网站的条目（例如先手动添加、后来被写进 manifest）不再重复注册，避免脚本注入两次
  const BUILTIN_ROOTS = ["youtube.com", "bilibili.com", "douyin.com", "ted.com"];
  const isBuiltin = (site) => BUILTIN_ROOTS.some((root) => site.host === root || String(site.host || "").endsWith(`.${root}`));
  const sites = (Array.isArray(stored) ? stored : []).filter((site) => typeof site?.pattern === "string" && !isBuiltin(site));
  const wanted = new Map(sites.flatMap((site) => customContentScripts(site.pattern)).map((script) => [script.id, script]));
  const registered = await chrome.scripting.getRegisteredContentScripts();
  // 脚本清单有变（如文件改名）时一并重注册：id 相同但 js/css/matches 不一致的旧注册也要清掉
  const sameShape = (script, existing) => JSON.stringify([script.js, script.css, script.matches])
    === JSON.stringify([existing.js, existing.css, existing.matches]);
  const stale = registered.filter((script) => {
    if (!script.id.startsWith(CUSTOM_SCRIPT_PREFIX)) return false;
    const wantedScript = wanted.get(script.id);
    return !wantedScript || !sameShape(wantedScript, script);
  }).map((script) => script.id);
  if (stale.length) await chrome.scripting.unregisterContentScripts({ ids: stale });
  const missing = [...wanted.values()].filter((script) => !registered.some((item) => item.id === script.id && sameShape(script, item)));
  if (missing.length) await chrome.scripting.registerContentScripts(missing);
}

// 已打开的页面不会自动获得新注册的脚本，这里手动补注入一次
async function injectOpenTabs(pattern) {
  const tabs = await chrome.tabs.query({ url: [pattern] }).catch(() => []);
  for (const tab of tabs) {
    if (!Number.isInteger(tab.id)) continue;
    const target = { tabId: tab.id };
    const [probe] = await chrome.scripting.executeScript({ target, func: () => window.__voxelyreContentLoaded === true }).catch(() => []);
    if (probe?.result) continue;
    await chrome.scripting.insertCSS({ target, files: ["overlay.css", "word-card.css"] }).catch(() => {});
    await chrome.scripting.executeScript({ target, files: ["inject.js"], world: "MAIN" }).catch(() => {});
    await chrome.scripting.executeScript({ target, files: ["word-card.js", "content.js"] }).catch(() => {});
  }
}

// 设置页已取得（或不再需要）该网站的访问授权后通知这里：更新列表、同步注册脚本
async function applyCustomSites(message) {
  const { [CUSTOM_SITES_KEY]: stored = [] } = await chrome.storage.local.get(CUSTOM_SITES_KEY);
  let sites = (Array.isArray(stored) ? stored : []).filter((site) => typeof site?.pattern === "string");
  if (message.type === "SITES_ADD") {
    if (!sites.some((site) => site.pattern === message.pattern)) {
      sites = [...sites, { pattern: message.pattern, host: message.host }];
    }
  } else {
    sites = sites.filter((site) => site.pattern !== message.pattern);
  }
  await chrome.storage.local.set({ [CUSTOM_SITES_KEY]: sites });
  await syncCustomSiteScripts();
  if (message.type === "SITES_ADD") await injectOpenTabs(message.pattern);
  else {
    // 授权是按 http / https 分别授予的，撤销时也分开列出
    const host = message.pattern.replace(/^\*:\/\//, "").replace(/\/\*$/, "");
    await chrome.permissions.remove({ origins: [`http://${host}/*`, `https://${host}/*`] }).catch(() => {});
  }
}

chrome.runtime.onInstalled.addListener(() => { syncCustomSiteScripts().catch(() => {}); });
chrome.runtime.onStartup.addListener(() => { syncCustomSiteScripts().catch(() => {}); });

// ---------- popup / content 消息 ----------
// 统一查词：优先无需 Key 的免费网页词典，由扩展后台直连（每个用户用各自的 IP，
// 不经过我们的服务器，也没有服务器 IP 被集体封禁的风险）；未命中时用后端的
// Hunyuan-MT-7B 翻译补充（模型由后端的 ai-chains.json 配置，Key 只在后端），
// 最后回退到后端的 ECDICT 词库。
const YOUDAO_JSONAPI = "https://dict.youdao.com/jsonapi_s?doctype=json&jsonversion=4&q=";
const BAIDU_SUG = "https://fanyi.baidu.com/sug?kw=";
// 有道考试标签 → ECDICT tag 编码（与 word-card.js 的 EXAM_TAG_LABELS 对齐）
const EXAM_TAG_CODES = { "初中": "zk", "高中": "gk", "CET4": "cet4", "CET6": "cet6", "考研": "ky", "TOEFL": "toefl", "IELTS": "ielts", "GRE": "gre" };

async function fetchJson(url, timeout = 4000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function stripHtml(value) {
  return typeof value === "string"
    ? value.replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&nbsp;/g, " ").trim()
    : "";
}

// 有道 jsonapi：单词和短语都支持。只有带 ec.word（权威词典条目）才算命中。
function parseYoudao(root, q) {
  const word = root?.ec?.word;
  // 查不到的长句/片段，有道会返回一个随机的无关条目（return-phrase 是对象或缺失）。
  // 只有 return-phrase 是字符串且与查询一致（忽略大小写）才是真正的词条命中。
  const phrase = word?.["return-phrase"];
  if (typeof phrase !== "string" || phrase.toLowerCase() !== q.toLowerCase()) return null;
  const translations = [];
  const examples = [];
  const seen = new Set();
  const addExample = (en, zh) => {
    en = stripHtml(en);
    if (!en || seen.has(en)) return;
    seen.add(en);
    examples.push({ en, zh: stripHtml(zh) });
  };
  for (const tr of word.trs || []) {
    const tran = stripHtml(tr?.tran);
    if (!tran) continue;
    translations.push(tr.pos ? `${tr.pos} ${tran}` : tran);
    for (const sentence of tr.sentence || []) addExample(sentence.en, sentence.zh);
  }
  for (const pair of root.blng_sents_part?.["sentence-pair"] || []) addExample(pair.sentence, pair["sentence-translation"]);
  const forms = (word.wfs || [])
    .map((item) => item?.wf)
    .filter((form) => form?.value)
    .map((form) => `${form.name || ""} ${form.value}`.trim());
  const phrases = (root.phrs?.phrs || [])
    .filter((phrase) => phrase?.headword)
    .slice(0, 6)
    .map((phrase) => ({ word: phrase.headword, translation: phrase.translation || "" }));
  const tag = (root.ec?.exam_type || []).map((name) => EXAM_TAG_CODES[name] || name).join(" ");
  return {
    word: word["return-phrase"] || q,
    phonetic: word.usphone || word.ukphone || "",
    usphone: word.usphone || "",
    ukphone: word.ukphone || "",
    translation: translations,
    definition: [],
    exchanges: [],
    forms,
    phrases,
    examples: examples.slice(0, 3),
    tag,
  };
}

// 百度联想：只有速译（"打破僵局; 破冰"），仅当第一项与查询完全一致时采用。
function parseBaidu(root, q) {
  if (root?.errno !== 0 || !Array.isArray(root.data)) return null;
  const hit = root.data.find((item) => item.k?.toLowerCase() === q.toLowerCase());
  if (!hit?.v) return null;
  return { word: q, translation: hit.v.split(/\s*;\s*/).filter(Boolean), definition: [], exchanges: [] };
}

const FREE_DICT_SOURCES = [
  { source: "youdao", url: (q) => YOUDAO_JSONAPI + encodeURIComponent(q), parse: parseYoudao },
  { source: "baidu", url: (q) => BAIDU_SUG + encodeURIComponent(q), parse: parseBaidu },
];

// 多选时传入的是整个短语或短句，一次请求只查这一个文本。
async function queryDictionary(text, to) {
  const q = text.trim();
  if (!q) return { ok: true, found: false, data: null };
  const tried = [];
  for (const { source, url, parse } of FREE_DICT_SOURCES) {
    tried.push(source);
    try {
      const data = parse(await fetchJson(url(q)), q);
      if (data) return { ok: true, found: true, data: { ...data, source, tried } };
    } catch (_error) {
      // 该接口不可用，尝试下一个
    }
  }
  // 补充：后端的 Hunyuan-MT-7B 翻译（模型由后端 ai-chains.json 配置）。
  // 只给译文，命中就直接采用；不可用再回退 ECDICT。
  tried.push("ai");
  try {
    // to 为目标语言的英文名（如 English）；不传时后端默认翻译成简体中文
    const target = String(to || "").trim();
    const res = await fetch(`${DICT_API_BASE}/ai/translate?q=${encodeURIComponent(q)}${target ? `&to=${encodeURIComponent(target)}` : ""}`, {
      headers: await authBearerHeader(),
      signal: AbortSignal.timeout(20000),
    });
    const body = await res.json();
    const translation = typeof body?.data === "string" ? body.data.trim() : "";
    if (res.ok && body?.code === 200 && translation) {
      return {
        ok: true,
        found: true,
        data: { word: q, translation: [translation], definition: [], exchanges: [], source: "ai", model: body.model, tried },
        tried,
      };
    }
  } catch (_error) {
    // 接口不可用，回退 ECDICT
  }
  tried.push("ecdict");
  try {
    const res = await fetch(`${DICT_API_BASE}/dict/word?q=${encodeURIComponent(q)}`, { headers: await authBearerHeader() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    return { ok: true, found: Boolean(body?.data), data: body?.data ? { ...body.data, source: "ecdict", tried } : null, tried };
  } catch (error) {
    return { ok: false, found: false, data: null, error: error.message || String(error), tried };
  }
}

// 读音：优先有道 dictvoice（type=2 美音），但只有词典收录的单词和短语才有音频；
// 其余短语/句子有道返回 500，改用百度翻译的朗读接口。取回 MP3 以 base64 返回给 content 播放。
const BAIDU_TTS = "https://fanyi.baidu.com/gettts";
const BAIDU_TTS_LANGS = { Chinese: "zh", Japanese: "jp", Korean: "kor", English: "en" };

async function fetchPronunciation(text, lang) {
  const q = text.trim();
  if (!q) return { ok: false, error: "empty text" };
  const urls = [
    `${DICTVOICE_URL}?audio=${encodeURIComponent(q)}&type=2`,
    `${BAIDU_TTS}?lan=${BAIDU_TTS_LANGS[lang] || "en"}&text=${encodeURIComponent(q)}&spd=3&source=web`,
  ];
  let lastError = new Error("no audio source");
  for (const url of urls) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const bytes = new Uint8Array(await res.arrayBuffer());
      if (!bytes.length) throw new Error("empty audio");
      let binary = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
      }
      return { ok: true, mime: res.headers.get("content-type") || "audio/mpeg", data: btoa(binary) };
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

// AI 解释：文本和上下文交给自己的后端，由后端调用模型。Key 只在后端环境变量里。
async function explainWithAi({ text, context, from, to }) {
  const q = String(text || "").trim();
  if (!q) return { ok: false, error: "empty text" };
  try {
    const res = await fetch(`${DICT_API_BASE}/ai/explain`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authBearerHeader()) },
      body: JSON.stringify({ text: q, context: String(context || ""), from, to }),
      signal: AbortSignal.timeout(60000),
    });
    const body = await res.json();
    if (!res.ok || body?.code !== 200) return { ok: false, error: body?.message || `HTTP ${res.status}` };
    return { ok: true, data: body.data };
  } catch (error) {
    return { ok: false, error: error.message || String(error) };
  }
}

// 收藏变化时把最新列表写入用户在设置页选定的文件；未选文件或未授权时 write 内部会直接返回
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !changes[globalThis.VoxelyreFileSync.FAVORITES_KEY]) return;
  globalThis.VoxelyreFileSync.write().catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || !message.type) return false;

  // 视频页悬浮窗的“设置”按钮：打开设置页的“字幕识别”卡片
  if (message.type === "OPEN_EXTENSION_OPTIONS") {
    openOptionsPanel("section-asr")
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AUTH_OPEN_LOGIN") {
    openAuthLoginTab()
      .then((tabId) => sendResponse({ ok: true, tabId }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "GET_AUTH_STATE") {
    getAuthStateForPopup()
      .then((state) => sendResponse(state))
      .catch((error) => sendResponse({ loggedIn: false, user: null, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AUTH_REFRESH") {
    refreshAuthState(true)
      .then(async (state) => sendResponse({ ok: Boolean(state), ...publicAuthState(state || await readAuthState()) }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "AUTH_LOGOUT") {
    logoutAuthState()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  // 登录页刚登录/注册并同步成功后发来：打开设置页“个人中心”，然后把发消息的登录页标签关掉
  if (message.type === "VOX_AUTH_OPEN_OPTIONS") {
    openOptionsPanel("section-account")
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }))
      .finally(() => {
        const tabId = sender.tab?.id;
        if (tabId != null) chrome.tabs.remove(tabId).catch(() => {});
      });
    return true;
  }

  // 登录页经 auth-content.js 转发过来的账号消息（见上方 PKCE 流程说明）
  // 页面先问扩展当前登录的是谁：同一个用户就不必再推送授权码（避免每次打开页面都换一个新会话）
  if (message.type === "VOX_AUTH_GET_USER") {
    readAuthState()
      .then((state) => sendResponse(publicAuthState(state)))
      .catch((error) => sendResponse({ loggedIn: false, user: null, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "VOX_AUTH_GET_CHALLENGE") {
    createPkceChallenge()
      .then((credential) => sendResponse(credential))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "VOX_AUTH_SUBMIT_CODE") {
    exchangeCodeForSession(String(message.challenge || ""), String(message.code || ""))
      .then((state) => sendResponse({ ok: true, ...state }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error), code: error.code || "" }));
    return true;
  }

  if (message.type === "VOX_AUTH_LOGOUT") {
    clearAuthState("page-logout")
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "A_LOG") {
    addLog(message.msg || "");
    return false;
  }

  if (message.type === "SITES_ADD" || message.type === "SITES_REMOVE") {
    applyCustomSites(message)
      .then((result) => sendResponse({ ok: true, ...result }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "START_A" || message.type === "STOP_A") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (tab?.id) sendToTab(tab.id, { type: message.type });
    });
    return false;
  }

  if (message.type === "FETCH_SUBTITLE") {
    // 劫持到的原网站字幕 URL：由后台代抓整份字幕文档（aisubtitle.hdslb.com 等跨域资源）。
    // 不走 sendResponse（多上下文 listener 会干扰响应通道），改用 tabs.sendMessage 回推。
    const url = String(message.url || "");
    const tabId = Number.isInteger(sender.tab?.id) ? sender.tab.id : null;
    if (!/^https?:\/\//.test(url)) {
      if (tabId !== null) sendToTab(tabId, { type: "SUBTITLE_DOC", url, ok: false, body: "", error: "invalid url" });
      return false;
    }
    addLog(`代抓网站字幕: ${url.slice(0, 100)}${url.length > 100 ? "…" : ""}`);
    const reply = (payload) => {
      const msg = { type: "SUBTITLE_DOC", url, ...payload };
      if (tabId !== null) sendToTab(tabId, msg);
      else chrome.runtime.sendMessage(msg, () => { void chrome.runtime.lastError; });
    };
    fetch(url, { credentials: "include" })
      .then(async (res) => {
        if (!res.ok) {
          reply({ ok: false, body: "", error: `HTTP ${res.status}` });
          return;
        }
        const body = await res.text();
        reply({ ok: true, body, error: "" });
      })
      .catch((error) => {
        reply({ ok: false, body: "", error: error.message || String(error) });
      });
    return false;
  }

  if (message.type === "QUERY_WORD") {
    queryDictionary(String(message.q || ""), String(message.to || ""))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, found: false, data: null, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "EXPLAIN_AI") {
    explainWithAi(message)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "FETCH_PRONUNCIATION") {
    fetchPronunciation(String(message.text || ""), String(message.lang || ""))
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "GET_AUTH_TOKEN") {
    // 语言包装包请求要带登录令牌，而令牌只能由后台读取；仅回应自家 offscreen 文档，不暴露给 content/页面
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) { sendResponse({ token: "" }); return false; }
    currentAuthState()
      .then((state) => sendResponse({ token: state?.token || "" }))
      .catch(() => sendResponse({ token: "" }));
    return true;
  }

  if (message.type === "ENSURE_OFFSCREEN") {
    // TinyASR 数据面直连 offscreen 前置条件：offscreen 只能由 SW 创建
    ensureOffscreen()
      .then(() => sendResponse({ ok: true }))
      .catch((error) => sendResponse({ ok: false, error: error.message || String(error) }));
    return true;
  }

  if (message.type === "GET_STATUS") {
    // 字幕 ASR 已迁到 offscreen 直连（不经后台），这里只回报日志与口语练习状态
    sendResponse({
      logs: logs.slice(-40),
      autoScrollEnabled,
      realtimeTalkActiveTabId,
      realtimeTalkSessionId,
    });
    return true;
  }

  if (message.type === "SET_AUTOSCROLL") {
    autoScrollEnabled = message.enabled !== false;
    // 转发给当前活动标签页的 content script（悬浮窗自动滚动按钮状态同步）
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      if (tab?.id) sendToTab(tab.id, { type: "ASR_AUTOSCROLL", enabled: autoScrollEnabled });
    });
    return false;
  }

  if (message.type === "CLEAR_ALL") {
    logs = [];
    addLog("统计已清空");
    return false;
  }

  return false;
});

addLog("后台就绪");
