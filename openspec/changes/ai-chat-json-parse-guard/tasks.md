# Tasks

## 1. Add UPSTREAM_INVALID_RESPONSE localized message

- [x] 1.1 In `src/routes/ai-chat.ts`, add `UPSTREAM_INVALID_RESPONSE: "The model returned an invalid response. Please try again or contact support."` to the `LOCALIZED_MESSAGES` constant (line 81-88); verify `pnpm typecheck`

## 2. Wrap JSON.parse in try/catch and handle SyntaxError

- [x] 2.1 In `src/routes/ai-chat.ts` at line 1125, wrap `const upstreamBody = JSON.parse(upstream.body) as Record<string, unknown>;` in a `try { ... } catch (error) { ... }` block; in the catch, check `if (error instanceof SyntaxError)` and if so, execute the error-handling path described in tasks 3-5; if not a `SyntaxError`, re-throw (`throw error`); verify `pnpm typecheck`

## 3. Persist failed assistant message on parse failure

- [x] 3.1 Inside the `SyntaxError` catch block, call `insertAiChatMessage` with `{ id: randomUUID(), session_id: sessionId, user_id: userId, role: "assistant", content: "", model: routedModel.stampedModel, request_id: requestId, status: "failed", input_tokens: null, output_tokens: null, total_tokens: null, client_message_id: null, created_at: nowMillis() }`, mirroring lines 1082-1096; wrap in try/catch to log persistence failure without suppressing the error response; verify `pnpm typecheck`
- [x] 3.2 Call `await touchAiChatSession(sessionId, nowMillis());` after the insert, also in the try/catch; verify `pnpm typecheck`

## 4. Emit audit event and warning log on parse failure

- [x] 4.1 Inside the `SyntaxError` catch block, call `request.log.warn` with `{ event: "ai_chat_fail", requestId, sessionId, code: "UPSTREAM_INVALID_RESPONSE", retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE", latencyMs: nowMillis() - requestStartedAt, streamInterrupted: false }` and message `"Web AI Chat non-stream request failed: upstream returned invalid JSON."`, mirroring lines 1098-1110; verify `pnpm typecheck`
- [x] 4.2 Call `await writeAuditEvent(request, { actor: userId, action: "send", requestId, sessionId, outcome: "failed", retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE", latencyMs: nowMillis() - requestStartedAt, streamInterrupted: false })`, mirroring lines 1111-1121; verify `pnpm typecheck`

## 5. Return 502 Bad Gateway via sendRouteError

- [x] 5.1 Inside the `SyntaxError` catch block, after persistence and audit, construct `new AiChatRouteError(502, "UPSTREAM_INVALID_RESPONSE", localizedMessage("UPSTREAM_INVALID_RESPONSE"), { retryable: false, retryCount: 0, errorClass: "UPSTREAM_INVALID_RESPONSE" })` and `return sendRouteError(reply, error, request.log, "ai-chat", requestId)`; verify `pnpm typecheck`

## 6. Add tests for the JSON.parse guard

- [x] 6.1 Test: malformed upstream 200 response (e.g., HTML body) produces 502 with `UPSTREAM_INVALID_RESPONSE` code — mock `performUpstreamCall` to return `{ statusCode: 200, body: "<html>error</html>", retryCount: 0 }`, send a non-streaming message, assert response status 502 and error code `UPSTREAM_INVALID_RESPONSE`
- [x] 6.2 Test: valid JSON 200 response is unaffected — mock `performUpstreamCall` to return a valid chat completion body, assert the normal response is returned (status 200, correct assistant content)
- [x] 6.3 Test: failed assistant message is persisted on parse failure — mock `performUpstreamCall` to return non-JSON 200, assert `insertAiChatMessage` was called with `status: "failed"` and empty content
- [x] 6.4 Test: audit event is emitted on parse failure — mock `performUpstreamCall` to return non-JSON 200, assert `writeAuditEvent` was called with `outcome: "failed"` and `errorClass: "UPSTREAM_INVALID_RESPONSE"`
- [x] 6.5 Test: persistence failure does not suppress the 502 response — mock `insertAiChatMessage` to throw, assert response is still 502 with `UPSTREAM_INVALID_RESPONSE`
- [x] 6.6 Test: upstream error (statusCode >= 400) path is unaffected — mock `performUpstreamCall` to return 500, assert existing `parseUpstreamError` path runs (not the JSON.parse guard)
- [x] 6.7 Verify `pnpm test:unit` passes (all ai-chat tests)

## 7. Verify and clean up

- [x] 7.1 Run `rg -n 'JSON\.parse' src/routes/ai-chat.ts` and confirm the call at line 1125 is now inside a try/catch
- [x] 7.2 Verify `pnpm typecheck`
- [x] 7.3 Verify gateway starts via `PORT=3001 pnpm dev` and the three endpoints respond to `Hi` and `List all files in the current directory`
