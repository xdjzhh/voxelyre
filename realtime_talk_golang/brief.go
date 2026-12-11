package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// 提示词里关于视频的内容（videoKnowledge）在上下文对话开始时生成一次，之后不再更新：
// 现在只放视频标题和到当前播放位置为止、最近的 maxTranscriptRunes 个字符的字幕原文，不再生成视频概要。
// 视频概要（brief）暂时停用：下面的 brief 链（配置读取、Key 冷却、模型调用）保留不动，要恢复时把 videoKnowledge 里注释掉的分支打开即可。
// brief 链用哪些模型，由 ai-chains.json 决定：每次请求从「模型 × Key」里随机挑一个开始，
// 失败就换下一个；被限流（HTTP 429 / 1302 / 1305）的 Key 冷却一段时间，期间直接跳过。
const briefSystemPrompt = "你是视频学习助手。请根据给出的视频字幕，用中文写一份视频总结（不超过 1000 字），按视频讲解的顺序包含：视频主题、主要内容的要点、最后讲到的内容、可以和学习者讨论的 2 个具体角度。直接输出内容，不要标题和多余说明。"

// 提示词里最多放多少个字符的字幕：超过时只保留最接近当前播放位置的那一段
const maxTranscriptRunes = 4000

// 扩展端发来的上下文长度上限（字符）：视频标题（videoContext）和字幕（videoTranscript）分别截断后的字符数合计不会超过这个数（见 clipIncomingContext）。
// 用来防止有人绕过扩展，直接给中继发超长内容；正常的扩展最多只发 maxTranscriptRunes 个字符的字幕加上标题，这里留了一点余量
const maxIncomingContextRunes = 4500

// 视频概要的上限（字符）；模型写超了就截断。上限越大生成越慢，越容易超过每个目标的时限
const maxBriefRunes = 1000

// 概要的总时限：整条 brief 链共用，超过就直接退回字幕，不让学习者等太久。
// 每个目标最多用剩余的时间，所以第一个目标慢一点时，后面的目标还能用剩下的时间。
const briefTimeout = 30 * time.Second

// 送入模型的字幕上限（字符）
const maxBriefTranscriptRunes = 60000

// 配置里没写 cooldownSeconds 时的冷却时间
const defaultCooldownSeconds = 60

var briefClient = &http.Client{Timeout: briefTimeout}

// chainModel 是 ai-chains.json 里的一个模型：接口地址 + 模型名 + Key（可以有多把），以及该模型自己的附加请求参数
type chainModel struct {
	URL    string         `json:"url"`
	Model  string         `json:"model"`
	APIKey keyList        `json:"apiKey"`
	Params map[string]any `json:"params"`

	// keys 是 APIKey 解析出的实际 Key，加载配置时拆分好，调用时直接用
	keys []string
}

// keyList 是一个模型的 Key 列表：配置里可以写一个 ${变量名}，或写成数组（同一平台的多个账号）
type keyList []string

func (k *keyList) UnmarshalJSON(data []byte) error {
	var single string
	if err := json.Unmarshal(data, &single); err == nil {
		*k = keyList{single}
		return nil
	}
	var list []string
	if err := json.Unmarshal(data, &list); err != nil {
		return errors.New("apiKey must be a string or an array of strings")
	}
	*k = list
	return nil
}

// chainConfig 是一条链：调用顺序（random 随机 / sequential 按顺序）、冷却秒数、模型列表
type chainConfig struct {
	Strategy        string       `json:"strategy"`
	CooldownSeconds int          `json:"cooldownSeconds"`
	Models          []chainModel `json:"models"`
}

func (c chainConfig) random() bool {
	return strings.EqualFold(strings.TrimSpace(c.Strategy), "random")
}

func (c chainConfig) cooldown() time.Duration {
	if c.CooldownSeconds > 0 {
		return time.Duration(c.CooldownSeconds) * time.Second
	}
	return defaultCooldownSeconds * time.Second
}

// briefCandidate 是本次请求可用的一个调用目标：某个模型 + 一把 Key
type briefCandidate struct {
	model    chainModel
	apiKey   string
	cooldown time.Duration
	// name 只用于日志；模型配了多把 Key 时带上序号，才能看出是哪个账号
	name string
}

var envReference = regexp.MustCompile(`^\$\{([A-Za-z_][A-Za-z0-9_]*)}$`)

// chainsPath 模型链配置文件：默认找当前目录或可执行文件旁的 ai-chains.json，容器里由 AI_CHAINS_PATH 指定
func chainsPath() string {
	if value := strings.TrimSpace(os.Getenv("AI_CHAINS_PATH")); value != "" {
		return value
	}
	candidates := []string{"ai-chains.json"}
	if executable, err := os.Executable(); err == nil {
		candidates = append(candidates, filepath.Join(filepath.Dir(executable), "ai-chains.json"))
	}
	for _, candidate := range candidates {
		if _, err := os.Stat(candidate); err == nil {
			return candidate
		}
	}
	return candidates[0]
}

// resolveKey 取一把 Key 的实际值：明文原样返回，${变量名} 则读取环境变量
func resolveKey(ref string) string {
	value := strings.TrimSpace(ref)
	if reference := envReference.FindStringSubmatch(value); reference != nil {
		return strings.TrimSpace(os.Getenv(reference[1]))
	}
	return value
}

// resolveKeys 把配置里的 Key 解析成实际可用的列表：每个变量按逗号、分号或换行拆成多把，去掉空的
func resolveKeys(refs keyList) []string {
	keys := make([]string, 0)
	for _, ref := range refs {
		for _, part := range strings.FieldsFunc(resolveKey(ref), func(r rune) bool {
			return r == ',' || r == ';' || r == '\r' || r == '\n'
		}) {
			if part = strings.TrimSpace(part); part != "" {
				keys = append(keys, part)
			}
		}
	}
	return keys
}

var (
	chainsMu       sync.Mutex
	chainsCache    = map[string]chainConfig{}
	chainsLoadedAt time.Time
)

// briefChain 读取配置文件里的 brief 链，展开成「模型 × Key」的调用目标；文件变化后自动重新加载，不用重启
func briefChain() []briefCandidate {
	chainsMu.Lock()
	defer chainsMu.Unlock()
	path := chainsPath()
	info, err := os.Stat(path)
	if err != nil {
		log.Printf("[REALTIME_TALK_BRIEF] chains config %s not found, continuing without brief", path)
		return nil
	}
	if info.ModTime().Equal(chainsLoadedAt) {
		return briefCandidates(chainsCache["brief"])
	}
	data, err := os.ReadFile(path)
	if err != nil {
		log.Printf("[REALTIME_TALK_BRIEF] chains config %s unreadable: %v", path, err)
		return nil
	}
	chains, err := parseChains(data)
	if err != nil {
		log.Printf("[REALTIME_TALK_BRIEF] chains config %s is invalid: %v", path, err)
		return nil
	}
	chainsCache, chainsLoadedAt = chains, info.ModTime()
	return briefCandidates(chains["brief"])
}

// parseChains 解析配置文件：链写成对象是新写法（strategy / cooldownSeconds / models），写成数组是旧写法，按顺序调用
func parseChains(data []byte) (map[string]chainConfig, error) {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return nil, err
	}
	chains := make(map[string]chainConfig, len(raw))
	for name, entry := range raw {
		trimmed := bytes.TrimSpace(entry)
		var chain chainConfig
		if len(trimmed) > 0 && trimmed[0] == '[' {
			if err := json.Unmarshal(entry, &chain.Models); err != nil {
				return nil, fmt.Errorf("chain %q: %w", name, err)
			}
		} else if err := json.Unmarshal(entry, &chain); err != nil {
			return nil, fmt.Errorf("chain %q: %w", name, err)
		}
		chains[name] = resolveChainKeys(chain)
	}
	return chains, nil
}

// resolveChainKeys 在加载时把每个模型的 Key 拆分好，调用时不再解析
func resolveChainKeys(chain chainConfig) chainConfig {
	for index := range chain.Models {
		chain.Models[index].keys = resolveKeys(chain.Models[index].APIKey)
	}
	return chain
}

// briefCandidates 把模型 × Key 展开成调用目标，去掉正在冷却的 Key；random 时打乱顺序
func briefCandidates(chain chainConfig) []briefCandidate {
	candidates := make([]briefCandidate, 0)
	now := time.Now()
	for _, model := range chain.Models {
		for index, apiKey := range model.keys {
			if isCooling(apiKey, now) {
				continue
			}
			name := model.Model
			if len(model.keys) > 1 {
				name = fmt.Sprintf("%s#%d", model.Model, index+1)
			}
			candidates = append(candidates, briefCandidate{model: model, apiKey: apiKey, cooldown: chain.cooldown(), name: name})
		}
	}
	if chain.random() {
		rand.Shuffle(len(candidates), func(i, j int) { candidates[i], candidates[j] = candidates[j], candidates[i] })
	}
	return candidates
}

// 正在冷却的 Key → 冷却截止时间。同一个 Key 的所有模型共用
var (
	coolingMu   sync.Mutex
	coolingKeys = map[string]time.Time{}
)

func isCooling(apiKey string, now time.Time) bool {
	coolingMu.Lock()
	defer coolingMu.Unlock()
	until, ok := coolingKeys[apiKey]
	return ok && now.Before(until)
}

func coolKey(apiKey string, duration time.Duration) {
	coolingMu.Lock()
	defer coolingMu.Unlock()
	coolingKeys[apiKey] = time.Now().Add(duration)
}

// rateLimitedError 表示这把 Key 被限流或过载（HTTP 429 / 智谱 1302、1305），需要进入冷却
type rateLimitedError struct {
	message string
}

func (e rateLimitedError) Error() string {
	return e.message
}

// callBriefModel 统一的调用方式：补上 model 和该模型在配置里写的附加参数，然后请求 chat/completions
func callBriefModel(ctx context.Context, candidate briefCandidate, transcript string) (string, error) {
	model := candidate.model
	// 模型请求体：链自己的参数在前，配置里写的附加参数在后
	body := map[string]any{
		"model":       model.Model,
		"messages":    []briefMessage{{Role: "system", Content: briefSystemPrompt}, {Role: "user", Content: transcript}},
		"temperature": 0.3,
		"max_tokens":  2000,
	}
	for name, value := range model.Params {
		body[name] = value
	}
	payload, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(model.URL, "/")+"/chat/completions", bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+candidate.apiKey)
	resp, err := briefClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var data briefResponse
	if err := json.NewDecoder(resp.Body).Decode(&data); err != nil {
		return "", fmt.Errorf("%s: HTTP %d: %w", model.Model, resp.StatusCode, err)
	}
	if resp.StatusCode != http.StatusOK {
		message := ""
		if data.Error != nil {
			message = data.Error.Message
		}
		code := errorCode(data)
		if resp.StatusCode == http.StatusTooManyRequests || code == "1302" || code == "1305" {
			return "", rateLimitedError{message: fmt.Sprintf("%s: HTTP %d code=%s %s", model.Model, resp.StatusCode, code, message)}
		}
		return "", fmt.Errorf("%s: HTTP %d code=%s %s", model.Model, resp.StatusCode, code, message)
	}
	if len(data.Choices) == 0 {
		return "", fmt.Errorf("%s: empty choices", model.Model)
	}
	return cleanBrief(model.Model, data.Choices[0].Message.Content)
}

type briefMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type briefResponse struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	} `json:"choices"`
	Error *struct {
		// 智谱的 code 可能是带引号的字符串（"1302"），也可能是数字，所以原样取出再去掉引号
		Code    json.RawMessage `json:"code"`
		Message string          `json:"message"`
	} `json:"error"`
}

// errorCode 返回错误体里的 code 文本，没有则返回空字符串
func errorCode(data briefResponse) string {
	if data.Error == nil {
		return ""
	}
	return strings.Trim(strings.TrimSpace(string(data.Error.Code)), `"`)
}

// cleanBrief 去掉模型可能加的 Markdown 加粗，并截断到 maxBriefRunes；去掉后为空视为失败
func cleanBrief(model, content string) (string, error) {
	brief := strings.TrimSpace(strings.ReplaceAll(content, "**", ""))
	if brief == "" {
		return "", fmt.Errorf("%s: empty brief", model)
	}
	if runes := []rune(brief); len(runes) > maxBriefRunes {
		// 省略号也算在上限里
		brief = string(runes[:maxBriefRunes-1]) + "…"
	}
	return brief, nil
}

// clipRunes 把过长的文本截到 limit 个字符以内：保留开头三分之二和结尾三分之一，中间用省略号连接
func clipRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	head, tail := limit*2/3, limit/3
	kept := append([]rune{}, runes[:head]...)
	kept = append(kept, '…')
	return string(append(kept, runes[len(runes)-tail:]...))
}

// tailRunes 取文本的最后 limit 个字符；文本不长时原样返回
func tailRunes(text string, limit int) string {
	runes := []rune(text)
	if len(runes) <= limit {
		return text
	}
	return string(runes[len(runes)-limit:])
}

// 扩展端发来的视频标题（videoContext）的上限（字符）：超过时只保留开头的部分（见 clipIncomingContext）。
// 正常的视频标题在 200 个字符以内，这个上限只会拦到绕过扩展发来的超长内容
const maxIncomingTitleRunes = 500

// clipIncomingContext 分别截断扩展端发来的视频标题和字幕，两者互不影响：标题只保留开头 maxIncomingTitleRunes 个字符，
// 字幕保留最接近当前播放位置的最后一部分（最多 maxTranscriptRunes 个字符），所以合计不会超过 maxIncomingContextRunes。
// 只截断不拒绝：整条消息的大小由连接的读取上限负责
func clipIncomingContext(title, transcript string) (string, string) {
	titleRunes := []rune(title)
	if len(titleRunes) > maxIncomingTitleRunes {
		titleRunes = titleRunes[:maxIncomingTitleRunes]
	}
	return string(titleRunes), tailRunes(transcript, maxTranscriptRunes)
}

// 提示词里字幕块的标题行。视频较长时只保留了最后一段，所以要告诉模型这不一定是视频的全部内容
var transcriptBlock = fmt.Sprintf("【视频字幕】（到当前播放位置为止的字幕原文，最多保留最近 %d 个字符；按时间顺序，越靠后越接近当前播放位置）\n", maxTranscriptRunes)

// videoKnowledge 返回追加到提示词里的视频内容（【视频字幕】），没有字幕时返回空字符串。
// 只在会话开始时调用一次：字幕不超过 maxTranscriptRunes 个字符时放原文，超过时只放最后（最接近当前播放位置）的那一段。
// 日志只记录长度，不输出提示词和字幕内容。
func videoKnowledge(sessionID, transcript string) string {
	text := strings.TrimSpace(transcript)
	if text == "" {
		return ""
	}
	kept := tailRunes(text, maxTranscriptRunes)
	log.Printf("[REALTIME_TALK_CONTEXT] session=%s decision=transcript transcriptRunes=%d keptRunes=%d limit=%d", sessionID[:8], len([]rune(text)), len([]rune(kept)), maxTranscriptRunes)
	return transcriptBlock + kept

	// 视频概要（brief）暂时停用，不再调用模型总结。要恢复时删除上面的 return，在函数开头加回 started := time.Now()，并打开下面这段：
	// transcriptRunes := len([]rune(text))
	// if transcriptRunes <= maxTranscriptRunes {
	// 	log.Printf("[REALTIME_TALK_CONTEXT] session=%s decision=transcript transcriptRunes=%d limit=%d", sessionID[:8], transcriptRunes, maxTranscriptRunes)
	// 	return transcriptBlock + text
	// }
	// log.Printf("[REALTIME_TALK_CONTEXT] session=%s decision=brief transcriptRunes=%d limit=%d", sessionID[:8], transcriptRunes, maxTranscriptRunes)
	// if brief := fetchBrief(sessionID, text); brief != "" {
	// 	log.Printf("[REALTIME_TALK_CONTEXT] session=%s result=brief briefRunes=%d waitMs=%d", sessionID[:8], len([]rune(brief)), time.Since(started).Milliseconds())
	// 	return "【视频概要】（根据到当前播放位置为止的全部字幕整理）\n" + brief
	// }
	// log.Printf("[REALTIME_TALK_CONTEXT] session=%s result=transcript_tail tailRunes=%d waitMs=%d (brief failed, using the end of the transcript)", sessionID[:8], maxTranscriptRunes, time.Since(started).Milliseconds())
	// return "【视频字幕】（到当前播放位置为止的全部字幕过长，这里只保留了最接近当前播放位置的部分）\n" + tailRunes(text, maxTranscriptRunes)
}

// contextKind 说明提示词里放的是哪种视频内容，只用于日志
func contextKind(knowledge string) string {
	switch {
	case strings.TrimSpace(knowledge) == "":
		return "none"
	case strings.HasPrefix(knowledge, "【视频字幕】"):
		return "transcript"
	case strings.HasPrefix(knowledge, "【视频概要】"):
		return "brief"
	default:
		return "unknown"
	}
}

// fetchBrief 逐个尝试本次的候选目标，返回第一个成功的结果；全部失败或总时限用完时返回空字符串
func fetchBrief(sessionID, transcript string) string {
	started := time.Now()
	deadline := started.Add(briefTimeout)
	runes := []rune(clipRunes(strings.TrimSpace(transcript), maxBriefTranscriptRunes))
	candidates := briefChain()
	if len(candidates) == 0 {
		log.Printf("[REALTIME_TALK_BRIEF] session=%s has no available target (no model configured, empty key, or all keys cooling), continuing without brief", sessionID[:8])
		return ""
	}
	for _, step := range candidates {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			log.Printf("[REALTIME_TALK_BRIEF] session=%s time budget of %s used up before trying step=%s, continuing without brief", sessionID[:8], briefTimeout, step.name)
			break
		}
		stepStarted := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), remaining)
		brief, err := callBriefModel(ctx, step, string(runes))
		cancel()
		if err != nil {
			var limited rateLimitedError
			if errors.As(err, &limited) {
				coolKey(step.apiKey, step.cooldown)
				log.Printf("[REALTIME_TALK_BRIEF] session=%s key of step=%s is rate limited, cooling for %s", sessionID[:8], step.name, step.cooldown)
			}
			log.Printf("[REALTIME_TALK_BRIEF] session=%s step=%s failed after %dms: %v", sessionID[:8], step.name, time.Since(stepStarted).Milliseconds(), err)
			continue
		}
		log.Printf("[REALTIME_TALK_BRIEF] session=%s step=%s ok durationMs=%d transcriptRunes=%d briefRunes=%d", sessionID[:8], step.name, time.Since(stepStarted).Milliseconds(), len(runes), len([]rune(brief)))
		return brief
	}
	log.Printf("[REALTIME_TALK_BRIEF] session=%s no step succeeded after %dms, continuing without brief", sessionID[:8], time.Since(started).Milliseconds())
	return ""
}
