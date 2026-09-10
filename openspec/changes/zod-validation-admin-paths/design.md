# Design — zod-validation-admin-paths

## Context

The gateway has three inference surfaces (Responses, Anthropic Messages, Chat Completions) and two admin route files (`admin.ts`, `admin-workspaces.ts`). The current validation state:

| Surface / route | Parser location | Validation method | `formatZodError` location |
|---|---|---|---|
| Responses | `request-parsers.ts:35–52,62–159` | Zod (`requestBodySchema`, `.passthrough()`) | `request-parsers.ts:329–336` |
| Anthropic Messages | `request-parsers.ts:161–182` | Manual `typeof` + `isRecordOrArray` | (uses `RouteError` directly, no `formatZodError`) |
| Chat Completions | `request-parsers.ts:184–218` | Manual `typeof` + `isRecordOrArray` | (uses `RouteError` directly, no `formatZodError`) |
| Admin (models/chains/config) | `admin.ts:163–280` | Zod (5 schemas, `parseBody` helper) | `admin.ts:255–261` |
| Admin workspaces | `admin-workspaces.ts:17–44` | Zod (5 schemas, inline `safeParse`) | `admin-workspaces.ts:350–356` |

Three independent `formatZodError` functions exist, each producing a slightly different prefix:
- `request-parsers.ts`: `"Invalid /responses request body: <path>: <msg>; ..."`
- `admin.ts`: `"Invalid request: <path>: <msg>; ..."`
- `admin-workspaces.ts`: `"Invalid request: <path>: <msg>; ..."`

The `admin.ts` and `admin-workspaces.ts` versions are already identical in format. The `request-parsers.ts` version differs only in the prefix (`"Invalid /responses request body:"` vs `"Invalid request:"`).

## Design decisions

### Decision 1: Migrate Anthropic Messages and Chat Completions parsers to Zod

**Decision:** replace the manual `typeof` / `isRecordOrArray` checks in `parseAnthropicMessagesRequest` and `parseChatCompletionsRequest` with Zod schemas.

**Rationale:** the Responses parser already demonstrates the pattern — a Zod schema with `.passthrough()`, `safeParse`, and `RouteError(400, formatZodError(...))` on failure. The Anthropic and CC parsers duplicate this logic with ad-hoc checks that produce generic error messages (`"Request body must be an object."`, `"Request body messages must be a non-empty array."`) without field-level detail. Zod schemas produce structured, field-level error messages for free (`"messages: Expected array, received string"`, `"model: Expected string, received number"`).

**Schema design — Anthropic Messages (`anthropicMessagesBodySchema`):**
```typescript
const anthropicMessagesBodySchema = z.object({
  model: z.string().optional(),
  messages: z.array(z.unknown()).min(1),
  system: z.union([z.string(), z.array(z.unknown())]).optional(),
  max_tokens: z.number().int().positive().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  stream: z.boolean().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.unknown().optional(),
  stop_sequences: z.array(z.string()).optional(),
}).passthrough();
```

**Schema design — Chat Completions (`chatCompletionsBodySchema`):**
```typescript
const chatCompletionsBodySchema = z.object({
  model: z.string().optional(),
  messages: z.array(z.unknown()).min(1),
  stream: z.boolean().optional(),
  temperature: z.number().optional(),
  top_p: z.number().optional(),
  max_completion_tokens: z.number().int().positive().optional(),
  user: z.string().optional(),
  metadata: z.record(z.string(), z.unknown()).optional(),
  stop: z.array(z.string()).optional(),
  tools: z.array(z.unknown()).optional(),
  tool_choice: z.unknown().optional(),
  parallel_tool_calls: z.boolean().optional(),
}).passthrough();
```

**Why `.passthrough()`:** the existing parsers spread the entire body into the normalized output (`{ ...body }`), preserving unknown fields for the translator's `unknown_field_mode` policy. `.passthrough()` preserves this behavior — unknown fields survive `safeParse` and are available in `parsed.data`.

**Why `z.array(z.unknown())` for `messages` instead of a deep message schema:** the current parsers do not validate message structure beyond "is a non-empty array." Deep validation of `AnthropicMessage` / `ChatMessage` (role enums, content variants, tool_calls shapes) is explicitly a non-goal — the translator and upstream own semantic validation. Adding deep message schemas would risk rejecting valid edge cases the current parser accepts, introducing a behavioral change beyond validation-error-quality improvement. `z.array(z.unknown()).min(1)` matches the current structural check exactly.

**Why `model` is optional:** the current parsers accept a missing `model` (it is resolved later by `normalizeOptionalString` and the model-resolution pipeline). Making `model` required would break requests where the model is resolved from the chain/default. The Responses parser already has `model: z.string().optional()`, so this is the established pattern.

**Post-parse normalization (unchanged):** after `safeParse`, the parsers SHALL run the same `normalizeOptionalString` logic on `model` and return the normalized object. The Zod schema replaces the structural check, not the normalization logic.

### Decision 2: Unify `formatZodError` into a shared utility

**Decision:** extract a single `formatZodError` function into a shared module and replace the three local copies.

**Location:** `src/routes/zod-error.ts` (a new leaf module with no dependencies beyond `zod`). This keeps the utility co-located with the route layer that uses it, avoids polluting `shared.ts` with a zod-specific concern, and follows the existing pattern of small focused modules in `src/routes/`.

**Unified format:**
```typescript
export function formatZodError(error: z.ZodError): string {
  const issues = error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.join(".") : "body";
    return `${path}: ${issue.message}`;
  });
  return `Invalid request: ${issues.join("; ")}`;
}
```

**Rationale for the prefix `"Invalid request:"`:** the `admin.ts` and `admin-workspaces.ts` versions already use this prefix. The `request-parsers.ts` version uses `"Invalid /responses request body:"` — surface-specific. The unified prefix drops the surface name because (a) the surface is already identified by the URL and the error-response envelope, and (b) a single format string simplifies testing — the test suite asserts against one prefix, not three. The surface's error envelope (`{ error: { message, type: "invalid_request_error" } }`) already provides context.

**Error envelope shape (unchanged):** the inference surfaces render validation errors via `RouteError(400, formatZodError(...))` → `sendRouteError(format)` → surface-native envelope. The admin routes render via `parseBody` → `reply.code(400).send({ error: { message: formatZodError(...), type: "invalid_request_error" } })`. These envelope shapes are already consistent across surfaces; only the `formatZodError` source changes.

### Decision 3: Preserve the `parseBody` helper in admin.ts

**Decision:** keep the `parseBody<T>(request, reply, schema)` helper in `admin.ts` as-is; only change the `formatZodError` it calls to the shared import.

**Rationale:** `parseBody` is a clean, typed wrapper — `schema.safeParse(request.body)`, 400 on failure, `parsed.data` on success. It is already used by every mutation route in `admin.ts`. No structural change is needed; the only delta is the `formatZodError` import.

**admin-workspaces.ts inline `safeParse` pattern:** the workspace routes use inline `safeParse` calls rather than a shared `parseBody` helper. This is a style difference, not a bug — the inline pattern is already consistent within the file. Unifying the two files' patterns is a non-goal; only the `formatZodError` import changes in `admin-workspaces.ts`.

### Decision 4: Non-goal — deep message/content validation

**Decision:** the Zod schemas for Anthropic Messages and Chat Completions validate structural shape (object, array-ness, type of scalar fields like `model`/`stream`/`temperature`), NOT deep message content.

**Rationale:** the current parsers do not validate message content, and adding deep validation risks rejecting valid edge cases. The translator and upstream API own semantic validation — if a message has an invalid role, the upstream returns an error that the gateway surfaces. Deep validation at parse time would create a maintenance burden (keeping Zod schemas in sync with upstream API evolution) and a regression risk (rejecting a valid request the upstream would accept). `z.array(z.unknown()).min(1)` for `messages` matches the current check exactly.

## Schema composition with existing Zod usage

The Responses parser's `requestBodySchema` (`request-parsers.ts:35–52`) is the reference implementation. The new schemas compose with it as peers — three independent schemas, one per surface, all using `.passthrough()`, all feeding into the shared `formatZodError` on failure:

```
requestBodySchema (Responses)          → safeParse → formatZodError → RouteError(400)
anthropicMessagesBodySchema (new)     → safeParse → formatZodError → RouteError(400)
chatCompletionsBodySchema (new)       → safeParse → formatZodError → RouteError(400)
```

The admin schemas (`admin.ts`, `admin-workspaces.ts`) are already in place and unchanged — they compose with the shared `formatZodError` via the `parseBody` helper or inline `safeParse`.

## Unknown-field handling: reject vs strip vs passthrough

**Decision: `.passthrough()` for all three inference-surface schemas.**

| Mode | Behavior | Used by |
|---|---|---|
| `.passthrough()` | Unknown fields preserved in `parsed.data` | All three inference surfaces (Responses already, Anthropic + CC new) |
| `.strip()` | Unknown fields removed from `parsed.data` | NOT used — would lose fields the translator needs |
| `.strict()` | Unknown fields cause validation failure | NOT used — the translator's `unknown_field_mode` owns this policy |

**Rationale:** the gateway has an explicit `unknown_field_mode` config per model (`warn` or `enforce`) that governs unknown fields. The parser must not preempt that policy — it must preserve unknown fields so the translator can apply the configured mode. `.passthrough()` is the only mode that preserves this behavior. `.strip()` would silently drop fields (data loss); `.strict()` would reject fields the translator is configured to warn about (policy conflict).

The admin schemas do not use `.passthrough()` — they use the default `.strip()` behavior. This is correct: admin payloads are typed configurations, not pass-through protocol messages. Unknown fields in a model-config payload are noise, not protocol extensions.

## Risks and edge cases

- **Error-message prefix change for Responses.** The Responses parser's `formatZodError` currently produces `"Invalid /responses request body: ..."`. After unification, it produces `"Invalid request: ..."`. This is a cosmetic change to the error message string; the HTTP status (400) and envelope shape are unchanged. **Mitigation:** any test asserting the old prefix string needs updating. The Planner SHALL enumerate affected tests in the implementation plan.

- **`z.array(z.unknown()).min(1)` vs current `Array.isArray(body.messages) || body.messages.length === 0`.** The Zod equivalent `.min(1)` produces error `"messages: Array must contain at least 1 element(s)"` instead of the current `"Request body messages must be a non-empty array."`. The error is more structured (field name + detail) but the wording changes. This is an improvement, not a regression.

- **`stream` validation on Anthropic Messages.** The current Anthropic parser does not validate `stream` type. The Zod schema adds `stream: z.boolean().optional()`, which would reject a non-boolean `stream` that the current parser silently accepts (it spreads the body). This is a tightening, but a correct one — a non-boolean `stream` is a client bug, and the upstream would reject it anyway. The Planner SHALL flag this as a minor behavioral change.

- **`tools` validation on Anthropic Messages.** The current Anthropic parser does not validate `tools` type. The Zod schema adds `tools: z.array(z.unknown()).optional()`, rejecting non-array `tools`. Same rationale as `stream` — a non-array `tools` is a client bug.

- **Shared utility import direction.** The new `src/routes/zod-error.ts` module imports only `zod` — no internal dependencies. It is imported by `request-parsers.ts`, `admin.ts`, and `admin-workspaces.ts`. No cycle is introduced.

- **Admin schemas unchanged.** The existing admin Zod schemas (`createModelSchema`, `updateModelSchema`, `createChainSchema`, `updateChainSchema`, `patchGatewayConfigSchema`, `createWorkspaceSchema`, `updateWorkspaceSchema`, `modelConfigSchema`, `createTokenSchema`, `updateMemberSchema`) are NOT modified. Only the `formatZodError` import changes in the admin files. This keeps the change focused on the inconsistency gap, not on re-litigating admin schema constraints.
