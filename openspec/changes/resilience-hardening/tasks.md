# Tasks — resilience-hardening

Ordered implementation work. Each task cites the requirement it satisfies and the target file(s). Implementation is Stage 2/3 — this list is the Architect's requirement-aligned handoff.

## Stage A — Direct-model retry wiring (upstream-resilience: MODIFIED)

- [x] **A1.** Thread `maxRetries: ctx.config.maxRetries` into the direct-model **streaming** call in `src/routes/request-pipeline.ts` (~line 749): the `client.createCompletionStream(upstreamRequest, request.id, { ... })` options object currently carries `{ timeoutMs, signal: disconnectController.signal, abortController: disconnectController }` — add `maxRetries: ctx.config.maxRetries`. This mirrors the chain path's `gatewayMaxRetries: ctx.config.maxRetries` threading one branch up.
  - *Files:* `src/routes/request-pipeline.ts`
  - *Requirement:* "Direct-model path SHALL apply `max_retries` to `createCompletionStream`" — stream scenario
  - *Risk note:* additive — `resolveRequestOptions` already honors `options?.maxRetries`; the direct path was simply omitting it. No change to `transport.ts` or the clients.

- [x] **A2.** Thread `maxRetries: ctx.config.maxRetries` into the direct-model **non-streaming** call in `src/routes/request-pipeline.ts` (~line 817): the `client.createCompletion(upstreamRequest, request.id, { timeoutMs })` options object — add `maxRetries: ctx.config.maxRetries`.
  - *Files:* `src/routes/request-pipeline.ts`
  - *Requirement:* "Direct-model path SHALL apply `max_retries` to `createCompletion`" — non-stream scenario
  - *Risk note:* same as A1; the `406` streaming-fallback branch's `surface.onStream406({ ..., timeoutMs, ... })` does NOT gain `maxRetries` (the fallback is a single non-stream retry via a `ChatCompletionsTransport`, and the SDK retry on that internal retry is governed by the pivot client's own default — out of scope for v1; the fallback is already an explicit single retry of a 406, not a transient-error retry).

- [x] **A3.** Add a unit test asserting that when `ctx.config.maxRetries` is set (e.g. `2`), the direct-model `createCompletion` and `createCompletionStream` calls receive `maxRetries: 2` in their `PerRequestOptions` (verify via a mock transport / spy on the client's `resolveRequestOptions` output). Today these calls receive no `maxRetries`; the test pins the wiring.
  - *Files:* test file covering `src/routes/request-pipeline.ts` direct-model branch
  - *Requirement:* "Direct-model path SHALL apply `max_retries`" — both scenarios (verification)

## Stage B — Per-model circuit breaker (upstream-resilience: ADDED + chain-executor carve-out)

- [x] **B1.** Create `src/upstream/circuit-breaker.ts` defining: a `CircuitBreakerState` type (`"closed" | "open" | "half-open"`); a `CircuitBreaker` class holding `{ state, consecutiveFailures, openedAt, halfOpenInFlight }` with methods `allow(modelIdentity): { proceed: boolean }` (closed/half-open → proceed; open → proceed iff cooldown elapsed, else short-circuit), `recordSuccess(modelIdentity)` (reset to closed), `recordFailure(modelIdentity, mappedError)` (increment; transition to open at threshold); and a module-level registry `Map<string, CircuitBreaker>` keyed by `${baseUrl}::${upstreamSurface}::${upstreamModel}` with a `getCircuitBreaker(modelIdentity)` accessor. Constructor takes `{ failureThreshold, cooldownMs }`. Add `UpstreamCircuitOpenError` (a `GatewayError` subclass, `statusCode: 503`, carrying `retryAfterSeconds`).
  - *Files:* `src/upstream/circuit-breaker.ts` (new), `src/errors.ts` (add `UpstreamCircuitOpenError` or export from `circuit-breaker.ts`)
  - *Requirement:* "Per-model circuit breaker SHALL short-circuit after consecutive transient failures"; "Circuit breaker SHALL transition closed → open → half-open → closed"
  - *Risk note:* the breaker is in-memory and per-process (parity with the rate limiter / token store); no persistence, no cross-instance coordination — documented as a non-goal.

- [x] **B2.** Add config fields `circuit_breaker_failure_threshold` (default 5, `z.coerce.number().int().positive()`) and `circuit_breaker_cooldown_ms` (default 30000, `z.coerce.number().int().positive()`) to `src/config.ts`, following the existing env-binding pattern. Thread through `AppConfig` and `RuntimeConfig`.
  - *Files:* `src/config.ts`, `src/runtime-config.ts` (if it echoes the config)
  - *Requirement:* supports the circuit-breaker requirements (config foundation)

- [x] **B3.** Consult the breaker at the transport call boundary in `src/upstream/transport.ts` (or in each native client's `createCompletion`/`createCompletionStream`, whichever keeps the instrumentation single-point): BEFORE the SDK `create()` call, `consultCircuitBreaker(modelIdentity)` — if it short-circuits, emit `recordError("circuit_open", 503, model)` (the `#1` counter, additive `error_kind` value) and `throw new UpstreamCircuitOpenError(retryAfterSeconds)`. AFTER the SDK call resolves, `recordSuccess(modelIdentity)` on success or `recordFailure(modelIdentity, mappedError)` on failure (using the MAPPED error's status to classify transient vs non-transient: 429/502/503/504 count, other statuses do not). The `modelIdentity` (`baseUrl`/`upstreamSurface`/`upstreamModel`) is threaded from the call site (the client already has `baseUrl` and `upstreamModel` on the request; `upstreamSurface` is the client's own `surface` field).
  - *Files:* `src/upstream/transport.ts` (or the three native clients if the boundary is per-client), `src/metrics/collector.ts` (verify `recordError` accepts the new `error_kind` value — it should, as `error_kind` is a free-form label)
  - *Requirement:* "Circuit breaker SHALL short-circuit open-state calls without consuming the full timeout"; "Circuit-open path SHALL still emit the error counter" (the `metrics`/`upstream-resilience` counter integration)
  - *Risk note:* the breaker brackets the existing `resolveRequestOptions`/`applyRequestId`/`mapError` flow without altering it — `recordFailure` runs AFTER `mapError` so the mapped error's status is the classification input. The `createUpstreamErrorMapper` test suite is the regression gate.

- [x] **B4.** Carve out `UpstreamCircuitOpenError` in `isRetryableForChain` (`src/chain-executor.ts:87`): add an early `if (error instanceof UpstreamCircuitOpenError) return true;` BEFORE the `GatewayError` non-retryable fallback, so a circuit-open model is skipped (chain advances) rather than terminating the chain. A circuit-open skip is recorded as `ChainAttempt.outcome: "retryable-error"` (no new outcome value).
  - *Files:* `src/chain-executor.ts`
  - *Requirement:* "Chain executor SHALL treat a circuit-open error as retryable and advance to the next model"
  - *Risk note:* one-line carve-out; the chain's existing retryable classification (429/502/503/504 + network) is unchanged. The breaker short-circuit means the chain no longer consumes the full per-model timeout before advancing — the cascading-latency fix.

- [x] **B5.** Surface `UpstreamCircuitOpenError` as HTTP 503 with a `Retry-After` header in the route error path (`sendRouteError` / `src/errors.ts` or the surface error renderers). Verify the 503 path emits the `Retry-After` (seconds = remaining cooldown, capped at `circuit_breaker_cooldown_ms`).
  - *Files:* `src/errors.ts`, `src/routes/*.ts` (the `sendRouteError` path)
  - *Requirement:* "Circuit-open SHALL surface as HTTP 503 with `Retry-After`"

- [x] **B6.** Unit tests for the `CircuitBreaker` state machine: closed→open at threshold (5 consecutive transient failures); success resets count; open short-circuits without SDK call; half-open after cooldown allows ONE probe; half-open probe success → closed; half-open probe failure → re-open; half-open concurrent requests short-circuit (only one probe in flight); non-transient status (400/401) does NOT count toward threshold. Add a test that a circuit-open skip in the chain executor advances to the next model (does not terminate).
  - *Files:* test file for `src/upstream/circuit-breaker.ts`, test for `src/chain-executor.ts`
  - *Requirement:* all circuit-breaker scenarios (verification)

## Stage C — Per-token rate limiting + Map eviction + default reconciliation (gateway-auth-hardening: MODIFIED)

- [x] **C1.** Reconcile the `rate_limit_rpm` config default from `0` to `60` in `src/config.ts:93` (`z.coerce.number().int().nonnegative().default(60)`). This matches the `gateway-auth-hardening` spec ("default 60"). Update any config-default test that asserts `0`.
  - *Files:* `src/config.ts`
  - *Requirement:* "Default `rate_limit_rpm` SHALL be 60 (reconciled with the spec)"
  - *Risk note:* NOT a breaking change — the limiter is inert without `gateway_auth_token_env` configured (`registerRateLimitHook` returns early on `!config.gatewayAuthToken`). Default deployments (no auth) are unaffected.

- [x] **C2.** Add config field `rate_limit_map_max_entries` (default 10000, `z.coerce.number().int().positive()`) to `src/config.ts`, threaded through `AppConfig`. Add config field `rate_limit_key_hash` if needed (no — hashing is unconditional, not configurable).
  - *Files:* `src/config.ts`
  - *Requirement:* supports "Rate-limit Map SHALL be size-bounded with eviction"

- [x] **C3.** Change the limiter key from `request.ip` to the **auth-token identity**: in `registerRateLimitHook` (`src/app.ts`), extract the gateway token (reuse `extractAuthToken` from `src/auth.ts`) per request; if present, key on `sha256(token).slice(0, 16)` (a `crypto.createHash("sha256")` truncated hex — raw token never stored as a Map key); if absent, fall back to `request.ip`. Pass the resolved key (not `request.ip`) to `limiter.check(key, Date.now())`. The limiter's `check(ip, now)` signature is renamed conceptually to `check(key, now)` — the function is key-agnostic. **Keep the ai-chat `userId`-keyed limiter in `src/routes/ai-chat.ts` UNTOUCHED** (distinct surface, distinct budget).
  - *Files:* `src/app.ts` (`registerRateLimitHook`), `src/rate-limit.ts` (if the `check` param needs renaming/comment update; the function is already key-agnostic)
  - *Requirement:* "Rate limiter SHALL key on the auth-token identity when authenticated, falling back to IP"; "Raw token SHALL NOT be stored as a Map key (hashed)"
  - *Risk note:* when the gateway uses a single shared token (the gateway auth model), all authenticated clients share one budget — acceptable, documented; per-user budgets are the ai-chat limiter's job. The hashing closes a credential-storage-in-memory concern.

- [x] **C4.** Add Map size-cap + eviction to `createIpRateLimiter` in `src/rate-limit.ts`: accept `maxEntries` in `RateLimitOptions`; in `check()`, after the window filter, if `windows.size >= maxEntries` AND the current key is new (not already in the Map), sweep and delete keys whose `number[]` is empty (no in-window activity — stale/idle keys); if the cap is still exceeded (all keys active), delete the oldest key (by first-timestamp). The sweep runs only on overflow (amortized — the hot path is O(1) when in-bounds). Bound the Map to O(maxEntries).
  - *Files:* `src/rate-limit.ts`
  - *Requirement:* "Rate-limit Map SHALL be size-bounded and evict idle/stale keys on overflow"
  - *Risk note:* the existing per-`check` window filter already drops stale timestamps per-key; the eviction drops stale KEYS (bounded memory under key rotation). Existing rate-limiter tests pass (the eviction only triggers on overflow, which existing tests don't hit) — add new tests for the cap.

- [x] **C5.** Wire `maxEntries: config.rateLimitMapMaxEntries` into the `createIpRateLimiter({ windowMs: 60_000, maxRequests: rpm })` call in `src/app.ts` (add `maxEntries: config.rateLimitMapMaxEntries`).
  - *Files:* `src/app.ts`
  - *Requirement:* supports the Map-eviction requirement (wiring)

- [x] **C6.** Unit tests: per-token keying (authenticated request keys on token hash; unauthenticated falls back to IP; raw token never appears as a Map key — assert via inspecting the limiter's internal `windows` keys); Map eviction (cap reached → idle keys evicted; all-active → oldest evicted; in-bounds → no eviction, hot path O(1)). Update any existing rate-limit test that asserts the key is `request.ip`.
  - *Files:* test files for `src/rate-limit.ts` and `src/app.ts` rate-limit hook
  - *Requirement:* all per-token rate-limiting scenarios (verification)

## Stage D — Multi-model `/healthz` aggregation (enhanced-health: MODIFIED)

- [x] **D1.** Add config field `health_probe_quorum` (default `"all"`, `z.enum(["all", "majority"])`) to `src/config.ts`, threaded through `AppConfig`.
  - *Files:* `src/config.ts`
  - *Requirement:* supports the multi-model aggregation requirement (quorum config)

- [x] **D2.** Rewrite the `/healthz` upstream-probe block in `src/app.ts` (~line 318–355) to: collect the distinct `baseUrl`s across ALL configured models (deduplicate — one probe per `baseUrl`, not per model); probe each `${baseUrl}/models` concurrently via `Promise.allSettled` with `AbortSignal.timeout(5000)` per probe (the existing `fetchFn`/`options.fetchFn` reuse); aggregate per-`baseUrl` reachability into an `upstreams: [{ baseUrl, status: "reachable"|"unreachable", latencyMs? }]` array; compute the aggregate `upstream` (`"reachable"` if all reachable, `"unreachable"` if none, `"degraded"` if some-but-not-all); apply the quorum (`"all"` → `ok: false`/503 if any unreachable; `"majority"` → `ok: true` if a majority reachable). Preserve the existing top-level fields (`ok`, `models`, `configured`); the `upstreams` array is additive. The `models` count is unchanged (counts configured models, not reachable providers).
  - *Files:* `src/app.ts`
  - *Requirement:* "Health probe SHALL iterate all configured models (deduplicated by baseUrl)"; "Health probe SHALL aggregate per-model reachability"; "Health probe SHALL honor a configurable quorum"
  - *Risk note:* a single-model gateway produces a one-element `upstreams` array and an aggregate identical to today's single-probe behavior — no semantic change for single-provider deployments. The `health_probe_enabled` gate (default false) is unchanged.

- [x] **D3.** Update the `/healthz` response-shape tests: existing assertions on `{ok, models, configured, upstream}` still pass (the aggregate `upstream` value is preserved); add assertions for the `upstreams` array (per-baseUrl status, latencyMs), the `"degraded"` aggregate, and the quorum behavior (`"all"` vs `"majority"`). Add a multi-provider test (3 distinct baseUrls, one down → `"degraded"` / `ok: false` under `"all"`, `ok: true` under `"majority"`).
  - *Files:* test file for `src/app.ts` `/healthz`
  - *Requirement:* all multi-model health-probe scenarios (verification)

## Stage E — Verification (Stage 4 gate, not implementation)

- [x] **E1.** `openspec validate resilience-hardening` passes.
- [x] **E2.** Existing test suite passes (the direct-model retry wiring is additive; the breaker brackets the existing flow; the rate-limit keying changes only the key source; the `/healthz` change is additive on the response shape; the `rate_limit_rpm` default change may require one config-default test update).
- [ ] **E3.** Gateway verification: start on `PORT=3001`, confirm all three endpoints (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) respond to `Hi` and `List all files in the current directory`. Confirm `GET /healthz` returns 200 with the `upstreams` array. Confirm a transient upstream failure (mock a 503) with `max_retries > 0` retries on the direct-model path (not just chains). Stop the `PORT=3001` instance. — E2e suite (12 passed): 3×2 matrix all 200. Gateway PORT=3001: healthz returned 200 (`{"ok":true,"models":1,"configured":true}`; `upstreams` absent — `health_probe_enabled` defaults false). 503 retry path covered by `tests/robustness.test.ts` (maxRetries 1/2, transient 503 → retry) and `tests/chain-handler-integration.test.ts` (503 retryable in chains). Instance stopped.
