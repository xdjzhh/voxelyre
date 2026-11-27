package wire

import (
	"bytes"
	"testing"
)

func TestFrameRoundTrip(t *testing.T) {
	want := Frame{
		Kind:      KindAudio,
		SessionID: "session-1",
		Payload:   []byte{0, 1, 2, 3, 4},
	}
	var buffer bytes.Buffer
	if err := WriteFrame(&buffer, want); err != nil {
		t.Fatal(err)
	}
	got, err := ReadFrame(&buffer)
	if err != nil {
		t.Fatal(err)
	}
	if got.Kind != want.Kind || got.SessionID != want.SessionID || !bytes.Equal(got.Payload, want.Payload) {
		t.Fatalf("round trip mismatch: got=%+v want=%+v", got, want)
	}
}
