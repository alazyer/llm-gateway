# Plan — Live e2e verification as a gated nightly CI job

**Issue:** COM-817 (Improvement 4, Stage 1 — Planning)
**Parent:** COM-781 — LLM Gateway Top 5 Improvements
**Track:** Light (Planner → Coder → Verifier → Integration). This stage is Planner only.
**SDD:** Skipped (CI/infra change, additive, no new app capability, no wire-protocol change). No OpenSpec proposal or spec artifacts. Plan file only.
**Branch:** `feat/live-e2e-ci` (off `develop`). No remote push in this stage.

---

## The gap

The live e2e suite (`tests/e2e/live/*.live.test.ts`) and the shell helper
(`scripts/e2e-verify.sh`) both codify this project's own acceptance matrix —
**2 prompts × 3 endpoints = 6 request/response pairs** (`/v1/responses`,
`/v1/chat/completions`, `/v1/messages`, both streaming and non-streaming).
Both are **opt-in and local only**:

- The vitest `live` project self-skips with `describe.skip` unless `E2E_BASE_URL`
  is set (`tests/e2e/live/e2e-endpoints.live.test.ts:17-18`,
  `tests/e2e/live/e2e-streaming.live.test.ts:15-16`). It is excluded from the
  default `pnpm test` gate (`vitest.config.ts:52-59`).
- `scripts/e2e-verify.sh` prints a Go/No-Go table and exits 0 on 6/6 pass, but is
  never invoked by anything automatic.

So the very acceptance criteria this issue uses ("all three endpoints respond
successfully to both prompts") is **never exercised on a schedule**. A
regression in real-HTTP behavior across the three surfaces — a bad translation,
a streaming-close-timing bug, an auth-passthrough break — can land on `develop`
undetected. The existing per-PR `ci` job runs only the stubbed e2e project
(`pnpm test` → `unit` + `e2e`), which stubs the upstream via `fetchFn`
(`tests/e2e/stub-upstream.ts`) and never touches a live LLM.

This plan wires the **existing** live suite + shell helper into a **nightly**
GitHub Actions job with **graceful degradation** when no live upstream key is
available. No app code changes — only CI/infra.

---

## Design decisions (settled by this plan)

### D1 — New workflow file, not a new job in `ci.yml`

Create **`.github/workflows/live-e2e.yml`** as a separate file. Rationale:

- The nightly is a **release-confidence signal**, not a per-PR merge gate
  (the live matrix is too slow/expensive — real LLM round-trips — for every PR).
  Mixing it into `ci.yml` (which is the per-PR gate) muddies that boundary.
- A separate file gets its own `schedule` + `workflow_dispatch` triggers and
  its own `concurrency` group, and is easy to enable/disable independently.
- The existing `ci.yml` stays the merge gate, untouched.

### D2 — Nightly schedule, not per-PR

- Triggers: `schedule` (nightly) + `workflow_dispatch` (manual) + `push`/`pull_request`
  **scoped to the workflow file and the live-suite paths only** (so a change to
  the live tests or the workflow itself exercises the job on the PR that touches
  them, cheaply, without running it on every PR).
- Schedule cron uses a **non-:00 minute** per the anti-:00 convention: `17 9 * * *`
  UTC (09:17 UTC daily). GitHub Actions cron only accepts UTC.

### D3 — Graceful degradation (the core design)

The job has **two legs** selected by secret presence, implemented as a single job
with a conditional step (not a GitHub matrix — the two legs need different env
and the matrix would still run both):

- **Leg A — live upstream (when `E2E_LIVE_API_KEY` is present):** boot the gateway
  pointed at the real upstream, run the **live** matrix
  (`pnpm test:e2e:live` with `E2E_BASE_URL`), then run `scripts/e2e-verify.sh`
  for the human-readable Go/No-Go table.
- **Leg B — stubbed degradation (when `E2E_LIVE_API_KEY` is absent):** boot the
  gateway with a stubbed upstream and run the **stubbed** e2e project
  (`pnpm test:e2e`) against it over real HTTP via `E2E_BASE_URL`, plus
  `scripts/e2e-verify.sh` (which will pass against the stub because the gateway
  returns 200 with non-empty content). This proves the gateway boots, binds,
  serves all three surfaces, and `/healthz` answers — the release-confidence
  signal minus the live-LLM dependency.

  > **Note:** the stubbed e2e project (`pnpm test:e2e`) already boots its own
  > in-process gateway via the harness (`tests/e2e/harness.ts`) and is part of
  > the per-PR gate. In Leg B we instead boot a standalone gateway process
  > (the way Leg A does) and point `E2E_BASE_URL` at it, so the live suite's
  > `describe.skip` gate is satisfied and the same `E2E_BASE_URL`-driven
  > assertions run — exercising the **process-boot + real-HTTP** path that the
  > nightly is meant to guard, which the in-process harness does not. The
  > upstream is stubbed by pointing the gateway's model at a stub URL.

  Leg B's value is narrow but real: it catches boot/bind/serve regressions on a
  schedule even when no live key is configured. It is **not** a substitute for
  Leg A — the live key question (D5) gates whether we get true live coverage.

The leg is chosen at runtime by checking `secrets.E2E_LIVE_API_KEY`. Because
GitHub does not expose secret presence directly in `if:`, the standard idiom is a
job-level `env: HAS_LIVE_KEY: ${{ secrets.E2E_LIVE_API_KEY != '' }}` then
`if: env.HAS_LIVE_KEY == 'true'` / `if: env.HAS_LIVE_KEY != 'true'` on the two
groups of steps. (Step-level `if` on `env.HAS_LIVE_KEY` is the supported form;
`secrets.*` references in `if:` are not allowed, hence the env bridge.)

### D4 — Gateway boot + teardown in CI

The gateway is a long-running server. In CI it must be:

1. **Started in the background** on a non-default port: `PORT=3001`. Two boot
   options:
   - `pnpm dev` (`tsx watch src/server.ts`) — no build step, but `tsx watch`
     is a watcher (restarts on file change); acceptable in CI since the file
     tree is static during the run, but a watcher process is a slightly odd
     fit for a one-shot job.
   - `pnpm build && pnpm start` (`node dist/server.js`) — closer to the
     production runtime (matches `Dockerfile`'s `node:24-alpine` path), no
     watcher. **Preferred** — the nightly should exercise the built artifact,
     and it also exercises `pnpm build` (which the per-PR `ci` job already
     does, so the build is known-good before the nightly adds its own run).
   - The plan specifies **Leg A and Leg B both use `pnpm build && pnpm start`**
     for consistency and production fidelity.
2. **Waited on** via `/healthz` polling before the matrix runs (see Step 4 —
   a workflow-level assertion that the gateway started and `/healthz` returned
   200). The gateway exposes `GET /healthz` (`src/app.ts:344`). A bounded retry
   loop (e.g. 30 tries × 2s) with `curl -sf http://localhost:3001/healthz`.
3. **Stopped** after the matrix — capture the PID (`GATEWAY_PID=$!` after
   backgrounding) and `kill $GATEWAY_PID` in an `if: always()` step. Never
   leave a running instance (explicit requirement).
4. **Config + DB** — the gateway needs a config to boot. CI must generate a
   throwaway `gateway.config.yaml` (the file is gitignored) and point
   `GATEWAY_CONFIG_PATH` at it, set `GATEWAY_DB_PATH` to a temp path (default
   `./data/gateway.db` is fine on the ephemeral runner), and inject the
   upstream key as the env var named by the model's `api_key_env`. See Step 2.

### D5 — Open question for Jacob (live upstream API key)

The live matrix needs a **real upstream LLM API key** as a CI secret. If none is
available, the job **gracefully degrades** to Leg B (stubbed) per D3. The plan
flags this explicitly and makes Leg B the safe default — the nightly never
**fails** solely because a key is absent; it runs the stubbed leg and reports
which leg ran. Jacob's decision: is a live upstream key available as a CI
secret? If yes → add `E2E_LIVE_API_KEY` (plus `E2E_MODEL`, and the upstream
base URL / `api_key_env` wiring) and the nightly runs Leg A. If no → the nightly
runs Leg B indefinitely (still useful, narrower).

### D6 — Not a merge gate (initially)

The nightly is a **release-confidence signal**, not a merge gate. Do **not**
add it as a required status check on `develop`/`main` initially — the existing
per-PR `ci.yml` remains the merge gate. Trade-off to revisit later (flagged in
trade-offs): once the nightly is green for N consecutive runs, it *could* become
a required gate for releases (tag pushes) — but that is a future decision, not
this stage.

---

## Required CI secrets

| Secret | Required? | Used by | Notes |
| --- | --- | --- | --- |
| `E2E_LIVE_API_KEY` | **Optional** (gates Leg A vs Leg B) | Gateway model `api_key_env` | The real upstream LLM API key. Absent → Leg B (stubbed). This is the D5 open question. |
| `E2E_MODEL` | Required for Leg A; optional for Leg B | `pnpm test:e2e:live`, `e2e-verify.sh` | Model name to send. Default in tests is `glm-5.1`. Set to a model the live key can serve. |
| `E2E_LIVE_BASE_URL` | Required for Leg A | Gateway model `base_url` | The real upstream base URL (e.g. `https://provider.example/v1`). Stays a secret/non-public to avoid leaking the provider endpoint; not sensitive per se but kept out of the workflow file. |
| `E2E_AUTH` | Optional | `scripts/e2e-verify.sh` only | Gateway auth token (`Authorization: Bearer …`), **only** if the gateway has auth enabled. The vitest live tests do **not** send auth headers, so this only affects the shell helper. Default: unset (no auth). |

> **Note on `E2E_BASE_URL`:** this is the **gateway's** URL (`http://localhost:3001`),
> set as a step env var, **not** a secret. It is local to the runner.

> **Note on `E2E_AUTH` vs the vitest live tests:** the shell helper
> (`scripts/e2e-verify.sh`) honors `E2E_AUTH`; the vitest live tests
> (`tests/e2e/live/*.live.test.ts`) currently send **no** auth header. If the
> gateway has auth enabled in CI, the vitest live tests would 401. The plan
> assumes the CI gateway boots **without auth** (no auth token configured) so
> both the vitest tests and the shell helper succeed unconditionally. If auth
> must be enabled, the Coder should also thread `E2E_AUTH` into the vitest live
> tests' `fetch` headers — a small test change flagged in Step 5.

---

## Implementation steps

```json
{
  "implementation_steps": [
    {
      "step": 1,
      "description": "Create the new GitHub Actions workflow file with triggers (nightly cron at a non-:00 minute + workflow_dispatch + path-filtered push/PR), the toolchain setup (Node 24, pnpm 11.22.0, frozen-lockfile install), and the concurrency group. Mirror the existing ci.yml toolchain exactly.",
      "files": [".github/workflows/live-e2e.yml"],
      "execution_type": "new_file",
      "depends_on": null,
      "parallelizable": false
    },
    {
      "step": 2,
      "description": "Add the gateway-config generation step: write a throwaway gateway.config.yaml (gitignored) with one model pointing at the upstream base_url (Leg A: E2E_LIVE_BASE_URL; Leg B: a stub URL), api_key_env: E2E_LIVE_API_KEY, supports_streaming/tools true, default_model set. Set GATEWAY_CONFIG_PATH, GATEWAY_DB_PATH=./data/gateway.db (ephemeral on the runner), PORT=3001, HOST=127.0.0.1, LOG_LEVEL=info. Use a heredoc step (or a committed template under .github/live-e2e/) to emit the YAML — the Coder decides; a committed template is cleaner and reviewable.",
      "files": [".github/workflows/live-e2e.yml"],
      "execution_type": "new_file",
      "depends_on": ["1"],
      "parallelizable": false
    },
    {
      "step": 3,
      "description": "Add the build + backgrounded gateway start step: pnpm build, then (PORT=3001 ... pnpm start &) capturing GATEWAY_PID=$!. Export E2E_LIVE_API_KEY into the gateway's env only in Leg A (Leg B leaves it unset so the gateway's model has no live key — but Leg B must then use a stub base_url; see Step 2). Use the env.HAS_LIVE_KEY bridge to branch.",
      "files": [".github/workflows/live-e2e.yml"],
      "execution_type": "new_file",
      "depends_on": ["2"],
      "parallelizable": false
    },
    {
      "step": 4,
      "description": "Add the /healthz readiness poll: a bounded retry loop (e.g. for i in 1..30: curl -sf http://localhost:3001/healthz && break; sleep 2; done), failing the job if /healthz never returns 200. This is the workflow-level assertion that the gateway started before the matrix runs (deliverable #5).",
      "files": [".github/workflows/live-e2e.yml"],
      "execution_type": "new_file",
      "depends_on": ["3"],
      "parallelizable": false
    },
    {
      "step": 5,
      "description": "Add the matrix-run step with graceful degradation (D3): if env.HAS_LIVE_KEY == 'true' (Leg A) run E2E_BASE_URL=http://localhost:3001 E2E_MODEL=$E2E_MODEL pnpm test:e2e:live; else (Leg B) run E2E_BASE_URL=http://localhost:3001 E2E_MODEL=$E2E_MODEL pnpm test:e2e:live (the live tests run because E2E_BASE_URL is set; the gateway is stubbed in Step 2 so they pass without a live LLM) OR pnpm test:e2e. Then run scripts/e2e-verify.sh with E2E_BASE_URL=http://localhost:3001 for the Go/No-Go table in both legs. If auth must be enabled, thread E2E_AUTH into tests/e2e/live/*.live.test.ts fetch headers (small test change) — only if Jacob confirms auth is required; otherwise leave the tests untouched.",
      "files": [".github/workflows/live-e2e.yml", "tests/e2e/live/e2e-endpoints.live.test.ts", "tests/e2e/live/e2e-streaming.live.test.ts"],
      "execution_type": "modify",
      "depends_on": ["4"],
      "parallelizable": false
    },
    {
      "step": 6,
      "description": "Add the gateway teardown step (if: always()): kill $GATEWAY_PID; never leave a running instance. Add a logs-on-failure upload step: if the matrix step fails, upload the gateway stdout/stderr (redirected to a log file at start) as a workflow artifact using actions/upload-artifact@v4.",
      "files": [".github/workflows/live-e2e.yml"],
      "execution_type": "new_file",
      "depends_on": ["5"],
      "parallelizable": false
    },
    {
      "step": 7,
      "description": "Update README.md testing section to document the nightly live-e2e job: what it runs, the two legs, the required/optional secrets, and how to trigger it manually (workflow_dispatch). Keep the existing test-tier table; add a short subsection under Testing.",
      "files": ["README.md"],
      "execution_type": "modify",
      "depends_on": ["6"],
      "parallelizable": false
    }
  ]
}
```

---

## Test additions

Likely **none** to the test suite itself. The live suite
(`tests/e2e/live/*.live.test.ts`) and the shell helper already exist and codify
the 2×3 matrix. The plan adds:

- A **workflow-level assertion** that the gateway booted and `/healthz`
  returned 200 before the matrix runs (Step 4) — this is a CI step, not a test
  file.
- **Optionally**, threading `E2E_AUTH` into the vitest live tests' `fetch`
  headers (Step 5) — **only** if Jacob confirms the CI gateway must run with
  auth enabled. If the CI gateway boots without auth (the plan's default), the
  tests are untouched.

`test_count: 0` (no new test cases; the existing 6 live assertions + 6 streaming
assertions are what the nightly exercises).

---

## Trade-offs

1. **Nightly vs per-PR (cost/latency):** The live matrix makes real LLM
   round-trips (slow, costs upstream tokens). Running it on every PR would
   slow the merge gate and spend budget. Nightly trades detection latency
   (up to ~24h) for cost — acceptable for a release-confidence signal. The
   path-filtered push/PR trigger (D2) gives cheap on-demand runs when the
   live tests or workflow themselves change.
2. **Merge-gate vs release-confidence signal:** Not gating `develop` merges on
   the nightly initially (D6). A regression can land and persist up to ~24h
   before the nightly catches it. The per-PR `ci.yml` (stubbed e2e) remains
   the merge gate and catches structural regressions immediately; the nightly
   catches live-HTTP regressions the stub can't. Revisit: once green for N
   nights, the nightly *could* gate release tag pushes.
3. **Graceful-degradation complexity:** Two legs (D3) doubles the test matrix
   reasoning. The `env.HAS_LIVE_KEY` bridge is a minor GitHub Actions idiom
   (step-level `if` can't reference `secrets.*` directly). Complexity is
   contained to the workflow file; no app code branches on it.
4. **Dependency on a live upstream API key (D5):** Without `E2E_LIVE_API_KEY`,
   the nightly runs Leg B only — stubbed, narrower. It still proves boot/bind/
   serve/`/healthz` on a schedule, but not real-LLM translation. The plan
   makes Leg B the safe default so the nightly is useful immediately, and
   Leg A lights up the moment a key is added — no workflow change needed,
   just a secret.
5. **`pnpm start` (built) vs `pnpm dev` (tsx watch):** The plan uses
   `pnpm build && pnpm start` for production fidelity and to exercise the
   build. Cost: ~one extra build step per nightly (cheap; already proven by
   per-PR `ci`). Benefit: the nightly guards the actual production runtime
   path, not the dev watcher.
6. **Auth in CI:** Booting the CI gateway without auth (plan default) keeps
   both the vitest live tests and the shell helper working unchanged. If auth
   is required, the small test change (Step 5) is contained to the two live
   test files.

---

## Open questions

1. **[For Jacob] Is a live upstream API key available as a CI secret?** (D5.)
   If yes → add `E2E_LIVE_API_KEY` + `E2E_LIVE_BASE_URL` + `E2E_MODEL`; the
   nightly runs Leg A (live). If no → the nightly runs Leg B (stubbed)
   indefinitely; still useful, narrower. **The job never fails solely because
   the key is absent.**
2. **[For Jacob] Should the CI gateway run with auth enabled?** If yes, the
   vitest live tests need `E2E_AUTH` threaded into their `fetch` headers
   (Step 5), and `E2E_AUTH` becomes a required secret. If no (default), no
   test change.
3. **[Future, not this stage] Should the nightly become a required gate for
   release tag pushes?** (D6.) Deferred — a release-gating decision, not a
   Stage-1 planning decision.

---

## Handoff notes

- **No remote push** in this stage. The plan file is committed to
  `feat/live-e2e-ci` locally only; the Coder picks up the branch in Stage 2.
- The Coder implements Steps 1–7. Step 5 is the only step that may touch test
  files, and only conditionally (open question 2). Steps 1–4, 6 are pure
  workflow YAML; Step 7 is a README doc update.
- The Verifier (Stage 3) validates by: (a) running the new workflow locally
  via `act` or by triggering `workflow_dispatch` on a branch, (b) confirming
  Leg B passes without `E2E_LIVE_API_KEY`, (c) confirming the gateway is
  killed (no lingering process), (d) confirming `/healthz` is polled before
  the matrix runs.
- All file references are repo-relative. `working_directory` is
  `~/Codes/agentic/llm-gateway` (absolute: `/Users/u0047928/Codes/agentic/llm-gateway`).
- SDD is skipped (CI/infra change, additive). The live e2e matrix is the gate.
