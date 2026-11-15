// popup：识别方案切换 + 当前页面状态轮询
// 连接端点已迁移到 Chrome 扩展设置页（options.html）。

const $ = (id) => document.getElementById(id);

function send(msg) {
  return chrome.runtime.sendMessage(msg);
}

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
// 与 immersive 的账号入口保持相同的“点击后打开登录页”行为。
// 项目当前没有独立账号配置，登录地址集中在此处，后续可直接替换。
$("modeSelect").onchange = () => sendTab({ type: "ACTIVATE_MODE", mode: $("modeSelect").value });
$("btnStop").onclick = () => sendTab({ type: "STOP_CURRENT" });
$("btnSettings").onclick = () => chrome.runtime.openOptionsPage();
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
  const modeKicker = $("modeKicker");
  const statusDot = $("modeStatusDot");
  if (rt?.mode && $("modeSelect").value !== rt.mode) $("modeSelect").value = rt.mode;
  if (rt?.mode) {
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

chrome.storage.local.get({ realtimeTalkModel: "qwen3.8-omni-flash-realtime" }).then(({ realtimeTalkModel }) => {
  const select = $('realtimeTalkModel');
  if (select && Array.from(select.options).some((option) => option.value === realtimeTalkModel)) {
    select.value = realtimeTalkModel;
  }
}).catch(() => {});

refresh();
setInterval(refresh, 1500);
