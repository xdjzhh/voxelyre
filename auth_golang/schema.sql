-- voxelyre-auth 的表结构。服务启动时自动执行（全部幂等），不需要手工建表。

CREATE TABLE IF NOT EXISTS users (
    id             TEXT PRIMARY KEY,
    email          TEXT NOT NULL UNIQUE,
    display_name   TEXT NOT NULL,
    password_hash  TEXT NOT NULL,
    role           TEXT NOT NULL DEFAULT 'user',
    vip_expires_at TIMESTAMPTZ,
    banned         BOOLEAN NOT NULL DEFAULT FALSE,
    banned_reason  TEXT NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 登录会话：每个设备一行，只保存刷新令牌的 SHA-256，不保存明文。
-- origin：login = 页面登录/注册得到；extension = 扩展用一次性授权码兑换得到（见 auth_codes）。
CREATE TABLE IF NOT EXISTS auth_sessions (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id     TEXT NOT NULL DEFAULT '',
    refresh_hash  TEXT NOT NULL,
    user_agent    TEXT NOT NULL DEFAULT '',
    ip            TEXT NOT NULL DEFAULT '',
    origin        TEXT NOT NULL DEFAULT 'login',
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at    TIMESTAMPTZ NOT NULL,
    revoked_at    TIMESTAMPTZ
);
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS origin TEXT NOT NULL DEFAULT 'login';
CREATE INDEX IF NOT EXISTS auth_sessions_user_idx ON auth_sessions (user_id);

-- 扩展登录的一次性授权码（PKCE）：页面登录后向扩展推送 code，扩展用 code + verifier 兑换会话。
-- 只保存 code 的 SHA-256；绑定用户、设备和 challenge；60 秒有效，只能用一次。
CREATE TABLE IF NOT EXISTS auth_codes (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    device_id   TEXT NOT NULL DEFAULT '',
    code_hash   TEXT NOT NULL UNIQUE,
    challenge   TEXT NOT NULL,
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS auth_codes_expires_idx ON auth_codes (expires_at);

-- 邮箱验证码（注册 / 重置密码）：每个邮箱 + 用途只保留最新一条，只存 SHA-256；
-- 10 分钟有效、用一次即作废（used_at）、最多试 5 次（attempts）；created_at 兼作 60 秒重发冷却的依据。
CREATE TABLE IF NOT EXISTS email_codes (
    email       TEXT NOT NULL,
    purpose     TEXT NOT NULL,
    code_hash   TEXT NOT NULL,
    ip          TEXT NOT NULL DEFAULT '',
    attempts    INTEGER NOT NULL DEFAULT 0,
    expires_at  TIMESTAMPTZ NOT NULL,
    used_at     TIMESTAMPTZ,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (email, purpose)
);
CREATE INDEX IF NOT EXISTS email_codes_expires_idx ON email_codes (expires_at);

-- 套餐额度：explain 按次数，talk 按秒；period 决定额度的重置周期。
CREATE TABLE IF NOT EXISTS plans (
    tier        TEXT NOT NULL,
    kind        TEXT NOT NULL,
    period      TEXT NOT NULL,
    limit_value INTEGER NOT NULL,
    PRIMARY KEY (tier, kind)
);

-- 每个用户每种额度的本期已用量；周期切换时由服务端惰性重置。
CREATE TABLE IF NOT EXISTS quotas (
    user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind       TEXT NOT NULL,
    period_key TEXT NOT NULL,
    used       INTEGER NOT NULL DEFAULT 0,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, kind)
);

-- 时长预租约：业务节点每次续租增加 reserved_seconds，关闭时按实际用时结算退回。
CREATE TABLE IF NOT EXISTS leases (
    session_id       TEXT PRIMARY KEY,
    user_id          TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind             TEXT NOT NULL,
    node             TEXT NOT NULL DEFAULT '',
    period_key       TEXT NOT NULL,
    reserved_seconds INTEGER NOT NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_beat_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at       TIMESTAMPTZ NOT NULL,
    last_request_id  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS leases_expires_idx ON leases (expires_at);
CREATE INDEX IF NOT EXISTS leases_user_idx ON leases (user_id);

-- 用量流水，只追加，供后台统计。
CREATE TABLE IF NOT EXISTS usage_events (
    id         BIGSERIAL PRIMARY KEY,
    user_id    TEXT NOT NULL,
    kind       TEXT NOT NULL,
    seconds    INTEGER NOT NULL DEFAULT 0,
    count      INTEGER NOT NULL DEFAULT 0,
    node       TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS usage_events_user_idx ON usage_events (user_id, created_at);

-- 后台操作流水，只追加：后台页面与命令行的每一次写操作（VIP / 封禁 / 重置密码 / 调额度 / 改套餐）各记一行。
-- admin_id 是管理员用户 id，命令行操作固定为 'cli'；target_user_id 不设外键，用户被删后流水仍保留。
CREATE TABLE IF NOT EXISTS admin_audit (
    id             BIGSERIAL PRIMARY KEY,
    admin_id       TEXT NOT NULL,
    action         TEXT NOT NULL,
    target_user_id TEXT NOT NULL DEFAULT '',
    detail         JSONB NOT NULL DEFAULT '{}',
    ip             TEXT NOT NULL DEFAULT '',
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit (created_at);

INSERT INTO plans (tier, kind, period, limit_value) VALUES
    ('free', 'explain', 'day', 10),
    ('free', 'talk', 'day', 600),
    ('vip', 'explain', 'day', 200),
    ('vip', 'talk', 'month', 18000)
ON CONFLICT (tier, kind) DO NOTHING;
