import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { safeDestroyMachine, destroyForReaperDecision, recordReaperDecision, reconcileRestateLocalContainers, canReapFinishedRestateJob, decideReaperAction, getLastSweepAt, markSweepEnded, ORPHAN_MIN_AGE_SECONDS } from "../reaper.js";
import type { ReaperConfig, ReaperFacts, ReaperMachine } from "../reaper.js";
import type { DispatchAdmissionRecord } from "../dispatch-admission.js";
import { makeJob } from "./helpers/builders.js";

vi.mock("../fly-machines.js", () => ({
  listMachines: vi.fn(),
  getMachine: vi.fn(),
  destroyMachine: vi.fn(),
}));

vi.mock("../local-docker.js", async (importOriginal) => ({
  listAiImplementContainers: vi.fn(), removeLocalContainer: vi.fn(),
  selectSweepableContainers: (await importOriginal<typeof import("../local-docker.js")>()).selectSweepableContainers,
}));

vi.mock("../log.js", async (importOriginal) => ({
  FINISHED_JOB_STATUSES: (await importOriginal<typeof import("../log.js")>()).FINISHED_JOB_STATUSES,
  getJobByMachineId: vi.fn(),
  updateJobStatus: vi.fn(),
  invalidateNonce: vi.fn(),
}));

vi.mock("../dedup.js", () => ({
  recordReaperAction: vi.fn(),
}));

vi.mock("../notify.js", () => ({
  notifyReaperBurst: vi.fn(() => Promise.resolve()),
}));

// Default: no admission row for any dispatch id, so no job is Restate-owned and no tag holds
// its machine. Tests that need a reservation set one per case.
vi.mock("../dispatch-admission.js", () => ({
  read: vi.fn(() => null),
}));

import { listMachines, getMachine, destroyMachine } from "../fly-machines.js";
import { getJobByMachineId, updateJobStatus, invalidateNonce } from "../log.js";
import { recordReaperAction } from "../dedup.js";
import { read as readAdmission } from "../dispatch-admission.js";

const TOKEN = "fly-test-token";
const APP = "test-sessions-app";

function makeConfig(reaperDryRun: boolean, overrides?: Partial<ReaperConfig>): ReaperConfig {
  return {
    flySessionsToken: TOKEN,
    flySessionsApp: APP,
    flyOrchestratorApp: "my-orchestrator",
    reaperDryRun,
    ...overrides,
  };
}

/** A reservation as `ImplementationRun`'s `reserve` step writes it (`acquireDispatch`), released at `releasedAt`. */
function restateAdmission(dispatchId: string, overrides: Partial<DispatchAdmissionRecord> = {}): DispatchAdmissionRecord {
  return {
    dispatchId,
    mappingKey: "ENG",
    scope: { kind: "issue", issueScope: "ENG", issueId: "issue-1" },
    kind: "implementation",
    backend: "fly-machines",
    lifecycleOwner: { kind: "restate", attemptId: dispatchId },
    generation: 7,
    createdAt: Date.now() - 3600_000,
    releasedAt: null,
    releaseReason: null,
    executionId: null,
    ...overrides,
  };
}

/** A released reservation, as the workflow's `release` step leaves it once the run is finished. */
function releasedAdmission(dispatchId: string, overrides: Partial<DispatchAdmissionRecord> = {}): DispatchAdmissionRecord {
  return restateAdmission(dispatchId, { releasedAt: Date.now() - 600_000, releaseReason: "finalized", ...overrides });
}

/** A finished `ImplementationRun` job row on Fly, its admission released (`releasedAdmission`). */
const finishedRestateJob = makeJob({
  dispatchedAt: Date.now() - 3600_000,
  dispatchId: "disp-done",
  admissionGeneration: 7,
  status: "completed",
  conclusion: "success",
  completedAt: Date.now() - 1800_000,
  executionMode: "fly-machines",
  machineId: "m-terminal",
  runnerMode: "default",
  sessionImage: "ghcr.io/builddownai/ai-implement-runner:latest",
});

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------- safeDestroyMachine ----------

describe("safeDestroyMachine", () => {
  it("calls destroyMachine in live mode", async () => {
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    const config = makeConfig(false);

    await safeDestroyMachine(config, "machine-abc", "orphan");

    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "machine-abc");
  });

  it("does not call destroyMachine in dry-run mode", async () => {
    const config = makeConfig(true);

    await safeDestroyMachine(config, "machine-abc", "orphan");

    expect(destroyMachine).not.toHaveBeenCalled();
  });

  it("logs structured [reaper] line in dry-run mode without ctx", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const config = makeConfig(true);

    await safeDestroyMachine(config, "machine-xyz", "stale-terminal-job");

    expect(consoleSpy).toHaveBeenCalledWith(
      "[reaper] rule=stale-terminal-job machine=machine-xyz tenant=- issue=- age_s=- dry_run=true",
    );
  });

  it("logs structured [reaper] line with context fields", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const config = makeConfig(false);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    await safeDestroyMachine(config, "m-ctx", "stale-terminal-job", {
      tenantId: "my-team",
      issueIdentifier: "ENG-42",
      ageSeconds: 14400,
    });

    expect(consoleSpy).toHaveBeenCalledWith(
      "[reaper] rule=stale-terminal-job machine=m-ctx tenant=my-team issue=ENG-42 age_s=14400 dry_run=false",
    );
  });

  it("does not count a failed destroy as gone because the machine's id contains 404", async () => {
    vi.mocked(destroyMachine).mockRejectedValueOnce(new Error("Failed to destroy machine 3d84041c5e6a28 (500): internal error"));
    vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(safeDestroyMachine(makeConfig(false), "3d84041c5e6a28", "orphan")).resolves.toBe(false);
  });

  it("swallows 404 errors in live mode and reports the machine confirmed gone", async () => {
    vi.mocked(destroyMachine).mockRejectedValueOnce(new Error("Failed to destroy machine gone-machine (404): not found"));
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = makeConfig(false);

    await expect(safeDestroyMachine(config, "gone-machine", "orphan")).resolves.toBe(true);
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("returns early (not confirmed) when token is missing", async () => {
    const config: ReaperConfig = { ...makeConfig(false), flySessionsToken: null };

    await expect(safeDestroyMachine(config, "machine-abc", "orphan")).resolves.toBe(false);

    expect(destroyMachine).not.toHaveBeenCalled();
  });

  it("resolves true on a successful live destroy", async () => {
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    const config = makeConfig(false);

    await expect(safeDestroyMachine(config, "machine-abc", "orphan")).resolves.toBe(true);
  });

  it("resolves false when destroy fails with a non-404 error", async () => {
    vi.mocked(destroyMachine).mockRejectedValueOnce(new Error("500 internal error"));
    vi.spyOn(console, "error").mockImplementation(() => {});
    const config = makeConfig(false);

    await expect(safeDestroyMachine(config, "machine-abc", "orphan")).resolves.toBe(false);
  });
});

// ---------- markSweepEnded ----------

describe("markSweepEnded", () => {
  it("records the time it is given, not the clock's", () => {
    markSweepEnded(1_700_000_000_000);
    expect(getLastSweepAt()).toBe(1_700_000_000_000);
  });
});

// ---------- recordReaperDecision ----------

describe("recordReaperDecision", () => {
  it("writes the row at the time and with the key it is handed, with the job's context", () => {
    const job = makeJob({ teamKey: "ENG", issueIdentifier: "ENG-7" });
    recordReaperDecision(makeConfig(true), "m-r", { action: "destroy", rule: "stale-terminal-job", ageSeconds: 900, job }, 1_700_000_000_000, "inv_1sweep/m-r");

    expect(recordReaperAction).toHaveBeenCalledWith({ ruleMatched: "stale-terminal-job", machineId: "m-r", tenantId: "ENG", issueIdentifier: "ENG-7",
      ageSeconds: 900, dryRun: true, createdAt: 1_700_000_000_000, actionKey: "inv_1sweep/m-r" });
  });
});

// ---------- destroyForReaperDecision ----------

describe("destroyForReaperDecision", () => {
  const expired = { action: "destroy", rule: "durable-expired", ageSeconds: 86_400, job: null } as const;
  const orphan = { action: "destroy", rule: "orphan", ageSeconds: 3600, job: null } as const;
  /** The kept machine as Fly answers it now: a knowledge graph refresh's, released a day ago unless `metadata` says otherwise. */
  function keptOnFly(metadata: Record<string, string>, state = "stopped") {
    return { id: "m-d", state, created_at: new Date(Date.now() - 2 * 86_400_000).toISOString(), config: { metadata: {
      orchestrator_app: "my-orchestrator", purpose: "durable-runner", pipeline: "kg-refresh", dispatch_id: "disp-kg", ...metadata,
    } } } as never;
  }
  const pastStamp = () => String(Math.floor(Date.now() / 1000) - 3600);

  it("reads a durable runner again in the listed app, and destroys one still past durable_until", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(getMachine).mockResolvedValueOnce(keptOnFly({ durable_until: pastStamp() }));
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    await expect(destroyForReaperDecision(makeConfig(false), "m-d", expired)).resolves.toBe("destroyed");

    expect(getMachine).toHaveBeenCalledWith(TOKEN, APP, "m-d");
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-d");
  });

  it("keeps a durable runner a new run has taken since its sweep listed it", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    // A reuse replaces the whole config, so the stamp is gone and the new dispatch id is on it.
    vi.mocked(getMachine).mockResolvedValueOnce(keptOnFly({ dispatch_id: "disp-next" }, "started"));

    await expect(destroyForReaperDecision(makeConfig(false), "m-d", expired)).resolves.toBe("kept");

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[reaper] rule=durable-expired machine=m-d kept: its current metadata no longer qualifies");
  });

  it("counts a durable runner Fly no longer has as destroyed, sending no destroy", async () => {
    vi.mocked(getMachine).mockRejectedValueOnce(new Error("Failed to get machine m-d (404): not found"));

    await expect(destroyForReaperDecision(makeConfig(false), "m-d", expired)).resolves.toBe("destroyed");

    expect(destroyMachine).not.toHaveBeenCalled();
  });

  it("never destroys a durable runner it cannot read", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(getMachine).mockRejectedValueOnce(new Error("Failed to get machine m-d (500): unavailable"));

    await expect(destroyForReaperDecision(makeConfig(false), "m-d", expired)).resolves.toBe("failed");

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("warns once of a corrupt durable_until it reads, naming the machine and the stamp, then destroys", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(getMachine).mockResolvedValueOnce(keptOnFly({ durable_until: "soon" }));
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    await expect(destroyForReaperDecision(makeConfig(false), "m-d", expired)).resolves.toBe("destroyed");

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[reaper] machine=m-d has a corrupt durable_until="soon"; treating as expired');
  });

  it("warns of nothing for a durable runner whose stamp it reads is valid", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(getMachine).mockResolvedValueOnce(keptOnFly({ durable_until: pastStamp() }));
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    await destroyForReaperDecision(makeConfig(false), "m-d", expired);

    expect(warn).not.toHaveBeenCalled();
  });

  it("reads no other rule's machine again, and reports whether its destroy succeeded", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("500 internal error"));

    await expect(destroyForReaperDecision(makeConfig(false), "m-o", orphan)).resolves.toBe("destroyed");
    await expect(destroyForReaperDecision(makeConfig(false), "m-o", orphan)).resolves.toBe("failed");

    expect(getMachine).not.toHaveBeenCalled();
  });
});

describe("finished Restate resource cleanup", () => {
  const job = makeJob({ dispatchId: "owned", admissionGeneration: 7,
    status: "completed", executionMode: "local-docker", machineId: "leftover" });
  function admission(releasedAt: number | null) {
    return restateAdmission("owned", { backend: "local-docker", releasedAt, releaseReason: releasedAt === null ? null : "finalized" });
  }
  it.each(["No such container: leftover", "daemon unavailable"])("handles local removal error: %s", async (message) => {
    const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
    vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "leftover", name: "runner", status: "Exited (0) 5 minutes ago" }]);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    vi.mocked(removeLocalContainer).mockRejectedValue(new Error(message));
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await reconcileRestateLocalContainers(makeConfig(false));
    expect(errors).toHaveBeenCalledTimes(message.startsWith("No such") ? 0 : 1);
  });
  it.each([false, true])("reconciles local containers with dry run=%s", async (dryRun) => {
    const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
    vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "leftover", name: "runner", status: "Exited (0) 5 minutes ago" }]);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    expect(await reconcileRestateLocalContainers(makeConfig(dryRun))).toEqual(["leftover"]);
    expect(removeLocalContainer).toHaveBeenCalledTimes(dryRun ? 0 : 1);
    expect(updateJobStatus).not.toHaveBeenCalled();
  });
  it("protects terminal held local containers from the Legacy sweep", async () => {
    const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
    vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "leftover", name: "runner", status: "Exited (0) 5 minutes ago" }]);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(readAdmission).mockReturnValue(admission(null));
    expect(await reconcileRestateLocalContainers(makeConfig(false), [])).toEqual(["leftover"]);
    expect(removeLocalContainer).not.toHaveBeenCalled();
  });
});

// Execute the production boot function with its dependencies supplied explicitly,
// without starting the orchestrator's HTTP server or poll loop. It is handed the
// mocked listMachines, so a Fly pass back in boot would reach the mock.
async function runBoot(config: ReaperConfig, local = false) {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const source = readFileSync("src/index.ts", "utf8");
  const start = source.indexOf("async function startupReconciliation(");
  const end = source.indexOf("// ---------- Reconciliation", start);
  const dependencies = { getRunnerMode: () => ({ mode: local ? "local" : "default" }),
    reconcileRestateLocalContainers, reaperConfig: () => config, listMachines };
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  const boot = new Function(...Object.keys(dependencies), `${compiled}; return startupReconciliation;`)(...Object.values(dependencies));
  await boot(config);
}

async function runPeriodicLocal(config: ReaperConfig) {
  const { readFileSync } = await import("node:fs");
  const ts = await import("typescript");
  const source = readFileSync("src/index.ts", "utf8");
  const start = source.indexOf('  if (getRunnerMode().mode === "local") {', source.indexOf("// Local mode: reap exited containers"));
  const end = source.indexOf("// Reconciliation for admission reservations", start);
  const dependencies = { config, getRunnerMode: () => ({ mode: "local" }),
    getInFlightJobs: () => [], reconcileRestateLocalContainers, reaperConfig: () => config };
  const compiled = ts.transpileModule(`async function reconcile() { ${source.slice(start, end)} }`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
  }).outputText;
  await new Function(...Object.keys(dependencies), `${compiled}; return reconcile();`)(...Object.values(dependencies));
}

describe("finished Restate cleanup integration regressions", () => {
  it("preserves Legacy Docker cleanup during Fly reaper dry run", async () => {
    const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
    vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "legacy", name: "runner", status: "Exited" }]);
    vi.mocked(getJobByMachineId).mockReturnValue(makeJob({ status: "completed" }));
    await reconcileRestateLocalContainers(makeConfig(true), []);
    expect(removeLocalContainer).toHaveBeenCalledWith("legacy");
  });

  it.each(["Up 10 hours", "Created", "Paused", "Restarting (1) 5 minutes ago"])("preserves Legacy containers with status %s", async (status) => {
    const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
    vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "legacy", name: "runner", status }]);
    vi.mocked(getJobByMachineId).mockReturnValue(makeJob({ status: "completed" }));
    await runPeriodicLocal(makeConfig(false));
    expect(removeLocalContainer).not.toHaveBeenCalled();
  });

  it.each(["fly-machines", "local-docker"] as const)("requires explicit admission evidence for %s", (backend) => {
    vi.mocked(readAdmission).mockReturnValue(null);
    expect(canReapFinishedRestateJob(makeJob({ dispatchId: "missing", status: "completed", executionMode: backend }))).toBe(false);
  });

  it.each(["boot", "periodic"] as const)("%s wiring retains local cleanup and Fly ownership ordering", async (entry) => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync("src/index.ts", "utf8");
    if (entry === "periodic") {
      // Pin the monitor call site as well as exercising its shared reconciliation below.
      expect(source).toContain("await reconcileRestateLocalContainers(reaperConfig(config), inFlightMachineIds)");
      // The sweep is sent before the cycle deadline, so a stalled tracker or monitor read never holds it back.
      const pollStart = source.indexOf("export async function poll(");
      const send = source.indexOf("await sweepMachines(reaperConfig(config))", pollStart);
      expect(send).toBeGreaterThan(pollStart);
      expect(send).toBeLessThan(source.indexOf("await runWithDeadline(", pollStart));
      expect(source).toContain('import { machineReaperFor, sweepMachines } from "./restate/machine-reaper.js";');
      expect(source).toContain("machineReaperFor(() => reaperConfig(config))]");
    } else {
      const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
      vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "local", name: "runner", status: "Exited" }]);
      vi.mocked(getJobByMachineId).mockReturnValue(makeJob({ dispatchId: "owned", admissionGeneration: 7, status: "completed", executionMode: "local-docker" }));
      vi.mocked(readAdmission).mockReturnValue(releasedAdmission("owned", { backend: "local-docker" }));
      await runBoot(makeConfig(false), true);
      expect(removeLocalContainer).toHaveBeenCalledWith("local");
    }
  });

  it("boot lists no Fly machine, leaving them all to the first poll's sweep", async () => {
    await runBoot(makeConfig(false));
    expect(listMachines).not.toHaveBeenCalled();
  });

  // The periodic Fly sweep runs in MachineReaper; its scenarios are in restate/machine-reaper.restate.test.ts.
  for (const entry of ["boot", "periodic"] as const) {
    it.each(["released", "held", "running", "backend-mismatch", "github-actions", "running-container-released", "running-container-held"] as const)(`${entry} local-docker: %s preserves workflow state`, async (scenario) => {
      const { listAiImplementContainers, removeLocalContainer } = await import("../local-docker.js");
      const job = makeJob({ dispatchId: "owned", admissionGeneration: 7, machineId: "leftover",
        executionMode: scenario === "github-actions" ? "github-actions" : scenario === "backend-mismatch" ? "fly-machines" : "local-docker",
        status: scenario === "running" ? "running" : "completed", dispatchedAt: Date.now() - 10 * 60 * 60 * 1000 });
      const held = scenario === "held" || scenario === "running-container-held";
      const admission = restateAdmission("owned", { backend: job.executionMode as DispatchAdmissionRecord["backend"],
        releasedAt: held ? null : 123, releaseReason: held ? null : "finalized" });
      const before = structuredClone(admission);
      vi.mocked(readAdmission).mockReturnValue(admission);
      vi.mocked(getJobByMachineId).mockReturnValue(job);
      vi.mocked(listAiImplementContainers).mockResolvedValue([{ id: "leftover", name: "runner", status: scenario.startsWith("running-container-") ? "Up 10 hours" : "Exited" }]);
      const config = makeConfig(false);
      const log = vi.spyOn(console, "log");
      if (entry === "boot") await runBoot(config, true);
      else await runPeriodicLocal(config);
      expect(removeLocalContainer).toHaveBeenCalledTimes((scenario === "released" || scenario === "running-container-released") ? 1 : 0);
      if (scenario === "released" || scenario === "running-container-released") {
        expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ machineId: "leftover", dryRun: false }));
        expect(log).toHaveBeenCalledWith(expect.stringMatching(/\[reaper\] rule=.* machine=leftover/));
      }
      expect(updateJobStatus).not.toHaveBeenCalled();
      expect(invalidateNonce).not.toHaveBeenCalled();
      expect(admission).toEqual(before);
    });
  }
});

// ---------- decideReaperAction ----------

describe("decideReaperAction", () => {
  const NOW = Date.UTC(2026, 11, 16, 12);
  const FOUR_HOURS = 4 * 3600;

  /** A session machine as a Fly launch stamps it (`buildSessionMachineConfig`), created `ageSeconds` before NOW. */
  function sessionMachine(ageSeconds: number, { tagged = true, state = "started", metadata = {} }:
    { tagged?: boolean; state?: string; metadata?: Record<string, string> } = {}): ReaperMachine {
    return {
      id: "m-1",
      state,
      created_at: new Date(NOW - ageSeconds * 1000).toISOString(),
      config: {
        metadata: {
          implementation_sandbox: "runner-isolated",
          purpose: "session",
          ...(tagged ? { dispatch_id: "d-1" } : {}),
          issue_id: "issue-1",
          issue_identifier: "ENG-1",
          repo: "test-org/test-repo",
          orchestrator_app: "my-orchestrator",
          expected_ttl_seconds: "14400",
          ...metadata,
        },
      },
    };
  }

  /** A knowledge graph refresh's kept machine (`kg-refresh-senders.ts`), its stamp set when the profile released it. */
  function keptMachine(ageSeconds: number, durableUntil?: string): ReaperMachine {
    return sessionMachine(ageSeconds, { metadata: { purpose: "durable-runner", pipeline: "kg-refresh",
      issue_id: "kg-refresh", ...(durableUntil === undefined ? {} : { durable_until: durableUntil }) } });
  }

  function facts(overrides: Partial<ReaperFacts> = {}): ReaperFacts {
    return { now: NOW, ownerApp: "my-orchestrator", job: null, jobAdmission: null, dispatchAdmission: null, ...overrides };
  }

  const finished = { ...finishedRestateJob, dispatchId: "d-1", machineId: "m-1" };
  const inFlight = { ...finished, status: "running" as const, conclusion: null, completedAt: null, machineNonce: "nonce-1" };
  /** A knowledge graph refresh's row on its kept machine, as `recordKgDispatchRow` writes it: no admission. */
  const kgRow = makeJob({ issueId: "kg-refresh", issueIdentifier: null, issueTitle: null, teamKey: null, phase: "kg-refresh",
    dispatchId: "d-kg", status: "completed", executionMode: "fly-machines", machineId: "m-1" });

  describe("a machine no job row names", () => {
    it.each([60, 5 * 3600])("keeps a tagged machine %ss old while its dispatch's admission is unreleased (run 3927's window)", (age) => {
      expect(decideReaperAction(sessionMachine(age), facts({ dispatchAdmission: restateAdmission("d-1") }))).toEqual({ action: "keep" });
    });

    it.each([60, 5 * 3600])("destroys a tagged machine %ss old once its dispatch's admission is released", (age) => {
      expect(decideReaperAction(sessionMachine(age), facts({ dispatchAdmission: releasedAdmission("d-1") })))
        .toEqual({ action: "destroy", rule: "orphan", ageSeconds: age, job: null });
    });

    it("destroys a tagged machine whose dispatch has no admission at all", () => {
      expect(decideReaperAction(sessionMachine(60), facts())).toEqual({ action: "destroy", rule: "orphan", ageSeconds: 60, job: null });
    });

    it.each([[ORPHAN_MIN_AGE_SECONDS, "keep"], [ORPHAN_MIN_AGE_SECONDS + 1, "destroy"]] as const)(
      "judges an untagged machine %ss old by its age alone: %s", (age, action) => {
        const decision = decideReaperAction(sessionMachine(age, { tagged: false }), facts({ dispatchAdmission: restateAdmission("d-1") }));
        expect(decision.action).toBe(action);
      },
    );
  });

  describe("a machine a job row names", () => {
    it("destroys the machine a finished run left after releasing its admission", () => {
      expect(decideReaperAction(sessionMachine(3600), facts({ job: finished, jobAdmission: releasedAdmission("d-1") })))
        .toEqual({ action: "destroy", rule: "stale-terminal-job", ageSeconds: 3600, job: finished });
    });

    it.each([
      ["an in-flight run, past four hours", inFlight, restateAdmission("d-1")],
      ["a finished run whose admission is still held", finished, restateAdmission("d-1")],
      ["a finished run whose admission is another generation's", finished, releasedAdmission("d-1", { generation: 8 })],
      ["a finished run whose admission is another backend's", finished, releasedAdmission("d-1", { backend: "local-docker" })],
      ["a finished job that is not Restate-owned", finished, releasedAdmission("d-1", { lifecycleOwner: { kind: "legacy" } })],
      ["a finished job with no admission", finished, null],
    ] as const)("keeps the machine of %s", (_name, job, admission) => {
      expect(decideReaperAction(sessionMachine(FOUR_HOURS + 3600), facts({ job, jobAdmission: admission }))).toEqual({ action: "keep" });
    });

    it("keeps a finished, released run's machine when the run was not on Fly", () => {
      const local = { ...finished, executionMode: "local-docker" };
      expect(decideReaperAction(sessionMachine(3600), facts({ job: local, jobAdmission: releasedAdmission("d-1", { backend: "local-docker" }) })))
        .toEqual({ action: "keep" });
    });
  });

  describe("a durable runner", () => {
    it.each([
      ["no durable_until", undefined],
      ["a durable_until an hour ahead", String(Math.floor(NOW / 1000) + 3600)],
    ])("keeps it with %s, with or without its row", (_name, until) => {
      expect(decideReaperAction(keptMachine(60, until), facts())).toEqual({ action: "keep" });
      expect(decideReaperAction(keptMachine(60, until), facts({ job: kgRow }))).toEqual({ action: "keep" });
    });

    it("destroys it past durable_until, its row present", () => {
      const machine = keptMachine(2 * 86_400, String(Math.floor(NOW / 1000) - 60));
      expect(decideReaperAction(machine, facts({ job: kgRow }))).toEqual({ action: "destroy", rule: "durable-expired", ageSeconds: 2 * 86_400, job: null });
    });

    it("destroys it when durable_until is corrupt, carrying the stamp and logging nothing", () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      expect(decideReaperAction(keptMachine(60, "soon"), facts()))
        .toEqual({ action: "destroy", rule: "durable-expired", ageSeconds: 60, job: null, corruptStamp: "soon" });
      expect(warn).not.toHaveBeenCalled();
    });
  });

  describe("machines the sweep never judges", () => {
    it("keeps a destroyed machine that would otherwise be an orphan", () => {
      expect(decideReaperAction(sessionMachine(5 * 3600, { state: "destroyed" }), facts())).toEqual({ action: "keep" });
    });

    it("keeps another orchestrator's machine that would otherwise be an orphan", () => {
      const other = sessionMachine(5 * 3600, { metadata: { orchestrator_app: "other-orchestrator" } });
      expect(decideReaperAction(other, facts())).toEqual({ action: "keep" });
    });

    it("judges every machine when this orchestrator's app is unknown", () => {
      const other = sessionMachine(5 * 3600, { metadata: { orchestrator_app: "other-orchestrator" } });
      expect(decideReaperAction(other, facts({ ownerApp: null })).action).toBe("destroy");
    });
  });
});
