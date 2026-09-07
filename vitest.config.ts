import { defineConfig } from "vitest/config";

/**
 * Test gate split.
 *
 * Two projects under one config (the vitest `projects` / workspace feature):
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
 *
 * REQ-TEST-GATE: the default `pnpm test` runs the `unit` and `e2e` projects —
 * the e2e suite is always on, not opt-in, and `live` is never in the default
 * gate. REQ-SCRIPT-SPLIT: `test:unit` / `test:e2e` / `test:e2e:live` target the
 * individual projects.
 */
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["tests/**/*.test.ts"],
          exclude: ["tests/e2e/**"],
        },
      },
      {
        test: {
          name: "e2e",
          include: ["tests/e2e/**/*.test.ts"],
          exclude: ["tests/e2e/live/**"],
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
    ],
  },
});
