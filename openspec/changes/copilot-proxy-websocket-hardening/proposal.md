## Why

The Copilot proxy WebSocket handler (`src/copilot-proxy/server.ts`) and registry (`src/copilot-proxy/registry.ts`) have three hardening gaps:

1. **No WebSocket message size limit.** The `socket.on("message", ...)` handler calls `parseJsonMessage(data)` → `JSON.parse(decodeRawData(data))` on unbounded data. The `@fastify/websocket` plugin registers the WebSocket server without a `maxPayload` option, so the underlying `ws.Server` accepts arbitrarily large frames. A malicious or buggy extension could send multi-gigabyte frames, causing unbounded memory allocation during `Buffer.concat` and `JSON.parse`. This is a DoS vector if token auth is disabled (`copilot_proxy_require_token_auth=false`).

2. **`console.error` bypasses structured logging.** `registry.ts` lines 424 and 463 call `console.error` in `persistRegistration` and `persistDisconnect` catch blocks. These bypass the Fastify logger, so they are not structured JSON logs, are not subject to the gateway's redaction policy, and have no request/correlation context. Every other log site in the copilot-proxy module uses `request.log.*` — these two are the only exceptions.

3. **No WebSocket-level backpressure.** The gateway sends `ping` frames and stream responses via `socket.send(JSON.stringify(message))` without checking `socket.bufferedAmount`. The registry does track `inFlight` per connection, and `maxInflightPerConnection` is configured (default 4), but `dispatchRequest` does NOT enforce it — `incrementInFlight` is called unconditionally and `selectConnectionForModel` only sorts by `inFlight` without capping it. So a fast-producing extension or slow-consuming client could cause unbounded socket buffer growth.

**Mitigating context:** The proxy is opt-in (`copilot_proxy_enabled` defaults to `false`) and requires token auth by default (`copilot_proxy_require_token_auth` defaults to `true`). The attack surface is limited but non-zero: the `console.error` calls are a logging gap regardless of auth, and the missing message size limit is a DoS vector if auth is disabled.

## What Changes

- **Message size limit:** Set `maxPayload` on the `@fastify/websocket` plugin registration (plugin-level `options.maxPayload`) to enforce a per-frame byte limit. Default: 1 MiB (1,048,576 bytes), configurable via a new `copilot_proxy_max_payload_bytes` config option. The `ws` library enforces this before the `message` event fires — oversized frames trigger a `ws` error and the socket is closed with code 1009.

- **Structured logging:** Replace both `console.error` calls in `registry.ts` with `request.log.error(...)` calls. The registry methods (`persistRegistration`, `persistDisconnect`) currently have no access to a logger — the `CopilotProxyConnectionRegistry` constructor receives options but not a logger. The registry SHALL accept an optional `Logger` in its constructor options and use it for structured error logging. When no logger is provided, it SHALL fall back to `console.error` (backward compatibility for tests).

- **Backpressure evaluation (spec-only decision):** The existing `maxInflightPerConnection` mechanism is a request-level concurrency limiter, not a transport-level backpressure mechanism. It limits how many inference requests are dispatched to a single extension, but does not limit the volume of stream frames flowing back through the WebSocket. However, enforcing `maxInflightPerConnection` in `dispatchRequest` (rejecting new dispatches when `inFlight >= maxInflightPerConnection`) IS in scope — this is a missing enforcement that the config option was clearly intended to provide. Full WebSocket-level backpressure (checking `socket.bufferedAmount` before `socket.send`, pausing the registry queue) is out of scope — the extension-to-gateway frame volume is bounded by `maxInflightPerConnection`, and the gateway-to-client SSE path already has its own backpressure handling.

## Capabilities

### Modified Capabilities

- `copilot-proxy-websocket-protocol`: Modified to require a maximum WebSocket payload size and structured error logging in the registry persistence layer.

### New Capabilities

- `copilot-proxy-websocket-hardening`: New spec covering message size limits enforcement, `maxPayload`, structured logging adoption in `registry.ts`, and `maxInflightPerConnection` enforcement in `dispatchRequest`.

## Impact

- **Code**: `src/copilot-proxy/server.ts` (no code change — maxPayload is set at plugin registration in `app.ts`), `src/copilot-proxy/registry.ts` (replace 2 `console.error` calls, enforce `maxInflightPerConnection` in `dispatchRequest`, accept optional `Logger`), `src/app.ts` (pass `maxPayload` to `websocket` plugin options), `src/config.ts` (add `maxPayloadBytes` to `CopilotProxyConfig`), `src/runtime-config.ts` (wire `maxPayloadBytes`).
- **APIs**: No external HTTP API changes. New config option `copilot_proxy_max_payload_bytes` (default `1048576`).
- **Tests**: New tests for maxInflightPerConnection enforcement in `dispatchRequest`. Existing tests unaffected (registry falls back to `console.error` when no logger is passed).
- **Operations**: New optional env var `COPILOT_PROXY_MAX_PAYLOAD_BYTES` (default 1048576). No deployment changes required.

## Non-Goals

- No WebSocket-level `bufferedAmount` checking or send-pausing. The `maxInflightPerConnection` enforcement bounds the number of concurrent active streams, which indirectly bounds frame volume. Full transport-level backpressure is deferred.
- No change to the auth model or token validation logic.
- No change to the heartbeat mechanism.
- No change to the protocol message format or type definitions.
- No change to the `AsyncMessageQueue` internal data structure.
