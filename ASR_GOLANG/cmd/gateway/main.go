// ASR 网关服务壳。
//
// 当前仅提供 /health 健康检查；ASR 功能与模型请求接口为后续扩展点，部署侧路由
// 经 nginx /asr/ 与 frp asr 隧道接入本服务（docker-compose 入口仍是 cmd/gateway，
// 构建/运行方式不变）。
//
// 保留的能力：HTTP 服务生命周期（信号驱动的优雅退出）、config.yaml/环境变量
// 配置加载、stdout + 文件双路日志。原 /ws 字幕识别 WebSocket 全链路（会话管理、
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

	"gopkg.in/yaml.v3"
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

type yamlConfig struct {
	Gateway struct {
		Addr string `yaml:"addr"`
	} `yaml:"gateway"`
	Logging struct {
		File string `yaml:"file"`
	} `yaml:"logging"`
}

func main() {
	if err := loadYAMLConfig(); err != nil {
		log.Fatalf("[ASR_CONFIG] load failed: %v", err)
	}
	closeLogs, err := setupLogging()
	if err != nil {
		log.Fatalf("[ASR_CONFIG] log setup failed: %v", err)
	}
	defer closeLogs()
	log.Printf("[ASR_CONFIG] loaded config=%s log=%s", configFilePath(), getenv("ASR_LOG_FILE", filepath.Join("logs", "asr-golang.log")))

	listen := getenv("ASR_GOLANG_ADDR", "127.0.0.1:8765")
	server := &http.Server{Addr: listen, Handler: newMux(), ReadHeaderTimeout: 10 * time.Second}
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

// newMux 返回服务的全部路由；当前仅 /health（供 docker-compose healthcheck 与
// nginx 探活），后续 ASR/模型请求接口在此登记。
func newMux() *http.ServeMux {
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	})
	return mux
}

func getenv(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

// loadYAMLConfig 读取 config.yaml（路径可用 ASR_CONFIG_FILE 覆盖，默认工作目录
// 下的 config.yaml），文件不存在视为无配置。已下线 ASR 功能的字段不再解析。
func loadYAMLConfig() error {
	path := configFilePath()
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	var cfg yamlConfig
	if err := yaml.Unmarshal(data, &cfg); err != nil {
		return err
	}
	setEnvIfMissing("ASR_GOLANG_ADDR", cfg.Gateway.Addr)
	setEnvIfMissing("ASR_LOG_FILE", cfg.Logging.File)
	return nil
}

func configFilePath() string {
	path := strings.TrimSpace(os.Getenv("ASR_CONFIG_FILE"))
	if path == "" {
		return "config.yaml"
	}
	return path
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

func setEnvIfMissing(key, value string) {
	if strings.TrimSpace(value) == "" || strings.TrimSpace(os.Getenv(key)) != "" {
		return
	}
	_ = os.Setenv(key, value)
}
