/**
 * Shared gateway error model.
 *
 * `GatewayError` is the exported base class for errors that originate from a
 * route handler and carry an HTTP `statusCode`. Exporting it from a shared
 * module (rather than keeping `RouteError` private to `responses.ts`) lets every
 * module — including `chain-executor.ts` — recognize route errors via
 * `instanceof` instead of structural duck-typing on `error.name` /
 * `error.statusCode`.
 *
 * `instanceof GatewayError` matches `RouteError` (and future subclasses).
 * It is intentionally NOT widened to cover `UpstreamHttpError`,
 * `UpstreamTimeoutError`, or the `Chain*Error` classes: those retain their own
 * `instanceof` branches and retryability classification.
 */

export class GatewayError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly details?: Record<string, unknown>;

  public constructor(
    statusCode: number,
    message: string,
    options?: {
      code?: string | undefined;
      details?: Record<string, unknown> | undefined;
    },
  ) {
    super(message);
    this.name = "GatewayError";
    this.statusCode = statusCode;
    this.code = options?.code ?? "GATEWAY_ERROR";
    if (options?.details) {
      this.details = options.details;
    }
  }
}

/**
 * Route-level error thrown by the Responses/Anthropic/OpenAI route surfaces.
 *
 * Preserves the historical `(statusCode, message, details?)` constructor
 * signature exactly; `code` is derived from the class name so existing call
 * sites compile and behave identically. Re-exported from `responses.ts` for
 * backward compatibility.
 */
export class RouteError extends GatewayError {
  public constructor(
    statusCode: number,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(statusCode, message, { code: "RouteError", details });
    this.name = "RouteError";
  }
}

/**
 * Raised when a per-model circuit breaker is open and short-circuits an
 * upstream call WITHOUT invoking the upstream SDK (so a downed provider no
 * longer hangs every request for the full `request_timeout_ms`).
 *
 * A `GatewayError` subclass (NOT an `UpstreamHttpError`) surfaced as HTTP 503
 * with a `Retry-After` header carrying the remaining cooldown in seconds. The
 * chain executor treats this as retryable (the chain advances to the next
 * model without waiting) via a carve-out in `isRetryableForChain` — it MUST be
 * classified BEFORE the non-retryable `GatewayError` fallback there.
 */
export class UpstreamCircuitOpenError extends GatewayError {
  public readonly retryAfterSeconds: number;
  public readonly baseUrl: string;
  public readonly upstreamSurface: string;
  public readonly upstreamModel: string;

  public constructor(
    retryAfterSeconds: number,
    modelIdentity: { baseUrl: string; upstreamSurface: string; upstreamModel: string },
  ) {
    super(
      503,
      `Upstream circuit open for ${modelIdentity.baseUrl}::${modelIdentity.upstreamSurface}::${modelIdentity.upstreamModel}.`,
      {
        code: "UPSTREAM_CIRCUIT_OPEN",
        details: {
          baseUrl: modelIdentity.baseUrl,
          upstreamSurface: modelIdentity.upstreamSurface,
          upstreamModel: modelIdentity.upstreamModel,
          retryAfterSeconds,
        },
      },
    );
    this.name = "UpstreamCircuitOpenError";
    this.retryAfterSeconds = retryAfterSeconds;
    this.baseUrl = modelIdentity.baseUrl;
    this.upstreamSurface = modelIdentity.upstreamSurface;
    this.upstreamModel = modelIdentity.upstreamModel;
  }
}
