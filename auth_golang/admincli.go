package main

// 后台命令行：docker compose exec auth /app/voxelyre-auth admin <子命令> [参数]
//
// 只连数据库、不监听端口、不需要 JWT 密钥；与后台页面共用同一套写操作函数、密码哈希与 admin_audit 流水
// （admin_id 固定为 cli）。所有针对单个用户的子命令都用 --email 定位用户（大小写不敏感）。

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/jackc/pgx/v5"
)

const cliAdminID = "cli"

const cliUsage = `用法：voxelyre-auth admin <子命令> [参数]

  list                                                 列出全部用户（含身份、状态、本期额度）
  vip --email X [--days N | --expires-at RFC3339 | --clear]   设置 / 取消 VIP
  ban --email X [--reason 文本]                         封禁（同时吊销其所有会话）
  unban --email X                                       解封
  reset-password --email X [--password P]               重置密码；不传 --password 则随机生成并只打印一次
  set-quota --email X --kind explain|talk --used N      把本期已用量设为 N（0 = 清零）

`

// cliCommand 一个子命令的实现；args 是去掉子命令名之后的参数。
type cliCommand func(ctx context.Context, s *server, args []string) error

func runAdminCLI(args []string) int {
	if len(args) == 0 {
		fmt.Fprint(os.Stderr, cliUsage)
		return 2
	}
	var run cliCommand
	switch args[0] {
	case "list":
		run = cliList
	case "vip":
		run = cliVIP
	case "ban":
		run = cliBan(true)
	case "unban":
		run = cliBan(false)
	case "reset-password":
		run = cliResetPassword
	case "set-quota":
		run = cliSetQuota
	case "help", "-h", "--help":
		fmt.Print(cliUsage)
		return 0
	default:
		fmt.Fprintf(os.Stderr, "未知子命令 %q\n\n%s", args[0], cliUsage)
		return 2
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	defer stop()
	s, err := cliServer(ctx)
	if err != nil {
		fmt.Fprintf(os.Stderr, "连接数据库失败: %v\n", err)
		return 1
	}
	defer s.pool.Close()
	if err := run(ctx, s, args[1:]); err != nil {
		fmt.Fprintf(os.Stderr, "错误: %v\n", err)
		return 1
	}
	return 0
}

// cliServer 只连数据库；JWT 密钥、节点密钥、邮件等配置一概不需要。
func cliServer(ctx context.Context) (*server, error) {
	loadDotEnv(".env")
	location, err := time.LoadLocation(getenv("AUTH_TIMEZONE", "Asia/Shanghai"))
	if err != nil {
		return nil, fmt.Errorf("AUTH_TIMEZONE 无效: %w", err)
	}
	pool, err := openPool(ctx)
	if err != nil {
		return nil, err
	}
	return &server{cfg: config{location: location}, pool: pool, hashes: make(chan struct{}, 4)}, nil
}

// parseFlags 解析子命令参数：-h 只打印用法并视为成功，多余的位置参数视为错误。
func parseFlags(fs *flag.FlagSet, args []string) error {
	fs.SetOutput(os.Stderr)
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			return errHelp
		}
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("多余的参数: %s", strings.Join(fs.Args(), " "))
	}
	return nil
}

var errHelp = errors.New("help requested")

// cliTarget 按 --email 定位用户（邮箱大小写不敏感）。
func (s *server) cliTarget(ctx context.Context, email string) (*user, error) {
	email = strings.ToLower(strings.TrimSpace(email))
	if email == "" {
		return nil, errors.New("必须用 --email 指定用户")
	}
	u, err := scanUser(s.pool.QueryRow(ctx, "SELECT "+userColumns+" FROM users WHERE email = $1", email))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("用户不存在: %s", email)
		}
		return nil, err
	}
	return u, nil
}

// runFlags 组合 parseFlags 与「-h 时什么都不做」的约定，省掉每个子命令里的重复判断。
func runFlags(fs *flag.FlagSet, args []string, run func() error) error {
	if err := parseFlags(fs, args); err != nil {
		if errors.Is(err, errHelp) {
			return nil
		}
		return err
	}
	return run()
}

func cliList(ctx context.Context, s *server, _ []string) error {
	rows, err := s.pool.Query(ctx, "SELECT "+userColumns+" FROM users ORDER BY created_at DESC")
	if err != nil {
		return err
	}
	users := []*user{}
	for rows.Next() {
		u, err := scanUser(rows)
		if err != nil {
			rows.Close()
			return err
		}
		users = append(users, u)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	quotas, err := s.quotasForUsers(ctx, users)
	if err != nil {
		return err
	}
	w := tabwriter.NewWriter(os.Stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(w, "ID\t邮箱\t角色\t身份\tVIP到期\t状态\t场景解析(本期)\tAI对话(本期)")
	for _, u := range users {
		vip := "-"
		if u.vipExpiresAt != nil {
			vip = u.vipExpiresAt.In(s.cfg.location).Format("2006-01-02 15:04")
		}
		status := "正常"
		if u.banned {
			status = "已封禁"
		}
		q := quotas[u.id]
		fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", u.id, u.email, u.role, u.tier(), vip, status, cliQuota(q["explain"]), cliQuota(q["talk"]))
	}
	return w.Flush()
}

func cliQuota(q quotaView) string {
	if q.Limit <= 0 {
		return "-"
	}
	return fmt.Sprintf("%d/%d", q.Used, q.Limit)
}

func cliVIP(ctx context.Context, s *server, args []string) error {
	fs := flag.NewFlagSet("vip", flag.ContinueOnError)
	email := fs.String("email", "", "用户邮箱")
	days := fs.Int("days", 0, "从现在起延长 N 天")
	expiresAt := fs.String("expires-at", "", "到期时间（RFC3339，例如 2026-12-31T23:59:59+08:00）")
	clear := fs.Bool("clear", false, "取消 VIP")
	return runFlags(fs, args, func() error {
		target, err := s.cliTarget(ctx, *email)
		if err != nil {
			return err
		}
		var expires *time.Time
		switch {
		case *clear:
		case *days > 0:
			value := time.Now().AddDate(0, 0, *days)
			expires = &value
		case *expiresAt != "":
			value, err := time.Parse(time.RFC3339, *expiresAt)
			if err != nil {
				return errors.New("--expires-at 必须是 RFC3339 时间，例如 2026-12-31T23:59:59+08:00")
			}
			expires = &value
		default:
			return errors.New("需要 --days N、--expires-at 或 --clear 之一")
		}
		if err := s.setVIP(ctx, target, expires); err != nil {
			return err
		}
		s.recordAudit(ctx, cliAdminID, "vip", target.id, "", map[string]any{"expiresAt": rfc3339OrNil(expires)})
		_, _ = fmt.Fprintf(os.Stdout, "ok %s VIP到期=%v\n", target.email, rfc3339OrNil(expires))
		return nil
	})
}

func cliBan(banned bool) cliCommand {
	name := "ban"
	if !banned {
		name = "unban"
	}
	return func(ctx context.Context, s *server, args []string) error {
		fs := flag.NewFlagSet(name, flag.ContinueOnError)
		email := fs.String("email", "", "用户邮箱")
		reason := fs.String("reason", "", "封禁原因（最多 200 字）")
		return runFlags(fs, args, func() error {
			target, err := s.cliTarget(ctx, *email)
			if err != nil {
				return err
			}
			why := truncate(strings.TrimSpace(*reason), 200)
			if err := s.setBan(ctx, target, banned, why); err != nil {
				return err
			}
			s.recordAudit(ctx, cliAdminID, "ban", target.id, "", map[string]any{"banned": banned, "reason": why})
			if banned {
				_, _ = fmt.Fprintf(os.Stdout, "ok %s 已封禁（原因：%s），其所有会话已下线\n", target.email, why)
			} else {
				_, _ = fmt.Fprintf(os.Stdout, "ok %s 已解封\n", target.email)
			}
			return nil
		})
	}
}

func cliResetPassword(ctx context.Context, s *server, args []string) error {
	fs := flag.NewFlagSet("reset-password", flag.ContinueOnError)
	email := fs.String("email", "", "用户邮箱")
	password := fs.String("password", "", "新密码（8-128 位）；不填则随机生成并只打印一次")
	return runFlags(fs, args, func() error {
		target, err := s.cliTarget(ctx, *email)
		if err != nil {
			return err
		}
		pwd, generated := *password, false
		if pwd == "" {
			pwd, generated = randomToken(15), true
		}
		if len(pwd) < 8 || len(pwd) > 128 {
			return errors.New("密码长度需在 8 到 128 位之间")
		}
		if err := s.resetPassword(ctx, target, pwd); err != nil {
			return err
		}
		s.recordAudit(ctx, cliAdminID, "password", target.id, "", nil)
		if generated {
			_, _ = fmt.Fprintf(os.Stdout, "ok %s 新密码（只显示这一次）: %s\n", target.email, pwd)
		} else {
			_, _ = fmt.Fprintf(os.Stdout, "ok %s 密码已重置，该用户所有会话已下线\n", target.email)
		}
		return nil
	})
}

func cliSetQuota(ctx context.Context, s *server, args []string) error {
	fs := flag.NewFlagSet("set-quota", flag.ContinueOnError)
	email := fs.String("email", "", "用户邮箱")
	kind := fs.String("kind", "", "explain（场景解析，按次）或 talk（AI 实时对话，按秒）")
	used := fs.Int("used", -1, "本期已用量（绝对值；0 = 清零）")
	return runFlags(fs, args, func() error {
		target, err := s.cliTarget(ctx, *email)
		if err != nil {
			return err
		}
		if *kind != "explain" && *kind != "talk" {
			return errors.New("--kind 必须是 explain 或 talk")
		}
		if *used < 0 || *used > 1_000_000_000 {
			return errors.New("--used 必须是 0 到 1000000000 之间的整数")
		}
		if err := s.setQuota(ctx, target, *kind, *used); err != nil {
			return err
		}
		s.recordAudit(ctx, cliAdminID, "quota", target.id, "", map[string]any{"kind": *kind, "used": *used})
		_, _ = fmt.Fprintf(os.Stdout, "ok %s %s 本期已用量设为 %d\n", target.email, cliKindName(*kind), *used)
		return nil
	})
}

func cliKindName(kind string) string {
	if kind == "talk" {
		return "AI 实时对话"
	}
	return "场景解析"
}
