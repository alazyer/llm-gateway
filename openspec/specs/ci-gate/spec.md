# ci-gate Specification

## Purpose
Define a GitHub Actions continuous-integration gate that runs on every pull request and every push to `main`, blocking merges that break install, typecheck, tests, or build.

## Requirements

### Requirement: CI SHALL gate every pull request and push to main

The repository SHALL provide a GitHub Actions workflow (`.github/workflows/ci.yml`) triggered on `pull_request` (any target) and `push` to the `main` branch. The workflow SHALL fail the PR if any gated step fails; merging SHALL require the CI check to pass.

#### Scenario: Pull request triggers the full gate
- **WHEN** a pull request is opened or updated against any branch
- **THEN** the workflow SHALL run every gated step (install, typecheck, root tests, package tests, build)
- **AND** the pull request SHALL show the CI check as required before merge

#### Scenario: Push to main triggers the full gate
- **WHEN** a commit is pushed directly to `main`
- **THEN** the workflow SHALL run the same gated steps
- **AND** a failure SHALL surface as a failed workflow run on the commit

### Requirement: CI SHALL install dependencies from a frozen lockfile on the pinned Node version

The workflow SHALL install dependencies with `pnpm install --frozen-lockfile` on Node 24 (matching `Dockerfile`'s `node:24-alpine` and the project's `@types/node` baseline). The pnpm store SHALL be cached.

#### Scenario: Install uses the frozen lockfile
- **WHEN** the install step runs
- **THEN** it SHALL invoke `pnpm install --frozen-lockfile`
- **AND** it SHALL fail if `pnpm-lock.yaml` is out of sync with `package.json`

#### Scenario: CI runs on Node 24
- **WHEN** the workflow executes
- **THEN** the Node runtime version SHALL be 24
- **AND** the pnpm version SHALL match the `packageManager` field in `package.json`

### Requirement: CI SHALL run typecheck, root tests, package tests, and build as separate gated steps

The workflow SHALL execute, in order: `pnpm typecheck`, `pnpm test` (root suite), `pnpm -r --if-present test` (package suites), and `pnpm build`. The `--if-present` flag is required so packages without a `test` script (e.g. `packages/shared`) do not fail the step. Each step SHALL run as a distinct workflow step so a failure is attributed to the failing concern.

#### Scenario: All steps green on a clean PR
- **WHEN** a PR contains no typecheck, test, or build regressions
- **THEN** every gated step SHALL pass
- **AND** the overall CI check SHALL be green

#### Scenario: Typecheck failure blocks the PR
- **WHEN** a PR introduces a TypeScript error
- **THEN** the `pnpm typecheck` step SHALL fail
- **AND** subsequent steps SHALL not be required to pass for the check to be red

#### Scenario: A package-suite failure blocks the PR
- **WHEN** a PR breaks a test in `packages/vscode-extension` or `packages/web`
- **THEN** the `pnpm -r --if-present test` step SHALL fail
- **AND** the CI check SHALL be red
