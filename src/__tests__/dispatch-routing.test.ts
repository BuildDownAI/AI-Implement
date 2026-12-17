import { describe, expect, it, beforeEach, afterEach, vi, onTestFinished } from "vitest";
import { resolveExecutionPath, resolveExecutionBackend } from "../runner-mode.js";
import type * as DedupModule from "../dedup.js";
import type * as GateModule from "../dispatch-gate.js";
import type { TicketingProvider } from "../providers/types.js";
import type { RepoMapping } from "../config.js";
import { shouldReleaseAdmissionOnDispatchError } from "../index.js";
import { makeAppConfig, makeAppendLogEntry, makeIssue, makeMapping, makeProvider, makeRegistry, makeScopedInstallationToken } from "./helpers/builders.js";
import { fakeFetch, type FakeFetch } from "./helpers/fake-fetch.js";
import { recordRechecks } from "./helpers/fixtures/setup-checks.js";
import { githubError } from "./helpers/replies/github.js";
import { FilesystemProvider } from "../providers/filesystem.js";
import { testDir } from "./helpers/test-dir.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { testDb } from "./helpers/test-db.js";

// Mocked only for the "pre-launch failure releases the reservation" describe block below —
// dedup.js/log.js/dispatch-breaker.js/dispatch-admission.js/dispatch-gate.js stay real
// (a test database per test) so the admission release actually being exercised is the
// real transactional one, not a stub.
vi.mock("../github-app-auth.js", async (importOriginal) => ({
  isBuilddownGithubTokenSource: (await importOriginal<typeof import("../github-app-auth.js")>()).isBuilddownGithubTokenSource,
  getInstallationToken: vi.fn(),
  getScopedInstallationToken: vi.fn(),
  getAppSlug: vi.fn(),
}));

vi.mock("../local-docker.js", () => ({
  fetchLocalContainerLogs: vi.fn(),
  inspectLocalContainer: vi.fn(),
  removeLocalContainer: vi.fn(),
  startLocalRunnerContainer: vi.fn(),
  sweepExitedLocalContainers: vi.fn(),
}));

// Only mocked for the "result-based admission release/hold" describe block below —
// resolveRunnerImageForDispatch, resolveWorkflowCapabilities/resolveWorkflowContract all
// hit GitHub (image.yml / workflow probe) over real HTTP, which those tests need to bypass
// to reach postWorkflowDispatch. Everything else from these modules stays real.
vi.mock("../repo-image.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../repo-image.js")>();
  return { ...actual, resolveRunnerImageForDispatch: vi.fn(), resolveSessionImage: vi.fn() };
});

vi.mock("../fly-machines.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fly-machines.js")>();
  return { ...actual, createMachine: vi.fn(), listAppSecrets: vi.fn() };
});

vi.mock("../managed-dispatch-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../managed-dispatch-auth.js")>();
  return { ...actual, isManagedProject: vi.fn(actual.isManagedProject), prepareManagedDispatch: vi.fn(actual.prepareManagedDispatch) };
});

vi.mock("../workflow-probe.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../workflow-probe.js")>();
  return {
    ...actual,
    resolveWorkflowCapabilities: vi.fn(),
    resolveWorkflowContract: vi.fn(),
  };
});

// getBranchSha is additionally mocked for the "preparePlanningDispatch" describe block
// below (AII-898) — resolvePlanningBranch calls it to check whether a feature branch
// already exists, and those tests need to control that answer without hitting GitHub.
vi.mock("../github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github.js")>();
  // getRepoDefaultBranch is mocked so no test here reaches GitHub over real HTTP.
  return {
    ...actual,
    postWorkflowDispatch: vi.fn(),
    getBranchSha: vi.fn(actual.getBranchSha),
    getRepoDefaultBranch: vi.fn(),
    listAllOpenPullRequests: vi.fn(async () => []),
  };
});

// Only mocked (as a spy wrapping the real implementation) for the "defers
// buildPlanningContextInputs until after admission" describe block below — every other
// test in this file uses provider.id: "jira" so the real implementation already
// short-circuits to NONE_CONTEXT without a network call, and does not need call-order
// tracking.
vi.mock("../planning-context.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../planning-context.js")>();
  return { ...actual, buildPlanningContextInputs: vi.fn(actual.buildPlanningContextInputs) };
});

// The pilot lifecycle submits PlanningRun through the ingress client; this file never reaches Restate.
const planningIngress = vi.hoisted(() => ({ submit: vi.fn(), report: vi.fn() }));
vi.mock("../restate/planning-run-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../restate/planning-run-client.js")>();
  return { ...actual, createPlanningRunIngressClient: () => planningIngress };
});

const implementationIngress = vi.hoisted(() => ({ submit: vi.fn(), report: vi.fn() }));
vi.mock("../restate/implementation-run-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../restate/implementation-run-client.js")>();
  return { ...actual, createImplementationRunIngressClient: () => implementationIngress };
});

// Whole poll cycles read the host's disk only through this reader; fake it as healthy so a poll
// cycle's disk check never depends on the machine, and never makes an unrouted request.
vi.mock("../disk-space.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../disk-space.js")>(),
  readDiskSpace: () => ({ state: "pass", freeBytes: 3_000_000_000, totalBytes: 3_000_000_000 }),
}));

// A poll's disk check sends one request to Restate each cycle; these polls count every request.
vi.mock("../restate/disk-space.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../restate/disk-space.js")>(),
  checkDiskSpace: async () => {},
}));

/** A Jira project's mapping, its tracker config as validation stores it, for the describes whose provider is Jira. */
function jiraMapping(project: string, overrides: Partial<RepoMapping> = {}): RepoMapping {
  return makeMapping({
    ticketingProvider: "jira",
    ticketingConfig: {
      kind: "jira", jql: `project = ${project}`, repoFieldValue: "test-org/test-repo",
      statusFieldOverride: null, repoFieldOverride: null, profilesFieldOverride: null, baseBranchFieldOverride: null,
    },
    ...overrides,
  });
}

// Planning dispatches only with the runner callback configured (planningDispatchBlockReason, src/runner-callback.ts).
const CALLBACK_CONFIG = { runnerCallbackBaseUrl: "https://orchestrator.example", runnerTokenSecret: "secret" };

function jiraProvider(): TicketingProvider {
  return Object.assign(makeProvider({ id: "jira", issueUrl: (issue) => `https://example.atlassian.net/browse/${issue.identifier}` }), {
    listIssuesPage: vi.fn(async () => ({ issues: [], pageInfo: { hasNextPage: false, endCursor: null } })),
  });
}

// No request is expected unless a test routes it.
beforeEach(() => {
  fakeFetch({}).install();
});

// AII-783 gap-fill (review finding on PR #681): the exact four cases the blocking review
// comment asked for, tested directly against the pure decision seam dispatchSession's
// catch block now delegates to, rather than only indirectly through a full dispatch call.
describe("shouldReleaseAdmissionOnDispatchError", () => {
  it("releases when the throw happened before markLaunchAttempted, regardless of classifier", () => {
    expect(shouldReleaseAdmissionOnDispatchError(false, new Error("boom"))).toBe(true);
    expect(shouldReleaseAdmissionOnDispatchError(false, new Error("boom"), () => false)).toBe(true);
  });

  it("holds when the throw happened after markLaunchAttempted and no classifier was given", () => {
    expect(shouldReleaseAdmissionOnDispatchError(true, new Error("boom"))).toBe(false);
  });

  it("releases when the throw happened after markLaunchAttempted and the classifier matches", () => {
    expect(shouldReleaseAdmissionOnDispatchError(true, new Error("boom"), () => true)).toBe(true);
  });

  it("holds when the throw happened after markLaunchAttempted and the classifier does not match", () => {
    expect(shouldReleaseAdmissionOnDispatchError(true, new Error("boom"), () => false)).toBe(false);
  });
});

describe("resolveExecutionPath", () => {
  describe("shadow mode", () => {
    it("returns both for shadow + github-actions mapping", () => {
      expect(resolveExecutionPath("shadow", "github-actions")).toBe("both");
    });

    it("returns both for shadow + fly-machines mapping", () => {
      expect(resolveExecutionPath("shadow", "fly-machines")).toBe("both");
    });
  });

  describe("gha override", () => {
    it("returns github-actions for gha + github-actions mapping", () => {
      expect(resolveExecutionPath("gha", "github-actions")).toBe("github-actions");
    });

    it("returns github-actions for gha + fly-machines mapping (override)", () => {
      expect(resolveExecutionPath("gha", "fly-machines")).toBe("github-actions");
    });
  });

  describe("fly override", () => {
    it("returns fly-machines for fly + github-actions mapping (override)", () => {
      expect(resolveExecutionPath("fly", "github-actions")).toBe("fly-machines");
    });

    it("returns fly-machines for fly + fly-machines mapping", () => {
      expect(resolveExecutionPath("fly", "fly-machines")).toBe("fly-machines");
    });
  });

  describe("local override", () => {
    it("returns local-docker for local + github-actions mapping", () => {
      expect(resolveExecutionPath("local", "github-actions")).toBe("local-docker");
    });

    it("returns local-docker for local + fly-machines mapping", () => {
      expect(resolveExecutionPath("local", "fly-machines")).toBe("local-docker");
    });
  });

  describe("default mode — respects per-team executionMode", () => {
    it("returns github-actions when mapping is github-actions", () => {
      expect(resolveExecutionPath("default", "github-actions")).toBe("github-actions");
    });

    it("returns fly-machines when mapping is fly-machines", () => {
      expect(resolveExecutionPath("default", "fly-machines")).toBe("fly-machines");
    });
  });
});

describe("resolveExecutionBackend", () => {
  describe("shadow mode — collapses to GHA-only (no double-posting Linear comments)", () => {
    it("returns github-actions for shadow + github-actions mapping", () => {
      expect(resolveExecutionBackend("shadow", "github-actions")).toBe("github-actions");
    });

    it("returns github-actions for shadow + fly-machines mapping", () => {
      expect(resolveExecutionBackend("shadow", "fly-machines")).toBe("github-actions");
    });
  });

  describe("gha override", () => {
    it("returns github-actions for gha + github-actions mapping", () => {
      expect(resolveExecutionBackend("gha", "github-actions")).toBe("github-actions");
    });

    it("returns github-actions for gha + fly-machines mapping (override)", () => {
      expect(resolveExecutionBackend("gha", "fly-machines")).toBe("github-actions");
    });
  });

  describe("fly override", () => {
    it("returns fly-machines for fly + github-actions mapping (override)", () => {
      expect(resolveExecutionBackend("fly", "github-actions")).toBe("fly-machines");
    });

    it("returns fly-machines for fly + fly-machines mapping", () => {
      expect(resolveExecutionBackend("fly", "fly-machines")).toBe("fly-machines");
    });
  });

  describe("local override", () => {
    it("returns local-docker for local + github-actions mapping", () => {
      expect(resolveExecutionBackend("local", "github-actions")).toBe("local-docker");
    });

    it("returns local-docker for local + fly-machines mapping", () => {
      expect(resolveExecutionBackend("local", "fly-machines")).toBe("local-docker");
    });
  });

  describe("default mode — respects per-team executionMode", () => {
    it("returns github-actions when mapping is github-actions", () => {
      expect(resolveExecutionBackend("default", "github-actions")).toBe("github-actions");
    });

    it("returns fly-machines when mapping is fly-machines", () => {
      expect(resolveExecutionBackend("default", "fly-machines")).toBe("fly-machines");
    });
  });
});

// AII-783: acquireDispatch (src/dispatch-gate.ts) is the transactional final authority
// called by dispatchGitHubActions, PlanningRun reservation, and
// dispatchSession (shared by the Fly/local-docker paths for both phases). These tests
// exercise it the way two genuinely different dispatch entry points would — one team,
// one shared SQLite connection, concurrent-in-a-tick candidates — to show a single free
// slot cannot be spent twice regardless of which entry point claims it first.
describe("acquireDispatch — cross-entry-point admission (poll loop vs. another dispatch path)", () => {
  let gate: typeof GateModule;

  beforeEach(async () => {
    ({ gate } = (await testDb({ modules: { gate: () => import("../dispatch-gate.js") } })).modules);
  });

  it("an implementation (GHA) dispatch and a planning (GHA) dispatch for the same team cannot both claim the last slot", () => {
    // Simulates dispatchGitHubActions (implementation) racing PlanningRun reservation for two different candidates in the same poll tick, with the team at its
    // last free slot.
    const implementation = gate.acquireDispatch({
      dispatchId: "impl-1",
      issueId: "AII-100",
      issueIdentifier: "AII-100",
      kind: "implementation",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    const planning = gate.acquireDispatch({
      dispatchId: "plan-1",
      issueId: "AII-101",
      issueIdentifier: "AII-101",
      kind: "planning",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });

    const outcomes = [implementation, planning];
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(1);
  });

  it("a Fly-Machines dispatch and a local-Docker dispatch for the same team cannot both claim the last slot", () => {
    // Simulates dispatchFlyMachine racing dispatchLocalDocker — both flow through the
    // shared dispatchSession core, but are distinct call sites in src/index.ts.
    const fly = gate.acquireDispatch({
      dispatchId: "fly-1",
      issueId: "AII-200",
      issueIdentifier: "AII-200",
      kind: "implementation",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "fly-machines",
    });
    const local = gate.acquireDispatch({
      dispatchId: "local-1",
      issueId: "AII-201",
      issueIdentifier: "AII-201",
      kind: "implementation",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "local-docker",
    });

    const outcomes = [fly, local];
    expect(outcomes.filter((o) => o.ok)).toHaveLength(1);
    expect(outcomes.filter((o) => !o.ok)).toHaveLength(1);
  });

  it("releasing the winner's reservation lets the loser's retry succeed, still capped at one active slot", () => {
    const winner = gate.acquireDispatch({
      dispatchId: "winner",
      issueId: "AII-300",
      issueIdentifier: "AII-300",
      kind: "implementation",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(winner.ok).toBe(true);

    const loser = gate.acquireDispatch({
      dispatchId: "loser",
      issueId: "AII-301",
      issueIdentifier: "AII-301",
      kind: "planning",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(loser).toEqual({ ok: false, reason: "at_capacity", count: 1, cap: 1 });

    if (winner.ok) winner.release("finalized");

    const retry = gate.acquireDispatch({
      dispatchId: "loser",
      issueId: "AII-301",
      issueIdentifier: "AII-301",
      kind: "planning",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(retry.ok).toBe(true);

    const thirdClaimant = gate.acquireDispatch({
      dispatchId: "third",
      issueId: "AII-302",
      issueIdentifier: "AII-302",
      kind: "implementation",
      teamKey: "AII",
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(thirdClaimant).toEqual({ ok: false, reason: "at_capacity", count: 1, cap: 1 });
  });
});

// AII-783 gap-fill (review finding on PR #681): acquireDispatch's transaction alone only
// reserves. dispatch-gate.test.ts's "updateJobStatus — releases..." suite covers the
// post-launch, verified-terminal-via-monitor release half. Nothing previously exercised
// the *other* half the review named explicitly: a throw between acquire and the real
// launch call (e.g. an installation-token mint failure) must be classified as a
// definitive non-launch and release the reservation, via the real dispatchGitHubActions /
// dispatchLocalDocker entry points rather than a stub. Only the external launch call
// (getInstallationToken, startLocalRunnerContainer) is mocked; dedup/log/dispatch-breaker/
// dispatch-admission/dispatch-gate all run for real against a test database, so a
// regression that silently swallowed-without-releasing (or double-released) the
// reservation would be caught by the capacity assertion below.
describe("dispatch entry points — pre-launch failure releases the reservation (AII-783 gap-fill)", () => {
  const loaders = {
    dedup: () => import("../dedup.js"),
    gate: () => import("../dispatch-gate.js"),
    admission: () => import("../dispatch-admission.js"),
    githubAppAuth: () => import("../github-app-auth.js"),
    localDocker: () => import("../local-docker.js"),
    planningLaunch: () => import("../planning-launch.js"),
    indexModule: () => import("../index.js"),
  };
  let dedup: typeof DedupModule;
  let gate: typeof GateModule;
  let admission: typeof import("../dispatch-admission.js");
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let localDocker: typeof import("../local-docker.js");
  let planningLaunch: typeof import("../planning-launch.js");

  const issue = makeIssue();
  // The poll loop dispatches planning only for a mapping with planning on.
  const mapping = makeMapping({ planningEnabled: true });
  const provider = makeProvider();
  const prior = { count: 0, lastDispatchedAt: null };

  beforeEach(async () => {
    ({ dedup, gate, admission, githubAppAuth, localDocker, planningLaunch, indexModule } = (await testDb({ modules: loaders })).modules);
  });

  it("dispatchGitHubActions: an installation-token mint failure after acquire releases the reservation", async () => {
    vi.mocked(githubAppAuth.getInstallationToken).mockRejectedValue(new Error("mint failed"));

    await expect(
      indexModule.dispatchGitHubActions(makeAppConfig(), provider, issue, mapping, prior, "default", mapping.defaultBranch, null),
    ).rejects.toThrow("mint failed");

    // The exact reservation (same issue, same team) is free again, not just the count —
    // proving occupancy was released, not only capacity.
    const retry = gate.acquireDispatch({
      dispatchId: "retry-gha",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(retry.ok).toBe(true);
  });

  it("dispatchLocalDocker: a throw before markLaunchAttempted (installation-token mint failure) releases the reservation", async () => {
    vi.mocked(githubAppAuth.getScopedInstallationToken).mockRejectedValue(new Error("mint failed"));
    const config = makeAppConfig({ anthropicApiKey: "sk-test" });

    await expect(
      indexModule.dispatchLocalDocker(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null),
    ).rejects.toThrow("mint failed");

    expect(localDocker.startLocalRunnerContainer).not.toHaveBeenCalled();
    expect(githubAppAuth.getScopedInstallationToken).toHaveBeenCalledWith("id", "key", mapping.owner, { repositories: [mapping.repo] });

    const retry = gate.acquireDispatch({
      dispatchId: "retry-local-before",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "local-docker",
    });
    expect(retry.ok).toBe(true);
  });

  it("dispatchLocalDocker: a run-token mint failure releases the reservation and never calls the backend", async () => {
    vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
    const config = makeAppConfig({
      anthropicApiKey: "sk-test",
      runnerCallbackBaseUrl: "http://localhost:9000",
      runnerTokenSecret: "secret",
    });
    // Make every mint throw without touching the code under test.
    dedup.getDb().exec("DROP TABLE runner_tokens");

    await expect(
      indexModule.dispatchLocalDocker(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null),
    ).rejects.toThrow(/runner_tokens/);

    expect(localDocker.startLocalRunnerContainer).not.toHaveBeenCalled();

    const retry = gate.acquireDispatch({
      dispatchId: "retry-local-mint",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "local-docker",
    });
    expect(retry.ok).toBe(true);
  });

  it("dispatchLocalDocker: a throw after markLaunchAttempted (container launch failure) holds the reservation — docker's CLI response can be lost after the container was actually created (AII-783 review, second round, on PR #681)", async () => {
    vi.mocked(githubAppAuth.getScopedInstallationToken).mockResolvedValue(makeScopedInstallationToken({ token: "gh-token" }));
    vi.mocked(localDocker.startLocalRunnerContainer).mockImplementation(async (input) => {
      input.onBeforeLaunch?.();
      throw new Error("docker run failed");
    });
    const config = makeAppConfig({ anthropicApiKey: "sk-test" });

    await expect(
      indexModule.dispatchLocalDocker(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null),
    ).rejects.toThrow("docker run failed");

    expect(localDocker.startLocalRunnerContainer).toHaveBeenCalledOnce();
    expect(githubAppAuth.getScopedInstallationToken).toHaveBeenCalledWith("id", "key", mapping.owner, { repositories: [mapping.repo] });
    expect(vi.mocked(localDocker.startLocalRunnerContainer).mock.calls[0]![0]).toEqual(
      expect.objectContaining({ githubToken: "gh-token" }),
    );

    // The original reservation is still occupying the issue's slot — a same-issue
    // retry must not be admitted a second time until the matching Legacy monitor
    // (or the stale-admission sweep) confirms the backend actually never launched.
    const retry = gate.acquireDispatch({
      dispatchId: "retry-local-after",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "local-docker",
    });
    expect(retry.ok).toBe(false);
  });

  describe("launchPlanningSession (AII-1053)", () => {
    const planningConfig = makeAppConfig({ anthropicApiKey: "sk-test", ...CALLBACK_CONFIG });

    async function launch(reservation?: import("../index.js").HeldReservation) {
      return planningLaunch.launchPlanningSession({
        config: planningConfig, provider, issue, mapping, execPath: "local-docker", runnerMode: "default",
        resolvedPlanningBranch: "main", planningFieldValue: null, reservation,
        deps: {
          dispatchSession: indexModule.dispatchSession,
          isDefinitiveFlyRejectionError: () => false,
          isDefinitiveLocalDockerLaunchFailure: () => false,
          shouldReleaseAdmissionOnDispatchError: indexModule.shouldReleaseAdmissionOnDispatchError,
        },
      });
    }

    beforeEach(() => {
      vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
      vi.mocked(localDocker.startLocalRunnerContainer).mockResolvedValue({ containerId: "c-1", containerName: "n" });
    });

    it("no reservation: acquires exactly one Legacy reservation", async () => {
      const result = await launch();
      expect(result).toEqual({ outcome: "accepted", machineId: "c-1", executionMode: "local-docker" });
      const rows = dedup.getDb().prepare("SELECT dispatch_id FROM dispatch_admissions").all() as { dispatch_id: string }[];
      expect(rows).toHaveLength(1);
      expect(admission.read(rows[0].dispatch_id)?.lifecycleOwner).toEqual({ kind: "legacy" });
    });

    it("with a reservation: does not acquire, logs the given dispatch id and generation, never releases it", async () => {
      const held = gate.acquireDispatch({
        dispatchId: "held-1", issueId: issue.id, issueIdentifier: issue.identifier, kind: "planning",
        teamKey: issue.scopeKey, maxInProgressAiIssues: 1, backend: "local-docker",
      });
      if (!held.ok) throw new Error("setup");
      const result = await launch({ dispatchId: "held-1", admission: held });
      expect(result.outcome).toBe("accepted");
      const admRows = dedup.getDb().prepare("SELECT COUNT(*) AS n FROM dispatch_admissions").get() as { n: number };
      expect(admRows.n).toBe(1);
      const row = dedup.getDb().prepare("SELECT dispatch_id, admission_generation FROM dispatch_log").get() as Record<string, unknown>;
      expect(row).toEqual({ dispatch_id: "held-1", admission_generation: held.admissionGeneration });
    });

    it("with a reservation: a pre-launch throw is rejected and leaves the reservation held", async () => {
      vi.mocked(githubAppAuth.getInstallationToken).mockRejectedValue(new Error("mint failed"));
      const held = gate.acquireDispatch({
        dispatchId: "held-2", issueId: issue.id, issueIdentifier: issue.identifier, kind: "planning",
        teamKey: issue.scopeKey, maxInProgressAiIssues: 1, backend: "local-docker",
      });
      if (!held.ok) throw new Error("setup");
      expect((await launch({ dispatchId: "held-2", admission: held })).outcome).toBe("rejected");
      const released = dedup.getDb().prepare("SELECT released_at FROM dispatch_admissions WHERE dispatch_id = 'held-2'").get() as { released_at: number | null };
      expect(released.released_at).toBeNull();
    });
  });
});

// AII-853: Fly and local children boot with a token scoped to the target repository
// alone, for implementation, shadow and planning dispatches. A narrow-mint failure
// launches nothing and never substitutes the installation-wide token.
describe("Fly and local boot tokens are scoped to the target repository (AII-853)", () => {
  let gate: typeof GateModule;
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let localDocker: typeof import("../local-docker.js");
  let flyMachines: typeof import("../fly-machines.js");
  let repoImage: typeof import("../repo-image.js");

  // A Jira issue in the AII project, in the snapshot's Ready bucket.
  const issue = makeIssue({ identifier: "AII-853", scopeKey: "AII", nativeStatus: "Ready" });

  const mapping = makeMapping({
    owner: "eudoxus",
    repo: "AI-Implement",
    ticketingProvider: "jira",
    ticketingConfig: {
      kind: "jira", jql: "project = AII", repoFieldValue: "eudoxus/AI-Implement",
      statusFieldOverride: null, repoFieldOverride: null, profilesFieldOverride: null, baseBranchFieldOverride: null,
    },
  });

  const provider = jiraProvider();

  const prior = { count: 0, lastDispatchedAt: null };
  const config = makeAppConfig({
    anthropicApiKey: "sk-test",
    flySessionsToken: "fly-token",
    flySessionsApp: "fly-app",
  });

  const planningCtx = (backend: "fly-machines" | "local-docker") => ({
    backend,
    runnerMode: "default",
    resolvedPlanningBranch: mapping.defaultBranch,
    planningFieldValue: null,
  });

  const SCOPED_REQUEST = { repositories: ["AI-Implement"] };

  beforeEach(async () => {
    ({ gate, githubAppAuth, localDocker, flyMachines, repoImage, indexModule } = (await testDb({
      modules: {
        gate: () => import("../dispatch-gate.js"),
        githubAppAuth: () => import("../github-app-auth.js"),
        localDocker: () => import("../local-docker.js"),
        flyMachines: () => import("../fly-machines.js"),
        repoImage: () => import("../repo-image.js"),
        indexModule: () => import("../index.js"),
      },
    })).modules);

    vi.mocked(githubAppAuth.getInstallationToken).mockReset().mockResolvedValue("broad-token");
    vi.mocked(githubAppAuth.getScopedInstallationToken).mockReset().mockResolvedValue(makeScopedInstallationToken());
    vi.mocked(repoImage.resolveSessionImage).mockReset().mockResolvedValue({ image: "session-image", source: "default" } as never);
    vi.mocked(flyMachines.listAppSecrets).mockReset().mockResolvedValue([]);
    vi.mocked(flyMachines.createMachine).mockReset().mockResolvedValue({ id: "m1", name: "machine-1" } as never);
    vi.mocked(localDocker.startLocalRunnerContainer).mockReset().mockResolvedValue({ containerId: "c1234567890123", containerName: "container-1" } as never);
  });

  function expectScopedOnly() {
    expect(githubAppAuth.getScopedInstallationToken).toHaveBeenCalledWith("id", "key", "eudoxus", SCOPED_REQUEST);
    expect(githubAppAuth.getInstallationToken).not.toHaveBeenCalled();
  }

  function flyConfigJson(): string {
    expect(flyMachines.createMachine).toHaveBeenCalledOnce();
    return JSON.stringify(vi.mocked(flyMachines.createMachine).mock.calls[0]![2]);
  }

  function expectFreeSlot(backend: "fly-machines" | "local-docker", kind: "implementation" | "planning") {
    const retry = gate.acquireDispatch({
      dispatchId: `retry-${backend}-${kind}`,
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind,
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend,
    });
    expect(retry.ok).toBe(true);
  }

  it("Fly implementation boots with the scoped token", async () => {
    await indexModule.dispatchFlyMachine(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

    expectScopedOnly();
    const json = flyConfigJson();
    expect(json).toContain("scoped-token");
    expect(json).not.toContain("broad-token");
    expect(repoImage.resolveSessionImage).toHaveBeenCalledWith(expect.objectContaining({ token: "scoped-token" }));
  });

  it("a stamped orchestrator boots the Fly implementation on its paired runner image", async () => {
    const STAMP = "registry.fly.io/ai-implement-sessions:deployment-abc";
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    try {
      vi.mocked(repoImage.resolveSessionImage).mockImplementation(async ({ defaultImage }) => ({ image: defaultImage, source: "default" }) as never);

      await indexModule.dispatchFlyMachine(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

      expect(repoImage.resolveSessionImage).toHaveBeenCalledWith(expect.objectContaining({ defaultImage: STAMP }));
      expect(JSON.parse(flyConfigJson()).config.image).toBe(STAMP);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("Fly shadow implementation boots with the scoped token", async () => {
    await indexModule.dispatchFlyMachine(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null, true);

    expectScopedOnly();
    const json = flyConfigJson();
    expect(json).toContain("scoped-token");
    expect(json).not.toContain("broad-token");
  });

  it("local implementation boots with the scoped token", async () => {
    await indexModule.dispatchLocalDocker(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

    expectScopedOnly();
    expect(vi.mocked(localDocker.startLocalRunnerContainer).mock.calls[0]![0]).toEqual(
      expect.objectContaining({ githubToken: "scoped-token" }),
    );
  });

  it("Fly implementation: a narrow-mint failure launches nothing, falls back to nothing and frees the slot", async () => {
    vi.mocked(githubAppAuth.getScopedInstallationToken).mockRejectedValue(new Error("mint failed"));

    await expect(
      indexModule.dispatchFlyMachine(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null),
    ).rejects.toThrow("mint failed");

    expect(flyMachines.createMachine).not.toHaveBeenCalled();
    expect(githubAppAuth.getInstallationToken).not.toHaveBeenCalled();
    expectFreeSlot("fly-machines", "implementation");
  });

  it.each(["fly-machines", "local-docker"] as const)("%s planning defers credential minting to the workflow", async (backend) => {
    const status = await import("../restate/status.js");
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    onTestFinished(() => status.resetRestateStatus());
    planningIngress.submit.mockReset().mockResolvedValue({ status: "accepted" });
    vi.mocked(githubAppAuth.getScopedInstallationToken).mockRejectedValue(new Error("mint failed"));
    await indexModule.dispatchPlanning(config, provider, issue, mapping, planningCtx(backend));
    expect(planningIngress.submit).toHaveBeenCalledOnce();
    expect(githubAppAuth.getScopedInstallationToken).not.toHaveBeenCalled();
    expect(githubAppAuth.getInstallationToken).not.toHaveBeenCalled();
    expect(flyMachines.createMachine).not.toHaveBeenCalled();
    expect(localDocker.startLocalRunnerContainer).not.toHaveBeenCalled();
    expectFreeSlot(backend, "planning");
  });
});

// AII-783 review on PR #681 (finding 2): the non-thrown, result.outcome-based release/hold
// branch — `if (result.outcome === "rejected") admission.release(...)` — had zero coverage
// in dispatchGitHubActions. This exercises its check: "rejected" (a 4xx GitHub
// itself refused) must free the reservation, while "unknown" (e.g. a 5xx or a lost response)
// must leave it held, since the run may have actually started. Only postWorkflowDispatch and
// the image/workflow-contract probes are mocked; dedup/log/dispatch-breaker/dispatch-admission/
// dispatch-gate all run for real against a test database, so the assertions below check the
// actual reservation state, not a stub's call count.
describe("dispatchGitHubActions — result.outcome admission release/hold (AII-783 review on PR #681)", () => {
  const loaders = {
    gate: () => import("../dispatch-gate.js"),
    githubAppAuth: () => import("../github-app-auth.js"),
    repoImage: () => import("../repo-image.js"),
    workflowProbe: () => import("../workflow-probe.js"),
    github: () => import("../github.js"),
    indexModule: () => import("../index.js"),
  };
  let gate: typeof GateModule;
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let repoImage: typeof import("../repo-image.js");
  let workflowProbe: typeof import("../workflow-probe.js");
  let github: typeof import("../github.js");

  // A Jira issue is dispatched for implementation once its status reads "Plan Approved", and for planning while it reads "Ready".
  const issue = makeIssue({ nativeStatus: "Plan Approved" });
  const mapping = jiraMapping("ENG", { planningEnabled: true });

  // provider.id is deliberately not "linear": buildPlanningContextInputs short-circuits to
  // NONE_CONTEXT without any network call whenever ticketingProviderId !== "linear", which
  // keeps this test independent of whether Linear auth env vars happen to be set.
  const provider = jiraProvider();

  const prior = { count: 0, lastDispatchedAt: null };
  const config = makeAppConfig(CALLBACK_CONFIG);

  beforeEach(async () => {
    ({ gate, githubAppAuth, repoImage, workflowProbe, github, indexModule } = (await testDb({ modules: loaders })).modules);

    vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
    vi.mocked(repoImage.resolveRunnerImageForDispatch).mockResolvedValue(undefined);
    vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue({
      contract: "legacy",
      supportsRunPublicationToken: false,
      supportsAttemptCorrelation: false,
    });
    vi.mocked(workflowProbe.resolveWorkflowContract).mockResolvedValue("legacy");
  });

  it("dispatchGitHubActions: outcome 'rejected' releases the reservation", async () => {
    vi.mocked(github.postWorkflowDispatch).mockResolvedValue({
      success: false,
      status: 422,
      error: "unexpected inputs",
      outcome: "rejected",
    });

    await indexModule.dispatchGitHubActions(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

    // The exact reservation is free again — a definitive GitHub-side refusal never launched.
    const retry = gate.acquireDispatch({
      dispatchId: "retry-gha-rejected",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(retry.ok).toBe(true);
  });

  it("dispatchGitHubActions keeps the GitHub image default even when a Fly stamp exists", async () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", "registry.fly.io/ai-implement-sessions:deployment-abc");
    try {
      vi.mocked(github.postWorkflowDispatch).mockResolvedValue({
        success: false,
        status: 422,
        error: "unexpected inputs",
        outcome: "rejected",
      });

      await indexModule.dispatchGitHubActions(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

      expect(repoImage.resolveRunnerImageForDispatch).toHaveBeenCalledWith(
        expect.objectContaining({ defaultImage: config.sessionImage }),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("dispatchGitHubActions: outcome 'unknown' holds the reservation", async () => {
    vi.mocked(github.postWorkflowDispatch).mockResolvedValue({
      success: false,
      status: 503,
      error: "upstream timeout",
      outcome: "unknown",
    });

    await indexModule.dispatchGitHubActions(config, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);

    // An ambiguous failure (the run may have actually started) must not free the slot.
    const retry = gate.acquireDispatch({
      dispatchId: "retry-gha-unknown",
      issueId: issue.id,
      issueIdentifier: issue.identifier,
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(retry).toEqual({ ok: false, reason: "occupied", count: 1, cap: 1 });
  });

  describe("private transport capability (AII-983)", () => {
    const envelopeCaps = (supportsPrivateRunConfig?: boolean) => ({
      contract: "envelope" as const,
      supportsRunPublicationToken: true,
      supportsAttemptCorrelation: false,
      ...(supportsPrivateRunConfig !== undefined ? { supportsPrivateRunConfig } : {}),
    });
    const tokenConfig = makeAppConfig({ runnerTokenSecret: "runner-token-secret-with-enough-entropy", runnerCallbackBaseUrl: "https://orch.example.com" });
    const sent = () => vi.mocked(github.postWorkflowDispatch).mock.calls[0]![0];

    beforeEach(() => {
      vi.mocked(github.postWorkflowDispatch).mockReset().mockResolvedValue({ success: true, status: 204, outcome: "accepted" } as never);
      // An accepted implementation dispatch then looks for its run once (findWorkflowRunId); none is listed yet.
      fakeFetch({
        [`GET /repos/${mapping.owner}/${mapping.repo}/actions/workflows/${mapping.workflowFile}/runs`]: { json: { total_count: 0, workflow_runs: [] } },
      }).install();
    });

    it("implementation: capable reader gets bearers only in credentials", async () => {
      const { decodeTrustedRunConfig, decodeRunConfig } = await import("../run-config.js");
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue(envelopeCaps(true));
      await indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);
      const inputs = sent().inputs;
      const creds = decodeTrustedRunConfig(inputs.run_config!).credentials;
      expect(creds?.resultToken).toBeTruthy();
      expect(creds?.progressToken).toBeTruthy();
      expect(decodeRunConfig(inputs.run_config!).credentials).toBeUndefined();
      expect(inputs.run_token).toBe("");
      expect("run_progress_token" in inputs).toBe(false);
      expect("run_publication_token" in inputs).toBe(false);
    });

    it("implementation: envelope reader without the private marker keeps masked top-level tokens", async () => {
      const { decodeTrustedRunConfig } = await import("../run-config.js");
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue(envelopeCaps(undefined));
      await indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null);
      const inputs = sent().inputs;
      expect(decodeTrustedRunConfig(inputs.run_config!).credentials).toBeUndefined();
      expect(inputs.run_token).toBeTruthy();
      expect(inputs.run_progress_token).toBeTruthy();
    });

  });

  describe("protected transport fails closed on production paths (AII-983)", () => {
    const priv = { version: 1 as const, attemptToken: "private-attempt-secret" };
    const caps = (extra: Record<string, unknown>) => ({
      contract: "envelope" as const, supportsRunPublicationToken: true, supportsAttemptCorrelation: false, ...extra,
    });
    const tokenConfig = makeAppConfig({ runnerTokenSecret: "runner-token-secret-with-enough-entropy", runnerCallbackBaseUrl: "https://orch.example.com" });
    /** The workflow-dispatch POST, and the run lookup an accepted implementation dispatch makes once. */
    const DISPATCHES = `POST /repos/${mapping.owner}/${mapping.repo}/actions/workflows/${mapping.workflowFile}/dispatches` as const;
    const RUNS = `GET /repos/${mapping.owner}/${mapping.repo}/actions/workflows/${mapping.workflowFile}/runs` as const;
    let api: FakeFetch;

    beforeEach(() => {
      // postWorkflowDispatch is mocked, so a dispatch here sends nothing unless a test routes it.
      api = fakeFetch({ [RUNS]: { json: { total_count: 0, workflow_runs: [] } } }).install();
      vi.mocked(github.postWorkflowDispatch).mockReset().mockResolvedValue({ success: true, status: 204, outcome: "accepted" } as never);
    });

    const failures: Array<[string, () => Promise<unknown>]> = [
      ["unsupported reader (false)", () => Promise.resolve(caps({ supportsPrivateRunConfig: false }))],
      ["envelope without the marker", () => Promise.resolve(caps({}))],
      ["legacy-contract reader", () => Promise.resolve({ contract: "legacy", supportsRunPublicationToken: false, supportsAttemptCorrelation: false })],
      ["failed probe", () => Promise.reject(new Error("probe down"))],
    ];

    it.each(failures)("implementation: supplied credentials on %s throw before launch and release admission", async (_n, impl) => {
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockImplementation(impl as never);
      await expect(
        indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null, priv),
      ).rejects.toThrow();
      expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
      expect(api.calls).toEqual([]);
      const retry = gate.acquireDispatch({
        dispatchId: "retry-impl-protected", issueId: issue.id, issueIdentifier: issue.identifier,
        kind: "implementation", teamKey: issue.scopeKey, maxInProgressAiIssues: 1, backend: "github-actions",
      });
      expect(retry.ok).toBe(true);
    });

    it("implementation: capable reader carries supplied credentials alongside the bearers", async () => {
      const { decodeTrustedRunConfig } = await import("../run-config.js");
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue(caps({ supportsPrivateRunConfig: true }));
      await indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null, priv);
      const inputs = vi.mocked(github.postWorkflowDispatch).mock.calls[0]![0].inputs;
      const creds = decodeTrustedRunConfig(inputs.run_config!).credentials!;
      expect(creds.attemptToken).toBe("private-attempt-secret");
      expect(creds.resultToken).toBeTruthy();
      expect(inputs.run_token).toBe("");
    });


    it.each([
      ["implementation", () => indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null)],
    ])("%s: legacy-contract reader with no protected input still dispatches with legacy inputs", async (_k, call) => {
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue(
        { contract: "legacy", supportsRunPublicationToken: false, supportsAttemptCorrelation: false } as never,
      );
      await call();
      const inputs = vi.mocked(github.postWorkflowDispatch).mock.calls[0]![0].inputs;
      expect(inputs.run_config).toBeUndefined();
      expect(inputs.run_token).toBeTruthy();
    });

    it("implementation: a 422 retry resends the private run_config byte-identical", async () => {
      const actual = await vi.importActual<typeof import("../github.js")>("../github.js");
      vi.mocked(github.postWorkflowDispatch).mockImplementation(actual.postWorkflowDispatch);
      vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue(caps({ supportsPrivateRunConfig: true }));
      const github422 = fakeFetch({
        // GitHub refuses an input the target workflow does not declare, then accepts the retry without it.
        [DISPATCHES]: [githubError(422, 'Unexpected inputs provided: ["issue_identifier"]'), { status: 204 }],
        [RUNS]: { json: { total_count: 0, workflow_runs: [] } },
      }).install();
      await indexModule.dispatchGitHubActions(tokenConfig, provider, issue, mapping, prior, "default", mapping.defaultBranch, null, priv);
      const dispatchCalls = github422.calls.filter((c) => c.path.endsWith("/dispatches"));
      expect(dispatchCalls).toHaveLength(2);
      const bodies = dispatchCalls.map((c) => JSON.parse(c.body).inputs as Record<string, string>);
      expect(bodies[1]!.run_config).toBe(bodies[0]!.run_config);
      expect(bodies[0]!.run_config).toBeTruthy();
      expect("issue_identifier" in bodies[1]!).toBe(false);
      expect(bodies[1]!.run_token).toBe("");
      expect("run_progress_token" in bodies[1]!).toBe(false);
    });
  });

});

// AII-783 second review round on PR #681: an earlier version of this refactor moved the
// pre-admission checks (checkForcedPathEligibility, validateIssueBaseBranch) out of
// dispatchPlanning into preparePlanningDispatch, but left buildPlanningContextInputs — a
// real Linear GraphQL call — as dispatchPlanning's actual first statement, executing on
// every attempt before acquireDispatch ran on either the GHA or fly-machines/local-docker
// path. These tests exercise the fix directly: pre-occupy the team's only capacity slot so
// dispatchPlanning's own admission check is guaranteed to fail, then assert the Linear
// call never happened — the failure mode the original bug could not have caught, since
// provider.id: "jira" alone makes buildPlanningContextInputs a no-op regardless of when
// it runs.
describe("dispatchPlanning defers buildPlanningContextInputs until after admission (AII-783 second review round on PR #681)", () => {
  const loaders = {
    gate: () => import("../dispatch-gate.js"),
    githubAppAuth: () => import("../github-app-auth.js"),
    repoImage: () => import("../repo-image.js"),
    workflowProbe: () => import("../workflow-probe.js"),
    github: () => import("../github.js"),
    localDocker: () => import("../local-docker.js"),
    planningContext: () => import("../planning-context.js"),
    indexModule: () => import("../index.js"),
  };
  let gate: typeof GateModule;
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let repoImage: typeof import("../repo-image.js");
  let workflowProbe: typeof import("../workflow-probe.js");
  let github: typeof import("../github.js");
  let localDocker: typeof import("../local-docker.js");
  let planningContext: typeof import("../planning-context.js");

  const issue = makeIssue();
  const mapping = makeMapping({ maxInProgressAiIssues: 1, planningEnabled: true });
  const config = makeAppConfig(CALLBACK_CONFIG);

  // Linear-tracked, so buildPlanningContextInputs would take the real network-call
  // branch if it were ever reached — isLinearAuthConfigured() is false in this test env
  // (no Linear env vars set), so a *reached* call still resolves to NONE_CONTEXT rather
  // than throwing, but the mock records that it was invoked at all.
  const provider = makeProvider();

  const planningCtx = {
    backend: "github-actions" as const,
    runnerMode: "default",
    resolvedPlanningBranch: mapping.defaultBranch,
    planningFieldValue: null,
  };

  const localPlanningCtx = {
    backend: "local-docker" as const,
    runnerMode: "default",
    resolvedPlanningBranch: mapping.defaultBranch,
    planningFieldValue: null,
  };

  beforeEach(async () => {
    ({ gate, githubAppAuth, repoImage, workflowProbe, github, localDocker, planningContext, indexModule } =
      (await testDb({ modules: loaders })).modules);

    vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
    vi.mocked(repoImage.resolveRunnerImageForDispatch).mockResolvedValue(undefined);
    vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue({
      contract: "legacy",
      supportsRunPublicationToken: false,
      supportsAttemptCorrelation: false,
    });
    vi.mocked(workflowProbe.resolveWorkflowContract).mockResolvedValue("legacy");
    vi.mocked(planningContext.buildPlanningContextInputs).mockClear();
    vi.mocked(github.postWorkflowDispatch).mockClear();
    vi.mocked(localDocker.startLocalRunnerContainer).mockClear();
  });

  it("GHA path: never fetches planning context when the team's capacity is already spent", async () => {
    const occupied = gate.acquireDispatch({
      dispatchId: "occupy-gha",
      issueId: "issue-other-1",
      issueIdentifier: "ENG-91",
      kind: "implementation",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "github-actions",
    });
    expect(occupied.ok).toBe(true);

    await indexModule.dispatchPlanning(config, provider, issue, mapping, planningCtx);

    expect(planningContext.buildPlanningContextInputs).not.toHaveBeenCalled();
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("GHA path: submits without fetching launch context", async () => {
    const status = await import("../restate/status.js");
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    onTestFinished(() => status.resetRestateStatus());
    planningIngress.submit.mockReset().mockResolvedValue({ status: "accepted" });
    vi.mocked(github.postWorkflowDispatch).mockResolvedValue({
      success: true,
      status: 204,
      outcome: "accepted",
    });

    await indexModule.dispatchPlanning(config, provider, issue, mapping, planningCtx);

    expect(planningContext.buildPlanningContextInputs).not.toHaveBeenCalled();
    expect(planningIngress.submit).toHaveBeenCalledTimes(1);
  });

  it("local-docker path: never fetches planning context when the team's capacity is already spent", async () => {
    const occupied = gate.acquireDispatch({
      dispatchId: "occupy-local",
      issueId: "issue-other-2",
      issueIdentifier: "ENG-92",
      kind: "planning",
      teamKey: issue.scopeKey,
      maxInProgressAiIssues: 1,
      backend: "local-docker",
    });
    expect(occupied.ok).toBe(true);

    await indexModule.dispatchPlanning(config, provider, issue, mapping, localPlanningCtx);

    expect(planningContext.buildPlanningContextInputs).not.toHaveBeenCalled();
    expect(vi.mocked(localDocker.startLocalRunnerContainer)).not.toHaveBeenCalled();
  });
});

// AII-898: preparePlanningDispatch must resolve the planning base the same way the
// implementation base is resolved — a child of a feature node plans against the feature
// branch its implementation will build on, not unconditionally the repo default.
describe("preparePlanningDispatch — feature-branch chain resolution (AII-898)", () => {
  const loaders = {
    githubAppAuth: () => import("../github-app-auth.js"),
    github: () => import("../github.js"),
    indexModule: () => import("../index.js"),
  };
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let github: typeof import("../github.js");

  const mapping = jiraMapping("AII", { defaultBranch: "testing", planningEnabled: true });
  const provider = jiraProvider();
  const config = makeAppConfig(CALLBACK_CONFIG);

  beforeEach(async () => {
    ({ githubAppAuth, github, indexModule } = (await testDb({ modules: loaders })).modules);

    vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
    vi.mocked(github.getBranchSha).mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // A Jira issue's scope key is its mapping's key (JiraProvider).
  const chainIssue = makeIssue({
    identifier: "AII-931",
    scopeKey: "AII",
    nativeStatus: "Ready",
    featureBranchChain: [{ identifier: "AII-682", mode: "feature" }],
  });

  it("resolves to the feature branch when the chain's target branch already exists", async () => {
    vi.mocked(github.getBranchSha).mockResolvedValue("tip-sha");

    const ctx = await indexModule.preparePlanningDispatch(config, provider, chainIssue, mapping);

    expect(ctx).not.toBeNull();
    expect(ctx!.resolvedPlanningBranch).toBe("ai-implement/feature/aii-682");
    expect(ctx!.planningFieldValue).toBeNull();
  });

  it("falls back to the default branch and logs once when the feature branch does not exist yet", async () => {
    vi.mocked(github.getBranchSha).mockResolvedValue(null);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    const ctx = await indexModule.preparePlanningDispatch(config, provider, chainIssue, mapping);

    expect(ctx).not.toBeNull();
    expect(ctx!.resolvedPlanningBranch).toBe("testing");
    const fallbackLines = logSpy.mock.calls.filter((call) =>
      typeof call[0] === "string" && call[0].includes("does not exist yet"),
    );
    expect(fallbackLines).toHaveLength(1);
    expect(fallbackLines[0][0]).toContain("AII-931");
    expect(fallbackLines[0][0]).toContain("ai-implement/feature/aii-682");
  });

  it("a Jira per-issue base field still wins over the chain, with no getBranchSha call", async () => {
    const fieldIssue = makeIssue({
      identifier: "AII-932",
      scopeKey: "AII",
      nativeStatus: "Ready",
      baseBranch: "release/foo",
    });
    vi.mocked(github.getBranchSha).mockResolvedValue("field-branch-sha");

    const ctx = await indexModule.preparePlanningDispatch(config, provider, fieldIssue, mapping);

    expect(ctx).not.toBeNull();
    expect(ctx!.resolvedPlanningBranch).toBe("release/foo");
    expect(ctx!.planningFieldValue).toBe("release/foo");
    // The only getBranchSha call is validateIssueBaseBranch's own lookup of the field
    // value itself — the chain-resolution path (resolvePlanningBranch) must not run.
    expect(vi.mocked(github.getBranchSha)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(github.getBranchSha)).toHaveBeenCalledWith(expect.anything(), mapping.owner, mapping.repo, "release/foo");
  });

  describe("a refused planning dispatch names the check that explains it", () => {
    const flatIssue = makeIssue({ identifier: "AII-934", scopeKey: "AII", nativeStatus: "Ready" });
    let send: Awaited<ReturnType<typeof recordRechecks>>;
    beforeEach(async () => {
      send = await recordRechecks();
    });

    it("skips a project the forced runner mode cannot run, and asks for its check to run again for the project", async () => {
      (await import("../runner-mode.js")).setRunnerMode("fly");
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      expect(await indexModule.preparePlanningDispatch(config, provider, flatIssue, { ...mapping, provider: "bedrock" })).toBeNull();
      expect(send.mock.calls).toEqual([[{ id: "runner.project-backend", project: "AII", cause: "launch-refused" }]]);
      expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[poll\] Skipping planning for AII-934: .*runner\.project-backend/));
    });

    it("refuses without the callback settings, and asks for callback.config to run again", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(await indexModule.preparePlanningDispatch(makeAppConfig(), provider, flatIssue, mapping)).toBeNull();
      expect(send.mock.calls).toEqual([[{ id: "callback.config", cause: "planning-refused" }]]);
      expect(error).toHaveBeenCalledWith(expect.stringMatching(/^\[poll\] Refusing to dispatch planning for AII-934: .*callback\.config/));
    });
  });

  // The context's backend is the one dispatchPlanning submits, so a forced runner mode reaches planning only through it.
  it.each([
    ["local", "github-actions", "local-docker"],
    ["shadow", "fly-machines", "github-actions"],
  ] as const)("under runner mode %s, sends a %s project's planning to %s", async (runnerMode, executionMode, backend) => {
    (await import("../runner-mode.js")).setRunnerMode(runnerMode);
    const flatIssue = makeIssue({ identifier: "AII-935", scopeKey: "AII", nativeStatus: "Ready" });
    const ctx = await indexModule.preparePlanningDispatch(config, provider, flatIssue, { ...mapping, executionMode });
    expect(ctx?.backend).toBe(backend);
  });

  it("no chain and no field: resolves to the default branch, unchanged", async () => {
    const flatIssue = makeIssue({ identifier: "AII-933", scopeKey: "AII", nativeStatus: "Ready" });

    const ctx = await indexModule.preparePlanningDispatch(config, provider, flatIssue, mapping);

    expect(ctx).not.toBeNull();
    expect(ctx!.resolvedPlanningBranch).toBe("testing");
    expect(ctx!.planningFieldValue).toBeNull();
    expect(vi.mocked(github.getBranchSha)).not.toHaveBeenCalled();
  });
});

// Terminal callbacks retain reservations until backend reconciliation confirms termination.
describe("reconcileTerminalCallbackAdmissions — per-poll reconciliation for terminal callback conclusions (AII-783 gap-fill, third round, on PR #681)", () => {
  const loaders = {
    dispatchAdmission: () => import("../dispatch-admission.js"),
    log: () => import("../log.js"),
    localDocker: () => import("../local-docker.js"),
    indexModule: () => import("../index.js"),
  };
  let dispatchAdmission: typeof import("../dispatch-admission.js");
  let log: typeof import("../log.js");
  let indexModule: typeof import("../index.js");
  let localDocker: typeof import("../local-docker.js");

  const config = makeAppConfig();

  beforeEach(async () => {
    ({ dispatchAdmission, log, localDocker, indexModule } = (await testDb({ modules: loaders })).modules);
    vi.mocked(localDocker.inspectLocalContainer).mockClear();
  });

  function acquireLogAndFinalize(
    dispatchId: string,
    issueId: string,
    conclusion: "planning_callback" | "operator_cancelled",
  ): void {
    const admitted = dispatchAdmission.acquire({
      dispatchId,
      mappingKey: "AII",
      scope: { kind: "issue", issueScope: "AII", issueId },
      kind: conclusion === "planning_callback" ? "planning" : "implementation",
      backend: "local-docker",
      lifecycleOwner: { kind: "legacy" },
      cap: 1,
    });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) throw new Error("test admission unexpectedly deferred");
    const jobId = log.appendLog(makeAppendLogEntry({
      issueId,
      issueIdentifier: "AII-1",
      teamKey: "AII",
      repo: "o/r",
      dispatchId,
      admissionGeneration: admitted.record.generation,
      executionMode: "local-docker",
      contract: undefined,
      phase: conclusion === "planning_callback" ? "planning" : "implementation",
      machineNonce: "nonce-1",
      machineId: "container-1",
    }));
    const status = conclusion === "planning_callback" ? "completed" : "failed";
    // Mirrors runner-callback.ts's own write: terminal status/conclusion, admission
    // reservation deliberately left held for a monitor to confirm the backend is dead.
    log.updateJobStatus(jobId, status, conclusion, undefined, { skipAdmissionRelease: true });
  }

  it("releases an operator_cancelled reservation once the backend is confirmed stopped", async () => {
    acquireLogAndFinalize("dispatch-oc-1", "issue-1", "operator_cancelled");
    vi.mocked(localDocker.inspectLocalContainer).mockResolvedValue({ status: "exited", running: false, exitCode: 0 });

    const released = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );

    expect(released).toEqual([{ dispatchId: "dispatch-oc-1", mappingKey: "AII", conclusion: "operator_cancelled" }]);
    expect(dispatchAdmission.read("dispatch-oc-1")?.releasedAt).not.toBeNull();
    expect(dispatchAdmission.count("AII")).toBe(0);
  });

  it("holds an operator_cancelled reservation while the backend is still observed running", async () => {
    acquireLogAndFinalize("dispatch-oc-2", "issue-1", "operator_cancelled");
    vi.mocked(localDocker.inspectLocalContainer).mockResolvedValue({ status: "running", running: true, exitCode: null });

    const released = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );

    expect(released).toEqual([]);
    expect(dispatchAdmission.read("dispatch-oc-2")?.releasedAt).toBeNull();
    expect(dispatchAdmission.count("AII")).toBe(1);
  });

  it("reconciles a planning_callback reservation once the backend stops", async () => {
    acquireLogAndFinalize("dispatch-pc-1", "issue-1", "planning_callback");
    vi.mocked(localDocker.inspectLocalContainer).mockResolvedValue({ status: "running", running: true, exitCode: null });

    const pending = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );
    expect(pending).toEqual([]);
    expect(dispatchAdmission.read("dispatch-pc-1")?.releasedAt).toBeNull();

    // By the next poll cycle, the backend has actually exited.
    vi.mocked(localDocker.inspectLocalContainer).mockResolvedValue({ status: "exited", running: false, exitCode: 0 });

    const released = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );

    expect(released).toEqual([{ dispatchId: "dispatch-pc-1", mappingKey: "AII", conclusion: "planning_callback" }]);
    expect(dispatchAdmission.count("AII")).toBe(0);
  });

  it("is idempotent across repeated polls and does not touch a still in-flight sibling", async () => {
    acquireLogAndFinalize("dispatch-oc-3", "issue-1", "operator_cancelled");
    vi.mocked(localDocker.inspectLocalContainer).mockResolvedValue({ status: "exited", running: false, exitCode: 0 });

    const first = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );
    expect(first).toEqual([{ dispatchId: "dispatch-oc-3", mappingKey: "AII", conclusion: "operator_cancelled" }]);

    const second = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );
    expect(second).toEqual([]);

    // A genuinely in-flight job (no terminal callback conclusion) must never be touched by
    // this reconciliation path, even if its own admission is still unreleased.
    const stillRunning = dispatchAdmission.acquire({
      dispatchId: "dispatch-running",
      mappingKey: "AII",
      scope: { kind: "issue", issueScope: "AII", issueId: "issue-2" },
      kind: "implementation",
      backend: "local-docker",
      lifecycleOwner: { kind: "legacy" },
      cap: 5,
    });
    if (!stillRunning.ok) throw new Error("test admission unexpectedly deferred");
    log.appendLog(makeAppendLogEntry({
      issueId: "issue-2",
      issueIdentifier: "AII-2",
      teamKey: "AII",
      repo: "o/r",
      dispatchId: "dispatch-running",
      admissionGeneration: stillRunning.record.generation,
      executionMode: "local-docker",
      contract: undefined,
      machineNonce: "nonce-2",
      machineId: "container-2",
    }));

    const third = await dispatchAdmission.reconcileTerminalCallbackAdmissions((candidate) =>
      indexModule.confirmAdmissionTerminated(config, candidate),
    );
    expect(third).toEqual([]);
    expect(dispatchAdmission.read("dispatch-running")?.releasedAt).toBeNull();
  });
});

// AII-1023: the run lookup that follows an implementation dispatch must send the issue key,
// so a run titled for another issue is never linked to this job. Only the GitHub run listing
// (a fake fetch) and postWorkflowDispatch are stubbed; findWorkflowRunId, dedup and the job
// table are real.
describe("dispatchGitHubActions — run lookup is keyed by issue identifier (AII-1023)", () => {
  const loaders = {
    log: () => import("../log.js"),
    githubAppAuth: () => import("../github-app-auth.js"),
    repoImage: () => import("../repo-image.js"),
    workflowProbe: () => import("../workflow-probe.js"),
    github: () => import("../github.js"),
    indexModule: () => import("../index.js"),
  };
  let log: typeof import("../log.js");
  let indexModule: typeof import("../index.js");
  let githubAppAuth: typeof import("../github-app-auth.js");
  let repoImage: typeof import("../repo-image.js");
  let workflowProbe: typeof import("../workflow-probe.js");
  let github: typeof import("../github.js");

  const issueA = "ENG-2";
  const issueB = makeIssue({ nativeStatus: "Plan Approved" });
  const mapping = jiraMapping("ENG");
  const provider = jiraProvider();
  const prior = { count: 0, lastDispatchedAt: null };
  const config = makeAppConfig();

  type ListedRun = { id: number; display_title: string };
  function listRuns(runs: ListedRun[]): FakeFetch {
    const created_at = new Date().toISOString();
    return fakeFetch({
      [`GET /repos/${mapping.owner}/${mapping.repo}/actions/workflows/${mapping.workflowFile}/runs`]: {
        json: { total_count: runs.length, workflow_runs: runs.map((r) => ({ ...r, created_at })) },
      },
    }).install();
  }

  async function dispatchB(): Promise<number | null> {
    await indexModule.dispatchGitHubActions(config, provider, issueB, mapping, prior, "default", mapping.defaultBranch, null);
    const job = log.getInFlightJobs().find((j) => j.issueIdentifier === issueB.identifier);
    expect(job).toBeTruthy();
    return job!.runId ?? null;
  }

  beforeEach(async () => {
    ({ log, githubAppAuth, repoImage, workflowProbe, github, indexModule } = (await testDb({ modules: loaders })).modules);

    vi.mocked(githubAppAuth.getInstallationToken).mockResolvedValue("gh-token");
    vi.mocked(repoImage.resolveRunnerImageForDispatch).mockResolvedValue(undefined);
    // Runs titled with the issue key come from the envelope template (its run-name names the issue).
    vi.mocked(workflowProbe.resolveWorkflowCapabilities).mockResolvedValue({
      contract: "envelope",
      supportsRunPublicationToken: false,
      supportsAttemptCorrelation: false,
    });
    vi.mocked(workflowProbe.resolveWorkflowContract).mockResolvedValue("envelope");
    vi.mocked(github.postWorkflowDispatch).mockResolvedValue({ success: true, status: 204, outcome: "accepted" });
  });

  it("does not link a run titled for another issue", async () => {
    listRuns([{ id: 111, display_title: `Claude AI Implementation — ${issueA}` }]);
    expect(await dispatchB()).toBeNull();
  });

  it("links the run titled for this issue", async () => {
    listRuns([{ id: 222, display_title: `Claude AI Implementation — ${issueB.identifier}` }]);
    expect(await dispatchB()).toBe(222);
  });

  it("falls back to an untitled run (old template)", async () => {
    // A template without run-name leaves GitHub to title the run; here, the workflow's own name.
    listRuns([{ id: 333, display_title: "Claude AI Implementation" }]);
    expect(await dispatchB()).toBe(333);
  });

  it("prefers its own run over another issue's run listed first", async () => {
    listRuns([
      { id: 111, display_title: `Claude AI Implementation — ${issueA}` },
      { id: 222, display_title: `Claude AI Implementation — ${issueB.identifier}` },
    ]);
    expect(await dispatchB()).toBe(222);
  });
});

// Every backend submits PlanningRun regardless of the stored lifecycle.
describe("dispatchPlanning — PlanningRun for every project", () => {
  const loaders = {
    dedup: () => import("../dedup.js"),
    admission: () => import("../dispatch-admission.js"),
    github: () => import("../github.js"),
    restateStatus: () => import("../restate/status.js"),
    indexModule: () => import("../index.js"),
  };
  let dedup: typeof DedupModule;
  let admission: typeof import("../dispatch-admission.js");
  let indexModule: typeof import("../index.js");
  let github: typeof import("../github.js");
  let restateStatus: typeof import("../restate/status.js");

  // The issue names its base branch, so the validated field value is the branch planning resolves to (index.ts).
  const issue = makeIssue({ identifier: "AII-1100", scopeKey: "AII", nativeStatus: "Ready", baseBranch: "release/1.0" });
  const pilot = jiraMapping("AII", { reviewFixLifecycle: "restate", planningEnabled: true });
  const legacyMapping = jiraMapping("AII", { reviewFixLifecycle: "legacy", planningEnabled: true });
  const provider = jiraProvider();
  const config = makeAppConfig(CALLBACK_CONFIG);
  const ctxFor = (backend: "github-actions" | "fly-machines" | "local-docker") => ({
    backend, runnerMode: "default", resolvedPlanningBranch: "release/1.0", planningFieldValue: "release/1.0",
  });
  const backends = ["github-actions", "fly-machines", "local-docker"] as const;
  const cases = backends.flatMap((backend) => [null, "legacy", "restate"].map((reviewFixLifecycle) => ({ backend, reviewFixLifecycle: reviewFixLifecycle as RepoMapping["reviewFixLifecycle"] })));
  const activeRows = () =>
    (dedup.getDb().prepare("SELECT dispatch_id FROM dispatch_admissions WHERE released_at IS NULL").all() as { dispatch_id: string }[]);

  beforeEach(async () => {
    ({ dedup, admission, github, restateStatus, indexModule } = (await testDb({ modules: loaders })).modules);
    restateStatus.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    planningIngress.submit.mockReset().mockResolvedValue({ status: "accepted" });
    vi.mocked(github.postWorkflowDispatch).mockReset();
    const fly = await import("../fly-machines.js");
    const local = await import("../local-docker.js");
    vi.mocked(fly.createMachine).mockClear();
    vi.mocked(local.startLocalRunnerContainer).mockClear();
    onTestFinished(() => {
      expect(fly.createMachine).not.toHaveBeenCalled();
      expect(local.startLocalRunnerContainer).not.toHaveBeenCalled();
    });
  });

  afterEach(() => {
    restateStatus.resetRestateStatus();
  });

  it.each(cases)("submits without reservation or launch ($backend, $reviewFixLifecycle)", async ({ backend, reviewFixLifecycle }) => {
    await indexModule.dispatchPlanning(config, provider, issue, { ...pilot, reviewFixLifecycle }, ctxFor(backend));

    expect(planningIngress.submit).toHaveBeenCalledTimes(1);
    const [dispatchId, input] = planningIngress.submit.mock.calls[0];
    expect(input).toEqual({
      dispatchId, teamKey: "AII", issueId: issue.id, issueIdentifier: issue.identifier, backend,
      planningContext: { resolvedPlanningBranch: "release/1.0", planningFieldValue: "release/1.0", ...(backend !== "github-actions" ? { issueTitle: issue.title } : {}) },
    });
    // The workflow reserves in its first step; the poll loop holds nothing.
    expect(admission.read(dispatchId)).toBeNull();
    expect(activeRows()).toEqual([]);
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  // The title yields "runs search knowledge graph"; the Files list yields the non-index module name.
  const lessonIssue = makeIssue({
    identifier: "AII-2427", scopeKey: "AII", nativeStatus: "Ready", baseBranch: "release/1.0",
    title: "Planning runs search the knowledge graph with the same short queries",
    description: "## Files\n\n- Modify: `src/index.ts`\n- Modify: `src/restate/planning-run-workflow.ts`\n",
  });
  const lessonQueries = ["runs search knowledge graph", "planning-run-workflow"];

  it.each(["fly-machines", "local-docker"] as const)("sets lessonQueries from the title and declared files for %s", async (backend) => {
    await indexModule.dispatchPlanning(config, provider, lessonIssue, pilot, ctxFor(backend));
    expect(planningIngress.submit).toHaveBeenCalledTimes(1);
    const [dispatchId, input] = planningIngress.submit.mock.calls[0];
    expect(input).toEqual({
      dispatchId, teamKey: "AII", issueId: lessonIssue.id, issueIdentifier: lessonIssue.identifier, backend,
      planningContext: {
        resolvedPlanningBranch: "release/1.0", planningFieldValue: "release/1.0",
        issueTitle: lessonIssue.title, lessonQueries: JSON.stringify(lessonQueries),
      },
    });
    expect(activeRows()).toEqual([]);
  });

  it("does not send lessonQueries to GitHub Actions", async () => {
    await indexModule.dispatchPlanning(config, provider, lessonIssue, pilot, ctxFor("github-actions"));
    expect(planningIngress.submit).toHaveBeenCalledTimes(1);
    const [dispatchId, input] = planningIngress.submit.mock.calls[0];
    expect(input).toEqual({
      dispatchId, teamKey: "AII", issueId: lessonIssue.id, issueIdentifier: lessonIssue.identifier, backend: "github-actions",
      planningContext: { resolvedPlanningBranch: "release/1.0", planningFieldValue: "release/1.0" },
    });
  });

  it.each(["fly-machines", "local-docker"] as const)("omits lessonQueries when the title and files give none, keeping issueTitle (%s)", async (backend) => {
    const noQueries = makeIssue({
      identifier: "AII-2428", scopeKey: "AII", nativeStatus: "Ready", baseBranch: "release/1.0",
      title: "Fix bug", description: "No files declared.",
    });
    await indexModule.dispatchPlanning(config, provider, noQueries, pilot, ctxFor(backend));
    const [dispatchId, input] = planningIngress.submit.mock.calls[0];
    expect(input).toEqual({
      dispatchId, teamKey: "AII", issueId: noQueries.id, issueIdentifier: noQueries.identifier, backend,
      planningContext: { resolvedPlanningBranch: "release/1.0", planningFieldValue: "release/1.0", issueTitle: "Fix bug" },
    });
    expect(input.planningContext).not.toHaveProperty("lessonQueries");
  });

  it.each(cases)("with Restate not ready, no reservation, submit, or launch ($backend, $reviewFixLifecycle)", async ({ backend, reviewFixLifecycle }) => {
    restateStatus.setRestateStatus({ sidecar: { state: "starting" } });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await indexModule.dispatchPlanning(config, provider, issue, { ...legacyMapping, reviewFixLifecycle }, ctxFor(backend));
    expect(logSpy.mock.calls.map((c) => c.join(" "))).toContain("[poll] Planning for AII-1100 skipped: Restate unavailable");
    logSpy.mockRestore();
    expect(planningIngress.submit).not.toHaveBeenCalled();
    expect(activeRows()).toEqual([]);
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it("with registration not registered, makes no reservation", async () => {
    restateStatus.setRestateStatus({ registration: { state: "unreachable" } });
    await indexModule.dispatchPlanning(config, provider, issue, pilot, ctxFor("fly-machines"));
    expect(planningIngress.submit).not.toHaveBeenCalled();
    expect(activeRows()).toEqual([]);
  });

  it.each(backends)("submit unavailable leaves no dispatch_admissions row (%s)", async (backend) => {
    planningIngress.submit.mockResolvedValue({ status: "unavailable" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await indexModule.dispatchPlanning(config, provider, issue, legacyMapping, ctxFor(backend));
    const lines = logSpy.mock.calls.map((c) => c.join(" "));
    logSpy.mockRestore();
    expect(lines).toContain("[poll] Planning for AII-1100 skipped: Restate unavailable");
    expect(dedup.getDb().prepare("SELECT COUNT(*) AS n FROM dispatch_admissions").get()).toEqual({ n: 0 });
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it.each(backends)("submit not-found logs that the service is not registered, with no row (%s)", async (backend) => {
    planningIngress.submit.mockResolvedValue({ status: "not-found" });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await indexModule.dispatchPlanning(config, provider, issue, legacyMapping, ctxFor(backend));
    const lines = logSpy.mock.calls.map((c) => c.join(" "));
    logSpy.mockRestore();
    expect(lines).toContain("[poll] Planning for AII-1100 skipped: the PlanningRun service is not registered");
    expect(activeRows()).toEqual([]);
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it.each(backends)("an issue the non-binding check refuses is not submitted (%s)", async (backend) => {
    dedup.markDispatched(issue.id, issue.scopeKey, issue.identifier, issue.title);
    await indexModule.dispatchPlanning(config, provider, issue, legacyMapping, ctxFor(backend));
    expect(planningIngress.submit).not.toHaveBeenCalled();
    expect(activeRows()).toEqual([]);
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it.each(["conflict", "accepted"] as const)("submit %s takes no reservation in the poll loop", async (status) => {
    planningIngress.submit.mockResolvedValue({ status });
    await indexModule.dispatchPlanning(config, provider, issue, legacyMapping, ctxFor("github-actions"));
    expect(planningIngress.submit).toHaveBeenCalledTimes(1);
    expect(activeRows()).toEqual([]);
  });

  it.each([null, "legacy", "restate"] as const)("GitHub Actions submits for stored lifecycle %s", async (reviewFixLifecycle) => {
    await indexModule.dispatchPlanning(config, provider, issue, { ...pilot, reviewFixLifecycle }, ctxFor("github-actions"));
    expect(planningIngress.submit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ backend: "github-actions" }));
    expect(activeRows()).toEqual([]);
    expect(github.postWorkflowDispatch).not.toHaveBeenCalled();
  });

  it.each(["github-actions", "fly-machines"] as const)("shadow resolves %s to GitHub Actions", async (executionMode) => {
    const mapping = { ...legacyMapping, executionMode };
    const backend = resolveExecutionBackend("shadow", executionMode);
    expect(backend).toBe("github-actions");
    await indexModule.dispatchPlanning(config, provider, issue, mapping, { ...ctxFor(backend), runnerMode: "shadow" });
    expect(planningIngress.submit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ backend: "github-actions" }));
    expect(activeRows()).toEqual([]);
  });

});

describe("poll implementation submission — ImplementationRun for every project", () => {
  const issue = makeIssue({ identifier: "AII-1555", scopeKey: "AII" });
  const config = makeAppConfig({ ...CALLBACK_CONFIG, runnerTokenSecret: "TOKEN_SENTINEL" });
  const ctx = { backend: "github-actions" as const, runnerMode: "default", baseBranch: "feature/group", baseBranchFieldValue: null as string | null };
  // What every poll cycle reads from Restate before its own work: the runner backend cache, and the stored setup-check run until one read answers.
  const POLL_CYCLE_ROUTES = { "POST /ClaudeReviewRepair/orchestrator/tick/send": { json: { invocationId: "inv_repair", status: "Accepted" } }, "POST /RunnerBackend/fly-machines/get": { json: {} }, "POST /SetupChecks/orchestrator/get": { json: null } } as const;
  let indexModule: typeof import("../index.js");
  let dedup: typeof DedupModule;
  let status: typeof import("../restate/status.js");
  const rows = () => dedup.getDb().prepare("SELECT * FROM dispatch_admissions").all();

  beforeEach(async () => {
    const db = await testDb({ modules: {
      indexModule: () => import("../index.js"), dedup: () => import("../dedup.js"),
      status: () => import("../restate/status.js"),
    } });
    ({ indexModule, dedup, status } = db.modules);
    status.setRestateStatus({ sidecar: { state: "ready" }, registration: { state: "registered" } });
    implementationIngress.submit.mockReset().mockResolvedValue({ status: "accepted" });
  });
  afterEach(() => status.resetRestateStatus());

  it.each(["github-actions", "fly-machines", "local-docker"] as const)("freezes a grouping parent's classification for %s", async (backend) => {
    const parent = { ...issue, featureBranchChain: [{ identifier: issue.identifier, mode: "feature" as const }] };
    await indexModule.submitImplementationRun(config, parent, jiraMapping("AII"), { ...ctx, backend });
    expect(implementationIngress.submit.mock.calls[0]![1].launchContext.groupingParent).toBe("true");
  });

  it.each([null, { implementation: "requested" }])("carries explicit model selection into reservation preflight", async issueModels => {
    await indexModule.submitImplementationRun(config, { ...issue, issueModels }, jiraMapping("AII"), { ...ctx, backend: "local-docker" });
    expect(implementationIngress.submit.mock.calls[0]![1].launchContext.hasIssueModels).toBe("true");
  });

  // Shadow reaches here already resolved to GitHub Actions (resolveExecutionBackend, above), since the field takes only a backend.
  it.each(["github-actions", "fly-machines", "local-docker"] as const)("submits %s with a schema-valid credential-free input", async (backend) => {
    const { implementationRunInputSchema } = await import("../restate/implementation-run-workflow.js");
    const { normalizeGithubActionsJobTimeoutMinutes } = await import("../github-actions-watchdog.js");
    const mapping = jiraMapping("AII", { maxJobMinutes: 42 });
    const log = vi.spyOn(console, "log");
    await indexModule.submitImplementationRun(config, issue, mapping, { ...ctx, backend });
    const [key, input] = implementationIngress.submit.mock.calls[0];
    expect(implementationRunInputSchema.parse(input)).toEqual(input);
    expect(key).toMatch(/^[0-9a-f-]{36}$/);
    expect(input).toEqual({ dispatchId: key, teamKey: "AII", issueId: issue.id, issueIdentifier: issue.identifier,
      backend, maxJobMinutes: normalizeGithubActionsJobTimeoutMinutes(42),
      launchContext: { baseBranch: "feature/group", runnerMode: "default", groupingParent: "false" } });
    expect(JSON.stringify(input)).not.toContain("TOKEN_SENTINEL");
    expect(log).toHaveBeenCalledWith(`[poll] Submitted ImplementationRun for AII-1555 dispatch=${key} backend=${backend} (accepted)`);
    expect(rows()).toEqual([]);
    expect(dedup.isAlreadyDispatched(issue.id)).toBe(false);
  });

  describe.each([null, "legacy", "restate"] as const)("poll with stored lifecycle %s", (reviewFixLifecycle) => {
    it.each(["github-actions", "fly-machines", "local-docker"] as const)("submits through ImplementationRun on %s", async (executionMode) => {
      fakeFetch(POLL_CYCLE_ROUTES).install();
      const store = await import("../config.js");
      const auth = await import("../github-app-auth.js");
      const github = await import("../github.js");
      const fly = await import("../fly-machines.js");
      const docker = await import("../local-docker.js");
      const runnerMode = executionMode === "local-docker" ? "local" : "default";
      const mode = await import("../runner-mode.js");
      mode.setRunnerMode(runnerMode);
      vi.mocked(docker.sweepExitedLocalContainers).mockResolvedValue([]);
      const mapping = jiraMapping("AII", { reviewFixLifecycle, executionMode: executionMode === "local-docker" ? "github-actions" : executionMode, defaultBranch: "release/poll", maxJobMinutes: 42 });
      store.upsertMapping("AII", mapping);
      expect(dedup.getDb().prepare("SELECT review_fix_lifecycle FROM mappings WHERE team_key = ?").get("AII"))
        .toEqual({ review_fix_lifecycle: reviewFixLifecycle });
      const provider = jiraProvider();
      vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
        needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
      });
      vi.mocked(auth.getInstallationToken).mockResolvedValue("TOKEN_SENTINEL");
      const legacyCalls = (["dispatchGitHubActions", "dispatchFlyMachine", "dispatchLocalDocker", "dispatchBothMode"] as const)
        .map((name) => vi.spyOn(indexModule, name));
      // Same-module calls can bypass export spies; the launch API spies also catch those calls.
      const launchCalls = [github.postWorkflowDispatch, fly.createMachine, docker.startLocalRunnerContainer];
      for (const call of launchCalls) vi.mocked(call).mockClear();

      await indexModule.poll(config, makeRegistry({ provider, mappings: store.getMappings() }));

      expect(provider.fetchAIImplementSnapshot).toHaveBeenCalledTimes(1);
      expect(implementationIngress.submit).toHaveBeenCalledTimes(1);
      const [dispatchId, input] = implementationIngress.submit.mock.calls[0];
      expect(input).toEqual({
        dispatchId, teamKey: "AII", issueId: issue.id, issueIdentifier: issue.identifier,
        backend: executionMode, maxJobMinutes: 42,
        launchContext: { baseBranch: "release/poll", runnerMode, groupingParent: "false" },
      });
      const { implementationRunInputSchema } = await import("../restate/implementation-run-workflow.js");
      expect(implementationRunInputSchema.parse(input)).toEqual(input);
      expect(JSON.stringify(input)).not.toContain("TOKEN_SENTINEL");
      for (const call of [...legacyCalls, ...launchCalls]) expect(call).not.toHaveBeenCalled();
      expect(rows()).toEqual([]);
      expect(dedup.isAlreadyDispatched(issue.id)).toBe(false);
    });
  });

  // Shadow mode runs every run kind on GitHub Actions alone, so the poll resolves the backend from the runner mode, not the project's own mode.
  it("submits a Fly project's implementation through ImplementationRun on GitHub Actions under shadow mode", async () => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    const docker = await import("../local-docker.js");
    (await import("../runner-mode.js")).setRunnerMode("shadow");
    vi.mocked(docker.sweepExitedLocalContainers).mockResolvedValue([]);
    store.upsertMapping("AII", jiraMapping("AII", { executionMode: "fly-machines", defaultBranch: "release/poll", maxJobMinutes: 42 }));
    const provider = jiraProvider();
    vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
      needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
    });
    vi.mocked(auth.getInstallationToken).mockResolvedValue("TOKEN_SENTINEL");

    await indexModule.poll(config, makeRegistry({ provider, mappings: store.getMappings() }));

    expect(implementationIngress.submit).toHaveBeenCalledTimes(1);
    expect(implementationIngress.submit.mock.calls[0][1]).toMatchObject({ backend: "github-actions", launchContext: { runnerMode: "shadow" } });
  });

  it("skips a project the forced runner mode cannot run, naming the check and asking for it to run again for the project", async () => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    const mode = await import("../runner-mode.js");
    const send = await recordRechecks();
    mode.setRunnerMode("fly");
    store.upsertMapping("AII", jiraMapping("AII", { provider: "bedrock" }));
    const provider = jiraProvider();
    vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
      needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
    });
    vi.mocked(auth.getInstallationToken).mockResolvedValue("token");
    const log = vi.spyOn(console, "log");

    await indexModule.poll(config, makeRegistry({ provider, mappings: store.getMappings() }));

    expect(implementationIngress.submit).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledWith({ id: "runner.project-backend", project: "AII", cause: "launch-refused" });
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[poll\] Skipping AII-1555: .*runner\.project-backend/));
  });

  it("the next dispatch follows a stored execution-mode change in both directions, leaving an active job's backend alone", async () => {
    fakeFetch({ ...POLL_CYCLE_ROUTES,
      "POST /SetupChecks/orchestrator/runProject/send": { json: null },
      "POST /SetupChecks/orchestrator/runOrchestratorWide/send": { json: null },
    }).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    const mode = await import("../runner-mode.js");
    const log = await import("../log.js");
    mode.setRunnerMode("default");
    store.upsertMapping("AII", jiraMapping("AII", { executionMode: "github-actions" }));
    const provider = jiraProvider();
    vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
      needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
    });
    vi.mocked(auth.getInstallationToken).mockResolvedValue("token");
    const registry = () => makeRegistry({ provider, mappings: store.getMappings() });
    const inFlight = log.appendLog(makeAppendLogEntry({
      issueId: "in-flight-mode-switch", issueIdentifier: "AII-1", teamKey: "AII", executionMode: "fly-machines",
      status: "running", machineNonce: "nonce-mode-switch", machineId: "machine-mode-switch",
    }));
    const before = log.getJobById(inFlight);
    expect(before).toMatchObject({ executionMode: "fly-machines", machineId: "machine-mode-switch", status: "running" });

    await indexModule.poll(config, registry());
    expect(implementationIngress.submit.mock.calls[0]![1].backend).toBe("github-actions");
    expect(log.getJobById(inFlight)).toEqual(before);

    store.setMappingExecutionMode("AII", "fly-machines");
    await indexModule.poll(config, registry());
    expect(implementationIngress.submit.mock.calls[1]![1].backend).toBe("fly-machines");
    expect(log.getJobById(inFlight)).toEqual(before);

    store.setMappingExecutionMode("AII", "github-actions");
    await indexModule.poll(config, registry());
    expect(implementationIngress.submit.mock.calls[2]![1].backend).toBe("github-actions");

    expect(log.getJobById(inFlight)).toEqual(before);
  });

  describe("a failed poll read names the setup checks that explain it and asks for them to run again", () => {
    let send: Awaited<ReturnType<typeof recordRechecks>>;
    let errorLines: () => string[];
    beforeEach(async () => {
      fakeFetch(POLL_CYCLE_ROUTES).install();
      send = await recordRechecks();
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      errorLines = () => error.mock.calls.map(([line]) => String(line));
    });
    const pollWith = async (setUp: (provider: ReturnType<typeof jiraProvider>) => void | Promise<void>) => {
      const store = await import("../config.js");
      store.upsertMapping("AII", jiraMapping("AII"));
      const provider = jiraProvider();
      vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
        needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
      });
      vi.mocked((await import("../github-app-auth.js")).getInstallationToken).mockResolvedValue("token");
      await setUp(provider);
      await indexModule.poll(config, makeRegistry({ provider, mappings: store.getMappings() }));
    };

    it("a failed snapshot, for every project on its tracker", async () => {
      await pollWith((provider) => { vi.mocked(provider.fetchAIImplementSnapshot).mockRejectedValue(new Error("Jira down")); });
      expect(send.mock.calls).toEqual([
        [{ id: "tracker.jira.credentials", cause: "tracker-read" }],
        [{ id: "tracker.jira.fields", cause: "tracker-read" }],
      ]);
      expect(errorLines().find((line) => line.startsWith("[poll] jira snapshot failed"))).toContain("tracker.jira.credentials");
    });

    it("a failed roll-up read, for its own project", async () => {
      await pollWith((provider) => { vi.mocked(provider.listIssuesPage!).mockRejectedValue(new Error("Jira down")); });
      expect(send.mock.calls).toEqual([
        [{ id: "tracker.jira.credentials", project: "AII", cause: "tracker-read" }],
        [{ id: "tracker.jira.fields", project: "AII", cause: "tracker-read" }],
      ]);
      expect(errorLines().find((line) => line.startsWith("[roll-up-review] jira/AII"))).toContain("tracker.jira.fields");
    });

    it("a GitHub App error while processing an issue, by its status and path, for the issue's project", async () => {
      const { GitHubApiError } = await import("../github-errors.js");
      await pollWith(async () => {
        vi.mocked((await import("../github-app-auth.js")).getInstallationToken)
          .mockRejectedValue(new GitHubApiError({ status: 404, path: "/orgs/acme/installation" }));
      });
      expect(send.mock.calls).toEqual([[{ id: "github.installation", project: "AII", cause: "github-read" }]]);
      expect(errorLines().find((line) => line.startsWith("[poll] Error processing AII-1555"))).toContain("github.installation");
    });

    it("an issue error no setup fault explains keeps its line and asks for nothing", async () => {
      await pollWith(async () => {
        vi.mocked((await import("../github-app-auth.js")).getInstallationToken).mockRejectedValue(new Error("socket hang up"));
      });
      expect(send).not.toHaveBeenCalled();
      expect(errorLines()).toContain("[poll] Error processing AII-1555:");
    });

    it("a dispatched issue the tracker no longer finds records its breaker failure for the project it last ran in", async () => {
      await pollWith(async (provider) => {
        (await import("../log.js")).appendLog(makeAppendLogEntry({ issueId: "gone-1", issueIdentifier: "AII-9", teamKey: "AII", repo: "acme/app", status: "completed" }));
        (await import("../dedup.js")).markDispatched("gone-1", "AII", "AII-9", "Gone");
        vi.mocked(provider.fetchLifecycleStates).mockResolvedValue(new Map());
      });
      // The dedup row is gone by then, so the identifier comes from the issue's dispatch row.
      expect((await import("../dispatch-breaker.js")).breakersForIssue("AII-9")).toEqual([expect.objectContaining({ issueId: "gone-1", phase: "implementation", project: "AII" })]);
    });

    it("a provider that fails to build", async () => {
      const store = await import("../config.js");
      store.upsertMapping("AII", jiraMapping("AII"));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      // The real registry, imported after testDb's reset so it shares index.ts's recheck module; with no Jira credentials its Jira provider cannot be built.
      const { ProviderRegistry } = await import("../providers/registry.js");
      await indexModule.poll(config, new ProviderRegistry({}, () => store.getMappings()));
      expect(send.mock.calls).toEqual([[{ id: "tracker.provider", cause: "tracker-read" }]]);
      expect(warn.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith('[registry] Skipping provider "jira"'))).toContain("tracker.provider");
    });
  });

  it("dispatches on every poll when the provider cannot enumerate roll-up children", async () => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    store.upsertMapping("AII", jiraMapping("AII"));
    const provider = jiraProvider();
    Object.assign(provider, { listIssuesPage: undefined });
    vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
      needsPlanning: [], readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [],
    });
    vi.mocked(auth.getInstallationToken).mockResolvedValue("token");
    const registry = makeRegistry({ provider, mappings: store.getMappings() });
    await indexModule.poll(config, registry);
    expect(implementationIngress.submit).toHaveBeenCalledTimes(1);
    await indexModule.poll(config, registry);
    expect(implementationIngress.submit).toHaveBeenCalledTimes(2);
  });

  it.each(["planning", "implementation"].flatMap(kind =>
    ["success", "lookup-null", "lookup-error", "park-error"].map(outcome => ({ kind, outcome }))))(
    "blocks $kind pickup when roll-up reconciliation outcome is $outcome", async ({ kind, outcome }) => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    const github = await import("../github.js");
    const mapping = jiraMapping("AII", { planningEnabled: true });
    store.upsertMapping("AII", mapping);
    store.upsertMapping("OTHER", jiraMapping("OTHER"));
    const unrelated = makeIssue({ id: "other-id", identifier: "OTHER-1", scopeKey: "OTHER" });
    const child = makeIssue({ ...issue, title: `[roll-up-review] ${mapping.owner}/${mapping.repo}#7 ${"a".repeat(40)} Fix blockers` });
    const provider = jiraProvider();
    let parked = false;
    Object.assign(provider, { listIssuesPage: vi.fn(async (mapping: RepoMapping) => ({
      issues: mapping.teamKey === "OTHER" ? [] : [{ id: child.id, identifier: child.identifier, title: child.title,
        description: "body", parent: { identifier: "AII-1500" },
        state: { name: "Ready", type: "unstarted" }, labels: { nodes: [] },
        project: null, comments: { nodes: [] }, relations: { nodes: [] } }],
      pageInfo: { hasNextPage: false, endCursor: null },
    })) });
    vi.mocked(provider.fetchLifecycleStates).mockResolvedValue(new Map([[child.id, "active"]]));
    vi.mocked(provider.parkForHuman).mockImplementation(async () => {
      if (outcome === "park-error") throw new Error("parking unavailable");
      parked = true; return true;
    });
    vi.mocked(provider.fetchAIImplementSnapshot).mockImplementation(async () => ({
      needsPlanning: !parked && kind === "planning" ? [child] : [],
      readyForImplementation: [...(!parked && kind === "implementation" ? [child] : []), unrelated],
      inProgressCountsByScope: {}, parentsToFinalize: [],
    }));
    vi.mocked(auth.getInstallationToken).mockResolvedValue("token");
    vi.spyOn(github, "getPullRequestState").mockImplementation(async () => {
      if (outcome === "lookup-error") throw new Error("GitHub unavailable");
      if (outcome === "lookup-null") return null;
      return { merged: false, state: "closed", headRef: null, headSha: null, baseRef: null };
    });
    planningIngress.submit.mockClear();

    await indexModule.poll(config, makeRegistry({ provider, mappings: store.getMappings() }));

    if (outcome === "success") {
      expect(provider.parkForHuman).toHaveBeenCalledWith(child.id, "AII", "implementation");
      expect(provider.postComment).toHaveBeenCalledWith(child.id, expect.stringContaining("re-file this fix against the base branch"));
    } else {
      expect(provider.fetchAIImplementSnapshot).toHaveBeenCalledTimes(1);
    }
    expect(planningIngress.submit).not.toHaveBeenCalled();
    expect(implementationIngress.submit).toHaveBeenCalledTimes(1);
    expect(implementationIngress.submit.mock.calls[0][1].issueIdentifier).toBe("OTHER-1");
  });

  it.each([false, true, "reconciliation-failure"])("dispatches filesystem work with mixed providers=%s", async (mixed) => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const auth = await import("../github-app-auth.js");
    vi.mocked(auth.getInstallationToken).mockResolvedValue("token");
    const directory = testDir("poll-filesystem");
    await writeFile(join(directory, "LOCAL-1.md"), "---\ntitle: Local work\n---\nImplement local work");
    store.upsertMapping("LOCAL", makeMapping({ ticketingProvider: "filesystem",
      ticketingConfig: { kind: "filesystem", directory }, planningEnabled: false }));
    const filesystem = new FilesystemProvider(store.getMappings);
    const jira = jiraProvider();
    if (mixed) {
      store.upsertMapping("AII", jiraMapping("AII"));
      vi.mocked(jira.fetchAIImplementSnapshot).mockResolvedValue({ needsPlanning: [],
        readyForImplementation: [issue], inProgressCountsByScope: {}, parentsToFinalize: [] });
    }
    if (mixed === "reconciliation-failure") {
      vi.mocked(jira.listIssuesPage!).mockRejectedValue(new Error("Jira unavailable"));
    }
    await indexModule.poll(config, makeRegistry({ providers: { filesystem, jira }, mappings: store.getMappings() }));
    expect(implementationIngress.submit.mock.calls.map(([, input]) => input.issueIdentifier).sort())
      .toEqual(mixed === true ? ["AII-1555", "LOCAL-1"] : ["LOCAL-1"]);
  });

  it.each([
    [false, true, "implementation"],
    [true, true, "planning"],
    [true, false, "implementation"],
  ] as const)("tracker refusal gates poll (planning candidate=%s, enabled=%s)", async (planningCandidate, planningEnabled, phase) => {
    fakeFetch(POLL_CYCLE_ROUTES).install();
    const store = await import("../config.js");
    const breaker = await import("../dispatch-breaker.js");
    const docker = await import("../local-docker.js");
    vi.mocked(docker.sweepExitedLocalContainers).mockResolvedValue([]);
    const mapping = jiraMapping("AII", { planningEnabled, defaultBranch: "main" });
    store.upsertMapping("AII", mapping);
    const provider = jiraProvider();
    const ensure = vi.fn().mockResolvedValue({ ok: false, permanent: true, label: "AI-Working", message: "Denied" });
    provider.ensureLifecycleLabels = ensure;
    vi.mocked(provider.fetchAIImplementSnapshot).mockResolvedValue({
      needsPlanning: planningCandidate ? [issue] : [],
      readyForImplementation: planningCandidate ? [] : [issue],
      inProgressCountsByScope: {}, parentsToFinalize: [],
    });
    planningIngress.submit.mockReset().mockResolvedValue({ status: "accepted" });
    const registry = makeRegistry({ provider, mappings: store.getMappings() });
    await indexModule.poll(config, registry);
    await indexModule.poll(config, registry);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(provider.postComment).toHaveBeenCalledTimes(1);
    expect(breaker.isParked(issue.id, phase)).toBe(true);
    expect(implementationIngress.submit).not.toHaveBeenCalled();
    expect(planningIngress.submit).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(dedup.isAlreadyDispatched(issue.id)).toBe(false);
    breaker.unpark(issue.id, phase);
    ensure.mockResolvedValue({ ok: true });
    await indexModule.poll(config, registry);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(planningCandidate && planningEnabled ? planningIngress.submit : implementationIngress.submit).toHaveBeenCalledTimes(1);
  });

  it("skips unavailable Restate without admission or dedup", async () => {
    status.setRestateStatus({ sidecar: { state: "starting" } });
    const log = vi.spyOn(console, "log");
    const mark = vi.spyOn(dedup, "markDispatched");
    await indexModule.submitImplementationRun(config, issue, jiraMapping("AII"), ctx);
    expect(implementationIngress.submit).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
    expect(mark).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("[poll] Implementation for AII-1555 skipped: Restate unavailable");
  });

  it("does not submit when admission refuses", async () => {
    dedup.markDispatched(issue.id, issue.scopeKey, issue.identifier, issue.title);
    await indexModule.submitImplementationRun(config, issue, jiraMapping("AII"), ctx);
    expect(implementationIngress.submit).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it.each(["unavailable", "not-found", "conflict"] as const)("handles submit status %s without reserving or marking dedup", async (submitStatus) => {
    implementationIngress.submit.mockResolvedValue({ status: submitStatus });
    const log = vi.spyOn(console, "log");
    await indexModule.submitImplementationRun(config, issue, jiraMapping("AII"), ctx);
    const key = implementationIngress.submit.mock.calls[0][0];
    const line = submitStatus === "unavailable" ? "Implementation for AII-1555 skipped: Restate unavailable"
      : submitStatus === "not-found" ? "Implementation for AII-1555 skipped: the ImplementationRun service is not registered"
      : `Existing ImplementationRun owns dispatch=${key}`;
    expect(log).toHaveBeenCalledWith(`[poll] ${line}`);
    expect(rows()).toEqual([]);
    expect(dedup.isAlreadyDispatched(issue.id)).toBe(false);
  });

  it("passes explicit branch context and leaves managed preparation to the workflow", async () => {
    const managed = await import("../managed-dispatch-auth.js");
    const prepare = vi.spyOn(managed, "prepareManagedDispatch");
    prepare.mockClear();
    const store = await import("../agent-config-store.js");
    store.saveAccountProfileRevision({
      profileId: "managed", identity: "Managed", revision: 1, agent: "codex", provider: "openai", authMode: "codex-subscription",
    });
    const stage = { agent: "codex" as const, provider: "openai" as const, model: "m", accountProfileId: "managed", invocationTimeoutMs: 60_000 };
    store.setOrchestratorDefaults({ version: 1, mode: "configured", stages: { planning: stage, implementation: stage, review: stage } });
    store.setProjectConfigured("AII", true);
    await indexModule.submitImplementationRun(config, issue, jiraMapping("AII"), {
      ...ctx, runnerMode: "shadow", baseBranch: "release", baseBranchFieldValue: "release",
    });
    expect(implementationIngress.submit).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      launchContext: { baseBranch: "release", baseBranchFieldValue: "release", runnerMode: "shadow", groupingParent: "false" },
    }));
    expect(prepare).not.toHaveBeenCalled();
  });

  it("the submission helper does not resolve a lifecycle switch", () => {
    expect(indexModule.submitImplementationRun.toString()).not.toContain("resolveReviewFixLifecycle");
  });
});
