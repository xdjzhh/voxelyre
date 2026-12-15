// 网关与账号站点的地址。切换环境只改下面 ENV 这一行：
//   "production" → 线上 voxelyre.com（HTTPS / WSS）
//   "local"      → 本机 nginx（HTTP / WS，127.0.0.1:80，即 docker/45-select-site.sh 选的 dev-http.conf）
// 网关地址（ASR / 实时对话 / 查词）与账号站点（登录页、/api/auth/*）都从这里派生。
// manifest.json 的 host_permissions 是静态的，两种环境的域名都已列出，切换时不用改它。
(() => {
  const ENV = "production";
  const ORIGINS = {
    production: { ws: "wss://voxelyre.com", http: "https://voxelyre.com" },
    local: { ws: "ws://127.0.0.1", http: "http://127.0.0.1" },
  };
  const env = ORIGINS[ENV] ? ENV : "production";
  const origin = ORIGINS[env];

  globalThis.VOXELYRE_ENV = env;
  globalThis.VOXELYRE_GATEWAY_WS_BASE = origin.ws;
  globalThis.VOXELYRE_GATEWAY_HTTP_BASE = origin.http;
  // 账号站点（登录页 / 注册 / 管理 / API）与网关同源，由 nginx 转给鉴权服务
  globalThis.VOXELYRE_AUTH_ORIGIN = origin.http;
  globalThis.VOXELYRE_ASR_WS = `${origin.ws}/asr/ws`;
  globalThis.VOXELYRE_REALTIME_TALK_WS = `${origin.ws}/realtime/ws`;
  // LanguageResources 查词接口，经 Nginx 的 /languageResource/ 前缀暴露。
  globalThis.VOXELYRE_DICT_API = `${origin.http}/languageResource/api`;
})();
// 单词读音：有道词典内部接口（沉浸式翻译同款）。免费但非公开服务接口，可能变动。
globalThis.VOXELYRE_DICTVOICE_URL = "https://dict.youdao.com/dictvoice";
