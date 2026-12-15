// Voxelyre 登录页 ↔ 扩展 的账号桥接脚本（由 manifest 声明为 MAIN world 的 content script，在 voxelyre.com 页面主世界执行）。
// 参照沉浸式翻译的 browser-bridge/inject.js：页面与 content script 之间用 document 上的 CustomEvent 对话，
// 这里只负责按 id 配对请求/响应；消息由 auth-content.js 转发给 service worker（流程说明见 background.js）。
//
// 页面侧用法（没有安装扩展时 window.voxelyreAuth 不存在，页面应视为桥接不可用）：
//   const current = await window.voxelyreAuth.send("VOX_AUTH_GET_USER");          // 扩展当前登录的用户，同一用户就不必再推送
//   const { challenge } = await window.voxelyreAuth.send("VOX_AUTH_GET_CHALLENGE");
//   await window.voxelyreAuth.send("VOX_AUTH_SUBMIT_CODE", { challenge, code });
//   await window.voxelyreAuth.send("VOX_AUTH_OPEN_OPTIONS");                         // 刚登录/注册时：让扩展打开设置页“个人中心”并关掉本页
//   await window.voxelyreAuth.send("VOX_AUTH_LOGOUT");                             // 页面退出时同步清掉扩展的登录态
(function () {
  "use strict";
  if (window.voxelyreAuth) return;

  const TO_CONTENT = "vox-auth-to-content-script"; // 页面 -> content script（请求）
  const TO_PAGE = "vox-auth-to-page"; // content script -> 页面（响应）
  const READY_EVENT = "vox-auth-bridge-ready"; // 本脚本加载完成后派发，页面据此得知扩展存在
  const REQUEST_TIMEOUT_MS = 15 * 1000;

  const pending = new Map();
  const listeners = new Set();
  let seq = 0;

  function send(type, payload) {
    return new Promise((resolve, reject) => {
      const id = `${Date.now()}-${++seq}-${Math.random().toString(36).slice(2, 8)}`;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error("extension bridge timeout"));
      }, REQUEST_TIMEOUT_MS);
      pending.set(id, {
        resolve: (data) => { clearTimeout(timer); resolve(data); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      document.dispatchEvent(new CustomEvent(TO_CONTENT, { detail: { id, type, payload: payload || {} } }));
    });
  }

  function onMessage(handler) {
    listeners.add(handler);
    return () => listeners.delete(handler);
  }

  document.addEventListener(TO_PAGE, (event) => {
    const detail = event.detail;
    if (!detail || typeof detail !== "object") return;
    if (detail.id) {
      const waiter = pending.get(detail.id);
      if (!waiter) return;
      pending.delete(detail.id);
      if (detail.ok) waiter.resolve(detail.data);
      else waiter.reject(Object.assign(new Error(detail.error || "extension bridge error"), { code: detail.code || "" }));
      return;
    }
    if (typeof detail.type !== "string") return;
    for (const handler of listeners) {
      try {
        handler(detail.type, detail.payload);
      } catch (_error) {
        // 页面监听器的异常不影响桥本身
      }
    }
  });

  window.voxelyreAuth = { send, onMessage };
  document.dispatchEvent(new CustomEvent(READY_EVENT));
})();
