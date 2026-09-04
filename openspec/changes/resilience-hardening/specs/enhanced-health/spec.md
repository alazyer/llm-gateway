## MODIFIED Requirements

### Requirement: Health check SHALL optionally probe upstream connectivity
When `health_probe_enabled` is configured, the `/healthz` endpoint SHALL attempt a lightweight upstream connectivity check against **every configured model's base URL** (deduplicated by `baseUrl`, so multiple models on the same provider issue one probe, not N), probing each `${baseUrl}/models` concurrently via `Promise.allSettled` with a per-probe timeout (`AbortSignal.timeout(5000)`, the existing 5s timeout now applied per-provider rather than to a single URL). This SHALL only run when at least one model is available; if no models are configured, health remains HTTP 200 and reports unconfigured state. The probe SHALL aggregate the per-`baseUrl` reachability into an aggregate `upstream` field — `"reachable"` iff all probed base URLs are reachable, `"unreachable"` if none are reachable, and `"degraded"` if some-but-not-all are reachable — and SHALL include a per-model `upstreams` array (`[{ baseUrl, status: "reachable"|"unreachable", latencyMs? }]`) in the response so an operator can see which provider is down. The aggregate health SHALL be determined by a configurable quorum (`health_probe_quorum`, default `"all"`): under `"all"`, the gateway is healthy (`ok: true`) only if every probed base URL is reachable; under `"majority"`, the gateway is healthy if a majority of probed base URLs are reachable (for degraded-but-acceptable multi-provider deployments). When the quorum is not met, `/healthz` SHALL return HTTP 503 with `{ok: false, error: "Upstream unreachable." (or "Upstream degraded."), upstream: "unreachable"|"degraded", upstreams: [...]}`. The existing top-level fields (`ok`, `models`, `configured`) SHALL be preserved; the `models` count counts configured models (not reachable providers) and is unchanged. The aggregate `upstream` value SHALL preserve the existing `"reachable"`/`"unreachable"` values for single-provider deployments (a one-model gateway produces a one-element `upstreams` array and an aggregate identical to the former single-URL probe).

#### Scenario: Probe enabled and upstream reachable
- **WHEN** `health_probe_enabled` is true and at least one upstream responds successfully (every configured base URL, under the default `"all"` quorum)
- **THEN** `/healthz` SHALL return `{ok: true, models: <count>, configured: true, upstream: "reachable", upstreams: [{baseUrl, status: "reachable", latencyMs}, ...]}` with HTTP 200

#### Scenario: Probe enabled and upstream unreachable
- **WHEN** `health_probe_enabled` is true, at least one model is configured, and no upstream is reachable (no probed base URL succeeds)
- **THEN** `/healthz` SHALL return `{ok: false, error: "Upstream unreachable.", upstream: "unreachable", upstreams: [...]}` with HTTP 503

#### Scenario: Probe enabled and all upstreams reachable
- **WHEN** `health_probe_enabled` is true, multiple models are configured across distinct `baseUrl`s, and every probed base URL responds successfully
- **THEN** `/healthz` SHALL return `{ok: true, models: <count>, configured: true, upstream: "reachable", upstreams: [{baseUrl, status: "reachable", latencyMs}, ...]}` with HTTP 200

#### Scenario: Probe enabled and one of several upstreams unreachable
- **WHEN** `health_probe_enabled` is true, multiple distinct `baseUrl`s are configured, and one (but not all) is unreachable
- **THEN** `/healthz` SHALL return `{ok: false, error: "Upstream degraded.", upstream: "degraded", upstreams: [{...status: "unreachable"}, ...]}` with HTTP 503 under the default `"all"` quorum (any single unreachable provider fails the probe)

#### Scenario: Probe enabled and all upstreams unreachable
- **WHEN** `health_probe_enabled` is true, at least one model is configured, and no probed base URL is reachable
- **THEN** `/healthz` SHALL return `{ok: false, error: "Upstream unreachable.", upstream: "unreachable", upstreams: [...]}` with HTTP 503

#### Scenario: Majority quorum tolerates a minority outage
- **WHEN** `health_probe_quorum` is set to `"majority"`, 3 distinct `baseUrl`s are configured, and 1 is unreachable
- **THEN** `/healthz` SHALL return `{ok: true, upstream: "degraded", upstreams: [...]}` with HTTP 200 (a majority is reachable), so a load balancer does not drain a gateway that can still serve the majority of its providers

#### Scenario: Probe enabled but no models configured
- **WHEN** `health_probe_enabled` is true and zero models are configured
- **THEN** `/healthz` SHALL return `{ok: true, models: 0, configured: false}` with HTTP 200 and SHALL NOT fail health due to missing upstream targets

#### Scenario: Probe disabled (default)
- **WHEN** `health_probe_enabled` is not configured
- **THEN** `/healthz` SHALL validate process/configuration state without upstream probing

#### Scenario: Single-model gateway behavior unchanged
- **WHEN** `health_probe_enabled` is true and exactly one model is configured
- **THEN** `/healthz` SHALL produce a one-element `upstreams` array and an aggregate `upstream` value (`"reachable"` or `"unreachable"`) identical to the former single-URL probe behavior (no semantic change for single-provider deployments)

#### Scenario: Probes run concurrently with a per-provider timeout
- **WHEN** `health_probe_enabled` is true and multiple distinct `baseUrl`s are configured
- **THEN** the gateway SHALL probe them concurrently (`Promise.allSettled`), so the aggregate `/healthz` latency is the maximum per-probe latency (bounded by the 5s per-probe timeout), not the sum; a slow provider does not stall the aggregate probe

#### Scenario: Per-baseUrl deduplication bounds probe count
- **WHEN** `health_probe_enabled` is true and N models share the same `baseUrl`
- **THEN** the gateway SHALL issue exactly ONE probe for that `baseUrl` (not N), so the probe count is bounded by the number of distinct providers, not the number of models
