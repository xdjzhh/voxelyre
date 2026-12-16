package main

import (
	"context"
	"crypto/subtle"
	"log"
	"net/http"
	"strings"
	"time"
)

// ---------- 邮箱验证码 ----------
//
// 每个邮箱 + 用途只保留最新一条验证码（只存 SHA-256）：10 分钟有效、用一次即作废、最多试 5 次；
// 同一邮箱 60 秒内只能取一次、每小时最多 10 次，另按 IP 限流。
// 不该发信的情形（注册时邮箱已存在 / 重置密码时邮箱不存在）仍返回同样的成功提示，只是不发信，
// 避免被用来枚举哪些邮箱注册过。

const (
	emailCodeTTL      = 10 * time.Minute
	emailCodeResend   = 60 * time.Second
	emailCodeMaxTries = 5
	emailCodeInvalid  = "验证码错误或已过期，请重新获取"
)

type emailCodeRequest struct {
	Email   string `json:"email"`
	Purpose string `json:"purpose"`
}

func (s *server) handleEmailCode(w http.ResponseWriter, r *http.Request) {
	if retry, blocked := s.limits.emailCode.hit("send|" + clientIP(r)); blocked {
		s.tooManyAttempts(w, retry, "请求过于频繁，请稍后再试")
		return
	}
	var in emailCodeRequest
	if !decodeJSON(w, r, &in) {
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	purpose := strings.TrimSpace(in.Purpose)
	if !validEmail(email) {
		writeError(w, http.StatusBadRequest, "invalid_email", "请输入有效的邮箱地址")
		return
	}
	if purpose != "register" && purpose != "reset" {
		writeError(w, http.StatusBadRequest, "invalid_purpose", "purpose must be register or reset")
		return
	}
	if s.mailer == nil {
		writeError(w, http.StatusServiceUnavailable, "email_unavailable", "邮件服务暂不可用，请稍后再试")
		return
	}
	if retry, blocked := s.limits.emailCodeMail.hit(purpose + "|" + email); blocked {
		s.tooManyAttempts(w, retry, "该邮箱获取验证码过于频繁，请稍后再试")
		return
	}
	// 先落库再发信。条件 upsert 保证冷却期内（含并发请求）只有一次能写入，写入成功的那个才发信
	code := newDigitCode()
	tag, err := s.pool.Exec(r.Context(), `INSERT INTO email_codes (email, purpose, code_hash, ip, expires_at)
		VALUES ($1, $2, $3, $4, now() + make_interval(secs => $5))
		ON CONFLICT (email, purpose) DO UPDATE SET code_hash = EXCLUDED.code_hash, ip = EXCLUDED.ip, attempts = 0, used_at = NULL,
			expires_at = EXCLUDED.expires_at, created_at = now()
		WHERE email_codes.created_at <= now() - make_interval(secs => $6)`,
		email, purpose, sha256Hex(code), clientIP(r), int(emailCodeTTL.Seconds()), int(emailCodeResend.Seconds()))
	if err != nil {
		log.Printf("[AUTH_EMAIL_CODE] store failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	if tag.RowsAffected() == 0 {
		var createdAt time.Time
		_ = s.pool.QueryRow(r.Context(), "SELECT created_at FROM email_codes WHERE email = $1 AND purpose = $2", email, purpose).Scan(&createdAt)
		retry := int(emailCodeResend.Seconds()-time.Since(createdAt).Seconds()) + 1
		s.tooManyAttempts(w, max(retry, 1), "获取验证码过于频繁，请稍后再试")
		return
	}
	var exists bool
	if err := s.pool.QueryRow(r.Context(), "SELECT EXISTS (SELECT 1 FROM users WHERE email = $1)", email).Scan(&exists); err != nil {
		log.Printf("[AUTH_EMAIL_CODE] lookup failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	// 注册时邮箱已存在、重置时邮箱不存在：返回同样的成功提示但不发信
	if (purpose == "register") == exists {
		log.Printf("[AUTH_EMAIL_CODE] suppressed purpose=%s email_exists=%t", purpose, exists)
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "expiresIn": int(emailCodeTTL.Seconds()), "resendAfter": int(emailCodeResend.Seconds())})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	if err := s.mailer.sendCode(ctx, email, purpose, code); err != nil {
		log.Printf("[AUTH_EMAIL_CODE] send failed purpose=%s: %v", purpose, err)
		// 发信失败就删掉刚写的记录让用户能立刻重试；按哈希只删这一条，不会误删之后新生成的
		_, _ = s.pool.Exec(r.Context(), "DELETE FROM email_codes WHERE email = $1 AND purpose = $2 AND code_hash = $3", email, purpose, sha256Hex(code))
		writeError(w, http.StatusBadGateway, "email_send_failed", "邮件发送失败，请稍后重试")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "expiresIn": int(emailCodeTTL.Seconds()), "resendAfter": int(emailCodeResend.Seconds())})
}

// consumeEmailCode 校验并作废验证码。不存在 / 过期 / 已用 / 错误 / 试太多次都返回 false，
// 对外只给同一个提示。
func (s *server) consumeEmailCode(ctx context.Context, email, purpose, code string) bool {
	code = strings.TrimSpace(code)
	if !digitCodePattern.MatchString(code) {
		return false
	}
	var (
		hash      string
		attempts  int
		used      *time.Time
		expiresAt time.Time
	)
	err := s.pool.QueryRow(ctx, "SELECT code_hash, attempts, used_at, expires_at FROM email_codes WHERE email = $1 AND purpose = $2", email, purpose).
		Scan(&hash, &attempts, &used, &expiresAt)
	if err != nil || used != nil || attempts >= emailCodeMaxTries || !expiresAt.After(time.Now()) {
		return false
	}
	if subtle.ConstantTimeCompare([]byte(hash), []byte(sha256Hex(code))) != 1 {
		_, _ = s.pool.Exec(ctx, "UPDATE email_codes SET attempts = attempts + 1 WHERE email = $1 AND purpose = $2", email, purpose)
		return false
	}
	// 条件更新：同一个验证码并发提交时只有一次能成功
	tag, err := s.pool.Exec(ctx, "UPDATE email_codes SET used_at = now() WHERE email = $1 AND purpose = $2 AND used_at IS NULL", email, purpose)
	return err == nil && tag.RowsAffected() == 1
}

type passwordResetRequest struct {
	Email       string `json:"email"`
	Code        string `json:"code"`
	NewPassword string `json:"newPassword"`
}

// handlePasswordReset 用邮箱验证码重置密码，并吊销该用户所有设备的会话。
func (s *server) handlePasswordReset(w http.ResponseWriter, r *http.Request) {
	if retry, blocked := s.limits.emailCode.hit("reset|" + clientIP(r)); blocked {
		s.tooManyAttempts(w, retry, "请求过于频繁，请稍后再试")
		return
	}
	var in passwordResetRequest
	if !decodeJSON(w, r, &in) {
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if !validEmail(email) {
		writeError(w, http.StatusBadRequest, "invalid_email", "请输入有效的邮箱地址")
		return
	}
	if len(in.NewPassword) < 8 || len(in.NewPassword) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_password", "密码长度需在 8 到 128 位之间")
		return
	}
	if s.mailer == nil {
		writeError(w, http.StatusServiceUnavailable, "email_unavailable", "邮件服务暂不可用，请稍后再试")
		return
	}
	// 邮箱不存在也报验证码错误，不暴露哪些邮箱注册过
	var userID string
	if err := s.pool.QueryRow(r.Context(), "SELECT id FROM users WHERE email = $1", email).Scan(&userID); err != nil || !s.consumeEmailCode(r.Context(), email, "reset", in.Code) {
		writeError(w, http.StatusBadRequest, "invalid_code", emailCodeInvalid)
		return
	}
	hash, err := s.limitedHash(in.NewPassword)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	if _, err := s.pool.Exec(r.Context(), "UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", userID, hash); err != nil {
		log.Printf("[AUTH_PASSWORD_RESET] update failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	// 改密后所有设备都要重新登录
	_, _ = s.pool.Exec(r.Context(), "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", userID)
	log.Printf("[AUTH_PASSWORD_RESET] password reset for user %s", userID)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
