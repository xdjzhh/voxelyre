package main

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// /health 必须返回 200 与 {"ok":true}，供 docker-compose healthcheck 与 nginx 探活。
func TestHealthEndpoint(t *testing.T) {
	server := httptest.NewServer(newMux())
	defer server.Close()

	resp, err := http.Get(server.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health = %d, want 200", resp.StatusCode)
	}
	if !strings.Contains(string(body), `"ok":true`) {
		t.Fatalf("GET /health body = %s, want {\"ok\":true}", body)
	}
}

// 服务启动/退出：监听、响应请求、Shutdown 后 Serve 返回 ErrServerClosed，
// 与 main 的优雅退出路径保持一致。
func TestServerLifecycle(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{Handler: newMux(), ReadHeaderTimeout: 10 * time.Second}
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.Serve(listener)
	}()

	resp, err := http.Get("http://" + listener.Addr().String() + "/health")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /health = %d, want 200", resp.StatusCode)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := server.Shutdown(ctx); err != nil {
		t.Fatalf("shutdown: %v", err)
	}
	if err := <-serverErr; !errors.Is(err, http.ErrServerClosed) {
		t.Fatalf("serve after shutdown = %v, want http.ErrServerClosed", err)
	}
}

// config.yaml 中 gateway.addr / logging.file 在环境变量缺失时作为默认值生效。
func TestLoadYAMLConfig(t *testing.T) {
	path := filepath.Join(t.TempDir(), "config.yaml")
	content := "gateway:\n  addr: 127.0.0.1:18765\nlogging:\n  file: logs/test-shell.log\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ASR_CONFIG_FILE", path)
	t.Setenv("ASR_GOLANG_ADDR", "")
	t.Setenv("ASR_LOG_FILE", "")
	if err := loadYAMLConfig(); err != nil {
		t.Fatal(err)
	}
	if got := os.Getenv("ASR_GOLANG_ADDR"); got != "127.0.0.1:18765" {
		t.Fatalf("ASR_GOLANG_ADDR = %q, want 127.0.0.1:18765", got)
	}
	if got := os.Getenv("ASR_LOG_FILE"); got != "logs/test-shell.log" {
		t.Fatalf("ASR_LOG_FILE = %q, want logs/test-shell.log", got)
	}
}

// 配置文件不存在时不报错（环境变量兜底）。
func TestLoadYAMLConfigMissingFile(t *testing.T) {
	t.Setenv("ASR_CONFIG_FILE", filepath.Join(t.TempDir(), "absent.yaml"))
	if err := loadYAMLConfig(); err != nil {
		t.Fatalf("missing config should be ignored: %v", err)
	}
}
