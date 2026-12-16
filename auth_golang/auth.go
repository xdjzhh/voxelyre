package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"golang.org/x/crypto/argon2"
)

// ---------- 通用响应 ----------

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, map[string]string{"error": code, "message": message})
}

func decodeJSON(w http.ResponseWriter, r *http.Request, target any) bool {
	if err := json.NewDecoder(r.Body).Decode(target); err != nil {
		writeError(w, http.StatusBadRequest, "invalid_request", "request body must be JSON")
		return false
	}
	return true
}

func newID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	data := make([]byte, 36)
	hex.Encode(data, b[:4])
	data[8] = '-'
	hex.Encode(data[9:13], b[4:6])
	data[13] = '-'
	hex.Encode(data[14:18], b[6:8])
	data[18] = '-'
	hex.Encode(data[19:23], b[8:10])
	data[23] = '-'
	hex.Encode(data[24:], b[10:])
	return string(data)
}

func randomToken(size int) string {
	b := make([]byte, size)
	if _, err := rand.Read(b); err != nil {
		panic("crypto/rand unavailable: " + err.Error())
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func sha256Hex(value string) string {
	sum := sha256.Sum256([]byte(value))
	return hex.EncodeToString(sum[:])
}

// sha256Base64URL 是 PKCE 的 challenge 编码：base64url(SHA-256(verifier))，无填充
func sha256Base64URL(value string) string {
	sum := sha256.Sum256([]byte(value))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func truncate(value string, max int) string {
	runes := []rune(value)
	if len(runes) <= max {
		return value
	}
	return string(runes[:max])
}

func isUniqueViolation(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// ---------- 密码：Argon2id ----------

const (
	argonMemoryKiB = 64 * 1024
	argonTime      = 1
	argonThreads   = 2
	argonKeyLen    = 32
)

func hashPassword(password string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	key := argon2.IDKey([]byte(password), salt, argonTime, argonMemoryKiB, argonThreads, argonKeyLen)
	return fmt.Sprintf("argon2id$v=19$m=%d,t=%d,p=%d$%s$%s", argonMemoryKiB, argonTime, argonThreads,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

var argonPattern = regexp.MustCompile(`^argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$`)

func verifyPassword(encoded, password string) bool {
	parts := argonPattern.FindStringSubmatch(encoded)
	if parts == nil {
		return false
	}
	var memory, timeCost, threads int
	if _, err := fmt.Sscanf(parts[1], "%d", &memory); err != nil || memory <= 0 || memory > 1<<20 {
		return false
	}
	if _, err := fmt.Sscanf(parts[2], "%d", &timeCost); err != nil || timeCost <= 0 || timeCost > 16 {
		return false
	}
	if _, err := fmt.Sscanf(parts[3], "%d", &threads); err != nil || threads <= 0 || threads > 64 {
		return false
	}
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return false
	}
	want, err := base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(want) == 0 || len(want) > 128 {
		return false
	}
	got := argon2.IDKey([]byte(password), salt, uint32(timeCost), uint32(memory), uint8(threads), uint32(len(want)))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// dummyHash 用于账号不存在时做同参数运算，避免通过响应时间探测邮箱是否注册。
var dummyHash = func() string {
	hash, err := hashPassword("voxelyre-timing-equalizer")
	if err != nil {
		panic(err)
	}
	return hash
}()

// limitedVerify 把并发的 Argon2 运算限制在 4 个以内，防止登录接口被用来打满内存。
func (s *server) limitedVerify(encoded, password string) bool {
	s.hashes <- struct{}{}
	defer func() { <-s.hashes }()
	return verifyPassword(encoded, password)
}

func (s *server) limitedHash(password string) (string, error) {
	s.hashes <- struct{}{}
	defer func() { <-s.hashes }()
	return hashPassword(password)
}

// ---------- 用户 ----------

type user struct {
	id           string
	email        string
	displayName  string
	role         string
	vipExpiresAt *time.Time
	banned       bool
	bannedReason string
	sessionID    string
}

func (u *user) tier() string {
	if u.vipExpiresAt != nil && u.vipExpiresAt.After(time.Now()) {
		return "vip"
	}
	return "free"
}

func (u *user) public(quotas map[string]quotaView) map[string]any {
	username := u.displayName
	if username == "" {
		username = u.email
	}
	out := map[string]any{
		"id": u.id, "email": u.email, "username": username, "displayName": u.displayName,
		"role": u.role, "tier": u.tier(), "quotas": quotas, "vipExpiresAt": nil,
	}
	if u.vipExpiresAt != nil {
		out["vipExpiresAt"] = u.vipExpiresAt.Format(time.RFC3339)
	}
	return out
}

const userColumns = "id, email, display_name, role, vip_expires_at, banned, banned_reason"

type rowScanner interface{ Scan(dest ...any) error }

// scanUser 读取 userColumns；extra 用于顺带接收附加列（如登录时的 password_hash）。
func scanUser(row rowScanner, extra ...any) (*user, error) {
	var u user
	dest := []any{&u.id, &u.email, &u.displayName, &u.role, &u.vipExpiresAt, &u.banned, &u.bannedReason}
	dest = append(dest, extra...)
	if err := row.Scan(dest...); err != nil {
		return nil, err
	}
	return &u, nil
}

func (s *server) userByID(ctx context.Context, id string) (*user, error) {
	return scanUser(s.pool.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE id = $1", id))
}

var emailPattern = regexp.MustCompile(`^[a-z0-9.!#$%&'*+/=?^_` + "`" + `{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

func validEmail(email string) bool {
	return len(email) <= 254 && emailPattern.MatchString(email)
}

// clientIP 只信 nginx 覆盖写入的 X-Real-IP；直连服务（本地调试）时取 socket 地址。
func clientIP(r *http.Request) string {
	if ip := strings.TrimSpace(r.Header.Get("X-Real-IP")); ip != "" {
		return ip
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

func normalizeDeviceID(deviceID string) string {
	deviceID = truncate(strings.TrimSpace(deviceID), 128)
	if deviceID == "" {
		deviceID = newID()
	}
	return deviceID
}

// ---------- 登录会话 ----------

// createSession 新建一行会话并签发访问令牌。origin 取 "login"（页面登录/注册）或 "extension"（授权码兑换）。
func (s *server) createSession(w http.ResponseWriter, r *http.Request, u *user, deviceID, origin string) (map[string]any, error) {
	sessionID := newID()
	secret := randomToken(32)
	now := time.Now()
	_, err := s.pool.Exec(r.Context(), `INSERT INTO auth_sessions (id, user_id, device_id, refresh_hash, user_agent, ip, origin, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, sessionID, u.id, deviceID, sha256Hex(secret),
		truncate(r.UserAgent(), 200), clientIP(r), origin, now.Add(s.cfg.refreshTTL))
	if err != nil {
		return nil, err
	}
	token, err := s.signAccessToken(u, sessionID, now)
	if err != nil {
		return nil, err
	}
	setAccessCookie(w, s.cfg, token, s.tokenTTL(u))
	quotas, err := s.quotaStatus(r.Context(), u)
	if err != nil {
		return nil, err
	}
	return map[string]any{
		"token": token, "refreshToken": sessionID + "." + secret,
		"expiresIn":     int(s.tokenTTL(u).Seconds()),
		"authSessionId": sessionID, "sessionId": sessionID, "deviceId": deviceID,
		"user": u.public(quotas),
	}, nil
}

func (s *server) revokeSession(ctx context.Context, sessionID string) {
	_, _ = s.pool.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE id = $1", sessionID)
}

// ---------- 扩展登录（PKCE，与沉浸式翻译的浏览器扩展同一套流程） ----------
//
// 页面不把令牌交给扩展，只推送一次性授权码：
//  1. 扩展生成随机 verifier，把 challenge = base64url(SHA-256(verifier)) 经桥接脚本交给页面；
//  2. 页面带自己的访问令牌调 POST /api/auth/pkce/authorize {challenge}，拿到 60 秒内有效的 code；
//  3. 页面把 code 经桥接脚本交给扩展；
//  4. 扩展调 POST /api/auth/token {code, verifier}，服务端校验 SHA-256(verifier) == challenge 后
//     给扩展签发独立会话（同用户、同设备，origin = extension），扩展此后只用它自己的令牌。
// code 只存哈希、单次使用、绑定用户 + 设备 + challenge；页面退出时按设备把扩展会话一起吊销（见 handleLogout）。

const authCodeTTL = 60 * time.Second

// challenge 是 32 字节随机 verifier 的 SHA-256 的 base64url（43 字符）；放宽上限兼容更长的 verifier
var challengePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{43,128}$`)

type pkceAuthorizeRequest struct {
	Challenge string `json:"challenge"`
}

func (s *server) handlePKCEAuthorize(w http.ResponseWriter, r *http.Request, u *user) {
	var in pkceAuthorizeRequest
	if !decodeJSON(w, r, &in) {
		return
	}
	challenge := strings.TrimSpace(in.Challenge)
	if !challengePattern.MatchString(challenge) {
		writeError(w, http.StatusBadRequest, "invalid_challenge", "challenge must be base64url SHA-256")
		return
	}
	var deviceID string
	if err := s.pool.QueryRow(r.Context(), "SELECT device_id FROM auth_sessions WHERE id = $1", u.sessionID).Scan(&deviceID); err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_session", "session not found")
		return
	}
	code := randomToken(32)
	if _, err := s.pool.Exec(r.Context(), `INSERT INTO auth_codes (id, user_id, device_id, code_hash, challenge, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6)`, newID(), u.id, normalizeDeviceID(deviceID), sha256Hex(code), challenge, time.Now().Add(authCodeTTL)); err != nil {
		log.Printf("[AUTH_PKCE] authorize failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"code": code, "expiresIn": int(authCodeTTL.Seconds())})
}

type tokenRequest struct {
	Code     string `json:"code"`
	Verifier string `json:"verifier"`
}

func (s *server) handleToken(w http.ResponseWriter, r *http.Request) {
	if retry, blocked := s.limits.token.hit("token|" + clientIP(r)); blocked {
		s.tooManyAttempts(w, retry, "请求过于频繁，请稍后再试")
		return
	}
	var in tokenRequest
	if !decodeJSON(w, r, &in) {
		return
	}
	code, verifier := strings.TrimSpace(in.Code), strings.TrimSpace(in.Verifier)
	if code == "" || verifier == "" || len(verifier) > 256 {
		writeError(w, http.StatusUnauthorized, "invalid_code", "invalid code")
		return
	}
	var (
		codeID, userID, deviceID, challenge string
		used                                 *time.Time
		expires                              time.Time
	)
	err := s.pool.QueryRow(r.Context(), "SELECT id, user_id, device_id, challenge, used_at, expires_at FROM auth_codes WHERE code_hash = $1", sha256Hex(code)).
		Scan(&codeID, &userID, &deviceID, &challenge, &used, &expires)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_code", "invalid code")
		return
	}
	if used != nil {
		writeError(w, http.StatusUnauthorized, "auth_code_used", "code already used")
		return
	}
	if !expires.After(time.Now()) {
		writeError(w, http.StatusUnauthorized, "auth_code_expired", "code expired")
		return
	}
	if subtle.ConstantTimeCompare([]byte(challenge), []byte(sha256Base64URL(verifier))) != 1 {
		writeError(w, http.StatusUnauthorized, "verifier_mismatch", "verifier does not match challenge")
		return
	}
	// 条件更新保证同一个 code 并发重放时只有一次能兑换
	tag, err := s.pool.Exec(r.Context(), "UPDATE auth_codes SET used_at = now() WHERE id = $1 AND used_at IS NULL", codeID)
	if err != nil || tag.RowsAffected() != 1 {
		writeError(w, http.StatusUnauthorized, "auth_code_used", "code already used")
		return
	}
	u, err := s.userByID(r.Context(), userID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_code", "invalid code")
		return
	}
	if u.banned {
		writeError(w, http.StatusForbidden, "banned", "账号已被停用")
		return
	}
	out, err := s.createSession(w, r, u, deviceID, "extension")
	if err != nil {
		log.Printf("[AUTH_PKCE] token session failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	// 同一设备只保留一个扩展会话：页面每次登录/打开都会推送新 code，旧的随后吊销
	_, _ = s.pool.Exec(r.Context(), "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND device_id = $2 AND origin = 'extension' AND id <> $3 AND revoked_at IS NULL",
		u.id, deviceID, out["authSessionId"])
	writeJSON(w, http.StatusOK, out)
}

// ---------- 访问令牌（JWT HS256） ----------

type accessClaims struct {
	Tier string `json:"tier"`
	jwt.RegisteredClaims
}

const jwtIssuer = "voxelyre-auth"

// tokenTTL 返回该用户访问令牌的有效期：管理员单独更短（AUTH_ADMIN_ACCESS_TOKEN_TTL），
// 后台页面遇到 401 会自动刷新一次再重试，所以不影响使用。
func (s *server) tokenTTL(u *user) time.Duration {
	if u.role == "admin" && s.cfg.adminAccessTTL > 0 {
		return s.cfg.adminAccessTTL
	}
	return s.cfg.accessTTL
}

func (s *server) signAccessToken(u *user, sessionID string, now time.Time) (string, error) {
	claims := accessClaims{Tier: u.tier(), RegisteredClaims: jwt.RegisteredClaims{
		Issuer: jwtIssuer, Subject: u.id, ID: sessionID,
		IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(s.tokenTTL(u))),
	}}
	return jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString(s.cfg.jwtSecret)
}

func (s *server) parseAccessToken(token string) (*accessClaims, error) {
	var claims accessClaims
	parsed, err := jwt.ParseWithClaims(strings.TrimSpace(token), &claims, func(*jwt.Token) (any, error) {
		return s.cfg.jwtSecret, nil
	}, jwt.WithValidMethods([]string{"HS256"}), jwt.WithIssuer(jwtIssuer), jwt.WithExpirationRequired())
	if err != nil || !parsed.Valid {
		return nil, errors.New("invalid access token")
	}
	return &claims, nil
}

func cookieName() string { return getenv("AUTH_COOKIE_NAME", "vx_access") }

// bearerToken 依次从 Authorization 头、Cookie、查询参数 access_token 读取令牌。
// 浏览器的 WebSocket 不能自定义请求头，WS 握手只能走 Cookie 或查询参数。
// 后台接口前有 nginx basic-auth：Authorization 可能是浏览器的 Basic 凭据，不是 Bearer 就继续往下找。
func bearerToken(r *http.Request) string {
	if value := r.Header.Get("Authorization"); len(value) > 7 && strings.EqualFold(value[:7], "bearer ") {
		return value[7:]
	}
	if cookie, err := r.Cookie(cookieName()); err == nil && cookie.Value != "" {
		return cookie.Value
	}
	// nginx auth_request 子请求里，原始 URL（含查询参数）在 X-Original-URI 中
	raw := r.URL.RawQuery
	if original := r.Header.Get("X-Original-URI"); original != "" {
		if index := strings.IndexByte(original, '?'); index >= 0 {
			raw = original[index+1:]
		} else {
			raw = ""
		}
	}
	if raw == "" {
		return ""
	}
	values, err := url.ParseQuery(raw)
	if err != nil {
		return ""
	}
	return values.Get("access_token")
}

// resolveUser 把请求里的令牌解析成用户，并要求会话未被吊销。
func (s *server) resolveUser(r *http.Request) (*user, int) {
	claims, err := s.parseAccessToken(bearerToken(r))
	if err != nil {
		return nil, http.StatusUnauthorized
	}
	var revoked *time.Time
	err = s.pool.QueryRow(r.Context(), "SELECT revoked_at FROM auth_sessions WHERE id = $1 AND expires_at > now()", claims.ID).Scan(&revoked)
	if err != nil || revoked != nil {
		return nil, http.StatusUnauthorized
	}
	u, err := s.userByID(r.Context(), claims.Subject)
	if err != nil {
		return nil, http.StatusUnauthorized
	}
	u.sessionID = claims.ID
	if u.banned {
		return u, http.StatusForbidden
	}
	return u, 0
}

type userHandler func(http.ResponseWriter, *http.Request, *user)

func (s *server) requireUser(next userHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		u, status := s.resolveUser(r)
		if status == http.StatusForbidden {
			writeError(w, status, "banned", "账号已被停用")
			return
		}
		if status != 0 {
			writeError(w, status, "unauthorized", "invalid or expired token")
			return
		}
		next(w, r, u)
	}
}

func (s *server) requireAdmin(next userHandler) http.HandlerFunc {
	return s.requireUser(func(w http.ResponseWriter, r *http.Request, u *user) {
		if u.role != "admin" {
			writeError(w, http.StatusForbidden, "forbidden", "admin role required")
			return
		}
		next(w, r, u)
	})
}

// ---------- Cookie ----------

func setAccessCookie(w http.ResponseWriter, cfg config, token string, ttl time.Duration) {
	http.SetCookie(w, &http.Cookie{
		Name: cookieName(), Value: token, Path: "/", HttpOnly: true,
		Secure: cfg.cookieSecure, SameSite: http.SameSiteLaxMode, MaxAge: int(ttl.Seconds()),
	})
}

func clearAccessCookie(w http.ResponseWriter, cfg config) {
	http.SetCookie(w, &http.Cookie{
		Name: cookieName(), Value: "", Path: "/", HttpOnly: true,
		Secure: cfg.cookieSecure, SameSite: http.SameSiteLaxMode, MaxAge: -1,
	})
}

// ---------- 注册 / 登录 / 刷新 ----------

type credentials struct {
	Email       string `json:"email"`
	Password    string `json:"password"`
	DisplayName string `json:"displayName"`
	DeviceID    string `json:"deviceId"`
	Code        string `json:"code"` // 邮箱验证码；仅在启用了邮件服务时必填
}

func (s *server) handleRegister(w http.ResponseWriter, r *http.Request) {
	var in credentials
	if !decodeJSON(w, r, &in) {
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	if retry, blocked := s.limits.register.hit("register|" + clientIP(r)); blocked {
		s.tooManyAttempts(w, retry, "注册过于频繁，请稍后再试")
		return
	}
	if !validEmail(email) {
		writeError(w, http.StatusBadRequest, "invalid_email", "请输入有效的邮箱地址")
		return
	}
	if len(in.Password) < 8 || len(in.Password) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_password", "密码长度需在 8 到 128 位之间")
		return
	}
	name := strings.TrimSpace(in.DisplayName)
	if len([]rune(name)) > 32 {
		writeError(w, http.StatusBadRequest, "invalid_display_name", "昵称最长 32 个字符")
		return
	}
	if name == "" {
		name = strings.SplitN(email, "@", 2)[0]
	}
	// 启用了邮件服务时注册必须带邮箱验证码；校验通过即作废（只能用一次）
	if s.mailer != nil && !s.consumeEmailCode(r.Context(), email, "register", in.Code) {
		writeError(w, http.StatusBadRequest, "invalid_code", emailCodeInvalid)
		return
	}
	hash, err := s.limitedHash(in.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	u := &user{id: newID(), email: email, displayName: name, role: "user"}
	_, err = s.pool.Exec(r.Context(), "INSERT INTO users (id, email, display_name, password_hash) VALUES ($1, $2, $3, $4)", u.id, u.email, u.displayName, hash)
	if err != nil {
		if isUniqueViolation(err) {
			writeError(w, http.StatusConflict, "email_taken", "该邮箱已注册，请直接登录")
			return
		}
		log.Printf("[AUTH_REGISTER] insert failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	s.finishLogin(w, r, u, in.DeviceID)
}

func (s *server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var in credentials
	if !decodeJSON(w, r, &in) {
		return
	}
	email := strings.ToLower(strings.TrimSpace(in.Email))
	key := clientIP(r) + "|" + email
	if retry, blocked := s.limits.login.blocked(key); blocked {
		s.tooManyAttempts(w, retry, "尝试次数过多，请稍后再试")
		return
	}
	var hash string
	u, err := scanUser(s.pool.QueryRow(r.Context(), "SELECT "+userColumns+", password_hash FROM users WHERE email = $1", email), &hash)
	if err != nil {
		// 账号不存在也做一次同参数的 Argon2 运算，保持响应时间一致
		s.limitedVerify(dummyHash, in.Password)
		s.limits.login.hit(key)
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "邮箱或密码错误")
		return
	}
	if !s.limitedVerify(hash, in.Password) {
		s.limits.login.hit(key)
		writeError(w, http.StatusUnauthorized, "invalid_credentials", "邮箱或密码错误")
		return
	}
	if u.banned {
		writeError(w, http.StatusForbidden, "banned", "账号已被停用")
		return
	}
	s.limits.login.reset(key)
	s.finishLogin(w, r, u, in.DeviceID)
}

func (s *server) finishLogin(w http.ResponseWriter, r *http.Request, u *user, deviceID string) {
	out, err := s.createSession(w, r, u, normalizeDeviceID(deviceID), "login")
	if err != nil {
		log.Printf("[AUTH_LOGIN] session failed: %v", err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

type refreshRequest struct {
	RefreshToken string `json:"refreshToken"`
}

// handleRefresh 轮换刷新令牌。会话的 device_id 以登录/兑换时为准，不随请求体改写。
func (s *server) handleRefresh(w http.ResponseWriter, r *http.Request) {
	if retry, blocked := s.limits.refresh.hit("refresh|" + clientIP(r)); blocked {
		s.tooManyAttempts(w, retry, "刷新过于频繁，请稍后再试")
		return
	}
	var in refreshRequest
	if !decodeJSON(w, r, &in) {
		return
	}
	sessionID, secret, ok := strings.Cut(strings.TrimSpace(in.RefreshToken), ".")
	if !ok || sessionID == "" || secret == "" {
		writeError(w, http.StatusUnauthorized, "invalid_refresh_token", "invalid refresh token")
		return
	}
	var (
		userID, storedHash, storedDevice string
		revoked                          *time.Time
		expires                          time.Time
	)
	err := s.pool.QueryRow(r.Context(), "SELECT user_id, refresh_hash, device_id, revoked_at, expires_at FROM auth_sessions WHERE id = $1", sessionID).
		Scan(&userID, &storedHash, &storedDevice, &revoked, &expires)
	if err != nil || revoked != nil || !expires.After(time.Now()) {
		writeError(w, http.StatusUnauthorized, "invalid_refresh_token", "invalid refresh token")
		return
	}
	// 刷新令牌轮换：旧令牌再次出现说明可能泄露，直接吊销整个会话。
	if subtle.ConstantTimeCompare([]byte(storedHash), []byte(sha256Hex(secret))) != 1 {
		s.revokeSession(r.Context(), sessionID)
		writeError(w, http.StatusUnauthorized, "refresh_token_reused", "refresh token already used")
		return
	}
	u, err := s.userByID(r.Context(), userID)
	if err != nil {
		writeError(w, http.StatusUnauthorized, "invalid_refresh_token", "invalid refresh token")
		return
	}
	if u.banned {
		s.revokeSession(r.Context(), sessionID)
		writeError(w, http.StatusForbidden, "banned", "账号已被停用")
		return
	}
	next := randomToken(32)
	tag, err := s.pool.Exec(r.Context(), `UPDATE auth_sessions SET refresh_hash = $2, ip = $3, user_agent = $4, last_seen_at = now()
		WHERE id = $1 AND revoked_at IS NULL AND refresh_hash = $5`, sessionID, sha256Hex(next), clientIP(r), truncate(r.UserAgent(), 200), storedHash)
	if err != nil || tag.RowsAffected() != 1 {
		writeError(w, http.StatusUnauthorized, "invalid_refresh_token", "invalid refresh token")
		return
	}
	token, err := s.signAccessToken(u, sessionID, time.Now())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	setAccessCookie(w, s.cfg, token, s.tokenTTL(u))
	quotas, err := s.quotaStatus(r.Context(), u)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"token": token, "refreshToken": sessionID + "." + next,
		"expiresIn":     int(s.tokenTTL(u).Seconds()),
		"authSessionId": sessionID, "sessionId": sessionID, "deviceId": storedDevice,
		"user": u.public(quotas),
	})
}
