# Tasks — gateway-config-reload-observability

> **Reconciliation note (COM-758 #2).** This change is at the Planner stage
> (`plan.md` is present). The implementation has **NOT landed on `develop`** —
> verified by grep: no `runtimeConfigLogger`, no `configReloadsTotal`, no
> `initRuntimeConfigLogger` in `src/` or `tests/`. All tasks below are left
> **unchecked** (open) to truthfully reflect the unimplemented state. The
> detailed step-by-step recipe is `plan.md`; this file is the
> requirement-aligned checklist mirror.

## Stage 1 — Metric (D4)

- [ ] 1.1 Add `gateway_config_reloads_total` Counter (label `outcome: "applied" | "noop"`) to `GatewayMetrics` (`src/metrics/collector.ts`) on the singleton registry. Update the module doc comment instrument count.
- [ ] 1.2 Update `tests/metrics/collector.test.ts`: bump the "exactly five instruments" assertion to six; add `gateway_config_reloads_total` to the expected names; add a focused `inc({ outcome })` reflection test.

## Stage 2 — Logger plumbing (D1)

- [ ] 2.1 Import the shared `LoggerLike` from `src/upstream/transport.ts`; add a module-level `runtimeConfigLogger` defaulting to a `noopLogger` + exported `initRuntimeConfigLogger(logger)` setter in `src/runtime-config.ts` (mirror `initRepositoryLogger`). Do not change `refreshGatewaySettings`'s signature.
- [ ] 2.2 Wire `initRuntimeConfigLogger(app.log)` in `src/server.ts` immediately after `initRepositoryLogger(app.log)`.

## Stage 3 — Transition set + log + counter (D2, D3, D5)

- [ ] 3.1 In `refreshGatewaySettings`, snapshot the seven reloadable fields before mutating; after mapping the DB row, build `changedFields: Array<{ field, from, to }>` comparing old vs new with `===` (with the `defaultModel` non-null-only rule). Apply mutations exactly as today.
- [ ] 3.2 Emit `runtimeConfigLogger.info({ changed: changedFields.map(c => c.field), transitions: changedFields }, "gateway config reloaded")` (pino-style, object first) on every call reaching the mutation block — including the noop event when `changedFields.length === 0`.
- [ ] 3.3 Increment `collectMetrics.configReloadsTotal.inc({ outcome: changedFields.length > 0 ? "applied" : "noop" })`.
- [ ] 3.4 Add a comment at the `applyDatabaseFallbackConfig:439` bootstrap call noting the bootstrap reload is intentionally silent when the logger is still the noop default (D5).

## Stage 4 — Unit tests

- [ ] 4.1 In `tests/admin-config-refresh.test.ts`: inject a stub logger via `initRuntimeConfigLogger(...)` and `collectMetrics.reset()` in `beforeEach`; restore the noop logger in `afterEach`.
- [ ] 4.2 Assert a changing reload logs once with `{ changed, transitions }` + the message, and increments the `applied` counter.
- [ ] 4.3 Assert a no-change reload logs `changed: []` and increments the `noop` counter with NO `applied` increment. Keep existing no-row/no-op assertions intact.

## Verification

- [ ] 5.1 `pnpm typecheck` clean.
- [ ] 5.2 `pnpm test` passes.
- [ ] 5.3 `openspec validate gateway-config-reload-observability` passes.
