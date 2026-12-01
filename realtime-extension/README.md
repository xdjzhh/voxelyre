# Voxelyre 实时字幕扩展

在 Chrome 扩展管理页加载此目录（`chrome://extensions` → 加载已解压的扩展程序）。

## 总体架构：方案A（已实现）与方案B（未实现）

### 方案A：页面内旁路采集（当前全部可用能力）

**共同采集层**：在视频页面内找到主 `<video>` → `captureStream()` → `AudioWorklet`（实际采样率）→ PCM16 → base64，按视频时间轴锚定字幕。三条字幕来源路径共享这一采集与渲染管线（`renderSubtitle`：partial 行内替换、final 逐词可点击查询、点击整行跳转视频）：

| 路径 | 识别后端 | 数据通路 |
|---|---|---|
| **内置模型** | offscreen Worker 内的 Zipformer EN INT8（流式，扩展包内自带模型） | content ↔ offscreen 直连端口（`pcm-local`），数据面不经过 Service Worker，不受 SW 30s 空闲回收影响 |
| **远程WS** | Nginx 网关（本地验证使用 `ws://127.0.0.1/asr/ws`，生产环境修改 `gateway-config.js`） | content port → background SW → Nginx → ASR_GOLANG；服务端 5s `asr.heartbeat` + 客户端 10s keepalive 双向保活 |

网关地址集中在 `gateway-config.js`。生产环境切换域名时，将
`VOXELYRE_GATEWAY_WS_BASE` 改为 `wss://<网关域名>`，并在 `manifest.json`
的 `host_permissions` 中加入对应的 `https://<网关域名>/*`。

点击字幕单词查词走同一个网关的 HTTP 接口：`VOXELYRE_DICT_API`（由上面的地址推导，`ws://` → `http://`），本地为 `http://127.0.0.1/languageResource/api/dict/word?q=<文本>`，对应 Nginx 后面的 LanguageResources 服务。单击查单词；多选时把选中的内容整体当作一个短语或短句，只发一次请求。词条卡片上的喇叭按钮播放读音：后台请求有道 `dictvoice` 接口（`VOXELYRE_DICTVOICE_URL`，美音，免费但非公开服务接口），接口不可用时回退到浏览器内置的 `speechSynthesis`。请求由后台 service worker 发出，结果渲染在字幕浮窗的“翻译与解释”面板里。
| **网站字幕** | 无需识别——劫持原网站自己的字幕请求（参照沉浸式翻译的获取思路，只取不译） | `inject.js`（MAIN world）钩 XHR/fetch 捕获字幕 URL（YouTube `timedtext` / B站 `aisubtitle.hdslb.com`）→ content 桥接 → 后台代抓整份文档（`SUBTITLE_DOC` 回推）→ 解析 JSON3/XML/B站JSON/VTT。YouTube 会主动读取 `captionTracks` 并在存在字幕轨道时自动打开 CC；Bilibili 只监控字幕按钮可用性，不主动点击。 |

字幕按钮与语言探测：YouTube 会返回当前播放器发现的所有字幕语言和 `asr`（AI 自动生成）标记，再按“人工轨道优先、中文/英文次优先”选择一条加载；当前扩展面向英文 ASR，如果只剩 `zh* + asr` 中文 AI 轨道，则跳过网站字幕并继续使用英文 ASR。Bilibili 当前只能看到播放器按钮状态和实际发出的字幕 URL，不能在未请求字幕前枚举全部语言。

三路径在 popup（扩展图标弹窗）中互斥切换：**内置模型 / 远程WS / 网站字幕**。切换时中断旧方案、清空全部字幕、默认重开自动滚动。刷新页面按上次选择（`storage.rtMode`）自动恢复。

**关键机制**（详见代码注释与项目记忆）：
- 回看已识别区间：暂停喂数越界即恢复，不重建流
- 前跳/错误重置：现有连接内原地 `session.reset`，等待期音频本地缓冲、就绪后按新时间轴补发
- 推理中的未定稿字幕在会话重启时固化保留，不删除
- 内置方案保活：offscreen 以 `BLOBS + AUDIO_PLAYBACK` 双 reason 创建 + 静音 oscillator 维持真实音频活动 + 2s 轮询自愈
- 端口断开 16s 宽限期，同 tab 重连复用现有会话

### 方案B：webRequest 抓直链 + offscreen 陪播（未实现，仅存骨架）

**设计目标**：当视频页面无法暴露可采集的音轨（方案A 的 `captureStream` 失效，如部分 MSE/DRM 场景）时，用 `webRequest` 观察播放器实际拉取的媒体分片/直链 URL，将 URL 交给 offscreen document 中的隐藏 `<video>`/`<audio>` 陪播，从陪播元素采集音频送 ASR，实现不依赖页面内音轨的识别。

**当前状态**：仅有骨架代码，完整流程未实现、未验证——
- `manifest.json`：`webRequest` 权限、`*.googlevideo.com` / `*.bilivideo.com` 等媒体域 host_permissions 已就位
- `background.js`：`START_B` / `STOP_B` 消息入口、`bListener`/`bArmed`/`bGotUrl` 状态骨架存在
- `offscreen.js`：`B_PLAY` / `B_STOP` 处理与 `startB`/`stopB` 陪播骨架存在

**后续探索要点**：
1. 媒体直链识别：区分可独立播放的直链（带签名参数的完整音频轨）与 DASH/HLS 分片（需自行拼接时间轴）；MSE/DRM 内容大概率拿不到可播放直链，需明确降级提示
2. 陪播同步：offscreen 陪播元素与页面视频的播放/暂停/倍速/seek 需保持同步（`tabs` 消息或端口双向同步）
3. 音频选取：优先音频轨直链（`googlevideo.com` 的 audio itag；B站 `-30280` 等音频流），避免下载视频轨浪费带宽
4. 与方案A三路径的融合：作为方案A采集层的替代（识别后端仍可内置/WS 二选一），而非独立第四方案

## 内置资源

- `local-asr/model` 使用 [Zipformer EN 20M 2023-02-17](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17/tree/main) 的 INT8 encoder、decoder、joiner 和 `tokens.txt`。worker 使用与该模型匹配的 `zipformer` 配置。WASM 环境优先速度与内存占用，远程 WS 服务使用 ASR_GOLANG 的 70M 模型。三个 ONNX 文件在包内使用简短文件名。模型许可为 Apache-2.0。
- 远程 WS 模式使用 ASR_GOLANG 的 worker 车道，先输出无标点实时字幕，再输出 `subtitle.revise` 覆盖原字幕；本地模式只使用扩展内置 20M Worker。
- ASR_GOLANG 配置了 `ASR_CORRECTION_MODEL_DIR` 时，`subtitle.revise` 是 two-pass 的第二遍：服务端按第一遍的 endpoint 定段，整段 PCM 交给离线 Moonshine 重新识别，按同一个 `segmentId` 覆盖第一遍的行（带大小写和标点）。未配置时只加标点，词不变。
- ASR_GOLANG 的 worker 车道满了会话会落到 Moonshine 车道（`ASR_LANES`），此时直接显示 Moonshine 的流式行（`source:"moonshine"`）。扩展按 `segmentId` 匹配并原地替换，不区分来源。
- `local-asr/vendor` 包含 [@sherpaw/asr 0.3.0](https://www.npmjs.com/package/@sherpaw/asr/v/0.3.0) 发布的浏览器模块、WASM 和 Apache-2.0 许可证。
- `local-moonshine/vendor` 和 `local-moonshine/model-files` 为 Moonshine 官方 WASM 运行时和 Small Streaming 英文量化模型的遗留探索（Moonshine 属于远程 WS 方案的服务端 `server.py`，扩展内置侧不再使用）；`local-moonshine-single` 目录保留为遗留探索，多线程 WASM 需要跨源隔离的独立顶层页面，扩展 offscreen 页面无法稳定启动。
