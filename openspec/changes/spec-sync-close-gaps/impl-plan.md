# Implementation Plan — spec-sync-close-gaps (Stage 3 reconciliation pass)

## Context

Stage 1 (Architect, COM-551) authored this change: four new canonical
descriptive specs (`workspace-rbac`, `metrics`, `circuit-breaker`,
`rate-limiting`), one reconciled spec (`responses-route-split`), three
`.openspec.yaml` added to in-flight changes, and `CONTEXT.md` wired into
`openspec/config.yaml`. All Stage-1 task checkboxes are done; only the
verification section (5.x) is open — by design, that was out of Architect
scope.

Stage 2 (this plan) hands the Coder a **verify-and-fix-drift pass**, not a
re-write. The Planner's spot checks already confirm every spec symbol traces
to a real code site on `develop@c0f7d83b` and `openspec validate
spec-sync-close-gaps` currently reports the change valid. Stage 3's job is to
run that trace exhaustively and correct any drift the exhaustive pass (or a
future `develop` move) surfaces — descriptive-only, no new behavior.

**Base:** `develop @ c0f7d83b`. **Branch:** `agent/architect/com551-spec-sync`
(HEAD `9d990c8`). **No remote push** (human action).

## Steps

### Step 1 — Validation gate (baseline)

Run `openspec validate spec-sync-close-gaps` from the repo root. Confirm it
still reports `Change 'spec-sync-close-gaps' is valid`. This is the entry
gate and the exit gate (Step 6 re-runs it). If it fails before any edits,
surface the failure rather than fixing blindly — a validation regression
means the Architect commit drifted, not that Stage 3 should paper over it.

- **Files:** `openspec/changes/spec-sync-close-gaps/proposal.md`,
  `openspec/changes/spec-sync-close-gaps/design.md`,
  `openspec/changes/spec-sync-close-gaps/tasks.md`,
  `openspec/changes/spec-sync-close-gaps/.openspec.yaml`,
  `openspec/changes/spec-sync-close-gaps/specs/*/spec.md`
- **Execution type:** verify (no edit expected)
- **Depends on:** none

### Step 2 — Per-spec symbol traceability sweep

For each of the five canonical specs, walk every named symbol, route,
config field, and HTTP code the spec mandates and confirm it exists in the
named source file at `develop@c0f7d83b`. Record a one-line trace per
requirement. Fix any mismatch by editing the **spec** to match the code
(descriptive-only — never edit application code in this change). The
Planner's spot checks already confirm these sites exist; this step makes the
check exhaustive and is the work the Verifier (Step 5.x in `tasks.md`) will
rely on.

#### 2a. `openspec/specs/workspace-rbac/spec.md` ← `src/workspace/*` + `src/routes/admin-workspaces.ts`

Trace at minimum: `WorkspaceStorage` interface + `InMemoryWorkspaceStorage`
class (`storage.ts`); `createWorkspace` / `getWorkspace` / `validateToken` /
`listWorkspaces` / `updateWorkspace` / `deleteWorkspace` / token + member +
model-config + usage methods; `Workspace` / `WorkspaceToken` / `WorkspaceMember`
/ `WorkspaceModelConfig` / `UsageRecord` entities (`entity.ts`); `scopeSatisfies`
(`auth.ts`); `ROLE_PERMISSIONS` / `scopeToRole` / `scopeHasPermission` /
`roleHasPermission` / `userHasPermission` (`rbac.ts`); `registerWorkspaceAuth`
(`auth.ts`), `registerWorkspaceContext` (`context.ts`),
`registerUsageTracking` + `estimateCostUsd` + `recordRequestUsage` (`usage.ts`);
`/admin/workspaces` sub-resources + Zod schemas (`admin-workspaces.ts`);
the fail-closed `/admin/*` guard (`src/app.ts:142`).

#### 2b. `openspec/specs/metrics/spec.md` ← `src/metrics/collector.ts` + `src/app.ts`

Trace: singleton `collectMetrics` + `GatewayMetrics` class; the five
instruments by exact metric name (`gateway_requests_total`,
`gateway_upstream_latency_ms`, `gateway_upstream_errors_total`,
`gateway_rate_limit_hits_total`, `gateway_in_flight_requests`) and their
label sets + histogram buckets; `statusClassFromCode` 2xx/4xx/5xx mapping;
`surfaceFromUrl` path classification; `onRequest` in-flight inc + `onSend`
in-flight dec + requests-total inc wiring in `src/app.ts`; `/metrics` route
gating on `metricsEnabled` (default true) and `metricsAuthRequired`
(default false); `collectMetrics.reset()`.

#### 2c. `openspec/specs/circuit-breaker/spec.md` ← `src/upstream/circuit-breaker.ts` + `src/upstream/transport.ts`

Trace: `CircuitBreaker` 3-state machine (`closed`/`open`/`half-open`);
module-level registry keyed `${baseUrl}::${upstreamSurface}::${upstreamModel}`;
`getCircuitBreaker`; `allow` / `recordSuccess` / `recordFailure`
transitions; `failureThreshold` / `cooldownMs` / `halfOpenInFlight`;
`isTransientMappedStatus` (429/502/503/504); `UpstreamCircuitOpenError`
(HTTP 503, `src/errors.ts`); `withCircuitBreaker` (`transport.ts:426`) and
the 6 SDK call sites; `consultCircuitBreaker`; `resetCircuitBreakers`.

#### 2d. `openspec/specs/rate-limiting/spec.md` ← `src/rate-limit.ts` + `src/app.ts` + `src/auth.ts`

Trace: `createIpRateLimiter({ windowMs, maxRequests, maxEntries })`; the
`Map<string, number[]>`; `check(key, now)` admit/reject + non-append-on-reject;
SHA-256-token-hash key (`sha256(token).slice(0,16)`) with `request.ip` fallback;
`registerRateLimitHook` registered iff `gatewayAuthToken` set AND
`rateLimitRpm > 0` (`src/app.ts:72`); method-first + `isAuthSkippedPath`
(`src/auth.ts:6`) POST-only scoping; 429 + `Retry-After` + endpoint-native
body; `gateway_rate_limit_hits_total` inc; `retryAfterSeconds` formula;
`maxEntries` idle-then-oldest eviction; `rate_limit_rpm` default 60 in
`src/config.ts`. Confirm the Reconciliation-with-`gateway-auth-hardening`
note still accurately describes the per-IP→token-hash divergence.

#### 2e. `openspec/specs/responses-route-split/spec.md` ← `src/routes/*.ts` modules

Trace each module's exported symbols against the spec's per-module
requirement (the earlier stale symbols — `createModelRecord`,
`sendError`/`sendAnthropicError`/`sendOpenAiError`,
`isCopilotModelName`/`resolveCopilotModel`/`mapCopilotUsage`,
`readableStreamToAsyncIterable`/`createDisconnectAbortSignal` — must NOT
appear as mandates; the real symbols must):

- `request-pipeline.ts`: `createRequestPipeline`, `Surface<P>`,
  `ParsedRequest`, `CanonicalTranslators`, `PipelineContext`, `resolveModel`,
  `ensureModelRuntimeReady`, `getEffectiveRequestedModel`.
- `request-parsers.ts`: `parseResponseRequest`,
  `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest` + predicates
  + `buildTranslationOptions` / `wrapFieldErrors` / `formatZodError` + the
  `Parsed*Request` types.
- `model-records.ts`: `createModelsList`, `createAnthropicModelsList`,
  `getAllModelRecords` + `ModelRecord` / `AnthropicModelRecord` types.
- `error-senders.ts`: `sendRouteError`, `ErrorFormat`.
- `stream-helpers.ts`: `translateStream`, `translateAnthropicStream`,
  `translateCopilotAnthropicStream`, `translateCopilotResponseStream`,
  `translateWithStreamTranslator`,
  `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`.
- `copilot-proxy-adapter.ts`: `getCopilotProxyModelOrThrow`,
  `dispatchCopilotProxyRequest`, `collectCopilotCompletion`,
  `translateCopilotUsage`, `getCopilotErrorStatus`,
  `createCopilotChatCompletionChunk`, `createCopilotChatCompletionStream`,
  `isAllowedCopilotProxyModel`, `getAllowedCopilotPrefixes`.
- `responses.ts`: thin plugin `responsesRoutes`; re-exports `RouteError` /
  `GatewayError` from `../errors.js` and `createModelsList` /
  `createAnthropicModelsList` from `./model-records.js`.

- **Files:** the five `openspec/specs/*/spec.md` canonical specs (edit only
  if a mismatch is found).
- **Execution type:** modify (conditional — only specs that drift)
- **Depends on:** Step 1

### Step 3 — Hygiene artifacts traceability

Confirm the three in-flight-change `.openspec.yaml` files exist and conform
(`schema: spec-driven` + `created: 2026-09-04`):
`openspec/changes/maintainability-route-split-dedupe/.openspec.yaml`,
`openspec/changes/resilience-hardening/.openspec.yaml`,
`openspec/changes/observability-tracing-latency-metrics/.openspec.yaml`.
Confirm `openspec/config.yaml` `context:` block is populated (not empty) and
mirrors `CONTEXT.md` (surfaces / pivot / request-pipeline glossary). If
`CONTEXT.md` has moved since Stage 1, mirror the delta here.

- **Files:** the three `.openspec.yaml`, `openspec/config.yaml`, `CONTEXT.md`
- **Execution type:** modify (conditional)
- **Depends on:** Step 1

### Step 4 — Improvement #2 coordination (workspace-rbac foundational spec)

This change owns the **foundational descriptive** `workspace-rbac` spec
(in-memory storage as current truth). Improvement #2
(`persist-workspace-state-to-db`, COM-549 branch
`agent/architect/com549-persist-workspace`) owns the **persistence delta**.
Confirm the boundary holds: this spec's "Workspace state SHALL be in-memory
and per-process" requirement explicitly scopes storage as in-memory today,
so #2 can delta it without conflict. Do NOT add persistence behavior here.
Do NOT edit the `workspace-rbac` spec to anticipate #2's delta — that is
speculative and breaks the descriptive-only rule. If #2 has already landed
on `develop` since Stage 1, STOP and surface the conflict to the
Orchestrator rather than silently re-baselining.

- **Files:** `openspec/specs/workspace-rbac/spec.md` (read-only check)
- **Execution type:** verify (no edit expected)
- **Depends on:** Step 2a

### Step 5 — Run the test suite (behavior-preservation sanity)

`responses-route-split` carries a "behavior-preserving" requirement. Run
`pnpm test` (or `npm test`) to confirm the extraction is still intact and
no spec-side edit in Step 2/3 broke a test import path. This is a sanity
gate, not a full regression — the specs are documentation, so a test failure
here means a Step 2 edit accidentally changed a real code reference, not
that the spec is wrong.

- **Files:** none (test run)
- **Execution type:** verify
- **Depends on:** Steps 2, 3

### Step 6 — Re-validate and commit

Re-run `openspec validate spec-sync-close-gaps` (must pass). Commit any
spec fixes to the existing `agent/architect/com551-spec-sync` branch with a
`spec(spec-sync):` message. **No remote push.** If no drift was found
(Step 2/3 made no edits), document that outcome in the completion comment
— "no drift; specs verified accurate against `develop@c0f7d83b`" is a
successful Stage 3 result, not a no-op.

- **Files:** any spec edited in Steps 2–3
- **Execution type:** modify
- **Depends on:** Step 5

## Risks

- **Descriptive-only drift under `develop` movement.** If `develop` advances
  past `c0f7d83b` before Stage 3 runs, a symbol may move/renamed. Mitigation:
  Step 1 baselines against the current HEAD; Step 4's #2 check catches the
  highest-risk movement (workspace persistence). Any other movement → surface
  to Orchestrator rather than chase.
- **CONTEXT.md / config.yaml sync drift.** The glossary is embedded
  (duplicated) in `config.yaml` because OpenSpec has no include mechanism.
  Step 3 re-checks the mirror; the sync note in `config.yaml` is the
  standing mitigation.
- **`gateway-auth-hardening` left stale (intentional).** The
  `rate-limiting` Reconciliation section documents the per-IP→token-hash
  divergence but does not fix `gateway-auth-hardening`'s spec (out of scope,
  owned by that capability). A Verifier unfamiliar with the boundary may flag
  this as a gap — it is not; the handoff note below calls it out.
- **Exhaustive trace is the deliverable.** Spot checks pass; the risk is a
  symbol that's present-but-mis-described (e.g., a label set, a bucket
  boundary, a 4xx that should be 5xx). Step 2's per-requirement walk is what
  catches those — the Coder must not stop at "symbol exists."

## Open questions

- None blocking. The only conditional branch (#2 already landed on `develop`)
  is handled by Step 4's stop-and-surface rule.

## Handoff notes

- Stage 3 is verify-and-fix-drift only. The Planner's spot checks found **no
  drift** — every spec symbol traces to `develop@c0f7d83b`, and
  `openspec validate spec-sync-close-gaps` passes. The Coder's exhaustive
  walk may still surface a mis-description the spot checks missed; if so,
  edit the spec to match the code (never the reverse).
- Descriptive-only: no application code changes in this change. All edits
  land under `openspec/`.
- Commit to `agent/architect/com551-spec-sync` (HEAD `9d990c8`, base
  `develop@c0f7d83b`). No remote push.
- The `gateway-auth-hardening` per-IP staleness is documented, not fixed —
  owned by that capability in a future change.
