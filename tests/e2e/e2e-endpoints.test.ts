/**
 * Non-streaming e2e matrix.
 *
 * REQ-NONSTREAM-MATRIX: for each of the 3 gateway surfaces
 * (`POST /v1/responses`, `POST /v1/messages`, `POST /v1/chat/completions`)
 * × each of the 2 prompts (`Hi`, `List all files in the current directory`),
 * boot the real app on an OS-assigned port, POST the surface-appropriate body
 * over real HTTP (`globalThis.fetch` against the listened `baseUrl` — NOT
 * `app.inject`), and assert HTTP 200 + a non-empty assistant text body.
 *
 * The upstream is stubbed via `fetchFn`, so there is no network egress to a
 * live LLM (REQ-NO-EGRESS); the gateway's real routing + translation code
 * path is what is under test.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bootE2eApp, teardownApp, type E2eApp } from "./harness.js";
import { E2E_PROMPTS } from "./stub-upstream.js";

const SURFACES = [
  {
    name: "/v1/responses",
    path: "/v1/responses",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      input: prompt,
    }),
    /** /v1/responses returns `{ output_text }` for the simple text case. */
    extractText: (json: Record<string, unknown>) =>
      typeof json.output_text === "string" ? json.output_text : "",
  },
  {
    name: "/v1/chat/completions",
    path: "/v1/chat/completions",
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      messages: [{ role: "user", content: prompt }],
    }),
    /** /v1/chat/completions returns `{ choices: [{ message: { content } }] }`. */
    extractText: (json: Record<string, unknown>) => {
      const choices = json.choices as Array<{ message?: { content?: string } }> | undefined;
      return choices?.[0]?.message?.content ?? "";
    },
  },
  {
    name: "/v1/messages",
    path: "/v1/messages",
    /** Anthropic surface requires the version header. */
    headers: { "anthropic-version": "2023-06-01" },
    buildBody: (prompt: string) => ({
      model: "glm-5.1",
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    }),
    /** /v1/messages returns `{ content: [{ type: "text", text }] }`. */
    extractText: (json: Record<string, unknown>) => {
      const content = json.content as Array<{ type?: string; text?: string }> | undefined;
      const block = content?.find((b) => b.type === "text");
      return block?.text ?? "";
    },
  },
] as const;

describe("e2e — non-streaming surfaces (real HTTP)", () => {
  let handle: E2eApp;

  beforeAll(async () => {
    handle = await bootE2eApp();
  });

  afterAll(async () => {
    await teardownApp(handle);
  });

  // Generate the 3 × 2 matrix as individual test cases.
  for (const surface of SURFACES) {
    for (const prompt of E2E_PROMPTS) {
      it(`${surface.name} → 200 + non-empty text for prompt "${prompt}"`, async () => {
        const response = await fetch(`${handle.baseUrl}${surface.path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...("headers" in surface ? surface.headers : {}),
          },
          body: JSON.stringify(surface.buildBody(prompt)),
        });

        expect(response.status).toBe(200);

        const json = (await response.json()) as Record<string, unknown>;
        const text = surface.extractText(json);
        expect(text.length).toBeGreaterThan(0);
      });
    }
  }
});
