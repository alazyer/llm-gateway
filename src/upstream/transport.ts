import { APIError } from "openai";

import { collectMetrics, statusClassFromCode } from "../metrics/collector.js";
import {
  type CircuitBreakerSettings,
  type ModelIdentity,
  consultCircuitBreaker,
} from "./circuit-breaker.js";

/**
 * Shared upstream-transport primitives — surface-agnostic.
 *
 * This module owns the generalized {@link UpstreamTransport} interface and the
 * helpers every native client (Chat-Completions, Responses, Anthropic-Messages)
 * reuses: {@link PerRequestOptions}, the {@link UpstreamHttpError} /
 * {@link UpstreamTimeoutError} hierarchy, and the streaming watchdog
 * {@link createSseReadableStream}. It is intentionally free of any per-surface
 * request/response types — those are supplied as type parameters by each native
 * client so a transport speaks its own wire format on the upstream `fetch`.
 *
 * `ChatCompletionsTransport` (in `chat-completions-client.ts`) is NOT renamed —
 * it stays the chat-completions specialization `UpstreamTransport<
 * ChatCompletionRequest, ChatCompletionResponse>`. Only the generalized
 * interface lives here; the existing symbol keeps its name so its 5 import sites
 * (`app.ts`, `chain-executor.ts`, `ai-chat.ts`, `responses.ts`,
 * `request-pipeline.ts`) compile unchanged.
 */

interface LoggerLike {
  debug(context: unknown, message?: string): void;
  info(context: unknown, message?: string): void;
  warn(context: unknown, message?: string): void;
  error(context: unknown, message?: string): void;
}

export type { LoggerLike };

// Re-export the shared timing helper so the native clients (which already
// import from this module) read from one source.
export { nowMillis } from "../shared.js";

/**
 * Per-call overrides applied to a single `createCompletion` /
 * `createCompletionStream` invocation. A field that is `undefined` falls back
 * to the client's instance-level default; if that is also unset, the SDK's
 * built-in default applies. Shared by all three native clients — the
 * disconnect-wiring and stall-watchdog fields (`signal` / `abortController`)
 * are surface-agnostic.
 */
export interface PerRequestOptions {
  timeoutMs?: number;
  maxRetries?: number;
  /**
   * Optional `AbortSignal` forwarded to the SDK `RequestOptions.signal`
   * (aborting the upstream `fetch`) and into `createSseReadableStream` (so the
   * watchdog and consumer loop observe abort). Used to abort upstream when the
   * downstream client disconnects.
   */
  signal?: AbortSignal;
  /**
   * The `AbortController` owning `signal`. Provided ONLY on streaming calls so
   * the in-stream watchdog can `abort()` the upstream fetch to unblock a true
   * stall (a `for await` parked in `.next()` with no chunk arriving is only
   * unblockable by aborting the underlying fetch). Not forwarded to the SDK —
   * `signal` already is. Optional: a route may pass `signal` alone; then the
   * watchdog still surfaces 504 via `controller.error()` but cannot release the
   * parked input iterator until the stream ends naturally.
   */
  abortController?: AbortController;
}

/**
 * The generalized upstream transport contract, parameterized by the surface's
 * native request/response/stream types. Each native client implements this for
 * its own wire format; `createCompletion` returns the surface's native
 * non-stream response object and `createCompletionStream` returns the surface's
 * native SSE byte stream — NOT a Chat-Completions-shaped object.
 *
 * `ChatCompletionsTransport` is the chat-completions specialization of this
 * interface (`UpstreamTransport<ChatCompletionRequest, ChatCompletionResponse>`)
 * and is kept as its own named alias in `chat-completions-client.ts` for
 * backward compatibility with its existing import sites.
 */
export interface UpstreamTransport<P_Req, P_Resp> {
  createCompletion(
    request: P_Req,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<P_Resp>;
  createCompletionStream(
    request: P_Req,
    requestId?: string,
    options?: PerRequestOptions,
  ): Promise<ReadableStream<Uint8Array>>;
}

export class UpstreamHttpError extends Error {
  public readonly statusCode: number;
  public readonly statusText: string;
  public readonly body: string;

  public constructor(statusCode: number, statusText: string, body: string) {
    super(`Upstream request failed with ${statusCode} ${statusText}.`);
    this.name = "UpstreamHttpError";
    this.statusCode = statusCode;
    this.statusText = statusText;
    this.body = body;
  }
}

/**
 * Raised when an upstream request times out — either the SDK's per-call
 * `timeout` fires on the initial fetch (`APIConnectionTimeoutError`), or the
 * in-stream watchdog detects a first-chunk / inter-chunk stall. A subclass of
 * {@link UpstreamHttpError} so the existing `sendError` /
 * `sendAnthropicError` / `sendOpenAiError` branches (which render
 * `error.statusCode`) produce a 504 response with no per-route error-path
 * changes. The `statusText` is the stable label `"Upstream Timeout"` (NOT the
 * SDK's `constructor.name`), which is what ai-chat's `isConnectionFailure`
 * string gate keys off — after this change a timeout no longer matches that
 * gate and passes through as 504.
 */
export class UpstreamTimeoutError extends UpstreamHttpError {
  public constructor(body: string) {
    super(504, "Upstream Timeout", body);
    this.name = "UpstreamTimeoutError";
  }
}

/**
 * Build the SSE `ReadableStream<Uint8Array>` for a streaming upstream call.
 * Surface-agnostic: it consumes any `AsyncIterable<unknown>` (the SDK stream
 * of native events) and emits `data: <json-chunk>\n\n` frames terminated by
 * `data: [DONE]\n\n`. The stall-watchdog and client-disconnect abort wiring
 * operate on the output stream regardless of the event schema inside.
 *
 * Shared by all three native clients — the watchdog logic is identical because
 * it only inspects chunk-arrival timing, not chunk content.
 */
export function createSseReadableStream(
  stream: AsyncIterable<unknown>,
  opts?: { timeoutMs?: number; abortSignal?: AbortSignal; abortController?: AbortController; onFirstChunk?: () => void },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const timeoutMs = opts?.timeoutMs;
  const abortSignal = opts?.abortSignal;
  const abortController = opts?.abortController;
  const onFirstChunk = opts?.onFirstChunk;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      // Stream-stall watchdog (streaming-only). Arms a `setTimeout` deadline
      // before the loop (first-chunk deadline) and resets it on each received
      // chunk (inter-chunk stall detector).
      let watchdog: ReturnType<typeof setTimeout> | undefined;
      // Set by the watchdog timer when the deadline fires. Guards the
      // partial-delta `catch` below so a late abort-driven throw (after the
      // watchdog already aborted the fetch to unblock `.next()`) is NOT
      // converted into a graceful error frame — 504 has already surfaced.
      let stalled = false;
      // True once the controller has been errored or closed, so the timer
      // and abort listener are idempotent and never touch a finished stream.
      let finished = false;
      // One-shot guard for `onFirstChunk`: the callback fires exactly once,
      // immediately after the first data-chunk enqueue, before the watchdog
      // is re-armed. It must NOT fire on stall (the stream is errored before
      // any chunk arrives), on the `[DONE]` frame, or on an error frame.
      let firstChunkFired = false;

      const clearWatchdog = (): void => {
        if (watchdog !== undefined) {
          clearTimeout(watchdog);
          watchdog = undefined;
        }
      };

      const armWatchdog = (): void => {
        if (timeoutMs === undefined) {
          return;
        }
        clearWatchdog();
        watchdog = setTimeout(() => {
          if (finished) {
            return;
          }
          // LOAD-BEARING control-flow ordering (spec D2): the stall MUST
          // surface as a `ReadableStream` error that the route's `catch`
          // receives and routes through `sendError` → 504. Calling
          // `controller.error(...)` here — directly from the timer callback,
          // OUTSIDE the partial-delta `try/catch` below — bypasses the catch
          // that would otherwise swallow the stall into a graceful error
          // frame + `[DONE]` + `controller.close()` and never surface 504.
          stalled = true;
          finished = true;
          controller.error(
            new UpstreamTimeoutError(
              JSON.stringify({ message: "Stream stalled: no chunk received within the timeout." }),
            ),
          );
          // Abort the upstream fetch so the SDK iterator's pending `.next()`
          // rejects and the `for await` unblocks into the catch (which sees
          // `stalled === true` and does NOT emit a partial-delta frame on top
          // of the already-surfaced 504). A true stall leaves the loop parked
          // in `.next()` with no chunk arriving; aborting the fetch is the only
          // way to release it. If no controller is available the output stream
          // is already errored, so the downstream consumer observes 504 on its
          // next read regardless — but the parked input iterator lingers.
          if (abortController && !abortController.signal.aborted) {
            abortController.abort();
          }
        }, timeoutMs);
      };

      // Observe client-disconnect abort: clear the watchdog so we don't
      // double-fire. A disconnect is NOT a timeout — it MUST NOT surface 504.
      // The abort unblocks `.next()` into the catch, which closes cleanly.
      const onAbort = (): void => {
        clearWatchdog();
      };
      if (abortSignal) {
        if (abortSignal.aborted) {
          controller.close();
          return;
        }
        abortSignal.addEventListener("abort", onAbort, { once: true });
      }

      try {
        armWatchdog();
        for await (const chunk of stream) {
          if (stalled) {
            break;
          }
          // Received a chunk — reset the inter-chunk stall deadline.
          clearWatchdog();
          if (abortSignal?.aborted) {
            break;
          }
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`));
          // Fire the first-chunk callback exactly once, after the first data
          // chunk is enqueued and before the watchdog is re-armed. Used by the
          // native clients to record stream time-to-first-byte (TTFB). The
          // one-shot guard ensures subsequent chunks, the `[DONE]` frame, and
          // error frames never re-fire it.
          if (!firstChunkFired) {
            firstChunkFired = true;
            onFirstChunk?.();
          }
          armWatchdog();
        }

        if (stalled || finished) {
          // Already errored by the watchdog — do not enqueue `[DONE]`/close.
          return;
        }

        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        finished = true;
        controller.close();
      } catch (error) {
        if (stalled || finished) {
          // The watchdog already surfaced 504 via `controller.error` — a late
          // abort-driven throw reaching here must NOT be converted into a
          // partial-delta error frame (that would mask the 504).
          return;
        }
        // Genuine mid-stream SDK throw (e.g. a chunk carrying an `error`
        // object, or an abort-driven throw from a client disconnect). For a
        // client disconnect this is acceptable — the client is gone, the
        // upstream fetch is already aborted; closing cleanly here is fine and
        // MUST NOT surface as 504.
        const errorFrame = toStreamErrorFrame(error);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(errorFrame)}\n\n`));
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        finished = true;
        controller.close();
      } finally {
        clearWatchdog();
        if (abortSignal) {
          abortSignal.removeEventListener("abort", onAbort);
        }
      }
    },
  });
}

function toStreamErrorFrame(error: unknown): { error: { code: string; message: string } } {
  if (error instanceof APIError) {
    const message = (error.error as { message?: string } | undefined)?.message ?? error.message;
    return { error: { code: "UPSTREAM_UNAVAILABLE", message } };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { error: { code: "UPSTREAM_UNAVAILABLE", message } };
}

/**
 * Shared logger-context helper for native clients. Builds the warn/error log
 * payload so each client's `toUpstreamError` records the same shape.
 */
export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/** Normalize a base URL so it ends with a single trailing slash. */
export function ensureTrailingSlash(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

/**
 * The canonical header name under which the gateway request id is forwarded to
 * the upstream so it can be correlated end-to-end. Capital `D` (RFC 9110 treats
 * header names as case-insensitive, so this is a no-op externally) — this is
 * the casing every native client already emits, so routing the assignment
 * through this constant introduces zero emitted-byte delta.
 */
export const REQUEST_ID_HEADER = "X-Request-ID";

/**
 * Build the SDK per-call `RequestOptions`, resolving each field as:
 * per-request override → instance default → SDK default (omitted). Shared by all
 * three native clients — the resolution precedence is identical. Byte-identical
 * to the former per-client private method.
 */
export function resolveRequestOptions(
  options: PerRequestOptions | undefined,
  instanceMaxRetries: number | undefined,
  instanceTimeoutMs: number | undefined,
): {
  maxRetries?: number;
  timeout?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
} {
  const resolved: {
    maxRetries?: number;
    timeout?: number;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {};
  const maxRetries = options?.maxRetries ?? instanceMaxRetries;
  if (maxRetries !== undefined) {
    resolved.maxRetries = maxRetries;
  }
  const timeoutMs = options?.timeoutMs ?? instanceTimeoutMs;
  if (timeoutMs !== undefined) {
    resolved.timeout = timeoutMs;
  }
  if (options?.signal) {
    resolved.signal = options.signal;
  }
  return resolved;
}

/**
 * Attach the gateway request id as an {@link REQUEST_ID_HEADER} header on the
 * upstream call so it can be correlated end-to-end. Mutates the resolved options
 * in place; a no-op when no request id is available. Byte-identical to the
 * former per-client private method.
 */
export function applyRequestId(
  requestOptions: { headers?: Record<string, string> },
  requestId?: string,
): void {
  if (!requestId) {
    return;
  }
  requestOptions.headers = { ...(requestOptions.headers ?? {}), [REQUEST_ID_HEADER]: requestId };
}

/**
 * Extract the HTTP status to feed the circuit breaker from a MAPPED upstream
 * error (the output of {@link createUpstreamErrorMapper}, not the raw SDK
 * error). `UpstreamHttpError` (and its `UpstreamTimeoutError` subclass) carry
 * `statusCode`; a plain `Error` (the connection-failure branch) has none and is
 * treated as 502 (a transient connectivity failure, which counts toward the
 * threshold). This runs AFTER `mapError` so the classification input is the
 * same mapped status the client surfaces — per the resilience-hardening spec.
 */
export function mappedStatusOf(mappedError: Error): number {
  if (mappedError instanceof UpstreamHttpError) {
    return mappedError.statusCode;
  }
  // Plain Error (connection failure): transient, classify as 502.
  return 502;
}

/**
 * The signature of a surface-specific upstream-error mapper, as produced by
 * {@link createUpstreamErrorMapper}. The breaker integration calls it to map a
 * raw SDK error into the gateway's error hierarchy so `recordFailure` can
 * classify the MAPPED status. Threaded as a parameter so `withCircuitBreaker`
 * stays surface-agnostic (no per-surface branching).
 *
 * Carries an optional `setRequestId` method so each native client can thread the
 * current request's gateway id into the error-mapper log sites (Improvement 5 —
 * canonical log fields) immediately before `withCircuitBreaker` brackets the
 * call. Optional so hand-built mappers in tests need not implement it.
 */
export type UpstreamErrorMapper = ((
  error: unknown,
  request: { model?: string },
  stream: boolean,
) => Error) & {
  setRequestId?: (requestId?: string) => void;
};

/**
 * Bracket an upstream SDK `.create()` call with the per-model circuit breaker.
 *
 * BEFORE the call: consult the breaker for `modelIdentity`. When it
 * short-circuits (open / half-open with a probe already in flight), emit
 * `gateway_upstream_errors_total{error_kind:"circuit_open"}` — an additive
 * label value on #1's existing counter, NOT a new metric — and throw the
 * `UpstreamCircuitOpenError` (HTTP 503) immediately, WITHOUT invoking the SDK
 * or consuming the full `request_timeout_ms`.
 *
 * AFTER the call: `recordSuccess` on success (resets the failure count,
 * closes a half-open breaker); on failure, map the raw SDK error via `mapError`
 * (which itself emits the upstream-error counter for the real failure kind),
 * then `recordFailure` with the MAPPED status so the breaker classifies
 * transient (429/502/503/504) vs non-transient. The mapped error is re-thrown
 * so the client's caller sees the same error it would without the breaker.
 *
 * This is the single instrumentation point — both the direct-model path and
 * the chain path flow through a native client, so all 6 SDK `.create()` call
 * sites are covered uniformly. The helper is one export; the 6 sites each
 * pass their `mapError`, `surface` label, and `stream` flag.
 */
export async function withCircuitBreaker<T>(
  modelIdentity: ModelIdentity,
  settings: CircuitBreakerSettings,
  surface: string,
  mapError: UpstreamErrorMapper,
  request: { model?: string },
  stream: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  const decision = consultCircuitBreaker(modelIdentity, settings);
  if (!decision.proceed) {
    // Short-circuit: emit the circuit-open metric and raise 503 immediately.
    collectMetrics.upstreamErrorsTotal.inc(
      {
        surface,
        model: request.model ?? "unknown",
        status_class: statusClassFromCode(503),
        error_kind: "circuit_open",
      },
    );
    throw decision.error;
  }

  try {
    const result = await fn();
    decision.breaker.recordSuccess();
    return result;
  } catch (error) {
    // Map the raw SDK error (this also emits the upstream-error counter for
    // the real failure kind via createUpstreamErrorMapper's recordError), then
    // feed the MAPPED status to the breaker for transient classification.
    const mapped = mapError(error, request, stream);
    decision.breaker.recordFailure(mappedStatusOf(mapped), Date.now());
    throw mapped;
  }
}

/**
 * The SDK error classes a {@link createUpstreamErrorMapper} maps from, supplied
 * per surface so `transport.ts` stays SDK-agnostic. `timeoutErrorCtor` is the
 * SDK's `APIConnectionTimeoutError`; `apiErrorCtor` is the SDK's `APIError`.
 * Typed loosely (`new (...args: never[]) => unknown`) so the SDK's concrete
 * constructors (which declare specific param types) satisfy it without a cast.
 */
export interface UpstreamErrorMapperDeps {
  /** Surface label interpolated into per-surface log strings (e.g. "/responses"). */
  surface: string;
  logger?: LoggerLike;
  /** SDK `APIConnectionTimeoutError` constructor (timeout branch). */
  timeoutErrorCtor: new (...args: never[]) => unknown;
  /** SDK `APIError` constructor (generic HTTP error branch). */
  apiErrorCtor: new (...args: never[]) => unknown;
}

/**
 * Create a surface-specific upstream-error mapper that converts a thrown SDK
 * error into the gateway's `UpstreamHttpError` / `UpstreamTimeoutError`
 * hierarchy. Consolidates the ~65-line mapping previously triplicated across
 * the three native clients — byte-identical logic, parameterized only by the
 * `surface` log label and the SDK error constructors (so `transport.ts` does
 * not import either SDK).
 *
 * Branch order is load-bearing: the **timeout branch MUST precede** the generic
 * `APIError` branch, because `APIConnectionTimeoutError` is itself an
 * `APIError` and would otherwise fall through to `error.status ?? 502` (502,
 * since the SDK sets `status === undefined` on connection errors) — surfacing a
 * timeout as 502 instead of the spec-mandated 504. Each SDK error class is
 * detected via `instanceof`, falling back to `constructor.name` if the class
 * identity is lost across SDK/module boundaries.
 */
export function createUpstreamErrorMapper(deps: UpstreamErrorMapperDeps) {
  const { surface, logger, timeoutErrorCtor, apiErrorCtor } = deps;
  const timeoutErrorName = timeoutErrorCtor.name;

  // Per-request gateway request id, threaded from each native client's
  // `createCompletion`/`createCompletionStream` (which receive `requestId`) via
  // `setRequestId` before the breaker brackets the call. The mapper is
  // constructed once per client (in the constructor), but `requestId` varies
  // per call — so a mutable closure field set immediately before
  // `withCircuitBreaker` carries the current request's id into the error-mapper
  // log sites. (Improvement 5 — canonical log fields.)
  let currentRequestId: string | undefined;

  /**
   * Single error-instrumentation point for all three surfaces (C6): increment
   * `gateway_upstream_errors_total` with the matching `error_kind` and
   * `status_class`. `model` falls back to `"unknown"` so a request without a
   * `model` field does not produce an unlabelled series.
   */
  const recordError = (errorKind: string, statusCode: number, model?: string): void => {
    collectMetrics.upstreamErrorsTotal.inc(
      {
        surface,
        model: model ?? "unknown",
        status_class: statusClassFromCode(statusCode),
        error_kind: errorKind,
      },
    );
  };

  /**
   * Assemble the canonical log-context base for an error-mapper log site.
   * `surface` is the upstream surface label (`deps.surface`, e.g.
   * `/v1/chat/completions`), `publicModel` is the request's `model` field (the
   * public name the caller sent), and `outcome` is always `upstream_error`
   * here — every branch reaching the mapper is an upstream failure. Omits
   * undefined fields so absence stays meaningful. The caller adds the
   * site-specific `stream` / `statusText` / `error` fields on top.
   */
  const logContext = (statusCode: number, model?: string): Record<string, unknown> => {
    const ctx: Record<string, unknown> = {
      surface,
      statusCode,
      outcome: "upstream_error",
      statusClass: statusClassFromCode(statusCode),
    };
    if (currentRequestId !== undefined) ctx.requestId = currentRequestId;
    if (model !== undefined) ctx.publicModel = model;
    return ctx;
  };

  const toUpstreamError: UpstreamErrorMapper = function toUpstreamError(
    error: unknown,
    request: { model?: string },
    stream: boolean,
  ): Error {
    // Dedicated timeout branch: the SDK raises APIConnectionTimeoutError when
    // the per-call `RequestOptions.timeout` fires on the initial fetch (and on
    // a non-stream `create()` covering the full response). This branch MUST
    // precede the generic `instanceof APIError` branch below, which would
    // otherwise fall back to `error.status ?? 502` (502, since the SDK sets
    // `status === undefined` on connection errors) — surfacing a timeout as 502
    // instead of the spec-mandated 504. The new branch only adds; it does not
    // modify the generic branch, which continues to handle real upstream HTTP
    // responses. Detect via `instanceof` (the class is exported from the SDK),
    // falling back to `constructor.name` if the class identity is lost across
    // SDK/module boundaries — consistent with the existing `constructor.name`
    // usage in the generic branch below.
    const isTimeoutError =
      error instanceof timeoutErrorCtor ||
      (error instanceof Error && error.constructor.name === timeoutErrorName);
    if (isTimeoutError) {
      const message = error instanceof apiErrorCtor
        ? (error as { error?: { message?: string } }).error?.message ?? (error as Error).message
        : (error as Error).message;
      logger?.warn(
        { ...logContext(504, request.model), stream, statusText: "Upstream Timeout" },
        `Upstream ${surface} request timed out.`,
      );
      recordError("timeout", 504, request.model);
      return new UpstreamTimeoutError(JSON.stringify({ message }));
    }

    if (error instanceof apiErrorCtor) {
      // The SDK sets `error.name` unreliably (often "Error"), so use
      // `constructor.name` to preserve the concrete type — e.g.
      // APIConnectionTimeoutError / APIConnectionError — which callers use to
      // distinguish connection failures (timeout vs. unreachable) from real
      // upstream HTTP responses.
      const errorTypeName = (error as Error).constructor.name;
      const apiError = error as {
        status?: number;
        error?: unknown;
        message: string;
      };
      logger?.warn(
        { ...logContext(apiError.status ?? 502, request.model), stream, statusText: errorTypeName },
        `Upstream ${surface} returned a non-success response.`,
      );

      // C6: distinguish connection failures (no HTTP status — unreachable / DNS
      // / TLS) from real upstream HTTP responses, so the error_kind label
      // separates infrastructure failures from upstream-rejected requests.
      const apiStatusCode = apiError.status ?? 502;
      const isConnectionError = errorTypeName === "APIConnectionError";
      recordError(
        isConnectionError ? "connection" : "upstream_http",
        apiStatusCode,
        request.model,
      );

      return new UpstreamHttpError(
        apiStatusCode,
        errorTypeName,
        JSON.stringify(apiError.error ?? { message: apiError.message }),
      );
    }

    logger?.error(
      { ...logContext(502, request.model), stream, error: toErrorMessage(error) },
      `Failed to reach upstream ${surface}.`,
    );
    recordError("connection", 502, request.model);

    return new Error(
      `Failed to reach upstream ${surface} endpoint: ${toErrorMessage(error)}`,
    );
  };

  // Expose the per-request `requestId` setter so the native clients can thread
  // the current request's id into the error-mapper log sites immediately before
  // `withCircuitBreaker` brackets the call.
  toUpstreamError.setRequestId = (id?: string) => {
    currentRequestId = id;
  };

  return toUpstreamError;
}
