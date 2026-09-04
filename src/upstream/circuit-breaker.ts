/**
 * Per-model circuit breaker for the upstream transport layer.
 *
 * A breaker tracks consecutive transient failures against a single model
 * identity (`${baseUrl}::${upstreamSurface}::${upstreamModel}`) and transitions
 * through three states:
 *
 * - **closed** — normal operation: requests pass through to the upstream SDK.
 * - **open** — short-circuit: requests are rejected immediately WITHOUT
 *   invoking the upstream SDK or consuming the full `request_timeout_ms`, so a
 *   downed provider no longer hangs every request.
 * - **half-open** — probe: exactly ONE request is allowed through to test
 *   recovery; concurrent requests short-circuit (no thundering herd).
 *
 * Transitions:
 *   closed  --(threshold consecutive transient failures)--> open
 *   open    --(cooldown elapsed, next request)------------> half-open
 *   half-open --(probe success)---------------------------> closed (count reset)
 *   half-open --(probe failure)---------------------------> open (full cooldown)
 *
 * A "transient failure" for breaker purposes is a mapped upstream error with
 * HTTP status 429, 502, 503, or 504 (including `UpstreamTimeoutError`); a
 * success resets the consecutive-failure count to 0.
 *
 * The breaker is in-memory and per-process (parity with the in-memory rate
 * limiter and token store): no persistence across restarts, no cross-instance
 * coordination. A cold start probes and re-opens as needed — documented as a
 * non-goal in the resilience-hardening proposal.
 */

import { UpstreamCircuitOpenError } from "../errors.js";

/**
 * The three states a {@link CircuitBreaker} can be in. See the module doc for
 * the transition rules.
 */
export type CircuitBreakerState = "closed" | "open" | "half-open";

/**
 * The model identity a breaker is keyed by. Distinct from the request identity
 * so one provider's outage does not trip another's, and a single model's
 * failures do not trip a sibling model.
 */
export interface ModelIdentity {
  baseUrl: string;
  upstreamSurface: string;
  upstreamModel: string;
}

/**
 * Constructor settings for a {@link CircuitBreaker}. The failure threshold and
 * cooldown come from the gateway config (`circuit_breaker_failure_threshold`
 * and `circuit_breaker_cooldown_ms`).
 */
export interface CircuitBreakerSettings {
  failureThreshold: number;
  cooldownMs: number;
}

/**
 * True when a mapped upstream HTTP status counts as a transient failure for
 * breaker purposes. 429 (rate limit) and 502/503/504 (provider / gateway
 * errors, including timeout) count; other 4xx (400/401/403 — client/config
 * problems) do NOT count toward the threshold.
 */
export function isTransientMappedStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

/**
 * A per-model circuit breaker. NOT exported directly — callers obtain a breaker
 * via {@link getCircuitBreaker}, which looks up (or creates) the breaker for a
 * model identity in the module-level registry.
 */
export class CircuitBreaker {
  public state: CircuitBreakerState = "closed";
  public consecutiveFailures = 0;
  public openedAt = 0;
  /** True when a half-open probe is in flight (the one allowed test request). */
  public halfOpenInFlight = false;

  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  public constructor(settings: CircuitBreakerSettings) {
    this.failureThreshold = settings.failureThreshold;
    this.cooldownMs = settings.cooldownMs;
  }

  /**
   * Decide whether a request may proceed to the upstream SDK call.
   *
   * - closed → proceed.
   * - open → if the cooldown has elapsed, transition to half-open and allow
   *   exactly ONE probe; otherwise short-circuit.
   * - half-open → if no probe is in flight, allow one; otherwise short-circuit.
   *
   * Returns `{ proceed: true }` when the call should go through (and the caller
   * MUST follow up with `recordSuccess` / `recordFailure`), or
   * `{ proceed: false, retryAfterSeconds }` when the call is short-circuited.
   */
  public allow(now: number): { proceed: true } | { proceed: false; retryAfterSeconds: number } {
    if (this.state === "open") {
      const elapsed = now - this.openedAt;
      if (elapsed >= this.cooldownMs) {
        // Cooldown elapsed: transition to half-open and allow one probe.
        this.state = "half-open";
        this.halfOpenInFlight = true;
        return { proceed: true };
      }
      // Still in cooldown: short-circuit.
      const remainingMs = this.cooldownMs - elapsed;
      return {
        proceed: false,
        retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
      };
    }

    if (this.state === "half-open") {
      // A probe is already in flight: short-circuit the concurrent request.
      if (this.halfOpenInFlight) {
        // The remaining cooldown is the full cooldown from the most recent
        // open timestamp (a half-open re-open resets `openedAt`).
        const remainingMs = Math.max(0, this.cooldownMs - (now - this.openedAt));
        return {
          proceed: false,
          retryAfterSeconds: Math.max(1, Math.ceil(remainingMs / 1000)),
        };
      }
      // No probe in flight: allow this one.
      this.halfOpenInFlight = true;
      return { proceed: true };
    }

    // closed
    return { proceed: true };
  }

  /**
   * Record a successful upstream call. Resets the consecutive-failure count to
   * 0 and closes the breaker (from half-open). A success in the closed state
   * with a non-zero count also resets — the threshold is not reached by
   * interleaved successes.
   */
  public recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.halfOpenInFlight = false;
    this.state = "closed";
    this.openedAt = 0;
  }

  /**
   * Record a failed upstream call. When the mapped error's status is transient
   * (429/502/503/504), increment the consecutive-failure count and transition
   * to open at the threshold; a half-open probe failure re-opens for the full
   * cooldown. A non-transient failure does NOT count (client/config problem,
   * not a provider-health problem), but still clears the half-open probe flag
   * so the next request can probe again.
   */
  public recordFailure(mappedStatus: number, now: number): void {
    // Always clear the half-open probe flag — the probe resolved (failed), so
    // the next request is eligible to probe again if the breaker stays open.
    this.halfOpenInFlight = false;

    if (!isTransientMappedStatus(mappedStatus)) {
      // Non-transient: does not count toward the threshold. If the breaker was
      // half-open (probing), a non-transient failure is NOT a provider-health
      // signal, so do not re-open; fall back to closed so normal traffic
      // resumes (the probe did not prove the provider is down).
      if (this.state === "half-open") {
        this.state = "closed";
        this.openedAt = 0;
      }
      return;
    }

    // Transient failure.
    if (this.state === "half-open") {
      // The single probe failed: re-open for the full cooldown.
      this.state = "open";
      this.openedAt = now;
      this.consecutiveFailures = this.failureThreshold;
      return;
    }

    this.consecutiveFailures += 1;
    if (this.state === "closed" && this.consecutiveFailures >= this.failureThreshold) {
      this.state = "open";
      this.openedAt = now;
    } else if (this.state === "open") {
      // Already open (a late failure from an in-flight call before the
      // short-circuit took effect): refresh the open timestamp so the cooldown
      // restarts from the most recent failure.
      this.openedAt = now;
    }
  }
}

/**
 * Module-level registry of breakers, keyed by
 * `${baseUrl}::${upstreamSurface}::${upstreamModel}`. In-memory and
 * per-process (parity with the rate limiter / token store). Each entry is
 * created on first access and lives for the life of the process.
 */
const registry = new Map<string, CircuitBreaker>();

/** Build the registry key for a model identity. */
function breakerKey(modelIdentity: ModelIdentity): string {
  return `${modelIdentity.baseUrl}::${modelIdentity.upstreamSurface}::${modelIdentity.upstreamModel}`;
}

/**
 * Look up (or create) the breaker for a model identity. The settings seed a
 * fresh breaker on first access; an existing breaker keeps its own settings
 * (they are immutable for the breaker's life — a config change takes effect on
 * the next process restart, parity with the in-memory limiter).
 */
export function getCircuitBreaker(
  modelIdentity: ModelIdentity,
  settings: CircuitBreakerSettings,
): CircuitBreaker {
  const key = breakerKey(modelIdentity);
  let breaker = registry.get(key);
  if (!breaker) {
    breaker = new CircuitBreaker(settings);
    registry.set(key, breaker);
  }
  return breaker;
}

/**
 * Consult the breaker before an upstream SDK call. When the breaker
 * short-circuits, throw an {@link UpstreamCircuitOpenError} immediately (HTTP
 * 503) so the call does not consume the full timeout. Otherwise the request
 * proceeds and the caller MUST call `recordSuccess` / `recordFailure` based on
 * the outcome.
 *
 * Exposed for the transport-layer integration (`withCircuitBreaker`) and for
 * tests; the 6 SDK call sites go through `withCircuitBreaker` rather than
 * calling this directly.
 */
export function consultCircuitBreaker(
  modelIdentity: ModelIdentity,
  settings: CircuitBreakerSettings,
  now: number = Date.now(),
): { proceed: true; breaker: CircuitBreaker } | { proceed: false; error: UpstreamCircuitOpenError } {
  const breaker = getCircuitBreaker(modelIdentity, settings);
  const decision = breaker.allow(now);
  if (decision.proceed) {
    return { proceed: true, breaker };
  }
  return {
    proceed: false,
    error: new UpstreamCircuitOpenError(decision.retryAfterSeconds, modelIdentity),
  };
}

/**
 * Reset the registry (test isolation only). Clears every breaker so a test
 * starts from a clean closed state.
 */
export function resetCircuitBreakers(): void {
  registry.clear();
}
