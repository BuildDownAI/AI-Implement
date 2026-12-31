// Unit tests for the three KG refresh senders (AII-1148). Fakes for every dependency: no Docker, Fly, or GitHub.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKgRefreshSenders, type KgRefreshSendInput, type KgRefreshSenderDeps } from "../restate/kg-refresh-senders.js";
import { syncRowToMachineNonce, type KeptMachineFly } from "../restate/kg-refresh-production.js";
import { buildLocalRunnerEnv, type LocalRunnerInput, type LocalRunnerServeInput } from "../local-docker.js";
import type { CreateMachineOpts, Machine } from "../fly-machines.js";
import { buildKgRefreshRunConfig, decodeRunConfig, type RunConfigV1 } from "../run-config.js";
import { KG_BASE_RUN_KEY } from "../kg-refresh-source.js";
import { makeAppConfig, makeScopedInstallationToken } from "./helpers/builders.js";

vi.mock("../restate/kg-refresh-production.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../restate/kg-refresh-production.js")>()),
  syncRowToMachineNonce: vi.fn(),
}));

const IDENTIFIER = "KG-REFRESH · x9";
const NONCE = "nonce-secret-123";
const TOKENS = { runToken: "run-tok", progressToken: "progress-tok", publicationToken: "pub-tok" };

const CALLBACK_BASE = "https://orch.example";
const envelope = buildKgRefreshRunConfig({ kgSourceRepo: "acme/kg", issueIdentifier: IDENTIFIER, runnerCallbackUrl: CALLBACK_BASE });

function makeInput(overrides: Partial<KgRefreshSendInput> = {}): KgRefreshSendInput {
  return {
    envelope,
    tokens: TOKENS,
    dispatchId: "d-1",
    machine: { cpuKind: "performance", cpus: 4, memoryMb: 16384, idleTimeoutMs: 1000 },
    jobTimeoutMinutes: 240,
    machineId: null,
    machineNonce: NONCE,
    ...overrides,
  };
}

function makeFly() {
  const created: CreateMachineOpts[] = [];
  const fly: KeptMachineFly = {
    getMachine: vi.fn(async (id: string) => ({ id, state: "stopped" }) as unknown as Machine),
    listMachines: vi.fn(async () => [] as Machine[]),
    createMachine: vi.fn(async (c: CreateMachineOpts) => { created.push(c); return { id: "m-new" } as unknown as Machine; }),
    updateMachine: vi.fn(async () => ({})),
    startMachine: vi.fn(async () => {}),
    waitSettled: vi.fn(async (id: string) => ({ id, state: "stopped" }) as unknown as Machine),
    waitForStopped: vi.fn(async () => {}),
  };
  return { fly, created };
}

function makeDeps(overrides: Partial<KgRefreshSenderDeps> = {}, configOverrides: Partial<KgRefreshSenderDeps["config"]> = {}) {
  const { fly, created } = makeFly();
  const deps = {
    config: makeAppConfig({
      githubAppId: "1", githubAppPrivateKey: "key", flySessionsToken: "fly-token", flySessionsApp: "fly-app",
      flySessionsRegion: "iad", localRunnerImage: "local:img", runnerCallbackBaseUrl: CALLBACK_BASE,
      sessionImage: "img", kgSourceRepo: "acme/kg",
      anthropicApiKey: "configured-api-key", claudeOAuthToken: "configured-oauth-token",
      ...configOverrides,
    }),
    getInstallationToken: vi.fn(async () => "gh-secret-token"),
    getScopedInstallationToken: vi.fn(async () => makeScopedInstallationToken({ token: "scoped-boot-token" })),
    mintToken: vi.fn(async () => makeScopedInstallationToken({ token: "gh-secret-token" })),
    fetchDefaultBranch: vi.fn(async () => "trunk"),
    resolveRunnerImage: vi.fn(async () => "runner:test"),
    resolveWorkflowCapabilities: vi.fn(async () => ({ contract: "envelope", supportsRunPublicationToken: true, supportsAttemptCorrelation: false })),
    postWorkflowDispatch: vi.fn(async () => ({ success: true, outcome: "accepted" as const, runId: 42, runUrl: "https://gh/run/42" })),
    keptMachineFly: vi.fn(() => fly),
    startLocalRunnerContainer: vi.fn(async () => ({ containerId: "c-1" })),
    ...overrides,
  } as unknown as KgRefreshSenderDeps;
  return { deps, fly, created };
}

describe("fly-machines sender", () => {
  it.each([null, "m-kept"])("excludes all app secrets on launch (kept machine: %s), even with the global switch off", async (machineId) => {
    vi.stubEnv("FLY_PROCESS_LEVEL_SECRETS", "false");
    try {
      const { deps, fly, created } = makeDeps();
      await createKgRefreshSenders(deps)["fly-machines"](makeInput({ machineId }));
      const cfg = machineId === null
        ? created[0]!.config
        : vi.mocked(fly.updateMachine).mock.calls[0]![1];
      expect(cfg.processes).toEqual([{ ignore_app_secrets: true, secrets: [] }]);
      expect(cfg.env).toMatchObject({
        MACHINE_NONCE: NONCE,
        RUN_TOKEN: TOKENS.runToken,
        RUN_PROGRESS_TOKEN: TOKENS.progressToken,
        RUN_PUBLICATION_TOKEN: TOKENS.publicationToken,
        GITHUB_TOKEN: "scoped-boot-token",
        ORCHESTRATOR_URL: CALLBACK_BASE,
        ISSUE_IDENTIFIER: IDENTIFIER,
      });
      expect(decodeRunConfig(cfg.env!.AI_IMPLEMENT_RUN_CONFIG!)).toEqual(envelope);
      expect(cfg.metadata).toMatchObject({ purpose: "durable-runner", pipeline: "kg-refresh", dispatch_id: "d-1" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("throws when the machine nonce is missing", async () => {
    const { deps, created } = makeDeps();
    await expect(createKgRefreshSenders(deps)["fly-machines"](makeInput({ machineNonce: null }))).rejects.toThrow(/machineNonce is required/);
    expect(deps.getInstallationToken).not.toHaveBeenCalled();
    expect(created).toBeDefined();
  });

  it("passes the machine config and creates a machine when none is kept", async () => {
    const { deps, created } = makeDeps();
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    expect(created).toHaveLength(1);
    const cfg = created[0]!.config as unknown as { env: Record<string, string>; guest: Record<string, unknown>; metadata: Record<string, string> };
    expect(cfg.env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(cfg.env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(created[0]!.config.processes).toEqual([{ ignore_app_secrets: true, secrets: [] }]);
    expect(cfg.env.MACHINE_NONCE).toBe(NONCE);
    expect(cfg.env.ISSUE_IDENTIFIER).toBe(IDENTIFIER);
    expect(cfg.env.RUN_TOKEN).toBe("run-tok");
    expect(cfg.env.RUN_PROGRESS_TOKEN).toBe("progress-tok");
    expect(cfg.env.RUN_PUBLICATION_TOKEN).toBe("pub-tok");
    // The runner keeps the nonce route only while both are present, so the publication token stays inert.
    expect(cfg.env.ORCHESTRATOR_URL).toBe("https://orch.example");
    expect(decodeRunConfig(cfg.env.AI_IMPLEMENT_RUN_CONFIG!)?.issue.identifier).toBe(IDENTIFIER);
    expect(cfg.guest).toMatchObject({ cpu_kind: "performance", cpus: 4, memory_mb: 16384 });
    expect(JSON.stringify(created[0])).toContain("d-1");
    expect(JSON.stringify(created[0])).toContain("durable-runner");
    expect(JSON.stringify(created[0])).toContain("kg-refresh");
    expect(result).toEqual({
      outcome: "accepted", jobId: "m-new", machineId: "m-new", created: true, app: "fly-app",
      runUrl: "https://fly.io/apps/fly-app/machines/m-new", executionMode: "fly-machines",
      machineSize: { cpuKind: "performance", cpus: 4, memoryMb: 16384 },
    });
  });

  it("reconciles the kept machine and reports a replacement", async () => {
    const { deps, fly } = makeDeps();
    (fly.getMachine as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Fly API error (404)"));
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput({ machineId: "m-old" }));
    expect(fly.getMachine).toHaveBeenCalledWith("m-old");
    expect(result).toMatchObject({ jobId: "m-new", machineId: "m-new", created: true, replaced: "m-old", app: "fly-app" });
  });

  it("reuses a stopped kept machine", async () => {
    const { deps, fly } = makeDeps();
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput({ machineId: "m-kept" }));
    expect(fly.getMachine).toHaveBeenCalledWith("m-kept");
    expect(fly.startMachine).toHaveBeenCalledWith("m-kept");
    expect(result).toMatchObject({ jobId: "m-kept", machineId: "m-kept", created: false, app: "fly-app" });
    expect(result.replaced).toBeUndefined();
  });

  it("re-arms the row to the nonce a reused started machine carries", async () => {
    const { deps, fly } = makeDeps();
    (fly.getMachine as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: "m-kept", state: "started",
      config: { metadata: { dispatch_id: "d-1" }, env: { MACHINE_NONCE: "attempt-1-nonce" } },
    });
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput({ machineId: "m-kept" }));
    expect(syncRowToMachineNonce).toHaveBeenCalledWith("d-1", NONCE, "attempt-1-nonce");
    expect(JSON.stringify(result)).not.toContain("attempt-1-nonce");
  });

  it("adopts the machine tagged with the dispatch id, re-arms its nonce and logs it", async () => {
    const { deps, fly, created } = makeDeps();
    (fly.listMachines as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { id: "m-orphan", state: "started", config: { metadata: { dispatch_id: "d-1", purpose: "durable-runner" }, env: { MACHINE_NONCE: "orphan-nonce" } } },
    ]);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    expect(created).toHaveLength(0);
    expect(result).toMatchObject({ machineId: "m-orphan", created: true });
    expect(syncRowToMachineNonce).toHaveBeenCalledWith("d-1", NONCE, "orphan-nonce");
    expect(log.mock.calls.flat().join("\n")).toContain("(adopted machine m-orphan)");
    expect(JSON.stringify(result)).not.toContain("orphan-nonce");
    log.mockRestore();
  });

  it("returns no nonce and no token in the journaled result", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    const json = JSON.stringify(result);
    for (const secret of [NONCE, "run-tok", "progress-tok", "pub-tok", "gh-secret-token"]) expect(json).not.toContain(secret);
  });

  it.each([{ flySessionsToken: null }, { flySessionsApp: null }])("rejects when Fly is unconfigured (%o)", async (cfg) => {
    const { deps } = makeDeps({}, cfg);
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    err.mockRestore();
    expect(result).toEqual({ outcome: "rejected", jobId: null, executionMode: "fly-machines", reason: "FLY_SESSIONS_TOKEN or FLY_SESSIONS_APP is not configured" });
    expect(deps.getInstallationToken).not.toHaveBeenCalled();
    expect(deps.keptMachineFly).not.toHaveBeenCalled();
  });
});

describe("local-docker sender", () => {
  it("throws when the machine nonce is missing", async () => {
    const { deps } = makeDeps();
    await expect(createKgRefreshSenders(deps)["local-docker"](makeInput({ machineNonce: null }))).rejects.toThrow(/machineNonce is required/);
    expect(deps.startLocalRunnerContainer).not.toHaveBeenCalled();
  });

  it("passes the nonce and identifier and returns the container id", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["local-docker"](makeInput());
    const arg = (deps.startLocalRunnerContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<string, unknown>;
    const env = buildLocalRunnerEnv(arg as unknown as LocalRunnerInput);
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("CLAUDE_CODE_OAUTH_TOKEN");
    expect(arg.machineNonce).toBe(NONCE);
    expect(arg.issueIdentifier).toBe(IDENTIFIER);
    expect(arg.defaultBranch).toBe("trunk");
    expect(arg).toMatchObject({ runToken: "run-tok", runProgressToken: "progress-tok", runPublicationToken: "pub-tok", runnerCallbackUrl: "https://orch.example" });
    expect(arg.orchestratorUrl).toBe("https://orch.example");
    expect(arg.extraEnv).not.toHaveProperty("RUN_PROGRESS_TOKEN");
    expect(result).toEqual({ outcome: "accepted", jobId: "c-1", executionMode: "local-docker", machineId: null, created: false });
    expect(JSON.stringify(result)).not.toContain(NONCE);
  });

  it("throws with no local runner image", async () => {
    const { deps } = makeDeps({}, { localRunnerImage: undefined });
    await expect(createKgRefreshSenders(deps)["local-docker"](makeInput())).rejects.toThrow(/LOCAL_RUNNER_IMAGE/);
  });
});

// AII-990: a Fly or local runner boots with a token scoped to the KG repository alone; the
// installation-wide token stays on control-plane reads.
describe("KG runner boot token (AII-990)", () => {
  it("Fly boot uses the scoped token and keeps the broad token for control-plane work", async () => {
    const { deps, created } = makeDeps();
    await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    expect(deps.getScopedInstallationToken).toHaveBeenCalledWith("1", "key", "acme", { repositories: ["kg"] });
    expect(deps.fetchDefaultBranch).toHaveBeenCalledWith("gh-secret-token", "acme", "kg");
    expect(deps.resolveRunnerImage).toHaveBeenCalledWith(expect.objectContaining({ token: "scoped-boot-token" }));
    const json = JSON.stringify(created[0]!.config);
    expect(json).toContain("scoped-boot-token");
    expect(json).not.toContain("gh-secret-token");
  });

  it("local boot uses the scoped token", async () => {
    const { deps } = makeDeps();
    await createKgRefreshSenders(deps)["local-docker"](makeInput());
    expect(deps.getScopedInstallationToken).toHaveBeenCalledWith("1", "key", "acme", { repositories: ["kg"] });
    const arg = (deps.startLocalRunnerContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<string, unknown>;
    expect(arg.githubToken).toBe("scoped-boot-token");
  });

  it("Fly: a narrow-mint failure launches nothing and never uses the broad token", async () => {
    const { deps, created } = makeDeps({
      getScopedInstallationToken: vi.fn(async () => { throw new Error("mint failed"); }) as never,
    });
    await expect(createKgRefreshSenders(deps)["fly-machines"](makeInput())).rejects.toThrow("mint failed");
    expect(created).toHaveLength(0);
    expect(deps.resolveRunnerImage).not.toHaveBeenCalled();
  });

  it("local: a narrow-mint failure launches nothing", async () => {
    const { deps } = makeDeps({
      getScopedInstallationToken: vi.fn(async () => { throw new Error("mint failed"); }) as never,
    });
    await expect(createKgRefreshSenders(deps)["local-docker"](makeInput())).rejects.toThrow("mint failed");
    expect(deps.startLocalRunnerContainer).not.toHaveBeenCalled();
  });
});

describe("github-actions sender", () => {
  const postedInputs = (deps: KgRefreshSenderDeps) =>
    (deps.postWorkflowDispatch as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { returnRunDetails: boolean; ref: string; inputs: Record<string, string> };

  it("posts with returnRunDetails and includes the publication token when supported", async () => {
    const { deps } = makeDeps();
    await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    const posted = postedInputs(deps);
    expect(posted.returnRunDetails).toBe(true);
    expect(posted.ref).toBe("trunk");
    expect(posted.inputs.run_publication_token).toBe("pub-tok");
    expect(posted.inputs.issue_identifier).toBe(IDENTIFIER);
    expect(posted.inputs).not.toHaveProperty("runner_phase");
    expect(posted.inputs.job_timeout_minutes).toBe("240");
  });

  it.each([false, true])("keeps phase and callback in the envelope (private transport: %s)", async (supportsPrivateRunConfig) => {
    const { deps } = makeDeps({
      resolveWorkflowCapabilities: vi.fn(async () => ({ supportsRunPublicationToken: true, supportsPrivateRunConfig })) as never,
    });
    await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    const { inputs } = postedInputs(deps);
    expect(Object.hasOwn(inputs, "runner_phase")).toBe(false);
    expect(Object.hasOwn(inputs, "runner_callback_url")).toBe(false);
    const decoded = decodeRunConfig(inputs.run_config!);
    expect(decoded?.runnerPhase).toBe("kg-refresh");
    expect(decoded?.runnerCallbackUrl).toBe(CALLBACK_BASE);
  });

  it("sends the profile's jobTimeoutMinutes as job_timeout_minutes", async () => {
    const { deps } = makeDeps();
    await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null, jobTimeoutMinutes: 120 }));
    expect(postedInputs(deps).inputs.job_timeout_minutes).toBe("120");
  });

  it("refuses to dispatch without a profile timeout", async () => {
    const { deps } = makeDeps();
    await expect(createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null, jobTimeoutMinutes: null }))).rejects.toThrow(/jobTimeoutMinutes/);
  });

  it("returns the accepted run", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    expect(result).toEqual({ outcome: "accepted", runId: 42, runUrl: "https://gh/run/42", jobId: "42", executionMode: "github-actions" });
  });

  it("omits the publication token when the probe says unsupported", async () => {
    const { deps } = makeDeps({ resolveWorkflowCapabilities: vi.fn(async () => ({ supportsRunPublicationToken: false })) as never });
    await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    expect(postedInputs(deps).inputs).not.toHaveProperty("run_publication_token");
  });

  it("dispatches on the envelope's kgSourceRef and falls back to main when the default branch lookup fails", async () => {
    const { deps } = makeDeps({ fetchDefaultBranch: vi.fn(async () => { throw new Error("boom"); }) as never });
    await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    expect(postedInputs(deps).ref).toBe("main");
    const { deps: deps2 } = makeDeps();
    await createKgRefreshSenders(deps2)["github-actions"](makeInput({ machineNonce: null, envelope: { ...envelope, kgSourceRef: "feature" } }));
    expect(postedInputs(deps2).ref).toBe("feature");
  });

  it("has a null jobId when GitHub reports no run id", async () => {
    const { deps } = makeDeps({ postWorkflowDispatch: vi.fn(async () => ({ success: true })) as never });
    const result = await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null }));
    expect(result.jobId).toBeNull();
    expect(result.outcome).toBe("accepted");
  });
});

describe("model-auth refusal", () => {
  const modes = [["fly-machines", "fly-machines"], ["local-docker", "local-docker"], ["github-actions", "github-actions"]] as const;
  const variants: Array<[string, Partial<RunConfigV1>]> = [
    ["agentConfig", { agentConfig: { v: 1 } as never }],
    ["modelAuthGrant", { credentials: { version: 1, modelAuthGrant: { v: 1 } as never } as never }],
  ];
  for (const [mode] of modes) {
    for (const [label, extra] of variants) {
      it(`${mode} rejects an envelope with ${label} before any call`, async () => {
        const { deps, fly } = makeDeps({}, mode === "local-docker" ? { localRunnerImage: undefined as never } : {});
        const err = vi.spyOn(console, "error").mockImplementation(() => {});
        const result = await createKgRefreshSenders(deps)[mode](makeInput({ envelope: { ...envelope, ...extra }, machineNonce: null }));
        expect(result).toEqual({ outcome: "rejected", jobId: null, executionMode: mode, reason: "envelope carries model authentication" });
        expect(err).toHaveBeenCalledWith("[kg-refresh] refused: a KG refresh envelope carries model authentication");
        for (const spy of [deps.getScopedInstallationToken, deps.getInstallationToken, deps.mintToken, deps.fetchDefaultBranch,
          deps.resolveRunnerImage, deps.postWorkflowDispatch, deps.keptMachineFly, deps.startLocalRunnerContainer]) {
          expect(spy).not.toHaveBeenCalled();
        }
        expect(fly.createMachine).not.toHaveBeenCalled();
        err.mockRestore();
      });
    }
  }

  it("does not refuse an envelope whose credentials carry no modelAuthGrant", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["github-actions"](makeInput({
      machineNonce: null, envelope: { ...envelope, credentials: { version: 1 } as never } }));
    expect(result.outcome).toBe("accepted");
  });
});

describe("Fly runner image stamp", () => {
  const STAMP = "registry.fly.io/ai-implement-sessions:deployment-abc";
  const BUILTIN = "ghcr.io/builddownai/ai-implement-runner:latest";

  afterEach(() => vi.unstubAllEnvs());

  it("normal mode falls back to the stamped image when resolution has no explicit answer", async () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => undefined) }, { sessionImage: BUILTIN });

    await createKgRefreshSenders(deps)["fly-machines"](makeInput());

    expect(deps.resolveRunnerImage).toHaveBeenCalledWith(expect.objectContaining({ defaultImage: STAMP }));
    expect(created[0]!.config.image).toBe(STAMP);
  });

  it("normal mode keeps an image the resolver returned", async () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => "ghcr.io/acme/my-runner:v3") }, { sessionImage: BUILTIN });

    await createKgRefreshSenders(deps)["fly-machines"](makeInput());

    expect(created[0]!.config.image).toBe("ghcr.io/acme/my-runner:v3");
  });

  it("base mode uses the stamped image and resolves no repository override", async () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    const { deps, created } = makeDeps({}, { sessionImage: BUILTIN, kgSourceRepo: KG_BASE_RUN_KEY });

    await createKgRefreshSenders(deps)["fly-machines"](makeInput({ envelope: { ...envelope, kgCodeRepo: "acme/code", kgBaseMode: true } }));

    expect(deps.resolveRunnerImage).not.toHaveBeenCalled();
    expect(created[0]!.config.image).toBe(STAMP);
  });

  it("keeps an operator-selected image even when a stamp exists", async () => {
    vi.stubEnv("AI_IMPLEMENT_FLY_RUNNER_IMAGE", STAMP);
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => undefined) }, { sessionImage: "ghcr.io/acme/runner:pin" });

    await createKgRefreshSenders(deps)["fly-machines"](makeInput());

    expect(created[0]!.config.image).toBe("ghcr.io/acme/runner:pin");
  });
});

describe("serve launches (AII-2531)", () => {
  const SERVE: LocalRunnerServeInput = { identityKey: "public-key-v1" };
  const SERVE_ENV = { AI_IMPLEMENT_RUNNER_SERVE: "1", AI_IMPLEMENT_RUNNER_ID: "d-1", RESTATE_IDENTITY_KEY: "public-key-v1" };

  it("a paired-image Fly launch sets the three serve variables and answers serve: true", async () => {
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => undefined) });
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput({ serve: SERVE }));
    expect(created[0]!.config.env).toMatchObject(SERVE_ENV);
    expect(result).toMatchObject({ serve: true });
  });

  it("a Fly launch without serve omits the variables and the result field", async () => {
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => undefined) });
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput());
    for (const name of Object.keys(SERVE_ENV)) expect(created[0]!.config.env).not.toHaveProperty(name);
    expect(result).not.toHaveProperty("serve");
  });

  it("a Fly launch on another repository image keeps the callback path even when asked to serve", async () => {
    const { deps, created } = makeDeps({ resolveRunnerImage: vi.fn(async () => "ghcr.io/acme/older-runner:v1") });
    const result = await createKgRefreshSenders(deps)["fly-machines"](makeInput({ serve: SERVE }));
    expect(created[0]!.config.image).toBe("ghcr.io/acme/older-runner:v1");
    for (const name of Object.keys(SERVE_ENV)) expect(created[0]!.config.env).not.toHaveProperty(name);
    expect(result).not.toHaveProperty("serve");
  });

  it("a local Docker launch with serve sets the three variables and answers serve: true", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["local-docker"](makeInput({ serve: SERVE }));
    const arg = (deps.startLocalRunnerContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<string, unknown>;
    const env = buildLocalRunnerEnv(arg as unknown as LocalRunnerInput & { serve?: LocalRunnerServeInput });
    expect(env).toMatchObject(SERVE_ENV);
    expect(result).toMatchObject({ serve: true });
  });

  it("a local Docker launch without serve omits the variables and the result field", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["local-docker"](makeInput());
    const arg = (deps.startLocalRunnerContainer as ReturnType<typeof vi.fn>).mock.calls[0]![0] as Record<string, unknown>;
    const env = buildLocalRunnerEnv(arg as unknown as LocalRunnerInput & { serve?: LocalRunnerServeInput });
    for (const name of Object.keys(SERVE_ENV)) expect(env).not.toHaveProperty(name);
    expect(result).not.toHaveProperty("serve");
  });

  it("the GitHub Actions sender ignores serve and keeps its exact result", async () => {
    const { deps } = makeDeps();
    const result = await createKgRefreshSenders(deps)["github-actions"](makeInput({ machineNonce: null, serve: SERVE }));
    expect(result).toEqual({ outcome: "accepted", runId: 42, runUrl: "https://gh/run/42", jobId: "42", executionMode: "github-actions" });
  });
});

describe("Fly durable_until at launch (AII-2531)", () => {
  const NOW = 1_800_000_000_000;
  const DURABLE_UNTIL = String(Math.floor((NOW + 28 * 60 * 60 * 1000) / 1000));

  afterEach(() => vi.useRealTimers());

  it.each([undefined, { identityKey: "public-key-v1" }] as const)(
    "stamps create and stopped-machine update with now + 28h (serve: %s)", async (serve) => {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      // The paired image, so a `serve` input actually engages the serve path.
      const paired = { resolveRunnerImage: vi.fn(async () => undefined) };
      const { deps, created } = makeDeps(paired);
      await createKgRefreshSenders(deps)["fly-machines"](makeInput({ serve }));
      expect(created[0]!.config.metadata?.durable_until).toBe(DURABLE_UNTIL);

      const { deps: keptDeps, fly } = makeDeps(paired);
      await createKgRefreshSenders(keptDeps)["fly-machines"](makeInput({ machineId: "m-kept", serve }));
      const updateConfig = vi.mocked(fly.updateMachine).mock.calls[0]![1] as { metadata?: Record<string, string> };
      expect(updateConfig.metadata?.durable_until).toBe(DURABLE_UNTIL);
    });

  it("adoption and an already-started machine are neither updated nor restarted", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    const { deps, fly, created } = makeDeps();
    (fly.listMachines as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      { id: "m-orphan", state: "started", config: { metadata: { dispatch_id: "d-1", purpose: "durable-runner" }, env: { MACHINE_NONCE: "orphan-nonce" } } },
    ]);
    await createKgRefreshSenders(deps)["fly-machines"](makeInput({ serve: { identityKey: "public-key-v1" } }));
    expect(created).toHaveLength(0);
    expect(fly.updateMachine).not.toHaveBeenCalled();
    expect(fly.startMachine).not.toHaveBeenCalled();

    const { deps: keptDeps, fly: keptFly } = makeDeps();
    (keptFly.getMachine as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      id: "m-kept", state: "started", config: { metadata: { dispatch_id: "d-1" }, env: { MACHINE_NONCE: "attempt-1-nonce" } },
    });
    await createKgRefreshSenders(keptDeps)["fly-machines"](makeInput({ machineId: "m-kept" }));
    expect(keptFly.updateMachine).not.toHaveBeenCalled();
    expect(keptFly.startMachine).not.toHaveBeenCalled();
  });
});

describe("base-mode senders", () => {
  it.each(["fly-machines", "local-docker"] as const)("%s uses only code repo boot credentials and the configured image", async backend => {
    // The boot key is `kg-base`; the sender must read the picked repo from the envelope instead.
    const { deps, created } = makeDeps({}, { kgSourceRepo: KG_BASE_RUN_KEY });
    await createKgRefreshSenders(deps)[backend](makeInput({ envelope: { ...envelope, kgSourceRepo: "acme/code", kgCodeRepo: "acme/code", kgBaseMode: true } }));
    expect(deps.getScopedInstallationToken).toHaveBeenCalledExactlyOnceWith("1", "key", "acme", { repositories: ["code"] });
    expect(deps.getInstallationToken).not.toHaveBeenCalled();
    expect(deps.fetchDefaultBranch).not.toHaveBeenCalled();
    expect(deps.resolveRunnerImage).not.toHaveBeenCalled();
    if (backend === "fly-machines") {
      expect(created[0].config.image).toBe("img");
      expect(created[0].config.env).toMatchObject({ AI_IMPLEMENT_WORKSPACE_MODE: "kg-base" });
    } else {
      expect(deps.startLocalRunnerContainer).toHaveBeenCalledWith(expect.objectContaining({ image: "local:img", extraEnv: expect.objectContaining({ AI_IMPLEMENT_WORKSPACE_MODE: "kg-base" }) }));
    }
  });
});
