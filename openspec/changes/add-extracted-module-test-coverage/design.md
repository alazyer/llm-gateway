# Design: Direct unit-test coverage for extracted route modules and metrics/audit repositories

## Decision D1 — Test directly against the real extracted modules (no gate, no shim)

The four route modules now exist on `develop @ c0f7d83b` (`request-parsers.ts`, `model-records.ts`, `stream-helpers.ts`, `copilot-proxy-adapter.ts`), `responses.ts` is the 24 KB post-extraction form, and the `maintainability-route-split-dedupe` change is present in `openspec/changes/`. The extraction has landed. Therefore the test files target the real modules directly — no sequencing gate, no re-export shim, no testing the monolith. Each test imports its module from `../src/routes/<module>.js` and exercises the exported symbols listed in the spec.

## Decision D2 — Metrics/audit modules exist; tests are not blocked

`src/metrics/collector.ts` and `src/db/ai-chat-audit-repository.ts` exist on `develop @ c0f7d83b`, `prom-client ^15.1.3` is a dependency, and the `observability-tracing-latency-metrics` change is present in `openspec/changes/`. There is no module-creation blocker. The tests target the real exported surfaces.

## Decision D3 — One test file per module, direct import, no `createApp`

Following `tests/circuit-breaker.test.ts` and `tests/request-translation.test.ts`: each test file imports its module directly and constructs minimal stubs for any Fastify request/reply it needs. No `createApp` boot — that is integration coverage, already present and out of scope. File layout:

| Test file | Target module | Convention source |
|---|---|---|
| `tests/request-parsers.test.ts` | `src/routes/request-parsers.ts` | `tests/request-translation.test.ts` |
| `tests/model-records.test.ts` | `src/routes/model-records.ts` | `tests/request-translation.test.ts` |
| `tests/stream-helpers.test.ts` | `src/routes/stream-helpers.ts` | `tests/anthropic-request-translation.test.ts` |
| `tests/copilot-proxy-adapter.test.ts` | `src/routes/copilot-proxy-adapter.ts` | `tests/circuit-breaker.test.ts` |
| `tests/metrics/collector.test.ts` | `src/metrics/collector.ts` | `tests/circuit-breaker.test.ts` (unit + `beforeEach` reset) |
| `tests/db/ai-chat-audit-repository.test.ts` | `src/db/ai-chat-audit-repository.ts` | `tests/db-repository.test.ts` (temp DB + migrations) |

## Decision D4 — Coverage bar: every exported symbol gets ≥1 happy-path + ≥1 edge/error

Each exported function/type listed in the spec's per-module requirement SHALL have at least one happy-path assertion and at least one edge or error-case assertion. Type-only exports (e.g. `ModelRecord`, `AiChatAuditEventRow`) are covered transitively by the runtime tests that construct them; they do not require a standalone test. Pure predicate/`is*` functions (`isResponseInput`, `isResponseRole`, `isAllowedCopilotProxyModel`, etc.) get a truthy-case and a falsy-case for each.

## Decision D5 — Metrics isolation via `reset()`, not registry recreation

`GatewayMetrics` exposes `reset()` (`registry.resetMetrics()`), which zeroes counter/gauge values without unregistering instruments. Tests use `collectMetrics.reset()` in `beforeEach` for value isolation and assert registration idempotency by checking the singleton's `registry.getMetricsAsJSON()` contains exactly the five instrument names with the documented label names — they do NOT construct a second `GatewayMetrics` (the module's singleton is the production contract).

## Decision D6 — Audit retrieval verified via raw SQL read-back, not a repo function

`ai-chat-audit-repository.ts` exports only `insertAiChatAuditEvent` and the `AiChatAuditEventRow` type — there is no retrieval function. The test therefore verifies insertion by reading the `ai_chat_audit_events` table back through the `getDatabase()` handle (`db.prepare("SELECT ...").all()`) after `runMigrations(allMigrations)` has created the table (migration `003-ai-chat-audit-events`). This pins the insert contract (column order, parameter binding, redaction flags) without inventing a non-existent retrieval API.

## Decision D7 — Bug discovery → `it.todo`/`it.fails`, not fix

Per the issue boundary, this stage is test-only. If a test reveals a genuine source bug, the test is committed as `it.fails` (documenting the wrong behavior) or `it.todo` (documenting the gap) and the bug is recorded under `## Risks` for a separate fix change. No source module is edited in this change.

## Trade-offs

- **Per-symbol coverage bar over a percentage target.** A blanket coverage % is gameable and hides untested branches inside a "covered" function. Per-symbol + happy/edge pins the contract the extraction actually changed.
- **Direct import over integration.** Faster, isolates failures to the module under test, and survives `createApp` wiring churn. Cost: some duplication of setup that integration tests already do — acceptable, since the point is to pin the module contract independently.
- **Raw SQL read-back for audit retrieval.** Couples the test to the `ai_chat_audit_events` schema (migration `003`). Acceptable because the schema is itself a stable contract and changing it is a separate migration change; the test failing on a schema change is the desired signal.

## Open questions

None. All three open questions from the round-1 draft are resolved against `develop @ c0f7d83b`: the extraction landed (D1), the metrics/audit modules exist (D2), and the base snapshot is confirmed as `c0f7d83b`.
