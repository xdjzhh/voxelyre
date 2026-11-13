// Adapt the offscreen Worker to the same session messages as the WebSocket.
class LocalAsrTransport extends EventTarget {
  constructor() {
    super();
    this.readyState = WebSocket.CONNECTING;
    this.port = chrome.runtime.connect({ name: "local-asr" });
    this.port.onMessage.addListener(({ event, closed }) => {
      if (event) this.onmessage?.({ data: JSON.stringify(event) });
      if (closed) this.close();
    });
    this.port.onDisconnect.addListener(() => this.finish(1006));
    queueMicrotask(() => {
      if (this.readyState !== WebSocket.CONNECTING) return;
      this.readyState = WebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(value) {
    this.port.postMessage(typeof value === "string"
      ? { control: JSON.parse(value) }
      : { pcm: Array.from(new Int16Array(value)) });
  }

  finish(code) {
    if (this.readyState === WebSocket.CLOSED) return;
    this.readyState = WebSocket.CLOSED;
    this.onclose?.({ code });
    this.dispatchEvent(new Event("close"));
  }

  close() {
    this.port.disconnect();
    this.finish(1000);
  }
}
