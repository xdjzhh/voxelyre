# Debug: local-asr-records-loss

## 症状
内置 Zipformer 方案（realtime-extension）：
1. 字幕历史记录被"删除"（长时间播放后仅剩 2-3 行）
2. 会话重启后字幕时间显示 0:00（视频实际在 26min+）
3. 推理中 partial 行跳闪消失

## 环境
- Chrome MV3 扩展 d:\VideoDownload\realtime-extension
- 方案：内置（local-asr/worker.js Zipformer INT8，offscreen + LocalAsrTransport）
- 用户浏览器运行，Agent 无法直接复现，需用户操作

## 假设（可证伪）
| # | 假设 | 观测点 | 状态 |
|---|---|---|---|
| H1 | 静音 watchdog（12s）触发 stopCapture+startCapture 整会话重建，重建瞬间 partial 被删、offset 归零 | dbg:silent-restart / begin-session 时间序列 | UNTESTED |
| H2 | 前跳 seek 触发 SESSION_RESTART，二次 dropOpenPartials 删行 | dbg:req-restart 后紧跟 render-replace/render-new | UNTESTED |
| H3 | worker segmentId 回卷与历史行 id 冲突，renderSubtitle 原地覆盖旧行（表现为"删记录"） | dbg:render-replace 出现相同 seg 且旧 text 被改写 | UNTESTED |
| H4 | 非预期 session-reset（generation>1 广播）反复触发 beginRecognitionSession，key 递增过快 + offset=null | dbg:unexpected-reset 频率 | UNTESTED |
| H5 | 80 行裁剪 or rtList 被 SPA 重建清空 | dbg:trim-80 / render-new 后 total 行数骤降 | UNTESTED |

## 插桩（仅日志，不改逻辑）
content.js：dbg() helper（console.info + A_LOG 双通道，popup 日志可见）
- render-replace：命中已存在行且 final 文本变化（H3 直接证据）
- render-new：新建行时的 offset/来源（0:00 证据）
- freeze / begin-session / req-restart / complete-restart / silent-restart / stop-capture / unexpected-reset / trim-80
worker.js：session-start / segment 取号（offscreen console）

## 复现步骤（用户）
1. chrome://extensions 重载扩展
2. 打开视频页 F12 Console（过滤 [DBG）+ 打开扩展 popup（日志面板）
3. 点"内置"，正常播放 ≥5 分钟；期间拖动一次进度条（前跳）、暂停 15 秒再继续
4. 复制 F12 中所有 [DBG 行 + popup 日志发回

## 证据
用户日志（20:52-20:53）：
- `running → 30s 整 → close 1006 → 重连 → running → 30s → 1006` 循环
- 循环期间 `unexpected-reset` 每轮触发，`videoTime:55.19` 不动（视频暂停中）

## 证据结论
| # | 假设 | 结论 |
|---|---|---|
| H1 | 静音 watchdog 重建 | REJECTED（日志无 silent-restart） |
| H2 | 前跳 SESSION_RESTART 删行 | REJECTED（本轮日志无 req-restart；症状已被 freeze 化解） |
| H3 | segmentId 回卷覆盖 | REJECTED（无 render-replace 日志；且已全局取号加固） |
| H4 | 非预期 session-reset 反复重锚 | **CONFIRMED**：SW 30s 空闲回收杀死 background↔offscreen 的 local-asr port（1006），视频暂停期 PCM 停流、runtime keepalive 消息不足以保活（Chrome 110+ 限制）→ 循环重连循环重锚 |
| H5 | 80 行裁剪 / DOM 重建 | REJECTED（无 trim-80 / lines 骤降） |

## 根因修复（仿 WS 稳定性思路，更进一步）
WS 方案稳定靠服务端 5s 心跳的网络活动保活 SW；local 方案的等价解是把数据面移出 SW：
- host.js 新增 `pcm-local` 直连通道：content PCM port 直连 offscreen（生命周期独立，不受 SW 30s 回收）
- content.js：local 模式 connect("pcm-local")，worker 事件（subtitle/asr.state/session.ready）经 port 直收
- background.js：仅保留控制面 ENSURE_OFFSCREEN（offscreen 只能由 SW 创建）
- SESSION_RESTART 原地重置：host 同 session 重发 session.start，worker 释放旧流重建（模型缓存不重载）

## 验证
（待用户复测：暂停 >1 分钟不再出现 unexpected-reset 循环；字幕时间/记录保持）

## 结论
progress_status: fix-implemented, awaiting post-fix verification

