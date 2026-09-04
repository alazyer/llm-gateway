# Design — gateway-config-hot-reload

## Decision 1: A separate `refreshGatewaySettings`, not an extension of `refreshRuntimeModels`

**Choice.** Add a new exported `refreshGatewaySettings(config, env)` in `src/runtime-config.ts` as a sibling to `refreshRuntimeModels`, rather than folding gateway-field reload into `refreshRuntimeModels`.

**Rationale.** `refreshRuntimeModels`'s own doc (`runtime-config.ts:198`) explicitly states gateway-level fields are intentionally NOT refreshed there — they are governed by the `gateway_config` singleton and are not changed by model/chain writes. Folding them in would violate that boundary and couple two independent reload domains (the models/chains tables vs. the `gateway_config` singleton) into one reader that reads from two DB sources on every refresh. A model `POST /admin/models` write should not re-read `gateway_config`, and a `PATCH /admin/database` write should not rebuild the models/chains arrays — but a single combined function would do both unconditionally. Separate functions let the admin handler call exactly what each route needs, and a thin `refresh()` closure in `admin.ts` can still call both when convenient (idempotent — a no-op re-read is cheap).

**Trade-off.** Two functions instead of one. Acceptable: each is small, the reader for `gateway_config` is a single `getGatewayConfig()` call, and the separation mirrors the existing separation between model/chain state and gateway-config state in the DB schema.

## Decision 2: `refreshGatewaySettings` mutates the shared `AppConfig` in-place

**Choice.** `refreshGatewaySettings(config, env)` does `config.requestTimeoutMs = row.request_timeout_ms;` etc., mutating the existing `config` object in-place — the same pattern `refreshRuntimeModels` uses (`config.models = models;`).

**Rationale.** Every consumer of these fields reads `config.<field>` live through the shared reference: `request-pipeline.ts:634` reads `ctx.config.requestTimeoutMs` per-call, `responses.ts:187` reads `options.config.circuitBreakerFailureThreshold` per-call, `app.ts:347` reads `config.healthProbeEnabled` per-probe, `app.ts:396` reads `config.healthProbeQuorum` per-probe. Because the route plugins close over the same `config` reference passed to `createApp` (see `app.ts:193` `const config: AppConfig = { ...options.config, ... }` and the spread into `routeOptions.config`), an in-place mutation is immediately visible to the next request. No re-registration, no hook swap, no new config object.

**Trade-off.** In-place mutation relies on the single-threaded JS event loop for atomicity — a property the existing model/chain refresh already relies on and the admin handler documents (`admin.ts:462` "Synchronous ... so the in-place array replacement is atomic from JS's single-threaded perspective"). No new concurrency hazard introduced.

## Decision 3: Reloadable classification is "read live through the shared `config` reference"

**Choice.** A field is classified **reloadable** iff its value is read through `config.<field>` at request/call time (not captured into a closure at setup). The reloadable set:

| DB column | `AppConfig` field | Live reader |
|---|---|---|
| `request_timeout_ms` | `requestTimeoutMs` | `request-pipeline.ts:634,651,735`; `responses.ts:147` |
| `max_retries` | `maxRetries` | `request-pipeline.ts:634,652,754,820`; `responses.ts:186` |
| `circuit_breaker_failure_threshold` | `circuitBreakerFailureThreshold` | `responses.ts:187` |
| `circuit_breaker_cooldown_ms` | `circuitBreakerCooldownMs` | `responses.ts:188` |
| `default_model` | `defaultModel` | `request-pipeline.ts:294,341` |
| `health_probe_enabled` | `healthProbeEnabled` | `app.ts:347` |
| `health_probe_quorum` | `healthProbeQuorum` | `app.ts:396` |

A field is **non-reloadable (restart required)** iff its value is captured into a Fastify hook closure, a constructor option, or a plugin/store instance at `createApp` setup time and not re-read per-request:

| DB column | Bound at | Why not reloadable |
|---|---|---|
| `max_body_size_kb` | `Fastify({ bodyLimit })` (`app.ts:210`) | Fastify constructor option |
| `cors_origin` | `registerCorsHook` (`app.ts:241`) | Hook registered at setup |
| `gateway_auth_token_env` / `gateway_auth_token` | auth hook, admin guard, rate-limit hook closures (`app.ts:167,178,300`) | `config.gatewayAuthToken` captured in closures |
| `rate_limit_rpm` | rate-limit hook closure (`app.ts:73`), `createIpRateLimiter` instance (`app.ts:85`) | `rpm` + limiter captured at setup |
| `rate_limit_map_max_entries` | `createIpRateLimiter` instance (`app.ts:88`) | `maxEntries` captured at setup |
| `copilot_proxy_*` (all) | `CopilotProxyTokenStore`, `CopilotProxyConnectionRegistry`, websocket plugin (`app.ts:203,207,478`) | Captured into instances at setup |
| `workspace_enabled` | gates hook registration (`app.ts:284`) | Setup-time branch |
| `copilot_import_enabled` / `copilot_import_model_filter` | gates plugin registration (`app.ts:515`) | Setup-time branch |

**Rationale.** This is a structural property of how each field is consumed, not a judgment call — the classification falls directly out of grepping the readers. The criterion is testable: "is the value read from `config.<field>` at request time, or captured at setup?"

**Trade-off.** `copilot_proxy_token_ttl_seconds`, `copilot_proxy_heartbeat_*`, `copilot_proxy_max_inflight_per_connection`, `copilot_proxy_allowed_prefixes`, and `copilot_proxy_require_token_auth` are all captured into instances at setup and so classified non-reloadable, even though some are "scalar settings" the issue text mentions loosely. The spec follows the structural rule, not the "scalar" heuristic — a scalar captured into a closure at setup is still non-reloadable. This is the more defensible line and avoids per-field special-casing.

## Decision 4: Circuit-breaker threshold reload = new entries only

**Choice.** `refreshGatewaySettings` updates `config.circuitBreakerFailureThreshold` and `config.circuitBreakerCooldownMs` in-place. New `CircuitBreaker` instances created after the refresh (via `getCircuitBreaker` for a model identity not yet in the registry) are seeded from the refreshed `config` values. Existing breakers in the registry keep their constructor settings — `refreshGatewaySettings` SHALL NOT call into the circuit-breaker registry to reconfigure live breakers.

**Rationale.** `CircuitBreaker.failureThreshold` and `cooldownMs` are `readonly` (`circuit-breaker.ts:82,86`); the `getCircuitBreaker` doc (`circuit-breaker.ts:216`) already states "an existing breaker keeps its own settings ... a config change takes effect on the next process restart." A live breaker's state (`consecutiveFailures`, `openedAt`, `halfOpenInFlight`) was accumulated under the old threshold; retroactively swapping the threshold mid-`open` could transition a breaker from `open` (count ≥ old threshold) to `closed` (count < new threshold) without a probe, bypassing the half-open recovery check. New-entries-only is the safe semantics and matches the existing documented behavior for the breaker. The in-memory `config` value is now live (so new entries get the new value immediately), which is the incremental improvement over the pre-change "restart required for any threshold change."

**Trade-off.** An operator who lowers the threshold from 5 to 3 will see new model identities open at 3 failures, but a model identity that already had a breaker at threshold 5 keeps operating at 5 until the process restarts. Documented as the chosen semantics; reconfiguring live breakers is a non-goal.

## Decision 5: Non-reloadable signal = `log.warn` + `restart_required` response array

**Choice.** When `PATCH /admin/database` changes one or more non-reloadable fields, the handler SHALL (a) emit one `log.warn` per changed non-reloadable field, of the form `"<field> changed but is not hot-reloadable; restart required for it to take effect"`, and (b) include a `restart_required: string[]` array in the JSON response body listing the non-reloadable fields changed in this request.

**Rationale.** The admin API today implies success for every persisted write. Without a signal, an operator who changes `rate_limit_rpm` during an incident has no indication the new limit is not live until they notice it is still 60 RPM under load. The `log.warn` gives a human-readable signal in the gateway log; the `restart_required` array gives automation a machine-readable signal to act on (alert, schedule a restart). Both are additive — they do not change the persist-or-200 behavior, only add the signal.

**"Changed" definition (Q3).** The `restart_required` set is `{fields present in RESTART_REQUIRED_FIELDS} ∩ {fields whose newly-written value differs from the corresponding live in-memory config.<field> value as it was immediately before the PATCH}`. A no-op write (a restart-required field written with the same value it already held) SHALL NOT appear in `restart_required` and SHALL NOT emit a `log.warn`. The diff is against the live in-memory `config.<field>` (what the running gateway is actually using), not the pre-UPDATE DB row — for restart-required fields the in-memory value equals the bootstrap value until a restart, so a repeated identical write is correctly a no-op.

**GET shape (Q4).** `GET /admin/database` SHALL also return `restart_required: []` (always empty — no write occurred). A stable shape across GET/PATCH is cheaper for consumers than a PATCH-only field. The `restart_required` field is therefore always present on both responses.

**Trade-off.** The response body of `PATCH /admin/database` (and GET) `AdminDatabaseInfo` gains a new `restart_required` field, always present (`[]` when no restart-required fields changed). Additive — existing consumers who ignore unknown fields are unaffected; consumers that strict-validate the shape now see a stable extra field on both verbs.

## Decision 6: One `refresh()` closure calls both `refreshRuntimeModels` and `refreshGatewaySettings`

**Choice.** The `admin.ts` `refresh()` closure (`admin.ts:464`) is extended to call both `refreshRuntimeModels(options.config, process.env)` and `refreshGatewaySettings(options.config, process.env)`. Model/chain handlers keep calling `refresh()`; the `PATCH /admin/database` handler calls `refresh()` (or `refreshGatewaySettings` directly) after a successful write.

**Rationale.** Both refreshes are idempotent and cheap (each is a single DB read + in-place assignment). A model write calling `refreshGatewaySettings` re-reads `gateway_config` for nothing, and a config write calling `refreshRuntimeModels` rebuilds the model/chain arrays for nothing — but both are no-ops in effect (the values are unchanged) and the cost is negligible. One entry point keeps the refresh discipline uniform and avoids the bug class of "this handler forgot to call the right refresh."

**Trade-off.** A wasted DB read per refresh on the non-mutating domain. Acceptable: `getGatewayConfig()` and `getModelsFiltered()` are point lookups on a singleton / small table, called only on admin writes (not per-request). If profiling later shows it matters, the closure can be split — but the spec does not mandate that.

**Call order (Q2).** Within the shared `refresh()` closure, `refreshRuntimeModels` SHALL run BEFORE `refreshGatewaySettings`. `config.upstreamBaseUrl` is model-derived and owned by `refreshRuntimeModels`; `default_model` is a reloadable scalar owned by `refreshGatewaySettings`. Running the model refresh first keeps `upstreamBaseUrl` current before the scalar `default_model` write, so an operator who interleaves a model write and a `default_model` PATCH never observes a window where `default_model` is new but `upstreamBaseUrl` reflects a stale model. `refreshGatewaySettings` SHALL NOT touch `config.upstreamBaseUrl`.

## Decision 7: Circuit-breaker new-entries-only signal is a `log.info`, not a response field (Q5)

**Choice.** `circuit_breaker_failure_threshold` and `circuit_breaker_cooldown_ms` are reloadable, so they do NOT appear in `restart_required` (that channel is strictly for restart-required fields and is not overloaded). When a PATCH changes either field, the handler SHALL emit one `log.info` naming the field and stating the new-entries-only contract ("applies to new circuit-breaker entries only; existing open breakers keep their previous threshold until they recover or the process restarts"). No new response field is added for this.

**Rationale.** The additive-surface cost of a `reload_notes`/`applies_to` response field is not justified by the low operator reach of this edge case (an operator tuning a breaker threshold is already looking at the config surface). A `log.info` plus the spec documentation is sufficient signal. If future operator feedback shows the signal is missed, a response field can be added then; it is not earned now.

**Trade-off.** A `log.info` is less prominent than a response field — an operator who never reads logs after a successful PATCH could miss the new-entries-only caveat. Accepted: the alternative (a second response field) fragments the response contract (`restart_required` for restart-required fields, `reload_notes` for reloadable-but-semantically-limited fields) and raises the consumer-integration cost for a narrow edge case.

## Open design questions (deferred)

- **`default_model` reload and `upstreamBaseUrl`.** `applyDatabaseFallbackConfig` sets `config.upstreamBaseUrl = config.models[0]?.baseUrl` (`runtime-config.ts:276`) — a derived value, not a `gateway_config` column. `refreshGatewaySettings` SHALL NOT touch `upstreamBaseUrl` (it is model-derived, owned by `refreshRuntimeModels` which already runs on model writes). `default_model` IS reloaded. No conflict: `default_model` and `upstreamBaseUrl` are independent.
- **`gateway_auth_token_env` → `gatewayAuthToken` resolution.** `applyDatabaseFallbackConfig` reads the env var named by `gateway_auth_token_env` to resolve `config.gatewayAuthToken` (`runtime-config.ts:291`). Because auth is hook-bound (non-reloadable), `refreshGatewaySettings` SHALL NOT attempt to re-resolve the token — it is classified non-reloadable and covered by the `log.warn` + `restart_required` signal. An operator rotating the auth token must restart (or the env var change requires a restart anyway). Documented.
