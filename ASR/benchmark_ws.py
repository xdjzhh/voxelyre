"""Replay the same 60 seconds of PCM through each server configuration."""

import argparse
import asyncio
import json
import statistics
import time
import wave

from websockets import connect


async def benchmark(url, wav_path):
    with wave.open(wav_path, "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError("Expected a mono PCM16 WAV")
        rate = source.getframerate()
        pcm = source.readframes(rate * 60)
    if len(pcm) != rate * 60 * 2:
        raise ValueError("Expected at least 60 seconds of audio")

    latency = []
    subtitles = 0
    async with connect(url) as socket:
        await socket.send(json.dumps({
            "type": "session.start", "sampleRate": rate, "encoding": "pcm_s16le",
        }))

        async def receive(until):
            nonlocal subtitles
            while True:
                event = json.loads(await socket.recv())
                kind = event["type"]
                if kind == "error" or (kind == "asr.state" and event.get("state") in {"error", "reconnecting"}):
                    raise RuntimeError(event)
                if kind == "asr.latency":
                    latency.append(event)
                if kind in {"subtitle.partial", "subtitle.final"}:
                    subtitles += bool(event.get("text"))
                if until(event):
                    return

        await asyncio.wait_for(receive(lambda event: event["type"] == "session.ready"), 30)
        async def send_audio():
            loop = asyncio.get_running_loop()
            started = loop.time()
            wall_started = time.time() * 1000
            frame_size = max(1, rate // 10) * 2
            for offset in range(0, len(pcm), frame_size):
                frame = pcm[offset:offset + frame_size]
                end = (offset + len(frame)) / (rate * 2)
                await asyncio.sleep(max(0.0, started + end - loop.time()))
                await socket.send(json.dumps({
                    "type": "audio.meta", "videoStart": offset / (rate * 2),
                    "videoEnd": end, "captureWallMs": wall_started + end * 1000,
                }))
                await socket.send(frame)
            await socket.send('{"type":"session.stop"}')

        await asyncio.wait_for(asyncio.gather(
            send_audio(),
            receive(lambda event: event["type"] == "asr.state" and event.get("state") == "stopped"),
        ), 300)

    if not latency or not subtitles:
        raise RuntimeError("Missing latency samples or subtitles")
    last = latency[-1]
    if last["inputAudioSeconds"] < 59 or not last["passCount"]:
        raise RuntimeError("Incomplete replay or missing decode passes")
    ages = [event["captureAgeMs"] for event in latency]
    print(json.dumps({
        "meanPassMs": last["totalPassMs"] / last["passCount"],
        "rtf": last["totalPassMs"] / (1000 * last["inputAudioSeconds"]),
        "captureAgeFirst10MedianMs": statistics.median(ages[:10]),
        "captureAgeLast10MedianMs": statistics.median(ages[-10:]),
        "captureAgeMaxMs": max(ages),
    }, indent=2))


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("wav")
    parser.add_argument("--url", default="ws://127.0.0.1:8765/ws")
    args = parser.parse_args()
    asyncio.run(benchmark(args.url, args.wav))
