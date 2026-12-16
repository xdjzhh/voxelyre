// voxelyre-auth：部署在 nginx 主机（A）上的账号与额度服务。
// 职责：注册/登录/刷新令牌、给 nginx auth_request 校验令牌、给业务节点（B/C）
// 提供带节点密钥的额度预租/续租/结算接口，以及基础的后台管理接口。
// B/C 不做用户鉴权、不保存用户数据，身份头由 nginx 校验后覆盖写入。
package main

import (
	"context"
	"crypto/subtle"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"github.com/jackc/pgx/v5/pgxpool"
)

//go:embed schema.sql
var schemaSQL string

//go:embed static
var staticFS embed.FS

type nodeSecret struct{ secret string }

type config struct {
	host, port            string
	jwtSecret             []byte
	accessTTL, refreshTTL time.Duration
	adminAccessTTL        time.Duration // 管理员访问令牌有效期（后台页面 401 时会自动刷新）
	cookieSecure          bool
	leaseSeconds          int
	leaseGrace            int
	nodes                 map[string]nodeSecret
	location              *time.Location
	allowedOrigins       []string // CORS 白名单（扩展的 chrome-extension://<id>），同源请求不需要
	adminEmail, adminPwd  string
	bootstrapVIPDays      int
	ses                   *sesConfig // 腾讯云 SES；nil = 未启用邮件，注册不要求验证码
}

func getenv(name, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(name)); value != "" {
		return value
	}
	return fallback
}

// loadDotEnv 与 realtime_talk_golang 保持一致：本地直接运行时读取同目录的 .env，
// 容器里由 env_file 注入，不读文件。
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

func loadDuration(name string, fallback time.Duration) time.Duration {
	raw := getenv(name, "")
	if raw == "" {
		return fallback
	}
	// 纯数字按秒处理，其余交给 time.ParseDuration（30m / 720h）。
	if seconds, err := strconv.Atoi(raw); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	value, err := time.ParseDuration(raw)
	if err != nil || value <= 0 {
		log.Fatalf("[AUTH_CONFIG] invalid %s=%q", name, raw)
	}
	return value
}

// parseNodes 解析 "b:secretB,c:secretC" 形式的节点密钥表。
func parseNodes(raw string) map[string]nodeSecret {
	nodes := map[string]nodeSecret{}
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimSpace(item)
		if item == "" {
			continue
		}
		id, secret, ok := strings.Cut(item, ":")
		id, secret = strings.TrimSpace(id), strings.TrimSpace(secret)
		if !ok || id == "" || secret == "" {
			log.Fatalf("[AUTH_CONFIG] invalid AUTH_NODES entry %q (want id:secret)", item)
		}
		nodes[id] = nodeSecret{secret: secret}
	}
	return nodes
}

// parseOrigins 解析 AUTH_ALLOWED_ORIGINS：逗号分隔的完整 origin（scheme://host[:port]，不带路径）。
func parseOrigins(raw string) []string {
	var origins []string
	for _, item := range strings.Split(raw, ",") {
		item = strings.TrimRight(strings.TrimSpace(item), "/")
		if item != "" {
			origins = append(origins, item)
		}
	}
	return origins
}

func loadConfig() config {
	loadDotEnv(".env")
	if executable, err := os.Executable(); err == nil {
		loadDotEnv(filepath.Join(filepath.Dir(executable), ".env"))
	}
	secret := os.Getenv("AUTH_JWT_SECRET")
	if len(secret) < 32 {
		log.Fatal("[AUTH_CONFIG] AUTH_JWT_SECRET must be at least 32 bytes")
	}
	location, err := time.LoadLocation(getenv("AUTH_TIMEZONE", "Asia/Shanghai"))
	if err != nil {
		log.Fatalf("[AUTH_CONFIG] invalid AUTH_TIMEZONE: %v", err)
	}
	leaseSeconds, _ := strconv.Atoi(getenv("AUTH_LEASE_SECONDS", "60"))
	leaseGrace, _ := strconv.Atoi(getenv("AUTH_LEASE_GRACE_SECONDS", "30"))
	if leaseSeconds < 10 {
		leaseSeconds = 60
	}
	if leaseGrace < 0 {
		leaseGrace = 30
	}
	vipDays, _ := strconv.Atoi(getenv("AUTH_BOOTSTRAP_VIP_DAYS", "0"))
	return config{
		host: getenv("AUTH_HOST", "127.0.0.1"), port: getenv("AUTH_PORT", "8090"),
		jwtSecret:        []byte(secret),
		accessTTL:        loadDuration("AUTH_ACCESS_TOKEN_TTL", 30*time.Minute),
		adminAccessTTL:   loadDuration("AUTH_ADMIN_ACCESS_TOKEN_TTL", 10*time.Minute),
		refreshTTL:       loadDuration("AUTH_REFRESH_TOKEN_TTL", 30*24*time.Hour),
		cookieSecure:     getenv("AUTH_COOKIE_SECURE", "false") == "true",
		leaseSeconds:     leaseSeconds,
		leaseGrace:       leaseGrace,
		nodes:            parseNodes(getenv("AUTH_NODES", "")),
		location:         location,
		allowedOrigins:   parseOrigins(getenv("AUTH_ALLOWED_ORIGINS", "")),
		adminEmail:       strings.ToLower(strings.TrimSpace(getenv("AUTH_BOOTSTRAP_ADMIN_EMAIL", ""))),
		adminPwd:         os.Getenv("AUTH_BOOTSTRAP_ADMIN_PASSWORD"),
		bootstrapVIPDays: vipDays,
		ses:              loadSES(),
	}
}

// loadSES 读取腾讯云 SES 配置；SecretId / SecretKey 任一为空视为未启用邮件
// （验证码接口返回 503，注册不要求验证码——本地 / 测试环境就是这样）。
func loadSES() *sesConfig {
	cfg := &sesConfig{
		secretID: getenv("TENCENT_SES_SECRET_ID", ""), secretKey: getenv("TENCENT_SES_SECRET_KEY", ""),
		// 区域 ID 是腾讯云的写法 ap-hongkong（不是 ap-hong-kong，否则 SendEmail 报 X-TC-Region 取值错误）
		region: getenv("TENCENT_SES_REGION", "ap-hongkong"), from: getenv("TENCENT_SES_FROM", "no-reply@mail.voxelyre.com"),
		templateID: 244378,
	}
	if cfg.secretID == "" || cfg.secretKey == "" {
		return nil
	}
	if value := getenv("TENCENT_SES_TEMPLATE_ID", ""); value != "" {
		id, err := strconv.ParseUint(value, 10, 64)
		if err != nil || id == 0 {
			log.Fatalf("[AUTH_CONFIG] invalid TENCENT_SES_TEMPLATE_ID=%q", value)
		}
		cfg.templateID = id
	}
	return cfg
}

type server struct {
	cfg    config
	pool   *pgxpool.Pool
	limits *limiters
	hashes chan struct{}
	mailer codeMailer // nil = 邮件未启用
}

type nodeHandler func(w http.ResponseWriter, r *http.Request, node string)

// requireNode 校验业务节点的 X-Node-Id / X-Node-Secret；节点表为空时一律拒绝。
func (s *server) requireNode(next nodeHandler) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		id := strings.TrimSpace(r.Header.Get("X-Node-Id"))
		node, ok := s.cfg.nodes[id]
		if id == "" || !ok || subtle.ConstantTimeCompare([]byte(node.secret), []byte(r.Header.Get("X-Node-Secret"))) != 1 {
			log.Printf("[AUTH_NODE] rejected request from %s (node=%q)", clientIP(r), id)
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid node credentials")
			return
		}
		next(w, r, id)
	}
}

func main() {
	// 子命令 admin：不监听端口的命令行后台（docker compose exec auth /app/voxelyre-auth admin ...）
	if len(os.Args) > 1 && os.Args[1] == "admin" {
		os.Exit(runAdminCLI(os.Args[2:]))
	}
	cfg := loadConfig()
	s, err := newServer(context.Background(), cfg)
	if err != nil {
		log.Fatal(err)
	}
	go s.sweepLeases()
	go s.limits.cleanupLoop()
	go s.cleanupAuthRows()

	addr := cfg.host + ":" + cfg.port
	log.Printf("[AUTH] listen=%s leaseSeconds=%d graceSeconds=%d nodes=%d", addr, cfg.leaseSeconds, cfg.leaseGrace, len(cfg.nodes))
	if len(cfg.nodes) == 0 {
		log.Printf("[AUTH_CONFIG] WARNING: AUTH_NODES is empty, /internal/reserve|renew|release|leases will reject every call")
	}
	if s.mailer != nil {
		log.Printf("[AUTH_MAIL] tencent ses enabled region=%s from=%s template=%d", cfg.ses.region, cfg.ses.from, cfg.ses.templateID)
	} else {
		log.Printf("[AUTH_CONFIG] WARNING: TENCENT_SES_SECRET_ID/KEY not set, email verification disabled (registration does not require a code)")
	}
	server := &http.Server{Addr: addr, Handler: s.withMiddleware(s.routes()), ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 2 * time.Minute}
	log.Fatal(server.ListenAndServe())
}

// newServer 连接数据库、建表并创建初始管理员。
func newServer(ctx context.Context, cfg config) (*server, error) {
	pool, err := openPool(ctx)
	if err != nil {
		return nil, fmt.Errorf("[AUTH_DB] connect failed: %w", err)
	}
	s := &server{cfg: cfg, pool: pool, limits: newLimiters(), hashes: make(chan struct{}, 4)}
	if cfg.ses != nil {
		mailer, err := newTencentSES(*cfg.ses)
		if err != nil {
			return nil, fmt.Errorf("[AUTH_MAIL] ses client failed: %w", err)
		}
		s.mailer = mailer
	}
	if err := s.migrate(ctx); err != nil {
		return nil, fmt.Errorf("[AUTH_DB] migrate failed: %w", err)
	}
	if err := s.bootstrapAdmin(ctx); err != nil {
		return nil, fmt.Errorf("[AUTH_DB] bootstrap admin failed: %w", err)
	}
	return s, nil
}

// routes 注册全部接口。/internal/* 只允许 nginx（同机）和 B/C（内网）访问，禁止经 nginx 对外发布。
func (s *server) routes() *http.ServeMux {
	mux := http.NewServeMux()
	// 公开接口：账号与令牌
	mux.HandleFunc("POST /api/auth/register", s.handleRegister)
	mux.HandleFunc("POST /api/auth/email-code", s.handleEmailCode)
	mux.HandleFunc("POST /api/auth/password/reset", s.handlePasswordReset)
	mux.HandleFunc("POST /api/auth/login", s.handleLogin)
	mux.HandleFunc("POST /api/auth/refresh", s.handleRefresh)
	mux.HandleFunc("POST /api/auth/logout", s.handleLogout)
	mux.HandleFunc("POST /api/auth/pkce/authorize", s.requireUser(s.handlePKCEAuthorize))
	mux.HandleFunc("POST /api/auth/token", s.handleToken)
	mux.HandleFunc("GET /api/auth/me", s.requireUser(s.handleMe))
	mux.HandleFunc("GET /api/auth/quota", s.requireUser(s.handleQuota))
	// 后台管理接口
	mux.HandleFunc("GET /api/admin/users", s.requireAdmin(s.handleAdminUsers))
	mux.HandleFunc("POST /api/admin/users/{id}/vip", s.requireAdmin(s.handleAdminVIP))
	mux.HandleFunc("POST /api/admin/users/{id}/ban", s.requireAdmin(s.handleAdminBan))
	mux.HandleFunc("POST /api/admin/users/{id}/password", s.requireAdmin(s.handleAdminPassword))
	mux.HandleFunc("POST /api/admin/users/{id}/quota", s.requireAdmin(s.handleAdminQuota))
	mux.HandleFunc("GET /api/admin/plans", s.requireAdmin(s.handleAdminPlansGet))
	mux.HandleFunc("PUT /api/admin/plans", s.requireAdmin(s.handleAdminPlansPut))
	mux.HandleFunc("GET /api/admin/audit", s.requireAdmin(s.handleAdminAudit))
	// 内部接口：只能从 nginx（同机）和 B/C（内网）访问，禁止经 nginx 对外发布
	mux.HandleFunc("/internal/check", s.handleInternalCheck)
	mux.HandleFunc("POST /internal/reserve", s.requireNode(s.handleReserve))
	mux.HandleFunc("POST /internal/renew", s.requireNode(s.handleRenew))
	mux.HandleFunc("POST /internal/release", s.requireNode(s.handleRelease))
	mux.HandleFunc("GET /internal/leases", s.requireNode(s.handleLeases))
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.Handle("/", staticHandler())
	return mux
}

// withMiddleware 统一处理 CORS、请求体大小和 panic 恢复。
// /api/* 只对可信 Origin 放行：同源（协议 + 主机与 nginx 覆盖写入的 Host / X-Forwarded-Proto 一致），
// 或 AUTH_ALLOWED_ORIGINS 白名单里的 origin（扩展的 chrome-extension://<id>）；其余带 Origin 的请求一律 403。
// 不带 Origin 的请求（curl、同源 GET、nginx 子请求、B/C 节点）不经 CORS，直接放行。
func (s *server) withMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if origin := r.Header.Get("Origin"); origin != "" && strings.HasPrefix(r.URL.Path, "/api/") {
			crossOrigin := s.crossOriginAllowed(origin)
			if !crossOrigin && !s.sameOrigin(r, origin) {
				log.Printf("[AUTH_CORS] rejected origin=%q path=%s ip=%s", origin, r.URL.Path, clientIP(r))
				writeError(w, http.StatusForbidden, "origin_not_allowed", "origin not allowed")
				return
			}
			if crossOrigin {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Vary", "Origin")
				w.Header().Set("Access-Control-Allow-Credentials", "true")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, OPTIONS")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
			}
			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
		}
		r.Body = http.MaxBytesReader(w, r.Body, 64*1024)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		defer func() {
			if recovered := recover(); recovered != nil {
				log.Printf("[AUTH_PANIC] %v", recovered)
				writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

// crossOriginAllowed 判断 origin 是否在白名单里（扩展 ID 由 manifest.key 固定，不会漂移）。
func (s *server) crossOriginAllowed(origin string) bool {
	for _, allowed := range s.cfg.allowedOrigins {
		if strings.EqualFold(allowed, origin) {
			return true
		}
	}
	return false
}

// sameOrigin 判断浏览器发来的 Origin 是否就是站点自己：协议与 nginx 写入的 X-Forwarded-Proto 一致，
// 主机与 Host 头一致（nginx 的 $host 不带端口，所以只比主机名）。
func (s *server) sameOrigin(r *http.Request, origin string) bool {
	u, err := url.Parse(origin)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return false
	}
	proto := strings.TrimSpace(r.Header.Get("X-Forwarded-Proto"))
	if proto == "" {
		proto = "http"
	}
	host := r.Host
	if hostname, _, err := net.SplitHostPort(host); err == nil {
		host = hostname
	}
	return strings.EqualFold(u.Scheme, proto) && strings.EqualFold(u.Hostname(), host)
}

func openPool(ctx context.Context) (*pgxpool.Pool, error) {
	host := getenv("POSTGRES_HOST", "127.0.0.1")
	port := getenv("POSTGRES_PORT", "5432")
	name := getenv("POSTGRES_DB", "voxelyre_auth")
	user := getenv("POSTGRES_USER", "voxelyre")
	password := os.Getenv("POSTGRES_PASSWORD")
	if password == "" {
		return nil, errors.New("POSTGRES_PASSWORD is not configured")
	}
	dsn := fmt.Sprintf("postgres://%s:%s@%s:%s/%s?sslmode=disable", user, password, host, port, name)
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, err
	}
	config.MaxConns = 10
	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		return nil, err
	}
	pingCtx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	for pingCtx.Err() == nil {
		if err := pool.Ping(pingCtx); err == nil {
			return pool, nil
		}
		time.Sleep(time.Second)
	}
	return nil, pingCtx.Err()
}

func (s *server) migrate(ctx context.Context) error {
	conn, err := s.pool.Acquire(ctx)
	if err != nil {
		return err
	}
	defer conn.Release()
	// 单实例部署；咨询锁只是防止误起多个副本时并发建表。
	if _, err := conn.Exec(ctx, "SELECT pg_advisory_lock($1)", 7_410_011); err != nil {
		return err
	}
	defer conn.Exec(ctx, "SELECT pg_advisory_unlock($1)", 7_410_011)
	_, err = conn.Exec(ctx, schemaSQL)
	return err
}

// bootstrapAdmin 在邮箱尚不存在时创建管理员；已存在则不做任何修改。
func (s *server) bootstrapAdmin(ctx context.Context) error {
	email := s.cfg.adminEmail
	if email == "" || s.cfg.adminPwd == "" {
		return nil
	}
	if !validEmail(email) || len(s.cfg.adminPwd) < 8 {
		return errors.New("AUTH_BOOTSTRAP_ADMIN_EMAIL/PASSWORD is invalid")
	}
	hash, err := hashPassword(s.cfg.adminPwd)
	if err != nil {
		return err
	}
	var vipExpiry *time.Time
	if s.cfg.bootstrapVIPDays > 0 {
		value := time.Now().AddDate(0, 0, s.cfg.bootstrapVIPDays)
		vipExpiry = &value
	}
	tag, err := s.pool.Exec(ctx, `INSERT INTO users (id, email, display_name, password_hash, role, vip_expires_at)
		VALUES ($1, $2, $3, $4, 'admin', $5) ON CONFLICT (email) DO NOTHING`,
		newID(), email, "admin", hash, vipExpiry)
	if err != nil {
		return err
	}
	if tag.RowsAffected() > 0 {
		log.Printf("[AUTH_BOOTSTRAP] admin created for %s", email)
	}
	return nil
}

func (s *server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "service": "voxelyre-auth"})
}

// handleLogout：退出 = 这个浏览器退出。吊销该用户在同一设备上的全部会话——页面会话，以及扩展经
// 授权码兑换到的独立会话（两者 device_id 相同）。其他设备的会话不受影响。
// 优先按 Bearer 令牌定位会话；访问令牌已过期时也接受请求体 {refreshToken}（只按哈希定位，不轮换）。
func (s *server) handleLogout(w http.ResponseWriter, r *http.Request) {
	var userID, sessionID string
	if u, status := s.resolveUser(r); status == 0 || status == http.StatusForbidden {
		userID, sessionID = u.id, u.sessionID
	} else {
		var in refreshRequest
		if json.NewDecoder(r.Body).Decode(&in) != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or expired token")
			return
		}
		id, secret, ok := strings.Cut(strings.TrimSpace(in.RefreshToken), ".")
		if !ok || id == "" || secret == "" {
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or expired token")
			return
		}
		var (
			storedHash string
			revoked    *time.Time
			expires    time.Time
		)
		err := s.pool.QueryRow(r.Context(), "SELECT user_id, refresh_hash, revoked_at, expires_at FROM auth_sessions WHERE id = $1", id).
			Scan(&userID, &storedHash, &revoked, &expires)
		if err != nil || revoked != nil || !expires.After(time.Now()) || subtle.ConstantTimeCompare([]byte(storedHash), []byte(sha256Hex(secret))) != 1 {
			writeError(w, http.StatusUnauthorized, "unauthorized", "invalid or expired token")
			return
		}
		sessionID = id
	}
	var deviceID string
	_ = s.pool.QueryRow(r.Context(), "SELECT device_id FROM auth_sessions WHERE id = $1", sessionID).Scan(&deviceID)
	if deviceID == "" {
		s.revokeSession(r.Context(), sessionID)
	} else {
		_, _ = s.pool.Exec(r.Context(), "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND device_id = $2 AND revoked_at IS NULL", userID, deviceID)
	}
	clearAccessCookie(w, s.cfg)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// cleanupAuthRows 定期清掉过期的授权码和早已过期的会话行。
func (s *server) cleanupAuthRows() {
	ticker := time.NewTicker(10 * time.Minute)
	defer ticker.Stop()
	for range ticker.C {
		if _, err := s.pool.Exec(context.Background(), "DELETE FROM auth_codes WHERE expires_at < now() - interval '10 minutes'"); err != nil {
			log.Printf("[AUTH_CLEANUP] auth_codes: %v", err)
		}
		if _, err := s.pool.Exec(context.Background(), "DELETE FROM auth_sessions WHERE expires_at < now() - interval '7 days'"); err != nil {
			log.Printf("[AUTH_CLEANUP] auth_sessions: %v", err)
		}
		// 验证码行按邮箱+用途 upsert，这里只清掉长期没再取码的邮箱
		if _, err := s.pool.Exec(context.Background(), "DELETE FROM email_codes WHERE expires_at < now() - interval '7 days'"); err != nil {
			log.Printf("[AUTH_CLEANUP] email_codes: %v", err)
		}
	}
}

func (s *server) handleMe(w http.ResponseWriter, r *http.Request, user *user) {
	quotas, err := s.quotaStatus(r.Context(), user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": user.public(quotas)})
}

func (s *server) handleQuota(w http.ResponseWriter, r *http.Request, user *user) {
	quotas, err := s.quotaStatus(r.Context(), user)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"tier": user.tier(), "quotas": quotas})
}
