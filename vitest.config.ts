import { defineConfig } from "vitest/config";

/**
 * Test gate split.
 *
 * Four projects under one config (the vitest `projects` / workspace feature):
 *
 * - `unit` — fast, parallel-safe logic tests. Everything under `tests/**`
 *   except the e2e directory. This is what a developer runs most often.
 * - `e2e` — boots a real listening gateway (OS-assigned port) per suite, so it
 *   runs serially (single fork, no file parallelism) to keep ports from
 *   colliding and to surface `request.raw` close-timing regressions. Excludes
 *   the opt-in `live/` tests.
 * - `live` — the opt-in live-LLM matrix under `tests/e2e/live/`. Excluded from
 *   the default gate (the `unit` and `e2e` projects both skip it); run via
 *   `pnpm test:e2e:live`. The suites self-skip with `describe.skip` when
 *   `E2E_BASE_URL` is unset, so the project is always safe to invoke.
 * - `unit-pg` — the same fast logic tests as `unit`, but run against PostgreSQL
 *   (`DB_DIALECT=postgres`, connection from `TEST_DATABASE_URL`). NOT in the
 *   default gate (it needs an external Postgres instance); run explicitly via
 *   `pnpm vitest run --project unit-pg`. In CI a `postgres:16-alpine` service
 *   container backs it. Serialized (one fork, no file parallelism) so per-run DB
 *   state never overlaps; the CI job drops/recreates the database before the run.
 *
 * REQ-TEST-GATE: the default `pnpm test` runs the `unit` and `e2e` projects —
 * the e2e suite is always on, not opt-in, and `live`/`unit-pg` are never in the
 * default gate. REQ-SCRIPT-SPLIT: `test:unit` / `test:e2e` / `test:e2e:live`
 * target the individual projects.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/e2e/**"],
          env: {
            DB_DIALECT: "sqlite",
          },
        },
      },
      {
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.test.ts"],
          exclude: ["tests/e2e/live/**"],
          env: {
            DB_DIALECT: "sqlite",
          },
          // Real `app.listen` per suite: run one file at a time so bound ports
          // never collide and a streaming regression is not masked by
          // parallel teardown noise.
          pool: "forks",
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "live",
          include: ["tests/e2e/live/**/*.test.ts"],
          pool: "forks",
          fileParallelism: false,
        },
      },
      {
        test: {
          name: "unit-pg",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/e2e/**"],
          env: {
            // Drives `openDatabase` onto the PostgreSQL path (see
            // `src/db/dialect.ts` — `DB_DIALECT` falls back to `process.env`).
            DB_DIALECT: "postgres",
            // `TEST_DATABASE_URL` is resolved by `openDatabase` as a fallback
            // when `DATABASE_URL` is unset, so this project runs without the
            // real production var. CI sets this to the service-container DB;
            // locally set TEST_DATABASE_URL to a throwaway Postgres instance.
            DATABASE_URL: process.env.TEST_DATABASE_URL ?? "",
          },
          // A shared Postgres pool backs every test; serialize so per-file state
          // never overlaps and a slow native driver doesn't fight parallel load.
          pool: "forks",
          fileParallelism: false,
        },
      },
    ],
  },
});
