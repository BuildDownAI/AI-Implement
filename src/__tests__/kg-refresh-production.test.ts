import { setOrchestratorSetting } from "../orchestrator-settings.js";
import { KG_BASE_RUN_KEY } from "../kg-refresh-source.js";
// Unit tests for the kg-refresh production composer and ingress client (AII-895).
// No Docker and no Restate runtime: the services are only constructed, the GHA dispatch
// is exercised against a mocked postWorkflowDispatch, and the client against a faked fetch.
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __clearWorkflowProbeCacheForTests } from "../workflow-probe.js";
import { makeAppConfig, makeScopedInstallationToken } from "./helpers/builders.js";
import { fakeFetch, hangUntilAborted, type Reply, type Routes } from "./helpers/fake-fetch.js";
import { githubFile } from "./helpers/replies/github.js";
import { testDb } from "./helpers/test-db.js";

const postWorkflowDispatch = vi.fn();
vi.mock("../github.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../github.js")>()),
  postWorkflowDispatch: (...args: unknown[]) => postWorkflowDispatch(...args),
}));
const destroyMachine = vi.fn(async (..._args: unknown[]) => {});
const stopMachine = vi.fn(async (..._args: unknown[]) => {});
const getMachine = vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ state: "started" }));
vi.mock("../fly-machines.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../fly-machines.js")>()),
  destroyMachine: (...args: unknown[]) => destroyMachine(...args),
  stopMachine: (...args: unknown[]) => stopMachine(...args),
  getMachine: (...args: unknown[]) => getMachine(...args),
}));
const inspectLocalContainer = vi.fn(async (_id: string): Promise<{ running: boolean }> => ({ running: true }));
const stopLocalContainer = vi.fn(async (_id: string) => {});
vi.mock("../local-docker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../local-docker.js")>()),
  stopLocalContainer: (id: string) => stopLocalContainer(id),
  inspectLocalContainer: (id: string) => inspectLocalContainer(id),
}));
const capturedWorkflowDeps: { current?: import("../restate/kg-refresh-workflow.js").KgRefreshWorkflowDependencies } = {};
vi.mock("../restate/kg-refresh-workflow.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../restate/kg-refresh-workflow.js")>();
  return {
    ...actual,
    createKgRefreshWorkflow: (deps: never) => {
      capturedWorkflowDeps.current = deps;
      return actual.createKgRefreshWorkflow(deps);
    },
  };
});
const capturedScheduleDeps: { current?: import("../restate/pipeline-schedule.js").PipelineScheduleDeps } = {};
vi.mock("../restate/pipeline-schedule.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../restate/pipeline-schedule.js")>();
  return {
    ...actual,
    createPipelineSchedule: (deps: import("../restate/pipeline-schedule.js").PipelineScheduleDeps) => {
      capturedScheduleDeps.current = deps;
      return actual.createPipelineSchedule(deps);
    },
  };
});
const appendLogIfAbsent = vi.fn((_entry: unknown) => 1);
vi.mock("../log.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../log.js")>()),
  appendLogIfAbsent: (entry: unknown) => appendLogIfAbsent(entry),
}));
vi.mock("../repo-image.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../repo-image.js")>()),
  resolveRunnerImageForDispatch: vi.fn(async () => "runner:test"),
}));
const resolvedPath = { current: "github-actions" };
vi.mock("../runner-mode.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../runner-mode.js")>()),
  getKgExecutionMode: (flyConfigured = false) =>
    kgSetting.current ?? { mode: flyConfigured ? "fly-machines" : "github-actions", source: "default" },
  getRunnerMode: () => ({ mode: runnerMode.current, source: runnerMode.current === "default" ? "default" : "db" }),
}));
const runnerMode = { current: "default" };
const kgSetting: { current: { mode: "github-actions" | "fly-machines"; source: "db" | "env" | "default" } | null } = { current: null };
const kgMappingSize: { current: { machineCpus?: number; machineMemoryMb?: number } } = { current: {} };
/** `null` keeps the customer fixture mapping; a test that needs another set replaces it. */
const kgMappings: { current: Record<string, { owner: string; repo: string; dependencyTokenScope?: string }> | null } = { current: null };
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getMappings: () => kgMappings.current ?? ({ AII: { owner: "acme", repo: "kg", dependencyTokenScope: "installation", ...kgMappingSize.current } }),
}));

import {
  createKgFindRunByTitle,
  createKgRefreshDispatch,
  createKgRefreshIngressClient,
  createProductionKgRefreshServices,
  deriveMachineNonce,
  launchKeptMachine,
  type KeptMachineFly,
  resolveKgExecutionMode,
  type KgRefreshProductionInput,
} from "../restate/kg-refresh-production.js";
import { buildKgRefreshRunConfig, decodeRunConfig, decodeTrustedRunConfig } from "../run-config.js";
import { verifyRunToken } from "../runner-tokens.js";

function makeKeptFly(): KeptMachineFly {
  return {
    createMachine: vi.fn(async () => ({ id: "m-1" })),
    getMachine: vi.fn(async () => ({ state: "stopped" })),
    listMachines: vi.fn(async () => []),
    updateMachine: vi.fn(async () => ({})),
    startMachine: vi.fn(async () => ({})),
  } as unknown as KeptMachineFly;
}

function makeInput(overrides: Partial<KgRefreshProductionInput> = {}): KgRefreshProductionInput {
  const noop = vi.fn();
  return {
    kgSourceRepo: "acme/kg",
    config: makeAppConfig({
      runnerCallbackBaseUrl: "https://orch.example", runnerTokenSecret: "secret",
      flySessionsToken: "fly-token", flySessionsApp: "fly-app",
    }),
    mintToken: vi.fn(async () => makeScopedInstallationToken()),
    fetchTarball: noop as never,
    fetchDefaultBranch: vi.fn(async () => "main"),
    fetchSnapshotCommitSha: vi.fn(async () => null),
    materialize: vi.fn(async () => {}),
    mcpToolCall: vi.fn(async () => ({})),
    sidecar: { restart: vi.fn(async () => {}) },
    postPrCommentFn: noop as never,
    postOrUpdateStickyCommentFn: noop as never,
    setCommitStatusFn: noop as never,
    mergePullRequestFn: noop as never,
    closePullRequestFn: noop as never,
    getPullRequestStateFn: noop as never,
    deleteBranchFn: noop as never,
    getInstallationToken: vi.fn(async () => "gh-token"),
    getScopedInstallationToken: vi.fn(async () => makeScopedInstallationToken({ token: "scoped-gh-token" })),
    resolveRunnerImage: vi.fn(async () => "runner:test"),
    postWorkflowDispatch: ((...args: unknown[]) => postWorkflowDispatch(...args)) as never,
    keptMachineFly: () => makeKeptFly(),
    startLocalRunnerContainer: vi.fn(async () => ({ containerId: "c-1" })) as never,
    resolveExecutionMode: () => resolvedPath.current,
    updateJobStatus: noop,
    getWorkflowRunStatus: vi.fn(async () => ({ status: "completed", conclusion: "success" })),
    findRunByTitle: vi.fn(async () => null),
    cancelWorkflowRun: vi.fn(async () => true),
    persistLastRefresh: noop,
    handleKgRefreshOutcome: noop,
    isDeployHeld: () => false,
    readStatusRecord: () => null,
    runPreflight: vi.fn(async () => ({ ok: true, checkedAt: 1, results: [] })),
    ...overrides,
  };
}

/** The envelope the workflow's `envelope` step journals, built the way the production composition builds it. */
function envelopeFor(run: { dryRun?: boolean; kgSourceRef?: string }) {
  return buildKgRefreshRunConfig({
    kgSourceRepo: "acme/kg", issueIdentifier: "KG-REFRESH · t-1", runnerCallbackUrl: "https://orch.example",
    dependencyTokenScope: "installation", ...run,
  });
}

const dispatchInput = {
  envelope: envelopeFor({ kgSourceRef: "feature/x" }),
  tokens: { runToken: "rt", progressToken: "pt", publicationToken: "pub" },
  dispatchId: "d-workflow",
  machineId: null,
  jobTimeoutMinutes: 240 as number | null,
  machineNonce: null as string | null,
  /** What the workflow's `reserve` step resolved; the tests steer it through `resolvedPath`. */
  get executionMode() { return resolvedPath.current; },
  machine: { cpuKind: "performance" as const, cpus: 2, memoryMb: 8192, idleTimeoutMs: 604800000 },
};

/** The KG repo's dispatch workflow as sync writes it, which a GitHub Actions dispatch probes for its inputs. */
const WORKFLOW_FILE = "GET /repos/acme/kg/contents/.github/workflows/claude-implement.yml" as const;
const syncedWorkflow = githubFile(fs.readFileSync(path.join(__dirname, "../../workflows/claude-implement.yml"), "utf8"));

beforeEach(() => {
  postWorkflowDispatch.mockReset();
  resolvedPath.current = "github-actions";
  kgMappings.current = null;
  __clearWorkflowProbeCacheForTests();
  fakeFetch({ [WORKFLOW_FILE]: syncedWorkflow }).install();
});

describe("createProductionKgRefreshServices", () => {
  it("returns the KgRepo and KgRefresh services and the nine tool deps", () => {
    const { services, toolDeps } = createProductionKgRefreshServices(makeInput());
    expect(services.map((s) => s.name)).toEqual(["KgRepo", "FlyMachineProfile", "GhaRunProfile", "KgRefresh", "PipelineSchedule", "KgSidecarHealth"]);
    expect(Object.keys(toolDeps).sort()).toEqual([
      "callbackConfigured", "freeBytes", "isDeployHeld", "kgSourceRepo", "mappingExists",
      "persistPreflightFailure", "readServedStamp", "readStatusRecord", "runPreflight",
    ]);
    expect(toolDeps.callbackConfigured()).toBe(true);
    expect(toolDeps.mappingExists()).toBe(true);
  });

  it("gives the workflow the status tool's served-stamp reader", () => {
    const { toolDeps } = createProductionKgRefreshServices(makeInput());
    expect(capturedWorkflowDeps.current!.readServedStamp).toBe(toolDeps.readServedStamp);
  });

  it("leaves every test-only workflow hook unset", () => {
    createProductionKgRefreshServices(makeInput());
    const deps = capturedWorkflowDeps.current!;
    expect(deps.afterStageCommitted).toBeUndefined();
    expect(deps.bootstrapDeadlineMs).toBeUndefined();
    expect(deps.totalDeadlineMs).toBeUndefined();
    expect(deps.watchIntervalMs).toBeUndefined();
    expect(deps.dispatchRetryInitialIntervalMs).toBeUndefined();
  });

  it("passes the identity-key serve input and every dependency a marked run needs (AII-2532)", () => {
    createProductionKgRefreshServices(makeInput({ restateIdentityKey: "publickeyv1_test" }));
    const deps = capturedWorkflowDeps.current!;
    expect(deps.serve).toEqual({ identityKey: "publickeyv1_test" });
    expect(deps.runnerRegistration).toBeTypeOf("function");
    expect(deps.removeRunnerDeployment).toBeTypeOf("function");
    expect(deps.kgRefreshReportFrom).toBeTypeOf("function");
    expect(deps.markStarted).toBeTypeOf("function");
    // The conversion is the callback's own, with its `partCounts` rule.
    expect(deps.kgRefreshReportFrom!({ phase: "kg-refresh", outcome: "success", comments: [], partCounts: { a: 1 } } as never))
      .toMatchObject({ ok: true, report: { ok: true, partCounts: { a: 1 } } });
    expect(deps.kgRefreshReportFrom!({ phase: "kg-refresh", outcome: "success", comments: [], partCounts: { a: -1 } } as never))
      .toEqual({ ok: false, error: "invalid_part_counts" });
  });

  it("omits the serve input without an identity key", () => {
    createProductionKgRefreshServices(makeInput());
    expect(capturedWorkflowDeps.current!.serve).toBeUndefined();
  });

  it("persists a failed preflight as a preflight-gate outcome", () => {
    const persistLastRefresh = vi.fn();
    const { toolDeps } = createProductionKgRefreshServices(makeInput({ persistLastRefresh }));
    toolDeps.persistPreflightFailure({ ok: false, checkedAt: 5, results: [{ repo: "acme/kg", grant: "contents", ok: false, status: 403 }] });
    expect(persistLastRefresh).toHaveBeenCalledWith(expect.objectContaining({ ok: false, at: 5, gate: "preflight" }));
  });
});

describe("mintRunTokens", () => {
  it("mints result, progress, and a KG-repo-bound publication token sharing one dispatch id and expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-30T00:00:00Z"));
    try {
      createProductionKgRefreshServices(makeInput());
      const tokens = capturedWorkflowDeps.current!.mintRunTokens({ dispatchId: "d-mint", ttlSeconds: 600 });
      const claims = (token: string, audience: "result" | "progress" | "publication") => {
        const verified = verifyRunToken(token, "secret", audience, { consume: false });
        if (!verified.ok) throw new Error(`token for ${audience} did not verify: ${verified.reason}`);
        return verified.claims;
      };
      const result = claims(tokens.runToken, "result");
      const progress = claims(tokens.progressToken, "progress");
      const publication = claims(tokens.publicationToken, "publication");
      expect(publication).toMatchObject({ audience: "publication", phase: "kg-refresh", repository: "acme/kg", dispatchId: "d-mint" });
      expect(publication.exp).toBe(result.exp);
      expect(publication.exp).toBe(progress.exp);
      expect(publication.dispatchId).toBe(result.dispatchId);
      expect(publication.dispatchId).toBe(progress.dispatchId);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is idempotent across processes: minting twice for one dispatch id succeeds", () => {
    createProductionKgRefreshServices(makeInput());
    const mint = capturedWorkflowDeps.current!.mintRunTokens;
    mint({ dispatchId: "d-twice", ttlSeconds: 600 });
    const second = mint({ dispatchId: "d-twice", ttlSeconds: 600 });
    expect(verifyRunToken(second.runToken, "secret", "result", { consume: false }).ok).toBe(true);
  });
});

describe("onOutcome", () => {
  it("forwards a stale-snapshot outcome as no-new-data whatever the runner's failureReason says", async () => {
    const handleKgRefreshOutcome = vi.fn(async () => {});
    createProductionKgRefreshServices(makeInput({ handleKgRefreshOutcome }));
    await capturedWorkflowDeps.current!.onOutcome("no-new-data", { ok: true, detail: "runner says something else" } as never, { failureCode: "KG_SNAPSHOT_STALE", dispatchId: "d1" });
    expect(handleKgRefreshOutcome).toHaveBeenCalledWith("no-new-data", { failureCode: "KG_SNAPSHOT_STALE", dispatchId: "d1" });
  });

  it("forwards a timeout with timedOut and the code", async () => {
    const handleKgRefreshOutcome = vi.fn(async () => {});
    createProductionKgRefreshServices(makeInput({ handleKgRefreshOutcome }));
    await capturedWorkflowDeps.current!.onOutcome("failure", { ok: false, detail: "late" } as never, { failureCode: "bootstrap_timeout", timedOut: true, dispatchId: "d2" });
    expect(handleKgRefreshOutcome).toHaveBeenCalledWith("failure", { failureCode: "bootstrap_timeout", failureReason: "late", timedOut: true, dispatchId: "d2" });
  });

  it("forwards operator_cancelled as the failure code", async () => {
    const handleKgRefreshOutcome = vi.fn(async () => {});
    createProductionKgRefreshServices(makeInput({ handleKgRefreshOutcome }));
    await capturedWorkflowDeps.current!.onOutcome("failure", { ok: false, detail: "cancelled by operator" } as never, { failureCode: "operator_cancelled" });
    expect(handleKgRefreshOutcome).toHaveBeenCalledWith("failure", expect.objectContaining({ failureCode: "operator_cancelled" }));
  });

  it("resolves only after the outcome handler resolves", async () => {
    let release!: () => void;
    const handleKgRefreshOutcome = vi.fn(() => new Promise<void>((r) => { release = r; }));
    createProductionKgRefreshServices(makeInput({ handleKgRefreshOutcome }));
    let settled = false;
    const p = Promise.resolve(capturedWorkflowDeps.current!.onOutcome("failure", { ok: false, detail: "x" } as never, {})).then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 0));
    expect(settled).toBe(false);
    release();
    await p;
    expect(settled).toBe(true);
  });

  it("rejects when the outcome handler rejects, so the workflow step can retry", async () => {
    const handleKgRefreshOutcome = vi.fn(async () => { throw new Error("boom"); });
    createProductionKgRefreshServices(makeInput({ handleKgRefreshOutcome }));
    await expect(capturedWorkflowDeps.current!.onOutcome("failure", { ok: false, detail: "x" } as never, {})).rejects.toThrow("boom");
  });
});

describe("recordDispatchRow idempotency", () => {
  it("goes through appendLogIfAbsent and writes each column from the journaled record", () => {
    appendLogIfAbsent.mockReset().mockReturnValue(9);
    createProductionKgRefreshServices(makeInput());
    const deps = capturedWorkflowDeps.current!;
    const record = { dispatchId: "d-idem", issueId: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", executionMode: "fly-machines" } as const;
    deps.recordDispatchRow(record);
    deps.recordDispatchRow(record);
    expect(appendLogIfAbsent).toHaveBeenCalledTimes(2);
    expect(appendLogIfAbsent).toHaveBeenCalledWith({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-idem", executionMode: "fly-machines", repo: "acme/kg" });
  });
});

describe("dispatch_log job row lifecycle", () => {
  it("closes the row on a fresh composer that never saw recordDispatchRow (restart replay)", () => {
    const updateJobStatus = vi.fn();
    const findJobId = vi.fn((id: string) => (id === "d-1" ? 42 : undefined));
    createProductionKgRefreshServices(makeInput({ updateJobStatus, findJobId }));
    capturedWorkflowDeps.current!.closeJobLog("d-1", "completed");
    expect(updateJobStatus).toHaveBeenCalledWith(42, "completed", undefined);
    capturedWorkflowDeps.current!.closeJobLog("unknown", "failed");
    expect(updateJobStatus).toHaveBeenCalledTimes(1);
  });
});

describe("resolveDispatchRecord", () => {
  it.each(["github-actions", "fly-machines", "local-docker"])("builds the row record with the resolved execution mode %s and does no store I/O", (mode) => {
    resolvedPath.current = mode;
    appendLogIfAbsent.mockClear();
    createProductionKgRefreshServices(makeInput());
    expect(capturedWorkflowDeps.current!.resolveDispatchRecord("d-3")).toEqual({
      dispatchId: "d-3", issueId: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", executionMode: mode,
    });
    expect(appendLogIfAbsent).not.toHaveBeenCalled();
  });
});

describe("fly dispatch without a Fly sessions app (AII-1130)", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["no app", { flySessionsToken: "fly-token", flySessionsApp: null }],
    ["no token", { flySessionsToken: null, flySessionsApp: "fly-app" }],
    ["neither", { flySessionsToken: null, flySessionsApp: null }],
  ])("rejects without launching a machine (%s)", async (_label, fly) => {
    resolvedPath.current = "fly-machines";
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const createMachine = vi.fn(async () => ({ id: "m-1" }));
    const input = makeInput({ keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly) });
    const result = await createKgRefreshDispatch({ ...input, config: { ...input.config, ...fly } })({ ...dispatchInput, machineNonce: "n" });
    expect(result).toMatchObject({ outcome: "rejected", jobId: null, executionMode: "fly-machines" });
    expect(createMachine).not.toHaveBeenCalled();
    expect(err).toHaveBeenCalledWith(expect.stringContaining("FLY_SESSIONS_TOKEN + FLY_SESSIONS_APP are not configured"));
  });

  it("dispatches when both are set", async () => {
    resolvedPath.current = "fly-machines";
    const createMachine = vi.fn(async () => ({ id: "m-1" }));
    const result = await createKgRefreshDispatch(makeInput({ keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly) }))({ ...dispatchInput, machineNonce: "n" });
    expect(result.outcome).toBe("accepted");
    expect(createMachine).toHaveBeenCalledTimes(1);
  });
});

describe("non-GHA dispatch", () => {
  it("Fly dispatch boots on the stamped image when the resolver has no explicit answer", async () => {
    resolvedPath.current = "fly-machines";
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", "registry.fly.io/ai-implement-sessions:deployment-abc");
    try {
      const createMachine = vi.fn(async (_config: unknown) => ({ id: "m-1" }));
      const input = makeInput({
        resolveRunnerImage: vi.fn(async () => undefined),
        keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly),
      });
      await createKgRefreshDispatch(input)({ ...dispatchInput, machineNonce: "n" });
      const config = createMachine.mock.calls[0]![0] as { config: { image: string } };
      expect(config.config.image).toBe("registry.fly.io/ai-implement-sessions:deployment-abc");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("passes the workflow's dispatch id through to the Fly machine config", async () => {
    resolvedPath.current = "fly-machines";
    const createMachine = vi.fn(async (_config: unknown) => ({ id: "m-1" }));
    const result = await createKgRefreshDispatch(makeInput({ keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly) }))({ ...dispatchInput, machineNonce: "n" });
    expect(JSON.stringify(createMachine.mock.calls[0][0])).toContain("d-workflow");
    expect(result).toMatchObject({ outcome: "accepted", jobId: "m-1", executionMode: "fly-machines" });
  });

  it("rejects an unknown execution mode without throwing and without calling a backend", async () => {
    const input = makeInput();
    const result = await createKgRefreshDispatch(input)({ ...dispatchInput, executionMode: "carrier-pigeon" });
    expect(result).toEqual({ outcome: "rejected", jobId: null, executionMode: "carrier-pigeon", reason: "unknown execution mode carrier-pigeon" });
    expect(postWorkflowDispatch).not.toHaveBeenCalled();
    expect(input.startLocalRunnerContainer).not.toHaveBeenCalled();
  });
});

describe("stopMachineRun wiring", () => {
  beforeEach(() => { destroyMachine.mockClear(); stopLocalContainer.mockClear(); });

  it("destroys the Fly machine with the sessions token and app", async () => {
    createProductionKgRefreshServices(makeInput());
    await expect(capturedWorkflowDeps.current!.stopMachineRun("fly-machines", "m-1")).resolves.toBe(true);
    expect(destroyMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
    expect(stopLocalContainer).not.toHaveBeenCalled();
  });

  it("stops, not destroys, a kept Fly machine", async () => {
    stopMachine.mockClear();
    createProductionKgRefreshServices(makeInput());
    await expect(capturedWorkflowDeps.current!.stopMachineRun("fly-machines", "m-1", true)).resolves.toBe(true);
    expect(stopMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
    expect(destroyMachine).not.toHaveBeenCalled();
  });

  it("stops the local container", async () => {
    createProductionKgRefreshServices(makeInput());
    await expect(capturedWorkflowDeps.current!.stopMachineRun("local-docker", "c-1")).resolves.toBe(true);
    expect(stopLocalContainer).toHaveBeenCalledWith("c-1");
    expect(destroyMachine).not.toHaveBeenCalled();
  });

  it("rejects a Fly stop without the sessions token, and ignores an unknown mode", async () => {
    const input = makeInput();
    createProductionKgRefreshServices({ ...input, config: { ...input.config, flySessionsToken: null, flySessionsApp: null } });
    await expect(capturedWorkflowDeps.current!.stopMachineRun("fly-machines", "m-1")).rejects.toThrow(/not configured/);
    await expect(capturedWorkflowDeps.current!.stopMachineRun("other", "x")).resolves.toBe(false);
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(stopLocalContainer).not.toHaveBeenCalled();
  });

  it("surfaces a local container id from the dispatch as the job id", async () => {
    resolvedPath.current = "local-docker";
    const result = await createKgRefreshDispatch(makeInput())({ ...dispatchInput, machineNonce: "n" });
    expect(result.jobId).toBe("c-1");
  });
});

describe("the dispatch closure writes nothing", () => {
  it("passes the derived nonce to the Fly sender and returns the machine id and URL without it", async () => {
    resolvedPath.current = "fly-machines";
    const createMachine = vi.fn(async (_config: unknown) => ({ id: "m-1" }));
    const result = await createKgRefreshDispatch(makeInput({ keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly) }))({ ...dispatchInput, machineNonce: "nonce-secret" });
    expect(JSON.stringify(createMachine.mock.calls[0][0])).toContain("nonce-secret");
    expect(JSON.stringify(result)).not.toContain("nonce-secret");
    expect(result.jobId).toBe("m-1");
    expect(result.runUrl).toBe("https://fly.io/apps/fly-app/machines/m-1");
  });

  it("returns the GHA run id and URL for the workflow to project", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 99, runUrl: "https://gh/run/99" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(result).toMatchObject({ runId: 99, runUrl: "https://gh/run/99", jobId: "99", executionMode: "github-actions" });
  });
});

describe("buildEnvelope", () => {
  it.each([false, true])("reads the current sources document at envelope time (base=%s)", async base => {
    await testDb({ mode: "memory" });
    const source = base ? { mode: "base" as const, runRepo: KG_BASE_RUN_KEY, kgNamespace: "https://kg/", kgGraphName: "graph", kgStardogDb: "database" } : undefined;
    createProductionKgRefreshServices(makeInput({ source }));
    const record = { dispatchId: "sources", issueId: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", executionMode: "fly-machines" } as const;
    const build = () => capturedWorkflowDeps.current!.buildEnvelope({ triggerId: "sources" }, "KG", record);
    expect(build()).not.toHaveProperty("kgSourcesYml");
    for (const document of ["namespace: https://one/\n", "# café\nnamespace: https://two/\n"]) {
      setOrchestratorSetting("kgSourcesYml", document);
      expect(build().kgSourcesYml).toBe(document);
    }
    for (const empty of ["", null]) {
      setOrchestratorSetting("kgSourcesYml", empty);
      expect(build()).not.toHaveProperty("kgSourcesYml");
    }
  });

  it("builds the envelope from the run input, the mapping's token scope and the callback URL", () => {
    createProductionKgRefreshServices(makeInput());
    const envelope = capturedWorkflowDeps.current!.buildEnvelope(
      { triggerId: "t-1", dryRun: true, kgSourceRef: "pr-head", acceptNewBaseline: true, actorEmail: "a@b" },
      "KG-REFRESH · t-1",
    );
    expect(envelope).toEqual({
      v: 1,
      issue: { id: "kg-refresh", identifier: "KG-REFRESH · t-1", title: "KG ingest", description: "" },
      runnerPhase: "kg-refresh",
      kgSourceRepo: "acme/kg",
      runnerCallbackUrl: "https://orch.example",
      dependencyTokenScope: "installation",
      kgDryRun: true,
      kgSourceRef: "pr-head",
    });
    expect(envelope).not.toHaveProperty("kgAccept" + "NewBaseline");
    expect(envelope).not.toHaveProperty("kgBaseline" + "Actor");
  });

  it("omits the token scope from a customer-mode envelope when the KG mapping has none", () => {
    kgMappings.current = { AII: { owner: "acme", repo: "kg" } };
    createProductionKgRefreshServices(makeInput());
    expect(capturedWorkflowDeps.current!.buildEnvelope({ triggerId: "t-1" }, "KG")).not.toHaveProperty("dependencyTokenScope");
  });
});

describe("deriveMachineNonce", () => {
  it("is deterministic for one (secret, dispatchId, attempt), differs across attempts, and is 32 hex characters", () => {
    const a = deriveMachineNonce("secret", "d-1", 1);
    expect(deriveMachineNonce("secret", "d-1", 1)).toBe(a);
    expect(a).toMatch(/^[0-9a-f]{32}$/);
    expect(deriveMachineNonce("secret", "d-1", 2)).not.toBe(a);
    expect(deriveMachineNonce("secret", "d-2", 1)).not.toBe(a);
    expect(deriveMachineNonce("other", "d-1", 1)).not.toBe(a);
  });

  it("refuses an empty secret rather than deriving a guessable nonce", () => {
    expect(() => deriveMachineNonce("", "d-1", 1)).toThrow(/RUNNER_TOKEN_SECRET/);
  });

  it("the workflow dependency and the arm step derive the same value from the configured secret", () => {
    createProductionKgRefreshServices(makeInput());
    expect(capturedWorkflowDeps.current!.deriveMachineNonce("d-1", 1)).toBe(deriveMachineNonce("secret", "d-1", 1));
  });
});

describe("row projections (real log.ts, scratch database)", () => {
  async function withScratchDb<T>(fn: (log: typeof import("../log.js"), prod: typeof import("../restate/kg-refresh-production.js"), db: ReturnType<typeof import("../dedup.js")["getDb"]>) => T | Promise<T>): Promise<T> {
    vi.doUnmock("../log.js"); // the fresh module must share the scratch database's log.js instance
    const { log, prod, dedup } = (await testDb({
      modules: {
        log: () => import("../log.js"),
        prod: () => import("../restate/kg-refresh-production.js"),
        dedup: () => import("../dedup.js"),
      },
    })).modules;
    return await fn(log, prod, dedup.getDb());
  }

  it("recordKgDispatchRow writes issue_id, phase, repo and execution_mode from the record, once", async () => {
    await withScratchDb((log, prod, db) => {
      const record = { dispatchId: "d-row", issueId: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", executionMode: "fly-machines" } as const;
      prod.recordKgDispatchRow(record);
      prod.recordKgDispatchRow(record);
      const rows = db.prepare("SELECT issue_id, phase, repo, execution_mode, status, machine_nonce FROM dispatch_log WHERE dispatch_id = 'd-row'").all();
      expect(log.listLog()[0].trigger).toBeNull();
      expect(rows).toEqual([{ issue_id: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", execution_mode: "fly-machines", status: "dispatched", machine_nonce: null }]);
    });
  });

  it.each([
    { options: {}, expected: "schedule" },
    { options: { actorEmail: "operator@example.com" }, expected: "manual" },
    { options: { trigger: "manual" as const }, expected: "manual" },
    { options: { trigger: "schedule" as const }, expected: "schedule" },
  ])("persists the derived trigger without the actor email ($expected, $options)", async ({ options, expected }) => {
    const { kgRefreshTrigger } = await import("../restate/kg-refresh-workflow.js");
    await withScratchDb((log, prod, db) => {
      const trigger = kgRefreshTrigger(options);
      const record = { dispatchId: "d-trigger", issueId: "kg-refresh", phase: "kg-refresh", repo: "acme/kg", executionMode: "github-actions", trigger } as const;
      prod.recordKgDispatchRow(record);
      prod.recordKgDispatchRow(record);
      expect(db.prepare("SELECT trigger FROM dispatch_log").all()).toEqual([{ trigger: expected }]);
      expect(log.listLog()[0].trigger).toBe(expected);
    });
  });

  it("markStarted moves a dispatched row to running (AII-2532)", async () => {
    await withScratchDb(async (log, prod) => {
      prod.createProductionKgRefreshServices(makeInput({ restateIdentityKey: "publickeyv1_test" }));
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-served", executionMode: "fly-machines", repo: "acme/kg" });
      expect(log.getJobById(id)?.status).toBe("dispatched");
      await capturedWorkflowDeps.current!.markStarted!("d-served");
      expect(log.getJobById(id)?.status).toBe("running");
    });
  });

  it("setJobMachineNonce re-arms the nonce without clearing machine_id", async () => {
    await withScratchDb((log, _prod, db) => {
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-rearm", executionMode: "fly-machines", repo: "acme/kg" });
      log.setJobMachineNonce(id, "n1");
      log.setJobMachineId(id, "m-1");
      log.setJobMachineNonce(id, "n2");
      expect(db.prepare("SELECT machine_nonce, machine_id FROM dispatch_log WHERE id = ?").get(id)).toEqual({ machine_nonce: "n2", machine_id: "m-1" });
    });
  });

  it("syncRowToMachineNonce re-arms the row to a reused machine's nonce and keeps machine_id", async () => {
    await withScratchDb((log, prod, db) => {
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-reuse", executionMode: "fly-machines", repo: "acme/kg" });
      log.setJobMachineNonce(id, "attempt2");
      log.setJobMachineId(id, "m-1");
      prod.syncRowToMachineNonce("d-reuse", "attempt2", "attempt1");
      expect(log.getJobByNonce("attempt1")?.id).toBe(id);
      expect(log.getJobByNonce("attempt2")).toBeFalsy();
      expect(db.prepare("SELECT machine_id FROM dispatch_log WHERE id = ?").get(id)).toEqual({ machine_id: "m-1" });
      // Equal nonces and unknown dispatch ids change nothing.
      prod.syncRowToMachineNonce("d-reuse", "attempt1", "attempt1");
      expect(() => prod.syncRowToMachineNonce("d-none", "a", "b")).not.toThrow();
      expect(log.getJobByNonce("attempt1")?.id).toBe(id);
    });
  });

  it("recordKgDispatchDetails writes machine_id and pr_url and leaves the status unchanged", async () => {
    await withScratchDb((log, prod, db) => {
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-fly", executionMode: "fly-machines", repo: "acme/kg" });
      prod.recordKgDispatchDetails("d-fly", { machineId: "m-7", logsUrl: "https://fly/m-7" });
      expect(db.prepare("SELECT machine_id, pr_url, run_id, status FROM dispatch_log WHERE id = ?").get(id))
        .toEqual({ machine_id: "m-7", pr_url: "https://fly/m-7", run_id: null, status: "dispatched" });
      // A dispatch id with no row does nothing and does not throw.
      expect(() => prod.recordKgDispatchDetails("d-missing", { machineId: "m", workflowRunId: 1, logsUrl: "u" })).not.toThrow();
    });
  });

  it("recordKgDispatchDetails writes run_id through updateJobRunId, which marks the row running as it did before", async () => {
    await withScratchDb((log, prod, db) => {
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-gha", executionMode: "github-actions", repo: "acme/kg" });
      prod.recordKgDispatchDetails("d-gha", { workflowRunId: 322, logsUrl: "https://gh/run/322" });
      expect(db.prepare("SELECT machine_id, pr_url, run_id, status FROM dispatch_log WHERE id = ?").get(id))
        .toEqual({ machine_id: null, pr_url: "https://gh/run/322", run_id: 322, status: "running" });
    });
  });

  it("the armed nonce lets getJobByNonce resolve the row before any machine exists, and getJobByMachineId after the projection", async () => {
    await withScratchDb((log, prod) => {
      const id = log.appendLogIfAbsent({ issueId: "kg-refresh", phase: "kg-refresh", dispatchId: "d-arm", executionMode: "fly-machines", repo: "acme/kg" });
      const nonce = prod.deriveMachineNonce("secret", "d-arm", 1);
      log.setJobMachineNonce(id, nonce);
      expect(log.getJobByNonce(nonce)?.id).toBe(id);
      expect(log.getJobById(id)?.machineId ?? null).toBeNull();
      prod.recordKgDispatchDetails("d-arm", { machineId: "m-arm" });
      expect(log.getJobByMachineId("m-arm")?.id).toBe(id);
      expect(log.getJobByNonce(nonce)?.id).toBe(id);
    });
  });
});

describe("GHA dispatch wrapper", () => {
  it("reports an unknown job id, not an empty string, when the dispatch result has no runId", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: false, status: 0, error: "boom", outcome: "unknown" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(result.jobId).toBeNull();
  });

  it("requests run details, passes the title through, and returns the run identity", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 99, runUrl: "https://gh/run/99" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    const call = postWorkflowDispatch.mock.calls[0][0];
    expect(call.returnRunDetails).toBe(true);
    expect(call.ref).toBe("feature/x");
    expect(call.inputs.issue_identifier).toBe("KG-REFRESH · t-1");
    expect(decodeRunConfig(call.inputs.run_config).issue.identifier).toBe("KG-REFRESH · t-1");
    expect(result).toEqual({ outcome: "accepted", runId: 99, runUrl: "https://gh/run/99", jobId: "99", executionMode: "github-actions" });
  });

  it("carries kgSourceRef into the envelope, and the ref into the GHA dispatch", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 5 });
    await createKgRefreshDispatch(makeInput())({
      ...dispatchInput,
      envelope: envelopeFor({ kgSourceRef: "pr-head" }),
    });
    const call = postWorkflowDispatch.mock.calls[0][0];
    expect(call.ref).toBe("pr-head");
    expect(decodeRunConfig(call.inputs.run_config)).toMatchObject({
      kgSourceRef: "pr-head",
    });
  });

  it("never carries the removed accept keys", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 5 });
    await createKgRefreshDispatch(makeInput())({ ...dispatchInput, envelope: envelopeFor({}) });
    const decoded = decodeRunConfig(postWorkflowDispatch.mock.calls[0][0].inputs.run_config);
    expect(decoded).not.toHaveProperty("kgAccept" + "NewBaseline");
    expect(decoded).not.toHaveProperty("kgBaseline" + "Actor");
  });

  it("sends run_publication_token when the probe reports support", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 1 });
    const probe = vi.fn(async () => ({ contract: "envelope", supportsRunPublicationToken: true, supportsAttemptCorrelation: false }));
    await createKgRefreshDispatch(makeInput({ resolveWorkflowCapabilities: probe as never }))(dispatchInput);
    expect(probe).toHaveBeenCalledWith(expect.objectContaining({ owner: "acme", repo: "kg", workflowFile: "claude-implement.yml", ref: "feature/x" }));
    expect(postWorkflowDispatch.mock.calls[0][0].inputs.run_publication_token).toBe("pub");
  });

  it("omits run_publication_token when the probe reports no support", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 1 });
    const probe = vi.fn(async () => ({ contract: "envelope", supportsRunPublicationToken: false, supportsAttemptCorrelation: false }));
    await createKgRefreshDispatch(makeInput({ resolveWorkflowCapabilities: probe as never }))(dispatchInput);
    expect(postWorkflowDispatch.mock.calls[0][0].inputs).not.toHaveProperty("run_publication_token");
  });

  it("moves minted KG bearers into the private envelope on a capable reader", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: true, status: 200, outcome: "accepted", runId: 1 });
    const probe = vi.fn(async () => ({ contract: "envelope", supportsRunPublicationToken: true, supportsPrivateRunConfig: true, supportsAttemptCorrelation: false }));
    await createKgRefreshDispatch(makeInput({ resolveWorkflowCapabilities: probe as never }))(dispatchInput);
    const inputs = postWorkflowDispatch.mock.calls[0][0].inputs;
    expect(inputs.run_token).toBe("");
    expect(inputs).not.toHaveProperty("run_progress_token");
    expect(inputs).not.toHaveProperty("run_publication_token");
    expect(decodeTrustedRunConfig(inputs.run_config).credentials).toEqual({
      version: 1, resultToken: "rt", progressToken: "pt", publicationToken: "pub",
    });
  });

  it("maps a definite rejection to rejected", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: false, status: 422, error: "no", outcome: "rejected" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(result.outcome).toBe("rejected");
    expect(result.runId).toBeUndefined();
  });

  it("carries GitHub's 4xx text as the reason, bounded to 200 characters", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: false, status: 422, error: "No ref found for: x", outcome: "rejected" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(result.reason).toContain("No ref found for: x");

    postWorkflowDispatch.mockResolvedValue({ success: false, status: 422, error: "e".repeat(500), outcome: "rejected" });
    const long = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(long.reason).toHaveLength(200);
  });

  it("surfaces a transport failure as unknown rather than throwing", async () => {
    postWorkflowDispatch.mockResolvedValue({ success: false, status: 0, error: "boom", outcome: "unknown" });
    const result = await createKgRefreshDispatch(makeInput())(dispatchInput);
    expect(result).toMatchObject({ outcome: "unknown", executionMode: "github-actions" });
  });
});

describe("createKgRefreshIngressClient", () => {
  const BASE = "http://ingress.test";

  function clientWith(fetchImpl: typeof fetch) {
    return createKgRefreshIngressClient(BASE, { fetchImpl });
  }
  // The sidecar answering every handler these tests call, for trigger t-1 and repo acme/kg, with one reply.
  function sidecar(reply: Reply, extraPaths: string[] = []) {
    const paths = ["/KgRefresh/t-1/report", "/KgRefresh/t-1/progress", "/KgRefresh/t-1/cancel", "/KgRefresh/t-1/decide", "/KgRefresh/t-1/status",
      "/KgRepo/acme%2Fkg/status", "/KgRepo/acme%2Fkg/enqueueDryRun", ...extraPaths];
    const routes: Routes = {};
    for (const p of paths) routes[`POST ${p}` as keyof Routes] = reply;
    return fakeFetch(routes);
  }
  const respond = (status: number, body = "") => sidecar({ status, text: body }).fetch;
  const throwing = (error: () => Error) => sidecar(() => { throw error(); }).fetch;

  it("treats an empty 2xx body as success", async () => {
    expect(await clientWith(respond(200)).progress("t-1")).toEqual({ status: "accepted" });
    expect(await clientWith(respond(202)).cancel("t-1", "stop")).toEqual({ status: "accepted" });
  });

  it("returns the parsed body of a 2xx", async () => {
    const result = await clientWith(respond(200, JSON.stringify({ status: "duplicate" }))).report("t-1", { ok: true });
    expect(result).toEqual({ status: "accepted", value: { status: "duplicate" } });
  });

  it("maps a 409 from report to conflict, and cancel's 409 to conflict with the handler's text", async () => {
    const body = JSON.stringify({ code: 409, message: "report rejected" });
    expect(await clientWith(respond(409, body)).report("t-1", { ok: true })).toEqual({ status: "conflict" });
    expect(await clientWith(respond(409, body)).cancel("t-1", "stop")).toEqual({ status: "conflict", error: "report rejected" });
    // A 500 carrying the same body is not a conflict.
    expect(await clientWith(respond(500, body)).report("t-1", { ok: true })).toEqual({ status: "unavailable" });
  });

  it("does not map a 409 from enqueueDryRun to conflict", async () => {
    const entry = { key: "acme/kg#1", ref: "br", report: { repo: "acme/kg", prNumber: 1, sha: "s" } };
    const body = JSON.stringify({ code: 409, message: "conflict" });
    expect(await clientWith(respond(409, body)).enqueueDryRun("acme/kg", entry)).toEqual({ status: "unavailable" });
  });

  it("answers unavailable from every handler on a connection error and on a timeout", async () => {
    const refused = throwing(() => new TypeError("fetch failed"));
    const timedOut = throwing(() => new DOMException("timed out", "TimeoutError"));
    const entry = { key: "acme/kg#1", ref: "br", report: { repo: "acme/kg", prNumber: 1, sha: "s" } };
    for (const f of [refused, timedOut]) {
      const c = clientWith(f);
      const results = await Promise.all([
        c.report("t-1", { ok: true }), c.progress("t-1"), c.cancel("t-1", "stop"),
        c.status("t-1"), c.repoStatus("acme/kg"), c.enqueueDryRun("acme/kg", entry),
      ]);
      for (const r of results) expect(r).toEqual({ status: "unavailable" });
    }
  });

  it("maps other 4xx (including a missing handler) and 5xx to unavailable", async () => {
    expect(await clientWith(respond(404, "no such handler")).enqueueDryRun("acme/kg", { key: "acme/kg#1", ref: "br", report: { repo: "acme/kg", prNumber: 1, sha: "s" } })).toEqual({ status: "unavailable" });
    expect(await clientWith(respond(503, "down")).status("t-1")).toEqual({ status: "unavailable" });
  });

  it("maps a 404 from KgRefresh to not-found but keeps a KgRepo 404 unavailable", async () => {
    expect(await clientWith(respond(404, "{}")).progress("t-1")).toEqual({ status: "not-found" });
    expect(await clientWith(respond(404, "{}")).repoStatus("acme/kg")).toEqual({ status: "unavailable" });
  });

  it("maps a rejected fetch, a timeout, and a bad body to unavailable without throwing", async () => {
    const refused = throwing(() => new TypeError("fetch failed"));
    const timedOut = throwing(() => new DOMException("timed out", "TimeoutError"));
    expect(await clientWith(refused).progress("t-1")).toEqual({ status: "unavailable" });
    expect(await clientWith(timedOut).progress("t-1")).toEqual({ status: "unavailable" });
    expect(await clientWith(respond(200, "not json")).status("t-1")).toEqual({ status: "unavailable" });
  });

  it("answers unavailable within the timeout when the sidecar hangs or is down", async () => {
    const hung = sidecar(hangUntilAborted).fetch;
    const started = Date.now();
    expect(await createKgRefreshIngressClient(BASE, { fetchImpl: hung, timeoutMs: 50 }).progress("t-1")).toEqual({ status: "unavailable" });
    expect(Date.now() - started).toBeLessThan(2000);
    // Nothing listening: fetch rejects at once, as it does on a refused connection.
    const down = throwing(() => new TypeError("fetch failed"));
    expect(await createKgRefreshIngressClient(BASE, { fetchImpl: down, timeoutMs: 500 }).progress("t-1")).toEqual({ status: "unavailable" });
  });

  it("maps a 404 from report to not-found", async () => {
    expect(await clientWith(respond(404, "{}")).report("t-1", { ok: true })).toEqual({ status: "not-found" });
  });

  it("encodes every dynamic segment", async () => {
    const ingress = sidecar({}, ["/KgRepo/owner%2Fname/status", "/KgRefresh/a%2Fb%3Fc/progress"]);
    const client = clientWith(ingress.fetch);
    await client.repoStatus("owner/name");
    await client.progress("a/b?c");
    expect(ingress.calls.map((call) => call.url.href)).toEqual([`${BASE}/KgRepo/owner%2Fname/status`, `${BASE}/KgRefresh/a%2Fb%3Fc/progress`]);
  });

  it("sends idempotency-key only when given, and always an abort signal", async () => {
    const ingress = sidecar({});
    const client = clientWith(ingress.fetch);
    await client.report("t-1", { ok: true }, { idempotencyKey: "k1" });
    await client.report("t-1", { ok: true });
    expect(ingress.calls[0]!.headers.get("idempotency-key")).toBe("k1");
    expect(ingress.calls[1]!.headers.has("idempotency-key")).toBe(false);
    expect(ingress.calls[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(ingress.calls[0]!.method).toBe("POST");
  });

  it("forwards the delivery id to KgRepo.enqueueDryRun as the idempotency-key header (AII-730)", async () => {
    const ingress = sidecar({ json: { queued: true } });
    const client = clientWith(ingress.fetch);
    const entry = { key: "acme/kg#1", ref: "br", report: { repo: "acme/kg", prNumber: 1, sha: "s" } };
    expect(await client.enqueueDryRun("acme/kg", entry, { idempotencyKey: "delivery-1" })).toEqual({ status: "accepted", value: { queued: true } });
    expect(ingress.calls[0]!.url.href).toBe(`${BASE}/KgRepo/acme%2Fkg/enqueueDryRun`);
    expect(ingress.calls[0]!.headers.get("idempotency-key")).toBe("delivery-1");
    expect(JSON.parse(ingress.calls[0]!.body)).toEqual(entry);
  });
});

describe("createKgFindRunByTitle", () => {
  const lookup = () => ({ find: createKgFindRunByTitle({ owner: "acme", repo: "kg", getToken: async () => "tok" }) });

  const RUNS = "GET /repos/acme/kg/actions/workflows/claude-implement.yml/runs" as const;

  // Any other failure leaves an earlier dispatch possible, and a rate limit answers 403 or 429.
  it.each([403, 429, 500])("throws on HTTP %i instead of answering no run", async (status) => {
    fakeFetch({ [RUNS]: { status, text: "boom" } }).install();
    await expect(lookup().find("KG-REFRESH · d-1")).rejects.toThrow(`HTTP ${status}`);
  });

  // The KG repository has no such workflow, or none this token can see, so it has no run of it, and the dispatch's own refusal ends the refresh.
  it("answers no run when GitHub answers 404 for the workflow", async () => {
    fakeFetch({ [RUNS]: { status: 404, json: { message: "Not Found" } } }).install();
    expect(await lookup().find("KG-REFRESH · d-1")).toBeNull();
  });

  it("answers null for a 200 with no matching title, and the run id for a match", async () => {
    const body = { workflow_runs: [{ id: 7, display_title: "Claude AI Implementation — KG-REFRESH · d-1", html_url: "u" }] };
    fakeFetch({ [RUNS]: { json: body } }).install();
    const { find } = lookup();
    expect(await find("KG-REFRESH · other")).toBeNull();
    expect(await find("KG-REFRESH · d-1")).toEqual({ runId: 7, logsUrl: "u" });
  });
});

describe("resolveKgExecutionMode (AII-1130, AII-1218)", () => {
  afterEach(() => { runnerMode.current = "default"; kgSetting.current = null; });
  const configured = { flySessionsToken: "t", flySessionsApp: "a" };
  const unconfigured = { flySessionsToken: null, flySessionsApp: null };
  const gha = { mode: "github-actions" as const, source: "db" as const };
  const fly = { mode: "fly-machines" as const, source: "db" as const };

  it.each([
    ["default", gha, configured, "github-actions", "kg-setting"],
    ["default", fly, configured, "fly-machines", "kg-setting"],
    ["default", fly, unconfigured, "github-actions", "fly-unconfigured"],
    ["gha", fly, configured, "github-actions", "runner-mode"],
    ["gha", gha, unconfigured, "github-actions", "runner-mode"],
    ["fly", gha, configured, "fly-machines", "runner-mode"],
    ["fly", gha, unconfigured, "github-actions", "fly-unconfigured"],
    ["local", fly, configured, "local-docker", "runner-mode"],
    ["local", gha, unconfigured, "local-docker", "runner-mode"],
  ] as const)("runner mode %s, setting %j, Fly %j answers %s (%s)", (mode, setting, flyCfg, expected, source) => {
    runnerMode.current = mode;
    kgSetting.current = setting;
    expect(resolveKgExecutionMode(flyCfg)).toEqual({ mode: expected, source });
  });

  it("routes a legacy stored shadow row as gha, ignoring a Fly graph setting", () => {
    runnerMode.current = "gha";
    kgSetting.current = fly;
    expect(resolveKgExecutionMode(configured)).toEqual({ mode: "github-actions", source: "runner-mode" });
  });

  it("with nothing set, keeps today's result", () => {
    expect(resolveKgExecutionMode(configured)).toEqual({ mode: "fly-machines", source: "default" });
    expect(resolveKgExecutionMode(unconfigured)).toEqual({ mode: "github-actions", source: "default" });
  });

  it("counts a half-set Fly configuration as not configured", () => {
    expect(resolveKgExecutionMode({ flySessionsToken: "t", flySessionsApp: null }).mode).toBe("github-actions");
    expect(resolveKgExecutionMode({ flySessionsToken: null, flySessionsApp: "a" }).mode).toBe("github-actions");
  });
});

describe("the dispatch closure does not resolve the backend (AII-1146)", () => {
  it("acts on input.executionMode and leaves the rule to the workflow dependency", async () => {
    runnerMode.current = "local";
    const seam = vi.fn(() => "fly-machines");
    const input = makeInput({ resolveExecutionMode: seam });
    await createKgRefreshDispatch(input)({ ...dispatchInput, executionMode: "local-docker", machineNonce: "n" });
    expect(seam).not.toHaveBeenCalled();
    expect(input.startLocalRunnerContainer).toHaveBeenCalledTimes(1);
    runnerMode.current = "default";
  });

  it("calls the seam one time per resolveExecutionMode dependency call", () => {
    const seam = vi.fn(() => "github-actions");
    createProductionKgRefreshServices(makeInput({ resolveExecutionMode: seam }));
    expect(seam).not.toHaveBeenCalled();
    expect(capturedWorkflowDeps.current!.resolveDispatchRecord("d-1").executionMode).toBe("github-actions");
    expect(seam).toHaveBeenCalledTimes(1);
  });
});

describe("KG dispatch sizes the machine from the profile (AII-1130)", () => {
  it("passes machine through to the Fly sender and ignores the mapping size", async () => {
    resolvedPath.current = "fly-machines";
    kgMappingSize.current = { machineCpus: 8, machineMemoryMb: 32768 };
    const createMachine = vi.fn(async (_config: unknown) => ({ id: "m-1" }));
    await createKgRefreshDispatch(makeInput({ keptMachineFly: () => ({ ...makeKeptFly(), createMachine } as unknown as KeptMachineFly) }))({ ...dispatchInput, machineNonce: "n" });
    const guest = (createMachine.mock.calls[0][0] as { config: { guest: Record<string, unknown> } }).config.guest;
    expect(guest).toMatchObject({ cpu_kind: "performance", cpus: 2, memory_mb: 8192 });
    kgMappingSize.current = {};
  });
});

describe("readMachineRun wiring", () => {
  const exitEvent = { type: "exit", timestamp: 7, request: { exit_event: { exit_code: 137, guest_signal: 9, oom_killed: true } } };
  beforeEach(() => { getMachine.mockReset(); inspectLocalContainer.mockReset(); });

  it.each(["stopped", "destroyed"])("reads a %s machine as ended with its exit", async (state) => {
    getMachine.mockResolvedValue({ state, events: [exitEvent] });
    createProductionKgRefreshServices(makeInput());
    await expect(capturedWorkflowDeps.current!.readMachineRun("fly-machines", "m-1")).resolves.toEqual({
      state: "ended", exit: { exitCode: 137, signal: 9, oomKilled: true, timestamp: 7 },
    });
    expect(getMachine).toHaveBeenCalledWith("fly-token", "fly-app", "m-1");
  });

  it("reads a 404 as ended with an empty exit", async () => {
    getMachine.mockRejectedValue(new Error("Fly API 404: not found"));
    createProductionKgRefreshServices(makeInput());
    await expect(capturedWorkflowDeps.current!.readMachineRun("fly-machines", "m-1")).resolves.toEqual({
      state: "ended", exit: { exitCode: null, signal: null, oomKilled: null, timestamp: null },
    });
  });

  it("reads started as started, and created or a thrown lookup as unknown", async () => {
    createProductionKgRefreshServices(makeInput());
    getMachine.mockResolvedValue({ state: "started" });
    await expect(capturedWorkflowDeps.current!.readMachineRun("fly-machines", "m-1")).resolves.toEqual({ state: "started", exit: null });
    getMachine.mockResolvedValue({ state: "created" });
    await expect(capturedWorkflowDeps.current!.readMachineRun("fly-machines", "m-1")).resolves.toEqual({ state: "unknown", exit: null });
    getMachine.mockRejectedValue(new Error("Fly API 500"));
    await expect(capturedWorkflowDeps.current!.readMachineRun("fly-machines", "m-1")).resolves.toEqual({ state: "unknown", exit: null });
  });

  it("reads a local container with no exit, and any other mode as unknown without a call", async () => {
    createProductionKgRefreshServices(makeInput());
    inspectLocalContainer.mockResolvedValue({ running: false });
    await expect(capturedWorkflowDeps.current!.readMachineRun("local-docker", "c-1")).resolves.toEqual({ state: "ended", exit: null });
    await expect(capturedWorkflowDeps.current!.readMachineRun("other", "x")).resolves.toEqual({ state: "unknown", exit: null });
    expect(getMachine).not.toHaveBeenCalled();
  });
});

describe("launchKeptMachine: the dispatch step's Fly write", () => {
  const machineConfig = { config: { image: "img", env: { MACHINE_NONCE: "fresh-nonce" }, metadata: { dispatch_id: "d1" } } } as never;
  const notFound = () => new Error("Failed to get machine m-1 (404): not found");

  function makeFly(get: () => Promise<unknown>, list: () => Promise<unknown[]> = async () => []) {
    const calls: string[] = [];
    const fly: KeptMachineFly = {
      listMachines: vi.fn(async () => { calls.push("list"); return list() as never; }),
      getMachine: vi.fn(async () => { calls.push("get"); return get() as never; }),
      createMachine: vi.fn(async () => { calls.push("create"); return { id: "m-new" } as never; }),
      updateMachine: vi.fn(async () => { calls.push("update"); }),
      startMachine: vi.fn(async () => { calls.push("start"); }),
      waitSettled: vi.fn(async () => { calls.push("settle"); return { state: "stopped" } as never; }),
      waitForStopped: vi.fn(async () => { calls.push("wait"); }),
    };
    return { fly, calls };
  }
  const launch = (fly: KeptMachineFly, keptMachineId: string | null) =>
    launchKeptMachine(fly, { keptMachineId, dispatchId: "d1", machineConfig, machineNonce: "fresh-nonce" });

  it("lists by dispatch id and creates a machine when none is kept and none is tagged", async () => {
    const tagged = (id: string, dispatch: string, purpose = "durable-runner", state = "started") =>
      ({ id, state, config: { metadata: { dispatch_id: dispatch, purpose }, env: { MACHINE_NONCE: "x" } } });
    const { fly, calls } = makeFly(async () => ({}), async () => [tagged("o1", "other"), tagged("o2", "d1", "session"), tagged("o3", "d1", "durable-runner", "destroyed"), { id: "o4", state: "started" }]);
    const result = await launch(fly, null);
    expect(result).toMatchObject({ machineId: "m-new", created: true });
    expect(result).not.toHaveProperty("replaced");
    expect(result).not.toHaveProperty("adopted");
    expect(calls).toEqual(["list", "create"]);
  });

  it("adopts the machine tagged with the dispatch id instead of creating one", async () => {
    const { fly, calls } = makeFly(async () => ({}), async () => [
      { id: "m-orphan", state: "started", config: { metadata: { dispatch_id: "d1", purpose: "durable-runner" }, env: { MACHINE_NONCE: "adopted-nonce" } } },
    ]);
    const result = await launch(fly, null);
    expect(result).toEqual({ machineId: "m-orphan", machineNonce: "adopted-nonce", created: true, reused: false, adopted: true });
    expect(calls).toEqual(["list"]);
  });

  it("throws and does not create when the list fails", async () => {
    const { fly, calls } = makeFly(async () => ({}), async () => { throw new Error("Failed to list machines (500): boom"); });
    await expect(launch(fly, null)).rejects.toThrow(/Failed to list machines/);
    expect(calls).toEqual(["list"]);
  });

  it("does not list when a kept machine is updated and started", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "stopped" }));
    await launch(fly, "m-1");
    expect(calls).not.toContain("list");
  });

  it("updates then starts a stopped kept machine", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "stopped" }));
    await expect(launch(fly, "m-1")).resolves.toEqual({ machineId: "m-1", machineNonce: "fresh-nonce", created: false, reused: true });
    expect(calls).toEqual(["get", "update", "start"]);
  });

  it("waits out a replace-window 409 on update and updates once more", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "stopped" }));
    let n = 0;
    vi.mocked(fly.updateMachine).mockImplementation(async () => {
      calls.push("update");
      if (n++ === 0) throw new Error('Failed to update machine m-1 (409): {"error":"aborted: machine is replacing: concurrent update in progress"}');
      return {};
    });
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-1", reused: true, created: false });
    expect(calls).toEqual(["get", "update", "settle", "update", "start"]);
  });

  it("throws when the 409 outlasts the wait, so the step retries", async () => {
    const { fly } = makeFly(async () => ({ state: "stopped" }));
    vi.mocked(fly.updateMachine).mockRejectedValue(new Error("Failed to update machine m-1 (409): concurrent update in progress"));
    await expect(launch(fly, "m-1")).rejects.toThrow(/\(409\)/);
    expect(fly.startMachine).not.toHaveBeenCalled();
  });

  it("does not swallow a 409 that is not a replace window, or a 5xx", async () => {
    const { fly } = makeFly(async () => ({ state: "stopped" }));
    vi.mocked(fly.updateMachine).mockRejectedValue(new Error("Failed to update machine m-1 (409): something else"));
    await expect(launch(fly, "m-1")).rejects.toThrow(/something else/);
    vi.mocked(fly.updateMachine).mockRejectedValue(new Error("Failed to update machine m-1 (500): boom"));
    await expect(launch(fly, "m-1")).rejects.toThrow(/500/);
    expect(fly.waitSettled).not.toHaveBeenCalled();
  });

  it("waits for the replaced instance to be stopped before start", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "stopped" }));
    let replaced = false;
    vi.mocked(fly.updateMachine).mockImplementation(async () => { calls.push("update"); return { instance_id: "inst-2" }; });
    vi.mocked(fly.waitForStopped).mockImplementation(async () => { calls.push("wait"); replaced = true; });
    vi.mocked(fly.startMachine).mockImplementation(async () => {
      calls.push("start");
      if (!replaced) throw new Error('Failed to start machine m-1 (412): {"error":"failed_precondition: machine getting replaced, refusing to start"}');
    });
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-1", reused: true });
    expect(calls).toEqual(["get", "update", "wait", "start"]);
    expect(fly.waitForStopped).toHaveBeenCalledWith("m-1", "inst-2", 60);
  });

  it("waits and starts once more on a 412 start refusal", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "stopped" }));
    let n = 0;
    vi.mocked(fly.startMachine).mockImplementation(async () => {
      calls.push("start");
      if (n++ === 0) throw new Error("Failed to start machine m-1 (412): machine getting replaced, refusing to start");
    });
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-1", reused: true });
    expect(calls).toEqual(["get", "update", "start", "settle", "start"]);
  });

  it("creates a replacement when the machine is destroyed during the 409 or 412 wait", async () => {
    const a = makeFly(async () => ({ state: "stopped" }));
    vi.mocked(a.fly.updateMachine).mockRejectedValue(new Error("Failed to update machine m-1 (409): machine is replacing"));
    vi.mocked(a.fly.waitSettled).mockResolvedValue({ state: "destroyed" } as never);
    await expect(launch(a.fly, "m-1")).resolves.toMatchObject({ machineId: "m-new", created: true, replaced: "m-1" });
    expect(a.fly.updateMachine).toHaveBeenCalledTimes(1);

    const b = makeFly(async () => ({ state: "stopped" }));
    vi.mocked(b.fly.startMachine).mockRejectedValue(new Error("Failed to start machine m-1 (412): machine getting replaced"));
    vi.mocked(b.fly.waitSettled).mockResolvedValue(null);
    await expect(launch(b.fly, "m-1")).resolves.toMatchObject({ machineId: "m-new", created: true, replaced: "m-1" });
    expect(b.fly.startMachine).toHaveBeenCalledTimes(1);
  });

  it("settles a machine that is still replacing before it updates", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "replacing" }));
    await launch(fly, "m-1");
    expect(calls).toEqual(["get", "settle", "update", "start"]);
  });

  it("returns a machine already started for this dispatch, with no update or start", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "started", config: { env: { MACHINE_NONCE: "earlier-nonce" }, metadata: { dispatch_id: "d1" } } }));
    await expect(launch(fly, "m-1")).resolves.toEqual({ machineId: "m-1", machineNonce: "earlier-nonce", created: false, reused: true });
    expect(calls).toEqual(["get"]);
  });

  it("throws for a machine started for another dispatch", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "started", config: { metadata: { dispatch_id: "other" } } }));
    await expect(launch(fly, "m-1")).rejects.toThrow(/another dispatch/);
    expect(calls).toEqual(["get"]);
  });

  it("creates a replacement when the kept machine is destroyed", async () => {
    const { fly, calls } = makeFly(async () => ({ state: "destroyed" }));
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-new", created: true, replaced: "m-1" });
    expect(calls).toEqual(["get", "list", "create"]);
  });

  it("creates a replacement when the lookup answers 404", async () => {
    const { fly, calls } = makeFly(async () => { throw notFound(); });
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-new", created: true, replaced: "m-1" });
    expect(calls).toEqual(["get", "list", "create"]);
  });

  const orphan = { id: "m-orphan", state: "started", config: { metadata: { dispatch_id: "d1", purpose: "durable-runner" }, env: { MACHINE_NONCE: "adopted-nonce" } } };
  const adoptedResult = { machineId: "m-orphan", machineNonce: "adopted-nonce", created: true, reused: false, adopted: true, replaced: "m-1" };

  it("adopts the dispatch's machine on every gone path instead of creating", async () => {
    const a = makeFly(async () => { throw notFound(); }, async () => [orphan]);
    await expect(launch(a.fly, "m-1")).resolves.toEqual(adoptedResult);
    expect(a.fly.createMachine).not.toHaveBeenCalled();

    const b = makeFly(async () => ({ state: "replacing" }), async () => [orphan]);
    vi.mocked(b.fly.waitSettled).mockResolvedValue(null);
    await expect(launch(b.fly, "m-1")).resolves.toEqual(adoptedResult);
    expect(b.fly.createMachine).not.toHaveBeenCalled();

    const c = makeFly(async () => ({ state: "destroyed" }), async () => [orphan]);
    await expect(launch(c.fly, "m-1")).resolves.toEqual(adoptedResult);
    expect(c.fly.createMachine).not.toHaveBeenCalled();

    const d = makeFly(async () => ({ state: "stopped" }), async () => [orphan]);
    vi.mocked(d.fly.updateMachine).mockRejectedValue(new Error("Failed to update machine m-1 (409): machine is replacing"));
    vi.mocked(d.fly.waitSettled).mockResolvedValue({ state: "destroyed" } as never);
    await expect(launch(d.fly, "m-1")).resolves.toEqual(adoptedResult);
    expect(d.fly.createMachine).not.toHaveBeenCalled();
  });

  it("ignores the kept id itself when adopting on a gone path", async () => {
    const { fly } = makeFly(async () => { throw notFound(); }, async () => [{ ...orphan, id: "m-1" }]);
    await expect(launch(fly, "m-1")).resolves.toMatchObject({ machineId: "m-new", replaced: "m-1" });
    expect(fly.createMachine).toHaveBeenCalledTimes(1);
  });

  it("throws without creating when the list fails on a gone path", async () => {
    const { fly } = makeFly(async () => { throw notFound(); }, async () => { throw new Error("Failed to list machines (500): boom"); });
    await expect(launch(fly, "m-1")).rejects.toThrow(/Failed to list machines/);
    expect(fly.createMachine).not.toHaveBeenCalled();
  });

  it("throws on any other lookup error so the step retries", async () => {
    const { fly, calls } = makeFly(async () => { throw new Error("Failed to get machine m-1 (500): boom"); });
    await expect(launch(fly, "m-1")).rejects.toThrow(/500/);
    expect(calls).toEqual(["get"]);
  });
});


describe("base production composition", () => {
  const baseSource = {
    mode: "base" as const, runRepo: KG_BASE_RUN_KEY,
    kgNamespace: "https://kg/", kgGraphName: "graph", kgStardogDb: "database",
  };
  const mapping = { owner: "acme", repo: "kg", dependencyTokenScope: "installation" };

  it("gives the KG schedule a nightly default in base mode", () => {
    createProductionKgRefreshServices(makeInput({ source: baseSource }));
    expect(capturedScheduleDeps.current!.pipelines["kg-refresh"].defaults).toEqual({ time: "23:30", zone: "America/Denver" });
  });

  it("gives the KG schedule no default in customer mode", () => {
    createProductionKgRefreshServices(makeInput());
    expect(capturedScheduleDeps.current!.pipelines["kg-refresh"]).not.toHaveProperty("defaults");
  });

  it("uses the picked project's identity, values and dependency scope", async () => {
    await testDb({ mode: "memory" });
    kgMappings.current = { AII: mapping };
    createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    const deps = capturedWorkflowDeps.current!;
    const record = deps.resolveDispatchRecord("base-dispatch");
    expect(record.repo).toBe("acme/kg");
    expect(deps.buildEnvelope({ triggerId: "base-dispatch", baseMode: true }, "KG", record)).toMatchObject({
      kgSourceRepo: "acme/kg", kgBaseMode: true, kgNamespace: "https://kg/", kgCodeRepo: "acme/kg",
      kgGraphName: "graph", kgGraphLabel: "graph", kgStardogDb: "database", dependencyTokenScope: "installation",
    });
    const tokens = deps.mintRunTokens({ dispatchId: "base-dispatch", ttlSeconds: 600 }, record);
    const verified = verifyRunToken(tokens.publicationToken, "secret", "publication", { consume: false });
    expect(verified.ok && verified.claims.repository).toBe("acme/kg");
  });

  it("asks for the installation scope when the picked project has none", async () => {
    await testDb({ mode: "memory" });
    kgMappings.current = { AII: { owner: "acme", repo: "kg" } };
    createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    const deps = capturedWorkflowDeps.current!;
    const record = deps.resolveDispatchRecord("base-dispatch");
    expect(deps.buildEnvelope({ triggerId: "base-dispatch", baseMode: true }, "KG", record).dependencyTokenScope).toBe("installation");
  });

  it("uses one project for the whole refresh: a project added after resolve changes nothing", async () => {
    await testDb({ mode: "memory" });
    kgMappings.current = {
      B: { owner: "acme", repo: "x" },
      A: { owner: "acme", repo: "y", dependencyTokenScope: "installation" },
      C: { owner: "other", repo: "z" },
    };
    createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    const deps = capturedWorkflowDeps.current!;
    const record = deps.resolveDispatchRecord("base-dispatch");
    expect(record.repo).toBe("acme/y");
    // A project that would sort first is added after the resolve step journaled its pick.
    kgMappings.current = { "0": { owner: "acme", repo: "first", dependencyTokenScope: "installation" }, ...kgMappings.current };
    const envelope = deps.buildEnvelope({ triggerId: "base-dispatch", baseMode: true }, "KG", record);
    expect(envelope.kgSourceRepo).toBe("acme/y");
    expect(envelope.kgCodeRepo).toBe("acme/y");
    expect(envelope.dependencyTokenScope).toBe("installation");
    const tokens = deps.mintRunTokens({ dispatchId: "base-dispatch", ttlSeconds: 600 }, record);
    const verified = verifyRunToken(tokens.publicationToken, "secret", "publication", { consume: false });
    expect(verified.ok && verified.claims.repository).toBe("acme/y");
    expect(verified.ok && verified.mappingTeamKey).toBe("A");
    // The dispatch row keeps the same pick.
    expect(record.repo).toBe("acme/y");
  });

  it("fails the mint when the journaled project is gone, instead of picking another", async () => {
    await testDb({ mode: "memory" });
    kgMappings.current = { AII: mapping };
    createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    const deps = capturedWorkflowDeps.current!;
    const record = deps.resolveDispatchRecord("base-dispatch");
    kgMappings.current = { OTHER: { owner: "other", repo: "z" } };
    expect(() => deps.mintRunTokens({ dispatchId: "base-dispatch", ttlSeconds: 600 }, record)).toThrow(/no project mapping/);
  });

  it("reads the graph label when the envelope is built", async () => {
    // Fresh modules so the settings writer and the production reader share this test's database.
    const { prod, settings } = (await testDb({ mode: "memory", modules: {
      prod: () => import("../restate/kg-refresh-production.js"),
      settings: () => import("../orchestrator-settings.js"),
    } })).modules;
    kgMappings.current = { AII: mapping };
    prod.createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    const deps = capturedWorkflowDeps.current!;
    const record = deps.resolveDispatchRecord("base-dispatch");
    const build = () => deps.buildEnvelope({ triggerId: "base-dispatch", baseMode: true }, "KG", record);
    expect(build().kgGraphLabel).toBe("graph");
    settings.setOrchestratorSetting("kgGraphLabel", "Stored Label");
    expect(build().kgGraphLabel).toBe("Stored Label");
    settings.setOrchestratorSetting("kgGraphLabel", null);
    expect(build().kgGraphLabel).toBe("graph");
  });

  it("throws kg-no-projects from resolve with no project", async () => {
    kgMappings.current = {};
    createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    expect(() => capturedWorkflowDeps.current!.resolveDispatchRecord("base-dispatch")).toThrow("kg-no-projects");
  });

  it("answers mappingExists from the picker in base mode", () => {
    kgMappings.current = {};
    const empty = createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    expect(empty.toolDeps.mappingExists()).toBe(false);
    kgMappings.current = { AII: mapping };
    const filled = createProductionKgRefreshServices(makeInput({ source: baseSource, resolveExecutionMode: () => "local-docker" }));
    expect(filled.toolDeps.mappingExists()).toBe(true);
  });

  it("refuses GHA before base dispatch", () => {
    runnerMode.current = "gha";
    try { expect(() => resolveKgExecutionMode({ flySessionsToken: "token", flySessionsApp: "app" }, true)).toThrow("base-mode-needs-fly-or-local"); }
    finally { runnerMode.current = "default"; }
  });
});
