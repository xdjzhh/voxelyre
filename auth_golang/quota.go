package main

import (
	"context"
	"errors"
	"log"
	"math"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// ---------- 套餐与额度 ----------

var quotaKinds = []string{"explain", "talk"}

type plan struct {
	Limit  int
	Period string
}

// quotaView 是给前端的额度视图：本期已用、上限、剩余、周期与重置时间。
type quotaView struct {
	Used      int    `json:"used"`
	Limit     int    `json:"limit"`
	Remaining int    `json:"remaining"`
	Period    string `json:"period"`
	ResetAt   string `json:"resetAt"`
}

// dbtx 让同一套额度函数既能在连接池上直接执行，也能放进租约事务里。
type dbtx interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

func validPeriod(period string) bool { return period == "day" || period == "month" }

// periodKey 是本期额度的标识：day 用日期，month 用年月（按配置时区）。
func periodKey(now time.Time, period string, loc *time.Location) string {
	local := now.In(loc)
	if period == "month" {
		return local.Format("2006-01")
	}
	return local.Format("2006-01-02")
}

// periodEnd 是本期额度的重置时间点。
func periodEnd(now time.Time, period string, loc *time.Location) time.Time {
	local := now.In(loc)
	if period == "month" {
		return time.Date(local.Year(), local.Month(), 1, 0, 0, 0, 0, loc).AddDate(0, 1, 0)
	}
	return time.Date(local.Year(), local.Month(), local.Day(), 0, 0, 0, 0, loc).AddDate(0, 0, 1)
}

// secondsBetween 向上取整到整秒。
func secondsBetween(from, to time.Time) int {
	return int(math.Ceil(to.Sub(from).Seconds()))
}

func (s *server) plansFor(ctx context.Context, db dbtx, tier string) (map[string]plan, error) {
	rows, err := db.Query(ctx, "SELECT kind, period, limit_value FROM plans WHERE tier = $1", tier)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	plans := map[string]plan{}
	for rows.Next() {
		var p plan
		var kind string
		if err := rows.Scan(&kind, &p.Period, &p.Limit); err != nil {
			return nil, err
		}
		plans[kind] = p
	}
	return plans, rows.Err()
}

func (s *server) planFor(ctx context.Context, db dbtx, u *user, kind string) (plan, error) {
	plans, err := s.plansFor(ctx, db, u.tier())
	if err != nil {
		return plan{}, err
	}
	p, ok := plans[kind]
	if !ok {
		return plan{}, errors.New("plan not configured for " + u.tier() + "/" + kind)
	}
	return p, nil
}

func (s *server) quotaStatus(ctx context.Context, u *user) (map[string]quotaView, error) {
	quotas, err := s.quotasForUsers(ctx, []*user{u})
	if err != nil {
		return nil, err
	}
	return quotas[u.id], nil
}

// quotaViews 把套餐和本期用量拼成给前端的额度视图；属于旧周期的用量按 0 处理。
func quotaViews(u *user, plans map[string]plan, usedByKind map[string]quotaRow, loc *time.Location) map[string]quotaView {
	now := time.Now()
	out := map[string]quotaView{}
	for _, kind := range quotaKinds {
		p, ok := plans[kind]
		if !ok {
			p = plan{Limit: 0, Period: "day"}
		}
		key := periodKey(now, p.Period, loc)
		used := 0
		if row, ok := usedByKind[kind]; ok && row.periodKey == key {
			used = row.used
		}
		out[kind] = quotaView{
			Used: used, Limit: p.Limit, Remaining: max(p.Limit-used, 0),
			Period: p.Period, ResetAt: periodEnd(now, p.Period, loc).Format(time.RFC3339),
		}
	}
	return out
}

type quotaRow struct {
	periodKey string
	used      int
}

// currentUsed 读取本期已用量；额度行属于旧周期时按 0 处理（惰性重置，不写库）。
func currentUsed(ctx context.Context, db dbtx, userID, kind, key string) (int, error) {
	var row quotaRow
	err := db.QueryRow(ctx, "SELECT period_key, used FROM quotas WHERE user_id = $1 AND kind = $2", userID, kind).Scan(&row.periodKey, &row.used)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if row.periodKey != key {
		return 0, nil
	}
	return row.used, nil
}

// takeQuota 原子扣减：单条 UPDATE 带条件 used + amount <= limit，并发下不会超扣；
// 周期已切换时 used 从 amount 重新开始。返回本期新的已用量。
func takeQuota(ctx context.Context, db dbtx, userID, kind string, p plan, amount int, loc *time.Location) (int, bool, error) {
	if amount <= 0 {
		return 0, true, nil
	}
	key := periodKey(time.Now(), p.Period, loc)
	var used int
	err := db.QueryRow(ctx, `
		INSERT INTO quotas (user_id, kind, period_key, used) VALUES ($1, $2, $3, $4)
		ON CONFLICT (user_id, kind) DO UPDATE SET
			used       = CASE WHEN quotas.period_key = EXCLUDED.period_key THEN quotas.used + EXCLUDED.used ELSE EXCLUDED.used END,
			period_key = EXCLUDED.period_key,
			updated_at = now()
		WHERE (CASE WHEN quotas.period_key = EXCLUDED.period_key THEN quotas.used + EXCLUDED.used ELSE EXCLUDED.used END) <= $5
		RETURNING used`, userID, kind, key, amount, p.Limit).Scan(&used)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	return used, true, nil
}

// refundQuota 只退回到预租时所属的周期，避免跨周期赠送额度。
func refundQuota(ctx context.Context, db dbtx, userID, kind, key string, amount int) error {
	if amount <= 0 {
		return nil
	}
	_, err := db.Exec(ctx, `UPDATE quotas SET used = GREATEST(used - $4, 0), updated_at = now()
		WHERE user_id = $1 AND kind = $2 AND period_key = $3`, userID, kind, key, amount)
	return err
}

func (s *server) recordUsage(ctx context.Context, userID, kind string, seconds, count int, node, sessionID string) {
	_, err := s.pool.Exec(ctx, `INSERT INTO usage_events (user_id, kind, seconds, count, node, session_id) VALUES ($1, $2, $3, $4, $5, $6)`,
		userID, kind, seconds, count, node, sessionID)
	if err != nil {
		log.Printf("[AUTH_QUOTA] usage event failed: %v", err)
	}
}

// ---------- nginx auth_request：/internal/check ----------

// handleInternalCheck 由 nginx 的 auth_request 子请求调用：
//   - 校验令牌和会话，通过时返回 204，并用 X-Auth-User / X-Auth-Session / X-Auth-Tier
//     交给 nginx 覆盖写入转发给 B/C 的身份头；
//   - X-Auth-Quota=explain 时原子扣 1 次场景解析额度（按次计费在网关层预扣）；
//   - X-Auth-Quota=talk 时只做粗检（剩余时长 > 0），精确预租在 session.start 时由 B/C 调 reserve 完成。
func (s *server) handleInternalCheck(w http.ResponseWriter, r *http.Request) {
	u, status := s.resolveUser(r)
	if status != 0 {
		reason := "unauthorized"
		if status == http.StatusForbidden {
			reason = "banned"
		}
		w.Header().Set("X-Auth-Reason", reason)
		writeError(w, status, reason, "invalid or expired token")
		return
	}
	switch r.Header.Get("X-Auth-Quota") {
	case "":
	case "explain":
		p, err := s.planFor(r.Context(), s.pool, u, "explain")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		_, taken, err := takeQuota(r.Context(), s.pool, u.id, "explain", p, 1, s.cfg.location)
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		if !taken {
			w.Header().Set("X-Auth-Reason", "quota_exhausted")
			writeError(w, http.StatusForbidden, "quota_exhausted", "场景解析次数已用完")
			return
		}
		s.recordUsage(r.Context(), u.id, "explain", 0, 1, r.Header.Get("X-Auth-Node"), "")
	case "talk":
		p, err := s.planFor(r.Context(), s.pool, u, "talk")
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		used, err := currentUsed(r.Context(), s.pool, u.id, "talk", periodKey(time.Now(), p.Period, s.cfg.location))
		if err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		if used >= p.Limit {
			w.Header().Set("X-Auth-Reason", "quota_exhausted")
			writeError(w, http.StatusForbidden, "quota_exhausted", "AI 实时对话时长已用完")
			return
		}
	default:
		writeError(w, http.StatusBadRequest, "invalid_quota", "unknown X-Auth-Quota")
		return
	}
	w.Header().Set("X-Auth-User", u.id)
	w.Header().Set("X-Auth-Session", u.sessionID)
	w.Header().Set("X-Auth-Tier", u.tier())
	w.WriteHeader(http.StatusNoContent)
}
