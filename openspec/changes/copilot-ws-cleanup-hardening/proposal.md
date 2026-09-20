## Why

`cleanupConnection()` in `src/copilot-proxy/server.ts:166` is `async` but called without `await` in several places, creating silent-rejection and race-condition hazards in the WebSocket connection lifecycle:

1. **Unawaited `cleanupConnection()` in close/error handlers.** `socket.on("close", () => { cleanupConnection(); })` (line 260) and `socket.on("error", () => { cleanupConnection(); })` (line 264) fire-and-forget the returned promise. If `removeConnection` rejects (e.g., DB error in `persistDisconnect`), the rejection is unhandled — no log, no crash, no recovery. Node.js may emit an `unhandledRejection` event or silently swallow it depending on the runtime version.

2. **Disconnect handler calls cleanup without awaiting.** Line 219: `cleanupConnection(); socket.close(1000, ...)`. Since `cleanupConnection` is not awaited, `socket.close()` fires before the registry's `removeConnection` promise resolves. If `removeConnection` depends on the connection still being registered (it does — it iterates pending requests and persists model deactivation), the close may interfere. More importantly, any rejection from `removeConnection` is unhandled.

3. **No `socket.readyState` guard after async operations.** The `socket.on("message")` handler (line 188) is `async`. After `await options.registry.replaceRegistration(connectionId, models)` (line 227), the socket may have been closed by the client, a heartbeat timeout, or an error. Subsequent `socket.close(1008, ...)` calls on line 234 throw if the socket is already in `CLOSING` or `CLOSED` state. Similarly, `socket.send(JSON.stringify({ type: "ping" }))` on line 180 in the heartbeat interval can fire after the socket has closed but before `cleanupConnection` clears the interval.

4. **Heartbeat interval not cleared before socket.close() in heartbeat timeout path.** The heartbeat timeout callback (line 181-185) calls `socket.close(1001, "Heartbeat timeout.")` but does not clear `heartbeatInterval` first. `cleanupConnection` clears the interval (line 172), but `cleanupConnection` is only triggered by the resulting `close` event — there is a window where the interval fires again before the close handler runs.

5. **Close and error handlers can fire simultaneously.** The `ws` library emits `close` and `error` events in response to transport failures. If both fire, `cleanupConnection` is called twice. The existing `cleanedUp` boolean guard (line 167-169) makes the second call a no-op at the JavaScript level, but both calls return promises — the second one resolves immediately while the first may still be awaiting `removeConnection`. This is safe today only because the guard is synchronous, but the pattern is fragile and SHOULD be made explicitly safe.

**Mitigating context:** The proxy is opt-in (`copilot_proxy_enabled` defaults to `false`) and requires token auth by default. The issues are error-path hardening — normal operation is unaffected. However, in production with persistence enabled, these gaps can cause silent model-state inconsistency (models not deactivated on disconnect) or unhandled promise rejections that degrade process stability.

## What Changes

- **Promise rejection handling:** All fire-and-forget `cleanupConnection()` calls SHALL have `.catch()` handlers that log the rejection. This applies to the `close` handler, `error` handler, and the `disconnect` message handler.

- **readyState guards before `socket.send()` and `socket.close()`:** After any `await` in the message handler, the code SHALL check `socket.readyState === WebSocket.OPEN` before calling `socket.send()` or `socket.close()`. The heartbeat interval's `socket.send(JSON.stringify({ type: "ping" }))` SHALL also check `readyState`.

- **Await cleanup in disconnect handler:** The `disconnect` message handler SHALL `await cleanupConnection()` before calling `socket.close()`.

- **Heartbeat interval cleared before close in timeout path:** The heartbeat timeout callback SHALL clear `heartbeatInterval` before calling `socket.close()`.

- **Idempotent cleanup verification:** The existing `cleanedUp` guard SHALL be verified as sufficient for concurrent close/error invocation. No structural change needed if the guard is confirmed safe; the spec SHALL document the idempotency contract.

- **No behavior change for normal operation:** All hardening is in error and edge-case paths. Successful registration, streaming, heartbeat, and disconnect flows SHALL behave identically.

## Capabilities

### Modified Capabilities

- `copilot-ws-cleanup`: New spec covering connection cleanup promise handling, `readyState` guards, heartbeat interval lifecycle, and idempotent cleanup guarantees.

## Impact

- **Code**: `src/copilot-proxy/server.ts` only. No changes to `registry.ts`, `auth.ts`, `validation.ts`, or any other file.
- **APIs**: No external API changes. No new config options.
- **Tests**: New tests in `tests/copilot-proxy-websocket.test.ts` covering: unhandled rejection on close, send after socket closed, disconnect-during-registration, heartbeat-interval cleared on timeout, concurrent close+error idempotency.
- **Operations**: No deployment changes. No new env vars.

## Non-Goals

- No changes to the `CopilotProxyConnectionRegistry` class or its methods.
- No changes to the auth model, token validation, or heartbeat timing.
- No changes to the protocol message format or type definitions.
- No changes to the `AsyncMessageQueue` or stream-frame dispatching logic.
- No WebSocket-level `bufferedAmount` checking or send-pausing (covered by the `copilot-proxy-websocket-hardening` change).
- No changes to `maxPayload` or `maxInflightPerConnection` enforcement (covered by the `copilot-proxy-websocket-hardening` change).
