import * as restate from "@restatedev/restate-sdk";
import { afterEach, expect, it } from "vitest";
import { readRunCalls } from "../../restate/run-journal.js";
import { callWorkflow, eventually, startRetryEnabled, type RestateEnvironment } from "./harness.js";

let env: RestateEnvironment | undefined;
afterEach(async () => { await env?.stop(); env = undefined; });

it("reads workflow and runner command metadata, retries and terminal failure without stored values", async () => {
  const key = "journal-probe";
  const sentinel = "private-journal-value-must-not-leave";
  const runner = restate.service({ name: `Runner_${key}`, handlers: {
    run: async (ctx: restate.Context) => ctx.run("runner-launch", () => sentinel),
  } });
  const workflow = restate.workflow({ name: "RunJournalProbe", handlers: {
    run: async (ctx: restate.WorkflowContext) => {
      await ctx.run("workflow-launch", () => sentinel);
      return ctx.serviceClient(runner).run();
    },
    fail: async (ctx: restate.WorkflowSharedContext): Promise<void> => {
      await ctx.run("boom", () => { throw new Error("retry boom text"); });
    },
    terminal: async (): Promise<void> => { throw new restate.TerminalError("terminal boom text"); },
    status: async () => "noise",
  } });
  env = await startRetryEnabled([workflow, runner], { storage: "memory" });
  await callWorkflow(env.baseUrl(), workflow.name, key, "run");
  await callWorkflow(env.baseUrl(), workflow.name, key, "status");
  await expect(callWorkflow(env.baseUrl(), workflow.name, key, "terminal")).rejects.toThrow("terminal boom text");
  // A send acknowledges admission while the handler continues retrying. A read can show the
  // retry count before the failure behind it, so the wait covers both.
  await callWorkflow(env.baseUrl(), workflow.name, key, "fail/send");
  const calls = await eventually(() => readRunCalls({ service: workflow.name, key }, { adminBaseUrl: env!.adminAPIBaseUrl() }),
    calls => calls.some(call => call.target.endsWith("/fail") && call.retryCount > 0 && call.lastFailure !== null), { label: "a retry and its failure" });
  expect(calls.filter(call => call.journal !== undefined)).toHaveLength(2);
  expect(calls.find(call => call.target === `${workflow.name}/${key}/run`)?.journal).toContainEqual(expect.objectContaining({ type: "Run", name: "workflow-launch" }));
  expect(calls.find(call => call.target === `${runner.name}/run`)?.journal).toContainEqual(expect.objectContaining({ type: "Run", name: "runner-launch" }));
  expect(calls.find(call => call.target.endsWith("/fail"))).toMatchObject({ lastFailure: expect.stringContaining("retry boom text"), lastFailureCommand: "boom" });
  expect(calls.every(call => !("lastFailureAt" in call))).toBe(true);
  expect(calls.find(call => call.target.endsWith("/terminal"))).toMatchObject({ status: "completed", result: "failure", lastFailure: expect.stringContaining("terminal boom text") });
  expect(calls.some(call => call.target.endsWith("/status"))).toBe(false);
  expect(JSON.stringify(calls)).not.toContain(sentinel);
  // Compare parsed times, not the raw strings: Restate may render a whole-second
  // timestamp without a fractional part, which sorts after the same second's
  // millisecond-precision form lexicographically but not chronologically.
  expect(calls.every(call => call.createdAt !== null)).toBe(true);
  const createdTimes = calls.map(call => Date.parse(call.createdAt!));
  expect(createdTimes).toEqual(createdTimes.slice().sort((a, b) => a - b));
});
