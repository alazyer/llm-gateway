import { describe, expect, it } from "vitest";

import {
  mapChatFinishReasonToResponsesStatus,
  mapResponsesStatusToChatFinishReason,
} from "../src/translation/finish-reasons.js";

describe("mapChatFinishReasonToResponsesStatus (CC → Responses)", () => {
  it.each([
    ["stop", "completed"],
    ["length", "incomplete"],
    ["tool_calls", "completed"],
    ["content_filter", "incomplete"],
    ["stop_sequence", "incomplete"],
    [null, "completed"],
  ] as const)("maps %s → %s", (finishReason, expected) => {
    expect(mapChatFinishReasonToResponsesStatus(finishReason)).toBe(expected);
  });

  it("maps unknown finish reasons to completed (forward-compat, no throw)", () => {
    expect(mapChatFinishReasonToResponsesStatus("novel-finish-reason")).toBe("completed");
    expect(mapChatFinishReasonToResponsesStatus("")).toBe("completed");
  });
});

describe("mapResponsesStatusToChatFinishReason (Responses → CC)", () => {
  it.each([
    ["completed", true, "tool_calls"],
    ["completed", false, "stop"],
    ["incomplete", false, "length"],
    ["incomplete", true, "length"],
    ["failed", false, "stop"],
    ["in_progress", false, "stop"],
  ] as const)(
    "maps status=%s hasToolCalls=%s → %s",
    (status, hasToolCalls, expected) => {
      expect(mapResponsesStatusToChatFinishReason(status, hasToolCalls)).toBe(expected);
    },
  );

  it("maps unknown status values to stop (defensive default, no throw)", () => {
    expect(mapResponsesStatusToChatFinishReason("novel-status" as never, false)).toBe("stop");
  });

  it("preserves the tool_calls override only on completed status", () => {
    // completed + tools → tool_calls (the override); incomplete + tools → length
    // (incomplete is not "completed", so no override — matches the lossy reverse).
    expect(mapResponsesStatusToChatFinishReason("completed", true)).toBe("tool_calls");
    expect(mapResponsesStatusToChatFinishReason("incomplete", true)).toBe("length");
  });
});
