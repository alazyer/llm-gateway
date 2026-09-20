## Implementation Plan — Copilot WS Cleanup Hardening

**Base branch:** `develop` (HEAD `aa9eb6d`)
**Scope:** `src/copilot-proxy/server.ts` only; tests in `tests/copilot-proxy-websocket.test.ts`
**Design decisions:** D1–D5 from `design.md`

### Task 1 — Add `.catch()` handlers to fire-and-forget `cleanupConnection()` calls

**Files:** `src/copilot-proxy/server.ts`
**Execution type:** modify
**Depends on:** none

**1.1** In the `socket.on("close")` handler (line 259–261), change `cleanupConnection();` to:

```ts
socket.on("close", () => {
  cleanupConnection().catch((error) => {
    request.log.error(
      { connectionId, error: error instanceof Error ? error.message : String(error) },
      "Failed to clean up Copilot proxy WebSocket connection on close.",
    );
  });
});
```

**1.2** In the `socket.on("error")` handler (line 263–265), apply the same `.catch()` pattern with the message variant `"...on error."`.

**Rationale (D1):** The `ws` library expects `close`/`error` handlers to return synchronously. Using `.catch()` preserves that contract while ensuring rejections from `removeConnection` (e.g., DB failure in `persistDisconnect`) are logged, not silently swallowed or emitted as `unhandledRejection`.

---

### Task 2 — Add `socket.readyState` guards before `socket.send()` / `socket.close()` after `await`

**Files:** `src/copilot-proxy/server.ts`
**Execution type:** modify
**Depends on:** none (independent of Task 1)

**2.1** In the heartbeat `setInterval` callback (line 178–186), add `if (socket.readyState !== socket.OPEN) return;` as the first statement, before `clearHeartbeatTimeout()` and `socket.send(...)`. This prevents sending a `ping` frame on a socket that closed between interval firings (before `cleanupConnection` clears the interval).

**2.2** In the `register`/`status_update` branch of the message handler, after the `await options.registry.replaceRegistration(...)` catch block (line 234), wrap the `socket.close(1008, "Invalid model registration.")` call with:

```ts
if (socket.readyState === socket.OPEN) {
  socket.close(1008, "Invalid model registration.");
}
```

**Not guarded (intentionally):**
- `socket.close(1003, "Invalid JSON frame.")` (line 197) — before any `await`; socket is guaranteed OPEN.
- `socket.close(1003, "Invalid protocol frame.")` (line 207) — before any `await`.
- The `addConnection` callback's `socket.send(...)` (line 154) — this is the gateway-to-extension send path, not a fire-and-forget cleanup site; guarding it is out of scope for this change.

**Rationale (D2):** Inline checks at 2 call sites only (not a wrapper function). Only sites where an `await` precedes the send/close, or where the socket can close between firings (heartbeat interval), need guarding.

---

### Task 3 — Await `cleanupConnection()` in the disconnect handler

**Files:** `src/copilot-proxy/server.ts`
**Execution type:** modify
**Depends on:** none (independent of Tasks 1–2)

**3.1** In the `disconnect` message handler (lines 217–221), change from fire-and-forget to awaited with try/catch:

```ts
if (parsed.type === "disconnect") {
  options.registry.markClosing(connectionId);
  try {
    await cleanupConnection();
  } catch (error) {
    request.log.error(
      { connectionId, error: error instanceof Error ? error.message : String(error) },
      "Failed to clean up Copilot proxy WebSocket connection on disconnect.",
    );
  }
  if (socket.readyState === socket.OPEN) {
    socket.close(1000, parsed.reason ?? "Extension disconnected.");
  }
  return;
}
```

**Rationale (D3):** The disconnect handler is inside the `async` message callback, so `await` is available. Awaiting ensures `removeConnection` (including `persistDisconnect` DB writes and pending-request cleanup) completes before `socket.close()`. The `try/catch` catches rejections from `cleanupConnection` and logs them. The `readyState` check (from D2) prevents a throw if the socket already closed during the await.

---

### Task 4 — Clear `heartbeatInterval` before `socket.close()` in the heartbeat timeout path

**Files:** `src/copilot-proxy/server.ts`
**Execution type:** modify
**Depends on:** none (independent of Tasks 1–3)

**4.1** In the heartbeat timeout `setTimeout` callback (lines 181–185), add `clearInterval(heartbeatInterval);` as the first statement:

```ts
heartbeatTimeout = setTimeout(() => {
  clearInterval(heartbeatInterval);
  options.registry.markUnhealthy(connectionId);
  request.log.warn({ connectionId }, "Copilot proxy WebSocket missed heartbeat.");
  socket.close(1001, "Heartbeat timeout.");
}, options.config.heartbeatTimeoutMs);
```

**Rationale (D4):** `cleanupConnection()` also clears the interval, but only when the `close` event fires. Between `socket.close()` and the `close` event, the interval could fire once more. The redundant `clearInterval` closes this window. This is belt-and-suspenders defense in depth, complementary to D2's `readyState` guard on the interval's `socket.send`.

---

### Task 5 — Verify idempotency of `cleanupConnection()` under concurrent close/error

**Files:** `src/copilot-proxy/server.ts` (comment only, no logic change), `tests/copilot-proxy-websocket.test.ts` (new test)
**Execution type:** modify
**Depends on:** Task 1 (the `.catch()` handlers must be in place before testing concurrent invocation)

**5.1** Verify the `cleanedUp` boolean guard (line 165–176) is set synchronously before the first `await` in `cleanupConnection()`. The check-and-set (`if (cleanedUp) return; cleanedUp = true;`) executes before `clearInterval`, `clearHeartbeatTimeout`, and `await options.registry.removeConnection(...)`. No code change needed — the guard is correct. Add a brief inline comment documenting the idempotency contract:

```ts
// Idempotent: the check-and-set is synchronous before the first await,
// so concurrent close/error invocations cannot both enter the body.
const cleanupConnection = async (): Promise<void> => {
```

**5.2** Add a unit test that simulates concurrent `close` + `error` event firing and asserts `registry.removeConnection()` is called exactly once. See Task 6.5 for the test definition.

**Rationale (D5):** JavaScript is single-threaded; the synchronous check-and-set before the first `await` guarantees only one invocation proceeds. No mutex, lock, or `once()` wrapper is needed.

---

### Task 6 — Add tests for all hardening scenarios

**Files:** `tests/copilot-proxy-websocket.test.ts`
**Execution type:** modify
**Depends on:** Tasks 1–4 (all code changes must be complete before running tests)

The existing test file uses `app.injectWS` for WebSocket testing and `app.inject` for HTTP. Tests use `vitest` (`describe`, `expect`, `it`). All new tests are added as new `it(...)` blocks inside the existing `describe("Copilot proxy WebSocket", ...)`.

**6.1** Test: `cleanupConnection()` rejection in close handler is logged (no unhandled rejection)
- Mock or stub `registry.removeConnection` to reject.
- Close the socket.
- Assert no `unhandledRejection` occurs.
- Assert an error log is emitted (capture via Fastify logger or spy).
- **Spec scenario:** "Rejection in close handler is logged"

**6.2** Test: `socket.send()` for heartbeat ping is skipped when socket is not OPEN
- Connect and register the extension.
- Close the client socket.
- Wait for one heartbeat interval to pass.
- Assert no throw / no crash (the `readyState` guard silently skips the send).
- **Spec scenario:** "Heartbeat ping skipped after socket closed"

**6.3** Test: `socket.close(1008, ...)` after `replaceRegistration` is skipped when socket closed during await
- Connect and register.
- Send a `register` with invalid models that triggers `replaceRegistration` to reject.
- Close the socket during the await (race window).
- Assert no throw.
- **Spec scenario:** "Send skipped after socket closed during replaceRegistration"

**6.4** Test: disconnect handler awaits `cleanupConnection()` before `socket.close()`
- Connect, register, send a `disconnect` message.
- Spy on `removeConnection` or `markClosing` to verify ordering: `removeConnection` resolves before the socket close code is received.
- Assert socket closes with code 1000.
- Assert model is removed from `/v1/models`.
- **Spec scenarios:** "Disconnect handler awaits cleanup", "Disconnect handler still closes the socket after cleanup failure", "Normal disconnect flow"

**6.5** Test: heartbeat interval is cleared before `socket.close()` in the timeout path
- Connect but do NOT send `pong`.
- Wait for heartbeat timeout to fire.
- Assert the interval does not fire again after `socket.close()` (verify by checking that no additional `ping` frames arrive after the timeout-triggered close).
- **Spec scenarios:** "Heartbeat interval cleared on timeout before close", "Normal heartbeat cycle unaffected"

**6.6** Test: concurrent close + error idempotency
- Connect, register.
- Simulate both `close` and `error` events firing (emit error then close, or close then error).
- Assert `registry.removeConnection()` is called exactly once (spy on `removeConnection`).
- Assert no unhandled rejection.
- **Spec scenarios:** "Close and error fire simultaneously", "Close fires after error (sequential)"

**6.7** Test: normal operation regression
- All existing tests must pass without modification.
- Run `pnpm test:unit` and verify the full copilot-proxy test suite passes.
- **Spec scenarios:** "Normal registration flow", "Normal streaming flow", "Normal heartbeat flow", "Normal disconnect flow", "Successful cleanup does not log", "Normal send succeeds when socket is open", "Normal heartbeat cycle unaffected"

---

### Task 7 — Verify and clean up

**Files:** none (verification only)
**Execution type:** coder (verification)
**Depends on:** Tasks 1–6 complete

**7.1** Run `rg -n 'cleanupConnection' src/copilot-proxy/server.ts` and confirm all call sites are either `await`ed (disconnect handler) or have `.catch()` handlers (close handler, error handler).

**7.2** Run `rg -n 'socket\.send|socket\.close' src/copilot-proxy/server.ts` and confirm all post-`await` call sites have `readyState` guards (2 sites: heartbeat interval `socket.send`, message handler `socket.close(1008, ...)`).

**7.3** Run `pnpm typecheck` — must pass with zero errors.

**7.4** Start gateway on a non-default port: `PORT=3001 pnpm dev`. Send a plain chat request to each of the three endpoints with both prompts (`Hi` and `List all files in the current directory`):
- `POST /v1/responses`
- `POST /v1/messages`
- `POST /v1/chat/completions`

All six requests must succeed. Stop the `PORT=3001` instance after verification.

---

### Spec scenario coverage

| Spec requirement | Scenarios | Covered by |
|---|---|---|
| Unawaited cleanupConnection rejections handled | 4 (close handler, error handler, disconnect handler, successful cleanup no log) | Tasks 1, 3, 6.1, 6.4, 6.7 |
| socket.send() checks readyState after async | 3 (send skipped after replaceRegistration, heartbeat ping skipped, normal send succeeds) | Tasks 2, 6.2, 6.3, 6.7 |
| Disconnect handler awaits cleanup before close | 2 (awaits cleanup, still closes after failure) | Task 3, 6.4 |
| Heartbeat interval cleared before close in timeout | 2 (cleared on timeout, normal cycle unaffected) | Task 4, 6.5, 6.7 |
| Idempotent cleanup under concurrent close/error | 2 (simultaneous, sequential) | Task 5, 6.6 |
| No behavior change for normal operation | 4 (registration, streaming, heartbeat, disconnect) | Task 6.7 |

**Total: 17/17 spec scenarios covered.**

---

### Risk mitigation

- **Normal operation unaffected:** All hardening changes are in error and edge-case paths. The `readyState === OPEN` check always passes during normal operation. The `.catch()` handler never fires during normal operation. The `await` in the disconnect handler adds a few ms of latency but does not change the outcome.
- **No new dependencies:** No new imports or libraries. `socket.OPEN` and `socket.readyState` are native `ws` properties.
- **No API changes:** No changes to external API, config, or protocol.
- **Test isolation:** New tests use the same `app.injectWS` / `app.inject` pattern as existing tests. No test infrastructure changes needed.
- **Rollback:** Revert the single commit; no migration required.
