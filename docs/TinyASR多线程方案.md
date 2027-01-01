# TinyASR WebAssembly 多线程方案

> 更新日期：2027-01-01
> 状态：**可行性已实测验证，暂不实施**。触发条件见 §10。
> 范围：`realtime-extension/local-asr/`（`engine.js`、`worker.js`、`host.js`、`tinyasr/` 资源）
> 前置结论：TinyASR 没有 GPU 后端，多线程 wasm 是这个库在浏览器里唯一的加速路径。实测对离线解码（file 模式）快 2.6×，对流式字幕（session 模式）只快 1.2×，且降低的是 partial 延迟而不是 CPU 占用。CPU 占用问题已由 `low_cpu=1` 解决（−44%），所以多线程推迟。

---

## 0. 术语

| 术语 | 含义 |
|---|---|
| RTF | Real-Time Factor = 处理耗时 ÷ 音频时长。0.7 表示 1 秒音频要算 0.7 秒，即 1.4× 实时。越低越好。 |
| session 模式 | 库的**流式**接口 `tinyasr_session_*`：100ms 一块推进去，边说边吐 partial / commit。**扩展只用了这个**。 |
| file 模式 | 库的**离线**接口 `tinyasr_file_*`：整段录音推进去，吐切好的句子片。**扩展没用**，本文只拿它当"纯解码速度"的参照。 |
| partial / commit | 未定稿的实时行（"…"）/ 定稿行（"✓"）。commit 文本来自全上下文重解码。 |
| ST / MT 构建 | 单线程 `tinyasr-relaxed.wasm`（扩展现用）/ 多线程 `tinyasr-mt-relaxed.wasm`（`+atomics` + 共享内存）。 |
| COI | crossOriginIsolated。页面带 COOP `same-origin` + COEP `require-corp` 时为 true，才允许 `SharedArrayBuffer`。 |

## 1. 背景

### 1.1 现状

- 引擎：TinyASR（[dkaraush/tinyasr](https://github.com/dkaraush/tinyasr)，Rust，INT4 Zipformer，`tinyasr_version=10`），单线程 relaxed-SIMD wasm，跑在 offscreen 文档的 dedicated worker 里（`host.js:11` → `worker.js` → `engine.js`）。
- 本机实测（i7-12700，Chromium，`beam=4`，42 秒英文）：

| | RTF | 倍速 | 说明 |
|---|---|---|---|
| session，`low_cpu=0` | 0.70 | 1.4× | 改动前 |
| session，`low_cpu=1` | 0.42 | 2.4× | **已切换**，定稿文本逐字节不变 |
| file（纯解码参照） | 0.113 | 8.9× | 不用于产品 |

- `engine.js` 旧注释写的"单线程 ~65× 实时"抄自 README，但 README:16 原文是 **M5 Pro 上 file 模式**的数字，和这台机器的流式 session 无关。注释已修正。

### 1.2 为什么不是 GPU

- 仓库 `src/`、`web/`、`include/` 没有任何 WebGPU / CUDA / wgpu 代码；wasm 构建就是 `wasm32-unknown-unknown + simd128 (+relaxed-simd)`，kernels 是手写 CPU SIMD。
- 唯一提到 GPU 的是 `benchmark.html:417` 一行 "RTX PRO 6000, CUDA compiled, 1317×"，是作者内部对比，没有发布实现。README 没有 Python / Torch / ONNX / CUDA 发布物。
- 结论：本机 RTX 3060 对这个引擎用不上。浏览器里用 GPU 只能换引擎（换模型级决策）；"服务端 GPU + 扩展回退 CPU"是 2026-12 删掉的 ws 架构，另议。

### 1.3 为什么以前没做多线程

`engine.js` 头注释写"扩展页面没有 crossOriginIsolated，拿不到 SharedArrayBuffer"。这句是错的：

- [Chrome 官方文档](https://developer.chrome.com/docs/extensions/develop/concepts/cross-origin-isolation)：扩展通过 manifest 的 `cross_origin_embedder_policy` / `cross_origin_opener_policy` 两个 key 即可开启 COI。例外只有 service worker、shared worker、网页里 web-accessible 的 iframe。
- `manifest.json:7-12` 这两个 key **从初始快照 `ce61978` 就已经存在**。
- 代码里从未实际检查过 `crossOriginIsolated`。

### 1.4 为什么现在仍不实施

流式 session 的成本主要是大量小规模重解码，库的头文件说明"太小的步骤留在调用线程"，而且解码一快、节流逻辑就让它更频繁地刷新 partial，把省下的预算又花掉。实测 4 线程 session 只快 1.17×。多线程买到的是 partial 延迟（−35%），不是 CPU 占用。

## 2. 实测数据（2027-01-01）

环境：i7-12700（4 P-core + 4 E-core，16 线程）、Windows 11、ZCode 内置浏览器（Electron 44.7 / Chrome 152）、页面带 COOP/COEP、引擎在 dedicated worker、`en-ru-uk.tzf.gz` INT4、21.2 秒 TTS 英文循环 2 遍 = 42.4 秒、`beam=4`、`low_cpu=0`、tinypar 开。file 模式先预热一轮再计时。

| 线程数 | file RTF | 相对单线程 | session RTF | 相对单线程 | session 单次最大阻塞 | 定稿文本 sha1 |
|---|---|---|---|---|---|---|
| 1（ST，现状） | 0.113 | — | 0.704 | — | 777 ms | `aaf28547ac3c` |
| 2（MT，1 helper） | 0.067 | 1.67× | 0.613 | 1.15× | 690 ms | `aaf28547ac3c` |
| 4（MT，3 helper） | 0.044 | **2.57×** | 0.603 | 1.17× | 595 ms | `aaf28547ac3c` |
| 8（MT，7 helper） | 0.050 | 2.25× | 0.585 | 1.20× | 502 ms | `aaf28547ac3c` |

结论：

1. 四种配置输出逐位一致（头文件承诺"任意线程数结果相同"，成立）。多线程只改速度，不改识别结果。
2. file 模式 4 线程达峰；8 线程反而慢——头文件警告的"大小核混跑常常比只用大核慢"在这台 4P+4E 上应验。线程数取 `Math.min(4, navigator.hardwareConcurrency || 1)`，与官方 demo 同值。
3. session 模式收益上限约 1.2×，RTF 卡在 0.6 左右，这是库的设计（§1.4）。
4. 这组数字来自前台页面，不是扩展的 offscreen 文档；后台文档的线程可能被 Chrome 降优先级，真实收益必须按 §9 P0 重新实测。

## 3. 架构

```
offscreen.html（chrome-extension://，manifest 已开 COI）
  └─ host.js：new Worker("local-asr/worker.js")                 ← 现状不变
       └─ engine worker（worker.js → engine.js）
            ├─ WebAssembly.Memory{shared} 64 MiB ~ 1 GiB       ← 新增：共享内存
            ├─ tinyasr-mt-relaxed.wasm 实例（导入 memory + parallel_for）
            ├─ 控制块 Int32Array(SharedArrayBuffer(64))         ← 新增：任务分发
            ├─ tinyasr_set_parallel_for(m, tinyasr_web_parallel_for(), 0, H+1)
            └─ helper worker × (N−1)：helper.js（嵌套 dedicated worker）← 新增
                 同一模块挂在共享内存上，各自 1 MiB 栈 + TLS，循环领任务
```

原则：**多线程只增强速度，任何失败都回退现有单线程路径**，字幕可用性不受影响。回退点：`crossOriginIsolated` 为 false、`SharedArrayBuffer` 不存在、MT wasm 不存在或编译失败、helper 启动超时（10 s）、`tinyasr_web_task` 缺失。

## 4. 线程协议（照抄官方 `web/index.html` 的 threads-src / helper-src）

### 4.1 共享内存与控制块

```js
MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true }); // 64 MiB 起，1 GiB 上限
ctl = new Int32Array(new SharedArrayBuffer(64)); // [0] step  [1] n  [2] next task  [3] helpers done  [4] task fn  [5] ctx
const SPIN = 2000; // 先自旋多少次再 Atomics.wait
```

MT 构建相对 ST 多导出：`tinyasr_web_parallel_for`、`tinyasr_web_task`、`__wasm_init_tls`、`__tls_size`、`__tls_align`、`__stack_pointer`。

### 4.2 引擎线程：实例化 + helper 启动

```js
async function instantiateMt(threads, mtBytes) {
  if (!(self.crossOriginIsolated && typeof SharedArrayBuffer === "function")) throw new Error("not cross-origin isolated");
  MEM = new WebAssembly.Memory({ initial: 1024, maximum: 16384, shared: true });
  ctl = new Int32Array(new SharedArrayBuffer(64));
  const mod = new WebAssembly.Module(mtBytes);
  const ex = new WebAssembly.Instance(mod, { env: { memory: MEM, now, parallel_for } }).exports;
  runTask = ex.tinyasr_web_task;                       // 缺失说明不是线程构建
  const STACK = 1 << 20, alloc = ex.tinyasr_alloc;
  const helpers = [];
  await new Promise((resolve, reject) => {             // 10 s 内所有 helper 必须回 "up"
    let up = 0;
    for (let k = 1; k < threads; k++) {
      const w = new Worker(helperUrl);                 // 扩展里用 chrome.runtime.getURL("local-asr/tinyasr/helper.js")
      helpers.push(w);
      w.onerror = (e) => { e.preventDefault?.(); reject(new Error(`helper error: ${e.message || "(no message)"} ${e.filename}:${e.lineno}`)); };
      w.onmessage = () => { if (++up === threads - 1) resolve(); };
      w.postMessage({ mod, memory: MEM, ctl, top: alloc(STACK) + STACK, tls: alloc(ex.__tls_size.value), spin: SPIN });
    }
  });
  return { ex, helpers };
}
// 模型加载之后、开会话之前（官方 demo 同位置）：
x.tinyasr_set_parallel_for(model, x.tinyasr_web_parallel_for(), 0, H + 1);
```

### 4.3 引擎线程：`parallel_for`（被 wasm 内部调用）

```js
function parallel_for(n, task, ctx) {
  ctl[1] = n; ctl[4] = task; ctl[5] = ctx; Atomics.store(ctl, 2, 0); Atomics.store(ctl, 3, 0);
  Atomics.add(ctl, 0, 1); Atomics.notify(ctl, 0);                       // 唤醒所有 helper
  for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); } // 自己也领任务
  for (let k = 0, done; (done = Atomics.load(ctl, 3)) < H; k++) if (k > SPIN) Atomics.wait(ctl, 3, done, 1); // 等 helper 全部报告完成
}
```

### 4.4 helper 线程 `helper.js`（classic worker，整文件）

```js
onmessage = (ev) => {
  const w = ev.data;
  try {
    const e = new WebAssembly.Instance(w.mod, {
      env: { memory: w.memory, now: () => performance.now() / 1000, parallel_for: () => { throw new Error("nested parallel step"); } },
    }).exports;
    e.__stack_pointer.value = w.top;
    e.__wasm_init_tls(w.tls);
    postMessage("up");
    const ctl = w.ctl, runTask = e.tinyasr_web_task;
    let seen = 0;
    for (;;) {
      for (let k = 0; Atomics.load(ctl, 0) === seen; k++) if (k > w.spin) Atomics.wait(ctl, 0, seen); // 等下一步
      seen = Atomics.load(ctl, 0);
      const n = ctl[1], task = ctl[4], ctx = ctl[5];
      for (;;) { const i = Atomics.add(ctl, 2, 1); if (i >= n) break; runTask(task, ctx, i); }
      Atomics.add(ctl, 3, 1);
      Atomics.notify(ctl, 3);
    }
  } catch (err) {
    postMessage({ helperError: String(err?.stack || err) }); // 启动期错误回传，否则父线程只收到一个没内容的 error 事件
  }
};
```

## 5. 约束与坑（全部实测踩过）

| # | 约束 | 实测现象 | 处理 |
|---|---|---|---|
| 1 | **引擎必须在 dedicated worker 里** | 在页面主线程跑 MT：`RuntimeError: Atomics.wait cannot be called in this context`，栈在 wasm 内 `std::sync::mutex::futex`（共享内存上的 Mutex 争用） | 扩展已满足（`host.js:11`），不要改成在 offscreen 文档主线程实例化 |
| 2 | **COEP 页面里 worker 脚本响应自己也要带 `Cross-Origin-Embedder-Policy: require-corp`** | `new Worker("/helper.js")` 静默失败：ErrorEvent 没有 message / filename / lineno；文件本身 fetch 200。给响应加 COEP 头后正常 | 官方 demo 用 blob URL 绕过（blob 继承创建者的策略容器）。扩展 CSP `script-src 'self' 'wasm-unsafe-eval'` **不含 `blob:`**。现有 `worker.js` 从 `chrome-extension://` 能起说明扩展资源要么满足 COEP、要么 offscreen 文档实际不是 COI——**未验证，是 §9 P0 的内容** |
| 3 | 需要 `crossOriginIsolated === true` 且 `SharedArrayBuffer` 存在，**在 worker 里检查**（worker 继承创建者的隔离状态） | 内置浏览器加 COOP/COEP 头后 worker 内为 true | 扩展侧未验证 |
| 4 | 大小核混跑 | 8 线程比 4 线程慢 | 线程数封顶 4 |
| 5 | helper 启动失败没有可读错误 | ErrorEvent 无任何字段 | helper 内 try/catch 回传；父线程 `onerror` 带 `preventDefault` 并 reject |
| 6 | 结果逐位一致 | 四种配置 sha1 相同 | 可以放心切，不需要为 MT 单独校准文本 |
| 7 | 每个引擎实例独立内存 + helpers | — | tinylid（语言识别）若以后接入需要另一套，不共用 |
| 8 | Chrome 对 `chrome-extension://` 资源有磁盘缓存，扩展重载不刷新（`host.js:10`） | — | `helper.js`、MT wasm 引用都要带 `?v=`；现有 engine.js / worker.js 版本链再加一环 |

## 6. 改造清单

| 文件 | 改动 |
|---|---|
| `local-asr/tinyasr/helper.js` | **新增**，内容 = §4.4，classic worker（不能是 module worker：要设 `__stack_pointer` 全局并调 `__wasm_init_tls`，无需 import） |
| `local-asr/tinyasr/tinyasr-mt-relaxed.wasm` | **新增**，从官方 `web/` 复制，935,138 B，sha256 `a129bb4e1eb5beabd3bdf544fc0491c7d3231d2f01aad5d1273eeb960dc4923f`。必须和现有 ST wasm 同一提交（见 §8 校验表），否则模型文件格式可能不匹配 |
| `local-asr/tinyasr/engine.js` | `instantiate()` 改为：COI 且 SAB 可用 → 尝试 MT（§4.2），任何异常 → 回退现有 ST 逻辑；实现 `parallel_for`；`ensureLoaded` 成功后调 `tinyasr_set_parallel_for`；`unload()` 必须 `helpers.forEach(w => w.terminate())` 再释放；新增 `THREADS` 常量；修正头注释（第 3–5 行）里关于 COI 的说法 |
| `local-asr/worker.js` | `session.ready` 和 `asr.latency` 事件增加 `threads` 字段。不加其他逻辑，保持哑管道 |
| `local-asr/host.js` | 不需要改（worker 创建方式不变）。按缓存约定 bump `worker.js?v=` |
| `manifest.json` | COI key 已有，不改。CSP 是否需要放行 `blob:` 取决于 §5 #2 的验证结果 |
| `README.md` | 第 13、35 行"单线程"描述更新 |
| `popup.js` / 状态栏 | 可选：显示当前线程数，便于用户确认 MT 生效 |

## 7. 配置项

| 常量 | 值 | 说明 |
|---|---|---|
| `THREADS` | `Math.min(4, navigator.hardwareConcurrency \|\| 1)` | 含引擎线程本身；官方 demo 同值 |
| `HELPER_STARTUP_TIMEOUT_MS` | 10000 | 超时即回退单线程 |
| `SPIN` | 2000 | 自旋多少次再 `Atomics.wait`，官方同值 |
| `MEM.initial / maximum` | 1024 / 16384 页 | 64 MiB 起、1 GiB 上限，官方 demo 同值；MT 构建用 `--import-memory`，内存由页面创建 |
| `HELPER_STACK` | `1 << 20` | 每个 helper 1 MiB 栈，从共享内存分配 |

## 8. 构建产物校验表

四个 wasm 均来自官方仓库同一提交（2027-01-01 `main`）。扩展现有两个与官方逐字节一致。

| 文件 | 大小 | sha256 | 状态 |
|---|---|---|---|
| `tinyasr.wasm` | 885,977 | `feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7` | 扩展已有 |
| `tinyasr-relaxed.wasm` | 881,201 | `02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d` | 扩展已有，现用 |
| `tinyasr-mt.wasm` | 940,066 | `80207fee72bef4b7302531f47707c33529e33c2d49f2e6cb9b9f227e8c91676e` | 不引入（relaxed 不支持时直接回退 ST） |
| `tinyasr-mt-relaxed.wasm` | 935,138 | `a129bb4e1eb5beabd3bdf544fc0491c7d3231d2f01aad5d1273eeb960dc4923f` | **实施时新增** |

## 9. 实施阶段与验收

| 阶段 | 内容 | 验收（命令输出 / 日志 / 截图） |
|---|---|---|
| **P0 验证 COI**（10 秒） | `worker.js` 顶部加一行 `console.info("[local-asr] coi=", self.crossOriginIsolated, "sab=", typeof SharedArrayBuffer)`，重载扩展，开一次内置识别 | popup 日志里 `coi=true sab=function`。若 `false`，方案到此为止，先查 offscreen 文档为何不继承 COI |
| P0b 验证 worker 脚本 COEP | 在 offscreen 文档里临时 `new Worker(chrome.runtime.getURL("local-asr/tinyasr/helper.js"))`，helper 回 "up" 即可 | 有 "up"：扩展资源满足 COEP，helper 用文件分发。收到无细节 error：需要评估 CSP 放行 `blob:`（未验证 MV3 是否允许） |
| P1 MT 实例化 + 回退 | `engine.js` 按 §4 改造，只做到能起 helper | 三种降级各自字幕不断：`crossOriginIsolated=false`（临时去掉 manifest key）、删掉 MT wasm、helper 启动超时。`session.ready.threads` 分别为 1 |
| P2 完整接入 | `tinyasr_set_parallel_for` 接上，观测字段 | `session.ready.threads=4`；同一段音频 `asr.latency.lastPassMs` 明显低于 ST；harness sha1 仍为 `aaf28547ac3c` |
| P3 生命周期 | seek 重启 / `session.stop` / `unload()` | `chrome://inspect/#workers` 里 helper 数量在 `unload()` 后归零；30 分钟视频队列不增长（状态栏"识别积压" < 2–3 s）；多次重载后内存不增长 |
| P4 文档 | README、本文状态改为"已实施" | — |

## 10. 何时实施

满足任一条再动手：

- 开了 `low_cpu=1` 之后，状态栏"识别积压"（`content.js:3191`）仍经常 > 2–3 s，或出现过"积压 PCM 超限，已丢弃 Xs 旧音频"（`content.js:3187`）。
- 目标用户机器比 i7-12700 更弱，且无法接受当前 CPU 占用。
- 需要更低的 partial 延迟（当前单次最大阻塞约 1 s，MT 可到 0.5–0.6 s）。

预期收益（基于 §2 数据外推）：session RTF 0.42 → 约 0.35，partial 阻塞 −35%。**不是数量级变化**，不要期待它解决 CPU 问题。

## 11. 风险与固有限制

| 风险 | 应对 |
|---|---|
| 流式收益只有 1.2×（库设计） | 以 P2 实测为准；若 offscreen 后台文档被 Chrome 降优先级（EcoQoS），收益可能更低甚至为负，直接放弃 |
| 共享内存 64 MiB 起步（现在 wasm 默认内存更小） | 字幕场景可接受；`unload()` 已释放 |
| 多一份 935 KB 资源 | 语言包动辄 30 MB，可忽略 |
| 并发 bug 难查 | 协议逐字照抄官方 demo，不自创；任何异常整体回退 ST |
| 不改变识别精度 | sha1 逐位一致，已验证 |

## 12. 决策记录

| 方案 | 结论 | 依据 |
|---|---|---|
| GPU（WebGPU / CUDA） | **否决** | 库无 GPU 后端（§1.2） |
| 多线程 wasm | **可行，推迟** | 流式 1.2×，降延迟不降 CPU（§2）；触发条件见 §10 |
| `low_cpu=1` | **已采纳** | session RTF 0.75 → 0.42，定稿文本逐字节不变，一行改动 |
| 关闭 tinypar | 建议采纳，待定 | session 输出 sha1 不变；省 715 KB 与整场累积的 `committed` 向量 |
| `beam=4` | **已采纳** | 库默认值；TTS 样本上与 beam=1 文本相同，真实视频待复测 |
