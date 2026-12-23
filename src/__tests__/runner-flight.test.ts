// Unit coverage for the serve-mode flight (AII-2240). The Restate-tier file proves the
// handler's call; these tests prove the local side that must survive a missing Restate
// timer: refusal, the timeout backstop, cancellation, terminal cleanup and duplicate
// delivery. No server and no durable runtime are involved.
import { afterEach, describe, expect, it, vi } from "vitest";
import { RUNNER_TOOL_ERROR_ANSWER, RunnerFlight } from "../runner-service.js";
import type { RunAutonomousResult, RunnerToolAnswer } from "../run-autonomous.js";

const TIMEOUTS = { toolTimeoutMs: 1_000, toolLocalGraceMs: 500 };
const ANSWER: RunnerToolAnswer = { content: [{ type: "text", text: "answer" }] };

function settledFlight(): RunAutonomousResult {
  return { exitCode: 0 };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("RunnerFlight tool calls", () => {
  it("refuses a name outside the allowlist without storing an event", async () => {
    const flight = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    const answer = await flight.callTool("kg_search", { query: "x" });
    expect(answer).toBe(RUNNER_TOOL_ERROR_ANSWER);
    flight.start();
    expect(await flight.next(0)).toEqual({ kind: "settled", exitCode: 0 });
  });

  it("carries the pipeline's own exit code on the settled event", async () => {
    const flight = new RunnerFlight(async () => ({ exitCode: 7 }), {}, undefined, TIMEOUTS);
    flight.start();
    expect(await flight.next(0)).toEqual({ kind: "settled", exitCode: 7 });
  });

  it("resolves a waiting call with the error answer when the local timer ends", async () => {
    vi.useFakeTimers();
    const flight = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    const pending = flight.callTool("kg_hybrid_search", { query: "x" });
    expect(await flight.next(0)).toEqual({ kind: "tool", name: "kg_hybrid_search", args: { query: "x" } });
    await vi.advanceTimersByTimeAsync(TIMEOUTS.toolTimeoutMs + TIMEOUTS.toolLocalGraceMs);
    await expect(pending).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);
    // A delivery after the local timer has nothing left to resolve.
    flight.deliverTool(0, ANSWER);
    await expect(pending).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);
  });

  it("resolves a pending call with the error answer when the flight is cancelled", async () => {
    const flight = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    const pending = flight.callTool("kg_hybrid_search", { query: "x" });
    expect((await flight.next(0)).kind).toBe("tool");
    flight.cancel();
    await expect(pending).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);
  });

  it("answers at once after cancellation or after the terminal event, without pushing an event", async () => {
    const cancelled = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    cancelled.cancel();
    await expect(cancelled.callTool("kg_hybrid_search", { query: "cancelled" })).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);

    const terminal = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    terminal.start();
    expect(await terminal.next(0)).toEqual({ kind: "settled", exitCode: 0 });
    await expect(terminal.callTool("kg_hybrid_search", { query: "terminal" })).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);
  });

  it("resolves a pending call with the error answer when the pipeline settles", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let pending!: Promise<RunnerToolAnswer>;
    const flight = new RunnerFlight(async (options) => {
      pending = options.callTool!("kg_hybrid_search", { query: "x" });
      await gate;
      return settledFlight();
    }, {}, undefined, TIMEOUTS);
    flight.start();
    expect(await flight.next(0)).toEqual({ kind: "tool", name: "kg_hybrid_search", args: { query: "x" } });
    release();
    expect(await flight.next(1)).toEqual({ kind: "settled", exitCode: 0 });
    await expect(pending).resolves.toBe(RUNNER_TOOL_ERROR_ANSWER);
  });

  it("delivers the answer once and ignores duplicate or late delivery", async () => {
    vi.useFakeTimers();
    const flight = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    const pending = flight.callTool("kg_hybrid_search", { query: "x" });
    expect((await flight.next(0)).kind).toBe("tool");
    flight.deliverTool(0, ANSWER);
    flight.deliverTool(0, { content: [{ type: "text", text: "second" }] });
    await expect(pending).resolves.toBe(ANSWER);
    await vi.advanceTimersByTimeAsync(TIMEOUTS.toolTimeoutMs + TIMEOUTS.toolLocalGraceMs);
    await expect(pending).resolves.toBe(ANSWER);
  });

  it("redacts tool arguments into a copy without changing the caller's object", async () => {
    const args = { query: "keep", nested: { token: "ghs_abcdefghijklmnop" } };
    const original = structuredClone(args);
    const flight = new RunnerFlight(async () => settledFlight(), {}, undefined, TIMEOUTS);
    const pending = flight.callTool("kg_hybrid_search", args);
    expect(await flight.next(0)).toEqual({
      kind: "tool",
      name: "kg_hybrid_search",
      args: { query: "keep", nested: { token: "[redacted]" } },
    });
    flight.deliverTool(0, ANSWER);
    await expect(pending).resolves.toBe(ANSWER);
    expect(args).toEqual(original);
  });
});
