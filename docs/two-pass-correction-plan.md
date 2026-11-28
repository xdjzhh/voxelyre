# ASR_GOLANG Two-Pass 离线修正改造方案

> 状态：待评审
> 日期：2026-11-28
> 范围：`ASR_GOLANG`（C++ worker、Go gateway）+ `realtime-extension`（字幕面板）
> 前置结论：已在对话中验证——流式 transducer 因果解码不可改写旧文本；修正必须由**第二个模型的整段重解码 + 按 segmentId 替换**实现（即 two-pass）。该方案在旧 Python 栈 `ASR/correction_worker.py`（git 历史可查）中已验证过一轮。

---

## 1. 背景与动机

### 1.1 现状

- 后端第一遍模型：`sherpa-onnx-streaming-zipformer-en-2023-06-26` INT8（70M 参数），3 个 cuda worker + 2 个 cpu worker 兜底（`.env` 中 `ASR_WORKERS`）
- 解码方式：`greedy_search`（`real_worker.cpp:288`）
- 实测：LibriSpeech 样本 WER 3.9%，官方全量 test-clean 约 2.5–3%，RTF≈0.06（CPU 2 线程），GPU 上更快
- 内存/显存：int8 权重 69MB，CPU RSS 实测 137MB

### 1.2 为什么必须 two-pass

流式 transducer 是**因果解码**：token 一旦发射即定稿，后续音频不会让它"改主意"。且同一模型对同段音频整体重算，结果与增量解码**完全一致**——用第一遍模型重算是无效功（已列为否决项，见 §13）。

修正的唯一来源是**非流式整句重解码**：双向上下文消除了因果约束的精度损失。旧栈 correction_worker 正是此设计：低优先级独立进程 + Moonshine 整段转写 + 按 segmentId 替换。

### 1.3 目标

1. 字幕最终文本准确率向非流式模型看齐（预期 test-clean 从 ~2.7% 收敛到 ~2.4% 量级）
2. 实时性（第一遍）**零影响**
3. 修正链路任何失败/积压时，**降级为不修正**，字幕永不缺失
4. seek/暂停场景下修正结果永不覆盖错误位置的字幕

### 1.4 非目标

- 不追求第一遍延迟降低
- 不实现 LM shallow fusion / hotwords（另一条优化路径，另行评估）
- 不处理标点/大小写（模型输出为大写无标点文本，展示层问题）

---

## 2. 总体架构

```
浏览器扩展
  │ WebSocket（字幕消息：partial / corrected / control）
Go Gateway (asr-gateway :8765)
  │ TCP（worker 协议，worker_protocol.hpp）
C++ Worker (sherpa_worker, cuda×3 + cpu×2)
  ├─ 第一遍：OnlineRecognizer 70M int8 流式 ──→ 实时 partial 文本（现状不变）
  ├─ 分句：endpoint 检测 + 段 PCM 缓冲（每 session）
  └─ 第二遍：OfflineRecognizer 离线模型（显存）──→ 修正文本
        按 segmentId+generation 回发 Correction 帧 → Gateway 校验 → 扩展替换
```

关键原则：

- **第一遍是可用性下限，第二遍是正确性上限**。第二遍只增强，永不阻塞第一遍。
- 修正与第一遍放在**同一个 worker 进程内**（共享 CUDA context，省一份固定开销），第二遍解码跑在**独立低优先级线程**上。

---

## 3. 协议改造

### 3.1 worker ↔ gateway（`worker_protocol.hpp`）

现有 Kind：上游 `Hello/Start/Config/Audio/Stop/Ping`，下游 `Ready/Result/State/Error/Pong`。新增：

| Kind | 方向 | 名称 | 语义 |
|---|---|---|---|
| 106 | worker→gw | Correction | 修正文本，payload 见下 |
| 7 | gw→worker | Flush | 通知 worker：客户端 seek/重置，立即结算当前段并令 generation+1 |

Correction payload（TLV，复用现有 encode/decode 风格）：

```
segment_id   u64    段序号（worker 内 session 级递增）
generation   u32    代数（每次 Flush 递增）
final_partial文本    第一遍该段的最后 partial（便于对端定位比对）
corrected    文本    第二遍修正文本
inference_ms u32    第二遍耗时（观测用）
```

### 3.2 gateway ↔ 扩展（WebSocket）

现有字幕消息为追加式 partial。新增 `corrected` 消息：

```json
{ "type": "corrected", "sessionId": "...", "segmentId": 42, "generation": 3, "text": "..." }
```

扩展字幕面板按 `segmentId` 定位已显示的那一行并替换；`generation` 不匹配当前展示代数时**直接丢弃**。

seek/暂停时扩展向 gateway 发 `control: flush`（若无既有信号则新增），gateway 转发 Flush 给 worker 并向下游广播 generation 递增事件。

---

## 4. Worker（C++）改造

### 4.1 分句与段缓冲

- 为 OnlineRecognizerConfig 启用 endpoint 检测（`OnlineEndpointConfig`），字幕场景建议比语音助手更激进分句：
  - 尾部静默 ≥ **0.6s** 即断句（`ASR_ENDPOINT_SILENCE_S`，默认 0.6）
  - 段长上限 **15s** 强制切分（`ASR_ENDPOINT_MAX_SEG_S`，默认 15），防超长段拖垮第二遍
- 每 session 维护 PCM 环形缓冲（上限 `ASR_CORRECTION_RING_S`，默认 60s，对齐旧栈 `CORRECTION_RING_SECONDS`）
- endpoint 触发 → 段落定稿：截取该段 PCM → 入修正队列 → `emit_remaining` 输出第一遍 final → 重置流，segmentId++
- Flush 帧到达 → 立即按同样流程结算当前段，generation++

### 4.2 第二遍 recognizer

- 进程启动时按 `ASR_CORRECTION_ENABLED`（默认 0）决定是否加载 `sherpa::cxxutils::OfflineRecognizer`（模型见 §7）
- 修正线程：独立 `std::thread`，Windows 下 `SetThreadPriority(THREAD_PRIORITY_BELOW_NORMAL)`（对齐旧栈 `_set_low_priority`）
- 修正任务循环：pop 段 PCM → 整段离线解码 → 发 Correction 帧。队列为空时线程休眠，零 CPU 占用

### 4.3 资源占用（3 个 cuda worker）

- 每进程新增：离线模型权重（进显存，§7）+ ORT 会话缓冲
- 第二遍线程默认 `num_threads=1`（`ASR_CORRECTION_THREADS`）
- GPU 上第二遍 RTF 预计 ≈0.02–0.05，一段 5s 音频修正耗时 ~0.1–0.25s

---

## 5. Gateway（Go）改造

- workerClient 增加对 Kind=106 的分发：按 session 转发 `corrected` 消息到对应 ws 连接
- session 状态表增加 `generation` 字段；收到扩展 `control: flush` 时递增并转发 Flush 帧给绑定的 worker
- 转发前校验：worker 回包的 generation 与当前 session generation 不一致 → 丢弃并计数（指标 `correction_stale_dropped_total`）
- 不做任何修正文本的合并/缓存逻辑——gateway 保持"哑管道"定位，替换语义归扩展

---

## 6. 扩展端改造

- 字幕面板数据结构从"追加数组"改为"带 segmentId 的行数组"：partial 到来时更新当前行，corrected 到来时按 segmentId 替换历史行
- 行已滚出视口仍需可替换（DOM 保留或虚拟滚动键值索引）
- generation 校验在 `content` 侧完成，与 worker/gateway 双保险

---

## 7. 第二遍模型选型（显存预算）

约束：sherpa-onnx C++ `OfflineRecognizer` 支持；英文；显存占用与三个流式 worker 共存。

| 候选 | int8 体积 | 预期 test-clean | 单 worker 显存增量 | 判定 |
|---|---|---|---|---|
| **zipformer-large 离线 int8（148M 参数）** | ~150MB | ~2.4% | ~300MB | **推荐**：修正质量最高 |
| zipformer-medium/small 离线 int8（若官方有发布） | ~40–80MB | ~2.6–3% | ~100–160MB | 备选：显存紧张时 |
| nemotron-0.6B int8 | ~600MB | 最佳 | >1GB | 否决：单 worker 显存翻数倍 |
| 70M 流式同模型整段重算 | 69MB | =第一遍 | — | **否决**：因果性决定结果逐字相同 |

3 个 cuda worker 全开修正的显存总账（推荐档）：3 × (69 + 150 + CUDA context ~200 + 缓冲) ≈ **1.3–1.7GB**。容器为 GPU 专属部署，可承受；若显存紧张，可仅对 9101–9102 两个 worker 开启修正（`ASR_WORKERS` 每项已支持独立配置，扩展为支持 per-worker correction 开关）。

> 注：具体离线模型发布物名称（large/medium 的 int8 变体是否官方提供）在实施阶段以 sherpa-onnx 文档核对；若无 int8 则用 fp16/ fp32 并重估上表。

---

## 8. 稳定性设计：五道防线（防延迟积累爆炸）

排队论背景：语音每 ~5s 产出一段（生产率由说话人决定），第二遍单段消费 ~0.1–0.25s（GPU），稳态利用率 ρ≈0.05，队列趋近于零。**爆炸只发生在突发场景**，防线全部针对突发：

| # | 防线 | 旧栈参数（对照） | 新实现 | 行为 |
|---|---|---|---|---|
| 1 | 修正队列上限 | `CORRECTION_MAX_QUEUE=8` | `ASR_CORRECTION_MAX_QUEUE`（默认 8） | 超限丢最旧段，保留第一遍文本 |
| 2 | 滞后熔断 | `CORRECTION_SEVERE_LAG=20s` | `ASR_CORRECTION_SEVERE_LAG_S`（默认 20） | 落后超阈值清空积压，重新起算 |
| 3 | 代数校验 | `session_id + generation` | Flush 帧 + generation 字段 | seek 后旧代修正丢弃 |
| 4 | 暂停回灌上限 | `CORRECTION_PAUSE_BACKLOG_MS=2000` | `ASR_CORRECTION_PAUSE_BACKLOG_MS`（默认 2000） | 暂停结算只回灌有限积压 |
| 5 | 段长上限 | 分段逻辑 | `ASR_ENDPOINT_MAX_SEG_S`（默认 15） | 防单段占住消费端过久 |

**最坏情况行为**：队列熔断/模型加载失败/进程重启 → 该段无修正，第一遍文本即为最终字幕。字幕永不缺失、永不延迟。

观测指标（gateway 日志 + `/metrics` 若有）：修正队列长度、单段 inference_ms、stale_dropped 计数、熔断次数。

---

## 9. 配置项清单

| 环境变量 | 默认值 | 说明 |
|---|---|---|
| `ASR_CORRECTION_ENABLED` | 0 | worker 是否启用第二遍 |
| `ASR_CORRECTION_MODEL_DIR` | 空 | 离线模型目录（未设且启用时报错，沿用"必填即报错"原则） |
| `ASR_CORRECTION_THREADS` | 1 | 第二遍解码线程数 |
| `ASR_CORRECTION_MAX_QUEUE` | 8 | 防线 1 |
| `ASR_CORRECTION_SEVERE_LAG_S` | 20 | 防线 2 |
| `ASR_CORRECTION_RING_S` | 60 | 段 PCM 环形缓冲秒数 |
| `ASR_CORRECTION_PAUSE_BACKLOG_MS` | 2000 | 防线 4 |
| `ASR_ENDPOINT_SILENCE_S` | 0.6 | endpoint 断句静默阈值 |
| `ASR_ENDPOINT_MAX_SEG_S` | 15 | 防线 5 |

---

## 10. 实施阶段

| 阶段 | 内容 | 验收 |
|---|---|---|
| P1 协议与分句 | Kind=106/7 帧定义；worker endpoint 分句 + segmentId（不含第二遍） | 日志可见分段与 final 文本；现有功能回归通过 |
| P2 修正闭环 | worker 第二遍线程 + Correction 帧 + gateway 转发 | 稳态语速下字幕被替换且延迟 <3s |
| P3 seek/暂停 | Flush/generation 全链路 | seek 后旧代修正全部丢弃（计数器验证） |
| P4 防线与观测 | 五道防线 + 指标 + 熔断 | 压测：持续说话 30min 队列不增长；seek 压测无错位 |
| P5 扩展端 | 行替换 UI + generation 双保险 | 浏览器实测跳转/暂停/长视频三场景 |

---

## 11. 测试方案

1. **准确率**：复用 `test_wavs` + trans.txt 脚本（本仓库对话中已建），对比第一遍/第二遍 WER；预期第二遍显著低
2. **延迟**：修正到达时间分布（段定稿 → corrected 消息），P95 < 2s（5s 段）
3. **压测**：8kHz→16kHz 混合长音频灌入 30min，队列长度恒定
4. **seek 风暴**：随机 seek 100 次，核对字幕错位次数 = 0（stale 计数 = 丢弃数）
5. **降级**：kill 第二遍线程/删模型目录 → 字幕持续输出第一遍文本，无断流

---

## 12. 风险与固有限制

| 风险 | 应对 |
|---|---|
| **错句先上屏后被改写**（two-pass 本质） | 已确认接受；UI 可加"修正闪烁"弱提示，可选 |
| 离线模型无 int8 发布物 | §7 备选，或重估显存 |
| 3 worker 全开修正显存超限 | per-worker 开关，先开 2 个 |
| 段切分过碎（电影配乐/静默多） | endpoint 阈值可调；段 <1s 直接跳过修正 |
| extension 旧版不识别 corrected 消息 | 消息类型向后兼容：未知类型忽略 |

## 13. 已否决备选（决策记录）

| 方案 | 否决理由 |
|---|---|
| 第一遍模型整段重算 | 因果性：结果逐字相同，零收益（对话中已验证） |
| beam_search 当"修正" | 只改善增量质量，不产生替换语义；保留为独立优化项 |
| 修正独立进程 | 多一份 CUDA context（+200MB 显存）且跨进程传 PCM 有拷贝开销 |
| 70M fp32 换精度 | RSS ~500MB 超预算，收益 ~0.1 点（对话中已验证 int8 近无损） |
