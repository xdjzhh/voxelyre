# Lingo Overlay ASR smoke test

This is the local development backend for the `lingo-overlay-extension` tab-capture test.
It accepts mono PCM16LE over `ws://127.0.0.1:8765/ws`, receives the client input
sample rate, resamples it to 16 kHz, and uses a stateful sherpa-onnx streaming
Zipformer EN 2023-06-26 INT8 by default. EN 20M and Moonshine Small Streaming
remain available as selectable models.

## Install

Use the same Python 3.10 interpreter that will run the service:

```powershell
python -m pip install sherpa-onnx
```

Download and extract the small English streaming Zipformer model into
`ASR\models`:

```powershell
$url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-streaming-zipformer-en-20M-2023-02-17.tar.bz2"
Invoke-WebRequest $url -OutFile .\ASR\models\sherpa-model.tar.bz2
tar -xjf .\ASR\models\sherpa-model.tar.bz2 -C .\ASR\models
```

This is the directory for the `en-20m` preset. The default `en-2023-06-26`
preset uses `ASR\models\sherpa-onnx-streaming-zipformer-en-2023-06-26`.
Its local files use the matching `chunk-16-left-128` INT8 encoder, decoder,
and joiner. The model files are available from the
[official model repository](https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26/tree/main).

For an NVIDIA GPU, install a CUDA-enabled sherpa-onnx wheel and set
`$env:SHERPA_PROVIDER = "cuda"`. The CPU path is used by default.

Moonshine is still available for comparison. Model architecture `4` is Small
Streaming in Moonshine's Python API:

```powershell
$env:ASR_ENGINE = "moonshine"
python -m moonshine_voice.download --language en --model-arch 4
```

If the downloader prints a different model directory, set it explicitly:

```powershell
$env:MOONSHINE_MODEL_PATH = "C:\path\to\small-streaming-en"
```

To use sherpa explicitly:

```powershell
$env:ASR_ENGINE = "sherpa"
$env:SHERPA_MODEL = "en-2023-06-26"   # or en-20m
Remove-Item Env:SHERPA_MODEL_DIR -ErrorAction SilentlyContinue
$env:SHERPA_NUM_THREADS = "2"
$env:SHERPA_PROVIDER = "cpu"
```

Live PCM is processed in order regardless of capture age. The watchdog logs
possible stalls without resetting the decoder. The extension buffers unsent PCM
while reconnecting, so a long outage can increase memory use and subtitle delay.

If using the workspace-local test dependencies, set
`$env:PYTHONPATH = "$PWD\ASR\.benchmark-deps"` before starting the server.
Restart after changing a preset. Select Moonshine with `ASR_ENGINE=moonshine`.
For a custom Sherpa model, set `SHERPA_MODEL_DIR` to its directory. An explicit
directory takes precedence over `SHERPA_MODEL`.

## Run

In PowerShell, select a model with `--model`:

```powershell
& 'E:\Python\python.exe' -u 'D:\VideoDownload\ASR\server.py' --model en-2023-06-26
# Other choices: --model en-20m, --model moonshine, or --model nemotron-160ms
```

The explicit selection takes precedence over `ASR_ENGINE`, `SHERPA_MODEL`
and `SHERPA_MODEL_DIR`. Direct startup discovers the workspace-local
`ASR\.benchmark-deps` directory when present. Stop the server with Ctrl+C
before starting it with another model.

`--model nemotron-160ms` selects the experimental Nemotron Speech Streaming
EN 0.6B 160 ms INT8 preset. It requires the encoder, decoder, joiner and tokens
from the [corrected Sherpa model export](https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25/tree/237e551abd7a411ef92d3595454d9f6ab5fe7d6c)
in `ASR\models\sherpa-onnx-nemotron-speech-streaming-en-0.6b-160ms-int8-2026-04-25`.

To start with the configured default:

```powershell
python .\ASR\server.py
```

Check readiness:

```powershell
Invoke-RestMethod http://127.0.0.1:8765/health
```

All server, Uvicorn, watchdog, and correction-process output is also persisted to
`ASR/logs/asr.log` while continuing to appear in the terminal. Set
`$env:ASR_FILE_LOG = "0"` only when file logging is not desired.

The browser extension sends audio only after the user clicks the extension action or
the floating panel's `▶` button. The server intentionally allows one session for the
first smoke test so that capture and audio levels are easy to diagnose.

The client starts a session with JSON such as:

```json
{"type":"session.start","sampleRate":48000,"encoding":"pcm_s16le"}
```

If the browser changes its input rate, it may send `session.config` with the new
`sampleRate`. The server emits `asr.state` events (`connected`, `starting`, `running`,
`reconnecting`, `stopped`, `error`) in addition to `session.ready` and subtitle events.

Latency diagnostics are enabled by default. The server prints one line per second of
video audio in the form `[ASR_LATENCY] ...` and sends matching `asr.latency` events to
the extension. `captureAge` measures time from capture until the server finishes
processing that frame, including transport, queuing and inference;
`transcriptBacklog` measures audio accepted by the real-time engine but not yet
represented by a transcript event. `wallOffset` is only a wall-clock/video
timeline offset and must not be interpreted as model inference latency. Set
`$env:ASR_LATENCY_LOG = "0"` to disable terminal latency logs.
`pass=.../...` reports the duration and count of actual streaming decode passes; this
is more useful than `push`, which can be only the cost of adding audio on a chunk that
did not trigger an inference pass.

The service has an optional asynchronous correction lane. Pure real-time mode is the
default for latency testing; set `ASR_REALTIME_ONLY=0` and
`ASR_CORRECTION_ENABLED=1` to enable correction. The
real-time stream runs independently of correction work. Completed segments are
copied from a bounded 60-second PCM ring buffer into a correction queue. When the queue
is seriously behind, the oldest half of the pending windows is discarded and the newer
half is processed immediately; the real-time subtitle remains as the fallback result.
The correction lane lazily starts a separate low-priority process with an independent
Moonshine instance on its first task, so its memory use is additional to the real-time
model and a correction crash cannot directly terminate the WebSocket process. Disable it with
`ASR_CORRECTION_ENABLED=0` when validating the real-time path or when memory is limited.

Useful diagnostics and tuning variables:

```powershell
$env:ASR_REALTIME_ONLY = "1"            # pure realtime test mode (default)
$env:ASR_CORRECTION_ENABLED = "0"       # only used when REALTIME_ONLY=0
$env:ASR_ENGINE = "sherpa"              # sherpa or moonshine
$env:SHERPA_NUM_THREADS = "2"           # benchmark 1/2/4 on the target CPU
$env:SHERPA_PROVIDER = "cpu"            # cuda when using a CUDA-enabled wheel
$env:ASR_REALTIME_WATCHDOG = "1"         # log possible decoder stalls
$env:MOONSHINE_UPDATE_INTERVAL = "1.0"  # only used by the Moonshine engine
$env:MOONSHINE_CONTEXT_WINDOW_SECONDS = "20" # rolling Moonshine stream window
$env:ASR_REALTIME_STALL_BACKLOG = "8"    # watchdog backlog threshold in seconds
$env:ASR_REALTIME_STALL_EVENT_AGE = "8"  # no-event threshold in seconds
$env:ASR_CORRECTION_MAX_QUEUE = "8"     # maximum pending correction windows
$env:ASR_CORRECTION_SEVERE_LAG = "20"   # seconds before half-drop policy
$env:ASR_CORRECTION_RING_SECONDS = "60" # recent PCM retained for correction
$env:ASR_CORRECTION_PAUSE_BACKLOG_MS = "2000" # pause correction when realtime ASR lags
$env:ASR_CORRECTION_PAUSE_EVENT_AGE_MS = "3000" # pause if no recent realtime event
```

Correction logs use the `[CORRECTION]` prefix. Important events are `enqueue`,
`drop-oldest-half`, `done`, `failed`, and `session-stop`. A correction result is sent
as `subtitle.revise` and replaces the existing segment by `segmentId`; it is never
appended as a second subtitle.

## Throughput benchmark

Use the same mono PCM16 WAV with at least 60 seconds of English speech. The
client sends the first 60 seconds in 100 ms frames at playback speed and reads
responses concurrently so server-side queuing is visible.

```powershell
$env:ASR_REALTIME_ONLY = "1"
$env:ASR_REALTIME_WATCHDOG = "0"
$env:ASR_LATENCY_LOG = "1"
python .\ASR\server.py
# In another terminal
python .\ASR\benchmark_ws.py .\sample.wav
```

Restart the server between runs. Test Moonshine Small Streaming with
`ASR_ENGINE=moonshine`, then test Sherpa with `SHERPA_MODEL=en-20m` and
`SHERPA_MODEL=en-2023-06-26` in turn. For each Sherpa model, test `SHERPA_NUM_THREADS`
at 1, 2 and 4 on CPU. The loader prefers INT8 per component. All three
ONNX files (encoder, decoder and joiner) are required.

The benchmark reports mean decode pass time, inference RTF (summed pass time
divided by accepted audio duration), and capture age at the beginning and end.
Metrics use the final periodic sample before the stop flush. Target RTF < 0.7
and capture age below 1 second without sustained growth.
