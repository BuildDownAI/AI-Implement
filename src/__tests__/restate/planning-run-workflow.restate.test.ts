// Real Restate coverage for the PlanningRun workflow (AII-1019). Every dependency is an in-process
// fake keyed by dispatch id; each scenario holds the workflow at a named step with `gate` and
// `waitForStep` from harness.ts, never a sleep. Three seam sets serve the scenarios: `slow` (long
// deadlines), `window` (a short confirm window) and `deadline` (short bootstrap and total deadlines).
//
// Run with `npm run test:restate`; excluded from `npm test`.
import { randomUUID } from "node:crypto";
import { createFakeOrchestratorTools, type FakeOrchestratorToolAnswer } from "./fake-orchestrator-tools.js";
import { renderPastLessons } from "../../pipeline/past-lessons.js";
import { serviceCaller } from "../../mcp-identity.js";
import { getDb } from "../../dedup.js";
import { appendLog, initLogTable } from "../../log.js";
import { toRecordedUsage } from "../../agent-usage.js";
import { orchestratorTools } from "../../restate/tools.js";
import { JobAccountingPageSchema } from "../../job-accounting.js";
import type { OwnedRunReportResult } from "../../restate/owned-run-lifecycle.js";
import type { RestateEnvironment } from "./harness.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DispatchAdmissionReleaseReason } from "../../dispatch-admission.js";
import type { OwnedRunStatus } from "../../restate/owned-run-wait.js";
import {
  createPlanningRunWorkflow,
  PLANNING_CONTEXT_LESSON_QUERIES_KEY,
  type PlanningFinishOutcome,
  type PlanningLaunchResult,
  type PlanningRunDependencies,
  type PlanningRunInput,
  type PlanningRunResult,
  type PlanningRunStatusResult,
} from "../../restate/planning-run-workflow.js";
import {
  VARIANTS, killInvocation, callService, callWorkflow, cancelInvocation, crashAfterFirstCall, eventually, gate, queryInvocations, startVariants, stopAll, waitForStep, type Gate,
} from "./harness.js";
import { registerOwnedRunContract, type OwnedRunAdapter, type OwnedRunFaults } from "./owned-run-contract.js";

const SLOW = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 120_000, totalMs: 240_000, stopMarginMs: 60_000, escapeWaitMs: 4_000, escapeTickMs: 100 };
const WINDOW = { ...SLOW, confirmWindowMs: 400 };
const DEADLINE = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 600, totalMs: 1_200, stopMarginMs: 500, escapeWaitMs: 4_000, escapeTickMs: 100 };

interface Scenario {
  planningContext?: Record<string, string>;
  launchResult: PlanningLaunchResult;
  /** What `findExistingRun` answers once a launch happened; `null` models a backend that never shows an id. */
  runId: string | null;
  launched: boolean;
  launchCalls: number;
  findCalls: number;
  readCalls: number;
  stopCalls: string[];
  finishCalls: PlanningFinishOutcome[];
  finishThrows: boolean;
  status: OwnedRunStatus;
  /** Parks the first status read or id lookup (the workflow's first tick). */
  tickGate?: Gate;
  tickGateReachedAt?: number;
  /** Parks every status read (not the id lookup of the `dispatch` step). */
  readGate?: Gate;
  /** Parks the launch call before it creates the run (`launched` stays false until it opens). */
  launchGate?: Gate;
  /** Parks the `reserve` function after it took the reservation. */
  reserveGate?: Gate;
  reserveTaken?: boolean;
  /** Parks the first `cleanup` call. */
  cleanupGate?: Gate;
  /** Parks the first `stop` call. */
  stopGate?: Gate;
  launchImpl?: (input: PlanningRunInput) => Promise<PlanningLaunchResult>;
  /** Every effect call in order, one string per attempt (the shape the contract suite reads). */
  calls: string[];
  faults: OwnedRunFaults;
  /** `findExistingRun` throws on every attempt once the launch happened (the launch step's own lookup runs before). */
  findThrows?: boolean;
}

const scenarios = new Map<string, Scenario>();
const releases: Array<{ dispatchId: string; reason: DispatchAdmissionReleaseReason }> = [];
const releasesOf = (dispatchId: string) => releases.filter((r) => r.dispatchId === dispatchId).map((r) => r.reason);

function scenarioOf(dispatchId: string): Scenario {
  const sc = scenarios.get(dispatchId);
  if (!sc) throw new Error(`no scenario for ${dispatchId}`);
  return sc;
}

async function holdAtTick(sc: Scenario): Promise<void> {
  if (!sc.tickGate || sc.tickGateReachedAt !== undefined) return;
  sc.tickGateReachedAt = Date.now();
  await sc.tickGate.wait();
}

function makeDeps(seams: typeof SLOW): PlanningRunDependencies {
  return {
    ...seams,
    async reserve(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.calls.push("reserve");
      if (sc.reserveGate) {
        sc.reserveTaken = true;
        await sc.reserveGate.wait();
      }
      return !sc.faults.refuseReservation;
    },
    async findExistingRun(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.findCalls++;
      await holdAtTick(sc);
      if (sc.findThrows && sc.launched) throw new Error("injected find failure");
      return sc.launched ? sc.runId : null;
    },
    async launch(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.launchCalls++;
      sc.calls.push("launch");
      if (sc.launchGate) await sc.launchGate.wait();
      sc.launched = true;
      return sc.launchImpl ? sc.launchImpl(input) : sc.launchResult;
    },
    async readStatus(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.readCalls++;
      sc.calls.push("status");
      await holdAtTick(sc);
      if (sc.readGate) await sc.readGate.wait();
      if (sc.faults.failStatusRead) throw new Error("injected status read failure");
      return sc.status;
    },
    async stop(input, jobId) {
      const sc = scenarioOf(input.dispatchId);
      sc.stopCalls.push(jobId);
      sc.calls.push("stop");
      if (sc.stopGate && sc.stopCalls.length === 1) await sc.stopGate.wait();
      return true;
    },
    async cleanup(input, jobId) {
      const sc = scenarioOf(input.dispatchId);
      sc.calls.push(`cleanup:${jobId}`);
      if (sc.cleanupGate) await sc.cleanupGate.wait();
      if (sc.faults.failCleanup) throw new Error("injected cleanup failure");
    },
    async onOutcome(dispatchId) {
      const sc = scenarioOf(dispatchId);
      sc.calls.push("outcome");
      if (sc.faults.failOutcome) throw new Error("injected outcome failure");
    },
    async finishJob(dispatchId, outcome) {
      const sc = scenarioOf(dispatchId);
      sc.finishCalls.push(outcome);
      if (sc.finishThrows) throw new Error("injected finishJob failure");
    },
    async release(dispatchId, reason) {
      scenarios.get(dispatchId)?.calls.push("release");
      releases.push({ dispatchId, reason });
    },
  };
}

/** Seed the accepted planning selection so the production usage writer must store real rows. */
function seedUsage(dispatchId: string, tokens = 12, cost = 1, items = [1, 2]) {
  const snapshotId = `snapshot-${dispatchId}`;
  const selection = { agent: "claude", provider: "anthropic", model: "claude-model", accountProfileId: "planning-profile", invocationTimeoutMs: 60_000 };
  const profile = { id: "planning-profile", identity: "account", revision: 1, agent: "claude", provider: "anthropic", authMode: "anthropic-api-key" };
  getDb().prepare(`INSERT OR IGNORE INTO run_agent_config_snapshots
    (snapshot_id, dispatch_id, project_key, resolved_config_json, source_map_json, config_revision_ids_json, created_at)
    VALUES (?, ?, 'ENG', ?, ?, ?, 1)`).run(snapshotId, dispatchId,
      JSON.stringify({ stages: { planning: selection, implementation: selection, review: selection }, profiles: { planning: profile, implementation: profile, review: profile } }),
      JSON.stringify(Object.fromEntries(["planning", "implementation", "review"].map((stage) => [stage, Object.fromEntries(Object.keys(selection).map((field) => [field, "project"]))]))),
      JSON.stringify({ orchestratorDefault: { configRevisionId: "r1", revision: 1 }, project: { configRevisionId: "r2", revision: 1 } }));
  return toRecordedUsage({ invocations: items.map((item) => ({ attribution: {
    version: 1, invocationId: `${dispatchId}-inv-${item}`, snapshotId, stage: "planning",
    agent: selection.agent, provider: selection.provider, model: selection.model,
    profileId: profile.id, authMode: profile.authMode, limit: null, outcome: "success",
    usage: { availability: "complete", tokensIn: tokens, tokensOut: 2, costUsd: cost, costStatus: "reported" },
  } })) });
}

const storedRows = (dispatchId: string) => getDb().prepare(
  "SELECT * FROM model_invocation_attribution WHERE dispatch_id = ? ORDER BY invocation_id",
).all(dispatchId);

describe("PlanningRun durable workflow", () => {
  let slow: Map<string, RestateEnvironment>;
  let window: Map<string, RestateEnvironment>;
  let deadline: Map<string, RestateEnvironment>;
  let lessons: Map<string, RestateEnvironment>;
  let lessonsTimeout: Map<string, RestateEnvironment>;
  const tools = createFakeOrchestratorTools();
  const timeoutTools = createFakeOrchestratorTools();
  let counter = 0;

  beforeAll(async () => {
    getDb();
    initLogTable();
    [slow, window, deadline, lessons, lessonsTimeout] = await Promise.all([
      startVariants([createPlanningRunWorkflow(makeDeps(SLOW)), orchestratorTools]),
      startVariants([createPlanningRunWorkflow(makeDeps(WINDOW))]),
      startVariants([createPlanningRunWorkflow(makeDeps(DEADLINE))]),
      startVariants([createPlanningRunWorkflow({ ...makeDeps(SLOW), lessonsTimeoutMs: 60 * 60 * 1000 }), tools.service]),
      startVariants([createPlanningRunWorkflow({ ...makeDeps(SLOW), lessonsTimeoutMs: 100 }), timeoutTools.service]),
    ]);
  }, 180_000);

  afterAll(async () => {
    await Promise.all([stopAll(slow), stopAll(window), stopAll(deadline), stopAll(lessons), stopAll(lessonsTimeout)]);
  });

  const labels = VARIANTS.map(([label]) => label);

  function baseUrl(envs: Map<string, RestateEnvironment>, label: string): string {
    const env = envs.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env.baseUrl();
  }

  /** Registers a scenario and starts `PlanningRun.run`; `done` settles with the run's result. */
  function begin(envs: Map<string, RestateEnvironment>, label: string, overrides: Partial<Scenario> = {}, dispatchId = `planning-${label}-${counter++}`) {
    const sc: Scenario = {
      launchResult: { outcome: "accepted", jobId: `job-${dispatchId}` },
      runId: `job-${dispatchId}`,
      launched: false, launchCalls: 0, findCalls: 0, readCalls: 0, stopCalls: [], finishCalls: [], finishThrows: false,
      status: "unknown", calls: [], faults: {},
      ...overrides,
    };
    scenarios.set(dispatchId, sc);
    const url = baseUrl(envs, label);
    const input: PlanningRunInput = {
      dispatchId, teamKey: "ENG", issueId: `issue-${dispatchId}`, issueIdentifier: "ENG-1", planningContext: sc.planningContext ?? {}, backend: "github-actions",
    };
    const done = callWorkflow<PlanningRunResult>(url, "PlanningRun", dispatchId, "run", input);
    // A scenario that expects `run` to fail reads `done` itself; keep the early rejection from being unhandled.
    done.catch(() => undefined);
    const read = () => callWorkflow<PlanningRunStatusResult>(url, "PlanningRun", dispatchId, "status");
    const report = (usage?: ReturnType<typeof seedUsage>) => callWorkflow<OwnedRunReportResult>(url, "PlanningRun", dispatchId, "report", usage ? { usage } : undefined);
    return { dispatchId, sc, done, read, report };
  }

  const lessonAnswer = { content: [], structuredContent: { results: [
    { type: "Learning", title: "ENG-2 build-down learnings", iri: "kg:lesson:2", snippet: "Reuse existing code." },
  ] } };
  const guidance = "A past lesson is context. Use it to find risks and code that already exists. Do not add an acceptance criterion only because of a past lesson. In your plan, name each past lesson that you used.";

  it.each(labels)("searches as the service caller and launches with guarded planning lessons (%s)", async (label) => {
    tools.reset();
    tools.setAnswer(lessonAnswer);
    let launched: PlanningRunInput | undefined;
    const w = begin(lessons, label, { planningContext: { issueTitle: "Plan title", other: "preserved" }, status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; } });
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(tools.calls).toEqual([{ caller: serviceCaller(), args: { query: "build-down learnings Plan title", limit: 30 } }]);
    expect(launched?.planningContext).toEqual({ issueTitle: "Plan title", other: "preserved",
      pastLessons: renderPastLessons([lessonAnswer], { issueIdentifier: "ENG-1" }) + "\n\n" + guidance });
  });

  it.each(labels)("keeps old inputs without a title free of search calls (%s)", async (label) => {
    tools.reset();
    const w = begin(lessons, label, { status: "ended" });
    await w.done;
    expect(tools.callCount()).toBe(0);
    expect(w.sc.launchCalls).toBe(1);
  });

  /** One answer carrying one Learning row; the title does not start with the issue identifier. */
  const answerWith = (identifier: string, snippet: string): FakeOrchestratorToolAnswer => ({
    content: [],
    structuredContent: { results: [
      { type: "Learning", title: `${identifier} build-down learnings`, iri: `kg:lesson:${identifier}`, snippet },
    ] },
  });

  it.each(labels)("searches once per lesson query without a title and launches with one combined block (%s)", async (label) => {
    tools.reset();
    const first = answerWith("ENG-2", "Reuse existing code.");
    const second = answerWith("ENG-3", "Check the journal.");
    tools.queueAnswers([first, second]);
    const queries = ["runs search knowledge graph", "planning-run-workflow"];
    let launched: PlanningRunInput | undefined;
    const w = begin(lessons, label, {
      planningContext: { other: "preserved", [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: JSON.stringify(queries) },
      status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; },
    });
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(tools.calls).toEqual([
      { caller: serviceCaller(), args: { query: queries[0], limit: 30 } },
      { caller: serviceCaller(), args: { query: queries[1], limit: 30 } },
    ]);
    expect(launched?.planningContext).toEqual({
      other: "preserved",
      [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: JSON.stringify(queries),
      pastLessons: renderPastLessons([first, second], { issueIdentifier: "ENG-1" }) + "\n\n" + guidance,
    });
    expect(launched?.planningContext.pastLessons).toContain("Reuse existing code.");
    expect(launched?.planningContext.pastLessons).toContain("Check the journal.");
  });

  it.each(labels)("makes no search for an empty lesson query list and does not fall back to the title (%s)", async (label) => {
    tools.reset();
    let launched: PlanningRunInput | undefined;
    const w = begin(lessons, label, {
      planningContext: { issueTitle: "Plan title", [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: "[]" },
      status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; },
    });
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(tools.callCount()).toBe(0);
    expect(launched?.planningContext).toEqual({ issueTitle: "Plan title", [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: "[]" });
  });

  it.each(labels)("continues past an error answer and renders the rows of the other queries (%s)", async (label) => {
    tools.reset();
    const first = answerWith("ENG-2", "First query row.");
    const failed = { ...answerWith("ENG-3", "Never rendered."), isError: true };
    const third = answerWith("ENG-4", "Third query row.");
    tools.queueAnswers([first, failed, third]);
    const queries = ["first query", "second query", "third query"];
    let launched: PlanningRunInput | undefined;
    const w = begin(lessons, label, {
      planningContext: { [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: JSON.stringify(queries) },
      status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; },
    });
    expect(await w.done).toEqual({ reason: "finalized" });
    // The other calls still run, in order, after the error answer.
    expect(tools.calls.map((call) => call.args)).toEqual(queries.map((query) => ({ query, limit: 30 })));
    expect(launched?.planningContext.pastLessons).toContain("First query row.");
    expect(launched?.planningContext.pastLessons).toContain("Third query row.");
    expect(launched?.planningContext.pastLessons).not.toContain("Never rendered.");
  });

  it.each(labels)("continues after a killed query and renders the rows of the other queries (%s)", async (label) => {
    tools.reset();
    const first = answerWith("ENG-2", "First query row.");
    const second = answerWith("ENG-3", "Second query row.");
    const third = answerWith("ENG-4", "Third query row.");
    tools.queueAnswers([first, second, third]);
    const queries = ["first query", "second query", "third query"];
    const held = tools.holdNextCall();
    let launched: PlanningRunInput | undefined;
    const w = begin(lessons, label, {
      planningContext: { [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: JSON.stringify(queries) },
      status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; },
    });
    try {
      await held.reached();
      const env = lessons.get(label)!;
      const rows = await eventually(() => queryInvocations(env.adminAPIBaseUrl(),
        "target_service_name = 'orchestratorTools' AND target_handler_name = 'kg_hybrid_search' AND status != 'completed'"),
        (found) => found.length === 1, { label: "held search invocation" });
      await killInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
      expect(await w.done).toEqual({ reason: "finalized" });
      // The killed call took its own queued answer; the two after it ran and rendered.
      expect(tools.calls.map((call) => call.args)).toEqual(queries.map((query) => ({ query, limit: 30 })));
      expect(launched?.planningContext.pastLessons).toContain("Second query row.");
      expect(launched?.planningContext.pastLessons).toContain("Third query row.");
      expect(launched?.planningContext.pastLessons).not.toContain("First query row.");
    } finally { held.release(); }
  });

  it.each(["not json", JSON.stringify(["ok", 5]), JSON.stringify({ query: "x" })])(
    "falls back to the single title search for an unusable lessonQueries value (%s)", async (value) => {
      tools.reset();
      tools.setAnswer(lessonAnswer);
      let launched: PlanningRunInput | undefined;
      const w = begin(lessons, labels[0], {
        planningContext: { issueTitle: "Plan title", [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: value },
        status: "ended",
        launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; },
      });
      expect(await w.done).toEqual({ reason: "finalized" });
      expect(tools.calls).toEqual([
        { caller: serviceCaller(), args: { query: "build-down learnings Plan title", limit: 30 } },
      ]);
      expect(launched?.planningContext.pastLessons).toContain("Reuse existing code.");
    });

  it.each(labels)("cancellation during a short-query search releases the reservation without launching (%s)", async (label) => {
    tools.reset();
    tools.queueAnswers([answerWith("ENG-2", "First query row."), answerWith("ENG-3", "Second query row.")]);
    const held = tools.holdNextCall();
    const w = begin(lessons, label, { planningContext: { [PLANNING_CONTEXT_LESSON_QUERIES_KEY]: JSON.stringify(["first query", "second query"]) } });
    try {
      await held.reached();
      await cancelRun(lessons, label, w.dispatchId);
      await w.done.catch(() => undefined);
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length === 1, { label: "cancelled reservation release" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.launchCalls).toBe(0);
    } finally { held.release(); }
  });

  it.each(["error", "killed", "timeout"] as const)("launches without lessons after a %s search", async (kind) => {
    const fake = kind === "timeout" ? timeoutTools : tools;
    const envs = kind === "timeout" ? lessonsTimeout : lessons;
    const label = labels[0];
    fake.reset();
    fake.setAnswer({ ...lessonAnswer, ...(kind === "error" ? { isError: true } : {}) });
    const held = kind !== "error" ? fake.holdNextCall() : undefined;
    let launched: PlanningRunInput | undefined;
    const w = begin(envs, label, { planningContext: { issueTitle: "Plan title" }, status: "ended",
      launchImpl: async (input) => { launched = input; return { outcome: "accepted", jobId: "lesson-job" }; } });
    try {
      if (held) await held.reached();
      if (kind === "killed") {
        const env = envs.get(label)!;
        const rows = await eventually(() => queryInvocations(env.adminAPIBaseUrl(),
          "target_service_name = 'orchestratorTools' AND target_handler_name = 'kg_hybrid_search' AND status != 'completed'"),
          (rows) => rows.length === 1, { label: "held search invocation" });
        await killInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
      }
      expect(await w.done).toEqual({ reason: "finalized" });
      expect(w.sc.launchCalls).toBe(1);
      expect(launched?.planningContext).toEqual({ issueTitle: "Plan title" });
    } finally { held?.release(); }
  });

  it.each(labels)("cancellation during search releases the reservation without launching (%s)", async (label) => {
    tools.reset();
    const held = tools.holdNextCall();
    const w = begin(lessons, label, { planningContext: { issueTitle: "Plan title" } });
    try {
      await held.reached();
      await cancelRun(lessons, label, w.dispatchId);
      await w.done.catch(() => undefined);
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length === 1, { label: "cancelled reservation release" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.launchCalls).toBe(0);
    } finally { held.release(); }
  });

  it.each(labels)("stores each invocation once and serves its job accounting (%s)", async (label) => {
    const w = begin(slow, label, {}, randomUUID());
    await waitForStep(w.read, "wait");
    const id = appendLog({ dispatchId: w.dispatchId, issueId: "usage-issue", phase: "planning" });
    const usage = seedUsage(w.dispatchId);
    w.sc.status = "ended";
    expect(await w.report(usage)).toMatchObject({ status: "accepted" });
    const first = storedRows(w.dispatchId);
    expect(first).toHaveLength(2);
    expect(await w.report(usage)).toMatchObject({ status: "duplicate" });
    expect(storedRows(w.dispatchId)).toEqual(first);
    w.sc.status = "ended";
    await w.done;
    getDb().prepare("UPDATE dispatch_log SET status = 'completed', conclusion = 'success', completed_at = ? WHERE id = ?").run(Date.now(), id);
    const result = await callService<{ content: Array<{ text: string }> }>(
      baseUrl(slow, label), "orchestratorTools", "list_job_accounting",
      { caller: { kind: "service", email: null, role: "user" }, args: { includeUnsettled: true } },
    );
    const page = JobAccountingPageSchema.parse(JSON.parse(result.content[0].text));
    const job = page.records.find((r) => r.dispatchId === w.dispatchId);
    expect(job).toBeDefined();
    expect(job?.invocations).toHaveLength(2);
  });

  it.each(labels)("recordInvocation stores each sent call once and never marks the list complete (%s)", async (label) => {
    const w = begin(slow, label, {}, randomUUID());
    await waitForStep(w.read, "wait");
    const record = seedUsage(w.dispatchId, 12, 1, [1]).records[0];
    const send = () => callWorkflow(baseUrl(slow, label), "PlanningRun", w.dispatchId, "recordInvocation", record);
    await send();
    await eventually(() => storedRows(w.dispatchId), (rows) => rows.length === 1, { label: "the first invocation row" });
    await send();
    expect(storedRows(w.dispatchId)).toHaveLength(1);
    const report = getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?")
      .get(w.dispatchId) as { invocations_complete: number } | undefined;
    expect(report?.invocations_complete ?? 0).toBe(0);
    w.sc.status = "ended";
    await w.done;
  }, 60_000);

  it.each(labels)("accepts an empty HTTP report body (%s)", async (label) => {
    const w = begin(slow, label);
    await waitForStep(w.read, "wait");
    const response = await fetch(`${baseUrl(slow, label)}/PlanningRun/${w.dispatchId}/report`, { method: "POST" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ status: "accepted" });
    w.sc.status = "ended";
    await w.done;
  });

  /** Waits for the first tick to be parked, then until the wall clock is past `afterMs` from it. */
  async function pastDeadlineAtTick(sc: Scenario, afterMs: number, label: string): Promise<void> {
    await sc.tickGate!.reached();
    const at = sc.tickGateReachedAt! + afterMs;
    await eventually(() => Date.now(), (now) => now > at, { label: `wall clock past ${label}` });
  }

  it.each(labels)("two workflows with different keys each release only their own dispatch id (%s)", async (label) => {
    const a = begin(slow, label);
    const b = begin(slow, label);
    await Promise.all([waitForStep(a.read, "wait"), waitForStep(b.read, "wait")]);

    a.sc.status = "ended";
    await a.done;
    expect(releasesOf(a.dispatchId)).toEqual(["finalized"]);
    expect(releasesOf(b.dispatchId)).toEqual([]);

    b.sc.status = "ended";
    await b.done;
    expect(releasesOf(b.dispatchId)).toEqual(["finalized"]);
    expect(releasesOf(a.dispatchId)).toEqual(["finalized"]);
  }, 60_000);

  it.each(labels)("report while the run is started does not release; the first ended read does (%s)", async (label) => {
    const w = begin(slow, label, { status: "started" });
    await waitForStep(w.read, "wait");
    await w.report();
    await waitForStep(w.read, "confirm");
    expect(releasesOf(w.dispatchId)).toEqual([]);
    expect(w.sc.finishCalls).toEqual([]);

    w.sc.status = "ended";
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    // The callback closed the job row, so the workflow does not.
    expect(w.sc.finishCalls).toEqual([]);
  }, 60_000);

  it.each(labels)("ended with no report finishes the job and releases one time each (%s)", async (label) => {
    const w = begin(slow, label);
    await waitForStep(w.read, "wait");
    w.sc.status = "ended";
    await w.done;
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
  }, 60_000);

  it.each(labels)("a confirm window that ends with the run still started releases only after a later ended (%s)", async (label) => {
    const w = begin(window, label, { status: "started" });
    await waitForStep(w.read, "wait");
    await w.report();
    await waitForStep(w.read, "confirm");
    // The window ends and the workflow returns to `wait`; the step name proves the window closed.
    await waitForStep(w.read, "wait");
    expect(releasesOf(w.dispatchId)).toEqual([]);

    w.sc.status = "ended";
    await w.done;
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(w.sc.finishCalls).toEqual([]);
  }, 60_000);

  it.each(labels)("a rejected launch releases with launch_rejected and never waits (%s)", async (label) => {
    const w = begin(slow, label, { launchResult: { outcome: "rejected" } });
    expect(await w.done).toEqual({ reason: "launch_rejected" });
    expect(releasesOf(w.dispatchId)).toEqual(["launch_rejected"]);
    expect(w.sc.readCalls).toBe(0);
    expect(w.sc.finishCalls).toEqual([]);
    expect((await w.read()).step).toBe("released");
  }, 60_000);

  it.each(labels)("a crash after launch returns does not launch twice: findExistingRun finds the first (%s)", async (label) => {
    const w = begin(slow, label, {
      launchImpl: crashAfterFirstCall(async (input) => scenarioOf(input.dispatchId).launchResult),
    });
    const status = await waitForStep(w.read, "wait");
    expect(status.jobId).toBe(`job-${w.dispatchId}`);
    expect(w.sc.launchCalls).toBe(1);

    w.sc.status = "ended";
    await w.done;
    expect(w.sc.launchCalls).toBe(1);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
  }, 60_000);

  it.each(labels)("total_timeout with a known job id stops the run and releases within the stop margin (%s)", async (label) => {
    const w = begin(deadline, label, { status: "started", tickGate: gate("first tick") });
    await pastDeadlineAtTick(w.sc, DEADLINE.totalMs, "the total deadline");
    w.sc.tickGate!.release();

    expect(await w.done).toEqual({ reason: "deadline_exceeded" });
    expect(w.sc.stopCalls).toEqual([`job-${w.dispatchId}`]);
    expect(w.sc.finishCalls).toEqual([{ kind: "deadline" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["deadline_exceeded"]);
  }, 60_000);

  it.each(labels)("bootstrap_timeout with no started evidence releases with deadline_exceeded (%s)", async (label) => {
    // The backend never shows an id, so each tick looks for one; the first lookup is held past the bootstrap deadline.
    const w = begin(deadline, label, { launchResult: { outcome: "unknown" }, runId: null, tickGate: gate("first lookup") });
    await pastDeadlineAtTick(w.sc, DEADLINE.bootstrapMs, "the bootstrap deadline");
    w.sc.tickGate!.release();

    expect(await w.done).toEqual({ reason: "deadline_exceeded" });
    expect(w.sc.stopCalls).toEqual([]);
    expect(w.sc.finishCalls).toEqual([{ kind: "deadline" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["deadline_exceeded"]);
  }, 60_000);

  it.each(labels)("a find that fails on each attempt counts as not found and the wait reaches its deadline (%s)", async (label) => {
    const w = begin(deadline, label, { launchResult: { outcome: "unknown" }, runId: null, findThrows: true });
    expect(await w.done).toEqual({ reason: "deadline_exceeded" });
    expect(w.sc.stopCalls).toEqual([]);
    expect(w.sc.finishCalls).toEqual([{ kind: "deadline" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["deadline_exceeded"]);
    // No run id was ever known, so there is nothing to clean up; the outcome still runs once.
    expect(w.sc.calls.filter((c) => c.startsWith("cleanup"))).toEqual([]);
    expect(w.sc.calls.filter((c) => c === "outcome")).toHaveLength(1);
  }, 60_000);

  it.each(labels)("an invocation cancel after a launch stops the run, closes the row, and releases (%s)", async (label) => {
    const w = begin(slow, label, { status: "started" });
    await waitForStep(w.read, "wait");
    const env = slow.get(label)!;
    const rows = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${w.dispatchId}' AND target_handler_name = 'run'`),
      (found) => found.length === 1,
      { label: "the run invocation" },
    );
    await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    await w.done.catch(() => undefined);
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
    expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
    expect(w.sc.stopCalls).toEqual([`job-${w.dispatchId}`]);
    expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
    expect(w.sc.calls.filter((c) => c === "outcome")).toHaveLength(1);
    expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
  }, 60_000);

  // The cancel reaches the workflow while a status read is in flight: the read stays parked on a gate
  // until the release is seen. A bounded read that swallowed the cancellation (a TerminalError 409)
  // would answer `unknown`, and the workflow would wait on and never release.
  it.each(labels)("an invocation cancel during a status read still stops the run, closes the row, and releases (%s)", async (label) => {
    const w = begin(slow, label, { status: "started", readGate: gate("status read") });
    try {
      await w.sc.readGate!.reached();
      const env = slow.get(label)!;
      const rows = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${w.dispatchId}' AND target_handler_name = 'run'`),
        (found) => found.length === 1,
        { label: "the run invocation" },
      );
      await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.stopCalls).toEqual([`job-${w.dispatchId}`]);
      expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
      expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
    } finally {
      w.sc.readGate!.release();
    }
  }, 60_000);

  /** Cancels the `run` invocation of a dispatch id. */
  async function cancelRun(envs: Map<string, RestateEnvironment>, label: string, dispatchId: string): Promise<void> {
    const env = envs.get(label)!;
    const rows = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${dispatchId}' AND target_handler_name = 'run'`),
      (found) => found.length === 1,
      { label: "the run invocation" },
    );
    await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
  }

  // A second cancel while `cleanup` runs in the escape path ends the escape with an exception; the release still runs once.
  it.each(labels)("a second cancel during cleanup in the escape path still releases one time (%s)", async (label) => {
    const w = begin(slow, label, { status: "started", cleanupGate: gate("cleanup") });
    try {
      await waitForStep(w.read, "wait");
      await cancelRun(slow, label, w.dispatchId);
      await w.sc.cleanupGate!.reached();
      await cancelRun(slow, label, w.dispatchId);
    } finally {
      w.sc.cleanupGate!.release();
    }
    await w.done.catch(() => undefined);
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the second cancel" });
    expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
    expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
  }, 60_000);

  // A cancel while `cleanup` runs on the normal path: the run ended, so the escape does not stop it, and the outcome runs once.
  it.each(labels)("a cancel during cleanup on the normal path runs the outcome once, does not stop, and releases (%s)", async (label) => {
    const w = begin(slow, label, { status: "ended", cleanupGate: gate("cleanup") });
    try {
      await w.sc.cleanupGate!.reached();
      await cancelRun(slow, label, w.dispatchId);
    } finally {
      w.sc.cleanupGate!.release();
    }
    await w.done.catch(() => undefined);
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(w.sc.stopCalls).toEqual([]);
    expect(w.sc.calls.filter((c) => c.startsWith("cleanup"))).toHaveLength(1);
    expect(w.sc.calls.filter((c) => c === "outcome")).toHaveLength(1);
    expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
  }, 60_000);

  // A cancel while the deadline `stop` runs: the stop does not count as tried, so the escape stops the run again.
  it.each(labels)("a cancel during the deadline stop tries the stop again in the escape path and releases (%s)", async (label) => {
    const w = begin(deadline, label, { status: "started", tickGate: gate("first tick"), stopGate: gate("stop") });
    try {
      await pastDeadlineAtTick(w.sc, DEADLINE.totalMs, "the total deadline");
      w.sc.tickGate!.release();
      await w.sc.stopGate!.reached();
      await cancelRun(deadline, label, w.dispatchId);
    } finally {
      w.sc.stopGate!.release();
    }
    await w.done.catch(() => undefined);
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
    expect(releasesOf(w.dispatchId)).toEqual(["deadline_exceeded"]);
    expect(w.sc.stopCalls).toEqual([`job-${w.dispatchId}`, `job-${w.dispatchId}`]);
    expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
  }, 60_000);

  // The cancel reaches the workflow while the launch call is in flight; the call completes after the
  // cancel. The escape path must keep looking and stop the run it then finds.
  it.each(labels)("an invocation cancel during the launch call stops the run that appears later (%s)", async (label) => {
    const w = begin(slow, label, { launchGate: gate("launch call") });
    try {
      await w.sc.launchGate!.reached();
      await cancelRun(slow, label, w.dispatchId);
      // The dispatch step's own lookup is one call; the escape path's first lookup is the second.
      await eventually(() => w.sc.findCalls, (n) => n >= 2, { label: "the first lookup of the escape path" });
      expect(w.sc.stopCalls).toEqual([]);
      w.sc.launchGate!.release();
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.stopCalls).toEqual([`job-${w.dispatchId}`]);
      expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
      expect(w.sc.calls[w.sc.calls.length - 1]).toBe("release");
    } finally {
      w.sc.launchGate!.release();
    }
  }, 60_000);

  it.each(labels)("an invocation cancel during a launch that never creates a run ends the escape after the fixed time (%s)", async (label) => {
    const w = begin(slow, label, { launchGate: gate("launch call"), runId: null });
    try {
      await w.sc.launchGate!.reached();
      await cancelRun(slow, label, w.dispatchId);
      await eventually(() => w.sc.findCalls, (n) => n >= 2, { label: "the first lookup of the escape path" });
      w.sc.launchGate!.release();
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the escape time" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.stopCalls).toEqual([]);
      expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
      // The escape looked more than one time before it gave up.
      expect(w.sc.findCalls).toBeGreaterThan(2);
    } finally {
      w.sc.launchGate!.release();
    }
  }, 60_000);

  // The cancel arrives after the reserve function took the reservation and before its result is journaled.
  it.each(labels)("an invocation cancel during the reserve step releases the reservation of the dispatch id (%s)", async (label) => {
    const w = begin(slow, label, { reserveGate: gate("reserve") });
    try {
      await w.sc.reserveGate!.reached();
      expect(w.sc.reserveTaken).toBe(true);
      await cancelRun(slow, label, w.dispatchId);
      await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the cancel" });
      expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
      expect(w.sc.launchCalls).toBe(0);
    } finally {
      w.sc.reserveGate!.release();
    }
  }, 60_000);

  it.each(labels)("a throw in finishJob still ends with one release (%s)", async (label) => {
    const w = begin(slow, label, { finishThrows: true });
    await waitForStep(w.read, "wait");
    w.sc.status = "ended";
    await expect(w.done).rejects.toThrow();
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the finishJob failure" });
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect((await w.read()).step).toBe("released");
  }, 60_000);

  // The contract suite (ADR 036). `PlanningRun` takes the reservation in its first step, so the `reserve` dep records the call.
  const contractAdapter: OwnedRunAdapter = {
    name: "PlanningRun",
    start(_baseUrl, key, { faults, totalMs }) {
      const label = labels.find((l) => key.startsWith(`contract-${l}-`));
      if (!label) throw new Error(`no variant in key ${key}`);
      const runId = `job-${key}`;
      const launch = async () => ({ outcome: "accepted", jobId: runId }) as PlanningLaunchResult;
      const sc: Scenario = {
        launchResult: { outcome: "accepted", jobId: runId }, runId, launched: false, launchCalls: 0, findCalls: 0, readCalls: 0,
        stopCalls: [], finishCalls: [], finishThrows: false, status: "started", calls: [], faults,
        launchImpl: faults.crashAfterLaunch ? crashAfterFirstCall(launch) : launch,
      };
      scenarios.set(key, sc);
      seedUsage(key, 12, 1, [1]);
      // A short total deadline needs the seam set built for it; the others hold the run until `finish`.
      const envs = totalMs <= 5_000 ? deadline : slow;
      const input: PlanningRunInput = { dispatchId: key, teamKey: "ENG", issueId: `issue-${key}`, issueIdentifier: "ENG-1", planningContext: {}, backend: "github-actions" };
      const done = callWorkflow(baseUrl(envs, label), "PlanningRun", key, "run", input);
      done.catch(() => undefined);
      return {
        runId,
        done,
        report: async (value) => {
          const { usage, items } = value as { usage: { tokens: number; cost: number }; items: number[] };
          sc.status = "ended";
          // Map generic contract values deterministically into the production usage shape.
          return callWorkflow<OwnedRunReportResult>(baseUrl(envs, label), "PlanningRun", key, "report",
            { usage: seedUsage(key, usage.tokens, usage.cost, [items.reduce((sum, item) => sum + item, 0)]) });
        },
        acceptedCount: () => storedRows(key).length,
        read: async () => {
          const status = await callWorkflow<PlanningRunStatusResult>(baseUrl(envs, label), "PlanningRun", key, "status");
          return { step: status.step === "wait" ? "waiting" : status.step };
        },
        finish: async () => {
          sc.status = "ended";
          await callWorkflow(baseUrl(envs, label), "PlanningRun", key, "report");
        },
      };
    },
    calls: (key) => [...scenarioOf(key).calls],
  };

  registerOwnedRunContract(contractAdapter, (label) => {
    const env = slow.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env;
  });
});
