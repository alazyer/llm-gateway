# Implementation Plan — Upstream Surface Close-Out (COM-521, Stage 2/Planner)

Stage 2 plan for the Coder (Stage 3). Sequences the genuinely-remaining work for
the `upstream-surface` change into ordered, file-cited, dependency-aware steps.

## Scope reconciliation — what is actually open

The reconciled `tasks.md` marks §2.4, §7.1–7.4, §9.1–§9.3 as open. A fresh audit
of the working tree at `28ffedd` (branch `feat/upstream-surface-spec-artifacts`)
shows the **test portions of §2.4, §7.1, §7.2, §7.3, and §7.4 are already
implemented and passing** — the tasks.md checkboxes have not caught up. Confirmed
existing coverage:

- **§2.4** — `tests/responses-client.test.ts` and `tests/messages-client.test.ts`
  already cover non-stream, stream, HTTP-error (`UpstreamHttpError`), and
  timeout (`UpstreamTimeoutError` / 504) paths for both native clients.
- **§7.1** — `tests/capability-gating.test.ts` covers the `supportsStreaming` /
  `supportsTools` gate running before native transport selection for a
  `responses`-native AND an `anthropic-messages`-native model that is
  non-streaming / non-tool, plus the forward-when-satisfied case.
- **§7.2** — `tests/unknown-field-mode-passthrough.test.ts` covers `enforce`
  mode rejecting a passthrough `/v1/responses` request to a `responses`-native
  model with 400 **before** the native transport is called (plus the warn-mode
  and clean-passthrough cases).
- **§7.3** — `tests/upstream-error-rendering.test.ts` covers a native transport's
  `UpstreamHttpError` / `UpstreamTimeoutError` surfacing in the client surface's
  format via `sendRouteError` for all three surfaces, streaming included.
- **§7.4** — `tests/passthrough-diagonal.test.ts` block `"onStream406 gate —
  Task 4.5"` covers 406→non-stream fallback for a `chat-completions`-native
  Anthropic model AND 406→error (no fallback) for an `anthropic-messages`-native
  model.

**Therefore the only genuinely-remaining work is §9.1 + §9.2 + §9.3**: the
cross-family pivot-fallback observability (emit `log.warn` + `x-pivot-fallback:
true` header, flip the two existing "silent fallback" assertions, add absence
assertions on native/passthrough paths, and update the D5 design note).

The Coder should NOT re-create the §2.4/§7.1–§7.4 test files — they exist. The
steps below route the Coder to the single real implementation change (§9.1/§9.2
wiring) plus its test + doc consequences. §8.1–§8.2 (backward-compat + e2e
matrix) is the **Verifier's** Stage 4 job and is out of scope for the Coder.

## The cross-family fallback code site (§9.1 / §9.2 wiring point)

The silent cross-family pivot is resolved at the direct-model call site in
`src/routes/request-pipeline.ts:1023-1028`:

```ts
const clientSurface = surface.resolveClientSurface?.(selectedModel.upstreamSurface)
  ?? selectedModel.upstreamSurface;
const client = ctx.getClient(
  clientSurface === selectedModel.upstreamSurface
    ? selectedModel
    : { ...selectedModel, upstreamSurface: clientSurface },
);
```

`surface.resolveClientSurface` is overridden on the two surfaces that have a
cross-family pair (`src/routes/responses.ts`):

- `responsesSurface.resolveClientSurface` → returns `"chat-completions"` when the
  model's `upstreamSurface` is `"anthropic-messages"` (`responses.ts:860-861`).
- `anthropicSurface.resolveClientSurface` → returns `"chat-completions"` when the
  model's `upstreamSurface` is `"responses"` (`responses.ts:929-930`).

A pivot fallback is taken **iff** `clientSurface !== selectedModel.upstreamSurface`
AND `selectedModel.upstreamSurface` is `"responses"` or `"anthropic-messages"`
(i.e. it was a non-CC native surface pivoted to CC). `log` (from `ctx.log`,
bound at `request-pipeline.ts:829`), `request.id`, and `reply` are all in scope
at the override point. This site is reached by both the streaming and
non-streaming branches (the resolution happens once, before the `if (stream)`
branch at `:1057`), so wiring here covers both paths — set the header before the
branch and the log at the override.

## Implementation steps

### Step 1 — Wire §9.1 `log.warn` + §9.2 `x-pivot-fallback` header at the override site

In `src/routes/request-pipeline.ts`, immediately after the `clientSurface`
computation (`:1023`) and before `ctx.getClient` (`:1027`), detect the cross-family
pivot fallback and emit the observability signal:

- Condition: `clientSurface !== selectedModel.upstreamSurface` (a `resolveClientSurface`
  override fired) — equivalently the model's own `upstreamSurface` is `"responses"`
  or `"anthropic-messages"` and the resolved surface is `"chat-completions"`.
- §9.1: `log.warn({ requestId: request.id, clientSurface: surface.format,
  declaredUpstreamSurface: selectedModel.upstreamSurface, resolvedSurface:
  clientSurface, publicModel: selectedModel.name }, "Cross-family pivot fallback
  taken: native path skipped, routing through chat-completions pivot.")`.
- §9.2: `reply.header("x-pivot-fallback", "true")`. Keep always-on (no config
  flag) — the header is the cheapest reliable operator signal and config-flagging
  a v1 observability hook adds surface area for no gain; document this choice in
  the D5 note (Step 3). If the Coder finds a reason the header must be suppressible
  (e.g. a passthrough stream that already flushed headers), fall back to the
  `log.warn` alone being the asserted signal and note it — but the header is set
  before the `if (stream)` branch, so it is available on both paths.

**Files:** `src/routes/request-pipeline.ts` (modify, ~`:1023-1028`).
**execution_type:** modify.
**depends_on:** null.
**parallelizable:** false.

### Step 2 — Flip the two existing "silent fallback" assertions + rename the block

In `tests/cross-surface-translation.test.ts`, the describe block `"cross-family
pairs — silent pivot fallback (v1)"` (`:338`) and its two tests (`:339`, `:385`)
currently assert `expect(response.headers["x-pivot-fallback"]).toBeUndefined()`
(`:379`, `:421`). §9.1/§9.2 break that silence, so:

- Rename the describe block to `"cross-family pairs — pivot fallback is
  observable (v1)"` and update the two test titles + leading comments from
  "silently" to "with an observable signal".
- Flip both `x-pivot-fallback` assertions from `.toBeUndefined()` to
  `.toBe("true")`.
- Add a `log.warn` spy assertion to each test (the app harness already injects a
  logger via `createApp`/`makeConfig` — capture `log.warn` calls and assert one
  carries `resolvedSurface: "chat-completions"` and the model's declared surface).
  If the harness logger is not easily spied in this file, the header assertion
  alone satisfies §9.2's "header (or warn log)" clause — make the `log.warn` spy
  best-effort and prefer the header as the primary assertion.
- Leave the `x-upstream-surface-used` assertions as `.toBeUndefined()` (that
  header is not part of this change).

**Files:** `tests/cross-surface-translation.test.ts` (modify, `:338-431`).
**execution_type:** modify.
**depends_on:** ["1"].
**parallelizable:** false.

### Step 3 — Add absence assertions on native / passthrough paths

The `x-pivot-fallback` header must be **absent** when no pivot is taken. The
native/passthrough diagonal tests in `tests/passthrough-diagonal.test.ts` do not
currently assert this. Add `expect(response.headers["x-pivot-fallback"]).toBeUndefined()`
to:

- `"passthrough diagonal — /v1/responses → responses"` non-stream + stream tests
  (responses-native, diagonal → no pivot).
- `"passthrough diagonal — /v1/messages → anthropic-messages"` non-stream +
  stream tests (anthropic-messages-native, diagonal → no pivot).
- Optionally the `/v1/chat/completions → chat-completions` diagonal (CC-native,
  no pivot) for completeness.
- The `"onStream406 gate"` block: the 406→fallback case is a `chat-completions`-
  native Anthropic model (no cross-family pivot) → header absent; the 406→error
  `anthropic-messages`-native case is a diagonal passthrough → header absent.

Also confirm the CC-client→responses-upstream and CC-client→anthropic-messages-
upstream integration tests (`cross-surface-translation.test.ts:433`, `:495`) —
these are CC-client to a non-CC upstream, which is the **native pivot** path
(CC↔responses / CC↔anthropic translators, NOT the cross-family silent path), so
the header should be absent there too; add the assertion if not already present.

**Files:** `tests/passthrough-diagonal.test.ts` (modify), `tests/cross-surface-translation.test.ts` (modify, `:433-556` region).
**execution_type:** modify.
**depends_on:** ["1"].
**parallelizable:** true (independent of Step 2's edits to the same file — but
both Step 2 and Step 3 touch `cross-surface-translation.test.ts`, so the Coder
should land them in one pass to avoid merge friction; run sequentially in
practice).

### Step 4 — Update D5 design note + v2 migration path (§9.3, documentation)

In `openspec/changes/upstream-surface/design.md`, update the D5 design note
(cross-family fallback) to record:

- The fallback is **no longer silent in v1**: a `log.warn` and an
  `x-pivot-fallback: true` response header are emitted on the cross-family pivot
  path (§9.1/§9.2), wired at `src/routes/request-pipeline.ts` at the
  `resolveClientSurface` override site.
- The header is always-on (no config flag) — rationale noted above.
- v2 migration path: once direct Responses↔Anthropic translators are wired, the
  `resolveClientSurface` overrides are removed and the fallback stops firing;
  the `log.warn` / `x-pivot-fallback` signal going quiet is the audit marker that
  the migration is complete and the cross-family pairs are native.

Also tick the §9.1 / §9.2 / §9.3 checkboxes in
`openspec/changes/upstream-surface/tasks.md` once the Coder confirms Steps 1–3
pass.

**Files:** `openspec/changes/upstream-surface/design.md` (modify, D5 section),
`openspec/changes/upstream-surface/tasks.md` (modify, §9.1–§9.3 + optionally
re-confirm §2.4/§7.1–§7.4 checkboxes match the existing tests).
**execution_type:** modify.
**depends_on:** ["1", "2", "3"].
**parallelizable:** false.

## Local validation (Coder must run, all must pass)

1. `pnpm typecheck` — `tsc -p tsconfig.json --noEmit`.
2. `pnpm test` — `vitest run` (full suite; the modified + new assertions in
   `cross-surface-translation.test.ts` and `passthrough-diagonal.test.ts` must pass).
3. `openspec validate upstream-surface` — spec still validates (the change-local
   delta spec is untouched by this work; this is a regression guard).

§8.1 (route/translation/resilience suite unchanged against CC-defaulted models)
and §8.2 (the `Hi` + `List all files` × 3-endpoint e2e matrix on a
`chat-completions` config) are the **Verifier's Stage 4** acceptance criteria —
the Coder does NOT run them. `pnpm test` covers the unit/integration layer.

## Working-directory caveat

- Work in the **local working copy** at `~/Codes/Agentic/llm-gateway` (capital
  `A`). Do NOT run `multica repo checkout` (it re-fetches from `origin`, which
  sits behind the local `upstream-surface` work).
- Branch: create a new `feat/upstream-surface-impl` branch off
  `feat/upstream-surface-spec-artifacts` (`28ffedd`), or continue on
  `feat/upstream-surface-spec-artifacts` — either is acceptable.
- **No remote push.** Local commit only. Commit the plan artifact (this file) +
  the Step 1–4 changes locally; report the commit SHA + branch in the Coder's
  completion comment.
