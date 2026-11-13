"""独立进程中的字幕修正 worker。

该模块不能导入 server.py，避免 Windows spawn 子进程重新启动 ASR 服务。
父进程通过 multiprocessing.Queue 发送一个字幕段的 PCM，worker 返回修正文本。
"""

from __future__ import annotations

import os
import time
import ctypes
from pathlib import Path
from typing import Any

import numpy as np

try:
    from .logging_utils import install_file_logging
except ImportError:
    from logging_utils import install_file_logging

install_file_logging(Path(__file__).resolve().parent)


def _set_low_priority() -> None:
    """尽量降低修正进程优先级，避免抢占实时 ASR。"""

    try:
        if os.name == "nt":
            # BELOW_NORMAL_PRIORITY_CLASS = 0x00004000
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.GetCurrentProcess.restype = ctypes.c_void_p
            kernel32.SetPriorityClass.argtypes = [ctypes.c_void_p, ctypes.c_uint32]
            kernel32.SetPriorityClass.restype = ctypes.c_int
            handle = kernel32.GetCurrentProcess()
            if not kernel32.SetPriorityClass(handle, 0x00004000):
                raise OSError(ctypes.get_last_error(), "SetPriorityClass failed")
        else:
            os.nice(10)
    except Exception as exc:
        print(f"[CORRECTION_PROCESS] priority unchanged: {exc}", flush=True)


def worker_main(task_queue: Any, result_queue: Any, model_path: str, model_arch_value: int) -> None:
    """子进程入口。模型只在子进程中加载一次。"""

    _set_low_priority()
    try:
        from moonshine_voice import ModelArch, Transcriber  # type: ignore

        print(
            f"[CORRECTION_PROCESS] pid={os.getpid()} loading model={model_path}",
            flush=True,
        )
        engine = Transcriber(
            model_path=str(Path(model_path)),
            model_arch=ModelArch(model_arch_value),
            update_interval=max(0.25, float(os.environ.get("MOONSHINE_UPDATE_INTERVAL", "1.0"))),
        )
        load = getattr(engine, "load", None)
        if callable(load):
            load()
        print(f"[CORRECTION_PROCESS] pid={os.getpid()} model-ready", flush=True)
    except Exception as exc:
        message = f"修正进程模型加载失败：{type(exc).__name__}: {exc}"
        print(f"[CORRECTION_PROCESS] {message}", flush=True)
        while True:
            task = task_queue.get()
            if task is None:
                return
            result_queue.put({"ok": False, "error": message, "segmentId": task.get("segmentId")})

    while True:
        task = task_queue.get()
        if task is None:
            print(f"[CORRECTION_PROCESS] pid={os.getpid()} stopping", flush=True)
            return
        started = time.perf_counter()
        segment_id = str(task.get("segmentId") or "")
        try:
            pcm16 = task.get("pcm16") or b""
            samples = np.frombuffer(pcm16, dtype="<i2").astype(np.float32) / 32768.0
            transcript = engine.transcribe_without_streaming(samples.tolist(), 16_000)
            lines = list(getattr(transcript, "lines", []) or [])
            corrected = " ".join(
                str(getattr(line, "text", "") or "").strip()
                for line in lines
                if str(getattr(line, "text", "") or "").strip()
            ).strip()
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            result_queue.put({
                "ok": True,
                "segmentId": segment_id,
                "text": corrected,
                "inferenceMs": elapsed_ms,
            })
        except Exception as exc:
            elapsed_ms = (time.perf_counter() - started) * 1000.0
            result_queue.put({
                "ok": False,
                "segmentId": segment_id,
                "error": f"{type(exc).__name__}: {exc}",
                "inferenceMs": elapsed_ms,
            })
