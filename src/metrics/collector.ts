/**
 * Prometheus metrics collector for the LLM Gateway.
 *
 * Defines the six gateway-specific instruments on a shared `Registry` exposed
 * via `GET /metrics`. Process-level default metrics are intentionally NOT
 * collected — the design (Stage 1 `design.md` Decision 4) bounds cardinality to
 * the gateway's own request/upstream surface, not the Node runtime.
 *
 * The instruments are a module-level singleton (`collectMetrics`) so every call
 * site (the response/rate-limit hooks in `app.ts`, the upstream clients, and the
 * shared error mapper in `transport.ts`) records into the same registry that
 * `/metrics` serializes. `resetMetrics` is exported for test isolation.
 */

import { Counter, Gauge, Histogram, Registry } from "prom-client";

/**
 * Classify an HTTP status code into a coarse label bucket. The 3 coarse classes
 * are the only ones the metrics cardinality budget allows; `2xx` is the success
 * floor and `5xx`/`4xx` collapse the upstream/regateway error ranges.
 */
export function statusClassFromCode(code: number): string {
  if (code >= 200 && code < 300) {
    return "2xx";
  }
  if (code >= 400 && code < 500) {
    return "4xx";
  }
  return "5xx";
}

class GatewayMetrics {
  public readonly registry: Registry;

  /** Total gateway requests handled, by surface / method / status class. */
  public readonly requestsTotal: Counter<string>;
  /** Upstream call latency in ms (non-stream total + stream TTFB), by surface / model / stream. */
  public readonly upstreamLatencyMs: Histogram<string>;
  /** Upstream errors mapped in `createUpstreamErrorMapper`, by surface / model / status class / error kind. */
  public readonly upstreamErrorsTotal: Counter<string>;
  /** Rate-limit (429) hits, by surface. */
  public readonly rateLimitHits: Counter<string>;
  /** Currently in-flight gateway requests, by surface. */
  public readonly inFlight: Gauge<string>;
  /** Gateway-config hot-reloads, by reload outcome (`applied` / `noop`). */
  public readonly configReloadsTotal: Counter<string>;

  public constructor() {
    this.registry = new Registry();

    this.requestsTotal = new Counter({
      name: "gateway_requests_total",
      help: "Total gateway requests handled, by surface / method / status class.",
      labelNames: ["surface", "method", "status_class"],
      registers: [this.registry],
    });

    this.upstreamLatencyMs = new Histogram({
      name: "gateway_upstream_latency_ms",
      help: "Upstream call latency in milliseconds (non-stream total or stream TTFB).",
      labelNames: ["surface", "model", "stream"],
      buckets: [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000],
      registers: [this.registry],
    });

    this.upstreamErrorsTotal = new Counter({
      name: "gateway_upstream_errors_total",
      help: "Upstream errors mapped by createUpstreamErrorMapper, by surface / model / status class / error kind.",
      labelNames: ["surface", "model", "status_class", "error_kind"],
      registers: [this.registry],
    });

    this.rateLimitHits = new Counter({
      name: "gateway_rate_limit_hits_total",
      help: "Rate-limit (HTTP 429) hits, by surface.",
      labelNames: ["surface"],
      registers: [this.registry],
    });

    this.inFlight = new Gauge({
      name: "gateway_in_flight_requests",
      help: "Currently in-flight gateway requests, by surface.",
      labelNames: ["surface"],
      registers: [this.registry],
    });

    this.configReloadsTotal = new Counter({
      name: "gateway_config_reloads_total",
      help: "Gateway-config hot-reloads, by reload outcome.",
      labelNames: ["outcome"],
      registers: [this.registry],
    });
  }

  /** Reset all instruments (test isolation only). */
  public reset(): void {
    this.registry.resetMetrics();
  }
}

/**
 * Module-level singleton. Every instrument call site and the `/metrics`
 * handler read from this object so the registry is shared.
 */
export const collectMetrics = new GatewayMetrics();

