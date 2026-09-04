# metrics Specification

## Purpose

Descriptive specification of the gateway's Prometheus metrics collection as
implemented in `src/metrics/collector.ts` and wired into `src/app.ts`. The
gateway exposes a `/metrics` endpoint (Prometheus text exposition format
`0.0.4`) serving five gateway-specific instruments on a shared `Registry`.
Process-level default metrics (`prom-client`'s `collectDefaultMetrics`) are
intentionally NOT collected — the cardinality budget is bounded to the
gateway's own request/upstream surface, not the Node runtime. This spec
describes behavior as it exists today.

## Requirements

### Requirement: The gateway SHALL expose five gateway-specific instruments on a shared singleton Registry

`GatewayMetrics` SHALL own a single `prom-client` `Registry` and five
instruments, instantiated as the module-level singleton `collectMetrics`. Every
call site (the request hooks in `app.ts`, the upstream clients, the shared
error mapper) SHALL record into the same registry that `/metrics` serializes.

The five instruments SHALL be:
1. `gateway_requests_total` (Counter) — total gateway requests, by
   `surface` / `method` / `status_class`.
2. `gateway_upstream_latency_ms` (Histogram) — upstream call latency in ms
   (non-stream total or stream TTFB), by `surface` / `model` / `stream`, with
   buckets `[5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]`.
3. `gateway_upstream_errors_total` (Counter) — upstream errors mapped by the
   upstream error mapper, by `surface` / `model` / `status_class` / `error_kind`.
4. `gateway_rate_limit_hits_total` (Counter) — rate-limit (HTTP 429) hits, by
   `surface`.
5. `gateway_in_flight_requests` (Gauge) — currently in-flight gateway requests,
   by `surface`.

#### Scenario: All five instruments are registered
- **WHEN** the module singleton `collectMetrics` is constructed
- **THEN** the registry SHALL contain exactly `gateway_requests_total`, `gateway_upstream_latency_ms`, `gateway_upstream_errors_total`, `gateway_rate_limit_hits_total`, and `gateway_in_flight_requests`
- **AND** no Node process-level default metrics SHALL be present

### Requirement: HTTP status codes SHALL be classified into three coarse buckets

`statusClassFromCode(code)` SHALL return `"2xx"` for 200–299, `"4xx"` for
400–499, and `"5xx"` otherwise (including 3xx and 1xx, collapsed to `5xx`).
These three classes are the only status label values the cardinality budget
permits.

#### Scenario: Success is 2xx
- **WHEN** `statusClassFromCode(200)` is called
- **THEN** it SHALL return `"2xx"`

#### Scenario: Client error is 4xx
- **WHEN** `statusClassFromCode(404)` is called
- **THEN** it SHALL return `"4xx"`

#### Scenario: Server error and unmapped codes are 5xx
- **WHEN** `statusClassFromCode(503)` or `statusClassFromCode(301)` is called
- **THEN** it SHALL return `"5xx"`

### Requirement: Request surfaces SHALL be classified by URL path into four values

`surfaceFromUrl(url)` SHALL classify a request URL into:
- `"/v1/chat/completions"` for Chat Completions,
- `"/v1/responses"` for `/v1/responses` and `/responses`,
- `"/v1/messages"` for `/v1/messages` and `/v1/messages/count_tokens`,
- `"system"` for everything else (including `/healthz`, `/metrics`, `/models`).

#### Scenario: Responses surface collapses both paths
- **WHEN** `surfaceFromUrl("/responses")` or `surfaceFromUrl("/v1/responses")` is called
- **THEN** it SHALL return `"/v1/responses"`

#### Scenario: Non-inference path is system
- **WHEN** `surfaceFromUrl("/healthz")` or `surfaceFromUrl("/metrics")` is called
- **THEN** it SHALL return `"system"`

### Requirement: The in-flight gauge SHALL increment on request entry and decrement exactly once on response

A global `onRequest` hook SHALL `inFlight.inc({ surface })` on request entry.
A global `onSend` hook SHALL `inFlight.dec({ surface })` so that every response
path — 2xx, 4xx, 5xx, and 429 short-circuits — decrements exactly once.

#### Scenario: In-flight balances over a request lifecycle
- **WHEN** a request enters and then a response is sent (success or error)
- **THEN** the in-flight gauge for that surface SHALL be incremented once and decremented once, netting to zero

### Requirement: The request counter SHALL be incremented by surface, method, and status class on every response

The global `onSend` hook SHALL `requestsTotal.inc({ surface, method, status_class })`
for every response, where `status_class` is derived from `reply.statusCode` via
`statusClassFromCode`.

#### Scenario: 429 counts as 4xx
- **WHEN** a rate-limited request returns 429
- **THEN** `requestsTotal` SHALL increment with `status_class: "4xx"` for the request's surface and method

### Requirement: Rate-limit hits SHALL be counted by surface

When the rate limiter rejects a request, the hook SHALL
`rateLimitHits.inc({ surface: surfaceFromUrl(request.url) })` before sending the
429 response.

#### Scenario: Rate-limit rejection increments the hit counter
- **WHEN** a POST data request is rejected by the rate limiter
- **THEN** `gateway_rate_limit_hits_total` SHALL increment for that request's surface

### Requirement: The /metrics endpoint SHALL be gated by metricsEnabled and optionally by gateway auth

When `metricsEnabled` is true (default), the gateway SHALL register
`GET /metrics` returning the Prometheus text exposition
(`text/plain; version=0.0.4; charset=utf-8`). When `metricsEnabled` is false,
the route SHALL NOT be registered and `GET /metrics` SHALL 404. When
`metricsAuthRequired` is true, the handler SHALL enforce the gateway auth token
(the global auth hook skips `/metrics`, so the gate lives in the handler); a
missing/non-matching token SHALL return 401. The `/metrics` endpoint SHALL NOT
be subject to rate limiting (it is a GET, and the limiter applies only to POST).

#### Scenario: Metrics exposed by default without auth
- **WHEN** `metricsEnabled` is true (default) and `metricsAuthRequired` is false (default)
- **THEN** `GET /metrics` SHALL return 200 with the Prometheus text body from `collectMetrics.registry.metrics()`

#### Scenario: Metrics disabled 404s
- **WHEN** `metricsEnabled` is false
- **THEN** `GET /metrics` SHALL return 404

#### Scenario: Metrics auth required rejects unauthenticated
- **WHEN** `metricsAuthRequired` is true and no/invalid gateway token is presented
- **THEN** `GET /metrics` SHALL return 401

### Requirement: Instrument state SHALL be resettable for test isolation

`collectMetrics.reset()` SHALL call `registry.resetMetrics()` to clear all
instrument values. This is intended for test isolation only.

#### Scenario: Reset clears recorded values
- **WHEN** `collectMetrics.reset()` is called
- **THEN** all counters, gauges, and histograms on the registry SHALL return to their zero state
