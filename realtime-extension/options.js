const $ = (id) => document.getElementById(id);
const fileSync = globalThis.VoxelyreFileSync;
// 内置网站（写在 manifest 里，固定生效、不可移除）；用户自己添加的网站在“生效网站”面板里管理
const FIXED_SITES = [
  { name: "YouTube", host: "www.youtube.com" },
  { name: "哔哩哔哩", host: "www.bilibili.com" },
  { name: "抖音", host: "www.douyin.com" },
  { name: "TED", host: "www.ted.com" },
];
const FIXED_SITE_ROOTS = ["youtube.com", "bilibili.com", "douyin.com", "ted.com"];
const CUSTOM_SITES_KEY = "rtCustomSites";
// 切换字幕来源时需要通知的已打开页面：内置网站 + 用户添加的网站
let siteTabUrls = FIXED_SITES.map((site) => `https://${site.host}/*`);
const favoriteKey = (text) => String(text || "").trim().toLowerCase();

function showStatus(id, text, ok = true) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle("is-error", !ok);
}

// 顶栏与“关于”里的版本号
const manifest = chrome.runtime.getManifest();
$("appVersion").textContent = manifest.version;
$("aboutVersion").textContent = `版本 ${manifest.version} · 实时字幕、划词翻译与语音识别`;

// 左侧导航：每一项对应右侧的一张卡片，点击后只显示那张卡片（都在本页，不跳转）。
// 地址带 #卡片id 时（例如 options.html#section-review）直接打开对应的卡片。
const panels = Array.from(document.querySelectorAll(".panel"));
function showPanel(id) {
  const target = panels.find((panel) => panel.id === id) || panels[0];
  panels.forEach((panel) => { panel.hidden = panel !== target; });
  document.querySelectorAll(".nav-item").forEach((nav) => nav.classList.toggle("is-active", nav.getAttribute("href") === `#${target.id}`));
  if (location.hash !== `#${target.id}`) history.replaceState(null, "", `#${target.id}`);
}
document.querySelectorAll(".nav-item").forEach((item) => {
  item.addEventListener("click", (event) => {
    event.preventDefault();
    showPanel(item.getAttribute("href").slice(1));
  });
});
$("openReview").addEventListener("click", () => showPanel("section-review"));
// 顶栏常驻的“个人中心”按钮：无论当前在哪张卡片，点击都切到个人中心
$("topAccount").addEventListener("click", () => showPanel("section-account"));

// ---------- 字幕识别 ----------
chrome.storage.local.get({ rtMode: null, asrUrl: globalThis.VOXELYRE_ASR_WS }).then(({ rtMode, asrUrl }) => {
  if (["local", "ws", "web"].includes(rtMode)) $("rtMode").value = rtMode;
  $("asr").value = asrUrl || "";
});

$("rtMode").addEventListener("change", async () => {
  const mode = $("rtMode").value;
  await chrome.storage.local.set({ rtMode: mode });
  // 与弹窗一致：通知已打开的视频页立即切换方案
  const tabs = await chrome.tabs.query({ url: siteTabUrls }).catch(() => []);
  for (const tab of tabs) chrome.tabs.sendMessage(tab.id, { type: "ACTIVATE_MODE", mode }).catch(() => {});
  showStatus("asrStatus", "字幕来源已切换");
});

$("saveAsr").addEventListener("click", async () => {
  const url = $("asr").value.trim();
  if (!/^wss?:\/\//i.test(url)) {
    showStatus("asrStatus", "请输入 ws:// 或 wss:// 地址", false);
    return;
  }
  await chrome.storage.local.set({ asrUrl: url });
  chrome.runtime.sendMessage({ type: "SET_ASR", url });
  showStatus("asrStatus", "已保存，下次会话生效");
});

// ---------- 收藏文件 ----------
async function refreshFavoritesFile() {
  let handle = null;
  try {
    handle = await fileSync.getHandle();
  } catch (_error) {
    handle = null;
  }
  const status = $("favoritesFileStatus");
  const regrant = $("regrantFile");
  const forget = $("forgetFile");
  if (!handle) {
    status.textContent = "尚未选择文件，收藏只保存在浏览器本地存储中。";
    regrant.hidden = true;
    forget.hidden = true;
    return;
  }
  const permission = await fileSync.permission(handle);
  regrant.hidden = permission === "granted";
  forget.hidden = false;
  status.textContent = permission === "granted"
    ? `已关联：${handle.name}（自动同步已开启）`
    : `已关联：${handle.name}，但写入授权已失效，点击“重新授权”后继续同步。`;
}

async function refreshFavoritesCount() {
  $("favoritesCount").textContent = `${(await fileSync.loadFavorites()).length} 条`;
}

$("pickFavoritesFile").addEventListener("click", async () => {
  try {
    const { handle, imported } = await fileSync.pick();
    showStatus("favoritesStatus", imported > 0
      ? `已关联 ${handle.name}，并从文件导回 ${imported} 条收藏`
      : `已选择 ${handle.name}，并写入当前收藏`);
    await refreshFavoritesCount();
    await refreshReview();
  } catch (error) {
    if (error?.name !== "AbortError") showStatus("favoritesStatus", `选择文件失败：${error.message}`, false);
  }
  await refreshFavoritesFile();
});

$("regrantFile").addEventListener("click", async () => {
  const handle = await fileSync.getHandle();
  const permission = await fileSync.requestPermission(handle).catch(() => "denied");
  if (permission === "granted") {
    await fileSync.write();
    showStatus("favoritesStatus", "已重新授权，收藏已同步到文件");
  } else {
    showStatus("favoritesStatus", "未获得授权，文件不会自动同步", false);
  }
  await refreshFavoritesFile();
});

$("forgetFile").addEventListener("click", async () => {
  await fileSync.forget();
  showStatus("favoritesStatus", "已取消关联，原文件保留在原位置");
  await refreshFavoritesFile();
});

// ---------- 生效网站 ----------
function parseSitePattern(input) {
  let text = input.trim().toLowerCase();
  if (!text) return null;
  if (text.includes("://")) {
    try { text = new URL(text).hostname; } catch (_error) { return null; }
  } else {
    text = text.split("/")[0].split("?")[0].replace(/:\d+$/, "");
  }
  if (text.endsWith(".")) text = text.slice(0, -1);
  if (!/^\*?\.?[a-z0-9*]([a-z0-9*-]*[a-z0-9*])?(\.[a-z0-9*][a-z0-9*-]*)+$/.test(text)) return null;
  return { host: text, pattern: `*://${text}/*` };
}

function isFixedSite(host) {
  return FIXED_SITE_ROOTS.some((root) => host === root || host.endsWith(`.${root}`));
}

async function loadCustomSites() {
  const { [CUSTOM_SITES_KEY]: sites } = await chrome.storage.local.get(CUSTOM_SITES_KEY);
  return Array.isArray(sites) ? sites.filter((site) => typeof site?.pattern === "string") : [];
}

function renderSiteList(sites) {
  const list = $("siteList");
  list.replaceChildren();
  const addItem = (name, host, site) => {
    const item = document.createElement("li");
    item.className = "site-item";
    const label = document.createElement("span");
    label.className = "site-name";
    label.textContent = name;
    item.appendChild(label);
    const hostLabel = document.createElement("span");
    hostLabel.className = "site-host";
    hostLabel.textContent = host;
    item.appendChild(hostLabel);
    if (site) {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "ghost-button";
      remove.textContent = "移除";
      remove.addEventListener("click", () => removeCustomSite(site));
      item.appendChild(remove);
    }
    list.appendChild(item);
  };
  FIXED_SITES.forEach((site) => addItem(site.name, site.host, null));
  sites.forEach((site) => addItem(site.host || site.pattern, site.pattern, site));
}

async function refreshSites() {
  const sites = await loadCustomSites();
  siteTabUrls = [...FIXED_SITES.map((site) => `https://${site.host}/*`), ...sites.map((site) => site.pattern)];
  renderSiteList(sites);
}

$("addSite").addEventListener("click", async () => {
  const parsed = parseSitePattern($("siteInput").value);
  if (!parsed) {
    showStatus("sitesStatus", "请输入域名或网址，例如 v.qq.com", false);
    return;
  }
  if (isFixedSite(parsed.host)) {
    showStatus("sitesStatus", `${parsed.host} 是内置网站，已经生效`, false);
    return;
  }
  if ((await loadCustomSites()).some((site) => site.pattern === parsed.pattern)) {
    showStatus("sitesStatus", `${parsed.host} 已经在生效网站里`, false);
    return;
  }
  // 必须在点击事件里直接申请授权，浏览器才会弹出确认。
  // 授权按 http / https 分开申请，与清单里登记的两条可选权限一一对应。
  const origins = [`http://${parsed.host}/*`, `https://${parsed.host}/*`];
  let granted = false;
  try {
    granted = await chrome.permissions.request({ origins });
  } catch (error) {
    showStatus("sitesStatus", `申请访问权限失败：${error.message}`, false);
    return;
  }
  if (!granted) {
    showStatus("sitesStatus", "未获得授权，网站没有添加", false);
    return;
  }
  const response = await chrome.runtime.sendMessage({ type: "SITES_ADD", pattern: parsed.pattern, host: parsed.host }).catch(() => null);
  if (!response?.ok) {
    await chrome.permissions.remove({ origins }).catch(() => {});
    showStatus("sitesStatus", `添加失败：${response?.error || "后台无响应"}`, false);
    return;
  }
  $("siteInput").value = "";
  showStatus("sitesStatus", `已添加 ${parsed.host}`);
});

async function removeCustomSite(site) {
  const response = await chrome.runtime.sendMessage({ type: "SITES_REMOVE", pattern: site.pattern }).catch(() => null);
  showStatus("sitesStatus", response?.ok ? `已移除 ${site.host || site.pattern}` : `移除失败：${response?.error || "后台无响应"}`, Boolean(response?.ok));
}

// ---------- 导入 / 导出 ----------
function download(filename, content, type) {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const csvCell = (value) => {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

function buildCsv(favorites) {
  const header = ["文本", "释义", "英文释义", "AI翻译", "AI释义", "AI场景解析", "来源", "上下文", "视频时间(秒)", "页面链接", "收藏时间"];
  const rows = favorites.map((item) => {
    const ai = fileSync.aiSummary(item.ai);
    return [
      item.text,
      (item.translation || []).join("; "),
      (item.definition || []).join("; "),
      ai.translation,
      ai.definitions,
      ai.analysis,
      item.source,
      item.context,
      item.videoTime ?? "",
      item.pageUrl,
      item.createdAt,
    ];
  });
  // 带 BOM，Excel 直接打开不乱码
  return "\uFEFF" + [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n");
}

$("exportJson").addEventListener("click", async () => {
  const favorites = await fileSync.loadFavorites();
  const stamp = new Date().toISOString().slice(0, 10);
  download(`voxelyre-favorites-${stamp}.json`, fileSync.buildJson(favorites), "application/json");
  showStatus("ioStatus", `已导出 ${favorites.length} 条收藏（JSON）`);
});

$("exportCsv").addEventListener("click", async () => {
  const favorites = await fileSync.loadFavorites();
  const stamp = new Date().toISOString().slice(0, 10);
  download(`voxelyre-favorites-${stamp}.csv`, buildCsv(favorites), "text/csv;charset=utf-8");
  showStatus("ioStatus", `已导出 ${favorites.length} 条收藏（CSV）`);
});

$("importJson").addEventListener("click", () => $("importFile").click());

$("importFile").addEventListener("change", async () => {
  const file = $("importFile").files[0];
  $("importFile").value = "";
  if (!file) return;
  try {
    const parsed = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
    const incoming = Array.isArray(parsed) ? parsed : parsed?.favorites;
    if (!Array.isArray(incoming)) throw new Error("文件里没有收藏列表");
    const favorites = await fileSync.loadFavorites();
    const keys = new Set(favorites.map((item) => favoriteKey(item?.text)));
    const added = [];
    for (const item of incoming) {
      const text = typeof item?.text === "string" ? item.text.trim() : "";
      if (!text || keys.has(favoriteKey(text))) continue;
      keys.add(favoriteKey(text));
      added.push({ ...item, text });
    }
    await chrome.storage.local.set({ [fileSync.FAVORITES_KEY]: [...favorites, ...added] });
    showStatus("ioStatus", `已导入 ${added.length} 条，跳过 ${incoming.length - added.length} 条重复`);
  } catch (error) {
    showStatus("ioStatus", `导入失败：${error.message}`, false);
  }
});

// ---------- 收藏回顾：用视频页同一套卡片渲染（word-card.js），数据来自本地收藏列表 ----------
const wordCard = globalThis.VoxelyreWordCard;
const speaker = wordCard.createSpeaker();
let reviewFavorites = [];

function formatVideoTime(sec) {
  const total = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// YouTube、B 站支持 t=秒数 跳转到对应时间点
function buildVideoUrl(item) {
  if (!item.pageUrl) return "";
  try {
    const url = new URL(item.pageUrl);
    if (item.videoTime != null) url.searchParams.set("t", String(item.videoTime));
    return url.href;
  } catch (_error) {
    return "";
  }
}

function favoriteSearchText(item) {
  const ai = item.ai || {};
  const summary = fileSync.aiSummary(ai);
  return [
    item.text,
    item.word,
    ...(item.translation || []),
    ...(item.definition || []),
    summary.translation,
    summary.definitions,
    summary.analysis,
    ...(ai.examples || []).flatMap((example) => [example?.source, example?.target]),
  ].filter(Boolean).join("\n").toLowerCase();
}

function renderReviewCard(item) {
  // 旧收藏没有 dict 字段，直接用记录本身的 word / translation / definition
  const dict = item.dict || item;
  const article = document.createElement("article");
  article.className = "review-item";

  const bar = document.createElement("div");
  bar.className = "review-item-bar";
  if (item.createdAt) {
    const time = document.createElement("span");
    time.className = "review-time";
    time.textContent = `${item.createdAt.slice(0, 10)} 收藏`;
    bar.appendChild(time);
  }
  const actions = document.createElement("div");
  actions.className = "review-actions";
  const url = buildVideoUrl(item);
  if (url) {
    const link = document.createElement("a");
    link.className = "review-link";
    link.href = url;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = item.videoTime == null ? "回到页面" : `回到视频 ${formatVideoTime(item.videoTime)}`;
    actions.appendChild(link);
  }
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "review-remove";
  remove.textContent = "取消收藏";
  remove.addEventListener("click", () => removeFavorite(item));
  actions.appendChild(remove);
  bar.appendChild(actions);
  article.appendChild(bar);

  if (dict.translation?.length || dict.definition?.length) {
    article.appendChild(wordCard.renderWordCard(dict, { onSpeak: speaker.play }));
  } else {
    const missing = document.createElement("p");
    missing.className = "review-missing";
    missing.textContent = `词典未收录：${item.text}`;
    article.appendChild(missing);
  }

  if (item.context) {
    const context = document.createElement("p");
    context.className = "review-note";
    context.textContent = `上下文：${item.context}`;
    article.appendChild(context);
  }

  const aiBox = document.createElement("div");
  aiBox.className = "review-ai";
  const aiResult = wordCard.renderAiResult(item.ai);
  if (aiResult) {
    aiBox.appendChild(aiResult);
  } else if (/\s/.test(item.text || "")) {
    // 只有短语/短句才有“AI 解释”按钮；收藏时没点过就没有这部分
    const hint = document.createElement("p");
    hint.className = "review-note";
    hint.textContent = "收藏时没有展开 AI 解释，这部分为空";
    aiBox.appendChild(hint);
  }
  if (aiBox.childElementCount) article.appendChild(aiBox);
  return article;
}

function renderReview() {
  const query = $("reviewSearch").value.trim().toLowerCase();
  const items = reviewFavorites.filter((item) => !query || favoriteSearchText(item).includes(query)).reverse();
  $("reviewCount").textContent = query ? `匹配 ${items.length} / ${reviewFavorites.length} 条` : `共 ${items.length} 条`;
  const empty = $("reviewEmpty");
  empty.hidden = items.length > 0;
  empty.textContent = reviewFavorites.length ? "没有匹配的收藏" : "还没有收藏。在视频页点单词卡片右上角的星标即可收藏。";
  $("reviewList").replaceChildren(...items.map(renderReviewCard));
}

async function refreshReview() {
  reviewFavorites = await fileSync.loadFavorites();
  renderReview();
}

async function removeFavorite(item) {
  const key = favoriteKey(item.text);
  const favorites = (await fileSync.loadFavorites()).filter((entry) => favoriteKey(entry?.text) !== key);
  await chrome.storage.local.set({ [fileSync.FAVORITES_KEY]: favorites });
}

$("reviewSearch").addEventListener("input", renderReview);

// ---------- 个人中心：账号数据来自 background.js 保存的登录态（key 与 background.js 一致） ----------
const AUTH_STORAGE_KEY = "realtimeAuthState";

function formatSeconds(seconds) {
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)} 小时`;
  return `${Math.round(seconds / 60)} 分钟`;
}

// 与登录页同一套额度文案：场景解析按“次”，AI 实时对话按秒折算
function renderQuotas(container, quotas) {
  container.replaceChildren();
  const items = [
    ["explain", "场景解析", (value) => `${Number(value) || 0} 次`],
    ["talk", "AI 实时对话", (value) => formatSeconds(Number(value) || 0)],
  ];
  let shown = 0;
  for (const [key, name, format] of items) {
    const quota = quotas?.[key];
    if (!quota || typeof quota !== "object") continue;
    shown += 1;
    const used = Number(quota.used) || 0;
    const limit = Number(quota.limit) || 0;
    const item = document.createElement("div");
    item.className = "quota-item";
    const head = document.createElement("div");
    head.className = "quota-item-head";
    const left = document.createElement("span");
    left.className = "quota-name";
    left.textContent = `${quota.period === "month" ? "本月" : "今日"}${name}`;
    const right = document.createElement("span");
    right.className = "quota-usage";
    right.textContent = `已使用: ${format(used)} / ${format(limit)}`;
    head.append(left, right);
    const bar = document.createElement("div");
    bar.className = "quota-bar";
    const fill = document.createElement("i");
    fill.style.width = `${limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 0}%`;
    if (limit > 0 && used >= limit) bar.classList.add("is-full");
    bar.appendChild(fill);
    item.append(head, bar);
    container.appendChild(item);
  }
  return shown;
}

function renderAccount(state) {
  const user = state?.loggedIn ? state.user : null;
  $("accountSignedIn").hidden = !user;
  $("accountSignedOut").hidden = Boolean(user);
  // 顶栏常驻按钮：未登录显示“登录”，已登录显示头像首字母 + “退出登录”
  $("topLogin").hidden = Boolean(user);
  $("topLogout").hidden = !user;
  const topAvatar = $("topAccountAvatar");
  topAvatar.hidden = !user;
  topAvatar.textContent = user ? (user.displayName || user.email || user.username || "用户").trim().charAt(0).toUpperCase() : "";
  if (!user) return;
  const name = user.displayName || user.email || user.username || "用户";
  const vip = user.tier === "vip";
  $("accountName").textContent = name;
  $("accountEmail").textContent = user.email || "";
  $("accountAvatar").textContent = name.trim().charAt(0).toUpperCase();
  const tier = $("accountTier");
  tier.textContent = vip ? "VIP 会员" : "免费用户";
  tier.className = vip ? "tier-vip" : "tier-free";
  $("accountVipExpiry").textContent = vip && user.vipExpiresAt ? `有效期至 ${String(user.vipExpiresAt).slice(0, 10)}` : "";
  // 额度字段还没同步到本地时给出提示（“立即同步”会向服务端拉一次）
  $("quotaHint").textContent = renderQuotas($("quotaList"), user.quotas) ? "" : "额度信息尚未同步，点下方“立即同步”获取。";
  $("accountManageEmail").textContent = user.email || "—";
}

async function refreshAccount() {
  let state = await chrome.runtime.sendMessage({ type: "GET_AUTH_STATE" }).catch(() => null);
  // 旧版本存下的登录态可能没有额度字段：登录着就向服务端拉一次补齐
  if (state?.loggedIn && !state.user?.quotas) {
    state = await chrome.runtime.sendMessage({ type: "AUTH_REFRESH" }).catch(() => null) || state;
  }
  renderAccount(state);
}

// 登录 / 退出：个人中心面板里的按钮与顶栏常驻按钮共用同一套流程
async function openLogin() {
  const res = await chrome.runtime.sendMessage({ type: "AUTH_OPEN_LOGIN" }).catch(() => null);
  showStatus("accountStatus", res?.ok ? "已打开登录页，登录成功后会自动回到这里。" : `打开登录页失败：${res?.error || "后台无响应"}`, Boolean(res?.ok));
}

async function logoutAccount() {
  const buttons = [$("accountLogout"), $("topLogout")];
  buttons.forEach((button) => { button.disabled = true; });
  const res = await chrome.runtime.sendMessage({ type: "AUTH_LOGOUT" }).catch(() => null);
  buttons.forEach((button) => { button.disabled = false; });
  showStatus("accountStatus", res?.ok ? "已退出登录" : `退出失败：${res?.error || "后台无响应"}`, Boolean(res?.ok));
  await refreshAccount();
}

$("accountLogin").addEventListener("click", openLogin);
$("topLogin").addEventListener("click", openLogin);

$("accountOpenWeb").addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "AUTH_OPEN_LOGIN" }).catch(() => {});
});

$("accountSync").addEventListener("click", async () => {
  showStatus("accountStatus", "同步中…");
  const state = await chrome.runtime.sendMessage({ type: "AUTH_REFRESH" }).catch(() => null);
  if (state?.ok === false) showStatus("accountStatus", `同步失败：${state.error || "后台无响应"}`, false);
  else showStatus("accountStatus", "已同步");
  renderAccount(state);
});

$("accountLogout").addEventListener("click", logoutAccount);
$("topLogout").addEventListener("click", logoutAccount);

// ---------- 初始化与联动 ----------
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[fileSync.FAVORITES_KEY]) {
    refreshFavoritesCount();
    refreshReview();
  }
  if (area === "local" && changes[CUSTOM_SITES_KEY]) {
    refreshSites();
  }
  // 登录态变化（网页登录同步过来 / 退出 / 后台核对后更新额度）时刷新个人中心
  if (area === "local" && changes[AUTH_STORAGE_KEY]) {
    refreshAccount();
  }
});
// 后台把已打开的设置页切到别的卡片时只改 hash（不重载），这里跟着切
window.addEventListener("hashchange", () => showPanel(location.hash.slice(1)));

showPanel(location.hash.slice(1));
refreshAccount();
refreshFavoritesFile();
refreshFavoritesCount();
refreshReview();
refreshSites();
// 打开设置页时补写一次，覆盖后台未能写入的情况
fileSync.write().catch(() => {});
