# metrics Specification Delta

## Purpose
Author the canonical metrics capability spec, describing the five Prometheus instruments and `/metrics` endpoint as implemented today in `src/metrics/collector.ts` and `src/app.ts`. This is the non-duplication boundary for the `observability-tracing-latency-metrics` in-flight change, which owns the tracing/metrics implementation.

## ADDED Requirements

### Requirement: The gateway SHALL expose five gateway-specific instruments on a shared singleton Registry

`GatewayMetrics` SHALL own a single `Registry` and five instruments, instantiated as the module-level singleton `collectMetrics`. Process-level default metrics SHALL NOT be collected.

#### Scenario: All five instruments are registered
- **WHEN** the module singleton `collectMetrics` is constructed
- **THEN** the registry SHALL contain exactly `gateway_requests_total`, `gateway_upstream_latency_ms`, `gateway_upstream_errors_total`, `gateway_rate_limit_hits_total`, and `gateway_in_flight_requests`
- **AND** no Node process-level default metrics SHALL be present

### Requirement: HTTP status codes SHALL be classified into three coarse buckets

`statusClassFromCode(code)` SHALL return `"2xx"` for 200–299, `"4xx"` for 400–499, and `"5xx"` otherwise.

#### Scenario: Success is 2xx
- **WHEN** `statusClassFromCode(200)` is called
- **THEN** it SHALL return `"2xx"`

#### Scenario: Server error and unmapped codes are 5xx
- **WHEN** `statusClassFromCode(503)` or `statusClassFromCode(301)` is called
- **THEN** it SHALL return `"5xx"`

### Requirement: Request surfaces SHALL be classified by URL path into four values

`surfaceFromUrl(url)` SHALL classify a request URL into `"/v1/chat/completions"`, `"/v1/responses"`, `"/v1/messages"`, or `"system"`.

#### Scenario: Responses surface collapses both paths
- **WHEN** `surfaceFromUrl("/responses")` or `surfaceFromUrl("/v1/responses")` is called
- **THEN** it SHALL return `"/v1/responses"`

#### Scenario: Non-inference path is system
- **WHEN** `surfaceFromUrl("/healthz")` or `surfaceFromUrl("/metrics")` is called
- **THEN** it SHALL return `"system"`

### Requirement: The in-flight gauge SHALL increment on request entry and decrement exactly once on response

A global `onRequest` hook SHALL `inFlight.inc({ surface })`; a global `onSend` hook SHALL `inFlight.dec({ surface })` so every response path decrements exactly once.

#### Scenario: In-flight balances over a request lifecycle
- **WHEN** a request enters and then a response is sent (success or error)
- **THEN** the in-flight gauge for that surface SHALL be incremented once and decremented once, netting to zero

### Requirement: The request counter SHALL be incremented by surface, method, and status class on every response

The global `onSend` hook SHALL `requestsTotal.inc({ surface, method, status_class })` for every response.

#### Scenario: 429 counts as 4xx
- **WHEN** a rate-limited request returns 429
- **THEN** `requestsTotal` SHALL increment with `status_class: "4xx"` for the request's surface and method

### Requirement: Rate-limit hits SHALL be counted by surface

When the rate limiter rejects a request, the hook SHALL `rateLimitHits.inc({ surface })` before sending the 429 response.

#### Scenario: Rate-limit rejection increments the hit counter
- **WHEN** a POST data request is rejected by the rate limiter
- **THEN** `gateway_rate_limit_hits_total` SHALL increment for that request's surface

### Requirement: The /metrics endpoint SHALL be gated by metricsEnabled and optionally by gateway auth

When `metricsEnabled` is true (default), the gateway SHALL register `GET /metrics` returning the Prometheus text exposition. When false, the route SHALL NOT be registered. When `metricsAuthRequired` is true, the handler SHALL enforce the gateway auth token.

#### Scenario: Metrics exposed by default without auth
- **WHEN** `metricsEnabled` is true (default) and `metricsAuthRequired` is false (default)
- **THEN** `GET /metrics` SHALL return 200 with the Prometheus text body

#### Scenario: Metrics disabled 404s
- **WHEN** `metricsEnabled` is false
- **THEN** `GET /metrics` SHALL return 404

#### Scenario: Metrics auth required rejects unauthenticated
- **WHEN** `metricsAuthRequired` is true and no/invalid gateway token is presented
- **THEN** `GET /metrics` SHALL return 401

### Requirement: Instrument state SHALL be resettable for test isolation

`collectMetrics.reset()` SHALL call `registry.resetMetrics()` to clear all instrument values.

#### Scenario: Reset clears recorded values
- **WHEN** `collectMetrics.reset()` is called
- **THEN** all counters, gauges, and histograms on the registry SHALL return to their zero state
