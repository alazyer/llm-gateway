/**
 * Unit tests for the Prometheus metrics collector (`src/metrics/collector.ts`).
 *
 * Coverage bar: `statusClassFromCode` per branch, the singleton's six
 * instruments (names + label names), counter/histogram/gauge increment +
 * registry reflection, reset idempotency. Uses the module singleton
 * `collectMetrics` directly (Decision D5 — do NOT construct a second instance).
 * Convention source: `tests/circuit-breaker.test.ts`.
 *
 * Reads label values via `registry.getMetricsAsArray()`; in prom-client v15 each
 * metric object exposes its per-label-set samples in `hashMap` (entries shaped
 * `{ value, labels }`) and `getMetricsAsJSON()` is a deprecated no-op.
 */
import { describe, expect, it, beforeEach } from "vitest";

import { collectMetrics, statusClassFromCode } from "../../src/metrics/collector.js";

beforeEach(() => {
  collectMetrics.reset();
});

describe("statusClassFromCode", () => {
  it("maps 2xx success codes to '2xx'", () => {
    for (const code of [200, 201, 299]) {
      expect(statusClassFromCode(code)).toBe("2xx");
    }
  });

  it("maps 4xx client error codes to '4xx'", () => {
    for (const code of [400, 404, 499]) {
      expect(statusClassFromCode(code)).toBe("4xx");
    }
  });

  it("maps 1xx / 3xx / 5xx / out-of-range to '5xx'", () => {
    for (const code of [100, 300, 500, 503, 0, 999]) {
      expect(statusClassFromCode(code)).toBe("5xx");
    }
  });
});

describe("collectMetrics singleton instruments", () => {
  it("registers exactly six instruments with the documented names and label names", () => {
    const json = collectMetrics.registry.getMetricsAsArray();
    const names = json.map((m) => m.name).sort();
    expect(names).toEqual(
      [
        "gateway_config_reloads_total",
        "gateway_in_flight_requests",
        "gateway_rate_limit_hits_total",
        "gateway_requests_total",
        "gateway_upstream_errors_total",
        "gateway_upstream_latency_ms",
      ].sort(),
    );

    const byName = Object.fromEntries(json.map((m) => [m.name, m]));
    expect(byName["gateway_requests_total"].labelNames).toEqual(["surface", "method", "status_class"]);
    expect(byName["gateway_upstream_latency_ms"].labelNames).toEqual(["surface", "model", "stream"]);
    expect(byName["gateway_upstream_errors_total"].labelNames).toEqual(["surface", "model", "status_class", "error_kind"]);
    expect(byName["gateway_rate_limit_hits_total"].labelNames).toEqual(["surface"]);
    expect(byName["gateway_in_flight_requests"].labelNames).toEqual(["surface"]);
    expect(byName["gateway_config_reloads_total"].labelNames).toEqual(["outcome"]);
  });

  it("histogram exposes the documented latency buckets", () => {
    const metric = collectMetrics.registry.getSingleMetric("gateway_upstream_latency_ms") as {
      bucketValues: Record<string, number>;
    };
    const buckets = Object.keys(metric.bucketValues).map(Number).sort((a, b) => a - b);
    expect(buckets).toEqual([5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]);
  });
});

/**
 * Find a labelled sample for a given metric + label set from the registry.
 * prom-client v15 stores samples in each metric's `hashMap` keyed by label hash.
 */
function findValue(
  metricName: string,
  labels: Record<string, string>,
): { value: number; labels: Record<string, string> } | undefined {
  const json = collectMetrics.registry.getMetricsAsArray();
  const metric = json.find((m) => m.name === metricName) as
    | { hashMap: Record<string, { value: number; labels: Record<string, string> }> }
    | undefined;
  if (!metric) return undefined;
  return Object.values(metric.hashMap).find((v) =>
    Object.entries(labels).every(([k, val]) => v.labels[k] === val),
  );
}

describe("instrument increments are reflected in the registry", () => {
  it("requestsTotal.inc reflects the increment for a given label set", () => {
    const labels = { surface: "responses", method: "POST", status_class: "2xx" };
    collectMetrics.requestsTotal.inc(labels);
    collectMetrics.requestsTotal.inc(labels);
    expect(findValue("gateway_requests_total", labels)?.value).toBe(2);
  });

  it("an unseen label set creates a new time series without error", () => {
    const labels = { surface: "messages", method: "POST", status_class: "5xx" };
    expect(() => collectMetrics.requestsTotal.inc(labels)).not.toThrow();
    expect(findValue("gateway_requests_total", labels)?.value).toBe(1);
  });

  it("upstreamLatencyMs.observe registers observations", () => {
    const labels = { surface: "responses", model: "glm-5.1", stream: "true" };
    collectMetrics.upstreamLatencyMs.observe(labels, 42);
    collectMetrics.upstreamLatencyMs.observe(labels, 900);
    const entry = findValue("gateway_upstream_latency_ms", labels);
    expect(entry).toBeDefined();
    expect(entry?.labels).toEqual(labels);
  });

  it("upstreamErrorsTotal.inc registers the increment", () => {
    const labels = { surface: "responses", model: "glm-5.1", status_class: "5xx", error_kind: "timeout" };
    collectMetrics.upstreamErrorsTotal.inc(labels);
    expect(findValue("gateway_upstream_errors_total", labels)?.value).toBe(1);
  });

  it("rateLimitHits.inc registers the increment", () => {
    collectMetrics.rateLimitHits.inc({ surface: "chat" });
    expect(findValue("gateway_rate_limit_hits_total", { surface: "chat" })?.value).toBe(1);
  });

  it("inFlight inc/dec adjusts the gauge", () => {
    const labels = { surface: "responses" };
    collectMetrics.inFlight.inc(labels);
    expect(findValue("gateway_in_flight_requests", labels)?.value).toBe(1);
    collectMetrics.inFlight.dec(labels);
    expect(findValue("gateway_in_flight_requests", labels)?.value).toBe(0);
  });

  it("configReloadsTotal.inc reflects the applied/noop outcome labels", () => {
    collectMetrics.configReloadsTotal.inc({ outcome: "applied" });
    collectMetrics.configReloadsTotal.inc({ outcome: "applied" });
    collectMetrics.configReloadsTotal.inc({ outcome: "noop" });
    expect(findValue("gateway_config_reloads_total", { outcome: "applied" })?.value).toBe(2);
    expect(findValue("gateway_config_reloads_total", { outcome: "noop" })?.value).toBe(1);
  });
});

describe("reset()", () => {
  it("zeroes counter values while keeping the instruments registered", () => {
    const labels = { surface: "responses", method: "POST", status_class: "2xx" };
    collectMetrics.requestsTotal.inc(labels);
    expect(findValue("gateway_requests_total", labels)?.value).toBe(1);

    collectMetrics.reset();

    // All six instruments remain registered after reset.
    const names = collectMetrics.registry.getMetricsAsArray().map((m) => m.name);
    expect(names).toHaveLength(6);

    // A previously-incremented counter has no sample after reset (zeroed).
    expect(findValue("gateway_requests_total", labels)).toBeUndefined();
  });
});
