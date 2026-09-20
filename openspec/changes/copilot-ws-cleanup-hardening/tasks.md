# Tasks

## 1. Add `.catch()` handlers to fire-and-forget `cleanupConnection()` calls

- [x] 1.1 In the `socket.on("close")` handler (line 260), change `cleanupConnection();` to `cleanupConnection().catch((error) => { request.log.error({ connectionId, error: error instanceof Error ? error.message : String(error) }, "Failed to clean up Copilot proxy WebSocket connection on close."); });`; verify `pnpm typecheck`
- [x] 1.2 In the `socket.on("error")` handler (line 264), change `cleanupConnection();` to `cleanupConnection().catch((error) => { request.log.error({ connectionId, error: error instanceof Error ? error.message : String(error) }, "Failed to clean up Copilot proxy WebSocket connection on error."); });`; verify `pnpm typecheck`

## 2. Add `socket.readyState` guards before `socket.send()` / `socket.close()` after `await`

- [x] 2.1 In the heartbeat `setInterval` callback (line 178-186), add `if (socket.readyState !== socket.OPEN) return;` before the `socket.send(JSON.stringify({ type: "ping" }))` call on line 180; verify `pnpm typecheck`
- [x] 2.2 In the message handler's `register`/`status_update` branch, after the `await options.registry.replaceRegistration(...)` catch block (around line 234), wrap the `socket.close(1008, ...)` call with `if (socket.readyState === socket.OPEN)`; verify `pnpm typecheck`

## 3. Await `cleanupConnection()` in the disconnect handler

- [x] 3.1 In the `disconnect` message handler (lines 217-221), change from fire-and-forget `cleanupConnection(); socket.close(...)` to `try { await cleanupConnection(); } catch (error) { request.log.error(...); }` followed by `if (socket.readyState === socket.OPEN) { socket.close(1000, parsed.reason ?? "Extension disconnected."); }`; verify `pnpm typecheck`

## 4. Clear `heartbeatInterval` before `socket.close()` in the heartbeat timeout path

- [x] 4.1 In the heartbeat timeout `setTimeout` callback (lines 181-185), add `clearInterval(heartbeatInterval);` as the first statement, before `options.registry.markUnhealthy(connectionId)`; verify `pnpm typecheck`

## 5. Verify idempotency of `cleanupConnection()` under concurrent close/error

- [x] 5.1 Verify the `cleanedUp` boolean guard (line 165-169) is set synchronously before the first `await` in `cleanupConnection()`; document the idempotency contract in a code comment if not already clear; no code change expected
- [x] 5.2 Add a unit/integration test that simulates concurrent `close` + `error` event firing and asserts `registry.removeConnection()` is called exactly once; verify `pnpm test:unit`

## 6. Add tests for all hardening scenarios

- [x] 6.1 Test: `cleanupConnection()` rejection in close handler is logged (no unhandled rejection) — mock `registry.removeConnection` to reject, close the socket, assert error log is emitted
- [x] 6.2 Test: `socket.send()` for heartbeat ping is skipped when socket is not OPEN — close the socket, wait for one heartbeat interval, assert no throw
- [x] 6.3 Test: `socket.close(1008, ...)` after `replaceRegistration` is skipped when socket closed during await — close the socket during the `replaceRegistration` await, assert no throw
- [x] 6.4 Test: disconnect handler awaits `cleanupConnection()` before `socket.close()` — spy on `removeConnection` to verify it completes before socket close
- [x] 6.5 Test: heartbeat interval is cleared before `socket.close()` in the timeout path — trigger heartbeat timeout, assert interval does not fire again
- [x] 6.6 Test: normal registration, streaming, heartbeat, and disconnect flows are unchanged — existing tests pass without modification
- [x] 6.7 Verify `pnpm test:unit` passes (all copilot-proxy tests, registry tests, server tests)

## 7. Verify and clean up

- [x] 7.1 Run `rg -n 'cleanupConnection' src/copilot-proxy/server.ts` and confirm all call sites are either `await`ed or have `.catch()` handlers
- [x] 7.2 Run `rg -n 'socket\.send|socket\.close' src/copilot-proxy/server.ts` and confirm all post-`await` call sites have `readyState` guards
- [x] 7.3 Verify `pnpm typecheck`
- [x] 7.4 Verify gateway starts via `PORT=3001 pnpm dev` and the three endpoints respond to `Hi` and `List all files in the current directory`
