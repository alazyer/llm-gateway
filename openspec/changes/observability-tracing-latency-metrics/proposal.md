# Proposal — observability-tracing-latency-metrics

> **Reconciliation note (COM-758 #2).** This change stalled at the Planner stage
> with only `impl-plan.md`. Its implementation **landed on `develop`** in commit
> `2c85b43` (`feat(observability): tracing + latency + metrics (COM-537 Stage 3)`)
> before its `proposal.md`/`tasks.md` were authored. This proposal is authored
> *retroactively* to describe what was actually built, so the spec surface
> matches reality. `skip_specs: true` is set in `.openspec.yaml` — this is a
> pure additive instrumentation change with no normative spec delta; the
> `impl-plan.md` (already present) is the detailed recipe that was executed.

## Why

The gateway had no request tracing, no upstream-latency instrumentation, and no
Prometheus metrics surface. Operators could not correlate a request across the
gateway→upstream hop, could not see how long upstreams took (total or
time-to-first-byte for streams), and had no `/metrics` endpoint for scrape-based
alerting. Debugging a slow or failing upstream required grep'ing logs with no
shared request id.

## What Changes (as built)

1. **Latency instrumentation (Stage A).** A shared `nowMillis()` helper
   (`src/shared.ts`) is the single timing source. `createSseReadableStream`
   (`src/upstream/transport.ts`) gained an optional one-shot `onFirstChunk`
   callback fired exactly once after the first data-chunk enqueue (never on
   stall, error-frame, or `[DONE]`). The three native clients
   (`chat-completions-client.ts`, `responses-client.ts`, `messages-client.ts`)
   instrument non-stream total latency and stream TTFB via `onFirstChunk`,
   logged through each client's optional pino-style logger.

2. **Request-id tracing (Stage B).** `genReqId` (`src/app.ts`) generates a UUID
   v4 request id, honoring an inbound `X-Request-ID` when valid. A global
   `onSend` hook echoes `X-Request-ID` on every response (set-if-absent) — 2xx,
   4xx, 5xx alike — so a caller can correlate end-to-end.

3. **Metrics surface (Stage C).** `prom-client` backs a singleton
   `GatewayMetrics` collector (`src/metrics/collector.ts`) with five instruments:
   `gateway_requests_total`, `gateway_upstream_latency_ms`,
   `gateway_upstream_errors_total`, `gateway_rate_limit_hits_total`,
   `gateway_in_flight_requests`. A `GET /metrics` endpoint (`src/app.ts`),
   gated by `metricsEnabled` and `metricsAuthRequired` config (env/YAML-only, no
   DB migration), exposes the registry. The request counter and in-flight gauge
   fire from the response hook; the upstream-latency histogram fires from the
   clients; the single error counter fires from `createUpstreamErrorMapper`
   (the one shared error-instrumentation point); the rate-limit-hit counter
   fires on the 429 path. Surface labels are normalized to route-URL form
   (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) so logs and
   metrics share one label space.

4. **DB logger (Stage D).** An `initRepositoryLogger` setter
   (`src/db/repository.ts`, mirroring the upstream clients' optional-logger
   pattern) is wired from `server.ts` so DB status-transition logs flow through
   the Fastify logger (and its redaction policy) instead of bare `console.info`.

## Impact

- **Code:** `src/shared.ts`, `src/upstream/transport.ts`, the three
  `src/upstream/*-client.ts` clients, `src/metrics/collector.ts` (new),
  `src/app.ts` (`genReqId`, `onSend`, `/metrics`, response/rate-limit hooks),
  `src/db/repository.ts`, `src/server.ts`, `src/config.ts` (new
  `metricsEnabled`/`metricsAuthRequired` fields).
- **Behavior:** purely additive. The only response-surface delta is the new
  `X-Request-ID` header (set-if-absent); no existing response shape changes.
  No secrets are logged; instrumentation fields are surface/model/status-class
  only (bounded cardinality).

## Non-goals

- No new DB migration (metrics config is env/YAML-only).
- No per-field metric labels (unbounded cardinality is forbidden);
  field-level detail is log-only.
- No spec delta (`skip_specs: true`) — this is an additive instrumentation
  layer, not a normative behavior contract.
