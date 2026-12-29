package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

// 第一把 Key 被限流（429）后进入冷却，本次换第二把 Key；之后的请求不再碰第一把
func TestFetchBriefCoolsRateLimitedKey(t *testing.T) {
	var mu sync.Mutex
	hits := map[string]int{}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Authorization")
		mu.Lock()
		hits[key]++
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if key == "Bearer limited" {
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(`{"error":{"message":"rate limited"}}`))
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"视频概要"}}]}`))
	}))
	defer server.Close()

	config := `{"brief":{"strategy":"sequential","cooldownSeconds":60,"models":[` +
		`{"url":"` + server.URL + `","model":"test-model","apiKey":["${TEST_LIMITED_KEY}","${TEST_GOOD_KEY}"]}]}}`
	path := filepath.Join(t.TempDir(), "ai-chains.json")
	if err := os.WriteFile(path, []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AI_CHAINS_PATH", path)
	t.Setenv("TEST_LIMITED_KEY", "limited")
	t.Setenv("TEST_GOOD_KEY", "good")

	for attempt := 1; attempt <= 2; attempt++ {
		if brief := fetchBrief("session-cooldown", "字幕"); brief != "视频概要" {
			t.Fatalf("attempt %d: brief = %q, want the good key's result", attempt, brief)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if hits["Bearer limited"] != 1 || hits["Bearer good"] != 2 {
		t.Fatalf("hits = %v, want the limited key hit once and the good key twice", hits)
	}
	if !isCooling("limited", time.Now()) || isCooling("good", time.Now()) {
		t.Fatal("only the rate-limited key should be cooling")
	}
}

// 视频概要已停用：字幕再长也不调用模型，只把最接近当前播放位置（末尾）的 4000 字符放进提示词
func TestVideoKnowledgeKeepsRecentTranscriptWithoutBrief(t *testing.T) {
	var hits atomic.Int64
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"视频概要"}}]}`))
	}))
	defer server.Close()
	config := `{"brief":{"strategy":"sequential","models":[{"url":"` + server.URL + `","model":"test-model","apiKey":"test"}]}}`
	path := filepath.Join(t.TempDir(), "ai-chains.json")
	if err := os.WriteFile(path, []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AI_CHAINS_PATH", path)

	// 前半段是较早的字幕，后半段是最接近当前播放位置的字幕；提示词里只能出现后半段
	recent := strings.Repeat("新", maxTranscriptRunes)
	got := videoKnowledge("session-knowledge", strings.Repeat("旧", 3000)+recent)
	if want := transcriptBlock + recent; got != want {
		t.Fatalf("long transcript: got %d runes starting with %q..., want the header and exactly the last %d runes of the transcript", len([]rune(got)), firstRunes(got, 40), maxTranscriptRunes)
	}
	if count := hits.Load(); count != 0 {
		t.Fatalf("brief model was called %d times, want 0 while the brief is disabled", count)
	}
}

// 没有字幕时什么都不加；短字幕直接放原文
func TestVideoKnowledgeKeepsShortTranscript(t *testing.T) {
	if got := videoKnowledge("session-knowledge", "  "); got != "" {
		t.Fatalf("empty transcript: got %q, want nothing", got)
	}
	for _, size := range []int{10, maxTranscriptRunes} {
		transcript := strings.Repeat("字", size)
		if got := videoKnowledge("session-knowledge", transcript); got != transcriptBlock+transcript {
			t.Fatalf("transcript of %d runes: got %q..., want the transcript itself", size, firstRunes(got, 40))
		}
	}
}

// 扩展端发来的视频标题和字幕分别截断，互不影响：标题只保留开头 500 字符，字幕保留最后 4000 字符
func TestClipIncomingContext(t *testing.T) {
	title := strings.Repeat("题", maxIncomingTitleRunes)
	cases := []struct {
		name                      string
		title, transcript         string
		wantTitle, wantTranscript string
	}{
		{name: "within the limits is kept as is", title: title, transcript: strings.Repeat("旧", 3000) + strings.Repeat("新", 1000), wantTitle: title, wantTranscript: strings.Repeat("旧", 3000) + strings.Repeat("新", 1000)},
		{name: "long transcript keeps its last 4000 runes", title: title, transcript: strings.Repeat("旧", 3000) + strings.Repeat("新", 2000), wantTitle: title, wantTranscript: strings.Repeat("旧", 2000) + strings.Repeat("新", 2000)},
		{name: "long title keeps its first 500 runes", title: strings.Repeat("题", 6000), transcript: strings.Repeat("字", 4000), wantTitle: strings.Repeat("题", 500), wantTranscript: strings.Repeat("字", 4000)},
		{name: "short transcript does not give the title more room", title: strings.Repeat("题", 6000), transcript: strings.Repeat("字", 1000), wantTitle: strings.Repeat("题", 500), wantTranscript: strings.Repeat("字", 1000)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			gotTitle, gotTranscript := clipIncomingContext(tc.title, tc.transcript)
			if gotTitle != tc.wantTitle || gotTranscript != tc.wantTranscript {
				t.Fatalf("clipIncomingContext() kept %d title runes and %d transcript runes, want %d and %d", len([]rune(gotTitle)), len([]rune(gotTranscript)), len([]rune(tc.wantTitle)), len([]rune(tc.wantTranscript)))
			}
			if total := len([]rune(gotTitle)) + len([]rune(gotTranscript)); total > maxIncomingContextRunes {
				t.Fatalf("clipped context has %d runes, want at most %d", total, maxIncomingContextRunes)
			}
		})
	}
}

func firstRunes(text string, count int) string {
	if runes := []rune(text); len(runes) > count {
		return string(runes[:count])
	}
	return text
}

// 新写法（对象）和旧写法（数组）都能读；apiKey 写成字符串或数组都可以
func TestParseChains(t *testing.T) {
	chains, err := parseChains([]byte(`{
		"new": {"strategy":"random","cooldownSeconds":30,"models":[{"url":"u","model":"m","apiKey":["a","b"]}]},
		"old": [{"url":"u","model":"m2","apiKey":"c"}]
	}`))
	if err != nil {
		t.Fatal(err)
	}
	if newChain := chains["new"]; !newChain.random() || newChain.cooldown() != 30*time.Second || len(newChain.Models) != 1 || len(newChain.Models[0].APIKey) != 2 {
		t.Fatalf("object chain parsed wrong: %+v", chains["new"])
	}
	if oldChain := chains["old"]; oldChain.random() || oldChain.cooldown() != defaultCooldownSeconds*time.Second || len(oldChain.Models) != 1 || oldChain.Models[0].APIKey[0] != "c" {
		t.Fatalf("array chain parsed wrong: %+v", chains["old"])
	}
	if _, err := parseChains([]byte(`{"bad": {"models": [{"apiKey": 1}]}}`)); err == nil {
		t.Fatal("expected a non-string apiKey to be rejected")
	}
}

// 一个变量里用逗号或换行写多把 Key，加载时拆成多把，空的忽略
func TestResolveKeysSplitsMultiKeyVariable(t *testing.T) {
	t.Setenv("TEST_MULTI_KEY", " first , second\nthird, ,fourth ")
	t.Setenv("TEST_EMPTY_KEY", "")
	got := resolveKeys(keyList{"${TEST_MULTI_KEY}", "${TEST_EMPTY_KEY}", "plain"})
	want := []string{"first", "second", "third", "fourth", "plain"}
	if len(got) != len(want) {
		t.Fatalf("resolveKeys() = %q, want %q", got, want)
	}
	for index := range want {
		if got[index] != want[index] {
			t.Fatalf("resolveKeys() = %q, want %q", got, want)
		}
	}
}
func TestRegistryKeepsRealtimeConnectionsIsolated(t *testing.T) {
	r := &registry{realtimeSessions: map[string]*session{}}
	first := &session{realtimeSessionID: "realtime-one", closed: make(chan struct{})}
	second := &session{realtimeSessionID: "realtime-two", closed: make(chan struct{})}
	if !r.add(first) || !r.add(second) {
		t.Fatal("expected both realtime connections to register")
	}
	if got := len(r.list()); got != 2 {
		t.Fatalf("active realtime session count = %d, want 2", got)
	}
	if r.get(first.realtimeSessionID) != first || r.get(second.realtimeSessionID) != second {
		t.Fatal("realtime connections were not independently routable")
	}
	r.remove(first)
	if r.get(first.realtimeSessionID) != nil || r.get(second.realtimeSessionID) != second {
		t.Fatal("removing one realtime connection affected another")
	}
}

// newWSPair 建立一条本地 WebSocket 连接，返回客户端一端和被服务端接受的一端
func newWSPair(t *testing.T) (client *websocket.Conn, accepted *websocket.Conn) {
	t.Helper()
	acceptedCh := make(chan *websocket.Conn, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if conn, err := upgrader.Upgrade(w, r, nil); err == nil {
			acceptedCh <- conn
		}
	}))
	t.Cleanup(server.Close)
	client, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http"), nil)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	accepted = <-acceptedCh
	t.Cleanup(func() { _ = accepted.Close() })
	return client, accepted
}

// 扩展端不再使用的实时对话控制消息不转发给 Qwen：浏览器发来时只收到 unsupported_event，Qwen 一端收不到任何消息
func TestRelayBrowserDoesNotForwardRealtimeControlEvents(t *testing.T) {
	browser, browserEnd := newWSPair(t)
	qwenClient, qwenEnd := newWSPair(t)
	s := &session{realtimeSessionID: "relay-test", browser: browserEnd, qwen: qwenEnd, closed: make(chan struct{}), created: time.Now()}
	done := make(chan struct{})
	go func() {
		relayBrowser(s, config{})
		close(done)
	}()

	events := []string{"conversation.item.create", "response.create", "response.cancel", "input_audio_buffer.commit", "input_audio_buffer.clear"}
	for _, typ := range events {
		if err := browser.WriteJSON(map[string]any{"type": typ, "item": map[string]any{"content": strings.Repeat("长", 100)}}); err != nil {
			t.Fatal(err)
		}
	}
	for range events {
		var event struct {
			Type  string `json:"type"`
			Error struct {
				Code string `json:"code"`
			} `json:"error"`
		}
		if err := browser.ReadJSON(&event); err != nil {
			t.Fatal(err)
		}
		if event.Type != "error" || event.Error.Code != "unsupported_event" {
			t.Fatalf("got %+v, want error code %q", event, "unsupported_event")
		}
	}
	// Qwen 一端在短时间内不应收到任何消息
	_ = qwenClient.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
	var forwarded map[string]any
	if err := qwenClient.ReadJSON(&forwarded); err == nil {
		t.Fatalf("event %v was forwarded to Qwen", forwarded["type"])
	}

	// 会话仍然可用：session.stop 照常结束转发
	if err := browser.WriteJSON(map[string]any{"type": "session.stop"}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("relayBrowser did not stop after session.stop")
	}
}

// 陪伴Max：扩展端发来的最近字幕只保留最后 200 个字符，包成一条用户文本消息送给 Qwen；空字幕不发
func TestRelayCompanionSnippetIsClippedAndSentAsUserText(t *testing.T) {
	long := strings.Repeat("旧", 150) + strings.Repeat("新", 150)
	cases := []struct {
		name, text string
		want       string
	}{
		{name: "long subtitle keeps its last 200 runes", text: long, want: strings.Repeat("旧", 50) + strings.Repeat("新", 150)},
		{name: "short subtitle is kept as is", text: " Hello world ", want: "Hello world"},
		{name: "empty subtitle sends nothing", text: "  ", want: ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			browser, browserEnd := newWSPair(t)
			qwenClient, qwenEnd := newWSPair(t)
			s := &session{realtimeSessionID: "companion-test", browser: browserEnd, qwen: qwenEnd, closed: make(chan struct{}), created: time.Now()}
			done := make(chan struct{})
			go func() {
				relayBrowser(s, config{})
				close(done)
			}()
			defer func() {
				_ = browser.WriteJSON(map[string]any{"type": "session.stop"})
				select {
				case <-done:
				case <-time.After(5 * time.Second):
					t.Error("relayBrowser did not stop after session.stop")
				}
			}()
			if err := browser.WriteJSON(map[string]any{"type": "subtitle.context", "text": tc.text}); err != nil {
				t.Fatal(err)
			}
			if tc.want == "" {
				_ = qwenClient.SetReadDeadline(time.Now().Add(200 * time.Millisecond))
				var forwarded map[string]any
				if err := qwenClient.ReadJSON(&forwarded); err == nil {
					t.Fatalf("event %v was sent to Qwen for an empty subtitle", forwarded["type"])
				}
				return
			}
			_ = qwenClient.SetReadDeadline(time.Now().Add(5 * time.Second))
			var event struct {
				Type string `json:"type"`
				Item struct {
					Type    string `json:"type"`
					Role    string `json:"role"`
					Content []struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"content"`
				} `json:"item"`
			}
			if err := qwenClient.ReadJSON(&event); err != nil {
				t.Fatal(err)
			}
			if event.Type != "conversation.item.create" || event.Item.Type != "message" || event.Item.Role != "user" || len(event.Item.Content) != 1 {
				t.Fatalf("got %+v, want one user message item", event)
			}
			if event.Item.Content[0].Type != "input_text" || event.Item.Content[0].Text != companionSnippetBlock+tc.want {
				t.Fatalf("text = %q, want the subtitle block followed by the last %d runes", event.Item.Content[0].Text, maxCompanionSnippetRunes)
			}
		})
	}
}

// 陪伴Max 使用自己的提示词；上下文对话和闲聊的提示词不受影响
func TestTalkInstructionsKeepsCompanionSeparate(t *testing.T) {
	if got := talkInstructions("companion", "", ""); got != talkBasePrompt+talkCompanionPrompt {
		t.Fatalf("companion instructions = %q..., want the base prompt followed by the companion prompt", firstRunes(got, 40))
	}
	if got := talkInstructions("chat", "视频标题：x", "字幕"); got != talkBasePrompt+talkChatPrompt {
		t.Fatalf("chat instructions = %q..., want the base prompt followed by the chat prompt", firstRunes(got, 40))
	}
	if got, want := talkInstructions("context", "视频标题：x", "字幕"), talkBasePrompt+talkContextPrompt+"\n\n【视频信息】\n视频标题：x\n\n字幕"; got != want {
		t.Fatalf("context instructions = %q..., want %q...", firstRunes(got, 40), firstRunes(want, 40))
	}
}
