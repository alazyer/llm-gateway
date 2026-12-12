/**
 * Upstream stub for e2e tests.
 *
 * The gateway talks to its upstream provider through the OpenAI SDK, which calls
 * the `fetchFn` injected via `createApp({ fetchFn })`. This stub replaces that
 * fetch so the e2e suite exercises the gateway's real HTTP surface + route
 * translation with **zero network egress** to a live LLM.
 *
 * No-egress guarantee (REQ-NO-EGRESS): `stubFetch` throws on any URL that is not
 * the stubbed upstream `/chat/completions` endpoint. If the gateway ever tries
 * to reach a real host, the suite fails immediately — there is no silent fall-
 * through to the network.
 */

import type { ChatCompletionResponse } from "../../src/contracts.js";

/** The two prompts every e2e matrix exercises, per the verification recipe. */
export const E2E_PROMPTS = [
  "Hi",
  "List all files in the current directory",
] as const;

export type E2EPrompt = (typeof E2E_PROMPTS)[number];

/** The upstream path the OpenAI SDK posts chat-completion requests to. */
const UPSTREAM_CHAT_COMPLETIONS_PATH = "/chat/completions";

/**
 * Canned non-streaming upstream response. The gateway translates this single
 * OpenAI-shaped payload into each surface's wire format (/v1/responses,
 * /v1/chat/completions, /v1/messages), so one canned body covers all three.
 */
function cannedCompletion(prompt: E2EPrompt): ChatCompletionResponse {
  // Echo a recognizable, non-empty answer tied to the prompt so assertions can
  // confirm the round-trip carried the user's intent end to end.
  const answer =
    prompt === "Hi"
      ? "Hello from the e2e stub."
      : "e2e stub: no files available (stubbed upstream).";

  return {
    id: "chatcmpl_e2e_stub",
    object: "chat.completion",
    created: 1_718_000_000,
    model: "glm-5.1",
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: answer,
        },
      },
    ],
    usage: {
      prompt_tokens: 5,
      completion_tokens: 8,
      total_tokens: 13,
    },
  };
}

/**
 * Canned streaming SSE body. Two content deltas split across chunks, then a
 * final chunk carrying `finish_reason`, then the terminal `[DONE]` sentinel.
 * The gateway re-translates these chunks per surface.
 */
function cannedStreamBody(prompt: E2EPrompt): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const first =
    prompt === "Hi" ? "Hello " : "e2e stub: ";
  const second =
    prompt === "Hi" ? "from the e2e stub." : "no files available (stubbed upstream).";

  const chunks: string[] = [
    `data: ${JSON.stringify({
      id: "chatcmpl_e2e_stream",
      object: "chat.completion.chunk",
      created: 1_718_000_000,
      model: "glm-5.1",
      choices: [
        {
          index: 0,
          delta: { role: "assistant", content: first },
          finish_reason: null,
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl_e2e_stream",
      object: "chat.completion.chunk",
      created: 1_718_000_000,
      model: "glm-5.1",
      choices: [
        {
          index: 0,
          delta: { content: second },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];

  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

/**
 * Inspect the request the OpenAI SDK is making and decide whether it is a
 * streaming request. The SDK sets `stream: true` in the JSON body for streaming
 * calls; we parse it defensively.
 */
function isStreamingRequest(init: RequestInit | undefined): boolean {
  const body = init?.body;
  if (typeof body !== "string") {
    return false;
  }
  try {
    const parsed = JSON.parse(body) as { stream?: unknown };
    return parsed.stream === true;
  } catch {
    return false;
  }
}

/** Extract the prompt text from the upstream request body, for payload routing. */
function promptFromBody(init: RequestInit | undefined): E2EPrompt {
  const body = init?.body;
  if (typeof body !== "string") {
    return "Hi";
  }
  try {
    const parsed = JSON.parse(body) as {
      messages?: Array<{ content?: unknown }>;
      input?: unknown;
    };
    // /v1/chat/completions + /v1/messages → messages[].content
    const lastUser = parsed.messages?.at(-1)?.content;
    const text = typeof lastUser === "string" ? lastUser : "";
    // /v1/responses → input (string form)
    const inputText = typeof parsed.input === "string" ? parsed.input : "";
    const candidate = (text || inputText).trim();
    return candidate === "List all files in the current directory"
      ? "List all files in the current directory"
      : "Hi";
  } catch {
    return "Hi";
  }
}

/**
 * The stubbed fetch. Returns a canned non-streaming JSON completion or a canned
 * streaming SSE body. **Throws on any non-stubbed URL** — the no-egress
 * assertion. The only permitted target is the upstream `/chat/completions`
 * endpoint configured on the model.
 */
export function stubFetch(
  input: URL | RequestInfo,
  init?: RequestInit,
): Promise<Response> {
  const url = typeof input === "string" ? input : input.toString();

  // The OpenAI SDK posts to `${baseUrl}/chat/completions`. Match the path
  // loosely so a trailing-slash or query difference does not falsely trip the
  // no-egress guard, but still require the chat-completions segment.
  if (!url.includes(UPSTREAM_CHAT_COMPLETIONS_PATH)) {
    throw new Error(
      `stubFetch no-egress violation: refused non-stubbed URL ${url}. ` +
        "E2E tests must not reach a real upstream host.",
    );
  }

  const prompt = promptFromBody(init);

  if (isStreamingRequest(init)) {
    return Promise.resolve(
      new Response(cannedStreamBody(prompt), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );
  }

  return Promise.resolve(
    new Response(JSON.stringify(cannedCompletion(prompt)), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
}
