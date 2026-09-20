# Proposal — gateway-config-reload-observability

> **Reconciliation note (COM-758 #2).** This change is at the **Planner stage** —
> `plan.md` (already present) is the implementation plan. The implementation has
> **NOT landed on `develop`**: no `runtimeConfigLogger`, no
> `configReloadsTotal` / `gateway_config_reloads_total` counter, and no
> `initRuntimeConfigLogger` setter exist in `src/` (verified by grep). This change
> is therefore **left open** — its `tasks.md` checkboxes remain unchecked. This
> proposal + `tasks.md` are authored retroactively during reconciliation so the
> change is a well-formed OpenSpec artifact that validates; `plan.md` remains the
> detailed recipe. `skip_specs: true` — this is a pure additive observability
> change with no normative spec delta.

## Why

`refreshGatewaySettings` (`src/runtime-config.ts`) hot-reloads the reloadable
gateway-config knobs after admin writes, but a reload fires silently — there is
no log line and no metric distinguishing "a reload ran and changed fields"
from "a reload ran and changed nothing" from "no reload ran at all." During an
incident, an operator tuning a circuit-breaker threshold or `max_retries` via
`PATCH /admin/database` has no observability signal confirming the reload fired
and what it changed.

## What Changes (planned, not yet built)

1. **Logger plumbing (D1).** Mirror the established `initRepositoryLogger`
   pattern: add a `LoggerLike`-based `runtimeConfigLogger` (default
   `noopLogger`) + exported `initRuntimeConfigLogger(logger)` setter, wired
   from `server.ts` after `initRepositoryLogger(app.log)`. Keeps
   `refreshGatewaySettings`'s signature unchanged.

2. **Transition set + structured log (D2–D3).** In `refreshGatewaySettings`,
   snapshot the seven reloadable fields before mutating, build a
   `changedFields: Array<{ field, from, to }>` transition list, then emit a
   pino-style `runtimeConfigLogger.info({ changed, transitions }, "gateway
   config reloaded")` — object first, message second. Emit the noop event too
   (distinguish "no reload ran" from "reload ran, nothing changed"). No secrets
   logged (the reloadable subset contains none).

3. **Metric (D4).** Add a sixth `GatewayMetrics` instrument
   `gateway_config_reloads_total` (label `outcome: "applied" | "noop"`) on the
   singleton registry, incremented inside `refreshGatewaySettings`. Bounded
   cardinality — no per-field label.

4. **Call-site review (D5).** No change to when reloads fire; the
   bootstrap-calls-before-logger-wired caveat is documented in a comment.

## Impact (planned)

- **Code:** `src/runtime-config.ts`, `src/server.ts`, `src/metrics/collector.ts`,
  `tests/admin-config-refresh.test.ts`, `tests/metrics/collector.test.ts`.
- **Behavior:** additive observability only; no reload-trigger change, no
  response-shape change.

## Non-goals

- No per-field metric label (unbounded cardinality is forbidden).
- No logging of the raw `GatewayConfigView` row (it carries setup-bound fields).
- No spec delta (`skip_specs: true`).
