## Why

`src/routes/ai-chat.ts:1125` calls `JSON.parse(upstream.body)` without a try/catch in the non-streaming AI Chat response path. When the upstream proxy returns a 200 status with a non-JSON body (e.g., HTML error page, plain text, or a truncated response from a misconfigured proxy), the `JSON.parse` throws a `SyntaxError` that propagates uncaught through the Fastify handler. This falls through to the generic 500 error handler, producing an unhelpful `"Internal Server Error"` response instead of a meaningful "upstream returned invalid JSON" message.

**Impact:**
- The user sees a generic 500 error with no actionable information.
- The audit log records an `ai_chat_fail` event only if the error was caught by the upstream-call try/catch (lines 1044–1069) — a `SyntaxError` from `JSON.parse` on a successful 200 response escapes that catch, so the failure is invisible to the audit pipeline.
- The session's assistant message is never persisted (the `insertAiChatMessage` call at line 1152 is skipped), leaving the conversation in an inconsistent state.

**Mitigating context:** The streaming path (line 358) already wraps `JSON.parse` in a try/catch with a `continue` on parse failure. The `parseUpstreamError` helper (line 286) also wraps `JSON.parse` in a try/catch. Only the non-streaming success-path parse at line 1125 is unguarded.

## What Changes

- **Try/catch around `JSON.parse(upstream.body)` at line 1125:** The parse SHALL be wrapped in a try/catch. On `SyntaxError`, the handler SHALL return a 502 Bad Gateway response using `AiChatRouteError` with a descriptive error code and message.

- **New error code `UPSTREAM_INVALID_RESPONSE`:** The 502 response SHALL use code `UPSTREAM_INVALID_RESPONSE` with a localized message explaining that the upstream returned an invalid (non-JSON) response. This is distinct from `UPSTREAM_UNAVAILABLE` (503) because the upstream was reachable and returned a 200, but the body was unparseable.

- **Audit and persistence on parse failure:** The catch path SHALL persist a failed assistant message (status `"failed"`) and emit the `ai_chat_fail` audit event, mirroring the existing upstream-error path (lines 1082–1122). This ensures session consistency and audit completeness.

- **No behavior change for valid JSON:** When `JSON.parse` succeeds, the existing response handling SHALL be identical to the current behavior.

## Capabilities

### Modified Capabilities

- `ai-chat-json-parse`: New spec covering the non-streaming upstream response JSON parse guard, error response, audit event, and message persistence on parse failure.

## Impact

- **Code:** `src/routes/ai-chat.ts` only. The change is localized to the non-streaming success path (around line 1125). No changes to error-senders, errors.ts, or any other module.
- **APIs:** No external API changes. The new 502 error code (`UPSTREAM_INVALID_RESPONSE`) is surfaced through the existing `ai-chat` error format builder, so the response body shape is unchanged — only the status code, code, and message differ.
- **Tests:** New tests in `tests/ai-chat-error-format.test.ts` (or a dedicated `tests/ai-chat-json-parse-guard.test.ts`) covering: malformed upstream 200 response produces 502, valid JSON response is unaffected, audit event is emitted on parse failure, failed assistant message is persisted.
- **Operations:** No deployment changes. No new env vars or config options.

## Non-Goals

- No changes to the streaming path's `JSON.parse` (line 358) — it is already guarded.
- No changes to `parseUpstreamError`'s `JSON.parse` (line 286) — it is already guarded.
- No changes to the `JSON.parse` calls in the SSE chunk parsing (line 555) or base64url token parsing (lines 222, 238) — these are input-parsing paths, not upstream-response parsing.
- No new middleware or global error handler — the guard is localized to the one unguarded call site.
- No retry logic for invalid JSON responses — a 200 with non-JSON body indicates a misconfiguration, not a transient failure.
- No changes to the error response format — the existing `ai-chat` format builder and `sendRouteError` are reused as-is.
