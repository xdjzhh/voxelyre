# Moonshine Voice — stt

Self-contained web example. Requires [Node.js](https://nodejs.org/) 18+.

```bash
node serve.mjs
```

Then open http://localhost:8080/stt/

The page loads `@moonshine-ai/moonshine-wasm` from jsDelivr and downloads
models on first use (cached afterwards). No API key or account is required.

`serve.mjs` sets the Cross-Origin Isolation headers browsers need for
SharedArrayBuffer; a plain static file server will not work.
