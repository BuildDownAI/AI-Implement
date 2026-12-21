import { describe, it, expect } from "vitest";
import {
  parseLine,
  finalText,
  extractErrorMessage,
  extractSessionId,
  extractTelemetry,
  extractToolTrace,
  formatEvent,
  summaryLine,
  sawToolUse,
  sawUnsafeToolUse,
  isRetainedStreamEvent,
  type StreamEvent,
} from "../pipeline/claude-stream.js";
import { classifyLlmResult } from "../pipeline/failure-classification.js";

const initEvent: StreamEvent = { type: "system", subtype: "init", model: "claude-x", cwd: "/workspace" };
const toolEvent: StreamEvent = {
  type: "assistant",
  message: { content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm check" } }] },
};
const textEvent: StreamEvent = {
  type: "assistant",
  message: { content: [{ type: "text", text: "All done." }] },
};
const resultSuccess: StreamEvent = {
  type: "result",
  subtype: "success",
  result: "Final answer text",
  num_turns: 12,
  duration_ms: 372000,
  total_cost_usd: 0.83,
  usage: { input_tokens: 182000, output_tokens: 4100 },
};

describe("parseLine", () => {
  it("parses a JSON line", () => {
    expect(parseLine('{"type":"result"}')).toEqual({ type: "result" });
  });
  it("returns null for a non-JSON line", () => {
    expect(parseLine("not json")).toBeNull();
  });
  it("returns null for a blank line", () => {
    expect(parseLine("   ")).toBeNull();
  });
  it("returns null for valid JSON that is not an object", () => {
    expect(parseLine('"just a string"')).toBeNull();
    expect(parseLine("42")).toBeNull();
    expect(parseLine("[1,2,3]")).toBeNull();
  });
});

describe("finalText", () => {
  it("returns the result event's text", () => {
    expect(finalText([initEvent, resultSuccess])).toBe("Final answer text");
  });
  it("falls back to concatenated assistant text when no result event", () => {
    expect(finalText([initEvent, textEvent])).toBe("All done.");
  });
  it("returns empty string for an empty event list", () => {
    expect(finalText([])).toBe("");
  });
  it("preserves an embedded JSON object in the result text (review/fix consumers depend on this)", () => {
    const text = 'Here is my review.\n{"approved":true,"score":95}';
    const events: StreamEvent[] = [{ type: "result", subtype: "success", result: text }];
    expect(finalText(events)).toBe(text);
    expect(finalText(events)).toContain('{"approved":true,"score":95}');
  });
});

describe("extractTelemetry", () => {
  it("correlates Bash calls with structured results and ignores unmatched mentions", () => {
    const events: StreamEvent[] = [
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", is_error: true, content: "failed" }] } },
      { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm run typecheck" } }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "npm test passed" }] } },
    ];
    expect(extractTelemetry(events).executedCommands).toEqual([{ command: "npm test", failed: true }]);
  });
  it("extracts metrics from a success result", () => {
    const t = extractTelemetry([initEvent, toolEvent, resultSuccess]);
    expect(t).toEqual({
      outcome: "success",
      numTurns: 12,
      durationMs: 372000,
      costUsd: 0.83,
      tokensIn: 182000,
      tokensOut: 4100,
      requestUsage: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      toolTrace: ["Bash pnpm check"],
    });
  });
  it("maps error_max_turns to outcome=max_turns", () => {
    const t = extractTelemetry([{ type: "result", subtype: "error_max_turns", is_error: true, num_turns: 50 }]);
    expect(t.outcome).toBe("max_turns");
    expect(t.numTurns).toBe(50);
  });
  it("returns outcome=unknown with nulls when no result event", () => {
    expect(extractTelemetry([initEvent])).toEqual({
      outcome: "unknown",
      numTurns: null,
      durationMs: null,
      costUsd: null,
      tokensIn: null,
      tokensOut: null,
      requestUsage: null,
      cacheReadTokens: null,
      cacheCreationTokens: null,
      toolTrace: [],
    });
  });
  it("tolerates a Bedrock result with no cost", () => {
    const t = extractTelemetry([{ type: "result", subtype: "success", num_turns: 3, usage: { input_tokens: 10, output_tokens: 2 } }]);
    expect(t.costUsd).toBeNull();
    expect(t.outcome).toBe("success");
  });
  it("counts cache-creation and cache-read tokens as input", () => {
    const t = extractTelemetry([{
      type: "result",
      subtype: "success",
      num_turns: 104,
      usage: {
        input_tokens: 90,
        cache_creation_input_tokens: 400000,
        cache_read_input_tokens: 12000000,
        output_tokens: 89900,
      },
    }]);
    expect(t.tokensIn).toBe(90 + 400000 + 12000000);
    expect(t.cacheReadTokens).toBe(12000000);
    expect(t.cacheCreationTokens).toBe(400000);
    expect(t.tokensOut).toBe(89900);
  });
  it("leaves cache fields null when usage has no cache counters", () => {
    const t = extractTelemetry([{ type: "result", subtype: "success", usage: { input_tokens: 10, output_tokens: 2 } }]);
    expect(t.tokensIn).toBe(10);
    expect(t.cacheReadTokens).toBeNull();
    expect(t.cacheCreationTokens).toBeNull();
  });
});

describe("requestUsage", () => {
  const streamEvent = (event: Record<string, unknown>): StreamEvent => ({ type: "stream_event", event });
  const requestStart = (usage: Record<string, unknown>): StreamEvent =>
    streamEvent({ type: "message_start", message: { id: "msg", usage } });
  const requestDelta = (usage: Record<string, unknown>): StreamEvent => streamEvent({ type: "message_delta", usage });
  const assistantUsage = (usage: Record<string, unknown>): StreamEvent => ({
    type: "assistant",
    message: { id: "msg", usage, content: [] },
  });

  it("gives one ordered row per request with each delta's final output tokens, ignoring assistant usage", () => {
    const events: StreamEvent[] = [
      assistantUsage({ input_tokens: 100, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 1 }),
      requestStart({ input_tokens: 100, cache_read_input_tokens: 10, cache_creation_input_tokens: 5, output_tokens: 1 }),
      requestDelta({ output_tokens: 10 }),
      assistantUsage({ input_tokens: 20, output_tokens: 1 }),
      requestStart({ input_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 }),
      requestDelta({ output_tokens: 20 }),
      assistantUsage({ input_tokens: 30, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 }),
      requestStart({ input_tokens: 30, cache_read_input_tokens: 3, cache_creation_input_tokens: 2, output_tokens: 1 }),
      requestDelta({ output_tokens: 30 }),
      requestStart({ input_tokens: 40 }),
      requestDelta({ output_tokens: 40 }),
      { type: "result", subtype: "success", usage: { input_tokens: 210, output_tokens: 100 } },
    ];

    expect(extractTelemetry(events).requestUsage).toEqual([
      [115, 10, 5, 10],
      [20, 0, 0, 20],
      [35, 3, 2, 30],
      [40, 0, 0, 40],
    ]);
  });

  it("uses an input field that appears only in message_delta", () => {
    const events = [
      requestStart({ output_tokens: 1 }),
      requestDelta({ input_tokens: 7, cache_read_input_tokens: 2, output_tokens: 5 }),
    ];
    expect(extractTelemetry(events).requestUsage).toEqual([[9, 2, 0, 5]]);
  });

  it("lets a later delta overwrite each field it repeats, including an explicit zero", () => {
    const events = [
      requestStart({ input_tokens: 100, cache_read_input_tokens: 10, cache_creation_input_tokens: 3, output_tokens: 1 }),
      requestDelta({ input_tokens: 3, output_tokens: 5 }),
      requestDelta({ input_tokens: 7, cache_read_input_tokens: 0, output_tokens: 9 }),
    ];
    // input 7 (last delta), cacheRead 0 (explicit zero overwrites 10), cacheWrite 3 (never repeated), output 9.
    expect(extractTelemetry(events).requestUsage).toEqual([[10, 0, 3, 9]]);
  });

  it("preserves start fields a delta omits and defaults absent caches to zero", () => {
    const events = [
      requestStart({ input_tokens: 50, cache_read_input_tokens: 4, cache_creation_input_tokens: 6, output_tokens: 1 }),
      requestDelta({ output_tokens: 2 }),
    ];
    expect(extractTelemetry(events).requestUsage).toEqual([[60, 4, 6, 2]]);
  });

  it("returns null for a legacy stream with no stream_event lines", () => {
    expect(extractTelemetry([initEvent, assistantUsage({ input_tokens: 10, output_tokens: 1 }), resultSuccess]).requestUsage).toBeNull();
  });

  it("returns null when a request has no message_delta", () => {
    const events = [requestStart({ input_tokens: 10, output_tokens: 1 })];
    expect(extractTelemetry(events).requestUsage).toBeNull();
  });

  it("returns null when the final request is unfinished, even though earlier requests are complete", () => {
    const events = [
      requestStart({ input_tokens: 10, output_tokens: 1 }),
      requestDelta({ output_tokens: 2 }),
      requestStart({ input_tokens: 20, output_tokens: 1 }),
    ];
    expect(extractTelemetry(events).requestUsage).toBeNull();
  });

  it("returns null when stream_event lines carry no message_start at all", () => {
    expect(extractTelemetry([requestDelta({ output_tokens: 2 })]).requestUsage).toBeNull();
  });
});

describe("isRetainedStreamEvent", () => {
  const streamEvent = (event: unknown): StreamEvent => ({ type: "stream_event", event });

  it("retains message_start and message_delta partial events", () => {
    expect(isRetainedStreamEvent(streamEvent({ type: "message_start", message: { usage: {} } }))).toBe(true);
    expect(isRetainedStreamEvent(streamEvent({ type: "message_delta", usage: {} }))).toBe(true);
  });

  it("drops every other partial event before storage", () => {
    expect(isRetainedStreamEvent(streamEvent({ type: "content_block_delta", delta: { text: "hi" } }))).toBe(false);
    expect(isRetainedStreamEvent(streamEvent({ type: "content_block_start" }))).toBe(false);
    expect(isRetainedStreamEvent(streamEvent({ type: "message_stop" }))).toBe(false);
    expect(isRetainedStreamEvent(streamEvent(null))).toBe(false);
    expect(isRetainedStreamEvent(streamEvent("not an object"))).toBe(false);
    expect(isRetainedStreamEvent(streamEvent([{ type: "message_delta" }]))).toBe(false);
  });

  it("retains every non-stream_event line", () => {
    expect(isRetainedStreamEvent({ type: "assistant", message: {} })).toBe(true);
    expect(isRetainedStreamEvent({ type: "result", subtype: "success" })).toBe(true);
    expect(isRetainedStreamEvent({ type: "system", subtype: "init" })).toBe(true);
  });
});

describe("formatEvent", () => {
  it("formats an init event", () => {
    expect(formatEvent({ type: "system", subtype: "init", model: "claude-x", cwd: "/workspace" }))
      .toBe("[claude] init model=claude-x cwd=/workspace");
  });
  it("formats a tool_use as tool name + command", () => {
    expect(
      formatEvent({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "pnpm check" } }] } }),
    ).toBe("[claude] tool Bash pnpm check");
  });
  it("truncates long tool input", () => {
    const long = "x".repeat(500);
    const out = formatEvent({ type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { command: long } }] } });
    expect(out!.length).toBeLessThanOrEqual(180);
    expect(out!.endsWith("…")).toBe(true);
  });
  it("uses file_path for tools like Read", () => {
    expect(
      formatEvent({ type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "src/app.ts" } }] } }),
    ).toBe("[claude] tool Read src/app.ts");
  });
  it("renders a tool with no input without a trailing space", () => {
    expect(
      formatEvent({ type: "assistant", message: { content: [{ type: "tool_use", name: "ListMcp", input: {} }] } }),
    ).toBe("[claude] tool ListMcp {}");
  });
  it("renders a tool with null input without a trailing space", () => {
    expect(
      formatEvent({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }),
    ).toBe("[claude] tool Bash");
  });
  it("renders a user event carrying a tool_result as tool_result", () => {
    expect(
      formatEvent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } }),
    ).toBe("[claude] tool_result");
  });
  it("returns null for the initial user prompt turn (no tool_result)", () => {
    expect(
      formatEvent({ type: "user", message: { content: [{ type: "text", text: "implement the thing" }] } }),
    ).toBeNull();
  });
  it("returns null for a result event (summary handles it)", () => {
    expect(formatEvent({ type: "result", subtype: "success" })).toBeNull();
  });
  it("returns null for an unknown event type", () => {
    expect(formatEvent({ type: "whatever" })).toBeNull();
  });
});

describe("summaryLine", () => {
  it("renders a full success summary", () => {
    expect(
      summaryLine({ outcome: "success", numTurns: 12, durationMs: 372000, costUsd: 0.83, tokensIn: 182000, tokensOut: 4100 }),
    ).toBe("[claude] result=success turns=12 duration=6m12s cost=$0.83 tokens=182.0k/4.1k (in/out)");
  });
  it("omits cost when null", () => {
    const line = summaryLine({ outcome: "success", numTurns: 3, durationMs: 5000, costUsd: null, tokensIn: 10, tokensOut: 2 });
    expect(line).not.toContain("cost=");
    expect(line).toContain("result=success");
  });
  it("shows max_turns outcome at summary level", () => {
    expect(summaryLine({ outcome: "max_turns", numTurns: 50, durationMs: null, costUsd: null, tokensIn: null, tokensOut: null }))
      .toBe("[claude] result=max_turns turns=50");
  });
  it("formats million-scale input and shows the cached share", () => {
    expect(
      summaryLine({
        outcome: "success",
        numTurns: 104,
        durationMs: 1544000,
        costUsd: 5.08,
        tokensIn: 12400090,
        tokensOut: 89900,
        cacheReadTokens: 12000000,
        cacheCreationTokens: 400000,
      }),
    ).toBe("[claude] result=success turns=104 duration=25m44s cost=$5.08 tokens=12.4M/89.9k (in/out, 97% cache reads)");
  });
});

describe("extractToolTrace", () => {
  const toolTraceEvent = (name: string, input: Record<string, unknown>) => ({
    type: "assistant",
    message: { content: [{ type: "tool_use", name, input }] },
  });

  it("collects tool calls as 'name input-summary' entries", () => {
    const events = [
      toolTraceEvent("Bash", { command: "npm test" }),
      toolTraceEvent("Read", { file_path: "/src/app.ts" }),
      { type: "result", subtype: "success" },
    ];
    expect(extractToolTrace(events)).toEqual(["Bash npm test", "Read /src/app.ts"]);
  });

  it("caps entries and appends a truncation marker", () => {
    const events = Array.from({ length: 5 }, (_, i) => toolTraceEvent("Bash", { command: `cmd${i}` }));
    const trace = extractToolTrace(events, 3);
    expect(trace).toHaveLength(4);
    expect(trace[3]).toBe("… 2 more tool calls truncated");
  });

  it("returns [] when there are no tool calls", () => {
    expect(extractToolTrace([{ type: "result", subtype: "success" }])).toEqual([]);
  });
});

describe("extractTelemetry toolTrace", () => {
  it("includes the tool trace in telemetry", () => {
    const events = [
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "/a" } }] } },
      { type: "result", subtype: "success", num_turns: 3 },
    ];
    expect(extractTelemetry(events).toolTrace).toEqual(["Read /a"]);
  });
});

describe("sawToolUse", () => {
  it("returns true when an assistant event carries a tool_use block", () => {
    expect(sawToolUse([initEvent, toolEvent])).toBe(true);
  });

  it("returns false for text-only assistant events", () => {
    expect(sawToolUse([initEvent, textEvent])).toBe(false);
  });

  it("returns false for a user event echoing a tool_result (not an assistant tool_use)", () => {
    const userToolResult: StreamEvent = {
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
    };
    expect(sawToolUse([initEvent, userToolResult])).toBe(false);
  });

  it("returns false for an empty event list", () => {
    expect(sawToolUse([])).toBe(false);
  });
});

describe("sawUnsafeToolUse", () => {
  const asst = (content: unknown): StreamEvent => ({ type: "assistant", message: { content } });
  const use = (name?: unknown) => ({ type: "tool_use", ...(name === undefined ? {} : { name }), input: {} });

  it.each(["Read", "Glob", "Grep"])("returns false for a proven read-only %s tool_use", (name) => {
    expect(sawUnsafeToolUse([initEvent, asst([use(name)])])).toBe(false);
  });

  it.each(["Bash", "Bash(curl *)", "Edit", "Write", "NotebookEdit", "Task", "Agent", "Skill", "mcp__srv__tool", "Mystery", "read"])(
    "returns true for %s tool_use",
    (name) => {
      expect(sawUnsafeToolUse([initEvent, asst([use(name)])])).toBe(true);
    },
  );

  it("returns true for a nameless or non-string-named tool_use", () => {
    expect(sawUnsafeToolUse([asst([use()])])).toBe(true);
    expect(sawUnsafeToolUse([asst([use(42)])])).toBe(true);
  });

  it("returns true when an unsafe tool_use is mixed with a safe one", () => {
    expect(sawUnsafeToolUse([asst([use("Read"), use("Write")])])).toBe(true);
  });

  it("finds tool_use nested inside non-top-level content or a non-array content", () => {
    expect(sawUnsafeToolUse([asst([{ type: "wrapper", content: [use("Bash")] }])])).toBe(true);
    expect(sawUnsafeToolUse([asst({ nested: use("Edit") })])).toBe(true);
    expect(sawUnsafeToolUse([asst({ type: "tool_use", name: "Write" })])).toBe(true);
  });

  it("treats structure too deep to scan as unsafe", () => {
    let deep: unknown = use("Read");
    for (let i = 0; i < 20; i++) deep = { next: deep };
    expect(sawUnsafeToolUse([asst([deep])])).toBe(true);
  });

  it("returns false for text-only, string-content and empty events", () => {
    expect(sawUnsafeToolUse([initEvent, textEvent])).toBe(false);
    expect(sawUnsafeToolUse([asst("just a string")])).toBe(false);
    expect(sawUnsafeToolUse([])).toBe(false);
  });

  it("sawToolUse also sees nested tool_use", () => {
    expect(sawToolUse([asst([{ type: "wrapper", content: [use("Read")] }])])).toBe(true);
  });
});


describe("extractErrorMessage", () => {
  it.each([{ is_error: true }, { subtype: "error_during_execution" }])("recognizes error signal %j", (signal) => {
    expect(extractErrorMessage([{ type: "result", ...signal, result: "  Cause  " }])).toBe("Cause");
  });

  it.each([undefined, null, 42, "", "   "])("ignores missing or invalid error text %j", (result) => {
    expect(extractErrorMessage([textEvent, { type: "result", is_error: true, result }])).toBeUndefined();
  });

  it("uses only the last result, including when it has no text", () => {
    const error = { type: "result", is_error: true, result: "Earlier failure" };
    expect(extractErrorMessage([error, resultSuccess])).toBeUndefined();
    expect(extractErrorMessage([error, { type: "result", is_error: true }])).toBeUndefined();
    expect(extractErrorMessage([resultSuccess, error])).toBe("Earlier failure");
    expect(extractErrorMessage([textEvent])).toBeUndefined();
  });

  it.each(["success", "error_max_turns"])("ignores %s", (subtype) => {
    expect(extractErrorMessage([{
      type: "result", subtype, is_error: subtype !== "success", result: "Final text",
    }])).toBeUndefined();
  });

  it("redacts before bounding the message to 2000 characters plus ellipsis", () => {
    const text = "sk-" + "a".repeat(2100) + " " + "b".repeat(2100);
    const message = extractErrorMessage([{ type: "result", is_error: true, result: text }]);
    expect(message).toBe(("[redacted] " + "b".repeat(2100)).slice(0, 2000) + "…");
  });

  it.each([
    { attempts: [429, 404], label: "429, 404" },
    { attempts: [403, 404], label: "403, 404" },
  ])(
    "classifies a prefixed body with attempts $label like the same text without metadata",
    ({ attempts }) => {
      const errorObject = { message: "provider rejected the request", code: 400 };
      const withMetadata = JSON.stringify({
        error: errorObject,
        openrouter_metadata: {
          attempts: attempts.map((status) => ({ provider: "Wafer", model: "m", status })),
        },
      });
      const withoutMetadata = JSON.stringify({ error: errorObject });
      const prefix = "unexpected status 404 Not Found: ";
      const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
      const asResult = (text: string) => ({
        stdout: "",
        stderr: "",
        exitCode: 1,
        tokensUsed: 0,
        errorMessage: extractErrorMessage([{ type: "result", is_error: true, result: text }]),
      });
      const ctx = { stage: "implement", attempt: 1, expectsStructuredOutput: false };
      const withMeta = classifyLlmResult(asResult(`${prefix}${withMetadata}${suffix}`), ctx);
      const without = classifyLlmResult(asResult(`${prefix}${withoutMetadata}${suffix}`), ctx);

      expect([withMeta.category, withMeta.code, withMeta.retryable]).toEqual([
        without.category, without.code, without.retryable,
      ]);
      expect(withMeta.code).toBe("PROCESS_EXIT_NONZERO");

      const message = extractErrorMessage([{ type: "result", is_error: true, result: `${prefix}${withMetadata}${suffix}` }]);
      expect(message).toContain(prefix);
      expect(message).toContain(suffix);
      expect(message).not.toContain("openrouter_metadata");
    },
  );

  it("strips metadata before the length cut, so the provider error survives", () => {
    const body = JSON.stringify({
      openrouter_metadata: { attempts: [{ provider: "Wafer", model: "m", status: 429 }], padding: "x".repeat(3000) },
      error: { message: "provider rejected the request" },
    });
    expect(body.length).toBeGreaterThan(2000);
    const message = extractErrorMessage([{ type: "result", is_error: true, result: `unexpected status 404 Not Found: ${body}` }]);
    expect(message).toContain("provider rejected the request");
    expect(message).not.toContain("openrouter_metadata");
    expect(message).not.toContain("padding");
    expect(message!.length).toBeLessThanOrEqual(2001);
  });
});

it("extracts init session identity before result, with result fallback", () => {
  const init = { type: "system", subtype: "init", session_id: "initial" };
  const result = { type: "result", subtype: "success", is_error: true, result: "API Error: 400 Bad Request", api_error_status: 400, session_id: "terminal" };
  expect(extractSessionId([init, result])).toBe("initial");
  expect(extractSessionId([result])).toBe("terminal");
  expect(extractSessionId([])).toBeUndefined();
});
