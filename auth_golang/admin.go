package main

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// ---------- 后台管理（需要 role=admin 的访问令牌） ----------
//
// 写操作的真实逻辑放在 setVIP / setBan / resetPassword / setQuota / putPlans 里，
// 后台页面（HTTP）和命令行（admincli.go）共用同一套函数，各自负责参数校验并记一条 admin_audit 流水。

type adminUser struct {
	ID           string               `json:"id"`
	Email        string               `json:"email"`
	DisplayName  string               `json:"displayName"`
	Role         string               `json:"role"`
	Tier         string               `json:"tier"`
	VIPExpiresAt any                  `json:"vipExpiresAt"`
	Banned       bool                 `json:"banned"`
	BannedReason string               `json:"bannedReason"`
	CreatedAt    any                  `json:"createdAt"`
	Quotas       map[string]quotaView `json:"quotas"`
}

func adminView(u *user, createdAt *time.Time, quotas map[string]quotaView) adminUser {
	view := adminUser{
		ID: u.id, Email: u.email, DisplayName: u.displayName, Role: u.role, Tier: u.tier(),
		VIPExpiresAt: nil, Banned: u.banned, BannedReason: u.bannedReason,
		CreatedAt: nil, Quotas: quotas,
	}
	if createdAt != nil {
		view.CreatedAt = createdAt.Format(time.RFC3339)
	}
	if u.vipExpiresAt != nil {
		view.VIPExpiresAt = u.vipExpiresAt.Format(time.RFC3339)
	}
	return view
}

func (s *server) handleAdminUsers(w http.ResponseWriter, r *http.Request, _ *user) {
	query := strings.TrimSpace(r.URL.Query().Get("q"))
	page, _ := strconv.Atoi(r.URL.Query().Get("page"))
	size, _ := strconv.Atoi(r.URL.Query().Get("size"))
	if page < 1 {
		page = 1
	}
	if size < 1 || size > 100 {
		size = 20
	}
	where, args := "", []any{}
	if query != "" {
		where = "WHERE email ILIKE $1 OR display_name ILIKE $1"
		args = append(args, "%"+query+"%")
	}
	var total int
	if err := s.pool.QueryRow(r.Context(), "SELECT count(*) FROM users "+where, args...).Scan(&total); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	args = append(args, size, (page-1)*size)
	rows, err := s.pool.Query(r.Context(), "SELECT "+userColumns+", created_at FROM users "+where+" ORDER BY created_at DESC LIMIT $"+strconv.Itoa(len(args)-1)+" OFFSET $"+strconv.Itoa(len(args)), args...)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	defer rows.Close()
	users := []*user{}
	createdAt := map[string]time.Time{}
	for rows.Next() {
		var created time.Time
		u, err := scanUser(rows, &created)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		users = append(users, u)
		createdAt[u.id] = created
	}
	if err := rows.Err(); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	quotas, err := s.quotasForUsers(r.Context(), users)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	items := make([]adminUser, 0, len(users))
	for _, u := range users {
		created := createdAt[u.id]
		items = append(items, adminView(u, &created, quotas[u.id]))
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": total, "page": page, "size": size})
}

// quotasForUsers 批量计算一组用户当前周期的额度视图。
func (s *server) quotasForUsers(ctx context.Context, users []*user) (map[string]map[string]quotaView, error) {
	out := map[string]map[string]quotaView{}
	if len(users) == 0 {
		return out, nil
	}
	ids := make([]string, 0, len(users))
	for _, u := range users {
		ids = append(ids, u.id)
	}
	planSets := map[string]map[string]plan{}
	for _, tier := range []string{"free", "vip"} {
		plans, err := s.plansFor(ctx, s.pool, tier)
		if err != nil {
			return nil, err
		}
		planSets[tier] = plans
	}
	rows, err := s.pool.Query(ctx, "SELECT user_id, kind, period_key, used FROM quotas WHERE user_id = ANY($1)", ids)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	usedRows := map[string]map[string]quotaRow{}
	for rows.Next() {
		var userID, kind string
		var row quotaRow
		if err := rows.Scan(&userID, &kind, &row.periodKey, &row.used); err != nil {
			return nil, err
		}
		if usedRows[userID] == nil {
			usedRows[userID] = map[string]quotaRow{}
		}
		usedRows[userID][kind] = row
	}
	for _, u := range users {
		out[u.id] = quotaViews(u, planSets[u.tier()], usedRows[u.id], s.cfg.location)
	}
	return out, rows.Err()
}

// ---------- 写操作（HTTP 与 CLI 共用） ----------

// setVIP 设置或取消目标用户的 VIP 到期时间（nil = 取消）。
func (s *server) setVIP(ctx context.Context, target *user, expires *time.Time) error {
	if _, err := s.pool.Exec(ctx, "UPDATE users SET vip_expires_at = $2, updated_at = now() WHERE id = $1", target.id, expires); err != nil {
		return err
	}
	target.vipExpiresAt = expires
	return nil
}

// setBan 封禁或解封；封禁时顺带吊销该用户所有会话。
func (s *server) setBan(ctx context.Context, target *user, banned bool, reason string) error {
	if _, err := s.pool.Exec(ctx, "UPDATE users SET banned = $2, banned_reason = $3, updated_at = now() WHERE id = $1", target.id, banned, reason); err != nil {
		return err
	}
	if banned {
		_, _ = s.pool.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", target.id)
	}
	target.banned, target.bannedReason = banned, reason
	return nil
}

// resetPassword 用同一套哈希给目标用户换密码，并吊销其所有会话。
func (s *server) resetPassword(ctx context.Context, target *user, password string) error {
	hash, err := s.limitedHash(password)
	if err != nil {
		return err
	}
	if _, err := s.pool.Exec(ctx, "UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", target.id, hash); err != nil {
		return err
	}
	_, _ = s.pool.Exec(ctx, "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", target.id)
	return nil
}

// setQuota 把目标用户某一额度种类的本期已用量设为绝对值 used，立即生效。
// 周期键按该用户当前套餐计算；在途租约结算退回时服务端做 max(..., 0) 截断，不会被扣成负数。
func (s *server) setQuota(ctx context.Context, target *user, kind string, used int) error {
	plan, err := s.planFor(ctx, s.pool, target, kind)
	if err != nil {
		return err
	}
	key := periodKey(time.Now(), plan.Period, s.cfg.location)
	_, err = s.pool.Exec(ctx, `INSERT INTO quotas (user_id, kind, period_key, used) VALUES ($1, $2, $3, $4)
		ON CONFLICT (user_id, kind) DO UPDATE SET period_key = EXCLUDED.period_key, used = EXCLUDED.used, updated_at = now()`, target.id, kind, key, used)
	return err
}

var errInvalidPlan = errors.New("invalid plan")

// putPlans 校验并批量写入套餐；参数不合法返回 errInvalidPlan。
func (s *server) putPlans(ctx context.Context, plans []planRow) error {
	if len(plans) == 0 || len(plans) > 8 {
		return errInvalidPlan
	}
	for _, p := range plans {
		if (p.Tier != "free" && p.Tier != "vip") || (p.Kind != "explain" && p.Kind != "talk") || !validPeriod(p.Period) || p.LimitValue < 0 || p.LimitValue > 1_000_000_000 {
			return errInvalidPlan
		}
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for _, p := range plans {
		if _, err := tx.Exec(ctx, `INSERT INTO plans (tier, kind, period, limit_value) VALUES ($1, $2, $3, $4)
			ON CONFLICT (tier, kind) DO UPDATE SET period = EXCLUDED.period, limit_value = EXCLUDED.limit_value`, p.Tier, p.Kind, p.Period, p.LimitValue); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

// recordAudit 写一条后台操作流水。流水只追加；写入失败只记日志，不改变已经落库的操作结果。
func (s *server) recordAudit(ctx context.Context, adminID, action, targetID, ip string, detail any) {
	data, err := json.Marshal(detail)
	if err != nil {
		data = []byte("{}")
	}
	if _, err := s.pool.Exec(ctx, "INSERT INTO admin_audit (admin_id, action, target_user_id, detail, ip) VALUES ($1, $2, $3, $4::jsonb, $5)",
		adminID, action, targetID, string(data), ip); err != nil {
		log.Printf("[AUTH_AUDIT] write failed: %v", err)
	}
}

// rfc3339OrNil 供日志与流水使用：有时间给 RFC3339 字符串，没有给 nil（JSON 里是 null）。
func rfc3339OrNil(t *time.Time) any {
	if t == nil {
		return nil
	}
	return t.Format(time.RFC3339)
}

// ---------- 后台 HTTP 处理器 ----------

func (s *server) handleAdminVIP(w http.ResponseWriter, r *http.Request, admin *user) {
	target, ok := s.adminTarget(w, r)
	if !ok {
		return
	}
	var in struct {
		ExpiresAt *string `json:"expiresAt"`
		Days      int     `json:"days"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	var expires *time.Time
	switch {
	case in.Days > 0:
		value := time.Now().AddDate(0, 0, in.Days)
		expires = &value
	case in.ExpiresAt != nil && strings.TrimSpace(*in.ExpiresAt) != "":
		value, err := time.Parse(time.RFC3339, strings.TrimSpace(*in.ExpiresAt))
		if err != nil {
			writeError(w, http.StatusBadRequest, "invalid_expires_at", "expiresAt must be RFC3339")
			return
		}
		expires = &value
	}
	if err := s.setVIP(r.Context(), target, expires); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	s.recordAudit(r.Context(), admin.id, "vip", target.id, clientIP(r), map[string]any{"expiresAt": rfc3339OrNil(expires)})
	log.Printf("[AUTH_ADMIN] user %s vip expires=%v by %s", target.id, rfc3339OrNil(expires), admin.id)
	s.respondAdminUser(w, r, target)
}

func (s *server) handleAdminBan(w http.ResponseWriter, r *http.Request, admin *user) {
	target, ok := s.adminTarget(w, r)
	if !ok {
		return
	}
	var in struct {
		Banned bool   `json:"banned"`
		Reason string `json:"reason"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	reason := truncate(strings.TrimSpace(in.Reason), 200)
	if err := s.setBan(r.Context(), target, in.Banned, reason); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	s.recordAudit(r.Context(), admin.id, "ban", target.id, clientIP(r), map[string]any{"banned": in.Banned, "reason": reason})
	log.Printf("[AUTH_ADMIN] user %s banned=%v by %s", target.id, in.Banned, admin.id)
	s.respondAdminUser(w, r, target)
}

func (s *server) handleAdminPassword(w http.ResponseWriter, r *http.Request, admin *user) {
	target, ok := s.adminTarget(w, r)
	if !ok {
		return
	}
	var in struct {
		Password string `json:"password"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if len(in.Password) < 8 || len(in.Password) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_password", "密码长度需在 8 到 128 位之间")
		return
	}
	if err := s.resetPassword(r.Context(), target, in.Password); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	// 流水里绝不记录密码本身。
	s.recordAudit(r.Context(), admin.id, "password", target.id, clientIP(r), nil)
	log.Printf("[AUTH_ADMIN] password reset for user %s by %s", target.id, admin.id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleAdminQuota 把目标用户某种额度的本期已用量设为绝对值；后台「清零」就是 used=0。
func (s *server) handleAdminQuota(w http.ResponseWriter, r *http.Request, admin *user) {
	target, ok := s.adminTarget(w, r)
	if !ok {
		return
	}
	var in struct {
		Kind string `json:"kind"`
		Used *int   `json:"used"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if in.Kind != "explain" && in.Kind != "talk" {
		writeError(w, http.StatusBadRequest, "invalid_kind", "kind 必须是 explain 或 talk")
		return
	}
	if in.Used == nil || *in.Used < 0 || *in.Used > 1_000_000_000 {
		writeError(w, http.StatusBadRequest, "invalid_used", "used 必须是 0 到 1000000000 之间的整数")
		return
	}
	if err := s.setQuota(r.Context(), target, in.Kind, *in.Used); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	s.recordAudit(r.Context(), admin.id, "quota", target.id, clientIP(r), map[string]any{"kind": in.Kind, "used": *in.Used})
	log.Printf("[AUTH_ADMIN] quota user %s kind=%s used=%d by %s", target.id, in.Kind, *in.Used, admin.id)
	s.respondAdminUser(w, r, target)
}

func (s *server) adminTarget(w http.ResponseWriter, r *http.Request) (*user, bool) {
	u, err := s.userByID(r.Context(), r.PathValue("id"))
	if err != nil {
		writeError(w, http.StatusNotFound, "user_not_found", "user not found")
		return nil, false
	}
	return u, true
}

func (s *server) respondAdminUser(w http.ResponseWriter, r *http.Request, target *user) {
	quotas, err := s.quotasForUsers(r.Context(), []*user{target})
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"user": adminView(target, nil, quotas[target.id])})
}

type planRow struct {
	Tier       string `json:"tier"`
	Kind       string `json:"kind"`
	Period     string `json:"period"`
	LimitValue int    `json:"limitValue"`
}

func (s *server) handleAdminPlansGet(w http.ResponseWriter, r *http.Request, _ *user) {
	rows, err := s.pool.Query(r.Context(), "SELECT tier, kind, period, limit_value FROM plans ORDER BY tier, kind")
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	defer rows.Close()
	plans := []planRow{}
	for rows.Next() {
		var p planRow
		if err := rows.Scan(&p.Tier, &p.Kind, &p.Period, &p.LimitValue); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		plans = append(plans, p)
	}
	writeJSON(w, http.StatusOK, map[string]any{"plans": plans})
}

func (s *server) handleAdminPlansPut(w http.ResponseWriter, r *http.Request, admin *user) {
	var in struct {
		Plans []planRow `json:"plans"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if err := s.putPlans(r.Context(), in.Plans); err != nil {
		if errors.Is(err, errInvalidPlan) {
			writeError(w, http.StatusBadRequest, "invalid_plan", "invalid tier/kind/period/limitValue")
			return
		}
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	s.recordAudit(r.Context(), admin.id, "plans", "", clientIP(r), map[string]any{"plans": in.Plans})
	log.Printf("[AUTH_ADMIN] plans updated (%d rows) by %s", len(in.Plans), admin.id)
	s.handleAdminPlansGet(w, r, nil)
}

// handleAdminAudit 返回最近的后台操作流水（新的在前），供页面「最近操作」展示。
func (s *server) handleAdminAudit(w http.ResponseWriter, r *http.Request, _ *user) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit < 1 || limit > 200 {
		limit = 50
	}
	rows, err := s.pool.Query(r.Context(), `SELECT a.id, a.admin_id, COALESCE(u.email, a.admin_id), a.action, a.target_user_id, t.email, a.detail, a.ip, a.created_at
		FROM admin_audit a
		LEFT JOIN users u ON u.id = a.admin_id
		LEFT JOIN users t ON t.id = a.target_user_id
		ORDER BY a.id DESC LIMIT $1`, limit)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	defer rows.Close()
	type auditRow struct {
		ID           int64           `json:"id"`
		AdminID      string          `json:"adminId"`
		AdminEmail   string          `json:"adminEmail"`
		Action       string          `json:"action"`
		TargetUserID string          `json:"targetUserId"`
		TargetEmail  any             `json:"targetEmail"`
		Detail       json.RawMessage `json:"detail"`
		IP           string          `json:"ip"`
		CreatedAt    string          `json:"createdAt"`
	}
	items := []auditRow{}
	for rows.Next() {
		var row auditRow
		var targetEmail *string
		var detail []byte
		var created time.Time
		if err := rows.Scan(&row.ID, &row.AdminID, &row.AdminEmail, &row.Action, &row.TargetUserID, &targetEmail, &detail, &row.IP, &created); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		row.TargetEmail = nil
		if targetEmail != nil {
			row.TargetEmail = *targetEmail
		}
		row.Detail = detail
		row.CreatedAt = created.Format(time.RFC3339)
		items = append(items, row)
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items})
}
