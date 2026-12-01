// Browser-facing gateway. Change VOXELYRE_GATEWAY_WS_BASE when the gateway
// moves from the local machine to the production domain. The HTTP base used
// by dictionary lookups is derived from it (ws→http, wss→https).
globalThis.VOXELYRE_GATEWAY_WS_BASE = "ws://127.0.0.1";
globalThis.VOXELYRE_GATEWAY_HTTP_BASE = globalThis.VOXELYRE_GATEWAY_WS_BASE.replace(/^ws/, "http");
globalThis.VOXELYRE_ASR_WS = `${globalThis.VOXELYRE_GATEWAY_WS_BASE}/asr/ws`;
globalThis.VOXELYRE_REALTIME_TALK_WS = `${globalThis.VOXELYRE_GATEWAY_WS_BASE}/realtime/ws`;
// LanguageResources 查词接口，经 Nginx 的 /languageResource/ 前缀暴露。
globalThis.VOXELYRE_DICT_API = `${globalThis.VOXELYRE_GATEWAY_HTTP_BASE}/languageResource/api`;
// 单词读音：有道词典内部接口（沉浸式翻译同款）。免费但非公开服务接口，可能变动。
globalThis.VOXELYRE_DICTVOICE_URL = "https://dict.youdao.com/dictvoice";
