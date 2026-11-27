"""Protocol-only worker used to verify Gateway session/stream routing.

It deliberately does not run ASR. Each session receives one synthetic stream id,
and each audio frame is echoed as a subtitle.partial event containing that id.
This lets the Gateway be tested without installing the sherpa-onnx C++ SDK.
"""

from __future__ import annotations

import argparse
import json
import socketserver
import struct
import threading


KIND_HELLO = 1
KIND_START = 2
KIND_CONFIG = 3
KIND_AUDIO = 4
KIND_STOP = 5
KIND_READY = 101
KIND_RESULT = 102
KIND_STATE = 103


def read_exact(sock, size: int) -> bytes:
    chunks = bytearray()
    while len(chunks) < size:
        chunk = sock.recv(size - len(chunks))
        if not chunk:
            raise ConnectionError("worker connection closed")
        chunks.extend(chunk)
    return bytes(chunks)


def read_frame(sock):
    size = struct.unpack(">I", read_exact(sock, 4))[0]
    body = read_exact(sock, size)
    kind = body[0]
    session_size = struct.unpack(">H", body[1:3])[0]
    session_end = 3 + session_size
    return kind, body[3:session_end].decode(), body[session_end:]


def write_frame(sock, kind: int, session_id: str, payload: bytes = b""):
    sid = session_id.encode()
    body = bytes([kind]) + struct.pack(">H", len(sid)) + sid + payload
    sock.sendall(struct.pack(">I", len(body)) + body)


class WorkerHandler(socketserver.BaseRequestHandler):
    def handle(self):
        streams: dict[str, str] = {}
        frame_counts: dict[str, int] = {}
        generations: dict[str, int] = {}
        while True:
            kind, session_id, payload = read_frame(self.request)
            if kind == KIND_HELLO:
                continue
            if kind == KIND_START:
                config = json.loads(payload.decode() or "{}")
                generation = generations.get(session_id, 0) + 1
                generations[session_id] = generation
                stream_id = f"mock-stream-{session_id}-g{generation}"
                streams[session_id] = stream_id
                frame_counts[session_id] = 0
                write_frame(
                    self.request,
                    KIND_READY,
                    session_id,
                    json.dumps(
                        {
                            "model": config.get("model") or "mock",
                            "streamId": stream_id,
                        },
                        separators=(",", ":"),
                    ).encode(),
                )
                continue
            if kind == KIND_AUDIO:
                stream_id = streams.get(session_id)
                if stream_id is None:
                    write_frame(self.request, KIND_STATE, session_id, b'{"type":"error","error":"unknown stream"}')
                    continue
                frame_counts[session_id] += 1
                # Audio metadata is 25 bytes before PCM in the Gateway wire format.
                pcm_size = max(0, len(payload) - 25)
                result = {
                    "type": "subtitle.partial",
                    "segmentId": stream_id,
                    "text": f"stream={stream_id} frame={frame_counts[session_id]} pcmBytes={pcm_size}",
                    "complete": False,
                    "streamId": stream_id,
                }
                write_frame(self.request, KIND_RESULT, session_id, json.dumps(result, separators=(",", ":")).encode())
                continue
            if kind == KIND_STOP:
                stream_id = streams.pop(session_id, "")
                frame_counts.pop(session_id, None)
                write_frame(self.request, KIND_STATE, session_id, json.dumps({"type": "asr.state", "state": "stopped", "streamId": stream_id}).encode())


class ThreadingWorker(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=9101)
    args = parser.parse_args()
    with ThreadingWorker((args.host, args.port), WorkerHandler) as server:
        print(f"mock worker listening on {args.host}:{args.port}", flush=True)
        server.serve_forever()


if __name__ == "__main__":
    main()
