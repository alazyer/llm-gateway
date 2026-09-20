# Design — auth-dedup-consolidation

## 1. The hard constraint: behavior preservation

Every change in this proposal is a mechanical deduplication with no logic change. The acceptance gate is the existing test suite passing with identical results; no new behavior is introduced and no existing behavior is removed. Unlike `maintainability-route-split-dedupe` (which normalized request-id header casing — a semantic no-op but still externally observable), this change has zero externally observable deltas: every function is a verbatim copy of its existing counterpart.

## 2. Where to place shared auth utilities

**Decision: new `src/auth-utils.ts` module, not `src/shared.ts`.**

### Rationale

`src/shared.ts` currently holds data-shape utilities (`isRecord`, `expectString`, `formatSseEvent`, `flattenChatMessageContentToText`) — functions that operate on plain values, not on Fastify request/reply objects. Auth utilities (`extractAuthToken`, `sendAuthError`, `isAuthSkippedPath`) depend on `FastifyRequest` and `FastifyReply` types and carry auth-domain semantics (skip-path sets, error-envelope format selection). Mixing them into `shared.ts` would couple the general-purpose utility module to Fastify auth concerns and make `shared.ts` a dumping ground.

A dedicated `src/auth-utils.ts` signals the domain boundary: "these are the auth helpers shared by the gateway and workspace auth hooks." Both `auth.ts` and `workspace/auth.ts` import from it; neither owns the canonical copy.

### Alternative considered: extend `src/auth.ts`

Rejected because `workspace/auth.ts` would then import from `auth.ts`, creating a cross-module dependency from the workspace subsystem into the gateway subsystem. `auth-utils.ts` is a peer shared module with no subsystem coupling.

### Alternative considered: extend `src/shared.ts`

Rejected as above — `shared.ts` is deliberately Fastify-agnostic for value utilities; auth functions need `FastifyRequest`/`FastifyReply`.

### `isAnthropicMessagesPath` placement (Q5 from Layer 2 grill)

`auth.ts:74-77` defines `isAnthropicMessagesPath` as a private helper. `workspace/auth.ts` inlines the same check. **Decision: `isAnthropicMessagesPath` is a private (non-exported) helper inside `auth-utils.ts`, used only by `sendAuthError`.** No other module consumes it (verified: grep across `src/` finds only `auth.ts:83` calling it, inside `sendAuthError`). It is not exported, so the Planner does not need to search for external import sites.

### `sendAuthError` call pattern (Q3 from Layer 2 grill)

The gateway auth hook (`auth.ts:114`) uses `sendAuthError(reply, request); return reply;` — discarding the return value. The workspace auth hook (`workspace/auth.ts:90,100,106,127`) uses `return sendAuthError(reply, request)`. **Decision: the spec mandates the `return sendAuthError(reply, request)` pattern for both hooks.** The gateway hook's two-line pattern is changed to the one-line pattern. This is a code-style fix, not a behavior change — `sendAuthError` mutates `reply` and returns it, so both patterns produce the same HTTP response. The Planner should update `auth.ts:114` from `sendAuthError(reply, request); return reply;` to `return sendAuthError(reply, request);`.

### `auth.ts` re-export strategy (Q4 from Layer 2 grill)

`src/app.ts:12` imports `{ extractAuthToken, isAuthSkippedPath, registerAuthHook }` from `./auth.js`. The `extractAuthToken` and `isAuthSkippedPath` imports must continue to resolve after `auth.ts` delegates to `auth-utils.ts`. **Decision: `auth.ts` re-exports `extractAuthToken` and `isAuthSkippedPath` from `auth-utils.ts`** (e.g., `export { extractAuthToken, isAuthSkippedPath } from "./auth-utils.js";`). This means `app.ts` does not need modification — its imports continue to resolve through the re-export. The Planner does not need to search for import sites beyond `auth.ts` and `workspace/auth.ts`; `app.ts` is covered by the re-export.

## 3. The `formatSseEvent` param type difference

**Decision: keep `formatSseEvent(event: string, data: unknown)` in `shared.ts`; remove the local `sseEvent` from `ai-chat.ts`.**

The local `sseEvent` in `ai-chat.ts` types `data` as `Record<string, unknown>`. The shared `formatSseEvent` types it as `unknown`. Since `Record<string, unknown>` is assignable to `unknown`, every call site that passed a `Record<string, unknown>` to `sseEvent` can pass the same value to `formatSseEvent` with no type error. The `unknown` param is strictly more general — no call-site changes are needed beyond the import swap and function rename.

### Name reconciliation

The local function is named `sseEvent`; the shared function is named `formatSseEvent`. Two options:

- **Option A:** Update all `sseEvent(...)` call sites in `ai-chat.ts` to `formatSseEvent(...)`. This is the clean approach but involves multiple call-site edits.
- **Option B:** Add a thin local alias `const sseEvent = formatSseEvent;` in `ai-chat.ts`. This minimizes diff size but introduces a non-canonical alias.

**Chosen: Option A.** The call-site rename is mechanical and eliminates the alias pattern. The Planner should note that all `sseEvent(...)` calls in `ai-chat.ts` become `formatSseEvent(...)` calls.

## 4. `isAuthSkippedPath` signature reconciliation

**Decision: `isAuthSkippedPath(url: string, method?: string): boolean` with optional `method` parameter.**

The gateway auth hook (`auth.ts`) calls `isAuthSkippedPath(request.url)` — no method. It checks `request.method === "OPTIONS"` separately before the call. The workspace auth hook (`workspace/auth.ts`) calls `isAuthSkippedRoute(request.url, request.method)` — with method, and folds the `OPTIONS` check into the function.

The unified function takes `method?` as an optional second parameter:
- When `method` is provided and is `"OPTIONS"`, returns `true` immediately (workspace behavior).
- When `method` is omitted, the `OPTIONS` check is skipped (gateway behavior — the gateway hook checks `OPTIONS` before calling).
- Path-based checks (skip set, model-detail routes) are identical regardless of `method`.

### Skip-set reconciliation

The gateway `isAuthSkippedPath` uses a `Set` (`SKIP_AUTH_URLS`) that includes `/healthz`, `/models`, `/v1/models`, `/ws/copilot-proxy`, and `/metrics`. The workspace `isAuthSkippedRoute` uses inline string comparisons for `/healthz`, `/models`, and `/v1/models` — it does NOT include `/ws/copilot-proxy` or `/metrics`.

**Decision: the unified function uses the `Set` (the superset).** Adding `/ws/copilot-proxy` and `/metrics` to the workspace skip set is safe: the workspace auth hook is only registered when `workspace.enabled` is `true`, and `/ws/copilot-proxy` and `/metrics` have their own gating. The gateway auth hook's behavior is unchanged (it already uses the `Set`).

## 5. `parseModelFilter` and `parseStringArray` / `toStringArray` placement

**Decision: both live in `src/runtime-config.ts`; `admin.ts` imports from there.**

### Rationale

`runtime-config.ts` is the module that owns the gateway-config mapping — it already defines `toStringArray` and `parseModelFilter` as internal helpers for `applyDatabaseFallbackConfig`. `admin.ts` reimplemented both as private helpers for its read/write path. Making them the same function means both the read path (`runtime-config.ts`) and the write/admin path (`admin.ts`) share one definition.

### Signature convergence

- `toStringArray(value: string[] | string): string[]` (runtime-config) vs `parseStringArray(value: unknown): string[]` (admin). The admin variant accepts `unknown`; the runtime-config variant accepts `string[] | string`. Since `string[] | string` is assignable to `unknown`, adopting `unknown` as the canonical param type is safe for both call sites.

  **Array element validation gap (Q1 from Layer 2 grill):** The runtime-config `toStringArray` returns `Array.isArray(value)` directly without checking that elements are strings — `toStringArray([1, 2, 3])` returns `[1, 2, 3]`. The admin `parseStringArray` uses `.every((v) => typeof v === "string")` — `parseStringArray([1, 2, 3])` returns `[]`. **Decision: adopt the admin's stricter `.every(typeof string)` validation as canonical.** Rationale: the runtime-config call site (`GatewayConfigView.copilotProxyAllowedPrefixes: string[] | string`) never passes a non-string array — the type is `string[] | string`, so the stricter check never rejects a value that the permissive check would accept at that call site. The admin call site passes `row.copilot_proxy_allowed_prefixes` which is `unknown` from a DB row and benefits from the stricter check. The unified function uses: `if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value;` as the first branch.

- `parseModelFilter(value: CopilotImportModelFilter | string)` (runtime-config) vs `parseModelFilter(value: unknown)` (admin). Same reasoning: `unknown` is the canonical param type.

  **Return type verification (Q2 from Layer 2 grill):** `CopilotImportModelFilter` is defined at `src/config.ts:365-368` as `{ include?: string[]; exclude?: string[] }` — exactly two optional fields, no extra required fields. This is structurally identical to the admin's inline return type `{ include?: string[]; exclude?: string[] }`. Admin call sites that destructure `{ include, exclude }` will not break.

**Decision: canonical signatures use `unknown` for both functions.** `runtime-config.ts` exports them; `admin.ts` imports them.

### Export visibility

Both functions are currently module-private (not exported) in `runtime-config.ts`. They SHALL be exported (`export function toStringArray(...)`, `export function parseModelFilter(...)`). The return type of `parseModelFilter` SHALL be `CopilotImportModelFilter` (the existing type from `config.ts`), which is structurally compatible with `{ include?: string[]; exclude?: string[] }` that admin.ts expects.

## 6. `randomBytes` replacement

**Decision: `import { randomBytes } from "node:crypto"` in `storage.ts`; remove `randomFillSync` from the import list.**

`storage.ts:6` currently imports `{ randomUUID, createHash, randomFillSync }` from `node:crypto`. The local `randomBytes` (line 106-111) allocates a `Buffer.alloc(n)` and fills it with `randomFillSync(buf)`. Node.js `crypto.randomBytes(n)` returns a `Buffer` of `n` random bytes — semantically identical, and the return type matches.

After the change, the import becomes `{ randomUUID, createHash, randomBytes }`. `randomFillSync` is not used anywhere else in the file.

### `Buffer` return type compatibility

`node:crypto.randomBytes(size: number)` returns `Buffer`. The local function returns `Buffer`. The call site `createTokenValue()` calls `.toString("base64url")` on the result — this works identically with the stdlib version.

## 7. Import strategy and circular dependency analysis

The dependency graph after consolidation:

```
auth-utils.ts → fastify (types only), auth-compare.js (none — not needed)
auth.ts       → auth-utils.ts, auth-compare.js, fastify
workspace/auth.ts → auth-utils.ts, auth-compare.js, ../entity.js, ./storage.js, fastify
shared.ts     → fastify (types only), contracts.js
ai-chat.ts    → shared.ts (nowMillis, formatSseEvent), ...
storage.ts    → node:crypto, node:buffer, drizzle-orm, db/client.js, ...
runtime-config.ts → config.js, db/repository.js, db/types.js
admin.ts      → runtime-config.ts (parseModelFilter, toStringArray), ...
model-records.ts → (no new imports — BASE_INSTRUCTIONS is module-local)
```

No circular dependencies are introduced:
- `auth-utils.ts` depends only on Fastify types — no gateway or workspace internal imports.
- `runtime-config.ts` has no dependency on `admin.ts` — the direction is `admin.ts → runtime-config.ts`.
- `shared.ts` does not import from `ai-chat.ts` — the direction is `ai-chat.ts → shared.ts`.

## 8. Sequencing

Leaf-first, each step leaves the test suite green:

1. **`auth-utils.ts`** — create the module with `extractAuthToken`, `sendAuthError`, `isAuthSkippedPath`, and private `isAnthropicMessagesPath`. Not wired yet; tests green (module unused).
2. **`auth.ts`** — replace local functions with imports from `auth-utils.ts`; re-export `extractAuthToken` and `isAuthSkippedPath` for `app.ts`; change `sendAuthError` call pattern to `return sendAuthError(reply, request)`. Tests green.
3. **`workspace/auth.ts`** — replace local functions with imports from `auth-utils.ts`. Tests green.
4. **`ai-chat.ts`** — remove local `nowMillis`, import from `shared.ts`; remove local `sseEvent`, import `formatSseEvent` from `shared.ts`, rename call sites. Tests green.
5. **`storage.ts`** — replace local `randomBytes` with `import { randomBytes } from "node:crypto"`; remove `randomFillSync`. Tests green.
6. **`runtime-config.ts`** — export `toStringArray` and `parseModelFilter` (change visibility only). Tests green.
7. **`admin.ts`** — remove local `parseStringArray` and `parseModelFilter`; import from `runtime-config.ts`. Tests green.
8. **`model-records.ts`** — extract `BASE_INSTRUCTIONS` constant; reference in all three `create*ModelRecord` functions. Tests green.
9. **Full verification** — typecheck + full test suite + three-endpoint smoke test.
