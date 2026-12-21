import { APP_TOKEN_STEP_FAILED, APP_TOKEN_STEP_FAILED_REMEDIATION, FLY_MACHINE_NEVER_STARTED, FLY_MACHINE_NEVER_STARTED_REMEDIATION } from "../completion-classification.js";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlanningRunDependencies, PlanningRunInput } from "../restate/planning-run-workflow.js";
import { makeMapping } from "./helpers/builders.js";
import { fakeFetch, type FakeFetch } from "./helpers/fake-fetch.js";

const captured = vi.hoisted(() => ({ deps: undefined as unknown }));
vi.mock("../restate/planning-run-workflow.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../restate/planning-run-workflow.js")>()),
  createPlanningRunWorkflow: (d: unknown) => { captured.deps = d; return {}; },
}));
vi.mock("../github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.js")>()),
  getWorkflowRunStatus: vi.fn(),
  cancelWorkflowRun: vi.fn(),
  getFailedRunStepJob: vi.fn().mockResolvedValue(null),
}));
vi.mock("../github-app-auth.js", () => ({ getInstallationToken: vi.fn().mockResolvedValue("gh-token") }));
vi.mock("../log.js", () => ({
  getJobByDispatchId: vi.fn(),
  updateJobStatus: vi.fn(),
  findLogIdByDispatchId: vi.fn().mockReturnValue(7),
  updateJobRunId: vi.fn(),
  markJobFailureCommented: vi.fn(),
  stampComputeStopped: vi.fn(),
  recordGhaRunCompleted: vi.fn(),
}));
vi.mock("../dispatch-breaker.js", () => ({ parkIssue: vi.fn() }));
vi.mock("../fly-machines.js", () => ({ machineNeverStarted: vi.fn().mockReturnValue(false), getMachine: vi.fn(), destroyMachine: vi.fn(), listMachines: vi.fn(), getMachineRunnerAddress: vi.fn() }));
vi.mock("../local-docker.js", () => ({ inspectLocalContainer: vi.fn(), stopLocalContainer: vi.fn(), findLocalContainerIdByName: vi.fn(), removeLocalContainer: vi.fn(), readPublishedPort: vi.fn() }));
vi.mock("../runner-callback.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runner-callback.js")>()),
  acceptRunnerCallResult: vi.fn(),
}));
vi.mock("../stuck-watchdog.js", () => ({ remediateFailedJob: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../dispatch-admission.js", () => ({
  read: vi.fn(),
  releaseByDispatchId: vi.fn(),
}));

vi.mock("../dispatch-gate.js", () => ({ acquireDispatch: vi.fn() }));

import { acquireDispatch } from "../dispatch-gate.js";
import { APP_TOKEN_STEP, cancelWorkflowRun, getFailedRunStepJob, getWorkflowRunStatus } from "../github.js";
import { recordRechecks } from "./helpers/fixtures/setup-checks.js";
import { getJobByDispatchId, markJobFailureCommented, updateJobRunId, updateJobStatus } from "../log.js";
import { parkIssue } from "../dispatch-breaker.js";
import { read as readAdmission, releaseByDispatchId } from "../dispatch-admission.js";
import { remediateFailedJob } from "../stuck-watchdog.js";
import { destroyMachine, getMachine, getMachineRunnerAddress, listMachines, machineNeverStarted } from "../fly-machines.js";
import { findLocalContainerIdByName, inspectLocalContainer, readPublishedPort, removeLocalContainer, stopLocalContainer } from "../local-docker.js";
import { acceptRunnerCallResult } from "../runner-callback.js";
import { getStepRecord, getStepsByJobId, initStepLogTable } from "../step-log.js";
import { planningSessionName } from "../planning-launch.js";
import {
  PLANNING_RUN_TITLE_PREFIX,
  createPlanningFindExistingRun,
  createProductionPlanningRunServices,
  type PlanningRunProductionInput,
} from "../restate/planning-run-production.js";

const MAPPING = makeMapping({ owner: "Org", repo: "repo" });
const INPUT: PlanningRunInput = {
  dispatchId: "d-1", teamKey: "ENG", issueId: "i-1", issueIdentifier: "ENG-1", planningContext: {}, backend: "github-actions",
};
const DISPATCHED_AT = Date.parse("2026-10-03T12:00:10Z");
const getMapping = (team: string) => (team === "ENG" ? MAPPING : undefined);
const title = (id: string) => `${PLANNING_RUN_TITLE_PREFIX}${id}`;

// GitHub's run list for the mapping's planning workflow, answering one read.
function githubRuns(runs: Array<Record<string, unknown>>, status = 200): FakeFetch {
  return fakeFetch({
    "GET /repos/Org/repo/actions/workflows/claude-plan.yml/runs": [{ status, json: { workflow_runs: runs } }],
  }).install();
}

describe("title prefix", () => {
  it("is contained in the run-name of workflows/claude-plan.yml", () => {
    const yml = readFileSync(join(import.meta.dirname, "..", "..", "workflows", "claude-plan.yml"), "utf8");
    const runName = /^run-name:\s*(.*)$/m.exec(yml)?.[1] ?? "";
    expect(runName).toContain(PLANNING_RUN_TITLE_PREFIX);
  });
});

describe("findExistingRun", () => {
  const find = createPlanningFindExistingRun({ getMapping, getToken: async () => "tok", getFlySessions: () => ({ token: "fly-token", app: "fly-app" }) });

  it("returns the run titled for this issue created at or after the dispatch time", async () => {
    const github = githubRuns([{ id: 5, display_title: title("ENG-1"), created_at: "2026-10-03T12:00:12Z" }]);
    expect(await find(INPUT, DISPATCHED_AT)).toBe("5");
    expect(github.calls[0].url.href).toContain("/repos/Org/repo/actions/workflows/claude-plan.yml/runs?event=workflow_dispatch");
  });

  it("accepts a run stamped in the same second as the dispatch (GitHub truncates to seconds)", async () => {
    githubRuns([{ id: 6, display_title: title("ENG-1"), created_at: "2026-10-03T12:00:10Z" }]);
    expect(await find(INPUT, DISPATCHED_AT + 400)).toBe("6");
  });

  it("returns null for a run titled for another issue", async () => {
    githubRuns([{ id: 1, display_title: title("ENG-2"), created_at: "2026-10-03T12:01:00Z" }]);
    expect(await find(INPUT, DISPATCHED_AT)).toBeNull();
  });

  it("returns null for the same title created before the dispatch time", async () => {
    githubRuns([{ id: 2, display_title: title("ENG-1"), created_at: "2026-10-03T12:00:05Z" }]);
    expect(await find(INPUT, DISPATCHED_AT)).toBeNull();
  });

  it("returns null for an untitled run and for the identifier-less fallback title", async () => {
    githubRuns([
      { id: 3, created_at: "2026-10-03T12:01:00Z" },
      { id: 4, display_title: "Claude AI Planning", created_at: "2026-10-03T12:01:00Z" },
      { id: 8, display_title: `${title("ENG-1")}0`, created_at: "2026-10-03T12:01:00Z" },
    ]);
    expect(await find(INPUT, DISPATCHED_AT)).toBeNull();
  });

  // GitHub has no such workflow, or none this token can see, so it has no run of it: the launch's own 404 is reached.
  it("answers null when GitHub answers 404 for the workflow", async () => {
    githubRuns([], 404);
    expect(await find(INPUT, DISPATCHED_AT)).toBeNull();
  });

  // Any other failure leaves an earlier dispatch possible, and a rate limit answers 403 or 429.
  it.each([403, 429, 502])("throws on HTTP %i rather than answering null", async (status) => {
    githubRuns([], status);
    await expect(find(INPUT, DISPATCHED_AT)).rejects.toThrow(`HTTP ${status}`);
  });

  it.each(["fly-machines", "local-docker"] as const)("%s returns the machine id on the dispatch row, or null when the name lookup finds nothing", async (backend) => {
    vi.mocked(listMachines).mockReset().mockResolvedValue([]);
    vi.mocked(findLocalContainerIdByName).mockReset().mockResolvedValue(null);
    vi.mocked(getJobByDispatchId).mockReturnValueOnce({ machineId: "m-9" } as never);
    expect(await find({ ...INPUT, backend }, DISPATCHED_AT)).toBe("m-9");
    expect(listMachines).not.toHaveBeenCalled();
    expect(findLocalContainerIdByName).not.toHaveBeenCalled();
    vi.mocked(getJobByDispatchId).mockReturnValueOnce({ machineId: null } as never);
    expect(await find({ ...INPUT, backend }, DISPATCHED_AT)).toBeNull();
    vi.mocked(getJobByDispatchId).mockReturnValueOnce(null);
    expect(await find({ ...INPUT, backend }, DISPATCHED_AT)).toBeNull();
  });

  describe("lookup by name when the row has no id", () => {
    const NAME = planningSessionName(INPUT.dispatchId);
    const fly = { ...INPUT, backend: "fly-machines" as const };
    const docker = { ...INPUT, backend: "local-docker" as const };
    beforeEach(() => {
      vi.mocked(listMachines).mockReset();
      vi.mocked(findLocalContainerIdByName).mockReset();
      vi.mocked(getJobByDispatchId).mockReturnValue(null);
    });
    afterEach(() => vi.mocked(getJobByDispatchId).mockReset());

    it("the name is the prefix and the dispatch id only", () => {
      expect(NAME).toBe("planning-d-1");
    });

    it("fly: finds the machine by exact name, else null", async () => {
      vi.mocked(listMachines).mockResolvedValue([{ id: "x", name: `${NAME}0` }, { id: "m-7", name: NAME }] as never);
      expect(await find(fly, DISPATCHED_AT)).toBe("m-7");
      expect(listMachines).toHaveBeenCalledWith("fly-token", "fly-app");
      vi.mocked(listMachines).mockResolvedValue([{ id: "x", name: "session-eng-1" }] as never);
      expect(await find(fly, DISPATCHED_AT)).toBeNull();
    });

    it("fly: a list error throws rather than answering null", async () => {
      vi.mocked(listMachines).mockRejectedValue(new Error("Failed to list machines (502)"));
      await expect(find(fly, DISPATCHED_AT)).rejects.toThrow(/502/);
    });

    it("fly: missing credentials throw", async () => {
      const bare = createPlanningFindExistingRun({ getMapping, getToken: async () => "tok" });
      await expect(bare(fly, DISPATCHED_AT)).rejects.toThrow(/FLY_SESSIONS/);
    });

    it("docker: returns the container id by name, null when none, and propagates an error", async () => {
      vi.mocked(findLocalContainerIdByName).mockResolvedValueOnce("c-3");
      expect(await find(docker, DISPATCHED_AT)).toBe("c-3");
      expect(findLocalContainerIdByName).toHaveBeenCalledWith(NAME);
      vi.mocked(findLocalContainerIdByName).mockResolvedValueOnce(null);
      expect(await find(docker, DISPATCHED_AT)).toBeNull();
      vi.mocked(findLocalContainerIdByName).mockRejectedValueOnce(new Error("daemon down"));
      await expect(find(docker, DISPATCHED_AT)).rejects.toThrow(/daemon down/);
    });
  });
});

describe("production deps", () => {
  const launchResult = { outcome: "accepted" as const, runId: 4242 };
  const prepared = { ghToken: "secret-gh-token", runnerImage: undefined, planningSentBaseBranch: false, planningContract: "envelope", planningDispatchInputs: {} };
  const issue = { id: "i-1", identifier: "ENG-1", scopeKey: "ENG" };
  const provider = { findByKey: vi.fn(), clearWorkingState: vi.fn().mockResolvedValue(true), markPlanningFailed: vi.fn().mockResolvedValue(true) };

  function deps(overrides: Partial<PlanningRunProductionInput> = {}) {
    const input: PlanningRunProductionInput = {
      config: { githubAppId: "1", githubAppPrivateKey: "k", notifyType: "slack", notifyWebhookUrl: null, flySessionsToken: "fly-token", flySessionsApp: "fly-app" } as never,
      getMapping,
      resolveProvider: async () => provider as never,
      resolveRunnerImage: async () => undefined,
      fireBreakerTrip: async () => {},
      preparePlanningLaunch: vi.fn().mockResolvedValue(prepared) as never,
      launchPlanningRun: vi.fn().mockResolvedValue(launchResult) as never,
      launchPlanningSession: vi.fn().mockResolvedValue({ outcome: "accepted", machineId: "m-1", executionMode: "fly-machines" }) as never,
      reportTerminalJob: vi.fn().mockResolvedValue(undefined),
      sessionDeps: {} as never,
      ...overrides,
    };
    return input;
  }

  function compose(overrides: Partial<PlanningRunProductionInput> = {}) {
    const input = deps(overrides);
    createProductionPlanningRunServices(input);
    return { input, d: captured.deps as PlanningRunDependencies };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    provider.findByKey.mockResolvedValue(issue);
    vi.mocked(readAdmission).mockReturnValue({ dispatchId: "d-1", generation: 3, releasedAt: null } as never);
  });

  describe("reserve", () => {
    const grant = { ok: true, admissionGeneration: 1, release: () => {} };

    it("calls acquireDispatch with the dispatch id and the Restate owner", async () => {
      vi.mocked(acquireDispatch).mockReturnValue(grant as never);
      const { d } = compose({ getMapping: (team) => (team === "ENG" ? { ...MAPPING, maxInProgressAiIssues: 5 } : undefined) });
      expect(await d.reserve({ ...INPUT, backend: "fly-machines" })).toBe(true);
      expect(acquireDispatch).toHaveBeenCalledWith({
        dispatchId: "d-1", issueId: "i-1", issueIdentifier: "ENG-1", kind: "planning", teamKey: "ENG",
        maxInProgressAiIssues: 5, backend: "fly-machines", lifecycleOwner: { kind: "restate", attemptId: "d-1" },
      });
    });

    it("answers true on a second call with the same dispatch id (a step retry after a commit)", async () => {
      vi.mocked(acquireDispatch).mockReturnValue(grant as never);
      const { d } = compose();
      expect(await d.reserve(INPUT)).toBe(true);
      expect(await d.reserve(INPUT)).toBe(true);
    });

    it("answers false when the reservation is refused, including at team capacity", async () => {
      vi.mocked(acquireDispatch).mockReturnValue({ ok: false, reason: "team_capacity", count: 1, cap: 1 } as never);
      const { d } = compose();
      expect(await d.reserve(INPUT)).toBe(false);
    });

    it("throws for a team with no mapping, so the step retries rather than refuses", async () => {
      const { d } = compose();
      await expect(async () => d.reserve({ ...INPUT, teamKey: "NOPE" })).rejects.toThrow(/no project mapping/);
      expect(acquireDispatch).not.toHaveBeenCalled();
    });
  });

  it("returns a service", () => {
    expect(createProductionPlanningRunServices(deps()).services).toHaveLength(1);
  });

  it("launch returns only the outcome and the run id as a string, never a token", async () => {
    const { input, d } = compose();
    const result = await d.launch(INPUT);
    expect(result).toEqual({ outcome: "accepted", jobId: "4242" });
    expect(JSON.stringify(result)).not.toContain("secret-gh-token");
    expect(vi.mocked(input.launchPlanningRun).mock.calls[0][0]).toMatchObject({ admissionGeneration: 3, dispatchId: "d-1", planningFieldValue: null });
    expect(vi.mocked(input.launchPlanningRun).mock.calls[0][0].onRejected).toBeUndefined();
    expect(updateJobRunId).toHaveBeenCalledWith(7, 4242);
  });

  it("launch maps a throw in the preparation to rejected", async () => {
    const { input, d } = compose({ preparePlanningLaunch: vi.fn().mockRejectedValue(new Error("boom")) as never });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await d.launch(INPUT)).toEqual({ outcome: "rejected" });
    expect(input.launchPlanningRun).not.toHaveBeenCalled();
  });

  it("launch lets a throw after the launch call propagate", async () => {
    const { d } = compose({ launchPlanningRun: vi.fn().mockRejectedValue(new Error("lost ack")) as never });
    await expect(d.launch(INPUT)).rejects.toThrow("lost ack");
  });

  it("launch with no run id has no jobId", async () => {
    const { d } = compose({ launchPlanningRun: vi.fn().mockResolvedValue({ outcome: "unknown" }) as never });
    expect(await d.launch(INPUT)).toEqual({ outcome: "unknown" });
    expect(updateJobRunId).not.toHaveBeenCalled();
  });

  it("launch overrides an empty scopeKey from findByKey (Jira) with the run's mapping key", async () => {
    provider.findByKey.mockResolvedValue({ ...issue, scopeKey: "" });
    const { input, d } = compose();
    await d.launch(INPUT);
    expect(vi.mocked(input.launchPlanningRun).mock.calls[0][0].issue.scopeKey).toBe(INPUT.teamKey);
    expect(vi.mocked(input.preparePlanningLaunch).mock.calls[0][0].issue.scopeKey).toBe(INPUT.teamKey);
  });

  it("launchSession overrides an empty scopeKey from findByKey (Jira) with the run's mapping key", async () => {
    provider.findByKey.mockResolvedValue({ ...issue, scopeKey: "" });
    const { input, d } = compose();
    await d.launch({ ...INPUT, backend: "fly-machines" });
    expect(vi.mocked(input.launchPlanningSession).mock.calls[0][0].issue.scopeKey).toBe(INPUT.teamKey);
  });

  it.each([undefined, "fly-machines"] as const)("launch (backend %s) reads the issue with the run's mapping key so Jira returns its description and custom fields", async (backend) => {
    const { d } = compose();
    await d.launch(backend ? { ...INPUT, backend } : INPUT);
    expect(provider.findByKey).toHaveBeenCalledWith(INPUT.issueIdentifier, INPUT.teamKey);
  });

  it.each(["fly-machines", "local-docker"] as const)("launch on %s calls launchPlanningSession with the held reservation and returns the machine id", async (backend) => {
    const { input, d } = compose();
    const result = await d.launch({ ...INPUT, backend, planningContext: { resolvedPlanningBranch: "dev", planningFieldValue: "dev", pastLessons: "guarded lessons" } });
    expect(result).toEqual({ outcome: "accepted", jobId: "m-1" });
    const args = vi.mocked(input.launchPlanningSession).mock.calls[0][0];
    expect(args).toMatchObject({ execPath: backend, resolvedPlanningBranch: "dev", planningFieldValue: "dev", pastLessons: "guarded lessons" });
    expect(args.reservation).toMatchObject({ dispatchId: "d-1", admission: { ok: true, admissionGeneration: 3 } });
    expect(input.launchPlanningRun).not.toHaveBeenCalled();
    expect(input.preparePlanningLaunch).not.toHaveBeenCalled();
  });

  // AII-2479: only a container launch is served, and it gets the Restate identity key to verify the orchestrator's call.
  it.each(["fly-machines", "local-docker"] as const)("launch on %s asks for serve mode with the identity key", async (backend) => {
    const { input, d } = compose({ restateIdentityKey: "publickeyv1_test" });
    await d.launch({ ...INPUT, backend });
    expect(vi.mocked(input.launchPlanningSession).mock.calls[0][0].serve).toEqual({ identityKey: "publickeyv1_test" });
  });

  it("launch on GitHub Actions asks for no serve mode", async () => {
    const { input, d } = compose({ restateIdentityKey: "publickeyv1_test" });
    await d.launch(INPUT);
    expect(input.launchPlanningSession).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(input.launchPlanningRun).mock.calls[0][0])).not.toContain("publickeyv1_test");
    expect(vi.mocked(input.launchPlanningRun).mock.calls[0][0]).not.toHaveProperty("serve");
  });

  describe("the serve readers and the result intake", () => {
    it("fly: reads the runner address and the machine state of the exact machine", async () => {
      vi.mocked(getMachineRunnerAddress).mockResolvedValue("http://m-1.vm.fly-app.internal:9080");
      vi.mocked(getMachine).mockResolvedValue({ id: "m-1", state: "started", events: [] } as never);
      const { d } = compose();
      const readers = d.runnerRegistration!({ ...INPUT, backend: "fly-machines" }, "m-1");
      expect(await readers.readUri()).toBe("http://m-1.vm.fly-app.internal:9080");
      expect(getMachineRunnerAddress).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
      expect(await readers.readContainerState()).toBe("started");
    });

    it("docker: reads the published port of the exact container", async () => {
      vi.mocked(readPublishedPort).mockResolvedValue(49152);
      vi.mocked(inspectLocalContainer).mockResolvedValue({ status: "running", running: true, exitCode: null } as never);
      const { d } = compose();
      const readers = d.runnerRegistration!({ ...INPUT, backend: "local-docker" }, "c-1");
      expect(await readers.readUri()).toBe("http://127.0.0.1:49152");
      expect(readPublishedPort).toHaveBeenCalledWith("c-1", 9080);
      expect(await readers.readContainerState()).toBe("started");
    });

    it("sends the result to the callback's lifecycle intake as a planning result of the dispatch, and fails when it is refused", async () => {
      const { d } = compose();
      const body = { phase: "planning", outcome: "success", comments: [{ body: "plan" }] } as never;
      vi.mocked(acceptRunnerCallResult).mockResolvedValueOnce({ status: 200, body: { ok: true } } as never);
      await d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body);
      expect(vi.mocked(acceptRunnerCallResult).mock.calls[0][1]).toEqual({ dispatchId: "d-1", issueId: "i-1", teamKey: "ENG", phase: "planning" });
      expect(vi.mocked(acceptRunnerCallResult).mock.calls[0][0].body).toBe(body);
      vi.mocked(acceptRunnerCallResult).mockResolvedValueOnce({ status: 503, body: { error: "unavailable" } } as never);
      await expect(d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body)).rejects.toThrow(/intake failed: 503/);
    });

    it("stores the study record as one planning-study step, also when the result is delivered twice", async () => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 7 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 200, body: { ok: true } } as never);
      const record = {
        calls: 2,
        list: "LIST",
        searches: [
          { query: "one", results: [{ iri: "kg:1", title: "Lesson 1" }] },
          { query: "two", results: [], failed: true },
        ],
      };
      const body = { phase: "planning", outcome: "success", comments: [], planningStudy: record } as never;
      const { d } = compose();
      await d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body);
      await d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body);
      const row = getStepRecord(7, "planning-study")!;
      expect(row).toMatchObject({ stepType: "custom", status: "completed" });
      expect(JSON.parse(row.inputsJson)).toEqual({});
      expect(JSON.parse(row.outputsJson)).toEqual(record);
      expect(getStepsByJobId(7).filter((r) => r.stepId === "planning-study")).toHaveLength(1);
    });

    it("redacts credential-shaped keys and truncates a long output string before storing", async () => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 8 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 200, body: { ok: true } } as never);
      const longTitle = "y".repeat(70_000);
      const body = {
        phase: "planning",
        outcome: "success",
        comments: [],
        planningStudy: {
          calls: 1,
          searches: [{ query: "q", results: [{ iri: "kg:1", title: longTitle }], machineNonce: "nested-nonce" }],
          machineNonce: "top-level-nonce",
        },
      } as never;
      await compose().d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body);
      const outputs = JSON.parse(getStepRecord(8, "planning-study")!.outputsJson) as Record<string, unknown>;
      expect(outputs.machineNonce).toBeUndefined();
      expect((outputs.searches as Array<Record<string, unknown>>)[0].machineNonce).toBeUndefined();
      const title = ((outputs.searches as Array<{ results: Array<{ title: string }> }>)[0].results[0].title);
      expect(title.length).toBeLessThan(longTitle.length);
      expect(title).toContain("[truncated:");
    });

    it.each([
      ["top-level", { calls: "two", searches: [] }],
      ["nested", { calls: 1, searches: [{ query: 1, results: [] }] }],
    ])("drops a malformed study record with one warning and still accepts the plan (%s)", async (_label, planningStudy) => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 9 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 200, body: { ok: true } } as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        const body = { phase: "planning", outcome: "success", comments: [], planningStudy } as never;
        await expect(compose().d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body)).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(getStepRecord(9, "planning-study")).toBeUndefined();
        // The body reaches the lifecycle intake unchanged.
        expect(vi.mocked(acceptRunnerCallResult).mock.calls[0][0].body).toBe(body);
      } finally {
        warn.mockRestore();
      }
    });

    it("drops extra fields at every level, including deeply nested and oversized ones, and stores only the declared record", async () => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 11 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 200, body: { ok: true } } as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // Deep enough that a recursive walk over it would overflow the stack, and an extra array past every bound.
        let deep: Record<string, unknown> = { leaf: true };
        for (let i = 0; i < 50_000; i++) deep = { child: deep };
        const body = {
          phase: "planning",
          outcome: "success",
          comments: [],
          planningStudy: {
            calls: 1,
            list: "LIST",
            searches: [{ query: "q", results: [{ iri: "kg:1", title: "T" }], extra: deep }],
            extra: deep,
            extraRows: Array.from({ length: 10_000 }, (_, i) => ({ iri: `kg:x${i}`, title: "x" })),
          },
        } as never;
        await expect(compose().d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body)).resolves.toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
        expect(JSON.parse(getStepRecord(11, "planning-study")!.outputsJson)).toEqual({
          calls: 1,
          list: "LIST",
          searches: [{ query: "q", results: [{ iri: "kg:1", title: "T" }] }],
        });
        // The body reaches the lifecycle intake unchanged.
        expect(vi.mocked(acceptRunnerCallResult).mock.calls[0][0].body).toBe(body);
      } finally {
        warn.mockRestore();
      }
    });

    it("turns a record-processing error into one warning and still accepts the plan", async () => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 12 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 200, body: { ok: true } } as never);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      try {
        // Reading a declared field throws, as an adversarial or corrupt object could; the plan must survive it.
        const planningStudy = { searches: [] as unknown[] };
        Object.defineProperty(planningStudy, "calls", { enumerable: true, get() { throw new Error("boom"); } });
        const body = { phase: "planning", outcome: "success", comments: [], planningStudy } as never;
        await expect(compose().d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body)).resolves.toBeUndefined();
        expect(warn).toHaveBeenCalledTimes(1);
        expect(getStepRecord(12, "planning-study")).toBeUndefined();
        expect(vi.mocked(acceptRunnerCallResult).mock.calls[0][0].body).toBe(body);
      } finally {
        warn.mockRestore();
      }
    });

    it("stores nothing when the lifecycle intake refuses the result", async () => {
      initStepLogTable();
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 10 } as never);
      vi.mocked(acceptRunnerCallResult).mockResolvedValue({ status: 503, body: { error: "unavailable" } } as never);
      const body = { phase: "planning", outcome: "success", comments: [], planningStudy: { calls: 1, searches: [] } } as never;
      await expect(compose().d.acceptRunnerResult!({ ...INPUT, backend: "fly-machines" }, body)).rejects.toThrow(/intake failed: 503/);
      expect(getStepRecord(10, "planning-study")).toBeUndefined();
    });
  });

  it.each(["fly-machines", "local-docker"] as const)("omits lessons when absent on %s", async (backend) => {
    const { input, d } = compose();
    await d.launch({ ...INPUT, backend });
    expect(vi.mocked(input.launchPlanningSession).mock.calls[0][0].pastLessons).toBeUndefined();
  });

  it("launch on a container backend passes a rejected or unknown outcome through, with no jobId", async () => {
    const { d } = compose({ launchPlanningSession: vi.fn().mockResolvedValue({ outcome: "unknown", executionMode: "fly-machines" }) as never });
    expect(await d.launch({ ...INPUT, backend: "fly-machines" })).toEqual({ outcome: "unknown" });
  });

  it("launch on a container backend maps a missing reservation to rejected", async () => {
    vi.mocked(readAdmission).mockReturnValue(null);
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { input, d } = compose();
    expect(await d.launch({ ...INPUT, backend: "fly-machines" })).toEqual({ outcome: "rejected" });
    expect(input.launchPlanningSession).not.toHaveBeenCalled();
  });

  describe("readStatus and stop on the container backends", () => {
    const fly = { ...INPUT, backend: "fly-machines" as const };
    const docker = { ...INPUT, backend: "local-docker" as const };

    it.each([["destroyed", "ended"], ["stopped", "ended"], ["started", "started"], ["starting", "unknown"], ["stopping", "unknown"]])(
      "fly state %s is %s", async (state, expected) => {
        vi.mocked(getMachine).mockResolvedValue({ id: "m-1", state } as never);
        expect(await compose().d.readStatus(fly, "m-1")).toBe(expected);
        expect(getMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
      });

    it("a fly 404 is ended and another error is unknown", async () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { d } = compose();
      vi.mocked(getMachine).mockRejectedValueOnce(new Error("Failed to get machine m-1 (404): not found"));
      expect(await d.readStatus(fly, "m-1")).toBe("ended");
      vi.mocked(getMachine).mockRejectedValueOnce(new Error("Failed to get machine m-1 (503): down"));
      expect(await d.readStatus(fly, "m-1")).toBe("unknown");
    });

    it("docker running is started, not running is ended", async () => {
      const { d } = compose();
      vi.mocked(inspectLocalContainer).mockResolvedValueOnce({ status: "running", running: true, exitCode: null });
      expect(await d.readStatus(docker, "c-1")).toBe("started");
      vi.mocked(inspectLocalContainer).mockResolvedValueOnce({ status: "exited", running: false, exitCode: 0 });
      expect(await d.readStatus(docker, "c-1")).toBe("ended");
    });

    it("docker No such container is ended; any other error is unknown", async () => {
      const { d } = compose();
      vi.mocked(inspectLocalContainer).mockRejectedValueOnce(new Error("Failed to inspect local Docker runner c-1: Error: No such container: c-1"));
      expect(await d.readStatus(docker, "c-1")).toBe("ended");
      vi.mocked(inspectLocalContainer).mockRejectedValueOnce(new Error("Cannot connect to the Docker daemon"));
      expect(await d.readStatus(docker, "c-1")).toBe("unknown");
    });

    it("stop destroys the exact machine and stops the exact container", async () => {
      const { d } = compose();
      expect(await d.stop(fly, "m-1")).toBe(true);
      expect(destroyMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
      expect(await d.stop(docker, "c-1")).toBe(true);
      expect(stopLocalContainer).toHaveBeenCalledWith("c-1");
    });
  });

  it.each([
    ["completed", "ended"], ["in_progress", "started"], ["queued", "unknown"], ["waiting", "unknown"],
  ])("readStatus maps %s to %s", async (status, expected) => {
    vi.mocked(getWorkflowRunStatus).mockResolvedValue({ status, conclusion: null, html_url: "" });
    const { d } = compose();
    expect(await d.readStatus(INPUT, "4242")).toBe(expected);
    expect(getWorkflowRunStatus).toHaveBeenCalledWith("gh-token", "Org", "repo", 4242);
  });

  it("readStatus maps an unavailable status to unknown", async () => {
    vi.mocked(getWorkflowRunStatus).mockResolvedValue(null);
    const { d } = compose();
    expect(await d.readStatus(INPUT, "4242")).toBe("unknown");
  });

  it("stop cancels the exact run", async () => {
    vi.mocked(cancelWorkflowRun).mockResolvedValue(true);
    const { d } = compose();
    expect(await d.stop(INPUT, "4242")).toBe(true);
    expect(cancelWorkflowRun).toHaveBeenCalledWith("gh-token", "Org", "repo", 4242);
  });

  it("release releases by dispatch id", async () => {
    const { d } = compose();
    await d.release("d-1", "finalized");
    expect(releaseByDispatchId).toHaveBeenCalledWith("d-1", "finalized");
  });

  describe("cleanup", () => {
    it("destroys the Fly machine by id", async () => {
      const { d } = compose();
      await d.cleanup({ ...INPUT, backend: "fly-machines" }, "m-9");
      expect(destroyMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-9");
      expect(removeLocalContainer).not.toHaveBeenCalled();
    });

    it("removes the local container by id", async () => {
      const { d } = compose();
      await d.cleanup({ ...INPUT, backend: "local-docker" }, "c-9");
      expect(removeLocalContainer).toHaveBeenCalledWith("c-9");
      expect(destroyMachine).not.toHaveBeenCalled();
    });

    it("does nothing on GitHub Actions", async () => {
      const { d } = compose();
      await d.cleanup(INPUT, "5000");
      expect(destroyMachine).not.toHaveBeenCalled();
      expect(removeLocalContainer).not.toHaveBeenCalled();
    });

    it("accepts a machine or container that is already gone", async () => {
      vi.mocked(destroyMachine).mockRejectedValueOnce(new Error("Failed to destroy machine m-9 (404): not found"));
      vi.mocked(removeLocalContainer).mockRejectedValueOnce(new Error("Failed to remove local Docker runner c-9: No such container: c-9"));
      const { d } = compose();
      await expect(d.cleanup({ ...INPUT, backend: "fly-machines" }, "m-9")).resolves.toBeUndefined();
      await expect(d.cleanup({ ...INPUT, backend: "local-docker" }, "c-9")).resolves.toBeUndefined();
    });

    it("throws any other failure so the step retries", async () => {
      vi.mocked(destroyMachine).mockRejectedValueOnce(new Error("Failed to destroy machine m-9 (500): boom"));
      const { d } = compose();
      await expect(d.cleanup({ ...INPUT, backend: "fly-machines" }, "m-9")).rejects.toThrow(/500/);
    });
  });

  describe("onOutcome", () => {
    it("reports the job row of the dispatch", async () => {
      const row = { id: 7, dispatchId: "d-1" };
      vi.mocked(getJobByDispatchId).mockReturnValue(row as never);
      const { d, input } = compose();
      await d.onOutcome("d-1");
      expect(input.reportTerminalJob).toHaveBeenCalledWith(row);
    });

    it("does nothing when there is no row", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(null);
      const { d, input } = compose();
      await d.onOutcome("d-1");
      expect(input.reportTerminalJob).not.toHaveBeenCalled();
    });

    it("lets a failure propagate so the step retries", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue({ id: 7 } as never);
      const { d } = compose({ reportTerminalJob: vi.fn().mockRejectedValue(new Error("notice failed")) });
      await expect(d.onOutcome("d-1")).rejects.toThrow("notice failed");
    });
  });

  describe("finishJob", () => {
    const row = { id: 7, issueId: "i-1", issueIdentifier: "ENG-1", teamKey: "ENG", dispatchId: "d-1", status: "dispatched", conclusion: null };
    // The park names the row's issue, so the breaker finds it once its dispatch rows are pruned.
    const SUBJECT = { project: "ENG", identifier: "ENG-1" };

    it.each(["never-started", "started", "timeout", "read-error", "deadline"])("keeps planning semantics for %s", async scenario => {
      vi.mocked(getJobByDispatchId).mockReturnValue({ ...row, executionMode: "fly-machines", machineId: "m-1" } as never);
      vi.mocked(machineNeverStarted).mockReturnValue(scenario === "never-started");
      vi.mocked(getMachine).mockResolvedValue({ id: "m-1" } as never);
      if (scenario === "timeout") vi.mocked(getMachine).mockRejectedValueOnce(new DOMException("Timed out", "AbortError"));
      if (scenario === "read-error") vi.mocked(getMachine).mockRejectedValueOnce(new Error("unreadable"));
      const { d } = compose();
      await d.finishJob("d-1", { kind: scenario === "deadline" ? "deadline" : "run_ended" });
      const conclusion = scenario === "deadline" ? "deadline_exceeded" : "ended_without_callback";
      expect(updateJobStatus).toHaveBeenCalledWith(7, scenario === "deadline" ? "timed_out" : "failed", conclusion);
      // Only a found cause re-closes the row, so the outcome step's own comment can name it.
      expect(vi.mocked(updateJobStatus).mock.calls.map((call) => call[2])).toEqual(
        scenario === "never-started" ? [conclusion, FLY_MACHINE_NEVER_STARTED] : [conclusion]);
      expect(parkIssue).toHaveBeenCalledWith("i-1", "planning", conclusion, SUBJECT);
      if (scenario === "deadline") expect(getMachine).not.toHaveBeenCalled();
      else expect(getMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1", 10_000);
      const cause = scenario === "never-started" ? "Fly removed the machine before it started" :
        scenario === "deadline" ? "the run deadline passed before a planning result arrived" : "the run ended with no planning result";
      expect(provider.markPlanningFailed).toHaveBeenCalledWith("i-1", "ENG",
        cause + ". The issue is parked and will not be retried by itself. " +
        (scenario === "never-started" ? FLY_MACHINE_NEVER_STARTED_REMEDIATION + " " : "") +
        "Next: press Unpark at /admin#runners, then set the status to `Ready` (Jira) or keep the AI-Implement label (Linear).");
    });

    it.each([true, false])("names a failed GitHub App token step on a GitHub Actions run (failed=%s)", async (failed) => {
      vi.mocked(getJobByDispatchId).mockReturnValue({ ...row, executionMode: "github-actions", runId: 55 } as never);
      if (failed) vi.mocked(getFailedRunStepJob).mockResolvedValueOnce({ jobName: "plan", htmlUrl: null });
      const send = await recordRechecks();
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      // Planning closes and parks first, before any network read, and then the row takes the cause the read found.
      expect(parkIssue).toHaveBeenCalledWith("i-1", "planning", "ended_without_callback", SUBJECT);
      expect(vi.mocked(updateJobStatus).mock.calls.map((call) => call[2])).toEqual(
        failed ? ["ended_without_callback", APP_TOKEN_STEP_FAILED] : ["ended_without_callback"]);
      expect(getFailedRunStepJob).toHaveBeenCalledWith("gh-token", expect.any(String), expect.any(String), 55, APP_TOKEN_STEP);
      const reason = vi.mocked(provider.markPlanningFailed).mock.calls[0][2];
      expect(reason.includes(APP_TOKEN_STEP_FAILED_REMEDIATION)).toBe(failed);
      expect(reason.startsWith("GitHub Actions could not create the run's GitHub App token")).toBe(failed);
      expect(send.mock.calls).toEqual(failed ? [[{ id: "github.target-secrets", project: "ENG", cause: "token-step" }]] : []);
      if (failed) expect(warn).toHaveBeenCalledWith(expect.stringContaining("github.target-secrets"));
    });

    // A row this step re-closed with the cause it found is still its own, so a retry finishes the comment it owes.
    it.each([FLY_MACHINE_NEVER_STARTED, APP_TOKEN_STEP_FAILED])("retries the handling of a row it closed as %s", async (conclusion) => {
      vi.mocked(getJobByDispatchId).mockReturnValue({ ...row, status: "failed", conclusion, executionMode: "github-actions", runId: 55 } as never);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      expect(provider.markPlanningFailed).toHaveBeenCalledOnce();
    });

    it("does nothing for a row the callback already closed", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue({ ...row, status: "completed" } as never);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      expect(updateJobStatus).not.toHaveBeenCalled();
      expect(remediateFailedJob).not.toHaveBeenCalled();
    });

    it("does nothing when there is no row", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(null);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      expect(remediateFailedJob).not.toHaveBeenCalled();
    });

    it("closes an in-flight row as failed, parks the issue, and writes the tracker failure once", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(row as never);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      expect(updateJobStatus).toHaveBeenCalledWith(7, "failed", "ended_without_callback");
      expect(parkIssue).toHaveBeenCalledWith("i-1", "planning", "ended_without_callback", SUBJECT);
      expect(provider.markPlanningFailed).toHaveBeenCalledWith("i-1", "ENG", expect.stringContaining("Unpark"));
      expect(markJobFailureCommented).toHaveBeenCalledWith(7);
      expect(remediateFailedJob).not.toHaveBeenCalled();
      expect(provider.clearWorkingState).not.toHaveBeenCalled();
    });

    it("closes an in-flight row as operator_cancelled after an invocation cancel, clears the working state, and runs no failure handling", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(row as never);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "cancelled" });
      expect(updateJobStatus).toHaveBeenCalledWith(7, "failed", "operator_cancelled");
      expect(remediateFailedJob).not.toHaveBeenCalled();
      // The planning label is cleared, so the ticket does not stay blocked in `AI-Planning`.

      expect(provider.clearWorkingState).toHaveBeenCalledWith(expect.anything(), expect.anything(), "planning");      expect(provider.clearWorkingState).toHaveBeenCalledTimes(1);
    });

    it("skips the tracker write on a retry when the failure comment is already recorded", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(
        { ...row, status: "failed", conclusion: "ended_without_callback", failureCommentedAt: 2_000 } as never,
      );
      const { d } = compose();
      await d.finishJob("d-1", { kind: "run_ended" });
      expect(parkIssue).toHaveBeenCalledTimes(1);
      expect(provider.markPlanningFailed).not.toHaveBeenCalled();
    });

    it("closes an in-flight row as timed_out at a deadline and parks it", async () => {
      vi.mocked(getJobByDispatchId).mockReturnValue(row as never);
      const { d } = compose();
      await d.finishJob("d-1", { kind: "deadline" });
      expect(updateJobStatus).toHaveBeenCalledWith(7, "timed_out", "deadline_exceeded");
      expect(parkIssue).toHaveBeenCalledWith("i-1", "planning", "deadline_exceeded", SUBJECT);
    });

    it("does not throw when the tracker write fails, and leaves the failure comment unrecorded", async () => {
      provider.markPlanningFailed.mockRejectedValueOnce(new Error("tracker down"));
      vi.mocked(getJobByDispatchId).mockReturnValue(row as never);
      const { d } = compose();
      await expect(d.finishJob("d-1", { kind: "run_ended" })).resolves.toBeUndefined();
      expect(parkIssue).toHaveBeenCalledTimes(1);
      expect(markJobFailureCommented).not.toHaveBeenCalled();
    });
  });
});

describe("findExistingRun reads the Fly sessions app live (AII-1237)", () => {
  it("uses the new app after a change, with no rebuild", async () => {
    const listMachinesMock = vi.mocked(listMachines);
    listMachinesMock.mockReset();
    listMachinesMock.mockResolvedValue([] as never);
    vi.mocked(getJobByDispatchId).mockReturnValue(null);
    let app = "first-app";
    const find = createPlanningFindExistingRun({ getMapping, getToken: async () => "tok", getFlySessions: () => ({ token: "t", app }) });
    const input: PlanningRunInput = { ...INPUT, backend: "fly-machines" };
    await find(input, DISPATCHED_AT);
    app = "second-app";
    await find(input, DISPATCHED_AT);
    expect(listMachinesMock.mock.calls.map((c) => c[1])).toEqual(["first-app", "second-app"]);
    vi.mocked(getJobByDispatchId).mockReset();
  });
});
