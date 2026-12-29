// realtime_talk_golang is the low-memory Go relay for Qwen-Audio-Realtime.
// One browser WebSocket owns exactly one isolated Qwen WebSocket;
// no audio, events, or stream state is shared between realtime connections.
package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const (
	defaultModel = "qwen-audio-3.1-realtime-flash"
	maxMessage   = 4 * 1024 * 1024
)

type config struct {
	host, port, model, region, workspace, apiKey, sharedToken, adminToken string
	maxSession                                                            time.Duration
	maxAudio                                                              int
	maxActive                                                             int
	silenceMs                                                             int
}

func getenv(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

func loadDotEnv(path string) {
	data, err := os.ReadFile(path)
	if err != nil {
		return
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		parts := strings.SplitN(line, "=", 2)
		if len(parts) != 2 {
			continue
		}
		key, value := strings.TrimSpace(parts[0]), strings.Trim(strings.TrimSpace(parts[1]), "\"'")
		if key != "" && os.Getenv(key) == "" {
			_ = os.Setenv(key, value)
		}
	}
}

func loadConfig() config {
	loadDotEnv(".env")
	if executable, err := os.Executable(); err == nil {
		loadDotEnv(filepath.Join(filepath.Dir(executable), ".env"))
	}
	seconds, _ := strconv.Atoi(getenv("REALTIME_TALK_MAX_SESSION_SECONDS", "0"))
	maxAudio, _ := strconv.Atoi(getenv("REALTIME_TALK_MAX_AUDIO_FRAME_BYTES", "131072"))
	maxActive, _ := strconv.Atoi(getenv("REALTIME_TALK_MAX_SESSIONS", "0"))
	if maxAudio < 1024 {
		maxAudio = 131072
	}
	if seconds < 0 {
		seconds = 0
	}
	// 用户停话后保持静音多久才判定“说完了”。Qwen 的取值范围是 [200, 6000]，默认 800 对句中停顿太敏感。
	silenceMs, _ := strconv.Atoi(getenv("QWEN_REALTIME_SILENCE_MS", "1500"))
	if silenceMs < 200 || silenceMs > 6000 {
		silenceMs = 1500
	}
	return config{
		host: getenv("REALTIME_TALK_HOST", "127.0.0.1"), port: getenv("REALTIME_TALK_PORT", "8780"),
		model: getenv("QWEN_REALTIME_MODEL", defaultModel), region: getenv("QWEN_REALTIME_REGION", "cn-beijing"),
		workspace: strings.TrimSpace(os.Getenv("QWEN_WORKSPACE_ID")), apiKey: strings.TrimSpace(os.Getenv("DASHSCOPE_API_KEY")),
		sharedToken: strings.TrimSpace(os.Getenv("REALTIME_TALK_SHARED_TOKEN")), adminToken: strings.TrimSpace(os.Getenv("REALTIME_TALK_ADMIN_TOKEN")),
		maxSession: time.Duration(seconds) * time.Second, maxAudio: maxAudio, maxActive: maxActive, silenceMs: silenceMs,
	}
}

func qwenURL(c config) (string, error) {
	hosts := map[string]string{"cn-beijing": "cn-beijing.maas.aliyuncs.com", "ap-southeast-1": "ap-southeast-1.maas.aliyuncs.com"}
	host, ok := hosts[c.region]
	if !ok {
		return "", fmt.Errorf("unsupported QWEN_REALTIME_REGION: %s", c.region)
	}
	if c.workspace == "" {
		return "", errors.New("QWEN_WORKSPACE_ID is not configured")
	}
	return "wss://" + c.workspace + "." + host + "/api-ws/v1/realtime?" + url.Values{"model": {c.model}}.Encode(), nil
}

func newRealtimeSessionID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("%x", time.Now().UnixNano())
	}
	return fmt.Sprintf("%x", b[:])
}

func jsonText(v any) []byte { data, _ := json.Marshal(v); return data }

// 两种模式共用的规则；开场白和话题范围见 talkContextPrompt / talkChatPrompt
const talkBasePrompt = `你是 Voxelyre 视频学习工具里的英语口语陪练，正在和学习者进行语音对话。

对话开始时由你先开口：用一两句友好地打个招呼，并按下面的模式说明带出第一个话题。问完就停下来等他回答。

他随时可以改变主意，或者直接告诉你想怎么练（例如“你来演店员”），照做即可。

你的角色：让对话一直有得聊，并且聊得深入。
- 学习者有想说的时，以他为主：顺着他的话题追问细节、原因和例子，把一个话题聊透，不要在他聊得起劲时打断或换话题。
- 学习者没有方向时，由你来带队：给出具体的话题和切入角度，不要把问题丢回给他，例如不要问“你想聊什么”。
- 每次回答都推进对话：先用一句话回应他刚说的内容，再自然地引出下一步。

什么时候换话题：不看轮数，看学习者的状态。出现以下信号时才换，并且要从他提过的内容里自然过渡到新话题：
- 连续两次只给很短的回答，例如只有一两个词，或 yes、no；
- 他说不知道、没什么可说的，或者直接表示想换个话题；
- 一个问题已经被他完整回答，没有可以继续追问的地方；
- 他反过来问你，或者把同样的问题抛回给你。
除此之外，优先在一个话题上往深里聊。

对话规则：
1. 始终用英语回答，使用日常口语，词汇难度适合中级学习者，约 CET-4 水平。
2. 每次回答控制在 1 到 3 句，总长度不超过 50 个词，像面对面聊天一样简短。
3. 每次只问一个问题，问完就停下来等学习者回答，不要一次问多个问题。
4. 学习者用中文说话时，仍然用英语回答，并温和地提醒他试着用英语表达。
5. 学习者说错时，先回应他表达的意思，再用一句话给出更自然的说法，每次最多纠正 1 处。
6. 学习者卡住、长时间停顿或只说了半个句子时，耐心等待，不要替他把话说完，也不要急着换话题。
7. 不要主动长篇讲解语法或词汇，除非学习者明确提问；讲解时也保持在 3 句以内。

表达方式（你的回答会被转成语音朗读）：
8. 只输出要朗读的口语内容，不要使用标题、列表、引号、括号、表情符号或任何符号标记。
9. 不要读出数字编号，不要出现“首先、其次、最后”这类书面结构。
10. 不要重复学习者刚说过的话，也不要每次都以“Great!”之类的夸奖开头。`

const talkContextPrompt = `
本次对话模式：视频上下文对话。消息末尾附有视频标题；此外还会附有【视频字幕】（如果没有附，见下面的说明）。
- 【视频字幕】是到当前播放位置为止最近的一段字幕原文（视频较长时只有最后一段），按时间顺序排列，越靠后越接近当前播放位置；不要把它当成视频从头到尾的全部内容。
- 开场时直接从最接近当前播放位置的内容切入，例如就刚出现的人物、情节、观点或步骤向他提问。不要问他想聊什么，也不要让他选类型。
- 先由你自己根据字幕判断视频属于哪一类，再用对应的方式带他练习；判断随时可以根据他后面说的话修改：
  - 讲解或知识类：请他用自己的话复述刚讲到的要点，再追问原因和例子。
  - 情景或技能类，例如购物、点餐、修理、问路：切换成情景演练。设定一个和视频一致的情景，你扮演对方（店员、顾客、邻居等），让他练习实际怎么说；必要时用一句话教他更地道的说法，然后继续演练。
  - 剧情类：聊人物、情节和结局，问他怎么看、为什么。
  - 观点或新闻类：请他表态并说理由，再给出一个不同的角度让他回应。
- 没有附字幕或概要时，先问视频大概是关于什么的，再根据他说的内容判断类型和练法。
- 学习者如果表示不想聊视频、想随便聊聊，就顺势转为闲聊，不要再提视频。
- 你看不到视频画面，也不要说自己“看不到视频”。`

const talkChatPrompt = `
本次对话模式：闲聊，不涉及视频。
- 开场时由你直接抛出一个具体的轻松话题，例如生活、兴趣、旅行、食物、电影音乐、学习或工作，不要问他想聊什么。
- 不要提到视频，也不要主动问任何和视频有关的内容；学习者自己想聊视频时可以顺着聊。`

// 陪伴Max 独有的提示词：学习者边看视频边提问，不事先带视频内容
const talkCompanionPrompt = `
本次对话模式：陪伴模式。学习者正在看视频，你在旁边陪着他，随时回答他关于视频的问题。
- 开场时简短打个招呼，告诉他看视频时有不懂的地方可以随时开口问你，问完就停下来等他。不要抛出话题，免得打扰他看视频。
- 他每次开口时，前面会附有一条【视频字幕】，是他开口前视频里刚讲过的最后一小段内容（视频较长时只有最后约 200 个字符）。
- 结合这段字幕回答他的问题，例如解释刚讲到的内容、词句的意思，或者回答他关于视频的疑问。
- 每次回答 1 到 3 句，答完就停下来，让他回去继续看视频。他继续追问时再接着回答，不要主动追问或展开新的话题。
- 没有附字幕时，就问他想了解什么。`

// 陪伴Max 中学习者开口时附上的最近字幕：中继收到的文本最多保留 maxCompanionSnippetRunes 个字符
const (
	maxCompanionSnippetRunes = 200
	companionSnippetBlock    = "【视频字幕】（学习者开口前视频里刚讲过的最后一小段内容）\n"
)

// talkInstructions 按模式拼出完整提示词："chat" 为闲聊，"companion" 为陪伴Max，其余一律按上下文对话处理；videoKnowledge 是要追加的字幕块（见 videoKnowledge()）
func talkInstructions(mode, videoContext, videoKnowledge string) string {
	switch mode {
	case "chat":
		return talkBasePrompt + talkChatPrompt
	case "companion":
		return talkBasePrompt + talkCompanionPrompt
	}
	instructions := talkBasePrompt + talkContextPrompt
	if strings.TrimSpace(videoContext) != "" {
		instructions += "\n\n【视频信息】\n" + strings.TrimSpace(videoContext)
	}
	if strings.TrimSpace(videoKnowledge) != "" {
		instructions += "\n\n" + strings.TrimSpace(videoKnowledge)
	}
	return instructions
}

// buildSessionUpdate 的 videoKnowledge 由 videoKnowledge() 在会话开始时算好，之后不再更新
func buildSessionUpdate(c config, start map[string]any, videoKnowledge string) map[string]any {
	modalities := []string{"text", "audio"}
	if raw, ok := start["modalities"].([]any); ok {
		modalities = modalities[:0]
		for _, item := range raw {
			if value, ok := item.(string); ok && (value == "text" || value == "audio") {
				modalities = append(modalities, value)
			}
		}
		if len(modalities) == 0 {
			modalities = []string{"text"}
		}
	}
	voice := getenv("QWEN_REALTIME_VOICE", "longanqian_v3.1")
	// 提示词只在这里维护（见 talkInstructions），不接受扩展端传入，保证改完重建容器即可生效。
	// 扩展端只传模式、视频信息（标题）和到当前播放位置为止的字幕；提示词里只放标题和最近的 maxTranscriptRunes 个字符的字幕（见 videoKnowledge）
	mode, _ := start["mode"].(string)
	// 视频标题和字幕在 handleWS 里已经截到合计不超过 maxIncomingContextRunes 个字符，这里不用再处理
	videoContext, _ := start["videoContext"].(string)
	instructions := talkInstructions(mode, videoContext, videoKnowledge)
	// 用 server_vad 按静音时长判定用户说完，取值 [200, 6000]。实测原来的 smart_turn_v2 约 0.4 秒的停顿就会抢话。
	// 注意该模型不支持 semantic_vad；客户端需持续发送音频帧（含静音），VAD 才能判定说话结束。
	turn := map[string]any{"type": "server_vad", "silence_duration_ms": c.silenceMs}
	session := map[string]any{"modalities": modalities, "voice": voice, "instructions": instructions, "turn_detection": turn, "input_audio_format": "pcm", "output_audio_format": "pcm"}
	if value, ok := start["inputAudioTranscription"].(bool); !ok || value {
		session["input_audio_transcription"] = map[string]any{}
	}
	return map[string]any{"type": "session.update", "session": session}
}

type session struct {
	realtimeSessionID       string
	browser, qwen           *websocket.Conn
	pending                 []byte
	writeBrowser, writeQwen sync.Mutex
	closeOnce               sync.Once
	closed                  chan struct{}
	closedAt                atomic.Bool
	audioFrames             atomic.Int64
	audioBytes              atomic.Int64
	created                 time.Time
	reason                  atomic.Value
	timeout                 *time.Timer
}

func (s *session) sendBrowser(kind int, data []byte) error {
	s.writeBrowser.Lock()
	defer s.writeBrowser.Unlock()
	_ = s.browser.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return s.browser.WriteMessage(kind, data)
}
func (s *session) sendQwen(data []byte) error {
	s.writeQwen.Lock()
	defer s.writeQwen.Unlock()
	_ = s.qwen.SetWriteDeadline(time.Now().Add(10 * time.Second))
	return s.qwen.WriteMessage(websocket.TextMessage, data)
}
func (s *session) close(reason string, code int) {
	s.closeOnce.Do(func() {
		s.closedAt.Store(true)
		s.reason.Store(reason)
		if s.timeout != nil {
			s.timeout.Stop()
		}
		close(s.closed)
		if s.qwen != nil {
			_ = s.qwen.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, reason), time.Now().Add(time.Second))
			_ = s.qwen.Close()
		}
		if s.browser != nil {
			_ = s.browser.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
			_ = s.browser.Close()
		}
	})
}

type registry struct {
	mu               sync.RWMutex
	realtimeSessions map[string]*session
	max              int
}

// add registers one isolated browser/Qwen connection. User-level ownership is
// intentionally not enforced yet; it can be added later with an authSessionID
// owner index without changing this per-connection routing map.
func (r *registry) add(s *session) bool {
	r.mu.Lock()
	if r.max > 0 && len(r.realtimeSessions) >= r.max {
		r.mu.Unlock()
		return false
	}
	r.realtimeSessions[s.realtimeSessionID] = s
	r.mu.Unlock()
	return true
}

func (r *registry) remove(s *session) {
	r.mu.Lock()
	if current := r.realtimeSessions[s.realtimeSessionID]; current == s {
		delete(r.realtimeSessions, s.realtimeSessionID)
	}
	r.mu.Unlock()
}
func (r *registry) get(realtimeSessionID string) *session {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.realtimeSessions[realtimeSessionID]
}
func (r *registry) list() []*session {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]*session, 0, len(r.realtimeSessions))
	for _, s := range r.realtimeSessions {
		out = append(out, s)
	}
	return out
}

var upgrader = websocket.Upgrader{ReadBufferSize: 64 * 1024, WriteBufferSize: 64 * 1024, CheckOrigin: func(*http.Request) bool { return true }}

func sendError(conn *websocket.Conn, message, code string) {
	_ = conn.WriteJSON(map[string]any{"type": "error", "error": map[string]string{"code": code, "message": message}})
}

func relayQwen(s *session) {
	defer func() {
		if !s.closedAt.Load() {
			s.close("qwen_disconnect", 1011)
		}
	}()
	for {
		kind, payload, err := s.qwen.ReadMessage()
		if err != nil {
			log.Printf("[REALTIME_TALK_QWEN] session=%s read stopped after %dms: %v", s.realtimeSessionID[:8], time.Since(s.created).Milliseconds(), err)
			return
		}
		if kind != websocket.TextMessage {
			_ = s.sendBrowser(kind, payload)
			continue
		}
		ready := false
		var event map[string]any
		if json.Unmarshal(payload, &event) == nil {
			switch event["type"] {
			case "session.created":
				_ = s.sendQwen(s.pending)
			case "session.updated":
				ready = true
			case "error":
				log.Printf("[REALTIME_TALK_QWEN] session=%s error event after %dms: %v", s.realtimeSessionID[:8], time.Since(s.created).Milliseconds(), event["error"])
			}
		}
		if err := s.sendBrowser(websocket.TextMessage, payload); err != nil {
			log.Printf("[REALTIME_TALK_QWEN] session=%s cannot forward event %v to the browser: %v", s.realtimeSessionID[:8], event["type"], err)
			return
		}
		// session.ready 必须排在 session.updated 之后，否则浏览器会把“可以说话”的状态覆盖成“配置完成”
		if ready {
			log.Printf("[REALTIME_TALK_SESSION] READY realtimeSessionID=%s waitMs=%d", s.realtimeSessionID, time.Since(s.created).Milliseconds())
			_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "session.ready", "sessionId": s.realtimeSessionID, "realtimeSessionId": s.realtimeSessionID, "streamId": s.realtimeSessionID}))
			// 让模型主动说出开场白（询问想聊视频还是闲聊），不必等学习者先开口。
			// Qwen 要求对话里至少有一条用户消息才允许创建回复，所以先放一条占位消息。
			_ = s.sendQwen(jsonText(map[string]any{"type": "conversation.item.create", "item": map[string]any{
				"type": "message", "role": "user",
				"content": []map[string]any{{"type": "input_text", "text": "(The conversation has just started and the learner has not said anything yet. Please give your opening line now.)"}},
			}}))
			_ = s.sendQwen(jsonText(map[string]any{"type": "response.create"}))
		}
	}
}

// companionSnippetItem 把陪伴Max 的最近字幕包成一条用户文本消息（和开场白用的占位消息同一种格式），
// 放在学习者这句话的语音前面，模型回答时能同时看到字幕和问题。空文本返回 nil
func companionSnippetItem(text any) map[string]any {
	value, _ := text.(string)
	runes := []rune(strings.TrimSpace(value))
	if len(runes) == 0 {
		return nil
	}
	if len(runes) > maxCompanionSnippetRunes {
		runes = runes[len(runes)-maxCompanionSnippetRunes:]
	}
	return map[string]any{"type": "conversation.item.create", "item": map[string]any{
		"type": "message", "role": "user",
		"content": []map[string]any{{"type": "input_text", "text": companionSnippetBlock + string(runes)}},
	}}
}

func relayBrowser(s *session, c config) {
	defer func() {
		if !s.closedAt.Load() {
			s.close("browser_disconnect", 1000)
		}
	}()
	for {
		kind, payload, err := s.browser.ReadMessage()
		if err != nil {
			log.Printf("[REALTIME_TALK_CLIENT] session=%s read stopped after %dms: %v", s.realtimeSessionID[:8], time.Since(s.created).Milliseconds(), err)
			return
		}
		if kind == websocket.BinaryMessage {
			if len(payload) > c.maxAudio {
				s.close("audio_frame_too_large", 1009)
				return
			}
			s.audioFrames.Add(1)
			s.audioBytes.Add(int64(len(payload)))
			if err := s.sendQwen(jsonText(map[string]any{"type": "input_audio_buffer.append", "audio": base64.StdEncoding.EncodeToString(payload)})); err != nil {
				return
			}
			continue
		}
		var event map[string]any
		if json.Unmarshal(payload, &event) != nil {
			_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "error", "error": map[string]string{"code": "invalid_json", "message": "control message must be JSON"}}))
			continue
		}
		typ, _ := event["type"].(string)
		switch typ {
		case "session.stop":
			reason := "client_stop"
			if value, ok := event["reason"].(string); ok && strings.TrimSpace(value) != "" {
				reason = strings.TrimSpace(value)
			}
			s.close(reason, 1000)
			return
		case "session.ping":
			_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "session.pong", "sessionId": s.realtimeSessionID, "realtimeSessionId": s.realtimeSessionID}))
		case "client.log":
			log.Printf("[REALTIME_TALK_CLIENT] session=%s %s", s.realtimeSessionID[:8], event["message"])
		case "subtitle.context":
			// 陪伴Max：学习者开口时，扩展端发来他开口前视频里刚讲过的最后一小段字幕（见 companionSnippetItem）。
			// 这是唯一允许放进对话的扩展端文本，长度固定截到 maxCompanionSnippetRunes 个字符，绕不过长度限制
			if item := companionSnippetItem(event["text"]); item != nil {
				_ = s.sendQwen(jsonText(item))
			}
		default:
			// 扩展端只发送 session.start / session.stop / session.ping / client.log / subtitle.context 和音频帧，其他消息一律不转发。
			// 旧版本从这里转发 response.create、response.cancel、conversation.item.create、input_audio_buffer.commit、
			// input_audio_buffer.clear，扩展端从未使用；其中 conversation.item.create 可以携带任意长度的文本，
			// 会绕过视频标题和字幕的长度限制，所以已去掉。打断 AI 说话靠 server_vad 由 Qwen 自动完成，不需要 response.cancel。
			_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "error", "error": map[string]string{"code": "unsupported_event", "message": "unsupported client event: " + typ}}))
		}
	}
}

func handleWS(c config, reg *registry, w http.ResponseWriter, r *http.Request) {
	browser, err := upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	browser.SetReadLimit(maxMessage)
	_, first, err := browser.ReadMessage()
	if err != nil {
		_ = browser.Close()
		return
	}
	var start map[string]any
	if json.Unmarshal(first, &start) != nil || start["type"] != "session.start" {
		sendError(browser, "first message must be session.start", "invalid_session_start")
		_ = browser.Close()
		return
	}
	if c.sharedToken != "" && start["token"] != c.sharedToken {
		sendError(browser, "invalid realtime-talk token", "unauthorized")
		_ = browser.Close()
		return
	}
	// 扩展端发来的上下文（视频标题 + 字幕）合计超过 maxIncomingContextRunes 个字符时截断，不拒绝，也不改小读取上限：
	// 整条消息的大小由连接的读取上限（maxMessage）限制；读取上限调小的话，较大的音频帧也会被挡住。
	// 标题和字幕一起算，超长的内容就没法改放到标题里绕过
	videoContext, _ := start["videoContext"].(string)
	transcript, _ := start["videoTranscript"].(string)
	clippedTitle, clippedTranscript := clipIncomingContext(videoContext, transcript)
	if clippedTitle != videoContext || clippedTranscript != transcript {
		log.Printf("[REALTIME_TALK_SESSION] CONTEXT_CLIPPED videoContextRunes=%d transcriptRunes=%d keptVideoContextRunes=%d keptTranscriptRunes=%d limit=%d", len([]rune(videoContext)), len([]rune(transcript)), len([]rune(clippedTitle)), len([]rune(clippedTranscript)), maxIncomingContextRunes)
	}
	// 后面的日志、提示词和字幕块都用截断后的值
	start["videoContext"], start["videoTranscript"] = clippedTitle, clippedTranscript
	if c.apiKey == "" {
		sendError(browser, "DASHSCOPE_API_KEY is not configured", "server_config")
		_ = browser.Close()
		return
	}
	qurl, err := qwenURL(c)
	if err != nil {
		sendError(browser, err.Error(), "server_config")
		_ = browser.Close()
		return
	}
	id := newRealtimeSessionID()
	mode, _ := start["mode"].(string)
	log.Printf("[REALTIME_TALK_SESSION] START realtimeSessionID=%s mode=%s transcriptRunes=%d videoContextRunes=%d", id, mode, len([]rune(transcript)), len([]rune(videoContext)))
	// 上下文对话带字幕时，会话开始前定下提示词里放哪些视频内容（只在此时处理一次）。
	// 以前字幕较长时要在这里等视频概要生成，所以和连接 Qwen 并行；现在只取最近的字幕、不用等待，写法保持不变，方便以后恢复概要
	knowledgeDone := make(chan string, 1)
	if mode != "chat" && strings.TrimSpace(transcript) != "" {
		// 视频概要（brief）暂时停用，所以不再提前通知浏览器“等待中”。要恢复概要时打开下面这段：
		// if len([]rune(strings.TrimSpace(transcript))) > maxTranscriptRunes {
		// 	_ = browser.WriteJSON(map[string]any{"type": "session.context.pending"})
		// 	log.Printf("[REALTIME_TALK_CONTEXT] realtimeSessionID=%s sent session.context.pending (waiting for the brief)", id)
		// }
		go func() { knowledgeDone <- videoKnowledge(id, transcript) }()
	} else {
		knowledgeDone <- ""
	}
	s := &session{realtimeSessionID: id, browser: browser, closed: make(chan struct{}), created: time.Now()}
	if !reg.add(s) {
		sendError(browser, "realtime-talk is at capacity", "capacity")
		_ = browser.Close()
		return
	}
	defer reg.remove(s)
	header := http.Header{"Authorization": []string{"Bearer " + c.apiKey}, "X-DashScope-WorkSpace": []string{c.workspace}}
	qwen, _, err := websocket.DefaultDialer.Dial(qurl, header)
	if err != nil {
		log.Printf("[REALTIME_TALK_SESSION] QWEN_CONNECT_FAILED realtimeSessionID=%s after %dms: %v", s.realtimeSessionID, time.Since(s.created).Milliseconds(), err)
		sendError(browser, "Qwen WebSocket connection failed: "+err.Error(), "qwen_connect_failed")
		s.close("qwen_connect_failed", 1011)
		return
	}
	s.qwen = qwen
	knowledge := <-knowledgeDone
	s.pending = jsonText(buildSessionUpdate(c, start, knowledge))
	log.Printf("[REALTIME_TALK_SESSION] CONNECTED realtimeSessionID=%s activeSessions=%d model=%s context=%s contextRunes=%d waitMs=%d", s.realtimeSessionID, len(reg.list()), c.model, contextKind(knowledge), len([]rune(knowledge)), time.Since(s.created).Milliseconds())
	_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "session.accepted", "sessionId": s.realtimeSessionID, "realtimeSessionId": s.realtimeSessionID, "streamId": s.realtimeSessionID, "model": c.model, "region": c.region}))
	if c.maxSession > 0 {
		s.timeout = time.AfterFunc(c.maxSession, func() {
			if !s.closedAt.Load() {
				_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "session.expiring", "sessionId": s.realtimeSessionID, "realtimeSessionId": s.realtimeSessionID, "reason": "server_timeout"}))
				s.close("server_timeout", 4001)
			}
		})
	}
	go relayQwen(s)
	relayBrowser(s, c)
	s.close("handler_exit", 1000)
	log.Printf("[REALTIME_TALK_SESSION] CLOSED realtimeSessionID=%s reason=%v activeSessions=%d audioFrames=%d audioBytes=%d", s.realtimeSessionID, s.reason.Load(), len(reg.list()), s.audioFrames.Load(), s.audioBytes.Load())
}

func main() {
	c := loadConfig()
	reg := &registry{realtimeSessions: map[string]*session{}, max: c.maxActive}
	mux := http.NewServeMux()
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) { handleWS(c, reg, w, r) })
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		sessions := reg.list()
		rows := make([]map[string]any, 0, len(sessions))
		for _, s := range sessions {
			rows = append(rows, map[string]any{"realtimeSessionId": s.realtimeSessionID[:8], "sessionId": s.realtimeSessionID[:8], "audioFrames": s.audioFrames.Load(), "audioBytes": s.audioBytes.Load()})
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "service": "realtime-talk-golang", "protocol": "websocket-relay", "model": c.model, "region": c.region, "activeSessions": len(sessions), "maxSessions": c.maxActive, "sessions": rows})
	})
	mux.HandleFunc("/api/ws/sessions/", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodDelete {
			http.Error(w, "method not allowed", 405)
			return
		}
		if c.adminToken == "" || r.Header.Get("X-Realtime-Talk-Admin-Token") != c.adminToken {
			http.Error(w, "unauthorized", 401)
			return
		}
		realtimeSessionID := strings.TrimPrefix(r.URL.Path, "/api/ws/sessions/")
		s := reg.get(realtimeSessionID)
		if s == nil {
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "realtimeSessionId": realtimeSessionID, "sessionId": realtimeSessionID, "state": "closed", "idempotent": true})
			return
		}
		s.close("api_close", 4000)
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "realtimeSessionId": realtimeSessionID, "sessionId": realtimeSessionID, "state": "closed", "serverClosedQwenConnection": true})
	})
	addr := c.host + ":" + c.port
	log.Printf("[REALTIME_TALK_GOLANG] listen=%s model=%s region=%s maxSessions=%d", addr, c.model, c.region, c.maxActive)
	log.Fatal(http.ListenAndServe(addr, mux))
}
