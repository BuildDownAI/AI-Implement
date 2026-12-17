import { getRepoPromptFiles } from "../orchestrator-settings.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { makeAppConfig, makeIssue, makeMapping, makeProvider } from "./helpers/builders.js";
import { makeSnapshot } from "./helpers/fixtures/configured-run.js";
import { decodeTrustedRunConfig } from "../run-config.js";
import {
  decideImplementationSandbox,
  prepareImplementationLaunch,
  launchImplementationRun,
  launchImplementationFlySession,
  launchImplementationLocalSession,
  type ImplementationSessionInput,
} from "../implementation-launch.js";
import { postWorkflowDispatch } from "../github.js";
import { getInstallationToken, getScopedInstallationToken } from "../github-app-auth.js";
import { resolveWorkflowCapabilities } from "../workflow-probe.js";
import { settleLaunch } from "../managed-dispatch-auth.js";
import { surfaceDispatchFailure } from "../dispatch-failure.js";
import { recordDispatchFailure } from "../dispatch-breaker.js";
import { createMachine, buildSessionMachineConfig } from "../fly-machines.js";
import { buildProtectedFlyBootstrap } from "../fly-protection-key.js";
import { startLocalRunnerContainer } from "../local-docker.js";

vi.mock("../orchestrator-settings.js", async (original) => ({
  ...await original<typeof import("../orchestrator-settings.js")>(),
  getRepoPromptFiles: vi.fn(() => "use"),
}));
vi.mock("../github.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../github.js")>();
  return { ...actual, postWorkflowDispatch: vi.fn() };
});
vi.mock("../github-app-auth.js", () => ({ getInstallationToken: vi.fn(), getScopedInstallationToken: vi.fn() }));
vi.mock("../workflow-probe.js", () => ({ resolveWorkflowCapabilities: vi.fn() }));
vi.mock("../managed-dispatch-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../managed-dispatch-auth.js")>();
  return { ...actual, settleLaunch: vi.fn() };
});
vi.mock("../dispatch-failure.js", async (importOriginal) => ({ ...(await importOriginal<typeof import("../dispatch-failure.js")>()), surfaceDispatchFailure: vi.fn(async () => undefined) }));
vi.mock("../dispatch-breaker.js", () => ({ recordDispatchFailure: vi.fn(() => ({ tripped: false, failures: 1 })) }));
vi.mock("../fly-machines.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../fly-machines.js")>();
  return { ...actual, createMachine: vi.fn(), buildSessionMachineConfig: vi.fn((input: unknown) => ({ config: {}, input })), listAppSecrets: vi.fn(async () => []) };
});
vi.mock("../fly-protection-key.js", () => ({ buildProtectedFlyBootstrap: vi.fn() }));
vi.mock("../local-docker.js", () => ({ startLocalRunnerContainer: vi.fn(), validateProtectedLocalInput: vi.fn() }));
vi.mock("../repo-image.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../repo-image.js")>(),
  resolveSessionImage: vi.fn(async () => ({ image: "default-img", source: "default" })),
}));
vi.mock("../config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../config.js")>();
  return { ...actual, getMappings: vi.fn(() => ({})) };
});

const GH_TOKEN = "gh-installation-token-secret";
const TARGET_TOKEN = "gh-target-token-secret";
const SESSION_TOKEN = "session-token-secret";
const NONCE = "machine-nonce-secret";
const RUN_TOKEN = "run-token-secret";
const PROGRESS_TOKEN = "run-progress-token-secret";
const PUBLICATION_TOKEN = "run-publication-token-secret";
const SECRETS = [GH_TOKEN, TARGET_TOKEN, SESSION_TOKEN, NONCE, RUN_TOKEN, PROGRESS_TOKEN, PUBLICATION_TOKEN];

const issue = makeIssue({ id: "issue-impl-1", identifier: "AII-1551", title: "Move launch", description: "desc", scopeKey: "AII" });
const mapping = makeMapping({ owner: "eudoxus", repo: "AI-Implement" });
const config = makeAppConfig({
  runnerCallbackBaseUrl: "https://orch.example.test",
  runnerTokenSecret: "test-secret-with-enough-entropy-for-hmac",
  flySessionsToken: "fly-token",
  flySessionsApp: "fly-app",
  anthropicApiKey: "anthropic-key",
});
const decision = { kind: "legacy" } as const;
const runtime = { runtime: true } as never;

function expectNoToken(value: unknown): void {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
}

describe("prepareImplementationLaunch", () => {
  const resolveRunnerImage = vi.fn(async () => "runner:image");
  const base = {
    config, issue, mapping, dispatchId: "dispatch-1", baseBranch: "main",
    managedDecision: decision, managedRuntime: runtime, resolveRunnerImage, isGroupingParentDispatch: () => false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRepoPromptFiles).mockReturnValue("use");
    vi.mocked(getInstallationToken).mockResolvedValue(GH_TOKEN);
  });

  it.each(["use", "ignore"] as const)("GHA forwards repo prompt setting %s", async (setting) => {
    vi.mocked(getRepoPromptFiles).mockReturnValue(setting);
    vi.mocked(resolveWorkflowCapabilities).mockResolvedValue({
      contract: "envelope", supportsRunPublicationToken: false, supportsAttemptCorrelation: false,
    });
    const launch = await prepareImplementationLaunch(base);
    const cfg = decodeTrustedRunConfig(launch.dispatchInputs.run_config!);
    if (setting === "ignore") expect(cfg).toHaveProperty("repoPromptFiles", "ignore");
    else expect(cfg).not.toHaveProperty("repoPromptFiles");
  });

  it("builds envelope inputs and mints a publication token only when the workflow supports it", async () => {
    vi.mocked(resolveWorkflowCapabilities).mockResolvedValue({
      contract: "envelope", supportsRunPublicationToken: true, supportsAttemptCorrelation: false, supportsPrivateRunConfig: false,
    });
    const launch = await prepareImplementationLaunch({ ...base, baseBranch: "feature/x" });
    expect(launch.contract).toBe("envelope");
    expect(launch.ghToken).toBe(GH_TOKEN);
    expect(launch.runnerImage).toBe("runner:image");
    expect(resolveRunnerImage).toHaveBeenCalledWith(config, mapping, GH_TOKEN);
    expect(resolveWorkflowCapabilities).toHaveBeenCalledWith(expect.objectContaining({ workflowFile: mapping.workflowFile, token: GH_TOKEN }));
    const inputs = launch.dispatchInputs;
    expect(inputs.run_config).toBeTruthy();
    expect(inputs.run_token).toBeTruthy();
    expect(decodeTrustedRunConfig(inputs.run_config!).baseBranch).toBe("feature/x");
  });

  it("builds legacy inputs and forwards base_branch only off the default", async () => {
    vi.mocked(resolveWorkflowCapabilities).mockResolvedValue({
      contract: "legacy", supportsRunPublicationToken: false, supportsAttemptCorrelation: false, supportsPrivateRunConfig: false,
    });
    const onDefault = await prepareImplementationLaunch(base);
    expect(onDefault.contract).toBe("legacy");
    expect(onDefault.dispatchInputs).toMatchObject({ issue_id: issue.id, runner_phase: "implementation", runner_image: "runner:image" });
    expect("base_branch" in onDefault.dispatchInputs).toBe(false);
    const off = await prepareImplementationLaunch({ ...base, baseBranch: "feature/x" });
    expect(off.dispatchInputs).toMatchObject({ base_branch: "feature/x" });
  });

  it("settles the grant rejected and rethrows when the token mint fails", async () => {
    vi.mocked(getInstallationToken).mockRejectedValue(new Error("mint failed"));
    await expect(prepareImplementationLaunch(base)).rejects.toThrow("mint failed");
    expect(settleLaunch).toHaveBeenCalledWith(decision, "rejected", runtime);
    expect(postWorkflowDispatch).not.toHaveBeenCalled();
  });
});

describe("launchImplementationRun", () => {
  const provider = makeProvider();
  const fireBreakerTrip = vi.fn(async () => undefined);
  const launch = {
    ghToken: GH_TOKEN, runnerImage: undefined, contract: "legacy" as const,
    dispatchInputs: { issue_id: "i", run_token: RUN_TOKEN } as never,
  };
  const args = { config, provider, issue, mapping, launch, implSentBaseBranch: false, managedDecision: decision, managedRuntime: runtime, fireBreakerTrip };

  beforeEach(() => vi.clearAllMocks());

  it("accepted: returns the run details and no token", async () => {
    vi.mocked(postWorkflowDispatch).mockResolvedValue({ success: true, outcome: "accepted", runId: 7, runUrl: "https://run" } as never);
    const result = await launchImplementationRun(args);
    expect(result).toEqual({ outcome: "accepted", runId: 7, runUrl: "https://run" });
    expect(postWorkflowDispatch).toHaveBeenCalledWith(expect.objectContaining({ token: GH_TOKEN, inputs: launch.dispatchInputs, returnRunDetails: true }));
    expect(settleLaunch).toHaveBeenCalledTimes(1);
    expectNoToken(result);
  });

  it("rejected: surfaces the failure, then releases, then counts it", async () => {
    vi.mocked(postWorkflowDispatch).mockResolvedValue({ success: false, outcome: "rejected", status: 403, error: "no" } as never);
    const order: string[] = [];
    vi.mocked(surfaceDispatchFailure).mockImplementation(async () => { order.push("surface"); });
    vi.mocked(recordDispatchFailure).mockImplementation(() => { order.push("record"); return { tripped: false, failures: 1 } as never; });
    const result = await launchImplementationRun({ ...args, onRejected: () => order.push("release") });
    expect(result).toEqual({ outcome: "rejected" });
    expect(order).toEqual(["surface", "release", "record"]);
    expectNoToken(result);
  });

  // A 404 is a setup problem the park comment can name the checks for (AII-1546).
  it.each([[404, "workflow_dispatch_not_found"], [403, "workflow_dispatch_failed"]] as const)("counts a %i for the issue's project as %s, and parks with that conclusion", async (status, conclusion) => {
    vi.mocked(postWorkflowDispatch).mockResolvedValue({ success: false, outcome: "rejected", status, error: "no" } as never);
    vi.mocked(recordDispatchFailure).mockReturnValueOnce({ tripped: true, failures: 3 });
    await launchImplementationRun(args);
    expect(recordDispatchFailure).toHaveBeenCalledWith(issue.id, "implementation", conclusion, { project: issue.scopeKey, identifier: issue.identifier });
    expect(fireBreakerTrip).toHaveBeenCalledWith(config, provider, issue.id, issue.identifier, "implementation", 3, conclusion);
  });

  it("unknown: does not release the reservation", async () => {
    vi.mocked(postWorkflowDispatch).mockResolvedValue({ success: false, outcome: "unknown", status: 502, error: "bad gateway" } as never);
    const onRejected = vi.fn();
    const result = await launchImplementationRun({ ...args, onRejected });
    expect(result).toEqual({ outcome: "unknown" });
    expect(onRejected).not.toHaveBeenCalled();
  });

  it("legacy 422 naming base_branch marks the implementation failed", async () => {
    vi.mocked(postWorkflowDispatch).mockResolvedValue({ success: false, outcome: "rejected", status: 422, error: "Unexpected inputs: base_branch" } as never);
    await launchImplementationRun({ ...args, implSentBaseBranch: true });
    expect(provider.markImplementationFailed).toHaveBeenCalledWith(issue.id, issue.scopeKey, expect.stringContaining("base_branch was not accepted"));
  });

  it("a thrown dispatch settles the grant unknown and rethrows", async () => {
    vi.mocked(postWorkflowDispatch).mockRejectedValue(new Error("network"));
    await expect(launchImplementationRun(args)).rejects.toThrow("network");
    expect(settleLaunch).toHaveBeenCalledWith(decision, "unknown", runtime);
  });
});

describe("implementation session launches", () => {
  const markLaunchAttempted = vi.fn();
  const input: ImplementationSessionInput = {
    sessionToken: SESSION_TOKEN, machineNonce: NONCE, runnerCallbackUrl: "https://orch.example.test",
    runToken: RUN_TOKEN, runProgressToken: PROGRESS_TOKEN, runPublicationToken: PUBLICATION_TOKEN,
    managedAuth: decision, markLaunchAttempted,
  };
  const args = { config, issue, mapping, baseBranch: "main", input, isGroupingParentDispatch: () => false, dispatchId: "d" };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRepoPromptFiles).mockReturnValue("use");
    vi.mocked(getScopedInstallationToken).mockResolvedValue({ token: TARGET_TOKEN } as never);
  });

  it.each(["use", "ignore"] as const)("session envelopes forward repo prompt setting %s", async (setting) => {
    vi.mocked(getRepoPromptFiles).mockReturnValue(setting);
    vi.mocked(createMachine).mockResolvedValue({ id: "m", name: "n" } as never);
    vi.mocked(startLocalRunnerContainer).mockResolvedValue({ containerId: "c", containerName: "n" } as never);
    await launchImplementationFlySession({ ...args, shadow: false });
    await launchImplementationLocalSession(args);
    for (const encoded of [
      vi.mocked(buildSessionMachineConfig).mock.calls.at(-1)![0].extraEnv!.AI_IMPLEMENT_RUN_CONFIG,
      vi.mocked(startLocalRunnerContainer).mock.calls.at(-1)![0].extraEnv!.AI_IMPLEMENT_RUN_CONFIG,
    ]) {
      const cfg = decodeTrustedRunConfig(encoded);
      if (setting === "ignore") expect(cfg).toHaveProperty("repoPromptFiles", "ignore");
      else expect(cfg).not.toHaveProperty("repoPromptFiles");
    }
  });

  it("fly: preserves the previous environment and run config for omitted and explicit agent-default", async () => {
    const actual = await vi.importActual<typeof import("../fly-machines.js")>("../fly-machines.js");
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      const machines = [];
      for (const implementationSandbox of [undefined, { sandbox: "agent-default", reason: "unprotected" }, { sandbox: "agent-default", reason: "process-secrets-off" }] as const) {
        vi.mocked(buildSessionMachineConfig).mockImplementationOnce(actual.buildSessionMachineConfig);
        vi.mocked(createMachine).mockResolvedValueOnce({ id: "m-default", name: "default" } as never);
        await launchImplementationFlySession({ ...args, shadow: false, implementationSandbox });
        const machine = vi.mocked(createMachine).mock.calls.at(-1)![2];
        expect(machine.config.metadata?.implementation_sandbox).toBe(`agent-default:${implementationSandbox?.reason ?? "unprotected"}`);
        expect(log).toHaveBeenLastCalledWith(expect.stringContaining(`implementation_sandbox: agent-default:${implementationSandbox?.reason ?? "unprotected"}`));
        machines.push(machine);
      }
      const env = machines[0]!.config.env!;
      // Fixed session, nonce and callback tokens above make this a stable legacy-output fixture.
      expect({ ...env, AI_IMPLEMENT_RUN_CONFIG: decodeTrustedRunConfig(env.AI_IMPLEMENT_RUN_CONFIG!) }).toEqual({
        "AI_IMPLEMENT_RUN_CONFIG": {
          "issue": {
            "description": "desc",
            "id": "issue-impl-1",
            "identifier": "AII-1551",
            "title": "Move launch",
          },
          "retryPolicy": {
            "backoffInitialMs": 30000,
            "backoffJitter": 0.2,
            "backoffMaxMs": 300000,
            "pushRetries": 2,
            "requestRetries": 2,
            "reviewMaxTurns": 30,
            "stageRetries": 1,
          },
          "runnerCallbackUrl": "https://orch.example.test",
          "runnerPhase": "implementation",
          "callDetails": true,
          "v": 1,
        },
        "ANTHROPIC_API_KEY": "anthropic-key",
        "GITHUB_DEFAULT_BRANCH": "main",
        "GITHUB_OWNER": "eudoxus",
        "GITHUB_REPO": "AI-Implement",
        "GITHUB_TOKEN": "gh-target-token-secret",
        "ISSUE_DESCRIPTION": "desc",
        "ISSUE_ID": "issue-impl-1",
        "ISSUE_IDENTIFIER": "AII-1551",
        "ISSUE_TITLE": "Move launch",
        "MACHINE_NONCE": "machine-nonce-secret",
        "ORCHESTRATOR_URL": "https://orch.example.test",
        "RUNNER_CALLBACK_URL": "https://orch.example.test",
        "RUNNER_PHASE": "implementation",
        "RUN_PROGRESS_TOKEN": "run-progress-token-secret",
        "RUN_PUBLICATION_TOKEN": "run-publication-token-secret",
        "RUN_TOKEN": "run-token-secret",
        "SESSION_TOKEN": "session-token-secret",
      });
      for (const machine of machines.slice(1)) {
        expect(machine.config.env).toEqual(env);
        expect(machine).toEqual({ ...machines[0], config: { ...machines[0]!.config, metadata: { ...machines[0]!.config.metadata, implementation_sandbox: machine.config.metadata?.implementation_sandbox } } });
      }
    } finally {
      log.mockRestore();
    }
  });

  it("fly: marks the launch attempted right before createMachine and returns no token", async () => {
    vi.mocked(createMachine).mockImplementation(async () => {
      expect(markLaunchAttempted).toHaveBeenCalledTimes(1);
      return { id: "m-1", name: "machine-one" } as never;
    });
    const result = await launchImplementationFlySession({ ...args, shadow: false });
    expect(result).toEqual({
      machineId: "m-1", sessionImage: "default-img", executionMode: "fly-machines",
      statusComment: { machineName: "machine-one", logsUrl: "https://fly.io/apps/fly-app/machines/m-1" },
      machineSize: undefined, computeStartedAt: expect.any(Number),
    });
    expectNoToken(result);
  });

  it("fly: the result holds the guest the built config requested (4 CPU, 8192 MB)", async () => {
    vi.mocked(buildSessionMachineConfig).mockImplementationOnce(() => ({
      config: { guest: { cpu_kind: "shared", cpus: 4, memory_mb: 8192 } },
    }) as never);
    vi.mocked(createMachine).mockResolvedValue({ id: "m-4", name: "machine-four" } as never);
    const result = await launchImplementationFlySession({ ...args, mapping: { ...mapping, machineCpus: 4, machineMemoryMb: 8192 }, shadow: false });
    expect(result.machineSize).toEqual({ cpuKind: "shared", cpus: 4, memoryMb: 8192 });
    expect(vi.mocked(buildSessionMachineConfig).mock.calls[0][0]).toMatchObject({ cpus: 4, memoryMb: 8192 });
  });

  it.each(["shared", "performance"] as const)("fly builds the project's %s guest", async (machineCpuKind) => {
    const actual = await vi.importActual<typeof import("../fly-machines.js")>("../fly-machines.js");
    vi.mocked(buildSessionMachineConfig).mockImplementationOnce(actual.buildSessionMachineConfig);
    vi.mocked(createMachine).mockResolvedValue({ id: "m-kind", name: "kind" } as never);
    const result = await launchImplementationFlySession({
      ...args, mapping: { ...mapping, machineCpuKind, machineCpus: 4, machineMemoryMb: 8192 }, shadow: false,
    });
    expect(vi.mocked(createMachine).mock.calls[0][2].config.guest).toEqual({
      cpu_kind: machineCpuKind, cpus: 4, memory_mb: 8192,
    });
    expect(result.machineSize).toEqual({ cpuKind: machineCpuKind, cpus: 4, memoryMb: 8192 });
  });

  it("fly: stamps the run's dispatch id on an unprotected machine", async () => {
    const actual = await vi.importActual<typeof import("../fly-machines.js")>("../fly-machines.js");
    vi.mocked(buildSessionMachineConfig).mockImplementationOnce(actual.buildSessionMachineConfig);
    vi.mocked(createMachine).mockResolvedValueOnce({ id: "m-tag", name: "tag" } as never);
    await launchImplementationFlySession({ ...args, shadow: false });
    expect(vi.mocked(createMachine).mock.calls.at(-1)![2].config.metadata?.dispatch_id).toBe(args.dispatchId);
  });

  it("fly shadow: posts no status comment", async () => {
    vi.mocked(createMachine).mockResolvedValue({ id: "m-2", name: "machine-two" } as never);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const result = await launchImplementationFlySession({ ...args, shadow: true });
    expect(result.statusComment).toBeNull();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("(shadow fly-machines, machine: m-2"));
    log.mockRestore();
  });

  describe("Fly runner image stamp", () => {
    const STAMP = "registry.fly.io/ai-implement-sessions:deployment-abc";

    afterEach(() => vi.unstubAllEnvs());

    it("boots the Fly machine on the stamped image when there is no repository override", async () => {
      vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
      const { resolveSessionImage } = await import("../repo-image.js");
      const actualFly = await vi.importActual<typeof import("../fly-machines.js")>("../fly-machines.js");
      vi.mocked(resolveSessionImage).mockImplementationOnce(async ({ defaultImage }) => ({ image: defaultImage, source: "default" }));
      vi.mocked(buildSessionMachineConfig).mockImplementationOnce(actualFly.buildSessionMachineConfig);
      vi.mocked(createMachine).mockResolvedValue({ id: "m-stamp", name: "stamp" } as never);

      const result = await launchImplementationFlySession({ ...args, shadow: false });

      expect(resolveSessionImage).toHaveBeenCalledWith(expect.objectContaining({ defaultImage: STAMP }));
      expect(vi.mocked(buildSessionMachineConfig).mock.calls.at(-1)![0].image).toBe(STAMP);
      expect(vi.mocked(createMachine).mock.calls.at(-1)![2].config.image).toBe(STAMP);
      expect(result.sessionImage).toBe(STAMP);
    });

    it("a repository image.yml override still wins over the stamp", async () => {
      vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
      const { resolveSessionImage } = await import("../repo-image.js");
      const actualFly = await vi.importActual<typeof import("../fly-machines.js")>("../fly-machines.js");
      vi.mocked(resolveSessionImage).mockResolvedValueOnce({ image: "ghcr.io/acme/my-runner:v3", source: "override" });
      vi.mocked(buildSessionMachineConfig).mockImplementationOnce(actualFly.buildSessionMachineConfig);
      vi.mocked(createMachine).mockResolvedValue({ id: "m-override", name: "override" } as never);

      const result = await launchImplementationFlySession({ ...args, shadow: false });

      expect(vi.mocked(buildSessionMachineConfig).mock.calls.at(-1)![0].image).toBe("ghcr.io/acme/my-runner:v3");
      expect(vi.mocked(createMachine).mock.calls.at(-1)![2].config.image).toBe("ghcr.io/acme/my-runner:v3");
      expect(result.sessionImage).toBe("ghcr.io/acme/my-runner:v3");
    });
  });

  it("fly: a throw before the launch leaves markLaunchAttempted uncalled", async () => {
    vi.mocked(getScopedInstallationToken).mockRejectedValue(new Error("scoped mint failed"));
    await expect(launchImplementationFlySession({ ...args, shadow: false })).rejects.toThrow("scoped mint failed");
    expect(markLaunchAttempted).not.toHaveBeenCalled();
    expect(createMachine).not.toHaveBeenCalled();
  });

  it("fly: a throw from createMachine happens after markLaunchAttempted", async () => {
    vi.mocked(createMachine).mockRejectedValue(new Error("fly down"));
    await expect(launchImplementationFlySession({ ...args, shadow: false })).rejects.toThrow("fly down");
    expect(markLaunchAttempted).toHaveBeenCalledTimes(1);
  });

  it.each(["claude", "codex"] as const)("fly: protects the full-access policy for %s", async agent => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.mocked(buildSessionMachineConfig).mockImplementationOnce(() => ({ config: { metadata: { implementation_sandbox: "runner-isolated" } } }) as never);
    const snapshot = makeSnapshot();
    const managed = { kind: "launch", snapshot: { ...snapshot, stages: { ...snapshot.stages,
      implementation: { ...snapshot.stages.implementation, agent, provider: agent === "claude" ? "anthropic" : "openai" } },
      profiles: { ...snapshot.profiles, implementation: { ...snapshot.profiles.implementation, agent, provider: agent === "claude" ? "anthropic" : "openai", authMode: agent === "claude" ? "anthropic-api-key" : "openai-api-key" } } }, dispatchId: "d", projectKey: "AII",
      takeBootstrap: () => ({ bearer: "private" }) } as never;
    vi.mocked(buildProtectedFlyBootstrap).mockImplementationOnce(async input => ({ runConfig: input.runConfig }) as never);
    vi.mocked(createMachine).mockResolvedValueOnce({ id: "m", name: "m" } as never);
    await launchImplementationFlySession({ ...args, shadow: false, implementationSandbox: { sandbox: "runner-isolated" }, input: { ...input, managedAuth: managed } });
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("implementation_sandbox: runner-isolated"));
    log.mockRestore();
    const bootstrap = vi.mocked(buildProtectedFlyBootstrap).mock.calls.at(-1)![0];
    expect(bootstrap.runConfig.credentials?.executionPolicy).toEqual({ version: 1, implementationSandbox: "ephemeral-full-access", backend: "fly", dispatchId: "d", projectKey: "AII", ephemeralRunnerAsserted: true });
    expect(vi.mocked(buildSessionMachineConfig).mock.calls.at(-1)![0].implementationSandbox).toEqual({ sandbox: "runner-isolated" });
  });

  it("fly: a managed launch with no bootstrap is refused before the launch", async () => {
    const managed = { kind: "launch", snapshot: makeSnapshot(), dispatchId: "d", takeBootstrap: () => null } as never;
    await expect(launchImplementationFlySession({ ...args, shadow: false, input: { ...input, managedAuth: managed } }))
      .rejects.toThrow("managed dispatch refused: bootstrap unavailable");
    expect(markLaunchAttempted).not.toHaveBeenCalled();
  });

  it("local: starts the container after markLaunchAttempted and returns no token", async () => {
    vi.mocked(startLocalRunnerContainer).mockImplementation(async (localInput) => {
      expect(markLaunchAttempted).not.toHaveBeenCalled();
      localInput.onBeforeLaunch?.();
      expect(markLaunchAttempted).toHaveBeenCalledTimes(1);
      return { containerId: "c-1234567890123", containerName: "" } as never;
    });
    const result = await launchImplementationLocalSession(args);
    expect(startLocalRunnerContainer).toHaveBeenCalledWith(expect.objectContaining({ githubToken: TARGET_TOKEN, sessionToken: SESSION_TOKEN }));
    expect(result).toMatchObject({ machineId: "c-1234567890123", executionMode: "local-docker", statusComment: { machineName: "c-1234567890" } });
    expect(result.dispatchedLogLine).toContain("local-docker, container: c-1234567890123");
    expectNoToken(result);
  });

  it.each([false, true])("fly: forwards serve only when supplied (%s)", async (enabled) => {
    vi.mocked(createMachine).mockResolvedValueOnce({ id: "m", name: "m" } as never);
    const serve = { identityKey: "publickeyv1_abc" };
    await launchImplementationFlySession({ ...args, shadow: false, ...(enabled ? { serve } : {}) });
    const machineInput = vi.mocked(buildSessionMachineConfig).mock.calls.at(-1)![0];
    if (enabled) expect(machineInput.serve).toEqual(serve);
    else expect(machineInput).not.toHaveProperty("serve");
  });

  it("local: forwards an optional serve payload and the run's dispatch id to the container input", async () => {
    vi.mocked(startLocalRunnerContainer).mockResolvedValue({ containerId: "c-1", containerName: "n" } as never);
    const serve = { identityKey: "publickeyv1_abc" };
    await launchImplementationLocalSession({ ...args, serve });
    expect(startLocalRunnerContainer).toHaveBeenCalledWith(expect.objectContaining({ serve, dispatchId: args.dispatchId }));
  });

  it("local: omits serve when the caller does not pass it", async () => {
    vi.mocked(startLocalRunnerContainer).mockResolvedValue({ containerId: "c-1", containerName: "n" } as never);
    await launchImplementationLocalSession(args);
    const localInput = vi.mocked(startLocalRunnerContainer).mock.calls.at(-1)![0];
    expect(localInput).not.toHaveProperty("serve");
  });

  it("local: preparation failure leaves the launch marker uncalled", async () => {
    vi.mocked(startLocalRunnerContainer).mockRejectedValueOnce(new Error("env preparation failed"));
    await expect(launchImplementationLocalSession(args)).rejects.toThrow("env preparation failed");
    expect(markLaunchAttempted).not.toHaveBeenCalled();
  });

  it("local: a managed launch with no bootstrap is refused before the launch", async () => {
    const managed = { kind: "launch", snapshot: makeSnapshot(), dispatchId: "d", takeBootstrap: () => null } as never;
    await expect(launchImplementationLocalSession({ ...args, input: { ...input, managedAuth: managed } }))
      .rejects.toThrow("managed dispatch refused: bootstrap unavailable");
    expect(markLaunchAttempted).not.toHaveBeenCalled();
    expect(startLocalRunnerContainer).not.toHaveBeenCalled();
  });
});

describe("implementation sandbox decision", () => {
  it.each([
    [true, true, { sandbox: "runner-isolated" }],
    [true, false, { sandbox: "agent-default", reason: "process-secrets-off" }],
    [false, true, { sandbox: "agent-default", reason: "unprotected" }],
    [false, false, { sandbox: "agent-default", reason: "unprotected" }],
  ] as const)("protected=%s secrets=%s", (protectedLaunch, processLevelSecrets, expected) => {
    expect(decideImplementationSandbox({ protectedLaunch, processLevelSecrets })).toEqual(expected);
  });
});
