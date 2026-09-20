# Implementation Plan — Admin Chain N+1 Elimination

## Overview

Eliminate the N+1 `getModelByName()` query pattern in all four admin chain endpoints by adding two batch-fetch repository functions (`getModelsByNames`, `getModelStatusesByNames`) and refactoring the handlers to use a single batch call + `Map` lookup.

**Base branch:** `develop` (HEAD `2d41ab1`)
**Feature branch:** `feat/admin-chain-n1-elimination`
**Spec:** `openspec/changes/admin-chain-n1-elimination/specs/admin-chain-queries/spec.md` — 18 scenarios across REQ-PERSIST-014 and REQ-CHAIN-015.

---

## Step 1: Add `getModelsByNames` to `repository.ts`

**File:** `src/db/repository.ts`
**Execution type:** modify
**Depends on:** none

Add `getModelsByNames(names: string[]): Promise<ModelRow[]>` immediately after the existing `getModelByName()` function (after line ~90).

- When `names` is empty, return `[]` immediately — no DB query.
- Otherwise, build a parameterized `IN` clause using `sql.join()`:

```ts
export async function getModelsByNames(names: string[]): Promise<ModelRow[]> {
  if (names.length === 0) return [];
  const raw = getRawSqlClient();
  const inList = sql.join(names.map((n) => sql`${n}`), sql`, `);
  return raw.all(sql`SELECT * FROM models WHERE name IN (${inList})`) as Promise<ModelRow[]>;
}
```

- Follows the exact `sql.join()` pattern from `recalculateChainStatus()` at `repository.ts:692`.
- Returns `ModelRow[]` in unspecified order; missing models are absent from the array (SQL natural behavior — D6).
- Duplicate names in input deduplicate naturally (SQL `IN` deduplicates; `models.name` is PK — D5).

**Verify:** `pnpm typecheck`

---

## Step 2: Add `getModelStatusesByNames` to `repository.ts`

**File:** `src/db/repository.ts`
**Execution type:** modify
**Depends on:** Step 1

Add `getModelStatusesByNames(names: string[]): Promise<Map<string, string>>` immediately after `getModelsByNames()`.

```ts
export async function getModelStatusesByNames(names: string[]): Promise<Map<string, string>> {
  if (names.length === 0) return new Map();
  const rows = await getModelsByNames(names);
  return new Map(rows.map((r) => [r.name, r.status]));
}
```

- Short-circuits on empty input — returns `new Map()` without querying (D4).
- Builds `Map<name, status>` for O(1) lookup at call sites.
- Missing models are absent from the Map (`.get(name)` returns `undefined`) — D6.

**Verify:** `pnpm typecheck`

---

## Step 3: Add unit tests for batch functions

**File:** `tests/admin-chain-queries.test.ts` (new file)
**Execution type:** new_file
**Depends on:** Steps 1–2

Create a new test file following the patterns in `tests/db-repository.test.ts` (same `openDatabase` + `runMigrations` + `allMigrations` setup, same `makeModel` helper, same temp-dir lifecycle).

### Test structure:

```
describe("getModelsByNames", () => {
  - "returns all matching rows when all names exist"
  - "returns only existing rows for partial match (no null entries)"
  - "returns empty array when no names match"
  - "returns empty array without querying for empty input"
  - "returns each unique row once for duplicate names in input"
})

describe("getModelStatusesByNames", () => {
  - "returns correct name→status Map"
  - "missing models are absent from Map (get returns undefined)"
  - "returns empty Map for empty input"
})
```

### Scenario coverage (REQ-PERSIST-014):

| Spec scenario | Test |
|---|---|
| Batch fetch returns all matching models in one query | "returns all matching rows when all names exist" |
| Batch fetch handles missing models gracefully | "returns only existing rows for partial match" |
| Batch fetch with empty input does not query | "returns empty array without querying for empty input" |
| Batch fetch handles duplicate names | "returns each unique row once for duplicate names" |
| `getModelStatusesByNames` returns a Map for O(1) lookup | "returns correct name→status Map" |
| `getModelStatusesByNames` with empty input does not query | "returns empty Map for empty input" |
| Batch fetch works on both SQLite and PostgreSQL | Covered by existing test infrastructure (SQLite in `test:unit`, PostgreSQL in `test:unit:pg`) |

### Test details:

1. **All names exist:** Insert 3 models (`gpt-4`, `claude-3`, `llama-2`). Call `getModelsByNames(["gpt-4", "claude-3", "llama-2"])`. Assert `result.length === 3`. Assert each returned row has `name` and `status` fields. Assert all 3 names are present in the result.

2. **Partial match:** Insert `gpt-4` and `claude-3`. Call `getModelsByNames(["gpt-4", "nonexistent"])`. Assert `result.length === 1`. Assert `result[0].name === "gpt-4"`. Assert no `null` entries in the array.

3. **No match:** Insert `gpt-4`. Call `getModelsByNames(["nonexistent-a", "nonexistent-b"])`. Assert `result.length === 0`.

4. **Empty input:** Call `getModelsByNames([])`. Assert `result` is `[]`. (No assertion on query count — just the return value.)

5. **Duplicate names:** Insert `gpt-4` and `claude-3`. Call `getModelsByNames(["gpt-4", "gpt-4", "claude-3"])`. Assert `result.length === 2`. Assert `gpt-4` appears exactly once.

6. **Statuses Map:** Insert `gpt-4` (status `active`) and `claude-3` (status `inactive`). Call `getModelStatusesByNames(["gpt-4", "claude-3"])`. Assert `map.get("gpt-4") === "active"`. Assert `map.get("claude-3") === "inactive"`. Assert `map.get("nonexistent") === undefined`.

7. **Empty Map:** Call `getModelStatusesByNames([])`. Assert `map.size === 0`.

**Verify:** `pnpm test:unit`

---

## Step 4: Refactor `GET /admin/chains` to batch-fetch model statuses

**File:** `src/routes/admin.ts` (handler at lines ~853–870)
**Execution type:** modify
**Depends on:** Steps 1–2

### Current pattern (lines 853–870):
```ts
app.get("/admin/chains", async (request, reply) => {
  const chains = (await getChainsFiltered(filters)) as ChainRead[];
  const summaries = await Promise.all(chains.map(async (chain) => {
    const chainModels = (await getChainModels(chain.name)) as ChainModelRead[];
    const activeCount = (
      await Promise.all(
        chainModels.map(async (cm) => {
          const model = await getModelByName(cm.model_name);  // N+1!
          return model?.status === "active";
        }),
      )
    ).filter(Boolean).length;
    return chainRowToSummary(chain, activeCount, chainModels.length);
  }));
  return reply.send({ chains: summaries });
});
```

### Refactored pattern:
```ts
app.get("/admin/chains", async (request, reply) => {
  const chains = (await getChainsFiltered(filters)) as ChainRead[];

  // Fetch all chain models per chain (still O(chains) indexed lookups — D7)
  const chainsWithModels = await Promise.all(
    chains.map(async (chain) => ({
      chain,
      chainModels: (await getChainModels(chain.name)) as ChainModelRead[],
    })),
  );

  // Collect ALL model names across ALL chains into one flat array
  const allModelNames = chainsWithModels.flatMap(({ chainModels }) =>
    chainModels.map((cm) => cm.model_name),
  );

  // Single batch call for all model statuses
  const statusMap = await getModelStatusesByNames(allModelNames);

  const summaries = chainsWithModels.map(({ chain, chainModels }) => {
    const activeCount = chainModels.filter(
      (cm) => statusMap.get(cm.model_name) === "active",
    ).length;
    return chainRowToSummary(chain, activeCount, chainModels.length);
  });

  return reply.send({ chains: summaries });
});
```

### Changes:
- Import `getModelStatusesByNames` from `../db/repository.js` (add to existing import block at line 12–32).
- Replace the inner `Promise.all(chainModels.map(...))` with a `statusMap.get()` lookup.
- The `getChainModels()` calls remain per-chain (D7 — separate optimization).
- `activeCount` computed by filtering `chainModels` against the Map — identical semantics to the current `model?.status === "active"` check.
- Response shape `{ chains: AdminChainSummary[] }` is unchanged.

**Verify:** `pnpm typecheck`, then `pnpm test:unit` (existing `GET /admin/chains` tests in `tests/admin-crud.test.ts` lines 842–907 and `tests/admin-routes.test.ts` lines 624–695 must pass unchanged).

---

## Step 5: Refactor `GET /admin/chains/:name` to batch-fetch model statuses

**File:** `src/routes/admin.ts` (handler at lines ~873–896)
**Execution type:** modify
**Depends on:** Steps 1–2

### Current pattern (lines 886–893):
```ts
const chainModels = (await getChainModels(name)) as ChainModelRead[];
const modelStatusByName = new Map<string, string>();
for (const cm of chainModels) {
  const model = await getModelByName(cm.model_name);  // N+1!
  if (model) {
    modelStatusByName.set(cm.model_name, model.status);
  }
}
```

### Refactored pattern:
```ts
const chainModels = (await getChainModels(name)) as ChainModelRead[];
const modelNames = chainModels.map((cm) => cm.model_name);
const modelStatusByName = await getModelStatusesByNames(modelNames);
```

### Changes:
- Replace the per-model `getModelByName` loop with a single `getModelStatusesByNames` call.
- The returned `Map` is passed directly to `chainRowToDetail()` — no change to the downstream function or response shape.
- Edge case (chain with zero models): `modelNames` is `[]`, `getModelStatusesByNames([])` returns `new Map()` without querying — `chainRowToDetail` receives an empty Map and produces `models: []`, `active_models: 0`.

**Verify:** `pnpm typecheck`, then `pnpm test:unit` (existing `GET /admin/chains/:name` tests in `tests/admin-routes.test.ts` lines 698–737 must pass unchanged).

---

## Step 6: Refactor `POST /admin/chains` — batch validation + cached response-build

**File:** `src/routes/admin.ts` (handler at lines ~899–966)
**Execution type:** modify
**Depends on:** Steps 1–2

### Current pattern — validation (lines 906–916):
```ts
for (const m of body.models) {
  const model = await getModelByName(m.model_name);  // N+1!
  if (!model) {
    return reply.code(400).send({
      error: {
        message: `Model '${m.model_name}' not found. Cannot add non-existent model to chain.`,
        type: "invalid_request_error",
      },
    });
  }
}
```

### Current pattern — response build (lines 957–963):
```ts
const modelStatusByName = new Map<string, string>();
for (const cm of createdModels) {
  const model = await getModelByName(cm.model_name);  // N+1! (second time)
  if (model) {
    modelStatusByName.set(cm.model_name, model.status);
  }
}
```

### Refactored pattern — validation (replaces lines 906–916):
```ts
const requestedNames = body.models.map((m) => m.model_name);
const modelStatusMap = await getModelStatusesByNames(requestedNames);
for (const m of body.models) {
  if (!modelStatusMap.has(m.model_name)) {
    return reply.code(400).send({
      error: {
        message: `Model '${m.model_name}' not found. Cannot add non-existent model to chain.`,
        type: "invalid_request_error",
      },
    });
  }
}
```

### Refactored pattern — response build (replaces lines 957–963):
```ts
// Reuse the validation Map (D9): chain creation writes to model_chains/chain_models,
// not to the models table — the cached statuses are still valid.
const modelStatusByName = modelStatusMap;
```

### Changes:
- **Validation:** Single `getModelStatusesByNames` call replaces the per-model `getModelByName` loop. Iterate `body.models` in request-body order, check `!modelStatusMap.has(m.model_name)` — first miss triggers the identical 400 error (D8).
- **Response build:** Reuse `modelStatusMap` from validation — no second batch call (D9). Chain creation (`insertChain`) writes to `model_chains` and `chain_models` tables, not `models`. `recalculateChainStatus()` updates `model_chains.status` (not `models.status`), so the cached model statuses are still valid.
- Response shape `{ chain: AdminChainDetail }` with HTTP 201 is unchanged.
- Error message format is byte-identical to the current code.

**Verify:** `pnpm typecheck`, then `pnpm test:unit` (existing `POST /admin/chains` tests in `tests/admin-crud.test.ts` lines 556–695 must pass unchanged — especially the 400 error for missing models and the first-missing-model semantics).

---

## Step 7: Refactor `PUT /admin/chains/:name` — batch validation + cached response-build

**File:** `src/routes/admin.ts` (handler at lines ~969–1038)
**Execution type:** modify
**Depends on:** Steps 1–2

### Current pattern — validation (lines 987–998):
```ts
if (body.models) {
  for (const m of body.models) {
    const model = await getModelByName(m.model_name);  // N+1!
    if (!model) {
      return reply.code(400).send({ ... });
    }
  }
}
```

### Current pattern — response build (lines 1030–1036):
```ts
const modelStatusByName = new Map<string, string>();
for (const cm of updatedModels) {
  const model = await getModelByName(cm.model_name);  // N+1!
  if (model) {
    modelStatusByName.set(cm.model_name, model.status);
  }
}
```

### Refactored pattern:
```ts
// Validation (replaces lines 987–998)
let modelStatusMap: Map<string, string> | null = null;
if (body.models) {
  const requestedNames = body.models.map((m) => m.model_name);
  modelStatusMap = await getModelStatusesByNames(requestedNames);
  for (const m of body.models) {
    if (!modelStatusMap.has(m.model_name)) {
      return reply.code(400).send({
        error: {
          message: `Model '${m.model_name}' not found. Cannot add non-existent model to chain.`,
          type: "invalid_request_error",
        },
      });
    }
  }
}
```

```ts
// Response build (replaces lines 1030–1036)
const updatedModels = (await getChainModels(name)) as ChainModelRead[];
let modelStatusByName: Map<string, string>;
if (modelStatusMap) {
  // Reuse the validation Map (D9): chain update writes to model_chains/chain_models,
  // not to the models table — cached statuses are still valid.
  modelStatusByName = modelStatusMap;
} else {
  // body.models was not provided (models not updated) — fetch statuses for existing chain models
  modelStatusByName = await getModelStatusesByNames(
    updatedModels.map((cm) => cm.model_name),
  );
}
```

### Changes:
- **Validation:** Same pattern as POST step 6 — single `getModelStatusesByNames` call, iterate in request-body order, first miss = 400 (D8).
- **Response build:** If `body.models` was provided, reuse the validation Map (D9). If `body.models` was NOT provided (only chain-level fields updated), fetch statuses for the existing chain models via `getModelStatusesByNames`.
- Response shape `{ chain: AdminChainDetail }` is unchanged.

**Verify:** `pnpm typecheck`, then `pnpm test:unit` (existing `PUT /admin/chains/:name` tests in `tests/admin-crud.test.ts` lines 699–792 must pass unchanged — especially the 400 error for missing models).

---

## Step 8: Verify and clean up

**Files:** `src/routes/admin.ts`, `src/db/repository.ts`
**Execution type:** modify
**Depends on:** Steps 4–7

### 8.1 Confirm no `getModelByName` calls remain in chain handlers

Run `rg -n 'getModelByName' src/routes/admin.ts` and verify that all remaining `getModelByName` calls are in **model CRUD handlers** (lines ~633, 654, 692, 704, 748, 756, 789, 810, 820, 841) — NOT in chain handlers (lines 853–1038). The `getModelByName` import stays because model endpoints still use it.

### 8.2 Run full test suite

```bash
pnpm typecheck
pnpm test:unit
```

### 8.3 Scenario coverage check

Verify all 18 spec scenarios are covered:

**REQ-PERSIST-014 (7 scenarios):**
1. Batch fetch returns all matching models in one query → Step 3, test 1
2. Batch fetch handles missing models gracefully → Step 3, test 2
3. Batch fetch with empty input does not query → Step 3, test 4
4. Batch fetch handles duplicate names → Step 3, test 5
5. `getModelStatusesByNames` returns a Map for O(1) lookup → Step 3, test 6
6. `getModelStatusesByNames` with empty input does not query → Step 3, test 7
7. Batch fetch works on both SQLite and PostgreSQL → covered by test infrastructure (SQLite in `test:unit`, PG in `test:unit:pg`)

**REQ-CHAIN-015 (11 scenarios):**
1. GET /admin/chains uses batch model lookup → Step 4
2. GET /admin/chains/:name uses batch model lookup → Step 5
3. POST /admin/chains validates models in batch → Step 6
4. PUT /admin/chains/:name validates models in batch → Step 7
5. Error behavior unchanged for missing models in POST → Step 6, verified by existing tests
6. Batch validation reports first missing model in request-body order → Step 6, verified by existing tests
7. Error behavior unchanged for missing models in PUT → Step 7, verified by existing tests
8. Response shape unchanged for GET /admin/chains → Step 4, verified by existing tests
9. Response shape unchanged for GET /admin/chains/:name → Step 5, verified by existing tests
10. Chain with zero models → Steps 4–5 (empty input short-circuits)
11. Constraint: HTTP response shapes, status codes, error messages unchanged → verified by all existing admin chain tests passing unchanged

---

## File Summary

| File | Action | Steps |
|---|---|---|
| `src/db/repository.ts` | modify — add `getModelsByNames` + `getModelStatusesByNames` | 1, 2 |
| `tests/admin-chain-queries.test.ts` | new file — unit tests for batch functions | 3 |
| `src/routes/admin.ts` | modify — refactor 4 chain handlers + add import | 4, 5, 6, 7, 8 |

## Dependency Graph

```
Step 1 (getModelsByNames)
  └── Step 2 (getModelStatusesByNames)
        ├── Step 3 (unit tests) — can run in parallel with 4–7
        ├── Step 4 (GET /admin/chains)
        ├── Step 5 (GET /admin/chains/:name)
        ├── Step 6 (POST /admin/chains)
        └── Step 7 (PUT /admin/chains/:name)
              └── Step 8 (verify + clean up)
```

Steps 4–7 are independent of each other (all depend only on Steps 1–2) and could be parallelized across multiple Coder runs. Step 3 (tests) can also run in parallel with 4–7.

## Risks and Mitigations

1. **Response shape regression** — Mitigated: all existing admin chain tests must pass unchanged. No test modifications are planned — the tests ARE the regression gate.

2. **First-missing-model semantics** — Mitigated: batch validation iterates `body.models` in request-body order (not SQL result order), matching the current `for...of` loop exactly (D8).

3. **Cached validation Map staleness in POST/PUT** — Mitigated: chain CRUD writes to `model_chains`/`chain_models`, never to `models`. `recalculateChainStatus()` updates `model_chains.status`, not `models.status`. The same race condition exists in the current code (D9).

4. **Empty input edge case** — Mitigated: both functions short-circuit on empty `names` array, avoiding invalid `IN ()` SQL (D4).

5. **SQL `IN` clause size** — Not a concern for expected scale (10–100 model names). Documented in design.md risks section.

## Key Tradeoffs

- **`getChainModels()` calls remain per-chain** in `GET /admin/chains` — these are indexed single-key lookups on `chain_models.chain_name`. Batching them into `WHERE chain_name IN (...)` is a separate optimization (D7).
- **Two functions instead of one** — `getModelsByNames` (returns `ModelRow[]`) + `getModelStatusesByNames` (returns `Map<string, string>`) serve different needs. The wrapper is trivial (D2).
- **No order guarantee** on `getModelsByNames` results — callers use the `Map` for lookup, never array index (design.md risks).
