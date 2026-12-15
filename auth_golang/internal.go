package main

import (
	"context"
	"errors"
	"log"
	"net/http"
	"time"

	"github.com/jackc/pgx/v5"
)

// ---------- 时长预租协议（B/C → A，带节点密钥） ----------
//
// 业务节点在 session.start 时调用 reserve，之后在预租窗口到期前调用 renew，
// 会话结束时调用 release 按实际用时结算。A 侧用一条带条件的 UPDATE 原子扣减：
//   UPDATE quotas SET used = used + amount WHERE ... used + amount <= limit
// 节点崩溃没来得及 release 时，由 sweepLeases 在宽限期后按已预租时长结算。

type leaseRequest struct {
	SessionID string `json:"sessionId"`
	UserID    string `json:"userId"`
	Kind      string `json:"kind"`
	// RequestID 用于重试去重：同一 ID 重复到达不会重复扣减。
	RequestID string `json:"requestId"`
}

type leaseResponse struct {
	Allowed bool   `json:"allowed"`
	Reason  string `json:"reason"`
	// ExpiresAt 是已预租时长用尽的时刻；节点到点必须关闭会话。
	ExpiresAt string `json:"expiresAt,omitempty"`
	// Final=true 表示额度已不够再续租，节点不应再调用 renew，到 ExpiresAt 关闭即可。
	Final           bool   `json:"final"`
	ReservedSeconds int    `json:"reservedSeconds"`
	UsedSeconds     int    `json:"usedSeconds"`
	Limit           int    `json:"limit"`
	Remaining       int    `json:"remaining"`
	Tier            string `json:"tier"`
}

type lease struct {
	userID, kind, periodKey string
	reserved                int
	createdAt, expiresAt    time.Time
	lastRequestID           string
}

const leaseColumns = "user_id, kind, period_key, reserved_seconds, created_at, expires_at, last_request_id"

func scanLease(row pgx.Row) (*lease, error) {
	var l lease
	if err := row.Scan(&l.userID, &l.kind, &l.periodKey, &l.reserved, &l.createdAt, &l.expiresAt, &l.lastRequestID); err != nil {
		return nil, err
	}
	return &l, nil
}

func (l *lease) response(u *user, p plan, used int, allowed bool, reason string) leaseResponse {
	return leaseResponse{
		Allowed: allowed, Reason: reason, Final: !allowed || used >= p.Limit,
		ExpiresAt:       l.expiresAt.UTC().Format(time.RFC3339),
		ReservedSeconds: l.reserved, UsedSeconds: used, Limit: p.Limit, Remaining: max(p.Limit-used, 0), Tier: u.tier(),
	}
}

func (s *server) handleReserve(w http.ResponseWriter, r *http.Request, node string) {
	s.handleLeaseExtend(w, r, node)
}

func (s *server) handleRenew(w http.ResponseWriter, r *http.Request, node string) {
	s.handleLeaseExtend(w, r, node)
}

// handleLeaseExtend 是 reserve 和 renew 的共同实现：把预租窗口补到 now + leaseSeconds，
// 只对补上的秒数扣减额度（不会越积越多），额度不足时返回 final=true 让节点到点关闭。
func (s *server) handleLeaseExtend(w http.ResponseWriter, r *http.Request, node string) {
	var req leaseRequest
	if !decodeJSON(w, r, &req) || req.SessionID == "" || req.UserID == "" || req.Kind == "" {
		writeError(w, http.StatusBadRequest, "invalid_request", "sessionId, userId and kind are required")
		return
	}
	if len(req.SessionID) > 128 || len(req.UserID) > 64 || len(req.RequestID) > 128 {
		writeError(w, http.StatusBadRequest, "invalid_request", "field too long")
		return
	}
	if req.Kind != "talk" {
		// 只有 talk 是时长型额度；explain 是按次计费，走网关 auth_request。
		writeError(w, http.StatusBadRequest, "invalid_kind", "only kind=talk supports leases")
		return
	}
	out, err := s.leaseExtend(r.Context(), node, &req)
	if err != nil {
		log.Printf("[AUTH_LEASE] %s failed: %v", req.SessionID, err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *server) leaseExtend(ctx context.Context, node string, req *leaseRequest) (leaseResponse, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return leaseResponse{}, err
	}
	defer tx.Rollback(ctx)
	// 同一会话的 reserve / renew / release 串行执行；首次预租还没有租约行，
	// FOR UPDATE 锁不住任何东西，靠事务级咨询锁避免并发重复扣减。
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext($1))", req.SessionID); err != nil {
		return leaseResponse{}, err
	}

	u, err := scanUser(tx.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE id = $1", req.UserID))
	if err != nil {
		return leaseResponse{Allowed: false, Reason: "unknown_user", Final: true}, nil
	}
	if u.banned {
		return leaseResponse{Allowed: false, Reason: "banned", Final: true, Tier: u.tier()}, nil
	}
	p, err := s.planFor(ctx, tx, u, req.Kind)
	if err != nil {
		return leaseResponse{}, err
	}
	now := time.Now()
	key := periodKey(now, p.Period, s.cfg.location)

	current, err := scanLease(tx.QueryRow(ctx, "SELECT "+leaseColumns+" FROM leases WHERE session_id = $1 FOR UPDATE", req.SessionID))
	found := err == nil
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return leaseResponse{}, err
	}
	if found {
		if current.userID != req.UserID {
			return leaseResponse{Allowed: false, Reason: "forbidden", Final: true}, nil
		}
		// 重试去重：同一 requestId 已经处理过，直接返回当前状态，不再扣减
		if req.RequestID != "" && current.lastRequestID == req.RequestID {
			used, err := currentUsed(ctx, tx, u.id, req.Kind, key)
			if err != nil {
				return leaseResponse{}, err
			}
			return current.response(u, p, used, current.expiresAt.After(now), ""), nil
		}
		// 租约跨过了额度周期：旧周期的预租按全额计入旧周期（最多多计一个窗口），
		// 新周期从零开始预租，避免 release 把两个周期的秒数混在一起退回。
		if current.periodKey != key {
			if err := settleLease(ctx, tx, req.SessionID, current, current.reserved, "period-rollover"); err != nil {
				return leaseResponse{}, err
			}
			found = false
		}
	}

	base := now
	if found && current.expiresAt.After(now) {
		base = current.expiresAt
	}
	// 只补缺口：目标窗口是 now + lease，已预租到 base 的部分不重复计费。
	topUp := s.cfg.leaseSeconds
	if found {
		topUp = max(secondsBetween(base, now.Add(time.Duration(s.cfg.leaseSeconds)*time.Second)), 0)
	}
	used, err := currentUsed(ctx, tx, u.id, req.Kind, key)
	if err != nil {
		return leaseResponse{}, err
	}
	charge := min(topUp, max(p.Limit-used, 0))
	if charge > 0 {
		newUsed, ok, err := takeQuota(ctx, tx, u.id, req.Kind, p, charge, s.cfg.location)
		if err != nil {
			return leaseResponse{}, err
		}
		if !ok {
			// 并发请求抢先消耗了额度，按未扣减处理
			charge = 0
		} else {
			used = newUsed
		}
	}
	expiresAt := base.Add(time.Duration(charge) * time.Second)
	if found && expiresAt.Before(current.expiresAt) {
		expiresAt = current.expiresAt
	}
	allowed := charge > 0 || (found && current.expiresAt.After(now))
	if !allowed {
		return leaseResponse{Allowed: false, Reason: "quota_exhausted", Final: true, UsedSeconds: used, Limit: p.Limit, Tier: u.tier()}, nil
	}

	next := lease{
		userID: u.id, kind: req.Kind, periodKey: key, expiresAt: expiresAt, lastRequestID: req.RequestID,
		reserved: charge, createdAt: now,
	}
	if found {
		next.reserved = current.reserved + charge
		next.createdAt = current.createdAt
	}
	_, err = tx.Exec(ctx, `INSERT INTO leases (session_id, user_id, kind, node, period_key, reserved_seconds, expires_at, last_request_id)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
		ON CONFLICT (session_id) DO UPDATE SET
			node = EXCLUDED.node, period_key = EXCLUDED.period_key,
			reserved_seconds = leases.reserved_seconds + EXCLUDED.reserved_seconds,
			expires_at = EXCLUDED.expires_at, last_beat_at = now(), last_request_id = EXCLUDED.last_request_id`,
		req.SessionID, u.id, req.Kind, node, key, charge, expiresAt, req.RequestID)
	if err != nil {
		return leaseResponse{}, err
	}
	if err := tx.Commit(ctx); err != nil {
		return leaseResponse{}, err
	}
	// final：额度已不够再补一个完整窗口，节点到 expiresAt 后关闭即可
	out := next.response(u, p, used, true, "")
	out.Final = used >= p.Limit
	return out, nil
}

type releaseRequest struct {
	SessionID   string `json:"sessionId"`
	UsedSeconds int    `json:"usedSeconds"`
}

func (s *server) handleRelease(w http.ResponseWriter, r *http.Request, node string) {
	var req releaseRequest
	if !decodeJSON(w, r, &req) || req.SessionID == "" {
		writeError(w, http.StatusBadRequest, "invalid_request", "sessionId is required")
		return
	}
	if len(req.SessionID) > 128 || req.UsedSeconds < 0 || req.UsedSeconds > 10*365*24*3600 {
		writeError(w, http.StatusBadRequest, "invalid_request", "invalid sessionId or usedSeconds")
		return
	}
	out, err := s.releaseLease(r.Context(), req.SessionID, req.UsedSeconds, node)
	if err != nil {
		log.Printf("[AUTH_RELEASE] %s failed: %v", req.SessionID, err)
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	writeJSON(w, http.StatusOK, out)
}

// releaseLease 按实际用时结算：预租总量减实际用时即退回额度，租约随即删除。
// 同一 sessionId 重复调用是幂等的（租约已不存在时直接返回）。
func (s *server) releaseLease(ctx context.Context, sessionID string, usedSeconds int, node string) (map[string]any, error) {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback(ctx)
	if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtext($1))", sessionID); err != nil {
		return nil, err
	}
	current, err := scanLease(tx.QueryRow(ctx, "SELECT "+leaseColumns+" FROM leases WHERE session_id = $1 FOR UPDATE", sessionID))
	if errors.Is(err, pgx.ErrNoRows) {
		return map[string]any{"ok": true, "usedSeconds": 0, "refundedSeconds": 0, "remaining": -1}, nil
	}
	if err != nil {
		return nil, err
	}
	owner, err := scanUser(tx.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE id = $1", current.userID))
	if err != nil {
		return nil, err
	}
	used := min(max(usedSeconds, 0), current.reserved)
	refund := current.reserved - used
	if err := refundQuota(ctx, tx, current.userID, current.kind, current.periodKey, refund); err != nil {
		return nil, err
	}
	if err := settleLease(ctx, tx, sessionID, current, used, node); err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}
	p, err := s.planFor(ctx, s.pool, owner, current.kind)
	if err != nil {
		log.Printf("[AUTH_RELEASE] plan lookup failed: %v", err)
		return map[string]any{"ok": true, "usedSeconds": used, "refundedSeconds": refund, "remaining": -1}, nil
	}
	remaining := -1
	if rowUsed, err := currentUsed(ctx, s.pool, current.userID, current.kind, current.periodKey); err == nil {
		remaining = max(p.Limit-rowUsed, 0)
	}
	return map[string]any{"ok": true, "usedSeconds": used, "refundedSeconds": refund, "remaining": remaining}, nil
}

func (s *server) handleLeases(w http.ResponseWriter, r *http.Request, _ string) {
	rows, err := s.pool.Query(r.Context(), `SELECT session_id, user_id, kind, node, reserved_seconds,
		EXTRACT(EPOCH FROM (now() - created_at))::int, EXTRACT(EPOCH FROM (expires_at - now()))::int
		FROM leases ORDER BY created_at`)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
		return
	}
	defer rows.Close()
	items := []map[string]any{}
	for rows.Next() {
		var id, userID, kind string
		var node string
		var reserved, age, left int
		if err := rows.Scan(&id, &userID, &kind, &node, &reserved, &age, &left); err != nil {
			writeError(w, http.StatusInternalServerError, "internal_error", "internal error")
			return
		}
		items = append(items, map[string]any{"sessionId": id, "userId": userID, "kind": kind, "node": node,
			"reservedSeconds": reserved, "ageSeconds": age, "secondsLeft": left})
	}
	writeJSON(w, http.StatusOK, map[string]any{"count": len(items), "leases": items})
}

// settleLease 按给定秒数写入结算流水并删除租约行（实际用时，或节点失联时的已预租时长）。
func settleLease(ctx context.Context, tx pgx.Tx, sessionID string, current *lease, seconds int, node string) error {
	if _, err := tx.Exec(ctx, "DELETE FROM leases WHERE session_id = $1", sessionID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `INSERT INTO usage_events (user_id, kind, seconds, node, session_id) VALUES ($1, $2, $3, $4, $5)`,
		current.userID, current.kind, seconds, node, sessionID)
	return err
}

// sweepLeases 处理节点崩溃、未调用 release 的租约：窗口过期超过宽限期后，
// 按已预租时长结算（最多多计一个预租窗口），并删除租约。
func (s *server) sweepLeases() {
	ticker := time.NewTicker(30 * time.Second)
	defer ticker.Stop()
	for range ticker.C {
		s.sweepOnce(context.Background())
	}
}

func (s *server) sweepOnce(ctx context.Context) {
	cutoff := time.Now().Add(-time.Duration(s.cfg.leaseGrace) * time.Second)
	rows, err := s.pool.Query(ctx, "SELECT session_id, reserved_seconds FROM leases WHERE expires_at < $1", cutoff)
	if err != nil {
		log.Printf("[AUTH_SWEEP] select failed: %v", err)
		return
	}
	type expired struct {
		id       string
		reserved int
	}
	var list []expired
	for rows.Next() {
		var e expired
		if err := rows.Scan(&e.id, &e.reserved); err == nil {
			list = append(list, e)
		}
	}
	rows.Close()
	for _, e := range list {
		// 按已预租时长结算：会话最晚运行到窗口到期时刻，这样不会少计。
		if _, err := s.releaseLease(ctx, e.id, e.reserved, "sweeper"); err != nil {
			log.Printf("[AUTH_SWEEP] release %s failed: %v", e.id, err)
		} else {
			log.Printf("[AUTH_SWEEP] settled expired lease %s reserved=%d", e.id, e.reserved)
		}
	}
}
