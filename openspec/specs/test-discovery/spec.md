# test-discovery Specification

## Purpose
Define a root vitest configuration that constrains test discovery to the gateway `tests/` tree, and a `test:all` script that aggregates the root suite with the workspace package suites, so that all tests run exactly once and none are silently skipped.

## Requirements

### Requirement: Root vitest SHALL discover only the gateway tests/ tree

The repository root SHALL provide a `vitest.config.ts` whose `test.include` constrains test discovery to `tests/**/*.test.ts`. Vitest SHALL NOT scan `node_modules/`, `.worktree/`, or any other directory.

#### Scenario: Root test run executes each root test exactly once
- **WHEN** a developer runs `pnpm test` at the repository root
- **THEN** vitest SHALL execute the 48 files under `tests/`
- **AND** it SHALL NOT execute tests found in `.worktree/` or `node_modules/`
- **AND** no root test file SHALL appear twice in the run output

#### Scenario: A test under .worktree is not discovered
- **WHEN** the `.worktree/llm-gateway-release/tests/` checkout exists on disk
- **THEN** the root vitest run SHALL NOT include any test from that path

### Requirement: A test:all script SHALL run the root suite and every workspace package suite

Root `package.json` SHALL define a `test:all` script that runs the root suite followed by every workspace package's test script (`pnpm -r --if-present test`). The `--if-present` flag is required because not every workspace package defines a `test` script: `packages/shared` has only `build` and `typecheck` and SHALL be skipped without error. The root suite and each package suite SHALL each report their own results.

#### Scenario: test:all covers root and package suites
- **WHEN** a developer runs `pnpm test:all`
- **THEN** the root `tests/` suite SHALL execute
- **AND** the `packages/vscode-extension` suite SHALL execute
- **AND** the `packages/web` suite SHALL execute

#### Scenario: Packages without a test script are skipped without error
- **WHEN** a developer runs `pnpm test:all` (which invokes `pnpm -r --if-present test`)
- **AND** `packages/shared` has no `test` script
- **THEN** the command SHALL NOT error or exit non-zero because of `packages/shared`
- **AND** `packages/shared` SHALL be skipped silently

#### Scenario: A package-suite failure is surfaced
- **WHEN** a test in `packages/vscode-extension` fails during `pnpm test:all`
- **THEN** the command SHALL exit non-zero
- **AND** the failure SHALL be attributable to the package suite, not the root suite

### Requirement: CI SHALL run the root suite and package suites as separate steps

The CI workflow SHALL run `pnpm test` (root suite) and `pnpm -r --if-present test` (package suites) as distinct, ordered steps so a failure is attributed to the failing concern. The `--if-present` flag is required so packages without a `test` script (e.g. `packages/shared`) do not fail the step.

#### Scenario: Root and package tests run independently in CI
- **WHEN** the CI workflow executes the test steps
- **THEN** the root suite step SHALL run before the package-suites step
- **AND** each step SHALL independently pass or fail
