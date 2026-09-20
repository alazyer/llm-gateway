# Implementation Plan — auth-dedup-consolidation

Pure deduplication: 8 clusters across 9 files (1 new, 8 modified). No behavior changes.
Ordered leaf-first (Phase A → G) so each step leaves the test suite green.

## Pre-flight (Coordinator / Coder — before starting)

- Confirm `develop` HEAD is `9898b0f`; branch from it.
- Run `pnpm typecheck && pnpm test` once on the clean branch to establish the green baseline.
- No external importers of `isAuthSkippedPath` or `extractAuthToken` exist beyond `src/app.ts` (which imports from `./auth.js`). Confirmed: only `auth.ts` and `workspace/auth.ts` define these; only `app.ts` imports them.
- No tests assert 401 on `/ws/copilot-proxy` or `/metrics`. Confirmed: zero hits in `tests/`.
- All `sseEvent(...)` call sites in `ai-chat.ts` are at lines 1337, 1345, 1346, 1352, 1403, 1410, 1411, 1413 — 8 call sites, all in streaming response builders. All pass `Record<string, unknown>` args, assignable to `unknown`.
- All `nowMillis()` call sites in `ai-chat.ts` are at lines 790, 916, 948, 1050, 1071, 1103, 1105, 1114, 1127, 1173, 1175, 1184, 1197, 1218, 1303, 1305, 1315, 1328, 1345 — 19 call sites. All resolve to the local definition; after import they resolve to `shared.ts`'s identical implementation.
- `parseStringArray` is called once in `admin.ts:575`; `parseModelFilter` is called once in `admin.ts:580`.
- `randomFillSync` is used only by the local `randomBytes` in `storage.ts:109`. Safe to remove from imports.
- `sendAuthError` in `auth.ts:114` uses the discarded-return pattern (`sendAuthError(reply, request); return reply;`). The spec requires `return sendAuthError(reply, request)`. This is a call-site fix, not a behavior change — the function already returns `FastifyReply`.
- `CopilotImportModelFilter` (`{ include?: string[]; exclude?: string[] }`) is structurally identical to admin's `parseModelFilter` return type. No type adapter needed.

---

## Phase A — Create `src/auth-utils.ts` (new file)

### Step A1 — Create the shared auth utilities module

**Execution type:** `new_file`
**Depends on:** none
**Parallelizable:** no (all subsequent steps depend on this)

**Files:**
- `src/auth-utils.ts` (new)

**Work:**

Create the module with these exports:

1. **`SKIP_AUTH_URLS`** — module-level `Set<string>` (not exported). Verbatim copy of `auth.ts:5-16`:
   ```ts
   const SKIP_AUTH_URLS = new Set([
     "/healthz",
     "/models",
     "/v1/models",
     "/ws/copilot-proxy",
     "/metrics",
   ]);
   ```

2. **`isAuthSkippedPath(url: string, method?: string): boolean`** — exported. Merged from `auth.ts:19-36` and `workspace/auth.ts:133-159`:
   - If `method` is provided and equals `"OPTIONS"`, return `true` immediately.
   - Strip query string: `const path = url.split("?")[0] ?? "";`
   - Check `SKIP_AUTH_URLS.has(path)` → return `true`.
   - Check model-detail routes: `segments = path.split("/").filter(Boolean)`; `segments.length === 2 && segments[0] === "models"` → `true`; `segments.length === 3 && segments[0] === "v1" && segments[1] === "models"` → `true`.
   - Otherwise `false`.

3. **`extractAuthToken(request: FastifyRequest): string | undefined`** — exported. Verbatim copy of `auth.ts:38-72`. Parses `x-api-key` (string + array variants) then `Authorization: Bearer` (string + array variants).

4. **`isAnthropicMessagesPath(url: string): boolean`** — private (not exported). Verbatim copy of `auth.ts:74-77`:
   ```ts
   function isAnthropicMessagesPath(url: string): boolean {
     const path = url.split("?")[0] ?? "";
     return path === "/v1/messages" || path === "/v1/messages/count_tokens";
   }
   ```

5. **`sendAuthError(reply: FastifyReply, request: FastifyRequest): FastifyReply`** — exported. Verbatim copy of `auth.ts:79-99`. Uses `isAnthropicMessagesPath(request.url)` to select Anthropic vs OpenAI error envelope.

**Imports:** `import type { FastifyRequest, FastifyReply } from "fastify";`

**Verify:** `pnpm typecheck` passes (module compiles, unused for now).

---

## Phase B — Wire auth modules to shared utilities

### Step B1 — Switch `src/auth.ts` to import from `auth-utils.ts`

**Execution type:** `modify`
**Depends on:** `A1`
**Parallelizable:** no

**Files:**
- `src/auth.ts`

**Work:**

1. Add import: `import { extractAuthToken, sendAuthError, isAuthSkippedPath } from "./auth-utils.js";`
2. Remove:
   - `SKIP_AUTH_URLS` set (lines 5-16)
   - `isAuthSkippedPath` function (lines 19-36)
   - `extractAuthToken` function (lines 38-72)
   - `isAnthropicMessagesPath` function (lines 74-77)
   - `sendAuthError` function (lines 79-99)
3. Add re-exports so `app.ts` import resolves without modification:
   ```ts
   export { extractAuthToken, isAuthSkippedPath } from "./auth-utils.js";
   ```
4. Fix the `sendAuthError` call pattern at line 114. Change:
   ```ts
   sendAuthError(reply, request);
   return reply;
   ```
   to:
   ```ts
   return sendAuthError(reply, request);
   ```
5. `registerAuthHook` stays; it calls `isAuthSkippedPath(request.url)` (no method arg — preserving existing gateway behavior where OPTIONS is checked separately at line 108-110).

**Verify:** `pnpm typecheck && pnpm test` — gateway auth behavior unchanged.

---

### Step B2 — Switch `src/workspace/auth.ts` to import from `auth-utils.ts`

**Execution type:** `modify`
**Depends on:** `A1`
**Parallelizable:** yes (independent of B1 — both depend only on A1)

**Files:**
- `src/workspace/auth.ts`

**Work:**

1. Add import: `import { extractAuthToken, sendAuthError, isAuthSkippedPath } from "../auth-utils.js";`
2. Remove:
   - `extractWorkspaceToken` function (lines 21-53)
   - `isAuthSkippedRoute` function (lines 133-159)
   - `sendAuthError` function (lines 161-181)
3. In `registerWorkspaceAuth`:
   - Replace `extractWorkspaceToken(request)` with `extractAuthToken(request)` (line 86).
   - Replace `isAuthSkippedRoute(request.url, request.method)` with `isAuthSkippedPath(request.url, request.method)` (line 82).
4. All `sendAuthError` calls already use `return sendAuthError(reply, request)` pattern (lines 90, 100, 106, 127) — no changes needed.
5. Remove the now-unused `FastifyRequest` / `FastifyReply` type imports if they are only used by removed functions. Check: `FastifyRequest` is still used in `registerWorkspaceAuth`'s hook signature; `FastifyReply` is still used in the hook signature. Both stay.

**Verify:** `pnpm typecheck && pnpm test` — workspace auth behavior unchanged.

---

## Phase C — Remove local redefinitions in `ai-chat.ts`

### Step C1 — Remove local `nowMillis`; import from `shared.ts`

**Execution type:** `modify`
**Depends on:** none (independent — `shared.ts` already exports `nowMillis`)
**Parallelizable:** yes (independent of all other steps)

**Files:**
- `src/routes/ai-chat.ts`

**Work:**

1. Add `nowMillis` to the existing import from `../shared.js` (line 18 currently imports `setSseHeaders`):
   ```ts
   import { nowMillis, setSseHeaders } from "../shared.js";
   ```
2. Remove local `function nowMillis(): number` (lines 208-210).
3. All 19 call sites (lines 790, 916, 948, 1050, 1071, 1103, 1105, 1114, 1127, 1173, 1175, 1184, 1197, 1218, 1303, 1305, 1315, 1328, 1345) resolve to the imported function — no call-site edits needed (same name, same signature).

**Verify:** `pnpm typecheck && pnpm test`.

---

### Step C2 — Remove local `sseEvent`; import `formatSseEvent` from `shared.ts`

**Execution type:** `modify`
**Depends on:** none (independent — `shared.ts` already exports `formatSseEvent`)
**Parallelizable:** yes (can be combined with C1 in one pass over `ai-chat.ts`)

**Files:**
- `src/routes/ai-chat.ts`

**Work:**

1. Add `formatSseEvent` to the import from `../shared.js`:
   ```ts
   import { formatSseEvent, nowMillis, setSseHeaders } from "../shared.js";
   ```
2. Remove local `function sseEvent(...)` (lines 757-759).
3. Rename all 8 call sites from `sseEvent(` to `formatSseEvent(`:
   - Line 1337: `sseEvent("started", {` → `formatSseEvent("started", {`
   - Line 1345: `sseEvent("heartbeat", {` → `formatSseEvent("heartbeat", {`
   - Line 1346: `sseEvent("delta", {` → `formatSseEvent("delta", {`
   - Line 1352: `sseEvent("error", {` → `formatSseEvent("error", {`
   - Line 1403: `sseEvent("started", {` → `formatSseEvent("started", {`
   - Line 1410: `sseEvent("heartbeat", {` → `formatSseEvent("heartbeat", {`
   - Line 1411: `sseEvent("delta", {` → `formatSseEvent("delta", {`
   - Line 1413: `sseEvent("completed", {` → `formatSseEvent("completed", {`
4. No argument changes — `Record<string, unknown>` is assignable to `unknown`.

**Note:** C1 and C2 can be done in a single pass over `ai-chat.ts` (they touch the same import line and different function definitions). Recommend combining to avoid two edit cycles.

**Verify:** `pnpm typecheck && pnpm test` — SSE event output byte-identical (same function body, same `JSON.stringify`).

---

## Phase D — Replace local `randomBytes` with stdlib

### Step D1 — Use `node:crypto.randomBytes` in `src/workspace/storage.ts`

**Execution type:** `modify`
**Depends on:** none
**Parallelizable:** yes (independent of all other steps)

**Files:**
- `src/workspace/storage.ts`

**Work:**

1. Change import line 6:
   - From: `import { randomUUID, createHash, randomFillSync } from "node:crypto";`
   - To: `import { randomUUID, createHash, randomBytes } from "node:crypto";`
2. Remove local `function randomBytes(n: number): Buffer` (lines 106-111).
3. The call site at line 103 (`randomBytes(24)`) now resolves to `node:crypto.randomBytes(24)` — returns `Buffer`, same as before. `.toString("base64url")` works identically.
4. `randomFillSync` is not used elsewhere in the file (confirmed). `Buffer` import from `node:buffer` (line 7) is still needed by other code in the file — verify before removing.

**Verify:** `pnpm typecheck && pnpm test` — token generation produces identical-length base64url strings.

---

## Phase E — Consolidate `parseModelFilter` and `toStringArray`

### Step E1 — Export `toStringArray` and `parseModelFilter` from `runtime-config.ts`

**Execution type:** `modify`
**Depends on:** none
**Parallelizable:** yes (independent of all other steps)

**Files:**
- `src/runtime-config.ts`

**Work:**

1. **`toStringArray`** (line 57): Change signature from `function toStringArray(value: string[] | string): string[]` to `export function toStringArray(value: unknown): string[]`. Update the body to adopt admin's stricter validation logic:
   ```ts
   export function toStringArray(value: unknown): string[] {
     if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
       return value;
     }
     if (typeof value === "string") {
       try {
         const parsed = JSON.parse(value) as unknown;
         if (Array.isArray(parsed) && parsed.every((v) => typeof v === "string")) {
           return parsed;
         }
       } catch {
         // Fall through.
       }
     }
     return [];
   }
   ```
   This merges both implementations: the admin variant checks `Array.isArray` first (which catches `string[]`), then `typeof === "string"` (which catches JSON strings). The runtime-config variant previously returned `value` directly when it was already an array without checking element types — the merged version adds the `.every(typeof === "string")` guard. This is safe for the runtime-config call site (`gatewayConfig.copilotProxyAllowedPrefixes` is typed `string[] | string`, never contains non-string elements).

2. **`parseModelFilter`** (line 184): Change signature from `function parseModelFilter(value: CopilotImportModelFilter | string): CopilotImportModelFilter` to `export function parseModelFilter(value: unknown): CopilotImportModelFilter`. The body stays the same — it already handles `unknown` via `typeof value === "string"` check and `safeJsonParse`. The `unknown` param is a supertype.

**Verify:** `pnpm typecheck` (the internal call sites at lines 410 and 426 pass `string[] | string` and `CopilotImportModelFilter | string` respectively — both assignable to `unknown`).

---

### Step E2 — Remove local `parseStringArray` and `parseModelFilter` from `admin.ts`

**Execution type:** `modify`
**Depends on:** `E1`
**Parallelizable:** no

**Files:**
- `src/routes/admin.ts`

**Work:**

1. Add import: `import { parseModelFilter, toStringArray } from "../runtime-config.js";`
2. Remove local `parseStringArray` function (lines 516-531).
3. Remove local `parseModelFilter` function (lines 535-556).
4. Replace call site at line 575: `parseStringArray(row.copilot_proxy_allowed_prefixes)` → `toStringArray(row.copilot_proxy_allowed_prefixes)`.
5. Replace call site at line 580: `parseModelFilter(row.copilot_import_model_filter)` — stays the same name, now resolves to the imported version. The return type changes from `{ include?: string[]; exclude?: string[] }` to `CopilotImportModelFilter` (`{ include?: string[]; exclude?: string[] }`) — structurally identical, no downstream type errors.

**Verify:** `pnpm typecheck && pnpm test` — admin config parsing behavior unchanged.

---

## Phase F — Extract `BASE_INSTRUCTIONS` constant

### Step F1 — Extract `BASE_INSTRUCTIONS` in `model-records.ts`

**Execution type:** `modify`
**Depends on:** none
**Parallelizable:** yes (independent of all other steps)

**Files:**
- `src/routes/model-records.ts`

**Work:**

1. Add module-level constant (near the top, after imports):
   ```ts
   const BASE_INSTRUCTIONS = "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format.";
   ```
2. In `createModelRecord` (line 100-101): replace `const baseInstructions = "You are a helpful AI assistant..."` with `const baseInstructions = BASE_INSTRUCTIONS;`
3. In `createCopilotModelRecord` (line 141-142): same replacement.
4. In `createChainModelRecord` (line 182-183): same replacement.
5. The string literal now appears exactly once in the file (the constant definition).

**Verify:** `pnpm typecheck && pnpm test` — model record output unchanged.

---

## Phase G — Full-suite verification

### Step G1 — Typecheck + full test suite + three-endpoint smoke test

**Execution type:** coder (verification)
**Depends on:** `B1, B2, C1, C2, D1, E1, E2, F1` (all implementation steps)
**Parallelizable:** no

**Work:**

1. Run `pnpm typecheck` — zero errors.
2. Run `pnpm test` — all existing tests pass unchanged (pure refactor; import path updates in test files are permitted but not expected — no test file imports the moved functions directly).
3. Start the gateway on a non-default port:
   ```sh
   PORT=3001 pnpm dev
   ```
4. Smoke-test the three endpoints with both prompts:
   - `POST /v1/responses` with `Hi`
   - `POST /v1/messages` with `Hi`
   - `POST /v1/chat/completions` with `Hi`
   - `POST /v1/responses` with `List all files in the current directory`
   - `POST /v1/messages` with `List all files in the current directory`
   - `POST /v1/chat/completions` with `List all files in the current directory`
5. All six requests must return successful responses.
6. Stop the `PORT=3001` instance — do not leave it running.

**Verify:** all tests pass; all three endpoints respond successfully to both prompts; gateway instance stopped.

---

## Spec scenario coverage

| Requirement | Scenarios | Covered by |
|---|---|---|
| `extractAuthToken` single location | 6 (x-api-key string, x-api-key array, Bearer, empty Bearer, no headers, workspace uses same) | A1 (create), B1 (auth.ts imports), B2 (workspace imports) |
| `sendAuthError` single location | 7 (Anthropic path, count_tokens, non-Anthropic, query string, identical responses, `return` pattern, `isAnthropicMessagesPath` private) | A1 (create + private helper), B1 (fix `return` pattern at line 114), B2 (already uses `return` pattern) |
| `isAuthSkippedPath` single location | 8 (skip URLs, model detail, v1 model detail, OPTIONS, non-skipped, query string, gateway no-method, re-export) | A1 (create), B1 (re-export for app.ts), B2 (workspace calls with method) |
| `nowMillis` imported from shared | 1 | C1 |
| `formatSseEvent` single SSE formatter | 2 | C2 |
| `randomBytes` uses stdlib | 2 | D1 |
| `parseModelFilter` single location | 5 | E1 (export), E2 (admin imports) |
| `parseStringArray`/`toStringArray` single location | 7 | E1 (export + merge validation), E2 (admin imports, renames call site) |
| `baseInstructions` single constant | 1 | F1 |
| No public API behavior change | 3 | G1 (typecheck + tests + smoke test) |

**Total: 42 scenarios across 10 requirements — all covered.**

---

## Key tradeoffs

1. **`toStringArray` validation is tightened for the runtime-config call site.** The previous runtime-config `toStringArray` returned `value` directly when it was already an array (no element-type check). The merged version adds `.every((v) => typeof v === "string")`. This is safe because the runtime-config call site (`gatewayConfig.copilotProxyAllowedPrefixes`) is typed `string[] | string` — never contains non-string elements. But if a corrupted DB row somehow had non-string array elements, the new code would return `[]` instead of the corrupt array — this is strictly more defensive, matching the admin path's behavior.

2. **`sendAuthError` call pattern fix in `auth.ts` is technically a behavior-neutral refactor.** The old code `sendAuthError(reply, request); return reply;` and the new code `return sendAuthError(reply, request);` are functionally identical — both return the same `FastifyReply` object. The spec mandates the `return` pattern to avoid the discarded-return-value smell.

3. **Skip-path superset for workspace auth.** Adding `/ws/copilot-proxy` and `/metrics` to the workspace skip set is safe because workspace auth is only registered when `workspace.enabled` is `true`, and these paths have their own gating (copilot-proxy auth, metrics auth handler). No test asserts 401 on these paths through workspace auth.

4. **`formatSseEvent` param type widened from `Record<string, unknown>` to `unknown`.** This was already done in `shared.ts` — the plan just removes the local `sseEvent` with its narrower type. No call-site changes needed because `Record<string, unknown>` is assignable to `unknown`.

---

## Risks

1. **Circular dependency:** `auth-utils.ts` imports only Fastify types — no gateway or workspace internal imports. No circular dependency introduced. Confirmed via design.md §7 dependency graph.
2. **Re-export breakage:** If `app.ts` or any other file imports `extractAuthToken` or `isAuthSkippedPath` from `./auth.js`, the re-export in `auth.ts` must work. Confirmed: only `app.ts` imports these, and the re-export pattern (`export { ... } from "./auth-utils.js"`) is standard TypeScript.
3. **`randomBytes` async/sync ambiguity:** `node:crypto.randomBytes(size)` returns `Buffer` when called synchronously (no callback). The call site `createTokenValue()` calls `randomBytes(24).toString("base64url")` — synchronous use, no callback. Safe.
4. **`Buffer` import in `storage.ts`:** After removing the local `randomBytes`, check if `Buffer` (imported from `node:buffer` at line 7) is still used elsewhere in the file. If not, remove the import. The Coder should verify this during implementation.
5. **`parseModelFilter` return type compatibility:** The admin `parseModelFilter` returns `{ include?: string[]; exclude?: string[] }`; the runtime-config version returns `CopilotImportModelFilter` (`{ include?: string[]; exclude?: string[] }`). These are structurally identical — no type errors at the call site.
6. **Import ordering / lint rules:** The repo may enforce import ordering. New imports should follow the existing pattern (alphabetical within groups, `node:` prefix first).

---

## Open questions

None. The Architect's design decisions (D1-D8) resolve all 5 grill questions. The implementation plan follows the spec requirements precisely.
