/**
 * Unit tests for the per-model circuit breaker state machine
 * (`src/upstream/circuit-breaker.ts`).
 *
 * Covers the full closed → open → half-open → closed transition cycle, the
 * failure threshold, success-reset, the half-open single-probe semantics,
 * concurrent short-circuit, non-transient status exclusion, and the
 * `UpstreamCircuitOpenError` payload. Also covers a chain-executor carve-out:
 * a circuit-open model is treated as retryable and the chain advances.
 */
import { describe, expect, it, beforeEach } from "vitest";

import {
  CircuitBreaker,
  type CircuitBreakerSettings,
  consultCircuitBreaker,
  getCircuitBreaker,
  isTransientMappedStatus,
  resetCircuitBreakers,
} from "../src/upstream/circuit-breaker.js";
import { UpstreamCircuitOpenError } from "../src/errors.js";
import {
  executeChain,
  type ChainDescriptor,
  isRetryableForChain,
} from "../src/chain-executor.js";
import type { ChatCompletionRequest, ChatCompletionResponse, ModelChainConfig, ChainModelEntry } from "../src/contracts.js";
import type { GatewayModelConfig } from "../src/config.js";

const SETTINGS: CircuitBreakerSettings = { failureThreshold: 5, cooldownMs: 30_000 };
const MODEL_IDENTITY = {
  baseUrl: "https://provider.example/v1",
  upstreamSurface: "chat-completions",
  upstreamModel: "glm-5.1",
};

beforeEach(() => {
  resetCircuitBreakers();
});

describe("isTransientMappedStatus", () => {
  it("counts 429/502/503/504 as transient", () => {
    for (const status of [429, 502, 503, 504]) {
      expect(isTransientMappedStatus(status)).toBe(true);
    }
  });

  it("does not count other 4xx (400/401/403) as transient", () => {
    for (const status of [400, 401, 403, 404, 422]) {
      expect(isTransientMappedStatus(status)).toBe(false);
    }
  });
});

describe("CircuitBreaker state machine", () => {
  it("starts closed and allows requests through", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    expect(breaker.state).toBe("closed");
    expect(breaker.allow(0)).toEqual({ proceed: true });
  });

  it("opens after the threshold consecutive transient failures", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 1_000_000;
    // 4 transient failures: still closed.
    for (let i = 0; i < 4; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutiveFailures).toBe(4);

    // 5th transient failure: opens.
    breaker.allow(now + 4);
    breaker.recordFailure(503, now + 4);
    expect(breaker.state).toBe("open");
    expect(breaker.openedAt).toBe(now + 4);
  });

  it("resets the failure count on a success (interleaved successes do not reach threshold)", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 2_000_000;
    // 4 failures, then a success resets.
    for (let i = 0; i < 4; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    breaker.allow(now + 4);
    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutiveFailures).toBe(0);

    // 4 more failures: still closed (the count restarted, threshold not reached).
    for (let i = 0; i < 4; i++) {
      breaker.allow(now + 5 + i);
      breaker.recordFailure(502, now + 5 + i);
    }
    expect(breaker.state).toBe("closed");
  });

  it("does not count non-transient failures (400/401) toward the threshold", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 3_000_000;
    // 6 non-transient failures: stays closed (never counts).
    for (let i = 0; i < 6; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(401, now + i);
    }
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutiveFailures).toBe(0);
  });

  it("short-circuits when open without consuming the timeout", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 4_000_000;
    // Trip the breaker.
    for (let i = 0; i < 5; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    expect(breaker.state).toBe("open");

    // While still in cooldown: short-circuit, no proceed.
    const decision = breaker.allow(now + 1_000);
    expect(decision.proceed).toBe(false);
    if (!decision.proceed) {
      expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    }
  });

  it("transitions to half-open after the cooldown and allows ONE probe", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 5_000_000;
    for (let i = 0; i < 5; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    expect(breaker.state).toBe("open");

    // After cooldown: half-open, allow the probe.
    const afterCooldown = now + 5 + 30_001;
    const probe = breaker.allow(afterCooldown);
    expect(probe.proceed).toBe(true);
    expect(breaker.state).toBe("half-open");
    expect(breaker.halfOpenInFlight).toBe(true);
  });

  it("closes on a half-open probe success", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 6_000_000;
    for (let i = 0; i < 5; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    const afterCooldown = now + 5 + 30_001;
    expect(breaker.allow(afterCooldown).proceed).toBe(true);
    expect(breaker.state).toBe("half-open");

    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutiveFailures).toBe(0);
    expect(breaker.halfOpenInFlight).toBe(false);
  });

  it("re-opens on a half-open probe failure", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 7_000_000;
    for (let i = 0; i < 5; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    const afterCooldown = now + 5 + 30_001;
    expect(breaker.allow(afterCooldown).proceed).toBe(true);
    expect(breaker.state).toBe("half-open");

    breaker.recordFailure(503, afterCooldown + 1);
    expect(breaker.state).toBe("open");
    expect(breaker.halfOpenInFlight).toBe(false);
  });

  it("short-circuits concurrent half-open requests (only one probe in flight)", () => {
    const breaker = new CircuitBreaker(SETTINGS);
    const now = 8_000_000;
    for (let i = 0; i < 5; i++) {
      breaker.allow(now + i);
      breaker.recordFailure(503, now + i);
    }
    const afterCooldown = now + 5 + 30_001;
    // First request: probe allowed.
    expect(breaker.allow(afterCooldown).proceed).toBe(true);
    expect(breaker.halfOpenInFlight).toBe(true);
    // Concurrent request while the probe is in flight: short-circuit.
    const concurrent = breaker.allow(afterCooldown + 1);
    expect(concurrent.proceed).toBe(false);
  });
});

describe("consultCircuitBreaker", () => {
  it("throws UpstreamCircuitOpenError (503) carrying retryAfterSeconds + model identity on short-circuit", () => {
    const now = 9_000_000;
    // Trip the breaker for MODEL_IDENTITY.
    for (let i = 0; i < 5; i++) {
      consultCircuitBreaker(MODEL_IDENTITY, SETTINGS, now + i);
      getCircuitBreaker(MODEL_IDENTITY, SETTINGS).recordFailure(503, now + i);
    }

    const decision = consultCircuitBreaker(MODEL_IDENTITY, SETTINGS, now + 1_000);
    expect(decision.proceed).toBe(false);
    if (!decision.proceed) {
      const error = decision.error;
      expect(error).toBeInstanceOf(UpstreamCircuitOpenError);
      expect(error.statusCode).toBe(503);
      expect(error.code).toBe("UPSTREAM_CIRCUIT_OPEN");
      expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(error.baseUrl).toBe(MODEL_IDENTITY.baseUrl);
      expect(error.upstreamSurface).toBe(MODEL_IDENTITY.upstreamSurface);
      expect(error.upstreamModel).toBe(MODEL_IDENTITY.upstreamModel);
    }
  });

  it("returns a breaker to record success/failure on when proceeding", () => {
    const decision = consultCircuitBreaker(MODEL_IDENTITY, SETTINGS, 0);
    expect(decision.proceed).toBe(true);
    if (decision.proceed) {
      decision.breaker.recordSuccess();
      expect(decision.breaker.state).toBe("closed");
    }
  });
});

describe("registry isolation by model identity", () => {
  it("a failing model does not trip a sibling model's breaker", () => {
    const now = 10_000_000;
    const modelA = { ...MODEL_IDENTITY, upstreamModel: "model-a" };
    const modelB = { ...MODEL_IDENTITY, upstreamModel: "model-b" };

    // Trip model A's breaker.
    for (let i = 0; i < 5; i++) {
      consultCircuitBreaker(modelA, SETTINGS, now + i);
      getCircuitBreaker(modelA, SETTINGS).recordFailure(503, now + i);
    }
    expect(getCircuitBreaker(modelA, SETTINGS).state).toBe("open");

    // Model B is unaffected.
    expect(getCircuitBreaker(modelB, SETTINGS).state).toBe("closed");
    expect(consultCircuitBreaker(modelB, SETTINGS, now + 6).proceed).toBe(true);
  });
});

describe("chain-executor carve-out", () => {
  it("classifies UpstreamCircuitOpenError as retryable (chain advances to the next model)", () => {
    const error = new UpstreamCircuitOpenError(30, MODEL_IDENTITY);
    // MUST be retryable so the chain skips the circuit-open model rather than
    // terminating — and this carve-out precedes the non-retryable GatewayError
    // fallback (UpstreamCircuitOpenError is a GatewayError subclass).
    expect(isRetryableForChain(error)).toBe(true);
  });

  it("advances to the next model when a model's circuit is open (integration)", async () => {
    // A two-model chain: model A throws UpstreamCircuitOpenError (its breaker
    // is open), model B succeeds. The chain must skip A and return B's response
    // — it must NOT terminate on the circuit-open error.
    function makeModel(name: string, baseUrl: string): GatewayModelConfig {
      const now = Math.floor(Date.now() / 1000);
      return {
        name,
        upstreamModel: name,
        baseUrl,
        apiKey: "key",
        apiKeyEnv: "KEY_ENV",
        ownedBy: "llm-gateway",
        created: now,
        supportsTools: true,
        supportsStreaming: true,
        inputModalities: ["text"],
        outputModalities: ["text"],
        unknownFieldMode: "warn",
        unknownFieldWindowRequests: 100,
        maxInputTokens: null,
        upstreamSurface: "chat-completions",
        status: "active",
        statusReason: "Seeded",
        statusChangedAt: now,
      };
    }

    const modelA = makeModel("model-a", "https://provider-a.example/v1");
    const modelB = makeModel("model-b", "https://provider-b.example/v1");

    const chain: ModelChainConfig = {
      name: "circuit-test",
      models: [
        { name: "model-a", modelConfig: modelA, timeoutMs: 30_000, maxRetries: 0 },
        { name: "model-b", modelConfig: modelB, timeoutMs: 30_000, maxRetries: 0 },
      ],
      timeoutMs: 30_000,
      maxRetries: 0,
      status: "active",
      statusReason: "2/2 models active",
      statusChangedAt: 1_718_000_000,
      activeModels: 2,
      totalModels: 2,
    };
    const descriptor: ChainDescriptor = { type: "chain", chain };

    const circuitOpenError = new UpstreamCircuitOpenError(30, {
      baseUrl: modelA.baseUrl,
      upstreamSurface: "chat-completions",
      upstreamModel: modelA.upstreamModel,
    });

    const successResponse: ChatCompletionResponse = {
      id: "chatcmpl-b",
      object: "chat.completion",
      created: 1_718_000_000,
      model: "model-b",
      choices: [
        { index: 0, message: { role: "assistant", content: "ok from model-b" }, finish_reason: "stop" },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };

    const calls: string[] = [];
    const transportFactory = (entry: ChainModelEntry) => ({
      createCompletion: async (request: ChatCompletionRequest) => {
        calls.push(entry.modelConfig.upstreamModel);
        if (entry.modelConfig.upstreamModel === "model-a") {
          throw circuitOpenError;
        }
        return successResponse;
      },
      createCompletionStream: async () => {
        throw new Error("not used");
      },
    });

    const response = await executeChain({
      descriptor,
      upstreamRequest: {
        model: "model-a",
        messages: [{ role: "user", content: "hi" }],
      },
      transportFactory,
      gatewayTimeoutMs: 30_000,
      gatewayMaxRetries: 0,
      logger: {
        debug() {},
        info() {},
        warn() {},
        error() {},
      },
    });

    // Model A was attempted (and short-circuited via the circuit-open error),
    // then model B succeeded.
    expect(calls).toEqual(["model-a", "model-b"]);
    expect(response).toMatchObject({ id: "chatcmpl-b", model: "model-b" });
  });
});
