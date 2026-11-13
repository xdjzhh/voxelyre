"""Stateful sherpa-onnx streaming ASR engine.

The WebSocket protocol uses the same line payload as the Moonshine engine, so
the browser extension does not need a separate integration.  A single
OnlineStream is retained for the whole session; audio chunks are not decoded
as independent utterances.
"""

from __future__ import annotations

import threading
import time
from pathlib import Path
from typing import Any

import numpy as np


class SherpaEngine:
    def __init__(
        self,
        model_dir: str | Path,
        *,
        num_threads: int = 2,
        provider: str = "cpu",
    ) -> None:
        self.model_dir = Path(model_dir)
        self.num_threads = max(1, int(num_threads))
        self.provider = provider
        self.lock = threading.Lock()
        self.recognizer: Any = None
        self.stream: Any = None
        self.ready = False
        self.error: str | None = None
        self.last_lines: dict[str, tuple[str, bool, float]] = {}
        self.audio_seconds = 0.0
        self.segment_start = 0.0
        self.segment_index = 0
        self.last_text = ""
        self.last_event_end = 0.0
        self.last_event_wall = 0.0
        self.event_count = 0
        self.last_pass_ms = 0.0
        self.pass_count = 0
        self.total_pass_ms = 0.0
        self._load()

    def _find_model_file(self, stem: str, *, prefer_int8: bool = True) -> Path:
        candidates = sorted(self.model_dir.glob(f"{stem}*.onnx"))
        if prefer_int8:
            int8 = [path for path in candidates if ".int8." in path.name]
            if int8:
                return int8[0]
        if candidates:
            return candidates[0]
        raise FileNotFoundError(f"找不到 sherpa 模型文件：{self.model_dir / (stem + '*.onnx')}")

    def _load(self) -> None:
        if not self.model_dir.exists():
            self.error = (
                f"找不到 sherpa 模型目录：{self.model_dir}。"
                "请下载所选模型的 ONNX 文件和 tokens.txt，或检查 SHERPA_MODEL_DIR。"
            )
            return
        try:
            tokens = self.model_dir / "tokens.txt"
            if not tokens.exists():
                raise FileNotFoundError(f"找不到 sherpa tokens.txt：{tokens}")
            encoder = self._find_model_file("encoder")
            decoder = self._find_model_file("decoder")
            joiner = self._find_model_file("joiner")
            import sherpa_onnx

            self.recognizer = sherpa_onnx.OnlineRecognizer.from_transducer(
                tokens=str(tokens),
                encoder=str(encoder),
                decoder=str(decoder),
                joiner=str(joiner),
                num_threads=self.num_threads,
                sample_rate=16_000,
                decoding_method="greedy_search",
                enable_endpoint_detection=True,
                provider=self.provider,
            )
            self.ready = True
        except Exception as exc:  # pragma: no cover - depends on model/runtime
            self.error = f"sherpa-onnx 加载失败：{exc}"

    def _reset_counters(self) -> None:
        self.last_lines.clear()
        self.audio_seconds = 0.0
        self.segment_start = 0.0
        self.segment_index = 0
        self.last_text = ""
        self.last_event_end = 0.0
        self.last_event_wall = 0.0
        self.event_count = 0
        self.last_pass_ms = 0.0
        self.pass_count = 0
        self.total_pass_ms = 0.0

    def start(self) -> None:
        if not self.ready:
            raise RuntimeError(self.error or "sherpa-onnx 尚未就绪")
        with self.lock:
            self._reset_counters()
            self.stream = self.recognizer.create_stream()

    def restart_stream(self) -> None:
        if not self.ready:
            raise RuntimeError(self.error or "sherpa-onnx 尚未就绪")
        with self.lock:
            next_segment_index = self.segment_index + 1
            self.stream = self.recognizer.create_stream()
            self._reset_counters()
            self.segment_index = next_segment_index

    def _decode_ready(self) -> None:
        while self.recognizer.is_ready(self.stream):
            started = time.perf_counter()
            self.recognizer.decode_stream(self.stream)
            self.last_pass_ms = (time.perf_counter() - started) * 1000.0
            self.pass_count += 1
            self.total_pass_ms += self.last_pass_ms

    def _payload(self, text: str, complete: bool, start: float, end: float) -> dict[str, Any]:
        segment_id = f"sherpa-{self.segment_index}"
        payload = {
            "segmentId": segment_id,
            "start": max(0.0, start),
            "end": max(start, end),
            "text": text,
            "complete": complete,
        }
        if complete:
            self.segment_index += 1
        return payload

    def _emit(self, text: str, complete: bool) -> list[dict[str, Any]]:
        text = text.strip()
        if not text:
            return []
        if not complete and text == self.last_text:
            return []
        start = self.segment_start
        end = max(start, self.audio_seconds)
        payload = self._payload(text, complete, start, end)
        if complete:
            self.segment_start = end
            self.last_text = ""
        else:
            self.last_text = text
        self.last_event_end = end
        self.last_event_wall = time.time()
        self.event_count += 1
        self.last_lines[payload["segmentId"]] = (text, complete, end)
        return [payload]

    def push(self, pcm16: bytes) -> list[dict[str, Any]]:
        if not self.ready:
            raise RuntimeError(self.error or "sherpa-onnx 尚未就绪")
        samples = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        if samples.size == 0:
            return []
        with self.lock:
            if self.stream is None:
                self.stream = self.recognizer.create_stream()
            self.stream.accept_waveform(16_000, samples)
            self._decode_ready()
            self.audio_seconds += samples.size / 16_000.0
            result = self.recognizer.get_result(self.stream)
            text = result.strip()
            if self.recognizer.is_endpoint(self.stream):
                lines = self._emit(text, True)
                self.recognizer.reset(self.stream)
                self.segment_start = self.audio_seconds
                self.last_text = ""
                return lines
            return self._emit(text, False)

    def stop(self) -> list[dict[str, Any]]:
        with self.lock:
            if not self.ready or self.stream is None:
                return []
            self.stream.input_finished()
            self._decode_ready()
            result = self.recognizer.get_result(self.stream)
            text = result.strip()
            lines = self._emit(text, True)
            self.stream = None
            return lines

    def diagnostics(self) -> dict[str, float | int]:
        with self.lock:
            return {
                "audioSeconds": self.audio_seconds,
                "lastEventEnd": self.last_event_end,
                "eventAgeMs": (time.time() - self.last_event_wall) * 1000.0 if self.last_event_wall else 0.0,
                "eventCount": self.event_count,
                "lastPassMs": self.last_pass_ms,
                "passCount": self.pass_count,
                "totalPassMs": self.total_pass_ms,
                "transcriptBacklogMs": max(0.0, self.audio_seconds - self.last_event_end) * 1000.0,
            }
