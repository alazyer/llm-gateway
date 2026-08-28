## Context

The LLM Gateway is a TypeScript Fastify gateway with three workspace packages (`packages/shared`, `packages/web`, `packages/vscode-extension`). It ships via a multi-stage Dockerfile but has no CI, no typecheck gate, a wrong container entrypoint, and a test runner that walks a 601 MB gitignored `.worktree/` checkout. Five audit findings (verified by file:line — see `proposal.md`) all point at the same gap: there is no automated safety net between a developer's editor and the shipped image.

This change establishes that safety net as the foundation for the remaining four improvements in COM-389. It is specification-only in this stage.

## Goals / Non-Goals

**Goals:**
- Gate every PR and push to `main` on install + typecheck + tests + build.
- Add a fast root `typecheck` (`tsc --noEmit`) gate distinct from the emitting `build`.
- Stop vitest from scanning `.worktree/` and `node_modules`; aggregate root + package suites via one `test:all` script.
- Fix the Dockerfile entrypoint so the container actually starts.
- Enable `noUnusedLocals` / `noUnusedParameters` and remove the 20 confirmed dead symbols so the typecheck gate is green on day one.

**Non-Goals:**
- ESLint / Prettier / `.editorconfig` (deferred to Improvement #5).
- Reconciling the `dockerfile-build-fix` spec beyond the entrypoint line (deferred to #5).
- The remaining commented strictness flags (`noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`).
- Any runtime behavioral change.
- Any code implementation in this stage.

## Decisions

### 1. CI matrix: single Node 24, not a multi-version matrix

The workflow runs on **Node 24 only**. Rationale:
- `Dockerfile:3` pins `FROM node:24-alpine`. The CI runtime must match the deployment target — a green CI on Node 20 would be meaningless if the container runs Node 24.
- `devDependencies` pin `@types/node ^25.9.2` and `typescript ^6.0.3`, both modern; the repo is clearly committed to current Node.
- A single-version matrix is minimal and fast, satisfying the "green, fast CI gate is the deliverable" constraint. Multi-version coverage can be added later if the project ever needs to support a range.

### 2. Test-running strategy: root `vitest.config.ts` constrains discovery; `pnpm -r test` runs package suites

Two distinct problems are solved separately:
- **Discovery problem** (finding #4): root `vitest run` has no config, so vitest walks the whole tree and finds the `.worktree/` tests. Fix: add a root `vitest.config.ts` with `test.include = ['tests/**/*.test.ts']`. This is the minimal, correct constraint — the root suite is exactly the 48 files in `tests/`.
- **Coverage problem** (finding #5): the root `test` script never invokes the `packages/vscode-extension` and `packages/web` suites. Fix: add a `test:all` script that runs root tests then `pnpm -r test` (recursive across workspaces). The package suites already have their own `vitest.config.ts` files and `test` scripts, so `pnpm -r test` works without per-package changes.

CI runs `pnpm test` (root, fast feedback) and `pnpm -r test` (package suites) as separate steps so a failure in one is attributed clearly. The root `test:all` script chains both for local use.

**Why not a single root config that includes everything?** The packages have distinct environments: `packages/web` is Nuxt (needs `nuxt` vitest integration), `packages/vscode-extension` needs `@vscode` types. A unified root config would couple them and require environment-aware setup. Per-package configs with `pnpm -r` preserves the existing, working boundaries.

### 3. Typecheck gate: root `tsc --noEmit` + enable unused-symbol checks

- Add `"typecheck": "tsc -p tsconfig.json --noEmit"` to root `package.json`, mirroring `packages/shared/package.json:20`.
- Uncomment `noUnusedLocals` / `noUnusedParameters` in `tsconfig.json` (lines 31–32) and remove the 20 confirmed unused symbols across 9 files. The dry-run (`tsc --noEmit --noUnusedLocals --noUnusedParameters`) returned exactly 20 errors in 9 files — bounded and cheap to fix before the gate goes green.
- The other four commented strictness flags are **left commented**. Enabling them is a separate decision with an unbounded error count; including them would block the CI gate on work outside this change's scope.

**Why `noEmit` rather than reusing `build`?** `build:gateway` emits `dist/`. A typecheck should be a fast, side-effect-free gate; `--noEmit` is ~3× faster and never leaves artifacts that confuse a subsequent `build` step. The existing `build` script is unchanged.

### 4. Dockerfile: fix the entrypoint, leave the package manager alone

- Change `Dockerfile:31` from `CMD ["node", "dist/index.js"]` to `CMD ["node", "dist/server.js"]`. One line. `dist/server.js` is the compiled entrypoint (`src/server.ts`), confirmed present in `dist/` and matching `package.json:13` (`"start": "node dist/server.js"`).
- **Do not** convert the Dockerfile from pnpm to npm. The archived `dockerfile-build-fix` spec demands npm, but the shipping reality — a real `pnpm-lock.yaml` (482.9 KB), `corepack enable`, and a pnpm workspace (`pnpm-workspace.yaml`) — is correct and working except for the entrypoint. Converting to npm would discard the lockfile fidelity and break workspace resolution. The spec reconciliation (npm → pnpm) is deferred to Improvement #5.

### 5. pnpm store caching in CI

Cache the pnpm store (`~/.local/share/pnpm/store` or `Setup-pnpm`'s default) using `actions/setup-node`'s cache or `pnpm/action-setup` with `cache: true`. This is the single highest-impact CI speedup. Lockfile is frozen (`--frozen-lockfile`) in both install and Dockerfile, so the cache is stable.

### 6. Dead-code removal: remove, don't suppress

Each of the 20 unused symbols is removed rather than `// eslint-disable`d or underscore-prefixed. All 20 are genuinely unused (verified by the `--noUnusedLocals/--noUnusedParameters` dry-run). Removing them is the correct signal: if a symbol turns out to be needed (e.g., an exported type consumed elsewhere), the implementer re-adds it at that point. The full list is enumerated in `tasks.md`.

## Risks / Trade-offs

- **CI only on Node 24 masks version-specific breakage.** If a contributor runs Node 20 locally, they may get a green local run that CI (Node 24) rejects, or vice versa. Acceptable: the deployment target is Node 24, and matching it is more valuable than range coverage. Mitigation: document the Node version requirement in README (Improvement #5 / docs).
- **`noUnusedLocals` / `noUnusedParameters` is mildly strict for contributors.** Future PRs that leave a temporary unused import will fail CI. This is the intended behavior (it is a gate), but it raises the friction of small PRs. Acceptable: removing dead code is cheap, and the flag is standard for TS projects of this size.
- **`test:all` / `pnpm -r test` is slower than a single run.** Running root + package suites separately adds wall-clock. Acceptable: correctness over speed, and caching + parallel jobs (a future enhancement) can reduce it. The single Node matrix keeps total job count low.
- **Dockerfile fix is not gated by CI — only by the local-verify task.** This change does **not** add a `docker build` step to CI, deliberately. A `docker build` gate here would conflate two concerns: "the image builds" (Dockerfile correctness — this change's concern) and "the image boots and serves traffic" (runtime behavior, which bleeds toward Improvements #2–#4). Adding buildx/cache setup also costs minutes and would slow the very gate this change establishes. **Implication for future readers: a green CI does NOT prove the container boots.** The entrypoint fix is gated solely by the local `docker build && docker run` + `/healthz` check in `tasks.md` 1.2. A `docker/build-push-action` CI step (build + boot + healthcheck) is the natural fast-follow, deferred to Improvement #5 so it lands with the broader tooling sweep rather than entangling this foundation change.
- **`vitest.config.ts` `include` could hide future test locations.** If a contributor adds tests outside `tests/` (e.g., co-located `src/*.test.ts`), the root config will not pick them up. Acceptable: the repo convention is a `tests/` directory (48 files there, zero co-located tests in `src/`); the constraint codifies the existing convention. The vscode-extension package co-locates tests under `src/`, but it has its own config and is unaffected.
