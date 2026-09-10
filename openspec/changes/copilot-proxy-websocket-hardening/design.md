## Context

The Copilot proxy is an opt-in WebSocket endpoint (`/ws/copilot-proxy`) that allows VS Code extensions to register as model providers. The `@fastify/websocket` plugin is registered in `src/app.ts` (line 479) as `void app.register(websocket)` with no options — the underlying `ws.Server` uses its default `maxPayload` of 100 MiB, which is far too large for protocol frames that are always small JSON objects.

The `CopilotProxyConnectionRegistry` in `src/copilot-proxy/registry.ts` manages connections, dispatches inference requests to extensions, and persists model registration/disconnect state to the database. Two methods (`persistRegistration` and `persistDisconnect`) use `console.error` in their catch blocks (lines 424, 463) because the registry class has no access to a Fastify logger — it was constructed without one.

The registry's `dispatchRequest` method calls `selectConnectionForModel` (which sorts candidates by `inFlight` count) but never checks `maxInflightPerConnection` before dispatching. The config option exists (default 4) but is effectively advisory — it influences connection selection order but does not reject dispatch when the limit is reached.

## Goals / Non-Goals

**Goals:**
- Enforce a per-frame WebSocket message size limit at the `ws.Server` level (before the `message` event fires).
- Replace `console.error` calls with structured logging through a logger injected into the registry.
- Enforce `maxInflightPerConnection` in `dispatchRequest` — reject dispatch to a connection at its in-flight cap.
- Keep the change minimal and backward-compatible (logger is optional, tests that construct the registry without a logger continue to work).

**Non-Goals:**
- No `socket.bufferedAmount` checking or send-pausing on the gateway → extension path.
- No changes to the auth model, heartbeat mechanism, or protocol message format.
- No changes to the `AsyncMessageQueue` or stream-frame dispatching logic.
- No changes to the SSE gateway → client backpressure (already handled elsewhere).

## Decisions

### D1. `maxPayload` at the plugin level, not the route level

**Chosen: Set `maxPayload` in the `@fastify/websocket` plugin `options` field.**

The `@fastify/websocket` plugin's `WebsocketPluginOptions` accepts an `options: WebSocketServerOptions` field, which extends `Omit<WebSocket.ServerOptions, 'path'>`. `WebSocket.ServerOptions` includes `maxPayload: number` (bytes). When set, the `ws` library enforces it at the transport level — it reads frame headers, checks the declared payload length against `maxPayload`, and destroys the socket with an error before the `message` event fires. This is the earliest possible enforcement point.

The plugin is registered once in `src/app.ts`:
```ts
void app.register(websocket);
```

After the change:
```ts
void app.register(websocket, {
  options: { maxPayload: copilotProxyConfig.maxPayloadBytes },
});
```

**Why not route-level?** The `@fastify/websocket` plugin creates a single `WebSocket.Server` shared across all WebSocket routes. The `RouteShorthandOptions` for WebSocket routes does not include a `maxPayload` field — only `{ websocket: true }`. So `maxPayload` must be set at the plugin level.

**Trade-off:** Since this gateway has only one WebSocket route (`/ws/copilot-proxy`), the plugin-level setting is equivalent to a route-level setting. If a second WebSocket route were added in the future, the same `maxPayload` would apply — which is acceptable (all WebSocket routes should have a sane default). Operators adding a second WS route with different size needs MUST revisit the `maxPayload` value and consider per-route enforcement if the plugin-level default is unsuitable.

**Default value: 1 MiB (1,048,576 bytes).** Protocol frames are small JSON objects: registration messages with model lists, stream deltas with text chunks, status updates. Even a large model registration with 50 models is well under 10 KiB. 1 MiB provides ~100x headroom while being small enough to prevent memory pressure. The default `ws` `maxPayload` is 100 MiB — 100x our proposed default.

### D2. Logger injection into `CopilotProxyConnectionRegistry`

**Chosen: Add an optional `logger?: FastifyBaseLogger` to the registry constructor options.**

The registry is constructed in `src/app.ts`:
```ts
const copilotProxyRegistry = new CopilotProxyConnectionRegistry({ ... });
```

After the change:
```ts
const copilotProxyRegistry = new CopilotProxyConnectionRegistry({
  ...,
  logger: app.log,
});
```

In `persistRegistration` and `persistDisconnect`, replace:
```ts
console.error(`[registry] Failed to persist ...: ${...}`);
```
with:
```ts
this.logger?.error({ modelId: model.id, error: ... }, "Failed to persist model registration");
```

**Fallback:** When `logger` is `undefined` (not provided, e.g., in unit tests), the catch blocks fall back to `console.error`. This keeps existing tests working without modification.

**Why not pass `request.log` into the registry methods?** The `persistRegistration` and `persistDisconnect` methods are called from `replaceRegistration` and `removeConnection`, which are invoked from the `socket.on("message", ...)` handler in `server.ts`. Threading `request.log` through these method calls would require changing the method signatures of `replaceRegistration`, `removeConnection`, `persistRegistration`, and `persistDisconnect`. Using the Fastify instance logger (`app.log`) is simpler, provides the same structured-logging and redaction guarantees, and is the pattern already used for registry-level operations that are not request-scoped (e.g., connection lifecycle logging). The Fastify instance logger is a `FastifyBaseLogger` with pino structured logging.

**Alternative rejected: Passing the logger as a method parameter.** This couples the registry to a request-scoped logger and requires signature changes across 4+ methods. The registry already owns connection lifecycle state — using the instance logger is consistent with its responsibility boundary.

### D3. Enforce `maxInflightPerConnection` in `dispatchRequest`

**Chosen: Check `inFlight < maxInflightPerConnection` before dispatching.**

Currently `dispatchRequest` calls `selectConnectionForModel`, which sorts candidates by `inFlight` ascending and returns the first. It does not check whether the selected connection is at its in-flight cap. After the change:

```ts
public dispatchRequest(
  request: CopilotProxyRequestMessage,
): CopilotProxyRequestHandle | undefined {
  const connectionId = this.selectConnectionForModel(request.model);
  if (!connectionId) return undefined;

  const connection = this.connections.get(connectionId);
  if (!connection?.sendMessage) return undefined;

  if (connection.inFlight >= this.maxInflightPerConnection) {
    return undefined;  // All capable connections at capacity
  }

  // ... dispatch
}
```

`selectConnectionForModel` SHALL also be updated to filter out connections at their in-flight cap, so load balancing skips saturated connections rather than returning them (only to be rejected by `dispatchRequest`).

**Caller behavior when `dispatchRequest` returns `undefined`:** The calling code in `src/routes/copilot-proxy-adapter.ts` (function `dispatchCopilotProxyRequest`, lines 121-130) already handles `undefined` return by throwing a `RouteError(503, "Copilot models unavailable — VS Code extension not connected.")`. This 503 is the same status the caller already returns today when no connection is found. The `maxInflightPerConnection` enforcement surfaces as the same 503 — no behavior change at the caller. The error message is slightly inaccurate (it says "not connected" when the actual condition is "at capacity"), but improving that message is out of scope for this change.

**The `maxInflightPerConnection` is NOT currently in the registry constructor options.** The constructor (`registry.ts:129-134`) accepts only `{ allowedPrefixes?, persistenceEnabled? }` today, and `app.ts:207` constructs the registry with `{ allowedPrefixes }` only. The Coder SHALL add `maxInflightPerConnection?: number` to the constructor options, default it to `4` when undefined, store it as `this.maxInflightPerConnection`, and wire it from `app.ts` via `copilotProxyConfig.maxInflightPerConnection`. This is a new constructor field, not an existing one being repurposed.

### D4. Backpressure: out of scope

**Decision: No WebSocket-level `bufferedAmount` checking or send-pausing in this change.**

**Rationale:**
1. The gateway → extension path sends `request`, `cancel`, and `ping` frames — these are small, infrequent, and bounded by the number of active requests (itself bounded by `maxInflightPerConnection`).
2. The extension → gateway path sends `stream_delta`, `stream_done`, `stream_error`, `pong`, and `register`/`status_update` frames. The stream frames are bounded by `maxInflightPerConnection` (each in-flight request produces a finite stream). The `maxPayload` limit bounds each frame's size. The registration and status frames are infrequent.
3. The gateway → client SSE path (the actual consumer of stream frames) already has its own backpressure handling in the SSE response writer — if the client is slow, the SSE stream pauses via Node.js stream backpressure, which propagates back through the `AsyncMessageQueue` consumer.
4. Adding `bufferedAmount` checking would require: checking `socket.bufferedAmount` before each `socket.send`, maintaining a per-connection send queue, pausing/resuming the `AsyncMessageQueue` consumer, and handling the `drain` event on the socket. This is a significant complexity increase for a code path where the volume is already bounded by `maxInflightPerConnection`.

**This change enforces `maxInflightPerConnection` (D3), which provides request-level backpressure.** Transport-level backpressure (frame-volume control) is deferred to a future change if profiling shows it is needed.

## Risks / Trade-offs

- **`maxPayload` at plugin level applies to all WebSocket routes** — the gateway has only one WebSocket route today, so this is equivalent to a route-level setting. If a second WebSocket route with different size needs is added, the plugin-level setting would need to be revisited. Risk: low (only one route today).

- **`maxInflightPerConnection` enforcement changes dispatch behavior** — previously, `dispatchRequest` would always dispatch to the least-loaded connection (even if all connections were heavily loaded). After the change, it returns `undefined` (→ HTTP 503) when all capable connections are at capacity. This is the intended behavior, but it changes the failure mode from "overload the extension" to "reject the request." Risk: low — HTTP 503 with `Retry-After` is the correct response for a saturated backend.

- **Logger fallback to `console.error` in tests** — when the registry is constructed without a logger (existing tests), the catch blocks use `console.error`. This preserves backward compatibility but means the `console.error` calls are not fully eliminated from the codebase — they remain as a fallback. Risk: very low — the fallback is only hit in error paths during tests without a logger; in production, the logger is always provided. A lint rule or grep audit can confirm no production path constructs the registry without a logger.

- **Config addition** — a new `copilot_proxy_max_payload_bytes` config option is added with a default of 1,048,576. Existing deployments without this env var get the default, which is more restrictive than the current `ws` default (100 MiB). Risk: very low — protocol frames are always small JSON objects; 1 MiB is 100x the largest expected frame.

## Migration Plan

- **Deploy/rollback:** No migration required. The `maxPayload` is enforced at connection time; existing connections are unaffected (they were already sending small frames). Rollback is reverting the code.
- **Test gates:** `pnpm typecheck` and `pnpm test:unit` must pass. New tests for `maxInflightPerConnection` enforcement. Test that oversized WebSocket frames are rejected (integration test if feasible with the test harness, otherwise unit test for the `maxPayload` value being passed to the plugin).
- **Feature branch:** `feat/copilot-proxy-websocket-hardening`. Single commit with conventional-commit message.

**TOCTOU note (Q5):** The `selectConnectionForModel` → `dispatchRequest` call sequence is synchronous and single-threaded within the Node.js event loop. Between the `selectConnectionForModel` return and the `dispatchRequest` check, no `await` boundary exists, and no other code path can mutate `connection.inFlight` — `incrementInFlight` is called later in `dispatchRequest` itself, not between the two calls. The TOCTOU window is effectively zero in the current single-threaded model. An atomic fetch-and-update pattern is not required. The defensive check in `dispatchRequest` is belt-and-suspenders against future code changes that might introduce an `await` between select and dispatch — it is not closing a real TOCTOU gap today.

## Open Questions

- Should `selectConnectionForModel` filter out connections at their in-flight cap, or should `dispatchRequest` handle it? **Decision: both** — `selectConnectionForModel` filters (so load balancing works correctly), and `dispatchRequest` has a defensive check (in case of a race between select and dispatch). This is belt-and-suspenders and avoids TOCTOU. (Updated: the TOCTOU window is zero today — see note above. The defensive check is future-proofing, not gap-closing.)
