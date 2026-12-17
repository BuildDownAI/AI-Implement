import { describe, it, expect } from "vitest";
import { CodexStreamParser, parseCodexStream, stripRouterMetadata, summarizeCommand, codexAttributionUsage } from "../pipeline/codex-stream.js";
import { classifyLlmResult } from "../pipeline/failure-classification.js";
import { formatLlmResultDetail } from "../pipeline/step-utils.js";

// Shapes follow `codex exec --json` as documented for the pinned CLI (Dockerfile.session
// CODEX_CLI_VERSION); the "future" events below are synthetic and unconfirmed.
const j = (...events: unknown[]) => events.map((e) => JSON.stringify(e)).join("\n") + "\n";
const SK = "sk-" + "synthetic0123456789abcdef";
const GH = "ghp_" + "syntheticToken123";
const msg = (text: string, id = "m1") => ({ type: "item.completed", item: { id, type: "agent_message", text } });
const done = (usage?: unknown) => ({ type: "turn.completed", ...(usage ? { usage } : {}) });
const cmdStart = { type: "item.started", item: { id: "c1", type: "command_execution", command: "npm test", status: "in_progress" } };

describe("codex stream parsing", () => {
  it("yields the same result for chunk-split and whole input", () => {
    const text = j({ type: "thread.started", thread_id: "t1" }, { type: "turn.started" }, cmdStart, msg("{}"), done({ input_tokens: 5, output_tokens: 2 }));
    const whole = parseCodexStream(text);
    const split = new CodexStreamParser();
    for (let i = 0; i < text.length; i += 7) split.push(text.slice(i, i + 7));
    split.end();
    expect(split.telemetry).toEqual(whole.telemetry);
    expect(split.threadId).toBe("t1");
    expect(split.eventTurns).toBe(1);
  });

  it("tolerates garbage, arrays, stderr, unknown events and a truncated final line", () => {
    const p = new CodexStreamParser();
    p.push("not json\n[1,2]\n" + j({ type: "future.event", x: 1 }) + '{"type":"item.started","item":{"id":"c');
    p.pushStderr("warn: something");
    expect(() => p.end()).not.toThrow();
    expect(p.unknownEvents).toBe(1);
    expect(p.malformedLines).toBe(3);
    expect(p.sawUnsafeActivity).toBe(true); // truncated JSON object may have been a command
    expect(p.telemetry.outcome).toBe("error");
    expect(p.structuredOutput).toBeUndefined();
  });

  it("bounds an oversized line and stays unsafe", () => {
    const p = new CodexStreamParser();
    p.push("x".repeat(1_100_000));
    p.push("x".repeat(10) + "\n" + j(done()));
    p.end();
    expect(p.oversizedLines).toBe(1);
    expect(p.sawUnsafeActivity).toBe(true);
    expect(p.terminalStatus?.isError).toBe(true);
  });

  it("caps the trace at 200 with a marker", () => {
    const events = Array.from({ length: 500 }, (_, i) => ({ type: "item.completed", item: { id: `c${i}`, type: "command_execution", command: `ls ${i}`, status: "completed", exit_code: 0 } }));
    const t = parseCodexStream(j(...events)).telemetry;
    expect(t.toolTrace).toHaveLength(201);
    expect(t.toolTrace!.at(-1)).toContain("300 more");
    expect(t.executedCommands).toHaveLength(200);
  });
});

describe("safety flag", () => {
  it("a started command blocks retry even with no completed event", () => {
    expect(parseCodexStream(j(cmdStart, { type: "turn.failed", error: { message: "x" } })).sawUnsafeActivity).toBe(true);
    expect(parseCodexStream(j(cmdStart)).sawUnsafeActivity).toBe(true);
    expect(parseCodexStream(j(cmdStart)).telemetry.executedCommands).toBeUndefined();
  });
  it("flags file changes, MCP calls and unknown item types", () => {
    for (const item of [{ id: "f", type: "file_change", changes: [], status: "completed" }, { id: "m", type: "mcp_tool_call", server: "s", tool: "t" }, { id: "u", type: "future_item" }]) {
      expect(parseCodexStream(j({ type: "item.started", item })).sawUnsafeActivity).toBe(true);
    }
    expect(parseCodexStream(j({ type: "item.started", item: "weird" })).sawUnsafeActivity).toBe(true);
  });
  it("read-only streams stay safe", () => {
    const p = parseCodexStream(j({ type: "turn.started" }, { type: "item.completed", item: { id: "r", type: "reasoning", text: "hm" } }, msg("hi"), done()));
    expect(p.sawUnsafeActivity).toBe(false);
  });
  it("does not infer execution from prose", () => {
    const p = parseCodexStream(j(msg("I ran `rm -rf build` and edited files"), done()));
    expect(p.sawUnsafeActivity).toBe(false);
    expect(p.telemetry.executedCommands).toBeUndefined();
  });
  it("records failed commands from structured status", () => {
    const t = parseCodexStream(j({ type: "item.completed", item: { id: "c", type: "command_execution", command: "false", status: "failed", exit_code: 1 } })).telemetry;
    expect(t.executedCommands).toEqual([{ command: "false", failed: true }]);
  });
});

describe("structured verdict", () => {
  const classify = (p: CodexStreamParser) =>
    classifyLlmResult(p.toResult({ exitCode: 0 }), { stage: "review", attempt: 1, expectsStructuredOutput: true });

  it("parses the final message JSON object", () => {
    const p = parseCodexStream(j(msg('{"approved":true}'), done()));
    expect(p.toResult({ exitCode: 0 }).structuredOutput).toEqual({ approved: true });
  });
  it.each([
    ["missing", j(done())],
    ["prose", j(msg("Looks good, approved"), done())],
    ["partial", j(msg('{"approved":tr'), done())],
    ["array", j(msg("[1]"), done())],
    ["scalar", j(msg("true"), done())],
    ["failed turn", j(msg('{"approved":true}'), { type: "turn.failed", error: { message: "x" } })],
    ["no terminal", j(msg('{"approved":true}'))],
    ["reasoning only", j({ type: "item.completed", item: { id: "r", type: "reasoning", text: '{"approved":true}' } }, done())],
    ["earlier message", j(msg('{"approved":true}', "a"), msg("done", "b"), done())],
  ])("%s never yields a verdict", (_n, text) => {
    const p = parseCodexStream(text);
    expect(p.toResult({ exitCode: 0 }).structuredOutput).toBeUndefined();
    const failure = classify(p);
    expect(failure.category).toBe("invalid_output");
  });
});

describe("usage and terminal semantics", () => {
  it("keeps missing usage and cost null", () => {
    const t = parseCodexStream(j(done())).telemetry;
    expect([t.tokensIn, t.tokensOut, t.cacheReadTokens, t.costUsd, t.numTurns]).toEqual([null, null, null, null, null]);
    expect(codexAttributionUsage(t)).toMatchObject({ availability: "unavailable", costStatus: "unavailable" });
  });
  it("preserves zero, treats cached as a subset and leaves absent cached null", () => {
    let t = parseCodexStream(j(done({ input_tokens: 0, output_tokens: 0 }))).telemetry;
    expect([t.tokensIn, t.tokensOut, t.cacheReadTokens]).toEqual([0, 0, null]);
    t = parseCodexStream(j(done({ input_tokens: 100, cached_input_tokens: 80, output_tokens: 7 }))).telemetry;
    expect([t.tokensIn, t.cacheReadTokens, t.tokensOut]).toEqual([100, 80, 7]);
    expect(codexAttributionUsage(parseCodexStream(j(done({ input_tokens: 1 }))).telemetry).availability).toBe("partial");
  });
  it("outcomes: success, error, unknown", () => {
    expect(parseCodexStream(j(done())).telemetry.outcome).toBe("success");
    for (const e of [{ type: "turn.failed", error: { message: "x" } }, { type: "error", message: "x" }]) {
      const p = parseCodexStream(j(e));
      expect(p.telemetry.outcome).toBe("error");
      expect(p.terminalStatus).toEqual({ subtype: "error", isError: true });
    }
    expect(parseCodexStream(j({ type: "turn.started" })).terminalStatus).toBeUndefined();
  });
});

// TEST-2 reported pass 1 success/rejected and pass 2 error/approved. The retained invocation
// output for that run is not available to this repo, so the cause is NOT proven from it; this
// fixture reproduces the one parser sequence that yields exit 0 + outcome=error + a later clean
// turn: a non-reconnect `error` event (sticky fatal) followed by a successful `turn.completed`.
describe("error then clean completion (TEST-2 shape)", () => {
  const fatalThenClean = () => j(
    started,
    { type: "error", message: `stream disconnected before completion ${SK}` },
    msg("done"),
    done({ input_tokens: 5, output_tokens: 2 }),
  );

  it("pass 1 (clean) is success and pass 2 (error, then clean turn) stays error with exit 0", () => {
    const pass1 = parseCodexStream(j(started, msg("done"), done())).toResult({ exitCode: 0 });
    expect(pass1.telemetry?.outcome).toBe("success");
    expect(pass1.terminalStatus).toEqual({ subtype: "success", isError: false });

    const pass2 = parseCodexStream(fatalThenClean()).toResult({ exitCode: 0 });
    expect(pass2.exitCode).toBe(0);
    expect(pass2.telemetry?.outcome).toBe("error");
    expect(pass2.terminalStatus).toEqual({ subtype: "error", isError: true });
  });

  it("carries the redacted terminal error into the failure record so the cause is reportable", () => {
    const result = parseCodexStream(fatalThenClean()).toResult({ exitCode: 0 });
    const failure = classifyLlmResult(result, { stage: "implement", attempt: 1, expectsStructuredOutput: false });
    expect(failure.code).toBe("LLM_TERMINAL_ERROR");
    expect(failure.message).toContain("stream disconnected before completion");
    expect(failure.evidence.llmErrorMessage).toContain("stream disconnected before completion");
    expect(JSON.stringify(failure)).not.toContain(SK);
  });

  it("a corrupt line before a clean completion stays an error and records no invented message", () => {
    const result = parseCodexStream("not json\n" + j(started, done())).toResult({ exitCode: 0 });
    expect(result.terminalStatus?.isError).toBe(true);
    expect(result.errorMessage).toBeUndefined();
    const failure = classifyLlmResult(result, { stage: "implement", attempt: 1, expectsStructuredOutput: false });
    expect(failure.code).toBe("LLM_TERMINAL_ERROR");
    expect(failure.evidence.llmErrorMessage).toBeUndefined();
  });
});

const started = { type: "turn.started" };
const approved = msg('{"approved":true}');
const wsRetry = (attempt: number, url = "ws://local-feedback-provider:8080/v1/responses") => ({
  type: "error",
  message: `Reconnecting... ${attempt}/5 (unexpected status 404 Not Found: Unknown error, url: ${url})`,
});
const wsFallbackItem = {
  type: "item.completed",
  item: {
    id: "transport_fallback",
    type: "error",
    message:
      "Falling back from WebSockets to HTTPS transport. unexpected status 404 Not Found: Unknown error, url: ws://local-feedback-provider:8080/v1/responses",
  },
};

describe("stream integrity", () => {
  const bad: Array<[string, string]> = [
    ["turn.failed", j(started, { type: "turn.failed" }, approved, done())],
    ["error", j(started, { type: "error", message: "x" }, approved, done())],
    ["malformed", j(started, approved) + "{oops\n" + j(done())],
    ["unknown top-level", j(started, { type: "foo.bar" }, approved, done())],
    ["unknown item", j(started, { type: "item.completed", item: { id: "z", type: "zzz" } }, approved, done())],
    ["shapeless item", j(started, { type: "item.completed" }, approved, done())],
    ["oversized", j(started, approved) + "x".repeat(1_100_000) + "\n" + j(done())],
  ];
  for (const [name, text] of bad) {
    it(`${name} then valid completion never succeeds`, () => {
      const p = parseCodexStream(text);
      const r = p.toResult({ exitCode: 0 });
      expect(p.terminalStatus?.isError).toBe(true);
      expect(r.telemetry?.outcome).toBe("error");
      expect(r.structuredOutput).toBeUndefined();
      expect(classifyLlmResult(r, { stage: "review", attempt: 1, expectsStructuredOutput: true })).not.toBeNull();
    });
  }
  const noText = { type: "item.completed", item: { id: "m2", type: "agent_message" } };
  const numText = { type: "item.completed", item: { id: "m2", type: "agent_message", text: 7 } };
  const invalid: Array<[string, string]> = [
    ["plain text line", j(started, approved) + "not-json\n" + j(done())],
    ["JSON array line", j(started, approved) + "[1,2]\n" + j(done())],
    ["agent_message missing text", j(started, approved, noText, done())],
    ["agent_message non-string text", j(started, approved, numText, done())],
  ];
  for (const [name, text] of invalid) {
    it(`${name} then valid completion is an error with unsafe replay`, () => {
      const p = parseCodexStream(text);
      const r = p.toResult({ exitCode: 0 });
      expect(p.sawUnsafeActivity).toBe(true);
      expect(p.terminalStatus?.isError).toBe(true);
      expect(r.telemetry?.outcome).toBe("error");
      expect(r.structuredOutput).toBeUndefined();
      expect(classifyLlmResult(r, { stage: "review", attempt: 1, expectsStructuredOutput: true })).not.toBeNull();
    });
  }
  it("a malformed final message drops the earlier verdict", () => {
    expect(parseCodexStream(j(started, approved, noText)).finalMessage).toBeNull();
  });
  it("unknown non-item events make replay unsafe", () => {
    expect(parseCodexStream(j({ type: "foo.bar" })).sawUnsafeActivity).toBe(true);
  });
  it("a completed turn cannot approve an interrupted later turn", () => {
    const p = parseCodexStream(j(started, approved, done({ input_tokens: 3 }), started));
    expect(p.structuredOutput).toBeUndefined();
    expect(p.finalMessage).toBeNull();
    expect(p.telemetry.outcome).toBe("unknown");
    expect(p.terminalStatus).toBeUndefined();
  });
  it("valid multi-turn stream keeps verdict and summed usage", () => {
    const p = parseCodexStream(j(started, msg("{}"), done({ input_tokens: 3 }), started, approved, done({ input_tokens: 4 })));
    expect(p.structuredOutput).toEqual({ approved: true });
    expect(p.telemetry.tokensIn).toBe(7);
    expect(p.telemetry.outcome).toBe("success");
  });
  it("keeps a valid verdict after the pinned Codex local websocket fallback notices", () => {
    const p = parseCodexStream(j(
      { type: "thread.started", thread_id: "t1" },
      { type: "item.completed", item: { id: "metadata", type: "error", message: "Model metadata for `gpt-local-review` not found. Defaulting to fallback metadata; this can degrade performance and cause issues." } },
      started,
      wsRetry(2),
      wsRetry(3),
      wsRetry(4),
      wsRetry(5),
      wsFallbackItem,
      approved,
      done({ input_tokens: 11, output_tokens: 7 }),
    ));
    expect(p.terminalStatus).toEqual({ subtype: "success", isError: false });
    expect(p.structuredOutput).toEqual({ approved: true });
    expect(p.sawUnsafeActivity).toBe(false);
    expect(p.telemetry.outcome).toBe("success");
    expect(p.telemetry.tokensIn).toBe(11);
    expect(p.telemetry.tokensOut).toBe(7);
  });
  it.each([
    ["attempt 1", wsRetry(1)],
    ["attempt 6", wsRetry(6)],
    ["wrong status", { type: "error", message: "Reconnecting... 2/5 (unexpected status 500 Internal Server Error: Unknown error, url: ws://local-feedback-provider:8080/v1/responses)" }],
    ["non-local host", wsRetry(2, "ws://example.invalid:8080/v1/responses")],
    ["missing port", wsRetry(2, "ws://local-feedback-provider/v1/responses")],
    ["query string", wsRetry(2, "ws://local-feedback-provider:8080/v1/responses?x=1")],
  ])("%s websocket-looking error remains fatal", (_name, event) => {
    const p = parseCodexStream(j(started, event, approved, done()));
    expect(p.terminalStatus).toEqual({ subtype: "error", isError: true });
    expect(p.structuredOutput).toBeUndefined();
    expect(p.telemetry.outcome).toBe("error");
  });
  it("maps cache_write_input_tokens", () => {
    expect(parseCodexStream(j(done({ cache_write_input_tokens: 5 }))).telemetry.cacheCreationTokens).toBe(5);
    expect(parseCodexStream(j(done({ cache_write_input_tokens: 0 }))).telemetry.cacheCreationTokens).toBe(0);
    expect(parseCodexStream(j(done({ input_tokens: 1 }))).telemetry.cacheCreationTokens).toBeNull();
  });
  it("does not leak argument credentials and stays bounded", () => {
    const cmds = ["curl -H 'Authorization: Bearer scheme tok123' x", "curl --token abc123 x"];
    const events = cmds.flatMap((command, i) => [
      { type: "item.started", item: { id: `a${i}`, type: "command_execution", command } },
      { type: "item.completed", item: { id: `a${i}`, type: "command_execution", command, status: "completed", exit_code: 0 } },
    ]);
    const out = JSON.stringify(parseCodexStream(j(...events)).telemetry);
    for (const s of ["tok123", "abc123", "scheme"]) expect(out).not.toContain(s);
    const many = Array.from({ length: 3000 }, (_, i) => ({ type: "item.started", item: { id: `u${i}`, type: "command_execution", command: "ls" } }));
    const t = parseCodexStream(j(...many)).telemetry;
    expect(t.toolTrace?.length).toBeLessThanOrEqual(201);
  });
});

describe("trace hygiene", () => {
  it("drops reasoning and redacts secrets everywhere", () => {
    const sentinel = "HIDDEN_REASONING_SENTINEL";
    const text = j(
      { type: "item.completed", item: { id: "r", type: "reasoning", text: sentinel } },
      { type: "item.started", item: { id: "c", type: "command_execution", command: `bash -lc 'API_KEY=${SK} curl -H "Authorization: Bearer ${GH}" https://x'` } },
      { type: "item.completed", item: { id: "c", type: "command_execution", command: `bash -lc 'API_KEY=${SK} curl ${GH}'`, status: "completed", exit_code: 0 } },
      { type: "item.completed", item: { id: "m", type: "mcp_tool_call", server: "srv", tool: "t", arguments: { token: SK } } },
      done(),
    );
    const p = parseCodexStream(text, `oops ${SK}`);
    const out = JSON.stringify(p.toResult({ exitCode: 0 }));
    for (const s of [sentinel, SK, GH]) expect(out).not.toContain(s);
    expect(p.telemetry.toolTrace).toContain("mcp srv/t");
  });
  it("keeps only the executable name", () => {
    expect(summarizeCommand("bash -lc 'git log --oneline -n 5 --all extra'")).toBe("git …");
  });
});

describe("terminal error message", () => {
  // Verbatim shape from a live `codex exec --output-schema` run rejected by the provider.
  const providerError = JSON.stringify({ type: "error", error: { message: "Invalid schema for response_format 'codex_output_schema': 'schema.properties.blocking_issues.items.required' is required to include every key in properties. Missing 'location'.", type: "invalid_request_error", param: "text.format.schema", code: "invalid_json_schema" }, status: 400 });
  const stderrNoise = "WARNING: proceeding, even though we could not create PATH aliases: Refusing to create helper binaries under temporary dir \"/tmp\"";

  it("keeps the provider's error text and surfaces it ahead of stderr noise", () => {
    const p = parseCodexStream(j({ type: "thread.started", thread_id: "t" }, started, { type: "error", message: providerError }, { type: "turn.failed", error: { message: providerError } }), stderrNoise);
    const result = p.toResult({ exitCode: 1 });
    expect(result.errorMessage).toContain("Missing 'location'");
    expect(formatLlmResultDetail(result)).toContain("invalid_json_schema");
    expect(formatLlmResultDetail(result)).toContain("PATH aliases");
  });

  it("takes the turn.failed message when no bare error event precedes it", () => {
    const result = parseCodexStream(j(started, { type: "turn.failed", error: { message: "quota exceeded" } })).toResult({ exitCode: 1 });
    expect(result.errorMessage).toBe("quota exceeded");
  });

  it("redacts and bounds the message", () => {
    const result = parseCodexStream(j({ type: "error", message: `bad key sk-${"a".repeat(20)} ${"x".repeat(5000)}` })).toResult({ exitCode: 1 });
    expect(result.errorMessage).not.toContain("sk-aaaa");
    expect(result.errorMessage!.length).toBeLessThanOrEqual(2001);
  });

  it("leaves a successful result without a message", () => {
    expect(parseCodexStream(j(done())).toResult({ exitCode: 0 }).errorMessage).toBeUndefined();
  });

  it("falls back to stderr when the stream carried no error text", () => {
    expect(formatLlmResultDetail({ stdout: "", stderr: "spawn failed" })).toBe(": spawn failed");
  });
});

describe("router metadata in the terminal error text", () => {
  const errorObject = { message: "provider rejected the request", code: 400 };
  const withAttempts = (attempts: number[]): string =>
    JSON.stringify({
      error: errorObject,
      openrouter_metadata: {
        attempts: attempts.map((status) => ({ provider: "Wafer", model: "m", status })),
      },
    });
  const withoutMetadata = JSON.stringify({ error: errorObject });
  const eventsFor = (text: string): unknown[] => [
    { type: "error", message: text },
    { type: "turn.failed", error: { message: text } },
  ];

  it.each([
    { attempts: [400], label: "400" },
    { attempts: [429, 400], label: "429, 400" },
    { attempts: [503, 400], label: "503, 400" },
    { attempts: [403, 400], label: "403, 400" },
  ])(
    "classifies attempts $label the same as the body without metadata",
    ({ attempts }) => {
      const withEvents = eventsFor(withAttempts(attempts));
      const withoutEvents = eventsFor(withoutMetadata);
      for (let index = 0; index < withEvents.length; index++) {
        const ctx = { stage: "implement", attempt: 1, expectsStructuredOutput: false };
        const withMeta = classifyLlmResult(parseCodexStream(j(withEvents[index])).toResult({ exitCode: 1 }), ctx);
        const without = classifyLlmResult(parseCodexStream(j(withoutEvents[index])).toResult({ exitCode: 1 }), ctx);
        expect([withMeta.category, withMeta.code, withMeta.retryable]).toEqual([
          without.category, without.code, without.retryable,
        ]);
        expect(withMeta.code).toBe("PROCESS_EXIT_NONZERO");
      }
    },
  );

  it("keeps the provider's error object and drops the metadata before the length cut", () => {
    const body = JSON.stringify({
      error: errorObject,
      openrouter_metadata: {
        attempts: [{ provider: "Wafer", model: "m", status: 400 }],
        padding: "x".repeat(3000),
      },
    });
    expect(body.length).toBeGreaterThan(2000);
    const result = parseCodexStream(j({ type: "error", message: body })).toResult({ exitCode: 1 });
    expect(result.errorMessage).toContain("provider rejected the request");
    expect(result.errorMessage).toContain('"code":400');
    expect(result.errorMessage).not.toContain("openrouter_metadata");
    expect(result.errorMessage).not.toContain("padding");
    expect(result.errorMessage!.length).toBeLessThanOrEqual(2001);
  });

  it.each([
    { attempts: [429, 404], label: "429, 404" },
    { attempts: [403, 404], label: "403, 404" },
  ])(
    "classifies a prefixed body with attempts $label like the same text without metadata",
    ({ attempts }) => {
      const prefix = "unexpected status 404 Not Found: ";
      const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
      const withEvents = eventsFor(`${prefix}${withAttempts(attempts)}${suffix}`);
      const withoutEvents = eventsFor(`${prefix}${withoutMetadata}${suffix}`);
      for (let index = 0; index < withEvents.length; index++) {
        const ctx = { stage: "implement", attempt: 1, expectsStructuredOutput: false };
        const withMeta = classifyLlmResult(parseCodexStream(j(withEvents[index])).toResult({ exitCode: 1 }), ctx);
        const without = classifyLlmResult(parseCodexStream(j(withoutEvents[index])).toResult({ exitCode: 1 }), ctx);
        expect([withMeta.category, withMeta.code, withMeta.retryable]).toEqual([
          without.category, without.code, without.retryable,
        ]);
        expect(withMeta.code).toBe("PROCESS_EXIT_NONZERO");

        const result = parseCodexStream(j(withEvents[index])).toResult({ exitCode: 1 });
        expect(result.errorMessage).toContain(prefix);
        expect(result.errorMessage).toContain(suffix);
        expect(result.errorMessage).not.toContain("openrouter_metadata");
      }
    },
  );

  it("returns text that is not a JSON object unchanged", () => {
    for (const text of ["not json", "[1,2]", '"a string"', "42", "null"]) {
      expect(stripRouterMetadata(text)).toBe(text);
    }
  });

  it("returns a JSON array unchanged even when an element carries the key", () => {
    const text = '[{"openrouter_metadata":{"attempts":[]},"error":"boom"}]';
    expect(stripRouterMetadata(text)).toBe(text);
  });

  it("returns a text with a broken JSON object unchanged", () => {
    for (const text of [
      'prefix {"error": 1, } suffix',
      'prefix {"openrouter_metadata": {"attempts": []} suffix',
    ]) {
      expect(stripRouterMetadata(text)).toBe(text);
    }
  });

  it("returns a JSON object without the key unchanged", () => {
    const text = '{ "error": { "message": "boom" } }';
    expect(stripRouterMetadata(text)).toBe(text);
  });

  it("removes only the openrouter_metadata key", () => {
    const text = JSON.stringify({ error: { message: "boom" }, openrouter_metadata: { attempts: [] }, keep: 1 });
    expect(JSON.parse(stripRouterMetadata(text))).toEqual({ error: { message: "boom" }, keep: 1 });
  });

  it("removes the key from an object inside a longer text and keeps the surrounding bytes", () => {
    const body = JSON.stringify({
      error: { message: "boom" },
      openrouter_metadata: { attempts: [{ provider: "Wafer", model: "m", status: 429 }] },
    });
    const prefix = "unexpected status 404 Not Found: ";
    const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
    expect(stripRouterMetadata(`${prefix}${body}${suffix}`)).toBe(
      `${prefix}${JSON.stringify({ error: { message: "boom" } })}${suffix}`,
    );
  });

  it("removes the key from every JSON object in the text", () => {
    const first = JSON.stringify({ error: { message: "one" }, openrouter_metadata: { attempts: [] } });
    const second = JSON.stringify({ error: { message: "two" }, openrouter_metadata: { attempts: [] } });
    expect(stripRouterMetadata(`a ${first} b ${second} c`)).toBe(
      `a ${JSON.stringify({ error: { message: "one" } })} b ${JSON.stringify({ error: { message: "two" } })} c`,
    );
  });

  it("ignores braces and escaped quotes inside JSON strings", () => {
    const body = JSON.stringify({
      error: { message: 'a } brace "quoted" \\ and { another' },
      openrouter_metadata: { attempts: [] },
    });
    const text = `prefix ${body} suffix`;
    expect(stripRouterMetadata(text)).toBe(
      `prefix ${JSON.stringify({ error: { message: 'a } brace "quoted" \\ and { another' } })} suffix`,
    );
  });

  it("removes the key from a body after an unmatched brace in the prefix", () => {
    const prefix = "diagnostic { unexpected status 404 Not Found: ";
    const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
    expect(stripRouterMetadata(`${prefix}${withAttempts([429, 404])}${suffix}`)).toBe(
      `${prefix}${withoutMetadata}${suffix}`,
    );
  });

  it("strips a body after a large run of unmatched opening braces", () => {
    // A per-brace suffix rescan is quadratic here and would exceed the test timeout; the single
    // matching-brace pass keeps it linear.
    const prefix = `${"{".repeat(100_000)} diagnostic: `;
    const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
    expect(stripRouterMetadata(`${prefix}${withAttempts([429, 404])}${suffix}`)).toBe(
      `${prefix}${withoutMetadata}${suffix}`,
    );
  });

  it("removes the key from a body inside a balanced but invalid wrapper", () => {
    const prefix = "diagnostic { unexpected status 404 Not Found: ";
    const suffix = " }";
    expect(stripRouterMetadata(`${prefix}${withAttempts([403, 404])}${suffix}`)).toBe(
      `${prefix}${withoutMetadata}${suffix}`,
    );
  });

  it("strips a body inside several large balanced invalid wrappers", () => {
    // Wrapper-first scanning parses each invalid wrapper, exhausting the failed-parse budget
    // before the valid body. The key token points at the innermost object, so wrappers around it
    // are never parsed and the body is still recovered.
    const body = JSON.stringify({
      error: errorObject,
      openrouter_metadata: {
        attempts: [{ provider: "Wafer", model: "m", status: 429 }],
        padding: "x".repeat(100_000),
      },
    });
    const prefix = "diagnostic { ".repeat(4);
    const suffix = " }".repeat(4);
    expect(stripRouterMetadata(`${prefix}${body}${suffix}`)).toBe(`${prefix}${withoutMetadata}${suffix}`);
  });

  it("removes a key spelled with a JSON escape", () => {
    const text = '{"error":"boom","openrouter_\\u006detadata":{"attempts":[{"status":429}]}}';
    expect(JSON.parse(stripRouterMetadata(text))).toEqual({ error: "boom" });
  });

  it("removes an escaped key from a body inside a longer text", () => {
    const body = '{"error":"boom","openrouter_\\u006detadata":{"attempts":[{"status":429}]}}';
    const prefix = "unexpected status 404 Not Found: ";
    const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
    expect(stripRouterMetadata(`${prefix}${body}${suffix}`)).toBe(
      `${prefix}${JSON.stringify({ error: "boom" })}${suffix}`,
    );
  });

  it("classifies a body after an unmatched prefix brace like the same text without metadata", () => {
    const prefix = "diagnostic { unexpected status 404 Not Found: ";
    const suffix = ", url: http://127.0.0.1:9/api/v1/responses";
    const withEvents = eventsFor(`${prefix}${withAttempts([429, 404])}${suffix}`);
    const withoutEvents = eventsFor(`${prefix}${withoutMetadata}${suffix}`);
    for (let index = 0; index < withEvents.length; index++) {
      const ctx = { stage: "implement", attempt: 1, expectsStructuredOutput: false };
      const withMeta = classifyLlmResult(parseCodexStream(j(withEvents[index])).toResult({ exitCode: 1 }), ctx);
      const without = classifyLlmResult(parseCodexStream(j(withoutEvents[index])).toResult({ exitCode: 1 }), ctx);
      expect([withMeta.category, withMeta.code, withMeta.retryable]).toEqual([
        without.category, without.code, without.retryable,
      ]);
      const result = parseCodexStream(j(withEvents[index])).toResult({ exitCode: 1 });
      expect(result.errorMessage).toContain(prefix);
      expect(result.errorMessage).toContain(suffix);
      expect(result.errorMessage).not.toContain("openrouter_metadata");
    }
  });
});

describe("token expiry detection", () => {
  const run = (lines: unknown[]): CodexStreamParser => {
    const p = new CodexStreamParser();
    for (const l of lines) p.push(`${JSON.stringify(l)}\n`);
    return p;
  };
  it("flags 401 Unauthorized in error and turn.failed events", () => {
    expect(run([{ type: "error", message: "unexpected status 401 Unauthorized: x" }]).tokenExpired).toBe(true);
    expect(run([{ type: "turn.failed", error: { message: "401 Unauthorized" } }]).tokenExpired).toBe(true);
  });
  it("does not flag other errors or a clean run", () => {
    expect(run([{ type: "error", message: "429 Too Many Requests" }]).tokenExpired).toBe(false);
    expect(run([{ type: "turn.started" }]).tokenExpired).toBe(false);
  });
});
