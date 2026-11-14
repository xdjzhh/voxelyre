"""Realtime Talk WebRTC signaling proxy for Qwen-Omni-Realtime.

This service deliberately proxies only the SDP signaling request. It does not
terminate or relay WebRTC media. After the browser applies the SDP answer, the
browser and Qwen establish the media/data connection directly.
"""

from __future__ import annotations

import os
from pathlib import Path

import httpx
from fastapi import FastAPI, Header, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware


ROOT = Path(__file__).resolve().parent
MODEL = os.getenv("QWEN_REALTIME_MODEL", "qwen3.8-omni-flash-realtime")
REGION = os.getenv("QWEN_REALTIME_REGION", "cn-beijing").strip()
WORKSPACE_ID = os.getenv("QWEN_WORKSPACE_ID", "").strip()
API_KEY = os.getenv("DASHSCOPE_API_KEY", "").strip()
SHARED_TOKEN = os.getenv("REALTIME_TALK_SHARED_TOKEN", "").strip()
MAX_SDP_BYTES = int(os.getenv("REALTIME_TALK_MAX_SDP_BYTES", str(2 * 1024 * 1024)))

REGION_HOSTS = {
    "cn-beijing": "cn-beijing.maas.aliyuncs.com",
    "ap-southeast-1": "ap-southeast-1.maas.aliyuncs.com",
}


def qwen_webrtc_url(model: str = MODEL) -> str:
    """Build the workspace-bound Qwen WebRTC signaling endpoint."""
    if not WORKSPACE_ID:
        raise RuntimeError("QWEN_WORKSPACE_ID is not configured")
    if REGION not in REGION_HOSTS:
        raise RuntimeError(f"unsupported QWEN_REALTIME_REGION: {REGION}")
    host = REGION_HOSTS[REGION]
    return f"https://{WORKSPACE_ID}.{host}/api/v1/webrtc/realtime?model={model}"


def allowed_origins() -> list[str]:
    configured = os.getenv("REALTIME_TALK_ALLOWED_ORIGINS", "").strip()
    if configured:
        return [item.strip() for item in configured.split(",") if item.strip()]
    # The extension origin is dynamic. Credentials are not enabled, so this is
    # acceptable for the initial signaling POC; production should set an allowlist.
    return ["*"]


app = FastAPI(title="realtime-talk", version="0.1.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins(),
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


@app.get("/health")
async def health() -> dict[str, object]:
    return {
        "ok": True,
        "service": "realtime-talk",
        "model": MODEL,
        "region": REGION,
        "workspaceConfigured": bool(WORKSPACE_ID),
        "apiKeyConfigured": bool(API_KEY),
    }


@app.post("/api/webrtc/offer")
async def create_webrtc_answer(
    request: Request,
    x_realtime_talk_token: str | None = Header(default=None),
) -> Response:
    """Forward a browser SDP offer to Qwen and return its SDP answer.

    The request body must be the raw SDP offer with Content-Type
    application/sdp. Session instructions, VAD, voice and output modalities are
    sent later through the WebRTC DataChannel as a session.update event.
    """
    if SHARED_TOKEN and x_realtime_talk_token != SHARED_TOKEN:
        raise HTTPException(status_code=401, detail="invalid realtime-talk token")
    if not API_KEY:
        raise HTTPException(status_code=503, detail="DASHSCOPE_API_KEY is not configured")

    content_type = request.headers.get("content-type", "")
    if not content_type.lower().split(";", 1)[0] == "application/sdp":
        raise HTTPException(status_code=415, detail="Content-Type must be application/sdp")

    offer = await request.body()
    if not offer:
        raise HTTPException(status_code=400, detail="empty SDP offer")
    if len(offer) > MAX_SDP_BYTES:
        raise HTTPException(status_code=413, detail="SDP offer is too large")

    try:
        target = qwen_webrtc_url()
    except RuntimeError as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc

    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0, connect=10.0)) as client:
            upstream = await client.post(
                target,
                content=offer,
                headers={
                    "Authorization": f"Bearer {API_KEY}",
                    "Content-Type": "application/sdp",
                },
            )
    except httpx.HTTPError as exc:
        raise HTTPException(status_code=502, detail=f"Qwen signaling request failed: {exc}") from exc

    if upstream.status_code >= 400:
        media_type = upstream.headers.get("content-type", "application/json").split(";", 1)[0]
        return Response(content=upstream.content, status_code=upstream.status_code, media_type=media_type)

    answer_type = upstream.headers.get("content-type", "application/sdp").split(";", 1)[0]
    return Response(content=upstream.content, status_code=200, media_type=answer_type)


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "server:app",
        host=os.getenv("REALTIME_TALK_HOST", "127.0.0.1"),
        port=int(os.getenv("REALTIME_TALK_PORT", "8780")),
        reload=False,
    )
