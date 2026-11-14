// Browser-side reference client for the /api/webrtc/offer signaling proxy.
// This file is intentionally not loaded by the extension yet; it is the
// smallest end-to-end connection example for the first realtime-talk POC.

export async function connectRealtimeTalk({
  signalingUrl = "http://127.0.0.1:8780/api/webrtc/offer",
  sharedToken = "",
  instructions = "你是英语口语练习助手。请围绕当前视频场景和用户进行自然对话。",
} = {}) {
  const pc = new RTCPeerConnection({ iceServers: [] });
  const events = pc.createDataChannel("oai-events");
  const localStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });
  const audioTrack = localStream.getAudioTracks()[0];
  pc.addTrack(audioTrack, localStream);
  const audioSender = pc.getSenders().find((sender) => sender.track?.kind === "audio");
  // Qwen expects media to be released after session.created. Keep the m=audio
  // section in the offer, but do not send microphone media during negotiation.
  audioTrack.enabled = false;
  await audioSender?.replaceTrack(null);

  const remoteAudio = new Audio();
  remoteAudio.autoplay = true;
  pc.ontrack = ({ streams }) => {
    if (streams[0]) remoteAudio.srcObject = streams[0];
  };

  const sendSessionUpdate = () => {
    events.send(JSON.stringify({
      type: "session.update",
      session: {
        modalities: ["text", "audio"],
        instructions,
        turn_detection: { type: "semantic_vad" },
        audio: {
          output: {
            voice: "Tina",
            format: { type: "pcm", sample_rate: 24000 },
          },
        },
        input_audio_transcription: { model: "qwen3-asr-flash-realtime" },
      },
    }));
  };

  const handleEvent = (event) => {
    const message = JSON.parse(event.data);
    if (message.type === "session.created") {
      audioTrack.enabled = true;
      void audioSender?.replaceTrack(audioTrack);
      sendSessionUpdate();
    }
    // Forward these events to the floating window in the real extension:
    // input_audio_buffer.speech_started/stopped,
    // conversation.item.input_audio_transcription.delta/completed,
    // response.audio_transcript.delta/done, response.done.
    console.debug("[qwen-realtime]", message.type, message);
  };
  events.onmessage = handleEvent;
  pc.ondatachannel = (event) => { event.channel.onmessage = handleEvent; };

  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  await new Promise((resolve, reject) => {
    if (pc.iceGatheringState === "complete") return resolve();
    const timeout = setTimeout(() => reject(new Error("ICE gathering timed out")), 15000);
    pc.addEventListener("icegatheringstatechange", () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timeout);
      resolve();
    }, { once: true });
  });
  const headers = { "Content-Type": "application/sdp" };
  if (sharedToken) headers["X-Realtime-Talk-Token"] = sharedToken;
  const response = await fetch(signalingUrl, {
    method: "POST",
    headers,
    body: offer.sdp,
  });
  if (!response.ok) throw new Error(`realtime-talk signaling failed: ${response.status} ${await response.text()}`);
  const answerSdp = (await response.text()).trim().replace(/\r?\n/g, "\r\n");
  await pc.setRemoteDescription({ type: "answer", sdp: answerSdp.endsWith("\r\n") ? answerSdp : `${answerSdp}\r\n` });

  return {
    pc,
    events,
    localStream,
    remoteAudio,
    close() {
      localStream.getTracks().forEach((track) => track.stop());
      pc.close();
    },
  };
}
