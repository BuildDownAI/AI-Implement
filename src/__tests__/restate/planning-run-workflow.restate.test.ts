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
import * as http2 from "node:http2";
import * as restate from "@restatedev/restate-sdk";
import { createEndpointHandler } from "@restatedev/restate-sdk/node";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { registerRunnerDeployment, removeDeployment } from "../../restate/admin-api.js";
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
  VARIANTS, attachWorkflow, killInvocation, callService, callWorkflow, cancelInvocation, crashAfterFirstCall, eventually, gate, journalEntries, journaledRunResult, queryInvocations, replaceEndpoint, startRetryEnabled, startVariants, stopAll, waitForStep, type Gate,
} from "./harness.js";
import { createLegacyPlanningRunWorkflow } from "./fixtures/legacy-planning-run.js";
import { registerOwnedRunContract, type OwnedRunAdapter, type OwnedRunFaults } from "./owned-run-contract.js";
import {
  registerServedRunnerContract,
  type ServedRunnerAdapter,
  type ServedRunnerCredentialHandoff,
  type ServedRunnerHandle,
} from "./served-runner-contract.js";

// A usage write that throws for the dispatch ids in the set, to prove the plan survives a failed `report` step.
const usageFaults = vi.hoisted(() => ({ failing: new Set<string>() }));
vi.mock("../../agent-usage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agent-usage.js")>();
  return {
    ...actual,
    recordUsage: (dispatchId: string, usage: Parameters<typeof actual.recordUsage>[1]) => {
      if (usageFaults.failing.has(dispatchId) && usage.listWhole) throw new Error("injected usage failure");
      return actual.recordUsage(dispatchId, usage);
    },
  };
});

const SLOW = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 120_000, totalMs: 240_000, stopMarginMs: 60_000, escapeWaitMs: 4_000, escapeTickMs: 100 };
const WINDOW = { ...SLOW, confirmWindowMs: 400 };
const DEADLINE = { tickMs: 50, confirmTickMs: 50, confirmWindowMs: 60_000, bootstrapMs: 600, totalMs: 1_200, stopMarginMs: 500, escapeWaitMs: 4_000, escapeTickMs: 100 };
// A served run's intake retries for 15 minutes in production; the short bound lets an intake that never works end the run.
const SERVE = { ...SLOW, intakeMaxRetryDurationMs: 1_500 };
// Scenario 1's long variant must outlive the bootstrap deadline within a test, so its bootstrap is
// short while the total deadline stays far beyond it; the adapter derives its threshold from this.
const SERVE_NORMAL = { ...SERVE, bootstrapMs: 2_000, totalMs: 240_000 };
const SERVE_DEADLINE = { ...DEADLINE, bootstrapMs: 5_000, totalMs: 5_000, stopMarginMs: 60_000, intakeMaxRetryDurationMs: 1_500 };
const SECRET_TOKEN = "ghs_secretlaunchtoken0123456789";

type Seams = typeof SLOW & { intakeMaxRetryDurationMs?: number };

interface Scenario {
  planningContext?: Record<string, string>;
  backend?: PlanningRunInput["backend"];
  /** The URI the runner registration reads; absent means the runner has no address yet. */
  runnerUri?: string;
  adminUrl?: string;
  registrationRejected?: boolean;
  deploymentId?: string;
  deploymentRemoved?: boolean;
  /** Parks the `runner-started` step after the runner registered. */
  startedGate?: Gate;
  startedGateReachedAt?: number;
  /** The intake throws on every attempt. */
  resultIntakeThrows?: boolean;
  /** The intake throws this many times, then works. */
  intakeFailures?: number;
  /** Parks the intake until the test releases it. */
  intakeGate?: Gate;
  /** The same result body is intaken once: a replay after a restart calls the dep again with it. */
  intakeOnce?: boolean;
  intakeKeys?: Set<string>;
  /** How many plans the intake accepted. */
  plansPosted?: number;
  /** The bodies the intake was given, in order. */
  acceptedBodies?: Array<{ phase: string; outcome: string; comments?: Array<{ body: string }> }>;
  /** A stop ends the run, as a destroyed machine does. */
  endOnStop?: boolean;
  /** The same effects with the tokens the served-runner contract reads. */
  contractLog: string[];
  /** Scenario 10's non-journaled launch → runner credential handoff. */
  credentials?: ServedRunnerCredentialHandoff;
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

function makeDeps(seams: Seams): PlanningRunDependencies {
  return {
    ...seams,
    async acceptRunnerResult(input, body) {
      const sc = scenarioOf(input.dispatchId);
      if (sc.intakeGate) await sc.intakeGate.wait();
      // A replay after a restart calls this dep again with the same journaled result; the real intake
      // is idempotent per run, so a scenario that crosses a restart counts the body once.
      if (sc.intakeOnce) {
        const key = JSON.stringify(body);
        const seen = (sc.intakeKeys ??= new Set<string>());
        if (seen.has(key)) return;
        seen.add(key);
      }
      sc.calls.push("accept-result");
      sc.contractLog.push("accept-result");
      (sc.acceptedBodies ??= []).push(body as { phase: string; outcome: string; comments?: Array<{ body: string }> });
      expect(body).toMatchObject({ phase: "planning", outcome: expect.stringMatching(/^(success|failure)$/) });
      if (sc.resultIntakeThrows) throw new Error("runner result intake rejected: mapping_not_found");
      if ((sc.intakeFailures ?? 0) > 0) {
        sc.intakeFailures = (sc.intakeFailures ?? 0) - 1;
        throw new Error("runner result intake failed once");
      }
      sc.plansPosted = (sc.plansPosted ?? 0) + 1;
    },
    runnerRegistration: (input) => {
      if (input.backend === "github-actions") throw new Error("a GitHub Actions run registered a runner");
      const sc = scenarioOf(input.dispatchId);
      return {
        readUri: () => sc.runnerUri ?? null,
        readContainerState: () => sc.status,
        register: async (uri, name) => {
          sc.contractLog.push("register");
          if (sc.registrationRejected) return { ok: false, reason: "rejected", status: 400 };
          const result = await registerRunnerDeployment(uri, name, { adminBaseUrl: sc.adminUrl });
          if (result.ok) sc.deploymentId = result.deploymentId;
          return result;
        },
      };
    },
    markStarted: async (input) => {
      const sc = scenarioOf(input.dispatchId);
      sc.contractLog.push("mark-started");
      if (!sc.startedGate) return;
      sc.startedGateReachedAt = Date.now();
      await sc.startedGate.wait();
    },
    removeRunnerDeployment: async (id) => {
      const sc = [...scenarios.values()].find((candidate) => candidate.deploymentId === id);
      if (!sc) throw new Error("missing registered runner");
      sc.contractLog.push("remove-deployment");
      await removeDeployment(id, { adminBaseUrl: sc.adminUrl });
      sc.deploymentRemoved = true;
    },
    async reserve(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.calls.push("reserve");
      sc.contractLog.push("reserve");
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
      sc.contractLog.push("launch");
      // The launch holds the sentinel out of band and hands it to the runner; it returns ids only,
      // so the value reaches neither the step result nor the journal.
      if (sc.credentials) {
        expect(sc.credentials.token).toBe(SECRET_TOKEN);
        sc.credentials.handOff();
      }
      if (sc.launchGate) await sc.launchGate.wait();
      sc.launched = true;
      return sc.launchImpl ? sc.launchImpl(input) : sc.launchResult;
    },
    async readStatus(input) {
      const sc = scenarioOf(input.dispatchId);
      sc.readCalls++;
      sc.calls.push("status");
      sc.contractLog.push("status");
      await holdAtTick(sc);
      if (sc.readGate) await sc.readGate.wait();
      if (sc.faults.failStatusRead) throw new Error("injected status read failure");
      return sc.status;
    },
    async stop(input, jobId) {
      const sc = scenarioOf(input.dispatchId);
      sc.stopCalls.push(jobId);
      sc.calls.push("stop");
      sc.contractLog.push("stop");
      if (sc.stopGate && sc.stopCalls.length === 1) await sc.stopGate.wait();
      if (sc.endOnStop) sc.status = "ended";
      return true;
    },
    async cleanup(input, jobId) {
      const sc = scenarioOf(input.dispatchId);
      sc.calls.push(`cleanup:${jobId}`);
      sc.contractLog.push(`cleanup:${jobId}`);
      if (sc.cleanupGate) await sc.cleanupGate.wait();
      if (sc.faults.failCleanup) throw new Error("injected cleanup failure");
    },
    async onOutcome(dispatchId) {
      const sc = scenarioOf(dispatchId);
      sc.calls.push("outcome");
      sc.contractLog.push("outcome");
      if (sc.faults.failOutcome) throw new Error("injected outcome failure");
    },
    async finishJob(dispatchId, outcome) {
      const sc = scenarioOf(dispatchId);
      sc.finishCalls.push(outcome);
      sc.contractLog.push("finish");
      if (sc.finishThrows) throw new Error("injected finishJob failure");
    },
    async release(dispatchId, reason) {
      scenarios.get(dispatchId)?.calls.push("release");
      scenarios.get(dispatchId)?.contractLog.push(`release:${reason}`);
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
  let serveRuns: Map<string, RestateEnvironment>;
  let serveNormal: Map<string, RestateEnvironment>;
  let serveDeadline: Map<string, RestateEnvironment>;
  const tools = createFakeOrchestratorTools();
  const timeoutTools = createFakeOrchestratorTools();
  let counter = 0;

  beforeAll(async () => {
    getDb();
    initLogTable();
    [slow, window, deadline, lessons, lessonsTimeout, serveRuns, serveNormal, serveDeadline] = await Promise.all([
      startVariants([createPlanningRunWorkflow(makeDeps(SLOW)), orchestratorTools]),
      startVariants([createPlanningRunWorkflow(makeDeps(WINDOW))]),
      startVariants([createPlanningRunWorkflow(makeDeps(DEADLINE))]),
      startVariants([createPlanningRunWorkflow({ ...makeDeps(SLOW), lessonsTimeoutMs: 60 * 60 * 1000 }), tools.service]),
      startVariants([createPlanningRunWorkflow({ ...makeDeps(SLOW), lessonsTimeoutMs: 100 }), timeoutTools.service]),
      startVariants([createPlanningRunWorkflow(makeDeps(SERVE))]),
      startVariants([createPlanningRunWorkflow(makeDeps(SERVE_NORMAL))]),
      startVariants([createPlanningRunWorkflow(makeDeps(SERVE_DEADLINE))]),
    ]);
  }, 180_000);

  afterAll(async () => {
    await Promise.all([stopAll(slow), stopAll(window), stopAll(deadline), stopAll(lessons), stopAll(lessonsTimeout), stopAll(serveRuns), stopAll(serveNormal), stopAll(serveDeadline)]);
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
      status: "unknown", calls: [], contractLog: [], faults: {},
      ...overrides,
    };
    scenarios.set(dispatchId, sc);
    const url = baseUrl(envs, label);
    const input: PlanningRunInput = {
      dispatchId, teamKey: "ENG", issueId: `issue-${dispatchId}`, issueIdentifier: "ENG-1", planningContext: sc.planningContext ?? {}, backend: sc.backend ?? "github-actions",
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
        stopCalls: [], finishCalls: [], finishThrows: false, status: "started", calls: [], contractLog: [], faults,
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

  // The served-runner contract (AII-2480, ADR 036) for the container backends (AII-2479). The runner endpoint, its
  // gates and its result live in the contract; the adapter supplies the workflow deps and faults. Intake is a fake
  // here (the whole path with the real intake is in planning-run-pilot.restate.test.ts), and its retry is bounded by
  // time, not by a count.
  const servedAdapter: ServedRunnerAdapter = {
    name: "PlanningRun",
    service: "PlanningRun",
    intakePolicy: "release",
    intakeAttempts: "until-duration",
    tokenSentinels: [SECRET_TOKEN],
    resultBody: (ctx) => ({ phase: "planning", outcome: "success", comments: [], invocations: seedUsage(ctx.key).records }),
    start(ctx) {
      const { key, backend, scenario, env } = ctx;
      const startedGate = scenario === "deadline" ? gate("serve deadline started") : undefined;
      const sc: Scenario = {
        backend,
        launchResult: { outcome: "accepted", jobId: `job-${key}` },
        runId: `job-${key}`,
        launched: false, launchCalls: 0, findCalls: 0, readCalls: 0,
        stopCalls: [], finishCalls: [], finishThrows: false,
        status: scenario === "exited" ? "ended" : "started",
        calls: [], contractLog: [], faults: {},
        endOnStop: true,
        startedGate,
        credentials: ctx.credentials,
        adminUrl: env.adminAPIBaseUrl(),
      };
      if (scenario === "intake-failure") sc.resultIntakeThrows = true;
      // Registration faults per scenario: no URI means the registration retries until it is
      // `exited` or hits the bootstrap deadline; a rejected attempt is answered directly.
      if (scenario === "rejected") { sc.runnerUri = "http://127.0.0.1:1"; sc.registrationRejected = true; }
      else if (scenario !== "exited" && scenario !== "bootstrap-timeout") sc.runnerUri = ctx.runnerUri;
      scenarios.set(key, sc);
      const input: PlanningRunInput = { dispatchId: key, teamKey: "ENG", issueId: `issue-${key}`, issueIdentifier: "ENG-1", planningContext: {}, backend };
      const done = callWorkflow<PlanningRunResult>(env.baseUrl(), "PlanningRun", key, "run", input);
      const read = async () => {
        const status = await callWorkflow<PlanningRunStatusResult>(env.baseUrl(), "PlanningRun", key, "status");
        return { step: status.step };
      };
      return {
        runId: `job-${key}`,
        done,
        attach: () => attachWorkflow<PlanningRunResult>(env.baseUrl(), "PlanningRun", key),
        read,
        totalDeadlineMs: scenario === "deadline" ? 5_000 : 0,
        startedStepReachedAt: () => sc.startedGateReachedAt ?? 0,
        awaitStartedStep: async () => { await startedGate!.reached(); },
        releaseStartedStep: () => { startedGate!.release(); },
        // Scenario 1 runs against SERVE_NORMAL, so its wake-time proof uses that bootstrap window.
        tickMs: SERVE_NORMAL.tickMs,
        longWaitThresholdMs: SERVE_NORMAL.bootstrapMs,
        seedModelCall: async () => {
          const record = seedUsage(key, 12, 1, [1]).records[0];
          await callWorkflow(env.baseUrl(), "PlanningRun", key, "recordInvocation", record);
        },
        storedModelCalls: () => storedRows(key).length,
        // PlanningRun has no recovery object, so a failed intake keeps no stored result.
        storedResult: () => false,
      } satisfies ServedRunnerHandle;
    },
    calls: (key) => [...scenarioOf(key).contractLog],
  };

  registerServedRunnerContract(servedAdapter, (label, scenario) => {
    const envs = scenario === "deadline" ? serveDeadline
      : scenario === "bootstrap-timeout" ? deadline
      : scenario === "normal" ? serveNormal
      : serveRuns;
    const env = envs.get(label);
    if (!env) throw new Error(`missing Restate variant ${label}`);
    return env;
  });

  // Focused cases of the served path (AII-2479), each with a runner endpoint of its own named for the dispatch id.
  interface FocusedRunner {
    uri: string;
    finish(): void;
    aborted(): boolean;
    close(): Promise<void>;
  }
  /** `holdOnCancel` parks the runner after it saw the cancel and before its call settles. */
  async function startRunner(key: string, result: unknown, holdOnCancel?: Gate): Promise<FocusedRunner> {
    let aborted = false;
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    const service = restate.service({
      name: `Runner_${key}`,
      options: { explicitCancellation: true, inactivityTimeout: 60_000, abortTimeout: 120_000 },
      handlers: {
        run: async (ctx: restate.Context) => {
          const cancelled = (ctx as unknown as restate.internal.ContextInternal).cancellation().map(() => "cancelled" as const);
          const outcome = await restate.RestatePromise.race([ctx.run("gated-run", async () => { await finished; return "done" as const; }), cancelled]);
          if (outcome === "cancelled") {
            aborted = true;
            if (holdOnCancel) await ctx.run("hold", () => holdOnCancel.wait());
            await ctx.run("settled", () => { scenarios.get(key)?.contractLog.push("runner-settled"); });
            throw new restate.TerminalError("Cancelled", { errorCode: 409 });
          }
          return result;
        },
      },
    });
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer(createEndpointHandler({ services: [service] }));
    server.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing runner address");
    const runner: FocusedRunner = {
      uri: `http://127.0.0.1:${address.port}`,
      finish: () => release(),
      aborted: () => aborted,
      close: async () => {
        release();
        holdOnCancel?.release();
        await new Promise<void>((resolve) => { server.close(() => resolve()); for (const session of sessions) session.destroy(); });
      },
    };
    onTestFinished(() => runner.close());
    return runner;
  }

  const planBody = (key: string) => ({ phase: "planning", outcome: "success", comments: [], invocations: seedUsage(key, 12, 1, [1]).records });
  /** The check's own plan: a different body and its own model calls, so a replacement is visible. */
  const improvedBody = (key: string) => ({ phase: "planning", outcome: "success", comments: [{ body: "improved plan" }], invocations: seedUsage(key, 20, 2, [2]).records });
  const invocationsComplete = (dispatchId: string) =>
    (getDb().prepare("SELECT invocations_complete FROM dispatch_job_report WHERE dispatch_id = ?").get(dispatchId) as
      { invocations_complete: number } | undefined)?.invocations_complete ?? 0;

  interface CheckRunnerOptions {
    /** The body the `run` handler answers. */
    first: unknown;
    /** The body the `check` handler answers; absent answers `null` (no result body). */
    check?: unknown;
    /** The `check` handler throws this terminal failure once its gate opens. */
    checkThrows?: string;
    /** Parks `check` after it saw a cancel, so the test can watch the wait before cleanup. */
    holdOnCancel?: Gate;
  }

  interface CheckRunner {
    uri: string;
    finishRun(): void;
    finishCheck(): void;
    checkInvocations(): number;
    checkAborted(): boolean;
    close(): Promise<void>;
  }

  /** A runner endpoint with both handlers, so the workflow's second call has somewhere to land. */
  async function startCheckRunner(key: string, options: CheckRunnerOptions): Promise<CheckRunner> {
    let checkInvocations = 0;
    let aborted = false;
    let releaseRun!: () => void;
    const runFinished = new Promise<void>((resolve) => { releaseRun = resolve; });
    let releaseCheck!: () => void;
    const checkFinished = new Promise<void>((resolve) => { releaseCheck = resolve; });
    const service = restate.service({
      name: `Runner_${key}`,
      options: { explicitCancellation: true, inactivityTimeout: 60_000, abortTimeout: 120_000 },
      handlers: {
        run: async (ctx: restate.Context) => {
          await ctx.run("gated-run", () => runFinished);
          return options.first;
        },
        check: async (ctx: restate.Context) => {
          checkInvocations++;
          const cancelled = (ctx as unknown as restate.internal.ContextInternal).cancellation().map(() => "cancelled" as const);
          const outcome = await restate.RestatePromise.race([
            ctx.run("gated-check", () => checkFinished),
            cancelled,
          ]);
          if (outcome === "cancelled") {
            aborted = true;
            if (options.holdOnCancel) await ctx.run("hold", () => options.holdOnCancel!.wait());
            await ctx.run("settled", () => { scenarios.get(key)?.contractLog.push("runner-settled"); });
            throw new restate.TerminalError("Cancelled", { errorCode: 409 });
          }
          if (options.checkThrows) throw new restate.TerminalError(options.checkThrows);
          return options.check ?? null;
        },
      },
    });
    const sessions = new Set<http2.ServerHttp2Session>();
    const server = http2.createServer(createEndpointHandler({ services: [service] }));
    server.on("session", (session) => { sessions.add(session); session.on("close", () => sessions.delete(session)); });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("missing runner address");
    const runner: CheckRunner = {
      uri: `http://127.0.0.1:${address.port}`,
      finishRun: () => releaseRun(),
      finishCheck: () => releaseCheck(),
      checkInvocations: () => checkInvocations,
      checkAborted: () => aborted,
      close: async () => {
        releaseRun();
        releaseCheck();
        options.holdOnCancel?.release();
        await new Promise<void>((resolve) => { server.close(() => resolve()); for (const session of sessions) session.destroy(); });
      },
    };
    onTestFinished(() => runner.close());
    return runner;
  }

  /** A served run whose runner answers `run` with a `planCheck` marker and serves `check`. */
  function beginChecked(
    label: string,
    runner: CheckRunner,
    envs: Map<string, RestateEnvironment>,
    dispatchId: string,
    overrides: Partial<Scenario> = {},
  ) {
    return begin(envs, label, {
      backend: "local-docker", runnerUri: runner.uri, adminUrl: envs.get(label)!.adminAPIBaseUrl(), endOnStop: true,
      ...overrides,
    }, dispatchId);
  }
  /** A served run on `backend`, its runner endpoint and its scenario, held until the test finishes the runner. */
  async function beginServed(label: string, overrides: Partial<Scenario> = {}, holdOnCancel?: Gate, envs: Map<string, RestateEnvironment> = serveRuns) {
    const dispatchId = `planning-served-${label}-${counter++}`;
    const runner = await startRunner(dispatchId, planBody(dispatchId), holdOnCancel);
    const w = begin(envs, label, {
      backend: "local-docker", runnerUri: runner.uri, adminUrl: envs.get(label)!.adminAPIBaseUrl(), endOnStop: true,
      ...overrides,
    }, dispatchId);
    return { ...w, runner };
  }

  it.each(labels)("an intake that fails one time and then works posts the plan one time (%s)", async (label) => {
    const w = await beginServed(label, { intakeFailures: 1 });
    await waitForStep(w.read, "wait");
    w.runner.finish();
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.plansPosted).toBe(1);
    expect(w.sc.contractLog.filter((call) => call === "accept-result")).toHaveLength(2);
    // The plan and its usage are in; the row closes as an ended run (the real intake closes it first), and the release is one.
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(storedRows(w.dispatchId)).toHaveLength(1);
  }, 60_000);

  it.each(labels)("an intake that fails on each attempt closes the row and releases one time, with no plan (%s)", async (label) => {
    const w = await beginServed(label, { resultIntakeThrows: true });
    await waitForStep(w.read, "wait");
    w.runner.finish();
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.plansPosted ?? 0).toBe(0);
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
    expect(storedRows(w.dispatchId)).toHaveLength(0);
  }, 60_000);

  it.each(labels)("a usage report that fails after the plan was posted still reaches cleanup and release (%s)", async (label) => {
    const w = await beginServed(label);
    usageFaults.failing.add(w.dispatchId);
    onTestFinished(() => { usageFaults.failing.delete(w.dispatchId); });
    await waitForStep(w.read, "wait");
    w.runner.finish();
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.plansPosted).toBe(1);
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
    expect(w.sc.contractLog).toContain("outcome");
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(storedRows(w.dispatchId)).toHaveLength(0);
  }, 60_000);

  it.each(labels)("a machine removal that fails still removes the deployment (%s)", async (label) => {
    const w = await beginServed(label, { faults: { failCleanup: true } });
    await waitForStep(w.read, "wait");
    w.runner.finish();
    expect(await w.done).toEqual({ reason: "finalized" });
    // Each attempt of the cleanup step failed at the machine and still removed the deployment.
    expect(w.sc.contractLog.filter((call) => call.startsWith("cleanup:")).length).toBeGreaterThanOrEqual(1);
    expect(w.sc.contractLog).toContain("remove-deployment");
    expect(w.sc.deploymentRemoved).toBe(true);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
  }, 60_000);

  it.each(labels)("a killed runner call is an ended run, not a cancel of the workflow (%s)", async (label) => {
    const w = await beginServed(label);
    await waitForStep(w.read, "wait");
    const env = serveRuns.get(label)!;
    const rows = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'Runner_${w.dispatchId}' AND target_handler_name = 'run'`),
      (found) => found.length === 1, { label: "the runner call" });
    await killInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    // The kill ends the call with a 409, as a cancel does. The workflow ends as a normal run with no plan.
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(w.dispatchId)).toEqual(["finalized"]);
    expect(w.sc.stopCalls).toEqual([]);
    expect(w.sc.plansPosted ?? 0).toBe(0);
  }, 60_000);

  it.each(labels)("a cancel cancels the call and waits for it before the cleanup removes the machine (%s)", async (label) => {
    const hold = gate("runner settles");
    const w = await beginServed(label, {}, hold);
    await waitForStep(w.read, "wait");
    const env = serveRuns.get(label)!;
    const rows = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${w.dispatchId}' AND target_handler_name = 'run'`),
      (found) => found.length === 1, { label: "the run invocation" });
    await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    await hold.reached();
    expect(w.runner.aborted()).toBe(true);
    // The workflow has stopped the machine and now waits for the call: no cleanup can be in the log yet.
    await eventually(() => w.sc.contractLog, (log) => log.includes("stop"), { label: "the stop after the cancel" });
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(false);
    hold.release();
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length === 1, { label: "the release after the cancel" });
    const log = w.sc.contractLog;
    expect(log.indexOf("runner-settled")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf("runner-settled")).toBeLessThan(log.findIndex((call) => call.startsWith("cleanup:")));
    expect(log.findIndex((call) => call.startsWith("cleanup:"))).toBeLessThan(log.indexOf("remove-deployment"));
    expect(releasesOf(w.dispatchId)).toEqual(["cancelled"]);
    expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
  }, 60_000);

  it.each(labels)("a cancel while the intake retries closes the row one time and releases one time (%s)", async (label) => {
    const intakeGate = gate("intake attempt");
    const w = await beginServed(label, { resultIntakeThrows: true, intakeGate });
    await waitForStep(w.read, "wait");
    w.runner.finish();
    const env = serveRuns.get(label)!;
    try {
      // The gate proves the cancel lands while the intake is in flight, never after the run
      // already closed (which would make `cancelInvocation` answer 409 on a slow CI shard).
      await intakeGate.reached();
      const rows = await eventually(
        () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${w.dispatchId}' AND target_handler_name = 'run'`),
        (found) => found.length === 1, { label: "the run invocation" });
      await cancelInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
    } finally {
      intakeGate.release();
    }
    await eventually(() => releasesOf(w.dispatchId), (reasons) => reasons.length === 1, { label: "the release after the cancel" });
    expect(w.sc.finishCalls).toHaveLength(1);
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
    expect(w.sc.contractLog).toContain("remove-deployment");
    expect(releasesOf(w.dispatchId)).toHaveLength(1);
  }, 60_000);

  // The second call a planning pipeline asks for (AII-2492). The runner says `planCheck: true` in its `run`
  // result; the workflow then calls `check` on the same runner and takes the second plan only when it succeeds.
  it.each(labels)("a successful check call replaces the first plan and is intaken once (%s)", async (label) => {
    const dispatchId = `planning-check-${label}-${counter++}`;
    const runner = await startCheckRunner(dispatchId, {
      first: { ...planBody(dispatchId), planCheck: true as const },
      check: improvedBody(dispatchId),
    });
    const w = beginChecked(label, runner, serveRuns, dispatchId);
    await waitForStep(w.read, "wait");
    runner.finishRun();
    await waitForStep(w.read, "check");
    runner.finishCheck();
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.plansPosted).toBe(1);
    expect(w.sc.acceptedBodies).toEqual([expect.objectContaining({ comments: [{ body: "improved plan" }] })]);
    expect(runner.checkInvocations()).toBe(1);
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(dispatchId)).toEqual(["finalized"]);
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
    expect(w.sc.contractLog).toContain("remove-deployment");
    // The second call's own model calls are stored, and its whole list marks the accounting complete.
    expect((storedRows(dispatchId) as Array<{ invocation_id: string }>).map((row) => row.invocation_id))
      .toEqual([`${dispatchId}-inv-2`]);
    expect(invocationsComplete(dispatchId)).toBe(1);
  }, 60_000);

  const CHECK_FALLBACKS = ["terminal-failure", "no-result", "failure-body", "killed"] as const;

  it.each(labels.flatMap((label) => CHECK_FALLBACKS.map((kind) => ({ label, kind }))))(
    "a second call that fails as $kind falls back to the first plan once (%s)", async ({ label, kind }) => {
      const dispatchId = `planning-check-fallback-${kind}-${label}-${counter++}`;
      // The workflow logs the terminal failure of the check; capture it so the message is pinned.
      const logged: string[] = [];
      const errorSpy = kind === "terminal-failure"
        ? vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); })
        : undefined;
      try {
        const runner = await startCheckRunner(dispatchId, {
          first: { ...planBody(dispatchId), planCheck: true as const },
          ...(kind === "terminal-failure" ? { checkThrows: "check failed" } : {}),
          ...(kind === "failure-body"
            ? { check: { phase: "planning", outcome: "failure", comments: [], failureReason: "check failed" } }
            : {}),
          ...(kind === "killed" ? { check: improvedBody(dispatchId) } : {}),
        });
        const w = beginChecked(label, runner, serveRuns, dispatchId);
        await waitForStep(w.read, "wait");
        runner.finishRun();
        await waitForStep(w.read, "check");
        if (kind === "killed") {
          const env = serveRuns.get(label)!;
          const rows = await eventually(
            () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'Runner_${dispatchId}' AND target_handler_name = 'check'`),
            (found) => found.length === 1,
            { label: "the check invocation" },
          );
          await killInvocation(env.adminAPIBaseUrl(), String(rows[0].id));
        } else {
          runner.finishCheck();
        }
        expect(await w.done).toEqual({ reason: "finalized" });
        expect(w.sc.plansPosted).toBe(1);
        // The first plan, not the improved one.
        expect(w.sc.acceptedBodies).toEqual([expect.objectContaining({ comments: [] })]);
        expect(runner.checkInvocations()).toBe(1);
        expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
        expect(releasesOf(dispatchId)).toEqual(["finalized"]);
        expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
        expect(w.sc.contractLog).toContain("remove-deployment");
        // The first plan was made before the check started: its model-call list is not the whole list.
        expect(invocationsComplete(dispatchId)).toBe(0);
        if (kind === "terminal-failure") {
          expect(logged.some((line) => line.includes("plan check call failed") && line.includes("check failed"))).toBe(true);
        }
      } finally {
        errorSpy?.mockRestore();
      }
    }, 60_000);

  // A successful check with no plan text must not replace a good first plan (AII-2534). The shared
  // `planBody` has `comments: []`, so the first body here carries an identifiable plan.
  const EMPTY_CHECK_CASES = [
    { kind: "empty-comments", check: (key: string) => ({ phase: "planning", outcome: "success", comments: [], invocations: seedUsage(key, 20, 2, [2]).records }) },
    { kind: "missing-comments", check: (key: string) => ({ phase: "planning", outcome: "success", invocations: seedUsage(key, 20, 2, [2]).records }) },
    { kind: "non-array-comments", check: (key: string) => ({ phase: "planning", outcome: "success", comments: "not a list", invocations: seedUsage(key, 20, 2, [2]).records }) },
  ] as const;

  it.each(labels.flatMap((label) => EMPTY_CHECK_CASES.map((entry) => ({ label, ...entry }))))(
    "a successful second call with $kind keeps the first plan once ($label)", async ({ label, kind, check }) => {
      const dispatchId = `planning-check-empty-${kind}-${label}-${counter++}`;
      const logged: string[] = [];
      const errorSpy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
      try {
        const runner = await startCheckRunner(dispatchId, {
          first: { ...planBody(dispatchId), comments: [{ body: "first plan" }], planCheck: true as const },
          check: check(dispatchId),
        });
        const w = beginChecked(label, runner, serveRuns, dispatchId);
        await waitForStep(w.read, "wait");
        runner.finishRun();
        await waitForStep(w.read, "check");
        runner.finishCheck();
        expect(await w.done).toEqual({ reason: "finalized" });
        expect(w.sc.plansPosted).toBe(1);
        // The first plan, not the check's empty answer.
        expect(w.sc.acceptedBodies).toEqual([expect.objectContaining({ comments: [{ body: "first plan" }] })]);
        expect(runner.checkInvocations()).toBe(1);
        expect(logged.filter((line) => line.includes("successful check supplied no plan text"))).toHaveLength(1);
        expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
        expect(releasesOf(dispatchId)).toEqual(["finalized"]);
        expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
        expect(w.sc.contractLog).toContain("remove-deployment");
        // The check started, so the first plan's model-call list is not the whole list.
        expect(invocationsComplete(dispatchId)).toBe(0);
      } finally {
        errorSpy.mockRestore();
      }
    }, 60_000);

  // A journal written before the plan check (AII-2534): its `dispatch` result has `serve: true` and no
  // `planCheck`, and its served ending wrote `accept-runner-result` where the new code would open the
  // second call. The new code must replay that sequence and keep the first plan, even though the runner
  // answers `planCheck: true`.
  it.each(labels)("a pre-planCheck journal makes no second call and intakes the first plan once (%s)", async (label) => {
    const replaySeams = { ...SERVE, tickMs: 3_600_000, confirmTickMs: 3_600_000, intakeMaxRetryDurationMs: 60_000 };
    const env = await startRetryEnabled([createLegacyPlanningRunWorkflow(makeDeps(replaySeams))]);
    let replacement: Awaited<ReturnType<typeof replaceEndpoint>> | undefined;
    const hold = gate("legacy intake");
    try {
      const dispatchId = `planning-legacy-journal-${label}-${counter++}`;
      const runner = await startCheckRunner(dispatchId, {
        first: { ...planBody(dispatchId), comments: [{ body: "first plan" }], planCheck: true as const },
        check: improvedBody(dispatchId),
      });
      const envs = new Map<string, RestateEnvironment>([[label, env]]);
      const w = beginChecked(label, runner, envs, dispatchId, { intakeGate: hold, intakeOnce: true });
      await waitForStep(w.read, "wait");
      runner.finishRun();
      // The frozen workflow accepts the runner result directly; hold it inside that journaled step.
      const journalAtIntake = await eventually(async () => {
        const rows = await queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'PlanningRun' AND target_service_key = '${dispatchId}' AND target_handler_name = 'run'`);
        if (rows.length !== 1) return undefined;
        const entries = await journalEntries(env.adminAPIBaseUrl(), String(rows[0]!.id));
        return entries.some((entry) => {
          const parsed = JSON.parse(String(entry.entry_json ?? "null")) as { Command?: { Run?: { name?: string } } } | null;
          return parsed?.Command?.Run?.name === "accept-runner-result";
        }) ? entries : undefined;
      }, (entries) => entries !== undefined, { label: "the legacy accept-runner-result command" });
      // The premise: the journaled dispatch result is the old shape the new code must honour.
      expect(journaledRunResult(journalAtIntake!, "dispatch")).toMatchObject({ outcome: "accepted", serve: true });
      expect(journaledRunResult(journalAtIntake!, "dispatch")).not.toHaveProperty("planCheck");

      replacement = await replaceEndpoint(env, [createPlanningRunWorkflow(makeDeps(replaySeams))]);
      await env.startedRestateServer.restart();
      hold.release();
      await eventually(() => releasesOf(dispatchId), (reasons) => reasons.length >= 1, { label: "the release after the replay" });
      // No second call, one first-plan intake, and a finalized release.
      expect(runner.checkInvocations()).toBe(0);
      expect(w.sc.acceptedBodies).toEqual([expect.objectContaining({ comments: [{ body: "first plan" }] })]);
      expect(w.sc.plansPosted).toBe(1);
      expect(releasesOf(dispatchId)).toContain("finalized");
      expect(releasesOf(dispatchId).filter((reason) => reason !== "finalized")).toEqual([]);
    } finally {
      hold.release();
      replacement?.close();
      await env.stop();
    }
  }, 120_000);

  it.each(labels)("the total deadline during the check call stops the runner and intakes the first plan as finalized (%s)", async (label) => {
    const dispatchId = `planning-check-deadline-${label}-${counter++}`;
    const runner = await startCheckRunner(dispatchId, {
      first: { ...planBody(dispatchId), planCheck: true as const },
      check: improvedBody(dispatchId),
    });
    const w = beginChecked(label, runner, serveDeadline, dispatchId);
    await waitForStep(w.read, "wait");
    runner.finishRun();
    await waitForStep(w.read, "check");
    // The check stays parked; the run's total deadline is the only event left, and it must end as a normal run.
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.stopCalls).toEqual([`job-${dispatchId}`]);
    expect(w.sc.plansPosted).toBe(1);
    expect(w.sc.acceptedBodies).toEqual([expect.objectContaining({ comments: [] })]);
    expect(w.sc.finishCalls).toEqual([{ kind: "run_ended" }]);
    expect(releasesOf(dispatchId)).toEqual(["finalized"]);
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(true);
    expect(w.sc.contractLog).toContain("remove-deployment");
    expect(invocationsComplete(dispatchId)).toBe(0);
  }, 60_000);

  it.each(labels)("a cancel during the check call aborts it, stops the runner and intakes no plan (%s)", async (label) => {
    const dispatchId = `planning-check-cancel-${label}-${counter++}`;
    const hold = gate("check settles");
    const runner = await startCheckRunner(dispatchId, {
      first: { ...planBody(dispatchId), planCheck: true as const },
      check: improvedBody(dispatchId),
      holdOnCancel: hold,
    });
    const w = beginChecked(label, runner, serveRuns, dispatchId);
    await waitForStep(w.read, "wait");
    runner.finishRun();
    await waitForStep(w.read, "check");
    await cancelRun(serveRuns, label, dispatchId);
    await hold.reached();
    expect(runner.checkAborted()).toBe(true);
    // The workflow stopped the machine and now waits for the call: no cleanup can be in the log yet.
    await eventually(() => w.sc.contractLog, (log) => log.includes("stop"), { label: "the stop after the cancel" });
    expect(w.sc.contractLog.some((call) => call.startsWith("cleanup:"))).toBe(false);
    hold.release();
    await eventually(() => releasesOf(dispatchId), (reasons) => reasons.length === 1, { label: "the release after the cancel" });
    const log = w.sc.contractLog;
    expect(log.indexOf("runner-settled")).toBeGreaterThanOrEqual(0);
    expect(log.indexOf("runner-settled")).toBeLessThan(log.findIndex((call) => call.startsWith("cleanup:")));
    expect(log.findIndex((call) => call.startsWith("cleanup:"))).toBeLessThan(log.indexOf("remove-deployment"));
    expect(releasesOf(dispatchId)).toEqual(["cancelled"]);
    expect(w.sc.finishCalls).toEqual([{ kind: "cancelled" }]);
    expect(w.sc.plansPosted ?? 0).toBe(0);
    expect(w.sc.contractLog).not.toContain("accept-result");
  }, 60_000);

  it.each(labels)("a GitHub Actions run makes no registration, no call and no result intake (%s)", async (label) => {
    const w = begin(slow, label, { status: "ended" });
    expect(await w.done).toEqual({ reason: "finalized" });
    expect(w.sc.contractLog).not.toContain("register");
    expect(w.sc.contractLog).not.toContain("accept-result");
    expect(w.sc.contractLog).not.toContain("remove-deployment");
    expect(w.sc.readCalls).toBeGreaterThan(0);
  }, 60_000);
});
