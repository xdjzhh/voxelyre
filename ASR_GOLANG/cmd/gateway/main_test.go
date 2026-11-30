package main

import (
	"errors"
	"strings"
	"testing"
)

func TestLanesUsageAndQueueFullClassification(t *testing.T) {
	previous := lanes
	t.Cleanup(func() { lanes = previous })

	pool := newWorkerPool([]workerSpec{
		{Address: "gpu-1", Provider: "cuda", MaxStreams: 8},
		{Address: "gpu-2", Provider: "cuda", MaxStreams: 8},
	})
	lanes = []lane{&workerLane{pool: pool}}

	// 容量 = 2 个 worker × 8 路
	if active, capacity := lanesUsage(); active != 0 || capacity != 16 {
		t.Fatalf("empty usage = %d/%d, want 0/16", active, capacity)
	}

	s := &session{id: "s-full", pool: pool}
	// 后端全部断连但没有占用：不能误判为队列满
	if err := s.bindLane(); err == nil || errors.Is(err, errQueueFull) {
		t.Fatalf("idle system classified as queue full: %v", err)
	}

	// 已占用 15/16：还有余量，即使 worker 连不上也只是不可用，不是队列满
	pool.workers[0].active.Store(8)
	pool.workers[1].active.Store(7)
	if err := s.bindLane(); err == nil || errors.Is(err, errQueueFull) {
		t.Fatalf("system with free capacity classified as queue full: %v", err)
	}

	pool.workers[1].active.Store(8)
	if active, capacity := lanesUsage(); active != 16 || capacity != 16 {
		t.Fatalf("saturated usage = %d/%d, want 16/16", active, capacity)
	}
	if err := s.bindLane(); !errors.Is(err, errQueueFull) {
		t.Fatalf("saturated system not classified as queue full: %v", err)
	}

	// 任一 worker 不限流时，整体视为不限流
	pool.workers[1].maxStreams = 0
	if _, capacity := lanesUsage(); capacity != -1 {
		t.Fatalf("capacity with unlimited worker = %d, want -1", capacity)
	}
}

// 同一连接上 session.stop 之后再次 session.start 必须重新绑定 worker。
// stop 之后的状态是“车道仍在、worker 已释放”，不能因此报“未绑定 worker”。
func TestStartAfterWorkerReleaseRebinds(t *testing.T) {
	pool := newWorkerPool([]workerSpec{{Address: "w1", Provider: "cuda", MaxStreams: 8}})
	lanes = []lane{&workerLane{pool: pool}}
	s := &session{id: "s-restart", pool: pool}
	if err := s.bindLane(); err == nil || errors.Is(err, errQueueFull) {
		t.Fatalf("precondition: disconnected worker must not bind: %v", err)
	}
	s.lane = lanes[0] // 已绑定过车道，worker 已释放
	err := s.start(map[string]any{"sampleRate": 16000})
	if err == nil || strings.Contains(err.Error(), "not bound") {
		t.Fatalf("restart on the same connection did not rebind: %v", err)
	}
}

func TestWorkerPoolPriorityScheduling(t *testing.T) {
	// 顺序即优先级：worker-1 容量 2，worker-2 容量 1。
	pool := newWorkerPool([]workerSpec{
		{Address: "worker-1", MaxStreams: 2},
		{Address: "worker-2", MaxStreams: 1},
	})
	for _, worker := range pool.workers {
		worker.state.Store(true)
	}

	sessions := []*session{{id: "s1"}, {id: "s2"}, {id: "s3"}, {id: "s4"}}

	// 同层（provider 相同）内按剩余流数选择：平局取先者，两条先填 worker-1。
	first, err := pool.bind(sessions[0].id, sessions[0])
	if err != nil {
		t.Fatal(err)
	}
	second, err := pool.bind(sessions[1].id, sessions[1])
	if err != nil {
		t.Fatal(err)
	}
	if first.addr != "worker-1" || second.addr != "worker-1" {
		t.Fatalf("expected priority fill on worker-1, got %s and %s", first.addr, second.addr)
	}

	// worker-1 满载后落到 worker-2。
	third, err := pool.bind(sessions[2].id, sessions[2])
	if err != nil {
		t.Fatal(err)
	}
	if third.addr != "worker-2" {
		t.Fatalf("expected overflow to worker-2, got %s", third.addr)
	}

	// 全部满载：第 4 条应报容量错误。
	if _, err := pool.bind(sessions[3].id, sessions[3]); err == nil {
		t.Fatal("expected max_streams capacity error")
	}

	// 释放一条后容量恢复，且仍优先回到 worker-1。
	pool.unbind(sessions[0].id, first)
	fourth, err := pool.bind(sessions[3].id, sessions[3])
	if err != nil {
		t.Fatalf("expected capacity after unbind: %v", err)
	}
	if fourth.addr != "worker-1" {
		t.Fatalf("expected rebinding to worker-1, got %s", fourth.addr)
	}
}

func TestWorkerPoolTieredRoundRobin(t *testing.T) {
	// 分层轮询：cuda 层内轮转（gpu-1/gpu-2 交替），层满才溢出到 cpu 层。
	pool := newWorkerPool([]workerSpec{
		{Address: "gpu-1", Provider: "cuda", MaxStreams: 2},
		{Address: "gpu-2", Provider: "cuda", MaxStreams: 2},
		{Address: "cpu-1", Provider: "cpu", MaxStreams: 1},
	})
	for _, worker := range pool.workers {
		worker.state.Store(true)
	}

	sessions := []*session{{id: "s1"}, {id: "s2"}, {id: "s3"}, {id: "s4"}, {id: "s5"}, {id: "s6"}}
	want := []string{"gpu-1", "gpu-2", "gpu-1", "gpu-2", "cpu-1"}
	for i, addr := range want {
		w, err := pool.bind(sessions[i].id, sessions[i])
		if err != nil {
			t.Fatalf("bind %d: %v", i, err)
		}
		if w.addr != addr {
			t.Fatalf("bind %d: expected %s, got %s", i, addr, w.addr)
		}
	}
	// 全部满载后应报容量错误。
	if _, err := pool.bind(sessions[5].id, sessions[5]); err == nil {
		t.Fatal("expected max_streams capacity error")
	}

	// 释放 gpu-1 一条流后，新会话应回到 cuda 层内剩余最多的 gpu-1。
	pool.unbind(sessions[0].id, pool.workers[0])
	w, err := pool.bind(sessions[5].id, sessions[5])
	if err != nil {
		t.Fatalf("expected capacity after unbind: %v", err)
	}
	if w.addr != "gpu-1" {
		t.Fatalf("expected rebinding to gpu-1, got %s", w.addr)
	}
}

func TestBuildWorkerSpecsFillsDefaults(t *testing.T) {
	previous := configuredWorkerEntries
	t.Setenv("ASR_PROVIDER", "cpu")
	t.Setenv("ASR_NUM_THREADS", "2")
	t.Setenv("ASR_MAX_STREAMS_PER_WORKER", "4")
	configuredWorkerEntries = []workerSpec{
		{Address: "127.0.0.1:9101", Provider: "directml", NumThreads: 1, MaxStreams: 8},
		{Address: "127.0.0.1:9102"},
	}
	defer func() { configuredWorkerEntries = previous }()

	specs := buildWorkerSpecs()
	if len(specs) != 2 {
		t.Fatalf("expected 2 specs, got %d", len(specs))
	}
	if specs[0].Provider != "directml" || specs[0].NumThreads != 1 || specs[0].MaxStreams != 8 {
		t.Fatalf("explicit entry should keep its values: %+v", specs[0])
	}
	if specs[1].Provider != "cpu" || specs[1].NumThreads != 2 || specs[1].MaxStreams != 4 {
		t.Fatalf("entry without overrides should use defaults: %+v", specs[1])
	}
}

func TestParseWorkerSpecEntries(t *testing.T) {
	specs := parseWorkerSpecEntries("127.0.0.1:9101|cuda|1|8, 127.0.0.1:9102, 127.0.0.1:9103|cpu||4")
	if len(specs) != 3 {
		t.Fatalf("expected 3 specs, got %d", len(specs))
	}
	if specs[0].Address != "127.0.0.1:9101" || specs[0].Provider != "cuda" || specs[0].NumThreads != 1 || specs[0].MaxStreams != 8 {
		t.Fatalf("full override spec mismatch: %+v", specs[0])
	}
	if specs[1].Provider != "" || specs[1].NumThreads != 0 || specs[1].MaxStreams != 0 {
		t.Fatalf("plain address should leave overrides empty: %+v", specs[1])
	}
	if specs[2].Provider != "cpu" || specs[2].NumThreads != 0 || specs[2].MaxStreams != 4 {
		t.Fatalf("partial override spec mismatch: %+v", specs[2])
	}
}
