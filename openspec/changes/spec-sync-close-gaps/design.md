# Design — spec-sync-close-gaps

## Decision 1: Descriptive-only specs

All four new canonical specs describe **implemented behavior as it exists today**
at `develop @ c0f7d83b`. They use SHALL/MUST normative language against the
*current* code, not against a desired future state. Where the code has a known
limitation (in-memory, per-process, single-shared-token collapse), the spec
states it as a requirement/scenario rather than prescribing a fix. This keeps
the canonical spec honest and gives the in-flight changes a stable baseline to
delta against.

## Decision 2: New capabilities vs. deltas

The four target capabilities have NO canonical spec today, so they are authored
as **new capabilities** with full requirement sets in `openspec/specs/<cap>/spec.md`.
The change's `specs/<cap>/spec.md` deltas use `## ADDED Requirements` mirroring
those canonical requirements (the canonical spec IS the change's applied output).
`responses-route-split` already has a canonical spec, so its delta uses
`## MODIFIED Requirements` to reconcile the divergent module/symbol mandates.

## Decision 3: Non-duplication boundaries with in-flight changes

- **`resilience-hardening`** owns the circuit-breaker *implementation* (the
  `withCircuitBreaker` transport integration, the config fields). This change
  authors the *canonical state-machine spec* (states, transitions, transient
  classification). No overlap: the spec describes what the implementation does.
- **`persist-workspace-state-to-db`** (improvement #2) owns the workspace
  *persistence* delta. This change authors the *foundational* workspace/RBAC
  spec with in-memory storage as the current truth. When #2 lands, it deltas
  the storage requirement from in-memory to persistent — the boundary is clean
  because this spec explicitly scopes storage as "in-memory, per-process, no
  persistence" today.
- **`observability-tracing-latency-metrics`** owns the tracing/metrics
  *implementation*. This change authors the *canonical metrics spec* (the five
  instruments, `/metrics` gating, classification functions). No overlap.

## Decision 4: Reconcile responses-route-split in place

The stale `responses-route-split` spec mandated symbols that do not exist
(`createModelRecord`, `sendError`/`sendAnthropicError`/`sendOpenAiError`,
`isCopilotModelName`/`resolveCopilotModel`/`mapCopilotUsage`/`buildCopilotRequest`/
`collectCopilotChatCompletion`/`streamCopilot*`,
`readableStreamToAsyncIterable`/`createDisconnectAbortSignal`) and omitted
`request-pipeline.ts`. Rather than leave it divergent, the canonical spec is
reconciled to the actual exports:
- `request-pipeline.ts`: `createRequestPipeline`, `Surface` strategy, `ParsedRequest`, `CanonicalTranslators`, `resolveModel`, `ensureModelRuntimeReady`.
- `request-parsers.ts`: `parseResponseRequest`, `parseAnthropicMessagesRequest`, `parseChatCompletionsRequest` + predicates.
- `model-records.ts`: `createModelsList`, `createAnthropicModelsList`, `getAllModelRecords`.
- `error-senders.ts`: `sendRouteError`, `ErrorFormat` (RouteError stays in `errors.js`).
- `stream-helpers.ts`: `translateStream`, `translateAnthropicStream`, `createReadableStreamFromAsyncIterable`, `readableStreamToAsyncIterable`.
- `copilot-proxy-adapter.ts`: `getCopilotProxyModelOrThrow`, `dispatchCopilotProxyRequest`, `collectCopilotCompletion`, `translateCopilotUsage`.

## Decision 5: Wire CONTEXT.md into config context as embedded content

The `openspec/config.yaml` `context` field is a literal string shown to AI when
creating artifacts, not a file-path loader. The repo-root `CONTEXT.md` glossary
(surfaces, pivot, request pipeline) is embedded into the `context:` block with a
header note that `CONTEXT.md` is the source of truth and the two must be kept in
sync. Embedding (not referencing) is correct because there is no include
mechanism; the sync note mitigates drift.

## Decision 6: .openspec.yaml backdated to first commit

The three in-flight changes' `.openspec.yaml` use `created: 2026-09-04` (each
change's first-commit date in git history), matching the convention of existing
changes (`schema: spec-driven` + `created: <date>`). Backdating to the real
creation date (rather than today) keeps the change history accurate.

## Risks

- **CONTEXT.md / config drift.** Embedding the glossary duplicates it; a future
  edit to `CONTEXT.md` could forget to mirror it in `config.yaml`. Mitigated by
  the explicit sync note in `config.yaml`. A future tooling change to support
  `context: CONTEXT.md` file refs would eliminate this.
- **gateway-auth-hardening still stale.** This change does not modify that spec;
  its per-IP rate-limit description remains divergent from the SHA-256-token-hash
  implementation. The `rate-limiting` spec's Reconciliation section documents
  this and points the future owner at it. Acceptable: fixing it is out of this
  change's scope (strict gap-fill; do not re-litigate other capabilities).
- **Workspace spec vs. #2 persistence delta.** If #2 lands before this spec is
  archived, the storage requirement needs both the in-memory truth (this spec)
  and the persistence delta (#2). The boundary is clean per Decision 3.
