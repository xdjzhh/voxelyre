package wire

import (
	"bytes"
	"encoding/binary"
	"fmt"
	"io"
)

const (
	MaxFrameSize = 4 * 1024 * 1024

	KindHello  byte = 1
	KindStart  byte = 2
	KindConfig byte = 3
	KindAudio  byte = 4
	KindStop   byte = 5
	KindPing   byte = 6

	KindReady  byte = 101
	KindResult byte = 102
	KindState  byte = 103
	KindError  byte = 104
	KindPong   byte = 105
)

// Frame is the private Gateway <-> ASR worker transport frame.
// The browser-facing protocol remains the existing JSON + PCM WebSocket API.
type Frame struct {
	Kind      byte
	SessionID string
	Payload   []byte
}

func WriteFrame(w io.Writer, frame Frame) error {
	if len(frame.SessionID) > 65535 {
		return fmt.Errorf("session id too long")
	}
	bodyLen := 1 + 2 + len(frame.SessionID) + len(frame.Payload)
	if bodyLen > MaxFrameSize {
		return fmt.Errorf("worker frame too large: %d", bodyLen)
	}
	body := bytes.NewBuffer(make([]byte, 0, bodyLen))
	_ = body.WriteByte(frame.Kind)
	if err := binary.Write(body, binary.BigEndian, uint16(len(frame.SessionID))); err != nil {
		return err
	}
	_, _ = body.WriteString(frame.SessionID)
	_, _ = body.Write(frame.Payload)
	var header [4]byte
	binary.BigEndian.PutUint32(header[:], uint32(body.Len()))
	if err := writeAll(w, header[:]); err != nil {
		return err
	}
	return writeAll(w, body.Bytes())
}

func ReadFrame(r io.Reader) (Frame, error) {
	var header [4]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		return Frame{}, err
	}
	bodyLen := binary.BigEndian.Uint32(header[:])
	if bodyLen < 3 || bodyLen > MaxFrameSize {
		return Frame{}, fmt.Errorf("invalid worker frame length: %d", bodyLen)
	}
	body := make([]byte, bodyLen)
	if _, err := io.ReadFull(r, body); err != nil {
		return Frame{}, err
	}
	sessionLen := int(binary.BigEndian.Uint16(body[1:3]))
	if 3+sessionLen > len(body) {
		return Frame{}, fmt.Errorf("invalid worker session id length")
	}
	return Frame{
		Kind:      body[0],
		SessionID: string(body[3 : 3+sessionLen]),
		Payload:   append([]byte(nil), body[3+sessionLen:]...),
	}, nil
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n == 0 {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}
