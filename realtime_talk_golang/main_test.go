package main

import "testing"

func TestRegistryKeepsRealtimeConnectionsIsolated(t *testing.T) {
	r := &registry{realtimeSessions: map[string]*session{}}
	first := &session{realtimeSessionID: "realtime-one", closed: make(chan struct{})}
	second := &session{realtimeSessionID: "realtime-two", closed: make(chan struct{})}
	if !r.add(first) || !r.add(second) {
		t.Fatal("expected both realtime connections to register")
	}
	if got := len(r.list()); got != 2 {
		t.Fatalf("active realtime session count = %d, want 2", got)
	}
	if r.get(first.realtimeSessionID) != first || r.get(second.realtimeSessionID) != second {
		t.Fatal("realtime connections were not independently routable")
	}
	r.remove(first)
	if r.get(first.realtimeSessionID) != nil || r.get(second.realtimeSessionID) != second {
		t.Fatal("removing one realtime connection affected another")
	}
}
