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
/**
 * Route-level error thrown by the Web AI Chat surface (`src/routes/ai-chat.ts`).
 *
 * Preserves the historical `(statusCode, code, message, options?)` constructor
 * signature exactly — including the `boolean | { retryable?, retryCount?,
 * errorClass? }` options overload and the `errorClass ?? code` /
 * `retryCount ?? 0` / `retryable ?? false` defaults — so every
 * `new AiChatRouteError(...)` call site compiles and behaves identically. Re-parented
 * to `GatewayError` (rather than `Error`) for hierarchy/place-in-tree consistency and
 * to break the `error-senders.ts → ai-chat.ts` import cycle. Re-parenting alone does
 * NOT cause `classifyError` to recognize it — a dedicated `instanceof` branch in
 * `error-senders.ts` is the mechanism (without it a re-parented `AiChatRouteError`
 * falls through to the unknown-500 fallback).
 *
 * `instanceof GatewayError` intentionally does NOT match `UpstreamHttpError` /
 * `UpstreamTimeoutError`, so upstream errors thrown by the client are still classified
 * as `upstream` — correct and unaffected.
 *
 * The optional `retryAfterSeconds` field (Decision 2 / Q3) lets the 429 rate-limit
 * response carry it through the unified sender; absent on all non-429 paths.
 */
export class AiChatRouteError extends GatewayError {
  public readonly retryable: boolean;
  public readonly retryCount: number;
  public readonly errorClass: string;
  public readonly retryAfterSeconds?: number;

  public constructor(
    statusCode: number,
    code: string,
    message: string,
    options: boolean | {
      retryable?: boolean;
      retryCount?: number;
      errorClass?: string;
      retryAfterSeconds?: number;
    } = false,
  ) {
    super(statusCode, message, { code });
    this.name = "AiChatRouteError";
    if (typeof options === "boolean") {
      this.retryable = options;
      this.retryCount = 0;
      this.errorClass = code;
      return;
    }
    this.retryable = options.retryable ?? false;
    this.retryCount = options.retryCount ?? 0;
    this.errorClass = options.errorClass ?? code;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = options.retryAfterSeconds;
    }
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
