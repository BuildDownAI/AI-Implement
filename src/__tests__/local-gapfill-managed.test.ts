import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoMapping } from "../config.js";

const startMock = vi.hoisted(() => ({ start: vi.fn() }));

// The local gap-fill builds its envelope internally, so a test injects a decoded map here to
// model one carried by an older envelope. The current setting comes from the orchestrator.
const envelopeState = vi.hoisted(() => ({
  staleProviders: undefined as Record<string, string[]> | undefined,
  currentProviders: {} as Record<string, string[]>,
}));

vi.mock("../local-docker.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../local-docker.js")>();
  return { ...actual, startLocalRunnerContainer: startMock.start };
});

vi.mock("../run-config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../run-config.js")>();
  return {
    ...actual,
    decodeRunConfig: (encoded: string) => {
      const decoded = actual.decodeRunConfig(encoded);
      return envelopeState.staleProviders
        ? { ...decoded, openrouterProviders: envelopeState.staleProviders }
        : decoded;
    },
  };
});

vi.mock("../orchestrator-settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../orchestrator-settings.js")>();
  return { ...actual, getOpenRouterProviders: () => envelopeState.currentProviders };
});

const { dispatchLocalGapfill } = await import("../local-gapfill.js");

const mapping = {
  owner: "acme",
  repo: "billing",
  workflowFile: "claude-implement.yml",
  defaultBranch: "main",
  provider: "anthropic",
  sessionMode: "autonomous",
  extraEnv: {},
} as unknown as RepoMapping;

function decision(withBootstrap = true) {
  return {
    kind: "launch" as const,
    dispatchId: "d-1",
    projectKey: "TEAM",
    backend: "local-docker" as const,
    snapshot: { v: 1, marker: "snapshot" } as never,
    grant: {} as never,
    takeBootstrap: vi.fn(() => (withBootstrap ? ({ bootstrap: true } as never) : undefined)),
  };
}

function input(extra: Record<string, unknown> = {}) {
  return {
    mapping,
    issue: { id: "i-1", identifier: "AII-1", title: "t" },
    prNumber: 7,
    githubToken: "gh",
    image: "runner:local",
    orchestratorUrl: "http://host.docker.internal:8080",
    runnerCallbackUrl: "http://cb",
    runToken: "run-token",
    retryPolicy: null,
    ...extra,
  };
}

beforeEach(() => {
  startMock.start.mockReset();
  startMock.start.mockResolvedValue({ containerId: "c", containerName: "c" });
  envelopeState.staleProviders = undefined;
  envelopeState.currentProviders = {};
});

describe("dispatchLocalGapfill managed input (AII-1392)", () => {
  it("legacy run still requires an Anthropic credential and carries AI_IMPLEMENT_RUN_CONFIG", async () => {
    await expect(dispatchLocalGapfill(input())).rejects.toThrow(/ANTHROPIC_API_KEY/);
    await dispatchLocalGapfill(input({ anthropicApiKey: "k" }));
    const arg = startMock.start.mock.calls[0]![0];
    expect(arg.extraEnv.AI_IMPLEMENT_RUN_CONFIG).toBeTruthy();
    expect(arg.protectedModelAuth).toBeUndefined();
  });

  it("managed run skips the key check, sets agentConfig and passes the protected grant", async () => {
    const d = decision();
    const result = await dispatchLocalGapfill(input({ managed: { decision: d, modelAuthUrl: "http://host.docker.internal:8080" } }));
    const arg = startMock.start.mock.calls[0]![0];
    expect(arg.anthropicApiKey).toBeUndefined();
    expect(arg.claudeOAuthToken).toBeUndefined();
    expect(arg.extraEnv ?? {}).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
    expect(arg.protectedModelAuth.bootstrap).toEqual({ bootstrap: true });
    expect(arg.protectedModelAuth.projectKey).toBe("TEAM");
    expect(arg.protectedModelAuth.modelAuthUrl).toBe("http://host.docker.internal:8080");
    expect(arg.protectedModelAuth.runConfig.agentConfig).toEqual(d.snapshot);
    expect(arg.protectedModelAuth.runConfig.runnerPhase).toBe("gap-analysis");
    expect(result.runConfig.agentConfig).toEqual(d.snapshot);
  });

  it("a missing bootstrap throws before onBeforeLaunch and before any container starts", async () => {
    const onBeforeLaunch = vi.fn();
    await expect(
      dispatchLocalGapfill(input({ onBeforeLaunch, managed: { decision: decision(false), modelAuthUrl: "http://x" } })),
    ).rejects.toThrow(/bootstrap unavailable/);
    expect(onBeforeLaunch).not.toHaveBeenCalled();
    expect(startMock.start).not.toHaveBeenCalled();
  });

  it("an invalid model-auth URL fails validation before the container start", async () => {
    await expect(
      dispatchLocalGapfill(input({ managed: { decision: decision(), modelAuthUrl: "" } })),
    ).rejects.toThrow(/protected local model auth rejected/);
    expect(startMock.start).not.toHaveBeenCalled();
  });
});

it.each([false, true])("carries named review-fix runs (managed=%s) without returning credentials", async (managed) => {
  const { makeReviewFixRunConfig } = await import("./helpers/builders.js");
  const { decodeRunConfig } = await import("../run-config.js");
  const { buildDockerRunArgs } = await import("../local-docker.js");
  const reviewFix = makeReviewFixRunConfig({ executionBackend: "local-docker" }).reviewFix;
  const result = await dispatchLocalGapfill(input({
    runName: "review-d-1", dispatchId: "d-1", reviewFix,
    ...(managed ? { managed: { decision: decision(), modelAuthUrl: "http://host.docker.internal:8080" } } : { anthropicApiKey: "key" }),
  }));
  const arg = startMock.start.mock.calls[0]![0];
  expect(arg.containerName).toBe("review-d-1");
  const envelope = managed ? arg.protectedModelAuth.runConfig : decodeRunConfig(arg.extraEnv.AI_IMPLEMENT_RUN_CONFIG);
  expect(envelope.reviewFix).toEqual(reviewFix);
  if (!managed) {
    const args = buildDockerRunArgs(arg);
    expect(args[args.indexOf("--name") + 1]).toBe("review-d-1");
  }
  expect(Object.keys(result).sort()).toEqual(["containerId", "containerName", "runConfig"]);
});

it("rejects invalid explicit names before hooks or Docker launch", async () => {
  const onBeforeLaunch = vi.fn();
  await expect(dispatchLocalGapfill(input({ runName: "bad/name", anthropicApiKey: "key", onBeforeLaunch }))).rejects.toThrow(/runName/);
  expect(onBeforeLaunch).not.toHaveBeenCalled();
  expect(startMock.start).not.toHaveBeenCalled();
});

it("keeps the legacy envelope byte-identical when optional inputs are omitted", async () => {
  const { buildEnvelopeDispatchInputs } = await import("../github.js");
  const args = input({ anthropicApiKey: "key" });
  await dispatchLocalGapfill(args);
  const previous = buildEnvelopeDispatchInputs(args.mapping, args.issue, {
    runnerPhase: "gap-analysis", prNumber: String(args.prNumber), runnerCallbackUrl: args.runnerCallbackUrl,
    runToken: args.runToken, retryPolicy: args.retryPolicy,
  });
  expect(startMock.start.mock.calls[0]![0].extraEnv.AI_IMPLEMENT_RUN_CONFIG).toBe(previous.run_config);
});

it("retains review-only in the local envelope", async () => {
  const reviewOnly = { reviewers: [{ id: "integration-review", gates: true }] };
  const result = await dispatchLocalGapfill(input({ anthropicApiKey: "k", reviewOnly }));
  expect(result.runConfig.reviewOnly).toEqual(reviewOnly);
  const { decodeRunConfig } = await import("../run-config.js");
  expect(decodeRunConfig(startMock.start.mock.calls[0][0].extraEnv.AI_IMPLEMENT_RUN_CONFIG).reviewOnly).toEqual(reviewOnly);
});

it("carries a supplied baseBranch and omits it when not given", async () => {
  const { decodeRunConfig } = await import("../run-config.js");
  await dispatchLocalGapfill(input({ anthropicApiKey: "k", baseBranch: "ai-implement/feature/eng-7" }));
  expect(decodeRunConfig(startMock.start.mock.calls.at(-1)![0].extraEnv.AI_IMPLEMENT_RUN_CONFIG).baseBranch).toBe("ai-implement/feature/eng-7");
  await dispatchLocalGapfill(input({ anthropicApiKey: "k" }));
  expect(decodeRunConfig(startMock.start.mock.calls.at(-1)![0].extraEnv.AI_IMPLEMENT_RUN_CONFIG)).not.toHaveProperty("baseBranch");
});

describe("OpenRouter providers in a local gap-fill envelope (AII-2315)", () => {
  const stale = { "stale/model": ["stale/endpoint"] };

  it("drops a stale decoded map from a legacy envelope when the setting is empty", async () => {
    envelopeState.staleProviders = stale;
    const result = await dispatchLocalGapfill(input({ anthropicApiKey: "k" }));
    expect(result.runConfig).not.toHaveProperty("openrouterProviders");
    const encoded = startMock.start.mock.calls.at(-1)![0].extraEnv.AI_IMPLEMENT_RUN_CONFIG;
    const envelope = JSON.parse(Buffer.from(encoded, "base64").toString("utf8"));
    expect(envelope).not.toHaveProperty("openrouterProviders");
  });

  it("drops a stale decoded map from the managed run config when the setting is empty", async () => {
    envelopeState.staleProviders = stale;
    const result = await dispatchLocalGapfill(input({ managed: { decision: decision(), modelAuthUrl: "http://host.docker.internal:8080" } }));
    const arg = startMock.start.mock.calls.at(-1)![0];
    expect(result.runConfig).not.toHaveProperty("openrouterProviders");
    expect(arg.protectedModelAuth.runConfig).not.toHaveProperty("openrouterProviders");
    expect(arg.extraEnv ?? {}).not.toHaveProperty("AI_IMPLEMENT_RUN_CONFIG");
  });

  it("replaces a stale decoded map with the current setting", async () => {
    const current = { "current/model": ["current/endpoint"] };
    envelopeState.staleProviders = stale;
    envelopeState.currentProviders = current;
    const result = await dispatchLocalGapfill(input({ managed: { decision: decision(), modelAuthUrl: "http://host.docker.internal:8080" } }));
    const arg = startMock.start.mock.calls.at(-1)![0];
    expect(result.runConfig.openrouterProviders).toEqual(current);
    expect(arg.protectedModelAuth.runConfig.openrouterProviders).toEqual(current);
  });
});
