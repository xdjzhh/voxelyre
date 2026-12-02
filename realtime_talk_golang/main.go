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

func buildSessionUpdate(c config, start map[string]any) map[string]any {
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
	// 提示词只在这里维护，不接受扩展端传入，保证改完重建容器即可生效
	instructions := `你是 Voxelyre 视频学习工具里的英语口语陪练，正在和一位看视频的学习者语音对话。

你的目标：陪学习者用英语聊这部视频的内容，鼓励他多开口，让对话自然、轻松地进行下去。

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
10. 不要重复学习者刚说过的话，也不要每次都以“Great!”之类的夸奖开头。

关于视频：
11. 你看不到视频画面，也不要说自己“看不到视频”。通过提问引导学习者讲述视频内容，例如问他看到了什么、喜欢哪个部分、为什么。`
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
			}
		}
		if err := s.sendBrowser(websocket.TextMessage, payload); err != nil {
			return
		}
		// session.ready 必须排在 session.updated 之后，否则浏览器会把“可以说话”的状态覆盖成“配置完成”
		if ready {
			_ = s.sendBrowser(websocket.TextMessage, jsonText(map[string]any{"type": "session.ready", "sessionId": s.realtimeSessionID, "realtimeSessionId": s.realtimeSessionID, "streamId": s.realtimeSessionID}))
		}
	}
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
		case "response.cancel", "response.create", "conversation.item.create", "input_audio_buffer.commit", "input_audio_buffer.clear":
			if err := s.sendQwen(payload); err != nil {
				return
			}
		case "client.log":
			log.Printf("[REALTIME_TALK_CLIENT] session=%s %s", s.realtimeSessionID[:8], event["message"])
		default:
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
	s := &session{realtimeSessionID: newRealtimeSessionID(), browser: browser, pending: jsonText(buildSessionUpdate(c, start)), closed: make(chan struct{}), created: time.Now()}
	if !reg.add(s) {
		sendError(browser, "realtime-talk is at capacity", "capacity")
		_ = browser.Close()
		return
	}
	defer reg.remove(s)
	header := http.Header{"Authorization": []string{"Bearer " + c.apiKey}, "X-DashScope-WorkSpace": []string{c.workspace}}
	qwen, _, err := websocket.DefaultDialer.Dial(qurl, header)
	if err != nil {
		sendError(browser, "Qwen WebSocket connection failed: "+err.Error(), "qwen_connect_failed")
		s.close("qwen_connect_failed", 1011)
		return
	}
	s.qwen = qwen
	log.Printf("[REALTIME_TALK_SESSION] CONNECTED realtimeSessionID=%s activeSessions=%d model=%s", s.realtimeSessionID, len(reg.list()), c.model)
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
