## Context

The admin chain endpoints in `src/routes/admin.ts` fetch model information one model at a time inside loops. The repository layer (`src/db/repository.ts`) already has the correct precedent in `recalculateChainStatus()` (lines 679–725), which builds an `IN` clause with `sql.join()` and fetches all model statuses in a single query. This change extends that pattern to the admin chain CRUD handlers.

The repository uses the `RawSqlClient` interface (`src/db/raw-client.ts`) for dialect-agnostic query execution. Both SQLite and PostgreSQL support the `IN (...)` clause natively. The `sql.join()` helper from Drizzle ORM correctly parameterizes each value in the list, preventing SQL injection.

## Goals / Non-Goals

**Goals:**
- Eliminate the N+1 query pattern in all four admin chain endpoints (`GET /admin/chains`, `GET /admin/chains/:name`, `POST /admin/chains`, `PUT /admin/chains/:name`).
- Add a reusable batch-fetch repository function that can be used by any code needing to look up multiple models by name.
- Keep the external API response shapes identical.
- Keep error messages and HTTP status codes identical.

**Non-Goals:**
- No changes to `recalculateChainStatus()` — it already uses the correct pattern.
- No changes to the chain-models junction table or models table schema.
- No migration to Drizzle query builder.
- No changes to model CRUD endpoints (separate improvement).
- No changes to the `GET /admin/chains/:name/models` or `GET /admin/chains/:name/health` endpoints.

## Decisions

### D1. SQL `IN` clause (not JOIN)

**Chosen: Use `SELECT ... WHERE name IN (...)` with `sql.join()`.**

The batch-fetch function builds a parameterized `IN` clause using Drizzle's `sql.join()` helper — the same pattern already used in `recalculateChainStatus()` at `repository.ts:692`:

```ts
const inList = sql.join(names.map((n) => sql`${n}`), sql`, `);
const rows = await raw.all(sql`SELECT * FROM models WHERE name IN (${inList})`);
```

**Rationale:** A JOIN would require joining `models` ↔ `chain_models` ↔ `model_chains`, which couples the batch function to the chain schema. The `IN` clause is schema-agnostic — it works for any caller that has a list of model names, not just chain-related code. The `IN` clause is also what `recalculateChainStatus()` already uses, so the pattern is established and tested.

**Alternatives rejected:**
- *JOIN across `chain_models` and `models`*: Couples the batch function to chain-specific schema. Would require a different function for non-chain callers. Also harder to return a `Map` keyed by name when the JOIN produces per-chain-model rows.
- *Temporary table / CTE*: Over-engineered for the expected list sizes (typically 1–20 model names per chain, max ~100 across all chains).

### D2. Return type: `ModelRow[]` (not `Map`) for the core function

**Chosen: `getModelsByNames(names: string[]): Promise<ModelRow[]>` returns an array of `ModelRow`. A separate `getModelStatusesByNames(names: string[]): Promise<Map<string, string>>` returns a `Map` keyed by name → status.**

The core function returns the full `ModelRow[]` (like `getModelByName` returns `ModelRow | null`). Callers that need the full row (e.g., future use cases) get the complete data. The convenience wrapper `getModelStatusesByNames` builds the `Map` for the common admin-handler use case, where only `model.status` is needed.

**Rationale:** Two functions with different return shapes serves different needs:
- `getModelsByNames` — the general-purpose batch fetch, returns full rows (array is the natural SQL result shape).
- `getModelStatusesByNames` — the admin-handler convenience function, returns `Map<string, string>` for O(1) status lookups. This matches the existing `modelStatusByName: Map<string, string>` pattern already used in `chainRowToDetail()`.

**Alternatives rejected:**
- *Single function returning `Map<string, ModelRow>`*: Forces all callers to build a Map even when they want an array. The `getModelStatusesByNames` wrapper is trivial (a `.map()` over the array result).
- *Record<string, ModelRow>*: Less ergonomic than `Map` for TypeScript — `Record` requires type-narrowing on access, `Map` has `.get()` returning `T | undefined`.
- *Array with index lookup*: O(n) lookup per model name defeats the purpose of batching.

### D3. Location: `repository.ts` (not a new module)

**Chosen: Add both functions to `src/db/repository.ts`.**

The repository module is where all model query functions live (`getModelByName`, `getAllModels`, `getActiveModels`, `getModelsFiltered`, etc.). The new functions follow the same module-level free-function pattern. No new module is needed.

**Rationale:** Consistency with existing repository patterns. The module is already organized by entity (model functions, chain functions, gateway config functions). Adding to the model section keeps the code navigable.

### D4. Handle empty input gracefully

**Chosen: `getModelsByNames([])` returns `[]` without issuing a query. `getModelStatusesByNames([])` returns an empty `Map` without issuing a query.**

An empty `IN ()` clause is invalid SQL in both SQLite and PostgreSQL. Rather than constructing `WHERE name IN ()` and relying on the DB to error, the functions short-circuit on empty input.

**Rationale:** Defensive programming — a chain with zero models (edge case, but possible) would pass an empty array. Short-circuiting avoids a runtime SQL error and is more efficient than a network round trip that returns nothing.

### D5. Handle duplicate names in input

**Chosen: The function accepts duplicate names in the input array and returns each matching row once (SQL `IN` deduplicates implicitly).**

If `names = ["gpt-4", "gpt-4", "claude-3"]`, the SQL `IN` clause produces `WHERE name IN ('gpt-4', 'gpt-4', 'claude-3')`, which returns the `gpt-4` row once. The `Map` wrapper simply overwrites the duplicate entry with the same value. This is the correct behavior — no validation or deduplication is needed at the call site.

**Rationale:** The existing `recalculateChainStatus()` already passes model names from `chainModels.map((cm) => cm.model_name)` without deduplication, and this works correctly. The admin handlers' model lists may contain duplicates (e.g., the same model in different chains), and the SQL `IN` clause handles this naturally.

**Uniqueness guarantee:** The `models.name` column is the primary key on both dialects — `text("name").primaryKey()` in `src/db/schema/sqlite-tables.ts:34` (SQLite) and `src/db/schema/pg-tables.ts:33` (PostgreSQL). This means each model name maps to exactly one row. When a model appears in multiple chains, the `Map` has one entry for that name, and all chains' summaries correctly use the same status. There is no edge case where a model name could map to different rows in different contexts.

### D6. Missing models — omit from result (not `null` entries)

**Chosen: Missing models are simply absent from the result array (and absent from the `Map`). Callers detect missing models by checking `!map.has(name)` or `!rows.find(r => r.name === name)`.**

This matches the `recalculateChainStatus()` pattern, where `statusByName.get(name)` returns `undefined` for a missing model. The admin handlers' validation logic (`if (!model)` checks in POST/PUT) becomes `if (!modelStatusMap.has(m.model_name))` — same semantics, different lookup.

**Rationale:** Returning `null` entries in an array would require a sentinel pattern (`[ModelRow | null]`) that complicates the type signature. Omitting missing models is the natural SQL behavior (a row either matches or it doesn't) and is consistent with `recalculateChainStatus()`.

### D7. Batch fetch across all chains in `GET /admin/chains`

**Chosen: In the `GET /admin/chains` handler, collect all model names across all chains into a single flat array, issue one `getModelStatusesByNames()` call, then build per-chain summaries using the `Map`.**

This reduces the handler from O(chains × models) queries to exactly 2 queries:
1. `getChainsFiltered(filters)` — fetch all chains
2. `getChainModels()` per chain (still O(chains) queries for the junction table) OR a single batch query for all chain models

**Decision on `getChainModels` batching:** The `getChainModels()` calls are also O(chains), but they are simple single-key lookups on the `chain_models` junction table (indexed by `chain_name`). Batching these into a single query (`SELECT * FROM chain_models WHERE chain_name IN (...)`) is possible but is a separate optimization. For this change, we batch the **model status lookups** (the expensive N+1 pattern that calls `getModelByName` per model) and leave the `getChainModels()` calls as-is. The `getChainModels()` calls are each a single indexed query returning a small result set, so the overhead is dominated by the model-status N+1.

If the `getChainModels()` calls prove to be a bottleneck in practice, a follow-up change can add `getChainModelsForChains(chainNames: string[]): Promise<Map<string, ChainModelRow[]>>`.

**Rationale:** The issue description specifically targets the `getModelByName` N+1 pattern. The `getChainModels` calls are a different (smaller) N+1 that doesn't appear in the issue scope. Fixing one thing at a time keeps the change reviewable.

### D8. Batch validation reports first missing model (not all)

**Chosen: In POST and PUT handlers, batch validation iterates the requested model names in request-body order and returns a 400 error for the first missing model — matching the current loop's behavior exactly.**

The current code (e.g., `admin.ts:906–916`) iterates `body.models` in order, calls `getModelByName(m.model_name)` for each, and returns 400 on the first `!model` hit. The batch version calls `getModelsByNames(body.models.map(m => m.model_name))` once, builds a `Set<string>` of found names, then iterates `body.models` in the same order checking `!foundSet.has(m.model_name)`. The first miss triggers the identical 400 error with the same message format.

**Rationale:** The current loop returns on the first missing model, not all missing models. The batch version must produce the same error for the same input to avoid breaking tests that assert on specific error messages. Iterating in request-body order (not SQL result order, which is unspecified) ensures the same model name is reported as the current code would report.

**Alternatives rejected:**
- *Report all missing models at once*: Changes the error message format and breaks backward compatibility. Out of scope.
- *Don't iterate — just check if foundSet.size < requestedNames.length*: Loses the specific model name in the error message. The current code names the specific missing model.

### D9. POST/PUT validation result can be reused for response-build

**Chosen: The validation batch call result is reused for the response-build `modelStatusByName` Map. No second batch call is needed.**

In POST and PUT, the handler flow is: (1) validate models exist → (2) create/update chain models in DB → (3) build response with model statuses. The current code calls `getModelByName` twice per model — once for validation (step 1) and once for response-build (step 3). The current code also re-queries after the DB write.

With the batch approach, the validation call (`getModelsByNames` or `getModelStatusesByNames`) returns the model statuses. Since the chain create/update (step 2) writes to `model_chains` and `chain_models` tables — it does **not** modify the `models` table — the model statuses fetched in step 1 are still valid in step 3. The handler can cache the `Map<string, string>` from the validation call and reuse it for `chainRowToDetail()`.

**Rationale:** Chain creation/update inserts rows into `model_chains` (chain metadata) and `chain_models` (junction table). Neither operation touches the `models` table. Model statuses (`models.status` column) cannot change as a side effect of chain CRUD. Therefore, the validation batch result is a valid cache for the response-build. This eliminates the second batch call entirely, reducing POST/PUT from 2 batch queries to 1.

**Edge case — `recalculateChainStatus()`:** After chain model insertion, the handler calls `recalculateChainStatus(name)` (e.g., `admin.ts:953`). This function updates `model_chains.status` (the chain's aggregate status), not `models.status`. It reads model statuses internally via its own `IN` query. The handler's cached model-status Map is not affected by this call.

**Trade-off:** If a model's status changes between the validation call and the response-build (e.g., a concurrent admin request deactivates a model), the response would show the stale status. But the current code has the same race condition — it re-queries `getModelByName` after creation, and the status could have changed between validation and re-query. The batch approach doesn't make this worse.

## Risks / Trade-offs

- **SQL `IN` clause size limits**: PostgreSQL has no practical limit on `IN` clause size (it's limited by `max_query_length`, ~1GB). SQLite handles `IN` clauses with up to 999 parameters (or `SQLITE_MAX_VARIABLE_NUMBER`, typically 32766 in modern versions). For the expected scale (10–100 model names), this is a non-issue. If the gateway ever manages thousands of models, the function would need chunking — but that's a future concern.
- **Test coverage**: The batch function must be tested for edge cases (empty input, all-missing, partial-missing, duplicates). Existing admin endpoint tests verify the response shapes are unchanged.
- **Order preservation**: `getModelsByNames` does not guarantee the returned rows are in the same order as the input `names` array. Callers that need a specific order must sort the result or use the `Map` for lookup. This is not a concern for the admin handlers — they use the `Map` for O(1) lookup by name, not by index.
- **Dialect behavior**: `sql.join()` is Drizzle's built-in helper that works identically on both SQLite and PostgreSQL. The `IN` clause syntax is standard SQL. No dialect-conditional code is needed.

## Migration Plan

- **Feature branch**: `feat/admin-chain-n1-elimination`
- **Test gates**: `pnpm typecheck` and `pnpm test:unit` must pass. Existing admin endpoint tests verify response shape compatibility.
- **Deploy/rollback**: Pure refactor — no schema changes, no env changes, no API changes. Rollback is reverting the code.
- **Commit boundaries**: (1) Add batch functions to `repository.ts` with unit tests, (2) Refactor admin handlers to use batch functions, (3) Verify existing tests pass.
