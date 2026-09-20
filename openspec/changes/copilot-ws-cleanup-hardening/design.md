## Context

The Copilot proxy WebSocket handler in `src/copilot-proxy/server.ts` manages connection lifecycle through an async `cleanupConnection()` closure and two interval/timeout timers. The closure is defined at line 166:

```ts
const cleanupConnection = async (): Promise<void> => {
  if (cleanedUp) return;
  cleanedUp = true;
  clearInterval(heartbeatInterval);
  clearHeartbeatTimeout();
  await options.registry.removeConnection(connectionId);
  request.log.info({ connectionId }, "Closed Copilot proxy WebSocket connection.");
};
```

It is called from four sites:

1. **Disconnect handler** (line 219): `cleanupConnection(); socket.close(1000, ...)` — fire-and-forget.
2. **Close handler** (line 260): `cleanupConnection()` — fire-and-forget.
3. **Error handler** (line 264): `cleanupConnection()` — fire-and-forget.
4. **Heartbeat timeout** (line 182-184): Does not call `cleanupConnection()` directly, but calls `socket.close(1001, ...)` which triggers the close handler → `cleanupConnection()`.

The message handler (line 188) is `async` and contains an `await options.registry.replaceRegistration(connectionId, models)` at line 227. After this await, the socket may no longer be open.

The heartbeat interval (line 178) calls `socket.send(JSON.stringify({ type: "ping" }))` at line 180 without checking `readyState`. If the socket closes between interval firings (but before `cleanupConnection` clears the interval), this `send` throws.

## Goals / Non-Goals

**Goals:**
- Eliminate unhandled promise rejections from all fire-and-forget `cleanupConnection()` calls.
- Prevent `socket.send()` / `socket.close()` from throwing on a non-OPEN socket.
- Ensure `cleanupConnection()` completes before `socket.close()` in the disconnect handler.
- Clear `heartbeatInterval` immediately before `socket.close()` in the heartbeat timeout path.
- Verify and document the idempotency of `cleanupConnection()` under concurrent invocation.

**Non-Goals:**
- No changes to the `CopilotProxyConnectionRegistry` class, its methods, or its error handling.
- No changes to the heartbeat timing, auth model, or protocol format.
- No changes to the `AsyncMessageQueue` or stream dispatch logic.
- No `bufferedAmount` checking or transport-level backpressure (covered by `copilot-proxy-websocket-hardening`).
- No restructuring of the handler into a class or separate module — the closure-based pattern is preserved.

## Decisions

### D1. Use `.catch()` on fire-and-forget cleanup calls, not `await`

**Chosen: Attach `.catch()` handlers to unawaited `cleanupConnection()` calls.**

The `close` and `error` event handlers are synchronous callbacks (the `ws` library does not await them). Converting them to `async` and `await`ing `cleanupConnection()` would change the event-loop semantics — the `ws` library expects `close`/`error` handlers to return synchronously. Adding `async` to these handlers is safe in Node.js (the return value is ignored), but `await`ing inside them would delay any subsequent `ws`-internal bookkeeping that runs after the handler returns. This is a known-safe but unnecessary change.

Instead, `.catch()` is the minimal, idiomatic fix:

```ts
socket.on("close", () => {
  cleanupConnection().catch((error) => {
    request.log.error({ connectionId, error: error instanceof Error ? error.message : String(error) }, "Failed to clean up Copilot proxy WebSocket connection on close.");
  });
});
```

The same pattern applies to the `error` handler. The `disconnect` handler is already `async` (it's inside the `socket.on("message", async ...)` callback), so it SHALL `await cleanupConnection()` directly with a `try/catch`.

**Alternative rejected: Convert to `void cleanupConnection()` (suppress all rejections).** This silently swallows errors with no logging, making debugging impossible. The `.catch()` approach preserves observability.

**Alternative rejected: Wrap `cleanupConnection` itself to never reject.** Modifying the closure to catch its own errors would hide the rejection from callers that DO `await` it (the disconnect handler). The `.catch()` approach is applied only at fire-and-forget call sites.

### D2. Check `socket.readyState` before every `socket.send()` and `socket.close()` after `await`

**Chosen: Inline `readyState` checks at each call site, not a wrapper function.**

There are four `socket.send()` / `socket.close()` call sites that need guards:

1. **Heartbeat interval `socket.send(JSON.stringify({ type: "ping" }))` (line 180):** Add `if (socket.readyState !== socket.OPEN) return;` at the top of the interval callback. The socket can close between interval firings before `cleanupConnection` clears the interval.

2. **Disconnect handler `socket.close(1000, ...)` (line 220):** After `await cleanupConnection()`, the socket may already be closing. Wrap in a `readyState` check.

3. **Message handler `socket.close(1003, ...)` (line 197):** This is before any `await`, so the socket is guaranteed open. No guard needed. (If a concurrent `error` event fires between the message handler starting and the `socket.close` call, `readyState` would be `CLOSING` — but this is extremely unlikely and `socket.close()` on a CLOSING socket is a no-op in `ws`. No guard needed.)

4. **Message handler `socket.close(1008, ...)` (line 234):** This is AFTER `await options.registry.replaceRegistration(...)` (line 227). The socket may have closed during the await. Guard with `readyState` check.

**Why not a wrapper function (`safeSend(socket, data)`)?** A wrapper would add indirection for only 4 call sites, two of which don't need guarding. The inline check is more readable and keeps the existing code structure intact.

**Why check `readyState === WebSocket.OPEN` and not just `readyState !== WebSocket.CLOSED`?** Sending on a `CONNECTING` or `CLOSING` socket is also invalid. Checking `=== OPEN` is the correct, explicit guard. The `ws` library uses numeric constants (0=CONNECTING, 1=OPEN, 2=CLOSING, 3=CLOSED). We use `socket.OPEN` (the `ws` library exposes the constant on the socket instance) for clarity and to avoid importing `WebSocket` constants.

### D3. Await cleanupConnection in the disconnect handler

**Chosen: `await cleanupConnection()` with a `try/catch` before `socket.close()`.**

The disconnect handler is inside the `async` message callback, so `await` is available. The change:

```ts
if (parsed.type === "disconnect") {
  options.registry.markClosing(connectionId);
  try {
    await cleanupConnection();
  } catch (error) {
    request.log.error({ connectionId, error: error instanceof Error ? error.message : String(error) }, "Failed to clean up Copilot proxy WebSocket connection on disconnect.");
  }
  if (socket.readyState === socket.OPEN) {
    socket.close(1000, parsed.reason ?? "Extension disconnected.");
  }
  return;
}
```

This ensures `removeConnection` completes (including DB persistence of model deactivation) before the socket closes. If `cleanupConnection` rejects, the error is caught and logged, and the socket is still closed. If the socket was already closed by the time cleanup completes, the `readyState` check prevents a throw on `socket.close()`.

**Why not restructure to `socket.close()` then `await cleanupConnection()`?** The current order (cleanup then close) is correct — the registry's `removeConnection` pushes `stream_error` to pending requests, which requires the socket to still be open (so the error can be sent to the extension). Reversing the order would close the socket before pending requests are cleaned up, losing the error notification to the extension. (In practice, the extension is disconnecting, so it may not receive the error — but the registry's `pendingRequests` cleanup is also about cleaning up the gateway-side `AsyncMessageQueue`, not just notifying the extension. The cleanup-before-close order is correct.)

### D4. Clear heartbeat interval before socket.close() in timeout path

**Chosen: Call `clearInterval(heartbeatInterval)` before `socket.close()` in the timeout callback.**

The heartbeat timeout callback (lines 181-185) currently:

```ts
heartbeatTimeout = setTimeout(() => {
  options.registry.markUnhealthy(connectionId);
  request.log.warn({ connectionId }, "Copilot proxy WebSocket missed heartbeat.");
  socket.close(1001, "Heartbeat timeout.");
}, options.config.heartbeatTimeoutMs);
```

After:

```ts
heartbeatTimeout = setTimeout(() => {
  clearInterval(heartbeatInterval);
  options.registry.markUnhealthy(connectionId);
  request.log.warn({ connectionId }, "Copilot proxy WebSocket missed heartbeat.");
  socket.close(1001, "Heartbeat timeout.");
}, options.config.heartbeatTimeoutMs);
```

`cleanupConnection()` also calls `clearInterval(heartbeatInterval)` (line 172), so this is belt-and-suspenders — the interval is cleared by whoever runs first (the timeout callback or the close handler). But clearing it in the timeout callback closes the window where the interval could fire between `socket.close()` and the `close` event reaching `cleanupConnection()`.

**Why not also guard the interval's `socket.send` with `readyState` (D2)?** We do — D2's first guard covers the interval callback. Both fixes are complementary: D2 prevents a throw if the interval fires on a non-OPEN socket, and D4 prevents the interval from firing at all after the timeout path triggers. Both are needed for defense in depth.

### D5. Idempotent cleanup: the existing `cleanedUp` guard is sufficient

**Chosen: No structural change. Verify and document the idempotency contract.**

The `cleanedUp` boolean is set synchronously at the top of `cleanupConnection()`:

```ts
const cleanupConnection = async (): Promise<void> => {
  if (cleanedUp) return;       // ← synchronous check
  cleanedUp = true;            // ← synchronous set, before any await
  clearInterval(heartbeatInterval);
  clearHeartbeatTimeout();
  await options.registry.removeConnection(connectionId);  // ← first await
  request.log.info(...);
};
```

Because JavaScript is single-threaded and the `cleanedUp` check-and-set happens before the first `await`, no concurrent invocation can pass the guard. Even if `close` and `error` events fire "simultaneously" (which in Node.js means they are queued as microtasks/macrotasks), only one execution can set `cleanedUp = true` — the other sees `true` and returns.

**Race condition analysis: can `close` and `error` fire simultaneously?**

In the `ws` library, `close` and `error` events are emitted via `EventEmitter.emit`, which is synchronous. They are emitted from different code paths:
- `error` is emitted when the underlying socket has a transport error.
- `close` is emitted when the WebSocket closing handshake completes or the socket is destroyed.

In practice, a transport error triggers `error` first, then `close` (the socket is destroyed, which triggers `close`). They are never emitted in the same call stack — `emit` is synchronous, and the `ws` library emits them sequentially. But even if they were, the `cleanedUp` guard handles it.

**What about `disconnect` + `close`?** The `disconnect` message triggers `cleanupConnection()` then `socket.close(1000, ...)`. The `socket.close()` triggers the `close` event, which calls `cleanupConnection()` again. The second call sees `cleanedUp = true` and returns immediately. This is the designed flow and works correctly today.

**Conclusion:** The guard is sufficient. No `mutex`, `lock`, or `once()` wrapper is needed. The spec SHALL document this idempotency contract so future maintainers understand the invariant.

## Risks / Trade-offs

- **`.catch()` handlers add logging noise on transient errors:** If `removeConnection` fails (e.g., DB connection blip), the `.catch()` logs an error. This is the intended behavior — the error was previously silent. The log level is `error`, which is appropriate for a cleanup failure that may leave stale model state.

- **`readyState` checks add minor branching complexity:** Each check is a single `if` statement. The readability impact is minimal and the safety benefit is significant. The checks are only at sites where an `await` precedes the send/close, or where the socket can close between firings (heartbeat interval).

- **Awaiting `cleanupConnection()` in the disconnect handler adds latency to disconnect:** The `await` blocks the message handler until `removeConnection` completes. In the persistence-enabled path, `removeConnection` calls `persistDisconnect`, which does DB writes (marking models inactive, recalculating chain status). This could take 10-100ms. This is acceptable — the disconnect handler is not on a hot path, and the alternative (fire-and-forget) risks the socket closing before cleanup completes, which can cause model-state inconsistency.

- **`clearInterval` in the heartbeat timeout is redundant with `cleanupConnection`:** True — `cleanupConnection` also clears the interval. The redundancy is intentional defense in depth: the timeout callback runs before the `close` event fires (because `socket.close()` is asynchronous), and the interval could fire one more time in that window. The redundant `clearInterval` closes this window.

- **No behavioral change for normal operation:** All guards are in error and edge-case paths. The `readyState === OPEN` check always passes during normal operation. The `.catch()` handler never fires during normal operation. The `await` in the disconnect handler adds a few ms of latency but does not change the outcome.

## Migration Plan

- **Deploy/rollback:** No migration required. The changes are all in error-path logic. Rollback is reverting the code.
- **Test gates:** `pnpm typecheck` and `pnpm test:unit` must pass. New tests for: unhandled rejection on close, send after socket closed, disconnect-during-registration, heartbeat interval cleared on timeout, concurrent close+error idempotency.
- **Feature branch:** `feat/copilot-ws-cleanup-hardening`. Single commit with conventional-commit message.
