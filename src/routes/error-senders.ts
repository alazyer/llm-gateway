/**
 * Unified route error sender + format builders.
 *
 * Replaces the three duplicated senders (`sendError`, `sendAnthropicError`,
 * `sendOpenAiError`) that lived in `src/routes/responses.ts`. The three shared
 * identical control flow across six error categories, differing only in the
 * JSON body shape per API surface. Here one `sendRouteError` classifies the
 * error once and delegates body construction to a pure format builder chosen by
 * the `format` strategy (`"gateway" | "anthropic" | "openai"`).
 *
 * Behavior-preserving: status codes, content-type, JSON bodies, and log
 * severities are identical to the three original functions for each format ×
 * category. The pinned scenarios in the `unified-error-handling` spec are the
 * acceptance criteria.
 */

import type { FastifyReply } from "fastify";

import {
  ChainBudgetExceededError,
  ChainExhaustedError,
  ChainInactiveError,
} from "../chain-executor.js";
import { AiChatRouteError, RouteError, UpstreamCircuitOpenError } from "../errors.js";
import { toErrorMessage } from "../shared.js";
import { UpstreamHttpError } from "../upstream/chat-completions-client.js";

export type ErrorFormat = "gateway" | "anthropic" | "openai" | "ai-chat";

/**
 * Neutral classification of a route error, independent of any response format.
 * Produced by {@link classifyError}; consumed by the format builders. Carries
 * only the fields the builders and the logger need.
 */
interface ErrorCategory {
  category:
    | "upstream"
    | "circuit-open"
    | "chain-inactive"
    | "chain-exhausted"
    | "chain-budget-exceeded"
    | "route"
    | "ai-chat-route"
    | "unknown";
  statusCode: number;
  message: string;
  /** `RouteError.details` — spread at the top level of the gateway body. */
  details?: Record<string, unknown> | undefined;
  upstream?: { statusCode: number; statusText: string };
  /**
   * Seconds to advertise via a `Retry-After` response header. Set on the
   * circuit-open branch (the remaining breaker cooldown); absent otherwise.
   */
  retryAfter?: number;
  chain?: {
    chainName: string;
    activeModels?: number;
    totalModels?: number;
    modelsTried?: number;
    attempts?: unknown[];
  };
  /**
   * ai-chat-specific fields carried by the `ai-chat-route` category. Populated
   * from the `AiChatRouteError`'s own fields (which the surface's
   * `parseUpstreamError` already mapped). The `"ai-chat"` builder emits these
   * verbatim into the legacy `{ error: { code, message, retryable, requestId,
   * retryCount, errorClass } }` body, adding `retryAfterSeconds` ONLY when
   * present (the 429 case) so non-429 bodies stay byte-identical.
   */
  aiChat?: {
    code: string;
    retryable: boolean;
    retryCount: number;
    errorClass: string;
    retryAfterSeconds?: number;
  };
}

/**
 * Classify an error across the six categories, in the branch order the original
 * senders used: `UpstreamHttpError` → `ChainInactiveError` →
 * `ChainExhaustedError` → `ChainBudgetExceededError` → `RouteError` → fallback.
 * `UpstreamHttpError` matches its `UpstreamTimeoutError` subclass as well.
 */
function classifyError(error: unknown): ErrorCategory {
  if (error instanceof UpstreamHttpError) {
    return {
      category: "upstream",
      statusCode: error.statusCode,
      message: "Upstream request failed.",
      upstream: { statusCode: error.statusCode, statusText: error.statusText },
    };
  }

  // Circuit-open: a per-model breaker short-circuited the upstream call. This
  // is a `GatewayError` subclass (NOT an `UpstreamHttpError`), so it MUST be
  // classified BEFORE the `RouteError`/unknown fallback (it would otherwise
  // fall through to a generic 500). Surfaced as HTTP 503 with `Retry-After`
  // carrying the remaining cooldown.
  if (error instanceof UpstreamCircuitOpenError) {
    return {
      category: "circuit-open",
      statusCode: 503,
      message: error.message,
      retryAfter: error.retryAfterSeconds,
    };
  }

  if (error instanceof ChainInactiveError) {
    return {
      category: "chain-inactive",
      statusCode: 503,
      message: error.message,
      chain: {
        chainName: error.chainName,
        activeModels: error.activeModels,
        totalModels: error.totalModels,
      },
    };
  }

  if (error instanceof ChainExhaustedError) {
    return {
      category: "chain-exhausted",
      statusCode: 502,
      message: error.message,
      chain: {
        chainName: error.chainName,
        modelsTried: error.modelsTried,
        attempts: error.attempts,
      },
    };
  }

  if (error instanceof ChainBudgetExceededError) {
    return {
      category: "chain-budget-exceeded",
      statusCode: 504,
      message: error.message,
      chain: { chainName: error.chainName },
    };
  }

  // ai-chat route error: a typed thrown error carrying the surface's own
  // `statusCode`/`code`/`retryable`/`retryCount`/`errorClass` (and an optional
  // `retryAfterSeconds` on the 429 rate-limit path). MUST be classified BEFORE
  // the `RouteError` branch — `classifyError` dispatches on explicit
  // `instanceof` targets and never matches `GatewayError` directly, so without
  // this dedicated branch a re-parented `AiChatRouteError` falls through to the
  // unknown-500 fallback (Decision 2 / Q2). The `"ai-chat"` builder reads these
  // fields verbatim — the surface's `parseUpstreamError` already mapped any
  // upstream `UpstreamHttpError` into an `AiChatRouteError` before it reached
  // the sender, so the mapping table is reproduced from a single source of
  // truth (do NOT rationalize an ad-hoc mapping here).
  if (error instanceof AiChatRouteError) {
    return {
      category: "ai-chat-route",
      statusCode: error.statusCode,
      message: error.message,
      aiChat: {
        code: error.code,
        retryable: error.retryable,
        retryCount: error.retryCount,
        errorClass: error.errorClass,
        ...(error.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: error.retryAfterSeconds }
          : {}),
      },
    };
  }

  if (error instanceof RouteError) {
    return {
      category: "route",
      statusCode: error.statusCode,
      message: error.message,
      details: error.details,
    };
  }

  return {
    category: "unknown",
    statusCode: 500,
    message: toErrorMessage(error),
  };
}

/**
 * Log the classified error at the severity the original senders used. Logging
 * is identical across all three formats — only the response body differs.
 */
function logError(
  log: FastifyReply["log"],
  info: ErrorCategory,
  requestId: string | undefined,
): void {
  if (info.category === "upstream" && info.upstream) {
    log.warn(
      {
        requestId,
        statusCode: info.upstream.statusCode,
        statusText: info.upstream.statusText,
      },
      "Upstream API request failed.",
    );
    return;
  }

  if (info.category === "circuit-open") {
    log.warn(
      {
        requestId,
        statusCode: info.statusCode,
        retryAfterSeconds: info.retryAfter,
      },
      "Upstream circuit open — request short-circuited.",
    );
    return;
  }

  if (info.category === "route") {
    const method = info.statusCode >= 500 ? log.error.bind(log) : log.warn.bind(log);
    method(
      {
        requestId,
        statusCode: info.statusCode,
        details: info.details,
      },
      info.message,
    );
    return;
  }

  if (info.category === "unknown") {
    log.error(
      {
        requestId,
        error: info.message,
      },
      "Unhandled gateway error.",
    );
  }

  // Chain errors (chain-inactive / chain-exhausted / chain-budget-exceeded)
  // were not logged by the original senders, so neither is this.
}

/** Gateway (Responses API) error body — matches the original `sendError`. */
function formatGatewayError(info: ErrorCategory): Record<string, unknown> {
  switch (info.category) {
    case "upstream":
      return {
        error: "Upstream request failed.",
        upstream: { statusCode: info.upstream!.statusCode, statusText: info.upstream!.statusText },
      };
    case "circuit-open":
      return { error: info.message };
    case "chain-inactive":
      return {
        error: info.message,
        chain: info.chain!.chainName,
        activeModels: info.chain!.activeModels,
        totalModels: info.chain!.totalModels,
      };
    case "chain-exhausted":
      return {
        error: info.message,
        chain: info.chain!.chainName,
        modelsTried: info.chain!.modelsTried,
        attempts: info.chain!.attempts,
      };
    case "chain-budget-exceeded":
      return {
        error: info.message,
        chain: info.chain!.chainName,
      };
    case "route":
      return {
        error: info.message,
        ...(info.details ?? {}),
      };
    case "unknown":
    default:
      return { error: info.message };
  }
}

/** Anthropic error body — matches the original `sendAnthropicError`. */
function formatAnthropicError(info: ErrorCategory): Record<string, unknown> {
  switch (info.category) {
    case "upstream":
      return {
        type: "error",
        error: { type: "api_error", message: "Upstream request failed." },
      };
    case "route":
      return {
        type: "error",
        error: {
          type: info.statusCode >= 500 ? "api_error" : "invalid_request_error",
          message: info.message,
        },
      };
    // Chain errors and circuit-open collapse to the api_error envelope (no
    // chain metadata); circuit-open is an upstream-availability issue.
    case "circuit-open":
    case "chain-inactive":
    case "chain-exhausted":
    case "chain-budget-exceeded":
    case "unknown":
    default:
      return {
        type: "error",
        error: { type: "api_error", message: info.message },
      };
  }
}

/** OpenAI (Chat Completions) error body — matches the original `sendOpenAiError`. */
function formatOpenAiError(info: ErrorCategory): Record<string, unknown> {
  switch (info.category) {
    case "upstream":
      return {
        error: { message: "Upstream request failed.", type: "api_error" },
      };
    case "route":
      return {
        error: {
          message: info.message,
          type: info.statusCode >= 500 ? "api_error" : "invalid_request_error",
        },
      };
    // Chain errors and circuit-open collapse to the api_error envelope (no
    // chain metadata); circuit-open is an upstream-availability issue.
    case "circuit-open":
    case "chain-inactive":
    case "chain-exhausted":
    case "chain-budget-exceeded":
    case "unknown":
    default:
      return {
        error: { message: info.message, type: "api_error" },
      };
  }
}

/**
 * ai-chat (Web AI Chat) error body — matches the surface's legacy private
 * sender. Emits the exact `{ error: { code, message, retryable, requestId,
 * retryCount, errorClass } }` envelope the web frontend parses field-by-field,
 * adding `retryAfterSeconds` ONLY when the category carries it (the 429
 * rate-limit case) so non-429 bodies stay byte-identical with no extra key.
 *
 * The `ai-chat-route` category reads the surface's own fields verbatim — the
 * surface's `parseUpstreamError` already mapped any upstream `UpstreamHttpError`
 * into an `AiChatRouteError` before it reached the sender, so the load-bearing
 * status→code/message mapping (Decision 4 / Q4) is reproduced from a single
 * source of truth rather than rationalized here. The circuit-open category
 * (a `UpstreamCircuitOpenError`, HTTP 503) collapses to the upstream-unavailable
 * 503 envelope, preserving the frontend's existing upstream-unavailable handling.
 */
function formatAiChatError(info: ErrorCategory, requestId?: string): Record<string, unknown> {
  // ai-chat-route: the typed thrown error carries every field the legacy body
  // needs. `retryAfterSeconds` is included ONLY when present (429 rate-limit).
  if (info.category === "ai-chat-route" && info.aiChat) {
    return {
      error: {
        code: info.aiChat.code,
        message: info.message,
        retryable: info.aiChat.retryable,
        requestId,
        retryCount: info.aiChat.retryCount,
        errorClass: info.aiChat.errorClass,
        ...(info.aiChat.retryAfterSeconds !== undefined
          ? { retryAfterSeconds: info.aiChat.retryAfterSeconds }
          : {}),
      },
    };
  }

  // circuit-open: an open per-model breaker short-circuited the upstream call.
  // Map into the legacy envelope as upstream-unavailable 503 (retryable) so the
  // frontend's existing upstream-unavailable handling applies unchanged.
  if (info.category === "circuit-open") {
    return {
      error: {
        code: "UPSTREAM_UNAVAILABLE",
        message: info.message,
        retryable: true,
        requestId,
        retryCount: 0,
        errorClass: "UPSTREAM_UNAVAILABLE",
      },
    };
  }

  // Any other category reaching the ai-chat sender is an ai-chat internal
  // misuse (a non-AiChatRouteError was thrown). Collapse to a generic
  // upstream-unavailable 503 so the body shape stays valid for the frontend.
  return {
    error: {
      code: "UPSTREAM_UNAVAILABLE",
      message: info.message,
      retryable: false,
      requestId,
      retryCount: 0,
      errorClass: "UPSTREAM_UNAVAILABLE",
    },
  };
}

/**
 * Send a route error response. Classifies the error once across the six
 * categories, logs it at the original severity, resets the content-type to
 * `application/json; charset=utf-8` (so a prior `text/event-stream` from a
 * streaming path does not cause an invalid-payload-type error), and sends the
 * body produced by the format builder matching `format`. Returns the reply.
 */
export function sendRouteError(
  reply: FastifyReply,
  error: unknown,
  log: FastifyReply["log"],
  format: ErrorFormat,
  requestId?: string,
): FastifyReply {
  // Ensure the content-type is reset to application/json so Fastify can
  // serialize the error object. If a streaming path already set
  // text/event-stream on the reply, sending a plain object would trigger
  // FST_ERR_REP_INVALID_PAYLOAD_TYPE.
  reply.type("application/json; charset=utf-8");

  const info = classifyError(error);
  logError(log, info, requestId);

  // Circuit-open path advertises the remaining breaker cooldown so a client
  // knows when the upstream may be probed again (RFC 7231 `Retry-After`).
  if (info.retryAfter !== undefined) {
    reply.header("Retry-After", String(info.retryAfter));
  }

  const builder = format === "gateway"
    ? formatGatewayError
    : format === "anthropic"
      ? formatAnthropicError
      : format === "ai-chat"
        ? formatAiChatError
        : formatOpenAiError;

  // The ai-chat builder emits `requestId` inside the legacy error body (the
  // frontend reads it); the other builders only use `requestId` for logging.
  const body = format === "ai-chat"
    ? formatAiChatError(info, requestId)
    : builder(info);

  return reply.code(info.statusCode).send(body);
}
