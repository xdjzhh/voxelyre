// 登录 / 注册页共用脚本。
// 登录状态写入 localStorage 的 micro-english-auth 与 ll_device_id。
// 浏览器扩展不读这里的令牌：登录后经扩展注入的桥接脚本推送一次性授权码（PKCE），扩展用它兑换自己的会话。
(function () {
  "use strict";

  const AUTH_KEY = "micro-english-auth";
  const DEVICE_KEY = "ll_device_id";
  const BRIDGE_READY_EVENT = "vox-auth-bridge-ready";
  const $ = (selector) => document.querySelector(selector);

  function readAuth() {
    try {
      return JSON.parse(localStorage.getItem(AUTH_KEY) || "null");
    } catch (_error) {
      return null;
    }
  }

  function deviceId() {
    let id = localStorage.getItem(DEVICE_KEY);
    if (!id) {
      id = globalThis.crypto?.randomUUID
        ? globalThis.crypto.randomUUID()
        : `dev-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      localStorage.setItem(DEVICE_KEY, id);
    }
    return id;
  }

  function saveAuth(data) {
    const previous = readAuth() || {};
    const state = {
      ...previous,
      token: data.token,
      refreshToken: data.refreshToken || previous.refreshToken,
      authSessionId: data.authSessionId || data.sessionId || previous.authSessionId || "",
      user: data.user || previous.user,
      deviceId: data.deviceId || previous.deviceId || deviceId(),
      updatedAt: Date.now(),
      refreshedAt: Date.now(),
    };
    localStorage.setItem(AUTH_KEY, JSON.stringify(state));
    localStorage.setItem(DEVICE_KEY, state.deviceId);
    return state;
  }

  function clearAuth() {
    localStorage.removeItem(AUTH_KEY);
  }

  async function api(path, options = {}) {
    const state = readAuth();
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (options.auth !== false && state?.token) headers.Authorization = `Bearer ${state.token}`;
    let response;
    try {
      response = await fetch(path, {
        method: options.method || "GET",
        headers,
        credentials: "include",
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
    } catch (_error) {
      return { status: 0, data: null };
    }
    let data = null;
    try {
      data = await response.json();
    } catch (_error) {
      data = null;
    }
    return { status: response.status, data };
  }

  // 刷新令牌只能轮换一次：同一浏览器的多个标签页同时发现令牌过期时用 Web Locks 串行化，
  // 拿到锁后再读 localStorage——若别的标签页已经刷新过，就直接用新令牌，不再拿旧令牌去刷新（会被服务端当作重放而吊销会话）。
  let refreshInFlight = null;

  async function refreshOnce() {
    if (refreshInFlight) return refreshInFlight;
    refreshInFlight = (async () => {
      const run = async () => {
        const state = readAuth();
        if (!state?.refreshToken) return { status: 401, data: null };
        const res = await api("/api/auth/refresh", { method: "POST", auth: false, body: { refreshToken: state.refreshToken } });
        if (res.status === 200) {
          saveAuth(res.data);
          return res;
        }
        const latest = readAuth();
        if (latest?.token && latest.refreshToken !== state.refreshToken) return { status: 200, data: latest };
        if (res.status === 401 || res.status === 403) clearAuth();
        return res;
      };
      return globalThis.navigator?.locks?.request ? navigator.locks.request("voxelyre-auth-refresh", run) : run();
    })().finally(() => {
      refreshInFlight = null;
    });
    return refreshInFlight;
  }

  async function me() {
    let res = await api("/api/auth/me");
    if (res.status === 401) {
      const refreshed = await refreshOnce();
      if (refreshed.status !== 200) return refreshed;
      res = await api("/api/auth/me");
    }
    return res;
  }

  // ---------- 浏览器扩展桥接（PKCE，与沉浸式翻译的扩展同一套流程） ----------
  // 扩展的 content script 在页面加载时注入 window.voxelyreAuth。页面不把令牌交给扩展，只推送一次性授权码：
  // 先问扩展当前登录的是谁，同一个用户就不推（避免每次打开页面都换一个新会话）；否则向扩展要 challenge →
  // 带自己的令牌调 /pkce/authorize 换 code（60 秒单次，绑定用户 + 设备）→ 把 code 交给扩展，
  // 由扩展用 code + verifier 兑换自己的会话。推送时机完全由页面决定；没装扩展时桥接不存在，这里什么都不做。
  function whenBridgeReady() {
    if (window.voxelyreAuth) return Promise.resolve(window.voxelyreAuth);
    return new Promise((resolve) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve(window.voxelyreAuth || null);
      };
      const timer = setTimeout(() => {
        document.removeEventListener(BRIDGE_READY_EVENT, onReady);
        resolve(null);
      }, 3000);
      document.addEventListener(BRIDGE_READY_EVENT, onReady);
    });
  }

  let pushAuthCodePromise = null;

  // openOptions：刚登录/注册成功时为 true——同步完成后让扩展打开设置页的“个人中心”，本页随后由扩展关掉；
  // 只是带着登录态打开页面（restoreSession）时不传，页面留在原地。
  async function pushAuthCodeToExtension({ openOptions = false } = {}) {
    if (pushAuthCodePromise) return pushAuthCodePromise;
    pushAuthCodePromise = (async () => {
      const state = readAuth();
      if (!state?.token) return false;
      const bridge = await whenBridgeReady();
      if (!bridge) return false;
      const openSettings = async () => {
        if (!openOptions) return;
        // 设置页没打开也不影响登录态已同步的事实
        await bridge.send("VOX_AUTH_OPEN_OPTIONS").catch(() => null);
      };
      try {
        const current = await bridge.send("VOX_AUTH_GET_USER");
        const sameUser = current?.loggedIn && state.user?.id != null && current.user?.id === state.user.id;
        if (sameUser) {
          await openSettings();
          return true;
        }
        const { challenge } = await bridge.send("VOX_AUTH_GET_CHALLENGE");
        let res = await api("/api/auth/pkce/authorize", { method: "POST", body: { challenge } });
        if (res.status === 401 && (await refreshOnce()).status === 200) {
          res = await api("/api/auth/pkce/authorize", { method: "POST", body: { challenge } });
        }
        if (res.status !== 200 || !res.data?.code) return false;
        await bridge.send("VOX_AUTH_SUBMIT_CODE", { challenge, code: res.data.code });
        await openSettings();
        return true;
      } catch (error) {
        console.warn("向扩展推送授权码失败", error);
        return false;
      }
    })().finally(() => {
      pushAuthCodePromise = null;
    });
    return pushAuthCodePromise;
  }

  // ---------- UI ----------
  const alertEl = $("#alert");

  function showAlert(message, kind = "warning") {
    if (!alertEl) return;
    alertEl.className = `alert alert-${kind}`;
    alertEl.textContent = message;
    alertEl.hidden = false;
  }

  function hideAlert() {
    if (alertEl) alertEl.hidden = true;
  }

  function formatSeconds(seconds) {
    if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)} 小时`;
    return `${Math.round(seconds / 60)} 分钟`;
  }

  function periodLabel(period) {
    return period === "month" ? "本月" : "今日";
  }

  function quotaRows(user) {
    const quotas = user.quotas || {};
    const rows = [];
    if (quotas.explain) {
      rows.push(`<div class="quota-item"><span>${periodLabel(quotas.explain.period)}场景解析</span><span>${quotas.explain.used} / ${quotas.explain.limit} 次</span></div>`);
    }
    if (quotas.talk) {
      rows.push(`<div class="quota-item"><span>${periodLabel(quotas.talk.period)}AI 实时对话</span><span>${formatSeconds(quotas.talk.used)} / ${formatSeconds(quotas.talk.limit)}</span></div>`);
    }
    return rows.join("");
  }

  function showProfile(card, user, { justLoggedIn = false } = {}) {
    const tierText = user.tier === "vip" ? "VIP 会员" : "免费用户";
    const initial = (user.displayName || user.email || "?").trim().charAt(0).toUpperCase();
    const syncHint = justLoggedIn
      ? "登录成功，正在打开扩展设置…"
      : "登录成功，可以关闭此页面返回插件继续使用。";
    card.innerHTML = `
      <div class="brand">
        <span class="brand-logo"><svg viewBox="0 0 24 24" fill="currentColor"><rect x="3" y="9" width="3" height="6" rx="1.5"/><rect x="8" y="5" width="3" height="14" rx="1.5"/><rect x="13" y="7" width="3" height="10" rx="1.5"/><rect x="18" y="10" width="3" height="4" rx="1.5"/></svg></span>
        <span class="brand-name">听与说 Voxelyre</span>
      </div>
      <div class="profile">
        <div class="avatar">${escapeHTML(initial)}</div>
        <div class="name">${escapeHTML(user.displayName || user.email)}</div>
        <span class="tier ${user.tier === "vip" ? "tier-vip" : "tier-free"}">${tierText}</span>
        <div class="quota-list">${quotaRows(user)}</div>
        <p class="hint" id="ext-sync-hint" style="text-align:center">${syncHint}</p>
        <button class="btn btn-ghost" id="logout" type="button">退出登录</button>
      </div>`;
    const logout = $("#logout");
    if (logout) {
      logout.addEventListener("click", async () => {
        logout.disabled = true;
        // 服务端按设备吊销本浏览器的全部会话（页面 + 扩展）；访问令牌过期时服务端按请求体里的 refreshToken 定位会话
        const refreshToken = readAuth()?.refreshToken;
        await api("/api/auth/logout", { method: "POST", body: { refreshToken } });
        const bridge = await whenBridgeReady();
        if (bridge) await bridge.send("VOX_AUTH_LOGOUT").catch(() => null);
        clearAuth();
        location.reload();
      });
    }
    // 已登录（刚登录 / 刷新令牌 / 打开页面时就已登录）：把一次性授权码推送给扩展（同一用户时扩展会直接跳过）；推不过去就在页面上明说，不要静默
    void pushAuthCodeToExtension({ openOptions: justLoggedIn }).then((ok) => {
      const hint = $("#ext-sync-hint");
      if (!ok && hint) hint.textContent = "已登录，但未同步到扩展：若刚安装或更新过扩展，请刷新本页；未安装请安装后刷新。";
    });
  }

  function escapeHTML(value) {
    return String(value).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  async function restoreSession(card) {
    const state = readAuth();
    if (!state?.token && !state?.refreshToken) return false;
    const res = await me();
    if (res.status === 200 && res.data?.user) {
      showProfile(card, res.data.user);
      return true;
    }
    if (res.status === 403) {
      showAlert(res.data?.message || "账号已被停用", "error");
      clearAuth();
    }
    return false;
  }

  function busy(button, loading, label) {
    button.disabled = loading;
    button.textContent = loading ? label : button.dataset.label;
  }

  function wirePasswordToggle() {
    document.querySelectorAll("[data-toggle='password']").forEach((button) => {
      button.addEventListener("click", () => {
        const input = button.parentElement.querySelector("input");
        input.type = input.type === "password" ? "text" : "password";
      });
    });
  }

  // wireCodeButton 给“获取验证码”按钮挂上发送与倒计时。服务端的 60 秒冷却按邮箱计，
  // 所以邮箱一改就解除倒计时；429 时按服务端给的 retryAfter 继续倒计时。
  function wireCodeButton(button, emailInput, purpose) {
    if (!button || !emailInput) return;
    let timer = null;
    let left = 0;
    const stop = (label) => {
      clearInterval(timer);
      timer = null;
      left = 0;
      button.disabled = false;
      button.textContent = label;
    };
    const start = (seconds) => {
      clearInterval(timer);
      left = seconds;
      const tick = () => {
        left -= 1;
        if (left <= 0) return stop("重新获取");
        button.textContent = `${left}s 后重发`;
      };
      button.disabled = true;
      tick();
      timer = setInterval(tick, 1000);
    };
    emailInput.addEventListener("input", () => {
      if (timer) stop("获取验证码");
    });
    button.addEventListener("click", async () => {
      const email = emailInput.value.trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showAlert("请输入有效的邮箱地址");
      button.disabled = true;
      button.textContent = "发送中…";
      const res = await api("/api/auth/email-code", { method: "POST", auth: false, body: { email, purpose } });
      if (res.status === 200) {
        showAlert(`验证码已发送至 ${email}，10 分钟内有效，请勿泄露给他人。`, "success");
        return start(res.data?.resendAfter || 60);
      }
      button.disabled = false;
      button.textContent = "获取验证码";
      showAlert(res.data?.message || (res.status === 0 ? "网络异常，请稍后重试" : "验证码发送失败，请稍后重试"), res.status === 429 ? "warning" : "error");
      if (res.status === 429) start(res.data?.retryAfter || 60);
    });
  }

  // 忘记密码：在同一张卡片里切到重置表单（邮箱验证码 + 新密码），成功后回到登录表单
  function wireReset() {
    const loginForm = $("#login-form");
    const resetForm = $("#reset-form");
    if (!loginForm || !resetForm) return;
    const showReset = (reset) => {
      loginForm.hidden = reset;
      resetForm.hidden = !reset;
      $("#login-switch").hidden = reset;
      $("#login-aux").hidden = reset;
      $("#reset-switch").hidden = !reset;
      $(".title").textContent = reset ? "重置密码" : "欢迎回来";
      $(".subtitle").textContent = reset ? "通过邮箱验证码设置新密码" : "登录后使用场景解析与 AI 实时对话";
      hideAlert();
    };
    $("#forgot").addEventListener("click", (event) => {
      event.preventDefault();
      showReset(true);
    });
    $("#back-login").addEventListener("click", (event) => {
      event.preventDefault();
      showReset(false);
    });
    wireCodeButton($("#send-reset-code"), $("#reset-email"), "reset");
    resetForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = $("#reset-email").value.trim();
      const code = $("#reset-code").value.trim();
      const password = $("#reset-password").value;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return showAlert("请输入有效的邮箱地址");
      if (!/^\d{6}$/.test(code)) return showAlert("请输入 6 位邮箱验证码");
      if (password.length < 8) return showAlert("密码至少 8 位");
      if (password !== $("#reset-confirm").value) return showAlert("两次输入的密码不一致");
      const button = $("#reset-submit");
      button.dataset.label = "重置密码";
      busy(button, true, "提交中…");
      const res = await api("/api/auth/password/reset", { method: "POST", auth: false, body: { email, code, newPassword: password } });
      busy(button, false);
      if (res.status !== 200) {
        return showAlert(res.data?.message || (res.status === 0 ? "网络异常，请稍后重试" : "重置失败，请稍后重试"), "error");
      }
      resetForm.reset();
      showReset(false);
      showAlert("密码已重置，请使用新密码登录。", "success");
    });
  }

  function wireLegal() {
    const dialog = $("#legal-dialog");
    if (!dialog) return;
    const texts = {
      terms: {
        title: "服务条款",
        body: "听与说 Voxelyre 提供视频字幕、场景解析与 AI 实时对话功能。免费用户与 VIP 用户的可用额度由套餐决定，额度按周期重置。请勿滥用接口或转售账号；违规账号可能被停用。",
      },
      privacy: {
        title: "隐私政策",
        body: "账号服务只保存邮箱、昵称、密码哈希、登录会话和用量额度，用于登录与计费。语音、字幕等学习内容不存放在账号服务中。",
      },
    };
    document.querySelectorAll("[data-legal]").forEach((link) => {
      link.addEventListener("click", (event) => {
        event.preventDefault();
        const text = texts[link.dataset.legal];
        if (!text) return;
        $("#legal-title").textContent = text.title;
        $("#legal-body").textContent = text.body;
        dialog.showModal();
      });
    });
    $("#legal-close").addEventListener("click", () => dialog.close());
  }

  function wireLogin() {
    const card = $("#login-card");
    const form = $("#login-form");
    if (!card || !form) return;
    restoreSession(card);
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const email = $("#email").value.trim();
      const password = $("#password").value;
      if (!email) return showAlert("请输入邮箱");
      if (password.length < 8) return showAlert("密码至少 8 位");
      const button = $("#submit");
      button.dataset.label = "登录";
      busy(button, true, "登录中…");
      const res = await api("/api/auth/login", { method: "POST", auth: false, body: { email, password, deviceId: deviceId() } });
      busy(button, false);
      if (res.status !== 200) {
        return showAlert(res.data?.message || (res.status === 0 ? "网络异常，请稍后重试" : "登录失败"), "error");
      }
      hideAlert();
      saveAuth(res.data);
      showProfile(card, res.data.user, { justLoggedIn: true });
    });
  }

  function wireRegister() {
    const card = $("#register-card");
    const form = $("#register-form");
    if (!card || !form) return;
    restoreSession(card);
    wireCodeButton($("#send-code"), $("#email"), "register");
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const displayName = $("#displayName").value.trim();
      const email = $("#email").value.trim();
      const code = $("#code").value.trim();
      const password = $("#password").value;
      const confirm = $("#confirm").value;
      if (!email) return showAlert("请输入邮箱");
      if (!/^\d{6}$/.test(code)) return showAlert("请输入 6 位邮箱验证码");
      if (password.length < 8) return showAlert("密码至少 8 位");
      if (password !== confirm) return showAlert("两次输入的密码不一致");
      const button = $("#submit");
      button.dataset.label = "注册";
      busy(button, true, "注册中…");
      const res = await api("/api/auth/register", {
        method: "POST",
        auth: false,
        body: { email, password, displayName, code, deviceId: deviceId() },
      });
      busy(button, false);
      if (res.status !== 200) {
        return showAlert(res.data?.message || (res.status === 0 ? "网络异常，请稍后重试" : "注册失败"), "error");
      }
      hideAlert();
      saveAuth(res.data);
      showProfile(card, res.data.user, { justLoggedIn: true });
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    wirePasswordToggle();
    wireLegal();
    wireLogin();
    wireReset();
    wireRegister();
  });
})();
