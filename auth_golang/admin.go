package main

import (
	"context"
	"log"
	"net/http"
	"strconv"
	"strings"
	"time"
)

// ---------- 后台管理（需要 role=admin 的访问令牌） ----------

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

func (s *server) handleAdminVIP(w http.ResponseWriter, r *http.Request, _ *user) {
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
	if _, err := s.pool.Exec(r.Context(), "UPDATE users SET vip_expires_at = $2, updated_at = now() WHERE id = $1", target.id, expires); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	target.vipExpiresAt = expires
	s.respondAdminUser(w, r, target)
}

func (s *server) handleAdminBan(w http.ResponseWriter, r *http.Request, _ *user) {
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
	if _, err := s.pool.Exec(r.Context(), "UPDATE users SET banned = $2, banned_reason = $3, updated_at = now() WHERE id = $1", target.id, in.Banned, reason); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	if in.Banned {
		_, _ = s.pool.Exec(r.Context(), "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", target.id)
	}
	log.Printf("[AUTH_ADMIN] user %s banned=%v", target.id, in.Banned)
	target.banned, target.bannedReason = in.Banned, reason
	s.respondAdminUser(w, r, target)
}

func (s *server) handleAdminPassword(w http.ResponseWriter, r *http.Request, _ *user) {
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
	hash, err := s.limitedHash(in.Password)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	if _, err := s.pool.Exec(r.Context(), "UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1", target.id, hash); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	_, _ = s.pool.Exec(r.Context(), "UPDATE auth_sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL", target.id)
	log.Printf("[AUTH_ADMIN] password reset for user %s", target.id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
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

func (s *server) handleAdminPlansPut(w http.ResponseWriter, r *http.Request, _ *user) {
	var in struct {
		Plans []planRow `json:"plans"`
	}
	if !decodeJSON(w, r, &in) {
		return
	}
	if len(in.Plans) == 0 || len(in.Plans) > 8 {
		writeError(w, http.StatusBadRequest, "invalid_request", "plans must contain 1-8 rows")
		return
	}
	tx, err := s.pool.Begin(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	defer tx.Rollback(r.Context())
	for _, p := range in.Plans {
		if (p.Tier != "free" && p.Tier != "vip") || (p.Kind != "explain" && p.Kind != "talk") || !validPeriod(p.Period) || p.LimitValue < 0 || p.LimitValue > 1_000_000_000 {
			writeError(w, http.StatusBadRequest, "invalid_plan", "invalid tier/kind/period/limitValue")
			return
		}
		if _, err := tx.Exec(r.Context(), `INSERT INTO plans (tier, kind, period, limit_value) VALUES ($1, $2, $3, $4)
			ON CONFLICT (tier, kind) DO UPDATE SET period = EXCLUDED.period, limit_value = EXCLUDED.limit_value`, p.Tier, p.Kind, p.Period, p.LimitValue); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
	}
	if err := tx.Commit(r.Context()); err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	log.Printf("[AUTH_ADMIN] plans updated (%d rows)", len(in.Plans))
	s.handleAdminPlansGet(w, r, nil)
}
