// Shared fake for the orchestrator's Restate tools service (AII-2240). The runner
// calls `orchestratorTools` by name; this fixture is the callee side of that call.
// It is a Restate service, not a Vitest file, so scenario files can register it.
import * as restate from "@restatedev/restate-sdk";
import { eventually, gate, type Gate } from "./harness.js";

/** One call the fake received, mirrored as `Caller` plus the caller's `args`. */
export interface FakeOrchestratorToolCall {
  caller: {
    kind: string;
    email: string | null;
    role: string | null;
    grants: readonly string[];
  };
  args: Record<string, unknown>;
}

export interface FakeOrchestratorTools {
  service: ReturnType<typeof restate.service>;
  calls: FakeOrchestratorToolCall[];
  callCount(): number;
  /** Replace the answer; defaults to a successful text result. */
  setAnswer(answer: { content: { type: string; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> }): void;
  /** Hold the next call on a gate. `reached()` fires after the call arrives. */
  holdNextCall(): Gate<void>;
  reset(): void;
}

/**
 * A Restate service named `orchestratorTools` with one handler, `kg_hybrid_search`.
 * Its own inactivity/abort timeouts sit above the test server's two-second invoker
 * timeouts, because a held handler would be aborted and tried again otherwise.
 */
export function createFakeOrchestratorTools(): FakeOrchestratorTools {
  const calls: FakeOrchestratorToolCall[] = [];
  let answer: { content: { type: string; text: string }[]; isError?: boolean; structuredContent?: Record<string, unknown> } = {
    structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ results: [] }) }],
  };
  let hold: Gate<void> | undefined;

  const service = restate.service({
    name: "orchestratorTools",
    handlers: {
      kg_hybrid_search: async (_ctx: restate.Context, input: FakeOrchestratorToolCall) => {
        calls.push(input);
        const held = hold;
        hold = undefined;
        if (held) await held.wait();
        return answer;
      },
    },
    options: {
      // Longer than any gate hold in the scenarios; the test server's invoker timeout is two seconds.
      inactivityTimeout: 60_000,
      abortTimeout: 60_000,
    },
  });

  return {
    service,
    calls,
    callCount: () => calls.length,
    setAnswer: (next) => { answer = next; },
    holdNextCall: () => {
      const held = gate("orchestratorTools.kg_hybrid_search");
      hold = held;
      return held;
    },
    reset: () => {
      calls.length = 0;
      answer = { structuredContent: { results: [] }, content: [{ type: "text", text: JSON.stringify({ results: [] }) }] };
      hold = undefined;
    },
  };
}

/** Wait until the fake has received `count` calls. */
export function waitForToolCalls(fake: FakeOrchestratorTools, count = 1): Promise<FakeOrchestratorToolCall[]> {
  return eventually(() => fake.calls, (found) => found.length >= count, { label: `${count} orchestratorTools call(s)` });
}
