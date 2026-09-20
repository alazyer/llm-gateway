# Implementation Plan — AI Chat JSON.parse Guard

> **Stage 2 (Planner) artifact.** Scope: `src/routes/ai-chat.ts` + new test file.
> Base: `develop` @ `ba8ef99`. Branch: `feat/ai-chat-json-parse-guard`.

## Summary

Wrap the unguarded `JSON.parse(upstream.body)` at `src/routes/ai-chat.ts:1125` in a `try/catch`. On `SyntaxError`, return a 502 Bad Gateway with code `UPSTREAM_INVALID_RESPONSE`, persist a failed assistant message, emit the `ai_chat_fail` audit event, and log a warning — mirroring the existing upstream-error path at lines 1082–1122. Add a localized message for the new code. No changes to the success path, streaming path, or error-senders.

## Architecture Context

The non-streaming path has three stages:

1. **Upstream call** (lines 1044–1069): `performUpstreamCall` awaited in try/catch; `AiChatRouteError` caught and returned.
2. **Upstream error check** (lines 1070–1122): If `statusCode >= 400`, persist failed message + audit + 502/503 response.
3. **Success parse** (line 1125): `JSON.parse(upstream.body)` — **unguarded**. A `SyntaxError` here falls through to Fastify's generic 500 handler.

This plan hardens stage 3 by adding a `SyntaxError`-only catch that replicates the persistence+audit+response pattern from stage 2.

## Files

| File | Action | Description |
|---|---|---|
| `src/routes/ai-chat.ts` | modify | Add `UPSTREAM_INVALID_RESPONSE` to `LOCALIZED_MESSAGES`; wrap line 1125 `JSON.parse` in try/catch with 502 error path |
| `tests/ai-chat-json-parse-guard.test.ts` | new file | 6 test cases covering all spec scenarios |

## Implementation Steps

### Step 1 — Add `UPSTREAM_INVALID_RESPONSE` localized message

**File:** `src/routes/ai-chat.ts` (line 81–88)  
**Execution type:** modify  
**Depends on:** none  

Add a new entry to the `LOCALIZED_MESSAGES` constant:

```ts
UPSTREAM_INVALID_RESPONSE: "The model returned an invalid response. Please try again or contact support.",
```

Insert after `UPSTREAM_UNAVAILABLE` (line 84) to keep upstream-related codes grouped. The `localizedMessage()` helper (line 257) will pick it up via its existing `LOCALIZED_MESSAGES[code]` lookup — no changes to that function needed.

**Verification:** `pnpm typecheck` — the `as const` assertion on the object literal ensures the new key is typed correctly.

---

### Step 2 — Wrap `JSON.parse` in try/catch and handle `SyntaxError`

**File:** `src/routes/ai-chat.ts` (line 1125)  
**Execution type:** modify  
**Depends on:** Step 1  

Wrap the existing line 1125:

```ts
const upstreamBody = JSON.parse(upstream.body) as Record<string, unknown>;
```

in a `try { ... } catch (error) { ... }` block. The entire success-path body (lines 1125–1179: choices extraction, usage recording, message persistence, audit event, response) stays inside the `try`.

In the `catch` block:
- Check `if (error instanceof SyntaxError)`.
  - If **yes**: execute Steps 3–5 (persist failed message, emit audit, return 502).
  - If **no**: `throw error` — preserve existing crash behavior for unexpected errors (design decision D3).

**Key constraint:** Only `SyntaxError` is caught. `TypeError`, `RangeError`, etc. are re-thrown. This is critical — catching all errors would mask unexpected bugs.

**Verification:** `pnpm typecheck` — the `catch (error)` variable is typed as `unknown` in TS; the `instanceof SyntaxError` narrowing is standard.

---

### Step 3 — Persist failed assistant message on parse failure

**File:** `src/routes/ai-chat.ts` (inside the `SyntaxError` catch block)  
**Execution type:** modify  
**Depends on:** Step 2  

Inside the `SyntaxError` branch, mirror lines 1082–1097 from the upstream-error path:

```ts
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
```

**Persistence failure handling (D4):** If `insertAiChatMessage` or `touchAiChatSession` throws, the error is caught and logged at `error` level. The 502 response (Step 5) is still returned. This mirrors the resilience pattern used elsewhere in the handler (e.g., usage-recording try/catch at lines 1140–1150).

**Why a separate try/catch:** The persistence+audit calls must not suppress the 502 response. Wrapping them in their own try/catch ensures that even if the database is unreachable, the client still gets a meaningful 502 rather than a 500.

**Verification:** `pnpm typecheck` — `insertAiChatMessage`, `touchAiChatSession`, `randomUUID`, `nowMillis` are all already imported and used on the same route.

---

### Step 4 — Emit audit event and warning log on parse failure

**File:** `src/routes/ai-chat.ts` (inside the `SyntaxError` catch block, after Step 3)  
**Execution type:** modify  
**Depends on:** Step 3  

Mirror lines 1098–1121 from the upstream-error path:

```ts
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
```

**Note:** `writeAuditEvent` is called outside the persistence try/catch — it should not be suppressed by a database failure in Step 3. If `writeAuditEvent` itself fails, it will throw and propagate to Fastify's generic handler. This is acceptable: if the audit system is down, we lose the audit record but the 502 response was already prepared (Step 5 runs after this). However, to be safe and match the existing upstream-error path pattern (which does NOT wrap `writeAuditEvent` in try/catch), we follow the same approach — no extra try/catch around `writeAuditEvent`.

**Verification:** `pnpm typecheck` — `writeAuditEvent`, `requestStartedAt`, `userId`, `sessionId`, `requestId` are all in scope at this point.

---

### Step 5 — Return 502 Bad Gateway via `sendRouteError`

**File:** `src/routes/ai-chat.ts` (inside the `SyntaxError` catch block, after Step 4)  
**Execution type:** modify  
**Depends on:** Step 4  

Construct and return the error:

```ts
const parseError = new AiChatRouteError(
  502,
  "UPSTREAM_INVALID_RESPONSE",
  localizedMessage("UPSTREAM_INVALID_RESPONSE"),
  { retryable: false, retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE" },
);
return sendRouteError(reply, parseError, request.log, "ai-chat", requestId);
```

**Design decision D1:** HTTP 502 Bad Gateway — semantically correct for "upstream returned invalid response"; consistent with streaming path (line 375).

**Design decision D2:** Code `UPSTREAM_INVALID_RESPONSE` — distinct from `UPSTREAM_UNAVAILABLE` (503), which means "upstream unreachable/5xx."

**Design decision D5:** No raw upstream body in the error response — security. The raw body can be logged at debug level if needed for operator debugging:

```ts
request.log.debug({ requestId, upstreamBody: upstream.body }, "Upstream returned non-JSON 200 body.");
```

This debug log is optional but recommended for operator troubleshooting.

**Verification:** `pnpm typecheck` — `AiChatRouteError`, `sendRouteError`, `localizedMessage` are all imported and in scope.

---

### Step 6 — Write tests for the JSON.parse guard

**File:** `tests/ai-chat-json-parse-guard.test.ts`  
**Execution type:** new file  
**Depends on:** Steps 1–5  

**Test infrastructure:** Follow the pattern from `tests/ai-chat-routes.test.ts` — use `createApp({ config: baseConfig(), fetchFn: fetchMock })` with a mock `fetch` that returns a non-JSON 200 response. Use `app.inject()` to send requests. Set up a temporary database per test (same `beforeEach`/`afterEach` pattern).

**Test cases (mapping to spec scenarios):**

| # | Test name | Spec scenario | Mock setup | Assertions |
|---|---|---|---|---|
| 6.1 | "malformed upstream 200 produces 502 with UPSTREAM_INVALID_RESPONSE" | Malformed upstream 200 → 502 | `fetchFn` returns `new Response("<html>error</html>", { status: 200 })` | `statusCode === 502`, `body.error.code === "UPSTREAM_INVALID_RESPONSE"`, `body.error.retryable === false` |
| 6.2 | "valid JSON 200 response is unaffected" | Valid JSON response unaffected | `fetchFn` returns valid chat completion JSON 200 | `statusCode === 200`, assistant content correct, message persisted with `status: "done"` |
| 6.3 | "failed assistant message persisted on parse failure" | Failed message persisted | `fetchFn` returns non-JSON 200 | Query DB: `insertAiChatMessage` called with `status: "failed"`, `content: ""` |
| 6.4 | "audit event emitted on parse failure" | Audit event emitted | `fetchFn` returns non-JSON 200 | Query `ai_chat_audit_events` table: `outcome === "failed"`, `errorClass` field contains `UPSTREAM_INVALID_RESPONSE` |
| 6.5 | "persistence failure does not suppress 502" | Persistence failure → 502 still returned | `fetchFn` returns non-JSON 200 AND mock DB to throw on insert (or use a corrupted DB path) | `statusCode === 502`, `body.error.code === "UPSTREAM_INVALID_RESPONSE"` |
| 6.6 | "upstream error (statusCode >= 400) path unaffected" | Upstream error path unaffected | `fetchFn` returns `new Response("{}", { status: 500 })` | Existing `parseUpstreamError` path runs — response is 503 (or mapped code), NOT 502/`UPSTREAM_INVALID_RESPONSE` |

**Test 6.5 strategy:** Rather than mocking `insertAiChatMessage` at the module level (which would require `vi.mock` and complicate the test), the simplest approach is to close/corrupt the database after the session is created but before the upstream call returns. Alternatively, use `vi.spyOn` on the database module. If that proves too brittle, test 6.5 can be an integration test that verifies the behavior by checking that the response is 502 even when the DB is unavailable. The Coder should choose the least-friction approach that still proves the requirement.

**Test 6.4 note:** The audit event is stored via `writeAuditEvent` → `insertAiChatAuditEvent`. The `errorClass` field may not be a direct column — check the `ai_chat_audit_events` schema. The test should assert on what is actually persisted (likely `outcome: "failed"` and the presence of the session in the audit table). If `errorClass` is not a column, assert on the `outcome` and verify the warning log was emitted via `request.log.warn` spy.

**File structure:**

```ts
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createApp } from "../src/app.js";
import type { AppConfig } from "../src/config.js";
import { closeDatabase, getDatabase, openDatabase } from "../src/db/index.js";
import { allMigrations } from "../src/db/migrations/all.js";
import { runMigrations } from "../src/db/migrations/index.js";

// ... baseConfig(), beforeEach/afterEach (copy from ai-chat-routes.test.ts)
// ... test cases
```

**Verification:** `pnpm test:unit` — all ai-chat tests pass (existing + new).

---

### Step 7 — Final verification

**Execution type:** verify  
**Depends on:** Step 6  

1. `rg -n 'JSON\.parse' src/routes/ai-chat.ts` — confirm line 1125's `JSON.parse` is now inside a `try` block.
2. `pnpm typecheck` — no type errors.
3. `pnpm test:unit` — all unit tests pass.
4. `PORT=3001 pnpm dev` — start gateway, verify the three endpoints (`POST /v1/responses`, `POST /v1/messages`, `POST /v1/chat/completions`) respond successfully to `Hi` and `List all files in the current directory`. Stop the instance after testing.

## Task Dependency Graph

```
Step 1 (localized message)
  ↓
Step 2 (try/catch wrapper)
  ↓
Step 3 (persist failed message)  ←── Steps 3, 4, 5 are sequential within the catch block
  ↓                                but conceptually independent — the Coder may write them
Step 4 (audit + warning log)       in one pass
  ↓
Step 5 (return 502)
  ↓
Step 6 (tests)
  ↓
Step 7 (verify)
```

## Spec Scenario Coverage

| Spec Scenario | Step(s) | Test Case |
|---|---|---|
| Malformed upstream 200 → 502 Bad Gateway | 2, 5 | 6.1 |
| Valid JSON response is unaffected | 2 | 6.2 |
| Non-SyntaxError is re-thrown | 2 | (implicit — no test needed; the `else { throw error }` is a one-liner) |
| 502 response body matches legacy ai-chat error format | 5 | 6.1 (assert body shape) |
| Failed assistant message persisted on parse failure | 3 | 6.3 |
| Persistence failure does not suppress 502 | 3 | 6.5 |
| Audit event emitted on parse failure | 4 | 6.4 |
| Normal non-streaming response with valid JSON unaffected | 2 | 6.2 |
| Upstream error (statusCode >= 400) path unaffected | 2 | 6.6 |

**Coverage: 9/9 spec scenarios covered.**

## Risks and Mitigations

1. **502 is a new status code for the ai-chat surface.** The frontend currently handles 401, 403, 429, 500, 503, 504. A 502 will pass through the existing `ai-chat` format builder unchanged (same body shape). If the frontend has a status-code switch, a 502 case may be needed — but that is a frontend concern, not a gateway concern. **Mitigation:** The response body shape is identical to all other ai-chat errors; the frontend reads `error.code` and `error.message`, not the status code, for display logic.

2. **`UPSTREAM_INVALID_RESPONSE` is a new error code.** The frontend may not have a mapping for it yet. **Mitigation:** The localized message in the response body is the canonical user-facing message. The frontend falls back to displaying `error.message` for unknown codes.

3. **Persistence on parse failure adds latency to the error path.** `insertAiChatMessage` + `touchAiChatSession` add ~10-50ms. **Mitigation:** The error path is not hot. Persistence is wrapped in try/catch so a DB failure does not block the 502 response.

4. **Test 6.5 (persistence failure) may be hard to mock cleanly.** The existing tests inject `fetchFn` to mock the upstream, but do not mock the DB layer. **Mitigation:** The Coder can either (a) close the DB handle before the upstream returns, (b) use `vi.spyOn` on the DB module, or (c) use a minimal unit test that directly tests the catch block's try/catch logic without a full server. Option (c) is preferred if the integration approach is too brittle.

5. **No retry for 502.** The `retryable: false` field tells the frontend not to auto-retry. A 200 with non-JSON body indicates misconfiguration, not a transient failure. **Mitigation:** This is by design (D5 in the design doc). The user can manually retry.

## Key Trade-offs

- **Catch only `SyntaxError`, not all errors (D3):** Safer — prevents masking unexpected bugs. Trade-off: if a custom `JSON` shim throws a non-`SyntaxError` for invalid JSON, it will propagate as a 500 instead of a 502. This is acceptable — it signals an unexpected environment that should be investigated.
- **502 vs 503 (D1):** 502 distinguishes "upstream responded but body was invalid" from 503 "upstream was unreachable." Trade-off: 502 is a new status code for this surface, but it is semantically correct and RFC-compliant.
- **No raw upstream body in error response (D5):** Security — prevents leaking internal hostnames, stack traces, or HTML from the upstream. Trade-off: operators must check debug logs to see the raw body. The `request.log.debug` call in Step 5 provides this.
- **Mirror existing upstream-error path (D4):** Consistency with lines 1082–1122. Trade-off: code duplication — the same persistence+audit pattern appears twice. A future refactor could extract a shared `handleNonStreamFailure()` helper, but that is out of scope for this change.

## Open Questions

None. The Architect's design decisions (D1–D5) are clear and complete. The `tasks.md` breakdown is actionable. The only implementation discretion is in test 6.5's mocking strategy, which the Coder can resolve.
