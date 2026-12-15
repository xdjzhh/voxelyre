// Voxelyre 登录页的账号桥接（content script，只在 voxelyre.com 页面加载）：
// auth-bridge.js 由 manifest 以 MAIN world 的 content script 直接注入页面主世界（不走 <script src>，登录页的 CSP script-src 'self' 管不到它），
// 本脚本在隔离世界里负责 页面 ↔ service worker 之间转发账号消息。
//
// 页面 → 扩展：VOX_AUTH_GET_USER / VOX_AUTH_GET_CHALLENGE / VOX_AUTH_SUBMIT_CODE / VOX_AUTH_OPEN_OPTIONS / VOX_AUTH_LOGOUT（原样转发给 service worker，响应原路返回）
// 扩展 → 页面：没有。推送时机完全由页面决定（登录后 / 带着登录态加载时），扩展不向页面索要授权码。
(function () {
  "use strict";
  // service worker 兜底补注入时本脚本可能再执行一次，监听器只挂一份
  if (globalThis.__voxAuthContentWired) return;
  globalThis.__voxAuthContentWired = true;
  const TO_CONTENT = "vox-auth-to-content-script";
  const TO_PAGE = "vox-auth-to-page";

  function postToPage(message) {
    document.dispatchEvent(new CustomEvent(TO_PAGE, { detail: message }));
  }

  document.addEventListener(TO_CONTENT, (event) => {
    const detail = event.detail;
    if (!detail || typeof detail !== "object" || typeof detail.type !== "string") return;
    const payload = detail.payload && typeof detail.payload === "object" ? detail.payload : {};
    const fail = (error, code = "") => postToPage({ id: detail.id, ok: false, error, code });
    try {
      chrome.runtime.sendMessage({ type: detail.type, ...payload }, (response) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          fail(runtimeError.message);
          return;
        }
        if (response && response.ok === false) {
          fail(response.error || "extension bridge error", response.code);
          return;
        }
        postToPage({ id: detail.id, ok: true, data: response || null });
      });
    } catch (error) {
      // 扩展刚被重载时旧 content script 的上下文已失效
      fail(error.message || String(error));
    }
  });
})();
