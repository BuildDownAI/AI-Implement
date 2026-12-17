// Real Restate coverage for the MachineReaper object (AII-2029): the production object, `machineReaperFor`, swept through the ingress,
// with Fly, the job log, the reaper record, the webhook and the admission table mocked as `reaper.test.ts` mocks them.
// The harness replays the journal after every step,
// so each test also shows the sweep deciding the same way from the facts it journaled.
//
// Run with `npm run test:restate`; excluded from `npm test`.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getLastSweepAt, ORPHAN_MIN_AGE_SECONDS, type ReaperConfig, type ReaperDestroyOutcome, type ReaperFacts, type ReaperListing,
  type ReaperMachine,
} from "../../reaper.js";
import type { DispatchAdmissionRecord } from "../../dispatch-admission.js";
import { MACHINE_REAPER_KEY, createMachineReaper, machineReaperFor } from "../../restate/machine-reaper.js";
import { makeJob } from "../helpers/builders.js";
import type { RestateEnvironment } from "./harness.js";
import {
  VARIANTS, callObject, crashAfterFirstCall, eventually, gate, journalEntries, journalText, queryInvocations, startRetryEnabled,
  startVariants, stopAll,
} from "./harness.js";

vi.mock("../../fly-machines.js", () => ({
  listMachines: vi.fn(),
  getMachine: vi.fn(),
  destroyMachine: vi.fn(),
}));

vi.mock("../../log.js", async (importOriginal) => ({
  FINISHED_JOB_STATUSES: (await importOriginal<typeof import("../../log.js")>()).FINISHED_JOB_STATUSES,
  getJobByMachineId: vi.fn(),
  updateJobStatus: vi.fn(),
  invalidateNonce: vi.fn(),
}));

vi.mock("../../dedup.js", () => ({
  recordReaperAction: vi.fn(),
}));

vi.mock("../../notify.js", () => ({
  notifyReaperBurst: vi.fn(() => Promise.resolve()),
}));

// Default: no admission row for any dispatch id, so no job is Restate-owned and no tag holds its machine.
// Tests that need a reservation set one per case.
vi.mock("../../dispatch-admission.js", () => ({
  read: vi.fn(() => null),
}));

import { listMachines, getMachine, destroyMachine } from "../../fly-machines.js";
import { getJobByMachineId, updateJobStatus, invalidateNonce } from "../../log.js";
import { recordReaperAction } from "../../dedup.js";
import { notifyReaperBurst } from "../../notify.js";
import { read as readAdmission } from "../../dispatch-admission.js";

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

/** A creation time past the age at which an untagged machine with no job row counts as an orphan. */
function pastOrphanFloor(): string {
  return new Date(Date.now() - (ORPHAN_MIN_AGE_SECONDS + 60) * 1000).toISOString();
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

/** A session machine as a launch stamped it before launches carried their dispatch id (`buildSessionMachineConfig`). */
function makeMachine(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    name: `session-${id}`,
    state: "started",
    region: "iad",
    created_at: new Date(Date.now() - 60_000).toISOString(),
    updated_at: new Date().toISOString(),
    config: {
      image: "ghcr.io/test/runner:latest",
      env: {},
      guest: { cpu_kind: "shared", cpus: 1, memory_mb: 1024 },
      auto_destroy: false,
      restart: { policy: "no" },
      metadata: { implementation_sandbox: "runner-isolated", purpose: "session", issue_id: "issue-1", issue_identifier: "ENG-1",
        repo: "test-org/test-repo", orchestrator_app: "my-orchestrator", expected_ttl_seconds: "14400" } as Record<string, string>,
    },
    ...overrides,
  };
}

/**
 * The config the bound object reads, with no sessions app at binding,
 * as in `main()`, which binds the object before the runner-backend cache first fills.
 * Each test sets it with `useConfig` before it sweeps.
 */
let config = makeConfig(false, { flySessionsApp: null });

function useConfig(next: ReaperConfig): void {
  config = next;
}

let envs: Map<string, RestateEnvironment>;

beforeAll(async () => {
  envs = await startVariants([machineReaperFor(() => config)]);
}, 120_000);

afterAll(async () => {
  await stopAll(envs);
});

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

/** One sweep through the ingress, with no `sentAt`, so the queued-sweep guard never skips it. */
async function sweep(): Promise<void> {
  const [[label]] = VARIANTS;
  await callObject<void>(envs.get(label)!.baseUrl(), "MachineReaper", MACHINE_REAPER_KEY, "sweep", undefined);
}

// ---------- MachineReaper.sweep — orphan rule ----------

describe("MachineReaper.sweep — orphan rule", () => {
  it("destroys orphaned machine in live mode", async () => {
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-orphan");
  });

  it("does not destroy orphaned machine in dry-run mode", async () => {
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);

    useConfig(makeConfig(true));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "orphan", dryRun: true }));
  });

  it("records reaper action for orphaned machine", async () => {
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    useConfig(makeConfig(false));
    await sweep();

    expect(recordReaperAction).toHaveBeenCalledOnce();
    expect(recordReaperAction).toHaveBeenCalledWith(
      expect.objectContaining({ ruleMatched: "orphan", machineId: "m-orphan", dryRun: false }),
    );
  });

  it("keys the record by its sweep invocation and the machine, at the time the sweep judged it", async () => {
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    useConfig(makeConfig(false));
    const before = Date.now();

    await sweep();

    const [[row]] = vi.mocked(recordReaperAction).mock.calls;
    expect(row.actionKey).toMatch(/^inv_\w+\/m-orphan$/);
    expect(row.createdAt).toBeGreaterThanOrEqual(before);
    expect(row.createdAt).toBeLessThanOrEqual(Date.now());
  });

  it("logs structured [reaper] line for orphaned machine in dry-run mode", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);

    useConfig(makeConfig(true));
    await sweep();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[reaper\] rule=orphan machine=m-orphan tenant=- issue=- age_s=\d+ dry_run=true/),
    );
  });

  it("keeps a tagged machine with no job row while its dispatch's admission is unreleased (run 3927's window)", async () => {
    const machine = makeMachine("m-launching", { config: { ...makeMachine("m-launching").config, metadata: { orchestrator_app: "my-orchestrator", dispatch_id: "disp-launching" } } });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(readAdmission).mockImplementation((id) => id === "disp-launching" ? restateAdmission("disp-launching") : null);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("destroys a tagged machine with no job row once its dispatch's admission is released", async () => {
    const machine = makeMachine("m-left", { config: { ...makeMachine("m-left").config, metadata: { orchestrator_app: "my-orchestrator", dispatch_id: "disp-left" } } });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(readAdmission).mockImplementation((id) => id === "disp-left" ? releasedAdmission("disp-left") : null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-left");
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "orphan", machineId: "m-left" }));
  });
});

// ---------- MachineReaper.sweep — stale terminal job ----------

describe("MachineReaper.sweep — stale terminal job rule (a finished Restate run's leftover machine)", () => {
  beforeEach(() => {
    vi.mocked(readAdmission).mockImplementation((id) => id === "disp-done" ? releasedAdmission("disp-done") : null);
  });

  it("destroys stale terminal-job machine in live mode", async () => {
    const machine = makeMachine("m-terminal");
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-terminal");
  });

  it("does not destroy stale terminal-job machine in dry-run mode", async () => {
    const machine = makeMachine("m-terminal");
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);

    useConfig(makeConfig(true));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "stale-terminal-job", dryRun: true }));
  });

  it("records reaper action with job context for stale terminal-job machine", async () => {
    const machine = makeMachine("m-terminal");
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    useConfig(makeConfig(false));
    await sweep();

    expect(recordReaperAction).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleMatched: "stale-terminal-job",
        machineId: "m-terminal",
        tenantId: "ENG",
        issueIdentifier: "ENG-1",
        dryRun: false,
      }),
    );
  });

  it("logs structured [reaper] line for stale terminal-job machine in dry-run mode", async () => {
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const machine = makeMachine("m-terminal");
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);

    useConfig(makeConfig(true));
    await sweep();

    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringMatching(/\[reaper\] rule=stale-terminal-job machine=m-terminal tenant=ENG issue=ENG-1/),
    );
  });
});

// ---------- MachineReaper.sweep — a job's machine is its workflow's (AII-791) ----------

describe("MachineReaper.sweep — a job's machine is its workflow's (AII-791)", () => {
  /** An `ImplementationRun` still in flight on Fly, its admission held. */
  const inflightJob = makeJob({
    dispatchedAt: Date.now() - 6 * 3600_000,
    dispatchId: "disp-inflight",
    admissionGeneration: 7,
    status: "running",
    machineNonce: "nonce-abc",
    executionMode: "fly-machines",
    machineId: "m-aged",
    runnerMode: "default",
    sessionImage: "ghcr.io/builddownai/ai-implement-runner:latest",
  });

  it("keeps an in-flight Restate-owned machine past four hours", async () => {
    const oldMachine = makeMachine("m-aged", { created_at: new Date(Date.now() - 5 * 3600_000).toISOString() });
    vi.mocked(listMachines).mockResolvedValueOnce([oldMachine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(inflightJob);
    vi.mocked(readAdmission).mockReturnValue(restateAdmission("disp-inflight"));

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("keeps a finished Restate-owned machine while its admission is still held", async () => {
    vi.mocked(listMachines).mockResolvedValueOnce([makeMachine("m-terminal")] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);
    vi.mocked(readAdmission).mockReturnValue(restateAdmission("disp-done"));

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("keeps the machine of a job that is not Restate-owned, however old or finished", async () => {
    // No live launch path takes a Legacy owner on Fly; should one return, its machine is its monitor's, not the reaper's.
    const legacyJob = { ...finishedRestateJob, id: 33, dispatchId: "disp-legacy", machineId: "m-legacy" };
    const oldMachine = makeMachine("m-legacy", { created_at: new Date(Date.now() - 5 * 3600_000).toISOString() });
    vi.mocked(listMachines).mockResolvedValueOnce([oldMachine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(legacyJob);
    vi.mocked(readAdmission).mockReturnValue(releasedAdmission("disp-legacy", { lifecycleOwner: { kind: "legacy" } }));

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });
});

// ---------- MachineReaper.sweep — skips destroyed machines ----------

describe("MachineReaper.sweep — skips destroyed machines", () => {
  it("skips machines with state=destroyed", async () => {
    // Old and untagged with no job row: only its destroyed state keeps it from the orphan rule.
    const machine = makeMachine("m-dead", { state: "destroyed", created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });
});

// ---------- MachineReaper.sweep — cross-orchestrator safety ----------

describe("MachineReaper.sweep — cross-orchestrator safety", () => {
  it("skips machines tagged with a different orchestrator", async () => {
    const machine = makeMachine("m-other", { created_at: pastOrphanFloor() });
    (machine.config.metadata as Record<string, string>).orchestrator_app = "other-orchestrator";
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);

    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });
});

// ---------- MachineReaper.sweep — lastSweepAt ----------

describe("MachineReaper.sweep — lastSweepAt", () => {
  it("sets lastSweepAt after a sweep with no machines", async () => {
    vi.mocked(listMachines).mockResolvedValueOnce([] as never);

    const before = Date.now();
    useConfig(makeConfig(false));
    await sweep();

    expect(getLastSweepAt()).toBeGreaterThanOrEqual(before);
  });

  it("sets lastSweepAt after a sweep that destroys machines", async () => {
    const machine = makeMachine("m-orphan", { created_at: pastOrphanFloor() });
    vi.mocked(listMachines).mockResolvedValueOnce([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);

    const before = Date.now();
    useConfig(makeConfig(false));
    await sweep();

    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(getLastSweepAt()).toBeGreaterThanOrEqual(before);
  });
});

// ---------- MachineReaper.sweep — threshold alert ----------

describe("MachineReaper.sweep — threshold alert", () => {
  it("fires notifyReaperBurst when destroyed count exceeds threshold", async () => {
    const machines = Array.from({ length: 3 }, (_, i) => makeMachine(`m-burst-${i}`, { created_at: pastOrphanFloor() }));
    vi.mocked(listMachines).mockResolvedValueOnce(machines as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValue(undefined);

    const config = makeConfig(false, {
      reaperAlertThreshold: 2,
      notifyWebhookUrl: "https://hooks.example.com/burst",
      notifyType: "slack",
    });
    useConfig(config);
    await sweep();

    expect(notifyReaperBurst).toHaveBeenCalledOnce();
    expect(notifyReaperBurst).toHaveBeenCalledWith("slack", "https://hooks.example.com/burst", {
      count: 3,
      threshold: 2,
    });
  });

  it("does not fire notifyReaperBurst when destroyed count is at or below threshold", async () => {
    const machines = [makeMachine("m-solo-1", { created_at: pastOrphanFloor() }), makeMachine("m-solo-2", { created_at: pastOrphanFloor() })];
    vi.mocked(listMachines).mockResolvedValueOnce(machines as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValue(undefined);

    const config = makeConfig(false, {
      reaperAlertThreshold: 2,
      notifyWebhookUrl: "https://hooks.example.com/burst",
    });
    useConfig(config);
    await sweep();

    expect(destroyMachine).toHaveBeenCalledTimes(2);
    expect(notifyReaperBurst).not.toHaveBeenCalled();
  });

  it("does not fire notifyReaperBurst in dry-run mode even when threshold exceeded", async () => {
    const machines = Array.from({ length: 5 }, (_, i) => makeMachine(`m-dry-${i}`, { created_at: pastOrphanFloor() }));
    vi.mocked(listMachines).mockResolvedValueOnce(machines as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);

    const config = makeConfig(true, {
      reaperAlertThreshold: 1,
      notifyWebhookUrl: "https://hooks.example.com/burst",
    });
    useConfig(config);
    await sweep();

    expect(recordReaperAction).toHaveBeenCalledTimes(5);
    expect(notifyReaperBurst).not.toHaveBeenCalled();
  });

  it("does not fire notifyReaperBurst when webhook URL is not set", async () => {
    const machines = Array.from({ length: 5 }, (_, i) => makeMachine(`m-nowh-${i}`, { created_at: pastOrphanFloor() }));
    vi.mocked(listMachines).mockResolvedValueOnce(machines as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    vi.mocked(destroyMachine).mockResolvedValue(undefined);

    const config = makeConfig(false, { reaperAlertThreshold: 1, notifyWebhookUrl: null });
    useConfig(config);
    await sweep();

    expect(destroyMachine).toHaveBeenCalledTimes(5);
    expect(notifyReaperBurst).not.toHaveBeenCalled();
  });
});

// ---------- MachineReaper.sweep — durable-runner machines ----------

describe("MachineReaper.sweep — durable-runner machines", () => {
  /** A knowledge graph refresh's finished row on its kept machine, as `recordKgDispatchRow` writes it: no admission. */
  const terminalJob = makeJob({ id: 7, issueId: "kg-refresh", issueIdentifier: null, issueTitle: null, teamKey: null,
    phase: "kg-refresh", dispatchId: "disp-kg", status: "completed", executionMode: "fly-machines", machineId: "m-d" });

  /** A kept machine as a knowledge graph refresh stamps it: tagged with its dispatch id, which holds no admission. */
  function durableMachine(id: string, extra: Record<string, string> = {}, purpose = "durable-runner") {
    return makeMachine(id, {
      config: {
        ...makeMachine(id).config,
        metadata: { orchestrator_app: "my-orchestrator", purpose, pipeline: "kg-refresh", dispatch_id: "disp-kg", ...extra },
      },
    });
  }
  const nowSec = () => Math.floor(Date.now() / 1000);

  it("skips a durable-runner machine with no durable_until, recording nothing", async () => {
    vi.mocked(listMachines).mockResolvedValueOnce([durableMachine("m-d")] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(terminalJob);
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("skips a durable-runner machine with no job row (not an orphan)", async () => {
    vi.mocked(listMachines).mockResolvedValueOnce([durableMachine("m-d")] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("skips a durable-runner machine whose durable_until is in the future", async () => {
    const m = durableMachine("m-d", { durable_until: String(nowSec() + 3600) });
    vi.mocked(listMachines).mockResolvedValueOnce([m] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(terminalJob);
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it("destroys a durable-runner machine past durable_until with rule durable-expired", async () => {
    const m = durableMachine("m-d", { durable_until: String(nowSec() - 3600) });
    vi.mocked(listMachines).mockResolvedValueOnce([m] as never);
    vi.mocked(getMachine).mockResolvedValue(m as never);
    vi.mocked(getJobByMachineId).mockReturnValue(terminalJob);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-d");
    expect(recordReaperAction).toHaveBeenCalledTimes(1);
    expect(recordReaperAction).toHaveBeenCalledWith(
      expect.objectContaining({
        ruleMatched: "durable-expired",
        machineId: "m-d",
        tenantId: null,
        issueIdentifier: null,
        ageSeconds: expect.any(Number),
        dryRun: false,
      }),
    );
  });

  it("keeps a kept machine a new run took after the sweep listed it, recording nothing", async () => {
    const listedExpired = durableMachine("m-d", { durable_until: String(nowSec() - 3600) });
    // The new run's launch replaced the whole config: no stamp, its own dispatch id, and the machine started.
    const reused = { ...durableMachine("m-d", { dispatch_id: "disp-next" }), state: "started" };
    vi.mocked(listMachines).mockResolvedValueOnce([listedExpired] as never);
    vi.mocked(getMachine).mockResolvedValue(reused as never);
    vi.mocked(getJobByMachineId).mockReturnValue(terminalJob);
    vi.spyOn(console, "log").mockImplementation(() => {});
    useConfig(makeConfig(false));
    await sweep();
    expect(getMachine).toHaveBeenCalledWith(TOKEN, APP, "m-d");
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();
  });

  it.each(["soon", "", "NaN"])("treats durable_until %j as expired with one warning", async (bad) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(listMachines).mockResolvedValueOnce([durableMachine("m-d", { durable_until: bad })] as never);
    vi.mocked(getMachine).mockResolvedValue(durableMachine("m-d", { durable_until: bad }) as never);
    vi.mocked(getJobByMachineId).mockReturnValue(terminalJob);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    useConfig(makeConfig(false));
    await sweep();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-d");
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "durable-expired" }));
  });

  it("still destroys a session machine a finished, released run left via stale-terminal-job", async () => {
    const session = makeMachine("m-s", { config: { ...makeMachine("m-s").config,
      metadata: { orchestrator_app: "my-orchestrator", purpose: "session", dispatch_id: "disp-done" } } });
    vi.mocked(listMachines).mockResolvedValueOnce([session] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(finishedRestateJob);
    vi.mocked(readAdmission).mockImplementation((id) => id === "disp-done" ? releasedAdmission("disp-done") : null);
    vi.mocked(destroyMachine).mockResolvedValueOnce(undefined);
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-s");
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "stale-terminal-job" }));
  });

  it("dry run logs the [reaper] line for durable-expired and destroys nothing", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const m = durableMachine("m-d", { durable_until: String(nowSec() - 3600) });
    vi.mocked(listMachines).mockResolvedValueOnce([m] as never);
    vi.mocked(getMachine).mockResolvedValue(m as never);
    useConfig(makeConfig(true));
    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith(
      expect.stringMatching(/\[reaper\] rule=durable-expired machine=m-d tenant=- issue=- age_s=\d+ dry_run=true/),
    );
    expect(recordReaperAction).toHaveBeenCalledWith(
      expect.objectContaining({ ruleMatched: "durable-expired", dryRun: true }),
    );
  });
});


describe("finished Restate resource cleanup", () => {
  const job = makeJob({ dispatchId: "owned", admissionGeneration: 7,
    status: "completed", executionMode: "fly-machines", machineId: "leftover" });
  function admission(releasedAt: number | null, generation = 7) {
    return restateAdmission("owned", { generation, releasedAt, releaseReason: releasedAt === null ? null : "finalized" });
  }
  it.each([
    { count: 3, threshold: 2, alert: true },
    { count: 2, threshold: 2, alert: false },
    { count: 10, threshold: undefined, alert: false },
    { count: 11, threshold: undefined, alert: true },
  ])("counts Restate-only attempts: $count at threshold $threshold", async ({ count, threshold, alert }) => {
    vi.mocked(listMachines).mockResolvedValue(Array.from({ length: count }, (_, i) => makeMachine(`owned-${i}`)) as never);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    useConfig(makeConfig(false, {
      reaperAlertThreshold: threshold, notifyWebhookUrl: "https://hooks.example.com/burst",
    }));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledTimes(count);
    expect(recordReaperAction).toHaveBeenCalledTimes(count);
    expect(notifyReaperBurst).toHaveBeenCalledTimes(alert ? 1 : 0);
    if (alert) expect(notifyReaperBurst).toHaveBeenCalledWith("slack", "https://hooks.example.com/burst", {
      count, threshold: threshold ?? 10,
    });
  });

  it.each([
    { dryRun: false, destroyFails: false, records: 3, alert: true },
    { dryRun: false, destroyFails: true, records: 0, alert: false },
    { dryRun: true, destroyFails: false, records: 3, alert: false },
  ])("records and counts only confirmed destroys across rules: dryRun=$dryRun destroyFails=$destroyFails", async ({ dryRun, destroyFails, records, alert }) => {
    const durable = makeMachine("durable", { config: { ...makeMachine("durable").config, metadata: { orchestrator_app: "my-orchestrator",
      purpose: "durable-runner", durable_until: String(Math.floor(Date.now() / 1000) - 3600) } } });
    const machines = [makeMachine("owned"), durable, makeMachine("orphan", { created_at: pastOrphanFloor() })];
    vi.mocked(listMachines).mockResolvedValue(machines as never);
    vi.mocked(getMachine).mockResolvedValue(durable as never);
    vi.mocked(getJobByMachineId).mockImplementation((id) => id === "owned" ? job : null);
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    if (destroyFails) vi.mocked(destroyMachine).mockRejectedValue(new Error("503 unavailable"));
    else vi.mocked(destroyMachine).mockResolvedValue(undefined);
    vi.spyOn(console, "error").mockImplementation(() => {});
    useConfig(makeConfig(dryRun, {
      reaperAlertThreshold: 2, notifyWebhookUrl: "https://hooks.example.com/burst",
    }));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledTimes(dryRun ? 0 : 3);
    expect(recordReaperAction).toHaveBeenCalledTimes(records);
    for (const machine of machines) {
      if (!dryRun) expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, machine.id);
      if (records > 0) expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ machineId: machine.id, dryRun }));
    }
    expect(notifyReaperBurst).toHaveBeenCalledTimes(alert ? 1 : 0);
    if (alert) expect(notifyReaperBurst).toHaveBeenCalledWith("slack", "https://hooks.example.com/burst", { count: 3, threshold: 2 });
  });

  it("requires a webhook for Restate burst notifications", async () => {
    vi.mocked(listMachines).mockResolvedValue([makeMachine("owned")] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    useConfig(makeConfig(false, { reaperAlertThreshold: 0 }));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(notifyReaperBurst).not.toHaveBeenCalled();
  });

  it.each(["held", "nonterminal", "wrong-generation", "wrong-backend", "outer-backend", "foreign", "untagged", "destroyed", "durable", "kept-KG"])(
    "excludes %s resources from burst accounting", async (scenario) => {
      const machine = makeMachine("leftover");
      let record = admission(scenario === "held" ? null : 123, scenario === "wrong-generation" ? 8 : 7);
      // Direct admission/job mismatch, distinct from the outer Fly sweep backend fence.
      if (scenario === "wrong-backend") record = { ...record, backend: "local-docker" };
      const candidate = { ...job, status: scenario === "nonterminal" ? "running" as const : job.status };
      if (scenario === "outer-backend") {
        candidate.executionMode = "local-docker";
        record = { ...record, backend: "local-docker" };
      }
      if (scenario === "foreign") machine.config.metadata.orchestrator_app = "other";
      if (scenario === "untagged") machine.config.metadata = {} as typeof machine.config.metadata;
      if (scenario === "destroyed") machine.state = "destroyed";
      if (scenario === "durable" || scenario === "kept-KG") {
        machine.config.metadata = { ...machine.config.metadata, purpose: "durable-runner" } as typeof machine.config.metadata;
        if (scenario === "kept-KG") candidate.phase = "kg-refresh";
      }
      vi.mocked(listMachines).mockResolvedValue([machine] as never);
      vi.mocked(getJobByMachineId).mockReturnValue(candidate);
      vi.mocked(readAdmission).mockReturnValue(record);
      useConfig(makeConfig(false, {
        reaperAlertThreshold: 0, notifyWebhookUrl: "https://hooks.example.com/burst",
      }));
    await sweep();
      expect(recordReaperAction).not.toHaveBeenCalled();
      expect(destroyMachine).not.toHaveBeenCalled();
      expect(notifyReaperBurst).not.toHaveBeenCalled();
    },
  );

  it.each(["completed", "failed", "review_failed", "timed_out", "dispatch-failed"] as const)("removes the machine a released %s run left", async (status) => {
    vi.mocked(listMachines).mockResolvedValue([makeMachine("leftover", { state: "stopped" })] as never);
    vi.mocked(getJobByMachineId).mockReturnValue({ ...job, status });
    vi.mocked(readAdmission).mockReturnValue(admission(123));
    const log = vi.spyOn(console, "log");
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "leftover");
    expect(log).toHaveBeenCalledWith(expect.stringContaining("[reaper] rule=stale-terminal-job machine=leftover"));
  });
  it.each([[null, 7, "completed"], [123, 8, "completed"], [123, 7, "running"]] as const)("fences admission %s generation %s status %s", async (released, generation, status) => {
    vi.mocked(listMachines).mockResolvedValue([makeMachine("leftover")] as never);
    vi.mocked(getJobByMachineId).mockReturnValue({ ...job, status });
    vi.mocked(readAdmission).mockReturnValue(admission(released, generation));
    useConfig(makeConfig(false));
    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
  });
});

describe("MachineReaper.sweep — finished Fly runs keep their workflow state", () => {
  it.each(["released", "held", "running", "backend-mismatch", "github-actions", "running-container-released", "running-container-held"] as const)("periodic fly-machines: %s preserves workflow state", async (scenario) => {
    const job = makeJob({ dispatchId: "owned", admissionGeneration: 7, machineId: "leftover",
      executionMode: scenario === "github-actions" ? "github-actions" : scenario === "backend-mismatch" ? "local-docker" : "fly-machines",
      status: scenario === "running" ? "running" : "completed", dispatchedAt: Date.now() - 10 * 60 * 60 * 1000 });
    const held = scenario === "held" || scenario === "running-container-held";
    const admission = restateAdmission("owned", { backend: job.executionMode as DispatchAdmissionRecord["backend"],
      releasedAt: held ? null : 123, releaseReason: held ? null : "finalized" });
    const before = structuredClone(admission);
    vi.mocked(readAdmission).mockReturnValue(admission);
    vi.mocked(getJobByMachineId).mockReturnValue(job);
    vi.mocked(listMachines).mockResolvedValue([makeMachine("leftover", {
      state: "stopped", created_at: new Date(job.dispatchedAt).toISOString(),
    })] as never);
    useConfig(makeConfig(false));
    const log = vi.spyOn(console, "log");
    await sweep();
    expect(destroyMachine).toHaveBeenCalledTimes((scenario === "released" || scenario === "running-container-released") ? 1 : 0);
    if (scenario === "released" || scenario === "running-container-released") {
      expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ machineId: "leftover", dryRun: false }));
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/\[reaper\] rule=.* machine=leftover/));
    }
    expect(updateJobStatus).not.toHaveBeenCalled();
    expect(invalidateNonce).not.toHaveBeenCalled();
    expect(admission).toEqual(before);
  });
});

// ---------- what the move into Restate adds (AII-2029) ----------

describe("MachineReaper.sweep — the config it reads", () => {
  it("lists the sessions app set after the object was bound", async () => {
    vi.mocked(listMachines).mockResolvedValue([]);
    useConfig(makeConfig(false));

    await sweep();

    expect(listMachines).toHaveBeenCalledWith(TOKEN, APP);
  });

  it("destroys in the app its sweep listed, though another app was saved before the destroy", async () => {
    vi.mocked(listMachines).mockResolvedValue([makeMachine("m-orphan", { created_at: pastOrphanFloor() })] as never);
    // An operator saves another sessions app between the sweep's list and its destroy.
    vi.mocked(getJobByMachineId).mockImplementation(() => {
      useConfig(makeConfig(false, { flySessionsApp: "another-sessions-app" }));
      return null;
    });
    vi.mocked(destroyMachine).mockResolvedValue(undefined);
    useConfig(makeConfig(false));

    await sweep();

    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(destroyMachine).toHaveBeenCalledWith(TOKEN, APP, "m-orphan");
  });
});

describe("MachineReaper.sweep — run 3927's window and the journal", () => {
  it("keeps a launching machine while its admission holds, then destroys it once as an orphan after the release", async () => {
    // Run 3927: the launch created the machine before any job row carried its id, so no row names it.
    const machine = makeMachine("m-3927", { config: { ...makeMachine("m-3927").config,
      metadata: { orchestrator_app: "my-orchestrator", dispatch_id: "disp-3927" } } });
    vi.mocked(listMachines).mockResolvedValue([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue(null);
    let admission = restateAdmission("disp-3927");
    vi.mocked(readAdmission).mockImplementation((id) => (id === "disp-3927" ? admission : null));
    vi.mocked(destroyMachine).mockResolvedValue(undefined);
    useConfig(makeConfig(false));

    await sweep();
    expect(destroyMachine).not.toHaveBeenCalled();
    expect(recordReaperAction).not.toHaveBeenCalled();

    admission = releasedAdmission("disp-3927");
    await sweep();
    expect(destroyMachine).toHaveBeenCalledOnce();
    expect(recordReaperAction).toHaveBeenCalledOnce();
    expect(recordReaperAction).toHaveBeenCalledWith(expect.objectContaining({ ruleMatched: "orphan", machineId: "m-3927" }));
  });

  it("journals no machine env, Fly token or machine nonce", async () => {
    const machine = makeMachine("m-terminal", { config: { ...makeMachine("m-terminal").config, env: { AI_IMPLEMENT_RUN_TOKEN: "env-token-sentinel" } } });
    vi.mocked(listMachines).mockResolvedValue([machine] as never);
    vi.mocked(getJobByMachineId).mockReturnValue({ ...finishedRestateJob, machineNonce: "nonce-sentinel" });
    vi.mocked(readAdmission).mockImplementation((id) => (id === "disp-done" ? releasedAdmission("disp-done") : null));
    vi.mocked(destroyMachine).mockResolvedValue(undefined);
    useConfig(makeConfig(false, { flySessionsToken: "fly-token-sentinel" }));

    await sweep();

    expect(destroyMachine).toHaveBeenCalledWith("fly-token-sentinel", APP, "m-terminal");
    const [[label]] = VARIANTS;
    const env = envs.get(label)!;
    const rows = await eventually(
      () => queryInvocations(env.adminAPIBaseUrl(), `target_service_name = 'MachineReaper' AND target_handler_name = 'sweep'`),
      (found) => found.length > 0,
      { label: "MachineReaper sweep invocations" },
    );
    const text = (await Promise.all(rows.map(async (row) => journalText(await journalEntries(env.adminAPIBaseUrl(), String(row.id)))))).join("\n");
    // The journal holds this sweep's facts: the projected job and its admission.
    expect(text).toContain("ENG-1");
    expect(text).toContain("disp-done");
    for (const secret of ["env-token-sentinel", "fly-token-sentinel", "nonce-sentinel"]) expect(text).not.toContain(secret);
  });
});

describe("MachineReaper.sweep — the handler's steps", () => {
  const NOW = Date.UTC(2026, 11, 16, 12);
  const fake = {
    list: vi.fn<() => Promise<ReaperListing | null>>(),
    readFacts: vi.fn<(machine: ReaperMachine) => ReaperFacts>(),
    record: vi.fn(),
    destroy: vi.fn<() => Promise<ReaperDestroyOutcome>>(),
    alertBurst: vi.fn<(destroyCount: number) => Promise<void>>(),
    sweepEnded: vi.fn<(at: number) => void>(),
  };
  const handler = () => createMachineReaper({
    list: () => fake.list(),
    readFacts: (machine) => fake.readFacts(machine),
    record: (machineId, decision, recordedAt, actionKey) => fake.record(machineId, decision, recordedAt, actionKey),
    destroy: () => fake.destroy(),
    alertBurst: (destroyCount) => fake.alertBurst(destroyCount),
    sweepEnded: (at) => fake.sweepEnded(at),
  });
  let strictEnvs: Map<string, RestateEnvironment>;
  let retryEnv: RestateEnvironment;

  beforeAll(async () => {
    strictEnvs = await startVariants([handler()]);
    retryEnv = await startRetryEnabled([handler()], { storage: "memory" });
  }, 120_000);

  afterAll(async () => {
    await stopAll(strictEnvs);
    await retryEnv.stop();
  });

  /** A session machine with no `dispatch_id`, created `ageMs` before NOW. */
  function untagged(id: string, ageMs: number): ReaperMachine {
    return { id, state: "started", created_at: new Date(NOW - ageMs).toISOString(), config: { metadata: { orchestrator_app: "orch" } } };
  }
  /** One sweep's listing of `machines` in the sessions app. */
  const listed = (...machines: ReaperMachine[]): ReaperListing => ({ app: "sessions", machines });
  /** The facts of a machine no job row names, read on a fixed clock. */
  const noJob = (): ReaperFacts => ({ now: NOW, ownerApp: "orch", job: null, jobAdmission: null, dispatchAdmission: null });
  const strictUrl = () => strictEnvs.get(VARIANTS[0][0])!.baseUrl();
  const sweepAt = (baseUrl: string, request?: { sentAt: number }) =>
    callObject<void>(baseUrl, "MachineReaper", MACHINE_REAPER_KEY, "sweep", request);

  it.each([[ORPHAN_MIN_AGE_SECONDS, 0], [ORPHAN_MIN_AGE_SECONDS + 1, 1]] as const)(
    "judges an untagged machine %ss old on a fixed clock, destroying it %s times", async (ageSeconds, destroys) => {
      fake.list.mockResolvedValue(listed(untagged("m-u", ageSeconds * 1000)));
      fake.readFacts.mockImplementation(noJob);
      fake.destroy.mockResolvedValue("destroyed");
      await sweepAt(strictUrl());
      expect(fake.destroy).toHaveBeenCalledTimes(destroys);
      expect(fake.record).toHaveBeenCalledTimes(destroys);
    },
  );

  it("records a confirmed destroy after it, and counts it toward the burst alert", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue("destroyed");
    fake.alertBurst.mockResolvedValue(undefined);
    await sweepAt(strictUrl());
    expect(fake.record).toHaveBeenCalledOnce();
    expect(fake.destroy.mock.invocationCallOrder[0]).toBeLessThan(fake.record.mock.invocationCallOrder[0]);
    expect(fake.alertBurst).toHaveBeenCalledWith(1);
  });

  it.each(["kept", "failed"] as const)("records and counts nothing for a destroy that ended %s", async (outcome) => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue(outcome);
    await sweepAt(strictUrl());
    expect(fake.destroy).toHaveBeenCalledOnce();
    expect(fake.record).not.toHaveBeenCalled();
    expect(fake.alertBurst).not.toHaveBeenCalled();
  });

  it("runs a destroy cut off before it was journaled again, then records it once", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockImplementation(crashAfterFirstCall(async () => "destroyed" as const));
    await sweepAt(retryEnv.baseUrl());
    expect(fake.destroy).toHaveBeenCalledTimes(2);
    expect(fake.record).toHaveBeenCalledTimes(1);
  });

  it("runs a record cut off after its write again with the same key and time", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue("destroyed");
    fake.record.mockImplementation(crashAfterFirstCall(async () => undefined));
    await sweepAt(retryEnv.baseUrl());
    expect(fake.record).toHaveBeenCalledTimes(2);
    const [first, second] = fake.record.mock.calls;
    expect(second).toEqual(first);
    expect(first[2]).toBe(NOW);
    expect(first[3]).toMatch(/^inv_\w+\/m-orphan$/);
  });

  it("keys each sweep's record of a machine apart", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue("destroyed");
    await sweepAt(strictUrl());
    await sweepAt(strictUrl());
    const keys = fake.record.mock.calls.map((call) => call[3]);
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(2);
  });

  it("tries a burst alert that keeps failing three times, then ends the sweep", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue("destroyed");
    fake.alertBurst.mockRejectedValue(new Error("webhook 500"));
    await sweepAt(retryEnv.baseUrl());
    expect(fake.alertBurst).toHaveBeenCalledTimes(3);
  });

  it("marks the sweep's end with the same journaled time on every replay", async () => {
    fake.list.mockResolvedValue(listed(untagged("m-orphan", 3600_000)));
    fake.readFacts.mockImplementation(noJob);
    fake.destroy.mockResolvedValue("destroyed");
    fake.alertBurst.mockResolvedValue(undefined);
    await sweepAt(strictUrl());
    const times = fake.sweepEnded.mock.calls.map(([at]) => at);
    // The strict variant replays after every step, so the end is marked again after the burst step.
    expect(times.length).toBeGreaterThan(1);
    expect(new Set(times).size).toBe(1);
  });

  it("ends the sweep quietly when the list fails every attempt, marking nothing", async () => {
    fake.list.mockRejectedValue(new Error("fly 503"));
    await sweepAt(retryEnv.baseUrl());
    expect(fake.list).toHaveBeenCalledTimes(3);
    expect(fake.readFacts).not.toHaveBeenCalled();
    expect(fake.sweepEnded).not.toHaveBeenCalled();
  });

  it("still runs a sweep sent before one whose list failed had ended", async () => {
    const sentAt = Date.now();
    fake.list.mockRejectedValue(new Error("fly 503"));
    await sweepAt(retryEnv.baseUrl(), { sentAt });
    fake.list.mockReset().mockResolvedValue(listed());
    await sweepAt(retryEnv.baseUrl(), { sentAt });
    expect(fake.list).toHaveBeenCalledTimes(1);
  });

  // On the server's own timeouts: the strict variant replays after every step, so these counts would include re-runs.
  // Plain code such as `sweepEnded` runs on each replay, and a step runs again when its attempt ends before it is journaled.
  it("returns at once for a sweep sent before the last one ended, and runs the next one sent after", async () => {
    const listing = gate("the first sweep's list");
    fake.list.mockImplementationOnce(async () => {
      await listing.wait();
      return listed();
    }).mockResolvedValue(listed());
    const first = sweepAt(retryEnv.baseUrl(), { sentAt: Date.now() });
    await listing.reached();
    const queued = sweepAt(retryEnv.baseUrl(), { sentAt: Date.now() });
    listing.release();
    await Promise.all([first, queued]);
    expect(fake.list).toHaveBeenCalledTimes(1);
    expect(fake.sweepEnded).toHaveBeenCalledTimes(1);

    await sweepAt(retryEnv.baseUrl(), { sentAt: Date.now() });
    expect(fake.list).toHaveBeenCalledTimes(2);
  });
});
