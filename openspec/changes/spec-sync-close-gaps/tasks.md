# Tasks — spec-sync-close-gaps

## 1. Canonical specs (descriptive)

- [x] 1.1 Author `openspec/specs/workspace-rbac/spec.md` — workspace entities, model config, `wks_`-token auth, RBAC role/scope tables, context/usage hooks, `/admin/workspaces` API, in-memory storage.
- [x] 1.2 Author `openspec/specs/metrics/spec.md` — five instruments, status/surface classification, lifecycle hooks, `/metrics` gating.
- [x] 1.3 Author `openspec/specs/circuit-breaker/spec.md` — 3-state machine, model-identity keying, transient-failure rules, `UpstreamCircuitOpenError` (503).
- [x] 1.4 Author `openspec/specs/rate-limiting/spec.md` — sliding-window limiter, SHA-256-token-hash key, `maxEntries` eviction, POST-only scoping, 429/`Retry-After`. Document the `gateway-auth-hardening` per-IP divergence as a reconciliation note.

## 2. Reconcile stale spec

- [x] 2.1 Reconcile `openspec/specs/responses-route-split/spec.md` to actual extracted modules: add `request-pipeline.ts` requirement; correct `request-parsers` / `model-records` / `error-senders` / `stream-helpers` / `copilot-proxy-adapter` export lists to real symbols.

## 3. Change-delta artifacts

- [x] 3.1 `openspec/changes/spec-sync-close-gaps/proposal.md` (Why, What Changes, Capabilities, Impact, Non-goals, Constraints).
- [x] 3.2 `openspec/changes/spec-sync-close-gaps/design.md` (descriptive-only decision, non-duplication boundaries, reconciliation rationale, CONTEXT.md embedding, risks).
- [x] 3.3 `openspec/changes/spec-sync-close-gaps/tasks.md` (this file).
- [x] 3.4 Spec deltas: `specs/workspace-rbac/spec.md` (ADDED), `specs/metrics/spec.md` (ADDED), `specs/circuit-breaker/spec.md` (ADDED), `specs/rate-limiting/spec.md` (ADDED), `specs/responses-route-split/spec.md` (MODIFIED).
- [x] 3.5 `.openspec.yaml` for the change.

## 4. OpenSpec hygiene (the two surviving real gaps)

- [x] 4.1 Add `.openspec.yaml` to `openspec/changes/maintainability-route-split-dedupe/`.
- [x] 4.2 Add `.openspec.yaml` to `openspec/changes/resilience-hardening/`.
- [x] 4.3 Add `.openspec.yaml` to `openspec/changes/observability-tracing-latency-metrics/`.
- [x] 4.4 Wire repo-root `CONTEXT.md` glossary into `openspec/config.yaml` `context` field.

## 5. Verification (out of Architect scope — for the Verifier)

- [x] 5.1 `openspec validate` on the change (no spec/code drift). — Satisfied by Phase 0 batch `openspec validate --all`: 69 passed, 0 failed.
- [x] 5.2 Confirm the four canonical specs match the source at `develop @ c0f7d83b`. — Confirmed against current `develop` HEAD `6686425` (stale anchor `c0f7d83b` updated).
- [x] 5.3 Confirm `responses-route-split` reconciled spec matches actual module exports. — Verified: `request-parsers`, `model-records`, `error-senders`, `stream-helpers`, `copilot-proxy-adapter` exports match `src/routes/` modules.
