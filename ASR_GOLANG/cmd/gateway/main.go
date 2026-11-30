package main

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"hash/crc32"
	"io"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"asr-golang/internal/wire"
	"github.com/gorilla/websocket"
	"gopkg.in/yaml.v3"
)

const (
	targetSampleRate = 16000
	maxAudioBytes    = 512 * 1024
)

var processLogWriter io.Writer = os.Stdout
var traceLogger = log.New(io.Discard, "", log.LstdFlags|log.Lmicroseconds)
var resultLogEnabled = true
var audioLogEnabled = false
var timingLogEnabled = false

type synchronizedWriter struct {
	mu sync.Mutex
	w  io.Writer
}

func (w *synchronizedWriter) Write(data []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.w.Write(data)
}

var upgrader = websocket.Upgrader{
	ReadBufferSize:  64 * 1024,
	WriteBufferSize: 64 * 1024,
	CheckOrigin: func(r *http.Request) bool {
		// Authentication is intentionally deferred. Restrict this in the auth
		// middleware when the authentication service is introduced.
		return true
	},
}

// workerSpec 描述一个 worker 的启动与调度参数；specs 列表顺序即调度优先级。
type workerSpec struct {
	Address    string
	Provider   string
	NumThreads int
	MaxStreams int
}

type workerClient struct {
	addr       string
	provider   string
	maxStreams int
	conn       net.Conn
	mu         sync.Mutex
	state      atomic.Bool
	active     atomic.Int64
	onFrame    func(w *workerClient, frame wire.Frame)
}

func (w *workerClient) tryAcquire() bool {
	for {
		active := w.active.Load()
		if w.maxStreams > 0 && active >= int64(w.maxStreams) {
			return false
		}
		if w.active.CompareAndSwap(active, active+1) {
			return true
		}
	}
}

func newWorkerClient(spec workerSpec, onFrame func(*workerClient, wire.Frame)) *workerClient {
	return &workerClient{addr: spec.Address, provider: spec.Provider, maxStreams: spec.MaxStreams, onFrame: onFrame}
}

func (w *workerClient) connect() error {
	conn, err := net.DialTimeout("tcp", w.addr, 3*time.Second)
	if err != nil {
		return err
	}
	w.mu.Lock()
	w.conn = conn
	w.mu.Unlock()
	w.state.Store(true)
	if err := w.send(wire.KindHello, "", []byte(`{"protocol":1,"role":"gateway"}`)); err != nil {
		w.state.Store(false)
		_ = conn.Close()
		return err
	}
	go w.readLoop(conn)
	return nil
}

func (w *workerClient) start() {
	go func() {
		for {
			if !w.state.Load() {
				if err := w.connect(); err != nil {
					log.Printf("[ASR_WORKER] connect failed addr=%s err=%v", w.addr, err)
				} else {
					log.Printf("[ASR_WORKER] connected addr=%s", w.addr)
				}
			}
			time.Sleep(2 * time.Second)
		}
	}()
}

func (w *workerClient) readLoop(conn net.Conn) {
	for {
		frame, err := wire.ReadFrame(conn)
		if err != nil {
			w.state.Store(false)
			w.mu.Lock()
			if w.conn == conn {
				w.conn = nil
			}
			w.mu.Unlock()
			_ = conn.Close()
			log.Printf("[ASR_WORKER] disconnected addr=%s err=%v", w.addr, err)
			return
		}
		if w.onFrame != nil {
			w.onFrame(w, frame)
		}
	}
}

func (w *workerClient) send(kind byte, sessionID string, payload []byte) error {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.conn == nil || !w.state.Load() {
		return fmt.Errorf("worker %s is not connected", w.addr)
	}
	return wire.WriteFrame(w.conn, wire.Frame{Kind: kind, SessionID: sessionID, Payload: payload})
}

func (w *workerClient) close() {
	w.mu.Lock()
	if w.conn != nil {
		_ = w.conn.Close()
		w.conn = nil
	}
	w.mu.Unlock()
	w.state.Store(false)
}

type workerPool struct {
	workers  []*workerClient
	sessions sync.Map // session id -> *session
}

type workerSupervisor struct {
	children []*exec.Cmd
}

func startWorkerProcesses(specs []workerSpec) *workerSupervisor {
	supervisor := &workerSupervisor{}
	if getenv("ASR_AUTO_START_WORKERS", "1") == "0" {
		return supervisor
	}
	binaryPath := strings.TrimSpace(os.Getenv("ASR_WORKER_BINARY"))
	if binaryPath == "" {
		binaryPath = filepath.Join("workers", "cpp", "bin", "sherpa_worker.exe")
		if _, err := os.Stat(binaryPath); err != nil {
			binaryPath = filepath.Join("workers", "cpp", "bin", "sherpa_worker")
		}
	}
	if !filepath.IsAbs(binaryPath) {
		if absolute, err := filepath.Abs(binaryPath); err == nil {
			binaryPath = absolute
		}
	}
	if _, err := os.Stat(binaryPath); err != nil {
		log.Printf("[ASR_WORKER] auto-start enabled but binary not found: %s; expecting external workers", binaryPath)
		return supervisor
	}

	for _, spec := range specs {
		host, port, err := net.SplitHostPort(spec.Address)
		if err != nil || !isLocalWorkerHost(host) {
			log.Printf("[ASR_WORKER] skip auto-start for non-local endpoint: %s", spec.Address)
			continue
		}
		cmd := exec.Command(binaryPath, port)
		cmd.Dir = filepath.Dir(binaryPath)
		// 每个 worker 可以有独立的 provider / 推理线程数（例如 GPU worker + CPU 兜底混布）。
		env := os.Environ()
		if strings.TrimSpace(spec.Provider) != "" {
			env = append(env, "ASR_PROVIDER="+spec.Provider)
		}
		if spec.NumThreads > 0 {
			env = append(env, "ASR_NUM_THREADS="+strconv.Itoa(spec.NumThreads))
		}
		cmd.Env = env
		cmd.Stdout = processLogWriter
		cmd.Stderr = processLogWriter
		if err := cmd.Start(); err != nil {
			log.Printf("[ASR_WORKER] auto-start failed addr=%s err=%v", spec.Address, err)
			continue
		}
		supervisor.children = append(supervisor.children, cmd)
		log.Printf("[ASR_WORKER] auto-started pid=%d addr=%s provider=%s threads=%d binary=%s", cmd.Process.Pid, spec.Address, spec.Provider, spec.NumThreads, binaryPath)
	}
	return supervisor
}

func isLocalWorkerHost(host string) bool {
	host = strings.Trim(host, "[]")
	return host == "127.0.0.1" || host == "localhost" || host == "::1"
}

func (s *workerSupervisor) stop() {
	for _, child := range s.children {
		if child.Process == nil {
			continue
		}
		if err := child.Process.Kill(); err != nil {
			log.Printf("[ASR_WORKER] stop child pid=%d err=%v", child.Process.Pid, err)
		}
		_, _ = child.Process.Wait()
		log.Printf("[ASR_WORKER] stopped child pid=%d", child.Process.Pid)
	}
}

func newWorkerPool(specs []workerSpec) *workerPool {
	p := &workerPool{}
	for _, spec := range specs {
		if strings.TrimSpace(spec.Address) == "" {
			continue
		}
		p.workers = append(p.workers, newWorkerClient(spec, p.dispatch))
	}
	return p
}

func (p *workerPool) start() {
	for _, w := range p.workers {
		w.start()
	}
}

func (p *workerPool) dispatch(w *workerClient, frame wire.Frame) {
	value, ok := p.sessions.Load(frame.SessionID)
	if !ok {
		return
	}
	s := value.(*session)
	s.handleWorkerFrame(w, frame)
}

// pickWorker 分层轮询：worker 按配置顺序分 provider 层（相同 provider 连续为层，
// 层序即优先级），层内选剩余流数最多的 worker（平局取先者，形成轮转效果），
// 当前层全部满载或断开才溢出到下一层——GPU 层内轮转摊薄单 worker 排队深度，
// CPU 层仍为兜底。注意配置需保持同 provider 连续（如 cuda,cuda,cpu,cpu）。
func (p *workerPool) pickWorker() *workerClient {
	var best *workerClient
	var tier string
	for _, w := range p.workers {
		if !w.state.Load() || (w.maxStreams > 0 && w.active.Load() >= int64(w.maxStreams)) {
			continue
		}
		if best == nil {
			best, tier = w, w.provider
			continue
		}
		if w.provider != tier {
			break // 前一层已有候选，不跨层
		}
		if workerAvailable(w) > workerAvailable(best) {
			best = w
		}
	}
	return best
}

// workerAvailable 返回 worker 的剩余流数；maxStreams<=0 视为无上限（返回大数）。
func workerAvailable(w *workerClient) int64 {
	if w.maxStreams <= 0 {
		return 1 << 30
	}
	return int64(w.maxStreams) - w.active.Load()
}

func (p *workerPool) bind(id string, s *session) (*workerClient, error) {
	// 高层 worker 尚在连接（如 CUDA 模型加载比 CPU 慢）时，最多等 tierGrace
	// 再降层，避免会话在启动空档里永久落在 CPU 层。
	const tierGrace = 4 * time.Second
	deadline := time.Now().Add(tierGrace)
	for attempt := 0; attempt <= len(p.workers); attempt++ {
		selected := p.pickWorker()
		if selected == nil {
			break
		}
		if p.higherTierPending(selected) && time.Now().Before(deadline) {
			time.Sleep(100 * time.Millisecond)
			attempt-- // 等待重试不消耗尝试次数
			continue
		}
		if !selected.tryAcquire() {
			continue
		}
		p.sessions.Store(id, s)
		s.workerMu.Lock()
		s.worker = selected
		s.workerMu.Unlock()
		log.Printf("[ASR_BIND] session=%s worker=%s provider=%s active=%d maxStreams=%d", id, selected.addr, selected.provider, selected.active.Load(), selected.maxStreams)
		return selected, nil
	}
	return nil, errors.New("no ASR worker is available (all workers at capacity or disconnected)")
}

// higherTierPending 判断所选 worker 之前（更高层）是否还有未连接的 worker。
// 用于 bind 时短暂等待高层就绪（GPU 层连接慢于 CPU 层），避免会话抢先降层。
func (p *workerPool) higherTierPending(selected *workerClient) bool {
	for _, w := range p.workers {
		if w == selected {
			break
		}
		if !w.state.Load() {
			return true
		}
	}
	return false
}

func (p *workerPool) unbind(id string, w *workerClient) {
	p.sessions.Delete(id)
	if w != nil {
		p.releaseActive(id, w)
	}
}

func (p *workerPool) releaseActive(id string, w *workerClient) {
	active := w.active.Add(-1)
	if active < 0 {
		w.active.Store(0)
		active = 0
	}
	log.Printf("[ASR_UNBIND] session=%s worker=%s active=%d", id, w.addr, active)
}

// lane 是一路可选的后端。会话在 session.start 时按 lanes 的顺序绑定第一条有余量的车道，
// 直到结束都不跨车道，所以车道之间不会串字幕。外部模型接入时实现同一接口并登记即可。
type lane interface {
	name() string
	// bind 获取容量并建立数据通路；返回的函数在会话结束时释放容量。
	bind(s *session) (func(), error)
	// start 发出本次识别的启动请求。
	start(s *session, control map[string]any, payload []byte) error
	// stop 结束本次识别。
	stop(s *session, reason string)
	// control 处理浏览器发来的控制消息。
	control(s *session, typ string, control map[string]any)
	// audio 转发一帧 PCM。
	audio(s *session, data []byte, meta audioMeta) error
	health() []map[string]any
	// usage 返回车道当前占用的流数与上限；上限 < 0 表示不限。
	usage() (active int64, max int)
}

// errQueueFull 表示全部车道的会话数都已达到上限；此时不排队，直接拒绝连接。
var errQueueFull = errors.New("ASR queue is full")

// lanesUsage 汇总所有车道的占用与上限；任一车道不限流时上限返回 -1。
func lanesUsage() (active int64, max int64) {
	for _, ln := range lanes {
		a, m := ln.usage()
		active += a
		if m < 0 {
			return active, -1
		}
		max += int64(m)
	}
	return active, max
}

func (l *workerLane) usage() (active int64, max int) {
	unlimited := false
	for _, w := range l.pool.workers {
		active += w.active.Load()
		if w.maxStreams <= 0 {
			unlimited = true
		} else {
			max += w.maxStreams
		}
	}
	if unlimited {
		return active, -1
	}
	return active, max
}

// lanes 是 ASR_LANES 里的全部车道，按优先级排列。
var lanes []lane

// workerLane 是 C++ worker 池：流式模型，加载了离线模型时还带 two-pass 第二遍。
type workerLane struct{ pool *workerPool }

func (l *workerLane) name() string { return "workers" }

func (l *workerLane) bind(s *session) (func(), error) {
	if _, err := l.pool.bind(s.id, s); err != nil {
		return nil, err
	}
	return func() { l.pool.unbind(s.id, s.currentWorker()) }, nil
}

func (l *workerLane) start(s *session, _ map[string]any, payload []byte) error {
	w := s.currentWorker()
	if w == nil {
		return errors.New("session is not bound to a worker")
	}
	return w.send(wire.KindStart, s.id, payload)
}

func (l *workerLane) stop(s *session, reason string) {
	if w := s.currentWorker(); w != nil {
		if err := w.send(wire.KindStop, s.id, []byte(reason)); err != nil {
			s.releaseWorker(w)
		}
	}
}

func (l *workerLane) control(s *session, typ string, _ map[string]any) {
	if typ != "session.config" && typ != "audio.config" {
		return
	}
	payload, _ := json.Marshal(map[string]any{"sampleRate": s.sampleRate})
	if w := s.currentWorker(); w != nil {
		_ = w.send(wire.KindConfig, s.id, payload)
	}
}

func (l *workerLane) audio(s *session, data []byte, meta audioMeta) error {
	return s.currentWorker().send(wire.KindAudio, s.id, packAudio(meta, data))
}

func (l *workerLane) health() []map[string]any { return l.pool.health() }

func (p *workerPool) health() []map[string]any {
	out := make([]map[string]any, 0, len(p.workers))
	for _, w := range p.workers {
		out = append(out, map[string]any{
			"address":    w.addr,
			"provider":   w.provider,
			"connected":  w.state.Load(),
			"sessions":   w.active.Load(),
			"maxStreams": w.maxStreams,
			"available":  availableStreams(w.active.Load(), w.maxStreams),
		})
	}
	return out
}

func availableStreams(active int64, maxStreams int) int64 {
	if maxStreams <= 0 {
		return -1
	}
	available := int64(maxStreams) - active
	if available < 0 {
		return 0
	}
	return available
}

func (p *workerPool) activeSessions() int {
	count := 0
	p.sessions.Range(func(_, _ any) bool {
		count++
		return true
	})
	return count
}

func (p *workerPool) close() {
	for _, w := range p.workers {
		w.close()
	}
}

type audioMeta struct {
	videoStart    float64
	videoEnd      float64
	captureWallMs float64
	valid         bool
}

type audioTimingPoint struct {
	audioSeconds  float64
	captureWallMs float64
}

// Audio payload: flags(uint8) + videoStart(float64 LE) + videoEnd(float64 LE) +
// captureWallMs(float64 LE) + raw PCM16. The worker owns resampling/inference.
func packAudio(meta audioMeta, pcm []byte) []byte {
	payload := make([]byte, 25+len(pcm))
	if meta.valid {
		payload[0] = 1
	}
	binary.LittleEndian.PutUint64(payload[1:9], mathFloat64bits(meta.videoStart))
	binary.LittleEndian.PutUint64(payload[9:17], mathFloat64bits(meta.videoEnd))
	binary.LittleEndian.PutUint64(payload[17:25], mathFloat64bits(meta.captureWallMs))
	copy(payload[25:], pcm)
	return payload
}

// The representation is the IEEE-754 binary64 format used by the C++ worker.
func mathFloat64bits(value float64) uint64 {
	return math.Float64bits(value)
}

type session struct {
	id     string
	conn   *websocket.Conn
	pool   *workerPool
	worker *workerClient

	sendMu   sync.Mutex
	workerMu sync.RWMutex
	// 当前绑定的车道；releaseLane 为 nil 表示未绑定。lane 的读取都在 laneMu 下进行。
	laneMu        sync.RWMutex
	lane          lane
	releaseLane   func()
	stateMu       sync.Mutex
	started       bool
	ready         bool
	closed        bool
	model         string
	sampleRate    int
	pendingMeta   audioMeta
	diagMu        sync.Mutex
	audioFrames   uint64
	audioBytes    uint64
	audioSeconds  float64
	firstAudioAt  time.Time
	lastAudioLog  time.Time
	resultCount   uint64
	partialCount  uint64
	finalCount    uint64
	audioTimeline []audioTimingPoint
}

func (s *session) sendJSON(payload map[string]any) error {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	return s.conn.WriteJSON(payload)
}

func (s *session) closeFromServer(reason string) {
	s.closeWithCode(websocket.CloseNormalClosure, reason)
}

func (s *session) closeWithCode(code int, reason string) {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	deadline := time.Now().Add(2 * time.Second)
	_ = s.conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason),
		deadline,
	)
}

func (s *session) currentWorker() *workerClient {
	s.workerMu.RLock()
	defer s.workerMu.RUnlock()
	return s.worker
}

func (s *session) releaseWorker(w *workerClient) {
	if w == nil {
		return
	}
	s.workerMu.Lock()
	if s.worker != w {
		s.workerMu.Unlock()
		return
	}
	s.worker = nil
	s.workerMu.Unlock()
	s.pool.releaseActive(s.id, w)
}

func (s *session) currentLane() lane {
	s.laneMu.RLock()
	defer s.laneMu.RUnlock()
	return s.lane
}

// bindLane 按优先级绑定第一条有余量的车道。
func (s *session) bindLane() error {
	var skipped []string
	for _, ln := range lanes {
		release, err := ln.bind(s)
		if err != nil {
			skipped = append(skipped, ln.name())
			if len(lanes) > 1 {
				log.Printf("[ASR_BIND] session=%s lane=%s unavailable: %v", s.id, ln.name(), err)
			}
			continue
		}
		s.laneMu.Lock()
		s.lane, s.releaseLane = ln, release
		s.laneMu.Unlock()
		return nil
	}
	if len(skipped) > 0 {
		// 只有全部车道都真正满载才算队列满；后端断连/不可达仍按“不可用”处理，
		// 保留连接让客户端走重连。
		if active, capacity := lanesUsage(); capacity >= 0 && active >= capacity {
			return fmt.Errorf("%w: active=%d capacity=%d (lanes: %s)", errQueueFull, active, capacity, strings.Join(skipped, ", "))
		}
		return fmt.Errorf("no ASR lane is available (unavailable: %s)", strings.Join(skipped, ", "))
	}
	return errors.New("no ASR lane is configured")
}

// dropLane 释放当前车道的容量。会话结束时调用。
func (s *session) dropLane() {
	s.laneMu.Lock()
	release := s.releaseLane
	s.lane, s.releaseLane = nil, nil
	s.laneMu.Unlock()
	if release != nil {
		release()
	}
}

func (s *session) sendState(state, detail string) {
	payload := map[string]any{"type": "asr.state", "state": state}
	if detail != "" {
		payload["detail"] = detail
	}
	_ = s.sendJSON(payload)
}

func (s *session) resetDiagnostics() {
	s.diagMu.Lock()
	defer s.diagMu.Unlock()
	s.audioFrames = 0
	s.audioBytes = 0
	s.audioSeconds = 0
	s.firstAudioAt = time.Time{}
	s.lastAudioLog = time.Time{}
	s.resultCount = 0
	s.partialCount = 0
	s.finalCount = 0
	s.audioTimeline = nil
}

func (s *session) noteAudio(workerAddr string, data []byte, sampleRate int, captureWallMs float64) {
	if !audioLogEnabled && !timingLogEnabled {
		return
	}
	now := time.Now()
	s.diagMu.Lock()
	if s.firstAudioAt.IsZero() {
		s.firstAudioAt = now
	}
	s.audioFrames++
	s.audioBytes += uint64(len(data))
	if sampleRate > 0 {
		s.audioSeconds += float64(len(data)/2) / float64(sampleRate)
	}
	if captureWallMs <= 0 {
		captureWallMs = float64(now.UnixMilli())
	}
	s.audioTimeline = append(s.audioTimeline, audioTimingPoint{
		audioSeconds:  s.audioSeconds,
		captureWallMs: captureWallMs,
	})
	if len(s.audioTimeline) > 1200 {
		s.audioTimeline = s.audioTimeline[len(s.audioTimeline)-1200:]
	}
	wallSeconds := now.Sub(s.firstAudioAt).Seconds()
	backlogSeconds := s.audioSeconds - wallSeconds
	if audioLogEnabled {
		captureLagMs := float64(now.UnixMilli()) - captureWallMs
		traceLogger.Printf("[ASR_AUDIO] session=%s worker=%s frame=%d bytes=%d crc32=%08x audio=%.2fs wall=%.2fs backlog=%.2fs captureWallMs=%.0f captureLagMs=%.0f", s.id, workerAddr, s.audioFrames, len(data), crc32.ChecksumIEEE(data), s.audioSeconds, wallSeconds, backlogSeconds, captureWallMs, captureLagMs)
	}
	s.lastAudioLog = now
	s.diagMu.Unlock()
}

func (s *session) noteResult(workerAddr string, payload map[string]any) {
	if !resultLogEnabled && !timingLogEnabled {
		return
	}
	typ := stringValue(payload["type"], "result")
	segmentID := stringValue(payload["segmentId"], "")
	text := stringValue(payload["text"], "")
	s.diagMu.Lock()
	s.resultCount++
	if typ == "subtitle.partial" {
		s.partialCount++
	} else if typ == "subtitle.final" {
		s.finalCount++
	}
	count := s.resultCount
	resultEnd := floatValue(payload["end"])
	nowWallMs := float64(time.Now().UnixMilli())
	resultCaptureWallMs := 0.0
	if timingLogEnabled && resultEnd > 0 && len(s.audioTimeline) > 0 {
		bestDistance := math.MaxFloat64
		for _, point := range s.audioTimeline {
			distance := math.Abs(point.audioSeconds - resultEnd)
			if distance < bestDistance {
				bestDistance = distance
				resultCaptureWallMs = point.captureWallMs
			}
		}
	}
	audioBacklogMs := 0.0
	if timingLogEnabled && resultEnd > 0 && s.audioSeconds > resultEnd {
		audioBacklogMs = (s.audioSeconds - resultEnd) * 1000
	}
	modelAudioAheadMs := 0.0
	if timingLogEnabled && resultEnd > 0 && resultEnd > s.audioSeconds {
		modelAudioAheadMs = (resultEnd - s.audioSeconds) * 1000
	}
	latestAudioAgeMs := 0.0
	if timingLogEnabled && len(s.audioTimeline) > 0 {
		latestAudioAgeMs = nowWallMs - s.audioTimeline[len(s.audioTimeline)-1].captureWallMs
	}
	subtitleDelayMs := 0.0
	if timingLogEnabled && resultCaptureWallMs > 0 {
		subtitleDelayMs = nowWallMs - resultCaptureWallMs
	}
	s.diagMu.Unlock()
	if !resultLogEnabled {
		return
	}
	if timingLogEnabled {
		traceLogger.Printf("[ASR_RESULT] session=%s worker=%s type=%s count=%d segment=%s audioEnd=%.2fs audioBacklogMs=%.0f modelAudioAheadMs=%.0f subtitleDelayMs=%.0f latestAudioAgeMs=%.0f textLen=%d text=%q", s.id, workerAddr, typ, count, segmentID, resultEnd, audioBacklogMs, modelAudioAheadMs, subtitleDelayMs, latestAudioAgeMs, len([]rune(text)), truncateForLog(text, 240))
	} else {
		traceLogger.Printf("[ASR_RESULT] session=%s worker=%s type=%s count=%d segment=%s textLen=%d text=%q", s.id, workerAddr, typ, count, segmentID, len([]rune(text)), truncateForLog(text, 240))
	}
}

func (s *session) logSummary(reason string) {
	if !resultLogEnabled {
		return
	}
	s.diagMu.Lock()
	defer s.diagMu.Unlock()
	traceLogger.Printf("[ASR_SESSION_SUMMARY] session=%s reason=%s frames=%d bytes=%d audio=%.2fs results=%d partial=%d final=%d", s.id, reason, s.audioFrames, s.audioBytes, s.audioSeconds, s.resultCount, s.partialCount, s.finalCount)
}

func truncateForLog(value string, limit int) string {
	runes := []rune(value)
	if len(runes) <= limit {
		return value
	}
	return string(runes[:limit]) + "…"
}

func (s *session) handleWorkerFrame(w *workerClient, frame wire.Frame) {
	if frame.SessionID != s.id || w != s.currentWorker() {
		return
	}
	switch frame.Kind {
	case wire.KindReady:
		var ready map[string]any
		if err := json.Unmarshal(frame.Payload, &ready); err != nil {
			ready = map[string]any{}
		}
		if ready == nil {
			ready = map[string]any{}
		}
		ready["type"] = "session.ready"
		ready["sessionId"] = s.id
		ready["sampleRate"] = targetSampleRate
		s.stateMu.Lock()
		ready["inputSampleRate"] = s.sampleRate
		s.stateMu.Unlock()
		_ = s.sendJSON(ready)
		s.stateMu.Lock()
		s.ready = true
		s.stateMu.Unlock()
		s.sendState("running", fmt.Sprintf("worker=%s", w.addr))
	case wire.KindResult, wire.KindState, wire.KindError:
		var payload map[string]any
		if err := json.Unmarshal(frame.Payload, &payload); err != nil {
			payload = map[string]any{"type": "error", "error": string(frame.Payload)}
		}
		if payload == nil {
			payload = map[string]any{}
		}
		if _, exists := payload["type"]; !exists {
			switch frame.Kind {
			case wire.KindResult:
				payload["type"] = "subtitle.partial"
			case wire.KindState:
				payload["type"] = "asr.state"
			default:
				payload["type"] = "error"
			}
		}
		if frame.Kind == wire.KindResult {
			s.noteResult(w.addr, payload)
		}
		_ = s.sendJSON(payload)
		if payload["type"] == "asr.state" && payload["state"] == "stopped" {
			s.stateMu.Lock()
			s.started = false
			s.ready = false
			s.stateMu.Unlock()
			s.releaseWorker(w)
		}
	case wire.KindPong:
		// Worker health pongs are intentionally not exposed to browsers.
	}
}

func (s *session) start(control map[string]any) error {
	sampleRate := intValue(control["sampleRate"], targetSampleRate)
	if sampleRate < 8000 || sampleRate > 192000 {
		return fmt.Errorf("unsupported input sample rate: %d", sampleRate)
	}
	s.stateMu.Lock()
	if s.started {
		s.stateMu.Unlock()
		return errors.New("this WebSocket already has an active ASR inference; send session.stop before starting another one")
	}
	s.stateMu.Unlock()
	// 同一连接上 session.stop 之后会复用：worker 报告 stopped 时容量已归还，
	// 这里必须重新绑定，否则无法再次启动。
	if s.currentLane() == nil || s.currentWorker() == nil {
		if err := s.bindLane(); err != nil {
			return err
		}
	}
	s.stateMu.Lock()
	s.sampleRate = sampleRate
	s.started = true
	s.ready = false
	s.pendingMeta = audioMeta{}
	s.stateMu.Unlock()
	s.resetDiagnostics()
	ln := s.currentLane()
	if w := s.currentWorker(); w != nil {
		log.Printf("[ASR_SESSION] start id=%s lane=%s worker=%s sampleRate=%d", s.id, ln.name(), w.addr, sampleRate)
	} else {
		log.Printf("[ASR_SESSION] start id=%s lane=%s sampleRate=%d", s.id, ln.name(), sampleRate)
	}
	payload, _ := json.Marshal(map[string]any{
		"sampleRate": sampleRate,
		"model":      stringValue(control["model"], os.Getenv("ASR_MODEL")),
		"correction": boolValue(control["correction"], false),
	})
	s.sendState("starting", fmt.Sprintf("inputSampleRate=%d", sampleRate))
	if err := ln.start(s, control, payload); err != nil {
		s.dropLane()
		s.stateMu.Lock()
		s.started = false
		s.ready = false
		s.stateMu.Unlock()
		return err
	}
	return nil
}

func (s *session) stop(reason string) {
	s.stateMu.Lock()
	started := s.started
	s.started = false
	s.ready = false
	s.stateMu.Unlock()
	if started {
		s.logSummary(reason)
		if ln := s.currentLane(); ln != nil {
			ln.stop(s, reason)
		}
	}
}

func (s *session) run() {
	done := make(chan struct{})
	defer func() {
		close(done)
		s.stop("disconnect")
		s.dropLane()
		s.stateMu.Lock()
		s.closed = true
		s.stateMu.Unlock()
		_ = s.conn.Close()
	}()

	s.sendState("connected", "")
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	go func() {
		for {
			select {
			case <-ticker.C:
				s.stateMu.Lock()
				started := s.started
				s.stateMu.Unlock()
				_ = s.sendJSON(map[string]any{"type": "asr.heartbeat", "started": started})
			case <-done:
				return
			}
		}
	}()

	for {
		messageType, data, err := s.conn.ReadMessage()
		if err != nil {
			return
		}
		if messageType == websocket.TextMessage {
			var control map[string]any
			if err := json.Unmarshal(data, &control); err != nil {
				_ = s.sendJSON(map[string]any{"type": "error", "error": "invalid JSON control message"})
				continue
			}
			if s.handleControl(control) {
				return
			}
			continue
		}
		if messageType != websocket.BinaryMessage {
			continue
		}
		s.handleAudio(data)
	}
}

// handleControl 返回 true 表示服务端已主动关闭连接，读循环应立即退出。
func (s *session) handleControl(control map[string]any) bool {
	typ := stringValue(control["type"], "")
	switch typ {
	case "session.start":
		if err := s.start(control); err != nil {
			if errors.Is(err, errQueueFull) {
				// 并发已满：不排队，告知原因后以 1013 (Try Again Later) 关闭连接。
				active, capacity := lanesUsage()
				log.Printf("[ASR_REJECT] session=%s queue full active=%d capacity=%d", s.id, active, capacity)
				_ = s.sendJSON(map[string]any{
					"type":     "error",
					"code":     "queue_full",
					"error":    err.Error(),
					"active":   active,
					"capacity": capacity,
				})
				s.sendState("error", err.Error())
				s.closeWithCode(websocket.CloseTryAgainLater, errQueueFull.Error())
				return true
			}
			s.sendState("error", err.Error())
			_ = s.sendJSON(map[string]any{"type": "error", "error": err.Error()})
		}
	case "session.config", "audio.config":
		rate := intValue(control["sampleRate"], targetSampleRate)
		if rate < 8000 || rate > 192000 {
			_ = s.sendJSON(map[string]any{"type": "error", "error": "unsupported input sample rate"})
			return false
		}
		s.stateMu.Lock()
		s.sampleRate = rate
		s.stateMu.Unlock()
		if ln := s.currentLane(); ln != nil {
			ln.control(s, typ, control)
		}
		_ = s.sendJSON(map[string]any{"type": "session.configured", "inputSampleRate": rate, "sampleRate": targetSampleRate})
	case "audio.meta":
		s.stateMu.Lock()
		s.pendingMeta = audioMeta{
			videoStart:    floatValue(control["videoStart"]),
			videoEnd:      floatValue(control["videoEnd"]),
			captureWallMs: floatValue(control["captureWallMs"]),
			valid:         true,
		}
		s.stateMu.Unlock()
		if ln := s.currentLane(); ln != nil {
			ln.control(s, typ, control)
		}
	case "session.stop":
		s.stop(stringValue(control["reason"], "client"))
		s.sendState("stopping", "client requested stop")
	case "session.ping":
		_ = s.sendJSON(map[string]any{"type": "session.pong", "sessionId": s.id})
	case "client.log":
		log.Printf("[EXTENSION] %s", stringValue(control["message"], ""))
	}
	return false
}

func (s *session) handleAudio(data []byte) {
	if len(data) == 0 || len(data) > maxAudioBytes {
		return
	}
	if len(data)%2 != 0 {
		_ = s.sendJSON(map[string]any{"type": "error", "error": "PCM16 frame length must be even"})
		return
	}
	s.stateMu.Lock()
	started := s.started
	ready := s.ready
	rate := s.sampleRate
	meta := s.pendingMeta
	s.pendingMeta = audioMeta{}
	s.stateMu.Unlock()
	ln := s.currentLane()
	if !started || !ready || ln == nil {
		return
	}
	if err := ln.audio(s, data, meta); err != nil {
		_ = s.sendJSON(map[string]any{"type": "error", "error": err.Error()})
		return
	}
	if audioLogEnabled || timingLogEnabled {
		target := ln.name()
		if w := s.currentWorker(); w != nil {
			target = w.addr
		}
		s.noteAudio(target, data, rate, meta.captureWallMs)
	}
}

func intValue(value any, fallback int) int {
	switch v := value.(type) {
	case float64:
		return int(v)
	case int:
		return v
	case string:
		if parsed, err := strconv.Atoi(v); err == nil {
			return parsed
		}
	}
	return fallback
}

func boolValue(value any, fallback bool) bool {
	switch v := value.(type) {
	case bool:
		return v
	case string:
		parsed, err := strconv.ParseBool(v)
		if err == nil {
			return parsed
		}
	}
	return fallback
}

func floatValue(value any) float64 {
	switch v := value.(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case string:
		parsed, _ := strconv.ParseFloat(v, 64)
		return parsed
	}
	return 0
}

func stringValue(value any, fallback string) string {
	if value == nil {
		return fallback
	}
	if text, ok := value.(string); ok && text != "" {
		return text
	}
	return fallback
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
	log.Printf("[ASR_CONFIG] loaded config=%s log=%s result=%t audio=%t timing=%t", configFilePath(), getenv("ASR_LOG_FILE", filepath.Join("logs", "asr-golang.log")), resultLogEnabled, audioLogEnabled, timingLogEnabled)
	listen := getenv("ASR_GOLANG_ADDR", "127.0.0.1:8765")
	workerSpecs := buildWorkerSpecs()
	supervisor := startWorkerProcesses(workerSpecs)
	pool := newWorkerPool(workerSpecs)
	pool.start()
	// 车道按 ASR_LANES 的顺序提供容量：前面的车道满了才落到后面的。
	laneNames := make([]string, 0, 2)
	for _, name := range splitCSV(getenv("ASR_LANES", "workers")) {
		switch strings.ToLower(name) {
		case "workers":
			lanes = append(lanes, &workerLane{pool: pool})
		default:
			log.Fatalf("[ASR_CONFIG] unknown ASR_LANES entry %q", name)
		}
		laneNames = append(laneNames, lanes[len(lanes)-1].name())
	}
	if len(lanes) == 0 {
		log.Fatalf("[ASR_CONFIG] no ASR lane is configured")
	}

	mux := http.NewServeMux()
	_, configuredCapacity := lanesUsage()
	log.Printf("[ASR_GOLANG] lanes=%s capacity=%d", strings.Join(laneNames, ","), configuredCapacity)
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		laneHealth := make([]map[string]any, 0, len(lanes))
		for _, ln := range lanes {
			laneHealth = append(laneHealth, map[string]any{"name": ln.name(), "backends": ln.health()})
		}
		active, capacity := lanesUsage()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":             true,
			"activeSessions": pool.activeSessions(),
			"activeStreams":  active,
			"capacity":       capacity,
			"lanes":          laneHealth,
		})
	})
	mux.HandleFunc("/asr/stop", func(w http.ResponseWriter, r *http.Request) {
		stopped := 0
		pool.sessions.Range(func(_, value any) bool {
			value.(*session).closeFromServer("server_stop")
			stopped++
			return true
		})
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "stopped": stopped})
	})
	mux.HandleFunc("/ws", func(w http.ResponseWriter, r *http.Request) {
		// 握手阶段就满载：直接以 503 拒绝，不建立 WebSocket，也不排队。
		if active, capacity := lanesUsage(); capacity >= 0 && active >= capacity {
			log.Printf("[ASR_REJECT] handshake queue full active=%d capacity=%d remote=%s", active, capacity, r.RemoteAddr)
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Retry-After", "5")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error":    errQueueFull.Error(),
				"code":     "queue_full",
				"active":   active,
				"capacity": capacity,
			})
			return
		}
		conn, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		s := &session{id: newSessionID(), conn: conn, pool: pool, sampleRate: targetSampleRate}
		log.Printf("[ASR_SESSION] connected id=%s remote=%s", s.id, r.RemoteAddr)
		s.run()
		log.Printf("[ASR_SESSION] closed id=%s", s.id)
	})
	server := &http.Server{Addr: listen, Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	workerAddrs := make([]string, 0, len(workerSpecs))
	for _, spec := range workerSpecs {
		workerAddrs = append(workerAddrs, spec.Address+"("+spec.Provider+")")
	}
	log.Printf("[ASR_GOLANG] listen=%s lanes=%s workers=%s", listen, strings.Join(laneNames, ","), strings.Join(workerAddrs, ","))
	serverErr := make(chan error, 1)
	go func() {
		serverErr <- server.ListenAndServe()
	}()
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
		pool.sessions.Range(func(_, value any) bool {
			value.(*session).closeFromServer("server_shutdown")
			return true
		})
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_ = server.Shutdown(ctx)
		cancel()
	}
	pool.close()
	supervisor.stop()
}

func newSessionID() string {
	return fmt.Sprintf("%d-%d", time.Now().UnixNano(), atomic.AddUint64(&sessionCounter, 1))
}

var sessionCounter uint64

func getenv(key, fallback string) string {
	if value := strings.TrimSpace(os.Getenv(key)); value != "" {
		return value
	}
	return fallback
}

// buildWorkerSpecs 生成 worker 启动/调度参数。优先使用 config.yaml 的
// workers.entries（顺序即优先级，provider/threads/max_streams 缺省时用全局
// 默认值），否则退回 ASR_WORKERS CSV（全部使用全局默认值）。
func buildWorkerSpecs() []workerSpec {
	defaultProvider := strings.TrimSpace(getenv("ASR_PROVIDER", ""))
	defaultThreads := getenvInt("ASR_NUM_THREADS", 0)
	defaultMaxStreams := getenvInt("ASR_MAX_STREAMS_PER_WORKER", 0)
	if len(configuredWorkerEntries) > 0 {
		specs := append([]workerSpec(nil), configuredWorkerEntries...)
		for i := range specs {
			if specs[i].Provider == "" {
				specs[i].Provider = defaultProvider
			}
			if specs[i].NumThreads <= 0 {
				specs[i].NumThreads = defaultThreads
			}
			if specs[i].MaxStreams <= 0 {
				specs[i].MaxStreams = defaultMaxStreams
			}
		}
		return specs
	}
	entries := parseWorkerSpecEntries(getenv("ASR_WORKERS", "127.0.0.1:9101,127.0.0.1:9102,127.0.0.1:9103"))
	for i := range entries {
		if entries[i].Provider == "" {
			entries[i].Provider = defaultProvider
		}
		if entries[i].NumThreads <= 0 {
			entries[i].NumThreads = defaultThreads
		}
		if entries[i].MaxStreams <= 0 {
			entries[i].MaxStreams = defaultMaxStreams
		}
	}
	return entries
}

// parseWorkerSpecEntries 解析 ASR_WORKERS 的 CSV：每项格式
// address[|provider[|num_threads[|max_streams]]]，未指定的字段回落到全局默认值。
// 这让纯环境变量配置（例如 Docker .env 注入）也能表达 GPU 优先、CPU 兜底的 worker 池。
func parseWorkerSpecEntries(csv string) []workerSpec {
	fields := splitCSV(csv)
	specs := make([]workerSpec, 0, len(fields))
	for _, entry := range fields {
		parts := strings.Split(entry, "|")
		spec := workerSpec{Address: strings.TrimSpace(parts[0])}
		if spec.Address == "" {
			continue
		}
		if len(parts) > 1 {
			spec.Provider = strings.TrimSpace(parts[1])
		}
		if len(parts) > 2 {
			if v, err := strconv.Atoi(strings.TrimSpace(parts[2])); err == nil {
				spec.NumThreads = v
			}
		}
		if len(parts) > 3 {
			if v, err := strconv.Atoi(strings.TrimSpace(parts[3])); err == nil {
				spec.MaxStreams = v
			}
		}
		specs = append(specs, spec)
	}
	return specs
}

type yamlWorkerEntry struct {
	Address    string `yaml:"address"`
	Provider   string `yaml:"provider"`
	NumThreads int    `yaml:"num_threads"`
	MaxStreams int    `yaml:"max_streams"`
}

type yamlConfig struct {
	Gateway struct {
		Addr string `yaml:"addr"`
	} `yaml:"gateway"`
	Workers struct {
		Addresses  []string          `yaml:"addresses"`
		Entries    []yamlWorkerEntry `yaml:"entries"`
		AutoStart  *bool             `yaml:"auto_start"`
		Binary     string            `yaml:"binary"`
		MaxStreams int               `yaml:"max_streams"`
	} `yaml:"workers"`
	Model struct {
		Dir        string `yaml:"dir"`
		Provider   string `yaml:"provider"`
		NumThreads int    `yaml:"num_threads"`
	} `yaml:"model"`
	Logging struct {
		File   string `yaml:"file"`
		Result *bool  `yaml:"result"`
		Audio  *bool  `yaml:"audio"`
		Timing *bool  `yaml:"timing"`
	} `yaml:"logging"`
}

// configuredWorkerEntries 保存 config.yaml 中 workers.entries 的解析结果，
// 供 buildWorkerSpecs 在 main 里转换成调度参数。
var configuredWorkerEntries []workerSpec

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
	if len(cfg.Workers.Entries) > 0 {
		if len(cfg.Workers.Addresses) > 0 {
			log.Printf("[ASR_CONFIG] both workers.addresses and workers.entries are set; entries take precedence")
		}
		for _, entry := range cfg.Workers.Entries {
			address := strings.TrimSpace(entry.Address)
			if address == "" {
				continue
			}
			configuredWorkerEntries = append(configuredWorkerEntries, workerSpec{
				Address:    address,
				Provider:   strings.TrimSpace(entry.Provider),
				NumThreads: entry.NumThreads,
				MaxStreams: entry.MaxStreams,
			})
		}
	} else if len(cfg.Workers.Addresses) > 0 {
		setEnvIfMissing("ASR_WORKERS", strings.Join(cfg.Workers.Addresses, ","))
	}
	setEnvIfMissing("ASR_WORKER_BINARY", cfg.Workers.Binary)
	if cfg.Workers.MaxStreams > 0 {
		setEnvIfMissing("ASR_MAX_STREAMS_PER_WORKER", strconv.Itoa(cfg.Workers.MaxStreams))
	}
	if cfg.Workers.AutoStart != nil {
		setEnvIfMissing("ASR_AUTO_START_WORKERS", strconv.FormatBool(*cfg.Workers.AutoStart))
	}
	if modelDir := strings.TrimSpace(cfg.Model.Dir); modelDir != "" {
		// Paths in config.yaml are relative to the directory containing that file.
		// The worker process uses a different working directory, so resolve the
		// project-relative path once in the Gateway before starting workers.
		configDir := filepath.Dir(path)
		if !filepath.IsAbs(configDir) {
			if absolute, resolveErr := filepath.Abs(configDir); resolveErr == nil {
				configDir = absolute
			}
		}
		setEnvIfMissing("ASR_MODEL_DIR", filepath.Clean(filepath.Join(configDir, modelDir)))
	}
	setEnvIfMissing("ASR_PROVIDER", cfg.Model.Provider)
	if cfg.Model.NumThreads > 0 {
		setEnvIfMissing("ASR_NUM_THREADS", strconv.Itoa(cfg.Model.NumThreads))
	}
	setEnvIfMissing("ASR_LOG_FILE", cfg.Logging.File)
	if cfg.Logging.Result != nil {
		setEnvIfMissing("ASR_LOG_RESULT", strconv.FormatBool(*cfg.Logging.Result))
	}
	if cfg.Logging.Audio != nil {
		setEnvIfMissing("ASR_LOG_AUDIO", strconv.FormatBool(*cfg.Logging.Audio))
	}
	if cfg.Logging.Timing != nil {
		setEnvIfMissing("ASR_LOG_TIMING", strconv.FormatBool(*cfg.Logging.Timing))
	}
	return nil
}

func configFilePath() string {
	path := strings.TrimSpace(os.Getenv("ASR_CONFIG_FILE"))
	if path == "" {
		return "config.yaml"
	}
	return path
}

func setupLogging() (func(), error) {
	resultLogEnabled = getenvBool("ASR_LOG_RESULT", true)
	audioLogEnabled = getenvBool("ASR_LOG_AUDIO", false)
	timingLogEnabled = getenvBool("ASR_LOG_TIMING", false)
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
	fileWriter := &synchronizedWriter{w: file}
	writer := &synchronizedWriter{w: io.MultiWriter(os.Stdout, fileWriter)}
	processLogWriter = writer
	log.SetOutput(writer)
	log.SetFlags(log.LstdFlags | log.Lmicroseconds)
	traceLogger = log.New(fileWriter, "", log.LstdFlags|log.Lmicroseconds)
	return func() {
		_ = file.Close()
	}, nil
}

func getenvBool(key string, fallback bool) bool {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.ParseBool(value)
	if err != nil {
		return fallback
	}
	return parsed
}

func getenvInt(key string, fallback int) int {
	value := strings.TrimSpace(os.Getenv(key))
	if value == "" {
		return fallback
	}
	parsed, err := strconv.Atoi(value)
	if err != nil || parsed < 0 {
		return fallback
	}
	return parsed
}

func setEnvIfMissing(key, value string) {
	if strings.TrimSpace(value) == "" || strings.TrimSpace(os.Getenv(key)) != "" {
		return
	}
	_ = os.Setenv(key, value)
}

func splitCSV(value string) []string {
	parts := strings.Split(value, ",")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if strings.TrimSpace(part) != "" {
			out = append(out, strings.TrimSpace(part))
		}
	}
	return out
}
