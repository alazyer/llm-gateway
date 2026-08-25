## Why

The LLM Gateway has no continuous integration, no typecheck gate, a broken production container entrypoint, and a test runner that scans a 601 MB gitignored worktree checkout — so a PR can merge broken TypeScript or a non-starting container with nothing to stop it. Five independent audit findings, each verified by file:line, converge on the same conclusion: the project has no automated safety net between a developer's editor and the shipped image.

This is **Improvement #1 of 5** in the parent "LLM Gateway Top 5 Improvements" plan (COM-389), sequenced first because a green CI + typecheck + buildable Dockerfile is the foundation that de-risks the remaining four improvements. Every later change will land on a branch that this gate protects.

### Verified audit evidence

1. **Broken Dockerfile entrypoint** — `Dockerfile:31` runs `CMD ["node", "dist/index.js"]` but `dist/index.js` does not exist. The actual entrypoint is `dist/server.js` (`package.json:13` confirms `"start": "node dist/server.js"`). `dist/` was inspected: it contains `server.js` and no `index.js`. A `docker build && docker run` crashes immediately with `MODULE_NOT_FOUND`.
2. **No CI pipeline at all** — no `.github/workflows/`, no `.gitlab-ci.yml`, no `.circleci/`. Nothing runs tests, typecheck, or build on PR. The `.dockerignore` excludes `.github` (line 6), implying awareness of a `.github` directory that was never populated.
3. **No root `typecheck` script** — `package.json` has only `"build:gateway": "tsc -p tsconfig.json"` (which emits). There is no fast `--noEmit` typecheck gate. `packages/shared/package.json:20` already has `"typecheck": "tsc -p tsconfig.json --noEmit"` — the pattern exists in-repo but was never added to the root.
4. **No root `vitest.config.ts`** — vitest uses defaults and discovers tests across the entire tree, including the 601 MB `.worktree/llm-gateway-release/tests/` checkout (gitignored via `.gitignore:13`, but vitest does not read `.gitignore`). Tests run twice, doubling run time and producing confusing output. `packages/web` and `packages/vscode-extension` each already have their own `vitest.config.ts`.
5. **`pnpm test` skips package tests** — root `"test": "vitest run"` only runs root `tests/` (48 files). The `packages/vscode-extension` (7 files) and `packages/web` suites are never invoked from the root script. Additionally `packages/vscode-extension/tsconfig.json:24` explicitly `exclude`s `src/**/*.test.ts`, so those tests are never typechecked.
6. **`noUnusedLocals` / `noUnusedParameters` disabled** — `tsconfig.json:31-32` have these (plus `noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`) commented out. A `tsc --noUnusedLocals --noUnusedParameters --noEmit` dry-run surfaces **exactly 20 errors across 9 files** — bounded and cheap to fix. Dead code includes unused type imports (`UsageByModel`, `DailyUsage`, `ChatTextContentPart`, `WorkspaceTokenType`, `ResponseInputImageContent`, `WorkspaceModelConfig`, `WorkspaceToken`, `WorkspaceMember`, `UsageSummary`, `GatewayModelConfig`, `CopilotProxyConfig`, `ModelChainConfig`) and unused declarations (`normalizeToolUseBlock`, `addMemberSchema`, `usageQuerySchema`, `ResponsesFunctionCallOutput`).
7. **No ESLint/Prettier/format tooling at the gateway root** — no `.eslintrc*`, no `eslint.config.*`, no `.prettierrc*`, no `.editorconfig` outside `node_modules`. The ~16.8K-LOC gateway core has zero linting. (`packages/web` gets ESLint via `@nuxtjs/eslint-module`.)

## What Changes

A single OpenSpec change establishing the CI / typecheck / Dockerfile foundation:

- **CI workflow** (`.github/workflows/ci.yml`): triggered on PR and push to `main`; runs `pnpm install --frozen-lockfile`, root `typecheck` (`tsc --noEmit`), `pnpm test` (root), `pnpm build`, and `pnpm -r test` (per-package suites). Single-Node matrix (Node 24 to match `Dockerfile`'s `node:24-alpine` and the `@types/node` `^25` baseline). Minimal and fast — caches the pnpm store.
- **Dockerfile entrypoint fix**: `CMD ["node", "dist/index.js"]` → `CMD ["node", "dist/server.js"]` (one line). The rest of the multi-stage Dockerfile already uses `corepack enable` + `pnpm` correctly against the real `pnpm-lock.yaml`.
- **Tooling scripts** added to root `package.json`: `typecheck` (`tsc -p tsconfig.json --noEmit`), `test:all` (runs root tests then `pnpm -r test`).
- **Root `vitest.config.ts`**: constrain `include` to `tests/**/*.test.ts` so vitest stops scanning `.worktree/` and `node_modules`.
- **Dead-code cleanup** (in scope, bounded): enable `noUnusedLocals` / `noUnusedParameters` in `tsconfig.json` and remove the 20 confirmed unused symbols across 9 files.

## Capabilities

### New Capabilities

- `ci-gate`: A GitHub Actions workflow that gates every PR and push to `main` on install, typecheck, root tests, build, and per-package tests.
- `typecheck-gate`: A root `typecheck` script and tsconfig strictness enabling unused-symbol detection, enforced in CI.
- `test-discovery`: A root `vitest.config.ts` that constrains test discovery to the gateway `tests/` tree and a `test:all` script that aggregates root + per-package suites.

### Modified Capabilities

- `dockerfile-build-fix`: The Dockerfile entrypoint is corrected to `dist/server.js` so the container actually starts. This change also notes (but defers) a pre-existing drift in the `dockerfile-build-fix` spec, which contradicts the shipping pnpm-based Dockerfile — see "Related OpenSpec drift" below.

## Impact

- **Code**: `Dockerfile` (one-line CMD fix), `package.json` (new `typecheck` / `test:all` scripts), `tsconfig.json` (uncomment `noUnusedLocals` / `noUnusedParameters`), new `.github/workflows/ci.yml`, new root `vitest.config.ts`, ~9 source files with unused-symbol removal. No behavioral change to the gateway runtime.
- **APIs**: None.
- **Dependencies**: No new runtime dependencies. CI uses the existing `pnpm`/`tsc`/`vitest` toolchain. (ESLint is **out of scope** for this change — see Non-goals.)
- **Config**: No new gateway config fields.
- **Tests**: Test execution is reorganized (root config constrains discovery; `test:all` aggregates). No test logic changes.

## Scope decision: lint is a fast-follow, not in this change

The audit finding #7 (no ESLint/Prettier at root) is **deferred to Improvement #5 (OpenSpec hygiene / tooling sweep)**, not included here. Rationale: the core deliverable is a green, fast CI gate. Introducing a flat ESLint config + Prettier across 16.8K LOC risks scope creep (configuring rule sets, fixing a large unknown number of violations, deciding on formatting churn) that could block the very CI gate this change is meant to establish. Dead-code removal (finding #6) *is* in scope because it is bounded (20 errors, 9 files) and directly enables the `typecheck` gate.

## Related OpenSpec drift (noted, deferred)

The existing `openspec/specs/dockerfile-build-fix/spec.md` spec **directly contradicts** the shipping Dockerfile: it mandates `npm install` and states the Dockerfile "SHALL NOT contain the strings `pnpm` or `corepack`" (spec lines 21–27), while the actual Dockerfile uses `corepack enable` + `pnpm install --frozen-lockfile` against a real `pnpm-lock.yaml`. Its archived change `openspec/changes/archive/2026-07-31-fix-dockerfile-deployment/tasks.md` has **0 of 13 tasks checked** — archived with nothing implemented.

**Recommendation (adopted):** This change fixes the Dockerfile *entrypoint* (`dist/index.js` → `dist/server.js`) because it is in-scope and verified-broken. It does **not** reconcile the `dockerfile-build-fix` spec to the pnpm reality — that spec reconciliation is deferred to Improvement #5 (OpenSpec hygiene), where the spec can be rewritten to match the shipping pnpm/corepack Dockerfile without entangling it with this CI change. The MODIFIED requirement added here to `dockerfile-build-fix` is deliberately narrow: it only asserts the correct entrypoint.

## Non-goals

- Resilience, auth, or streaming fixes (Improvements #2–#4).
- Broad OpenSpec cleanup / spec reconciliation (Improvement #5) — including rewriting `dockerfile-build-fix` to match the pnpm Dockerfile beyond the entrypoint line.
- Introducing ESLint, Prettier, or `.editorconfig` at the gateway root — deferred to Improvement #5.
- Enabling the remaining commented strictness flags (`noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature`) — deferred; only `noUnusedLocals` / `noUnusedParameters` are in scope.
- Removing the stray untracked `a.out` or touching the `fix/ai-chat-lifecycle-audit-gaps` working branch.
- Any behavioral change to the gateway runtime.
- Any code implementation in this (Architect / Specification) stage — this change produces specs only.
