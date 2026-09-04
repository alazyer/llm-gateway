## Base-branch precondition (Q1)

This change builds on the `gateway_config` DB singleton, `refreshRuntimeModels`, the circuit breaker, and the `admin-config-refresh.test.ts` acceptance gate — all of which were introduced by the `resilience-hardening` change. **Precondition:** `resilience-hardening` MUST be merged to `develop` before this change enters Stage 2/3. At the time of authoring, the develop HEAD `c0f7d83` already contains that merge ("Merge spec/resilience-hardening into develop (COM-544 Stage 5)"), so the cited files exist on `develop` in this repo cache and the acceptance gate is present; this change's feature branch `spec/gateway-config-hot-reload` is cut from `c0f7d83`. If a Planner/Coder finds the cited files absent on their base branch, `resilience-hardening` has not landed there yet — re-base against post-merge `develop` before proceeding. **All cited line numbers are approximate** (they reference the post-merge `develop` state as of `c0f7d83` and will drift as code moves); the Planner/Coder SHALL re-resolve each `file:line` reference against the actual base before implementing, and the spec deltas are normative regardless of exact line numbers.

## Why

`refreshRuntimeModels` (`src/runtime-config.ts:202`, approximate) hot-reloads the `models` and `modelChains` arrays in-place on the shared `AppConfig` reference after admin writes — every route plugin closes over the same `config` reference, so a model or chain edit takes effect without a restart. But it **explicitly does NOT refresh gateway-level fields** (see the comment at `runtime-config.ts:198`): `request_timeout_ms`, `max_retries`, `rate_limit_rpm`, the circuit-breaker thresholds, and the rest of the `gateway_config` DB singleton are read **once at bootstrap** by `applyDatabaseFallbackConfig` (`runtime-config.ts:233`) and never re-read.

So an operator who tunes a circuit-breaker cooldown, raises the rate limit, or changes `request_timeout_ms` / `max_retries` via `PATCH /admin/database` gets a 200 response and a row that reflects the new value in the DB — but the running gateway keeps using the old value until it is restarted. The admin write silently goes "live" only on the next boot. The in-flight `resilience-hardening` change added these settings (circuit-breaker thresholds, `rate_limit_rpm`, `rate_limit_map_max_entries`) to the `gateway_config` DB singleton but left them bootstrap-only, so the very resilience knobs operators most need to tune at runtime are the ones that require a restart to apply.

This is the worst kind of config gap: the admin API reports success and shows the updated value, the DB persists it, yet the runtime ignores it. An operator raising a rate limit during an incident, or loosening a circuit-breaker threshold to stop false trips, has no signal that their change did not take effect.

## What Changes

### 1. A new `refreshGatewaySettings` that re-reads reloadable gateway fields from the DB singleton

Add a `refreshGatewaySettings(config, env)` function in `src/runtime-config.ts` (sibling to `refreshRuntimeModels`) that re-reads the reloadable subset of the `gateway_config` DB singleton via `getGatewayConfig()` and mutates the shared `AppConfig` in-place — mirroring the existing model/chain refresh pattern (`config.field = dbValue`, atomic from JS's single-threaded perspective). The reloadable set is exactly the gateway-level fields that are read **per-request / per-call** through the shared `config` reference, not bound into a Fastify hook or constructor at setup time:

- `request_timeout_ms` → `config.requestTimeoutMs` (read per-call in `request-pipeline.ts:634,651,735` and `responses.ts:147`).
- `max_retries` → `config.maxRetries` (read per-call in `request-pipeline.ts:634,652,754,820` and `responses.ts:186`).
- `circuit_breaker_failure_threshold` → `config.circuitBreakerFailureThreshold` (read per-call in `responses.ts:187`).
- `circuit_breaker_cooldown_ms` → `config.circuitBreakerCooldownMs` (read per-call in `responses.ts:188`).
- `default_model` → `config.defaultModel` (read per-request in `request-pipeline.ts:294,341`).
- `health_probe_enabled` → `config.healthProbeEnabled` (read per-probe in `app.ts:347` `/healthz`).
- `health_probe_quorum` → `config.healthProbeQuorum` (read per-probe in `app.ts:396` `/healthz`).

Because every consumer reads `config.<field>` live (the route plugins close over the same mutable `config` reference passed to `createApp`), an in-place mutation in `refreshGatewaySettings` is immediately visible to the next request — no restart, no hook re-registration. `refreshGatewaySettings` SHALL be called from `applyDatabaseFallbackConfig` at bootstrap (so both paths share one reader, parity with how `refreshRuntimeModels` is called from bootstrap AND from admin writes) and from the `PATCH /admin/database` handler after a successful write.

**Refresh call order (Q2):** the shared `refresh()` closure SHALL call `refreshRuntimeModels` BEFORE `refreshGatewaySettings`. `config.upstreamBaseUrl` is model-derived (set from `config.models[0]?.baseUrl` inside `refreshRuntimeModels`/`applyDatabaseFallbackConfig`) and is owned by `refreshRuntimeModels`; `default_model` is a reloadable scalar owned by `refreshGatewaySettings`. Running the model refresh first guarantees `config.upstreamBaseUrl` is already current when `refreshGatewaySettings` writes `config.defaultModel`, so there is no window where `default_model` is new but `upstreamBaseUrl` reflects a stale model. (`default_model` and `upstreamBaseUrl` are independent values and neither reads the other, but the order removes the theoretical inconsistency for an operator who PATCHes both a model and `default_model` in interleaved writes.) `refreshGatewaySettings` SHALL NOT touch `config.upstreamBaseUrl`.

### 2. The admin `PATCH /admin/database` handler triggers the refresh

In `src/routes/admin.ts`, the existing `PATCH /admin/database` handler (`admin.ts:988`) persists the partial update via `updateGatewayConfig` and replies with the re-read row. Add a `refreshGatewaySettings(options.config, process.env)` call after `updateGatewayConfig` succeeds (before re-reading for the response), exactly as the model/chain handlers call `refresh()` after their writes. A single `refresh` closure that calls BOTH `refreshRuntimeModels` and `refreshGatewaySettings` is the clean shape — model/chain writes do not change gateway fields, and gateway-field writes do not change models/chains, but calling both is idempotent and keeps one refresh entry point. The handler already holds the shared `config` reference via `AdminRoutesOptions.config`, so no new wiring is needed.

### 3. Non-reloadable fields: `log.warn` + response signal when an admin write changes them

Several fields are **Fastify-hook-bound or constructor-bound at setup time** and cannot be hot-swapped without re-registering the hook or reconstructing the Fastify instance:

- `max_body_size_kb` → bound into the Fastify `bodyLimit` constructor option (`app.ts:210`).
- `cors_origin` → bound into `registerCorsHook` at setup (`app.ts:241`).
- `gateway_auth_token_env` / `gateway_auth_token` → the auth `onRequest` hook, the admin guard, and the rate-limit hook all capture `config.gatewayAuthToken` in closures at setup (`app.ts:167,178,300`; the admin guard at `app.ts:154`).
- `rate_limit_rpm` + `rate_limit_map_max_entries` → the rate-limit `onRequest` hook captures `rpm` and `maxEntries` in its closure at setup (`app.ts:73,88`); the `createIpRateLimiter` instance is constructed once.
- `copilot_proxy_*` (all) → captured into the `CopilotProxyTokenStore`, `CopilotProxyConnectionRegistry`, and the websocket plugin options at setup (`app.ts:203,207,478`).
- `workspace_enabled` → gates which hooks/register calls run at setup (`app.ts:284`).
- `copilot_import_enabled` / `copilot_import_model_filter` → gate plugin registration at setup (`app.ts:515`).

When a `PATCH /admin/database` request changes one of these fields, the gateway SHALL:

1. Persist the value to the DB (it takes effect on the next restart — this is already the case and stays).
2. Emit a `log.warn` naming the field and stating that a restart is required for it to take effect.
3. Surface a `restart_required` array in the `PATCH /admin/database` response body listing the non-reloadable fields changed in this request, so the operator's automation has a machine-readable signal (not just a log line).

**"Changed" definition (Q3):** the `restart_required` set is `{fields present in RESTART_REQUIRED_FIELDS} ∩ {fields whose newly-written value differs from the corresponding live in-memory config.<field> value as it was immediately before the PATCH}`. A no-op write — a restart-required field written with the same value it already held — SHALL NOT appear in `restart_required` and SHALL NOT emit a `log.warn`. The diff is against the live in-memory `config.<field>` (the value the running gateway is actually using), not against the pre-UPDATE DB row, because the in-memory value is what "is it live yet?" is asking about. (For restart-required fields the in-memory value equals the bootstrap value until a restart, so a repeated identical write is correctly a no-op.)

**GET shape consistency (Q4):** `GET /admin/database` SHALL also return `restart_required: []` (always an empty array — no write occurred on a GET). A stable response shape across GET and PATCH is cheaper for consumers than a field that appears only on PATCH (no strict-shape-validation surprise).

The `log.warn` and `restart_required` signal exist precisely because the admin API otherwise implies success. An operator must not have to discover via a stale rate limit during an incident that `rate_limit_rpm` is restart-bound.

### 4. Circuit-breaker threshold reload semantics: new entries only

The `CircuitBreaker` constructor takes `failureThreshold` and `cooldownMs` as `readonly` settings (`circuit-breaker.ts:82,86`, approximate), and `getCircuitBreaker` (`circuit-breaker.ts:218`, approximate) seeds a fresh breaker from the passed settings on first access **but an existing breaker keeps its own settings for the breaker's life** (the module doc at `circuit-breaker.ts:216`, approximate, already states "a config change takes effect on the next process restart, parity with the in-memory limiter"). This change makes the **in-memory `config.circuitBreakerFailureThreshold` / `config.circuitBreakerCooldownMs`** reflect the new DB values immediately (so new breaker entries created after the refresh use the new thresholds), but SHALL NOT reconfigure live breakers that already exist in the registry. Rationale: a live breaker's `consecutiveFailures`, `openedAt`, and half-open state were accumulated under the old threshold; retroactively changing the threshold mid-open could transition a breaker that was `open` under the old count to `closed`/`half-open` under the new count in surprising ways. New entries (new model identities, or the first request to a model identity created after the refresh) pick up the new settings. This is documented as the chosen semantics, not a gap — reconfiguring live breakers is an explicit non-goal.

**Operator signal for the new-entries-only contract (Q5):** `circuit_breaker_failure_threshold` and `circuit_breaker_cooldown_ms` are **reloadable**, so they do NOT appear in `restart_required` (that channel is strictly for restart-required fields and is not overloaded). When a PATCH changes either field, the handler SHALL emit a single `log.info` naming the field and stating the new-entries-only contract ("applies to new circuit-breaker entries only; existing open breakers keep their previous threshold until they recover or the process restarts"). This keeps the operator informed without adding a new response field — the additive-surface cost of a `reload_notes`/`applies_to` response field is not justified by the low operator reach of this edge case (a `log.info` plus the spec documentation is sufficient). If future operator feedback shows the signal is missed, a response field can be added then; it is not earned now.

## Capabilities

### New Capabilities

- `gateway-config-reload` — the new capability: defines which `gateway_config` fields are reloadable vs. restart-required, the `refreshGatewaySettings` contract (re-read from the DB singleton and mutate the shared `AppConfig` in-place), the admin-write trigger wiring, the non-reloadable `log.warn` + `restart_required` response signal, and the circuit-breaker threshold reload semantics (new entries only).

### Modified Capabilities

- `runtime-db-bootstrap` — modifies the existing "Runtime bootstrap SHALL be DB-authoritative" requirement to add the converse: after bootstrap, a `gateway_config` write SHALL be reflected in the live runtime config for the reloadable subset without a restart (closing the loop where bootstrap is DB-authoritative but post-bootstrap writes were bootstrap-only).

### Non-goals

- **Reconfiguring live circuit breakers** — existing breakers keep their constructor settings; only new entries use refreshed thresholds. (Documented; not a gap.)
- **Hot-swapping Fastify-hook-bound fields** (`max_body_size_kb`, `cors_origin`, auth token, rate limiter, copilot proxy, workspace enable, copilot import) — these remain restart-required; this change only adds the `log.warn` + `restart_required` signal so the operator knows. Re-registering hooks live is out of scope and would be a separate change.
- **Re-authoring specs owned by improvement #4 (spec-sync)** — the canonical `upstream-resilience`, `gateway-auth-hardening`, and `enhanced-health` specs are owned by the `resilience-hardening` in-flight change and the spec-sync change. This change deltas only `runtime-db-bootstrap` (the bootstrap/reload contract) and adds `gateway-config-reload`; it does not touch the resilience/auth/health specs.
- **Per-field validation or migration changes** — no schema change; the `gateway_config` columns already exist. This change only adds runtime reload behavior on top of the existing singleton.
- **Cross-instance propagation** — the shared `AppConfig` is per-process; a refresh on one gateway instance does not propagate to siblings. Parity with the in-memory rate limiter, token store, and circuit breaker (all per-process). Multi-instance reload coordination is a documented non-goal.

## Impact

- **Code**: `src/runtime-config.ts` (new `refreshGatewaySettings`, called from `applyDatabaseFallbackConfig` and exported for the admin handler); `src/routes/admin.ts` (`PATCH /admin/database` calls the refresh after a successful write, computes the `restart_required` list for changed non-reloadable fields, emits `log.warn` per non-reloadable change, extends the response body with `restart_required`); `src/config.ts` (no new fields — the existing `AppConfig` fields gain a "reloadable" classification in the spec, not in the type).
- **Specs**: new `openspec/specs/gateway-config-reload/spec.md`; MODIFIED delta to `openspec/specs/runtime-db-bootstrap/spec.md`.
- **Tests**: extend `tests/admin-config-refresh.test.ts` (the acceptance gate) with scenarios for the newly-reloadable fields (a `PATCH /admin/database` changing `request_timeout_ms` / `max_retries` / `circuit_breaker_failure_threshold` / `circuit_breaker_cooldown_ms` is reflected in the live config and in per-request behavior without a restart) and for the non-reloadable signal (a `PATCH` changing `max_body_size_kb` / `rate_limit_rpm` / `cors_origin` emits `log.warn` and returns the field in `restart_required`, and the live hook is NOT changed).
- **Risk**: low. The refresh mutates the same shared `config` reference the existing model/chain refresh already mutates; the per-request consumers already read `config.<field>` live. The only new behavior for non-reloadable fields is a log line and a response field — no behavior change to the hooks themselves. The circuit-breaker "new entries only" semantics matches the existing module doc, so no breaker changes behavior.
