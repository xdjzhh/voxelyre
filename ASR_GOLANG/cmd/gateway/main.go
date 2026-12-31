// ASR 网关服务壳。
//
// 提供 /health 健康检查，以及语言包本地分发（/packs、/packs/install）：把
// packs/tinyasr 目录中的 .tzf.gz 安装到扩展目录，供 TinyASR 按需开通语言。
// 部署侧路由经 nginx /asr/ 与 frp asr 隧道接入本服务（docker-compose 入口仍是
// cmd/gateway，构建/运行方式不变）。Docker 部署时语言包源目录随镜像（/packs-src），
// 安装目标目录为挂载卷。
//
// 保留的能力：HTTP 服务生命周期（信号驱动的优雅退出）、环境变量配置加载、
// stdout + 文件双路日志。原 /ws 字幕识别 WebSocket 全链路（会话管理、
// 模型车道、PCM 流、字幕事件、心跳保活）与 /asr/stop 已下线；Gateway <-> ASR
// worker 的 framed TCP 帧协议保留在 internal/wire，作为后续接入的协议基座。
package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"asr-golang/internal/packs"
)

// synchronizedWriter 串行化并发写，避免 stdout + 日志文件多路输出时内容交错。
type synchronizedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (w *synchronizedWriter) Write(data []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.w.Write(data)
}

func main() {
	closeLogs, err := setupLogging()
	if err != nil {
		log.Fatalf("[ASR_CONFIG] log setup failed: %v", err)
	}
	defer closeLogs()
	log.Printf("[ASR_CONFIG] log=%s", getenv("ASR_LOG_FILE", filepath.Join("logs", "asr-golang.log")))

	listen := getenv("ASR_GOLANG_ADDR", "127.0.0.1:8765")
	mux, err := newMux()
	if err != nil {
		log.Fatalf("[ASR_GOLANG] mux setup failed: %v", err)
	}
	server := &http.Server{Addr: listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	log.Printf("[ASR_GOLANG] listen=%s", listen)
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.ListenAndServe()
	}()
	// 优雅退出：收到 SIGINT/SIGTERM 后等待在途请求结束（上限 5 秒）再退出。
	signalCh := make(chan os.Signal, 1)
	signal.Notify(signalCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signalCh)
	select {
	case err := <-serverErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatal(err)
		}
	case sig := <-signalCh:
		log.Printf("[ASR_GOLANG] shutting down signal=%s", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = server.Shutdown(ctx)
		cancel()
	}
}

// newMux 返回服务的全部路由：/health（探活）、/packs 与 /packs/install（语言包
// 本地分发：列出仓库内语言包 / 安装到扩展目录）。语言包目录未配置或不可用时
// 仅告警并跳过 /packs 路由，/health 等基础能力不受影响。
func newMux() (*http.ServeMux, error) {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	packSvc, err := packs.New(getenv("ASR_PACKS_SOURCE_DIR", ""), getenv("ASR_PACKS_DEST_DIR", ""))
	if err != nil {
		log.Printf("[ASR_GOLANG] packs disabled: %v", err)
		return mux, nil
	}
	packSvc.Register(mux, log.Printf)
	return mux, nil
}

func getenv(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

// setupLogging 把标准日志同时写到 stdout 与 ASR_LOG_FILE（默认 logs/asr-golang.log），
// 返回关闭日志文件的清理函数。
func setupLogging() (func(), error) {
	path := getenv("ASR_LOG_FILE", filepath.Join("logs", "asr-golang.log"))
	if !filepath.IsAbs(path) {
		path = filepath.Join(".", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return func() {}, err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		return func() {}, err
	}
	log.SetOutput(&synchronizedWriter{w: io.MultiWriter(os.Stdout, file)})
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	return func() { _ = file.Close() }, nil
}
