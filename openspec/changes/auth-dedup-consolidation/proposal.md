## Why

Seven distinct duplication clusters span `src/auth.ts`, `src/workspace/auth.ts`, `src/shared.ts`, `src/routes/ai-chat.ts`, `src/workspace/storage.ts`, `src/runtime-config.ts`, `src/routes/admin.ts`, and `src/routes/model-records.ts`. Each pair/group is a pure copy-paste of the same logic with no behavioral divergence — but every future change to auth parsing, error formatting, config parsing, or the base-instructions string must be applied at 2–3 sites, and the two `auth.ts` modules have already begun to drift (different skip-path sets, different method signatures for the same job).

### Cluster 1 — auth token extraction (`extractAuthToken` / `extractWorkspaceToken`)

`src/auth.ts:38-72` and `src/workspace/auth.ts:21-53` are byte-identical ~30-line functions that parse `x-api-key` and `Authorization: Bearer` headers into a token string. Both handle string vs. array header variants the same way. The only difference is the name.

### Cluster 2 — auth error response (`sendAuthError`)

`src/auth.ts:79-99` and `src/workspace/auth.ts:161-181` are identical ~20-line functions that emit a 401 in either Anthropic-style (`{ type: "error", error: { ... } }`) or OpenAI-style (`{ error: { ... } }`) envelope depending on whether the request path is `/v1/messages` or `/v1/messages/count_tokens`. The workspace variant reimplements the Anthropic-path detection inline instead of calling a shared helper.

### Cluster 3 — auth-skipped path detection (`isAuthSkippedPath` / `isAuthSkippedRoute`)

`src/auth.ts:19-36` checks a `Set` of exact-skip URLs plus model-detail route segments. `src/workspace/auth.ts:133-159` checks the same model-detail segments but uses inline string comparisons instead of the `Set`, and additionally handles `OPTIONS` and `method` — a signature divergence (`(url: string)` vs `(url: string, method: string)`) that exists only because the gateway auth hook checks `OPTIONS` separately before calling `isAuthSkippedPath`, while the workspace auth hook folds it in.

### Cluster 4 — `nowMillis` local redefinition

`src/shared.ts:49-51` exports `nowMillis()`. `src/routes/ai-chat.ts:208-210` redefines an identical local `nowMillis()` instead of importing the shared one.

### Cluster 5 — `formatSseEvent` / `sseEvent` duplication

`src/shared.ts:53-55` exports `formatSseEvent(event, data: unknown)`. `src/routes/ai-chat.ts:757-759` defines a local `sseEvent(event, data: Record<string, unknown>)` with the same body. The only difference is the param type (`unknown` vs `Record<string, unknown>`) — the shared version's `unknown` is strictly more general and covers the local version's usage.

### Cluster 6 — `randomBytes` reimplemented

`src/workspace/storage.ts:106-111` defines a `randomBytes(n)` that allocates a `Buffer` and fills it with `randomFillSync`. Node.js `node:crypto` already exports `randomBytes(n)` with identical behavior — the local wrapper is a reimplementation of a stdlib function. The file already imports from `node:crypto` (`randomUUID`, `createHash`, `randomFillSync`).

### Cluster 7 — `parseModelFilter` and `parseStringArray` / `toStringArray` duplicated

`src/runtime-config.ts:184-198` and `src/routes/admin.ts:535-556` both define `parseModelFilter` with identical logic (accept object or JSON string, validate `include`/`exclude` string arrays, fall back to `{}`). The runtime-config version takes `CopilotImportModelFilter | string`; the admin version takes `unknown` — the `unknown` variant is strictly more general. Similarly, `src/runtime-config.ts:57-70` (`toStringArray`) and `src/routes/admin.ts:516-531` (`parseStringArray`) are the same JSON-or-array coercion with the same fallback, differing only in name and the admin variant's extra `typeof value === "string"` guard (which the runtime-config version handles via `Array.isArray` first, making them behaviorally equivalent).

### Cluster 8 — `baseInstructions` string repeated 3×

`src/routes/model-records.ts` lines 100-101, 141-142, and 182-183 each define the same `const baseInstructions = "You are a helpful AI assistant. Follow developer and user instructions, keep responses accurate, and prefer concise plain-text output unless the caller asks for a specific format."` literal.

## What Changes

Consolidate every duplicate into a single canonical location, eliminating the copy. No public API or behavior changes.

### Auth utilities → new `src/auth-utils.ts`

A new `src/auth-utils.ts` module becomes the single home for:
- `extractAuthToken(request)` — replaces both `extractAuthToken` in `auth.ts` and `extractWorkspaceToken` in `workspace/auth.ts`.
- `sendAuthError(reply, request)` — replaces both copies.
- `isAuthSkippedPath(url, method?)` — replaces `isAuthSkippedPath` in `auth.ts` and `isAuthSkippedRoute` in `workspace/auth.ts`. The `method` parameter is optional; when omitted, `OPTIONS` is not checked (preserving the gateway-auth call-site behavior where `OPTIONS` is handled before the call).

`auth.ts` and `workspace/auth.ts` import from `auth-utils.ts` and no longer define their own copies.

### `nowMillis` and `formatSseEvent` → `src/shared.ts` (already there)

Remove the local `nowMillis` from `ai-chat.ts:208-210`; import from `shared.ts`. Remove the local `sseEvent` from `ai-chat.ts:757-759`; import `formatSseEvent` from `shared.ts` and update call sites (or add a thin re-export alias if the name difference matters for call-site readability — see design.md §3).

### `randomBytes` → `node:crypto.randomBytes`

Replace the local `randomBytes` in `storage.ts:106-111` with a direct import `import { randomBytes } from "node:crypto"`. Remove `randomFillSync` from the import list (it is only used by the local `randomBytes`). The `Buffer` return type matches.

### `parseModelFilter` and `parseStringArray` / `toStringArray` → `src/runtime-config.ts`

`runtime-config.ts` is the canonical home for both functions (it already owns `parseModelFilter` and `toStringArray`). Export both from `runtime-config.ts`; `admin.ts` imports them and removes its local `parseModelFilter` and `parseStringArray`. The admin `parseModelFilter`'s `unknown` param type is adopted as the canonical signature (the runtime-config `CopilotImportModelFilter | string` variant is a subtype of `unknown`).

### `baseInstructions` → single constant in `model-records.ts`

Extract the repeated string literal to a module-level `const BASE_INSTRUCTIONS` in `model-records.ts`. The three `create*ModelRecord` functions reference the constant instead of re-declaring the literal.

## Capabilities

### New Capability

- `auth-dedup`: defines the single-source-of-truth contract for auth token extraction, auth error responses, auth-skipped path detection, SSE event formatting, `nowMillis`, `randomBytes`, `parseModelFilter`, `parseStringArray`/`toStringArray`, and `baseInstructions`. Each function SHALL exist in exactly one location; all former duplicate sites SHALL import from the canonical location.

## Impact

- **Code**: 1 new module (`src/auth-utils.ts`); 7 files modified (`auth.ts`, `workspace/auth.ts`, `shared.ts` [no change—already canonical], `ai-chat.ts`, `storage.ts`, `runtime-config.ts` [export additions], `admin.ts`, `model-records.ts`). No logic changes — pure deduplication.
- **APIs**: No API changes. All routes, request/response shapes, error formats, and HTTP headers remain identical.
- **Dependencies**: No new dependencies.
- **Config**: No config changes.
- **Tests**: Existing tests pass with import-path updates only. The test suite is the acceptance gate.
- **Non-goals**: unifying the gateway-auth and workspace-auth hook registration functions (they have different gating logic and different dependency shapes); consolidating `SKIP_AUTH_URLS` with the workspace skip set (they differ intentionally — the gateway set includes `/ws/copilot-proxy` and `/metrics`, the workspace set does not); changing the `formatSseEvent` param type from `unknown` to a narrower type.
