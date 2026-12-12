import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { Buffer } from "node:buffer";

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppConfig, GatewayModelConfig } from "../config.js";
import {
  ChatCompletionsClient,
  UpstreamHttpError,
  type ChatCompletionsTransport,
  type PerRequestOptions,
} from "../upstream/chat-completions-client.js";
import { AiChatRouteError, UpstreamCircuitOpenError } from "../errors.js";
import type { ChatCompletionRequest, ChatContentPart } from "../contracts.js";
import { insertAiChatAuditEvent } from "../db/ai-chat-audit-repository.js";
import { createIpRateLimiter } from "../rate-limit.js";
import { formatSseEvent, nowMillis, setSseHeaders } from "../shared.js";
import {
  ensureWorkspaceModelAllowed,
  filterActiveModels,
  findConfiguredModel,
  ensureModelRuntimeReady as ensureModelRuntimeReadyShared,
  resolveWorkspaceModelAlias,
} from "./model-resolution.js";
import { sendRouteError } from "./error-senders.js";
import { recordRequestUsage } from "../workspace/usage.js";
import type { WorkspaceModelConfig } from "../workspace/entity.js";
import type { WorkspaceStorage } from "../workspace/storage.js";
import { runInTransaction } from "../db/transactions.js";

import {
  archiveAiChatSession,
  clearAiChatMessages,
  deleteAiChatSession,
  getAiChatSessionById,
  insertAiChatSession,
  insertAiChatMessage,
  listAiChatMessagesBySession,
  listAiChatSessionsByUser,
  renameAiChatSession,
  touchAiChatSession,
  updateAiChatSessionModel,
  type AiChatMessageCursor,
  type AiChatSessionArchiveScope,
  type AiChatSessionCursor,
} from "../db/ai-chat-repository.js";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
/**
 * Max entries the `getClient` `clientCache` may hold before the oldest entry
 * is evicted. The cache is keyed on `baseUrl::apiKey` (admin-controlled), so in
 * practice the working set is small and stable; the cap is a backstop against
 * unbounded growth from many workspaces / model configs / rotated keys over
 * time. 128 comfortably exceeds any realistic distinct-endpoint count while
 * bounding worst-case memory (each entry holds one `ChatCompletionsClient`).
 */
const CLIENT_CACHE_MAX_ENTRIES = 128;
const AI_CHAT_MAX_RETRIES = 2;
const STREAM_HEARTBEAT_INTERVAL_CHARS = 1;
const LEGACY_QUICK_VALIDATION_MESSAGES_PATH = "/api/ai-chat/quick-validation/messages";
const AUTO_TITLE_MAX_LENGTH = 60;
const SESSION_TITLE_MIN_LENGTH = 1;
const SESSION_TITLE_MAX_LENGTH = 120;

/**
 * Multimodal image-attachment limits. Bounded to fit the default 1 MiB
 * `max_body_size_kb` body limit: a single image ≤ ~700 KB base64 leaves room
 * for the JSON envelope, prompt, and metadata without exceeding the limit (so
 * oversize payloads are rejected here as a typed `VALIDATION_ERROR` rather than
 * leaking through as a generic Fastify 413). The default body limit is left
 * untouched so no other route is affected.
 */
const ALLOWED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
] as const;
const MAX_ATTACHMENTS_PER_MESSAGE = 1;
// ~700 KiB base64 (the data URL prefix is tiny and accounted for by the slack).
const MAX_IMAGE_DATA_URL_BYTES = 700 * 1024;

/**
 * Versioned envelope stored in `ai_chat_messages.content` for a user message
 * that carries image attachments. Text-only messages store raw text (no
 * envelope), so the column stays backwards-compatible. `v` lets the read path
 * evolve the shape later without ambiguity.
 */
const CONTENT_ENVELOPE_VERSION = 1;

const LOCALIZED_MESSAGES = {
  RATE_LIMITED: "Rate limit exceeded. Please wait and retry shortly.",
  UPSTREAM_TIMEOUT: "The model took too long to respond. Please try again.",
  UPSTREAM_UNAVAILABLE: "The model is currently unavailable. Please retry.",
  UPSTREAM_INVALID_RESPONSE: "The model returned an invalid response. Please try again or contact support.",
  VALIDATION_ERROR: "The request could not be processed. Please check your input.",
  UNAUTHORIZED: "Authentication is required to use Web AI Chat.",
  FORBIDDEN: "You do not have access to this chat session.",
} as const;

const sendMessageBodySchema = z.object({
  sessionId: z.string().uuid().optional(),
  prompt: z.string().trim().min(1),
  stream: z.boolean().default(true),
  clientMessageId: z.string().uuid(),
  model: z.string().trim().min(1).optional(),
  context: z.object({
    locale: z.string().optional(),
    timezone: z.string().optional(),
  }).optional(),
  attachments: z
    .array(
      z.object({
        id: z.string().trim().min(1),
        type: z.enum(ALLOWED_IMAGE_MIME_TYPES),
        // A base64 data URL (`data:<type>;base64,...`). Size is validated in
        // the route-level check so the rejection carries a typed
        // `VALIDATION_ERROR` instead of a generic zod parse message.
        dataUrl: z.string().trim().min(1),
      }),
    )
    .max(MAX_ATTACHMENTS_PER_MESSAGE)
    .optional(),
}).superRefine((value, ctx) => {
  if (!value.attachments || value.attachments.length === 0) {
    return;
  }
  value.attachments.forEach((attachment, index) => {
    const expectedPrefix = `data:${attachment.type};base64,`;
    if (!attachment.dataUrl.startsWith(expectedPrefix)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Attachment ${index} must be a base64 data URL starting with \`${expectedPrefix}\`.`,
        path: ["attachments", index, "dataUrl"],
      });
      return;
    }
    const base64Body = attachment.dataUrl.slice(expectedPrefix.length);
    if (base64Body.length === 0 || !/^[A-Za-z0-9+/=\r\n]+$/.test(base64Body)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Attachment ${index} contains an invalid base64 payload.`,
        path: ["attachments", index, "dataUrl"],
      });
      return;
    }
    if (attachment.dataUrl.length > MAX_IMAGE_DATA_URL_BYTES) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Attachment ${index} exceeds the ${Math.round(MAX_IMAGE_DATA_URL_BYTES / 1024)} KB image limit.`,
        path: ["attachments", index, "dataUrl"],
      });
    }
  });
});

const paginationQuerySchema = z.object({
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

/**
 * Query schema for the session list. Extends pagination with the archive-filter
 * scope: `false` (default, active only — backward-compatible), `true` (archived
 * only), or `all` (both). An invalid value yields a 400 `VALIDATION_ERROR`.
 */
const sessionListQuerySchema = paginationQuerySchema.extend({
  archived: z.enum(["true", "false", "all"]).default("false"),
});

/**
 * Body schema for PATCH /api/ai-chat/sessions/:sessionId. Accepts an optional
 * `title` (rename) and an optional `archived` (archive state). At least one
 * field is required — a no-op body is a 400 `VALIDATION_ERROR` (it would touch
 * `updated_at` and write an audit event for nothing). When both are present,
 * both are applied atomically and both a `rename` and an `archive`/`unarchive`
 * audit event are recorded.
 */
const updateSessionBodySchema = z
  .object({
    title: z.string().trim().min(SESSION_TITLE_MIN_LENGTH).max(SESSION_TITLE_MAX_LENGTH).optional(),
    archived: z.boolean().optional(),
  })
  .refine((value) => value.title !== undefined || value.archived !== undefined, {
    message: "At least one of `title` or `archived` must be provided.",
  });

interface UpstreamCallResult {
  statusCode: number;
  body: string;
  headers: Record<string, unknown>;
  retryCount: number;
  errorClass: string | null;
}

interface AiChatAuditPayload {
  actor: string;
  action: "send" | "rename" | "archive" | "unarchive" | "delete" | "clear";
  requestId: string;
  sessionId: string;
  outcome: string;
  retryCount: number;
  errorClass: string | null;
  latencyMs?: number;
  streamInterrupted?: boolean;
}

interface UpstreamStreamResult {
  requestId: string;
  deltas: string[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
  error?: AiChatRouteError;
}

interface AiChatRoutesOptions {
  config: AppConfig;
  client?: ChatCompletionsTransport;
  fetchFn?: typeof fetch;
  storage?: WorkspaceStorage;
}

function extractUserId(request: FastifyRequest): string | null {
  const raw = request.headers["x-user-id"];
  if (typeof raw === "string" && raw.trim().length > 0) {
    return raw.trim();
  }
  if (Array.isArray(raw) && typeof raw[0] === "string" && raw[0].trim().length > 0) {
    return raw[0].trim();
  }
  return null;
}

function createRequestId(): string {
  return `req_${randomUUID()}`;
}

function encodeCursor(value: AiChatSessionCursor | AiChatMessageCursor): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeSessionCursor(raw?: string): AiChatSessionCursor | undefined {
  if (!raw) {
    return undefined;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new AiChatRouteError(400, "VALIDATION_ERROR", "Invalid session cursor.");
  }
  if (typeof parsed.updatedAt !== "number" || typeof parsed.id !== "string") {
    throw new AiChatRouteError(400, "VALIDATION_ERROR", "Invalid session cursor.");
  }
  return { updatedAt: parsed.updatedAt, id: parsed.id };
}

function decodeMessageCursor(raw?: string): AiChatMessageCursor | undefined {
  if (!raw) {
    return undefined;
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new AiChatRouteError(400, "VALIDATION_ERROR", "Invalid message cursor.");
  }
  if (typeof parsed.createdAt !== "number" || typeof parsed.id !== "string") {
    throw new AiChatRouteError(400, "VALIDATION_ERROR", "Invalid message cursor.");
  }
  return { createdAt: parsed.createdAt, id: parsed.id };
}

function isTransientUpstreamStatus(statusCode: number): boolean {
  return statusCode === 408
    || statusCode === 429
    || statusCode === 500
    || statusCode === 502
    || statusCode === 503
    || statusCode === 504;
}

function localizedMessage(code: string): string {
  return LOCALIZED_MESSAGES[code as keyof typeof LOCALIZED_MESSAGES] ?? "An error occurred while processing the request.";
}

function parseUpstreamError(statusCode: number, payload: string): AiChatRouteError {
  let code = "UPSTREAM_UNAVAILABLE";
  let message = localizedMessage("UPSTREAM_UNAVAILABLE");
  let retryable = isTransientUpstreamStatus(statusCode);

  if (statusCode === 401) {
    return new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED"));
  }
  if (statusCode === 403) {
    return new AiChatRouteError(403, "FORBIDDEN", localizedMessage("FORBIDDEN"));
  }
  if (statusCode === 429) {
    return new AiChatRouteError(429, "RATE_LIMITED", localizedMessage("RATE_LIMITED"), true);
  }
  if (statusCode === 400 || statusCode === 422) {
    code = "VALIDATION_ERROR";
    message = localizedMessage("VALIDATION_ERROR");
    retryable = false;
  } else if (statusCode === 408) {
    code = "UPSTREAM_TIMEOUT";
    message = localizedMessage("UPSTREAM_TIMEOUT");
  }

  if (payload.length > 0) {
    try {
      const body = JSON.parse(payload) as Record<string, unknown>;
      const errorObj = body.error as Record<string, unknown> | undefined;
      if (errorObj && typeof errorObj.message === "string") {
        message = errorObj.message;
      } else if (typeof body.error === "string") {
        message = body.error;
      }
    } catch {
      // Keep generic message when upstream body is not valid JSON.
    }
  }

  return new AiChatRouteError(statusCode, code, message, { retryable, errorClass: code });
}

function classifyNetworkFailure(error: unknown): { statusCode: number; code: string; message: string } {
  if (error instanceof Error && error.name === "AbortError") {
    return {
      statusCode: 408,
      code: "UPSTREAM_TIMEOUT",
      message: localizedMessage("UPSTREAM_TIMEOUT"),
    };
  }
  return {
    statusCode: 503,
    code: "UPSTREAM_UNAVAILABLE",
    message: localizedMessage("UPSTREAM_UNAVAILABLE"),
  };
}

function parseStreamUsage(payload: Record<string, unknown>): UpstreamStreamResult["usage"] | undefined {
  const usage = payload.usage as Record<string, unknown> | undefined;
  if (!usage) {
    return undefined;
  }

  const prompt = typeof usage.prompt_tokens === "number" ? usage.prompt_tokens : undefined;
  const completion = typeof usage.completion_tokens === "number" ? usage.completion_tokens : undefined;
  const total = typeof usage.total_tokens === "number" ? usage.total_tokens : undefined;
  if (prompt === undefined || completion === undefined || total === undefined) {
    return undefined;
  }

  return {
    inputTokens: prompt,
    outputTokens: completion,
    totalTokens: total,
  };
}

function parseUpstreamStreamPayload(payload: string): UpstreamStreamResult {
  const deltas: string[] = [];
  let usage: UpstreamStreamResult["usage"];
  let requestId = createRequestId();

  const frames = payload.split("\n\n");
  for (const frame of frames) {
    if (frame.trim().length === 0) {
      continue;
    }
    const data = frame
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");

    if (!data || data === "[DONE]") {
      continue;
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(data) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (typeof parsed.id === "string" && parsed.id.length > 0) {
      requestId = parsed.id;
    }

    if (parsed.error && typeof parsed.error === "object") {
      const err = parsed.error as Record<string, unknown>;
      const message = typeof err.message === "string" ? err.message : "Streaming upstream request failed.";
      const code = typeof err.code === "string" ? err.code : "UPSTREAM_UNAVAILABLE";
      return {
        requestId,
        deltas,
        ...(usage ? { usage } : {}),
        error: new AiChatRouteError(502, code, message, true),
      };
    }

    const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
    const first = choices[0] as Record<string, unknown> | undefined;
    const delta = first?.delta as Record<string, unknown> | undefined;
    if (delta && typeof delta.content === "string" && delta.content.length > 0) {
      deltas.push(delta.content);
    }

    usage = parseStreamUsage(parsed) ?? usage;
  }

  return {
    requestId,
    deltas,
    ...(usage ? { usage } : {}),
  };
}

/**
 * Resolve the routable model for a message request, per the precedence:
 * - For an existing session: the session's stored `model` wins (and is updated
 *   if the client sends a differing `model`).
 * - For a new session: the client-supplied `model`, else `config.defaultModel`,
 *   else the first active model.
 *
 * The resolved model must be an active configured model, else `VALIDATION_ERROR`.
 * The `clientModel`/`sessionModel` may be `null` (new session, no client model;
 * or a pre-existing session with NULL stored model).
 */
function resolveModel(
  config: AppConfig,
  sessionModel: string | null,
  clientModel: string | undefined,
  workspaceModelConfig?: WorkspaceModelConfig,
): { model: GatewayModelConfig; stampedModel: string } {
  if (config.models.length === 0) {
    throw new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", "No chat model is configured.");
  }

  // A model is routable unless it is explicitly inactive. (The production
  // loader defaults to "active"; unnormalized configs/tests may omit the field,
  // so we exclude only explicit "inactive" rather than require "active".)
  const activeModels = filterActiveModels(config);
  if (activeModels.length === 0) {
    throw new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", "No chat model is configured.");
  }

  // Existing session: the stored model is authoritative, BUT if the client sends
  // a differing model, switch to it (mid-session switch). New session: prefer
  // the client-supplied model, then the default, else first active.
  const candidate = (sessionModel !== null && clientModel !== undefined && clientModel !== sessionModel)
    ? clientModel
    : (sessionModel ?? clientModel ?? config.defaultModel ?? activeModels[0]!.name);

  // Delegate the name→model lookup to the shared `findConfiguredModel`, then
  // reject a matched-but-INACTIVE model as unroutable — preserving the legacy
  // `activeModels.find(...)` active-set semantics (a matched inactive model MUST
  // NOT be routed to). `findConfiguredModel` searches `config.models` (the
  // unfiltered set); the active gate here is what keeps the lookup routable.
  const effectiveModel = resolveWorkspaceModelAlias(candidate, workspaceModelConfig);
  ensureWorkspaceModelAllowed(
    effectiveModel,
    workspaceModelConfig,
    (message) => new AiChatRouteError(403, "FORBIDDEN", message),
  );

  const matched = findConfiguredModel(config, effectiveModel);
  if (!matched || matched.status === "inactive") {
    throw new AiChatRouteError(
      400,
      "VALIDATION_ERROR",
      `Model \`${effectiveModel}\` is not available.`,
    );
  }
  return { model: matched, stampedModel: matched.name };
}

/**
 * Derive a human-readable session title from the first user prompt: the first
 * `AUTO_TITLE_MAX_LENGTH` characters, trimmed; truncated with a trailing `…`
 * when the prompt exceeds the limit. Newlines collapse to spaces so the title
 * renders on one line.
 */
function deriveSessionTitle(prompt: string): string {
  const collapsed = prompt.replace(/\s+/g, " ").trim();
  if (collapsed.length <= AUTO_TITLE_MAX_LENGTH) {
    return collapsed;
  }
  return `${collapsed.slice(0, AUTO_TITLE_MAX_LENGTH)}…`;
}

/** A validated image attachment carried in a chat message request. */
interface AiChatAttachment {
  id: string;
  type: (typeof ALLOWED_IMAGE_MIME_TYPES)[number];
  dataUrl: string;
}

/**
 * Build the upstream `content` for the user message. With no attachments the
 * content is a plain string (unchanged text-only behavior). With attachments it
 * is an OpenAI chat content-parts array: one text part followed by one
 * `image_url` part per attachment. The upstream `ChatCompletionsClient` passes
 * content parts through to the OpenAI SDK unchanged.
 *
 * The route stays stateless: only this single message is sent upstream. Prior
 * turns (including any persisted images) are never reconstructed into the
 * `messages` array.
 */
function buildUserContent(
  prompt: string,
  attachments: AiChatAttachment[] | undefined,
): string | ChatContentPart[] {
  if (!attachments || attachments.length === 0) {
    return prompt;
  }
  const parts: ChatContentPart[] = [{ type: "text", text: prompt }];
  for (const attachment of attachments) {
    parts.push({ type: "image_url", image_url: { url: attachment.dataUrl } });
  }
  return parts;
}

/** Shape of the versioned envelope persisted for multimodal user messages. */
interface MultimodalContentEnvelope {
  v: typeof CONTENT_ENVELOPE_VERSION;
  text: string;
  images: Array<{ id: string; type: string; dataUrl: string }>;
}

/**
 * Serialize a user message for the `content` TEXT column. Text-only messages
 * store raw text (backwards-compatible). Multimodal messages store a versioned
 * JSON envelope so the read path can restore the text and each image.
 */
function encodeMessageContent(
  prompt: string,
  attachments: AiChatAttachment[] | undefined,
): string {
  if (!attachments || attachments.length === 0) {
    return prompt;
  }
  const envelope: MultimodalContentEnvelope = {
    v: CONTENT_ENVELOPE_VERSION,
    text: prompt,
    images: attachments.map((attachment) => ({
      id: attachment.id,
      type: attachment.type,
      dataUrl: attachment.dataUrl,
    })),
  };
  return JSON.stringify(envelope);
}

/**
 * Detect and decode a versioned multimodal envelope from a stored `content`
 * value. Returns `{ text, attachments }` for an envelope, or `{ text: content,
 * attachments: [] }` for a plain-text (or unparseable) value, so old rows and
 * future text-only writes restore harmlessly.
 */
function decodeMessageContent(content: string): { text: string; attachments: AiChatAttachment[] } {
  if (!content.startsWith("{")) {
    return { text: content, attachments: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
  } catch {
    return { text: content, attachments: [] };
  }
  if (
    !parsed
    || typeof parsed !== "object"
    || (parsed as MultimodalContentEnvelope).v !== CONTENT_ENVELOPE_VERSION
    || typeof (parsed as MultimodalContentEnvelope).text !== "string"
    || !Array.isArray((parsed as MultimodalContentEnvelope).images)
  ) {
    return { text: content, attachments: [] };
  }
  const envelope = parsed as MultimodalContentEnvelope;
  return {
    text: envelope.text,
    attachments: envelope.images.map((image) => ({
      id: image.id,
      // Re-coerce to the literal union; invalid types were already rejected at
      // write time. A non-image type here would only come from manual DB edits.
      type: image.type as AiChatAttachment["type"],
      dataUrl: image.dataUrl,
    })),
  };
}

/**
 * Perform the upstream chat-completions call, delegating retry to the SDK
 * `maxRetries` budget plus the client's circuit breaker (Decision 4). Replaces
 * the retired hand-rolled `callChatCompletionsWithRetry` loop.
 *
 * `retryCount` is NOT observable on the thrown SDK error anywhere in the
 * transport stack (`APIError` has no retry-count field; the error mapper drops
 * it; `UpstreamHttpError` carries only statusCode/statusText/body). So it is
 * derived deterministically: the SDK retries transient HTTP statuses
 * (408/409/429/>=500) and connection errors; a terminal failure reaching this
 * catch means the SDK exhausted that budget, so a transient terminal failure
 * carries `retryCount = AI_CHAT_MAX_RETRIES`, and a non-retried failure
 * (non-transient 4xx) carries `retryCount = 0`. Circuit-open short-circuits
 * BEFORE any SDK call, so it carries `retryCount = 0`.
 *
 * HTTP-error failures are RETURNED (statusCode >= 400) so the route's existing
 * `parseUpstreamError` / stream-payload handling builds the terminal envelope;
 * network-connection failures are THROWN as `AiChatRouteError` (preserving the
 * legacy `classifyNetworkFailure` taxonomy: APIConnectionError -> 503
 * UPSTREAM_UNAVAILABLE).
 */
async function performUpstreamCall(
  payload: Record<string, unknown>,
  model: GatewayModelConfig,
  client: ChatCompletionsTransport,
  requestTimeoutMs: number,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<UpstreamCallResult> {
  const upstreamRequest = {
    model: model.upstreamModel,
    messages: payload.messages as ChatCompletionRequest["messages"],
    ...(payload.stream !== undefined ? { stream: payload.stream as boolean } : {}),
  } as ChatCompletionRequest;
  const isStream = payload.stream === true;

  // Disconnect detection: abort the upstream fetch ONLY on a genuine mid-flight
  // client disconnect, never on the spurious early `'close'`.
  //
  // In Fastify, `request.raw`'s `'close'` event fires as part of normal request
  // lifecycle — once the request body is fully consumed, BEFORE the upstream
  // stream is established. Registering the listener eagerly (before the `await`
  // below) forwards that spurious early `'close'`, aborting the controller
  // before the OpenAI SDK even makes its upstream call. The SDK then sees
  // `signal.aborted === true` at call time and throws `APIUserAbortError`
  // (mapped to a 502 → `UPSTREAM_UNAVAILABLE`) on EVERY request — the COM-434
  // defect that previously broke the direct-model routes (see
  // `createUpstreamDisconnectController` in `request-pipeline.ts` and the
  // `e2e-streaming-regression` suite).
  //
  // Fix: defer `arm()` until AFTER the SDK call resolves (the upstream
  // fetch/stream is established). A close that fired before that point is a
  // normal body-consumed close and must NOT abort; only a close that fires
  // while we are genuinely mid-flight aborts. Over real HTTP (`app.listen`),
  // `request.raw` has already emitted its single `'close'` event when the
  // request body was consumed, so a mid-stream client disconnect emits `'close'`
  // on `reply.raw` (with `reply.raw.writableEnded === false`).
  let armed = false;
  const disconnectController = new AbortController();
  const armDisconnect = (): void => {
    if (armed) {
      return;
    }
    armed = true;
    request.raw.once("close", () => disconnectController.abort());
    reply.raw.once("close", () => {
      if (!reply.raw.writableEnded) {
        disconnectController.abort();
      }
    });
  };

  // Per-call options: the gateway timeout always applies; the surface-owned
  // retry budget is AI_CHAT_MAX_RETRIES (NOT ctx.config.maxRetries — baseConfig
  // sets maxRetries: 0 and the existing tests assert 3 attempts / retryCount 2,
  // so the per-call override preserves the budget). The disconnect signal is
  // forwarded so a buffered ai-chat call can abort the upstream fetch on a
  // genuine mid-flight client disconnect (armed after the SDK call resolves).
  const perCallOptions: PerRequestOptions = {
    timeoutMs: requestTimeoutMs,
    maxRetries: AI_CHAT_MAX_RETRIES,
    signal: disconnectController.signal,
  };

  try {
    if (isStream) {
      const stream = await client.createCompletionStream(upstreamRequest, undefined, perCallOptions);
      // Arm only after the upstream stream is established — a `'close'` fired
      // during the `await` above is the normal body-consumed close, not a
      // disconnect, and must not abort the now-live upstream fetch.
      armDisconnect();
      const body = await drainSseStream(stream);
      return { statusCode: 200, body, headers: {}, retryCount: 0, errorClass: null };
    }
    const response = await client.createCompletion(upstreamRequest, undefined, perCallOptions);
    // Non-stream: the response already resolved, so arming is a harmless no-op
    // (a later close aborts an already-settled call). Kept for symmetry and so a
    // future lazy/non-buffered non-stream path is covered.
    armDisconnect();
    return { statusCode: 200, body: JSON.stringify(response), headers: {}, retryCount: 0, errorClass: null };
  } catch (error) {
    // Circuit-open: the per-model breaker short-circuited BEFORE any SDK call
    // (no retry budget consumed). Map into the legacy envelope as
    // upstream-unavailable 503, routed through the unified sender.
    if (error instanceof UpstreamCircuitOpenError) {
      throw new AiChatRouteError(503, "UPSTREAM_UNAVAILABLE", error.message, {
        retryable: true,
        retryCount: 0,
        errorClass: "UPSTREAM_UNAVAILABLE",
      });
    }

    // The SDK surfaces non-2xx upstream responses AND mapped connection/timeout
    // failures as `UpstreamHttpError` (carrying statusCode/body/statusText). A
    // genuine connection failure carries statusText "APIConnectionError" — route
    // it through `classifyNetworkFailure` so it surfaces as 503
    // UPSTREAM_UNAVAILABLE (preserving the legacy taxonomy), thrown as an
    // AiChatRouteError like the retired loop did.
    if (error instanceof UpstreamHttpError) {
      const isConnectionFailure = error.statusText === "APIConnectionError"
        || error.statusText === "APIConnectionTimeoutError";
      // The SDK exhausted its retries on a transient failure (transient HTTP
      // status or a connection error, which surfaces as a transient 502). A
      // terminal transient failure therefore carries retryCount = AI_CHAT_MAX_RETRIES;
      // a non-retried non-transient 4xx carries 0.
      const retryCount = isTransientUpstreamStatus(error.statusCode) ? AI_CHAT_MAX_RETRIES : 0;

      if (isConnectionFailure) {
        const classified = classifyNetworkFailure(new Error(error.body || error.statusText));
        throw new AiChatRouteError(classified.statusCode, classified.code, classified.message, {
          retryable: true,
          retryCount,
          errorClass: classified.code,
        });
      }

      // HTTP error: return the status/body so the route's existing
      // `parseUpstreamError` handling builds the terminal envelope (the same
      // path the retired loop's return fed).
      return {
        statusCode: error.statusCode,
        body: error.body,
        headers: {},
        retryCount,
        errorClass: parseUpstreamError(error.statusCode, error.body).errorClass,
      };
    }

    // A plain Error (not mapped by the transport) is an unexpected connection
    // failure — classify it and throw, preserving the legacy taxonomy.
    const classified = classifyNetworkFailure(error);
    throw new AiChatRouteError(classified.statusCode, classified.code, classified.message, {
      retryable: true,
      retryCount: AI_CHAT_MAX_RETRIES,
      errorClass: classified.code,
    });
  }
}

/**
 * Drain a `ReadableStream<Uint8Array>` of SSE frames (as emitted by
 * `ChatCompletionsClient.createCompletionStream`) into a single string, so the
 * route can feed it to the existing buffered `parseUpstreamStreamPayload`.
 */
async function drainSseStream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let body = "";
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  return body;
}

async function ensureOwnedSession(sessionId: string, userId: string): Promise<Awaited<ReturnType<typeof getAiChatSessionById>> & object> {
  const session = await getAiChatSessionById(sessionId);
  if (!session) {
    throw new AiChatRouteError(404, "VALIDATION_ERROR", `Session \`${sessionId}\` not found.`);
  }
  if (session.user_id !== userId) {
    throw new AiChatRouteError(403, "FORBIDDEN", localizedMessage("FORBIDDEN"));
  }
  return session;
}

/**
 * Build the SSE `error` event payload for the streaming terminal-error path.
 * Byte-identical to the legacy `toErrorPayload` mapping (the JSON HTTP-error
 * body's inner `error` object minus `retryAfterSeconds`, which the SSE event
 * never carried). The unified `sendRouteError` is for the JSON HTTP-error path
 * only; this keeps the stream `error` event payload unchanged.
 */
function toSseErrorPayload(error: AiChatRouteError, requestId: string): Record<string, unknown> {
  return {
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    requestId,
    retryCount: error.retryCount,
    errorClass: error.errorClass,
  };
}

async function writeAuditEvent(request: FastifyRequest, audit: AiChatAuditPayload): Promise<void> {
  const timestamp = nowMillis();
  await insertAiChatAuditEvent({
    id: randomUUID(),
    actor: audit.actor,
    action: audit.action,
    request_id: audit.requestId,
    session_id: audit.sessionId,
    outcome: audit.outcome,
    timestamp,
    retry_count: audit.retryCount,
    error_class: audit.errorClass,
    prompt_redacted: 1,
    response_redacted: 1,
  });

  request.log.info(
    {
      event: "ai_chat_audit",
      actor: audit.actor,
      action: audit.action,
      requestId: audit.requestId,
      sessionId: audit.sessionId,
      outcome: audit.outcome,
      timestamp,
      retryCount: audit.retryCount,
      errorClass: audit.errorClass,
      latencyMs: audit.latencyMs ?? null,
      streamInterrupted: audit.streamInterrupted ?? false,
      promptRedacted: true,
      responseRedacted: true,
    },
    "Web AI Chat audit event.",
  );
}

function ensureModelRuntimeReady(
  model: GatewayModelConfig,
): asserts model is GatewayModelConfig & { apiKey: string } {
  ensureModelRuntimeReadyShared(
    model,
    (message) => new AiChatRouteError(500, "UPSTREAM_UNAVAILABLE", message),
  );
}

/**
 * Get-or-insert a value into a bounded `Map` cache. On a cache hit the cached
 * value is returned as-is (FIFO, not LRU — see the comment on
 * `CLIENT_CACHE_MAX_ENTRIES` for why re-ordering on access isn't worth it here).
 * On a miss the value is inserted; if the cache is already at `maxEntries` the
 * oldest entry (first in `Map` insertion order) is evicted first so the size
 * never exceeds the cap. Eviction is O(1): `Map.keys().next()` is the oldest key
 * and `Map` iterates in insertion order, so no scan of the map is needed.
 *
 * Exported so the cap + eviction is unit-testable without spinning up the full
 * route / a real `ChatCompletionsClient` (the closure-bound `getClient` below is
 * hard to reach directly).
 */
export function upsertBoundedClientCache<V>(
  cache: Map<string, V>,
  key: string,
  create: () => V,
  maxEntries: number,
): V {
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  const value = create();
  if (cache.size >= maxEntries) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
    }
  }
  cache.set(key, value);
  return value;
}

export const aiChatRoutes: FastifyPluginAsync<AiChatRoutesOptions> = async (app, options) => {
  const clientCache = new Map<string, ChatCompletionsTransport>();

  // Shared bounded rate limiter, scoped to the ai-chat plugin closure — a
  // distinct instance from the gateway per-token limiter (different key, budget,
  // and auth model; the two share the implementation, not the instance). Keyed on
  // the `x-user-id` session identity (NOT the auth-token hash). The `check()`
  // semantics match the legacy `enforceRateLimit` exactly (same window filter,
  // same Retry-After derivation); the `maxEntries` eviction is additive (only
  // triggers on overflow, so in-bounds traffic is unchanged).
  const rateLimiter = createIpRateLimiter({
    windowMs: RATE_LIMIT_WINDOW_MS,
    maxRequests: RATE_LIMIT_MAX_REQUESTS,
    maxEntries: options.config.rateLimitMapMaxEntries,
  });

  const getClient = (model: GatewayModelConfig): ChatCompletionsTransport => {
    ensureModelRuntimeReady(model);
    if (options.client) {
      return options.client;
    }
    const cacheKey = `${model.baseUrl}::${model.apiKey}`;
    return upsertBoundedClientCache(
      clientCache,
      cacheKey,
      () => {
        const clientOptions: {
          baseUrl: string;
          apiKey: string;
          fetchFn?: typeof fetch;
          maxRetries: number;
          circuitBreakerFailureThreshold: number;
          circuitBreakerCooldownMs: number;
          logger?: { debug: (...args: unknown[]) => void; info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void; error: (...args: unknown[]) => void };
        } = {
          baseUrl: model.baseUrl,
          apiKey: model.apiKey,
          maxRetries: 0,
          circuitBreakerFailureThreshold: options.config.circuitBreakerFailureThreshold,
          circuitBreakerCooldownMs: options.config.circuitBreakerCooldownMs,
          logger: app.log.child({ component: "upstream-client", upstreamBaseUrl: model.baseUrl }),
        };
        if (options.fetchFn) {
          clientOptions.fetchFn = options.fetchFn;
        }
        return new ChatCompletionsClient(clientOptions);
      },
      CLIENT_CACHE_MAX_ENTRIES,
    );
  };

  app.post("/api/ai-chat/messages", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      const error = new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED"));
      await writeAuditEvent(request, {
        actor: "anonymous",
        action: "send",
        requestId,
        sessionId: "unknown",
        outcome: "denied",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    const bodyResult = sendMessageBodySchema.safeParse(request.body);
    if (!bodyResult.success) {
      const error = new AiChatRouteError(400, "VALIDATION_ERROR", bodyResult.error.message);
      await writeAuditEvent(request, {
        actor: userId,
        action: "send",
        requestId,
        sessionId: "unknown",
        outcome: "failed",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    const { limited, retryAfterSeconds } = rateLimiter.check(userId, nowMillis());
    if (limited) {
      await writeAuditEvent(request, {
        actor: userId,
        action: "send",
        requestId,
        sessionId: bodyResult.data.sessionId ?? "unknown",
        outcome: "rate_limited",
        retryCount: 0,
        errorClass: "RATE_LIMITED",
      });
      // Route the 429 through the unified sender: the AiChatRouteError carries
      // retryAfterSeconds, and the "ai-chat" builder includes it ONLY when
      // present — so the 429 body stays byte-identical to the legacy inline
      // send (RATE_LIMITED + retryAfterSeconds), while non-429 bodies gain no
      // extra key.
      const rateLimitError = new AiChatRouteError(
        429,
        "RATE_LIMITED",
        localizedMessage("RATE_LIMITED"),
        {
          retryable: true,
          retryCount: 0,
          errorClass: "RATE_LIMITED",
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        },
      );
      return sendRouteError(reply, rateLimitError, request.log, "ai-chat", requestId);
    }

    const parsed = bodyResult.data;
    const sessionId = parsed.sessionId ?? randomUUID();
    const timestamp = nowMillis();
    const existingSession = await getAiChatSessionById(sessionId);
    if (existingSession && existingSession.user_id !== userId) {
      const error = new AiChatRouteError(403, "FORBIDDEN", localizedMessage("FORBIDDEN"));
      await writeAuditEvent(request, {
        actor: userId,
        action: "send",
        requestId,
        sessionId,
        outcome: "denied",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    let routedModel: ReturnType<typeof resolveModel>;
    try {
      routedModel = resolveModel(
        options.config,
        existingSession?.model ?? null,
        parsed.model,
        request.workspaceModelConfig,
      );
      ensureModelRuntimeReady(routedModel.model);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        await writeAuditEvent(request, {
          actor: userId,
          action: "send",
          requestId,
          sessionId,
          outcome: error.statusCode === 403 ? "denied" : "failed",
          retryCount: error.retryCount,
          errorClass: error.errorClass,
        });
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }

    // Capability gate for image input: runs immediately after model resolution
    // and BEFORE any session or user-message insert, so a rejected image leaves
    // no DB trace except a failed-outcome audit event — mirroring the existing
    // unroutable-model VALIDATION_ERROR. The modalities are read directly off
    // the resolved GatewayModelConfig (no extra DB lookup).
    const hasAttachments = parsed.attachments !== undefined && parsed.attachments.length > 0;
    if (hasAttachments && !(routedModel.model.inputModalities ?? ["text"]).includes("image")) {
      const error = new AiChatRouteError(
        400,
        "VALIDATION_ERROR",
        `Model \`${routedModel.stampedModel}\` does not support image input.`,
      );
      await writeAuditEvent(request, {
        actor: userId,
        action: "send",
        requestId,
        sessionId,
        outcome: "failed",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    if (!existingSession) {
      await insertAiChatSession({
        id: sessionId,
        user_id: userId,
        created_at: timestamp,
        updated_at: timestamp,
        model: routedModel.stampedModel,
        title: deriveSessionTitle(parsed.prompt),
        archived: 0,
        archived_at: null,
      });
    } else {
      await touchAiChatSession(sessionId, timestamp);
      if (existingSession.model !== routedModel.stampedModel) {
        await updateAiChatSessionModel(sessionId, routedModel.stampedModel);
      }
    }

    const userMessageId = randomUUID();
    await insertAiChatMessage({
      id: userMessageId,
      session_id: sessionId,
      user_id: userId,
      role: "user",
      content: encodeMessageContent(parsed.prompt, parsed.attachments),
      model: null,
      request_id: null,
      status: "done",
      input_tokens: null,
      output_tokens: null,
      total_tokens: null,
      client_message_id: parsed.clientMessageId,
      created_at: timestamp,
    });

    request.log.info(
      { event: "ai_chat_send", requestId, sessionId, userId, stream: parsed.stream },
      "Web AI Chat request accepted.",
    );

    ensureModelRuntimeReady(routedModel.model);

    if (!parsed.stream) {
      const requestStartedAt = nowMillis();
      let upstream;
      try {
        // Disconnect detection is deferred inside `performUpstreamCall` (armed
        // only after the upstream fetch resolves): a client disconnect while the
        // gateway buffers the response aborts the upstream fetch, but the
        // spurious early `'close'` from normal body consumption does not.
        upstream = await performUpstreamCall({
          stream: false,
          messages: [{ role: "user", content: buildUserContent(parsed.prompt, parsed.attachments) }],
        }, routedModel.model, getClient(routedModel.model), options.config.requestTimeoutMs, request, reply);
      } catch (error) {
        if (error instanceof AiChatRouteError) {
          await writeAuditEvent(request, {
            actor: userId,
            action: "send",
            requestId,
            sessionId,
            outcome: "failed",
            retryCount: error.retryCount,
            errorClass: error.errorClass,
            latencyMs: nowMillis() - requestStartedAt,
            streamInterrupted: false,
          });
          return sendRouteError(reply, error, request.log, "ai-chat", requestId);
        }
        throw error;
      }
      if (upstream.statusCode >= 400) {
        const upstreamError = parseUpstreamError(upstream.statusCode, upstream.body);
        const terminalError = new AiChatRouteError(
          upstreamError.statusCode,
          upstreamError.code,
          upstreamError.message,
          {
            retryable: upstreamError.retryable,
            retryCount: upstream.retryCount,
            errorClass: upstream.errorClass ?? upstreamError.errorClass,
          },
        );
        await insertAiChatMessage({
          id: randomUUID(),
          session_id: sessionId,
          user_id: userId,
          role: "assistant",
          content: "",
          model: routedModel.stampedModel,
          request_id: requestId,
          status: "failed",
          input_tokens: null,
          output_tokens: null,
          total_tokens: null,
          client_message_id: null,
          created_at: nowMillis(),
        });
        await touchAiChatSession(sessionId, nowMillis());
        request.log.warn(
          {
            event: "ai_chat_fail",
            requestId,
            sessionId,
            code: terminalError.code,
            retryCount: terminalError.retryCount,
            errorClass: terminalError.errorClass,
            latencyMs: nowMillis() - requestStartedAt,
            streamInterrupted: false,
          },
          "Web AI Chat non-stream request failed.",
        );
        await writeAuditEvent(request, {
          actor: userId,
          action: "send",
          requestId,
          sessionId,
          outcome: "failed",
          retryCount: terminalError.retryCount,
          errorClass: terminalError.errorClass,
          latencyMs: nowMillis() - requestStartedAt,
          streamInterrupted: false,
        });
        return sendRouteError(reply, terminalError, request.log, "ai-chat", requestId);
      }

      try {
        const upstreamBody = JSON.parse(upstream.body) as Record<string, unknown>;
        const choices = Array.isArray(upstreamBody.choices) ? upstreamBody.choices : [];
        const firstChoice = choices[0] as Record<string, unknown> | undefined;
        const messageObj = (firstChoice?.message as Record<string, unknown> | undefined) ?? {};
        const assistantContent = typeof messageObj.content === "string"
          ? messageObj.content
          : "";
        const usageObj = (upstreamBody.usage as Record<string, unknown> | undefined) ?? {};
        const inputTokens = typeof usageObj.prompt_tokens === "number" ? usageObj.prompt_tokens : null;
        const outputTokens = typeof usageObj.completion_tokens === "number" ? usageObj.completion_tokens : null;
        const totalTokens = typeof usageObj.total_tokens === "number" ? usageObj.total_tokens : null;
        const assistantRequestId = typeof upstreamBody.id === "string" ? upstreamBody.id : requestId;
        const assistantMessageId = randomUUID();

        if (request.workspace && options.storage) {
          request.usageRecorded = true;
          try {
            await recordRequestUsage(options.storage, request.workspace.id, routedModel.stampedModel, "/api/ai-chat/messages", {
              promptTokens: inputTokens ?? 0,
              completionTokens: outputTokens ?? 0,
              totalTokens: totalTokens ?? (inputTokens ?? 0) + (outputTokens ?? 0),
            });
          } catch (error) {
            request.log.warn({ requestId, workspaceId: request.workspace.id, error }, "Usage recording failed.");
          }
        }

        await insertAiChatMessage({
          id: assistantMessageId,
          session_id: sessionId,
          user_id: userId,
          role: "assistant",
          content: assistantContent,
          model: routedModel.stampedModel,
          request_id: assistantRequestId,
          status: "done",
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          total_tokens: totalTokens,
          client_message_id: null,
          created_at: nowMillis(),
        });
        await touchAiChatSession(sessionId, nowMillis());

        request.log.info(
          {
            event: "ai_chat_complete",
            requestId: assistantRequestId,
            sessionId,
            userId,
            retryCount: upstream.retryCount,
            latencyMs: nowMillis() - requestStartedAt,
            streamInterrupted: false,
          },
          "Web AI Chat non-stream request completed.",
        );
        await writeAuditEvent(request, {
          actor: userId,
          action: "send",
          requestId: assistantRequestId,
          sessionId,
          outcome: "completed",
          retryCount: upstream.retryCount,
          errorClass: null,
          latencyMs: nowMillis() - requestStartedAt,
          streamInterrupted: false,
        });

        return reply.code(200).send({
          sessionId,
          messageId: assistantMessageId,
          assistantMessage: {
            role: "assistant",
            content: assistantContent,
          },
          usage: {
            inputTokens,
            outputTokens,
            totalTokens,
          },
          model: routedModel.stampedModel,
          requestId: assistantRequestId,
        });
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }

        request.log.debug({ requestId, upstreamBody: upstream.body }, "Upstream returned non-JSON 200 body.");

        try {
          await insertAiChatMessage({
            id: randomUUID(),
            session_id: sessionId,
            user_id: userId,
            role: "assistant",
            content: "",
            model: routedModel.stampedModel,
            request_id: requestId,
            status: "failed",
            input_tokens: null,
            output_tokens: null,
            total_tokens: null,
            client_message_id: null,
            created_at: nowMillis(),
          });
          await touchAiChatSession(sessionId, nowMillis());
        } catch (persistenceError) {
          request.log.error(
            { requestId, sessionId, error: persistenceError },
            "Failed to persist failed assistant message after JSON.parse error.",
          );
        }

        request.log.warn(
          {
            event: "ai_chat_fail",
            requestId,
            sessionId,
            code: "UPSTREAM_INVALID_RESPONSE",
            retryCount: 0,
            errorClass: "UPSTREAM_INVALID_RESPONSE",
            latencyMs: nowMillis() - requestStartedAt,
            streamInterrupted: false,
          },
          "Web AI Chat non-stream request failed: upstream returned invalid JSON.",
        );

        await writeAuditEvent(request, {
          actor: userId,
          action: "send",
          requestId,
          sessionId,
          outcome: "failed",
          retryCount: 0,
          errorClass: "UPSTREAM_INVALID_RESPONSE",
          latencyMs: nowMillis() - requestStartedAt,
          streamInterrupted: false,
        });

        const parseError = new AiChatRouteError(
          502,
          "UPSTREAM_INVALID_RESPONSE",
          localizedMessage("UPSTREAM_INVALID_RESPONSE"),
          { retryable: false, retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE" },
        );
        return sendRouteError(reply, parseError, request.log, "ai-chat", requestId);
      }
    }

    const requestStartedAt = nowMillis();
    let upstream;
    try {
      // See the non-stream branch above: disconnect detection is deferred
      // inside `performUpstreamCall` so the normal body-consumed `'close'`
      // does not abort the upstream stream before it is established.
      upstream = await performUpstreamCall({
        stream: true,
        messages: [{ role: "user", content: buildUserContent(parsed.prompt, parsed.attachments) }],
      }, routedModel.model, getClient(routedModel.model), options.config.requestTimeoutMs, request, reply);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        upstream = {
          statusCode: error.statusCode,
          body: JSON.stringify({
            error: {
              message: error.message,
              code: error.code,
            },
          }),
          headers: {},
          retryCount: error.retryCount,
          errorClass: error.errorClass,
        };
      } else {
        throw error;
      }
    }

    let streamResult: UpstreamStreamResult;
    if (upstream.statusCode >= 400) {
      const parsedFailureStream = parseUpstreamStreamPayload(upstream.body);
      streamResult = {
        requestId: parsedFailureStream.requestId || requestId,
        deltas: parsedFailureStream.deltas,
        ...(parsedFailureStream.usage ? { usage: parsedFailureStream.usage } : {}),
        error: parsedFailureStream.error ?? new AiChatRouteError(
          upstream.statusCode,
          parseUpstreamError(upstream.statusCode, upstream.body).code,
          parseUpstreamError(upstream.statusCode, upstream.body).message,
          {
            retryable: parseUpstreamError(upstream.statusCode, upstream.body).retryable,
            retryCount: upstream.retryCount,
            errorClass: upstream.errorClass ?? parseUpstreamError(upstream.statusCode, upstream.body).errorClass,
          },
        ),
      };
    } else {
      streamResult = parseUpstreamStreamPayload(upstream.body);
    }

    if (!streamResult.error && request.workspace && options.storage) {
      request.usageRecorded = true;
      try {
        await recordRequestUsage(options.storage, request.workspace.id, routedModel.stampedModel, "/api/ai-chat/messages", {
          promptTokens: streamResult.usage?.inputTokens ?? 0,
          completionTokens: streamResult.usage?.outputTokens ?? 0,
          totalTokens: streamResult.usage?.totalTokens ?? 0,
        });
      } catch (error) {
        request.log.warn({ requestId, workspaceId: request.workspace.id, error }, "Usage recording failed.");
      }
    }

    const assistantMessageId = randomUUID();
    const terminalRequestId = streamResult.requestId || requestId;
    let assistantContent = "";
    for (const delta of streamResult.deltas) {
      assistantContent += delta;
    }

    if (streamResult.error) {
      await insertAiChatMessage({
        id: assistantMessageId,
        session_id: sessionId,
        user_id: userId,
        role: "assistant",
        content: assistantContent,
        model: routedModel.stampedModel,
        request_id: terminalRequestId,
        status: "failed",
        input_tokens: streamResult.usage?.inputTokens ?? null,
        output_tokens: streamResult.usage?.outputTokens ?? null,
        total_tokens: streamResult.usage?.totalTokens ?? null,
        client_message_id: null,
        created_at: nowMillis(),
      });
      await touchAiChatSession(sessionId, nowMillis());

      request.log.warn(
        {
          event: "ai_chat_fail",
          requestId: terminalRequestId,
          sessionId,
          code: streamResult.error.code,
          retryCount: streamResult.error.retryCount,
          errorClass: streamResult.error.errorClass,
          latencyMs: nowMillis() - requestStartedAt,
          streamInterrupted: streamResult.deltas.length > 0,
        },
        "Web AI Chat stream request failed.",
      );
      await writeAuditEvent(request, {
        actor: userId,
        action: "send",
        requestId: terminalRequestId,
        sessionId,
        outcome: "failed",
        retryCount: streamResult.error.retryCount,
        errorClass: streamResult.error.errorClass,
        latencyMs: nowMillis() - requestStartedAt,
        streamInterrupted: streamResult.deltas.length > 0,
      });

      setSseHeaders(reply.code(200))
        .header("cache-control", "no-cache, no-transform")
        .header("connection", "keep-alive");

      const frames: string[] = [];
      frames.push(formatSseEvent("started", {
        sessionId,
        messageId: assistantMessageId,
        model: routedModel.stampedModel,
        requestId: terminalRequestId,
      }));
      let charsSinceHeartbeat = 0;
      for (const delta of streamResult.deltas) {
        frames.push(formatSseEvent("heartbeat", { messageId: assistantMessageId, timestamp: nowMillis() }));
        frames.push(formatSseEvent("delta", { messageId: assistantMessageId, delta }));
        charsSinceHeartbeat += delta.length;
        if (charsSinceHeartbeat >= STREAM_HEARTBEAT_INTERVAL_CHARS) {
          charsSinceHeartbeat = 0;
        }
      }
      frames.push(formatSseEvent("error", toSseErrorPayload(streamResult.error, terminalRequestId)));
      return reply.send(Readable.from(frames));
    }

    await insertAiChatMessage({
      id: assistantMessageId,
      session_id: sessionId,
      user_id: userId,
      role: "assistant",
      content: assistantContent,
      model: routedModel.stampedModel,
      request_id: terminalRequestId,
      status: "done",
      input_tokens: streamResult.usage?.inputTokens ?? null,
      output_tokens: streamResult.usage?.outputTokens ?? null,
      total_tokens: streamResult.usage?.totalTokens ?? null,
      client_message_id: null,
      created_at: nowMillis(),
    });
    await touchAiChatSession(sessionId, nowMillis());

    request.log.info(
      {
        event: "ai_chat_complete",
        requestId: terminalRequestId,
        sessionId,
        userId,
        streamed: true,
        retryCount: upstream.retryCount,
        latencyMs: nowMillis() - requestStartedAt,
        streamInterrupted: false,
      },
      "Web AI Chat stream request completed.",
    );
    await writeAuditEvent(request, {
      actor: userId,
      action: "send",
      requestId: terminalRequestId,
      sessionId,
      outcome: "completed",
      retryCount: upstream.retryCount,
      errorClass: null,
      latencyMs: nowMillis() - requestStartedAt,
      streamInterrupted: false,
    });

    setSseHeaders(reply.code(200))
      .header("cache-control", "no-cache, no-transform")
      .header("connection", "keep-alive");

    const frames: string[] = [];
    frames.push(formatSseEvent("started", {
      sessionId,
      messageId: assistantMessageId,
      model: routedModel.stampedModel,
      requestId: terminalRequestId,
    }));
    for (const delta of streamResult.deltas) {
      frames.push(formatSseEvent("heartbeat", { messageId: assistantMessageId, timestamp: nowMillis() }));
      frames.push(formatSseEvent("delta", { messageId: assistantMessageId, delta }));
    }
    frames.push(formatSseEvent("completed", {
      sessionId,
      messageId: assistantMessageId,
      usage: streamResult.usage ?? null,
      requestId: terminalRequestId,
      retryCount: upstream.retryCount,
    }));
    return reply.send(Readable.from(frames));
  });

  app.post(LEGACY_QUICK_VALIDATION_MESSAGES_PATH, async (_request, reply) => {
    return reply.redirect("/api/ai-chat/messages", 308);
  });

  app.get("/api/ai-chat/sessions", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      return sendRouteError(reply, new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED")), request.log, "ai-chat", requestId);
    }

    const queryResult = sessionListQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", queryResult.error.message), request.log, "ai-chat", requestId);
    }

    const limit = queryResult.data.limit;
    let cursor: AiChatSessionCursor | undefined;
    try {
      cursor = decodeSessionCursor(queryResult.data.cursor);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }
    const archiveScope: AiChatSessionArchiveScope =
      queryResult.data.archived === "true" ? "archived"
        : queryResult.data.archived === "all" ? "all"
          : "active";
    const rows = await listAiChatSessionsByUser(userId, limit + 1, cursor, archiveScope);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore
      ? encodeCursor({
        updatedAt: page[page.length - 1]!.updated_at,
        id: page[page.length - 1]!.id,
      })
      : null;

    return reply.code(200).send({
      data: page.map((row) => ({
        sessionId: row.id,
        title: row.title,
        model: row.model,
        archived: row.archived === 1,
        archivedAt: row.archived_at,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      })),
      nextCursor,
    });
  });

  app.patch("/api/ai-chat/sessions/:sessionId", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      // Unauthenticated: record a denied audit event with an anonymous actor,
      // mirroring the send route's 401 convention, then reject. No session or
      // message state changes. The action reflects the caller's intent (archive
      // / unarchive when an `archived` field is present, else rename) inferred
      // from the raw body — full validation happens after auth, but the audit
      // records what the caller was trying to do.
      const body = request.body as Record<string, unknown> | null;
      const intendedAction: "archive" | "unarchive" | "rename" =
        body && typeof body.archived === "boolean"
          ? body.archived ? "archive" : "unarchive"
          : "rename";
      const error = new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED"));
      await writeAuditEvent(request, {
        actor: "anonymous",
        action: intendedAction,
        requestId,
        sessionId: "unknown",
        outcome: "denied",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    const params = request.params as { sessionId?: string };
    if (!params.sessionId) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", "Missing sessionId path parameter."), request.log, "ai-chat", requestId);
    }
    const sessionId = params.sessionId;

    // Parse the body before the ownership check so a denied audit event on
    // ownership failure records the action the caller actually intended
    // (`archive`/`unarchive` when `archived` is present, else `rename`) rather
    // than a hardcoded `rename`. A malformed body still fails 400 below before
    // ownership is considered.
    const bodyResult = updateSessionBodySchema.safeParse(request.body);
    const intendedAction: "archive" | "unarchive" | "rename" =
      bodyResult.success && bodyResult.data.archived !== undefined
        ? bodyResult.data.archived ? "archive" : "unarchive"
        : "rename";

    if (!bodyResult.success) {
      const error = new AiChatRouteError(400, "VALIDATION_ERROR", bodyResult.error.message);
      await writeAuditEvent(request, {
        actor: userId,
        action: intendedAction,
        requestId,
        sessionId,
        outcome: "failed",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    let ownedSession;
    try {
      ownedSession = await ensureOwnedSession(sessionId, userId);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        await writeAuditEvent(request, {
          actor: userId,
          action: intendedAction,
          requestId,
          sessionId,
          outcome: "denied",
          retryCount: 0,
          errorClass: error.errorClass,
        });
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }

    const updatedAt = Math.max(nowMillis(), ownedSession.updated_at + 1);
    const archivedFlag = bodyResult.data.archived;
    const titleValue = bodyResult.data.title;
    const archiveAction: "archive" | "unarchive" | null =
      archivedFlag === undefined ? null : archivedFlag ? "archive" : "unarchive";

    // Apply both fields atomically when both are present so a partial failure
    // leaves neither applied. Each mutation bumps `updated_at` to the same value
    // so the session reorders to the top exactly once.
    const applyBoth = titleValue !== undefined && archiveAction !== null;
    try {
      const mutate = async () => {
        if (titleValue !== undefined) {
          await renameAiChatSession(sessionId, titleValue, updatedAt);
        }
        if (archiveAction !== null) {
          await archiveAiChatSession(
            sessionId,
            archiveAction === "archive" ? 1 : 0,
            archiveAction === "archive" ? updatedAt : null,
            updatedAt,
          );
        }
      };
      if (applyBoth) {
        await runInTransaction(async () => {
          await mutate();
        });
      } else {
        await mutate();
      }
    } catch (error) {
      const wrapped = error instanceof AiChatRouteError
        ? error
        : new AiChatRouteError(500, "UPSTREAM_UNAVAILABLE", "Failed to update session.", { errorClass: "UPDATE_FAILED" });
      await writeAuditEvent(request, {
        actor: userId,
        action: archiveAction ?? "rename",
        requestId,
        sessionId,
        outcome: "failed",
        retryCount: 0,
        errorClass: wrapped.errorClass,
      });
      return sendRouteError(reply, wrapped, request.log, "ai-chat", requestId);
    }

    // Record an audit event per applied mutation. Archive+rename in one
    // request records both an `archive`/`unarchive` and a `rename` event.
    if (archiveAction !== null) {
      await writeAuditEvent(request, {
        actor: userId,
        action: archiveAction,
        requestId,
        sessionId,
        outcome: "completed",
        retryCount: 0,
        errorClass: null,
      });
    }
    if (titleValue !== undefined) {
      await writeAuditEvent(request, {
        actor: userId,
        action: "rename",
        requestId,
        sessionId,
        outcome: "completed",
        retryCount: 0,
        errorClass: null,
      });
    }

    // Re-read the session once to report the authoritative post-mutation state.
    const updated = await getAiChatSessionById(sessionId);
    return reply.code(200).send({
      sessionId,
      title: updated?.title ?? null,
      model: updated?.model ?? null,
      archived: updated?.archived === 1,
      archivedAt: updated?.archived_at ?? null,
      updatedAt,
    });
  });

  app.delete("/api/ai-chat/sessions/:sessionId", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      // Unauthenticated: record a denied audit event with an anonymous actor,
      // mirroring the send route's 401 convention, then reject. No state changes.
      const error = new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED"));
      await writeAuditEvent(request, {
        actor: "anonymous",
        action: "delete",
        requestId,
        sessionId: "unknown",
        outcome: "denied",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    const params = request.params as { sessionId?: string };
    if (!params.sessionId) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", "Missing sessionId path parameter."), request.log, "ai-chat", requestId);
    }
    const sessionId = params.sessionId;
    try {
      await ensureOwnedSession(sessionId, userId);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        await writeAuditEvent(request, {
          actor: userId,
          action: "delete",
          requestId,
          sessionId,
          outcome: "denied",
          retryCount: 0,
          errorClass: error.errorClass,
        });
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }

    await deleteAiChatSession(sessionId);
    await writeAuditEvent(request, {
      actor: userId,
      action: "delete",
      requestId,
      sessionId,
      outcome: "completed",
      retryCount: 0,
      errorClass: null,
    });

    // 204 No Content: the session (and its messages, cascaded) is gone. The
    // audit table is not FK-cascaded, so the `delete` audit event above
    // survives — audit history outlives the deleted session by design.
    return reply.code(204).send();
  });

  app.post("/api/ai-chat/sessions/:sessionId/clear", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      // Unauthenticated: record a denied audit event with an anonymous actor,
      // mirroring the send route's 401 convention, then reject. No state changes.
      const error = new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED"));
      await writeAuditEvent(request, {
        actor: "anonymous",
        action: "clear",
        requestId,
        sessionId: "unknown",
        outcome: "denied",
        retryCount: 0,
        errorClass: error.errorClass,
      });
      return sendRouteError(reply, error, request.log, "ai-chat", requestId);
    }

    const params = request.params as { sessionId?: string };
    if (!params.sessionId) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", "Missing sessionId path parameter."), request.log, "ai-chat", requestId);
    }
    const sessionId = params.sessionId;
    let ownedSession;
    try {
      ownedSession = await ensureOwnedSession(sessionId, userId);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        await writeAuditEvent(request, {
          actor: userId,
          action: "clear",
          requestId,
          sessionId,
          outcome: "denied",
          retryCount: 0,
          errorClass: error.errorClass,
        });
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }

    const updatedAt = Math.max(nowMillis(), ownedSession.updated_at + 1);
    try {
      // Remove all messages and touch `updated_at` atomically so the cleared
      // session reorders to the top of the recency-ordered list. The session
      // shell (id, title, model, user_id, created_at) is preserved.
      await runInTransaction(async () => {
        await clearAiChatMessages(sessionId);
        await touchAiChatSession(sessionId, updatedAt);
      });
    } catch (error) {
      const wrapped = error instanceof AiChatRouteError
        ? error
        : new AiChatRouteError(500, "UPSTREAM_UNAVAILABLE", "Failed to clear session messages.", { errorClass: "CLEAR_FAILED" });
      await writeAuditEvent(request, {
        actor: userId,
        action: "clear",
        requestId,
        sessionId,
        outcome: "failed",
        retryCount: 0,
        errorClass: wrapped.errorClass,
      });
      return sendRouteError(reply, wrapped, request.log, "ai-chat", requestId);
    }

    await writeAuditEvent(request, {
      actor: userId,
      action: "clear",
      requestId,
      sessionId,
      outcome: "completed",
      retryCount: 0,
      errorClass: null,
    });

    return reply.code(200).send({
      sessionId,
      updatedAt,
    });
  });

  app.get("/api/ai-chat/sessions/:sessionId/messages", async (request, reply) => {
    const requestId = createRequestId();
    const userId = extractUserId(request);
    if (!userId) {
      return sendRouteError(reply, new AiChatRouteError(401, "UNAUTHORIZED", localizedMessage("UNAUTHORIZED")), request.log, "ai-chat", requestId);
    }

    const params = request.params as { sessionId?: string };
    if (!params.sessionId) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", "Missing sessionId path parameter."), request.log, "ai-chat", requestId);
    }
    try {
      await ensureOwnedSession(params.sessionId, userId);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }

    const queryResult = paginationQuerySchema.safeParse(request.query);
    if (!queryResult.success) {
      return sendRouteError(reply, new AiChatRouteError(400, "VALIDATION_ERROR", queryResult.error.message), request.log, "ai-chat", requestId);
    }

    const limit = queryResult.data.limit;
    let cursor: AiChatMessageCursor | undefined;
    try {
      cursor = decodeMessageCursor(queryResult.data.cursor);
    } catch (error) {
      if (error instanceof AiChatRouteError) {
        return sendRouteError(reply, error, request.log, "ai-chat", requestId);
      }
      throw error;
    }
    const rows = await listAiChatMessagesBySession(params.sessionId, userId, limit + 1, cursor);
    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const nextCursor = hasMore
      ? encodeCursor({
        createdAt: page[page.length - 1]!.created_at,
        id: page[page.length - 1]!.id,
      })
      : null;

    return reply.code(200).send({
      data: page.map((row) => {
        const decoded = decodeMessageContent(row.content);
        return {
          messageId: row.id,
          role: row.role,
          content: decoded.text,
          attachments: decoded.attachments,
          status: row.status,
          model: row.model,
          requestId: row.request_id,
          usage: row.input_tokens === null || row.output_tokens === null || row.total_tokens === null
            ? null
            : {
              inputTokens: row.input_tokens,
              outputTokens: row.output_tokens,
              totalTokens: row.total_tokens,
            },
          createdAt: row.created_at,
        };
      }),
      nextCursor,
    });
  });
};
