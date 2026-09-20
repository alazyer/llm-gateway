# Plan — Gateway-config hot-reload observability

Light Track, no SDD. Planner-only (Stage 2): this document is the implementation
plan. No spec deltas, no implementation code below — it describes the change for
the Stage 3 Coder.

## Context

`refreshGatewaySettings` (`src/runtime-config.ts:365`) hot-reloads the reloadable
gateway-config knobs (`requestTimeoutMs`, `maxRetries`,
`circuitBreakerFailureThreshold`, `circuitBreakerCooldownMs`,
`healthProbeEnabled`, `healthProbeQuorum`, `defaultModel`) after admin writes,
mutating the shared `AppConfig` in place. It closes the "admin write silently
ignored until restart" gap. The remaining sharp edge: nothing records that a
reload happened or which fields transitioned. An operator tuning a
circuit-breaker threshold during an incident cannot tell from logs or metrics
that the reload fired or what changed — they must infer it from behavior.

This plan adds an **observable reload event**: a structured `log.info` on every
reload that actually changes a value, plus a Prometheus counter
`gateway_config_reloads_total` labeled by reload outcome (`applied` / `noop`),
reusing `src/metrics/collector.ts`. It does **not** change *when* reloads happen
— only their observability.

## Design decisions

### D1 — Logger plumbing: mirror `initRepositoryLogger`, do not thread a param

`runtime-config.ts` currently has no logger. `refreshGatewaySettings` has two
call sites with different logger reachability:

- `admin.ts:572` — has `app.log` (Fastify logger).
- `applyDatabaseFallbackConfig` (`runtime-config.ts:439`) — bootstrap path; no
  `app.log` in scope, called from `server.ts` before/around `createApp`.

Threading a `logger` parameter through `refreshGatewaySettings` would force a
signature change that ripples to `applyDatabaseFallbackConfig`, every caller of
it, and the existing unit tests (`tests/admin-config-refresh.test.ts` passes
`config, BASE_ENV` positionally today). That is disproportionate churn for one
log line.

**Decision:** mirror the established `initRepositoryLogger` pattern
(`src/db/repository.ts:57,65`): add a `LoggerLike` interface, a module-level
`runtimeConfigLogger` defaulting to a `noopLogger`, and an exported
`initRuntimeConfigLogger(logger)` setter wired from `server.ts` right after
`initRepositoryLogger(app.log)`. This keeps `refreshGatewaySettings`'s signature
unchanged, gives bootstrap (via the setter called before reloads) and the admin
path the same logger, and keeps the existing tests compiling without changing
every call.

Reuse the exported `LoggerLike` from `src/upstream/transport.ts:36`
(`export type { LoggerLike }` — already imported by `db/repository.ts:17`).
Its signature is **pino-style**: `info(context: unknown, message?: string)` —
the first arg is the context object, the second is the message string (this is
the Fastify/pino convention `log.info(obj, "msg")`). So the log call must be
`runtimeConfigLogger.info({ changed, transitions }, "gateway config reloaded")`
— object first, message second. Do **not** redefine a local interface; importing
the shared one guarantees `app.log` satisfies it structurally and keeps one
logger shape across the codebase.

### D2 — What counts as a "change"; compute a transition set

Before mutating, snapshot the current `config.<field>` values for exactly the
seven reloadable fields. After mapping the DB row, compare old vs new for each.
Build a `changedFields: Array<{ field: string; from: unknown; to: unknown }>`
list. Only fields that actually differ go in the list. Apply mutations as today
(no behavior change).

Comparison must use **deep/value equality for the `healthProbeQuorum` string
`"all"|"majority"`** (trivial `===`), and `===` for the numeric/boolean/string
fields. `defaultModel` is special: the reload only overrides when the DB column
is non-null (`runtime-config.ts:387`). So `defaultModel` is "changed" iff the
column is non-null AND differs from the current `config.defaultModel`. When the
column is null, `defaultModel` is **not** in the transition set (it is untouched,
not a no-op to report as changed-then-reverted).

### D3 — Log line shape (structured, secret-safe)

On every `refreshGatewaySettings` call that reaches the mutation block (row
present, non-null view):

- If `changedFields.length > 0`: `runtimeConfigLogger.info({ changed:
  changedFields.map(c => c.field), transitions: changedFields }, "gateway config
  reloaded")` — **object first, message second** (pino `LoggerLike` signature,
  D1). The `transitions` array carries `{ field, from, to }`. `from`/`to` are
  the **non-secret** field values (numbers, booleans, the `defaultModel` string,
  the `healthProbeQuorum` enum). The reloadable subset contains no secrets —
  `gatewayAuthTokenEnv` is NOT in the reloadable subset (it is setup-bound, see
  `runtime-config.ts:355-356`), so it is never logged. The env-var *name* is
  fine to log, but it is not in this subset anyway.
- If `changedFields.length === 0`: `runtimeConfigLogger.info({ changed: [],
  transitions: [] }, "gateway config reloaded")` — a `noop` event. **Decision:
emit the noop event too** (rather than silent), so an operator can confirm a
reload *fired and changed nothing* — this is the signal that distinguishes "no
reload ran" from "reload ran, nothing changed", which is exactly the gap this
issue closes. The counter label distinguishes `applied` vs `noop` for metric
alerting; the log line carries the field-level detail.

No values are logged beyond the seven reloadable fields. Do not log the raw DB
row or the full `GatewayConfigView` (it carries `gatewayAuthTokenEnv` and other
setup-bound fields outside the reloadable subset).

### D4 — Metric: `gateway_config_reloads_total` on `collectMetrics`

Add a sixth instrument to `GatewayMetrics` (`src/metrics/collector.ts`),
registered on the same singleton registry so `GET /metrics` exposes it:

```ts
this.configReloadsTotal = new Counter({
  name: "gateway_config_reloads_total",
  help: "Gateway-config hot-reloads, by reload outcome.",
  labelNames: ["outcome"],   // "applied" | "noop"
  registers: [this.registry],
});
```

Increment `collectMetrics.configReloadsTotal.inc({ outcome: "applied" })` on a
changing reload, `inc({ outcome: "noop" })` on a no-change reload. Do **not**
label by field name (unbounded cardinality — forbidden by the issue
constraints). Field-level detail lives only in the log line.

The existing metrics test (`tests/metrics/collector.test.ts:46`) asserts
"exactly five instruments" by name. The Coder must update that assertion to six
and add a focused test for the new counter (increment + label reflection via
`registry.getMetricsAsArray()`, mirroring the existing instrument tests). Also
update the collector module's top doc comment count reference ("five
gateway-specific instruments" → "six").

### D5 — Call-site review: do not change when reloads fire

Grep confirms two `refreshGatewaySettings` call sites:
`src/runtime-config.ts:439` (bootstrap via `applyDatabaseFallbackConfig`) and
`src/routes/admin.ts:572` (the `refresh()` closure after admin writes). Both
keep calling it exactly as today. The observability fires from *inside*
`refreshGatewaySettings`, so no call-site edits are needed for the event itself.
The only call-site-adjacent change is wiring `initRuntimeConfigLogger(app.log)`
in `server.ts` (D1) — that is a logger-init addition, not a reload-trigger
change.

**Bootstrap caveat to encode for the Coder:** `applyDatabaseFallbackConfig`
calls `refreshGatewaySettings` during bootstrap (line 439), *before*
`initRuntimeConfigLogger(app.log)` can run (the setter is wired in `server.ts`
during `createApp`/startup, after the DB fallback config is applied). At
bootstrap the logger is still the `noopLogger`, so the bootstrap reload emits no
log/metric. This is **acceptable and intended** — bootstrap is not an "admin
write during an incident"; it is the initial load, and logging it as a "reload"
would be noise (and the counter would count a startup as a reload). The
observability target is the *post-bootstrap admin write* path. The Coder should
note this in a comment near the bootstrap call so a future reader understands
why the bootstrap reload is silent. No code change needed beyond the comment.

If the Coder finds that `server.ts` actually applies the DB fallback *after*
`initRuntimeConfigLogger` is reachable, they may wire the setter earlier so
bootstrap also logs — but this is optional and must not reorder startup
sequence. The required behavior is: post-bootstrap admin reloads are observed.

## Implementation steps

```json
{
  "implementation_steps": [
    {
      "step": 1,
      "description": "Add the `gateway_config_reloads_total` Counter (labeled `outcome` of `applied`/`noop`) to the `GatewayMetrics` class, register it on the singleton registry, and export it. Update the module doc comment from 'five' to 'six' instruments. This is the metric the reload event increments; doing it first lets the logging step reference it.",
      "files": ["src/metrics/collector.ts"],
      "execution_type": "coder",
      "depends_on": null,
      "parallelizable": false
    },
    {
      "step": 2,
      "description": "Import the shared `LoggerLike` from `../upstream/transport.js` (it is the same type `db/repository.ts:17` imports; pino-style `info(context, message?)` signature). Add a module-level `runtimeConfigLogger` defaulting to a `noopLogger` (shape mirroring `db/repository.ts:46-51`), and an exported `initRuntimeConfigLogger(logger: LoggerLike)` setter mirroring `initRepositoryLogger` (`src/db/repository.ts:57,65`). Do not change `refreshGatewaySettings`'s signature.",
      "files": ["src/runtime-config.ts"],
      "execution_type": "coder",
      "depends_on": null,
      "parallelizable": true
    },
    {
      "step": 3,
      "description": "In `refreshGatewaySettings`, before mutating, snapshot the seven reloadable fields' current `config.*` values. After mapping the DB row, build a `changedFields` transition list (`{ field, from, to }`) comparing old vs new with `===` (with the `defaultModel` non-null-only rule from D2). Apply mutations exactly as today. Then emit (pino-style, object first): `runtimeConfigLogger.info({ changed: changedFields.map(c => c.field), transitions: changedFields }, \"gateway config reloaded\")`, and increment `collectMetrics.configReloadsTotal.inc({ outcome: changedFields.length > 0 ? \"applied\" : \"noop\" })`. Run for every call that reaches the mutation block (row present). Do not log secret or non-reloadable fields. Add a comment at the `applyDatabaseFallbackConfig:439` bootstrap call noting the bootstrap reload is intentionally silent when the logger is still the noop default (D5).",
      "files": ["src/runtime-config.ts"],
      "execution_type": "coder",
      "depends_on": ["1", "2"],
      "parallelizable": false
    },
    {
      "step": 4,
      "description": "Wire `initRuntimeConfigLogger(app.log)` in `server.ts` immediately after the existing `initRepositoryLogger(app.log)` call, so the admin-write reload path logs through the Fastify logger. Do not change any reload trigger or call site. Confirm the bootstrap ordering caveat (D5) holds or adjust the setter placement without reordering startup.",
      "files": ["src/server.ts"],
      "execution_type": "coder",
      "depends_on": ["2"],
      "parallelizable": false
    },
    {
      "step": 5,
      "description": "Unit tests in `tests/admin-config-refresh.test.ts` (the existing `refreshGatewaySettings unit` block): (a) inject a stub logger via `initRuntimeConfigLogger({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() })` (matches the transport `LoggerLike` shape) and `collectMetrics.reset()` in `beforeEach`, restoring the noop logger in `afterEach`; (b) a reload that changes values — assert the stub `info` was called once with first arg `{ changed: [...transitioned field names], transitions: [{field,from,to}] }` and second arg the message string, and assert `collectMetrics.configReloadsTotal` reflects an `applied` increment via `registry.getMetricsAsArray()`; (c) a reload where nothing changed — assert the `info` call carries `changed: []` (noop event per D3) and the counter reflects a `noop` increment with NO `applied` increment. Keep the existing no-row / no-op assertions intact.",
      "files": ["tests/admin-config-refresh.test.ts"],
      "execution_type": "coder",
      "depends_on": ["3"],
      "parallelizable": false
    },
    {
      "step": 6,
      "description": "Update `tests/metrics/collector.test.ts`: change the 'exactly five instruments' assertion to six and add `gateway_config_reloads_total` to the expected names list with `labelNames: [\"outcome\"]`. Add a focused test that `inc({ outcome: \"applied\" })` and `inc({ outcome: \"noop\" })` are reflected in `registry.getMetricsAsArray()` samples, mirroring the existing instrument tests.",
      "files": ["tests/metrics/collector.test.ts"],
      "execution_type": "coder",
      "depends_on": ["1"],
      "parallelizable": true
    }
  ]
}
```

## Risks

- **Bootstrap silent reload (D5):** the first `refreshGatewaySettings` call runs
  during `applyDatabaseFallbackConfig` before `initRuntimeConfigLogger` is
  wired, so it logs nothing and counts nothing. This is intended (bootstrap is
  not an incident-time reload) but the Coder must confirm `server.ts` ordering
  and document it; otherwise the counter undercounts if someone expects bootstrap
  counted.
- **Counter cardinality:** the `outcome` label has exactly two values
  (`applied`/`noop`) — bounded. The constraint forbids labeling by field name;
  field detail is log-only. The Coder must not be tempted to add a `field`
  label.
- **Secret leakage:** the reloadable subset contains no secrets, but the raw
  `GatewayConfigView` row DOES carry `gatewayAuthTokenEnv` (an env-var name,
  non-secret) and other setup-bound fields. The implementation must log only
  the seven transitioned reloadable fields, never the whole row. Reviewer should
  verify no `JSON.stringify(row)` or `gatewayAuthTokenEnv` leaks into the log.
- **Logger interface compatibility:** the shared `LoggerLike`
  (`src/upstream/transport.ts:29`, pino-style `info(context, message?)`) is
  already proven to accept `app.log` (`db/repository.ts` uses it the same way).
  Reusing it — not redefining a local interface — guarantees structural
  compatibility. The Coder must respect the **object-first** call order; a
  `(message, object)` call compiles (`unknown` first arg) but logs the string as
  context and drops the object, silently breaking observability.
- **Test isolation:** the new counter is on the module singleton
  `collectMetrics`; the `admin-config-refresh` tests must `collectMetrics.reset()`
  in `beforeEach` or prior-test counter state leaks. The metrics test file
  already `reset()`s; the refresh test does not today and must add it.

## Open questions

- None. `LoggerLike` is exported from `src/upstream/transport.ts:36` and reused
  by `db/repository.ts`; the Coder imports the same type. The bootstrap silent
  caveat (D5) is a noted decision, not an open question.
