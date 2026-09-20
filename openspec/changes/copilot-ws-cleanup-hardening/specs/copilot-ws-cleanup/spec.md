# copilot-ws-cleanup Specification

## Purpose
Harden the Copilot proxy WebSocket connection cleanup path: handle promise rejections from unawaited `cleanupConnection()` calls, guard `socket.send()` and `socket.close()` with `readyState` checks after async operations, ensure the heartbeat interval is cleared before `socket.close()` in the timeout path, and guarantee idempotent cleanup under concurrent `close`/`error` event firing.

## ADDED Requirements

### Requirement: Unawaited cleanupConnection calls SHALL handle promise rejections
The `close` event handler, `error` event handler, and `disconnect` message handler in `src/copilot-proxy/server.ts` all call `cleanupConnection()` which returns a `Promise<void>`. Each call site that does not `await` the returned promise SHALL attach a `.catch()` handler that logs the rejection via `request.log.error(...)`. This prevents unhandled promise rejections when `removeConnection` fails (e.g., DB error in `persistDisconnect`).

#### Scenario: Rejection in close handler is logged
- **WHEN** a socket emits `close` and `cleanupConnection()` rejects because `registry.removeConnection()` throws
- **THEN** the rejection SHALL be caught by a `.catch()` handler
- **AND** the rejection SHALL be logged via `request.log.error` with the connection ID and error message
- **AND** no `unhandledRejection` event SHALL be emitted

#### Scenario: Rejection in error handler is logged
- **WHEN** a socket emits `error` and `cleanupConnection()` rejects
- **THEN** the rejection SHALL be caught by a `.catch()` handler
- **AND** the rejection SHALL be logged via `request.log.error` with the connection ID and error message
- **AND** no `unhandledRejection` event SHALL be emitted

#### Scenario: Rejection in disconnect handler is logged
- **WHEN** the `disconnect` message handler calls `cleanupConnection()` and it rejects
- **THEN** the rejection SHALL be caught and logged
- **AND** no `unhandledRejection` event SHALL be emitted

#### Scenario: Successful cleanup does not log
- **WHEN** `cleanupConnection()` resolves normally
- **THEN** no error SHALL be logged
- **AND** the `.catch()` handler SHALL not execute

### Requirement: socket.send() SHALL check readyState after async operations
After any `await` expression in the `socket.on("message")` handler, the code SHALL verify `socket.readyState === WebSocket.OPEN` before calling `socket.send()`. The heartbeat interval callback SHALL verify `socket.readyState === WebSocket.OPEN` before sending `ping` frames. If the socket is not open, the send SHALL be skipped silently (no throw, no error log — the cleanup path handles teardown).

#### Scenario: Send skipped after socket closed during replaceRegistration
- **WHEN** the message handler `await`s `replaceRegistration()` and the socket is closed during the await (client disconnect, heartbeat timeout)
- **THEN** the handler SHALL check `socket.readyState` before any subsequent `socket.send()` or `socket.close()` call
- **AND** if `readyState !== WebSocket.OPEN`, the send/close SHALL be skipped
- **AND** no `Error: WebSocket is not open` SHALL be thrown

#### Scenario: Heartbeat ping skipped after socket closed
- **WHEN** the `heartbeatInterval` callback fires and the socket is already `CLOSING` or `CLOSED`
- **THEN** the callback SHALL check `socket.readyState === WebSocket.OPEN` before calling `socket.send(JSON.stringify({ type: "ping" }))`
- **AND** if not open, the ping SHALL be skipped silently

#### Scenario: Normal send succeeds when socket is open
- **WHEN** the socket is `OPEN` and the heartbeat interval fires
- **THEN** `socket.send(JSON.stringify({ type: "ping" }))` SHALL execute normally

### Requirement: The disconnect handler SHALL await cleanupConnection before socket.close
The `disconnect` message handler SHALL `await cleanupConnection()` before calling `socket.close()`. This ensures the registry's `removeConnection` promise (including pending-request cleanup and DB persistence) completes before the socket transitions to `CLOSING`.

#### Scenario: Disconnect handler awaits cleanup
- **WHEN** the extension sends a `disconnect` message
- **THEN** the handler SHALL `await cleanupConnection()` before calling `socket.close(1000, reason)`
- **AND** `registry.removeConnection()` SHALL complete before the socket begins closing

#### Scenario: Disconnect handler still closes the socket after cleanup failure
- **WHEN** `cleanupConnection()` rejects during a disconnect
- **THEN** the handler SHALL still call `socket.close(1000, reason)` (the rejection is caught by the `.catch()` handler per the rejection-handling requirement)
- **AND** the socket SHALL close with code 1000

### Requirement: The heartbeat interval SHALL be cleared before socket.close() in the heartbeat timeout path
The heartbeat timeout callback (which fires when the extension misses a pong) SHALL clear `heartbeatInterval` before calling `socket.close(1001, "Heartbeat timeout.")`. This prevents the interval from firing again between the `socket.close()` call and the resulting `close` event that triggers `cleanupConnection()`.

#### Scenario: Heartbeat interval cleared on timeout before close
- **WHEN** the heartbeat timeout fires (extension missed a pong)
- **THEN** the timeout callback SHALL call `clearInterval(heartbeatInterval)` before `socket.close(1001, ...)`
- **AND** the interval SHALL NOT fire again after `socket.close()` is called

#### Scenario: Normal heartbeat cycle unaffected
- **WHEN** the extension sends pong within the timeout window
- **THEN** the heartbeat interval SHALL continue firing normally
- **AND** no premature clear SHALL occur

### Requirement: cleanupConnection SHALL be idempotent under concurrent close/error invocation
The `close` and `error` event handlers can both fire in response to a transport failure. `cleanupConnection()` SHALL be safe to call concurrently from both handlers. The existing `cleanedUp` boolean guard (set synchronously at the top of the function) SHALL ensure that only the first invocation proceeds to `removeConnection()`. Subsequent invocations SHALL return immediately (resolve `void`) without re-entering the cleanup body.

#### Scenario: Close and error fire simultaneously
- **WHEN** a transport error causes both `close` and `error` events to fire
- **THEN** `cleanupConnection()` SHALL execute its body exactly once
- **AND** the second invocation SHALL return immediately without calling `registry.removeConnection()` again
- **AND** `registry.removeConnection()` SHALL be called exactly once for the connection

#### Scenario: Close fires after error (sequential)
- **WHEN** the `error` event fires first, then the `close` event fires
- **THEN** the first call SHALL set `cleanedUp = true` and proceed with cleanup
- **AND** the second call SHALL see `cleanedUp === true` and return immediately

### Requirement: No behavior change for normal operation
All hardening changes SHALL be confined to error and edge-case paths. The following normal-operation behaviors SHALL remain unchanged:

#### Scenario: Normal registration flow
- **WHEN** a connected extension sends a valid `register` message
- **THEN** the handler SHALL process the registration identically to the current behavior
- **AND** `replaceRegistration()` SHALL be called and awaited as before
- **AND** the model SHALL appear in `/v1/models`

#### Scenario: Normal streaming flow
- **WHEN** a registered extension receives and responds to a dispatch request with stream deltas
- **THEN** the stream SHALL be forwarded to the client identically to the current behavior
- **AND** no additional latency or errors SHALL be introduced

#### Scenario: Normal heartbeat flow
- **WHEN** the extension responds to ping with pong within the timeout window
- **THEN** the heartbeat cycle SHALL function identically to the current behavior
- **AND** no premature disconnect SHALL occur

#### Scenario: Normal disconnect flow
- **WHEN** the extension sends a `disconnect` message
- **THEN** the socket SHALL close with code 1000 as before
- **AND** the registry SHALL remove the connection as before
