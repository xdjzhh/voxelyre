"""Server-controlled Qwen Omni Realtime WebSocket relay.

The browser talks only to this service. The service owns the Qwen WebSocket,
forwards audio and model events, and can close the Qwen connection from an
authenticated HTTP endpoint.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import math
import os
import sys
import time
import uuid
from array import array
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import websockets
from dotenv import load_dotenv
from fastapi import FastAPI, Header, HTTPException, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware


ROOT = Path(__file__).resolve().parent
LOG_DIR = ROOT / "logs"
LOG_DIR.mkdir(parents=True, exist_ok=True)
LOG_FILE = LOG_DIR / "realtime-talk.log"

# Keep logs visible in the terminal and persist them for post-mortem debugging.
logging.basicConfig(
    level=os.getenv("REALTIME_TALK_LOG_LEVEL", "INFO"),
    format="%(asctime)s %(levelname)s %(name)s %(message)s",
    handlers=[
        logging.StreamHandler(),
        logging.FileHandler(LOG_FILE, encoding="utf-8"),
    ],
)
logger = logging.getLogger("realtime-talk")


def pcm16_levels(data: bytes) -> tuple[float, float]:
    """Return RMS and peak for a little-endian mono PCM16 frame."""
    if not data or len(data) < 2:
        return 0.0, 0.0
    values = array("h")
    values.frombytes(data[: len(data) - (len(data) % 2)])
    if sys.byteorder != "little":
        values.byteswap()
    if not values:
        return 0.0, 0.0
    peak = max(abs(value) for value in values) / 32768.0
    rms = math.sqrt(sum(value * value for value in values) / len(values)) / 32768.0
    return rms, peak

# Load only the real local environment file. `.env.example` is intentionally
# ignored so a template or checked-in example can never become a credential
# source by accident. Existing process variables take precedence.
load_dotenv(ROOT / ".env", override=False)

MODEL = os.getenv("QWEN_REALTIME_MODEL", "qwen3.8-omni-flash-realtime").strip()
REGION = os.getenv("QWEN_REALTIME_REGION", "cn-beijing").strip()
WORKSPACE_ID = os.getenv("QWEN_WORKSPACE_ID", "").strip()
API_KEY = os.getenv("DASHSCOPE_API_KEY", "").strip()
SHARED_TOKEN = os.getenv("REALTIME_TALK_SHARED_TOKEN", "").strip()
ADMIN_TOKEN = os.getenv("REALTIME_TALK_ADMIN_TOKEN", "").strip()
MAX_SESSION_SECONDS = max(0, int(os.getenv("REALTIME_TALK_MAX_SESSION_SECONDS", "0")))
MAX_AUDIO_FRAME_BYTES = max(1024, int(os.getenv("REALTIME_TALK_MAX_AUDIO_FRAME_BYTES", str(128 * 1024))))

REGION_HOSTS = {
    "cn-beijing": "cn-beijing.maas.aliyuncs.com",
    "ap-southeast-1": "ap-southeast-1.maas.aliyuncs.com",
}


def qwen_ws_url(model: str = MODEL) -> str:
    if not WORKSPACE_ID:
        raise RuntimeError("QWEN_WORKSPACE_ID is not configured")
    host = REGION_HOSTS.get(REGION)
    if not host:
        raise RuntimeError(f"unsupported QWEN_REALTIME_REGION: {REGION}")
    return f"wss://{WORKSPACE_ID}.{host}/api-ws/v1/realtime?model={model}"


def allowed_origins() -> list[str]:
    configured = os.getenv("REALTIME_TALK_ALLOWED_ORIGINS", "").strip()
    if configured:
        return [item.strip() for item in configured.split(",") if item.strip()]
    return ["*"]


def json_text(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def build_session_update(config: dict[str, Any]) -> dict[str, Any]:
    # Qwen3.8 Omni Realtime's safe mono PCM contract is 16 kHz. The browser
    # reference client resamples its AudioWorklet output to this rate.
    sample_rate = 16000
    vad_type = str(config.get("vadType") or "semantic_vad")
    if vad_type not in {"server_vad", "semantic_vad", "semantic_vad_ec"}:
        vad_type = "semantic_vad"
    silence_ms = int(config.get("silenceDurationMs") or 600)
    silence_ms = min(6000, max(200, silence_ms))
    modalities = config.get("modalities") or ["text", "audio"]
    if not isinstance(modalities, list) or not modalities:
        modalities = ["text", "audio"]
    modalities = [item for item in modalities if item in {"text", "audio"}]
    if not modalities:
        modalities = ["text"]

    session: dict[str, Any] = {
        "modalities": modalities,
        "instructions": str(config.get("instructions") or "你是当前视频场景下的口语练习助手。"),
        "turn_detection": {"type": vad_type, "silence_duration_ms": silence_ms},
        "audio": {"input": {"format": {"type": "pcm", "sample_rate": sample_rate}}},
    }
    if "audio" in modalities:
        session["audio"]["output"] = {
            "format": {"type": "pcm", "sample_rate": 24000},
            "voice": str(config.get("voice") or "Tina"),
        }
    if config.get("inputAudioTranscription", True):
        session["input_audio_transcription"] = {"model": "qwen3-asr-flash-realtime"}
    return {"type": "session.update", "session": session}


@dataclass
class RealtimeSession:
    session_id: str
    browser: WebSocket
    created_at: float = field(default_factory=time.time)
    qwen: Any | None = None
    pending_update: dict[str, Any] = field(default_factory=dict)
    closed_at: float | None = None
    close_reason: str | None = None
    send_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    close_lock: asyncio.Lock = field(default_factory=asyncio.Lock)
    audio_frames: int = 0
    audio_bytes: int = 0
    first_audio_at: float | None = None
    last_audio_at: float | None = None
    last_audio_rms: float = 0.0
    last_audio_peak: float = 0.0
    qwen_event_counts: dict[str, int] = field(default_factory=dict)

    def diagnostics(self) -> dict[str, object]:
        now = time.time()
        return {
            "sessionId": self.session_id[:8],
            "audioFrames": self.audio_frames,
            "audioBytes": self.audio_bytes,
            "audioAgeMs": (
                round((now - self.last_audio_at) * 1000)
                if self.last_audio_at is not None else None
            ),
            "audioRms": round(self.last_audio_rms, 6),
            "audioPeak": round(self.last_audio_peak, 6),
            "qwenEvents": dict(self.qwen_event_counts),
            "closeReason": self.close_reason,
        }

    async def send_browser_json(self, payload: dict[str, Any]) -> None:
        async with self.send_lock:
            await self.browser.send_text(json_text(payload))

    async def close(self, reason: str = "closed", code: int = 4000) -> None:
        async with self.close_lock:
            if self.closed_at is not None:
                return
            self.closed_at = time.time()
            self.close_reason = reason
            logger.info(
                "session close id=%s reason=%s age_ms=%d",
                self.session_id,
                reason,
                int((self.closed_at - self.created_at) * 1000),
            )
            if self.qwen is not None:
                try:
                    await self.qwen.close(code=1000, reason=reason[:120])
                except Exception:
                    logger.debug("qwen close failed id=%s", self.session_id, exc_info=True)
            try:
                await self.browser.close(code=code, reason=reason[:120])
            except Exception:
                logger.debug("browser close failed id=%s", self.session_id, exc_info=True)


app = FastAPI(title="realtime-talk", version="0.2.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    allow_credentials=False,
    allow_methods=["GET", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

SESSIONS: dict[str, RealtimeSession] = {}
CLOSED_SESSIONS: dict[str, dict[str, Any]] = {}


async def check_shared_token(value: str | None) -> None:
    if SHARED_TOKEN and value != SHARED_TOKEN:
        raise HTTPException(status_code=401, detail="invalid realtime-talk token")


async def check_admin_token(value: str | None) -> None:
    if not ADMIN_TOKEN:
        raise HTTPException(status_code=503, detail="REALTIME_TALK_ADMIN_TOKEN is not configured")
    if value != ADMIN_TOKEN:
        raise HTTPException(status_code=401, detail="invalid realtime-talk admin token")


async def send_error(websocket: WebSocket, message: str, code: str = "realtime_error") -> None:
    try:
        await websocket.send_text(json_text({"type": "error", "error": {"code": code, "message": message}}))
    except Exception:
        pass


@app.get("/health")
async def health() -> dict[str, object]:
    sessions = [session.diagnostics() for session in SESSIONS.values()]
    return {
        "ok": True,
        "service": "realtime-talk",
        "protocol": "websocket-relay",
        "model": MODEL,
        "region": REGION,
        "workspaceConfigured": bool(WORKSPACE_ID),
        "apiKeyConfigured": bool(API_KEY),
        "activeSessions": len(SESSIONS),
        "maxSessionSeconds": MAX_SESSION_SECONDS,
        "sessions": sessions,
    }


async def relay_qwen_to_browser(session: RealtimeSession) -> None:
    assert session.qwen is not None
    try:
        async for raw in session.qwen:
            if isinstance(raw, bytes):
                await session.browser.send_bytes(raw)
                continue
            try:
                event = json.loads(raw)
            except json.JSONDecodeError:
                await session.browser.send_text(raw)
                continue

            event_type = event.get("type") if isinstance(event, dict) else None
            if event_type:
                session.qwen_event_counts[event_type] = session.qwen_event_counts.get(event_type, 0) + 1
            if event_type != "response.audio.delta":
                logger.info("qwen event id=%s type=%s", session.session_id[:8], event_type)
            elif session.qwen_event_counts.get(event_type, 0) == 1:
                logger.info("qwen audio response started id=%s", session.session_id[:8])
            if event_type in {
                "conversation.item.input_audio_transcription.delta",
                "conversation.item.input_audio_transcription.completed",
                "response.audio_transcript.delta",
                "response.audio_transcript.done",
                "response.output_text.delta",
                "response.output_text.done",
            }:
                text = event.get("delta") or event.get("transcript") or event.get("text") or ""
                logger.info("qwen text id=%s type=%s text=%r", session.session_id[:8], event_type, str(text)[:500])
            elif event_type in {
                "input_audio_buffer.speech_started",
                "input_audio_buffer.speech_stopped",
                "input_audio_buffer.committed",
                "response.created",
                "response.done",
            }:
                detail = event.get("response") or event.get("item") or {}
                logger.info("qwen turn id=%s type=%s detail=%s", session.session_id[:8], event_type, str(detail)[:800])
            elif event_type == "error":
                logger.error("qwen error id=%s payload=%s", session.session_id[:8], str(event)[:2000])
            await session.send_browser_json(event)

            if event_type == "session.created":
                await session.qwen.send(json_text(session.pending_update))
            elif event_type == "session.updated":
                await session.send_browser_json({"type": "session.ready", "sessionId": session.session_id})
            elif event_type == "error":
                logger.warning("qwen error id=%s event=%s", session.session_id, event)
    except Exception:
        logger.exception("qwen relay failed id=%s", session.session_id)
        raise
    finally:
        if session.closed_at is None:
            await session.close("qwen_disconnect", code=1011)


async def relay_browser_to_qwen(session: RealtimeSession) -> None:
    assert session.qwen is not None
    while True:
        message = await session.browser.receive()
        if message.get("type") == "websocket.disconnect":
            raise WebSocketDisconnect()

        audio = message.get("bytes")
        if audio is not None:
            if len(audio) > MAX_AUDIO_FRAME_BYTES:
                raise ValueError(f"audio frame exceeds {MAX_AUDIO_FRAME_BYTES} bytes")
            now = time.time()
            session.audio_frames += 1
            session.audio_bytes += len(audio)
            session.first_audio_at = session.first_audio_at or now
            session.last_audio_at = now
            session.last_audio_rms, session.last_audio_peak = pcm16_levels(audio)
            if session.audio_frames == 1 or session.audio_frames % 50 == 0:
                logger.info(
                    "browser audio id=%s frames=%d bytes=%d lastFrameBytes=%d rms=%.6f peak=%.6f",
                    session.session_id[:8],
                    session.audio_frames,
                    session.audio_bytes,
                    len(audio),
                    session.last_audio_rms,
                    session.last_audio_peak,
                )
            await session.qwen.send(
                json_text(
                    {
                        "type": "input_audio_buffer.append",
                        "audio": base64.b64encode(audio).decode("ascii"),
                    }
                )
            )
            continue

        text = message.get("text")
        if not text:
            continue
        try:
            client_event = json.loads(text)
        except json.JSONDecodeError:
            await send_error(session.browser, "control message must be JSON", "invalid_json")
            continue
        if not isinstance(client_event, dict):
            continue

        event_type = client_event.get("type")
        if event_type == "client.log":
            logger.info(
                "browser log id=%s %s",
                session.session_id[:8],
                str(client_event.get("message") or "")[:1000],
            )
            continue
        if event_type == "session.stop":
            logger.info("browser requested stop id=%s reason=%s", session.session_id[:8], client_event.get("reason"))
            await session.close(str(client_event.get("reason") or "client_stop"))
            return
        if event_type == "session.ping":
            await session.send_browser_json({"type": "session.pong", "sessionId": session.session_id})
            continue
        if event_type in {"response.cancel", "response.create", "conversation.item.create"}:
            await session.qwen.send(json_text(client_event))
            continue
        if event_type == "session.update":
            await send_error(session.browser, "session.update is controlled by the server", "forbidden_event")
            continue
        await send_error(session.browser, f"unsupported client event: {event_type}", "unsupported_event")


async def enforce_session_timeout(session: RealtimeSession) -> None:
    if MAX_SESSION_SECONDS <= 0:
        return
    await asyncio.sleep(MAX_SESSION_SECONDS)
    await session.send_browser_json(
        {"type": "session.expiring", "sessionId": session.session_id, "reason": "server_timeout"}
    )
    await session.close("server_timeout", code=4001)


@app.websocket("/ws")
async def realtime_websocket(websocket: WebSocket) -> None:
    await websocket.accept()
    session: RealtimeSession | None = None
    timeout_task: asyncio.Task[None] | None = None
    relay_task: asyncio.Task[None] | None = None
    try:
        first = await websocket.receive_text()
        try:
            start = json.loads(first)
        except json.JSONDecodeError:
            await send_error(websocket, "first message must be session.start", "invalid_session_start")
            await websocket.close(code=4002, reason="invalid session.start")
            return
        if not isinstance(start, dict) or start.get("type") != "session.start":
            await send_error(websocket, "first message must be session.start", "invalid_session_start")
            await websocket.close(code=4002, reason="invalid session.start")
            return
        if SHARED_TOKEN and start.get("token") != SHARED_TOKEN:
            await send_error(websocket, "invalid realtime-talk token", "unauthorized")
            await websocket.close(code=4003, reason="unauthorized")
            return
        if not API_KEY:
            await send_error(websocket, "DASHSCOPE_API_KEY is not configured", "server_config")
            await websocket.close(code=1011, reason="server config")
            return

        session = RealtimeSession(session_id=uuid.uuid4().hex, browser=websocket)
        session.pending_update = build_session_update(start)
        SESSIONS[session.session_id] = session
        logger.info("session start id=%s model=%s region=%s", session.session_id, MODEL, REGION)
        logger.info(
            "[REALTIME_TALK_SESSION] CONNECTED sessionId=%s activeSessions=%d",
            session.session_id,
            len(SESSIONS),
        )
        logger.info(
            "[REALTIME_TALK_SESSION] FORCE_CLOSE sessionId=%s "
            "DELETE http://127.0.0.1:8780/api/ws/sessions/%s "
            "with X-Realtime-Talk-Admin-Token",
            session.session_id,
            session.session_id,
        )

        try:
            session.qwen = await websockets.connect(
                qwen_ws_url(),
                additional_headers={"Authorization": f"Bearer {API_KEY}"},
                open_timeout=15,
                ping_interval=20,
                ping_timeout=20,
                max_size=4 * 1024 * 1024,
            )
            logger.info("qwen connected id=%s", session.session_id)
        except Exception as exc:
            logger.exception("qwen websocket connect failed id=%s", session.session_id)
            await send_error(websocket, f"Qwen WebSocket connection failed: {exc}", "qwen_connect_failed")
            await session.close("qwen_connect_failed", code=1011)
            return

        await session.send_browser_json(
            {
                "type": "session.accepted",
                "sessionId": session.session_id,
                "model": MODEL,
                "region": REGION,
            }
        )
        logger.info("browser accepted sent id=%s", session.session_id)
        timeout_task = asyncio.create_task(enforce_session_timeout(session))
        relay_task = asyncio.create_task(relay_qwen_to_browser(session))
        await relay_browser_to_qwen(session)
    except WebSocketDisconnect:
        if session is not None:
            await session.close("browser_disconnect")
    except Exception as exc:
        logger.exception("session failed id=%s", session.session_id if session else "-")
        if session is not None:
            await send_error(session.browser, str(exc), "relay_failed")
            await session.close("relay_failed", code=1011)
    finally:
        if timeout_task is not None:
            timeout_task.cancel()
        if relay_task is not None:
            relay_task.cancel()
        if session is not None:
            await session.close(session.close_reason or "handler_exit")
            SESSIONS.pop(session.session_id, None)
            CLOSED_SESSIONS[session.session_id] = {
                "closedAt": session.closed_at or time.time(),
                "reason": session.close_reason or "handler_exit",
            }
            logger.info(
                "[REALTIME_TALK_SESSION] CLOSED sessionId=%s reason=%s activeSessions=%d",
                session.session_id,
                session.close_reason or "handler_exit",
                len(SESSIONS),
            )


@app.delete("/api/ws/sessions/{session_id}")
async def close_ws_session(
    session_id: str,
    x_realtime_talk_admin_token: str | None = Header(default=None),
) -> dict[str, object]:
    """You can Force-close a server-owned Qwen WebSocket session."""
    await check_admin_token(x_realtime_talk_admin_token)
    session = SESSIONS.get(session_id)
    if session is None:
        if session_id in CLOSED_SESSIONS:
            return {"ok": True, "sessionId": session_id, "state": "closed", "idempotent": True}
        raise HTTPException(status_code=404, detail="unknown realtime-talk session")
    await session.close("api_close", code=4000)
    return {
        "ok": True,
        "sessionId": session_id,
        "state": "closed",
        "serverClosedQwenConnection": True,
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "server:app",
        host=os.getenv("REALTIME_TALK_HOST", "127.0.0.1"),
        port=int(os.getenv("REALTIME_TALK_PORT", "8780")),
        reload=False,
    )
