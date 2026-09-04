## 0. Base-branch precondition (Q1)

- [ ] 0.1 Verify `resilience-hardening` has landed to the base `develop` branch (the cited files `src/runtime-config.ts`, `src/upstream/circuit-breaker.ts`, `tests/admin-config-refresh.test.ts` and the `gateway_config` singleton columns MUST exist on the base). At authoring time, develop HEAD `c0f7d83` already contained this merge. If absent on the Planner/Coder base, re-base against post-merge `develop` before proceeding — this change cannot enter Stage 2/3 until `resilience-hardening` is on `develop`.
- [ ] 0.2 Re-resolve every cited `file:line` reference against the actual base before implementing; all line numbers in the spec are approximate and will drift.

# Tasks — gateway-config-hot-reload

> Stage 1 (Architect) artifacts only. These are requirement-aligned implementation tasks for the Planner (Stage 2) to refine and the Coder (Stage 3) to execute. The Architect does not implement.

## 1. `refreshGatewaySettings` in `src/runtime-config.ts`

- [ ] 1.1 Add exported `refreshGatewaySettings(config: AppConfig, env: NodeJS.ProcessEnv): void` as a sibling to `refreshRuntimeModels`. It SHALL re-read the `gateway_config` singleton via `getGatewayConfig()` and, if a row is present, assign each reloadable field in-place: `config.requestTimeoutMs = row.request_timeout_ms`, `config.maxRetries = row.max_retries`, `config.circuitBreakerFailureThreshold = row.circuit_breaker_failure_threshold`, `config.circuitBreakerCooldownMs = row.circuit_breaker_cooldown_ms`, `config.healthProbeEnabled = fromSqlBool(row.health_probe_enabled)`, `config.healthProbeQuorum = parseHealthProbeQuorum(row.health_probe_quorum)`. For `default_model`, set `config.defaultModel = row.default_model ?? <leave unchanged>` — preserve the existing "only override if non-null" stance from `applyDatabaseFallbackConfig:278`.
- [ ] 1.2 Call `refreshGatewaySettings(config, env)` from `applyDatabaseFallbackConfig` after the reloadable fields are initially assigned (so bootstrap and post-bootstrap reload share one reader), exactly as `refreshRuntimeModels` is called from bootstrap at `runtime-config.ts:275`.
- [ ] 1.3 Document the function with a JSDoc block stating: re-reads the reloadable subset of `gateway_config` and mutates the shared `AppConfig` in-place; called at bootstrap and after admin writes; does NOT refresh models/chains (that is `refreshRuntimeModels`) and does NOT touch restart-required fields (those are setup-bound; see `gateway-config-reload` spec).
- [ ] 1.4 Do NOT mutate `config.upstreamBaseUrl` in `refreshGatewaySettings` — it is model-derived and owned by `refreshRuntimeModels`. Do NOT re-resolve `config.gatewayAuthToken` from `gateway_auth_token_env` — auth is restart-required.
- [ ] 1.5 The shared `refresh()` closure SHALL call `refreshRuntimeModels` BEFORE `refreshGatewaySettings`, so the model-derived `config.upstreamBaseUrl` is current before the scalar `default_model` is written (Q2). `refreshGatewaySettings` SHALL NOT touch `config.upstreamBaseUrl`.

**Maps to:** Requirement "A `refreshGatewaySettings` function SHALL re-read reloadable fields..."; Decision 1, 2.

## 2. Admin `PATCH /admin/database` refresh wiring in `src/routes/admin.ts`

- [ ] 2.1 Extend the `refresh()` closure (`admin.ts:464`) to call both `refreshRuntimeModels(options.config, process.env)` and `refreshGatewaySettings(options.config, process.env)` (idempotent — Decision 6). Add the `refreshGatewaySettings` import.
- [ ] 2.2 In the `PATCH /admin/database` handler (`admin.ts:988`), after `updateGatewayConfig(partial)` succeeds and before re-reading for the response, call `refresh()` so the reloadable fields reflect the write in the live config.
- [ ] 2.3 Compute the `restart_required` string array: for each field in `RESTART_REQUIRED_FIELDS` that is present in the PATCH `partial`, compare the newly-written value to the live in-memory `config.<field>` value as it was immediately before the PATCH; include the field ONLY if the value differs (Q3 — no-op writes must NOT appear). Define a `RESTART_REQUIRED_FIELDS` set constant listing the restart-required DB column names (`max_body_size_kb`, `cors_origin`, `gateway_auth_token_env`, `rate_limit_rpm`, `rate_limit_map_max_entries`, `copilot_proxy_*`, `workspace_enabled`, `copilot_import_enabled`, `copilot_import_model_filter`) so the classification lives in one place and matches the spec table (Decision 3).

**Maps to:** Requirement "The `PATCH /admin/database` handler SHALL trigger refreshGatewaySettings..."; Decision 6.

## 3. Non-reloadable `log.warn` + `restart_required` response signal in `src/routes/admin.ts`

- [ ] 3.1 For each entry in `restart_required`, emit `app.log.warn(\`<field> changed but is not hot-reloadable; restart required for it to take effect\`)` (or equivalent message naming the field). One warn per changed restart-required field.
- [ ] 3.2 Extend the `PATCH /admin/database` response body (`AdminDatabaseInfo`) with a `restart_required: string[]` field, populated from the computed array. The field SHALL be present and `[]` when no restart-required fields changed.
- [ ] 3.3 Add `restart_required: string[]` to the `AdminDatabaseInfo` interface (`admin.ts:129`, approximate) with a JSDoc note. Both `GET /admin/database` and `PATCH /admin/database` SHALL return `restart_required` — GET always returns `[]` (no write occurred), PATCH returns the computed array (Q4: stable shape across GET/PATCH).

**Maps to:** Requirement "A write that changes a restart-required field SHALL log a warning and signal restart_required"; Decision 5.

## 3b. Circuit-breaker new-entries-only `log.info` in `src/routes/admin.ts`

- [ ] 3b.1 When a PATCH changes `circuit_breaker_failure_threshold` or `circuit_breaker_cooldown_ms` (reloadable fields — they do NOT appear in `restart_required`), emit a single `log.info` naming the field and stating: "applies to new circuit-breaker entries only; existing open breakers keep their previous threshold until they recover or the process restarts" (Q5, Decision 7). Do NOT add a response field for this.

**Maps to:** Requirement "A `CircuitBreaker` SHALL keep its constructor settings..."; Decision 7.

## 4. Extend `tests/admin-config-refresh.test.ts` (acceptance gate)

- [ ] 4.1 Add a `describe("Admin PATCH /admin/database → runtime config refresh")` block. Boot the app via the existing `bootApp()` helper (DB-sourced config, shared reference).
- [ ] 4.2 Scenario: `PATCH /admin/database` changing `request_timeout_ms` is reflected in the live config. After the PATCH, assert the shared `config.requestTimeoutMs` equals the new value and the old value is gone. (Reach the shared config via the same `applyDatabaseFallbackConfig`-built reference the app holds, or assert behaviorally via a per-request path that reads it.)
- [ ] 4.3 Scenario: `PATCH /admin/database` changing `max_retries` is reflected live; `circuit_breaker_failure_threshold` and `circuit_breaker_cooldown_ms` likewise.
- [ ] 4.4 Scenario: `PATCH /admin/database` changing `rate_limit_rpm` returns the field in `restart_required` and emits a `log.warn` (spy on `app.log.warn`); assert the live limiter is unchanged (the restart-required path). Repeat for `max_body_size_kb` and `cors_origin`.
- [ ] 4.5 Scenario: `PATCH /admin/database` changing only reloadable fields returns `restart_required: []` and emits no restart-required `log.warn`.
- [ ] 4.6 Scenario (circuit breaker new-entries-only): after lowering `circuit_breaker_failure_threshold` via PATCH, a `getCircuitBreaker` call for a NEW model identity is seeded with the lowered threshold; an existing breaker (created before the PATCH) keeps its original threshold. Use `getCircuitBreaker` / `resetCircuitBreakers` from `src/upstream/circuit-breaker.ts` (the test-only reset is already exported).
- [ ] 4.7 The existing model/chain refresh scenarios (the current `describe("Admin write → /v1/models refresh")` block) SHALL keep passing unchanged — behavior-preserving.

**Maps to:** All requirements; the `admin-config-refresh.test.ts` acceptance gate named in the issue.

## 5. Lint / typecheck / docs

- [ ] 5.1 Run `pnpm typecheck` (or the repo's type-check command) and fix any type errors introduced by the new function signature, the `restart_required` field, and the `RESTART_REQUIRED_FIELDS` constant.
- [ ] 5.2 Run `pnpm lint` and fix lint errors.
- [ ] 5.3 Run `openspec validate gateway-config-hot-reload` (or the repo's OpenSpec validation command) and ensure the change validates.
- [ ] 5.4 Update `CLAUDE.md` / README only if the reloadable-vs-restart-required classification belongs in operator docs — defer to Planner judgment; the spec is the source of truth.

**Maps to:** Quality gates (per CLAUDE.md global rules).

## Out of scope (non-goals — do NOT implement here)

- Re-registering Fastify hooks live for restart-required fields (`max_body_size_kb`, `cors_origin`, auth token, rate limiter, copilot proxy, workspace, copilot import).
- Reconfiguring live `CircuitBreaker` instances (new-entries-only is the chosen semantics — Task 1/4.6 document it).
- Cross-instance reload propagation (per-process `AppConfig`, parity with the in-memory limiter / breaker / token store).
- Schema/migration changes (the `gateway_config` columns already exist).
- Re-authoring the `upstream-resilience`, `gateway-auth-hardening`, or `enhanced-health` specs (owned by `resilience-hardening` / spec-sync #4).
