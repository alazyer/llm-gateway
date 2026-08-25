## 1. Dockerfile entrypoint fix

- [ ] 1.1 In `Dockerfile:31`, change `CMD ["node", "dist/index.js"]` to `CMD ["node", "dist/server.js"]`. No other Dockerfile lines change.
- [ ] 1.2 Locally verify: `docker build -t llm-gateway-ci-foundation .` then run it with a mounted config and confirm the gateway starts (no `MODULE_NOT_FOUND`) and `/healthz` returns 200.

## 2. Root typecheck script

- [ ] 2.1 Add `"typecheck": "tsc -p tsconfig.json --noEmit"` to the `scripts` block in root `package.json` (place it next to `build:gateway`).
- [ ] 2.2 Run `pnpm typecheck` and confirm it reports 0 errors on the current codebase before the unused-strictness step (establishing a green baseline).

## 3. Enable unused-symbol strictness and remove dead code

- [ ] 3.1 In `tsconfig.json`, uncomment `"noUnusedLocals": true` (line 31) and `"noUnusedParameters": true` (line 32). Leave `noImplicitReturns`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `noPropertyAccessFromIndexSignature` commented.
- [ ] 3.2 Remove the 12 unused type/import declarations (verified by `tsc --noUnusedLocals --noUnusedParameters --noEmit`):
  - `src/db/seed.ts:11` — `GatewayModelConfig`, `CopilotProxyConfig` (on the `../config.js` import line)
  - `src/db/seed.ts:18` — `ModelChainConfig` (on the `../contracts.js` import line)
  - `src/routes/admin-workspaces.ts:9` — `WorkspaceModelConfig`, `WorkspaceToken`, `WorkspaceMember`, `UsageSummary`, `UsageByModel`, `DailyUsage`
  - `src/translation/anthropic/request.ts:14` — `ChatTextContentPart`
  - `src/translation/request.ts:11` — `ResponseInputImageContent`
  - `src/translation/stream.ts:13` — `ResponsesFunctionCallOutput`
  - `src/workspace/storage.ts:13` — `WorkspaceTokenType`
- [ ] 3.2.1 Before removing the 3 value declarations in 3.3, run a repo-wide usage audit confirming each symbol has zero non-declaration references outside its own file: `grep -rn "\b<symbol>\b" src packages --include='*.ts'` for `addMemberSchema`, `usageQuerySchema`, `normalizeToolUseBlock`. `tsc --noUnusedLocals` only proves a symbol is unused *within its file*; it does not detect dynamic or re-exported usage, so this grep is the gate, not tsc. (Verified at spec time: each of the 3 appears only at its declaration site.) If any non-declaration reference is found, do NOT delete — restore the symbol and flag it as an `open_question`.
- [ ] 3.3 Remove the 3 unused value declarations:
  - `src/routes/admin-workspaces.ts:42` — `addMemberSchema`
  - `src/routes/admin-workspaces.ts:51` — `usageQuerySchema`
  - `src/translation/anthropic/request.ts:192` — `normalizeToolUseBlock`
- [ ] 3.4 Address the 5 unused locals — apply per site, not uniformly:
  - `src/app.ts:91` — `request`: **mandatory `_request` prefix** (do not delete). This is the first positional arg of the `app.get("/healthz", async (request, reply) => ...)` Fastify route handler; Fastify always invokes `(request, reply)`, so dropping it would bind `reply` to the request position and break the handler at runtime. Rename to `_request`.
  - `src/routes/responses.ts:1595` — `settings`: **safe drop**. Trailing callback arg in `transportFactory: (model, settings) => ...` — omit to `(model) =>`.
  - `src/routes/responses.ts:1610` — `settings`: **safe drop** (same trailing-arg pattern as 1595).
  - `src/workspace/usage.ts:111` — `payload`: **safe drop**. This is a local `const` inside a `try` block, not a parameter; remove the declaration entirely.
- [ ] 3.5 Run `pnpm typecheck` and confirm 0 errors. Run `pnpm test` and confirm no test referenced the removed symbols (if one did, restore it and reconsider).

## 4. Root vitest config

- [ ] 4.1 Create `vitest.config.ts` at the repo root with `test.include = ['tests/**/*.test.ts']` (constrain discovery to the gateway `tests/` tree; stop scanning `.worktree/` and `node_modules`).
- [ ] 4.2 Run `pnpm test` and confirm exactly the 48 root test files run once (no duplicate runs, no `.worktree/` tests).
- [ ] 4.3 Add `"test:all": "pnpm test && pnpm -r --if-present test"` to root `package.json` `scripts`. The `--if-present` flag is required: `packages/shared` has no `test` script, so `pnpm -r test` without it errors with "Missing script: test".
- [ ] 4.4 Run `pnpm test:all` and confirm root + `packages/vscode-extension` + `packages/web` suites all execute.

## 5. CI workflow

- [ ] 5.1 Create `.github/workflows/ci.yml` triggered on `pull_request` and `push` to `main`.
- [ ] 5.2 Job: `setup` — `actions/checkout@v4`, `pnpm/action-setup@v4` (pnpm 11.22.0 to match `packageManager`), `actions/setup-node@v4` with `node-version: 24` and `cache: pnpm`.
- [ ] 5.3 Step: `pnpm install --frozen-lockfile`.
- [ ] 5.4 Step: `pnpm typecheck`.
- [ ] 5.5 Step: `pnpm test` (root suite).
- [ ] 5.6 Step: `pnpm -r --if-present test` (package suites — `--if-present` so `packages/shared`, which has no `test` script, does not fail the step).
- [ ] 5.7 Step: `pnpm build`.
- [ ] 5.8 Do **not** modify `.dockerignore`. The `.github` exclusion (line 6) is intentional and correct — workflow YAML has no business in a production runtime image. This is an explicit non-action, not an open decision.
- [ ] 5.9 Verify the workflow runs end-to-end on a PR and all steps are green.

## 6. Final validation

- [ ] 6.1 Run `openspec validate ci-typecheck-dockerfile-foundation` and resolve any errors.
- [ ] 6.2 Confirm `pnpm typecheck && pnpm test:all && pnpm build` all pass locally on Node 24.
- [ ] 6.3 Confirm the Docker image builds and starts with the corrected entrypoint (task 1.2).
- [ ] 6.4 Update `README.md` "Development" section with the `typecheck`, `test:all`, and CI-badge pointers (docs only, no behavior change).
