# typecheck-gate Specification

## Purpose
Define a root `typecheck` script and TypeScript strictness settings that detect type errors and unused declarations without emitting artifacts, fast enough to run on every save and every PR.

## Requirements

### Requirement: The root package SHALL provide a fast, non-emitting typecheck script

Root `package.json` SHALL define a `typecheck` script that runs `tsc -p tsconfig.json --noEmit`. It SHALL NOT emit `dist/` artifacts and SHALL be distinct from the emitting `build` script.

#### Scenario: Developer runs the typecheck gate locally
- **WHEN** a developer runs `pnpm typecheck`
- **THEN** TypeScript SHALL type-check the gateway `src/` tree without writing files to `dist/`
- **AND** the command SHALL exit non-zero on any type error

#### Scenario: CI runs the typecheck gate
- **WHEN** the CI workflow runs the `pnpm typecheck` step
- **THEN** it SHALL pass only if the project type-checks with zero errors

### Requirement: TypeScript SHALL reject unused locals and unused parameters

`tsconfig.json` SHALL enable `noUnusedLocals` and `noUnusedParameters`. The gateway source SHALL contain zero unused local variables, unused parameters, or unused imports.

#### Scenario: Unused import is rejected
- **WHEN** a source file imports a symbol that is never referenced
- **THEN** `pnpm typecheck` SHALL report a `TS6133`/`TS6196` error and exit non-zero

#### Scenario: Unused function declaration is rejected
- **WHEN** a non-exported function is declared but never called
- **THEN** `pnpm typecheck` SHALL report an error and exit non-zero

#### Scenario: All declared symbols are used
- **WHEN** `pnpm typecheck` runs against the current gateway source
- **THEN** it SHALL report zero `noUnusedLocals`/`noUnusedParameters` errors
- **AND** the exit code SHALL be zero
