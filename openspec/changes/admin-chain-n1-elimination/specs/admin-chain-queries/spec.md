## ADDED Requirements

### Requirement: REQ-PERSIST-014: Batch model lookup by name
The repository layer SHALL provide a `getModelsByNames(names: string[]): Promise<ModelRow[]>` function that fetches all models matching the given names in a single SQL query using a parameterized `IN` clause. The function SHALL return an array of `ModelRow` objects — one per matching model, in unspecified order. Models that do not exist SHALL be absent from the result array (not `null`). When the input array is empty, the function SHALL return an empty array without issuing a database query.

The repository layer SHALL additionally provide a `getModelStatusesByNames(names: string[]): Promise<Map<string, string>>` convenience function that calls `getModelsByNames` and returns a `Map` keyed by model name → `status` string. When the input array is empty, the function SHALL return an empty `Map` without issuing a database query.

Both functions SHALL use `getRawSqlClient()` for database access, following the established repository pattern. The `IN` clause SHALL be built with Drizzle's `sql.join()` helper to ensure parameterization and SQL-injection safety, matching the pattern already used in `recalculateChainStatus()`.

**Rationale**: The admin chain endpoints call `getModelByName()` in a loop for each chain model, producing O(N×M) database round trips. A batch-fetch function reduces this to O(1) query. The `Map` return type enables O(1) name→status lookup at call sites, replacing the existing `modelStatusByName: Map<string, string>` pattern built via per-model loops. The `models.name` column is the primary key on both SQLite (`src/db/schema/sqlite-tables.ts:34`) and PostgreSQL (`src/db/schema/pg-tables.ts:33`), so each model name maps to exactly one row — a `Map` keyed by name is unambiguous even when the same model appears in multiple chains.

#### Scenario: Batch fetch returns all matching models in one query
- **WHEN** `getModelsByNames(["gpt-4", "claude-3", "llama-2"])` is called
- **AND** all three models exist in the database
- **THEN** the function SHALL return an array of 3 `ModelRow` objects
- **AND** exactly one SQL query SHALL be issued (not three)

#### Scenario: Batch fetch handles missing models gracefully
- **WHEN** `getModelsByNames(["gpt-4", "nonexistent-model"])` is called
- **AND** only `gpt-4` exists in the database
- **THEN** the function SHALL return an array containing exactly 1 `ModelRow` (for `gpt-4`)
- **AND** the missing model SHALL NOT appear as a `null` entry in the result

#### Scenario: Batch fetch with empty input does not query
- **WHEN** `getModelsByNames([])` is called
- **THEN** the function SHALL return an empty array `[]`
- **AND** no SQL query SHALL be issued to the database

#### Scenario: Batch fetch handles duplicate names
- **WHEN** `getModelsByNames(["gpt-4", "gpt-4", "claude-3"])` is called
- **AND** both models exist
- **THEN** the function SHALL return an array containing 2 `ModelRow` objects (one per unique model)
- **AND** the `gpt-4` row SHALL appear exactly once

#### Scenario: getModelStatusesByNames returns a Map for O(1) lookup
- **WHEN** `getModelStatusesByNames(["gpt-4", "claude-3"])` is called
- **AND** both models exist with statuses `active` and `inactive`
- **THEN** the function SHALL return a `Map` with entries `("gpt-4", "active")` and `("claude-3", "inactive")`
- **AND** `map.get("gpt-4")` SHALL return `"active"`
- **AND** `map.get("nonexistent")` SHALL return `undefined`

#### Scenario: getModelStatusesByNames with empty input does not query
- **WHEN** `getModelStatusesByNames([])` is called
- **THEN** the function SHALL return an empty `Map`
- **AND** no SQL query SHALL be issued to the database

#### Scenario: Batch fetch works on both SQLite and PostgreSQL
- **WHEN** the gateway runs with `DB_DIALECT=sqlite`
- **THEN** `getModelsByNames` SHALL execute a `SELECT * FROM models WHERE name IN (?, ?, ...)` query via the SQLite `RawSqlClient`
- **AND** the results SHALL be returned as `ModelRow[]`
- **WHEN** the gateway runs with `DB_DIALECT=postgres`
- **THEN** the same function SHALL execute the same SQL via the PostgreSQL `RawSqlClient`
- **AND** the results SHALL be returned as `ModelRow[]` without modification

### Requirement: REQ-CHAIN-015: Admin chain endpoints use batch model lookups
The four admin chain endpoints in `src/routes/admin.ts` SHALL use `getModelsByNames` or `getModelStatusesByNames` instead of per-model `getModelByName()` loops for fetching model status information. The N+1 query pattern (one `getModelByName` call per chain model) SHALL be eliminated from all four handlers.

**Specifically:**

1. `GET /admin/chains` (list) SHALL collect all model names across all chains, issue a single `getModelStatusesByNames` call, and build per-chain summaries using the returned `Map`. The handler SHALL NOT call `getModelByName` inside any loop.

2. `GET /admin/chains/:name` (detail) SHALL issue a single `getModelStatusesByNames` call with the chain's model names and build the `modelStatusByName` `Map` from the result. The handler SHALL NOT call `getModelByName` inside the chain-models loop.

3. `POST /admin/chains` (create) SHALL validate all referenced models exist using a single `getModelsByNames` call (or `getModelStatusesByNames`) instead of per-model `getModelByName` calls. The handler SHALL check the returned set/Map for each requested model name in request-body order and return a 400 error for the **first** missing model, matching the current loop's behavior exactly. The post-create response build SHALL use `getModelStatusesByNames` instead of per-model `getModelByName` calls.

4. `PUT /admin/chains/:name` (update) SHALL validate referenced models exist using a single `getModelsByNames` call (or `getModelStatusesByNames`) instead of per-model `getModelByName` calls. The handler SHALL check the returned set/Map for each requested model name in request-body order and return a 400 error for the **first** missing model, matching the current loop's behavior exactly. The post-update response build SHALL use `getModelStatusesByNames` instead of per-model `getModelByName` calls.

**Constraint**: The HTTP response shapes, status codes, and error messages SHALL NOT change. The only change is the data-fetching strategy — from O(N×M) per-model queries to O(1) batch queries.

**Rationale**: With N chains × M models per chain, the current `GET /admin/chains` handler issues 1 + N + N×M queries (1 for chains, N for chain-models per chain, N×M for model status per chain model). The batch approach reduces the model-status portion from N×M to 1 query. `GET /admin/chains/:name` with M models goes from M+1 model-status queries to 1.

#### Scenario: GET /admin/chains uses batch model lookup
- **WHEN** `GET /admin/chains` is called
- **AND** the database contains 3 chains with 5 models each
- **THEN** the handler SHALL issue at most 1 `getModelStatusesByNames` call for all model names across all chains
- **AND** the response shape SHALL be `{ chains: AdminChainSummary[] }` (unchanged)
- **AND** each chain summary SHALL contain the correct `active_models` count and `total_models` count

#### Scenario: GET /admin/chains/:name uses batch model lookup
- **WHEN** `GET /admin/chains/my-chain` is called
- **AND** the chain has 5 models
- **THEN** the handler SHALL issue 1 `getModelStatusesByNames` call with all 5 model names
- **AND** the handler SHALL NOT call `getModelByName` inside the chain-models loop
- **AND** the response shape SHALL be `{ chain: AdminChainDetail }` (unchanged)
- **AND** each model entry in the response SHALL contain the correct `status` field

#### Scenario: POST /admin/chains validates models in batch
- **WHEN** `POST /admin/chains` is called with a body containing 3 models
- **THEN** the handler SHALL validate all 3 models exist using a single `getModelsByNames` call
- **AND** the handler SHALL NOT call `getModelByName` in a loop for validation
- **AND** if any model does not exist, the handler SHALL return a 400 error with the same error message format as before
- **AND** the post-create response SHALL build `modelStatusByName` using `getModelStatusesByNames`

#### Scenario: PUT /admin/chains/:name validates models in batch
- **WHEN** `PUT /admin/chains/my-chain` is called with a body containing `models: [3 models]`
- **THEN** the handler SHALL validate all 3 models exist using a single `getModelsByNames` call
- **AND** the handler SHALL NOT call `getModelByName` in a loop for validation
- **AND** if any model does not exist, the handler SHALL return a 400 error with the same error message format as before
- **AND** the post-update response SHALL build `modelStatusByName` using `getModelStatusesByNames`

#### Scenario: Error behavior unchanged for missing models in POST
- **WHEN** `POST /admin/chains` is called with `models: [{ model_name: "nonexistent" }]`
- **THEN** the handler SHALL return HTTP 400 with `{ error: { message: "Model 'nonexistent' not found. Cannot add non-existent model to chain.", type: "invalid_request_error" } }`
- **AND** the error SHALL be detected via `!modelMap.has("nonexistent")` (or equivalent batch-check)

#### Scenario: Batch validation reports first missing model in request-body order
- **WHEN** `POST /admin/chains` is called with `models: [{ model_name: "alpha" }, { model_name: "nonexistent" }, { model_name: "beta" }]`
- **AND** `alpha` and `beta` exist but `nonexistent` does not
- **THEN** the handler SHALL return HTTP 400 referencing `nonexistent` — the first missing model in request-body order
- **AND** the error message SHALL be `Model 'nonexistent' not found. Cannot add non-existent model to chain.`
- **AND** the handler SHALL NOT report all missing models, only the first encountered in iteration order

#### Scenario: Error behavior unchanged for missing models in PUT
- **WHEN** `PUT /admin/chains/my-chain` is called with `models: [{ model_name: "nonexistent" }]`
- **THEN** the handler SHALL return HTTP 400 with the same error message and type as before
- **AND** the error SHALL be detected via batch lookup

#### Scenario: Response shape unchanged for GET /admin/chains
- **WHEN** `GET /admin/chains` is called
- **THEN** the response JSON SHALL have the same structure as before the change
- **AND** the `chains` array SHALL contain objects with `name`, `status`, `status_reason`, `status_changed_at`, `active_models`, `total_models`, `timeout_ms`, `max_retries`, `chain_timeout_ms` fields

#### Scenario: Response shape unchanged for GET /admin/chains/:name
- **WHEN** `GET /admin/chains/my-chain` is called
- **THEN** the response JSON SHALL have the same structure as before the change
- **AND** the `chain` object SHALL contain the summary fields plus a `models` array with `position`, `model_name`, `timeout_ms`, `max_retries`, `status` fields per entry
- **AND** the `chain` object SHALL contain an `updated_at` field

#### Scenario: Chain with zero models
- **WHEN** `GET /admin/chains/my-chain` is called for a chain with no models
- **THEN** the handler SHALL call `getModelStatusesByNames([])` or short-circuit
- **AND** the response SHALL contain `models: []` and `active_models: 0`
