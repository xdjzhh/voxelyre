const $ = (id) => document.getElementById(id);
const fileSync = globalThis.VoxelyreFileSync;
const SITE_TAB_URLS = ["https://www.trylingolens.com/*", "https://www.youtube.com/*", "https://www.bilibili.com/*"];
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

// 左侧导航：页内锚点点击后高亮并滚动到对应的设置区；指向其他页面的链接（收藏回顾）正常跳转
const navItems = Array.from(document.querySelectorAll('.nav-item[href^="#"]'));
navItems.forEach((item) => {
  item.addEventListener("click", (event) => {
    event.preventDefault();
    const id = item.getAttribute("href").slice(1);
    navItems.forEach((nav) => nav.classList.toggle("is-active", nav === item));
    $(id).scrollIntoView({ behavior: "smooth", block: "start" });
  });
});

// ---------- 字幕识别 ----------
chrome.storage.local.get({ rtMode: null, asrUrl: globalThis.VOXELYRE_ASR_WS }).then(({ rtMode, asrUrl }) => {
  if (["local", "ws", "web"].includes(rtMode)) $("rtMode").value = rtMode;
  $("asr").value = asrUrl || "";
});

$("rtMode").addEventListener("change", async () => {
  const mode = $("rtMode").value;
  await chrome.storage.local.set({ rtMode: mode });
  // 与弹窗一致：通知已打开的视频页立即切换方案
  const tabs = await chrome.tabs.query({ url: SITE_TAB_URLS }).catch(() => []);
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
    const handle = await fileSync.pick();
    showStatus("favoritesStatus", `已选择 ${handle.name}，并写入当前收藏`);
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

// ---------- 初始化与联动 ----------
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes[fileSync.FAVORITES_KEY]) refreshFavoritesCount();
});

refreshFavoritesFile();
refreshFavoritesCount();
// 打开设置页时补写一次，覆盖后台未能写入的情况
fileSync.write().catch(() => {});
