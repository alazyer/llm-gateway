# Tasks — auth-dedup-consolidation

Ordered leaf-first so each step leaves the test suite green (see `design.md` §8). Each task cites the requirement it satisfies and the target file(s). Implementation is Stage 2/3 scope; this list is the requirement-aligned work breakdown.

## Phase A — Create the shared auth utilities module

### Task A1 — Create `src/auth-utils.ts`
- **Satisfies:** `auth-dedup` → "`extractAuthToken` SHALL exist in exactly one location", "`sendAuthError` SHALL exist in exactly one location", "`isAuthSkippedPath` SHALL exist in exactly one location".
- **Target:** `src/auth-utils.ts` (new).
- **Work:** Create the module with three exported functions and one private helper:
  - `extractAuthToken(request: FastifyRequest): string | undefined` — verbatim copy of `auth.ts:38-72`.
  - `sendAuthError(reply: FastifyReply, request: FastifyRequest): FastifyReply` — verbatim copy of `auth.ts:79-99`.
  - `isAuthSkippedPath(url: string, method?: string): boolean` — merged from `auth.ts:19-36` and `workspace/auth.ts:133-159`. Uses the `SKIP_AUTH_URLS` `Set` (the superset). The `method` parameter is optional: when provided and `"OPTIONS"`, returns `true`.
  - `isAnthropicMessagesPath(url: string): boolean` — private (non-exported) helper, used only by `sendAuthError`. Verbatim copy of `auth.ts:74-77`.
- **Verify:** typecheck + tests green (module unused yet).

## Phase B — Wire auth modules to the shared utilities

### Task B1 — Switch `src/auth.ts` to import from `auth-utils.ts`
- **Satisfies:** `auth-dedup` → "`extractAuthToken` SHALL exist in exactly one location", "`sendAuthError` SHALL exist in exactly one location", "`isAuthSkippedPath` SHALL exist in exactly one location".
- **Target:** `src/auth.ts`.
- **Work:** Remove local definitions of `extractAuthToken`, `sendAuthError`, `isAuthSkippedPath`, `isAnthropicMessagesPath`, and the `SKIP_AUTH_URLS` set. Import `extractAuthToken`, `sendAuthError`, `isAuthSkippedPath` from `./auth-utils.js`. Re-export `extractAuthToken` and `isAuthSkippedPath` from `./auth-utils.js` (e.g., `export { extractAuthToken, isAuthSkippedPath } from "./auth-utils.js";`) so `app.ts` imports continue to resolve. Update `registerAuthHook` to call the imported `isAuthSkippedPath(request.url)` (no method arg — the gateway hook checks `OPTIONS` separately, preserving existing behavior). Change the `sendAuthError` call at line ~114 from `sendAuthError(reply, request); return reply;` to `return sendAuthError(reply, request);`.
- **Verify:** typecheck + tests green; gateway auth behavior unchanged; `app.ts` imports still resolve.

### Task B2 — Switch `src/workspace/auth.ts` to import from `auth-utils.ts`
- **Satisfies:** `auth-dedup` → "`extractAuthToken` SHALL exist in exactly one location", "`sendAuthError` SHALL exist in exactly one location", "`isAuthSkippedPath` SHALL exist in exactly one location".
- **Target:** `src/workspace/auth.ts`.
- **Work:** Remove local definitions of `extractWorkspaceToken`, `sendAuthError`, `isAuthSkippedRoute`. Import `extractAuthToken`, `sendAuthError`, `isAuthSkippedPath` from `../auth-utils.js`. Update `registerWorkspaceAuth`:
  - Replace `extractWorkspaceToken(request)` calls with `extractAuthToken(request)`.
  - Replace `isAuthSkippedRoute(request.url, request.method)` calls with `isAuthSkippedPath(request.url, request.method)`.
- **Verify:** typecheck + tests green; workspace auth behavior unchanged.

## Phase C — Remove local redefinitions of shared utilities

### Task C1 — Remove local `nowMillis` from `src/routes/ai-chat.ts`
- **Satisfies:** `auth-dedup` → "`nowMillis` SHALL be imported from `src/shared.ts`, not redefined locally".
- **Target:** `src/routes/ai-chat.ts`.
- **Work:** Remove the local `function nowMillis(): number` (line ~208). Add `nowMillis` to the existing import from `../shared.js` (or add the import if `shared.js` is not yet imported). Update all call sites that reference `nowMillis()` — they now resolve to the imported function.
- **Verify:** typecheck + tests green.

### Task C2 — Remove local `sseEvent` from `src/routes/ai-chat.ts`
- **Satisfies:** `auth-dedup` → "`formatSseEvent` SHALL be the single SSE event formatter".
- **Target:** `src/routes/ai-chat.ts`.
- **Work:** Remove the local `function sseEvent(event: string, data: Record<string, unknown>): string` (line ~757). Add `formatSseEvent` to the import from `../shared.js`. Rename all call sites from `sseEvent(...)` to `formatSseEvent(...)`. The `Record<string, unknown>` argument is assignable to `unknown`, so no call-site argument changes are needed.
- **Verify:** typecheck + tests green; SSE event output byte-identical.

## Phase D — Replace local `randomBytes` with stdlib

### Task D1 — Use `node:crypto.randomBytes` in `src/workspace/storage.ts`
- **Satisfies:** `auth-dedup` → "`randomBytes` SHALL use `node:crypto.randomBytes` directly".
- **Target:** `src/workspace/storage.ts`.
- **Work:** Change the import on line 6 from `{ randomUUID, createHash, randomFillSync }` to `{ randomUUID, createHash, randomBytes }`. Remove the local `function randomBytes(n: number): Buffer` (lines 106-111). The call site `createTokenValue()` (line 103) already calls `randomBytes(24)` — it now resolves to the imported stdlib function.
- **Verify:** typecheck + tests green; token generation produces identical-length base64url strings.

## Phase E — Consolidate `parseModelFilter` and `toStringArray`

### Task E1 — Export `toStringArray` and `parseModelFilter` from `src/runtime-config.ts`
- **Satisfies:** `auth-dedup` → "`parseModelFilter` SHALL exist in exactly one location", "`parseStringArray` / `toStringArray` SHALL exist in exactly one location".
- **Target:** `src/runtime-config.ts`.
- **Work:** Change `function toStringArray(value: string[] | string): string[]` to `export function toStringArray(value: unknown): string[]` (widen param to `unknown`; add the stricter `.every((v) => typeof v === "string")` element validation — matching the admin variant's logic exactly: `if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;` as the first branch, then the `typeof value === "string"` JSON-parse branch, then `return []`). The existing call site passes `GatewayConfigView.copilotProxyAllowedPrefixes: string[] | string` — never a non-string array, so the stricter check does not break it. Change `function parseModelFilter(value: CopilotImportModelFilter | string)` to `export function parseModelFilter(value: unknown): CopilotImportModelFilter` (widen param to `unknown`). The return type `CopilotImportModelFilter` is structurally identical to `{ include?: string[]; exclude?: string[] }` (verified at `config.ts:365-368`).
- **Verify:** typecheck + tests green (no behavioral change; just wider param + stricter element validation + export visibility).

### Task E2 — Remove local `parseStringArray` and `parseModelFilter` from `src/routes/admin.ts`
- **Satisfies:** `auth-dedup` → "`parseModelFilter` SHALL exist in exactly one location", "`parseStringArray` / `toStringArray` SHALL exist in exactly one location".
- **Target:** `src/routes/admin.ts`.
- **Work:** Remove local `parseStringArray` (lines ~516-531) and `parseModelFilter` (lines ~535-556). Add imports `{ parseModelFilter, toStringArray }` from `../runtime-config.js`. Replace `parseStringArray(...)` call sites with `toStringArray(...)`. Replace `parseModelFilter(...)` call sites with the imported version.
- **Verify:** typecheck + tests green; admin config parsing behavior unchanged.

## Phase F — Extract `baseInstructions` constant

### Task F1 — Extract `BASE_INSTRUCTIONS` constant in `src/routes/model-records.ts`
- **Satisfies:** `auth-dedup` → "`baseInstructions` SHALL be a single constant".
- **Target:** `src/routes/model-records.ts`.
- **Work:** Add a module-level `const BASE_INSTRUCTIONS = "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format."`. In `createModelRecord` (line ~100), `createCopilotModelRecord` (line ~141), and `createChainModelRecord` (line ~182), replace the local `const baseInstructions = "..."` declaration with `const baseInstructions = BASE_INSTRUCTIONS;` (or reference `BASE_INSTRUCTIONS` directly).
- **Verify:** typecheck + tests green; model record output unchanged.

## Phase G — Full-suite verification

### Task G1 — Run the full test suite + typecheck across all three endpoints
- **Satisfies:** `auth-dedup` → "No public API behavior SHALL change — pure refactor" / "All existing tests SHALL pass unchanged".
- **Work:** Run typecheck and the full test suite. Smoke-test the three endpoints (`/v1/responses`, `/v1/messages`, `/v1/chat/completions`) with the two verification prompts (`Hi`, `List all files in the current directory`) on `PORT=3001`.
- **Verify:** all tests pass with identical results; all three endpoints respond successfully to both prompts; stop the `PORT=3001` instance.
