package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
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

// 字幕不超过 4000 字符时原文直接进提示词；超过时用视频概要，概要写超了截到 2000 字符
func TestVideoKnowledgeUsesBriefForLongTranscript(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"` + strings.Repeat("概", maxBriefRunes+50) + `"}}]}`))
	}))
	defer server.Close()
	config := `{"brief":{"strategy":"sequential","models":[{"url":"` + server.URL + `","model":"test-model","apiKey":"test"}]}}`
	path := filepath.Join(t.TempDir(), "ai-chains.json")
	if err := os.WriteFile(path, []byte(config), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AI_CHAINS_PATH", path)

	long := strings.Repeat("字", maxDirectTranscriptRunes+1)
	got := videoKnowledge("session-knowledge", long)
	if !strings.HasPrefix(got, "【视频概要】") {
		t.Fatalf("long transcript: got %q..., want a brief", firstRunes(got, 20))
	}
	if body := strings.TrimPrefix(got, "【视频概要】（根据到当前播放位置为止的全部字幕整理）\n"); len([]rune(body)) > maxBriefRunes {
		t.Fatalf("brief has %d runes, want at most %d", len([]rune(body)), maxBriefRunes)
	}
}

// 没有字幕时什么都不加；短字幕直接放原文；长字幕的概要失败时放最接近当前播放位置（末尾）的那段字幕
func TestVideoKnowledgeWithoutBriefModel(t *testing.T) {
	// 不存在的配置文件：没有可用模型，长字幕的概要一定失败
	t.Setenv("AI_CHAINS_PATH", filepath.Join(t.TempDir(), "missing.json"))

	if got := videoKnowledge("session-knowledge", "  "); got != "" {
		t.Fatalf("empty transcript: got %q, want nothing", got)
	}
	for _, size := range []int{10, maxDirectTranscriptRunes} {
		transcript := strings.Repeat("字", size)
		if got := videoKnowledge("session-knowledge", transcript); got != transcriptBlock+transcript {
			t.Fatalf("transcript of %d runes: got %q..., want the transcript itself", size, firstRunes(got, 40))
		}
	}

	// 前半段是较早的字幕，后半段是最接近当前播放位置的字幕；兜底只能带后半段
	recent := strings.Repeat("新", maxDirectTranscriptRunes)
	got := videoKnowledge("session-knowledge", strings.Repeat("旧", 3000)+recent)
	want := "【视频字幕】（到当前播放位置为止的全部字幕过长，这里只保留了最接近当前播放位置的部分）\n" + recent
	if got != want {
		t.Fatalf("fallback: got %d runes starting with %q..., want exactly the last %d runes of the transcript", len([]rune(got)), firstRunes(got, 40), maxDirectTranscriptRunes)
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
