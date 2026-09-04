# gateway-config-reload Specification

## Purpose
Define which `gateway_config` DB singleton fields are hot-reloadable into the live runtime `AppConfig` after an admin write, the reload mechanism (`refreshGatewaySettings` re-reads the singleton and mutates the shared `AppConfig` in-place), the admin-write trigger wiring, the non-reloadable-field `log.warn` + `restart_required` response signal, and the circuit-breaker threshold reload semantics (new entries only). This closes the gap where `applyDatabaseFallbackConfig` reads the singleton once at bootstrap and post-bootstrap admin writes silently require a restart to take effect.

## ADDED Requirements

### Requirement: The gateway SHALL classify each `gateway_config` field as reloadable or restart-required
Each field of the `gateway_config` DB singleton SHALL be classified as **reloadable** or **restart-required** based on whether the gateway reads it live through the shared `AppConfig` reference at request/call time (reloadable) or captures it into a Fastify hook closure, a constructor option, or a plugin/store instance at `createApp` setup time (restart-required).

#### Scenario: Reloadable fields are read live through the shared config reference
- **WHEN** the gateway classifies `request_timeout_ms`, `max_retries`, `circuit_breaker_failure_threshold`, `circuit_breaker_cooldown_ms`, `default_model`, `health_probe_enabled`, and `health_probe_quorum`
- **THEN** each SHALL be classified **reloadable** because its value is read from `config.<field>` per-request/per-call (e.g. `ctx.config.requestTimeoutMs` in `request-pipeline.ts`, `options.config.circuitBreakerFailureThreshold` in `responses.ts`, `config.healthProbeEnabled`/`config.healthProbeQuorum` in `/healthz`)

#### Scenario: Restart-required fields are bound at setup time
- **WHEN** the gateway classifies `max_body_size_kb`, `cors_origin`, `gateway_auth_token_env`/`gateway_auth_token`, `rate_limit_rpm`, `rate_limit_map_max_entries`, all `copilot_proxy_*` fields, `workspace_enabled`, and `copilot_import_enabled`/`copilot_import_model_filter`
- **THEN** each SHALL be classified **restart-required** because its value is captured into a Fastify hook closure, the `Fastify({ bodyLimit })` constructor option, a plugin/store instance, or a setup-time registration branch at `createApp` and is NOT re-read per-request

### Requirement: A `refreshGatewaySettings` function SHALL re-read reloadable fields from the DB singleton and mutate the shared `AppConfig` in-place
The gateway SHALL provide a `refreshGatewaySettings(config, env)` function in `src/runtime-config.ts` that re-reads the `gateway_config` singleton via `getGatewayConfig()` and assigns each reloadable field onto the shared `config` object in-place (`config.requestTimeoutMs = row.request_timeout_ms`, etc.), mirroring the existing `refreshRuntimeModels` in-place mutation pattern. The function SHALL be called from `applyDatabaseFallbackConfig` at bootstrap (so bootstrap and post-bootstrap reload share one reader) and from the `PATCH /admin/database` handler after a successful write.

#### Scenario: refreshGatewaySettings reflects a config write in the live runtime without a restart
- **WHEN** an admin `PATCH /admin/database` updates `request_timeout_ms` from 30000 to 60000 and the handler calls `refreshGatewaySettings`
- **THEN** the shared `config.requestTimeoutMs` SHALL become 60000 immediately, and the next upstream call SHALL resolve its timeout from the refreshed value, with no server restart

#### Scenario: refreshGatewaySettings is called at bootstrap and after admin writes
- **WHEN** the gateway starts via `applyDatabaseFallbackConfig`
- **THEN** `refreshGatewaySettings` SHALL be invoked once so the reloadable fields are populated from the singleton, AND when `PATCH /admin/database` succeeds the handler SHALL invoke `refreshGatewaySettings` so the live config reflects the write

#### Scenario: A reloadable circuit-breaker threshold takes effect for new breaker entries
- **WHEN** an admin `PATCH /admin/database` changes `circuit_breaker_failure_threshold` from 5 to 3 and `refreshGatewaySettings` updates `config.circuitBreakerFailureThreshold` to 3
- **THEN** a `CircuitBreaker` created after the refresh for a model identity not yet in the registry SHALL be seeded with failureThreshold 3, AND any breaker already in the registry SHALL keep its constructor settings unchanged


#### Scenario: refreshRuntimeModels runs before refreshGatewaySettings in the shared refresh closure
- **WHEN** the shared `refresh()` closure runs (after a model/chain write or a gateway-config write)
- **THEN** `refreshRuntimeModels` SHALL run BEFORE `refreshGatewaySettings`, so the model-derived `config.upstreamBaseUrl` is current before the scalar `default_model` is written, and `refreshGatewaySettings` SHALL NOT touch `config.upstreamBaseUrl`
#### Scenario: A reloadable default model takes effect on the next request
- **WHEN** an admin `PATCH /admin/database` sets `default_model` to a new value and `refreshGatewaySettings` updates `config.defaultModel`
- **THEN** the next request that falls back to the default model SHALL resolve to the new `config.defaultModel` value without a restart

### Requirement: A `CircuitBreaker` SHALL keep its constructor settings for its lifetime; refreshed thresholds apply to new entries only
The gateway SHALL NOT reconfigure an existing `CircuitBreaker` instance when `refreshGatewaySettings` updates `config.circuitBreakerFailureThreshold` / `config.circuitBreakerCooldownMs`. Refreshed threshold/cooldown values SHALL apply only to breakers created after the refresh (new model identities entering the registry). Existing breakers retain the settings they were constructed with. Reconfiguring live breakers is an explicit non-goal.

#### Scenario: Existing open breaker is not closed by a lowered threshold
- **WHEN** a breaker for model identity M is `open` with `consecutiveFailures >= 5` under the old threshold 5, and an admin write lowers `circuit_breaker_failure_threshold` to 3
- **THEN** the breaker for M SHALL remain `open` with its existing cooldown, SHALL NOT transition to `closed` or `half-open` as a side effect of the threshold change, and SHALL only recover via its normal cooldown → half-open → probe path


#### Scenario: A circuit-breaker threshold change emits an info log, not a restart_required entry
- **WHEN** an admin `PATCH /admin/database` changes `circuit_breaker_failure_threshold` or `circuit_breaker_cooldown_ms`
- **THEN** the field SHALL NOT appear in `restart_required` (it is reloadable), the handler SHALL emit one `log.info` naming the field and stating the new-entries-only contract, and no new response field SHALL be added for this signal
#### Scenario: A new model identity after the refresh uses the new threshold
- **WHEN** an admin write lowers `circuit_breaker_failure_threshold` to 3 and a subsequent request targets a model identity not yet in the breaker registry
- **THEN** the freshly created breaker for that identity SHALL be seeded with failureThreshold 3

### Requirement: The `PATCH /admin/database` handler SHALL trigger refreshGatewaySettings after a successful write
After `updateGatewayConfig(partial)` succeeds, the `PATCH /admin/database` handler in `src/routes/admin.ts` SHALL call `refreshGatewaySettings(config, env)` on the shared `AppConfig` reference before constructing the response, so the reloadable fields reflect the write. The handler MAY use a shared `refresh()` closure that also calls `refreshRuntimeModels` (idempotent).

#### Scenario: A model/chain write handler continues to refresh models, not gateway config
- **WHEN** a `POST /admin/models` or `PUT /admin/chains/:name` handler runs its existing `refresh()` closure
- **THEN** the models/chains arrays SHALL be rebuilt from the DB, and calling `refreshGatewaySettings` as part of the same closure SHALL be a no-op in effect (gateway_config unchanged), so the two reload domains do not interfere

### Requirement: A write that changes a restart-required field SHALL log a warning and signal restart_required
When a `PATCH /admin/database` request changes one or more restart-required fields, the handler SHALL emit one `log.warn` per changed restart-required field stating that a restart is required for that field to take effect, and SHALL include a `restart_required` string array in the JSON response body listing every restart-required field changed in the request. The `restart_required` array SHALL be present and empty (`[]`) when no restart-required fields were changed.

#### Scenario: Changing the rate limit emits a warning and restart_required entry
- **WHEN** an admin `PATCH /admin/database` changes `rate_limit_rpm` from 60 to 120
- **THEN** the handler SHALL emit a `log.warn` naming `rate_limit_rpm` and stating a restart is required, SHALL include `rate_limit_rpm` in the `restart_required` response array, and the live rate-limit hook SHALL continue to enforce 60 RPM until a restart

#### Scenario: Changing the body-size limit emits a warning and restart_required entry
- **WHEN** an admin `PATCH /admin/database` changes `max_body_size_kb`
- **THEN** the handler SHALL emit a `log.warn`, SHALL include `max_body_size_kb` in `restart_required`, and the live Fastify `bodyLimit` SHALL remain the old value until a restart


#### Scenario: A no-op write to a restart-required field does not appear in restart_required
- **WHEN** an admin `PATCH /admin/database` writes `rate_limit_rpm` with the same value it already held in the live `config.rateLimitRpm`
- **THEN** the field SHALL NOT appear in `restart_required`, no `log.warn` SHALL be emitted for it, and "changed" SHALL be computed as `{RESTART_REQUIRED_FIELDS in partial} ∩ {fields whose new value differs from the live in-memory config.<field>}`

#### Scenario: GET /admin/database returns restart_required as an empty array
- **WHEN** a client sends `GET /admin/database`
- **THEN** the response SHALL include `restart_required: []` (no write occurred), matching the PATCH response shape for consumer consistency
#### Scenario: A reloadable-only write returns an empty restart_required array
- **WHEN** an admin `PATCH /admin/database` changes only reloadable fields (e.g. `request_timeout_ms`, `max_retries`)
- **THEN** the response SHALL include `restart_required: []`, no `log.warn` for restart-required fields SHALL be emitted, and the changed values SHALL be live in the runtime config immediately

#### Scenario: A mixed write reports only the restart-required subset
- **WHEN** an admin `PATCH /admin/database` changes both `request_timeout_ms` (reloadable) and `cors_origin` (restart-required)
- **THEN** `request_timeout_ms` SHALL be live in the runtime config immediately, `cors_origin` SHALL be persisted but NOT live (the registered CORS hook keeps the old origin), the response `restart_required` array SHALL contain `cors_origin` and SHALL NOT contain `request_timeout_ms`, and exactly one `log.warn` SHALL be emitted (for `cors_origin`)

### Requirement: Restart-required fields SHALL still be persisted so they take effect on the next restart
A `PATCH /admin/database` write that changes a restart-required field SHALL persist the value to the `gateway_config` singleton (so it takes effect on the next bootstrap) exactly as it does today. The `log.warn` and `restart_required` signal are additive to the existing persist behavior; they do not block or roll back the write.

#### Scenario: A restart-required field is persisted despite not being live
- **WHEN** an admin `PATCH /admin/database` changes `workspace_enabled` from false to true
- **THEN** the handler SHALL persist `workspace_enabled = 1` to the DB, SHALL emit a `log.warn` and include `workspace_enabled` in `restart_required`, the workspace hooks SHALL NOT be registered in the live process (setup-time branch already evaluated), and a subsequent restart SHALL register the workspace hooks from the persisted value
