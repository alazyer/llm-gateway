/**
 * E2E harness.
 *
 * Boots the gateway as a real listening Fastify server on an OS-assigned port
 * (`port: 0`) and returns the address a client can hit over real HTTP. The
 * upstream is stubbed via `fetchFn` (see `stub-upstream.ts`), so the gateway
 * runs with its real routing/translation/streaming code path but makes no
 * network egress to a live LLM.
 *
 * REQ-BOOT-TEARDOWN: every boot is paired with an `afterAll` teardown that
 * calls `app.close()`, so no listener leaks across the matrix.
 */

import { afterAll } from "vitest";

import { createApp, type CreateAppOptions } from "../../src/app.js";
import type { AppConfig } from "../../src/config.js";
import { stubFetch } from "./stub-upstream.js";

/** A single-model config pointed at a stub-only upstream. */
export const e2eConfig: AppConfig = {
  host: "127.0.0.1",
  port: 0,
  logLevel: "silent",
  upstreamBaseUrl: "https://stub-upstream.example/v1",
  defaultModel: "glm-5.1",
  requestTimeoutMs: 30_000,
  maxRetries: 0,
  maxBodySizeKb: 1024,
  healthProbeEnabled: false,
  models: [
    {
      name: "glm-5.1",
      upstreamModel: "glm-5.1",
      baseUrl: "https://stub-upstream.example/v1",
      apiKey: "stub-api-key",
      ownedBy: "zhipu",
      created: 1_718_000_000,
      supportsTools: true,
      supportsStreaming: true,
      unknownFieldMode: "warn",
      unknownFieldWindowRequests: 100,
    },
  ],
};

export interface E2eApp {
  /** Real `http://127.0.0.1:<port>` base URL clients can POST to. */
  baseUrl: string;
  /** The Fastify instance, for teardown. */
  app: ReturnType<typeof createApp>;
}

/**
 * Boot the gateway on an OS-assigned port. Resolves once `app.listen` has bound
 * a real socket and the assigned port is known.
 *
 * Callers MUST pair this with a teardown — either the shared `teardownApp`
 * helper or `afterAll(() => teardownApp(handle))`.
 */
export async function bootE2eApp(
  overrides: Partial<CreateAppOptions> = {},
): Promise<E2eApp> {
  const fetchFn = overrides.fetchFn ?? stubFetch;
  const config = overrides.config ?? e2eConfig;
  const app = createApp({ ...overrides, config, fetchFn });

  await app.listen({ host: "127.0.0.1", port: 0 });

  const address = app.server.address();
  if (address === null || typeof address === "string") {
    await app.close();
    throw new Error("E2E harness failed to bind a TCP port.");
  }

  const baseUrl = `http://127.0.0.1:${address.port}`;
  return { baseUrl, app };
}

/** Tear down a booted app. Safe to call once; idempotent via Fastify's close. */
export async function teardownApp(handle: E2eApp): Promise<void> {
  await handle.app.close();
}

/**
 * Register `afterAll` teardown for a handle so a test file can simply call
 * `bootE2eApp()` at the top of its suite and rely on auto-cleanup. Returns the
 * handle unchanged for chaining.
 */
export function autoTeardown(handle: E2eApp): E2eApp {
  afterAll(async () => {
    await teardownApp(handle);
  });
  return handle;
}
