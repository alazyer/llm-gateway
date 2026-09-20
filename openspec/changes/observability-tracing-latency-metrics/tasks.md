# Tasks — observability-tracing-latency-metrics

> **Reconciliation note (COM-758 #2).** This task list is authored retroactively
> to reflect work already landed in commit `2c85b43`
> (`feat(observability): tracing + latency + metrics (COM-537 Stage 3)`). Each
> task is checked because the corresponding code is verifiably on `develop`.
> The detailed step-by-step recipe is `impl-plan.md` (already present); this
> file is the requirement-aligned checklist mirror.

## Stage A — Latency instrumentation

- [x] A1 Add shared `nowMillis()` helper to `src/shared.ts` (single timing source for the three clients).
- [x] A2 Add optional one-shot `onFirstChunk` callback to `createSseReadableStream` (`src/upstream/transport.ts`); fire exactly once after the first data-chunk enqueue, never on stall/error-frame/`[DONE]`.
- [x] A3 Instrument `ChatCompletionsClient` non-stream total latency (`createCompletion`).
- [x] A4 Instrument `ChatCompletionsClient` stream TTFB via `onFirstChunk` (`createCompletionStream`).
- [x] A5 Instrument `ResponsesClient` non-stream total latency.
- [x] A6 Instrument `ResponsesClient` stream TTFB via `onFirstChunk`.
- [x] A7 Instrument `MessagesClient` non-stream total latency.
- [x] A8 Instrument `MessagesClient` stream TTFB via `onFirstChunk`.

## Stage B — Request-id tracing

- [x] B1 `genReqId` generates UUID v4, honoring a valid inbound `X-Request-ID` (`src/app.ts`).
- [x] B2 Global `onSend` hook echoes `X-Request-ID` on every response (set-if-absent).

## Stage C — Metrics surface

- [x] C1 Add `prom-client` dependency; add `metricsEnabled`/`metricsAuthRequired` config fields (env/YAML-only, no DB migration).
- [x] C2 Create singleton `GatewayMetrics` collector (`src/metrics/collector.ts`) with five instruments on one registry.
- [x] C3 Register `GET /metrics` (`src/app.ts`), gated by `metricsEnabled`; auth-gated by `metricsAuthRequired`.
- [x] C4 Wire `requestsTotal` counter + `inFlight` gauge in the response hook.
- [x] C5 Normalize surface labels to route-URL form (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) in logs and metrics.
- [x] C6 Single `upstream_errors_total` counter in `createUpstreamErrorMapper` (one shared error-instrumentation point).
- [x] C7 `rate_limit_hits_total` counter on the 429 path.
- [x] C8 `upstream_latency_ms` histogram incremented from the three clients.

## Stage D — DB logger

- [x] D1 Add `initRepositoryLogger` setter + `noopLogger` default (`src/db/repository.ts`), mirroring the upstream optional-logger pattern.
- [x] D2 Wire `initRepositoryLogger(app.log)` from `src/server.ts`; DB status-transition logs flow through the Fastify logger.

## Verification

- [x] V1 `pnpm typecheck` clean (no behavior change; instrumentation is additive).
- [x] V2 `openspec validate observability-tracing-latency-metrics` passes (`skip_specs: true`).
- [x] V3 Existing test suite passes (additive; the only response delta is the set-if-absent `X-Request-ID` header).
