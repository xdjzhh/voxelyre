"""Minimal local streaming ASR server for the Lingo Overlay tab-capture test.

The browser sends mono PCM16LE at 16 kHz over WebSocket /ws. The server loads
a stateful streaming ASR engine and returns partial/final subtitle events.
"""

from __future__ import annotations

import argparse
import asyncio
from collections import deque
from dataclasses import dataclass
import json
import multiprocessing as mp
import os
import queue
import site
import threading
import time
import uuid
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent
SHERPA_MODEL_PRESETS = {
    "en-20m": "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
    "en-2023-06-26": "sherpa-onnx-streaming-zipformer-en-2023-06-26",
    "nemotron-160ms": "sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25",
}

CLI_MODEL = None
if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Start the local streaming ASR server.")
    parser.add_argument("--model", choices=(*SHERPA_MODEL_PRESETS, "moonshine"))
    CLI_MODEL = parser.parse_args().model
    local_dependencies = ROOT / ".benchmark-deps"
    if local_dependencies.is_dir():
        site.addsitedir(str(local_dependencies))

import numpy as np
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware


try:
    from .logging_utils import install_file_logging
except ImportError:
    from logging_utils import install_file_logging

LOG_PATH = install_file_logging(ROOT)


def discover_model_path() -> Path:
    configured = os.environ.get("MOONSHINE_MODEL_PATH")
    if configured:
        return Path(configured)
    candidates = [
        ROOT / "models" / "small-streaming-en",
        Path.home() / "AppData" / "Local" / "moonshine_voice" / "moonshine_voice" / "Cache" / "download.moonshine.ai" / "model",
    ]
    for candidate in candidates:
        if candidate.name == "model":
            matches = sorted(candidate.glob("small-streaming-en/quantized_*"))
            if matches:
                return matches[-1]
        elif candidate.exists():
            return candidate
    return candidates[0]


MODEL_PATH = discover_model_path()
MODEL_ARCH_NAME = os.environ.get("MOONSHINE_MODEL_ARCH", "small-streaming")
ASR_ENGINE_NAME = (
    ("moonshine" if CLI_MODEL == "moonshine" else "sherpa")
    if CLI_MODEL
    else os.environ.get("ASR_ENGINE", "sherpa").strip().lower()
)
SHERPA_MODEL_PRESET = CLI_MODEL or os.environ.get("SHERPA_MODEL", "en-2023-06-26").strip().lower()
SHERPA_MODEL_OVERRIDE = None if CLI_MODEL else os.environ.get("SHERPA_MODEL_DIR")
if ASR_ENGINE_NAME == "sherpa" and not SHERPA_MODEL_OVERRIDE and SHERPA_MODEL_PRESET not in SHERPA_MODEL_PRESETS:
    raise ValueError(f"未知 SHERPA_MODEL：{SHERPA_MODEL_PRESET}，可选：{', '.join(SHERPA_MODEL_PRESETS)}")
SHERPA_MODEL_DIR = Path(
    SHERPA_MODEL_OVERRIDE or ROOT / "models" / SHERPA_MODEL_PRESETS.get(SHERPA_MODEL_PRESET, "")
)
SHERPA_NUM_THREADS = max(1, int(os.environ.get("SHERPA_NUM_THREADS", "2")))
SHERPA_PROVIDER = os.environ.get("SHERPA_PROVIDER", "cpu").strip().lower()
TARGET_SAMPLE_RATE = 16_000
MAX_AUDIO_FRAME_BYTES = 512 * 1024
LATENCY_LOG_ENABLED = os.environ.get("ASR_LATENCY_LOG", "1") != "0"
# 空闲心跳间隔：无音频时也定期向客户端推送 asr.heartbeat。
# 扩展的 MV3 service worker 空闲约 30s 会被浏览器回收（Chrome 116+ 收到 WS 消息会重置计时），
# 纯暂停/回看期间没有任何音频与字幕流量，必须由服务端主动发消息保活连接。
HEARTBEAT_INTERVAL_SECONDS = max(
    1.0, float(os.environ.get("ASR_HEARTBEAT_INTERVAL", "5"))
)
MOONSHINE_UPDATE_INTERVAL = max(
    0.25, float(os.environ.get("MOONSHINE_UPDATE_INTERVAL", "1.0"))
)
MOONSHINE_CONTEXT_WINDOW_SECONDS = max(
    0.0, float(os.environ.get("MOONSHINE_CONTEXT_WINDOW_SECONDS", "20"))
)
REALTIME_STALL_BACKLOG_SECONDS = max(
    3.0, float(os.environ.get("ASR_REALTIME_STALL_BACKLOG", "8"))
)
REALTIME_STALL_EVENT_AGE_SECONDS = max(
    3.0, float(os.environ.get("ASR_REALTIME_STALL_EVENT_AGE", "8"))
)
REALTIME_STALL_HOLD_SECONDS = max(
    1.0, float(os.environ.get("ASR_REALTIME_STALL_HOLD", "3"))
)
REALTIME_STALL_AUDIO_RMS = max(
    0.0005, float(os.environ.get("ASR_REALTIME_STALL_RMS", "0.003"))
)
REALTIME_STALL_COOLDOWN_SECONDS = max(
    5.0, float(os.environ.get("ASR_REALTIME_STALL_COOLDOWN", "15"))
)
REALTIME_WATCHDOG_ENABLED = os.environ.get("ASR_REALTIME_WATCHDOG", "1") != "0"
# 当前先进行纯实时链路验证。将 ASR_REALTIME_ONLY 设为 0 且
# ASR_CORRECTION_ENABLED 设为 1 才会启用修正进程，避免旧终端环境变量
# 意外开启第二个模型干扰实时延迟测试。
REALTIME_ONLY = os.environ.get("ASR_REALTIME_ONLY", "1") != "0"
CORRECTION_ENABLED = (
    not REALTIME_ONLY and os.environ.get("ASR_CORRECTION_ENABLED", "0") != "0"
)
CORRECTION_MAX_QUEUE = max(2, int(os.environ.get("ASR_CORRECTION_MAX_QUEUE", "8")))
CORRECTION_SEVERE_LAG_SECONDS = max(
    5.0, float(os.environ.get("ASR_CORRECTION_SEVERE_LAG", "20"))
)
CORRECTION_RING_SECONDS = max(15.0, float(os.environ.get("ASR_CORRECTION_RING_SECONDS", "60")))
CORRECTION_PAUSE_BACKLOG_MS = max(
    500.0, float(os.environ.get("ASR_CORRECTION_PAUSE_BACKLOG_MS", "2000"))
)
CORRECTION_PAUSE_EVENT_AGE_MS = max(
    1000.0, float(os.environ.get("ASR_CORRECTION_PAUSE_EVENT_AGE_MS", "3000"))
)

try:
    from moonshine_voice import ModelArch, Transcriber  # type: ignore
except ImportError:  # pragma: no cover - exercised when the optional package is absent
    try:
        from moonshine_voice.transcriber import ModelArch, Transcriber  # type: ignore
    except ImportError:
        ModelArch = None  # type: ignore
        Transcriber = None  # type: ignore

try:
    from .sherpa_engine import SherpaEngine
except ImportError:
    from sherpa_engine import SherpaEngine


app = FastAPI(title="Lingo Overlay ASR", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["chrome-extension://", "http://localhost", "http://127.0.0.1"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


class MoonshineEngine:
    """Single-session engine used for the first capture smoke test."""

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.pending_lock = threading.Lock()
        self.diagnostic_lock = threading.Lock()
        self.transcriber: Any = None
        self.last_lines: dict[str, tuple[str, bool, float]] = {}
        self.pending_lines: dict[str, dict[str, Any]] = {}
        self.audio_seconds = 0.0
        self.last_event_end = 0.0
        self.last_event_wall = 0.0
        self.event_count = 0
        self.last_pass_ms = 0.0
        self.pass_count = 0
        self.total_pass_ms = 0.0
        self.ready = False
        self.error: str | None = None
        self.context_seconds = 0.0
        self.stream_generation = 0
        self.stream_offset_seconds = 0.0
        self.recent_emissions: list[tuple[float, str]] = []
        self._load()

    def _load(self) -> None:
        if Transcriber is None or ModelArch is None:
            self.error = "缺少 moonshine-voice，请先安装：python -m pip install moonshine-voice"
            return
        if not MODEL_PATH.exists():
            self.error = (
                f"找不到模型目录：{MODEL_PATH}。请先执行："
                "python -m moonshine_voice.download --language en --model-arch 4"
            )
            return
        try:
            model_arch = getattr(ModelArch, "SMALL_STREAMING", None)
            if model_arch is None:
                model_arch = getattr(ModelArch, "SmallStreaming", 4)
            self.transcriber = Transcriber(
                model_path=str(MODEL_PATH),
                model_arch=model_arch,
                update_interval=MOONSHINE_UPDATE_INTERVAL,
            )
            load = getattr(self.transcriber, "load", None)
            if callable(load):
                load()
            # Stream.add_audio() 会按 Moonshine 自身的自适应节奏触发推理。
            # 通过事件回调拿结果，避免每个 100ms PCM 块都强制 update_transcription。
            self.transcriber.add_listener(self._on_transcript_event)
            stream = self.transcriber.get_default_stream()
            original_update = stream.update_transcription

            def timed_update(flags: int = 0) -> Any:
                started = time.perf_counter()
                try:
                    return original_update(flags)
                finally:
                    with self.diagnostic_lock:
                        self.last_pass_ms = (time.perf_counter() - started) * 1000.0
                        self.pass_count += 1
                        self.total_pass_ms += self.last_pass_ms

            stream.update_transcription = timed_update  # type: ignore[method-assign]
            self.ready = True
        except Exception as exc:  # pragma: no cover - depends on native runtime/model
            self.error = f"Moonshine 加载失败：{exc}"

    def start(self) -> None:
        if not self.ready:
            raise RuntimeError(self.error or "ASR 尚未就绪")
        with self.lock:
            self.last_lines.clear()
            with self.pending_lock:
                self.pending_lines.clear()
            with self.diagnostic_lock:
                self.audio_seconds = 0.0
                self.last_event_end = 0.0
                self.last_event_wall = 0.0
                self.event_count = 0
                self.last_pass_ms = 0.0
                self.pass_count = 0
                self.total_pass_ms = 0.0
                self.context_seconds = 0.0
                self.stream_generation += 1
                self.recent_emissions.clear()
                self.stream_offset_seconds = 0.0
            self.transcriber.start()

    def restart_stream(self) -> None:
        """重建流式 decoder，丢弃卡住的未完成上下文但保留会话连接。"""
        if not self.ready:
            raise RuntimeError(self.error or "ASR 尚未就绪")
        with self.lock:
            previous_audio_seconds = self.audio_seconds
            try:
                self.transcriber.stop()
            except Exception:
                pass
            self.last_lines.clear()
            with self.pending_lock:
                self.pending_lines.clear()
            with self.diagnostic_lock:
                self.audio_seconds = previous_audio_seconds
                self.last_event_end = 0.0
                self.last_event_wall = 0.0
                self.event_count = 0
                self.last_pass_ms = 0.0
                self.pass_count = 0
                self.total_pass_ms = 0.0
                self.context_seconds = 0.0
                self.stream_generation += 1
                self.recent_emissions.clear()
                self.stream_offset_seconds = previous_audio_seconds
            self.transcriber.start()

    def _roll_stream_locked(self) -> None:
        transcript = self.transcriber.stop()
        for line in list(getattr(transcript, "lines", []) or []):
            self._on_transcript_event(type("Event", (), {"line": line})())
        self.transcriber.start()
        self.context_seconds = 0.0
        self.stream_generation += 1
        self.stream_offset_seconds = self.audio_seconds

    def _on_transcript_event(self, event: Any) -> None:
        line = getattr(event, "line", None)
        if line is None:
            return
        payload = self._line_payload(line)
        if not payload["text"]:
            return
        payload["segmentId"] = f"moonshine-{self.stream_generation}-{payload['segmentId']}"
        normalized = " ".join(payload["text"].casefold().split())
        if payload["complete"]:
            for old_end, old_text in self.recent_emissions[-24:]:
                if abs(old_end - payload["end"]) < 1.5 and old_text == normalized:
                    return
            self.recent_emissions.append((payload["end"], normalized))
            self.recent_emissions = self.recent_emissions[-48:]
        with self.diagnostic_lock:
            self.last_event_end = max(self.last_event_end, float(payload["end"] or payload["start"] or 0.0))
            self.last_event_wall = time.time()
            self.event_count += 1
        key = payload["segmentId"] or f"{payload['start']:.6f}"
        with self.pending_lock:
            self.pending_lines[key] = payload

    def _drain_pending(self) -> list[dict[str, Any]]:
        with self.pending_lock:
            lines = list(self.pending_lines.values())
            self.pending_lines.clear()
        changed: list[dict[str, Any]] = []
        for payload in lines:
            key = payload["segmentId"]
            signature = (payload["text"], payload["complete"], payload["end"])
            if key and self.last_lines.get(key) == signature:
                continue
            if key:
                self.last_lines[key] = signature
            changed.append(payload)
        return list(reversed(changed))

    def stop(self) -> list[dict[str, Any]]:
        if self.transcriber is None:
            return []
        with self.lock:
            transcript = self.transcriber.stop()
        lines = list(getattr(transcript, "lines", []) or [])
        final_lines: list[dict[str, Any]] = []
        for line in lines:
            payload = self._line_payload(line)
            if not payload["text"] or not payload["complete"]:
                continue
            # 会话边界只保留 Moonshine 已明确 complete 的行；最后的 partial 直接丢弃。
            key = payload["segmentId"]
            if key:
                self.last_lines[key] = (payload["text"], True, payload["end"])
            final_lines.append(payload)
        return final_lines

    def _line_payload(self, line: Any) -> dict[str, Any]:
        start = self.stream_offset_seconds + float(getattr(line, "start_time", 0.0) or 0.0)
        duration = float(getattr(line, "duration", 0.0) or 0.0)
        text = str(getattr(line, "text", "") or "").strip()
        line_id = str(getattr(line, "line_id", getattr(line, "id", "")))
        complete = bool(getattr(line, "is_complete", False))
        return {
            "segmentId": line_id,
            "start": start,
            "end": start + max(0.0, duration),
            "text": text,
            "complete": complete,
        }

    def push(
        self,
        pcm16: bytes,
        *,
        absolute_start: float | None = None,
        absolute_end: float | None = None,
    ) -> list[dict[str, Any]]:
        if not self.ready:
            raise RuntimeError(self.error or "ASR 尚未就绪")
        samples = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
        if samples.size == 0:
            return []
        with self.lock:
            self.transcriber.add_audio(samples, TARGET_SAMPLE_RATE)
            audio_delta = samples.size / TARGET_SAMPLE_RATE
            with self.diagnostic_lock:
                self.audio_seconds += audio_delta
            self.context_seconds += samples.size / TARGET_SAMPLE_RATE
            if (
                MOONSHINE_CONTEXT_WINDOW_SECONDS > 0
                and self.context_seconds >= MOONSHINE_CONTEXT_WINDOW_SECONDS
            ):
                self._roll_stream_locked()
        return self._drain_pending()

    def diagnostics(self) -> dict[str, float | int]:
        with self.diagnostic_lock:
            audio_seconds = self.audio_seconds
            last_event_end = self.last_event_end
            last_event_wall = self.last_event_wall
            event_count = self.event_count
            last_pass_ms = self.last_pass_ms
            pass_count = self.pass_count
            total_pass_ms = self.total_pass_ms
        return {
            "audioSeconds": audio_seconds,
            "lastEventEnd": last_event_end,
            "eventAgeMs": (time.time() - last_event_wall) * 1000.0 if last_event_wall else 0.0,
            "eventCount": event_count,
            "lastPassMs": last_pass_ms,
            "passCount": pass_count,
            "totalPassMs": total_pass_ms,
            "transcriptBacklogMs": max(0.0, audio_seconds - last_event_end) * 1000.0,
        }


class PcmRingBuffer:
    """保存最近一段 16k PCM，供低优先级修正通道取样。"""

    def __init__(self, max_seconds: float) -> None:
        self.max_samples = max(1, int(max_seconds * TARGET_SAMPLE_RATE))
        self.samples = np.empty(0, dtype=np.int16)
        self.start_sample = 0
        self.total_samples = 0

    def clear(self) -> None:
        self.samples = np.empty(0, dtype=np.int16)
        self.start_sample = 0
        self.total_samples = 0

    def append(self, pcm16: bytes) -> None:
        incoming = np.frombuffer(pcm16, dtype="<i2")
        if incoming.size == 0:
            return
        self.samples = np.concatenate((self.samples, incoming))
        self.total_samples += int(incoming.size)
        if self.samples.size > self.max_samples:
            trim = int(self.samples.size - self.max_samples)
            self.samples = self.samples[trim:]
            self.start_sample += trim

    def extract(self, start_seconds: float, end_seconds: float) -> bytes | None:
        start = max(0, int(round(start_seconds * TARGET_SAMPLE_RATE)))
        end = max(start, int(round(end_seconds * TARGET_SAMPLE_RATE)))
        if start < self.start_sample or end > self.total_samples or end <= start:
            return None
        offset = start - self.start_sample
        return self.samples[offset:offset + (end - start)].astype("<i2", copy=False).tobytes()


@dataclass
class CorrectionTask:
    session_id: str
    generation: int
    segment_id: str
    start: float
    end: float
    text: str
    pcm16: bytes
    queued_at: float


class CorrectionManager:
    """异步修正通道：有界队列，严重落后时只丢弃最旧的一半。"""

    def __init__(self) -> None:
        self.condition = threading.Condition()
        self.queue: deque[CorrectionTask] = deque()
        self.active_session: str | None = None
        self.generation = 0
        self.latest_audio_end = 0.0
        self.latest_video_end = 0.0
        self.last_corrected_end = 0.0
        self.last_drop_at = 0.0
        self.realtime_backlog_ms = 0.0
        self.realtime_event_age_ms = 0.0
        self.realtime_event_count = 0
        self.last_pause_log_at = 0.0
        self.queued_segment_ids: set[str] = set()
        self.result_callback: Any = None
        self.engine_error: str | None = None
        self.process: Any = None
        self.process_context = mp.get_context("spawn")
        self.process_tasks: Any = None
        self.process_results: Any = None
        self.worker = threading.Thread(target=self._run, name="asr-correction", daemon=True)
        self.worker.start()

    def start_session(self, session_id: str, callback: Any) -> int:
        with self.condition:
            self.generation += 1
            self.active_session = session_id
            self.result_callback = callback
            self.queue.clear()
            self.queued_segment_ids.clear()
            self.latest_audio_end = 0.0
            self.latest_video_end = 0.0
            self.last_corrected_end = 0.0
            self.last_drop_at = 0.0
            self.realtime_backlog_ms = 0.0
            self.realtime_event_age_ms = 0.0
            self.realtime_event_count = 0
            self.last_pause_log_at = 0.0
            generation = self.generation
            self.condition.notify_all()
        if CORRECTION_ENABLED:
            print(
                f"[CORRECTION] session-start session={session_id[:8]} generation={generation} "
                f"maxQueue={CORRECTION_MAX_QUEUE} severeLag={CORRECTION_SEVERE_LAG_SECONDS:.1f}s",
                flush=True,
            )
        return generation

    def stop_session(self, session_id: str) -> None:
        with self.condition:
            if self.active_session != session_id:
                return
            dropped = len(self.queue)
            self.active_session = None
            self.result_callback = None
            self.queue.clear()
            self.queued_segment_ids.clear()
            self.condition.notify_all()
        if CORRECTION_ENABLED:
            print(
                f"[CORRECTION] session-stop session={session_id[:8]} droppedPending={dropped}",
                flush=True,
            )

    def update_audio_clock(self, audio_end: float, video_end: float | None = None) -> None:
        with self.condition:
            self.latest_audio_end = max(self.latest_audio_end, float(audio_end))
            if video_end is not None:
                self.latest_video_end = max(self.latest_video_end, float(video_end))

    def update_realtime_diagnostics(self, diagnostics: dict[str, float | int]) -> None:
        with self.condition:
            self.realtime_backlog_ms = float(diagnostics.get("transcriptBacklogMs", 0.0))
            self.realtime_event_age_ms = float(diagnostics.get("eventAgeMs", 0.0))
            self.realtime_event_count = int(diagnostics.get("eventCount", 0))
            self.condition.notify_all()

    def _realtime_blocked_locked(self) -> bool:
        # 只在实时通道已经产生过事件后启用积压保护，避免首句字幕尚未生成时
        # 修正线程永远无法启动。实时通道优先，积压超过阈值就暂停修正推理。
        return (
            self.realtime_event_count > 0
            and (
                self.realtime_backlog_ms >= CORRECTION_PAUSE_BACKLOG_MS
                or self.realtime_event_age_ms >= CORRECTION_PAUSE_EVENT_AGE_MS
            )
        )

    def enqueue(self, task: CorrectionTask) -> bool:
        if not CORRECTION_ENABLED or not task.segment_id or not task.pcm16:
            return False
        with self.condition:
            if task.session_id != self.active_session or task.generation != self.generation:
                return False
            if task.segment_id in self.queued_segment_ids:
                print(
                    f"[CORRECTION] duplicate-skip segment={task.segment_id} generation={task.generation}",
                    flush=True,
                )
                return False
            self.queue.append(task)
            self.queued_segment_ids.add(task.segment_id)
            queue_len = len(self.queue)
            lag = max(0.0, self.latest_audio_end - self.last_corrected_end)
            if queue_len > CORRECTION_MAX_QUEUE or (
                queue_len >= 2
                and lag >= CORRECTION_SEVERE_LAG_SECONDS
                and time.monotonic() - self.last_drop_at >= 1.0
            ):
                self._drop_oldest_half_locked("queue-limit" if queue_len > CORRECTION_MAX_QUEUE else "severe-lag")
            self.condition.notify_all()
            print(
                f"[CORRECTION] enqueue segment={task.segment_id} range={task.start:.2f}-{task.end:.2f}s "
                f"queue={len(self.queue)} lag={lag:.2f}s",
                flush=True,
            )
            return True

    def _drop_oldest_half_locked(self, reason: str) -> None:
        count = len(self.queue)
        if count < 2:
            return
        # 保留较新的 ceil(n/2) 个窗口，丢弃最旧的 floor(n/2) 个窗口。
        drop_count = count // 2
        dropped: list[CorrectionTask] = []
        for _ in range(drop_count):
            dropped.append(self.queue.popleft())
        for task in dropped:
            self.queued_segment_ids.discard(task.segment_id)
        self.last_drop_at = time.monotonic()
        first = dropped[0]
        last = dropped[-1]
        print(
            f"[CORRECTION] drop-oldest-half reason={reason} dropped={len(dropped)} "
            f"kept={len(self.queue)} droppedRange={first.start:.2f}-{last.end:.2f}s "
            f"next={self.queue[0].start:.2f}-{self.queue[0].end:.2f}s",
            flush=True,
        )
        if self.result_callback and self.active_session:
            self.result_callback({
                "type": "asr.correction",
                "sessionId": self.active_session,
                "event": "drop-oldest-half",
                "reason": reason,
                "dropped": len(dropped),
                "kept": len(self.queue),
                "droppedStart": first.start,
                "droppedEnd": last.end,
                "nextStart": self.queue[0].start,
                "nextEnd": self.queue[0].end,
                "lagMs": max(0.0, self.latest_audio_end - self.last_corrected_end) * 1000.0,
            })

    def _ensure_process(self) -> None:
        if self.process is not None and self.process.is_alive():
            return
        if self.engine_error:
            raise RuntimeError(self.engine_error)
        try:
            try:
                from .correction_worker import worker_main
            except ImportError:
                from correction_worker import worker_main
            model_arch = getattr(ModelArch, "SMALL_STREAMING", None)
            if model_arch is None:
                model_arch = getattr(ModelArch, "SmallStreaming", 4)
            model_arch_value = int(getattr(model_arch, "value", model_arch))
            self.process_tasks = self.process_context.Queue(maxsize=1)
            self.process_results = self.process_context.Queue(maxsize=1)
            self.process = self.process_context.Process(
                target=worker_main,
                args=(self.process_tasks, self.process_results, str(MODEL_PATH), model_arch_value),
                name="asr-correction-process",
            )
            self.process.daemon = True
            self.process.start()
            print(f"[CORRECTION] process-start pid={self.process.pid}", flush=True)
        except Exception as exc:
            self.engine_error = f"修正进程启动失败：{type(exc).__name__}: {exc}"
            print(f"[CORRECTION] process-disabled error={self.engine_error}", flush=True)
            raise RuntimeError(self.engine_error) from exc

    def _run(self) -> None:
        while True:
            with self.condition:
                while (
                    not self.queue
                    or self.active_session is None
                    or not CORRECTION_ENABLED
                    or self._realtime_blocked_locked()
                ):
                    if self.queue and self.active_session is not None and self._realtime_blocked_locked():
                        now = time.monotonic()
                        if now - self.last_pause_log_at >= 2.0:
                            self.last_pause_log_at = now
                            print(
                                f"[CORRECTION] paused realtime-priority backlog={self.realtime_backlog_ms:.0f}ms "
                                f"eventAge={self.realtime_event_age_ms:.0f}ms queue={len(self.queue)}",
                                flush=True,
                            )
                    self.condition.wait(timeout=1.0)
                task = self.queue.popleft()
                self.queued_segment_ids.discard(task.segment_id)
                callback = self.result_callback
                active_session = self.active_session
                generation = self.generation
            if task.session_id != active_session or task.generation != generation:
                print(f"[CORRECTION] stale-skip segment={task.segment_id}", flush=True)
                continue
            started = time.perf_counter()
            try:
                self._ensure_process()
                self.process_tasks.put({
                    "segmentId": task.segment_id,
                    "pcm16": task.pcm16,
                })
                while True:
                    try:
                        result = self.process_results.get(timeout=0.5)
                        break
                    except queue.Empty:
                        if self.process is None or not self.process.is_alive():
                            raise RuntimeError("修正进程已退出")
                elapsed_ms = float(result.get("inferenceMs") or ((time.perf_counter() - started) * 1000.0))
                if not result.get("ok"):
                    raise RuntimeError(str(result.get("error") or "修正进程返回失败"))
                corrected = str(result.get("text") or "").strip()
                with self.condition:
                    self.last_corrected_end = max(self.last_corrected_end, task.end)
                    lag = max(0.0, self.latest_audio_end - self.last_corrected_end)
                if not corrected or corrected == task.text:
                    print(
                        f"[CORRECTION] done segment={task.segment_id} unchanged={not corrected or corrected == task.text} "
                        f"inference={elapsed_ms:.0f}ms lag={lag:.2f}s",
                        flush=True,
                    )
                    continue
                print(
                    f"[CORRECTION] done segment={task.segment_id} inference={elapsed_ms:.0f}ms "
                    f"lag={lag:.2f}s textChanged=1",
                    flush=True,
                )
                if callback:
                    callback({
                        "type": "subtitle.revise",
                        "sessionId": task.session_id,
                        "segmentId": task.segment_id,
                        "start": task.start,
                        "end": task.end,
                        "text": corrected,
                        "complete": True,
                        "version": 1,
                        "correctionInferenceMs": elapsed_ms,
                        "correctionLagMs": lag * 1000.0,
                    })
            except Exception as exc:
                elapsed_ms = (time.perf_counter() - started) * 1000.0
                if self.process is not None and not self.process.is_alive():
                    self.engine_error = f"修正进程退出，exitcode={self.process.exitcode}"
                print(
                    f"[CORRECTION] failed segment={task.segment_id} inference={elapsed_ms:.0f}ms "
                    f"error={type(exc).__name__}: {exc}",
                    flush=True,
                )


class StreamingResampler:
    """线性流式重采样，保留跨 PCM 帧的相位，统一送入 16k ASR。"""

    def __init__(self, input_rate: int, target_rate: int = TARGET_SAMPLE_RATE) -> None:
        self.target_rate = target_rate
        self.input_rate = 0
        self.step = 1.0
        self.buffer = np.empty(0, dtype=np.float32)
        self.phase = 0.0
        self.set_rate(input_rate)

    def set_rate(self, input_rate: int) -> None:
        rate = int(input_rate or self.target_rate)
        if rate < 8_000 or rate > 192_000:
            raise ValueError(f"不支持的输入采样率：{rate}")
        self.input_rate = rate
        self.step = rate / self.target_rate
        self.buffer = np.empty(0, dtype=np.float32)
        self.phase = 0.0

    def process(self, samples: np.ndarray) -> np.ndarray:
        if self.input_rate == self.target_rate:
            return samples.astype(np.float32, copy=False)
        if samples.size == 0:
            return np.empty(0, dtype=np.float32)
        self.buffer = np.concatenate((self.buffer, samples.astype(np.float32, copy=False)))
        if self.buffer.size < 2:
            return np.empty(0, dtype=np.float32)

        last_position = self.buffer.size - 1
        positions = np.arange(self.phase, last_position, self.step, dtype=np.float64)
        if positions.size == 0:
            return np.empty(0, dtype=np.float32)

        axis = np.arange(self.buffer.size, dtype=np.float64)
        output = np.interp(positions, axis, self.buffer).astype(np.float32)
        next_phase = float(positions[-1] + self.step)
        consumed = int(next_phase)
        if consumed > 0:
            self.buffer = self.buffer[consumed:]
            next_phase -= consumed
        self.phase = next_phase
        return output


if ASR_ENGINE_NAME == "sherpa":
    engine = SherpaEngine(
        SHERPA_MODEL_DIR,
        num_threads=SHERPA_NUM_THREADS,
        provider=SHERPA_PROVIDER,
    )
    ACTIVE_MODEL_NAME = f"sherpa-onnx:{SHERPA_MODEL_DIR.name}"
else:
    engine = MoonshineEngine()
    ACTIVE_MODEL_NAME = f"moonshine:{MODEL_ARCH_NAME}"
correction_manager = CorrectionManager()
active_session: str | None = None
_ws_socket: WebSocket | None = None  # 供 /asr/stop 兜底强制断开


@app.get("/asr/stop")
async def asr_stop() -> dict[str, Any]:
    """兜底接口：强制结束当前 ASR 会话（扩展停止/页面导航时调用）"""
    global _ws_socket
    if _ws_socket is not None:
        try:
            await _ws_socket.close(code=1000)
        except Exception:
            pass
        return {"ok": True, "stopped": True, "sessionId": active_session}
    return {"ok": True, "stopped": False, "hint": "无活动会话"}


@app.get("/health")
async def health() -> dict[str, Any]:
    with correction_manager.condition:
        correction_queue_size = len(correction_manager.queue)
        correction_lag = max(
            0.0,
            correction_manager.latest_audio_end - correction_manager.last_corrected_end,
        )
    return {
        "ok": True,
        "asrReady": engine.ready,
        "asrError": engine.error,
        "model": ACTIVE_MODEL_NAME,
        "modelPath": str(SHERPA_MODEL_DIR if ASR_ENGINE_NAME == "sherpa" else MODEL_PATH),
        "realtimeOnly": REALTIME_ONLY,
        "correctionEnabled": CORRECTION_ENABLED,
        "correctionQueueSize": correction_queue_size,
        "correctionLagSeconds": correction_lag,
        "correctionRealtimeBacklogMs": correction_manager.realtime_backlog_ms,
        "correctionRealtimePaused": correction_manager._realtime_blocked_locked(),
        "correctionProcessAlive": bool(
            correction_manager.process is not None and correction_manager.process.is_alive()
        ),
        "correctionError": correction_manager.engine_error,
        "realtimeWatchdog": REALTIME_WATCHDOG_ENABLED,
    }


@app.websocket("/ws")
async def websocket_asr(websocket: WebSocket) -> None:
    global active_session, _ws_socket
    await websocket.accept()
    session_id = uuid.uuid4().hex
    if active_session is not None:
        await websocket.send_json({"type": "error", "error": "当前测试服务只允许一个 ASR 会话"})
        await websocket.close(code=1013)
        return
    active_session = session_id
    _ws_socket = websocket
    started = False
    disconnect_received = False
    event_loop = asyncio.get_running_loop()
    correction_out: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
    correction_generation = 0
    pcm_ring = PcmRingBuffer(CORRECTION_RING_SECONDS)
    correction_enqueued: set[str] = set()
    input_sample_rate = TARGET_SAMPLE_RATE
    resampler = StreamingResampler(TARGET_SAMPLE_RATE)
    input_audio_seconds = 0.0
    first_video_start: float | None = None
    last_video_end: float | None = None
    first_capture_wall_ms: float | None = None
    last_capture_wall_ms: float | None = None
    last_latency_log_video = -1.0
    last_audio_rms = 0.0
    last_audio_peak = 0.0
    realtime_stall_since: float | None = None
    last_stall_log_at = 0.0

    async def correction_sender() -> None:
        while True:
            payload = await correction_out.get()
            if payload.get("sessionId") != session_id or payload.get("generation") != correction_generation:
                continue
            payload.pop("sessionId", None)
            payload.pop("generation", None)
            try:
                await websocket.send_json(payload)
            except Exception:
                return

    correction_sender_task = asyncio.create_task(correction_sender())

    async def heartbeat_sender() -> None:
        # 方案2：空闲期间定期推送心跳。发送本身即重置扩展 service worker 的空闲计时，
        # 与 correction_sender 共用同一 websocket 的并发发送模式。
        while True:
            await asyncio.sleep(HEARTBEAT_INTERVAL_SECONDS)
            try:
                await websocket.send_json({"type": "asr.heartbeat", "started": started})
            except Exception:
                return

    heartbeat_sender_task = asyncio.create_task(heartbeat_sender())

    def on_correction_result(payload: dict[str, Any]) -> None:
        if not started:
            return
        payload["generation"] = correction_generation
        try:
            event_loop.call_soon_threadsafe(correction_out.put_nowait, payload)
        except RuntimeError:
            pass

    def enqueue_corrections(lines: list[dict[str, Any]]) -> None:
        if not CORRECTION_ENABLED:
            return
        for line in lines:
            if not line.get("complete"):
                continue
            segment_id = str(line.get("segmentId") or "")
            if not segment_id or segment_id in correction_enqueued:
                continue
            start = max(0.0, float(line.get("start") or 0.0) - 0.25)
            end = min(
                float(line.get("end") or line.get("start") or 0.0) + 0.25,
                pcm_ring.total_samples / TARGET_SAMPLE_RATE,
            )
            pcm16 = pcm_ring.extract(start, end)
            if not pcm16:
                print(
                    f"[CORRECTION] audio-unavailable segment={segment_id} range={start:.2f}-{end:.2f}s "
                    f"ring={pcm_ring.start_sample / TARGET_SAMPLE_RATE:.2f}-"
                    f"{pcm_ring.total_samples / TARGET_SAMPLE_RATE:.2f}s",
                    flush=True,
                )
                continue
            correction_enqueued.add(segment_id)
            correction_manager.enqueue(CorrectionTask(
                session_id=session_id,
                generation=correction_generation,
                segment_id=segment_id,
                start=float(line.get("start") or 0.0),
                end=float(line.get("end") or line.get("start") or 0.0),
                text=str(line.get("text") or ""),
                pcm16=pcm16,
                queued_at=time.monotonic(),
            ))

    def log_realtime_stall(diagnostics: dict[str, float | int]) -> None:
        nonlocal realtime_stall_since, last_stall_log_at
        if not started or not REALTIME_ONLY or not REALTIME_WATCHDOG_ENABLED:
            realtime_stall_since = None
            return
        backlog_seconds = float(diagnostics.get("transcriptBacklogMs", 0.0)) / 1000.0
        event_age_seconds = float(diagnostics.get("eventAgeMs", 0.0)) / 1000.0
        event_count = int(diagnostics.get("eventCount", 0))
        speech_present = last_audio_rms >= REALTIME_STALL_AUDIO_RMS or last_audio_peak >= REALTIME_STALL_AUDIO_RMS * 4
        stalled = (
            event_count > 0
            and speech_present
            and backlog_seconds >= REALTIME_STALL_BACKLOG_SECONDS
            and event_age_seconds >= REALTIME_STALL_EVENT_AGE_SECONDS
        )
        now = time.monotonic()
        if not stalled:
            realtime_stall_since = None
            return
        if realtime_stall_since is None:
            realtime_stall_since = now
            print(
                f"[ASR_WATCHDOG] stall-start backlog={backlog_seconds:.1f}s "
                f"eventAge={event_age_seconds:.1f}s rms={last_audio_rms:.5f} peak={last_audio_peak:.5f}",
                flush=True,
            )
            return
        if now - realtime_stall_since < REALTIME_STALL_HOLD_SECONDS:
            return
        if now - last_stall_log_at < REALTIME_STALL_COOLDOWN_SECONDS:
            return
        last_stall_log_at = now
        print(
            f"[ASR_WATCHDOG] stall backlog={backlog_seconds:.1f}s eventAge={event_age_seconds:.1f}s",
            flush=True,
        )

    async def send_state(state: str, detail: str = "") -> None:
        try:
            await websocket.send_json({"type": "asr.state", "state": state, "detail": detail})
        except Exception:
            pass

    try:
        await send_state("connected")
        while True:
            message = await websocket.receive()
            if message.get("type") == "websocket.disconnect":
                disconnect_received = True
                break
            if message.get("text") is not None:
                try:
                    control = json.loads(message["text"])
                except json.JSONDecodeError:
                    # 防御：非 JSON 文本帧（如 "[object Object]"）不崩服务、不断连
                    print(f"[ASR] 无效 text 帧({len(message['text'])}B): {message['text'][:60]!r}", flush=True)
                    await websocket.send_json({"type": "error", "error": "无效的文本消息，期望 JSON 控制消息"})
                    continue
                if control.get("type") == "client.log":
                    print(f"[EXTENSION] {control.get('message', '')}", flush=True)
                    continue
                if control.get("type") == "session.start":
                    print(f"[ASR_SESSION] start id={session_id[:8]} sampleRate={control.get('sampleRate')}", flush=True)
                    if not engine.ready:
                        await websocket.send_json({"type": "error", "error": engine.error or "ASR 未就绪"})
                        continue
                    try:
                        input_sample_rate = int(control.get("sampleRate") or TARGET_SAMPLE_RATE)
                        resampler.set_rate(input_sample_rate)
                        await send_state("starting", f"输入采样率 {input_sample_rate}Hz")
                        if started:
                            # 视频跳转触发的同连接流重置：先停掉旧流丢弃未完成上下文，
                            # 但不关闭 WS。时间轴按 engine.start() 从零计数，
                            # 与客户端 re-anchor（beginRecognitionSession）配对。
                            print(f"[ASR_SESSION] reset id={session_id[:8]}（保持连接）", flush=True)
                            await asyncio.to_thread(engine.stop)
                        await asyncio.to_thread(engine.start)
                        pcm_ring.clear()
                        correction_enqueued.clear()
                        correction_generation = (
                            correction_manager.start_session(session_id, on_correction_result)
                            if CORRECTION_ENABLED
                            else 0
                        )
                        started = True
                        await websocket.send_json({
                            "type": "session.ready",
                            "sessionId": session_id,
                            "model": ACTIVE_MODEL_NAME,
                            "inputSampleRate": input_sample_rate,
                            "sampleRate": TARGET_SAMPLE_RATE,
                        })
                        await send_state("running", f"{input_sample_rate}Hz → {TARGET_SAMPLE_RATE}Hz")
                    except Exception as exc:
                        await send_state("error", str(exc))
                        await websocket.send_json({"type": "error", "error": str(exc)})
                elif control.get("type") in {"session.config", "audio.config"}:
                    try:
                        input_sample_rate = int(control.get("sampleRate") or input_sample_rate)
                        resampler.set_rate(input_sample_rate)
                        await websocket.send_json({
                            "type": "session.configured",
                            "inputSampleRate": input_sample_rate,
                            "sampleRate": TARGET_SAMPLE_RATE,
                        })
                        await send_state("running", f"采样率已更新：{input_sample_rate}Hz → {TARGET_SAMPLE_RATE}Hz")
                    except Exception as exc:
                        await send_state("error", str(exc))
                        await websocket.send_json({"type": "error", "error": str(exc)})
                elif control.get("type") == "audio.meta":
                    video_start = float(control.get("videoStart") or 0.0)
                    video_end = float(control.get("videoEnd") or video_start)
                    capture_wall_ms = float(control.get("captureWallMs") or 0.0)
                    if first_video_start is None:
                        first_video_start = video_start
                        first_capture_wall_ms = capture_wall_ms if capture_wall_ms > 0 else None
                    last_video_end = video_end
                    last_capture_wall_ms = capture_wall_ms if capture_wall_ms > 0 else last_capture_wall_ms
                    pending_audio_meta = {
                        "videoStart": video_start,
                        "videoEnd": video_end,
                        "captureWallMs": capture_wall_ms,
                    }
                elif control.get("type") == "session.stop":
                    print(f"[ASR_SESSION] stop id={session_id[:8]} reason={control.get('reason', 'client')}", flush=True)
                    if started:
                        final_lines = await asyncio.to_thread(engine.stop)
                        started = False
                        correction_manager.stop_session(session_id)
                        for line in final_lines:
                            await websocket.send_json({
                                "type": "subtitle.final",
                                **line,
                            })
                    await send_state("stopped", "客户端停止")
                    break
                continue

            data = message.get("bytes")
            if not data or not started:
                continue
            frame_meta = pending_audio_meta
            pending_audio_meta = None
            try:
                if len(data) > MAX_AUDIO_FRAME_BYTES:
                    raise ValueError(f"音频帧过大：{len(data)} bytes")
                if len(data) % 2:
                    raise ValueError("PCM16 音频帧长度必须为偶数")

                input_samples = np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768.0
                normalized = resampler.process(input_samples)
                if normalized.size == 0:
                    continue
                normalized_pcm16 = np.clip(normalized * 32768.0, -32768, 32767).astype("<i2").tobytes()
                last_audio_rms = float(np.sqrt(np.mean(np.square(normalized), dtype=np.float64))) if normalized.size else 0.0
                last_audio_peak = float(np.max(np.abs(normalized))) if normalized.size else 0.0
                if CORRECTION_ENABLED:
                    pcm_ring.append(normalized_pcm16)
                input_audio_seconds += normalized.size / TARGET_SAMPLE_RATE
                inference_started = time.perf_counter()
                absolute_start = (
                    float(frame_meta.get("videoStart"))
                    if frame_meta and frame_meta.get("videoStart") is not None
                    else None
                )
                absolute_end = (
                    float(frame_meta.get("videoEnd"))
                    if frame_meta and frame_meta.get("videoEnd") is not None
                    else None
                )
                lines = await asyncio.to_thread(
                    engine.push,
                    normalized_pcm16,
                    absolute_start=absolute_start,
                    absolute_end=absolute_end,
                )
                inference_ms = (time.perf_counter() - inference_started) * 1000.0
                engine_diag = engine.diagnostics()
                log_realtime_stall(engine_diag)
                if CORRECTION_ENABLED:
                    correction_manager.update_audio_clock(input_audio_seconds, last_video_end)
                    correction_manager.update_realtime_diagnostics(engine_diag)
                    enqueue_corrections(lines)
                if LATENCY_LOG_ENABLED and last_video_end is not None and first_video_start is not None:
                    if last_video_end - last_latency_log_video >= 1.0:
                        now_wall = time.time()
                        capture_elapsed = max(0.0, last_video_end - first_video_start)
                        server_elapsed = max(0.0, now_wall - (first_capture_wall_ms / 1000.0)) if first_capture_wall_ms else 0.0
                        server_lag_ms = (server_elapsed - capture_elapsed) * 1000.0 if first_capture_wall_ms else 0.0
                        capture_age_ms = now_wall * 1000.0 - (last_capture_wall_ms or now_wall * 1000.0)
                        print(
                            f"[ASR_LATENCY] videoEnd={last_video_end:.2f}s input={input_audio_seconds:.2f}s "
                            f"wallOffset={server_lag_ms:+.0f}ms captureAge={capture_age_ms:.0f}ms "
                            f"push={inference_ms:.0f}ms pass={engine_diag['lastPassMs']:.0f}ms/{engine_diag['passCount']} "
                            f"transcriptBacklog={engine_diag['transcriptBacklogMs']:.0f}ms "
                            f"eventAge={engine_diag['eventAgeMs']:.0f}ms events={engine_diag['eventCount']} "
                            f"rms={last_audio_rms:.5f} peak={last_audio_peak:.5f}",
                            flush=True,
                        )
                        await websocket.send_json({
                            "type": "asr.latency",
                            "videoEnd": last_video_end,
                            "inputAudioSeconds": input_audio_seconds,
                            "serverLagMs": server_lag_ms,
                            "wallOffsetMs": server_lag_ms,
                            "captureAgeMs": capture_age_ms,
                            "inferenceMs": inference_ms,
                            "pushMs": inference_ms,
                            "lastPassMs": engine_diag["lastPassMs"],
                            "passCount": engine_diag["passCount"],
                            "totalPassMs": engine_diag["totalPassMs"],
                            "transcriptBacklogMs": engine_diag["transcriptBacklogMs"],
                            "transcriptEventAgeMs": engine_diag["eventAgeMs"],
                            "transcriptEventCount": engine_diag["eventCount"],
                            "transcriptLastEventEnd": engine_diag["lastEventEnd"],
                            "audioRms": last_audio_rms,
                            "audioPeak": last_audio_peak,
                        })
                        last_latency_log_video = last_video_end
                for line in lines:
                    await websocket.send_json({
                        "type": "subtitle.final" if line["complete"] else "subtitle.partial",
                        **line,
                    })
            except WebSocketDisconnect:
                disconnect_received = True
                break
            except Exception as exc:
                await send_state("error", str(exc))
                await websocket.send_json({"type": "error", "error": str(exc)})
    except WebSocketDisconnect:
        disconnect_received = True
    finally:
        correction_manager.stop_session(session_id)
        correction_sender_task.cancel()
        heartbeat_sender_task.cancel()
        if disconnect_received:
            await send_state("disconnected")
        if started:
            try:
                await asyncio.to_thread(engine.stop)
            except Exception:
                pass
        if active_session == session_id:
            active_session = None
        if _ws_socket is websocket:
            _ws_socket = None
    if not disconnect_received:
        await websocket.close()


if __name__ == "__main__":
    import logging
    import uvicorn

    host = os.environ.get("ASR_HOST", "127.0.0.1")
    port = int(os.environ.get("ASR_PORT", "8765"))
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    print(f"[ASR] engine={ASR_ENGINE_NAME} model={ACTIVE_MODEL_NAME}", flush=True)
    print(
        f"[ASR] modelPath={SHERPA_MODEL_DIR if ASR_ENGINE_NAME == 'sherpa' else MODEL_PATH} "
        f"threads={SHERPA_NUM_THREADS if ASR_ENGINE_NAME == 'sherpa' else 'native'} "
        f"provider={SHERPA_PROVIDER if ASR_ENGINE_NAME == 'sherpa' else 'native'}",
        flush=True,
    )
    print(f"[ASR] ready={engine.ready} error={engine.error}", flush=True)
    print(
        f"[ASR] realtimeOnly={REALTIME_ONLY} correction enabled={CORRECTION_ENABLED} maxQueue={CORRECTION_MAX_QUEUE} "
        f"severeLag={CORRECTION_SEVERE_LAG_SECONDS:.1f}s ring={CORRECTION_RING_SECONDS:.1f}s "
        f"watchdogEnabled={REALTIME_WATCHDOG_ENABLED} updateInterval={MOONSHINE_UPDATE_INTERVAL:.2f}s watchdog="
        f"{REALTIME_STALL_BACKLOG_SECONDS:.1f}s/{REALTIME_STALL_EVENT_AGE_SECONDS:.1f}s",
        flush=True,
    )
    print(f"[ASR] listening on http://{host}:{port}", flush=True)
    try:
        uvicorn.run(
            app,
            host=host,
            port=port,
            reload=False,
            log_level="info",
            access_log=True,
        )
    except Exception as exc:
        print(f"[ASR] failed to start: {type(exc).__name__}: {exc}", flush=True)
        raise
