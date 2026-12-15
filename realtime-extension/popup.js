// popup：识别方案切换 + 当前页面状态轮询
// 连接端点已迁移到 Chrome 扩展设置页（options.html）。

const $ = (id) => document.getElementById(id);

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

const SELECT_ICON_SVGS = {
  local: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="4" y="4" width="16" height="16" rx="4"></rect><path d="M8 9h8M8 12h5M8 15h3M9 4V2M15 4V2M9 22v-2M15 22v-2M4 9H2M4 15H2M22 9h-2M22 15h-2"></path></svg>',
  ws: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.3 14.7 7.2 16.8a3.2 3.2 0 0 1-4.5-4.5l3.1-3.1a3.2 3.2 0 0 1 4.5 0"></path><path d="m14.7 9.3 2.1-2.1a3.2 3.2 0 0 1 4.5 4.5l-3.1 3.1a3.2 3.2 0 0 1-4.5 0"></path><path d="m8.5 15.5 7-7"></path></svg>',
  web: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="3"></rect><text x="12" y="14.5" text-anchor="middle">CC</text></svg>',
  none: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"></circle><path d="M8 12h8"></path></svg>',
  "gpt-4o-mini": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3 14 9l6 2-6 2-2 6-2-6-6-2 6-2 2-6Z"></path></svg>',
  "deepseek-v3": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 18V8l7-4 7 4v10l-7 3-7-3Z"></path><path d="m8 12 4 2 4-2"></path></svg>',
  qwen3: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18V7a3 3 0 0 1 3-3h6a3 3 0 0 1 3 3v11"></path><path d="M6 15h12M9 9h6"></path></svg>',
  localTranslate: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5h8M9 5v2a8 8 0 0 1-4 7M7 10c1 2 2.5 3.5 5 4.5M14 19l3-8 3 8M15 16h4"></path></svg>',
  "qwen-audio-3.1-realtime-flash": '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 13V11M8 17V7M12 20V4M16 17V7M20 13v-2"></path></svg>',
};

function getSelectIcon(value) {
  return SELECT_ICON_SVGS[value] || SELECT_ICON_SVGS.local;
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
      // 同值也派发 change：storage 里没有 rtMode 时（首次安装 / 换 ID 后清空），下拉框默认显示“内置模型”
      // 但页面并没有在跑任何方案，此时再点同一项必须能启动它，不能因为“值没变”被吞掉。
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

document.querySelectorAll("select.min-select").forEach(enhanceSelect);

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
$('realtimeTalkModel').onchange = () => {
  chrome.storage.local.set({ realtimeTalkModel: $('realtimeTalkModel').value }).catch(() => {});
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

chrome.storage.local.get({ realtimeTalkModel: "qwen-audio-3.1-realtime-flash" }).then(({ realtimeTalkModel }) => {
  const select = $('realtimeTalkModel');
  if (select && Array.from(select.options).some((option) => option.value === realtimeTalkModel)) {
    select.value = realtimeTalkModel;
    select._syncCustomSelect?.();
  }
}).catch(() => {});

refresh();
setInterval(refresh, 1500);
