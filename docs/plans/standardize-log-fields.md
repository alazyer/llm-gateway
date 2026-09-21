# Plan — Standardize structured request/response log fields

## Context

The gateway's `gateway_*` metrics (landed by `observability-tracing-latency-metrics`, 23/23)
already share one vocabulary: a `surface` label derived from `surfaceFromUrl` (`src/app.ts:42`),
a `model`/`stream` pair, a `status_class` bucket (`statusClassFromCode`,
`src/metrics/collector.ts:22`), and an `error_kind`/`outcome` taxonomy. The **log** side has no
equivalent contract. Today every request-lifecycle log site hand-picks its own field set and
names, so correlating one slow/failing request across the pipeline → upstream client → error
mapper means grepping inconsistent keys:

| Site | Fields today | Gap |
|---|---|---|
| `src/routes/request-pipeline.ts:675` | `requestId, path, stream, requestedModel` | no `surface`, no `method`, name `requestedModel` ≠ `publicModel` |
| `src/routes/request-pipeline.ts:889` | `requestId, publicModel, upstreamModel, upstreamBaseUrl` | no `surface`, no `path`, no `method` |
| `src/routes/request-pipeline.ts:922` | `requestId, clientSurface, declaredUpstreamSurface, resolvedSurface, publicModel` | ad-hoc `*Surface` keys, no `surface`/`upstreamSurface` canonical names |
| `src/routes/request-pipeline.ts:942` / `:1027` | `requestId, publicModel` | no `surface`, no `stream`, no `latencyMs` |
| `src/routes/request-pipeline.ts:619/641/662` | `requestId, workspaceId, error` | no `surface`, no `outcome` |
| `src/routes/error-senders.ts:192` (`logError`) | `requestId, statusCode, statusText` | no `surface`, no `publicModel`, no `outcome` |
| `src/upstream/transport.ts:541/566/594` | `model, stream, statusCode, statusText` | no `requestId`, no `surface`, name `model` ≠ `publicModel` |
| `src/upstream/chat-completions-client.ts:144/160/229` | `surface, model, stream, latencyMs, requestId` | **already canonical** — the reference shape |

This plan normalizes the **field shape** on the existing log sites so a log query and a metric
query use the same vocabulary. It is the **log-side complement** to the landed metrics change —
it does not touch the `gateway_*` instruments.

## Settled constraints (from audit — do not re-litigate)

- **Track:** Light (Planner → Coder → Verifier → Integration). This issue is Stage 1 (Planning).
- **SDD:** opt-in only; **skip the OpenSpec spec delta** — additive observability, no new
  capability, no behavior change. Do NOT create an OpenSpec change proposal or spec artifacts.
  This plan file is the only spec artifact.
- **No behavior change.** No request/response shape change, no new log *messages* on the hot
  path that aren't already logged — this normalizes the *fields* on existing log sites and
  fills in missing canonical fields (e.g. adds `latencyMs` where a log site emits a
  timing-adjacent event but doesn't include it). Do not add net-new log lines that change the
  log-volume contract.
- **Pair with the existing `gateway_*` metrics:** same surface taxonomy (`surfaceFromUrl` in
  `src/app.ts:42`), same labels (`surface`, `model`, `stream`, `status_class`, `error_kind`).
  Log field names mirror metric label names where a label exists.
- A **drift-guard test** is required: it asserts the canonical field set is present at the key
  log sites.

## Design

### 1. Canonical log context shape

Every request-lifecycle log site carries a common field set. Fields are **omitted when genuinely
unavailable** at a site (not set to `null`), so a reader's absence-of-key is meaningful.

```ts
/**
 * Canonical request-lifecycle log context — the normalized field set every
 * pipeline + transport log site carries. Field names mirror the `gateway_*`
 * metric labels (`src/metrics/collector.ts`) so log and metric queries share
 * one vocabulary. Omit a field when it is genuinely unavailable at a site
 * (do not null-pad) — absence is meaningful.
 */
export interface RequestLogContext {
  /** Inbound request id (echoed as X-Request-ID). Always present. */
  requestId: string;
  /** Gateway surface from `surfaceFromUrl` (`src/app.ts:42`); mirrors metric `surface` label. */
  surface: string;
  /** HTTP method of the inbound request. */
  method: string;
  /** Inbound request path (URL without query). */
  path: string;
  /** Whether the request asked for streaming. */
  stream: boolean;
  /** Public model name the caller sent (the `model` field). Canonical name —
   *  supersedes the ad-hoc `requestedModel` (`:675`) and `model` (transport). */
  publicModel?: string;
  /** Upstream model name the gateway resolves to. Paired with `publicModel`. */
  upstreamModel?: string;
  /** Upstream surface the model targets (`chat-completions`/`responses`/`anthropic-messages`). */
  upstreamSurface?: string;
  /** Coarse status class (`2xx`/`4xx`/`5xx`) via `statusClassFromCode`; on response/error logs. */
  statusClass?: string;
  /** Request wall-clock latency in ms (entry → this log site); where timing is available. */
  latencyMs?: number;
  /** Terminal outcome of this lifecycle event. Mirrors the metric `error_kind` taxonomy. */
  outcome?: "ok" | "upstream_error" | "rate_limited" | "circuit_open" | "pivot_fallback" | "budget_rejected";
  /** The error object/message, on error logs only. */
  error?: unknown;
}
```

`statusClass` and `outcome` appear together on response/error logs; `latencyMs` appears wherever
the site is timing-adjacent and a start timestamp is in scope.

### 2. `buildRequestLogContext(...)` helper

A single helper assembles the canonical fields from the pieces already in hand at each site.
It lives next to the pipeline it serves — `src/routes/request-pipeline.ts` — as a module export
so the transport-layer error mapper (`src/upstream/transport.ts`) and `logError`
(`src/routes/error-senders.ts`) can import and reuse the same shape without duplicating the
field list. It is **purely additive field assembly** — it does not log itself; each call site
spreads its result into its existing `log.{level}({...}, msg)` call.

```ts
/**
 * Assemble the canonical {@link RequestLogContext} fields from a FastifyRequest
 * plus the resolved model/surface context. Returns a partial object the caller
 * merges into its log call alongside any site-specific extras. Omits undefined
 * fields so absence stays meaningful. Pure field assembly — does not log.
 */
export function buildRequestLogContext(input: {
  requestId: string;
  surface: string;
  method: string;
  path: string;
  stream: boolean;
  publicModel?: string;
  upstreamModel?: string;
  upstreamSurface?: string;
  statusClass?: string;
  latencyMs?: number;
  outcome?: RequestLogContext["outcome"];
  error?: unknown;
}): RequestLogContext {
  // Strip undefined keys so the emitted record only carries present fields.
  const ctx: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined) ctx[k] = v;
  }
  return ctx as RequestLogContext;
}
```

(Implementation note: the undefined-strip is the whole point of the helper — it lets call sites
pass `upstreamModel` only when `selectedModel` is in scope, without emitting `"upstreamModel":
null` noise. A plain object spread would emit the nulls. The Coder may inline this as a small
local function per file if import churn is undesirable; the contract is the field set, not the
call shape.)

### 3. Call-site refactor (exact sites)

The canonical `surface` for a pipeline log site is `surfaceFromUrl(request.url)` — the **same**
function the metrics hooks use (`src/app.ts:42`, `:271`), so log `surface` and metric `surface`
agree byte-for-byte. `surface.format` (`ErrorFormat`) is **not** the canonical `surface`; it is
the error-response format and stays inside the log *message* where it already is.

#### `src/routes/request-pipeline.ts`

Capture `startedAt = nowMillis()` once at the top of `handle(...)` (after `parsedRequest` is
known, ~`:673`), so every downstream site can compute `latencyMs = nowMillis() - startedAt`.
`nowMillis` is already exported from `src/shared.ts:49` (re-exported by `transport.ts:40`).

| Site | Today | After |
|---|---|---|
| `:675` entry log | `{ requestId, path, stream, requestedModel }` | `buildRequestLogContext({ requestId: request.id, surface: surfaceFromUrl(request.url), method: request.method, path: request.url.split("?")[0] ?? "", stream, publicModel: requestedModel ?? undefined })` — `requestedModel` renamed to `publicModel` |
| `:889` model-selected debug | `{ requestId, publicModel, upstreamModel, upstreamBaseUrl }` | add `surface`, `method`, `path`, `stream`; keep `upstreamBaseUrl` as a site-specific extra |
| `:922` pivot-fallback warn | `{ requestId, clientSurface, declaredUpstreamSurface, resolvedSurface, publicModel }` | canonical base (`surface`, `method`, `path`, `stream`, `publicModel`, `upstreamSurface: selectedModel.upstreamSurface`, `outcome: "pivot_fallback"`); keep `clientSurface`/`resolvedSurface` as site-specific extras |
| `:942` streaming-dispatch info | `{ requestId, publicModel }` | add `surface`, `method`, `path`, `stream`, `upstreamModel`, `latencyMs` |
| `:1027` non-stream dispatch info | `{ requestId, publicModel }` | add `surface`, `method`, `path`, `stream`, `upstreamModel`, `latencyMs` |
| `:1007` 406-fallback info | `{ requestId, publicModel, upstreamStatusCode }` | add `surface`, `method`, `path`, `stream`, `outcome: "pivot_fallback"`; keep `upstreamStatusCode` |
| `:619/641/662` usage-record warn | `{ requestId, workspaceId, error }` | add `surface`, `method`, `path`, `publicModel`, `outcome: "ok"` (usage recording is a post-success side effect); keep `workspaceId` |

The three usage-recording warns (`:619`, `:641`, `:662`) are the only sites without `selectedModel`
in scope (they fire from the usage recorders, which receive `model: string`). They pass
`publicModel: model` from their existing `model` parameter — no signature change, the model name
is already an argument.

#### `src/routes/error-senders.ts` (`logError`, `:192`)

`logError(log, info, requestId)` today emits `{ requestId, statusCode, statusText }` for the
upstream category. Add `surface`, `publicModel`, `outcome`, and `statusClass`:

- The `surface` and `publicModel` are not currently in `logError`'s scope. Rather than thread new
  params through `sendRouteError`'s 5 call signatures, **add two optional params** to
  `sendRouteError`: `surface?: string` and `publicModel?: string`, forwarded to `logError`.
  This is additive (existing callers omit them and behavior is unchanged). The pipeline's single
  `sendRouteError` call (`:1048`) passes `surfaceFromUrl(request.url)` and `selectedModel.name`.
  The ai-chat route's many `sendRouteError` calls (`src/routes/ai-chat.ts`) are out of scope for
  this plan's hot-path normalization — leave them; the drift-guard test covers the pipeline +
  transport sites, not ai-chat. (If the Coder finds a clean way to thread `surface` from
  `surfaceFromUrl` inside `sendRouteError` itself, that is acceptable and avoids the param — but
  the param is the minimal-change default.)
- Map `outcome` from `info.category`: `upstream` → `"upstream_error"`, `circuit-open` →
  `"circuit_open"`, `rate-limited` → `"rate_limited"`, `route` (400 from `max_input_tokens`) →
  `"budget_rejected"` only when the message matches the budget rejection, else omit `outcome`
  (a generic 400 route error is not a budget rejection). The Coder should check `info.details`
  / message; if ambiguous, omit `outcome` on the `route` category rather than mislabel.
- `statusClass`: `statusClassFromCode(info.statusCode)`.

#### `src/upstream/transport.ts` (error mapper, `:541`/`:566`/`:594`)

The error mapper's `deps` (`:497`) already carries `surface`, `logger`, `request` (with
`request.model` and `request.stream`). The three log sites today emit
`{ model, stream, statusCode, statusText }` — **no `requestId`**, and `model` ≠ `publicModel`.

- Add `requestId` to the mapper's context. The mapper is created per-client in
  `chat-completions-client.ts` via `createUpstreamErrorMapper`; the `requestId` is available at
  the call site (`createCompletion`/`createCompletionStream` receive `requestId`). Thread it
  through the mapper's `deps` (or closure) so the log sites can include it. Minimal change: the
  `mapError` closure already has `request` in scope; add `requestId` to the log object from the
  caller's `requestId` argument.
- Rename `model` → `publicModel` (the request's `model` field is the public name; the upstream
  model name is not separately available at the mapper — leave `upstreamModel` omitted here).
- Add `surface` (from `deps.surface`, already present), `outcome: "upstream_error"`,
  `statusClass: statusClassFromCode(statusCode)`.

#### `src/upstream/chat-completions-client.ts` (`:144`/`:160`/`:229`)

These three sites are **already canonical** (`surface, model, stream, latencyMs, requestId`).
The only reconciliation: rename `model` → `publicModel` for vocabulary consistency with the
pipeline. (`upstreamModel` is not in scope here — the client speaks the pivot; omit it.) This is
a field rename on an existing log line, not a new line.

### 4. Naming reconciliation (explicit)

| Old name | Site | Canonical name |
|---|---|---|
| `requestedModel` | `request-pipeline.ts:675` | `publicModel` |
| `model` (transport mapper) | `transport.ts:541/566/594` | `publicModel` |
| `model` (chat-completions-client) | `chat-completions-client.ts:144/160/229` | `publicModel` |
| `publicModel` | `request-pipeline.ts:889/922/942/1027` | `publicModel` (unchanged — already canonical) |
| `upstreamModel` | `request-pipeline.ts:889` | `upstreamModel` (unchanged — the upstream-target field) |
| `clientSurface`/`declaredUpstreamSurface`/`resolvedSurface` | `request-pipeline.ts:922` | kept as site-specific extras; canonical `upstreamSurface` = `selectedModel.upstreamSurface` |
| `statusCode` (error logs) | `error-senders.ts:198`, `transport.ts:545/570` | kept as site-specific; canonical `statusClass` added alongside |
| (no `surface`) | all pipeline/transport sites | `surface` = `surfaceFromUrl(request.url)` |

`upstreamBaseUrl` (`:889`) and `workspaceId` (`:619/641/662`) are **not** in the canonical set but
are kept as site-specific extras — they are useful and not redundant.

### 5. Drift-guard test

A new test file `tests/log-fields-drift-guard.test.ts` asserts the canonical field set is
present at the key log sites, using a **pino test destination** that captures emitted records.
Pattern reference: `tests/upstream-resilience.test.ts:141` (`silentLogger` — a vi.fn mock) and
`tests/chat-completions-client-per-request.test.ts:62` (logger as `{ debug/info/warn/error: vi.fn() }`).

Two assertion styles, one test file:

1. **Field-presence on captured records (pipeline).** Build the request-pipeline app harness
   with a real `pino` instance writing to a capturing destination
   (`pino({ level: "debug" }, stream)` where `stream` collects `JSON.parse`'d records — see
   `tests/request-pipeline.test.ts:177` `buildApp`, but swap `logger: false` for the capturing
   logger). Drive one non-stream and one stream request through the direct-model branch. Assert
   each emitted record at the key sites carries the canonical fields:
   - entry log (`:675`): `requestId`, `surface`, `method`, `path`, `stream`, `publicModel`.
   - model-selected debug (`:889`): `requestId`, `surface`, `publicModel`, `upstreamModel`.
   - non-stream dispatch (`:1027`): `requestId`, `surface`, `stream`, `publicModel`, `latencyMs`.
   - Assert `requestedModel` is **absent** (the rename held) and `surface` equals
     `surfaceFromUrl`'s value for the route.

2. **Field-presence on the transport error mapper.** Unit-test
   `createUpstreamErrorMapper` (or the chat-completions client with a failing mock fetch) with a
   capturing logger; assert the mapped-error warn record carries `requestId`, `surface`,
   `publicModel`, `statusClass`, `outcome: "upstream_error"`, and that `model` (old name) is
   absent.

The test is a **drift guard**: if a future edit drops a canonical field or reintroduces an old
name, the assertion fails. It does not assert log *messages* (those are the log-volume contract
and must not change).

### 6. Test additions and files touched

**New test file:**
- `tests/log-fields-drift-guard.test.ts` — the drift-guard test above.

**No other test files modified** — existing tests use `logger: false` or `silentLogger()` and
assert on HTTP behavior, not log fields; the field additions are additive and don't break them.
(The Coder should run the full suite to confirm; if any existing test greps log output by field
name, update it — but none currently does.)

**Files touched (implementation):**
- `src/routes/request-pipeline.ts` — `buildRequestLogContext` helper + `RequestLogContext` type;
  refactor the 8 log sites listed in §3; capture `startedAt` in `handle`.
- `src/routes/error-senders.ts` — `logError` canonical fields; optional `surface`/`publicModel`
  params on `sendRouteError`.
- `src/upstream/transport.ts` — error-mapper log sites: add `requestId`/`surface`/`publicModel`/
  `statusClass`/`outcome`; rename `model` → `publicModel`.
- `src/upstream/chat-completions-client.ts` — rename `model` → `publicModel` on the 3 already-
  canonical sites.

**Files touched (test):**
- `tests/log-fields-drift-guard.test.ts` (new).

## Trade-offs

- **`latencyMs` on entry/dispatch logs requires a start timestamp.** `handle(...)` captures
  `startedAt = nowMillis()` once at entry — a single `Date.now()` call per request, the same call
  the upstream client already makes (`chat-completions-client.ts:127/197`). **Cost: negligible**
  (one `Date.now()` per request, no allocation). No new hot-path log *lines*: every site that
  gains `latencyMs` is a log line that already exists; we add a field to it, not a line.
- **`sendRouteError` gains two optional params.** Additive — existing callers omit them and
  behavior is unchanged. The alternative (threading `surface` from `surfaceFromUrl` inside
  `sendRouteError`) avoids the param but couples the error sender to the URL taxonomy; the param
  is the more explicit, lower-coupling default.
- **`outcome` mapping on the `route` error category is fuzzy.** A generic 400 (e.g. unknown
  fields, unsupported streaming) is not a `budget_rejected`. The plan maps `outcome` only on
  categories where it is unambiguous (`upstream`, `circuit-open`, `rate-limited`,
  `pivot_fallback`); on `route`, the Coder omits `outcome` unless the error is provably the
  budget rejection. Mislabeling is worse than omission.
- **ai-chat route log sites are out of scope.** `src/routes/ai-chat.ts` has its own
  `sendRouteError` calls and a different surface taxonomy (`"ai-chat"`). Normalizing them is a
  separate effort; this plan covers the three inference surfaces + transport, which is the
  audit's scope. The drift-guard test does not cover ai-chat (stated, not a gap).
- **No log-volume change.** This is the central trade-off the audit settled: normalizing fields
  is additive, but the plan adds zero new log *lines*. Every modified site is an existing log
  call gaining fields, not a new call. If the Coder is tempted to add a new log line (e.g. a
  response-success info log), **do not** — that changes the log-volume contract and is out of
  scope.

## Open questions

None — all constraints are settled by the audit. The Coder may surface one micro-decision during
implementation: whether `buildRequestLogContext` is a shared export or a per-file local
function. Either satisfies the contract (the canonical field set); the shared export is
preferred for drift-resistance (one field list to edit).
