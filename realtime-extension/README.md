# Voxelyre 实时字幕扩展

在 Chrome 扩展管理页加载此目录（`chrome://extensions` → 加载已解压的扩展程序）。

## 总体架构：页面内旁路采集

### 采集层（当前全部可用能力）

**共同采集层**：在视频页面内找到主 `<video>` → `captureStream()` → `AudioWorklet`（实际采样率）→ PCM16 → base64，按视频时间轴锚定字幕。三条字幕来源路径共享这一采集与渲染管线（`renderSubtitle`：partial 行内替换、final 逐词可点击查询、点击整行跳转视频）：

| 路径 | 识别后端 | 数据通路 |
|---|---|---|
| **内置模型**（TinyASR 引擎） | offscreen Worker 内的 TinyASR WASM（Telegram 开源，扩展包内自带 en-ru-uk 语言包 + Silero VAD，流式 + 内建二遍修正，输出自带标点/大小写/词时间戳；断开/切走后卸载内存，重开动态加载） | content ↔ offscreen 直连端口（`pcm-local`），数据面不经过 Service Worker，不受 SW 30s 空闲回收影响 |
| **网站字幕** | 无需识别——劫持原网站自己的字幕请求（参照沉浸式翻译的获取思路，只取不译） | `inject.js`（MAIN world）钩 XHR/fetch 捕获字幕 URL（YouTube `timedtext` / B站 `aisubtitle.hdslb.com`）→ content 桥接 → 后台代抓整份文档（`SUBTITLE_DOC` 回推）→ 解析 JSON3/XML/B站JSON/VTT。YouTube 会主动读取 `captionTracks` 并在存在字幕轨道时自动打开 CC；Bilibili 只监控字幕按钮可用性，不主动点击。 |

网关地址集中在 `gateway-config.js`。生产环境切换域名时，将
`VOXELYRE_GATEWAY_WS_BASE` 改为 `wss://<网关域名>`，并在 `manifest.json`
的 `host_permissions` 中加入对应的 `https://<网关域名>/*`。

点击字幕单词查词走同一个网关的 HTTP 接口：`VOXELYRE_DICT_API`（由上面的地址推导，`ws://` → `http://`），本地为 `http://127.0.0.1/languageResource/api/dict/word?q=<文本>`，对应 Nginx 后面的 LanguageResources 服务。单击查单词；多选时把选中的内容整体当作一个短语或短句，只发一次请求。词条卡片上的喇叭按钮播放读音：后台请求有道 `dictvoice` 接口（`VOXELYRE_DICTVOICE_URL`，美音，免费但非公开服务接口），接口不可用时回退到浏览器内置的 `speechSynthesis`。请求由后台 service worker 发出，结果渲染在字幕浮窗的“翻译与解释”面板里。

字幕按钮与语言探测：YouTube 会返回当前播放器发现的所有字幕语言和 `asr`（AI 自动生成）标记，再按“人工轨道优先、中文/英文次优先”选择一条加载；当前扩展面向英文 ASR，如果只剩 `zh* + asr` 中文 AI 轨道，则跳过网站字幕并继续使用英文 ASR。Bilibili 当前只能看到播放器按钮状态和实际发出的字幕 URL，不能在未请求字幕前枚举全部语言。

两路径在 popup（扩展图标弹窗）中互斥切换：**内置模型 / 网站字幕**。切换时中断旧方案、清空全部字幕、默认重开自动滚动。刷新页面按上次选择（`storage.rtMode`）自动恢复；旧版本存量的 `rtMode: "local"/"ws"` 会自动迁移为 `"tinyasr"`。内置模型卸载后重开会动态重载模型。

**关键机制**（详见代码注释与项目记忆）：
- 回看已识别区间：暂停喂数越界即恢复，不重建流
- 前跳/错误重置：现有连接内原地会话重置，等待期音频本地缓冲、就绪后按新时间轴补发
- 推理中的未定稿字幕（…）在会话重启时固化保留，不删除；partial 行与定稿行一样支持逐词点击查询
- offscreen 保活：以 `BLOBS + AUDIO_PLAYBACK` 双 reason 创建 + 静音 oscillator 维持真实音频活动 + 2s 轮询自愈
- 端口断开 16s 宽限期，同 tab 重连复用现有会话

## 内置资源

- `local-asr/tinyasr` 包含 TinyASR（Telegram 开源，GPL-3.0）的浏览器 WASM 运行时（单线程 + relaxed-SIMD 两个变体，运行时按浏览器支持自动选择）、`en-ru-uk` 英文语言包、Silero VAD 与 tinypar 段落模型（均以 gzip 分发，首次使用时解压）。模型为 INT4 量化 Zipformer，分句/端点检测/二遍修正全在库内完成。
- 多语言扩展：`ASR_GOLANG/packs/tinyasr/` 存放全部 38 个语言包（75 种语言/变体，含中文、粤语、日语、韩语等）。扩展当前仅内置 en-ru-uk；其余语言在 popup 中标记「未开通」，选中后由引擎经 `https://voxelyre.com/asr/packs/install`（nginx 登录鉴权，带扩展登录令牌；frp 隧道回落到本机 docker 网关）把对应语言包安装进扩展目录再加载（服务端 compose 把扩展目录挂到 `/packs-dest`，语言包源已随镜像）。
