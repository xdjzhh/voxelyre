// TinyASR（Telegram 开源，GPL-3.0）WebAssembly 引擎封装。
// 官方 wasm 导出的是纯 C ABI（无 wasm-bindgen 胶水），JS 侧需自己完成：
//   1. 实例化（单线程版：扩展页面没有 crossOriginIsolated，拿不到 SharedArrayBuffer，
//      官方的多线程 helper 在这里不可用。注意官方 README 的 ~65× 实时是 M5 Pro 上 file 模式的
//      数字；流式 session 按设计会用满 CPU 预算刷新 partial，普通桌面 CPU 上只有 1–2× 实时余量）
//   2. 内存分配/释放（tinyasr_alloc / tinyasr_dealloc）
//   3. 资源加载：模型 .tzf.gz、Silero VAD .onnx.gz、tinypar 段落模型 .tpar.gz
//      均以 gzip 形式随扩展分发，首次使用时用 DecompressionStream 解压
//   4. 会话：tinyasr_session_new → push(f32 PCM) 返回 JSON 事件串 → finish/free
// 装配逻辑参照官方 web demo（web/index.html）的 threads-src / worker-src 两段。

const BASE = new URL("./", import.meta.url);
// 语言 → 语言包映射（全部 38 个官方语言包）。来源：官方 demo web/index.html
// 的 MODELS 列表 + en-fa 包内嵌语言表（官方 demo 未列 en-fa）。代码必须照抄
// 官方精确写法（大小写混用：uz-Latn / sr_latn / no-Bokmål），sessionNew 按
// 字符串匹配。与 popup.js 的 LANG_TABLE 保持同步。
const LANG_PACKS = {
  // en-ru-uk（随扩展内置）
  en: "en-ru-uk", ru: "en-ru-uk", uk: "en-ru-uk",
  // en-es-it-pt / en-km / fr-de
  es: "en-es-it-pt", it: "en-es-it-pt", pt: "en-es-it-pt",
  km: "en-km",
  fr: "fr-de", de: "fr-de",
  // en-fa 包（语言表：en + fa）与 fa / en-ru-uk 完全重叠，UI 不单列，
  // 需要时仍可经网关安装后直接用（LANG_PACKS 不给它独立语言）。
  fa: "fa",
  // ar（标准 + 11 种方言变体）
  ar: "ar", "ar-EG": "ar", "ar-Levantine": "ar", "ar-Gulf": "ar", "ar-IQ": "ar",
  "ar-MA": "ar", "ar-DZ": "ar", "ar-TN": "ar", "ar-LY": "ar", "ar-SD": "ar", "ar-YE": "ar", "ar-MR": "ar",
  id: "id-ms", ms: "id-ms",
  he: "he",
  tr: "tr-az", az: "tr-az",
  // 东亚
  "zh-Hans": "zh", "zh-Hant": "zh",
  yue: "yue",
  ja: "ja", "ja-Hira": "ja", "ja-Kana": "ja",
  ko: "ko",
  // 南亚 / 东南亚
  hi: "hi-mr-ur", "hi-Deva": "hi-mr-ur", mr: "hi-mr-ur", "mr-Deva": "hi-mr-ur", ur: "hi-mr-ur",
  gu: "gu-bn-pa-si-or-as", pa: "gu-bn-pa-si-or-as", si: "gu-bn-pa-si-or-as", or: "gu-bn-pa-si-or-as", as: "gu-bn-pa-si-or-as",
  bn: "bn", // 孟加拉语用官方单语包（混语包里的 bn 冗余）
  ta: "ta-te-kn-ml", te: "ta-te-kn-ml", kn: "ta-te-kn-ml", ml: "ta-te-kn-ml",
  th: "th-lo", lo: "th-lo",
  vi: "vi", my: "my",
  // 中亚
  kk: "kk-ky", ky: "kk-ky",
  "uz-Latn": "uz", "uz-Latin-Russian": "uz", "uz-Cyrl": "uz",
  mn: "mn", tg: "tg", tk: "tk",
  tt: "tt-ba", ba: "tt-ba",
  // 欧洲
  pl: "pl-cs-sk", cs: "pl-cs-sk", sk: "pl-cs-sk",
  bg: "bg-sr-hr-bs-sl-mk", sr: "bg-sr-hr-bs-sl-mk", sr_latn: "bg-sr-hr-bs-sl-mk",
  hr: "bg-sr-hr-bs-sl-mk", bs: "bg-sr-hr-bs-sl-mk", sl: "bg-sr-hr-bs-sl-mk", mk: "bg-sr-hr-bs-sl-mk",
  nl: "nl-sv-no-da-is-af", sv: "nl-sv-no-da-is-af", "no-Bokmål": "nl-sv-no-da-is-af",
  "no-Nynorsk": "nl-sv-no-da-is-af", da: "nl-sv-no-da-is-af", is: "nl-sv-no-da-is-af", af: "nl-sv-no-da-is-af",
  hu: "hu-fi-et", fi: "hu-fi-et", et: "hu-fi-et",
  ro: "ro-sq", sq: "ro-sq",
  el: "el", ka: "ka-hy", hy: "ka-hy",
  lt: "lt-lv", lv: "lt-lv", be: "be",
  // 其他
  "ku-Kurmanji": "ku", "ku-Sorani": "ku",
  am: "am",
};

let x = null;           // wasm exports
let vad = null;         // Silero VAD 字节
let para = null;        // tinypar 字节（可选，缺失不影响识别）
let model = 0;          // tinyasr_models 指针
let modelPromise = null;
let curPack = null;     // 当前已加载的语言包名
const BEAM = 4;         // 二遍全上下文 beam 宽度：库默认值 4（流式文本恒为 greedy）。官方 demo 用 1 换
                        // 速度（4 慢 ~20%），字幕场景精度优先。
// 库的低负载模式（tinyasr_session_new 第 5 参）。i7-12700 实测流式 session RTF 0.75→0.42，定稿文本逐字节
// 不变：句中实时刷新间隔 0.32s→0.64s 且改用 greedy；重解码占空比上限 1/3→1/4；端点检测只在停顿
// 0.48s 时查一次、只看最近 10s。句子定稿与 finish 的 pass 仍用完整 BEAM。
const LOW_CPU = 1;

// 语言包网关：走云端域名（voxelyre.com 经 frp 隧道回落到本机 docker 网关），
// 扩展分发到其他机器后也能装语言包；127.0.0.1:8765 只在本机可达。
// /asr/ 路径在 nginx 有登录鉴权（auth_request），请求必须带扩展登录令牌。
const PACK_GATEWAY = "https://voxelyre.com/asr";
async function packInstalled(pack) {
  try {
    const head = await fetch(new URL(`${pack}.tzf.gz`, BASE), { method: "HEAD" });
    return head.ok;
  } catch (_e) {
    return false;
  }
}
// /asr/ 路径经 nginx 登录鉴权：请求带扩展自己的令牌（Authorization 头，与 background 的 fetch 约定一致）。
// 令牌由 host 随 session.start 下发——worker 里读不到 chrome.storage。
async function ensurePackAvailable(pack, auth) {
  if (await packInstalled(pack)) return;
  const resp = await fetch(`${PACK_GATEWAY}/packs/install?pack=${encodeURIComponent(pack)}`, {
    method: "POST",
    headers: auth ? { Authorization: `Bearer ${auth}` } : {},
  });
  const body = await resp.json().catch(() => null);
  if (!resp.ok || !body?.ok) {
    const hint = resp.status === 401 ? "，请先在扩展中登录" : "";
    throw new Error(`语言包 ${pack} 安装失败（${PACK_GATEWAY} 返回 ${body?.error || resp.status}${hint}）`);
  }
  if (!(await packInstalled(pack))) throw new Error(`语言包 ${pack} 安装后仍不可见（网关目标目录与扩展目录不一致？）`);
}

// ---------- wasm 内存辅助 ----------
const mem = () => new Uint8Array(x.memory.buffer);
function str(p) {
  if (!p) return null;
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.slice(p, e));
}
function put(b) {
  const p = x.tinyasr_alloc(b.length);
  mem().set(b, p);
  return [p, b.length];
}
function free([p, n]) {
  x.tinyasr_dealloc(p, n);
}
// 把 f32 PCM 拷进 wasm 线性内存执行 f，结束后释放
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(x.memory.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}

// ---------- 资源加载 ----------
async function gunzip(buf) {
  const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (b[0] !== 0x1f || b[1] !== 0x8b) return buf;
  return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
}
async function fetchGz(name) {
  const response = await fetch(new URL(name, BASE));
  if (!response.ok) throw new Error(`无法加载 TinyASR 资源 ${name}: ${response.status}`);
  return gunzip(await response.arrayBuffer());
}

// 实例化 wasm：优先 relaxed-SIMD 版（同结果，更快），不支持则退回基础版
async function instantiate() {
  const now = () => performance.now() / 1000;
  for (const name of ["tinyasr-relaxed.wasm", "tinyasr.wasm"]) {
    const bytes = await fetch(new URL(name, BASE)).then((r) => {
      if (!r.ok) throw new Error(`无法加载 TinyASR 运行时 ${name}: ${r.status}`);
      return r.arrayBuffer();
    });
    if (!WebAssembly.validate(bytes)) continue;
    x = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { now } }).exports;
    return;
  }
  throw new Error("当前浏览器不支持 TinyASR 所需的 WebAssembly SIMD 特性");
}

// 懒加载：首次用时解压模型；同包常驻，跨语言包切换时先摘除旧包再加载新包
async function ensureLoaded(lang = "en", auth = "") {
  const pack = LANG_PACKS[lang] || "en-ru-uk";
  if (model && curPack === pack) return modelPromise;
  if (model) {
    // 换语言包：释放旧包张量（调用方保证此时无活动会话），wasm 实例复用
    try { x.tinyasr_free(model); } catch (_e) {}
    model = 0;
    modelPromise = null;
  }
  modelPromise ??= (async () => {
    const t0 = performance.now();
    if (!x) await instantiate();
    await ensurePackAvailable(pack, auth); // 扩展内缺失的语言包经网关补装（带登录令牌）
    const [vadBuf, paraBuf] = await Promise.all([
      fetchGz("silero_vad.onnx.gz"),
      fetchGz("tinypar.tpar.gz").catch(() => null),
    ]);
    vad = new Uint8Array(vadBuf);
    para = paraBuf ? new Uint8Array(paraBuf) : null;
    const a = put(new Uint8Array(await fetchGz(`${pack}.tzf.gz`)));
    const v = put(vad);
    const err = x.tinyasr_alloc(256);
    const m = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
    free(a);
    free(v);
    const e = str(err);
    x.tinyasr_dealloc(err, 256);
    if (!m) throw new Error(e || "TinyASR 模型加载失败");
    if (para) {
      const pb = put(para);
      const pe = x.tinyasr_alloc(256);
      x.tinyasr_set_para(m, pb[0], pb[1], pe, 256);
      free(pb);
      x.tinyasr_dealloc(pe, 256);
    }
    model = m;
    curPack = pack;
    console.info(`[TinyASR] 语言包 ${pack} 加载完成 ${Math.round(performance.now() - t0)}ms`);
  })().catch((error) => {
    modelPromise = null;
    throw error;
  });
  return modelPromise;
}

// ---------- 会话 ----------
// 返回 push 得到的 JSON 事件串解析后的数组
function sessionPush(session, samples) {
  return JSON.parse(str(withPcm(samples, (p) => x.tinyasr_session_push(session, p, samples.length))));
}
function sessionNew(lang = "en") {
  const l = put(new TextEncoder().encode(lang + "\0"));
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const s = x.tinyasr_session_new(model, l[0], x.tinyasr_clock(), BEAM, LOW_CPU, err, 512);
  free(l);
  const e = str(err);
  x.tinyasr_dealloc(err, 512);
  if (!s) throw new Error(e || "TinyASR 会话创建失败");
  return s;
}
function sessionFinish(s) {
  return JSON.parse(str(x.tinyasr_session_finish(s)));
}
function sessionFree(s) {
  x.tinyasr_session_free(s);
}

// 从内存中摘除引擎：free 内存里的模型张量（tinyasr_free 会终止该模型上的所有会话，
// 调用方须保证已无活动会话）并丢弃 wasm 实例。磁盘上的模型文件不受影响；
// 切回来时 ensureLoaded 从磁盘重新解压加载（数秒）。
export function unload() {
  try {
    if (model && x) x.tinyasr_free(model);
  } catch (_e) {}
  model = 0;
  vad = null;
  para = null;
  x = null;
  modelPromise = null;
  curPack = null;
}

export {
  ensureLoaded,
  sessionNew,
  sessionPush,
  sessionFinish,
  sessionFree,
};
