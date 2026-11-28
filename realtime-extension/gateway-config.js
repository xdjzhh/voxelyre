// Browser-facing WebSocket gateway. Change this one value when the gateway
// moves from the local machine to the production domain.
globalThis.VOXELYRE_GATEWAY_WS_BASE = "ws://127.0.0.1";
globalThis.VOXELYRE_ASR_WS = `${globalThis.VOXELYRE_GATEWAY_WS_BASE}/asr/ws`;
globalThis.VOXELYRE_REALTIME_TALK_WS = `${globalThis.VOXELYRE_GATEWAY_WS_BASE}/realtime/ws`;
