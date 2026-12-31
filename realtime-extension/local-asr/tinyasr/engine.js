// TinyASR（Telegram 开源，GPL-3.0）WebAssembly 引擎封装。
// 官方 wasm 导出的是纯 C ABI（无 wasm-bindgen 胶水），JS 侧需自己完成：
//   1. 实例化（单线程版：扩展页面没有 crossOriginIsolated，拿不到 SharedArrayBuffer，
//      官方的多线程 helper 在这里不可用；单线程 ~65× 实时，字幕场景绰绰有余）
//   2. 内存分配/释放（tinyasr_alloc / tinyasr_dealloc）
//   3. 资源加载：模型 .tzf.gz、Silero VAD .onnx.gz、tinypar 段落模型 .tpar.gz
//      均以 gzip 形式随扩展分发，首次使用时用 DecompressionStream 解压
//   4. 会话：tinyasr_session_new → push(f32 PCM) 返回 JSON 事件串 → finish/free
// 装配逻辑参照官方 web demo（web/index.html）的 threads-src / worker-src 两段。

const BASE = new URL("./", import.meta.url);
const LANG = "en";

let x = null;           // wasm exports
let vad = null;         // Silero VAD 字节
let para = null;        // tinypar 字节（可选，缺失不影响识别）
let model = 0;          // tinyasr_models 指针（加载后常驻内存，切换引擎不释放）
let modelPromise = null;
const BEAM = 1;         // 二遍全上下文 beam 宽度（官方 demo 同值；4 更准但 wasm 慢 ~20%）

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

// 懒加载并常驻：第一次用时才解压模型；之后切换引擎再切回来不重载
async function ensureLoaded() {
  if (model) return;
  modelPromise ??= (async () => {
    const t0 = performance.now();
    await instantiate();
    const [vadBuf, paraBuf] = await Promise.all([
      fetchGz("silero_vad.onnx.gz"),
      fetchGz("tinypar.tpar.gz").catch(() => null),
    ]);
    vad = new Uint8Array(vadBuf);
    para = paraBuf ? new Uint8Array(paraBuf) : null;
    const a = put(new Uint8Array(await fetchGz("en-ru-uk.tzf.gz")));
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
    console.info(`[TinyASR] 模型加载完成 ${Math.round(performance.now() - t0)}ms`);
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
function sessionNew() {
  const l = put(new TextEncoder().encode(LANG + "\0"));
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const s = x.tinyasr_session_new(model, l[0], x.tinyasr_clock(), BEAM, 0, err, 512);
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

export {
  ensureLoaded,
  sessionNew,
  sessionPush,
  sessionFinish,
  sessionFree,
};
