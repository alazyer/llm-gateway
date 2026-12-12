/**
 * Shared utility functions used across translation and route modules.
 * Each function is identical to its former inline version.
 */

import type { FastifyReply } from "fastify";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function expectString(value: unknown, context: string): string {
  if (typeof value !== "string") {
    throw new Error(`${context} must be a string.`);
  }

  return value;
}

export function expectNumber(value: unknown, context: string): number {
  if (typeof value !== "number" || Number.isNaN(value)) {
    throw new Error(`${context} must be a number.`);
  }

  return value;
}

export function expectBoolean(value: unknown, context: string): boolean {
  if (typeof value !== "boolean") {
    throw new Error(`${context} must be a boolean.`);
  }

  return value;
}

export function toErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }

  return String(error);
}

/**
 * Derive the canonical `surface` label from a request URL — the single source
 * of truth shared by the metrics hooks (`app.ts` `onRequest`/`onSend`) and the
 * request pipeline's log context (`buildRequestLogContext` in
 * `routes/request-pipeline.ts`), so the metric `surface` label and the log
 * `surface` field agree byte-for-byte. Only the four data routes are labelled
 * with their canonical surface; everything else (system paths like `/healthz`,
 * `/metrics`, `/models`) collapses to `"system"` so the data-surface
 * cardinality stays bounded and is not polluted by probes.
 */
export function surfaceFromUrl(url: string): string {
  const path = url.split("?")[0] ?? "";
  if (path === "/v1/chat/completions") {
    return "/v1/chat/completions";
  }
  if (path === "/v1/responses" || path === "/responses") {
    return "/v1/responses";
  }
  if (path === "/v1/messages" || path === "/v1/messages/count_tokens") {
    return "/v1/messages";
  }
  return "system";
}

/**
 * Current wall-clock time in milliseconds. Promotes the shared `Date.now()`
 * timing source so the three upstream clients (non-stream total latency +
 * stream time-to-first-byte) and the metrics collector read from one place.
 */
export function nowMillis(): number {
  return Date.now();
}

export function formatSseEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export function extractDataFrame(frame: string): string | null {
  const dataLines: string[] = [];

  for (const line of frame.split("\n")) {
    if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  return dataLines.length > 0 ? dataLines.join("\n") : null;
}

/**
 * Set the Server-Sent Events content-type on a Fastify reply. Consolidates the
 * previously duplicated inline `reply.type("text/event-stream; charset=utf-8")`
 * calls. Returns the reply so it can participate in a fluent header-setting
 * chain (e.g. `setSseHeaders(reply.code(200)).header(...)`).
 */
export function setSseHeaders(reply: FastifyReply): FastifyReply {
  return reply.type("text/event-stream; charset=utf-8");
}

/**
 * Set the full Server-Sent Events streaming header set on a Fastify reply:
 * the SSE content-type (`setSseHeaders`) plus the `cache-control`,
 * `connection`, and `x-accel-buffering` headers every streaming response emits.
 * Consolidates the previously duplicated inline 4-line header blocks at the
 * streaming call sites. Returns the reply so it can chain further.
 */
export function setStreamingHeaders(reply: FastifyReply): FastifyReply {
  return setSseHeaders(reply.code(200))
    .header("cache-control", "no-cache, no-transform")
    .header("connection", "keep-alive")
    .header("x-accel-buffering", "no");
}

/**
 * Unified tools-detection predicate for the Responses, Anthropic, and OpenAI
 * Chat Completions request surfaces. Returns `true` when the request has a
 * non-empty `tools` array, OR `tool_choice` is present and is neither
 * `undefined` nor the string `"none"` (objects and other non-`"none"` strings
 * count as `true`). Replaces the three former per-surface `*RequestUsesTools`
 * functions, which converged on this exact behavior.
 */
export function requestUsesTools(request: {
  tools?: unknown[];
  tool_choice?: unknown;
}): boolean {
  if (Array.isArray(request.tools) && request.tools.length > 0) {
    return true;
  }

  if (request.tool_choice === undefined) {
    return false;
  }

  if (typeof request.tool_choice === "string") {
    return request.tool_choice !== "none";
  }

  return true;
}

import type { ChatMessage } from "./contracts.js";

/**
 * Flatten a chat message's `content` (string | null | ChatContentPart[]) to a
 * plain string. Image parts are reduced to a short placeholder so that
 * text-only sinks (e.g. Copilot proxy websocket) never receive a non-string
 * payload. Text parts are concatenated with newlines, preserving existing
 * string-content behavior.
 */
export function flattenChatMessageContentToText(
  content: ChatMessage["content"],
): string {
  if (content === null || content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return content
    .map((part) => {
      if (part.type === "text") {
        return part.text;
      }
      if (part.type === "image_url") {
        return "[image]";
      }
      return "";
    })
    .filter((s) => s.length > 0)
    .join("\n");
}
