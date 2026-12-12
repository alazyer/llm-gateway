// Standalone stub upstream HTTP server for the Leg B (stubbed) live-e2e night.
//
// The in-process `tests/e2e/stub-upstream.ts` stub is injected via
// `createApp({ fetchFn })` and only works inside the vitest harness. The nightly
// Leg B boots the gateway as a standalone `pnpm start` process (production
// fidelity), which uses the real global `fetch` — so the gateway needs a REAL
// reachable upstream to return 200s without a live LLM. This tiny server is
// that reachable upstream: it serves the same canned OpenAI chat-completion
// payloads the in-process stub returns, so the live matrix passes for real
// (boot/bind/serve + a genuine 2×3 round-trip), with no live-LLM dependency.
//
// This is CI/infra only — no app source changes. It is not imported by the
// gateway; the gateway's configured `base_url` points at it during Leg B.
//
// Usage:
//   PORT=4199 node .github/live-e2e/stub-upstream.mjs &
//
// Listens on `PORT` (default 4199). Responds to:
//   POST /chat/completions          — canned non-streaming or SSE response
//   GET  /models                    — minimal models list (for any probe)
//   GET  /healthz                   — 200 ok (so probes against it succeed)
// Anything else → 404. `stream: true` in the request body selects the SSE body.

import { createServer } from "node:http";

const PORT = Number(process.env.PORT ?? 4199);

// Recognizable, non-empty answers tied to each prompt so the live assertions
// (HTTP 200 + non-empty text / delta + terminal event) carry end to end.
const answerFor = (prompt) =>
  prompt === "List all files in the current directory"
    ? "e2e stub: no files available (stubbed upstream)."
    : "Hello from the e2e stub.";

// Pull the user prompt out of whichever wire shape the gateway sent upstream
// (chat-completions messages[].content or responses input). Mirrors the
// in-process stub's `promptFromBody`.
const promptFromBody = (raw) => {
  try {
    const parsed = JSON.parse(raw);
    const lastUser = parsed.messages?.at(-1)?.content;
    const text = typeof lastUser === "string" ? lastUser : "";
    const inputText = typeof parsed.input === "string" ? parsed.input : "";
    return (text || inputText).trim();
  } catch {
    return "";
  }
};

const cannedCompletion = (prompt) => ({
  id: "chatcmpl_e2e_stub",
  object: "chat.completion",
  created: 1_718_000_000,
  model: "glm-5.1",
  choices: [
    {
      index: 0,
      finish_reason: "stop",
      message: { role: "assistant", content: answerFor(prompt) },
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 },
});

// Two content deltas split across chunks, a final chunk with finish_reason, then
// the terminal [DONE] sentinel — the same shape the in-process stub streams.
const cannedStreamChunks = (prompt) => {
  const first = prompt === "Hi" ? "Hello " : "e2e stub: ";
  const second = prompt === "Hi" ? "from the e2e stub." : "no files available (stubbed upstream).";
  const base = { id: "chatcmpl_e2e_stream", object: "chat.completion.chunk", created: 1_718_000_000, model: "glm-5.1" };
  return [
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: first }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: second }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 8, total_tokens: 13 } })}\n\n`,
    "data: [DONE]\n\n",
  ];
};

const server = createServer((req, res) => {
  // Any GET probe (gateway health probe, models list) → 200.
  if (req.method === "GET" && (req.url === "/healthz" || req.url === "/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "glm-5.1", object: "model", owned_by: "stub" }] }));
    return;
  }

  if (req.method !== "POST" || !req.url?.includes("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found.", type: "invalid_request_error" } }));
    return;
  }

  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    let isStream = false;
    let prompt = "";
    try {
      const parsed = JSON.parse(body);
      isStream = parsed.stream === true;
      prompt = promptFromBody(body);
    } catch {
      // Malformed body: still serve the default canned response rather than 500,
      // so a flaky wire shape does not falsely fail the nightly.
    }

    if (isStream) {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const chunk of cannedStreamChunks(prompt)) {
        res.write(chunk);
      }
      res.end();
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(cannedCompletion(prompt)));
  });
});

server.listen(PORT, "127.0.0.1", () => {
  // Logged to stderr so the workflow can tail it; stdout is reserved for the
  // request/response signal if ever needed.
  console.error(`stub-upstream listening on http://127.0.0.1:${PORT}`);
});
