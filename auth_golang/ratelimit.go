package main

import (
	"log"
	"net/http"
	"strconv"
	"sync"
	"time"
)

// ---------- 内存限流（单实例部署在 A 上，够用） ----------

type bucket struct {
	count   int
	resetAt time.Time
}

type limiter struct {
	name    string
	max     int
	window  time.Duration
	mu      sync.Mutex
	buckets map[string]*bucket
}

func newLimiter(name string, max int, window time.Duration) *limiter {
	return &limiter{name: name, max: max, window: window, buckets: map[string]*bucket{}}
}

// hit 计一次并返回 (建议重试秒数, 是否超限)。
func (l *limiter) hit(key string) (int, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= 20000 {
			l.gcLocked(now)
		}
		if len(l.buckets) >= 100000 {
			l.buckets = map[string]*bucket{}
		}
		b = &bucket{resetAt: now.Add(l.window)}
		l.buckets[key] = b
	}
	if now.After(b.resetAt) {
		b.count, b.resetAt = 0, now.Add(l.window)
	}
	if b.count >= l.max {
		return int(b.resetAt.Sub(now).Seconds()) + 1, true
	}
	b.count++
	return 0, false
}

func (l *limiter) blocked(key string) (int, bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	b, ok := l.buckets[key]
	if !ok || now.After(b.resetAt) || b.count < l.max {
		return 0, false
	}
	return int(b.resetAt.Sub(now).Seconds()) + 1, true
}

func (l *limiter) reset(key string) {
	l.mu.Lock()
	delete(l.buckets, key)
	l.mu.Unlock()
}

func (l *limiter) gcLocked(now time.Time) {
	for key, b := range l.buckets {
		if now.After(b.resetAt) {
			delete(l.buckets, key)
		}
	}
}

func (l *limiter) cleanup() {
	l.mu.Lock()
	l.gcLocked(time.Now())
	l.mu.Unlock()
}

// limiters：登录按“IP+邮箱”的失败次数限流；注册按 IP 的尝试次数限流；
// 刷新令牌与授权码兑换（无需登录态、只凭令牌/授权码的接口）按 IP 限流；
// 发验证码 / 重置密码按 IP 限流，另按“用途+邮箱”限制每个邮箱的取码次数。
type limiters struct {
	login         *limiter
	register      *limiter
	refresh       *limiter
	token         *limiter
	emailCode     *limiter
	emailCodeMail *limiter
}

func newLimiters() *limiters {
	return &limiters{
		login:         newLimiter("login", 10, 15*time.Minute),
		register:      newLimiter("register", 30, time.Hour),
		refresh:       newLimiter("refresh", 120, 15*time.Minute),
		token:         newLimiter("token", 60, 15*time.Minute),
		emailCode:     newLimiter("emailCode", 30, time.Hour),
		emailCodeMail: newLimiter("emailCodeMail", 10, time.Hour),
	}
}

func (l *limiters) cleanupLoop() {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		l.login.cleanup()
		l.register.cleanup()
		l.refresh.cleanup()
		l.token.cleanup()
		l.emailCode.cleanup()
		l.emailCodeMail.cleanup()
	}
}

// tooManyAttempts 返回 429；retryAfter 让前端能直接显示倒计时。
func (s *server) tooManyAttempts(w http.ResponseWriter, retry int, message string) {
	log.Printf("[AUTH_LIMIT] %s", message)
	retry = max(retry, 1)
	w.Header().Set("Retry-After", strconv.Itoa(retry))
	writeJSON(w, http.StatusTooManyRequests, map[string]any{"error": "too_many_attempts", "message": message, "retryAfter": retry})
}
