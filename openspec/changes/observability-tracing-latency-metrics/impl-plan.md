# Implementation Plan — observability-tracing-latency-metrics

> **Stage 2 (Planner) deliverable.** A dependency-ordered, step-by-step recipe for the
> Stage 3 Coder. All file paths are repo-relative. Every line range cited below was
> verified against the working tree at commit `650dc04` on branch
> `spec/maintainability-route-split-dedupe` (the Stage 1 Architect's HEAD — the
> OpenSpec artifacts are untracked on top of it).
>
> **Working directory:** `~/Codes/Agentic/llm-gateway` (capital `A` in `Agentic`).
> Work in the existing local working copy — do **NOT** run `multica repo checkout`
> (it re-fetches from `origin`, which sits behind the local work). Branch off the
> current branch as `feat/observability-impl` or continue on
> `spec/maintainability-route-split-dedupe`. **No remote push** — local commit only.

## Verified facts from the source tree

These are not re-derivations of `tasks.md`; they are confirmations the Planner made by
reading the actual files, so the Coder does not waste a step re-checking them:

- **`src/shared.ts` exists but has no `nowMillis`.** A1 must add the helper (or inline it
  in `transport.ts`). `shared.ts` already exports `toErrorMessage` (duplicated in
  `transport.ts:274` and `shared.ts:36`), so adding `nowMillis` there is consistent.
- **`createSseReadableStream` (`src/upstream/transport.ts:129`) data-chunk enqueue is at
  `:222`**, immediately followed by `armWatchdog()` at `:223`. The in-loop sequence is
  `clearWatchdog()` (`:218`) → `controller.enqueue(...)` (`:222`) → `armWatchdog()`
  (`:223`). A2's `onFirstChunk` callback fires **right after `:222`, before `:223`**.
  The `[DONE]` enqueue is at `:231`; the error-frame enqueue is at `:247`. Neither must
  fire the callback.
- **`createUpstreamErrorMapper` (`src/upstream/transport.ts:381`) is the single
  upstream-error instrumentation point for all three surfaces.** Each client constructs
  its own mapper instance via this factory
  (`chat-completions-client.ts:78`, `responses-client.ts:74`, `messages-client.ts:79`),
  but the branch logic lives in one place. C6 instruments this factory — the Coder must
  NOT re-instrument per-client.
- **Client `surface` labels (C5 normalization):**
  - `ChatCompletionsClient` → `surface: "/chat/completions"` (`chat-completions-client.ts:79`) → normalize to `/v1/chat/completions`.
  - `ResponsesClient` → `surface: "/responses"` (`responses-client.ts:75`) → normalize to `/v1/responses`.
  - `MessagesClient` → `surface: "/v1/messages"` (`messages-client.ts:80`) → already in route-URL form (no change).
  - Only the **first two** need the one-time string correction.
- **`Fastify({...})` is at `src/app.ts:169`** with no `genReqId` override today (B1) and
  no global `onSend` header hook (B2). The redaction list is at `app.ts:173-182`.
- **`src/config.ts`:** `health_probe_enabled` YAML field at `:80`, `copilot_proxy_enabled`
  at `:83` (the `z.boolean().default(...)` parity pattern for C1). The `AppConfig`
  interface is at `:288-307`; the runtime `loadConfigForRuntime` default object is at
  `:626-641`. Note: gateway-level config fields are also persisted in the `gateway_config`
  DB row — see "Config caveat" below.
- **`src/db/repository.ts` `console.info` sites: `:145`, `:241`, `:370`** — confirmed
  exact. The module is free functions, no class (D1 uses a module-level setter, not a
  constructor). `getDatabase()` is the existing module-level singleton in `src/db/index.ts`.
- **`src/server.ts` bootstrap:** `openDatabase()` at `:8`, `loadConfigForRuntime()` at
  `:10`, `applyDatabaseFallbackConfig` at `:11`, `createApp({ config })` at `:12`.
  `initRepositoryLogger(app.log)` (D1) wires in **after `createApp` returns**, before
  `app.listen`.
- **`prom-client` is NOT in `package.json` dependencies** — C1 adds it.
- **Tests live in `tests/` (not `test/`) and run via `vitest` (`pnpm test` = `vitest run`).**
  Relevant existing files: `tests/robustness.test.ts` and `tests/messages-client.test.ts`
  exercise `createSseReadableStream` (the A2 regression gate); `tests/db-repository.test.ts`
  exercises the repository (the D1 fallback gate); `tests/auth.test.ts` covers auth skip
  paths (C3); `tests/responses-client.test.ts` / `tests/messages-client.test.ts` cover the
  clients (A5–A8 regression).

## Config caveat (read before C1)

The gateway persists reconfigurable fields in the `gateway_config` DB row (migration 010)
and `applyDatabaseFallbackConfig` (`src/runtime-config.ts`) overlays DB values onto the
YAML-loaded config at bootstrap (`server.ts:11`). However, `metrics_enabled` and
`metrics_auth_required` are **new** fields with no DB column — they are boot-time,
env/YAML-only config (parity with `health_probe_enabled`, which is also not in the DB row).
The Coder adds them to the YAML schema (`yamlGatewaySchema`), the `AppConfig` interface,
and both `loadConfig`/`loadConfigForRuntime` config objects. They do **NOT** need a DB
migration, a `gateway_config` column, or an `updateGatewayConfig` allowed-key — they are
not admin-reconfigurable in v1. If the Coder finds `health_probe_enabled` is NOT in the DB
row, `metrics_*` follows the same path.

## Ordered implementation steps

The natural dependency chain is:
**A1 (nowMillis) → A2 (onFirstChunk) → [A3–A8 clients] → C5 surface-normalize the same
clients → B1/B2 (app.ts) → C1 (dep+config) → C2 (collector) → C3 (/metrics) → C4/C7
(response/ratelimit hooks) → C6 (error mapper) → D1 → D2**.

Stage B is independent of Stage A and may be done in parallel by a second pass, but B1/B2
both touch `app.ts`, as do C3/C4/C7 — so all `app.ts` edits should be batched in one
Coder pass to avoid merge friction. Steps below are ordered to minimize context-switching:
A first (clients + transport), then C (metrics, which re-enters the clients via C5/C6),
then B + remaining C (app.ts), then D.

---

### Step 1 — Shared `nowMillis()` helper (task A1)

- **What:** Add `export function nowMillis(): number { return Date.now(); }` to
  `src/shared.ts`. This promotes the existing `Date.now()` pattern from
  `src/routes/ai-chat.ts:236` so the three upstream clients share one timing source.
  Re-export it from `src/upstream/transport.ts` (alongside the existing re-exports) OR
  import it directly in each client from `../shared.js` — the Coder picks one; importing
  from `../shared.js` in the clients and from `./transport.js` re-export is the cleaner
  shape matching the existing `toErrorMessage` duplication. No behavior change.
- **Files:** `src/shared.ts` (modify); optionally `src/upstream/transport.ts` (re-export).
- **Execution type:** `modify`.
- **Depends on:** none.
- **Parallelizable:** no (unblocks A3–A8, C5).

### Step 2 — `onFirstChunk` callback on `createSseReadableStream` (task A2)

- **What:** Extend the `createSseReadableStream` options type
  (`src/upstream/transport.ts:131`) with an optional `onFirstChunk?: () => void`. Add a
  one-shot `let firstChunkFired = false` guard (symmetric with the existing `finished`
  guard at `:151`). Fire the callback **exactly once, immediately after the data-chunk
  enqueue at `transport.ts:222` and before `armWatchdog()` at `:223`**:
  `if (!firstChunkFired) { firstChunkFired = true; opts.onFirstChunk?.(); }`.
  Do NOT fire on the `[DONE]` enqueue (`:231`), the error-frame enqueue (`:247`), or any
  path where `stalled`/`finished` is already set. The callback is optional; existing call
  sites (`chat-completions-client.ts:141`, `responses-client.ts:143`,
  `messages-client.ts:152`) pass no `onFirstChunk` and behave identically.
- **Files:** `src/upstream/transport.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** none (additive-only; independent of A1).
- **Parallelizable:** yes (independent of A1, but A4/A6/A8 consume it).
- **Test:** add a unit test (in `tests/robustness.test.ts` or a new
  `tests/upstream-sse.test.ts`) asserting the callback fires once on the first data chunk
  and does NOT fire on stall (`stalled` path), error frame, or `[DONE]`. This is the #5
  regression gate — the existing `createSseReadableStream` tests must still pass.

### Step 3 — Instrument `ChatCompletionsClient` latency (tasks A3, A4)

- **What:**
  - **A3 (non-stream):** in `createCompletion`
    (`src/upstream/chat-completions-client.ts:86`), set
    `const startedAt = nowMillis()` before the `await this.client.chat.completions.create(...)`
    at `:94`. On success (after `:99`), log
    `{ surface, model: request.model, stream: false, latencyMs: nowMillis() - startedAt, requestId }`
    via `this.logger?.info(...)`. In the `catch` (`:100`), log the failed-attempt
    `latencyMs` **before** `throw this.mapError(error, request, false)` at `:101`.
  - **A4 (stream TTFB):** in `createCompletionStream`
    (`src/upstream/chat-completions-client.ts:105`), set
    `const dispatchedAt = nowMillis()` before the SDK `create()` at `:126`. Pass
    `onFirstChunk: () => this.logger?.info({ surface, model: request.model, stream: true, ttfbMs: nowMillis() - dispatchedAt, requestId }, "Upstream stream first byte received.")`
    into the `createSseReadableStream` options object built at `:131-140`. Do NOT observe
    on stall (the callback never fires — guaranteed by A2).
  - The `surface` label is the client's `this.mapError`-bound surface (`"/chat/completions"`);
    for the **log** line this is fine. The **metric** surface normalization (C5) happens
    in Step 8. Keep log and metric label decisions separate: the log uses whatever
    `surface` the client already carries; only the **metric** requires the route-URL form.
- **Files:** `src/upstream/chat-completions-client.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** Step 1 (A1, `nowMillis`), Step 2 (A2, `onFirstChunk`).
- **Parallelizable:** yes, with Steps 4 and 5 (the three clients are independent files).

### Step 4 — Instrument `ResponsesClient` latency (tasks A5, A6)

- **What:** Apply the Step 3 pattern to `src/upstream/responses-client.ts`.
  - A5 non-stream: `createCompletion` (`:82`), `startedAt` before `:96`, log after `:101`,
    failed-attempt log before `throw this.mapError(...)` at `:103`.
  - A6 stream TTFB: `createCompletionStream` (`:107`), `dispatchedAt` before `:128`,
    `onFirstChunk` callback into the options at `:133-142`.
  - Surface label `"/responses"` (log; metric normalized in Step 8).
- **Files:** `src/upstream/responses-client.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** Step 1 (A1), Step 2 (A2).
- **Parallelizable:** yes, with Steps 3 and 5.

### Step 5 — Instrument `MessagesClient` latency (tasks A7, A8)

- **What:** Apply the Step 3 pattern to `src/upstream/messages-client.ts`.
  - A7 non-stream: `createCompletion` (`:87`), `startedAt` before `:101`, log after `:106`,
    failed-attempt log before `throw this.mapError(...)` at `:108`.
  - A8 stream TTFB: `createCompletionStream` (`:112`), `dispatchedAt` before `:137`,
    `onFirstChunk` callback into the options at `:142-151`.
  - Surface label `"/v1/messages"` (already in route-URL form — no C5 normalization needed
    for this client, but the Coder still passes it through the same code path for symmetry).
- **Files:** `src/upstream/messages-client.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** Step 1 (A1), Step 2 (A2).
- **Parallelizable:** yes, with Steps 3 and 4.

### Step 6 — `prom-client` dep + metrics config (task C1)

- **What:**
  - Add `prom-client` to `package.json` `dependencies` (run `pnpm add prom-client`).
  - Add two YAML fields to `yamlGatewaySchema` (`src/config.ts:74-99`), following the
    `z.boolean().default(...)` pattern at `:80`/`:83`:
    `metrics_enabled: z.boolean().default(true)` and
    `metrics_auth_required: z.boolean().default(false)`.
  - Add `metricsEnabled: boolean` and `metricsAuthRequired: boolean` to the `AppConfig`
    interface (`src/config.ts:288-307`).
  - Wire them into BOTH config-assembly objects: `loadConfig` (`src/config.ts:674-689`)
    and `loadConfigForRuntime` (`src/config.ts:626-641`), reading from `parsed.metrics_enabled`
    / `parsed.metrics_auth_required` (loadConfig) or the defaults `true`/`false`
    (loadConfigForRuntime, parity with how `healthProbeEnabled` is defaulted there).
  - See the **Config caveat** above: NO DB migration, NO `gateway_config` column, NO
    `updateGatewayConfig` allowed-key — these are env/YAML-only, like `health_probe_enabled`.
- **Files:** `package.json` (modify), `src/config.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** none (independent foundation for C2/C3).
- **Parallelizable:** yes (independent of all A-steps).

### Step 7 — Metrics collector module (task C2)

- **What:** Create `src/metrics/collector.ts` defining five `prom-client` instruments on a
  shared `Registry` (a module-level singleton `collectMetrics` object):
  - `gateway_requests_total` — `Counter`, labels `surface`/`method`/`status_class`.
  - `gateway_upstream_latency_ms` — `Histogram`, labels `surface`/`model`/`stream`,
    buckets `[5,10,25,50,100,250,500,1000,2500,5000,10000]`.
  - `gateway_upstream_errors_total` — `Counter`, labels
    `surface`/`model`/`status_class`/`error_kind`.
  - `gateway_rate_limit_hits_total` — `Counter`, labels `surface`.
  - `gateway_in_flight_requests` — `Gauge`, labels `surface`.
  Export the singleton and (for testability) a way to reset/inspect. Use `prom-client`
  `collectDefaultMetrics` is NOT required (gateway-specific metrics only; default metrics
  are out of scope unless the Coder wants process-level — leave them OFF to keep cardinality
  bounded, per design.md Decision 4).
- **Files:** `src/metrics/collector.ts` (new).
- **Execution type:** `new_file`.
- **Depends on:** Step 6 (C1, `prom-client` installed).
- **Parallelizable:** no (C3–C7 consume the singleton).

### Step 8 — C5 surface-label normalization (task C5, latency-observe half)

- **What:** Two coordinated changes, both using the `nowMillis` points from Steps 3–5:
  1. **Normalize the client `surface` field** to the route-URL form at the three
     `surface:` assignments: `chat-completions-client.ts:79`
     (`"/chat/completions"` → `"/v1/chat/completions"`),
     `responses-client.ts:75` (`"/responses"` → `"/v1/responses"`).
     `messages-client.ts:80` (`"/v1/messages"`) is already correct — no change.
     This is the one-time string correction called out in `tasks.md` C5. **After this
     change, the `surface` label is the SAME for both logs and metrics**, so the A3–A8 log
     lines (Steps 3–5) now emit the route-URL form too — verify the existing
     log-message strings (e.g. `"Calling upstream /chat/completions via OpenAI SDK."` at
     `chat-completions-client.ts:120`) are NOT broken by changing the `surface` constant;
     those are separate string literals and stay as-is.
  2. **Observe the histogram** on non-stream completion (after the success log in A3/A5/A7)
     and on stream first-chunk (inside the `onFirstChunk` callback in A4/A6/A8):
     `collector.upstreamLatencyMs.observe({ surface, model, stream }, latencyMsOrTtfbMs)`.
     Do NOT observe on failure (the error counter in Step 10 handles that).
  The Coder may centralize the observe call in a shared helper in `transport.ts` (a
  `recordUpstreamLatency(surface, model, stream, ms)` thin wrapper) to avoid triplicating
  the `observe` call — this matches the #5 symmetry rationale and is the recommended shape,
  but per-client inline `observe` is also acceptable.
- **Files:** `src/upstream/chat-completions-client.ts`, `src/upstream/responses-client.ts`,
  `src/upstream/messages-client.ts` (all modify); optionally `src/upstream/transport.ts`
  (shared observe helper).
- **Execution type:** `modify`.
- **Depends on:** Steps 3–5 (A3–A8, the timing points), Step 7 (C2, the collector
  singleton), Step 6 (C1, dep).
- **Parallelizable:** no (re-enters the files Steps 3–5 just edited).

### Step 9 — `genReqId` + `onSend` response-echo hook (tasks B1, B2)

- **What:** Both edits in `src/app.ts`, batched in one pass:
  - **B1:** Add `genReqId: (req) => { const inbound = req.headers["x-request-id"];
    if (typeof inbound === "string" && inbound.length > 0 && inbound.length <= 128 &&
    !/[\r\n]/.test(inbound)) return inbound; return randomUUID(); }` to the `Fastify({...})`
    options at `app.ts:169-184`. Import `randomUUID` from `node:crypto` (no new dep).
    Validate: reject empty, >128 chars, or control/newline chars → fall back to a fresh
    UUID (log-injection prevention). Preserves #3's `applyRequestId` upstream wiring
    (`transport.ts:338`) — only the *value* of `request.id` changes (UUID vs integer);
    `applyRequestId` itself is untouched.
  - **B2:** After the app is created (after `app.ts:184`), register a global `onSend` hook:
    `app.addHook("onSend", async (request, reply, payload) => { const existing =
    reply.getHeader("X-Request-ID"); if (existing === undefined) reply.header("X-Request-ID",
    request.id); return payload; })`. Idempotent (set-if-absent) — a route that already set
    the header wins. Covers all routes (the `responsesRoutes` plugin, `ai-chat`, `/healthz`,
    `/metrics`, 429 rate-limit replies).
- **Files:** `src/app.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** none (independent of A/C; but batches with C3/C4/C7 which also touch `app.ts`).
- **Parallelizable:** no (shares `app.ts` with Steps 11/12/13 — do all `app.ts` edits together).
- **Test:** add a test asserting `X-Request-ID` is present on 2xx, 4xx, 5xx, and 429
  responses, and that a route-set header is not overwritten. Tests go in `tests/auth.test.ts`
  or a new `tests/request-id.test.ts`.

### Step 10 — C6 upstream-error counter in `createUpstreamErrorMapper` (task C6)

- **What:** Instrument `createUpstreamErrorMapper` (`src/upstream/transport.ts:381`) — the
  **single** error instrumentation point for all three surfaces. The Coder must NOT
  re-instrument per-client. Increment `gateway_upstream_errors_total` in each branch with
  the matching `error_kind` and `status_class`:
  - **Branch 1 — timeout** (`isTimeoutError`, `transport.ts:405-419`): `error_kind="timeout"`,
    `status_class="5xx"`. Increment at `:418` (before `return new UpstreamTimeoutError(...)`).
  - **Branch 2 — `instanceof apiErrorCtor`** (`transport.ts:421-448`): split via
    `constructor.name === "APIConnectionError"`:
    - If `APIConnectionError` (connection subclass, `status === undefined`):
      `error_kind="connection"`, `status_class="5xx"`. Increment before the
      `return new UpstreamHttpError(apiError.status ?? 502, ...)` at `:443`.
    - Otherwise (real upstream HTTP response): `error_kind="upstream_http"`,
      `status_class` derived from `apiError.status ?? 502` (classify `4xx`/`5xx` from the
      numeric status). Increment before `:443`.
  - **Branch 3 — catch-all** (`transport.ts:450-462`, plain `new Error(...)`):
    `error_kind="connection"`, `status_class="5xx"`. Increment before `:459`.
  - The `surface` label is the mapper's `deps.surface` (already normalized to route-URL
    form by Step 8). `model` comes from `request.model`.
  - Use a small `statusClassFromCode(code: number)` helper (`2xx`/`4xx`/`5xx`) — can live
    in `transport.ts` or `metrics/collector.ts`.
- **Files:** `src/upstream/transport.ts` (modify); optionally `src/metrics/collector.ts`
  (status-class helper).
- **Execution type:** `modify`.
- **Depends on:** Step 7 (C2, collector), Step 8 (C5, normalized `surface`).
- **Parallelizable:** no (touches the mapper all three clients depend on).

### Step 11 — `/metrics` endpoint (task C3)

- **What:** Register `GET /metrics` in `src/app.ts`, gated by `config.metricsEnabled`:
  - If `metricsEnabled === false`: do not register → `GET /metrics` returns 404 (Fastify
    default for unregistered routes).
  - If `metricsEnabled === true`:
    - When `metricsAuthRequired === false`: `/metrics` is unauthenticated. Add `/metrics`
      to the `SKIP_AUTH_URLS` set in `src/auth.ts:5` **only when `metricsAuthRequired` is
      false**. Since `SKIP_AUTH_URLS` is a module-level constant, the conditional skip is
      best done by extending `isAuthSkippedPath` to accept the metrics-auth config, OR by
      adding `/metrics` to the skip set unconditionally and gating the data-endpoint auth
      hook to still require auth on `/metrics` when `metricsAuthRequired` is true. The
      cleanest: make `isAuthSkippedPath` check a passed-in `metricsAuthRequired` flag, or
      register the `/metrics` route with its own auth check that reuses `extractAuthToken` +
      `constantTimeEquals` when `metricsAuthRequired` is true. The Coder chooses; the
      invariant is: `/metrics` skips auth iff `metricsAuthRequired === false`.
    - When `metricsAuthRequired === true`: `/metrics` is NOT in the skip set → flows
      through the normal `registerAuthHook` (reuse the existing data-endpoint auth path).
    - Handler: `reply.type("text/plain; version=0.0.4; charset=utf-8")
      .send(await collector.registry.metrics())`.
  - Rate limiter: the rate-limit hook (`app.ts:65-100`) already gates on
    `request.method !== "POST"` returning early (`:72`), so `GET /metrics` is never
    rate-limited. Verify and add a one-line comment documenting this. No code change needed
    for the rate-limit exclusion.
- **Files:** `src/app.ts` (modify), `src/auth.ts` (modify, if the skip set needs the
  conditional).
- **Execution type:** `modify`.
- **Depends on:** Step 6 (C1, config), Step 7 (C2, collector).
- **Parallelizable:** no (shares `app.ts` with Steps 9/12/13).

### Step 12 — C4 request counter + in-flight gauge (task C4)

- **What:** Wire `gateway_requests_total` and `gateway_in_flight_requests` into the global
  response lifecycle in `src/app.ts`:
  - **In-flight gauge:** increment on request entry, decrement on response. Use an
    `onRequest` hook (`collector.inFlight.inc({ surface })`) and the `onSend` hook from
    B2 (`collector.inFlight.dec({ surface })`), OR an `onRequest`+`onResponse` pair.
    Derive `surface` from the route URL (`request.url` → `/v1/responses` etc.); map
    unknown paths to a `surface` of e.g. `"other"` or skip the label (the spec's
    canonical set is the four routes; non-route paths like `/healthz` may be counted under
    a catch-all or skipped — the Coder decides, but `/healthz`/`/metrics` should not
    pollute the data-surface cardinality; a `"system"` or omitted label is acceptable).
  - **Request counter:** in the `onSend` hook (same hook as B2's `X-Request-ID` echo), after
    setting the header, increment `collector.requestsTotal.inc({ surface, method:
    request.method, status_class: statusClassFromCode(reply.statusCode) })`.
  - The `onSend` hook from Step 9 (B2) is the natural home for both the header echo and the
    request counter; the in-flight gauge's `inc` wants `onRequest` and its `dec` wants
    `onSend` (or `onResponse`). Keep the gauge's `inc`/`dec` balanced on every path
    (including 429 short-circuits in the rate-limit hook at `app.ts:98` — those go through
    `onSend` too, so the `dec` fires; ensure the `inc` fired on `onRequest`).
- **Files:** `src/app.ts` (modify), `src/metrics/collector.ts` (modify, if the
  status-class helper lives here).
- **Execution type:** `modify`.
- **Depends on:** Step 7 (C2), Step 9 (B2, the `onSend` hook).
- **Parallelizable:** no (shares `app.ts`).

### Step 13 — C7 rate-limit-hit counter (task C7)

- **What:** In the rate-limit hook's 429 path (`src/app.ts:79-99`, the `if (result.limited)`
  block at `:80`), increment `collector.rateLimitHits.inc({ surface })` with `surface`
  derived from `request.url` (the same `path` already computed at `:82`). Increment before
  the `reply.code(429).send(body)` at `:98`.
- **Files:** `src/app.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** Step 7 (C2).
- **Parallelizable:** no (shares `app.ts` — do Steps 9, 11, 12, 13 in one `app.ts` pass).
- **Note:** `app.ts` is touched by Steps 9, 11, 12, **and** 13. The Coder should batch all
  four into a single editing pass to avoid repeated re-reads and merge friction. They are
  listed as separate steps only for traceability against `tasks.md`.

### Step 14 — D1 `initRepositoryLogger` setter + bootstrap wiring (task D1)

- **What:** Add a module-level `let repositoryLogger: LoggerLike = noopLogger` to
  `src/db/repository.ts` (where `noopLogger` is a local no-op `LoggerLike` — all four
  methods empty). Export `export function initRepositoryLogger(logger: LoggerLike): void {
    repositoryLogger = logger; }`. The logger is resolved at call time (each
  `console.info` site reads `repositoryLogger`). Import `LoggerLike` from
  `src/upstream/transport.js` (the existing `export type { LoggerLike }` at
  `transport.ts:29`). Then in `src/server.ts`, after `const app = createApp({ config });`
  at `:12`, call `initRepositoryLogger(app.log)`. Existing repository tests
  (`tests/db-repository.test.ts`) that never call the setter fall back to the no-op logger
  (parity with the upstream clients' optional-logger pattern) — they must not break.
- **Files:** `src/db/repository.ts` (modify), `src/server.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** none (independent of A/B/C).
- **Parallelizable:** yes (independent of all other steps).

### Step 15 — D2 replace `console.info` sites (task D2)

- **What:** Replace the three `console.info` calls in `src/db/repository.ts` with
  `repositoryLogger.info({ table, key, from?, to? }, "DB status transition")` (structured
  payload):
  - `:145` (`updateModelStatus`): `repositoryLogger.info({ table: "models", key: name,
    from: oldStatus, to: status, reason, timestamp: now }, "DB status transition")`.
  - `:241` (`reactivateOrInsertModel`): `repositoryLogger.info({ table: "models",
    key: model.name, from: "inactive", to: "active", reason: "Copilot proxy reconnected",
    timestamp: now }, "DB status transition")`.
  - `:370` (`updateChainStatus`): `repositoryLogger.info({ table: "model_chains",
    key: name, from: oldStatus, to: status, reason, timestamp: now }, "DB status transition")`.
  - No behavior change; severity (`info`) matches the prior `console.info`. The structured
    fields replace the prior interpolated string. Routing through `app.log` means the
    existing redaction policy (`app.ts:173-182`) applies.
- **Files:** `src/db/repository.ts` (modify).
- **Execution type:** `modify`.
- **Depends on:** Step 14 (D1, the setter and `repositoryLogger`).
- **Parallelizable:** no (same file as Step 14).

---

## Local validation (Coder runs these before handoff)

Run from `~/Codes/Agentic/llm-gateway`:

1. `pnpm typecheck` — `tsc -p tsconfig.json --noEmit`. Must pass with zero errors.
   The new `src/metrics/collector.ts`, the `onFirstChunk` option type, the `genReqId`
   signature, and the `initRepositoryLogger` import are the likely type-check hotspots.
2. `pnpm test` — `vitest run`. Existing suite must pass (instrumentation is additive;
   the only response delta is the new `X-Request-ID` header, which existing tests do not
   assert against — but verify no test does a strict header-equality check that the new
   header would break). New tests added in Steps 2 and 9 must pass.
3. `openspec validate observability-tracing-latency-metrics` — must pass (the spec
   artifacts are unchanged by this plan; this is a sanity check that the change folder is
   still well-formed after the Coder adds `impl-plan.md` if `openspec` tracks it).

The Stage 4 Verifier independently runs the 3-endpoint e2e smoke (`PORT=3001`, hit
`/v1/responses`, `/v1/messages`, `/v1/chat/completions` with `Hi` and `List all files in
the current directory`, plus `GET /metrics` and `X-Request-ID` presence), then stops the
`PORT=3001` instance. The Coder does NOT need to run the e2e smoke (no upstream API keys in
the Coder environment are assumed), but should run `pnpm dev` locally enough to confirm the
app boots without the new config/metrics wiring throwing at startup.

## Handoff notes

- **No remote push.** Commit the plan (this file) and the Coder's implementation locally on
  `feat/observability-impl` (or directly on `spec/maintainability-route-split-dedupe`).
  The commit SHA + branch go in the completion comment.
- **Batch `app.ts`.** Steps 9, 11, 12, 13 all edit `src/app.ts`. Do them in one pass.
- **Batch the clients.** Steps 3, 4, 5, 8 all edit the three client files. Step 8 re-enters
  the files Steps 3–5 edited (to add the metric observe + normalize `surface`). The Coder
  may merge Steps 3+8 (and 4+8, 5+8) per-client to avoid re-editing — i.e. do A3/A4 and the
  C5 normalization + C5 observe for `ChatCompletionsClient` in one edit. The steps are
  split here only for traceability against `tasks.md`; merging per-file is encouraged.
- **C6 is the single error point.** `createUpstreamErrorMapper` (`transport.ts:381`)
  instruments all three surfaces' errors. Do NOT add error counters in the clients.
- **C5 normalization is one-time.** Only `chat-completions-client.ts:79` and
  `responses-client.ts:75` need the `/v1/` prefix added; `messages-client.ts:80` is
  already correct.
- **No DB migration.** `metrics_enabled` / `metrics_auth_required` are env/YAML-only, like
  `health_probe_enabled`.
- **`prom-client` is the only new dependency.** `randomUUID` is from `node:crypto` (no dep).
