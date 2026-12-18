import type * as restate from "@restatedev/restate-sdk";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { testDb } from "./helpers/test-db.js";
import type { Caller } from "../mcp-identity.js";

let tools: typeof import("../restate/tools.js");
let log: typeof import("../log.js");
let steps: typeof import("../step-log.js");
let report: typeof import("../report-card.js");
let journal: typeof import("../restate/run-journal.js");
const admin: Caller = { kind: "human", email: "a@example.com", role: "admin", grants: [] };
const ctx = { request: () => ({ target: { handler: "get_run_details" } }) } as unknown as restate.Context;
const respond = async (args: { jobId?: number; dispatchId?: string; stepId?: string }) =>
  tools.getRunDetailsTool(ctx, { caller: admin, args });
const call = async (args: { jobId?: number; dispatchId?: string; stepId?: string }) =>
  JSON.parse((await respond(args)).content[0].text);
let id: number;
beforeEach(async () => {
  ({ modules: { tools, log, steps, report, journal } } = await testDb({ modules: {
    tools: () => import("../restate/tools.js"), log: () => import("../log.js"), steps: () => import("../step-log.js"),
    report: () => import("../report-card.js"), journal: () => import("../restate/run-journal.js"),
  } }));
  id = log.appendLog({ issueId: "issue", dispatchId: "dispatch" });
  steps.upsertStepRecord(id, { id: "clone", type: "clone", status: "passed", started_at: "2026-12-08", ended_at: null,
    parent_step_id: null, inputs: { prompt: "hello", githubToken: "secret" }, outputs: { ok: true }, logs_url: null });
  vi.spyOn(journal, "readRunCalls").mockResolvedValue([]);
});
afterEach(() => vi.restoreAllMocks());
it("requires exactly one lookup", async () => {
  for (const args of [{}, { jobId: id, dispatchId: "dispatch" }]) {
    const answer = await respond(args);
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.content[0].text)).toEqual({ error: "give jobId or dispatchId, not both" });
  }
});
it("reports missing jobs for either lookup", async () => {
  for (const args of [{ jobId: id + 1 }, { dispatchId: "missing" }]) {
    const answer = await respond(args);
    expect(answer.isError).toBe(true);
    expect(JSON.parse(answer.content[0].text)).toEqual({ error: "job not found" });
  }
});
it("projects the job and step metadata with null Restate ownership", async () => {
  vi.spyOn(report, "restateRefForJob").mockReturnValue(null);
  const job = log.getJobById(id)!;
  const expected = { job: Object.fromEntries(["id", "dispatchId", "issueIdentifier", "repo", "phase", "status", "conclusion", "dispatchedAt"].map(k => [k, job[k as keyof typeof job]])),
    steps: [{ stepId: "clone", stepType: "clone", status: "passed", startedAt: "2026-12-08", endedAt: null, parentStepId: null }], restate: null, modelCalls: [] };
  for (const args of [{ jobId: id }, { dispatchId: "dispatch" }]) {
    const answer = await respond(args);
    expect(answer.isError).toBeUndefined();
    expect(JSON.parse(answer.content[0].text)).toEqual(expected);
  }
  expect(journal.readRunCalls).not.toHaveBeenCalled();
});
it("includes calls and preserves steps when Restate fails", async () => {
  vi.spyOn(report, "restateRefForJob").mockReturnValue({ service: "ImplementationRun", key: "dispatch" });
  const good = await respond({ jobId: id });
  expect(good.isError).toBeUndefined();
  expect(JSON.parse(good.content[0].text).restate).toEqual({ service: "ImplementationRun", key: "dispatch", calls: [] });
  vi.mocked(journal.readRunCalls).mockRejectedValue(new Error("offline"));
  const answer = await respond({ jobId: id });
  expect(answer.isError).toBeUndefined();
  const parsed = JSON.parse(answer.content[0].text);
  expect(parsed.restate).toEqual({ service: "ImplementationRun", key: "dispatch", error: "offline" });
  expect(parsed.job.id).toBe(id);
  expect(parsed.steps).toHaveLength(1);
});
it("returns parsed redacted step data, without Restate", async () => {
  const answer = await respond({ jobId: id, stepId: "clone" });
  expect(answer.isError).toBeUndefined();
  expect(JSON.parse(answer.content[0].text)).toEqual({ step: { stepId: "clone", stepType: "clone", status: "passed",
    startedAt: "2026-12-08", endedAt: null, parentStepId: null, inputs: { prompt: "hello" }, inputsTruncated: false,
    outputs: { ok: true }, outputsTruncated: false } });
  expect(journal.readRunCalls).not.toHaveBeenCalled();
});
it("isolates steps by job", async () => {
  const other = log.appendLog({ issueId: "other" });
  const answer = await respond({ jobId: other, stepId: "clone" });
  expect(answer.isError).toBe(true);
  expect(JSON.parse(answer.content[0].text)).toEqual({ error: "step not found" });
  expect(journal.readRunCalls).not.toHaveBeenCalled();
});
it.each(["inputs", "outputs"] as const)("truncates %s independently only above 100000 after redaction", async field => {
  const { getDb } = await import("../dedup.js");
  for (const size of [100000, 100001]) {
    const raw = field === "inputs"
      ? JSON.stringify({ text: "x".repeat(size - 11) })
      : JSON.stringify({ text: "x".repeat(50_000), tail: "y".repeat(size - 50_021) });
    expect(raw).toHaveLength(size);
    getDb().prepare(`UPDATE step_log SET ${field}_json = ? WHERE job_id = ?`).run(raw, id);
    const { step } = await call({ jobId: id, stepId: "clone" });
    expect(step[`${field}Truncated`]).toBe(size > 100000);
    expect(step[field]).toEqual(size > 100000 ? raw.slice(0, 100000) : JSON.parse(raw));
    expect(step[`${field === "inputs" ? "outputs" : "inputs"}Truncated`]).toBe(false);
  }
});
it("validates strict arguments and refuses a user", async () => {
  for (const args of [{ jobId: 0 }, { jobId: 1.5 }, { dispatchId: "" }, { stepId: "" }, { extra: true }])
    expect(tools.GetRunDetailsArgsSchema.safeParse(args).success).toBe(false);
  expect(await tools.getRunDetailsTool(ctx, { caller: { ...admin, role: "user" }, args: { jobId: id } }))
    .toEqual({ isError: true, content: [{ type: "text", text: "forbidden: get_run_details requires the admin role" }] });
});
it("redacts before applying payload limits", async () => {
  const { getDb } = await import("../dedup.js");
  const raw = JSON.stringify({ githubToken: "s".repeat(100001), prompt: "keep" });
  getDb().prepare("UPDATE step_log SET inputs_json = ?, outputs_json = ? WHERE job_id = ?").run(raw, raw, id);
  expect((await call({ jobId: id, stepId: "clone" })).step).toMatchObject({
    inputs: { prompt: "keep" }, inputsTruncated: false, outputs: { prompt: "keep" }, outputsTruncated: false,
  });
});
it("returns an empty step list for a KG refresh", async () => {
  const kg = log.appendLog({ issueId: "kg", dispatchId: "kg-dispatch", phase: "kg-refresh" });
  expect(await call({ jobId: kg })).toMatchObject({ steps: [], restate: { service: "KgRefresh", key: "kg-dispatch", calls: [] } });
});

it("returns a legacy oversized output string with the per-string marker", async () => {
  const { getDb } = await import("../dedup.js");
  getDb().prepare("UPDATE step_log SET outputs_json = ? WHERE job_id = ?")
    .run(JSON.stringify({ text: "x".repeat(64_001) }), id);
  expect((await call({ jobId: id, stepId: "clone" })).step).toMatchObject({
    outputs: { text: "[truncated: 101 characters removed]\n" + "x".repeat(63_900) }, outputsTruncated: false,
  });
});

const providerRow = { provider: "Mistral", status: 500, error: "upstream failed", recovered: false, calls: 2, generationId: null, tokensIn: null, tokensOut: null, costUsd: null, generationMs: null };
const attribute = (invocationId: string, stage: string, usage: unknown) =>
  testDbHandle().prepare(`INSERT INTO model_invocation_attribution
    (invocation_id, dispatch_id, stage, profile_id, profile_revision, agent, provider, model, auth_mode, status, started_at, usage_json)
    VALUES (?, 'dispatch', ?, 'p', 1, 'claude', 'openrouter', 'm1', 'openrouter-api-key', 'failed', 1, ?)`)
    .run(invocationId, stage, JSON.stringify(usage));
function testDbHandle() { return db.getDb(); }
let db: typeof import("../dedup.js");

it("lists the model calls of a run with the provider failure of a review call", async () => {
  db = await import("../dedup.js");
  attribute("a", "implementation", { kind: "implement", durationMs: 5, costUsd: 0.5 });
  attribute("b", "review", { kind: "in-loop-review", providerUse: [providerRow] });
  for (const args of [{ jobId: id }, { dispatchId: "dispatch" }]) {
    expect((await call(args)).modelCalls).toEqual([
      { kind: "implement", stage: "implementation", model: "m1", status: "failed", durationMs: 5, costUsd: 0.5, providerUse: null },
      { kind: "in-loop-review", stage: "review", model: "m1", status: "failed", durationMs: null, costUsd: null, providerUse: [providerRow] },
    ]);
  }
});
it("gives no modelCalls for a step lookup, and [] for a job with no dispatch id", async () => {
  db = await import("../dedup.js");
  attribute("a", "review", {});
  expect(await call({ jobId: id, stepId: "clone" })).not.toHaveProperty("modelCalls");
  const bare = log.appendLog({ issueId: "no-dispatch" });
  expect((await call({ jobId: bare })).modelCalls).toEqual([]);
});
