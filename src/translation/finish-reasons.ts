/**
 * CC ↔ Responses finish-reason / status enumeration.
 *
 * The Responses-direction translators derive finish status from the actual
 * upstream `finish_reason` via an explicit enumeration table, not a hardcoded
 * literal. This module is a leaf utility with no dependencies so it can be
 * unit-tested per table value without coupling the test to a full translator.
 *
 * Forward map (CC → Responses) is many-to-one: `length` / `content_filter` /
 * `stop_sequence` all collapse to `incomplete`. The reverse (`incomplete` →
 * `length`) is therefore lossy by construction and cannot recover which one
 * fired — accepted for v1; distinguishability is deferred to a future
 * `incomplete_details` sub-field. The forward map still emits
 * `content_filter` → `incomplete` so a future sub-reason has the upstream
 * value to carry.
 */

import type { ResponsesStyleResponse } from "./response.js";

/**
 * Map a Chat Completions `finish_reason` to a Responses API `status`.
 *
 * Unknown values default to `completed` (forward-compat) rather than throwing,
 * so a novel upstream finish reason degrades gracefully instead of 500ing.
 */
export function mapChatFinishReasonToResponsesStatus(
  finishReason: string | null,
): ResponsesStyleResponse["status"] {
  switch (finishReason) {
    case "stop":
      return "completed";
    case "length":
      return "incomplete";
    case "tool_calls":
      return "completed";
    case "content_filter":
      return "incomplete";
    case "stop_sequence":
      return "incomplete";
    case null:
    default:
      // null / unknown → completed (preserve prior default for forward-compat).
      return "completed";
  }
}

/**
 * Map a Responses API `status` back to a Chat Completions `finish_reason`.
 *
 * When tool calls are present on a `completed` response, the finish reason is
 * `tool_calls` (the override); otherwise it is `stop`. Unknown status values
 * default to `stop`.
 */
export function mapResponsesStatusToChatFinishReason(
  status: ResponsesStyleResponse["status"],
  hasToolCalls: boolean,
): string {
  switch (status) {
    case "completed":
      return hasToolCalls ? "tool_calls" : "stop";
    case "incomplete":
      return "length";
    case "failed":
      return "stop";
    case "in_progress":
      return "stop";
    default:
      // Unknown status → stop (defensive default).
      return "stop";
  }
}
