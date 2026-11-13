"""将 stdout/stderr 同时写入终端和 ASR/logs/asr.log。"""

from __future__ import annotations

import os
import sys
import threading
from pathlib import Path
from typing import TextIO


class TeeStream:
    def __init__(self, console: TextIO, file_stream: TextIO) -> None:
        self.console = console
        self.file_stream = file_stream
        self.lock = threading.Lock()

    def write(self, value: str) -> int:
        with self.lock:
            written = self.console.write(value)
            self.console.flush()
            self.file_stream.write(value)
            self.file_stream.flush()
            return written

    def flush(self) -> None:
        with self.lock:
            self.console.flush()
            self.file_stream.flush()

    def isatty(self) -> bool:
        return self.console.isatty()

    def fileno(self) -> int:
        return self.console.fileno()

    @property
    def encoding(self) -> str:
        return getattr(self.console, "encoding", "utf-8")


def install_file_logging(root: Path) -> Path:
    """安装一次进程级 stdout/stderr tee，返回日志文件路径。"""

    log_dir = root / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    log_path = log_dir / "asr.log"
    if os.environ.get("ASR_FILE_LOG", "1") == "0":
        return log_path

    marker = "_asr_tee_stream"
    if getattr(sys.stdout, marker, False):
        return log_path

    file_stream = log_path.open("a", encoding="utf-8", buffering=1)
    stdout_tee = TeeStream(sys.stdout, file_stream)
    stderr_tee = TeeStream(sys.stderr, file_stream)
    setattr(stdout_tee, marker, True)
    setattr(stderr_tee, marker, True)
    sys.stdout = stdout_tee  # type: ignore[assignment]
    sys.stderr = stderr_tee  # type: ignore[assignment]
    print(f"[LOG] file={log_path} pid={os.getpid()}", flush=True)
    return log_path
