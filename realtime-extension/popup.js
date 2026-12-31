// popup：识别方案切换 + 当前页面状态轮询
// 连接端点已迁移到 Chrome 扩展设置页（options.html）。

const $ = (id) => document.getElementById(id);

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

const SELECT_ICON_SVGS = {
  web: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"></rect><text x="12" y="14.5" text-anchor="middle">CC</text></svg>',
  tinyasr: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 2 4 14h7l-1 8 9-12h-7l1-8z"></path></svg>',
  "qwen-audio-3.1-realtime-flash": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13V11M8 17V7M12 20V4M16 17V7M20 13v-2"></path></svg>',
  "qwen-free": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2Z"></path></svg>',
};
// 语言选项统一用地球图标（语言多，逐语言做图标意义不大）
const LANG_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"></circle><path d="M3 12h18M12 3c2.6 2.8 2.6 15.2 0 18M12 3c-2.6 2.8-2.6 15.2 0 18"></path></svg>';
for (const lang of ["en", "zh-Hans", "zh-Hant", "yue", "ja", "ko", "ru", "uk"]) {
  SELECT_ICON_SVGS[lang] = LANG_ICON;
}

function getSelectIcon(value) {
  return SELECT_ICON_SVGS[value] || SELECT_ICON_SVGS.tinyasr;
}

// 原生 select 的展开列表由操作系统绘制，无法稳定控制圆角、阴影和选中态。
// 保留原生 select 作为真实值源，外层使用自定义 button/listbox 展示，避免影响现有 onchange 逻辑。
function enhanceSelect(select) {
  const container = select.closest(".min-select-container");
  if (!container || container.dataset.customized === "true") return;
  container.dataset.customized = "true";
  select.classList.add("native-select-source");
  select.tabIndex = -1;
  select.setAttribute("aria-hidden", "true");

  const trigger = document.createElement("button");
  trigger.type = "button";
  trigger.className = "select-trigger";
  trigger.setAttribute("aria-haspopup", "listbox");
  trigger.setAttribute("aria-expanded", "false");
  trigger.setAttribute("aria-label", select.getAttribute("aria-label") || "选择");

  const menu = document.createElement("div");
  menu.className = "select-menu";
  menu.hidden = true;
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", select.getAttribute("aria-label") || "选项");

  const optionButtons = [];
  Array.from(select.options).forEach((option, index) => {
    const item = document.createElement("button");
    item.type = "button";
    item.className = "select-option";
    item.setAttribute("role", "option");
    item.id = `${select.id || "select"}-option-${index}`;
    item.dataset.value = option.value;
    item.dataset.index = String(index);
    item.innerHTML = `<span class="select-option-icon">${getSelectIcon(option.value)}</span><span class="select-option-label"></span>`;
    item.querySelector(".select-option-label").textContent = option.textContent;
    item.addEventListener("click", () => {
      // 同值也派发 change：storage 里没有 rtMode 时（首次安装 / 换 ID 后清空），下拉框默认显示"内置模型"
      // 但页面并没有在跑任何方案，此时再点同一项必须能启动它，不能因为"值没变"被吞掉。
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      close();
      trigger.focus();
    });
    menu.appendChild(item);
    optionButtons.push(item);
  });

  const sync = () => {
    const selected = select.options[select.selectedIndex] || select.options[0];
    if (!selected) return;
    trigger.innerHTML = `<span class="select-option-icon">${getSelectIcon(selected.value)}</span><span class="select-option-label"></span>`;
    trigger.querySelector(".select-option-label").textContent = selected.textContent;
    trigger.setAttribute("aria-activedescendant", optionButtons[select.selectedIndex]?.id || "");
    optionButtons.forEach((item, index) => {
      const active = index === select.selectedIndex;
      item.classList.toggle("selected", active);
      item.setAttribute("aria-selected", String(active));
    });
  };

  const close = () => {
    menu.hidden = true;
    container.classList.remove("is-open");
    trigger.setAttribute("aria-expanded", "false");
  };
  const open = () => {
    document.querySelectorAll(".min-select-container.is-open").forEach((other) => {
      if (other !== container) other.querySelector(".select-trigger")?.click();
    });
    menu.hidden = false;
    container.classList.add("is-open");
    trigger.setAttribute("aria-expanded", "true");
    optionButtons[select.selectedIndex]?.scrollIntoView({ block: "nearest" });
  };

  trigger.addEventListener("click", () => (menu.hidden ? open() : close()));
  trigger.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (menu.hidden) open();
      const direction = event.key === "ArrowDown" ? 1 : -1;
      const next = Math.max(0, Math.min(optionButtons.length - 1, select.selectedIndex + direction));
      optionButtons[next]?.focus();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      menu.hidden ? open() : close();
    } else if (event.key === "Escape") {
      close();
    }
  });
  optionButtons.forEach((item, index) => {
    item.addEventListener("keydown", (event) => {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const direction = event.key === "ArrowDown" ? 1 : -1;
        optionButtons[Math.max(0, Math.min(optionButtons.length - 1, index + direction))]?.focus();
      } else if (event.key === "Escape") {
        close();
        trigger.focus();
      }
    });
  });
  select.addEventListener("change", sync);
  select._syncCustomSelect = sync;
  container.append(trigger, menu);
  sync();
}

// enhanceSelect 的初始化调用移到了脚本末尾：语言下拉的选项要先按 LANG_TABLE
// 全量重建，自定义菜单才能拿到全部语言（菜单项只在初始化时构建一次）。

document.addEventListener("pointerdown", (event) => {
  document.querySelectorAll(".min-select-container.is-open").forEach((container) => {
    if (!container.contains(event.target)) {
      container.querySelector(".select-trigger")?.click();
    }
  });
});

// 向当前标签页的 content script 发消息；页面无注入（非视频站）时返回 null
function sendTab(msg) {
  return new Promise((resolve) => {
    chrome.tabs.query({ active: true, currentWindow: true }, ([tab]) => {
      if (!tab?.id) return resolve(null);
      chrome.tabs.sendMessage(tab.id, msg, (res) => {
        if (chrome.runtime.lastError) return resolve(null);
        resolve(res);
      });
    });
  });
}

const ASR_STATE_NAMES = {
  idle: "运行状态",
  connected: "已连接",
  starting: "启动中",
  running: "运行中",
  reconnecting: "重连中",
  stopped: "已停止",
  disconnected: "已断开",
  error: "识别错误",
  busy: "忙碌中",
};
// Voxelyre 账号入口：点击后打开登录页。
// 项目当前没有独立账号配置，登录地址集中在此处，后续可直接替换。
$("modeSelect").onchange = () => sendTab({ type: "ACTIVATE_MODE", mode: $("modeSelect").value });
$("btnSettings").onclick = () => chrome.runtime.openOptionsPage();
$("btnExtensionToggle").onclick = async () => {
  const button = $("btnExtensionToggle");
  const enabled = button.getAttribute("aria-checked") !== "true";
  button.disabled = true;
  try {
    await chrome.storage.local.set({ rtExtensionEnabled: enabled });
    await sendTab({ type: "SET_EXTENSION_ENABLED", enabled });
    await refresh();
  } finally {
    button.disabled = false;
  }
};
// 实时对话模型：这里只改配置（storage 里的 realtimeTalkModel），不触发任何动作。
// 悬浮窗的对话按钮才是唯一触发入口：读这个配置决定拉豆包还是页面内千问会话。
const TALK_HINTS = {
  "qwen-audio-3.1-realtime-flash": "WebSocket 实时语音 · 后端服务连接后可开始",
  "qwen-free": "千问App语音对话 · 通过悬浮窗「对话」按钮拉起",
};
function syncTalkHint(value) {
  const hint = $("realtimeTalkHint");
  if (hint) hint.textContent = TALK_HINTS[value] || TALK_HINTS["qwen-free"];
}
$('realtimeTalkModel').onchange = () => {
  const value = $('realtimeTalkModel').value;
  chrome.storage.local.set({ realtimeTalkModel: value }).catch(() => {});
  syncTalkHint(value);
};
$("loginLink").onclick = (event) => {
  event.preventDefault();
  void send({ type: "AUTH_OPEN_LOGIN" });
};
$("btnAutoScroll").onclick = async () => {
  const state = await send({ type: "GET_STATUS" });
  await send({ type: "SET_AUTOSCROLL", enabled: !(state?.autoScrollEnabled ?? true) });
  refresh();
};
$("btnClear").onclick = () => send({ type: "CLEAR_ALL" });

let logsOpen = false;
let logsFollowTail = true;
$('logs').addEventListener('scroll', () => {
  const logs = $('logs');
  logsFollowTail = logs.scrollTop + logs.clientHeight >= logs.scrollHeight - 24;
});
$("btnLogsToggle").onclick = () => {
  logsOpen = !logsOpen;
  $("logs").hidden = !logsOpen;
  $("btnLogsToggle").textContent = logsOpen ? "隐藏日志" : "显示日志";
  if (logsOpen && logsFollowTail) {
    requestAnimationFrame(() => { $("logs").scrollTop = $("logs").scrollHeight; });
  }
};

async function refresh() {
  const st = await send({ type: "GET_STATUS" });
  const auth = await send({ type: "GET_AUTH_STATE" });
  const saved = await chrome.storage.local.get({ rtMode: null, rtExtensionEnabled: true }).catch(() => ({}));
  const accountLabel = $("accountLabel");
  if (accountLabel) {
    const user = auth?.user;
    accountLabel.textContent = auth?.loggedIn
      ? (user?.displayName || user?.username || "已登录")
      : "未登录";
  }
  const loginLink = $("loginLink");
  if (loginLink) {
    loginLink.title = auth?.loggedIn ? "已登录" : "点击登录";
    loginLink.dataset.authenticated = String(Boolean(auth?.loggedIn));
  }
  const asrState = String(st?.asrState || "idle").toLowerCase();
  if (st) {
    $("asrState").textContent = ASR_STATE_NAMES[asrState] || "运行状态";
    $("btnAutoScroll").textContent = `自动滚动 · ${st.autoScrollEnabled === false ? "关" : "开"}`;
    const shouldFollowTail = logsFollowTail;
    $("logs").textContent = (st.logs || []).join("\n");
    if (logsOpen && shouldFollowTail) {
      requestAnimationFrame(() => {
        if (logsFollowTail) $("logs").scrollTop = $("logs").scrollHeight;
      });
    }
  }

  // 当前页面方案状态：同步下拉框；无 content script 时提示不可用
  const rt = await sendTab({ type: "GET_RT_STATE" });
  const extensionToggle = $("btnExtensionToggle");
  if (extensionToggle) {
    const enabled = rt?.enabled ?? saved.rtExtensionEnabled !== false;
    extensionToggle.setAttribute("aria-checked", String(Boolean(enabled)));
    extensionToggle.title = enabled ? "关闭扩展" : "开启扩展";
  }
  const modeKicker = $("modeKicker");
  const statusDot = $("modeStatusDot");
  const selectedMode = rt?.mode || saved.rtMode;
  if (selectedMode && $("modeSelect").value !== selectedMode) {
    $("modeSelect").value = selectedMode;
    $("modeSelect")._syncCustomSelect?.();
  }
  if (rt?.enabled === false) {
    modeKicker.textContent = "扩展已关闭";
    statusDot.classList.add("error");
    statusDot.classList.remove("active");
  } else if (rt?.suspended) {
    modeKicker.textContent = "字幕窗已关闭";
    statusDot.classList.add("error");
    statusDot.classList.remove("active");
  } else if (rt?.mode) {
    modeKicker.textContent = "识别方案";
    const hasError = /error|disconnect|failed|busy/.test(asrState);
    statusDot.classList.toggle("error", hasError);
    statusDot.classList.toggle("active", !hasError && Boolean(rt.recording));
  } else {
    modeKicker.textContent = "此页面不可用";
    statusDot.classList.add("error");
    statusDot.classList.remove("active");
  }
}

chrome.storage.local.get({ realtimeTalkModel: "qwen-free" }).then(({ realtimeTalkModel }) => {
  const select = $('realtimeTalkModel');
  if (select && Array.from(select.options).some((option) => option.value === realtimeTalkModel)) {
    select.value = realtimeTalkModel;
    select._syncCustomSelect?.();
  }
  syncTalkHint(realtimeTalkModel);
}).catch(() => {});

// 识别语言下拉的选项重建必须在 enhanceSelect 初始化之前完成——自定义菜单的
// 选项按钮是初始化时一次性构建的，之后再改 select.options 不会进菜单。
// 全部 38 个官方语言包的语言/变体都在下拉可选；未随扩展内置的显示灰色「未开通」，
// 选中后由引擎经 voxelyre.com（/asr/packs/install，带扩展登录令牌）安装到扩展目录再加载。
// 表与 engine.js 的 LANG_PACKS 保持同步；语言代码照抄官方精确写法
//（大小写混用：uz-Latn / sr_latn / no-Bokmål），sessionNew 按字符串匹配。
const LANG_TABLE = [
  // [代码, 名称, 语言包] —— en-ru-uk 随扩展内置
  ["en", "英语", "en-ru-uk"], ["ru", "俄语", "en-ru-uk"], ["uk", "乌克兰语", "en-ru-uk"],
  ["zh-Hans", "中文（简体）", "zh"], ["zh-Hant", "中文（繁体）", "zh"],
  ["yue", "粤语", "yue"], ["ja", "日语", "ja"],
  ["ja-Hira", "日语（平假名）", "ja"], ["ja-Kana", "日语（片假名）", "ja"],
  ["ko", "韩语", "ko"],
  ["fr", "法语", "fr-de"], ["de", "德语", "fr-de"],
  ["es", "西班牙语", "en-es-it-pt"], ["it", "意大利语", "en-es-it-pt"], ["pt", "葡萄牙语", "en-es-it-pt"],
  ["tr", "土耳其语", "tr-az"], ["az", "阿塞拜疆语", "tr-az"],
  ["pl", "波兰语", "pl-cs-sk"], ["cs", "捷克语", "pl-cs-sk"], ["sk", "斯洛伐克语", "pl-cs-sk"],
  ["nl", "荷兰语", "nl-sv-no-da-is-af"], ["sv", "瑞典语", "nl-sv-no-da-is-af"],
  ["no-Bokmål", "挪威语（书面）", "nl-sv-no-da-is-af"], ["no-Nynorsk", "挪威语（新挪威）", "nl-sv-no-da-is-af"],
  ["da", "丹麦语", "nl-sv-no-da-is-af"], ["is", "冰岛语", "nl-sv-no-da-is-af"], ["af", "南非荷兰语", "nl-sv-no-da-is-af"],
  ["hu", "匈牙利语", "hu-fi-et"], ["fi", "芬兰语", "hu-fi-et"], ["et", "爱沙尼亚语", "hu-fi-et"],
  ["ro", "罗马尼亚语", "ro-sq"], ["sq", "阿尔巴尼亚语", "ro-sq"],
  ["el", "希腊语", "el"], ["ka", "格鲁吉亚语", "ka-hy"], ["hy", "亚美尼亚语", "ka-hy"],
  ["bg", "保加利亚语", "bg-sr-hr-bs-sl-mk"], ["sr", "塞尔维亚语", "bg-sr-hr-bs-sl-mk"],
  ["sr_latn", "塞尔维亚语（拉丁）", "bg-sr-hr-bs-sl-mk"], ["hr", "克罗地亚语", "bg-sr-hr-bs-sl-mk"],
  ["bs", "波斯尼亚语", "bg-sr-hr-bs-sl-mk"], ["sl", "斯洛文尼亚语", "bg-sr-hr-bs-sl-mk"], ["mk", "马其顿语", "bg-sr-hr-bs-sl-mk"],
  ["lt", "立陶宛语", "lt-lv"], ["lv", "拉脱维亚语", "lt-lv"], ["be", "白俄罗斯语", "be"],
  ["ar", "阿拉伯语（标准）", "ar"], ["ar-EG", "埃及阿拉伯语", "ar"], ["ar-Levantine", "黎凡特阿拉伯语", "ar"],
  ["ar-Gulf", "海湾阿拉伯语", "ar"], ["ar-IQ", "伊拉克阿拉伯语", "ar"], ["ar-MA", "摩洛哥阿拉伯语", "ar"],
  ["ar-DZ", "阿尔及利亚阿拉伯语", "ar"], ["ar-TN", "突尼斯阿拉伯语", "ar"], ["ar-LY", "利比亚阿拉伯语", "ar"],
  ["ar-SD", "苏丹阿拉伯语", "ar"], ["ar-YE", "也门阿拉伯语", "ar"], ["ar-MR", "毛里塔尼亚阿拉伯语", "ar"],
  ["he", "希伯来语", "he"],
  ["fa", "波斯语", "fa"],
  ["hi", "印地语", "hi-mr-ur"], ["hi-Deva", "印地语（天城体）", "hi-mr-ur"],
  ["mr", "马拉地语", "hi-mr-ur"], ["mr-Deva", "马拉地语（天城体）", "hi-mr-ur"], ["ur", "乌尔都语", "hi-mr-ur"],
  ["gu", "古吉拉特语", "gu-bn-pa-si-or-as"], ["bn", "孟加拉语", "bn"],
  ["pa", "旁遮普语", "gu-bn-pa-si-or-as"], ["si", "僧伽罗语", "gu-bn-pa-si-or-as"],
  ["or", "奥里亚语", "gu-bn-pa-si-or-as"], ["as", "阿萨姆语", "gu-bn-pa-si-or-as"],
  ["ta", "泰米尔语", "ta-te-kn-ml"], ["te", "泰卢固语", "ta-te-kn-ml"],
  ["kn", "卡纳达语", "ta-te-kn-ml"], ["ml", "马拉雅拉姆语", "ta-te-kn-ml"],
  ["th", "泰语", "th-lo"], ["lo", "老挝语", "th-lo"],
  ["vi", "越南语", "vi"], ["id", "印尼语", "id-ms"], ["ms", "马来语", "id-ms"],
  ["km", "高棉语", "en-km"], ["my", "缅甸语", "my"],
  ["kk", "哈萨克语", "kk-ky"], ["ky", "吉尔吉斯语", "kk-ky"],
  ["uz-Latn", "乌兹别克语（拉丁）", "uz"], ["uz-Latin-Russian", "乌兹别克语（拉丁俄混）", "uz"], ["uz-Cyrl", "乌兹别克语（西里尔）", "uz"],
  ["mn", "蒙古语", "mn"], ["tg", "塔吉克语", "tg"], ["tk", "土库曼语", "tk"],
  ["tt", "塔塔尔语", "tt-ba"], ["ba", "巴什基尔语", "tt-ba"],
  ["ku-Kurmanji", "库尔德语（库尔曼吉）", "ku"], ["ku-Sorani", "库尔德语（索拉尼）", "ku"],
  ["am", "阿姆哈拉语", "am"],
];
const langSelect = $("langSelect");
// HTML 里的 8 个选项只是无 JS 时的兜底；有 JS 时按全量表重建
langSelect.innerHTML = "";
for (const [code, name, pack] of LANG_TABLE) {
  const option = document.createElement("option");
  option.value = code;
  option.dataset.base = name;
  option.dataset.pack = pack;
  option.textContent = name;
  langSelect.appendChild(option);
}
const packState = new Map(); // 语言包 → "open"(可用) | "closed"(未开通) | "loading"(下载/加载中)
// 探测语言包是否已内置：先 HEAD（零载荷），探测不到时用 GET 拿到响应头即取消正文
async function packInstalled(pack) {
  const url = chrome.runtime.getURL(`local-asr/tinyasr/${pack}.tzf.gz`);
  try {
    const head = await fetch(url, { method: "HEAD" });
    if (head.ok) return true;
  } catch (_e) {}
  try {
    const resp = await fetch(url, { cache: "no-store" });
    resp.body?.cancel();
    return resp.ok;
  } catch (_e) {
    return false;
  }
}
async function probePacks() {
  if (packState.size) return;
  await Promise.all(
    [...new Set(LANG_TABLE.map((row) => row[2]))].map(async (pack) => {
      packState.set(pack, (await packInstalled(pack)) ? "open" : "closed");
    })
  );
}
// 把三态刷到原生 option（徽标文案）与自定义菜单项（样式类）
function refreshLangItems() {
  const container = langSelect.closest(".min-select-container");
  for (const option of langSelect.options) {
    const state = packState.get(option.dataset.pack) || "closed";
    option.className = state;
    option.textContent = option.dataset.base
      + (state === "closed" ? " · 未开通" : state === "loading" ? " · 加载中…" : "");
    const item = container?.querySelector(`.select-option[data-value="${CSS.escape(option.value)}"]`);
    if (item) {
      item.classList.toggle("lang-closed", state === "closed");
      item.classList.toggle("lang-loading", state === "loading");
      item.classList.toggle("lang-ready", state === "open");
      const label = item.querySelector(".select-option-label");
      if (label) label.textContent = option.textContent;
    }
  }
  langSelect._syncCustomSelect?.(); // 同步 trigger 与当前选中项文案
}
function syncLangHint(value) {
  const row = LANG_TABLE.find((entry) => entry[0] === value);
  const hint = $("langHint");
  if (!hint) return;
  const state = row ? packState.get(row[2]) || "closed" : "closed";
  const name = row ? row[1] : value;
  hint.textContent = state === "open"
    ? `${name} · 可用`
    : state === "loading"
      ? `${name} · 正在安装语言包…`
      : `${name} · 未开通 · 选中后自动安装（需已登录）`;
}
// 轮询安装结果：包文件出现 → 蓝色可用；90s 仍无 → 保持灰色并提示
const packWatchers = new Map();
function watchPack(pack) {
  if (packWatchers.has(pack)) return;
  const started = Date.now();
  const timer = setInterval(async () => {
    if (await packInstalled(pack)) {
      clearInterval(timer);
      packWatchers.delete(pack);
      packState.set(pack, "open");
    } else if (Date.now() - started > 90000) {
      clearInterval(timer);
      packWatchers.delete(pack);
      packState.set(pack, "closed");
    } else {
      return;
    }
    refreshLangItems();
    syncLangHint(langSelect.value);
  }, 1500);
  packWatchers.set(pack, timer);
}
langSelect.onchange = () => {
  const value = langSelect.value;
  chrome.storage.local.set({ rtAsrLang: value }).catch(() => {});
  const row = LANG_TABLE.find((entry) => entry[0] === value);
  if (row && packState.get(row[2]) === "closed") {
    packState.set(row[2], "loading");
    refreshLangItems();
    watchPack(row[2]); // 引擎收到 storage 变化会自动重装+加载，这里只负责盯安装结果
  }
  syncLangHint(value);
};
probePacks().then(() => {
  refreshLangItems();
  return chrome.storage.local.get({ rtAsrLang: "en" });
}).then(({ rtAsrLang }) => {
  if (Array.from(langSelect.options).some((option) => option.value === rtAsrLang)) {
    langSelect.value = rtAsrLang;
  }
  langSelect._syncCustomSelect?.();
  syncLangHint(langSelect.value);
}).catch(() => {});

// 语言选项已重建完毕，此时再初始化全部自定义下拉（含菜单项构建）
document.querySelectorAll("select.min-select").forEach(enhanceSelect);

refresh();
setInterval(refresh, 1500);
