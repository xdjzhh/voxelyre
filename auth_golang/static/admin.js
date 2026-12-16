// 后台管理页脚本。令牌读写与 app.js 使用同一份 localStorage（micro-english-auth），
// 管理员在 /login 登录后打开 /admin 即可。页面受 CSP 限制：不使用内联脚本和内联事件。
(function () {
  "use strict";

  const AUTH_KEY = "micro-english-auth";
  const DEVICE_KEY = "ll_device_id";
  const $ = (selector) => document.querySelector(selector);
  const state = { page: 1, size: 20, total: 0, query: "", plans: [] };
  const tierNames = { free: "免费用户", vip: "VIP 用户" };
  const kindNames = { explain: "场景解析（次）", talk: "AI 实时对话（秒）" };

  function readAuth() {
    try {
      return JSON.parse(localStorage.getItem(AUTH_KEY) || "null");
    } catch (_error) {
      return null;
    }
  }

  function saveAuth(data) {
    const previous = readAuth() || {};
    const next = {
      ...previous,
      token: data.token,
      refreshToken: data.refreshToken || previous.refreshToken,
      authSessionId: data.authSessionId || previous.authSessionId || "",
      user: data.user || previous.user,
      deviceId: data.deviceId || previous.deviceId || localStorage.getItem(DEVICE_KEY) || "",
      updatedAt: Date.now(),
      refreshedAt: Date.now(),
    };
    localStorage.setItem(AUTH_KEY, JSON.stringify(next));
    return next;
  }

  function clearAuth() {
    localStorage.removeItem(AUTH_KEY);
  }

  // 后台接口（/api/admin/*）前有 nginx basic-auth：请求一旦自带 Authorization 头，浏览器就不会附上缓存的
  // basic-auth 凭据，nginx 回 401 并反复弹密码框。所以这类请求不发 Authorization，登录态由访问 Cookie
  // （vx_access，HttpOnly）带给 auth；其他接口照旧用 Bearer 头。
  async function api(path, options = {}) {
    const auth = readAuth();
    const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
    if (options.auth !== false && auth?.token && !path.startsWith("/api/admin/")) headers.Authorization = `Bearer ${auth.token}`;
    try {
      const response = await fetch(path, {
        method: options.method || "GET",
        headers,
        credentials: "include",
        body: options.body ? JSON.stringify(options.body) : undefined,
      });
      let data = null;
      try {
        data = await response.json();
      } catch (_error) {
        data = null;
      }
      return { status: response.status, data };
    } catch (_error) {
      return { status: 0, data: null };
    }
  }

  // refresh token 是一次性轮换的：并发 401 必须共用同一次刷新，否则后到的刷新会失败并把会话吊销。
  let refreshing = null;
  function refreshOnce() {
    if (!refreshing) {
      refreshing = doRefresh().finally(() => {
        refreshing = null;
      });
    }
    return refreshing;
  }

  async function doRefresh() {
    const auth = readAuth();
    if (!auth?.refreshToken) return { status: 401, data: null };
    const res = await api("/api/auth/refresh", {
      method: "POST",
      auth: false,
      body: { refreshToken: auth.refreshToken, deviceId: auth.deviceId || localStorage.getItem(DEVICE_KEY) || "" },
    });
    if (res.status === 200) saveAuth(res.data);
    else if (res.status === 401 || res.status === 403) clearAuth();
    return res;
  }

  // 访问令牌过期（401）时刷新一次再重试；仍然 401 则回到登录页。
  async function request(path, options) {
    let res = await api(path, options);
    if (res.status === 401 && options?.auth !== false) {
      const refreshed = await refreshOnce();
      if (refreshed.status === 200) res = await api(path, options);
      else location.href = "/login";
    }
    return res;
  }

  // ---------- 提示条 ----------

  function showAlert(message, kind = "error") {
    const alertEl = $("#alert");
    alertEl.className = `alert alert-${kind}`;
    alertEl.textContent = message;
    alertEl.hidden = false;
  }

  function flash(message) {
    showAlert(message, "success");
    setTimeout(() => {
      $("#alert").hidden = true;
    }, 3000);
  }

  function escapeHTML(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  }

  function formatTime(iso) {
    if (!iso) return "—";
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString("zh-CN", { hour12: false });
  }

  function formatSeconds(seconds) {
    if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)} 小时`;
    if (seconds >= 60) return `${Math.round(seconds / 60)} 分钟`;
    return `${seconds} 秒`;
  }

  // ---------- 弹窗 ----------

  // openDialog 弹出带单行输入（可选下拉）的对话框：确定返回 { value, choice }，取消或按 Esc 返回 null。
  // choice 是下拉选项的 value；没有下拉时为 undefined。
  function openDialog({ title, body, placeholder = "", type = "text", value = "", select = null }) {
    return new Promise((resolve) => {
      const dialog = $("#action-dialog");
      const input = $("#action-input");
      const selectEl = $("#action-select");
      $("#action-title").textContent = title;
      $("#action-body").textContent = body;
      input.type = type;
      input.placeholder = placeholder;
      input.value = value;
      if (select) {
        selectEl.innerHTML = select.map((option) => `<option value="${escapeHTML(option.value)}">${escapeHTML(option.label)}</option>`).join("");
        selectEl.hidden = false;
      } else {
        selectEl.innerHTML = "";
        selectEl.hidden = true;
      }
      let settled = false;
      const finish = (result) => {
        if (settled) return;
        settled = true;
        $("#action-ok").removeEventListener("click", onOk);
        $("#action-cancel").removeEventListener("click", onCancel);
        dialog.removeEventListener("close", onClose);
        if (dialog.open) dialog.close();
        resolve(result);
      };
      const onOk = () => finish({ value: input.value.trim(), choice: select ? selectEl.value : undefined });
      const onCancel = () => finish(null);
      const onClose = () => finish(null);
      $("#action-ok").addEventListener("click", onOk);
      $("#action-cancel").addEventListener("click", onCancel);
      dialog.addEventListener("close", onClose);
      input.onkeydown = (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          onOk();
        }
      };
      dialog.showModal();
      input.focus();
      input.select();
    });
  }

  // ask 是只需要一个输入框的场景：确定返回输入值（字符串），取消返回 null。
  function ask(options) {
    return openDialog(options).then((result) => (result ? result.value : null));
  }

  // ---------- 套餐 ----------

  async function loadPlans() {
    const res = await request("/api/admin/plans");
    if (res.status !== 200) return showAlert(res.data?.message || "套餐加载失败");
    state.plans = res.data.plans || [];
    renderPlans();
  }

  function renderPlans() {
    const grid = $("#plans-grid");
    grid.innerHTML = "";
    const order = [
      ["free", "explain"], ["free", "talk"], ["vip", "explain"], ["vip", "talk"],
    ];
    order.forEach(([tier, kind]) => {
      const current = state.plans.find((p) => p.tier === tier && p.kind === kind) || { period: "day", limitValue: 0 };
      const box = document.createElement("div");
      box.className = "plan-box";
      box.dataset.plan = `${tier}:${kind}`;
      box.innerHTML = `
        <div style="font-weight:600;margin-bottom:8px">${escapeHTML(tierNames[tier])} · ${escapeHTML(kindNames[kind])}</div>
        <label>重置周期
          <select data-field="period">
            <option value="day"${current.period === "day" ? " selected" : ""}>每天</option>
            <option value="month"${current.period === "month" ? " selected" : ""}>每月</option>
          </select>
        </label>
        <label>额度（talk 填秒数，3600 秒 = 1 小时）
          <input data-field="limitValue" type="number" min="0" max="1000000000" step="1" value="${Number(current.limitValue) || 0}">
        </label>`;
      grid.appendChild(box);
    });
  }

  async function savePlans() {
    const plans = [];
    for (const box of document.querySelectorAll("[data-plan]")) {
      const [tier, kind] = box.dataset.plan.split(":");
      const limitValue = Number(box.querySelector('[data-field="limitValue"]').value);
      if (!Number.isInteger(limitValue) || limitValue < 0) return showAlert("额度必须是非负整数");
      plans.push({ tier, kind, period: box.querySelector('[data-field="period"]').value, limitValue });
    }
    const button = $("#plans-save");
    button.disabled = true;
    const res = await request("/api/admin/plans", { method: "PUT", body: { plans } });
    button.disabled = false;
    if (res.status !== 200) return showAlert(res.data?.message || "保存失败");
    state.plans = res.data.plans || plans;
    renderPlans();
    flash("套餐已保存，立即对新请求生效");
    await loadAudit();
  }

  // ---------- 用户 ----------

  async function loadUsers() {
    const params = new URLSearchParams({ page: state.page, size: state.size });
    if (state.query) params.set("q", state.query);
    const res = await request(`/api/admin/users?${params}`);
    if (res.status !== 200) return showAlert(res.data?.message || "用户列表加载失败");
    state.total = res.data.total || 0;
    renderUsers(res.data.items || []);
  }

  function quotaCell(quota) {
    if (!quota) return "—";
    const period = quota.period === "month" ? "本月" : "今日";
    return `${period} ${quota.used} / ${quota.limit}`;
  }

  function renderUsers(items) {
    const tbody = $("#users");
    tbody.innerHTML = "";
    if (items.length === 0) {
      const row = document.createElement("tr");
      row.innerHTML = '<td colspan="8" style="text-align:center;color:#6b7280">没有符合条件的用户</td>';
      tbody.appendChild(row);
    }
    items.forEach((u) => {
      const quotas = u.quotas || {};
      const tier = u.tier === "vip" ? "VIP 会员" : "免费用户";
      const row = document.createElement("tr");
      row.innerHTML = `
        <td>${escapeHTML(u.email)}${u.role === "admin" ? ' <span class="tier tier-free">管理员</span>' : ""}</td>
        <td>${escapeHTML(u.displayName)}</td>
        <td><span class="tier ${u.tier === "vip" ? "tier-vip" : "tier-free"}">${tier}</span></td>
        <td>${formatTime(u.vipExpiresAt)}</td>
        <td>${quotaCell(quotas.explain)}</td>
        <td>${quotaCell(quotas.talk)}</td>
        <td>${u.banned ? `已封禁（${escapeHTML(u.bannedReason || "未填写原因")}）` : "正常"}</td>
        <td>
          <div class="row-actions">
            <button class="btn btn-ghost btn-sm" type="button" data-action="vip" data-id="${escapeHTML(u.id)}">VIP</button>
            <button class="btn ${u.banned ? "btn-ghost" : "btn-danger"} btn-sm" type="button" data-action="ban" data-id="${escapeHTML(u.id)}" data-banned="${u.banned ? "1" : "0"}">${u.banned ? "解封" : "封禁"}</button>
            <button class="btn btn-ghost btn-sm" type="button" data-action="password" data-id="${escapeHTML(u.id)}">重置密码</button>
            <button class="btn btn-ghost btn-sm" type="button" data-action="quota" data-id="${escapeHTML(u.id)}">额度</button>
          </div>
        </td>`;
      tbody.appendChild(row);
    });
    const pages = Math.max(Math.ceil(state.total / state.size), 1);
    $("#pager-info").textContent = `共 ${state.total} 人 · 第 ${state.page} / ${pages} 页`;
    $("#prev").disabled = state.page <= 1;
    $("#next").disabled = state.page >= pages;
  }

  async function act(path, body, successMessage) {
    const res = await request(path, { method: "POST", body });
    if (res.status !== 200) return showAlert(res.data?.message || "操作失败");
    flash(successMessage);
    await Promise.all([loadUsers(), loadAudit()]);
  }

  async function onUserAction(button) {
    const id = button.dataset.id;
    switch (button.dataset.action) {
      case "vip": {
        const value = await ask({
          title: "设置 VIP 到期时间",
          body: "输入天数（如 30，从现在起算）或到期时间（如 2026-12-31）；留空则取消 VIP。",
          placeholder: "30 或 2026-12-31",
        });
        if (value === null) return;
        if (value === "") return act(`/api/admin/users/${id}/vip`, {}, "已取消该用户的 VIP");
        if (/^\d+$/.test(value)) return act(`/api/admin/users/${id}/vip`, { days: Number(value) }, `VIP 已延长 ${value} 天`);
        const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T23:59:59`) : new Date(value);
        if (Number.isNaN(date.getTime())) return showAlert("无法识别的日期格式");
        return act(`/api/admin/users/${id}/vip`, { expiresAt: date.toISOString() }, "VIP 到期时间已更新");
      }
      case "ban": {
        if (button.dataset.banned === "1") {
          const value = await ask({ title: "解封账号", body: "解封后该用户可以重新登录，之前的登录会话仍然失效。", placeholder: "输入“解封”确认" });
          if (value !== "解封") return;
          return act(`/api/admin/users/${id}/ban`, { banned: false, reason: "" }, "已解封");
        }
        const reason = await ask({ title: "封禁账号", body: "封禁后该用户立即无法登录，所有在用接口在下一次续租时被切断。", placeholder: "封禁原因（可选）" });
        if (reason === null) return;
        return act(`/api/admin/users/${id}/ban`, { banned: true, reason }, "已封禁");
      }
      case "password": {
        const password = await ask({ title: "重置密码", body: "输入新密码（8 到 128 位）。该用户的所有登录会话会被吊销。", placeholder: "新密码", type: "password" });
        if (password === null) return;
        if (password.length < 8 || password.length > 128) return showAlert("密码长度需在 8 到 128 位之间");
        return act(`/api/admin/users/${id}/password`, { password }, "密码已重置，该用户需要重新登录");
      }
      case "quota": {
        // 把本期已用量设为绝对值：填 0 或留空就是清零；下一个周期照常归零，不影响套餐本身。
        const result = await openDialog({
          title: "调整额度",
          body: "把该用户本期已用量设为指定值，立即生效；填 0 或留空即清零。",
          select: [
            { value: "explain", label: "场景解析（次）" },
            { value: "talk", label: "AI 实时对话（秒）" },
          ],
          placeholder: "本期已用（留空 = 清零）",
          type: "number",
          value: "0",
        });
        if (result === null) return;
        const used = result.value === "" ? 0 : Number(result.value);
        if (!Number.isInteger(used) || used < 0) return showAlert("已用量必须是非负整数");
        const label = result.choice === "talk" ? "AI 实时对话" : "场景解析";
        return act(`/api/admin/users/${id}/quota`, { kind: result.choice, used }, `${label}本期已用量已设为 ${used}`);
      }
      default:
    }
  }

  // ---------- 最近操作（admin_audit 流水，后台页面与命令行共用） ----------

  const actionNames = { vip: "设置 VIP", password: "重置密码", quota: "调整额度", plans: "修改套餐" };
  const periodNames = { day: "每天", month: "每月" };

  function actionLabel(item) {
    if (item.action === "ban") return item.detail?.banned ? "封禁" : "解封";
    return actionNames[item.action] || item.action;
  }

  function describeDetail(item) {
    const detail = item.detail || {};
    switch (item.action) {
      case "vip":
        return detail.expiresAt ? `到期 ${formatTime(detail.expiresAt)}` : "取消 VIP";
      case "ban":
        return detail.banned ? `原因：${detail.reason || "未填写"}` : "—";
      case "password":
        return "已更换密码并吊销全部会话";
      case "quota":
        return `${detail.kind === "talk" ? "AI 实时对话" : "场景解析"}本期已用设为 ${detail.used}`;
      case "plans":
        return (detail.plans || [])
          .map((p) => `${p.tier}/${p.kind} ${periodNames[p.period] || p.period} ${p.limitValue}`)
          .join("；");
      default:
        return JSON.stringify(detail);
    }
  }

  async function loadAudit() {
    const res = await request("/api/admin/audit?limit=50");
    if (res.status !== 200) return showAlert(res.data?.message || "操作记录加载失败");
    renderAudit(res.data.items || []);
  }

  function renderAudit(items) {
    const tbody = $("#audit");
    tbody.innerHTML = "";
    if (items.length === 0) {
      const row = document.createElement("tr");
      row.innerHTML = '<td colspan="6" style="text-align:center;color:#6b7280">还没有操作记录</td>';
      tbody.appendChild(row);
      return;
    }
    items.forEach((item) => {
      const row = document.createElement("tr");
      row.innerHTML = `
        <td style="white-space:nowrap">${formatTime(item.createdAt)}</td>
        <td>${escapeHTML(item.adminEmail || item.adminId)}</td>
        <td>${escapeHTML(actionLabel(item))}</td>
        <td>${escapeHTML(item.targetEmail || "—")}</td>
        <td>${escapeHTML(describeDetail(item))}</td>
        <td>${escapeHTML(item.ip || "—")}</td>`;
      tbody.appendChild(row);
    });
  }

  // ---------- 启动 ----------

  async function boot() {
    const auth = readAuth();
    if (!auth?.token && !auth?.refreshToken) {
      location.href = "/login";
      return;
    }
    const res = await request("/api/auth/me");
    if (res.status !== 200) {
      if (res.status === 403) {
        showAlert(res.data?.message || "账号不可用", "error");
      } else if (res.status !== 401) {
        showAlert("无法连接账号服务，请稍后刷新", "error");
      }
      return;
    }
    const user = res.data.user;
    if (user.role !== "admin") {
      showAlert("当前账号不是管理员，无法使用后台。");
      return;
    }
    saveAuth({ token: auth.token, user });
    $("#whoami").textContent = `${user.email}`;
    await loadPlans();
    await loadUsers();
    await loadAudit();
  }

  function wire() {
    $("#plans-save").addEventListener("click", savePlans);
    $("#search").addEventListener("click", async () => {
      state.query = $("#q").value.trim();
      state.page = 1;
      await loadUsers();
    });
    $("#q").addEventListener("keydown", (event) => {
      if (event.key === "Enter") $("#search").click();
    });
    $("#prev").addEventListener("click", async () => {
      if (state.page > 1) {
        state.page -= 1;
        await loadUsers();
      }
    });
    $("#next").addEventListener("click", async () => {
      const pages = Math.max(Math.ceil(state.total / state.size), 1);
      if (state.page < pages) {
        state.page += 1;
        await loadUsers();
      }
    });
    $("#users").addEventListener("click", (event) => {
      const button = event.target.closest("button[data-action]");
      if (button) void onUserAction(button);
    });
    $("#logout").addEventListener("click", async () => {
      await api("/api/auth/logout", { method: "POST" });
      clearAuth();
      location.href = "/login";
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    wire();
    void boot();
  });
})();
