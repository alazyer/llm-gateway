# Tasks

## 1. Add batch-fetch repository functions

- [x] 1.1 Add `getModelsByNames(names: string[]): Promise<ModelRow[]>` to `src/db/repository.ts`: when `names` is empty, return `[]` without querying; otherwise build a parameterized `IN` clause using `sql.join(names.map((n) => sql\`${n}\`), sql\`, \`)`, execute `SELECT * FROM models WHERE name IN (...)` via `getRawSqlClient().all()`, and return the result as `ModelRow[]`; verify `pnpm typecheck`
- [x] 1.2 Add `getModelStatusesByNames(names: string[]): Promise<Map<string, string>>` to `src/db/repository.ts`: when `names` is empty, return `new Map()` without querying; otherwise call `getModelsByNames(names)`, then build and return a `Map` keyed by `row.name` → `row.status`; verify `pnpm typecheck`
- [x] 1.3 Export both functions from `src/db/repository.ts`; verify `pnpm typecheck`

## 2. Add unit tests for batch functions

- [x] 2.1 Add tests for `getModelsByNames`: (a) all names exist → returns all rows; (b) partial match → returns only existing rows, no null entries; (c) no match → returns empty array; (d) empty input → returns `[]` without querying; (e) duplicate names → returns each unique row once; verify `pnpm test:unit`
- [x] 2.2 Add tests for `getModelStatusesByNames`: (a) returns correct name→status Map; (b) missing models are absent from Map; (c) empty input → returns empty Map; verify `pnpm test:unit`

## 3. Refactor GET /admin/chains to use batch lookup

- [x] 3.1 In `src/routes/admin.ts` `GET /admin/chains` handler (lines ~853–870): import `getModelStatusesByNames`; after fetching all chains and their chain-models, collect all unique model names across all chains into a flat array; call `getModelStatusesByNames(allModelNames)` once; in the per-chain summary builder, look up each chain model's status from the returned `Map` instead of calling `getModelByName`; verify the `active_models` count is computed correctly from the Map; verify `pnpm typecheck`
- [x] 3.2 Verify existing `GET /admin/chains` tests pass unchanged; verify `pnpm test:unit`

## 4. Refactor GET /admin/chains/:name to use batch lookup

- [x] 4.1 In `src/routes/admin.ts` `GET /admin/chains/:name` handler (lines ~873–896): import `getModelStatusesByNames`; after fetching chain models, collect model names into an array; call `getModelStatusesByNames(modelNames)` once; build the `modelStatusByName` Map from the result instead of the per-model `getModelByName` loop; pass to `chainRowToDetail()` unchanged; verify `pnpm typecheck`
- [x] 4.2 Verify existing `GET /admin/chains/:name` tests pass unchanged; verify `pnpm test:unit`

## 5. Refactor POST /admin/chains to use batch lookup

- [x] 5.1 In `src/routes/admin.ts` `POST /admin/chains` handler (lines ~899–966): replace the per-model validation loop (lines ~906–916) with a single `getModelStatusesByNames(body.models.map(m => m.model_name))` call; build a `Set` of found names from the Map keys; iterate `body.models` in request-body order checking `!foundSet.has(m.model_name)`; return the same 400 error for the **first** missing model (matching current loop behavior); cache the `Map<string, string>` result for reuse in step 5.2; verify `pnpm typecheck`
- [x] 5.2 Replace the post-create `modelStatusByName` loop (lines ~957–963) with the cached `Map<string, string>` from step 5.1; since chain creation writes to `model_chains`/`chain_models` (not `models`), the cached model statuses are still valid; if the request body model names differ from the created chain model names (they should not — the body defines the chain models), fall back to `getModelStatusesByNames(createdModels.map(cm => cm.model_name))`; pass the Map to `chainRowToDetail()`; verify `pnpm typecheck`
- [x] 5.3 Verify existing `POST /admin/chains` tests pass unchanged (especially the 400 error for missing models — confirm the first missing model in request-body order is reported); verify `pnpm test:unit`

## 6. Refactor PUT /admin/chains/:name to use batch lookup

- [x] 6.1 In `src/routes/admin.ts` `PUT /admin/chains/:name` handler (lines ~969–1038): replace the per-model validation loop (lines ~988–998) with a single `getModelStatusesByNames(body.models.map(m => m.model_name))` call; build a `Set` of found names; iterate `body.models` in request-body order checking `!foundSet.has(m.model_name)`; return the same 400 error for the **first** missing model; cache the `Map<string, string>` result for reuse in step 6.2; verify `pnpm typecheck`
- [x] 6.2 Replace the post-update `modelStatusByName` loop (lines ~1030–1036) with the cached `Map<string, string>` from step 6.1; since chain update writes to `model_chains`/`chain_models` (not `models`), the cached model statuses are still valid; if `body.models` is not provided (models not updated), fall back to `getModelStatusesByNames(updatedModels.map(cm => cm.model_name))` for the existing chain models; pass the Map to `chainRowToDetail()`; verify `pnpm typecheck`
- [x] 6.3 Verify existing `PUT /admin/chains/:name` tests pass unchanged (especially the 400 error for missing models — confirm the first missing model in request-body order is reported); verify `pnpm test:unit`

## 7. Verify and clean up

- [x] 7.1 Run `rg -n 'getModelByName' src/routes/admin.ts` and confirm no `getModelByName` calls remain inside chain handler loops (only standalone single-model lookups in model CRUD handlers, which are out of scope); verify `pnpm typecheck` and `pnpm test:unit` pass
- [x] 7.2 Verify the `getModelByName` import can be removed from `admin.ts` if no other handler uses it (check model CRUD handlers at lines ~633, ~654, ~692, ~704, ~748, ~756, ~789, ~810, ~820, ~841 — these are model endpoints, not chain endpoints, so the import stays)
