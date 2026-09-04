## Why

Four shipped capabilities have no canonical OpenSpec spec, one canonical spec
is stale and diverges from the code it describes, three in-flight changes are
invisible to OpenSpec tooling, and the repo's domain glossary is not wired into
OpenSpec's context. This gap-fill closes those specific spec-vs-code gaps
without re-litigating any change owned by the six in-flight changes.

The four un-specced capabilities are all security- or reliability-critical and
are implemented and shipped on `develop`:
- **workspace-rbac** (`src/workspace/*` + `src/routes/admin-workspaces.ts`) — multi-tenant isolation, RBAC, tokens, usage.
- **metrics** (`src/metrics/collector.ts`) — the five Prometheus instruments + `/metrics`.
- **circuit-breaker** (`src/upstream/circuit-breaker.ts`) — the 3-state per-model breaker.
- **rate-limiting** (`src/rate-limit.ts`) — the sliding-window per-credential limiter.

The stale spec is `responses-route-split`: its canonical spec mandates module
names and symbols (`createModelRecord`, `sendError`/`sendAnthropicError`/`sendOpenAiError`,
`isCopilotModelName`/`resolveCopilotModel`/`mapCopilotUsage`,
`readableStreamToAsyncIterable`/`createDisconnectAbortSignal`) that do not exist
in the extracted code, and omits the `request-pipeline.ts` module entirely.

## What Changes

- Author four new canonical specs as **descriptive** specs of current behavior:
  `openspec/specs/workspace-rbac/spec.md`, `openspec/specs/metrics/spec.md`,
  `openspec/specs/circuit-breaker/spec.md`, `openspec/specs/rate-limiting/spec.md`.
- Reconcile `openspec/specs/responses-route-split/spec.md` to match the actual
  extracted modules (`request-pipeline.ts`, `request-parsers.ts`, `model-records.ts`,
  `error-senders.ts`, `stream-helpers.ts`, `copilot-proxy-adapter.ts`) and their
  real exported symbols.
- Add `.openspec.yaml` to the three in-flight changes that lack it
  (`maintainability-route-split-dedupe`, `resilience-hardening`,
  `observability-tracing-latency-metrics`) so OpenSpec tooling recognizes them.
- Wire the repo-root `CONTEXT.md` domain glossary into `openspec/config.yaml`'s
  `context` field (was empty/commented).

## Capabilities

### New Capabilities
- `workspace-rbac`: workspace entities, model config, `wks_`-token auth, RBAC role/scope tables, context/usage hooks, and the `/admin/workspaces` API. Descriptive of `src/workspace/*` + `src/routes/admin-workspaces.ts` today.
- `metrics`: the five gateway Prometheus instruments, status/surface classification, lifecycle hooks, and the `/metrics` endpoint gating. Descriptive of `src/metrics/collector.ts` + `src/app.ts` wiring.
- `circuit-breaker`: the 3-state (closed/open/half-open) per-model breaker keyed by `${baseUrl}::${upstreamSurface}::${upstreamModel}`, transient-failure rules, and the `UpstreamCircuitOpenError` (HTTP 503) short-circuit. Descriptive of `src/upstream/circuit-breaker.ts`.
- `rate-limiting`: the in-memory sliding-window limiter (`createIpRateLimiter`), SHA-256-token-hash keying, `maxEntries` bounded eviction, POST-only data-endpoint scoping, and the 429/`Retry-After` response. Descriptive of `src/rate-limit.ts` + `src/app.ts`.

### Modified Capabilities
- `responses-route-split`: reconciled to match the actual module decomposition and real exported symbols; adds the `request-pipeline.ts` requirement and corrects the per-module export lists.

## Impact

- **OpenSpec artifacts only.** No application code changes — this is a spec/config change. All work is confined to `openspec/`.
- **Canonical specs**: 4 new capability specs created; 1 existing spec (`responses-route-split`) reconciled.
- **Change metadata**: `.openspec.yaml` added to 3 in-flight changes.
- **Config**: `openspec/config.yaml` `context` field populated from `CONTEXT.md`.

## Non-goals

- Do NOT re-author or re-litigate specs owned by the six in-flight changes. Specifically: `resilience-hardening` owns the circuit-breaker **implementation delta** — this change authors the canonical state-machine spec and is the non-duplication boundary, not a competing implementation prescription. `persist-workspace-state-to-db` (improvement #2) owns the workspace **persistence** delta — this change authors the foundational workspace/RBAC capability spec (in-memory storage as-is), which #2 will delta when persistence lands. `observability-tracing-latency-metrics` owns the tracing/metrics **implementation** — this change authors the canonical metrics spec describing current instruments.
- Do NOT prescribe new behavior. All four new specs are descriptive of implemented behavior at `develop @ c0f7d83b`.
- Do NOT modify the `gateway-auth-hardening` spec's rate-limit requirement here; this change's `rate-limiting` spec documents the current keying (SHA-256 token hash) and notes the `gateway-auth-hardening` per-IP description is stale, but reconciliation of that capability's spec is left to a future change owned by that capability.
- Do NOT write implementation code, implementation plans, or verification — Architect scope only.

## Constraints

- Settled: scope is strictly gap-filling — fill genuine gaps, reconcile the one stale spec, add the three missing `.openspec.yaml`, wire `CONTEXT.md`. Nothing more.
- Specs describe implemented behavior as it exists today at `develop @ c0f7d83b`.
- Base branch: `develop` (HEAD `c0f7d83b`). No remote push (human action).
