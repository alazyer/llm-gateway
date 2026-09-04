# circuit-breaker Specification

## Purpose

Descriptive specification of the per-model circuit breaker implemented in
`src/upstream/circuit-breaker.ts` and integrated into the upstream transport
layer via `withCircuitBreaker` in `src/upstream/transport.ts`. The breaker
tracks consecutive transient failures against a single model identity
(`${baseUrl}::${upstreamSurface}::${upstreamModel}`) and short-circuits requests
to a downed upstream provider so it no longer hangs every request for the full
`request_timeout_ms`. This is the canonical state-machine spec; the in-flight
`resilience-hardening` change owns its implementation delta — this spec
describes the behavior as it exists today and is the non-duplication boundary
for that change.

## Requirements

### Requirement: The breaker SHALL be a three-state machine keyed by model identity

A `CircuitBreaker` SHALL be in one of three states: `closed`, `open`, or
`half-open`. Breakers SHALL be held in a module-level registry keyed by
`${baseUrl}::${upstreamSurface}::${upstreamModel}` (the `ModelIdentity`), so one
provider's outage does not trip another's and a single model's failures do not
trip a sibling model. Each entry is created on first access via
`getCircuitBreaker` and lives for the life of the process.

#### Scenario: Distinct models have distinct breakers
- **WHEN** two requests target different `upstreamModel` values on the same `baseUrl`/`upstreamSurface`
- **THEN** they SHALL consult separate `CircuitBreaker` instances in the registry

#### Scenario: Breaker is created on first access
- **WHEN** `getCircuitBreaker(modelIdentity, settings)` is called for a previously-unseen key
- **THEN** a fresh `CircuitBreaker` SHALL be created in state `closed` and cached in the registry

### Requirement: In the closed state the breaker SHALL pass requests and count consecutive transient failures

When `closed`, `allow(now)` SHALL return `{ proceed: true }`. A successful
upstream call (`recordSuccess`) SHALL reset the consecutive-failure count to 0.
A transient failure (`recordFailure` with a transient mapped status) SHALL
increment the count; when the count reaches `failureThreshold` the breaker
SHALL transition to `open` and record `openedAt = now`.

#### Scenario: Threshold of consecutive transient failures opens the breaker
- **WHEN** a closed breaker records `failureThreshold` consecutive transient failures
- **THEN** it SHALL transition to `open` and set `openedAt` to the current time

#### Scenario: Interleaved success resets the count
- **WHEN** a closed breaker with a non-zero failure count records a success
- **THEN** the consecutive-failure count SHALL reset to 0 (the threshold is not reached by interleaved successes)

### Requirement: In the open state the breaker SHALL short-circuit until the cooldown elapses, then allow exactly one probe

When `open`, `allow(now)` SHALL compute `elapsed = now - openedAt`. If
`elapsed < cooldownMs` it SHALL short-circuit with
`{ proceed: false, retryAfterSeconds }` where `retryAfterSeconds` is
`ceil((cooldownMs - elapsed) / 1000)` clamped to a minimum of 1. If
`elapsed >= cooldownMs` it SHALL transition to `half-open`, set
`halfOpenInFlight = true`, and return `{ proceed: true }` (the single probe).

#### Scenario: Open breaker short-circuits within cooldown
- **WHEN** a breaker is `open` and the cooldown has not elapsed
- **THEN** `allow` SHALL return `{ proceed: false, retryAfterSeconds }` and the caller SHALL throw `UpstreamCircuitOpenError` (HTTP 503) without invoking the upstream SDK

#### Scenario: Cooldown elapses allows one probe
- **WHEN** a breaker is `open` and `elapsed >= cooldownMs`
- **THEN** `allow` SHALL transition to `half-open`, mark a probe in flight, and return `{ proceed: true }`

### Requirement: In the half-open state the breaker SHALL allow exactly one probe and short-circuit concurrent requests

When `half-open`, `allow(now)` SHALL return `{ proceed: true }` and set
`halfOpenInFlight = true` only if no probe is already in flight; otherwise it
SHALL short-circuit with `{ proceed: false, retryAfterSeconds }` (no
thundering herd). A probe success (`recordSuccess`) SHALL transition to
`closed` and reset the count. A probe failure with a transient status SHALL
re-open for the full cooldown (`openedAt = now`, count = threshold). A
half-open non-transient failure SHALL NOT re-open — it SHALL fall back to
`closed` (the probe did not prove the provider is down).

#### Scenario: Concurrent request during probe is short-circuited
- **WHEN** a breaker is `half-open` with a probe already in flight and a second request arrives
- **THEN** `allow` SHALL return `{ proceed: false, retryAfterSeconds }` for the second request

#### Scenario: Probe success closes the breaker
- **WHEN** a `half-open` breaker records a probe success
- **THEN** it SHALL transition to `closed`, reset `consecutiveFailures` to 0, and clear `halfOpenInFlight`

#### Scenario: Probe failure re-opens for full cooldown
- **WHEN** a `half-open` breaker records a transient failure
- **THEN** it SHALL transition to `open`, set `openedAt = now`, set `consecutiveFailures = failureThreshold`, and clear `halfOpenInFlight`

#### Scenario: Non-transient half-open failure falls back to closed
- **WHEN** a `half-open` breaker records a non-transient failure
- **THEN** it SHALL transition to `closed` (not re-open) and clear `halfOpenInFlight`

### Requirement: Only transient mapped statuses SHALL count toward the failure threshold

`isTransientMappedStatus(status)` SHALL return true for HTTP 429, 502, 503, and
504 (the latter including `UpstreamTimeoutError`). Other 4xx (400, 401, 403 —
client/config problems) SHALL NOT count toward the threshold. A non-transient
failure in the `closed` state SHALL NOT increment the count but SHALL clear the
half-open probe flag (defensive).

#### Scenario: 429 counts as transient
- **WHEN** `isTransientMappedStatus(429)` is called
- **THEN** it SHALL return true

#### Scenario: 400 does not count
- **WHEN** `isTransientMappedStatus(400)` is called
- **THEN** it SHALL return false

### Requirement: A short-circuited request SHALL throw UpstreamCircuitOpenError (HTTP 503) immediately

When `consultCircuitBreaker` short-circuits, it SHALL construct an
`UpstreamCircuitOpenError(retryAfterSeconds, modelIdentity)` — a `GatewayError`
subclass with HTTP status 503 — which the transport layer throws immediately so
the call does not consume the full `request_timeout_ms`. The 6 upstream SDK
call sites SHALL go through `withCircuitBreaker`, which consults the breaker
before the SDK call and records success/failure based on the mapped outcome.

#### Scenario: Open breaker yields HTTP 503
- **WHEN** a request is short-circuited by an open breaker
- **THEN** the gateway SHALL return HTTP 503 with a message naming the model identity, without invoking the upstream SDK

### Requirement: Breaker state SHALL be in-memory and per-process

The breaker registry SHALL be a process-local `Map`; state SHALL NOT persist
across restarts and SHALL NOT be shared across instances (parity with the
in-memory rate limiter and token store). A cold start probes and re-opens as
needed. Breaker settings (threshold, cooldown) are immutable for a breaker's
life; a config change takes effect on the next process restart.

#### Scenario: Restart loses breaker state
- **WHEN** the gateway process restarts
- **THEN** all breaker state SHALL be lost and every breaker SHALL start `closed`

#### Scenario: Reset clears the registry for tests
- **WHEN** `resetCircuitBreakers()` is called
- **THEN** the registry SHALL be cleared so the next access starts from a clean `closed` state
