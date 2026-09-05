# Proposal: Add direct unit-test coverage for extracted route modules and metrics/audit repositories

## Context

Improvement **#3 of 5** under [COM-546](mention://issue/01a06e9e-8e94-7a37-8517-902414f13ae2) — "LLM Gateway Top 5 Improvements".

The `maintainability-route-split-dedupe` change (archived as `openspec/changes/maintainability-route-split-dedupe/`, present on `develop @ c0f7d83b`) extracted four modules out of the monolithic `src/routes/responses.ts`. After extraction `responses.ts` is 24 KB (down from ~64 KB) and the four target modules exist and export their symbols. Two further modules were created by the `observability-tracing-latency-metrics` change (`develop @ c0f7d83b`): the Prometheus collector and the AI-chat audit repository.

All six modules currently have **zero direct unit tests**. Their only coverage is indirect — exercised through `createApp` integration in `tests/*.test.ts`. The extraction's acceptance gate was "existing route tests pass," which only proves the refactored modules do not break integration paths; it does not pin their individual contracts. A silent regression in any of these modules (a wrong status-class bucket, a dropped audit row, a stream-translation adapter that swallows a message type) would propagate undetected until a production signal degrades.

## Problem

Six production modules with silent-failure risk have no direct unit test pinning their exported behavior:

| Module | Role | Silent-failure risk |
|---|---|---|
| `src/routes/request-parsers.ts` | zod schemas + parsers for the three inference surfaces (Responses, Anthropic Messages, Chat Completions) | A parser accepts a malformed request or rejects a valid one; wrong surface routing |
| `src/routes/model-records.ts` | model-record builders for the model-list endpoints | `/v1/models` returns wrong/missing records |
| `src/routes/stream-helpers.ts` | stream translation adapters (Anthropic, Copilot→Anthropic, Copilot→Responses, generic) | A stream message type is dropped or mistranslated; client sees a truncated/garbled stream |
| `src/routes/copilot-proxy-adapter.ts` | copilot-proxy pivot functions | Copilot proxy silently mis-routes or drops completions |
| `src/metrics/collector.ts` | the only production-health signal (5 prom-client instruments) | A regression silently loses telemetry — `/metrics` undercounts or mislabels |
| `src/db/ai-chat-audit-repository.ts` | audit-trail writes for AI chat sessions | A failure leaves audit gaps with no signal |

## Scope

This change adds **one vitest unit-test file per target module**, under `tests/`, importing each module directly and exercising its exported functions — no `createApp` integration. It is **test-only**: no production source module is modified. Where a module needs a Fastify request/reply or a SQLite database, the tests construct minimal stubs or a temp DB following the existing `tests/circuit-breaker.test.ts` and `tests/db-repository.test.ts` patterns respectively.

### In scope

- Six new test files in `tests/` (one per module), plus the `tests/db/` placement for the audit-repository test if it follows the db-subdirectory convention.
- Test contracts pinning every exported function of each module (≥1 happy-path + ≥1 edge/error case, per the coverage bar in the spec).

### Out of scope

- Modifying any of the six source modules. If a test reveals a genuine bug, the test is marked `it.todo` / `it.fails` and the bug is flagged in `## Risks` for a separate fix change — not fixed in this stage.
- Integration tests through `createApp`. Those already exist; this change does not duplicate them.
- New production code, new dependencies, or migration changes.

## Impact

- **Code:** adds 6 test files; no production code touched.
- **Telemetry/CI:** increases `pnpm test` suite size and runtime marginally (all unit tests, no server boot). No CI config change required.
- **Risk surface:** narrows — direct unit contracts catch regressions that integration-only coverage misses.
- **Non-goals:** does not raise a project-wide coverage percentage target; coverage bar is per-exported-symbol, stated in the spec.

## Constraints

- Tests are vitest (`pnpm test` / `vitest run`), config in `vitest.config.ts`. Existing test files live in `tests/` (66 files at `develop @ c0f7d83b`). Follow existing naming (`tests/<module>.test.ts`) and import conventions (`import ... from "../src/<module>.js"`).
- Unit tests import the module directly; no `createApp`. Minimal stubs for Fastify request/reply where needed (see `tests/request-translation.test.ts`, `tests/circuit-breaker.test.ts`).
- For `metrics/collector.ts`: test instrument registration, label cardinality, `statusClassFromCode`, counter/histogram increment, and `reset()` for test isolation — use the `prom-client` `Registry` the module already constructs.
- For `db/ai-chat-audit-repository.ts`: test audit event insertion against a real temp SQLite DB (the `tests/db-repository.test.ts` pattern — `openDatabase` on a temp dir, `runMigrations(allMigrations)`, exercise the repository, `closeDatabase`/`rmSync` in `afterEach`). The module only exports `insertAiChatAuditEvent` (insertion); retrieval is verified by reading the `ai_chat_audit_events` table back via the DB handle, not via a repository retrieval function (none exists).
- Test-only change: no source-module edits. Bug discovery → `it.todo`/`it.fails` + flag, not fix.

## Base snapshot

Base branch: `develop @ c0f7d83b` ("Merge spec/resilience-hardening into develop"). All six target modules and all referenced test-convention files exist on this snapshot.
