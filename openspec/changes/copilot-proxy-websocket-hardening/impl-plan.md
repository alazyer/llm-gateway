## Implementation Plan: Copilot Proxy WebSocket Hardening

**Spec:** `openspec/changes/copilot-proxy-websocket-hardening/specs/copilot-proxy-websocket-hardening/spec.md`
**Design:** `openspec/changes/copilot-proxy-websocket-hardening/design.md`
**Branch:** `feat/copilot-proxy-websocket-hardening` (already exists from Stage 1)
**Spec commit:** `7087641`

---

## Spec Scenario Coverage

| # | Spec Scenario | Step | Test |
|---|---|---|---|
| S1 | Oversized frame rejected by ws library | Step 3 (maxPayload at plugin level) | Unit: assert `app.register(websocket, { options: { maxPayload } })` is called with configured value |
| S2 | Normal-sized protocol frame accepted | Step 3 | Integration: existing copilot-proxy-websocket.test.ts passes (no change to accepted frames) |
| S3 | Custom maxPayload via configuration | Steps 1-3 | Unit: `CopilotProxyConfig.maxPayloadBytes` reflects env override |
| S4 | Persistence error logged via Fastify logger | Step 5 | Unit: construct registry with mock logger, trigger `persistRegistration` error, assert `logger.error` called with structured fields |
| S5 | Persistence error logged via console.error fallback | Step 5 | Existing behavior preserved (tests construct registry without logger); `console.error` fallback path verified via code audit |
| S6 | Disconnect persistence error logged via Fastify logger | Step 5 | Unit: construct registry with mock logger, trigger `persistDisconnect` error, assert `logger.error` called |
| S7 | Dispatch rejected when connection at capacity | Step 7 | Unit: fill connection to maxInflight, assert `dispatchRequest` returns `undefined` |
| S8 | Dispatch routes to alternative connection when primary is saturated | Step 7 | Unit: two connections, saturate first, assert dispatch routes to second |
| S9 | Dispatch succeeds under capacity | Step 7 | Existing test: `copilot-proxy-registry.test.ts` "selects a least-loaded connection" (already passes) |
| S10 | All capable connections saturated | Step 7 | Unit: saturate all connections, assert `selectConnectionForModel` returns `undefined` and `dispatchRequest` returns `undefined` |
| S11 | Default maxPayloadBytes applied | Step 1 | Unit: `DEFAULT_COPILOT_PROXY_CONFIG.maxPayloadBytes === 1_048_576` |
| S12 | maxPayloadBytes propagated to websocket plugin | Steps 1-3 | Unit: verify `app.register` is called with `{ options: { maxPayload: config.copilotProxy.maxPayloadBytes } }` |

**Coverage: 12/12 scenarios covered**

---

## Implementation Steps

### Step 1: Add `maxPayloadBytes` to config layer

**Spec ref:** S3, S11 — "maxPayload SHALL be configurable", "Default maxPayloadBytes applied"

**Execution type:** modify

**Files:**
- `src/config.ts`

**What to do:**
1. Add `copilot_proxy_max_payload_bytes` to the `yamlGatewaySchema` in `src/config.ts` (line ~93, after `copilot_proxy_max_tokens`):
   ```ts
   copilot_proxy_max_payload_bytes: z.coerce.number().int().positive().default(1_048_576),
   ```
2. Add `maxPayloadBytes: number` to the `CopilotProxyConfig` interface (after `maxTokens` at line ~336).
3. Add `maxPayloadBytes: 1_048_576` to `DEFAULT_COPILOT_PROXY_CONFIG` (after `maxTokens` at line ~362).
4. Wire it in `loadYamlConfig`'s `copilotProxy` object (after `maxTokens` at line ~591):
   ```ts
   maxPayloadBytes: parsed.copilot_proxy_max_payload_bytes,
   ```

**Depends on:** none

**Parallelizable:** false (foundational — all subsequent steps depend on this)

---

### Step 2: Add `copilot_proxy_max_payload_bytes` DB column and wire through persistence layer

**Spec ref:** S3 — "Custom maxPayload via configuration" (operator can set via DB admin API)

**Execution type:** modify

**Files:**
- `src/db/migrations/013-copilot-proxy-max-payload.ts` (new file)
- `src/db/migrations/all.ts`
- `src/db/types.ts`
- `src/db/repository.ts`
- `src/db/seed.ts`

**What to do:**
1. Create `src/db/migrations/013-copilot-proxy-max-payload.ts` following the pattern of `011-gateway-config-resilience.ts`:
   ```ts
   export const migration013CopilotProxyMaxPayload: Migration = {
     version: 13,
     name: "copilot_proxy_max_payload",
     up(db: DatabaseSync): void {
       db.exec(
         "ALTER TABLE gateway_config ADD COLUMN copilot_proxy_max_payload_bytes INTEGER NOT NULL DEFAULT 1048576",
       );
     },
   };
   ```
2. Register it in `src/db/migrations/all.ts` (import + append to `allMigrations` array).
3. Add `copilot_proxy_max_payload_bytes: number` to `GatewayConfigRow` in `src/db/types.ts` (after `copilot_proxy_max_inflight_per_connection`).
4. Add the column to `insertGatewayConfig` in `src/db/repository.ts` — update the SQL column list, add a `?` placeholder (24 total), and add `config.copilot_proxy_max_payload_bytes` to the `.run()` argument list.
5. Add `"copilot_proxy_max_payload_bytes"` to the `allowedKeys` array in `updateGatewayConfig`.
6. Add `copilot_proxy_max_payload_bytes: config.copilotProxy?.maxPayloadBytes ?? 1_048_576` to the seed row in `src/db/seed.ts` (after `copilot_proxy_max_inflight_per_connection`).

**Depends on:** Step 1

**Parallelizable:** false

---

### Step 3: Wire `maxPayloadBytes` through runtime config and set `maxPayload` on the websocket plugin

**Spec ref:** S1, S2, S12 — "Oversized frame rejected", "Normal-sized frame accepted", "maxPayloadBytes propagated to websocket plugin"

**Execution type:** modify

**Files:**
- `src/runtime-config.ts`
- `src/app.ts`

**What to do:**
1. In `src/runtime-config.ts`, add `maxPayloadBytes` to the `copilotProxy` object in `applyDatabaseFallbackConfig` (after `maxTokens` at line ~304):
   ```ts
   maxPayloadBytes: gatewayConfig.copilot_proxy_max_payload_bytes,
   ```
2. In `src/runtime-config.ts`, add `copilot_proxy_max_payload_bytes: 1_048_576` to `createDefaultGatewayConfigRow()` (after `copilot_proxy_max_inflight_per_connection`).
3. In `src/app.ts` line 479, change:
   ```ts
   void app.register(websocket);
   ```
   to:
   ```ts
   void app.register(websocket, {
     options: { maxPayload: copilotProxyConfig.maxPayloadBytes },
   });
   ```

**Depends on:** Steps 1, 2

**Parallelizable:** false

---

### Step 4: Add `maxInflightPerConnection` and `logger` to registry constructor

**Spec ref:** S7-S10 — "dispatchRequest SHALL enforce maxInflightPerConnection"; S4-S6 — "Registry SHALL use structured logging"

**Execution type:** modify

**Files:**
- `src/copilot-proxy/registry.ts`

**What to do:**
1. Add imports at the top of `src/copilot-proxy/registry.ts`:
   ```ts
   import type { FastifyBaseLogger } from "fastify";
   ```
2. Update the constructor options interface (line 130):
   ```ts
   options: {
     allowedPrefixes?: readonly string[];
     persistenceEnabled?: boolean;
     maxInflightPerConnection?: number;
     logger?: FastifyBaseLogger;
   } = {},
   ```
3. Add private fields after `persistenceEnabled` (line 127):
   ```ts
   private readonly maxInflightPerConnection: number;
   private readonly logger: FastifyBaseLogger | undefined;
   ```
4. In the constructor body (after `this.persistenceEnabled = ...`), add:
   ```ts
   this.maxInflightPerConnection = options.maxInflightPerConnection ?? 4;
   this.logger = options.logger;
   ```

**Depends on:** none (can be done in parallel with Step 1, but logically groups with Step 5)

**Parallelizable:** true (independent of config steps)

---

### Step 5: Replace `console.error` with structured logging in `persistRegistration` and `persistDisconnect`

**Spec ref:** S4, S5, S6 — "Persistence error logged via Fastify logger", "console.error fallback", "Disconnect persistence error"

**Execution type:** modify

**Files:**
- `src/copilot-proxy/registry.ts`

**What to do:**
1. In `persistRegistration` catch block (line 424), replace:
   ```ts
   console.error(
     `[registry] Failed to persist model registration for ${model.id}: ${
       error instanceof Error ? error.message : String(error)
     }`,
   );
   ```
   with:
   ```ts
   if (this.logger) {
     this.logger.error(
       { modelId: model.id, error: error instanceof Error ? error.message : String(error) },
       "Failed to persist model registration",
     );
   } else {
     console.error(
       `[registry] Failed to persist model registration for ${model.id}: ${
         error instanceof Error ? error.message : String(error)
       }`,
     );
   }
   ```
2. In `persistDisconnect` catch block (line 463), replace:
   ```ts
   console.error(
     `[registry] Failed to persist disconnect for connection ${connectionId}: ${
       error instanceof Error ? error.message : String(error)
     }`,
   );
   ```
   with:
   ```ts
   if (this.logger) {
     this.logger.error(
       { connectionId, error: error instanceof Error ? error.message : String(error) },
       "Failed to persist disconnect",
     );
   } else {
     console.error(
       `[registry] Failed to persist disconnect for connection ${connectionId}: ${
         error instanceof Error ? error.message : String(error)
       }`,
     );
   }
   ```

**Depends on:** Step 4 (needs `this.logger` field)

**Parallelizable:** false

---

### Step 6: Enforce `maxInflightPerConnection` in `selectConnectionForModel` and `dispatchRequest`

**Spec ref:** S7, S8, S9, S10 — all dispatch enforcement scenarios

**Execution type:** modify

**Files:**
- `src/copilot-proxy/registry.ts`

**What to do:**
1. Update `selectConnectionForModel` (line 253-259) to filter out connections at their in-flight cap BEFORE sorting:
   ```ts
   public selectConnectionForModel(modelId: string): string | undefined {
     const candidates = [...this.connections.values()].filter(
       (connection) =>
         connection.status === "healthy" &&
         connection.models.has(modelId) &&
         connection.inFlight < this.maxInflightPerConnection,
     );

     candidates.sort((left, right) => left.inFlight - right.inFlight);
     return candidates[0]?.id;
   }
   ```
2. Add a defensive check in `dispatchRequest` (line 284-287), after getting the connection, before dispatch:
   ```ts
   const connection = this.connections.get(connectionId);
   if (!connection?.sendMessage) {
     return undefined;
   }

   if (connection.inFlight >= this.maxInflightPerConnection) {
     return undefined;
   }
   ```

**Depends on:** Step 4 (needs `this.maxInflightPerConnection` field)

**Parallelizable:** false

---

### Step 7: Pass `logger` and `maxInflightPerConnection` from `app.ts` to the registry constructor

**Spec ref:** S4, S7 — wiring the production constructor with the logger and maxInflightPerConnection

**Execution type:** modify

**Files:**
- `src/app.ts`

**What to do:**
1. At line 207, change:
   ```ts
   const copilotProxyRegistry = new CopilotProxyConnectionRegistry({ allowedPrefixes: copilotProxyConfig.allowedPrefixes });
   ```
   to:
   ```ts
   const copilotProxyRegistry = new CopilotProxyConnectionRegistry({
     allowedPrefixes: copilotProxyConfig.allowedPrefixes,
     maxInflightPerConnection: copilotProxyConfig.maxInflightPerConnection,
     logger: app.log,
   });
   ```

**Depends on:** Steps 1, 4

**Parallelizable:** false

---

### Step 8: Add `copilot_proxy_max_payload_bytes` to admin API (PATCH endpoint)

**Spec ref:** S3 — operator configurability via admin API

**Execution type:** modify

**Files:**
- `src/routes/admin.ts`

**What to do:**
1. Add `copilot_proxy_max_payload_bytes: number` to the `GatewayConfigInfo` interface (after `copilot_proxy_max_inflight_per_connection` at line 121).
2. Add `copilot_proxy_max_payload_bytes: z.number().int().positive().optional()` to `patchGatewayConfigSchema` (after `copilot_proxy_max_inflight_per_connection` at line 217).
3. Add `"copilot_proxy_max_payload_bytes"` to `RESTART_REQUIRED_FIELDS` set (line 280) — changing maxPayload requires a restart since the websocket plugin is registered at startup.
4. Add a case to `liveRestartRequiredValue` for `"copilot_proxy_max_payload_bytes"` returning `config.copilotProxy?.maxPayloadBytes`.
5. Add `copilot_proxy_max_payload_bytes: row.copilot_proxy_max_payload_bytes` to `buildGatewayConfigInfo` (after `copilot_proxy_max_inflight_per_connection` at line 549).
6. Add to the PATCH handler body mapping (after the `copilot_proxy_max_inflight_per_connection` block at line 1169):
   ```ts
   if (body.copilot_proxy_max_payload_bytes !== undefined) {
     partial.copilot_proxy_max_payload_bytes = body.copilot_proxy_max_payload_bytes;
   }
   ```

**Depends on:** Step 2

**Parallelizable:** true (independent of registry changes)

---

### Step 9: Write unit tests for `maxInflightPerConnection` enforcement

**Spec ref:** S7, S8, S9, S10 — dispatch enforcement scenarios

**Execution type:** new_file

**Files:**
- `tests/copilot-proxy-registry-maxinflight.test.ts` (new file)

**What to do:**
Create a test file following the pattern of `tests/copilot-proxy-registry.test.ts`. Test scenarios:

1. **Dispatch succeeds under capacity** (S9): single connection with `inFlight=0`, `maxInflightPerConnection=4` → dispatch succeeds, `inFlight` incremented.
2. **Dispatch rejected when connection at capacity** (S7): single connection, fill to `maxInflightPerConnection=2` via 2 dispatches, 3rd dispatch returns `undefined`.
3. **Dispatch routes to alternative connection when primary is saturated** (S8): two connections both serving the same model, fill connection "a" to its cap, next dispatch routes to connection "b".
4. **All capable connections saturated** (S10): two connections both at capacity, `selectConnectionForModel` returns `undefined`, `dispatchRequest` returns `undefined`.
5. **Custom `maxInflightPerConnection` via constructor**: verify `maxInflightPerConnection=1` causes 2nd dispatch to the same connection to return `undefined`.
6. **Default `maxInflightPerConnection=4` when not passed**: construct registry without the option, verify 4 dispatches succeed and 5th returns `undefined`.

**Depends on:** Steps 4, 6

**Parallelizable:** false

---

### Step 10: Write unit tests for structured logging in registry persistence

**Spec ref:** S4, S5, S6 — persistence error logging scenarios

**Execution type:** new_file

**Files:**
- `tests/copilot-proxy-registry-logging.test.ts` (new file)

**What to do:**
Create a test file following the pattern of `tests/copilot-proxy-registry-persistence.test.ts`. Test scenarios:

1. **Persistence error logged via Fastify logger** (S4): construct registry with `persistenceEnabled: true` and a mock logger; trigger a DB error in `persistRegistration` (e.g., invalid model row); assert `logger.error` was called with `{ modelId, error }` as first arg and `"Failed to persist model registration"` as second arg.
2. **Disconnect persistence error logged via Fastify logger** (S6): same setup; trigger a DB error in `persistDisconnect`; assert `logger.error` was called with `{ connectionId, error }` and `"Failed to persist disconnect"`.
3. **console.error fallback when no logger** (S5): construct registry without a logger; spy on `console.error`; trigger the same error; assert `console.error` was called (not `logger.error`).

**Depends on:** Steps 4, 5

**Parallelizable:** true (independent of maxInflight tests)

---

### Step 11: Verification and audit

**Spec ref:** All scenarios — end-to-end verification

**Execution type:** modify

**Files:** none (verification only)

**What to do:**
1. Run `pnpm typecheck` — must pass with zero errors.
2. Run `pnpm test:unit` — all existing tests + new tests must pass.
3. Run `rg -n 'console\.error' src/copilot-proxy/` — confirm all remaining matches are inside the `else` fallback branch only (not on the production path where `this.logger` is defined).
4. Verify existing copilot-proxy tests still pass: `tests/copilot-proxy-registry.test.ts`, `tests/copilot-proxy-registry-persistence.test.ts`, `tests/copilot-proxy-websocket.test.ts`.
5. Start the gateway on port 3001 (`PORT=3001 pnpm dev`) and verify the three endpoints respond to `Hi` and `List all files in the current directory`.
6. Stop the port 3001 instance after testing.

**Depends on:** All previous steps

**Parallelizable:** false

---

## Dependency Graph

```
Step 1 (config.ts: maxPayloadBytes)
  ├── Step 2 (DB migration + types + repository + seed)
  │     ├── Step 3 (runtime-config.ts + app.ts: maxPayload on plugin) ───┐
  │     └── Step 8 (admin.ts: PATCH endpoint)                            │
  └── Step 7 (app.ts: pass logger + maxInflight to registry) ───────────┤
                                                                         │
Step 4 (registry.ts: add maxInflightPerConnection + logger fields) ─────┤
  ├── Step 5 (registry.ts: replace console.error) ──────────────────────┤
  │     └── Step 10 (tests: structured logging)                           │
  ├── Step 6 (registry.ts: enforce maxInflight in select + dispatch) ────┤
  │     └── Step 9 (tests: maxInflight enforcement)                       │
  └──────────────────────────────────────────────────────────────────────┘
                                                                         │
Step 11 (verification: typecheck + test + audit + gateway smoke) ◄───────┘
```

## Parallelization Opportunities

- **Step 4** can start immediately (no dependency on Step 1).
- **Step 8** depends only on Step 2, parallelizable with Steps 4-7.
- **Steps 9 and 10** are independent test files, parallelizable with each other once their respective code steps complete.

## File Ownership Map

| File | Steps | Type |
|------|-------|------|
| `src/config.ts` | 1 | modify |
| `src/db/migrations/013-copilot-proxy-max-payload.ts` | 2 | new file |
| `src/db/migrations/all.ts` | 2 | modify |
| `src/db/types.ts` | 2 | modify |
| `src/db/repository.ts` | 2 | modify |
| `src/db/seed.ts` | 2 | modify |
| `src/runtime-config.ts` | 3 | modify |
| `src/app.ts` | 3, 7 | modify |
| `src/copilot-proxy/registry.ts` | 4, 5, 6 | modify |
| `src/routes/admin.ts` | 8 | modify |
| `tests/copilot-proxy-registry-maxinflight.test.ts` | 9 | new file |
| `tests/copilot-proxy-registry-logging.test.ts` | 10 | new file |

## Key Tradeoffs

1. **`console.error` fallback retained**: The spec explicitly requires backward compatibility — tests that construct the registry without a logger must continue to work. The `console.error` calls remain in the `else` branch. This means `console.error` is not fully eliminated from the codebase, but it is only on the test/fallback path, never on the production path (where `app.log` is always passed). An `rg` audit in Step 11 confirms this.

2. **`maxPayload` at plugin level applies to all WebSocket routes**: The gateway has only one WebSocket route today (`/ws/copilot-proxy`), so the plugin-level setting is equivalent to a route-level setting. If a second WebSocket route with different size needs is added, the plugin-level setting would need revisiting. Risk: very low.

3. **DB migration adds a new column**: A new migration (013) adds `copilot_proxy_max_payload_bytes` to the `gateway_config` table. Existing databases get the default (1,048,576) via `ALTER TABLE ... ADD COLUMN ... NOT NULL DEFAULT`. No data migration needed; the default matches the code default.

4. **`maxInflightPerConnection` changes dispatch behavior**: Previously, `dispatchRequest` would always dispatch to the least-loaded connection even if all were heavily loaded. After the change, it returns `undefined` (→ HTTP 503) when all capable connections are at capacity. This is the intended behavior — HTTP 503 is the correct response for a saturated backend — but it changes the failure mode from "overload the extension" to "reject the request."

5. **`copilot_proxy_max_payload_bytes` is restart-required**: Changing `maxPayload` via the admin PATCH API requires a restart because the `@fastify/websocket` plugin is registered at startup with the current config value. The admin route returns this field in `restart_required`.

## Open Questions

None — all design decisions are resolved in the Stage 1 spec and design docs.
