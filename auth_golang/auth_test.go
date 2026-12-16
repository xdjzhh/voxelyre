// 单元测试：go test ./...（没有数据库时集成测试自动跳过）。
// 集成测试：先起一个临时 PostgreSQL，再设置 AUTH_TEST_DATABASE_URL，例如
//
//	AUTH_TEST_DATABASE_URL=postgres://voxelyre:test@127.0.0.1:54329/voxelyre_auth_test?sslmode=disable go test ./...
package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

func testConfig() config {
	location, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		panic(err)
	}
	return config{
		jwtSecret:    []byte("unit-test-secret-0123456789abcdef0123456789"),
		accessTTL:    30 * time.Minute,
		refreshTTL:   24 * time.Hour,
		leaseSeconds: 60,
		leaseGrace:   30,
		nodes:        map[string]nodeSecret{"b": {"nodeB"}, "c": {"nodeC"}},
		location:     location,
	}
}

// ---------- 纯函数 ----------

func TestPasswordHash(t *testing.T) {
	hash, err := hashPassword("correct horse battery")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(hash, "argon2id$") {
		t.Fatalf("unexpected hash format: %s", hash)
	}
	if !verifyPassword(hash, "correct horse battery") {
		t.Fatal("correct password should verify")
	}
	if verifyPassword(hash, "wrong password") {
		t.Fatal("wrong password should not verify")
	}
	if verifyPassword("garbage", "correct horse battery") {
		t.Fatal("malformed hash should not verify")
	}
}

func TestAccessToken(t *testing.T) {
	s := &server{cfg: testConfig()}
	u := &user{id: "user-1"}
	token, err := s.signAccessToken(u, "session-1", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	claims, err := s.parseAccessToken(token)
	if err != nil {
		t.Fatal(err)
	}
	if claims.Subject != "user-1" || claims.ID != "session-1" || claims.Tier != "free" {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	expired, _ := s.signAccessToken(u, "session-1", time.Now().Add(-2*time.Hour))
	if _, err := s.parseAccessToken(expired); err == nil {
		t.Fatal("expired token should be rejected")
	}
	other := &server{cfg: testConfig()}
	other.cfg.jwtSecret = []byte("another-secret-0123456789abcdef0123456789")
	if _, err := other.parseAccessToken(token); err == nil {
		t.Fatal("token signed with another secret should be rejected")
	}
}

func TestPeriodKey(t *testing.T) {
	location, _ := time.LoadLocation("Asia/Shanghai")
	eve := time.Date(2026, 12, 31, 23, 30, 0, 0, location)
	if got := periodKey(eve, "day", location); got != "2026-12-31" {
		t.Fatalf("day key = %q", got)
	}
	if got := periodKey(eve, "month", location); got != "2026-12" {
		t.Fatalf("month key = %q", got)
	}
	// UTC 17:00 就是上海次日 01:00，周期按上海时间切
	next := time.Date(2026, 12, 31, 17, 0, 0, 0, time.UTC)
	if got := periodKey(next, "day", location); got != "2027-01-01" {
		t.Fatalf("day key across midnight = %q", got)
	}
	if got := periodKey(next, "month", location); got != "2027-01" {
		t.Fatalf("month key across year = %q", got)
	}
	if got := periodEnd(eve, "day", location); !got.Equal(time.Date(2027, 1, 1, 0, 0, 0, 0, location)) {
		t.Fatalf("day end = %v", got)
	}
	if got := periodEnd(eve, "month", location); !got.Equal(time.Date(2027, 1, 1, 0, 0, 0, 0, location)) {
		t.Fatalf("month end = %v", got)
	}
}

func TestParseNodes(t *testing.T) {
	nodes := parseNodes(" b:secretB , c : secretC , ")
	if len(nodes) != 2 || nodes["b"].secret != "secretB" || nodes["c"].secret != "secretC" {
		t.Fatalf("unexpected nodes: %+v", nodes)
	}
}

func TestLimiter(t *testing.T) {
	l := newLimiter("test", 2, time.Minute)
	if _, blocked := l.hit("k"); blocked {
		t.Fatal("first hit should pass")
	}
	if _, blocked := l.hit("k"); blocked {
		t.Fatal("second hit should pass")
	}
	if _, blocked := l.hit("k"); !blocked {
		t.Fatal("third hit should be blocked")
	}
	if _, blocked := l.blocked("k"); !blocked {
		t.Fatal("blocked key should stay blocked")
	}
	l.reset("k")
	if _, blocked := l.blocked("k"); blocked {
		t.Fatal("reset should clear the bucket")
	}
}

func TestBearerToken(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/internal/check", nil)
	r.Header.Set("Authorization", "Bearer abc")
	if got := bearerToken(r); got != "abc" {
		t.Fatalf("header token = %q", got)
	}
	r = httptest.NewRequest(http.MethodGet, "/internal/check", nil)
	r.AddCookie(&http.Cookie{Name: cookieName(), Value: "cookie-token"})
	if got := bearerToken(r); got != "cookie-token" {
		t.Fatalf("cookie token = %q", got)
	}
	// 后台接口前有 nginx basic-auth：Authorization 是 Basic 凭据时，登录态继续从 Cookie 取
	r = httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	r.Header.Set("Authorization", "Basic YWRtaW46eA==")
	r.AddCookie(&http.Cookie{Name: cookieName(), Value: "cookie-token"})
	if got := bearerToken(r); got != "cookie-token" {
		t.Fatalf("basic auth header should fall back to cookie token, got %q", got)
	}
	if got := bearerToken(httptest.NewRequest(http.MethodGet, "/?access_token=q", nil)); got != "q" {
		t.Fatalf("query token = %q", got)
	}
	// nginx auth_request 子请求：原始 URI 在 X-Original-URI 里
	r = httptest.NewRequest(http.MethodGet, "/_auth_verify", nil)
	r.Header.Set("X-Original-URI", "/realtime/?access_token=from-nginx")
	if got := bearerToken(r); got != "from-nginx" {
		t.Fatalf("X-Original-URI token = %q", got)
	}
}

func TestNormalizeDeviceID(t *testing.T) {
	if got := normalizeDeviceID("  Dev-1  "); got != "Dev-1" {
		t.Fatalf("normalizeDeviceID should trim, got %q", got)
	}
	if got := normalizeDeviceID(strings.Repeat("x", 200)); len(got) != 128 {
		t.Fatalf("normalizeDeviceID should cap at 128, got %d", len(got))
	}
	// 没有设备号时生成一个，保证每个会话都有稳定的 deviceId
	if got := normalizeDeviceID(""); got == "" {
		t.Fatal("empty device id should be replaced")
	}
}

func TestTier(t *testing.T) {
	future := time.Now().Add(time.Hour)
	past := time.Now().Add(-time.Hour)
	if (&user{vipExpiresAt: &future}).tier() != "vip" {
		t.Fatal("unexpired VIP should be vip")
	}
	if (&user{vipExpiresAt: &past}).tier() != "free" {
		t.Fatal("expired VIP should be free")
	}
	if (&user{}).tier() != "free" {
		t.Fatal("no VIP should be free")
	}
}

// ---------- 集成测试（需要 AUTH_TEST_DATABASE_URL） ----------

func testServer(t *testing.T) *server {
	t.Helper()
	dsn := os.Getenv("AUTH_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("AUTH_TEST_DATABASE_URL not set")
	}
	ctx := context.Background()
	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(pool.Close)
	s := &server{cfg: testConfig(), pool: pool, limits: newLimiters(), hashes: make(chan struct{}, 4)}
	if err := s.migrate(ctx); err != nil {
		t.Fatal(err)
	}
	// 测试库可能被上一轮测试改过（套餐、封禁、额度），每次从空表和默认套餐开始
	if _, err := s.pool.Exec(ctx, "TRUNCATE usage_events, leases, quotas, auth_codes, email_codes, auth_sessions, admin_audit, users, plans RESTART IDENTITY"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.pool.Exec(ctx, schemaSQL); err != nil {
		t.Fatal(err)
	}
	return s
}

func seedUser(t *testing.T, s *server, role string) *user {
	t.Helper()
	hash, err := hashPassword("password123")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	id := newID()
	email := fmt.Sprintf("%s-%d@example.com", role, time.Now().UnixNano())
	if _, err := s.pool.Exec(ctx, "INSERT INTO users (id, email, display_name, password_hash, role) VALUES ($1, $2, $3, $4, $5)",
		id, email, "seed", hash, role); err != nil {
		t.Fatal(err)
	}
	u, err := s.userByID(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

// call 发请求并解析 JSON 响应；headers 里放 X-Node-Id 这类附加头。
func call(t *testing.T, h http.Handler, method, path, token string, headers map[string]string, body any) (int, map[string]any, http.Header) {
	t.Helper()
	var reader io.Reader
	if body != nil {
		data, _ := json.Marshal(body)
		reader = bytes.NewReader(data)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out, rec.Header()
}

func TestDatabaseQuotaAndLease(t *testing.T) {
	s := testServer(t)
	ctx := context.Background()
	u := seedUser(t, s, "user")
	node := map[string]string{"X-Node-Id": "b", "X-Node-Secret": "nodeB"}
	_ = node

	// 场景解析：免费用户 10 次/天，原子扣减到 0 后拒绝，退回后可再次使用
	p, err := s.planFor(ctx, s.pool, u, "explain")
	if err != nil {
		t.Fatal(err)
	}
	if p.Limit != 10 || p.Period != "day" {
		t.Fatalf("unexpected free explain plan: %+v", p)
	}
	key := periodKey(time.Now(), p.Period, s.cfg.location)
	for i := 0; i < p.Limit; i++ {
		if _, ok, err := takeQuota(ctx, s.pool, u.id, "explain", p, 1, s.cfg.location); err != nil || !ok {
			t.Fatalf("takeQuota #%d ok=%v err=%v", i+1, ok, err)
		}
	}
	if _, ok, _ := takeQuota(ctx, s.pool, u.id, "explain", p, 1, s.cfg.location); ok {
		t.Fatal("explain quota should be exhausted")
	}
	if err := refundQuota(ctx, s.pool, u.id, "explain", key, 3); err != nil {
		t.Fatal(err)
	}
	if used, _ := currentUsed(ctx, s.pool, u.id, "explain", key); used != 7 {
		t.Fatalf("used after refund = %d, want 7", used)
	}

	// 实时对话：预租 60 秒窗口，续租只补足到 now+60，不会越续越多
	res, err := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "s1", UserID: u.id, Kind: "talk", RequestID: "r1"})
	if err != nil || !res.Allowed || res.ReservedSeconds != 60 || res.Remaining != 540 {
		t.Fatalf("reserve: %+v err=%v", res, err)
	}
	renew, err := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "s1", UserID: u.id, Kind: "talk", RequestID: "r2"})
	if err != nil || !renew.Allowed || renew.ReservedSeconds < 60 || renew.ReservedSeconds > 61 {
		t.Fatalf("renew: %+v err=%v", renew, err)
	}
	again, _ := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "s1", UserID: u.id, Kind: "talk", RequestID: "r2"})
	if again.ReservedSeconds != renew.ReservedSeconds {
		t.Fatalf("retried renew charged again: %d -> %d", renew.ReservedSeconds, again.ReservedSeconds)
	}
	out, err := s.releaseLease(ctx, "s1", 25, "b")
	if err != nil || out["usedSeconds"] != 25 || out["refundedSeconds"] != renew.ReservedSeconds-25 {
		t.Fatalf("release: %+v err=%v", out, err)
	}
	if again, _ := s.releaseLease(ctx, "s1", 25, "b"); again["usedSeconds"] != 0 {
		t.Fatalf("release should be idempotent: %+v", again)
	}

	// 剩余额度不足一个窗口时只租到额度用尽，Final=true 通知节点到点关闭；再申请则拒绝
	for i := 0; i < 9; i++ {
		r, err := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: fmt.Sprintf("x%d", i), UserID: u.id, Kind: "talk"})
		if err != nil || !r.Allowed {
			t.Fatalf("reserve x%d: %+v err=%v", i, r, err)
		}
	}
	partial, _ := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "x-partial", UserID: u.id, Kind: "talk"})
	if !partial.Allowed || !partial.Final || partial.ReservedSeconds != 35 {
		t.Fatalf("partial lease: %+v", partial)
	}
	denied, _ := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "x-denied", UserID: u.id, Kind: "talk"})
	if denied.Allowed || denied.Reason != "quota_exhausted" || !denied.Final {
		t.Fatalf("exhausted lease: %+v", denied)
	}

	// 封禁：续租立即被切断
	if _, err := s.pool.Exec(ctx, "UPDATE users SET banned = true WHERE id = $1", u.id); err != nil {
		t.Fatal(err)
	}
	if r, _ := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "x0", UserID: u.id, Kind: "talk", RequestID: "after-ban"}); r.Allowed || r.Reason != "banned" {
		t.Fatalf("banned lease: %+v", r)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE users SET banned = false WHERE id = $1", u.id); err != nil {
		t.Fatal(err)
	}
	if r, _ := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "zz", UserID: "missing-user", Kind: "talk"}); r.Allowed || r.Reason != "unknown_user" {
		t.Fatalf("unknown user lease: %+v", r)
	}

	// 节点失联：过期超过宽限期的租约由清扫器按已预租时长全额结算并删除
	// （上面的用户额度已用尽，这里换一个新用户预租）
	fresh := seedUser(t, s, "user")
	if r, err := s.leaseExtend(ctx, "b", &leaseRequest{SessionID: "stale", UserID: fresh.id, Kind: "talk"}); err != nil || !r.Allowed {
		t.Fatalf("reserve stale: %+v err=%v", r, err)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE leases SET expires_at = now() - interval '120 seconds' WHERE session_id = 'stale'"); err != nil {
		t.Fatal(err)
	}
	s.sweepOnce(ctx)
	var stale int
	_ = s.pool.QueryRow(ctx, "SELECT count(*) FROM leases WHERE session_id = 'stale'").Scan(&stale)
	if stale != 0 {
		t.Fatal("sweeper should remove stale lease")
	}
	var events, settled int
	_ = s.pool.QueryRow(ctx, "SELECT count(*), coalesce(sum(seconds), 0) FROM usage_events WHERE session_id = 'stale'").Scan(&events, &settled)
	if events != 1 || settled != 60 {
		t.Fatalf("stale lease should be settled at its reserved seconds: events=%d seconds=%d", events, settled)
	}
}

func TestHTTPAuthFlow(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	email := fmt.Sprintf("user-%d@example.com", time.Now().UnixNano())

	status, reg, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil,
		map[string]any{"email": email, "password": "password123", "displayName": "测试用户", "deviceId": "dev-1"})
	if status != http.StatusOK || reg["token"] == "" || reg["refreshToken"] == "" {
		t.Fatalf("register status=%d body=%v", status, reg)
	}
	if reg["user"].(map[string]any)["tier"] != "free" {
		t.Fatalf("new user should be free: %v", reg["user"])
	}
	// 重复邮箱
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": email, "password": "password123"}); status != http.StatusConflict {
		t.Fatalf("duplicate email status=%d", status)
	}

	token := reg["token"].(string)
	status, me, _ := call(t, api, http.MethodGet, "/api/auth/me", token, nil, nil)
	if status != http.StatusOK || me["user"].(map[string]any)["email"] != email {
		t.Fatalf("me status=%d body=%v", status, me)
	}

	// 刷新：轮换 refresh token（旧的重放会被拒绝并吊销整个会话），访问令牌有效期重新计算
	status, refreshed, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": reg["refreshToken"], "deviceId": "dev-1"})
	if status != http.StatusOK || refreshed["refreshToken"] == reg["refreshToken"] || refreshed["authSessionId"] != reg["authSessionId"] || refreshed["token"] == "" {
		t.Fatalf("refresh status=%d body=%v", status, refreshed)
	}
	if status, reused, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": reg["refreshToken"], "deviceId": "dev-1"}); status != http.StatusUnauthorized || reused["error"] != "refresh_token_reused" {
		t.Fatalf("refresh reuse status=%d body=%v", status, reused)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", refreshed["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("session should be revoked after refresh reuse, got %d", status)
	}

	// 登录：错误密码 401，正确密码 200；登出后令牌失效
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil, map[string]any{"email": email, "password": "wrong-password"}); status != http.StatusUnauthorized {
		t.Fatalf("wrong password status=%d", status)
	}
	status, login, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil, map[string]any{"email": email, "password": "password123", "deviceId": "dev-2"})
	if status != http.StatusOK || login["token"] == "" {
		t.Fatalf("login status=%d body=%v", status, login)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", login["token"].(string), nil, nil); status != http.StatusOK {
		t.Fatalf("logout status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", login["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("token should be invalid after logout, got %d", status)
	}
}

// 扩展登录（PKCE）：页面用 challenge 换一次性 code，扩展用 code + verifier 兑换独立会话（同用户、同设备）；
// 两边各自刷新互不影响；页面退出时同设备的会话一起吊销，其他设备不受影响
func TestPKCETokenAndDeviceLogout(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	ctx := context.Background()
	email := fmt.Sprintf("user-%d@example.com", time.Now().UnixNano())
	verifier := randomToken(32)
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	authorize := func(token, ch string) (int, map[string]any) {
		status, out, _ := call(t, api, http.MethodPost, "/api/auth/pkce/authorize", token, nil, map[string]any{"challenge": ch})
		return status, out
	}
	exchange := func(code, v string) (int, map[string]any) {
		status, out, _ := call(t, api, http.MethodPost, "/api/auth/token", "", nil, map[string]any{"code": code, "verifier": v})
		return status, out
	}

	status, page, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil,
		map[string]any{"email": email, "password": "password123", "deviceId": "dev-1"})
	if status != http.StatusOK {
		t.Fatalf("register status=%d body=%v", status, page)
	}
	pageToken := page["token"].(string)

	// authorize 必须带页面的登录态，challenge 必须是 base64url 的 SHA-256
	if status, _ := authorize("", challenge); status != http.StatusUnauthorized {
		t.Fatalf("authorize without token status=%d", status)
	}
	if status, body := authorize(pageToken, "too-short"); status != http.StatusBadRequest || body["error"] != "invalid_challenge" {
		t.Fatalf("authorize with bad challenge status=%d body=%v", status, body)
	}
	status, granted := authorize(pageToken, challenge)
	if status != http.StatusOK || granted["code"] == "" || granted["expiresIn"] != float64(60) {
		t.Fatalf("authorize status=%d body=%v", status, granted)
	}
	code := granted["code"].(string)

	// verifier 不匹配不消耗 code；正确的 verifier 兑换成功；code 只能用一次
	if status, body := exchange(code, randomToken(32)); status != http.StatusUnauthorized || body["error"] != "verifier_mismatch" {
		t.Fatalf("wrong verifier status=%d body=%v", status, body)
	}
	if status, _ := exchange(randomToken(32), verifier); status != http.StatusUnauthorized {
		t.Fatalf("unknown code status=%d", status)
	}
	status, ext := exchange(code, verifier)
	if status != http.StatusOK || ext["token"] == "" || ext["refreshToken"] == "" {
		t.Fatalf("token status=%d body=%v", status, ext)
	}
	if ext["authSessionId"] == page["authSessionId"] || ext["deviceId"] != "dev-1" {
		t.Fatalf("extension session should be a new session on the same device: page=%v ext=%v", page, ext)
	}
	var origin string
	_ = s.pool.QueryRow(ctx, "SELECT origin FROM auth_sessions WHERE id = $1", ext["authSessionId"]).Scan(&origin)
	if origin != "extension" {
		t.Fatalf("extension session origin = %q", origin)
	}
	if status, body := exchange(code, verifier); status != http.StatusUnauthorized || body["error"] != "auth_code_used" {
		t.Fatalf("code reuse status=%d body=%v", status, body)
	}

	// 过期的 code 不能兑换
	status, granted2 := authorize(pageToken, challenge)
	if status != http.StatusOK {
		t.Fatalf("second authorize status=%d body=%v", status, granted2)
	}
	if _, err := s.pool.Exec(ctx, "UPDATE auth_codes SET expires_at = now() - interval '1 second' WHERE code_hash = $1", sha256Hex(granted2["code"].(string))); err != nil {
		t.Fatal(err)
	}
	if status, body := exchange(granted2["code"].(string), verifier); status != http.StatusUnauthorized || body["error"] != "auth_code_expired" {
		t.Fatalf("expired code status=%d body=%v", status, body)
	}

	// 两边各自刷新互不影响；刷新不按请求体改写 device_id
	status, extRefreshed, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": ext["refreshToken"]})
	if status != http.StatusOK {
		t.Fatalf("ext refresh status=%d body=%v", status, extRefreshed)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", pageToken, nil, nil); status != http.StatusOK {
		t.Fatalf("page session should survive ext refresh, got %d", status)
	}
	status, pageRefreshed, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": page["refreshToken"], "deviceId": "dev-9"})
	if status != http.StatusOK || pageRefreshed["deviceId"] != "dev-1" {
		t.Fatalf("page refresh status=%d body=%v", status, pageRefreshed)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", extRefreshed["token"].(string), nil, nil); status != http.StatusOK {
		t.Fatalf("ext session should survive page refresh, got %d", status)
	}

	// 页面再次推送：扩展兑换到新会话，同设备的旧扩展会话被吊销
	status, granted3 := authorize(pageRefreshed["token"].(string), challenge)
	if status != http.StatusOK {
		t.Fatalf("third authorize status=%d body=%v", status, granted3)
	}
	status, ext2 := exchange(granted3["code"].(string), verifier)
	if status != http.StatusOK {
		t.Fatalf("re-exchange status=%d body=%v", status, ext2)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", extRefreshed["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("previous extension session should be revoked, got %d", status)
	}

	status, other, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil,
		map[string]any{"email": email, "password": "password123", "deviceId": "dev-2"})
	if status != http.StatusOK {
		t.Fatalf("login other device status=%d body=%v", status, other)
	}

	// 页面退出：dev-1 上的页面会话与扩展会话一起失效，dev-2 保留
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", pageRefreshed["token"].(string), nil, nil); status != http.StatusOK {
		t.Fatalf("logout status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", pageRefreshed["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("page session should be revoked after logout, got %d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", ext2["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("ext session on the same device should be revoked after logout, got %d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": ext2["refreshToken"]}); status != http.StatusUnauthorized {
		t.Fatalf("ext refresh should be rejected after logout, got %d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", other["token"].(string), nil, nil); status != http.StatusOK {
		t.Fatalf("other device session should survive, got %d", status)
	}
}

// 访问令牌已过期时的退出：按请求体 {refreshToken} 定位会话（不轮换），同样按设备吊销
func TestLogoutWithExpiredAccessToken(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	ctx := context.Background()
	email := fmt.Sprintf("user-%d@example.com", time.Now().UnixNano())
	status, page, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil,
		map[string]any{"email": email, "password": "password123", "deviceId": "dev-1"})
	if status != http.StatusOK {
		t.Fatalf("register status=%d body=%v", status, page)
	}
	u, err := s.userByID(ctx, page["user"].(map[string]any)["id"].(string))
	if err != nil {
		t.Fatal(err)
	}
	expired, err := s.signAccessToken(u, page["authSessionId"].(string), time.Now().Add(-2*time.Hour))
	if err != nil {
		t.Fatal(err)
	}

	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", expired, nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("logout without refresh token status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", expired, nil,
		map[string]any{"refreshToken": "bogus.token"}); status != http.StatusUnauthorized {
		t.Fatalf("logout with wrong refresh token status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", expired, nil,
		map[string]any{"refreshToken": page["refreshToken"]}); status != http.StatusOK {
		t.Fatalf("logout with refresh token status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/refresh", "", nil,
		map[string]any{"refreshToken": page["refreshToken"]}); status != http.StatusUnauthorized {
		t.Fatalf("refresh should be rejected after logout, got %d", status)
	}
	// 正常的 Bearer 仍然可以退出（空请求体）
	status, again, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil,
		map[string]any{"email": email, "password": "password123", "deviceId": "dev-1"})
	if status != http.StatusOK {
		t.Fatalf("re-login status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/logout", again["token"].(string), nil, nil); status != http.StatusOK {
		t.Fatalf("logout with bearer status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", again["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("token should be invalid after logout, got %d", status)
	}
}

func TestInternalCheck(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	u := seedUser(t, s, "user")
	res, err := s.createSession(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/api/auth/login", nil), u, "dev-1", "login")
	if err != nil {
		t.Fatal(err)
	}
	token := res["token"].(string)

	if status, _, _ := call(t, api, http.MethodGet, "/internal/check", "", nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("missing token status=%d", status)
	}
	// explain：每次请求原子扣 1 次，免费 10 次/天用完后 403 quota_exhausted
	for i := 0; i < 10; i++ {
		status, _, headers := call(t, api, http.MethodPost, "/internal/check", token, map[string]string{"X-Auth-Quota": "explain"}, nil)
		if status != http.StatusNoContent || headers.Get("X-Auth-User") != u.id || headers.Get("X-Auth-Session") == "" || headers.Get("X-Auth-Tier") != "free" {
			t.Fatalf("check explain #%d status=%d headers=%v", i+1, status, headers)
		}
	}
	status, body, headers := call(t, api, http.MethodPost, "/internal/check", token, map[string]string{"X-Auth-Quota": "explain"}, nil)
	if status != http.StatusForbidden || body["error"] != "quota_exhausted" || headers.Get("X-Auth-Reason") != "quota_exhausted" {
		t.Fatalf("exhausted explain status=%d body=%v reason=%q", status, body, headers.Get("X-Auth-Reason"))
	}
	// talk：只做粗检，不扣额度
	if status, _, _ := call(t, api, http.MethodGet, "/internal/check", token, map[string]string{"X-Auth-Quota": "talk"}, nil); status != http.StatusNoContent {
		t.Fatalf("check talk status=%d", status)
	}
	key := periodKey(time.Now(), "day", s.cfg.location)
	if used, _ := currentUsed(context.Background(), s.pool, u.id, "talk", key); used != 0 {
		t.Fatalf("coarse talk check must not consume quota, used=%d", used)
	}
	// 封禁：入口即拒绝
	if _, err := s.pool.Exec(context.Background(), "UPDATE users SET banned = true WHERE id = $1", u.id); err != nil {
		t.Fatal(err)
	}
	if status, _, headers := call(t, api, http.MethodGet, "/internal/check", token, nil, nil); status != http.StatusForbidden || headers.Get("X-Auth-Reason") != "banned" {
		t.Fatalf("banned status=%d reason=%q", status, headers.Get("X-Auth-Reason"))
	}
}

func TestNodeAuth(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	u := seedUser(t, s, "user")
	body := map[string]any{"sessionId": "n1", "userId": u.id, "kind": "talk", "requestId": "n1-r1"}

	if status, _, _ := call(t, api, http.MethodPost, "/internal/reserve", "", nil, body); status != http.StatusUnauthorized {
		t.Fatalf("reserve without node headers status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/internal/reserve", "", map[string]string{"X-Node-Id": "b", "X-Node-Secret": "wrong"}, body); status != http.StatusUnauthorized {
		t.Fatalf("reserve with wrong secret status=%d", status)
	}
	status, out, _ := call(t, api, http.MethodPost, "/internal/reserve", "", map[string]string{"X-Node-Id": "b", "X-Node-Secret": "nodeB"}, body)
	if status != http.StatusOK || out["allowed"] != true || out["reservedSeconds"] != float64(60) {
		t.Fatalf("reserve status=%d body=%v", status, out)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/internal/reserve", "", map[string]string{"X-Node-Id": "b", "X-Node-Secret": "nodeB"},
		map[string]any{"sessionId": "n2", "userId": u.id, "kind": "explain"}); status != http.StatusBadRequest {
		t.Fatalf("explain must be rejected by lease endpoints, got %d", status)
	}
}

func TestAdminAPI(t *testing.T) {
	s := testServer(t)
	api := s.withMiddleware(s.routes())
	admin := seedUser(t, s, "admin")
	plain := seedUser(t, s, "user")
	ctx := context.Background()
	adminToken, err := s.createSession(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/x", nil), admin, "dev-admin", "login")
	if err != nil {
		t.Fatal(err)
	}
	plainToken, _ := s.createSession(httptest.NewRecorder(), httptest.NewRequest(http.MethodPost, "/x", nil), plain, "dev-user", "login")

	if status, _, _ := call(t, api, http.MethodGet, "/api/admin/users", plainToken["token"].(string), nil, nil); status != http.StatusForbidden {
		t.Fatalf("non-admin status=%d", status)
	}
	token := adminToken["token"].(string)
	status, list, _ := call(t, api, http.MethodGet, "/api/admin/users?q="+plain.email, token, nil, nil)
	if status != http.StatusOK || list["total"] != float64(1) {
		t.Fatalf("users status=%d body=%v", status, list)
	}
	items := list["items"].([]any)
	if got := items[0].(map[string]any)["tier"]; got != "free" {
		t.Fatalf("seeded user tier=%v", got)
	}
	// 浏览器调后台接口时自带的是 nginx basic-auth 的 Authorization: Basic，登录态只能从访问 Cookie 取
	basicReq := httptest.NewRequest(http.MethodGet, "/api/admin/users", nil)
	basicReq.Header.Set("Authorization", "Basic YWRtaW46cHc=")
	basicReq.AddCookie(&http.Cookie{Name: cookieName(), Value: token})
	basicRec := httptest.NewRecorder()
	api.ServeHTTP(basicRec, basicReq)
	if basicRec.Code != http.StatusOK {
		t.Fatalf("basic-auth header + cookie status=%d body=%s", basicRec.Code, basicRec.Body.String())
	}

	// 套餐：改免费用户的场景解析额度后立即生效
	status, plans, _ := call(t, api, http.MethodGet, "/api/admin/plans", token, nil, nil)
	if status != http.StatusOK || len(plans["plans"].([]any)) != 4 {
		t.Fatalf("plans status=%d body=%v", status, plans)
	}
	status, _, _ = call(t, api, http.MethodPut, "/api/admin/plans", token, nil, map[string]any{"plans": []map[string]any{
		{"tier": "free", "kind": "explain", "period": "day", "limitValue": 5},
		{"tier": "free", "kind": "talk", "period": "day", "limitValue": 600},
		{"tier": "vip", "kind": "explain", "period": "day", "limitValue": 200},
		{"tier": "vip", "kind": "talk", "period": "month", "limitValue": 18000},
	}})
	if status != http.StatusOK {
		t.Fatalf("save plans status=%d", status)
	}
	if p, _ := s.planFor(ctx, s.pool, plain, "explain"); p.Limit != 5 {
		t.Fatalf("plan update not applied: %+v", p)
	}

	// VIP：按天数开通；过期后回到免费用户
	status, out, _ := call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/vip", token, nil, map[string]any{"days": 30})
	if status != http.StatusOK || out["user"].(map[string]any)["tier"] != "vip" {
		t.Fatalf("grant vip status=%d body=%v", status, out)
	}
	// 数据库里的到期时间决定套餐：设置 30 天时按 vip 计，改成过去的时间后回到免费套餐
	// （内存里的 user 对象需要重新读取才会看到新的到期时间）
	plain, err = s.userByID(ctx, plain.id)
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := s.planFor(ctx, s.pool, plain, "talk"); p.Limit != 18000 || p.Period != "month" {
		t.Fatalf("vip plan not applied: %+v", p)
	}
	status, out, _ = call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/vip", token, nil, map[string]any{"expiresAt": time.Now().Add(-time.Hour).UTC().Format(time.RFC3339)})
	if status != http.StatusOK || out["user"].(map[string]any)["tier"] != "free" {
		t.Fatalf("expire vip status=%d body=%v", status, out)
	}
	plain, err = s.userByID(ctx, plain.id)
	if err != nil {
		t.Fatal(err)
	}
	if p, _ := s.planFor(ctx, s.pool, plain, "talk"); p.Limit != 600 || p.Period != "day" {
		t.Fatalf("expired vip should fall back to free plan: %+v", p)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/vip", token, nil, map[string]any{"days": 30}); status != http.StatusOK {
		t.Fatalf("re-grant vip status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/ban", token, nil, map[string]any{"banned": true, "reason": "test"}); status != http.StatusOK {
		t.Fatalf("ban status=%d", status)
	}
	// 封禁会吊销该用户全部会话：已签发的访问令牌立刻失效（401），登录也被拒绝（403 banned）
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", plainToken["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("banned user's session should be revoked, got %d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/password", token, nil, map[string]any{"password": "newpassword123"}); status != http.StatusOK {
		t.Fatalf("reset password status=%d", status)
	}
	if status, login, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil, map[string]any{"email": plain.email, "password": "newpassword123"}); status != http.StatusForbidden || login["error"] != "banned" {
		t.Fatalf("banned login status=%d body=%v", status, login)
	}

	// 调额度：把本期已用量设为绝对值（后台「清零」就是 used=0）；参数不合法返回 400，也不记流水
	if status, _, _ := call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/quota", token, nil, map[string]any{"kind": "explain", "used": -1}); status != http.StatusBadRequest {
		t.Fatalf("negative used status=%d", status)
	}
	status, out, _ = call(t, api, http.MethodPost, "/api/admin/users/"+plain.id+"/quota", token, nil, map[string]any{"kind": "explain", "used": 4})
	if status != http.StatusOK || out["user"].(map[string]any)["quotas"].(map[string]any)["explain"].(map[string]any)["used"] != float64(4) {
		t.Fatalf("set quota status=%d body=%v", status, out)
	}
	var used int
	if err := s.pool.QueryRow(ctx, "SELECT used FROM quotas WHERE user_id = $1 AND kind = 'explain'", plain.id).Scan(&used); err != nil || used != 4 {
		t.Fatalf("quota row not updated: used=%d err=%v", used, err)
	}

	// 流水：每一次写操作各一条，新的在前；改套餐没有对象用户
	status, audit, _ := call(t, api, http.MethodGet, "/api/admin/audit", token, nil, nil)
	if status != http.StatusOK {
		t.Fatalf("audit status=%d", status)
	}
	rows := audit["items"].([]any)
	want := []string{"quota", "password", "ban", "vip", "vip", "vip", "plans"}
	if len(rows) != len(want) {
		t.Fatalf("audit rows=%d want %d: %v", len(rows), len(want), rows)
	}
	for i, action := range want {
		item := rows[i].(map[string]any)
		if item["action"] != action || item["adminEmail"] != admin.email {
			t.Fatalf("audit row %d=%v, want action %s by %s", i, item, action, admin.email)
		}
	}
	latest := rows[0].(map[string]any)
	if latest["targetEmail"] != plain.email || latest["detail"].(map[string]any)["used"] != float64(4) {
		t.Fatalf("latest audit row=%v", latest)
	}
	if rows[len(rows)-1].(map[string]any)["targetEmail"] != nil {
		t.Fatalf("plans audit should have no target user: %v", rows[len(rows)-1])
	}
}

// TestCORSMiddleware 覆盖 withMiddleware 的 Origin 判定：同源放行且不发 CORS 头，
// 白名单（扩展）放行并回显 Origin，其余带 Origin 的 /api/* 请求 403（含预检）。
func TestCORSMiddleware(t *testing.T) {
	s := &server{cfg: testConfig()}
	s.cfg.allowedOrigins = parseOrigins(" chrome-extension://fegabljcfebkmjmdonpcfipabdcbdach/ , https://friend.example")
	api := s.withMiddleware(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusOK) }))
	do := func(method, path, host string, headers map[string]string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(method, path, nil)
		req.Host = host
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		rec := httptest.NewRecorder()
		api.ServeHTTP(rec, req)
		return rec
	}
	same := map[string]string{"Origin": "https://voxelyre.com", "X-Forwarded-Proto": "https"}
	if rec := do(http.MethodGet, "/api/auth/me", "voxelyre.com", same); rec.Code != http.StatusOK || rec.Header().Get("Access-Control-Allow-Origin") != "" {
		t.Fatalf("same-origin should pass without CORS headers: %d %v", rec.Code, rec.Header())
	}
	// nginx 的 $host 不带端口：本地 http://localhost:8080 这类带端口的 Origin 也算同源
	local := map[string]string{"Origin": "http://localhost:8080", "X-Forwarded-Proto": "http"}
	if rec := do(http.MethodGet, "/api/auth/me", "localhost", local); rec.Code != http.StatusOK {
		t.Fatalf("same-origin with port should pass: %d", rec.Code)
	}
	// 协议不一致（HTTP 页面调 HTTPS 接口）不算同源
	if rec := do(http.MethodGet, "/api/auth/me", "voxelyre.com", map[string]string{"Origin": "http://voxelyre.com", "X-Forwarded-Proto": "https"}); rec.Code != http.StatusForbidden {
		t.Fatalf("scheme mismatch should be rejected: %d", rec.Code)
	}
	extension := map[string]string{"Origin": "chrome-extension://fegabljcfebkmjmdonpcfipabdcbdach", "Access-Control-Request-Method": "GET", "Access-Control-Request-Headers": "authorization"}
	if rec := do(http.MethodGet, "/api/auth/me", "voxelyre.com", extension); rec.Code != http.StatusOK || rec.Header().Get("Access-Control-Allow-Origin") != extension["Origin"] || rec.Header().Get("Access-Control-Allow-Credentials") != "true" {
		t.Fatalf("whitelisted extension origin should pass with CORS headers: %d %v", rec.Code, rec.Header())
	}
	if rec := do(http.MethodOptions, "/api/auth/me", "voxelyre.com", extension); rec.Code != http.StatusNoContent {
		t.Fatalf("whitelisted preflight should get 204: %d", rec.Code)
	}
	for _, origin := range []string{"https://evil.example", "null", "https://voxelyre.com.evil.example"} {
		if rec := do(http.MethodGet, "/api/auth/me", "voxelyre.com", map[string]string{"Origin": origin, "X-Forwarded-Proto": "https"}); rec.Code != http.StatusForbidden {
			t.Fatalf("origin %q should be rejected: %d", origin, rec.Code)
		}
	}
	if rec := do(http.MethodOptions, "/api/auth/me", "voxelyre.com", map[string]string{"Origin": "https://evil.example"}); rec.Code != http.StatusForbidden {
		t.Fatalf("rejected preflight should get 403: %d", rec.Code)
	}
	// 不带 Origin 的请求（curl、同源 GET、nginx 子请求）不经 CORS；页面路径也不受限
	if rec := do(http.MethodGet, "/api/auth/me", "voxelyre.com", nil); rec.Code != http.StatusOK {
		t.Fatalf("request without Origin should pass: %d", rec.Code)
	}
	if rec := do(http.MethodGet, "/login", "voxelyre.com", map[string]string{"Origin": "https://evil.example"}); rec.Code != http.StatusOK {
		t.Fatalf("non-api path should not be guarded: %d", rec.Code)
	}
}

// TestAdminTokenTTL 管理员访问令牌按 AUTH_ADMIN_ACCESS_TOKEN_TTL 单独更短，Cookie MaxAge 同步。
func TestAdminTokenTTL(t *testing.T) {
	s := &server{cfg: testConfig()}
	s.cfg.adminAccessTTL = 10 * time.Minute
	admin := &user{id: "admin-1", role: "admin"}
	plain := &user{id: "user-1"}
	if s.tokenTTL(admin) != 10*time.Minute || s.tokenTTL(plain) != 30*time.Minute {
		t.Fatalf("unexpected ttl: admin=%v user=%v", s.tokenTTL(admin), s.tokenTTL(plain))
	}
	rec := httptest.NewRecorder()
	setAccessCookie(rec, s.cfg, "token", s.tokenTTL(admin))
	if cookies := rec.Result().Cookies(); len(cookies) != 1 || cookies[0].MaxAge != 600 {
		t.Fatalf("cookie max age should follow admin ttl: %+v", cookies)
	}
	// 15 分钟前签发的令牌：管理员已过期，普通用户仍有效
	issued := time.Now().Add(-15 * time.Minute)
	adminToken, err := s.signAccessToken(admin, "session-1", issued)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.parseAccessToken(adminToken); err == nil {
		t.Fatal("admin token should expire after 10 minutes")
	}
	userToken, err := s.signAccessToken(plain, "session-1", issued)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.parseAccessToken(userToken); err != nil {
		t.Fatalf("user token should still be valid: %v", err)
	}
	// 未配置时回退到普通 TTL
	s.cfg.adminAccessTTL = 0
	if s.tokenTTL(admin) != 30*time.Minute {
		t.Fatalf("zero admin ttl should fall back to access ttl: %v", s.tokenTTL(admin))
	}
}

// fakeMailer 把验证码记在内存里，不发真实邮件
type fakeMailer struct{ codes map[string]string }

func (f *fakeMailer) sendCode(_ context.Context, to, purpose, code string) error {
	f.codes[purpose+"|"+to] = code
	return nil
}

func TestEmailCodeRegisterAndReset(t *testing.T) {
	s := testServer(t)
	mailer := &fakeMailer{codes: map[string]string{}}
	s.mailer = mailer
	api := s.withMiddleware(s.routes())
	email := fmt.Sprintf("user-%d@example.com", time.Now().UnixNano())
	skipCooldown := func() {
		t.Helper()
		if _, err := s.pool.Exec(context.Background(), "UPDATE email_codes SET created_at = now() - interval '2 minutes'"); err != nil {
			t.Fatal(err)
		}
	}
	requestCode := func(mail, purpose string) (int, map[string]any) {
		t.Helper()
		status, body, _ := call(t, api, http.MethodPost, "/api/auth/email-code", "", nil, map[string]any{"email": mail, "purpose": purpose})
		return status, body
	}

	// 启用邮件后注册必须带验证码
	if status, body, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": email, "password": "password123"}); status != http.StatusBadRequest || body["error"] != "invalid_code" {
		t.Fatalf("register without code status=%d body=%v", status, body)
	}
	if status, _ := requestCode(email, "login"); status != http.StatusBadRequest {
		t.Fatalf("invalid purpose status=%d", status)
	}
	if status, body := requestCode(email, "register"); status != http.StatusOK || body["resendAfter"] != float64(60) || body["expiresIn"] != float64(600) {
		t.Fatalf("email-code status=%d body=%v", status, body)
	}
	if status, body := requestCode(email, "register"); status != http.StatusTooManyRequests || body["retryAfter"] == nil {
		t.Fatalf("cooldown status=%d body=%v", status, body)
	}
	code := mailer.codes["register|"+email]
	if len(code) != 6 {
		t.Fatalf("expected a 6-digit code, got %q", code)
	}
	wrong := "000000"
	if code == wrong {
		wrong = "111111"
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": email, "password": "password123", "code": wrong}); status != http.StatusBadRequest {
		t.Fatalf("register with wrong code status=%d", status)
	}
	status, reg, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": email, "password": "password123", "code": code})
	if status != http.StatusOK || reg["token"] == "" {
		t.Fatalf("register with code status=%d body=%v", status, reg)
	}
	// 验证码只能用一次
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": email, "password": "password123", "code": code}); status != http.StatusBadRequest {
		t.Fatalf("reused code status=%d", status)
	}
	// 已注册邮箱再取注册验证码：同样返回成功，但不发信
	skipCooldown()
	if status, _ := requestCode(email, "register"); status != http.StatusOK {
		t.Fatalf("existing email email-code status=%d", status)
	}
	if newCode, sent := mailer.codes["register|"+email]; !sent || newCode != code {
		t.Fatal("register code must not be re-sent for an existing email")
	}
	// 错 5 次之后即使验证码对了也不行
	other := fmt.Sprintf("other-%d@example.com", time.Now().UnixNano())
	if status, _ := requestCode(other, "register"); status != http.StatusOK {
		t.Fatalf("email-code status=%d", status)
	}
	for i := 0; i < 5; i++ {
		if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": other, "password": "password123", "code": "999999"}); status != http.StatusBadRequest {
			t.Fatalf("wrong attempt %d status=%d", i, status)
		}
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": other, "password": "password123", "code": mailer.codes["register|"+other]}); status != http.StatusBadRequest {
		t.Fatalf("code must be rejected after 5 wrong attempts, status=%d", status)
	}
	// 密码重置：取 reset 验证码 → 改密 → 旧会话失效、旧密码不能登录、新密码可以
	if status, _ := requestCode(email, "reset"); status != http.StatusOK {
		t.Fatalf("reset email-code status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/password/reset", "", nil, map[string]any{"email": email, "code": mailer.codes["reset|"+email], "newPassword": "newpassword123"}); status != http.StatusOK {
		t.Fatalf("password reset status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodGet, "/api/auth/me", reg["token"].(string), nil, nil); status != http.StatusUnauthorized {
		t.Fatalf("old access token should be rejected after password reset, status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil, map[string]any{"email": email, "password": "password123"}); status != http.StatusUnauthorized {
		t.Fatalf("old password should not work, status=%d", status)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/login", "", nil, map[string]any{"email": email, "password": "newpassword123"}); status != http.StatusOK {
		t.Fatalf("new password should work, status=%d", status)
	}
	// 未注册邮箱取 reset 验证码：同样返回成功但不发信；重置时报验证码错误而不是“用户不存在”
	missing := fmt.Sprintf("missing-%d@example.com", time.Now().UnixNano())
	if status, _ := requestCode(missing, "reset"); status != http.StatusOK {
		t.Fatalf("missing email email-code status=%d", status)
	}
	if _, sent := mailer.codes["reset|"+missing]; sent {
		t.Fatal("reset code must not be sent for a missing email")
	}
	if status, body, _ := call(t, api, http.MethodPost, "/api/auth/password/reset", "", nil, map[string]any{"email": missing, "code": "123456", "newPassword": "newpassword123"}); status != http.StatusBadRequest || body["error"] != "invalid_code" {
		t.Fatalf("reset for missing email status=%d body=%v", status, body)
	}
	// 未启用邮件时：验证码接口 503，注册不需要验证码
	s.mailer = nil
	if status, body, _ := call(t, api, http.MethodPost, "/api/auth/email-code", "", nil, map[string]any{"email": other, "purpose": "register"}); status != http.StatusServiceUnavailable || body["error"] != "email_unavailable" {
		t.Fatalf("email-code without mailer status=%d body=%v", status, body)
	}
	if status, _, _ := call(t, api, http.MethodPost, "/api/auth/register", "", nil, map[string]any{"email": other, "password": "password123"}); status != http.StatusOK {
		t.Fatalf("register without mailer status=%d", status)
	}
}
