## Why

The admin chain endpoints (`GET /admin/chains`, `GET /admin/chains/:name`, `POST /admin/chains`, `PUT /admin/chains/:name`) exhibit a classic N+1 query pattern: for each chain, they fetch each constituent model by name individually in a loop via `getModelByName()`. With N chains × M models per chain, this produces O(N×M) database round trips on a single `GET /admin/chains` request. The same per-model loop appears in the detail, create, and update handlers.

**Affected code sites** (all in `src/routes/admin.ts`):

| Handler | Line | N+1 Pattern |
|---------|------|-------------|
| `GET /admin/chains` | 857–868 | Per chain: `getChainModels()` then per chain model: `getModelByName()` |
| `GET /admin/chains/:name` | 888–893 | Per chain model: `getModelByName()` to get status |
| `POST /admin/chains` | 906–916 (validation) + 957–963 (response build) | Per model in body: `getModelByName()`; then per chain model: `getModelByName()` |
| `PUT /admin/chains/:name` | 988–998 (validation) + 1030–1036 (response build) | Same pattern |

The `recalculateChainStatus()` function in `src/db/repository.ts:679–725` already demonstrates the correct batch pattern — it builds an `IN` clause with `sql.join()` and fetches all model statuses in a single query. The admin handlers do not follow this precedent.

## What Changes

- Add a batch-fetch repository function `getModelsByNames(names: string[]): Promise<ModelRow[]>` in `src/db/repository.ts` that fetches all models matching the given names in a single `SELECT ... WHERE name IN (...)` query, using the same `sql.join()` pattern already established in `recalculateChainStatus()`.
- Add a convenience wrapper `getModelStatusesByNames(names: string[]): Promise<Map<string, string>>` that returns a `Map` keyed by model name → status, for O(1) lookup at call sites that only need the status field.
- Refactor the four admin chain handlers in `src/routes/admin.ts` to replace per-model `getModelByName()` loops with a single batch call + `Map` lookup.
- **No API response shape changes** — the external JSON contract stays identical. This is purely a database access pattern optimization.

## Capabilities

### Modified Capabilities

- `persistence`: REQ-PERSIST-014 is added to require batch model lookups by name, eliminating N+1 queries in admin chain endpoints.
- `model-chain-config`: REQ-CHAIN-015 is added to require that chain list/detail/create/update handlers fetch model statuses in O(1) queries via batch functions.

## Impact

- **Code**: `src/db/repository.ts` (new `getModelsByNames` + `getModelStatusesByNames` functions), `src/routes/admin.ts` (4 handler refactors: lines ~853–870, ~873–896, ~899–966, ~969–1038).
- **APIs**: No external HTTP API changes. Response shapes are identical.
- **Tests**: Existing tests for admin chain endpoints must pass unchanged. New unit tests should verify the batch function returns correct results for existing names, missing names, and empty input.
- **Operations**: No env var changes, no deployment changes, no schema changes.
- **Performance**: `GET /admin/chains` with 10 chains × 5 models each goes from ~60 DB round trips to ~2 (one for chains, one for all model statuses). `GET /admin/chains/:name` with 10 models goes from ~12 round trips to ~2.

## Non-Goals

- No changes to the `GET /admin/chains/:name/models` or `GET /admin/chains/:name/health` endpoints (they are outside the scope of this improvement).
- No changes to `recalculateChainStatus()` — it already uses the correct batch pattern.
- No migration to Drizzle query builder — the raw `sql\`...\`` pattern remains.
- No changes to the `chain_models` junction table schema or the `models` table schema.
- No changes to error messages, HTTP status codes, or validation logic — only the data-fetching strategy changes.
- No changes to the model CRUD endpoints (`GET /admin/models`, `POST /admin/models`, etc.) — their N+1 patterns are addressed by separate improvements.
