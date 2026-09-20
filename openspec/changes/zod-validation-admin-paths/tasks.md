# Tasks — zod-validation-admin-paths

Ordered implementation tasks for Stage 2/3. Each task cites the requirement it satisfies (see `specs/zod-validation-admin-paths/spec.md`) and the target file(s). The Architect owns the spec and task breakdown only; implementation and verification are Stage 2/3.

## Stage 2 — Planning
- [x] 0. Planner produces the implementation plan from these tasks (Stage 2). Not an implementation task.

## Stage 3 — Implementation

### A. Shared `formatZodError` utility

- [x] 1. Create `src/routes/zod-error.ts` with a single exported `formatZodError(error: z.ZodError): string` function. **Requirement:** `A single shared formatZodError utility SHALL render all Zod validation errors`. **Format:** `"Invalid request: <path>: <message>; <path>: <message>; ..."`, where `<path>` is `issue.path.join(".")` or `"body"` when empty. **File:** `src/routes/zod-error.ts` (new).

- [x] 2. Replace the local `formatZodError` in `src/routes/request-parsers.ts` with an import from `src/routes/zod-error.ts`. Remove the local function (`request-parsers.ts:329–336`). **Requirement:** `A single shared formatZodError utility SHALL render all Zod validation errors`. **File:** `src/routes/request-parsers.ts`.

- [x] 3. Replace the local `formatZodError` in `src/routes/admin.ts` with an import from `src/routes/zod-error.ts`. Remove the local function (`admin.ts:255–261`). **Requirement:** `A single shared formatZodError utility SHALL render all Zod validation errors`. **File:** `src/routes/admin.ts`.

- [x] 4. Replace the local `formatZodError` in `src/routes/admin-workspaces.ts` with an import from `src/routes/zod-error.ts`. Remove the local function (`admin-workspaces.ts:350–356`). **Requirement:** `A single shared formatZodError utility SHALL render all Zod validation errors`. **File:** `src/routes/admin-workspaces.ts`.

### B. Anthropic Messages parser → Zod

- [x] 5. Define `anthropicMessagesBodySchema` in `src/routes/request-parsers.ts` — a Zod object schema with `.passthrough()` covering: `model` (string, optional), `messages` (array, min 1), `system` (string | array, optional), `max_tokens` (int positive, optional), `temperature` (number, optional), `top_p` (number, optional), `stream` (boolean, optional), `metadata` (record, optional), `tools` (array, optional), `tool_choice` (unknown, optional), `stop_sequences` (string array, optional). **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **File:** `src/routes/request-parsers.ts`.

- [x] 6. Rewrite `parseAnthropicMessagesRequest` to use `anthropicMessagesBodySchema.safeParse(body)` → on failure throw `RouteError(400, formatZodError(parsed.error))`; on success, spread `parsed.data` into the normalized output and run the existing `normalizeOptionalString` on `model`. **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **File:** `src/routes/request-parsers.ts` (`:161–182`).

### C. Chat Completions parser → Zod

- [x] 7. Define `chatCompletionsBodySchema` in `src/routes/request-parsers.ts` — a Zod object schema with `.passthrough()` covering: `model` (string, optional), `messages` (array, min 1), `stream` (boolean, optional), `temperature` (number, optional), `top_p` (number, optional), `max_completion_tokens` (int positive, optional), `user` (string, optional), `metadata` (record, optional), `stop` (string array, optional), `tools` (array, optional), `tool_choice` (unknown, optional), `parallel_tool_calls` (boolean, optional). **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **File:** `src/routes/request-parsers.ts`.

- [x] 8. Rewrite `parseChatCompletionsRequest` to use `chatCompletionsBodySchema.safeParse(body)` → on failure throw `RouteError(400, formatZodError(parsed.error))`; on success, spread `parsed.data` into the normalized output and run the existing `normalizeOptionalString` on `model`. **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **File:** `src/routes/request-parsers.ts` (`:184–218`).

### D. Tests

- [x] 9. Update existing tests that assert the old error-message prefixes (`"Invalid /responses request body: ..."`, `"Request body must be an object."`, `"Request body messages must be a non-empty array."`) to assert the new unified format (`"Invalid request: <field>: <detail>"`). **Requirement:** `A single shared formatZodError utility SHALL render all Zod validation errors`. **Files:** `tests/` (enumerate affected test files in the implementation plan).

- [x] 10. Add tests for Anthropic Messages parser Zod validation: non-object body, missing/empty `messages`, non-string `model`, non-boolean `stream`, non-array `tools`. **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **Files:** `tests/`.

- [x] 11. Add tests for Chat Completions parser Zod validation: non-object body, missing/empty `messages`, non-string `model`, non-boolean `stream`, non-array `tools`. **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **Files:** `tests/`.

- [x] 12. Add tests verifying unknown fields pass through `.passthrough()` on all three inference-surface schemas. **Requirement:** `All inference-surface request parsers SHALL use Zod schemas for body validation`. **Files:** `tests/`.

### E. Cross-cutting

- [x] 13. Run `pnpm typecheck` and `pnpm lint` — fix any errors. **File:** all touched files.

- [x] 14. Run `pnpm test` — all existing and new tests must pass. **File:** `tests/`.

## Stage 4 — Verification
- [x] 15. Run `openspec validate zod-validation-admin-paths` (must pass) and the three-endpoint smoke test (`/v1/responses`, `/v1/messages`, `/v1/chat/completions` on `PORT=3001`) with both prompts (`Hi`, `List all files in the current directory`). Stop the instance after. (Stage 4 — not Architect.)
