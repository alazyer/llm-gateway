## Context

The non-streaming AI Chat path in `src/routes/ai-chat.ts` handles upstream responses in three stages:

1. **Upstream call** (lines 1044–1069): `performUpstreamCall` is awaited inside a try/catch that handles `AiChatRouteError` (rethrown from the upstream client).
2. **Upstream error check** (lines 1070–1122): If `upstream.statusCode >= 400`, the error is parsed via `parseUpstreamError`, a failed assistant message is persisted, audit events are emitted, and a route error response is sent.
3. **Success parse** (line 1125): `JSON.parse(upstream.body)` is called **without** a try/catch. This is the unguarded call.

The streaming path (line 358) already wraps `JSON.parse` in a try/catch with a `continue` on failure. The `parseUpstreamError` helper (line 286) also wraps its `JSON.parse` in a try/catch. Only the non-streaming success path at line 1125 is unguarded.

## Goals / Non-Goals

**Goals:**
- Guard `JSON.parse(upstream.body)` at line 1125 with a try/catch.
- On `SyntaxError`, return a 502 Bad Gateway with a descriptive error.
- Persist a failed assistant message and emit audit events, mirroring the existing upstream-error path.
- No behavior change for valid JSON responses.

**Non-Goals:**
- No changes to the streaming path's `JSON.parse` (already guarded).
- No changes to `parseUpstreamError`'s `JSON.parse` (already guarded).
- No retry logic for invalid JSON (a 200 with non-JSON body indicates misconfiguration, not a transient failure).
- No new middleware or global error handler.
- No changes to the error response format (reuse `sendRouteError` with `ai-chat` format).

## Decisions

### D1. Use 502 Bad Gateway, not 500 or 503

**Chosen: HTTP 502 Bad Gateway.**

A 502 is the semantically correct status code: the gateway received an invalid response from the upstream (HTTP 200 with non-JSON body). This matches RFC 7231 §6.6.3: "the server, while acting as a gateway or proxy, received an invalid response from the inbound server."

**Why not 500?** A 500 implies the gateway itself erred. The gateway did not — the upstream sent an invalid response. Using 500 would mislead clients and operators into debugging the gateway rather than the upstream.

**Why not 503?** A 503 implies the upstream is unavailable (temporarily). In this case, the upstream responded with 200 — it was available, but the response was malformed. A 503 would also trigger retry logic on the client side, which is inappropriate for a misconfiguration. Note that the existing codebase uses 503 for `UPSTREAM_UNAVAILABLE` (upstream unreachable, timed out, or returned 5xx), so 502 cleanly distinguishes "invalid response" from "unavailable."

**Precedent:** The streaming path (line 375) already uses 502 for upstream errors during streaming, so this is consistent with the existing taxonomy.

### D2. New error code UPSTREAM_INVALID_RESPONSE, not UPSTREAM_UNAVAILABLE

**Chosen: `UPSTREAM_INVALID_RESPONSE`.**

The existing `UPSTREAM_UNAVAILABLE` code is used for upstream timeouts, 5xx responses, and network failures — cases where the upstream did not produce a valid HTTP response at all. A 200 with a non-JSON body is a different failure mode: the upstream responded, but the response was unparseable. A distinct code lets the frontend, operators, and audit logs distinguish "upstream was unreachable" from "upstream returned garbage."

**Why not `UPSTREAM_ERROR`?** Too generic — it does not convey what was wrong with the response.

**Why not `INVALID_JSON`?** Too implementation-specific — the issue is that the upstream response was invalid, not specifically that JSON parsing failed (the upstream might have returned valid JSON that does not match the expected schema, which is a different problem this change does not address).

### D3. Catch only SyntaxError, re-throw other errors

**Chosen: `catch (error) { if (error instanceof SyntaxError) { ... } else { throw error; } }`.**

`JSON.parse` only throws `SyntaxError` for invalid JSON. However, if a custom `JSON` shim or prototype pollution altered the `JSON.parse` behavior, a different error type could be thrown. Re-throwing non-`SyntaxError` errors preserves the existing crash behavior for unexpected errors, ensuring the guard does not silently swallow unexpected exceptions.

**Alternative rejected: Catch all errors.** Catching all error types would mask unexpected bugs (e.g., a `TypeError` from `upstream.body` being undefined — though the type system should prevent this). The `SyntaxError`-only approach is safer and more precise.

### D4. Mirror the existing upstream-error path for persistence and audit

**Chosen: Replicate the persistence and audit pattern from lines 1082–1122.**

The existing upstream-error path (when `upstream.statusCode >= 400`) does:
1. Insert a failed assistant message (`status: "failed"`, empty content, null tokens).
2. Call `touchAiChatSession`.
3. Log a warning with `ai_chat_fail` event.
4. Emit `writeAuditEvent` with `outcome: "failed"`.
5. Return `sendRouteError`.

The `JSON.parse` catch path SHALL do the same, with `errorClass: "UPSTREAM_INVALID_RESPONSE"` and `retryCount: 0`. This ensures:
- The conversation history is consistent (a failed attempt is recorded, not silently dropped).
- The audit log captures the failure for debugging.
- The session's `updated_at` is refreshed.

**Persistence failure handling:** If `insertAiChatMessage` or `touchAiChatSession` fails, the error SHALL be caught and logged, but the 502 response SHALL still be returned. This mirrors the resilience pattern used elsewhere in the handler (e.g., the usage-recording try/catch at lines 1140–1150).

### D5. Localized message for UPSTREAM_INVALID_RESPONSE

**Chosen: Add a new entry to `LOCALIZED_MESSAGES`.**

```ts
UPSTREAM_INVALID_RESPONSE: "The model returned an invalid response. Please try again or contact support.",
```

This message is:
- User-facing (no internal details, no stack traces, no JSON snippets).
- Actionable ("try again or contact support").
- Distinct from `UPSTREAM_UNAVAILABLE` ("The model is currently unavailable. Please retry.") — the model was available, but its response was malformed.

**Why not include the raw upstream body in the error message?** The upstream body might contain sensitive information (internal error messages, stack traces from the upstream provider, or HTML with internal hostnames). Exposing it to the client is a security risk. The raw body SHALL be logged at `debug` level for operator debugging.

## Risks / Trade-offs

- **502 is a new status code for the ai-chat surface:** The web frontend currently handles 401, 403, 429, 500, 503, 504 in the ai-chat error format. A 502 is a standard HTTP status code and the frontend's error handling (which reads `error.code` and `error.message` from the response body) will work without changes — the `ai-chat` format builder produces the same body shape regardless of status code. However, if the frontend has a switch/case on status code, a new case for 502 may be needed. This is a frontend concern, not a gateway concern — the gateway's contract is the error body shape, which is unchanged.

- **`UPSTREAM_INVALID_RESPONSE` is a new error code:** The frontend reads `error.code` to decide how to display the error. If the frontend has a mapping from code to user-facing message, a new code may show a generic message until the frontend is updated. This is acceptable — the localized message in the response body is the canonical user-facing message.

- **Persistence on parse failure adds latency to the error path:** The `insertAiChatMessage` and `touchAiChatSession` calls add ~10-50ms to the error response. This is acceptable — the error path is not on a hot path, and the persistence ensures conversation consistency.

- **No retry for 502:** The `retryable: false` field tells the frontend not to retry. A 200 with non-JSON body indicates a misconfiguration, not a transient failure. Retrying would produce the same result. If the misconfiguration is intermittent (e.g., a proxy that sometimes returns HTML for 200), the user can manually retry.

## Migration Plan

- **Deploy/rollback:** No migration required. The change is in the error path only. Rollback is reverting the code.
- **Test gates:** `pnpm typecheck` and `pnpm test:unit` must pass. New tests for: malformed upstream 200 → 502, valid JSON unaffected, audit event emitted, failed message persisted, persistence failure does not suppress 502.
- **Feature branch:** `feat/ai-chat-json-parse-guard`. Single commit with conventional-commit message.
