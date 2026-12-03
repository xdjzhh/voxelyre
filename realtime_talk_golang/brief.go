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

// 视频概要（brief）：上下文对话开始时，用“到目前为止的全部字幕”一次性生成一份要点，
// 让陪练在开场时就知道视频的整体脉络。只在会话开始时调用一次，不做周期性总结。
// 用哪些模型，由 ai-chains.json 的 brief 链决定：每次请求从「模型 × Key」里随机挑一个开始，
// 失败就换下一个；被限流（HTTP 429 / 1302 / 1305）的 Key 冷却一段时间，期间直接跳过。全部失败就不带概要。
const briefSystemPrompt = "你是视频学习助手。请根据给出的视频字幕，用中文写一份简短的对话参考（不超过 200 字），包含：视频主题、目前讲到的要点（3 条以内）、可以和学习者讨论的 2 个具体角度。直接输出内容，不要标题和多余说明。"

// 每一步的时限：概要只是锦上添花，不能让学习者等太久。按步计算而不是整条链共用，
// 否则第一步慢一点就会把后面步骤的预算耗光，兜底模型实际上轮不到。
const briefTimeout = 8 * time.Second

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
		"max_tokens":  400,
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

// cleanBrief 去掉模型可能加的 Markdown 加粗；去掉后为空视为失败
func cleanBrief(model, content string) (string, error) {
	brief := strings.TrimSpace(strings.ReplaceAll(content, "**", ""))
	if brief == "" {
		return "", fmt.Errorf("%s: empty brief", model)
	}
	return brief, nil
}

// fetchBrief 逐个尝试本次的候选目标，返回第一个成功的结果；全部失败返回空字符串
func fetchBrief(sessionID, transcript string) string {
	started := time.Now()
	runes := []rune(strings.TrimSpace(transcript))
	if len(runes) > maxBriefTranscriptRunes {
		// 过长时保留开头和结尾，中间省略
		head, tail := maxBriefTranscriptRunes*2/3, maxBriefTranscriptRunes/3
		kept := append([]rune{}, runes[:head]...)
		kept = append(kept, '…')
		runes = append(kept, runes[len(runes)-tail:]...)
	}
	candidates := briefChain()
	if len(candidates) == 0 {
		log.Printf("[REALTIME_TALK_BRIEF] session=%s has no available target (no model configured, empty key, or all keys cooling), continuing without brief", sessionID[:8])
		return ""
	}
	for _, step := range candidates {
		stepStarted := time.Now()
		ctx, cancel := context.WithTimeout(context.Background(), briefTimeout)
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
