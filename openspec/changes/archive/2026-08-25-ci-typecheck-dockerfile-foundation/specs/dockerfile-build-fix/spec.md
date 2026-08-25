## Purpose
Correct the production container entrypoint so the built image actually starts. The shipping multi-stage Dockerfile already uses `corepack enable` + `pnpm install --frozen-lockfile` correctly against the real `pnpm-lock.yaml`; only the final `CMD` is wrong.

## MODIFIED Requirements

### Requirement: Dockerfile SHALL produce a working container image

The Dockerfile SHALL use a multi-stage build to compile the TypeScript gateway and produce a minimal production image that starts successfully. The final stage `CMD` SHALL reference the compiled entrypoint that actually exists (`dist/server.js`), matching the `package.json` `start` script.

#### Scenario: Container builds and starts successfully
- **WHEN** `docker build .` is run from the project root
- **THEN** the build SHALL complete without errors
- **AND** `docker run -e GATEWAY_CONFIG_PATH=/app/gateway.yaml -v ./gateway.yaml:/app/gateway.yaml -p 3000:3000 <image>` SHALL start the gateway on port 3000 without a `MODULE_NOT_FOUND` error

#### Scenario: CMD references the existing compiled entrypoint
- **WHEN** the Dockerfile is inspected
- **THEN** the final `CMD` SHALL be `["node", "dist/server.js"]`
- **AND** `dist/server.js` SHALL exist in the build stage's compiled output

#### Scenario: Container responds to health check
- **WHEN** the container is running with a mounted config that defines ≥1 model and (where the seed path requires it) a reachable/seeded DB
- **AND** a GET request is made to `/healthz`
- **THEN** the container SHALL respond with HTTP 200 and `{ ok: true, models: N }` where N is the number of configured models (N ≥ 1 under the precondition above)

## Non-goal (deferred to Improvement #5)

The pre-existing `dockerfile-build-fix` requirement mandating `npm install` and forbidding the strings `pnpm` or `corepack` contradicts the shipping Dockerfile. Reconciling that requirement to the pnpm/corepack reality is **out of scope** for this change and is deferred to Improvement #5 (OpenSpec hygiene). This change modifies only the entrypoint line.
