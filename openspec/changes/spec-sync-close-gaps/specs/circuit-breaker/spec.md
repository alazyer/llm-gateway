# circuit-breaker Specification Delta

## Purpose
Author the canonical circuit-breaker capability spec, describing the 3-state per-model breaker as implemented today in `src/upstream/circuit-breaker.ts` and integrated via `withCircuitBreaker` in `src/upstream/transport.ts`. This is the non-duplication boundary for the `resilience-hardening` in-flight change, which owns the breaker implementation.

## ADDED Requirements

### Requirement: The breaker SHALL be a three-state machine keyed by model identity

A `CircuitBreaker` SHALL be in one of three states: `closed`, `open`, or `half-open`. Breakers SHALL be held in a module-level registry keyed by `${baseUrl}::${upstreamSurface}::${upstreamModel}`.

#### Scenario: Distinct models have distinct breakers
- **WHEN** two requests target different `upstreamModel` values on the same `baseUrl`/`upstreamSurface`
- **THEN** they SHALL consult separate `CircuitBreaker` instances in the registry

#### Scenario: Breaker is created on first access
- **WHEN** `getCircuitBreaker(modelIdentity, settings)` is called for a previously-unseen key
- **THEN** a fresh `CircuitBreaker` SHALL be created in state `closed` and cached in the registry

### Requirement: In the closed state the breaker SHALL pass requests and count consecutive transient failures

When `closed`, `allow(now)` SHALL return `{ proceed: true }`. A success SHALL reset the count to 0. A transient failure SHALL increment the count; at the threshold the breaker SHALL transition to `open` with `openedAt = now`.

#### Scenario: Threshold of consecutive transient failures opens the breaker
- **WHEN** a closed breaker records `failureThreshold` consecutive transient failures
- **THEN** it SHALL transition to `open` and set `openedAt` to the current time

#### Scenario: Interleaved success resets the count
- **WHEN** a closed breaker with a non-zero failure count records a success
- **THEN** the consecutive-failure count SHALL reset to 0

### Requirement: In the open state the breaker SHALL short-circuit until cooldown elapses, then allow exactly one probe

When `open`, `allow(now)` SHALL short-circuit with `retryAfterSeconds` if the cooldown has not elapsed; otherwise it SHALL transition to `half-open`, mark a probe in flight, and return `{ proceed: true }`.

#### Scenario: Open breaker short-circuits within cooldown
- **WHEN** a breaker is `open` and the cooldown has not elapsed
- **THEN** `allow` SHALL return `{ proceed: false, retryAfterSeconds }` and the caller SHALL throw `UpstreamCircuitOpenError` (HTTP 503) without invoking the upstream SDK

#### Scenario: Cooldown elapses allows one probe
- **WHEN** a breaker is `open` and `elapsed >= cooldownMs`
- **THEN** `allow` SHALL transition to `half-open`, mark a probe in flight, and return `{ proceed: true }`

### Requirement: In the half-open state the breaker SHALL allow exactly one probe and short-circuit concurrent requests

When `half-open`, `allow(now)` SHALL allow one probe if none is in flight, else short-circuit. A probe success SHALL close; a transient probe failure SHALL re-open for the full cooldown; a non-transient half-open failure SHALL fall back to closed.

#### Scenario: Concurrent request during probe is short-circuited
- **WHEN** a breaker is `half-open` with a probe already in flight and a second request arrives
- **THEN** `allow` SHALL return `{ proceed: false, retryAfterSeconds }` for the second request

#### Scenario: Probe success closes the breaker
- **WHEN** a `half-open` breaker records a probe success
- **THEN** it SHALL transition to `closed`, reset `consecutiveFailures` to 0, and clear `halfOpenInFlight`

#### Scenario: Probe failure re-opens for full cooldown
- **WHEN** a `half-open` breaker records a transient failure
- **THEN** it SHALL transition to `open`, set `openedAt = now`, set `consecutiveFailures = failureThreshold`, and clear `halfOpenInFlight`

### Requirement: Only transient mapped statuses SHALL count toward the failure threshold

`isTransientMappedStatus(status)` SHALL return true for HTTP 429, 502, 503, and 504. Other 4xx SHALL NOT count.

#### Scenario: 429 counts as transient
- **WHEN** `isTransientMappedStatus(429)` is called
- **THEN** it SHALL return true

#### Scenario: 400 does not count
- **WHEN** `isTransientMappedStatus(400)` is called
- **THEN** it SHALL return false

### Requirement: A short-circuited request SHALL throw UpstreamCircuitOpenError (HTTP 503) immediately

When `consultCircuitBreaker` short-circuits, it SHALL construct an `UpstreamCircuitOpenError(retryAfterSeconds, modelIdentity)` (HTTP 503) which the transport layer throws immediately.

#### Scenario: Open breaker yields HTTP 503
- **WHEN** a request is short-circuited by an open breaker
- **THEN** the gateway SHALL return HTTP 503 with a message naming the model identity, without invoking the upstream SDK

### Requirement: Breaker state SHALL be in-memory and per-process

The breaker registry SHALL be a process-local `Map`; state SHALL NOT persist across restarts.

#### Scenario: Restart loses breaker state
- **WHEN** the gateway process restarts
- **THEN** all breaker state SHALL be lost and every breaker SHALL start `closed`

#### Scenario: Reset clears the registry for tests
- **WHEN** `resetCircuitBreakers()` is called
- **THEN** the registry SHALL be cleared so the next access starts from a clean `closed` state
